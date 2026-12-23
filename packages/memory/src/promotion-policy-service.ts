/** T06 promotion policy engine: evidence ladder, policy decisions, autonomy budget and legacy migration. */
import { MemoryError, type MemoryScope, type MemoryScopeInput } from './contracts.ts';
import { hashText } from './safety.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import type { MemoryLedger } from './ledger.ts';
import {
  getRecordHeader,
  getRecordVersionRow,
  recordRowToContextRecord,
  type MemoryRecordVersionRow,
} from './memory-record-store.ts';
import type { ContextMemoryRecord, MemoryEvidenceTier, MemoryGovernance, MemoryValidity } from './record-contracts.ts';
import {
  DEFAULT_AUTONOMY_BASE_PROMOTION_QUOTA,
  DEFAULT_AUTONOMY_CONSECUTIVE_LOW_WINDOWS_LIMIT,
  DEFAULT_AUTONOMY_RELIABILITY_THRESHOLD,
  DEFAULT_MIN_INDEPENDENT_EVIDENCE_FOR_ESTABLISHED,
  DEFAULT_MIN_INDEPENDENT_EVIDENCE_FOR_PROVISIONAL,
  DEFAULT_MIN_INDEPENDENT_VERIFICATION_PATHS,
  DEFAULT_NEGATIVE_EVIDENCE_RETIRE_THRESHOLD,
  POLICY_DECISION_CODES,
  PROMOTION_EVIDENCE_KINDS,
  PROMOTION_POLICY_ENGINE_ACTOR,
  PROMOTION_POLICY_GENERATOR_VERSION,
  PROMOTION_POLICY_VERSION,
  type AutonomyState,
  type AutonomyStateInput,
  type LegacyPolicyAudit,
  type LegacyPolicyMigrationReport,
  type PolicyDecision,
  type PolicyDecisionFilter,
  type PolicyDecisionKind,
  type PolicyEvidenceFilter,
  type PolicyState,
  type PromotionEvidenceKind,
  type PromotionEvidenceRecord,
  type VerificationEvidenceInput,
  type VerificationEvidenceResult,
} from './promotion-policy-contracts.ts';
import { nowIso } from './service-utils.ts';
import { AUTONOMY_BUDGET_R0_CONFIG } from './autonomy-budget.ts';
import {
  CONFLICT_POLICY_ENGINE_WRITER,
  CONFLICT_POLICY_VERSION,
  type ConflictCase,
  type ConflictCaseListOptions,
  type ConflictResolution,
  type ConflictType,
  type ConflictOutcome,
  type ConflictRelation,
  type PolicyConflictRecordInput,
  type PolicyConflictRecordResult,
} from './entities-conflicts-contracts.ts';

/** Host seam used by the promotion policy collaborators (MemoryService satisfies it structurally). */
export interface PromotionPolicyHost {
  readonly clock: () => Date;
  readonly config: { readonly neverAsk: boolean };
  newId(prefix: string): string;
  requireLedger(): MemoryLedger;
}

interface PromotionEvidenceRow {
  readonly id: string;
  readonly memory_version_id: string;
  readonly logical_id: string;
  readonly evidence_kind: string;
  readonly independence_key: string;
  readonly coverage_path: string;
  readonly hard_verified: number;
  readonly soft: number;
  readonly judge_only: number;
  readonly inferred_criteria: number;
  readonly source_ref: string | null;
  readonly outcome_ref: string | null;
  readonly task_id: string | null;
  readonly note: string | null;
  readonly dedupe_key: string;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly created_at: string;
}

interface PolicyDecisionRow {
  readonly id: string;
  readonly decision_kind: string;
  readonly decision_code: string;
  readonly applied: number;
  readonly policy_version: string;
  readonly decided_by: string;
  readonly logical_id: string | null;
  readonly memory_version_id: string | null;
  readonly from_version_id: string | null;
  readonly to_version_id: string | null;
  readonly from_evidence_tier: string | null;
  readonly to_evidence_tier: string | null;
  readonly from_governance: string | null;
  readonly to_governance: string | null;
  readonly from_validity: string | null;
  readonly to_validity: string | null;
  readonly trigger_kind: string;
  readonly trigger_ref: string | null;
  readonly evidence_refs_json: string;
  readonly reason: string;
  readonly pinned_protected: number;
  readonly autonomy_scale: number | null;
  readonly scope_type: string | null;
  readonly scope_id: string | null;
  readonly created_at: string;
}

interface AutonomyStateRow {
  readonly scope_type: string;
  readonly scope_id: string;
  readonly source: string;
  readonly autonomy_scale: number;
  readonly reliability_lcb: number | null;
  readonly harm_rate: number | null;
  readonly freeze_factor: number | null;
  readonly consecutive_low_windows: number;
  readonly suspended: number;
  readonly window_key: string | null;
  readonly promotions_used: number;
  readonly policy_version: string;
  readonly updated_at: string;
}

interface LegacyAuditRow {
  readonly id: string;
  readonly commitment_id: string;
  readonly legacy_status: string;
  readonly mapped_evidence_tier: string;
  readonly mapped_governance: string;
  readonly mapped_validity: string;
  readonly requires_user_confirmation: number;
  readonly audit_revision_count: number;
  readonly policy_version: string;
  readonly migrated_at: string;
}

const MAX_REF_CHARS = 512;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function optionalString(value: unknown, name: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new MemoryError('MEMORY_INVALID_INPUT', name + ' must be a string when supplied');
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > MAX_REF_CHARS) throw new MemoryError('MEMORY_INVALID_INPUT', name + ' exceeds the bounded length');
  return trimmed;
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > MAX_REF_CHARS) {
    throw new MemoryError('MEMORY_INVALID_INPUT', name + ' must be a non-empty bounded string');
  }
  return value.trim();
}

function evidenceRowToRecord(row: PromotionEvidenceRow): PromotionEvidenceRecord {
  return {
    id: row.id,
    memoryVersionId: row.memory_version_id,
    logicalId: row.logical_id,
    kind: row.evidence_kind as PromotionEvidenceKind,
    independenceKey: row.independence_key,
    coveragePath: row.coverage_path,
    hardVerified: row.hard_verified === 1,
    soft: row.soft === 1,
    judgeOnly: row.judge_only === 1,
    inferredCriteria: row.inferred_criteria === 1,
    sourceRef: row.source_ref,
    outcomeRef: row.outcome_ref,
    taskId: row.task_id,
    note: row.note,
    scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
    createdAt: row.created_at,
  };
}

function policyDecisionRowToRecord(row: PolicyDecisionRow): PolicyDecision {
  let evidenceRefs: readonly string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.evidence_refs_json);
    if (Array.isArray(parsed)) evidenceRefs = parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch { /* malformed audit json */ }
  return {
    id: row.id,
    kind: row.decision_kind as PolicyDecisionKind,
    decisionCode: row.decision_code,
    applied: row.applied === 1,
    policyVersion: row.policy_version,
    decidedBy: row.decided_by,
    logicalId: row.logical_id,
    memoryVersionId: row.memory_version_id,
    fromVersionId: row.from_version_id,
    toVersionId: row.to_version_id,
    fromEvidenceTier: row.from_evidence_tier as MemoryEvidenceTier | null,
    toEvidenceTier: row.to_evidence_tier as MemoryEvidenceTier | null,
    fromGovernance: row.from_governance as MemoryGovernance | null,
    toGovernance: row.to_governance as MemoryGovernance | null,
    fromValidity: row.from_validity as MemoryValidity | null,
    toValidity: row.to_validity as MemoryValidity | null,
    triggerKind: row.trigger_kind,
    triggerRef: row.trigger_ref,
    evidenceRefs,
    reason: row.reason,
    pinnedProtected: row.pinned_protected === 1,
    autonomyScale: row.autonomy_scale,
    scope: row.scope_type === null || row.scope_id === null ? null : { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
    createdAt: row.created_at,
  };
}

export interface InsertPolicyDecisionInput {
  readonly kind: PolicyDecisionKind;
  readonly decisionCode: string;
  readonly applied: boolean;
  readonly policyVersion?: string | undefined;
  readonly logicalId?: string | null | undefined;
  readonly memoryVersionId?: string | null | undefined;
  readonly fromVersionId?: string | null | undefined;
  readonly toVersionId?: string | null | undefined;
  readonly fromEvidenceTier?: MemoryEvidenceTier | null | undefined;
  readonly toEvidenceTier?: MemoryEvidenceTier | null | undefined;
  readonly fromGovernance?: MemoryGovernance | null | undefined;
  readonly toGovernance?: MemoryGovernance | null | undefined;
  readonly fromValidity?: MemoryValidity | null | undefined;
  readonly toValidity?: MemoryValidity | null | undefined;
  readonly triggerKind: string;
  readonly triggerRef?: string | null | undefined;
  readonly evidenceRefs?: readonly string[] | undefined;
  readonly reason: string;
  readonly pinnedProtected?: boolean | undefined;
  readonly autonomyScale?: number | null | undefined;
  readonly scope?: MemoryScope | null | undefined;
}

/** Write one immutable policy decision audit row. This is the single write path for state changes. */
export function insertPolicyDecision(host: PromotionPolicyHost, input: InsertPolicyDecisionInput): PolicyDecision {
  const ledger = host.requireLedger();
  const db = getLedgerDatabase(ledger);
  const now = nowIso(host.clock);
  const id = host.newId('pdec');
  db.prepare(`INSERT INTO policy_decisions(
    id, decision_kind, decision_code, applied, policy_version, decided_by, logical_id, memory_version_id,
    from_version_id, to_version_id, from_evidence_tier, to_evidence_tier, from_governance, to_governance,
    from_validity, to_validity, trigger_kind, trigger_ref, evidence_refs_json, reason, pinned_protected,
    autonomy_scale, scope_type, scope_id, created_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, input.kind, input.decisionCode, input.applied ? 1 : 0, input.policyVersion ?? PROMOTION_POLICY_VERSION,
    PROMOTION_POLICY_ENGINE_ACTOR, input.logicalId ?? null, input.memoryVersionId ?? null,
    input.fromVersionId ?? null, input.toVersionId ?? null, input.fromEvidenceTier ?? null, input.toEvidenceTier ?? null,
    input.fromGovernance ?? null, input.toGovernance ?? null, input.fromValidity ?? null, input.toValidity ?? null,
    input.triggerKind, input.triggerRef ?? null, JSON.stringify(input.evidenceRefs ?? []), input.reason,
    input.pinnedProtected === true ? 1 : 0, input.autonomyScale ?? null,
    input.scope?.type ?? null, input.scope?.id ?? null, now,
  );
  const row = db.prepare('SELECT * FROM policy_decisions WHERE id = ?').get(id) as unknown as PolicyDecisionRow;
  return policyDecisionRowToRecord(row);
}

export function listPolicyDecisions(host: PromotionPolicyHost, filter: PolicyDecisionFilter = {}): readonly PolicyDecision[] {
  const db = getLedgerDatabase(host.requireLedger());
  const where: string[] = [];
  const args: unknown[] = [];
  if (filter.kind !== undefined) { where.push('decision_kind = ?'); args.push(filter.kind); }
  if (filter.decisionCode !== undefined) { where.push('decision_code = ?'); args.push(filter.decisionCode); }
  if (filter.logicalId !== undefined) { where.push('logical_id = ?'); args.push(filter.logicalId); }
  if (filter.memoryVersionId !== undefined) { where.push('memory_version_id = ?'); args.push(filter.memoryVersionId); }
  if (filter.triggerKind !== undefined) { where.push('trigger_kind = ?'); args.push(filter.triggerKind); }
  if (filter.scope !== undefined) {
    const scope = normalizeAutonomyScope(filter.scope);
    where.push('scope_type = ? AND scope_id = ?'); args.push(scope.type, scope.id);
  }
  if (filter.applied !== undefined) { where.push('applied = ?'); args.push(filter.applied ? 1 : 0); }
  const limit = typeof filter.limit === 'number' && Number.isFinite(filter.limit) && filter.limit > 0 ? Math.min(1000, Math.trunc(filter.limit)) : 200;
  const clause = where.length === 0 ? '' : ' WHERE ' + where.join(' AND ');
  const rows = db.prepare('SELECT * FROM policy_decisions' + clause + ' ORDER BY created_at DESC, rowid DESC LIMIT ?').all(...args, limit) as unknown as PolicyDecisionRow[];
  return rows.map(policyDecisionRowToRecord);
}

export function listPolicyEvidence(host: PromotionPolicyHost, filter: PolicyEvidenceFilter = {}): readonly PromotionEvidenceRecord[] {
  const db = getLedgerDatabase(host.requireLedger());
  const where: string[] = [];
  const args: unknown[] = [];
  if (filter.memoryVersionId !== undefined) { where.push('memory_version_id = ?'); args.push(filter.memoryVersionId); }
  if (filter.logicalId !== undefined) { where.push('logical_id = ?'); args.push(filter.logicalId); }
  if (filter.kind !== undefined) { where.push('evidence_kind = ?'); args.push(filter.kind); }
  const limit = typeof filter.limit === 'number' && Number.isFinite(filter.limit) && filter.limit > 0 ? Math.min(1000, Math.trunc(filter.limit)) : 500;
  const clause = where.length === 0 ? '' : ' WHERE ' + where.join(' AND ');
  const rows = db.prepare('SELECT * FROM promotion_evidence' + clause + ' ORDER BY created_at ASC, rowid ASC LIMIT ?').all(...args, limit) as unknown as PromotionEvidenceRow[];
  return rows.map(evidenceRowToRecord);
}

interface PolicyCounts {
  readonly verificationPaths: number;
  readonly independentEvidenceKeys: number;
  readonly reuseSuccesses: number;
  readonly negativeEvidence: number;
  readonly legacyActivations: number;
}

function readCounts(db: ReturnType<typeof getLedgerDatabase>, logicalId: string): PolicyCounts {
  const rows = db.prepare('SELECT * FROM promotion_evidence WHERE logical_id = ?').all(logicalId) as unknown as PromotionEvidenceRow[];
  const strong = rows.filter((row) => row.soft === 0 && row.judge_only === 0 && row.inferred_criteria === 0);
  const verificationPaths = new Set(strong.filter((row) => row.evidence_kind === 'verification_pass').map((row) => row.coverage_path)).size;
  const independentEvidenceKeys = new Set(strong.filter((row) => row.evidence_kind === 'independent_evidence').map((row) => row.independence_key)).size;
  const reuseSuccesses = new Set(strong.filter((row) => row.evidence_kind === 'reuse_success').map((row) => row.independence_key)).size;
  const negativeEvidence = new Set(strong.filter((row) => row.evidence_kind === 'verification_failure' || row.evidence_kind === 'counterexample' || row.evidence_kind === 'negative_evidence' || row.evidence_kind === 'user_correction').map((row) => row.independence_key)).size;
  const legacyActivations = new Set(strong.filter((row) => row.evidence_kind === 'legacy_activation').map((row) => row.independence_key)).size;
  return { verificationPaths, independentEvidenceKeys, reuseSuccesses, negativeEvidence, legacyActivations };
}

function latestRecord(db: ReturnType<typeof getLedgerDatabase>, logicalId: string, now: string): ContextMemoryRecord {
  const row = db.prepare('SELECT * FROM memory_record_versions WHERE logical_id = ? ORDER BY version DESC LIMIT 1').get(logicalId) as unknown as MemoryRecordVersionRow | undefined;
  if (row === undefined) throw new MemoryError('MEMORY_NOT_FOUND', 'memory record version not found');
  return recordRowToContextRecord(row, now);
}

function parseJson<T>(value: string | null, fallback: T): T {
  if (value === null) return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

const VERSION_COLUMNS = [
  'version_id', 'logical_id', 'version', 'scope_type', 'scope_id', 'record_kind', 'memory_type', 'claim',
  'context_json', 'applicability_json', 'evidence_refs_json', 'verification_refs_json', 'outcome_refs_json',
  'confidence_interval_json', 'provenance_json', 'episode_ref', 'goal_spec_ref', 'authority_class', 'epistemic_status',
  'pinned', 'normative_priority', 'evidence_tier', 'governance', 'validity', 'sensitivity', 'language',
  'retention_policy', 'retention_status', 'expires_at', 'source_evidence_expires_at', 'content_hash', 'redaction_state',
  'space_id', 'origin_ref', 'created_at',
] as const;

function persistPolicyVersion(
  host: PromotionPolicyHost,
  db: ReturnType<typeof getLedgerDatabase>,
  prev: MemoryRecordVersionRow,
  next: { readonly evidenceTier: MemoryEvidenceTier; readonly governance: MemoryGovernance; readonly validity: MemoryValidity },
  applicabilityOverride?: unknown,
): MemoryRecordVersionRow {
  const now = nowIso(host.clock);
  const nextVersion = prev.version + 1;
  const newVersionId = host.newId('mver');
  const prevProvenance = parseJson<{ mergedFrom?: readonly string[] }>(prev.provenance_json, {});
  const provenance = {
    actor: PROMOTION_POLICY_ENGINE_ACTOR,
    generatorVersion: PROMOTION_POLICY_GENERATOR_VERSION,
    policyVersion: PROMOTION_POLICY_VERSION,
    createdAt: now,
    supersedes: [prev.version_id],
    mergedFrom: Array.isArray(prevProvenance.mergedFrom) ? prevProvenance.mergedFrom : [],
  };
  const context = parseJson<unknown>(prev.context_json, {});
  const applicability = applicabilityOverride !== undefined ? applicabilityOverride : parseJson<unknown>(prev.applicability_json, {});
  const evidenceRefs = parseJson<unknown>(prev.evidence_refs_json, []);
  const verificationRefs = parseJson<unknown>(prev.verification_refs_json, []);
  const outcomeRefs = parseJson<unknown>(prev.outcome_refs_json, []);
  const confidenceInterval = parseJson<unknown>(prev.confidence_interval_json, {});
  const contentHash = hashText(JSON.stringify({
    recordKind: prev.record_kind, memoryType: prev.memory_type, claim: prev.claim, scope: { type: prev.scope_type, id: prev.scope_id },
    context, applicability, evidenceRefs, verificationRefs, outcomeRefs, confidenceInterval,
    episodeRef: prev.episode_ref ?? null, goalSpecRef: prev.goal_spec_ref ?? null,
    authorityClass: prev.authority_class, epistemicStatus: prev.epistemic_status, pinned: prev.pinned === 1,
    normativePriority: prev.normative_priority, evidenceTier: next.evidenceTier, governance: next.governance,
    validity: next.validity, sensitivity: prev.sensitivity, language: prev.language,
    retentionPolicy: prev.retention_policy, provenance,
  }));
  // Candidate retention is only for unverified candidates. Promotion out of candidate clears the
  // 14-day candidate TTL and restores the evidence-backed retention window (never outliving its source).
  let retentionPolicy = prev.retention_policy;
  let expiresAt = prev.expires_at;
  if (prev.retention_policy === 'candidate-14d' && next.evidenceTier !== 'candidate') {
    retentionPolicy = 'evidence-30d';
    const nowMs = Date.parse(now);
    let deadline = nowMs + 30 * 86400000;
    if (typeof prev.source_evidence_expires_at === 'string') {
      const sourceMs = Date.parse(prev.source_evidence_expires_at);
      if (Number.isFinite(sourceMs) && sourceMs < deadline) deadline = sourceMs;
    }
    expiresAt = new Date(deadline).toISOString();
  }
  const values: Record<string, unknown> = {
    ...prev,
    version_id: newVersionId,
    version: nextVersion,
    evidence_tier: next.evidenceTier,
    governance: next.governance,
    validity: next.validity,
    applicability_json: JSON.stringify(applicability),
    provenance_json: JSON.stringify(provenance),
    content_hash: contentHash,
    retention_policy: retentionPolicy,
    expires_at: expiresAt,
    created_at: now,
  };
  db.prepare('INSERT INTO memory_record_versions(' + VERSION_COLUMNS.join(', ') + ') VALUES (' + VERSION_COLUMNS.map(() => '?').join(', ') + ')')
    .run(...VERSION_COLUMNS.map((column) => values[column] ?? null));
  db.prepare('UPDATE memory_records SET latest_version_id = ?, version_count = ?, updated_at = ? WHERE logical_id = ?')
    .run(newVersionId, nextVersion, now, prev.logical_id);
  return db.prepare('SELECT * FROM memory_record_versions WHERE version_id = ?').get(newVersionId) as unknown as MemoryRecordVersionRow;
}

export function getPolicyState(host: PromotionPolicyHost, memoryVersionId: string): PolicyState | undefined {
  if (typeof memoryVersionId !== 'string' || memoryVersionId.length === 0) return undefined;
  const db = getLedgerDatabase(host.requireLedger());
  const row = getRecordVersionRow(db, memoryVersionId);
  if (row === undefined) return undefined;
  const now = nowIso(host.clock);
  const record = recordRowToContextRecord(row, now);
  const counts = readCounts(db, row.logical_id);
  return {
    memoryVersionId: row.version_id, logicalId: row.logical_id, evidenceTier: record.evidenceTier,
    governance: record.governance, validity: record.validity, recallEligible: record.recallEligible, pinned: record.pinned,
    independentVerificationPaths: counts.verificationPaths, independentEvidenceKeys: counts.independentEvidenceKeys,
    reuseSuccesses: counts.reuseSuccesses, negativeEvidenceCount: counts.negativeEvidence,
  };
}

function stateFromRow(scope: MemoryScope, row: AutonomyStateRow): AutonomyState {
  const effectiveAutonomyScale = row.suspended === 1 ? 0 : row.autonomy_scale;
  return {
    scope, source: row.source ?? '*', autonomyScale: row.autonomy_scale, effectiveAutonomyScale,
    reliabilityLcb: row.reliability_lcb, harmRate: row.harm_rate, freezeFactor: row.freeze_factor,
    consecutiveLowWindows: row.consecutive_low_windows, suspended: row.suspended === 1,
    effectivePromotionQuota: Math.floor(DEFAULT_AUTONOMY_BASE_PROMOTION_QUOTA * effectiveAutonomyScale),
    promotionsUsed: row.promotions_used, windowKey: row.window_key, policyVersion: row.policy_version,
    updatedAt: row.updated_at,
  };
}

export function normalizeAutonomyScope(scope: MemoryScopeInput | { readonly type?: unknown; readonly id?: unknown }): MemoryScope {
  if (typeof scope === 'string') {
    if (scope !== 'user' && scope !== 'project' && scope !== 'session' && scope !== 'task') throw new MemoryError('MEMORY_INVALID_INPUT', 'autonomy scope type is invalid');
    return { type: scope, id: '*' };
  }
  if (!isRecord(scope)) throw new MemoryError('MEMORY_INVALID_INPUT', 'autonomy scope is required');
  const type = scope.type;
  const id = scope.id;
  if (type !== 'user' && type !== 'project' && type !== 'session' && type !== 'task') throw new MemoryError('MEMORY_INVALID_INPUT', 'autonomy scope type is invalid');
  if (typeof id !== 'string' || id.length === 0) throw new MemoryError('MEMORY_INVALID_INPUT', 'autonomy scope id is required');
  return { type, id: id.trim() };
}

function normalizeAutonomySource(source: unknown): string {
  if (typeof source !== 'string') return '*';
  const trimmed = source.trim();
  return trimmed.length > 0 && trimmed.length <= 80 ? trimmed : '*';
}

function defaultAutonomyState(scope: MemoryScope, source: string, now: string): AutonomyState {
  return {
    scope, source, autonomyScale: 1, effectiveAutonomyScale: 1, reliabilityLcb: null, harmRate: null, freezeFactor: null,
    consecutiveLowWindows: 0, suspended: false, effectivePromotionQuota: DEFAULT_AUTONOMY_BASE_PROMOTION_QUOTA,
    promotionsUsed: 0, windowKey: null, policyVersion: PROMOTION_POLICY_VERSION, updatedAt: now,
  };
}

function readExactAutonomyRow(db: ReturnType<typeof getLedgerDatabase>, scope: MemoryScope, source: string): AutonomyStateRow | undefined {
  return db.prepare('SELECT * FROM promotion_autonomy_state WHERE scope_type = ? AND scope_id = ? AND source = ?').get(scope.type, scope.id, source) as unknown as AutonomyStateRow | undefined;
}

function readAutonomyState(host: PromotionPolicyHost, scope: MemoryScope, source = '*'): AutonomyState {
  const db = getLedgerDatabase(host.requireLedger());
  const normalized = normalizeAutonomySource(source);
  const row = readExactAutonomyRow(db, scope, normalized) ?? (normalized === '*' ? undefined : readExactAutonomyRow(db, scope, '*'));
  if (row === undefined) return defaultAutonomyState(scope, '*', nowIso(host.clock));
  return stateFromRow(scope, row);
}

export function getAutonomyState(host: PromotionPolicyHost, scopeInput: MemoryScopeInput | { readonly type?: unknown; readonly id?: unknown }, sourceInput?: string): AutonomyState {
  const scope = normalizeAutonomyScope(scopeInput);
  const db = getLedgerDatabase(host.requireLedger());
  if (typeof sourceInput === 'string' && sourceInput.trim().length > 0) return readAutonomyState(host, scope, sourceInput);
  const rows = db.prepare('SELECT * FROM promotion_autonomy_state WHERE scope_type = ? AND scope_id = ?').all(scope.type, scope.id) as unknown as AutonomyStateRow[];
  if (rows.length === 0) return defaultAutonomyState(scope, '*', nowIso(host.clock));
  const effective = (row: AutonomyStateRow): number => row.suspended === 1 ? 0 : row.autonomy_scale;
  const chosen = [...rows].sort((left, right) => effective(left) - effective(right) || (left.source < right.source ? -1 : left.source > right.source ? 1 : 0))[0]!;
  return stateFromRow(scope, chosen);
}

/** Record the T15-produced autonomy budget input for one scope/source (default scale 1). */
export function reportAutonomyState(host: PromotionPolicyHost, input: AutonomyStateInput): AutonomyState {
  if (!isRecord(input)) throw new MemoryError('MEMORY_INVALID_INPUT', 'autonomy state input must be an object');
  const scope = normalizeAutonomyScope(input.scope);
  const source = normalizeAutonomySource(input.source);
  const scale = input.autonomyScale;
  if (typeof scale !== 'number' || !Number.isFinite(scale) || scale < 0 || scale > 1) throw new MemoryError('MEMORY_INVALID_INPUT', 'autonomyScale must be a number in [0,1]');
  const db = getLedgerDatabase(host.requireLedger());
  const now = nowIso(host.clock);
  const existing = readExactAutonomyRow(db, scope, source);
  const threshold = typeof input.reliabilityThreshold === 'number' && Number.isFinite(input.reliabilityThreshold) ? input.reliabilityThreshold : DEFAULT_AUTONOMY_RELIABILITY_THRESHOLD;
  const harmThreshold = typeof input.harmRatePauseThreshold === 'number' && Number.isFinite(input.harmRatePauseThreshold) ? input.harmRatePauseThreshold : AUTONOMY_BUDGET_R0_CONFIG.harmRatePauseThreshold;
  const wasSuspended = existing?.suspended === 1;
  let consecutive = existing?.consecutive_low_windows ?? 0;
  let suspended = existing?.suspended ?? 0;
  let harmPaused = false;
  if (typeof input.reliabilityLcb === 'number' && Number.isFinite(input.reliabilityLcb)) {
    if (input.reliabilityLcb < threshold) consecutive += 1;
    else { consecutive = 0; suspended = 0; }
    if (consecutive >= DEFAULT_AUTONOMY_CONSECUTIVE_LOW_WINDOWS_LIMIT) suspended = 1;
  }
  const effectiveHarm = typeof input.harmRate === 'number' && Number.isFinite(input.harmRate) ? input.harmRate : existing?.harm_rate ?? null;
  if (effectiveHarm !== null && effectiveHarm > harmThreshold) { suspended = 1; harmPaused = true; }
  const windowKey = input.windowKey ?? existing?.window_key ?? null;
  const promotionsUsed = existing !== undefined && existing.window_key === windowKey ? existing.promotions_used : 0;
  db.prepare(`INSERT INTO promotion_autonomy_state(
    scope_type, scope_id, source, autonomy_scale, reliability_lcb, harm_rate, freeze_factor, consecutive_low_windows,
    suspended, window_key, promotions_used, policy_version, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(scope_type, scope_id, source) DO UPDATE SET
    autonomy_scale = excluded.autonomy_scale, reliability_lcb = excluded.reliability_lcb,
    harm_rate = excluded.harm_rate, freeze_factor = excluded.freeze_factor,
    consecutive_low_windows = excluded.consecutive_low_windows, suspended = excluded.suspended,
    window_key = excluded.window_key, promotions_used = excluded.promotions_used,
    policy_version = excluded.policy_version, updated_at = excluded.updated_at`).run(
    scope.type, scope.id, source, scale,
    input.reliabilityLcb ?? existing?.reliability_lcb ?? null, input.harmRate ?? existing?.harm_rate ?? null,
    input.freezeFactor ?? existing?.freeze_factor ?? null, consecutive, suspended, windowKey, promotionsUsed,
    PROMOTION_POLICY_VERSION, now,
  );
  const decisionCode = suspended === 1
    ? (wasSuspended ? POLICY_DECISION_CODES.AUTONOMY_SUSPENDED : (harmPaused ? POLICY_DECISION_CODES.AUTONOMY_HARM_PAUSED : POLICY_DECISION_CODES.AUTONOMY_SUSPENDED))
    : (wasSuspended ? POLICY_DECISION_CODES.AUTONOMY_RECOVERED : (scale < 1 ? POLICY_DECISION_CODES.AUTONOMY_DOWNGRADED : POLICY_DECISION_CODES.AUTONOMY_SCALE_REPORTED));
  const effectiveScale = suspended === 1 ? 0 : scale;
  insertPolicyDecision(host, {
    kind: 'autonomy_budget', decisionCode, applied: true,
    triggerKind: 'autonomy_budget', triggerRef: JSON.stringify([source, windowKey ?? 'no-window']),
    evidenceRefs: [], reason: suspended === 1
      ? (harmPaused ? 'autonomy budget paused: sliding-window harm rate exceeded the pre-registered threshold' : 'autonomy budget suspended: consecutive windows below the pre-registered reliability threshold')
      : (wasSuspended ? 'autonomy budget recovered after a window at or above the reliability threshold' : (scale < 1 ? 'autonomyScale downgraded by the pre-registered sliding-window formula' : 'autonomyScale reported for the shared policy state')),
    autonomyScale: effectiveScale, scope,
  });
  return readAutonomyState(host, scope, source);
}

function bumpPromotionsUsed(host: PromotionPolicyHost, scope: MemoryScope, source = '*'): void {
  const db = getLedgerDatabase(host.requireLedger());
  const now = nowIso(host.clock);
  db.prepare(`INSERT INTO promotion_autonomy_state(scope_type, scope_id, source, autonomy_scale, consecutive_low_windows, suspended, promotions_used, policy_version, updated_at)
    VALUES (?, ?, ?, 1, 0, 0, 1, ?, ?)
    ON CONFLICT(scope_type, scope_id, source) DO UPDATE SET promotions_used = promotions_used + 1, updated_at = excluded.updated_at`)
    .run(scope.type, scope.id, normalizeAutonomySource(source), PROMOTION_POLICY_VERSION, now);
}

function describeFrom(record: ContextMemoryRecord) {
  return {
    fromEvidenceTier: record.evidenceTier, fromGovernance: record.governance, fromValidity: record.validity,
    fromVersionId: record.versionId,
  };
}

export function recordVerificationEvidence(host: PromotionPolicyHost, rawInput: VerificationEvidenceInput): VerificationEvidenceResult {
  if (!isRecord(rawInput)) throw new MemoryError('MEMORY_INVALID_INPUT', 'verification evidence input must be an object');
  const input = rawInput as unknown as Record<string, unknown>;
  const memoryVersionId = requiredString(input.memoryVersionId, 'memoryVersionId');
  const kind = input.kind;
  if (typeof kind !== 'string' || !(PROMOTION_EVIDENCE_KINDS as readonly string[]).includes(kind)) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'verification evidence kind is invalid');
  }
  const independenceKey = requiredString(input.independenceKey, 'independenceKey');
  const coveragePath = optionalString(input.coveragePath, 'coveragePath') ?? independenceKey;
  const sourceRef = optionalString(input.sourceRef, 'sourceRef');
  const outcomeRef = optionalString(input.outcomeRef, 'outcomeRef');
  const taskId = optionalString(input.taskId, 'taskId');
  const note = optionalString(input.note, 'note');
  const soft = input.soft === true;
  const judgeOnly = input.judgeOnly === true;
  const inferredCriteria = input.inferredCriteria === true;
  const hardVerified = input.hardVerified === true;

  const ledger = host.requireLedger();
  const db = getLedgerDatabase(ledger);
  const now = nowIso(host.clock);
  const recordRow = getRecordVersionRow(db, memoryVersionId);
  if (recordRow === undefined) throw new MemoryError('MEMORY_NOT_FOUND', 'memory record version not found');
  const header = getRecordHeader(db, recordRow.logical_id);
  if (header === undefined) throw new MemoryError('MEMORY_NOT_FOUND', 'memory record not found');
  if (header.latest_version_id !== memoryVersionId) throw new MemoryError('MEMORY_VERSION_CONFLICT', 'verification evidence must target the latest record version');
  const scope: MemoryScope = { type: recordRow.scope_type as MemoryScope['type'], id: recordRow.scope_id };
  const before = recordRowToContextRecord(recordRow, now);
  const dedupeKey = hashText([recordRow.logical_id, kind, independenceKey, coveragePath, sourceRef ?? '', outcomeRef ?? '', taskId ?? ''].join('|'));

  return ledger.transaction(() => {
    const existing = db.prepare('SELECT * FROM promotion_evidence WHERE dedupe_key = ?').get(dedupeKey) as unknown as PromotionEvidenceRow | undefined;
    if (existing !== undefined) {
      const previousDecision = db.prepare('SELECT * FROM policy_decisions WHERE trigger_ref = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(existing.id) as unknown as PolicyDecisionRow | undefined;
      const decision = previousDecision !== undefined ? policyDecisionRowToRecord(previousDecision)
        : insertPolicyDecision(host, {
            kind: 'no_change', decisionCode: POLICY_DECISION_CODES.NO_CHANGE, applied: false,
            logicalId: recordRow.logical_id, memoryVersionId, fromVersionId: recordRow.version_id, toVersionId: recordRow.version_id,
            fromEvidenceTier: before.evidenceTier, toEvidenceTier: before.evidenceTier, fromGovernance: before.governance,
            toGovernance: before.governance, fromValidity: before.validity, toValidity: before.validity,
            triggerKind: 'duplicate_evidence', triggerRef: existing.id, evidenceRefs: [existing.id], reason: 'duplicate verification evidence is idempotently ignored', scope,
          });
      return {
        evidence: evidenceRowToRecord(existing), decision, record: before,
        applied: false, weakUpdateOnly: false, pinnedProtected: decision.pinnedProtected, autonomyDenied: false, duplicate: true,
      };
    }
    const evidenceId = host.newId('pev');
    db.prepare(`INSERT INTO promotion_evidence(
      id, memory_version_id, logical_id, evidence_kind, independence_key, coverage_path, hard_verified, soft,
      judge_only, inferred_criteria, source_ref, outcome_ref, task_id, note, dedupe_key, scope_type, scope_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      evidenceId, recordRow.version_id, recordRow.logical_id, kind, independenceKey, coveragePath,
      hardVerified ? 1 : 0, soft ? 1 : 0, judgeOnly ? 1 : 0, inferredCriteria ? 1 : 0,
      sourceRef, outcomeRef, taskId, note, dedupeKey, scope.type, scope.id, now,
    );
    const evidence = evidenceRowToRecord(db.prepare('SELECT * FROM promotion_evidence WHERE id = ?').get(evidenceId) as unknown as PromotionEvidenceRow);

    const finish = (decision: PolicyDecision, record: ContextMemoryRecord, extra: { weakUpdateOnly?: boolean; pinnedProtected?: boolean; autonomyDenied?: boolean } = {}): VerificationEvidenceResult => ({
      evidence, decision, record, applied: decision.applied,
      weakUpdateOnly: extra.weakUpdateOnly === true, pinnedProtected: extra.pinnedProtected === true,
      autonomyDenied: extra.autonomyDenied === true, duplicate: false,
    });

    if (inferredCriteria || soft || judgeOnly) {
      const decisionCode = inferredCriteria ? POLICY_DECISION_CODES.INFERRED_CRITERIA_NOT_HARD_GATE : POLICY_DECISION_CODES.WEAK_UPDATE_ONLY;
      const reason = inferredCriteria
        ? 'inferred criteria can never hard gate an automatic promotion; recorded only as a weak candidate signal'
        : 'soft or judge-only outcome is a provisional weak update only; it never promotes to established and never vetoes';
      const decision = insertPolicyDecision(host, {
        kind: 'weak_update', decisionCode, applied: false, logicalId: recordRow.logical_id, memoryVersionId,
        fromVersionId: recordRow.version_id, toVersionId: recordRow.version_id,
        fromEvidenceTier: before.evidenceTier, toEvidenceTier: before.evidenceTier,
        fromGovernance: before.governance, toGovernance: before.governance,
        fromValidity: before.validity, toValidity: before.validity,
        triggerKind: kind, triggerRef: evidenceId, evidenceRefs: [evidenceId], reason, scope,
      });
      return finish(decision, before, { weakUpdateOnly: true });
    }

    const counts = readCounts(db, recordRow.logical_id);
    const negativeKind = kind === 'verification_failure' || kind === 'counterexample' || kind === 'negative_evidence' || kind === 'user_correction';

    if (before.pinned && negativeKind) {
      const decision = insertPolicyDecision(host, {
        kind: 'protected', decisionCode: POLICY_DECISION_CODES.PINNED_PROTECTED, applied: false,
        logicalId: recordRow.logical_id, memoryVersionId, fromVersionId: recordRow.version_id, toVersionId: recordRow.version_id,
        fromEvidenceTier: before.evidenceTier, toEvidenceTier: before.evidenceTier, fromGovernance: before.governance,
        toGovernance: before.governance, fromValidity: before.validity, toValidity: before.validity,
        triggerKind: kind, triggerRef: evidenceId, evidenceRefs: [evidenceId],
        reason: 'pinned user/host normative authority is not down-ranked or archived by success or negative evidence', pinnedProtected: true, scope,
      });
      return finish(decision, before, { pinnedProtected: true });
    }

    interface Target { evidenceTier: MemoryEvidenceTier; governance: MemoryGovernance; validity: MemoryValidity; decisionCode: string; kind: PolicyDecisionKind; reason: string }
    let target: Target | null = null;

    if (kind === 'legacy_activation') {
      // Bridged legacy commitments that were ACTIVE under pre-versioned governance keep provisional
      // recall; this is an explicit, audited carry-over, never independent verification and never
      // enough for established. Disputed/inactive legacy rows are not promoted by the bridge.
      if (before.evidenceTier === 'candidate' && counts.legacyActivations >= 1) {
        target = { evidenceTier: 'provisional', governance: before.governance, validity: before.validity, decisionCode: POLICY_DECISION_CODES.PROMOTED_TO_PROVISIONAL, kind: 'promotion', reason: 'legacy active commitment activation carried over by the bridge (not independent verification)' };
      }
    } else if (kind === 'verification_pass') {
      if (before.evidenceTier === 'candidate' && counts.verificationPaths >= 1) {
        target = { evidenceTier: 'provisional', governance: before.governance, validity: before.validity, decisionCode: POLICY_DECISION_CODES.PROMOTED_TO_PROVISIONAL, kind: 'promotion', reason: 'single hard verification pass reaches provisional at most' };
      } else if (before.evidenceTier === 'provisional' && counts.verificationPaths >= DEFAULT_MIN_INDEPENDENT_VERIFICATION_PATHS) {
        target = { evidenceTier: 'established', governance: before.governance, validity: before.validity, decisionCode: POLICY_DECISION_CODES.PROMOTED_TO_ESTABLISHED, kind: 'promotion', reason: 'independent verification coverage paths reached the established threshold' };
      }
    } else if (kind === 'independent_evidence') {
      if (before.evidenceTier === 'candidate' && counts.independentEvidenceKeys >= DEFAULT_MIN_INDEPENDENT_EVIDENCE_FOR_PROVISIONAL) {
        target = { evidenceTier: 'provisional', governance: before.governance, validity: before.validity, decisionCode: POLICY_DECISION_CODES.PROMOTED_TO_PROVISIONAL, kind: 'promotion', reason: 'independent cross-source evidence corroboration reached the provisional threshold' };
      } else if (before.evidenceTier === 'provisional' && counts.independentEvidenceKeys >= DEFAULT_MIN_INDEPENDENT_EVIDENCE_FOR_ESTABLISHED
        && (counts.verificationPaths >= DEFAULT_MIN_INDEPENDENT_VERIFICATION_PATHS || counts.reuseSuccesses >= 1)) {
        target = { evidenceTier: 'established', governance: before.governance, validity: before.validity, decisionCode: POLICY_DECISION_CODES.PROMOTED_TO_ESTABLISHED, kind: 'promotion', reason: 'independent cross-source evidence corroboration plus recorded independent verification paths or reuse successes reached the established threshold' };
      }
    } else if (kind === 'reuse_success') {
      if (before.evidenceTier === 'candidate' && counts.reuseSuccesses >= 1) {
        target = { evidenceTier: 'provisional', governance: before.governance, validity: before.validity, decisionCode: POLICY_DECISION_CODES.PROMOTED_TO_PROVISIONAL, kind: 'promotion', reason: 'successful reuse is positive evidence toward the ladder' };
      } else if (before.evidenceTier === 'provisional' && counts.reuseSuccesses >= 1) {
        target = { evidenceTier: 'established', governance: before.governance, validity: before.validity, decisionCode: POLICY_DECISION_CODES.PROMOTED_TO_ESTABLISHED, kind: 'promotion', reason: 'successful reuse promotes provisional to established' };
      }
    } else if (negativeKind) {
      if (before.evidenceTier === 'established') {
        target = { evidenceTier: 'provisional', governance: before.governance, validity: before.validity, decisionCode: POLICY_DECISION_CODES.DEMOTED_TO_PROVISIONAL, kind: 'demotion', reason: 'negative evidence automatically demotes an established record to provisional (reversible, audited)' };
      } else if (before.evidenceTier === 'provisional') {
        if (counts.negativeEvidence >= DEFAULT_NEGATIVE_EVIDENCE_RETIRE_THRESHOLD) {
          target = { evidenceTier: 'provisional', governance: 'retired', validity: 'invalidated', decisionCode: POLICY_DECISION_CODES.RETIRED_BY_NEGATIVE_EVIDENCE, kind: 'demotion', reason: 'negative evidence reached the retirement threshold; the record is invalidated and retired' };
        } else {
          target = { evidenceTier: 'provisional', governance: before.governance, validity: 'invalidated', decisionCode: POLICY_DECISION_CODES.INVALIDATED_BY_NEGATIVE_EVIDENCE, kind: 'demotion', reason: 'negative evidence invalidates the provisional record for recall' };
        }
      }
    }

    if (target === null) {
      const decision = insertPolicyDecision(host, {
        kind: 'no_change', decisionCode: POLICY_DECISION_CODES.NO_CHANGE, applied: false,
        logicalId: recordRow.logical_id, memoryVersionId, fromVersionId: recordRow.version_id, toVersionId: recordRow.version_id,
        fromEvidenceTier: before.evidenceTier, toEvidenceTier: before.evidenceTier, fromGovernance: before.governance,
        toGovernance: before.governance, fromValidity: before.validity, toValidity: before.validity,
        triggerKind: kind, triggerRef: evidenceId, evidenceRefs: [evidenceId],
        reason: 'evidence recorded; no evidence-ladder transition at the current tier', scope,
      });
      return finish(decision, before);
    }

    const controlHost = host as unknown as { isMemoryControlPaused?: (kind: string, scope: MemoryScope) => boolean };
    if (controlHost.isMemoryControlPaused?.('learning', scope) === true) {
      const decision = insertPolicyDecision(host, {
        kind: 'denied', decisionCode: 'learning_paused', applied: false, logicalId: recordRow.logical_id, memoryVersionId,
        fromVersionId: recordRow.version_id, toVersionId: recordRow.version_id, fromEvidenceTier: before.evidenceTier,
        toEvidenceTier: target.evidenceTier, fromGovernance: before.governance, toGovernance: target.governance,
        fromValidity: before.validity, toValidity: target.validity, triggerKind: kind, triggerRef: evidenceId, evidenceRefs: [evidenceId],
        reason: 'learning is paused for this scope; automatic evidence-ladder transitions are deferred', scope,
      });
      return finish(decision, before);
    }
    let promotionAutonomy: AutonomyState | undefined;
    if (target.evidenceTier === 'established' && before.evidenceTier === 'provisional') {
      const autonomy = readAutonomyState(host, scope, 'promotion');
      promotionAutonomy = autonomy;
      if (autonomy.suspended) {
        const decision = insertPolicyDecision(host, {
          kind: 'denied', decisionCode: POLICY_DECISION_CODES.AUTONOMY_SUSPENDED, applied: false,
          logicalId: recordRow.logical_id, memoryVersionId, fromVersionId: recordRow.version_id, toVersionId: recordRow.version_id,
          fromEvidenceTier: before.evidenceTier, toEvidenceTier: 'established', fromGovernance: before.governance,
          toGovernance: before.governance, fromValidity: before.validity, toValidity: before.validity,
          triggerKind: kind, triggerRef: evidenceId, evidenceRefs: [evidenceId],
          reason: 'autonomy budget is suspended after consecutive low-reliability windows; automatic provisional to established promotion is denied',
          autonomyScale: autonomy.effectiveAutonomyScale, scope,
        });
        return finish(decision, before, { autonomyDenied: true });
      }
      if (autonomy.effectivePromotionQuota <= autonomy.promotionsUsed) {
        const decision = insertPolicyDecision(host, {
          kind: 'denied', decisionCode: POLICY_DECISION_CODES.AUTONOMY_QUOTA_DENIED, applied: false,
          logicalId: recordRow.logical_id, memoryVersionId, fromVersionId: recordRow.version_id, toVersionId: recordRow.version_id,
          fromEvidenceTier: before.evidenceTier, toEvidenceTier: 'established', fromGovernance: before.governance,
          toGovernance: before.governance, fromValidity: before.validity, toValidity: before.validity,
          triggerKind: kind, triggerRef: evidenceId, evidenceRefs: [evidenceId],
          reason: 'autonomyScale scaled promotion quota is exhausted for this window; automatic provisional to established promotion is denied',
          autonomyScale: autonomy.effectiveAutonomyScale, scope,
        });
        return finish(decision, before, { autonomyDenied: true });
      }
    }

    const nextRow = persistPolicyVersion(host, db, recordRow, {
      evidenceTier: target.evidenceTier, governance: target.governance, validity: target.validity,
    });
    if (target.evidenceTier === 'established' && before.evidenceTier === 'provisional') bumpPromotionsUsed(host, scope, promotionAutonomy?.source ?? '*');
    const after = recordRowToContextRecord(nextRow, now);
    const decision = insertPolicyDecision(host, {
      kind: target.kind, decisionCode: target.decisionCode, applied: true,
      logicalId: recordRow.logical_id, memoryVersionId, fromVersionId: recordRow.version_id, toVersionId: nextRow.version_id,
      fromEvidenceTier: before.evidenceTier, toEvidenceTier: nextRow.evidence_tier as MemoryEvidenceTier,
      fromGovernance: before.governance, toGovernance: nextRow.governance as MemoryGovernance,
      fromValidity: before.validity, toValidity: nextRow.validity as MemoryValidity,
      triggerKind: kind, triggerRef: evidenceId, evidenceRefs: [evidenceId], reason: target.reason,
      autonomyScale: target.evidenceTier === 'established' && before.evidenceTier === 'provisional' ? (promotionAutonomy ?? readAutonomyState(host, scope, 'promotion')).effectiveAutonomyScale : null,
      scope,
    });
    return finish(decision, after);
  });
}

// ---- legacy candidate/disputed migration ----

function legacyAuditRowToRecord(row: LegacyAuditRow): LegacyPolicyAudit {
  return {
    id: row.id, commitmentId: row.commitment_id, legacyStatus: row.legacy_status as 'candidate' | 'disputed',
    mappedEvidenceTier: row.mapped_evidence_tier as 'candidate' | 'provisional',
    mappedGovernance: row.mapped_governance as 'active' | 'disputed', mappedValidity: row.mapped_validity as 'current',
    requiresUserConfirmation: false, auditRevisionCount: row.audit_revision_count,
    policyVersion: row.policy_version, migratedAt: row.migrated_at,
  };
}

export function listLegacyPolicyAudits(host: PromotionPolicyHost, filter: { readonly legacyStatus?: string | undefined } = {}): readonly LegacyPolicyAudit[] {
  const db = getLedgerDatabase(host.requireLedger());
  const rows = filter.legacyStatus === undefined
    ? db.prepare('SELECT * FROM memory_policy_legacy_audits ORDER BY migrated_at ASC, id ASC').all() as unknown as LegacyAuditRow[]
    : db.prepare('SELECT * FROM memory_policy_legacy_audits WHERE legacy_status = ? ORDER BY migrated_at ASC, id ASC').all(filter.legacyStatus) as unknown as LegacyAuditRow[];
  return rows.map(legacyAuditRowToRecord);
}

/**
 * One-shot deterministic reclassification of legacy v9 candidate/disputed commitments.
 * It writes an audit snapshot (revision count) but never rewrites legacy statuses or the revision log:
 * no user click is needed and existing state/actions remain valid.
 */
export function migrateLegacyPolicyState(host: PromotionPolicyHost): LegacyPolicyMigrationReport {
  const ledger = host.requireLedger();
  const db = getLedgerDatabase(ledger);
  const now = nowIso(host.clock);
  return ledger.transaction(() => {
    const rows = db.prepare("SELECT * FROM commitments WHERE status IN ('candidate', 'disputed') ORDER BY id ASC").all() as unknown as { readonly id: string; readonly status: string; readonly evidence_id: string | null }[];
    let migrated = 0;
    let alreadyMigrated = 0;
    const byStatus: Record<string, number> = {};
    for (const row of rows) {
      const auditId = 'legacy_audit:' + row.id;
      const found = db.prepare('SELECT id FROM memory_policy_legacy_audits WHERE id = ?').get(auditId);
      if (found !== undefined) { alreadyMigrated += 1; continue; }
      const revisionCountRow = db.prepare('SELECT COUNT(*) AS n FROM commitment_revisions WHERE commitment_id = ?').get(row.id) as { readonly n?: number } | undefined;
      const revisionCount = Number(revisionCountRow?.n ?? 0);
      const mappedEvidenceTier = row.status === 'disputed' ? 'provisional' : (row.evidence_id === null ? 'candidate' : 'provisional');
      const mappedGovernance = row.status === 'disputed' ? 'disputed' : 'active';
      db.prepare(`INSERT INTO memory_policy_legacy_audits(
        id, commitment_id, legacy_status, mapped_evidence_tier, mapped_governance, mapped_validity,
        requires_user_confirmation, audit_revision_count, policy_version, migrated_at
      ) VALUES (?, ?, ?, ?, ?, 'current', 0, ?, ?, ?)`).run(
        auditId, row.id, row.status, mappedEvidenceTier, mappedGovernance, revisionCount, PROMOTION_POLICY_VERSION, now,
      );
      insertPolicyDecision(host, {
        kind: 'legacy_migration', decisionCode: 'legacy_' + row.status + '_migrated', applied: true,
        logicalId: null, memoryVersionId: null, triggerKind: 'legacy_migration', triggerRef: row.id,
        evidenceRefs: [], reason: 'legacy ' + row.status + ' commitment reclassified without a user click; original audit preserved',
        scope: null,
      });
      migrated += 1;
      byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
    }
    return {
      scanned: rows.length, migrated, alreadyMigrated, byStatus,
      audits: listLegacyPolicyAudits(host),
    };
  });
}
// ---- T11 (#48): typed conflict cases. This is the ONLY writer of conflict_cases; the policy engine
// applies adjudication outcomes to MemoryRecords as new immutable versions plus policy_decisions. ----

export interface ConflictCaseRow {
  readonly id: string;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly task_id: string | null;
  readonly type: string;
  readonly claim_refs_json: string;
  readonly evidence_refs_json: string;
  readonly authority_classes_json: string;
  readonly relation: string;
  readonly outcome: string;
  readonly policy_version: string;
  readonly resolution_json: string;
  readonly residual_risk: string;
  readonly experiment_ref: string | null;
  readonly created_by: string;
  readonly created_at: string;
}

function parseStringArrayJson(value: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch { /* malformed audit json */ }
  return [];
}

export function conflictCaseRowToRecord(row: ConflictCaseRow): ConflictCase {
  let resolution: ConflictResolution;
  try {
    resolution = JSON.parse(row.resolution_json) as ConflictResolution;
  } catch {
    resolution = {
      rule: 'unreadable_resolution', winnerRef: null, loserRef: null, retainedRefs: [], closedValidTo: null,
      reason: 'unreadable resolution payload', criteria: [], blocksHighImpact: true, modelInvocableBlocked: false,
    };
  }
  return {
    id: row.id,
    scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
    taskId: row.task_id,
    type: row.type as ConflictType,
    claimRefs: parseStringArrayJson(row.claim_refs_json),
    evidenceRefs: parseStringArrayJson(row.evidence_refs_json),
    authorityClasses: parseStringArrayJson(row.authority_classes_json),
    relation: row.relation as ConflictRelation,
    outcome: row.outcome as ConflictOutcome,
    policyVersion: row.policy_version,
    resolution,
    residualRisk: row.residual_risk,
    experimentRef: row.experiment_ref,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

/**
 * Persist one adjudication: the conflict case itself plus (optionally) one immutable MemoryRecord
 * version per affected record and the matching policy_decisions audit rows. All in one transaction.
 */
export function recordConflictDecision(host: PromotionPolicyHost, input: PolicyConflictRecordInput): PolicyConflictRecordResult {
  if (input === null || typeof input !== 'object' || !Array.isArray(input.claimRefs) || input.claimRefs.length < 2) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'a conflict record requires at least two claim refs');
  }
  const ledger = host.requireLedger();
  const db = getLedgerDatabase(ledger);
  const now = nowIso(host.clock);
  const scope = input.scope;
  const conflictId = host.newId('ccase');
  return ledger.transaction(() => {
    db.prepare(`INSERT INTO conflict_cases(
      id, scope_type, scope_id, task_id, type, claim_refs_json, evidence_refs_json, authority_classes_json,
      relation, outcome, policy_version, resolution_json, residual_risk, experiment_ref, created_by, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      conflictId, scope.type, scope.id, input.taskId ?? null, input.type, JSON.stringify(input.claimRefs),
      JSON.stringify(input.evidenceRefs ?? []), JSON.stringify(input.authorityClasses ?? []), input.relation, input.outcome,
      CONFLICT_POLICY_VERSION, JSON.stringify(input.resolution), input.residualRisk, input.experimentRef ?? null,
      CONFLICT_POLICY_ENGINE_WRITER, now,
    );
    const row = db.prepare('SELECT * FROM conflict_cases WHERE id = ?').get(conflictId) as unknown as ConflictCaseRow;
    const conflictCase = conflictCaseRowToRecord(row);
    const decisions: PolicyDecision[] = [];
    for (const transition of input.transitions ?? []) {
      if (typeof transition.memoryVersionId !== 'string' || transition.memoryVersionId.length === 0) continue;
      const found = getRecordVersionRow(db, transition.memoryVersionId);
      if (found === undefined) throw new MemoryError('MEMORY_NOT_FOUND', 'conflict transition target memory version not found');
      const header = getRecordHeader(db, found.logical_id);
      if (header === undefined) throw new MemoryError('MEMORY_NOT_FOUND', 'conflict transition target memory record not found');
      const prevRow = getRecordVersionRow(db, header.latest_version_id) ?? found;
      const before = recordRowToContextRecord(prevRow, now);
      const beforeApplicability = parseJson<Record<string, unknown>>(prevRow.applicability_json, {});
      let applicabilityOverride: Record<string, unknown> | undefined;
      if (transition.validTo !== undefined) {
        applicabilityOverride = { ...beforeApplicability, validTo: transition.validTo };
        if (transition.validTo === null) delete applicabilityOverride.validTo;
      }
      const nextRow = persistPolicyVersion(host, db, prevRow, {
        evidenceTier: before.evidenceTier,
        governance: transition.governance,
        validity: transition.validity,
      }, applicabilityOverride);
      const decision = insertPolicyDecision(host, {
        kind: transition.decisionKind,
        decisionCode: transition.decisionCode,
        applied: true,
        policyVersion: CONFLICT_POLICY_VERSION,
        logicalId: prevRow.logical_id,
        memoryVersionId: prevRow.version_id,
        fromVersionId: prevRow.version_id,
        toVersionId: nextRow.version_id,
        fromEvidenceTier: before.evidenceTier,
        toEvidenceTier: nextRow.evidence_tier as MemoryEvidenceTier,
        fromGovernance: before.governance,
        toGovernance: nextRow.governance as MemoryGovernance,
        fromValidity: before.validity,
        toValidity: nextRow.validity as MemoryValidity,
        triggerKind: 'conflict_adjudication',
        triggerRef: conflictId,
        evidenceRefs: input.evidenceRefs ?? [],
        reason: transition.reason,
        pinnedProtected: before.pinned,
        scope,
      });
      decisions.push(decision);
    }
    return { conflictCase, decisions };
  });
}

/** Read conflict cases with optional scope/type/outcome filtering. Scope filtering happens in SQL. */
export function listConflictCaseRows(
  host: PromotionPolicyHost,
  options: ConflictCaseListOptions & { readonly scopeKeys?: readonly string[] | undefined } = {},
): readonly ConflictCase[] {
  const db = getLedgerDatabase(host.requireLedger());
  const where: string[] = [];
  const args: unknown[] = [];
  if (options.scopeKeys !== undefined) {
    if (options.scopeKeys.length === 0) return [];
    where.push('(scope_type || \':\' || scope_id) IN (' + options.scopeKeys.map(() => '?').join(', ') + ')');
    args.push(...options.scopeKeys);
  } else if (options.scope !== undefined) {
    const list = Array.isArray(options.scope) ? options.scope : [options.scope];
    const clauses: string[] = [];
    for (const entry of list) {
      if (typeof entry === 'string') { clauses.push('scope_type = ?'); args.push(entry); }
      else if (entry !== null && typeof entry === 'object' && typeof entry.type === 'string') {
        clauses.push('scope_type = ?'); args.push(entry.type);
        if (typeof entry.id === 'string' && entry.id.length > 0 && entry.id !== '*') { clauses.push('scope_id = ?'); args.push(entry.id); }
      }
    }
    if (clauses.length === 0) return [];
    where.push('(' + clauses.join(' OR ') + ')');
  }
  if (options.type !== undefined) { where.push('type = ?'); args.push(options.type); }
  if (options.outcome !== undefined) { where.push('outcome = ?'); args.push(options.outcome); }
  if (options.taskId !== undefined) { where.push('task_id = ?'); args.push(options.taskId); }
  const limit = typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0 ? Math.min(1000, Math.trunc(options.limit)) : 200;
  const clause = where.length === 0 ? '' : ' WHERE ' + where.join(' AND ');
  const rows = db.prepare('SELECT * FROM conflict_cases' + clause + ' ORDER BY created_at DESC, rowid DESC LIMIT ?').all(...args, limit) as unknown as ConflictCaseRow[];
  return rows.map(conflictCaseRowToRecord);
}
