/** SQLite persistence for recall receipts/use/attribution/credit/counterfactual rows (T04 / #41). */
import type { MemoryLedger } from './ledger.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import type { MemoryScope } from './contracts.ts';
import {
  MEMORY_USE_KINDS, MEMORY_USE_REPORTERS, RECALL_SURFACES,
  type CounterfactualRun, type CounterfactualRunFilter, type CounterfactualRunInput,
  type MemoryCreditFilter, type MemoryCreditMethod, type MemoryCreditRecord, type MemoryCreditSignal,
  type MemoryUseFilter, type MemoryUseKind, type MemoryUseRecord, type MemoryUseReporter,
  type RecallAttribution, type RecallAttributionFilter, type RecallCostFlag,
  type RecallEffectEvidence, type RecallEffectEvidenceLevel, type RecallEffectLabel, type RecallEstimand,
  type RecallCause, type RecallContentTruth, type RecallUseSummary,
  type RecallInjectedItem,
  type RecallReceipt,
  type RecallReceiptFilter,
  type RecallSurface,
} from './recall-credit-contracts.ts';

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value.length === 0) return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}
function toJson(value: unknown): string { return JSON.stringify(value ?? null); }
function nullableNumber(value: unknown): number | null { return typeof value === 'number' && Number.isFinite(value) ? value : null; }
function nullableString(value: unknown): string | null { return typeof value === 'string' && value.length > 0 ? value : null; }
function integerOrNull(value: unknown): number | null { return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null; }

export interface RecallEventRow {
  readonly id: string; readonly task_id: string | null; readonly session_id: string | null;
  readonly turn: number | null; readonly step: number | null; readonly surface: string;
  readonly query_hash: string | null; readonly policy_version: string; readonly injected_json: string;
  readonly rendered_chars: number; readonly budget_chars: number | null;
  readonly scope_type: string; readonly scope_id: string; readonly created_at: string;
}

export interface MemoryUseRow {
  readonly id: string; readonly recall_event_id: string; readonly logical_id: string; readonly version_id: string;
  readonly task_id: string | null; readonly session_id: string | null; readonly turn: number | null;
  readonly step: number | null; readonly use_kind: string; readonly anchor_ref: string | null;
  readonly reporter: string; readonly confidence: number; readonly self_reported: number;
  readonly scope_type: string; readonly scope_id: string; readonly created_at: string;
}

export function memoryUseRowToRecord(row: MemoryUseRow): MemoryUseRecord {
  const kind = (MEMORY_USE_KINDS as readonly string[]).includes(row.use_kind) ? row.use_kind as MemoryUseKind : 'read_expanded';
  const reporter = (MEMORY_USE_REPORTERS as readonly string[]).includes(row.reporter) ? row.reporter as MemoryUseReporter : 'tool';
  return {
    id: row.id, recallEventId: row.recall_event_id, logicalId: row.logical_id, versionId: row.version_id,
    taskId: nullableString(row.task_id), sessionId: nullableString(row.session_id),
    turn: integerOrNull(row.turn), step: integerOrNull(row.step),
    useKind: kind, anchorRef: nullableString(row.anchor_ref), reporter,
    confidence: typeof row.confidence === 'number' && Number.isFinite(row.confidence) ? row.confidence : 1,
    selfReported: Number(row.self_reported) === 1,
    scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
    createdAt: row.created_at,
  };
}

export function normalizeInjectedItem(item: unknown, index: number): RecallInjectedItem | null {
  if (item === null || typeof item !== 'object') return null;
  const raw = item as Record<string, unknown>;
  const logicalId = typeof raw.logicalId === 'string' ? raw.logicalId.trim() : '';
  const versionId = typeof raw.versionId === 'string' ? raw.versionId.trim() : '';
  if (logicalId.length === 0 || versionId.length === 0) return null;
  const recordKind = typeof raw.recordKind === 'string' && raw.recordKind.trim().length > 0 ? raw.recordKind.trim() : null;
  const rank = typeof raw.rank === 'number' && Number.isFinite(raw.rank) ? Math.max(1, Math.trunc(raw.rank)) : index + 1;
  const score = nullableNumber(raw.score);
  const tokens = typeof raw.tokens === 'number' && Number.isFinite(raw.tokens) && raw.tokens >= 0 ? Math.trunc(raw.tokens) : null;
  const region = typeof raw.region === 'string' && raw.region.length > 0 ? raw.region : null;
  const renderedChars = typeof raw.renderedChars === 'number' && Number.isFinite(raw.renderedChars) && raw.renderedChars >= 0 ? Math.trunc(raw.renderedChars) : null;
  return { logicalId, versionId, recordKind, rank, score, tokens, region, renderedChars };
}

export function recallEventRowToRecord(row: RecallEventRow): RecallReceipt {
  const injected = parseJson<readonly RecallInjectedItem[]>(row.injected_json, []);
  return {
    recallEventId: row.id,
    scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
    taskId: nullableString(row.task_id),
    sessionId: nullableString(row.session_id),
    turn: integerOrNull(row.turn),
    step: integerOrNull(row.step),
    surface: (RECALL_SURFACES as readonly string[]).includes(row.surface) ? row.surface as RecallSurface : 'memory_search',
    queryHash: nullableString(row.query_hash),
    policyVersion: row.policy_version,
    injected,
    renderedChars: typeof row.rendered_chars === 'number' ? row.rendered_chars : 0,
    budgetChars: nullableNumber(row.budget_chars),
    createdAt: row.created_at,
  };
}


export interface AttributionRow {
  readonly id: string; readonly task_id: string | null; readonly session_id: string | null;
  readonly turn: number | null; readonly step: number | null; readonly recall_event_id: string;
  readonly logical_id: string; readonly version_id: string; readonly exposure: number;
  readonly use_evidence: string; readonly use_refs_json: string; readonly use_anchors_json: string;
  readonly self_reported_only: number; readonly content_truth: string; readonly effect_json: string;
  readonly effect_label: string; readonly effect_evidence: string; readonly cause: string | null;
  readonly memory_defect: number; readonly usage_issue: number; readonly credit_eligible: number;
  readonly high_confidence: number; readonly confidence: number; readonly weak_update: number;
  readonly soft_signal: string | null; readonly cost_flag_json: string; readonly outcome_ref: string | null;
  readonly independence_key: string; readonly independence: number; readonly execution_context: string;
  readonly counterfactual_run_id: string | null; readonly verification_refs_json: string;
  readonly outcome_class: string | null; readonly method: string; readonly rationale: string;
  readonly scope_type: string; readonly scope_id: string; readonly created_at: string;
}

export function attributionRowToRecord(row: AttributionRow): RecallAttribution {
  const fallbackEffect: RecallEffectEvidence = {
    estimand: 'inclusion', design: 'none', estimate: null, ci: null, delta: null, mde: null, power: null,
    n: null, replayOK: null, resetOK: null, replayFailures: null, usageCoverage: null, itt: true,
    noncompliance: null, instrument: null, exclusionRestriction: null, randomized: null, identified: false,
    causal: false, method: 'none', targetInterpretation: 'τ_inclusion: with/without card inclusion (not do(use))',
  };
  const effect = parseJson<RecallEffectEvidence>(row.effect_json, fallbackEffect);
  const costFlag = parseJson<RecallCostFlag>(row.cost_flag_json, { costFlag: false, tokens: null, exposed: true, observedUse: false });
  const useRefs = parseJson<readonly string[]>(row.use_refs_json, []);
  const anchors = parseJson<readonly string[]>(row.use_anchors_json, []);
  const useEvidence = (row.use_evidence === 'read_expanded' || row.use_evidence === 'cited' || row.use_evidence === 'applied')
    ? row.use_evidence : 'none_observed';
  const useSummary: RecallUseSummary = {
    useEvidence, observedUse: useEvidence !== 'none_observed', useRefs, anchors,
    selfReportedOnly: Number(row.self_reported_only) === 1,
  };
  return {
    id: row.id, scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
    taskId: nullableString(row.task_id), sessionId: nullableString(row.session_id),
    turn: integerOrNull(row.turn), step: integerOrNull(row.step),
    recallEventId: row.recall_event_id, logicalId: row.logical_id, versionId: row.version_id,
    exposure: Number(row.exposure) === 1, use: useSummary,
    contentTruth: (['verified_true', 'verified_false', 'contested', 'unverified'] as readonly string[]).includes(row.content_truth)
      ? row.content_truth as RecallContentTruth : 'unverified',
    effect,
    effectLabel: (['supported', 'misled', 'neutral', 'unknown'] as readonly string[]).includes(row.effect_label)
      ? row.effect_label as RecallEffectLabel : 'unknown',
    effectEvidence: (['none', 'associational', 'evidential', 'interventional'] as readonly string[]).includes(row.effect_evidence)
      ? row.effect_evidence as RecallEffectEvidenceLevel : 'none',
    cause: nullableString(row.cause) as RecallCause | null,
    memoryDefect: Number(row.memory_defect) === 1, usageIssue: Number(row.usage_issue) === 1,
    creditEligible: Number(row.credit_eligible) === 1, highConfidence: Number(row.high_confidence) === 1,
    confidence: typeof row.confidence === 'number' ? row.confidence : 0.5,
    weakUpdate: Number(row.weak_update) === 1,
    softSignal: (['supported', 'misled', 'neutral', 'unknown'] as readonly string[]).includes(row.soft_signal ?? '')
      ? row.soft_signal as RecallEffectLabel : null,
    costFlag, outcomeRef: nullableString(row.outcome_ref), independenceKey: row.independence_key,
    independence: typeof row.independence === 'number' ? row.independence : 1,
    executionContext: row.execution_context === 'offline' ? 'offline' : 'online',
    counterfactualRunId: nullableString(row.counterfactual_run_id),
    verificationRefs: parseJson<readonly string[]>(row.verification_refs_json, []),
    outcomeClass: nullableString(row.outcome_class) as RecallAttribution['outcomeClass'],
    method: row.method, rationale: row.rationale, createdAt: row.created_at,
  };
}

export interface CounterfactualRunRow {
  readonly id: string; readonly target_memory_version: string; readonly task_id: string; readonly checkpoint_ref: string | null;
  readonly harness_version: string; readonly policy_config_hash: string; readonly model_version: string;
  readonly seed: number; readonly replicates: number; readonly reset_ok: number; readonly replay_ok: number;
  readonly replay_failures: number; readonly temperature: number; readonly tool_sandbox: string;
  readonly task_snapshot_hash: string; readonly memory_snapshot_hash: string; readonly outcome_diff: number | null;
  readonly ci_json: string | null; readonly write_frozen: number; readonly estimand: string; readonly design: string;
  readonly effect_evidence: string; readonly causal: number; readonly online_use: string;
  readonly irreversible_actions: number; readonly replay_attempted: number; readonly snapshot_restored: number;
  readonly status: string; readonly scope_type: string; readonly scope_id: string; readonly created_at: string;
}

export function counterfactualRowToRecord(row: CounterfactualRunRow): CounterfactualRun {
  const ci = parseJson<{ low: number; high: number; level: number | null } | null>(row.ci_json, null);
  const designs = ['none', 'observational', 'hard_verification', 'evidential', 'randomized', 'paired_ablation', 'counterfactual', 'interventional'];
  return {
    id: row.id, targetMemoryVersion: row.target_memory_version, taskId: row.task_id,
    checkpointRef: nullableString(row.checkpoint_ref), harnessVersion: row.harness_version,
    policyConfigHash: row.policy_config_hash, modelVersion: row.model_version,
    seed: row.seed, replicates: row.replicates, resetOK: Number(row.reset_ok) === 1,
    replayOK: Number(row.replay_ok) === 1, replayFailures: row.replay_failures,
    temperature: row.temperature, toolSandbox: row.tool_sandbox,
    taskSnapshotHash: row.task_snapshot_hash, memorySnapshotHash: row.memory_snapshot_hash,
    outcomeDiff: nullableNumber(row.outcome_diff), ci,
    writeFrozen: true,
    estimand: (['inclusion', 'matched', 'use'] as readonly string[]).includes(row.estimand) ? row.estimand as RecallEstimand : 'inclusion',
    design: (designs as readonly string[]).includes(row.design) ? row.design as CounterfactualRun['design'] : 'observational',
    effectEvidence: (['none', 'associational', 'evidential', 'interventional', 'observational'] as readonly string[]).includes(row.effect_evidence)
      ? row.effect_evidence as CounterfactualRun['effectEvidence'] : 'observational',
    causal: Number(row.causal) === 1, onlineUse: 'forbidden',
    irreversibleActions: row.irreversible_actions, replayAttempted: Number(row.replay_attempted) === 1,
    snapshotRestored: Number(row.snapshot_restored) === 1, status: row.status,
    scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id }, createdAt: row.created_at,
  };
}


export interface CreditRow {
  readonly id: string; readonly memory_version_id: string; readonly logical_id: string; readonly attribution_id: string;
  readonly outcome_ref: string; readonly task_id: string | null; readonly signal: string; readonly polarity: number;
  readonly weight: number; readonly share: number; readonly independence: number; readonly credit: number;
  readonly attribution_evidence: string; readonly method: string; readonly cause: string | null;
  readonly independence_key: string; readonly shared_credit: number; readonly confidence_reduction: number;
  readonly context: string; readonly rationale: string; readonly scope_type: string; readonly scope_id: string;
  readonly created_at: string;
}

export function creditRowToRecord(row: CreditRow): MemoryCreditRecord {
  const methods = ['interventional-target', 'interventional-coalition', 'use-anchors'];
  return {
    id: row.id, scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
    memoryVersionId: row.memory_version_id, logicalId: row.logical_id, attributionId: row.attribution_id,
    outcomeRef: row.outcome_ref, taskId: nullableString(row.task_id),
    signal: (row.signal === 'supported' || row.signal === 'misled_memory_defect') ? row.signal as MemoryCreditSignal : 'supported',
    polarity: row.polarity < 0 ? -1 : 1,
    weight: row.weight, share: row.share, independence: row.independence, credit: row.credit,
    attributionEvidence: (['none', 'associational', 'evidential', 'interventional'] as readonly string[]).includes(row.attribution_evidence)
      ? row.attribution_evidence as RecallEffectEvidenceLevel : 'none',
    method: (methods as readonly string[]).includes(row.method) ? row.method as MemoryCreditMethod : 'use-anchors',
    cause: nullableString(row.cause) as RecallCause | null,
    independenceKey: row.independence_key, sharedCredit: Number(row.shared_credit) === 1,
    confidenceReduction: row.confidence_reduction, context: row.context === 'offline' ? 'offline' : 'online',
    rationale: row.rationale, createdAt: row.created_at,
  };
}

export class RecallCreditStore {
  private readonly ledger: MemoryLedger;
  constructor(ledger: MemoryLedger) { this.ledger = ledger; }
  private get db() { return getLedgerDatabase(this.ledger); }
  transaction<T>(fn: () => T): T { return this.ledger.transaction(fn); }

  insertRecallEvent(record: RecallReceipt): void {
    this.db.prepare(`INSERT INTO recall_events(
      id, task_id, session_id, turn, step, surface, query_hash, policy_version, injected_json,
      rendered_chars, budget_chars, scope_type, scope_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      record.recallEventId, record.taskId, record.sessionId, record.turn, record.step, record.surface,
      record.queryHash, record.policyVersion, toJson(record.injected), record.renderedChars, record.budgetChars,
      record.scope.type, record.scope.id, record.createdAt,
    );
  }
  getRecallEventRow(id: string): RecallEventRow | undefined {
    return this.db.prepare('SELECT * FROM recall_events WHERE id = ?').get(id) as RecallEventRow | undefined;
  }
  listRecallEventRows(filter: RecallReceiptFilter = {}): RecallEventRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (typeof filter.taskId === 'string') { where.push('task_id = ?'); params.push(filter.taskId); }
    if (typeof filter.sessionId === 'string') { where.push('session_id = ?'); params.push(filter.sessionId); }
    if (typeof filter.turn === 'number' && Number.isFinite(filter.turn)) { where.push('turn = ?'); params.push(Math.trunc(filter.turn)); }
    if (typeof filter.surface === 'string') { where.push('surface = ?'); params.push(filter.surface); }
    const limit = typeof filter.limit === 'number' && Number.isFinite(filter.limit)
      ? Math.min(500, Math.max(1, Math.trunc(filter.limit))) : 200;
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    return this.db.prepare(`SELECT * FROM recall_events ${clause} ORDER BY rowid ASC LIMIT ${limit}`).all(...params) as unknown as RecallEventRow[];
  }

  insertMemoryUse(record: MemoryUseRecord): void {
    this.db.prepare(`INSERT INTO memory_use(
      id, recall_event_id, logical_id, version_id, task_id, session_id, turn, step, use_kind, anchor_ref,
      reporter, confidence, self_reported, scope_type, scope_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      record.id, record.recallEventId, record.logicalId, record.versionId, record.taskId, record.sessionId,
      record.turn, record.step, record.useKind, record.anchorRef, record.reporter, record.confidence,
      record.selfReported ? 1 : 0, record.scope.type, record.scope.id, record.createdAt,
    );
  }
  getMemoryUseRow(id: string): MemoryUseRow | undefined {
    return this.db.prepare('SELECT * FROM memory_use WHERE id = ?').get(id) as MemoryUseRow | undefined;
  }
  findMemoryUseRow(recallEventId: string, logicalId: string, versionId: string, useKind: string, anchorRef: string | null): MemoryUseRow | undefined {
    if (anchorRef === null) {
      return this.db.prepare(`SELECT * FROM memory_use WHERE recall_event_id = ? AND logical_id = ? AND version_id = ? AND use_kind = ? AND anchor_ref IS NULL LIMIT 1`)
        .get(recallEventId, logicalId, versionId, useKind) as MemoryUseRow | undefined;
    }
    return this.db.prepare(`SELECT * FROM memory_use WHERE recall_event_id = ? AND logical_id = ? AND version_id = ? AND use_kind = ? AND anchor_ref = ? LIMIT 1`)
      .get(recallEventId, logicalId, versionId, useKind, anchorRef) as MemoryUseRow | undefined;
  }
  listMemoryUseRows(filter: MemoryUseFilter = {}): MemoryUseRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (typeof filter.recallEventId === 'string') { where.push('recall_event_id = ?'); params.push(filter.recallEventId); }
    if (typeof filter.taskId === 'string') { where.push('task_id = ?'); params.push(filter.taskId); }
    if (typeof filter.sessionId === 'string') { where.push('session_id = ?'); params.push(filter.sessionId); }
    if (typeof filter.turn === 'number' && Number.isFinite(filter.turn)) { where.push('turn = ?'); params.push(Math.trunc(filter.turn)); }
    if (typeof filter.logicalId === 'string') { where.push('logical_id = ?'); params.push(filter.logicalId); }
    if (typeof filter.versionId === 'string') { where.push('version_id = ?'); params.push(filter.versionId); }
    if (typeof filter.useKind === 'string') { where.push('use_kind = ?'); params.push(filter.useKind); }
    const limit = typeof filter.limit === 'number' && Number.isFinite(filter.limit)
      ? Math.min(500, Math.max(1, Math.trunc(filter.limit))) : 200;
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    return this.db.prepare(`SELECT * FROM memory_use ${clause} ORDER BY rowid ASC LIMIT ${limit}`).all(...params) as unknown as MemoryUseRow[];
  }

  insertAttributionRow(row: AttributionRow): void {
    this.db.prepare(`INSERT INTO recall_attributions(
      id, task_id, session_id, turn, step, recall_event_id, logical_id, version_id, exposure,
      use_evidence, use_refs_json, use_anchors_json, self_reported_only, content_truth, effect_json,
      effect_label, effect_evidence, cause, memory_defect, usage_issue, credit_eligible, high_confidence,
      confidence, weak_update, soft_signal, cost_flag_json, outcome_ref, independence_key, independence,
      execution_context, counterfactual_run_id, verification_refs_json, outcome_class, method, rationale,
      scope_type, scope_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        row.id, row.task_id, row.session_id, row.turn, row.step, row.recall_event_id, row.logical_id,
        row.version_id, row.exposure, row.use_evidence, row.use_refs_json, row.use_anchors_json,
        row.self_reported_only, row.content_truth, row.effect_json, row.effect_label, row.effect_evidence,
        row.cause, row.memory_defect, row.usage_issue, row.credit_eligible, row.high_confidence, row.confidence,
        row.weak_update, row.soft_signal, row.cost_flag_json, row.outcome_ref, row.independence_key,
        row.independence, row.execution_context, row.counterfactual_run_id, row.verification_refs_json,
        row.outcome_class, row.method, row.rationale, row.scope_type, row.scope_id, row.created_at,
      );
  }
  getAttributionRow(id: string): AttributionRow | undefined {
    return this.db.prepare('SELECT * FROM recall_attributions WHERE id = ?').get(id) as AttributionRow | undefined;
  }
  listAttributionRows(filter: RecallAttributionFilter = {}): AttributionRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (typeof filter.recallEventId === 'string') { where.push('recall_event_id = ?'); params.push(filter.recallEventId); }
    if (typeof filter.taskId === 'string') { where.push('task_id = ?'); params.push(filter.taskId); }
    if (typeof filter.sessionId === 'string') { where.push('session_id = ?'); params.push(filter.sessionId); }
    if (typeof filter.logicalId === 'string') { where.push('logical_id = ?'); params.push(filter.logicalId); }
    if (typeof filter.memoryVersionId === 'string') { where.push('version_id = ?'); params.push(filter.memoryVersionId); }
    if (typeof filter.versionId === 'string') { where.push('version_id = ?'); params.push(filter.versionId); }
    if (typeof filter.outcomeRef === 'string') { where.push('outcome_ref = ?'); params.push(filter.outcomeRef); }
    if (typeof filter.effectLabel === 'string') { where.push('effect_label = ?'); params.push(filter.effectLabel); }
    if (typeof filter.effectEvidence === 'string') { where.push('effect_evidence = ?'); params.push(filter.effectEvidence); }
    if (typeof filter.executionContext === 'string') { where.push('execution_context = ?'); params.push(filter.executionContext); }
    const limit = typeof filter.limit === 'number' && Number.isFinite(filter.limit)
      ? Math.min(1000, Math.max(1, Math.trunc(filter.limit))) : 500;
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    return this.db.prepare(`SELECT * FROM recall_attributions ${clause} ORDER BY rowid ASC LIMIT ${limit}`).all(...params) as unknown as AttributionRow[];
  }

  insertCounterfactualRun(row: CounterfactualRunRow): void {
    this.db.prepare(`INSERT INTO counterfactual_runs(
      id, target_memory_version, task_id, checkpoint_ref, harness_version, policy_config_hash, model_version,
      seed, replicates, reset_ok, replay_ok, replay_failures, temperature, tool_sandbox, task_snapshot_hash,
      memory_snapshot_hash, outcome_diff, ci_json, write_frozen, estimand, design, effect_evidence, causal,
      online_use, irreversible_actions, replay_attempted, snapshot_restored, status, scope_type, scope_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        row.id, row.target_memory_version, row.task_id, row.checkpoint_ref, row.harness_version,
        row.policy_config_hash, row.model_version, row.seed, row.replicates, row.reset_ok, row.replay_ok,
        row.replay_failures, row.temperature, row.tool_sandbox, row.task_snapshot_hash, row.memory_snapshot_hash,
        row.outcome_diff, row.ci_json, row.write_frozen, row.estimand, row.design, row.effect_evidence, row.causal,
        row.online_use, row.irreversible_actions, row.replay_attempted, row.snapshot_restored, row.status,
        row.scope_type, row.scope_id, row.created_at,
      );
  }
  listCounterfactualRunRows(filter: CounterfactualRunFilter = {}): CounterfactualRunRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (typeof filter.targetMemoryVersion === 'string') { where.push('target_memory_version = ?'); params.push(filter.targetMemoryVersion); }
    if (typeof filter.taskId === 'string') { where.push('task_id = ?'); params.push(filter.taskId); }
    const limit = typeof filter.limit === 'number' && Number.isFinite(filter.limit)
      ? Math.min(500, Math.max(1, Math.trunc(filter.limit))) : 200;
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    return this.db.prepare(`SELECT * FROM counterfactual_runs ${clause} ORDER BY rowid ASC LIMIT ${limit}`).all(...params) as unknown as CounterfactualRunRow[];
  }

  insertCreditRow(row: CreditRow): void {
    this.db.prepare(`INSERT INTO memory_credit(
      id, memory_version_id, logical_id, attribution_id, outcome_ref, task_id, signal, polarity, weight, share,
      independence, credit, attribution_evidence, method, cause, independence_key, shared_credit,
      confidence_reduction, context, rationale, scope_type, scope_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        row.id, row.memory_version_id, row.logical_id, row.attribution_id, row.outcome_ref, row.task_id,
        row.signal, row.polarity, row.weight, row.share, row.independence, row.credit, row.attribution_evidence,
        row.method, row.cause, row.independence_key, row.shared_credit, row.confidence_reduction, row.context,
        row.rationale, row.scope_type, row.scope_id, row.created_at,
      );
  }
  listCreditRows(filter: MemoryCreditFilter = {}): CreditRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (typeof filter.memoryVersionId === 'string') { where.push('memory_version_id = ?'); params.push(filter.memoryVersionId); }
    if (typeof filter.logicalId === 'string') { where.push('logical_id = ?'); params.push(filter.logicalId); }
    if (typeof filter.outcomeRef === 'string') { where.push('outcome_ref = ?'); params.push(filter.outcomeRef); }
    if (typeof filter.taskId === 'string') { where.push('task_id = ?'); params.push(filter.taskId); }
    if (typeof filter.context === 'string') { where.push('context = ?'); params.push(filter.context); }
    const limit = typeof filter.limit === 'number' && Number.isFinite(filter.limit)
      ? Math.min(1000, Math.max(1, Math.trunc(filter.limit))) : 500;
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    return this.db.prepare(`SELECT * FROM memory_credit ${clause} ORDER BY rowid ASC LIMIT ${limit}`).all(...params) as unknown as CreditRow[];
  }
}
