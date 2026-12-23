/** Transactional hard delete cascade: ledger rows, revisions, evidence, indexes and plugin-owned copies. */
import { createHash, randomUUID } from 'node:crypto';
import type { MemoryDeletionCounts, MemoryEnvelopeForgetCounts, MemoryExportPayload } from './contracts.ts';
import type { CommitmentRow, MemoryLedger } from './ledger.ts';
import { rewriteExportPayloadForDeletion } from './portability.ts';
import type { RetrievalIndex } from './retrieval.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import type { SqliteDatabase } from './sqlite-backend.ts';
import { countMemoryRecordEvidenceReferences, purgeMemoryRecordsForEvidence } from './memory-record-service.ts';
import { purgeConflictCasesReferencing, purgeMemoryEntitiesForMemory } from './entities-service.ts';
import { purgeWorldExperimentsForMemory } from './world-experiment-service.ts';
import { deleteMediaRefsForEvidence, deleteMediaRefsForEnvelope } from './media-ref-service.ts';

function parseDeletionJsonArray(value: unknown): unknown[] {
  if (typeof value !== 'string' || value.length === 0) return [];
  try { const parsed: unknown = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
}

/** T17: legacy commitment/envelope hard delete must also stale/remove v10 derived rows referencing the source. */
function scrubComplianceDerivedForDeletion(
  db: SqliteDatabase, commitmentId: string | null, evidenceIds: readonly string[], now: string,
): { readonly observationsStale: number; readonly pagesStale: number; readonly worldPredictions: number; readonly worldRules: number } {
  const evidenceSet = new Set(evidenceIds);
  let observationsStale = 0; let pagesStale = 0; let worldPredictions = 0; let worldRules = 0;
  const hasEvidence = (json: unknown): boolean => parseDeletionJsonArray(json).some((id) => typeof id === 'string' && evidenceSet.has(id));
  try {
    const rows = db.prepare('SELECT id, evidence_ids_json, contradiction_evidence_ids_json, quote_refs_json, stale FROM observations').all() as unknown as { id: string; evidence_ids_json: string; contradiction_evidence_ids_json: string; quote_refs_json: string; stale: number }[];
    for (const row of rows) {
      if (row.stale === 1) continue;
      const quoteHit = parseDeletionJsonArray(row.quote_refs_json).some((entry) => entry !== null && typeof entry === 'object' && evidenceSet.has(String((entry as { evidenceId?: unknown }).evidenceId)));
      // Observation rows remain as stale derived metadata; content tied to the deleted source is cleared.
      if (hasEvidence(row.evidence_ids_json) || hasEvidence(row.contradiction_evidence_ids_json) || quoteHit) {
        observationsStale += Number((db.prepare("UPDATE observations SET stale = 1, stale_reason = COALESCE(stale_reason, 'source_deleted'), statement = '', quote_refs_json = '[]', updated_at = ? WHERE id = ?").run(now, row.id) as { changes?: number | bigint }).changes ?? 0);
      }
    }
  } catch { /* optional table */ }
  try {
    const rows = db.prepare('SELECT id, citations_json, stale FROM pages').all() as unknown as { id: string; citations_json: string; stale: number }[];
    for (const row of rows) {
      if (row.stale === 1) continue;
      const hit = parseDeletionJsonArray(row.citations_json).some((entry) => {
        if (entry === null || typeof entry !== 'object') return false;
        const citation = entry as { memoryId?: unknown; versionId?: unknown };
        return (commitmentId !== null && (citation.memoryId === commitmentId || citation.versionId === commitmentId)) || evidenceSet.has(String(citation.versionId ?? ''));
      });
      if (hit) pagesStale += Number((db.prepare("UPDATE pages SET stale = 1, stale_reason = COALESCE(stale_reason, 'source_deleted'), updated_at = ? WHERE id = ?").run(now, row.id) as { changes?: number | bigint }).changes ?? 0);
    }
  } catch { /* optional table */ }
  try {
    const rows = db.prepare('SELECT id, rule_refs_json, hypothesis_refs_json, state_refs_json, evidence_refs_json, outcome_ref FROM world_predictions').all() as unknown as { id: string; rule_refs_json: string; hypothesis_refs_json: string; state_refs_json: string; evidence_refs_json: string; outcome_ref: string | null }[];
    for (const row of rows) {
      const refsHit = commitmentId !== null && [row.rule_refs_json, row.hypothesis_refs_json, row.state_refs_json, row.outcome_ref].some((value) => typeof value === 'string' && value.includes(commitmentId));
      if (refsHit || hasEvidence(row.evidence_refs_json)) worldPredictions += Number((db.prepare('DELETE FROM world_predictions WHERE id = ?').run(row.id) as { changes?: number | bigint }).changes ?? 0);
    }
  } catch { /* optional table */ }
  try {
    const rows = db.prepare('SELECT id, logical_id, evidence_refs_json FROM world_rules').all() as unknown as { id: string; logical_id: string; evidence_refs_json: string }[];
    for (const row of rows) {
      if ((commitmentId !== null && row.logical_id === commitmentId) || hasEvidence(row.evidence_refs_json)) worldRules += Number((db.prepare('DELETE FROM world_rules WHERE id = ?').run(row.id) as { changes?: number | bigint }).changes ?? 0);
    }
  } catch { /* optional table */ }
  return { observationsStale, pagesStale, worldPredictions, worldRules };
}

export interface PurgeCommitmentOptions {
  readonly actor: string;
  readonly reasonCode: string;
  readonly now: string;
  /** Optional deterministic audit id from the service's injected id source. */
  readonly auditId?: string | undefined;
}

export interface PurgeCommitmentOutcome {
  readonly auditId: string;
  readonly counts: MemoryDeletionCounts;
  readonly warnings: string[];
  readonly deletedEvidenceIds: string[];
}

export interface PurgeEnvelopeOutcome {
  readonly removed: boolean;
  readonly blocked: boolean;
  readonly counts: MemoryEnvelopeForgetCounts;
  readonly warnings: string[];
  readonly referencedEvidenceCount: number;
}

/** Stale reason for an envelope whose snapshot is no longer intact after a cascade block deletion. */
const FORGOTTEN_EVIDENCE_STALE_REASON = 'evidence_forgotten';

function rewritePluginExportCopies(
  ledger: MemoryLedger,
  commitmentId: string | null,
  deletedEvidenceIds: readonly string[],
): { readonly rewritten: number; readonly deleted: number } {
  let exportCopiesRewritten = 0;
  let exportCopiesDeleted = 0;
  for (const copy of ledger.listExportCopies()) {
    let parsed: MemoryExportPayload;
    try {
      parsed = JSON.parse(copy.payload_json) as MemoryExportPayload;
    } catch {
      ledger.deleteExportCopy(copy.id);
      exportCopiesDeleted += 1;
      continue;
    }
    let result: { payload: MemoryExportPayload; changed: boolean };
    try {
      result = rewriteExportPayloadForDeletion(parsed, commitmentId, deletedEvidenceIds);
    } catch {
      ledger.deleteExportCopy(copy.id);
      exportCopiesDeleted += 1;
      continue;
    }
    if (!result.changed) continue;
    const payloadJson = JSON.stringify(result.payload);
    const sha256 = createHash('sha256').update(payloadJson).digest('hex');
    const size = Buffer.byteLength(payloadJson, 'utf8');
    ledger.updateExportCopy(copy.id, sha256, size, JSON.stringify(result.payload.summary), payloadJson);
    exportCopiesRewritten += 1;
  }
  return { rewritten: exportCopiesRewritten, deleted: exportCopiesDeleted };
}

function parseCounts(value: string): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof entry === 'number' && Number.isFinite(entry)) out[key] = entry;
    }
    return out;
  } catch {
    return {};
  }
}

export { parseCounts };

/**
 * Remove references surviving commitments or their revision snapshots still hold to a hard-deleted
 * commitment and/or evidence set. Runs inside the caller's deletion transaction; malformed
 * derivation JSON is left untouched rather than rewritten.
 */
function scrubRemovedReferences(
  db: SqliteDatabase,
  removedCommitmentId: string | null,
  removedEvidenceIds: readonly string[],
): { readonly clearedPremiseLinks: number; readonly removedRevisions: number } {
  const evidenceFragments = removedEvidenceIds.filter((id) => id.length > 0);
  const evidenceSet = new Set(evidenceFragments);
  let clearedPremiseLinks = 0;
  const commitments = removedCommitmentId === null
    ? db.prepare('SELECT id, derivation_json FROM commitments').all()
    : db.prepare('SELECT id, derivation_json FROM commitments WHERE id <> ?').all(removedCommitmentId);
  for (const other of commitments as unknown as { id: string; derivation_json: string | null }[]) {
    if (other.derivation_json === null) continue;
    try {
      const parsed: unknown = JSON.parse(other.derivation_json);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const record = parsed as Record<string, unknown>;
      if (!Array.isArray(record.premiseIds)) continue;
      const next = record.premiseIds.filter((id): id is string =>
        typeof id === 'string' && id !== removedCommitmentId && !evidenceSet.has(id));
      if (next.length !== record.premiseIds.length) {
        db.prepare('UPDATE commitments SET derivation_json = ? WHERE id = ?')
          .run(JSON.stringify({ ...record, premiseIds: next }), other.id);
        clearedPremiseLinks += record.premiseIds.length - next.length;
      }
    } catch { /* keep the original malformed derivation untouched */ }
  }

  let removedRevisions = 0;
  const revisions = removedCommitmentId === null
    ? db.prepare('SELECT id, snapshot_json, details_json FROM commitment_revisions').all()
    : db.prepare('SELECT id, snapshot_json, details_json FROM commitment_revisions WHERE commitment_id <> ?').all(removedCommitmentId);
  for (const revision of revisions as unknown as { id: number; snapshot_json: string; details_json: string | null }[]) {
    const serialized = String(revision.snapshot_json ?? '') + '\n' + String(revision.details_json ?? '');
    const mentionsCommitment = removedCommitmentId !== null && serialized.includes(removedCommitmentId);
    if (mentionsCommitment || evidenceFragments.some((id) => serialized.includes(id))) {
      db.prepare('DELETE FROM commitment_revisions WHERE id = ?').run(revision.id);
      removedRevisions += 1;
    }
  }
  return { clearedPremiseLinks, removedRevisions };
}

/**
 * Delete one commitment and everything the plugin owns for it in ONE transaction: evidence rows that
 * no surviving commitment references, revision snapshots, FTS5 rows, vec0 rows + vector metadata,
 * typed graph edges, explicit relations, related audit references and plugin-owned export/backup
 * copies. Only a numeric, contentless deletion audit row is left behind.
 */
export function purgeCommitment(
  ledger: MemoryLedger,
  retrieval: RetrievalIndex | undefined,
  row: CommitmentRow,
  options: PurgeCommitmentOptions,
): PurgeCommitmentOutcome {
  const db = getLedgerDatabase(ledger);
  const warnings: string[] = [];
  let counts: MemoryDeletionCounts = {
    commitments: 0, evidence: 0, revisions: 0, commitmentEvidence: 0, otherRevisionsRemoved: 0,
    clearedReferences: 0, fts: 0, vectorEntries: 0, vectorRows: 0, graphEdges: 0, relations: 0,
    exportCopiesRewritten: 0, exportCopiesDeleted: 0, envelopeBlocks: 0, envelopes: 0,
  };
  const deletedEvidenceIds: string[] = [];
  const auditId = options.auditId ?? 'del_' + randomUUID();
  ledger.transaction(() => {
    const linked = new Set<string>();
    if (row.evidence_id !== null) linked.add(row.evidence_id);
    const linkedRows = db.prepare('SELECT evidence_id FROM commitment_evidence WHERE commitment_id = ?')
      .all(row.id) as unknown as { evidence_id: string }[];
    for (const entry of linkedRows) linked.add(entry.evidence_id);

    // Evidence is deleted only when no surviving commitment still references it.
    const referencedElsewhere = new Set<string>();
    const directRefs = db.prepare('SELECT evidence_id FROM commitments WHERE id <> ? AND evidence_id IS NOT NULL')
      .all(row.id) as unknown as { evidence_id: string }[];
    for (const entry of directRefs) referencedElsewhere.add(entry.evidence_id);
    const linkRefs = db.prepare('SELECT evidence_id FROM commitment_evidence WHERE commitment_id <> ?')
      .all(row.id) as unknown as { evidence_id: string }[];
    for (const entry of linkRefs) referencedElsewhere.add(entry.evidence_id);
    for (const evidenceId of linked) {
      if (!referencedElsewhere.has(evidenceId)) deletedEvidenceIds.push(evidenceId);
    }

    // Envelope blocks own their evidence (foreign key). Remove the blocks of evidence that is
    // really gone, then drop an envelope only when it has no remaining block. A surviving
    // envelope has lost part of its source snapshot, so it is marked stale and can no longer
    // satisfy snapshot deduplication: re-ingesting the full source must create a new version.
    // Shared evidence was excluded above, so its block and still-referenced siblings survive.
    let envelopeBlocks = 0;
    let envelopes = 0;
    const affectedEnvelopes = new Set<string>();
    for (const evidenceId of deletedEvidenceIds) {
      for (const block of ledger.listEnvelopeBlocksByEvidence(evidenceId)) {
        if (ledger.deleteEnvelopeBlock(block.id)) {
          envelopeBlocks += 1;
          affectedEnvelopes.add(block.envelope_id);
        }
      }
    }

    // Context-rich records lose their evidence basis when that evidence is hard-deleted; the
    // whole logical record and all immutable versions cascade in the same transaction.
    const purgedRecords = deletedEvidenceIds.length === 0
      ? { records: 0, versions: 0 }
      : purgeMemoryRecordsForEvidence(db, deletedEvidenceIds, options.now);
    for (const envelopeId of affectedEnvelopes) {
      if (ledger.listEnvelopeBlocks(envelopeId).length === 0) {
        if (ledger.deleteEnvelope(envelopeId)) envelopes += 1;
      } else {
        ledger.markEnvelopeStale(envelopeId, FORGOTTEN_EVIDENCE_STALE_REASON, options.now);
      }
    }

    // Other commitments must not keep dangling supersedes links or premise references to the deleted id.
    let clearedReferences = Number(db.prepare('UPDATE commitments SET supersedes_id = NULL WHERE supersedes_id = ?').run(row.id).changes);
    clearedReferences += Number(db.prepare('UPDATE commitments SET superseded_by_id = NULL WHERE superseded_by_id = ?').run(row.id).changes);
    // Other commitments and their revision snapshots must not embed the deleted commitment/evidence.
    const scrubbed = scrubRemovedReferences(db, row.id, deletedEvidenceIds);
    clearedReferences += scrubbed.clearedPremiseLinks;
    const otherRevisionsRemoved = scrubbed.removedRevisions;

    // Derived indexes inside the same transaction (nested ledger.transaction calls become savepoints).
    let fts = 0;
    let vectorEntries = 0;
    let vectorRows = 0;
    let graphEdges = 0;
    let relations = 0;
    if (retrieval !== undefined) {
      const derived = retrieval.purgeCommitment(row.id, deletedEvidenceIds);
      fts = derived.fts;
      vectorEntries = derived.vectorEntries;
      vectorRows = derived.vectorRows;
      graphEdges = derived.graphEdges;
      relations = derived.relations;
      warnings.push(...derived.warnings);
    } else {
      try { fts = Number(db.prepare('DELETE FROM commitment_fts WHERE commitment_id = ?').run(row.id).changes); } catch { warnings.push('fts-purge-unavailable'); }
      try { vectorEntries = Number(db.prepare('DELETE FROM vector_entries WHERE commitment_id = ?').run(row.id).changes); } catch { /* derived table absent */ }
      try {
        graphEdges = Number(db.prepare('DELETE FROM graph_edges WHERE src_id = ? OR dst_id = ?').run(row.id, row.id).changes);
        relations = Number(db.prepare('DELETE FROM memory_relations WHERE from_id = ? OR to_id = ?').run(row.id, row.id).changes);
      } catch { warnings.push('graph-purge-unavailable'); }
    }

    // T11: entity mentions/aliases/entities and conflict cases/world experiments tied to the deleted memory.
    const entityPurge = purgeMemoryEntitiesForMemory(db, 'commitment', row.id, deletedEvidenceIds);
    const conflictCases = purgeConflictCasesReferencing(db, [row.id], deletedEvidenceIds);
    const worldExperiments = purgeWorldExperimentsForMemory(db, row.id, deletedEvidenceIds);
    const complianceDerived = scrubComplianceDerivedForDeletion(db, row.id, deletedEvidenceIds, options.now);
    const commitmentEvidence = Number(db.prepare('DELETE FROM commitment_evidence WHERE commitment_id = ?').run(row.id).changes);
    // Consolidation artifacts are derived summaries that may synthesize deleted content; purge all
    // of them on any hard delete so no residual derived-text copy survives. They rebuild on compaction.
    ledger.clearConsolidationArtifacts();
    const revisions = Number(db.prepare('DELETE FROM commitment_revisions WHERE commitment_id = ?').run(row.id).changes);
    const commitments = Number(db.prepare('DELETE FROM commitments WHERE id = ?').run(row.id).changes);
    try { db.prepare('DELETE FROM legacy_record_bridge WHERE commitment_id = ?').run(row.id); } catch { /* bridge table absent */ }
    let evidence = 0;
    const mediaRefs = deleteMediaRefsForEvidence(db, deletedEvidenceIds);
    for (const evidenceId of deletedEvidenceIds) {
      // Defensive: remove any lingering link rows before the evidence row.
      db.prepare('DELETE FROM commitment_evidence WHERE evidence_id = ?').run(evidenceId);
      evidence += Number(db.prepare('DELETE FROM evidence WHERE id = ?').run(evidenceId).changes);
    }
    try { db.prepare('UPDATE task_experiences SET promoted_commitment_id = NULL WHERE promoted_commitment_id = ?').run(row.id); } catch { /* optional table */ }

    // The purge removed derived graph edges and invalidated graph_meta; refresh the derived
    // views now that the authoritative rows are gone so a read-only consistency check directly
    // after a committed delete does not report stale graph state (or rebuild deleted rows).
    try { retrieval?.syncIfNeeded(); } catch { warnings.push('derived-resync-failed'); }

    // Rewrite/delete every plugin-owned export and backup copy that mentioned the deleted memory.
    const { rewritten: exportCopiesRewritten, deleted: exportCopiesDeleted } =
      rewritePluginExportCopies(ledger, row.id, deletedEvidenceIds);

    counts = {
      commitments, evidence, revisions, commitmentEvidence, otherRevisionsRemoved, clearedReferences,
      fts, vectorEntries, vectorRows, graphEdges, relations, exportCopiesRewritten, exportCopiesDeleted,
      envelopeBlocks, envelopes,
      ...(purgedRecords.records > 0 ? { memoryRecords: purgedRecords.records, memoryRecordVersions: purgedRecords.versions } : {}),
      ...(entityPurge.mentions > 0 ? { entityMentions: entityPurge.mentions } : {}),
      ...(entityPurge.entities > 0 ? { entities: entityPurge.entities } : {}),
      ...(entityPurge.aliases > 0 ? { entityAliases: entityPurge.aliases } : {}),
      ...(conflictCases > 0 ? { conflictCases } : {}),
      ...(worldExperiments > 0 ? { worldExperiments } : {}),
      ...(complianceDerived.worldPredictions > 0 ? { worldPredictions: complianceDerived.worldPredictions } : {}),
      ...(complianceDerived.worldRules > 0 ? { worldRules: complianceDerived.worldRules } : {}),
      ...(complianceDerived.observationsStale > 0 ? { observationsStale: complianceDerived.observationsStale } : {}),
      ...(complianceDerived.pagesStale > 0 ? { pagesStale: complianceDerived.pagesStale } : {}),
      ...(mediaRefs > 0 ? { mediaRefs } : {}),
    };

    ledger.insertDeletionAudit({
      id: auditId,
      commitment_id: row.id,
      scope_type: row.scope_type,
      scope_id: row.scope_id,
      actor: options.actor,
      reason_code: options.reasonCode,
      outcome: 'deleted',
      deleted_at: options.now,
      counts_json: JSON.stringify(counts),
    });
  });
  // The delete transaction is committed and authoritative; WAL checkpointing is bounded and
  // fail-open so concurrent readers can delay truncation but never turn deletion into failure.
  const checkpoint = ledger.checkpoint('TRUNCATE');
  if (!checkpoint.ok) warnings.push(checkpoint.busy ? 'wal-checkpoint-busy' : 'wal-checkpoint-failed');
  return { auditId, counts, warnings, deletedEvidenceIds };
}

/**
 * Delete one complete Memory Envelope (blocks, linked evidence, plugin-owned derived copies) in
 * ONE transaction. Any evidence still referenced by any commitment blocks the whole operation
 * before a single row is touched. Original sources (files, Session Log, media, attachments) are
 * never opened or modified by this plugin-owned cleanup.
 */
export function purgeEnvelope(
  ledger: MemoryLedger,
  retrieval: RetrievalIndex | undefined,
  envelopeId: string,
): PurgeEnvelopeOutcome {
  const db = getLedgerDatabase(ledger);
  const warnings: string[] = [];
  let counts: MemoryEnvelopeForgetCounts = {
    envelopes: 0, blocks: 0, evidence: 0, exportCopiesRewritten: 0, exportCopiesDeleted: 0, consolidationArtifacts: 0,
  };
  let removed = false;
  let blocked = false;
  let referencedEvidenceCount = 0;
  let mediaRefsForEnvelope = 0;
  ledger.transaction(() => {
    const row = ledger.getEnvelope(envelopeId);
    if (row === undefined) return;
    const blocks = ledger.listEnvelopeBlocks(envelopeId);
    const evidenceIds = blocks.map((block) => block.evidence_id);
    const referenced = new Set<string>();
    for (const evidenceId of evidenceIds) {
      if (ledger.listCommitmentsByEvidence(evidenceId).length > 0) referenced.add(evidenceId);
    }
    const recordRefs = countMemoryRecordEvidenceReferences(db, evidenceIds);
    for (const evidenceId of recordRefs.referencedEvidenceIds) referenced.add(evidenceId);
    if (referenced.size > 0) {
      blocked = true;
      referencedEvidenceCount = referenced.size;
      return;
    }
    // MediaRef metadata is cleared only once the envelope is actually removable (a blocked forget must keep the refs).
    mediaRefsForEnvelope = deleteMediaRefsForEnvelope(db, envelopeId);
    // Surviving commitments and revision snapshots must not keep premise or content references to
    // the evidence being removed.
    scrubRemovedReferences(db, null, evidenceIds);
    // Envelope blocks reference evidence (foreign key), so remove blocks, then the envelope, then evidence.
    let blocksDeleted = 0;
    for (const block of blocks) {
      if (ledger.deleteEnvelopeBlock(block.id)) blocksDeleted += 1;
    }
    const envelopesDeleted = ledger.deleteEnvelope(envelopeId) ? 1 : 0;
    let evidence = 0;
    for (const evidenceId of evidenceIds) {
      db.prepare('DELETE FROM commitment_evidence WHERE evidence_id = ?').run(evidenceId);
      evidence += Number(db.prepare('DELETE FROM evidence WHERE id = ?').run(evidenceId).changes);
    }
    if (retrieval !== undefined) {
      const derived = retrieval.purgeEvidence(evidenceIds);
      warnings.push(...derived.warnings);
    } else {
      for (const evidenceId of evidenceIds) {
        const node = 'evidence:' + evidenceId;
        try { db.prepare('DELETE FROM graph_edges WHERE src_id = ? OR dst_id = ?').run(node, node); } catch { warnings.push('graph-purge-unavailable'); }
        try { db.prepare('DELETE FROM memory_relations WHERE from_id = ? OR to_id = ?').run(node, node); } catch { /* optional table */ }
      }
    }
    try { retrieval?.syncIfNeeded(); } catch { warnings.push('derived-resync-failed'); }
    const consolidationArtifacts = ledger.clearConsolidationArtifacts();
    const entityPurge = purgeMemoryEntitiesForMemory(db, '', '', evidenceIds);
    const conflictCases = purgeConflictCasesReferencing(db, [], evidenceIds);
    const experiments = purgeWorldExperimentsForMemory(db, '', evidenceIds);
    const complianceDerived = scrubComplianceDerivedForDeletion(db, null, evidenceIds, new Date().toISOString());
    const copies = rewritePluginExportCopies(ledger, null, evidenceIds);
    counts = {
      envelopes: envelopesDeleted,
      blocks: blocksDeleted,
      evidence,
      exportCopiesRewritten: copies.rewritten,
      exportCopiesDeleted: copies.deleted,
      consolidationArtifacts,
      ...(entityPurge.mentions > 0 ? { entityMentions: entityPurge.mentions } : {}),
      ...(entityPurge.entities > 0 ? { entities: entityPurge.entities } : {}),
      ...(entityPurge.aliases > 0 ? { entityAliases: entityPurge.aliases } : {}),
      ...(conflictCases > 0 ? { conflictCases } : {}),
      ...(experiments > 0 ? { worldExperiments: experiments } : {}),
      ...(complianceDerived.worldPredictions > 0 ? { worldPredictions: complianceDerived.worldPredictions } : {}),
      ...(complianceDerived.worldRules > 0 ? { worldRules: complianceDerived.worldRules } : {}),
      ...(complianceDerived.observationsStale > 0 ? { observationsStale: complianceDerived.observationsStale } : {}),
      ...(mediaRefsForEnvelope > 0 ? { mediaRefs: mediaRefsForEnvelope } : {}),
    };
    removed = envelopesDeleted > 0;
  });
  const checkpoint = ledger.checkpoint('TRUNCATE');
  if (!checkpoint.ok) warnings.push(checkpoint.busy ? 'wal-checkpoint-busy' : 'wal-checkpoint-failed');
  return { removed, blocked, counts, warnings, referencedEvidenceCount };
}
