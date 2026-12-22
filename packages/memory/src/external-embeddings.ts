/** SiliconFlow embedding adapter plus protocol-specific validation and gates over shared request/runtime helpers. */
import { containsSecretLikeText } from './secrets.ts';
import type { MemoryEmbeddingProvider, ResolvedMemoryConfig } from './contracts.ts';
import {
  allowsExternalScope,
  safeRecord,
  type ExternalInferenceMonitorLike,
} from './external-inference.ts';
import {
  boundedExternalText,
  ExternalRequestError,
  normalizeExternalEndpoint,
  normalizeExternalModel,
  performExternalRequest,
  readExternalTokenUsage,
  resolveSiliconFlowCredential,
  runExternalRequestWithRetries,
  signalIsAborted,
  SILICONFLOW_CREDENTIAL_REF,
  type SiliconFlowProviderDependencies,
  type ExternalTokenUsage,
} from './external-request.ts';
import { ExternalProviderRuntime } from './external-runtime.ts';
import type { HostCredentialService } from './external-runtime.ts';
export { SILICONFLOW_CREDENTIAL_REF };
export type { HostCredentialService } from './external-runtime.ts';
export const SILICONFLOW_PROVIDER_NAME = 'siliconflow';
export const DEFAULT_EMBEDDING_MODEL = 'BAAI/bge-m3';
export const DEFAULT_EMBEDDING_DIMENSION = 1024;
export const DEFAULT_EMBEDDING_ENDPOINT = 'https://api.siliconflow.cn';
export const DEFAULT_EMBEDDING_TIMEOUT_MS = 8000;
export const DEFAULT_EMBEDDING_MAX_RETRIES = 2;
export const MAX_EMBEDDING_BATCH_SIZE = 32;

const SCOPE_TYPES = ['user', 'project', 'session', 'task'] as const;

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
export class EmbeddingRequestError extends ExternalRequestError<EmbeddingFailureCode> {
  constructor(code: EmbeddingFailureCode, retryable: boolean) {
    super('SiliconFlow embedding', code, retryable);
    this.name = 'EmbeddingRequestError';
  }
}

function embeddingFailure(code: string, retryable: boolean): EmbeddingRequestError {
  return new EmbeddingRequestError(code as EmbeddingFailureCode, retryable);
}

export interface EmbeddingTextContext {
  readonly scopeType?: string | undefined;
  readonly scopeId?: string | undefined;
}

export function normalizeEmbeddingModel(value: unknown): string {
  return normalizeExternalModel(value, DEFAULT_EMBEDDING_MODEL);
}

export function normalizeEmbeddingEndpoint(value: unknown): string {
  return normalizeExternalEndpoint(value, DEFAULT_EMBEDDING_ENDPOINT);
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
  const keys = scopeType === undefined ? undefined : [scopeId === undefined ? scopeType : `${scopeType}:${scopeId}`];
  return !allowsExternalScope({ externalInference: settings.externalInference, offScopes: settings.offScopes }, keys);
}

export interface SiliconFlowEmbeddingDependencies extends SiliconFlowProviderDependencies {}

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

  private emitCost(settings: Pick<EmbeddingOperationSettings, 'model'>, usage: ExternalTokenUsage, latencyMs: number, outcome: 'success' | 'failure' | 'timeout' | 'skipped', errorCode: string | null): void {
    if (this.deps.onCost === undefined) return;
    try {
      this.deps.onCost({
        purpose: 'embedding', provider: SILICONFLOW_PROVIDER_NAME, model: settings.model,
        inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens,
        latencyMs: Math.max(0, latencyMs), outcome, errorCode,
      });
    } catch { /* cost sink failure never affects embedding */ }
  }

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
    return allowsExternalScope({ externalInference: settings.externalInference, offScopes: settings.offScopes }, scopeKeys, scopeType);
  }

  async embed(texts: readonly string[], options: { readonly signal?: AbortSignal | undefined } = {}): Promise<readonly (readonly number[])[]> {
    const monitor = this.deps.monitor;
    const settings = operationSettings(this.deps.getConfig());
    const emptyUsage: ExternalTokenUsage = { inputTokens: null, outputTokens: null, totalTokens: null };
    const startedAt = Date.now();
    const emit = (usage: ExternalTokenUsage, outcome: 'success' | 'failure' | 'timeout' | 'skipped', errorCode: string | null): void =>
      this.emitCost(settings, usage, Date.now() - startedAt, outcome, errorCode);
    if (!Array.isArray(texts)) {
      emit(emptyUsage, 'skipped', 'embedding-invalid-input');
      throw new EmbeddingRequestError('embedding-invalid-input', false);
    }
    if (texts.length === 0) return [];
    if (!settings.enabled || !settings.externalInference) {
      safeRecord(monitor, { kind: 'embedding', outcome: 'skipped', code: 'embedding-disabled' });
      emit(emptyUsage, 'skipped', 'embedding-disabled');
      throw new EmbeddingRequestError('embedding-disabled', false);
    }
    if (options.signal?.aborted === true) {
      emit(emptyUsage, 'skipped', 'embedding-aborted');
      throw new EmbeddingRequestError('embedding-aborted', false);
    }
    const outerSignal = options.signal;
    for (const text of texts) {
      if (typeof text !== 'string') {
        emit(emptyUsage, 'skipped', 'embedding-invalid-input');
        throw new EmbeddingRequestError('embedding-invalid-input', false);
      }
      if (containsSecretLikeText(text)) {
        safeRecord(monitor, { kind: 'embedding', outcome: 'skipped', code: 'embedding-blocked-secret' });
        emit(emptyUsage, 'skipped', 'embedding-blocked-secret');
        throw new EmbeddingRequestError('embedding-blocked-secret', false);
      }
    }
    let key: string;
    try {
      key = await this.resolveKey();
    } catch (error) {
      if (error instanceof EmbeddingRequestError) safeRecord(monitor, { kind: 'embedding', outcome: 'skipped', code: error.code });
      emit(emptyUsage, 'skipped', error instanceof EmbeddingRequestError ? error.code : 'embedding-credential-error');
      throw error;
    }
    const url = embeddingRequestUrl(settings.endpoint);
    const results: (readonly number[])[] = [];
    for (let start = 0; start < texts.length; start += settings.batchSize) {
      if (signalIsAborted(outerSignal)) {
        emit(emptyUsage, 'skipped', 'embedding-aborted');
        throw new EmbeddingRequestError('embedding-aborted', false);
      }
      const batch = texts.slice(start, start + settings.batchSize)
        .map((text) => boundedExternalText(text, settings.maxInputChars));
      const batchStartedAt = Date.now();
      try {
        const { vectors, usage } = await this.embedBatch(url, key, batch, settings, outerSignal);
        results.push(...vectors);
        this.emitCost(settings, usage, Date.now() - batchStartedAt, 'success', null);
      } catch (error) {
        const code = error instanceof EmbeddingRequestError ? error.code : 'embedding-network-error';
        this.emitCost(settings, emptyUsage, Date.now() - batchStartedAt, code === 'embedding-timeout' ? 'timeout' : 'failure', code);
        throw error;
      }
    }
    return results;
  }

  private async resolveKey(): Promise<string> {
    return await resolveSiliconFlowCredential({
      resolveCredential: (ref) => this.deps.resolveCredential(ref),
      failure: embeddingFailure,
      credentialErrorCode: 'embedding-credential-error',
      noCredentialCode: 'embedding-no-credential',
      invalidCredentialCode: 'embedding-invalid-credential',
    });
  }

  private async embedBatch(url: string, key: string, batch: readonly string[], settings: EmbeddingOperationSettings, outerSignal?: AbortSignal): Promise<{ vectors: (readonly number[])[]; usage: ExternalTokenUsage }> {
    let usage: ExternalTokenUsage = { inputTokens: null, outputTokens: null, totalTokens: null };
    const vectors = await runExternalRequestWithRetries({
      maxRetries: settings.maxRetries,
      attemptTimeoutMs: settings.timeoutMs,
      ...(outerSignal === undefined ? {} : { signal: outerSignal }),
      ...(this.deps.sleep === undefined ? {} : { sleep: this.deps.sleep }),
      failure: embeddingFailure,
      abortedCode: 'embedding-aborted',
      timeoutCode: 'embedding-timeout',
      networkErrorCode: 'embedding-network-error',
    }, (timeoutMs) => performExternalRequest({
      kind: 'embedding',
      url,
      apiKey: key,
      body: { model: settings.model, input: batch },
      timeoutMs,
      ...(outerSignal === undefined ? {} : { signal: outerSignal }),
      ...(this.deps.fetch === undefined ? {} : { fetch: this.deps.fetch }),
      ...(this.deps.monitor === undefined ? {} : { monitor: this.deps.monitor }),
      failure: embeddingFailure,
      timeoutCode: 'embedding-timeout',
      abortedCode: 'embedding-aborted',
      networkErrorCode: 'embedding-network-error',
      invalidResponseCode: 'embedding-invalid-response',
      httpErrorCode: (status) => `embedding-http-${status}`,
      timeoutIncludesQueueWait: true,
      rejectOnAbort: true,
      parse: (payload) => {
        usage = readExternalTokenUsage(payload);
        return validateEmbeddingPayload(payload, batch.length, settings.dimension);
      },
    }));
    return { vectors, usage };
  }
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
  readonly onCost?: import('./external-request.ts').ExternalProviderCostSink | undefined;
}

/**
 * Host wiring between the non-sensitive config, the optional credentials service and MemoryService.
 * Shared reconciliation serializes refreshes, checks availability without reading the secret and never rejects Host listeners.
 */
export class ExternalEmbeddingRuntime extends ExternalProviderRuntime<SiliconFlowEmbeddingProvider> {
  constructor(deps: ExternalEmbeddingRuntimeDependencies) {
    super({
      getConfig: deps.getConfig,
      getCredentials: deps.getCredentials,
      env: deps.env,
      fetch: deps.fetch,
      sleep: deps.sleep,
      monitor: deps.monitor,
      onCost: deps.onCost,
      credentialRef: SILICONFLOW_CREDENTIAL_REF,
      isEnabled: (config) => config.embeddingEnabled && config.externalInference,
      createProvider: (providerDeps) => new SiliconFlowEmbeddingProvider(providerDeps),
      setProvider: (provider) => deps.service.setEmbeddingProvider(provider),
    });
  }
}
