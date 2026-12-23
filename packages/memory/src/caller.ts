/** Host-context derived caller and scope identity. No model-supplied scope or cwd enters here. */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { MemoryError, type MemoryCaller } from './contracts.ts';
import type { SessionEventLike } from './capture.ts';

export interface SessionLike {
  readonly id?: string;
  readonly header?: {
    readonly cwd?: string;
    readonly origin?: string;
    readonly parentSession?: string;
    readonly isSeeded?: boolean;
    readonly delegationDepth?: number;
  };
  /** First live (non-inherited) sequence in a restored/forked session, when the Host exposes it. */
  readonly firstLiveSeq?: number;
  /** Exact fork-inherited prefix length, when the Host exposes it. */
  readonly inheritedEventCount?: number;
  /** Next event sequence number (log length), when the Host exposes it. */
  readonly seq?: number;
  /** Precise Session snapshot read; preferred over event replay for background capture. */
  readEvents?(fromSeq?: number, toSeqExclusive?: number): Promise<readonly SessionEventLike[]>;
  requestHeader?(): { readonly config?: { readonly provider?: unknown; readonly model?: unknown } } | undefined;
  requestContext?(): { readonly provider?: unknown; readonly model?: unknown } | undefined;
}

/** Minimal Agent shape consumed from tool execution and pre-step payloads. */
export interface AgentLike {
  readonly id?: string;
  readonly session?: SessionLike;
}

function canonicalPath(path: string): string {
  let canonical = path;
  try { canonical = realpathSync(path); } catch { /* keep resolved path */ }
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
    } catch { /* not a linked worktree: gitDir itself is the common dir */ }
    return canonicalPath(gitDir);
  } catch {
    return undefined;
  }
}

/**
 * Resolve a canonical git project id. A repository and all of its linked worktrees share the
 * git common dir, so the hash is independent of the current cwd, worktree path and session.
 */
export function resolveProjectId(cwd: string | undefined): string | undefined {
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined;
  let current: string;
  try {
    current = resolve(cwd);
  } catch {
    return undefined;
  }
  for (let depth = 0; depth < 64; depth += 1) {
    const gitEntry = join(current, '.git');
    if (existsSync(gitEntry)) {
      const commonDir = readGitCommonDir(gitEntry, current);
      if (commonDir !== undefined) {
        const digest = createHash('sha256').update(commonDir).digest('hex').slice(0, 16);
        return `git-${digest}`;
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

export interface WorkingDirectoryLike {
  get(session: unknown): unknown;
}

/** Read the host's current working directory without ever consulting model arguments. */
export function resolveHostCwd(ctx: unknown, session: SessionLike | undefined): string | undefined {
  if (session === undefined) return undefined;
  try {
    const host = ctx as { get?(name: string): unknown } | undefined;
    const workingDirectory = host?.get?.('workingDirectory') as WorkingDirectoryLike | undefined;
    if (workingDirectory !== undefined && typeof workingDirectory.get === 'function') {
      const value = workingDirectory.get(session);
      if (typeof value === 'string' && value.length > 0) return value;
    }
  } catch { /* optional host service unavailable or not usable for this fixture */ }
  const cwd = session.header?.cwd;
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined;
}

export interface SubagentLineageInfo {
  readonly runId?: string;
  readonly provider?: string;
  readonly parentSessionId?: string;
  readonly id?: string;
  readonly local?: boolean;
}

/** Session-header based subagent classification shared by lifecycle collaborators. */
export function isSubagentSession(session: SessionLike): boolean {
  return session.header?.origin === 'subagent'
    || (typeof session.header?.delegationDepth === 'number' && session.header.delegationDepth > 0);
}

/** Host-issued caller brand: only callers constructed by host-derived identity code can be trusted.
 * A raw caller-shaped object passed to a public service method is NOT branded and is treated as
 * agent-supplied (candidate-only, no normative authority, no pinning). */
const hostIssuedCallers = new WeakSet<object>();

export function isHostIssuedCaller(caller: unknown): boolean {
  return (typeof caller === 'object' || typeof caller === 'function') && caller !== null && hostIssuedCallers.has(caller as object);
}

/** Host-issued caller that is not agent/model shaped (trusted governance/admission actor). */
export function isTrustedHostCaller(caller: unknown): boolean {
  if (!isHostIssuedCaller(caller)) return false;
  const value = caller as MemoryCaller;
  return value.isSubagent !== true && typeof value.agentId !== 'string' && value.userId !== 'agent' && value.userId !== 'model';
}

/** Host-owned capability for a caller-issuing adapter. Not exported from the package index. */
const hostCallerAuthorities = new WeakSet<object>();
export interface HostCallerAuthority { readonly __hostCallerAuthority?: never }

/** @internal Host adapter factory: only a runtime constructed with this capability may brand callers. */
export function createHostCallerAuthority(): HostCallerAuthority {
  const token = Object.freeze({});
  hostCallerAuthorities.add(token);
  return token as HostCallerAuthority;
}

/** @internal Issue a frozen caller object from host-derived identity fields (never raw user input). */
export function hostIssuedCaller(fields: MemoryCaller): MemoryCaller {
  const frozen = Object.freeze({ ...fields });
  hostIssuedCallers.add(frozen);
  return frozen;
}

/**
 * Runtime task lineage. A task is one direct user turn in a main session and every local subagent
 * activation derived from it. The ids are host-derived and never accepted from model arguments.
 */
export class CallerScopeRuntime {
  private readonly currentTurns = new Map<string, number>();
  private readonly sessionTasks = new Map<string, string>();
  private readonly subagentParents = new Map<string, string>();
  private readonly currentRuns = new Map<string, string>();
  private readonly localSubagents = new Set<string>();
  private readonly cwdResolver: ((session: SessionLike) => string | undefined) | undefined;
  private readonly authority: HostCallerAuthority | undefined;

  constructor(cwdResolver?: (session: SessionLike) => string | undefined, authority?: HostCallerAuthority) {
    this.cwdResolver = cwdResolver;
    this.authority = authority;
  }

  /** Only a runtime created by the host adapter (holding its private capability) issues trusted callers. */
  private issue(fields: MemoryCaller): MemoryCaller {
    if (this.authority !== undefined && hostCallerAuthorities.has(this.authority)) return hostIssuedCaller(fields);
    return Object.freeze({ ...fields });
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

  noteSubagentStart(info: SubagentLineageInfo | undefined): void {
    if (info === undefined || info.local !== true) return;
    const child = info.id;
    const parent = info.parentSessionId;
    if (typeof child !== 'string' || child.length === 0 || typeof parent !== 'string' || parent.length === 0) return;
    this.subagentParents.set(child, parent);
    this.localSubagents.add(child);
    if (typeof info.runId === 'string' && info.runId.length > 0) this.currentRuns.set(child, info.runId);
    const inherited = this.taskIdForSession(parent);
    // Never keep a stale task from an earlier activation/task when the parent has no live task.
    if (inherited !== undefined) this.sessionTasks.set(child, inherited);
    else this.sessionTasks.delete(child);
  }

  noteSubagentEnd(info: SubagentLineageInfo | undefined): void {
    if (info === undefined) return;
    if (typeof info.id === 'string') {
      const currentRun = this.currentRuns.get(info.id);
      if (typeof info.runId !== 'string' || info.runId.length === 0 || currentRun === info.runId) {
        this.currentRuns.delete(info.id);
        this.localSubagents.delete(info.id);
      }
    }
  }

  isLocalSubagentSession(sessionId: string): boolean {
    return this.localSubagents.has(sessionId);
  }

  runIdForSession(sessionId: string): string | undefined {
    return this.currentRuns.get(sessionId);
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
    return `${sessionId}:turn:${turn}`;
  }

  taskIdForSession(sessionId: string): string | undefined {
    const direct = this.sessionTasks.get(sessionId);
    if (direct !== undefined) return direct;
    const parent = this.subagentParents.get(sessionId);
    if (parent !== undefined) {
      const inherited = this.taskIdForSession(parent);
      if (inherited !== undefined) {
        this.sessionTasks.set(sessionId, inherited);
        return inherited;
      }
      return undefined;
    }
    const turn = this.currentTurns.get(sessionId);
    return turn === undefined ? undefined : this.taskIdForTurn(sessionId, turn);
  }

  resolveCwd(session: SessionLike): string | undefined {
    if (this.cwdResolver !== undefined) {
      try {
        const value = this.cwdResolver(session);
        if (typeof value === 'string' && value.length > 0) return value;
      } catch { /* fall back to the original header cwd */ }
    }
    const cwd = session.header?.cwd;
    return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined;
  }

  callerFromAgent(agent: AgentLike | undefined): MemoryCaller {
    const session = agent?.session;
    if (session === undefined || typeof session.id !== 'string' || session.id.length === 0) {
      throw new MemoryError('MEMORY_CONTEXT_UNAVAILABLE', 'memory tools require a live agent session');
    }
    const cwd = this.resolveCwd(session);
    return this.issue({
      userId: 'owner',
      sessionId: session.id,
      projectId: resolveProjectId(cwd),
      taskId: this.taskIdForSession(session.id),
      cwd,
      isSubagent: isSubagentSession(session),
      ...(typeof agent?.id === 'string' && agent.id.length > 0 ? { agentId: agent.id } : {}),
    });
  }

  callerFromSession(session: SessionLike | undefined, turn?: number): MemoryCaller {
    if (session === undefined || typeof session.id !== 'string' || session.id.length === 0) {
      throw new MemoryError('MEMORY_CONTEXT_UNAVAILABLE', 'memory recall requires a live agent session');
    }
    const cwd = this.resolveCwd(session);
    const isSubagent = isSubagentSession(session);
    let taskId: string | undefined;
    if (isSubagent) taskId = this.taskIdForSession(session.id);
    else if (typeof turn === 'number') taskId = this.taskIdForTurn(session.id, turn);
    else taskId = this.taskIdForSession(session.id);
    return this.issue({
      userId: 'owner',
      sessionId: session.id,
      projectId: resolveProjectId(cwd),
      taskId,
      cwd,
      isSubagent,
    });
  }
}

const defaultRuntime = new CallerScopeRuntime();

/** Backwards-compatible helper using header.cwd and no live turn lineage. */
export function callerFromAgent(agent: AgentLike | undefined): MemoryCaller {
  return defaultRuntime.callerFromAgent(agent);
}

export function callerFromSession(session: SessionLike | undefined, turn?: number): MemoryCaller {
  return defaultRuntime.callerFromSession(session, turn);
}
