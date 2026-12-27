/** Host adapter for the Rust media administration role. Translation only: no SQL, spawn, model or cleanup logic lives here. */
import { randomUUID } from 'node:crypto';
import { DomainError } from 'dsh-copilot-contracts';
import type { CallCtx, JsonValue } from 'dsh-copilot-contracts';
import type {
  MediaAccessAdminRequest, MediaAccessAdminResult,
  MediaAdministration, MediaAnalysisAdminOptions, MediaAnalysisAdminRequest, MediaAnalysisAdminResult, MediaIndexAdminRequest,
  MediaIndexAdminResult, MediaInspectDeliveryAdminRequest, MediaInspectDeliveryAdminResult,
  MediaMaintenanceAdminRequest, MediaMaintenanceAdminResult, MediaMusicAdminRequest, MediaMusicAdminResult,
  MediaReconAdminRequest, MediaReconAdminResult,
  MediaRuntimeAdminRequest, MediaRuntimeStatus,
} from 'dsh-copilot-contracts/media';
import type { MediaWorker, MediaWorkerJobEvent } from 'dsh-copilot-contracts/worker';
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

  async #call<T>(method: string, input: unknown, ctx: CallCtx, extra?: { readonly jobId?: string; readonly onEvent?: (event: MediaWorkerJobEvent) => void }): Promise<T> {
    if (typeof ctx.requestId !== 'string' || ctx.requestId.length === 0 || ctx.requestId.length > 128) {
      throw new DomainError('MEDIA_INVALID_INPUT', 'media administration requestId must be a bounded non-empty host id');
    }
    const deadlineMs = remainingDeadlineMs(ctx.deadline);
    try {
      return await this.#worker.request<T>(method, JSON.parse(JSON.stringify({ input, ctx: wireCallCtx(ctx) })) as JsonValue, {
        idempotencyKey: ctx.requestId,
        ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
        ...(deadlineMs === undefined ? {} : { deadlineMs, deadlineGraceMs: DEFAULT_DEADLINE_GRACE_MS }),
        ...(extra?.jobId === undefined ? {} : { jobId: extra.jobId }),
        ...(extra?.onEvent === undefined ? {} : { onEvent: extra.onEvent }),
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
  analyze(input: MediaAnalysisAdminRequest, ctx: CallCtx, options?: MediaAnalysisAdminOptions): Promise<MediaAnalysisAdminResult> {
    const onProgress = options?.onProgress;
    if (onProgress === undefined) return this.#call<MediaAnalysisAdminResult>('media.admin.analyze', input, ctx);
    const onEvent = (event: MediaWorkerJobEvent): void => {
      const data = event.data;
      if (data === null || typeof data !== 'object' || Array.isArray(data)) return;
      const record = data as { readonly [key: string]: JsonValue };
      const taskId = record['taskId']; const kind = record['kind']; const status = record['status']; const progress = record['progress']; const stage = record['stage'];
      if (typeof taskId !== 'string' || typeof kind !== 'string' || typeof status !== 'string' || typeof progress !== 'number' || typeof stage !== 'string') return;
      onProgress({ taskId, kind, status, progress, stage });
    };
    return this.#call<MediaAnalysisAdminResult>('media.admin.analyze', input, ctx, { jobId: 'analyze-' + randomUUID(), onEvent });
  }
  music(input: MediaMusicAdminRequest, ctx: CallCtx): Promise<MediaMusicAdminResult> {
    return this.#call<MediaMusicAdminResult>('media.admin.music', input, ctx);
  }
  inspectDelivery(input: MediaInspectDeliveryAdminRequest, ctx: CallCtx): Promise<MediaInspectDeliveryAdminResult> {
    return this.#call<MediaInspectDeliveryAdminResult>('media.admin.inspectDelivery', input, ctx);
  }
  /** Host-only access-grant administration: explicit opt-in re-grant, revocation and listing (never a model tool). */
  access(input: MediaAccessAdminRequest, ctx: CallCtx): Promise<MediaAccessAdminResult> {
    return this.#call<MediaAccessAdminResult>('media.admin.access', input, ctx);
  }
  /** Host-only reconnaissance administration: saved preference, effective gate state and cancellation. Never a model tool. */
  recon(input: MediaReconAdminRequest, ctx: CallCtx): Promise<MediaReconAdminResult> {
    return this.#call<MediaReconAdminResult>('media.admin.recon', input, ctx);
  }
}

export function createRustMediaAdministration(worker: MediaWorker): RustMediaAdministration {
  return new RustMediaAdministration(worker);
}
