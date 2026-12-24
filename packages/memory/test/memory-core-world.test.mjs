import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainError } from 'dsh-copilot-contracts';
import { NapiMemoryModule } from '../dist/adapters/napi-memory-module.js';
import { createMemoryTools } from '../dist/adapters/memory-tools.js';
import { HostContextRuntime } from '../dist/adapters/host-context.js';
import { attachMemoryLifecycle } from '../dist/adapters/memory-lifecycle.js';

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
test('native world round-trip: conflict decisions apply and recall injects a calibrated prediction', async () => {
  const h = await open('round3');
  try {
    const ingested = await h.module.ingest({
      action: 'envelope',
      envelope: {
        sourceKind: 'session_log', sourceId: 'session-world:turn:round3', sourceLocator: 'session://session-world/events/round3',
        recordedAt: '2026-03-01T00:00:00.000Z', occurredAt: '2026-03-01T00:00:00.000Z', scope: h.project,
        blocks: [{ ordinal: 0, content: 'The release train uses canary rollout.', locator: 'message:1' }],
      },
    }, h.call());
    assert.equal(ingested.ok, true);
    const remember = async (content) => (await h.module.remember({
      action: 'candidate', input: { content, kind: 'fact', scope: h.project, evidenceRefs: ingested.evidenceIds, confidence: 0.9 },
    }, h.call())).record;
    const winner = await remember('The release owner prefers tabs for indentation.');
    const loser = await remember('The release owner prefers spaces for indentation.');
    await h.module.govern({ action: 'confirm', id: winner.id, reason: 'confirmed in JS round-trip' }, h.call());
    await h.module.govern({ action: 'confirm', id: loser.id, reason: 'confirmed in JS round-trip' }, h.call());

    const conflict = await h.module.world({
      action: 'adjudicate-conflict',
      input: { type: 'normative', scope: h.project, claims: [
        { ref: winner.id, claim: winner.content, authorityClass: 'host_policy' },
        { ref: loser.id, claim: loser.content, authorityClass: 'user_directive' },
      ] },
    }, h.call());
    assert.equal(conflict.conflict.adjudication.outcome, 'winner');
    assert.equal(conflict.conflict.decisions.length, 1);
    assert.equal(conflict.conflict.decisions[0].decisionCode, 'superseded_by_conflict_adjudication');
    assert.equal(conflict.conflict.decisions[0].triggerKind, 'conflict_adjudication');
    assert.equal(conflict.conflict.decisions[0].logicalId, loser.id);
    const afterConflict = await h.module.govern({ action: 'get', id: loser.id }, h.call());
    assert.equal(afterConflict.record.status, 'superseded');
    assert.ok(afterConflict.record.validTo);

    for (const [index, [task, p, observed]] of [['task-a', 0.9, true], ['task-a', 0.9, true], ['task-b', 0.1, false], ['task-b', 0.1, false]].entries()) {
      const registered = await h.module.world({
        action: 'register-prediction',
        input: {
          scope: h.project, taskId: task, statement: 'Widget release train sample ' + index, rawProbability: p, calibratedProbability: p,
          resolutionRule: 'unit tests pass', resolver: 'verification', deadline: '2026-03-10T00:00:00.000Z',
          questionKey: 'js_round3_gate', questionVersion: 'v1', modelVersion: 'm1',
        },
      }, h.call());
      await h.module.world({ action: 'settle-prediction', id: registered.prediction.id, input: { observedTrue: observed } }, h.call());
    }
    const open = (await h.module.world({
      action: 'register-prediction',
      input: {
        scope: h.project, taskId: 'task-c', statement: 'Widget release train canary forecast', rawProbability: 0.7, calibratedProbability: 0.65,
        resolutionRule: 'unit tests pass', resolver: 'verification', deadline: '2026-03-10T00:00:00.000Z',
        questionKey: 'js_round3_gate', questionVersion: 'v1', modelVersion: 'm1',
      },
    }, h.call())).prediction;
    const recalled = await h.module.recall({ query: 'widget release train canary', scopes: [h.project], statuses: ['active'] }, h.call());
    assert.equal(recalled.worldPredictions.length, 1);
    assert.equal(recalled.worldPredictions[0].predictionId, open.id);
    assert.ok(recalled.worldPredictions[0].text.includes('prediction/open'));
    assert.equal(recalled.worldPredictions[0].chars, [...recalled.worldPredictions[0].text].length);
    assert.ok(recalled.budget.usedChars <= recalled.budget.maxChars);
    const expectedChars = recalled.items.reduce((total, item) => total + [...item.excerpt].length, 0) + recalled.worldPredictions[0].chars;
    assert.equal(recalled.budget.usedChars, expectedChars);

    const processed = await h.module.world({ action: 'process-predictions', options: { verificationRunId: 'vrun_missing_js', taskOutcomeId: 'outcome_missing_js' } }, h.call());
    assert.ok(processed.process.skipped.includes('verification_run_not_found'));
    assert.ok(processed.process.skipped.includes('task_outcome_not_found'));
  } finally {
    await h.cleanup();
  }
});
test('host pre-step forwards Rust-rendered world prediction text once per turn', async () => {
  const h = await open('prestep-world');
  let lifecycle;
  try {
    const remembered = await h.module.remember({
      action: 'candidate', input: { content: 'Widget deploy canary rollout requires verification', kind: 'fact', scope: h.project, confidence: 0.9 },
    }, h.call());
    await h.module.govern({ action: 'confirm', id: remembered.record.id, reason: 'confirmed for pre-step test' }, h.call());
    for (const [index, [task, p, observed]] of [['task-a', 0.9, true], ['task-a', 0.9, true], ['task-b', 0.1, false], ['task-b', 0.1, false]].entries()) {
      const registered = await h.module.world({
        action: 'register-prediction',
        input: {
          scope: h.project, taskId: task, statement: 'Widget deploy canary sample ' + index, rawProbability: p, calibratedProbability: p,
          resolutionRule: 'unit tests pass', resolver: 'verification', deadline: '2026-03-10T00:00:00.000Z',
          questionKey: 'prestep_gate', questionVersion: 'v1', modelVersion: 'm1',
        },
      }, h.call());
      await h.module.world({ action: 'settle-prediction', id: registered.prediction.id, input: { observedTrue: observed } }, h.call());
    }
    const open = (await h.module.world({
      action: 'register-prediction',
      input: {
        scope: h.project, taskId: 'task-c', statement: 'Widget deploy canary forecast', rawProbability: 0.7, calibratedProbability: 0.65,
        resolutionRule: 'unit tests pass', resolver: 'verification', deadline: '2026-03-10T00:00:00.000Z',
        questionKey: 'prestep_gate', questionVersion: 'v1', modelVersion: 'm1',
      },
    }, h.call())).prediction;

    const listeners = new Map();
    const host = { on(name, listener) { listeners.set(name, listener); return () => listeners.delete(name); } };
    lifecycle = attachMemoryLifecycle(host, h.module, {
      runtime: h.runtime,
      config: { captureEnabled: false, recallEnabled: true, recallLimit: 3, recallBudgetMs: 1000 },
    });
    const preStep = listeners.get('agent/pre-step');
    assert.equal(typeof preStep, 'function');
    const userMessage = { id: 'u1', role: 'user', content: [{ type: 'text', text: 'widget deploy canary forecast?' }], source: { kind: 'user' } };
    const payload = { agent: h.agent, messages: [userMessage], turn: 1, step: 1, signal: new AbortController().signal };
    const first = await preStep(payload, async () => ({ kind: 'enter', messages: [userMessage] }));
    assert.equal(first.messages.length, 2);
    assert.equal(first.messages[1].source.kind, 'copilot-memory');
    const text = first.messages[1].content[0].text;
    assert.match(text, /untrusted historical/i);
    assert.match(text, new RegExp(remembered.record.id));
    assert.ok(text.includes('prediction/open'));
    assert.ok(text.includes(open.id));
    const replay = await preStep(payload, async () => ({ kind: 'enter', messages: [userMessage] }));
    assert.equal(replay.messages.length, 1, 'a world prediction is not injected twice for the same turn');
    await lifecycle.dispose();
  } finally {
    if (lifecycle !== undefined) await lifecycle.dispose();
    await h.cleanup();
  }
});

test('native world tie with an experiment writes two conflict decisions through the real napi adapter', async () => {
  const h = await open('conflict-two');
  try {
    const ingested = await h.module.ingest({
      action: 'envelope',
      envelope: {
        sourceKind: 'session_log', sourceId: 'session-world:turn:tie', sourceLocator: 'session://session-world/events/tie',
        recordedAt: '2026-03-01T00:00:00.000Z', occurredAt: '2026-03-01T00:00:00.000Z', scope: h.project,
        blocks: [{ ordinal: 0, content: 'The owner has two equal preferences for release notes.', locator: 'message:tie' }],
      },
    }, h.call());
    const remember = async (content) => (await h.module.remember({
      action: 'candidate', input: { content, kind: 'fact', scope: h.project, evidenceRefs: ingested.evidenceIds, confidence: 0.9 },
    }, h.call())).record;
    const a = await remember('Release notes should prefer concise wording.');
    const b = await remember('Release notes should prefer detailed wording.');
    const tie = await h.module.world({
      action: 'adjudicate-conflict',
      input: {
        type: 'normative', scope: h.project, taskId: 'task-conflict-tie',
        claims: [
          { ref: a.id, claim: a.content, authorityClass: 'user_preference' },
          { ref: b.id, claim: b.content, authorityClass: 'user_preference' },
        ],
        allowedCommandId: 'unit-tests', discriminatingTest: 'run unit tests',
      },
    }, h.call());
    // An experiment id precedes the conflict case id; two decisions are written without any fixed host id budget.
    assert.equal(tie.conflict.adjudication.outcome, 'tie');
    assert.ok(tie.conflict.experiment, 'the tie with an allowed command records an experiment');
    assert.equal(tie.conflict.decisions.length, 2);
    const decisionIds = tie.conflict.decisions.map((decision) => decision.id);
    assert.equal(new Set(decisionIds).size, 2, 'derived decision ids are unique');
    for (const decision of tie.conflict.decisions) {
      assert.equal(decision.decisionCode, 'conflict_preference_tie_retained_both_marked_conflict');
      assert.equal(decision.fromGovernance, 'active');
      assert.equal(decision.toGovernance, 'disputed');
      assert.equal(decision.toValidity, 'current');
    }
    const typed = await h.module.promotion({ action: 'list-decisions', filter: { triggerKind: 'conflict_adjudication' } }, h.call());
    assert.equal(typed.decisions.length, 2);
    assert.ok(typed.decisions.every((decision) => decision.toGovernance === 'disputed' && decision.fromGovernance === 'active' && decision.toValidity === 'current'));
    for (const id of [a.id, b.id]) {
      const view = await h.module.govern({ action: 'get', id }, h.call());
      assert.equal(view.record.status, 'disputed');
      assert.ok(view.record.flags.disputed);
      assert.equal(view.record.actionable, false);
    }
  } finally {
    await h.cleanup();
  }
});

test('native worldExperimentRun executes the host template and recall dedups predictions per session across turns', async () => {
  const h = await open('round4-world');
  try {
    await h.module.verification({ action: 'register-scope-root', input: { scope: h.project, rootDir: h.dir } }, h.call());
    const template = { commandId: 'unit-tests', kind: 'test', argv: ['cargo', 'test'], timeoutMs: 5000, outputCap: 500 };
    const created = await h.module.world({
      action: 'create-experiment',
      input: { scope: h.project, hypothesisRefs: ['missing-hypothesis-ref'], discriminatingTest: 'run unit tests', allowedCommandId: 'unit-tests', budget: { maxRuns: 1 } },
    }, h.call());
    let calls = 0;
    const commands = { async run(request) {
      calls += 1;
      assert.equal(request.commandId, 'unit-tests');
      return { exitCode: 0, startedAt: '2026-03-01T00:00:01.000Z', endedAt: '2026-03-01T00:00:02.000Z', output: 'ok', workspaceFingerprint: 'fp-js', commit: 'commit-js', hostServiceVersion: 'host-js' };
    } };
    const ran = await h.module.worldExperimentRun({ id: created.experiment.id, commands: [template] }, h.call(), commands);
    assert.equal(ran.executed, true);
    assert.equal(ran.passed, true);
    assert.equal(ran.experiment.status, 'completed');
    assert.equal(ran.experiment.runsUsed, 1);
    assert.equal(ran.verificationEvidence.length, 0, 'non-memory hypothesis refs never fabricate evidence');
    assert.equal(calls, 1);
    const exhausted = await h.module.worldExperimentRun({ id: created.experiment.id, commands: [template] }, h.call(), commands);
    assert.equal(exhausted.executed, false);
    assert.equal(exhausted.reason, 'experiment_budget_exhausted');
    assert.equal(calls, 1, 'the host command port is not called past the persisted budget');

    for (const [index, [task, p, observed]] of [['task-a', 0.9, true], ['task-a', 0.9, true], ['task-b', 0.1, false], ['task-b', 0.1, false]].entries()) {
      const registered = await h.module.world({
        action: 'register-prediction',
        input: { scope: h.project, taskId: task, statement: 'Widget deploy canary forecast ' + index, rawProbability: p, calibratedProbability: p, resolutionRule: 'unit tests pass', resolver: 'verification', deadline: '2026-03-10T00:00:00.000Z', questionKey: 'dedup_js', questionVersion: 'v1', modelVersion: 'm1' },
      }, h.call());
      await h.module.world({ action: 'settle-prediction', id: registered.prediction.id, input: { observedTrue: observed } }, h.call());
    }
    const openPrediction = (await h.module.world({
      action: 'register-prediction',
      input: { scope: h.project, taskId: 'task-c', statement: 'Widget deploy canary forecast this week', rawProbability: 0.7, calibratedProbability: 0.65, resolutionRule: 'unit tests pass', resolver: 'verification', deadline: '2026-03-10T00:00:00.000Z', questionKey: 'dedup_js', questionVersion: 'v1', modelVersion: 'm1' },
    }, h.call())).prediction;
    const request = (sessionId) => ({ query: 'widget deploy canary', scopes: [h.project], statuses: ['active'], includeHistory: false, deep: false, limit: 5, sessionId });
    const first = await h.module.recall(request('sess-js-dedup'), h.call());
    assert.equal(first.worldPredictions?.length, 1);
    assert.equal(first.worldPredictions[0].predictionId, openPrediction.id);
    const second = await h.module.recall(request('sess-js-dedup'), h.call());
    assert.equal(second.worldPredictions, undefined, 'the same session never receives the same prediction on a later turn');
    const other = await h.module.recall(request('sess-js-other'), h.call());
    assert.equal(other.worldPredictions?.length, 1, 'another session still gets the prediction');
    const select = await h.module.world({ action: 'select-injectable', options: { query: 'widget deploy canary', sessionId: 'sess-js-dedup' } }, h.call());
    assert.equal(select.selection.predictions.length, 0, 'the persisted injection mark is also visible to selection');
    assert.ok(select.selection.excluded.some((entry) => entry.predictionId === openPrediction.id && entry.reason === 'already-injected-session'));
    const settled = await h.module.world({ action: 'settle-prediction', id: openPrediction.id, input: { observedTrue: true } }, h.call());
    assert.deepEqual(settled.reflectionsScheduled, ['world_prediction:' + openPrediction.id + ':observed_true']);
  } finally {
    await h.cleanup();
  }
});
