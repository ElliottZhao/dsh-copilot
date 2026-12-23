/** SQLite persistence for decision_runs and derived calibration_state. Public behavior is exposed only through MemoryService. */
import type { MemoryLedger } from './ledger.ts';
import type { MemoryScope } from './contracts.ts';
import type {
  CalibrationState,
  CalibrationStateFilter,
  DecisionCalibrationStatus,
  DecisionClosedValue,
  DecisionFallbackAnswer,
  DecisionObservedValue,
  DecisionPrediction,
  DecisionProperScoreName,
  DecisionQuestionType,
  DecisionRawCalibrated,
  DecisionReliabilityBin,
  DecisionClusterCI,
  DecisionRun,
  DecisionRunFilter,
  DecisionRunOutcome,
  DecisionScoreScale,
  DecisionSplit,
  DecisionTokenUsage,
  DecisionUse,
} from './decision-contracts.ts';
import { getEvaluationDatabase } from './evaluation-db-access.ts';

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value.length === 0) return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}
function toJson(value: unknown): string { return JSON.stringify(value ?? null); }
function nullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function nullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}
function integer(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
}
function emptyUsage(value: unknown): DecisionTokenUsage {
  const record = value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return {
    inputTokens: nullableNumber(record.inputTokens),
    outputTokens: nullableNumber(record.outputTokens),
    totalTokens: nullableNumber(record.totalTokens),
  };
}

export interface DecisionRunRow {
  readonly rowid?: number;
  readonly id: string;
  readonly question_key: string;
  readonly question_type: string;
  readonly model: string;
  readonly provider: string | null;
  readonly generator: string;
  readonly question_version: string;
  readonly rubric_version: string;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly task_id: string | null;
  readonly session_id: string | null;
  readonly turn: number | null;
  readonly recall_event_id: string | null;
  readonly trace_id: string | null;
  readonly state_hash: string;
  readonly input_hash: string;
  readonly criteria_json: string;
  readonly scale: string;
  readonly raw_json: string | null;
  readonly calibrated_json: string | null;
  readonly probability: number | null;
  readonly choice: string | null;
  readonly score: number | null;
  readonly threshold: number | null;
  readonly abstain: number;
  readonly decision_json: string | null;
  readonly calibration_id: string | null;
  readonly fallback_used: number;
  readonly fallback_json: string | null;
  readonly intended_use: string;
  readonly gate_eligible: number;
  readonly applied: number;
  readonly apply_reason: string;
  readonly latency_ms: number | null;
  readonly input_tokens: number | null;
  readonly output_tokens: number | null;
  readonly total_tokens: number | null;
  readonly usage_json: string;
  readonly outcome: string;
  readonly error_code: string | null;
  readonly observed_label_json: string | null;
  readonly observed_at: string | null;
  readonly split: string | null;
  readonly cluster_key: string | null;
  readonly independence_key: string | null;
  readonly independence_weight: number | null;
  readonly intervention_contaminated: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface CalibrationStateRow {
  readonly id: string;
  readonly model: string;
  readonly provider: string | null;
  readonly generator: string;
  readonly predicate: string;
  readonly question_type: string;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly question_version: string;
  readonly rubric_version: string;
  readonly split: string;
  readonly raw_calibrated: string;
  readonly status: string;
  readonly n: number;
  readonly n_tasks: number;
  readonly n_eff: number;
  readonly independent_trials: number;
  readonly abstain_count: number;
  readonly estimator: string | null;
  readonly proper_score: string | null;
  readonly proper_score_value: number | null;
  readonly base_rate: number | null;
  readonly brier: number | null;
  readonly brier_skill_score: number | null;
  readonly log_loss: number | null;
  readonly multiclass_brier: number | null;
  readonly mae: number | null;
  readonly rmse: number | null;
  readonly crps: number | null;
  readonly ordinal_brier: number | null;
  readonly interval_coverage: number | null;
  readonly ece: number | null;
  readonly reliability_bins_json: string;
  readonly cluster_ci_json: string | null;
  readonly contaminated_excluded: number;
  readonly invalidated: number;
  readonly invalidation_reason: string | null;
  readonly window_started_at: string | null;
  readonly window_ended_at: string | null;
  readonly gate_eligible: number;
  readonly gate_reason: string;
  readonly created_at: string;
  readonly updated_at: string;
}

const DECISION_COLUMNS = [
  'id', 'question_key', 'question_type', 'model', 'provider', 'generator', 'question_version', 'rubric_version',
  'scope_type', 'scope_id', 'task_id', 'session_id', 'turn', 'recall_event_id', 'trace_id', 'state_hash', 'input_hash',
  'criteria_json', 'scale', 'raw_json', 'calibrated_json', 'probability', 'choice', 'score', 'threshold', 'abstain',
  'decision_json', 'calibration_id', 'fallback_used', 'fallback_json', 'intended_use', 'gate_eligible', 'applied',
  'apply_reason', 'latency_ms', 'input_tokens', 'output_tokens', 'total_tokens', 'usage_json', 'outcome', 'error_code',
  'observed_label_json', 'observed_at', 'split', 'cluster_key', 'independence_key', 'independence_weight',
  'intervention_contaminated', 'created_at', 'updated_at',
] as const;

const CALIBRATION_COLUMNS = [
  'id', 'model', 'provider', 'generator', 'predicate', 'question_type', 'scope_type', 'scope_id', 'question_version',
  'rubric_version', 'split', 'raw_calibrated', 'status', 'n', 'n_tasks', 'n_eff', 'independent_trials', 'abstain_count',
  'estimator', 'proper_score', 'proper_score_value', 'base_rate', 'brier', 'brier_skill_score', 'log_loss',
  'multiclass_brier', 'mae', 'rmse', 'crps', 'ordinal_brier', 'interval_coverage', 'ece', 'reliability_bins_json',
  'cluster_ci_json', 'contaminated_excluded', 'invalidated', 'invalidation_reason', 'window_started_at', 'window_ended_at',
  'gate_eligible', 'gate_reason', 'created_at', 'updated_at',
] as const;

export class DecisionStore {
  private readonly ledger: MemoryLedger;
  constructor(ledger: MemoryLedger) { this.ledger = ledger; }
  private get db() { return getEvaluationDatabase(this.ledger); }
  transaction<T>(fn: () => T): T { return this.ledger.transaction(fn); }

  insertDecisionRun(row: DecisionRunRow): void {
    const placeholders = DECISION_COLUMNS.map(() => '?').join(', ');
    this.db.prepare(`INSERT INTO decision_runs(${DECISION_COLUMNS.join(', ')}) VALUES (${placeholders})`).run(
      ...DECISION_COLUMNS.map((column) => row[column] as unknown),
    );
  }

  getDecisionRunRow(id: string): DecisionRunRow | undefined {
    return this.db.prepare('SELECT rowid AS rowid, * FROM decision_runs WHERE id = ?').get(id) as DecisionRunRow | undefined;
  }

  listDecisionRunRows(filter: DecisionRunFilter = {}): DecisionRunRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.taskId !== undefined) { where.push('task_id = ?'); params.push(filter.taskId); }
    if (filter.sessionId !== undefined) { where.push('session_id = ?'); params.push(filter.sessionId); }
    if (filter.questionKey !== undefined) { where.push('question_key = ?'); params.push(filter.questionKey); }
    if (filter.type !== undefined) { where.push('question_type = ?'); params.push(filter.type); }
    if (filter.model !== undefined) { where.push('model = ?'); params.push(filter.model); }
    if (filter.outcome !== undefined) { where.push('outcome = ?'); params.push(filter.outcome); }
    const sql = 'SELECT rowid AS rowid, * FROM decision_runs' + (where.length > 0 ? ' WHERE ' + where.join(' AND ') : '')
      + ' ORDER BY rowid ASC' + (filter.limit === undefined ? '' : ' LIMIT ' + Math.max(1, Math.trunc(filter.limit)));
    return this.db.prepare(sql).all(...params) as unknown as DecisionRunRow[];
  }

  findCachedDecisionRunRow(inputHash: string, maxEntries: number): DecisionRunRow | undefined {
    if (!Number.isFinite(maxEntries) || maxEntries <= 0) return undefined;
    const recent = this.db.prepare(
      "SELECT input_hash, MAX(rowid) AS max_rowid FROM decision_runs WHERE outcome = 'success' AND raw_json IS NOT NULL GROUP BY input_hash ORDER BY max_rowid DESC LIMIT ?",
    ).all(Math.trunc(maxEntries)) as unknown as { input_hash?: unknown }[];
    if (!recent.some((row) => row.input_hash === inputHash)) return undefined;
    return this.db.prepare(
      "SELECT rowid AS rowid, * FROM decision_runs WHERE input_hash = ? AND outcome = 'success' AND raw_json IS NOT NULL ORDER BY rowid DESC LIMIT 1",
    ).get(inputHash) as DecisionRunRow | undefined;
  }

  countTaskDecisionCalls(taskId: string): number {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS n FROM decision_runs WHERE task_id = ? AND outcome IN ('success','failure','timeout','degraded')",
    ).get(taskId) as { n?: unknown } | undefined;
    return integer(row?.n, 0);
  }

  sumTaskDecisionTokens(taskId: string): number {
    const row = this.db.prepare(
      'SELECT COALESCE(SUM(total_tokens), 0) AS n FROM decision_runs WHERE task_id = ?',
    ).get(taskId) as { n?: unknown } | undefined;
    return integer(row?.n, 0);
  }

  updateDecisionOutcome(id: string, input: {
    readonly observedLabelJson: string;
    readonly observedAt: string;
    readonly split: DecisionSplit;
    readonly clusterKey: string | null;
    readonly independenceKey: string | null;
    readonly independenceWeight: number;
    readonly interventionContaminated: boolean;
    readonly updatedAt: string;
  }): void {
    this.db.prepare(`UPDATE decision_runs SET
      observed_label_json = ?, observed_at = ?, split = ?, cluster_key = ?, independence_key = ?,
      independence_weight = ?, intervention_contaminated = ?, updated_at = ?
      WHERE id = ?`).run(
      input.observedLabelJson, input.observedAt, input.split, input.clusterKey, input.independenceKey,
      input.independenceWeight, input.interventionContaminated ? 1 : 0, input.updatedAt, id,
    );
  }

  deleteCalibrationStates(): void {
    this.db.prepare('DELETE FROM calibration_state').run();
  }

  insertCalibrationState(row: CalibrationStateRow): void {
    const placeholders = CALIBRATION_COLUMNS.map(() => '?').join(', ');
    this.db.prepare(`INSERT OR REPLACE INTO calibration_state(${CALIBRATION_COLUMNS.join(', ')}) VALUES (${placeholders})`).run(
      ...CALIBRATION_COLUMNS.map((column) => row[column] as unknown),
    );
  }

  listCalibrationStateRows(filter: CalibrationStateFilter = {}): CalibrationStateRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.model !== undefined) { where.push('model = ?'); params.push(filter.model); }
    if (filter.generator !== undefined) { where.push('generator = ?'); params.push(filter.generator); }
    if (filter.predicate !== undefined) { where.push('predicate = ?'); params.push(filter.predicate); }
    if (filter.type !== undefined) { where.push('question_type = ?'); params.push(filter.type); }
    if (filter.questionVersion !== undefined) { where.push('question_version = ?'); params.push(filter.questionVersion); }
    if (filter.rubricVersion !== undefined) { where.push('rubric_version = ?'); params.push(filter.rubricVersion); }
    if (filter.scope !== undefined) {
      const scope = typeof filter.scope === 'string'
        ? { type: filter.scope, id: filter.scope === 'user' ? 'owner' : '' }
        : { type: filter.scope.type, id: filter.scope.id };
      where.push('scope_type = ? AND scope_id = ?');
      params.push(scope.type, scope.id);
    }
    if (filter.split !== undefined) { where.push('split = ?'); params.push(filter.split); }
    if (filter.rawCalibrated !== undefined) { where.push('raw_calibrated = ?'); params.push(filter.rawCalibrated); }
    const sql = 'SELECT * FROM calibration_state' + (where.length > 0 ? ' WHERE ' + where.join(' AND ') : '')
      + ' ORDER BY rowid ASC' + (filter.limit === undefined ? '' : ' LIMIT ' + Math.max(1, Math.trunc(filter.limit)));
    return this.db.prepare(sql).all(...params) as unknown as CalibrationStateRow[];
  }
}

export function decisionRunToRow(record: DecisionRun): DecisionRunRow {
  return {
    id: record.id, question_key: record.questionKey, question_type: record.type, model: record.model,
    provider: record.provider, generator: record.generator, question_version: record.questionVersion,
    rubric_version: record.rubricVersion, scope_type: record.scope.type, scope_id: record.scope.id,
    task_id: record.taskId, session_id: record.sessionId, turn: record.turn, recall_event_id: record.recallEventId,
    trace_id: record.traceId, state_hash: record.stateHash, input_hash: record.inputHash,
    criteria_json: toJson(record.criteria), scale: record.scale,
    raw_json: record.raw === null ? null : toJson(record.raw),
    calibrated_json: record.calibrated === null ? null : toJson(record.calibrated),
    probability: record.probability, choice: record.choice, score: record.score, threshold: record.threshold,
    abstain: record.abstain ? 1 : 0, decision_json: record.decision === null ? null : toJson(record.decision),
    calibration_id: record.calibrationId, fallback_used: record.fallbackUsed ? 1 : 0,
    fallback_json: record.fallback === null ? null : toJson(record.fallback), intended_use: record.intendedUse,
    gate_eligible: record.gateEligible ? 1 : 0, applied: record.applied ? 1 : 0, apply_reason: record.applyReason,
    latency_ms: record.latencyMs, input_tokens: record.inputTokens, output_tokens: record.outputTokens,
    total_tokens: record.totalTokens, usage_json: toJson(record.usage), outcome: record.outcome,
    error_code: record.errorCode, observed_label_json: record.observed === null ? null : toJson(record.observed),
    observed_at: record.observedAt, split: record.split, cluster_key: record.clusterKey,
    independence_key: record.independenceKey, independence_weight: record.independenceWeight,
    intervention_contaminated: record.interventionContaminated ? 1 : 0, created_at: record.createdAt,
    updated_at: record.updatedAt,
  };
}

export function decisionRunRowToRecord(row: DecisionRunRow): DecisionRun {
  return {
    id: row.id, questionKey: row.question_key, type: row.question_type as DecisionQuestionType, model: row.model,
    provider: row.provider, generator: row.generator, questionVersion: row.question_version,
    rubricVersion: row.rubric_version, scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
    taskId: row.task_id, sessionId: row.session_id, turn: row.turn, recallEventId: row.recall_event_id,
    traceId: row.trace_id, stateHash: row.state_hash, inputHash: row.input_hash,
    criteria: parseJson<readonly string[]>(row.criteria_json, []), scale: row.scale as DecisionScoreScale,
    raw: parseJson<DecisionPrediction | null>(row.raw_json, null),
    calibrated: parseJson<DecisionPrediction | null>(row.calibrated_json, null),
    probability: nullableNumber(row.probability), choice: row.choice, score: nullableNumber(row.score),
    threshold: nullableNumber(row.threshold), abstain: row.abstain === 1,
    decision: parseJson<DecisionClosedValue | null>(row.decision_json, null),
    calibrationId: row.calibration_id, fallbackUsed: row.fallback_used === 1,
    fallback: parseJson<DecisionFallbackAnswer | null>(row.fallback_json, null),
    intendedUse: row.intended_use as DecisionUse, gateEligible: row.gate_eligible === 1, applied: row.applied === 1,
    applyReason: row.apply_reason, latencyMs: row.latency_ms, inputTokens: row.input_tokens,
    outputTokens: row.output_tokens, totalTokens: row.total_tokens, usage: emptyUsage(parseJson<unknown>(row.usage_json, {})),
    outcome: row.outcome as DecisionRunOutcome, errorCode: row.error_code,
    cached: row.outcome === 'cache_hit',
    observed: parseJson<DecisionObservedValue | null>(row.observed_label_json, null),
    observedAt: row.observed_at, split: row.split as DecisionSplit | null, clusterKey: row.cluster_key,
    independenceKey: row.independence_key, independenceWeight: row.independence_weight ?? 1,
    interventionContaminated: row.intervention_contaminated === 1, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

export function calibrationStateToRow(record: CalibrationState): CalibrationStateRow {
  return {
    id: record.id, model: record.model, provider: record.provider, generator: record.generator,
    predicate: record.predicate, question_type: record.type, scope_type: record.scope.type, scope_id: record.scope.id,
    question_version: record.questionVersion, rubric_version: record.rubricVersion, split: record.split,
    raw_calibrated: record.rawCalibrated, status: record.status, n: record.n, n_tasks: record.nTasks,
    n_eff: record.nEff, independent_trials: record.independentTrials, abstain_count: record.abstainCount,
    estimator: record.estimator, proper_score: record.properScore, proper_score_value: record.properScoreValue,
    base_rate: record.baseRate, brier: record.brier, brier_skill_score: record.brierSkillScore,
    log_loss: record.logLoss, multiclass_brier: record.multiclassBrier, mae: record.mae, rmse: record.rmse,
    crps: record.crps, ordinal_brier: record.ordinalBrier, interval_coverage: record.intervalCoverage, ece: record.ece,
    reliability_bins_json: toJson(record.reliabilityBins),
    cluster_ci_json: record.ci === null ? null : toJson(record.ci), contaminated_excluded: record.contaminatedExcluded,
    invalidated: record.invalidated ? 1 : 0, invalidation_reason: record.invalidationReason,
    window_started_at: record.windowStartedAt, window_ended_at: record.windowEndedAt,
    gate_eligible: record.gateEligible ? 1 : 0, gate_reason: record.gateReason,
    created_at: record.createdAt, updated_at: record.updatedAt,
  };
}

export function calibrationStateRowToRecord(row: CalibrationStateRow): CalibrationState {
  return {
    id: row.id, model: row.model, provider: row.provider, generator: row.generator, predicate: row.predicate,
    type: row.question_type as DecisionQuestionType,
    scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
    questionVersion: row.question_version, rubricVersion: row.rubric_version, split: row.split as DecisionSplit,
    rawCalibrated: row.raw_calibrated as DecisionRawCalibrated, status: row.status as DecisionCalibrationStatus,
    n: row.n, nTasks: row.n_tasks, nEff: row.n_eff, independentTrials: row.independent_trials,
    abstainCount: row.abstain_count, estimator: row.estimator, properScore: row.proper_score as DecisionProperScoreName | null,
    properScoreValue: nullableNumber(row.proper_score_value), baseRate: nullableNumber(row.base_rate),
    brier: nullableNumber(row.brier), brierSkillScore: nullableNumber(row.brier_skill_score),
    logLoss: nullableNumber(row.log_loss), multiclassBrier: nullableNumber(row.multiclass_brier),
    mae: nullableNumber(row.mae), rmse: nullableNumber(row.rmse), crps: nullableNumber(row.crps),
    ordinalBrier: nullableNumber(row.ordinal_brier), intervalCoverage: nullableNumber(row.interval_coverage),
    ece: nullableNumber(row.ece), reliabilityBins: parseJson<readonly DecisionReliabilityBin[]>(row.reliability_bins_json, []),
    ci: parseJson<DecisionClusterCI | null>(row.cluster_ci_json, null), contaminatedExcluded: row.contaminated_excluded,
    invalidated: row.invalidated === 1, invalidationReason: row.invalidation_reason,
    windowStartedAt: row.window_started_at, windowEndedAt: row.window_ended_at,
    gateEligible: row.gate_eligible === 1, gateReason: row.gate_reason,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}
