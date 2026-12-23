/** Shared Memory Envelope budgets, snapshot hashing and row assembly used by every ingest path. */
import {
  MEMORY_ENVELOPE_SCHEMA_VERSION,
  type MemoryEnvelopeCompleteness,
  type MemoryEnvelopeDerivationStep,
  type MemoryEnvelopeSensitivity,
  type MemoryScope,
} from './contracts.ts';
import type { EnvelopeBlockRow, EnvelopeRow, MemoryLedger } from './ledger.ts';
import { hashText } from './safety.ts';

/** Input limits shared by explicit ingest validation and Session Log adapter identifiers. */
export const MAX_ENVELOPE_BLOCKS = 32;
export const MAX_SOURCE_ID_CHARS = 256;
export const MAX_SOURCE_LOCATOR_CHARS = 1024;
export const MAX_LOCATOR_CHARS = 1024;
export const MAX_MODEL_CHARS = 128;

export interface NormalizedEnvelopeBlock {
  readonly content: string;
  readonly locator: string;
  readonly language?: string | undefined;
  readonly occurredAt?: string | undefined;
  readonly validFrom?: string | undefined;
  readonly validTo?: string | undefined;
  readonly sourceTrust: string;
  /** P1 CAP-16: validated MediaRef metadata for this block's evidence. */
  readonly mediaRef?: import('./media-ref-contracts.ts').MediaRefInput | undefined;
}

export function computeSourceHash(blocks: readonly NormalizedEnvelopeBlock[]): string {
  const canonical = blocks.map((block) => ({
    content: block.content,
    locator: block.locator,
    ...(block.language === undefined ? {} : { language: block.language }),
    ...(block.occurredAt === undefined ? {} : { occurredAt: block.occurredAt }),
    ...(block.validFrom === undefined ? {} : { validFrom: block.validFrom }),
    ...(block.validTo === undefined ? {} : { validTo: block.validTo }),
    ...(block.mediaRef === undefined ? {} : { mediaRef: block.mediaRef }),
  }));
  return hashText(JSON.stringify(canonical));
}

/** Inputs for assembling a fresh, active envelope record; lifecycle defaults live in one place. */
export interface EnvelopeRecordInput {
  readonly id: string;
  readonly sourceKind: string;
  readonly sourceId: string;
  readonly sourceLocator: string;
  readonly sourceHash: string;
  readonly previousEnvelopeId: string | null;
  readonly recordedAt: string;
  readonly occurredAt: string | null;
  readonly validFrom: string | null;
  readonly validTo: string | null;
  readonly sourceTrust: string;
  readonly sensitivity: MemoryEnvelopeSensitivity;
  readonly scope: MemoryScope;
  readonly completeness: MemoryEnvelopeCompleteness;
  readonly flags: readonly string[];
  readonly derivation: readonly MemoryEnvelopeDerivationStep[];
  readonly truncated: boolean;
  readonly createdAt: string;
}

export function buildEnvelopeRow(input: EnvelopeRecordInput): EnvelopeRow {
  return {
    id: input.id,
    schema_version: MEMORY_ENVELOPE_SCHEMA_VERSION,
    source_kind: input.sourceKind,
    source_id: input.sourceId,
    source_locator: input.sourceLocator,
    source_hash: input.sourceHash,
    previous_envelope_id: input.previousEnvelopeId,
    recorded_at: input.recordedAt,
    occurred_at: input.occurredAt,
    valid_from: input.validFrom,
    valid_to: input.validTo,
    source_trust: input.sourceTrust,
    sensitivity: input.sensitivity,
    scope_type: input.scope.type,
    scope_id: input.scope.id,
    retention_status: 'active',
    stale: 0,
    stale_reason: null,
    completeness: input.completeness,
    flags_json: JSON.stringify(input.flags),
    derivation_json: JSON.stringify(input.derivation),
    truncated: input.truncated ? 1 : 0,
    created_at: input.createdAt,
    updated_at: input.createdAt,
  };
}

/** Inputs for assembling one active block linked to its already-inserted evidence. */
export interface EnvelopeBlockRecordInput {
  readonly id: string;
  readonly envelopeId: string;
  readonly ordinal: number;
  readonly content: string;
  readonly contentHash: string;
  readonly locator: string;
  readonly language: string | null;
  readonly occurredAt: string | null;
  readonly validFrom: string | null;
  readonly validTo: string | null;
  readonly sourceTrust: string;
  readonly truncated: boolean;
  readonly evidenceId: string;
  readonly createdAt: string;
}

export function buildEnvelopeBlockRow(input: EnvelopeBlockRecordInput): EnvelopeBlockRow {
  return {
    id: input.id,
    envelope_id: input.envelopeId,
    ordinal: input.ordinal,
    content: input.content,
    content_hash: input.contentHash,
    locator: input.locator,
    language: input.language,
    occurred_at: input.occurredAt,
    valid_from: input.validFrom,
    valid_to: input.validTo,
    source_trust: input.sourceTrust,
    truncated: input.truncated ? 1 : 0,
    retention_status: 'active',
    evidence_id: input.evidenceId,
    created_at: input.createdAt,
  };
}

/** Insert an envelope header and its blocks in the caller's existing transaction after evidence rows. */
export function insertEnvelopeRecords(
  ledger: MemoryLedger,
  envelope: EnvelopeRow,
  blocks: readonly EnvelopeBlockRow[],
): void {
  ledger.insertEnvelope(envelope);
  for (const block of blocks) ledger.insertEnvelopeBlock(block);
}
