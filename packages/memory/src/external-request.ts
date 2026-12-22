/** Shared SiliconFlow credential, timeout, abort, retry and usage plumbing for external providers. */
import type { ResolvedMemoryConfig } from './contracts.ts';
import {
  acquireExternalSlot,
  ExternalInferenceConcurrencyError,
  safeRecord,
  type ExternalInferenceMonitorLike,
} from './external-inference.ts';

export const SILICONFLOW_CREDENTIAL_REF = 'SILICONFLOW_API_KEY';
const CREDENTIAL_HEADER_PATTERN = /^[\x21-\x7e]+$/;
const MODEL_PATTERN = /^[A-Za-z0-9._:/@+-]{1,200}$/;

export type ExternalRequestKind = 'embedding' | 'rerank' | 'decision';

/** Content-free cost event for an external provider call (embedding/rerank adapters). */
export interface ExternalProviderCostEvent {
  readonly purpose: 'embedding' | 'rerank';
  readonly provider: string;
  readonly model: string;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
  readonly latencyMs: number;
  readonly outcome: 'success' | 'failure' | 'timeout' | 'skipped' | 'degraded';
  readonly errorCode: string | null;
}
export type ExternalProviderCostSink = (event: ExternalProviderCostEvent) => void;

export interface ExternalTokenUsage {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
}

/** Common shape of the protocol-specific request errors; messages stay stable and content-free. */
export interface ExternalRequestFailure extends Error {
  readonly code: string;
  readonly retryable: boolean;
}

export class ExternalRequestError<Code extends string = string> extends Error implements ExternalRequestFailure {
  readonly code: Code;
  readonly retryable: boolean;
  constructor(providerLabel: string, code: Code, retryable: boolean) {
    super(`${providerLabel} failed (${code})`);
    this.name = 'ExternalRequestError';
    this.code = code;
    this.retryable = retryable;
  }
}

export type ExternalFailureFactory<E extends ExternalRequestFailure> = (code: string, retryable: boolean) => E;

export interface SiliconFlowProviderDependencies {
  readonly getConfig: () => ResolvedMemoryConfig;
  readonly resolveCredential: (ref: string) => Promise<string | undefined>;
  readonly fetch?: ((input: string, init: RequestInit) => Promise<Response>) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly monitor?: ExternalInferenceMonitorLike | undefined;
  readonly onCost?: ExternalProviderCostSink | undefined;
}

export function normalizeExternalModel(value: unknown, fallback: string): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (MODEL_PATTERN.test(trimmed)) return trimmed;
  }
  return fallback;
}

export function normalizeExternalEndpoint(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 2000) return fallback;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return fallback;
    if (url.username !== '' || url.password !== '') return fallback;
    url.search = '';
    url.hash = '';
    return url.toString().replace(/\/+$/u, '');
  } catch {
    return fallback;
  }
}

export function boundedExternalText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return Array.from(text).slice(0, limit).join('');
}

export function signalIsAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** Read token usage from the shared SiliconFlow response shapes without retaining any response content. */
export function usageTotalTokens(payload: unknown): number | undefined {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const usage = (payload as { usage?: unknown }).usage;
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return undefined;
  const record = usage as Record<string, unknown>;
  for (const key of ['total_tokens', 'totalTokens', 'prompt_tokens', 'promptTokens']) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  }
  return undefined;
}

/** Read content-free token usage from provider responses; missing fields stay null, never fabricated zero. */
export function readExternalTokenUsage(payload: unknown): ExternalTokenUsage {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return { inputTokens: null, outputTokens: null, totalTokens: null };
  }
  const usage = (payload as { usage?: unknown }).usage;
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) {
    return { inputTokens: null, outputTokens: null, totalTokens: null };
  }
  const record = usage as Record<string, unknown>;
  const read = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
  const inputTokens = read(record.input_tokens ?? record.inputTokens ?? record.prompt_tokens ?? record.promptTokens);
  const outputTokens = read(record.output_tokens ?? record.outputTokens ?? record.completion_tokens ?? record.completionTokens);
  const explicitTotal = read(record.total_tokens ?? record.totalTokens);
  const totalTokens = explicitTotal ?? (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null);
  return { inputTokens, outputTokens, totalTokens };
}

export interface SiliconFlowCredentialOptions<E extends ExternalRequestFailure> {
  readonly resolveCredential: (ref: string) => Promise<string | undefined>;
  readonly failure: ExternalFailureFactory<E>;
  readonly credentialErrorCode: string;
  readonly noCredentialCode: string;
  readonly invalidCredentialCode: string;
}

/** Resolve and validate the bearer key per operation; never include key material or resolver errors in failures. */
export async function resolveSiliconFlowCredential<E extends ExternalRequestFailure>(options: SiliconFlowCredentialOptions<E>): Promise<string> {
  let value: string | undefined;
  try {
    value = await options.resolveCredential(SILICONFLOW_CREDENTIAL_REF);
  } catch {
    throw options.failure(options.credentialErrorCode, false);
  }
  if (typeof value !== 'string') throw options.failure(options.noCredentialCode, false);
  const key = value.trim();
  if (key.length === 0) throw options.failure(options.noCredentialCode, false);
  if (!CREDENTIAL_HEADER_PATTERN.test(key)) throw options.failure(options.invalidCredentialCode, false);
  return key;
}

export interface ExternalRequestPolicy<E extends ExternalRequestFailure> {
  readonly kind: ExternalRequestKind;
  readonly failure: ExternalFailureFactory<E>;
  readonly timeoutCode: string;
  readonly abortedCode: string;
  readonly networkErrorCode: string;
  readonly invalidResponseCode: string;
  readonly httpErrorCode: (status: number) => string;
  /** Embedding deadlines include concurrency-queue wait; rerank starts its per-attempt timer after acquiring a slot. */
  readonly timeoutIncludesQueueWait: boolean;
  /** Embedding rejects immediately on outer abort; rerank only aborts its fetch controller. */
  readonly rejectOnAbort: boolean;
}

export interface ExternalRequestOptions<E extends ExternalRequestFailure, TResult> extends ExternalRequestPolicy<E> {
  readonly url: string;
  readonly apiKey: string;
  readonly body: unknown;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
  readonly fetch?: ((input: string, init: RequestInit) => Promise<Response>) | undefined;
  readonly monitor?: ExternalInferenceMonitorLike | undefined;
  readonly parse: (payload: unknown) => TResult;
}

/**
 * One concurrency-limited SiliconFlow POST attempt: bearer auth, timeout/abort handling, HTTP retry classification,
 * best-effort slot release and content-free success/failure metrics. Payload parsing remains protocol-specific.
 */
export async function performExternalRequest<E extends ExternalRequestFailure, TResult>(options: ExternalRequestOptions<E, TResult>): Promise<TResult> {
  const monitor = options.monitor;
  const kind = options.kind;
  const failure = options.failure;
  const startedAt = Date.now();
  let release: (() => void) | undefined;
  try {
    release = await acquireExternalSlot(monitor, kind, {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      timeoutMs: options.timeoutMs,
    });
  } catch (error) {
    if (error instanceof ExternalInferenceConcurrencyError) {
      if (error.code === 'external-inference-aborted') throw failure(options.abortedCode, false);
      safeRecord(monitor, { kind, outcome: 'timeout', code: options.timeoutCode, latencyMs: Date.now() - startedAt });
      throw failure(options.timeoutCode, true);
    }
    throw failure(options.networkErrorCode, true);
  }
  let attemptTimeoutMs = options.timeoutMs;
  if (options.timeoutIncludesQueueWait) {
    const remaining = options.timeoutMs - (Date.now() - startedAt);
    if (remaining <= 0) {
      try { release(); } finally { /* released once */ }
      throw failure(options.timeoutCode, true);
    }
    attemptTimeoutMs = remaining;
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onOuterAbort: (() => void) | undefined;
  let timedOut = false;
  let abortedByOuter = false;
  const fetchImpl = options.fetch ?? ((input: string, init: RequestInit) => globalThis.fetch(input, init));
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        try { controller.abort(); } catch { /* ignore */ }
        reject(failure(options.timeoutCode, true));
      }, options.timeoutIncludesQueueWait ? attemptTimeoutMs : Math.max(1, attemptTimeoutMs));
    });
    let abort: Promise<never> | undefined;
    let rejectAbort: ((error: E) => void) | undefined;
    if (options.rejectOnAbort && options.signal !== undefined) {
      abort = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
    }
    if (options.signal !== undefined) {
      const outerSignal = options.signal;
      onOuterAbort = () => {
        abortedByOuter = true;
        try { controller.abort(); } catch { /* ignore */ }
        if (rejectAbort !== undefined) rejectAbort(failure(options.abortedCode, false));
      };
      if (outerSignal.aborted) onOuterAbort();
      else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
    const races: Promise<never>[] = [timeout];
    if (abort !== undefined) races.push(abort);
    const response = await Promise.race([
      fetchImpl(options.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${options.apiKey}` },
        body: JSON.stringify(options.body),
        signal: controller.signal,
      }),
      ...races,
    ]);
    if (response === null || typeof response !== 'object' || typeof response.ok !== 'boolean') {
      throw failure(options.invalidResponseCode, false);
    }
    if (!response.ok) {
      const status = typeof response.status === 'number' ? response.status : 0;
      try { await response.body?.cancel?.(); } catch { /* best effort drain */ }
      const retryable = status === 408 || status === 429 || status >= 500;
      throw failure(options.httpErrorCode(status), retryable);
    }
    let payload: unknown;
    try {
      payload = await Promise.race([response.json(), ...races]);
    } catch (error) {
      if (error instanceof ExternalRequestError) throw error;
      throw failure(options.invalidResponseCode, false);
    }
    const parsed = options.parse(payload);
    const totalTokens = usageTotalTokens(payload);
    safeRecord(monitor, {
      kind, outcome: 'success', latencyMs: Date.now() - startedAt,
      ...(totalTokens === undefined ? {} : { totalTokens }),
    });
    return parsed;
  } catch (error) {
    let requestError: E;
    if (error instanceof ExternalRequestError) requestError = error as E;
    else if (timer !== undefined && timedOut) requestError = failure(options.timeoutCode, true);
    else if (abortedByOuter || options.signal?.aborted === true) requestError = failure(options.abortedCode, false);
    else requestError = failure(options.networkErrorCode, true);
    safeRecord(monitor, {
      kind,
      outcome: requestError.code === options.timeoutCode ? 'timeout' : 'failure',
      code: requestError.code,
      latencyMs: Date.now() - startedAt,
    });
    throw requestError;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onOuterAbort !== undefined && options.signal !== undefined) options.signal.removeEventListener('abort', onOuterAbort);
    try { release?.(); } catch { /* release is best effort */ }
  }
}

export interface ExternalRetryOptions<E extends ExternalRequestFailure> {
  readonly maxRetries: number;
  readonly attemptTimeoutMs: number;
  /** When present, all attempts share this budget; otherwise each attempt gets the full per-attempt timeout. */
  readonly totalTimeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly failure: ExternalFailureFactory<E>;
  readonly abortedCode: string;
  readonly timeoutCode: string;
  readonly networkErrorCode: string;
}

/** Retry only protocol-classified retryable failures, with the original exponential backoff and optional total budget. */
export async function runExternalRequestWithRetries<T, E extends ExternalRequestFailure>(
  options: ExternalRetryOptions<E>,
  request: (attemptTimeoutMs: number) => Promise<T>,
): Promise<T> {
  const deadline = options.totalTimeoutMs === undefined ? undefined : Date.now() + options.totalTimeoutMs;
  for (let attempt = 0; attempt <= options.maxRetries; attempt += 1) {
    if (signalIsAborted(options.signal)) throw options.failure(options.abortedCode, false);
    let attemptTimeoutMs = options.attemptTimeoutMs;
    if (deadline !== undefined) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw options.failure(options.timeoutCode, true);
      attemptTimeoutMs = Math.min(attemptTimeoutMs, remaining);
    }
    try {
      return await request(attemptTimeoutMs);
    } catch (error) {
      const failure = error instanceof ExternalRequestError
        ? error as E
        : options.failure(options.networkErrorCode, true);
      if (!failure.retryable || attempt >= options.maxRetries || signalIsAborted(options.signal)
        || (deadline !== undefined && deadline - Date.now() <= 0)) {
        throw failure;
      }
      const delay = Math.min(1000, 100 * 2 ** attempt, deadline === undefined ? Infinity : Math.max(0, deadline - Date.now() - 10));
      try {
        if (options.sleep !== undefined) await options.sleep(delay);
        else await new Promise<void>((resolve) => { setTimeout(resolve, delay); });
      } catch { /* a failing sleep never leaks request material */ }
    }
  }
  throw options.failure(options.networkErrorCode, true);
}
