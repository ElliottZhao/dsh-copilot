/** Compaction / surface-replace signals: consolidation, expiry and derived-invalidation checks only. */
import { isReplaceSurface, type SessionEventLike } from './capture.ts';

const COPY_TOKEN_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[\p{L}\p{N}]+/gu;
const MIN_SHORT_COPY_CHARS = 8;

function normalizeCopyTokens(text: string): string {
  const tokens: string[] = [];
  for (const match of text.normalize('NFKC').toLowerCase().matchAll(COPY_TOKEN_PATTERN)) {
    if (match[0].length > 0) tokens.push(match[0]);
  }
  return tokens.join(' ');
}

/**
 * Reject an LLM consolidation summary that reproduces a remembered excerpt verbatim. Matching is
 * normalized (NFKC, case-folded, punctuation/whitespace collapsed, CJK split per character):
 * - long excerpts (>=16 normalized chars) reject normalized substring copies (legacy behavior);
 * - short excerpts (8..15 normalized chars) reject a whole single token or a contiguous phrase of
 *   at least two tokens, but not a lone generic short word or separated tokens in a reworded summary.
 */
export function copiesRawExcerpt(candidate: string, excerpts: readonly string[]): boolean {
  const normalizedCandidate = normalizeCopyTokens(candidate);
  if (normalizedCandidate.length === 0) return false;
  const candidateTokens = new Set(normalizedCandidate.split(' '));
  const paddedCandidate = ` ${normalizedCandidate} `;
  for (const excerpt of excerpts) {
    if (typeof excerpt !== 'string') continue;
    const normalizedExcerpt = normalizeCopyTokens(excerpt);
    if (normalizedExcerpt.length === 0) continue;
    if (normalizedExcerpt.length >= 16) {
      if (normalizedCandidate.includes(normalizedExcerpt)) return true;
      continue;
    }
    if (normalizedExcerpt.length < MIN_SHORT_COPY_CHARS) continue;
    const excerptTokens = normalizedExcerpt.split(' ');
    if (excerptTokens.length === 1) {
      if (candidateTokens.has(normalizedExcerpt)) return true;
    } else if (paddedCandidate.includes(` ${normalizedExcerpt} `)) {
      return true;
    }
  }
  return false;
}

export interface ConsolidationSignal {
  readonly sessionId: string;
  readonly seq: number;
  readonly kind: 'compaction_summary' | 'surface_replace';
  readonly compactionId?: string | undefined;
  readonly shadowedSeqs: readonly number[];
  readonly shadowedRange?: { readonly start: number; readonly end: number } | undefined;
  readonly time: number;
}

export function readConsolidationSignal(sessionId: string, event: SessionEventLike): ConsolidationSignal | undefined {
  const data = event.data ?? {};
  if (event.type === 'compaction/summary') {
    const shadowedSeqs = Array.isArray(data.shadowedSeqs)
      ? data.shadowedSeqs.filter((seq): seq is number => typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0).slice(0, 2_000)
      : [];
    const range = data.shadowedRange !== null && typeof data.shadowedRange === 'object'
      ? data.shadowedRange as { start?: unknown; end?: unknown }
      : undefined;
    const shadowedRange = range !== undefined && typeof range.start === 'number' && typeof range.end === 'number'
      ? { start: range.start, end: range.end }
      : undefined;
    return {
      sessionId, seq: event.seq, kind: 'compaction_summary',
      compactionId: typeof data.compactionId === 'string' ? data.compactionId : undefined,
      shadowedSeqs, shadowedRange, time: event.time,
    };
  }
  if (isReplaceSurface(event)) {
    const data2 = event.data ?? {};
    const surface = event.surfaceOp !== null && typeof event.surfaceOp === 'object'
      ? event.surfaceOp as { startSeq?: unknown; endSeq?: unknown }
      : undefined;
    const range = surface !== undefined && typeof surface.startSeq === 'number' && typeof surface.endSeq === 'number'
      ? { start: surface.startSeq, end: surface.endSeq }
      : undefined;
    return {
      sessionId, seq: event.seq, kind: 'surface_replace',
      compactionId: typeof data2.compactionId === 'string' ? data2.compactionId : undefined,
      shadowedSeqs: [], shadowedRange: range, time: event.time,
    };
  }
  return undefined;
}
