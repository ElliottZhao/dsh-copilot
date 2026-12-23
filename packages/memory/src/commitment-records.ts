

import {
  isHistoricalStatus,
  scopeLabel,
  type AutoActivationDecision,
  type ConflictAdjudicationDecision,
  type MemoryDerivation,
  type MemoryEvidenceRef,
  type MemoryFlags,
  type MemoryKind,
  type MemoryConflictAdjudication,
  type MemoryConflictParty,
  type MemoryRecord,
  type MemoryRevision,
  type MemorySensitivity,
  type MemoryScope,
  type MemoryScopeConflict,
  type MemoryStatus,
} from './contracts.ts';

import type {
  CommitmentRow,
  EvidenceRow,
  MemoryLedger,
  RevisionRow,
} from './ledger.ts';

import {
  GOVERNANCE_POLICY_ID,
  GOVERNANCE_POLICY_VERSION,
  UNCONTROLLED_POLICY_ID,
  getPredicatePolicy,
  looksSpeculativeOrQuestion,
} from './policy.ts';

import type { PredicatePolicy } from './contracts.ts';

import {
  classifySourceClass,
  commitmentsConflict,
  isAuthoritativeToolSource,
  partyFromRow,
} from './conflicts.ts';

import { boundedText,
  hashText } from './safety.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import { bridgeLegacyCommitment, legacyBridgeView } from './legacy-record-bridge.ts';
import { mediaRefFromRow } from './media-ref-service.ts';
import {
  normalizeScopeType,
  scopeKeyOfRow,
} from './scope.ts';

import {
  isPresent,
  normalizeKind,
  normalizeSensitivity,
  normalizeStatus,
  parseJsonRecord,
  GENERATOR_VERSION,
  POLICY_VERSION,
} from './service-utils.ts';

import type { MemoryServiceHost } from './memory-service-host.ts';

/** Extracted collaborator; behavior moved verbatim from MemoryService. */

export interface IncomingSnapshot {
  readonly id: string;
  readonly kind: MemoryKind;
  readonly status: MemoryStatus;
  readonly content: string;
  readonly excerpt: string;
  readonly sourceTrust: string;
  readonly validFrom?: string | undefined;
  readonly validTo?: string | undefined;
  readonly assertedAt: string;
  readonly recordedAt: string;
}

export interface AdjudicationInput {
  readonly scope: MemoryScope;
  readonly predicate?: string | undefined;
  readonly policy?: PredicatePolicy | undefined;
  readonly policyId?: string | undefined;
  readonly policyVersion?: string | undefined;
  readonly conflictPolicy?: MemoryConflictAdjudication['conflictPolicy'] | undefined;
  readonly decision: ConflictAdjudicationDecision;
  readonly reason: string;
  readonly actor: string;
  readonly now: string;
  readonly existing: readonly CommitmentRow[];
  readonly incoming: IncomingSnapshot;
  readonly clarificationRequested?: boolean | undefined;
  readonly reviewRequested?: boolean | undefined;
  readonly question?: string | undefined;
  readonly winnerId?: string | undefined;
  readonly loserIds?: readonly string[] | undefined;
}

export interface ConflictResolutionInput {
  readonly ledger: MemoryLedger;
  readonly recordId: string;
  readonly kind: MemoryKind;
  readonly content: string;
  readonly excerpt: string;
  readonly scope: MemoryScope;
  readonly predicate?: string | undefined;
  readonly policy?: PredicatePolicy | undefined;
  readonly sourceTrust: string;
  readonly origin: string;
  readonly evidenceTrusts: readonly string[];
  readonly evidenceCount: number;
  readonly sensitivity: MemorySensitivity;
  readonly decision: AutoActivationDecision;
  readonly validFrom?: string | undefined;
  readonly validTo?: string | undefined;
  readonly assertedAt: string;
  readonly now: string;
  readonly actor: string;
  readonly visibleKeys: ReadonlySet<string>;
  readonly allowAuthoritativeUpdate: boolean;
  readonly userReason?: string | undefined;
  readonly defaultReason: string;
  readonly excludeId?: string | undefined;
}

export interface UpdateTarget {
  readonly row: CommitmentRow;
  readonly closingValidTo: string;
}

export interface ConflictResolution {
  readonly status: MemoryStatus;
  readonly reason: string;
  readonly activation: AutoActivationDecision;
  readonly conflict?: MemoryScopeConflict | undefined;
  readonly adjudication?: MemoryConflictAdjudication | undefined;
  readonly updateTargets: readonly UpdateTarget[];
  readonly decisionCode?: string | undefined;
  readonly details: Readonly<Record<string, unknown>>;
}

export function evidenceRef(host: MemoryServiceHost, row: EvidenceRow | undefined): MemoryEvidenceRef | undefined {
  if (row === undefined) return undefined;
  const scope: MemoryScope = { type: normalizeScopeType(row.scope_type), id: row.scope_id };
  const envelopeBlock = host.ledger?.getEnvelopeBlockByEvidence(row.id);
  let mediaRef: import('./media-ref-contracts.ts').MediaRef | undefined;
  try {
    const db = host.ledger === undefined ? undefined : getLedgerDatabase(host.ledger);
    const mediaRow = db?.prepare('SELECT * FROM media_refs WHERE evidence_id = ? ORDER BY created_at ASC, id ASC LIMIT 1').get(row.id) as import('./media-ref-service.ts').MediaRefRow | undefined;
    if (mediaRow !== undefined) mediaRef = mediaRefFromRow(mediaRow);
  } catch { /* optional table */ }
  return {
    id: row.id,
    scope,
    sourceKind: row.source_kind,
    sourceRef: row.source_ref,
    sourceTrust: row.source_trust,
    recordedAt: row.recorded_at,
    occurredAt: row.occurred_at ?? undefined,
    excerpt: row.excerpt,
    contentHash: row.content_hash,
    sensitivity: normalizeSensitivity(row.sensitivity),
    retentionStatus: row.retention_status,
    ...(envelopeBlock === undefined ? {} : { envelopeId: envelopeBlock.envelope_id, blockId: envelopeBlock.id }),
    ...(mediaRef === undefined ? {} : { mediaRef }),
  };
}

export function revision(host: MemoryServiceHost, row: RevisionRow): MemoryRevision {
  return {
    revision: row.revision,
    fromStatus: row.from_status === null ? null : normalizeStatus(row.from_status),
    toStatus: normalizeStatus(row.to_status),
    reason: row.reason,
    actor: row.actor,
    policyVersion: row.policy_version,
    generatorVersion: row.generator_version,
    at: row.at,
    policyId: row.policy_id ?? undefined,
    decisionCode: row.decision_code ?? undefined,
    details: parseJsonRecord(row.details_json),
  };
}

export function toRecord(host: MemoryServiceHost, ledger: MemoryLedger, row: CommitmentRow, revisions?: readonly RevisionRow[], extraStale = false): MemoryRecord {
  const now = host.clock();
  const status = normalizeStatus(row.status);
  const validTo = row.valid_to;
  const expired = validTo !== null && Date.parse(validTo) <= now.getTime();
  const validFrom = row.valid_from;
  const notYetValid = validFrom !== null && Date.parse(validFrom) > now.getTime();
  const historical = isHistoricalStatus(status) || expired || notYetValid;
  const evidenceRow = row.evidence_id === null ? undefined : ledger.getEvidence(row.evidence_id);
  const stale = extraStale || (evidenceRow !== undefined && evidenceRow.retention_status !== 'active');
  const sensitivity = evidenceRow === undefined ? undefined : evidenceRow.sensitivity as MemorySensitivity;
  const flags: MemoryFlags = {
    candidate: status === 'candidate',
    disputed: status === 'disputed',
    stale,
    expired,
    notYetValid,
    historical,
    userConfirmed: row.user_confirmed === 1,
  };
  const scope: MemoryScope = { type: normalizeScopeType(row.scope_type), id: row.scope_id };
  const linkedEvidence = ledger.listCommitmentEvidence(row.id)
    .map((entry) => evidenceRef(host, entry))
    .filter(isPresent);
  const rawDerivation = parseJsonRecord(row.derivation_json);
  const derivation: MemoryDerivation | undefined = rawDerivation === undefined ? undefined : {
    origin: typeof rawDerivation.origin === 'string' ? rawDerivation.origin : 'unknown',
    generatorVersion: typeof rawDerivation.generatorVersion === 'string'
      ? rawDerivation.generatorVersion : row.generator_version,
    premiseIds: Array.isArray(rawDerivation.premiseIds)
      ? rawDerivation.premiseIds.filter((value): value is string => typeof value === 'string') : [],
    inference: rawDerivation.inference === true,
  };
  return {
    id: row.id,
    kind: normalizeKind(row.kind),
    status,
    content: row.content,
    excerpt: row.excerpt,
    scope: { ...scope, label: scopeLabel(scope) },
    evidence: evidenceRef(host, evidenceRow),
    evidenceRefs: linkedEvidence.length > 0 ? linkedEvidence : undefined,
    sourceTrust: row.source_trust,
    confidence: row.confidence ?? undefined,
    entrenchment: row.entrenchment ?? undefined,
    salience: row.salience ?? undefined,
    userConfirmed: row.user_confirmed === 1,
    validFrom: row.valid_from ?? undefined,
    validTo: row.valid_to ?? undefined,
    assertedAt: row.asserted_at,
    recordedAt: row.recorded_at,
    updatedAt: row.updated_at,
    supersedesId: row.supersedes_id ?? undefined,
    supersededById: row.superseded_by_id ?? undefined,
    reason: row.reason ?? undefined,
    policyVersion: row.policy_version,
    policyId: row.policy_id ?? undefined,
    predicate: row.predicate ?? undefined,
    sensitivity: normalizeSensitivity(sensitivity ?? row.sensitivity),
    retentionStatus: row.retention_status,
    retentionPolicy: row.retention_policy ?? undefined,
    derivation,
    actionable: status === 'active' && !expired && !notYetValid,
    generatorVersion: row.generator_version,
    flags,
    revisions: revisions === undefined ? undefined : revisions.map((entry) => revision(host, entry)),
    conflictAdjudications: revisions === undefined ? undefined : adjudicationsFromRevisions(host, revisions),
    ...(legacyBridgeView(host, row) ?? {}),
  };
}

export function adjudicationsFromRevisions(host: MemoryServiceHost, revisions: readonly RevisionRow[]): readonly MemoryConflictAdjudication[] | undefined {
  const found = new Map<string, MemoryConflictAdjudication>();
  for (const entry of revisions) {
    const details = parseJsonRecord(entry.details_json);
    const candidate = details?.adjudication;
    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    const adjudication = candidate as unknown as MemoryConflictAdjudication;
    if (typeof adjudication.id !== 'string' || typeof adjudication.decision !== 'string') continue;
    found.set(adjudication.id, adjudication);
  }
  return found.size === 0 ? undefined : [...found.values()];
}

export function appendRevision(host: MemoryServiceHost,
  ledger: MemoryLedger,
  row: CommitmentRow,
  fromStatus: MemoryStatus | null,
  toStatus: MemoryStatus,
  reason: string,
  actor: string,
  at: string,
  options: {
    readonly policyVersion?: string | undefined;
    readonly generatorVersion?: string | undefined;
    readonly policyId?: string | undefined;
    readonly decisionCode?: string | undefined;
    readonly details?: Readonly<Record<string, unknown>> | undefined;
  } = {},
): void {
  ledger.insertRevision({
    commitment_id: row.id,
    revision: ledger.listRevisions(row.id).length + 1,
    from_status: fromStatus,
    to_status: toStatus,
    reason,
    actor,
    policy_version: options.policyVersion ?? row.policy_version,
    generator_version: options.generatorVersion ?? row.generator_version,
    at,
    snapshot_json: JSON.stringify({
      status: toStatus,
      content: row.content,
      scope: scopeKeyOfRow(row),
      ...(options.details ?? {}),
    }),
    policy_id: options.policyId ?? row.policy_id,
    decision_code: options.decisionCode ?? null,
    details_json: options.details === undefined ? null : JSON.stringify(options.details),
  });
  // Consolidated artifacts are derived views over the current ledger; only artifacts whose
  // recorded inputRefs overlap this changed commitment/revision become stale (unrelated sessions stay fresh).
  ledger.markConsolidationArtifactsStaleForInput(row.id, 'inputs-changed', at);
}

export function createCommitment(host: MemoryServiceHost, input: {
  readonly kind: MemoryKind;
  readonly content: string;
  readonly scope: MemoryScope;
  readonly evidenceId: string;
  readonly id?: string | undefined;
  readonly sourceTrust: string;
  readonly status: MemoryStatus;
  readonly reason: string;
  readonly now: string;
  readonly userConfirmed?: boolean | undefined;
  readonly predicate?: string | undefined;
  readonly policyId?: string | undefined;
  readonly policyVersion?: string | undefined;
  readonly sensitivity?: MemorySensitivity | undefined;
  readonly retentionStatus?: string | undefined;
  readonly retentionPolicy?: string | undefined;
  readonly derivation?: MemoryDerivation | undefined;
  readonly confidence?: number | undefined;
  readonly entrenchment?: number | undefined;
  readonly salience?: number | undefined;
  readonly validFrom?: string | undefined;
  readonly validTo?: string | undefined;
  readonly assertedAt?: string | undefined;
  readonly supersedesId?: string | undefined;
  readonly extraEvidence?: readonly { readonly evidenceId: string; readonly relation: string }[] | undefined;
  readonly actor?: string | undefined;
  readonly decisionCode?: string | undefined;
  readonly details?: Readonly<Record<string, unknown>> | undefined;
}): CommitmentRow {
  const ledger = host.requireLedger();
  const content = boundedText(input.content, host.config.maxExcerptChars);
  const excerpt = boundedText(content, Math.min(host.config.maxExcerptChars, 240));
  const derivation: MemoryDerivation = input.derivation ?? {
    origin: 'system',
    generatorVersion: GENERATOR_VERSION,
    premiseIds: [],
    inference: false,
  };
  const row: CommitmentRow = {
    id: input.id ?? host.newId('mem'),
    kind: input.kind,
    status: input.status,
    scope_type: input.scope.type,
    scope_id: input.scope.id,
    content,
    excerpt,
    content_hash: hashText(content),
    evidence_id: input.evidenceId,
    source_trust: input.sourceTrust,
    policy_version: input.policyVersion ?? POLICY_VERSION,
    generator_version: derivation.generatorVersion || GENERATOR_VERSION,
    confidence: input.confidence ?? null,
    entrenchment: input.entrenchment ?? null,
    salience: input.salience ?? null,
    user_confirmed: input.userConfirmed === true ? 1 : 0,
    valid_from: input.validFrom ?? input.now,
    valid_to: input.validTo ?? null,
    asserted_at: input.assertedAt ?? input.now,
    recorded_at: input.now,
    updated_at: input.now,
    supersedes_id: input.supersedesId ?? null,
    superseded_by_id: null,
    reason: input.reason,
    predicate: input.predicate ?? null,
    policy_id: input.policyId ?? GOVERNANCE_POLICY_ID,
    sensitivity: input.sensitivity ?? 'normal',
    retention_status: input.retentionStatus ?? 'active',
    retention_policy: input.retentionPolicy ?? null,
    derivation_json: JSON.stringify(derivation),
  };
  ledger.insertCommitment(row);
  host.retrieval?.indexCommitment(row);
  ledger.insertCommitmentEvidence(row.id, input.evidenceId, 'primary', input.now);
  for (const link of input.extraEvidence ?? []) {
    if (link.evidenceId !== input.evidenceId) {
      ledger.insertCommitmentEvidence(row.id, link.evidenceId, link.relation, input.now);
    }
  }
  appendRevision(host, ledger, row, null, input.status, input.reason, input.actor ?? 'system', input.now, {
    policyId: row.policy_id ?? undefined,
    decisionCode: input.decisionCode,
    details: input.details,
  });
  bridgeLegacyCommitment(host, row);
  return row;
}

export function findCrossScopeConflict(host: MemoryServiceHost,
  ledger: MemoryLedger,
  kind: MemoryKind,
  content: string,
  predicate: string | undefined,
  targetScope: MemoryScope,
  visibleKeys: ReadonlySet<string>,
  resolution: string,
  excludeId?: string,
): MemoryScopeConflict | undefined {
  const targetKey = scopeLabel(targetScope);
  const conflicts: CommitmentRow[] = [];
  for (const row of ledger.listCommitments()) {
    if (excludeId !== undefined && row.id === excludeId) continue;
    const rowKey = scopeKeyOfRow(row);
    if (rowKey === targetKey || !visibleKeys.has(rowKey)) continue;
    const status = normalizeStatus(row.status);
    if (status !== 'active' && status !== 'disputed') continue;
    if (!commitmentsConflict(
      { kind, predicate, content },
      { kind: normalizeKind(row.kind), predicate: row.predicate, content: row.content },
      policyForRow(host, row),
    )) continue;
    conflicts.push(row);
  }
  if (conflicts.length === 0) return undefined;
  conflicts.sort((left, right) => left.id.localeCompare(right.id));
  return {
    code: 'MEMORY_SCOPE_CONFLICT',
    reason: 'cross-scope conflict with an existing commitment; existing records were not overwritten',
    conflictingIds: conflicts.map((row) => row.id),
    conflictingScopes: [...new Set(conflicts.map((row) => scopeKeyOfRow(row)))].sort(),
    resolution,
  };
}

export function findSameScopeConflicts(host: MemoryServiceHost,
  ledger: MemoryLedger,
  kind: MemoryKind,
  content: string,
  predicate: string | undefined,
  scope: MemoryScope,
  excludeId?: string,
): CommitmentRow[] {
  const targetKey = scopeLabel(scope);
  const conflicts: CommitmentRow[] = [];
  for (const row of ledger.listCommitments()) {
    if (excludeId !== undefined && row.id === excludeId) continue;
    if (scopeKeyOfRow(row) !== targetKey) continue;
    const status = normalizeStatus(row.status);
    if (status !== 'active' && status !== 'disputed') continue;
    if (!commitmentsConflict(
      { kind, predicate, content },
      { kind: normalizeKind(row.kind), predicate: row.predicate, content: row.content },
      policyForRow(host, row),
    )) continue;
    conflicts.push(row);
  }
  conflicts.sort((left, right) => left.id.localeCompare(right.id));
  return conflicts;
}

export function policyForRow(host: MemoryServiceHost, row: CommitmentRow): PredicatePolicy | undefined {
  if (typeof row.predicate !== 'string' || row.predicate.length === 0) return undefined;
  return getPredicatePolicy(row.predicate, row.policy_version) ?? getPredicatePolicy(row.predicate);
}

export function createAdjudication(host: MemoryServiceHost, input: AdjudicationInput): MemoryConflictAdjudication {
  const policy = input.policy;
  const predicate = input.predicate ?? policy?.predicate;
  const policyId = input.policyId ?? policy?.predicate ?? (predicate === undefined ? GOVERNANCE_POLICY_ID : UNCONTROLLED_POLICY_ID);
  const policyVersion = input.policyVersion ?? policy?.version ?? (predicate === undefined ? POLICY_VERSION : GOVERNANCE_POLICY_VERSION);
  const conflictPolicy = input.conflictPolicy ?? policy?.conflictPolicy ?? 'dispute';
  const incomingParty: MemoryConflictParty = {
    commitmentId: input.incoming.id,
    role: 'incoming',
    status: input.incoming.status,
    kind: input.incoming.kind,
    sourceTrust: input.incoming.sourceTrust,
    sourceClass: classifySourceClass(input.incoming.sourceTrust),
    excerpt: input.incoming.excerpt,
    ...(input.incoming.validFrom === undefined ? {} : { validFrom: input.incoming.validFrom }),
    ...(input.incoming.validTo === undefined ? {} : { validTo: input.incoming.validTo }),
    assertedAt: input.incoming.assertedAt,
    recordedAt: input.incoming.recordedAt,
  };
  const parties: MemoryConflictParty[] = [...input.existing.map((row) => partyFromRow(row, 'existing')), incomingParty];
  const clarificationRequested = input.clarificationRequested === true;
  const reviewRequested = input.reviewRequested === true;
  const question = input.question ?? (clarificationRequested
    ? `请澄清哪一条是当前状态：${input.existing.map((row) => `"${boundedText(row.excerpt, 80)}" (${row.id})`).join(' / ')} 与 "${boundedText(input.incoming.excerpt, 80)}" (${input.incoming.id})。`
    : undefined);
  return {
    id: host.newId('adj'),
    scope: { ...input.scope, label: scopeLabel(input.scope) },
    ...(predicate === undefined ? {} : { predicate }),
    policyId,
    policyVersion,
    conflictPolicy,
    decision: input.decision,
    reason: input.reason,
    parties,
    decidedAt: input.now,
    actor: input.actor,
    clarificationRequested,
    reviewRequested,
    ...(question === undefined ? {} : { question }),
    ...(input.winnerId === undefined ? {} : { winnerId: input.winnerId }),
    ...(input.loserIds === undefined ? {} : { loserIds: [...input.loserIds] }),
  };
}

export function adjudicateWrite(host: MemoryServiceHost, input: ConflictResolutionInput): ConflictResolution {
  let decision = input.decision;
  const incomingSnapshot = (status: MemoryStatus): IncomingSnapshot => ({
    id: input.recordId,
    kind: input.kind,
    status,
    content: input.content,
    excerpt: input.excerpt,
    sourceTrust: input.sourceTrust,
    ...(input.validFrom === undefined ? {} : { validFrom: input.validFrom }),
    ...(input.validTo === undefined ? {} : { validTo: input.validTo }),
    assertedAt: input.assertedAt,
    recordedAt: input.now,
  });
  const incomingClass = classifySourceClass(input.sourceTrust, input.origin);
  const crossScope = findCrossScopeConflict(host,
    input.ledger,
    input.kind,
    input.content,
    input.predicate,
    input.scope,
    input.visibleKeys,
    'stored_as_disputed',
    input.excludeId,
  );
  if (crossScope !== undefined) {
    if (decision.activated) {
      decision = {
        requested: true,
        outcome: 'blocked',
        activated: false,
        code: 'MEMORY_AUTO_ACTIVATION_BLOCKED',
        reason: 'cross_scope_conflict',
        reasons: [{ code: 'cross_scope_conflict', message: crossScope.reason }],
        predicate: input.policy?.predicate ?? input.predicate,
        policyVersion: input.policy?.version,
      };
    }
    const existing = crossScope.conflictingIds
      .map((id) => input.ledger.getCommitment(id))
      .filter(isPresent);
    const adjudication = createAdjudication(host, {
      scope: input.scope,
      predicate: input.predicate ?? input.policy?.predicate,
      policy: input.policy,
      decision: 'cross_scope_dispute',
      reason: crossScope.reason,
      actor: 'system',
      now: input.now,
      existing,
      incoming: incomingSnapshot('disputed'),
      reviewRequested: true,
    });
    return {
      status: 'disputed',
      reason: 'cross_scope_conflict',
      activation: decision,
      conflict: crossScope,
      adjudication,
      updateTargets: [],
      decisionCode: 'cross_scope_conflict',
      details: { activation: decision, conflict: crossScope.code, adjudication },
    };
  }

  const sameScope = input.excludeId === undefined
    ? findSameScopeConflicts(host, input.ledger, input.kind, input.content, input.predicate, input.scope)
    : findSameScopeConflicts(host, input.ledger, input.kind, input.content, input.predicate, input.scope, input.excludeId);
  const verifiedEvidence = input.evidenceCount > 0
    && input.evidenceTrusts.length > 0
    && input.evidenceTrusts.every((trust) => isAuthoritativeToolSource(trust));
  const policy = input.policy;
  const authoritativePolicy = policy !== undefined
    && policy.timeSemantics === 'state'
    && policy.cardinality === 'functional'
    && policy.conflictPolicy === 'authoritative-update';
  const incomingAuthoritative = input.allowAuthoritativeUpdate
    && incomingClass === 'authoritative_tool'
    && authoritativePolicy
    && input.sensitivity === 'normal'
    && verifiedEvidence
    && !looksSpeculativeOrQuestion(input.content);

  if (sameScope.length > 0) {
    const allExistingActive = sameScope.every((row) => normalizeStatus(row.status) === 'active');
    const existingAuthoritative = sameScope.some((row) => classifySourceClass(row.source_trust) === 'authoritative_tool');
    if (incomingAuthoritative && allExistingActive && !existingAuthoritative && policy !== undefined) {
      const activation: AutoActivationDecision = {
        requested: true,
        outcome: 'activated',
        activated: true,
        reason: `authoritative_update:${policy.predicate}@${policy.version}`,
        reasons: [],
        predicate: policy.predicate,
        policyVersion: policy.version,
      };
      const updateTargets: UpdateTarget[] = sameScope.map((row) => {
        let closing = input.validFrom ?? input.now;
        if (row.valid_from !== null && Date.parse(closing) < Date.parse(row.valid_from)) closing = input.now;
        if (row.valid_to !== null && Date.parse(row.valid_to) < Date.parse(closing)) closing = row.valid_to;
        return { row, closingValidTo: closing };
      });
      const adjudication = createAdjudication(host, {
        scope: input.scope,
        predicate: policy.predicate,
        policy,
        decision: 'authoritative_update',
        reason: 'authoritative_tool_observation_update',
        actor: 'system',
        now: input.now,
        existing: sameScope,
        incoming: incomingSnapshot('active'),
        reviewRequested: false,
        clarificationRequested: false,
        winnerId: input.recordId,
        loserIds: sameScope.map((row) => row.id),
      });
      return {
        status: 'active',
        reason: `authoritative_update:${policy.predicate}@${policy.version}`,
        activation,
        adjudication,
        updateTargets,
        decisionCode: 'authoritative_update',
        details: {
          activation,
          conflict: null,
          adjudication,
          update: {
            previousIds: sameScope.map((row) => row.id),
            nextId: input.recordId,
            previousValidTo: sameScope.map((row) => row.valid_to),
            closedValidTo: updateTargets.map((target) => target.closingValidTo),
          },
        },
      };
    }

    const activeExisting = sameScope.filter((row) => normalizeStatus(row.status) === 'active');
    const samePriority = incomingClass !== 'low_trust'
      || activeExisting.some((row) => classifySourceClass(row.source_trust) === incomingClass);
    const clarificationRequested = samePriority;
    const decisionValue: ConflictAdjudicationDecision = clarificationRequested ? 'clarification_requested' : 'dispute';
    const reason = clarificationRequested
      ? 'same_priority_conflict_requires_clarification'
      : 'low_trust_conflict_disputed';
    const conflict: MemoryScopeConflict = {
      code: 'MEMORY_CONFLICT',
      reason,
      conflictingIds: sameScope.map((row) => row.id),
      conflictingScopes: [scopeLabel(input.scope)],
      resolution: 'stored_as_disputed',
    };
    if (decision.activated) {
      decision = {
        requested: true,
        outcome: 'blocked',
        activated: false,
        code: 'MEMORY_AUTO_ACTIVATION_BLOCKED',
        reason: clarificationRequested ? 'same_priority_conflict' : 'low_trust_conflict',
        reasons: [{
          code: clarificationRequested ? 'same_priority_conflict' : 'low_trust_conflict',
          message: clarificationRequested
            ? 'a conflicting current commitment exists; clarification is required instead of latest-wins'
            : 'a low-trust claim conflicts with a current commitment and stays disputed',
        }],
        predicate: policy?.predicate ?? input.predicate,
        policyVersion: policy?.version,
      };
    }
    const adjudication = createAdjudication(host, {
      scope: input.scope,
      predicate: input.predicate ?? policy?.predicate,
      policy,
      decision: decisionValue,
      reason,
      actor: 'system',
      now: input.now,
      existing: sameScope,
      incoming: incomingSnapshot('disputed'),
      clarificationRequested,
      reviewRequested: true,
    });
    return {
      status: 'disputed',
      reason,
      activation: decision,
      conflict,
      adjudication,
      updateTargets: [],
      decisionCode: clarificationRequested ? 'conflict_clarification_requested' : 'conflict_disputed',
      details: { activation: decision, conflict: conflict.code, adjudication },
    };
  }

  if (incomingAuthoritative && policy !== undefined) {
    const activation: AutoActivationDecision = {
      requested: true,
      outcome: 'activated',
      activated: true,
      reason: `authoritative_observation:${policy.predicate}@${policy.version}`,
      reasons: [],
      predicate: policy.predicate,
      policyVersion: policy.version,
    };
    return {
      status: 'active',
      reason: activation.reason,
      activation,
      updateTargets: [],
      decisionCode: 'authoritative_observation',
      details: { activation, conflict: null },
    };
  }

  const status: MemoryStatus = decision.activated ? 'active' : 'candidate';
  const reason = decision.activated
    ? decision.reason
    : decision.requested
      ? `auto_activation_blocked:${decision.reasons.map((entry) => entry.code).join(',')}`
      : (input.userReason ?? input.defaultReason);
  const decisionCode = decision.requested
    ? (decision.activated ? 'auto_activated' : 'auto_activation_blocked')
    : undefined;
  return {
    status,
    reason,
    activation: decision,
    updateTargets: [],
    ...(decisionCode === undefined ? {} : { decisionCode }),
    details: { activation: decision, conflict: null },
  };
}
