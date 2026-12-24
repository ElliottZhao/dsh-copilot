/** Host adapter for the Rust media administration role. Translation only: no SQL, spawn, model or cleanup logic lives here. */
import { DomainError } from 'dsh-copilot-contracts';
import type { CallCtx, JsonValue } from 'dsh-copilot-contracts';
import type {
  MediaAdministration, MediaAnalysisAdminRequest, MediaAnalysisAdminResult, MediaIndexAdminRequest,
  MediaIndexAdminResult, MediaInspectDeliveryAdminRequest, MediaInspectDeliveryAdminResult,
  MediaMaintenanceAdminRequest, MediaMaintenanceAdminResult, MediaMusicAdminRequest, MediaMusicAdminResult,
  MediaRuntimeAdminRequest, MediaRuntimeStatus,
} from 'dsh-copilot-contracts/media';
import type { MediaWorker } from 'dsh-copilot-contracts/worker';
import { DEFAULT_DEADLINE_GRACE_MS, remapWorkerFailure, remainingDeadlineMs } from './worker-error-mapping.ts';

function wireCallCtx(ctx: CallCtx): JsonValue {
  const context: Record<string, unknown> = { actor: ctx.actor, purpose: ctx.purpose, requestId: ctx.requestId };
  if (ctx.deadline !== undefined) context.deadline = ctx.deadline;
  return JSON.parse(JSON.stringify(context)) as JsonValue;
}

/** Settings/model-management adapter over the worker port: MediaAdministration only, never the five model-facing use cases. */
export class RustMediaAdministration implements MediaAdministration {
  readonly #worker: MediaWorker;
  constructor(worker: MediaWorker) { this.#worker = worker; }

  async #call<T>(method: string, input: unknown, ctx: CallCtx): Promise<T> {
    if (typeof ctx.requestId !== 'string' || ctx.requestId.length === 0 || ctx.requestId.length > 128) {
      throw new DomainError('MEDIA_INVALID_INPUT', 'media administration requestId must be a bounded non-empty host id');
    }
    const deadlineMs = remainingDeadlineMs(ctx.deadline);
    try {
      return await this.#worker.request<T>(method, JSON.parse(JSON.stringify({ input, ctx: wireCallCtx(ctx) })) as JsonValue, {
        idempotencyKey: ctx.requestId,
        ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
        ...(deadlineMs === undefined ? {} : { deadlineMs, deadlineGraceMs: DEFAULT_DEADLINE_GRACE_MS }),
      });
    } catch (error) {
      throw remapWorkerFailure(error);
    }
  }

  runtime(input: MediaRuntimeAdminRequest, ctx: CallCtx): Promise<MediaRuntimeStatus> {
    return this.#call<MediaRuntimeStatus>('media.admin.runtime', input, ctx);
  }
  maintain(input: MediaMaintenanceAdminRequest, ctx: CallCtx): Promise<MediaMaintenanceAdminResult> {
    return this.#call<MediaMaintenanceAdminResult>('media.admin.maintain', input, ctx);
  }
  index(input: MediaIndexAdminRequest, ctx: CallCtx): Promise<MediaIndexAdminResult> {
    return this.#call<MediaIndexAdminResult>('media.admin.index', input, ctx);
  }
  analyze(input: MediaAnalysisAdminRequest, ctx: CallCtx): Promise<MediaAnalysisAdminResult> {
    return this.#call<MediaAnalysisAdminResult>('media.admin.analyze', input, ctx);
  }
  music(input: MediaMusicAdminRequest, ctx: CallCtx): Promise<MediaMusicAdminResult> {
    return this.#call<MediaMusicAdminResult>('media.admin.music', input, ctx);
  }
  inspectDelivery(input: MediaInspectDeliveryAdminRequest, ctx: CallCtx): Promise<MediaInspectDeliveryAdminResult> {
    return this.#call<MediaInspectDeliveryAdminResult>('media.admin.inspectDelivery', input, ctx);
  }
}

export function createRustMediaAdministration(worker: MediaWorker): RustMediaAdministration {
  return new RustMediaAdministration(worker);
}
