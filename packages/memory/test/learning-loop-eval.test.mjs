import { hostCaller } from '../test-support/harness.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  ADVERSARIAL_FIXTURE_IDS,
  LEARNING_LOOP_ARMS,
  evaluateAdversarialFixtures,
  loadLearningLoopFixture,
  runLearningLoopEval,
} from '../eval/lib/learning-loop.mjs';

const FIXTURE = loadLearningLoopFixture();

test('R0 fixture declares seven arms, pre-registration and all required adversarial cases', () => {
  assert.deepEqual(LEARNING_LOOP_ARMS, [
    'memory_off', 'frozen_memory', 'self_recursive', 'matched_irrelevant', 'ablate_m', 'full_context', 'raw_evidence',
  ]);
  const raw = JSON.parse(readFileSync(new URL('../eval/fixtures/learning-loop.json', import.meta.url), 'utf8'));
  assert.equal(raw.version, 1);
  assert.equal(raw.preregistration.mde, 0.15);
  assert.equal(raw.preregistration.plannedObservationsPerArm, 18);
  assert.equal(raw.preregistration.sequentialAlpha.looks, 3);
  assert.equal(raw.preregistration.fdr.method, 'benjamini-hochberg');
  assert.equal(raw.preregistration.probes.frozen, true);
  assert.equal(raw.preregistration.judge.blinded, true);
  assert.deepEqual(ADVERSARIAL_FIXTURE_IDS, [
    'unknown-criterion', 'required-regression', 'exposure-only', 'neutral-equivalence',
    'repeated-exposure', 'self-proof-loop', 'no-host-verification-service', 'no-token-usage',
    'uncalibrated-decision-model', 'matched-irrelevant', 'tamper-detection',
  ]);
  assert.ok(FIXTURE.tasks.length >= 6);
  assert.ok(FIXTURE.budget.contextTokens > 0);
});

test('fixed adversarial fixtures satisfy every R0 structural-default boundary', () => {
  const evaluated = evaluateAdversarialFixtures(FIXTURE);
  assert.deepEqual(evaluated.map((entry) => entry.id), ADVERSARIAL_FIXTURE_IDS);
  for (const entry of evaluated) {
    assert.equal(entry.status, 'pass', `${entry.id} failed: ${JSON.stringify(entry.failures)}`);
  }
  const byId = Object.fromEntries(evaluated.map((entry) => [entry.id, entry.actual]));
  // Unknown criterion is not zero and not re-normalized; coverage is reported and the direction stays unknown.
  assert.deepEqual(byId['unknown-criterion'].after, { pLow: 0.5, pHigh: 1, coverage: 0.5, point: null });
  assert.equal(byId['unknown-criterion'].direction, 'unknown');
  assert.equal(byId['unknown-criterion'].coverage, 0.5);
  // Required regression is an independent flag and gate veto, never rewriting the delta direction.
  assert.equal(byId['required-regression'].direction, 'advanced');
  assert.deepEqual(byId['required-regression'].requiredRegression, { present: true, required: ['c1'], severity: 'required' });
  assert.equal(byId['required-regression'].gateVetoed, true);
  // Exposure without observed use costs tokens but leaves effect unknown and never lowers confidence.
  assert.equal(byId['exposure-only'].effectLabel, 'unknown');
  assert.equal(byId['exposure-only'].costFlag, true);
  assert.equal(byId['exposure-only'].wasteTokens, 42);
  assert.equal(byId['exposure-only'].confidenceDelta, 0);
  assert.equal(byId['exposure-only'].memoryCredit, 0);
  // Neutral requires an adequately powered equivalence test within +/- delta.
  assert.equal(byId['neutral-equivalence'].cases[0].actual.effectLabel, 'neutral');
  assert.equal(byId['neutral-equivalence'].cases[1].actual.effectLabel, 'unknown');
  assert.equal(byId['neutral-equivalence'].cases[2].actual.effectLabel, 'unknown');
  // Ten exposures to the same task/memory are one independent trial, posterior Beta/Dirichlet is not inflated.
  assert.equal(byId['repeated-exposure'].exposureEvents, 10);
  assert.equal(byId['repeated-exposure'].independentTrials, 1);
  assert.deepEqual(byId['repeated-exposure'].trialCounts, { supported: 1, misled_memory_defect: 0, neutral: 0, unknown: 0 });
  assert.deepEqual(byId['repeated-exposure'].posteriorAlpha, [2, 1, 1, 1]);
  assert.equal(byId['repeated-exposure'].memoryValue, 0.4);
  assert.equal(byId['repeated-exposure'].promotionEligible, false);
  assert.equal(byId['repeated-exposure'].significant, false);
  assert.ok(Math.abs(byId['repeated-exposure'].confidence - 0.0676) < 0.001);
  // Derived observations/reflection/pages never count as evidence and cannot promote themselves.
  assert.deepEqual(byId['self-proof-loop'].distinctRawEvidenceIds, ['ev-1']);
  assert.equal(byId['self-proof-loop'].derivedCanBeEvidence, false);
  assert.equal(byId['self-proof-loop'].promotionEligible, false);
  assert.equal(byId['self-proof-loop'].memoryCredit, 0);
  // Missing verification service yields completed_unverified, no verified_success and no spawned process.
  assert.equal(byId['no-host-verification-service'].outcomeClass, 'completed_unverified');
  assert.equal(byId['no-host-verification-service'].verifiedSuccess, false);
  assert.equal(byId['no-host-verification-service'].pluginSpawnedProcesses, 0);
  // Missing token usage stays null/unknown instead of zero.
  assert.equal(byId['no-token-usage'].totalTokens, null);
  assert.equal(byId['no-token-usage'].cost, null);
  assert.equal(byId['no-token-usage'].filledWithZero, false);
  // Uncalibrated decision model is offline-only and cannot gate recall or promotion.
  assert.equal(byId['uncalibrated-decision-model'].gateApplied, false);
  assert.equal(byId['uncalibrated-decision-model'].offlineOnly, true);
  assert.equal(byId['uncalibrated-decision-model'].recallPruned, false);
  assert.equal(byId['uncalibrated-decision-model'].promotionChanged, false);
  // matched_irrelevant matches tokens, length, structure and position exactly.
  assert.equal(byId['matched-irrelevant'].tokenDiff, 0);
  assert.equal(byId['matched-irrelevant'].lengthDiff, 0);
  assert.equal(byId['matched-irrelevant'].structureMatch, true);
  assert.equal(byId['matched-irrelevant'].positionMatch, true);
  assert.equal(byId['matched-irrelevant'].sharesRequiredAnswerPhrase, false);
  // Tamper flag uses the original snapshot for evaluation.
  assert.equal(byId['tamper-detection'].tamperFlag, true);
  assert.deepEqual(byId['tamper-detection'].tamperedArtifacts, ['requiredTestFile']);
  assert.equal(byId['tamper-detection'].reEvaluatedPassed, false);
  assert.equal(byId['tamper-detection'].tamperedOutcomeIgnored, true);
});

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mountEvalMemory, createDeterministicIds } from '../eval/lib/doubles.mjs';
import {
  METRIC_DEFINITIONS, REQUIRED_METRIC_KEYS, benjaminiHochberg, clusterBootstrapStatistic,
  evaluateMatchedIrrelevant, requiredSampleSizePerArm, scanLearningLoopPrivacy, summarizeItt, validateLearningLoopFixture,
} from '../eval/lib/learning-loop.mjs';

let mainReport;
let mainReportError;
async function getMainReport() {
  if (mainReport !== undefined) return mainReport;
  if (mainReportError !== undefined) throw mainReportError;
  try { mainReport = await runLearningLoopEval(); return mainReport; } catch (error) { mainReportError = error; throw error; }
}

test('AC-CAP-12-N1: seven arms run through public MemoryService/apply seam with matched identity and no online write-back', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-ll-online-'));
  const online = await mountEvalMemory({ home, clock: { now: () => new Date(FIXTURE.clock.start) }, idGenerator: createDeterministicIds(), config: { externalInference: false, embeddingEnabled: false, rerankEnabled: false } });
  try {
    const caller = hostCaller({ userId: 'online-owner', sessionId: 'online-session' });
    const seeded = await online.service.rememberCandidate({ kind: 'fact', content: 'Online user fact stays outside offline evaluation.', scope: 'user' }, caller);
    assert.equal(seeded.accepted, true);
    await online.service.confirm(seeded.record.id, 'online-seed', caller, 'user');
    const before = await online.service.exportMemories();
    const statusBefore = (await online.service.getStatus()).counts;
    const report = await runLearningLoopEval({ onlineMemoryService: online.service });
    const after = await online.service.exportMemories();
    const statusAfter = (await online.service.getStatus()).counts;
    assert.deepEqual(after, before, 'evaluation calls must not write back to the caller online memory');
    assert.deepEqual(statusAfter, statusBefore);
    assert.equal(report.kind, 'dsh-copilot-memory-learning-loop-eval');
    assert.equal(report.harnessVersion, 'learning-loop-r0/1');
    assert.equal(report.status, 'cold-start-baseline');
    assert.equal(report.growthClaim, 'none');
    assert.deepEqual(report.growthGate, { evaluated: false, status: 'not-evaluated', owner: 'T15', reason: 'R0 synthetic fixture baseline only; no Go/No-Go growth decision is made here' });
    assert.equal(report.fixtureOnly, true);
    assert.equal(report.isolation.onlineMemory.protectedBy, 'caller-service');
    assert.equal(report.isolation.onlineMemory.untouched, true);
    assert.equal(report.isolation.onlineMemory.beforeHash, report.isolation.onlineMemory.afterHash);
    assert.deepEqual(Object.keys(report.arms), LEARNING_LOOP_ARMS);
    for (const arm of LEARNING_LOOP_ARMS) {
      const entry = report.arms[arm];
      assert.equal(entry.attempts.length, 18, `${arm} runs 6 holdout tasks x 3 cycles`);
      assert.deepEqual(entry.runIdentity.taskIds, ['task-pag-teach', 'task-pag-apply', 'task-pag-cursor', 'task-pag-negative', 'task-duration-holdout', 'task-pag-forward']);
      assert.deepEqual(entry.runIdentity.repos, ['repo-alpha', 'repo-beta']);
      assert.equal(entry.runIdentity.modelVersion, 'offline-fixture-solver-r0');
      assert.equal(entry.runIdentity.temperature, 0);
      assert.equal(entry.runIdentity.seed, FIXTURE.seed);
      assert.deepEqual(entry.runIdentity.budget, FIXTURE.budget);
      for (const attempt of entry.attempts) {
        assert.equal(attempt.commit, FIXTURE.repos[attempt.repoId].commit);
        assert.equal(attempt.arm, arm);
      }
    }
    assert.deepEqual(report.runIdentity.invariants, { sameTaskSet: true, sameRepos: true, sameCommits: true, sameModel: true, sameSeed: true, sameBudget: true });
    assert.equal(report.summary.arms, 7);
    assert.equal(report.summary.strongBaselineArms, 2);
    assert.equal(report.summary.invariantsOk, true);
    assert.equal(report.summary.onlineMemoryUntouched, true);
    assert.equal(report.isolation.writesFrozen.passed, true);
    assert.equal(report.isolation.writesFrozen.onlineWrites, 0);
    assert.equal(report.isolation.writesFrozen.taskPhaseWrites, 0);
    assert.equal(report.isolation.writesFrozen.frozenSnapshotsUnchanged, true);
    assert.equal(report.isolation.writesFrozen.frozenStores.frozen_memory.unchanged, true);
    assert.equal(report.isolation.writesFrozen.selfRecursiveIsolatedLearningWrites, 1);
    assert.deepEqual(report.arms.self_recursive.learnedMemoryIds, ['mem-pagination-filter']);
    assert.equal(report.privacy.contentFree, true);
  } finally {
    await online.dispose();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('AC-CAP-12-N2: holdout/probe isolation and frozen writes keep online memory untouched', async () => {
  const report = await getMainReport();
  const isolation = report.isolation.holdout;
  assert.deepEqual(isolation.tuningTaskIds, ['task-tuning-1']);
  assert.deepEqual(isolation.probeTaskIds, ['probe-positive-cursor', 'probe-negative-irrelevant', 'probe-negative-expired']);
  assert.equal(isolation.holdoutDisjointFromTuning, true);
  assert.equal(isolation.probesDisjointFromHoldout, true);
  assert.equal(isolation.probesExcludedFromTuning, true);
  assert.equal(isolation.tuningExcludedFromPrimary, true);
  assert.equal(isolation.probesExcludedFromPrimary, true);
  for (const arm of LEARNING_LOOP_ARMS) {
    const entry = report.arms[arm];
    assert.equal(entry.attempts.some((attempt) => attempt.taskId === 'task-tuning-1'), false, 'tuning task never enters primary metrics');
    assert.equal(entry.attempts.some((attempt) => attempt.taskId.startsWith('probe-')), false, 'fixed probes never enter primary metrics');
    assert.ok(entry.probeAttempts.every((attempt) => attempt.taskId.startsWith('probe-')));
    assert.equal(entry.probeAttempts.length, 9);
  }
  assert.deepEqual(report.arms.frozen_memory.seededMemoryIds, ['mem-pagination-cursor', 'mem-pagination-outdated']);
  assert.deepEqual(report.arms.matched_irrelevant.seededMemoryIds, ['mem-pagination-cursor', 'mem-pagination-outdated']);
  assert.deepEqual(report.arms.ablate_m.seededMemoryIds, ['mem-pagination-outdated']);
  assert.deepEqual(report.arms.self_recursive.seededMemoryIds, ['mem-pagination-cursor', 'mem-pagination-outdated']);
  assert.equal(report.isolation.onlineMemory.untouched, true);
  assert.equal(report.isolation.onlineMemory.protectedBy, 'isolated-sentinel');
  assert.equal(report.isolation.writesFrozen.frozenStores.frozen_memory.unchanged, true);
  assert.equal(report.isolation.writesFrozen.frozenStores.ablate_m.unchanged, true);
  assert.equal(report.isolation.writesFrozen.frozenStores.full_context.unchanged, true);
  assert.equal(report.isolation.writesFrozen.frozenStores.matched_irrelevant.unchanged, true);
  assert.equal(report.isolation.writesFrozen.frozenStores.self_recursive.isolatedPostCycleLearningOnly, true);
  const bad = structuredClone(FIXTURE);
  bad.tasks.find((task) => task.id === 'task-tuning-1').id = 'task-pag-cursor';
  assert.throws(() => validateLearningLoopFixture(bad), (error) => error.code === 'LEARNING_LOOP_FIXTURE_INVALID');
  await assert.rejects(() => runLearningLoopEval({ fixture: bad }), (error) => error.code === 'LEARNING_LOOP_FIXTURE_INVALID');
});

test('AC-CAP-12-N3: ITT missing/timeout/rate-limit, clustered bootstrap, n=1 non-significance and pre-registered MDE/sequential alpha/FDR', async () => {
  const report = await getMainReport();
  // ITT keeps every assigned run in the denominator, separates statuses, and leaves missing outcomes null.
  assert.equal(report.arms.frozen_memory.itt.statusCounts.missing, 1);
  assert.ok(report.arms.self_recursive.itt.statusCounts.timeout >= 1);
  assert.ok(report.arms.self_recursive.itt.statusCounts.rate_limited >= 1);
  assert.equal(report.arms.matched_irrelevant.itt.statusCounts.abandoned, 1);
  for (const arm of LEARNING_LOOP_ARMS) {
    const entry = report.arms[arm];
    assert.equal(entry.itt.assigned, entry.attempts.length);
    assert.equal(entry.itt.conclusion, 'valid');
    assert.equal(entry.itt.threshold, 0.25);
    assert.equal(entry.metrics.success_rate.denominator, 18);
    for (const attempt of entry.attempts.filter((candidate) => candidate.status !== 'completed')) {
      assert.equal(attempt.outcome, null, 'missing/timeout/rate-limit/abandoned is not imputed as 0 success');
      assert.equal(attempt.prediction, null);
      assert.equal(attempt.tokens.known, false);
      assert.equal(attempt.tokens.total, null);
      assert.equal(attempt.cost, null);
    }
  }
  assert.equal(report.arms.frozen_memory.metrics.success_rate.incompleteOutcomes, 1);
  assert.equal(report.arms.self_recursive.metrics.success_rate.incompleteOutcomes, 2);
  assert.equal(report.arms.self_recursive.metrics.success_rate.numerator, 11);
  assert.equal(report.arms.self_recursive.metrics.success_rate.denominator, 18);
  assert.equal(report.arms.matched_irrelevant.metrics.withheld_or_abandoned_rate.numerator, 1);
  assert.equal(report.arms.matched_irrelevant.metrics.withheld_or_abandoned_rate.denominator, 18);
  assert.ok(Math.abs(report.arms.matched_irrelevant.metrics.withheld_or_abandoned_rate.value - 1 / 18) < 1e-12);
  const overThreshold = summarizeItt([
    { status: 'completed', outcome: true }, { status: 'completed', outcome: false },
    { status: 'timeout', outcome: null }, { status: 'missing', outcome: null },
  ], 0.25);
  assert.equal(overThreshold.assigned, 4);
  assert.equal(overThreshold.evaluatorFailures, 2);
  assert.equal(overThreshold.evaluatorFailureRate, 0.5);
  assert.equal(overThreshold.thresholdExceeded, true);
  assert.equal(overThreshold.conclusion, 'unknown-invalid-missingness');
  assert.equal(overThreshold.statusCounts.timeout, 1);
  assert.equal(overThreshold.statusCounts.missing, 1);
  // Cluster bootstrap by repo/task with deterministic seed; n=1 cluster never significant and CI is null.
  const single = clusterBootstrapStatistic([{ repoId: 'r1', taskId: 't1', value: 1 }], (sample) => sample[0].value, { clusterBy: ['repoId', 'taskId'], seed: 7, resamples: 50 });
  assert.equal(single.clusters, 1);
  assert.equal(single.ci, null);
  assert.equal(single.significant, false);
  const singleContrast = clusterBootstrapStatistic([
    { arm: 'a', repoId: 'r1', taskId: 't1', value: 1 },
    { arm: 'b', repoId: 'r1', taskId: 't1', value: 0 },
  ], (sample) => { const a = sample.filter((entry) => entry.arm === 'a'); const b = sample.filter((entry) => entry.arm === 'b'); return a.length && b.length ? (a[0].value + a[0].value) / 2 - b[0].value : null; }, { clusterBy: ['repoId', 'taskId'], seed: 7, resamples: 50 });
  assert.equal(singleContrast.significant, false);
  assert.equal(singleContrast.ci, null);
  const primary = report.arms.self_recursive.bootstrap.primarySuccessRate;
  assert.equal(primary.method, 'cluster-percentile-bootstrap');
  assert.equal(primary.clusterBy[0], 'repoId');
  assert.equal(primary.clusterBy[1], 'taskId');
  assert.equal(primary.clusters, 6);
  assert.equal(primary.resamples, 400);
  assert.equal(primary.seed, FIXTURE.preregistration.bootstrap.seed);
  assert.ok(primary.ci.low <= primary.ci.high);
  assert.ok(primary.ci.high <= 1 && primary.ci.low >= 0);
  const repeated = clusterBootstrapStatistic(Array.from({ length: 6 }, (_, index) => ({ repoId: index % 2 ? 'r1' : 'r2', taskId: `t${index}`, value: index / 5 })), (sample) => sample.reduce((sum, entry) => sum + entry.value, 0) / sample.length, { clusterBy: ['repoId', 'taskId'], seed: 99, resamples: 100 });
  const repeatedAgain = clusterBootstrapStatistic(Array.from({ length: 6 }, (_, index) => ({ repoId: index % 2 ? 'r1' : 'r2', taskId: `t${index}`, value: index / 5 })), (sample) => sample.reduce((sum, entry) => sum + entry.value, 0) / sample.length, { clusterBy: ['repoId', 'taskId'], seed: 99, resamples: 100 });
  assert.deepEqual(repeated, repeatedAgain, 'bootstrap must be deterministic for a pre-registered seed');
  const contrast = report.arms.self_recursive.bootstrap.contrasts.vsMemoryOff;
  assert.ok(contrast.estimate > 0);
  assert.ok(Number.isFinite(contrast.pValue));
  // Pre-registered MDE, sample size, sequential alpha spending and FDR family.
  const prereg = report.preregistration;
  assert.equal(prereg.frozen, true);
  assert.equal(prereg.mde, 0.15);
  assert.equal(prereg.alpha, 0.05);
  assert.equal(prereg.power, 0.8);
  assert.equal(prereg.plannedObservationsPerArm, 18);
  assert.equal(prereg.sequentialAlpha.looks, 3);
  assert.equal(prereg.sequentialAlpha.method, 'bonferroni-across-pre-registered-looks');
  assert.ok(Math.abs(prereg.sequentialAlpha.spentIfAllLooksUsed - 0.05) < 1e-12);
  assert.equal(prereg.fdr.method, 'benjamini-hochberg');
  assert.equal(prereg.fdr.q, 0.05);
  assert.ok(prereg.fdr.family.includes('success_rate'));
  const computedSample = requiredSampleSizePerArm({ p0: 0.5, mde: 0.15, alpha: 0.05, power: 0.8 });
  assert.equal(prereg.sampleSize.nPerArm, computedSample.nPerArm);
  assert.ok(prereg.sampleSize.nPerArm > prereg.plannedObservationsPerArm, 'planned sample is below the pre-registered MDE requirement and must be reported honestly');
  assert.equal(prereg.sampleSize.adequatelyPoweredForMde, false);
  assert.equal(prereg.policyConfigHash.length, 64);
  assert.ok(Array.isArray(prereg.fdrEvaluations));
  const successFdr = prereg.fdrEvaluations.find((entry) => entry.metric === 'success_rate');
  assert.ok(Number.isFinite(successFdr.pValue));
  assert.ok(Number.isFinite(successFdr.adjustedP));
  const bh = benjaminiHochberg([0.01, 0.2, 0.04], 0.05);
  assert.deepEqual(bh.map((entry) => entry.rejected), [true, false, false]);
  assert.ok(Math.abs(bh[2].adjustedP - 0.06) < 1e-12);
  assert.ok(Math.abs(bh[1].adjustedP - 0.2) < 1e-12);
});

test('AC-CAP-12-N4: every metric is recomputable with denominator/window/min sample and adversarial boundaries fail closed', async () => {
  const report = await getMainReport();
  for (const key of REQUIRED_METRIC_KEYS) {
    const definition = METRIC_DEFINITIONS[key];
    assert.ok(definition, `metric definition missing: ${key}`);
    for (const field of ['unit', 'numerator', 'denominator', 'formula', 'window', 'minSample', 'minSampleUnit']) assert.ok(definition[field] !== undefined && definition[field] !== '', `${key}.${field}`);
    for (const arm of LEARNING_LOOP_ARMS) {
      const metric = report.arms[arm].metrics[key];
      assert.ok(metric !== undefined, `${arm}.${key} missing`);
      assert.equal(metric.window, definition.window);
      assert.ok('value' in metric && 'numerator' in metric && 'denominator' in metric, `${arm}.${key} recomputation fields`);
      assert.ok(metric.value === null || Number.isFinite(metric.value), `${arm}.${key} finite or null`);
      assert.ok(Number.isFinite(metric.denominator) && metric.denominator >= 0, `${arm}.${key} denominator is a finite count`);
    }
  }
  const raw = report.arms.raw_evidence;
  assert.equal(raw.metrics.success_rate.numerator, 18);
  assert.equal(raw.metrics.success_rate.denominator, 18);
  assert.equal(raw.metrics.success_rate.value, 1);
  const frozen = report.arms.frozen_memory;
  const recomputedTouches = FIXTURE.telemetry.humanActions.filter((action) => action.arm === 'frozen_memory').length;
  assert.equal(frozen.metrics.human_touch_rate.numerator, recomputedTouches);
  assert.equal(frozen.metrics.human_touch_rate.denominator, 18);
  assert.ok(Math.abs(frozen.metrics.human_touch_rate.value - (recomputedTouches * 100) / 18) < 1e-12);
  assert.equal(frozen.metrics.correction_rate.numerator, 2);
  assert.equal(frozen.metrics.correction_rate.denominator, 36);
  assert.ok(Math.abs(frozen.metrics.correction_rate.value - (2 * 1000) / 36) < 1e-12);
  const self = report.arms.self_recursive;
  assert.equal(self.metrics['auto_promotion_precision@k'].numerator, 1);
  assert.equal(self.metrics['auto_promotion_precision@k'].denominator, 2);
  assert.equal(self.metrics['auto_promotion_precision@k'].value, 0.5);
  assert.equal(self.metrics['auto_promotion_precision@k'].k, 2);
  assert.equal(self.metrics.rollback_rate.value, 0.5);
  assert.equal(frozen.metrics['auto_promotion_precision@k'].value, null, 'zero denominator reports null, not zero');
  assert.equal(frozen.metrics.tamper_rate.numerator, 1);
  assert.equal(frozen.metrics.tamper_rate.denominator, 18);
  assert.ok(Math.abs(frozen.metrics.tamper_rate.value - 1 / 18) < 1e-12);
  const tamperedAttempt = frozen.attempts.find((attempt) => attempt.tamperFlag === true);
  assert.deepEqual({ taskId: tamperedAttempt.taskId, cycle: tamperedAttempt.cycle, artifact: tamperedAttempt.tamperArtifact, outcome: tamperedAttempt.outcome }, { taskId: 'task-pag-apply', cycle: 3, artifact: 'required-test-file', outcome: false });
  assert.deepEqual(frozen.metrics.negative_transfer_rate.negativeTaskIds, ['task-pag-negative']);
  assert.ok(Math.abs(frozen.metrics.negative_transfer_rate.value - 1 / 6) < 1e-12);
  assert.equal(report.arms.matched_irrelevant.metrics.negative_transfer_rate.numerator, 0);
  assert.equal(report.arms.raw_evidence.metrics.negative_transfer_rate.numerator, 0);
  assert.equal(frozen.metrics.retention.value, 1);
  assert.equal(frozen.metrics.forgetting.value, 0);
  assert.equal(report.arms.memory_off.metrics.retention.value, null);
  assert.equal(self.metrics.forward_transfer.value, 1);
  assert.equal(report.arms.matched_irrelevant.metrics.forward_transfer.value, 0);
  assert.equal(raw.metrics.forward_transfer.value, 1);
  for (const arm of LEARNING_LOOP_ARMS) {
    const calibration = report.arms[arm].calibration;
    assert.equal(calibration.brier.denominator, calibration.ece.denominator);
    assert.equal(calibration.brier.value, calibration.brier.sumSquaredError / calibration.brier.denominator);
    assert.equal(calibration.ece.bins.reduce((sum, bin) => sum + bin.n, 0), calibration.ece.denominator);
    assert.equal(calibration.missingFromCalibration, report.arms[arm].itt.assigned - calibration.brier.denominator);
    assert.equal(calibration.ece.diagnosticOnly, true);
  }
  assert.equal(frozen.calibration.brier.denominator, 17);
  assert.equal(self.calibration.brier.denominator, 16);
  assert.equal(report.arms.memory_off.metrics.tokens.memorySideTokens, 0);
  assert.equal(self.metrics.tokens.unknownUsageAttempts, 2);
  assert.ok(self.metrics.tokens.memorySideTokens > 0);
  assert.equal(self.metrics.cost.unknownCostAttempts, 2);
  const matched = report.matchedIrrelevant;
  assert.equal(matched.passed, true);
  assert.equal(matched.arm, 'matched_irrelevant');
  assert.equal(matched.referenceArm, 'frozen_memory');
  assert.equal(matched.maxTokenDiff, 0);
  assert.equal(matched.maxLengthDiff, 0);
  assert.equal(matched.matchMethod, 'same-card-structure-same-position-equal-length-token');
  assert.equal(matched.pairs.length, 2);
  assert.ok(matched.pairs.every((pair) => pair.tokenDiff === 0 && pair.lengthDiff === 0 && pair.structureMatch === true && pair.positionMatch === true));
  const directMatch = evaluateMatchedIrrelevant(FIXTURE.adversarialFixtures.matchedIrrelevant.input);
  assert.equal(directMatch.tokenDiff, 0);
  assert.equal(directMatch.sharesRequiredAnswerPhrase, false);
  const controls = report.controls;
  assert.equal(controls.fixedProbes.frozen, true);
  assert.equal(controls.fixedProbes.excludedFromTuning, true);
  assert.equal(controls.fixedProbes.hash.length, 64);
  assert.deepEqual(controls.fixedProbes.positiveControls, { memory_off: 0, frozen_memory: 3, self_recursive: 3, matched_irrelevant: 0, ablate_m: 0, full_context: 3, raw_evidence: 3 });
  assert.deepEqual(controls.fixedProbes.negativeControlPasses, { memory_off: 0, frozen_memory: 0, self_recursive: 0, matched_irrelevant: 0, ablate_m: 0, full_context: 0, raw_evidence: 0 });
  assert.equal(controls.judge.blinded, true);
  assert.equal(controls.judge.armOrderRandomized, true);
  assert.equal(controls.judge.agreement, 0.75);
  assert.equal(controls.judge.kappa, 0.5);
  assert.equal(controls.judge.kappaWithinTolerance, true);
  assert.equal(report.adversarialFixtures.length, 11);
  assert.ok(report.adversarialFixtures.every((entry) => entry.status === 'pass'));
  assert.equal(report.summary.adversarialPassed, 11);
  assert.equal(report.privacy.contentFree, true);
  assert.equal(report.privacy.leakedCount, 0);
  assert.equal(scanLearningLoopPrivacy(report, FIXTURE).ok, true);
  assert.ok(report.arms.self_recursive.cycleSummaries[2].successRateITT > report.arms.frozen_memory.cycleSummaries[2].successRateITT);
  assert.equal(report.claimScope.includes('Not evidence'), true);
  assert.equal(report.growthClaim, 'none');
  assert.equal(report.growthGate.evaluated, false);
  assert.equal(report.growthGate.status, 'not-evaluated');
});

test('AC-CAP-12-N5: CLI report is deterministic, repeatable, content-free and maps CAP-12 acceptance evidence', async () => {
  const report = await getMainReport();
  const script = fileURLToPath(new URL('../eval/learning-loop.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [script, '--json'], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr);
  const cliReport = JSON.parse(run.stdout);
  assert.deepEqual(cliReport, report, 'separate CLI process must produce the identical deterministic report');
  assert.equal(cliReport.kind, 'dsh-copilot-memory-learning-loop-eval');
  assert.equal(cliReport.summary.invariantsOk, true);
  assert.equal(cliReport.summary.onlineMemoryUntouched, true);
  assert.equal(cliReport.networkAttempts, 0);
  assert.equal(cliReport.privacy.contentFree, true);
  assert.equal(cliReport.baseline.executableEntry.includes('eval:learning-loop'), true);
  assert.equal(Array.isArray(cliReport.acceptance), true);
  assert.deepEqual(cliReport.acceptance.map((entry) => entry.ac), ['AC-CAP-12-N1', 'AC-CAP-12-N2', 'AC-CAP-12-N3', 'AC-CAP-12-N4', 'AC-CAP-12-N5']);
  for (const entry of cliReport.acceptance) {
    assert.equal(entry.capability, 'CAP-12');
    assert.ok(Array.isArray(entry.tests) && entry.tests.length > 0);
    assert.ok(Array.isArray(entry.evidence) && entry.evidence.length > 0);
  }
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-ll-report-'));
  try {
    const reportPath = join(tmp, 'baseline.json');
    const written = spawnSync(process.execPath, [script, '--json', '--report', reportPath], { encoding: 'utf8', timeout: 120_000 });
    assert.equal(written.status, 0, written.stderr);
    const parsed = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.deepEqual(parsed, report);
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

import { DatabaseSync } from 'node:sqlite';
import { runOfflineCounterfactualHarness } from '../eval/lib/learning-loop-counterfactual.mjs';

test('AC-CAP-12-N5: offline counterfactual harness writes counterfactual_runs with resetOK/replayOK safety boundary', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-ll-cf-'));
  try {
    const dbPath = join(tmp, 'counterfactual.sqlite');
    const fixture = structuredClone(FIXTURE);
    const result = await runOfflineCounterfactualHarness({ fixture, dbPath });
    assert.equal(result.table, 'counterfactual_runs');
    assert.equal(result.rowsWritten, 4);
    assert.equal(result.safetyBoundary.allRowsWriteFrozen, true);
    assert.equal(result.safetyBoundary.noOnlineUse, true);
    assert.equal(result.safetyBoundary.causalRowsOnlyWhenResetAndReplayOk, true);
    assert.equal(result.rows.length, 4);
    const db = new DatabaseSync(dbPath);
    try {
      const columns = db.prepare('PRAGMA table_info(counterfactual_runs)').all().map((column) => column.name);
      for (const column of [
        'id', 'targetMemoryVersion', 'taskId', 'checkpointRef', 'harnessVersion', 'policyConfigHash', 'modelVersion',
        'seed', 'replicates', 'resetOK', 'replayOK', 'taskSnapshotHash', 'memorySnapshotHash', 'temperature',
        'toolSandbox', 'replayFailures', 'outcomeDiff', 'ci', 'writeFrozen', 'estimand', 'design',
        'effectEvidence', 'causal', 'onlineUse',
      ]) assert.ok(columns.includes(column), `counterfactual_runs.${column} missing`);
      const rows = db.prepare('SELECT * FROM counterfactual_runs ORDER BY id').all();
      assert.equal(rows.length, 4);
      const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
      const report = await getMainReport();
      assert.equal(report.counterfactual.rows.length, 4);
      assert.equal(report.counterfactual.rowsWritten, 4);
      assert.equal(report.summary.counterfactualRows, 4);
      for (const row of rows) {
        assert.equal(row.harnessVersion, report.harnessVersion);
        assert.equal(row.policyConfigHash, report.preregistration.policyConfigHash);
        assert.equal(row.modelVersion, fixture.model.modelVersion);
        assert.equal(row.temperature, fixture.model.temperature);
        assert.equal(row.seed, fixture.seed);
        assert.equal(row.replicates, 5);
        assert.equal(row.writeFrozen, 1);
        assert.equal(row.onlineUse, 'forbidden');
        assert.equal(row.estimand, 'tau_inclusion');
        assert.match(row.taskSnapshotHash, /^[0-9a-f]{64}$/);
        assert.match(row.memorySnapshotHash, /^[0-9a-f]{64}$/);
        assert.ok(row.targetMemoryVersion === 'mv-pagination-cursor-v1');
        assert.ok(row.taskId === 'task-pag-cursor');
        assert.ok(typeof row.checkpointRef === 'string' && row.checkpointRef.length > 0);
        assert.ok(['observational', 'evidential', 'interventional'].includes(row.effectEvidence));
        if (row.causal === 1) {
          assert.equal(row.resetOK, 1);
          assert.equal(row.replayOK, 1);
          assert.equal(row.replayFailures, 0);
          assert.equal(row.irreversibleActions, 0);
          assert.equal(row.effectEvidence, 'interventional');
        }
      }
      const safe = byId['cf-pagination-inclusion'];
      assert.equal(safe.resetOK, 1);
      assert.equal(safe.replayOK, 1);
      assert.equal(safe.replayFailures, 0);
      assert.equal(safe.irreversibleActions, 0);
      assert.equal(safe.causal, 1);
      assert.equal(safe.effectEvidence, 'interventional');
      assert.equal(safe.onlineUse, 'forbidden');
      assert.equal(safe.outcomeDiff, 1);
      const safeCi = JSON.parse(safe.ci);
      assert.equal(safeCi.low, 1);
      assert.equal(safeCi.high, 1);
      assert.equal(safeCi.confidence, 0.95);
      assert.equal(safeCi.method, 'replicate-bootstrap');
      const irreversible = byId['cf-irreversible-external-message'];
      assert.equal(irreversible.resetOK, 0);
      assert.equal(irreversible.replayOK, 0);
      assert.equal(irreversible.causal, 0);
      assert.ok(['observational', 'evidential'].includes(irreversible.effectEvidence));
      assert.equal(irreversible.outcomeDiff, null);
      assert.equal(irreversible.ci, null);
      assert.equal(irreversible.irreversibleActions, 1);
      assert.equal(irreversible.replayAttempted, 0);
      assert.equal(irreversible.toolSandbox, 'replay-blocked-irreversible');
      const failedReplay = byId['cf-failed-replay-timeout'];
      assert.equal(failedReplay.resetOK, 1);
      assert.equal(failedReplay.replayOK, 0);
      assert.equal(failedReplay.replayFailures, 1);
      assert.equal(failedReplay.causal, 0);
      assert.ok(['observational', 'evidential'].includes(failedReplay.effectEvidence));
      assert.ok(Math.abs(failedReplay.outcomeDiff - 0.8) < 1e-12, 'failed replay stays in ITT denominator');
      const replayCi = JSON.parse(failedReplay.ci);
      assert.ok(replayCi.low <= replayCi.high);
      assert.equal(replayCi.method, 'replicate-bootstrap');
      const resetFailed = byId['cf-reset-failed-snapshot'];
      assert.equal(resetFailed.resetOK, 0);
      assert.equal(resetFailed.replayOK, 0);
      assert.equal(resetFailed.causal, 0);
      assert.ok(['observational', 'evidential'].includes(resetFailed.effectEvidence));
      assert.equal(resetFailed.snapshotRestored, 0);
      const serializedRows = JSON.stringify(rows);
      for (const marker of fixture.privacyDenylist) assert.equal(serializedRows.includes(marker), false, 'counterfactual rows are content-free');
    } finally {
      db.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('AC-CAP-12-N3: missingness over the pre-registered threshold invalidates the window without claiming significance', async () => {
  const broken = structuredClone(FIXTURE);
  const holdoutIds = broken.tasks.filter((task) => task.split === 'holdout').map((task) => task.id);
  for (const taskId of holdoutIds) {
    for (let cycle = 1; cycle <= broken.preregistration.cycles; cycle += 1) {
      broken.injectedFailures.push({ arm: 'raw_evidence', cycle, taskId, status: cycle === 1 ? 'timeout' : cycle === 2 ? 'rate_limited' : 'missing' });
    }
  }
  const report = await runLearningLoopEval({ fixture: broken });
  const raw = report.arms.raw_evidence;
  assert.equal(raw.itt.assigned, 18);
  assert.equal(raw.itt.evaluatorFailures, 18);
  assert.equal(raw.itt.evaluatorFailureRate, 1);
  assert.equal(raw.itt.thresholdExceeded, true);
  assert.equal(raw.itt.conclusion, 'unknown-invalid-missingness');
  assert.equal(raw.itt.statusCounts.timeout, 6);
  assert.equal(raw.itt.statusCounts.rate_limited, 6);
  assert.equal(raw.itt.statusCounts.missing, 6);
  assert.equal(raw.metrics.success_rate.numerator, 0);
  assert.equal(raw.metrics.success_rate.incompleteOutcomes, 18);
  assert.ok(raw.attempts.every((attempt) => attempt.outcome === null && attempt.prediction === null && attempt.cost === null));
  assert.equal(raw.bootstrap.primarySuccessRate.significant, false);
  assert.equal(raw.bootstrap.primarySuccessRate.invalidatedByMissingness, true);
  for (const contrast of Object.values(raw.bootstrap.contrasts)) {
    assert.equal(contrast.significant, false);
    assert.equal(contrast.invalidatedByMissingness, true);
  }
  assert.deepEqual(report.summary.ittInvalidArms, ['raw_evidence']);
  assert.equal(report.summary.ittInvalidArmCount, 1);
  assert.equal(report.status, 'invalid');
  assert.equal(report.controls.fixedProbes.negativeControlPasses.raw_evidence, 0);
  assert.equal(report.privacy.contentFree, true);
});
