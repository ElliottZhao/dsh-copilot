/** Host ctx.llm background runtime: host turn route by default, optional dedicated override, caps, gates and metrics. */
import { resolveTurnRoute, type RouteCarrierLike, type SessionEventLike } from './capture.ts';
import type { MemoryModelRoute, ResolvedMemoryConfig } from './contracts.ts';
import { containsSecretLikeText } from './secrets.ts';
import { createDeadlineRace, type DeadlineRace } from './deadline.ts';
import {
  acquireExternalSlot,
  allowsExternalScope,
  ExternalInferenceConcurrencyError,
  safeRecord,
  type ExternalInferenceMonitorLike,
} from './external-inference.ts';

export interface HostLlmStreamOptions {
  readonly provider: string;
  readonly model: string;
  readonly messages: readonly {
    readonly role: 'user';
    readonly content: readonly { readonly type: 'text'; readonly text: string }[];
  }[];
  readonly maxTokens?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly sessionId?: string | undefined;
  readonly purpose?: string | undefined;
}

export interface HostLlmLike {
  stream(options: HostLlmStreamOptions): AsyncIterable<unknown>;
}

export type BackgroundLlmOperation = 'extraction' | 'consolidation' | 'skill_draft' | 'reflection';

export interface BackgroundLlmCostEvent {
  readonly operation: BackgroundLlmOperation;
  readonly provider: string | null;
  readonly model: string | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
  readonly latencyMs: number | null;
  readonly outcome: 'success' | 'failure' | 'timeout' | 'skipped';
  readonly errorCode: string | null;
  readonly taskId: string | null;
  readonly sessionId: string | null;
  readonly turn: number | null;
  readonly traceId: string | null;
  readonly jobId: string | null;
  readonly recallEventId: string | null;
}

export type BackgroundLlmFailureCode =
  | 'llm-unavailable'
  | 'llm-no-route'
  | 'llm-external-inference-off'
  | 'llm-blocked-secret'
  | 'llm-invalid-input'
  | 'llm-timeout'
  | 'llm-aborted'
  | 'llm-concurrency-timeout'
  | 'llm-failed'
  | 'llm-invalid-response';

/** Sanitized background LLM failure; never contains prompt text, memory text or credentials. */
export class BackgroundLlmError extends Error {
  readonly code: BackgroundLlmFailureCode;
  constructor(code: BackgroundLlmFailureCode) {
    super(`Background host LLM call failed (${code})`);
    this.name = 'BackgroundLlmError';
    this.code = code;
  }
}

export interface BackgroundLlmRequest {
  readonly operation: BackgroundLlmOperation;
  readonly sessionId?: string | undefined;
  readonly taskId?: string | undefined;
  readonly turn?: number | undefined;
  readonly traceId?: string | undefined;
  readonly jobId?: string | undefined;
  readonly recallEventId?: string | undefined;
  readonly session?: RouteCarrierLike | undefined;
  readonly events?: readonly SessionEventLike[] | undefined;
  /** Optional explicit route used when the caller already resolved the host turn route. */
  readonly route?: MemoryModelRoute | undefined;
  /** Optional explicit non-sensitive override for this request; config override is applied otherwise. */
  readonly routeOverride?: { readonly provider?: string | undefined; readonly model?: string | undefined } | undefined;
  /** Host-resolved scopes relevant to this content; any off scope blocks the external call. */
  readonly scopeKeys?: readonly string[] | undefined;
  readonly messages: readonly {
    readonly role: 'user';
    readonly content: readonly { readonly type: 'text'; readonly text: string }[];
  }[];
  readonly maxTokens?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface BackgroundLlmUsage {
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly totalTokens?: number | undefined;
}

export interface BackgroundLlmResult {
  readonly text: string;
  readonly route: MemoryModelRoute;
  readonly usage: BackgroundLlmUsage;
  readonly latencyMs: number;
  readonly maxTokens: number;
}

export interface BackgroundLlmRuntimeDependencies {
  readonly getConfig: () => ResolvedMemoryConfig;
  readonly getLlm: () => HostLlmLike | undefined;
  /** Optional host default route (e.g. ctx.agentDefaultModel) when no turn/session route is in hand. */
  readonly getDefaultRoute?: (() => MemoryModelRoute | undefined) | undefined;
  readonly monitor?: ExternalInferenceMonitorLike | undefined;
  /** Optional content-free cost sink (for example inference_costs persistence in the ledger). */
  readonly onCost?: ((event: BackgroundLlmCostEvent) => void) | undefined;
}

function numeric(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function readUsage(value: unknown): BackgroundLlmUsage {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  const inputTokens = numeric(record.inputTokens) ?? numeric(record.input_tokens) ?? numeric(record.promptTokens) ?? numeric(record.prompt_tokens);
  const outputTokens = numeric(record.outputTokens) ?? numeric(record.output_tokens) ?? numeric(record.completionTokens) ?? numeric(record.completion_tokens);
  const totalFromProvider = numeric(record.totalTokens) ?? numeric(record.total_tokens);
  const totalTokens = totalFromProvider ?? (inputTokens !== undefined || outputTokens !== undefined
    ? (inputTokens ?? 0) + (outputTokens ?? 0) : undefined);
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(totalTokens === undefined ? {} : { totalTokens }),
  };
}

function mergeUsage(current: BackgroundLlmUsage, next: BackgroundLlmUsage): BackgroundLlmUsage {
  const inputTokens = next.inputTokens ?? current.inputTokens;
  const outputTokens = next.outputTokens ?? current.outputTokens;
  const totalTokens = next.totalTokens ?? current.totalTokens;
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(totalTokens === undefined ? {} : { totalTokens }),
  };
}

function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Shared background LLM gateway for extraction, consolidation and skill drafting. It resolves the
 * host conversation route (or the explicit dedicated config override), enforces external-inference
 * gates, token/timeout/concurrency caps and records content-free cost/latency/failure metrics.
 */
export class BackgroundLlmRuntime {
  private readonly deps: BackgroundLlmRuntimeDependencies;

  constructor(deps: BackgroundLlmRuntimeDependencies) {
    this.deps = deps;
  }

  /** Resolve the route: explicit dedicated config override first, otherwise the host turn route. */
  resolveRoute(input: {
    readonly session?: RouteCarrierLike | undefined;
    readonly events?: readonly SessionEventLike[] | undefined;
    readonly provider?: string | undefined;
    readonly model?: string | undefined;
  }): MemoryModelRoute | undefined {
    const config = this.deps.getConfig();
    const override = input.provider !== undefined || input.model !== undefined
      ? { provider: input.provider, model: input.model }
      : { provider: config.extractionProvider, model: config.extractionModel };
    const route = resolveTurnRoute(input.events ?? [], input.session, override);
    if (route !== undefined) return route;
    try { return this.deps.getDefaultRoute?.(); } catch { return undefined; }
  }

  /** True when global external inference is on and none of the relevant scopes is off. */
  allowsScope(scopeKeys: readonly string[] | undefined): boolean {
    const config = this.deps.getConfig();
    return allowsExternalScope({ externalInference: config.externalInference, offScopes: config.externalInferenceOffScopes }, scopeKeys);
  }

  async complete(request: BackgroundLlmRequest): Promise<BackgroundLlmResult> {
    const config = this.deps.getConfig();
    const monitor = this.deps.monitor;
    let costRoute: MemoryModelRoute | undefined;
    const recordCost = (event: Omit<BackgroundLlmCostEvent, 'operation' | 'taskId' | 'sessionId' | 'turn' | 'traceId' | 'jobId' | 'recallEventId'>): void => {
      if (this.deps.onCost === undefined) return;
      try {
        this.deps.onCost({
          ...event,
          operation: request.operation,
          provider: event.provider ?? costRoute?.provider ?? null,
          model: event.model ?? costRoute?.model ?? null,
          taskId: request.taskId ?? null,
          sessionId: request.sessionId ?? null,
          turn: typeof request.turn === 'number' ? request.turn : null,
          traceId: request.traceId ?? null,
          jobId: request.jobId ?? null,
          recallEventId: request.recallEventId ?? null,
        });
      } catch { /* cost recording is fail-open observability */ }
    };
    const fail = (code: BackgroundLlmFailureCode, outcome: 'skipped' | 'failure' | 'timeout', latencyMs?: number): BackgroundLlmError => {
      safeRecord(monitor, { kind: 'llm', outcome, code, ...(latencyMs === undefined ? {} : { latencyMs }) });
      recordCost({
        provider: costRoute?.provider ?? null, model: costRoute?.model ?? null,
        inputTokens: null, outputTokens: null, totalTokens: null,
        latencyMs: latencyMs ?? null, outcome, errorCode: code,
      });
      return new BackgroundLlmError(code);
    };
    if (!this.allowsScope(request.scopeKeys)) throw fail('llm-external-inference-off', 'skipped');
    const messages = Array.isArray(request.messages) ? request.messages : [];
    if (messages.length === 0) throw fail('llm-invalid-input', 'skipped');
    for (const message of messages) {
      if (message === null || typeof message !== 'object' || message.role !== 'user' || !Array.isArray(message.content)) {
        throw fail('llm-invalid-input', 'skipped');
      }
      for (const block of message.content) {
        if (block === null || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') {
          throw fail('llm-invalid-input', 'skipped');
        }
        if (containsSecretLikeText(block.text)) throw fail('llm-blocked-secret', 'skipped');
      }
    }
    const llm = this.deps.getLlm();
    if (llm === undefined || typeof llm.stream !== 'function') throw fail('llm-unavailable', 'skipped');
    const route = request.route ?? this.resolveRoute({
      session: request.session,
      events: request.events,
      ...(request.routeOverride === undefined ? {} : { provider: request.routeOverride.provider, model: request.routeOverride.model }),
    });
    costRoute = route;
    if (route === undefined) throw fail('llm-no-route', 'skipped');
    if (llm === undefined) throw fail('llm-unavailable', 'skipped');
    if (route === undefined) throw fail('llm-no-route', 'skipped');
    const configMaxTokens = Math.max(1, config.extractionMaxTokens);
    const rawMaxTokens = request.maxTokens === undefined ? configMaxTokens : request.maxTokens;
    const maxTokens = Math.max(1, Math.min(configMaxTokens, Number.isFinite(rawMaxTokens) ? Math.floor(rawMaxTokens) : configMaxTokens));
    const configTimeoutMs = Math.max(1, config.extractionTimeoutMs);
    const requestedTimeoutMs = request.timeoutMs === undefined ? configTimeoutMs : request.timeoutMs;
    const timeoutMs = Math.max(1, Math.min(configTimeoutMs, Number.isFinite(requestedTimeoutMs) ? Math.floor(requestedTimeoutMs) : configTimeoutMs));
    if (aborted(request.signal)) throw fail('llm-aborted', 'failure');
    const startedAt = Date.now();
    let release: (() => void) | undefined;
    try {
      release = await acquireExternalSlot(monitor, 'llm', {
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        timeoutMs,
      });
    } catch (error) {
      if (error instanceof ExternalInferenceConcurrencyError && error.code === 'external-inference-aborted') {
        throw fail('llm-aborted', 'failure', Date.now() - startedAt);
      }
      throw fail('llm-concurrency-timeout', 'timeout', Date.now() - startedAt);
    }
    const controller = new AbortController();
    let timedOut = false;
    let abortedByOuter = false;
    let gate: DeadlineRace | undefined;
    try {
      const remaining = timeoutMs - (Date.now() - startedAt);
      if (remaining <= 0) { timedOut = true; throw new BackgroundLlmError('llm-timeout'); }
      // One gate owns the remaining-budget timer and the outer abort listener for every stream chunk.
      gate = createDeadlineRace({
        timeoutMs: remaining,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        timeoutError: () => new BackgroundLlmError('llm-timeout'),
        abortError: () => new BackgroundLlmError('llm-aborted'),
        onTimeout: () => {
          timedOut = true;
          try { controller.abort(); } catch { /* ignore */ }
        },
        onAbort: () => {
          abortedByOuter = true;
          try { controller.abort(); } catch { /* ignore */ }
        },
      });
      const stream = llm.stream({
        provider: route.provider,
        model: route.model,
        messages,
        maxTokens,
        signal: controller.signal,
        ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
        purpose: 'copilot-memory',
      });
      if (stream === null || typeof stream !== 'object' || typeof (stream as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] !== 'function') {
        throw new BackgroundLlmError('llm-failed');
      }
      let deltas = '';
      let blockText = '';
      let usage: BackgroundLlmUsage = {};
      const iterator = (stream as AsyncIterable<unknown>)[Symbol.asyncIterator]();
      while (true) {
        const nextRaw = await gate.race(iterator.next());
        if (nextRaw.done === true) break;
        const chunk = nextRaw.value;
        if (chunk === null || typeof chunk !== 'object') continue;
        const record = chunk as Record<string, unknown>;
        if (record.type === 'usage') usage = mergeUsage(usage, readUsage(record.usage ?? record));
        else if (record.usage !== undefined) usage = mergeUsage(usage, readUsage(record.usage));
        if (record.type === 'text-delta' && typeof record.text === 'string') deltas += record.text;
        else if (record.type === 'block-end') {
          const block = record.block as { type?: unknown; text?: unknown } | undefined;
          if (block?.type === 'text' && typeof block.text === 'string') blockText += block.text;
        } else if (record.type === 'finish') {
          const reason = record.reason as { kind?: unknown } | undefined;
          if (reason?.kind === 'error' || reason?.kind === 'aborted') throw new BackgroundLlmError('llm-failed');
        }
      }
      const text = deltas.length > 0 ? deltas : blockText;
      if (text.trim().length === 0) throw new BackgroundLlmError('llm-invalid-response');
      const latencyMs = Date.now() - startedAt;
      safeRecord(monitor, {
        kind: 'llm', outcome: 'success', latencyMs,
        ...(usage.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
      });
      recordCost({
        provider: route.provider, model: route.model,
        inputTokens: usage.inputTokens ?? null, outputTokens: usage.outputTokens ?? null,
        totalTokens: usage.totalTokens ?? null, latencyMs, outcome: 'success', errorCode: null,
      });
      return { text, route, usage, latencyMs, maxTokens };
    } catch (error) {
      let code: BackgroundLlmFailureCode;
      if (error instanceof BackgroundLlmError) code = error.code;
      else if (timedOut) code = 'llm-timeout';
      else if (abortedByOuter || aborted(request.signal)) code = 'llm-aborted';
      else code = 'llm-failed';
      const outcome = code === 'llm-timeout' || code === 'llm-concurrency-timeout' ? 'timeout' : 'failure';
      safeRecord(monitor, { kind: 'llm', outcome, code, latencyMs: Date.now() - startedAt });
      recordCost({
        provider: costRoute?.provider ?? null, model: costRoute?.model ?? null,
        inputTokens: null, outputTokens: null, totalTokens: null,
        latencyMs: Date.now() - startedAt, outcome, errorCode: code,
      });
      throw error instanceof BackgroundLlmError && error.code === code ? error : new BackgroundLlmError(code);
    } finally {
      gate?.dispose();
      try { release?.(); } catch { /* release is best effort */ }
    }
  }

  completeForConsolidation(request: Omit<BackgroundLlmRequest, 'operation'>): Promise<BackgroundLlmResult> {
    return this.complete({ ...request, operation: 'consolidation' });
  }

  completeForSkillDraft(request: Omit<BackgroundLlmRequest, 'operation'>): Promise<BackgroundLlmResult> {
    return this.complete({ ...request, operation: 'skill_draft' });
  }

  completeForReflection(request: Omit<BackgroundLlmRequest, 'operation'>): Promise<BackgroundLlmResult> {
    return this.complete({ ...request, operation: 'reflection' });
  }
}
