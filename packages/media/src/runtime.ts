/** Serial GPU admission, live-VRAM safety checks, idle TTL unload and process-tree cleanup for local runtimes. */
import { spawn as spawnChild } from 'node:child_process';
import { isAbsolute, resolve } from 'node:path';
import { MediaError, type MediaChildProcessLike, type MediaHardwareSnapshot, type MediaRuntimeKillTree, type MediaRuntimeSpawn, type MediaTimerApi } from './contracts.ts';

export interface MediaRuntimeLaunchSpec {
  readonly runtimeId: string;
  readonly modelId: string;
  readonly executablePath: string;
  readonly args: readonly string[];
  readonly cwd?: string | undefined;
  readonly gpuRequired: boolean;
  readonly vramEstimateBytes: number;
  readonly vramSafetyMarginBytes: number;
  readonly idleTtlMs: number;
}

export interface MediaRuntimeSupervisorOptions {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly readHardware: (signal?: AbortSignal) => Promise<MediaHardwareSnapshot | null>;
  readonly clock?: (() => Date) | undefined;
  readonly timers?: MediaTimerApi | undefined;
  readonly spawn?: MediaRuntimeSpawn | undefined;
  readonly killTree?: MediaRuntimeKillTree | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

export interface MediaRuntimeRunResult {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdoutTail: string;
  readonly stderrTail: string;
  readonly pid: number | null;
  readonly durationMs: number;
  readonly vramFreeBeforeBytes: number | null;
  readonly vramRequiredBytes: number | null;
}

export interface MediaRuntimeLease {
  readonly pid: number | null;
  release(): void;
}

export interface MediaRuntimeChildEntry {
  readonly spec: MediaRuntimeLaunchSpec;
  readonly child: MediaChildProcessLike;
  readonly pid: number | null;
  exited: boolean;
  readonly expectedExit: boolean;
  exitCode: number | null;
  exitSignal: string | null;
  stdoutTail: string;
  stderrTail: string;
  readonly exitPromise: Promise<void>;
}

export interface MediaRuntimeSupervisorSnapshot {
  readonly state: 'idle' | 'starting' | 'running' | 'stopping' | 'error' | 'disposed';
  readonly pid: number | null;
  readonly runtimeId: string | null;
  readonly modelId: string | null;
  readonly lastErrorCode: string | null;
  readonly lastMessage: string | null;
}

const defaultTimers: MediaTimerApi = {
  setTimeout(callback, ms) {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout(handle) { clearTimeout(handle as ReturnType<typeof setTimeout>); },
};

function appendTail(current: string, chunk: unknown): string {
  let text: string;
  if (typeof chunk === 'string') text = chunk;
  else if (chunk instanceof Uint8Array) text = Buffer.from(chunk).toString('utf8');
  else if (Buffer.isBuffer(chunk)) text = chunk.toString('utf8');
  else text = String(chunk);
  const next = current + text;
  return next.length > 4096 ? next.slice(next.length - 4096) : next;
}

function hardwareFree(snapshot: MediaHardwareSnapshot | null): number | null {
  if (snapshot === null || snapshot.gpuStatus !== 'available') return null;
  let best: number | null = null;
  for (const gpu of snapshot.gpus) {
    const free = gpu.freeVramBytes;
    if (typeof free === 'number' && Number.isFinite(free) && free >= 0 && (best === null || free > best)) best = free;
  }
  return best;
}

function safeErrorMessage(error: unknown): string { return error instanceof Error && error.message.length > 0 ? error.message.slice(0, 300) : 'runtime operation failed'; }

/** Build the production process-tree killer for one PID. No shell and no network are involved. */
export function createDefaultKillTree(platform: NodeJS.Platform = process.platform): MediaRuntimeKillTree {
  return async (pid: number): Promise<void> => {
    if (!Number.isInteger(pid) || pid <= 0) return;
    if (platform === 'win32') {
      const taskkill = resolve(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
      await new Promise<void>((resolveKill) => {
        let done = false;
        const finish = (): void => { if (!done) { done = true; resolveKill(); } };
        try {
          const killer = spawnChild(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, shell: false, stdio: 'ignore' });
          killer.once('error', () => {
            try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
            finish();
          });
          killer.once('exit', finish);
          killer.once('close', finish);
        } catch {
          try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
          finish();
        }
      });
      return;
    }
    try { process.kill(-pid, 'SIGKILL'); return; } catch { /* not a process-group leader */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  };
}

function validateSpec(spec: MediaRuntimeLaunchSpec): void {
  if (!isAbsolute(spec.executablePath)) throw new MediaError('MEDIA_RUNTIME_FAILED', 'runtime executable must be an absolute path');
  if (spec.executablePath.length > 4096 || /[\u0000-\u001f]/u.test(spec.executablePath)) throw new MediaError('MEDIA_RUNTIME_FAILED', 'runtime executable path is invalid');
  if (!Array.isArray(spec.args) || spec.args.length > 64) throw new MediaError('MEDIA_RUNTIME_FAILED', 'runtime arguments are invalid');
  for (const arg of spec.args) if (typeof arg !== 'string' || arg.length > 2048 || arg.includes('\0')) throw new MediaError('MEDIA_RUNTIME_FAILED', 'runtime argument is invalid');
  if (!Number.isFinite(spec.vramEstimateBytes) || spec.vramEstimateBytes < 0 || !Number.isFinite(spec.vramSafetyMarginBytes) || spec.vramSafetyMarginBytes < 0) throw new MediaError('MEDIA_RUNTIME_FAILED', 'runtime VRAM budget is invalid');
  if (!Number.isFinite(spec.idleTtlMs) || spec.idleTtlMs < 20) throw new MediaError('MEDIA_RUNTIME_FAILED', 'runtime idle TTL is invalid');
}

/**
 * One supervisor owns at most one child process at a time. A lease holds the admission slot until release;
 * a GPU launch always reads fresh hardware immediately before spawn, and the idle timer unloads a clean process.
 */
export class MediaRuntimeSupervisor {
  private readonly options: MediaRuntimeSupervisorOptions;
  private readonly clock: () => Date;
  private readonly timers: MediaTimerApi;
  private readonly spawnImpl: MediaRuntimeSpawn;
  private readonly killImpl: MediaRuntimeKillTree;
  private readonly platform: NodeJS.Platform;
  private entry: MediaRuntimeChildEntry | undefined;
  private lockTail: Promise<void> = Promise.resolve();
  private idleHandle: unknown = undefined;
  private disposed = false;
  private state: MediaRuntimeSupervisorSnapshot['state'] = 'idle';
  private lastErrorCode: string | null = null;
  private lastMessage: string | null = null;
  private stopping = false;
  private lastLeaseRelease: (() => void) | undefined;
  private lastAdmissionFreeVram: number | null = null;

  constructor(options: MediaRuntimeSupervisorOptions) {
    this.options = options;
    this.clock = options.clock ?? (() => new Date());
    this.timers = options.timers ?? defaultTimers;
    this.platform = options.platform ?? process.platform;
    this.spawnImpl = options.spawn ?? ((executablePath, args, spawnOptions) => {
      const real = spawnChild(executablePath, [...args], {
        cwd: spawnOptions.cwd, env: { ...spawnOptions.env }, windowsHide: true, shell: false,
        stdio: ['ignore', 'pipe', 'pipe'], detached: this.platform !== 'win32',
      });
      return real as unknown as MediaChildProcessLike;
    });
    this.killImpl = options.killTree ?? createDefaultKillTree(this.platform);
  }

  private nowIso(): string { return this.clock().toISOString(); }

  private async acquireLock(signal?: AbortSignal): Promise<() => void> {
    const previous = this.lockTail;
    let releaseMine!: () => void;
    const mine = new Promise<void>((resolveLock) => { releaseMine = () => resolveLock(); });
    this.lockTail = previous.then(() => mine);
    let aborted = false;
    let onAbort: (() => void) | undefined;
    if (signal !== undefined) {
      if (signal.aborted) {
        previous.then(() => releaseMine());
        throw new MediaError('MEDIA_CANCELLED', 'runtime admission was cancelled');
      }
      await Promise.race([
        previous,
        new Promise<void>((resolveAbort) => {
          onAbort = () => { aborted = true; resolveAbort(); };
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
      if (aborted) { previous.then(() => releaseMine()); throw new MediaError('MEDIA_CANCELLED', 'runtime admission was cancelled'); }
    } else {
      await previous;
    }
    if (this.disposed) { releaseMine(); throw new MediaError('MEDIA_CANCELLED', 'runtime supervisor is disposed'); }
    const release = (): void => {
      this.lastLeaseRelease = undefined;
      releaseMine();
    };
    this.lastLeaseRelease = release;
    return release;
  }

  private releaseIdleTimer(): void {
    if (this.idleHandle !== undefined) { this.timers.clearTimeout(this.idleHandle); this.idleHandle = undefined; }
  }

  private scheduleIdle(spec: MediaRuntimeLaunchSpec): void {
    this.releaseIdleTimer();
    if (this.disposed && this.entry !== undefined) return;
    if (this.entry === undefined || this.entry.exited) { this.state = this.disposed ? 'disposed' : 'idle'; return; }
    this.idleHandle = this.timers.setTimeout(() => { this.idleHandle = undefined; void this.unload().catch(() => {}); }, spec.idleTtlMs);
  }

  private async readFreeVram(signal?: AbortSignal): Promise<number | null> {
    try { return hardwareFree(await this.options.readHardware(signal)); }
    catch { return null; }
  }

  private async admitLocked(spec: MediaRuntimeLaunchSpec, signal?: AbortSignal, expectedExit = false): Promise<MediaRuntimeChildEntry> {
    this.releaseIdleTimer();
    this.lastAdmissionFreeVram = null;
    if (this.entry !== undefined && !this.entry.exited) {
      const existing = this.entry;
      const same = existing.spec.runtimeId === spec.runtimeId && existing.spec.modelId === spec.modelId
        && existing.spec.executablePath === spec.executablePath && existing.spec.args.length === spec.args.length
        && existing.spec.args.every((arg, index) => arg === spec.args[index]) && existing.spec.gpuRequired === spec.gpuRequired;
      if (!same) await this.stopChildLocked();
      else {
        if (signal?.aborted) throw new MediaError('MEDIA_CANCELLED', 'runtime admission was cancelled');
        if (spec.gpuRequired) {
          // The process is already holding its estimated VRAM; add that estimate back to the live free reading
          // while still requiring the configured safety margin on every admission.
          const free = await this.readFreeVram(signal);
          this.lastAdmissionFreeVram = free;
          const available = free === null ? null : free + spec.vramEstimateBytes;
          if (available === null || available < spec.vramEstimateBytes + spec.vramSafetyMarginBytes) {
            await this.stopChildLocked();
            throw new MediaError('MEDIA_INSUFFICIENT_VRAM', 'not enough live free GPU memory for the runtime and safety margin', { retryable: true });
          }
        }
        this.state = 'running';
        this.lastErrorCode = null; this.lastMessage = null;
        return existing;
      }
    }
    let freeBefore: number | null = null;
    if (spec.gpuRequired) {
      if (signal?.aborted) throw new MediaError('MEDIA_CANCELLED', 'runtime admission was cancelled');
      freeBefore = await this.readFreeVram(signal);
      this.lastAdmissionFreeVram = freeBefore;
      const required = spec.vramEstimateBytes + spec.vramSafetyMarginBytes;
      if (freeBefore === null || freeBefore < required) {
        this.state = 'error'; this.lastErrorCode = 'MEDIA_INSUFFICIENT_VRAM';
        this.lastMessage = 'not enough live free GPU memory for the runtime and safety margin';
        throw new MediaError('MEDIA_INSUFFICIENT_VRAM', this.lastMessage, { retryable: true });
      }
    }
    if (signal?.aborted) throw new MediaError('MEDIA_CANCELLED', 'runtime admission was cancelled');
    this.state = 'starting';
    let child: MediaChildProcessLike;
    try {
      const baseEnv: Record<string, string> = {};
      for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'Path', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA']) {
        const value = this.options.env?.[key] ?? process.env[key];
        if (typeof value === 'string') baseEnv[key] = value;
      }
      child = this.spawnImpl(spec.executablePath, spec.args, {
        cwd: spec.cwd ?? this.options.cwd, env: baseEnv, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      this.state = 'error'; this.lastErrorCode = 'MEDIA_RUNTIME_FAILED'; this.lastMessage = safeErrorMessage(error);
      throw new MediaError('MEDIA_RUNTIME_FAILED', 'runtime process could not be started', { cause: error });
    }
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolvePromise) => { resolveExit = resolvePromise; });
    const entry: MediaRuntimeChildEntry = {
      spec, child, pid: typeof child.pid === 'number' ? child.pid : null,
      exited: false, expectedExit, exitCode: null, exitSignal: null, stdoutTail: '', stderrTail: '', exitPromise,
    };
    this.entry = entry;
    try {
      child.stdout?.on('data', (chunk) => { entry.stdoutTail = appendTail(entry.stdoutTail, chunk); });
      child.stderr?.on('data', (chunk) => { entry.stderrTail = appendTail(entry.stderrTail, chunk); });
      child.on('exit', (code, signal) => {
        if (entry.exited) return;
        entry.exited = true; entry.exitCode = typeof code === 'number' ? code : null; entry.exitSignal = typeof signal === 'string' ? signal : null;
        resolveExit();
        if (this.entry === entry) {
          this.entry = undefined;
          if (!this.stopping && !this.disposed && !entry.expectedExit) {
            this.state = 'error'; this.lastErrorCode = 'MEDIA_RUNTIME_FAILED';
            this.lastMessage = 'runtime process exited unexpectedly';
          } else if (!this.disposed) this.state = 'idle';
        }
      });
    } catch { /* event registration failures are handled by the spawn error path */ }
    let spawnSettled = false;
    await new Promise<void>((resolveSpawn, rejectSpawn) => {
      const finish = (): void => { if (spawnSettled) return; spawnSettled = true; resolveSpawn(); };
      const fail = (error: unknown): void => {
        if (spawnSettled) return; spawnSettled = true;
        entry.exited = true; entry.exitCode = null; resolveExit();
        this.state = 'error'; this.lastErrorCode = 'MEDIA_RUNTIME_FAILED'; this.lastMessage = safeErrorMessage(error);
        rejectSpawn(new MediaError('MEDIA_RUNTIME_FAILED', 'runtime process could not be started', { cause: error }));
      };
      try {
        child.on('spawn', finish);
        child.on('error', fail);
        if (typeof child.pid === 'number') setImmediate(finish);
      } catch (error) { fail(error); }
    }).catch((error) => { if (this.entry === entry) this.entry = undefined; throw error; });
    this.state = 'running';
    this.lastErrorCode = null; this.lastMessage = null;
    return entry;
  }

  private async waitForExit(entry: MediaRuntimeChildEntry): Promise<void> { await entry.exitPromise; }

  private async stopChildLocked(): Promise<void> {
    const entry = this.entry;
    if (entry === undefined) return;
    this.releaseIdleTimer();
    if (!entry.exited) {
      this.state = 'stopping';
      this.stopping = true;
      try {
        if (entry.pid !== null) await this.killImpl(entry.pid);
        else { try { entry.child.kill?.('SIGKILL'); } catch { /* already gone */ } }
        const timeout = new Promise<'timeout'>((resolveTimeout) => {
          const handle = this.timers.setTimeout(() => resolveTimeout('timeout'), 5000);
          void entry.exitPromise.then(() => this.timers.clearTimeout(handle));
        });
        const result = await Promise.race([entry.exitPromise.then(() => 'exit' as const), timeout]);
        if (result === 'timeout') {
          try { entry.child.kill?.('SIGKILL'); } catch { /* no further option */ }
          const fallback = await Promise.race([entry.exitPromise.then(() => true), new Promise<boolean>((r) => this.timers.setTimeout(() => r(false), 1000))]);
          if (!fallback) { this.lastErrorCode = 'MEDIA_RUNTIME_FAILED'; this.lastMessage = 'runtime process did not exit during cleanup'; throw new MediaError('MEDIA_RUNTIME_FAILED', this.lastMessage); }
        }
      } finally { this.stopping = false; }
    }
    if (this.entry === entry) this.entry = undefined;
    this.state = this.disposed ? 'disposed' : 'idle';
  }

  snapshot(): MediaRuntimeSupervisorSnapshot {
    return Object.freeze({
      state: this.state, pid: this.entry?.pid ?? null, runtimeId: this.entry?.spec.runtimeId ?? null, modelId: this.entry?.spec.modelId ?? null,
      lastErrorCode: this.lastErrorCode, lastMessage: this.lastMessage,
    });
  }

  /** Acquire the single serial slot and start/reuse a runtime. The caller must call release() in a finally block. */
  async acquire(spec: MediaRuntimeLaunchSpec, signal?: AbortSignal): Promise<MediaRuntimeLease> {
    validateSpec(spec);
    if (this.disposed) throw new MediaError('MEDIA_CANCELLED', 'runtime supervisor is disposed');
    const releaseLock = await this.acquireLock(signal);
    let entry: MediaRuntimeChildEntry;
    try { entry = await this.admitLocked(spec, signal); }
    catch (error) { releaseLock(); throw error; }
    let released = false;
    return {
      pid: entry.pid,
      release: () => {
        if (released) return;
        released = true;
        if (this.entry !== undefined && !this.entry.exited) this.scheduleIdle(entry.spec);
        releaseLock();
      },
    };
  }

  /** Run one child under serial admission, with timeout/abort process-tree cleanup. The child is never kept idle after this call. */
  async run(spec: MediaRuntimeLaunchSpec, options: { readonly timeoutMs: number; readonly signal?: AbortSignal | undefined } = { timeoutMs: 30_000 }): Promise<MediaRuntimeRunResult> {
    validateSpec(spec);
    if (this.disposed) throw new MediaError('MEDIA_CANCELLED', 'runtime supervisor is disposed');
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? Math.trunc(options.timeoutMs) : 30_000;
    const releaseLock = await this.acquireLock(options.signal);
    const started = Date.now();
    let entry: MediaRuntimeChildEntry | undefined;
    let timedOut = false;
    let cancelled = false;
    let timeoutHandle: unknown;
    let onAbort: (() => void) | undefined;
    try {
      entry = await this.admitLocked(spec, options.signal, true);
      const exitTask = entry.exitPromise.then(() => 'exit' as const);
      const timeoutTask = new Promise<'timeout'>((resolveTimeout) => {
        timeoutHandle = this.timers.setTimeout(() => { timedOut = true; resolveTimeout('timeout'); }, timeoutMs);
      });
      const abortTask = new Promise<'abort'>((resolveAbort) => {
        if (options.signal === undefined) return;
        if (options.signal.aborted) { cancelled = true; resolveAbort('abort'); return; }
        onAbort = () => { cancelled = true; resolveAbort('abort'); };
        options.signal.addEventListener('abort', onAbort, { once: true });
      });
      const outcome = await Promise.race([exitTask, timeoutTask, abortTask]);
      if (outcome !== 'exit') {
        await this.stopChildLocked();
        if (timedOut) throw new MediaError('MEDIA_TIMEOUT', 'runtime command exceeded its timeout', { retryable: true });
        throw new MediaError('MEDIA_CANCELLED', 'runtime command was cancelled', { retryable: true });
      }
      return {
        exitCode: entry.exitCode, signal: entry.exitSignal, stdoutTail: entry.stdoutTail, stderrTail: entry.stderrTail,
        pid: entry.pid, durationMs: Math.max(0, Date.now() - started), vramFreeBeforeBytes: this.lastAdmissionFreeVram,
        vramRequiredBytes: spec.gpuRequired ? spec.vramEstimateBytes + spec.vramSafetyMarginBytes : null,
      };
    } catch (error) {
      if (entry !== undefined && !entry.exited && !this.disposed) {
        try { await this.stopChildLocked(); } catch { /* preserve the primary error; dispose reports cleanup failure separately */ }
      }
      if (error instanceof MediaError) throw error;
      throw new MediaError(cancelled ? 'MEDIA_CANCELLED' : 'MEDIA_RUNTIME_FAILED', cancelled ? 'runtime command was cancelled' : 'runtime command failed', { cause: error });
    } finally {
      if (timeoutHandle !== undefined) this.timers.clearTimeout(timeoutHandle);
      if (onAbort !== undefined && options.signal !== undefined) options.signal.removeEventListener('abort', onAbort);
      if (entry !== undefined && !entry.exited && !this.disposed) { try { await this.stopChildLocked(); } catch { /* preserve result */ } }
      if (this.entry !== undefined && this.entry.exited) this.entry = undefined;
      if (!this.disposed && this.state !== 'error') this.state = 'idle';
      releaseLock();
    }
  }

  /** Stop any idle or running runtime and release its process tree/VRAM. Serialized with admissions. */
  async unload(): Promise<void> {
    if (this.disposed) return;
    this.releaseIdleTimer();
    const releaseLock = await this.acquireLock();
    try { await this.stopChildLocked(); } finally { releaseLock(); }
  }

  /** Host exit/uninstall: prevent new work, kill the child tree without waiting for an idle TTL, and settle cleanup. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.releaseIdleTimer();
    try { await this.stopChildLocked(); } catch { /* best-effort host-exit cleanup */ }
    this.state = 'disposed';
    if (this.lastLeaseRelease !== undefined) { try { this.lastLeaseRelease(); } catch { /* lock waiter is already releasing */ } }
  }
}
