/** Bounded typed-edge graph index derived from the ledger (no general graph engine). */
import { createHash, randomUUID } from 'node:crypto';
import type { SqliteDatabase } from './sqlite-backend.ts';
import type { MemoryRelation } from './contracts.ts';
import type { MemoryLedger } from './ledger.ts';
import { safeErrorCode } from './diagnostics.ts';
import { getLedgerDatabase } from './ledger-database.ts';

export const DEFAULT_GRAPH_DEPTH = 2;
export const MAX_GRAPH_DEPTH = 3;
export const MAX_GRAPH_NODES = 256;
export const MAX_GRAPH_EDGES = 1024;
export const MAX_GRAPH_RESULTS = 100;
const MAX_EDGES_PER_NODE = 128;
export const RELATION_PATTERN = /^[a-z][a-z0-9_.:-]{0,63}$/;
const ENTITY_ID_PATTERN = /^entity:[A-Za-z0-9._:-]{1,160}$/;

export interface ClaimKeyLike { readonly key: string; readonly value: string }

export interface GraphExpansionHit {
  readonly commitmentId: string;
  readonly depth: number;
  readonly rank: number;
}

export interface GraphExpandOptions {
  readonly maxDepth: number;
  readonly relations?: readonly string[] | undefined;
  readonly allowedIds: ReadonlySet<string>;
}

interface GraphEdgeRow { readonly src_id: string; readonly relation: string; readonly dst_id: string }

const GRAPH_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS graph_edges (
    src_id TEXT NOT NULL,
    relation TEXT NOT NULL,
    dst_id TEXT NOT NULL,
    weight REAL NOT NULL DEFAULT 1.0,
    origin TEXT NOT NULL DEFAULT 'derived',
    PRIMARY KEY (src_id, relation, dst_id)
  );
  CREATE INDEX IF NOT EXISTS idx_graph_edges_src ON graph_edges(src_id, relation);
  CREATE INDEX IF NOT EXISTS idx_graph_edges_dst ON graph_edges(dst_id, relation);
  CREATE TABLE IF NOT EXISTS graph_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

function claimEntityId(scopeType: string, scopeId: string, key: string): string {
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 16);
  return `claim:${scopeType}:${scopeId}:${digest}`;
}

function errorMessage(error: unknown): string {
  return safeErrorCode(error, 'graph-index-failed');
}

export class GraphIndex {
  private readonly ledger: MemoryLedger;
  private readonly db: SqliteDatabase;
  private readonly claimKey: ((content: string) => ClaimKeyLike | undefined) | undefined;
  private readonly idGenerator: (prefix?: string) => string;
  private ready = false;
  private loadError: string | undefined;

  constructor(ledger: MemoryLedger, options: { readonly claimKey?: ((content: string) => ClaimKeyLike | undefined) | undefined; readonly idGenerator?: ((prefix?: string) => string) | undefined } = {}) {
    this.ledger = ledger;
    this.db = getLedgerDatabase(ledger);
    this.claimKey = options.claimKey;
    this.idGenerator = options.idGenerator ?? (() => randomUUID());
    try {
      this.db.exec(GRAPH_SCHEMA_SQL);
      this.ready = true;
      this.syncIfNeeded();
    } catch (error) {
      this.ready = false;
      this.loadError = errorMessage(error);
    }
  }

  get available(): boolean { return this.ready; }
  get error(): string | undefined { return this.loadError; }

  /** Recreate the derived graph schema after corruption/drop and report whether it is usable. */
  ensureReady(): boolean {
    if (this.ready) return true;
    try {
      this.db.exec(GRAPH_SCHEMA_SQL);
      this.ready = true;
      this.loadError = undefined;
      return true;
    } catch (error) {
      this.ready = false;
      this.loadError = errorMessage(error);
      return false;
    }
  }

  private signature(): string {
    const row = this.db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM commitments) AS commitments,
        (SELECT COALESCE(MAX(updated_at), '') FROM commitments) AS updated_at,
        (SELECT COALESCE(MAX(content_hash), '') FROM commitments) AS content_hash,
        (SELECT COUNT(*) FROM commitments WHERE supersedes_id IS NOT NULL) AS supersedes,
        (SELECT COUNT(*) FROM commitments WHERE superseded_by_id IS NOT NULL) AS superseded_by,
        (SELECT COUNT(*) FROM commitments WHERE evidence_id IS NOT NULL) AS evidence,
        (SELECT COUNT(*) FROM memory_relations) AS relations,
        (SELECT COALESCE(MAX(created_at), '') FROM memory_relations) AS relation_at
    `).get() as Record<string, unknown>;
    return JSON.stringify(row);
  }

  private storedSignature(): string | undefined {
    const row = this.db.prepare("SELECT value FROM graph_meta WHERE key = 'signature'").get() as { value?: string } | undefined;
    return row?.value;
  }

  /** Derived graph can be rebuilt at any time; resync when the ledger or relation set changed. */
  syncIfNeeded(): void {
    if (!this.ensureReady()) return;
    if (this.storedSignature() !== this.signature()) this.rebuild();
  }

  private insertEdge(srcId: string, relation: string, dstId: string, weight: number, origin: string): void {
    this.db.prepare(`
      INSERT INTO graph_edges(src_id, relation, dst_id, weight, origin) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(src_id, relation, dst_id) DO UPDATE SET weight = excluded.weight, origin = excluded.origin
    `).run(srcId, relation, dstId, weight, origin);
  }

  private edgeKey(srcId: string, relation: string, dstId: string): string {
    return `${srcId}\u0000${relation}\u0000${dstId}`;
  }

  private expectedEdges(): Map<string, { readonly srcId: string; readonly relation: string; readonly dstId: string; readonly weight: number; readonly origin: string }> {
    const expected = new Map<string, { srcId: string; relation: string; dstId: string; weight: number; origin: string }>();
    const add = (srcId: string, relation: string, dstId: string, weight: number, origin: string): void => {
      expected.set(this.edgeKey(srcId, relation, dstId), { srcId, relation, dstId, weight, origin });
    };
    const rows = this.db.prepare(
      'SELECT id, content, scope_type, scope_id, supersedes_id, superseded_by_id, evidence_id FROM commitments ORDER BY id ASC',
    ).all() as unknown as {
      id: string; content: string; scope_type: string; scope_id: string;
      supersedes_id: string | null; superseded_by_id: string | null; evidence_id: string | null;
    }[];
    for (const row of rows) {
      if (row.supersedes_id !== null) add(row.id, 'supersedes', row.supersedes_id, 1, 'derived');
      if (row.superseded_by_id !== null) add(row.id, 'superseded_by', row.superseded_by_id, 1, 'derived');
      if (row.evidence_id !== null) add(row.id, 'supported_by', `evidence:${row.evidence_id}`, 1, 'derived');
      if (this.claimKey !== undefined) {
        const claim = this.claimKey(row.content);
        if (claim !== undefined && claim.key.length > 0) {
          add(row.id, 'about', claimEntityId(row.scope_type, row.scope_id, claim.key), 1, 'derived');
        }
      }
    }
    const relations = this.db.prepare('SELECT from_id, relation, to_id, weight FROM memory_relations ORDER BY id ASC').all() as unknown as {
      from_id: string; relation: string; to_id: string; weight: number;
    }[];
    for (const relation of relations) {
      add(relation.from_id, relation.relation, relation.to_id, Number(relation.weight), 'explicit');
    }
    return expected;
  }

  /** Rebuild every typed edge from authoritative commitments and stored relations in one transaction. */
  rebuild(): void {
    if (!this.ready) throw new Error(this.loadError ?? 'graph-index-unavailable');
    this.ledger.transaction(() => {
      this.db.exec('DELETE FROM graph_edges');
      for (const edge of this.expectedEdges().values()) {
        this.insertEdge(edge.srcId, edge.relation, edge.dstId, edge.weight, edge.origin);
      }
      this.db.prepare("INSERT INTO graph_meta(key, value) VALUES ('signature', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(this.signature());
    });
  }

  /** Compare stored derived edges and signature against the authoritative expected set. */
  consistency(): {
    readonly expectedEdges: number;
    readonly indexedEdges: number;
    readonly missingEdges: number;
    readonly extraEdges: number;
    readonly signatureOk: boolean;
  } {
    if (!this.ensureReady()) throw new Error(this.loadError ?? 'graph-index-unavailable');
    const expected = this.expectedEdges();
    const actual = this.db.prepare('SELECT src_id, relation, dst_id FROM graph_edges').all() as unknown as {
      src_id: string; relation: string; dst_id: string;
    }[];
    const actualKeys = new Set(actual.map((row) => this.edgeKey(row.src_id, row.relation, row.dst_id)));
    let missingEdges = 0;
    for (const key of expected.keys()) if (!actualKeys.has(key)) missingEdges += 1;
    let extraEdges = 0;
    for (const key of actualKeys) if (!expected.has(key)) extraEdges += 1;
    const stored = this.storedSignature();
    return {
      expectedEdges: expected.size,
      indexedEdges: actual.length,
      missingEdges,
      extraEdges,
      signatureOk: stored !== undefined && stored === this.signature(),
    };
  }

  edgeCount(): number {
    if (!this.ready) return 0;
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM graph_edges').get() as { n?: number | bigint } | undefined;
    return Number(row?.n ?? 0);
  }

  /** Store an explicit typed relation and its derived edge atomically. */
  addRelation(input: { fromId: string; relation: string; toId: string; weight: number }, now: string): MemoryRelation {
    if (!this.ready) throw new Error(this.loadError ?? 'graph index unavailable');
    // Bring derived edges up to date before pinning the new signature, otherwise newly written
    // commitments would never receive their derived edges until some unrelated rebuild.
    this.syncIfNeeded();
    let result: MemoryRelation | undefined;
    this.ledger.transaction(() => {
      const existing = this.db.prepare(
        'SELECT id, from_id, relation, to_id, weight, created_at FROM memory_relations WHERE from_id = ? AND relation = ? AND to_id = ?',
      ).get(input.fromId, input.relation, input.toId) as {
        id: string; from_id: string; relation: string; to_id: string; weight: number; created_at: string;
      } | undefined;
      if (existing !== undefined) {
        this.db.prepare('UPDATE memory_relations SET weight = ? WHERE id = ?').run(input.weight, existing.id);
        this.insertEdge(input.fromId, input.relation, input.toId, input.weight, 'explicit');
        result = { id: existing.id, fromId: existing.from_id, relation: existing.relation, toId: existing.to_id, weight: input.weight, createdAt: existing.created_at };
      } else {
        const id = `rel_${this.idGenerator('rel')}`;
        this.db.prepare('INSERT INTO memory_relations(id, from_id, relation, to_id, weight, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(id, input.fromId, input.relation, input.toId, input.weight, now);
        this.insertEdge(input.fromId, input.relation, input.toId, input.weight, 'explicit');
        result = { id, fromId: input.fromId, relation: input.relation, toId: input.toId, weight: input.weight, createdAt: now };
      }
      this.db.prepare("INSERT INTO graph_meta(key, value) VALUES ('signature', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(this.signature());
    });
    if (result === undefined) throw new Error('relation was not persisted');
    return result;
  }

  listRelations(): MemoryRelation[] {
    if (!this.ready) return [];
    const rows = this.db.prepare(
      'SELECT id, from_id, relation, to_id, weight, created_at FROM memory_relations ORDER BY created_at ASC, id ASC',
    ).all() as unknown as { id: string; from_id: string; relation: string; to_id: string; weight: number; created_at: string }[];
    return rows.map((row) => ({
      id: row.id, fromId: row.from_id, relation: row.relation, toId: row.to_id, weight: Number(row.weight), createdAt: row.created_at,
    }));
  }

  /**
   * Remove one commitment's incident explicit relations and derived edges. The ledger-owned
   * `memory_relations` rows are authoritative metadata, so a physical delete must also clear them.
   */
  removeCommitment(commitmentId: string): void {
    if (!this.ready) return;
    this.ledger.transaction(() => {
      this.db.prepare('DELETE FROM memory_relations WHERE from_id = ? OR to_id = ?').run(commitmentId, commitmentId);
      this.db.prepare('DELETE FROM graph_edges WHERE src_id = ? OR dst_id = ?').run(commitmentId, commitmentId);
      this.db.prepare("INSERT INTO graph_meta(key, value) VALUES ('signature', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(this.signature());
    });
  }

  private deleteIncidentNodeReferences(nodeIds: readonly string[]): { edges: number; relations: number } {
    let edges = 0;
    let relations = 0;
    for (const node of nodeIds) {
      edges += Number(this.db.prepare('DELETE FROM graph_edges WHERE src_id = ? OR dst_id = ?').run(node, node).changes);
      relations += Number(this.db.prepare('DELETE FROM memory_relations WHERE from_id = ? OR to_id = ?').run(node, node).changes);
    }
    return { edges, relations };
  }

  private invalidatePurgedGraph(nodeIds: readonly string[]): { edges: number; relations: number; warnings: string[] } {
    const warnings: string[] = [];
    let edges = 0;
    let relations = 0;
    try {
      const deleted = this.deleteIncidentNodeReferences(nodeIds);
      edges += deleted.edges;
      relations += deleted.relations;
      this.db.prepare("DELETE FROM graph_meta WHERE key = 'signature'").run();
    } catch {
      warnings.push('graph-purge-failed');
    }
    return { edges, relations, warnings };
  }

  /** Hard-delete helper: remove incident derived edges, explicit relations and evidence edges. */
  purgeCommitment(commitmentId: string, evidenceIds: readonly string[] = []): { edges: number; relations: number; warnings: string[] } {
    return this.invalidatePurgedGraph([commitmentId, ...evidenceIds.map((id) => 'evidence:' + id)]);
  }

  /** Hard-delete helper for evidence removed without a commitment: remove its graph nodes only. */
  purgeEvidence(evidenceIds: readonly string[]): { edges: number; relations: number; warnings: string[] } {
    return this.invalidatePurgedGraph(evidenceIds.map((id) => 'evidence:' + id));
  }

  /** Bounded breadth-first expansion with relation filter, depth budget and visited-set cycle detection. */
  expand(seeds: readonly string[], options: GraphExpandOptions): GraphExpansionHit[] {
    if (!this.ready || options.maxDepth < 1) return [];
    const relations = options.relations;
    if (relations !== undefined && relations.length === 0) return [];
    const relationClause = relations === undefined ? '' : ` AND relation IN (${relations.map(() => '?').join(', ')})`;
    const query = this.db.prepare(`
      SELECT src_id, relation, dst_id FROM graph_edges
      WHERE (src_id = ? OR dst_id = ?)${relationClause}
      ORDER BY relation ASC, src_id ASC, dst_id ASC LIMIT ?
    `);
    const visited = new Set<string>(seeds);
    let frontier = [...new Set(seeds)].filter((id) => id.length > 0);
    const results: GraphExpansionHit[] = [];
    let edgeBudget = MAX_GRAPH_EDGES;
    let rank = 0;
    for (let depth = 1; depth <= options.maxDepth && frontier.length > 0; depth += 1) {
      const next: string[] = [];
      for (const node of frontier) {
        if (edgeBudget <= 0 || visited.size > MAX_GRAPH_NODES || results.length >= MAX_GRAPH_RESULTS) break;
        const rows = (relations === undefined
          ? query.all(node, node, MAX_EDGES_PER_NODE)
          : query.all(node, node, ...relations, MAX_EDGES_PER_NODE)) as unknown as GraphEdgeRow[];
        for (const row of rows) {
          edgeBudget -= 1;
          if (edgeBudget <= 0) break;
          const other = row.src_id === node ? row.dst_id : row.src_id;
          if (visited.has(other)) continue;
          visited.add(other);
          if (visited.size > MAX_GRAPH_NODES) break;
          if (options.allowedIds.has(other)) {
            if (results.length < MAX_GRAPH_RESULTS) {
              rank += 1;
              results.push({ commitmentId: other, depth, rank });
            }
            next.push(other);
          } else if (!other.startsWith('mem_')) {
            // Entity nodes are traversed; disallowed commitment nodes are neither returned nor crossed.
            next.push(other);
          }
        }
      }
      frontier = next;
    }
    return results;
  }
}

export function isEntityNodeId(id: string): boolean {
  return ENTITY_ID_PATTERN.test(id);
}
