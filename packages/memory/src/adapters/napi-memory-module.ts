/**
 * TypeScript adapter for the napi-rs MemoryCore. It only translates MemoryModule DTOs and runtime ports
 * (Clock/Ids/AbortSignal/deadline); it never opens SQLite or embeds domain SQL/business rules.
 */
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { DomainError, isDomainErrorCode, type CallCtx, type Clock, type Ids, type IdPrefix } from 'dsh-copilot-contracts';
import type { EmbedRequest, MemoryExtractionRequest, MemoryExtractionResult, MemoryModels, MemorySynthesisRequest, ModelTarget, RerankRequest } from 'dsh-copilot-contracts/ports';
import type {
  MemoryCaptureRequest, MemoryCaptureResult, MemoryGovernRequest, MemoryGovernResult, MemoryIngestRequest, MemoryIngestResult, MemoryMaintainRequest,
  MemoryCreditModule, MemoryCreditRequest, MemoryCreditResult, MemoryDecisionModel, MemoryDecisionModule, MemoryDecisionRequest, MemoryDecisionResult,
  MemoryMaintainResult, MemoryModelOrchestration, MemoryModule, MemoryPolicyModule, MemoryPolicyRequest, MemoryPolicyResult,
  DecisionModelRequest, MemoryRecallRequest, MemoryRecallRequestWithReceipt, MemoryRecallResult, MemoryRememberRequest, MemoryRememberResult, MemoryTransferRequest, MemoryTransferResult,
  RecallReceiptContext,
} from 'dsh-copilot-contracts/memory';
import type {
  MemoryWorldModule, MemoryWorldRequest, MemoryWorldResult,
  WorldExperimentRunInput, WorldExperimentRunResult,
} from 'dsh-copilot-contracts/memory';
import type {
  EvaluatorModelRequest, MemoryEvaluationModule, MemoryEvaluationRequest, MemoryEvaluationResult,
} from 'dsh-copilot-contracts/memory-evaluation';
import type {
  MemoryPromotionModule, MemoryPromotionRequest, MemoryPromotionResult,
} from 'dsh-copilot-contracts/memory';
import type {
  HostVerificationRunRequest, MemoryVerificationModule, MemoryVerificationRequest, MemoryVerificationResult,
  VerificationCommands, VerificationRunInput, VerificationRunResult,
} from 'dsh-copilot-contracts/memory-verification';
import type {
  MemoryTransferEntry, MemoryTransferStream, MemoryTransferStreamRequest, MemoryTransferStreamResult,
} from 'dsh-copilot-contracts/portability';
import type {
  MemoryDerivedModule, MemoryDerivedReply, MemoryDerivedRequest, MemoryObservation, MemoryObservationGetResult,
  MemoryObservationInput, MemoryObservationListRequest, MemoryObservationListResult, MemoryObservationRebuildReport,
  MemoryObservationRebuildRequest, MemoryPage, MemoryPageCreateInput, MemoryPageEditRequest, MemoryPageQueryRequest,
  MemoryPageQueryResult, MemoryReflectRequest, MemoryReflectResult,
} from 'dsh-copilot-contracts/memory-derived';
import type {
  MemoryBackgroundQueue, MemoryBackgroundRequest, MemoryBackgroundResult, MemoryBackgroundRunRequest,
  MemoryConsolidateResult, MemoryOutboxRequest, MemoryOutboxResult,
} from 'dsh-copilot-contracts/background';

interface NativeMemoryCore {
  ingest(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined): Promise<string>;
  recall(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined, receiptJson?: string): Promise<string>;
  recallWithModels(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined, models: (operationJson: string) => Promise<string>, receiptJson?: string): Promise<string>;
  extractCandidates(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined, models: (operationJson: string) => Promise<string>): Promise<string>;
  capture(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined, models: (operationJson: string) => Promise<string>): Promise<string>;
  consolidateBackground(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined): Promise<string>;
  consolidateBackgroundWithModels(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined, models: (operationJson: string) => Promise<string>): Promise<string>;
  reflectBackground(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined): Promise<string>;
  reflectBackgroundWithModels(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined, models: (operationJson: string) => Promise<string>): Promise<string>;
  remember(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined): Promise<string>;
  govern(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined): Promise<string>;
  transfer(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined): Promise<string>;
  maintain(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined): Promise<string>;
  maintainWithModels(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined, models: (operationJson: string) => Promise<string>): Promise<string>;
  transferStream(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined): Promise<string>;
  background(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined): Promise<string>;
  outbox(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined): Promise<string>;
  policy(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined): Promise<string>;
  decision(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined): Promise<string>;
  decisionWithModels(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined, models: (operationJson: string) => Promise<string>): Promise<string>;
  credit(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined): Promise<string>;
  derived(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined): Promise<string>;
  world(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined): Promise<string>;
  evaluation(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined): Promise<string>;
  evaluationWithModels(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined, models: (operationJson: string) => Promise<string>): Promise<string>;
  verification(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined): Promise<string>;
  promotion(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined): Promise<string>;
  verificationRun(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined, commands: (requestJson: string) => Promise<string>): Promise<string>;
  worldExperimentRun(requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined, commands: (requestJson: string) => Promise<string>): Promise<string>;
  close(): Promise<void>;
  cancel(token: number): void;
}

interface NativeAddon {
  readonly MemoryCore: {
    open(databasePath: string, optionsJson?: string): Promise<NativeMemoryCore>;
  };
  nativeProbe(): string;
}

export interface NapiMemoryModuleOptions {
  /** Plugin-owned memory ledger path. Only the Rust core opens this file. */
  readonly databasePath: string;
  readonly busyTimeoutMs?: number;
  readonly readers?: number;
  readonly clock?: Clock;
  readonly ids?: Ids;
  /** Optional packaged addon path override (tests/packaging). */
  readonly addonPath?: string;
  /** Optional explicit path to the pinned sqlite-vec loadable extension. */
  readonly sqliteVecPath?: string;
  /** Host-owned model port. Rust decides when to call it and validates every returned vector/order. */
  readonly models?: MemoryModels;
  /** Explicit host decision-model port. Credentials and transports stay in the host implementation. */
  readonly decisionModel?: MemoryDecisionModel;
  /** Embedding space metadata for the active vector index. Requires `models`. */
  readonly embedding?: { readonly model: string; readonly dimension: number; readonly textVersion?: string };
  /** Deep reranking configuration. Credentials stay in the host MemoryModels implementation. */
  readonly rerank?: { readonly model?: ModelTarget; readonly maxCandidates?: number; readonly maxDocumentChars?: number; readonly timeoutMs?: number };
  /** Plugin setting read by the adapter: the promotion clarification gate is off unless this is explicitly false. */
  readonly neverAsk?: boolean;
}

const NATIVE_ERROR_PREFIX = 'DSH_MEMORY_ERROR:';
const defaultClock: Clock = Object.freeze({
  now: () => new Date().toISOString(),
  monotonicNowMs: () => performance.now(),
});
const defaultIds: Ids = Object.freeze({
  next: (prefix: IdPrefix) => prefix + '_' + randomUUID(),
});

function defaultAddonPath(): string {
  // dist/adapters/napi-memory-module.js and src/adapters/napi-memory-module.ts both resolve to <package>/native.
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'native', 'dsh_copilot_memory_core.node');
}

function defaultSqliteVecPath(): string {
  const extension = process.platform === 'win32' ? 'vec0.dll' : process.platform === 'darwin' ? 'vec0.dylib' : 'vec0.so';
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'native', 'sqlite-vec', extension);
}

function loadAddon(addonPath: string): NativeAddon {
  try {
    const require = createRequire(import.meta.url);
    const addon = require(addonPath) as Partial<NativeAddon> | undefined;
    if (addon === undefined || typeof addon.nativeProbe !== 'function' || typeof addon.MemoryCore?.open !== 'function') {
      throw new Error('invalid addon shape');
    }
    if (addon.nativeProbe() !== 'dsh-copilot-memory-core') throw new Error('unexpected addon probe');
    return addon as NativeAddon;
  } catch (error) {
    throw new DomainError('MEMORY_LEDGER_UNAVAILABLE', 'memory core native addon is unavailable', { retryable: false, cause: error });
  }
}

export function decodeNativeMemoryError(error: unknown): DomainError {
  if (error instanceof DomainError) return error;
  if (error instanceof Error && error.message.startsWith(NATIVE_ERROR_PREFIX)) {
    try {
      const parsed: unknown = JSON.parse(error.message.slice(NATIVE_ERROR_PREFIX.length));
      if (parsed !== null && typeof parsed === 'object') {
        const info = parsed as { code?: unknown; message?: unknown; retryable?: unknown };
        if (isDomainErrorCode(info.code) && typeof info.message === 'string' && typeof info.retryable === 'boolean') {
          return new DomainError(info.code, info.message.slice(0, 512), { retryable: info.retryable });
        }
      }
    } catch { /* fall through to the sanitized internal error */ }
  }
  return new DomainError('INTERNAL', 'memory core operation failed', { retryable: false });
}

function ctxJson(ctx: CallCtx): string {
  // signal is a live runtime handle and is deliberately never serialized.
  return JSON.stringify({
    actor: ctx.actor,
    purpose: ctx.purpose,
    requestId: ctx.requestId,
    ...(ctx.deadline === undefined ? {} : { deadline: ctx.deadline }),
  });
}

function isAborted(ctx: CallCtx): boolean {
  return ctx.signal?.aborted === true;
}

type NativeMethod = 'ingest' | 'recall' | 'remember' | 'govern' | 'transfer' | 'maintain' | 'transferStream' | 'background' | 'outbox' | 'extractCandidates' | 'capture' | 'policy' | 'decision' | 'decisionWithModels' | 'credit' | 'promotion' | 'derived' | 'world' | 'consolidateBackground' | 'reflectBackground' | 'evaluation' | 'evaluationWithModels' | 'verification';

export class NapiMemoryModule implements MemoryModule, MemoryDerivedModule, MemoryTransferStream, MemoryBackgroundQueue, MemoryModelOrchestration, MemoryPolicyModule, MemoryDecisionModule, MemoryCreditModule, MemoryPromotionModule, MemoryWorldModule, MemoryEvaluationModule, MemoryVerificationModule {
  private readonly native: NativeMemoryCore;
  private readonly clock: Clock;
  private readonly ids: Ids;
  private readonly models: MemoryModels | undefined;
  private readonly decisionModel: MemoryDecisionModel | undefined;
  private readonly embedding: NapiMemoryModuleOptions['embedding'];
  private readonly rerank: NapiMemoryModuleOptions['rerank'];
  private readonly neverAsk: boolean | undefined;
  private nextCancelToken = 1;
  private closed = false;

  private constructor(native: NativeMemoryCore, clock: Clock, ids: Ids, options: NapiMemoryModuleOptions) {
    this.native = native;
    this.clock = clock;
    this.ids = ids;
    this.models = options.models;
    this.decisionModel = options.decisionModel;
    this.embedding = options.embedding;
    this.rerank = options.rerank;
    this.neverAsk = options.neverAsk;
  }

  static async open(options: NapiMemoryModuleOptions): Promise<NapiMemoryModule> {
    if (options.embedding !== undefined && options.models === undefined) {
      throw new DomainError('MEMORY_INVALID_INPUT', 'embedding options require a MemoryModels port', { retryable: false });
    }
    const addonPath = options.addonPath === undefined ? defaultAddonPath() : (isAbsolute(options.addonPath) ? options.addonPath : resolve(options.addonPath));
    const addon = loadAddon(addonPath);
    const packagedVec = defaultSqliteVecPath();
    const sqliteVecPath = options.sqliteVecPath ?? (existsSync(packagedVec) ? packagedVec : undefined);
    const nativeOptions = JSON.stringify({
      ...(options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs }),
      ...(options.readers === undefined ? {} : { readers: options.readers }),
      ...(sqliteVecPath === undefined ? {} : { sqliteVecPath }),
    });
    let native: NativeMemoryCore;
    try {
      native = await addon.MemoryCore.open(options.databasePath, nativeOptions);
    } catch (error) {
      throw decodeNativeMemoryError(error);
    }
    return new NapiMemoryModule(native, options.clock ?? defaultClock, options.ids ?? defaultIds, options);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.native.close();
    } catch (error) {
      throw decodeNativeMemoryError(error);
    }
  }

  private runtimeJsonForNow(): string {
    return JSON.stringify({ now: this.clock.now() });
  }

  private runtimeJsonForRetrieval(): string {
    return JSON.stringify({
      now: this.clock.now(),
      ...(this.models !== undefined && this.embedding !== undefined ? { embedding: this.embedding } : {}),
      ...(this.models !== undefined && this.rerank !== undefined ? { rerank: this.rerank } : {}),
    });
  }

  private async hostModels(operationJson: string, ctx: CallCtx): Promise<string> {
    const parsed = JSON.parse(operationJson) as { operation?: unknown; request?: unknown };
    if (parsed.operation === 'judge') {
      if (this.decisionModel === undefined) throw new Error('memory decision model port is unavailable');
      if (parsed.request === undefined || parsed.request === null) throw new Error('memory decision request is unavailable');
      return JSON.stringify(await this.decisionModel.judge(parsed.request as DecisionModelRequest, ctx));
    }
    const models = this.models;
    if (models === undefined) throw new Error('memory model port is unavailable');
    if (parsed.operation === 'embed' && parsed.request !== undefined && parsed.request !== null) {
      return JSON.stringify(await models.embed(parsed.request as unknown as EmbedRequest, ctx));
    }
    if (parsed.operation === 'rerank' && parsed.request !== undefined && parsed.request !== null) {
      return JSON.stringify(await models.rerank(parsed.request as unknown as RerankRequest, ctx));
    }
    if (parsed.operation === 'extract' && parsed.request !== undefined && parsed.request !== null) {
      return JSON.stringify(await models.extractCandidates(parsed.request as unknown as MemoryExtractionRequest, ctx));
    }
    if (parsed.operation === 'evaluate-criteria' && parsed.request !== undefined && parsed.request !== null) {
      if (typeof models.evaluateCriteria !== 'function') throw new Error('memory evaluator model port is unavailable');
      return JSON.stringify(await models.evaluateCriteria(parsed.request as EvaluatorModelRequest, ctx));
    }
    if (parsed.operation === 'synthesize' && parsed.request !== undefined && parsed.request !== null) {
      if (typeof models.synthesize !== 'function') throw new Error('memory synthesis port is unavailable');
      return JSON.stringify(await models.synthesize(parsed.request as unknown as MemorySynthesisRequest, ctx));
    }
    throw new Error('unsupported memory model operation');
  }

  private runtimeForIngest(request: MemoryIngestRequest): string {
    if (request.action !== 'envelope') return this.runtimeJsonForNow();
    // Ids are host-allocated in a batch; Rust consumes one envelope id plus one evidence id per retained block.
    const blocks = Array.isArray(request.envelope.blocks) ? request.envelope.blocks.length : 0;
    const ids: string[] = [this.ids.next('envelope')];
    for (let index = 0; index < Math.min(blocks, 32); index += 1) ids.push(this.ids.next('evidence'));
    // Ingest registers each block mediaRef inside the same transaction; its ids follow evidence ids.
    for (let index = 0; index < Math.min(blocks, 32); index += 1) {
      if (request.envelope.blocks[index]?.mediaRef !== undefined) ids.push(this.ids.next('mref'));
    }
    return JSON.stringify({ now: this.clock.now(), ids });
  }

  private runtimeForRemember(request: MemoryRememberRequest): string {
    // Both candidate and proposal allocate a primary evidence/claim id plus a record id; Rust decides
    // whether evidence is reused or created and never lets the host author the governance outcome.
    const ids = request.action === 'candidate'
      ? [this.ids.next('evidence'), this.ids.next('record')]
      : [this.ids.next('record'), this.ids.next('evidence')];
    return JSON.stringify({ now: this.clock.now(), ids });
  }

  private runtimeForGovern(request: MemoryGovernRequest): string {
    const now = this.clock.now();
    switch (request.action) {
      case 'correct':
      case 'supersede':
        return JSON.stringify({ now, ids: [this.ids.next('evidence'), this.ids.next('record')] });
      case 'record-task-experience':
        return JSON.stringify({ now, ids: [this.ids.next('record')] });
      case 'record-task-run':
        // A started observation registers Rust-owned lineage only; no task-experience id is consumed.
        if (request.input.phase === 'started') return JSON.stringify({ now });
        return JSON.stringify({ now, ids: [this.ids.next('record')] });
      case 'draft-skill':
        return JSON.stringify({ now, ids: [this.ids.next('record')] });
      case 'promote-task-experience':
        return JSON.stringify({ now, ids: [this.ids.next('evidence'), this.ids.next('record')] });
      case 'copy-task-experience':
        // Copy creates one new task-experience row; the source id is never reused.
        return JSON.stringify({ now, ids: [this.ids.next('record')] });
      case 'request-forget':
        return JSON.stringify({ now, ids: [this.ids.next('audit')] });
      case 'recall-skills':
        return JSON.stringify({ now, ids: [this.ids.next('recall')] });
      default:
        return JSON.stringify({ now });
    }
  }

  private runtimeForTransfer(request: MemoryTransferRequest): string {
    if (request.action === 'create-export' || request.action === 'create-backup') {
      return JSON.stringify({ now: this.clock.now(), ids: [this.ids.next('snapshot')] });
    }
    return this.runtimeJsonForNow();
  }

  private runtimeForBackground(request: MemoryBackgroundRequest): string {
    if (request.action === 'enqueue') {
      return JSON.stringify({ now: this.clock.now(), ids: [this.ids.next('job')] });
    }
    return this.runtimeJsonForNow();
  }

  private runtimeForOutbox(request: MemoryOutboxRequest): string {
    if (request.action === 'enqueue') {
      return JSON.stringify({ now: this.clock.now(), ids: [this.ids.next('artifact')] });
    }
    return this.runtimeJsonForNow();
  }

  /** Host-preallocated ids for the policy use cases; order is fixed by the Rust policy module. */
  private runtimeForPolicy(request: MemoryPolicyRequest): string {
    const ids: string[] = [];
    switch (request.action) {
      case 'space-create':
        ids.push(this.ids.next('space'), this.ids.next('member'), this.ids.next('control'));
        break;
      case 'space-grant':
        ids.push(this.ids.next('member'), this.ids.next('control'));
        break;
      case 'space-revoke':
      case 'control-apply':
        ids.push(this.ids.next('control'));
        break;
      case 'media-ref-register':
        ids.push(this.ids.next('mref'));
        break;
      default:
        break;
    }
    return JSON.stringify({ now: this.clock.now(), ...(ids.length === 0 ? {} : { ids }) });
  }

  private runtimeForDecision(request: MemoryDecisionRequest): string {
    if (request.action === 'judge') {
      return JSON.stringify({ now: this.clock.now(), ids: [this.ids.next('decision')] });
    }
    return this.runtimeJsonForNow();
  }

  private runtimeForCredit(request: MemoryCreditRequest): string {
    const now = this.clock.now();
    switch (request.action) {
      case 'record-receipt':
        return JSON.stringify({ now, ids: [this.ids.next('recall')] });
      case 'record-use':
        return JSON.stringify({ now, ids: [this.ids.next('use')] });
      case 'record-attribution':
        return JSON.stringify({ now, ids: [this.ids.next('attr')] });
      case 'record-counterfactual-run':
        return JSON.stringify({ now, ids: [this.ids.next('cf')] });
      default:
        return JSON.stringify({ now });
    }
  }

  private recallRuntime(withModels: boolean, hasReceipt: boolean): string {
    const parsed = JSON.parse(withModels ? this.runtimeJsonForRetrieval() : this.runtimeJsonForNow()) as Record<string, unknown>;
    if (hasReceipt) parsed.ids = [this.ids.next('recall')];
    return JSON.stringify(parsed);
  }

  private runtimeForWorld(request: MemoryWorldRequest): string {
    const now = this.clock.now();
    switch (request.action) {
      case 'create-rule':
      case 'revise-rule':
        return JSON.stringify({ now, ids: [this.ids.next('wrule')] });
      case 'register-prediction':
        return JSON.stringify({ now, ids: [this.ids.next('wpred')] });
      case 'upsert-entity': {
        // One entity id plus one id per explicit alias; Rust consumes only the ids it actually inserts.
        const extra = Math.min(Array.isArray(request.input.aliases) ? request.input.aliases.length : 0, 32);
        const ids: string[] = [this.ids.next('ent')];
        for (let index = 0; index < extra; index += 1) ids.push(this.ids.next('eal'));
        return JSON.stringify({ now, ids });
      }
      case 'merge-entities':
      case 'split-entity':
        return JSON.stringify({ now, ids: [this.ids.next('emg')] });
      case 'create-experiment':
        return JSON.stringify({ now, ids: [this.ids.next('wexp')] });
      case 'adjudicate-conflict':
        // The optional experiment id is allocated before the conflict-case id, so always supply both.
        return JSON.stringify({ now, ids: [this.ids.next('wexp'), this.ids.next('wconf')] });
      default:
        return JSON.stringify({ now });
    }
  }

  private async invoke<T>(method: NativeMethod, request: unknown, ctx: CallCtx, runtimeJson: string, withModels = false, receiptJson?: string): Promise<T> {
    if (this.closed) throw new DomainError('MEMORY_LEDGER_UNAVAILABLE', 'memory core is closed', { retryable: false });
    if (isAborted(ctx)) throw new DomainError('CANCELLED', 'memory operation was cancelled', { retryable: false });
    const token = this.nextCancelToken++;
    const native = this.native;
    const onAbort = (): void => { try { native.cancel(token); } catch { /* close may already own the handle */ } };
    if (ctx.signal !== undefined) ctx.signal.addEventListener('abort', onAbort, { once: true });
    try {
      if (isAborted(ctx)) {
        onAbort();
        throw new DomainError('CANCELLED', 'memory operation was cancelled', { retryable: false });
      }
      let resultJson: string;
      if (withModels) {
        const nativeName = method === 'recall' || method === 'maintain' || method === 'consolidateBackground' || method === 'reflectBackground' ? method + 'WithModels' : method;
        const call = native[nativeName as 'recallWithModels' | 'maintainWithModels' | 'extractCandidates' | 'capture' | 'decisionWithModels' | 'consolidateBackgroundWithModels' | 'reflectBackgroundWithModels' | 'evaluationWithModels'];
        resultJson = receiptJson === undefined
          ? await call.call(native, JSON.stringify(request), ctxJson(ctx), runtimeJson, token, (operationJson: string) => this.hostModels(operationJson, ctx))
          : await call.call(native, JSON.stringify(request), ctxJson(ctx), runtimeJson, token, (operationJson: string) => this.hostModels(operationJson, ctx), receiptJson);
      } else {
        const call = native[method] as (requestJson: string, contextJson: string, runtime: string | undefined, cancelToken: number | undefined, receiptJson?: string) => Promise<string>;
        resultJson = receiptJson === undefined
          ? await call.call(native, JSON.stringify(request), ctxJson(ctx), runtimeJson, token)
          : await call.call(native, JSON.stringify(request), ctxJson(ctx), runtimeJson, token, receiptJson);
      }
      return JSON.parse(resultJson) as T;
    } catch (error) {
      throw decodeNativeMemoryError(error);
    } finally {
      if (ctx.signal !== undefined) ctx.signal.removeEventListener('abort', onAbort);
    }
  }

  async ingest(input: MemoryIngestRequest, ctx: CallCtx): Promise<MemoryIngestResult> {
    return this.invoke<MemoryIngestResult>('ingest', input, ctx, this.runtimeForIngest(input));
  }

  async recall(input: MemoryRecallRequestWithReceipt, ctx: CallCtx): Promise<MemoryRecallResult> {
    const withModels = this.models !== undefined;
    const { receipt, ...request } = input;
    const receiptJson = receipt === undefined ? undefined : JSON.stringify(receipt);
    return this.invoke<MemoryRecallResult>('recall', request, ctx, this.recallRuntime(withModels, receipt !== undefined), withModels, receiptJson);
  }

  async remember(input: MemoryRememberRequest, ctx: CallCtx): Promise<MemoryRememberResult> {
    return this.invoke<MemoryRememberResult>('remember', input, ctx, this.runtimeForRemember(input));
  }

  async govern(input: MemoryGovernRequest, ctx: CallCtx): Promise<MemoryGovernResult> {
    return this.invoke<MemoryGovernResult>('govern', input, ctx, this.runtimeForGovern(input));
  }

  async transfer(input: MemoryTransferRequest, ctx: CallCtx): Promise<MemoryTransferResult> {
    if (input.action === 'import') {
      // Old TS exports carried format/arrays at the top level; the versioned DTO wraps the same payload in data.
      const raw = input.document as unknown as Readonly<Record<string, unknown>>;
      if (raw.format === 'dsh-copilot-memory-export' && raw.data === undefined) {
        const exportedAt = typeof raw.exportedAt === 'string' && raw.exportedAt.length > 0 ? raw.exportedAt : this.clock.now();
        const wrapped = { action: 'import' as const, document: { format: 'dsh-copilot-memory-transfer', formatVersion: 1, exportedAt, includesSecrets: false, data: raw } };
        return this.invoke<MemoryTransferResult>('transfer', wrapped, ctx, this.runtimeForTransfer(input));
      }
    }
    return this.invoke<MemoryTransferResult>('transfer', input, ctx, this.runtimeForTransfer(input));
  }

  async maintain(input: MemoryMaintainRequest, ctx: CallCtx): Promise<MemoryMaintainResult> {
    const withModels = this.models !== undefined;
    return this.invoke<MemoryMaintainResult>('maintain', input, ctx, withModels ? this.runtimeJsonForRetrieval() : this.runtimeJsonForNow(), withModels);
  }

  async extractCandidates(request: MemoryExtractionRequest, ctx: CallCtx): Promise<MemoryExtractionResult> {
    if (this.models === undefined) {
      throw new DomainError('HOST_PORT_FAILED', 'memory model port is not configured', { retryable: false });
    }
    return this.invoke<MemoryExtractionResult>('extractCandidates', request, ctx, this.runtimeJsonForNow(), true);
  }

  async capture(request: MemoryCaptureRequest, ctx: CallCtx): Promise<MemoryCaptureResult> {
    if (this.models === undefined) {
      throw new DomainError('HOST_PORT_FAILED', 'memory model port is not configured', { retryable: false });
    }
    return this.invoke<MemoryCaptureResult>('capture', request, ctx, this.runtimeJsonForNow(), true);
  }

  /** Run one leased consolidate domain pass. Rust owns budgets, synthesis validation and derived writes. */
  async consolidateBackground(request: MemoryBackgroundRunRequest, ctx: CallCtx): Promise<MemoryConsolidateResult> {
    if (this.models?.synthesize !== undefined) {
      return this.invoke<MemoryConsolidateResult>('consolidateBackground', request, ctx, this.runtimeJsonForNow(), true);
    }
    return this.invoke<MemoryConsolidateResult>('consolidateBackground', request, ctx, this.runtimeJsonForNow());
  }

  /** Run one leased reflect domain pass. Without a synthesis port Rust records a degraded local episode. */
  async reflectBackground(request: MemoryBackgroundRunRequest, ctx: CallCtx): Promise<MemoryReflectResult> {
    if (this.models?.synthesize !== undefined) {
      return this.invoke<MemoryReflectResult>('reflectBackground', request, ctx, this.runtimeJsonForNow(), true);
    }
    return this.invoke<MemoryReflectResult>('reflectBackground', request, ctx, this.runtimeJsonForNow());
  }

  private transferStreamRequest(request: MemoryTransferStreamRequest, ctx: CallCtx): Promise<MemoryTransferStreamResult> {
    return this.invoke<MemoryTransferStreamResult>('transferStream', request, ctx, this.runtimeJsonForNow());
  }

  beginExport(sessionId: string, ctx: CallCtx): Promise<MemoryTransferStreamResult> {
    return this.transferStreamRequest({ action: 'begin-export', sessionId }, ctx);
  }

  exportChunk(sessionId: string, cursor: number, maxBytes: number, ctx: CallCtx): Promise<MemoryTransferStreamResult> {
    return this.transferStreamRequest({ action: 'export-chunk', sessionId, cursor, maxBytes }, ctx);
  }

  abortExport(sessionId: string, ctx: CallCtx): Promise<MemoryTransferStreamResult> {
    return this.transferStreamRequest({ action: 'abort-export', sessionId }, ctx);
  }

  beginImport(input: { readonly sessionId: string; readonly format: string; readonly formatVersion: number; readonly exportedAt: string; readonly includesSecrets?: boolean }, ctx: CallCtx): Promise<MemoryTransferStreamResult> {
    return this.transferStreamRequest({ action: 'begin-import', ...input }, ctx);
  }

  importChunk(sessionId: string, sequence: number, entries: readonly MemoryTransferEntry[], ctx: CallCtx): Promise<MemoryTransferStreamResult> {
    return this.transferStreamRequest({ action: 'import-chunk', sessionId, sequence, entries }, ctx);
  }

  commitImport(sessionId: string, ctx: CallCtx): Promise<MemoryTransferStreamResult> {
    return this.transferStreamRequest({ action: 'commit-import', sessionId }, ctx);
  }

  abortImport(sessionId: string, ctx: CallCtx): Promise<MemoryTransferStreamResult> {
    return this.transferStreamRequest({ action: 'abort-import', sessionId }, ctx);
  }

  importStatus(sessionId: string, ctx: CallCtx): Promise<MemoryTransferStreamResult> {
    return this.transferStreamRequest({ action: 'import-status', sessionId }, ctx);
  }

  background(input: MemoryBackgroundRequest, ctx: CallCtx): Promise<MemoryBackgroundResult> {
    return this.invoke<MemoryBackgroundResult>('background', input, ctx, this.runtimeForBackground(input));
  }

  outbox(input: MemoryOutboxRequest, ctx: CallCtx): Promise<MemoryOutboxResult> {
    return this.invoke<MemoryOutboxResult>('outbox', input, ctx, this.runtimeForOutbox(input));
  }

  policy(input: MemoryPolicyRequest, ctx: CallCtx): Promise<MemoryPolicyResult> {
    return this.invoke<MemoryPolicyResult>('policy', input, ctx, this.runtimeForPolicy(input));
  }

  decision(input: MemoryDecisionRequest, ctx: CallCtx): Promise<MemoryDecisionResult> {
    const withModel = input.action === 'judge' && this.decisionModel !== undefined;
    return this.invoke<MemoryDecisionResult>(withModel ? 'decisionWithModels' : 'decision', input, ctx, this.runtimeForDecision(input), withModel);
  }

  credit(input: MemoryCreditRequest, ctx: CallCtx): Promise<MemoryCreditResult> {
    return this.invoke<MemoryCreditResult>('credit', input, ctx, this.runtimeForCredit(input));
  }

  /** Host-allocated ids for promotion policy mutations; order is fixed by the Rust promotion module. */
  private runtimeForPromotion(request: MemoryPromotionRequest): string {
    const now = this.clock.now();
    const ids: string[] = [];
    switch (request.action) {
      case 'record-evidence':
        ids.push(this.ids.next('pev'), this.ids.next('pdec'));
        break;
      case 'report-autonomy-state':
      case 'apply-autonomy-budget-window':
      case 'feed-autonomy-window':
      case 'respond-clarification-gate':
        ids.push(this.ids.next('pdec'));
        break;
      case 'request-clarification-gate':
        ids.push(this.ids.next('cgate'), this.ids.next('pdec'));
        break;
      // migrate-legacy-policy-state consumes no host id budget: Rust derives decision ids
      // deterministically per legacy row, so an arbitrarily large ledger can migrate in one pass.
      default:
        break;
    }
    return JSON.stringify({ now, ...(ids.length === 0 ? {} : { ids }) });
  }

  promotion(input: MemoryPromotionRequest, ctx: CallCtx): Promise<MemoryPromotionResult> {
    // The plugin `neverAsk` setting is applied by the host adapter, never re-derived in Rust:
    // an explicit request-level value wins; otherwise the configured setting is forwarded.
    const effective: MemoryPromotionRequest = this.neverAsk === undefined ? input
      : input.action === 'request-clarification-gate' && input.input.neverAsk === undefined ? { ...input, input: { ...input.input, neverAsk: this.neverAsk } }
        : input.action === 'get-zero-question-policy' && input.neverAsk === undefined ? { ...input, neverAsk: this.neverAsk }
          : input;
    return this.invoke<MemoryPromotionResult>('promotion', effective, ctx, this.runtimeForPromotion(effective));
  }

  private runtimeForDerived(request: MemoryDerivedRequest): string {
    switch (request.action) {
      case 'reflect':
        return JSON.stringify({ now: this.clock.now(), ids: [this.ids.next('reflect')] });
      case 'record-observation':
        return JSON.stringify({ now: this.clock.now(), ids: [this.ids.next('obs')] });
      case 'create-page':
        return JSON.stringify({ now: this.clock.now(), ids: [this.ids.next('page'), this.ids.next('pagerev')] });
      case 'edit-page':
        return JSON.stringify({ now: this.clock.now(), ids: [this.ids.next('pagerev')] });
      default:
        return this.runtimeJsonForNow();
    }
  }

  private derived(request: MemoryDerivedRequest, ctx: CallCtx): Promise<MemoryDerivedReply> {
    return this.invoke<MemoryDerivedReply>('derived', request, ctx, this.runtimeForDerived(request));
  }

  async reflect(input: MemoryReflectRequest, ctx: CallCtx): Promise<MemoryReflectResult> {
    const reply = await this.derived({ action: 'reflect', input }, ctx);
    if (reply.kind !== 'reflect') throw new DomainError('INTERNAL', 'memory core returned an unexpected derived reply', { retryable: false });
    return reply.result;
  }

  async listObservations(input: MemoryObservationListRequest, ctx: CallCtx): Promise<MemoryObservationListResult> {
    const reply = await this.derived({ action: 'list-observations', input }, ctx);
    if (reply.kind !== 'observations') throw new DomainError('INTERNAL', 'memory core returned an unexpected derived reply', { retryable: false });
    return reply.result;
  }

  async getObservation(input: { readonly id: string }, ctx: CallCtx): Promise<MemoryObservationGetResult> {
    const reply = await this.derived({ action: 'get-observation', input }, ctx);
    if (reply.kind !== 'observation') throw new DomainError('INTERNAL', 'memory core returned an unexpected derived reply', { retryable: false });
    return reply.result;
  }

  async recordObservation(input: MemoryObservationInput, ctx: CallCtx): Promise<MemoryObservation> {
    const reply = await this.derived({ action: 'record-observation', input }, ctx);
    if (reply.kind !== 'observation-recorded') throw new DomainError('INTERNAL', 'memory core returned an unexpected derived reply', { retryable: false });
    return reply.observation;
  }

  async rebuildObservations(input: MemoryObservationRebuildRequest, ctx: CallCtx): Promise<MemoryObservationRebuildReport> {
    const reply = await this.derived({ action: 'rebuild-observations', input }, ctx);
    if (reply.kind !== 'observations-rebuilt') throw new DomainError('INTERNAL', 'memory core returned an unexpected derived reply', { retryable: false });
    return reply.report;
  }

  async queryPages(input: MemoryPageQueryRequest, ctx: CallCtx): Promise<MemoryPageQueryResult> {
    const reply = await this.derived({ action: 'query-pages', input }, ctx);
    if (reply.kind !== 'pages') throw new DomainError('INTERNAL', 'memory core returned an unexpected derived reply', { retryable: false });
    return reply.result;
  }

  async createPage(input: MemoryPageCreateInput, ctx: CallCtx): Promise<MemoryPage> {
    const reply = await this.derived({ action: 'create-page', input }, ctx);
    if (reply.kind !== 'page') throw new DomainError('INTERNAL', 'memory core returned an unexpected derived reply', { retryable: false });
    return reply.page;
  }

  async editPage(input: MemoryPageEditRequest, ctx: CallCtx): Promise<MemoryPage> {
    const reply = await this.derived({ action: 'edit-page', input }, ctx);
    if (reply.kind !== 'page') throw new DomainError('INTERNAL', 'memory core returned an unexpected derived reply', { retryable: false });
    return reply.page;
  }

  world(input: MemoryWorldRequest, ctx: CallCtx): Promise<MemoryWorldResult> {
    return this.invoke<MemoryWorldResult>('world', input, ctx, this.runtimeForWorld(input));
  }

  private runtimeForWorldExperimentRun(): string {
    // One verification run + audit, then a generous pool for experiment evidence/decision ids.
    const ids: string[] = [this.ids.next('vrun'), this.ids.next('vaud')];
    for (let index = 0; index < 48; index += 1) ids.push(this.ids.next('wexp'));
    return JSON.stringify({ now: this.clock.now(), ids });
  }

  /** Run one world experiment through the explicit host VerificationCommands port. */
  async worldExperimentRun(input: WorldExperimentRunInput, ctx: CallCtx, commands: VerificationCommands): Promise<WorldExperimentRunResult> {
    if (this.closed) throw new DomainError('MEMORY_LEDGER_UNAVAILABLE', 'memory core is closed', { retryable: false });
    if (isAborted(ctx)) throw new DomainError('CANCELLED', 'memory operation was cancelled', { retryable: false });
    const token = this.nextCancelToken++;
    const native = this.native;
    const onAbort = (): void => { try { native.cancel(token); } catch { /* close may already own the handle */ } };
    if (ctx.signal !== undefined) ctx.signal.addEventListener('abort', onAbort, { once: true });
    try {
      const resultJson = await (native as unknown as { worldExperimentRun: (requestJson: string, ctxJson: string, runtimeJson: string | undefined, cancelToken: number | undefined, commands: (requestJson: string) => Promise<string>) => Promise<string> }).worldExperimentRun(
        JSON.stringify(input), ctxJson(ctx), this.runtimeForWorldExperimentRun(), token,
        async (requestJson: string): Promise<string> => {
          const request = JSON.parse(requestJson) as HostVerificationRunRequest;
          const result = await commands.run(request, ctx);
          return JSON.stringify(result);
        },
      );
      return JSON.parse(resultJson) as WorldExperimentRunResult;
    } catch (error) {
      throw decodeNativeMemoryError(error);
    } finally {
      if (ctx.signal !== undefined) ctx.signal.removeEventListener('abort', onAbort);
    }
  }

  /** Host-allocated ids for the evaluation use cases; order is fixed by the Rust evaluation module. */
  private runtimeForEvaluation(request: MemoryEvaluationRequest): string {
    const now = this.clock.now();
    const ids: string[] = [];
    switch (request.action) {
      case 'create-goal-spec':
        ids.push(this.ids.next('goal'));
        break;
      case 'record-progress':
        ids.push(this.ids.next('prog'));
        break;
      case 'evaluate-task':
        ids.push(this.ids.next('evalbatch'), this.ids.next('prog'), this.ids.next('traj'), this.ids.next('outcome'), this.ids.next('strat'), this.ids.next('evalrun'));
        break;
      case 'enqueue-eval-job':
        ids.push(this.ids.next('evaljob'));
        break;
      case 'record-inference-cost':
        ids.push(this.ids.next('cost'));
        break;
      case 'record-strategy-assessment':
        ids.push(this.ids.next('strat'));
        break;
      case 'record-step-assessment':
        ids.push(this.ids.next('step'));
        break;
      case 'run-eval-jobs': {
        // Every executed turn_evaluation consumes the same six host ids as evaluate-task;
        // the id bag is consumed in order by the Rust loop, so pre-allocate a bounded pool.
        const jobs = Math.min(Math.max(0, Math.floor(request.maxJobs ?? 50)), 200);
        for (let index = 0; index < jobs * 8; index += 1) ids.push(this.ids.next('evaljob'));
        break;
      }
      default:
        break;
    }
    return JSON.stringify({ now, ...(ids.length === 0 ? {} : { ids }) });
  }

  /** Host-allocated ids for verification mutations; order is fixed by the Rust verification module. */
  private runtimeForVerification(request: MemoryVerificationRequest): string {
    const now = this.clock.now();
    const ids: string[] = [];
    switch (request.action) {
      case 'register-validation-contract':
        ids.push(this.ids.next('vcon'), this.ids.next('vaud'));
        break;
      case 'link-skill-dependency':
        ids.push(this.ids.next('vdep'));
        break;
      case 'invalidate-verification-runs':
        // One run-invalidation audit per run, contract/dependency audits, and revalidation rows are
        // allocated lazily by Rust from this bounded pool.
        for (let index = 0; index < 64; index += 1) ids.push(this.ids.next('vaud'));
        break;
      default:
        break;
    }
    return JSON.stringify({ now, ...(ids.length === 0 ? {} : { ids }) });
  }

  private runtimeForVerificationRun(): string {
    const ids: string[] = [this.ids.next('vrun'), this.ids.next('vaud')];
    for (let index = 0; index < 8; index += 1) ids.push(this.ids.next('vaud'));
    return JSON.stringify({ now: this.clock.now(), ids });
  }

  evaluation(input: MemoryEvaluationRequest, ctx: CallCtx): Promise<MemoryEvaluationResult> {
    const withEvaluator = (input.action === 'evaluate-task' || input.action === 'run-eval-jobs') && typeof this.models?.evaluateCriteria === 'function';
    if (withEvaluator) {
      return this.invoke<MemoryEvaluationResult>('evaluationWithModels', input, ctx, this.runtimeForEvaluation(input), true);
    }
    return this.invoke<MemoryEvaluationResult>('evaluation', input, ctx, this.runtimeForEvaluation(input));
  }

  verification(input: MemoryVerificationRequest, ctx: CallCtx): Promise<MemoryVerificationResult> {
    return this.invoke<MemoryVerificationResult>('verification', input, ctx, this.runtimeForVerification(input));
  }

  async verificationRun(input: VerificationRunInput, ctx: CallCtx, commands: VerificationCommands): Promise<VerificationRunResult> {
    if (this.closed) throw new DomainError('MEMORY_LEDGER_UNAVAILABLE', 'memory core is closed', { retryable: false });
    if (isAborted(ctx)) throw new DomainError('CANCELLED', 'memory operation was cancelled', { retryable: false });
    const token = this.nextCancelToken++;
    const native = this.native;
    const onAbort = (): void => { try { native.cancel(token); } catch { /* close may already own the handle */ } };
    if (ctx.signal !== undefined) ctx.signal.addEventListener('abort', onAbort, { once: true });
    try {
      const resultJson = await native.verificationRun(
        JSON.stringify(input), ctxJson(ctx), this.runtimeForVerificationRun(), token,
        async (requestJson: string): Promise<string> => {
          const request = JSON.parse(requestJson) as HostVerificationRunRequest;
          const result = await commands.run(request, ctx);
          return JSON.stringify(result);
        },
      );
      return JSON.parse(resultJson) as VerificationRunResult;
    } catch (error) {
      throw decodeNativeMemoryError(error);
    } finally {
      if (ctx.signal !== undefined) ctx.signal.removeEventListener('abort', onAbort);
    }
  }
}
