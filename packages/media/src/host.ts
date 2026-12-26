/** Host adapter helpers: current-turn user authorization, attachment resolution and model image-capability seam. */
import { randomUUID } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Actor, CallPurpose } from 'dsh-copilot-contracts';
import type { MediaCallCtx, MediaCallLineage, MediaInputGrant } from 'dsh-copilot-contracts/media';
import type { MediaAttachmentGrant, MediaImageCapability, MediaTurnAuthorization } from './contracts.ts';
import type { MediaToolExecContext } from './tools.ts';

interface SessionEventLike {
  readonly seq?: number;
  readonly type?: string;
  readonly data?: Record<string, unknown>;
  readonly surfaceOp?: unknown;
}

interface SessionLike {
  readonly id?: string;
  readonly header?: {
    readonly cwd?: string;
    readonly origin?: string;
    readonly parentSession?: string;
    readonly instanceId?: string;
    readonly delegationDepth?: number;
  };
  readEvents?(fromSeq?: number, toSeqExclusive?: number): Promise<readonly SessionEventLike[]> | readonly SessionEventLike[];
  requestHeader?(): unknown;
  requestContext?(): unknown;
}

interface AgentLike {
  readonly id?: string;
  readonly session?: SessionLike;
}

interface HostLlmLike {
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<{ readonly inputModalities?: readonly string[] } | undefined>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeGet(ctx: Context, name: string): unknown {
  try { return (ctx as { get?(name: string): unknown }).get?.(name); } catch { return undefined; }
}

function agentFromExec(exec: MediaToolExecContext): AgentLike | undefined {
  return isRecord(exec.agent) ? exec.agent as AgentLike : undefined;
}

/**
 * Host-resolved live session instance identity. One live Session object keeps the same opaque id
 * across ordinary turn rotation; a resumed or forked live session is a new object and gets a new
 * id even if the host reuses the session id. A host-supplied header.instanceId wins when present.
 */
const LIVE_SESSION_INSTANCES = new WeakMap<object, string>();

function sessionLineage(session: SessionLike | undefined): MediaCallLineage | undefined {
  if (session === undefined || typeof session.id !== 'string' || session.id.length === 0) return undefined;
  const header = isRecord(session.header) ? session.header : {};
  const origin: MediaCallLineage['origin'] =
    header.origin === 'fork' ? 'fork'
      : header.origin === 'resume' ? 'resume'
        : header.origin === 'subagent' || (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) ? 'subagent'
          : 'fresh';
  let instanceId: string;
  if (typeof header.instanceId === 'string' && header.instanceId.length > 0) {
    instanceId = header.instanceId;
  } else {
    let existing = LIVE_SESSION_INSTANCES.get(session as object);
    if (existing === undefined) { existing = randomUUID(); LIVE_SESSION_INSTANCES.set(session as object, existing); }
    instanceId = existing;
  }
  return {
    sessionId: session.id,
    instanceId,
    origin,
    ...(typeof header.parentSession === 'string' && header.parentSession.length > 0 ? { parentSessionId: header.parentSession } : {}),
  };
}

/** Pure translation of the live host session's lineage identity (exported for host tests). */
export function resolveMediaCallLineage(session: SessionLike | undefined): MediaCallLineage | undefined {
  return sessionLineage(session);
}

function sessionCwd(ctx: Context, session: SessionLike): string | undefined {
  try {
    const workingDirectory = safeGet(ctx, 'workingDirectory') as { get?(session: unknown): unknown } | undefined;
    const value = workingDirectory?.get?.(session);
    if (typeof value === 'string' && value.length > 0) return value;
  } catch { /* optional host service unavailable */ }
  return typeof session.header?.cwd === 'string' && session.header.cwd.length > 0 ? session.header.cwd : undefined;
}

const QUOTED_PATH = /[`"'“”‘’]([^`"'“”‘’\r\n]{1,4096})[`"'“”‘’]/gu;
const WINDOWS_ABSOLUTE = /(?:[A-Za-z]:[\\/][^\s`"'<>|?*“”‘’]+)/gu;
const POSIX_ABSOLUTE = /(?:^|\s)(\/[^\s`"'<>|“”‘’]+)/gu;
const MEDIA_FILE_SUFFIX = /\.(?:mp3|wav|m4a|mp4|m4v|mov|mkv|webm|flac|ogg|oga|opus|aac|avi|wmv|wma|mpeg|mpg|ts|mts|m2ts|3gp|aiff|aif|amr|ogv)$/iu;
const BARE_MEDIA_FILE = /[A-Za-z0-9_][A-Za-z0-9_.-]*\.(?:mp3|wav|m4a|mp4|m4v|mov|mkv|webm|flac|ogg|oga|opus|aac|avi|wmv|wma|mpeg|mpg|ts|mts|m2ts|3gp|aiff|aif|amr|ogv)(?![A-Za-z0-9_])/giu;

/** Extract only explicit path-like spans from direct user text. Never scans assistant/tool content. */
export function extractPathCandidates(text: string): string[] {
  const found: string[] = [];
  const push = (raw: string): void => {
    let value = raw.trim();
    value = value.replace(/[.,;:，。；：!?！？）)\]】」』]+$/u, '').replace(/^[（(\[【「『]+/u, '').trim();
    if (value.length === 0 || value.length > 4096) return;
    if (/[\u0000-\u001f\u007f]/u.test(value)) return;
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(value)) return;
    if (/^[\\/]{2}/u.test(value)) return;
    const pathLike = /[\\/]/u.test(value) || /^[A-Za-z]:/u.test(value) || MEDIA_FILE_SUFFIX.test(value);
    if (!pathLike) return;
    if (/^[\w.-]+$/u.test(value) && !MEDIA_FILE_SUFFIX.test(value)) return;
    found.push(value);
  };
  const quotedRanges: [number, number][] = [];
  for (const match of text.matchAll(QUOTED_PATH)) {
    const start = match.index ?? 0;
    quotedRanges.push([start, start + match[0].length]);
    if (match[1] !== undefined) push(match[1]);
  }
  const insideQuoted = (index: number): boolean => quotedRanges.some(([start, end]) => index >= start && index < end);
  const rawRanges: [number, number][] = [];
  for (const match of text.matchAll(WINDOWS_ABSOLUTE)) {
    const start = match.index ?? 0;
    if (match[0] !== undefined && !insideQuoted(start)) { push(match[0]); rawRanges.push([start, start + match[0].length]); }
  }
  for (const match of text.matchAll(POSIX_ABSOLUTE)) {
    const start = match.index ?? 0;
    if (match[1] !== undefined && !insideQuoted(start)) { push(match[1]); rawRanges.push([start, start + match[1].length]); }
  }
  const insideRaw = (index: number): boolean => rawRanges.some(([start, end]) => index >= start && index < end);
  // A bare media filename is explicit enough only outside quoted/path spans and not as a path segment suffix.
  for (const match of text.matchAll(BARE_MEDIA_FILE)) {
    const start = match.index ?? 0;
    if (insideQuoted(start) || insideRaw(start)) continue;
    const previous = start > 0 ? text[start - 1] : undefined;
    if (previous !== undefined && /[\\/:]/u.test(previous)) continue;
    push(match[0]);
  }
  return [...new Set(found)];
}

function currentTurnEvents(events: readonly SessionEventLike[]): readonly SessionEventLike[] {
  let start = -1;
  let turn: number | undefined;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === 'turn/start') {
      start = index;
      if (isRecord(event.data) && typeof event.data.turn === 'number') turn = event.data.turn;
      break;
    }
  }
  if (start < 0) return [];
  return events.slice(start);
}

/** Derive the authorization object exclusively from live Session state for the current turn. */
export async function authorizationFromExec(ctx: Context, exec: MediaToolExecContext): Promise<MediaTurnAuthorization> {
  const session = agentFromExec(exec)?.session;
  if (session === undefined || typeof session.id !== 'string' || session.id.length === 0 || typeof session.readEvents !== 'function') {
    return { turnId: 'unavailable', localPaths: [], attachments: [], cwd: null };
  }
  let events: readonly SessionEventLike[];
  try {
    const snapshot = await session.readEvents();
    events = Array.isArray(snapshot) ? snapshot : [];
  } catch {
    events = [];
  }
  const current = currentTurnEvents(events);
  const turnStart = [...current].reverse().find((event) => event?.type === 'turn/start');
  const turnNumber = turnStart !== undefined && isRecord(turnStart.data) && typeof turnStart.data.turn === 'number' ? turnStart.data.turn : undefined;
  const turnId = turnNumber === undefined ? `${session.id}:turn:last` : `${session.id}:turn:${turnNumber}`;
  const cwd = sessionCwd(ctx, session) ?? null;
  const localPaths = new Set<string>();
  const attachments = new Map<string, MediaAttachmentGrant>();
  const attachmentStore = safeGet(ctx, 'attachments') as { fileHostPath?(ref: unknown): string | undefined } | undefined;
  for (const event of current) {
    if (event?.type !== 'user/message' || !isRecord(event.data)) continue;
    if (isRecord(event.surfaceOp) && event.surfaceOp.op === 'replace') continue;
    const data = event.data;
    if (data.role !== undefined && data.role !== 'user') continue;
    // Only a direct user message is authority; a missing source kind is not user-provided.
    if (!isRecord(data.source) || data.source.kind !== 'user') continue;
    let content: unknown = data.content;
    if (!Array.isArray(content) && isRecord(data.message)) content = data.message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block.type === 'text' && typeof block.text === 'string') {
        for (const candidate of extractPathCandidates(block.text)) {
          // Canonicalize an absolute grant with the same host resolver used for the media_open
          // request. Windows resolve() turns "C:/..." into "C:\\..."; preserving the raw
          // forward-slash spelling here makes the worker's exact grant match fail (issue #93).
          // Relative candidates without a host cwd stay fail-closed as before.
          const absolute = isAbsolute(candidate) ? resolve(candidate) : (cwd !== null ? resolve(cwd, candidate) : candidate);
          localPaths.add(absolute);
        }
      } else if (block.type === 'file') {
        const ref = isRecord(block.attachment) ? block.attachment : undefined;
        if (ref === undefined || typeof ref.attachmentId !== 'string' || ref.attachmentId.length === 0 || ref.attachmentId.length > 256) continue;
        let hostPath: string | undefined;
        try { hostPath = attachmentStore?.fileHostPath?.(ref); } catch { hostPath = undefined; }
        if (typeof hostPath !== 'string' || hostPath.length === 0) continue;
        if (attachments.has(ref.attachmentId)) continue;
        attachments.set(ref.attachmentId, {
          attachmentId: ref.attachmentId, path: hostPath,
          name: typeof ref.name === 'string' ? ref.name : null,
          declaredBytes: typeof ref.bytes === 'number' && Number.isFinite(ref.bytes) ? ref.bytes : null,
        });
      }
    }
  }
  const lineage = sessionLineage(session);
  return { turnId, localPaths: [...localPaths], attachments: [...attachments.values()], cwd, ...(lineage === undefined ? {} : { lineage }) };
}

export interface MediaCallContextOptions {
  readonly requestId?: string;
  readonly signal?: AbortSignal;
  readonly deadline?: string;
  readonly imageCapability: MediaImageCapability;
  readonly purpose?: CallPurpose;
}

/**
 * Build the host-issued MediaCallCtx. Actor and grants come only from the live agent/session and the
 * current-turn user message derived above; tool arguments, paths and media ids are never authority.
 */
export function createMediaCallContext(ctx: Context, exec: MediaToolExecContext, options: MediaCallContextOptions): Promise<MediaCallCtx> {
  return (async () => {
    const agent = agentFromExec(exec);
    const session = agent?.session;
    const authorization: MediaTurnAuthorization = await authorizationFromExec(ctx, exec);
    const actorId = typeof agent?.id === 'string' && agent.id.length > 0 ? agent.id
      : (typeof session?.id === 'string' && session.id.length > 0 ? session.id : 'unavailable');
    const scopes = typeof session?.id === 'string' && session.id.length > 0 ? [{ kind: 'session' as const, id: session.id }] : [];
    const actor: Actor = {
      principal: { id: actorId, kind: 'agent' },
      scopes,
      isSubagent: authorization.lineage?.origin === 'subagent',
      agentId: actorId,
      ...(authorization.cwd === null ? {} : { cwd: authorization.cwd }),
      roles: ['media-user'],
    };
    const inputs: MediaInputGrant[] = [];
    for (const localPath of authorization.localPaths) {
      inputs.push({ kind: 'local_path', locator: localPath, hostPath: localPath });
    }
    for (const attachment of authorization.attachments) {
      inputs.push({
        kind: 'dsh_attachment', locator: attachment.attachmentId, hostPath: attachment.path, attachmentId: attachment.attachmentId,
        ...(attachment.name === null ? {} : { displayName: attachment.name }),
        ...(attachment.declaredBytes === null ? {} : { declaredBytes: attachment.declaredBytes }),
      });
    }
    return {
      actor, purpose: options.purpose ?? 'tool', requestId: options.requestId ?? randomUUID(), turnId: authorization.turnId, inputs,
      imageCapability: options.imageCapability,
      ...(authorization.lineage === undefined ? {} : { lineage: authorization.lineage }),
      ...(options.deadline === undefined ? {} : { deadline: options.deadline }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    };
  })();
}

function routeFromSession(session: SessionLike | undefined): { provider: string; model: string } | undefined {
  if (session === undefined) return undefined;
  for (const method of ['requestHeader', 'requestContext'] as const) {
    try {
      const raw = session[method]?.();
      if (!isRecord(raw)) continue;
      const config = isRecord(raw.config) ? raw.config : raw;
      if (typeof config.provider === 'string' && typeof config.model === 'string' && config.provider.length > 0 && config.model.length > 0) {
        return { provider: config.provider, model: config.model };
      }
    } catch { /* try the next route carrier */ }
  }
  return undefined;
}

/**
 * Resolve the current session model's image capability via ctx.llm.resolveModelInfo (DSH 0.3 public API).
 * Missing route, missing llm service or absent inputModalities all mean "unknown" (never a silent substitute model).
 */
export function createImageCapabilityResolver(ctx: Context): (exec: MediaToolExecContext, signal: AbortSignal) => Promise<MediaImageCapability> {
  return async (exec, signal) => {
    const route = routeFromSession(agentFromExec(exec)?.session);
    if (route === undefined) return 'unknown';
    const llm = safeGet(ctx, 'llm') as HostLlmLike | undefined;
    if (llm === undefined || typeof llm.resolveModelInfo !== 'function') return 'unknown';
    try {
      const info = await llm.resolveModelInfo(route.provider, route.model, signal);
      const modalities = info?.inputModalities;
      if (!Array.isArray(modalities)) return 'unknown';
      return modalities.includes('image') ? 'supported' : 'unsupported';
    } catch {
      return 'unknown';
    }
  };
}
