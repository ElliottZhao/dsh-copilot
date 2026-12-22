/** Optional sqlite-vec KNN index with explicit model/dimension/text-version/generation metadata. */
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { SqliteDatabase } from './sqlite-backend.ts';
import { MemoryError, type MemoryEmbeddingProvider, type MemoryEmbeddingSpace, type MemoryVectorEntry } from './contracts.ts';
import { safeErrorCode } from './diagnostics.ts';
import { buildHardFilterSql, type HardFilterInput } from './filters.ts';
import type { CommitmentRow, MemoryLedger } from './ledger.ts';
import { getLedgerDatabase } from './ledger-database.ts';

export const EMBEDDING_TEXT_VERSION = 'commitment.content.v1';
export const MAX_VECTOR_DIMENSION = 4096;
export const EMBEDDING_BATCH_SIZE = 32;
const EMBEDDING_MODEL_PATTERN = /^[A-Za-z0-9._:/@+-]{1,200}$/;
const TEXT_VERSION_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

interface SqliteVecModule {
  load(db: SqliteDatabase): void;
  getLoadablePath?(): string;
}

export interface VectorSearchHit {
  readonly commitmentId: string;
  readonly distance: number;
}

export interface VectorSpaceInput {
  readonly model: string;
  readonly dimension: number;
  readonly textVersion: string;
}

export interface VectorBatchItem {
  readonly commitmentId: string;
  readonly contentHash: string;
  readonly vector: readonly number[];
}

/** Re-validates one freshly embedded item against the authoritative ledger inside the write transaction. */
export type VectorBatchValidator = (item: VectorBatchItem) => boolean;

const VECTOR_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS vector_spaces (
    model TEXT NOT NULL,
    dimension INTEGER NOT NULL,
    text_version TEXT NOT NULL,
    generation TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (model, dimension, text_version)
  );
  CREATE TABLE IF NOT EXISTS vector_entries (
    rowid INTEGER PRIMARY KEY AUTOINCREMENT,
    commitment_id TEXT NOT NULL,
    model TEXT NOT NULL,
    dimension INTEGER NOT NULL,
    text_version TEXT NOT NULL,
    generation TEXT NOT NULL,
    stale INTEGER NOT NULL DEFAULT 0,
    content_hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (commitment_id, model, dimension, text_version)
  );
  CREATE INDEX IF NOT EXISTS idx_vector_entries_space ON vector_entries(model, dimension, text_version, stale);
  CREATE INDEX IF NOT EXISTS idx_vector_entries_commitment ON vector_entries(commitment_id);
`;

function vecTableName(dimension: number): string {
  if (!Number.isInteger(dimension) || dimension < 1 || dimension > MAX_VECTOR_DIMENSION) {
    throw new Error('invalid vector dimension');
  }
  return `commitment_vec_${dimension}`;
}

function errorMessage(error: unknown): string {
  return safeErrorCode(error, 'vector-index-failed');
}

export function embeddingText(row: Pick<CommitmentRow, 'content'>): string {
  return row.content;
}

export function newVectorGeneration(idGenerator: (prefix?: string) => string = () => randomUUID()): string {
  return `gen_${idGenerator('gen')}`;
}

export function normalizeEmbeddingSpace(provider: MemoryEmbeddingProvider): VectorSpaceInput {
  if (provider === null || typeof provider !== 'object' || typeof provider.embed !== 'function') {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'embedding provider must expose model, dimension and embed()');
  }
  if (typeof provider.model !== 'string' || !EMBEDDING_MODEL_PATTERN.test(provider.model.trim())) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'embedding provider model must be a non-empty bounded identifier');
  }
  if (!Number.isInteger(provider.dimension) || provider.dimension < 1 || provider.dimension > MAX_VECTOR_DIMENSION) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'embedding provider dimension must be a positive integer');
  }
  const textVersion = provider.textVersion === undefined ? EMBEDDING_TEXT_VERSION : provider.textVersion;
  if (typeof textVersion !== 'string' || !TEXT_VERSION_PATTERN.test(textVersion)) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'embedding provider textVersion must be a bounded version label');
  }
  return { model: provider.model.trim(), dimension: provider.dimension, textVersion };
}

export function validateVector(vector: unknown, dimension: number): readonly number[] {
  if (!Array.isArray(vector) || vector.length !== dimension) {
    throw new Error('embedding vector dimension mismatch');
  }
  for (const value of vector) {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('embedding vector contains a non-finite value');
  }
  return vector as readonly number[];
}

export class VectorIndex {
  private readonly ledger: MemoryLedger;
  private readonly db: SqliteDatabase;
  private ready = false;
  private loadError: string | undefined;

  constructor(ledger: MemoryLedger) {
    this.ledger = ledger;
    this.db = getLedgerDatabase(ledger);
    this.ensureReady();
  }

  /** Load sqlite-vec and recreate derived metadata tables after an unavailable/corrupted state. */
  ensureReady(): boolean {
    if (this.ready) return true;
    try {
      const require = createRequire(import.meta.url);
      const sqliteVec = require('sqlite-vec') as SqliteVecModule;
      if (typeof sqliteVec.load !== 'function') throw new Error('sqlite-vec load() is unavailable');
      sqliteVec.load(this.db);
      this.db.exec(VECTOR_SCHEMA_SQL);
      this.ready = true;
      this.loadError = undefined;
      return true;
    } catch (error) {
      this.ready = false;
      this.loadError = errorMessage(error);
      return false;
    }
  }

  get available(): boolean { return this.ready; }
  get error(): string | undefined { return this.loadError; }

  /** Number of vec0 rows stored for a dimension (used by read-only consistency verification). */
  vectorRowCount(dimension: number): number {
    if (!this.ready) throw new Error(this.loadError ?? 'vector-index-unavailable');
    const table = vecTableName(dimension);
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n?: number | bigint } | undefined;
    return Number(row?.n ?? 0);
  }

  private ensureVecTable(dimension: number): string {
    const name = vecTableName(dimension);
    // IF NOT EXISTS is idempotent and also recreates a derived vec0 table dropped externally.
    this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${name} USING vec0(embedding float[${dimension}])`);
    return name;
  }

  activeSpace(): MemoryEmbeddingSpace | null {
    if (!this.ready) return null;
    const row = this.db.prepare(
      'SELECT model, dimension, text_version, generation FROM vector_spaces WHERE active = 1 ORDER BY updated_at DESC LIMIT 1',
    ).get() as { model: string; dimension: number; text_version: string; generation: string } | undefined;
    if (row === undefined) return null;
    return { model: row.model, dimension: Number(row.dimension), textVersion: row.text_version, generation: row.generation };
  }

  activateSpace(space: VectorSpaceInput, generation: string, now: string): void {
    if (!this.ready) return;
    this.ensureVecTable(space.dimension);
    this.db.prepare(
      'UPDATE vector_spaces SET active = 0, updated_at = ? WHERE active = 1 AND NOT (model = ? AND dimension = ? AND text_version = ?)',
    ).run(now, space.model, space.dimension, space.textVersion);
    this.db.prepare(`
      INSERT INTO vector_spaces(model, dimension, text_version, generation, active, updated_at)
      VALUES (?, ?, ?, ?, 1, ?)
      ON CONFLICT(model, dimension, text_version) DO UPDATE SET
        generation = excluded.generation, active = 1, updated_at = excluded.updated_at
    `).run(space.model, space.dimension, space.textVersion, generation, now);
  }

  markAllStale(now: string): void {
    if (!this.ready) return;
    this.db.prepare('UPDATE vector_entries SET stale = 1, updated_at = ? WHERE stale = 0').run(now);
  }

  pendingCommitments(space: VectorSpaceInput): CommitmentRow[] {
    if (!this.ready) return [];
    return this.db.prepare(`
      SELECT c.* FROM commitments c
      LEFT JOIN evidence e ON e.id = c.evidence_id
      LEFT JOIN vector_entries v ON v.commitment_id = c.id
        AND v.model = ? AND v.dimension = ? AND v.text_version = ? AND v.stale = 0
      WHERE COALESCE(c.sensitivity, 'normal') <> 'secret'
        AND COALESCE(e.sensitivity, 'normal') <> 'secret'
        AND (v.rowid IS NULL OR v.content_hash <> c.content_hash)
      ORDER BY c.id ASC
    `).all(space.model, space.dimension, space.textVersion) as unknown as CommitmentRow[];
  }

  allCommitments(): CommitmentRow[] {
    if (!this.ready) return [];
    return this.db.prepare(`
      SELECT c.* FROM commitments c
      LEFT JOIN evidence e ON e.id = c.evidence_id
      WHERE COALESCE(c.sensitivity, 'normal') <> 'secret'
        AND COALESCE(e.sensitivity, 'normal') <> 'secret'
      ORDER BY c.id ASC
    `).all() as unknown as CommitmentRow[];
  }

  private deleteEntryRow(rowid: number, dimension: number): void {
    const table = this.ensureVecTable(dimension);
    // node:sqlite requires a BigInt parameter for vec0 integer rowids.
    this.db.prepare(`DELETE FROM ${table} WHERE rowid = ?`).run(BigInt(rowid));
    this.db.prepare('DELETE FROM vector_entries WHERE rowid = ?').run(rowid);
  }

  private spaceIsActive(space: VectorSpaceInput): boolean {
    const row = this.db.prepare(
      'SELECT active FROM vector_spaces WHERE model = ? AND dimension = ? AND text_version = ?',
    ).get(space.model, space.dimension, space.textVersion) as { active?: number | bigint } | undefined;
    return row !== undefined && Number(row.active) === 1;
  }

  private insertEntry(item: VectorBatchItem, space: VectorSpaceInput, generation: string, now: string, accepts: VectorBatchValidator): boolean {
    // A delete, content change or policy revocation can land while the provider is awaiting the
    // network. The caller's validator re-reads the authoritative row and current policy in the
    // same SQLite transaction as this insert, so a stale result is dropped instead of resurrected.
    if (!accepts(item)) return false;
    const vector = validateVector(item.vector, space.dimension);
    const table = this.ensureVecTable(space.dimension);
    const existing = this.db.prepare(
      'SELECT rowid, dimension FROM vector_entries WHERE commitment_id = ? AND model = ? AND dimension = ? AND text_version = ?',
    ).get(item.commitmentId, space.model, space.dimension, space.textVersion) as { rowid: number; dimension: number } | undefined;
    if (existing !== undefined) this.deleteEntryRow(Number(existing.rowid), Number(existing.dimension));
    const result = this.db.prepare(`
      INSERT INTO vector_entries(commitment_id, model, dimension, text_version, generation, stale, content_hash, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)
    `).run(item.commitmentId, space.model, space.dimension, space.textVersion, generation, item.contentHash, now, now);
    // node:sqlite binds JS numbers as floats; vec0 primary keys must be bound as BigInt.
    const rowid = BigInt(result.lastInsertRowid);
    this.db.prepare(`INSERT INTO ${table}(rowid, embedding) VALUES (?, ?)`).run(rowid, JSON.stringify(vector));
    return true;
  }

  /** Insert or replace one validated batch of vectors for an active space and advance its generation label. */
  writeVectors(items: readonly VectorBatchItem[], space: VectorSpaceInput, generation: string, now: string, accepts: VectorBatchValidator): number {
    if (!this.ready) return 0;
    this.ensureVecTable(space.dimension);
    let written = 0;
    this.ledger.transaction(() => {
      if (!this.spaceIsActive(space)) return;
      for (const item of items) {
        if (this.insertEntry(item, space, generation, now, accepts)) written += 1;
      }
      // A skipped-only batch (all rows deleted, changed or now out of policy) must not advance
      // the space generation or its updated_at timestamp.
      if (written > 0) {
        this.db.prepare(
          'UPDATE vector_spaces SET generation = ?, updated_at = ? WHERE model = ? AND dimension = ? AND text_version = ?',
        ).run(generation, now, space.model, space.dimension, space.textVersion);
      }
    });
    return written;
  }

  /** Replace every vector of one active space (full recompute) inside one transaction, skipping invalid rows. */
  replaceSpaceVectors(items: readonly VectorBatchItem[], space: VectorSpaceInput, generation: string, now: string, accepts: VectorBatchValidator): number {
    if (!this.ready) return 0;
    this.ensureVecTable(space.dimension);
    let written = 0;
    this.ledger.transaction(() => {
      if (!this.spaceIsActive(space)) return;
      const table = vecTableName(space.dimension);
      // Remove vec0 rows that have no metadata (for example after a crash or a partial old delete)
      // so a full rebuild cannot leave invisible orphan rows behind.
      const knownRowids = new Set((this.db.prepare('SELECT rowid FROM vector_entries WHERE dimension = ?').all(space.dimension) as unknown as {
        rowid: number | bigint;
      }[]).map((row) => String(row.rowid)));
      const vecRows = this.db.prepare(`SELECT rowid FROM ${table}`).all() as unknown as { rowid: number | bigint }[];
      const delOrphan = this.db.prepare(`DELETE FROM ${table} WHERE rowid = ?`);
      for (const row of vecRows) {
        if (!knownRowids.has(String(row.rowid))) delOrphan.run(BigInt(row.rowid));
      }
      const old = this.db.prepare(
        'SELECT rowid FROM vector_entries WHERE model = ? AND dimension = ? AND text_version = ?',
      ).all(space.model, space.dimension, space.textVersion) as unknown as { rowid: number }[];
      const delVec = this.db.prepare(`DELETE FROM ${table} WHERE rowid = ?`);
      for (const row of old) delVec.run(BigInt(row.rowid));
      this.db.prepare('DELETE FROM vector_entries WHERE model = ? AND dimension = ? AND text_version = ?')
        .run(space.model, space.dimension, space.textVersion);
      for (const item of items) {
        if (this.insertEntry(item, space, generation, now, accepts)) written += 1;
      }
      if (written > 0) {
        this.db.prepare(
          'UPDATE vector_spaces SET generation = ?, active = 1, updated_at = ? WHERE model = ? AND dimension = ? AND text_version = ?',
        ).run(generation, now, space.model, space.dimension, space.textVersion);
      }
    });
    return written;
  }

  /** KNN over the hard-filtered candidate set only; other spaces and stale rows are excluded by SQL. */
  search(vector: readonly number[], space: VectorSpaceInput, filter: HardFilterInput, limit: number): VectorSearchHit[] {
    if (!this.ready) return [];
    const query = validateVector(vector, space.dimension);
    const table = this.ensureVecTable(space.dimension);
    const where = buildHardFilterSql(filter);
    if (where.empty) return [];
    const subquery = `
      SELECT m2.rowid FROM vector_entries m2
      JOIN commitments c ON c.id = m2.commitment_id
      LEFT JOIN evidence e ON e.id = c.evidence_id
      WHERE m2.model = ? AND m2.dimension = ? AND m2.text_version = ? AND m2.stale = 0
        AND m2.content_hash = c.content_hash
        AND ${where.clauses.join(' AND ')}
    `;
    const candidateCount = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM (${subquery})`).get(
      space.model, space.dimension, space.textVersion, ...where.params,
    ) as { n?: number | bigint } | undefined)?.n ?? 0);
    if (candidateCount === 0) return [];
    const k = Math.max(1, Math.min(limit, candidateCount));
    const rows = this.db.prepare(`
      SELECT v.rowid AS rowid, v.distance AS distance, m.commitment_id AS commitment_id
      FROM ${table} v
      JOIN vector_entries m ON m.rowid = v.rowid
      WHERE v.embedding MATCH ? AND v.k = ?
        AND v.rowid IN (${subquery})
      ORDER BY v.distance ASC, m.commitment_id ASC
    `).all(JSON.stringify(query), k, space.model, space.dimension, space.textVersion, ...where.params) as unknown as {
      commitment_id: string;
      distance: number;
    }[];
    return rows.map((row) => ({ commitmentId: row.commitment_id, distance: Number(row.distance) }));
  }

  counts(space: VectorSpaceInput | null): { fresh: number; stale: number; pending: number } {
    if (!this.ready) return { fresh: 0, stale: 0, pending: 0 };
    const stale = Number((this.db.prepare('SELECT COUNT(*) AS n FROM vector_entries WHERE stale = 1').get() as { n?: number | bigint } | undefined)?.n ?? 0);
    if (space === null) return { fresh: 0, stale, pending: 0 };
    const fresh = Number((this.db.prepare(`
      SELECT COUNT(*) AS n FROM vector_entries v JOIN commitments c ON c.id = v.commitment_id
      WHERE v.model = ? AND v.dimension = ? AND v.text_version = ? AND v.stale = 0 AND v.content_hash = c.content_hash
    `).get(space.model, space.dimension, space.textVersion) as { n?: number | bigint } | undefined)?.n ?? 0);
    return { fresh, stale, pending: this.pendingCommitments(space).length };
  }

  staleOnlyCommitmentIds(space: VectorSpaceInput): Set<string> {
    if (!this.ready) return new Set();
    const rows = this.db.prepare(`
      SELECT DISTINCT v.commitment_id AS commitment_id FROM vector_entries v
      JOIN commitments c ON c.id = v.commitment_id
      WHERE v.stale = 1
        AND NOT EXISTS (
          SELECT 1 FROM vector_entries f
          WHERE f.commitment_id = v.commitment_id AND f.model = ? AND f.dimension = ? AND f.text_version = ?
            AND f.stale = 0 AND f.content_hash = c.content_hash
        )
    `).all(space.model, space.dimension, space.textVersion) as unknown as { commitment_id: string }[];
    return new Set(rows.map((row) => row.commitment_id));
  }

  listEntries(): MemoryVectorEntry[] {
    if (!this.ready) return [];
    const rows = this.db.prepare(
      'SELECT commitment_id, model, dimension, text_version, generation, stale, content_hash FROM vector_entries ORDER BY commitment_id ASC, model ASC, dimension ASC, text_version ASC',
    ).all() as unknown as {
      commitment_id: string; model: string; dimension: number; text_version: string; generation: string; stale: number; content_hash: string;
    }[];
    return rows.map((row) => ({
      commitmentId: row.commitment_id,
      model: row.model,
      dimension: Number(row.dimension),
      textVersion: row.text_version,
      generation: row.generation,
      stale: Number(row.stale) === 1,
      contentHash: row.content_hash,
    }));
  }

  removeCommitment(commitmentId: string): void {
    if (!this.ready) return;
    const entries = this.db.prepare(
      'SELECT rowid, dimension FROM vector_entries WHERE commitment_id = ?',
    ).all(commitmentId) as unknown as { rowid: number; dimension: number }[];
    if (entries.length === 0) return;
    this.ledger.transaction(() => {
      for (const entry of entries) this.deleteEntryRow(Number(entry.rowid), Number(entry.dimension));
    });
  }

  /**
   * Hard-delete helper: remove vec0 rows (when loaded) and always remove vector metadata rows.
   * Runs inside the caller's transaction; no nested transaction is started here.
   */
  purgeCommitment(commitmentId: string): { entries: number; rows: number; warnings: string[] } {
    const warnings: string[] = [];
    let entries = 0;
    let rows = 0;
    let records: { rowid: number; dimension: number }[] = [];
    try {
      records = this.db.prepare('SELECT rowid, dimension FROM vector_entries WHERE commitment_id = ?')
        .all(commitmentId) as unknown as { rowid: number; dimension: number }[];
    } catch { /* derived metadata table is absent */ }
    if (this.ready) {
      for (const record of records) {
        try {
          const table = this.ensureVecTable(Number(record.dimension));
          // node:sqlite requires a BigInt parameter for vec0 integer rowids.
          this.db.prepare(`DELETE FROM ${table} WHERE rowid = ?`).run(BigInt(record.rowid));
          rows += 1;
        } catch {
          warnings.push('vec-row-purge-failed');
        }
      }
    } else if (records.length > 0) {
      warnings.push('vec-unavailable-rows-not-purged');
    }
    try {
      entries = Number(this.db.prepare('DELETE FROM vector_entries WHERE commitment_id = ?').run(commitmentId).changes);
    } catch { /* derived metadata table is absent */ }
    return { entries, rows, warnings };
  }
}
