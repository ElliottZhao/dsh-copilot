/** SQLite persistence and row mapping for reflection_episodes (T05 / #42). */
import type { MemoryLedger } from './ledger.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import type { MemoryScope } from './contracts.ts';
import {
  REFLECTION_BUDGETS, REFLECTION_MODES, REFLECTION_STATUSES, REFLECTION_TRIGGER_KINDS,
  type ReflectionBudget, type ReflectionBudgetUsage, type ReflectionCitation, type ReflectionEpisode,
  type ReflectionEpisodeFilter, type ReflectionMemoryEffect, type ReflectionMode, type ReflectionReport,
  type ReflectionReport as Report, type ReflectionStatus, type ReflectionTriggerKind, type ReflectionUsage,
} from './reflection-contracts.ts';

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value.length === 0) return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}
function toJson(value: unknown): string { return JSON.stringify(value ?? null); }
function nullableString(value: unknown): string | null { return typeof value === 'string' && value.length > 0 ? value : null; }
function nullableNumber(value: unknown): number | null { return typeof value === 'number' && Number.isFinite(value) ? value : null; }
function integerOrNull(value: unknown): number | null { return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null; }

export interface ReflectionEpisodeRow {
  readonly id: string; readonly scope_type: string; readonly scope_id: string;
  readonly task_id: string | null; readonly session_id: string | null; readonly turn: number | null;
  readonly trigger_kind: string; readonly trigger_ref: string; readonly mode: string; readonly task_ref: string | null;
  readonly query_hash: string | null; readonly generator_version: string; readonly policy_version: string;
  readonly status: string; readonly attempts: number; readonly max_attempts: number; readonly next_attempt_at: string | null;
  readonly budget_level: string; readonly budget_tokens: number | null; readonly budget_used_json: string | null;
  readonly error_code: string | null; readonly degraded_json: string; readonly input_hash: string;
  readonly expected: string | null; readonly observed: string | null; readonly discrepancy: string | null;
  readonly attribution_json: string; readonly recall_event_ids_json: string; readonly outcome_refs_json: string;
  readonly produced_candidate_refs_json: string; readonly source_refs_json: string; readonly report_json: string | null;
  readonly citations_json: string; readonly synthesis: string | null; readonly model: string | null;
  readonly uncertainties_json: string; readonly suggested_reads_json: string;
  readonly provider: string | null; readonly usage_json: string; readonly latency_ms: number | null;
  readonly job_id: string | null; readonly sensitivity: string; readonly retention_policy: string;
  readonly created_at: string; readonly updated_at: string; readonly completed_at: string | null;
}

function defaultUsage(): ReflectionUsage {
  return { inputTokens: null, outputTokens: null, totalTokens: null, source: null };
}

export function reflectionEpisodeRowToRecord(row: ReflectionEpisodeRow): ReflectionEpisode {
  const scope: MemoryScope = { type: row.scope_type as MemoryScope['type'], id: row.scope_id };
  const usageRaw = parseJson<Partial<ReflectionUsage>>(row.usage_json, {});
  const usage: ReflectionUsage = {
    inputTokens: nullableNumber(usageRaw.inputTokens), outputTokens: nullableNumber(usageRaw.outputTokens),
    totalTokens: nullableNumber(usageRaw.totalTokens), source: nullableString(usageRaw.source),
  };
  const budgetLevel = (REFLECTION_BUDGETS as readonly string[]).includes(row.budget_level) ? row.budget_level as ReflectionBudget : 'low';
  const status = (REFLECTION_STATUSES as readonly string[]).includes(row.status) ? row.status as ReflectionStatus : 'failed';
  const trigger = (REFLECTION_TRIGGER_KINDS as readonly string[]).includes(row.trigger_kind)
    ? row.trigger_kind as ReflectionTriggerKind : 'manual';
  const mode = (REFLECTION_MODES as readonly string[]).includes(row.mode) ? row.mode as ReflectionMode : 'automatic';
  const reportRaw = parseJson<ReflectionReport | null>(row.report_json, null);
  const report: Report | null = reportRaw !== null && typeof reportRaw === 'object' ? reportRaw : null;
  return {
    id: row.id, scope, taskId: nullableString(row.task_id), sessionId: nullableString(row.session_id),
    turn: integerOrNull(row.turn), trigger, triggerRef: row.trigger_ref, mode, taskRef: nullableString(row.task_ref),
    queryHash: nullableString(row.query_hash), generatorVersion: row.generator_version, policyVersion: row.policy_version,
    status, attempts: Number.isFinite(row.attempts) ? row.attempts : 0,
    maxAttempts: Number.isFinite(row.max_attempts) ? row.max_attempts : 3,
    nextAttemptAt: nullableString(row.next_attempt_at), errorCode: nullableString(row.error_code),
    budgetLevel, budgetTokens: integerOrNull(row.budget_tokens),
    budgetUsed: parseJson<ReflectionBudgetUsage | null>(row.budget_used_json, null),
    inputHash: row.input_hash, expected: nullableString(row.expected), observed: nullableString(row.observed),
    discrepancy: nullableString(row.discrepancy),
    attribution: parseJson<readonly ReflectionMemoryEffect[]>(row.attribution_json, []),
    recallEventIds: parseJson<readonly string[]>(row.recall_event_ids_json, []),
    outcomeRefs: parseJson<readonly string[]>(row.outcome_refs_json, []),
    producedCandidateRefs: parseJson<readonly string[]>(row.produced_candidate_refs_json, []),
    sourceRefs: parseJson<readonly string[]>(row.source_refs_json, []),
    report,
    citations: parseJson<readonly ReflectionCitation[]>(row.citations_json, []),
    uncertainties: parseJson<readonly string[]>(row.uncertainties_json, []),
    suggestedReads: parseJson<readonly string[]>(row.suggested_reads_json, []),
    synthesis: nullableString(row.synthesis),
    degraded: parseJson<readonly string[]>(row.degraded_json, []),
    model: nullableString(row.model), provider: nullableString(row.provider), usage,
    latencyMs: nullableNumber(row.latency_ms), jobId: nullableString(row.job_id),
    sensitivity: row.sensitivity, retentionPolicy: row.retention_policy,
    createdAt: row.created_at, updatedAt: row.updated_at, completedAt: nullableString(row.completed_at),
  };
}

export function reflectionEpisodeToRow(record: ReflectionEpisode): ReflectionEpisodeRow {
  return {
    id: record.id, scope_type: record.scope.type, scope_id: record.scope.id,
    task_id: record.taskId, session_id: record.sessionId, turn: record.turn,
    trigger_kind: record.trigger, trigger_ref: record.triggerRef, mode: record.mode, task_ref: record.taskRef,
    query_hash: record.queryHash, generator_version: record.generatorVersion, policy_version: record.policyVersion,
    status: record.status, attempts: record.attempts, max_attempts: record.maxAttempts,
    next_attempt_at: record.nextAttemptAt, budget_level: record.budgetLevel, budget_tokens: record.budgetTokens,
    budget_used_json: record.budgetUsed === null ? null : toJson(record.budgetUsed), error_code: record.errorCode,
    degraded_json: toJson(record.degraded), input_hash: record.inputHash,
    expected: record.expected, observed: record.observed, discrepancy: record.discrepancy,
    attribution_json: toJson(record.attribution), recall_event_ids_json: toJson(record.recallEventIds),
    outcome_refs_json: toJson(record.outcomeRefs), produced_candidate_refs_json: toJson(record.producedCandidateRefs),
    source_refs_json: toJson(record.sourceRefs), report_json: record.report === null ? null : toJson(record.report),
    citations_json: toJson(record.citations), synthesis: record.synthesis,
    uncertainties_json: toJson(record.uncertainties), suggested_reads_json: toJson(record.suggestedReads),
    model: record.model, provider: record.provider,
    usage_json: toJson(record.usage ?? defaultUsage()), latency_ms: record.latencyMs, job_id: record.jobId,
    sensitivity: record.sensitivity, retention_policy: record.retentionPolicy,
    created_at: record.createdAt, updated_at: record.updatedAt, completed_at: record.completedAt,
  };
}

export class ReflectionStore {
  private readonly ledger: MemoryLedger;
  constructor(ledger: MemoryLedger) { this.ledger = ledger; }
  private get db() { return getLedgerDatabase(this.ledger); }
  transaction<T>(fn: () => T): T { return this.ledger.transaction(fn); }

  insert(record: ReflectionEpisode): void {
    const row = reflectionEpisodeToRow(record);
    this.db.prepare(`INSERT INTO reflection_episodes(
      id, scope_type, scope_id, task_id, session_id, turn, trigger_kind, trigger_ref, mode, task_ref, query_hash,
      generator_version, policy_version, status, attempts, max_attempts, next_attempt_at, budget_level, budget_tokens,
      budget_used_json, error_code, degraded_json, input_hash, expected, observed, discrepancy, attribution_json,
      recall_event_ids_json, outcome_refs_json, produced_candidate_refs_json, source_refs_json, report_json,
      citations_json, uncertainties_json, suggested_reads_json, synthesis, model, provider, usage_json, latency_ms, job_id, sensitivity, retention_policy,
      created_at, updated_at, completed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.scope_type, row.scope_id, row.task_id, row.session_id, row.turn, row.trigger_kind, row.trigger_ref,
      row.mode, row.task_ref, row.query_hash, row.generator_version, row.policy_version, row.status, row.attempts,
      row.max_attempts, row.next_attempt_at, row.budget_level, row.budget_tokens, row.budget_used_json, row.error_code,
      row.degraded_json, row.input_hash, row.expected, row.observed, row.discrepancy, row.attribution_json,
      row.recall_event_ids_json, row.outcome_refs_json, row.produced_candidate_refs_json, row.source_refs_json,
      row.report_json, row.citations_json, row.uncertainties_json, row.suggested_reads_json, row.synthesis, row.model, row.provider, row.usage_json, row.latency_ms,
      row.job_id, row.sensitivity, row.retention_policy, row.created_at, row.updated_at, row.completed_at,
    );
  }

  update(record: ReflectionEpisode): void {
    const row = reflectionEpisodeToRow(record);
    this.db.prepare(`UPDATE reflection_episodes SET
      scope_type = ?, scope_id = ?, task_id = ?, session_id = ?, turn = ?, trigger_kind = ?, trigger_ref = ?, mode = ?,
      task_ref = ?, query_hash = ?, generator_version = ?, policy_version = ?, status = ?, attempts = ?, max_attempts = ?,
      next_attempt_at = ?, budget_level = ?, budget_tokens = ?, budget_used_json = ?, error_code = ?, degraded_json = ?,
      input_hash = ?, expected = ?, observed = ?, discrepancy = ?, attribution_json = ?, recall_event_ids_json = ?,
      outcome_refs_json = ?, produced_candidate_refs_json = ?, source_refs_json = ?, report_json = ?, citations_json = ?,
      uncertainties_json = ?, suggested_reads_json = ?,
      synthesis = ?, model = ?, provider = ?, usage_json = ?, latency_ms = ?, job_id = ?, sensitivity = ?,
      retention_policy = ?, created_at = ?, updated_at = ?, completed_at = ?
      WHERE id = ?`).run(
      row.scope_type, row.scope_id, row.task_id, row.session_id, row.turn, row.trigger_kind, row.trigger_ref, row.mode,
      row.task_ref, row.query_hash, row.generator_version, row.policy_version, row.status, row.attempts, row.max_attempts,
      row.next_attempt_at, row.budget_level, row.budget_tokens, row.budget_used_json, row.error_code, row.degraded_json,
      row.input_hash, row.expected, row.observed, row.discrepancy, row.attribution_json, row.recall_event_ids_json,
      row.outcome_refs_json, row.produced_candidate_refs_json, row.source_refs_json, row.report_json, row.citations_json,
      row.uncertainties_json, row.suggested_reads_json,
      row.synthesis, row.model, row.provider, row.usage_json, row.latency_ms, row.job_id, row.sensitivity,
      row.retention_policy, row.created_at, row.updated_at, row.completed_at, row.id,
    );
  }

  get(id: string): ReflectionEpisode | undefined {
    const row = this.db.prepare('SELECT * FROM reflection_episodes WHERE id = ?').get(id) as ReflectionEpisodeRow | undefined;
    return row === undefined ? undefined : reflectionEpisodeRowToRecord(row);
  }

  getByTrigger(triggerRef: string, generatorVersion: string): ReflectionEpisode | undefined {
    const row = this.db.prepare('SELECT * FROM reflection_episodes WHERE trigger_ref = ? AND generator_version = ?')
      .get(triggerRef, generatorVersion) as ReflectionEpisodeRow | undefined;
    return row === undefined ? undefined : reflectionEpisodeRowToRecord(row);
  }

  getByJobId(jobId: string): ReflectionEpisode | undefined {
    const row = this.db.prepare('SELECT * FROM reflection_episodes WHERE job_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(jobId) as ReflectionEpisodeRow | undefined;
    return row === undefined ? undefined : reflectionEpisodeRowToRecord(row);
  }

  list(filter: ReflectionEpisodeFilter = {}): ReflectionEpisode[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.taskId !== undefined) { where.push('task_id = ?'); params.push(filter.taskId); }
    if (filter.sessionId !== undefined) { where.push('session_id = ?'); params.push(filter.sessionId); }
    if (filter.trigger !== undefined) { where.push('trigger_kind = ?'); params.push(filter.trigger); }
    if (filter.mode !== undefined) { where.push('mode = ?'); params.push(filter.mode); }
    if (filter.status !== undefined) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      if (statuses.length > 0) {
        where.push('status IN (' + statuses.map(() => '?').join(', ') + ')');
        params.push(...statuses);
      }
    }
    if (filter.scope !== undefined) {
      where.push('scope_type = ?', 'scope_id = ?'); params.push(filter.scope.type, filter.scope.id);
    }
    const limit = typeof filter.limit === 'number' && Number.isFinite(filter.limit)
      ? Math.min(1000, Math.max(1, Math.trunc(filter.limit))) : 200;
    const sql = 'SELECT * FROM reflection_episodes' + (where.length > 0 ? ' WHERE ' + where.join(' AND ') : '')
      + ' ORDER BY created_at ASC, rowid ASC LIMIT ' + limit;
    return (this.db.prepare(sql).all(...params) as unknown as ReflectionEpisodeRow[]).map(reflectionEpisodeRowToRecord);
  }
}
