

import {
  MAX_MEMORY_CONTENT_CHARS,
  MemoryError,
  type MemoryCaller,
  type MemoryKind,
  type MemoryScope,
  TASK_EXPERIENCE_LABEL,
  TASK_EXPERIENCE_LAYER,
  TASK_EXPERIENCE_NOTICE,
  TASK_EXPERIENCE_RECORD_TYPE,
  type TaskExperienceCallerSearchOptions,
  type TaskExperienceEvidenceRef,
  type TaskExperienceLineage,
  type TaskExperienceOutcome,
  type TaskExperiencePromotionInput,
  type TaskExperiencePromotionResult,
  type TaskExperienceRecord,
  type TaskExperienceRecordInput,
  type TaskExperienceSearchResult,
  type TaskExperienceStatus,
} from './contracts.ts';
import type {
  TaskExperienceRow,
} from './ledger.ts';

import { containsSecretLikeText } from './secrets.ts';
import { boundedText, hashText } from './safety.ts';
import {
  requireCaller,
  resolveRequestedScope,
} from './scope.ts';

import {
  isMemoryKind,
  isTaskExperienceStatus,
  nowIso,
  parseTaskExperienceEvidenceRefs,
  parseTaskExperienceLineage,
  parseTaskExperienceStringArray,
  queryTerms,
  safeBoundedStringList,
  taskExperienceHaystack,
} from './service-utils.ts';
import type { MemoryServiceHost } from './memory-service-host.ts';
import { createCommitment, toRecord } from './commitment-records.ts';
import { getTaskExperienceProvenance, inferTaskExperienceSource, upsertTaskExperienceProvenance } from './procedural-skills-store.ts';
import type { TaskExperienceSource } from './procedural-skills-contracts.ts';
import type { TaskOutcomeClass } from './evaluation-contracts.ts';

/** Extracted collaborator; behavior moved verbatim from MemoryService. */

export function toTaskExperienceRecord(host: MemoryServiceHost, row: TaskExperienceRow): TaskExperienceRecord {
  const status: TaskExperienceStatus = isTaskExperienceStatus(row.status) ? row.status : 'candidate';
  const outcome: TaskExperienceOutcome = row.outcome === 'negative_candidate' ? 'negative_candidate' : 'success';
  const lineage = parseTaskExperienceLineage(row.lineage_json, row);
  const promoted = row.promoted_commitment_id !== null;
  const provenance = host.ledger === undefined ? undefined : getTaskExperienceProvenance(host.ledger, row.id);
  const fallbackSource = inferTaskExperienceSource(row.provider);
  const sourceKind: TaskExperienceSource = provenance?.sourceKind ?? fallbackSource;
  const trusted = provenance?.trusted ?? (sourceKind === 'main_agent' || sourceKind === 'local_subagent');
  const outcomeClass: TaskOutcomeClass = provenance?.outcomeClass ?? (outcome === 'success' ? 'completed_unverified' : 'failed');
  const verificationRunIds = provenance?.verificationRunIds ?? [];
  return {
    id: row.id,
    recordType: TASK_EXPERIENCE_RECORD_TYPE,
    layer: TASK_EXPERIENCE_LAYER,
    label: TASK_EXPERIENCE_LABEL,
    status,
    outcome,
    taskScope: { type: 'task', id: row.task_id },
    taskId: row.task_id,
    projectId: row.project_id ?? undefined,
    lineage,
    childSessionId: row.child_session_id,
    runId: row.run_id,
    provider: row.provider,
    stopReason: row.stop_reason,
    resultSummary: row.result_summary,
    validatedFindings: parseTaskExperienceStringArray(row.validated_findings_json),
    failureModes: parseTaskExperienceStringArray(row.failure_modes_json),
    lessons: parseTaskExperienceStringArray(row.lessons_json),
    evidenceRefs: parseTaskExperienceEvidenceRefs(row.evidence_refs_json),
    trusted,
    sourceKind,
    outcomeClass,
    verificationRunIds,
    ...(provenance !== undefined && provenance.intent.length > 0 ? { intent: provenance.intent } : {}),
    candidate: status === 'candidate',
    historical: true,
    active: false,
    recordedAt: row.recorded_at,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    updatedAt: row.updated_at,
    promotedCommitmentId: row.promoted_commitment_id ?? undefined,
    promotedAt: row.promoted_at ?? undefined,
    promotionMethod: row.promotion_method ?? undefined,
    promotion: {
      state: promoted ? 'promoted' : 'not_promoted',
      requires: ['rule', 'user_confirmation'],
    },
  };
}

export function hasTaskExperience(host: MemoryServiceHost, childSessionId: string, runId: string): boolean {
  const ledger = host.ledger;
  if (ledger === undefined) return false;
  try {
    return ledger.getTaskExperienceByActivation(childSessionId, runId) !== undefined;
  } catch {
    return false;
  }
}

export async function getTaskExperienceForCaller(host: MemoryServiceHost, id: string, caller: MemoryCaller): Promise<TaskExperienceRecord | undefined> {
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) return undefined;
  const resolvedCaller = requireCaller(caller);
  const row = host.requireLedger().getTaskExperience(id);
  if (row === undefined) return undefined;
  const visibleTask = typeof resolvedCaller.taskId === 'string' && resolvedCaller.taskId.length > 0 && row.task_id === resolvedCaller.taskId;
  const visibleProject = typeof resolvedCaller.projectId === 'string' && resolvedCaller.projectId.length > 0
    && row.project_id !== null && row.project_id === resolvedCaller.projectId;
  if (!visibleTask && !visibleProject) return undefined;
  return toTaskExperienceRecord(host, row);
}

export async function recordTaskExperience(host: MemoryServiceHost, input: TaskExperienceRecordInput): Promise<{ inserted: boolean; record?: TaskExperienceRecord }> {
  if (input === null || typeof input !== 'object') {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'task experience input is required');
  }
  if (typeof input.childSessionId !== 'string' || input.childSessionId.length === 0
    || typeof input.runId !== 'string' || input.runId.length === 0
    || typeof input.taskId !== 'string' || input.taskId.length === 0) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'task experience requires taskId, childSessionId and runId');
  }
  if (input.outcome !== 'success' && input.outcome !== 'negative_candidate') {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'outcome must be success or negative_candidate');
  }
  if (input.lineage === null || typeof input.lineage !== 'object') {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'task experience lineage is required');
  }
  const ledger = host.requireLedger();
  const existingRow = ledger.getTaskExperienceByActivation(input.childSessionId, input.runId);
  if (existingRow !== undefined) {
    return { inserted: false, record: toTaskExperienceRecord(host, existingRow) };
  }
  const now = nowIso(host.clock);
  const recordedAt = typeof input.recordedAt === 'string' && Number.isFinite(Date.parse(input.recordedAt)) ? input.recordedAt : now;
  const startedAt = typeof input.startedAt === 'string' && Number.isFinite(Date.parse(input.startedAt)) ? input.startedAt : recordedAt;
  const endedAt = typeof input.endedAt === 'string' && Number.isFinite(Date.parse(input.endedAt)) ? input.endedAt : recordedAt;
  const negative = input.outcome === 'negative_candidate';
  const stopReason = boundedText(typeof input.stopReason === 'string' && input.stopReason.length > 0 ? input.stopReason : 'unknown', 80) || 'unknown';
  const sourceKind: TaskExperienceSource = input.sourceKind ?? inferTaskExperienceSource(typeof input.provider === 'string' ? input.provider : '');
  const trusted = sourceKind === 'main_agent' || sourceKind === 'local_subagent';
  const outcomeClass: TaskOutcomeClass = (() => {
    const requested = input.outcomeClass;
    const allowed: readonly TaskOutcomeClass[] = ['verified_success', 'completed_unverified', 'failed', 'cancelled', 'corrected', 'timeout'];
    if (typeof requested === 'string' && allowed.includes(requested)) return requested;
    return input.outcome === 'success' ? 'completed_unverified' : 'failed';
  })();
  const verificationRunIds: string[] = Array.isArray(input.verificationRunIds)
    ? input.verificationRunIds.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0 && entry.length <= 128).slice(0, 32)
    : [];
  const intent = typeof input.intent === 'string' && !containsSecretLikeText(input.intent)
    ? boundedText(input.intent.replace(/[\u0000-\u001f]+/gu, ' ').trim(), 300) : '';
  let summary = typeof input.resultSummary === 'string' && !containsSecretLikeText(input.resultSummary)
    ? boundedText(input.resultSummary, host.config.maxExcerptChars)
    : '';
  if (summary.length === 0) {
    summary = negative
      ? `Activation ended with stopReason ${stopReason}; minimal negative candidate only.`
      : 'Activation completed without a captured final assistant message.';
  }
  const findings = negative ? [] : safeBoundedStringList(input.validatedFindings, 8, 240);
  const failureModes = negative
    ? [stopReason]
    : safeBoundedStringList(input.failureModes, 8, 200);
  const lessons = negative ? [] : safeBoundedStringList(input.lessons, 8, 200);
  const evidenceRefs: TaskExperienceEvidenceRef[] = [];
  if (Array.isArray(input.evidenceRefs)) {
    for (const ref of input.evidenceRefs) {
      if (evidenceRefs.length >= (negative ? 1 : 12)) break;
      if (ref === null || typeof ref !== 'object') continue;
      if (typeof ref.sessionId !== 'string' || typeof ref.seq !== 'number'
        || typeof ref.eventType !== 'string' || typeof ref.sourceKind !== 'string'
        || typeof ref.sourceRef !== 'string' || typeof ref.time !== 'number') continue;
      evidenceRefs.push({
        sessionId: ref.sessionId,
        seq: ref.seq,
        eventType: ref.eventType,
        sourceKind: ref.sourceKind,
        sourceRef: ref.sourceRef,
        excerpt: typeof ref.excerpt === 'string' && !containsSecretLikeText(ref.excerpt)
          ? boundedText(ref.excerpt, 240) : '',
        time: ref.time,
        ...(typeof ref.messageId === 'string' ? { messageId: ref.messageId } : {}),
      });
    }
  }
  const lineage: TaskExperienceLineage = {
    taskId: input.taskId,
    rootSessionId: typeof input.lineage.rootSessionId === 'string' && input.lineage.rootSessionId.length > 0
      ? input.lineage.rootSessionId : input.taskId,
    rootTurn: typeof input.lineage.rootTurn === 'number' && Number.isInteger(input.lineage.rootTurn) ? input.lineage.rootTurn : 0,
    parentSessionId: typeof input.lineage.parentSessionId === 'string' ? input.lineage.parentSessionId : '',
    childSessionId: input.childSessionId,
    runId: input.runId,
    provider: input.provider,
    depth: typeof input.lineage.depth === 'number' && input.lineage.depth >= 1 ? input.lineage.depth : 1,
    ancestorRunIds: Array.isArray(input.lineage.ancestorRunIds)
      ? input.lineage.ancestorRunIds.filter((entry): entry is string => typeof entry === 'string').slice(0, 32)
      : [],
    activationIndex: typeof input.lineage.activationIndex === 'number' && input.lineage.activationIndex >= 1
      ? input.lineage.activationIndex : 1,
  };
  const row: TaskExperienceRow = {
    id: host.newId('texp'),
    record_type: TASK_EXPERIENCE_RECORD_TYPE,
    layer: TASK_EXPERIENCE_LAYER,
    status: 'candidate',
    task_id: input.taskId,
    project_id: typeof input.projectId === 'string' && input.projectId.length > 0 ? input.projectId : null,
    child_session_id: input.childSessionId,
    run_id: input.runId,
    provider: typeof input.provider === 'string' ? input.provider : '',
    parent_session_id: lineage.parentSessionId,
    root_session_id: lineage.rootSessionId,
    root_turn: lineage.rootTurn,
    depth: lineage.depth,
    stop_reason: stopReason,
    outcome: input.outcome,
    result_summary: summary,
    validated_findings_json: JSON.stringify(findings),
    failure_modes_json: JSON.stringify(failureModes),
    lessons_json: JSON.stringify(lessons),
    evidence_refs_json: JSON.stringify(evidenceRefs),
    lineage_json: JSON.stringify(lineage),
    promotion_method: null,
    promoted_commitment_id: null,
    promoted_at: null,
    started_at: startedAt,
    ended_at: endedAt,
    recorded_at: recordedAt,
    updated_at: recordedAt,
  };
  let inserted = false;
  ledger.transaction(() => {
    inserted = ledger.insertTaskExperience(row);
    if (inserted) {
      upsertTaskExperienceProvenance(ledger, {
        taskExperienceId: row.id, sourceKind, trusted, intent, outcomeClass, verificationRunIds, now: recordedAt,
      });
    }
  });
  if (!inserted) {
    const raced = ledger.getTaskExperienceByActivation(input.childSessionId, input.runId);
    return { inserted: false, ...(raced === undefined ? {} : { record: toTaskExperienceRecord(host, raced) }) };
  }
  return { inserted: true, record: toTaskExperienceRecord(host, row) };
}

export function searchTaskExperienceRecords(host: MemoryServiceHost,
  query: string,
  predicate: (record: TaskExperienceRecord) => boolean,
  limit: number,
): { readonly items: TaskExperienceRecord[]; readonly total: number } {
  const ledger = host.requireLedger();
  const trimmed = query.trim();
  const lowerQuery = trimmed.toLowerCase();
  const terms = queryTerms(trimmed);
  const scored: { record: TaskExperienceRecord; score: number }[] = [];
  for (const row of ledger.listTaskExperiences()) {
    const record = toTaskExperienceRecord(host, row);
    if (!predicate(record)) continue;
    const haystack = taskExperienceHaystack(record);
    let score = haystack.includes(lowerQuery) ? 100 : 0;
    for (const term of terms) {
      if (haystack.includes(term)) score += 2;
    }
    if (score <= 0) continue;
    scored.push({ record, score });
  }
  scored.sort((left, right) => right.score - left.score
    || right.record.recordedAt.localeCompare(left.record.recordedAt)
    || left.record.id.localeCompare(right.record.id));
  return { items: scored.slice(0, limit).map(({ record }) => record), total: scored.length };
}

export async function searchTaskExperiencesForCaller(host: MemoryServiceHost,
  query: string,
  caller: MemoryCaller,
  options: TaskExperienceCallerSearchOptions = {},
): Promise<TaskExperienceSearchResult> {
  if (typeof query !== 'string' || query.trim().length === 0 || query.length > 500) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'query must be a non-empty string of at most 500 characters');
  }
  const resolvedCaller = requireCaller(caller);
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'task experience search options must be an object');
  }
  const scope = options.scope ?? 'all';
  if (scope !== 'task' && scope !== 'project' && scope !== 'all') {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'scope must be task, project, or all');
  }
  let limit = host.config.searchLimit;
  if (options.limit !== undefined) {
    if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 20) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'limit must be an integer from 1 to 20');
    }
    limit = options.limit;
  }
  const allowedTask = typeof resolvedCaller.taskId === 'string' && resolvedCaller.taskId.length > 0 ? resolvedCaller.taskId : undefined;
  const allowedProject = typeof resolvedCaller.projectId === 'string' && resolvedCaller.projectId.length > 0 ? resolvedCaller.projectId : undefined;
  const predicate = (record: TaskExperienceRecord): boolean => {
    if (scope === 'task') return allowedTask !== undefined && record.taskId === allowedTask;
    if (scope === 'project') return allowedProject !== undefined && record.projectId === allowedProject;
    return (allowedTask !== undefined && record.taskId === allowedTask)
      || (allowedProject !== undefined && record.projectId === allowedProject);
  };
  if ((scope === 'task' && allowedTask === undefined)
    || (scope === 'project' && allowedProject === undefined)
    || (scope === 'all' && allowedTask === undefined && allowedProject === undefined)) {
    return { items: [], total: 0, notice: TASK_EXPERIENCE_NOTICE, label: TASK_EXPERIENCE_LABEL };
  }
  const { items, total } = searchTaskExperienceRecords(host, query, predicate, limit);
  return { items, total, notice: TASK_EXPERIENCE_NOTICE, label: TASK_EXPERIENCE_LABEL };
}

export async function promoteTaskExperience(host: MemoryServiceHost,
  input: TaskExperiencePromotionInput,
  caller: MemoryCaller,
): Promise<TaskExperiencePromotionResult> {
  if (input === null || typeof input !== 'object') {
    return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'promotion input is required' };
  }
  if (typeof input.id !== 'string' || input.id.length === 0 || input.id.length > 128) {
    return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'task experience id must be a non-empty bounded string' };
  }
  if (!isMemoryKind(input.kind)) {
    return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'kind must be one of fact, decision, preference, constraint' };
  }
  let resolvedCaller: MemoryCaller;
  try {
    resolvedCaller = requireCaller(caller);
  } catch (error) {
    return { ok: false, code: error instanceof MemoryError ? error.code : 'MEMORY_CONTEXT_UNAVAILABLE', reason: 'caller identity is required for promotion' };
  }
  const ledger = host.requireLedger();
  const row = ledger.getTaskExperience(input.id);
  if (row === undefined) return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'task experience not found' };
  const visible = (typeof resolvedCaller.taskId === 'string' && resolvedCaller.taskId.length > 0 && row.task_id === resolvedCaller.taskId)
    || (typeof resolvedCaller.projectId === 'string' && resolvedCaller.projectId.length > 0
      && row.project_id !== null && row.project_id === resolvedCaller.projectId);
  if (!visible) return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'task experience not found' };
  if (row.status === 'promoted' && row.promoted_commitment_id !== null) {
    const existing = ledger.getCommitment(row.promoted_commitment_id);
    if (existing !== undefined) {
      return { ok: true, record: toRecord(host, ledger, existing, ledger.listRevisions(existing.id)), taskExperience: toTaskExperienceRecord(host, row) };
    }
  }
  if (row.status === 'rejected') {
    return { ok: false, code: 'MEMORY_INVALID_TRANSITION', reason: 'cannot promote a rejected task experience' };
  }
  if (row.outcome === 'negative_candidate') {
    return { ok: false, code: 'MEMORY_INVALID_TRANSITION', reason: 'negative task-experience candidates cannot be promoted as successful knowledge' };
  }
  const confirmed = input.userConfirmed === true;
  const ruleId = input.rule !== undefined && typeof input.rule.id === 'string' && input.rule.id.length > 0
    && input.rule.verified === true ? input.rule.id : undefined;
  if (!confirmed && ruleId === undefined) {
    return {
      ok: false,
      code: 'MEMORY_PROMOTION_REQUIRES_CONFIRMATION',
      reason: 'task experience promotion requires a verified rule or explicit user confirmation',
    };
  }
  const content = (typeof input.content === 'string' ? input.content : row.result_summary).trim();
  if (content.length === 0 || content.length > MAX_MEMORY_CONTENT_CHARS) {
    return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'promotion content must be a non-empty bounded string' };
  }
  if (containsSecretLikeText(content)) {
    return { ok: false, code: 'MEMORY_CONTENT_BLOCKED', reason: 'content looks like a credential or secret and is not stored' };
  }
  const targetType = input.scope === 'task' ? 'task' : 'project';
  let targetScope: MemoryScope;
  try {
    targetScope = resolveRequestedScope(targetType, resolvedCaller);
  } catch (error) {
    return { ok: false, code: error instanceof MemoryError ? error.code : 'MEMORY_SCOPE_UNAVAILABLE', reason: error instanceof MemoryError ? error.message : 'scope unavailable' };
  }
  const now = nowIso(host.clock);
  const evidenceId = host.newId('ev');
  const method = confirmed ? 'user_confirmation' : `rule:${ruleId}`;
  const bounded = boundedText(content, host.config.maxExcerptChars);
  let commitmentId = '';
  ledger.transaction(() => {
    ledger.insertEvidence({
      id: evidenceId,
      scope_type: targetScope.type,
      scope_id: targetScope.id,
      source_kind: 'task_experience_promoted',
      source_session_id: row.child_session_id,
      source_event_seq: null,
      source_message_id: null,
      source_ref: `task-experience:${row.id}`,
      excerpt: bounded,
      content_hash: hashText(bounded),
      occurred_at: row.ended_at,
      recorded_at: now,
      source_trust: confirmed ? 'user_confirmed_task_experience' : `rule:${ruleId}`,
      sensitivity: 'normal',
      retention_status: 'active',
      created_at: now,
    });
    const commitment = createCommitment(host, {
      kind: input.kind as MemoryKind,
      content: bounded,
      scope: targetScope,
      evidenceId,
      sourceTrust: confirmed ? 'user_confirmed_task_experience' : `rule:${ruleId}`,
      status: 'active',
      reason: confirmed ? 'task_experience_promoted_by_user' : `task_experience_promoted_by_rule:${ruleId}`,
      now,
      userConfirmed: confirmed,
      sensitivity: 'normal',
      retentionStatus: 'active',
      retentionPolicy: 'indefinite',
      actor: confirmed ? 'user' : 'rule',
      decisionCode: 'task_experience_promoted',
      details: { taskExperienceId: row.id, promotionMethod: method, ...(ruleId === undefined ? {} : { ruleId }) },
    });
    commitmentId = commitment.id;
    ledger.updateTaskExperiencePromotion(row.id, 'promoted', commitmentId, method, now);
  });
  const commitmentRow = ledger.getCommitment(commitmentId);
  const updatedExperience = ledger.getTaskExperience(row.id);
  if (commitmentRow === undefined || updatedExperience === undefined) {
    throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'promoted task experience was not persisted');
  }
  return {
    ok: true,
    record: toRecord(host, ledger, commitmentRow, ledger.listRevisions(commitmentRow.id)),
    taskExperience: toTaskExperienceRecord(host, updatedExperience),
  };
}
