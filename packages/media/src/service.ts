/** Thin host facade for Settings remote-methods. It contains no media domain rules: every read/action is translated to MediaAdministration over the Rust worker. */
import { randomUUID } from 'node:crypto';
import { DomainError } from 'dsh-copilot-contracts';
import type { Actor, CallCtx } from 'dsh-copilot-contracts';
import type { MediaAdministration, MediaRuntimeAdminRequest, MediaRuntimeStatus } from 'dsh-copilot-contracts/media';
import {
  MEDIA_CONTRACT_VERSION,
  MediaError,
  type MediaErrorCode,
} from './contracts.ts';

export interface MediaServiceOptions {
  readonly administration: MediaAdministration;
  readonly toolTimeoutMs?: number;
  readonly actor?: Actor;
}

function asMediaError(error: unknown): MediaError {
  if (error instanceof MediaError) return error;
  if (error instanceof DomainError && /^MEDIA_[A-Z_]+$/.test(error.code)) {
    return new MediaError(error.code as MediaErrorCode, error.message.length > 0 ? error.message : 'media operation failed', { retryable: error.retryable, cause: error });
  }
  return new MediaError('MEDIA_UNAVAILABLE', 'media worker is unavailable', { retryable: false, cause: error });
}

function invalid(message: string): MediaError { return new MediaError('MEDIA_INVALID_INPUT', message); }

/** Merge the worker-provided Settings presentation projection while keeping the domain fields. */
function presentStatus(status: MediaRuntimeStatus): MediaRuntimeStatus {
  const detail = status.detail;
  if (detail === null || typeof detail !== 'object' || Array.isArray(detail)) return status;
  return Object.assign({}, status, detail) as MediaRuntimeStatus;
}

function boundedId(value: unknown, name: string, maxLength = 128): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) throw invalid(name + ' must be a bounded manifest id');
  return value;
}

/**
 * Host-facing service provided as `ctx.copilotMedia`. It exists for the Settings page and its native
 * remote-method descriptors; model tools call MediaModule directly and never go through this facade.
 */
export class MediaService {
  readonly #administration: MediaAdministration;
  readonly #actor: Actor;
  readonly #degraded = new Set<string>();
  readonly #toolTimeoutMs: number;
  #last: MediaRuntimeStatus | undefined;
  #toolsRegistered = false;

  constructor(options: MediaServiceOptions) {
    this.#administration = options.administration;
    this.#toolTimeoutMs = options.toolTimeoutMs ?? 120_000;
    this.#actor = options.actor ?? {
      principal: { id: 'dsh-copilot-media-host', kind: 'host' },
      scopes: [], isSubagent: false, roles: ['media-admin'],
    };
  }

  get toolTimeoutMs(): number { return this.#toolTimeoutMs; }

  addDegraded(reason: string): void { this.#degraded.add(reason); }
  removeDegraded(reason: string): void { this.#degraded.delete(reason); }
  setToolsRegistered(value: boolean): void { this.#toolsRegistered = value; }

  #callCtx(options: { readonly signal?: AbortSignal; readonly deadline?: string } = {}): CallCtx {
    // Every Settings call is bounded: a worker that is alive but stuck must not leave the UI pending forever.
    const deadline = options.deadline ?? new Date(Date.now() + this.#toolTimeoutMs).toISOString();
    return {
      actor: this.#actor,
      purpose: 'admin',
      requestId: randomUUID(),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      deadline,
    };
  }

  /** Synchronous host status used for diagnostics and lifecycle assertions. Domain state comes from the last worker status. */
  getStatus(): Record<string, unknown> {
    const runtime = this.#last;
    const degraded = [...new Set([...(runtime?.degraded ?? []), ...this.#degraded, ...(runtime === undefined ? ['worker-status-unavailable'] : [])])].sort();
    return {
      contractVersion: MEDIA_CONTRACT_VERSION,
      generatedAt: runtime?.generatedAt ?? new Date().toISOString(),
      schemaVersion: MEDIA_CONTRACT_VERSION,
      ready: runtime?.ready === true,
      degraded,
      features: {
        toolsRegistered: this.#toolsRegistered,
        // Only facts the worker actually reported are projected; unknown capability is not success.
        heavyAnalysis: false, runtimeManagement: runtime !== undefined,
        speech: runtime?.speechAvailable === true,
        semanticSearch: runtime?.semanticSearchAvailable === true,
        tags: runtime?.tagAvailable === true,
        speakerDiarization: false,
      },
      // The worker runtime status does not report asset/stream/evidence counts or a journal mode; do not invent them.
      counts: null,
      storage: { backend: 'rust-worker-sqlite' },
      notice: 'Media storage and all domain rules live in the plugin-owned Rust worker; the TypeScript host facade has no database or analyzer.',
      runtime: runtime ?? null,
    };
  }

  /** Ask the worker for the live runtime/model status. */
  async getRuntimeStatus(options: { readonly signal?: AbortSignal; readonly deadline?: string } = {}): Promise<MediaRuntimeStatus> {
    try {
      const status = presentStatus(await this.#administration.runtime({ action: 'status' }, this.#callCtx(options)));
      this.#last = status;
      return status;
    } catch (error) { throw asMediaError(error); }
  }

  async #runtimeAction(input: MediaRuntimeAdminRequest, options: { readonly signal?: AbortSignal; readonly deadline?: string } = {}): Promise<MediaRuntimeStatus> {
    try {
      const status = presentStatus(await this.#administration.runtime(input, this.#callCtx(options)));
      this.#last = status;
      return status;
    } catch (error) { throw asMediaError(error); }
  }

  /** Read-only Typert Remote endpoint for the native Settings page. Any supplied parameter is rejected. */
  async status(): Promise<MediaRuntimeStatus> {
    if (arguments.length > 0) throw invalid('media settings status does not accept parameters');
    return this.getRuntimeStatus({});
  }

  // ---- Settings Remote intents. Every argument is validated by the Host; only pinned IDs are accepted. ----

  async downloadArtifact(artifactId: string, confirmed: boolean): Promise<MediaRuntimeStatus> {
    if (arguments.length !== 2) throw invalid('downloadArtifact requires exactly artifactId and confirmed');
    const artifact = boundedId(artifactId, 'artifactId');
    if (typeof confirmed !== 'boolean') throw invalid('confirmed must be boolean');
    return this.#runtimeAction({ action: 'download', artifactId: artifact, confirmed });
  }

  async retryDownload(artifactId: string, confirmed: boolean): Promise<MediaRuntimeStatus> {
    if (arguments.length !== 2) throw invalid('retryDownload requires exactly artifactId and confirmed');
    const artifact = boundedId(artifactId, 'artifactId');
    if (typeof confirmed !== 'boolean') throw invalid('confirmed must be boolean');
    return this.#runtimeAction({ action: 'retry-download', artifactId: artifact, confirmed });
  }

  async cancelDownload(artifactId: string): Promise<MediaRuntimeStatus> {
    if (arguments.length !== 1) throw invalid('cancelDownload requires exactly artifactId');
    return this.#runtimeAction({ action: 'cancel-download', artifactId: boundedId(artifactId, 'artifactId') });
  }

  async selectTier(tierId: string): Promise<MediaRuntimeStatus> {
    if (arguments.length !== 1) throw invalid('selectTier requires exactly tierId');
    return this.#runtimeAction({ action: 'select-tier', tierId: boundedId(tierId, 'tierId', 64) });
  }

  async selectRuntime(runtimeId: string): Promise<MediaRuntimeStatus> {
    if (arguments.length !== 1) throw invalid('selectRuntime requires exactly runtimeId');
    return this.#runtimeAction({ action: 'select-runtime', runtimeId: boundedId(runtimeId, 'runtimeId') });
  }

  async removeArtifact(artifactId: string): Promise<MediaRuntimeStatus> {
    if (arguments.length !== 1) throw invalid('removeArtifact requires exactly artifactId');
    return this.#runtimeAction({ action: 'remove-artifact', artifactId: boundedId(artifactId, 'artifactId') });
  }

  async removeAllArtifacts(): Promise<MediaRuntimeStatus> {
    if (arguments.length !== 0) throw invalid('removeAllArtifacts does not accept parameters');
    return this.#runtimeAction({ action: 'remove-all-artifacts' });
  }

  async runSmokeTest(): Promise<MediaRuntimeStatus> {
    if (arguments.length !== 0) throw invalid('runSmokeTest does not accept parameters');
    return this.#runtimeAction({ action: 'smoke-test' });
  }
}

// The Typert Gateway reads these versioned markers from the service prototype in source mode.
// Settings reads status and sends model-management intents through these direct endpoints. The Host validates
// every argument before translating it to a MediaAdministration runtime action over the worker.
Object.defineProperty(MediaService.prototype, '@deepseek-ai/dsh-typert-protocol/remote-methods', {
  configurable: true,
  value: Object.freeze({
    version: 1,
    methods: Object.freeze([
      Object.freeze({ method: 'status', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'downloadArtifact', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'retryDownload', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'cancelDownload', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'selectTier', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'selectRuntime', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'removeArtifact', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'removeAllArtifacts', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'runSmokeTest', invocation: Object.freeze({ kind: 'direct' }) }),
    ]),
  }),
});
