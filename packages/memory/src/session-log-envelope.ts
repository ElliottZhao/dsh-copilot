/** Session Log adapter (ticket #34): one session_log envelope for the evidence a captured turn already produced. */
import {
  MEMORY_ENVELOPE_SCHEMA_VERSION,
  type MemoryEnvelopeDerivationStep,
  type MemoryModelRoute,
  type MemoryScope,
  type MemorySensitivity,
} from './contracts.ts';
import type { EnvelopeBlockRow, EnvelopeRow, MemoryLedger } from './ledger.ts';
import type { MemoryServiceHost } from './memory-service-host.ts';
import { computeSourceHash, type NormalizedEnvelopeBlock } from './memory-envelope-service.ts';
import { boundedText, containsSecretLikeText, hashText } from './safety.ts';
import { scopeKeyOf } from './scope.ts';

const MAX_SESSION_ENVELOPE_BLOCKS = 32;
const MAX_SOURCE_ID_CHARS = 256;
const MAX_SOURCE_LOCATOR_CHARS = 1024;
const MAX_LOCATOR_CHARS = 1024;
const MAX_MODEL_CHARS = 128;
const SESSION_LOG_SOURCE_TRUST = 'session_log';
const SESSION_LOG_ADAPTER_VERSION = 'dsh-copilot-memory/session-log-adapter-1';

/** Which existing extraction path produced a captured turn's candidates. */
export type SessionLogExtractorKind = 'host_llm' | 'deterministic' | 'custom';

/** Truthful capture metadata already available to the background capture scheduler. */
export interface SessionLogCaptureInfo {
  readonly extractor?: SessionLogExtractorKind | undefined;
  readonly route?: MemoryModelRoute | undefined;
}

/** One evidence row already inserted by ingestTurn, described for its envelope block. */
export interface ProducedTurnEvidence {
  readonly evidenceId: string;
  readonly scope: MemoryScope;
  readonly content: string;
  readonly contentHash: string;
  readonly locator: string;
  readonly occurredAt: string;
  readonly sourceTrust: string;
  readonly sensitivity: MemorySensitivity;
}

/** Keep host-derived identifiers inside envelope bounds without ever persisting a secret-like value. */
function derivedValue(value: string, maxChars: number, fallbackPrefix: string): string {
  if (value.length <= maxChars && !containsSecretLikeText(value)) return value;
  return `${fallbackPrefix}:${hashText(value)}`;
}

function derivationField(value: unknown, maxChars: number, allowSecretGuard = true): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (allowSecretGuard && containsSecretLikeText(trimmed)) return undefined;
  return boundedText(trimmed, maxChars);
}

function derivationFor(info: SessionLogCaptureInfo | undefined): readonly MemoryEnvelopeDerivationStep[] {
  const steps: MemoryEnvelopeDerivationStep[] = [{
    stage: 'capture',
    tool: 'session_log',
    version: SESSION_LOG_ADAPTER_VERSION,
  }];
  if (info?.extractor === 'host_llm') {
    const model = derivationField(info.route?.model, MAX_MODEL_CHARS);
    steps.push({ stage: 'extraction', tool: 'host_llm', ...(model === undefined ? {} : { model }) });
  } else if (info?.extractor === 'deterministic') {
    steps.push({ stage: 'extraction', tool: 'deterministic_tracer' });
  } else if (info?.extractor === 'custom') {
    steps.push({ stage: 'extraction', tool: 'custom_extractor' });
  }
  return steps;
}

function earliestOccurredAt(evidence: readonly ProducedTurnEvidence[]): string | undefined {
  let earliest: string | undefined;
  let earliestMs = Number.POSITIVE_INFINITY;
  for (const entry of evidence) {
    const parsed = Date.parse(entry.occurredAt);
    if (!Number.isFinite(parsed)) continue;
    if (parsed < earliestMs) { earliestMs = parsed; earliest = new Date(parsed).toISOString(); }
  }
  return earliest;
}

/**
 * Persist session_log envelopes inside the caller's ingestTurn transaction. The blocks reuse the
 * evidence rows the turn already inserted (one block per evidence); this function never creates
 * evidence, commitments or candidates and never widens the existing capture filter.
 */
export function persistSessionLogEnvelopes(
  host: MemoryServiceHost,
  ledger: MemoryLedger,
  input: {
    readonly sessionId: string;
    readonly turn: number;
    readonly runKey: string;
    readonly recordedAt: string;
    readonly captureInfo?: SessionLogCaptureInfo | undefined;
  },
  produced: readonly ProducedTurnEvidence[],
): void {
  if (produced.length === 0) return;
  // Existing automatic capture only uses the host-resolved session or task scope. Grouping keeps
  // the envelope scope identical to every linked evidence row even for a custom extractor that
  // mixes those two temporary scopes in one turn.
  const groups = new Map<string, { readonly scope: MemoryScope; readonly evidence: ProducedTurnEvidence[] }>();
  for (const item of produced) {
    const key = scopeKeyOf(item.scope.type, item.scope.id);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { scope: item.scope, evidence: [item] });
    else group.evidence.push(item);
  }
  const rawTurnLocator = `session:${input.sessionId}#turn:${input.turn}`;
  const sourceLocator = derivedValue(rawTurnLocator, MAX_SOURCE_LOCATOR_CHARS, 'session_log_turn');
  const derivation = derivationFor(input.captureInfo);
  for (const group of groups.values()) {
    const rawSourceId = groups.size === 1 ? input.runKey : `${input.runKey}#${group.scope.type}`;
    const sourceId = derivedValue(rawSourceId, MAX_SOURCE_ID_CHARS, 'session_log_turn');
    const kept = group.evidence.slice(0, MAX_SESSION_ENVELOPE_BLOCKS);
    const truncated = group.evidence.length > MAX_SESSION_ENVELOPE_BLOCKS;
    const locators = kept.map((item) => derivedValue(item.locator, MAX_LOCATOR_CHARS, 'session_log_evidence'));
    const normalized: NormalizedEnvelopeBlock[] = kept.map((item, ordinal) => ({
      content: item.content,
      locator: locators[ordinal] ?? item.locator,
      occurredAt: item.occurredAt,
      sourceTrust: item.sourceTrust,
    }));
    const sourceHash = computeSourceHash(normalized);
    const sourceKey = {
      scopeType: group.scope.type,
      scopeId: group.scope.id,
      sourceKind: 'session_log',
      sourceId,
    };
    const activeSnapshot = ledger.findActiveEnvelopeBySnapshot({ ...sourceKey, sourceLocator, sourceHash });
    if (activeSnapshot !== undefined) continue; // An identical active snapshot is already persisted.
    const previous = ledger.getLatestEnvelopeForSource(sourceKey);
    if (previous !== undefined) ledger.markSourceEnvelopesStale(sourceKey, 'newer_snapshot', input.recordedAt);
    const envelopeId = host.newId('env');
    const envelopeRow: EnvelopeRow = {
      id: envelopeId,
      schema_version: MEMORY_ENVELOPE_SCHEMA_VERSION,
      source_kind: 'session_log',
      source_id: sourceId,
      source_locator: sourceLocator,
      source_hash: sourceHash,
      previous_envelope_id: previous?.id ?? null,
      recorded_at: input.recordedAt,
      occurred_at: earliestOccurredAt(kept) ?? null,
      valid_from: null,
      valid_to: null,
      source_trust: SESSION_LOG_SOURCE_TRUST,
      sensitivity: kept.some((item) => item.sensitivity === 'private') ? 'private' : 'normal',
      scope_type: group.scope.type,
      scope_id: group.scope.id,
      retention_status: 'active',
      stale: 0,
      stale_reason: null,
      completeness: 'complete',
      flags_json: JSON.stringify([]),
      derivation_json: JSON.stringify(derivation),
      truncated: truncated ? 1 : 0,
      created_at: input.recordedAt,
      updated_at: input.recordedAt,
    };
    ledger.insertEnvelope(envelopeRow);
    kept.forEach((item, ordinal) => {
      const block: EnvelopeBlockRow = {
        id: host.newId('blk'),
        envelope_id: envelopeId,
        ordinal,
        content: item.content,
        content_hash: item.contentHash,
        locator: locators[ordinal] ?? item.locator,
        language: null,
        occurred_at: item.occurredAt,
        valid_from: null,
        valid_to: null,
        source_trust: item.sourceTrust,
        truncated: 0,
        retention_status: 'active',
        evidence_id: item.evidenceId,
        created_at: input.recordedAt,
      };
      ledger.insertEnvelopeBlock(block);
    });
  }
}
