/**
 * Host-only identity/source translation. Actor and CallCtx are derived exclusively from live host
 * session/agent state here; model tool arguments can only narrow the already-authorized scopes.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Actor, CallCtx, CallPurpose, Clock, IdPrefix, Ids, ScopeRef, ScopeKind } from 'dsh-copilot-contracts';
import { MemoryError } from '../contracts.ts';

export interface SessionLike {
  readonly id?: string;
  readonly header?: {
    readonly cwd?: string;
    readonly origin?: string;
    readonly parentSession?: string;
    readonly isSeeded?: boolean;
    readonly delegationDepth?: number;
  };
  readonly firstLiveSeq?: number;
  readonly inheritedEventCount?: number;
  readonly seq?: number;
}

export interface AgentLike {
  readonly id?: string;
  readonly session?: SessionLike;
}

export interface SubagentRunInfo {
  readonly runId?: string;
  readonly provider?: string;
  readonly parentSessionId?: string;
  readonly id?: string;
  readonly local?: boolean;
}

export interface RecallPreStepPayload {
  readonly agent?: AgentLike;
  readonly messages?: readonly unknown[];
  readonly turn?: number;
  readonly step?: number;
  readonly signal?: AbortSignal;
}

export interface SessionEventLike {
  readonly seq: number;
  readonly time?: number;
  readonly type: string;
  readonly data?: Record<string, unknown>;
  readonly sourceEventSeqs?: readonly number[];
}

function canonicalPath(path: string): string {
  let canonical = path;
  try { canonical = realpathSync(path); } catch { /* keep the resolved spelling */ }
  canonical = canonical.replace(/\\/gu, '/').replace(/\/+$/u, '');
  if (process.platform === 'win32') canonical = canonical.toLowerCase();
  return canonical;
}

function readGitCommonDir(gitEntry: string, ownerDir: string): string | undefined {
  try {
    const stat = statSync(gitEntry);
    if (stat.isDirectory()) return canonicalPath(gitEntry);
    if (!stat.isFile()) return undefined;
    const pointer = readFileSync(gitEntry, 'utf8');
    const match = /^gitdir:\s*(.+)$/mu.exec(pointer);
    if (match?.[1] === undefined) return undefined;
    const gitDir = resolve(ownerDir, match[1].trim());
    try {
      const common = readFileSync(join(gitDir, 'commondir'), 'utf8').trim();
      if (common.length > 0) return canonicalPath(resolve(gitDir, common));
    } catch { /* a main repository has no commondir file */ }
    return canonicalPath(gitDir);
  } catch {
    return undefined;
  }
}

/** Canonical git common-dir project id shared by a repository and its linked worktrees. */
export function resolveProjectId(cwd: string | undefined): string | undefined {
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined;
  let current: string;
  try { current = resolve(cwd); } catch { return undefined; }
  for (let depth = 0; depth < 64; depth += 1) {
    const gitEntry = join(current, '.git');
    if (existsSync(gitEntry)) {
      const commonDir = readGitCommonDir(gitEntry, current);
      if (commonDir !== undefined) {
        const digest = createHash('sha256').update(commonDir).digest('hex').slice(0, 16);
        return 'git-' + digest;
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

export function resolveHostCwd(ctx: unknown, session: SessionLike | undefined): string | undefined {
  if (session !== undefined) {
    try {
      const host = ctx as { get?(name: string): unknown };
      const workingDirectory = host.get?.('workingDirectory') as { get?(value: unknown): unknown } | undefined;
      if (workingDirectory !== undefined && typeof workingDirectory.get === 'function') {
        const value = workingDirectory.get(session);
        if (typeof value === 'string' && value.length > 0) return value;
      }
    } catch { /* optional host service unavailable */ }
  }
  const cwd = session?.header?.cwd;
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined;
}

export function isSubagentSession(session: SessionLike): boolean {
  return session.header?.origin === 'subagent'
    || (typeof session.header?.delegationDepth === 'number' && session.header.delegationDepth > 0);
}

/** Extract text blocks from a host message/content value (translation only, no interpretation). */
export function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
      const text = (block as { text?: unknown }).text;
      if (typeof text === 'string') parts.push(text);
    }
  }
  return parts.join('\n');
}

export function messageText(message: unknown): string {
  if (Array.isArray(message)) return textFromContent(message).trim();
  if (typeof message === 'string') return message.trim();
  if (message === null || typeof message !== 'object') return '';
  const record = message as { content?: unknown; text?: unknown };
  if (Array.isArray(record.content)) return textFromContent(record.content).trim();
  if (typeof record.content === 'string') return record.content.trim();
  if (typeof record.text === 'string') return record.text.trim();
  return '';
}

export function stripAgentPrefix(text: string): string {
  return text.replace(/^Agent\s+[^\n]*?\s+sent a message:\s*/iu, '').trim();
}

export interface HostContextRuntimeOptions {
  readonly cwdResolver?: (session: SessionLike) => string | undefined;
  readonly ids: Ids;
  readonly clock: Clock;
}

/** Host-derived Actor/CallCtx factory and in-memory turn/lineage tracking. */
export class HostContextRuntime {
  private readonly currentTurns = new Map<string, number>();
  private readonly sessionTasks = new Map<string, string>();
  private readonly subagentParents = new Map<string, string>();
  private readonly currentRuns = new Map<string, string>();
  private readonly localSubagents = new Set<string>();
  private readonly cwdResolver: ((session: SessionLike) => string | undefined) | undefined;
  private readonly ids: Ids;
  private readonly clock: Clock;

  constructor(options: HostContextRuntimeOptions) {
    this.cwdResolver = options.cwdResolver;
    this.ids = options.ids;
    this.clock = options.clock;
  }

  now(): string {
    return this.clock.now();
  }

  noteTurnStart(sessionId: string, turn: number, isSubagent: boolean): void {
    if (isSubagent) return;
    this.currentTurns.set(sessionId, turn);
    this.sessionTasks.delete(sessionId);
  }

  noteTurnEnd(sessionId: string, turn: number, isSubagent: boolean): void {
    if (isSubagent) return;
    if (this.currentTurns.get(sessionId) === turn) this.currentTurns.delete(sessionId);
  }

  noteSubagentStart(info: SubagentRunInfo | undefined): void {
    if (info === undefined || info.local !== true) return;
    const child = info.id;
    const parent = info.parentSessionId;
    if (typeof child !== 'string' || child.length === 0 || typeof parent !== 'string' || parent.length === 0) return;
    this.subagentParents.set(child, parent);
    this.localSubagents.add(child);
    if (typeof info.runId === 'string' && info.runId.length > 0) this.currentRuns.set(child, info.runId);
    const inherited = this.taskIdForSession(parent);
    if (inherited !== undefined) this.sessionTasks.set(child, inherited);
    else this.sessionTasks.delete(child);
  }

  noteSubagentEnd(info: { readonly id?: string; readonly runId?: string } | undefined): void {
    if (info === undefined) return;
    if (typeof info.id === 'string') {
      const currentRun = this.currentRuns.get(info.id);
      if (typeof info.runId !== 'string' || info.runId.length === 0 || currentRun === info.runId) {
        this.currentRuns.delete(info.id);
        this.localSubagents.delete(info.id);
      }
    }
  }

  clearSession(sessionId: string): void {
    this.currentTurns.delete(sessionId);
    this.sessionTasks.delete(sessionId);
    this.subagentParents.delete(sessionId);
    this.currentRuns.delete(sessionId);
    this.localSubagents.delete(sessionId);
  }

  clearAll(): void {
    this.currentTurns.clear();
    this.sessionTasks.clear();
    this.subagentParents.clear();
    this.currentRuns.clear();
    this.localSubagents.clear();
  }

  taskIdForTurn(sessionId: string, turn: number): string {
    return sessionId + ':turn:' + turn;
  }

  taskIdForSession(sessionId: string): string | undefined {
    const direct = this.sessionTasks.get(sessionId);
    if (direct !== undefined) return direct;
    const parent = this.subagentParents.get(sessionId);
    if (parent !== undefined) {
      const inherited = this.taskIdForSession(parent);
      if (inherited !== undefined) this.sessionTasks.set(sessionId, inherited);
      return inherited;
    }
    const turn = this.currentTurns.get(sessionId);
    return turn === undefined ? undefined : this.taskIdForTurn(sessionId, turn);
  }

  resolveCwd(session: SessionLike): string | undefined {
    if (this.cwdResolver !== undefined) {
      try {
        const value = this.cwdResolver(session);
        if (typeof value === 'string' && value.length > 0) return value;
      } catch { /* fall back to header cwd */ }
    }
    const cwd = session.header?.cwd;
    return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined;
  }

  actorForSession(session: SessionLike | undefined, turn?: number): Actor {
    if (session === undefined || typeof session.id !== 'string' || session.id.length === 0) {
      throw new MemoryError('MEMORY_CONTEXT_UNAVAILABLE', 'memory tools require a live agent session');
    }
    const cwd = this.resolveCwd(session);
    const projectId = resolveProjectId(cwd);
    const isSubagent = isSubagentSession(session);
    let taskId: string | undefined;
    if (isSubagent) taskId = this.taskIdForSession(session.id);
    else if (typeof turn === 'number') taskId = this.taskIdForTurn(session.id, turn);
    else taskId = this.taskIdForSession(session.id);
    const scopes: ScopeRef[] = [{ kind: 'user', id: 'owner' }, { kind: 'session', id: session.id }];
    if (projectId !== undefined) scopes.splice(1, 0, { kind: 'project', id: projectId });
    if (taskId !== undefined) scopes.push({ kind: 'task', id: taskId });
    return {
      principal: { id: 'owner', kind: 'owner' },
      scopes,
      isSubagent,
      roles: ['owner'],
      ...(cwd === undefined ? {} : { cwd }),
    };
  }

  actorForAgent(agent: AgentLike | undefined): Actor {
    const actor = this.actorForSession(agent?.session);
    if (typeof agent?.id === 'string' && agent.id.length > 0) return { ...actor, agentId: agent.id };
    return actor;
  }

  callCtx(actor: Actor, purpose: CallPurpose, signal?: AbortSignal): CallCtx {
    return {
      actor,
      purpose,
      requestId: this.ids.next('request'),
      ...(signal === undefined ? {} : { signal }),
    };
  }

  nextRequestId(): string {
    return this.ids.next('request');
  }

  newId(prefix: IdPrefix): string {
    return this.ids.next(prefix);
  }
}

/** Resolve an optional tool scope argument against the actor's already-authorized scopes. */
export function narrowScopes(actor: Actor, kind: ScopeKind): readonly ScopeRef[] {
  const matches = actor.scopes.filter((scope) => scope.kind === kind);
  if (matches.length === 0) throw new MemoryError('MEMORY_SCOPE_UNAVAILABLE', 'requested scope is not available to this caller');
  return matches;
}
