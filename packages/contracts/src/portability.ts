/** Chunked, resumable memory export/import sessions. Session ids are host-supplied opaque ids. */
import type { CallCtx } from './core.ts';
import type { DomainErrorCode } from './error.ts';
import type { JsonValue } from './json.ts';
import type { MemoryImportSummary } from './memory.ts';

export interface MemoryTransferEntry {
  readonly collection: string;
  readonly value: JsonValue;
}

export type MemoryTransferStreamRequest =
  | { readonly action: 'begin-export'; readonly sessionId: string }
  | { readonly action: 'export-chunk'; readonly sessionId: string; readonly cursor: number; readonly maxBytes: number }
  | { readonly action: 'abort-export'; readonly sessionId: string }
  | {
      readonly action: 'begin-import';
      readonly sessionId: string;
      readonly format: string;
      readonly formatVersion: number;
      readonly exportedAt: string;
      readonly includesSecrets?: boolean;
    }
  | { readonly action: 'import-chunk'; readonly sessionId: string; readonly sequence: number; readonly entries: readonly MemoryTransferEntry[] }
  | { readonly action: 'commit-import'; readonly sessionId: string }
  | { readonly action: 'abort-import'; readonly sessionId: string }
  | { readonly action: 'import-status'; readonly sessionId: string };

export interface MemoryTransferStreamResult {
  readonly ok: boolean;
  readonly sessionId?: string;
  readonly state?: string;
  readonly entries?: readonly MemoryTransferEntry[];
  readonly nextCursor?: number;
  readonly done?: boolean;
  readonly accepted?: number;
  readonly totalStaged?: number;
  readonly imported?: MemoryImportSummary;
  readonly code?: DomainErrorCode;
  readonly reason?: string;
}

/** Separate administrative role for chunked transfer; not part of the model-tool MemoryModule surface. */
export interface MemoryTransferStream {
  beginExport(sessionId: string, ctx: CallCtx): Promise<MemoryTransferStreamResult>;
  exportChunk(sessionId: string, cursor: number, maxBytes: number, ctx: CallCtx): Promise<MemoryTransferStreamResult>;
  abortExport(sessionId: string, ctx: CallCtx): Promise<MemoryTransferStreamResult>;
  beginImport(
    input: { readonly sessionId: string; readonly format: string; readonly formatVersion: number; readonly exportedAt: string; readonly includesSecrets?: boolean },
    ctx: CallCtx,
  ): Promise<MemoryTransferStreamResult>;
  importChunk(sessionId: string, sequence: number, entries: readonly MemoryTransferEntry[], ctx: CallCtx): Promise<MemoryTransferStreamResult>;
  commitImport(sessionId: string, ctx: CallCtx): Promise<MemoryTransferStreamResult>;
  abortImport(sessionId: string, ctx: CallCtx): Promise<MemoryTransferStreamResult>;
  importStatus(sessionId: string, ctx: CallCtx): Promise<MemoryTransferStreamResult>;
}
