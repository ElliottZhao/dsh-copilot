/** Session Log adapter (ticket #34): one session_log envelope for the evidence a captured turn already produced. */
import {
  type MemoryEnvelopeDerivationStep,
  type MemoryModelRoute,
  type MemoryScope,
  type MemorySensitivity,
} from './contracts.ts';
import {
  MAX_ENVELOPE_BLOCKS,
  MAX_LOCATOR_CHARS,
  MAX_MODEL_CHARS,
  MAX_SOURCE_ID_CHARS,
  MAX_SOURCE_LOCATOR_CHARS,
  buildEnvelopeBlockRow,
  buildEnvelopeRow,
  computeSourceHash,
  insertEnvelopeRecords,
  type NormalizedEnvelopeBlock,
} from './envelope-records.ts';
import type { EnvelopeSnapshotKey, EnvelopeSourceKey, MemoryLedger } from './ledger.ts';
import type { MemoryServiceHost } from './memory-service-host.ts';
import { boundedText, containsSecretLikeText, hashText } from './safety.ts';
import { scopeKeyOf } from './scope.ts';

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

function derivationField(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (containsSecretLikeText(trimmed)) return undefined;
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
    const kept = group.evidence.slice(0, MAX_ENVELOPE_BLOCKS);
    const truncated = group.evidence.length > MAX_ENVELOPE_BLOCKS;
    const locators = kept.map((item) => derivedValue(item.locator, MAX_LOCATOR_CHARS, 'session_log_evidence'));
    const normalized: NormalizedEnvelopeBlock[] = kept.map((item, ordinal) => ({
      content: item.content,
      locator: locators[ordinal] ?? item.locator,
      occurredAt: item.occurredAt,
      sourceTrust: item.sourceTrust,
    }));
    const sourceHash = computeSourceHash(normalized);
    const sourceKey: EnvelopeSourceKey = {
      scopeType: group.scope.type,
      scopeId: group.scope.id,
      sourceKind: 'session_log',
      sourceId,
    };
    const snapshotKey: EnvelopeSnapshotKey = { ...sourceKey, sourceLocator, sourceHash };
    const activeSnapshot = ledger.findActiveEnvelopeBySnapshot(snapshotKey);
    if (activeSnapshot !== undefined) continue; // An identical active snapshot is already persisted.
    const previous = ledger.getLatestEnvelopeForSource(sourceKey);
    if (previous !== undefined) ledger.markSourceEnvelopesStale(sourceKey, 'newer_snapshot', input.recordedAt);
    const envelopeId = host.newId('env');
    const envelopeRow = buildEnvelopeRow({
      id: envelopeId,
      sourceKind: 'session_log',
      sourceId,
      sourceLocator,
      sourceHash,
      previousEnvelopeId: previous?.id ?? null,
      recordedAt: input.recordedAt,
      occurredAt: earliestOccurredAt(kept) ?? null,
      validFrom: null,
      validTo: null,
      sourceTrust: SESSION_LOG_SOURCE_TRUST,
      sensitivity: kept.some((item) => item.sensitivity === 'private') ? 'private' : 'normal',
      scope: group.scope,
      completeness: 'complete',
      flags: [],
      derivation,
      truncated,
      createdAt: input.recordedAt,
    });
    const blockRows = kept.map((item, ordinal) => buildEnvelopeBlockRow({
      id: host.newId('blk'),
      envelopeId,
      ordinal,
      content: item.content,
      contentHash: item.contentHash,
      locator: locators[ordinal] ?? item.locator,
      language: null,
      occurredAt: item.occurredAt,
      validFrom: null,
      validTo: null,
      sourceTrust: item.sourceTrust,
      truncated: false,
      evidenceId: item.evidenceId,
      createdAt: input.recordedAt,
    }));
    insertEnvelopeRecords(ledger, envelopeRow, blockRows);
  }
}
