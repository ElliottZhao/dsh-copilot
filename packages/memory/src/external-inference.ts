/** Shared external-inference gate, concurrency limiter and content-free observability counters. */
import type {
  ExternalInferenceEvent,
  ExternalInferenceKind,
  ExternalInferenceOperationStats,
  ExternalInferenceStatus,
} from './contracts.ts';

/** Offline multi-round calibration (#15) retained this provisional fail-open deep-search deadline. */
export const DEFAULT_DEEP_SEARCH_BUDGET_MS = 3_000;
export const DEFAULT_EXTERNAL_MAX_CONCURRENCY = 4;
export const DEFAULT_EMBEDDING_MAX_INPUT_CHARS = 2_000;
export const MAX_EXTERNAL_MAX_CONCURRENCY = 32;

/** True when any listed scope (or scope type) is configured as external-inference off. */
export function scopeKeysBlocked(offScopes: readonly string[], scopeKeys: readonly string[] | undefined, scopeType?: string): boolean {
  if (offScopes.length === 0) return false;
  if (scopeKeys !== undefined) {
    if (scopeKeys.length === 0) return true;
    for (const key of scopeKeys) {
      const separator = key.indexOf(':');
      const type = separator === -1 ? key : key.slice(0, separator);
      if (offScopes.includes(key) || offScopes.includes(type)) return true;
    }
    return false;
  }
  if (scopeType === undefined) return true;
  return offScopes.some((entry) => entry === scopeType || entry.startsWith(`${scopeType}:`));
}

export function allowsExternalScope(
  settings: { readonly externalInference: boolean; readonly offScopes: readonly string[] },
  scopeKeys: readonly string[] | undefined,
  scopeType?: string,
): boolean {
  if (!settings.externalInference) return false;
  return !scopeKeysBlocked(settings.offScopes, scopeKeys, scopeType);
}

export type ExternalInferenceConcurrencyErrorCode = 'external-inference-concurrency-timeout' | 'external-inference-aborted';

export class ExternalInferenceConcurrencyError extends Error {
  readonly code: ExternalInferenceConcurrencyErrorCode;
  constructor(code: ExternalInferenceConcurrencyErrorCode, message: string) {
    super(message);
    this.name = 'ExternalInferenceConcurrencyError';
    this.code = code;
  }
}

interface MutableOperationStats {
  requests: number;
  successes: number;
  failures: number;
  timeouts: number;
  skipped: number;
  degraded: number;
  active: number;
  totalLatencyMs: number;
  lastLatencyMs: number | null;
  totalTokens: number;
  lastErrorCode: string | null;
  lastDegradedReason: string | null;
  lastAt: string | null;
}

function emptyOperationStats(): MutableOperationStats {
  return {
    requests: 0, successes: 0, failures: 0, timeouts: 0, skipped: 0, degraded: 0, active: 0,
    totalLatencyMs: 0, lastLatencyMs: null, totalTokens: 0, lastErrorCode: null, lastDegradedReason: null, lastAt: null,
  };
}

function snapshot(stats: MutableOperationStats): ExternalInferenceOperationStats {
  return {
    requests: stats.requests,
    successes: stats.successes,
    failures: stats.failures,
    timeouts: stats.timeouts,
    skipped: stats.skipped,
    degraded: stats.degraded,
    active: stats.active,
    totalLatencyMs: stats.totalLatencyMs,
    lastLatencyMs: stats.lastLatencyMs,
    totalTokens: stats.totalTokens,
    lastErrorCode: stats.lastErrorCode,
    lastDegradedReason: stats.lastDegradedReason,
    lastAt: stats.lastAt,
  };
}

export interface ExternalInferenceAcquireOptions {
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
}

interface Waiter {
  readonly kind: ExternalInferenceKind;
  readonly resolve: (release: () => void) => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
}

export interface ExternalInferenceMonitorLike {
  record(event: ExternalInferenceEvent): void;
  acquire(kind: ExternalInferenceKind, options?: ExternalInferenceAcquireOptions): Promise<() => void>;
}

/**
 * In-process observer shared by every external adapter. It keeps only numeric counters,
 * timings and stable error codes, never query text, memory text or credentials.
 */
export class ExternalInferenceMonitor implements ExternalInferenceMonitorLike {
  private readonly getMaxConcurrency: () => number;
  private readonly clock: () => Date;
  private readonly stats: Record<ExternalInferenceKind, MutableOperationStats> = {
    embedding: emptyOperationStats(), rerank: emptyOperationStats(), llm: emptyOperationStats(), decision: emptyOperationStats(),
  };
  private readonly waiters: Waiter[] = [];
  private activeTotal = 0;
  private configuredMaxConcurrency: number;

  constructor(options: { readonly getMaxConcurrency?: () => number; readonly clock?: () => Date } = {}) {
    this.getMaxConcurrency = options.getMaxConcurrency ?? (() => DEFAULT_EXTERNAL_MAX_CONCURRENCY);
    this.clock = options.clock ?? (() => new Date());
    this.configuredMaxConcurrency = this.readMaxConcurrency();
  }

  private readMaxConcurrency(): number {
    try {
      const value = this.getMaxConcurrency();
      if (typeof value === 'number' && Number.isInteger(value)) return Math.min(MAX_EXTERNAL_MAX_CONCURRENCY, Math.max(1, value));
    } catch { /* fall back to the default cap */ }
    return DEFAULT_EXTERNAL_MAX_CONCURRENCY;
  }

  private timestamp(): string {
    try { return this.clock().toISOString(); } catch { return new Date().toISOString(); }
  }

  record(event: ExternalInferenceEvent): void {
    const kind: ExternalInferenceKind = event.kind === 'embedding' || event.kind === 'rerank' || event.kind === 'llm' || event.kind === 'decision'
      ? event.kind : 'llm';
    const stat = this.stats[kind];
    stat.lastAt = this.timestamp();
    if (event.code !== undefined && event.code.length > 0 && stat.lastErrorCode === null) stat.lastErrorCode = event.code;
    if (event.code !== undefined && event.code.length > 0 && (event.outcome === 'failure' || event.outcome === 'timeout' || event.outcome === 'skipped' || event.outcome === 'degraded')) {
      stat.lastErrorCode = event.code;
    }
    switch (event.outcome) {
      case 'success':
        stat.requests += 1; stat.successes += 1;
        break;
      case 'failure':
        stat.requests += 1; stat.failures += 1;
        break;
      case 'timeout':
        stat.requests += 1; stat.timeouts += 1;
        break;
      case 'skipped':
        stat.skipped += 1;
        break;
      case 'degraded':
        stat.degraded += 1;
        if (event.code !== undefined && event.code.length > 0) stat.lastDegradedReason = event.code;
        break;
      default:
        break;
    }
    if (typeof event.latencyMs === 'number' && Number.isFinite(event.latencyMs) && event.latencyMs >= 0) {
      const rounded = Math.round(event.latencyMs);
      stat.totalLatencyMs += rounded;
      stat.lastLatencyMs = rounded;
    }
    if (typeof event.totalTokens === 'number' && Number.isFinite(event.totalTokens) && event.totalTokens >= 0) {
      stat.totalTokens += Math.round(event.totalTokens);
    }
  }

  async acquire(kind: ExternalInferenceKind, options: ExternalInferenceAcquireOptions = {}): Promise<() => void> {
    const limit = this.readMaxConcurrency();
    this.configuredMaxConcurrency = limit;
    if (options.signal?.aborted === true) {
      throw new ExternalInferenceConcurrencyError('external-inference-aborted', 'external call was aborted before acquiring a concurrency slot');
    }
    if (this.activeTotal < limit) {
      this.activeTotal += 1;
      this.stats[kind].active += 1;
      return this.makeRelease(kind);
    }
    return await new Promise<() => void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const waiter: Waiter = {
        kind,
        resolve,
        reject,
        cleanup: () => {
          if (timer !== undefined) clearTimeout(timer);
          if (onAbort !== undefined && options.signal !== undefined) options.signal.removeEventListener('abort', onAbort);
        },
      };
      const abort = (): void => {
        this.removeWaiter(waiter);
        waiter.cleanup();
        reject(new ExternalInferenceConcurrencyError('external-inference-aborted', 'external call was aborted while waiting for a concurrency slot'));
      };
      if (options.signal !== undefined) {
        onAbort = abort;
        options.signal.addEventListener('abort', onAbort, { once: true });
        if (options.signal.aborted) { abort(); return; }
      }
      if (options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          this.removeWaiter(waiter);
          waiter.cleanup();
          reject(new ExternalInferenceConcurrencyError('external-inference-concurrency-timeout', 'external call timed out waiting for a concurrency slot'));
        }, options.timeoutMs);
      }
      this.waiters.push(waiter);
    });
  }

  private removeWaiter(waiter: Waiter): void {
    const index = this.waiters.indexOf(waiter);
    if (index >= 0) this.waiters.splice(index, 1);
  }

  private makeRelease(kind: ExternalInferenceKind): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeTotal = Math.max(0, this.activeTotal - 1);
      this.stats[kind].active = Math.max(0, this.stats[kind].active - 1);
      this.grantNext();
    };
  }

  private grantNext(): void {
    const limit = this.readMaxConcurrency();
    this.configuredMaxConcurrency = limit;
    while (this.activeTotal < limit && this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      if (waiter === undefined) break;
      waiter.cleanup();
      this.activeTotal += 1;
      this.stats[waiter.kind].active += 1;
      waiter.resolve(this.makeRelease(waiter.kind));
    }
  }

  status(): ExternalInferenceStatus {
    this.configuredMaxConcurrency = this.readMaxConcurrency();
    return {
      maxConcurrency: this.configuredMaxConcurrency,
      active: this.activeTotal,
      queued: this.waiters.length,
      operations: {
        embedding: snapshot(this.stats.embedding),
        rerank: snapshot(this.stats.rerank),
        llm: snapshot(this.stats.llm),
        decision: snapshot(this.stats.decision),
      },
    };
  }
}

export function safeRecord(monitor: ExternalInferenceMonitorLike | undefined, event: ExternalInferenceEvent): void {
  if (monitor === undefined) return;
  try { monitor.record(event); } catch { /* observability failure never affects the call */ }
}

export async function acquireExternalSlot(
  monitor: ExternalInferenceMonitorLike | undefined,
  kind: ExternalInferenceKind,
  options: ExternalInferenceAcquireOptions = {},
): Promise<() => void> {
  if (monitor === undefined) return () => {};
  return await monitor.acquire(kind, options);
}
