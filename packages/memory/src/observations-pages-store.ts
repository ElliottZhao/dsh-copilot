/** SQLite persistence and row mapping for derived observations and pages (T10 / #47). */
import type { MemoryLedger } from './ledger.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import type { MemoryScope } from './contracts.ts';
import type {
  MemoryPage, Observation, ObservationQuoteRef, PageCitation, PageEditSource, PageRevision,
} from './observations-pages-contracts.ts';

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value.length === 0) return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}
function toJson(value: unknown): string { return JSON.stringify(value ?? null); }
function nullableString(value: unknown): string | null { return typeof value === 'string' && value.length > 0 ? value : null; }

export interface ObservationRow {
  readonly id: string;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly task_id: string | null;
  readonly statement: string;
  readonly statement_hash: string;
  readonly evidence_ids_json: string;
  readonly contradiction_evidence_ids_json: string;
  readonly quote_refs_json: string;
  readonly support_count_distinct: number;
  readonly contradiction_count: number;
  readonly independent_source_count: number;
  readonly first_seen_at: string | null;
  readonly last_seen_at: string | null;
  readonly stale: number;
  readonly stale_reason: string | null;
  readonly derived: number;
  readonly generator_version: string;
  readonly policy_version: string;
  readonly sensitivity: string;
  readonly retention_policy: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export function observationRowToRecord(row: ObservationRow): Observation {
  const scope: MemoryScope = { type: row.scope_type as MemoryScope['type'], id: row.scope_id };
  return {
    id: row.id,
    scope,
    taskId: nullableString(row.task_id),
    statement: row.statement,
    evidenceIds: parseJson<readonly string[]>(row.evidence_ids_json, []),
    contradictionEvidenceIds: parseJson<readonly string[]>(row.contradiction_evidence_ids_json, []),
    quoteRefs: parseJson<readonly ObservationQuoteRef[]>(row.quote_refs_json, []),
    supportCountDistinct: Number.isFinite(row.support_count_distinct) ? Math.trunc(row.support_count_distinct) : 0,
    contradictionCount: Number.isFinite(row.contradiction_count) ? Math.trunc(row.contradiction_count) : 0,
    independentSourceCount: Number.isFinite(row.independent_source_count) ? Math.trunc(row.independent_source_count) : 0,
    firstSeenAt: nullableString(row.first_seen_at),
    lastSeenAt: nullableString(row.last_seen_at),
    stale: row.stale !== 0,
    staleReason: nullableString(row.stale_reason),
    derived: true,
    generatorVersion: row.generator_version,
    policyVersion: row.policy_version,
    sensitivity: row.sensitivity,
    retentionPolicy: row.retention_policy,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function observationToRow(record: Observation): ObservationRow {
  return {
    id: record.id,
    scope_type: record.scope.type,
    scope_id: record.scope.id,
    task_id: record.taskId,
    statement: record.statement,
    statement_hash: '',
    evidence_ids_json: toJson(record.evidenceIds),
    contradiction_evidence_ids_json: toJson(record.contradictionEvidenceIds),
    quote_refs_json: toJson(record.quoteRefs),
    support_count_distinct: record.supportCountDistinct,
    contradiction_count: record.contradictionCount,
    independent_source_count: record.independentSourceCount,
    first_seen_at: record.firstSeenAt,
    last_seen_at: record.lastSeenAt,
    stale: record.stale ? 1 : 0,
    stale_reason: record.staleReason,
    derived: 1,
    generator_version: record.generatorVersion,
    policy_version: record.policyVersion,
    sensitivity: record.sensitivity,
    retention_policy: record.retentionPolicy,
    created_at: record.createdAt,
    updated_at: record.updatedAt,
  };
}

export interface PageRow {
  readonly id: string;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly name: string;
  readonly question: string | null;
  readonly folder: string | null;
  readonly content: string;
  readonly citations_json: string;
  readonly version: number;
  readonly as_of: string | null;
  readonly stale: number;
  readonly stale_reason: string | null;
  readonly refreshed_at: string | null;
  readonly generated_by: string;
  readonly user_edited: number;
  readonly derived: number;
  readonly generator_version: string;
  readonly policy_version: string;
  readonly sensitivity: string;
  readonly retention_policy: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface PageRevisionRow {
  readonly id: string;
  readonly page_id: string;
  readonly revision: number;
  readonly content: string;
  readonly citations_json: string;
  readonly source: string;
  readonly edited_by: string | null;
  readonly note: string | null;
  readonly created_at: string;
}

export function pageRevisionRowToRecord(row: PageRevisionRow): PageRevision {
  return {
    revision: row.revision,
    content: row.content,
    citations: parseJson<readonly PageCitation[]>(row.citations_json, []),
    source: (row.source === 'user' ? 'user' : 'generated') as PageEditSource,
    editedBy: row.edited_by ?? 'system',
    editedAt: row.created_at,
    note: nullableString(row.note),
  };
}

export function pageRowToRecord(row: PageRow, revisions: readonly PageRevision[]): MemoryPage {
  const scope: MemoryScope = { type: row.scope_type as MemoryScope['type'], id: row.scope_id };
  return {
    id: row.id,
    name: row.name,
    question: nullableString(row.question),
    scope,
    folder: nullableString(row.folder),
    content: row.content,
    citations: parseJson<readonly PageCitation[]>(row.citations_json, []),
    version: Number.isFinite(row.version) ? Math.trunc(row.version) : 1,
    asOf: nullableString(row.as_of),
    stale: row.stale !== 0,
    staleReason: nullableString(row.stale_reason),
    refreshedAt: nullableString(row.refreshed_at),
    generatedBy: row.generated_by,
    userEdited: row.user_edited !== 0,
    editHistory: revisions,
    derived: true,
    generatorVersion: row.generator_version,
    policyVersion: row.policy_version,
    sensitivity: row.sensitivity,
    retentionPolicy: row.retention_policy,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface ObservationListFilter {
  readonly scopeType?: string | undefined;
  readonly scopeId?: string | undefined;
  readonly includeStale?: boolean | undefined;
  readonly limit?: number | undefined;
}

export interface PageListFilter {
  readonly scopeType?: string | undefined;
  readonly scopeId?: string | undefined;
  readonly folder?: string | undefined;
  readonly includeStale?: boolean | undefined;
  readonly limit?: number | undefined;
}

export class ObservationsPagesStore {
  private readonly ledger: MemoryLedger;
  constructor(ledger: MemoryLedger) { this.ledger = ledger; }
  private get db() { return getLedgerDatabase(this.ledger); }
  transaction<T>(fn: () => T): T { return this.ledger.transaction(fn); }

  insertObservation(row: ObservationRow): void {
    this.db.prepare(`INSERT INTO observations(
      id, scope_type, scope_id, task_id, statement, statement_hash, evidence_ids_json, contradiction_evidence_ids_json,
      quote_refs_json, support_count_distinct, contradiction_count, independent_source_count, first_seen_at, last_seen_at,
      stale, stale_reason, derived, generator_version, policy_version, sensitivity, retention_policy, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.scope_type, row.scope_id, row.task_id, row.statement, row.statement_hash, row.evidence_ids_json,
      row.contradiction_evidence_ids_json, row.quote_refs_json, row.support_count_distinct, row.contradiction_count,
      row.independent_source_count, row.first_seen_at, row.last_seen_at, row.stale, row.stale_reason, row.derived,
      row.generator_version, row.policy_version, row.sensitivity, row.retention_policy, row.created_at, row.updated_at,
    );
  }
  updateObservation(row: ObservationRow): void {
    this.db.prepare(`UPDATE observations SET statement = ?, evidence_ids_json = ?, contradiction_evidence_ids_json = ?,
      quote_refs_json = ?, support_count_distinct = ?, contradiction_count = ?, independent_source_count = ?,
      first_seen_at = ?, last_seen_at = ?, stale = ?, stale_reason = ?, updated_at = ?, task_id = ?
      WHERE id = ?`).run(
      row.statement, row.evidence_ids_json, row.contradiction_evidence_ids_json, row.quote_refs_json,
      row.support_count_distinct, row.contradiction_count, row.independent_source_count, row.first_seen_at,
      row.last_seen_at, row.stale, row.stale_reason, row.updated_at, row.task_id, row.id,
    );
  }
  getObservationRow(id: string): ObservationRow | undefined {
    return this.db.prepare('SELECT * FROM observations WHERE id = ?').get(id) as unknown as ObservationRow | undefined;
  }
  getObservationRowByStatement(scopeType: string, scopeId: string, statementHash: string): ObservationRow | undefined {
    return this.db.prepare('SELECT * FROM observations WHERE scope_type = ? AND scope_id = ? AND statement_hash = ?')
      .get(scopeType, scopeId, statementHash) as unknown as ObservationRow | undefined;
  }
  listObservationRows(filter: ObservationListFilter = {}): ObservationRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.scopeType !== undefined) { where.push('scope_type = ?'); params.push(filter.scopeType); }
    if (filter.scopeId !== undefined) { where.push('scope_id = ?'); params.push(filter.scopeId); }
    if (filter.includeStale === false) where.push('stale = 0');
    const limit = typeof filter.limit === 'number' && Number.isFinite(filter.limit) ? Math.max(1, Math.trunc(filter.limit)) : 200;
    const sql = 'SELECT * FROM observations' + (where.length > 0 ? ' WHERE ' + where.join(' AND ') : '')
      + ' ORDER BY updated_at DESC, rowid DESC LIMIT ' + limit;
    return this.db.prepare(sql).all(...params) as unknown as ObservationRow[];
  }

  insertPage(row: PageRow): void {
    this.db.prepare(`INSERT INTO pages(
      id, scope_type, scope_id, name, question, folder, content, citations_json, version, as_of, stale, stale_reason,
      refreshed_at, generated_by, user_edited, derived, generator_version, policy_version, sensitivity, retention_policy,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.scope_type, row.scope_id, row.name, row.question, row.folder, row.content, row.citations_json,
      row.version, row.as_of, row.stale, row.stale_reason, row.refreshed_at, row.generated_by, row.user_edited,
      row.derived, row.generator_version, row.policy_version, row.sensitivity, row.retention_policy,
      row.created_at, row.updated_at,
    );
  }
  updatePage(row: PageRow): void {
    this.db.prepare(`UPDATE pages SET name = ?, question = ?, folder = ?, content = ?, citations_json = ?, version = ?,
      as_of = ?, stale = ?, stale_reason = ?, refreshed_at = ?, generated_by = ?, user_edited = ?, updated_at = ?
      WHERE id = ?`).run(
      row.name, row.question, row.folder, row.content, row.citations_json, row.version, row.as_of, row.stale,
      row.stale_reason, row.refreshed_at, row.generated_by, row.user_edited, row.updated_at, row.id,
    );
  }
  getPageRow(id: string): PageRow | undefined {
    return this.db.prepare('SELECT * FROM pages WHERE id = ?').get(id) as unknown as PageRow | undefined;
  }
  getPageRowByName(scopeType: string, scopeId: string, name: string): PageRow | undefined {
    return this.db.prepare('SELECT * FROM pages WHERE scope_type = ? AND scope_id = ? AND name = ?')
      .get(scopeType, scopeId, name) as unknown as PageRow | undefined;
  }
  listPageRows(filter: PageListFilter = {}): PageRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.scopeType !== undefined) { where.push('scope_type = ?'); params.push(filter.scopeType); }
    if (filter.scopeId !== undefined) { where.push('scope_id = ?'); params.push(filter.scopeId); }
    if (filter.folder !== undefined) { where.push('folder = ?'); params.push(filter.folder); }
    if (filter.includeStale === false) where.push('stale = 0');
    const limit = typeof filter.limit === 'number' && Number.isFinite(filter.limit) ? Math.max(1, Math.trunc(filter.limit)) : 100;
    const sql = 'SELECT * FROM pages' + (where.length > 0 ? ' WHERE ' + where.join(' AND ') : '')
      + ' ORDER BY updated_at DESC, rowid DESC LIMIT ' + limit;
    return this.db.prepare(sql).all(...params) as unknown as PageRow[];
  }
  listPageRevisions(pageId: string): PageRevisionRow[] {
    return this.db.prepare('SELECT * FROM page_revisions WHERE page_id = ? ORDER BY revision ASC')
      .all(pageId) as unknown as PageRevisionRow[];
  }
  insertPageRevision(row: PageRevisionRow): void {
    this.db.prepare(`INSERT INTO page_revisions(id, page_id, revision, content, citations_json, source, edited_by, note, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.page_id, row.revision, row.content, row.citations_json, row.source, row.edited_by, row.note, row.created_at,
    );
  }
}
