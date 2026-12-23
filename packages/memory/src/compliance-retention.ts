/**
 * Spec #37 / T17 (ticket #54) per-table retention sweep for every v10 table.
 * Runs inside MemoryService.runRetention after the legacy evidence/record sweeps and before the
 * derived calibration/meta rebuilds. Content is never kept beyond its retention policy or its
 * source evidence/memory version: derived rows either become explicitly stale (observations/pages)
 * or are removed (evaluation, reflection, credit, world model, preference evidence).
 */
import type { SqliteDatabase } from './sqlite-backend.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import type { MemoryLedger } from './ledger.ts';
import { V10_COMPLIANCE_GUARD_TABLES, V10_NUMERIC_AUDIT_TABLES } from './compliance.ts';

const DAY_MS = 86_400_000;

/** Tables whose lifecycle is owned by another explicit sweep/status machine or rebuilt from authority. */
const OWNED_ELSEWHERE = new Set<string>([
  'memory_records', 'memory_record_versions', 'memory_task_states',
  'calibration_state', 'world_calibration_state', 'memory_meta',
  'promotion_autonomy_state', 'verification_scope_roots', 'memory_skill_trust',
]);

const SKIP_SWEEP = new Set<string>([...V10_NUMERIC_AUDIT_TABLES, ...OWNED_ELSEWHERE]);

const SOURCE_EVIDENCE_COLUMNS = ['evidence_ids_json', 'evidence_refs_json', 'contradiction_evidence_ids_json', 'quote_refs_json'];
const SOURCE_VERSION_COLUMNS = ['version_id', 'memory_version_id', 'target_memory_version', 'from_version_id', 'to_version_id', 'result_version_id', 'base_version_id'];

export interface ComplianceRetentionReport {
  readonly expiredByTable: Readonly<Record<string, number>>;
  readonly staleByTable: Readonly<Record<string, number>>;
  readonly expiredCount: number;
  readonly staleCount: number;
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  try { return JSON.parse(value); } catch { return undefined; }
}

function extractEvidenceIds(value: unknown): string[] {
  const parsed = parseJson(value);
  if (!Array.isArray(parsed)) return [];
  const out: string[] = [];
  for (const entry of parsed) {
    if (typeof entry === 'string' && entry.length > 0) out.push(entry);
    else if (entry !== null && typeof entry === 'object') {
      const item = entry as { evidenceId?: unknown; id?: unknown };
      if (typeof item.evidenceId === 'string' && item.evidenceId.length > 0) out.push(item.evidenceId);
      else if (typeof item.id === 'string' && item.id.length > 0) out.push(item.id);
    }
  }
  return out;
}

function extractCitations(value: unknown): { memoryId: string; versionId: string }[] {
  const parsed = parseJson(value);
  if (!Array.isArray(parsed)) return [];
  const out: { memoryId: string; versionId: string }[] = [];
  for (const entry of parsed) {
    if (entry === null || typeof entry !== 'object') continue;
    const item = entry as { memoryId?: unknown; versionId?: unknown };
    if (typeof item.memoryId === 'string' && typeof item.versionId === 'string') out.push({ memoryId: item.memoryId, versionId: item.versionId });
  }
  return out;
}

function placeholders(count: number): string { return Array(count).fill('?').join(','); }

export function sweepComplianceRetention(ledger: MemoryLedger, nowIso: string, evidenceRetentionDays: number): ComplianceRetentionReport {
  const db = getLedgerDatabase(ledger);
  const nowMs = Date.parse(nowIso);
  const expiredByTable: Record<string, number> = {};
  const staleByTable: Record<string, number> = {};
  const bump = (bucket: Record<string, number>, table: string, n: number): void => { if (n > 0) bucket[table] = (bucket[table] ?? 0) + n; };

  // Snapshot source liveness once: evidence rows can be excerpt-expired while still present.
  const evidenceLiveness = new Map<string, boolean>();
  for (const row of db.prepare('SELECT id, retention_status, recorded_at, excerpt FROM evidence').all() as unknown as { id: string; retention_status: string; recorded_at: string; excerpt: string }[]) {
    const recorded = Date.parse(row.recorded_at);
    const timeExpired = evidenceRetentionDays > 0 && Number.isFinite(recorded) && recorded + evidenceRetentionDays * DAY_MS <= nowMs;
    evidenceLiveness.set(row.id, row.retention_status === 'active' && row.excerpt.length > 0 && !timeExpired);
  }
  const versionLiveness = new Map<string, { active: boolean; logicalId: string }>();
  for (const row of db.prepare('SELECT version_id, logical_id, retention_status, expires_at, validity FROM memory_record_versions').all() as unknown as { version_id: string; logical_id: string; retention_status: string; expires_at: string | null; validity: string }[]) {
    const expiresAt = row.expires_at === null ? Number.NaN : Date.parse(row.expires_at);
    const expired = (Number.isFinite(expiresAt) && expiresAt <= nowMs) || (row.expires_at === null && row.validity === 'expired');
    versionLiveness.set(row.version_id, { active: row.retention_status === 'active' && !expired, logicalId: row.logical_id });
  }
  const legacyCommitment = (id: string): boolean => {
    try { return db.prepare('SELECT 1 AS ok FROM commitments WHERE id = ?').get(id) !== undefined; } catch { return false; }
  };

  for (const table of V10_COMPLIANCE_GUARD_TABLES) {
    if (SKIP_SWEEP.has(table)) continue;
    let columns: Set<string>;
    let rows: Record<string, unknown>[];
    try {
      columns = new Set((db.prepare('PRAGMA table_info(' + table + ')').all() as unknown as { name: string }[]).map((col) => col.name));
      if (!columns.has('created_at') || !columns.has('retention_policy')) continue;
      rows = db.prepare('SELECT rowid AS __compliance_rowid, * FROM ' + table).all() as unknown as Record<string, unknown>[];
    } catch { continue; }
    const hasStale = columns.has('stale');
    for (const row of rows) {
      const policy = String(row.retention_policy ?? 'evidence-30d');
      if (policy === 'numeric-audit' || policy === 'privacy-audit' || policy === 'derived' || policy === 'state' || policy === 'indefinite') continue;
      let days = 0;
      if (policy === 'evidence-30d') days = evidenceRetentionDays;
      else if (policy === 'candidate-14d') days = 14;
      else if (policy === 'session') days = 1;
      else if (policy === 'world-model') days = 0;
      else days = evidenceRetentionDays;
      let due = false;
      const createdMs = typeof row.created_at === 'string' ? Date.parse(row.created_at) : Number.NaN;
      if (days > 0 && Number.isFinite(createdMs) && createdMs + days * DAY_MS <= nowMs) due = true;
      if (!due && typeof row.expires_at === 'string') {
        const expiresMs = Date.parse(row.expires_at);
        if (Number.isFinite(expiresMs) && expiresMs <= nowMs) due = true;
      }
      if (!due) {
        const evidenceIds = new Set<string>();
        if (typeof row.evidence_id === 'string' && row.evidence_id.length > 0) evidenceIds.add(row.evidence_id);
        for (const column of SOURCE_EVIDENCE_COLUMNS) { if (columns.has(column)) for (const id of extractEvidenceIds(row[column])) evidenceIds.add(id); }
        for (const id of evidenceIds) {
          // policy_decisions.evidence_refs_json holds promotion-evidence ids (pev_*), not source evidence ids.
          if (table === 'policy_decisions' && id.startsWith('pev_')) continue;
          if (evidenceLiveness.get(id) !== true) { due = true; break; }
        }
      }
      if (!due) {
        const versionIds = new Set<string>();
        for (const column of SOURCE_VERSION_COLUMNS) { if (columns.has(column) && typeof row[column] === 'string' && row[column].length > 0) versionIds.add(row[column]); }
        let citations: { memoryId: string; versionId: string }[] = [];
        if (table === 'pages' && columns.has('citations_json')) citations = extractCitations(row.citations_json);
        for (const citation of citations) versionIds.add(citation.versionId);
        for (const id of versionIds) {
          const live = versionLiveness.get(id);
          if (live !== undefined) { if (!live.active) { due = true; break; } continue; }
          const citation = citations.find((entry) => entry.versionId === id);
          if (citation !== undefined && legacyCommitment(citation.memoryId)) continue;
          if (table === 'recall_events') continue;
          due = true; break;
        }
      }
      if (!due) continue;
      const rowid = row.__compliance_rowid;
      if (table === 'observations') {
        const changed = Number((db.prepare("UPDATE observations SET stale = 1, stale_reason = COALESCE(stale_reason, 'retention_expired'), statement = '', quote_refs_json = '[]', updated_at = ? WHERE rowid = ? AND (stale = 0 OR statement <> '')").run(nowIso, rowid) as { changes?: number | bigint }).changes ?? 0);
        bump(staleByTable, 'observations', changed);
      } else if (table === 'pages') {
        const changed = Number((db.prepare("UPDATE pages SET stale = 1, stale_reason = COALESCE(stale_reason, 'retention_expired'), content = '', citations_json = '[]', updated_at = ? WHERE rowid = ? AND (stale = 0 OR content <> '' OR citations_json <> '[]')").run(nowIso, rowid) as { changes?: number | bigint }).changes ?? 0);
        bump(staleByTable, 'pages', changed);
        if (changed > 0 && typeof row.id === 'string') {
          const revisions = Number((db.prepare('DELETE FROM page_revisions WHERE page_id = ?').run(row.id) as { changes?: number | bigint }).changes ?? 0);
          bump(expiredByTable, 'page_revisions', revisions);
        }
      } else {
        const changed = Number((db.prepare('DELETE FROM ' + table + ' WHERE rowid = ?').run(rowid) as { changes?: number | bigint }).changes ?? 0);
        bump(expiredByTable, table, changed);
      }
    }
  }
  const sum = (bucket: Record<string, number>): number => Object.values(bucket).reduce((a, b) => a + b, 0);
  return { expiredByTable, staleByTable, expiredCount: sum(expiredByTable), staleCount: sum(staleByTable) };
}
