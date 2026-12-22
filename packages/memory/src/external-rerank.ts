/** SiliconFlow /v1/rerank adapter with explicit top_n, bounded payload, timeouts, retries and gates. */
import { containsSecretLikeText } from './secrets.ts';
import { normalizeEmbeddingEndpoint, normalizeEmbeddingModel } from './external-embeddings.ts';
import type {
  MemoryRerankCandidate,
  MemoryRerankOptions,
  MemoryRerankProvider,
  MemoryRerankResult,
  ResolvedMemoryConfig,
} from './contracts.ts';
import {
  acquireExternalSlot,
  ExternalInferenceConcurrencyError,
  safeRecord,
  type ExternalInferenceMonitorLike,
} from './external-inference.ts';

export const DEFAULT_RERANK_MODEL = 'BAAI/bge-reranker-v2-m3';
export const DEFAULT_RERANK_ENDPOINT = 'https://api.siliconflow.cn';
export const DEFAULT_RERANK_TIMEOUT_MS = 2_500;
export const DEFAULT_RERANK_MAX_RETRIES = 1;
export const DEFAULT_RERANK_MAX_CANDIDATES = 12;
export const DEFAULT_RERANK_MAX_DOCUMENT_CHARS = 500;
export const DEFAULT_RERANK_MAX_QUERY_CHARS = 500;
const RERANK_MODEL_PATTERN = /^[A-Za-z0-9._:/@+-]{1,200}$/;
const CREDENTIAL_HEADER_PATTERN = /^[\x21-\x7e]+$/;

export function normalizeRerankModel(value: unknown): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (RERANK_MODEL_PATTERN.test(trimmed)) return trimmed;
  }
  return DEFAULT_RERANK_MODEL;
}

export function normalizeRerankEndpoint(value: unknown): string {
  return normalizeEmbeddingEndpoint(value);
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
export class RerankRequestError extends Error {
  readonly code: RerankFailureCode;
  readonly retryable: boolean;
  constructor(code: RerankFailureCode, retryable: boolean) {
    super(`SiliconFlow rerank failed (${code})`);
    this.name = 'RerankRequestError';
    this.code = code;
    this.retryable = retryable;
  }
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
  if (!settings.externalInference) return true;
  if (settings.offScopes.length === 0) return false;
  if (scopeType === undefined) return true;
  for (const entry of settings.offScopes) {
    if (entry === scopeType) return true;
    if (scopeId !== undefined && entry === `${scopeType}:${scopeId}`) return true;
  }
  return false;
}

function boundedChars(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return Array.from(text).slice(0, limit).join('');
}

function signalIsAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function usageTotalTokens(payload: unknown): number | undefined {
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

export interface SiliconFlowRerankDependencies {
  readonly getConfig: () => ResolvedMemoryConfig;
  readonly resolveCredential: (ref: string) => Promise<string | undefined>;
  readonly fetch?: ((input: string, init: RequestInit) => Promise<Response>) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly monitor?: ExternalInferenceMonitorLike | undefined;
}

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

  async rerank(query: string, candidates: readonly MemoryRerankCandidate[], options: MemoryRerankOptions = {}): Promise<readonly MemoryRerankResult[]> {
    const monitor = this.deps.monitor;
    if (typeof query !== 'string') {
      throw new RerankRequestError('rerank-invalid-input', false);
    }
    if (!Array.isArray(candidates)) throw new RerankRequestError('rerank-invalid-input', false);
    const settings = operationSettings(this.deps.getConfig());
    if (!settings.enabled || !settings.externalInference) {
      safeRecord(monitor, { kind: 'rerank', outcome: 'skipped', code: 'rerank-disabled' });
      throw new RerankRequestError('rerank-disabled', false);
    }
    const outerSignal = options.signal;
    if (signalIsAborted(outerSignal)) throw new RerankRequestError('rerank-aborted', false);
    const normalizedQuery = query.trim();
    if (normalizedQuery.length === 0) {
      throw new RerankRequestError('rerank-invalid-input', false);
    }
    if (candidates.length === 0) return [];
    const effective: RerankWireCandidate[] = [];
    for (const candidate of candidates.slice(0, settings.maxCandidates)) {
      if (candidate === null || typeof candidate !== 'object' || typeof candidate.id !== 'string' || candidate.id.length === 0
        || typeof candidate.text !== 'string' || candidate.text.trim().length === 0) {
        throw new RerankRequestError('rerank-invalid-input', false);
      }
      if (scopeBlocked(settings, candidate.scopeType, candidate.scopeId)) {
        safeRecord(monitor, { kind: 'rerank', outcome: 'skipped', code: 'rerank-scope-blocked' });
        throw new RerankRequestError('rerank-scope-blocked', false);
      }
      const text = boundedChars(candidate.text.trim(), settings.maxDocumentChars);
      if (containsSecretLikeText(text) || containsSecretLikeText(candidate.text)) {
        safeRecord(monitor, { kind: 'rerank', outcome: 'skipped', code: 'rerank-blocked-secret' });
        throw new RerankRequestError('rerank-blocked-secret', false);
      }
      effective.push({ id: candidate.id, text });
    }
    if (effective.length === 0) return [];
    const requestedTopN = options.topN === undefined ? effective.length : options.topN;
    if (typeof requestedTopN !== 'number' || !Number.isInteger(requestedTopN) || requestedTopN < 1) {
      throw new RerankRequestError('rerank-invalid-input', false);
    }
    const topN = Math.min(requestedTopN, effective.length);
    const boundedQuery = boundedChars(normalizedQuery, settings.maxQueryChars);
    if (containsSecretLikeText(query) || containsSecretLikeText(boundedQuery)) {
      safeRecord(monitor, { kind: 'rerank', outcome: 'skipped', code: 'rerank-blocked-secret' });
      throw new RerankRequestError('rerank-blocked-secret', false);
    }
    let key: string;
    try {
      key = await this.resolveKey();
    } catch (error) {
      if (error instanceof RerankRequestError) safeRecord(monitor, { kind: 'rerank', outcome: 'skipped', code: error.code });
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
    const startedAt = Date.now();
    const deadline = startedAt + totalBudgetMs;
    for (let attempt = 0; attempt <= settings.maxRetries; attempt += 1) {
      if (signalIsAborted(outerSignal)) throw new RerankRequestError('rerank-aborted', false);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new RerankRequestError('rerank-timeout', true);
      try {
        return await this.requestOnce(url, key, body, settings, effective, Math.min(settings.timeoutMs, remaining), outerSignal);
      } catch (error) {
        const failure = error instanceof RerankRequestError ? error : new RerankRequestError('rerank-network-error', true);
        if (!failure.retryable || attempt >= settings.maxRetries || signalIsAborted(outerSignal) || deadline - Date.now() <= 0) {
          throw failure;
        }
        const delay = Math.min(1000, 100 * 2 ** attempt, Math.max(0, deadline - Date.now() - 10));
        try {
          if (this.deps.sleep !== undefined) await this.deps.sleep(delay);
          else await new Promise<void>((resolve) => { setTimeout(resolve, delay); });
        } catch { /* a failing sleep never leaks request material */ }
      }
    }
    throw new RerankRequestError('rerank-network-error', true);
  }

  private async resolveKey(): Promise<string> {
    let value: string | undefined;
    try {
      value = await this.deps.resolveCredential('SILICONFLOW_API_KEY');
    } catch {
      throw new RerankRequestError('rerank-credential-error', false);
    }
    if (typeof value !== 'string') throw new RerankRequestError('rerank-no-credential', false);
    const key = value.trim();
    if (key.length === 0) throw new RerankRequestError('rerank-no-credential', false);
    if (!CREDENTIAL_HEADER_PATTERN.test(key)) throw new RerankRequestError('rerank-invalid-credential', false);
    return key;
  }

  private async requestOnce(
    url: string,
    key: string,
    body: { readonly model: string; readonly query: string; readonly documents: readonly string[]; readonly top_n: number; readonly return_documents: false },
    settings: RerankOperationSettings,
    candidates: readonly RerankWireCandidate[],
    timeoutMs: number,
    outerSignal: AbortSignal | undefined,
  ): Promise<readonly MemoryRerankResult[]> {
    const monitor = this.deps.monitor;
    const twoStart = Date.now();
    let release: (() => void) | undefined;
    try {
      release = await acquireExternalSlot(monitor, 'rerank', {
        ...(outerSignal === undefined ? {} : { signal: outerSignal }),
        timeoutMs,
      });
    } catch (error) {
      if (error instanceof ExternalInferenceConcurrencyError) {
        const code: RerankFailureCode = error.code === 'external-inference-aborted' ? 'rerank-aborted' : 'rerank-timeout';
        if (code === 'rerank-timeout') safeRecord(monitor, { kind: 'rerank', outcome: 'timeout', code, latencyMs: Date.now() - twoStart });
        throw new RerankRequestError(code, code === 'rerank-timeout');
      }
      throw new RerankRequestError('rerank-network-error', true);
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onOuterAbort: (() => void) | undefined;
    let timedOut = false;
    let abortedByOuter = false;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          try { controller.abort(); } catch { /* ignore */ }
          reject(new RerankRequestError('rerank-timeout', true));
        }, Math.max(1, timeoutMs));
      });
      if (outerSignal !== undefined) {
        onOuterAbort = () => {
          abortedByOuter = true;
          try { controller.abort(); } catch { /* ignore */ }
        };
        if (outerSignal.aborted) onOuterAbort();
        else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
      }
      const fetchImpl = this.deps.fetch ?? ((input: string, init: RequestInit) => globalThis.fetch(input, init));
      const response = await Promise.race([
        fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
          body: JSON.stringify(body),
          signal: controller.signal,
        }),
        timeout,
      ]);
      if (response === null || typeof response !== 'object' || typeof response.ok !== 'boolean') {
        throw new RerankRequestError('rerank-invalid-response', false);
      }
      if (!response.ok) {
        const status = typeof response.status === 'number' ? response.status : 0;
        try { await response.body?.cancel?.(); } catch { /* best effort drain */ }
        const retryable = status === 408 || status === 429 || status >= 500;
        throw new RerankRequestError(`rerank-http-${status}`, retryable);
      }
      let payload: unknown;
      try {
        payload = await Promise.race([response.json(), timeout]);
      } catch (error) {
        if (error instanceof RerankRequestError) throw error;
        throw new RerankRequestError('rerank-invalid-response', false);
      }
      const ranked = validateRerankPayload(payload, candidates, body.top_n);
      safeRecord(monitor, {
        kind: 'rerank', outcome: 'success', latencyMs: Date.now() - twoStart,
        ...(usageTotalTokens(payload) === undefined ? {} : { totalTokens: usageTotalTokens(payload) as number }),
      });
      return ranked;
    } catch (error) {
      let failure: RerankRequestError;
      if (error instanceof RerankRequestError) failure = error;
      else if (timer !== undefined && timedOut) failure = new RerankRequestError('rerank-timeout', true);
      else if (abortedByOuter || outerSignal?.aborted === true) failure = new RerankRequestError('rerank-aborted', false);
      else failure = new RerankRequestError('rerank-network-error', true);
      safeRecord(monitor, {
        kind: 'rerank',
        outcome: failure.code === 'rerank-timeout' ? 'timeout' : 'failure',
        code: failure.code,
        latencyMs: Date.now() - twoStart,
      });
      throw failure;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onOuterAbort !== undefined && outerSignal !== undefined) outerSignal.removeEventListener('abort', onOuterAbort);
      try { release?.(); } catch { /* release is best effort */ }
    }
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

export interface HostCredentialServiceLike {
  resolve?(ref: string): Promise<{ readonly value?: unknown } | undefined>;
  describe?(ref: string): Promise<{ readonly configured?: unknown } | undefined>;
}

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
}

/** Reconciles the optional rerank provider with config/credential availability; refresh never throws. */
export class ExternalRerankRuntime {
  private readonly deps: ExternalRerankRuntimeDependencies;
  private pending: Promise<void> = Promise.resolve();
  private active = false;
  private disposed = false;

  constructor(deps: ExternalRerankRuntimeDependencies) {
    this.deps = deps;
  }

  refresh(): Promise<void> {
    const run = this.pending.then(() => this.apply(), () => this.apply());
    this.pending = run.then(() => undefined, () => undefined);
    return run;
  }

  idle(): Promise<void> { return this.pending; }

  dispose(): void { this.disposed = true; }

  private async apply(): Promise<void> {
    if (this.disposed) return;
    const config = this.deps.getConfig();
    if (!config.rerankEnabled || !config.externalInference) {
      await this.deactivate();
      return;
    }
    let available = false;
    try { available = await this.credentialAvailable(); } catch { available = false; }
    if (this.disposed) return;
    if (!available) {
      await this.deactivate();
      return;
    }
    const provider = new SiliconFlowRerankProvider({
      getConfig: this.deps.getConfig,
      resolveCredential: (ref) => this.resolveCredential(ref),
      ...(this.deps.fetch === undefined ? {} : { fetch: this.deps.fetch }),
      ...(this.deps.sleep === undefined ? {} : { sleep: this.deps.sleep }),
      ...(this.deps.monitor === undefined ? {} : { monitor: this.deps.monitor }),
    });
    try {
      await this.deps.service.setRerankProvider(provider);
      this.active = true;
    } catch {
      this.active = false;
    }
  }

  private async deactivate(): Promise<void> {
    if (!this.active) return;
    this.active = false;
    try { await this.deps.service.setRerankProvider(undefined); } catch { /* best effort */ }
  }

  private async credentialAvailable(): Promise<boolean> {
    const ref = 'SILICONFLOW_API_KEY';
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
