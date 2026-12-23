

import {
  type MemoryCaller,
  type MemoryDeletionAuditEntry,
  type MemoryDeletionResult,
  type MemoryRetentionReport,
  type MemoryScopeFilter,
} from './contracts.ts';

import type {
  DeletionAuditRow,
  EvidenceRow,
  MemoryLedger,
} from './ledger.ts';

import { parseCounts, purgeCommitment, type PurgeCommitmentOutcome } from './deletion.ts';

import {
  normalizeScopeType,
} from './scope.ts';

import {
  isRowInAuthorizedScope,
  resolveAuthorizedScope,
} from './scope-authorization.ts';
import { isTrustedHostCaller } from './caller.ts';

import {
  normalizeStatus,
  nowIso,
} from './service-utils.ts';

import type { MemoryServiceHost } from './memory-service-host.ts';
import { appendRevision } from './commitment-records.ts';
import { MAX_CONSOLIDATION_ARTIFACTS } from './ledger.ts';
import { sweepMemoryRecordRetention } from './memory-record-service.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import { purgeConflictCasesReferencing, sweepOrphanEntities } from './entities-service.ts';
import { expireProceduralSkills } from './procedural-skills-service.ts';
import { sweepComplianceRetention, type ComplianceRetentionReport } from './compliance-retention.ts';

/** Extracted collaborator; behavior moved verbatim from MemoryService. */

export async function runRetention(host: MemoryServiceHost): Promise<MemoryRetentionReport> {
  const ledger = host.requireLedger();
  const now = host.clock();
  const nowMs = now.getTime();
  const ranAt = now.toISOString();
  const candidateRetentionDays = host.config.candidateRetentionDays;
  const evidenceRetentionDays = host.config.evidenceRetentionDays;
  const expiredCandidates: string[] = [];
  const expiredEvidence: string[] = [];
  const expiredEnvelopes: string[] = [];
  let recordSweep = { expiredMemoryRecordCount: 0, expiredMemoryRecordVersionCount: 0, expiredTaskStateCount: 0 };
  let complianceSweep: ComplianceRetentionReport = { expiredByTable: {}, staleByTable: {}, expiredCount: 0, staleCount: 0 };
  let expiredEnvelopeBlockCount = 0;
  const DAY_MS = 86_400_000;
  ledger.transaction(() => {
    if (candidateRetentionDays > 0) {
      const cutoff = nowMs - candidateRetentionDays * DAY_MS;
      for (const row of ledger.listCommitments()) {
        if (row.status !== 'candidate' || row.user_confirmed === 1) continue;
        if (row.retention_status === 'expired') continue;
        const recorded = Date.parse(row.recorded_at);
        if (!Number.isFinite(recorded) || recorded > cutoff) continue;
        const dueIso = new Date(recorded + candidateRetentionDays * DAY_MS).toISOString();
        let closingIso = dueIso;
        if (row.valid_to !== null) {
          const existing = Date.parse(row.valid_to);
          if (Number.isFinite(existing) && existing < Date.parse(dueIso)) closingIso = row.valid_to;
        }
        ledger.expireCandidateRetention(row.id, closingIso, ranAt);
        appendRevision(host, ledger, row, 'candidate', 'candidate', 'retention_candidate_expired', 'system', ranAt, {
          decisionCode: 'candidate_expired',
          details: { retention: 'candidate-ttl', retentionDays: candidateRetentionDays, expiredAt: dueIso },
        });
        expiredCandidates.push(row.id);
      }
    }
    if (evidenceRetentionDays > 0) {
      const cutoff = nowMs - evidenceRetentionDays * DAY_MS;
      const expireEvidence = (evidence: EvidenceRow, dueIso: string): void => {
        ledger.expireEvidenceExcerpt(evidence.id);
        const linked = ledger.listCommitmentsByEvidence(evidence.id);
        for (const row of linked) {
          const status = normalizeStatus(row.status);
          appendRevision(host, ledger, row, status, status, 'evidence_retention_expired', 'system', ranAt, {
            decisionCode: 'evidence_retention_expired',
            details: { evidenceId: evidence.id, retentionDays: evidenceRetentionDays, expiredAt: dueIso },
          });
        }
        expiredEvidence.push(evidence.id);
      };
      const evidenceRows = ledger.listActiveEvidenceExcerpts();
      for (const evidence of evidenceRows) {
        const recorded = Date.parse(evidence.recorded_at);
        if (!Number.isFinite(recorded) || recorded > cutoff) continue;
        const dueIso = new Date(recorded + evidenceRetentionDays * DAY_MS).toISOString();
        expireEvidence(evidence, dueIso);
      }
      // Memory Envelopes share the evidence retention window. Expiry clears only the block
      // content and evidence excerpt; ids, hashes, locators, derivation and scope metadata stay.
      for (const envelope of ledger.listActiveEnvelopes()) {
        const recorded = Date.parse(envelope.recorded_at);
        if (!Number.isFinite(recorded) || recorded > cutoff) continue;
        const dueIso = new Date(recorded + evidenceRetentionDays * DAY_MS).toISOString();
        for (const block of ledger.listEnvelopeBlocks(envelope.id)) {
          if (ledger.expireEnvelopeBlockContent(block.id)) expiredEnvelopeBlockCount += 1;
          const evidence = ledger.getEvidence(block.evidence_id);
          if (evidence !== undefined && (evidence.retention_status === 'active' || evidence.excerpt !== '')) {
            expireEvidence(evidence, dueIso);
          }
        }
        if (ledger.expireEnvelope(envelope.id, ranAt)) expiredEnvelopes.push(envelope.id);
      }
    }
    // Derived consolidation artifacts are rebuildable views: apply the current bounded retention
    // even when the config was lowered without a following compaction.
    ledger.pruneConsolidationArtifacts(host.config.consolidationArtifactRetention, MAX_CONSOLIDATION_ARTIFACTS);
    recordSweep = sweepMemoryRecordRetention(host, ledger, ranAt);
    // T11 retention: conflict cases whose claim refs were expired are derived and removed; orphan
    // entities (no surviving memory link) are pruned with their aliases; never extends evidence life.
    try {
      const db = getLedgerDatabase(ledger);
      const expiredVersionIds = (db.prepare("SELECT version_id FROM memory_record_versions WHERE retention_status = 'expired'").all() as unknown as { readonly version_id: string }[]).map((row) => row.version_id);
      if (expiredVersionIds.length > 0) purgeConflictCasesReferencing(db, expiredVersionIds);
      // Entity mentions linked to expired record versions are derived metadata and expire with their source.
      db.prepare("DELETE FROM memory_entities WHERE memory_kind = 'record' AND memory_id IN (SELECT logical_id FROM memory_record_versions WHERE retention_status = 'expired')").run();
      sweepOrphanEntities(host, now);
    } catch { /* derived cleanup is fail-open */ }
    // T17: per-table TTL/source-expiry sweep for EVERY v10 table (numeric audits excluded).
    complianceSweep = sweepComplianceRetention(ledger, ranAt, evidenceRetentionDays);
  });
  const expiredMemorySkillCount = expireProceduralSkills(host, ranAt, candidateRetentionDays);
  // Deleting decision/world rows makes calibration/meta stale; rebuild them from surviving authority.
  try { (host as unknown as { rebuildCalibrationStates?: () => unknown }).rebuildCalibrationStates?.(); } catch { /* derived rebuild is fail-open */ }
  try { (host as unknown as { rebuildWorldCalibrationStates?: () => unknown }).rebuildWorldCalibrationStates?.(); } catch { /* derived rebuild is fail-open */ }
  try { (host as unknown as { rebuildMemoryMeta?: () => unknown }).rebuildMemoryMeta?.(); } catch { /* derived rebuild is fail-open */ }
  // Expired excerpts are cleared in-page by secure_delete; a bounded checkpoint also drops old
  // WAL frames that still hold the pre-expiry excerpt. Busy readers are reported in storage status.
  ledger.checkpoint('TRUNCATE');
  return {
    ranAt,
    candidateRetentionDays,
    evidenceRetentionDays,
    expiredCandidateCount: expiredCandidates.length,
    expiredEvidenceCount: expiredEvidence.length,
    expiredEnvelopeCount: expiredEnvelopes.length,
    expiredEnvelopeBlockCount,
    expiredCandidates,
    expiredEvidence,
    expiredEnvelopes,
    ...recordSweep,
    expiredMemorySkillCount,
    expiredDerivedCount: complianceSweep.expiredCount,
    staleDerivedCount: complianceSweep.staleCount,
    expiredDerivedByTable: complianceSweep.expiredByTable,
    staleDerivedByTable: complianceSweep.staleByTable,
  };
}

export function toDeletionAuditEntry(host: MemoryServiceHost, row: DeletionAuditRow): MemoryDeletionAuditEntry {
  return {
    id: row.id,
    commitmentId: row.commitment_id,
    scope: { type: normalizeScopeType(row.scope_type), id: row.scope_id },
    actor: row.actor,
    reasonCode: row.reason_code,
    outcome: row.outcome,
    deletedAt: row.deleted_at,
    counts: parseCounts(row.counts_json),
  };
}

export function deletionAlreadyGone(host: MemoryServiceHost, id: string, ledger: MemoryLedger): MemoryDeletionResult {
  const auditRow = ledger.getDeletionAudit(id);
  if (auditRow !== undefined) {
    return { ok: true, commitmentId: id, deleted: false, alreadyDeleted: true, audit: toDeletionAuditEntry(host, auditRow) };
  }
  return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'memory not found', commitmentId: id, deleted: false };
}

export function deletionOutcome(host: MemoryServiceHost, ledger: MemoryLedger, id: string, outcome: PurgeCommitmentOutcome): MemoryDeletionResult {
  const auditRow = ledger.getDeletionAudit(id);
  return {
    ok: true,
    commitmentId: id,
    deleted: true,
    counts: outcome.counts,
    ...(auditRow === undefined ? {} : { audit: toDeletionAuditEntry(host, auditRow) }),
    ...(outcome.warnings.length > 0 ? { warnings: outcome.warnings } : {}),
  };
}

export async function forget(host: MemoryServiceHost,
  id: string,
  reason: string,
  caller: MemoryCaller,
  scope: MemoryScopeFilter,
): Promise<MemoryDeletionResult> {
  if (!isTrustedHostCaller(caller)) return { ok: false, code: 'MEMORY_CONTEXT_UNAVAILABLE', reason: 'legacy governance requires a host-issued, non-agent caller', deleted: false };
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
    return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'memory id must be a non-empty bounded string', deleted: false };
  }
  const access = resolveAuthorizedScope(scope, caller);
  if (!access.ok) return { ok: false, code: access.code, reason: access.reason, commitmentId: id, deleted: false };
  const ledger = host.requireLedger();
  const row = ledger.getCommitment(id);
  if (row === undefined) {
    const auditRow = ledger.getDeletionAudit(id);
    if (auditRow === undefined) return deletionAlreadyGone(host, id, ledger);
    if (!isRowInAuthorizedScope(auditRow, access)) {
      return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'memory not found', commitmentId: id, deleted: false };
    }
    return { ok: true, commitmentId: id, deleted: false, alreadyDeleted: true, audit: toDeletionAuditEntry(host, auditRow) };
  }
  if (!isRowInAuthorizedScope(row, access)) {
    return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'memory not found', commitmentId: id, deleted: false };
  }
  void reason; // free-text reasons are intentionally not persisted in the contentless audit
  // Fence background derivations before purging: in-flight embeddings must not write a vector
  // for this row and a consolidation planned from it must not record a fresh artifact.
  host.fenceRetrievalSync();
  const outcome = purgeCommitment(ledger, host.retrieval, row, {
    actor: 'user', reasonCode: 'scoped_hard_delete', now: nowIso(host.clock), auditId: host.newId('del'),
  });
  rebuildDerivedAfterHardDelete(host);
  ledger.checkpoint('TRUNCATE');
  return deletionOutcome(host, ledger, id, outcome);
}

export async function forgetForOwnerConsole(host: MemoryServiceHost, id: string, reason?: string): Promise<MemoryDeletionResult> {
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
    return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'memory id must be a non-empty bounded string', deleted: false };
  }
  void reason; // never persisted: the audit stores only ids, timestamps and numeric counters
  const ledger = host.requireLedger();
  const row = ledger.getCommitment(id);
  if (row === undefined) return deletionAlreadyGone(host, id, ledger);
  host.fenceRetrievalSync();
  const outcome = purgeCommitment(ledger, host.retrieval, row, {
    actor: 'owner', reasonCode: 'owner_console_hard_delete', now: nowIso(host.clock), auditId: host.newId('del'),
  });
  rebuildDerivedAfterHardDelete(host);
  ledger.checkpoint('TRUNCATE');
  return deletionOutcome(host, ledger, id, outcome);
}

/** T17: legacy hard deletes may remove/stale world-model and recall-derived rows; rebuild derived views. */
function rebuildDerivedAfterHardDelete(host: MemoryServiceHost): void {
  try { (host as unknown as { rebuildCalibrationStates?: () => unknown }).rebuildCalibrationStates?.(); } catch { /* fail-open derived rebuild */ }
  try { (host as unknown as { rebuildWorldCalibrationStates?: () => unknown }).rebuildWorldCalibrationStates?.(); } catch { /* fail-open derived rebuild */ }
  try { (host as unknown as { rebuildMemoryMeta?: () => unknown }).rebuildMemoryMeta?.(); } catch { /* fail-open derived rebuild */ }
}

export async function listDeletionAudit(host: MemoryServiceHost, limit = 100): Promise<readonly MemoryDeletionAuditEntry[]> {
  const ledger = host.requireLedger();
  const bounded = Number.isInteger(limit) ? Math.min(200, Math.max(1, limit)) : 100;
  return ledger.listDeletionAudit(bounded).map((row) => toDeletionAuditEntry(host, row));
}

export async function getDeletionAudit(host: MemoryServiceHost, commitmentId: string): Promise<MemoryDeletionAuditEntry | undefined> {
  if (typeof commitmentId !== 'string' || commitmentId.length === 0 || commitmentId.length > 128) return undefined;
  const row = host.requireLedger().getDeletionAudit(commitmentId);
  return row === undefined ? undefined : toDeletionAuditEntry(host, row);
}
