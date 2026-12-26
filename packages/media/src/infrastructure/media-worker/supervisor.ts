/**
 * Host-side supervisor and MediaWorker client for the plugin-owned Rust media worker.
 * This is the separately named runtime infrastructure module: it may spawn and supervise the
 * fixed worker binary, but it carries no media business rules and no business SQL.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DomainError } from 'dsh-copilot-contracts';
import type {
  ArtifactRef, CallCtx, DomainErrorInfo, HostInfer, HostInferOperation, HostInferRequest, HostInferResult, JsonValue,
  MediaWorker, MediaWorkerCancelTarget, MediaWorkerCredit,
  MediaWorkerExitInfo, MediaWorkerJobEvent, MediaWorkerPullOptions, MediaWorkerReady,
  MediaWorkerRequestOptions, MediaWorkerSnapshot, MediaWorkerState, ModelTarget,
} from 'dsh-copilot-contracts';
import { cborByteLength } from './cbor.ts';
import type { CborValue } from './cbor.ts';
import {
  FLAG_CONTROL, MEDIA_WORKER_CAPABILITIES, MEDIA_WORKER_DEFAULT_HOST_INFER_TIMEOUT_MS, MEDIA_WORKER_DEFAULT_PULL_MAX_BYTES,
  MEDIA_WORKER_MAX_HOST_INFER_RESPONSE_BYTES, MEDIA_WORKER_MAX_HOST_INFER_TIMEOUT_MS,
  MEDIA_WORKER_MAX_ARTIFACT_BYTES, MEDIA_WORKER_MAX_FRAME_BYTES, MEDIA_WORKER_MAX_PROTOCOL_VERSION,
  MEDIA_WORKER_MIN_PROTOCOL_VERSION, MEDIA_WORKER_PROTOCOL_VERSION, MEDIA_WORKER_REQUIRED_CAPABILITIES,
  MEDIA_WORKER_SCHEMA_VERSION, MediaWorkerFrameDecoder, encodeMessage, protocolMismatch,
} from './protocol.ts';
import type { HelloMessage, InferReqMessage, WireMessage } from './protocol.ts';
import { killProcessTree } from './process-tree.ts';

/** Explicit host-owned reverse inference endpoint. The host chooses provider/model/credentials. */
export interface MediaWorkerHostInferConfig {
  readonly port: HostInfer;
  readonly target: ModelTarget;
  /**
   * Operations this port declares. Omitted means classify + embed only; `complete` (anonymous
   * speaker diarization) is opt-in and must be listed explicitly. Availability is negotiated per
   * operation from this declaration (and must match what the port actually implements).
   */
  readonly operations?: readonly HostInferOperation[];
}

export interface MediaWorkerSupervisorOptions {
  /** Defaults to the fixed packaged binary under packages/media/bin/<platform>-<arch>/. */
  readonly binaryPath?: string;
  /** Argument vector for the fixed binary; tests use a fake-worker script with an absolute node path. */
  readonly workerArgs?: readonly string[];
  readonly idleTimeoutMs?: number;
  readonly handshakeTimeoutMs?: number;
  readonly drainTimeoutMs?: number;
  readonly stopGraceMs?: number;
  readonly deadlineGraceMs?: number;
  readonly maxFrameBytes?: number;
  readonly maxArtifactBytes?: number;
  /** Extra environment for fault-injection test hooks; production passes none. */
  readonly env?: Readonly<Record<string, string>>;
  /** Explicit `HostInfer` port + logical target; absent means the host-infer capability is not offered. */
  readonly hostInfer?: MediaWorkerHostInferConfig;
}

interface PendingBase {
  id: number;
  generation: number;
  settled: boolean;
  timer?: NodeJS.Timeout | undefined;
  abortCleanup?: (() => void) | undefined;
}

interface PendingRequest extends PendingBase {
  readonly kind: 'request';
  readonly method: string;
  readonly params: JsonValue | undefined;
  readonly jobId?: string;
  readonly options: MediaWorkerRequestOptions;
  readonly resolve: (value: JsonValue) => void;
  readonly reject: (error: unknown) => void;
  retriesLeft: number;
  readonly idempotent: boolean;
  /**
   * Host-authenticated call context copied from the original host request params before the
   * frame was written to the worker. HostInfer calls must use this snapshot, never a CallCtx
   * rebuilt from worker-returned data (the worker is not an identity authority).
   */
  hostCtx?: CallCtx;
}

/** Copy the host-supplied identity material out of the original request params, ignoring the
 * live signal (the supervisor creates its own AbortSignal per inference). */
function hostCallCtxFromParams(params: JsonValue | undefined): CallCtx | undefined {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) return undefined;
  const raw = (params as { readonly [key: string]: JsonValue }).ctx;
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const ctx = raw as { readonly [key: string]: JsonValue };
  const actor = ctx['actor'];
  if (actor === null || actor === undefined || typeof actor !== 'object' || Array.isArray(actor)) return undefined;
  if (typeof ctx['purpose'] !== 'string' || typeof ctx['requestId'] !== 'string') return undefined;
  const deadline = ctx['deadline'];
  if (deadline !== undefined && typeof deadline !== 'string') return undefined;
  return {
    actor: actor as unknown as CallCtx['actor'],
    purpose: ctx['purpose'] as CallCtx['purpose'],
    requestId: ctx['requestId'],
    ...(deadline === undefined ? {} : { deadline }),
  };
}

interface PullReady {
  readonly data: Uint8Array;
  readonly eof: boolean;
  readonly totalBytes: number;
  readonly offset: number;
}

interface PendingPull extends PendingBase {
  readonly kind: 'pull';
  readonly jobId: string;
  readonly artifactId: string;
  readonly offset: number;
  readonly maxBytes: number;
  readonly expectedTotalBytes: number;
  readonly options: MediaWorkerPullOptions;
  readonly resolve: (value: PullReady) => void;
  readonly reject: (error: unknown) => void;
}

type Pending = PendingRequest | PendingPull;

interface JobContext {
  readonly jobId: string;
  readonly reqId: number;
  readonly onEvent?: (event: MediaWorkerJobEvent) => void;
  lastSeq: number;
  accepted: boolean;
  readonly autoCredit: boolean;
  readonly eventWindow: number;
  readonly byteWindow: number;
  eventsGranted: number;
  eventsConsumed: number;
  bytesGranted: number;
  bytesConsumed: number;
}

interface HandshakeSettler {
  readonly generation: number;
  readonly resolve: (value: MediaWorkerReady) => void;
  readonly reject: (error: unknown) => void;
}

interface PendingHostInfer {
  settled: boolean;
  readonly controller: AbortController;
  timer?: NodeJS.Timeout | undefined;
}

const MAX_PENDING_HOST_INFERS = 16;

const MAX_PULL_CHUNK_BYTES = 512 * 1024;
const MAX_EVENT_WINDOW = 1_000_000;
const DEFAULT_EVENT_WINDOW = 8;
const DEFAULT_BYTE_WINDOW = 1024 * 1024;

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInt(value: unknown): value is number {
  return isNonNegativeSafeInt(value) && value > 0;
}

function fromErrorInfo(info: DomainErrorInfo): DomainError {
  return new DomainError(info.code, info.message, {
    retryable: info.retryable,
    ...(info.details === undefined ? {} : { details: info.details }),
  });
}

/** Fixed packaged binary location; never accepts a model/user-supplied path. */
export function defaultMediaWorkerBinaryPath(): string {
  const executable = process.platform === 'win32' ? 'dsh-copilot-media-worker.exe' : 'dsh-copilot-media-worker';
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const packageRoot = resolve(moduleDir, '..', '..', '..');
  return join(packageRoot, 'bin', process.platform + '-' + process.arch, executable);
}

export function methodPolicy(method: string): { readonly idempotent: boolean; readonly requiresIdempotencyKey: boolean } {
  if (method === 'status' || method === 'ping' || method === 'stream' || method === 'media.overview' || method === 'media.search') {
    return { idempotent: true, requiresIdempotencyKey: false };
  }
  if (method === 'test.effect' || method === 'media.open' || method === 'media.read' || method === 'media.inspect'
    || method === 'media.search.index' || method === 'media.search.consistency' || method === 'media.search.embedding'
    || method === 'media.admin.runtime' || method === 'media.admin.maintain'
    || method === 'media.admin.index' || method === 'media.admin.analyze' || method === 'media.admin.music' || method === 'media.admin.inspectDelivery'
    || method === 'media.admin.access' || method === 'media.admin.recon') {
    return { idempotent: false, requiresIdempotencyKey: true };
  }
  // Future side-effecting methods must declare their policy here; unknown methods go to the
  // worker, receive UNSUPPORTED, and are never retried automatically.
  return { idempotent: false, requiresIdempotencyKey: false };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => { setTimeout(resolvePromise, ms); });
}

/**
 * One supervisor owns at most one live worker generation; one plugin instance owns one supervisor.
 * Pending calls fail with WORKER_CRASHED on unexpected exit and are never silently replayed.
 */
export class MediaWorkerSupervisor implements MediaWorker {
  private stateValue: MediaWorkerState = 'stopped';
  private child: ChildProcessWithoutNullStreams | null = null;
  private decoder: MediaWorkerFrameDecoder | null = null;
  private handshakeInfo: MediaWorkerReady | null = null;
  private handshakeSettler: HandshakeSettler | null = null;
  private handshakeTimer: NodeJS.Timeout | null = null;
  private startPromise: Promise<MediaWorkerReady> | null = null;
  private generation = 0;
  private generationCounter = 0;
  private nextReqId = 1;
  private spawnCount = 0;
  private restartCount = 0;
  private lastExit: MediaWorkerExitInfo | null = null;
  private expectedExit = false;
  private closed = false;
  private draining = false;
  private closePromise: Promise<void> | null = null;
  private readonly pending = new Map<number, Pending>();
  private readonly jobs = new Map<string, JobContext>();
  private readonly abandonedReqIds = new Set<number>();
  private readonly abandonedJobs = new Set<string>();
  private idleTimer: NodeJS.Timeout | null = null;
  private exitWaiters: Array<() => void> = [];
  private pendingWaiters: Array<() => void> = [];

  private readonly binaryPath: string;
  private readonly workerArgs: readonly string[];
  private readonly idleTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly drainTimeoutMs: number;
  private readonly stopGraceMs: number;
  private readonly deadlineGraceMs: number;
  private readonly maxFrameBytes: number;
  private readonly maxArtifactBytes: number;
  private readonly extraEnv: Readonly<Record<string, string>>;
  private readonly hostInfer: MediaWorkerHostInferConfig | undefined;
  private readonly pendingInfers = new Map<number, PendingHostInfer>();

  constructor(options: MediaWorkerSupervisorOptions = {}) {
    this.binaryPath = options.binaryPath ?? defaultMediaWorkerBinaryPath();
    this.workerArgs = options.workerArgs === undefined ? [] : [...options.workerArgs];
    this.idleTimeoutMs = options.idleTimeoutMs ?? 30_000;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 5_000;
    this.drainTimeoutMs = options.drainTimeoutMs ?? 5_000;
    this.stopGraceMs = options.stopGraceMs ?? 750;
    this.deadlineGraceMs = options.deadlineGraceMs ?? 250;
    this.maxFrameBytes = options.maxFrameBytes ?? MEDIA_WORKER_MAX_FRAME_BYTES;
    this.maxArtifactBytes = options.maxArtifactBytes ?? MEDIA_WORKER_MAX_ARTIFACT_BYTES;
    this.extraEnv = options.env ?? {};
    this.hostInfer = options.hostInfer;
  }

  get state(): MediaWorkerState { return this.stateValue; }

  get pid(): number | null { return this.child?.pid ?? null; }

  snapshot(): MediaWorkerSnapshot {
    return {
      state: this.stateValue,
      pid: this.pid,
      generation: this.generation,
      spawnCount: this.spawnCount,
      restartCount: this.restartCount,
      activeRequests: this.pending.size,
      lastExit: this.lastExit,
    };
  }

  async start(): Promise<MediaWorkerReady> {
    if (this.closed) throw new DomainError('UNAVAILABLE', 'media worker is closed');
    if (this.draining) throw new DomainError('BUSY', 'media worker is draining');
    if (this.stateValue === 'ready' && this.handshakeInfo !== null) return this.handshakeInfo;
    if (this.startPromise !== null) return this.startPromise;
    const promise = this.spawnAndHandshake();
    this.startPromise = promise;
    try {
      return await promise;
    } finally {
      if (this.startPromise === promise) this.startPromise = null;
    }
  }

  private spawnAndHandshake(): Promise<MediaWorkerReady> {
    this.clearIdleTimer();
    this.abortAllHostInfers();
    if (this.stateValue === 'crashed') this.restartCount += 1;
    this.stateValue = 'starting';
    this.expectedExit = false;
    const generation = ++this.generationCounter;
    this.generation = generation;
    this.nextReqId = 1;
    this.decoder = new MediaWorkerFrameDecoder(this.maxFrameBytes);
    this.abandonedReqIds.clear();
    this.abandonedJobs.clear();
    this.jobs.clear();
    this.handshakeInfo = null;
    const token = randomBytes(32).toString('hex');
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.binaryPath, [...this.workerArgs], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: this.workerEnv(token),
        windowsHide: true,
        detached: process.platform !== 'win32',
        shell: false,
      });
    } catch {
      this.stateValue = 'crashed';
      return Promise.reject(new DomainError('UNAVAILABLE', 'media worker failed to start'));
    }
    this.child = child;
    this.spawnCount += 1;
    child.stdin.on('error', () => { /* EPIPE after an exit is reported through the close event */ });
    child.stdout.on('data', (chunk: Buffer) => this.onStdout(generation, child, chunk));
    child.stderr.on('data', () => { /* drain sanitized worker logs; never surface them in errors */ });
    child.on('error', () => this.onChildError(generation, child));
    child.on('close', (code, signal) => this.onExit(generation, child, code, signal));

    return new Promise<MediaWorkerReady>((resolvePromise, rejectPromise) => {
      this.handshakeSettler = { generation, resolve: resolvePromise, reject: rejectPromise };
      this.handshakeTimer = setTimeout(() => {
        if (this.handshakeSettler?.generation === generation) {
          this.protocolViolation(generation, new DomainError('DEADLINE_EXCEEDED', 'media worker handshake timed out'));
        }
      }, this.handshakeTimeoutMs);
      this.handshakeTimer.unref?.();
      const hello: HelloMessage = {
        type: 'hello', token,
        protocolMin: MEDIA_WORKER_MIN_PROTOCOL_VERSION, protocolMax: MEDIA_WORKER_MAX_PROTOCOL_VERSION,
        schemaVersion: MEDIA_WORKER_SCHEMA_VERSION,
        capabilities: [...MEDIA_WORKER_CAPABILITIES].filter((capability) => this.advertisesCapability(capability)),
        requiredCapabilities: [...MEDIA_WORKER_REQUIRED_CAPABILITIES],
        client: { name: 'dsh-copilot-media', version: '0.0.0' },
      };
      try {
        if (!this.writeMessage(hello)) {
          this.protocolViolation(generation, new DomainError('UNAVAILABLE', 'media worker stdin is not writable'));
        }
      } catch {
        this.protocolViolation(generation, new DomainError('INVALID_INPUT', 'media worker handshake could not be encoded'));
      }
    });
  }

  private workerEnv(token: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    if (process.platform === 'win32') {
      for (const key of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP'] as const) {
        const value = process.env[key];
        if (value !== undefined) env[key] = value;
      }
    }
    for (const [key, value] of Object.entries(this.extraEnv)) env[key] = value;
    // The child receives only SystemRoot/WINDIR/TEMP/TMP (Windows), the explicit allow-listed extraEnv
    // (media DB path, manifest path, PATH, optional ffmpeg and host-owned Whisper path settings), and a per-spawn random token.
    env.DSH_MEDIA_WORKER_TOKEN = token;
    return env;
  }

  private writeMessage(message: WireMessage): boolean {
    const child = this.child;
    if (child === null || child.stdin.destroyed || !child.stdin.writable) return false;
    let bytes: Buffer;
    try {
      bytes = encodeMessage(message, this.maxFrameBytes);
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError('INVALID_INPUT', 'media worker message could not be encoded');
    }
    try {
      child.stdin.write(bytes);
      return true;
    } catch {
      return false;
    }
  }

  private onStdout(generation: number, child: ChildProcessWithoutNullStreams, chunk: Buffer): void {
    if (generation !== this.generation || child !== this.child) return;
    let frames;
    try {
      frames = this.decoder?.push(chunk) ?? [];
    } catch (error) {
      this.protocolViolation(generation, error);
      return;
    }
    for (const frame of frames) {
      if (generation !== this.generation) return;
      try {
        this.handleMessage(generation, frame.message);
      } catch (error) {
        this.protocolViolation(generation, error);
        return;
      }
    }
  }

  private handleMessage(generation: number, message: WireMessage): void {
    switch (message.type) {
      case 'ready': {
        if (this.handshakeSettler === null || this.handshakeSettler.generation !== generation) {
          throw protocolMismatch('media worker sent a duplicate ready handshake');
        }
        this.handleReady(message);
        return;
      }
      case 'fail': {
        if (message.id === undefined) {
          if (this.handshakeSettler !== null && message.jobId === undefined) {
            const error = fromErrorInfo(message.error);
            this.failHandshake(error);
            this.expectedExit = true;
            const child = this.child;
            if (child !== null) killProcessTree(child);
            return;
          }
          throw protocolMismatch('media worker sent an unaddressed fail message');
        }
        const pending = this.pending.get(message.id);
        if (pending === undefined) {
          if (this.abandonedReqIds.has(message.id) || (message.jobId !== undefined && this.abandonedJobs.has(message.jobId))) return;
          throw protocolMismatch('media worker failed an unknown request');
        }
        if (pending.kind === 'pull') {
          this.settlePullError(pending, fromErrorInfo(message.error), false);
          return;
        }
        this.handleRequestFailure(pending, message.error);
        return;
      }
      case 'accepted': {
        const job = this.jobs.get(message.jobId);
        if (job === undefined) {
          if (this.abandonedJobs.has(message.jobId)) return;
          throw protocolMismatch('media worker accepted an unknown job');
        }
        if (job.reqId !== message.id || !this.pending.has(message.id)) throw protocolMismatch('media worker accepted a mismatched request');
        job.accepted = true;
        return;
      }
      case 'event': {
        const job = this.jobs.get(message.jobId);
        if (job === undefined) {
          if (this.abandonedJobs.has(message.jobId)) return;
          throw protocolMismatch('media worker emitted an event for an unknown job');
        }
        if (job.reqId !== message.id) throw protocolMismatch('media worker event has a mismatched request id');
        if (message.seq !== job.lastSeq + 1) throw protocolMismatch('media worker event sequence is not strictly increasing');
        job.lastSeq = message.seq;
        try {
          job.onEvent?.({ reqId: message.id, jobId: message.jobId, seq: message.seq, data: message.data });
        } catch { /* a consumer exception must not corrupt the protocol reader */ }
        this.accountEventCredit(job, message.data);
        return;
      }
      case 'blob': {
        const pending = this.pending.get(message.id);
        if (pending === undefined) {
          if (this.abandonedReqIds.has(message.id)) return;
          throw protocolMismatch('media worker sent a blob for an unknown pull');
        }
        if (pending.kind !== 'pull') throw protocolMismatch('media worker sent a blob for a non-pull request');
        if (message.artifactId !== pending.artifactId || message.offset !== pending.offset) throw protocolMismatch('media worker blob is for the wrong artifact or offset');
        if (message.totalBytes !== pending.expectedTotalBytes) throw protocolMismatch('media worker blob total does not match the artifact reference');
        if (message.data.length > pending.maxBytes) throw protocolMismatch('media worker blob exceeds the pull maximum');
        if (message.offset + message.data.length > pending.expectedTotalBytes) throw protocolMismatch('media worker blob overruns the artifact');
        if (message.eof !== (message.offset + message.data.length >= pending.expectedTotalBytes) && message.totalBytes > 0) throw protocolMismatch('media worker blob eof flag is inconsistent');
        if (message.totalBytes > 0 && message.data.length === 0) throw protocolMismatch('media worker blob made no progress');
        this.settlePullSuccess(pending, { data: message.data, eof: message.eof, totalBytes: message.totalBytes, offset: message.offset });
        return;
      }
      case 'done': {
        const pending = this.pending.get(message.id);
        if (pending === undefined) {
          if (this.abandonedReqIds.has(message.id)) return;
          throw protocolMismatch('media worker completed an unknown request');
        }
        if (pending.kind !== 'request') throw protocolMismatch('media worker completed a pull request with done');
        if (pending.jobId !== message.jobId) throw protocolMismatch('media worker done message has a mismatched job id');
        this.settleRequestSuccess(pending, message.result);
        return;
      }
      case 'inferReq': {
        this.handleInferRequest(message);
        return;
      }
      case 'inferCancel': {
        this.handleInferCancel(message.id);
        return;
      }
      case 'inferRes':
      case 'inferFail': {
        throw protocolMismatch('media worker sent a host-only message type');
      }
      case 'hello':
      case 'req':
      case 'credit':
      case 'cancel':
      case 'pull': {
        throw protocolMismatch('media worker sent a host-only message type');
      }
      default: {
        throw protocolMismatch('media worker sent an invalid message type');
      }
    }
  }

  private advertisesCapability(capability: string): boolean {
    if (!capability.startsWith('host-infer')) return true;
    const config = this.hostInfer;
    if (config === undefined) return false;
    if (capability === 'host-infer') return true;
    const operations = config.operations;
    if (capability === 'host-infer.classify') return operations === undefined || operations.includes('classify');
    if (capability === 'host-infer.embed') return operations === undefined || operations.includes('embed');
    // `complete` (anonymous speaker diarization) is opt-in: never advertised unless declared.
    if (capability === 'host-infer.complete') return operations !== undefined && operations.includes('complete');
    return false;
  }

  private handleInferRequest(message: InferReqMessage): void {
    const config = this.hostInfer;
    if (config === undefined || this.handshakeInfo === null || !this.handshakeInfo.capabilities.includes('host-infer')) {
      throw protocolMismatch('media worker requested host inference without a negotiated capability');
    }
    if (config.operations !== undefined && !config.operations.includes(message.operation)) {
      this.writeInferFail(message.id, new DomainError('UNSUPPORTED', 'host inference operation is not configured'));
      return;
    }
    if (this.pendingInfers.has(message.id)) throw protocolMismatch('media worker reused an outstanding inference request id');
    if (this.pendingInfers.size >= MAX_PENDING_HOST_INFERS) {
      this.writeInferFail(message.id, new DomainError('BUSY', 'host inference is busy', { retryable: true }));
      return;
    }
    // Bind by the worker-issued parent request id to our own pending request snapshot. The
    // actor/purpose/deadline claims inside `ctx` are never trusted: a tampered ctx cannot change
    // identity, and an unknown or non-request parent id fails closed without calling the port.
    // Resolve the binding BEFORE allocating a pending-inference entry or timer: a rejected/forged
    // parent must never leak a timer or consume one of the bounded inference slots.
    const snapshot = this.pending.get(message.parentRequestId);
    const hostCtx = snapshot?.kind === 'request' ? snapshot.hostCtx : undefined;
    if (hostCtx === undefined) {
      this.writeInferFail(message.id, new DomainError('FORBIDDEN', 'host inference is not bound to an authenticated host call'));
      return;
    }
    // The host-issued CallCtx deadline is authoritative for the supervisor timer; the worker frame's
    // own timeoutMs/deadlineMs claims never replace it while a host deadline is present.
    const budgetMs = this.inferBudgetMs(message, hostCtx);
    const controller = new AbortController();
    const entry: PendingHostInfer = { settled: false, controller };
    this.pendingInfers.set(message.id, entry);
    entry.timer = setTimeout(() => {
      this.finishInferFailure(message.id, new DomainError('DEADLINE_EXCEEDED', 'host inference exceeded its deadline', { retryable: true }));
    }, budgetMs);
    entry.timer.unref?.();
    const ctx: CallCtx = {
      actor: hostCtx.actor,
      purpose: hostCtx.purpose,
      requestId: hostCtx.requestId,
      ...(hostCtx.deadline === undefined ? {} : { deadline: hostCtx.deadline }),
      signal: controller.signal,
    };
    const request: HostInferRequest = {
      operation: message.operation,
      target: config.target,
      input: message.input,
      ...(message.timeoutMs === undefined ? {} : { timeoutMs: message.timeoutMs }),
    };
    let promise: Promise<HostInferResult>;
    try {
      promise = Promise.resolve(config.port.infer(request, ctx));
    } catch (error) {
      this.finishInferFailure(message.id, this.hostInferFailure(error));
      return;
    }
    promise.then(
      (result) => { this.finishInferSuccess(message.id, result); },
      (error) => { this.finishInferFailure(message.id, this.hostInferFailure(error)); },
    );
  }

  /** Budget for the supervisor's host-inference timeout. A host-issued CallCtx deadline is
   *  authoritative; worker frame timeoutMs/deadlineMs are only a fallback when the host gave none. */
  private inferBudgetMs(message: InferReqMessage, hostCtx: CallCtx): number {
    if (hostCtx.deadline !== undefined) {
      const at = Date.parse(hostCtx.deadline);
      if (Number.isFinite(at)) return Math.max(0, Math.min(MEDIA_WORKER_MAX_HOST_INFER_TIMEOUT_MS, at - Date.now()));
    }
    if (message.timeoutMs === undefined && message.deadlineMs === undefined) return MEDIA_WORKER_DEFAULT_HOST_INFER_TIMEOUT_MS;
    const candidates: number[] = [MEDIA_WORKER_MAX_HOST_INFER_TIMEOUT_MS];
    if (message.timeoutMs !== undefined && message.timeoutMs > 0) candidates.push(message.timeoutMs);
    if (message.deadlineMs !== undefined && message.deadlineMs > 0) candidates.push(message.deadlineMs);
    return Math.max(0, Math.min(...candidates));
  }

  private hostInferFailure(error: unknown): DomainError {
    if (error instanceof DomainError) return error;
    return new DomainError('HOST_PORT_FAILED', 'host inference port failed', { retryable: true });
  }

  private handleInferCancel(id: number): void {
    const entry = this.pendingInfers.get(id);
    if (entry === undefined || entry.settled) return;
    entry.settled = true;
    if (entry.timer !== undefined) { clearTimeout(entry.timer); entry.timer = undefined; }
    this.pendingInfers.delete(id);
    try { entry.controller.abort(); } catch { /* abort listeners must not break the protocol reader */ }
  }

  private writeInferFail(id: number, error: DomainError): void {
    // Diagnostics from a provider may carry content; only the stable code and retryability cross the wire.
    try {
      this.writeMessage({
        type: 'inferFail', id,
        error: { code: error.code, message: 'host inference port failed', retryable: error.retryable },
      });
    } catch { /* the worker may already be gone; never retry */ }
  }

  private finishInferFailure(id: number, error: DomainError): void {
    const entry = this.pendingInfers.get(id);
    if (entry === undefined || entry.settled) return;
    entry.settled = true;
    if (entry.timer !== undefined) { clearTimeout(entry.timer); entry.timer = undefined; }
    this.pendingInfers.delete(id);
    try { entry.controller.abort(); } catch { /* abort listeners must not break protocol failure handling */ }
    this.writeInferFail(id, error);
  }

  private finishInferSuccess(id: number, result: HostInferResult): void {
    const entry = this.pendingInfers.get(id);
    if (entry === undefined || entry.settled) return;
    entry.settled = true;
    if (entry.timer !== undefined) { clearTimeout(entry.timer); entry.timer = undefined; }
    this.pendingInfers.delete(id);
    if (result === null || typeof result !== 'object' || !('output' in result)) {
      this.writeInferFail(id, new DomainError('HOST_PORT_FAILED', 'host inference port failed'));
      return;
    }
    let encodedBytes: number;
    try { encodedBytes = cborByteLength(result.output as CborValue); } catch {
      this.writeInferFail(id, new DomainError('HOST_PORT_FAILED', 'host inference port failed'));
      return;
    }
    if (encodedBytes > MEDIA_WORKER_MAX_HOST_INFER_RESPONSE_BYTES) {
      this.writeInferFail(id, new DomainError('MEDIA_BUDGET_EXCEEDED', 'host inference result exceeded the size budget'));
      return;
    }
    let usage: { inputTokens?: number; outputTokens?: number } | undefined;
    const rawUsage = result.usage;
    if (rawUsage !== undefined && rawUsage !== null && typeof rawUsage === 'object') {
      const inputTokens = rawUsage.inputTokens;
      const outputTokens = rawUsage.outputTokens;
      const candidate: { inputTokens?: number; outputTokens?: number } = {};
      if (isNonNegativeSafeInt(inputTokens)) candidate.inputTokens = inputTokens;
      if (isNonNegativeSafeInt(outputTokens)) candidate.outputTokens = outputTokens;
      if (candidate.inputTokens !== undefined || candidate.outputTokens !== undefined) usage = candidate;
    }
    try {
      this.writeMessage({ type: 'inferRes', id, result: { output: result.output, ...(usage === undefined ? {} : { usage }) } });
    } catch { /* worker gone or unencodable result: never fake success */ }
  }

  /** Abort every outstanding host inference call (worker exit, protocol violation, drain, close). */
  private abortAllHostInfers(): void {
    for (const entry of this.pendingInfers.values()) {
      entry.settled = true;
      if (entry.timer !== undefined) { clearTimeout(entry.timer); entry.timer = undefined; }
      try { entry.controller.abort(); } catch { /* abort listeners must not break cleanup */ }
    }
    this.pendingInfers.clear();
  }

  private handleReady(ready: MediaWorkerReady): void {
    if (ready.protocolVersion < MEDIA_WORKER_MIN_PROTOCOL_VERSION || ready.protocolVersion > MEDIA_WORKER_MAX_PROTOCOL_VERSION) {
      throw protocolMismatch('media worker protocol version is not supported');
    }
    if (ready.schemaVersion !== MEDIA_WORKER_SCHEMA_VERSION) throw protocolMismatch('media worker schema version is not supported');
    for (const required of MEDIA_WORKER_REQUIRED_CAPABILITIES) {
      if (!ready.capabilities.includes(required)) throw protocolMismatch('media worker is missing a required capability');
    }
    const settler = this.handshakeSettler;
    if (settler === null) throw protocolMismatch('media worker ready arrived without a pending handshake');
    this.clearHandshakeTimer();
    this.handshakeSettler = null;
    this.handshakeInfo = {
      protocolVersion: ready.protocolVersion,
      schemaVersion: ready.schemaVersion,
      build: { name: ready.build.name, version: ready.build.version, target: ready.build.target },
      capabilities: [...ready.capabilities],
      workerPid: ready.workerPid,
    };
    this.stateValue = 'ready';
    settler.resolve(this.handshakeInfo);
    this.armIdleTimer();
  }

  private failHandshake(error: unknown): void {
    const settler = this.handshakeSettler;
    this.handshakeSettler = null;
    this.clearHandshakeTimer();
    if (settler !== null) settler.reject(error);
  }

  private protocolViolation(generation: number, error: unknown): void {
    if (generation !== this.generation) return;
    const failure = error instanceof DomainError
      ? error
      : new DomainError('PROTOCOL_MISMATCH', 'media worker violated the wire protocol');
    this.failHandshake(failure);
    this.failAllPending(failure);
    this.clearIdleTimer();
    const child = this.child;
    if (child !== null) {
      this.expectedExit = false;
      killProcessTree(child);
      this.onExit(generation, child, null, null);
    } else {
      this.stateValue = 'crashed';
    }
  }

  private onChildError(generation: number, child: ChildProcessWithoutNullStreams): void {
    if (generation !== this.generation || child !== this.child) return;
    const error = new DomainError('UNAVAILABLE', 'media worker failed to start');
    this.failHandshake(error);
    this.failAllPending(error);
    this.expectedExit = false;
    this.onExit(generation, child, null, null);
  }

  private onExit(generation: number, child: ChildProcessWithoutNullStreams, code: number | null, signal: NodeJS.Signals | null): void {
    if (generation !== this.generation || child !== this.child) return;
    this.abortAllHostInfers();
    this.child = null;
    this.decoder = null;
    this.handshakeInfo = null;
    this.clearHandshakeTimer();
    this.clearIdleTimer();
    const expected = this.expectedExit;
    this.expectedExit = false;
    this.lastExit = { code, signal, expected };
    this.failHandshake(new DomainError('WORKER_CRASHED', 'media worker exited before the handshake completed'));
    if (!expected) {
      this.stateValue = 'crashed';
      this.failAllPending(new DomainError('WORKER_CRASHED', 'media worker exited before completing the request'));
    } else {
      this.stateValue = 'stopped';
      if (this.pending.size > 0) this.failAllPending(new DomainError('CANCELLED', 'media worker was stopped'));
    }
    this.jobs.clear();
    this.notifyExitWaiters();
    this.notifyPendingWaiters();
  }

  private failAllPending(error: unknown): void {
    this.abortAllHostInfers();
    if (this.pending.size === 0) {
      this.jobs.clear();
      return;
    }
    const all = [...this.pending.values()];
    this.pending.clear();
    this.jobs.clear();
    this.abandonedReqIds.clear();
    this.abandonedJobs.clear();
    for (const pending of all) {
      if (pending.settled) continue;
      pending.settled = true;
      this.clearPendingResources(pending);
      pending.reject(error);
    }
    this.notifyPendingWaiters();
  }

  private clearPendingResources(pending: Pending): void {
    if (pending.timer !== undefined) { clearTimeout(pending.timer); pending.timer = undefined; }
    if (pending.abortCleanup !== undefined) {
      const cleanup = pending.abortCleanup;
      pending.abortCleanup = undefined;
      try { cleanup(); } catch { /* signal may already be gone */ }
    }
  }

  private settleRequestSuccess(pending: PendingRequest, result: JsonValue): void {
    if (pending.settled) return;
    pending.settled = true;
    this.clearPendingResources(pending);
    this.pending.delete(pending.id);
    if (pending.jobId !== undefined) {
      const job = this.jobs.get(pending.jobId);
      if (job !== undefined && job.reqId === pending.id) this.jobs.delete(pending.jobId);
    }
    pending.resolve(result);
    this.notifyPendingWaiters();
    this.armIdleTimer();
  }

  private settleRequestError(pending: PendingRequest, error: unknown, abandon: boolean): void {
    if (pending.settled) return;
    pending.settled = true;
    this.clearPendingResources(pending);
    if (this.pending.get(pending.id) === pending) this.pending.delete(pending.id);
    if (pending.jobId !== undefined) {
      const job = this.jobs.get(pending.jobId);
      if (job !== undefined && job.reqId === pending.id) this.jobs.delete(pending.jobId);
      if (abandon) this.abandonedJobs.add(pending.jobId);
    }
    if (abandon) this.abandonedReqIds.add(pending.id);
    pending.reject(error);
    this.notifyPendingWaiters();
    this.armIdleTimer();
  }

  private settlePullSuccess(pending: PendingPull, value: PullReady): void {
    if (pending.settled) return;
    pending.settled = true;
    this.clearPendingResources(pending);
    this.pending.delete(pending.id);
    pending.resolve(value);
    this.notifyPendingWaiters();
    this.armIdleTimer();
  }

  private settlePullError(pending: PendingPull, error: unknown, abandon: boolean): void {
    if (pending.settled) return;
    pending.settled = true;
    this.clearPendingResources(pending);
    if (this.pending.get(pending.id) === pending) this.pending.delete(pending.id);
    if (abandon) this.abandonedReqIds.add(pending.id);
    pending.reject(error);
    this.notifyPendingWaiters();
    this.armIdleTimer();
  }

  private handleRequestFailure(pending: PendingRequest, info: DomainErrorInfo): void {
    if (pending.settled) return;
    const retryable = info.retryable && pending.idempotent || info.retryable && pending.options.idempotencyKey !== undefined;
    if (info.retryable && retryable && pending.retriesLeft > 0 && pending.jobId === undefined && pending.options.signal?.aborted !== true) {
      this.clearPendingResources(pending);
      this.pending.delete(pending.id);
      pending.id = 0;
      pending.generation = 0;
      pending.retriesLeft -= 1;
      this.dispatchRequest(pending);
      return;
    }
    this.settleRequestError(pending, fromErrorInfo(info), false);
  }

  private accountEventCredit(job: JobContext, data: JsonValue): void {
    job.eventsConsumed += 1;
    try { job.bytesConsumed += cborByteLength(data as CborValue); } catch { /* decoded data always re-encodes */ }
    if (!job.autoCredit) return;
    const outstandingEvents = job.eventsGranted - job.eventsConsumed;
    const outstandingBytes = job.bytesGranted - job.bytesConsumed;
    if (outstandingEvents <= Math.max(1, Math.floor(job.eventWindow / 2)) || outstandingBytes <= Math.floor(job.byteWindow / 2)) {
      const events = Math.max(0, job.eventWindow - outstandingEvents);
      const bytes = Math.max(0, job.byteWindow - outstandingBytes);
      if (events > 0 || bytes > 0) this.sendCreditForJob(job, events, bytes);
    }
  }

  private sendCreditForJob(job: JobContext, events: number, bytes: number): boolean {
    try {
      if (!this.writeMessage({ type: 'credit', jobId: job.jobId, events, bytes })) return false;
    } catch { return false; }
    job.eventsGranted += events;
    job.bytesGranted += bytes;
    return true;
  }

  private dispatchRequest(pending: PendingRequest): void {
    if (pending.generation !== 0 && pending.generation !== this.generation) {
      this.settleRequestError(pending, new DomainError('WORKER_CRASHED', 'media worker generation changed before the request was sent'), false);
      return;
    }
    if (this.nextReqId > 0xffff_ffff) {
      this.settleRequestError(pending, new DomainError('INTERNAL', 'media worker request id space is exhausted'), false);
      return;
    }
    const id = this.nextReqId;
    this.nextReqId += 1;
    pending.id = id;
    pending.generation = this.generation;
    // Snapshot the host-issued CallCtx while the request is still host data. Inferences the worker
    // asks for later are bound back to this snapshot by the worker-issued parent request id (the
    // supervisor's own `req.id`), never trusted from the frame.
    const hostCtxSnapshot = hostCallCtxFromParams(pending.params);
    if (hostCtxSnapshot === undefined) delete pending.hostCtx;
    else pending.hostCtx = hostCtxSnapshot;
    this.pending.set(id, pending);
    let job: JobContext | undefined;
    if (pending.jobId !== undefined) {
      job = {
        jobId: pending.jobId, reqId: id, lastSeq: 0, accepted: false,
        ...(pending.options.onEvent === undefined ? {} : { onEvent: pending.options.onEvent }),
        autoCredit: pending.options.autoCredit !== false,
        eventWindow: pending.options.eventWindow ?? DEFAULT_EVENT_WINDOW,
        byteWindow: pending.options.byteWindow ?? DEFAULT_BYTE_WINDOW,
        eventsGranted: 0, eventsConsumed: 0, bytesGranted: 0, bytesConsumed: 0,
      };
      this.jobs.set(pending.jobId, job);
      this.abandonedJobs.delete(pending.jobId);
    }
    const request: WireMessage = {
      type: 'req', id, method: pending.method,
      ...(pending.params === undefined ? {} : { params: pending.params }),
      ...(pending.jobId === undefined ? {} : { jobId: pending.jobId }),
      ...(pending.options.deadlineMs === undefined ? {} : { deadlineMs: pending.options.deadlineMs }),
      ...(pending.options.idempotencyKey === undefined ? {} : { idempotencyKey: pending.options.idempotencyKey }),
    };
    try {
      if (!this.writeMessage(request)) {
        this.settleRequestError(pending, new DomainError('WORKER_CRASHED', 'media worker stdin is not writable'), false);
        return;
      }
      if (job !== undefined) this.sendCreditForJob(job, job.eventWindow, job.byteWindow);
    } catch (error) {
      const failure = error instanceof DomainError ? error : new DomainError('INVALID_INPUT', 'media worker request could not be encoded');
      this.settleRequestError(pending, failure, false);
      return;
    }
    this.armPendingTimers(pending);
  }

  private armPendingTimers(pending: Pending): void {
    const options = pending.options;
    const graceMs = options.deadlineGraceMs ?? this.deadlineGraceMs;
    const timeout = options.hostTimeoutMs ?? (options.deadlineMs === undefined ? undefined : options.deadlineMs + graceMs);
    if (timeout !== undefined) {
      pending.timer = setTimeout(() => {
        if (pending.settled) return;
        this.sendCancelForPending(pending, 'deadline');
        const error = new DomainError('DEADLINE_EXCEEDED', 'media worker request exceeded its deadline');
        if (pending.kind === 'request') this.settleRequestError(pending, error, true);
        else this.settlePullError(pending, error, true);
      }, Math.max(0, timeout));
      pending.timer.unref?.();
    }
    const signal = options.signal;
    if (signal !== undefined) {
      const handler = (): void => {
        if (pending.settled) return;
        this.sendCancelForPending(pending, 'aborted');
        const error = new DomainError('CANCELLED', 'media worker request was cancelled');
        if (pending.kind === 'request') this.settleRequestError(pending, error, true);
        else this.settlePullError(pending, error, true);
      };
      if (signal.aborted) {
        handler();
      } else {
        signal.addEventListener('abort', handler, { once: true });
        pending.abortCleanup = () => signal.removeEventListener('abort', handler);
      }
    }
  }

  private sendCancelForPending(pending: Pending, reason: string): void {
    if (this.child === null) return;
    try {
      this.writeMessage({
        type: 'cancel', id: pending.id, reason,
        ...(pending.kind === 'request' && pending.jobId !== undefined ? { jobId: pending.jobId } : {}),
      });
    } catch { /* best effort; the worker is being stopped or already gone */ }
  }

  private async requestInternal<T>(method: string, params: JsonValue | undefined, options: MediaWorkerRequestOptions): Promise<T> {
    if (typeof method !== 'string' || method.length === 0 || method.length > 256) {
      throw new DomainError('INVALID_INPUT', 'media worker method must be a bounded non-empty string');
    }
    if (this.closed) throw new DomainError('UNAVAILABLE', 'media worker is closed');
    if (this.draining) throw new DomainError('BUSY', 'media worker is draining');
    if (options.signal?.aborted) throw new DomainError('CANCELLED', 'media worker request was cancelled');
    const policy = methodPolicy(method);
    if (policy.requiresIdempotencyKey && (options.idempotencyKey === undefined || options.idempotencyKey.length === 0)) {
      throw new DomainError('INVALID_INPUT', 'side-effecting media worker methods require an idempotencyKey');
    }
    if (options.deadlineMs !== undefined && !isNonNegativeSafeInt(options.deadlineMs)) throw new DomainError('INVALID_INPUT', 'deadlineMs must be a non-negative integer');
    if (options.deadlineGraceMs !== undefined && !isNonNegativeSafeInt(options.deadlineGraceMs)) throw new DomainError('INVALID_INPUT', 'deadlineGraceMs must be a non-negative integer');
    if (options.hostTimeoutMs !== undefined && !isNonNegativeSafeInt(options.hostTimeoutMs)) throw new DomainError('INVALID_INPUT', 'hostTimeoutMs must be a non-negative integer');
    if (options.eventWindow !== undefined && (!isNonNegativeSafeInt(options.eventWindow) || options.eventWindow > MAX_EVENT_WINDOW)) throw new DomainError('INVALID_INPUT', 'eventWindow is out of range');
    if (options.byteWindow !== undefined && !isNonNegativeSafeInt(options.byteWindow)) throw new DomainError('INVALID_INPUT', 'byteWindow is out of range');
    let jobId: string | undefined = options.jobId;
    if (method === 'stream') {
      jobId = jobId ?? 'job-' + randomUUID();
    }
    if (jobId !== undefined && (typeof jobId !== 'string' || jobId.length === 0 || jobId.length > 128)) {
      throw new DomainError('INVALID_INPUT', 'media worker jobId must be a bounded non-empty string');
    }
    await this.start();
    if (this.closed) throw new DomainError('UNAVAILABLE', 'media worker is closed');
    if (this.draining) throw new DomainError('BUSY', 'media worker is draining');
    if (options.signal?.aborted) throw new DomainError('CANCELLED', 'media worker request was cancelled');
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const pending: PendingRequest = {
        kind: 'request', id: 0, generation: 0, settled: false, method, params, options,
        ...(jobId === undefined ? {} : { jobId }),
        resolve: (value) => resolvePromise(value as T), reject: rejectPromise,
        idempotent: policy.idempotent,
        retriesLeft: policy.idempotent || options.idempotencyKey !== undefined ? 1 : 0,
      };
      this.dispatchRequest(pending);
    });
  }

  async request<T = JsonValue>(method: string, params?: JsonValue, options: MediaWorkerRequestOptions = {}): Promise<T> {
    return this.requestInternal<T>(method, params, options);
  }

  cancel(target: MediaWorkerCancelTarget): void {
    if (target.reqId === undefined && target.jobId === undefined) {
      throw new DomainError('INVALID_INPUT', 'media worker cancel requires reqId or jobId');
    }
    if (this.stateValue !== 'ready' || this.child === null) return;
    try {
      this.writeMessage({
        type: 'cancel',
        ...(target.reqId === undefined ? {} : { id: target.reqId }),
        ...(target.jobId === undefined ? {} : { jobId: target.jobId }),
        ...(target.reason === undefined ? {} : { reason: target.reason }),
      });
    } catch { return; }
    const error = new DomainError('CANCELLED', 'media worker request was cancelled');
    const affected = [...this.pending.values()].filter((pending) =>
      (target.reqId !== undefined && pending.id === target.reqId) ||
      (target.jobId !== undefined && pending.kind === 'request' && pending.jobId === target.jobId));
    for (const pending of affected) {
      if (pending.kind === 'request') this.settleRequestError(pending, error, true);
      else this.settlePullError(pending, error, true);
    }
  }

  grantCredit(jobId: string, credit: MediaWorkerCredit): void {
    if (typeof jobId !== 'string' || jobId.length === 0) throw new DomainError('INVALID_INPUT', 'credit jobId is required');
    const events = credit.events ?? 0;
    const bytes = credit.bytes ?? 0;
    if (!isNonNegativeSafeInt(events) || !isNonNegativeSafeInt(bytes)) throw new DomainError('INVALID_INPUT', 'credit values must be non-negative integers');
    if (events === 0 && bytes === 0) return;
    if (this.stateValue !== 'ready' || this.child === null) throw new DomainError('UNAVAILABLE', 'media worker is not ready');
    const job = this.jobs.get(jobId);
    if (job !== undefined) {
      this.sendCreditForJob(job, events, bytes);
      return;
    }
    this.writeMessage({ type: 'credit', jobId, events, bytes });
  }

  async pullArtifact(ref: ArtifactRef, options: MediaWorkerPullOptions): Promise<Uint8Array> {
    if (typeof options?.jobId !== 'string' || options.jobId.length === 0) throw new DomainError('INVALID_INPUT', 'artifact pull requires a jobId');
    if (typeof ref.artifactId !== 'string' || ref.artifactId.length === 0 || ref.artifactId.length > 256) throw new DomainError('INVALID_INPUT', 'artifact reference id is invalid');
    if (typeof ref.mediaType !== 'string' || ref.mediaType.length === 0 || ref.mediaType.length > 128) throw new DomainError('INVALID_INPUT', 'artifact media type is invalid');
    if (!isNonNegativeSafeInt(ref.bytes) || ref.bytes > this.maxArtifactBytes) throw new DomainError('INVALID_INPUT', 'artifact size is out of range');
    if (typeof ref.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(ref.sha256)) throw new DomainError('INVALID_INPUT', 'artifact hash is invalid');
    if (options.signal?.aborted) throw new DomainError('CANCELLED', 'media worker artifact pull was cancelled');
    if (options.deadlineMs !== undefined && !isNonNegativeSafeInt(options.deadlineMs)) throw new DomainError('INVALID_INPUT', 'deadlineMs must be a non-negative integer');
    if (options.hostTimeoutMs !== undefined && !isNonNegativeSafeInt(options.hostTimeoutMs)) throw new DomainError('INVALID_INPUT', 'hostTimeoutMs must be a non-negative integer');
    if (options.deadlineGraceMs !== undefined && !isNonNegativeSafeInt(options.deadlineGraceMs)) throw new DomainError('INVALID_INPUT', 'deadlineGraceMs must be a non-negative integer');
    let maxBytes = Math.floor(options.maxBytes ?? MEDIA_WORKER_DEFAULT_PULL_MAX_BYTES);
    if (!isPositiveSafeInt(maxBytes)) throw new DomainError('INVALID_INPUT', 'artifact pull maxBytes must be positive');
    maxBytes = Math.min(maxBytes, MAX_PULL_CHUNK_BYTES);
    await this.start();
    const chunks: Uint8Array[] = [];
    let offset = 0;
    // One budget covers the whole multi-chunk pull, not every blob independently.
    const graceMs = options.deadlineGraceMs ?? this.deadlineGraceMs;
    const totalHostTimeoutMs = options.hostTimeoutMs ?? (options.deadlineMs === undefined ? undefined : options.deadlineMs + graceMs);
    const pullStartedAt = Date.now();
    try {
      while (true) {
        if (options.signal?.aborted) throw new DomainError('CANCELLED', 'media worker artifact pull was cancelled');
        const elapsed = Date.now() - pullStartedAt;
        if (totalHostTimeoutMs !== undefined && elapsed >= totalHostTimeoutMs) throw new DomainError('DEADLINE_EXCEEDED', 'media worker artifact pull exceeded its deadline');
        const chunkOptions: MediaWorkerPullOptions = {
          ...options,
          deadlineGraceMs: graceMs,
          ...(totalHostTimeoutMs === undefined ? {} : { hostTimeoutMs: Math.max(0, totalHostTimeoutMs - elapsed) }),
          ...(options.deadlineMs === undefined ? {} : { deadlineMs: Math.max(0, options.deadlineMs - elapsed) }),
        };
        if (this.stateValue !== 'ready' || this.child === null) throw new DomainError('WORKER_CRASHED', 'media worker exited during an artifact pull');
        if (ref.bytes > 0) {
          try {
            if (!this.writeMessage({ type: 'credit', jobId: options.jobId, events: 0, bytes: maxBytes })) throw new DomainError('WORKER_CRASHED', 'media worker stdin is not writable');
          } catch (error) {
            if (error instanceof DomainError) throw error;
            throw new DomainError('WORKER_CRASHED', 'media worker stdin is not writable');
          }
        }
        const id = this.nextReqId;
        if (id > 0xffff_ffff) throw new DomainError('INTERNAL', 'media worker request id space is exhausted');
        this.nextReqId += 1;
        const result = await new Promise<PullReady>((resolvePromise, rejectPromise) => {
          const pending: PendingPull = {
            kind: 'pull', id, generation: this.generation, settled: false,
            jobId: options.jobId, artifactId: ref.artifactId, offset, maxBytes,
            expectedTotalBytes: ref.bytes, options: chunkOptions,
            resolve: resolvePromise, reject: rejectPromise,
          };
          this.pending.set(id, pending);
          try {
            if (!this.writeMessage({
              type: 'pull', id, jobId: options.jobId, artifactId: ref.artifactId, offset, maxBytes,
              ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
            })) {
              this.settlePullError(pending, new DomainError('WORKER_CRASHED', 'media worker stdin is not writable'), false);
              return;
            }
          } catch (error) {
            const failure = error instanceof DomainError ? error : new DomainError('INVALID_INPUT', 'media worker pull could not be encoded');
            this.settlePullError(pending, failure, false);
            return;
          }
          this.armPendingTimers(pending);
        });
        if (result.offset !== offset) throw protocolMismatch('media worker returned a blob for the wrong offset');
        if (result.data.length === 0 && result.totalBytes > 0) throw protocolMismatch('media worker blob made no progress');
        chunks.push(result.data);
        offset += result.data.length;
        if (offset > ref.bytes) throw protocolMismatch('media worker returned more bytes than the artifact declares');
        if (result.eof) break;
        if (offset >= ref.bytes) throw protocolMismatch('media worker did not mark the final blob eof');
      }
    } catch (error) {
      if (error instanceof DomainError && error.code === 'PROTOCOL_MISMATCH') {
        this.protocolViolation(this.generation, error);
      }
      throw error;
    }
    if (offset !== ref.bytes) throw new DomainError('MEDIA_HASH_MISMATCH', 'media worker artifact size did not match the reference');
    const bytes = Buffer.concat(chunks);
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== ref.sha256.toLowerCase()) throw new DomainError('MEDIA_HASH_MISMATCH', 'media worker artifact failed integrity verification');
    return new Uint8Array(bytes);
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.closed || this.draining || this.stateValue !== 'ready' || this.idleTimeoutMs <= 0 || this.pending.size > 0 || this.jobs.size > 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.closed || this.draining || this.stateValue !== 'ready' || this.pending.size > 0) return;
      this.stateValue = 'stopping';
      void this.stopWorker(true).then(() => { if (this.stateValue === 'stopping') this.stateValue = 'stopped'; });
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer !== null) { clearTimeout(this.handshakeTimer); this.handshakeTimer = null; }
  }

  private waitForExit(generation: number, timeoutMs: number): Promise<void> {
    if (generation !== this.generation || this.child === null) return Promise.resolve();
    return new Promise<void>((resolvePromise) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const index = this.exitWaiters.indexOf(finish);
        if (index >= 0) this.exitWaiters.splice(index, 1);
        resolvePromise();
      };
      const timer = setTimeout(finish, Math.max(0, timeoutMs));
      this.exitWaiters.push(finish);
    });
  }

  private notifyExitWaiters(): void {
    const waiters = this.exitWaiters;
    this.exitWaiters = [];
    for (const waiter of waiters) waiter();
  }

  private waitForPendingClear(timeoutMs: number): Promise<void> {
    if (this.pending.size === 0) return Promise.resolve();
    return new Promise<void>((resolvePromise) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const index = this.pendingWaiters.indexOf(finish);
        if (index >= 0) this.pendingWaiters.splice(index, 1);
        resolvePromise();
      };
      const timer = setTimeout(finish, Math.max(0, timeoutMs));
      this.pendingWaiters.push(finish);
    });
  }

  private notifyPendingWaiters(): void {
    const waiters = this.pendingWaiters;
    this.pendingWaiters = [];
    for (const waiter of waiters) waiter();
  }

  private async stopWorker(graceful: boolean): Promise<void> {
    const child = this.child;
    if (child === null) return;
    const generation = this.generation;
    this.expectedExit = true;
    this.clearIdleTimer();
    if (graceful) {
      try { child.stdin.end(); } catch { /* already closed */ }
    } else {
      killProcessTree(child);
    }
    await this.waitForExit(generation, graceful ? this.stopGraceMs : 2000);
    if (this.child === child && this.generation === generation) {
      killProcessTree(child);
      await this.waitForExit(generation, 2000);
    }
  }

  private cancelAllForShutdown(reason: string): void {
    for (const pending of [...this.pending.values()]) this.sendCancelForPending(pending, reason);
  }

  private rejectPendingAfterShutdown(): void {
    if (this.pending.size === 0) return;
    const error = new DomainError('CANCELLED', 'media worker request was cancelled during shutdown');
    for (const pending of [...this.pending.values()]) {
      if (pending.kind === 'request') this.settleRequestError(pending, error, true);
      else this.settlePullError(pending, error, true);
    }
  }

  /** Hot-reload drain: cancel in-flight calls, wait for them to settle, then stop the old process. */
  async drain(timeoutMs: number = this.drainTimeoutMs): Promise<void> {
    if (this.closed) return;
    if (this.stateValue === 'stopped' || this.stateValue === 'crashed') return;
    if (this.draining) return;
    this.draining = true;
    this.clearIdleTimer();
    this.abortAllHostInfers();
    try {
      if (this.startPromise !== null) {
        try { await this.startPromise; } catch { /* a failed start has no worker to drain */ }
      }
      if (this.child === null) return;
      if (this.stateValue === 'ready') this.stateValue = 'draining';
      this.cancelAllForShutdown('drain');
      await this.waitForPendingClear(timeoutMs);
      this.rejectPendingAfterShutdown();
      await this.stopWorker(true);
      this.stateValue = 'stopped';
    } finally {
      this.draining = false;
    }
  }

  /** Plugin unload cleanup: final close, cancelling leftovers and guaranteeing tree termination. */
  async close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise;
    this.closed = true;
    this.clearIdleTimer();
    this.abortAllHostInfers();
    this.closePromise = (async () => {
      try {
        if (this.child !== null) {
          if (this.stateValue === 'ready') this.stateValue = 'draining';
          this.cancelAllForShutdown('close');
          await this.waitForPendingClear(this.drainTimeoutMs);
          this.rejectPendingAfterShutdown();
          await this.stopWorker(true);
        }
      } finally {
        this.stateValue = 'stopped';
        this.draining = false;
      }
    })();
    return this.closePromise;
  }
}
