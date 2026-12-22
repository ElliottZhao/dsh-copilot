/** One authorized-scope lookup shared by every scoped mutation path (confirm/reject/retract/archive/correct/forget). */
import { MemoryError, type MemoryCaller, type MemoryScopeFilter } from './contracts.ts';
import type { CommitmentRow, MemoryLedger } from './ledger.ts';
import { resolveScopeFilter, scopeKeyOf, scopeKeyOfRow, visibleScopeKeys, type ScopeKey } from './scope.ts';

/** The host slice needed to resolve a commitment row for a scoped mutation. */
export interface ScopedMutationHost {
  requireLedger(): MemoryLedger;
}

export interface ScopeAccessFailure {
  readonly ok: false;
  readonly code: string;
  readonly reason: string;
}

/** The caller's requested-filter keys together with the keys visible from its host context. */
export interface AuthorizedScope {
  readonly scopeKeys: ReadonlySet<ScopeKey>;
  readonly visibleKeys: ReadonlySet<ScopeKey>;
}

export type AuthorizedScopeResolution = ({ readonly ok: true } & AuthorizedScope) | ScopeAccessFailure;

/** Resolve the requested scope filter (typed keys) and the host-visible scopes once per mutation. */
export function resolveAuthorizedScope(scope: MemoryScopeFilter, caller: MemoryCaller): AuthorizedScopeResolution {
  let scopeKeys: Set<ScopeKey>;
  try {
    scopeKeys = new Set(resolveScopeFilter(scope, caller).map((item) => scopeKeyOf(item.type, item.id)));
  } catch (error) {
    if (error instanceof MemoryError) return { ok: false, code: error.code, reason: error.message };
    throw error;
  }
  return { ok: true, scopeKeys, visibleKeys: visibleScopeKeys(caller) };
}

/** True only when the row's typed scope key is inside both the requested filter and the host-visible set. */
export function isRowInAuthorizedScope(
  row: { readonly scope_type: string; readonly scope_id: string },
  access: AuthorizedScope,
): boolean {
  const key = scopeKeyOfRow(row);
  return access.scopeKeys.has(key) && access.visibleKeys.has(key);
}

export interface AuthorizedCommitment {
  readonly ok: true;
  readonly ledger: MemoryLedger;
  readonly row: CommitmentRow;
  readonly rowKey: ScopeKey;
  readonly scopeKeys: ReadonlySet<ScopeKey>;
  readonly visibleKeys: ReadonlySet<ScopeKey>;
}

export type AuthorizedCommitmentResolution = AuthorizedCommitment | ScopeAccessFailure;

/**
 * Shared scoped-mutation preamble: validate the id, resolve the requested/visible scopes, load the
 * commitment and verify its `ScopeKey` is authorized. Missing and off-scope rows are indistinguishable
 * (`MEMORY_NOT_FOUND`) so no existence information leaks across scopes.
 */
export function authorizeScopedCommitment(
  host: ScopedMutationHost,
  id: string,
  caller: MemoryCaller,
  scope: MemoryScopeFilter,
): AuthorizedCommitmentResolution {
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
    return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'memory id must be a non-empty bounded string' };
  }
  const access = resolveAuthorizedScope(scope, caller);
  if (!access.ok) return access;
  const ledger = host.requireLedger();
  const row = ledger.getCommitment(id);
  if (row === undefined) return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'memory not found' };
  if (!isRowInAuthorizedScope(row, access)) return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'memory not found' };
  return { ok: true, ledger, row, rowKey: scopeKeyOfRow(row), scopeKeys: access.scopeKeys, visibleKeys: access.visibleKeys };
}
