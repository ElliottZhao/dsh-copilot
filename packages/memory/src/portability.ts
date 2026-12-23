/** Content-only export/import of the authoritative ledger, with secret exclusion and validation. */
import { exportEntityRows } from './entities-service.ts';
import { exportWorldExperimentRows } from './world-experiment-service.ts';
import { conflictCaseRowToRecord } from './promotion-policy-service.ts';
import {
  MEMORY_EXPORT_FORMAT,
  MEMORY_EXPORT_FORMAT_VERSION,
  MEMORY_KINDS,
  MEMORY_SENSITIVITIES,
  MEMORY_SCOPE_TYPES,
  MEMORY_STATUSES,
  MEMORY_SKILL_STATUSES,
  type MemoryDerivation,
  type ContextMemoryRecord,
  type MemoryRecordContext,
  type MemoryRecordApplicability,
  type MemoryRecordEvidenceRef,
  type MemoryExportCommitment,
  type MemoryExportEvidence,
  type MemoryExportEvidenceLink,
  type MemoryExportPayload,
  type MemoryExportRelation,
  type MemoryExportRevision,
  type MemoryExportTaskExperience,
  type MemorySkillRecord,
  type MemorySkillStatus,
  type TaskExperienceEvidenceRef,
  type TaskExperienceLineage,
  type TaskExperienceOutcome,
  type TaskExperienceStatus,
  type MemoryImportError,
  type MemoryKind,
  type MemoryScope,
  type MemorySensitivity,
  type MemoryStatus,
} from './contracts.ts';
import { RELATION_PATTERN } from './graph-index.ts';
import type { EvidenceRow, MemoryLedger, RevisionRow } from './ledger.ts';
import { containsSecretLikeText } from './secrets.ts';
import { containsUnredactedPrivacyValue } from './record-privacy.ts';
import { MEMORY_EXPORT_V2_DERIVED_EXCLUSIONS, MEMORY_EXPORT_V2_WHITELIST } from './correct-forget-contracts.ts';
import { memorySkillRecord } from './skill-review.ts';
import { getTaskExperienceProvenance, inferTaskExperienceSource, listSkillVersionRows, skillVersionRowToRecord } from './procedural-skills-store.ts';
import type { MemorySkillVersion } from './procedural-skills-contracts.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import { listRecordVersionRows, recordRowToContextRecord } from './memory-record-store.ts';
import { MEMORY_RECORD_TYPE_TO_KIND, MEMORY_AUTHORITY_CLASSES, MEMORY_EPISTEMIC_STATUSES, MEMORY_EVIDENCE_TIERS, MEMORY_GOVERNANCE_STATES, MEMORY_VALIDITY_STATES, MEMORY_RECORD_KINDS, MEMORY_RECORD_RETENTION_POLICIES, MEMORY_RECORD_TYPES } from './record-contracts.ts';

const MEMORY_SKILL_AUDIT_ACTIONS: readonly string[] = [
  'drafted', 'confirmed', 'updated', 'model_invocation_approved', 'model_invocation_revoked',
  'rejected', 'retracted', 'migrated_legacy_candidate',
  'auto_drafted', 'auto_published', 'auto_revoked', 'suspended', 'merged', 'rolled_back', 'trust_tier_changed',
];
const MEMORY_SKILL_SOURCE_KINDS: readonly string[] = ['task_experience', 'owner_authored', 'legacy_migration'];

const PRIVACY_IDENTIFIER_KEY = /(?:^id$|Id$|_id$|_hash$|Hash$|_key$|Key$|sha256$|fingerprint$|_version$|Version$)/u;

/** Deep copy without system identifiers/hashes so a hex hash is never mistaken for phone-shaped PII. */
function privacyContentReplica(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(privacyContentReplica);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (PRIVACY_IDENTIFIER_KEY.test(key)) continue;
      out[key] = privacyContentReplica(entry);
    }
    return out;
  }
  return value;
}

/** Export/import must never carry raw secret/PII: strings are scanned directly and structured records recursively. */
function containsExportPrivacy(value: unknown): boolean {
  if (typeof value === 'string') return containsSecretLikeText(value) || containsUnredactedPrivacyValue(value);
  const replica = privacyContentReplica(value);
  return containsSecretLikeText(JSON.stringify(replica)) || containsUnredactedPrivacyValue(replica);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseJsonObject(value: string | null | undefined): Record<string, unknown> | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isScope(value: unknown): value is MemoryScope {
  return isPlainObject(value)
    && typeof value.type === 'string' && (MEMORY_SCOPE_TYPES as readonly string[]).includes(value.type)
    && typeof value.id === 'string' && value.id.length > 0;
}

function isoDate(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || Number.isNaN(Date.parse(value))) return undefined;
  if (value.length > 64) return undefined;
  return value;
}

function safeString(value: unknown, max = 4_000): string | undefined {
  return typeof value === 'string' && value.length <= max ? value : undefined;
}

function parseJsonStringArray(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}

function parseJsonEvidenceRefs(value: string): TaskExperienceEvidenceRef[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    const refs: TaskExperienceEvidenceRef[] = [];
    for (const entry of parsed) {
      if (!isPlainObject(entry)) continue;
      if (typeof entry.sessionId !== 'string' || typeof entry.seq !== 'number' || typeof entry.eventType !== 'string'
        || typeof entry.sourceKind !== 'string' || typeof entry.sourceRef !== 'string' || typeof entry.time !== 'number') continue;
      refs.push({
        sessionId: entry.sessionId, seq: entry.seq, eventType: entry.eventType, sourceKind: entry.sourceKind,
        sourceRef: entry.sourceRef, excerpt: typeof entry.excerpt === 'string' ? entry.excerpt : '', time: entry.time,
        ...(typeof entry.messageId === 'string' ? { messageId: entry.messageId } : {}),
      });
    }
    return refs;
  } catch {
    return [];
  }
}

function parseJsonLineage(value: string, fallback: TaskExperienceLineage): TaskExperienceLineage {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!isPlainObject(parsed)) return fallback;
    return {
      taskId: typeof parsed.taskId === 'string' ? parsed.taskId : fallback.taskId,
      rootSessionId: typeof parsed.rootSessionId === 'string' ? parsed.rootSessionId : fallback.rootSessionId,
      rootTurn: typeof parsed.rootTurn === 'number' ? parsed.rootTurn : fallback.rootTurn,
      parentSessionId: typeof parsed.parentSessionId === 'string' ? parsed.parentSessionId : fallback.parentSessionId,
      childSessionId: typeof parsed.childSessionId === 'string' ? parsed.childSessionId : fallback.childSessionId,
      runId: typeof parsed.runId === 'string' ? parsed.runId : fallback.runId,
      provider: typeof parsed.provider === 'string' ? parsed.provider : fallback.provider,
      depth: typeof parsed.depth === 'number' ? parsed.depth : fallback.depth,
      ancestorRunIds: Array.isArray(parsed.ancestorRunIds)
        ? parsed.ancestorRunIds.filter((entry): entry is string => typeof entry === 'string') : [],
      activationIndex: typeof parsed.activationIndex === 'number' ? parsed.activationIndex : 1,
    };
  } catch {
    return fallback;
  }
}

/** Build a self-consistent export of commitments, evidence, revisions and relations minus secrets. */
export function buildExportPayload(ledger: MemoryLedger, exportedAt: string): MemoryExportPayload {
  const db = getLedgerDatabase(ledger);
  const commitmentRows = ledger.listCommitments();
  const evidenceRows = db.prepare('SELECT * FROM evidence ORDER BY id ASC').all() as unknown as EvidenceRow[];
  const linkRows = db.prepare(
    'SELECT commitment_id, evidence_id, relation, linked_at FROM commitment_evidence ORDER BY commitment_id ASC, evidence_id ASC',
  ).all() as unknown as { commitment_id: string; evidence_id: string; relation: string; linked_at: string }[];
  const revisionRows = db.prepare('SELECT * FROM commitment_revisions ORDER BY commitment_id ASC, revision ASC').all() as unknown as RevisionRow[];
  const relationRows = db.prepare(
    'SELECT id, from_id, relation, to_id, weight, created_at FROM memory_relations ORDER BY created_at ASC, id ASC',
  ).all() as unknown as { id: string; from_id: string; relation: string; to_id: string; weight: number; created_at: string }[];

  const linksByCommitment = new Map<string, { evidenceId: string; relation: string; linkedAt: string }[]>();
  for (const link of linkRows) {
    const list = linksByCommitment.get(link.commitment_id) ?? [];
    list.push({ evidenceId: link.evidence_id, relation: link.relation, linkedAt: link.linked_at });
    linksByCommitment.set(link.commitment_id, list);
  }
  const revisionsByCommitment = new Map<string, RevisionRow[]>();
  for (const revision of revisionRows) {
    const list = revisionsByCommitment.get(revision.commitment_id) ?? [];
    list.push(revision);
    revisionsByCommitment.set(revision.commitment_id, list);
  }

  let excludedSecretSensitivity = 0;
  let excludedSecretLikeContent = 0;

  // Secret sensitivity and credential-like text are never exported (defense in depth for legacy rows).
  const secretEvidenceIds = new Set<string>();
  for (const evidence of evidenceRows) {
    if (evidence.sensitivity === 'secret') { secretEvidenceIds.add(evidence.id); excludedSecretSensitivity += 1; continue; }
    if (containsExportPrivacy(evidence.excerpt) || containsExportPrivacy(evidence.source_ref)) {
      secretEvidenceIds.add(evidence.id);
      excludedSecretLikeContent += 1;
    }
  }

  const excludedCommitmentIds = new Set<string>();
  for (const row of commitmentRows) {
    let excluded = false;
    if (row.sensitivity === 'secret' || (row.evidence_id !== null && secretEvidenceIds.has(row.evidence_id))) {
      excluded = true;
      excludedSecretSensitivity += 1;
    } else if ((linksByCommitment.get(row.id) ?? []).some((link) => secretEvidenceIds.has(link.evidenceId))) {
      excluded = true;
      excludedSecretSensitivity += 1;
    } else if (containsExportPrivacy(row.content) || containsExportPrivacy(row.excerpt) || containsExportPrivacy(row.reason ?? '')) {
      excluded = true;
      excludedSecretLikeContent += 1;
    } else {
      const revisions = revisionsByCommitment.get(row.id) ?? [];
      for (const revision of revisions) {
        if (containsExportPrivacy(revision.reason)
          || containsExportPrivacy(revision.snapshot_json ?? '')
          || containsExportPrivacy(revision.details_json ?? '')) {
          excluded = true;
          excludedSecretLikeContent += 1;
          break;
        }
      }
    }
    if (excluded) excludedCommitmentIds.add(row.id);
  }

  const includedCommitmentIds = new Set(commitmentRows.filter((row) => !excludedCommitmentIds.has(row.id)).map((row) => row.id));
  const includedEvidenceIds = new Set(evidenceRows.filter((row) => !secretEvidenceIds.has(row.id)).map((row) => row.id));

  const evidence: MemoryExportEvidence[] = [];
  for (const row of evidenceRows) {
    if (secretEvidenceIds.has(row.id)) continue;
    evidence.push({
      id: row.id,
      scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
      sourceKind: row.source_kind,
      sourceSessionId: row.source_session_id ?? undefined,
      sourceEventSeq: row.source_event_seq ?? undefined,
      sourceMessageId: row.source_message_id ?? undefined,
      sourceRef: row.source_ref,
      excerpt: row.excerpt,
      contentHash: row.content_hash,
      occurredAt: row.occurred_at ?? undefined,
      recordedAt: row.recorded_at,
      sourceTrust: row.source_trust,
      sensitivity: row.sensitivity as MemorySensitivity,
      retentionStatus: row.retention_status,
      createdAt: row.created_at,
    });
  }

  const commitments: MemoryExportCommitment[] = [];
  for (const row of commitmentRows) {
    if (!includedCommitmentIds.has(row.id)) continue;
    const links: MemoryExportEvidenceLink[] = (linksByCommitment.get(row.id) ?? [])
      .filter((link) => includedEvidenceIds.has(link.evidenceId))
      .map((link) => ({ evidenceId: link.evidenceId, relation: link.relation, linkedAt: link.linkedAt }));
    const rawDerivation = parseJsonObject(row.derivation_json);
    const derivation: MemoryDerivation | undefined = rawDerivation === undefined ? undefined : {
      origin: typeof rawDerivation.origin === 'string' ? rawDerivation.origin : 'unknown',
      generatorVersion: typeof rawDerivation.generatorVersion === 'string' ? rawDerivation.generatorVersion : row.generator_version,
      premiseIds: Array.isArray(rawDerivation.premiseIds)
        ? rawDerivation.premiseIds.filter((value): value is string => typeof value === 'string' && includedCommitmentIds.has(value))
        : [],
      inference: rawDerivation.inference === true,
    };
    commitments.push({
      id: row.id,
      kind: row.kind as MemoryKind,
      status: row.status as MemoryStatus,
      scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
      content: row.content,
      excerpt: row.excerpt,
      contentHash: row.content_hash,
      evidenceId: row.evidence_id !== null && includedEvidenceIds.has(row.evidence_id) ? row.evidence_id : undefined,
      sourceTrust: row.source_trust,
      policyVersion: row.policy_version,
      generatorVersion: row.generator_version,
      confidence: row.confidence ?? undefined,
      entrenchment: row.entrenchment ?? undefined,
      salience: row.salience ?? undefined,
      userConfirmed: row.user_confirmed === 1,
      validFrom: row.valid_from ?? undefined,
      validTo: row.valid_to ?? undefined,
      assertedAt: row.asserted_at,
      recordedAt: row.recorded_at,
      updatedAt: row.updated_at,
      supersedesId: row.supersedes_id !== null && includedCommitmentIds.has(row.supersedes_id) ? row.supersedes_id : undefined,
      supersededById: row.superseded_by_id !== null && includedCommitmentIds.has(row.superseded_by_id) ? row.superseded_by_id : undefined,
      reason: row.reason ?? undefined,
      predicate: row.predicate ?? undefined,
      policyId: row.policy_id ?? undefined,
      sensitivity: row.sensitivity as MemorySensitivity,
      retentionStatus: row.retention_status,
      retentionPolicy: row.retention_policy ?? undefined,
      derivation,
      evidenceLinks: links,
    });
  }

  const revisions: MemoryExportRevision[] = [];
  for (const row of revisionRows) {
    if (!includedCommitmentIds.has(row.commitment_id)) continue;
    revisions.push({
      commitmentId: row.commitment_id,
      revision: row.revision,
      fromStatus: row.from_status === null ? null : row.from_status as MemoryStatus,
      toStatus: row.to_status as MemoryStatus,
      reason: row.reason,
      actor: row.actor,
      policyVersion: row.policy_version,
      generatorVersion: row.generator_version,
      at: row.at,
      policyId: row.policy_id ?? undefined,
      decisionCode: row.decision_code ?? undefined,
      snapshot: parseJsonObject(row.snapshot_json),
      details: parseJsonObject(row.details_json),
    });
  }

  const relations: MemoryExportRelation[] = [];
  for (const row of relationRows) {
    const fromOk = row.from_id.startsWith('entity:') || includedCommitmentIds.has(row.from_id)
      || (row.from_id.startsWith('evidence:') && includedEvidenceIds.has(row.from_id.slice('evidence:'.length)));
    const toOk = row.to_id.startsWith('entity:') || includedCommitmentIds.has(row.to_id)
      || (row.to_id.startsWith('evidence:') && includedEvidenceIds.has(row.to_id.slice('evidence:'.length)));
    if (!fromOk || !toOk) continue;
    relations.push({
      id: row.id, fromId: row.from_id, relation: row.relation, toId: row.to_id,
      weight: Number(row.weight), createdAt: row.created_at,
    });
  }

  const taskExperiences: MemoryExportTaskExperience[] = [];
  for (const row of ledger.listTaskExperiences()) {
    const provenance = getTaskExperienceProvenance(ledger, row.id);
    const sourceKind = provenance?.sourceKind ?? inferTaskExperienceSource(row.provider);
    const trusted = provenance?.trusted ?? (sourceKind === 'main_agent' || sourceKind === 'local_subagent');
    const outcomeClass = provenance?.outcomeClass ?? (row.outcome === 'success' ? 'completed_unverified' : 'failed');
    const lineageFallback: TaskExperienceLineage = {
      taskId: row.task_id, rootSessionId: row.root_session_id, rootTurn: row.root_turn,
      parentSessionId: row.parent_session_id, childSessionId: row.child_session_id, runId: row.run_id,
      provider: row.provider, depth: row.depth, ancestorRunIds: [], activationIndex: 1,
    };
    const taskExperience: MemoryExportTaskExperience = {
      id: row.id,
      status: (['candidate', 'promoted', 'rejected'].includes(row.status) ? row.status : 'candidate') as TaskExperienceStatus,
      taskId: row.task_id,
      projectId: row.project_id ?? undefined,
      childSessionId: row.child_session_id,
      runId: row.run_id,
      provider: row.provider,
      trusted,
      sourceKind,
      outcomeClass,
      verificationRunIds: provenance?.verificationRunIds ?? [],
      parentSessionId: row.parent_session_id,
      rootSessionId: row.root_session_id,
      rootTurn: row.root_turn,
      depth: row.depth,
      stopReason: row.stop_reason,
      outcome: (row.outcome === 'negative_candidate' ? 'negative_candidate' : 'success') as TaskExperienceOutcome,
      resultSummary: row.result_summary,
      validatedFindings: parseJsonStringArray(row.validated_findings_json),
      failureModes: parseJsonStringArray(row.failure_modes_json),
      lessons: parseJsonStringArray(row.lessons_json),
      evidenceRefs: parseJsonEvidenceRefs(row.evidence_refs_json),
      lineage: parseJsonLineage(row.lineage_json, lineageFallback),
      promotionMethod: row.promotion_method ?? undefined,
      promotedCommitmentId: row.promoted_commitment_id ?? undefined,
      promotedAt: row.promoted_at ?? undefined,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      recordedAt: row.recorded_at,
      updatedAt: row.updated_at,
    };
    if (containsExportPrivacy(taskExperience)) {
      excludedSecretLikeContent += 1;
      continue;
    }
    taskExperiences.push(taskExperience);
  }

  const memorySkills: MemorySkillRecord[] = [];
  for (const row of ledger.listSkills()) {
    const record = memorySkillRecord(ledger, row);
    const versionHistory: MemorySkillVersion[] = [];
    for (const versionRow of listSkillVersionRows(ledger, row.id, 500)) {
      const version = skillVersionRowToRecord(versionRow);
      if (!containsExportPrivacy(version)) versionHistory.push(version);
    }
    const portable: MemorySkillRecord = { ...record, filePath: undefined, ...(versionHistory.length > 0 ? { versionHistory } : {}) };
    if (containsExportPrivacy(portable)) {
      excludedSecretLikeContent += 1;
      continue;
    }
    memorySkills.push(portable);
  }

  const memoryRecords: ContextMemoryRecord[] = [];
  for (const row of listRecordVersionRows(db)) {
    if (row.sensitivity === 'secret') {
      excludedSecretSensitivity += 1;
      continue;
    }
    const record = recordRowToContextRecord(row, exportedAt);
    if (containsExportPrivacy(record)) {
      excludedSecretLikeContent += 1;
      continue;
    }
    memoryRecords.push(record);
  }

  const entityArtifacts = exportEntityRows(ledger);
  const entities = entityArtifacts.entities.filter((entry) => !containsExportPrivacy(entry));
  const entityAliases = entityArtifacts.aliases.filter((entry) => !containsExportPrivacy(entry));
  const memoryEntities = entityArtifacts.memoryEntities.filter((entry) => !containsExportPrivacy(entry));
  const conflictCases = (db.prepare('SELECT * FROM conflict_cases ORDER BY created_at ASC, id ASC').all() as unknown as import('./promotion-policy-service.ts').ConflictCaseRow[])
    .map(conflictCaseRowToRecord)
    .filter((entry) => !containsExportPrivacy(entry));
  const worldExperiments = exportWorldExperimentRows(ledger).filter((entry) => !containsExportPrivacy(entry));

  const memorySpaces = (db.prepare('SELECT * FROM memory_spaces ORDER BY created_at ASC, id ASC').all() as unknown as { id: string; space_type: string; owner_id: string; name: string; created_at: string; updated_at: string }[])
    .map((row) => ({ id: row.id, type: row.space_type as import('./team-acl-contracts.ts').MemorySpaceType, ownerId: row.owner_id, name: row.name, createdAt: row.created_at, updatedAt: row.updated_at }))
    .filter((entry) => !containsExportPrivacy(entry));
  const exportedSpaceIds = new Set(memorySpaces.map((entry) => entry.id));
  const spaceMembers = (db.prepare('SELECT * FROM memory_space_members ORDER BY created_at ASC, id ASC').all() as unknown as { space_id: string; principal_type: string; principal_id: string; role: string; created_at: string; revoked_at: string | null }[])
    .filter((row) => exportedSpaceIds.has(row.space_id))
    .map((row) => ({ spaceId: row.space_id, principalType: row.principal_type as import('./team-acl-contracts.ts').MemorySpaceMemberPrincipalType, principalId: row.principal_id, role: row.role as import('./team-acl-contracts.ts').MemorySpaceMemberRole, createdAt: row.created_at, revokedAt: row.revoked_at }))
    .filter((entry) => !containsExportPrivacy(entry));
  const memorySpaceAudit = (db.prepare('SELECT * FROM memory_space_audit ORDER BY created_at ASC, id ASC').all() as unknown as { id: string; space_id: string; actor: string; action: string; target_principal_type: string | null; target_principal_id: string | null; detail_json: string; created_at: string }[])
    .filter((row) => exportedSpaceIds.has(row.space_id))
    .map((row) => { let detail: Record<string, unknown> = {}; try { const parsed: unknown = JSON.parse(row.detail_json); if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) detail = parsed as Record<string, unknown>; } catch { /* keep empty */ } return { id: row.id, spaceId: row.space_id, actor: row.actor, action: row.action, ...(row.target_principal_type === null ? {} : { targetPrincipalType: row.target_principal_type }), ...(row.target_principal_id === null ? {} : { targetPrincipalId: row.target_principal_id }), detail, createdAt: row.created_at }; })
    .filter((entry) => !containsExportPrivacy(entry));
  const mediaRefs = (db.prepare('SELECT * FROM media_refs ORDER BY created_at ASC, id ASC').all() as unknown as { media_id: string; evidence_id: string | null; envelope_id: string | null; kind: string; locator: string; content_hash: string; mime: string; language: string; time_range_json: string | null; transcript_ref: string | null; scope_type: string; scope_id: string }[])
    .map((row) => { let timeRange: import('./media-ref-contracts.ts').MediaTimeRange | null = null; try { const parsed: unknown = row.time_range_json === null ? null : JSON.parse(row.time_range_json); if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) timeRange = parsed as import('./media-ref-contracts.ts').MediaTimeRange; } catch { timeRange = null; } return { mediaId: row.media_id, kind: row.kind as import('./media-ref-contracts.ts').MediaKind, locator: row.locator, contentHash: row.content_hash, mime: row.mime, language: row.language, timeRange, ...(row.transcript_ref === null ? {} : { transcriptRef: row.transcript_ref }), ...(row.evidence_id === null ? {} : { evidenceId: row.evidence_id }), ...(row.envelope_id === null ? {} : { envelopeId: row.envelope_id }), scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id } }; })
    .filter((entry) => !containsExportPrivacy(entry));
  const memoryWebhooks = (db.prepare('SELECT * FROM memory_webhooks ORDER BY created_at ASC, id ASC').all() as unknown as { id: string; url: string; events_json: string; active: number; created_at: string; updated_at: string }[])
    .map((row) => ({ id: row.id, url: row.url, events: parseJsonStringArray(row.events_json), active: row.active === 1, createdAt: row.created_at, updatedAt: row.updated_at }))
    .filter((entry) => !containsExportPrivacy(entry));

  return {
    format: MEMORY_EXPORT_FORMAT,
    formatVersion: MEMORY_EXPORT_FORMAT_VERSION,
    schemaVersion: ledger.schemaVersion,
    exportedAt,
    includesSecrets: false,
    commitments,
    evidence,
    revisions,
    relations,
    taskExperiences,
    memorySkills,
    memoryRecords,
    entities,
    entityAliases,
    memoryEntities,
    conflictCases,
    worldExperiments,
    memorySpaces,
    spaceMembers,
    memorySpaceAudit,
    mediaRefs,
    memoryWebhooks,
    summary: {
      commitments: commitments.length,
      evidence: evidence.length,
      revisions: revisions.length,
      relations: relations.length,
      taskExperiences: taskExperiences.length,
      memorySkills: memorySkills.length,
      memoryRecords: memoryRecords.length,
      ...(entities.length > 0 ? { entities: entities.length } : {}),
      ...(conflictCases.length > 0 ? { conflictCases: conflictCases.length } : {}),
      ...(worldExperiments.length > 0 ? { worldExperiments: worldExperiments.length } : {}),
      ...(memorySpaces.length > 0 ? { memorySpaces: memorySpaces.length } : {}),
      ...(spaceMembers.length > 0 ? { spaceMembers: spaceMembers.length } : {}),
      ...(memorySpaceAudit.length > 0 ? { memorySpaceAudit: memorySpaceAudit.length } : {}),
      ...(mediaRefs.length > 0 ? { mediaRefs: mediaRefs.length } : {}),
      ...(memoryWebhooks.length > 0 ? { memoryWebhooks: memoryWebhooks.length } : {}),
      excludedSecretSensitivity,
      excludedSecretLikeContent,
    },
  };
}

export interface ImportExistingIds {
  readonly commitmentIds: ReadonlySet<string>;
  readonly evidenceIds: ReadonlySet<string>;
  readonly relationIds: ReadonlySet<string>;
  readonly taskExperienceIds: ReadonlySet<string>;
  readonly skillIds: ReadonlySet<string>;
  readonly skillNames: ReadonlySet<string>;
  readonly recordLogicalIds?: ReadonlySet<string>;
  readonly recordVersionIds?: ReadonlySet<string>;
  readonly entityIds?: ReadonlySet<string>;
  readonly entityAliasIds?: ReadonlySet<string>;
  readonly memoryEntityIds?: ReadonlySet<string>;
  readonly conflictCaseIds?: ReadonlySet<string>;
  readonly worldExperimentIds?: ReadonlySet<string>;
}

export interface ValidatedImport {
  readonly payload: MemoryExportPayload;
  readonly sourceSchemaVersion: number;
}

export type ImportValidation =
  | { readonly ok: true; readonly data: ValidatedImport }
  | { readonly ok: false; readonly code: string; readonly errors: readonly MemoryImportError[] };

/** Validate an untrusted import payload. Returns stable codes and paths without echoing content. */
export function validateImportPayload(input: unknown, existing: ImportExistingIds, currentSchemaVersion: number): ImportValidation {
  const errors: MemoryImportError[] = [];
  const fail = (path: string, code: string, message: string): void => {
    if (errors.length < 50) errors.push({ path, code, message });
  };
  if (!isPlainObject(input)) {
    return { ok: false, code: 'MEMORY_IMPORT_INVALID', errors: [{ path: '$', code: 'not-an-object', message: 'import payload must be an object' }] };
  }
  const allowedTopLevel = new Set<string>(MEMORY_EXPORT_V2_WHITELIST);
  const derivedKeys = new Set<string>(MEMORY_EXPORT_V2_DERIVED_EXCLUSIONS);
  for (const key of Object.keys(input)) {
    if (derivedKeys.has(key)) { fail('$.' + key, 'derived-not-importable', 'derived views/states are rebuildable and are never imported'); continue; }
    if (!allowedTopLevel.has(key)) fail('$.' + key, 'unknown-field', 'field is not part of the export v2 whitelist');
  }
  if (input.format !== MEMORY_EXPORT_FORMAT) fail('$.format', 'bad-format', 'unsupported memory export format');
  if (input.formatVersion !== 1 && input.formatVersion !== MEMORY_EXPORT_FORMAT_VERSION) fail('$.formatVersion', 'bad-format-version', 'unsupported memory export format version');
  const schemaVersion = input.schemaVersion;
  if (typeof schemaVersion !== 'number' || !Number.isInteger(schemaVersion) || schemaVersion < 1) {
    fail('$.schemaVersion', 'bad-schema-version', 'schemaVersion must be a positive integer');
  } else if (schemaVersion > currentSchemaVersion) {
    fail('$.schemaVersion', 'unsupported-schema-version', 'export schemaVersion is newer than this ledger supports');
  }
  if (input.includesSecrets !== false) fail('$.includesSecrets', 'secrets-not-allowed', 'imports must not claim or carry secrets');
  const exportedAt = isoDate(input.exportedAt);
  if (exportedAt === undefined) fail('$.exportedAt', 'bad-timestamp', 'exportedAt must be an ISO timestamp');
  if (!Array.isArray(input.commitments)) fail('$.commitments', 'bad-array', 'commitments must be an array');
  if (!Array.isArray(input.evidence)) fail('$.evidence', 'bad-array', 'evidence must be an array');
  if (!Array.isArray(input.revisions)) fail('$.revisions', 'bad-array', 'revisions must be an array');
  if (!Array.isArray(input.relations)) fail('$.relations', 'bad-array', 'relations must be an array');
  const rawTaskExperiences = input.taskExperiences === undefined ? [] : input.taskExperiences;
  const rawMemorySkills = input.memorySkills === undefined ? [] : input.memorySkills;
  const rawMemoryRecords = input.memoryRecords === undefined ? [] : input.memoryRecords;
  const rawEntities = input.entities === undefined ? [] : input.entities;
  const rawEntityAliases = input.entityAliases === undefined ? [] : input.entityAliases;
  const rawMemoryEntities = input.memoryEntities === undefined ? [] : input.memoryEntities;
  const rawConflictCases = input.conflictCases === undefined ? [] : input.conflictCases;
  const rawWorldExperiments = input.worldExperiments === undefined ? [] : input.worldExperiments;
  const rawMemorySpaces = input.memorySpaces === undefined ? [] : input.memorySpaces;
  const rawSpaceMembers = input.spaceMembers === undefined ? [] : input.spaceMembers;
  const rawMemorySpaceAudit = input.memorySpaceAudit === undefined ? [] : input.memorySpaceAudit;
  const rawMediaRefs = input.mediaRefs === undefined ? [] : input.mediaRefs;
  const rawMemoryWebhooks = input.memoryWebhooks === undefined ? [] : input.memoryWebhooks;
  if (!Array.isArray(rawTaskExperiences)) fail('$.taskExperiences', 'bad-array', 'taskExperiences must be an array');
  if (!Array.isArray(rawMemorySkills)) fail('$.memorySkills', 'bad-array', 'memorySkills must be an array');
  if (!Array.isArray(rawMemoryRecords)) fail('$.memoryRecords', 'bad-array', 'memoryRecords must be an array');
  if (!Array.isArray(rawEntities)) fail('$.entities', 'bad-array', 'entities must be an array');
  if (!Array.isArray(rawEntityAliases)) fail('$.entityAliases', 'bad-array', 'entityAliases must be an array');
  if (!Array.isArray(rawMemoryEntities)) fail('$.memoryEntities', 'bad-array', 'memoryEntities must be an array');
  if (!Array.isArray(rawConflictCases)) fail('$.conflictCases', 'bad-array', 'conflictCases must be an array');
  if (!Array.isArray(rawWorldExperiments)) fail('$.worldExperiments', 'bad-array', 'worldExperiments must be an array');
  for (const [key, value] of [['memorySpaces', rawMemorySpaces], ['spaceMembers', rawSpaceMembers], ['memorySpaceAudit', rawMemorySpaceAudit], ['mediaRefs', rawMediaRefs], ['memoryWebhooks', rawMemoryWebhooks]] as const) {
    if (!Array.isArray(value)) fail('$.' + key, 'bad-array', key + ' must be an array');
  }
  if (typeof schemaVersion === 'number' && Number.isInteger(schemaVersion) && schemaVersion > currentSchemaVersion) {
    return { ok: false, code: 'MEMORY_IMPORT_VERSION_UNSUPPORTED', errors };
  }
  if (errors.length > 0) return { ok: false, code: 'MEMORY_IMPORT_INVALID', errors };

  const rawCommitments = input.commitments as unknown[];
  const rawEvidence = input.evidence as unknown[];
  const rawRevisions = input.revisions as unknown[];
  const rawRelations = input.relations as unknown[];
  const rawTaskExperiencesList = Array.isArray(input.taskExperiences) ? input.taskExperiences as unknown[] : [];
  const rawMemorySkillsList = Array.isArray(input.memorySkills) ? input.memorySkills as unknown[] : [];
  const rawMemoryRecordsList = Array.isArray(input.memoryRecords) ? input.memoryRecords as unknown[] : [];
  const rawEntitiesList = Array.isArray(input.entities) ? input.entities as unknown[] : [];
  const rawEntityAliasesList = Array.isArray(input.entityAliases) ? input.entityAliases as unknown[] : [];
  const rawMemoryEntitiesList = Array.isArray(input.memoryEntities) ? input.memoryEntities as unknown[] : [];
  const rawConflictCasesList = Array.isArray(input.conflictCases) ? input.conflictCases as unknown[] : [];
  const rawWorldExperimentsList = Array.isArray(input.worldExperiments) ? input.worldExperiments as unknown[] : [];
  const rawMemorySpacesList = Array.isArray(input.memorySpaces) ? input.memorySpaces as unknown[] : [];
  const rawSpaceMembersList = Array.isArray(input.spaceMembers) ? input.spaceMembers as unknown[] : [];
  const rawMemorySpaceAuditList = Array.isArray(input.memorySpaceAudit) ? input.memorySpaceAudit as unknown[] : [];
  const rawMediaRefsList = Array.isArray(input.mediaRefs) ? input.mediaRefs as unknown[] : [];
  const rawMemoryWebhooksList = Array.isArray(input.memoryWebhooks) ? input.memoryWebhooks as unknown[] : [];
  if (rawCommitments.length > 20_000 || rawEvidence.length > 50_000 || rawRevisions.length > 200_000 || rawRelations.length > 50_000
    || rawTaskExperiencesList.length > 20_000 || rawMemorySkillsList.length > 5_000 || rawMemoryRecordsList.length > 20_000
    || rawEntitiesList.length > 50_000 || rawEntityAliasesList.length > 100_000 || rawMemoryEntitiesList.length > 100_000
    || rawConflictCasesList.length > 50_000 || rawWorldExperimentsList.length > 20_000
    || rawMemorySpacesList.length > 10_000 || rawSpaceMembersList.length > 100_000 || rawMemorySpaceAuditList.length > 200_000 || rawMediaRefsList.length > 100_000 || rawMemoryWebhooksList.length > 10_000) {
    return {
      ok: false,
      code: 'MEMORY_IMPORT_INVALID',
      errors: [{ path: '$', code: 'too-large', message: 'import payload exceeds bounded collection sizes' }],
    };
  }

  const commitmentIds = new Set<string>();
  const evidenceIds = new Set<string>();
  const relationIds = new Set<string>();

  // Array.from visits sparse holes as undefined so the element validators reject them.
  Array.from(rawEvidence).forEach((entry, index) => {
    const path = '$.evidence[' + index + ']';
    if (!isPlainObject(entry)) { fail(path, 'not-an-object', 'evidence entry must be an object'); return; }
    if (typeof entry.id !== 'string' || entry.id.length === 0 || entry.id.length > 128) fail(path + '.id', 'bad-id', 'evidence id must be a non-empty bounded string');
    else if (evidenceIds.has(entry.id) || existing.evidenceIds.has(entry.id)) fail(path + '.id', 'duplicate-id', 'evidence id is duplicated or already exists');
    else evidenceIds.add(entry.id);
    if (!isScope(entry.scope)) fail(path + '.scope', 'bad-scope', 'scope is invalid');
    if (typeof entry.sourceKind !== 'string' || entry.sourceKind.length === 0 || entry.sourceKind.length > 128) fail(path + '.sourceKind', 'bad-source-kind', 'sourceKind is invalid');
    if (typeof entry.sourceRef !== 'string' || entry.sourceRef.length === 0 || entry.sourceRef.length > 1_000) fail(path + '.sourceRef', 'bad-source-ref', 'sourceRef is invalid');
    if (typeof entry.excerpt !== 'string' || entry.excerpt.length > 100_000) fail(path + '.excerpt', 'bad-excerpt', 'excerpt must be a bounded string');
    if (typeof entry.contentHash !== 'string' || entry.contentHash.length === 0 || entry.contentHash.length > 256) fail(path + '.contentHash', 'bad-content-hash', 'contentHash is invalid');
    if (isoDate(entry.recordedAt) === undefined) fail(path + '.recordedAt', 'bad-timestamp', 'recordedAt must be an ISO timestamp');
    if (isoDate(entry.createdAt) === undefined) fail(path + '.createdAt', 'bad-timestamp', 'createdAt must be an ISO timestamp');
    if (entry.occurredAt !== undefined && entry.occurredAt !== null && isoDate(entry.occurredAt) === undefined) fail(path + '.occurredAt', 'bad-timestamp', 'occurredAt must be an ISO timestamp');
    if (typeof entry.sourceTrust !== 'string' || entry.sourceTrust.length === 0 || entry.sourceTrust.length > 128) fail(path + '.sourceTrust', 'bad-source-trust', 'sourceTrust is invalid');
    if (typeof entry.sensitivity !== 'string' || !(MEMORY_SENSITIVITIES as readonly string[]).includes(entry.sensitivity)) fail(path + '.sensitivity', 'bad-sensitivity', 'sensitivity is invalid');
    else if (entry.sensitivity === 'secret') fail(path + '.sensitivity', 'secret-content', 'secret sensitivity is never importable');
    if (entry.sourceSessionId !== undefined && entry.sourceSessionId !== null && typeof entry.sourceSessionId !== 'string') fail(path + '.sourceSessionId', 'bad-source-session', 'sourceSessionId must be a string');
    if (entry.sourceEventSeq !== undefined && entry.sourceEventSeq !== null && !Number.isInteger(entry.sourceEventSeq)) fail(path + '.sourceEventSeq', 'bad-source-seq', 'sourceEventSeq must be an integer');
    if (entry.sourceMessageId !== undefined && entry.sourceMessageId !== null && typeof entry.sourceMessageId !== 'string') fail(path + '.sourceMessageId', 'bad-source-message', 'sourceMessageId must be a string');
    if (typeof entry.retentionStatus !== 'string' || entry.retentionStatus.length === 0 || entry.retentionStatus.length > 64) fail(path + '.retentionStatus', 'bad-retention-status', 'retentionStatus is invalid');
    if (containsExportPrivacy(entry)) {
      fail(path, 'secret-content', 'credential-like content is never importable');
    }
  });

  Array.from(rawCommitments).forEach((entry, index) => {
    const path = '$.commitments[' + index + ']';
    if (!isPlainObject(entry)) { fail(path, 'not-an-object', 'commitment entry must be an object'); return; }
    if (typeof entry.id !== 'string' || entry.id.length === 0 || entry.id.length > 128) fail(path + '.id', 'bad-id', 'commitment id must be a non-empty bounded string');
    else if (commitmentIds.has(entry.id) || existing.commitmentIds.has(entry.id)) fail(path + '.id', 'duplicate-id', 'commitment id is duplicated or already exists');
    else commitmentIds.add(entry.id);
    if (typeof entry.kind !== 'string' || !(MEMORY_KINDS as readonly string[]).includes(entry.kind)) fail(path + '.kind', 'bad-kind', 'kind is invalid');
    if (typeof entry.status !== 'string' || !(MEMORY_STATUSES as readonly string[]).includes(entry.status)) fail(path + '.status', 'bad-status', 'status is invalid');
    if (!isScope(entry.scope)) fail(path + '.scope', 'bad-scope', 'scope is invalid');
    if (typeof entry.content !== 'string' || entry.content.trim().length === 0 || entry.content.length > 100_000) fail(path + '.content', 'bad-content', 'content must be a non-empty bounded string');
    if (typeof entry.excerpt !== 'string' || entry.excerpt.length > 100_000) fail(path + '.excerpt', 'bad-excerpt', 'excerpt must be a bounded string');
    if (typeof entry.contentHash !== 'string' || entry.contentHash.length === 0 || entry.contentHash.length > 256) fail(path + '.contentHash', 'bad-content-hash', 'contentHash is invalid');
    if (typeof entry.sourceTrust !== 'string' || entry.sourceTrust.length === 0 || entry.sourceTrust.length > 128) fail(path + '.sourceTrust', 'bad-source-trust', 'sourceTrust is invalid');
    if (typeof entry.policyVersion !== 'string' || entry.policyVersion.length === 0 || entry.policyVersion.length > 128) fail(path + '.policyVersion', 'bad-policy-version', 'policyVersion is invalid');
    if (typeof entry.generatorVersion !== 'string' || entry.generatorVersion.length === 0 || entry.generatorVersion.length > 128) fail(path + '.generatorVersion', 'bad-generator-version', 'generatorVersion is invalid');
    for (const optionalNumber of ['confidence', 'entrenchment', 'salience']) {
      const value = entry[optionalNumber];
      if (value !== undefined && value !== null && (typeof value !== 'number' || !Number.isFinite(value))) fail(path + '.' + optionalNumber, 'bad-number', optionalNumber + ' must be a finite number');
    }
    if (typeof entry.userConfirmed !== 'boolean') fail(path + '.userConfirmed', 'bad-boolean', 'userConfirmed must be a boolean');
    for (const field of ['assertedAt', 'recordedAt', 'updatedAt']) {
      if (isoDate(entry[field]) === undefined) fail(path + '.' + field, 'bad-timestamp', field + ' must be an ISO timestamp');
    }
    for (const field of ['validFrom', 'validTo']) {
      if (entry[field] !== undefined && entry[field] !== null && isoDate(entry[field]) === undefined) fail(path + '.' + field, 'bad-timestamp', field + ' must be an ISO timestamp');
    }
    if (typeof entry.sensitivity !== 'string' || !(MEMORY_SENSITIVITIES as readonly string[]).includes(entry.sensitivity)) fail(path + '.sensitivity', 'bad-sensitivity', 'sensitivity is invalid');
    else if (entry.sensitivity === 'secret') fail(path + '.sensitivity', 'secret-content', 'secret sensitivity is never importable');
    if (typeof entry.retentionStatus !== 'string' || entry.retentionStatus.length === 0 || entry.retentionStatus.length > 64) fail(path + '.retentionStatus', 'bad-retention-status', 'retentionStatus is invalid');
    for (const field of ['reason', 'predicate', 'policyId', 'retentionPolicy', 'supersedesId', 'supersededById', 'evidenceId']) {
      const value = entry[field];
      if (value !== undefined && value !== null && (typeof value !== 'string' || value.length > 4_000)) fail(path + '.' + field, 'bad-field', field + ' must be a bounded string');
    }
    if (entry.derivation !== undefined && entry.derivation !== null) {
      if (!isPlainObject(entry.derivation)) fail(path + '.derivation', 'bad-derivation', 'derivation must be an object');
      else {
        if (typeof entry.derivation.origin !== 'string' || typeof entry.derivation.generatorVersion !== 'string') fail(path + '.derivation', 'bad-derivation', 'derivation origin/generatorVersion must be strings');
        // Array.from visits sparse holes as undefined; Array.prototype.some skips them.
        if (!Array.isArray(entry.derivation.premiseIds) || Array.from(entry.derivation.premiseIds).some((value) => typeof value !== 'string')) fail(path + '.derivation.premiseIds', 'bad-derivation', 'derivation premiseIds must be strings');
        if (typeof entry.derivation.inference !== 'boolean') fail(path + '.derivation.inference', 'bad-derivation', 'derivation inference must be a boolean');
      }
    }
    if (!Array.isArray(entry.evidenceLinks)) fail(path + '.evidenceLinks', 'bad-evidence-links', 'evidenceLinks must be an array');
    else {
      Array.from(entry.evidenceLinks).forEach((link, linkIndex) => {
        const linkPath = path + '.evidenceLinks[' + linkIndex + ']';
        if (!isPlainObject(link) || typeof link.evidenceId !== 'string' || link.evidenceId.length === 0
          || typeof link.relation !== 'string' || link.relation.length === 0 || link.relation.length > 128
          || isoDate(link.linkedAt) === undefined) {
          fail(linkPath, 'bad-evidence-link', 'evidence link requires evidenceId, relation and linkedAt');
        }
      });
    }
    if (containsExportPrivacy(entry)) fail(path, 'secret-content', 'credential-like content is never importable');
  });

  // Reference validation happens after ids are collected.
  Array.from(rawCommitments).forEach((entry, index) => {
    if (!isPlainObject(entry)) return;
    const path = '$.commitments[' + index + ']';
    const existsEvidence = (id: string): boolean => evidenceIds.has(id) || existing.evidenceIds.has(id);
    if (typeof entry.evidenceId === 'string' && entry.evidenceId.length > 0 && !existsEvidence(entry.evidenceId)) {
      fail(path + '.evidenceId', 'dangling-evidence-reference', 'evidenceId does not resolve to exported or existing evidence');
    }
    if (Array.isArray(entry.evidenceLinks)) {
      for (const [linkIndex, link] of entry.evidenceLinks.entries()) {
        if (isPlainObject(link) && typeof link.evidenceId === 'string' && !existsEvidence(link.evidenceId)) {
          fail(path + '.evidenceLinks[' + linkIndex + '].evidenceId', 'dangling-evidence-reference', 'evidence link does not resolve to exported or existing evidence');
        }
      }
    }
    const existsCommitment = (id: string): boolean => commitmentIds.has(id) || existing.commitmentIds.has(id);
    if (typeof entry.supersedesId === 'string' && entry.supersedesId.length > 0 && !existsCommitment(entry.supersedesId)) {
      fail(path + '.supersedesId', 'dangling-commitment-reference', 'supersedesId does not resolve to an exported or existing commitment');
    }
    if (typeof entry.supersededById === 'string' && entry.supersededById.length > 0 && !existsCommitment(entry.supersededById)) {
      fail(path + '.supersededById', 'dangling-commitment-reference', 'supersededById does not resolve to an exported or existing commitment');
    }
  });

  const revisionsByCommitment = new Map<string, Set<number>>();
  Array.from(rawRevisions).forEach((entry, index) => {
    const path = '$.revisions[' + index + ']';
    if (!isPlainObject(entry)) { fail(path, 'not-an-object', 'revision entry must be an object'); return; }
    if (typeof entry.commitmentId !== 'string' || entry.commitmentId.length === 0) fail(path + '.commitmentId', 'bad-commitment-reference', 'commitmentId is required');
    else if (!commitmentIds.has(entry.commitmentId)) fail(path + '.commitmentId', 'dangling-commitment-reference', 'revision commitmentId does not resolve to an exported commitment');
    if (!Number.isInteger(entry.revision) || (entry.revision as number) < 1) fail(path + '.revision', 'bad-revision-number', 'revision must be a positive integer');
    else if (typeof entry.commitmentId === 'string') {
      const seen = revisionsByCommitment.get(entry.commitmentId) ?? new Set<number>();
      if (seen.has(entry.revision as number)) fail(path + '.revision', 'duplicate-revision', 'revision number is duplicated for this commitment');
      seen.add(entry.revision as number);
      revisionsByCommitment.set(entry.commitmentId, seen);
    }
    if (entry.fromStatus !== null && (typeof entry.fromStatus !== 'string' || !(MEMORY_STATUSES as readonly string[]).includes(entry.fromStatus))) fail(path + '.fromStatus', 'bad-status', 'fromStatus is invalid');
    if (typeof entry.toStatus !== 'string' || !(MEMORY_STATUSES as readonly string[]).includes(entry.toStatus)) fail(path + '.toStatus', 'bad-status', 'toStatus is invalid');
    for (const field of ['reason', 'actor', 'policyVersion', 'generatorVersion']) {
      if (typeof entry[field] !== 'string' || (entry[field] as string).length > 100_000) fail(path + '.' + field, 'bad-field', field + ' must be a string');
    }
    if (isoDate(entry.at) === undefined) fail(path + '.at', 'bad-timestamp', 'at must be an ISO timestamp');
    for (const field of ['policyId', 'decisionCode']) {
      if (entry[field] !== undefined && entry[field] !== null && typeof entry[field] !== 'string') fail(path + '.' + field, 'bad-field', field + ' must be a string');
    }
    for (const field of ['snapshot', 'details']) {
      if (entry[field] !== undefined && entry[field] !== null && !isPlainObject(entry[field])) fail(path + '.' + field, 'bad-json-object', field + ' must be an object');
    }
    if (containsExportPrivacy(entry)) {
      fail(path, 'secret-content', 'credential-like content is never importable');
    }
  });

  Array.from(rawRelations).forEach((entry, index) => {
    const path = '$.relations[' + index + ']';
    if (!isPlainObject(entry)) { fail(path, 'not-an-object', 'relation entry must be an object'); return; }
    if (typeof entry.id !== 'string' || entry.id.length === 0 || entry.id.length > 128) fail(path + '.id', 'bad-id', 'relation id must be a non-empty bounded string');
    else if (relationIds.has(entry.id) || existing.relationIds.has(entry.id)) fail(path + '.id', 'duplicate-id', 'relation id is duplicated or already exists');
    else relationIds.add(entry.id);
    if (typeof entry.fromId !== 'string' || entry.fromId.length === 0 || entry.fromId.length > 512) fail(path + '.fromId', 'bad-endpoint', 'fromId is invalid');
    if (typeof entry.toId !== 'string' || entry.toId.length === 0 || entry.toId.length > 512) fail(path + '.toId', 'bad-endpoint', 'toId is invalid');
    if (typeof entry.relation !== 'string' || !RELATION_PATTERN.test(entry.relation)) fail(path + '.relation', 'bad-relation', 'relation label is invalid');
    if (typeof entry.weight !== 'number' || !Number.isFinite(entry.weight)) fail(path + '.weight', 'bad-weight', 'weight must be a finite number');
    if (isoDate(entry.createdAt) === undefined) fail(path + '.createdAt', 'bad-timestamp', 'createdAt must be an ISO timestamp');
    const endpointOk = (id: unknown): boolean => {
      if (typeof id !== 'string') return false;
      if (id.startsWith('entity:')) return true;
      if (commitmentIds.has(id) || existing.commitmentIds.has(id) || evidenceIds.has(id) || existing.evidenceIds.has(id)) return true;
      if (id.startsWith('evidence:')) {
        const evidenceId = id.slice('evidence:'.length);
        return evidenceIds.has(evidenceId) || existing.evidenceIds.has(evidenceId);
      }
      return false;
    };
    if (typeof entry.fromId === 'string' && !endpointOk(entry.fromId)) fail(path + '.fromId', 'dangling-endpoint', 'fromId does not resolve to an exported or existing record');
    if (typeof entry.toId === 'string' && !endpointOk(entry.toId)) fail(path + '.toId', 'dangling-endpoint', 'toId does not resolve to an exported or existing record');
  });

  const taskExperienceIds = new Set<string>();
  const taskActivations = new Set<string>();
  Array.from(rawTaskExperiencesList).forEach((entry, index) => {
    const path = '$.taskExperiences[' + index + ']';
    if (!isPlainObject(entry)) { fail(path, 'not-an-object', 'task experience entry must be an object'); return; }
    if (typeof entry.id !== 'string' || entry.id.length === 0 || entry.id.length > 128) fail(path + '.id', 'bad-id', 'task experience id is invalid');
    else if (taskExperienceIds.has(entry.id) || existing.taskExperienceIds.has(entry.id)) fail(path + '.id', 'duplicate-id', 'task experience id is duplicated or already exists');
    else taskExperienceIds.add(entry.id);
    if (!['candidate', 'promoted', 'rejected'].includes(entry.status as string)) fail(path + '.status', 'bad-status', 'task experience status is invalid');
    if (!['success', 'negative_candidate'].includes(entry.outcome as string)) fail(path + '.outcome', 'bad-outcome', 'task experience outcome is invalid');
    for (const field of ['taskId', 'childSessionId', 'runId', 'provider', 'parentSessionId', 'rootSessionId', 'stopReason', 'resultSummary', 'startedAt', 'endedAt', 'recordedAt', 'updatedAt']) {
      if (typeof entry[field] !== 'string' || (entry[field] as string).length > 100_000) fail(path + '.' + field, 'bad-field', field + ' must be a bounded string');
    }
    for (const field of ['projectId', 'promotionMethod', 'promotedCommitmentId', 'promotedAt']) {
      if (entry[field] !== undefined && entry[field] !== null && (typeof entry[field] !== 'string' || (entry[field] as string).length > 500)) fail(path + '.' + field, 'bad-field', field + ' must be a bounded string');
    }
    if (typeof entry.rootTurn !== 'number' || !Number.isInteger(entry.rootTurn) || entry.rootTurn < 0) fail(path + '.rootTurn', 'bad-number', 'rootTurn must be a non-negative integer');
    if (typeof entry.depth !== 'number' || !Number.isInteger(entry.depth) || entry.depth < 1) fail(path + '.depth', 'bad-number', 'depth must be a positive integer');
    if (typeof entry.childSessionId === 'string' && typeof entry.runId === 'string') {
      const activation = entry.childSessionId + '\u0000' + entry.runId;
      if (taskActivations.has(activation)) fail(path, 'duplicate-activation', 'task experience activation is duplicated');
      taskActivations.add(activation);
    }
    for (const field of ['validatedFindings', 'failureModes', 'lessons']) {
      if (!Array.isArray(entry[field]) || Array.from(entry[field] as unknown[]).some((value) => typeof value !== 'string' || value.length > 4_000)) fail(path + '.' + field, 'bad-array', field + ' must be an array of bounded strings');
    }
    if (!Array.isArray(entry.evidenceRefs)) fail(path + '.evidenceRefs', 'bad-array', 'evidenceRefs must be an array');
    if (!isPlainObject(entry.lineage) || typeof entry.lineage.taskId !== 'string') fail(path + '.lineage', 'bad-lineage', 'lineage must be an object with taskId');
    if (isoDate(entry.startedAt) === undefined || isoDate(entry.endedAt) === undefined || isoDate(entry.recordedAt) === undefined || isoDate(entry.updatedAt) === undefined) {
      fail(path, 'bad-timestamp', 'task experience timestamps must be ISO timestamps');
    }
    if (containsExportPrivacy(entry)) fail(path, 'secret-content', 'credential-like content is never importable');
  });

  const skillIds = new Set<string>();
  const skillNames = new Set<string>();
  Array.from(rawMemorySkillsList).forEach((entry, index) => {
    const path = '$.memorySkills[' + index + ']';
    if (!isPlainObject(entry)) { fail(path, 'not-an-object', 'memory skill entry must be an object'); return; }
    if (typeof entry.id !== 'string' || entry.id.length === 0 || entry.id.length > 128) fail(path + '.id', 'bad-id', 'memory skill id is invalid');
    else if (skillIds.has(entry.id) || existing.skillIds.has(entry.id)) fail(path + '.id', 'duplicate-id', 'memory skill id is duplicated or already exists');
    else skillIds.add(entry.id);
    if (typeof entry.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry.name) || entry.name.length > 80) fail(path + '.name', 'bad-name', 'memory skill name is invalid');
    else if (skillNames.has(entry.name) || existing.skillNames.has(entry.name)) fail(path + '.name', 'duplicate-name', 'memory skill name is duplicated or already exists');
    else skillNames.add(entry.name);
    if (typeof entry.description !== 'string' || entry.description.length === 0 || entry.description.length > 500) fail(path + '.description', 'bad-description', 'memory skill description is invalid');
    if (typeof entry.content !== 'string' || entry.content.length === 0 || entry.content.length > 20_000) fail(path + '.content', 'bad-content', 'memory skill content is invalid');
    if (typeof entry.status !== 'string' || !(MEMORY_SKILL_STATUSES as readonly string[]).includes(entry.status)) fail(path + '.status', 'bad-status', 'memory skill status is invalid');
    for (const field of ['version', 'revision']) {
      if (typeof entry[field] !== 'number' || !Number.isInteger(entry[field]) || (entry[field] as number) < 0) fail(path + '.' + field, 'bad-number', field + ' must be a non-negative integer');
    }
    if (typeof entry.disableModelInvocation !== 'boolean') fail(path + '.disableModelInvocation', 'bad-boolean', 'disableModelInvocation must be a boolean');
    const scope = entry.scope;
    if (!isPlainObject(scope) || typeof scope.type !== 'string' || !['user', 'project', 'task'].includes(scope.type)
      || typeof scope.id !== 'string' || scope.id.length === 0 || scope.id.length > 512
      || typeof scope.label !== 'string' || scope.label.length === 0 || scope.label.length > 500) {
      fail(path + '.scope', 'bad-scope', 'memory skill scope is invalid');
    }
    const source = entry.source;
    if (!isPlainObject(source) || typeof source.kind !== 'string' || !MEMORY_SKILL_SOURCE_KINDS.includes(source.kind)
      || typeof source.generatorVersion !== 'string' || source.generatorVersion.length === 0 || source.generatorVersion.length > 500) {
      fail(path + '.source', 'bad-source', 'memory skill source is invalid');
    } else {
      for (const field of ['taskExperienceId', 'taskId', 'projectId', 'sessionId', 'runId']) {
        const value = source[field];
        if (value !== undefined && value !== null && (typeof value !== 'string' || value.length > 512)) {
          fail(path + '.source.' + field, 'bad-field', 'source field ' + field + ' must be a bounded string');
        }
      }
      if (source.evidenceRefs !== undefined && (!Array.isArray(source.evidenceRefs)
        || Array.from(source.evidenceRefs).some((value) => typeof value !== 'string' || value.length > 512))) {
        fail(path + '.source.evidenceRefs', 'bad-array', 'source evidenceRefs must be an array of bounded strings');
      }
    }
    for (const field of ['confirmedAt', 'rejectedAt', 'retractedAt']) {
      const value = entry[field];
      if (value !== undefined && value !== null && isoDate(value) === undefined) {
        fail(path + '.' + field, 'bad-timestamp', field + ' must be an ISO timestamp');
      }
    }
    if (entry.reason !== undefined && entry.reason !== null && (typeof entry.reason !== 'string' || entry.reason.length > 4_000)) {
      fail(path + '.reason', 'bad-field', 'memory skill reason must be a bounded string');
    }
    if (!Array.isArray(entry.audit) || Array.from(entry.audit).some((audit) => !isPlainObject(audit))) {
      fail(path + '.audit', 'bad-array', 'memory skill audit must be an array of objects');
    } else {
      Array.from(entry.audit).forEach((audit, auditIndex) => {
        if (!isPlainObject(audit)) return;
        const auditPath = path + '.audit[' + auditIndex + ']';
        const revision = audit.revision;
        if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) {
          fail(auditPath + '.revision', 'bad-number', 'revision must be a positive integer');
        }
        const version = audit.version;
        if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) {
          fail(auditPath + '.version', 'bad-number', 'version must be a non-negative integer');
        }
        if (typeof audit.action !== 'string' || !MEMORY_SKILL_AUDIT_ACTIONS.includes(audit.action)) {
          fail(auditPath + '.action', 'bad-action', 'memory skill audit action is invalid');
        }
        if (audit.fromStatus !== null && (typeof audit.fromStatus !== 'string' || !(MEMORY_SKILL_STATUSES as readonly string[]).includes(audit.fromStatus))) {
          fail(auditPath + '.fromStatus', 'bad-status', 'memory skill audit fromStatus is invalid');
        }
        if (typeof audit.toStatus !== 'string' || !(MEMORY_SKILL_STATUSES as readonly string[]).includes(audit.toStatus)) {
          fail(auditPath + '.toStatus', 'bad-status', 'memory skill audit toStatus is invalid');
        }
        if (audit.actor !== 'user' && audit.actor !== 'system') {
          fail(auditPath + '.actor', 'bad-actor', 'memory skill audit actor is invalid');
        }
        if (typeof audit.reason !== 'string' || audit.reason.length === 0 || audit.reason.length > 4_000) {
          fail(auditPath + '.reason', 'bad-field', 'memory skill audit reason must be a non-empty bounded string');
        }
        if (isoDate(audit.at) === undefined) {
          fail(auditPath + '.at', 'bad-timestamp', 'memory skill audit at must be an ISO timestamp');
        }
      });
    }
    if (isoDate(entry.createdAt) === undefined || isoDate(entry.updatedAt) === undefined) fail(path, 'bad-timestamp', 'memory skill timestamps must be ISO timestamps');
    if (containsExportPrivacy(entry)) fail(path, 'secret-content', 'credential-like content is never importable');
  });

  // T17: portable T11 metadata arrays are whitelisted, privacy-scanned and reference-checked before import.
  const entityIds = new Set<string>(); const entityAliasIds = new Set<string>(); const memoryEntityIds = new Set<string>();
  const conflictCaseIds = new Set<string>(); const worldExperimentIds = new Set<string>();
  const stringArrayOk = (value: unknown, max = 4_000): boolean => Array.isArray(value) && Array.from(value as unknown[]).every((item) => typeof item === 'string' && item.length <= max);
  Array.from(rawEntitiesList).forEach((entry, index) => {
    const path = '$.entities[' + index + ']';
    if (!isPlainObject(entry)) { fail(path, 'not-an-object', 'entity entry must be an object'); return; }
    if (typeof entry.id !== 'string' || entry.id.length === 0 || entry.id.length > 128) fail(path + '.id', 'bad-id', 'entity id is invalid');
    else if (entityIds.has(entry.id) || existing.entityIds?.has(entry.id)) fail(path + '.id', 'duplicate-id', 'entity id is duplicated or already exists');
    else entityIds.add(entry.id);
    if (!isScope(entry.scope)) fail(path + '.scope', 'bad-scope', 'entity scope is invalid');
    for (const field of ['canonicalName', 'entityType', 'language']) if (typeof entry[field] !== 'string' || (entry[field] as string).length === 0 || (entry[field] as string).length > 4_000) fail(path + '.' + field, 'bad-field', field + ' must be a bounded string');
    if (!stringArrayOk(entry.evidenceIds, 256)) fail(path + '.evidenceIds', 'bad-array', 'evidenceIds must be an array of bounded strings');
    if (!Number.isInteger(entry.mentionCount) || (entry.mentionCount as number) < 0) fail(path + '.mentionCount', 'bad-number', 'mentionCount must be a non-negative integer');
    for (const field of ['mergedIntoEntityId', 'retentionPolicy']) if (entry[field] !== undefined && entry[field] !== null && typeof entry[field] !== 'string') fail(path + '.' + field, 'bad-field', field + ' must be a string');
    if (entry.mergedAt !== undefined && entry.mergedAt !== null && isoDate(entry.mergedAt) === undefined) fail(path + '.mergedAt', 'bad-timestamp', 'mergedAt must be an ISO timestamp');
    if (isoDate(entry.createdAt) === undefined || isoDate(entry.updatedAt) === undefined) fail(path, 'bad-timestamp', 'entity timestamps must be ISO timestamps');
    if (containsExportPrivacy(entry)) fail(path, 'secret-content', 'credential-like or PII content is never importable');
  });
  Array.from(rawEntityAliasesList).forEach((entry, index) => {
    const path = '$.entityAliases[' + index + ']';
    if (!isPlainObject(entry)) { fail(path, 'not-an-object', 'entity alias entry must be an object'); return; }
    if (typeof entry.id !== 'string' || entry.id.length === 0 || entry.id.length > 128) fail(path + '.id', 'bad-id', 'entity alias id is invalid');
    else if (entityAliasIds.has(entry.id) || existing.entityAliasIds?.has(entry.id)) fail(path + '.id', 'duplicate-id', 'entity alias id is duplicated or already exists');
    else entityAliasIds.add(entry.id);
    if (typeof entry.entityId !== 'string' || entry.entityId.length === 0) fail(path + '.entityId', 'bad-field', 'entityId is required');
    else if (!entityIds.has(entry.entityId) && !existing.entityIds?.has(entry.entityId)) fail(path + '.entityId', 'dangling-entity-reference', 'entity alias must reference an exported or existing entity');
    if (!isScope(entry.scope)) fail(path + '.scope', 'bad-scope', 'entity alias scope is invalid');
    for (const field of ['alias', 'aliasKey', 'language', 'source']) if (typeof entry[field] !== 'string' || (entry[field] as string).length === 0 || (entry[field] as string).length > 4_000) fail(path + '.' + field, 'bad-field', field + ' must be a bounded string');
    if (entry.evidenceId !== undefined && entry.evidenceId !== null && typeof entry.evidenceId !== 'string') fail(path + '.evidenceId', 'bad-field', 'evidenceId must be a string');
    if (isoDate(entry.createdAt) === undefined) fail(path + '.createdAt', 'bad-timestamp', 'createdAt must be an ISO timestamp');
    if (containsExportPrivacy(entry)) fail(path, 'secret-content', 'credential-like or PII content is never importable');
  });
  Array.from(rawMemoryEntitiesList).forEach((entry, index) => {
    const path = '$.memoryEntities[' + index + ']';
    if (!isPlainObject(entry)) { fail(path, 'not-an-object', 'memory entity entry must be an object'); return; }
    if (typeof entry.id !== 'string' || entry.id.length === 0 || entry.id.length > 128) fail(path + '.id', 'bad-id', 'memory entity id is invalid');
    else if (memoryEntityIds.has(entry.id) || existing.memoryEntityIds?.has(entry.id)) fail(path + '.id', 'duplicate-id', 'memory entity id is duplicated or already exists');
    else memoryEntityIds.add(entry.id);
    if (typeof entry.entityId !== 'string' || entry.entityId.length === 0) fail(path + '.entityId', 'bad-field', 'entityId is required');
    else if (!entityIds.has(entry.entityId) && !existing.entityIds?.has(entry.entityId)) fail(path + '.entityId', 'dangling-entity-reference', 'memory entity must reference an exported or existing entity');
    if (!isScope(entry.scope)) fail(path + '.scope', 'bad-scope', 'memory entity scope is invalid');
    for (const field of ['memoryKind', 'memoryId']) if (typeof entry[field] !== 'string' || (entry[field] as string).length === 0 || (entry[field] as string).length > 512) fail(path + '.' + field, 'bad-field', field + ' must be a bounded string');
    for (const field of ['memoryVersionId', 'mentionText', 'evidenceId']) if (entry[field] !== undefined && entry[field] !== null && (typeof entry[field] !== 'string' || (entry[field] as string).length > 4_000)) fail(path + '.' + field, 'bad-field', field + ' must be a bounded string');
    if (isoDate(entry.createdAt) === undefined) fail(path + '.createdAt', 'bad-timestamp', 'createdAt must be an ISO timestamp');
    if (containsExportPrivacy(entry)) fail(path, 'secret-content', 'credential-like or PII content is never importable');
  });
  Array.from(rawConflictCasesList).forEach((entry, index) => {
    const path = '$.conflictCases[' + index + ']';
    if (!isPlainObject(entry)) { fail(path, 'not-an-object', 'conflict case entry must be an object'); return; }
    if (typeof entry.id !== 'string' || entry.id.length === 0 || entry.id.length > 128) fail(path + '.id', 'bad-id', 'conflict case id is invalid');
    else if (conflictCaseIds.has(entry.id) || existing.conflictCaseIds?.has(entry.id)) fail(path + '.id', 'duplicate-id', 'conflict case id is duplicated or already exists');
    else conflictCaseIds.add(entry.id);
    if (!isScope(entry.scope)) fail(path + '.scope', 'bad-scope', 'conflict case scope is invalid');
    for (const field of ['type', 'relation', 'outcome', 'policyVersion', 'residualRisk', 'createdBy']) if (typeof entry[field] !== 'string' || (entry[field] as string).length === 0 || (entry[field] as string).length > 4_000) fail(path + '.' + field, 'bad-field', field + ' must be a bounded string');
    for (const field of ['claimRefs', 'evidenceRefs', 'authorityClasses']) if (!stringArrayOk(entry[field], 512)) fail(path + '.' + field, 'bad-array', field + ' must be an array of bounded strings');
    if (!isPlainObject(entry.resolution)) fail(path + '.resolution', 'bad-json-object', 'resolution must be an object');
    for (const field of ['taskId', 'experimentRef']) if (entry[field] !== undefined && entry[field] !== null && typeof entry[field] !== 'string') fail(path + '.' + field, 'bad-field', field + ' must be a string');
    if (isoDate(entry.createdAt) === undefined) fail(path + '.createdAt', 'bad-timestamp', 'createdAt must be an ISO timestamp');
    if (containsExportPrivacy(entry)) fail(path, 'secret-content', 'credential-like or PII content is never importable');
  });
  Array.from(rawWorldExperimentsList).forEach((entry, index) => {
    const path = '$.worldExperiments[' + index + ']';
    if (!isPlainObject(entry)) { fail(path, 'not-an-object', 'world experiment entry must be an object'); return; }
    if (typeof entry.id !== 'string' || entry.id.length === 0 || entry.id.length > 128) fail(path + '.id', 'bad-id', 'world experiment id is invalid');
    else if (worldExperimentIds.has(entry.id) || existing.worldExperimentIds?.has(entry.id)) fail(path + '.id', 'duplicate-id', 'world experiment id is duplicated or already exists');
    else worldExperimentIds.add(entry.id);
    if (!isScope(entry.scope)) fail(path + '.scope', 'bad-scope', 'world experiment scope is invalid');
    if (!stringArrayOk(entry.hypothesisRefs, 512)) fail(path + '.hypothesisRefs', 'bad-array', 'hypothesisRefs must be an array of bounded strings');
    for (const field of ['discriminatingTest', 'allowedCommandId', 'status', 'policyVersion']) if (typeof entry[field] !== 'string' || (entry[field] as string).length === 0 || (entry[field] as string).length > 4_000) fail(path + '.' + field, 'bad-field', field + ' must be a bounded string');
    for (const field of ['expectedIfTrue', 'expectedIfFalse', 'taskId']) if (entry[field] !== undefined && entry[field] !== null && typeof entry[field] !== 'string') fail(path + '.' + field, 'bad-field', field + ' must be a string');
    if (!isPlainObject(entry.budget)) fail(path + '.budget', 'bad-json-object', 'budget must be an object');
    if (!Number.isInteger(entry.runsUsed) || (entry.runsUsed as number) < 0) fail(path + '.runsUsed', 'bad-number', 'runsUsed must be a non-negative integer');
    if (entry.tokensUsed !== null && entry.tokensUsed !== undefined && (typeof entry.tokensUsed !== 'number' || !Number.isFinite(entry.tokensUsed))) fail(path + '.tokensUsed', 'bad-number', 'tokensUsed must be null or a finite number');
    if (!stringArrayOk(entry.verificationRunIds, 512)) fail(path + '.verificationRunIds', 'bad-array', 'verificationRunIds must be an array of bounded strings');
    if (entry.result !== null && entry.result !== undefined && !isPlainObject(entry.result)) fail(path + '.result', 'bad-json-object', 'result must be null or an object');
    if (isoDate(entry.createdAt) === undefined || isoDate(entry.updatedAt) === undefined) fail(path, 'bad-timestamp', 'world experiment timestamps must be ISO timestamps');
    if (containsExportPrivacy(entry)) fail(path, 'secret-content', 'credential-like or PII content is never importable');
  });

  // T16 P1: team spaces/membership/audit, metadata-only MediaRefs and content-free webhooks.
  const exportSpaceIds = new Set<string>(); const memberKeys = new Set<string>(); const spaceAuditIds = new Set<string>();
  const exportedMediaIds = new Set<string>(); const webhookIds = new Set<string>();
  Array.from(rawMemorySpacesList).forEach((entry, index) => {
    const path = '$.memorySpaces[' + index + ']';
    if (!isPlainObject(entry)) { fail(path, 'not-an-object', 'space entry must be an object'); return; }
    if (typeof entry.id !== 'string' || entry.id.length === 0 || entry.id.length > 128) fail(path + '.id', 'bad-id', 'space id is invalid');
    else if (exportSpaceIds.has(entry.id)) fail(path + '.id', 'duplicate-id', 'space id is duplicated');
    else exportSpaceIds.add(entry.id);
    if (typeof entry.type !== 'string' || !['personal', 'project', 'team'].includes(entry.type)) fail(path + '.type', 'bad-type', 'space type is invalid');
    for (const field of ['ownerId', 'name']) if (typeof entry[field] !== 'string' || (entry[field] as string).length === 0 || (entry[field] as string).length > 200) fail(path + '.' + field, 'bad-field', field + ' must be a bounded string');
    if (isoDate(entry.createdAt) === undefined || isoDate(entry.updatedAt) === undefined) fail(path, 'bad-timestamp', 'space timestamps must be ISO timestamps');
    if (containsExportPrivacy(entry)) fail(path, 'secret-content', 'credential-like or PII content is never importable');
  });
  Array.from(rawSpaceMembersList).forEach((entry, index) => {
    const path = '$.spaceMembers[' + index + ']';
    if (!isPlainObject(entry)) { fail(path, 'not-an-object', 'space member entry must be an object'); return; }
    if (typeof entry.spaceId !== 'string' || !exportSpaceIds.has(entry.spaceId)) fail(path + '.spaceId', 'dangling-space-reference', 'space member must reference an exported space');
    if (typeof entry.principalType !== 'string' || !['user', 'agent', 'role'].includes(entry.principalType)) fail(path + '.principalType', 'bad-type', 'principalType is invalid');
    if (typeof entry.principalId !== 'string' || entry.principalId.length === 0 || entry.principalId.length > 128) fail(path + '.principalId', 'bad-field', 'principalId is invalid');
    if (typeof entry.role !== 'string' || !['owner', 'writer', 'reader'].includes(entry.role)) fail(path + '.role', 'bad-role', 'space member role is invalid');
    const key = String(entry.spaceId) + '\u0000' + String(entry.principalType) + '\u0000' + String(entry.principalId);
    if (memberKeys.has(key)) fail(path, 'duplicate-id', 'space member is duplicated'); else memberKeys.add(key);
    if (isoDate(entry.createdAt) === undefined) fail(path + '.createdAt', 'bad-timestamp', 'member createdAt must be an ISO timestamp');
    if (entry.revokedAt !== null && entry.revokedAt !== undefined && isoDate(entry.revokedAt) === undefined) fail(path + '.revokedAt', 'bad-timestamp', 'member revokedAt must be null or an ISO timestamp');
    if (containsExportPrivacy(entry)) fail(path, 'secret-content', 'credential-like or PII content is never importable');
  });
  Array.from(rawMemorySpaceAuditList).forEach((entry, index) => {
    const path = '$.memorySpaceAudit[' + index + ']';
    if (!isPlainObject(entry)) { fail(path, 'not-an-object', 'space audit entry must be an object'); return; }
    if (typeof entry.id !== 'string' || entry.id.length === 0 || entry.id.length > 128) fail(path + '.id', 'bad-id', 'space audit id is invalid');
    else if (spaceAuditIds.has(entry.id)) fail(path + '.id', 'duplicate-id', 'space audit id is duplicated'); else spaceAuditIds.add(entry.id);
    if (typeof entry.spaceId !== 'string' || !exportSpaceIds.has(entry.spaceId)) fail(path + '.spaceId', 'dangling-space-reference', 'space audit must reference an exported space');
    for (const field of ['actor', 'action']) if (typeof entry[field] !== 'string' || (entry[field] as string).length === 0 || (entry[field] as string).length > 128) fail(path + '.' + field, 'bad-field', field + ' must be a bounded string');
    if (!isPlainObject(entry.detail)) fail(path + '.detail', 'bad-json-object', 'space audit detail must be an object');
    if (isoDate(entry.createdAt) === undefined) fail(path + '.createdAt', 'bad-timestamp', 'space audit createdAt must be an ISO timestamp');
    if (containsExportPrivacy(entry)) fail(path, 'secret-content', 'credential-like or PII content is never importable');
  });
  Array.from(rawMediaRefsList).forEach((entry, index) => {
    const path = '$.mediaRefs[' + index + ']';
    if (!isPlainObject(entry)) { fail(path, 'not-an-object', 'media ref entry must be an object'); return; }
    if (typeof entry.mediaId !== 'string' || entry.mediaId.length === 0 || entry.mediaId.length > 128) fail(path + '.mediaId', 'bad-id', 'mediaId is invalid');
    if (typeof entry.kind !== 'string' || !['image', 'audio', 'video', 'file'].includes(entry.kind)) fail(path + '.kind', 'bad-kind', 'media kind is invalid');
    for (const field of ['locator', 'contentHash', 'mime', 'language']) if (typeof entry[field] !== 'string' || (entry[field] as string).length === 0 || (entry[field] as string).length > 1024) fail(path + '.' + field, 'bad-field', field + ' must be a bounded non-empty string');
    if (entry.timeRange !== null && entry.timeRange !== undefined && !isPlainObject(entry.timeRange)) fail(path + '.timeRange', 'bad-json-object', 'timeRange must be null or an object');
    if (!isScope(entry.scope)) fail(path + '.scope', 'bad-scope', 'media ref scope is invalid');
    for (const field of ['transcriptRef', 'evidenceId', 'envelopeId']) if (entry[field] !== undefined && entry[field] !== null && (typeof entry[field] !== 'string' || (entry[field] as string).length > 256)) fail(path + '.' + field, 'bad-field', field + ' must be a bounded string');
    if (typeof entry.mediaId === 'string') { const key = entry.mediaId + '\u0000' + String(entry.evidenceId ?? ''); if (exportedMediaIds.has(key)) fail(path, 'duplicate-id', 'media ref is duplicated'); else exportedMediaIds.add(key); }
    if (containsExportPrivacy(entry)) fail(path, 'secret-content', 'credential-like or PII content is never importable');
  });
  Array.from(rawMemoryWebhooksList).forEach((entry, index) => {
    const path = '$.memoryWebhooks[' + index + ']';
    if (!isPlainObject(entry)) { fail(path, 'not-an-object', 'webhook entry must be an object'); return; }
    if (typeof entry.id !== 'string' || entry.id.length === 0 || entry.id.length > 128) fail(path + '.id', 'bad-id', 'webhook id is invalid');
    else if (webhookIds.has(entry.id)) fail(path + '.id', 'duplicate-id', 'webhook id is duplicated'); else webhookIds.add(entry.id);
    if (typeof entry.url !== 'string' || entry.url.length === 0 || entry.url.length > 1024) fail(path + '.url', 'bad-field', 'webhook url is invalid');
    if (!Array.isArray(entry.events) || Array.from(entry.events as unknown[]).some((event) => typeof event !== 'string' || !['memory.record.admitted', 'memory.record.forgotten', 'memory.record.copied', 'memory.space.created', 'memory.space.member_granted', 'memory.space.member_revoked', 'memory.media_ref.registered', 'memory.retention.completed'].includes(event))) fail(path + '.events', 'bad-array', 'webhook events are invalid');
    if (typeof entry.active !== 'boolean') fail(path + '.active', 'bad-boolean', 'webhook active must be a boolean');
    if (isoDate(entry.createdAt) === undefined || isoDate(entry.updatedAt) === undefined) fail(path, 'bad-timestamp', 'webhook timestamps must be ISO timestamps');
    if (containsExportPrivacy(entry)) fail(path, 'secret-content', 'credential-like or PII content is never importable');
  });

  if (errors.length > 0) return { ok: false, code: 'MEMORY_IMPORT_INVALID', errors };

  const recordLogicalIds = new Map<string, Map<number, string>>();
  const recordVersionIds = new Set<string>();
  const recordSupersedes: { readonly path: string; readonly ids: readonly string[] }[] = [];
  Array.from(rawMemoryRecordsList).forEach((entry, index) => {
    const path = '$.memoryRecords[' + index + ']';
    if (!isPlainObject(entry)) { fail(path, 'not-an-object', 'memory record entry must be an object'); return; }
    if (typeof entry.logicalId !== 'string' || entry.logicalId.length === 0 || entry.logicalId.length > 128) fail(path + '.logicalId', 'bad-id', 'logicalId is invalid');
    if (typeof entry.versionId !== 'string' || entry.versionId.length === 0 || entry.versionId.length > 128) fail(path + '.versionId', 'bad-id', 'versionId is invalid');
    if (typeof entry.logicalId === 'string' && typeof entry.versionId === 'string') {
      if (recordVersionIds.has(entry.versionId) || existing.recordVersionIds?.has(entry.versionId)) fail(path + '.versionId', 'duplicate-id', 'versionId is duplicated or already exists');
      else recordVersionIds.add(entry.versionId);
      if (entry.versionId === entry.logicalId) fail(path + '.versionId', 'bad-id', 'versionId must differ from logicalId');
      if (existing.recordLogicalIds?.has(entry.logicalId)) fail(path + '.logicalId', 'duplicate-id', 'logicalId already exists');
    }
    if (typeof entry.version !== 'number' || !Number.isInteger(entry.version) || entry.version < 1) fail(path + '.version', 'bad-version', 'version must be a positive integer');
    else if (typeof entry.logicalId === 'string' && typeof entry.versionId === 'string') {
      const versions = recordLogicalIds.get(entry.logicalId) ?? new Map<number, string>();
      if (versions.has(entry.version)) fail(path + '.version', 'duplicate-version', 'version number is duplicated for this logical record');
      else versions.set(entry.version, entry.versionId);
      recordLogicalIds.set(entry.logicalId, versions);
    }
    if (entry.recordKind !== null && (typeof entry.recordKind !== 'string' || !(MEMORY_RECORD_KINDS as readonly string[]).includes(entry.recordKind))) fail(path + '.recordKind', 'bad-kind', 'recordKind is invalid');
    if (typeof entry.memoryType !== 'string' || entry.memoryType.length === 0 || entry.memoryType.length > 64) fail(path + '.memoryType', 'bad-type', 'memoryType is invalid');
    if (typeof entry.claim !== 'string' || entry.claim.length > 4_000) fail(path + '.claim', 'bad-claim', 'claim must be bounded text');
    if (!isScope(entry.scope)) fail(path + '.scope', 'bad-scope', 'scope is invalid');
    if (typeof entry.authorityClass !== 'string' || !(MEMORY_AUTHORITY_CLASSES as readonly string[]).includes(entry.authorityClass)) fail(path + '.authorityClass', 'bad-authority', 'authorityClass is invalid');
    if (typeof entry.epistemicStatus !== 'string' || !(MEMORY_EPISTEMIC_STATUSES as readonly string[]).includes(entry.epistemicStatus)) fail(path + '.epistemicStatus', 'bad-epistemic', 'epistemicStatus is invalid');
    if (typeof entry.pinned !== 'boolean') fail(path + '.pinned', 'bad-boolean', 'pinned must be a boolean');
    if (typeof entry.normativePriority !== 'number' || !Number.isFinite(entry.normativePriority) || entry.normativePriority < 0) fail(path + '.normativePriority', 'bad-number', 'normativePriority must be non-negative');
    for (const field of ['episodeRef', 'goalSpecRef']) {
      if (entry[field] !== undefined && entry[field] !== null && (typeof entry[field] !== 'string' || entry[field].length > 256)) fail(path + '.' + field, 'bad-field', field + ' must be a bounded string');
    }
    if (!isPlainObject(entry.context)) fail(path + '.context', 'bad-context', 'context must be an object');
    else for (const field of ['taskGoal', 'situation', 'trigger', 'beforeState', 'action', 'outcome']) {
      if (typeof entry.context[field] !== 'string' || entry.context[field].length > 2_000) fail(path + '.context.' + field, 'bad-context', 'context field must be bounded text');
    }
    if (!isPlainObject(entry.applicability)) fail(path + '.applicability', 'bad-applicability', 'applicability must be an object');
    else {
      for (const field of ['conditions', 'exceptions', 'counterexamples']) {
        if (!Array.isArray(entry.applicability[field]) || Array.from(entry.applicability[field] as unknown[]).some((value) => typeof value !== 'string' || value.length > 500)) fail(path + '.applicability.' + field, 'bad-applicability', field + ' must be an array of bounded strings');
      }
      for (const field of ['validFrom', 'validTo']) {
        if (entry.applicability[field] !== undefined && entry.applicability[field] !== null && isoDate(entry.applicability[field]) === undefined) fail(path + '.applicability.' + field, 'bad-timestamp', field + ' must be an ISO timestamp');
      }
    }
    if (!Array.isArray(entry.evidenceRefs) || entry.evidenceRefs.length === 0) fail(path + '.evidenceRefs', 'bad-evidence-refs', 'evidenceRefs must be a non-empty array');
    else Array.from(entry.evidenceRefs as unknown[]).forEach((ref, refIndex) => {
      const refPath = path + '.evidenceRefs[' + refIndex + ']';
      if (!isPlainObject(ref) || typeof ref.evidenceId !== 'string' || typeof ref.locator !== 'string' || typeof ref.relation !== 'string' || typeof ref.independenceKey !== 'string') {
        fail(refPath, 'bad-evidence-ref', 'evidenceRef requires evidenceId, locator, relation and independenceKey'); return;
      }
      if (!evidenceIds.has(ref.evidenceId) && !existing.evidenceIds.has(ref.evidenceId)) fail(refPath + '.evidenceId', 'dangling-evidence-reference', 'evidenceRef does not resolve to exported or existing evidence');
    });
    for (const field of ['verificationRefs', 'outcomeRefs']) {
      if (!Array.isArray(entry[field]) || Array.from(entry[field] as unknown[]).some((value) => typeof value !== 'string' || value.length > 512)) fail(path + '.' + field, 'bad-array', field + ' must be an array of bounded strings');
    }
    if (!isPlainObject(entry.confidenceInterval)) fail(path + '.confidenceInterval', 'bad-interval', 'confidenceInterval must be an object');
    else {
      const ci = entry.confidenceInterval;
      if (typeof ci.low !== 'number' || !Number.isFinite(ci.low) || ci.low < 0 || ci.low > 1 || typeof ci.high !== 'number' || !Number.isFinite(ci.high) || ci.high < 0 || ci.high > 1 || ci.low > ci.high
        || typeof ci.n !== 'number' || !Number.isInteger(ci.n) || ci.n < 0 || typeof ci.method !== 'string' || ci.method.length === 0 || ci.method.length > 64) {
        fail(path + '.confidenceInterval', 'bad-interval', 'confidenceInterval requires low<=high in [0,1], n and method');
      }
    }
    if (!isPlainObject(entry.provenance)) fail(path + '.provenance', 'bad-provenance', 'provenance must be an object');
    else {
      const provenance = entry.provenance;
      for (const field of ['actor', 'generatorVersion', 'policyVersion']) {
        if (typeof provenance[field] !== 'string' || provenance[field].length === 0 || provenance[field].length > 128) fail(path + '.provenance.' + field, 'bad-provenance', field + ' must be a bounded string');
      }
      if (isoDate(provenance.createdAt) === undefined) fail(path + '.provenance.createdAt', 'bad-timestamp', 'createdAt must be an ISO timestamp');
      for (const field of ['supersedes', 'mergedFrom']) {
        if (!Array.isArray(provenance[field]) || Array.from(provenance[field] as unknown[]).some((value) => typeof value !== 'string' || value.length === 0 || value.length > 128)) fail(path + '.provenance.' + field, 'bad-provenance', field + ' must be an array of version ids');
        else if (field === 'supersedes') recordSupersedes.push({ path: path + '.provenance.' + field, ids: provenance[field] as string[] });
        else recordSupersedes.push({ path: path + '.provenance.' + field, ids: provenance[field] as string[] });
      }
    }
    if (typeof entry.sensitivity !== 'string' || !['normal', 'private'].includes(entry.sensitivity)) fail(path + '.sensitivity', 'bad-sensitivity', 'sensitivity must be normal or private');
    if (typeof entry.language !== 'string' || entry.language.length === 0 || entry.language.length > 64) fail(path + '.language', 'bad-language', 'language is invalid');
    if (typeof entry.retentionPolicy !== 'string' || !(MEMORY_RECORD_RETENTION_POLICIES as readonly string[]).includes(entry.retentionPolicy)) fail(path + '.retentionPolicy', 'bad-retention', 'retentionPolicy is invalid');
    if (!['active', 'expired'].includes(entry.retentionStatus as string)) fail(path + '.retentionStatus', 'bad-retention', 'retentionStatus is invalid');
    if (typeof entry.evidenceTier !== 'string' || !(MEMORY_EVIDENCE_TIERS as readonly string[]).includes(entry.evidenceTier)) fail(path + '.evidenceTier', 'bad-tier', 'evidenceTier is invalid');
    if (typeof entry.governance !== 'string' || !(MEMORY_GOVERNANCE_STATES as readonly string[]).includes(entry.governance)) fail(path + '.governance', 'bad-governance', 'governance is invalid');
    if (typeof entry.validity !== 'string' || !(MEMORY_VALIDITY_STATES as readonly string[]).includes(entry.validity)) fail(path + '.validity', 'bad-validity', 'validity is invalid');
    for (const field of ['expiresAt', 'sourceEvidenceExpiresAt']) {
      if (entry[field] !== null && entry[field] !== undefined && isoDate(entry[field]) === undefined) fail(path + '.' + field, 'bad-timestamp', field + ' must be null or an ISO timestamp');
    }
    if (typeof entry.contentHash !== 'string' || entry.contentHash.length === 0 || entry.contentHash.length > 256) fail(path + '.contentHash', 'bad-content-hash', 'contentHash is invalid');
    if (entry.redactionState !== undefined && !['none', 'redacted', 'expired'].includes(entry.redactionState as string)) fail(path + '.redactionState', 'bad-redaction', 'redactionState is invalid');
    const exportedContext = entry.context;
    const activeContextOk = isPlainObject(exportedContext)
      && ['taskGoal', 'situation', 'trigger', 'beforeState', 'action', 'outcome'].every((field) => typeof exportedContext[field] === 'string' && exportedContext[field].length > 0);
    if (entry.retentionStatus === 'active' && (entry.claim === '' || !activeContextOk)) fail(path, 'incomplete-record', 'active memory records require complete context and claim');
    if (containsExportPrivacy(entry)) fail(path, 'secret-content', 'credential-like content is never importable');
    if (entry.retentionPolicy === 'evidence-30d' && entry.expiresAt && entry.sourceEvidenceExpiresAt && (entry.expiresAt as string) > (entry.sourceEvidenceExpiresAt as string)) fail(path + '.expiresAt', 'ttl-exceeds-source', 'record TTL must not outlive source evidence');
  });
  for (const [logicalId, versions] of recordLogicalIds) {
    const numbers = [...versions.keys()].sort((left, right) => left - right);
    for (let index = 0; index < numbers.length; index += 1) {
      if (numbers[index] !== index + 1) fail('$.memoryRecords', 'broken-version-chain', 'logical record ' + logicalId + ' does not have contiguous versions starting at 1');
    }
  }
  for (const reference of recordSupersedes) {
    for (const id of reference.ids) {
      if (!recordVersionIds.has(id) && !existing.recordVersionIds?.has(id)) fail(reference.path, 'dangling-version-reference', 'provenance references an unknown memory version');
    }
  }

  if (errors.length > 0) return { ok: false, code: 'MEMORY_IMPORT_INVALID', errors };

  const payload: MemoryExportPayload = {
    ...(input as unknown as MemoryExportPayload),
    formatVersion: MEMORY_EXPORT_FORMAT_VERSION,
    taskExperiences: rawTaskExperiencesList as unknown as readonly MemoryExportTaskExperience[],
    memorySkills: rawMemorySkillsList as unknown as readonly MemorySkillRecord[],
    memoryRecords: rawMemoryRecordsList as unknown as readonly ContextMemoryRecord[],
  };
  return { ok: true, data: { payload, sourceSchemaVersion: schemaVersion as number } };
}

interface ExtraRewriteContext {
  readonly commitmentId: string | null;
  readonly logicalId: string | null;
  readonly removedEvidence: ReadonlySet<string>;
}

/** Scrub T11 entity/conflict/experiment extras from any plugin-owned export or backup copy. */
function rewriteExportExtras(payload: MemoryExportPayload, ctx: ExtraRewriteContext): {
  readonly changed: boolean;
  readonly patch: Record<string, unknown>;
  readonly summaryPatch: Record<string, number>;
} {
  const extras = payload as unknown as Record<string, unknown>;
  if (!Array.isArray(extras.memoryEntities) && !Array.isArray(extras.conflictCases) && !Array.isArray(extras.worldExperiments)) {
    return { changed: false, patch: {}, summaryPatch: {} };
  }
  let changed = false;
  const memoryEntities = Array.isArray(extras.memoryEntities) ? extras.memoryEntities as Record<string, unknown>[] : undefined;
  const matchMemoryEntity = (entry: Record<string, unknown>): boolean =>
    (ctx.commitmentId !== null && entry.memoryId === ctx.commitmentId)
    || (ctx.logicalId !== null && entry.memoryId === ctx.logicalId)
    || (typeof entry.evidenceId === 'string' && ctx.removedEvidence.has(entry.evidenceId));
  let keptMemoryEntities = memoryEntities;
  const touchedEntityIds = new Set<string>();
  if (memoryEntities !== undefined) {
    keptMemoryEntities = memoryEntities.filter((entry) => {
      if (matchMemoryEntity(entry)) { touchedEntityIds.add(String(entry.entityId)); return false; }
      return true;
    });
    if (keptMemoryEntities.length !== memoryEntities.length) changed = true;
  }
  const stillReferenced = new Set((keptMemoryEntities ?? []).map((entry) => String(entry.entityId)));
  let entities = Array.isArray(extras.entities) ? extras.entities as Record<string, unknown>[] : undefined;
  if (entities !== undefined && touchedEntityIds.size > 0) {
    const filtered = entities.filter((entry) => !(touchedEntityIds.has(String(entry.id)) && !stillReferenced.has(String(entry.id))));
    if (filtered.length !== entities.length) { changed = true; entities = filtered; }
  }
  let entityAliases = Array.isArray(extras.entityAliases) ? extras.entityAliases as Record<string, unknown>[] : undefined;
  if (entityAliases !== undefined && entities !== undefined) {
    const ids = new Set(entities.map((entry) => String(entry.id)));
    const filtered = entityAliases.filter((entry) => ids.has(String(entry.entityId)));
    if (filtered.length !== entityAliases.length) { changed = true; entityAliases = filtered; }
  }
  let conflictCases = Array.isArray(extras.conflictCases) ? extras.conflictCases as Record<string, unknown>[] : undefined;
  if (conflictCases !== undefined) {
    const filtered = conflictCases.filter((entry) => {
      const claimRefs = Array.isArray(entry.claimRefs) ? entry.claimRefs as unknown[] : [];
      const evidenceRefs = Array.isArray(entry.evidenceRefs) ? entry.evidenceRefs as unknown[] : [];
      if (ctx.commitmentId !== null && claimRefs.includes(ctx.commitmentId)) return false;
      if (ctx.logicalId !== null && claimRefs.includes(ctx.logicalId)) return false;
      if (evidenceRefs.some((ref) => typeof ref === 'string' && ctx.removedEvidence.has(ref))) return false;
      const serialized = JSON.stringify(entry);
      if (ctx.commitmentId !== null && serialized.includes(ctx.commitmentId)) return false;
      if (ctx.logicalId !== null && serialized.includes(ctx.logicalId)) return false;
      return true;
    });
    if (filtered.length !== conflictCases.length) { changed = true; conflictCases = filtered; }
  }
  let worldExperiments = Array.isArray(extras.worldExperiments) ? extras.worldExperiments as Record<string, unknown>[] : undefined;
  if (worldExperiments !== undefined) {
    const filtered = worldExperiments.filter((entry) => {
      const refs = Array.isArray(entry.hypothesisRefs) ? entry.hypothesisRefs as unknown[] : [];
      if (ctx.commitmentId !== null && refs.includes(ctx.commitmentId)) return false;
      if (ctx.logicalId !== null && refs.includes(ctx.logicalId)) return false;
      const serialized = JSON.stringify(entry);
      for (const id of ctx.removedEvidence) if (serialized.includes(id)) return false;
      return true;
    });
    if (filtered.length !== worldExperiments.length) { changed = true; worldExperiments = filtered; }
  }
  if (!changed) return { changed: false, patch: {}, summaryPatch: {} };
  const patch: Record<string, unknown> = {};
  const summaryPatch: Record<string, number> = {};
  if (keptMemoryEntities !== undefined) patch.memoryEntities = keptMemoryEntities;
  if (entities !== undefined) { patch.entities = entities; summaryPatch.entities = entities.length; }
  if (entityAliases !== undefined) patch.entityAliases = entityAliases;
  if (conflictCases !== undefined) { patch.conflictCases = conflictCases; summaryPatch.conflictCases = conflictCases.length; }
  if (worldExperiments !== undefined) { patch.worldExperiments = worldExperiments; summaryPatch.worldExperiments = worldExperiments.length; }
  return { changed: true, patch, summaryPatch };
}

/** Rewrite one plugin-owned export/backup copy so a hard-deleted memory has no residual copy content. */
export function rewriteExportPayloadForDeletion(
  payload: MemoryExportPayload,
  commitmentId: string | null,
  deletedEvidenceIds: readonly string[],
): { readonly payload: MemoryExportPayload; readonly changed: boolean } {
  const removedEvidence = new Set(deletedEvidenceIds);
  let changed = false;
  const commitments: MemoryExportCommitment[] = [];
  for (const commitment of payload.commitments) {
    if (commitmentId !== null && commitment.id === commitmentId) { changed = true; continue; }
    let next = commitment;
    if (commitmentId !== null && next.supersedesId === commitmentId) { next = { ...next, supersedesId: undefined }; changed = true; }
    if (commitmentId !== null && next.supersededById === commitmentId) { next = { ...next, supersededById: undefined }; changed = true; }
    if (next.evidenceId !== undefined && removedEvidence.has(next.evidenceId)) { next = { ...next, evidenceId: undefined }; changed = true; }
    if (next.evidenceLinks.some((link) => removedEvidence.has(link.evidenceId))) {
      next = { ...next, evidenceLinks: next.evidenceLinks.filter((link) => !removedEvidence.has(link.evidenceId)) };
      changed = true;
    }
    if (next.derivation !== undefined) {
      const premiseIds = next.derivation.premiseIds.filter((id) => (commitmentId === null || id !== commitmentId) && !removedEvidence.has(id));
      if (premiseIds.length !== next.derivation.premiseIds.length) {
        next = { ...next, derivation: { ...next.derivation, premiseIds } };
        changed = true;
      }
    }
    commitments.push(next);
  }
  const evidence = payload.evidence.filter((entry) => !removedEvidence.has(entry.id));
  if (evidence.length !== payload.evidence.length) changed = true;
  const evidenceFragments = [...removedEvidence].filter((id) => id.length > 0);
  const revisions: MemoryExportRevision[] = [];
  for (const revision of payload.revisions) {
    if (commitmentId !== null && revision.commitmentId === commitmentId) { changed = true; continue; }
    const serialized = JSON.stringify([revision.snapshot ?? null, revision.details ?? null]);
    if ((commitmentId !== null && serialized.includes(commitmentId)) || evidenceFragments.some((id) => serialized.includes(id))) { changed = true; continue; }
    revisions.push(revision);
  }
  const relations = payload.relations.filter((relation) => {
    if (commitmentId !== null && (relation.fromId === commitmentId || relation.toId === commitmentId)) return false;
    if (evidenceFragments.some((id) => relation.fromId === 'evidence:' + id || relation.toId === 'evidence:' + id)) return false;
    return true;
  });
  if (relations.length !== payload.relations.length) changed = true;
  let memoryRecords = payload.memoryRecords;
  if (memoryRecords !== undefined) {
    const filtered = memoryRecords.filter((record) => !record.evidenceRefs.some((ref) => removedEvidence.has(ref.evidenceId)));
    if (filtered.length !== memoryRecords.length) { changed = true; memoryRecords = filtered; }
  }
  const extras = rewriteExportExtras(payload, { commitmentId, logicalId: null, removedEvidence });
  if (extras.changed) changed = true;
  if (!changed) return { payload, changed: false };
  const summary = {
    ...payload.summary,
    commitments: commitments.length,
    evidence: evidence.length,
    revisions: revisions.length,
    relations: relations.length,
    ...(memoryRecords === undefined ? {} : { memoryRecords: memoryRecords.length }),
    ...extras.summaryPatch,
  };
  return {
    payload: {
      ...payload, commitments, evidence, revisions, relations, ...extras.patch, summary,
      ...(memoryRecords === undefined ? {} : { memoryRecords }),
    },
    changed: true,
  };
}

/** Rewrite one plugin-owned export/backup copy so a hard-deleted MemoryRecord leaves no residual version. */
export function rewriteExportPayloadForRecordDeletion(
  payload: MemoryExportPayload,
  logicalId: string,
): { readonly payload: MemoryExportPayload; readonly changed: boolean } {
  if (payload === null || typeof payload !== 'object') return { payload, changed: false };
  const extras = rewriteExportExtras(payload, { commitmentId: null, logicalId, removedEvidence: new Set<string>() });
  let memoryRecords = payload.memoryRecords;
  let memoryChanged = false;
  if (Array.isArray(memoryRecords)) {
    const filtered = memoryRecords.filter((record) => record.logicalId !== logicalId);
    if (filtered.length !== memoryRecords.length) { memoryChanged = true; memoryRecords = filtered; }
  }
  if (!memoryChanged && !extras.changed) return { payload, changed: false };
  const summary = {
    ...payload.summary,
    ...(memoryRecords === undefined ? {} : { memoryRecords: memoryRecords.length }),
    ...extras.summaryPatch,
  };
  return {
    payload: {
      ...payload,
      ...(memoryRecords === undefined ? {} : { memoryRecords }),
      ...extras.patch,
      summary,
    },
    changed: true,
  };
}
