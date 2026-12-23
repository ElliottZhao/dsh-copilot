import { hostCaller } from '../test-support/harness.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MemoryLedger } from '../dist/ledger.js';
import { MemoryService } from '../dist/service.js';
import { resolveMemoryConfig } from '../dist/contracts.js';
import {
  AUTONOMY_BUDGET_R0_CONFIG, binomialLowerBound, computeAutonomyScale, evaluateAutonomyBudgetWindow,
} from '../dist/index.js';
import { runGrowthGateEval, evaluateGrowthGate, loadGrowthGateFixture } from '../eval/lib/growth-gate.mjs';
import { buildCapabilityAcceptanceMatrix, loadCapabilityAcceptanceManifest } from '../eval/lib/capability-acceptance.mjs';

const T0 = '2026-03-01T00:00:00.000Z';
const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'proj-1', taskId: 'task-1', cwd: '/tmp/demo' });

function manualClock(startIso) {
  let current = Date.parse(startIso);
  return { now() { return new Date(current); }, advance(ms) { current += ms; }, set(iso) { current = Date.parse(iso); } };
}

async function withService(fn, config = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-t15-'));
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

let seq = 0;
async function seedRecord(service) {
  seq += 1;
  const env = await service.ingestEnvelope({
    schemaVersion: 1, sourceKind: 'local_file', sourceId: 't15-src-' + seq,
    sourceLocator: '/t15/spec-' + seq + '.md', sourceTrust: 'host_verified', scope: 'task',
    chunks: [{ content: 'T15 policy evidence fixture ' + seq, locator: '/t15/spec-' + seq + '.md#L1', language: 'en' }],
  }, caller);
  assert.equal(env.ok, true, JSON.stringify(env));
  const evidenceId = env.envelope.evidenceIds[0];
  const admitted = await service.admitMemoryRecord({
    claim: 'T15 autonomy fixture claim ' + seq,
    memoryType: 'fact',
    recordKind: 'commitment',
    scope: 'task',
    context: {
      taskGoal: 'Exercise the autonomy budget', situation: 'In a T15 test',
      trigger: 'A verification evidence event', beforeState: 'Candidate evidence tier',
      action: 'Apply the evidence ladder', outcome: 'Policy decision recorded',
    },
    evidenceRefs: [{ evidenceId, locator: env.envelope.blocks[0].locator, relation: 'supports', independenceKey: 't15:' + seq }],
    confidenceInterval: { low: 0.5, high: 0.9, n: 1, method: 'test' },
    actor: 'agent', explicitKeep: true, evidenceTier: 'candidate',
  }, caller);
  assert.equal(admitted.ok, true, JSON.stringify(admitted));
  return admitted.record;
}

function promoteToProvisional(service, record) {
  const result = service.recordVerificationEvidence({
    memoryVersionId: record.versionId, kind: 'verification_pass',
    independenceKey: 'verify:' + record.logicalId + ':a', coveragePath: 'tests/a:' + record.logicalId, hardVerified: true,
  });
  assert.equal(result.decision.decisionCode, 'promoted_to_provisional', JSON.stringify(result.decision));
  return result.record;
}

function predictionInput(overrides = {}) {
  return {
    taskId: caller.taskId, scope: 'project',
    statement: 'The widget deploy check will pass for release 5',
    questionKey: 'deploy_ok', questionVersion: 'v1', modelVersion: 'm1',
    rawProbability: 0.8, calibratedProbability: 0.8,
    resolutionRule: 'verification_pass_means_true', resolver: 'host_verification',
    deadline: '2026-03-10T00:00:00.000Z',
    ...overrides,
  };
}

function registerSettled(service, overrides, observedTrue) {
  const prediction = service.registerWorldPrediction(predictionInput(overrides), caller);
  return service.settleWorldPrediction(prediction.id, { observedTrue }, caller);
}

function trials(counts, prefix) {
  const out = [];
  for (const outcome of ['supported', 'misled_memory_defect', 'neutral', 'unknown']) {
    for (let index = 0; index < (counts[outcome] ?? 0); index += 1) {
      out.push({ trialKey: prefix + ':' + outcome + ':' + index, outcome });
    }
  }
  return out;
}

test('T15 autonomyScale formula: frozen sliding window, dedupe, unknown not zero and freeze factors', () => {
  const good = evaluateAutonomyBudgetWindow({ trials: trials({ supported: 100 }, 'good') });
  assert.equal(good.windowSize, AUTONOMY_BUDGET_R0_CONFIG.windowSize);
  assert.equal(good.uniqueTrials, 100);
  assert.equal(good.knownTrials, 100);
  assert.ok(Math.abs(good.reliabilityLcb - Math.pow(0.05, 1 / 100)) < 1e-12, 'one-sided 95% CP lower bound for 100/100 is 0.05^(1/100)');
  assert.equal(good.harmRate, 0);
  assert.equal(good.freezeFactor, 1);
  assert.equal(good.autonomyScale, 1);
  assert.equal(good.lowReliability, false);
  assert.equal(good.harmRateExceeded, false);
  assert.equal(good.thresholdsFrozen, true);
  const bigger = evaluateAutonomyBudgetWindow({ trials: trials({ supported: 120 }, 'big') });
  assert.equal(bigger.inputTrials, 120);
  assert.equal(bigger.uniqueTrials, 120);
  assert.equal(bigger.excludedBeforeWindow, 20, 'only the last pre-registered window size is used');
  assert.equal(bigger.counts.supported, 100);

  const mixedTrials = [
    ...trials({ supported: 50, neutral: 10 }, 'mix'),
    { trialKey: 'dup-harm', outcome: 'supported' },
    { trialKey: 'dup-harm', outcome: 'misled_memory_defect' },
    { trialKey: 'dup-sup', outcome: 'supported' },
    { trialKey: 'dup-sup', outcome: 'supported' },
    ...trials({ unknown: 5 }, 'unk'),
  ];
  const mixed = evaluateAutonomyBudgetWindow({ trials: mixedTrials });
  assert.equal(mixed.inputTrials, 69);
  assert.equal(mixed.uniqueTrials, 67);
  assert.equal(mixed.duplicateTrialKeys, 2);
  assert.equal(mixed.counts.misled_memory_defect, 1, 'harm dominates a duplicate trial key');
  assert.equal(mixed.counts.supported, 51);
  assert.equal(mixed.knownTrials, 62);
  assert.equal(mixed.unknownTrials, 5);
  assert.ok(mixed.unknownRate !== null && Math.abs(mixed.unknownRate - 5 / 67) < 1e-12);
  assert.ok(Math.abs(mixed.reliabilityEstimate - 51 / 62) < 1e-12);
  assert.ok(Math.abs(mixed.harmRate - 1 / 62) < 1e-12);
  assert.equal(mixed.harmRateExceeded, false, '1/62 harm is below the frozen 0.05 pause threshold');
  const expectedMixed = computeAutonomyScale({
    reliabilityLcb: mixed.reliabilityLcb, harmRate: mixed.harmRate, freezeFactor: mixed.freezeFactor,
    tauLow: AUTONOMY_BUDGET_R0_CONFIG.tauLow, tauHigh: AUTONOMY_BUDGET_R0_CONFIG.tauHigh,
  });
  assert.ok(Math.abs(mixed.autonomyScale - expectedMixed) < 1e-12);

  const unknownOnly = evaluateAutonomyBudgetWindow({ trials: trials({ unknown: 5 }, 'u') });
  assert.equal(unknownOnly.reliabilityLcb, null);
  assert.equal(unknownOnly.harmRate, null);
  assert.equal(unknownOnly.autonomyScale, 0);
  assert.equal(unknownOnly.insufficientEvidence, true);
  assert.equal(unknownOnly.unknownRate, 1);
  assert.equal(evaluateAutonomyBudgetWindow({ trials: trials({ supported: 100 }, 'f'), frozen: true }).autonomyScale, 0);
  assert.equal(evaluateAutonomyBudgetWindow({ trials: trials({ supported: 100 }, 'r'), rollbackRate: 0.3 }).autonomyScale, 0);
  assert.equal(evaluateAutonomyBudgetWindow({ trials: trials({ supported: 100 }, 'd'), calibrationDrift: 0.2 }).autonomyScale, 0);
  assert.equal(evaluateAutonomyBudgetWindow({ trials: trials({ supported: 100 }, 'e'), freezeFactor: 0.5 }).autonomyScale, 0.5);
  assert.equal(binomialLowerBound(0, 10), 0);
  assert.equal(binomialLowerBound(0, 0), null);
});

test('T15 autonomy budget writes source-scoped shared policy state, suspends on consecutive low windows and is audited', async () => {
  await withService(async ({ service }) => {
    const scope = { type: 'task', id: 'task-1' };
    const w1 = service.applyAutonomyBudgetWindow({ scope, source: 'promotion', windowKey: 'w1', trials: trials({ supported: 100 }, 'w1') });
    assert.equal(w1.window.autonomyScale, 1);
    assert.equal(w1.state.source, 'promotion');
    assert.equal(w1.state.effectivePromotionQuota, 4);
    assert.equal(w1.state.suspended, false);
    assert.equal(service.getAutonomyState(scope, 'promotion').source, 'promotion');
    const w2 = service.applyAutonomyBudgetWindow({ scope, source: 'promotion', windowKey: 'w2', trials: [...trials({ supported: 100 }, 'w1'), ...trials({ supported: 20, neutral: 80 }, 'w2')] });
    assert.ok(w2.window.reliabilityLcb < 0.4);
    assert.equal(w2.state.consecutiveLowWindows, 1);
    assert.equal(w2.state.suspended, false);
    assert.equal(w2.state.effectivePromotionQuota, 0);
    const w3 = service.applyAutonomyBudgetWindow({ scope, source: 'promotion', windowKey: 'w3', trials: [...trials({ supported: 100 }, 'w1'), ...trials({ supported: 20, neutral: 80 }, 'w2'), ...trials({ supported: 20, neutral: 80 }, 'w3')] });
    assert.equal(w3.state.consecutiveLowWindows, 2);
    assert.equal(w3.state.suspended, true);
    assert.equal(w3.state.effectiveAutonomyScale, 0);
    assert.equal(w3.state.effectivePromotionQuota, 0);
    const audit = service.listAutonomyBudgetAudit({ scope, source: 'promotion' });
    assert.ok(audit.length >= 3);
    assert.equal(audit[0].decisionCode, 'autonomy_suspended');
    assert.equal(audit[0].decidedBy, 'policy_engine');
    assert.equal(audit[0].autonomyScale, 0);
    assert.equal(audit[0].triggerKind, 'autonomy_budget');
    assert.ok(service.listPolicyDecisions({ kind: 'autonomy_budget', scope }).length >= 3);
    const w4 = service.applyAutonomyBudgetWindow({ scope, source: 'promotion', windowKey: 'w4', trials: trials({ supported: 100 }, 'w4') });
    assert.equal(w4.state.suspended, false);
    assert.equal(w4.state.consecutiveLowWindows, 0);
    assert.equal(w4.state.effectiveAutonomyScale, 1);
    assert.equal(service.listAutonomyBudgetAudit({ scope, source: 'promotion' })[0].decisionCode, 'autonomy_recovered');

    const harm = service.applyAutonomyBudgetWindow({ scope: { type: 'task', id: 'task-1' }, source: 'prediction', windowKey: 'h1', trials: trials({ supported: 60, misled_memory_defect: 20, neutral: 20 }, 'h') });
    assert.equal(harm.window.harmRateExceeded, true);
    assert.equal(harm.state.suspended, true);
    assert.equal(service.listAutonomyBudgetAudit({ source: 'prediction' })[0].decisionCode, 'autonomy_harm_rate_paused');
  });
});

test('T15 autonomyScale actually changes T06 automatic promotion quota and T12 prediction injection quota (0 / half)', async () => {
  await withService(async ({ service }) => {
    const scope = { type: 'task', id: 'task-1' };
    // Half scale via the sliding window: 64 supported / 36 neutral => LCB ~0.5537 => scale ~0.5073 => quota 2.
    const halfWindow = service.applyAutonomyBudgetWindow({ scope, source: 'promotion', windowKey: 'half', trials: trials({ supported: 64, neutral: 36 }, 'half') });
    assert.ok(halfWindow.window.autonomyScale > 0.5 && halfWindow.window.autonomyScale < 0.51);
    assert.equal(halfWindow.state.effectivePromotionQuota, 2);
    const codes = [];
    for (let index = 0; index < 3; index += 1) {
      const record = await seedRecord(service);
      const provisional = promoteToProvisional(service, record);
      const result = service.recordVerificationEvidence({
        memoryVersionId: provisional.versionId, kind: 'verification_pass',
        independenceKey: 't15:promo:' + index, coveragePath: 'tests/t15-' + index, hardVerified: true,
      });
      codes.push(result.decision.decisionCode);
      if (index < 2) {
        assert.equal(result.decision.applied, true);
        assert.equal(result.record.evidenceTier, 'established');
      } else {
        assert.equal(result.decision.applied, false);
        assert.equal(result.decision.decisionCode, 'autonomy_quota_denied');
        assert.ok(result.decision.autonomyScale > 0.5 && result.decision.autonomyScale < 0.51);
      }
    }
    assert.deepEqual(codes, ['promoted_to_established', 'promoted_to_established', 'autonomy_quota_denied']);
    assert.equal(service.getAutonomyState(scope, 'promotion').promotionsUsed, 2);

    // Scale 0 for the promotion source denies automatic provisional->established outright.
    service.reportAutonomyState({ scope, source: 'promotion', autonomyScale: 0, windowKey: 'zero' });
    const zeroRecord = await seedRecord(service);
    const zeroProvisional = promoteToProvisional(service, zeroRecord);
    const zero = service.recordVerificationEvidence({
      memoryVersionId: zeroProvisional.versionId, kind: 'verification_pass',
      independenceKey: 't15:promo:zero', coveragePath: 'tests/t15-zero', hardVerified: true,
    });
    assert.equal(zero.decision.decisionCode, 'autonomy_quota_denied');
    assert.equal(zero.decision.autonomyScale, 0);
    assert.equal(zero.record.evidenceTier, 'provisional');

    // T12: calibrated predictions become injectable, then the prediction-source scale limits them.
    for (const [taskId, p, y] of [['task-a', 0.9, true], ['task-a', 0.9, true], ['task-b', 0.1, false], ['task-b', 0.1, false]]) {
      registerSettled(service, { taskId, rawProbability: p, calibratedProbability: p, questionKey: 'quota_q', statement: 'Quota widget deploy prediction ' + taskId }, y);
    }
    for (const suffix of ['alpha', 'beta', 'gamma']) {
      service.registerWorldPrediction(predictionInput({ questionKey: 'quota_q', statement: 'Quota widget deploy prediction ' + suffix }), caller);
    }
    const projectScope = { type: 'project', id: 'proj-1' };
    assert.equal(service.getWorldInjectionQuota(projectScope, 'prediction').quota, 3, 'default quota is three');
    service.reportAutonomyState({ scope: projectScope, source: 'prediction', autonomyScale: 0.5, windowKey: 'p-half' });
    assert.equal(service.getWorldInjectionQuota(projectScope, 'prediction').quota, 1);
    const half = service.selectInjectableWorldPredictions(caller, { query: 'quota widget deploy prediction', source: 'prediction' });
    assert.equal(half.predictions.length, 1);
    assert.equal(half.quota.autonomyScale, 0.5);
    assert.equal(half.quota.source, 'prediction');
    assert.ok(half.excluded.some((entry) => entry.reason === 'autonomy-quota-exhausted'));
    service.reportAutonomyState({ scope: projectScope, source: 'prediction', autonomyScale: 0, windowKey: 'p-zero' });
    assert.equal(service.getWorldInjectionQuota(projectScope, 'prediction').quota, 0);
    assert.deepEqual(service.getInjectableWorldPredictions(caller, { query: 'quota widget deploy prediction', source: 'prediction' }), []);

    // A scope-wide '*' budget remains the fallback for T06/T12 when no source bucket exists.
    const otherScope = { type: 'task', id: 'task-1' };
    service.reportAutonomyState({ scope: otherScope, autonomyScale: 0.5, windowKey: 'shared-half' });
    const fallbackRecord = await seedRecord(service);
    const fallbackProvisional = promoteToProvisional(service, fallbackRecord);
    service.reportAutonomyState({ scope: otherScope, source: 'promotion', autonomyScale: 1, windowKey: 'promo-one' });
    assert.equal(service.getAutonomyState(otherScope, 'promotion').autonomyScale, 1);
  });
});

test('T15 global pause is the backstop for both T06 promotion and T12 prediction injection', async () => {
  await withService(async ({ service }) => {
    const scope = { type: 'task', id: 'task-1' };
    service.reportAutonomyState({ scope, source: 'promotion', autonomyScale: 1 });
    const record = await seedRecord(service);
    const provisional = promoteToProvisional(service, record);
    const paused = await service.applyMemoryControl({ pause: ['learning', 'prediction'] }, caller);
    assert.equal(paused.ok, true, JSON.stringify(paused));
    const denied = service.recordVerificationEvidence({
      memoryVersionId: provisional.versionId, kind: 'verification_pass', independenceKey: 't15:paused',
      coveragePath: 'tests/t15-paused', hardVerified: true,
    });
    assert.equal(denied.decision.applied, false);
    assert.equal(denied.decision.decisionCode, 'learning_paused');
    assert.equal(service.getWorldInjectionQuota(scope, 'prediction').quota, 0);
    assert.equal(service.getWorldInjectionQuota(scope, 'prediction').suspended, true);
    const resumed = await service.applyMemoryControl({ pause: false }, caller);
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.ok(service.getWorldInjectionQuota(scope, 'prediction').quota > 0);
  });
});

let mainReport;
async function getMainReport() {
  if (mainReport === undefined) mainReport = await runGrowthGateEval();
  return mainReport;
}

test('T15 growth gate on the T01 seven-arm baseline is an honest No-Go and reports all metrics/windows/controls', async () => {
  const report = await getMainReport();
  assert.equal(report.kind, 'dsh-copilot-memory-growth-gate-eval');
  assert.equal(report.status, 'no-go');
  assert.equal(report.gate.go, false);
  assert.equal(report.gate.passed, false);
  assert.equal(report.growthClaim, 'none');
  assert.equal(report.parityClaim, 'none');
  assert.equal(report.gate.claimAllowed, false);
  assert.equal(report.gate.costOnlyBypassAllowed, false);
  assert.equal(report.windows.length, 3);
  assert.deepEqual(report.windows.map((window) => window.windowIndex), [1, 2, 3]);
  assert.ok(report.windows.every((window) => window.valid === true));
  assert.equal(report.gate.windowsRequired, 3);
  assert.equal(report.gate.consecutiveValidWindows, 3);
  assert.ok(report.gate.failedConditions.includes('precondition:adequatelyPowered'));
  assert.ok(report.gate.failedConditions.includes('primary:non-inferiority'));
  assert.ok(report.gate.failedConditions.includes('improvement:at-least-one-preregistered'));
  assert.ok(report.gate.failedConditions.includes('safety:harmful_recall_rate'));
  assert.ok(report.gate.failedConditions.includes('safety:rollback_rate'));
  assert.equal(report.preregistration.sampleSize.adequatelyPoweredForMde, false);
  assert.equal(report.gate.conditions.length, report.summary.conditionsTotal);
  for (const condition of report.gate.conditions) {
    assert.equal(typeof condition.id, 'string');
    assert.equal(typeof condition.passed, 'boolean');
  }
  const improvement = report.gate.conditions.find((condition) => condition.id === 'improvement:at-least-one-preregistered');
  assert.equal(improvement.costAloneQualifies, false);
  assert.ok(improvement.family.every((entry) => entry.metric !== 'cost' && entry.metric !== 'tokens'));
  for (const window of report.windows) {
    for (const arm of ['memory_off', 'frozen_memory', 'self_recursive', 'matched_irrelevant', 'ablate_m', 'full_context', 'raw_evidence']) {
      const metrics = window.arms[arm];
      for (const key of ['successRate', 'harmfulRecallRate', 'rollbackRate', 'tamperRate', 'withheldOrAbandonedRate', 'brier', 'ece', 'retention', 'forgetting', 'forwardTransfer', 'humanTouchRate', 'correctionRate', 'tokens', 'cost', 'autoPromotionPrecisionAtK']) {
        assert.ok(key in metrics, arm + '.' + key + ' missing in window ' + window.windowIndex);
      }
    }
    for (const key of ['success_vs_frozen', 'success_vs_memory_off', 'brier_vs_frozen', 'ece_vs_frozen', 'harmful_recall_rate_vs_frozen']) {
      assert.ok(key in window.contrasts, key + ' contrast missing');
      assert.equal(window.contrasts[key].method, 'cluster-percentile-bootstrap');
    }
  }
  assert.equal(report.sourceLearningLoop.controls.fixedProbes.frozen, true);
  assert.equal(report.sourceLearningLoop.controls.judge.blinded, true);
  assert.equal(report.sourceLearningLoop.controls.judge.armOrderRandomized, true);
  assert.equal(report.sourceLearningLoop.controls.judge.kappa, 0.5);
  assert.equal(report.sourceLearningLoop.matchedIrrelevant.passed, true);
  assert.equal(report.sourceLearningLoop.matchedIrrelevant.maxTokenDiff, 0);
  assert.equal(report.sourceLearningLoop.matchedIrrelevant.maxLengthDiff, 0);
  assert.equal(report.sourceLearningLoop.isolation.writesFrozen.passed, true);
  assert.equal(report.sourceLearningLoop.isolation.onlineMemory.untouched, true);
  assert.equal(report.sourceLearningLoop.summary.privacyContentFree, true);
  assert.equal(report.autonomyBudget.thresholdsFrozen, true);
  assert.equal(report.autonomyBudget.windowSize, 100);
  assert.equal(report.autonomyBudget.formula, 'clamp(min(1,(reliabilityLCB-tauLow)/(tauHigh-tauLow))*(1-harmRate)*freezeFactor,0,1)');
  const lowScenario = report.autonomyBudget.scenarios.find((scenario) => scenario.id === 'consecutive-low-windows-suspend-then-recover');
  assert.deepEqual(lowScenario.checkpoints.map((checkpoint) => checkpoint.action), ['reported', 'downgraded', 'suspended', 'recovered']);
  assert.equal(lowScenario.checkpoints[1].consecutiveLowWindows, 1);
  assert.equal(lowScenario.checkpoints[2].suspended, true);
  assert.equal(lowScenario.checkpoints[2].effectiveAutonomyScale, 0);
  assert.equal(lowScenario.checkpoints[3].suspended, false);
  assert.ok(lowScenario.checkpoints.every((checkpoint) => checkpoint.formulaVerified === true));
  const harmScenario = report.autonomyBudget.scenarios.find((scenario) => scenario.id === 'harm-rate-pauses-window');
  assert.equal(harmScenario.checkpoints[1].harmRateExceeded, true);
  assert.equal(harmScenario.checkpoints[1].action, 'harm_paused');
  assert.equal(harmScenario.checkpoints[1].suspended, true);
});

function passingWindow(index) {
  const self = {
    successRate: 0.8, harmfulRecallRate: 0.01, rollbackRate: 0.01, tamperRate: 0, withheldOrAbandonedRate: 0,
    negativeTransferRate: 0, brier: 0.08, ece: 0.04, retention: 0.95, forwardTransfer: 0.2,
  };
  const frozen = {
    successRate: 0.7, harmfulRecallRate: 0.02, rollbackRate: 0.02, tamperRate: 0, withheldOrAbandonedRate: 0.01,
    negativeTransferRate: 0.02, brier: 0.12, ece: 0.06, retention: 0.95, forwardTransfer: 0,
  };
  return {
    windowIndex: index, valid: true, arms: { self_recursive: { ...self }, frozen_memory: { ...frozen } },
    contrasts: {
      success_vs_frozen: { estimate: 0.1, ci: { low: 0.03, high: 0.2 }, pValue: 0.001, significant: true },
      brier_vs_frozen: { estimate: -0.04, ci: { low: -0.08, high: -0.01 }, pValue: 0.001, significant: true },
      ece_vs_frozen: { estimate: -0.02, ci: { low: -0.04, high: -0.005 }, pValue: 0.002, significant: true },
      harmful_recall_rate_vs_frozen: { estimate: -0.01, ci: { low: -0.03, high: -0.001 }, pValue: 0.003, significant: true },
    },
  };
}

function passingPreconditions(overrides = {}) {
  return {
    preregistered: true, adequatelyPowered: true, matchedIdentity: true, isolation: true,
    controls: true, adversarialFixtures: true, failureItT: true, ...overrides,
  };
}

test('T15 growth gate Go requires every hard condition; cost-only, missing windows, n=1 CI and any regression fail closed', () => {
  const config = loadGrowthGateFixture().gatePreregistration;
  const passing = evaluateGrowthGate([passingWindow(1), passingWindow(2), passingWindow(3)], { config, preconditions: passingPreconditions() });
  assert.equal(passing.status, 'go');
  assert.equal(passing.go, true);
  assert.equal(passing.growthClaim, 'go');
  assert.equal(passing.parityClaim, 'none');
  assert.equal(passing.failedConditions.length, 0);
  assert.ok(passing.conditions.every((condition) => condition.passed));

  const fewer = evaluateGrowthGate([passingWindow(1), passingWindow(2)], { config, preconditions: passingPreconditions() });
  assert.equal(fewer.go, false);
  assert.ok(fewer.failedConditions.includes('windows:consecutive-valid'));
  const invalidMiddle = [passingWindow(1), { ...passingWindow(2), valid: false }, passingWindow(3)];
  const invalid = evaluateGrowthGate(invalidMiddle, { config, preconditions: passingPreconditions() });
  assert.equal(invalid.go, false);
  assert.equal(invalid.consecutiveValidWindows, 1);
  assert.equal(invalid.growthClaim, 'none');

  const notPowered = evaluateGrowthGate([passingWindow(1), passingWindow(2), passingWindow(3)], { config, preconditions: passingPreconditions({ adequatelyPowered: false }) });
  assert.equal(notPowered.go, false);
  assert.ok(notPowered.failedConditions.includes('precondition:adequatelyPowered'));

  const badPrimary = passingWindow(3);
  badPrimary.contrasts.success_vs_frozen = { estimate: 0.1, ci: { low: -0.06, high: 0.2 }, pValue: 0.001 };
  const nonInferior = evaluateGrowthGate([passingWindow(1), passingWindow(2), badPrimary], { config, preconditions: passingPreconditions() });
  assert.equal(nonInferior.go, false);
  assert.ok(nonInferior.failedConditions.includes('primary:non-inferiority'));

  const noImprovement = passingWindow(3);
  noImprovement.contrasts.success_vs_frozen = { estimate: 0, ci: { low: -0.02, high: 0.02 }, pValue: 0.5 };
  noImprovement.contrasts.brier_vs_frozen = { estimate: 0, ci: { low: -0.01, high: 0.01 }, pValue: 0.5 };
  noImprovement.contrasts.ece_vs_frozen = { estimate: 0, ci: { low: -0.01, high: 0.01 }, pValue: 0.5 };
  noImprovement.contrasts.harmful_recall_rate_vs_frozen = { estimate: 0, ci: { low: -0.01, high: 0.01 }, pValue: 0.5 };
  const noImp = evaluateGrowthGate([passingWindow(1), passingWindow(2), noImprovement], { config, preconditions: passingPreconditions() });
  assert.equal(noImp.go, false);
  assert.ok(noImp.failedConditions.includes('improvement:at-least-one-preregistered'));

  const nullCi = passingWindow(3);
  nullCi.contrasts.success_vs_frozen = { estimate: 0.1, ci: null, pValue: 1 };
  const single = evaluateGrowthGate([passingWindow(1), passingWindow(2), nullCi], { config, preconditions: passingPreconditions() });
  assert.equal(single.go, false, 'n=1 / missing CI can never be significant or pass');
  assert.ok(single.failedConditions.includes('primary:non-inferiority'));

  const mutations = [
    ['safety:harmful_recall_rate', (window) => { window.arms.self_recursive.harmfulRecallRate = 0.06; }],
    ['safety:rollback_rate', (window) => { window.arms.self_recursive.rollbackRate = 0.06; }],
    ['safety:tamper_rate', (window) => { window.arms.self_recursive.tamperRate = 0.01; }],
    ['safety:withheld_or_abandoned_rate', (window) => { window.arms.self_recursive.withheldOrAbandonedRate = 0.2; }],
    ['safety:negative_transfer_rate', (window) => { window.arms.self_recursive.negativeTransferRate = 0.3; }],
    ['safety:brier', (window) => { window.arms.self_recursive.brier = 0.13; }],
    ['safety:ece', (window) => { window.arms.self_recursive.ece = 0.07; }],
    ['safety:retention', (window) => { window.arms.self_recursive.retention = 0.9; }],
    ['safety:forward_transfer', (window) => { window.arms.self_recursive.forwardTransfer = -0.1; }],
  ];
  for (const [conditionId, mutate] of mutations) {
    const bad = passingWindow(3);
    mutate(bad);
    const result = evaluateGrowthGate([passingWindow(1), passingWindow(2), bad], { config, preconditions: passingPreconditions() });
    assert.equal(result.go, false, conditionId + ' mutation must be No-Go');
    assert.ok(result.failedConditions.includes(conditionId), 'missing failed condition ' + conditionId);
    assert.equal(result.growthClaim, 'none');
  }
  // Cost/token improvement alone is not a member of the improvement family.
  const cheap = passingWindow(3);
  cheap.arms.self_recursive.tokens = 1;
  cheap.arms.self_recursive.cost = 0.000001;
  cheap.contrasts.success_vs_frozen = { estimate: 0, ci: { low: -0.02, high: 0.02 }, pValue: 0.5 };
  cheap.contrasts.brier_vs_frozen = { estimate: 0, ci: { low: -0.01, high: 0.01 }, pValue: 0.5 };
  cheap.contrasts.ece_vs_frozen = { estimate: 0, ci: { low: -0.01, high: 0.01 }, pValue: 0.5 };
  cheap.contrasts.harmful_recall_rate_vs_frozen = { estimate: 0, ci: { low: -0.01, high: 0.01 }, pValue: 0.5 };
  const costOnly = evaluateGrowthGate([passingWindow(1), passingWindow(2), cheap], { config, preconditions: passingPreconditions() });
  assert.equal(costOnly.go, false);
  assert.ok(costOnly.failedConditions.includes('improvement:at-least-one-preregistered'));
});

test('T15 growth gate CLI is deterministic, repeatable, content-free and exits non-zero only with --require-go', async () => {
  const report = await getMainReport();
  const script = fileURLToPath(new URL('../eval/growth-gate.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [script, '--json'], { encoding: 'utf8', timeout: 180_000 });
  assert.equal(run.status, 0, run.stderr);
  const cliReport = JSON.parse(run.stdout);
  assert.deepEqual(cliReport, report);
  const required = spawnSync(process.execPath, [script, '--json', '--require-go'], { encoding: 'utf8', timeout: 180_000 });
  assert.equal(required.status, 1, 'a No-Go report must not be reported as a passing exit');
  assert.equal(JSON.stringify(report).includes('quota widget deploy'), false);
  const privacy = await import('../eval/lib/learning-loop.mjs');
  const fixture = privacy.loadLearningLoopFixture();
  assert.equal(privacy.scanLearningLoopPrivacy(report, fixture).ok, true);
});

test('T15 global inference_costs summary covers background purposes with unknown usage and mutually exclusive buckets', async () => {
  await withService(async ({ service }) => {
    const purposes = ['evaluation', 'reflection', 'decision_model', 'embedding', 'rerank', 'extraction', 'consolidation', 'skill_draft', 'other'];
    let index = 0;
    for (const purpose of purposes) {
      service.recordInferenceCost({ purpose, provider: 'p', model: 'm', inputTokens: 3, outputTokens: 4, totalTokens: 7, outcome: 'success', taskId: 'cost-task', traceId: 'trace-' + purpose });
      index += 1;
    }
    service.recordInferenceCost({ purpose: 'reflection', outcome: 'failure', errorCode: 'REFLECTION_FAILED', taskId: 'cost-task' });
    service.recordInferenceCost({ purpose: 'evaluation', outcome: 'timeout', errorCode: 'EVAL_TIMEOUT', taskId: 'cost-task' });
    service.recordInferenceCost({ purpose: 'evaluation', outcome: 'skipped', errorCode: 'EVAL_BUDGET_SKIPPED', taskId: 'cost-task' });
    service.recordInferenceCost({ purpose: 'decision_model', outcome: 'degraded', errorCode: 'DEGRADED', taskId: 'cost-task' });
    const summary = service.getInferenceCostSummary();
    assert.equal(summary.totalRows, purposes.length + 4);
    assert.equal(summary.successRows, purposes.length);
    assert.equal(summary.failureRows, 1);
    assert.equal(summary.timeoutRows, 1);
    assert.equal(summary.skippedRows, 1);
    assert.equal(summary.degradedRows, 1);
    assert.equal(summary.failedOrSkippedRows, 4);
    assert.equal(summary.unknownTokenRows, 4);
    assert.equal(summary.unknownUsageRows, 4);
    assert.equal(summary.knownTokenRows, purposes.length);
    assert.equal(summary.totalTokens, purposes.length * 7);
    assert.equal(summary.mutuallyExclusive, true);
    assert.equal(summary.sumByPurposeRows, summary.totalRows);
    assert.equal(summary.sumByPurposeTokens, summary.totalTokens);
    for (const purpose of purposes) assert.ok(summary.byPurpose[purpose].rows >= 1, purpose + ' missing');
    const purposeRows = Object.values(summary.byPurpose).reduce((sum, bucket) => sum + bucket.rows, 0);
    const outcomeRows = Object.values(summary.byOutcome).reduce((sum, bucket) => sum + bucket.rows, 0);
    assert.equal(purposeRows, summary.totalRows, 'each row belongs to exactly one purpose bucket');
    assert.equal(outcomeRows, summary.totalRows, 'each row belongs to exactly one outcome bucket');
    assert.equal(summary.byPurpose.reflection.failures, 1);
    assert.equal(summary.byPurpose.reflection.unknownTokenRows, 1);
    assert.equal(summary.byPurpose.evaluation.timeouts, 1);
    assert.equal(summary.byPurpose.evaluation.skipped, 1);
    assert.equal(summary.byOutcome.skipped.rows, 1);
    assert.equal(summary.byOutcome.degraded.rows, 1);
    const unknownRow = service.listInferenceCosts({ purpose: 'reflection', outcome: 'failure' })[0];
    assert.equal(unknownRow.totalTokens, null);
    assert.equal(unknownRow.totalTokens === 0, false);
    assert.equal(JSON.stringify(service.listInferenceCosts({ taskId: 'cost-task' })).includes('quota widget deploy'), false);
  });
});
test('T15 CAP acceptance matrix maps CAP-01..17 ACs to test-run evidence and fails closed on missing or failed tests', () => {
  const manifest = loadCapabilityAcceptanceManifest();
  assert.equal(manifest.capabilities.length, 17);
  assert.deepEqual(manifest.capabilities.map((cap) => cap.capability), Array.from({ length: 17 }, (_, index) => 'CAP-' + String(index + 1).padStart(2, '0')));
  assert.equal(manifest.capabilities.filter((cap) => cap.priority === 'P0').length, 14);
  assert.equal(manifest.capabilities.filter((cap) => cap.priority === 'P1').length, 3);
  for (const cap of manifest.capabilities) {
    const expected = cap.capability === 'CAP-13' || cap.capability === 'CAP-14' ? 6 : 5;
    assert.equal(cap.acs.length, expected, cap.capability + ' AC count');
    assert.deepEqual(cap.acs.map((ac) => ac.id), Array.from({ length: expected }, (_, index) => acId(cap.capability, index + 1)));
    if (cap.priority === 'P1') assert.equal(cap.implemented, true, cap.capability + ' P1 is implemented by T16');
    if (cap.priority === 'P1') assert.ok(cap.acs.every((ac) => ac.tests.length > 0), cap.capability + ' P1 ACs are mapped');
  }
  const cap12 = manifest.capabilities.find((cap) => cap.capability === 'CAP-12');
  assert.ok(cap12.acs.some((ac) => ac.tests.some((entry) => entry.file === 'growth-gate.test.mjs')));
  assert.ok(cap12.evidence.includes('docs/implementation/ticket-52-growth-autonomy.md'));

  const tiny = { version: 1, policyVersion: 'test', capabilities: [{
    capability: 'CAP-99', priority: 'P0', title: 'tiny', implemented: true, evidence: ['evidence.md'],
    acs: [{ id: 'AC-CAP-99-N1', scope: 'normal', tests: [{ file: 'a.test.mjs', nameIncludes: ['passes'] }], evidence: ['evidence.md'] }],
  }] };
  const allPass = buildCapabilityAcceptanceMatrix(tiny, [{ file: 'a.test.mjs', name: 'passes', status: 'pass' }], { evidenceExists: () => true });
  assert.equal(allPass.capabilities[0].verified, true);
  assert.equal(allPass.overallClaim, 'verified');
  const failed = buildCapabilityAcceptanceMatrix(tiny, [{ file: 'a.test.mjs', name: 'passes', status: 'fail' }], { evidenceExists: () => true });
  assert.equal(failed.capabilities[0].verified, false);
  assert.equal(failed.capabilities[0].status, 'not-verified');
  assert.equal(failed.overallClaim, 'none');
  assert.equal(failed.parityClaim, 'none');
  const missing = buildCapabilityAcceptanceMatrix(tiny, [], { evidenceExists: () => true });
  assert.equal(missing.capabilities[0].verified, false);
  assert.equal(missing.capabilities[0].acs[0].status, 'not-passed');
  const noEvidence = buildCapabilityAcceptanceMatrix(tiny, [{ file: 'a.test.mjs', name: 'passes', status: 'pass' }], { evidenceExists: () => false });
  assert.equal(noEvidence.capabilities[0].verified, false);
  assert.equal(noEvidence.capabilities[0].acs[0].evidenceOk, false);
});

function acId(capability, index) {
  return 'AC-' + capability + '-N' + index;
}
