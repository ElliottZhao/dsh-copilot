import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainError } from 'dsh-copilot-contracts';
import { NapiMemoryModule } from '../dist/adapters/napi-memory-module.js';
import { createMemoryTools } from '../dist/adapters/memory-tools.js';
import { HostContextRuntime } from '../dist/adapters/host-context.js';

function harness(label) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-world-' + label + '-'));
  let now = '2026-03-01T00:00:00.000Z';
  const clock = { now: () => now, monotonicNowMs: () => 0, set: (value) => { now = value; } };
  let next = 0;
  const ids = { next: (prefix) => { next += 1; return prefix + '_' + next; } };
  return { dir, clock, ids };
}

async function open(label) {
  const value = harness(label);
  const module = await NapiMemoryModule.open({
    databasePath: join(value.dir, 'memory.sqlite'), busyTimeoutMs: 500, readers: 2, clock: value.clock, ids: value.ids,
  });
  const runtime = new HostContextRuntime({ clock: value.clock, ids: value.ids, cwdResolver: () => process.cwd() });
  const agent = { id: 'agent-world', session: { id: 'session-world', header: { cwd: value.dir } } };
  const actor = runtime.actorForSession(agent.session);
  const project = actor.scopes.find((scope) => scope.kind === 'project');
  assert.ok(project, 'the host session derives a project scope');
  const call = () => runtime.callCtx(actor, 'tool');
  const cleanup = async () => {
    await module.close();
    try { rmSync(value.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows may keep the file briefly */ }
  };
  return { ...value, module, runtime, agent, actor, project, call, cleanup };
}

async function rejection(promise) {
  return promise.then(() => { throw new Error('expected rejection'); }, (error) => error);
}

test('native world adapter drives rule lifecycle and the memory_list_entities tool reads Rust entities', async () => {
  const h = await open('rules-entities');
  try {
    const created = await h.module.world({
      action: 'create-rule',
      input: { scope: h.project, ruleKind: 'procedural', content: 'Run the memory suite before merge', validation: 'unit-tests', confidence: 0.6, evidenceRefs: ['ev_rule_1'] },
    }, h.call());
    const rule = created.rule;
    assert.ok(rule, 'create-rule returns the persisted rule');
    assert.equal(rule.status, 'hypothesis');
    assert.equal(rule.revision, 1);
    assert.equal(rule.logicalId, rule.id);
    assert.deepEqual(rule.scope, h.project);
    assert.equal(rule.ruleKind, 'procedural');
    assert.equal(rule.recordKind, 'rule');
    assert.equal(rule.authorityClass, 'world_rule');
    assert.equal(rule.confidence, 0.6);

    const submitted = await h.module.world({ action: 'submit-rule', id: rule.id }, h.call());
    assert.equal(submitted.rule.status, 'candidate');
    const blocked = await rejection(h.module.world({ action: 'activate-rule', id: rule.id }, h.call()));
    assert.ok(blocked instanceof DomainError);
    assert.equal(blocked.code, 'MEMORY_INVALID_TRANSITION');
    const verified = await h.module.world({ action: 'verify-rule', id: rule.id, input: { passed: true, verificationRunIds: ['vr_pass'], confidence: 0.7 } }, h.call());
    assert.equal(verified.rule.status, 'verified');
    assert.equal(verified.rule.confidence, 0.7);
    const active = await h.module.world({ action: 'activate-rule', id: rule.id }, h.call());
    assert.equal(active.rule.status, 'active');
    assert.equal(active.rule.validTo, null);

    const entity = await h.module.world({
      action: 'upsert-entity',
      input: { scope: h.project, name: 'Rust World', entityType: 'system', aliases: ['Rust World Model'] },
    }, h.call());
    assert.ok(entity.entity.id.startsWith('ent_'), 'host-allocated entity id prefix is used');
    assert.deepEqual(entity.entity.scope, h.project);
    assert.deepEqual(entity.entity.aliases, ['Rust World Model']);
    const duplicate = await h.module.world({ action: 'upsert-entity', input: { scope: h.project, name: '  rust   world ' } }, h.call());
    assert.equal(duplicate.entity.id, entity.entity.id, 'NFKC/case/whitespace dedupe is owned by Rust');
    assert.equal(duplicate.entity.mentionCount, 2);

    const tools = createMemoryTools(h.module, h.runtime);
    const entityTool = tools.find((tool) => tool.name === 'memory_list_entities');
    assert.ok(entityTool, 'memory_list_entities is registered');
    const exec = { agent: h.agent, signal: new AbortController().signal };
    const output = await entityTool.execute({ query: 'rust world' }, exec);
    assert.equal(output.total, 1);
    assert.equal(output.entities[0].canonicalName, 'Rust World');
    assert.equal(output.entities[0].mentionCount, 2);
    assert.match(entityTool.output.render({}, output)[0].text, /Rust World/);
    assert.match(entityTool.output.render({}, output)[0].text, /Rust World Model/);
    const empty = await entityTool.execute({ query: 'no such entity' }, exec);
    assert.equal(empty.total, 0);
    assert.deepEqual(empty.entities, [], 'no match returns an empty list, not an error');
    const badLimit = await rejection(entityTool.execute({ limit: 0 }, exec));
    assert.equal(badLimit.code, 'MEMORY_INVALID_INPUT');
  } finally {
    await h.cleanup();
  }
});

test('native world adapter round-trips predictions, calibration gating and cross-scope isolation', async () => {
  const h = await open('predictions');
  try {
    for (const [index, [task, p, observed]] of [['task-a', 0.9, true], ['task-a', 0.9, true], ['task-b', 0.1, false], ['task-b', 0.1, false]].entries()) {
      const registered = await h.module.world({
        action: 'register-prediction',
        input: {
          scope: h.project, taskId: task, statement: 'Widget deploy prediction ' + index, rawProbability: p, calibratedProbability: p,
          resolutionRule: 'unit tests pass', resolver: 'verification', deadline: '2026-03-10T00:00:00.000Z',
          questionKey: 'deploy_ok', questionVersion: 'v1', modelVersion: 'm1',
        },
      }, h.call());
      assert.equal(registered.prediction.status, 'open');
      assert.equal(registered.prediction.active, false);
      const settled = await h.module.world({ action: 'settle-prediction', id: registered.prediction.id, input: { observedTrue: observed } }, h.call());
      assert.equal(settled.prediction.outcome, observed ? 'observed_true' : 'observed_false');
      assert.ok(settled.prediction.brier > 0 && settled.prediction.brier < 0.02);
      const again = await rejection(h.module.world({ action: 'settle-prediction', id: registered.prediction.id, input: { observedTrue: !observed } }, h.call()));
      assert.equal(again.code, 'MEMORY_INVALID_TRANSITION');
    }
    const calibration = (await h.module.world({ action: 'get-calibration', filter: { questionKey: 'deploy_ok' } }, h.call())).calibrationState;
    assert.equal(calibration.n, 4);
    assert.equal(calibration.nTasks, 2);
    assert.equal(calibration.gateEligible, true);
    assert.equal(calibration.gateReason, 'calibrated');
    assert.equal(calibration.derived, true);
    assert.equal(calibration.ci, null);

    const open = (await h.module.world({
      action: 'register-prediction',
      input: { scope: h.project, taskId: 'task-c', statement: 'Widget deploy prediction open', rawProbability: 0.7, calibratedProbability: 0.7, resolutionRule: 'unit tests pass', resolver: 'verification', deadline: '2026-03-10T00:00:00.000Z', questionKey: 'deploy_ok', questionVersion: 'v1', modelVersion: 'm1' },
    }, h.call())).prediction;
    const selection = (await h.module.world({ action: 'select-injectable', options: { query: 'widget deploy prediction' } }, h.call())).selection;
    assert.deepEqual(selection.predictions.map((prediction) => prediction.id), [open.id]);
    assert.equal(selection.quota.quota, 3);
    const fixedNow = h.clock.now();
    const meta = (await h.module.world({ action: 'rebuild-meta' }, h.call())).meta;
    assert.ok(meta.some((entry) => entry.kind === 'world_prediction' && entry.calibrated === true));
    const card = (await h.module.world({ action: 'state-card' }, h.call())).stateCard;
    assert.equal(card.generatedAt, fixedNow);
    assert.equal(card.unknown, true);
    assert.equal(card.derived, true);
    assert.equal(card.evidence, false);

    const missing = await rejection(h.module.world({ action: 'get-prediction', id: 'pred_missing' }, h.call()));
    assert.equal(missing.code, 'MEMORY_NOT_FOUND');
  } finally {
    await h.cleanup();
  }
});

test('native world adapter evaluates typed conflicts and persists cases and experiments', async () => {
  const h = await open('conflicts');
  try {
    const claim = (ref, authorityClass) => ({ ref, claim: 'claim ' + ref, authorityClass });
    const normative = await h.module.world({
      action: 'adjudicate-conflict',
      input: { type: 'normative', scope: h.project, claims: [claim('a', 'host_policy'), claim('b', 'user_directive')] },
    }, h.call());
    assert.equal(normative.conflict.adjudication.outcome, 'winner');
    assert.equal(normative.conflict.adjudication.resolution.winnerRef, 'a');
    assert.equal(normative.conflict.adjudication.resolution.blocksHighImpact, false);
    assert.equal(normative.conflict.conflictCase.policyVersion, 'memory-conflict-policy/v1');
    assert.equal(normative.conflict.conflictCase.createdBy, 'policy_engine');
    assert.deepEqual(normative.conflict.decisions, []);

    const disputed = await h.module.world({
      action: 'adjudicate-conflict',
      input: {
        type: 'factual', scope: h.project, claims: [claim('x', 'model_inference'), claim('y', 'model_inference')],
        allowedCommandId: 'unit-tests', discriminatingTest: 'run unit tests', taskId: 'task-conflict',
      },
    }, h.call());
    assert.equal(disputed.conflict.adjudication.outcome, 'disputed');
    assert.equal(disputed.conflict.adjudication.resolution.blocksHighImpact, true);
    assert.ok(disputed.conflict.experiment, 'an unresolved conflict with an allowed command records a world experiment');
    assert.equal(disputed.conflict.experiment.status, 'planned');
    assert.equal(disputed.conflict.experiment.allowedCommandId, 'unit-tests');
    assert.equal(disputed.conflict.experiment.budget.maxRuns, 1);
    assert.equal(disputed.conflict.conflictCase.experimentRef, disputed.conflict.experiment.id);

    const listed = await h.module.world({ action: 'list-conflicts' }, h.call());
    assert.equal(listed.conflicts.length, 2);
    const experiments = await h.module.world({ action: 'list-experiments' }, h.call());
    assert.equal(experiments.experiments.length, 1);
    const policy = await h.module.world({ action: 'conflict-policy-table' }, h.call());
    assert.equal(Object.keys(policy.conflictPolicy.types).length, 5);
    assert.equal(policy.conflictPolicy.types.value.linearScore, false);

    const foreignActor = { principal: { id: 'other', kind: 'user' }, scopes: [{ kind: 'project', id: 'proj-other' }], isSubagent: false, roles: ['user'] };
    const foreignCtx = { actor: foreignActor, purpose: 'tool', requestId: 'foreign' };
    const hidden = await h.module.world({ action: 'list-conflicts' }, foreignCtx);
    assert.deepEqual(hidden.conflicts, [], 'conflict cases are scope isolated');
    const rejected = await rejection(h.module.world({
      action: 'adjudicate-conflict',
      input: { type: 'value', scope: h.project, claims: [claim('a', 'user_preference'), claim('a', 'user_preference')] },
    }, h.call()));
    assert.equal(rejected.code, 'MEMORY_INVALID_INPUT');
  } finally {
    await h.cleanup();
  }
});
