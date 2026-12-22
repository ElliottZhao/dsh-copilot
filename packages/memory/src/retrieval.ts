/** Local retrieval: hard-filtered SQLite FTS5 search with a documented Chinese n-gram strategy. */
import type { DatabaseSync } from 'node:sqlite';
import type { MemoryKind, MemorySensitivity, MemoryStatus } from './contracts.ts';
import type { CommitmentRow, MemoryLedger } from './ledger.ts';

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

export interface RetrievalSearchInput {
  readonly query: string;
  /** Undefined means the trusted local owner console may see every scope. */
  readonly scopeKeys?: ReadonlySet<string> | undefined;
  readonly scopeType?: string | undefined;
  readonly kinds?: ReadonlySet<MemoryKind> | undefined;
  readonly statuses?: ReadonlySet<MemoryStatus> | undefined;
  readonly includeHistory: boolean;
  readonly sensitivities?: ReadonlySet<MemorySensitivity> | undefined;
  readonly now: string;
  readonly limit: number;
  readonly candidatePool?: number | undefined;
}

export interface RetrievalHit {
  readonly row: CommitmentRow;
  readonly score: number;
  readonly ftsRank: number;
}

export interface RetrievalOutcome {
  readonly hits: readonly RetrievalHit[];
  readonly total: number;
}

export class RetrievalIndex {
  private readonly ledger: MemoryLedger;
  private readonly db: DatabaseSync;

  constructor(ledger: MemoryLedger) {
    this.ledger = ledger;
    this.db = ledger.database();
    this.db.exec(FTS_SCHEMA_SQL);
  }

  private count(sql: string): number {
    const row = this.db.prepare(sql).get() as { n?: number | bigint } | undefined;
    return Number(row?.n ?? 0);
  }

  /** Derived index can be rebuilt from the ledger at any time; resync when row counts drift. */
  syncIfNeeded(): void {
    const commitments = this.count('SELECT COUNT(*) AS n FROM commitments');
    const indexed = this.count('SELECT COUNT(*) AS n FROM commitment_fts');
    if (commitments !== indexed) this.rebuild();
  }

  rebuild(): void {
    this.ledger.transaction(() => {
      this.db.exec('DELETE FROM commitment_fts');
      const rows = this.db.prepare('SELECT id, content, excerpt FROM commitments ORDER BY id ASC').all() as unknown as { id: string; content: string; excerpt: string }[];
      const insert = this.db.prepare('INSERT INTO commitment_fts(commitment_id, tokens) VALUES (?, ?)');
      for (const row of rows) insert.run(row.id, indexTokens(`${row.content}\n${row.excerpt}`));
    });
  }

  indexCommitment(row: Pick<CommitmentRow, 'id' | 'content' | 'excerpt'>): void {
    this.db.prepare('DELETE FROM commitment_fts WHERE commitment_id = ?').run(row.id);
    this.db.prepare('INSERT INTO commitment_fts(commitment_id, tokens) VALUES (?, ?)').run(row.id, indexTokens(`${row.content}\n${row.excerpt}`));
  }

  removeCommitment(id: string): void {
    this.db.prepare('DELETE FROM commitment_fts WHERE commitment_id = ?').run(id);
  }

  search(input: RetrievalSearchInput): RetrievalOutcome {
    this.syncIfNeeded();
    const tokens = queryTokens(input.query);
    if (tokens.length === 0) return { hits: [], total: 0 };
    const expression = ftsMatchExpression(tokens);
    const clauses: string[] = ['commitment_fts MATCH ?'];
    const params: (string | number)[] = [expression];
    if (input.scopeKeys !== undefined) {
      if (input.scopeKeys.size === 0) return { hits: [], total: 0 };
      const keys = [...input.scopeKeys];
      clauses.push(`(c.scope_type || ':' || c.scope_id) IN (${keys.map(() => '?').join(', ')})`);
      params.push(...keys);
    }
    if (input.scopeType !== undefined) {
      clauses.push('c.scope_type = ?');
      params.push(input.scopeType);
    }
    if (input.kinds !== undefined) {
      if (input.kinds.size === 0) return { hits: [], total: 0 };
      const kinds = [...input.kinds];
      clauses.push(`c.kind IN (${kinds.map(() => '?').join(', ')})`);
      params.push(...kinds);
    }
    if (input.statuses !== undefined) {
      if (input.statuses.size === 0) return { hits: [], total: 0 };
      const statuses = [...input.statuses];
      clauses.push(`c.status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }
    if (!input.includeHistory) {
      clauses.push("c.status NOT IN ('superseded', 'retracted', 'archived', 'rejected')");
      clauses.push('(c.valid_to IS NULL OR c.valid_to > ?)');
      params.push(input.now);
      clauses.push('(c.valid_from IS NULL OR c.valid_from <= ?)');
      params.push(input.now);
    }
    clauses.push('c.recorded_at <= ?');
    params.push(input.now);
    clauses.push('c.asserted_at <= ?');
    params.push(input.now);
    clauses.push("COALESCE(e.sensitivity, 'normal') <> 'secret'");
    if (input.sensitivities !== undefined) {
      const sensitivities = [...input.sensitivities].filter((sensitivity) => sensitivity !== 'secret');
      if (sensitivities.length === 0) return { hits: [], total: 0 };
      clauses.push(`COALESCE(e.sensitivity, 'normal') IN (${sensitivities.map(() => '?').join(', ')})`);
      params.push(...sensitivities);
    }
    const where = clauses.join(' AND ');
    const totalRow = this.db.prepare(`SELECT COUNT(*) AS n FROM commitment_fts JOIN commitments c ON c.id = commitment_fts.commitment_id LEFT JOIN evidence e ON e.id = c.evidence_id WHERE ${where}`).get(...params) as { n?: number | bigint } | undefined;
    const total = Number(totalRow?.n ?? 0);
    const pool = Math.min(200, Math.max(input.limit * 8, 50));
    const rows = this.db.prepare(`SELECT c.*, bm25(commitment_fts) AS fts_rank FROM commitment_fts JOIN commitments c ON c.id = commitment_fts.commitment_id LEFT JOIN evidence e ON e.id = c.evidence_id WHERE ${where} ORDER BY fts_rank ASC, c.updated_at DESC, c.id ASC LIMIT ?`).all(...params, pool) as unknown as (CommitmentRow & { fts_rank?: number })[];
    const lowerQuery = input.query.trim().toLowerCase();
    const hits: RetrievalHit[] = rows.map((row) => {
      const haystack = `${row.content}\n${row.excerpt}`.toLowerCase();
      let score = haystack.includes(lowerQuery) ? 100 : 0;
      for (const token of tokens) if (tokenMatchesHaystack(token, haystack)) score += 2;
      if (row.status === 'active') score += 1;
      const ftsRank = typeof row.fts_rank === 'number' ? row.fts_rank : 0;
      const commitment: CommitmentRow = row;
      return { row: commitment, score, ftsRank };
    });
    hits.sort((left, right) => right.score - left.score
      || left.ftsRank - right.ftsRank
      || right.row.updated_at.localeCompare(left.row.updated_at)
      || left.row.id.localeCompare(right.row.id));
    return { hits, total };
  }
}
