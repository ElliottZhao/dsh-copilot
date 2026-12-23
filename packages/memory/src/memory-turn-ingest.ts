

import {
  MemoryError,
  type AutoActivationDecision,
  type MemoryCaller,
  type MemoryKind,
  type MemorySensitivity,
  type MemoryScope,
} from './contracts.ts';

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
import { hostIssuedCaller } from './caller.ts';
import { boundedText,
  hashText } from './safety.ts';
import {
  visibleScopeKeys,
} from './scope.ts';

import {
  isMemorySensitivity,
  nowIso,
  optionalUnitInterval,
  GENERATOR_VERSION,
  POLICY_VERSION,
} from './service-utils.ts';
import type { MemoryServiceHost } from './memory-service-host.ts';
import { adjudicateWrite, appendRevision, createCommitment } from './commitment-records.ts';
import {
  persistSessionLogEnvelopes,
  type ProducedTurnEvidence,
  type SessionLogCaptureInfo,
} from './session-log-envelope.ts';

/** Extracted collaborator; behavior moved verbatim from MemoryService. */

export async function ingestTurn(host: MemoryServiceHost, input: {
  readonly runKey: string;
  readonly sessionId: string;
  readonly turn: number;
  readonly taskId?: string | undefined;
  readonly cwd?: string | undefined;
  readonly projectId?: string | undefined;
  /** Truthful capture metadata for the session_log envelope (never part of candidate content). */
  readonly captureInfo?: SessionLogCaptureInfo | undefined;
  readonly candidates: readonly {
    readonly kind: MemoryKind;
    readonly content: string;
    readonly scopeType: 'user' | 'project' | 'session' | 'task';
    readonly seq: number;
    readonly messageId: string;
    readonly eventTime: number;
    readonly sourceTrust: string;
    readonly predicate?: string | undefined;
    readonly policyVersion?: string | undefined;
    readonly origin?: string | undefined;
    readonly sensitivity?: MemorySensitivity | undefined;
    readonly attemptAutoActivate?: boolean | undefined;
    readonly derivation?: {
      readonly origin?: string | undefined;
      readonly generatorVersion?: string | undefined;
      readonly premiseIds?: readonly string[] | undefined;
      readonly inference?: boolean | undefined;
    } | undefined;
    readonly confidence?: number | undefined;
    readonly entrenchment?: number | undefined;
    readonly salience?: number | undefined;
    readonly sourceKind?: string | undefined;
  }[];
}): Promise<{ readonly evidence: number; readonly candidates: number }> {
  const ledger = host.requireLedger();
  if (ledger.getExtractionRun(input.runKey) !== undefined) return { evidence: 0, candidates: 0 };
  const now = nowIso(host.clock);
  let evidenceCount = 0;
  let candidateCount = 0;
  let skippedRun = false;
  ledger.transaction(() => {
    if (ledger.getExtractionRun(input.runKey) !== undefined) { skippedRun = true; return; }
    const producedEvidence: ProducedTurnEvidence[] = [];
    const caller: MemoryCaller = hostIssuedCaller({
      userId: 'owner',
      sessionId: input.sessionId,
      projectId: input.projectId,
      taskId: input.taskId,
      cwd: input.cwd,
    });
    const visibleKeys = visibleScopeKeys(caller);
    for (const candidate of input.candidates) {
      const content = boundedText(candidate.content, host.config.maxExcerptChars);
      if (content.length === 0 || containsSecretLikeText(content)) continue;
      if (ledger.findEvidenceBySource(input.sessionId, candidate.seq, candidate.messageId) !== undefined) continue;
      const occurredAt = new Date(candidate.eventTime).toISOString();
      const evidenceId = host.newId('ev');
      const sourceRef = `session:${input.sessionId}#seq:${candidate.seq}`;
      // Automatic capture is temporary by construction: task/session only. A project/user draft is
      // never auto-promoted, even if a custom extractor asks for it.
      let scope: MemoryScope;
      if (candidate.scopeType === 'session' && typeof input.sessionId === 'string' && input.sessionId.length > 0) {
        scope = { type: 'session', id: input.sessionId };
      } else if (typeof input.taskId === 'string' && input.taskId.length > 0) {
        scope = { type: 'task', id: input.taskId };
      } else if (typeof input.sessionId === 'string' && input.sessionId.length > 0) {
        scope = { type: 'session', id: input.sessionId };
      } else {
        throw new MemoryError('MEMORY_CONTEXT_UNAVAILABLE', 'captured turn has no host-resolved temporary scope');
      }
      const sensitivity = candidate.sensitivity === undefined ? 'normal' : candidate.sensitivity;
      if (!isMemorySensitivity(sensitivity) || sensitivity === 'secret') continue;
      const origin = typeof candidate.origin === 'string' && candidate.origin.length > 0
        ? candidate.origin
        : isAuthoritativeToolSource(candidate.sourceTrust)
          ? candidate.sourceTrust
          : (candidate.sourceTrust === 'user_direct' ? 'user_direct' : 'model_inference');
      const predicate = typeof candidate.predicate === 'string' && candidate.predicate.trim().length > 0
        ? candidate.predicate.trim() : undefined;
      const policy: PredicatePolicy | undefined = predicate === undefined
        ? undefined : getPredicatePolicy(predicate, candidate.policyVersion);
      let decision: AutoActivationDecision;
      if (candidate.attemptAutoActivate === true) {
        decision = evaluateAutoActivation({
          predicate,
          policyVersion: candidate.policyVersion,
          kind: candidate.kind,
          content,
          origin,
          sourceTrust: candidate.sourceTrust,
          sensitivity,
          evidenceCount: 1,
          evidenceTrusts: [candidate.sourceTrust],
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
      const recordId = host.newId('mem');
      const excerpt = boundedText(content, Math.min(host.config.maxExcerptChars, 240));
      const resolution = adjudicateWrite(host, {
        ledger,
        recordId,
        kind: candidate.kind,
        content,
        excerpt,
        scope,
        predicate,
        policy,
        sourceTrust: candidate.sourceTrust,
        origin,
        evidenceTrusts: [candidate.sourceTrust],
        evidenceCount: 1,
        sensitivity,
        decision,
        assertedAt: occurredAt,
        now,
        actor: 'system',
        visibleKeys,
        allowAuthoritativeUpdate: true,
        defaultReason: 'auto_extracted_candidate',
      });
      const sourceKind = candidate.sourceKind === 'assistant_final_reply'
        || candidate.sourceKind === 'tool_result'
        || candidate.sourceKind === 'file_observation'
        || candidate.sourceKind === 'user_statement'
        ? candidate.sourceKind
        : 'user_statement';
      const contentHash = hashText(content);
      ledger.insertEvidence({
        id: evidenceId,
        scope_type: scope.type,
        scope_id: scope.id,
        source_kind: sourceKind,
        source_session_id: input.sessionId,
        source_event_seq: candidate.seq,
        source_message_id: candidate.messageId,
        source_ref: sourceRef,
        excerpt: content,
        content_hash: contentHash,
        occurred_at: occurredAt,
        recorded_at: now,
        source_trust: candidate.sourceTrust,
        sensitivity,
        retention_status: 'active',
        created_at: now,
      });
      evidenceCount += 1;
      producedEvidence.push({
        evidenceId,
        scope,
        content,
        contentHash,
        locator: sourceRef,
        occurredAt,
        sourceTrust: candidate.sourceTrust,
        sensitivity,
      });
      const confidence = optionalUnitInterval(candidate.confidence);
      const entrenchment = optionalUnitInterval(candidate.entrenchment);
      const salience = optionalUnitInterval(candidate.salience);
      createCommitment(host, {
        id: recordId,
        kind: candidate.kind,
        content,
        scope,
        evidenceId,
        sourceTrust: candidate.sourceTrust,
        status: resolution.status,
        reason: resolution.reason,
        now,
        predicate,
        policyId: policy?.predicate ?? (predicate === undefined ? GOVERNANCE_POLICY_ID : UNCONTROLLED_POLICY_ID),
        policyVersion: policy?.version ?? (predicate === undefined ? POLICY_VERSION : GOVERNANCE_POLICY_VERSION),
        sensitivity,
        retentionStatus: 'active',
        retentionPolicy: policy?.retentionPolicy ?? 'indefinite',
        derivation: {
          origin: typeof candidate.derivation?.origin === 'string' ? candidate.derivation.origin : origin,
          generatorVersion: typeof candidate.derivation?.generatorVersion === 'string'
            ? candidate.derivation.generatorVersion : GENERATOR_VERSION,
          premiseIds: Array.isArray(candidate.derivation?.premiseIds)
            ? candidate.derivation.premiseIds.filter((value): value is string => typeof value === 'string') : [],
          inference: candidate.derivation?.inference === true || origin === 'model_inference',
        },
        confidence: confidence ?? undefined,
        entrenchment: entrenchment ?? undefined,
        salience: salience ?? undefined,
        assertedAt: occurredAt,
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
      candidateCount += 1;
    }
    // Session Log adapter (#34): the same transaction turns the evidence produced by this
    // successful turn into one session_log envelope, reusing these existing evidence rows.
    if (evidenceCount > 0) {
      persistSessionLogEnvelopes(host, ledger, {
        sessionId: input.sessionId,
        turn: input.turn,
        runKey: input.runKey,
        recordedAt: now,
        ...(input.captureInfo === undefined ? {} : { captureInfo: input.captureInfo }),
      }, producedEvidence);
    }
    ledger.insertExtractionRun(input.runKey, input.sessionId, input.turn, now, evidenceCount, candidateCount);
  });
  host.scheduleRetrievalSync();
  return { evidence: skippedRun ? 0 : evidenceCount, candidates: skippedRun ? 0 : candidateCount };
}
