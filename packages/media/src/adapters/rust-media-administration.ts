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

const DEFAULT_DEADLINE_GRACE_MS = 250;

const CORE_CODE_TO_MEDIA: Readonly<Record<string, string>> = {
  CANCELLED: 'MEDIA_CANCELLED',
  DEADLINE_EXCEEDED: 'MEDIA_TIMEOUT',
  UNAVAILABLE: 'MEDIA_UNAVAILABLE',
  NOT_FOUND: 'MEDIA_NOT_FOUND',
  INVALID_INPUT: 'MEDIA_INVALID_INPUT',
  UNSUPPORTED: 'MEDIA_UNAVAILABLE',
};
const MAPPED_MESSAGES: Readonly<Record<string, string>> = {
  MEDIA_CANCELLED: 'media operation was cancelled',
  MEDIA_TIMEOUT: 'media operation exceeded its deadline',
  MEDIA_UNAVAILABLE: 'media worker is unavailable',
  MEDIA_NOT_FOUND: 'media resource was not found',
  MEDIA_INVALID_INPUT: 'media request input is invalid',
};

function remapWorkerFailure(error: unknown): DomainError {
  if (error instanceof DomainError) {
    const mapped = CORE_CODE_TO_MEDIA[error.code];
    if (mapped === undefined) return error;
    const code = mapped as typeof error.code;
    return new DomainError(code, MAPPED_MESSAGES[code] ?? 'media operation failed', { retryable: error.retryable, cause: error });
  }
  return new DomainError('MEDIA_INTERNAL_ERROR', 'media worker request failed', { retryable: false, cause: error });
}

function wireCallCtx(ctx: CallCtx): JsonValue {
  const context: Record<string, unknown> = { actor: ctx.actor, purpose: ctx.purpose, requestId: ctx.requestId };
  if (ctx.deadline !== undefined) context.deadline = ctx.deadline;
  return JSON.parse(JSON.stringify(context)) as JsonValue;
}

function remainingDeadlineMs(deadline: string | undefined): number | undefined {
  if (deadline === undefined) return undefined;
  const at = Date.parse(deadline);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

function notImplemented(method: string): Promise<never> {
  return Promise.reject(new DomainError('MEDIA_NOT_IMPLEMENTED', 'media administration ' + method + ' is not implemented by this worker slice', { retryable: false }));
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
  index(_input: MediaIndexAdminRequest, _ctx: CallCtx): Promise<MediaIndexAdminResult> { return notImplemented('index'); }
  analyze(_input: MediaAnalysisAdminRequest, _ctx: CallCtx): Promise<MediaAnalysisAdminResult> { return notImplemented('analyze'); }
  music(_input: MediaMusicAdminRequest, _ctx: CallCtx): Promise<MediaMusicAdminResult> { return notImplemented('music'); }
  inspectDelivery(_input: MediaInspectDeliveryAdminRequest, _ctx: CallCtx): Promise<MediaInspectDeliveryAdminResult> { return notImplemented('inspectDelivery'); }
}

export function createRustMediaAdministration(worker: MediaWorker): RustMediaAdministration {
  return new RustMediaAdministration(worker);
}
