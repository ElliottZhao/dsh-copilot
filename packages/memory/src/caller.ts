/** Host-context derived caller and scope identity. No model-supplied scope or cwd enters here. */
import { createHash } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { MemoryError, type MemoryCaller } from './contracts.ts';

export interface SessionLike {
  readonly id?: string;
  readonly header?: {
    readonly cwd?: string;
    readonly origin?: string;
    readonly parentSession?: string;
    readonly isSeeded?: boolean;
    readonly delegationDepth?: number;
  };
}

/** Minimal Agent shape consumed from tool execution and pre-step payloads. */
export interface AgentLike {
  readonly id?: string;
  readonly session?: SessionLike;
}

export function resolveProjectId(cwd: string | undefined): string | undefined {
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined;
  let current: string;
  try {
    current = resolve(cwd);
  } catch {
    return undefined;
  }
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      if (existsSync(join(current, '.git'))) {
        let canonical = current;
        try { canonical = realpathSync(current); } catch { /* keep resolved path */ }
        const normalized = canonical.replace(/\\/gu, '/').toLowerCase();
        const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 16);
        return `git-${digest}`;
      }
    } catch { /* keep walking */ }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

export function callerFromAgent(agent: AgentLike | undefined): MemoryCaller {
  const session = agent?.session;
  if (session === undefined || typeof session.id !== 'string' || session.id.length === 0) {
    throw new MemoryError('MEMORY_CONTEXT_UNAVAILABLE', 'memory tools require a live agent session');
  }
  let cwd = session.header?.cwd;
  if (typeof cwd === 'string' && cwd.length > 0) {
    try { if (existsSync(cwd) && statSync(cwd).isDirectory()) cwd = resolve(cwd); } catch { /* keep raw cwd for project lookup */ }
  } else {
    cwd = undefined;
  }
  return {
    userId: 'owner',
    sessionId: session.id,
    projectId: resolveProjectId(cwd),
    cwd,
    isSubagent: session.header?.origin === 'subagent',
  };
}

export function callerFromSession(session: SessionLike | undefined, turn?: number): MemoryCaller {
  if (session === undefined || typeof session.id !== 'string' || session.id.length === 0) {
    throw new MemoryError('MEMORY_CONTEXT_UNAVAILABLE', 'memory recall requires a live agent session');
  }
  return {
    userId: 'owner',
    sessionId: session.id,
    projectId: resolveProjectId(session.header?.cwd),
    cwd: session.header?.cwd,
    taskId: typeof turn === 'number' ? `${session.id}:turn:${turn}` : undefined,
    isSubagent: session.header?.origin === 'subagent',
  };
}
