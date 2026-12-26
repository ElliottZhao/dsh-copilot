/** Host adapter for the Rust media domain core. It performs translation only; SQL and sidecar supervision stay in Rust/infrastructure. */
import { DomainError } from 'dsh-copilot-contracts';
import type { ArtifactRef, JsonValue } from 'dsh-copilot-contracts';
import type {
  MediaCallCtx, MediaInspectRequest, MediaInspectResult, MediaModule, MediaOpenRequest, MediaOpenResult,
  MediaOverviewRequest, MediaOverviewResult, MediaReadRequest, MediaReadResult, MediaSearchRequest, MediaSearchResult,
} from 'dsh-copilot-contracts/media';
import type { MediaWorker } from 'dsh-copilot-contracts/worker';
import { DEFAULT_DEADLINE_GRACE_MS, remapWorkerFailure, remainingDeadlineMs } from './worker-error-mapping.ts';

const DEFAULT_PULL_TIMEOUT_MS = 120_000;

function wireValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function wireContext(ctx: MediaCallCtx): JsonValue {
  const inputs = ctx.inputs.map((grant) => {
    const entry: Record<string, unknown> = { kind: grant.kind, locator: grant.locator, hostPath: grant.hostPath };
    if (grant.attachmentId !== undefined) entry.attachmentId = grant.attachmentId;
    if (grant.displayName !== undefined) entry.displayName = grant.displayName;
    if (grant.declaredBytes !== undefined) entry.declaredBytes = grant.declaredBytes;
    return entry;
  });
  const context: Record<string, unknown> = {
    actor: ctx.actor, purpose: ctx.purpose, requestId: ctx.requestId,
    turnId: ctx.turnId, inputs, imageCapability: ctx.imageCapability,
  };
  if (ctx.deadline !== undefined) context.deadline = ctx.deadline;
  if (ctx.lineage !== undefined) context.lineage = ctx.lineage;
  return wireValue(context);
}

export interface MediaArtifactPuller {
  pullInspectArtifact(ref: ArtifactRef, ctx: MediaCallCtx): Promise<Uint8Array>;
}

/** Five-use-case MediaModule adapter: every operation, including `search` and artifact pulls, is forwarded to the Rust worker. */
export class RustMediaModule implements MediaModule, MediaArtifactPuller {
  readonly #worker: MediaWorker;
  constructor(worker: MediaWorker) { this.#worker = worker; }

  #validateContext(ctx: MediaCallCtx): void {
    if (typeof ctx.requestId !== 'string' || ctx.requestId.length === 0 || ctx.requestId.length > 128) {
      throw new DomainError('MEDIA_INVALID_INPUT', 'media call requestId must be a bounded non-empty host id');
    }
  }

  async #call<T>(method: string, input: unknown, ctx: MediaCallCtx, options: { readonly idempotency?: boolean; readonly jobId?: string } = {}): Promise<T> {
    this.#validateContext(ctx);
    const deadlineMs = remainingDeadlineMs(ctx.deadline);
    const requestOptions = {
      ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
      ...(deadlineMs === undefined ? {} : { deadlineMs, deadlineGraceMs: DEFAULT_DEADLINE_GRACE_MS }),
      ...(options.idempotency === true ? { idempotencyKey: ctx.requestId } : {}),
      ...(options.jobId === undefined ? {} : { jobId: options.jobId }),
    };
    try {
      return await this.#worker.request<T>(method, wireValue({ input, ctx: wireContext(ctx) }), requestOptions);
    } catch (error) {
      throw remapWorkerFailure(error);
    }
  }

  open(input: MediaOpenRequest, ctx: MediaCallCtx): Promise<MediaOpenResult> {
    return this.#call<MediaOpenResult>('media.open', input, ctx, { idempotency: true });
  }
  overview(input: MediaOverviewRequest, ctx: MediaCallCtx): Promise<MediaOverviewResult> {
    return this.#call<MediaOverviewResult>('media.overview', input, ctx);
  }
  read(input: MediaReadRequest, ctx: MediaCallCtx): Promise<MediaReadResult> {
    return this.#call<MediaReadResult>('media.read', input, ctx, { idempotency: true });
  }
  inspect(input: MediaInspectRequest, ctx: MediaCallCtx): Promise<MediaInspectResult> {
    return this.#call<MediaInspectResult>('media.inspect', input, ctx, { idempotency: true, jobId: ctx.requestId });
  }
  search(input: MediaSearchRequest, ctx: MediaCallCtx): Promise<MediaSearchResult> {
    return this.#call<MediaSearchResult>('media.search', input, ctx);
  }

  /** Pull bytes from the worker-owned spool after an inspect call made with the same host CallCtx.requestId. */
  async pullInspectArtifact(ref: ArtifactRef, ctx: MediaCallCtx): Promise<Uint8Array> {
    this.#validateContext(ctx);
    const deadlineMs = remainingDeadlineMs(ctx.deadline);
    try {
      return await this.#worker.pullArtifact(ref, {
        jobId: ctx.requestId, ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
        ...(deadlineMs === undefined
          ? { hostTimeoutMs: DEFAULT_PULL_TIMEOUT_MS }
          : { deadlineMs, deadlineGraceMs: DEFAULT_DEADLINE_GRACE_MS }),
      });
    } catch (error) {
      throw remapWorkerFailure(error);
    }
  }
}

export function createRustMediaModule(worker: MediaWorker): RustMediaModule { return new RustMediaModule(worker); }
