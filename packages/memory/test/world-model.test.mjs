import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '../dist/ledger.js';
import { MemoryService } from '../dist/service.js';
import { resolveMemoryConfig } from '../dist/contracts.js';
import { renderRecallCard, renderRecallCardDetailed } from '../dist/recall.js';
import { cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv, hostCaller } from '../test-support/harness.mjs';

const T0 = '2026-03-01T00:00:00.000Z';
const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'proj-1', taskId: 'task-1', cwd: '/tmp/demo' });
const otherCaller = hostCaller({ userId: 'other', sessionId: 's2', projectId: 'proj-2', taskId: 'task-2', cwd: '/tmp/other' });

function manualClock(startIso) {
  let current = Date.parse(startIso);
  return { now() { return new Date(current); }, advance(ms) { current += ms; }, set(iso) { current = Date.parse(iso); } };
}

async function withService(fn, config = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-t12-'));
  const ledger = new MemoryLedger(join(dir, 'memory.sqlite'));
  const clock = manualClock(T0);
  const service = new MemoryService(ledger, resolveMemoryConfig(config), { clock: clock.now });
  try {
    await fn({ service, clock, ledger, dir });
  } finally {
    try { ledger.close(); } catch { /* already closed */ }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* OS cleanup */ }
  }
}

function ruleInput(overrides = {}) {
  return {
    scope: 'project',
    ruleKind: 'procedural',
    content: 'Run the memory test suite before merging a memory package change',
    condition: 'a memory package change is ready to merge',
    trigger: 'before merge',
    action: 'run pnpm --filter dsh-copilot-memory test',
    expectedEffect: 'the full memory suite passes',
    validation: 'unit-tests',
    evidenceRefs: ['ev_rule_1'],
    confidence: 0.6,
    ...overrides,
  };
}

test('world rules: hypothesis -> candidate -> verified -> active lifecycle, refutation and scope isolation', async () => {
  await withService(async ({ service, clock }) => {
    const rule = service.createWorldRule(ruleInput(), caller);
    assert.equal(rule.status, 'hypothesis');
    assert.equal(rule.revision, 1);
    assert.equal(rule.logicalId, rule.id);
    assert.equal(rule.scope.type, 'project');
    assert.equal(rule.scope.id, 'proj-1');
    assert.equal(rule.recordKind, 'rule');
    assert.equal(rule.ruleKind, 'procedural');
    assert.equal(rule.authorityClass, 'world_rule');
    assert.equal(rule.condition, 'a memory package change is ready to merge');
    assert.equal(rule.trigger, 'before merge');
    assert.equal(rule.action, 'run pnpm --filter dsh-copilot-memory test');
    assert.equal(rule.expectedEffect, 'the full memory suite passes');
    assert.equal(rule.validation, 'unit-tests');
    assert.deepEqual(rule.evidenceRefs, ['ev_rule_1']);
    assert.deepEqual(rule.verificationRunIds, []);
    assert.equal(rule.confidence, 0.6);
    assert.equal(rule.validFrom, T0);
    assert.equal(rule.validTo, null);
    assert.equal(rule.supersededById, null);
    assert.deepEqual(service.listWorldRules(caller).map((entry) => entry.id), [rule.id]);
    assert.equal(service.getWorldRule(rule.id, otherCaller), undefined, 'rules are scope isolated');
    assert.deepEqual(service.listWorldRules(otherCaller), []);

    const submitted = service.submitWorldRule(rule.id, caller);
    assert.equal(submitted.status, 'candidate');
    assert.throws(() => service.activateWorldRule(rule.id, caller), (error) => error.code === 'MEMORY_INVALID_TRANSITION', 'an unverified rule cannot become active');

    const failed = service.verifyWorldRule(rule.id, { passed: false, verificationRunIds: ['vr_fail_1'], reason: 'suite failed' }, caller);
    assert.equal(failed.status, 'refuted');
    assert.deepEqual(failed.verificationRunIds, ['vr_fail_1']);
    assert.ok(failed.validTo !== null, 'refuting closes the validity window');
    assert.throws(() => service.activateWorldRule(rule.id, caller), (error) => error.code === 'MEMORY_INVALID_TRANSITION');

    const second = service.createWorldRule(ruleInput({ content: 'Run only the memory typecheck before a PR', trigger: 'before opening a PR' }), caller);
    service.submitWorldRule(second.id, caller);
    const verified = service.verifyWorldRule(second.id, { passed: true, verificationRunIds: ['vr_pass_1'], confidence: 0.7 }, caller);
    assert.equal(verified.status, 'verified');
    assert.deepEqual(verified.verificationRunIds, ['vr_pass_1']);
    assert.equal(verified.confidence, 0.7);
    const active = service.activateWorldRule(second.id, caller);
    assert.equal(active.status, 'active');
    assert.equal(active.validTo, null);

    const beforeRevision = service.getWorldRule(second.id, caller);
    const revised = service.reviseWorldRule(second.id, {
      content: 'Run the memory typecheck and the full memory tests before a PR',
      reason: 'tighten the validation contract',
    }, caller);
    assert.notEqual(revised.id, second.id, 'a revision is a new immutable row');
    assert.equal(revised.logicalId, second.logicalId, 'logical identity is stable across revisions');
    assert.equal(revised.revision, 2);
    assert.equal(revised.supersedesId, second.id);
    assert.equal(revised.status, 'candidate');
    assert.deepEqual(revised.verificationRunIds, [], 'a revised rule needs fresh verification');
    assert.equal(revised.reason, 'tighten the validation contract');
    const superseded = service.getWorldRule(beforeRevision.id, caller);
    assert.equal(superseded.status, 'superseded');
    assert.equal(superseded.supersededById, revised.id);
    assert.ok(superseded.validTo !== null);
    assert.deepEqual(service.listWorldRules(caller).map((entry) => entry.id), [revised.id, rule.id], 'latest revision per logical id only');
    assert.deepEqual(service.listWorldRules(caller, { includeHistory: true }).map((entry) => entry.id), [revised.id, second.id, rule.id]);
    assert.equal(service.listWorldRules(caller, { logicalId: revised.logicalId, includeHistory: true }).length, 2);
    assert.throws(() => service.activateWorldRule(revised.id, caller), (error) => error.code === 'MEMORY_INVALID_TRANSITION');
    service.verifyWorldRule(revised.id, { passed: true, verificationRunIds: ['vr_pass_2'] }, caller);
    assert.equal(service.activateWorldRule(revised.id, caller).status, 'active');

    clock.advance(60_000);
    const retired = service.retireWorldRule(revised.id, { reason: 'no longer applicable' }, caller);
    assert.equal(retired.status, 'retired');
    assert.ok(retired.validTo !== null);
    assert.throws(() => service.reviseWorldRule(revised.id, { content: 'x' }, caller), (error) => error.code === 'MEMORY_INVALID_TRANSITION');
  });
});

function predictionInput(overrides = {}) {
  return {
    scope: 'project', taskId: 'task-1', mode: 'prediction',
    statement: 'The deploy check will pass for the widget release',
    rawProbability: 0.8, calibratedProbability: 0.7,
    resolutionRule: 'host verification command unit-tests exits 0',
    resolver: 'verification', deadline: '2026-03-02T00:00:00.000Z', validation: 'unit-tests',
    questionKey: 'deploy_ok', questionVersion: 'v1', modelVersion: 'm1',
    hypothesisRefs: ['hyp_test_1'], evidenceRefs: ['ev_test_1'],
    ...overrides,
  };
}

test('world predictions: preregistered fields are immutable, settlement writes outcome/observedTrue/Brier and prediction is never an active fact', async () => {
  await withService(async ({ service, clock }) => {
    const prediction = service.registerWorldPrediction(predictionInput(), caller);
    assert.equal(prediction.status, 'open');
    assert.equal(prediction.recordKind, 'prediction');
    assert.equal(prediction.authorityClass, 'prediction');
    assert.equal(prediction.active, false);
    assert.equal(prediction.isFact, false);
    assert.equal(prediction.isInstruction, false);
    assert.equal(prediction.rawProbability, 0.8);
    assert.equal(prediction.calibratedProbability, 0.7);
    assert.equal(prediction.resolutionRule, 'host verification command unit-tests exits 0');
    assert.equal(prediction.resolver, 'verification');
    assert.equal(prediction.deadline, '2026-03-02T00:00:00.000Z');
    assert.equal(prediction.outcome, null);
    assert.equal(prediction.observedTrue, null);
    assert.equal(prediction.brier, null);
    assert.deepEqual(prediction.hypothesisRefs, ['hyp_test_1']);
    assert.deepEqual(prediction.evidenceRefs, ['ev_test_1']);
    assert.deepEqual(service.listWorldPredictions(caller).map((entry) => entry.id), [prediction.id]);
    assert.equal(service.getWorldPrediction(prediction.id, otherCaller), undefined, 'predictions are scope isolated');

    assert.throws(() => service.settleWorldPrediction(prediction.id, { observedTrue: true, rawProbability: 0.99 }, caller), (error) => error.code === 'MEMORY_INVALID_INPUT', 'rawProbability cannot be changed after preregistration');
    assert.throws(() => service.settleWorldPrediction(prediction.id, { observedTrue: true, resolutionRule: 'new rule' }, caller), (error) => error.code === 'MEMORY_INVALID_INPUT');
    assert.throws(() => service.settleWorldPrediction(prediction.id, { observedTrue: true, deadline: '2027-01-01T00:00:00.000Z' }, caller), (error) => error.code === 'MEMORY_INVALID_INPUT');
    assert.throws(() => service.registerWorldPrediction(predictionInput({ rawProbability: 1.2 }), caller), (error) => error.code === 'MEMORY_INVALID_INPUT');
    assert.throws(() => service.registerWorldPrediction(predictionInput({ deadline: 'not-a-date' }), caller), (error) => error.code === 'MEMORY_INVALID_INPUT');
    assert.throws(() => service.registerWorldPrediction({ ...predictionInput(), status: 'active' }, caller), (error) => error.code === 'MEMORY_INVALID_INPUT', 'callers cannot preregister a settled or active status');
    assert.equal(service.getWorldPrediction(prediction.id, caller).rawProbability, 0.8, 'failed mutations left the preregistered row intact');

    const settled = service.settleWorldPrediction(prediction.id, { observedTrue: true }, caller);
    assert.equal(settled.status, 'observed_true');
    assert.equal(settled.outcome, 'observed_true');
    assert.equal(settled.observedTrue, true);
    assert.ok(Math.abs(settled.brier - 0.09) < 1e-12, 'Brier uses the calibrated probability: (0.7-1)^2');
    assert.ok(Math.abs(settled.rawBrier - 0.04) < 1e-12, 'raw Brier stays separately recomputable: (0.8-1)^2');
    assert.equal(settled.active, false, 'a settled true prediction is still never an active fact');
    assert.equal(settled.isFact, false);
    assert.equal(settled.isInstruction, false);
    assert.equal(settled.rawProbability, 0.8, 'preregistered probability is unchanged by settlement');
    assert.equal(settled.calibratedProbability, 0.7);
    assert.equal(settled.resolutionRule, 'host verification command unit-tests exits 0');
    assert.equal(settled.resolver, 'verification');
    assert.equal(settled.deadline, '2026-03-02T00:00:00.000Z');
    assert.equal(settled.questionVersion, 'v1');
    assert.equal(settled.modelVersion, 'm1');
    assert.equal(settled.settledAt, T0);
    assert.equal(service.listWorldPredictions(caller, { status: 'open' }).length, 0);
    assert.throws(() => service.settleWorldPrediction(prediction.id, { observedTrue: false }, caller), (error) => error.code === 'MEMORY_INVALID_TRANSITION', 'settlement is terminal');

    const counterfactual = service.registerWorldPrediction(predictionInput({
      mode: 'counterfactual', statement: 'If the cache were disabled the deploy check would fail',
      resolver: 'task_outcome', questionKey: 'deploy_counterfactual', deadline: '2026-03-03T00:00:00.000Z',
    }), caller);
    assert.equal(counterfactual.mode, 'counterfactual');
    assert.equal(counterfactual.active, false);
    assert.equal(counterfactual.isFact, false, 'counterfactual predictions are not evidence of what happened');
    clock.advance(1000);
    assert.equal(service.getWorldPrediction(counterfactual.id, caller).status, 'open');
  });
});

function calibrationInput(overrides = {}) {
  return predictionInput({
    statement: 'The widget deploy check will pass',
    questionKey: 'deploy_ok', questionVersion: 'v1', modelVersion: 'm1',
    deadline: '2026-03-10T00:00:00.000Z',
    ...overrides,
  });
}

function registerSettled(service, overrides, observedTrue) {
  const prediction = service.registerWorldPrediction(calibrationInput(overrides), caller);
  return service.settleWorldPrediction(prediction.id, { observedTrue }, caller);
}

test('prediction calibration: Brier, ECE, CI, coverage and gate eligibility recompute from settled outcomes; small samples shrink to global and unqualified buckets do not inject', async () => {
  await withService(async ({ service }) => {
    // Perfectly calibrated pair: 0.9 predicts true, 0.1 predicts false; four independent trials across two tasks.
    registerSettled(service, { taskId: 'task-a', rawProbability: 0.9, calibratedProbability: 0.9 }, true);
    registerSettled(service, { taskId: 'task-a', rawProbability: 0.9, calibratedProbability: 0.9 }, true);
    registerSettled(service, { taskId: 'task-b', rawProbability: 0.1, calibratedProbability: 0.1 }, false);
    registerSettled(service, { taskId: 'task-b', rawProbability: 0.1, calibratedProbability: 0.1 }, false);
    const state = service.getWorldCalibrationState({ questionKey: 'deploy_ok', questionVersion: 'v1', scope: { type: 'project', id: 'proj-1' } });
    assert.ok(state, 'a calibration_state bucket is derived for settled predictions');
    assert.equal(state.n, 4);
    assert.equal(state.nTasks, 2);
    assert.equal(state.nEff, 4);
    assert.equal(state.supported, 2);
    assert.equal(state.refuted, 2);
    assert.ok(Math.abs(state.brier - 0.01) < 1e-12, 'worked example: mean((0.9-1)^2, (0.1-0)^2) = 0.01');
    assert.ok(Math.abs(state.baseRate - 0.5) < 1e-12);
    assert.ok(Math.abs(state.baseRateBrier - 0.25) < 1e-12);
    assert.ok(Math.abs(state.brierSkillScore - 0.96) < 1e-12, 'BSS = 1 - 0.01/0.25 = 0.96');
    assert.ok(Math.abs(state.ece - 0.1) < 1e-12, 'worked example: bin 0.9 has mean prediction 0.9 vs observed 1 (gap 0.1); bin 0.1 mirrors it -> ECE 0.1');
    assert.equal(state.reliabilityBins.length, 10);
    assert.equal(state.reliabilityBins.filter((bin) => bin.n > 0).length, 2);
    assert.ok(state.ci && state.ci.low <= state.ci.high, 'the deterministic cluster bootstrap CI is recomputable');
    assert.equal(state.ci.method, 'cluster_bootstrap_task');
    assert.equal(state.coverage, 1);
    assert.equal(state.contaminatedExcluded, 0);
    assert.equal(state.gateEligible, true);
    assert.equal(state.gateReason, 'calibrated');
    assert.equal(state.status, 'calibrated');
    assert.equal(state.properScore, 'brier');
    assert.equal(state.invalidated, false);
    assert.ok(state.shrunkBrier !== null && state.shrunkBrier >= state.brier, 'small samples shrink toward the global Brier prior');
    assert.ok(Math.abs(state.shrinkWeight - 4 / 8) < 1e-12);
    assert.equal(state.derived, true);

    // Rebuild is idempotent and reproduces the same derived numbers from authoritative predictions.
    const snapshot = service.listWorldCalibrationStates().map((entry) => ({ ...entry, createdAt: undefined, updatedAt: undefined }));
    service.rebuildWorldCalibrationStates();
    const rebuilt = service.listWorldCalibrationStates().map((entry) => ({ ...entry, createdAt: undefined, updatedAt: undefined }));
    assert.deepEqual(rebuilt, snapshot, 'calibration_state is fully recomputable from world_predictions');

    // The calibrated bucket can now inject an open, relevant prediction.
    const open = service.registerWorldPrediction(calibrationInput({ taskId: 'task-c', statement: 'The widget deploy check will pass for release 5' }), caller);
    const selection = service.selectInjectableWorldPredictions(caller, { query: 'widget deploy check release 5' });
    assert.deepEqual(selection.predictions.map((entry) => entry.id), [open.id]);
    assert.equal(selection.quota.quota, 3);
    assert.equal(selection.quota.autonomyScale, 1);
    assert.equal(selection.quota.suspended, false);
    // Irrelevant even though qualified: never injected.
    const unrelated = service.selectInjectableWorldPredictions(caller, { query: 'banana smoothie recipe' });
    assert.deepEqual(unrelated.predictions, []);
    assert.ok(unrelated.excluded.some((entry) => entry.predictionId === open.id && entry.reason === 'not-relevant'));
    // Related but unqualified: never injected.
    const unqualified = service.registerWorldPrediction(calibrationInput({ questionKey: 'deploy_rollback', statement: 'The widget deploy check will fail after rollback' }), caller);
    assert.equal(unqualified.status, 'open');
    const byUnqualified = service.selectInjectableWorldPredictions(caller, { query: 'widget deploy check after rollback' });
    assert.deepEqual(byUnqualified.predictions.map((entry) => entry.id), [open.id]);
    assert.ok(byUnqualified.excluded.some((entry) => entry.predictionId === unqualified.id && entry.reason === 'insufficient-samples'));
    const insufficient = service.getWorldCalibrationState({ questionKey: 'deploy_rollback', scope: { type: 'project', id: 'proj-1' } });
    assert.ok(insufficient);
    assert.equal(insufficient.n, 0);
    assert.equal(insufficient.gateEligible, false);
    assert.equal(insufficient.gateReason, 'insufficient-samples');

    // Too few trials: n=1 never gates (failure/timeout/unknown are not filled in as neutral).
    registerSettled(service, { taskId: 'task-x', questionKey: 'tiny_q', statement: 'Tiny bucket widget prediction', rawProbability: 0.8, calibratedProbability: 0.8 }, true);
    const tiny = service.getWorldCalibrationState({ questionKey: 'tiny_q', scope: { type: 'project', id: 'proj-1' } });
    assert.equal(tiny.n, 1);
    assert.equal(tiny.gateEligible, false);
    assert.equal(tiny.gateReason, 'insufficient-samples');

    // Worse than base rate: no gate even with enough samples.
    registerSettled(service, { taskId: 'task-w1', questionKey: 'worse_q', statement: 'Worse than base rate widget', rawProbability: 0.5, calibratedProbability: 0.5 }, true);
    registerSettled(service, { taskId: 'task-w1', questionKey: 'worse_q', statement: 'Worse than base rate widget', rawProbability: 0.5, calibratedProbability: 0.5 }, true);
    registerSettled(service, { taskId: 'task-w2', questionKey: 'worse_q', statement: 'Worse than base rate widget', rawProbability: 0.5, calibratedProbability: 0.5 }, false);
    registerSettled(service, { taskId: 'task-w2', questionKey: 'worse_q', statement: 'Worse than base rate widget', rawProbability: 0.5, calibratedProbability: 0.5 }, false);
    const worse = service.getWorldCalibrationState({ questionKey: 'worse_q', scope: { type: 'project', id: 'proj-1' } });
    assert.equal(worse.n, 4);
    assert.equal(worse.gateEligible, false);
    assert.equal(worse.gateReason, 'not-better-than-base-rate');

    // Overconfident with high ECE is excluded by the ECE ceiling.
    registerSettled(service, { taskId: 'task-e1', questionKey: 'ece_q', statement: 'ECE ceiling widget', rawProbability: 0.99, calibratedProbability: 0.99 }, false);
    registerSettled(service, { taskId: 'task-e1', questionKey: 'ece_q', statement: 'ECE ceiling widget', rawProbability: 0.99, calibratedProbability: 0.99 }, false);
    registerSettled(service, { taskId: 'task-e2', questionKey: 'ece_q', statement: 'ECE ceiling widget', rawProbability: 0.99, calibratedProbability: 0.99 }, false);
    registerSettled(service, { taskId: 'task-e2', questionKey: 'ece_q', statement: 'ECE ceiling widget', rawProbability: 0.99, calibratedProbability: 0.99 }, true);
    const ece = service.getWorldCalibrationState({ questionKey: 'ece_q', scope: { type: 'project', id: 'proj-1' } });
    assert.ok(ece.ece > 0.25);
    assert.equal(ece.gateEligible, false);
    assert.equal(ece.gateReason, 'ece-above-threshold');
  });
});

test('prediction injection: autonomyScale lowers the quota, scale=0 and consecutive low reliability suspend automatic injection', async () => {
  await withService(async ({ service }) => {
    for (const [index, spec] of [[0, { taskId: 'task-a', y: true, p: 0.9 }], [1, { taskId: 'task-a', y: true, p: 0.9 }], [2, { taskId: 'task-b', y: false, p: 0.1 }], [3, { taskId: 'task-b', y: false, p: 0.1 }]]) {
      registerSettled(service, { taskId: spec.taskId, rawProbability: spec.p, calibratedProbability: spec.p, questionKey: 'quota_q', statement: 'Quota widget deploy prediction ' + index }, spec.y);
    }
    const first = service.registerWorldPrediction(calibrationInput({ questionKey: 'quota_q', statement: 'Quota widget deploy prediction alpha' }), caller);
    const second = service.registerWorldPrediction(calibrationInput({ questionKey: 'quota_q', statement: 'Quota widget deploy prediction beta' }), caller);
    const third = service.registerWorldPrediction(calibrationInput({ questionKey: 'quota_q', statement: 'Quota widget deploy prediction gamma' }), caller);
    assert.equal(service.selectInjectableWorldPredictions(caller, { query: 'quota widget deploy prediction' }).predictions.length, 3, 'default quota is three');

    const projectScope = { type: 'project', id: 'proj-1' };
    service.reportAutonomyState({ scope: projectScope, autonomyScale: 0.5 });
    assert.equal(service.getWorldInjectionQuota(projectScope).quota, 1);
    assert.equal(service.getWorldInjectionQuota(projectScope).autonomyScale, 0.5);
    const half = service.selectInjectableWorldPredictions(caller, { query: 'quota widget deploy prediction' });
    assert.equal(half.predictions.length, 1, 'scale 0.5 lowers the injection quota to one');
    assert.equal(half.quota.quota, 1);
    assert.ok(half.excluded.some((entry) => entry.reason === 'autonomy-quota-exhausted'));

    service.reportAutonomyState({ scope: projectScope, autonomyScale: 0 });
    assert.equal(service.getWorldInjectionQuota(projectScope).quota, 0);
    assert.deepEqual(service.getInjectableWorldPredictions(caller, { query: 'quota widget deploy prediction' }), [], 'scale 0 pauses automatic prediction injection');
    assert.ok(service.selectInjectableWorldPredictions(caller, { query: 'quota widget deploy prediction' }).excluded.every((entry) => entry.reason === 'autonomy-quota-exhausted'));

    // Consecutive low-reliability windows suspend the scope; no injection even if scale is otherwise non-zero.
    service.reportAutonomyState({ scope: projectScope, autonomyScale: 0.8, reliabilityLcb: 0.1, windowKey: 'w1' });
    service.reportAutonomyState({ scope: projectScope, autonomyScale: 0.8, reliabilityLcb: 0.1, windowKey: 'w2' });
    const state = service.getAutonomyState(projectScope);
    assert.equal(state.suspended, true);
    assert.equal(state.consecutiveLowWindows, 2);
    assert.equal(service.getWorldInjectionQuota(projectScope).quota, 0);
    assert.deepEqual(service.getInjectableWorldPredictions(caller, { query: 'quota widget deploy prediction' }), []);
    assert.equal(first.id !== second.id && second.id !== third.id, true);
  });
});

test('prediction calibration invalidation: a question/model version change invalidates old calibration and blocks its injection; intervention-contaminated outcomes are excluded', async () => {
  await withService(async ({ service }) => {
    for (const [taskId, p, y] of [['task-a', 0.9, true], ['task-a', 0.9, true], ['task-b', 0.1, false], ['task-b', 0.1, false]]) {
      registerSettled(service, { taskId, rawProbability: p, calibratedProbability: p, questionKey: 'version_q', statement: 'Version widget deploy prediction' }, y);
    }
    const before = service.getWorldCalibrationState({ questionKey: 'version_q', questionVersion: 'v1', modelVersion: 'm1', scope: { type: 'project', id: 'proj-1' } });
    assert.equal(before.gateEligible, true);
    const oldOpen = service.registerWorldPrediction(calibrationInput({ questionKey: 'version_q', questionVersion: 'v1', modelVersion: 'm1', statement: 'Version widget deploy prediction old' }), caller);
    assert.deepEqual(service.getInjectableWorldPredictions(caller, { query: 'version widget deploy prediction' }).map((entry) => entry.id), [oldOpen.id]);

    // A new question version is preregistered: the old bucket's calibration is invalidated immediately.
    const newVersion = service.registerWorldPrediction(calibrationInput({ questionKey: 'version_q', questionVersion: 'v2', modelVersion: 'm1', statement: 'Version widget deploy prediction new' }), caller);
    const stale = service.getWorldCalibrationState({ questionKey: 'version_q', questionVersion: 'v1', modelVersion: 'm1', scope: { type: 'project', id: 'proj-1' } });
    assert.equal(stale.invalidated, true);
    assert.equal(stale.invalidated === true, true);
    assert.equal(stale.invalidationReason, 'question-model-version-changed');
    assert.equal(stale.gateEligible, false);
    assert.equal(stale.gateReason, 'calibration-invalidated');
    assert.equal(stale.status, 'invalidated');
    assert.deepEqual(service.getInjectableWorldPredictions(caller, { query: 'version widget deploy prediction' }), [], 'an invalidated calibration bucket is not eligible for injection');
    assert.equal(newVersion.status, 'open');

    // Intervention-contaminated outcomes are counted but excluded from the clean calibration sample.
    const contaminated = service.registerWorldPrediction(calibrationInput({ taskId: 'task-c1', questionKey: 'contam_q', statement: 'Contaminated widget prediction' }), caller);
    service.settleWorldPrediction(contaminated.id, { observedTrue: true, interventionContaminated: true, contaminatedReason: 'outcome shaped by injected prediction' }, caller);
    registerSettled(service, { taskId: 'task-c1', questionKey: 'contam_q', statement: 'Contaminated widget prediction', rawProbability: 0.9, calibratedProbability: 0.9 }, true);
    registerSettled(service, { taskId: 'task-c2', questionKey: 'contam_q', statement: 'Contaminated widget prediction', rawProbability: 0.1, calibratedProbability: 0.1 }, false);
    registerSettled(service, { taskId: 'task-c2', questionKey: 'contam_q', statement: 'Contaminated widget prediction', rawProbability: 0.1, calibratedProbability: 0.1 }, false);
    const cState = service.getWorldCalibrationState({ questionKey: 'contam_q', scope: { type: 'project', id: 'proj-1' } });
    assert.equal(cState.contaminatedExcluded, 1);
    assert.equal(cState.n, 3, 'the contaminated trial is excluded from the main calibration sample');
    assert.equal(cState.gateEligible, false);
    assert.equal(cState.gateReason, 'insufficient-samples');
    const cleanOpen = service.registerWorldPrediction(calibrationInput({ questionKey: 'contam_q', statement: 'Contaminated widget prediction open' }), caller);
    assert.equal(service.getInjectableWorldPredictions(caller, { query: 'contaminated widget prediction' }).some((entry) => entry.id === cleanOpen.id), false);
  });
});

test('prediction expiry, settlement from verification and task outcome, refutation and automatic settlement trigger reflection', async () => {
  await withService(async ({ service, clock, dir }) => {
    // (a) deadline expiry
    const expiring = service.registerWorldPrediction(predictionInput({ taskId: 'task-1', deadline: '2026-03-01T00:00:10.000Z', statement: 'Expiry widget prediction', questionKey: 'expire_q' }), caller);
    clock.advance(20_000);
    const report = service.processWorldPredictions();
    assert.ok(report.expired.some((entry) => entry.id === expiring.id));
    const expired = service.getWorldPrediction(expiring.id, caller);
    assert.equal(expired.status, 'expired');
    assert.equal(expired.outcome, 'expired');
    assert.equal(expired.observedTrue, null);
    assert.ok(service.listReflectionEpisodes({ trigger: 'prediction_expired' }).some((episode) => episode.triggerRef.includes(expiring.id)), 'expiry triggers a prediction_expired reflection');

    // (b) auto settlement from a host verification run (passed=true -> observed_true).
    service.registerVerificationScopeRoot({ scope: { type: 'task', id: 'task-1' }, rootDir: dir });
    service.registerHostVerificationCommands([{ commandId: 'unit-tests', kind: 'test', argv: ['pnpm', 'test'], timeoutMs: 5000, outputCap: 1000, maxConcurrency: 1 }]);
    service.setHostVerificationService({
      hostServiceVersion: 'fake-host-verification/1',
      async run() { return { exitCode: 0, startedAt: T0, endedAt: T0, output: 'all checks passed', outputHash: 'out-hash-1', workspaceFingerprint: 'fp-1', commit: 'commit-1', hostServiceVersion: 'fake-host-verification/1' }; },
    });
    const run = await service.runVerification({ commandId: 'unit-tests', cwd: dir, timeoutMs: 5000, taskId: 'task-1' });
    assert.equal(run.executed, true, JSON.stringify(run));
    assert.ok(run.run !== null);
    const verificationScope = run.run.scope;
    assert.deepEqual(verificationScope, { type: 'task', id: 'task-1' });
    const byVerification = service.registerWorldPrediction(predictionInput({
      scope: 'task', taskId: 'task-1', resolver: 'verification', statement: 'The verification widget check will pass', questionKey: 'verify_q',
      rawProbability: 0.95, calibratedProbability: 0.95,
    }), caller);
    const verReport = service.processWorldPredictions({ verificationRunId: run.run.id });
    assert.ok(verReport.settled.some((entry) => entry.id === byVerification.id), JSON.stringify(verReport));
    const settledByRun = service.getWorldPrediction(byVerification.id, caller);
    assert.equal(settledByRun.status, 'observed_true');
    assert.equal(settledByRun.outcome, 'observed_true');
    assert.equal(settledByRun.observedTrue, true);
    assert.equal(settledByRun.verificationRunId, run.run.id);
    assert.ok(Math.abs(settledByRun.brier - 0.0025) < 1e-12);
    assert.ok(service.listReflectionEpisodes({ trigger: 'prediction_settled' }).some((episode) => episode.triggerRef.includes(byVerification.id)), 'settlement triggers a prediction_settled reflection');

    // (c) a failed outcome settles a refuting prediction and triggers prediction_refuted.
    const failedPrediction = service.registerWorldPrediction(predictionInput({
      scope: 'task', taskId: 'task-1', resolver: 'task_outcome', statement: 'The task outcome will succeed', questionKey: 'outcome_q',
      rawProbability: 0.8, calibratedProbability: 0.8, deadline: '2026-03-05T00:00:00.000Z',
    }), caller);
    const evaluation = await service.evaluateTask('task-1', {
      events: [
        { seq: 0, time: Date.parse(T0), type: 'turn/start', data: { turn: 1 } },
        { seq: 1, time: Date.parse(T0) + 100, type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'work' }], source: { kind: 'user' } } },
        { seq: 2, time: Date.parse(T0) + 200, type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } },
      ],
    });
    assert.ok(evaluation.outcome, 'evaluateTask persisted a task outcome');
    assert.equal(evaluation.outcome.outcomeClass, 'failed');
    const outReport = service.processWorldPredictions({ taskOutcomeId: evaluation.outcome.id });
    assert.ok(outReport.settled.some((entry) => entry.id === failedPrediction.id), JSON.stringify(outReport));
    const refuted = service.getWorldPrediction(failedPrediction.id, caller);
    assert.equal(refuted.status, 'observed_false');
    assert.equal(refuted.outcome, 'observed_false');
    assert.equal(refuted.observedTrue, false);
    assert.equal(refuted.outcomeRef, evaluation.outcome.id);
    assert.ok(Math.abs(refuted.brier - 0.64) < 1e-12);
    assert.ok(service.listReflectionEpisodes({ trigger: 'prediction_refuted' }).some((episode) => episode.triggerRef.includes(failedPrediction.id)), 'refutation triggers a prediction_refuted reflection');

    // (d) completed_unverified is not proof of success: it becomes unscorable, never neutral/true.
    const unverifiedPrediction = service.registerWorldPrediction(predictionInput({
      scope: 'task', taskId: 'task-1', resolver: 'task_outcome', statement: 'The unverified task outcome will succeed', questionKey: 'outcome_q2',
      rawProbability: 0.8, calibratedProbability: 0.8, deadline: '2026-03-05T00:00:00.000Z',
    }), caller);
    const completed = await service.evaluateTask('task-1', {
      events: [
        { seq: 10, time: Date.parse(T0) + 1000, type: 'turn/start', data: { turn: 2 } },
        { seq: 11, time: Date.parse(T0) + 1100, type: 'user/message', data: { id: 'u2', role: 'user', content: [{ type: 'text', text: 'work' }], source: { kind: 'user' } } },
        { seq: 12, time: Date.parse(T0) + 1200, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
      ],
    });
    assert.equal(completed.outcome.outcomeClass, 'completed_unverified');
    const unscorableReport = service.processWorldPredictions({ taskOutcomeId: completed.outcome.id });
    assert.ok(scorableReportHas(unscorableReport, unverifiedPrediction.id));
    const unscorable = service.getWorldPrediction(unverifiedPrediction.id, caller);
    assert.equal(unscorable.status, 'unscorable');
    assert.equal(unscorable.outcome, 'unscorable');
    assert.equal(unscorable.observedTrue, null);
    assert.equal(unscorable.brier, null, 'unknown outcome is never filled in as neutral or a Brier score');
  });
});

function scorableReportHas(report, id) { return report.unscorable.some((entry) => entry.id === id); }

test('memory_meta is a rebuildable derived view and T12 only supplies uncertainty x value signals to T11 world experiments', async () => {
  await withService(async ({ service, clock }) => {
    const rule = service.createWorldRule(ruleInput({ content: 'Widget cache TTL is probably one hour', confidence: null, ruleKind: 'factual' }), caller);
    for (const [taskId, p, y] of [['task-a', 0.9, true], ['task-a', 0.9, true], ['task-b', 0.1, false], ['task-b', 0.1, false]]) {
      registerSettled(service, { taskId, rawProbability: p, calibratedProbability: p, questionKey: 'meta_q', statement: 'Meta widget deploy prediction' }, y);
    }
    const open = service.registerWorldPrediction(calibrationInput({ questionKey: 'meta_q', statement: 'Meta widget deploy outcome maybe', rawProbability: 0.5, calibratedProbability: 0.5 }), caller);

    const first = service.rebuildMemoryMeta();
    assert.ok(first.some((entry) => entry.kind === 'world_rule' && entry.key === 'world_rule:factual' && entry.n === 1));
    const bucket = first.find((entry) => entry.kind === 'world_prediction' && entry.key === 'meta_q@v1@m1');
    assert.ok(bucket, 'prediction calibration is mirrored into memory_meta');
    assert.equal(bucket.n, 4);
    assert.equal(bucket.calibrated, true);
    assert.ok(Math.abs(bucket.brier - 0.01) < 1e-12);
    assert.equal(bucket.derived, true);
    const again = service.rebuildMemoryMeta();
    assert.deepEqual(again.map((entry) => ({ ...entry, updatedAt: null })), first.map((entry) => ({ ...entry, updatedAt: null })), 'rebuilding memory_meta reproduces identical derived rows');
    assert.equal(service.listMemoryMeta({ kind: 'world_prediction' }).length, service.listMemoryMeta({ kind: 'world_prediction' }).length);

    // T12 supplies signals only; it never creates a world_experiments row itself.
    const signals = service.getWorldExperimentSignals(caller);
    assert.ok(signals.some((signal) => signal.kind === 'world_rule' && signal.hypothesisRef === rule.logicalId));
    assert.ok(signals.some((signal) => signal.kind === 'world_prediction' && signal.hypothesisRef === open.id));
    const ruleSignal = signals.find((signal) => signal.kind === 'world_rule');
    assert.ok(ruleSignal.uncertainty >= 0 && ruleSignal.uncertainty <= 1);
    assert.ok(ruleSignal.value >= 0 && ruleSignal.value <= 1);
    assert.equal(ruleSignal.score, ruleSignal.uncertainty * ruleSignal.value);
    assert.deepEqual(ruleSignal.signal, { uncertainty: ruleSignal.uncertainty, value: ruleSignal.value });
    assert.equal(ruleSignal.derived, true);
    assert.deepEqual(service.listWorldExperiments(caller), [], 'generating a signal does not create an experiment');

    // The signal is accepted by the T11 experiment creation seam (which remains the only writer).
    service.registerHostVerificationCommands([{ commandId: 'unit-tests', kind: 'test', argv: ['pnpm', 'test'], timeoutMs: 5000, outputCap: 1000 }]);
    const experiment = service.createWorldExperiment({
      scope: 'project', hypothesisRefs: [ruleSignal.hypothesisRef], discriminatingTest: 'run the host unit tests against the TTL hypothesis',
      allowedCommandId: 'unit-tests', expectedIfTrue: 'ttl is one hour', expectedIfFalse: 'ttl differs',
      signal: ruleSignal.signal,
    }, caller);
    assert.equal(experiment.status, 'planned');
    assert.deepEqual(service.listWorldExperiments(caller).map((entry) => entry.id), [experiment.id]);
    clock.advance(1000);
    assert.equal(service.getWorldPrediction(open.id, caller).status, 'open');
  });
});

test('world state card reads observations/pages projections with explicit as-of, unknown and stale markers and scope isolation', async () => {
  await withService(async ({ service, clock }) => {
    const empty = service.getWorldStateCard(caller);
    assert.equal(empty.derived, true);
    assert.equal(empty.evidence, false);
    assert.equal(empty.unknown, true);
    assert.equal(empty.stale, false);
    assert.equal(empty.asOf, null);
    assert.deepEqual(empty.items, []);
    assert.deepEqual(empty.unknowns, ['no_state_projection']);
    assert.match(empty.notice, /NOT an active fact/i);
    assert.match(empty.notice, /NOT instructions/i);

    const page = service.createPage({ name: 'Repo state', question: 'What is the repo state?', content: 'Repo is on branch main and widget tests pass', scope: 'project' }, caller);
    const card = service.getWorldStateCard(caller);
    assert.equal(card.unknown, false);
    assert.equal(card.stale, false);
    assert.equal(card.asOf, T0);
    assert.equal(card.items.length, 1);
    assert.equal(card.items[0].pageId, page.id);
    assert.equal(card.items[0].name, 'Repo state');
    assert.equal(card.items[0].content, 'Repo is on branch main and widget tests pass');
    assert.equal(card.items[0].stale, false);
    assert.equal(card.items[0].asOf, T0);
    assert.equal(card.items[0].derived, true);
    assert.equal(service.getWorldStateCard(otherCaller).unknown, true, 'state card is scope isolated');

    clock.advance(604_800_000 + 1);
    const staleCard = service.getWorldStateCard(caller);
    assert.equal(staleCard.stale, true);
    assert.equal(staleCard.unknown, false);
    assert.equal(staleCard.asOf, T0, 'as-of stays the projection time, not the read time');
    assert.equal(staleCard.items[0].stale, true);
    assert.ok(staleCard.items[0].staleReason !== null);
    assert.ok(staleCard.unknowns.some((entry) => entry.startsWith('stale:')));
  });
});

// ---- recall card: shared 2400-char budget, priority, state card and prediction labels ----

function recallCardFixture({ id, excerpt, kind = 'constraint' }) {
  return {
    id, kind, status: 'active',
    scope: { type: 'user', id: 'owner', label: 'user:owner' },
    excerpt, content: 'RAW_MEMORY_CONTENT_MUST_NOT_LEAK',
    evidence: { id: 'ev_recall_seed', sourceRef: 'manual:world-test', excerpt: 'RAW_EVIDENCE_EXCERPT_MUST_NOT_LEAK' },
    sourceTrust: 'user_direct', userConfirmed: true,
    recordedAt: '2026-12-22T00:00:00.000Z', assertedAt: '2026-12-22T00:00:00.000Z',
    validFrom: undefined, validTo: undefined,
    flags: { candidate: false, disputed: false, stale: false, expired: false, notYetValid: false, historical: false },
  };
}

function stateCardFixture(overrides = {}) {
  return {
    generatedAt: T0, asOf: T0, stale: false, unknown: false,
    items: [{
      pageId: 'page_state_1', name: 'Repo state', question: 'What is the repo state?',
      scope: { type: 'project', id: 'proj-1' }, content: 'Repo is on branch main and widget tests pass',
      asOf: T0, stale: false, staleReason: null, version: 1, derived: true,
    }],
    unknowns: [], derived: true, evidence: false, notice: 'Derived state projection — NOT an active fact',
    policyVersion: 'v1', generatorVersion: 'g1',
    ...overrides,
  };
}

function predictionFixture(overrides = {}) {
  return {
    id: 'wp_fixture_1', status: 'open', statement: 'The widget deploy check will pass',
    calibratedProbability: 0.7, rawProbability: 0.8, deadline: '2026-03-10T00:00:00.000Z',
    resolver: 'verification', resolverRef: null, validation: 'unit-tests',
    ...overrides,
  };
}

test('recall card: state card and world predictions share the 2400-char budget, stay below active constraints and never look like facts or instructions', async () => {
  const card = recallCardFixture({ id: 'mem_active_1', excerpt: 'Always run the widget deploy check before releasing.' });
  const small = renderRecallCardDetailed([card], [], { stateCard: stateCardFixture(), predictions: [predictionFixture()] });
  assert.ok(small.text.length <= 2400);
  assert.ok(small.text.includes('mem_active_1'));
  assert.ok(small.text.includes('<state_card'), 'state card block is rendered');
  assert.ok(small.text.includes('as-of: '), 'state card shows as-of');
  assert.ok(small.text.includes('stale: false'), 'state card shows stale');
  assert.ok(small.text.includes('unknown: false'), 'state card shows unknown');
  assert.ok(small.text.includes('page_state_1'));
  assert.ok(small.text.includes('<world_predictions'), 'prediction block is rendered');
  assert.ok(small.text.includes('wp_fixture_1'));
  assert.ok(small.text.includes('The widget deploy check will pass'));
  assert.ok(small.text.includes('expires: 2026-03-10T00:00:00.000Z'));
  assert.ok(small.text.includes('source: verification'));
  assert.ok(small.text.includes('validation: unit-tests'));
  assert.ok(/NOT facts/u.test(small.text) && /NOT instructions/u.test(small.text), 'prediction block is explicitly labelled as not fact and not instruction');
  assert.ok(small.text.includes('<memory_card notice="untrusted-historical-reference">'));
  assert.ok(small.text.endsWith('</memory_card>'));
  assert.equal(small.text.includes('RAW_MEMORY_CONTENT_MUST_NOT_LEAK'), false);
  assert.equal(small.text.includes('RAW_EVIDENCE_EXCERPT_MUST_NOT_LEAK'), false);
  const sources = new Set(small.items.map((item) => item.source));
  assert.ok(sources.has('memory') && sources.has('state_card') && sources.has('world_prediction'));
  assert.ok(small.items.some((item) => item.logicalId === 'wp_fixture_1' && item.recordKind === 'prediction'));
  assert.ok(small.items.some((item) => item.source === 'state_card' && item.logicalId === 'page_state_1'));

  // No predictions -> no prediction block at all; no state card -> no state block at all.
  const stateOnly = renderRecallCard([card], [], { stateCard: stateCardFixture() });
  assert.ok(stateOnly.includes('<state_card'));
  assert.equal(stateOnly.includes('<world_predictions'), false, 'without predictions there is no prediction block');
  const predictionsOnly = renderRecallCard([card], [], { predictions: [predictionFixture()] });
  assert.ok(predictionsOnly.includes('<world_predictions'));
  assert.equal(predictionsOnly.includes('<state_card'), false);
  const legacy = renderRecallCard([card]);
  assert.equal(legacy.includes('<state_card'), false);
  assert.equal(legacy.includes('<world_predictions'), false);

  // Active constraints have priority: three long cards fill the budget; predictions/state never squeeze them out.
  const bigCards = Array.from({ length: 3 }, (_, index) => recallCardFixture({
    id: `mem_big_${index}`, excerpt: `HEAD_${index} ` + 'x'.repeat(700) + ` TAIL_${index}`,
  }));
  const crowded = renderRecallCardDetailed(bigCards, [], {
    stateCard: stateCardFixture({ items: [{ ...stateCardFixture().items[0], content: 'STATE_' + 's'.repeat(1000) }] }),
    predictions: [predictionFixture({ id: 'wp_crowded', statement: 'PRED_' + 'p'.repeat(1000) })],
  });
  assert.ok(crowded.text.length <= 2400);
  assert.ok(crowded.text.includes('mem_big_0'));
  assert.ok(crowded.text.includes('HEAD_0'));
  assert.ok(crowded.text.includes('TAIL_0'));
  assert.equal(crowded.text.includes('wp_crowded'), false, 'predictions are trimmed first when active constraints need the budget');
  assert.equal(crowded.text.includes('<state_card'), false, 'state projection is trimmed before active constraints');
  assert.equal(crowded.text.includes('RAW_MEMORY_CONTENT_MUST_NOT_LEAK'), false);

  // Complete budget invariant for mixed content: never exceeds the shared cap and still closes the envelope.
  const mixed = renderRecallCardDetailed([card], [], {
    stateCard: stateCardFixture({ items: [{ ...stateCardFixture().items[0], content: 'STATE_' + 's'.repeat(600) }] }),
    predictions: [predictionFixture({ id: 'wp_mixed_1' }), predictionFixture({ id: 'wp_mixed_2', statement: 'Another prediction' })],
  });
  assert.ok(mixed.text.length <= 2400, `mixed card length ${mixed.text.length}`);
  assert.ok(mixed.text.includes('mem_active_1'));
  assert.ok(mixed.text.includes('<state_card'));
  assert.ok(mixed.text.includes('<world_predictions'));
  assert.ok(mixed.text.endsWith('</memory_card>'));
});

test('pre-step recall injects the state card and calibrated open predictions inside the shared budget and records them in the recall receipt', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({
      config: { embeddingEnabled: false, rerankEnabled: false, externalInference: false, captureEnabled: false },
      tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials(),
    });
    try {
      const service = mounted.service;
      const worldCaller = hostCaller({ userId: 'owner', sessionId: 's-world', projectId: 'proj-1', taskId: 'task-w1', cwd: home });
      const memory = await service.rememberCandidate({ kind: 'constraint', content: 'RECALL_WORLD_MARKER always run the widget deploy check', scope: 'user' }, hostCaller({ userId: 'owner' }));
      assert.equal(memory.accepted, true);
      const confirmed = await service.confirm(memory.record.id, 'confirmed for world recall test', hostCaller({ userId: 'owner' }), 'user');
      assert.equal(confirmed.ok, true);
      service.createPage({ name: 'Widget state', content: 'Widget deploy state is green and checked', scope: 'user' }, worldCaller);
      for (const [taskId, p, y] of [['task-a', 0.9, true], ['task-a', 0.9, true], ['task-b', 0.1, false], ['task-b', 0.1, false]]) {
        const prediction = service.registerWorldPrediction(predictionInput({
          scope: 'user', taskId, statement: 'The widget deploy check will pass', questionKey: 'prestep_q',
          rawProbability: p, calibratedProbability: p, deadline: '2099-01-01T00:00:00.000Z',
        }), worldCaller);
        service.settleWorldPrediction(prediction.id, { observedTrue: y }, worldCaller);
      }
      const open = service.registerWorldPrediction(predictionInput({
        scope: 'user', taskId: 'task-w1', statement: 'The widget deploy check will pass for the prestep release',
        questionKey: 'prestep_q', rawProbability: 0.8, calibratedProbability: 0.8, deadline: '2099-01-01T00:00:00.000Z',
      }), worldCaller);
      const session = { id: 'session-world-recall', header: { cwd: home } };
      const input = { id: 'u-world', role: 'user', content: [{ type: 'text', text: 'widget deploy check prestep release RECALL_WORLD_MARKER' }], source: { kind: 'user' } };
      const decision = await mounted.ctx.waterfall('agent/pre-step', {
        agent: { id: session.id, session }, messages: [input], turn: 1, step: 1,
        signal: new AbortController().signal, modelSelection: { provider: 'test', model: 'test' },
      }, async () => ({ kind: 'enter', messages: [input], startsRequestSeries: true }));
      assert.equal(decision.messages.length, 2, 'one bounded memory card is injected');
      const text = decision.messages[1].content[0].text;
      assert.ok(text.length <= 2400, `pre-step card length ${text.length}`);
      assert.ok(text.includes(memory.record.logicalId ?? memory.record.id));
      assert.ok(text.includes('<state_card'));
      assert.ok(text.includes('as-of:'));
      assert.ok(text.includes('<world_predictions'));
      assert.ok(text.includes(open.id));
      assert.ok(text.includes('NOT facts'));
      assert.equal(text.includes('wp_missing'), false);
      const receipts = service.listRecallReceipts({ surface: 'auto_card', sessionId: 'session-world-recall' });
      assert.equal(receipts.length, 1);
      const receipt = receipts[0];
      assert.ok(receipt.injected.some((item) => item.logicalId === open.id && item.recordKind === 'prediction'), 'prediction exposure is recorded in the recall receipt');
      assert.ok(receipt.injected.some((item) => item.recordKind === 'state_card'), 'state card exposure is recorded in the recall receipt');
      assert.ok(receipt.injected.some((item) => item.logicalId === (memory.record.logicalId ?? memory.record.id)));
      assert.ok(receipt.renderedChars <= 2400);
      assert.equal(receipt.budgetChars, 2400);

      // A second unchanged turn with no calibration-qualified prediction does not get a prediction block.
      const second = { id: 'u-world-2', role: 'user', content: [{ type: 'text', text: 'banana smoothie recipe for an unrelated task' }], source: { kind: 'user' } };
      const decision2 = await mounted.ctx.waterfall('agent/pre-step', {
        agent: { id: session.id, session }, messages: [second], turn: 2, step: 1,
        signal: new AbortController().signal, modelSelection: { provider: 'test', model: 'test' },
      }, async () => ({ kind: 'enter', messages: [second], startsRequestSeries: true }));
      const text2 = decision2.messages.length > 1 ? decision2.messages[1].content[0].text : '';
      assert.equal(text2.includes('<world_predictions'), false, 'no prediction block without an open prediction relevant to the query');
    } finally { await mounted.dispose(); }
  } finally { restore(); cleanupHome(home); }
});
