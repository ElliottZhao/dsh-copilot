/** Five Host-only model tools for dsh-copilot-media. Exactly these five names are part of the fixed surface. */
import {
  MEDIA_CONTRACT_VERSION,
  MEDIA_OVERVIEW_ABSOLUTE_MAX_ITEMS,
  MediaError,
  type MediaImageCapability,
  type MediaOpenInput,
  type MediaOpenResult,
  type MediaOperationOptions,
  type MediaOverviewResult,
  type MediaRuntimeStatus,
  type MediaToolErrorResult,
  type MediaToolName,
  type MediaTurnAuthorization,
  type MediaUnavailableResult,
} from './contracts.ts';
import type { MediaService } from './service.ts';

export interface MediaToolExecContext {
  readonly agent?: unknown;
  readonly signal?: AbortSignal | undefined;
}

export interface MediaToolHost {
  /** Derive current-turn authorization from host Session state. Never from model arguments. */
  authorize(exec: MediaToolExecContext): Promise<MediaTurnAuthorization>;
  /** Resolve the current session model's image capability through the host routing seam. */
  resolveImageCapability(exec: MediaToolExecContext, signal: AbortSignal): Promise<MediaImageCapability>;
  /** Host-side per-tool budget in milliseconds. */
  toolTimeoutMs(): number;
}

export interface ToolDefinitionLike {
  readonly name: MediaToolName;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly host: 'independent';
  readonly output: {
    readonly schema: Record<string, unknown>;
    render(args: unknown, value: unknown): { readonly type: 'text'; readonly text: string }[];
  };
  execute(args: unknown, exec: MediaToolExecContext): Promise<unknown>;
  isConcurrencySafe(args: unknown): boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertObjectWithKeys(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!isRecord(value)) throw new MediaError('MEDIA_INVALID_INPUT', 'arguments must be an object');
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) throw new MediaError('MEDIA_INVALID_INPUT', `unknown argument: ${key.slice(0, 64)}`);
  }
  return value;
}

function requireMediaId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) throw new MediaError('MEDIA_INVALID_INPUT', 'mediaId must be a non-empty opaque media id');
  return value;
}

function optionalInt(value: unknown, name: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new MediaError('MEDIA_INVALID_INPUT', `${name} must be an integer from ${min} to ${max}`);
  return value;
}

function optionalStringArray(value: unknown, name: string, allowed: readonly string[], maxLength: number): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > maxLength || value.some((item) => typeof item !== 'string' || !allowed.includes(item))) throw new MediaError('MEDIA_INVALID_INPUT', `${name} contains an unsupported value`);
  return value as string[];
}

function errorInfo(error: unknown): MediaToolErrorResult['error'] {
  if (error instanceof MediaError) return error.toInfo();
  return { code: 'MEDIA_INTERNAL_ERROR', category: 'runtime', message: 'media operation failed', retryable: false };
}

function errorResult(tool: MediaToolName, error: unknown): MediaToolErrorResult {
  const info = errorInfo(error);
  return {
    contractVersion: MEDIA_CONTRACT_VERSION, ok: false, tool, status: 'error', error: info,
    coverageUnknown: info.code !== 'MEDIA_INVALID_INPUT' && info.code !== 'MEDIA_NOT_FOUND',
  };
}

/** Create the bounded cooperative signal for one tool call: caller abort + host timeout; always cleaned up. */
function operationOptions(host: MediaToolHost, exec: MediaToolExecContext, budgetMs: number): { options: MediaOperationOptions; dispose(): void } {
  const controller = new AbortController();
  const callerSignal = exec.signal;
  const onAbort = (): void => { controller.abort(); };
  if (callerSignal !== undefined) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => { controller.abort(); }, Math.max(1, Math.min(host.toolTimeoutMs(), Math.max(1, budgetMs))));
  timer.unref?.();
  return {
    options: { signal: controller.signal, budgetMs: Math.max(1, Math.min(host.toolTimeoutMs(), Math.max(1, budgetMs))) },
    dispose(): void {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onAbort);
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Output schema declarations (DSH-enforced JSON Schema subset: type/properties/required/additionalProperties/items/enum/const/oneOf)
// ---------------------------------------------------------------------------------------------------------------

const CONTRACT = { type: 'integer', const: MEDIA_CONTRACT_VERSION } as const;
const ERROR_INFO_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['code', 'category', 'message', 'retryable'],
  properties: {
    code: { type: 'string' }, category: { type: 'string' },
    message: { type: 'string' }, retryable: { type: 'boolean' },
  },
} as const;

function errorBranch(tool: MediaToolName, statuses: readonly string[]): Record<string, unknown> {
  return {
    type: 'object', additionalProperties: true,
    required: ['contractVersion', 'ok', 'tool', 'status', 'error', 'coverageUnknown'],
    properties: {
      contractVersion: CONTRACT, ok: { type: 'boolean', const: false }, tool: { type: 'string', const: tool }, status: { type: 'string', enum: [...statuses] },
      error: ERROR_INFO_SCHEMA, coverageUnknown: { type: 'boolean' }, notice: { type: 'string' },
    },
  };
}

const OPEN_SUCCESS_SCHEMA: Record<string, unknown> = {
  type: 'object', additionalProperties: true,
  required: ['contractVersion', 'ok', 'tool', 'status', 'mediaId', 'contentHash', 'sizeBytes', 'durationMs', 'container', 'streams', 'probe', 'deduplicated', 'source', 'indexing', 'analysis', 'coverage', 'tasks', 'next', 'notice'],
  properties: {
    contractVersion: CONTRACT, ok: { type: 'boolean', const: true }, tool: { type: 'string', const: 'media_open' }, status: { type: 'string', enum: ['opened', 'existing'] },
    mediaId: { type: 'string' }, contentHash: { type: 'string' }, sizeBytes: { type: 'integer' }, durationMs: { type: 'integer' },
    container: { type: 'object' }, streams: { type: 'array' }, probe: { type: 'object' }, deduplicated: { type: 'boolean' },
    source: { type: 'object' }, indexing: { type: 'object' }, analysis: { type: 'object' }, coverage: { type: 'object' },
    tasks: { type: 'array' }, next: { type: 'array', items: { type: 'string' } }, notice: { type: 'string' },
  },
};

const OVERVIEW_SUCCESS_SCHEMA: Record<string, unknown> = {
  type: 'object', additionalProperties: true,
  required: ['contractVersion', 'ok', 'tool', 'status', 'mediaId', 'contentHash', 'durationMs', 'container', 'range', 'level', 'streams', 'structural', 'coverage', 'unanalyzedStreams', 'semantic', 'truncated', 'continuation', 'limits', 'notice'],
  properties: {
    contractVersion: CONTRACT, ok: { type: 'boolean', const: true }, tool: { type: 'string', const: 'media_overview' }, status: { type: 'string', const: 'ok' },
    mediaId: { type: 'string' }, contentHash: { type: 'string' }, durationMs: { type: 'integer' }, container: { type: 'object' },
    range: { type: 'object' }, level: { type: 'string' }, streams: { type: 'array' }, structural: { type: 'object' },
    coverage: { type: 'object' }, unanalyzedStreams: { type: 'array' }, semantic: { type: 'object' }, truncated: { type: 'boolean' },
    continuation: { oneOf: [{ type: 'string' }, { type: 'null' }] }, limits: { type: 'object' }, notice: { type: 'string' },
  },
};

const UNIMPLEMENTED_STATUSES = ['error', 'unimplemented'] as const;

// ---------------------------------------------------------------------------------------------------------------
// Rendering (pure, total, bounded text; time + evidence id on every structural item)
// ---------------------------------------------------------------------------------------------------------------

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}
function numberText(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '?';
}
function rangeText(value: unknown): string {
  if (!isRecord(value)) return '?';
  return `[${numberText(value.startMs)},${numberText(value.endMs)})ms`;
}
function mediaTime(ms: number): string {
  const safe = Number.isFinite(ms) && ms >= 0 ? Math.trunc(ms) : 0;
  const seconds = Math.floor(safe / 1000);
  const minutes = Math.floor(seconds / 60);
  const remSeconds = seconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(remSeconds).padStart(2, '0')}.${String(safe % 1000).padStart(3, '0')}`;
}

function renderFailure(value: Record<string, unknown>): string[] {
  const error = isRecord(value.error) ? value.error : {};
  const tool = text(value.tool, 'media');
  const lines = [`${tool} ${text(value.status, 'error')}: ${text(error.code, 'MEDIA_INTERNAL_ERROR')} (${text(error.category, 'runtime')}) — ${text(error.message, 'media operation failed')}`];
  if (value.coverageUnknown === true) lines.push('Coverage is unknown for this call: nothing was delivered as analyzed or sampled interval coverage.');
  if (typeof value.notice === 'string' && value.notice.length > 0) lines.push(value.notice);
  return lines;
}

function renderStreamLine(stream: Record<string, unknown>): string {
  const timeBase = isRecord(stream.timeBase) ? text(stream.timeBase.raw, '?') : '?';
  const kind = text(stream.kind, 'unknown');
  const parts = [`stream ${text(stream.streamId, '?')} (#${numberText(stream.streamIndex)} ${kind} ${text(stream.codec, '?')})`, `timebase ${timeBase}`, `origin ${numberText(stream.originMs)}ms`, `startPts ${stream.startPts === null ? 'null' : numberText(stream.startPts)}`];
  if (stream.avgFrameRate !== null && stream.avgFrameRate !== undefined) parts.push(`avgFps ${text(stream.avgFrameRate)}`);
  if (stream.rFrameRate !== null && stream.rFrameRate !== undefined) parts.push(`rFps ${text(stream.rFrameRate)}`);
  if (stream.vfr !== null && stream.vfr !== undefined) parts.push(stream.vfr === true ? `VFR (${text(stream.vfrReason, 'detected')})` : 'CFR');
  if (kind === 'video') parts.push(`${numberText(stream.width)}x${numberText(stream.height)}`);
  if (kind === 'audio') parts.push(`${numberText(stream.sampleRate)}Hz ${numberText(stream.channels)}ch`);
  return '- ' + parts.join(' · ');
}

function renderCoverageStream(stream: Record<string, unknown>): string {
  const ranges = (key: string): string => {
    const list = Array.isArray(stream[key]) ? stream[key] as unknown[] : [];
    return list.length === 0 ? 'none' : list.map((segment) => isRecord(segment) ? `${rangeText(segment)}` : '?').join(' ');
  };
  const gaps = Array.isArray(stream.gaps) ? stream.gaps as unknown[] : [];
  return `- ${text(stream.streamId, '?')} (#${numberText(stream.streamIndex)} ${text(stream.streamKind, '?')} ${text(stream.codec, '?')}): ${text(stream.status, 'unknown')} · analyzed ${ranges('analyzed')} · sampled ${ranges('sampled')} · gaps ${gaps.length === 0 ? 'none' : gaps.map((gap) => rangeText(gap)).join(' ')}`;
}

function renderOpen(value: Record<string, unknown>): string[] {
  const lines: string[] = [];
  lines.push(`media_open ${text(value.status, 'opened')} · media_id ${text(value.mediaId, '?')} · ${mediaTime(typeof value.durationMs === 'number' ? value.durationMs : 0)} (${numberText(value.durationMs)}ms) · ${text((isRecord(value.container) ? value.container.format : undefined), '?')} · ${value.deduplicated === true ? 'reused existing asset' : 'new asset'}`);
  lines.push(`content_hash sha256:${text(value.contentHash, '?')} · ${numberText(value.sizeBytes)} bytes · probe ${text((isRecord(value.probe) ? value.probe.status : undefined), '?')}`);
  const streams = Array.isArray(value.streams) ? value.streams as unknown[] : [];
  lines.push(`Streams (${streams.length}):`);
  for (const entry of streams.slice(0, 24)) if (isRecord(entry)) lines.push(renderStreamLine(entry));
  if (streams.length > 24) lines.push(`... ${streams.length - 24} more streams (not shown).`);
  const analysis = isRecord(value.analysis) ? value.analysis : {};
  const runs = Array.isArray(analysis.runs) ? analysis.runs as unknown[] : [];
  lines.push(`Light structural analysis (${text(analysis.status, 'unknown')}):`);
  if (runs.length === 0) lines.push('- none ran (streams remain unanalyzed until a light analyzer is available)');
  for (const run of runs) if (isRecord(run)) lines.push(`- ${text(run.analyzerId, '?')}@${text(run.analyzerVersion, '?')}: ${text(run.status, '?')} · ${numberText(run.evidenceCount)} evidence item(s)${typeof run.errorCode === 'string' ? ` · error ${run.errorCode}` : ''}`);
  const coverage = isRecord(value.coverage) ? value.coverage : {};
  const coverageStreams = Array.isArray(coverage.streams) ? coverage.streams as unknown[] : [];
  lines.push('Coverage catalog (only listed intervals were analyzed or sampled):');
  for (const entry of coverageStreams.slice(0, 24)) if (isRecord(entry)) lines.push(renderCoverageStream(entry));
  if (coverageStreams.length > 24) lines.push(`... ${coverageStreams.length - 24} more coverage entries (not shown).`);
  const unanalyzed = coverageStreams.filter((entry) => isRecord(entry) && entry.unanalyzed === true).length;
  if (unanalyzed > 0) lines.push(`${unanalyzed} stream(s) are unanalyzed or only partially covered; ranges outside the listed coverage are unknown.`);
  lines.push(`Next: call media_overview with this media_id for streams, structural items (with evidence ids) and gaps.`);
  lines.push(text(value.notice, ''));
  return lines.filter((line) => line.length > 0);
}

function renderOverview(value: Record<string, unknown>): string[] {
  const lines: string[] = [];
  const range = isRecord(value.range) ? value.range : {};
  lines.push(`media_overview · media_id ${text(value.mediaId, '?')} · ${mediaTime(typeof value.durationMs === 'number' ? value.durationMs : 0)} (${numberText(value.durationMs)}ms) · range ${rangeText(range)} · level ${text(value.level, 'standard')}`);
  const streams = Array.isArray(value.streams) ? value.streams as unknown[] : [];
  lines.push(`Streams (${streams.length}):`);
  for (const entry of streams.slice(0, 24)) if (isRecord(entry)) lines.push(renderStreamLine(entry));
  if (streams.length > 24) lines.push(`... ${streams.length - 24} more streams (not shown).`);
  const structural = isRecord(value.structural) ? value.structural : {};
  const items = Array.isArray(structural.items) ? structural.items as unknown[] : [];
  lines.push(`Structural observations (${text(structural.status, 'unknown')}) — showing ${items.length} of ${numberText(structural.total)} in range:`);
  if (items.length === 0) lines.push('- none in this range (this is not evidence that nothing occurred).');
  for (const raw of items) {
    if (!isRecord(raw)) continue;
    let when = 'time unknown';
    if (raw.timing === 'interval' && isRecord(raw.interval)) when = `interval ${rangeText(raw.interval)} (${mediaTime(Number(raw.interval.startMs))}–${mediaTime(Number(raw.interval.endMs))})`;
    else if (raw.timing === 'point' && isRecord(raw.at)) when = `point ${numberText(raw.at.ms)}ms (${mediaTime(Number(raw.at.ms))})${raw.at.pts === null || raw.at.pts === undefined ? '' : ` pts ${numberText(raw.at.pts)}`}${raw.at.frameIndex === null || raw.at.frameIndex === undefined ? '' : ` frame ${numberText(raw.at.frameIndex)}`}`;
    lines.push(`- [${text(raw.evidenceId, '?')}] ${when} · ${text(raw.kind, '?')} · ${text(raw.summary, '')} · stream ${text(raw.streamId, '?')} · ${text(raw.modality, '?')} · ${text(raw.basis, 'observed')} · analyzer ${text(raw.analyzerId, '?')}@${text(raw.analyzerVersion, '?')} · confidence ${numberText(raw.confidence)}`);
  }
  if (structural.truncated === true) lines.push(`Truncated: ${numberText(structural.total)} matching items exist; only ${items.length} returned. ${text(value.continuation, 'Narrow the range to see more.')}`);
  const coverage = isRecord(value.coverage) ? value.coverage : {};
  const coverageStreams = Array.isArray(coverage.streams) ? coverage.streams as unknown[] : [];
  lines.push('Coverage catalog (per stream; uncovered ranges are unknown, not empty):');
  for (const entry of coverageStreams.slice(0, 24)) if (isRecord(entry)) lines.push(renderCoverageStream(entry));
  if (coverageStreams.length > 24) lines.push(`... ${coverageStreams.length - 24} more coverage entries (not shown).`);
  const unanalyzed = Array.isArray(value.unanalyzedStreams) ? value.unanalyzedStreams as unknown[] : [];
  if (unanalyzed.length === 0) lines.push('Unanalyzed streams: none (all streams have some coverage; gaps still remain unknown).');
  else {
    lines.push(`Unanalyzed streams (${unanalyzed.length}): ${unanalyzed.map((entry) => isRecord(entry) ? `${text(entry.streamId, '?')} (#${numberText(entry.streamIndex)} ${text(entry.kind, '?')} ${text(entry.codec, '?')})` : '?').join(', ')}`);
  }
  const semantic = isRecord(value.semantic) ? value.semantic : {};
  lines.push(`Semantic labels: ${text(semantic.status, 'not_available')} — ${text(semantic.note, 'no speech, speaker, sound or music labels are available in this build')}`);
  if (value.truncated !== true && typeof value.continuation === 'string' && value.continuation.length > 0) lines.push(`Continuation: ${value.continuation}`);
  lines.push(text(value.notice, ''));
  return lines.filter((line) => line.length > 0);
}

function renderUnknown(value: unknown): string[] {
  if (isRecord(value) && value.ok === false) return renderFailure(value);
  return ['media tool returned an unexpected result shape.'];
}

// ---------------------------------------------------------------------------------------------------------------
// Tool factory
// ---------------------------------------------------------------------------------------------------------------

export function createMediaTools(service: MediaService, host: MediaToolHost): readonly ToolDefinitionLike[] {
  async function prepareOperation(exec: MediaToolExecContext, budgetMs: number): Promise<{ options: MediaOperationOptions; dispose(): void }> {
    const prepared = operationOptions(host, exec, budgetMs);
    try {
      const capability = await host.resolveImageCapability(exec, prepared.options.signal as AbortSignal);
      return { options: { ...prepared.options, imageCapability: capability }, dispose: prepared.dispose };
    } catch {
      return { options: { ...prepared.options, imageCapability: 'unknown' }, dispose: prepared.dispose };
    }
  }

  const openTool: ToolDefinitionLike = {
    name: 'media_open',
    description: 'Register and lightly probe an audio/video source that the current user explicitly gave in this turn (local path or DSH file attachment). Returns an opaque media_id, duration, streams and structural coverage; never the path. No speech recognition or model is run.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        path: { type: 'string', minLength: 1, maxLength: 4096, description: 'Exact local media path from the current user message. Use only one of path or attachmentId; never invent a path.' },
        attachmentId: { type: 'string', minLength: 1, maxLength: 256, description: 'Opaque id of a generic DSH file attachment from the current user message. Use only one of attachmentId or path.' },
      },
      required: [],
    },
    host: 'independent',
    isConcurrencySafe: () => false,
    output: { schema: { oneOf: [OPEN_SUCCESS_SCHEMA, errorBranch('media_open', ['error'])] } as unknown as Record<string, unknown>, render(_args, raw) { try { if (isRecord(raw) && raw.ok === true) return [{ type: 'text', text: renderOpen(raw).join('\n') }]; return renderUnknown(raw).map((line) => ({ type: 'text' as const, text: line })); } catch { return [{ type: 'text', text: 'media_open result could not be rendered.' }]; } } },
    async execute(args, exec) {
      try {
        const raw = assertObjectWithKeys(args, ['path', 'attachmentId']);
        const hasPath = typeof raw.path === 'string' && raw.path.length > 0;
        const hasAttachment = typeof raw.attachmentId === 'string' && raw.attachmentId.length > 0;
        if (raw.path !== undefined && (typeof raw.path !== 'string' || raw.path.length > 4096)) throw new MediaError('MEDIA_INVALID_INPUT', 'path must be a string of at most 4096 characters');
        if (raw.attachmentId !== undefined && (typeof raw.attachmentId !== 'string' || raw.attachmentId.length > 256)) throw new MediaError('MEDIA_INVALID_INPUT', 'attachmentId must be a string of at most 256 characters');
        if (hasPath === hasAttachment) throw new MediaError('MEDIA_INVALID_INPUT', 'provide exactly one of path or attachmentId');
        const input: MediaOpenInput = hasPath ? { path: raw.path as string } : { attachmentId: raw.attachmentId as string };
        let authorization: MediaTurnAuthorization;
        try { authorization = await host.authorize(exec); } catch { throw new MediaError('MEDIA_SOURCE_UNAUTHORIZED', 'no current-turn user-provided media source is available'); }
        const prepared = await prepareOperation(exec, service.config.toolTimeoutMs);
        try { return await service.openMedia(input, authorization, prepared.options); }
        finally { prepared.dispose(); }
      } catch (error) {
        return errorResult('media_open', error);
      }
    },
  };

  const overviewTool: ToolDefinitionLike = {
    name: 'media_overview',
    description: 'Summarize an opened media asset: streams, duration, light structural observations (audio activity, shot cuts) and a per-stream coverage/gap catalog. Item count is bounded; every item carries time and evidence id. Uncovered ranges are unknown, not empty. Read-only.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        mediaId: { type: 'string', minLength: 1, maxLength: 128, description: 'Opaque media_id returned by media_open.' },
        startMs: { type: 'integer', minimum: 0, description: 'Optional range start in canonical milliseconds (inclusive).' },
        endMs: { type: 'integer', minimum: 1, description: 'Optional range end in canonical milliseconds (exclusive); must be within the media duration.' },
        level: { type: 'string', enum: ['brief', 'standard', 'detailed'], description: 'Optional detail level.' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum structural items to return (bounded by the fixed limit).' },
      },
      required: ['mediaId'],
    },
    host: 'independent',
    isConcurrencySafe: () => true,
    output: { schema: { oneOf: [OVERVIEW_SUCCESS_SCHEMA, errorBranch('media_overview', ['error'])] } as unknown as Record<string, unknown>, render(_args, raw) { try { if (isRecord(raw) && raw.ok === true) return [{ type: 'text', text: renderOverview(raw).join('\n') }]; return renderUnknown(raw).map((line) => ({ type: 'text' as const, text: line })); } catch { return [{ type: 'text', text: 'media_overview result could not be rendered.' }]; } } },
    async execute(args, exec) {
      try {
        const raw = assertObjectWithKeys(args, ['mediaId', 'startMs', 'endMs', 'level', 'limit']);
        const mediaId = requireMediaId(raw.mediaId);
        const startMs = optionalInt(raw.startMs, 'startMs', 0, Number.MAX_SAFE_INTEGER);
        const endMs = optionalInt(raw.endMs, 'endMs', 1, Number.MAX_SAFE_INTEGER);
        if (startMs !== undefined && endMs !== undefined && startMs >= endMs) throw new MediaError('MEDIA_INVALID_INPUT', 'startMs must be less than endMs (half-open interval)');
        let level: 'brief' | 'standard' | 'detailed' | undefined;
        if (raw.level !== undefined) {
          if (raw.level !== 'brief' && raw.level !== 'standard' && raw.level !== 'detailed') throw new MediaError('MEDIA_INVALID_INPUT', 'level must be brief, standard or detailed');
          level = raw.level;
        }
        const limit = optionalInt(raw.limit, 'limit', 1, Math.min(service.config.overviewMaxItems, MEDIA_OVERVIEW_ABSOLUTE_MAX_ITEMS));
        const prepared = await prepareOperation(exec, service.config.toolTimeoutMs);
        try {
          const input = {
            mediaId,
            ...(startMs === undefined ? {} : { startMs }),
            ...(endMs === undefined ? {} : { endMs }),
            ...(level === undefined ? {} : { level }),
            ...(limit === undefined ? {} : { limit }),
          };
          return await service.getMediaOverview(input, prepared.options);
        } finally { prepared.dispose(); }
      } catch (error) {
        return errorResult('media_overview', error);
      }
    },
  };

  const searchTool: ToolDefinitionLike = {
    name: 'media_search',
    description: 'Search indexed transcripts, speakers, sound labels and embeddings for an opened media asset. NOT IMPLEMENTED in this build: returns a structured MEDIA_NOT_IMPLEMENTED result without searching, analyzing or adding coverage.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        mediaId: { type: 'string', minLength: 1, maxLength: 128, description: 'Opaque media_id returned by media_open.' },
        query: { type: 'string', minLength: 1, maxLength: 500, description: 'Search query text.' },
        startMs: { type: 'integer', minimum: 0, description: 'Optional range start in canonical milliseconds (inclusive).' },
        endMs: { type: 'integer', minimum: 1, description: 'Optional range end in canonical milliseconds (exclusive).' },
        modalities: { type: 'array', items: { type: 'string', enum: ['transcript', 'speaker', 'audio_event', 'music', 'embedding'] }, description: 'Optional modality filters.' },
        speakerId: { type: 'string', maxLength: 128, description: 'Optional anonymous speaker id filter.' },
        label: { type: 'string', maxLength: 128, description: 'Optional sound/music label filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum hits to return.' },
      },
      required: ['mediaId', 'query'],
    },
    host: 'independent',
    isConcurrencySafe: () => true,
    output: { schema: errorBranch('media_search', UNIMPLEMENTED_STATUSES) as unknown as Record<string, unknown>, render(_args, raw) { try { return renderUnknown(raw).map((line) => ({ type: 'text' as const, text: line })); } catch { return [{ type: 'text', text: 'media_search result could not be rendered.' }]; } } },
    async execute(args, exec) {
      try {
        const raw = assertObjectWithKeys(args, ['mediaId', 'query', 'startMs', 'endMs', 'modalities', 'speakerId', 'label', 'limit']);
        const mediaId = requireMediaId(raw.mediaId);
        if (typeof raw.query !== 'string' || raw.query.length === 0 || raw.query.length > 500) throw new MediaError('MEDIA_INVALID_INPUT', 'query must be a non-empty string of at most 500 characters');
        const startMs = optionalInt(raw.startMs, 'startMs', 0, Number.MAX_SAFE_INTEGER);
        const endMs = optionalInt(raw.endMs, 'endMs', 1, Number.MAX_SAFE_INTEGER);
        if (startMs !== undefined && endMs !== undefined && startMs >= endMs) throw new MediaError('MEDIA_INVALID_INPUT', 'startMs must be less than endMs (half-open interval)');
        const modalities = optionalStringArray(raw.modalities, 'modalities', ['transcript', 'speaker', 'audio_event', 'music', 'embedding'], 8);
        const limit = optionalInt(raw.limit, 'limit', 1, 20);
        if (raw.speakerId !== undefined && (typeof raw.speakerId !== 'string' || raw.speakerId.length > 128)) throw new MediaError('MEDIA_INVALID_INPUT', 'speakerId must be a string of at most 128 characters');
        if (raw.label !== undefined && (typeof raw.label !== 'string' || raw.label.length > 128)) throw new MediaError('MEDIA_INVALID_INPUT', 'label must be a string of at most 128 characters');
        const prepared = await prepareOperation(exec, service.config.toolTimeoutMs);
        try {
          return await service.searchMedia({ mediaId, query: raw.query, ...(startMs === undefined ? {} : { startMs }), ...(endMs === undefined ? {} : { endMs }), ...(modalities === undefined ? {} : { modalities }), ...(raw.speakerId === undefined ? {} : { speakerId: raw.speakerId as string }), ...(raw.label === undefined ? {} : { label: raw.label as string }), ...(limit === undefined ? {} : { limit }) }, prepared.options);
        } finally { prepared.dispose(); }
      } catch (error) {
        return errorResult('media_search', error);
      }
    },
  };

  const readTool: ToolDefinitionLike = {
    name: 'media_read',
    description: 'Read time-sorted media evidence for a requested range of an opened media asset. NOT IMPLEMENTED in this build: returns a structured MEDIA_NOT_IMPLEMENTED result without reading, analyzing or adding coverage.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        mediaId: { type: 'string', minLength: 1, maxLength: 128, description: 'Opaque media_id returned by media_open.' },
        startMs: { type: 'integer', minimum: 0, description: 'Range start in canonical milliseconds (inclusive).' },
        endMs: { type: 'integer', minimum: 1, description: 'Range end in canonical milliseconds (exclusive).' },
        modalities: { type: 'array', items: { type: 'string', enum: ['speech', 'audio_event', 'music', 'visual', 'ocr', 'av', 'transcript'] }, description: 'Optional modality filters.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum evidence rows.' },
        maxChars: { type: 'integer', minimum: 100, maximum: 20000, description: 'Maximum text characters.' },
        cursor: { type: 'string', maxLength: 256, description: 'Opaque continuation cursor from a prior result.' },
      },
      required: ['mediaId'],
    },
    host: 'independent',
    isConcurrencySafe: () => true,
    output: { schema: errorBranch('media_read', UNIMPLEMENTED_STATUSES) as unknown as Record<string, unknown>, render(_args, raw) { try { return renderUnknown(raw).map((line) => ({ type: 'text' as const, text: line })); } catch { return [{ type: 'text', text: 'media_read result could not be rendered.' }]; } } },
    async execute(args, exec) {
      try {
        const raw = assertObjectWithKeys(args, ['mediaId', 'startMs', 'endMs', 'modalities', 'limit', 'maxChars', 'cursor']);
        const mediaId = requireMediaId(raw.mediaId);
        const startMs = optionalInt(raw.startMs, 'startMs', 0, Number.MAX_SAFE_INTEGER);
        const endMs = optionalInt(raw.endMs, 'endMs', 1, Number.MAX_SAFE_INTEGER);
        if (startMs !== undefined && endMs !== undefined && startMs >= endMs) throw new MediaError('MEDIA_INVALID_INPUT', 'startMs must be less than endMs (half-open interval)');
        const modalities = optionalStringArray(raw.modalities, 'modalities', ['speech', 'audio_event', 'music', 'visual', 'ocr', 'av', 'transcript'], 8);
        const limit = optionalInt(raw.limit, 'limit', 1, 50);
        const maxChars = optionalInt(raw.maxChars, 'maxChars', 100, 20000);
        if (raw.cursor !== undefined && (typeof raw.cursor !== 'string' || raw.cursor.length === 0 || raw.cursor.length > 256)) throw new MediaError('MEDIA_INVALID_INPUT', 'cursor must be a non-empty string of at most 256 characters');
        const prepared = await prepareOperation(exec, service.config.toolTimeoutMs);
        try {
          return await service.readMedia({ mediaId, ...(startMs === undefined ? {} : { startMs }), ...(endMs === undefined ? {} : { endMs }), ...(modalities === undefined ? {} : { modalities }), ...(limit === undefined ? {} : { limit }), ...(maxChars === undefined ? {} : { maxChars }), ...(raw.cursor === undefined ? {} : { cursor: raw.cursor as string }) }, prepared.options);
        } finally { prepared.dispose(); }
      } catch (error) {
        return errorResult('media_read', error);
      }
    },
  };

  const inspectTool: ToolDefinitionLike = {
    name: 'media_inspect',
    description: 'Request frames or local re-transcription for a bounded range of an opened media asset. NOT IMPLEMENTED in this build: returns a structured MEDIA_NOT_IMPLEMENTED result without decoding, delivering images or adding coverage.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        mediaId: { type: 'string', minLength: 1, maxLength: 128, description: 'Opaque media_id returned by media_open.' },
        startMs: { type: 'integer', minimum: 0, description: 'Range start in canonical milliseconds (inclusive).' },
        endMs: { type: 'integer', minimum: 1, description: 'Range end in canonical milliseconds (exclusive).' },
        modalities: { type: 'array', items: { type: 'string', enum: ['frames', 'audio'] }, description: 'What to inspect.' },
        fps: { type: 'number', exclusiveMinimum: 0, maximum: 30, description: 'Optional frame sampling rate.' },
        resolution: { type: 'string', description: 'Optional target resolution such as 640x360.' },
        size: { type: 'string', description: 'Optional size preset such as 360p.' },
        crop: { type: 'object', additionalProperties: false, properties: { x: { type: 'integer', minimum: 0 }, y: { type: 'integer', minimum: 0 }, width: { type: 'integer', minimum: 1 }, height: { type: 'integer', minimum: 1 } }, required: ['x', 'y', 'width', 'height'], description: 'Optional source-pixel crop rectangle.' },
      },
      required: ['mediaId'],
    },
    host: 'independent',
    isConcurrencySafe: () => true,
    output: { schema: errorBranch('media_inspect', UNIMPLEMENTED_STATUSES) as unknown as Record<string, unknown>, render(_args, raw) { try { return renderUnknown(raw).map((line) => ({ type: 'text' as const, text: line })); } catch { return [{ type: 'text', text: 'media_inspect result could not be rendered.' }]; } } },
    async execute(args, exec) {
      try {
        const raw = assertObjectWithKeys(args, ['mediaId', 'startMs', 'endMs', 'modalities', 'fps', 'resolution', 'size', 'crop']);
        const mediaId = requireMediaId(raw.mediaId);
        const startMs = optionalInt(raw.startMs, 'startMs', 0, Number.MAX_SAFE_INTEGER);
        const endMs = optionalInt(raw.endMs, 'endMs', 1, Number.MAX_SAFE_INTEGER);
        if (startMs !== undefined && endMs !== undefined && startMs >= endMs) throw new MediaError('MEDIA_INVALID_INPUT', 'startMs must be less than endMs (half-open interval)');
        const modalities = optionalStringArray(raw.modalities, 'modalities', ['frames', 'audio'], 2);
        if (raw.fps !== undefined && (typeof raw.fps !== 'number' || !Number.isFinite(raw.fps) || raw.fps <= 0 || raw.fps > 30)) throw new MediaError('MEDIA_INVALID_INPUT', 'fps must be a number greater than 0 and at most 30');
        for (const key of ['resolution', 'size'] as const) {
          if (raw[key] !== undefined && (typeof raw[key] !== 'string' || raw[key].length > 32)) throw new MediaError('MEDIA_INVALID_INPUT', `${key} must be a short string`);
        }
        let crop: { x: number; y: number; width: number; height: number } | undefined;
        if (raw.crop !== undefined) {
          const c = assertObjectWithKeys(raw.crop, ['x', 'y', 'width', 'height']);
          for (const key of ['x', 'y', 'width', 'height'] as const) if (typeof c[key] !== 'number' || !Number.isSafeInteger(c[key])) throw new MediaError('MEDIA_INVALID_INPUT', 'crop must contain integer x, y, width and height');
          if ((c.x as number) < 0 || (c.y as number) < 0 || (c.width as number) < 1 || (c.height as number) < 1) throw new MediaError('MEDIA_INVALID_INPUT', 'crop must contain non-negative x/y and positive width/height');
          crop = { x: c.x as number, y: c.y as number, width: c.width as number, height: c.height as number };
        }
        const prepared = await prepareOperation(exec, service.config.toolTimeoutMs);
        try {
          return await service.inspectMedia({ mediaId, ...(startMs === undefined ? {} : { startMs }), ...(endMs === undefined ? {} : { endMs }), ...(modalities === undefined ? {} : { modalities: modalities as ('frames' | 'audio')[] }), ...(raw.fps === undefined ? {} : { fps: raw.fps as number }), ...(raw.resolution === undefined ? {} : { resolution: raw.resolution as string }), ...(raw.size === undefined ? {} : { size: raw.size as string }), ...(crop === undefined ? {} : { crop }) }, prepared.options);
        } finally { prepared.dispose(); }
      } catch (error) {
        return errorResult('media_inspect', error);
      }
    },
  };

  return [openTool, overviewTool, searchTool, readTool, inspectTool];
}
