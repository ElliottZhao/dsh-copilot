/** SiliconFlow embedding adapter plus host credential and per-scope external-inference gates. */
import { containsSecretLikeText } from './secrets.ts';
import type { MemoryEmbeddingProvider, ResolvedMemoryConfig } from './contracts.ts';
import {
  acquireExternalSlot,
  ExternalInferenceConcurrencyError,
  safeRecord,
  type ExternalInferenceMonitorLike,
} from './external-inference.ts';

export const SILICONFLOW_CREDENTIAL_REF = 'SILICONFLOW_API_KEY';
export const SILICONFLOW_PROVIDER_NAME = 'siliconflow';
export const DEFAULT_EMBEDDING_MODEL = 'BAAI/bge-m3';
export const DEFAULT_EMBEDDING_DIMENSION = 1024;
export const DEFAULT_EMBEDDING_ENDPOINT = 'https://api.siliconflow.cn';
export const DEFAULT_EMBEDDING_TIMEOUT_MS = 8000;
export const DEFAULT_EMBEDDING_MAX_RETRIES = 2;
export const MAX_EMBEDDING_BATCH_SIZE = 32;

const EMBEDDING_MODEL_PATTERN = /^[A-Za-z0-9._:/@+-]{1,200}$/;
const SCOPE_TYPES = ['user', 'project', 'session', 'task'] as const;
const CREDENTIAL_HEADER_PATTERN = /^[\x21-\x7e]+$/;

export type EmbeddingFailureCode =
  | 'embedding-disabled'
  | 'embedding-no-credential'
  | 'embedding-invalid-credential'
  | 'embedding-credential-error'
  | 'embedding-blocked-secret'
  | 'embedding-invalid-input'
  | 'embedding-timeout'
  | 'embedding-aborted'
  | 'embedding-network-error'
  | 'embedding-invalid-response'
  | `embedding-http-${number}`;

/** Sanitized adapter failure: the message never contains request text, credentials, URLs or response bodies. */
export class EmbeddingRequestError extends Error {
  readonly code: EmbeddingFailureCode;
  readonly retryable: boolean;
  constructor(code: EmbeddingFailureCode, retryable: boolean) {
    super(`SiliconFlow embedding failed (${code})`);
    this.name = 'EmbeddingRequestError';
    this.code = code;
    this.retryable = retryable;
  }
}

export interface EmbeddingTextContext {
  readonly scopeType?: string | undefined;
  readonly scopeId?: string | undefined;
}

export function normalizeEmbeddingModel(value: unknown): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (EMBEDDING_MODEL_PATTERN.test(trimmed)) return trimmed;
  }
  return DEFAULT_EMBEDDING_MODEL;
}

export function normalizeEmbeddingEndpoint(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_EMBEDDING_ENDPOINT;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 2000) return DEFAULT_EMBEDDING_ENDPOINT;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return DEFAULT_EMBEDDING_ENDPOINT;
    if (url.username !== '' || url.password !== '') return DEFAULT_EMBEDDING_ENDPOINT;
    url.search = '';
    url.hash = '';
    return url.toString().replace(/\/+$/u, '');
  } catch {
    return DEFAULT_EMBEDDING_ENDPOINT;
  }
}

export function normalizeExternalInferenceOffScopes(value: unknown): readonly string[] {
  const entries = typeof value === 'string' ? [value] : Array.isArray(value) ? value : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0 || trimmed.length > 220) continue;
    const separator = trimmed.indexOf(':');
    const type = separator === -1 ? trimmed : trimmed.slice(0, separator);
    if (!(SCOPE_TYPES as readonly string[]).includes(type)) continue;
    if (separator !== -1 && trimmed.slice(separator + 1).trim().length === 0) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 200) break;
  }
  return out;
}

/** Resolve a configured base endpoint to the fixed /v1/embeddings path form. */
export function embeddingRequestUrl(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/u, '');
  if (/\/v1\/embeddings$/u.test(trimmed)) return trimmed;
  if (/\/v1$/u.test(trimmed)) return `${trimmed}/embeddings`;
  return `${trimmed}/v1/embeddings`;
}

/** Immutable per-embedding-operation view of external-inference policy. */
interface EmbeddingOperationSettings {
  readonly enabled: boolean;
  readonly model: string;
  readonly dimension: number;
  readonly endpoint: string;
  readonly timeoutMs: number;
  readonly maxInputChars: number;
  readonly batchSize: number;
  readonly maxRetries: number;
  readonly externalInference: boolean;
  readonly offScopes: readonly string[];
}

function operationSettings(config: ResolvedMemoryConfig): EmbeddingOperationSettings {
  return {
    enabled: config.embeddingEnabled,
    model: normalizeEmbeddingModel(config.embeddingModel),
    dimension: config.embeddingDimension,
    endpoint: normalizeEmbeddingEndpoint(config.embeddingEndpoint),
    timeoutMs: Math.max(1, config.embeddingTimeoutMs),
    maxInputChars: Math.max(1, config.embeddingMaxInputChars),
    batchSize: Math.max(1, Math.min(MAX_EMBEDDING_BATCH_SIZE, config.embeddingBatchSize)),
    maxRetries: Math.max(0, Math.min(10, config.embeddingMaxRetries)),
    externalInference: config.externalInference,
    offScopes: config.externalInferenceOffScopes,
  };
}

function scopeBlocked(settings: Pick<EmbeddingOperationSettings, 'externalInference' | 'offScopes'>, scopeType: string | undefined, scopeId: string | undefined): boolean {
  if (!settings.externalInference) return true;
  if (scopeType === undefined) return false;
  for (const entry of settings.offScopes) {
    if (entry === scopeType) return true;
    if (scopeId !== undefined && entry === `${scopeType}:${scopeId}`) return true;
  }
  return false;
}

export interface SiliconFlowEmbeddingDependencies {
  readonly getConfig: () => ResolvedMemoryConfig;
  readonly resolveCredential: (ref: string) => Promise<string | undefined>;
  readonly fetch?: ((input: string, init: RequestInit) => Promise<Response>) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly monitor?: ExternalInferenceMonitorLike | undefined;
}

/**
 * External embedding provider backed by SiliconFlow's native /v1/embeddings protocol.
 * The credential reference is resolved again for every embed operation and never stored on the provider;
 * secrets, disabled scopes and credential-shaped text are blocked before any request is attempted.
 */
export class SiliconFlowEmbeddingProvider implements MemoryEmbeddingProvider {
  private readonly deps: SiliconFlowEmbeddingDependencies;

  constructor(deps: SiliconFlowEmbeddingDependencies) {
    this.deps = deps;
  }

  get model(): string { return normalizeEmbeddingModel(this.deps.getConfig().embeddingModel); }
  get dimension(): number { return this.deps.getConfig().embeddingDimension; }
  get batchSize(): number { return Math.max(1, Math.min(MAX_EMBEDDING_BATCH_SIZE, this.deps.getConfig().embeddingBatchSize)); }

  /** Whether one document snippet may leave the host for the given commitment scope. */
  allowsText(text: string, context?: EmbeddingTextContext): boolean {
    const settings = operationSettings(this.deps.getConfig());
    if (!settings.enabled || !settings.externalInference) return false;
    if (scopeBlocked(settings, context?.scopeType, context?.scopeId)) return false;
    if (containsSecretLikeText(text)) return false;
    return true;
  }

  /** Whether a query embedding is allowed for the search's target scope set. */
  allowsQuery(scopeKeys: readonly string[] | undefined, scopeType: string | undefined): boolean {
    const settings = operationSettings(this.deps.getConfig());
    if (!settings.enabled || !settings.externalInference) return false;
    const off = settings.offScopes;
    if (off.length === 0) return true;
    if (scopeKeys !== undefined) {
      if (scopeKeys.length === 0) return false;
      for (const key of scopeKeys) {
        const separator = key.indexOf(':');
        const type = separator === -1 ? key : key.slice(0, separator);
        if (off.includes(key) || off.includes(type)) return false;
      }
      return true;
    }
    if (scopeType !== undefined) {
      return !off.some((entry) => entry === scopeType || entry.startsWith(`${scopeType}:`));
    }
    return false;
  }

  async embed(texts: readonly string[], options: { readonly signal?: AbortSignal | undefined } = {}): Promise<readonly (readonly number[])[]> {
    const monitor = this.deps.monitor;
    if (!Array.isArray(texts)) throw new EmbeddingRequestError('embedding-invalid-input', false);
    if (texts.length === 0) return [];
    const settings = operationSettings(this.deps.getConfig());
    if (!settings.enabled || !settings.externalInference) {
      safeRecord(monitor, { kind: 'embedding', outcome: 'skipped', code: 'embedding-disabled' });
      throw new EmbeddingRequestError('embedding-disabled', false);
    }
    if (options.signal?.aborted === true) throw new EmbeddingRequestError('embedding-aborted', false);
    const outerSignal = options.signal;
    for (const text of texts) {
      if (typeof text !== 'string') throw new EmbeddingRequestError('embedding-invalid-input', false);
      if (containsSecretLikeText(text)) {
        safeRecord(monitor, { kind: 'embedding', outcome: 'skipped', code: 'embedding-blocked-secret' });
        throw new EmbeddingRequestError('embedding-blocked-secret', false);
      }
    }
    let key: string;
    try {
      key = await this.resolveKey();
    } catch (error) {
      if (error instanceof EmbeddingRequestError) safeRecord(monitor, { kind: 'embedding', outcome: 'skipped', code: error.code });
      throw error;
    }
    const url = embeddingRequestUrl(settings.endpoint);
    const results: (readonly number[])[] = [];
    for (let start = 0; start < texts.length; start += settings.batchSize) {
      if (aborted(outerSignal)) throw new EmbeddingRequestError('embedding-aborted', false);
      const batch = texts.slice(start, start + settings.batchSize)
        .map((text) => boundedEmbeddingText(text, settings.maxInputChars));
      const vectors = await this.embedBatch(url, key, batch, settings, outerSignal);
      results.push(...vectors);
    }
    return results;
  }

  private async resolveKey(): Promise<string> {
    let value: string | undefined;
    try {
      value = await this.deps.resolveCredential(SILICONFLOW_CREDENTIAL_REF);
    } catch {
      throw new EmbeddingRequestError('embedding-credential-error', false);
    }
    if (typeof value !== 'string') throw new EmbeddingRequestError('embedding-no-credential', false);
    const key = value.trim();
    if (key.length === 0) throw new EmbeddingRequestError('embedding-no-credential', false);
    if (!CREDENTIAL_HEADER_PATTERN.test(key)) throw new EmbeddingRequestError('embedding-invalid-credential', false);
    return key;
  }

  private async embedBatch(url: string, key: string, batch: readonly string[], settings: EmbeddingOperationSettings, outerSignal?: AbortSignal): Promise<(readonly number[])[]> {
    for (let attempt = 0; attempt <= settings.maxRetries; attempt += 1) {
      if (aborted(outerSignal)) throw new EmbeddingRequestError('embedding-aborted', false);
      try {
        return await this.requestOnce(url, key, batch, settings, outerSignal);
      } catch (error) {
        const failure = error instanceof EmbeddingRequestError
          ? error : new EmbeddingRequestError('embedding-network-error', true);
        if (!failure.retryable || attempt >= settings.maxRetries || aborted(outerSignal)) throw failure;
        const delay = Math.min(1000, 100 * 2 ** attempt);
        try {
          if (this.deps.sleep !== undefined) await this.deps.sleep(delay);
          else await new Promise<void>((resolve) => { setTimeout(resolve, delay); });
        } catch { /* a failing sleep never leaks request material */ }
      }
    }
    throw new EmbeddingRequestError('embedding-network-error', true);
  }

  private async requestOnce(url: string, key: string, batch: readonly string[], settings: EmbeddingOperationSettings, outerSignal?: AbortSignal): Promise<(readonly number[])[]> {
    const monitor = this.deps.monitor;
    const startedAt = Date.now();
    let release: (() => void) | undefined;
    try {
      release = await acquireExternalSlot(monitor, 'embedding', {
        ...(outerSignal === undefined ? {} : { signal: outerSignal }),
        timeoutMs: settings.timeoutMs,
      });
    } catch (error) {
      if (error instanceof ExternalInferenceConcurrencyError) {
        if (error.code === 'external-inference-aborted') throw new EmbeddingRequestError('embedding-aborted', false);
        safeRecord(monitor, { kind: 'embedding', outcome: 'timeout', code: 'embedding-timeout', latencyMs: Date.now() - startedAt });
        throw new EmbeddingRequestError('embedding-timeout', true);
      }
      throw new EmbeddingRequestError('embedding-network-error', true);
    }
    const remaining = settings.timeoutMs - (Date.now() - startedAt);
    if (remaining <= 0) {
      try { release(); } finally { /* released once */ }
      throw new EmbeddingRequestError('embedding-timeout', true);
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onOuterAbort: (() => void) | undefined;
    let timedOut = false;
    let abortedByOuter = false;
    const fetchImpl = this.deps.fetch ?? ((input: string, init: RequestInit) => globalThis.fetch(input, init));
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          try { controller.abort(); } catch { /* ignore */ }
          reject(new EmbeddingRequestError('embedding-timeout', true));
        }, remaining);
      });
      let abort: Promise<never> | undefined;
      if (outerSignal !== undefined) {
        abort = new Promise<never>((_resolve, reject) => {
          onOuterAbort = () => {
            abortedByOuter = true;
            try { controller.abort(); } catch { /* ignore */ }
            reject(new EmbeddingRequestError('embedding-aborted', false));
          };
          if (outerSignal.aborted) onOuterAbort();
          else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
        });
      }
      const races: Promise<never>[] = [timeout];
      if (abort !== undefined) races.push(abort);
      const response = await Promise.race([
        fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
          body: JSON.stringify({ model: settings.model, input: batch }),
          signal: controller.signal,
        }),
        ...races,
      ]);
      if (response === null || typeof response !== 'object' || typeof response.ok !== 'boolean') {
        throw new EmbeddingRequestError('embedding-invalid-response', false);
      }
      if (!response.ok) {
        const status = typeof response.status === 'number' ? response.status : 0;
        try { await response.body?.cancel?.(); } catch { /* best effort drain */ }
        const retryable = status === 408 || status === 429 || status >= 500;
        throw new EmbeddingRequestError(`embedding-http-${status}`, retryable);
      }
      let payload: unknown;
      try {
        payload = await Promise.race([response.json(), ...races]);
      } catch (error) {
        if (error instanceof EmbeddingRequestError) throw error;
        throw new EmbeddingRequestError('embedding-invalid-response', false);
      }
      const vectors = validateEmbeddingPayload(payload, batch.length, settings.dimension);
      safeRecord(monitor, {
        kind: 'embedding', outcome: 'success', latencyMs: Date.now() - startedAt,
        ...(embeddingUsageTotalTokens(payload) === undefined ? {} : { totalTokens: embeddingUsageTotalTokens(payload) as number }),
      });
      return vectors;
    } catch (error) {
      let failure: EmbeddingRequestError;
      if (error instanceof EmbeddingRequestError) failure = error;
      else if (timedOut) failure = new EmbeddingRequestError('embedding-timeout', true);
      else if (abortedByOuter || aborted(outerSignal)) failure = new EmbeddingRequestError('embedding-aborted', false);
      else failure = new EmbeddingRequestError('embedding-network-error', true);
      safeRecord(monitor, {
        kind: 'embedding',
        outcome: failure.code === 'embedding-timeout' ? 'timeout' : 'failure',
        code: failure.code,
        latencyMs: Date.now() - startedAt,
      });
      throw failure;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onOuterAbort !== undefined && outerSignal !== undefined) outerSignal.removeEventListener('abort', onOuterAbort);
      try { release?.(); } catch { /* release is best effort */ }
    }
  }
}

function boundedEmbeddingText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return Array.from(text).slice(0, limit).join('');
}

function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function embeddingUsageTotalTokens(payload: unknown): number | undefined {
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

function validateEmbeddingPayload(payload: unknown, expectedCount: number, dimension: number): (readonly number[])[] {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new EmbeddingRequestError('embedding-invalid-response', false);
  }
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data) || data.length !== expectedCount) {
    throw new EmbeddingRequestError('embedding-invalid-response', false);
  }
  const ordered: ((readonly number[]) | undefined)[] = new Array(expectedCount).fill(undefined);
  const seen = new Set<number>();
  for (let position = 0; position < data.length; position += 1) {
    const item = data[position] as { index?: unknown; embedding?: unknown } | null;
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new EmbeddingRequestError('embedding-invalid-response', false);
    }
    const index = item.index === undefined ? position : item.index;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= expectedCount || seen.has(index)) {
      throw new EmbeddingRequestError('embedding-invalid-response', false);
    }
    const embedding = item.embedding;
    if (!Array.isArray(embedding) || embedding.length !== dimension) {
      throw new EmbeddingRequestError('embedding-invalid-response', false);
    }
    for (const value of embedding) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new EmbeddingRequestError('embedding-invalid-response', false);
      }
    }
    seen.add(index);
    ordered[index] = embedding as readonly number[];
  }
  if (seen.size !== expectedCount || ordered.some((vector) => vector === undefined)) {
    throw new EmbeddingRequestError('embedding-invalid-response', false);
  }
  return ordered as (readonly number[])[];
}

/** Minimal host credentials seam (`ctx.credentials`); only non-secret facts and per-operation resolution are used. */
export interface HostCredentialService {
  resolve?(ref: string): Promise<{ readonly value?: unknown } | undefined>;
  describe?(ref: string): Promise<{ readonly configured?: unknown } | undefined>;
}

export interface ExternalEmbeddingServiceTarget {
  setEmbeddingProvider(provider: MemoryEmbeddingProvider | undefined): Promise<unknown>;
}

export interface ExternalEmbeddingRuntimeDependencies {
  readonly service: ExternalEmbeddingServiceTarget;
  readonly getConfig: () => ResolvedMemoryConfig;
  readonly getCredentials: () => HostCredentialService | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly fetch?: ((input: string, init: RequestInit) => Promise<Response>) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly monitor?: ExternalInferenceMonitorLike | undefined;
}

/**
 * Host wiring between the non-sensitive config, the optional credentials service and MemoryService.
 * Availability checks use describe() (never the secret); every real embed operation resolves the ref again.
 * refresh() is serialized and never throws, so credential/config events cannot reject Host listeners.
 */
export class ExternalEmbeddingRuntime {
  private readonly deps: ExternalEmbeddingRuntimeDependencies;
  private pending: Promise<void> = Promise.resolve();
  private active = false;
  private disposed = false;

  constructor(deps: ExternalEmbeddingRuntimeDependencies) {
    this.deps = deps;
  }

  /** Reconcile the registered provider with the current config and credential availability. */
  refresh(): Promise<void> {
    const run = this.pending.then(() => this.apply(), () => this.apply());
    this.pending = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Wait for all refreshes started so far (including event-triggered ones). */
  idle(): Promise<void> {
    return this.pending;
  }

  dispose(): void {
    this.disposed = true;
  }

  private async apply(): Promise<void> {
    if (this.disposed) return;
    const config = this.deps.getConfig();
    if (!config.embeddingEnabled || !config.externalInference) {
      await this.deactivate();
      return;
    }
    let available = false;
    try {
      available = await this.credentialAvailable();
    } catch {
      available = false;
    }
    if (this.disposed) return;
    if (!available) {
      await this.deactivate();
      return;
    }
    const provider = new SiliconFlowEmbeddingProvider({
      getConfig: this.deps.getConfig,
      resolveCredential: (ref) => this.resolveCredential(ref),
      ...(this.deps.fetch === undefined ? {} : { fetch: this.deps.fetch }),
      ...(this.deps.sleep === undefined ? {} : { sleep: this.deps.sleep }),
      ...(this.deps.monitor === undefined ? {} : { monitor: this.deps.monitor }),
    });
    try {
      await this.deps.service.setEmbeddingProvider(provider);
      this.active = true;
    } catch {
      this.active = false;
    }
  }

  private async deactivate(): Promise<void> {
    if (!this.active) return;
    this.active = false;
    try {
      await this.deps.service.setEmbeddingProvider(undefined);
    } catch { /* provider withdrawal is best effort */ }
  }

  private async credentialAvailable(): Promise<boolean> {
    const ref = SILICONFLOW_CREDENTIAL_REF;
    const service = this.deps.getCredentials();
    if (service !== undefined) {
      if (typeof service.describe !== 'function') return false;
      const info = await service.describe(ref);
      return info !== null && typeof info === 'object' && info.configured === true;
    }
    const env = this.deps.env ?? process.env;
    const value = env[ref];
    return typeof value === 'string' && value.trim().length > 0;
  }

  private async resolveCredential(ref: string): Promise<string | undefined> {
    const service = this.deps.getCredentials();
    if (service !== undefined) {
      if (typeof service.resolve !== 'function') return undefined;
      const resolved = await service.resolve(ref);
      if (resolved === null || typeof resolved !== 'object') return undefined;
      const value: unknown = resolved.value;
      return typeof value === 'string' && value.length > 0 ? value : undefined;
    }
    const env = this.deps.env ?? process.env;
    const value = env[ref];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  }
}
