/** Host-agnostic identity, call context, time and artifact DTOs. */
export const PRINCIPAL_KINDS = ['owner', 'user', 'agent', 'host', 'system', 'owner-console'] as const;
export type PrincipalKind = (typeof PRINCIPAL_KINDS)[number];

export interface Principal {
  readonly id: string;
  readonly kind: PrincipalKind;
}

export const SCOPE_KINDS = ['user', 'project', 'session', 'task', 'team', 'turn', 'workspace'] as const;
export type ScopeKind = (typeof SCOPE_KINDS)[number];

export interface ScopeRef {
  readonly kind: ScopeKind;
  readonly id: string;
}

/**
 * Authenticated caller identity. Host adapters construct it from live host state only; model
 * arguments, media ids and file paths are never accepted as authority.
 */
export interface Actor {
  readonly principal: Principal;
  readonly scopes: readonly ScopeRef[];
  readonly isSubagent: boolean;
  readonly agentId?: string;
  readonly cwd?: string;
  readonly roles: readonly string[];
}

export const CALL_PURPOSES = ['tool', 'capture', 'maintenance', 'admin', 'evaluation', 'system'] as const;
export type CallPurpose = (typeof CALL_PURPOSES)[number];

/**
 * Per-call context. `signal` is a live runtime cancellation handle and is never serialized;
 * `deadline` is the serializable ISO-8601 UTC deadline carried across TS/Rust boundaries.
 */
export interface CallCtx {
  readonly actor: Actor;
  readonly purpose: CallPurpose;
  readonly requestId: string;
  readonly deadline?: string;
  readonly signal?: AbortSignal;
}

/** Half-open media interval in milliseconds: [startMs, endMs). */
export interface TimeRange {
  readonly startMs: number;
  readonly endMs: number;
}

/** Addressable derived artifact. Bytes are fetched out-of-band, verified and written by the host adapter. */
export interface ArtifactRef {
  readonly artifactId: string;
  readonly mediaType: string;
  readonly bytes: number;
  readonly sha256: string;
}
