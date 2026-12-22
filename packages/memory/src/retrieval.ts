/** Local hybrid retrieval: hard-filtered FTS5 + optional vec0 KNN + bounded typed-edge graph expansion + local fusion. */
import type { SqliteDatabase } from './sqlite-backend.ts';
import { randomUUID } from 'node:crypto';
import {
  MemoryError,
  type MemoryEmbeddingProvider,
  type MemoryEmbeddingSpace,
  type MemoryKind,
  type MemoryRetrievalStatus,
  type MemorySensitivity,
  type MemoryStatus,
  type MemoryVectorEntry,
  type MemoryRelation,
  type RetrievalConsistencyReport,
  type RetrievalRebuildReport,
} from './contracts.ts';
import { buildHardFilterSql, type HardFilterInput } from './filters.ts';
import { containsSecretLikeText } from './secrets.ts';
import { safeErrorCode } from './diagnostics.ts';
import { fuseCandidates, type FusionCandidateInput, type RetrievalSource } from './fusion.ts';
import { DEFAULT_GRAPH_DEPTH, GraphIndex, type GraphExpansionHit } from './graph-index.ts';
import type { CommitmentRow, MemoryLedger } from './ledger.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import {
  EMBEDDING_BATCH_SIZE,
  EMBEDDING_TEXT_VERSION,
  VectorIndex,
  embeddingText,
  newVectorGeneration,
  normalizeEmbeddingSpace,
  validateVector,
  type VectorBatchItem,
  type VectorSpaceInput,
} from './vector-index.ts';

export const FTS_TABLE_NAME = 'commitment_fts';

/**
 * FTS5 virtual table (a derived, rebuildable index; authoritative data stays in `commitments`).
 * Tokens are pre-normalised in TypeScript: Latin identifiers stay whole tokens (the unicode61
 * tokenizer splits them on separators into adjacent phrase tokens) while Han runs contribute
 * bigrams plus unigrams, so short (1-2 char), long and mixed queries all hit the same FTS5 index.
 */
const FTS_SCHEMA_SQL = `CREATE VIRTUAL TABLE IF NOT EXISTS commitment_fts USING fts5(commitment_id UNINDEXED, tokens, tokenize = 'unicode61 remove_diacritics 2')`;

interface TextRun {
  readonly kind: 'han' | 'word';
  readonly value: string;
}

function isHanChar(ch: string): boolean {
  return /\p{Script=Han}/u.test(ch);
}

function isWordChar(ch: string): boolean {
  return !isHanChar(ch) && /[\p{L}\p{N}_-]/u.test(ch);
}

function textRuns(text: string): TextRun[] {
  const normalized = text.normalize('NFKC').toLowerCase();
  const runs: TextRun[] = [];
  let kind: 'han' | 'word' | null = null;
  let buffer = '';
  const flush = (): void => {
    if (buffer.length > 0 && kind !== null) runs.push({ kind, value: buffer });
    buffer = '';
    kind = null;
  };
  for (const ch of normalized) {
    const nextKind: 'han' | 'word' | null = isHanChar(ch) ? 'han' : isWordChar(ch) ? 'word' : null;
    if (nextKind === null) { flush(); continue; }
    if (nextKind !== kind) { flush(); kind = nextKind; }
    buffer += ch;
  }
  flush();
  return runs;
}

/** Token stream written into the FTS5 table. Han runs contribute bigrams first (kept adjacent for phrase scoring) then unigrams. */
export function indexTokens(text: string): string {
  const tokens: string[] = [];
  for (const run of textRuns(text)) {
    if (run.kind === 'han') {
      const chars = Array.from(run.value);
      for (let index = 0; index + 1 < chars.length; index += 1) {
        const left = chars[index];
        const right = chars[index + 1];
        if (left !== undefined && right !== undefined) tokens.push(left + right);
      }
      for (const ch of chars) tokens.push(ch);
    } else {
      tokens.push(run.value);
    }
  }
  return tokens.join(' ');
}

/** Query tokens mirror the index: bigrams for Han runs of length >= 2, unigrams for 1-char runs, whole Latin identifiers. */
export function queryTokens(query: string): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  const add = (token: string): void => {
    if (token.length > 0 && /[\p{L}\p{N}]/u.test(token) && !seen.has(token)) {
      seen.add(token);
      tokens.push(token);
    }
  };
  for (const run of textRuns(query)) {
    if (run.kind === 'han') {
      const chars = Array.from(run.value);
      if (chars.length === 1) {
        const only = chars[0];
        if (only !== undefined) add(only);
      } else {
        for (let index = 0; index + 1 < chars.length; index += 1) {
          const left = chars[index];
          const right = chars[index + 1];
          if (left !== undefined && right !== undefined) add(left + right);
        }
      }
    } else {
      add(run.value);
    }
  }
  return tokens;
}

export function ftsMatchExpression(tokens: readonly string[]): string {
  return tokens.map((token) => `"${token.replace(/"/gu, '""')}"`).join(' OR ');
}

function tokenMatchesHaystack(token: string, haystack: string): boolean {
  if (haystack.includes(token)) return true;
  if (/\p{Script=Han}/u.test(token)) return false;
  const parts = token.split(/[^\p{L}\p{N}]+/u).filter((part) => part.length > 0);
  return parts.length > 1 && parts.every((part) => haystack.includes(part));
}

/** Conservative character-based token estimate (Han chars count as one, other chars as a quarter). */
export function estimateTokens(text: string): number {
  let units = 0;
  for (const ch of text) units += isHanChar(ch) ? 1 : 0.25;
  return Math.max(1, Math.ceil(units));
}

function fallbackTerms(query: string): string[] {
  const lower = query.toLowerCase();
  const words = lower.split(/[^\p{L}\p{N}_-]+/u).filter((part) => part.length > 0);
  const terms = new Set<string>(words);
  for (const word of words) {
    if (/^[\p{Script=Han}]+$/u.test(word) && word.length > 2) {
      for (let index = 0; index < word.length - 1; index += 1) terms.add(word.slice(index, index + 2));
    }
  }
  return [...terms];
}

function errorMessage(error: unknown): string {
  return safeErrorCode(error, 'retrieval-failed');
}

export interface RetrievalSearchInput extends HardFilterInput {
  readonly query: string;
  readonly limit: number;
  readonly candidatePool?: number | undefined;
  readonly graphDepth?: number | undefined;
  readonly relations?: readonly string[] | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Local-only recall fallback: never syncs pending vectors or requests a query embedding. */
  readonly localOnly?: boolean | undefined;
}

export interface RetrievalHit {
  readonly row: CommitmentRow;
  readonly score: number;
  readonly ftsRank?: number | undefined;
  readonly vectorRank?: number | undefined;
  readonly graphDepth?: number | undefined;
  readonly sources: readonly RetrievalSource[];
}

export interface RetrievalOutcome {
  readonly hits: readonly RetrievalHit[];
  readonly total: number;
  readonly staleIds: ReadonlySet<string>;
  readonly degraded: readonly string[];
}

interface LexicalCandidate {
  readonly row: CommitmentRow;
  readonly score: number;
  readonly bm25: number;
}

export interface RetrievalIndexOptions {
  readonly clock?: (() => Date) | undefined;
  readonly claimKey?: ((content: string) => { key: string; value: string } | undefined) | undefined;
  readonly idGenerator?: ((prefix?: string) => string) | undefined;
}

export class RetrievalIndex {
  private readonly ledger: MemoryLedger;
  private readonly db: SqliteDatabase;
  private readonly clock: () => Date;
  private readonly idGenerator: (prefix?: string) => string;
  private ftsAvailable = false;
  private readonly vectorIndex: VectorIndex;
  private readonly graphIndex: GraphIndex;
  private provider: MemoryEmbeddingProvider | undefined;
  private vectorError: string | undefined;

  constructor(ledger: MemoryLedger, options: RetrievalIndexOptions = {}) {
    this.ledger = ledger;
    this.db = getLedgerDatabase(ledger);
    this.clock = options.clock ?? (() => new Date());
    this.idGenerator = options.idGenerator ?? (() => randomUUID());
    try {
      this.db.exec(FTS_SCHEMA_SQL);
      this.ftsAvailable = true;
    } catch {
      this.ftsAvailable = false;
    }
    this.vectorIndex = new VectorIndex(ledger);
    this.graphIndex = new GraphIndex(ledger, { claimKey: options.claimKey, idGenerator: this.idGenerator });
  }

  get vectorAvailable(): boolean { return this.vectorIndex.available; }
  get vectorLoadError(): string | undefined { return this.vectorIndex.error; }
  get graphAvailable(): boolean { return this.graphIndex.available; }

  private count(sql: string): number {
    const row = this.db.prepare(sql).get() as { n?: number | bigint } | undefined;
    return Number(row?.n ?? 0);
  }

  private ensureFtsReady(): void {
    if (this.ftsAvailable) return;
    try {
      this.db.exec(FTS_SCHEMA_SQL);
      this.ftsAvailable = true;
    } catch {
      this.ftsAvailable = false;
    }
  }

  private syncFtsIfNeeded(): void {
    const commitments = this.count('SELECT COUNT(*) AS n FROM commitments');
    const indexed = this.count('SELECT COUNT(*) AS n FROM commitment_fts');
    if (commitments !== indexed) this.rebuildFts();
  }

  /** Derived indexes can be rebuilt from the ledger at any time; resync when row counts drift. */
  syncIfNeeded(): void {
    try {
      this.ensureFtsReady();
      if (this.ftsAvailable) this.syncFtsIfNeeded();
    } catch {
      this.ftsAvailable = false;
      try { this.ensureFtsReady(); if (this.ftsAvailable) this.rebuildFts(); } catch { this.ftsAvailable = false; }
    }
    try { this.graphIndex.syncIfNeeded(); } catch { /* graph degraded; FTS still usable */ }
  }

  private rebuildFts(): void {
    this.ledger.transaction(() => {
      this.db.exec('DELETE FROM commitment_fts');
      const rows = this.db.prepare('SELECT id, content, excerpt FROM commitments ORDER BY id ASC').all() as unknown as { id: string; content: string; excerpt: string }[];
      const insert = this.db.prepare('INSERT INTO commitment_fts(commitment_id, tokens) VALUES (?, ?)');
      for (const row of rows) insert.run(row.id, indexTokens(`${row.content}\n${row.excerpt}`));
    });
    this.ftsAvailable = true;
  }

  indexCommitment(row: Pick<CommitmentRow, 'id' | 'content' | 'excerpt'>): void {
    if (!this.ftsAvailable) return;
    try {
      this.db.prepare('DELETE FROM commitment_fts WHERE commitment_id = ?').run(row.id);
      this.db.prepare('INSERT INTO commitment_fts(commitment_id, tokens) VALUES (?, ?)').run(row.id, indexTokens(`${row.content}\n${row.excerpt}`));
    } catch {
      this.ftsAvailable = false;
    }
  }

  removeCommitment(id: string): void {
    if (this.ftsAvailable) {
      try { this.db.prepare('DELETE FROM commitment_fts WHERE commitment_id = ?').run(id); } catch { this.ftsAvailable = false; }
    }
    try { this.vectorIndex.removeCommitment(id); } catch { /* derived vector cleanup is best effort */ }
    try { this.graphIndex.removeCommitment(id); } catch { /* rebuilt later */ }
  }

  /**
   * Hard-delete helper used inside the caller's single transaction. Removes the commitment from
   * FTS5, vec0 + vector metadata and the typed-edge graph (including edges for deleted evidence).
   * Failures in one derived path are reported as warnings so the authoritative delete can proceed.
   */
  purgeCommitment(commitmentId: string, evidenceIds: readonly string[] = []): {
    fts: number; vectorEntries: number; vectorRows: number; graphEdges: number; relations: number; warnings: string[];
  } {
    const warnings: string[] = [];
    let fts = 0;
    try {
      this.db.exec(FTS_SCHEMA_SQL);
      this.ftsAvailable = true;
      fts = Number(this.db.prepare('DELETE FROM commitment_fts WHERE commitment_id = ?').run(commitmentId).changes);
    } catch {
      warnings.push('fts-purge-failed');
      this.ftsAvailable = false;
    }
    const vector = this.vectorIndex.purgeCommitment(commitmentId);
    const graph = this.graphIndex.purgeCommitment(commitmentId, evidenceIds);
    warnings.push(...vector.warnings, ...graph.warnings);
    return {
      fts, vectorEntries: vector.entries, vectorRows: vector.rows, graphEdges: graph.edges, relations: graph.relations, warnings,
    };
  }

  /**
   * Hard-delete helper for envelope evidence removed without a commitment. Only evidence-node
   * graph edges/relations are affected; there is no commitment id sentinel.
   */
  purgeEvidence(evidenceIds: readonly string[]): { graphEdges: number; relations: number; warnings: string[] } {
    const graph = this.graphIndex.purgeEvidence(evidenceIds);
    return { graphEdges: graph.edges, relations: graph.relations, warnings: [...graph.warnings] };
  }

  private hardFilter(input: HardFilterInput): { clauses: readonly string[]; params: readonly (string | number)[]; empty: boolean } {
    return buildHardFilterSql(input);
  }

  private allowedCommitmentIds(input: HardFilterInput): Set<string> {
    const filter = this.hardFilter(input);
    if (filter.empty) return new Set();
    const rows = this.db.prepare(`
      SELECT c.id AS id FROM commitments c
      LEFT JOIN evidence e ON e.id = c.evidence_id
      WHERE ${filter.clauses.join(' AND ')}
    `).all(...filter.params) as unknown as { id: string }[];
    return new Set(rows.map((row) => row.id));
  }

  private ftsSearch(input: RetrievalSearchInput, pool: number): LexicalCandidate[] {
    const tokens = queryTokens(input.query);
    if (tokens.length === 0) return [];
    const filter = this.hardFilter(input);
    if (filter.empty) return [];
    const where = ['commitment_fts MATCH ?', ...filter.clauses].join(' AND ');
    const params: (string | number)[] = [ftsMatchExpression(tokens), ...filter.params];
    const rows = this.db.prepare(`
      SELECT c.*, bm25(commitment_fts) AS fts_rank FROM commitment_fts
      JOIN commitments c ON c.id = commitment_fts.commitment_id
      LEFT JOIN evidence e ON e.id = c.evidence_id
      WHERE ${where}
      ORDER BY fts_rank ASC, c.updated_at DESC, c.id ASC LIMIT ?
    `).all(...params, pool) as unknown as (CommitmentRow & { fts_rank?: number })[];
    const lowerQuery = input.query.trim().toLowerCase();
    const candidates: LexicalCandidate[] = rows.map((row) => {
      const haystack = `${row.content}\n${row.excerpt}`.toLowerCase();
      let score = haystack.includes(lowerQuery) ? 100 : 0;
      for (const token of tokens) if (tokenMatchesHaystack(token, haystack)) score += 2;
      if (row.status === 'active') score += 1;
      const bm25 = typeof row.fts_rank === 'number' ? row.fts_rank : 0;
      return { row, score, bm25 };
    });
    candidates.sort((left, right) => right.score - left.score
      || left.bm25 - right.bm25
      || right.row.updated_at.localeCompare(left.row.updated_at)
      || left.row.id.localeCompare(right.row.id));
    return candidates;
  }

  private fallbackLexicalCandidates(input: RetrievalSearchInput, pool: number, allowedIds: ReadonlySet<string>): LexicalCandidate[] {
    const terms = fallbackTerms(input.query);
    const lowerQuery = input.query.trim().toLowerCase();
    const candidates: LexicalCandidate[] = [];
    for (const row of this.ledger.listCommitments()) {
      if (!allowedIds.has(row.id)) continue;
      const haystack = `${row.content}\n${row.excerpt}`.toLowerCase();
      let score = haystack.includes(lowerQuery) ? 100 : 0;
      for (const term of terms) if (haystack.includes(term)) score += 2;
      if (score <= 0) continue;
      if (row.status === 'active') score += 1;
      candidates.push({ row, score, bm25: 0 });
    }
    candidates.sort((left, right) => right.score - left.score
      || right.row.updated_at.localeCompare(left.row.updated_at)
      || left.row.id.localeCompare(right.row.id));
    return candidates.slice(0, pool);
  }

  /**
   * Register the provider and select its vector space synchronously. Pending/full vector work
   * is always reconciled by the service-owned background sync, never awaited inside activation
   * or a tool write.
   */
  async setEmbeddingProvider(provider: MemoryEmbeddingProvider | undefined): Promise<void> {
    if (provider === undefined) {
      this.provider = undefined;
      return;
    }
    const space = normalizeEmbeddingSpace(provider);
    this.provider = provider;
    if (!this.vectorIndex.available) return;
    const now = this.clock().toISOString();
    const current = this.vectorIndex.activeSpace();
    const sameSpace = current !== null && current.model === space.model && current.dimension === space.dimension && current.textVersion === space.textVersion;
    try {
      if (!sameSpace) {
        this.ledger.transaction(() => {
          this.vectorIndex.markAllStale(now);
          this.vectorIndex.activateSpace(space, newVectorGeneration(this.idGenerator), now);
        });
      }
      this.vectorError = undefined;
    } catch (error) {
      this.vectorError = errorMessage(error);
    }
  }

  /** Per-request batch size for this provider (never above the hard cap of 32). */
  private embeddingBatchSize(provider: MemoryEmbeddingProvider): number {
    const requested = provider.batchSize;
    if (typeof requested === 'number' && Number.isInteger(requested) && requested > 0) {
      return Math.min(EMBEDDING_BATCH_SIZE, requested);
    }
    return EMBEDDING_BATCH_SIZE;
  }

  /** External-inference gate for one commitment: never secret sensitivity, credential-shaped text or an off scope. */
  private embeddableRow(provider: MemoryEmbeddingProvider, row: CommitmentRow): boolean {
    if (row.sensitivity === 'secret') return false;
    const text = embeddingText(row);
    if (containsSecretLikeText(text)) return false;
    if (provider.allowsText !== undefined) {
      try {
        if (provider.allowsText(text, { scopeType: row.scope_type, scopeId: row.scope_id }) === false) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  /**
   * Re-read the authoritative commitment, its evidence sensitivity, current content hash and the
   * provider's live policy gate. Called before each batch send and again inside every vector
   * write transaction: a delete, content change or scope-policy change while a provider is hanging
   * must never let an old snapshot write a vector or send the row in a later batch.
   */
  private freshEmbeddableRow(provider: MemoryEmbeddingProvider, commitmentId: string, contentHash: string): CommitmentRow | undefined {
    const row = this.db.prepare(`
      SELECT c.*, COALESCE(e.sensitivity, 'normal') AS evidence_sensitivity
      FROM commitments c
      LEFT JOIN evidence e ON e.id = c.evidence_id
      WHERE c.id = ?
    `).get(commitmentId) as (CommitmentRow & { evidence_sensitivity?: string | null }) | undefined;
    if (row === undefined || row.content_hash !== contentHash || row.evidence_sensitivity === 'secret') return undefined;
    if (!this.embeddableRow(provider, row)) return undefined;
    return row;
  }

  /** Validator evaluated inside the vector write transaction (same SQLite connection as the ledger). */
  private vectorItemStillAuthorized(provider: MemoryEmbeddingProvider, space: VectorSpaceInput, item: VectorBatchItem): boolean {
    if (this.provider !== provider) return false;
    const active = this.vectorIndex.activeSpace();
    if (active === null || active.model !== space.model || active.dimension !== space.dimension || active.textVersion !== space.textVersion) return false;
    return this.freshEmbeddableRow(provider, item.commitmentId, item.contentHash) !== undefined;
  }

  private pendingFor(provider: MemoryEmbeddingProvider, space: VectorSpaceInput): CommitmentRow[] {
    return this.vectorIndex.pendingCommitments(space).filter((row) => this.embeddableRow(provider, row));
  }

  private async syncPendingVectorsInternal(provider: MemoryEmbeddingProvider, space: VectorSpaceInput, signal?: AbortSignal): Promise<void> {
    const pending = this.pendingFor(provider, space);
    if (pending.length === 0) return;
    const batchSize = this.embeddingBatchSize(provider);
    for (let start = 0; start < pending.length; start += batchSize) {
      if (signal?.aborted === true) throw new Error('embedding aborted');
      // The pending list is only a hint: before sending every later batch, drop rows that no
      // longer exist, changed content or are now out of policy.
      const batch = pending.slice(start, start + batchSize)
        .map((row) => this.freshEmbeddableRow(provider, row.id, row.content_hash))
        .filter((row): row is CommitmentRow => row !== undefined);
      if (batch.length === 0) continue;
      const raw = await provider.embed(batch.map((row) => embeddingText(row)), signal === undefined ? undefined : { signal });
      if (!Array.isArray(raw) || raw.length !== batch.length) throw new Error('embedding batch size mismatch');
      const items: VectorBatchItem[] = batch.map((row, index) => ({
        commitmentId: row.id,
        contentHash: row.content_hash,
        vector: validateVector(raw[index], space.dimension),
      }));
      const now = this.clock().toISOString();
      this.vectorIndex.writeVectors(items, space, newVectorGeneration(this.idGenerator), now,
        (item) => this.vectorItemStillAuthorized(provider, space, item));
    }
  }

  private async recomputeVectorsInternal(provider: MemoryEmbeddingProvider, space: VectorSpaceInput): Promise<number> {
    const rows = this.vectorIndex.allCommitments().filter((row) => this.embeddableRow(provider, row));
    const items: VectorBatchItem[] = [];
    const batchSize = this.embeddingBatchSize(provider);
    for (let start = 0; start < rows.length; start += batchSize) {
      const batch = rows.slice(start, start + batchSize)
        .map((row) => this.freshEmbeddableRow(provider, row.id, row.content_hash))
        .filter((row): row is CommitmentRow => row !== undefined);
      if (batch.length === 0) continue;
      const raw = await provider.embed(batch.map((row) => embeddingText(row)));
      if (!Array.isArray(raw) || raw.length !== batch.length) throw new Error('embedding batch size mismatch');
      batch.forEach((row, index) => {
        items.push({ commitmentId: row.id, contentHash: row.content_hash, vector: validateVector(raw[index], space.dimension) });
      });
    }
    const now = this.clock().toISOString();
    return this.vectorIndex.replaceSpaceVectors(items, space, newVectorGeneration(this.idGenerator), now,
      (item) => this.vectorItemStillAuthorized(provider, space, item));
  }

  /** Embed commitments that have no fresh vector for the active space (write-side pending sync). */
  async syncEmbeddings(signal?: AbortSignal): Promise<void> {
    const provider = this.provider;
    if (provider === undefined || !this.vectorIndex.available) return;
    const active = this.vectorIndex.activeSpace();
    if (active === null) return;
    try {
      await this.syncPendingVectorsInternal(provider, active, signal);
      this.vectorError = undefined;
    } catch (error) {
      this.vectorError = errorMessage(error);
    }
  }

  /** Full recompute for the current embedding provider (marks old spaces stale on model switch). */
  async recomputeVectors(): Promise<void> {
    const provider = this.provider;
    if (provider === undefined || !this.vectorIndex.available) return;
    const space = normalizeEmbeddingSpace(provider);
    const now = this.clock().toISOString();
    const current = this.vectorIndex.activeSpace();
    const sameSpace = current !== null && current.model === space.model && current.dimension === space.dimension && current.textVersion === space.textVersion;
    try {
      if (!sameSpace) {
        this.ledger.transaction(() => {
          this.vectorIndex.markAllStale(now);
          this.vectorIndex.activateSpace(space, newVectorGeneration(this.idGenerator), now);
        });
      }
      await this.recomputeVectorsInternal(provider, space);
      this.vectorError = undefined;
    } catch (error) {
      this.vectorError = errorMessage(error);
    }
  }

  private async queryVectorFor(provider: MemoryEmbeddingProvider, query: string, space: MemoryEmbeddingSpace, signal?: AbortSignal): Promise<readonly number[] | undefined> {
    const vectors = await provider.embed([query], signal === undefined ? undefined : { signal });
    if (!Array.isArray(vectors) || vectors.length !== 1) return undefined;
    return validateVector(vectors[0], space.dimension);
  }

  async search(input: RetrievalSearchInput): Promise<RetrievalOutcome> {
    const degraded: string[] = [];
    const filter = this.hardFilter(input);
    if (filter.empty) return { hits: [], total: 0, staleIds: new Set(), degraded };
    const allowedIds = this.allowedCommitmentIds(input);
    if (allowedIds.size === 0) return { hits: [], total: 0, staleIds: new Set(), degraded };
    const limit = input.limit;
    const pool = Math.min(200, Math.max(input.candidatePool ?? 0, limit * 8, 50));

    let lexical: LexicalCandidate[] = [];
    let ftsWorked = false;
    try {
      this.ensureFtsReady();
      if (this.ftsAvailable) {
        this.syncFtsIfNeeded();
        lexical = this.ftsSearch(input, pool);
        ftsWorked = true;
      }
    } catch {
      this.ftsAvailable = false;
    }
    if (!ftsWorked) {
      try { lexical = this.fallbackLexicalCandidates(input, pool, allowedIds); } catch { lexical = []; }
      if (lexical.length > 0) degraded.push('fts-fallback');
    }
    lexical = lexical.filter((hit) => allowedIds.has(hit.row.id));

    let vectorHits: { commitmentId: string; distance: number }[] = [];
    const provider = input.localOnly === true ? undefined : this.provider;
    let activeSpace: MemoryEmbeddingSpace | null = null;
    if (provider !== undefined && this.vectorIndex.available) {
      try {
        await this.syncEmbeddings(input.signal);
        activeSpace = this.vectorIndex.activeSpace();
        if (activeSpace !== null) {
          let queryAllowed = !containsSecretLikeText(input.query);
          if (queryAllowed && provider.allowsQuery !== undefined) {
            try {
              queryAllowed = provider.allowsQuery(
                input.scopeKeys === undefined ? undefined : [...input.scopeKeys],
                input.scopeType,
              ) !== false;
            } catch {
              queryAllowed = false;
            }
          }
          if (queryAllowed) {
            const queryVector = input.signal?.aborted === true
              ? undefined
              : await this.queryVectorFor(provider, input.query, activeSpace, input.signal);
            if (queryVector !== undefined) {
              vectorHits = this.vectorIndex.search(queryVector, activeSpace, input, pool);
            }
          } else {
            degraded.push('external-inference-off');
          }
        }
      } catch {
        degraded.push('vector-failed');
      }
      vectorHits = vectorHits.filter((hit) => allowedIds.has(hit.commitmentId));
    }

    const graphDepth = input.graphDepth ?? DEFAULT_GRAPH_DEPTH;
    let graphHits: GraphExpansionHit[] = [];
    if (graphDepth > 0 && this.graphIndex.available && (input.relations === undefined || input.relations.length > 0)) {
      try {
        this.graphIndex.syncIfNeeded();
        const seedIds = [...new Set([
          ...lexical.slice(0, 50).map((hit) => hit.row.id),
          ...vectorHits.slice(0, 50).map((hit) => hit.commitmentId),
        ])];
        if (seedIds.length > 0) {
          graphHits = this.graphIndex.expand(seedIds, { maxDepth: graphDepth, relations: input.relations, allowedIds });
        }
      } catch {
        degraded.push('graph-failed');
      }
    }

    const candidates = new Map<string, FusionCandidateInput>();
    const rowById = new Map<string, CommitmentRow>();
    lexical.forEach((hit, index) => {
      rowById.set(hit.row.id, hit.row);
      candidates.set(hit.row.id, { id: hit.row.id, row: hit.row, fts: { rank: index + 1, score: hit.score } });
    });
    vectorHits.forEach((hit, index) => {
      const existing = candidates.get(hit.commitmentId);
      if (existing !== undefined) {
        candidates.set(hit.commitmentId, { ...existing, vector: { rank: index + 1, distance: hit.distance } });
      } else {
        const row = rowById.get(hit.commitmentId) ?? this.ledger.getCommitment(hit.commitmentId);
        if (row === undefined || !allowedIds.has(row.id)) return;
        rowById.set(row.id, row);
        candidates.set(row.id, { id: row.id, row, vector: { rank: index + 1, distance: hit.distance } });
      }
    });
    graphHits.forEach((hit) => {
      if (!allowedIds.has(hit.commitmentId)) return;
      const existing = candidates.get(hit.commitmentId);
      if (existing !== undefined) {
        if (existing.graph === undefined) candidates.set(hit.commitmentId, { ...existing, graph: { rank: hit.rank, depth: hit.depth } });
      } else {
        const row = rowById.get(hit.commitmentId) ?? this.ledger.getCommitment(hit.commitmentId);
        if (row === undefined) return;
        rowById.set(row.id, row);
        candidates.set(row.id, { id: row.id, row, graph: { rank: hit.rank, depth: hit.depth } });
      }
    });

    const fused = fuseCandidates([...candidates.values()], input.now);
    let staleIds: Set<string> = new Set();
    if (provider !== undefined && activeSpace !== null) {
      try { staleIds = this.vectorIndex.staleOnlyCommitmentIds(activeSpace); } catch { /* ignore */ }
    }
    const hits: RetrievalHit[] = fused.map((result) => ({
      row: result.row,
      score: result.score,
      ftsRank: result.ftsRank,
      vectorRank: result.vectorRank,
      graphDepth: result.graphDepth,
      sources: result.sources,
    }));
    return { hits, total: candidates.size, staleIds, degraded };
  }

  addRelation(input: { fromId: string; relation: string; toId: string; weight: number }, now: string): MemoryRelation {
    return this.graphIndex.addRelation(input, now);
  }

  listRelations(): MemoryRelation[] {
    return this.graphIndex.listRelations();
  }

  listVectorMetadata(): MemoryVectorEntry[] {
    return this.vectorIndex.listEntries();
  }

  status(): MemoryRetrievalStatus {
    const activeSpace = this.provider === undefined ? null : this.vectorIndex.activeSpace();
    const baseCounts = this.vectorIndex.counts(activeSpace);
    let pending = baseCounts.pending;
    if (activeSpace !== null && this.provider !== undefined) {
      try { pending = this.pendingFor(this.provider, activeSpace).length; } catch { /* keep raw pending count */ }
    }
    const counts = { fresh: baseCounts.fresh, stale: baseCounts.stale, pending };
    let indexed = 0;
    try { if (this.ftsAvailable) indexed = this.count('SELECT COUNT(*) AS n FROM commitment_fts'); } catch { /* unavailable */ }
    return {
      fts: { available: this.ftsAvailable, indexed },
      vectors: {
        available: this.vectorIndex.available,
        active: activeSpace,
        fresh: counts.fresh,
        stale: counts.stale,
        pending: counts.pending,
        error: this.vectorError ?? this.vectorIndex.error,
      },
      graph: { available: this.graphIndex.available, edges: this.graphIndex.edgeCount() },
    };
  }

  private ledgerSnapshot(): string {
    const row = this.db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM commitments) AS commitments,
        (SELECT COALESCE(SUM(LENGTH(content)), 0) FROM commitments) AS content_length,
        (SELECT COALESCE(MAX(updated_at), '') FROM commitments) AS updated_at,
        (SELECT COUNT(*) FROM evidence) AS evidence,
        (SELECT COUNT(*) FROM commitment_revisions) AS revisions,
        (SELECT COUNT(*) FROM memory_relations) AS relations
    `).get() as Record<string, unknown>;
    return JSON.stringify(row);
  }

  /** Rebuild FTS, graph and (with an embedding provider) vectors from the authoritative ledger. */
  async rebuild(): Promise<RetrievalRebuildReport> {
    const before = this.ledgerSnapshot();
    let fts: RetrievalRebuildReport['fts'] = { ok: false, indexed: 0 };
    try {
      // A rebuild recreates the derived FTS5 table even if it was dropped or corrupted.
      this.db.exec('DROP TABLE IF EXISTS commitment_fts');
      this.db.exec(FTS_SCHEMA_SQL);
      this.ftsAvailable = true;
      this.rebuildFts();
      fts = { ok: true, indexed: this.count('SELECT COUNT(*) AS n FROM commitment_fts') };
    } catch (error) {
      this.ftsAvailable = false;
      fts = { ok: false, indexed: 0, error: errorMessage(error) };
    }
    let graph: RetrievalRebuildReport['graph'] = { ok: false, edges: 0 };
    try {
      this.graphIndex.rebuild();
      graph = { ok: true, edges: this.graphIndex.edgeCount() };
    } catch (error) {
      graph = { ok: false, edges: this.graphIndex.edgeCount(), error: errorMessage(error) };
    }
    let vectors: RetrievalRebuildReport['vectors'] = { ok: true, indexed: 0, skipped: true };
    if (this.provider !== undefined) {
      try {
        if (!this.vectorIndex.ensureReady()) throw new Error('vector-index-unavailable');
        const space = normalizeEmbeddingSpace(this.provider);
        const active = this.vectorIndex.activeSpace();
        const sameSpace = active !== null && active.model === space.model && active.dimension === space.dimension && active.textVersion === space.textVersion;
        if (!sameSpace) {
          const now = this.clock().toISOString();
          this.ledger.transaction(() => {
            this.vectorIndex.markAllStale(now);
            this.vectorIndex.activateSpace(space, newVectorGeneration(), now);
          });
        }
        const indexed = await this.recomputeVectorsInternal(this.provider, space);
        vectors = { ok: true, indexed, skipped: false };
        this.vectorError = undefined;
      } catch (error) {
        this.vectorError = errorMessage(error);
        vectors = { ok: false, indexed: 0, skipped: false, error: this.vectorError };
      }
    }
    let ledgerIntact = true;
    try { ledgerIntact = this.ledgerSnapshot() === before; } catch { ledgerIntact = false; }
    return { fts, graph, vectors, ledgerIntact };
  }

  /** Read-only comparison of FTS5, vec0 metadata/rows and typed graph against authoritative rows. */
  verifyConsistency(): RetrievalConsistencyReport {
    const checkedAt = this.clock().toISOString();
    let before: string | undefined;
    try { before = this.ledgerSnapshot(); } catch { before = undefined; }
    const issues: string[] = [];
    const ledgerRows = this.db.prepare('SELECT id FROM commitments ORDER BY id ASC').all() as unknown as { id: string }[];
    const expectedIds = new Set(ledgerRows.map((row) => row.id));

    let fts: RetrievalConsistencyReport['fts'];
    try {
      const rows = this.db.prepare('SELECT commitment_id, COUNT(*) AS n FROM commitment_fts GROUP BY commitment_id').all() as unknown as {
        commitment_id: string; n: number | bigint;
      }[];
      const actualCounts = new Map(rows.map((row) => [row.commitment_id, Number(row.n)]));
      const missing = [...expectedIds].filter((id) => !actualCounts.has(id)).slice(0, 50);
      const extra = [...actualCounts.keys()].filter((id) => !expectedIds.has(id)).slice(0, 50);
      let duplicates = 0;
      let indexed = 0;
      for (const count of actualCounts.values()) {
        indexed += count;
        if (count > 1) duplicates += 1;
      }
      const ok = missing.length === 0 && extra.length === 0 && duplicates === 0 && indexed === expectedIds.size;
      if (missing.length > 0) issues.push(`fts-missing:${missing.length}`);
      if (extra.length > 0) issues.push(`fts-extra:${extra.length}`);
      if (duplicates > 0) issues.push(`fts-duplicates:${duplicates}`);
      if (indexed < expectedIds.size) issues.push(`fts-indexed-mismatch:${indexed}<${expectedIds.size}`);
      fts = { ok, expected: expectedIds.size, indexed, missing, extra, duplicates };
    } catch (error) {
      const code = errorMessage(error);
      issues.push('fts-unavailable');
      fts = { ok: false, expected: expectedIds.size, indexed: 0, missing: [], extra: [], duplicates: 0, error: code };
    }

    let graph: RetrievalConsistencyReport['graph'];
    try {
      const compared = this.graphIndex.consistency();
      const ok = compared.signatureOk && compared.missingEdges === 0 && compared.extraEdges === 0
        && compared.expectedEdges === compared.indexedEdges;
      if (compared.missingEdges > 0) issues.push(`graph-missing-edges:${compared.missingEdges}`);
      if (compared.extraEdges > 0) issues.push(`graph-extra-edges:${compared.extraEdges}`);
      if (!compared.signatureOk) issues.push('graph-signature-mismatch');
      if (compared.expectedEdges !== compared.indexedEdges && compared.missingEdges === 0 && compared.extraEdges === 0) {
        issues.push('graph-edge-count-mismatch');
      }
      graph = { ok, ...compared };
    } catch (error) {
      const code = errorMessage(error);
      issues.push('graph-unavailable');
      graph = { ok: false, expectedEdges: 0, indexedEdges: 0, missingEdges: 0, extraEdges: 0, signatureOk: false, error: code };
    }

    let vectors: RetrievalConsistencyReport['vectors'];
    try {
      const available = this.vectorIndex.available;
      if (!available) {
        issues.push('vectors-unavailable');
        vectors = {
          ok: false, available: false, active: null,
          providerModel: this.provider?.model ?? null, providerDimension: this.provider?.dimension ?? null,
          expected: 0, fresh: 0, stale: 0, pending: 0, hashMismatches: 0, orphanEntries: 0, rowMismatch: 0,
          error: this.vectorIndex.error ?? 'vector-index-unavailable',
        };
      } else {
        const provider = this.provider;
        const active = this.vectorIndex.activeSpace();
        const rawCounts = this.vectorIndex.counts(active);
        const all = this.vectorIndex.allCommitments();
        let allowed = all;
        if (provider !== undefined) {
          try { allowed = all.filter((row) => this.embeddableRow(provider, row)); } catch { allowed = []; }
        }
        let pending = 0;
        if (active !== null) {
          if (provider !== undefined) {
            try { pending = this.pendingFor(provider, active).length; } catch { pending = Math.max(0, allowed.length - rawCounts.fresh); }
          } else {
            pending = Math.max(0, allowed.length - rawCounts.fresh);
          }
        }
        const hashMismatches = Number((this.db.prepare(`
          SELECT COUNT(*) AS n FROM vector_entries v
          JOIN commitments c ON c.id = v.commitment_id
          WHERE v.stale = 0 AND v.content_hash <> c.content_hash
        `).get() as { n?: number | bigint } | undefined)?.n ?? 0);
        const orphanEntries = Number((this.db.prepare(`
          SELECT COUNT(*) AS n FROM vector_entries v
          LEFT JOIN commitments c ON c.id = v.commitment_id
          WHERE c.id IS NULL
        `).get() as { n?: number | bigint } | undefined)?.n ?? 0);
        let rowMismatch = 0;
        const dimensions = this.db.prepare('SELECT dimension, COUNT(*) AS n FROM vector_entries GROUP BY dimension').all() as unknown as {
          dimension: number; n: number | bigint;
        }[];
        for (const row of dimensions) {
          try {
            const vectorRows = this.vectorIndex.vectorRowCount(Number(row.dimension));
            rowMismatch += Math.abs(Number(row.n) - vectorRows);
          } catch {
            rowMismatch += Number(row.n);
          }
        }
        const providerModel = provider?.model ?? null;
        const providerDimension = provider?.dimension ?? null;
        let spaceMatches = true;
        let providerTextVersion = EMBEDDING_TEXT_VERSION;
        if (provider !== undefined) {
          try {
            const space = normalizeEmbeddingSpace(provider);
            providerTextVersion = space.textVersion;
            spaceMatches = active !== null && active.model === space.model && active.dimension === space.dimension && active.textVersion === space.textVersion;
          } catch {
            spaceMatches = false;
          }
        }
        const expected = active === null ? 0 : allowed.length;
        const ok = spaceMatches && pending === 0 && hashMismatches === 0 && orphanEntries === 0 && rowMismatch === 0;
        if (!spaceMatches) issues.push('vectors-space-mismatch');
        if (pending > 0) issues.push(`vectors-pending:${pending}`);
        if (hashMismatches > 0) issues.push(`vectors-hash-mismatch:${hashMismatches}`);
        if (orphanEntries > 0) issues.push(`vectors-orphan-entries:${orphanEntries}`);
        if (rowMismatch > 0) issues.push(`vectors-row-mismatch:${rowMismatch}`);
        vectors = {
          ok, available: true, active,
          providerModel, providerDimension,
          expected, fresh: rawCounts.fresh, stale: rawCounts.stale, pending,
          hashMismatches, orphanEntries, rowMismatch,
          ...(provider !== undefined && active !== null && active.textVersion !== providerTextVersion ? { error: 'vectors-space-mismatch' } : {}),
        };
      }
    } catch (error) {
      const code = errorMessage(error);
      issues.push('vectors-unavailable');
      vectors = {
        ok: false, available: false, active: null,
        providerModel: this.provider?.model ?? null, providerDimension: this.provider?.dimension ?? null,
        expected: 0, fresh: 0, stale: 0, pending: 0, hashMismatches: 0, orphanEntries: 0, rowMismatch: 0,
        error: code,
      };
    }

    let after: string | undefined;
    try { after = this.ledgerSnapshot(); } catch { after = undefined; }
    const ledgerIntact = before !== undefined && after !== undefined && before === after;
    if (!ledgerIntact) issues.push('ledger-changed-during-verification');
    const uniqueIssues = [...new Set(issues)];
    return {
      ok: uniqueIssues.length === 0 && fts.ok && vectors.ok && graph.ok && ledgerIntact,
      checkedAt,
      issues: uniqueIssues,
      ledgerIntact,
      fts,
      vectors,
      graph,
    };
  }
}
