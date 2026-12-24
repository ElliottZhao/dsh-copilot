/** Host-side port for the plugin-owned media worker process. Not a domain-module interface. */
import type { ArtifactRef } from './core.ts';
import type { JsonValue } from './json.ts';
import { MEDIA_CONTRACT_VERSION } from './versions.ts';

/** Wire protocol major version and supported range. Independent from the DTO contract versions. */
export const MEDIA_WORKER_PROTOCOL_VERSION = 1 as const;
export const MEDIA_WORKER_MIN_PROTOCOL_VERSION = 1 as const;
export const MEDIA_WORKER_MAX_PROTOCOL_VERSION = 1 as const;
/** Message schema version spoken by this protocol build; matches the media DTO contract. */
export const MEDIA_WORKER_SCHEMA_VERSION = MEDIA_CONTRACT_VERSION;
export const MEDIA_WORKER_MAX_FRAME_BYTES = 1024 * 1024;
export const MEDIA_WORKER_MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
export const MEDIA_WORKER_DEFAULT_PULL_MAX_BYTES = 256 * 1024;
export const MEDIA_WORKER_CAPABILITIES = [
  'status', 'ping', 'cancel', 'credit', 'events', 'artifacts', 'media', 'host-infer', 'host-infer.classify', 'host-infer.embed', 'host-infer.complete',
] as const;
export const MEDIA_WORKER_REQUIRED_CAPABILITIES = ['status', 'ping'] as const;

export type MediaWorkerState = 'stopped' | 'starting' | 'ready' | 'draining' | 'stopping' | 'crashed';

export interface MediaWorkerBuildInfo {
  readonly name: string;
  readonly version: string;
  readonly target: string;
}

export interface MediaWorkerReady {
  readonly protocolVersion: number;
  readonly schemaVersion: number;
  readonly build: MediaWorkerBuildInfo;
  readonly capabilities: readonly string[];
  readonly workerPid: number;
}

export interface MediaWorkerJobEvent {
  readonly reqId: number;
  readonly jobId: string;
  readonly seq: number;
  readonly data: JsonValue;
}

export interface MediaWorkerRequestOptions {
  /** Relative budget enforced by both the worker monotonic clock and the host timer. */
  readonly deadlineMs?: number;
  readonly signal?: AbortSignal;
  readonly jobId?: string;
  /** Required by side-effecting methods; idempotent methods may omit it. */
  readonly idempotencyKey?: string;
  readonly onEvent?: (event: MediaWorkerJobEvent) => void;
  /** Initial event window credit for job requests. */
  readonly eventWindow?: number;
  /** Initial byte window credit for job requests. */
  readonly byteWindow?: number;
  /** When false the caller replenishes credit explicitly with grantCredit(). */
  readonly autoCredit?: boolean;
  /** Host-clock grace beyond deadlineMs before the host enforces its own timeout. */
  readonly deadlineGraceMs?: number;
  /** Explicit host-clock timeout override (diagnostics/tests); the worker deadline is unchanged. */
  readonly hostTimeoutMs?: number;
}

export interface MediaWorkerCancelTarget {
  readonly reqId?: number;
  readonly jobId?: string;
  readonly reason?: string;
}

export interface MediaWorkerCredit {
  readonly events?: number;
  readonly bytes?: number;
}

export interface MediaWorkerPullOptions {
  readonly jobId: string;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
  readonly maxBytes?: number;
  readonly deadlineGraceMs?: number;
  readonly hostTimeoutMs?: number;
}

export interface MediaWorkerExitInfo {
  readonly code: number | null;
  readonly signal: string | null;
  readonly expected: boolean;
}

export interface MediaWorkerSnapshot {
  readonly state: MediaWorkerState;
  readonly pid: number | null;
  readonly generation: number;
  readonly spawnCount: number;
  readonly restartCount: number;
  readonly activeRequests: number;
  readonly lastExit: MediaWorkerExitInfo | null;
}

/**
 * One plugin instance owns one supervisor implementing this port. The worker is lazy-started, has one
 * process generation at a time, never exposes a listening socket, and fails pending calls explicitly
 * with WORKER_CRASHED when its process exits unexpectedly. Pending calls are never replayed on crash.
 */
export interface MediaWorker {
  readonly state: MediaWorkerState;
  readonly pid: number | null;
  /** Lazy start: concurrent callers share one spawn and one handshake. */
  start(): Promise<MediaWorkerReady>;
  request<T = JsonValue>(method: string, params?: JsonValue, options?: MediaWorkerRequestOptions): Promise<T>;
  cancel(target: MediaWorkerCancelTarget): void;
  grantCredit(jobId: string, credit: MediaWorkerCredit): void;
  pullArtifact(ref: ArtifactRef, options: MediaWorkerPullOptions): Promise<Uint8Array>;
  /** Hot-reload drain: stop admitting work, settle in-flight calls, then stop the old process. */
  drain(timeoutMs?: number): Promise<void>;
  /** Plugin unload cleanup: drain, cancel leftovers and guarantee process-tree termination. */
  close(): Promise<void>;
  snapshot(): MediaWorkerSnapshot;
}
