/** SQLite row assembly/read helpers for the T03 context-record tables (never exported publicly). */
import {
  MEMORY_AUTHORITY_CLASSES, MEMORY_EPISTEMIC_STATUSES, MEMORY_EVIDENCE_TIERS, MEMORY_GOVERNANCE_STATES,
  MEMORY_RECORD_KINDS, MEMORY_RECORD_RETENTION_POLICIES, MEMORY_RECORD_SENSITIVITIES, MEMORY_VALIDITY_STATES,
  type ContextMemoryRecord, type MemoryAuthorityClass, type MemoryConfidenceInterval, type MemoryEpistemicStatus,
  type MemoryEvidenceTier, type MemoryGovernance, type MemoryRecordApplicability, type MemoryRecordContext,
  type MemoryRecordEvidenceRef, type MemoryRecordKind, type MemoryRecordProvenance, type MemoryRecordRetentionPolicy,
  type MemoryRecordRetentionStatus, type MemoryRecordSensitivity,
} from './record-contracts.ts';
import type { MemoryValidity } from './record-contracts.ts';
import type { SqliteDatabase } from './sqlite-backend.ts';

export interface MemoryRecordHeaderRow {
  readonly logical_id: string;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly latest_version_id: string;
  readonly version_count: number;
  readonly sensitivity: string;
  readonly retention_status: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface MemoryRecordVersionRow {
  readonly version_id: string;
  readonly logical_id: string;
  readonly version: number;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly record_kind: string | null;
  readonly memory_type: string;
  readonly claim: string;
  readonly context_json: string;
  readonly applicability_json: string;
  readonly evidence_refs_json: string;
  readonly verification_refs_json: string;
  readonly outcome_refs_json: string;
  readonly confidence_interval_json: string;
  readonly provenance_json: string;
  readonly episode_ref: string | null;
  readonly goal_spec_ref: string | null;
  readonly authority_class: string;
  readonly epistemic_status: string;
  readonly pinned: number;
  readonly normative_priority: number;
  readonly evidence_tier: string;
  readonly governance: string;
  readonly validity: string;
  readonly sensitivity: string;
  readonly language: string;
  readonly retention_policy: string;
  readonly retention_status: string;
  readonly expires_at: string | null;
  readonly source_evidence_expires_at: string | null;
  readonly content_hash: string;
  readonly redaction_state: string;
  readonly created_at: string;
  readonly space_id?: string | null;
  readonly origin_ref?: string | null;
}

export interface TaskStateRow {
  readonly id: string;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly task_key: string;
  readonly task_id: string | null;
  readonly session_id: string | null;
  readonly status: string;
  readonly statement: string;
  readonly task_goal: string | null;
  readonly next_step: string | null;
  readonly blockers_json: string;
  readonly source_refs_json: string;
  readonly sensitivity: string;
  readonly retention_policy: string;
  readonly retention_status: string;
  readonly expires_at: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface PrivacyAuditRow {
  readonly id: string;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly actor: string;
  readonly event: string;
  readonly category: string;
  readonly field_paths_json: string;
  readonly match_count: number;
  readonly policy_version: string;
  readonly record_ref: string | null;
  readonly target_table?: string | null;
  readonly created_at: string;
}

function parseJson(value: string, fallback: unknown): unknown {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch { return fallback; }
}

function oneOf<T extends string>(values: readonly T[], value: unknown, fallback: T): T {
  return typeof value === 'string' && (values as readonly string[]).includes(value) ? value as T : fallback;
}

function parseContext(value: string): MemoryRecordContext {
  const parsed = parseJson(value, {}) as Record<string, unknown>;
  const text = (key: string): string => typeof parsed[key] === 'string' ? parsed[key] as string : '';
  return {
    taskGoal: text('taskGoal'), situation: text('situation'), trigger: text('trigger'),
    beforeState: text('beforeState'), action: text('action'), outcome: text('outcome'),
  };
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function parseApplicability(value: string): MemoryRecordApplicability {
  const parsed = parseJson(value, {}) as Record<string, unknown>;
  return {
    conditions: stringArray(parsed.conditions),
    exceptions: stringArray(parsed.exceptions),
    counterexamples: stringArray(parsed.counterexamples),
    ...(typeof parsed.validFrom === 'string' ? { validFrom: parsed.validFrom } : {}),
    ...(typeof parsed.validTo === 'string' ? { validTo: parsed.validTo } : {}),
  };
}

function parseEvidenceRefs(value: string): MemoryRecordEvidenceRef[] {
  const parsed = parseJson(value, []);
  if (!Array.isArray(parsed)) return [];
  const out: MemoryRecordEvidenceRef[] = [];
  for (const entry of parsed) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.evidenceId !== 'string' || typeof record.locator !== 'string'
      || typeof record.relation !== 'string' || typeof record.independenceKey !== 'string') continue;
    out.push({
      evidenceId: record.evidenceId, locator: record.locator,
      relation: record.relation, independenceKey: record.independenceKey,
    });
  }
  return out;
}

function parseConfidence(value: string): MemoryConfidenceInterval {
  const parsed = parseJson(value, {}) as Record<string, unknown>;
  return {
    low: typeof parsed.low === 'number' ? parsed.low : 0,
    high: typeof parsed.high === 'number' ? parsed.high : 1,
    n: typeof parsed.n === 'number' ? parsed.n : 0,
    method: typeof parsed.method === 'string' ? parsed.method : 'unspecified',
  };
}

function parseProvenance(value: string): MemoryRecordProvenance {
  const parsed = parseJson(value, {}) as Record<string, unknown>;
  return {
    actor: typeof parsed.actor === 'string' ? parsed.actor : 'unknown',
    generatorVersion: typeof parsed.generatorVersion === 'string' ? parsed.generatorVersion : 'unknown',
    policyVersion: typeof parsed.policyVersion === 'string' ? parsed.policyVersion : 'unknown',
    createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
    supersedes: stringArray(parsed.supersedes),
    mergedFrom: stringArray(parsed.mergedFrom),
  };
}

export function recordRowToContextRecord(row: MemoryRecordVersionRow, nowIso: string): ContextMemoryRecord {
  const nowMs = Date.parse(nowIso);
  const expiresMs = row.expires_at === null ? Number.NaN : Date.parse(row.expires_at);
  const expiredByTime = Number.isFinite(expiresMs) && Number.isFinite(nowMs) && expiresMs <= nowMs;
  const storedValidity = oneOf(MEMORY_VALIDITY_STATES, row.validity, 'current') as MemoryValidity;
  const context = parseContext(row.context_json);
  const applicability = parseApplicability(row.applicability_json);
  const validToMs = applicability.validTo === undefined ? null : Date.parse(applicability.validTo);
  const expiredByValidTo = validToMs !== null && Number.isFinite(validToMs) && Number.isFinite(nowMs) && validToMs <= nowMs;
  const validity: MemoryValidity = (expiredByTime || expiredByValidTo) && storedValidity === 'current' ? 'expired' : storedValidity;
  const retentionStatus: MemoryRecordRetentionStatus = row.retention_status === 'expired' || expiredByTime ? 'expired' : 'active';
  const recordKind = row.record_kind === null ? null : oneOf(MEMORY_RECORD_KINDS, row.record_kind, 'commitment') as MemoryRecordKind;
  const evidenceTier = oneOf(MEMORY_EVIDENCE_TIERS, row.evidence_tier, 'candidate') as MemoryEvidenceTier;
  const governance = oneOf(MEMORY_GOVERNANCE_STATES, row.governance, 'active') as MemoryGovernance;
  const record: ContextMemoryRecord = {
    logicalId: row.logical_id,
    versionId: row.version_id,
    version: row.version,
    recordKind,
    memoryType: row.memory_type,
    claim: row.claim,
    scope: { type: row.scope_type as ContextMemoryRecord['scope']['type'], id: row.scope_id },
    authorityClass: oneOf(MEMORY_AUTHORITY_CLASSES, row.authority_class, 'untrusted_observation') as MemoryAuthorityClass,
    epistemicStatus: oneOf(MEMORY_EPISTEMIC_STATUSES, row.epistemic_status, 'unverified') as MemoryEpistemicStatus,
    pinned: row.pinned === 1,
    normativePriority: Number(row.normative_priority),
    ...(row.episode_ref === null ? {} : { episodeRef: row.episode_ref }),
    ...(row.goal_spec_ref === null ? {} : { goalSpecRef: row.goal_spec_ref }),
    context,
    applicability,
    evidenceRefs: parseEvidenceRefs(row.evidence_refs_json),
    verificationRefs: stringArray(parseJson(row.verification_refs_json, [])),
    outcomeRefs: stringArray(parseJson(row.outcome_refs_json, [])),
    evidenceTier,
    governance,
    validity,
    confidenceInterval: parseConfidence(row.confidence_interval_json),
    provenance: parseProvenance(row.provenance_json),
    sensitivity: oneOf(MEMORY_RECORD_SENSITIVITIES, row.sensitivity, 'normal') as MemoryRecordSensitivity,
    language: row.language,
    retentionPolicy: oneOf(MEMORY_RECORD_RETENTION_POLICIES, row.retention_policy, 'evidence-30d') as MemoryRecordRetentionPolicy,
    retentionStatus,
    expiresAt: row.expires_at,
    sourceEvidenceExpiresAt: row.source_evidence_expires_at,
    contentHash: row.content_hash,
    redactionState: row.redaction_state === 'redacted' ? 'redacted' : row.redaction_state === 'expired' ? 'expired' : 'none',
    recallEligible: governance === 'active' && validity === 'current' && (evidenceTier === 'provisional' || evidenceTier === 'established'),
    ...(typeof row.space_id === 'string' && row.space_id.length > 0 ? { spaceId: row.space_id } : {}),
    ...(typeof row.origin_ref === 'string' && row.origin_ref.length > 0 ? { originRef: row.origin_ref } : {}),
  };
  return record;
}

export function getRecordHeader(db: SqliteDatabase, logicalId: string): MemoryRecordHeaderRow | undefined {
  return db.prepare('SELECT * FROM memory_records WHERE logical_id = ?').get(logicalId) as MemoryRecordHeaderRow | undefined;
}

export function getRecordVersionRow(db: SqliteDatabase, versionId: string): MemoryRecordVersionRow | undefined {
  return db.prepare('SELECT * FROM memory_record_versions WHERE version_id = ?').get(versionId) as MemoryRecordVersionRow | undefined;
}

export function getLatestVersionRow(db: SqliteDatabase, logicalId: string): MemoryRecordVersionRow | undefined {
  return db.prepare('SELECT * FROM memory_record_versions WHERE logical_id = ? ORDER BY version DESC LIMIT 1').get(logicalId) as MemoryRecordVersionRow | undefined;
}

export function listAllRecordHeaderRows(db: SqliteDatabase): MemoryRecordHeaderRow[] {
  return db.prepare('SELECT * FROM memory_records ORDER BY logical_id ASC').all() as unknown as MemoryRecordHeaderRow[];
}

export function listRecordVersionRows(db: SqliteDatabase): MemoryRecordVersionRow[] {
  return db.prepare('SELECT * FROM memory_record_versions ORDER BY logical_id ASC, version ASC').all() as unknown as MemoryRecordVersionRow[];
}

export function listVersionRowsForLogical(db: SqliteDatabase, logicalId: string): MemoryRecordVersionRow[] {
  return db.prepare('SELECT * FROM memory_record_versions WHERE logical_id = ? ORDER BY version ASC').all(logicalId) as unknown as MemoryRecordVersionRow[];
}

export function listRecordVersionRowsByEvidence(db: SqliteDatabase, evidenceIds: readonly string[]): MemoryRecordVersionRow[] {
  const wanted = new Set(evidenceIds);
  if (wanted.size === 0) return [];
  const rows = listRecordVersionRows(db);
  return rows.filter((row) => parseEvidenceRefs(row.evidence_refs_json).some((ref) => wanted.has(ref.evidenceId)));
}

export interface RecordScopeQuery {
  readonly scopeKeys?: ReadonlySet<string> | undefined;
  readonly recordKind?: MemoryRecordKind | null | undefined;
  readonly memoryType?: string | undefined;
  readonly evidenceTier?: MemoryEvidenceTier | undefined;
  readonly governance?: MemoryGovernance | undefined;
  readonly validity?: MemoryValidity | undefined;
  readonly pinned?: boolean | undefined;
  readonly includeHistory?: boolean | undefined;
  readonly limit?: number | undefined;
}

export function listRecordRows(db: SqliteDatabase, query: RecordScopeQuery, nowIso: string): MemoryRecordVersionRow[] {
  const headers = new Map(listAllRecordHeaderRows(db).map((row) => [row.logical_id, row]));
  const out: MemoryRecordVersionRow[] = [];
  for (const row of listRecordVersionRows(db)) {
    const scopeKey = row.scope_type + ':' + row.scope_id;
    if (query.scopeKeys !== undefined && !query.scopeKeys.has(scopeKey)) continue;
    if (query.includeHistory !== true) {
      const header = headers.get(row.logical_id);
      if (header === undefined || header.latest_version_id !== row.version_id) continue;
    }
    const record = recordRowToContextRecord(row, nowIso);
    if (query.recordKind !== undefined && record.recordKind !== query.recordKind) continue;
    if (query.memoryType !== undefined && record.memoryType !== query.memoryType) continue;
    if (query.evidenceTier !== undefined && record.evidenceTier !== query.evidenceTier) continue;
    if (query.governance !== undefined && record.governance !== query.governance) continue;
    if (query.validity !== undefined && record.validity !== query.validity) continue;
    if (query.pinned !== undefined && record.pinned !== query.pinned) continue;
    out.push(row);
    if (query.limit !== undefined && out.length >= query.limit) break;
  }
  return out;
}

export function taskStateRowToTaskState(row: TaskStateRow): import('./record-contracts.ts').TaskState {
  return {
    id: row.id,
    scope: { type: row.scope_type as import('./contracts.ts').MemoryScope['type'], id: row.scope_id },
    taskKey: row.task_key,
    taskId: row.task_id,
    sessionId: row.session_id,
    status: row.status as import('./record-contracts.ts').TaskState['status'],
    statement: row.statement,
    ...(row.task_goal === null ? {} : { taskGoal: row.task_goal }),
    ...(row.next_step === null ? {} : { nextStep: row.next_step }),
    blockers: stringArray(parseJson(row.blockers_json, [])),
    sourceRefs: stringArray(parseJson(row.source_refs_json, [])),
    sensitivity: oneOf(MEMORY_RECORD_SENSITIVITIES, row.sensitivity, 'normal') as MemoryRecordSensitivity,
    retentionPolicy: 'session',
    retentionStatus: 'active',
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function privacyAuditRowToEntry(row: PrivacyAuditRow): import('./record-contracts.ts').MemoryRecordPrivacyAuditEntry {
  return {
    id: row.id,
    scope: { type: row.scope_type as import('./contracts.ts').MemoryScope['type'], id: row.scope_id },
    actor: row.actor,
    event: row.event as import('./record-contracts.ts').MemoryRecordPrivacyAuditEntry['event'],
    category: row.category as import('./record-contracts.ts').MemoryRecordPrivacyAuditEntry['category'],
    fieldPaths: stringArray(parseJson(row.field_paths_json, [])),
    matchCount: Number(row.match_count),
    policyVersion: row.policy_version,
    ...(row.record_ref === null ? {} : { recordRef: row.record_ref }),
    ...(typeof row.target_table === 'string' && row.target_table.length > 0 ? { targetTable: row.target_table } : {}),
    createdAt: row.created_at,
  };
}

export function listPrivacyAuditRows(db: SqliteDatabase, scopeKeys?: ReadonlySet<string>, limit = 100): PrivacyAuditRow[] {
  const rows = db.prepare('SELECT * FROM memory_record_privacy_audit ORDER BY created_at DESC, id DESC').all() as unknown as PrivacyAuditRow[];
  return rows.filter((row) => scopeKeys === undefined || scopeKeys.has(row.scope_type + ':' + row.scope_id)).slice(0, limit);
}

export function parseEvidenceIdsFromVersionJson(json: string): string[] {
  return parseEvidenceRefs(json).map((ref) => ref.evidenceId);
}

/** Insert validated exported v2 records preserving their immutable versions and provenance. */
export function insertImportedMemoryRecords(db: SqliteDatabase, records: readonly ContextMemoryRecord[]): number {
  const grouped = new Map<string, ContextMemoryRecord[]>();
  for (const record of records) {
    const list = grouped.get(record.logicalId) ?? [];
    list.push(record);
    grouped.set(record.logicalId, list);
  }
  let inserted = 0;
  const versionColumns = Array(35).fill('?').join(', ');
  const insertVersion = db.prepare('INSERT INTO memory_record_versions(version_id, logical_id, version, scope_type, scope_id, record_kind, memory_type, claim, context_json, applicability_json, evidence_refs_json, verification_refs_json, outcome_refs_json, confidence_interval_json, provenance_json, episode_ref, goal_spec_ref, authority_class, epistemic_status, pinned, normative_priority, evidence_tier, governance, validity, sensitivity, language, retention_policy, retention_status, expires_at, source_evidence_expires_at, content_hash, redaction_state, created_at, space_id, origin_ref) VALUES (' + versionColumns + ')');
  const insertHeader = db.prepare('INSERT INTO memory_records(logical_id, scope_type, scope_id, latest_version_id, version_count, sensitivity, retention_status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const [logicalId, versions] of grouped) {
    const sorted = [...versions].sort((left, right) => left.version - right.version);
    const latest = sorted[sorted.length - 1];
    const first = sorted[0];
    if (first === undefined || latest === undefined) continue;
    const createdAt = first.provenance.createdAt;
    const updatedAt = latest.provenance.createdAt;
    insertHeader.run(logicalId, latest.scope.type, latest.scope.id, latest.versionId, latest.version, latest.sensitivity, latest.retentionStatus, createdAt, updatedAt);
    for (const record of sorted) {
      insertVersion.run(
        record.versionId, record.logicalId, record.version, record.scope.type, record.scope.id, record.recordKind, record.memoryType, record.claim,
        JSON.stringify(record.context), JSON.stringify(record.applicability), JSON.stringify(record.evidenceRefs),
        JSON.stringify(record.verificationRefs), JSON.stringify(record.outcomeRefs), JSON.stringify(record.confidenceInterval),
        JSON.stringify(record.provenance), record.episodeRef ?? null, record.goalSpecRef ?? null, record.authorityClass,
        record.epistemicStatus, record.pinned ? 1 : 0, record.normativePriority, record.evidenceTier, record.governance,
        record.validity, record.sensitivity, record.language, record.retentionPolicy, record.retentionStatus, record.expiresAt,
        record.sourceEvidenceExpiresAt, record.contentHash, record.redactionState ?? 'none', record.provenance.createdAt,
        record.spaceId ?? null, record.originRef ?? null,
      );
      inserted += 1;
    }
  }
  return inserted;
}
