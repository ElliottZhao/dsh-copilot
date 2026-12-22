/** SiliconFlow /v1/rerank adapter with explicit top_n, bounded payload and shared request/runtime plumbing. */
import { containsSecretLikeText } from './secrets.ts';
import type {
  MemoryRerankCandidate,
  MemoryRerankOptions,
  MemoryRerankProvider,
  MemoryRerankResult,
  ResolvedMemoryConfig,
} from './contracts.ts';
import {
  allowsExternalScope,
  safeRecord,
  type ExternalInferenceMonitorLike,
} from './external-inference.ts';
import {
  boundedExternalText,
  ExternalRequestError,
  performExternalRequest,
  resolveSiliconFlowCredential,
  runExternalRequestWithRetries,
  normalizeExternalEndpoint,
  normalizeExternalModel,
  readExternalTokenUsage,
  signalIsAborted,
  SILICONFLOW_CREDENTIAL_REF,
  type ExternalTokenUsage,
  type SiliconFlowProviderDependencies,
} from './external-request.ts';
import { ExternalProviderRuntime } from './external-runtime.ts';
import type { HostCredentialService } from './external-runtime.ts';

export const DEFAULT_RERANK_MODEL = 'BAAI/bge-reranker-v2-m3';
export const DEFAULT_RERANK_ENDPOINT = 'https://api.siliconflow.cn';
export const DEFAULT_RERANK_TIMEOUT_MS = 2_500;
export const DEFAULT_RERANK_MAX_RETRIES = 1;
export const DEFAULT_RERANK_MAX_CANDIDATES = 12;
export const DEFAULT_RERANK_MAX_DOCUMENT_CHARS = 500;
export const DEFAULT_RERANK_MAX_QUERY_CHARS = 500;

export function normalizeRerankModel(value: unknown): string {
  return normalizeExternalModel(value, DEFAULT_RERANK_MODEL);
}

export function normalizeRerankEndpoint(value: unknown): string {
  return normalizeExternalEndpoint(value, DEFAULT_RERANK_ENDPOINT);
}

/** Resolve a configured base endpoint to the fixed /v1/rerank path form. */
export function rerankRequestUrl(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/u, '');
  if (/\/v1\/rerank$/u.test(trimmed)) return trimmed;
  if (/\/v1$/u.test(trimmed)) return `${trimmed}/rerank`;
  return `${trimmed}/v1/rerank`;
}

export type RerankFailureCode =
  | 'rerank-disabled'
  | 'rerank-no-credential'
  | 'rerank-invalid-credential'
  | 'rerank-credential-error'
  | 'rerank-blocked-secret'
  | 'rerank-scope-blocked'
  | 'rerank-invalid-input'
  | 'rerank-timeout'
  | 'rerank-aborted'
  | 'rerank-network-error'
  | 'rerank-invalid-response'
  | `rerank-http-${number}`;

/** Sanitized rerank failure: never carries query text, candidate text, credentials or response bodies. */
export class RerankRequestError extends ExternalRequestError<RerankFailureCode> {
  constructor(code: RerankFailureCode, retryable: boolean) {
    super('SiliconFlow rerank', code, retryable);
    this.name = 'RerankRequestError';
  }
}

function rerankFailure(code: string, retryable: boolean): RerankRequestError {
  return new RerankRequestError(code as RerankFailureCode, retryable);
}

interface RerankOperationSettings {
  readonly enabled: boolean;
  readonly model: string;
  readonly endpoint: string;
  readonly timeoutMs: number;
  readonly maxRetries: number;
  readonly maxCandidates: number;
  readonly maxDocumentChars: number;
  readonly maxQueryChars: number;
  readonly externalInference: boolean;
  readonly offScopes: readonly string[];
}

function operationSettings(config: ResolvedMemoryConfig): RerankOperationSettings {
  return {
    enabled: config.rerankEnabled,
    model: normalizeRerankModel(config.rerankModel),
    endpoint: normalizeRerankEndpoint(config.rerankEndpoint),
    timeoutMs: Math.max(1, config.rerankTimeoutMs),
    maxRetries: Math.max(0, Math.min(10, config.rerankMaxRetries)),
    maxCandidates: Math.max(1, Math.min(30, config.rerankMaxCandidates)),
    maxDocumentChars: Math.max(1, config.rerankMaxDocumentChars),
    maxQueryChars: Math.max(1, config.rerankMaxQueryChars),
    externalInference: config.externalInference,
    offScopes: config.externalInferenceOffScopes,
  };
}

function scopeBlocked(settings: Pick<RerankOperationSettings, 'externalInference' | 'offScopes'>, scopeType: string | undefined, scopeId: string | undefined): boolean {
  const keys = scopeType === undefined ? undefined : [scopeId === undefined ? scopeType : `${scopeType}:${scopeId}`];
  return !allowsExternalScope({ externalInference: settings.externalInference, offScopes: settings.offScopes }, keys);
}

export interface SiliconFlowRerankDependencies extends SiliconFlowProviderDependencies {}

interface RerankWireCandidate {
  readonly id: string;
  readonly text: string;
}

/**
 * External reranker using SiliconFlow's native /v1/rerank protocol. The credential reference is
 * resolved per operation; payload text is bounded, secret-like/off-scope text is blocked before fetch.
 */
export class SiliconFlowRerankProvider implements MemoryRerankProvider {
  private readonly deps: SiliconFlowRerankDependencies;

  constructor(deps: SiliconFlowRerankDependencies) {
    this.deps = deps;
  }

  get model(): string { return normalizeRerankModel(this.deps.getConfig().rerankModel); }

  private emitCost(settings: Pick<RerankOperationSettings, 'model'>, usage: ExternalTokenUsage, latencyMs: number, outcome: 'success' | 'failure' | 'timeout' | 'skipped', errorCode: string | null): void {
    if (this.deps.onCost === undefined) return;
    try {
      this.deps.onCost({
        purpose: 'rerank', provider: 'siliconflow', model: settings.model,
        inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens,
        latencyMs: Math.max(0, latencyMs), outcome, errorCode,
      });
    } catch { /* cost sink failure never affects rerank */ }
  }

  allowsText(text: string, context?: { readonly scopeType?: string | undefined; readonly scopeId?: string | undefined }): boolean {
    const settings = operationSettings(this.deps.getConfig());
    if (!settings.enabled || !settings.externalInference) return false;
    if (scopeBlocked(settings, context?.scopeType, context?.scopeId)) return false;
    if (containsSecretLikeText(text)) return false;
    return true;
  }

  allowsQuery(scopeKeys: readonly string[] | undefined, scopeType: string | undefined): boolean {
    const settings = operationSettings(this.deps.getConfig());
    if (!settings.enabled || !settings.externalInference) return false;
    return allowsExternalScope({ externalInference: settings.externalInference, offScopes: settings.offScopes }, scopeKeys, scopeType);
  }

  async rerank(query: string, candidates: readonly MemoryRerankCandidate[], options: MemoryRerankOptions = {}): Promise<readonly MemoryRerankResult[]> {
    const monitor = this.deps.monitor;
    const settings = operationSettings(this.deps.getConfig());
    const emptyUsage: ExternalTokenUsage = { inputTokens: null, outputTokens: null, totalTokens: null };
    const startedAt = Date.now();
    const emit = (usage: ExternalTokenUsage, outcome: 'success' | 'failure' | 'timeout' | 'skipped', errorCode: string | null): void =>
      this.emitCost(settings, usage, Date.now() - startedAt, outcome, errorCode);
    if (typeof query !== 'string') {
      emit(emptyUsage, 'skipped', 'rerank-invalid-input');
      throw new RerankRequestError('rerank-invalid-input', false);
    }
    if (!Array.isArray(candidates)) {
      emit(emptyUsage, 'skipped', 'rerank-invalid-input');
      throw new RerankRequestError('rerank-invalid-input', false);
    }
    if (!settings.enabled || !settings.externalInference) {
      safeRecord(monitor, { kind: 'rerank', outcome: 'skipped', code: 'rerank-disabled' });
      emit(emptyUsage, 'skipped', 'rerank-disabled');
      throw new RerankRequestError('rerank-disabled', false);
    }
    const outerSignal = options.signal;
    if (signalIsAborted(outerSignal)) {
      emit(emptyUsage, 'skipped', 'rerank-aborted');
      throw new RerankRequestError('rerank-aborted', false);
    }
    const normalizedQuery = query.trim();
    if (normalizedQuery.length === 0) {
      emit(emptyUsage, 'skipped', 'rerank-invalid-input');
      throw new RerankRequestError('rerank-invalid-input', false);
    }
    if (candidates.length === 0) return [];
    const effective: RerankWireCandidate[] = [];
    for (const candidate of candidates.slice(0, settings.maxCandidates)) {
      if (candidate === null || typeof candidate !== 'object' || typeof candidate.id !== 'string' || candidate.id.length === 0
        || typeof candidate.text !== 'string' || candidate.text.trim().length === 0) {
        emit(emptyUsage, 'skipped', 'rerank-invalid-input');
        throw new RerankRequestError('rerank-invalid-input', false);
      }
      if (scopeBlocked(settings, candidate.scopeType, candidate.scopeId)) {
        safeRecord(monitor, { kind: 'rerank', outcome: 'skipped', code: 'rerank-scope-blocked' });
        emit(emptyUsage, 'skipped', 'rerank-scope-blocked');
        throw new RerankRequestError('rerank-scope-blocked', false);
      }
      const text = boundedExternalText(candidate.text.trim(), settings.maxDocumentChars);
      if (containsSecretLikeText(text) || containsSecretLikeText(candidate.text)) {
        safeRecord(monitor, { kind: 'rerank', outcome: 'skipped', code: 'rerank-blocked-secret' });
        emit(emptyUsage, 'skipped', 'rerank-blocked-secret');
        throw new RerankRequestError('rerank-blocked-secret', false);
      }
      effective.push({ id: candidate.id, text });
    }
    if (effective.length === 0) return [];
    const requestedTopN = options.topN === undefined ? effective.length : options.topN;
    if (typeof requestedTopN !== 'number' || !Number.isInteger(requestedTopN) || requestedTopN < 1) {
      emit(emptyUsage, 'skipped', 'rerank-invalid-input');
      throw new RerankRequestError('rerank-invalid-input', false);
    }
    const topN = Math.min(requestedTopN, effective.length);
    const boundedQuery = boundedExternalText(normalizedQuery, settings.maxQueryChars);
    if (containsSecretLikeText(query) || containsSecretLikeText(boundedQuery)) {
      safeRecord(monitor, { kind: 'rerank', outcome: 'skipped', code: 'rerank-blocked-secret' });
      emit(emptyUsage, 'skipped', 'rerank-blocked-secret');
      throw new RerankRequestError('rerank-blocked-secret', false);
    }
    let key: string;
    try {
      key = await this.resolveKey();
    } catch (error) {
      if (error instanceof RerankRequestError) safeRecord(monitor, { kind: 'rerank', outcome: 'skipped', code: error.code });
      emit(emptyUsage, 'skipped', error instanceof RerankRequestError ? error.code : 'rerank-credential-error');
      throw error;
    }
    const url = rerankRequestUrl(settings.endpoint);
    const body: { readonly model: string; readonly query: string; readonly documents: readonly string[]; readonly top_n: number; readonly return_documents: false } = {
      model: settings.model,
      query: boundedQuery,
      documents: effective.map((candidate) => candidate.text),
      top_n: topN,
      return_documents: false,
    };
    const totalBudgetMs = options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.min(options.timeoutMs, settings.timeoutMs * (settings.maxRetries + 1))
      : settings.timeoutMs * (settings.maxRetries + 1);
    let usage: ExternalTokenUsage = emptyUsage;
    const requestStartedAt = Date.now();
    try {
      const results = await runExternalRequestWithRetries({
        maxRetries: settings.maxRetries,
        attemptTimeoutMs: settings.timeoutMs,
        totalTimeoutMs: totalBudgetMs,
        ...(outerSignal === undefined ? {} : { signal: outerSignal }),
        ...(this.deps.sleep === undefined ? {} : { sleep: this.deps.sleep }),
        failure: rerankFailure,
        abortedCode: 'rerank-aborted',
        timeoutCode: 'rerank-timeout',
        networkErrorCode: 'rerank-network-error',
      }, (timeoutMs) => performExternalRequest({
        kind: 'rerank',
        url,
        apiKey: key,
        body,
        timeoutMs,
        ...(outerSignal === undefined ? {} : { signal: outerSignal }),
        ...(this.deps.fetch === undefined ? {} : { fetch: this.deps.fetch }),
        ...(this.deps.monitor === undefined ? {} : { monitor: this.deps.monitor }),
        failure: rerankFailure,
        timeoutCode: 'rerank-timeout',
        abortedCode: 'rerank-aborted',
        networkErrorCode: 'rerank-network-error',
        invalidResponseCode: 'rerank-invalid-response',
        httpErrorCode: (status) => `rerank-http-${status}`,
        timeoutIncludesQueueWait: false,
        rejectOnAbort: false,
        parse: (payload) => {
          usage = readExternalTokenUsage(payload);
          return validateRerankPayload(payload, effective, topN);
        },
      }));
      this.emitCost(settings, usage, Date.now() - requestStartedAt, 'success', null);
      return results;
    } catch (error) {
      const code = error instanceof RerankRequestError ? error.code : 'rerank-network-error';
      this.emitCost(settings, emptyUsage, Date.now() - requestStartedAt, code === 'rerank-timeout' ? 'timeout' : 'failure', code);
      throw error;
    }
  }

  private async resolveKey(): Promise<string> {
    return await resolveSiliconFlowCredential({
      resolveCredential: (ref) => this.deps.resolveCredential(ref),
      failure: rerankFailure,
      credentialErrorCode: 'rerank-credential-error',
      noCredentialCode: 'rerank-no-credential',
      invalidCredentialCode: 'rerank-invalid-credential',
    });
  }
}

function validateRerankPayload(payload: unknown, candidates: readonly RerankWireCandidate[], topN: number): readonly MemoryRerankResult[] {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new RerankRequestError('rerank-invalid-response', false);
  }
  const results = (payload as { results?: unknown }).results;
  if (!Array.isArray(results) || results.length === 0 || results.length > Math.min(topN, candidates.length)) {
    throw new RerankRequestError('rerank-invalid-response', false);
  }
  const seen = new Set<number>();
  const parsed: MemoryRerankResult[] = [];
  for (const raw of results) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new RerankRequestError('rerank-invalid-response', false);
    const item = raw as { index?: unknown; relevance_score?: unknown; score?: unknown };
    const index = item.index;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= candidates.length || seen.has(index)) {
      throw new RerankRequestError('rerank-invalid-response', false);
    }
    const score = typeof item.relevance_score === 'number' ? item.relevance_score : item.score;
    if (typeof score !== 'number' || !Number.isFinite(score)) throw new RerankRequestError('rerank-invalid-response', false);
    const candidate = candidates[index];
    if (candidate === undefined) throw new RerankRequestError('rerank-invalid-response', false);
    seen.add(index);
    parsed.push({ id: candidate.id, index, score });
  }
  parsed.sort((left, right) => right.score - left.score || left.index - right.index);
  return parsed;
}

export type HostCredentialServiceLike = HostCredentialService;

export interface ExternalRerankServiceTarget {
  setRerankProvider(provider: MemoryRerankProvider | undefined): Promise<unknown>;
}

export interface ExternalRerankRuntimeDependencies {
  readonly service: ExternalRerankServiceTarget;
  readonly getConfig: () => ResolvedMemoryConfig;
  readonly getCredentials: () => HostCredentialServiceLike | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly fetch?: ((input: string, init: RequestInit) => Promise<Response>) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly monitor?: ExternalInferenceMonitorLike | undefined;
  readonly onCost?: import('./external-request.ts').ExternalProviderCostSink | undefined;
}

/** Reconciles the optional rerank provider with config and credential availability through the shared runtime. */
export class ExternalRerankRuntime extends ExternalProviderRuntime<SiliconFlowRerankProvider> {
  constructor(deps: ExternalRerankRuntimeDependencies) {
    super({
      getConfig: deps.getConfig,
      getCredentials: deps.getCredentials,
      env: deps.env,
      fetch: deps.fetch,
      sleep: deps.sleep,
      monitor: deps.monitor,
      onCost: deps.onCost,
      credentialRef: SILICONFLOW_CREDENTIAL_REF,
      isEnabled: (config) => config.rerankEnabled && config.externalInference,
      createProvider: (providerDeps) => new SiliconFlowRerankProvider(providerDeps),
      setProvider: (provider) => deps.service.setRerankProvider(provider),
    });
  }
}
