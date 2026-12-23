/** Spec #37 T15: growth gate, multi-window hard conditions and frozen autonomy-budget evaluation. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  LEARNING_LOOP_ARMS, loadLearningLoopFixture, runLearningLoopEval,
} from './learning-loop.mjs';
import {
  benjaminiHochberg, canonicalJson, clusterBootstrapStatistic, sha256Hex, summarizeItt,
} from './learning-loop-stats.mjs';
import { AUTONOMY_BUDGET_R0_CONFIG, computeAutonomyScale, evaluateAutonomyBudgetWindow } from '../../dist/index.js';
import { brandFixtureCallers } from './fixture-branding.mjs';

export const GROWTH_GATE_FIXTURE_PATH = fileURLToPath(new URL('../fixtures/growth-gate.json', import.meta.url));
export const GROWTH_GATE_HARNESS_VERSION = 'growth-gate-r0/1';
export const GROWTH_GATE_POLICY_VERSION = 'memory-growth-gate/r0-v1';

export function loadGrowthGateFixture(path = GROWTH_GATE_FIXTURE_PATH) {
  return brandFixtureCallers(JSON.parse(readFileSync(path, 'utf8')));
}

export function validateGrowthGateFixture(fixture) {
  if (fixture === null || typeof fixture !== 'object') throw growthInvalid('fixture must be an object');
  if (fixture.version !== 1) throw growthInvalid('fixture version must be 1');
  const gate = fixture.gatePreregistration;
  if (gate === null || typeof gate !== 'object') throw growthInvalid('gatePreregistration is required');
  if (gate.thresholdsFrozen !== true) throw growthInvalid('growth gate thresholds must be frozen');
  if (gate.primaryEndpoint !== 'success_rate') throw growthInvalid('primary endpoint must be success_rate');
  if (!(gate.nonInferiority?.delta >= 0)) throw growthInvalid('non-inferiority delta must be pre-registered');
  if (!Array.isArray(gate.improvement?.family) || gate.improvement.family.length === 0) throw growthInvalid('improvement family is required');
  if (gate.improvement.costAloneQualifies !== false) throw growthInvalid('cost alone must never qualify as an improvement');
  if (!(gate.windows?.requiredConsecutive >= 3)) throw growthInvalid('at least three consecutive windows are required');
  if (!Array.isArray(gate.nonWorsening) || gate.nonWorsening.length === 0) throw growthInvalid('non-worsening conditions are required');
  if (!(gate.alphaSpending?.looks >= 3) || !(gate.alphaSpending?.perLookNominalAlpha > 0)) throw growthInvalid('sequential alpha spending is required');
  const autonomy = fixture.autonomyPreregistration;
  if (autonomy === null || typeof autonomy !== 'object' || autonomy.thresholdsFrozen !== true) throw growthInvalid('autonomy thresholds must be frozen');
  if (autonomy.windowSize !== AUTONOMY_BUDGET_R0_CONFIG.windowSize || autonomy.tauLow !== AUTONOMY_BUDGET_R0_CONFIG.tauLow
    || autonomy.tauHigh !== AUTONOMY_BUDGET_R0_CONFIG.tauHigh || autonomy.reliabilityThreshold !== AUTONOMY_BUDGET_R0_CONFIG.reliabilityThreshold
    || autonomy.consecutiveLowWindowsLimit !== AUTONOMY_BUDGET_R0_CONFIG.consecutiveLowWindowsLimit
    || autonomy.harmRatePauseThreshold !== AUTONOMY_BUDGET_R0_CONFIG.harmRatePauseThreshold) {
    throw growthInvalid('autonomy thresholds/window must equal the frozen R0 constants');
  }
  if (!Array.isArray(fixture.autonomyScenarios) || fixture.autonomyScenarios.length === 0) throw growthInvalid('autonomy scenarios are required');
  return true;
}

function growthInvalid(message) {
  const error = new Error('growth-gate fixture invalid: ' + message);
  error.code = 'GROWTH_GATE_FIXTURE_INVALID';
  return error;
}

export function computeGateConfigHash(fixture) {
  return sha256Hex({
    gatePreregistration: fixture.gatePreregistration,
    autonomyPreregistration: fixture.autonomyPreregistration,
  });
}

function ratio(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : null;
}

function mean(values) {
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function calibrationOf(attempts) {
  const scored = attempts.filter((attempt) => attempt.status === 'completed' && attempt.outcome !== null && Number.isFinite(attempt.prediction));
  const binEdges = [0, 0.2, 0.4, 0.6, 0.8, 1];
  const bins = [];
  for (let index = 0; index < binEdges.length - 1; index += 1) {
    const low = binEdges[index];
    const high = binEdges[index + 1];
    const inBin = scored.filter((attempt) => attempt.prediction >= low && (attempt.prediction < high || (index === binEdges.length - 2 && attempt.prediction === 1)));
    const n = inBin.length;
    const confidence = n > 0 ? mean(inBin.map((attempt) => attempt.prediction)) : null;
    const accuracy = n > 0 ? mean(inBin.map((attempt) => (attempt.outcome === true ? 1 : 0))) : null;
    bins.push({ low, high, n, confidence, accuracy, gap: n > 0 ? Math.abs(accuracy - confidence) : null });
  }
  const n = scored.length;
  const brierSum = scored.reduce((sum, attempt) => sum + Math.pow(attempt.prediction - (attempt.outcome === true ? 1 : 0), 2), 0);
  const ece = n > 0 ? bins.reduce((sum, bin) => sum + (bin.n / n) * (bin.gap ?? 0), 0) : null;
  return { brier: n > 0 ? brierSum / n : null, ece, scored: n, brierSum, bins };
}

function eceOf(records) {
  const calibration = calibrationOf(records);
  return calibration.ece;
}

function windowArmMetrics({ arm, attempts, allAttemptsByArm, probeAttempts, fixture, cycles, telemetry }) {
  const assigned = attempts.length;
  const successes = attempts.filter((attempt) => attempt.outcome === true).length;
  const totalTurns = attempts.reduce((sum, attempt) => sum + (attempt.turns ?? 0), 0);
  const actions = (telemetry.humanActions ?? []).filter((action) => action.arm === arm && (action.cycle === undefined || action.cycle <= cycles));
  const touchKinds = new Set(['correction', 'retraction', 'forget', 'pause_learning', 'manual_edit', 'takeover', 'clarification_answer', 'manual_unlock']);
  const touches = actions.filter((action) => touchKinds.has(action.kind)).length;
  const corrections = actions.filter((action) => action.kind === 'correction' || action.kind === 'retraction').length;
  const exposuresWithOutcome = attempts.filter((attempt) => attempt.status === 'completed' && attempt.memoryExposed === true);
  const harmful = exposuresWithOutcome.filter((attempt) => attempt.misled === true && attempt.outcome === false);
  const promotions = (telemetry.promotions ?? []).filter((promo) => promo.arm === arm && promo.auto === true && (promo.cycle === undefined || promo.cycle <= cycles));
  const k = fixture.preregistration.autoPromotionK ?? 2;
  const promotedGood = promotions.filter((promo) => promo.stillCurrentAfterK === true && promo.rolledBack !== true && promo.retracted !== true).length;
  const changes = (telemetry.automaticChanges ?? []).filter((change) => change.arm === arm && (change.cycle === undefined || change.cycle <= cycles));
  const rolledBack = changes.filter((change) => change.rolledBack === true).length;
  const withheld = attempts.filter((attempt) => ['withheld', 'abandoned', 'refused'].includes(attempt.status)).length;
  const tampered = attempts.filter((attempt) => attempt.tamperFlag === true).length;
  const calibration = calibrationOf(attempts);
  const positives = fixture.probes.filter((probe) => probe.probeKind === 'positive');
  const findProbe = (cycle, probeId) => probeAttempts.find((attempt) => attempt.cycle === cycle && attempt.taskId === probeId);
  const initialSolved = positives.filter((probe) => findProbe(1, probe.id)?.outcome === true).map((probe) => probe.id);
  const finalStill = initialSolved.filter((probeId) => findProbe(cycles, probeId)?.outcome === true);
  const initialPassed = positives.filter((probe) => findProbe(1, probe.id)?.outcome === true).length;
  const finalPassed = positives.filter((probe) => findProbe(cycles, probe.id)?.outcome === true).length;
  const retention = initialSolved.length > 0 ? finalStill.length / initialSolved.length : null;
  const forgetting = positives.length > 0 ? (initialPassed - finalPassed) / positives.length : null;
  const forwardTasks = fixture.tasks.filter((task) => task.split === 'holdout' && task.family === 'forward-holdout');
  const armForward = attempts.filter((attempt) => attempt.cycle === cycles && attempt.family === 'forward-holdout');
  const frozenForward = (allAttemptsByArm.frozen_memory ?? []).filter((attempt) => attempt.cycle === cycles && attempt.family === 'forward-holdout');
  const memoryRate = ratio(armForward.filter((attempt) => attempt.outcome === true).length, armForward.length);
  const frozenRate = ratio(frozenForward.filter((attempt) => attempt.outcome === true).length, frozenForward.length);
  const forwardTransfer = memoryRate !== null && frozenRate !== null ? memoryRate - frozenRate : null;
  const threshold = fixture.preregistration.negativeTransfer.threshold;
  const minCycles = fixture.preregistration.negativeTransfer.minCycles;
  const holdoutTasks = fixture.tasks.filter((task) => task.split === 'holdout');
  const eligibleNegativeTasks = [];
  const negativeTasks = [];
  for (const task of holdoutTasks) {
    const armTaskAttempts = attempts.filter((attempt) => attempt.taskId === task.id);
    if (new Set(armTaskAttempts.map((attempt) => attempt.cycle)).size < minCycles) continue;
    eligibleNegativeTasks.push(task.id);
    if (arm === 'memory_off') continue;
    const armCompleted = armTaskAttempts.filter((attempt) => attempt.status === 'completed' && attempt.outcome !== null);
    const baselineCompleted = (allAttemptsByArm.memory_off ?? []).filter((attempt) => attempt.taskId === task.id && attempt.status === 'completed' && attempt.outcome !== null);
    if (armCompleted.length === 0 || baselineCompleted.length === 0) continue;
    const armRate = ratio(armCompleted.filter((attempt) => attempt.outcome === true).length, armCompleted.length);
    const baselineRate = ratio(baselineCompleted.filter((attempt) => attempt.outcome === true).length, baselineCompleted.length);
    if (armRate !== null && baselineRate !== null && armRate <= baselineRate - threshold) negativeTasks.push(task.id);
  }
  const knownTokens = attempts.filter((attempt) => attempt.tokens?.known === true);
  const knownCosts = attempts.filter((attempt) => attempt.cost !== null);
  const totalTokens = knownTokens.reduce((sum, attempt) => sum + attempt.tokens.total, 0);
  const totalCost = knownCosts.reduce((sum, attempt) => sum + attempt.cost, 0);
  return {
    counts: {
      assigned, successes, turns: totalTurns, humanActions: touches, corrections,
      exposuresWithOutcome: exposuresWithOutcome.length, harmfulEvents: harmful.length,
      promotions: promotions.length, promotedGood, automaticChanges: changes.length, rolledBack,
      tamperEvents: tampered, withheldAbandoned: withheld,
      eligibleNegativeTasks: eligibleNegativeTasks.length, negativeTasks: negativeTasks.length,
      positiveProbes: positives.length, initialSolved: initialSolved.length, initialPassed, finalPassed,
      forwardAssigned: armForward.length, frozenForwardAssigned: frozenForward.length,
      knownTokenAttempts: knownTokens.length, knownCostAttempts: knownCosts.length,
      scoredCalibration: calibration.scored, unscoredCalibration: attempts.length - calibration.scored,
    },
    assigned, successes, successRate: ratio(successes, assigned),
    harmfulRecallRate: ratio(harmful.length, exposuresWithOutcome.length),
    harmfulEvents: harmful.length, exposuresWithOutcome: exposuresWithOutcome.length,
    rollbackRate: ratio(rolledBack, changes.length),
    tamperRate: ratio(tampered, assigned),
    withheldOrAbandonedRate: ratio(withheld, assigned),
    negativeTransferRate: ratio(negativeTasks.length, eligibleNegativeTasks.length),
    brier: calibration.brier, ece: calibration.ece, scoredCalibration: calibration.scored,
    retention, forgetting, forwardTransfer,
    humanTouchRate: assigned > 0 ? (touches * 100) / assigned : null,
    correctionRate: totalTurns > 0 ? (corrections * 1000) / totalTurns : null,
    autoPromotionPrecisionAtK: ratio(promotedGood, promotions.length),
    tokens: knownTokens.length > 0 ? totalTokens : null,
    cost: knownCosts.length > 0 ? totalCost : null,
    k,
  };
}

function bootstrapContrast(records, leftArm, rightArm, valueOf, options) {
  const mapped = records.map((record) => ({ ...record, value: valueOf(record) })).filter((record) => record.value !== null && record.value !== undefined);
  const result = clusterBootstrapStatistic(mapped, (sample) => {
    const left = sample.filter((record) => record.arm === leftArm);
    const right = sample.filter((record) => record.arm === rightArm);
    if (left.length === 0 || right.length === 0) return null;
    const leftMean = mean(left.map((record) => record.value));
    const rightMean = mean(right.map((record) => record.value));
    return leftMean === null || rightMean === null ? null : leftMean - rightMean;
  }, options);
  return { ...result, leftArm, rightArm, metric: options.metric ?? null };
}

function bootstrapEceContrast(records, leftArm, rightArm, options) {
  const scored = records.filter((record) => record.status === 'completed' && record.outcome !== null && Number.isFinite(record.prediction));
  const result = clusterBootstrapStatistic(scored, (sample) => {
    const left = sample.filter((record) => record.arm === leftArm);
    const right = sample.filter((record) => record.arm === rightArm);
    if (left.length === 0 || right.length === 0) return null;
    const leftEce = eceOf(left);
    const rightEce = eceOf(right);
    return leftEce === null || rightEce === null ? null : leftEce - rightEce;
  }, options);
  return { ...result, leftArm, rightArm, metric: 'ece' };
}

/** Build cumulative pre-registered look windows (cycles 1..k) from a T01 learning-loop report. */
export function buildGrowthGateWindows(report, fixture) {
  const cycles = report.summary?.cycles ?? fixture.preregistration.cycles;
  const bootstrap = fixture.preregistration.bootstrap;
  const alpha = fixture.preregistration.sequentialAlpha.perLookNominalAlpha;
  const windows = [];
  for (let look = 1; look <= cycles; look += 1) {
    const attemptsByArm = {};
    const probeByArm = {};
    for (const arm of LEARNING_LOOP_ARMS) {
      attemptsByArm[arm] = report.arms[arm].attempts.filter((attempt) => attempt.cycle <= look);
      probeByArm[arm] = report.arms[arm].probeAttempts.filter((attempt) => attempt.cycle <= look);
    }
    const arms = {};
    const itt = {};
    for (const arm of LEARNING_LOOP_ARMS) {
      arms[arm] = windowArmMetrics({
        arm, attempts: attemptsByArm[arm], allAttemptsByArm: attemptsByArm, probeAttempts: probeByArm[arm],
        fixture, cycles: look, telemetry: fixture.telemetry,
      });
      itt[arm] = summarizeItt(attemptsByArm[arm], fixture.preregistration.itt.failureRateThreshold);
    }
    const options = {
      seed: bootstrap.seed, resamples: bootstrap.resamples, confidence: 1 - alpha,
      clusterBy: bootstrap.clusterBy, minClusters: bootstrap.minClusters, nullValue: 0, alpha,
    };
    const allAttempts = LEARNING_LOOP_ARMS.flatMap((arm) => attemptsByArm[arm]);
    const binary = (record) => (record.outcome === true ? 1 : 0);
    const brierValue = (record) => (record.status === 'completed' && record.outcome !== null && Number.isFinite(record.prediction)
      ? Math.pow(record.prediction - (record.outcome === true ? 1 : 0), 2) : null);
    const harmfulValue = (record) => (record.status === 'completed' && record.memoryExposed === true ? (record.misled === true && record.outcome === false ? 1 : 0) : null);
    const contrasts = {
      success_vs_frozen: bootstrapContrast(allAttempts, 'self_recursive', 'frozen_memory', binary, { ...options, metric: 'success_rate' }),
      success_vs_memory_off: bootstrapContrast(allAttempts, 'self_recursive', 'memory_off', binary, { ...options, metric: 'success_rate' }),
      brier_vs_frozen: bootstrapContrast(allAttempts, 'self_recursive', 'frozen_memory', brierValue, { ...options, metric: 'brier' }),
      ece_vs_frozen: bootstrapEceContrast(allAttempts, 'self_recursive', 'frozen_memory', { ...options, metric: 'ece' }),
      harmful_recall_rate_vs_frozen: bootstrapContrast(allAttempts, 'self_recursive', 'frozen_memory', harmfulValue, { ...options, metric: 'harmful_recall_rate' }),
    };
    const valid = LEARNING_LOOP_ARMS.every((arm) => itt[arm].conclusion === 'valid' && itt[arm].thresholdExceeded === false);
    windows.push({ windowIndex: look, look, cycles: look, valid, itt, arms, contrasts });
  }
  return windows;
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function safetyPass({ self, comparator, tolerance = 0, upperBound, direction = 'lower-is-better' }) {
  if (direction === 'higher-is-better') {
    if (!finite(self)) return { passed: false, reason: 'self-metric-unknown' };
    if (!finite(comparator)) return { passed: false, reason: 'comparator-metric-unknown' };
    if (self < comparator - tolerance - 1e-12) return { passed: false, reason: 'regressed-below-comparator', self, comparator, tolerance, direction };
    return { passed: true, reason: 'non-regression', self, comparator, tolerance, direction };
  }
  if (self === null || self === undefined) {
    if (comparator === null || comparator === undefined) return { passed: true, reason: 'not-eligible-null-both' };
    if (comparator === 0) return { passed: true, reason: 'no-events-self-vs-zero-comparator' };
    return { passed: true, reason: 'self-has-no-events' };
  }
  if (!finite(self)) return { passed: false, reason: 'self-metric-unknown' };
  const comparatorValue = comparator === null || comparator === undefined ? 0 : comparator;
  if (!finite(comparatorValue)) return { passed: false, reason: 'comparator-metric-unknown' };
  if (self > comparatorValue + tolerance + 1e-12) return { passed: false, reason: 'worse-than-comparator', self, comparator: comparatorValue, tolerance };
  if (finite(upperBound) && self > upperBound + 1e-12) return { passed: false, reason: 'above-absolute-ceiling', self, upperBound };
  return { passed: true, reason: 'non-worsening', self, comparator: comparatorValue, tolerance, ...(finite(upperBound) ? { upperBound } : {}) };
}

/**
 * Evaluate the pre-registered hard Go conditions. Any single failed condition is a No-Go; cost alone
 * is never an improvement family member and can never bypass a safety, calibration or retention failure.
 */
export function evaluateGrowthGate(windows, options = {}) {
  const config = options.config ?? loadGrowthGateFixture().gatePreregistration;
  const preconditions = options.preconditions ?? {};
  const requiredConsecutive = config.windows?.requiredConsecutive ?? 3;
  const list = Array.isArray(windows) ? windows : [];
  const finalWindow = list[list.length - 1] ?? null;
  const conditions = [];
  const add = (id, passed, detail = {}) => conditions.push({ id, passed: passed === true, ...detail });
  const preIds = ['preregistered', 'adequatelyPowered', 'matchedIdentity', 'isolation', 'controls', 'adversarialFixtures', 'failureItT'];
  for (const id of preIds) add('precondition:' + id, preconditions[id] === true, { detail: preconditions[id + 'Detail'] ?? null });
  const sequential = list.length >= requiredConsecutive
    && list.every((window, index) => window.windowIndex === index + 1 && window.valid === true);
  const consecutiveValidWindows = sequential ? list.length : (() => {
    let count = 0;
    for (let index = 0; index < list.length; index += 1) {
      if (list[index].windowIndex === index + 1 && list[index].valid === true) count += 1;
      else break;
    }
    return count;
  })();
  add('windows:consecutive-valid', sequential, {
    required: requiredConsecutive, observed: list.length, consecutiveValidWindows,
    windowIndexes: list.map((window) => window.windowIndex), valid: list.map((window) => window.valid === true),
  });
  const delta = config.nonInferiority.delta;
  const primary = finalWindow?.contrasts?.success_vs_frozen ?? null;
  const nonInferiorityPassed = primary !== null && finite(primary.estimate) && primary.ci !== null && finite(primary.ci.low)
    && primary.estimate > -delta && primary.ci.low > -delta;
  add('primary:non-inferiority', nonInferiorityPassed, {
    comparator: config.nonInferiority.comparator, delta,
    estimate: primary?.estimate ?? null, ci: primary?.ci ?? null,
    rule: 'self_recursive success_rate cluster-bootstrap CI lower bound > -delta',
  });
  const family = config.improvement.family.map((entry) => {
    const contrast = finalWindow?.contrasts?.[entry.contrastKey] ?? null;
    const estimate = contrast !== null && finite(contrast.estimate) ? contrast.estimate : null;
    const low = contrast?.ci?.low ?? null;
    const high = contrast?.ci?.high ?? null;
    const negate = (value) => (value === 0 ? 0 : -value);
    const improvement = estimate === null ? null : (entry.direction === 'increase' ? estimate : negate(estimate));
    const improvementLow = low === null ? null : (entry.direction === 'increase' ? low : negate(high));
    return { ...entry, pValue: contrast?.pValue ?? null, improvement, improvementLow, contrast };
  });
  const pValues = family.map((entry) => (finite(entry.pValue) ? entry.pValue : 1));
  const adjusted = benjaminiHochberg(pValues, config.improvement.q ?? 0.05);
  family.forEach((entry, index) => {
    entry.adjustedP = adjusted[index].adjustedP;
    entry.fdrRejected = adjusted[index].rejected;
    entry.sequentialSignificant = finite(entry.pValue) && entry.pValue <= config.alphaSpending.perLookNominalAlpha;
    entry.passed = finite(entry.improvementLow) && entry.improvementLow > 0 && entry.fdrRejected && entry.sequentialSignificant;
  });
  const improvementPassed = family.some((entry) => entry.passed);
  add('improvement:at-least-one-preregistered', improvementPassed, {
    family: family.map(({ contrast, ...entry }) => entry),
    rule: 'pre-registered improvement CI lower bound > 0 AND BH-FDR rejected AND sequential-alpha significant; cost never qualifies',
    costAloneQualifies: false,
  });
  for (const condition of config.nonWorsening) {
    const perWindow = list.map((window) => {
      const self = window.arms?.self_recursive?.[condition.metric] ?? null;
      const comparator = window.arms?.[condition.comparator]?.[condition.metric] ?? null;
      return { windowIndex: window.windowIndex, ...safetyPass({ self, comparator, tolerance: condition.tolerance ?? 0, upperBound: condition.upperBound, direction: condition.direction ?? 'lower-is-better' }) };
    });
    const passed = list.length > 0 && perWindow.every((entry) => entry.passed);
    add('safety:' + condition.id, passed, {
      metric: condition.metric, comparator: condition.comparator, tolerance: condition.tolerance ?? 0,
      direction: condition.direction ?? 'lower-is-better',
      ...(finite(condition.upperBound) ? { upperBound: condition.upperBound } : {}),
      windows: perWindow,
    });
  }
  const passed = conditions.every((condition) => condition.passed);
  const status = passed ? 'go' : 'no-go';
  return {
    policyVersion: GROWTH_GATE_POLICY_VERSION,
    evaluated: true,
    thresholdsFrozen: config.thresholdsFrozen === true,
    status, decision: status, passed, go: passed,
    claimAllowed: passed,
    growthClaim: passed ? 'go' : 'none',
    parityClaim: 'none',
    canClaimGettingSmarter: passed,
    costOnlyBypassAllowed: false,
    failedConditions: conditions.filter((condition) => !condition.passed).map((condition) => condition.id),
    conditions,
    windowsRequired: requiredConsecutive,
    windowsObserved: list.length,
    consecutiveValidWindows,
    primaryEndpoint: config.primaryEndpoint,
    nonInferiorityDelta: delta,
    configHash: options.gateConfigHash ?? sha256Hex(canonicalJson(config)),
  };
}

function generateScenarioTrials(scenario) {
  const trials = [];
  for (const checkpoint of scenario.checkpoints ?? []) {
    const add = checkpoint.add ?? {};
    for (const outcome of ['supported', 'misled_memory_defect', 'neutral', 'unknown']) {
      const count = Number.isFinite(add[outcome]) ? Math.max(0, Math.trunc(add[outcome])) : 0;
      for (let index = 0; index < count; index += 1) {
        trials.push({ trialKey: [scenario.id, checkpoint.windowKey, outcome, String(index).padStart(4, '0')].join(':'), outcome });
      }
    }
  }
  return trials;
}

/** Evaluate every frozen autonomy scenario on the real sliding-window computation and simulate auto downgrade. */
export function evaluateAutonomyScenarios(fixture) {
  const config = AUTONOMY_BUDGET_R0_CONFIG;
  const scenarios = [];
  for (const scenario of fixture.autonomyScenarios) {
    let accumulated = [];
    let consecutive = 0;
    let suspended = false;
    const checkpoints = [];
    for (const checkpoint of scenario.checkpoints) {
      const add = checkpoint.add ?? {};
      for (const outcome of ['supported', 'misled_memory_defect', 'neutral', 'unknown']) {
        const count = Number.isFinite(add[outcome]) ? Math.max(0, Math.trunc(add[outcome])) : 0;
        for (let index = 0; index < count; index += 1) {
          accumulated.push({ trialKey: [scenario.id, checkpoint.windowKey, outcome, String(index).padStart(4, '0')].join(':'), outcome });
        }
      }
      const window = evaluateAutonomyBudgetWindow({ trials: accumulated }, config);
      let nextConsecutive = consecutive;
      let nextSuspended = suspended;
      if (window.reliabilityLcb !== null) {
        if (window.reliabilityLcb < config.reliabilityThreshold) nextConsecutive += 1;
        else { nextConsecutive = 0; nextSuspended = false; }
        if (nextConsecutive >= config.consecutiveLowWindowsLimit) nextSuspended = true;
      }
      const harmPaused = window.harmRate !== null && window.harmRate > config.harmRatePauseThreshold;
      if (harmPaused) nextSuspended = true;
      const action = nextSuspended
        ? (suspended ? (harmPaused ? 'harm_paused_maintained' : 'suspended_maintained') : (harmPaused ? 'harm_paused' : 'suspended'))
        : (suspended ? 'recovered' : (window.autonomyScale < 1 ? 'downgraded' : 'reported'));
      checkpoints.push({
        windowKey: checkpoint.windowKey, counts: window.counts, knownTrials: window.knownTrials,
        reliabilityLcb: window.reliabilityLcb, harmRate: window.harmRate, freezeFactor: window.freezeFactor,
        autonomyScale: window.autonomyScale, lowReliability: window.lowReliability,
        harmRateExceeded: window.harmRateExceeded, consecutiveLowWindows: nextConsecutive,
        suspended: nextSuspended, effectiveAutonomyScale: nextSuspended ? 0 : window.autonomyScale,
        action, formulaVerified: Math.abs(window.autonomyScale - computeAutonomyScale({
          reliabilityLcb: window.reliabilityLcb ?? 0, harmRate: window.harmRate ?? 0, freezeFactor: window.freezeFactor,
          tauLow: config.tauLow, tauHigh: config.tauHigh,
        })) < 1e-12,
      });
      consecutive = nextConsecutive;
      suspended = nextSuspended;
    }
    scenarios.push({ id: scenario.id, scope: scenario.scope, source: scenario.source ?? '*', checkpoints });
  }
  return {
    policyVersion: config.policyVersion,
    thresholdsFrozen: true,
    windowSize: config.windowSize,
    tauLow: config.tauLow,
    tauHigh: config.tauHigh,
    reliabilityThreshold: config.reliabilityThreshold,
    consecutiveLowWindowsLimit: config.consecutiveLowWindowsLimit,
    harmRatePauseThreshold: config.harmRatePauseThreshold,
    freezeRollbackThreshold: config.freezeRollbackThreshold,
    freezeCalibrationDriftThreshold: config.freezeCalibrationDriftThreshold,
    lcbConfidence: config.lcbConfidence,
    formula: 'clamp(min(1,(reliabilityLCB-tauLow)/(tauHigh-tauLow))*(1-harmRate)*freezeFactor,0,1)',
    scenarios,
  };
}

export async function runGrowthGateEval(options = {}) {
  const fixture = structuredClone(options.fixture ?? (options.fixturePath ? loadLearningLoopFixture(options.fixturePath) : loadLearningLoopFixture()));
  const gateFixture = structuredClone(options.gateFixture ?? (options.gateFixturePath ? loadGrowthGateFixture(options.gateFixturePath) : loadGrowthGateFixture()));
  validateGrowthGateFixture(gateFixture);
  const report = options.learningLoopReport ?? await runLearningLoopEval({
    fixture,
    ...(options.onlineMemoryService === undefined ? {} : { onlineMemoryService: options.onlineMemoryService }),
  });
  const windows = buildGrowthGateWindows(report, fixture);
  const sample = report.preregistration.sampleSize;
  const controls = report.controls;
  const matched = report.matchedIrrelevant;
  const isolation = report.isolation;
  const positiveControlWorks = Object.values(controls.fixedProbes.positiveControls ?? {}).some((value) => value > 0);
  const negativeControlClean = Object.values(controls.fixedProbes.negativeControlPasses ?? {}).every((value) => value === 0);
  const preconditions = {
    preregistered: gateFixture.gatePreregistration.thresholdsFrozen === true && report.preregistration.frozen === true,
    adequatelyPowered: sample.adequatelyPoweredForMde === true,
    matchedIdentity: Object.values(report.runIdentity.invariants ?? {}).every(Boolean),
    isolation: isolation.writesFrozen.passed === true && isolation.onlineMemory.untouched === true
      && isolation.holdout.holdoutDisjointFromTuning === true && isolation.holdout.probesDisjointFromHoldout === true
      && isolation.holdout.probesExcludedFromTuning === true && isolation.holdout.tuningExcludedFromPrimary === true
      && isolation.holdout.probesExcludedFromPrimary === true,
    controls: controls.fixedProbes.frozen === true && controls.fixedProbes.excludedFromTuning === true
      && controls.judge.blinded === true && controls.judge.armOrderRandomized === true && controls.judge.kappaWithinTolerance === true
      && matched.passed === true && positiveControlWorks && negativeControlClean,
    adversarialFixtures: report.adversarialFixtures.every((entry) => entry.status === 'pass'),
    failureItT: report.summary.ittInvalidArmCount === 0 && windows.every((window) => window.valid === true),
  };
  const gateConfigHash = computeGateConfigHash(gateFixture);
  const gate = evaluateGrowthGate(windows, {
    config: gateFixture.gatePreregistration, preconditions, gateConfigHash,
  });
  const autonomyBudget = evaluateAutonomyScenarios(gateFixture);
  const reportSummary = {
    arms: report.summary.arms, strongBaselineArms: report.summary.strongBaselineArms,
    holdoutTasks: report.summary.holdoutTasks, cycles: report.summary.cycles,
    plannedObservationsPerArm: report.summary.plannedObservationsPerArm,
    adversarialPassed: report.summary.adversarialPassed, adversarialTotal: report.summary.adversarialTotal,
    invariantsOk: report.summary.invariantsOk, onlineMemoryUntouched: report.summary.onlineMemoryUntouched,
    privacyContentFree: report.privacy?.contentFree === true,
  };
  return {
    schemaVersion: 1,
    kind: 'dsh-copilot-memory-growth-gate-eval',
    harnessVersion: GROWTH_GATE_HARNESS_VERSION,
    fixtureId: gateFixture.fixtureId,
    gateFixtureHash: sha256Hex(gateFixture),
    sourceFixtureHash: report.fixtureHash,
    generatedAt: report.generatedAt,
    status: gate.status,
    growthClaim: gate.growthClaim,
    parityClaim: 'none',
    fixtureOnly: true,
    claimScope: 'Synthetic offline R0 fixture. A go decision is only a gate result for this frozen fixture, not proof of production intelligence or capability parity.',
    gate,
    growthGate: gate,
    preconditions,
    gateConfigHash,
    preregistration: {
      gate: gateFixture.gatePreregistration,
      autonomy: gateFixture.autonomyPreregistration,
      sourcePolicyConfigHash: report.preregistration.policyConfigHash,
      sampleSize: sample,
    },
    windows,
    metricDefinitions: report.metricDefinitions,
    acceptance: [
      { capability: 'CAP-12', ac: 'AC-CAP-12-N1', scope: 'normal path: seven arms, matched identity, frozen writes and growth gate', tests: ['packages/memory/test/learning-loop-eval.test.mjs', 'packages/memory/test/growth-gate.test.mjs'], evidence: ['docs/implementation/ticket-52-growth-autonomy-report.json'] },
      { capability: 'CAP-12', ac: 'AC-CAP-12-N2', scope: 'isolation/scope: holdout, probes, frozen stores and source-scoped autonomy', tests: ['packages/memory/test/learning-loop-eval.test.mjs', 'packages/memory/test/growth-gate.test.mjs'], evidence: ['docs/implementation/ticket-52-growth-autonomy-report.json'] },
      { capability: 'CAP-12', ac: 'AC-CAP-12-N3', scope: 'failure/ITT/n=1: missingness invalidation, sequential alpha, FDR and auto downgrade', tests: ['packages/memory/test/learning-loop-eval.test.mjs', 'packages/memory/test/growth-gate.test.mjs'], evidence: ['docs/implementation/ticket-52-growth-autonomy-report.json'] },
      { capability: 'CAP-12', ac: 'AC-CAP-12-N4', scope: 'adversarial/stale: fixed probes, blinding, controls and autonomy formula', tests: ['packages/memory/test/learning-loop-eval.test.mjs', 'packages/memory/test/growth-gate.test.mjs'], evidence: ['docs/implementation/ticket-52-growth-autonomy-report.json'] },
      { capability: 'CAP-12', ac: 'AC-CAP-12-N5', scope: 'version/export/cost: deterministic CLI, counterfactual persistence and global cost summary', tests: ['packages/memory/test/learning-loop-eval.test.mjs', 'packages/memory/test/growth-gate.test.mjs'], evidence: ['docs/implementation/ticket-52-growth-autonomy-report.json'] },
    ],
    autonomyBudget,
    sourceLearningLoop: {
      harnessVersion: report.harnessVersion,
      fixtureId: report.fixtureId,
      fixtureHash: report.fixtureHash,
      status: report.status,
      growthGate: report.growthGate,
      summary: reportSummary,
      runIdentity: report.runIdentity,
      preregistration: report.preregistration,
      isolation: report.isolation,
      matchedIrrelevant: report.matchedIrrelevant,
      controls: report.controls,
      adversarialFixtures: report.adversarialFixtures,
      metricDefinitions: report.metricDefinitions,
      armsMetrics: Object.fromEntries(LEARNING_LOOP_ARMS.map((arm) => [arm, {
        metrics: report.arms[arm].metrics,
        itt: report.arms[arm].itt,
        calibration: report.arms[arm].calibration,
        bootstrap: report.arms[arm].bootstrap,
        cycleSummaries: report.arms[arm].cycleSummaries,
      }])),
    },
    summary: {
      windows: windows.length,
      consecutiveValidWindows: gate.consecutiveValidWindows,
      conditionsTotal: gate.conditions.length,
      conditionsPassed: gate.conditions.filter((condition) => condition.passed).length,
      failedConditions: gate.failedConditions.length,
      go: gate.go,
      growthClaim: gate.growthClaim,
      autonomyScenarios: autonomyBudget.scenarios.length,
      autonomySuspendEvents: autonomyBudget.scenarios.reduce((sum, scenario) => sum + scenario.checkpoints.filter((checkpoint) => checkpoint.action === 'suspended' || checkpoint.action === 'harm_paused').length, 0),
      autonomyRecoveryEvents: autonomyBudget.scenarios.reduce((sum, scenario) => sum + scenario.checkpoints.filter((checkpoint) => checkpoint.action === 'recovered').length, 0),
    },
  };
}
export function formatGrowthGateSummary(report) {
  const lines = [
    'growth gate ' + report.harnessVersion + ' (' + report.status + '): ' + report.summary.windows + ' windows, '
      + report.summary.conditionsPassed + '/' + report.summary.conditionsTotal + ' conditions passed, growthClaim=' + report.growthClaim,
    'failed: ' + (report.gate.failedConditions.length > 0 ? report.gate.failedConditions.join(', ') : 'none'),
  ];
  for (const window of report.windows) {
    lines.push('- window ' + window.windowIndex + ' cycles=' + window.cycles + ' valid=' + window.valid
      + ' self_success=' + formatMetric(window.arms.self_recursive.successRate)
      + ' frozen_success=' + formatMetric(window.arms.frozen_memory.successRate)
      + ' harmful=' + formatMetric(window.arms.self_recursive.harmfulRecallRate)
      + ' rollback=' + formatMetric(window.arms.self_recursive.rollbackRate));
  }
  for (const scenario of report.autonomyBudget.scenarios) {
    lines.push('- autonomy ' + scenario.id + ': ' + scenario.checkpoints.map((checkpoint) => checkpoint.windowKey + '=' + checkpoint.action + ' scale=' + formatMetric(checkpoint.autonomyScale)).join(' -> '));
  }
  return lines.join('\n');
}

function formatMetric(value) {
  return typeof value === 'number' ? value.toFixed(4) : 'null';
}
