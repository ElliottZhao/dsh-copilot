/** Explicit Memory Envelope ingest/read collaborator (ticket #31 tracer bullet). */
import {
  MEMORY_ENVELOPE_FORGET_BOUNDARY,
  MEMORY_ENVELOPE_SCHEMA_VERSION,
  MEMORY_ENVELOPE_SENSITIVITIES,
  MEMORY_ENVELOPE_SOURCE_KINDS,
  MemoryError,
  type MemoryCaller,
  type MemoryEnvelope,
  type MemoryEnvelopeBlock,
  type MemoryEnvelopeCompleteness,
  type MemoryEnvelopeDerivationStep,
  type MemoryEnvelopeForgetResult,
  type MemoryEnvelopeIngestResult,
  type MemoryEnvelopeInput,
  type MemoryEnvelopeListOptions,
  type MemoryEnvelopeSensitivity,
  type MemoryEnvelopeSourceKind,
  type MemoryEnvelopeStaleResult,
  type MemoryScope,
} from './contracts.ts';
import type {
  EnvelopeBlockRow,
  EnvelopeRow,
  EnvelopeSnapshotKey,
  EnvelopeSourceKey,
  MemoryLedger,
} from './ledger.ts';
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
import type { MemoryServiceHost } from './memory-service-host.ts';
import { boundedText, containsSecretLikeText, hashText } from './safety.ts';
import { purgeEnvelope } from './deletion.ts';
import { requireCaller, resolveRequestedScope, resolveScopeFilter, scopeKeyOf, scopeKeyOfRow, visibleScopeKeys } from './scope.ts';
import { nowIso } from './service-utils.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import { insertMediaRef, listMediaRefsForEnvelope, validateMediaRefInput } from './media-ref-service.ts';

const MAX_ENVELOPE_LIST_LIMIT = 100;
const DEFAULT_ENVELOPE_LIST_LIMIT = 50;
const MAX_SOURCE_HASH_CHARS = 256;
const MAX_SOURCE_TRUST_CHARS = 64;
const MAX_LANGUAGE_CHARS = 64;
const MAX_ENVELOPE_FLAGS = 16;
const MAX_FLAG_CHARS = 64;
const MAX_DERIVATION_STEPS = 16;
const MAX_STAGE_CHARS = 64;
const MAX_TOOL_CHARS = 128;
const MAX_VERSION_CHARS = 64;
const MAX_PARAMS_HASH_CHARS = 128;
const MAX_STALE_REASON_CHARS = 256;

const EXTERNAL_SOURCE_KINDS: ReadonlySet<string> = new Set(['web_page', 'local_file', 'audio', 'video']);
const ENVELOPE_INPUT_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion', 'sourceKind', 'sourceId', 'sourceLocator', 'sourceHash', 'recordedAt', 'occurredAt',
  'validFrom', 'validTo', 'sourceTrust', 'sensitivity', 'scope', 'scopeConfirmed', 'completeness', 'flags',
  'derivation', 'chunks',
]);
const ENVELOPE_CHUNK_KEYS: ReadonlySet<string> = new Set([
  'content', 'locator', 'language', 'occurredAt', 'validFrom', 'validTo', 'sourceTrust', 'mediaRef',
]);
const DERIVATION_KEYS: ReadonlySet<string> = new Set(['stage', 'tool', 'model', 'version', 'paramsHash']);
const SCOPE_KEYS: ReadonlySet<string> = new Set(['type', 'id']);
const TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/u;
const LANGUAGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u;

function failure(code: string, reason: string): MemoryEnvelopeIngestResult {
  return { ok: false, code, reason, reused: false };
}

function invalid(reason: string): MemoryEnvelopeIngestResult {
  return failure('MEMORY_INVALID_INPUT', reason);
}

function blocked(reason: string): MemoryEnvelopeIngestResult {
  return failure('MEMORY_CONTENT_BLOCKED', reason);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(record).every((key) => allowed.has(key));
}

function isEnvelopeSourceKind(value: unknown): value is MemoryEnvelopeSourceKind {
  return typeof value === 'string' && (MEMORY_ENVELOPE_SOURCE_KINDS as readonly string[]).includes(value);
}

function isEnvelopeSensitivity(value: unknown): value is MemoryEnvelopeSensitivity {
  return typeof value === 'string' && (MEMORY_ENVELOPE_SENSITIVITIES as readonly string[]).includes(value);
}

function isBoundedText(value: unknown, maxChars: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim().length > 0 && value.length <= maxChars;
}

function isToken(value: unknown, maxChars: number): value is string {
  return typeof value === 'string' && value.length <= maxChars && TOKEN_PATTERN.test(value);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

function parseFlags(json: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}

function parseDerivation(json: string): readonly MemoryEnvelopeDerivationStep[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    const steps: MemoryEnvelopeDerivationStep[] = [];
    for (const entry of parsed) {
      if (!isPlainRecord(entry) || typeof entry.stage !== 'string') continue;
      steps.push({
        stage: entry.stage,
        ...(typeof entry.tool === 'string' ? { tool: entry.tool } : {}),
        ...(typeof entry.model === 'string' ? { model: entry.model } : {}),
        ...(typeof entry.version === 'string' ? { version: entry.version } : {}),
        ...(typeof entry.paramsHash === 'string' ? { paramsHash: entry.paramsHash } : {}),
      });
    }
    return steps;
  } catch {
    return [];
  }
}

function toBlock(row: EnvelopeBlockRow, mediaRef?: import('./media-ref-contracts.ts').MediaRef | undefined): MemoryEnvelopeBlock {
  return {
    id: row.id,
    ordinal: row.ordinal,
    content: row.content,
    contentHash: row.content_hash,
    locator: row.locator,
    ...(row.language === null ? {} : { language: row.language }),
    ...(row.occurred_at === null ? {} : { occurredAt: row.occurred_at }),
    ...(row.valid_from === null ? {} : { validFrom: row.valid_from }),
    ...(row.valid_to === null ? {} : { validTo: row.valid_to }),
    sourceTrust: row.source_trust,
    truncated: row.truncated === 1,
    retentionStatus: row.retention_status,
    evidenceId: row.evidence_id,
    createdAt: row.created_at,
    ...(mediaRef === undefined ? {} : { mediaRef }),
  };
}

function toEnvelope(ledger: MemoryLedger, row: EnvelopeRow): MemoryEnvelope {
  let mediaRefs: import('./media-ref-contracts.ts').MediaRef[] = [];
  try { mediaRefs = listMediaRefsForEnvelope(getLedgerDatabase(ledger), row.id); } catch { /* optional on a partial schema */ }
  const mediaByEvidence = new Map(mediaRefs.filter((ref) => ref.evidenceId !== undefined).map((ref) => [ref.evidenceId as string, ref]));
  const blocks = ledger.listEnvelopeBlocks(row.id).map((block) => toBlock(block, mediaByEvidence.get(block.evidence_id)));
  const envelope: MemoryEnvelope = {
    id: row.id,
    schemaVersion: Number(row.schema_version),
    sourceKind: row.source_kind as MemoryEnvelopeSourceKind,
    sourceId: row.source_id,
    sourceLocator: row.source_locator,
    sourceHash: row.source_hash,
    ...(row.previous_envelope_id === null ? {} : { previousEnvelopeId: row.previous_envelope_id }),
    recordedAt: row.recorded_at,
    ...(row.occurred_at === null ? {} : { occurredAt: row.occurred_at }),
    ...(row.valid_from === null ? {} : { validFrom: row.valid_from }),
    ...(row.valid_to === null ? {} : { validTo: row.valid_to }),
    sourceTrust: row.source_trust,
    sensitivity: (isEnvelopeSensitivity(row.sensitivity) ? row.sensitivity : 'normal'),
    scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
    completeness: (row.completeness === 'partial' ? 'partial' : 'complete') as MemoryEnvelopeCompleteness,
    flags: parseFlags(row.flags_json),
    derivation: parseDerivation(row.derivation_json),
    blocks,
    evidenceIds: blocks.map((block) => block.evidenceId),
    truncated: row.truncated === 1,
    stale: row.stale === 1,
    ...(row.stale_reason === null ? {} : { staleReason: row.stale_reason }),
    retentionStatus: row.retention_status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  return deepFreeze(envelope);
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function defaultTrustFor(sourceKind: MemoryEnvelopeSourceKind): string {
  return EXTERNAL_SOURCE_KINDS.has(sourceKind) ? 'external_untrusted' : 'session_log';
}

function containsSecretDeep(value: unknown): boolean {
  if (typeof value === 'string') return containsSecretLikeText(value);
  if (Array.isArray(value)) return value.some((entry) => containsSecretDeep(entry));
  if (isPlainRecord(value)) return Object.values(value).some((entry) => containsSecretDeep(entry));
  return false;
}

function normalizeTimestamp(value: unknown, field: string): Validation<string | undefined> {
  if (value === undefined) return valid(undefined);
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 64) {
    return invalidResult(invalid(`${field} must be an ISO timestamp`));
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return invalidResult(invalid(`${field} must be an ISO timestamp`));
  return valid(new Date(parsed).toISOString());
}

type Validation<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly result: MemoryEnvelopeIngestResult };

function valid<T>(value: T): Validation<T> {
  return { ok: true, value };
}

function invalidResult<T>(result: MemoryEnvelopeIngestResult): Validation<T> {
  return { ok: false, result };
}

function validateFlags(value: unknown): Validation<readonly string[]> {
  if (value === undefined) return valid([]);
  if (!Array.isArray(value) || value.length > MAX_ENVELOPE_FLAGS) return invalidResult(invalid('flags must be an array of at most 16 short labels'));
  const flags: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_FLAG_CHARS) return invalidResult(invalid('each flag must be a short bounded string'));
    if (containsSecretLikeText(entry)) return invalidResult(blocked('a flag field looks like a credential and is not stored'));
    if (/secret/iu.test(entry)) return invalidResult(blocked('a flag must not declare secret content'));
    if (!TOKEN_PATTERN.test(entry)) return invalidResult(invalid('each flag must be a safe label'));
    if (seen.has(entry)) return invalidResult(invalid('flags must be unique'));
    seen.add(entry);
    flags.push(entry);
  }
  return valid(flags);
}

function validateDerivation(value: unknown): Validation<readonly MemoryEnvelopeDerivationStep[]> {
  if (value === undefined) return valid([]);
  if (!Array.isArray(value) || value.length > MAX_DERIVATION_STEPS) return invalidResult(invalid('derivation must be an array of at most 16 steps'));
  const steps: MemoryEnvelopeDerivationStep[] = [];
  for (const entry of value) {
    if (!isPlainRecord(entry) || !hasOnlyKeys(entry, DERIVATION_KEYS)) return invalidResult(invalid('each derivation step must be a known object shape'));
    if (!isBoundedText(entry.stage, MAX_STAGE_CHARS)) return invalidResult(invalid('a derivation step needs a bounded stage'));
    if (containsSecretLikeText(entry.stage)) return invalidResult(blocked('a derivation field looks like a credential and is not stored'));
    const step: { readonly stage: string; tool?: string; model?: string; version?: string; paramsHash?: string } = { stage: entry.stage };
    const fields: readonly (readonly ['tool' | 'model' | 'version' | 'paramsHash', number])[] = [
      ['tool', MAX_TOOL_CHARS], ['model', MAX_MODEL_CHARS], ['version', MAX_VERSION_CHARS], ['paramsHash', MAX_PARAMS_HASH_CHARS],
    ];
    for (const [field, maxChars] of fields) {
      const fieldValue = entry[field];
      if (fieldValue === undefined) continue;
      if (!isBoundedText(fieldValue, maxChars)) return invalidResult(invalid(`a derivation ${field} value must be a bounded non-empty string`));
      if (containsSecretLikeText(fieldValue)) return invalidResult(blocked('a derivation field looks like a credential and is not stored'));
      step[field] = fieldValue;
    }
    steps.push(step);
  }
  return valid(steps);
}

export async function ingestEnvelope(
  host: MemoryServiceHost,
  input: MemoryEnvelopeInput,
  caller: MemoryCaller,
): Promise<MemoryEnvelopeIngestResult> {
  let resolvedCaller: MemoryCaller;
  try {
    resolvedCaller = requireCaller(caller);
  } catch (error) {
    if (error instanceof MemoryError) return failure(error.code, error.message);
    throw error;
  }
  if (!isPlainRecord(input)) return invalid('envelope input must be an object');
  if (!hasOnlyKeys(input, ENVELOPE_INPUT_KEYS)) return invalid('envelope input contains an unknown field');
  if (containsSecretDeep(input)) return blocked('an envelope field looks like a credential or secret and is not stored');
  if (input.schemaVersion !== MEMORY_ENVELOPE_SCHEMA_VERSION) return invalid('schemaVersion must be 1');
  if (!isEnvelopeSourceKind(input.sourceKind)) {
    return invalid('sourceKind must be one of session_log, web_page, local_file, audio, video');
  }
  if (typeof input.sourceId !== 'string' || input.sourceId.trim().length === 0 || input.sourceId.trim().length > MAX_SOURCE_ID_CHARS) {
    return invalid('sourceId must be a non-empty bounded string');
  }
  if (typeof input.sourceLocator !== 'string' || input.sourceLocator.trim().length === 0 || input.sourceLocator.trim().length > MAX_SOURCE_LOCATOR_CHARS) {
    return invalid('sourceLocator must be a non-empty bounded string');
  }
  if (containsSecretLikeText(input.sourceId) || containsSecretLikeText(input.sourceLocator)) {
    return blocked('an envelope source field looks like a credential and is not stored');
  }
  if (input.sourceHash !== undefined) {
    if (typeof input.sourceHash !== 'string' || input.sourceHash.length === 0 || input.sourceHash.trim().length === 0 || input.sourceHash.length > MAX_SOURCE_HASH_CHARS) {
      return invalid('sourceHash must be a non-empty bounded string');
    }
    if (containsSecretLikeText(input.sourceHash)) return blocked('the sourceHash field looks like a credential and is not stored');
  }
  if (input.sourceTrust !== undefined && !isToken(input.sourceTrust, MAX_SOURCE_TRUST_CHARS)) {
    return invalid('sourceTrust must be a short safe label');
  }
  if (input.sourceTrust !== undefined && containsSecretLikeText(input.sourceTrust)) {
    return blocked('the sourceTrust field looks like a credential and is not stored');
  }
  if (input.scopeConfirmed !== undefined && typeof input.scopeConfirmed !== 'boolean') {
    return invalid('scopeConfirmed must be a boolean when supplied');
  }
  if (isPlainRecord(input.scope) && !hasOnlyKeys(input.scope, SCOPE_KEYS)) {
    return invalid('scope contains an unknown field');
  }
  if (input.completeness !== undefined && input.completeness !== 'complete' && input.completeness !== 'partial') {
    return invalid('completeness must be complete or partial');
  }
  const flagsResult = validateFlags(input.flags);
  if (!flagsResult.ok) return flagsResult.result;
  const derivationResult = validateDerivation(input.derivation);
  if (!derivationResult.ok) return derivationResult.result;
  if (!Array.isArray(input.chunks)) return invalid('chunks must be an array');
  const sensitivity = input.sensitivity === undefined ? 'normal' : input.sensitivity;
  if (!isEnvelopeSensitivity(sensitivity)) {
    return failure(sensitivity === 'secret' ? 'MEMORY_CONTENT_BLOCKED' : 'MEMORY_INVALID_INPUT', 'sensitivity must be one of normal, private');
  }
  const sourceTrust = input.sourceTrust ?? defaultTrustFor(input.sourceKind);
  const sourceId = input.sourceId.trim();
  const sourceLocator = input.sourceLocator.trim();
  let scope: MemoryScope;
  if (input.scope !== undefined) {
    try {
      scope = resolveRequestedScope(input.scope, resolvedCaller);
    } catch (error) {
      if (error instanceof MemoryError) return failure(error.code, error.message);
      throw error;
    }
    if ((scope.type === 'project' || scope.type === 'user') && input.scopeConfirmed !== true) {
      return failure('MEMORY_PROMOTION_REQUIRES_CONFIRMATION', 'explicit project or user envelope scope requires scopeConfirmed: true from a trusted adapter');
    }
  } else if (typeof resolvedCaller.taskId === 'string' && resolvedCaller.taskId.length > 0) {
    scope = { type: 'task', id: resolvedCaller.taskId };
  } else if (typeof resolvedCaller.sessionId === 'string' && resolvedCaller.sessionId.length > 0) {
    scope = { type: 'session', id: resolvedCaller.sessionId };
  } else {
    return failure('MEMORY_SCOPE_UNAVAILABLE', 'no task or session scope is available for this envelope');
  }
  if (containsSecretLikeText(scope.id)) return blocked('the scope identity looks like a credential and is not stored');
  const recordedAtResult = normalizeTimestamp(input.recordedAt, 'recordedAt');
  if (!recordedAtResult.ok) return recordedAtResult.result;
  const occurredAtResult = normalizeTimestamp(input.occurredAt, 'occurredAt');
  if (!occurredAtResult.ok) return occurredAtResult.result;
  const validFromResult = normalizeTimestamp(input.validFrom, 'validFrom');
  if (!validFromResult.ok) return validFromResult.result;
  const validToResult = normalizeTimestamp(input.validTo, 'validTo');
  if (!validToResult.ok) return validToResult.result;
  if (validFromResult.value !== undefined && validToResult.value !== undefined
    && Date.parse(validFromResult.value) > Date.parse(validToResult.value)) {
    return invalid('validFrom must not be after validTo');
  }
  const now = nowIso(host.clock);
  const recordedAt = recordedAtResult.value ?? now;
  const occurredAt = occurredAtResult.value ?? null;
  const validFrom = validFromResult.value ?? null;
  const validTo = validToResult.value ?? null;
  const normalizedBlocks: NormalizedEnvelopeBlock[] = [];
  for (const raw of input.chunks) {
    if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ENVELOPE_CHUNK_KEYS)) return invalid('each chunk must be a known object shape');
    if (typeof raw.content !== 'string') return invalid('each chunk must have string content');
    if (containsSecretLikeText(raw.content)) return blocked('chunk content looks like a credential or secret and is not stored');
    const normalized = normalizeWhitespace(raw.content);
    if (normalized.length === 0) continue;
    const ordinal = normalizedBlocks.length;
    let locator = `${sourceLocator}#${ordinal}`;
    if (raw.locator !== undefined) {
      if (typeof raw.locator !== 'string' || raw.locator.trim().length === 0 || raw.locator.length > MAX_LOCATOR_CHARS) {
        return invalid('a chunk locator must be a non-empty bounded string when supplied');
      }
      if (containsSecretLikeText(raw.locator)) return blocked('a chunk locator looks like a credential and is not stored');
      locator = raw.locator;
    }
    let language: string | undefined;
    if (raw.language !== undefined) {
      if (typeof raw.language !== 'string' || raw.language.length > MAX_LANGUAGE_CHARS || !LANGUAGE_PATTERN.test(raw.language)) {
        return invalid('language must be a short bounded language tag');
      }
      if (containsSecretLikeText(raw.language)) return blocked('the language field looks like a credential and is not stored');
      language = raw.language;
    }
    let chunkTrust = sourceTrust;
    if (raw.sourceTrust !== undefined) {
      if (!isToken(raw.sourceTrust, MAX_SOURCE_TRUST_CHARS)) return invalid('chunk sourceTrust must be a short safe label');
      if (containsSecretLikeText(raw.sourceTrust)) return blocked('a chunk sourceTrust looks like a credential and is not stored');
      chunkTrust = raw.sourceTrust;
    }
    const chunkOccurred = normalizeTimestamp(raw.occurredAt, 'chunk occurredAt');
    if (!chunkOccurred.ok) return chunkOccurred.result;
    const chunkValidFrom = normalizeTimestamp(raw.validFrom, 'chunk validFrom');
    if (!chunkValidFrom.ok) return chunkValidFrom.result;
    const chunkValidTo = normalizeTimestamp(raw.validTo, 'chunk validTo');
    if (!chunkValidTo.ok) return chunkValidTo.result;
    if (chunkValidFrom.value !== undefined && chunkValidTo.value !== undefined
      && Date.parse(chunkValidFrom.value) > Date.parse(chunkValidTo.value)) {
      return invalid('chunk validFrom must not be after validTo');
    }
    let mediaRef: import('./media-ref-contracts.ts').MediaRefInput | undefined;
    if (raw.mediaRef !== undefined) {
      const validatedMedia = validateMediaRefInput(raw.mediaRef);
      if (!validatedMedia.ok) return invalid(validatedMedia.reason);
      mediaRef = validatedMedia.value;
    }
    normalizedBlocks.push({
      content: normalized,
      locator,
      ...(language === undefined ? {} : { language }),
      ...(chunkOccurred.value === undefined ? {} : { occurredAt: chunkOccurred.value }),
      ...(chunkValidFrom.value === undefined ? {} : { validFrom: chunkValidFrom.value }),
      ...(chunkValidTo.value === undefined ? {} : { validTo: chunkValidTo.value }),
      sourceTrust: chunkTrust,
      ...(mediaRef === undefined ? {} : { mediaRef }),
    });
  }
  const sourceHash = input.sourceHash !== undefined ? input.sourceHash : computeSourceHash(normalizedBlocks);
  const completeness: MemoryEnvelopeCompleteness = input.completeness === 'partial' ? 'partial' : 'complete';
  const ledger = host.requireLedger();
  const snapshotKey: EnvelopeSnapshotKey = {
    scopeType: scope.type,
    scopeId: scope.id,
    sourceKind: input.sourceKind,
    sourceId,
    sourceLocator,
    sourceHash,
  };
  const existing = ledger.findActiveEnvelopeBySnapshot(snapshotKey);
  if (existing !== undefined) return { ok: true, reused: true, envelope: toEnvelope(ledger, existing) };
  const maxChars = host.config.maxExcerptChars;
  const createdAt = now;
  const outcome: { readonly reused: boolean; readonly envelopeId: string } = ledger.transaction(() => {
    const raced = ledger.findActiveEnvelopeBySnapshot(snapshotKey);
    if (raced !== undefined) return { reused: true, envelopeId: raced.id };
    const sourceKey: EnvelopeSourceKey = { scopeType: scope.type, scopeId: scope.id, sourceKind: input.sourceKind, sourceId };
    const previous = ledger.getLatestEnvelopeForSource(sourceKey);
    if (previous !== undefined) ledger.markSourceEnvelopesStale(sourceKey, 'newer_snapshot', createdAt);
    const envelopeId = host.newId('env');
    let remainingBudget = maxChars * MAX_ENVELOPE_BLOCKS;
    let anyTruncated = normalizedBlocks.length > MAX_ENVELOPE_BLOCKS;
    const blockRows: EnvelopeBlockRow[] = [];
    for (let ordinal = 0; ordinal < normalizedBlocks.length && ordinal < MAX_ENVELOPE_BLOCKS; ordinal += 1) {
      const block = normalizedBlocks[ordinal];
      if (block === undefined) break;
      const blockBudget = Math.min(maxChars, remainingBudget);
      if (blockBudget <= 0) { anyTruncated = true; break; }
      const wasTruncated = block.content.length > blockBudget;
      const content = wasTruncated ? boundedText(block.content, blockBudget) : block.content;
      if (wasTruncated) anyTruncated = true;
      remainingBudget -= content.length;
      const evidenceId = host.newId('ev');
      blockRows.push(buildEnvelopeBlockRow({
        id: host.newId('blk'),
        envelopeId,
        ordinal,
        content,
        contentHash: hashText(content),
        locator: block.locator,
        language: block.language ?? null,
        occurredAt: block.occurredAt ?? null,
        validFrom: block.validFrom ?? null,
        validTo: block.validTo ?? null,
        sourceTrust: block.sourceTrust,
        truncated: wasTruncated,
        evidenceId,
        createdAt,
      }));
    }
    const envelopeRow = buildEnvelopeRow({
      id: envelopeId,
      sourceKind: input.sourceKind,
      sourceId,
      sourceLocator,
      sourceHash,
      previousEnvelopeId: previous?.id ?? null,
      recordedAt,
      occurredAt,
      validFrom,
      validTo,
      sourceTrust,
      sensitivity,
      scope,
      completeness,
      flags: flagsResult.value,
      derivation: derivationResult.value,
      truncated: anyTruncated,
      createdAt,
    });
    for (const block of blockRows) {
      ledger.insertEvidence({
        id: block.evidence_id,
        scope_type: scope.type,
        scope_id: scope.id,
        source_kind: input.sourceKind,
        source_session_id: null,
        source_event_seq: null,
        source_message_id: null,
        source_ref: block.locator,
        excerpt: block.content,
        content_hash: block.content_hash,
        occurred_at: block.occurred_at ?? occurredAt,
        recorded_at: recordedAt,
        source_trust: block.source_trust,
        sensitivity,
        retention_status: 'active',
        created_at: createdAt,
      });
    }
    insertEnvelopeRecords(ledger, envelopeRow, blockRows);
    const mediaDb = getLedgerDatabase(ledger);
    for (const blockRow of blockRows) {
      const normalizedBlock = normalizedBlocks[blockRow.ordinal];
      if (normalizedBlock?.mediaRef === undefined) continue;
      insertMediaRef(host, mediaDb, normalizedBlock.mediaRef, {
        evidenceId: blockRow.evidence_id, envelopeId, scope, sensitivity, now: createdAt,
      });
    }
    return { reused: false, envelopeId };
  });
  const row = ledger.getEnvelope(outcome.envelopeId);
  if (row === undefined) throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'memory envelope was not persisted');
  return { ok: true, reused: outcome.reused, envelope: toEnvelope(ledger, row) };
}

export async function getEnvelope(
  host: MemoryServiceHost,
  id: string,
  caller: MemoryCaller,
): Promise<MemoryEnvelope | undefined> {
  let resolvedCaller: MemoryCaller;
  try {
    resolvedCaller = requireCaller(caller);
  } catch {
    return undefined;
  }
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) return undefined;
  const ledger = host.requireLedger();
  const row = ledger.getEnvelope(id);
  if (row === undefined) return undefined;
  if (!visibleScopeKeys(resolvedCaller).has(scopeKeyOfRow(row))) return undefined;
  return toEnvelope(ledger, row);
}

function staleFailure(code: string, reason: string): MemoryEnvelopeStaleResult {
  return { ok: false, code, reason, changed: false };
}

type StaleReasonValidation =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly result: MemoryEnvelopeStaleResult };

function validateStaleReason(reason: unknown): StaleReasonValidation {
  if (typeof reason !== 'string') {
    return { ok: false, result: staleFailure('MEMORY_INVALID_INPUT', 'stale reason must be a non-empty bounded string') };
  }
  const trimmed = reason.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_STALE_REASON_CHARS) {
    return { ok: false, result: staleFailure('MEMORY_INVALID_INPUT', 'stale reason must be a non-empty bounded string') };
  }
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) {
    return { ok: false, result: staleFailure('MEMORY_INVALID_INPUT', 'stale reason must not contain control characters') };
  }
  if (containsSecretLikeText(trimmed)) {
    return { ok: false, result: staleFailure('MEMORY_CONTENT_BLOCKED', 'a stale reason looks like a credential or secret and is not stored') };
  }
  return { ok: true, value: trimmed };
}

export async function markEnvelopeStale(
  host: MemoryServiceHost,
  id: string,
  reason: string,
  caller: MemoryCaller,
): Promise<MemoryEnvelopeStaleResult> {
  const reasonResult = validateStaleReason(reason);
  if (!reasonResult.ok) return reasonResult.result;
  let resolvedCaller: MemoryCaller;
  try {
    resolvedCaller = requireCaller(caller);
  } catch (error) {
    if (error instanceof MemoryError) return staleFailure(error.code, error.message);
    throw error;
  }
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
    return staleFailure('MEMORY_NOT_FOUND', 'memory envelope not found');
  }
  const ledger = host.requireLedger();
  const visible = visibleScopeKeys(resolvedCaller);
  const row = ledger.getEnvelope(id);
  if (row === undefined || !visible.has(scopeKeyOfRow(row))) {
    return staleFailure('MEMORY_NOT_FOUND', 'memory envelope not found');
  }
  if (row.stale === 1) {
    return {
      ok: true, changed: false, stale: true,
      ...(row.stale_reason === null ? {} : { staleReason: row.stale_reason }),
      envelope: toEnvelope(ledger, row),
    };
  }
  const changed = ledger.transaction(() => ledger.markEnvelopeStale(id, reasonResult.value, nowIso(host.clock)));
  const updated = ledger.getEnvelope(id);
  if (updated === undefined) return staleFailure('MEMORY_NOT_FOUND', 'memory envelope not found');
  return {
    ok: true,
    changed,
    stale: updated.stale === 1,
    ...(updated.stale_reason === null ? {} : { staleReason: updated.stale_reason }),
    envelope: toEnvelope(ledger, updated),
  };
}

export async function listEnvelopes(
  host: MemoryServiceHost,
  caller: MemoryCaller,
  options: MemoryEnvelopeListOptions = {},
): Promise<readonly MemoryEnvelope[]> {
  let resolvedCaller: MemoryCaller;
  try {
    resolvedCaller = requireCaller(caller);
  } catch {
    return [];
  }
  if (options === null || options === undefined || typeof options !== 'object' || Array.isArray(options)) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'envelope list options must be an object');
  }
  const rawLimit = options.limit ?? DEFAULT_ENVELOPE_LIST_LIMIT;
  const limit = Number.isInteger(rawLimit) ? Math.min(MAX_ENVELOPE_LIST_LIMIT, Math.max(1, rawLimit)) : DEFAULT_ENVELOPE_LIST_LIMIT;
  if (options.sourceKind !== undefined && !isEnvelopeSourceKind(options.sourceKind)) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'sourceKind must be one of session_log, web_page, local_file, audio, video');
  }
  if (options.sourceId !== undefined && (typeof options.sourceId !== 'string' || options.sourceId.length === 0 || options.sourceId.length > MAX_SOURCE_ID_CHARS)) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'sourceId filter must be a non-empty bounded string');
  }
  const visible = visibleScopeKeys(resolvedCaller);
  const scopeKeys = new Set<string>();
  if (options.scope !== undefined) {
    for (const scope of resolveScopeFilter(options.scope, resolvedCaller)) {
      const key = scopeKeyOf(scope.type, scope.id);
      if (visible.has(key)) scopeKeys.add(key);
    }
  } else {
    for (const key of visible) scopeKeys.add(key);
  }
  const ledger = host.requireLedger();
  return ledger.listEnvelopes({
    scopeKeys,
    ...(options.sourceId === undefined ? {} : { sourceId: options.sourceId }),
    ...(options.sourceKind === undefined ? {} : { sourceKind: options.sourceKind }),
    limit,
  }).map((row) => toEnvelope(ledger, row));
}
function forgetFailure(code: string, reason: string): MemoryEnvelopeForgetResult {
  return { ok: false, code, reason, deleted: false };
}

/**
 * Explicitly forget one visible Memory Envelope. The whole envelope (blocks, linked evidence and
 * plugin-owned export/backup copies) is removed transactionally only when no evidence of the
 * envelope is still referenced by any commitment. Invisible ids and missing ids yield the same
 * MEMORY_NOT_FOUND result; a repeated forget after success is therefore a safe no-op refusal.
 * Original sources, Session Log, media originals and DSH attachments are never touched.
 */
export async function forgetEnvelope(
  host: MemoryServiceHost,
  id: string,
  caller: MemoryCaller,
): Promise<MemoryEnvelopeForgetResult> {
  let resolvedCaller: MemoryCaller;
  try {
    resolvedCaller = requireCaller(caller);
  } catch (error) {
    if (error instanceof MemoryError) return forgetFailure(error.code, error.message);
    throw error;
  }
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
    return forgetFailure('MEMORY_NOT_FOUND', 'memory envelope not found');
  }
  const ledger = host.requireLedger();
  const visible = visibleScopeKeys(resolvedCaller);
  const existing = ledger.getEnvelope(id);
  if (existing === undefined || !visible.has(scopeKeyOfRow(existing))) {
    return forgetFailure('MEMORY_NOT_FOUND', 'memory envelope not found');
  }
  host.fenceRetrievalSync();
  const outcome = purgeEnvelope(ledger, host.retrieval, id);
  if (outcome.blocked) {
    return {
      ok: false, code: 'MEMORY_CONFLICT',
      reason: 'memory envelope evidence is still referenced by a commitment; forget that commitment first',
      envelopeId: id, deleted: false, referencedEvidenceCount: outcome.referencedEvidenceCount,
    };
  }
  if (!outcome.removed) return forgetFailure('MEMORY_NOT_FOUND', 'memory envelope not found');
  try { (host as unknown as { rebuildCalibrationStates?: () => unknown }).rebuildCalibrationStates?.(); } catch { /* fail-open derived rebuild */ }
  try { (host as unknown as { rebuildWorldCalibrationStates?: () => unknown }).rebuildWorldCalibrationStates?.(); } catch { /* fail-open derived rebuild */ }
  try { (host as unknown as { rebuildMemoryMeta?: () => unknown }).rebuildMemoryMeta?.(); } catch { /* fail-open derived rebuild */ }
  ledger.checkpoint('TRUNCATE');
  return {
    ok: true,
    deleted: true,
    envelopeId: id,
    counts: outcome.counts,
    boundary: MEMORY_ENVELOPE_FORGET_BOUNDARY,
    ...(outcome.warnings.length > 0 ? { warnings: outcome.warnings } : {}),
  };
}
