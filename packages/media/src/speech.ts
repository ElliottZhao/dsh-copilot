/** Production local speech adapter: phase 0A selected whisper.cpp CUDA sidecar route (no Python, no cloud). */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  MediaError,
  type MediaInterval,
  type MediaSpeechAnalyzer,
  type MediaSpeechAnalyzerInput,
  type MediaSpeechAnalyzerResult,
  type MediaSpeechSegment,
  type MediaSpeechRouteInfo,
} from './contracts.ts';
import { findExecutable } from './probe.ts';

export const WHISPER_CPP_ANALYZER_ID = 'whisper-cpp-cuda-sidecar';
export const WHISPER_CPP_MODEL_ID = 'whisper-large-v3-turbo-q5_0';

/** Phase 0A fallback facts: preserved and honest; none of these fallbacks is shipped as a working adapter here. */
export const MEDIA_SPEECH_FALLBACK_ROUTES: readonly MediaSpeechRouteInfo[] = Object.freeze([
  Object.freeze({ route: 'fugood-whisper-node-cuda', status: 'not_shipped', reason: 'phase 0A: native CUDA addon crashed with STATUS_ILLEGAL_INSTRUCTION on this host' }),
  Object.freeze({ route: 'fugood-whisper-node-vulkan', status: 'not_shipped', reason: 'phase 0A: default Intel adapter was very slow; forced NVIDIA was slower than the CUDA sidecar' }),
  Object.freeze({ route: 'onnx-whisper-timestamped-q4', status: 'not_shipped', reason: 'phase 0A: Transformers.js lacked automatic language detection; only usable with an explicit language after separate evaluation' }),
  Object.freeze({ route: 'sherpa-onnx-whisper-tiny', status: 'not_shipped', reason: 'phase 0A: quality was insufficient and automatic language was rejected' }),
  Object.freeze({ route: 'sherpa-onnx-cuda-diarization', status: 'not_shipped', reason: 'phase 0A: CUDA provider failed to load and silently fell back to CPU' }),
]);

export const MEDIA_SPEECH_ROUTE_POLICY = 'Only the phase 0A selected whisper.cpp CUDA 12.4 sidecar (v1.9.2) with Whisper large-v3-turbo ggml Q5_0 is wired as the default. Fallbacks are recorded but not silently substituted; a missing executable/model leaves speech recognition unconfigured.';

export interface ToolProcessResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ToolProcessOptions {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
  readonly maxOutputBytes?: number;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly cwd?: string | undefined;
  /** Test seam only: default is spawn from node:child_process. */
  readonly spawnImpl?: typeof spawn | undefined;
}

function abortError(): MediaError {
  return new MediaError('MEDIA_CANCELLED', 'operation was cancelled');
}

function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function timeoutError(): MediaError {
  return new MediaError('MEDIA_TIMEOUT', 'speech analysis adapter timed out');
}

function mentionProcessTree(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    if (process.platform === 'win32') {
      const root = process.env.SystemRoot ?? 'C:\\Windows';
      spawnSync(join(root, 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch { /* the process may already be gone */ }
}

/**
 * Spawn one executable directly (array argv, shell:false, windowsHide:true) and guarantee timeout/abort
 * cleanup of the whole process tree. stdout/stderr are bounded; nothing is logged.
 */
export function runToolProcess(executable: string, args: readonly string[], options: ToolProcessOptions): Promise<ToolProcessResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (!isAbsolute(executable)) {
      rejectPromise(new MediaError('MEDIA_UNAVAILABLE', 'speech executable path is not absolute'));
      return;
    }
    if (signalAborted(options.signal)) {
      rejectPromise(abortError());
      return;
    }
    const spawnImpl = options.spawnImpl ?? spawn;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawnImpl(executable, [...args], {
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: options.cwd,
        env: options.env === undefined ? process.env : { ...process.env, ...options.env },
      });
    } catch {
      rejectPromise(new MediaError('MEDIA_UNAVAILABLE', 'speech helper could not be started'));
      return;
    }
    const limit = Math.max(4096, options.maxOutputBytes ?? 1024 * 1024);
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let stopReason: 'aborted' | 'timeout' | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    };
    const finish = (error: MediaError | null, value?: ToolProcessResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error !== null) rejectPromise(error);
      else resolvePromise(value as ToolProcessResult);
    };
    let terminating = false;
    const terminateTree = (): void => {
      if (terminating) return;
      terminating = true;
      const pid = child.pid;
      if (process.platform === 'win32' && pid !== undefined) {
        const root = process.env.SystemRoot ?? 'C:\\Windows';
        let killer: ReturnType<typeof spawn>;
        try {
          killer = spawn(join(root, 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { windowsHide: true, shell: false, stdio: 'ignore' });
        } catch {
          mentionProcessTree(pid);
          return;
        }
        killer.once('error', () => { mentionProcessTree(pid); });
        killer.once('close', () => {
          // If the tree did not fully die, the direct kill is the last resort. The close handler still settles.
          if (!settled) {
            try { child.kill('SIGKILL'); } catch { /* already gone */ }
          }
        });
      } else {
        mentionProcessTree(pid);
      }
    };
    const requestStop = (reason: 'aborted' | 'timeout'): void => {
      if (settled || stopReason !== null) return;
      stopReason = reason;
      terminateTree();
      // If the OS/child never reports close, settle from the requested stop rather than hang.
      const guard = setTimeout(() => {
        if (settled) return;
        finish(reason === 'aborted' ? abortError() : timeoutError());
      }, 3000);
      guard.unref?.();
    };
    const onAbort = (): void => { requestStop('aborted'); };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => { requestStop('timeout'); }, Math.max(1, Math.trunc(options.timeoutMs)));
    timer.unref?.();
    if (signalAborted(options.signal)) requestStop('aborted');
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= limit) return;
      const remaining = limit - stdoutBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= limit) return;
      const remaining = limit - stderrBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      if (settled) return;
      if (error.code === 'ENOENT') finish(new MediaError('MEDIA_UNAVAILABLE', 'speech executable or helper was not found'));
      else finish(new MediaError('MEDIA_ANALYSIS_FAILED', 'speech helper could not be started'));
    });
    child.once('close', (code: number | null) => {
      if (settled) return;
      if (stopReason === 'aborted') { finish(abortError()); return; }
      if (stopReason === 'timeout') { finish(timeoutError()); return; }
      if (code !== 0) { finish(new MediaError('MEDIA_ANALYSIS_FAILED', 'local speech helper failed')); return; }
      finish(null, {
        code: code ?? 0,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

export function buildWhisperCppArgs(input: {
  readonly modelPath: string;
  readonly wavPath: string;
  readonly outputBase: string;
  readonly language: string;
  readonly threads: number;
}): string[] {
  return ['-m', input.modelPath, '-f', input.wavPath, '-l', input.language, '-t', String(input.threads), '-oj', '-of', input.outputBase];
}

export function buildFfmpegWindowArgs(input: {
  readonly inputPath: string;
  readonly streamIndex: number;
  readonly window: MediaInterval;
  readonly wavPath: string;
}): string[] {
  const durationMs = input.window.endMs - input.window.startMs;
  return [
    '-hide_banner', '-nostats', '-nostdin', '-v', 'error', '-y',
    '-ss', (input.window.startMs / 1000).toFixed(3),
    '-t', (durationMs / 1000).toFixed(3),
    '-i', input.inputPath,
    '-map', '0:' + String(input.streamIndex),
    '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le',
    input.wavPath,
  ];
}

function parseClockTimestamp(raw: string): number | null {
  const match = /^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})$/u.exec(raw.trim());
  if (match === null) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const ms = Number(match[4]);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds) || !Number.isFinite(ms)) return null;
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + ms;
}

export interface ParsedWhisperCpp {
  readonly segments: readonly MediaSpeechSegment[];
  readonly language: string | null;
}

/** Parse whisper.cpp `-oj` output for one extracted window. Offsets are window-relative and mapped to canonical ms. */
export function parseWhisperCppJson(raw: unknown, window: MediaInterval): ParsedWhisperCpp {
  let document: unknown = raw;
  if (typeof raw === 'string') {
    try { document = JSON.parse(raw); } catch { throw new MediaError('MEDIA_ANALYSIS_FAILED', 'local speech helper returned malformed JSON'); }
  }
  if (document === null || typeof document !== 'object' || Array.isArray(document)) throw new MediaError('MEDIA_ANALYSIS_FAILED', 'local speech helper returned an unexpected result');
  const root = document as Record<string, unknown>;
  const transcription = root.transcription;
  if (!Array.isArray(transcription)) throw new MediaError('MEDIA_ANALYSIS_FAILED', 'local speech helper returned no transcription array');
  if (transcription.length > 5000) throw new MediaError('MEDIA_ANALYSIS_FAILED', 'local speech helper returned too many segments');
  const segments: MediaSpeechSegment[] = [];
  for (const entry of transcription) {
    if (entry === null || typeof entry !== 'object') throw new MediaError('MEDIA_ANALYSIS_FAILED', 'local speech helper returned a malformed segment');
    const item = entry as Record<string, unknown>;
    const offsets = item.offsets !== null && typeof item.offsets === 'object' ? item.offsets as Record<string, unknown> : {};
    let from = typeof offsets.from === 'number' && Number.isFinite(offsets.from) ? Math.round(offsets.from) : null;
    let to = typeof offsets.to === 'number' && Number.isFinite(offsets.to) ? Math.round(offsets.to) : null;
    if (from === null || to === null) {
      const stamps = item.timestamps !== null && typeof item.timestamps === 'object' ? item.timestamps as Record<string, unknown> : {};
      if (typeof stamps.from === 'string') from = parseClockTimestamp(stamps.from);
      if (typeof stamps.to === 'string') to = parseClockTimestamp(stamps.to);
    }
    if (from === null || to === null) continue;
    const text = typeof item.text === 'string' ? item.text.replace(/^\s+|\s+$/gu, '') : '';
    if (text.length === 0) continue;
    if (text.length > 8000) throw new MediaError('MEDIA_ANALYSIS_FAILED', 'local speech helper returned an overlong segment');
    const startMs = Math.max(window.startMs, Math.min(window.endMs, window.startMs + from));
    const endMs = Math.max(startMs, Math.min(window.endMs, window.startMs + to));
    if (endMs <= startMs) continue;
    segments.push({ startMs, endMs, text, confidence: 0, basis: 'observed' });
  }
  segments.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const result = root.result !== null && typeof root.result === 'object' ? root.result as Record<string, unknown> : {};
  const language = typeof result.language === 'string' && result.language.length > 0 ? result.language.slice(0, 32) : null;
  return { segments, language };
}

export interface WhisperCppSpeechAnalyzerOptions {
  /** Absolute path of whisper-cli.exe (v1.9.2 CUDA 12.4 build). */
  readonly executablePath: string;
  /** Absolute path of the Whisper large-v3-turbo ggml Q5_0 model file. */
  readonly modelPath: string;
  /** Public model label recorded on evidence (never a path). */
  readonly modelId?: string | undefined;
  /** Plugin-owned directory for temporary extracted WAV windows and CLI JSON output. */
  readonly workDir: string;
  readonly ffmpegPath?: string | undefined;
  readonly language?: string | undefined;
  readonly threads?: number | undefined;
  readonly resource?: 'cpu' | 'gpu' | undefined;
  readonly requiredFreeVramBytes?: number | undefined;
  /** Cross-process GPU admission lock directory (mkdir-based exclusive lock). */
  readonly gpuLockDir?: string | undefined;
  readonly gpuLockTimeoutMs?: number | undefined;
  readonly gpuLockStaleMs?: number | undefined;
  readonly id?: string | undefined;
  readonly version?: string | undefined;
}

const LOCK_OWNER_MARKER = 'owner';

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => { const t = setTimeout(resolveSleep, ms); t.unref?.(); });
}

/** Acquire a cross-process exclusive GPU lock by mkdir. Release only if we still own the marker. */
async function acquireGpuLock(lockDir: string, timeoutMs: number, signal: AbortSignal | undefined, staleMs: number): Promise<() => void> {
  const started = Date.now();
  const token = String(process.pid) + ':' + randomUUID();
  for (;;) {
    if (signalAborted(signal)) throw abortError();
    try {
      mkdirSync(lockDir);
      try { writeFileSync(join(lockDir, LOCK_OWNER_MARKER), token, 'utf8'); } catch { /* marker is best-effort diagnostic only */ }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          const current = readFileSync(join(lockDir, LOCK_OWNER_MARKER), 'utf8');
          if (current === token) rmSync(lockDir, { recursive: true, force: true });
        } catch { /* lock dir may already be gone */ }
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'EEXIST') throw new MediaError('MEDIA_UNAVAILABLE', 'GPU admission lock is unavailable');
      try {
        const info = statSync(lockDir);
        if (Date.now() - info.mtimeMs > staleMs) { rmSync(lockDir, { recursive: true, force: true }); continue; }
      } catch { /* lock changed between attempts */ }
      if (Date.now() - started >= timeoutMs) throw new MediaError('MEDIA_TIMEOUT', 'GPU admission wait timed out');
      await sleep(120);
    }
  }
}

export function createWhisperCppSpeechAnalyzer(options: WhisperCppSpeechAnalyzerOptions): MediaSpeechAnalyzer {
  if (!isAbsolute(options.executablePath)) throw new MediaError('MEDIA_UNAVAILABLE', 'speech executable path must be absolute');
  if (!isAbsolute(options.modelPath)) throw new MediaError('MEDIA_UNAVAILABLE', 'speech model path must be absolute');
  if (!isAbsolute(options.workDir)) throw new MediaError('MEDIA_UNAVAILABLE', 'speech work directory must be absolute');
  let executableOk = false;
  let modelOk = false;
  try { executableOk = statSync(options.executablePath).isFile(); } catch { executableOk = false; }
  try { modelOk = statSync(options.modelPath).isFile(); } catch { modelOk = false; }
  if (!executableOk) throw new MediaError('MEDIA_UNAVAILABLE', 'selected whisper.cpp executable is not installed');
  if (!modelOk) throw new MediaError('MEDIA_UNAVAILABLE', 'selected Whisper model is not installed');
  const language = typeof options.language === 'string' && options.language.length > 0 && options.language.length <= 32 ? options.language : 'auto';
  const threads = typeof options.threads === 'number' && Number.isFinite(options.threads) ? Math.max(1, Math.min(32, Math.trunc(options.threads))) : 4;
  const resource = options.resource === 'cpu' ? 'cpu' : 'gpu';
  const modelId = typeof options.modelId === 'string' && options.modelId.length > 0 ? options.modelId : WHISPER_CPP_MODEL_ID;
  const gpuLockStaleMs = Math.max(1000, Math.trunc(options.gpuLockStaleMs ?? 15 * 60_000));
  const gpuLockTimeoutMs = Math.max(1, Math.trunc(options.gpuLockTimeoutMs ?? 60_000));
  const params = Object.freeze({
    runtime: 'whisper.cpp-v1.9.2-cuda12.4',
    modelQuantization: 'Q5_0',
    language,
    threads,
    timestampGranularity: 'segment',
    extractor: 'ffmpeg-16k-mono-s16le',
    wordTimestamps: false,
  });
  return {
    id: options.id ?? WHISPER_CPP_ANALYZER_ID,
    version: options.version ?? '1',
    model: modelId,
    resource,
    requiredFreeVramBytes: resource === 'gpu' ? (options.requiredFreeVramBytes ?? 1024 * 1024 * 1024) : 0,
    params,
    async analyze(input: MediaSpeechAnalyzerInput): Promise<MediaSpeechAnalyzerResult> {
      if (signalAborted(input.signal)) throw abortError();
      const startedAt = Date.now();
      const remaining = (): number => Math.max(1, input.timeoutMs - (Date.now() - startedAt));
      if (remaining() <= 1) throw timeoutError();
      const workRoot = options.workDir;
      try { mkdirSync(workRoot, { recursive: true }); } catch { throw new MediaError('MEDIA_UNAVAILABLE', 'speech work directory is unavailable'); }
      let releaseGpu: (() => void) | undefined;
      let tmpDir: string | undefined;
      try {
        if (resource === 'gpu' && options.gpuLockDir !== undefined) {
          releaseGpu = await acquireGpuLock(resolve(options.gpuLockDir), Math.min(gpuLockTimeoutMs, remaining()), input.signal, gpuLockStaleMs);
        }
        const ffmpegPath = options.ffmpegPath ?? findExecutable('ffmpeg');
        if (ffmpegPath === undefined) throw new MediaError('MEDIA_UNAVAILABLE', 'ffmpeg is not available for local speech window extraction');
        if (!isAbsolute(ffmpegPath)) throw new MediaError('MEDIA_UNAVAILABLE', 'ffmpeg path is not absolute');
        try { tmpDir = mkdtempSync(join(workRoot, 'window-')); } catch { throw new MediaError('MEDIA_UNAVAILABLE', 'speech temporary directory is unavailable'); }
        const wavPath = join(tmpDir, 'window.wav');
        const outputBase = join(tmpDir, 'whisper');
        await runToolProcess(ffmpegPath, buildFfmpegWindowArgs({ inputPath: input.path, streamIndex: input.streamIndex, window: input.window, wavPath }), {
          timeoutMs: remaining(), ...(input.signal === undefined ? {} : { signal: input.signal }), maxOutputBytes: 64 * 1024,
        });
        if (signalAborted(input.signal)) throw abortError();
        if (remaining() <= 1) throw timeoutError();
        const env: Record<string, string> = {};
        const existingPath = process.env.PATH;
        env.PATH = dirname(options.executablePath) + (existingPath ? delimiter + existingPath : '');
        await runToolProcess(options.executablePath, buildWhisperCppArgs({ modelPath: options.modelPath, wavPath, outputBase, language, threads }), {
          timeoutMs: remaining(), ...(input.signal === undefined ? {} : { signal: input.signal }), maxOutputBytes: 1024 * 1024, env,
        });
        const jsonPath = outputBase + '.json';
        let size = 0;
        try { size = statSync(jsonPath).size; } catch { throw new MediaError('MEDIA_ANALYSIS_FAILED', 'local speech helper produced no result file'); }
        if (size <= 0 || size > 8 * 1024 * 1024) throw new MediaError('MEDIA_ANALYSIS_FAILED', 'local speech helper result is missing or too large');
        let raw: string;
        try { raw = readFileSync(jsonPath, 'utf8'); } catch { throw new MediaError('MEDIA_ANALYSIS_FAILED', 'local speech helper result could not be read'); }
        let parsed: ParsedWhisperCpp;
        try { parsed = parseWhisperCppJson(raw, input.window); } catch (error) { if (error instanceof MediaError) throw error; throw new MediaError('MEDIA_ANALYSIS_FAILED', 'local speech helper result could not be parsed'); }
        return { segments: parsed.segments, language: parsed.language, analyzed: input.window, costUsd: 0 };
      } finally {
        if (tmpDir !== undefined) { try { rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 }); } catch { /* best effort */ } }
        if (releaseGpu !== undefined) { try { releaseGpu(); } catch { /* best effort */ } }
      }
    },
  };
}

/** Resolve the managed whisper.cpp route under the plugin data directory, with optional env overrides for acceptance. */
export interface ManagedSpeechInstall {
  readonly executablePath: string;
  readonly modelPath: string;
  readonly modelId?: string | undefined;
}

export function createManagedSpeechAnalyzer(dataDir: string, env: NodeJS.ProcessEnv = process.env, installed?: ManagedSpeechInstall): MediaSpeechAnalyzer | undefined {
  const resolveMaybe = (value: string | undefined, fallback: string): string => resolve(value !== undefined && value.trim().length > 0 ? value.trim() : fallback);
  const rawCli = env.DSH_MEDIA_WHISPER_CLI;
  const rawModel = env.DSH_MEDIA_WHISPER_MODEL;
  const executablePath = rawCli !== undefined && rawCli.trim().length > 0 ? resolve(rawCli.trim())
    : (installed === undefined ? resolve(join(dataDir, 'runtime', 'whisper.cpp', 'whisper-cli.exe')) : resolve(installed.executablePath));
  const modelPath = rawModel !== undefined && rawModel.trim().length > 0 ? resolve(rawModel.trim())
    : (installed === undefined ? resolve(join(dataDir, 'models', 'whisper', 'ggml-large-v3-turbo-q5_0.bin')) : resolve(installed.modelPath));
  try {
    if (!statSync(executablePath).isFile() || !statSync(modelPath).isFile()) return undefined;
  } catch { return undefined; }
  const rawThreads = env.DSH_MEDIA_WHISPER_THREADS;
  const parsedThreads = rawThreads !== undefined ? Number(rawThreads) : Number.NaN;
  const workDir = join(dataDir, 'cache', 'speech');
  const gpuLockDir = env.DSH_MEDIA_GPU_LOCK_DIR !== undefined && env.DSH_MEDIA_GPU_LOCK_DIR.trim().length > 0
    ? resolve(env.DSH_MEDIA_GPU_LOCK_DIR.trim()) : join(workDir, 'gpu.lock');
  try {
    return createWhisperCppSpeechAnalyzer({
      executablePath,
      modelPath,
      workDir,
      modelId: env.DSH_MEDIA_WHISPER_MODEL_ID !== undefined && env.DSH_MEDIA_WHISPER_MODEL_ID.trim().length > 0 ? env.DSH_MEDIA_WHISPER_MODEL_ID.trim() : (installed?.modelId ?? WHISPER_CPP_MODEL_ID),
      ffmpegPath: findExecutable('ffmpeg') ?? undefined,
      language: env.DSH_MEDIA_WHISPER_LANGUAGE !== undefined && env.DSH_MEDIA_WHISPER_LANGUAGE.trim().length > 0 ? env.DSH_MEDIA_WHISPER_LANGUAGE.trim() : 'auto',
      threads: Number.isFinite(parsedThreads) && parsedThreads >= 1 ? parsedThreads : 4,
      resource: env.DSH_MEDIA_WHISPER_RESOURCE === 'cpu' ? 'cpu' : 'gpu',
      gpuLockDir,
    });
  } catch { return undefined; }
}
