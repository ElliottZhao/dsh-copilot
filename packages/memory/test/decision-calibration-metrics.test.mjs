import './admit-provisioned-patch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanupHome, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv,
} from '../test-support/harness.mjs';

function approx(actual, expected, epsilon = 1e-9, message) {
  assert.equal(typeof actual, 'number', message ?? 'expected a finite number');
  assert.ok(Math.abs(actual - expected) <= epsilon, (message ?? 'numeric value differs') + ': ' + actual + ' vs ' + expected);
}

function emptyAnswer(type, patch = {}) {
  return {
    type, abstain: false, unknown: false, probability: null, choice: null, probabilities: null,
    score: null, distribution: null, interval: null, confidence: null, ...patch,
  };
}

/** Local deterministic provider injected through the public registerDecisionModel seam (no network). */
function stateDrivenModel() {
  return {
    id: 'state-driven-test-double',
    external: false,
    async judge(request) {
      const [key] = Object.keys(request.questions);
      const spec = request.questions[key];
      const state = request.state;
      let answer;
      if (spec.type === 'noul') {
        answer = emptyAnswer('noul', {
          probability: state.p,
          confidence: state.confidence ?? state.p,
        });
      } else if (spec.type === 'choice') {
        const probabilities = state.probabilities;
        const choice = state.choice ?? Object.keys(probabilities).reduce((best, label) => probabilities[label] > probabilities[best] ? label : best);
        answer = emptyAnswer('choice', {
          choice,
          probabilities,
          confidence: Math.max(...Object.values(probabilities)),
        });
      } else {
        answer = emptyAnswer('score', {
          score: state.score,
          ...(state.distribution === undefined ? {} : { distribution: state.distribution }),
          ...(state.interval === undefined ? {} : { interval: state.interval }),
          ...(state.confidence === undefined ? {} : { confidence: state.confidence }),
        });
      }
      return {
        answers: { [key]: answer },
        usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
        model: request.model ?? 'Kev-4b',
        provider: 'state-driven-test-double',
        latencyMs: 1,
      };
    },
  };
}

async function mountCalibration(config = {}) {
  const home = makeTempHome('dsh-memory-decision-cal-');
  const restore = withEnv(home);
  const mounted = await mountMemory({
    config: {
      embeddingEnabled: false,
      rerankEnabled: false,
      externalInference: false,
      decisionModelEnabled: true,
      decisionModelModel: 'Kev-4b',
      ...config,
    },
    tools: makeFakeTools(),
    skills: makeFakeSkills(),
    credentials: { describe: async () => ({ configured: false }), resolve: async () => undefined },
  });
  mounted.service.registerDecisionModel(stateDrivenModel());
  return { home, restore, ...mounted };
}

const GEN = 'test-gen';

function judgement(service, overrides = {}) {
  return service.judgeDecision({
    questionKey: 'q_bin',
    type: 'noul',
    state: { p: 0.5 },
    model: 'Kev-4b',
    generator: GEN,
    questionVersion: 'q-v1',
    rubricVersion: 'r-v1',
    scope: { type: 'project', id: 'p1' },
    ...overrides,
  });
}

function stateQuery(overrides = {}) {
  return {
    model: 'Kev-4b',
    generator: GEN,
    predicate: 'q_bin',
    type: 'noul',
    questionVersion: 'q-v1',
    rubricVersion: 'r-v1',
    scope: { type: 'project', id: 'p1' },
    split: 'heldout',
    rawCalibrated: 'raw',
    ...overrides,
  };
}

test('T09/CAP-11 calibration: binary proper score (Brier/BSS), ECE diagnostics with reliability bins and clustered CI, contamination exclusion, and raw/calibrated split isolation', async () => {
  const h = await mountCalibration();
  try {
    const samples = [
      { p: 0.2, observed: 0, task: 'h1', cluster: 'repo-a' },
      { p: 0.8, observed: 1, task: 'h2', cluster: 'repo-a' },
      { p: 0.5, observed: 0, task: 'h3', cluster: 'repo-b' },
      { p: 0.5, observed: 1, task: 'h4', cluster: 'repo-b' },
    ];
    for (const sample of samples) {
      const result = await judgement(h.service, {
        state: { p: sample.p }, taskId: sample.task, cache: false,
      });
      assert.equal(result.run.raw.probability, sample.p);
      assert.equal(result.run.calibrated, null, 'no fit samples means no calibrated prediction');
      h.service.recordDecisionOutcome({
        runId: result.run.id, observed: sample.observed, split: 'heldout',
        clusterKey: sample.cluster, independenceKey: 'item-' + sample.task,
      });
    }
    const contaminated = await judgement(h.service, {
      state: { p: 0.01 }, taskId: 'h5', cache: false,
    });
    h.service.recordDecisionOutcome({
      runId: contaminated.run.id, observed: 1, split: 'heldout', clusterKey: 'repo-c',
      independenceKey: 'item-h5', interventionContaminated: true,
    });

    const raw = h.service.getCalibrationState(stateQuery());
    assert.ok(raw, 'heldout raw calibration_state exists');
    assert.equal(raw.rawCalibrated, 'raw');
    assert.equal(raw.split, 'heldout');
    assert.equal(raw.status, 'ready');
    assert.equal(raw.n, 4);
    assert.equal(raw.nTasks, 4);
    assert.equal(raw.nEff, 4);
    assert.equal(raw.independentTrials, 4);
    assert.equal(raw.abstainCount, 0);
    assert.equal(raw.properScore, 'brier');
    approx(raw.properScoreValue, 0.145);
    approx(raw.brier, 0.145);
    approx(raw.brierSkillScore, 0.42);
    approx(raw.baseRate, 0.5);
    approx(raw.ece, 0.1);
    assert.equal(raw.reliabilityBins.length, 10);
    const bins = new Map(raw.reliabilityBins.map((bin) => [bin.low, bin]));
    assert.equal(bins.get(0.2).count, 1);
    approx(bins.get(0.2).meanConfidence, 0.2);
    approx(bins.get(0.2).observedRate, 0);
    assert.equal(bins.get(0.5).count, 2);
    approx(bins.get(0.5).meanConfidence, 0.5);
    approx(bins.get(0.5).observedRate, 0.5);
    assert.equal(bins.get(0.8).count, 1);
    approx(bins.get(0.8).observedRate, 1);
    assert.equal(bins.get(0).count, 0);
    assert.equal(bins.get(0).meanConfidence, null);
    assert.ok(raw.ci, 'clustered CI is present');
    assert.equal(raw.ci.method, 'cluster-bootstrap-percentile');
    assert.equal(raw.ci.level, 0.95);
    assert.equal(raw.ci.clusters, 2);
    assert.ok(raw.ci.bootstrapSamples >= 100);
    assert.ok(raw.ci.low <= raw.ci.high);
    assert.ok(raw.ci.low >= 0 && raw.ci.high <= 1);
    assert.equal(raw.contaminatedExcluded, 1, 'intervention-contaminated label excluded from primary calibration');
    assert.equal(raw.invalidated, false);
    assert.equal(raw.gateEligible, false);
    assert.equal(raw.gateReason, 'policy-not-frozen');
    assert.equal(raw.windowStartedAt !== null, true);
    assert.equal(raw.windowEndedAt !== null, true);

    const calibrated = h.service.getCalibrationState(stateQuery({ rawCalibrated: 'calibrated' }));
    assert.ok(calibrated, 'raw and calibrated calibration_state are stored separately');
    assert.equal(calibrated.rawCalibrated, 'calibrated');
    assert.equal(calibrated.n, 0);
    assert.equal(calibrated.status, 'uncalibrated');
    assert.equal(calibrated.contaminatedExcluded, 1);

    assert.equal(h.service.getCalibrationState(stateQuery({ split: 'calibration' })), undefined, 'splits are isolated');
    assert.equal(h.service.getCalibrationState(stateQuery({ model: 'SemIf' })), undefined);
    assert.equal(h.service.getCalibrationState(stateQuery({ generator: 'other' })), undefined);
    assert.equal(h.service.getCalibrationState(stateQuery({ rubricVersion: 'r-v2' })), undefined);
    assert.equal(h.service.getCalibrationState(stateQuery({ scope: { type: 'project', id: 'p2' } })), undefined);
    assert.equal(h.service.getCalibrationState(stateQuery({ predicate: 'q_other' })), undefined);
  } finally {
    await h.dispose(); h.restore(); cleanupHome(h.home);
  }
});

test('T09/CAP-11 calibration: proper scores by output type (multiclass log-loss/Brier, ordinal Brier/MAE/coverage, continuous CRPS/MAE/RMSE)', async () => {
  const h = await mountCalibration();
  try {
    // Multiclass choice: two labelled heldout decisions.
    const choiceSamples = [
      { probabilities: { a: 0.7, b: 0.2, c: 0.1 }, observed: 'a', task: 'c1' },
      { probabilities: { a: 0.1, b: 0.8, c: 0.1 }, observed: 'c', task: 'c2' },
    ];
    for (const sample of choiceSamples) {
      const result = await judgement(h.service, {
        questionKey: 'q_choice', type: 'choice', criteria: ['a', 'b', 'c'],
        state: { probabilities: sample.probabilities }, taskId: sample.task, cache: false,
      });
      h.service.recordDecisionOutcome({ runId: result.run.id, observed: sample.observed, split: 'heldout', clusterKey: 'cluster-' + sample.task });
    }
    const choice = h.service.getCalibrationState(stateQuery({ predicate: 'q_choice', type: 'choice' }));
    assert.ok(choice);
    assert.equal(choice.properScore, 'log_loss');
    approx(choice.properScoreValue, 1.329630018466389, 1e-9);
    approx(choice.logLoss, 1.329630018466389, 1e-9);
    approx(choice.multiclassBrier, 0.8, 1e-9);
    approx(choice.brier, 0.8, 1e-9);
    approx(choice.ece, 0.55, 1e-9);
    const choiceBins = new Map(choice.reliabilityBins.map((bin) => [bin.low, bin]));
    assert.equal(choiceBins.get(0.7).count, 1);
    assert.equal(choiceBins.get(0.8).count, 1);
    assert.equal(choice.n, 2);
    assert.equal(choice.nTasks, 2);
    assert.equal(choice.nEff, 2);
    assert.equal(choice.gateEligible, false);
    assert.equal(choice.gateReason, 'policy-not-frozen');

    // Ordinal score: Brier over cumulative levels, MAE, interval coverage.
    const ordinalSamples = [
      { score: 2, distribution: [0.1, 0.2, 0.7], interval: { low: 0, high: 2 }, observed: 1, task: 'o1' },
      { score: 0, distribution: [0.8, 0.2, 0], interval: { low: 0, high: 1 }, observed: 2, task: 'o2' },
    ];
    for (const sample of ordinalSamples) {
      const result = await judgement(h.service, {
        questionKey: 'q_ordinal', type: 'score', criteria: ['low', 'mid', 'high'],
        state: { score: sample.score, distribution: sample.distribution, interval: sample.interval },
        taskId: sample.task, cache: false,
      });
      assert.equal(result.run.scale, 'ordinal');
      h.service.recordDecisionOutcome({ runId: result.run.id, observed: sample.observed, split: 'heldout', clusterKey: 'cluster-' + sample.task });
    }
    const ordinal = h.service.getCalibrationState(stateQuery({ predicate: 'q_ordinal', type: 'score' }));
    assert.ok(ordinal);
    assert.equal(ordinal.properScore, 'ordinal_brier');
    approx(ordinal.properScoreValue, 0.535, 1e-9);
    approx(ordinal.ordinalBrier, 0.535, 1e-9);
    approx(ordinal.mae, 1.5, 1e-9);
    approx(ordinal.intervalCoverage, 0.5, 1e-9);
    assert.equal(ordinal.ece, null);
    assert.deepEqual(ordinal.reliabilityBins, []);
    assert.equal(ordinal.gateEligible, false);

    // Continuous score: CRPS (degenerate point forecast), MAE, RMSE.
    const continuousSamples = [
      { score: 0.2, observed: 0.5, task: 'x1' },
      { score: 0.8, observed: 0.4, task: 'x2' },
    ];
    for (const sample of continuousSamples) {
      const result = await judgement(h.service, {
        questionKey: 'q_continuous', type: 'score', scale: 'continuous',
        state: { score: sample.score }, taskId: sample.task, cache: false,
      });
      assert.equal(result.run.scale, 'continuous');
      h.service.recordDecisionOutcome({ runId: result.run.id, observed: sample.observed, split: 'heldout', clusterKey: 'cluster-' + sample.task });
    }
    const continuous = h.service.getCalibrationState(stateQuery({ predicate: 'q_continuous', type: 'score' }));
    assert.ok(continuous);
    assert.equal(continuous.properScore, 'crps');
    approx(continuous.properScoreValue, 0.35, 1e-12);
    approx(continuous.crps, 0.35, 1e-12);
    approx(continuous.mae, 0.35, 1e-12);
    approx(continuous.rmse, Math.sqrt(0.125), 1e-12);
    assert.equal(continuous.gateEligible, false);
    assert.equal(continuous.gateReason, 'policy-not-frozen');
  } finally {
    await h.dispose(); h.restore(); cleanupHome(h.home);
  }
});

test('T09/CAP-11 calibration: raw/calibrated predictions are fitted only from fit split; uncalibrated or unfrozen policy never gates; explicit frozen policy can apply only calibrated output; model/question changes separate and invalidate old buckets', async () => {
  const h = await mountCalibration();
  try {
    const frozenPolicy = {
      id: 'test-r0-frozen-policy', frozen: true, requiredSplit: 'heldout',
      minSamples: 2, minTasks: 2, minNEff: 2, maxEce: 0.5, maxProperScore: 0.25,
    };
    h.service.setDecisionCalibrationPolicy(frozenPolicy);

    // Before any fit labels there is no calibrator and no gate even under a frozen policy.
    const uncalibrated = await judgement(h.service, {
      state: { p: 0.9 }, taskId: 'gate-pre', intendedUse: 'gate', cache: false,
    });
    assert.equal(uncalibrated.run.raw.probability, 0.9);
    assert.equal(uncalibrated.run.calibrated, null);
    assert.equal(uncalibrated.run.calibrationId, null);
    assert.equal(uncalibrated.run.gateEligible, false);
    assert.equal(uncalibrated.run.applied, false);
    assert.equal(uncalibrated.run.applyReason, 'uncalibrated');
    assert.equal(uncalibrated.effectiveDecision, null);

    // Fit split: raw 0.9 is overconfident (8 negatives, 2 positives); fitted calibration shrinks it.
    for (let index = 0; index < 10; index += 1) {
      const result = await judgement(h.service, {
        state: { p: 0.9 }, taskId: 'fit-' + index, cache: false,
      });
      h.service.recordDecisionOutcome({
        runId: result.run.id, observed: index < 8 ? 0 : 1, split: 'fit', clusterKey: 'fit-repo-' + index,
        independenceKey: 'fit-' + index,
      });
    }
    const fitRaw = h.service.getCalibrationState(stateQuery({ split: 'fit' }));
    assert.ok(fitRaw);
    assert.equal(fitRaw.n, 10);
    assert.equal(fitRaw.properScore, 'brier');
    approx(fitRaw.baseRate, 0.2);

    // Heldout runs made after fitting carry both raw and calibrated predictions.
    const heldoutRuns = [];
    for (let index = 0; index < 4; index += 1) {
      const result = await judgement(h.service, {
        state: { p: 0.9 }, taskId: 'held-' + index, cache: false,
      });
      assert.equal(result.run.raw.probability, 0.9, 'raw prediction is preserved');
      assert.ok(result.run.calibrated, 'calibrated prediction is stored separately');
      assert.ok(result.run.calibrated.probability < 0.9, 'calibrated probability shrinks the overconfident raw score');
      assert.equal(result.run.calibrationId !== null, true);
      assert.equal(result.run.probability, result.run.calibrated.probability);
      assert.equal(result.run.decision, result.run.calibrated.probability >= 0.5 ? 'yes' : 'no');
      heldoutRuns.push(result.run);
      h.service.recordDecisionOutcome({
        runId: result.run.id, observed: index < 3 ? 0 : 1, split: 'heldout',
        clusterKey: 'held-repo-' + index, independenceKey: 'held-' + index,
      });
    }
    const fitCalibrated = h.service.getCalibrationState(stateQuery({ split: 'fit', rawCalibrated: 'calibrated' }));
    assert.ok(fitCalibrated);
    assert.equal(fitCalibrated.status, 'calibrated');
    assert.equal(typeof fitCalibrated.properScoreValue, 'number');
    assert.ok(fitCalibrated.properScoreValue >= 0 && fitCalibrated.properScoreValue <= 1);
    const heldoutCalibrated = h.service.getCalibrationState(stateQuery({ rawCalibrated: 'calibrated' }));
    assert.ok(heldoutCalibrated);
    assert.equal(heldoutCalibrated.status, 'calibrated');
    assert.equal(heldoutCalibrated.n, 4);
    assert.equal(heldoutCalibrated.nTasks, 4);
    assert.equal(heldoutCalibrated.nEff, 4);
    assert.equal(heldoutCalibrated.properScore, 'brier');
    approx(heldoutCalibrated.properScoreValue, 0.19, 0.03);
    approx(heldoutCalibrated.ece, 0.05, 0.03);
    assert.equal(heldoutCalibrated.gateEligible, true);
    assert.equal(heldoutCalibrated.gateReason, 'calibrated');
    const heldoutRaw = h.service.getCalibrationState(stateQuery());
    assert.equal(heldoutRaw.n, 4);
    assert.equal(heldoutRaw.gateEligible, false);
    assert.equal(heldoutRaw.gateReason, 'raw-not-calibrated');
    approx(heldoutRaw.properScoreValue, 0.61, 1e-9);

    // The gated decision uses calibrated output (not raw) and is applied only with an explicit gate use.
    const gated = await judgement(h.service, {
      state: { p: 0.9 }, taskId: 'gate-apply', intendedUse: 'gate', threshold: 0.5, cache: false,
    });
    assert.equal(gated.run.raw.probability, 0.9);
    assert.ok(gated.run.calibrated.probability < 0.5);
    assert.equal(gated.run.gateEligible, true);
    assert.equal(gated.run.applied, true);
    assert.equal(gated.run.applyReason, 'calibrated');
    assert.equal(gated.run.decision, 'no');
    assert.equal(gated.decision, 'no');
    assert.equal(gated.effectiveDecision, 'no');
    assert.equal(gated.run.gateEligible, true);

    const advisory = await judgement(h.service, {
      state: { p: 0.9 }, taskId: 'gate-analysis', intendedUse: 'analysis', threshold: 0.5, cache: false,
    });
    assert.equal(advisory.run.gateEligible, true);
    assert.equal(advisory.run.applied, false);
    assert.equal(advisory.effectiveDecision, null);
    assert.equal(advisory.run.decision, 'no', 'advisory output can be displayed but has no effective gate decision');

    // A frozen policy without any proper-score criterion cannot gate (ECE alone is diagnostic).
    h.service.setDecisionCalibrationPolicy({ ...frozenPolicy, id: 'ece-only', maxProperScore: undefined });
    const eceOnly = await judgement(h.service, {
      state: { p: 0.9 }, taskId: 'gate-ece-only', intendedUse: 'gate', cache: false,
    });
    assert.equal(eceOnly.run.gateEligible, false);
    assert.equal(eceOnly.run.applied, false);
    assert.equal(eceOnly.effectiveDecision, null);
    assert.equal(eceOnly.run.applyReason, 'policy-missing-proper-score');

    // Default/structural policy (R0 thresholds not frozen) never gates, even when calibrated data passes a gate.
    h.service.setDecisionCalibrationPolicy(frozenPolicy);
    h.service.setDecisionCalibrationPolicy(undefined);
    const unfrozen = await judgement(h.service, {
      state: { p: 0.9 }, taskId: 'gate-unfrozen', intendedUse: 'gate', cache: false,
    });
    assert.equal(unfrozen.run.gateEligible, false);
    assert.equal(unfrozen.run.applied, false);
    assert.equal(unfrozen.effectiveDecision, null);
    assert.equal(unfrozen.run.applyReason, 'policy-not-frozen');

    // Bucket separation: another model/generator/rubric/scope has no fitted calibrator or heldout state.
    for (const [label, override] of [
      ['model', { model: 'SemIf' }],
      ['generator', { generator: 'other-generator' }],
      ['rubric', { rubricVersion: 'r-v2' }],
      ['scope', { scope: { type: 'project', id: 'p2' } }],
      ['question', { questionVersion: 'q-v2' }],
    ]) {
      const isolated = await judgement(h.service, {
        state: { p: 0.9 }, taskId: 'isolate-' + label, cache: false, ...override,
      });
      assert.equal(isolated.run.calibrated, null, label + ' bucket must not borrow calibration');
      assert.equal(isolated.run.calibrationId, null);
    }

    // New question/rubric version runs invalidate the old version's derived calibration state.
    h.service.setDecisionCalibrationPolicy(frozenPolicy);
    const oldStates = h.service.listCalibrationStates({
      model: 'Kev-4b', generator: GEN, predicate: 'q_bin', questionVersion: 'q-v1', rubricVersion: 'r-v1',
      scope: { type: 'project', id: 'p1' },
    });
    assert.ok(oldStates.length >= 2);
    for (const state of oldStates) {
      assert.equal(state.invalidated, true, 'old question/rubric version calibration is invalidated');
      assert.equal(state.status, 'invalidated');
      assert.equal(state.gateEligible, false);
      assert.equal(state.gateReason, 'calibration-invalidated');
    }
    const rebuilt = h.service.rebuildCalibrationStates();
    const rebuiltOld = rebuilt.filter((state) => state.model === 'Kev-4b' && state.generator === GEN
      && state.predicate === 'q_bin' && state.questionVersion === 'q-v1' && state.rubricVersion === 'r-v1');
    assert.ok(rebuiltOld.length >= 2);
    assert.equal(rebuiltOld.every((state) => state.invalidated === true && state.gateEligible === false), true);
    const newVersionGate = await judgement(h.service, {
      state: { p: 0.9 }, taskId: 'gate-new-version', questionVersion: 'q-v3', intendedUse: 'gate', cache: false,
    });
    assert.equal(newVersionGate.run.calibrated, null);
    assert.equal(newVersionGate.run.gateEligible, false);
    assert.equal(newVersionGate.run.applied, false);
    assert.equal(newVersionGate.effectiveDecision, null);
  } finally {
    await h.dispose(); h.restore(); cleanupHome(h.home);
  }
});

test('T09/CAP-11 calibration: a single trial never gates even under a permissive frozen policy, and outcome labeling rejects malformed labels/runs', async () => {
  const h = await mountCalibration();
  try {
    h.service.setDecisionCalibrationPolicy({
      id: 'permissive-but-still-single-trial', frozen: true, requiredSplit: 'heldout',
      minSamples: 1, minTasks: 1, minNEff: 1, maxEce: 1, maxProperScore: 1,
    });
    for (const index of [0, 1]) {
      const fit = await judgement(h.service, { state: { p: 0.9 }, taskId: 'single-fit-' + index, cache: false });
      h.service.recordDecisionOutcome({ runId: fit.run.id, observed: 0, split: 'fit', independenceKey: 'single-fit-' + index });
    }
    const held = await judgement(h.service, { state: { p: 0.9 }, taskId: 'single-held', cache: false });
    assert.ok(held.run.calibrated);
    h.service.recordDecisionOutcome({
      runId: held.run.id, observed: 0, split: 'heldout', independenceKey: 'single-held',
    });
    const state = h.service.getCalibrationState(stateQuery({ rawCalibrated: 'calibrated' }));
    assert.ok(state);
    assert.equal(state.n, 1);
    assert.equal(state.nEff, 1);
    assert.equal(state.gateEligible, false);
    assert.equal(state.gateReason, 'insufficient-samples');
    const gated = await judgement(h.service, {
      state: { p: 0.9 }, taskId: 'single-gate', intendedUse: 'gate', cache: false,
    });
    assert.equal(gated.run.gateEligible, false);
    assert.equal(gated.run.applied, false);
    assert.equal(gated.run.applyReason, 'insufficient-samples');
    assert.equal(gated.effectiveDecision, null);

    assert.throws(
      () => h.service.recordDecisionOutcome({ runId: 'decision_missing', observed: 0 }),
      (error) => error.code === 'MEMORY_NOT_FOUND',
    );
    assert.throws(
      () => h.service.recordDecisionOutcome({ runId: held.run.id, observed: 2, split: 'heldout' }),
      (error) => error.code === 'MEMORY_INVALID_INPUT',
    );
    assert.throws(
      () => h.service.recordDecisionOutcome({ runId: held.run.id, observed: 0, split: 'train' }),
      (error) => error.code === 'MEMORY_INVALID_INPUT',
    );
    assert.throws(
      () => h.service.recordDecisionOutcome({ runId: held.run.id, observed: 0, split: 'heldout', independenceWeight: 0 }),
      (error) => error.code === 'MEMORY_INVALID_INPUT',
    );
  } finally {
    await h.dispose(); h.restore(); cleanupHome(h.home);
  }
});
