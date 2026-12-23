/** SQLite persistence for evaluation shadow records. Public behavior is exposed only through MemoryService. */
import type { MemoryLedger } from './ledger.ts';
import { getEvaluationDatabase } from './evaluation-db-access.ts';
import type { MemoryScope } from './contracts.ts';
import type {
  CriterionMet, CriterionScore, EvalJob, EvalJobFilter, EvalJobStatus, EvaluationRun,
  EvaluationRunStatus, GoalSpec, HarmObservation, HardGateSummary, InferenceCostBucket,
  InferenceCostFilter, InferenceCostRecord, InferenceCostSummary, OutcomeVector,
  ProgressState, RequiredRegressionFlag, RegressionDetails, StrategyAssessment, StrategyCalibration,
  TaskOutcome, TaskOutcomeClass, TokenUsage, TrajectoryAssessment, StepAssessment,
} from './evaluation-contracts.ts';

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

export interface GoalSpecRow {
  readonly id: string; readonly task_id: string; readonly task_tree_id: string | null;
  readonly scope_type: string; readonly scope_id: string; readonly version: number; readonly statement: string;
  readonly criteria_json: string; readonly constraints_json: string; readonly source_refs_json: string;
  readonly goal_authority: string; readonly inferred_fields_json: string; readonly inferred: number;
  readonly checker_version: string; readonly plan_json: string; readonly effective_from_seq: number | null;
  readonly supersedes_id: string | null; readonly status: string; readonly created_at: string;
}
export interface ProgressRow {
  readonly id: string; readonly batch_id: string; readonly task_id: string; readonly goal_spec_id: string | null;
  readonly goal_spec_version: number | null; readonly session_id: string | null; readonly turn: number | null;
  readonly step_ordinal: number; readonly kind: string; readonly at_seq: number | null;
  readonly p_low: number | null; readonly p_high: number | null; readonly coverage: number; readonly point: number | null;
  readonly status: string; readonly criterion_scores_json: string; readonly evidence_refs_json: string;
  readonly source_hash: string | null; readonly assessor_version: string; readonly rubric_version: string;
  readonly checker_version: string | null; readonly method: string; readonly created_at: string;
}
export interface StepRow {
  readonly id: string; readonly batch_id: string; readonly task_id: string; readonly goal_spec_id: string | null;
  readonly goal_spec_version: number | null; readonly session_id: string | null; readonly turn: number;
  readonly step_ordinal: number; readonly first_seq: number; readonly last_seq: number; readonly closure: string;
  readonly source_hash: string; readonly before_state_id: string | null; readonly after_state_id: string | null;
  readonly delta_low: number | null; readonly delta_high: number | null; readonly direction: string;
  readonly epsilon: number | null; readonly se_pair: number | null; readonly se_pair_n: number | null;
  readonly alpha: number | null; readonly coverage: number; readonly before_coverage: number; readonly after_coverage: number;
  readonly required_regression_json: string; readonly regression_json: string; readonly info_gain: number | null;
  readonly info_gain_method: string | null; readonly horizon: number | null; readonly method: string;
  readonly confidence: number | null; readonly predicted_delta: number | null; readonly surprise: number | null;
  readonly method_change: number; readonly tamper_flag: number; readonly tampered_artifacts_json: string;
  readonly evaluation_basis: string; readonly included: number; readonly evidence_refs_json: string; readonly cost_json: string | null;
  readonly assessor_version: string; readonly rubric_version: string; readonly checker_version: string | null;
  readonly created_at: string; readonly idempotency_key: string;
}
export interface TrajectoryRow {
  readonly id: string; readonly batch_id: string; readonly task_id: string; readonly goal_spec_id: string | null;
  readonly goal_spec_version: number | null; readonly session_id: string | null; readonly turn: number; readonly end_seq: number | null;
  readonly terminal_outcome: string; readonly outcome_class: string; readonly criteria_met_json: string;
  readonly progress_ratio: number | null; readonly progress_ratio_reason: string | null; readonly utility: number | null;
  readonly outcome_vector_json: string; readonly tokens_json: string; readonly harm_json: string;
  readonly safety_veto: number; readonly hard_gate_json: string; readonly steps: number; readonly valid_steps: number;
  readonly wall_ms: number | null; readonly method: string; readonly status: string; readonly assessor_version: string;
  readonly rubric_version: string; readonly checker_version: string | null; readonly source_hash: string;
  readonly evidence_refs_json: string; readonly idempotency_key: string; readonly created_at: string;
}
export interface TaskOutcomeRow {
  readonly id: string; readonly batch_id: string; readonly task_id: string; readonly session_id: string | null;
  readonly turn: number | null; readonly outcome_class: string; readonly stop_reason: string | null;
  readonly verification_run_ids_json: string; readonly summary: string | null; readonly ended_at: string | null;
  readonly scope_type: string; readonly scope_id: string; readonly created_at: string;
}
export interface StrategyRow {
  readonly id: string; readonly batch_id: string | null; readonly task_id: string; readonly plan_ref: string | null;
  readonly assessment_scope: string; readonly scope_type: string; readonly scope_id: string; readonly estimator: string;
  readonly baseline: string; readonly horizon: number | null; readonly n: number | null; readonly se: number | null;
  readonly ci_low: number | null; readonly ci_high: number | null; readonly ci_level: number | null;
  readonly identifiability: string; readonly status: string; readonly predicted_json: string | null;
  readonly observed_json: string | null; readonly utility: number | null; readonly strategy_value: number | null;
  readonly state_value: number | null; readonly advantage: number | null; readonly calibration_json: string | null;
  readonly method: string; readonly rationale: string | null; readonly causal_claim: number;
  readonly evidence_refs_json: string; readonly created_at: string;
}
export interface EvaluationRunRow {
  readonly id: string; readonly job_id: string | null; readonly batch_id: string | null; readonly task_id: string | null;
  readonly session_id: string | null; readonly turn: number | null; readonly kind: string; readonly attempt: number;
  readonly input_hash: string | null; readonly prompt_version: string | null; readonly rubric_version: string | null;
  readonly model: string | null; readonly provider: string | null; readonly usage_json: string; readonly status: string;
  readonly outcome: string | null; readonly error_code: string | null; readonly latency_ms: number | null;
  readonly scope_type: string; readonly scope_id: string; readonly created_at: string;
}
export interface EvalJobRow {
  readonly id: string; readonly job_key: string; readonly kind: string; readonly task_id: string | null;
  readonly session_id: string | null; readonly turn: number | null; readonly priority: number;
  readonly input_hash: string | null; readonly payload_json: string; readonly status: string; readonly attempts: number;
  readonly max_attempts: number; readonly next_attempt_at: string | null; readonly lease_until: string | null;
  readonly budget_tokens: number | null; readonly used_tokens: number; readonly estimated_tokens: number | null;
  readonly error_code: string | null; readonly created_at: string; readonly updated_at: string;
}
export interface InferenceCostRow {
  readonly id: string; readonly purpose: string; readonly model: string | null; readonly provider: string | null;
  readonly input_tokens: number | null; readonly output_tokens: number | null; readonly total_tokens: number | null;
  readonly latency_ms: number | null; readonly outcome: string; readonly error_code: string | null;
  readonly task_id: string | null; readonly session_id: string | null; readonly turn: number | null;
  readonly recall_event_id: string | null; readonly trace_id: string | null; readonly job_id: string | null;
  readonly scope_type: string; readonly scope_id: string; readonly created_at: string;
}

export class EvaluationStore {
  private readonly ledger: MemoryLedger;
  constructor(ledger: MemoryLedger) { this.ledger = ledger; }
  private get db() { return getEvaluationDatabase(this.ledger); }
  transaction<T>(fn: () => T): T { return this.ledger.transaction(fn); }

  // ---- goal specs ----
  insertGoalSpec(row: GoalSpecRow): void {
    this.db.prepare(`INSERT INTO goal_specs(
      id, task_id, task_tree_id, scope_type, scope_id, version, statement, criteria_json, constraints_json,
      source_refs_json, goal_authority, inferred_fields_json, inferred, checker_version, plan_json,
      effective_from_seq, supersedes_id, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.task_id, row.task_tree_id, row.scope_type, row.scope_id, row.version, row.statement,
      row.criteria_json, row.constraints_json, row.source_refs_json, row.goal_authority, row.inferred_fields_json,
      row.inferred, row.checker_version, row.plan_json, row.effective_from_seq, row.supersedes_id, row.status, row.created_at,
    );
  }
  getGoalSpecRow(id: string): GoalSpecRow | undefined {
    return this.db.prepare('SELECT * FROM goal_specs WHERE id = ?').get(id) as GoalSpecRow | undefined;
  }
  listGoalSpecRows(taskId?: string): GoalSpecRow[] {
    if (taskId === undefined) return this.db.prepare('SELECT * FROM goal_specs ORDER BY rowid ASC').all() as unknown as GoalSpecRow[];
    return this.db.prepare('SELECT * FROM goal_specs WHERE task_id = ? ORDER BY rowid ASC').all(taskId) as unknown as GoalSpecRow[];
  }
  getActiveGoalSpecRow(taskId: string): GoalSpecRow | undefined {
    return this.db.prepare("SELECT * FROM goal_specs WHERE task_id = ? AND status = 'active' ORDER BY rowid DESC LIMIT 1").get(taskId) as GoalSpecRow | undefined;
  }
  maxGoalSpecVersion(taskId: string): number {
    const row = this.db.prepare('SELECT MAX(version) AS v FROM goal_specs WHERE task_id = ?').get(taskId) as { v?: unknown } | undefined;
    return integer(row?.v, 0);
  }
  setGoalSpecStatus(id: string, status: string): void {
    this.db.prepare('UPDATE goal_specs SET status = ? WHERE id = ?').run(status, id);
  }
  replaceOtherGoalSpecs(taskId: string, exceptId: string): void {
    this.db.prepare("UPDATE goal_specs SET status = 'replaced' WHERE task_id = ? AND id <> ? AND status = 'active'").run(taskId, exceptId);
  }

  // ---- progress states ----
  insertProgress(row: ProgressRow): void {
    this.db.prepare(`INSERT INTO progress_states(
      id, batch_id, task_id, goal_spec_id, goal_spec_version, session_id, turn, step_ordinal, kind, at_seq,
      p_low, p_high, coverage, point, status, criterion_scores_json, evidence_refs_json, source_hash,
      assessor_version, rubric_version, checker_version, method, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.batch_id, row.task_id, row.goal_spec_id, row.goal_spec_version, row.session_id, row.turn,
      row.step_ordinal, row.kind, row.at_seq, row.p_low, row.p_high, row.coverage, row.point, row.status,
      row.criterion_scores_json, row.evidence_refs_json, row.source_hash, row.assessor_version, row.rubric_version,
      row.checker_version, row.method, row.created_at,
    );
  }
  listProgressRows(taskId?: string, batchId?: string): ProgressRow[] {
    if (taskId !== undefined && batchId !== undefined) {
      return this.db.prepare('SELECT * FROM progress_states WHERE task_id = ? AND batch_id = ? ORDER BY rowid ASC').all(taskId, batchId) as unknown as ProgressRow[];
    }
    if (taskId !== undefined) return this.db.prepare('SELECT * FROM progress_states WHERE task_id = ? ORDER BY rowid ASC').all(taskId) as unknown as ProgressRow[];
    if (batchId !== undefined) return this.db.prepare('SELECT * FROM progress_states WHERE batch_id = ? ORDER BY rowid ASC').all(batchId) as unknown as ProgressRow[];
    return this.db.prepare('SELECT * FROM progress_states ORDER BY rowid ASC').all() as unknown as ProgressRow[];
  }
  getLatestProgressRow(taskId: string, goalSpecId: string | null): ProgressRow | undefined {
    if (goalSpecId === null) return undefined;
    return this.db.prepare('SELECT * FROM progress_states WHERE task_id = ? AND goal_spec_id = ? ORDER BY rowid DESC LIMIT 1').get(taskId, goalSpecId) as ProgressRow | undefined;
  }

  // ---- step assessments ----
  insertStep(row: StepRow): void {
    this.db.prepare(`INSERT INTO step_assessments(
      id, batch_id, task_id, goal_spec_id, goal_spec_version, session_id, turn, step_ordinal, first_seq, last_seq,
      closure, source_hash, before_state_id, after_state_id, delta_low, delta_high, direction, epsilon, se_pair,
      se_pair_n, alpha, coverage, before_coverage, after_coverage, required_regression_json, regression_json,
      info_gain, info_gain_method, horizon, method, confidence, predicted_delta, surprise, method_change,
      tamper_flag, tampered_artifacts_json, evaluation_basis, included, evidence_refs_json, cost_json,
      assessor_version, rubric_version, checker_version, created_at, idempotency_key
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.batch_id, row.task_id, row.goal_spec_id, row.goal_spec_version, row.session_id, row.turn,
      row.step_ordinal, row.first_seq, row.last_seq, row.closure, row.source_hash, row.before_state_id,
      row.after_state_id, row.delta_low, row.delta_high, row.direction, row.epsilon, row.se_pair, row.se_pair_n,
      row.alpha, row.coverage, row.before_coverage, row.after_coverage, row.required_regression_json,
      row.regression_json, row.info_gain, row.info_gain_method, row.horizon, row.method, row.confidence,
      row.predicted_delta, row.surprise, row.method_change, row.tamper_flag, row.tampered_artifacts_json,
      row.evaluation_basis, row.included, row.evidence_refs_json, row.cost_json, row.assessor_version,
      row.rubric_version, row.checker_version, row.created_at, row.idempotency_key,
    );
  }
  getStepRowByIdempotencyKey(key: string): StepRow | undefined {
    return this.db.prepare('SELECT * FROM step_assessments WHERE idempotency_key = ?').get(key) as StepRow | undefined;
  }
  listStepRows(taskId?: string, batchId?: string): StepRow[] {
    if (taskId !== undefined && batchId !== undefined) return this.db.prepare('SELECT * FROM step_assessments WHERE task_id = ? AND batch_id = ? ORDER BY rowid ASC').all(taskId, batchId) as unknown as StepRow[];
    if (taskId !== undefined) return this.db.prepare('SELECT * FROM step_assessments WHERE task_id = ? ORDER BY rowid ASC').all(taskId) as unknown as StepRow[];
    if (batchId !== undefined) return this.db.prepare('SELECT * FROM step_assessments WHERE batch_id = ? ORDER BY rowid ASC').all(batchId) as unknown as StepRow[];
    return this.db.prepare('SELECT * FROM step_assessments ORDER BY rowid ASC').all() as unknown as StepRow[];
  }

  // ---- trajectory assessments ----
  insertTrajectory(row: TrajectoryRow): void {
    this.db.prepare(`INSERT INTO trajectory_assessments(
      id, batch_id, task_id, goal_spec_id, goal_spec_version, session_id, turn, end_seq, terminal_outcome,
      outcome_class, criteria_met_json, progress_ratio, progress_ratio_reason, utility, outcome_vector_json,
      tokens_json, harm_json, safety_veto, hard_gate_json, steps, valid_steps, wall_ms, method, status,
      assessor_version, rubric_version, checker_version, source_hash, evidence_refs_json, idempotency_key, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.batch_id, row.task_id, row.goal_spec_id, row.goal_spec_version, row.session_id, row.turn, row.end_seq,
      row.terminal_outcome, row.outcome_class, row.criteria_met_json, row.progress_ratio, row.progress_ratio_reason,
      row.utility, row.outcome_vector_json, row.tokens_json, row.harm_json, row.safety_veto, row.hard_gate_json,
      row.steps, row.valid_steps, row.wall_ms, row.method, row.status, row.assessor_version, row.rubric_version,
      row.checker_version, row.source_hash, row.evidence_refs_json, row.idempotency_key, row.created_at,
    );
  }
  getTrajectoryRowByIdempotencyKey(key: string): TrajectoryRow | undefined {
    return this.db.prepare('SELECT * FROM trajectory_assessments WHERE idempotency_key = ?').get(key) as TrajectoryRow | undefined;
  }
  getTrajectoryRowByBatch(batchId: string): TrajectoryRow | undefined {
    return this.db.prepare('SELECT * FROM trajectory_assessments WHERE batch_id = ?').get(batchId) as TrajectoryRow | undefined;
  }
  listTrajectoryRows(taskId?: string): TrajectoryRow[] {
    if (taskId === undefined) return this.db.prepare('SELECT * FROM trajectory_assessments ORDER BY rowid ASC').all() as unknown as TrajectoryRow[];
    return this.db.prepare('SELECT * FROM trajectory_assessments WHERE task_id = ? ORDER BY rowid ASC').all(taskId) as unknown as TrajectoryRow[];
  }

  // ---- task outcomes ----
  insertOutcome(row: TaskOutcomeRow): void {
    this.db.prepare(`INSERT INTO task_outcomes(
      id, batch_id, task_id, session_id, turn, outcome_class, stop_reason, verification_run_ids_json,
      summary, ended_at, scope_type, scope_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.batch_id, row.task_id, row.session_id, row.turn, row.outcome_class, row.stop_reason,
      row.verification_run_ids_json, row.summary, row.ended_at, row.scope_type, row.scope_id, row.created_at,
    );
  }
  listOutcomeRows(taskId?: string): TaskOutcomeRow[] {
    if (taskId === undefined) return this.db.prepare('SELECT * FROM task_outcomes ORDER BY rowid ASC').all() as unknown as TaskOutcomeRow[];
    return this.db.prepare('SELECT * FROM task_outcomes WHERE task_id = ? ORDER BY rowid ASC').all(taskId) as unknown as TaskOutcomeRow[];
  }
  getOutcomeRowByBatch(batchId: string): TaskOutcomeRow | undefined {
    return this.db.prepare('SELECT * FROM task_outcomes WHERE batch_id = ? ORDER BY rowid DESC LIMIT 1').get(batchId) as TaskOutcomeRow | undefined;
  }

  // ---- strategy assessments ----
  insertStrategy(row: StrategyRow): void {
    this.db.prepare(`INSERT INTO strategy_assessments(
      id, batch_id, task_id, plan_ref, assessment_scope, scope_type, scope_id, estimator, baseline, horizon,
      n, se, ci_low, ci_high, ci_level, identifiability, status, predicted_json, observed_json, utility,
      strategy_value, state_value, advantage, calibration_json, method, rationale, causal_claim,
      evidence_refs_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.batch_id, row.task_id, row.plan_ref, row.assessment_scope, row.scope_type, row.scope_id,
      row.estimator, row.baseline, row.horizon, row.n, row.se, row.ci_low, row.ci_high, row.ci_level,
      row.identifiability, row.status, row.predicted_json, row.observed_json, row.utility, row.strategy_value,
      row.state_value, row.advantage, row.calibration_json, row.method, row.rationale, row.causal_claim,
      row.evidence_refs_json, row.created_at,
    );
  }
  listStrategyRows(taskId?: string, batchId?: string): StrategyRow[] {
    if (taskId !== undefined && batchId !== undefined) return this.db.prepare('SELECT * FROM strategy_assessments WHERE task_id = ? AND batch_id = ? ORDER BY rowid ASC').all(taskId, batchId) as unknown as StrategyRow[];
    if (taskId !== undefined) return this.db.prepare('SELECT * FROM strategy_assessments WHERE task_id = ? ORDER BY rowid ASC').all(taskId) as unknown as StrategyRow[];
    if (batchId !== undefined) return this.db.prepare('SELECT * FROM strategy_assessments WHERE batch_id = ? ORDER BY rowid ASC').all(batchId) as unknown as StrategyRow[];
    return this.db.prepare('SELECT * FROM strategy_assessments ORDER BY rowid ASC').all() as unknown as StrategyRow[];
  }

  // ---- evaluation runs ----
  insertEvaluationRun(row: EvaluationRunRow): void {
    this.db.prepare(`INSERT INTO evaluation_runs(
      id, job_id, batch_id, task_id, session_id, turn, kind, attempt, input_hash, prompt_version,
      rubric_version, model, provider, usage_json, status, outcome, error_code, latency_ms,
      scope_type, scope_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.job_id, row.batch_id, row.task_id, row.session_id, row.turn, row.kind, row.attempt,
      row.input_hash, row.prompt_version, row.rubric_version, row.model, row.provider, row.usage_json,
      row.status, row.outcome, row.error_code, row.latency_ms, row.scope_type, row.scope_id, row.created_at,
    );
  }
  listEvaluationRunRows(filter: { taskId?: string; jobId?: string; batchId?: string; limit?: number } = {}): EvaluationRunRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.taskId !== undefined) { where.push('task_id = ?'); params.push(filter.taskId); }
    if (filter.jobId !== undefined) { where.push('job_id = ?'); params.push(filter.jobId); }
    if (filter.batchId !== undefined) { where.push('batch_id = ?'); params.push(filter.batchId); }
    const sql = 'SELECT * FROM evaluation_runs' + (where.length > 0 ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY rowid ASC' + (filter.limit !== undefined ? ' LIMIT ' + Math.max(1, Math.trunc(filter.limit)) : '');
    return this.db.prepare(sql).all(...params) as unknown as EvaluationRunRow[];
  }

  // ---- eval jobs ----
  getEvalJobRowByKey(jobKey: string): EvalJobRow | undefined {
    return this.db.prepare('SELECT * FROM eval_jobs WHERE job_key = ?').get(jobKey) as EvalJobRow | undefined;
  }
  getEvalJobRow(id: string): EvalJobRow | undefined {
    return this.db.prepare('SELECT * FROM eval_jobs WHERE id = ?').get(id) as EvalJobRow | undefined;
  }
  insertEvalJobRow(row: EvalJobRow): void {
    this.db.prepare(`INSERT INTO eval_jobs(
      id, job_key, kind, task_id, session_id, turn, priority, input_hash, payload_json, status, attempts,
      max_attempts, next_attempt_at, lease_until, budget_tokens, used_tokens, estimated_tokens, error_code,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.job_key, row.kind, row.task_id, row.session_id, row.turn, row.priority, row.input_hash,
      row.payload_json, row.status, row.attempts, row.max_attempts, row.next_attempt_at, row.lease_until,
      row.budget_tokens, row.used_tokens, row.estimated_tokens, row.error_code, row.created_at, row.updated_at,
    );
  }
  updateEvalJobRow(row: EvalJobRow): void {
    this.db.prepare(`UPDATE eval_jobs SET status = ?, attempts = ?, max_attempts = ?, next_attempt_at = ?,
      lease_until = ?, budget_tokens = ?, used_tokens = ?, estimated_tokens = ?, error_code = ?, updated_at = ?
      WHERE id = ?`).run(
      row.status, row.attempts, row.max_attempts, row.next_attempt_at, row.lease_until, row.budget_tokens,
      row.used_tokens, row.estimated_tokens, row.error_code, row.updated_at, row.id,
    );
  }
  listEvalJobRows(filter: EvalJobFilter = {}): EvalJobRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.taskId !== undefined) { where.push('task_id = ?'); params.push(filter.taskId); }
    if (filter.sessionId !== undefined) { where.push('session_id = ?'); params.push(filter.sessionId); }
    if (filter.kind !== undefined) { where.push('kind = ?'); params.push(filter.kind); }
    if (filter.status !== undefined) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      if (statuses.length > 0) {
        where.push('status IN (' + statuses.map(() => '?').join(', ') + ')');
        params.push(...statuses);
      }
    }
    const sql = 'SELECT * FROM eval_jobs' + (where.length > 0 ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY priority DESC, rowid ASC' + (filter.limit !== undefined ? ' LIMIT ' + Math.max(1, Math.trunc(filter.limit)) : '');
    return this.db.prepare(sql).all(...params) as unknown as EvalJobRow[];
  }
  listDueEvalJobRows(nowIso: string, kind?: string): EvalJobRow[] {
    const sql = `SELECT * FROM eval_jobs WHERE (
      (status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
      OR (status IN ('leased', 'timeout') AND (lease_until IS NOT NULL AND lease_until <= ?))
    )` + (kind === undefined ? '' : ' AND kind = ?') + ' ORDER BY priority DESC, rowid ASC';
    return this.db.prepare(sql).all(...(kind === undefined ? [nowIso, nowIso] : [nowIso, nowIso, kind])) as unknown as EvalJobRow[];
  }
  incrementEvalJobUsedTokens(id: string, delta: number, updatedAt: string): void {
    if (!Number.isFinite(delta) || delta <= 0) return;
    this.db.prepare('UPDATE eval_jobs SET used_tokens = used_tokens + ?, updated_at = ? WHERE id = ?').run(Math.trunc(delta), updatedAt, id);
  }

  // ---- inference costs ----
  insertInferenceCostRow(row: InferenceCostRow): void {
    this.db.prepare(`INSERT INTO inference_costs(
      id, purpose, model, provider, input_tokens, output_tokens, total_tokens, latency_ms, outcome,
      error_code, task_id, session_id, turn, recall_event_id, trace_id, job_id, scope_type, scope_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.purpose, row.model, row.provider, row.input_tokens, row.output_tokens, row.total_tokens,
      row.latency_ms, row.outcome, row.error_code, row.task_id, row.session_id, row.turn, row.recall_event_id,
      row.trace_id, row.job_id, row.scope_type, row.scope_id, row.created_at,
    );
  }
  listInferenceCostRows(filter: InferenceCostFilter = {}): InferenceCostRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.taskId !== undefined) { where.push('task_id = ?'); params.push(filter.taskId); }
    if (filter.sessionId !== undefined) { where.push('session_id = ?'); params.push(filter.sessionId); }
    if (filter.purpose !== undefined) { where.push('purpose = ?'); params.push(filter.purpose); }
    if (filter.outcome !== undefined) { where.push('outcome = ?'); params.push(filter.outcome); }
    if (filter.jobId !== undefined) { where.push('job_id = ?'); params.push(filter.jobId); }
    if (filter.traceId !== undefined) { where.push('trace_id = ?'); params.push(filter.traceId); }
    const sql = 'SELECT * FROM inference_costs' + (where.length > 0 ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY rowid ASC' + (filter.limit !== undefined ? ' LIMIT ' + Math.max(1, Math.trunc(filter.limit)) : '');
    return this.db.prepare(sql).all(...params) as unknown as InferenceCostRow[];
  }
}

// ---- row <-> domain mappers ----

export function goalSpecRowToRecord(row: GoalSpecRow): GoalSpec {
  const plan = parseJson<GoalSpec['plan']>(row.plan_json, {});
  return {
    id: row.id, taskId: row.task_id, taskTreeId: row.task_tree_id,
    scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
    version: row.version, statement: row.statement,
    criteria: parseJson<GoalSpec['criteria']>(row.criteria_json, []),
    constraints: parseJson<readonly string[]>(row.constraints_json, []),
    sourceRefs: parseJson<readonly string[]>(row.source_refs_json, []),
    goalAuthority: row.goal_authority as GoalSpec['goalAuthority'],
    inferred: row.inferred === 1,
    inferredFields: parseJson<readonly string[]>(row.inferred_fields_json, []),
    status: row.status as GoalSpec['status'], checkerVersion: row.checker_version, plan,
    supersedesId: row.supersedes_id, effectiveFromSeq: row.effective_from_seq,
    hardGateEligible: (row.goal_authority === 'user_explicit' || row.goal_authority === 'verifier_derived')
      && row.inferred === 0 && parseJson<readonly string[]>(row.inferred_fields_json, []).length === 0,
    createdAt: row.created_at,
  };
}

export function goalSpecToRow(record: GoalSpec): GoalSpecRow {
  return {
    id: record.id, task_id: record.taskId, task_tree_id: record.taskTreeId,
    scope_type: record.scope.type, scope_id: record.scope.id, version: record.version, statement: record.statement,
    criteria_json: toJson(record.criteria), constraints_json: toJson(record.constraints),
    source_refs_json: toJson(record.sourceRefs), goal_authority: record.goalAuthority,
    inferred_fields_json: toJson(record.inferredFields), inferred: record.inferred ? 1 : 0,
    checker_version: record.checkerVersion, plan_json: toJson(record.plan),
    effective_from_seq: record.effectiveFromSeq, supersedes_id: record.supersedesId,
    status: record.status, created_at: record.createdAt,
  };
}

export function progressRowToRecord(row: ProgressRow): ProgressState {
  return {
    id: row.id, batchId: row.batch_id, taskId: row.task_id, goalSpecId: row.goal_spec_id,
    goalSpecVersion: row.goal_spec_version, sessionId: row.session_id, turn: row.turn,
    stepOrdinal: row.step_ordinal, kind: row.kind as ProgressState['kind'], atSeq: row.at_seq,
    pLow: nullableNumber(row.p_low), pHigh: nullableNumber(row.p_high), coverage: row.coverage,
    point: nullableNumber(row.point), status: row.status as ProgressState['status'],
    criterionScores: parseJson<readonly CriterionScore[]>(row.criterion_scores_json, []),
    evidenceRefs: parseJson<readonly string[]>(row.evidence_refs_json, []),
    sourceHash: row.source_hash, assessorVersion: row.assessor_version, rubricVersion: row.rubric_version,
    checkerVersion: row.checker_version, method: row.method, createdAt: row.created_at,
  };
}
export function progressToRow(record: ProgressState): ProgressRow {
  return {
    id: record.id, batch_id: record.batchId, task_id: record.taskId, goal_spec_id: record.goalSpecId,
    goal_spec_version: record.goalSpecVersion, session_id: record.sessionId, turn: record.turn,
    step_ordinal: record.stepOrdinal, kind: record.kind, at_seq: record.atSeq,
    p_low: record.pLow, p_high: record.pHigh, coverage: record.coverage, point: record.point,
    status: record.status, criterion_scores_json: toJson(record.criterionScores),
    evidence_refs_json: toJson(record.evidenceRefs), source_hash: record.sourceHash,
    assessor_version: record.assessorVersion, rubric_version: record.rubricVersion,
    checker_version: record.checkerVersion, method: record.method, created_at: record.createdAt,
  };
}

export function stepRowToRecord(row: StepRow): StepAssessment {
  return {
    id: row.id, batchId: row.batch_id, taskId: row.task_id, goalSpecId: row.goal_spec_id,
    goalSpecVersion: row.goal_spec_version, sessionId: row.session_id, turn: row.turn,
    stepOrdinal: row.step_ordinal, firstSeq: row.first_seq, lastSeq: row.last_seq,
    closure: row.closure as StepAssessment['closure'], sourceHash: row.source_hash,
    beforeStateId: row.before_state_id, afterStateId: row.after_state_id,
    deltaLow: nullableNumber(row.delta_low), deltaHigh: nullableNumber(row.delta_high),
    direction: row.direction as StepAssessment['direction'], epsilon: nullableNumber(row.epsilon),
    sePair: nullableNumber(row.se_pair), sePairN: nullableNumber(row.se_pair_n), alpha: nullableNumber(row.alpha),
    coverage: row.coverage, beforeCoverage: row.before_coverage, afterCoverage: row.after_coverage,
    requiredRegression: parseJson<RequiredRegressionFlag>(row.required_regression_json, { present: false, required: [] }),
    regression: parseJson<RegressionDetails>(row.regression_json, { required: [], safety: [], minor: [], entries: [], gateVetoed: false }),
    infoGain: nullableNumber(row.info_gain), infoGainMethod: row.info_gain_method,
    horizon: row.horizon, method: row.method, confidence: nullableNumber(row.confidence),
    predictedDelta: nullableNumber(row.predicted_delta), surprise: nullableNumber(row.surprise),
    methodChange: row.method_change === 1, tamperFlag: row.tamper_flag === 1,
    tamperedArtifacts: parseJson<readonly string[]>(row.tampered_artifacts_json, []),
    evaluationBasis: row.evaluation_basis as StepAssessment['evaluationBasis'], included: row.included === 1,
    evidenceRefs: parseJson<readonly string[]>(row.evidence_refs_json, []),
    cost: parseJson<StepAssessment['cost']>(row.cost_json, null),
    assessorVersion: row.assessor_version, rubricVersion: row.rubric_version,
    checkerVersion: row.checker_version, createdAt: row.created_at, idempotencyKey: row.idempotency_key,
  };
}
export function stepToRow(record: StepAssessment): StepRow {
  return {
    id: record.id, batch_id: record.batchId, task_id: record.taskId, goal_spec_id: record.goalSpecId,
    goal_spec_version: record.goalSpecVersion, session_id: record.sessionId, turn: record.turn,
    step_ordinal: record.stepOrdinal, first_seq: record.firstSeq, last_seq: record.lastSeq,
    closure: record.closure, source_hash: record.sourceHash, before_state_id: record.beforeStateId,
    after_state_id: record.afterStateId, delta_low: record.deltaLow, delta_high: record.deltaHigh,
    direction: record.direction, epsilon: record.epsilon, se_pair: record.sePair, se_pair_n: record.sePairN,
    alpha: record.alpha, coverage: record.coverage, before_coverage: record.beforeCoverage,
    after_coverage: record.afterCoverage, required_regression_json: toJson(record.requiredRegression),
    regression_json: toJson(record.regression), info_gain: record.infoGain, info_gain_method: record.infoGainMethod,
    horizon: record.horizon, method: record.method, confidence: record.confidence,
    predicted_delta: record.predictedDelta, surprise: record.surprise, method_change: record.methodChange ? 1 : 0,
    tamper_flag: record.tamperFlag ? 1 : 0, tampered_artifacts_json: toJson(record.tamperedArtifacts),
    evaluation_basis: record.evaluationBasis, included: record.included ? 1 : 0,
    evidence_refs_json: toJson(record.evidenceRefs), cost_json: record.cost === null ? null : toJson(record.cost),
    assessor_version: record.assessorVersion, rubric_version: record.rubricVersion,
    checker_version: record.checkerVersion, created_at: record.createdAt, idempotency_key: record.idempotencyKey,
  };
}

export function trajectoryRowToRecord(row: TrajectoryRow): TrajectoryAssessment {
  return {
    id: row.id, batchId: row.batch_id, taskId: row.task_id, goalSpecId: row.goal_spec_id,
    goalSpecVersion: row.goal_spec_version, sessionId: row.session_id, turn: row.turn, endSeq: row.end_seq,
    terminalOutcome: row.terminal_outcome, outcomeClass: row.outcome_class as TaskOutcomeClass,
    criteriaMet: parseJson<readonly CriterionMet[]>(row.criteria_met_json, []),
    progressRatio: nullableNumber(row.progress_ratio), progressRatioReason: row.progress_ratio_reason,
    utility: nullableNumber(row.utility),
    outcomeVector: parseJson<OutcomeVector>(row.outcome_vector_json, {
      Y_T: null, C: null, H: null, costNorm: null,
      tokens: { inputTokens: null, outputTokens: null, totalTokens: null, source: null },
      harm: { present: false, observed: null, irreversible: false, refs: [] },
      compensable: null, harmUnit: null,
    }),
    tokens: parseJson<TokenUsage>(row.tokens_json, { inputTokens: null, outputTokens: null, totalTokens: null, source: null }),
    harm: parseJson<HarmObservation>(row.harm_json, { present: false, observed: null, irreversible: false, refs: [] }),
    safetyVeto: row.safety_veto === 1,
    hardGate: parseJson<HardGateSummary>(row.hard_gate_json, { eligible: false, passed: null, vetoed: false, reasons: [] }),
    steps: row.steps, validSteps: row.valid_steps, wallMs: row.wall_ms, method: row.method,
    status: row.status as TrajectoryAssessment['status'], assessorVersion: row.assessor_version,
    rubricVersion: row.rubric_version, checkerVersion: row.checker_version, sourceHash: row.source_hash,
    evidenceRefs: parseJson<readonly string[]>(row.evidence_refs_json, []),
    idempotencyKey: row.idempotency_key, createdAt: row.created_at,
  };
}
export function trajectoryToRow(record: TrajectoryAssessment): TrajectoryRow {
  return {
    id: record.id, batch_id: record.batchId, task_id: record.taskId, goal_spec_id: record.goalSpecId,
    goal_spec_version: record.goalSpecVersion, session_id: record.sessionId, turn: record.turn,
    end_seq: record.endSeq, terminal_outcome: record.terminalOutcome, outcome_class: record.outcomeClass,
    criteria_met_json: toJson(record.criteriaMet), progress_ratio: record.progressRatio,
    progress_ratio_reason: record.progressRatioReason, utility: record.utility,
    outcome_vector_json: toJson(record.outcomeVector), tokens_json: toJson(record.tokens),
    harm_json: toJson(record.harm), safety_veto: record.safetyVeto ? 1 : 0,
    hard_gate_json: toJson(record.hardGate), steps: record.steps, valid_steps: record.validSteps,
    wall_ms: record.wallMs, method: record.method, status: record.status,
    assessor_version: record.assessorVersion, rubric_version: record.rubricVersion,
    checker_version: record.checkerVersion, source_hash: record.sourceHash,
    evidence_refs_json: toJson(record.evidenceRefs), idempotency_key: record.idempotencyKey,
    created_at: record.createdAt,
  };
}

export function outcomeRowToRecord(row: TaskOutcomeRow): TaskOutcome {
  return {
    id: row.id, batchId: row.batch_id, taskId: row.task_id, sessionId: row.session_id, turn: row.turn,
    outcomeClass: row.outcome_class as TaskOutcomeClass, stopReason: row.stop_reason,
    verificationRunIds: parseJson<readonly string[]>(row.verification_run_ids_json, []),
    summary: row.summary, endedAt: row.ended_at,
    scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id }, createdAt: row.created_at,
  };
}
export function outcomeToRow(record: TaskOutcome): TaskOutcomeRow {
  return {
    id: record.id, batch_id: record.batchId, task_id: record.taskId, session_id: record.sessionId,
    turn: record.turn, outcome_class: record.outcomeClass, stop_reason: record.stopReason,
    verification_run_ids_json: toJson(record.verificationRunIds), summary: record.summary,
    ended_at: record.endedAt, scope_type: record.scope.type, scope_id: record.scope.id, created_at: record.createdAt,
  };
}

export function strategyRowToRecord(row: StrategyRow): StrategyAssessment {
  const ci = row.ci_low !== null && row.ci_high !== null
    ? { low: row.ci_low, high: row.ci_high, level: row.ci_level ?? 0.95 }
    : null;
  return {
    id: row.id, batchId: row.batch_id, taskId: row.task_id, planRef: row.plan_ref,
    scope: row.assessment_scope as StrategyAssessment['scope'], estimator: row.estimator as StrategyAssessment['estimator'],
    baseline: row.baseline, horizon: row.horizon, n: row.n, se: nullableNumber(row.se), ci,
    identifiability: row.identifiability, status: row.status as StrategyAssessment['status'],
    predicted: parseJson<unknown>(row.predicted_json, null), observed: parseJson<unknown>(row.observed_json, null),
    utility: nullableNumber(row.utility), strategyValue: nullableNumber(row.strategy_value),
    stateValue: nullableNumber(row.state_value), advantage: nullableNumber(row.advantage),
    calibration: parseJson<StrategyCalibration | null>(row.calibration_json, null),
    method: row.method, rationale: row.rationale, causalClaim: row.causal_claim === 1,
    evidenceRefs: parseJson<readonly string[]>(row.evidence_refs_json, []), createdAt: row.created_at,
  };
}
export function strategyToRow(record: StrategyAssessment, scope: MemoryScope): StrategyRow {
  return {
    id: record.id, batch_id: record.batchId, task_id: record.taskId, plan_ref: record.planRef,
    assessment_scope: record.scope, scope_type: scope.type, scope_id: scope.id, estimator: record.estimator,
    baseline: record.baseline, horizon: record.horizon, n: record.n, se: record.se,
    ci_low: record.ci?.low ?? null, ci_high: record.ci?.high ?? null, ci_level: record.ci?.level ?? null,
    identifiability: record.identifiability, status: record.status,
    predicted_json: record.predicted === undefined ? null : toJson(record.predicted),
    observed_json: record.observed === undefined ? null : toJson(record.observed),
    utility: record.utility, strategy_value: record.strategyValue, state_value: record.stateValue,
    advantage: record.advantage, calibration_json: record.calibration === null ? null : toJson(record.calibration),
    method: record.method, rationale: record.rationale, causal_claim: record.causalClaim ? 1 : 0,
    evidence_refs_json: toJson(record.evidenceRefs), created_at: record.createdAt,
  };
}

export function evaluationRunRowToRecord(row: EvaluationRunRow): EvaluationRun {
  return {
    id: row.id, jobId: row.job_id, batchId: row.batch_id, taskId: row.task_id, sessionId: row.session_id,
    turn: row.turn, kind: row.kind, attempt: row.attempt, inputHash: row.input_hash,
    promptVersion: row.prompt_version, rubricVersion: row.rubric_version, model: row.model, provider: row.provider,
    usage: parseJson<TokenUsage>(row.usage_json, { inputTokens: null, outputTokens: null, totalTokens: null, source: null }),
    status: row.status as EvaluationRunStatus, outcome: row.outcome, errorCode: row.error_code,
    latencyMs: row.latency_ms, scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
    createdAt: row.created_at,
  };
}
export function evaluationRunToRow(record: EvaluationRun): EvaluationRunRow {
  return {
    id: record.id, job_id: record.jobId, batch_id: record.batchId, task_id: record.taskId,
    session_id: record.sessionId, turn: record.turn, kind: record.kind, attempt: record.attempt,
    input_hash: record.inputHash, prompt_version: record.promptVersion, rubric_version: record.rubricVersion,
    model: record.model, provider: record.provider, usage_json: toJson(record.usage), status: record.status,
    outcome: record.outcome, error_code: record.errorCode, latency_ms: record.latencyMs,
    scope_type: record.scope.type, scope_id: record.scope.id, created_at: record.createdAt,
  };
}

export function evalJobRowToRecord(row: EvalJobRow): EvalJob {
  const payload = parseJson<unknown>(row.payload_json, {});
  return {
    id: row.id, jobKey: row.job_key, kind: row.kind, taskId: row.task_id, sessionId: row.session_id,
    turn: row.turn, priority: row.priority, inputHash: row.input_hash,
    payload: payload !== null && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : {},
    status: row.status as EvalJobStatus, attempts: row.attempts, maxAttempts: row.max_attempts,
    nextAttemptAt: row.next_attempt_at, leaseUntil: row.lease_until,
    budgetTokens: nullableNumber(row.budget_tokens), usedTokens: row.used_tokens,
    estimatedTokens: nullableNumber(row.estimated_tokens), errorCode: row.error_code,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}
export function evalJobToRow(record: EvalJob): EvalJobRow {
  return {
    id: record.id, job_key: record.jobKey, kind: record.kind, task_id: record.taskId,
    session_id: record.sessionId, turn: record.turn, priority: record.priority, input_hash: record.inputHash,
    payload_json: toJson(record.payload), status: record.status, attempts: record.attempts,
    max_attempts: record.maxAttempts, next_attempt_at: record.nextAttemptAt, lease_until: record.leaseUntil,
    budget_tokens: record.budgetTokens, used_tokens: record.usedTokens, estimated_tokens: record.estimatedTokens,
    error_code: record.errorCode, created_at: record.createdAt, updated_at: record.updatedAt,
  };
}

export function inferenceCostRowToRecord(row: InferenceCostRow): InferenceCostRecord {
  return {
    id: row.id, purpose: row.purpose as InferenceCostRecord['purpose'], provider: row.provider, model: row.model,
    inputTokens: nullableNumber(row.input_tokens), outputTokens: nullableNumber(row.output_tokens),
    totalTokens: nullableNumber(row.total_tokens), latencyMs: nullableNumber(row.latency_ms),
    outcome: row.outcome as InferenceCostRecord['outcome'], errorCode: row.error_code,
    taskId: row.task_id, sessionId: row.session_id, turn: row.turn, recallEventId: row.recall_event_id,
    traceId: row.trace_id, jobId: row.job_id,
    scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id }, createdAt: row.created_at,
  };
}
export function inferenceCostToRow(record: InferenceCostRecord): InferenceCostRow {
  return {
    id: record.id, purpose: record.purpose, model: record.model, provider: record.provider,
    input_tokens: record.inputTokens, output_tokens: record.outputTokens, total_tokens: record.totalTokens,
    latency_ms: record.latencyMs, outcome: record.outcome, error_code: record.errorCode,
    task_id: record.taskId, session_id: record.sessionId, turn: record.turn, recall_event_id: record.recallEventId,
    trace_id: record.traceId, job_id: record.jobId, scope_type: record.scope.type, scope_id: record.scope.id,
    created_at: record.createdAt,
  };
}

export function emptyInferenceCostBucket(): InferenceCostBucket {
  return {
    rows: 0, successes: 0, failures: 0, timeouts: 0, skipped: 0, degraded: 0,
    knownTokenRows: 0, unknownTokenRows: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0,
  };
}

export function summarizeInferenceCosts(rows: readonly InferenceCostRecord[]): InferenceCostSummary {
  const byPurpose: Record<string, InferenceCostBucket> = {};
  const byOutcome: Record<string, InferenceCostBucket> = {};
  interface MutableBucket {
    rows: number; successes: number; failures: number; timeouts: number; skipped: number;
    degraded: number; knownTokenRows: number; unknownTokenRows: number; inputTokens: number;
    outputTokens: number; totalTokens: number;
  }
  const mutablePurpose = new Map<string, MutableBucket>();
  const mutableOutcome = new Map<string, MutableBucket>();
  const accumulate = (map: Map<string, MutableBucket>, key: string, row: InferenceCostRecord): void => {
    const bucket = map.get(key) ?? { rows: 0, successes: 0, failures: 0, timeouts: 0, skipped: 0, degraded: 0, knownTokenRows: 0, unknownTokenRows: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    bucket.rows += 1;
    if (row.outcome === 'success') bucket.successes += 1;
    else if (row.outcome === 'failure') bucket.failures += 1;
    else if (row.outcome === 'timeout') bucket.timeouts += 1;
    else if (row.outcome === 'skipped') bucket.skipped += 1;
    else if (row.outcome === 'degraded') bucket.degraded += 1;
    if (row.totalTokens === null && row.inputTokens === null && row.outputTokens === null) bucket.unknownTokenRows += 1;
    else {
      bucket.knownTokenRows += 1;
      bucket.inputTokens += row.inputTokens ?? 0;
      bucket.outputTokens += row.outputTokens ?? 0;
      bucket.totalTokens += row.totalTokens ?? 0;
    }
    map.set(key, bucket);
  };
  for (const row of rows) {
    accumulate(mutablePurpose, row.purpose, row);
    accumulate(mutableOutcome, row.outcome, row);
  }
  for (const [key, value] of mutablePurpose) byPurpose[key] = { ...value };
  for (const [key, value] of mutableOutcome) byOutcome[key] = { ...value };
  let totalTokens = 0;
  let unknownTokenRows = 0;
  let knownTokenRows = 0;
  let failedOrSkippedRows = 0;
  let successRows = 0;
  let failureRows = 0;
  let timeoutRows = 0;
  let skippedRows = 0;
  let degradedRows = 0;
  for (const row of rows) {
    if (row.totalTokens === null && row.inputTokens === null && row.outputTokens === null) unknownTokenRows += 1;
    else { knownTokenRows += 1; totalTokens += row.totalTokens ?? 0; }
    if (row.outcome === 'success') successRows += 1;
    else if (row.outcome === 'failure') failureRows += 1;
    else if (row.outcome === 'timeout') timeoutRows += 1;
    else if (row.outcome === 'skipped') skippedRows += 1;
    else if (row.outcome === 'degraded') degradedRows += 1;
    if (row.outcome === 'failure' || row.outcome === 'timeout' || row.outcome === 'skipped' || row.outcome === 'degraded') failedOrSkippedRows += 1;
  }
  const purposeBuckets = Object.values(byPurpose);
  const sumByPurposeRows = purposeBuckets.reduce((sum, bucket) => sum + bucket.rows, 0);
  const sumByPurposeTokens = purposeBuckets.reduce((sum, bucket) => sum + bucket.totalTokens, 0);
  return {
    totalRows: rows.length, byPurpose, byOutcome, totalTokens, unknownTokenRows, unknownUsageRows: unknownTokenRows,
    knownTokenRows, failedOrSkippedRows, successRows, failureRows, timeoutRows, skippedRows, degradedRows,
    sumByPurposeRows, sumByPurposeTokens, mutuallyExclusive: true,
  };
}
