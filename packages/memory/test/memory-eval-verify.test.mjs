import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainError } from 'dsh-copilot-contracts';
import { NapiMemoryModule } from '../dist/adapters/napi-memory-module.js';
import { HostContextRuntime } from '../dist/adapters/host-context.js';

function harness(label) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-eval-verify-' + label + '-'));
  let now = '2026-03-01T00:00:00.000Z';
  const clock = { now: () => now, monotonicNowMs: () => 0, set: (value) => { now = value; } };
  let next = 0;
  const ids = { next: (prefix) => { next += 1; return prefix + '_' + next; } };
  return { dir, clock, ids };
}

async function open(label) {
  const value = harness(label);
  const module = await NapiMemoryModule.open({ databasePath: join(value.dir, 'memory.sqlite'), busyTimeoutMs: 500, readers: 2, clock: value.clock, ids: value.ids });
  const runtime = new HostContextRuntime({ clock: value.clock, ids: value.ids, cwdResolver: () => value.dir });
  const session = { id: 'session-eval', header: { cwd: value.dir } };
  // Explicit authenticated host actor scopes (the temp dir is not a git checkout, so project id is fixed here).
  const project = { kind: 'project', id: 'proj-test' };
  const actor = {
    principal: { id: 'owner', kind: 'owner' },
    scopes: [
      { kind: 'user', id: 'owner' }, project, { kind: 'session', id: 'session-eval' },
      { kind: 'task', id: 'session-eval:turn:1' }, { kind: 'task', id: 'session-eval:turn:2' },
    ],
    isSubagent: false, roles: ['owner'],
  };
  const call = (purpose = 'evaluation') => runtime.callCtx(actor, purpose);
  const cleanup = async () => {
    await module.close();
    try { rmSync(value.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows may keep the file briefly */ }
  };
  return { ...value, module, runtime, session, actor, project, call, cleanup };
}

function template() {
  return { commandId: 'unit-tests', kind: 'test', argv: ['cargo', 'test'], timeoutMs: 5000, outputCap: 20, maxConcurrency: 1 };
}

test('native evaluation adapter round-trips goal spec, progress math, jobs, costs and strategy', async () => {
  const h = await open('eval');
  try {
    const taskId = 'session-eval:turn:1';
    const goal = await h.module.evaluation({
      action: 'create-goal-spec',
      input: {
        taskId, statement: 'Ship the Rust evaluation slice', goalAuthority: 'user_explicit',
        criteria: [{ id: 'c1', weight: 3, kind: 'test_pass', check: 'unit', required: true }, { id: 'c2', weight: 1, kind: 'test_pass', check: 'lint' }],
        plan: {
          initialObservations: [{ id: 'c1', status: 'fail' }, { id: 'c2', status: 'fail' }],
          utility: { lambdaCost: 0.1, lambdaHarm: 2, costBudgetTokens: 1000, harmUnit: 'unit', compensable: true },
        },
      },
    }, h.call());
    assert.equal(goal.goalSpec.status, 'active');
    assert.equal(goal.goalSpec.version, 1);
    assert.equal(goal.goalSpec.hardGateEligible, true);
    assert.equal(goal.goalSpec.scope.kind, 'task');

    const progress = await h.module.evaluation({
      action: 'record-progress',
      input: { taskId, goalSpecId: goal.goalSpec.id, observations: [{ id: 'c1', status: 'pass' }, { id: 'c2', status: 'unknown' }] },
    }, h.call());
    assert.equal(progress.progressState.status, 'partial');
    assert.equal(progress.progressState.coverage, 0.75);
    assert.equal(progress.progressState.point, null);
    assert.equal(progress.progressState.point === null ? 'unknown' : 'measured', 'unknown');

    // A fresh goal has no prior progress row, so the preregistered baseline (all fail) applies.
    const goal2 = await h.module.evaluation({
      action: 'create-goal-spec',
      input: {
        taskId, statement: 'Ship the Rust evaluation slice', goalAuthority: 'user_explicit',
        criteria: [{ id: 'c1', weight: 3, kind: 'test_pass', check: 'unit', required: true }, { id: 'c2', weight: 1, kind: 'test_pass', check: 'lint' }],
        plan: {
          initialObservations: [{ id: 'c1', status: 'fail' }, { id: 'c2', status: 'fail' }],
          utility: { lambdaCost: 0.1, lambdaHarm: 2, costBudgetTokens: 1000, harmUnit: 'unit', compensable: true },
        },
      },
    }, h.call());
    const evaluated = await h.module.evaluation({
      action: 'evaluate-task',
      input: {
        taskId, goalSpecId: goal2.goalSpec.id, outcomeClass: 'failed', terminalOutcome: 'completed',
        observations: [{ id: 'c1', status: 'pass' }, { id: 'c2', status: 'fail' }],
        tokens: { inputTokens: 300, outputTokens: 200, totalTokens: 500 },
        harm: { present: true, observed: 1, irreversible: false },
      },
    }, h.call());
    assert.equal(evaluated.evaluate.created, true);
    assert.equal(evaluated.evaluate.trajectory.outcomeClass, 'failed');
    assert.equal(evaluated.evaluate.trajectory.hardGate.passed, true);
    assert.equal(evaluated.evaluate.trajectory.progressRatio, 0.75);
    assert.ok(Math.abs(evaluated.evaluate.trajectory.utility - (-2.05)) < 1e-12);
    assert.equal(evaluated.evaluate.evaluationRun.status, 'completed');
    const again = await h.module.evaluation({ action: 'evaluate-task', input: {
      taskId, goalSpecId: goal2.goalSpec.id, outcomeClass: 'failed', terminalOutcome: 'completed',
      observations: [{ id: 'c1', status: 'pass' }, { id: 'c2', status: 'fail' }],
      tokens: { inputTokens: 300, outputTokens: 200, totalTokens: 500 },
      harm: { present: true, observed: 1, irreversible: false },
    } }, h.call());
    assert.equal(again.evaluate.created, false);
    assert.equal(again.evaluate.trajectory.id, evaluated.evaluate.trajectory.id);

    const fetched = await h.module.evaluation({ action: 'get-task-evaluation', taskId }, h.call());
    assert.equal(fetched.evaluation.outcome.outcomeClass, 'failed');
    assert.ok(fetched.evaluation.trajectoryAssessments.length >= 1);
    assert.ok(fetched.evaluation.strategyAssessments.length >= 1);

    const job = await h.module.evaluation({ action: 'enqueue-eval-job', input: { jobKey: 'ts-job', kind: 'turn_evaluation', taskId, payload: {} } }, h.call());
    assert.equal(job.job.status, 'pending');
    const claimed = await h.module.evaluation({ action: 'claim-eval-job', workerId: 'w1', leaseMs: 1000 }, h.call());
    assert.equal(claimed.job.status, 'leased');
    assert.equal(claimed.job.attempts, 1);
    assert.equal(claimed.job.leaseOwner, 'w1');
    assert.ok(typeof claimed.job.leaseToken === 'string' && claimed.job.leaseToken.length > 0);
    // Lease fencing is part of the TS->Rust contract: the token from claim is required back.
    const missingToken = await h.module.evaluation({ action: 'fail-eval-job', id: job.job.id, workerId: 'w1', errorCode: 'EVAL_FAILED', retryable: true, retryAfterMs: 1000 }, h.call()).then(() => null, (error) => error);
    assert.ok(missingToken, 'fail-eval-job without leaseToken is rejected');
    const failed = await h.module.evaluation({ action: 'fail-eval-job', id: job.job.id, workerId: 'w1', leaseToken: claimed.job.leaseToken, errorCode: 'EVAL_FAILED', retryable: true, retryAfterMs: 1000 }, h.call());
    assert.equal(failed.job.status, 'pending');

    const cost = await h.module.evaluation({ action: 'record-inference-cost', input: { purpose: 'evaluation', outcome: 'success', taskId, inputTokens: 10, outputTokens: 5, jobId: job.job.id } }, h.call());
    assert.equal(cost.cost.totalTokens, 15);
    const summary = await h.module.evaluation({ action: 'inference-cost-summary', filter: { taskId } }, h.call());
    assert.equal(summary.costSummary.totalRows, 1);
    assert.equal(summary.costSummary.totalTokens, 15);

    const strategy = await h.module.evaluation({ action: 'record-strategy-assessment', input: { taskId, estimator: 'MC', returns: [1, 2, 3] } }, h.call());
    assert.equal(strategy.strategy.status, 'estimated');
    assert.equal(strategy.strategy.n, 3);
    assert.ok(strategy.strategy.ci.low < 2 && strategy.strategy.ci.high > 2);

    const foreign = {
      actor: { principal: { id: 'other', kind: 'user' }, scopes: [{ kind: 'project', id: 'proj-other' }], isSubagent: false, roles: ['user'] },
      purpose: 'evaluation', requestId: 'foreign',
    };
    await assert.rejects(h.module.evaluation({ action: 'get-task-evaluation', taskId }, foreign), (error) => error instanceof DomainError && error.code === 'FORBIDDEN');
  } finally {
    await h.cleanup();
  }
});

test('native verification adapter runs the explicit host port, invalidates and revalidates', async () => {
  const h = await open('verify');
  try {
    const taskId = 'session-eval:turn:2';
    const ingested = await h.module.ingest({ action: 'envelope', envelope: {
      sourceKind: 'session_log', sourceId: 'session-eval:turn:2', sourceLocator: 'session://session-eval/events/1',
      recordedAt: '2026-03-01T00:00:01.000Z', occurredAt: '2026-03-01T00:00:00.000Z', scope: h.project,
      blocks: [{ ordinal: 0, content: 'Deploy target is staging.', locator: 'message:0' }],
    } }, h.call('capture'));
    assert.equal(ingested.ok, true);
    const remembered = await h.module.remember({ action: 'candidate', input: {
      content: 'Deploy target is staging.', kind: 'fact', scope: h.project,
      evidenceRefs: ingested.evidenceIds, predicate: null, confidence: 0.8,
    } }, h.call('tool'));
    const record = remembered.record;
    assert.ok(record?.id);
    const confirmed = await h.module.govern({ action: 'confirm', id: record.id, reason: 'owner confirmed claim', expectedRev: record.rev ?? 1 }, h.call('tool'));
    assert.equal(confirmed.record.status, 'active');

    const root = await h.module.verification({ action: 'register-scope-root', input: { scope: h.project, rootDir: h.dir } }, h.call('admin'));
    assert.equal(root.scopeRoot.scope.id, h.project.id);
    const contract = await h.module.verification({
      action: 'register-validation-contract',
      input: {
        memoryVersionId: record.id, claim: 'Deploy target is staging', expectedEffect: 'pass_supports_claim',
        commandId: 'unit-tests', coveragePath: 'tests/unit', cwd: h.dir, command: template(),
      },
    }, h.call('admin'));
    assert.equal(contract.contract.status, 'active');
    assert.equal(contract.contract.logicalId, record.id);
    assert.equal(contract.contract.timeoutMs, 5000);
    assert.equal(contract.contract.outputCap, 20);

    let captured = null;
    const passPort = {
      async run(request, ctx) {
        captured = request;
        assert.equal(ctx.purpose, 'admin');
        return {
          exitCode: 0, startedAt: '2026-03-01T00:00:01.000Z', endedAt: '2026-03-01T00:00:02.000Z',
          output: 'all tests passed', workspaceFingerprint: 'fp-ts-1', commit: 'c0ffee', hostServiceVersion: 'host-ts/1',
        };
      },
    };
    const passed = await h.module.verificationRun({ contractId: contract.contract.id, command: template(), taskId }, h.call('admin'), passPort);
    assert.equal(passed.executed, true);
    assert.equal(passed.outcomeClass, 'verified_success');
    assert.equal(passed.run.contractId, contract.contract.id);
    assert.equal(passed.run.workspaceFingerprint, 'fp-ts-1');
    assert.equal(captured.argv.join(' '), 'cargo test');
    assert.equal(captured.cwd, h.dir);
    assert.equal(captured.timeoutMs, 5000);
    assert.equal(captured.outputCap, 20);

    const evaluated = await h.module.evaluation({ action: 'evaluate-task', input: {
      taskId, outcomeClass: 'completed_unverified', terminalOutcome: 'completed', observations: [],
    } }, h.call());
    assert.equal(evaluated.evaluate.outcome.outcomeClass, 'verified_success');
    assert.ok(evaluated.evaluate.outcome.verificationRunIds.includes(passed.run.id));

    const invalidated = await h.module.verification({
      action: 'invalidate-verification-runs',
      input: { workspaceFingerprint: 'fp-ts-2', reason: 'workspace changed' },
    }, h.call('admin'));
    assert.deepEqual(invalidated.invalidation.invalidatedRunIds, [passed.run.id]);
    assert.deepEqual(invalidated.invalidation.suspendedContractIds, [contract.contract.id]);
    assert.equal(invalidated.invalidation.revalidationIds.length, 1);
    const suspended = await h.module.verification({ action: 'get-validation-contract', id: contract.contract.id }, h.call('admin'));
    assert.equal(suspended.contract.status, 'suspended');

    const revalidatePort = {
      async run() {
        return {
          exitCode: 0, startedAt: '2026-03-01T00:00:30.000Z', endedAt: '2026-03-01T00:00:31.000Z',
          output: 'ok', workspaceFingerprint: 'fp-ts-2', commit: 'c0ffee', hostServiceVersion: 'host-ts/1',
        };
      },
    };
    const revalidated = await h.module.verificationRun({ contractId: contract.contract.id, command: template(), taskId }, h.call('admin'), revalidatePort);
    assert.equal(revalidated.outcomeClass, 'verified_success');
    const active = await h.module.verification({ action: 'get-validation-contract', id: contract.contract.id }, h.call('admin'));
    assert.equal(active.contract.status, 'active');
    assert.ok(active.contract.revalidatedAt);
    const revalidations = await h.module.verification({ action: 'list-verification-revalidations', filter: { contractId: contract.contract.id } }, h.call('admin'));
    assert.equal(revalidations.revalidations[0].status, 'resolved');
    assert.equal(revalidations.revalidations[0].resolvedRunId, revalidated.run.id);

    const failingPort = { async run() { throw new Error('spawn failed'); } };
    const failed = await h.module.verificationRun({ command: template(), cwd: h.dir, taskId }, h.call('admin'), failingPort);
    assert.equal(failed.executed, true);
    assert.equal(failed.outcomeClass, 'failed');
    assert.equal(failed.run.errorCode, 'HOST_PORT_FAILED');
    assert.equal(failed.run.errorCode, failed.reason);

    const audit = await h.module.verification({ action: 'list-verification-audit', filter: { contractId: contract.contract.id } }, h.call('admin'));
    const kinds = audit.audit.map((entry) => entry.kind);
    assert.ok(kinds.includes('validation_contract_registered'));
    assert.ok(kinds.includes('verification_run_recorded'));
    assert.ok(kinds.includes('validation_contract_revalidated'));
    assert.ok(kinds.includes('verification_run_invalidated'));
  } finally {
    await h.cleanup();
  }
});
