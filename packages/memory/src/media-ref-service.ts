/** Spec #37 T16 (ticket #53) multimodal MediaRef evidence: metadata-only refs linked to Memory Envelope blocks. */
import { MemoryError, type MemoryCaller, type MemoryScope, type MemoryScopeFilter } from './contracts.ts';
import type { MemoryServiceHost } from './memory-service-host.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import type { SqliteDatabase } from './sqlite-backend.ts';
import { nowIso } from './service-utils.ts';
import { requireCaller, resolveScopeFilter, scopeKeyOf, scopeKeyOfRow, visibleScopeKeys } from './scope.ts';
import { containsSecretLikeText } from './safety.ts';
import { activeSpaceRoles } from './team-acl-service.ts';
import {
  MEDIA_KINDS, MEDIA_REF_NOTICE, type MediaKind, type MediaRef, type MediaRefInput, type MediaRefSearchHit,
  type MediaRefSearchOptions, type MediaRefSearchResult, type MediaTimeRange,
} from './media-ref-contracts.ts';

const MEDIA_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const HASH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:_-]{15,127}$/u;
const MIME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.+_-]*\/[A-Za-z0-9][A-Za-z0-9.+_-]*$/u;
const LANGUAGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/u;
const MEDIA_REF_INPUT_KEYS: ReadonlySet<string> = new Set([
  'mediaId', 'kind', 'locator', 'contentHash', 'mime', 'language', 'timeRange', 'transcriptRef',
]);
const TIME_RANGE_KEYS: ReadonlySet<string> = new Set(['startMs', 'endMs']);

export interface MediaRefRow {
  readonly id: string;
  readonly media_id: string;
  readonly evidence_id: string | null;
  readonly envelope_id: string | null;
  readonly kind: string;
  readonly locator: string;
  readonly content_hash: string;
  readonly mime: string;
  readonly language: string;
  readonly time_range_json: string | null;
  readonly transcript_ref: string | null;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly sensitivity: string;
  readonly retention_policy: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseTimeRange(value: unknown): MediaTimeRange | null | undefined {
  if (value === undefined || value === null) return null;
  if (!isPlainRecord(value) || Object.keys(value).some((key) => !TIME_RANGE_KEYS.has(key))) return undefined;
  const start = value.startMs; const end = value.endMs;
  if (start !== undefined && (typeof start !== 'number' || !Number.isFinite(start) || start < 0)) return undefined;
  if (end !== undefined && (typeof end !== 'number' || !Number.isFinite(end) || end < 0)) return undefined;
  if (typeof start === 'number' && typeof end === 'number' && end < start) return undefined;
  return { ...(typeof start === 'number' ? { startMs: start } : {}), ...(typeof end === 'number' ? { endMs: end } : {}) };
}

export function validateMediaRefInput(value: unknown): { readonly ok: true; readonly value: MediaRefInput } | { readonly ok: false; readonly reason: string } {
  if (!isPlainRecord(value)) return { ok: false, reason: 'mediaRef must be an object' };
  if (Object.keys(value).some((key) => !MEDIA_REF_INPUT_KEYS.has(key))) return { ok: false, reason: 'mediaRef contains an unknown field (binary content is never accepted)' };
  if (typeof value.mediaId !== 'string' || !MEDIA_ID_PATTERN.test(value.mediaId)) return { ok: false, reason: 'mediaId must be a bounded safe identifier' };
  if (typeof value.kind !== 'string' || !(MEDIA_KINDS as readonly string[]).includes(value.kind)) return { ok: false, reason: 'kind must be image, audio, video or file' };
  if (typeof value.locator !== 'string' || value.locator.trim().length === 0 || value.locator.length > 1024 || /[\u0000-\u001f\u007f]/u.test(value.locator)) return { ok: false, reason: 'locator must be a bounded non-empty reference' };
  if (/^data:/iu.test(value.locator.trim())) return { ok: false, reason: 'inline data URIs are not accepted; a MediaRef is a pointer to the original media' };
  if (containsSecretLikeText(value.locator)) return { ok: false, reason: 'locator looks like a credential and is not stored' };
  if (typeof value.contentHash !== 'string' || !HASH_PATTERN.test(value.contentHash)) return { ok: false, reason: 'contentHash must be a bounded hash token' };
  if (typeof value.mime !== 'string' || value.mime.length > 128 || !MIME_PATTERN.test(value.mime)) return { ok: false, reason: 'mime must be a bounded media type' };
  if (typeof value.language !== 'string' || !LANGUAGE_PATTERN.test(value.language)) return { ok: false, reason: 'language must be a short bounded language tag (use und when unknown)' };
  const timeRange = parseTimeRange(value.timeRange);
  if (timeRange === undefined) return { ok: false, reason: 'timeRange must contain finite non-negative startMs/endMs with endMs >= startMs' };
  if (value.transcriptRef !== undefined && (typeof value.transcriptRef !== 'string' || value.transcriptRef.length === 0 || value.transcriptRef.length > 256 || containsSecretLikeText(value.transcriptRef))) return { ok: false, reason: 'transcriptRef must be a bounded reference when supplied' };
  return { ok: true, value: {
    mediaId: value.mediaId, kind: value.kind as MediaKind, locator: value.locator.trim(), contentHash: value.contentHash,
    mime: value.mime, language: value.language, timeRange,
    ...(typeof value.transcriptRef === 'string' ? { transcriptRef: value.transcriptRef } : {}),
  } };
}

export function mediaRefFromRow(row: MediaRefRow): MediaRef {
  let timeRange: MediaTimeRange | null = null;
  if (row.time_range_json !== null) { try { timeRange = parseTimeRange(JSON.parse(row.time_range_json)) ?? null; } catch { timeRange = null; } }
  return {
    mediaId: row.media_id, kind: row.kind as MediaKind, locator: row.locator, contentHash: row.content_hash, mime: row.mime,
    language: row.language, timeRange,
    ...(row.transcript_ref === null ? {} : { transcriptRef: row.transcript_ref }),
    ...(row.evidence_id === null ? {} : { evidenceId: row.evidence_id }),
    ...(row.envelope_id === null ? {} : { envelopeId: row.envelope_id }),
    scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
  };
}

/** Insert one validated MediaRef linked to its evidence/envelope block. Called inside envelope ingest. */
export function insertMediaRef(
  host: MemoryServiceHost, db: SqliteDatabase, input: MediaRefInput, context: {
    readonly evidenceId: string; readonly envelopeId: string; readonly scope: MemoryScope;
    readonly sensitivity: string; readonly now: string;
  },
): MediaRef {
  const timeRangeJson = input.timeRange === null || input.timeRange === undefined ? null : JSON.stringify(input.timeRange);
  const transcriptRef = input.transcriptRef ?? context.evidenceId;
  const id = host.newId('mref');
  db.prepare('INSERT INTO media_refs(id, media_id, evidence_id, envelope_id, kind, locator, content_hash, mime, language, time_range_json, transcript_ref, scope_type, scope_id, created_at, updated_at, sensitivity, retention_policy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, input.mediaId, context.evidenceId, context.envelopeId, input.kind, input.locator, input.contentHash, input.mime, input.language, timeRangeJson, transcriptRef, context.scope.type, context.scope.id, context.now, context.now, context.sensitivity === 'private' ? 'private' : 'normal', 'evidence-30d');
  const row = db.prepare('SELECT * FROM media_refs WHERE id = ?').get(id) as unknown as MediaRefRow;
  return mediaRefFromRow(row);
}

export function listMediaRefsForEvidence(db: SqliteDatabase, evidenceIds: readonly string[]): MediaRef[] {
  if (evidenceIds.length === 0) return [];
  const out: MediaRef[] = [];
  for (const evidenceId of evidenceIds) {
    try {
      const rows = db.prepare('SELECT * FROM media_refs WHERE evidence_id = ? ORDER BY created_at ASC, id ASC').all(evidenceId) as unknown as MediaRefRow[];
      for (const row of rows) out.push(mediaRefFromRow(row));
    } catch { /* table absent on a partial schema */ }
  }
  return out;
}

export function listMediaRefsForEnvelope(db: SqliteDatabase, envelopeId: string): MediaRef[] {
  try {
    return (db.prepare('SELECT * FROM media_refs WHERE envelope_id = ? ORDER BY created_at ASC, id ASC').all(envelopeId) as unknown as MediaRefRow[]).map(mediaRefFromRow);
  } catch { return []; }
}

/** MediaRef for one evidence row (used by evidenceRef / getEvidence / getEnvelope mapping). */
export function mediaRefForEvidence(host: MemoryServiceHost, evidenceId: string): MediaRef | undefined {
  try {
    const db = getLedgerDatabase(host.requireLedger());
    const row = db.prepare('SELECT * FROM media_refs WHERE evidence_id = ? ORDER BY created_at ASC, id ASC LIMIT 1').get(evidenceId) as unknown as MediaRefRow | undefined;
    return row === undefined ? undefined : mediaRefFromRow(row);
  } catch { return undefined; }
}

/** A MediaRef inherits the visibility of its source evidence; evidence shared to a team space is visible to active members. */
function canSeeMediaRow(db: SqliteDatabase, caller: MemoryCaller, row: MediaRefRow, visible: Set<string>, roles?: Map<string, string>): boolean {
  if (visible.has(row.scope_type + ':' + row.scope_id)) return true;
  const activeRoles = roles ?? activeSpaceRoles(db, caller);
  if (row.scope_type === 'team' && activeRoles.has(row.scope_id)) return true;
  if (row.evidence_id !== null) {
    try {
      const shared = db.prepare("SELECT DISTINCT scope_id FROM memory_record_versions WHERE scope_type = 'team' AND evidence_refs_json LIKE ?").all('%"' + row.evidence_id + '"%') as unknown as { scope_id: string }[];
      if (shared.some((entry) => activeRoles.has(entry.scope_id))) return true;
    } catch { /* optional record table */ }
  }
  return false;
}

function visibleMediaRows(host: MemoryServiceHost, caller: MemoryCaller, options: MediaRefSearchOptions = {}): MediaRefRow[] {
  const db = getLedgerDatabase(host.requireLedger());
  const visible = visibleScopeKeys(caller);
  let requested: Set<string> | undefined;
  if (options.scope !== undefined) {
    requested = new Set(resolveScopeFilter(options.scope as MemoryScopeFilter, caller).map((scope) => scope.type + ':' + scope.id));
  }
  const rows = db.prepare('SELECT * FROM media_refs ORDER BY created_at DESC, id ASC').all() as unknown as MediaRefRow[];
  const roles = activeSpaceRoles(db, caller);
  return rows.filter((row) => {
    if (requested !== undefined && !requested.has(row.scope_type + ':' + row.scope_id)) return false;
    if (options.kind !== undefined && row.kind !== options.kind) return false;
    return canSeeMediaRow(db, caller, row, visible, roles);
  });
}

export function getMediaRef(host: MemoryServiceHost, mediaId: string, caller: MemoryCaller): MediaRef | undefined {
  let resolvedCaller: MemoryCaller;
  try { resolvedCaller = requireCaller(caller); } catch { return undefined; }
  if (typeof mediaId !== 'string' || mediaId.length === 0 || mediaId.length > 128) return undefined;
  try {
    const db = getLedgerDatabase(host.requireLedger());
    const visible = visibleScopeKeys(resolvedCaller);
    const rows = db.prepare('SELECT * FROM media_refs WHERE media_id = ? ORDER BY created_at ASC, id ASC').all(mediaId) as unknown as MediaRefRow[];
    const roles = activeSpaceRoles(db, resolvedCaller);
    const row = rows.find((entry) => canSeeMediaRow(db, resolvedCaller, entry, visible, roles));
    return row === undefined ? undefined : mediaRefFromRow(row);
  } catch { return undefined; }
}

export function listMediaRefs(host: MemoryServiceHost, caller: MemoryCaller, options: MediaRefSearchOptions = {}): readonly MediaRef[] {
  let resolvedCaller: MemoryCaller;
  try { resolvedCaller = requireCaller(caller); } catch { return []; }
  try { return visibleMediaRows(host, resolvedCaller, options).map(mediaRefFromRow); } catch { return []; }
}

function queryTokens(query: string | undefined): string[] {
  if (typeof query !== 'string') return [];
  return [...new Set(query.toLowerCase().match(/[a-z0-9_\u4e00-\u9fff]{2,}/gu) ?? [])].slice(0, 16);
}

export function searchMediaRefs(host: MemoryServiceHost, caller: MemoryCaller, query: string, options: MediaRefSearchOptions = {}): MediaRefSearchResult {
  const empty: MediaRefSearchResult = { items: [], total: 0, truncated: false, notice: MEDIA_REF_NOTICE };
  let resolvedCaller: MemoryCaller;
  try { resolvedCaller = requireCaller(caller); } catch { return empty; }
  try {
    const db = getLedgerDatabase(host.requireLedger());
    const rows = visibleMediaRows(host, resolvedCaller, options);
    const tokens = queryTokens(query);
    const limit = options.limit === undefined ? 20 : Math.min(100, Math.max(1, Math.trunc(options.limit)));
    const hits: MediaRefSearchHit[] = [];
    for (const row of rows) {
      let hay = [row.media_id, row.kind, row.mime, row.language, row.locator, row.transcript_ref ?? ''].join('\n').toLowerCase();
      if (row.evidence_id !== null) {
        try { const evidence = db.prepare('SELECT excerpt FROM evidence WHERE id = ?').get(row.evidence_id) as { excerpt?: unknown } | undefined; if (typeof evidence?.excerpt === 'string') hay += '\n' + evidence.excerpt.toLowerCase(); } catch { /* optional */ }
      }
      if (tokens.length > 0 && !tokens.some((token) => hay.includes(token))) continue;
      let recordRefs: string[] = [];
      if (row.evidence_id !== null) {
        try {
          const versions = db.prepare('SELECT v.logical_id, v.evidence_refs_json, v.scope_type, v.scope_id, v.retention_status, v.evidence_tier, v.governance, v.validity, r.latest_version_id FROM memory_record_versions v JOIN memory_records r ON r.logical_id = v.logical_id').all() as unknown as {
            logical_id: string; evidence_refs_json: string; scope_type: string; scope_id: string; retention_status: string;
            evidence_tier: string; governance: string; validity: string; latest_version_id: string;
          }[];
          const visibleKeys = visibleScopeKeys(resolvedCaller);
          const spaceRoles = activeSpaceRoles(db, resolvedCaller);
          recordRefs = [...new Set(versions.filter((version) => {
            if (version.retention_status !== 'active') return false;
            if (version.evidence_tier !== 'provisional' && version.evidence_tier !== 'established') return false;
            if (version.governance !== 'active' || version.validity !== 'current') return false;
            const scopeVisible = visibleKeys.has(scopeKeyOf(version.scope_type as MemoryScope['type'], version.scope_id))
              || (version.scope_type === 'team' && spaceRoles.has(version.scope_id));
            if (!scopeVisible) return false;
            try {
              const refs: unknown = JSON.parse(version.evidence_refs_json);
              return Array.isArray(refs) && refs.some((ref) => ref !== null && typeof ref === 'object' && (ref as { evidenceId?: unknown }).evidenceId === row.evidence_id);
            } catch { return false; }
          }).map((version) => version.logical_id))];
        } catch { recordRefs = []; }
      }
      hits.push({ mediaRef: mediaRefFromRow(row), ...(row.evidence_id === null ? {} : { evidenceId: row.evidence_id }), ...(row.envelope_id === null ? {} : { envelopeId: row.envelope_id }), recordRefs });
    }
    return { items: hits.slice(0, limit), total: hits.length, truncated: hits.length > limit, notice: MEDIA_REF_NOTICE };
  } catch { return empty; }
}

export function deleteMediaRefsForEvidence(db: SqliteDatabase, evidenceIds: readonly string[]): number {
  let deleted = 0;
  for (const evidenceId of evidenceIds) {
    try { deleted += Number((db.prepare('DELETE FROM media_refs WHERE evidence_id = ?').run(evidenceId) as { changes?: number | bigint }).changes ?? 0); } catch { /* table absent */ }
  }
  return deleted;
}

export function deleteMediaRefsForEnvelope(db: SqliteDatabase, envelopeId: string): number {
  try { return Number((db.prepare('DELETE FROM media_refs WHERE envelope_id = ?').run(envelopeId) as { changes?: number | bigint }).changes ?? 0); } catch { return 0; }
}

export function mediaRefCount(host: MemoryServiceHost): number {
  try { return Number((getLedgerDatabase(host.requireLedger()).prepare('SELECT COUNT(*) AS n FROM media_refs').get() as { n?: number } | undefined)?.n ?? 0); } catch { return 0; }
}

export function mediaRefNow(host: MemoryServiceHost): string { return nowIso(host.clock); }
export type { MemoryScopeFilter };
