import { existsSync } from 'node:fs';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StrategyError, strategyErrorFromWorker } from '../../contracts.ts';

export const STRATEGY_WORKER_PROTOCOL_VERSION = 1 as const;

interface ReadyMessage {
  readonly type: 'ready';
  readonly protocolVersion: number;
  readonly schemaVersion: string;
  readonly workerVersion: string;
  readonly build: { readonly name: string; readonly target: string };
  readonly database: string;
}
interface ResponseMessage {
  readonly type: 'res';
  readonly id: number;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: unknown;
}
interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
  readonly cleanup: () => void;
}

export interface StrategyWorkerRequestOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Host-resolved credential for this one operation. Never place it in params, Config or logs. */
  readonly apiKey?: string;
}

export interface StrategyWorkerRpc {
  request<T = unknown>(method: string, params?: Readonly<Record<string, unknown>>, options?: StrategyWorkerRequestOptions): Promise<T>;
  close(): Promise<void>;
}

export interface StrategyWorkerSupervisorOptions {
  readonly binaryPath?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly startupTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly maxLineBytes?: number;
}

/** Fixed packaged binary; never accepts a model/user-supplied path. */
export function defaultStrategyWorkerBinaryPath(): string {
  const executable = process.platform === 'win32' ? 'dsh-copilot-strategy-worker.exe' : 'dsh-copilot-strategy-worker';
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const packageRoot = resolve(moduleDir, '..', '..', '..');
  return join(packageRoot, 'bin', process.platform + '-' + process.arch, executable);
}

/**
 * One supervisor owns at most one live Rust worker generation. Requests are bounded NDJSON
 * messages correlated by numeric id. There is no shell, no arbitrary command, and no retry of an
 * uncertain request. Timeout/abort kills the worker so a stuck wasm/C++/network call cannot keep
 * running behind the caller's back. The next request lazily starts a fresh worker.
 */
export class StrategyWorkerSupervisor implements StrategyWorkerRpc {
  private child: ChildProcessWithoutNullStreams | null = null;
  private ready: Promise<void> | null = null;
  private readyResolve: (() => void) | null = null;
  private readyReject: ((error: Error) => void) | null = null;
  private pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private generation = 0;
  private stdoutBuffer = '';
  private stderrTail = '';
  private closed = false;
  private readonly binaryPath: string;
  private readonly env: Readonly<Record<string, string>>;
  private readonly startupTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly maxLineBytes: number;

  constructor(options: StrategyWorkerSupervisorOptions = {}) {
    this.binaryPath = options.binaryPath ?? defaultStrategyWorkerBinaryPath();
    this.env = options.env ?? {};
    this.startupTimeoutMs = options.startupTimeoutMs ?? 20_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 180_000;
    this.maxLineBytes = options.maxLineBytes ?? 8 * 1024 * 1024;
  }

  private async ensureStarted(): Promise<void> {
    if (this.child !== null && this.ready !== null) return this.ready;
    if (this.closed) throw new StrategyError('STRATEGY_CANCELLED', 'Strategy worker is closed');
    if (!existsSync(this.binaryPath)) {
      throw new StrategyError('STRATEGY_WORKER_MISSING', 'Strategy worker binary is missing from this plugin package. Rebuild/install the plugin with its platform worker binary.', { retryable: false });
    }
    this.stdoutBuffer = '';
    this.stderrTail = '';
    const generation = ++this.generation;
    const child = spawn(this.binaryPath, [], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      env: { ...process.env, ...this.env } as NodeJS.ProcessEnv,
    });
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { if (this.generation === generation) this.onStdout(chunk); });
    child.stderr.on('data', (chunk: string) => { if (this.generation === generation) this.stderrTail = (this.stderrTail + chunk).slice(-4096); });
    child.on('error', (error) => { if (this.generation === generation) this.failWorker(new StrategyError('STRATEGY_WORKER_CRASHED', 'Strategy worker could not start: ' + error.message.slice(0, 200), { retryable: true })); });
    child.on('exit', () => { if (this.generation === generation) this.handleExit(); });
    this.ready = new Promise<void>((resolveReady, rejectReady) => {
      this.readyResolve = resolveReady;
      this.readyReject = rejectReady;
    });
    const timer = setTimeout(() => {
      this.failWorker(new StrategyError('STRATEGY_WORKER_TIMEOUT', 'Strategy worker did not become ready in time', { retryable: true }));
    }, this.startupTimeoutMs);
    timer.unref?.();
    this.ready.then(() => clearTimeout(timer), () => clearTimeout(timer));
    return this.ready;
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    if (Buffer.byteLength(this.stdoutBuffer, 'utf8') > this.maxLineBytes * 2) {
      this.failWorker(new StrategyError('STRATEGY_PROTOCOL_MISMATCH', 'Strategy worker output exceeded the protocol line limit'));
      return;
    }
    let newline = this.stdoutBuffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line.length > 0) this.onLine(line);
      newline = this.stdoutBuffer.indexOf('\n');
    }
  }

  private onLine(line: string): void {
    let message: Record<string, unknown>;
    try { message = JSON.parse(line) as Record<string, unknown>; } catch {
      this.failWorker(new StrategyError('STRATEGY_PROTOCOL_MISMATCH', 'Strategy worker emitted invalid JSON'));
      return;
    }
    if (message.type === 'ready') {
      const ready = message as unknown as ReadyMessage;
      if (ready.protocolVersion !== STRATEGY_WORKER_PROTOCOL_VERSION || typeof ready.schemaVersion !== 'string') {
        this.failWorker(new StrategyError('STRATEGY_PROTOCOL_MISMATCH', 'Strategy worker protocol/schema version does not match this plugin'));
        return;
      }
      const resolveReady = this.readyResolve;
      this.readyResolve = null; this.readyReject = null;
      resolveReady?.();
      return;
    }
    if (message.type === 'res' && typeof message.id === 'number') {
      const pending = this.pending.get(message.id);
      if (pending === undefined) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      pending.cleanup();
      if (message.ok === true) pending.resolve(message.result);
      else pending.reject(strategyErrorFromWorker(message.error));
      return;
    }
    this.failWorker(new StrategyError('STRATEGY_PROTOCOL_MISMATCH', 'Strategy worker emitted an unknown message type'));
  }

  private handleExit(): void {
    const hadWorker = this.child !== null;
    this.generation += 1;
    this.child = null;
    if (hadWorker) {
      const readyReject = this.readyReject;
      this.readyReject = null; this.readyResolve = null;
      if (readyReject !== null) readyReject(new StrategyError('STRATEGY_WORKER_CRASHED', 'Strategy worker exited during startup', { retryable: true }));
      this.ready = null;
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer); pending.cleanup();
        pending.reject(new StrategyError('STRATEGY_WORKER_CRASHED', 'Strategy worker exited before completing the request', { retryable: true }));
      }
      this.pending.clear();
    }
  }

  private failWorker(error: StrategyError): void {
    const child = this.child;
    this.generation += 1;
    this.child = null;
    this.ready = null;
    const readyReject = this.readyReject;
    this.readyReject = null; this.readyResolve = null;
    if (readyReject !== null) readyReject(error);
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const entry of pending) {
      clearTimeout(entry.timer); entry.cleanup();
      entry.reject(error);
    }
    if (child !== null) {
      try { child.kill(); } catch { /* already exited */ }
    }
  }

  async request<T = unknown>(method: string, params: Readonly<Record<string, unknown>> = {}, options: StrategyWorkerRequestOptions = {}): Promise<T> {
    if (this.closed) throw new StrategyError('STRATEGY_CANCELLED', 'Strategy worker is closed');
    if (options.signal?.aborted === true) throw new StrategyError('STRATEGY_CANCELLED', 'Strategy Lab request was cancelled');
    await this.ensureStarted();
    const child = this.child;
    if (child === null) throw new StrategyError('STRATEGY_WORKER_CRASHED', 'Strategy worker is not running', { retryable: true });
    const id = this.nextId++;
    const timeoutMs = Math.max(1, Math.min(this.requestTimeoutMs, options.timeoutMs ?? this.requestTimeoutMs));
    return new Promise<T>((resolveRequest, rejectRequest) => {
      const onAbort = (): void => { this.failWorker(new StrategyError('STRATEGY_CANCELLED', 'Strategy Lab request was cancelled')); };
      if (options.signal !== undefined) options.signal.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => { this.failWorker(new StrategyError('STRATEGY_WORKER_TIMEOUT', 'Strategy Lab request timed out; the worker was stopped so the work cannot continue behind the request', { retryable: true })); }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (value) => resolveRequest(value as T), reject: rejectRequest, timer,
        cleanup: () => { options.signal?.removeEventListener('abort', onAbort); },
      });
      const line = JSON.stringify({
        type: 'req', id, method, params,
        ...(options.apiKey === undefined ? {} : { credential: { apiKey: options.apiKey } }),
      }) + '\n';
      try { child.stdin.write(line, 'utf8'); } catch (error) {
        this.pending.delete(id); clearTimeout(timer); options.signal?.removeEventListener('abort', onAbort);
        rejectRequest(new StrategyError('STRATEGY_WORKER_CRASHED', 'Could not send request to Strategy worker', { retryable: true, cause: error }));
      }
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const child = this.child;
    if (child === null) return;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.cleanup(); pending.reject(new StrategyError('STRATEGY_CANCELLED', 'Strategy worker was closed before the request completed')); }
    this.pending.clear();
    try { child.stdin.end(); } catch { /* already closed */ }
    await new Promise<void>((resolveClose) => {
      let done = false;
      const finish = (): void => { if (!done) { done = true; resolveClose(); } };
      child.once('exit', finish);
      setTimeout(() => { if (!done) { try { child.kill(); } catch { /* already gone */ } finish(); } }, 1500).unref?.();
    });
  }
}
