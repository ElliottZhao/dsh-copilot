/** Public MemoryService collaborator for versioned context-rich MemoryRecords (T03 / #40). */
import { MemoryError, type MemoryCaller, type MemoryScope, type MemoryScopeFilter, type MemoryScopeInput } from './contracts.ts';
import {
  DEFAULT_MEMORY_CONTENT_POLICY, MEMORY_AUTHORITY_CLASSES, MEMORY_EPISTEMIC_STATUSES, MEMORY_EVIDENCE_TIERS,
  MEMORY_GOVERNANCE_STATES, MEMORY_RECORD_DURABILITY_THRESHOLD, MEMORY_RECORD_GENERATOR_VERSION,
  MEMORY_RECORD_KINDS, MEMORY_RECORD_POLICY_VERSION, MEMORY_RECORD_PRIVACY_POLICY_VERSION,
  MEMORY_RECORD_RETENTION_POLICIES, MEMORY_RECORD_TYPES, MEMORY_VALIDITY_STATES, NON_RECORD_MEMORY_TYPES,
  MEMORY_RECORD_TYPE_TO_KIND, TASK_STATE_TTL_MS,
  type ContextMemoryRecord, type MemoryAuthorityClass, type MemoryConfidenceInterval, type MemoryEpistemicStatus,
  type MemoryEvidenceTier, type MemoryGovernance, type MemoryRecordAdmissionInput, type MemoryRecordAdmissionResult,
  type MemoryRecordApplicability, type MemoryRecordContext, type MemoryRecordDurabilityAssessment,
  type MemoryRecordEvidenceRef, type MemoryRecordKindMapping, type MemoryRecordListOptions, type MemoryRecordMergeInput,
  type MemoryRecordPrivacyAuditEntry, type MemoryRecordPrivacyAuditOptions, type MemoryRecordProvenance,
  type MemoryRecordReadOptions, type MemoryRecordRetentionPolicy, type MemoryRecordRevisionInput,
  type MemoryRecordSensitivity, type MemoryUnitView, type MemoryUnitViewLastOutcome, type TaskState,
  type TaskStateListOptions, type TaskStateStatus, type MemoryRecordDeletionResult, type MemoryRecordDeletionCounts,
  type MemoryRecordKind, type MemoryRecordMemoryType, type MemoryValidity, type MemoryRecordRedactionState,
} from './record-contracts.ts';
import type { MemoryServiceHost } from './memory-service-host.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import type { MemoryLedger } from './ledger.ts';
import { requireCaller, resolveRequestedScope, resolveScopeFilter, scopeKeyOf, scopeKeyOfRow, visibleScopeKeys } from './scope.ts';
import { isHostIssuedCaller } from './caller.ts';
import { auditSpaceRecord, spaceAccessFor } from './team-acl-service.ts';
import { resolveAuthorizedScope } from './scope-authorization.ts';
import { hashText } from './safety.ts';
import { scanAndRedactMemoryContent, containsUnredactedPrivacyValue } from './record-privacy.ts';
import { nowIso } from './service-utils.ts';
import {
  getLatestVersionRow, getRecordHeader, getRecordVersionRow, listPrivacyAuditRows, listRecordRows,
  listRecordVersionRowsByEvidence, listVersionRowsForLogical, parseEvidenceIdsFromVersionJson, privacyAuditRowToEntry, recordRowToContextRecord,
  taskStateRowToTaskState,
  type MemoryRecordHeaderRow, type MemoryRecordVersionRow, type PrivacyAuditRow, type TaskStateRow,
} from './memory-record-store.ts';
import { rewriteExportPayloadForRecordDeletion } from './portability.ts';
import { purgeConflictCasesReferencing, purgeMemoryEntitiesForMemory } from './entities-service.ts';
import { purgeWorldExperimentsForMemory } from './world-experiment-service.ts';
import { deleteMediaRefsForEvidence } from './media-ref-service.ts';
import { createHash } from 'node:crypto';
import { cascadeMemoryForget, evidenceIdsForForgottenVersions } from './correct-forget-cascade.ts';
import { safeErrorCode } from './diagnostics.ts';
import { syncLegacyRowFromBridge, forgetLegacyShadowForRecord } from './legacy-record-bridge.ts';

const PIN_AUTHORITIES = new Set(['host_policy', 'user_directive', 'user_preference']);
const PIN_ACTORS = new Set(['user', 'owner', 'host', 'policy_engine']);
const SYS_POLICY_AUTHORITIES = new Set(['host_policy', 'system_policy']);
const MAX_CLAIM_CHARS = 4_000;
const MAX_CONTEXT_CHARS = 2_000;
const MAX_ITEM_CHARS = 500;
const MAX_LOCATOR_CHARS = 1_024;
const MAX_LIST_ITEMS = 64;
const MAX_EVIDENCE_REFS = 32;
const MAX_REF_CHARS = 512;
const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 200;
const DAY_MS = 86_400_000;
const AUTHORITY_PRIORITY: Readonly<Record<MemoryAuthorityClass, number>> = {
  host_policy: 1000, user_directive: 900, user_preference: 800, project_rule: 600,
  procedural_advice: 400, untrusted_observation: 100, prediction: 50,
};
const AUTHORITY_TRUST: Readonly<Record<MemoryAuthorityClass, number>> = {
  host_policy: 1, user_directive: 0.95, user_preference: 0.9, project_rule: 0.85,
  procedural_advice: 0.65, untrusted_observation: 0.2, prediction: 0.3,
};
const TRUST_SCORES: Readonly<Record<string, number>> = {
  host_policy: 1, host_verified: 1, verifier: 1, user_explicit: 0.95, user_direct: 0.9, user_directive: 0.9,
  project_rule: 0.85, project_fact: 0.85, session_log: 0.7, agent: 0.5, assistant: 0.5, model: 0.4,
  external_untrusted: 0.2, web_page: 0.2, untrusted_observation: 0.2, tool_result: 0.45,
};

interface PreparedFields {
  readonly recordKind: MemoryRecordKind | null;
  readonly memoryType: string;
  readonly claim: string;
  readonly scope: MemoryScope;
  readonly authorityClass: MemoryAuthorityClass;
  readonly epistemicStatus: MemoryEpistemicStatus;
  readonly pinned: boolean;
  readonly normativePriority: number;
  readonly episodeRef?: string | undefined;
  readonly goalSpecRef?: string | undefined;
  readonly context: MemoryRecordContext;
  readonly applicability: MemoryRecordApplicability;
  readonly evidenceRefs: readonly MemoryRecordEvidenceRef[];
  readonly verificationRefs: readonly string[];
  readonly outcomeRefs: readonly string[];
  readonly evidenceTier: MemoryEvidenceTier;
  readonly governance: MemoryGovernance;
  readonly validity: MemoryValidity;
  readonly confidenceInterval: MemoryConfidenceInterval;
  readonly sensitivity: MemoryRecordSensitivity;
  readonly language: string;
  readonly retentionPolicy: MemoryRecordRetentionPolicy;
  readonly expiresAt: string | null;
  readonly sourceEvidenceExpiresAt: string | null;
  readonly actor: string;
  readonly generatorVersion: string;
  readonly policyVersion: string;
  readonly spaceId?: string | undefined;
  readonly originRef?: string | undefined;
}

type Evaluation =
  | { readonly kind: 'failure'; readonly result: MemoryRecordAdmissionResult }
  | { readonly kind: 'task_state'; readonly result: MemoryRecordAdmissionResult }
  | { readonly kind: 'discarded'; readonly result: MemoryRecordAdmissionResult }
  | {
      readonly kind: 'record';
      readonly fields: PreparedFields;
      readonly mapping: MemoryRecordKindMapping;
      readonly durability: MemoryRecordDurabilityAssessment;
      readonly scan: ReturnType<typeof scanAndRedactMemoryContent>;
      readonly redactionNeeded: boolean;
      readonly inheritedRedacted: boolean;
      readonly now: string;
    };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

function failure(code: string, reason: string, extra: Partial<MemoryRecordAdmissionResult> = {}): MemoryRecordAdmissionResult {
  return { ok: false, accepted: false, route: 'rejected', code, reason, ...extra };
}

function safeLabel(value: unknown, fallback: string, maxChars = 128): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxChars || /[\u0000-\u001f\u007f]/u.test(trimmed)) return fallback;
  return trimmed;
}

function boundedUniqueStrings(value: unknown, maxItems = MAX_LIST_ITEMS, maxChars = MAX_ITEM_CHARS): string[] | undefined {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > maxItems) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') return undefined;
    const text = entry.trim();
    if (text.length === 0 || text.length > maxChars || /[\u0000-\u001f\u007f]/u.test(text)) return undefined;
    if (!seen.has(text)) { seen.add(text); out.push(text); }
  }
  return out;
}

function normalizeTimestamp(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return undefined;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return undefined;
  return new Date(ms).toISOString();
}

export function looksLikeTaskProgressStatement(claim: string): boolean {
  const text = claim.trim();
  if (text.length === 0 || text.length > 240) return false;
  const zhStatus = '(?:已|已经)?(?:启动|开始运行|开始|进行中|运行中|已完成|完成|暂停|阻塞|取消|结束|失败)(?:了)?';
  const zh = new RegExp('^(?:[\\p{L}\\p{N}_./ -]{1,80}?)\\s*' + zhStatus + '[。.!！]?$', 'u');
  if (zh.test(text) && /(?:工作|任务|步骤|构建|测试|部署|流程|项目|会话|子代理|代理|启动|开始|进行中|运行中|暂停|阻塞|取消|完成|结束|失败)/u.test(text)) return true;
  const en = /^(?:[A-Za-z0-9 _./:-]{1,80}\s)?(?:task|work|step|build|test|deploy|job|run|session|agent|process)\s+(?:has\s+)?(?:started|starting|begun|began|in progress|running|completed|finished|done|paused|blocked|failed)\b[.!]?$/iu;
  if (en.test(text)) return true;
  return /^(?:started|starting|completed|finished|paused|blocked|failed|running|in progress)\s+(?:work|task|step|build|test|deploy|job|run|session|agent)\b/iu.test(text);
}

function progressStatus(claim: string): TaskStateStatus {
  if (/(?:失败|failed|error)/iu.test(claim)) return 'failed';
  if (/(?:阻塞|blocked)/iu.test(claim)) return 'blocked';
  if (/(?:暂停|paused)/iu.test(claim)) return 'paused';
  if (/(?:完成|已完成|结束|completed|finished|done)/iu.test(claim)) return 'completed';
  if (/(?:进行中|运行中|正在|in progress|running)/iu.test(claim)) return 'in_progress';
  return 'starting';
}

function mapRecordKind(memoryType: string, requestedKind: unknown): MemoryRecordKindMapping {
  const requested = typeof requestedKind === 'string' && requestedKind.trim().length > 0 ? requestedKind.trim() : undefined;
  const knownType = (MEMORY_RECORD_TYPES as readonly string[]).includes(memoryType) ? memoryType as MemoryRecordMemoryType : undefined;
  if (knownType === undefined) {
    return { memoryType, requestedRecordKind: requested, recordKind: null, classified: false, reason: 'unknown or mixed memoryType stays an unclassified candidate' };
  }
  const expected = MEMORY_RECORD_TYPE_TO_KIND[knownType];
  if (requested !== undefined && requested !== expected) {
    return { memoryType, requestedRecordKind: requested, recordKind: null, classified: false, reason: 'requested recordKind does not match memoryType; kept as candidate' };
  }
  return { memoryType, ...(requested === undefined ? {} : { requestedRecordKind: requested }), recordKind: expected, classified: true, reason: 'memoryType maps deterministically to recordKind' };
}

function privacyCategory(secretCount: number, piiCount: number): 'secret' | 'pii' | 'both' {
  if (secretCount > 0 && piiCount > 0) return 'both';
  return secretCount > 0 ? 'secret' : 'pii';
}

function insertPrivacyAudit(
  host: MemoryServiceHost, ledger: MemoryLedger, scope: MemoryScope, actor: string, event: 'blocked' | 'redacted',
  category: 'secret' | 'pii' | 'both', fieldPaths: readonly string[], matchCount: number, recordRef?: string,
): MemoryRecordPrivacyAuditEntry {
  const db = getLedgerDatabase(ledger);
  const id = host.newId('pra');
  const createdAt = nowIso(host.clock);
  const safeActor = safeLabel(actor, 'agent', 64);
  db.prepare('INSERT INTO memory_record_privacy_audit(id, scope_type, scope_id, actor, event, category, field_paths_json, match_count, policy_version, record_ref, target_table, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, scope.type, scope.id, safeActor, event, category, JSON.stringify(fieldPaths), matchCount, MEMORY_RECORD_PRIVACY_POLICY_VERSION, recordRef ?? null, 'memory_record_versions', createdAt);
  return deepFreeze({
    id, scope, actor: safeActor, event, category, fieldPaths: [...fieldPaths], matchCount,
    policyVersion: MEMORY_RECORD_PRIVACY_POLICY_VERSION, ...(recordRef === undefined ? {} : { recordRef }), createdAt,
  });
}

function checkScopeFilter(optionsScope: MemoryScopeFilter | undefined, caller: MemoryCaller): Set<string> | undefined {
  const visible = visibleScopeKeys(caller);
  if (optionsScope === undefined) return visible;
  try {
    const resolved = resolveScopeFilter(optionsScope, caller);
    const out = new Set<string>();
    for (const scope of resolved) {
      const key = scopeKeyOf(scope.type, scope.id);
      if (visible.has(key)) out.add(key);
    }
    return out;
  } catch { return undefined; }
}

function effectiveNow(host: MemoryServiceHost): string { return nowIso(host.clock); }

interface EvaluateOptions {
  readonly inheritedPinned?: boolean | undefined;
  readonly inheritedRedacted?: boolean | undefined;
  readonly spaceId?: string | undefined;
  readonly originRef?: string | undefined;
  /** Internal revision path: preserve policy-engine-owned state instead of treating it as caller input. */
  readonly preservePolicyState?: { readonly evidenceTier: MemoryEvidenceTier; readonly governance: MemoryGovernance; readonly validity: MemoryValidity } | undefined;
}

function evaluateAdmission(
  host: MemoryServiceHost,
  rawInput: Record<string, unknown>,
  caller: MemoryCaller,
  scope: MemoryScope,
  options: EvaluateOptions = {},
): Evaluation {
  const ledger = host.requireLedger();
  const policy = host.config.contentPolicy ?? DEFAULT_MEMORY_CONTENT_POLICY;
  const scan = scanAndRedactMemoryContent(rawInput);
  const sanitized = isPlainRecord(scan.value) ? scan.value : {};
  const now = effectiveNow(host);
  const nowMs = Date.parse(now);
  const sensitivityRaw = typeof sanitized.sensitivity === 'string' ? sanitized.sensitivity.trim() : 'normal';
  if (sensitivityRaw === 'secret' || (scan.secretCount > 0 && policy.secrets === 'block')) {
    const paths = scan.secretCount === 0 && !scan.fieldPaths.includes('$.sensitivity')
      ? [...scan.fieldPaths, '$.sensitivity'] : scan.fieldPaths;
    const secretCount = Math.max(1, scan.secretCount);
    const audit = insertPrivacyAudit(host, ledger, scope, safeLabel(sanitized.actor, 'agent', 64), 'blocked',
      privacyCategory(secretCount, scan.piiCount), paths, Math.max(1, scan.matchCount));
    return { kind: 'failure', result: failure('MEMORY_CONTENT_BLOCKED', 'secret content is blocked by the memory content policy', { audit }) };
  }
  if (scan.piiCount > 0 && policy.pii === 'block') {
    const audit = insertPrivacyAudit(host, ledger, scope, safeLabel(sanitized.actor, 'agent', 64), 'blocked',
      privacyCategory(scan.secretCount, scan.piiCount), scan.fieldPaths, scan.matchCount);
    return { kind: 'failure', result: failure('MEMORY_CONTENT_BLOCKED', 'PII is blocked by the memory content policy', { audit }) };
  }
  if (sensitivityRaw !== 'normal' && sensitivityRaw !== 'private') {
    return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'sensitivity must be normal or private') };
  }
  const sensitivity = sensitivityRaw as MemoryRecordSensitivity;
  if (typeof sanitized.claim !== 'string' || sanitized.claim.trim().length === 0 || sanitized.claim.trim().length > MAX_CLAIM_CHARS) {
    return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'claim must be a non-empty bounded string') };
  }
  const claim = sanitized.claim.trim();
  const memoryTypeRaw = typeof sanitized.memoryType === 'string' ? sanitized.memoryType.trim() : '';
  const nonRecordType = (NON_RECORD_MEMORY_TYPES as readonly string[]).includes(memoryTypeRaw);
  if (looksLikeTaskProgressStatement(claim) || memoryTypeRaw === 'state' || memoryTypeRaw === 'task_state') {
    const db = getLedgerDatabase(ledger);
    const context = isPlainRecord(sanitized.context) ? sanitized.context : {};
    const goalRaw = context.taskGoal;
    const taskGoal = typeof goalRaw === 'string' && goalRaw.trim().length > 0 ? goalRaw.trim().slice(0, MAX_CONTEXT_CHARS) : undefined;
    const taskKey = safeLabel(sanitized.taskKey ?? caller.taskId ?? caller.sessionId, scope.id, 128);
    const status = progressStatus(claim);
    const sourceRefs: string[] = [];
    if (Array.isArray(sanitized.evidenceRefs)) {
      for (const entry of sanitized.evidenceRefs) {
        if (!isPlainRecord(entry) || typeof entry.evidenceId !== 'string') continue;
        const id = entry.evidenceId.trim().slice(0, 128);
        if (id.length > 0 && !sourceRefs.includes(id)) sourceRefs.push(id);
      }
    }
    if (Array.isArray(sanitized.sourceRefs)) {
      for (const entry of sanitized.sourceRefs) {
        if (typeof entry !== 'string') continue;
        const ref = entry.trim().slice(0, 256);
        if (ref.length > 0 && !sourceRefs.includes(ref)) sourceRefs.push(ref);
      }
    }
    const existing = db.prepare('SELECT * FROM memory_task_states WHERE scope_type = ? AND scope_id = ? AND task_key = ?')
      .get(scope.type, scope.id, taskKey) as TaskStateRow | undefined;
    const id = existing?.id ?? host.newId('tstate');
    const createdAt = existing?.created_at ?? now;
    const expiresAt = new Date(nowMs + TASK_STATE_TTL_MS).toISOString();
    let audit: MemoryRecordPrivacyAuditEntry | undefined;
    ledger.transaction(() => {
      if (existing === undefined) {
        db.prepare('INSERT INTO memory_task_states(id, scope_type, scope_id, task_key, task_id, session_id, status, statement, task_goal, next_step, blockers_json, source_refs_json, sensitivity, retention_policy, retention_status, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, scope.type, scope.id, taskKey, caller.taskId ?? null, caller.sessionId ?? null, status, claim, taskGoal ?? null, null, '[]', JSON.stringify(sourceRefs), sensitivity, 'session', 'active', expiresAt, createdAt, now);
      } else {
        db.prepare('UPDATE memory_task_states SET status = ?, statement = ?, task_goal = ?, source_refs_json = ?, sensitivity = ?, retention_status = ?, expires_at = ?, updated_at = ? WHERE id = ?')
          .run(status, claim, taskGoal ?? existing.task_goal, JSON.stringify(sourceRefs), sensitivity, 'active', expiresAt, now, id);
      }
      if (scan.matchCount > 0) {
        audit = insertPrivacyAudit(host, ledger, scope, safeLabel(sanitized.actor, 'agent', 64), 'redacted',
          privacyCategory(scan.secretCount, scan.piiCount), scan.fieldPaths, scan.matchCount, id);
      }
    });
    const row = db.prepare('SELECT * FROM memory_task_states WHERE id = ?').get(id) as TaskStateRow;
    const taskState = deepFreeze(taskStateRowToTaskState(row));
    return {
      kind: 'task_state',
      result: {
        ok: true, accepted: true, route: 'task_state', code: 'MEMORY_ROUTED_TO_TASK_STATE',
        reason: 'progress statement is retained only as TaskState and never enters the long-term ledger or learning feed',
        taskState, ...(audit === undefined ? {} : { audit }),
      },
    };
  }
  if (nonRecordType) {
    return { kind: 'failure', result: failure('MEMORY_DERIVED_VIEW_NOT_RECORD', 'state, reflection, observation, page and profile are not MemoryRecords') };
  }
  const mapping = mapRecordKind(memoryTypeRaw.length > 0 ? memoryTypeRaw : 'unknown', sanitized.recordKind);
  const contextRaw = sanitized.context;
  if (!isPlainRecord(contextRaw)) {
    return { kind: 'failure', result: failure('MEMORY_CONTEXT_INCOMPLETE', 'a context-rich MemoryRecord requires taskGoal, situation, trigger, beforeState, action and outcome') };
  }
  const contextField = (key: keyof MemoryRecordContext): string | undefined => {
    const value = contextRaw[key];
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 && trimmed.length <= MAX_CONTEXT_CHARS ? trimmed : undefined;
  };
  const context: MemoryRecordContext = {
    taskGoal: contextField('taskGoal') ?? '', situation: contextField('situation') ?? '',
    trigger: contextField('trigger') ?? '', beforeState: contextField('beforeState') ?? '',
    action: contextField('action') ?? '', outcome: contextField('outcome') ?? '',
  };
  if (Object.values(context).some((entry) => entry.length === 0)) {
    return { kind: 'failure', result: failure('MEMORY_CONTEXT_INCOMPLETE', 'a context-rich MemoryRecord requires taskGoal, situation, trigger, beforeState, action and outcome') };
  }
  let applicability: MemoryRecordApplicability;
  const applicabilityRaw = sanitized.applicability;
  if (applicabilityRaw === undefined || applicabilityRaw === null) {
    applicability = { conditions: [], exceptions: [], counterexamples: [] };
  } else {
    if (!isPlainRecord(applicabilityRaw)) return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'applicability must be an object') };
    const conditions = boundedUniqueStrings(applicabilityRaw.conditions);
    const exceptions = boundedUniqueStrings(applicabilityRaw.exceptions);
    const counterexamples = boundedUniqueStrings(applicabilityRaw.counterexamples);
    if (conditions === undefined || exceptions === undefined || counterexamples === undefined) {
      return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'applicability condition lists must contain bounded strings') };
    }
    const validFrom = normalizeTimestamp(applicabilityRaw.validFrom);
    const validTo = normalizeTimestamp(applicabilityRaw.validTo);
    if (validFrom === undefined || validTo === undefined) {
      return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'applicability validFrom/validTo must be ISO timestamps when supplied') };
    }
    if (validFrom !== null && validTo !== null && Date.parse(validFrom) > Date.parse(validTo)) {
      return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'applicability validFrom must not be after validTo') };
    }
    applicability = {
      conditions, exceptions, counterexamples,
      ...(validFrom === null ? {} : { validFrom }), ...(validTo === null ? {} : { validTo }),
    };
  }
  const evidenceRaw = sanitized.evidenceRefs;
  if (!Array.isArray(evidenceRaw) || evidenceRaw.length === 0 || evidenceRaw.length > MAX_EVIDENCE_REFS) {
    return { kind: 'failure', result: failure('MEMORY_EVIDENCE_REQUIRED', 'a MemoryRecord requires at least one bounded evidence reference') };
  }
  const evidenceRefs: MemoryRecordEvidenceRef[] = [];
  const evidenceRows: { readonly id: string; readonly recordedAt: string; readonly sourceTrust: string }[] = [];
  let sourceExpiryMs: number | null = null;
  const capExpiry = (value: number): void => {
    if (!Number.isFinite(value)) return;
    sourceExpiryMs = sourceExpiryMs === null ? value : Math.min(sourceExpiryMs, value);
  };
  for (const entry of evidenceRaw) {
    if (!isPlainRecord(entry) || typeof entry.evidenceId !== 'string' || entry.evidenceId.trim().length === 0 || entry.evidenceId.trim().length > 128) {
      return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'each evidenceRef requires a bounded evidenceId') };
    }
    const evidenceId = entry.evidenceId.trim();
    const evidenceRow = ledger.getEvidence(evidenceId);
    if (evidenceRow === undefined) return { kind: 'failure', result: failure('MEMORY_EVIDENCE_NOT_FOUND', 'referenced evidence does not exist') };
    const evidenceInScope = (evidenceRow.scope_type === scope.type && evidenceRow.scope_id === scope.id)
      || (scope.type === 'team' && visibleScopeKeys(caller).has(scopeKeyOfRow(evidenceRow)));
    if (!evidenceInScope) {
      return { kind: 'failure', result: failure('MEMORY_SCOPE_INVALID', 'referenced evidence must belong to the record scope') };
    }
    if (evidenceRow.sensitivity === 'secret') {
      const audit = insertPrivacyAudit(host, ledger, scope, safeLabel(sanitized.actor, 'agent', 64), 'blocked', 'secret', ['$.evidenceRefs'], 1);
      return { kind: 'failure', result: failure('MEMORY_CONTENT_BLOCKED', 'secret evidence cannot be referenced by a MemoryRecord', { audit }) };
    }
    if (evidenceRow.retention_status !== 'active') {
      return { kind: 'failure', result: failure('MEMORY_SOURCE_EXPIRED', 'referenced source evidence is no longer active') };
    }
    const locatorRaw = entry.locator;
    const locator = locatorRaw === undefined || locatorRaw === null || (typeof locatorRaw === 'string' && locatorRaw.trim().length === 0)
      ? evidenceRow.source_ref : locatorRaw;
    if (typeof locator !== 'string' || locator.trim().length === 0 || locator.trim().length > MAX_LOCATOR_CHARS) {
      return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'evidence locator must be a bounded string') };
    }
    const relationRaw = entry.relation;
    const relation = relationRaw === undefined || relationRaw === null ? 'supports' : relationRaw;
    if (typeof relation !== 'string' || relation.trim().length === 0 || relation.trim().length > 64)
      return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'evidence relation must be a bounded string') };
    const independenceRaw = entry.independenceKey;
    const independenceKey = independenceRaw === undefined || independenceRaw === null ? evidenceId : independenceRaw;
    if (typeof independenceKey !== 'string' || independenceKey.trim().length === 0 || independenceKey.trim().length > 256)
      return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'evidence independenceKey must be a bounded string') };
    evidenceRefs.push({ evidenceId, locator: locator.trim(), relation: relation.trim(), independenceKey: independenceKey.trim() });
    evidenceRows.push({ id: evidenceId, recordedAt: evidenceRow.recorded_at, sourceTrust: evidenceRow.source_trust });
    const evidenceDays = host.config.evidenceRetentionDays;
    if (evidenceDays > 0) capExpiry(Date.parse(evidenceRow.recorded_at) + evidenceDays * DAY_MS);
    const block = ledger.getEnvelopeBlockByEvidence(evidenceId);
    if (block !== undefined && block.valid_to !== null) capExpiry(Date.parse(block.valid_to));
  }
  if (sourceExpiryMs !== null && sourceExpiryMs <= nowMs) {
    return { kind: 'failure', result: failure('MEMORY_SOURCE_EXPIRED', 'referenced source evidence has expired') };
  }
  const verificationRefs = boundedUniqueStrings(sanitized.verificationRefs, MAX_LIST_ITEMS, MAX_REF_CHARS);
  const outcomeRefs = boundedUniqueStrings(sanitized.outcomeRefs, MAX_LIST_ITEMS, MAX_REF_CHARS);
  if (verificationRefs === undefined || outcomeRefs === undefined) {
    return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'verificationRefs and outcomeRefs must be arrays of bounded strings') };
  }
  const confidenceRaw = sanitized.confidenceInterval;
  if (!isPlainRecord(confidenceRaw)) return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'confidenceInterval is required') };
  const { low, high, n, method } = confidenceRaw;
  if (typeof low !== 'number' || !Number.isFinite(low) || low < 0 || low > 1
    || typeof high !== 'number' || !Number.isFinite(high) || high < 0 || high > 1 || low > high
    || typeof n !== 'number' || !Number.isInteger(n) || n < 0
    || typeof method !== 'string' || method.trim().length === 0 || method.trim().length > 64) {
    return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'confidenceInterval requires low<=high in [0,1], integer n>=0 and a method') };
  }
  const confidenceInterval: MemoryConfidenceInterval = { low, high, n, method: method.trim() };
  const optionalRef = (value: unknown, field: string): string | undefined | null => {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > 256) return null;
    return value.trim();
  };
  const episodeRef = optionalRef(sanitized.episodeRef, 'episodeRef');
  const goalSpecRef = optionalRef(sanitized.goalSpecRef, 'goalSpecRef');
  if (episodeRef === null || goalSpecRef === null) return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'episodeRef and goalSpecRef must be bounded strings when supplied') };
  if (sanitized.pinned !== undefined && typeof sanitized.pinned !== 'boolean') return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'pinned must be a boolean') };
  const pinned = sanitized.pinned === true;
  const authorityInput = sanitized.authorityClass;
  let authorityClass: MemoryAuthorityClass;
  if (authorityInput !== undefined) {
    if (typeof authorityInput !== 'string' || !(MEMORY_AUTHORITY_CLASSES as readonly string[]).includes(authorityInput.trim())) {
      return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'authorityClass is not a known authority class') };
    }
    authorityClass = authorityInput.trim() as MemoryAuthorityClass;
  } else {
    authorityClass = mapping.recordKind === 'prediction' ? 'prediction' : mapping.recordKind === 'rule' ? 'procedural_advice' : 'untrusted_observation';
  }
  // Authority is derived only from the host-resolved caller. Model/client-supplied actor strings are ignored.
  // Trust is carried by the host-issued caller brand (WeakSet), never by caller shape: a raw
  // `{ userId: 'owner' }` object created in-process is treated as agent-supplied.
  const trustedHostAdmission = isHostIssuedCaller(caller) && caller.isSubagent !== true && typeof caller.agentId !== 'string' && caller.userId !== 'agent' && caller.userId !== 'model';
  // An agent/subagent caller cannot self-assert a normative authority class on admission.
  if (!trustedHostAdmission) {
    authorityClass = mapping.recordKind === 'prediction' ? 'prediction' : mapping.recordKind === 'rule' ? 'procedural_advice' : 'untrusted_observation';
  }
  const actor = trustedHostAdmission
    ? (caller.userId === 'owner' || caller.userId === 'admin' || caller.userId === 'host'
      ? (SYS_POLICY_AUTHORITIES.has(authorityClass) ? 'host' : 'user')
      : caller.userId)
    : 'agent';
  if (pinned && options.inheritedPinned !== true) {
    if (!trustedHostAdmission) return { kind: 'failure', result: failure('MEMORY_PIN_REQUIRES_AUTHORITY', 'an agent or model cannot pin a MemoryRecord') };
    if (!PIN_AUTHORITIES.has(authorityClass)) return { kind: 'failure', result: failure('MEMORY_PIN_REQUIRES_AUTHORITY', 'pinned requires explicit user or host normative authority') };
    if (!PIN_ACTORS.has(actor)) return { kind: 'failure', result: failure('MEMORY_PIN_REQUIRES_AUTHORITY', 'an agent or model cannot pin a MemoryRecord') };
  }
  const epistemicInput = sanitized.epistemicStatus;
  let epistemicStatus: MemoryEpistemicStatus = 'unverified';
  if (epistemicInput !== undefined) {
    if (typeof epistemicInput !== 'string' || !(MEMORY_EPISTEMIC_STATUSES as readonly string[]).includes(epistemicInput.trim())) {
      return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'epistemicStatus is not a known epistemic status') };
    }
    epistemicStatus = epistemicInput.trim() as MemoryEpistemicStatus;
  }
  if (sanitized.normativePriority !== undefined && (typeof sanitized.normativePriority !== 'number' || !Number.isFinite(sanitized.normativePriority) || sanitized.normativePriority < 0)) {
    return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'normativePriority must be a non-negative finite number') };
  }
  const normativePriority = typeof sanitized.normativePriority === 'number' ? sanitized.normativePriority : AUTHORITY_PRIORITY[authorityClass];
  let language = 'und';
  if (sanitized.language !== undefined) {
    if (typeof sanitized.language !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/u.test(sanitized.language.trim())) {
      return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'language must be a bounded language tag') };
    }
    language = sanitized.language.trim();
  }
  // Evidence tier and governance are policy-engine state. A fresh admission can only ever create a
  // candidate active record; revisions preserve the previous policy state internally (preservePolicyState).
  let evidenceTier: MemoryEvidenceTier = options.preservePolicyState?.evidenceTier ?? 'candidate';
  let governance: MemoryGovernance = options.preservePolicyState?.governance ?? 'active';
  if (options.preservePolicyState === undefined) {
    if (sanitized.evidenceTier !== undefined) {
      if (typeof sanitized.evidenceTier !== 'string' || !(MEMORY_EVIDENCE_TIERS as readonly string[]).includes(sanitized.evidenceTier.trim())) {
        return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'evidenceTier must be candidate, provisional or established') };
      }
      const requestedTier = sanitized.evidenceTier.trim();
      if (requestedTier !== 'candidate') {
        // Only the policy engine (recordVerificationEvidence) may write evidenceTier, for any caller.
        return { kind: 'failure', result: failure('MEMORY_POLICY_ENGINE_ONLY', 'evidenceTier is written only by the policy engine; admission always starts as candidate') };
      }
    }
    if (sanitized.governance !== undefined) {
      if (typeof sanitized.governance !== 'string' || !(MEMORY_GOVERNANCE_STATES as readonly string[]).includes(sanitized.governance.trim())) {
        return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'governance is not a known state') };
      }
      if (sanitized.governance.trim() !== 'active') {
        return { kind: 'failure', result: failure('MEMORY_POLICY_ENGINE_ONLY', 'governance transitions are written only by the policy engine') };
      }
    }
    if (!trustedHostAdmission) evidenceTier = 'candidate';
    governance = 'active';
  }
  if (!mapping.classified && options.preservePolicyState === undefined) evidenceTier = 'candidate';
  const defaultRetention: MemoryRecordRetentionPolicy = evidenceTier === 'candidate' ? 'candidate-14d' : 'evidence-30d';
  let retentionPolicy: MemoryRecordRetentionPolicy = defaultRetention;
  if (sanitized.retentionPolicy !== undefined) {
    if (typeof sanitized.retentionPolicy !== 'string' || !(MEMORY_RECORD_RETENTION_POLICIES as readonly string[]).includes(sanitized.retentionPolicy.trim())) {
      return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'retentionPolicy is not a known policy') };
    }
    retentionPolicy = sanitized.retentionPolicy.trim() as MemoryRecordRetentionPolicy;
  }
  const durabilityRaw = sanitized.durability;
  if (durabilityRaw !== undefined && durabilityRaw !== null && !isPlainRecord(durabilityRaw)) {
    return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'durability must be an object') };
  }
  const durabilityObject = isPlainRecord(durabilityRaw) ? durabilityRaw : {};
  const readBoolean = (name: 'explicitKeep'): boolean | undefined => {
    const top = sanitized[name];
    const nested = durabilityObject[name];
    for (const value of [top, nested]) {
      if (value === undefined) continue;
      if (typeof value !== 'boolean') return undefined;
      return value;
    }
    return false;
  };
  const explicitKeep = readBoolean('explicitKeep');
  if (explicitKeep === undefined) return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'explicitKeep must be a boolean') };
  const readNumber = (name: string, nestedName = name): number | undefined | null => {
    for (const value of [sanitized[name], durabilityObject[nestedName]]) {
      if (value === undefined) continue;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) return null;
      return value;
    }
    return undefined;
  };
  const numericSourceTrust = readNumber('sourceTrust');
  const numericImpact = readNumber('expectedDecisionImpact');
  const numericVerifiability = readNumber('verifiability');
  const numericThreshold = readNumber('durabilityThreshold', 'threshold');
  if (numericSourceTrust === null || numericImpact === null || numericVerifiability === null || numericThreshold === null) {
    return { kind: 'failure', result: failure('MEMORY_INVALID_INPUT', 'durability factors and threshold must be numbers in [0,1]') };
  }
  const primaryEvidence = evidenceRows[0];
  const sourceTrust = numericSourceTrust ?? (primaryEvidence === undefined ? 0.4 : (TRUST_SCORES[primaryEvidence.sourceTrust] ?? 0.4));
  const expectedDecisionImpact = numericImpact ?? 0.6;
  const verifiability = numericVerifiability ?? (epistemicStatus === 'verified' || epistemicStatus === 'corroborated' ? 0.9 : verificationRefs.length > 0 ? 0.75 : 0.6);
  const threshold = numericThreshold ?? MEMORY_RECORD_DURABILITY_THRESHOLD;
  const product = sourceTrust * expectedDecisionImpact * verifiability;
  const admitted = explicitKeep || product > threshold;
  const durability: MemoryRecordDurabilityAssessment = deepFreeze({
    explicitKeep, sourceTrust, expectedDecisionImpact, verifiability, threshold, product, admitted,
  });
  if (!admitted) {
    return {
      kind: 'discarded',
      result: {
        ok: true, accepted: false, route: 'discarded', code: 'MEMORY_DURABILITY_BELOW_THRESHOLD',
        reason: 'explicitKeep is false and sourceTrust * expectedDecisionImpact * verifiability is not greater than the durability threshold',
        durability, mapping,
      },
    };
  }
  let policyDeadlineMs = Number.POSITIVE_INFINITY;
  if (retentionPolicy === 'candidate-14d') policyDeadlineMs = nowMs + 14 * DAY_MS;
  else if (retentionPolicy === 'evidence-30d') policyDeadlineMs = nowMs + 30 * DAY_MS;
  else if (retentionPolicy === 'session') policyDeadlineMs = nowMs + DAY_MS;
  let expiresMs = policyDeadlineMs;
  if (sourceExpiryMs !== null) expiresMs = Math.min(expiresMs, sourceExpiryMs);
  const expiresAt = Number.isFinite(expiresMs) ? new Date(expiresMs).toISOString() : null;
  const sourceEvidenceExpiresAt = sourceExpiryMs === null ? null : new Date(sourceExpiryMs).toISOString();
  const validToMs = applicability.validTo === undefined ? null : Date.parse(applicability.validTo);
  const validity: MemoryValidity = options.preservePolicyState?.validity ?? ((validToMs !== null && validToMs <= nowMs) || (expiresMs <= nowMs) ? 'expired' : 'current');
  return {
    kind: 'record',
    fields: {
      recordKind: mapping.recordKind, memoryType: mapping.memoryType, claim, scope, authorityClass, epistemicStatus,
      pinned, normativePriority, ...(episodeRef === undefined ? {} : { episodeRef }), ...(goalSpecRef === undefined ? {} : { goalSpecRef }),
      context, applicability, evidenceRefs, verificationRefs, outcomeRefs, evidenceTier, governance, validity,
      confidenceInterval, sensitivity, language, retentionPolicy, expiresAt, sourceEvidenceExpiresAt,
      actor, generatorVersion: safeLabel(sanitized.generatorVersion, MEMORY_RECORD_GENERATOR_VERSION, 128),
      policyVersion: safeLabel(sanitized.policyVersion, MEMORY_RECORD_POLICY_VERSION, 128),
      ...(options.spaceId === undefined ? {} : { spaceId: options.spaceId }),
      ...(options.originRef === undefined ? {} : { originRef: options.originRef }),
    },
    mapping, durability, scan, redactionNeeded: scan.matchCount > 0,
    inheritedRedacted: options.inheritedRedacted === true,
    now,
  };
}

function persistPreparedRecord(
  host: MemoryServiceHost,
  ledger: MemoryLedger,
  prepared: Extract<Evaluation, { readonly kind: 'record' }>,
  options: {
    readonly logicalId?: string | undefined;
    readonly existingHeader?: MemoryRecordHeaderRow | undefined;
    readonly supersedes: readonly string[];
    readonly mergedFrom: readonly string[];
  },
): { readonly record: ContextMemoryRecord; readonly audit?: MemoryRecordPrivacyAuditEntry | undefined } {
  const db = getLedgerDatabase(ledger);
  const fields = prepared.fields;
  const logicalId = options.logicalId ?? host.newId('mrec');
  const versionId = host.newId('mver');
  const version = options.existingHeader === undefined ? 1 : options.existingHeader.version_count + 1;
  const provenance: MemoryRecordProvenance = {
    actor: fields.actor,
    generatorVersion: fields.generatorVersion,
    policyVersion: fields.policyVersion,
    createdAt: prepared.now,
    supersedes: [...options.supersedes],
    mergedFrom: [...options.mergedFrom],
  };
  const redactionState: MemoryRecordRedactionState = prepared.redactionNeeded || prepared.inheritedRedacted ? 'redacted' : 'none';
  const contentHash = hashText(JSON.stringify({
    recordKind: fields.recordKind, memoryType: fields.memoryType, claim: fields.claim, scope: fields.scope,
    context: fields.context, applicability: fields.applicability, evidenceRefs: fields.evidenceRefs,
    verificationRefs: fields.verificationRefs, outcomeRefs: fields.outcomeRefs, confidenceInterval: fields.confidenceInterval,
    episodeRef: fields.episodeRef ?? null, goalSpecRef: fields.goalSpecRef ?? null,
    authorityClass: fields.authorityClass, epistemicStatus: fields.epistemicStatus, pinned: fields.pinned,
    normativePriority: fields.normativePriority, evidenceTier: fields.evidenceTier, governance: fields.governance,
    validity: fields.validity, sensitivity: fields.sensitivity, language: fields.language,
    retentionPolicy: fields.retentionPolicy, provenance,
  }));
  const retentionStatus = fields.validity === 'expired' ? 'expired' : 'active';
  let audit: MemoryRecordPrivacyAuditEntry | undefined;
  ledger.transaction(() => {
    if (options.existingHeader === undefined) {
      db.prepare('INSERT INTO memory_records(logical_id, scope_type, scope_id, latest_version_id, version_count, sensitivity, retention_status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(logicalId, fields.scope.type, fields.scope.id, versionId, version, fields.sensitivity, retentionStatus, prepared.now, prepared.now);
    }
    db.prepare('INSERT INTO memory_record_versions(version_id, logical_id, version, scope_type, scope_id, record_kind, memory_type, claim, context_json, applicability_json, evidence_refs_json, verification_refs_json, outcome_refs_json, confidence_interval_json, provenance_json, episode_ref, goal_spec_ref, authority_class, epistemic_status, pinned, normative_priority, evidence_tier, governance, validity, sensitivity, language, retention_policy, retention_status, expires_at, source_evidence_expires_at, content_hash, redaction_state, created_at, space_id, origin_ref) VALUES (' + Array(35).fill('?').join(', ') + ')')
      .run(
        versionId, logicalId, version, fields.scope.type, fields.scope.id, fields.recordKind, fields.memoryType, fields.claim,
        JSON.stringify(fields.context), JSON.stringify(fields.applicability), JSON.stringify(fields.evidenceRefs),
        JSON.stringify(fields.verificationRefs), JSON.stringify(fields.outcomeRefs), JSON.stringify(fields.confidenceInterval),
        JSON.stringify(provenance), fields.episodeRef ?? null, fields.goalSpecRef ?? null, fields.authorityClass,
        fields.epistemicStatus, fields.pinned ? 1 : 0, fields.normativePriority, fields.evidenceTier, fields.governance,
        fields.validity, fields.sensitivity, fields.language, fields.retentionPolicy, retentionStatus, fields.expiresAt,
        fields.sourceEvidenceExpiresAt, contentHash, redactionState, prepared.now,
        fields.spaceId ?? null, fields.originRef ?? null,
      );
    if (options.existingHeader !== undefined) {
      db.prepare('UPDATE memory_records SET latest_version_id = ?, version_count = ?, sensitivity = ?, retention_status = ?, updated_at = ? WHERE logical_id = ?')
        .run(versionId, version, fields.sensitivity, retentionStatus, prepared.now, logicalId);
    }
    if (prepared.redactionNeeded) {
      audit = insertPrivacyAudit(host, ledger, fields.scope, fields.actor, 'redacted',
        privacyCategory(prepared.scan.secretCount, prepared.scan.piiCount), prepared.scan.fieldPaths, prepared.scan.matchCount, logicalId);
    }
  });
  const row = getRecordVersionRow(db, versionId);
  if (row === undefined) throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'memory record version was not persisted');
  return { record: deepFreeze(recordRowToContextRecord(row, prepared.now)), ...(audit === undefined ? {} : { audit }) };
}

function finishRecordEvaluation(
  host: MemoryServiceHost,
  ledger: MemoryLedger,
  evaluation: Evaluation,
  options: { logicalId?: string | undefined; existingHeader?: MemoryRecordHeaderRow | undefined; supersedes: readonly string[]; mergedFrom: readonly string[] },
): MemoryRecordAdmissionResult {
  if (evaluation.kind === 'failure') return evaluation.result;
  if (evaluation.kind === 'task_state' || evaluation.kind === 'discarded') return evaluation.result;
  const persisted = persistPreparedRecord(host, ledger, evaluation, options);
  const route = evaluation.mapping.classified ? 'record' : 'candidate';
  return {
    ok: true, accepted: true, route,
    code: route === 'record' ? 'MEMORY_RECORD_ADMITTED' : 'MEMORY_RECORD_CANDIDATE',
    reason: route === 'record' ? 'context-rich record admitted' : 'unknown or mixed type admitted only as an unclassified candidate',
    record: persisted.record,
    ...(route === 'candidate' ? { candidate: persisted.record } : {}),
    ...(persisted.audit === undefined ? {} : { audit: persisted.audit }),
    durability: evaluation.durability,
    mapping: evaluation.mapping,
  };
}

export function admitMemoryRecord(
  host: MemoryServiceHost, input: MemoryRecordAdmissionInput, caller: MemoryCaller,
): MemoryRecordAdmissionResult {
  let resolvedCaller: MemoryCaller;
  try { resolvedCaller = requireCaller(caller); } catch (error) {
    return error instanceof MemoryError ? failure(error.code, error.message) : failure('MEMORY_CONTEXT_UNAVAILABLE', 'caller identity is required');
  }
  if (!isPlainRecord(input)) return failure('MEMORY_INVALID_INPUT', 'memory record input must be an object');
  let ledger: MemoryLedger;
  try { ledger = host.requireLedger(); } catch (error) {
    return error instanceof MemoryError ? failure(error.code, error.message) : failure('MEMORY_LEDGER_UNAVAILABLE', 'memory ledger is unavailable');
  }
  let scope: MemoryScope;
  let spaceId: string | undefined;
  if (input.spaceId !== undefined) {
    if (typeof input.spaceId !== 'string' || input.spaceId.length === 0 || input.spaceId.length > 128) {
      return failure('MEMORY_INVALID_INPUT', 'spaceId must be a bounded identifier');
    }
    const access = spaceAccessFor(host, input.spaceId, resolvedCaller);
    if (access === undefined || access.role === 'reader') return failure('MEMORY_SPACE_FORBIDDEN', 'caller cannot write to this space');
    if (input.scope !== undefined) {
      const requested = input.scope;
      const teamRequested = typeof requested === 'object' && requested !== null && !Array.isArray(requested)
        && (requested as { type?: unknown }).type === 'team'
        && ((requested as { id?: unknown }).id === undefined || (requested as { id?: unknown }).id === input.spaceId);
      if (!teamRequested) return failure('MEMORY_SCOPE_CONFLICT', 'a space record must use its team space scope');
    }
    scope = { type: 'team', id: input.spaceId };
    spaceId = input.spaceId;
  } else {
    try { scope = resolveRequestedScope(input.scope, resolvedCaller); } catch (error) {
      return error instanceof MemoryError ? failure(error.code, error.message) : failure('MEMORY_SCOPE_INVALID', 'scope is invalid');
    }
  }
  try {
    const evaluation = evaluateAdmission(host, input as unknown as Record<string, unknown>, resolvedCaller, scope, spaceId === undefined ? {} : { spaceId });
    const result = finishRecordEvaluation(host, ledger, evaluation, { supersedes: [], mergedFrom: [] });
    if (result.ok && result.record !== undefined && spaceId !== undefined) {
      auditSpaceRecord(host, spaceId, resolvedCaller.userId, 'record_admitted', { logicalId: result.record.logicalId, versionId: result.record.versionId });
      try { (host as unknown as { enqueueMemoryWebhookEvent?: (type: string, data: Readonly<Record<string, unknown>>) => void }).enqueueMemoryWebhookEvent?.('memory.record.admitted', { spaceId, logicalId: result.record.logicalId }); } catch { /* webhook enqueue is fail-open */ }
    }
    return result;
  } catch (error) {
    if (error instanceof MemoryError) return failure(error.code, error.message);
    throw error;
  }
}

function recordToAdmissionInput(record: ContextMemoryRecord): Record<string, unknown> {
  return {
    claim: record.claim,
    memoryType: record.memoryType,
    recordKind: record.recordKind ?? 'mixed',
    scope: record.scope,
    context: record.context,
    applicability: record.applicability,
    evidenceRefs: record.evidenceRefs,
    verificationRefs: record.verificationRefs,
    outcomeRefs: record.outcomeRefs,
    confidenceInterval: record.confidenceInterval,
    ...(record.episodeRef === undefined ? {} : { episodeRef: record.episodeRef }),
    ...(record.goalSpecRef === undefined ? {} : { goalSpecRef: record.goalSpecRef }),
    pinned: record.pinned,
    normativePriority: record.normativePriority,
    authorityClass: record.authorityClass,
    epistemicStatus: record.epistemicStatus,
    sensitivity: record.sensitivity,
    language: record.language,
    retentionPolicy: record.retentionPolicy,
    evidenceTier: record.evidenceTier,
    governance: record.governance,
    actor: record.provenance.actor,
    generatorVersion: record.provenance.generatorVersion,
    policyVersion: record.provenance.policyVersion,
    explicitKeep: true,
  };
}

export async function reviseMemoryRecord(
  host: MemoryServiceHost, input: MemoryRecordRevisionInput, caller: MemoryCaller,
): Promise<MemoryRecordAdmissionResult> {
  let resolvedCaller: MemoryCaller;
  try { resolvedCaller = requireCaller(caller); } catch (error) {
    return error instanceof MemoryError ? failure(error.code, error.message) : failure('MEMORY_CONTEXT_UNAVAILABLE', 'caller identity is required');
  }
  if (!isPlainRecord(input) || typeof input.logicalId !== 'string' || input.logicalId.length === 0 || input.logicalId.length > 128) {
    return failure('MEMORY_INVALID_INPUT', 'logicalId is required to revise a MemoryRecord');
  }
  let ledger: MemoryLedger;
  try { ledger = host.requireLedger(); } catch (error) {
    return error instanceof MemoryError ? failure(error.code, error.message) : failure('MEMORY_LEDGER_UNAVAILABLE', 'memory ledger is unavailable');
  }
  const db = getLedgerDatabase(ledger);
  const header = getRecordHeader(db, input.logicalId);
  if (header === undefined || !visibleScopeKeys(resolvedCaller).has(scopeKeyOf(header.scope_type as MemoryScope['type'], header.scope_id))) {
    return failure('MEMORY_NOT_FOUND', 'memory record not found');
  }
  const scope: MemoryScope = { type: header.scope_type as MemoryScope['type'], id: header.scope_id };
  if (input.scope !== undefined) {
    let requested: MemoryScope;
    try { requested = resolveRequestedScope(input.scope, resolvedCaller); } catch (error) {
      return error instanceof MemoryError ? failure(error.code, error.message) : failure('MEMORY_SCOPE_INVALID', 'scope is invalid');
    }
    if (requested.type !== scope.type || requested.id !== scope.id) return failure('MEMORY_SCOPE_CONFLICT', 'a MemoryRecord revision must stay in its original scope');
  }
  if (input.baseVersionId !== undefined) {
    if (typeof input.baseVersionId !== 'string' || input.baseVersionId.length === 0 || input.baseVersionId.length > 128) {
      return failure('MEMORY_INVALID_INPUT', 'baseVersionId must be a bounded string');
    }
    if (input.baseVersionId !== header.latest_version_id) return failure('MEMORY_VERSION_CONFLICT', 'baseVersionId is not the latest version of this logical record');
  }
  const previousRow = getRecordVersionRow(db, header.latest_version_id);
  if (previousRow === undefined) return failure('MEMORY_NOT_FOUND', 'memory record version not found');
  const previous = recordRowToContextRecord(previousRow, effectiveNow(host));
  // Explicit revision whitelist: policy-owned / identity / provenance fields can never be injected.
  const REVISION_FIELDS: ReadonlySet<string> = new Set([
    'claim', 'memoryType', 'recordKind', 'context', 'applicability', 'evidenceRefs', 'verificationRefs', 'outcomeRefs',
    'confidenceInterval', 'episodeRef', 'goalSpecRef', 'pinned', 'normativePriority', 'authorityClass', 'epistemicStatus',
    'sensitivity', 'language', 'retentionPolicy', 'explicitKeep', 'sourceTrust', 'expectedDecisionImpact', 'verifiability',
    'durabilityThreshold', 'generatorVersion', 'policyVersion',
  ]);
  const overrides: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input as unknown as Record<string, unknown>)) {
    if (value === undefined || !REVISION_FIELDS.has(key)) continue;
    overrides[key] = value;
  }
  const merged: Record<string, unknown> = { ...recordToAdmissionInput(previous), ...overrides, scope };
  // Evidence-tier / governance / validity transitions have exactly one writer: the policy engine.
  const attemptsStateTransition = (input.evidenceTier !== undefined && input.evidenceTier !== previous.evidenceTier)
    || (input.governance !== undefined && input.governance !== previous.governance)
    || (input.validity !== undefined && input.validity !== previous.validity);
  if (attemptsStateTransition) {
    return failure('MEMORY_POLICY_ENGINE_ONLY', 'evidenceTier, governance and validity transitions are written only by the policy engine');
  }
  const pinnedProvided = Object.prototype.hasOwnProperty.call(input, 'pinned') && input.pinned !== undefined;
  const trustedCaller = isHostIssuedCaller(resolvedCaller) && resolvedCaller.isSubagent !== true && typeof resolvedCaller.agentId !== 'string'
    && resolvedCaller.userId !== 'agent' && resolvedCaller.userId !== 'model';
  // authorityClass is normative authority: an agent/model revision can never promote itself to host_policy.
  const changesAuthority = input.authorityClass !== undefined && input.authorityClass !== previous.authorityClass;
  if (changesAuthority && !trustedCaller) {
    return failure('MEMORY_PIN_REQUIRES_AUTHORITY', 'only an explicit user or host normative act can change authorityClass');
  }
  if (previous.pinned) {
    const changesPin = pinnedProvided && input.pinned !== previous.pinned;
    if ((changesPin || changesAuthority) && !trustedCaller) {
      return failure('MEMORY_PIN_REQUIRES_AUTHORITY', 'only an explicit user or host normative act can change or clear a pinned record');
    }
  }
  try {
    const evaluation = evaluateAdmission(host, merged, resolvedCaller, scope, {
      inheritedPinned: !pinnedProvided,
      inheritedRedacted: previous.redactionState === 'redacted',
      preservePolicyState: { evidenceTier: previous.evidenceTier, governance: previous.governance, validity: previous.validity },
    });
    const revised = finishRecordEvaluation(host, ledger, evaluation, {
      logicalId: header.logical_id,
      existingHeader: header,
      supersedes: [previous.versionId],
      mergedFrom: previous.provenance.mergedFrom,
    });
    if (revised.ok) { try { syncLegacyRowFromBridge(host, header.logical_id); } catch { /* best-effort dual-write sync */ } }
    return revised;
  } catch (error) {
    if (error instanceof MemoryError) return failure(error.code, error.message);
    throw error;
  }
}

function readRecordInternal(
  host: MemoryServiceHost, ledger: MemoryLedger, ref: unknown, caller: MemoryCaller, options: MemoryRecordReadOptions = {},
): ContextMemoryRecord | undefined {
  if (typeof ref !== 'string' || ref.length === 0 || ref.length > 128) return undefined;
  if (options === null || typeof options !== 'object' || Array.isArray(options)) return undefined;
  const scopeKeys = checkScopeFilter(options.scope, caller);
  if (scopeKeys === undefined) return undefined;
  const db = getLedgerDatabase(ledger);
  let row: MemoryRecordVersionRow | undefined;
  if (options.versionId !== undefined) {
    if (typeof options.versionId !== 'string' || options.versionId.length === 0 || options.versionId.length > 128) return undefined;
    const versionRow = getRecordVersionRow(db, options.versionId);
    if (versionRow === undefined) return undefined;
    if (ref !== versionRow.version_id && ref !== versionRow.logical_id) return undefined;
    row = versionRow;
  } else {
    row = getRecordVersionRow(db, ref);
    if (row === undefined) {
      const header = getRecordHeader(db, ref);
      if (header !== undefined) row = getRecordVersionRow(db, header.latest_version_id);
    }
  }
  if (row === undefined) return undefined;
  if (!scopeKeys.has(scopeKeyOf(row.scope_type as MemoryScope['type'], row.scope_id))) return undefined;
  return deepFreeze(recordRowToContextRecord(row, effectiveNow(host)));
}

export async function getMemoryRecord(
  host: MemoryServiceHost, ref: string, caller: MemoryCaller, options: MemoryRecordReadOptions = {},
): Promise<ContextMemoryRecord | undefined> {
  let resolvedCaller: MemoryCaller;
  try { resolvedCaller = requireCaller(caller); } catch { return undefined; }
  try {
    const ledger = host.requireLedger();
    return readRecordInternal(host, ledger, ref, resolvedCaller, options);
  } catch { return undefined; }
}

export async function listMemoryRecords(
  host: MemoryServiceHost, caller: MemoryCaller, options: MemoryRecordListOptions = {},
): Promise<readonly ContextMemoryRecord[]> {
  let resolvedCaller: MemoryCaller;
  try { resolvedCaller = requireCaller(caller); } catch { return []; }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) throw new MemoryError('MEMORY_INVALID_INPUT', 'memory record list options must be an object');
  if (options.evidenceTier !== undefined && !(MEMORY_EVIDENCE_TIERS as readonly string[]).includes(options.evidenceTier as string))
    throw new MemoryError('MEMORY_INVALID_INPUT', 'evidenceTier filter is invalid');
  if (options.governance !== undefined && !(MEMORY_GOVERNANCE_STATES as readonly string[]).includes(options.governance as string))
    throw new MemoryError('MEMORY_INVALID_INPUT', 'governance filter is invalid');
  if (options.validity !== undefined && !(MEMORY_VALIDITY_STATES as readonly string[]).includes(options.validity as string))
    throw new MemoryError('MEMORY_INVALID_INPUT', 'validity filter is invalid');
  if (options.recordKind !== undefined && options.recordKind !== null && !(MEMORY_RECORD_KINDS as readonly string[]).includes(options.recordKind as string))
    throw new MemoryError('MEMORY_INVALID_INPUT', 'recordKind filter is invalid');
  if (options.limit !== undefined && (typeof options.limit !== 'number' || !Number.isInteger(options.limit) || options.limit < 1))
    throw new MemoryError('MEMORY_INVALID_INPUT', 'limit must be a positive integer');
  const scopeKeys = checkScopeFilter(options.scope, resolvedCaller);
  if (scopeKeys === undefined) return [];
  const ledger = host.requireLedger();
  const db = getLedgerDatabase(ledger);
  const limit = options.limit === undefined ? DEFAULT_LIST_LIMIT : Math.min(MAX_LIST_LIMIT, options.limit);
  const now = effectiveNow(host);
  const rows = listRecordRows(db, {
    scopeKeys, includeHistory: options.includeHistory === true, limit,
    ...(options.recordKind === undefined ? {} : { recordKind: options.recordKind }),
    ...(options.memoryType === undefined ? {} : { memoryType: options.memoryType }),
    ...(options.evidenceTier === undefined ? {} : { evidenceTier: options.evidenceTier }),
    ...(options.governance === undefined ? {} : { governance: options.governance }),
    ...(options.validity === undefined ? {} : { validity: options.validity }),
    ...(options.pinned === undefined ? {} : { pinned: options.pinned }),
  }, now);
  return rows.map((row) => deepFreeze(recordRowToContextRecord(row, now)));
}

function buildMemoryUnitView(record: ContextMemoryRecord, historyIds: readonly string[]): MemoryUnitView {
  const context = record.context;
  const contextSummary = 'Goal: ' + context.taskGoal + ' | Situation: ' + context.situation + ' | Trigger: ' + context.trigger
    + ' | Before: ' + context.beforeState + ' | Action: ' + context.action + ' | Outcome: ' + context.outcome;
  const titleSource = record.claim.length > 0 ? record.claim : '[expired memory record]';
  const title = titleSource.length <= 80 ? titleSource : titleSource.slice(0, 77) + '...';
  const lastRef = record.outcomeRefs.length > 0 ? record.outcomeRefs[record.outcomeRefs.length - 1] : undefined;
  const lastOutcome: MemoryUnitViewLastOutcome | null = lastRef === undefined ? null : { label: lastRef, ref: lastRef };
  return {
    logicalId: record.logicalId, versionId: record.versionId, kind: record.recordKind ?? 'candidate',
    recordKind: record.recordKind, title, claim: record.claim, contextSummary, scope: record.scope,
    applicability: record.applicability, evidenceTier: record.evidenceTier, governance: record.governance,
    validity: record.validity, whyRememberedRef: 'memory://' + record.logicalId + '/versions/' + record.versionId + '#why',
    lastOutcome, versionHistoryRefs: [...historyIds], pinned: record.pinned, normativePriority: record.normativePriority,
    authorityClass: record.authorityClass, sensitivity: record.sensitivity, retentionPolicy: record.retentionPolicy,
  };
}

export async function getMemoryUnitView(
  host: MemoryServiceHost, ref: string, caller: MemoryCaller, options: MemoryRecordReadOptions = {},
): Promise<MemoryUnitView | undefined> {
  let resolvedCaller: MemoryCaller;
  try { resolvedCaller = requireCaller(caller); } catch { return undefined; }
  try {
    const ledger = host.requireLedger();
    const record = readRecordInternal(host, ledger, ref, resolvedCaller, options);
    if (record === undefined) return undefined;
    const db = getLedgerDatabase(ledger);
    const historyIds = listVersionRowsForLogical(db, record.logicalId).map((row) => row.version_id);
    return deepFreeze(buildMemoryUnitView(record, historyIds));
  } catch { return undefined; }
}

export async function listMemoryUnitViews(
  host: MemoryServiceHost, caller: MemoryCaller, options: MemoryRecordListOptions = {},
): Promise<readonly MemoryUnitView[]> {
  const records = await listMemoryRecords(host, caller, options);
  const ledger = host.requireLedger();
  const db = getLedgerDatabase(ledger);
  return records.map((record) => deepFreeze(buildMemoryUnitView(record, listVersionRowsForLogical(db, record.logicalId).map((row) => row.version_id))));
}

export async function listTaskStates(
  host: MemoryServiceHost, caller: MemoryCaller, options: TaskStateListOptions = {},
): Promise<readonly TaskState[]> {
  let resolvedCaller: MemoryCaller;
  try { resolvedCaller = requireCaller(caller); } catch { return []; }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) throw new MemoryError('MEMORY_INVALID_INPUT', 'task state list options must be an object');
  const scopeKeys = checkScopeFilter(options.scope, resolvedCaller);
  if (scopeKeys === undefined) return [];
  const limit = options.limit === undefined ? DEFAULT_LIST_LIMIT : Math.min(MAX_LIST_LIMIT, Math.max(1, Math.trunc(options.limit)));
  const db = getLedgerDatabase(host.requireLedger());
  const now = effectiveNow(host);
  const rows = db.prepare('SELECT * FROM memory_task_states WHERE retention_status = ? AND expires_at > ? ORDER BY updated_at DESC, id ASC').all('active', now) as unknown as TaskStateRow[];
  return rows.filter((row) => scopeKeys.has(row.scope_type + ':' + row.scope_id)).slice(0, limit).map((row) => deepFreeze(taskStateRowToTaskState(row)));
}

export async function listMemoryRecordPrivacyAudit(
  host: MemoryServiceHost, caller: MemoryCaller, options: MemoryRecordPrivacyAuditOptions = {},
): Promise<readonly MemoryRecordPrivacyAuditEntry[]> {
  let resolvedCaller: MemoryCaller;
  try { resolvedCaller = requireCaller(caller); } catch { return []; }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) throw new MemoryError('MEMORY_INVALID_INPUT', 'privacy audit options must be an object');
  const scopeKeys = checkScopeFilter(options.scope, resolvedCaller);
  if (scopeKeys === undefined) return [];
  const limit = options.limit === undefined ? DEFAULT_LIST_LIMIT : Math.min(MAX_LIST_LIMIT, Math.max(1, Math.trunc(options.limit)));
  const db = getLedgerDatabase(host.requireLedger());
  return listPrivacyAuditRows(db, scopeKeys, limit).map((row) => deepFreeze(privacyAuditRowToEntry(row)));
}

const EMPTY_CONTEXT_JSON = JSON.stringify({ taskGoal: '', situation: '', trigger: '', beforeState: '', action: '', outcome: '' });
const EMPTY_APPLICABILITY_JSON = JSON.stringify({ conditions: [], exceptions: [], counterexamples: [] });

export async function mergeMemoryRecords(
  host: MemoryServiceHost, input: MemoryRecordMergeInput, caller: MemoryCaller,
): Promise<MemoryRecordAdmissionResult> {
  let resolvedCaller: MemoryCaller;
  try { resolvedCaller = requireCaller(caller); } catch (error) {
    return error instanceof MemoryError ? failure(error.code, error.message) : failure('MEMORY_CONTEXT_UNAVAILABLE', 'caller identity is required');
  }
  if (!isPlainRecord(input) || !Array.isArray(input.sourceRefs) || input.sourceRefs.length < 2) {
    return failure('MEMORY_INVALID_INPUT', 'mergeMemoryRecords requires at least two sourceRefs');
  }
  let ledger: MemoryLedger;
  try { ledger = host.requireLedger(); } catch (error) {
    return error instanceof MemoryError ? failure(error.code, error.message) : failure('MEMORY_LEDGER_UNAVAILABLE', 'memory ledger is unavailable');
  }
  const sources: ContextMemoryRecord[] = [];
  for (const ref of input.sourceRefs) {
    if (typeof ref !== 'string' || ref.length === 0 || ref.length > 128) return failure('MEMORY_INVALID_INPUT', 'each sourceRef must be a bounded id');
    const source = readRecordInternal(host, ledger, ref, resolvedCaller, {});
    if (source === undefined) return failure('MEMORY_NOT_FOUND', 'a merge source was not found in the caller scope');
    sources.push(source);
  }
  if (new Set(sources.map((source) => source.versionId)).size < 2) return failure('MEMORY_INVALID_INPUT', 'merge requires at least two distinct source versions');
  const first = sources[0];
  if (first === undefined) return failure('MEMORY_NOT_FOUND', 'a merge source was not found in the caller scope');
  if (sources.some((source) => source.scope.type !== first.scope.type || source.scope.id !== first.scope.id)) {
    return failure('MEMORY_SCOPE_CONFLICT', 'records from different scopes cannot be merged');
  }
  const scope = first.scope;
  if (input.scope !== undefined) {
    let requested: MemoryScope;
    try { requested = resolveRequestedScope(input.scope, resolvedCaller); } catch (error) {
      return error instanceof MemoryError ? failure(error.code, error.message) : failure('MEMORY_SCOPE_INVALID', 'scope is invalid');
    }
    if (requested.type !== scope.type || requested.id !== scope.id) return failure('MEMORY_SCOPE_CONFLICT', 'merge scope must equal the source records scope');
  }
  if (input.evidenceRefs !== undefined && !Array.isArray(input.evidenceRefs)) return failure('MEMORY_INVALID_INPUT', 'evidenceRefs must be an array');
  if ((input.verificationRefs !== undefined && (!Array.isArray(input.verificationRefs) || input.verificationRefs.some((value) => typeof value !== 'string')))
    || (input.outcomeRefs !== undefined && (!Array.isArray(input.outcomeRefs) || input.outcomeRefs.some((value) => typeof value !== 'string')))) {
    return failure('MEMORY_INVALID_INPUT', 'verificationRefs and outcomeRefs must be arrays of strings');
  }
  if (input.applicability !== undefined && !isPlainRecord(input.applicability)) return failure('MEMORY_INVALID_INPUT', 'applicability must be an object');
  const allSameType = sources.every((source) => source.memoryType === first.memoryType);
  const allSameKind = sources.every((source) => source.recordKind === first.recordKind);
  const memoryType = typeof input.memoryType === 'string' && input.memoryType.trim().length > 0
    ? input.memoryType.trim() : allSameType ? first.memoryType : 'mixed';
  let recordKind: unknown;
  if (input.recordKind !== undefined) recordKind = input.recordKind;
  else if (input.memoryType !== undefined) recordKind = undefined;
  else if (!allSameType) recordKind = 'mixed';
  else if (allSameKind && first.recordKind !== null) recordKind = first.recordKind;
  else if (allSameKind) recordKind = undefined;
  else recordKind = 'mixed';
  const inputApp = isPlainRecord(input.applicability) ? input.applicability : {};
  const stringListUnion = (key: 'conditions' | 'exceptions' | 'counterexamples'): string[] => {
    const list: string[] = [];
    for (const source of sources) for (const entry of source.applicability[key]) if (!list.includes(entry)) list.push(entry);
    if (Array.isArray(inputApp[key])) for (const entry of inputApp[key] as unknown[]) if (typeof entry === 'string' && !list.includes(entry)) list.push(entry);
    return list;
  };
  const validFromValues: string[] = [];
  for (const source of sources) if (source.applicability.validFrom !== undefined) validFromValues.push(source.applicability.validFrom);
  if (typeof inputApp.validFrom === 'string') validFromValues.push(inputApp.validFrom);
  const validToValues: string[] = [];
  for (const source of sources) if (source.applicability.validTo !== undefined) validToValues.push(source.applicability.validTo);
  if (typeof inputApp.validTo === 'string') validToValues.push(inputApp.validTo);
  const fromMs = validFromValues.map((value) => Date.parse(value)).filter(Number.isFinite);
  const toMs = validToValues.map((value) => Date.parse(value)).filter(Number.isFinite);
  const mergedApplicability: Record<string, unknown> = {
    conditions: stringListUnion('conditions'), exceptions: stringListUnion('exceptions'), counterexamples: stringListUnion('counterexamples'),
  };
  if (fromMs.length > 0) mergedApplicability.validFrom = new Date(Math.max(...fromMs)).toISOString();
  if (toMs.length > 0) mergedApplicability.validTo = new Date(Math.min(...toMs)).toISOString();
  const evidenceRefs: unknown[] = [];
  const evidenceKeys = new Set<string>();
  for (const source of sources) {
    for (const ref of source.evidenceRefs) {
      const key = JSON.stringify(ref);
      if (!evidenceKeys.has(key)) { evidenceKeys.add(key); evidenceRefs.push(ref); }
    }
  }
  if (Array.isArray(input.evidenceRefs)) {
    for (const ref of input.evidenceRefs) {
      const key = JSON.stringify(ref);
      if (!evidenceKeys.has(key)) { evidenceKeys.add(key); evidenceRefs.push(ref); }
    }
  }
  const refUnion = (key: 'verificationRefs' | 'outcomeRefs'): string[] => {
    const out: string[] = [];
    for (const source of sources) for (const value of source[key]) if (!out.includes(value)) out.push(value);
    if (Array.isArray(input[key])) for (const value of input[key] as string[]) if (!out.includes(value)) out.push(value);
    return out;
  };
  const confidenceInterval = input.confidenceInterval !== undefined
    ? input.confidenceInterval
    : {
        low: Math.min(...sources.map((source) => source.confidenceInterval.low)),
        high: Math.max(...sources.map((source) => source.confidenceInterval.high)),
        n: sources.reduce((sum, source) => sum + source.confidenceInterval.n, 0),
        method: 'merged',
      };
  const claims: string[] = [];
  for (const source of sources) if (!claims.includes(source.claim)) claims.push(source.claim);
  const mergedClaim = typeof input.claim === 'string' ? input.claim : claims.join(' / ');
  const allSameAuthority = sources.every((source) => source.authorityClass === first.authorityClass);
  const allSameEpistemic = sources.every((source) => source.epistemicStatus === first.epistemicStatus);
  const merged: Record<string, unknown> = {
    claim: mergedClaim, memoryType, ...(recordKind === undefined ? {} : { recordKind }), scope,
    context: input.context ?? first.context, applicability: mergedApplicability,
    evidenceRefs, verificationRefs: refUnion('verificationRefs'), outcomeRefs: refUnion('outcomeRefs'), confidenceInterval,
    ...(input.episodeRef !== undefined ? { episodeRef: input.episodeRef } : first.episodeRef !== undefined ? { episodeRef: first.episodeRef } : {}),
    ...(input.goalSpecRef !== undefined ? { goalSpecRef: input.goalSpecRef } : first.goalSpecRef !== undefined ? { goalSpecRef: first.goalSpecRef } : {}),
    pinned: input.pinned ?? false,
    normativePriority: input.normativePriority ?? Math.max(...sources.map((source) => source.normativePriority)),
    authorityClass: input.authorityClass ?? (allSameAuthority ? first.authorityClass : 'untrusted_observation'),
    epistemicStatus: input.epistemicStatus ?? (allSameEpistemic ? first.epistemicStatus : 'unverified'),
    sensitivity: input.sensitivity ?? (sources.some((source) => source.sensitivity === 'private') ? 'private' : 'normal'),
    language: input.language ?? first.language,
    retentionPolicy: input.retentionPolicy ?? 'evidence-30d',
    evidenceTier: input.evidenceTier ?? 'candidate',
    governance: input.governance ?? 'active',
    actor: input.actor ?? 'agent',
    ...(input.generatorVersion === undefined ? {} : { generatorVersion: input.generatorVersion }),
    ...(input.policyVersion === undefined ? {} : { policyVersion: input.policyVersion }),
    explicitKeep: input.explicitKeep ?? true,
    ...(input.sourceTrust === undefined ? {} : { sourceTrust: input.sourceTrust }),
    ...(input.expectedDecisionImpact === undefined ? {} : { expectedDecisionImpact: input.expectedDecisionImpact }),
    ...(input.verifiability === undefined ? {} : { verifiability: input.verifiability }),
    ...(input.durabilityThreshold === undefined ? {} : { durabilityThreshold: input.durabilityThreshold }),
    ...(input.durability === undefined ? {} : { durability: input.durability }),
  };
  try {
    const evaluation = evaluateAdmission(host, merged, resolvedCaller, scope, {
      inheritedPinned: false, inheritedRedacted: sources.some((source) => source.redactionState === 'redacted'),
    });
    return finishRecordEvaluation(host, ledger, evaluation, { supersedes: [], mergedFrom: sources.map((source) => source.versionId) });
  } catch (error) {
    if (error instanceof MemoryError) return failure(error.code, error.message);
    throw error;
  }
}

function rewriteExportCopiesForRecord(ledger: MemoryLedger, logicalId: string): { rewritten: number; deleted: number; warnings: string[] } {
  let rewritten = 0;
  let deleted = 0;
  const warnings: string[] = [];
  for (const copy of ledger.listExportCopies()) {
    let parsed: unknown;
    try { parsed = JSON.parse(copy.payload_json); } catch { ledger.deleteExportCopy(copy.id); deleted += 1; continue; }
    let result: { readonly payload: unknown; readonly changed: boolean };
    try { result = rewriteExportPayloadForRecordDeletion(parsed as never, logicalId); }
    catch { ledger.deleteExportCopy(copy.id); deleted += 1; continue; }
    if (!result.changed) continue;
    try {
      const payloadJson = JSON.stringify(result.payload);
      const summary = (result.payload as { summary?: unknown }).summary;
      const sha256 = createHash('sha256').update(payloadJson).digest('hex');
      ledger.updateExportCopy(copy.id, sha256, Buffer.byteLength(payloadJson, 'utf8'), JSON.stringify(summary ?? {}), payloadJson);
      rewritten += 1;
    } catch { warnings.push('export-copy-rewrite-failed'); }
  }
  return { rewritten, deleted, warnings };
}

export async function forgetMemoryRecord(
  host: MemoryServiceHost, ref: string, reason: string, caller: MemoryCaller, scope?: MemoryScopeFilter,
  options?: { readonly extraVisibleKeys?: ReadonlySet<string> | undefined },
): Promise<MemoryRecordDeletionResult> {
  if (typeof ref !== 'string' || ref.length === 0 || ref.length > 128) {
    return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'memory record id must be a non-empty bounded string', deleted: false };
  }
  let resolvedCaller: MemoryCaller;
  try { resolvedCaller = requireCaller(caller); } catch (error) {
    return { ok: false, code: 'MEMORY_CONTEXT_UNAVAILABLE', reason: 'caller identity is required', deleted: false };
  }
  const visible = visibleScopeKeys(resolvedCaller);
  if (options?.extraVisibleKeys !== undefined) for (const key of options.extraVisibleKeys) visible.add(key as never);
  let scopeKeys = visible;
  if (scope !== undefined) {
    const access = resolveAuthorizedScope(scope, resolvedCaller);
    if (!access.ok) return { ok: false, code: access.code, reason: access.reason, deleted: false };
    scopeKeys = new Set([...access.scopeKeys].filter((key) => visible.has(key)));
  }
  let ledger: MemoryLedger;
  try { ledger = host.requireLedger(); } catch (error) {
    return { ok: false, code: error instanceof MemoryError ? error.code : 'MEMORY_LEDGER_UNAVAILABLE', reason: 'memory ledger is unavailable', deleted: false };
  }
  const db = getLedgerDatabase(ledger);
  let header: MemoryRecordHeaderRow | undefined;
  let logicalId: string | undefined;
  const versionRow = getRecordVersionRow(db, ref);
  if (versionRow !== undefined) {
    logicalId = versionRow.logical_id;
    header = getRecordHeader(db, versionRow.logical_id);
  } else {
    header = getRecordHeader(db, ref);
    logicalId = header?.logical_id;
  }
  if (header === undefined || logicalId === undefined) {
    const deletedRow = db.prepare('SELECT scope_type, scope_id FROM memory_record_deletion_audit WHERE logical_id = ? ORDER BY deleted_at DESC LIMIT 1').get(ref) as { scope_type: string; scope_id: string } | undefined;
    if (deletedRow !== undefined && scopeKeys.has(scopeKeyOf(deletedRow.scope_type as MemoryScope['type'], deletedRow.scope_id))) {
      return { ok: true, logicalId: ref, deleted: false, alreadyDeleted: true, code: 'MEMORY_RECORD_ALREADY_DELETED' };
    }
    return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'memory record not found', logicalId: ref, deleted: false };
  }
  const recordScopeKey = scopeKeyOf(header.scope_type as MemoryScope['type'], header.scope_id);
  if (!scopeKeys.has(recordScopeKey)) return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'memory record not found', logicalId, deleted: false };
  const now = effectiveNow(host);
  let versions = 0;
  let cascadeCounts: Record<string, number> = {};
  let nonzeroCascade: Record<string, number> = {};
  let forgottenSpaceId: string | undefined;
  try { forgottenSpaceId = (db.prepare('SELECT space_id FROM memory_record_versions WHERE logical_id = ? AND space_id IS NOT NULL LIMIT 1').get(logicalId) as { space_id?: string } | undefined)?.space_id; } catch { /* pre-v10 column absent */ }
  try {
    ledger.transaction(() => {
      const versionRows = listVersionRowsForLogical(db, logicalId as string);
      versions = versionRows.length;
      const evidenceIds = evidenceIdsForForgottenVersions(versionRows);
      db.prepare('DELETE FROM memory_record_privacy_audit WHERE record_ref = ?').run(logicalId);
      cascadeCounts = cascadeMemoryForget(db, logicalId as string, versionRows.map((row) => row.version_id), evidenceIds, now);
      // T16: deleting a memory clears only MediaRef index rows; the original media file is never touched.
      const otherRefs = listRecordVersionRowsByEvidence(db, evidenceIds).filter((row) => row.logical_id !== logicalId);
      const stillUsedEvidence = new Set(otherRefs.flatMap((row) => parseEvidenceIdsFromVersionJson(row.evidence_refs_json)));
      for (const id of evidenceIds) { try { if (ledger.listCommitmentsByEvidence(id).length > 0) stillUsedEvidence.add(id); } catch { /* legacy link table absent */ } }
      const clearedMedia = deleteMediaRefsForEvidence(db, evidenceIds.filter((id) => !stillUsedEvidence.has(id)));
      if (clearedMedia > 0) cascadeCounts = { ...cascadeCounts, mediaRefs: clearedMedia };
      // T11: entity mentions/aliases, conflict cases and world experiments cascade in the same transaction.
      const entityPurge = purgeMemoryEntitiesForMemory(db, 'record', logicalId as string);
      const conflictCases = purgeConflictCasesReferencing(db, [logicalId as string, ...versionRows.map((row) => row.version_id)], evidenceIds);
      const worldExperiments = purgeWorldExperimentsForMemory(db, logicalId as string, evidenceIds);
      cascadeCounts = {
        ...cascadeCounts,
        ...(entityPurge.mentions > 0 ? { entityMentions: entityPurge.mentions } : {}),
        ...(entityPurge.entities > 0 ? { entities: entityPurge.entities } : {}),
        ...(entityPurge.aliases > 0 ? { entityAliases: entityPurge.aliases } : {}),
        ...(conflictCases > 0 ? { conflictCases } : {}),
        ...(worldExperiments > 0 ? { worldExperiments } : {}),
      };
      nonzeroCascade = Object.fromEntries(Object.entries(cascadeCounts).filter(([, value]) => value > 0));
      db.prepare('DELETE FROM memory_record_versions WHERE logical_id = ?').run(logicalId);
      db.prepare('DELETE FROM memory_records WHERE logical_id = ?').run(logicalId);
      // A deleted versioned record must not survive through its legacy shadow commitment/mapping.
      const shadowIds = forgetLegacyShadowForRecord(host, logicalId as string);
      const shadowCleanup = { entityMentions: 0, entityAliases: 0, entities: 0, conflictCases: 0, worldExperiments: 0 };
      for (const shadowId of shadowIds) {
        try { const p = purgeMemoryEntitiesForMemory(db, 'commitment', shadowId, []); shadowCleanup.entityMentions += p.mentions; shadowCleanup.entityAliases += p.aliases; shadowCleanup.entities += p.entities; } catch { /* derived cleanup is best-effort */ }
        try { shadowCleanup.conflictCases += purgeConflictCasesReferencing(db, [shadowId], []); } catch { /* derived cleanup is best-effort */ }
        try { shadowCleanup.worldExperiments += purgeWorldExperimentsForMemory(db, shadowId, []); } catch { /* derived cleanup is best-effort */ }
      }
      for (const [key, value] of Object.entries(shadowCleanup)) if (value > 0) cascadeCounts[key] = (cascadeCounts[key] ?? 0) + value;
      nonzeroCascade = Object.fromEntries(Object.entries(cascadeCounts).filter(([, value]) => value > 0));
      const counts: MemoryRecordDeletionCounts = { records: 1, versions, ...nonzeroCascade };
      db.prepare('INSERT INTO memory_record_deletion_audit(id, logical_id, scope_type, scope_id, actor, reason_code, outcome, deleted_at, counts_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(host.newId('mdel'), logicalId, header!.scope_type, header!.scope_id, safeLabel(caller?.userId, 'user', 64), 'hard_delete_record', 'deleted', now, JSON.stringify(counts));
    });
  } catch (error) {
    const errorCode = safeErrorCode(error, 'cascade-failed');
    try {
      db.prepare('INSERT INTO memory_cascade_audits(id, audit_kind, target_ref, scope_type, scope_id, actor, reason_code, outcome, counts_json, error_code, sensitivity, retention_policy, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(host.newId('caud'), 'memory_forget', logicalId as string, header!.scope_type, header!.scope_id, safeLabel(caller?.userId, 'user', 64), 'hard_delete_record', 'failed', '{}', errorCode, 'normal', 'evidence-30d', now);
    } catch { /* best-effort numeric failure audit */ }
    return { ok: false, code: 'MEMORY_CASCADE_DELETE_FAILED', reason: 'cascade delete failed: ' + errorCode, logicalId: logicalId as string, deleted: false, warnings: [errorCode] };
  }
  try { (host as unknown as { rebuildCalibrationStates?: () => unknown }).rebuildCalibrationStates?.(); } catch { /* derived calibration rebuild is fail-open */ }
  try { (host as unknown as { rebuildWorldCalibrationStates?: () => unknown }).rebuildWorldCalibrationStates?.(); } catch { /* derived world calibration rebuild is fail-open */ }
  try { (host as unknown as { rebuildMemoryMeta?: () => unknown }).rebuildMemoryMeta?.(); } catch { /* derived meta rebuild is fail-open */ }
  try {
    const { revokeMemorySkillsForDeletedRule } = await import('./procedural-skills-service.ts');
    await revokeMemorySkillsForDeletedRule(host, logicalId as string);
  } catch { /* linked-skill revocation is fail-open after the authoritative record delete */ }
  if (forgottenSpaceId !== undefined) {
    auditSpaceRecord(host, forgottenSpaceId, resolvedCaller.userId, 'record_forgotten', { logicalId, versions });
    try { (host as unknown as { enqueueMemoryWebhookEvent?: (type: string, data: Readonly<Record<string, unknown>>) => void }).enqueueMemoryWebhookEvent?.('memory.record.forgotten', { spaceId: forgottenSpaceId, logicalId }); } catch { /* webhook enqueue is fail-open */ }
  }
  const copies = rewriteExportCopiesForRecord(ledger, logicalId);
  const warnings = [...copies.warnings];
  const checkpoint = ledger.checkpoint('TRUNCATE');
  if (!checkpoint.ok) warnings.push(checkpoint.busy ? 'wal-checkpoint-busy' : 'wal-checkpoint-failed');
  void reason;
  return {
    ok: true, logicalId, deleted: true, counts: { records: 1, versions, ...nonzeroCascade },
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export function sweepMemoryRecordRetention(host: MemoryServiceHost, ledger: MemoryLedger, now: string): {
  readonly expiredMemoryRecordCount: number; readonly expiredMemoryRecordVersionCount: number; readonly expiredTaskStateCount: number;
} {
  const db = getLedgerDatabase(ledger);
  let expiredMemoryRecordCount = 0;
  let expiredMemoryRecordVersionCount = 0;
  let expiredTaskStateCount = 0;
  ledger.transaction(() => {
    const due = db.prepare('SELECT * FROM memory_record_versions WHERE retention_status = ? AND expires_at IS NOT NULL AND expires_at <= ? ORDER BY logical_id ASC, version ASC').all('active', now) as unknown as MemoryRecordVersionRow[];
    for (const row of due) {
      const changed = db.prepare('UPDATE memory_record_versions SET claim = ?, context_json = ?, applicability_json = ?, episode_ref = NULL, goal_spec_ref = NULL, validity = ?, retention_status = ?, redaction_state = ? WHERE version_id = ? AND retention_status = ?')
        .run('', EMPTY_CONTEXT_JSON, EMPTY_APPLICABILITY_JSON, 'expired', 'expired', 'expired', row.version_id, 'active');
      if (Number(changed.changes) === 0) continue;
      expiredMemoryRecordVersionCount += 1;
      const header = getRecordHeader(db, row.logical_id);
      if (header !== undefined && header.latest_version_id === row.version_id && header.retention_status === 'active') {
        const headerChanged = db.prepare('UPDATE memory_records SET retention_status = ?, updated_at = ? WHERE logical_id = ? AND retention_status = ?')
          .run('expired', now, row.logical_id, 'active');
        if (Number(headerChanged.changes) > 0) expiredMemoryRecordCount += 1;
      }
    }
    const states = db.prepare('DELETE FROM memory_task_states WHERE expires_at <= ? OR retention_status <> ?').run(now, 'active');
    expiredTaskStateCount = Number(states.changes);
  });
  return { expiredMemoryRecordCount, expiredMemoryRecordVersionCount, expiredTaskStateCount };
}

export function purgeMemoryRecordsForEvidence(
  db: import('./sqlite-backend.ts').SqliteDatabase, evidenceIds: readonly string[], now: string,
): MemoryRecordDeletionCounts {
  const affected = listRecordVersionRowsByEvidence(db, evidenceIds);
  const grouped = new Map<string, MemoryRecordVersionRow[]>();
  for (const row of affected) {
    const list = grouped.get(row.logical_id) ?? [];
    list.push(row);
    grouped.set(row.logical_id, list);
  }
  let records = 0;
  let versions = 0;
  for (const [logicalId, rows] of grouped) {
    const header = getRecordHeader(db, logicalId);
    if (header === undefined) continue;
    db.prepare('DELETE FROM memory_record_privacy_audit WHERE record_ref = ?').run(logicalId);
    // T17: evidence-triggered record removal uses the same full derived cascade as forgetMemoryRecord.
    cascadeMemoryForget(db, logicalId, rows.map((row) => row.version_id), evidenceIdsForForgottenVersions(rows), now);
    purgeMemoryEntitiesForMemory(db, 'record', logicalId);
    purgeConflictCasesReferencing(db, [logicalId, ...rows.map((row) => row.version_id)], evidenceIds);
    purgeWorldExperimentsForMemory(db, logicalId, evidenceIds);
    const removedVersions = Number(db.prepare('DELETE FROM memory_record_versions WHERE logical_id = ?').run(logicalId).changes);
    const removedRecords = Number(db.prepare('DELETE FROM memory_records WHERE logical_id = ?').run(logicalId).changes);
    if (removedRecords > 0) {
      records += removedRecords;
      versions += removedVersions > 0 ? removedVersions : rows.length;
      const counts: MemoryRecordDeletionCounts = { records: removedRecords, versions: removedVersions > 0 ? removedVersions : rows.length };
      db.prepare('INSERT INTO memory_record_deletion_audit(id, logical_id, scope_type, scope_id, actor, reason_code, outcome, deleted_at, counts_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('mdel_' + createHash('sha256').update(logicalId + '|' + now).digest('hex').slice(0, 24), logicalId, header.scope_type, header.scope_id, 'system', 'evidence_forgotten', 'deleted', now, JSON.stringify(counts));
    }
  }
  return { records, versions };
}

export function countMemoryRecordEvidenceReferences(
  db: import('./sqlite-backend.ts').SqliteDatabase, evidenceIds: readonly string[],
): { readonly referencedEvidenceIds: ReadonlySet<string>; readonly recordCount: number } {
  const wanted = new Set(evidenceIds);
  const rows = listRecordVersionRowsByEvidence(db, evidenceIds);
  const referenced = new Set<string>();
  for (const row of rows) {
    for (const id of parseEvidenceIdsFromVersionJson(row.evidence_refs_json)) if (wanted.has(id)) referenced.add(id);
  }
  return { referencedEvidenceIds: referenced, recordCount: new Set(rows.map((row) => row.logical_id)).size };
}
