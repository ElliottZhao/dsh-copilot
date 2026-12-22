/** Local reciprocal-rank fusion with dedupe, source-trust and freshness calibration. */
import type { CommitmentRow } from './ledger.ts';

export type RetrievalSource = 'fts' | 'vector' | 'graph';

export interface FusionCandidateInput {
  readonly id: string;
  readonly row: CommitmentRow;
  readonly fts?: { readonly rank: number; readonly score: number } | undefined;
  readonly vector?: { readonly rank: number; readonly distance: number } | undefined;
  readonly graph?: { readonly rank: number; readonly depth: number } | undefined;
}

export interface FusionResult {
  readonly id: string;
  readonly row: CommitmentRow;
  readonly score: number;
  readonly ftsRank?: number | undefined;
  readonly vectorRank?: number | undefined;
  readonly graphDepth?: number | undefined;
  readonly sources: readonly RetrievalSource[];
}

export const RRF_K = 60;
export const FTS_WEIGHT = 1;
export const VECTOR_WEIGHT = 1;
export const GRAPH_WEIGHT = 0.9;

/** Source-trust calibration: explicit user/authoritative/tool sources outrank model guesses. */
export function sourceTrustFactor(sourceTrust: string, userConfirmed: boolean): number {
  const normalized = sourceTrust.toLowerCase();
  let factor = 1;
  if (normalized === 'user_direct' || normalized === 'user_statement' || normalized === 'tool_result'
    || normalized === 'file_observation' || normalized.includes('authoritative') || normalized.includes('verified')) {
    factor = 1.12;
  } else if (normalized.includes('model') || normalized.includes('inferred') || normalized.includes('external')) {
    factor = 0.9;
  }
  if (userConfirmed) factor *= 1.04;
  return factor;
}

/** Freshness calibration: a bounded decay (new = 1.0, ~60 days = 0.68, never below 0.5). */
export function freshnessFactor(updatedAt: string, now: string): number {
  const updated = Date.parse(updatedAt);
  const current = Date.parse(now);
  if (!Number.isFinite(updated) || !Number.isFinite(current)) return 0.75;
  const ageDays = Math.max(0, current - updated) / 86_400_000;
  return 0.5 + 0.5 * Math.exp(-ageDays / 60);
}

export function statusFactor(status: string): number {
  if (status === 'active') return 1.04;
  if (status === 'candidate') return 1;
  if (status === 'disputed') return 0.98;
  return 0.92;
}

export function fuseCandidates(candidates: readonly FusionCandidateInput[], now: string): FusionResult[] {
  const results: FusionResult[] = [];
  for (const candidate of candidates) {
    const sources: RetrievalSource[] = [];
    let rrf = 0;
    if (candidate.fts !== undefined) {
      sources.push('fts');
      rrf += FTS_WEIGHT / (RRF_K + candidate.fts.rank);
    }
    if (candidate.vector !== undefined) {
      sources.push('vector');
      rrf += VECTOR_WEIGHT / (RRF_K + candidate.vector.rank);
    }
    if (candidate.graph !== undefined) {
      sources.push('graph');
      rrf += GRAPH_WEIGHT / (RRF_K + candidate.graph.rank);
    }
    if (sources.length === 0) continue;
    const calibration = sourceTrustFactor(candidate.row.source_trust, candidate.row.user_confirmed === 1)
      * freshnessFactor(candidate.row.updated_at, now)
      * statusFactor(candidate.row.status);
    results.push({
      id: candidate.id,
      row: candidate.row,
      score: rrf * calibration,
      ftsRank: candidate.fts?.rank,
      vectorRank: candidate.vector?.rank,
      graphDepth: candidate.graph?.depth,
      sources,
    });
  }
  results.sort((left, right) => right.score - left.score
    || directRank(left) - directRank(right)
    || (left.graphDepth ?? Number.MAX_SAFE_INTEGER) - (right.graphDepth ?? Number.MAX_SAFE_INTEGER)
    || right.row.updated_at.localeCompare(left.row.updated_at)
    || left.id.localeCompare(right.id));
  return results;
}

function directRank(result: FusionResult): number {
  return Math.min(result.ftsRank ?? Number.MAX_SAFE_INTEGER, result.vectorRank ?? Number.MAX_SAFE_INTEGER);
}
