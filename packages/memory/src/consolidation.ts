/** Compaction / surface-replace signals: consolidation, expiry and derived-invalidation checks only. */
import { isReplaceSurface, type SessionEventLike } from './capture.ts';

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
