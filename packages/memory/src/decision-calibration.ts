/** Decision calibration: outcome labels, fit-only calibrators, proper-score calibration_state and gate eligibility. */
import {
  MemoryError,
  type MemoryScope,
} from './contracts.ts';
import {
  canonicalDecisionJson,
  type NormalizedDecisionQuestion,
} from './decision-model.ts';
import type {
  CalibrationState,
  CalibrationStateFilter,
  DecisionCalibrationPolicy,
  DecisionCalibrationStatus,
  DecisionObservedValue,
  DecisionOutcomeInput,
  DecisionPrediction,
  DecisionProperScoreName,
  DecisionQuestionType,
  DecisionRawCalibrated,
  DecisionRun,
  DecisionScoreScale,
  DecisionSplit,
} from './decision-contracts.ts';
import type { DecisionServiceHost } from './decision-service.ts';
import { hashText } from './safety.ts';
import {
  DecisionStore,
  calibrationStateRowToRecord,
  calibrationStateToRow,
  decisionRunRowToRecord,
  type DecisionRunRow,
} from './decision-store.ts';
import {
  applyDecisionCalibrator,
  evaluateDecisionScores,
  fitDecisionCalibrator,
  type CalibratorSample,
  type DecisionCalibrator,
  type DecisionScoringSample,
} from './decision-scoring.ts';

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value.length === 0) return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}
function isSplit(value: unknown): value is DecisionSplit {
  return value === 'fit' || value === 'calibration' || value === 'heldout';
}

export interface DecisionCalibrationBucket {
  readonly model: string;
  readonly generator: string;
  readonly predicate: string;
  readonly type: DecisionQuestionType;
  readonly questionVersion: string;
  readonly rubricVersion: string;
  readonly scope: MemoryScope;
}

function bucketOfRow(row: DecisionRunRow): DecisionCalibrationBucket {
  return {
    model: row.model, generator: row.generator, predicate: row.question_key, type: row.question_type as DecisionQuestionType,
    questionVersion: row.question_version, rubricVersion: row.rubric_version,
    scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
  };
}
function bucketOfRecord(record: DecisionRun): DecisionCalibrationBucket {
  return {
    model: record.model, generator: record.generator, predicate: record.questionKey, type: record.type,
    questionVersion: record.questionVersion, rubricVersion: record.rubricVersion, scope: record.scope,
  };
}
function bucketKey(bucket: DecisionCalibrationBucket): string {
  return canonicalDecisionJson([
    bucket.model, bucket.generator, bucket.predicate, bucket.type, bucket.questionVersion, bucket.rubricVersion,
    bucket.scope.type, bucket.scope.id,
  ]);
}
function versionKey(bucket: Pick<DecisionCalibrationBucket, 'questionVersion' | 'rubricVersion'>): string {
  return canonicalDecisionJson([bucket.questionVersion, bucket.rubricVersion]);
}
function groupKey(bucket: DecisionCalibrationBucket): string {
  return canonicalDecisionJson([bucket.model, bucket.generator, bucket.predicate, bucket.type, bucket.scope.type, bucket.scope.id]);
}
function calibrationStateId(bucket: DecisionCalibrationBucket, split: DecisionSplit, rawCalibrated: DecisionRawCalibrated): string {
  return 'cal_' + hashText(canonicalDecisionJson([
    bucket.model, bucket.generator, bucket.predicate, bucket.type, bucket.questionVersion, bucket.rubricVersion,
    bucket.scope.type, bucket.scope.id, split, rawCalibrated,
  ])).slice(0, 32);
}

function normalizeObserved(
  record: DecisionRun,
  raw: boolean | number | string,
): DecisionObservedValue {
  if (record.type === 'noul') {
    if (raw === true || raw === 1 || raw === '1') return 1;
    if (raw === false || raw === 0 || raw === '0') return 0;
    throw new MemoryError('MEMORY_INVALID_INPUT', 'noul observed outcome must be boolean or 0/1');
  }
  if (record.type === 'choice') {
    if (typeof raw !== 'string' || !nonEmpty(raw)) throw new MemoryError('MEMORY_INVALID_INPUT', 'choice observed outcome must be a closed label');
    const label = raw.trim();
    if (record.criteria.length > 0 && !record.criteria.includes(label)) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'choice observed outcome is outside the closed label space');
    }
    return label;
  }
  if (!finite(raw) && typeof raw !== 'string') throw new MemoryError('MEMORY_INVALID_INPUT', 'score observed outcome must be numeric');
  const value = typeof raw === 'string' ? Number(raw) : raw;
  if (!finite(value)) throw new MemoryError('MEMORY_INVALID_INPUT', 'score observed outcome must be numeric');
  if (record.scale === 'ordinal') {
    if (!Number.isInteger(value) || value < 0 || value >= record.criteria.length) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'ordinal observed outcome must be an integer level index');
    }
  }
  return value;
}

export function recordDecisionOutcome(host: DecisionServiceHost, input: DecisionOutcomeInput): DecisionRun {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'decision outcome input is required');
  }
  const runId = nonEmpty(input.runId) ? input.runId.trim() : nonEmpty(input.decisionRunId) ? input.decisionRunId.trim() : '';
  if (runId.length === 0) throw new MemoryError('MEMORY_INVALID_INPUT', 'decision outcome requires runId');
  const store = new DecisionStore(host.requireLedger());
  const row = store.getDecisionRunRow(runId);
  if (row === undefined) throw new MemoryError('MEMORY_NOT_FOUND', 'decision run not found');
  const record = decisionRunRowToRecord(row);
  if (record.raw === null) throw new MemoryError('MEMORY_INVALID_INPUT', 'only a decision run with a model prediction can receive a calibration label');
  const observed = normalizeObserved(record, input.observed);
  const split: DecisionSplit = input.split === undefined ? 'fit' : input.split;
  if (!isSplit(split)) throw new MemoryError('MEMORY_INVALID_INPUT', 'decision calibration split must be fit, calibration or heldout');
  const clusterKey = nonEmpty(input.clusterKey) ? input.clusterKey.trim().slice(0, 200) : null;
  const independenceKey = nonEmpty(input.independenceKey) ? input.independenceKey.trim().slice(0, 200) : null;
  const weight = input.independenceWeight === undefined ? 1 : input.independenceWeight;
  if (!finite(weight) || weight <= 0 || weight > 1) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'independenceWeight must be in (0, 1]');
  }
  let observedAt = host.clock().toISOString();
  if (input.observedAt !== undefined) {
    const parsed = input.observedAt instanceof Date ? input.observedAt : new Date(input.observedAt);
    if (Number.isNaN(parsed.getTime())) throw new MemoryError('MEMORY_INVALID_INPUT', 'observedAt is invalid');
    observedAt = parsed.toISOString();
  }
  const updatedAt = host.clock().toISOString();
  store.transaction(() => {
    store.updateDecisionOutcome(record.id, {
      observedLabelJson: JSON.stringify(observed), observedAt, split, clusterKey, independenceKey,
      independenceWeight: weight, interventionContaminated: input.interventionContaminated === true, updatedAt,
    });
  });
  rebuildCalibrationStates(host);
  return decisionRunRowToRecord(store.getDecisionRunRow(record.id)!);
}

/** Fit a deterministic calibrator from fit-split labels only, then apply it to one raw prediction. */
export function calibrateDecisionForRun(
  host: DecisionServiceHost,
  bucket: DecisionCalibrationBucket,
  raw: DecisionPrediction | null,
): { readonly prediction: DecisionPrediction; readonly calibrationId: string } | null {
  if (raw === null || raw.abstain || raw.unknown) return null;
  const store = new DecisionStore(host.requireLedger());
  const samples: CalibratorSample[] = [];
  for (const row of store.listDecisionRunRows({})) {
    if (row.split !== 'fit' || row.intervention_contaminated === 1 || row.raw_json === null || row.observed_label_json === null) continue;
    if (row.model !== bucket.model || row.generator !== bucket.generator || row.question_key !== bucket.predicate
      || row.question_type !== bucket.type || row.question_version !== bucket.questionVersion
      || row.rubric_version !== bucket.rubricVersion || row.scope_type !== bucket.scope.type || row.scope_id !== bucket.scope.id) continue;
    const prediction = parseJson<DecisionPrediction | null>(row.raw_json, null);
    const observed = parseJson<DecisionObservedValue | null>(row.observed_label_json, null);
    if (prediction === null || observed === null) continue;
    samples.push({
      prediction, observed, type: bucket.type,
      criteria: parseJson<readonly string[]>(row.criteria_json, []),
      scale: row.scale as DecisionScoreScale,
    });
  }
  const calibrator = fitDecisionCalibrator(samples);
  if (calibrator === null) return null;
  return {
    prediction: applyDecisionCalibrator(calibrator, raw),
    calibrationId: calibrationStateId(bucket, 'fit', 'calibrated'),
  };
}

export interface GateEvaluation {
  readonly eligible: boolean;
  readonly reason: string;
}

/** Pure gate evaluation: uncalibrated/raw, insufficient, unfrozen, missing proper criterion or invalidated never gate. */
export function evaluateCalibrationGate(policy: DecisionCalibrationPolicy, state: CalibrationState | undefined): GateEvaluation {
  if (policy.frozen !== true) return { eligible: false, reason: 'policy-not-frozen' };
  if (state === undefined) return { eligible: false, reason: 'uncalibrated' };
  if (state.invalidated) return { eligible: false, reason: 'calibration-invalidated' };
  if (state.rawCalibrated !== 'calibrated') return { eligible: false, reason: 'raw-not-calibrated' };
  if (state.split !== policy.requiredSplit) return { eligible: false, reason: 'split-not-used-for-gate' };
  if (state.status === 'invalidated') return { eligible: false, reason: 'calibration-invalidated' };
  if (state.n < 2) return { eligible: false, reason: 'insufficient-samples' };
  if (state.n < policy.minSamples || state.nTasks < policy.minTasks || state.nEff < policy.minNEff) {
    return { eligible: false, reason: 'insufficient-samples' };
  }
  if (state.status !== 'calibrated' || state.n === 0) return { eligible: false, reason: 'uncalibrated' };
  if (policy.maxProperScore === undefined && policy.minBrierSkillScore === undefined) {
    return { eligible: false, reason: 'policy-missing-proper-score' };
  }
  if (state.properScore === null || state.properScoreValue === null || !finite(state.properScoreValue)) {
    return { eligible: false, reason: 'missing-proper-score' };
  }
  if (policy.maxProperScore !== undefined && state.properScoreValue > policy.maxProperScore) {
    return { eligible: false, reason: 'proper-score-above-threshold' };
  }
  if (policy.minBrierSkillScore !== undefined
    && (state.brierSkillScore === null || state.brierSkillScore < policy.minBrierSkillScore)) {
    return { eligible: false, reason: 'brier-skill-below-threshold' };
  }
  if (finite(policy.maxEce) && state.ece !== null && state.ece > policy.maxEce) {
    return { eligible: false, reason: 'ece-above-threshold' };
  }
  return { eligible: true, reason: 'calibrated' };
}

function rowTaskId(row: DecisionRunRow): string {
  return row.task_id ?? row.cluster_key ?? row.id;
}

function rowClusterKey(row: DecisionRunRow): string {
  return row.cluster_key ?? row.task_id ?? row.id;
}

interface BuiltScores {
  readonly metrics: ReturnType<typeof evaluateDecisionScores>;
  readonly n: number;
  readonly nTasks: number;
  readonly nEff: number;
  readonly independentTrials: number;
  readonly abstainCount: number;
  readonly windowStartedAt: string | null;
  readonly windowEndedAt: string | null;
}

function buildScores(
  rows: readonly DecisionRunRow[],
  bucket: DecisionCalibrationBucket,
  split: DecisionSplit,
  column: 'raw' | 'calibrated',
): BuiltScores {
  const trials = new Map<string, { sample: DecisionScoringSample; weight: number }>();
  let abstainCount = 0;
  let firstAt: string | null = null;
  let lastAt: string | null = null;
  for (const row of rows) {
    if (row.split !== split || row.intervention_contaminated === 1 || row.observed_label_json === null) continue;
    const record = decisionRunRowToRecord(row);
    const observed = parseJson<DecisionObservedValue | null>(row.observed_label_json, null);
    if (observed === null) continue;
    const prediction = column === 'raw' ? record.raw : record.calibrated;
    if (column === 'raw' && record.raw !== null && (record.raw.abstain || record.raw.unknown)) abstainCount += 1;
    if (prediction === null || prediction.abstain || prediction.unknown) continue;
    const trialKey = rowTaskId(row) + '|' + (row.independence_key ?? row.id);
    if (trials.has(trialKey)) continue;
    const taskId = rowTaskId(row);
    trials.set(trialKey, {
      sample: {
        runId: row.id, taskId, clusterKey: rowClusterKey(row),
        independenceKey: row.independence_key ?? row.id,
        independenceWeight: row.independence_weight ?? 1,
        prediction, observed, criteria: record.criteria, scale: record.scale, type: record.type,
      },
      weight: row.independence_weight ?? 1,
    });
    if (firstAt === null || row.created_at < firstAt) firstAt = row.created_at;
    if (lastAt === null || row.created_at > lastAt) lastAt = row.created_at;
  }
  const entries = [...trials.values()];
  const samples = entries.map((entry) => entry.sample);
  const weights = entries.map((entry) => entry.weight);
  const weightSum = weights.reduce((sum, value) => sum + value, 0);
  const weightSquares = weights.reduce((sum, value) => sum + value * value, 0);
  const nEff = weightSquares > 0 ? (weightSum * weightSum) / weightSquares : 0;
  const distinctTasks = new Set(entries.map((entry) => entry.sample.taskId ?? entry.sample.runId));
  const metrics = evaluateDecisionScores(bucket.type, samples);
  return {
    metrics, n: samples.length, nTasks: distinctTasks.size, nEff, independentTrials: entries.length,
    abstainCount, windowStartedAt: firstAt, windowEndedAt: lastAt,
  };
}

function computeEstimator(fitSamples: readonly CalibratorSample[]): { estimator: string | null; calibrator: DecisionCalibrator | null } {
  const calibrator = fitDecisionCalibrator(fitSamples);
  return { estimator: calibrator?.estimator ?? null, calibrator };
}

/** Rebuild the derived calibration_state cache from authoritative decision_runs (no raw state stored). */
export function rebuildCalibrationStates(host: DecisionServiceHost): readonly CalibrationState[] {
  const store = new DecisionStore(host.requireLedger());
  const rows = store.listDecisionRunRows({});
  const now = host.clock().toISOString();
  const policy = host.getDecisionCalibrationPolicy();
  const existing = new Map(store.listCalibrationStateRows({}).map((row) => [row.id, row]));
  const latestVersion = new Map<string, { rowid: number; version: string }>();
  for (const row of rows) {
    const record = decisionRunRowToRecord(row);
    const bucket = bucketOfRecord(record);
    const group = groupKey(bucket);
    const current = latestVersion.get(group);
    const rowid = row.rowid ?? 0;
    if (current === undefined || rowid > current.rowid) latestVersion.set(group, { rowid, version: versionKey(bucket) });
  }
  const buckets = new Map<string, { bucket: DecisionCalibrationBucket; rows: DecisionRunRow[] }>();
  for (const row of rows) {
    if (row.observed_label_json === null || row.raw_json === null) continue;
    const record = decisionRunRowToRecord(row);
    const bucket = bucketOfRecord(record);
    const key = bucketKey(bucket);
    const entry = buckets.get(key);
    if (entry === undefined) buckets.set(key, { bucket, rows: [row] });
    else entry.rows.push(row);
  }
  const states: CalibrationState[] = [];
  for (const { bucket, rows: bucketRows } of buckets.values()) {
    const fitSamples: CalibratorSample[] = [];
    const fitRows = bucketRows.filter((row) => row.split === 'fit' && row.intervention_contaminated === 0 && row.raw_json !== null && row.observed_label_json !== null);
    // Deduplicate fit trials to avoid pseudo-replication in the calibrator fit.
    const seenFit = new Set<string>();
    for (const row of fitRows) {
      const trialKey = rowTaskId(row) + '|' + (row.independence_key ?? row.id);
      if (seenFit.has(trialKey)) continue;
      seenFit.add(trialKey);
      const prediction = parseJson<DecisionPrediction | null>(row.raw_json, null);
      const observed = parseJson<DecisionObservedValue | null>(row.observed_label_json, null);
      if (prediction === null || observed === null) continue;
      fitSamples.push({
        prediction, observed, type: bucket.type,
        criteria: parseJson<readonly string[]>(row.criteria_json, []),
        scale: row.scale as DecisionScoreScale,
      });
    }
    const { estimator, calibrator } = computeEstimator(fitSamples);
    const splits = new Set<DecisionSplit>();
    for (const row of bucketRows) if (isSplit(row.split)) splits.add(row.split);
    const group = groupKey(bucket);
    const latest = latestVersion.get(group);
    const invalidated = latest !== undefined && latest.version !== versionKey(bucket);
    for (const split of splits) {
      const splitRows = bucketRows.filter((row) => row.split === split);
      const contaminatedExcluded = splitRows.filter((row) => row.intervention_contaminated === 1).length;
      const provider = splitRows.find((row) => row.provider !== null)?.provider ?? null;
      const rawScores = buildScores(bucketRows, bucket, split, 'raw');
      const calibratedScores = buildScores(bucketRows, bucket, split, 'calibrated');
      for (const column of ['raw', 'calibrated'] as const) {
        const scores = column === 'raw' ? rawScores : calibratedScores;
        const id = calibrationStateId(bucket, split, column);
        let status: DecisionCalibrationStatus;
        if (invalidated) status = 'invalidated';
        else if (column === 'raw') status = scores.n === 0 ? 'insufficient' : 'ready';
        else status = calibrator !== null && scores.n > 0 ? 'calibrated' : 'uncalibrated';
        const base: CalibrationState = {
          id, model: bucket.model, provider, generator: bucket.generator, predicate: bucket.predicate,
          type: bucket.type, scope: bucket.scope, questionVersion: bucket.questionVersion, rubricVersion: bucket.rubricVersion,
          split, rawCalibrated: column, status,
          n: scores.n, nTasks: scores.nTasks, nEff: scores.nEff, independentTrials: scores.independentTrials,
          abstainCount: scores.abstainCount,
          estimator: column === 'calibrated' ? estimator : null,
          properScore: scores.metrics.properScore, properScoreValue: scores.metrics.properScoreValue,
          baseRate: scores.metrics.baseRate, brier: scores.metrics.brier, brierSkillScore: scores.metrics.brierSkillScore,
          logLoss: scores.metrics.logLoss, multiclassBrier: scores.metrics.multiclassBrier, mae: scores.metrics.mae,
          rmse: scores.metrics.rmse, crps: scores.metrics.crps, ordinalBrier: scores.metrics.ordinalBrier,
          intervalCoverage: scores.metrics.intervalCoverage, ece: scores.metrics.ece,
          reliabilityBins: scores.metrics.reliabilityBins, ci: scores.metrics.ci,
          contaminatedExcluded, invalidated, invalidationReason: invalidated ? 'question-or-rubric-version-changed' : null,
          windowStartedAt: scores.windowStartedAt, windowEndedAt: scores.windowEndedAt,
          gateEligible: false, gateReason: 'uncalibrated',
          createdAt: existing.get(id)?.created_at ?? now, updatedAt: now,
        };
        const gate = invalidated
          ? { eligible: false, reason: 'calibration-invalidated' }
          : evaluateCalibrationGate(policy, base);
        const state: CalibrationState = { ...base, gateEligible: gate.eligible, gateReason: gate.reason };
        states.push(state);
      }
    }
  }
  store.transaction(() => {
    store.deleteCalibrationStates();
    for (const state of states) store.insertCalibrationState(calibrationStateToRow(state));
  });
  return states;
}

export function listCalibrationStates(host: DecisionServiceHost, filter: CalibrationStateFilter = {}): readonly CalibrationState[] {
  const store = new DecisionStore(host.requireLedger());
  return store.listCalibrationStateRows(filter).map(calibrationStateRowToRecord);
}

export function getCalibrationState(host: DecisionServiceHost, filter: CalibrationStateFilter): CalibrationState | undefined {
  if (filter === null || typeof filter !== 'object') throw new MemoryError('MEMORY_INVALID_INPUT', 'calibration state filter is required');
  const store = new DecisionStore(host.requireLedger());
  const rows = store.listCalibrationStateRows(filter).map(calibrationStateRowToRecord);
  if (rows.length === 0) return undefined;
  if (filter.split !== undefined && filter.rawCalibrated !== undefined) return rows[0];
  if (filter.split !== undefined) return rows.find((state) => state.rawCalibrated === 'calibrated') ?? rows[0];
  if (filter.rawCalibrated !== undefined) {
    const required = host.getDecisionCalibrationPolicy().requiredSplit;
    return rows.find((state) => state.split === required) ?? rows[0];
  }
  const required = host.getDecisionCalibrationPolicy().requiredSplit;
  return rows.find((state) => state.split === required && state.rawCalibrated === 'calibrated')
    ?? rows.find((state) => state.split === required)
    ?? rows.find((state) => state.rawCalibrated === 'calibrated')
    ?? rows[0];
}
