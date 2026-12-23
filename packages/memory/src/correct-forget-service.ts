/** T08 correction/retraction proposals, forget requests, permission boundary and cascade deletion.
 * All transitions are adjudicated and written by the deterministic policy engine; callers only propose.
 */
import { MemoryError, type MemoryCaller, type MemoryScope, type MemoryScopeFilter } from './contracts.ts';
import type { MemoryLedger } from './ledger.ts';
import type { MemoryServiceHost } from './memory-service-host.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import {
  getRecordHeader, getRecordVersionRow, listVersionRowsForLogical, recordRowToContextRecord,
  type MemoryRecordHeaderRow, type MemoryRecordVersionRow,
} from './memory-record-store.ts';
import { insertPolicyDecision } from './promotion-policy-service.ts';
import { syncLegacyRowFromBridge } from './legacy-record-bridge.ts';
import { hashText } from './safety.ts';
import { nowIso } from './service-utils.ts';
import { resolveScopeFilter, scopeKeyOf, scopeKeyOfRow, visibleScopeKeys } from './scope.ts';
import { safeErrorCode } from './diagnostics.ts';
import {
  MEMORY_RECORD_TYPES, MEMORY_RECORD_TYPE_TO_KIND, MEMORY_VALIDITY_STATES,
  type ContextMemoryRecord, type MemoryValidity,
} from './record-contracts.ts';
import {
  MEMORY_CORRECTION_GENERATOR_VERSION, MEMORY_CORRECTION_POLICY_VERSION,
  type MemoryCorrectionProposal, type MemoryCorrectionProposalFilter,
  type MemoryCorrectionProposalInput, type MemoryCorrectionProposalResult,
  type MemoryCorrectionProposalStatus, type MemoryCorrectionRequestKind,
  type MemoryCorrectionRequestedBy, type MemoryForgetAttemptResult, type MemoryForgetReleaseResult,
  type MemoryForgetRequest, type MemoryForgetRequestFilter, type MemoryForgetRequestInput,
  type MemoryForgetRequestResult, type MemoryForgetRequestStatus, type MemoryRetractionProposalInput,
  type MemoryCascadeAudit, type MemoryCascadeAuditFilter, type MemoryCascadeOutcome,
  type MemoryTaskDataDeletionResult, type MemoryRecordDeletionAuditEntry, type MemoryRecordDeletionAuditFilter,
} from './correct-forget-contracts.ts';
import { cascadeMemoryForget, cascadeTaskOrSessionDelete, evidenceIdsForForgottenVersions, sqliteTableExists } from './correct-forget-cascade.ts';

const MAX_REASON_CHARS = 500;
const MAX_EVIDENCE_REFS = 32;
const MAX_ID_CHARS = 128;
const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 200;
const PROTECTED_AUTHORITY = new Set(['user_preference', 'user_directive', 'host_policy']);
const RELEASE_ACTORS = new Set(['owner', 'host', 'user']);

function isPlain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeText(value: unknown, maxChars = MAX_REASON_CHARS): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxChars) return undefined;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(trimmed)) return undefined;
  return trimmed;
}

interface EvidenceRefsResult { readonly ok: boolean; readonly ids: readonly string[] }
function normalizeEvidenceRefs(value: unknown): EvidenceRefsResult {
  if (value === undefined || value === null) return { ok: true, ids: [] };
  if (!Array.isArray(value) || value.length > MAX_EVIDENCE_REFS) return { ok: false, ids: [] };
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    let id: unknown = entry;
    if (isPlain(entry)) id = entry.evidenceId;
    if (typeof id !== 'string') return { ok: false, ids: [] };
    const trimmed = id.trim();
    if (trimmed.length === 0 || trimmed.length > 512) return { ok: false, ids: [] };
    if (!seen.has(trimmed)) { seen.add(trimmed); out.push(trimmed); }
  }
  return { ok: true, ids: out };
}

function boundedLimit(filter: { readonly limit?: number | undefined } | undefined): number {
  const value = filter?.limit;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.min(MAX_LIST_LIMIT, Math.trunc(value)) : DEFAULT_LIST_LIMIT;
}

interface ResolvedTarget {
  readonly header: MemoryRecordHeaderRow;
  readonly latest: ContextMemoryRecord;
  readonly scope: MemoryScope;
  readonly scopeKey: string;
  readonly versions: readonly MemoryRecordVersionRow[];
}

function resolveVisibleRecord(ledger: MemoryLedger, ref: unknown, caller: MemoryCaller, now: string): ResolvedTarget | undefined {
  if (typeof ref !== 'string' || ref.length === 0 || ref.length > MAX_ID_CHARS) return undefined;
  const db = getLedgerDatabase(ledger);
  let header: MemoryRecordHeaderRow | undefined = getRecordHeader(db, ref);
  if (header === undefined) {
    const versionRow = getRecordVersionRow(db, ref);
    if (versionRow !== undefined) header = getRecordHeader(db, versionRow.logical_id);
  }
  if (header === undefined) return undefined;
  const key = scopeKeyOf(header.scope_type as MemoryScope['type'], header.scope_id);
  if (!visibleScopeKeys(caller).has(key)) return undefined;
  const latestRow = getRecordVersionRow(db, header.latest_version_id);
  if (latestRow === undefined) return undefined;
  const latest = recordRowToContextRecord(latestRow, now);
  return { header, latest, scope: { type: header.scope_type as MemoryScope['type'], id: header.scope_id }, scopeKey: key, versions: listVersionRowsForLogical(db, header.logical_id) };
}

function scopeFilterAllows(scope: MemoryScopeFilter | undefined, caller: MemoryCaller, target: MemoryScope): boolean {
  if (scope === undefined) return true;
  try {
    const resolved = resolveScopeFilter(scope, caller);
    return resolved.some((entry) => scopeKeyOf(entry.type, entry.id) === scopeKeyOf(target.type, target.id));
  } catch { return false; }
}

interface ProposalRow {
  readonly id: string; readonly logical_id: string; readonly base_version_id: string | null;
  readonly request_kind: string; readonly proposed_claim: string | null; readonly proposed_memory_type: string | null;
  readonly proposed_validity: string | null; readonly evidence_refs_json: string; readonly reason: string;
  readonly requested_by: string; readonly status: string; readonly decision_code: string; readonly decision_reason: string;
  readonly result_version_id: string | null; readonly policy_version: string; readonly scope_type: string; readonly scope_id: string;
  readonly created_at: string; readonly decided_at: string | null;
}

function parseJsonStringArray(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch { return []; }
}

function proposalFromRow(row: ProposalRow): MemoryCorrectionProposal {
  return {
    id: row.id, logicalId: row.logical_id, baseVersionId: row.base_version_id,
    requestKind: row.request_kind as MemoryCorrectionRequestKind,
    proposedClaim: row.proposed_claim, proposedMemoryType: row.proposed_memory_type,
    proposedValidity: row.proposed_validity as MemoryValidity | null,
    evidenceRefs: parseJsonStringArray(row.evidence_refs_json), reason: row.reason,
    requestedBy: row.requested_by as MemoryCorrectionRequestedBy,
    status: row.status as MemoryCorrectionProposalStatus,
    decisionCode: row.decision_code, decisionReason: row.decision_reason,
    resultVersionId: row.result_version_id,
    scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
    policyVersion: row.policy_version, createdAt: row.created_at, decidedAt: row.decided_at,
  };
}

function insertProposal(
  host: MemoryServiceHost, db: ReturnType<typeof getLedgerDatabase>,
  fields: {
    logicalId: string; baseVersionId: string | null; requestKind: MemoryCorrectionRequestKind;
    proposedClaim: string | null; proposedMemoryType: string | null; proposedValidity: string | null;
    evidenceRefs: readonly string[]; reason: string; requestedBy: MemoryCorrectionRequestedBy;
    status: MemoryCorrectionProposalStatus; decisionCode: string; decisionReason: string;
    resultVersionId: string | null; scope: MemoryScope; sensitivity: string; retentionPolicy: string;
    taskId: string | null; createdAt: string; decidedAt: string | null;
  },
): MemoryCorrectionProposal {
  const id = host.newId('mcorr');
  db.prepare('INSERT INTO memory_correction_proposals(id, logical_id, base_version_id, request_kind, proposed_claim, proposed_memory_type, proposed_validity, evidence_refs_json, reason, requested_by, status, decision_code, decision_reason, result_version_id, policy_version, scope_type, scope_id, task_id, sensitivity, retention_policy, created_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, fields.logicalId, fields.baseVersionId, fields.requestKind, fields.proposedClaim, fields.proposedMemoryType, fields.proposedValidity, JSON.stringify(fields.evidenceRefs), fields.reason, fields.requestedBy, fields.status, fields.decisionCode, fields.decisionReason, fields.resultVersionId, MEMORY_CORRECTION_POLICY_VERSION, fields.scope.type, fields.scope.id, fields.taskId, fields.sensitivity, fields.retentionPolicy, fields.createdAt, fields.decidedAt);
  return proposalFromRow(db.prepare('SELECT * FROM memory_correction_proposals WHERE id = ?').get(id) as unknown as ProposalRow);
}


const CORRECTION_VERSION_COLUMNS = [
  'version_id', 'logical_id', 'version', 'scope_type', 'scope_id', 'record_kind', 'memory_type', 'claim',
  'context_json', 'applicability_json', 'evidence_refs_json', 'verification_refs_json', 'outcome_refs_json',
  'confidence_interval_json', 'provenance_json', 'episode_ref', 'goal_spec_ref', 'authority_class', 'epistemic_status',
  'pinned', 'normative_priority', 'evidence_tier', 'governance', 'validity', 'sensitivity', 'language',
  'retention_policy', 'retention_status', 'expires_at', 'source_evidence_expires_at', 'content_hash', 'redaction_state',
  'created_at',
] as const;

function parseJsonValue<T>(value: string | null, fallback: T): T {
  if (value === null) return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

/** Persist one policy-engine-adjudicated correction as a new immutable version (never mutates the old). */
function persistCorrectionVersion(
  host: MemoryServiceHost,
  db: ReturnType<typeof getLedgerDatabase>,
  prev: MemoryRecordVersionRow,
  next: { readonly claim: string; readonly memoryType: string; readonly recordKind: string | null; readonly governance: string; readonly validity: string; readonly now: string },
): MemoryRecordVersionRow {
  const newVersionId = host.newId('mver');
  const prevProvenance = parseJsonValue<{ mergedFrom?: readonly string[] }>(prev.provenance_json, {});
  const provenance = {
    actor: 'policy_engine',
    generatorVersion: MEMORY_CORRECTION_GENERATOR_VERSION,
    policyVersion: MEMORY_CORRECTION_POLICY_VERSION,
    createdAt: next.now,
    supersedes: [prev.version_id],
    mergedFrom: Array.isArray(prevProvenance.mergedFrom) ? prevProvenance.mergedFrom : [],
  };
  const context = parseJsonValue<unknown>(prev.context_json, {});
  const applicability = parseJsonValue<unknown>(prev.applicability_json, {});
  const evidenceRefs = parseJsonValue<unknown>(prev.evidence_refs_json, []);
  const verificationRefs = parseJsonValue<unknown>(prev.verification_refs_json, []);
  const outcomeRefs = parseJsonValue<unknown>(prev.outcome_refs_json, []);
  const confidenceInterval = parseJsonValue<unknown>(prev.confidence_interval_json, {});
  const contentHash = hashText(JSON.stringify({
    recordKind: next.recordKind, memoryType: next.memoryType, claim: next.claim,
    scope: { type: prev.scope_type, id: prev.scope_id }, context, applicability, evidenceRefs, verificationRefs,
    outcomeRefs, confidenceInterval, episodeRef: prev.episode_ref ?? null, goalSpecRef: prev.goal_spec_ref ?? null,
    authorityClass: prev.authority_class, epistemicStatus: prev.epistemic_status, pinned: prev.pinned === 1,
    normativePriority: prev.normative_priority, evidenceTier: prev.evidence_tier, governance: next.governance,
    validity: next.validity, sensitivity: prev.sensitivity, language: prev.language,
    retentionPolicy: prev.retention_policy, provenance,
  }));
  const values: Record<string, unknown> = {
    ...prev, version_id: newVersionId, version: prev.version + 1,
    claim: next.claim, memory_type: next.memoryType, record_kind: next.recordKind,
    governance: next.governance, validity: next.validity, provenance_json: JSON.stringify(provenance),
    content_hash: contentHash, created_at: next.now,
  };
  db.prepare('INSERT INTO memory_record_versions(' + CORRECTION_VERSION_COLUMNS.join(', ') + ') VALUES (' + CORRECTION_VERSION_COLUMNS.map(() => '?').join(', ') + ')')
    .run(...CORRECTION_VERSION_COLUMNS.map((column) => values[column] ?? null));
  db.prepare('UPDATE memory_records SET latest_version_id = ?, version_count = ?, updated_at = ? WHERE logical_id = ?')
    .run(newVersionId, prev.version + 1, next.now, prev.logical_id);
  return db.prepare('SELECT * FROM memory_record_versions WHERE version_id = ?').get(newVersionId) as unknown as MemoryRecordVersionRow;
}

interface AdjudicationInput {
  readonly requestedBy: MemoryCorrectionRequestedBy;
  readonly kind: MemoryCorrectionRequestKind;
  readonly target: ResolvedTarget;
  readonly content: string | undefined;
  readonly memoryType: string | undefined;
  readonly validity: string | undefined;
  readonly evidenceRefs: readonly string[];
  readonly reason: string;
  readonly caller: MemoryCaller;
}

/** Deterministic policy-engine adjudication of one correction/retraction proposal. */
async function adjudicateCorrection(host: MemoryServiceHost, input: AdjudicationInput): Promise<MemoryCorrectionProposalResult> {
  const ledger = host.requireLedger();
  const db = getLedgerDatabase(ledger);
  const now = nowIso(host.clock);
  const previous = input.target.latest;
  const requestedBy = input.requestedBy;
  const taskId = typeof input.caller.taskId === 'string' ? input.caller.taskId : null;

  let applied = false;
  let decisionCode = '';
  let decisionReason = '';
  let newRecord: ContextMemoryRecord | undefined;
  let newVersionId: string | null = null;

  const isAgent = requestedBy === 'agent';
  const hasChange = input.kind === 'retract' || input.content !== undefined || input.memoryType !== undefined || input.validity !== undefined;

  if (!hasChange) {
    decisionCode = 'correction_rejected_no_change';
    decisionReason = 'the proposal asks for no change to claim, kind or validity';
  } else if (isAgent && (previous.pinned || PROTECTED_AUTHORITY.has(previous.authorityClass))) {
    decisionCode = 'correction_rejected_protected';
    decisionReason = 'a pinned or explicit user/host normative record can only be changed by the user or host';
  } else if (isAgent && input.evidenceRefs.length === 0) {
    decisionCode = 'correction_rejected_evidence_required';
    decisionReason = 'an agent proposal must cite at least one evidence id';
  } else if (isAgent && !input.evidenceRefs.every((id) => {
    const evidence = ledger.getEvidence(id);
    return evidence !== undefined && scopeKeyOfRow(evidence) === input.target.scopeKey && evidence.retention_status !== 'expired';
  })) {
    decisionCode = 'correction_rejected_evidence_invalid';
    decisionReason = 'cited evidence does not exist in the same scope';
  } else {
    const nextClaim = input.content ?? previous.claim;
    const nextMemoryType = input.memoryType ?? previous.memoryType;
    const mappedKind = input.memoryType === undefined
      ? previous.recordKind
      : (MEMORY_RECORD_TYPE_TO_KIND[input.memoryType as keyof typeof MEMORY_RECORD_TYPE_TO_KIND] ?? previous.recordKind);
    const nextGovernance = input.kind === 'retract' ? 'retired' : previous.governance;
    const nextValidity = input.kind === 'retract' ? (input.validity ?? 'invalidated') : (input.validity ?? previous.validity);
    const prevRow = getRecordVersionRow(db, previous.versionId);
    if (prevRow === undefined) {
      decisionCode = input.kind === 'retract' ? 'retraction_rejected_invalid' : 'correction_rejected_invalid';
      decisionReason = 'the memory record version is unavailable';
    } else {
      try {
        let nextRow: MemoryRecordVersionRow | undefined;
        ledger.transaction(() => {
          nextRow = persistCorrectionVersion(host, db, prevRow, {
            claim: nextClaim, memoryType: nextMemoryType, recordKind: mappedKind,
            governance: nextGovernance, validity: nextValidity, now,
          });
        });
        if (nextRow !== undefined) {
          // Dual-write compatibility: the legacy row + retrieval index must reflect the correction/retraction.
          syncLegacyRowFromBridge(host, prevRow.logical_id);
          applied = true;
          newRecord = recordRowToContextRecord(nextRow, now);
          newVersionId = nextRow.version_id;
          decisionCode = input.kind === 'retract' ? 'retraction_applied' : 'correction_applied';
          decisionReason = input.kind === 'retract'
            ? 'policy engine retracted the belief in a new immutable revision'
            : 'policy engine applied the correction in a new immutable revision';
        }
      } catch (error) {
        decisionCode = input.kind === 'retract' ? 'retraction_rejected_invalid' : 'correction_rejected_invalid';
        decisionReason = 'the policy engine rejected the proposed change: ' + safeErrorCode(error, 'correction-failed');
      }
    }
  }

  const proposal = insertProposal(host, db, {
    logicalId: previous.logicalId,
    baseVersionId: previous.versionId,
    requestKind: input.kind,
    proposedClaim: input.content ?? null,
    proposedMemoryType: input.memoryType ?? null,
    proposedValidity: input.validity ?? null,
    evidenceRefs: input.evidenceRefs,
    reason: input.reason,
    requestedBy,
    status: applied ? 'applied' : 'rejected',
    decisionCode,
    decisionReason,
    resultVersionId: newVersionId,
    scope: input.target.scope,
    sensitivity: previous.sensitivity,
    retentionPolicy: previous.retentionPolicy,
    taskId,
    createdAt: now,
    decidedAt: now,
  });

  try {
    insertPolicyDecision(host, {
      kind: input.kind === 'retract' ? 'retraction' : 'correction',
      decisionCode,
      applied,
      policyVersion: MEMORY_CORRECTION_POLICY_VERSION,
      logicalId: previous.logicalId,
      memoryVersionId: previous.versionId,
      fromVersionId: previous.versionId,
      toVersionId: newVersionId,
      fromEvidenceTier: previous.evidenceTier,
      toEvidenceTier: newRecord?.evidenceTier ?? previous.evidenceTier,
      fromGovernance: previous.governance,
      toGovernance: newRecord?.governance ?? previous.governance,
      fromValidity: previous.validity,
      toValidity: newRecord?.validity ?? previous.validity,
      triggerKind: requestedBy === 'agent' ? 'agent_proposal' : requestedBy === 'user' ? 'user_correction' : 'host_correction',
      triggerRef: proposal.id,
      evidenceRefs: input.evidenceRefs,
      reason: decisionReason,
      pinnedProtected: previous.pinned || PROTECTED_AUTHORITY.has(previous.authorityClass),
      scope: input.target.scope,
    });
  } catch { /* the proposal row is itself the audit; a policy_decisions write failure is fail-open here */ }

  return {
    ok: true, applied, decisionCode, decisionReason, proposal,
    ...(newRecord === undefined ? {} : { record: newRecord, previousRecord: previous }),
  };
}

function validateReason(value: unknown): string | undefined {
  return safeText(value, MAX_REASON_CHARS);
}

async function submitCorrection(host: MemoryServiceHost, input: MemoryCorrectionProposalInput, caller: MemoryCaller, requestedBy: MemoryCorrectionRequestedBy): Promise<MemoryCorrectionProposalResult> {
  if (!isPlain(input)) return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'correction proposal must be an object', applied: false };
  if (caller === null || caller === undefined || typeof caller.userId !== 'string' || caller.userId.length === 0) {
    return { ok: false, code: 'MEMORY_CONTEXT_UNAVAILABLE', reason: 'caller identity is required', applied: false };
  }
  if (typeof input.id !== 'string' || input.id.length === 0 || input.id.length > MAX_ID_CHARS) {
    return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'memory id must be a non-empty bounded string', applied: false };
  }
  const reason = validateReason(input.reason);
  if (reason === undefined) return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'reason must be a non-empty bounded string', applied: false };
  let ledger: MemoryLedger;
  try { ledger = host.requireLedger(); } catch (error) {
    return { ok: false, code: error instanceof MemoryError ? error.code : 'MEMORY_LEDGER_UNAVAILABLE', reason: 'memory ledger is unavailable', applied: false };
  }
  const target = resolveVisibleRecord(ledger, input.id, caller, nowIso(host.clock));
  if (target === undefined || !scopeFilterAllows(input.scope, caller, target.scope)) {
    return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'memory record not found', applied: false };
  }

  const rawContent = input.content !== undefined ? input.content : input.claim;
  let content: string | undefined;
  if (rawContent !== undefined) {
    if (typeof rawContent !== 'string' || rawContent.trim().length === 0 || rawContent.length > 4000) {
      return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'content must be a non-empty bounded string', applied: false };
    }
    content = rawContent.trim();
    if (content === target.latest.claim) content = undefined;
  }
  const rawType = input.memoryType !== undefined ? input.memoryType : input.kind;
  let memoryType: string | undefined;
  if (rawType !== undefined) {
    if (typeof rawType !== 'string' || !(MEMORY_RECORD_TYPES as readonly string[]).includes(rawType)) {
      return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'kind must be a known memoryType', applied: false };
    }
    memoryType = rawType === target.latest.memoryType ? undefined : rawType;
  }
  let validity: string | undefined;
  if (input.validity !== undefined) {
    if (typeof input.validity !== 'string' || !(MEMORY_VALIDITY_STATES as readonly string[]).includes(input.validity)) {
      return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'validity must be current, expired, invalidated or stale', applied: false };
    }
    validity = input.validity === target.latest.validity ? undefined : input.validity;
  }
  const evidence = normalizeEvidenceRefs(input.evidenceRefs);
  if (!evidence.ok) return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'evidenceRefs must be an array of bounded evidence ids', applied: false };

  return adjudicateCorrection(host, {
    requestedBy, kind: 'correct', target, content, memoryType, validity, evidenceRefs: evidence.ids, reason, caller,
  });
}

export async function memoryCorrect(host: MemoryServiceHost, input: MemoryCorrectionProposalInput, caller: MemoryCaller): Promise<MemoryCorrectionProposalResult> {
  return submitCorrection(host, input, caller, 'agent');
}
export async function userCorrectMemoryRecord(host: MemoryServiceHost, input: MemoryCorrectionProposalInput, caller: MemoryCaller): Promise<MemoryCorrectionProposalResult> {
  return submitCorrection(host, input, caller, 'user');
}
export async function hostCorrectMemoryRecord(host: MemoryServiceHost, input: MemoryCorrectionProposalInput, caller: MemoryCaller): Promise<MemoryCorrectionProposalResult> {
  return submitCorrection(host, input, caller, 'host');
}

async function submitRetraction(host: MemoryServiceHost, input: MemoryRetractionProposalInput, caller: MemoryCaller, requestedBy: MemoryCorrectionRequestedBy): Promise<MemoryCorrectionProposalResult> {
  if (!isPlain(input)) return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'retraction proposal must be an object', applied: false };
  if (caller === null || caller === undefined || typeof caller.userId !== 'string' || caller.userId.length === 0) {
    return { ok: false, code: 'MEMORY_CONTEXT_UNAVAILABLE', reason: 'caller identity is required', applied: false };
  }
  if (typeof input.id !== 'string' || input.id.length === 0 || input.id.length > MAX_ID_CHARS) {
    return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'memory id must be a non-empty bounded string', applied: false };
  }
  const reason = validateReason(input.reason);
  if (reason === undefined) return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'reason must be a non-empty bounded string', applied: false };
  let ledger: MemoryLedger;
  try { ledger = host.requireLedger(); } catch (error) {
    return { ok: false, code: error instanceof MemoryError ? error.code : 'MEMORY_LEDGER_UNAVAILABLE', reason: 'memory ledger is unavailable', applied: false };
  }
  const target = resolveVisibleRecord(ledger, input.id, caller, nowIso(host.clock));
  if (target === undefined || !scopeFilterAllows(input.scope, caller, target.scope)) {
    return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'memory record not found', applied: false };
  }
  const evidence = normalizeEvidenceRefs(input.evidenceRefs);
  if (!evidence.ok) return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'evidenceRefs must be an array of bounded evidence ids', applied: false };
  return adjudicateCorrection(host, {
    requestedBy, kind: 'retract', target, content: undefined, memoryType: undefined, validity: undefined,
    evidenceRefs: evidence.ids, reason, caller,
  });
}

export async function memoryRetract(host: MemoryServiceHost, input: MemoryRetractionProposalInput, caller: MemoryCaller): Promise<MemoryCorrectionProposalResult> {
  return submitRetraction(host, input, caller, 'agent');
}
export async function userRetractMemoryRecord(host: MemoryServiceHost, input: MemoryRetractionProposalInput, caller: MemoryCaller): Promise<MemoryCorrectionProposalResult> {
  return submitRetraction(host, input, caller, 'user');
}
export async function hostRetractMemoryRecord(host: MemoryServiceHost, input: MemoryRetractionProposalInput, caller: MemoryCaller): Promise<MemoryCorrectionProposalResult> {
  return submitRetraction(host, input, caller, 'host');
}

export function listMemoryCorrectionProposals(host: MemoryServiceHost, caller: MemoryCaller, filter: MemoryCorrectionProposalFilter = {}): readonly MemoryCorrectionProposal[] {
  if (caller === null || caller === undefined || typeof caller.userId !== 'string' || caller.userId.length === 0) return [];
  const visible = visibleScopeKeys(caller);
  const ledger = host.requireLedger();
  const db = getLedgerDatabase(ledger);
  const where: string[] = [];
  const args: unknown[] = [];
  if (filter.logicalId !== undefined) { where.push('logical_id = ?'); args.push(filter.logicalId); }
  if (filter.status !== undefined) { where.push('status = ?'); args.push(filter.status); }
  if (filter.requestKind !== undefined) { where.push('request_kind = ?'); args.push(filter.requestKind); }
  if (filter.requestedBy !== undefined) { where.push('requested_by = ?'); args.push(filter.requestedBy); }
  const clause = where.length === 0 ? '' : ' WHERE ' + where.join(' AND ');
  const rows = db.prepare('SELECT * FROM memory_correction_proposals' + clause + ' ORDER BY created_at ASC, rowid ASC LIMIT ?').all(...args, Math.min(1000, boundedLimit(filter) * 5)) as unknown as ProposalRow[];
  const out: MemoryCorrectionProposal[] = [];
  for (const row of rows) {
    if (!visible.has(scopeKeyOf(row.scope_type as MemoryScope['type'], row.scope_id))) continue;
    out.push(proposalFromRow(row));
    if (out.length >= boundedLimit(filter)) break;
  }
  return out;
}

export function getMemoryCorrectionProposal(host: MemoryServiceHost, id: string, caller: MemoryCaller): MemoryCorrectionProposal | undefined {
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_ID_CHARS) return undefined;
  if (caller === null || caller === undefined || typeof caller.userId !== 'string' || caller.userId.length === 0) return undefined;
  const db = getLedgerDatabase(host.requireLedger());
  const row = db.prepare('SELECT * FROM memory_correction_proposals WHERE id = ?').get(id) as unknown as ProposalRow | undefined;
  if (row === undefined) return undefined;
  if (!visibleScopeKeys(caller).has(scopeKeyOf(row.scope_type as MemoryScope['type'], row.scope_id))) return undefined;
  return proposalFromRow(row);
}

// ---- forget requests ----

interface ForgetRequestRow {
  readonly id: string; readonly logical_id: string; readonly target_version_id: string | null;
  readonly reason: string; readonly requested_by: string; readonly status: string;
  readonly decision_code: string | null; readonly decision_reason: string | null;
  readonly released_by: string | null; readonly released_at: string | null;
  readonly result_counts_json: string | null; readonly policy_version: string;
  readonly scope_type: string; readonly scope_id: string; readonly created_at: string; readonly updated_at: string;
}

function forgetRequestFromRow(row: ForgetRequestRow): MemoryForgetRequest {
  let counts: Readonly<Record<string, number>> | null = null;
  if (row.result_counts_json !== null) {
    try {
      const parsed: unknown = JSON.parse(row.result_counts_json);
      if (isPlain(parsed)) {
        const out: Record<string, number> = {};
        for (const [key, value] of Object.entries(parsed)) if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
        counts = out;
      }
    } catch { counts = null; }
  }
  return {
    id: row.id, logicalId: row.logical_id, targetVersionId: row.target_version_id, reason: row.reason,
    requestedBy: row.requested_by, status: row.status as MemoryForgetRequestStatus,
    decisionCode: row.decision_code, decisionReason: row.decision_reason,
    releasedBy: row.released_by, releasedAt: row.released_at, resultCounts: counts,
    scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
    policyVersion: row.policy_version, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function readForgetRequest(host: MemoryServiceHost, id: string): MemoryForgetRequest | undefined {
  const db = getLedgerDatabase(host.requireLedger());
  const row = db.prepare('SELECT * FROM memory_forget_requests WHERE id = ?').get(id) as unknown as ForgetRequestRow | undefined;
  return row === undefined ? undefined : forgetRequestFromRow(row);
}

export async function memoryForgetRequest(host: MemoryServiceHost, input: MemoryForgetRequestInput, caller: MemoryCaller): Promise<MemoryForgetRequestResult> {
  if (!isPlain(input)) return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'forget request must be an object' };
  if (caller === null || caller === undefined || typeof caller.userId !== 'string' || caller.userId.length === 0) {
    return { ok: false, code: 'MEMORY_CONTEXT_UNAVAILABLE', reason: 'caller identity is required' };
  }
  if (typeof input.id !== 'string' || input.id.length === 0 || input.id.length > MAX_ID_CHARS) {
    return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'memory id must be a non-empty bounded string' };
  }
  const reason = validateReason(input.reason);
  if (reason === undefined) return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'reason must be a non-empty bounded string' };
  let ledger: MemoryLedger;
  try { ledger = host.requireLedger(); } catch (error) {
    return { ok: false, code: error instanceof MemoryError ? error.code : 'MEMORY_LEDGER_UNAVAILABLE', reason: 'memory ledger is unavailable' };
  }
  const target = resolveVisibleRecord(ledger, input.id, caller, nowIso(host.clock));
  if (target === undefined || !scopeFilterAllows(input.scope, caller, target.scope)) {
    return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'memory record not found' };
  }
  const db = getLedgerDatabase(ledger);
  const existing = db.prepare("SELECT * FROM memory_forget_requests WHERE logical_id = ? AND status = 'pending' ORDER BY created_at ASC LIMIT 1").get(target.latest.logicalId) as unknown as ForgetRequestRow | undefined;
  if (existing !== undefined) return { ok: true, request: forgetRequestFromRow(existing), created: false };
  const id = host.newId('mfreq');
  const now = nowIso(host.clock);
  db.prepare('INSERT INTO memory_forget_requests(id, logical_id, target_version_id, reason, requested_by, status, decision_code, decision_reason, released_by, released_at, result_counts_json, policy_version, scope_type, scope_id, task_id, sensitivity, retention_policy, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, target.latest.logicalId, target.latest.versionId, reason, 'agent', 'pending', null, null, null, null, null, MEMORY_CORRECTION_POLICY_VERSION, target.scope.type, target.scope.id, typeof caller.taskId === 'string' ? caller.taskId : null, target.latest.sensitivity, target.latest.retentionPolicy, now, now);
  return { ok: true, request: readForgetRequest(host, id), created: true };
}

/** A model-facing hard forget attempt is denied; only a pending request is recorded. */
export async function memoryForgetAttempt(host: MemoryServiceHost, input: MemoryForgetRequestInput, caller: MemoryCaller): Promise<MemoryForgetAttemptResult> {
  const result = await memoryForgetRequest(host, input, caller);
  if (!result.ok) return { ...result, denied: true };
  return {
    ok: false, code: 'MEMORY_FORGET_REQUIRES_OWNER_OR_HOST', denied: true,
    reason: 'hard memory_forget is restricted to the user or host; only a memory_forget_request was recorded',
    ...(result.request === undefined ? {} : { request: result.request }), created: result.created,
  };
}

export function listMemoryForgetRequests(host: MemoryServiceHost, caller: MemoryCaller, filter: MemoryForgetRequestFilter = {}): readonly MemoryForgetRequest[] {
  if (caller === null || caller === undefined || typeof caller.userId !== 'string' || caller.userId.length === 0) return [];
  const visible = visibleScopeKeys(caller);
  const db = getLedgerDatabase(host.requireLedger());
  const where: string[] = [];
  const args: unknown[] = [];
  if (filter.logicalId !== undefined) { where.push('logical_id = ?'); args.push(filter.logicalId); }
  if (filter.status !== undefined) { where.push('status = ?'); args.push(filter.status); }
  const clause = where.length === 0 ? '' : ' WHERE ' + where.join(' AND ');
  const rows = db.prepare('SELECT * FROM memory_forget_requests' + clause + ' ORDER BY created_at ASC, rowid ASC LIMIT ?').all(...args, Math.min(1000, boundedLimit(filter) * 5)) as unknown as ForgetRequestRow[];
  const out: MemoryForgetRequest[] = [];
  for (const row of rows) {
    if (!visible.has(scopeKeyOf(row.scope_type as MemoryScope['type'], row.scope_id))) continue;
    out.push(forgetRequestFromRow(row));
    if (out.length >= boundedLimit(filter)) break;
  }
  return out;
}

export function getMemoryForgetRequest(host: MemoryServiceHost, id: string, caller: MemoryCaller): MemoryForgetRequest | undefined {
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_ID_CHARS) return undefined;
  if (caller === null || caller === undefined || typeof caller.userId !== 'string' || caller.userId.length === 0) return undefined;
  const row = readForgetRequest(host, id);
  if (row === undefined) return undefined;
  return visibleScopeKeys(caller).has(scopeKeyOf(row.scope.type, row.scope.id)) ? row : undefined;
}

function rebuildCalibrationAfterCascade(host: MemoryServiceHost): void {
  try {
    const candidate = host as unknown as { rebuildCalibrationStates?: () => unknown };
    candidate.rebuildCalibrationStates?.();
  } catch { /* derived calibration rebuild is fail-open */ }
}

export async function releaseMemoryForgetRequest(host: MemoryServiceHost, requestId: string, actor = 'owner'): Promise<MemoryForgetReleaseResult> {
  if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > MAX_ID_CHARS) {
    return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'forget request id must be a non-empty bounded string', deleted: false };
  }
  if (!RELEASE_ACTORS.has(actor)) {
    return { ok: false, code: 'MEMORY_FORGET_REQUIRES_OWNER_OR_HOST', reason: 'only the user or host may release a hard forget request', deleted: false };
  }
  let ledger: MemoryLedger;
  try { ledger = host.requireLedger(); } catch (error) {
    return { ok: false, code: error instanceof MemoryError ? error.code : 'MEMORY_LEDGER_UNAVAILABLE', reason: 'memory ledger is unavailable', deleted: false };
  }
  const db = getLedgerDatabase(ledger);
  const row = db.prepare('SELECT * FROM memory_forget_requests WHERE id = ?').get(requestId) as unknown as ForgetRequestRow | undefined;
  if (row === undefined) return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'forget request not found', deleted: false };
  if (row.status === 'released') {
    return { ok: true, request: forgetRequestFromRow(row), deleted: false, alreadyDeleted: true };
  }
  if (row.status === 'rejected') {
    return { ok: false, code: 'MEMORY_INVALID_TRANSITION', reason: 'a rejected forget request cannot be released', deleted: false };
  }
  const now = nowIso(host.clock);
  // Owner/host release bypasses caller-scope visibility: it is the trusted control plane path.
  const header = getRecordHeader(db, row.logical_id);
  if (header === undefined) {
    db.prepare("UPDATE memory_forget_requests SET status = 'released', released_by = ?, released_at = ?, updated_at = ?, decision_code = 'already_deleted', decision_reason = ? WHERE id = ?")
      .run(actor, now, now, 'the target record no longer exists', requestId);
    return { ok: true, request: readForgetRequest(host, requestId), deleted: false, alreadyDeleted: true };
  }
  const deleted = await hardForgetMemoryRecord(host, row.logical_id, { actor, reasonCode: 'forget_request_released', now });
  db.prepare("UPDATE memory_forget_requests SET status = 'released', released_by = ?, released_at = ?, updated_at = ?, decision_code = ?, decision_reason = ?, result_counts_json = ? WHERE id = ?")
    .run(actor, now, now, deleted.deleted ? 'forget_released' : 'forget_release_failed',
      deleted.deleted ? 'owner/host released the forget request and the cascade ran' : (deleted.reason ?? 'cascade failed'),
      JSON.stringify(deleted.counts ?? {}), requestId);
  return {
    ok: deleted.ok, deleted: deleted.deleted,
    ...(deleted.code === undefined ? {} : { code: deleted.code }), ...(deleted.reason === undefined ? {} : { reason: deleted.reason }),
    ...(deleted.counts === undefined ? {} : { counts: deleted.counts }), ...(deleted.warnings === undefined ? {} : { warnings: deleted.warnings }),
    request: readForgetRequest(host, requestId),
  };
}

export async function rejectMemoryForgetRequest(host: MemoryServiceHost, requestId: string, actor = 'owner', reason = 'rejected by owner/host'): Promise<MemoryForgetRequestResult> {
  if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > MAX_ID_CHARS) return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'forget request id must be a non-empty bounded string' };
  if (!RELEASE_ACTORS.has(actor)) return { ok: false, code: 'MEMORY_FORGET_REQUIRES_OWNER_OR_HOST', reason: 'only the user or host may reject a hard forget request' };
  const db = getLedgerDatabase(host.requireLedger());
  const row = db.prepare('SELECT * FROM memory_forget_requests WHERE id = ?').get(requestId) as unknown as ForgetRequestRow | undefined;
  if (row === undefined) return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'forget request not found' };
  if (row.status !== 'pending') return { ok: true, request: forgetRequestFromRow(row) };
  const now = nowIso(host.clock);
  db.prepare("UPDATE memory_forget_requests SET status = 'rejected', decision_code = 'forget_request_rejected', decision_reason = ?, released_by = ?, released_at = ?, updated_at = ? WHERE id = ?")
    .run(safeText(reason, MAX_REASON_CHARS) ?? 'rejected by owner/host', actor, now, now, requestId);
  return { ok: true, request: readForgetRequest(host, requestId) };
}

// ---- trusted hard forget of a context record (cascade) ----

export interface HardForgetRecordOptions { readonly actor: string; readonly reasonCode: string; readonly now: string }

/**
 * Trusted owner/host hard forget of one logical MemoryRecord and every cascade row that references
 * it. Removes all versions, attribution/credit/use rows, calibration samples, derived stale marks,
 * and writes numeric-only deletion audit in memory_record_deletion_audit.
 */
export async function hardForgetMemoryRecord(host: MemoryServiceHost, logicalId: string, options: HardForgetRecordOptions): Promise<{ readonly ok: boolean; readonly deleted: boolean; readonly code?: string; readonly reason?: string; readonly counts?: Readonly<Record<string, number>>; readonly warnings?: readonly string[] }> {
  const ledger = host.requireLedger();
  const db = getLedgerDatabase(ledger);
  const header = getRecordHeader(db, logicalId);
  if (header === undefined) return { ok: false, deleted: false, code: 'MEMORY_NOT_FOUND', reason: 'memory record not found' };
  const versions = listVersionRowsForLogical(db, logicalId);
  const versionIds = versions.map((row) => row.version_id);
  const evidenceIds = evidenceIdsForForgottenVersions(versions);
  const warnings: string[] = [];
  let counts: Record<string, number> = {};
  try {
    ledger.transaction(() => {
      db.prepare('DELETE FROM memory_record_privacy_audit WHERE record_ref = ?').run(logicalId);
      const cascadeCounts = cascadeMemoryForget(db, logicalId, versionIds, evidenceIds, options.now);
      db.prepare('DELETE FROM memory_record_versions WHERE logical_id = ?').run(logicalId);
      db.prepare('DELETE FROM memory_records WHERE logical_id = ?').run(logicalId);
      counts = { ...cascadeCounts, records: 1, versions: versions.length };
      db.prepare('INSERT INTO memory_record_deletion_audit(id, logical_id, scope_type, scope_id, actor, reason_code, outcome, deleted_at, counts_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(host.newId('mdel'), logicalId, header.scope_type, header.scope_id, options.actor, options.reasonCode, 'deleted', options.now, JSON.stringify(counts));
    });
  } catch (error) {
    const code = safeErrorCode(error, 'cascade-failed');
    try {
      db.prepare('INSERT INTO memory_record_deletion_audit(id, logical_id, scope_type, scope_id, actor, reason_code, outcome, deleted_at, counts_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(host.newId('mdel'), logicalId, header.scope_type, header.scope_id, options.actor, options.reasonCode, 'failed', options.now, JSON.stringify({ errorCode: 1 }));
    } catch { /* best-effort numeric failure audit */ }
    return { ok: false, deleted: false, code: 'MEMORY_CASCADE_DELETE_FAILED', reason: 'cascade delete failed: ' + code, warnings: [code] };
  }
  rebuildCalibrationAfterCascade(host);
  const checkpoint = ledger.checkpoint('TRUNCATE');
  if (!checkpoint.ok) warnings.push(checkpoint.busy ? 'wal-checkpoint-busy' : 'wal-checkpoint-failed');
  return { ok: true, deleted: true, counts, ...(warnings.length === 0 ? {} : { warnings }) };
}

// ---- task/session evaluation-data deletion (numeric audit) ----

interface CascadeAuditRow {
  readonly id: string; readonly audit_kind: string; readonly target_ref: string; readonly scope_type: string; readonly scope_id: string;
  readonly actor: string; readonly reason_code: string; readonly outcome: string; readonly counts_json: string; readonly error_code: string | null; readonly created_at: string;
}

function cascadeAuditFromRow(row: CascadeAuditRow): MemoryCascadeAudit {
  let counts: Record<string, number> = {};
  try {
    const parsed: unknown = JSON.parse(row.counts_json);
    if (isPlain(parsed)) for (const [key, value] of Object.entries(parsed)) if (typeof value === 'number' && Number.isFinite(value)) counts[key] = value;
  } catch { counts = {}; }
  return { id: row.id, auditKind: row.audit_kind, targetRef: row.target_ref, scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id }, actor: row.actor, reasonCode: row.reason_code, outcome: row.outcome as MemoryCascadeOutcome, counts, errorCode: row.error_code, createdAt: row.created_at };
}

function insertCascadeAudit(host: MemoryServiceHost, db: ReturnType<typeof getLedgerDatabase>, input: { auditKind: string; targetRef: string; scope: MemoryScope; actor: string; reasonCode: string; outcome: MemoryCascadeOutcome; counts: Readonly<Record<string, number>>; errorCode: string | null; now: string }): string {
  const id = host.newId('caud');
  db.prepare('INSERT INTO memory_cascade_audits(id, audit_kind, target_ref, scope_type, scope_id, actor, reason_code, outcome, counts_json, error_code, sensitivity, retention_policy, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, input.auditKind, input.targetRef, input.scope.type, input.scope.id, input.actor, input.reasonCode, input.outcome, JSON.stringify(input.counts), input.errorCode, 'normal', 'evidence-30d', input.now);
  return id;
}

function runTaskSessionDelete(host: MemoryServiceHost, kind: 'task' | 'session', id: string, caller: MemoryCaller, actor: string): MemoryTaskDataDeletionResult {
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_ID_CHARS) return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: kind + ' id must be a non-empty bounded string', counts: {} };
  if (caller === null || caller === undefined || typeof caller.userId !== 'string' || caller.userId.length === 0) return { ok: false, code: 'MEMORY_CONTEXT_UNAVAILABLE', reason: 'caller identity is required', counts: {} };
  const visible = visibleScopeKeys(caller).has(scopeKeyOf(kind, id));
  if (!visible) return { ok: false, code: 'MEMORY_NOT_FOUND', reason: kind + ' data not found', counts: {} };
  const ledger = host.requireLedger();
  const db = getLedgerDatabase(ledger);
  const now = nowIso(host.clock);
  const scope: MemoryScope = { type: kind, id };
  let counts: Record<string, number> = {};
  let auditId: string | undefined;
  try {
    ledger.transaction(() => {
      counts = cascadeTaskOrSessionDelete(db, { kind, id });
      auditId = insertCascadeAudit(host, db, { auditKind: kind === 'task' ? 'task_delete' : 'session_delete', targetRef: id, scope, actor, reasonCode: 'evaluation_data_delete', outcome: 'deleted', counts, errorCode: null, now });
    });
  } catch (error) {
    const code = safeErrorCode(error, 'cascade-failed');
    try { insertCascadeAudit(host, db, { auditKind: kind === 'task' ? 'task_delete' : 'session_delete', targetRef: id, scope, actor, reasonCode: 'evaluation_data_delete', outcome: 'failed', counts: {}, errorCode: code, now }); } catch { /* best effort */ }
    return { ok: false, code: 'MEMORY_CASCADE_DELETE_FAILED', reason: 'cascade delete failed: ' + code, counts: {}, errorCode: code, warnings: [code] };
  }
  // T17: deleting decisions/predictions/samples makes derived calibration and meta stale.
  try { (host as unknown as { rebuildCalibrationStates?: () => unknown }).rebuildCalibrationStates?.(); } catch { /* derived rebuild is fail-open */ }
  try { (host as unknown as { rebuildWorldCalibrationStates?: () => unknown }).rebuildWorldCalibrationStates?.(); } catch { /* derived rebuild is fail-open */ }
  try { (host as unknown as { rebuildMemoryMeta?: () => unknown }).rebuildMemoryMeta?.(); } catch { /* derived rebuild is fail-open */ }
  return { ok: true, counts, auditId };
}

export function deleteTaskData(host: MemoryServiceHost, taskId: string, caller: MemoryCaller): MemoryTaskDataDeletionResult {
  return runTaskSessionDelete(host, 'task', taskId, caller, 'user');
}
export function deleteSessionData(host: MemoryServiceHost, sessionId: string, caller: MemoryCaller): MemoryTaskDataDeletionResult {
  return runTaskSessionDelete(host, 'session', sessionId, caller, 'user');
}


interface RecordDeletionAuditRow {
  readonly id: string; readonly logical_id: string; readonly scope_type: string; readonly scope_id: string;
  readonly actor: string; readonly reason_code: string; readonly outcome: string; readonly deleted_at: string; readonly counts_json: string;
}

/** Numeric-only hard-delete audit rows visible to the caller's scope. */
export function listMemoryRecordDeletionAudits(host: MemoryServiceHost, caller: MemoryCaller, filter: MemoryRecordDeletionAuditFilter = {}): readonly MemoryRecordDeletionAuditEntry[] {
  if (caller === null || caller === undefined || typeof caller.userId !== 'string' || caller.userId.length === 0) return [];
  const db = getLedgerDatabase(host.requireLedger());
  const visible = visibleScopeKeys(caller);
  const where: string[] = [];
  const args: unknown[] = [];
  if (filter.logicalId !== undefined) { where.push('logical_id = ?'); args.push(filter.logicalId); }
  const clause = where.length === 0 ? '' : ' WHERE ' + where.join(' AND ');
  const limit = boundedLimit(filter);
  const rows = db.prepare('SELECT * FROM memory_record_deletion_audit' + clause + ' ORDER BY deleted_at DESC, rowid DESC LIMIT ?').all(...args, Math.min(1000, limit * 5)) as unknown as RecordDeletionAuditRow[];
  const out: MemoryRecordDeletionAuditEntry[] = [];
  for (const row of rows) {
    const scope: MemoryScope = { type: row.scope_type as MemoryScope['type'], id: row.scope_id };
    if (!visible.has(scopeKeyOf(scope.type, scope.id))) continue;
    let counts: Record<string, number> = {};
    try {
      const parsed: unknown = JSON.parse(row.counts_json);
      if (isPlain(parsed)) for (const [key, value] of Object.entries(parsed)) if (typeof value === 'number' && Number.isFinite(value)) counts[key] = value;
    } catch { counts = {}; }
    out.push({ id: row.id, logicalId: row.logical_id, scope, actor: row.actor, reasonCode: row.reason_code, outcome: row.outcome, deletedAt: row.deleted_at, counts });
    if (out.length >= limit) break;
  }
  return out;
}

export function listMemoryCascadeAudits(host: MemoryServiceHost, caller: MemoryCaller, filter: MemoryCascadeAuditFilter = {}): readonly MemoryCascadeAudit[] {
  if (caller === null || caller === undefined || typeof caller.userId !== 'string' || caller.userId.length === 0) return [];
  const visible = visibleScopeKeys(caller);
  const db = getLedgerDatabase(host.requireLedger());
  const where: string[] = [];
  const args: unknown[] = [];
  if (filter.auditKind !== undefined) { where.push('audit_kind = ?'); args.push(filter.auditKind); }
  if (filter.targetRef !== undefined) { where.push('target_ref = ?'); args.push(filter.targetRef); }
  const clause = where.length === 0 ? '' : ' WHERE ' + where.join(' AND ');
  const rows = db.prepare('SELECT * FROM memory_cascade_audits' + clause + ' ORDER BY created_at ASC, rowid ASC LIMIT ?').all(...args, Math.min(1000, boundedLimit(filter) * 5)) as unknown as CascadeAuditRow[];
  const out: MemoryCascadeAudit[] = [];
  for (const row of rows) {
    if (!visible.has(scopeKeyOf(row.scope_type as MemoryScope['type'], row.scope_id))) continue;
    out.push(cascadeAuditFromRow(row));
    if (out.length >= boundedLimit(filter)) break;
  }
  return out;
}
