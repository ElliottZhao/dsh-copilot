import { createHash } from 'node:crypto';

import {
  MemoryError,
  type MemoryExportCopy,
  type MemoryExportCopyKind,
  type MemoryExportCopySummary,
  type MemoryExportPayload,
  type MemoryImportResult,
  TASK_EXPERIENCE_LAYER,
  TASK_EXPERIENCE_RECORD_TYPE,
} from './contracts.ts';

import type {
  ExportCopyRow,
} from './ledger.ts';

import { writeMemorySkillFile } from './skill-files.ts';
import {
  inferTaskExperienceSource, upsertTaskExperienceProvenance,
} from './procedural-skills-store.ts';
import { restoreSkillAutomationFromRecord as restoreSkillAutomation, restoreSkillVersionsFromExport } from './procedural-skills-service.ts';

import { buildExportPayload, validateImportPayload } from './portability.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import { insertImportedMemoryRecords } from './memory-record-store.ts';
import { normalizeEntityKey } from './entities-service.ts';

import {
  nowIso,
} from './service-utils.ts';

import type { MemoryServiceHost } from './memory-service-host.ts';

/** Extracted collaborator; behavior moved verbatim from MemoryService. */

export function exportCopySummary(host: MemoryServiceHost, row: ExportCopyRow): MemoryExportCopySummary {
  const fallback = {
    commitments: 0, evidence: 0, revisions: 0, relations: 0, taskExperiences: 0, memorySkills: 0,
    excludedSecretSensitivity: 0, excludedSecretLikeContent: 0,
  };
  let summary = fallback;
  try {
    const parsed: unknown = JSON.parse(row.summary_json);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      summary = {
        commitments: typeof record.commitments === 'number' ? record.commitments : 0,
        evidence: typeof record.evidence === 'number' ? record.evidence : 0,
        revisions: typeof record.revisions === 'number' ? record.revisions : 0,
        relations: typeof record.relations === 'number' ? record.relations : 0,
        taskExperiences: typeof record.taskExperiences === 'number' ? record.taskExperiences : 0,
        memorySkills: typeof record.memorySkills === 'number' ? record.memorySkills : 0,
        excludedSecretSensitivity: typeof record.excludedSecretSensitivity === 'number' ? record.excludedSecretSensitivity : 0,
        excludedSecretLikeContent: typeof record.excludedSecretLikeContent === 'number' ? record.excludedSecretLikeContent : 0,
        ...(typeof record.memoryRecords === 'number' ? { memoryRecords: record.memoryRecords } : {}),
      };
    }
  } catch { /* keep fallback summary */ }
  return {
    id: row.id,
    kind: row.kind === 'backup' ? 'backup' : 'export',
    createdAt: row.created_at,
    schemaVersion: Number(row.schema_version),
    sha256: row.sha256,
    size: Number(row.size),
    summary,
  };
}

export function exportCopy(host: MemoryServiceHost, row: ExportCopyRow): MemoryExportCopy {
  let payload: MemoryExportPayload;
  try {
    payload = JSON.parse(row.payload_json) as MemoryExportPayload;
  } catch {
    throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'stored export copy is unreadable');
  }
  return { ...exportCopySummary(host, row), payload };
}

export function storeExportCopy(host: MemoryServiceHost, kind: MemoryExportCopyKind): MemoryExportCopy {
  const ledger = host.requireLedger();
  const createdAt = nowIso(host.clock);
  const payload = buildExportPayload(ledger, createdAt);
  const payloadJson = JSON.stringify(payload);
  const id = host.newId(kind === 'backup' ? 'bkp' : 'exp');
  ledger.insertExportCopy({
    id,
    kind,
    schema_version: payload.schemaVersion,
    created_at: createdAt,
    sha256: createHash('sha256').update(payloadJson).digest('hex'),
    size: Buffer.byteLength(payloadJson, 'utf8'),
    summary_json: JSON.stringify(payload.summary),
    payload_json: payloadJson,
  });
  const row = ledger.getExportCopy(id);
  if (row === undefined) throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'export copy was not persisted');
  return exportCopy(host, row);
}

export async function exportMemories(host: MemoryServiceHost): Promise<MemoryExportPayload> {
  const ledger = host.requireLedger();
  return buildExportPayload(ledger, nowIso(host.clock));
}

export async function createExport(host: MemoryServiceHost): Promise<MemoryExportCopy> {
  return storeExportCopy(host, 'export');
}

export async function createLocalBackup(host: MemoryServiceHost): Promise<MemoryExportCopy> {
  return storeExportCopy(host, 'backup');
}

export async function listExportCopies(host: MemoryServiceHost): Promise<readonly MemoryExportCopySummary[]> {
  return host.requireLedger().listExportCopies().map((row) => exportCopySummary(host, row));
}

export async function getExportCopy(host: MemoryServiceHost, id: string): Promise<MemoryExportCopy | undefined> {
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) return undefined;
  const row = host.requireLedger().getExportCopy(id);
  return row === undefined ? undefined : exportCopy(host, row);
}

export async function deleteExportCopy(host: MemoryServiceHost, id: string): Promise<boolean> {
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) return false;
  return host.requireLedger().deleteExportCopy(id);
}

export async function importMemories(host: MemoryServiceHost, payload: unknown): Promise<MemoryImportResult> {
  const ledger = host.requireLedger();
  const db = getLedgerDatabase(ledger);
  const ids = (sql: string): Set<string> => {
    try { return new Set((db.prepare(sql).all() as unknown as { id: string }[]).map((row) => row.id)); } catch { return new Set(); }
  };
  const existing = {
    commitmentIds: new Set(ledger.listCommitments().map((row) => row.id)),
    evidenceIds: ids('SELECT id FROM evidence'),
    relationIds: ids('SELECT id FROM memory_relations'),
    taskExperienceIds: new Set(ledger.listTaskExperiences().map((row) => row.id)),
    skillIds: new Set(ledger.listSkills().map((row) => row.id)),
    skillNames: new Set(ledger.listSkills().map((row) => row.name)),
    recordLogicalIds: new Set((db.prepare('SELECT logical_id FROM memory_records').all() as unknown as { logical_id: string }[]).map((row) => row.logical_id)),
    recordVersionIds: new Set((db.prepare('SELECT version_id FROM memory_record_versions').all() as unknown as { version_id: string }[]).map((row) => row.version_id)),
    entityIds: ids('SELECT id FROM entities'),
    entityAliasIds: ids('SELECT id FROM entity_aliases'),
    memoryEntityIds: ids('SELECT id FROM memory_entities'),
    conflictCaseIds: ids('SELECT id FROM conflict_cases'),
    worldExperimentIds: ids('SELECT id FROM world_experiments'),
  };
  const validation = validateImportPayload(payload, existing, ledger.schemaVersion);
  if (!validation.ok) return { ok: false, code: validation.code, errors: validation.errors };
  const data = validation.data.payload;
  let imported = { commitments: 0, evidence: 0, revisions: 0, relations: 0, taskExperiences: 0, memorySkills: 0 };
  let importedMemoryRecords = 0;
  ledger.transaction(() => {
    // Forward references in supersedes chains are validated above; let the whole import settle before FK checks.
    db.exec('PRAGMA defer_foreign_keys = ON');
    const insertEvidence = db.prepare(
      'INSERT INTO evidence(id, scope_type, scope_id, source_kind, source_session_id, source_event_seq, source_message_id, source_ref, excerpt, content_hash, occurred_at, recorded_at, source_trust, sensitivity, retention_status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    for (const entry of data.evidence) {
      insertEvidence.run(
        entry.id, entry.scope.type, entry.scope.id, entry.sourceKind, entry.sourceSessionId ?? null,
        entry.sourceEventSeq ?? null, entry.sourceMessageId ?? null, entry.sourceRef, entry.excerpt,
        entry.contentHash, entry.occurredAt ?? null, entry.recordedAt, entry.sourceTrust, entry.sensitivity,
        entry.retentionStatus, entry.createdAt,
      );
    }
    const insertCommitment = db.prepare(
      'INSERT INTO commitments(id, kind, status, scope_type, scope_id, content, excerpt, content_hash, evidence_id, source_trust, policy_version, generator_version, confidence, entrenchment, salience, user_confirmed, valid_from, valid_to, asserted_at, recorded_at, updated_at, supersedes_id, superseded_by_id, reason, predicate, policy_id, sensitivity, retention_status, retention_policy, derivation_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    for (const entry of data.commitments) {
      insertCommitment.run(
        entry.id, entry.kind, entry.status, entry.scope.type, entry.scope.id, entry.content, entry.excerpt,
        entry.contentHash, entry.evidenceId ?? null, entry.sourceTrust, entry.policyVersion, entry.generatorVersion,
        entry.confidence ?? null, entry.entrenchment ?? null, entry.salience ?? null, entry.userConfirmed ? 1 : 0,
        entry.validFrom ?? null, entry.validTo ?? null, entry.assertedAt, entry.recordedAt, entry.updatedAt,
        entry.supersedesId ?? null, entry.supersededById ?? null, entry.reason ?? null, entry.predicate ?? null,
        entry.policyId ?? null, entry.sensitivity, entry.retentionStatus, entry.retentionPolicy ?? null,
        entry.derivation === undefined ? null : JSON.stringify(entry.derivation),
      );
    }
    for (const entry of data.commitments) {
      for (const link of entry.evidenceLinks) {
        ledger.insertCommitmentEvidence(entry.id, link.evidenceId, link.relation, link.linkedAt);
      }
    }
    for (const entry of data.revisions) {
      ledger.insertRevision({
        commitment_id: entry.commitmentId,
        revision: entry.revision,
        from_status: entry.fromStatus,
        to_status: entry.toStatus,
        reason: entry.reason,
        actor: entry.actor,
        policy_version: entry.policyVersion,
        generator_version: entry.generatorVersion,
        at: entry.at,
        snapshot_json: entry.snapshot === undefined ? '{}' : JSON.stringify(entry.snapshot),
        policy_id: entry.policyId ?? null,
        decision_code: entry.decisionCode ?? null,
        details_json: entry.details === undefined ? null : JSON.stringify(entry.details),
      });
    }
    const insertRelation = db.prepare(
      'INSERT INTO memory_relations(id, from_id, relation, to_id, weight, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    for (const entry of data.relations) {
      insertRelation.run(entry.id, entry.fromId, entry.relation, entry.toId, entry.weight, entry.createdAt);
    }
    for (const entry of data.taskExperiences) {
      ledger.insertTaskExperience({
        id: entry.id, record_type: TASK_EXPERIENCE_RECORD_TYPE, layer: TASK_EXPERIENCE_LAYER, status: entry.status,
        task_id: entry.taskId, project_id: entry.projectId ?? null, child_session_id: entry.childSessionId, run_id: entry.runId,
        provider: entry.provider, parent_session_id: entry.parentSessionId, root_session_id: entry.rootSessionId,
        root_turn: entry.rootTurn, depth: entry.depth, stop_reason: entry.stopReason, outcome: entry.outcome,
        result_summary: entry.resultSummary, validated_findings_json: JSON.stringify(entry.validatedFindings),
        failure_modes_json: JSON.stringify(entry.failureModes), lessons_json: JSON.stringify(entry.lessons),
        evidence_refs_json: JSON.stringify(entry.evidenceRefs), lineage_json: JSON.stringify(entry.lineage),
        promotion_method: entry.promotionMethod ?? null, promoted_commitment_id: entry.promotedCommitmentId ?? null,
        promoted_at: entry.promotedAt ?? null, started_at: entry.startedAt, ended_at: entry.endedAt,
        recorded_at: entry.recordedAt, updated_at: entry.updatedAt,
      });
      const inferredSource = inferTaskExperienceSource(entry.provider);
      const sourceKind = entry.sourceKind ?? inferredSource;
      upsertTaskExperienceProvenance(ledger, {
        taskExperienceId: entry.id, sourceKind, trusted: entry.trusted ?? (sourceKind === 'main_agent' || sourceKind === 'local_subagent'),
        intent: '', outcomeClass: entry.outcomeClass ?? (entry.outcome === 'success' ? 'completed_unverified' : 'failed'),
        verificationRunIds: Array.isArray(entry.verificationRunIds) ? entry.verificationRunIds.filter((value): value is string => typeof value === 'string').slice(0, 32) : [],
        now: entry.recordedAt,
      });
    }
    for (const entry of data.memorySkills) {
      ledger.insertSkill({
        id: entry.id, name: entry.name, description: entry.description, content: entry.content, status: entry.status,
        version: entry.version, revision: entry.revision,
        disable_model_invocation: entry.disableModelInvocation ? 1 : 0,
        source_kind: entry.source.kind, source_task_experience_id: entry.source.taskExperienceId ?? null,
        source_metadata_json: JSON.stringify(entry.source), scope_type: entry.scope.type, scope_id: entry.scope.id,
        scope_label: entry.scope.label, file_path: null, created_at: entry.createdAt, updated_at: entry.updatedAt,
        confirmed_at: entry.confirmedAt ?? null, rejected_at: entry.rejectedAt ?? null,
        retracted_at: entry.retractedAt ?? null, reason: entry.reason ?? null,
      });
      for (const audit of entry.audit) {
        ledger.insertSkillAudit({
          skill_id: entry.id, revision: audit.revision, version: audit.version, action: audit.action,
          from_status: audit.fromStatus, to_status: audit.toStatus, actor: audit.actor, reason: audit.reason, at: audit.at,
          snapshot_json: JSON.stringify({ id: entry.id, name: entry.name, status: audit.toStatus, revision: audit.revision, version: audit.version }),
        });
      }
      if (entry.automation !== undefined) restoreSkillAutomation(host, entry);
    }
    restoreSkillVersionsFromExport(host, data.memorySkills.flatMap((entry) => entry.versionHistory ?? []));
    importedMemoryRecords = insertImportedMemoryRecords(db, data.memoryRecords ?? []);
    insertImportedTeamArtifacts(db, data);
    const importedExtras = insertImportedExtras(db, data as unknown as Record<string, readonly unknown[] | undefined>);
    imported = {
      commitments: data.commitments.length,
      evidence: data.evidence.length,
      revisions: data.revisions.length,
      relations: data.relations.length,
      taskExperiences: data.taskExperiences.length,
      memorySkills: data.memorySkills.length,
      ...importedExtras,
    };
  });
  if (host.skillsDir !== undefined) {
    for (const entry of data.memorySkills) {
      if (entry.status !== 'active') continue;
      try {
        const written = writeMemorySkillFile(host.skillsDir, {
          name: entry.name, description: entry.description, content: entry.content,
          disableModelInvocation: entry.disableModelInvocation, version: entry.version, revision: entry.revision,
          scope: entry.scope, source: entry.source,
          ...(entry.automation === undefined ? {} : { trustTier: entry.automation.trustTier, lifecycle: entry.automation.lifecycle }),
          ...(entry.automation?.ruleLogicalId === undefined ? {} : { ruleLogicalId: entry.automation.ruleLogicalId }),
        });
        const row = ledger.getSkillById(entry.id);
        if (row !== undefined) ledger.updateSkill({ ...row, file_path: written.filePath });
      } catch { /* imported skill state stays audited; files are derived and optional */ }
    }
    try { host.invalidateSkills?.(); } catch { /* host registration already disposed */ }
  }
  try { host.retrieval?.syncIfNeeded(); } catch { host.addDegraded('fts-unavailable'); }
  host.scheduleRetrievalSync();
  return {
    ok: true,
    code: 'MEMORY_IMPORT_OK',
    imported: importedMemoryRecords > 0 ? { ...imported, memoryRecords: importedMemoryRecords } : imported,
    schemaVersion: ledger.schemaVersion,
    sourceSchemaVersion: validation.data.sourceSchemaVersion,
  };
}


/** T16 P1: restore exported team spaces, membership, audit, metadata-only MediaRefs and content-free webhooks. */
function insertImportedTeamArtifacts(db: ReturnType<typeof getLedgerDatabase>, data: MemoryExportPayload): void {
  const idFor = (prefix: string, seed: string): string => prefix + '_' + createHash('sha256').update(seed).digest('hex').slice(0, 24);
  const ownerBySpace = new Map<string, string>();
  for (const space of data.memorySpaces ?? []) {
    ownerBySpace.set(space.id, space.ownerId);
    db.prepare('INSERT OR IGNORE INTO memory_spaces(id, space_type, owner_id, name, created_at, updated_at, sensitivity, retention_policy) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(space.id, space.type, space.ownerId, space.name, space.createdAt, space.updatedAt, 'normal', 'state');
  }
  for (const member of data.spaceMembers ?? []) {
    db.prepare('INSERT OR IGNORE INTO memory_space_members(id, space_id, principal_type, principal_id, role, created_at, revoked_at, granted_by, updated_at, sensitivity, retention_policy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(idFor('spmem', member.spaceId + '|' + member.principalType + '|' + member.principalId), member.spaceId, member.principalType, member.principalId, member.role, member.createdAt, member.revokedAt, ownerBySpace.get(member.spaceId) ?? 'owner', member.revokedAt ?? member.createdAt, 'normal', 'state');
  }
  for (const entry of data.memorySpaceAudit ?? []) {
    db.prepare('INSERT OR IGNORE INTO memory_space_audit(id, space_id, actor, action, target_principal_type, target_principal_id, detail_json, created_at, sensitivity, retention_policy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(entry.id, entry.spaceId, entry.actor, entry.action, entry.targetPrincipalType ?? null, entry.targetPrincipalId ?? null, JSON.stringify(entry.detail ?? {}), entry.createdAt, 'normal', 'indefinite');
  }
  for (const ref of data.mediaRefs ?? []) {
    db.prepare('INSERT OR IGNORE INTO media_refs(id, media_id, evidence_id, envelope_id, kind, locator, content_hash, mime, language, time_range_json, transcript_ref, scope_type, scope_id, created_at, updated_at, sensitivity, retention_policy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(idFor('mref', ref.mediaId + '|' + (ref.evidenceId ?? '')), ref.mediaId, ref.evidenceId ?? null, ref.envelopeId ?? null, ref.kind, ref.locator, ref.contentHash, ref.mime, ref.language, ref.timeRange === null || ref.timeRange === undefined ? null : JSON.stringify(ref.timeRange), ref.transcriptRef ?? null, ref.scope?.type ?? 'user', ref.scope?.id ?? 'owner', data.exportedAt, data.exportedAt, 'normal', 'evidence-30d');
  }
  for (const webhook of data.memoryWebhooks ?? []) {
    db.prepare('INSERT OR IGNORE INTO memory_webhooks(id, url, events_json, active, created_by, created_at, updated_at, sensitivity, retention_policy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(webhook.id, webhook.url, JSON.stringify(webhook.events), webhook.active ? 1 : 0, 'import', webhook.createdAt, webhook.updatedAt, 'normal', 'state');
  }
}

/** T17: restore the whitelisted T11 metadata arrays with original ids so export->import is a round-trip. */
function insertImportedExtras(db: ReturnType<typeof getLedgerDatabase>, data: Record<string, readonly unknown[] | undefined>): {
  entities?: number; entityAliases?: number; memoryEntities?: number; conflictCases?: number; worldExperiments?: number;
} {
  const out: { entities?: number; entityAliases?: number; memoryEntities?: number; conflictCases?: number; worldExperiments?: number } = {};
  const str = (value: unknown, fallback = ''): string => typeof value === 'string' ? value : fallback;
  const num = (value: unknown, fallback = 0): number => typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  const nullable = (value: unknown): string | null => typeof value === 'string' ? value : null;
  const insertEntity = db.prepare('INSERT INTO entities(id, scope_type, scope_id, task_id, canonical_name, canonical_key, entity_type, language, evidence_ids_json, mention_count, merged_into_entity_id, merged_at, sensitivity, retention_policy, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  let count = 0;
  for (const raw of data.entities ?? []) {
    const entry = raw as Record<string, unknown>; const scope = entry.scope as { type: string; id: string };
    const name = str(entry.canonicalName);
    insertEntity.run(str(entry.id), scope.type, scope.id, null, name, normalizeEntityKey(name), str(entry.entityType, 'unknown'), str(entry.language, 'und'), JSON.stringify(Array.isArray(entry.evidenceIds) ? entry.evidenceIds : []), num(entry.mentionCount, 1), nullable(entry.mergedIntoEntityId), nullable(entry.mergedAt), 'normal', str(entry.retentionPolicy, 'evidence-30d'), str(entry.createdAt), str(entry.updatedAt));
    count += 1;
  }
  if (count > 0) out.entities = count;
  const insertAlias = db.prepare('INSERT INTO entity_aliases(id, entity_id, scope_type, scope_id, alias, alias_key, language, source, evidence_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  count = 0;
  for (const raw of data.entityAliases ?? []) {
    const entry = raw as Record<string, unknown>; const scope = entry.scope as { type: string; id: string };
    insertAlias.run(str(entry.id), str(entry.entityId), scope.type, scope.id, str(entry.alias), str(entry.aliasKey), str(entry.language, 'und'), str(entry.source, 'extracted'), nullable(entry.evidenceId), str(entry.createdAt));
    count += 1;
  }
  if (count > 0) out.entityAliases = count;
  const insertMemoryEntity = db.prepare('INSERT INTO memory_entities(id, scope_type, scope_id, entity_id, memory_kind, memory_id, memory_version_id, mention_text, evidence_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  count = 0;
  for (const raw of data.memoryEntities ?? []) {
    const entry = raw as Record<string, unknown>; const scope = entry.scope as { type: string; id: string };
    insertMemoryEntity.run(str(entry.id), scope.type, scope.id, str(entry.entityId), str(entry.memoryKind), str(entry.memoryId), nullable(entry.memoryVersionId), nullable(entry.mentionText), nullable(entry.evidenceId), str(entry.createdAt));
    count += 1;
  }
  if (count > 0) out.memoryEntities = count;
  const insertConflict = db.prepare('INSERT INTO conflict_cases(id, scope_type, scope_id, task_id, type, claim_refs_json, evidence_refs_json, authority_classes_json, relation, outcome, policy_version, resolution_json, residual_risk, experiment_ref, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  count = 0;
  for (const raw of data.conflictCases ?? []) {
    const entry = raw as Record<string, unknown>; const scope = entry.scope as { type: string; id: string };
    insertConflict.run(str(entry.id), scope.type, scope.id, nullable(entry.taskId), str(entry.type), JSON.stringify(Array.isArray(entry.claimRefs) ? entry.claimRefs : []), JSON.stringify(Array.isArray(entry.evidenceRefs) ? entry.evidenceRefs : []), JSON.stringify(Array.isArray(entry.authorityClasses) ? entry.authorityClasses : []), str(entry.relation), str(entry.outcome), str(entry.policyVersion), JSON.stringify(entry.resolution ?? {}), str(entry.residualRisk), nullable(entry.experimentRef), str(entry.createdBy, 'policy_engine'), str(entry.createdAt));
    count += 1;
  }
  if (count > 0) out.conflictCases = count;
  const insertExperiment = db.prepare('INSERT INTO world_experiments(id, scope_type, scope_id, task_id, hypothesis_refs_json, discriminating_test, allowed_command_id, expected_if_true, expected_if_false, budget_json, runs_used, tokens_used, status, verification_run_ids_json, result_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  count = 0;
  for (const raw of data.worldExperiments ?? []) {
    const entry = raw as Record<string, unknown>; const scope = entry.scope as { type: string; id: string };
    insertExperiment.run(str(entry.id), scope.type, scope.id, nullable(entry.taskId), JSON.stringify(Array.isArray(entry.hypothesisRefs) ? entry.hypothesisRefs : []), str(entry.discriminatingTest), str(entry.allowedCommandId), nullable(entry.expectedIfTrue), nullable(entry.expectedIfFalse), JSON.stringify(entry.budget ?? {}), num(entry.runsUsed), nullable(entry.tokensUsed) === null && typeof entry.tokensUsed !== 'number' ? null : num(entry.tokensUsed), str(entry.status, 'planned'), JSON.stringify(Array.isArray(entry.verificationRunIds) ? entry.verificationRunIds : []), entry.result === null || entry.result === undefined ? null : JSON.stringify(entry.result), str(entry.createdAt), str(entry.updatedAt));
    count += 1;
  }
  if (count > 0) out.worldExperiments = count;
  return out;
}

export async function importMemoriesJson(host: MemoryServiceHost, json: string): Promise<MemoryImportResult> {
  if (typeof json !== 'string' || json.length === 0 || json.length > 50_000_000) {
    return { ok: false, code: 'MEMORY_IMPORT_INVALID', errors: [{ path: '$', code: 'invalid-json', message: 'import payload must be a bounded JSON string' }] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { ok: false, code: 'MEMORY_IMPORT_INVALID', errors: [{ path: '$', code: 'invalid-json', message: 'import payload is not valid JSON' }] };
  }
  return importMemories(host, parsed);
}
