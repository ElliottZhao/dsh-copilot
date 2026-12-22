/** Typed scope identity (`type:id`) and host-resolved scope helpers shared by the memory service collaborators. */
import {
  MEMORY_SCOPE_TYPES,
  MemoryError,
  type MemoryCaller,
  type MemoryKind,
  type MemoryScope,
  type MemoryScopeFilter,
  type MemoryScopeInput,
  type MemoryScopeType,
} from './contracts.ts';

export { scopeLabel } from './contracts.ts';

/** The single typed representation of a persisted scope identity: `<type>:<id>` (`id` may itself contain colons). */
export type ScopeKey = `${MemoryScopeType}:${string}`;

/** Build the typed key for a scope whose type is already known to be valid. */
export function scopeKeyOf(type: MemoryScopeType, id: string): ScopeKey {
  return `${type}:${id}`;
}

/** Build the typed key for a ledger row; the persisted scope type is validated by the write paths. */
export function scopeKeyOfRow(row: { readonly scope_type: string; readonly scope_id: string }): ScopeKey {
  return `${row.scope_type}:${row.scope_id}` as ScopeKey;
}

/** Runtime guard for untrusted string keys (for example a key crossing a host/tool boundary). */
export function isScopeKey(value: unknown): value is ScopeKey {
  if (typeof value !== 'string') return false;
  const separator = value.indexOf(':');
  if (separator <= 0 || separator === value.length - 1) return false;
  return (MEMORY_SCOPE_TYPES as readonly string[]).includes(value.slice(0, separator));
}

export function isScopeType(value: unknown): value is MemoryScopeType {
  return typeof value === 'string' && (MEMORY_SCOPE_TYPES as readonly string[]).includes(value);
}

export function requireCaller(caller: MemoryCaller | undefined): MemoryCaller {
  if (caller === null || caller === undefined || typeof caller !== 'object'
    || typeof caller.userId !== 'string' || caller.userId.length === 0) {
    throw new MemoryError('MEMORY_CONTEXT_UNAVAILABLE', 'caller identity is required for a memory operation');
  }
  return caller;
}

/** The single host-resolved scope for a type, if the caller context provides it. */
export function hostScopeForType(type: MemoryScopeType, caller: MemoryCaller): MemoryScope | undefined {
  if (type === 'user') return { type: 'user', id: caller.userId };
  if (type === 'project') return typeof caller.projectId === 'string' && caller.projectId.length > 0
    ? { type: 'project', id: caller.projectId } : undefined;
  if (type === 'session') return typeof caller.sessionId === 'string' && caller.sessionId.length > 0
    ? { type: 'session', id: caller.sessionId } : undefined;
  if (type === 'task') return typeof caller.taskId === 'string' && caller.taskId.length > 0
    ? { type: 'task', id: caller.taskId } : undefined;
  return undefined;
}

/** Every scope the host context makes visible to one caller. */
export function visibleScopesFor(caller: MemoryCaller | undefined): readonly MemoryScope[] {
  if (caller === null || caller === undefined || typeof caller.userId !== 'string' || caller.userId.length === 0) return [];
  const scopes: MemoryScope[] = [];
  for (const type of ['user', 'project', 'task', 'session'] as const) {
    const scope = hostScopeForType(type, caller);
    if (scope !== undefined) scopes.push(scope);
  }
  return scopes;
}

/**
 * Resolve one requested scope against the caller context. A caller-supplied id is never trusted:
 * it must equal the host-resolved id, otherwise the request is rejected without echoing the value.
 */
export function resolveRequestedScope(input: MemoryScopeInput | undefined, caller: MemoryCaller | undefined): MemoryScope {
  const resolvedCaller = requireCaller(caller);
  let type: unknown;
  let suppliedId: unknown;
  if (typeof input === 'string') {
    type = input;
  } else if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
    type = (input as { type?: unknown }).type;
    suppliedId = (input as { id?: unknown }).id;
    if (suppliedId !== undefined && (typeof suppliedId !== 'string' || suppliedId.length === 0)) {
      throw new MemoryError('MEMORY_SCOPE_INVALID', 'scope id must be a non-empty string when supplied');
    }
  } else {
    throw new MemoryError('MEMORY_SCOPE_INVALID', 'scope is required and must be one of user, project, task, session');
  }
  if (!isScopeType(type)) {
    throw new MemoryError('MEMORY_SCOPE_INVALID', 'scope must be one of user, project, task, session');
  }
  const host = hostScopeForType(type, resolvedCaller);
  if (host === undefined) {
    throw new MemoryError('MEMORY_SCOPE_UNAVAILABLE', `the ${type} scope is not available in this host context`);
  }
  if (typeof suppliedId === 'string' && suppliedId !== host.id) {
    throw new MemoryError('MEMORY_SCOPE_INVALID', 'scope id does not match the host-resolved scope');
  }
  return host;
}

export function resolveScopeFilter(input: MemoryScopeFilter | undefined, caller: MemoryCaller | undefined): readonly MemoryScope[] {
  const resolvedCaller = requireCaller(caller);
  if (input === undefined || input === null) {
    throw new MemoryError('MEMORY_SCOPE_INVALID', 'scope is required for this memory operation');
  }
  const isArray = Array.isArray(input);
  const items = isArray ? input : [input];
  if (items.length === 0) {
    throw new MemoryError('MEMORY_SCOPE_INVALID', 'scope must not be empty');
  }
  const resolved: MemoryScope[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    let scope: MemoryScope;
    try {
      scope = resolveRequestedScope(item as MemoryScopeInput, resolvedCaller);
    } catch (error) {
      // A multi-scope filter is an intersection with host context: scopes the caller cannot have are
      // skipped. A single explicitly requested unavailable scope remains an error.
      if (isArray && error instanceof MemoryError && error.code === 'MEMORY_SCOPE_UNAVAILABLE') continue;
      throw error;
    }
    const label = scopeKeyOf(scope.type, scope.id);
    if (!seen.has(label)) {
      seen.add(label);
      resolved.push(scope);
    }
  }
  return resolved;
}

/** Default scope placement policy for an explicit model/tool candidate. Auto-capture never uses this. */
export function resolveScopeForKind(kind: MemoryKind, caller: MemoryCaller, requested?: MemoryScopeInput): MemoryScope {
  if (requested !== undefined) return resolveRequestedScope(requested, caller);
  const want: MemoryScopeType = kind === 'preference' || kind === 'constraint'
    ? 'user'
    : caller.projectId !== undefined ? 'project' : caller.sessionId !== undefined ? 'session' : 'user';
  return resolveRequestedScope(want, caller);
}

export function visibleScopeKeys(caller: MemoryCaller): Set<ScopeKey> {
  return new Set(visibleScopesFor(caller).map((scope) => scopeKeyOf(scope.type, scope.id)));
}

export function normalizeScopeType(value: string): 'user' | 'project' | 'session' | 'task' {
  if (value === 'project' || value === 'session' || value === 'task') return value;
  return 'user';
}
