

import {
  MAX_MEMORY_CONTENT_CHARS,
  MemoryError,
  scopeLabel,
  type AutoActivationDecision,
  type CommitmentEvidenceInput,
  type CommitmentProposal,
  type MemoryCaller,
  type MemoryAuditEntry,
  type MemoryCorrectionInput,
  type MemoryDerivation,
  type MemoryEvidenceRef,
  type MemoryConflictAdjudication,
  type MemoryMutationResult,
  type MemorySensitivity,
  type MemoryScope,
  type MemoryScopeFilter,
  type MemoryStatus,
  type RememberInput,
  type RememberResult,
} from './contracts.ts';

import type {
  CommitmentRow,
  EvidenceRow,
  MemoryLedger,
} from './ledger.ts';

import {
  GOVERNANCE_POLICY_ID,
  GOVERNANCE_POLICY_VERSION,
  UNCONTROLLED_POLICY_ID,
  evaluateAutoActivation,
  getPredicatePolicy,
} from './policy.ts';

import type { PredicatePolicy } from './contracts.ts';

import {
  isAuthoritativeToolSource,
} from './conflicts.ts';

import { containsSecretLikeText } from './secrets.ts';
import { boundedText,
  hashText } from './safety.ts';
import {
  normalizeScopeType,
  resolveRequestedScope,
  resolveScopeFilter,
  scopeKeyOfRow,
  visibleScopeKeys,
} from './scope.ts';

import {
  authorizeScopedCommitment,
} from './scope-authorization.ts';
import { isTrustedHostCaller } from './caller.ts';

import {
  evidenceInputList,
  isMemoryKind,
  isMemorySensitivity,
  isPresent,
  isoOrUndefined,
  normalizeKind,
  normalizeSensitivity,
  normalizeStatus,
  nowIso,
  optionalUnitInterval,
  parseJsonRecord,
  GENERATOR_VERSION,
  POLICY_VERSION,
} from './service-utils.ts';

import type { MemoryServiceHost } from './memory-service-host.ts';
import { adjudicateWrite, appendRevision, createAdjudication, createCommitment, evidenceRef, findCrossScopeConflict, findSameScopeConflicts, policyForRow, revision, toRecord } from './commitment-records.ts';

/** Extracted collaborator; behavior moved verbatim from MemoryService. */

export async function proposeCommitment(host: MemoryServiceHost, input: CommitmentProposal, caller: MemoryCaller): Promise<RememberResult> {
  const content = typeof input?.content === 'string' ? input.content.trim() : '';
  const kind = input?.kind;
  if (content.length === 0) {
    return { accepted: false, reason: 'content must be a non-empty string', code: 'MEMORY_INVALID_INPUT' };
  }
  if (!isMemoryKind(kind)) {
    return { accepted: false, reason: 'kind must be one of fact, decision, preference, constraint', code: 'MEMORY_INVALID_INPUT' };
  }
  if (typeof caller?.userId !== 'string' || caller.userId.length === 0) {
    throw new MemoryError('MEMORY_CONTEXT_UNAVAILABLE', 'caller identity is required for a memory write');
  }
  const sensitivity = input.sensitivity === undefined ? 'normal' : input.sensitivity;
  if (!isMemorySensitivity(sensitivity)) {
    return { accepted: false, reason: 'sensitivity must be one of normal, private, secret', code: 'MEMORY_INVALID_INPUT' };
  }
  if (sensitivity === 'secret' || containsSecretLikeText(content)) {
    return { accepted: false, reason: 'content is secret or looks like a credential and is not stored', code: 'MEMORY_CONTENT_BLOCKED' };
  }
  const confidence = optionalUnitInterval(input.confidence);
  const entrenchment = optionalUnitInterval(input.entrenchment);
  const salience = optionalUnitInterval(input.salience);
  if (confidence === null || entrenchment === null || salience === null) {
    return { accepted: false, reason: 'confidence, entrenchment and salience must each be a number between 0 and 1', code: 'MEMORY_INVALID_INPUT' };
  }
  if (input.validFrom !== undefined && Number.isNaN(Date.parse(input.validFrom))) {
    return { accepted: false, reason: 'validFrom must be an ISO timestamp', code: 'MEMORY_INVALID_INPUT' };
  }
  if (input.validTo !== undefined && Number.isNaN(Date.parse(input.validTo))) {
    return { accepted: false, reason: 'validTo must be an ISO timestamp', code: 'MEMORY_INVALID_INPUT' };
  }
  if (input.validFrom !== undefined && input.validTo !== undefined
    && Date.parse(input.validFrom) > Date.parse(input.validTo)) {
    return { accepted: false, reason: 'validFrom must not be after validTo', code: 'MEMORY_INVALID_INPUT' };
  }
  if (input.assertedAt !== undefined && Number.isNaN(Date.parse(input.assertedAt))) {
    return { accepted: false, reason: 'assertedAt must be an ISO timestamp', code: 'MEMORY_INVALID_INPUT' };
  }
  let scope: MemoryScope;
  try {
    scope = resolveRequestedScope(input.scope, caller);
  } catch (error) {
    if (error instanceof MemoryError) return { accepted: false, reason: error.message, code: error.code };
    throw error;
  }
  const ledger = host.requireLedger();
  const bounded = boundedText(content, host.config.maxExcerptChars);
  const rawOrigin = typeof input.origin === 'string' && input.origin.trim().length > 0
    ? input.origin.trim() : undefined;
  const rawTrust = typeof input.sourceTrust === 'string' && input.sourceTrust.trim().length > 0
    ? input.sourceTrust.trim() : undefined;
  const origin = rawOrigin ?? (isAuthoritativeToolSource(rawTrust)
    ? rawTrust as string
    : rawTrust === 'user_direct' ? 'user_direct' : 'model_inference');
  const sourceTrust = rawTrust ?? (isAuthoritativeToolSource(rawOrigin)
    ? rawOrigin as string
    : origin === 'user_direct' ? 'user_direct' : 'model_submitted');
  const evidenceInputs = evidenceInputList(input.evidence);
  const evidencePlan: {
    readonly existing?: EvidenceRow;
    readonly input: CommitmentEvidenceInput;
    readonly excerpt?: string;
    readonly sensitivity?: MemorySensitivity;
  }[] = [];
  for (const evidenceInput of evidenceInputs) {
    if (evidenceInput === null || typeof evidenceInput !== 'object') {
      return { accepted: false, reason: 'evidence must be an object or array of objects', code: 'MEMORY_INVALID_INPUT' };
    }
    if (typeof evidenceInput.id === 'string' && evidenceInput.id.length > 0) {
      const existing = ledger.getEvidence(evidenceInput.id);
      if (existing === undefined) {
        return { accepted: false, reason: 'referenced evidence was not found', code: 'MEMORY_NOT_FOUND' };
      }
      if (scopeKeyOfRow(existing) !== scopeLabel(scope)) {
        return { accepted: false, reason: 'referenced evidence is not in the requested scope', code: 'MEMORY_SCOPE_INVALID' };
      }
      if (normalizeSensitivity(existing.sensitivity) === 'secret' || containsSecretLikeText(existing.excerpt)) {
        return { accepted: false, reason: 'referenced evidence is secret and cannot be linked', code: 'MEMORY_CONTENT_BLOCKED' };
      }
      evidencePlan.push({ existing, input: evidenceInput });
      continue;
    }
    const excerpt = typeof evidenceInput.excerpt === 'string' && evidenceInput.excerpt.trim().length > 0
      ? evidenceInput.excerpt.trim() : bounded;
    const evidenceSensitivity = evidenceInput.sensitivity === undefined ? sensitivity : evidenceInput.sensitivity;
    if (!isMemorySensitivity(evidenceSensitivity)) {
      return { accepted: false, reason: 'evidence sensitivity must be one of normal, private, secret', code: 'MEMORY_INVALID_INPUT' };
    }
    if (evidenceSensitivity === 'secret' || containsSecretLikeText(excerpt)) {
      return { accepted: false, reason: 'evidence is secret or looks like a credential and is not stored', code: 'MEMORY_CONTENT_BLOCKED' };
    }
    evidencePlan.push({ input: evidenceInput, excerpt, sensitivity: evidenceSensitivity });
  }
  const predicate = typeof input.predicate === 'string' && input.predicate.trim().length > 0
    ? input.predicate.trim() : undefined;
  const policy: PredicatePolicy | undefined = predicate === undefined
    ? undefined : getPredicatePolicy(predicate, input.policyVersion);
  const evidenceTrusts = evidencePlan.map((entry) => entry.existing?.source_trust ?? entry.input.sourceTrust ?? sourceTrust);
  let decision: AutoActivationDecision;
  if (input.attemptAutoActivate === true) {
    decision = evaluateAutoActivation({
      predicate,
      policyVersion: input.policyVersion,
      kind,
      content: bounded,
      origin,
      sourceTrust,
      sensitivity,
      evidenceCount: evidencePlan.length,
      evidenceTrusts,
    });
  } else {
    decision = {
      requested: false,
      outcome: 'not_requested',
      activated: false,
      reason: 'auto activation was not requested',
      reasons: [],
      predicate,
      policyVersion: policy?.version,
    };
  }
  const userReason = typeof input.reason === 'string' && input.reason.trim().length > 0
    ? boundedText(input.reason, 200) : undefined;
  const policyVersion = policy?.version ?? (predicate === undefined ? POLICY_VERSION : GOVERNANCE_POLICY_VERSION);
  const policyId = policy?.predicate ?? (predicate === undefined ? GOVERNANCE_POLICY_ID : UNCONTROLLED_POLICY_ID);
  const retentionPolicy = policy?.retentionPolicy ?? 'indefinite';
  const derivation: MemoryDerivation = {
    origin: typeof input.derivation?.origin === 'string' ? input.derivation.origin : origin,
    generatorVersion: typeof input.derivation?.generatorVersion === 'string'
      ? input.derivation.generatorVersion : GENERATOR_VERSION,
    premiseIds: Array.isArray(input.derivation?.premiseIds)
      ? input.derivation.premiseIds.filter((value): value is string => typeof value === 'string') : [],
    inference: input.derivation?.inference === true || origin === 'model_inference',
  };
  const now = nowIso(host.clock);
  const evidenceAssertedAt = evidencePlan
    .map((entry) => isoOrUndefined(entry.existing?.occurred_at ?? entry.input.occurredAt))
    .find((value) => value !== undefined);
  const assertedAt = isoOrUndefined(input.assertedAt) ?? evidenceAssertedAt ?? now;
  const recordId = host.newId('mem');
  const excerpt = boundedText(bounded, Math.min(host.config.maxExcerptChars, 240));
  const resolution = adjudicateWrite(host, {
    ledger,
    recordId,
    kind,
    content: bounded,
    excerpt,
    scope,
    predicate,
    policy,
    sourceTrust,
    origin,
    evidenceTrusts,
    evidenceCount: evidencePlan.length,
    sensitivity,
    decision,
    validFrom: input.validFrom,
    validTo: input.validTo,
    assertedAt,
    now,
    actor: 'system',
    visibleKeys: visibleScopeKeys(caller),
    allowAuthoritativeUpdate: true,
    userReason,
    defaultReason: 'proposal_candidate',
  });
  ledger.transaction(() => {
    const evidenceIds: string[] = [];
    for (const entry of evidencePlan) {
      if (entry.existing !== undefined) {
        evidenceIds.push(entry.existing.id);
        continue;
      }
      const evidenceId = host.newId('ev');
      const excerpt = boundedText(entry.excerpt ?? bounded, host.config.maxExcerptChars);
      ledger.insertEvidence({
        id: evidenceId,
        scope_type: scope.type,
        scope_id: scope.id,
        source_kind: typeof entry.input.sourceKind === 'string' && entry.input.sourceKind.length > 0
          ? entry.input.sourceKind : 'proposal_evidence',
        source_session_id: caller.sessionId ?? null,
        source_event_seq: null,
        source_message_id: null,
        source_ref: typeof entry.input.sourceRef === 'string' && entry.input.sourceRef.length > 0
          ? entry.input.sourceRef : `proposal:${caller.sessionId ?? caller.userId}#${evidenceId}`,
        excerpt,
        content_hash: hashText(excerpt),
        occurred_at: entry.input.occurredAt ?? null,
        recorded_at: now,
        source_trust: typeof entry.input.sourceTrust === 'string' && entry.input.sourceTrust.length > 0
          ? entry.input.sourceTrust : sourceTrust,
        sensitivity: entry.sensitivity ?? sensitivity,
        retention_status: typeof entry.input.retentionStatus === 'string' && entry.input.retentionStatus.length > 0
          ? entry.input.retentionStatus : 'active',
        created_at: now,
      });
      evidenceIds.push(evidenceId);
    }
    let primaryEvidenceId = evidenceIds[0];
    if (primaryEvidenceId === undefined) {
      primaryEvidenceId = host.newId('ev');
      ledger.insertEvidence({
        id: primaryEvidenceId,
        scope_type: scope.type,
        scope_id: scope.id,
        source_kind: 'proposal_claim',
        source_session_id: caller.sessionId ?? null,
        source_event_seq: null,
        source_message_id: null,
        source_ref: `proposal:${caller.sessionId ?? caller.userId}#${primaryEvidenceId}`,
        excerpt: bounded,
        content_hash: hashText(bounded),
        occurred_at: null,
        recorded_at: now,
        source_trust: sourceTrust,
        sensitivity,
        retention_status: 'active',
        created_at: now,
      });
    }
    const extraEvidence = evidenceIds.slice(1).map((evidenceId) => ({ evidenceId, relation: 'supporting' }));
    const row = createCommitment(host, {
      id: recordId,
      kind,
      content: bounded,
      scope,
      evidenceId: primaryEvidenceId,
      sourceTrust,
      status: resolution.status,
      reason: resolution.reason,
      now,
      predicate,
      policyId,
      policyVersion,
      sensitivity,
      retentionStatus: 'active',
      retentionPolicy,
      derivation,
      confidence,
      entrenchment,
      salience,
      validFrom: input.validFrom,
      validTo: input.validTo,
      assertedAt,
      extraEvidence,
      decisionCode: resolution.decisionCode,
      details: resolution.details,
    });
    for (const target of resolution.updateTargets) {
      ledger.closeCommitmentValidity(target.row.id, target.closingValidTo, now);
      appendRevision(host, ledger, target.row, 'active', 'active', `authoritative_update:${resolution.adjudication?.reason ?? 'temporal_update'}`, 'system', now, {
        policyId: target.row.policy_id ?? undefined,
        policyVersion: target.row.policy_version,
        decisionCode: 'authoritative_update',
        details: {
          adjudication: resolution.adjudication,
          previousValidTo: target.row.valid_to,
          closedValidTo: target.closingValidTo,
          updatedBy: recordId,
        },
      });
    }
  });
  const row = ledger.getCommitment(recordId);
  if (row === undefined) throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'memory proposal was not persisted');
  const record = toRecord(host, ledger, row, ledger.listRevisions(row.id));
  const adjudication = resolution.adjudication;
  host.scheduleRetrievalSync();
  if (resolution.conflict !== undefined) {
    return {
      accepted: true,
      record,
      code: resolution.conflict.code,
      reason: resolution.conflict.reason,
      conflict: resolution.conflict,
      activation: resolution.activation,
      ...(adjudication === undefined ? {} : { adjudication }),
    };
  }
  return {
    accepted: true,
    record,
    activation: resolution.activation,
    ...(adjudication === undefined ? {} : { adjudication }),
  };
}

export async function rememberCandidate(host: MemoryServiceHost, input: RememberInput, caller: MemoryCaller): Promise<RememberResult> {
  const content = typeof input?.content === 'string' ? input.content.trim() : '';
  const kind = input?.kind;
  if (content.length === 0) {
    return { accepted: false, reason: 'content must be a non-empty string', code: 'MEMORY_INVALID_INPUT' };
  }
  if (content.length > MAX_MEMORY_CONTENT_CHARS) {
    return { accepted: false, reason: 'content is too long', code: 'MEMORY_INVALID_INPUT' };
  }
  if (!isMemoryKind(kind)) {
    return { accepted: false, reason: 'kind must be one of fact, decision, preference, constraint', code: 'MEMORY_INVALID_INPUT' };
  }
  if (typeof caller?.userId !== 'string' || caller.userId.length === 0) {
    throw new MemoryError('MEMORY_CONTEXT_UNAVAILABLE', 'caller identity is required for a memory write');
  }
  if (containsSecretLikeText(content)) {
    return { accepted: false, reason: 'content looks like a credential or secret and is not stored', code: 'MEMORY_CONTENT_BLOCKED' };
  }
  const bounded = boundedText(content, host.config.maxExcerptChars);
  let scope: MemoryScope;
  try {
    scope = resolveRequestedScope(input.scope, caller);
  } catch (error) {
    if (error instanceof MemoryError) return { accepted: false, reason: error.message, code: error.code };
    throw error;
  }
  const ledger = host.requireLedger();
  const linkedEvidence: EvidenceRow[] = [];
  if (input.evidenceRefs !== undefined) {
    if (!Array.isArray(input.evidenceRefs) || input.evidenceRefs.length > 8
      || Array.from(input.evidenceRefs).some((ref) => typeof ref !== 'string' || ref.length === 0 || ref.length > 128)) {
      return { accepted: false, reason: 'evidenceRefs must be an array of up to 8 bounded evidence ids', code: 'MEMORY_INVALID_INPUT' };
    }
    const visible = visibleScopeKeys(caller);
    const seen = new Set<string>();
    for (const ref of input.evidenceRefs) {
      if (seen.has(ref)) continue;
      seen.add(ref);
      const evidence = ledger.getEvidence(ref);
      const key = evidence === undefined ? undefined : scopeKeyOfRow(evidence);
      if (evidence === undefined || key === undefined || !visible.has(key) || evidence.sensitivity === 'secret'
        || containsSecretLikeText(evidence.excerpt)) {
        return { accepted: false, reason: 'an evidence reference is unavailable in the caller scope', code: 'MEMORY_INVALID_INPUT' };
      }
      linkedEvidence.push(evidence);
    }
  }
  const now = nowIso(host.clock);
  const evidenceId = host.newId('ev');
  const recordId = host.newId('mem');
  const sourceRef = `manual:${caller.sessionId ?? caller.userId}#${evidenceId}`;
  const excerpt = boundedText(bounded, Math.min(host.config.maxExcerptChars, 240));
  const decision: AutoActivationDecision = {
    requested: false,
    outcome: 'not_requested',
    activated: false,
    reason: 'auto activation was not requested',
    reasons: [],
  };
  const resolution = adjudicateWrite(host, {
    ledger,
    recordId,
    kind,
    content: bounded,
    excerpt,
    scope,
    sourceTrust: 'model_submitted',
    origin: 'model_submitted',
    evidenceTrusts: ['model_submitted'],
    evidenceCount: 1,
    sensitivity: 'normal',
    decision,
    assertedAt: now,
    now,
    actor: 'system',
    visibleKeys: visibleScopeKeys(caller),
    allowAuthoritativeUpdate: false,
    defaultReason: 'remember_candidate',
  });
  ledger.transaction(() => {
    ledger.insertEvidence({
      id: evidenceId,
      scope_type: scope.type,
      scope_id: scope.id,
      source_kind: 'manual_candidate',
      source_session_id: caller.sessionId ?? null,
      source_event_seq: null,
      source_message_id: null,
      source_ref: sourceRef,
      excerpt: bounded,
      content_hash: hashText(bounded),
      occurred_at: null,
      recorded_at: now,
      source_trust: 'model_submitted',
      sensitivity: 'normal',
      retention_status: 'active',
      created_at: now,
    });
    const row = createCommitment(host, {
      id: recordId,
      kind,
      content: bounded,
      scope,
      evidenceId,
      sourceTrust: 'model_submitted',
      status: resolution.status,
      reason: resolution.reason,
      now,
      assertedAt: now,
      decisionCode: resolution.decisionCode,
      details: resolution.details,
    });
    for (const evidence of linkedEvidence) ledger.insertCommitmentEvidence(recordId, evidence.id, 'supporting', now);
    void row;
  });
  const row = ledger.getCommitment(recordId);
  if (row === undefined) throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'memory candidate was not persisted');
  const record = toRecord(host, ledger, row, ledger.listRevisions(row.id));
  const adjudication = resolution.adjudication;
  host.scheduleRetrievalSync();
  if (resolution.conflict !== undefined) {
    return {
      accepted: true,
      record,
      code: resolution.conflict.code,
      reason: resolution.conflict.reason,
      conflict: resolution.conflict,
      ...(adjudication === undefined ? {} : { adjudication }),
    };
  }
  return { accepted: true, record, ...(adjudication === undefined ? {} : { adjudication }) };
}

export function applyConfirm(host: MemoryServiceHost,
  ledger: MemoryLedger,
  row: CommitmentRow,
  reason: string,
  visibleKeys: ReadonlySet<string>,
): MemoryMutationResult {
  const current = normalizeStatus(row.status);
  if (current === 'active') return { ok: true, record: toRecord(host, ledger, row) };
  if (current !== 'candidate' && current !== 'disputed') {
    return { ok: false, code: 'MEMORY_INVALID_TRANSITION', reason: `cannot confirm a ${current} memory` };
  }
  const targetScope: MemoryScope = { type: normalizeScopeType(row.scope_type), id: row.scope_id };
  const conflict = findCrossScopeConflict(host,
    ledger,
    normalizeKind(row.kind),
    row.content,
    row.predicate ?? undefined,
    targetScope,
    visibleKeys,
    'not_activated_and_marked_disputed',
    row.id,
  );
  if (conflict !== undefined) {
    const now = nowIso(host.clock);
    let adjudication: MemoryConflictAdjudication | undefined;
    if (current !== 'disputed') {
      const existing = conflict.conflictingIds.map((id) => ledger.getCommitment(id)).filter(isPresent);
      adjudication = createAdjudication(host, {
        scope: targetScope,
        predicate: row.predicate ?? undefined,
        policy: policyForRow(host, row),
        decision: 'cross_scope_dispute',
        reason: conflict.reason,
        actor: 'system',
        now,
        existing,
        incoming: {
          id: row.id,
          kind: normalizeKind(row.kind),
          status: 'disputed',
          content: row.content,
          excerpt: row.excerpt,
          sourceTrust: row.source_trust,
          ...(row.valid_from === null ? {} : { validFrom: row.valid_from }),
          ...(row.valid_to === null ? {} : { validTo: row.valid_to }),
          assertedAt: row.asserted_at,
          recordedAt: row.recorded_at,
        },
        reviewRequested: true,
      });
      ledger.transaction(() => {
        ledger.updateCommitmentStatus(row.id, 'disputed', now, false);
        appendRevision(host, ledger, row, current, 'disputed', 'cross_scope_conflict_on_confirm', 'system', now, {
          policyId: row.policy_id ?? undefined,
          decisionCode: 'cross_scope_conflict_on_confirm',
          details: { conflictingIds: conflict.conflictingIds, conflictingScopes: conflict.conflictingScopes, adjudication },
        });
      });
    } else {
      adjudication = collectAdjudications(host, [row]).find((entry) => entry.decision === 'cross_scope_dispute');
    }
    return {
      ok: false,
      code: 'MEMORY_SCOPE_CONFLICT',
      reason: conflict.reason,
      conflict,
      ...(adjudication === undefined ? {} : { adjudication }),
    };
  }
  const now = nowIso(host.clock);
  const safeReason = boundedText(reason, 200) || 'user_confirmed';
  const sameScope = findSameScopeConflicts(host,
    ledger,
    normalizeKind(row.kind),
    row.content,
    row.predicate ?? undefined,
    targetScope,
    row.id,
  );
  const activeConflicts = sameScope.filter((entry) => normalizeStatus(entry.status) === 'active');
  let adjudication: MemoryConflictAdjudication | undefined;
  if (sameScope.length > 0) {
    const policy = policyForRow(host, row) ?? (row.predicate === null ? undefined : getPredicatePolicy(row.predicate));
    adjudication = createAdjudication(host, {
      scope: targetScope,
      predicate: row.predicate ?? undefined,
      policy,
      conflictPolicy: policy?.conflictPolicy ?? 'user-correction',
      decision: 'user_resolved_dispute',
      reason: safeReason,
      actor: 'user',
      now,
      existing: sameScope,
      incoming: {
        id: row.id,
        kind: normalizeKind(row.kind),
        status: 'active',
        content: row.content,
        excerpt: row.excerpt,
        sourceTrust: row.source_trust,
        ...(row.valid_from === null ? {} : { validFrom: row.valid_from }),
        ...(row.valid_to === null ? {} : { validTo: row.valid_to }),
        assertedAt: row.asserted_at,
        recordedAt: row.recorded_at,
      },
      winnerId: row.id,
      loserIds: activeConflicts.map((entry) => entry.id),
      reviewRequested: false,
      clarificationRequested: false,
    });
  }
  ledger.transaction(() => {
    ledger.updateCommitmentStatus(row.id, 'active', now, true);
    appendRevision(host, ledger, row, current, 'active', safeReason, 'user', now, {
      policyId: row.policy_id ?? undefined,
      decisionCode: adjudication === undefined ? 'user_confirmed' : 'user_resolved_dispute',
      ...(adjudication === undefined ? {} : { details: { adjudication } }),
    });
    for (const target of activeConflicts) {
      ledger.closeCommitmentValidity(target.id, now, now);
      appendRevision(host, ledger, target, 'active', 'active', `user_confirmed_replacement: ${safeReason}`, 'user', now, {
        policyId: target.policy_id ?? undefined,
        decisionCode: 'user_resolved_dispute',
        details: {
          adjudication,
          previousValidTo: target.valid_to,
          closedValidTo: now,
          updatedBy: row.id,
        },
      });
    }
  });
  const updated = ledger.getCommitment(row.id);
  if (updated === undefined) throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'memory disappeared after confirmation');
  return {
    ok: true,
    record: toRecord(host, ledger, updated, ledger.listRevisions(updated.id)),
    ...(adjudication === undefined ? {} : { adjudication }),
  };
}

function legacyGovernanceDenied(): MemoryMutationResult {
  return { ok: false, code: 'MEMORY_CONTEXT_UNAVAILABLE', reason: 'legacy governance requires a host-issued, non-agent caller' };
}

export async function confirm(host: MemoryServiceHost,
  id: string,
  reason: string,
  caller: MemoryCaller,
  scope: MemoryScopeFilter,
): Promise<MemoryMutationResult> {
  if (!isTrustedHostCaller(caller)) return legacyGovernanceDenied();
  const access = authorizeScopedCommitment(host, id, caller, scope);
  if (!access.ok) return access;
  return applyConfirm(host, access.ledger, access.row, reason, access.visibleKeys);
}

export function applyReject(host: MemoryServiceHost, ledger: MemoryLedger, row: CommitmentRow, reason: string, actor = 'user'): MemoryMutationResult {
  const current = normalizeStatus(row.status);
  if (current === 'rejected') {
    return { ok: true, record: toRecord(host, ledger, row, ledger.listRevisions(row.id)) };
  }
  if (current !== 'candidate' && current !== 'disputed') {
    return { ok: false, code: 'MEMORY_INVALID_TRANSITION', reason: `cannot reject a ${current} memory` };
  }
  const now = nowIso(host.clock);
  const safeReason = boundedText(reason, 200) || 'user_rejected';
  ledger.transaction(() => {
    ledger.updateCommitmentStatus(row.id, 'rejected', now, false);
    appendRevision(host, ledger, row, current, 'rejected', safeReason, actor, now, {
      policyId: row.policy_id ?? undefined,
      decisionCode: 'user_rejected',
    });
  });
  const updated = ledger.getCommitment(row.id);
  if (updated === undefined) throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'memory disappeared after rejection');
  return { ok: true, record: toRecord(host, ledger, updated, ledger.listRevisions(updated.id)) };
}

export async function reject(host: MemoryServiceHost,
  id: string,
  reason: string,
  caller: MemoryCaller,
  scope: MemoryScopeFilter,
): Promise<MemoryMutationResult> {
  if (!isTrustedHostCaller(caller)) return legacyGovernanceDenied();
  const access = authorizeScopedCommitment(host, id, caller, scope);
  if (!access.ok) return access;
  return applyReject(host, access.ledger, access.row, reason);
}

export function applyTerminalTransition(host: MemoryServiceHost,
  ledger: MemoryLedger,
  row: CommitmentRow,
  target: 'retracted' | 'archived',
  reason: string,
): MemoryMutationResult {
  const current = normalizeStatus(row.status);
  const allowedFrom: readonly MemoryStatus[] = target === 'retracted'
    ? ['candidate', 'active', 'disputed', 'retracted']
    : ['candidate', 'active', 'disputed', 'superseded', 'retracted', 'archived'];
  if (!allowedFrom.includes(current)) {
    return { ok: false, code: 'MEMORY_INVALID_TRANSITION', reason: `cannot ${target === 'retracted' ? 'retract' : 'archive'} a ${current} memory` };
  }
  if (current === target) {
    return { ok: true, record: toRecord(host, ledger, row, ledger.listRevisions(row.id)) };
  }
  const now = nowIso(host.clock);
  const safeReason = boundedText(reason, 200) || `user_${target}`;
  ledger.transaction(() => {
    ledger.updateCommitmentStatus(row.id, target, now, row.user_confirmed === 1);
    appendRevision(host, ledger, row, current, target, safeReason, 'user', now, {
      policyId: row.policy_id ?? undefined,
      decisionCode: target === 'retracted' ? 'user_retracted' : 'user_archived',
    });
  });
  const updated = ledger.getCommitment(row.id);
  if (updated === undefined) throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', `memory disappeared after ${target}`);
  return { ok: true, record: toRecord(host, ledger, updated, ledger.listRevisions(updated.id)) };
}

export async function transitionScoped(host: MemoryServiceHost,
  id: string,
  reason: string,
  caller: MemoryCaller,
  scope: MemoryScopeFilter,
  target: 'retracted' | 'archived',
): Promise<MemoryMutationResult> {
  if (!isTrustedHostCaller(caller)) return legacyGovernanceDenied();
  const access = authorizeScopedCommitment(host, id, caller, scope);
  if (!access.ok) return access;
  return applyTerminalTransition(host, access.ledger, access.row, target, reason);
}

export async function retract(host: MemoryServiceHost,
  id: string,
  reason: string,
  caller: MemoryCaller,
  scope: MemoryScopeFilter,
): Promise<MemoryMutationResult> {
  return transitionScoped(host, id, reason, caller, scope, 'retracted');
}

export async function archive(host: MemoryServiceHost,
  id: string,
  reason: string,
  caller: MemoryCaller,
  scope: MemoryScopeFilter,
): Promise<MemoryMutationResult> {
  return transitionScoped(host, id, reason, caller, scope, 'archived');
}

export async function correct(host: MemoryServiceHost,
  id: string,
  correction: MemoryCorrectionInput,
  caller: MemoryCaller,
  scope: MemoryScopeFilter,
): Promise<MemoryMutationResult> {
  if (!isTrustedHostCaller(caller)) return legacyGovernanceDenied();
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
    return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'memory id must be a non-empty bounded string' };
  }
  if (correction === null || correction === undefined || typeof correction !== 'object'
    || typeof correction.content !== 'string' || correction.content.trim().length === 0) {
    return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'correction content must be a non-empty string' };
  }
  const access = authorizeScopedCommitment(host, id, caller, scope);
  if (!access.ok) return access;
  const { ledger, row, rowKey } = access;
  const current = normalizeStatus(row.status);
  if (current !== 'candidate' && current !== 'active' && current !== 'disputed') {
    return { ok: false, code: 'MEMORY_INVALID_TRANSITION', reason: `cannot correct a ${current} memory` };
  }
  const content = boundedText(correction.content.trim(), host.config.maxExcerptChars);
  if (content.length === 0) {
    return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'correction content must be a non-empty string' };
  }
  if (content === row.content) {
    return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'correction content must differ from the current content' };
  }
  if (containsSecretLikeText(correction.content)) {
    return { ok: false, code: 'MEMORY_CONTENT_BLOCKED', reason: 'correction looks like a credential or secret and is not stored' };
  }
  const sensitivity = correction.sensitivity === undefined
    ? normalizeSensitivity(row.sensitivity) : correction.sensitivity;
  if (!isMemorySensitivity(sensitivity)) {
    return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'sensitivity must be one of normal, private, secret' };
  }
  if (sensitivity === 'secret') {
    return { ok: false, code: 'MEMORY_CONTENT_BLOCKED', reason: 'secret corrections are not stored' };
  }
  const kind = correction.kind === undefined ? normalizeKind(row.kind) : correction.kind;
  if (!isMemoryKind(kind)) {
    return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'kind must be one of fact, decision, preference, constraint' };
  }
  const confidence = optionalUnitInterval(correction.confidence);
  const entrenchment = optionalUnitInterval(correction.entrenchment);
  const salience = optionalUnitInterval(correction.salience);
  if (confidence === null || entrenchment === null || salience === null) {
    return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'confidence, entrenchment and salience must each be a number between 0 and 1' };
  }
  if (correction.assertedAt !== undefined && Number.isNaN(Date.parse(correction.assertedAt))) {
    return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'assertedAt must be an ISO timestamp' };
  }
  const predicate = correction.predicate ?? row.predicate ?? undefined;
  const policy = predicate === undefined ? undefined : getPredicatePolicy(predicate, correction.policyVersion);
  const policyVersion = policy?.version ?? correction.policyVersion ?? row.policy_version;
  const policyId = policy?.predicate ?? row.policy_id ?? GOVERNANCE_POLICY_ID;
  const retentionPolicy = policy?.retentionPolicy ?? row.retention_policy ?? undefined;
  const safeReason = boundedText(
    typeof correction.reason === 'string' && correction.reason.trim().length > 0 ? correction.reason : 'user_correction',
    200,
  );
  const sourceTrust = typeof correction.sourceTrust === 'string' && correction.sourceTrust.length > 0
    ? correction.sourceTrust : 'user_direct';
  const now = nowIso(host.clock);
  const priorEvidence = ledger.listCommitmentEvidence(row.id);
  const evidenceInput = correction.evidence;
  let referencedEvidenceId: string | undefined;
  if (evidenceInput?.id !== undefined) {
    const existing = ledger.getEvidence(evidenceInput.id);
    if (existing === undefined) return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'referenced evidence was not found' };
    if (scopeKeyOfRow(existing) !== rowKey) {
      return { ok: false, code: 'MEMORY_SCOPE_INVALID', reason: 'referenced evidence is not in the requested scope' };
    }
    if (normalizeSensitivity(existing.sensitivity) === 'secret' || containsSecretLikeText(existing.excerpt)) {
      return { ok: false, code: 'MEMORY_CONTENT_BLOCKED', reason: 'referenced evidence is secret and cannot be linked' };
    }
    referencedEvidenceId = existing.id;
  }
  const evidenceExcerpt = typeof evidenceInput?.excerpt === 'string' && evidenceInput.excerpt.trim().length > 0
    ? evidenceInput.excerpt.trim() : content;
  if (containsSecretLikeText(evidenceExcerpt)) {
    return { ok: false, code: 'MEMORY_CONTENT_BLOCKED', reason: 'correction evidence looks like a credential or secret and is not stored' };
  }
  const evidenceSensitivity = evidenceInput?.sensitivity === undefined
    ? sensitivity : evidenceInput.sensitivity;
  if (!isMemorySensitivity(evidenceSensitivity)) {
    return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'evidence sensitivity must be one of normal, private, secret' };
  }
  if (evidenceSensitivity === 'secret') {
    return { ok: false, code: 'MEMORY_CONTENT_BLOCKED', reason: 'secret correction evidence is not stored' };
  }
  const targetScope: MemoryScope = { type: normalizeScopeType(row.scope_type), id: row.scope_id };
  const assertedAt = isoOrUndefined(correction.assertedAt) ?? isoOrUndefined(correction.evidence?.occurredAt) ?? now;
  const newRecordId = host.newId('mem');
  const adjudication = createAdjudication(host, {
    scope: targetScope,
    predicate,
    policy: policy ?? policyForRow(host, row),
    policyId,
    policyVersion,
    conflictPolicy: policy?.conflictPolicy ?? policyForRow(host, row)?.conflictPolicy ?? 'user-correction',
    decision: 'user_correction',
    reason: safeReason,
    actor: 'user',
    now,
    existing: [row],
    incoming: {
      id: newRecordId,
      kind,
      status: 'active',
      content,
      excerpt: boundedText(content, Math.min(host.config.maxExcerptChars, 240)),
      sourceTrust,
      validFrom: now,
      assertedAt,
      recordedAt: now,
    },
    winnerId: newRecordId,
    loserIds: [row.id],
    reviewRequested: false,
    clarificationRequested: false,
  });
  ledger.transaction(() => {
    let newEvidenceId = referencedEvidenceId;
    if (newEvidenceId === undefined) {
      newEvidenceId = host.newId('ev');
      const excerpt = boundedText(evidenceExcerpt, host.config.maxExcerptChars);
      ledger.insertEvidence({
        id: newEvidenceId,
        scope_type: targetScope.type,
        scope_id: targetScope.id,
        source_kind: typeof evidenceInput?.sourceKind === 'string' && evidenceInput.sourceKind.length > 0
          ? evidenceInput.sourceKind : 'user_correction',
        source_session_id: caller.sessionId ?? null,
        source_event_seq: null,
        source_message_id: null,
        source_ref: typeof evidenceInput?.sourceRef === 'string' && evidenceInput.sourceRef.length > 0
          ? evidenceInput.sourceRef : `correction:${row.id}#${newEvidenceId}`,
        excerpt,
        content_hash: hashText(excerpt),
        occurred_at: evidenceInput?.occurredAt ?? null,
        recorded_at: now,
        source_trust: typeof evidenceInput?.sourceTrust === 'string' && evidenceInput.sourceTrust.length > 0
          ? evidenceInput.sourceTrust : sourceTrust,
        sensitivity: evidenceSensitivity,
        retention_status: typeof evidenceInput?.retentionStatus === 'string' && evidenceInput.retentionStatus.length > 0
          ? evidenceInput.retentionStatus : 'active',
        created_at: now,
      });
    }
    const extraEvidence = priorEvidence
      .filter((entry) => entry.id !== newEvidenceId)
      .map((entry) => ({ evidenceId: entry.id, relation: 'prior' }));
    const newRow = createCommitment(host, {
      id: newRecordId,
      kind,
      content,
      scope: targetScope,
      evidenceId: newEvidenceId,
      sourceTrust,
      status: 'active',
      reason: safeReason,
      now,
      assertedAt,
      userConfirmed: true,
      predicate,
      policyId,
      policyVersion,
      sensitivity,
      retentionStatus: 'active',
      retentionPolicy,
      derivation: {
        origin: 'user_correction',
        generatorVersion: typeof correction.generatorVersion === 'string' && correction.generatorVersion.length > 0
          ? correction.generatorVersion : GENERATOR_VERSION,
        premiseIds: [row.id],
        inference: false,
      },
      confidence: confidence ?? (row.confidence ?? undefined),
      entrenchment: entrenchment ?? (row.entrenchment ?? undefined),
      salience: salience ?? (row.salience ?? undefined),
      supersedesId: row.id,
      extraEvidence,
      actor: 'user',
      decisionCode: 'user_correction',
      details: { supersedesId: row.id, previousStatus: current, reason: safeReason, adjudication },
    });
    ledger.markCommitmentSuperseded(row.id, newRow.id, now);
    appendRevision(host, ledger, row, current, 'superseded', `corrected_by_user: ${safeReason}`, 'user', now, {
      policyId: row.policy_id ?? undefined,
      decisionCode: 'user_correction',
      details: { supersededBy: newRow.id, reason: safeReason, adjudication },
    });
    void newRow;
  });
  const newRow = ledger.getCommitment(newRecordId);
  const oldRow = ledger.getCommitment(row.id);
  if (newRow === undefined || oldRow === undefined) {
    throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'memory correction was not persisted');
  }
  return {
    ok: true,
    record: toRecord(host, ledger, newRow, ledger.listRevisions(newRow.id)),
    previousRecord: toRecord(host, ledger, oldRow, ledger.listRevisions(oldRow.id)),
    adjudication,
  };
}

export async function getAudit(host: MemoryServiceHost,
  id: string,
  caller: MemoryCaller,
  options: { readonly scope: MemoryScopeFilter; readonly includeChain?: boolean | undefined },
): Promise<readonly MemoryAuditEntry[] | undefined> {
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'memory id must be a non-empty bounded string');
  }
  if (options === null || options === undefined || typeof options !== 'object') {
    throw new MemoryError('MEMORY_SCOPE_INVALID', 'scope is required for this memory read');
  }
  const requestedScopes = resolveScopeFilter(options.scope, caller);
  const scopeKeys = new Set(requestedScopes.map(scopeLabel));
  const visible = visibleScopeKeys(caller);
  const ledger = host.requireLedger();
  const row = ledger.getCommitment(id);
  if (row === undefined) return undefined;
  const inScope = (entry: CommitmentRow): boolean => {
    const key = scopeKeyOfRow(entry);
    return scopeKeys.has(key) && visible.has(key);
  };
  if (!inScope(row)) return undefined;
  const chain: CommitmentRow[] = [row];
  const seen = new Set<string>([row.id]);
  if (options.includeChain === true) {
    let cursor: CommitmentRow = row;
    while (cursor.supersedes_id !== null) {
      const previous = ledger.getCommitment(cursor.supersedes_id);
      if (previous === undefined || seen.has(previous.id) || !inScope(previous)) break;
      seen.add(previous.id);
      chain.unshift(previous);
      cursor = previous;
    }
    cursor = row;
    while (cursor.superseded_by_id !== null) {
      const next = ledger.getCommitment(cursor.superseded_by_id);
      if (next === undefined || seen.has(next.id) || !inScope(next)) break;
      seen.add(next.id);
      chain.push(next);
      cursor = next;
    }
  }
  const entries: MemoryAuditEntry[] = [];
  for (const item of chain) {
    for (const revisionRow of ledger.listRevisions(item.id)) {
      entries.push({ commitmentId: item.id, ...revision(host, revisionRow) });
    }
  }
  return entries;
}

export function collectAdjudications(host: MemoryServiceHost, rows: readonly CommitmentRow[], commitmentId?: string): MemoryConflictAdjudication[] {
  const ledger = host.requireLedger();
  const found = new Map<string, MemoryConflictAdjudication>();
  for (const row of rows) {
    for (const entry of ledger.listRevisions(row.id)) {
      const details = parseJsonRecord(entry.details_json);
      const candidate = details?.adjudication;
      if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
      const adjudication = candidate as unknown as MemoryConflictAdjudication;
      if (typeof adjudication.id !== 'string' || typeof adjudication.decision !== 'string') continue;
      if (commitmentId !== undefined
        && !(Array.isArray(adjudication.parties) && adjudication.parties.some((party) => party?.commitmentId === commitmentId))) continue;
      found.set(adjudication.id, adjudication);
    }
  }
  return [...found.values()].sort((left, right) => right.decidedAt.localeCompare(left.decidedAt) || left.id.localeCompare(right.id));
}

export async function listConflictAdjudications(host: MemoryServiceHost,
  caller: MemoryCaller,
  options: { readonly scope: MemoryScopeFilter; readonly commitmentId?: string | undefined; readonly limit?: number | undefined },
): Promise<readonly MemoryConflictAdjudication[]> {
  if (options === null || options === undefined || typeof options !== 'object') {
    throw new MemoryError('MEMORY_SCOPE_INVALID', 'scope is required for memory conflict reads');
  }
  const scopeKeys = new Set(resolveScopeFilter(options.scope, caller).map(scopeLabel));
  const visible = visibleScopeKeys(caller);
  const ledger = host.requireLedger();
  const rows = ledger.listCommitments().filter((row) => {
    const key = scopeKeyOfRow(row);
    return scopeKeys.has(key) && visible.has(key);
  });
  const limit = typeof options.limit === 'number' && Number.isInteger(options.limit)
    ? Math.min(200, Math.max(1, options.limit)) : 100;
  return collectAdjudications(host, rows, options.commitmentId).slice(0, limit);
}

export async function listConflictAdjudicationsForOwnerConsole(host: MemoryServiceHost, limit = 100): Promise<readonly MemoryConflictAdjudication[]> {
  const ledger = host.requireLedger();
  const bounded = Number.isInteger(limit) ? Math.min(200, Math.max(1, limit)) : 100;
  return collectAdjudications(host, ledger.listCommitments()).slice(0, bounded);
}

export async function getEvidence(host: MemoryServiceHost,
  evidenceId: string,
  caller: MemoryCaller,
  options: { readonly scope: MemoryScopeFilter },
): Promise<MemoryEvidenceRef | undefined> {
  if (typeof evidenceId !== 'string' || evidenceId.length === 0 || evidenceId.length > 128) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'evidence id must be a non-empty bounded string');
  }
  if (options === null || options === undefined || typeof options !== 'object') {
    throw new MemoryError('MEMORY_SCOPE_INVALID', 'scope is required for this memory read');
  }
  const scopeKeys = new Set(resolveScopeFilter(options.scope, caller).map(scopeLabel));
  const ledger = host.requireLedger();
  const row = ledger.getEvidence(evidenceId);
  if (row === undefined) return undefined;
  const key = scopeKeyOfRow(row);
  if (!scopeKeys.has(key) || !visibleScopeKeys(caller).has(key)) return undefined;
  return evidenceRef(host, row);
}
