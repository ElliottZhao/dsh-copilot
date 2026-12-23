/** Public contracts for P1 multimodal MediaRef evidence (Spec #37 T16 / ticket #53, CAP-16). */
import type { MemoryScope, MemoryScopeFilter } from './contracts.ts';

export const MEDIA_KINDS = ['image', 'audio', 'video', 'file'] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

export const MEDIA_REF_POLICY_VERSION = 'memory-media-ref/v1' as const;
export const MEDIA_REF_NOTICE = 'MediaRef is evidence metadata only. The original media stays outside the memory SQLite ledger; the reference inherits the source scope and is removed when the owning memory is forgotten. OCR/ASR text is derived evidence and keeps its source language and proper nouns.' as const;

/** Bounded time range inside a media object, in milliseconds. Absent bounds are unknown, not zero. */
export interface MediaTimeRange {
  readonly startMs?: number | undefined;
  readonly endMs?: number | undefined;
}

/** Caller-supplied MediaRef input (metadata only; never binary bytes). */
export interface MediaRefInput {
  readonly mediaId: string;
  readonly kind: MediaKind;
  readonly locator: string;
  readonly contentHash: string;
  readonly mime: string;
  readonly language: string;
  readonly timeRange?: MediaTimeRange | null | undefined;
  readonly transcriptRef?: string | undefined;
}

/** Immutable MediaRef attached to one evidence row / Memory Envelope block. */
export interface MediaRef {
  readonly mediaId: string;
  readonly kind: MediaKind;
  readonly locator: string;
  readonly contentHash: string;
  readonly mime: string;
  readonly language: string;
  readonly timeRange: MediaTimeRange | null;
  readonly transcriptRef?: string | undefined;
  readonly evidenceId?: string | undefined;
  readonly envelopeId?: string | undefined;
  readonly scope?: MemoryScope | undefined;
}

export interface MediaRefSearchOptions {
  readonly scope?: MemoryScopeFilter | undefined;
  readonly kind?: MediaKind | undefined;
  readonly limit?: number | undefined;
}

export interface MediaRefSearchHit {
  readonly mediaRef: MediaRef;
  readonly evidenceId?: string | undefined;
  readonly envelopeId?: string | undefined;
  readonly recordRefs: readonly string[];
}

export interface MediaRefSearchResult {
  readonly items: readonly MediaRefSearchHit[];
  readonly total: number;
  readonly truncated: boolean;
  readonly notice: string;
}

export interface MediaRefDeleteReport {
  readonly deleted: number;
}
