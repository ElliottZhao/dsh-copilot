/** Optional local embedding: deterministic vector helpers plus the phase 0B CLAP combined q8 ONNX adapter. */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  MediaError,
  type MediaEmbeddingAdapter,
  type MediaEmbeddingAdapterInfo,
  type MediaEmbeddingAdapterResult,
  type MediaEmbeddingAudioRequest,
  type MediaEmbeddingIndexModelInfo,
  type MediaEmbeddingModelInfo,
  type MediaEmbeddingTextRequest,
  type MediaInterval,
  type MediaJsonValue,
} from './contracts.ts';
import { findExecutable } from './probe.ts';
import { runToolProcess } from './speech.ts';

export const MEDIA_EMBEDDING_MODEL_ID = 'Xenova/larger_clap_music_and_speech';
export const MEDIA_EMBEDDING_MODEL_REVISION = 'e9fd5ac1dbf3280936a7fc3ec8a020453ff184db';
export const MEDIA_EMBEDDING_MODEL_SHA256 = '1118620d1f8c0585e8aff047f5ca464f6b4618dafa0422b4125a7f4beb05f191';
export const MEDIA_EMBEDDING_DIMENSION = 512;
export const MEDIA_EMBEDDING_DTYPE = 'q8';
export const MEDIA_EMBEDDING_PROVIDER = 'onnxruntime-node';
export const MEDIA_EMBEDDING_TEXT_VERSION = 'clap-larger-music-and-speech-tokenizer-truncation-v1';
export const MEDIA_EMBEDDING_ADAPTER_ID = 'local-clap-combined-q8';
export const MEDIA_EMBEDDING_ADAPTER_VERSION = '1';
export const MEDIA_EMBEDDING_ROUTE_POLICY = 'Phase 0B selected combined ClapModel onnx/model_quantized.onnx (q8, 512-d audio_embeds/text_embeds). Local onnxruntime-node only: DirectML with an explicit discrete device id (default 1, verified in phase 0B) or local CPU fallback. No cloud embedding API and no implicit model download.';

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return '{' + keys.filter((key) => record[key] !== undefined).map((key) => JSON.stringify(key) + ':' + canonicalJson(record[key])).join(',') + '}';
}

function boundedPart(value: unknown, fallback: string, max = 128): string {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim().slice(0, max) : fallback;
}

/** Cache/identity key includes provider, backend, dtype, model file/version and the text/tokenizer version. */
export function mediaEmbeddingIdentityKey(info: MediaEmbeddingModelInfo): string {
  return createHash('sha256').update(canonicalJson({
    id: info.id, version: info.version, model: info.model, modelVersion: info.modelVersion, modelSha256: info.modelSha256,
    dimension: info.dimension, textVersion: info.textVersion, dtype: info.dtype, provider: info.provider, backend: info.backend,
  }), 'utf8').digest('hex');
}

export function toMediaEmbeddingIndexModelInfo(info: MediaEmbeddingModelInfo): MediaEmbeddingIndexModelInfo {
  return Object.freeze({ ...info, embeddingKey: mediaEmbeddingIdentityKey(info) });
}

/** Validate an adapter vector. The vector must match the declared dimension and contain only finite numbers. */
export function normalizeMediaEmbeddingVector(raw: unknown, dimension: number): number[] | undefined {
  if (!Array.isArray(raw) || raw.length !== dimension) return undefined;
  const vector: number[] = [];
  for (const value of raw) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
    vector.push(Object.is(value, -0) ? 0 : value);
  }
  return vector;
}

export function mediaEmbeddingVectorJson(vector: readonly number[]): string {
  return JSON.stringify(vector);
}

export function parseMediaEmbeddingVector(raw: unknown, dimension: number): number[] | undefined {
  if (typeof raw !== 'string' || raw.length > 1024 * 1024) return undefined;
  try {
    return normalizeMediaEmbeddingVector(JSON.parse(raw) as unknown, dimension);
  } catch { return undefined; }
}

/** Raw cosine similarity in [-1,1]; a zero-norm vector yields 0 (no semantic evidence). */
export function mediaEmbeddingCosine(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let index = 0; index < a.length; index += 1) {
    const av = a[index] as number;
    const bv = b[index] as number;
    dot += av * bv; na += av * av; nb += bv * bv;
  }
  if (!(na > 0) || !(nb > 0)) return 0;
  return dot / Math.sqrt(na * nb);
}

export interface MediaEmbeddingSignatureEntry {
  readonly evidenceId: string;
  readonly inputHash: string;
  readonly vectorJson: string;
}

/** Stable signature of the complete vector document set, including vectors and evidence references. */
export function mediaEmbeddingSignature(entries: readonly MediaEmbeddingSignatureEntry[]): string {
  const sorted = entries.slice().sort((a, b) => (a.evidenceId < b.evidenceId ? -1 : (a.evidenceId > b.evidenceId ? 1 : 0)));
  const hash = createHash('sha256');
  for (const entry of sorted) {
    hash.update(entry.evidenceId, 'utf8'); hash.update('\u0000', 'utf8');
    hash.update(entry.inputHash, 'utf8'); hash.update('\u0000', 'utf8');
    hash.update(createHash('sha256').update(entry.vectorJson, 'utf8').digest('hex'), 'utf8');
    hash.update('\n', 'utf8');
  }
  return hash.digest('hex');
}

export function mediaEmbeddingInputHash(text: string): string {
  return createHash('sha256').update('text\u0000', 'utf8').update(text, 'utf8').digest('hex');
}

/**
 * Derive the authoritative-evidence text that the semantic index embeds. Transcripts carry payload.text;
 * optional sound/music label evidence carries payload.label or payload.labels. No text means no embedding
 * document (this is not evidence of absence and never creates an embedding-shaped evidence row).
 */
export function mediaEmbeddingTextFromPayload(payload: Readonly<Record<string, MediaJsonValue>>): string | undefined {
  const text = typeof payload.text === 'string' ? payload.text.trim() : '';
  let label = typeof payload.label === 'string' ? payload.label.trim() : '';
  if (label.length === 0 && Array.isArray(payload.labels)) {
    const labels: string[] = [];
    for (const item of payload.labels) {
      if (typeof item === 'string' && item.trim().length > 0) labels.push(item.trim());
      else if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
        const nested = (item as { label?: unknown; name?: unknown }).label ?? (item as { label?: unknown; name?: unknown }).name;
        if (typeof nested === 'string' && nested.trim().length > 0) labels.push(nested.trim());
      }
    }
    label = labels.join(', ');
  }
  if (label.length === 0) {
    for (const key of ['caption', 'description', 'summary'] as const) {
      const value = payload[key];
      if (typeof value === 'string' && value.trim().length > 0) { label = value.trim(); break; }
    }
  }
  if (label.length > 0 && text.length > 0) return (label + ': ' + text).slice(0, 8000);
  if (text.length > 0) return text.slice(0, 8000);
  if (label.length > 0) return label.slice(0, 8000);
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Real local adapter: combined CLAP q8 via @huggingface/transformers + onnxruntime-node (lazy, local only)
// ---------------------------------------------------------------------------------------------------------------

export interface LocalClapEmbeddingAdapterOptions {
  /** Adapter/model metadata recorded on the index. */
  readonly id?: string | undefined;
  readonly version?: string | undefined;
  readonly modelId?: string | undefined;
  readonly modelVersion?: string | undefined;
  readonly modelSha256?: string | null | undefined;
  readonly textVersion?: string | undefined;
  readonly batchSize?: number | undefined;
  /** Directory that holds the Hugging Face repo cache (e.g. .../models/hf). Preferred over modelDir. */
  readonly cacheDir?: string | undefined;
  /** Local repo directory (.../Xenova/larger_clap_music_and_speech); derived cache/model ids when cacheDir is absent. */
  readonly modelDir?: string | undefined;
  /** Directory whose node_modules contains @huggingface/transformers (e.g. the phase 0B npm dir). */
  readonly moduleRoot?: string | undefined;
  /** auto (try DirectML then CPU), directml (explicit discrete device id) or cpu. Default auto. */
  readonly device?: 'auto' | 'directml' | 'cpu' | undefined;
  /** Explicit DirectML adapter index. Phase 0B selected the discrete GPU at deviceId 1 on this host. */
  readonly dmlDeviceId?: number | undefined;
  readonly ffmpegPath?: string | undefined;
  readonly workDir?: string | undefined;
  readonly gpuLockDir?: string | undefined;
  readonly gpuLockTimeoutMs?: number | undefined;
  readonly gpuLockStaleMs?: number | undefined;
  readonly maxAudioMs?: number | undefined;
}

interface ClapTensorLike { readonly data: Float32Array | readonly number[]; readonly dims: readonly number[]; }
interface ClapModelLike {
  (inputs: Record<string, unknown>): Promise<Record<string, unknown>>;
  dispose?(): Promise<void> | void;
}
interface ClapProcessorLike {
  (audio: Float32Array): Promise<Record<string, unknown>> | Record<string, unknown>;
}
interface ClapTokenizerLike {
  (texts: string[], options?: Record<string, unknown>): Record<string, unknown>;
}
interface TransformersModuleLike {
  readonly env: Record<string, unknown>;
  readonly AutoProcessor: { from_pretrained(id: string, options?: Record<string, unknown>): Promise<ClapProcessorLike> };
  readonly AutoTokenizer: { from_pretrained(id: string, options?: Record<string, unknown>): Promise<ClapTokenizerLike> };
  readonly ClapModel: { from_pretrained(id: string, options?: Record<string, unknown>): Promise<ClapModelLike> };
}

const LOCK_OWNER_MARKER = 'owner';
function signalAborted(signal: AbortSignal | undefined): boolean { return signal?.aborted === true; }
function sleep(ms: number): Promise<void> { return new Promise((resolveSleep) => { const timer = setTimeout(resolveSleep, ms); timer.unref?.(); }); }

async function acquireEmbeddingGpuLock(lockDir: string, timeoutMs: number, signal: AbortSignal | undefined, staleMs: number): Promise<() => void> {
  const started = Date.now();
  const token = String(process.pid) + ':' + randomUUID();
  for (;;) {
    if (signal?.aborted === true) throw new MediaError('MEDIA_CANCELLED', 'operation was cancelled');
    try {
      mkdirSync(lockDir);
      try { writeFileSync(join(lockDir, LOCK_OWNER_MARKER), token, 'utf8'); } catch { /* marker is diagnostic only */ }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          const current = readFileSync(join(lockDir, LOCK_OWNER_MARKER), 'utf8');
          if (current === token) rmSync(lockDir, { recursive: true, force: true });
        } catch { /* lock may already be gone */ }
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'EEXIST') throw new MediaError('MEDIA_UNAVAILABLE', 'embedding GPU admission lock is unavailable');
      try {
        const info = statSync(lockDir);
        if (Date.now() - info.mtimeMs > staleMs) { rmSync(lockDir, { recursive: true, force: true }); continue; }
      } catch { /* lock changed between attempts */ }
      if (Date.now() - started >= timeoutMs) throw new MediaError('MEDIA_TIMEOUT', 'embedding GPU admission wait timed out');
      await sleep(120);
    }
  }
}

function upstreamEmbeddingError(error: unknown, fallback: string): MediaError {
  if (error instanceof MediaError) return error;
  return new MediaError('MEDIA_ANALYSIS_FAILED', fallback);
}

function loadTransformersModule(moduleRoot: string | undefined): Promise<TransformersModuleLike> {
  try {
    if (moduleRoot === undefined || moduleRoot.trim().length === 0) throw new Error('missing module root');
    const root = resolve(moduleRoot);
    const requireFromRoot = createRequire(join(root, 'package.json'));
    const resolved = requireFromRoot.resolve('@huggingface/transformers');
    return import(pathToFileURL(resolved).href).then((loaded: unknown) => loaded as TransformersModuleLike);
  } catch {
    return Promise.reject(new MediaError('MEDIA_UNAVAILABLE', 'local embedding runtime modules are unavailable; no download was attempted'));
  }
}

/**
 * Lazy local CLAP adapter. Model loading happens on the first prepare/embed call. No network access is permitted:
 * transformers.js is configured with allowRemoteModels=false and only reads local cache/model files.
 */
export function createLocalClapEmbeddingAdapter(options: LocalClapEmbeddingAdapterOptions = {}): MediaEmbeddingAdapter {
  const id = boundedPart(options.id, MEDIA_EMBEDDING_ADAPTER_ID);
  const version = boundedPart(options.version, MEDIA_EMBEDDING_ADAPTER_VERSION);
  const textVersion = boundedPart(options.textVersion, MEDIA_EMBEDDING_TEXT_VERSION);
  const modelId = boundedPart(options.modelId, MEDIA_EMBEDDING_MODEL_ID, 256);
  const modelVersion = boundedPart(options.modelVersion, MEDIA_EMBEDDING_MODEL_REVISION, 256);
  const modelSha256 = options.modelSha256 === undefined ? MEDIA_EMBEDDING_MODEL_SHA256 : options.modelSha256;
  const batchSize = Number.isFinite(options.batchSize) ? Math.max(1, Math.min(64, Math.trunc(options.batchSize as number))) : 4;
  const requestedDevice = options.device ?? 'auto';
  const dmlDeviceId = Number.isInteger(options.dmlDeviceId) ? Math.trunc(options.dmlDeviceId as number) : 1;
  const maxAudioMs = Number.isFinite(options.maxAudioMs) ? Math.max(1000, Math.min(60_000, Math.trunc(options.maxAudioMs as number))) : 10_000;
  const gpuLockTimeoutMs = Math.max(1, Math.trunc(options.gpuLockTimeoutMs ?? 60_000));
  const gpuLockStaleMs = Math.max(1000, Math.trunc(options.gpuLockStaleMs ?? 15 * 60_000));
  let backend = requestedDevice === 'cpu' ? 'cpu' : 'directml';
  let module: TransformersModuleLike | undefined;
  let processor: ClapProcessorLike | undefined;
  let tokenizer: ClapTokenizerLike | undefined;
  let model: ClapModelLike | undefined;
  let dummyAudioInputs: Record<string, unknown> | undefined;
  let preparedPromise: Promise<void> | undefined;
  let ready = false;
  let closed = false;

  const info = (): MediaEmbeddingAdapterInfo => Object.freeze({
    id, version, model: modelId, modelVersion, modelSha256, dimension: MEDIA_EMBEDDING_DIMENSION,
    textVersion, dtype: MEDIA_EMBEDDING_DTYPE, provider: MEDIA_EMBEDDING_PROVIDER, backend, batchSize,
  });

  function cacheSettings(): { cacheDir: string; loadId: string } {
    if (typeof options.cacheDir === 'string' && options.cacheDir.trim().length > 0) {
      return { cacheDir: resolve(options.cacheDir.trim()), loadId: modelId };
    }
    if (typeof options.modelDir === 'string' && options.modelDir.trim().length > 0) {
      const modelDir = resolve(options.modelDir.trim());
      const owner = basename(dirname(modelDir));
      const repo = basename(modelDir);
      return { cacheDir: resolve(modelDir, '..', '..'), loadId: owner + '/' + repo };
    }
    throw new MediaError('MEDIA_UNAVAILABLE', 'no local embedding model cache directory is configured');
  }

  function tensorVector(tensor: unknown, expectedRows: number): number[][] | undefined {
    if (tensor === null || typeof tensor !== 'object') return undefined;
    const value = tensor as ClapTensorLike;
    const data = value.data;
    const dims = Array.isArray(value.dims) ? value.dims : [];
    const rows = dims.length >= 2 ? Number(dims[0]) : 1;
    const dimension = dims.length >= 2 ? Number(dims[1]) : Number(dims[0]);
    if (rows !== expectedRows || dimension !== MEDIA_EMBEDDING_DIMENSION) return undefined;
    const vectors: number[][] = [];
    for (let row = 0; row < rows; row += 1) {
      const vector: number[] = [];
      for (let column = 0; column < dimension; column += 1) {
        const raw = data[row * dimension + column];
        if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
        vector.push(raw);
      }
      vectors.push(vector);
    }
    return vectors;
  }

  async function runCombined(texts: readonly string[], audioInputs: Record<string, unknown>): Promise<{ texts: number[][]; audio: number[][] } | undefined> {
    if (tokenizer === undefined || model === undefined) return undefined;
    const tokenized = tokenizer([...texts], { padding: true, truncation: true });
    const output = await model({ ...tokenized, ...audioInputs });
    const textVectors = tensorVector(output.text_embeds, texts.length);
    const audioVectors = tensorVector(output.audio_embeds, 1);
    if (textVectors === undefined || audioVectors === undefined) return undefined;
    return { texts: textVectors, audio: audioVectors };
  }

  async function initializeDevice(device: 'dml' | 'cpu'): Promise<void> {
    if (module === undefined) throw new MediaError('MEDIA_UNAVAILABLE', 'embedding runtime module is not loaded');
    if (processor === undefined || tokenizer === undefined) throw new MediaError('MEDIA_UNAVAILABLE', 'embedding processor is not loaded');
    const modelOptions: Record<string, unknown> = { device, dtype: MEDIA_EMBEDDING_DTYPE };
    if (device === 'dml') modelOptions.session_options = { executionProviders: [{ name: 'dml', deviceId: dmlDeviceId }] };
    const loaded = await module.ClapModel.from_pretrained(cacheSettings().loadId, modelOptions);
    model = loaded;
    try {
      const dummy = await processor(new Float32Array(48_000));
      const smoke = await runCombined(['warmup'], dummy);
      if (smoke === undefined) throw new Error('embedding smoke output has an unexpected shape');
    } catch (error) {
      model = undefined;
      dummyAudioInputs = undefined;
      try { await loaded.dispose?.(); } catch { /* best effort */ }
      throw error;
    }
    dummyAudioInputs = await processor(new Float32Array(48_000));
  }

  async function prepareInternal(signal: AbortSignal | undefined): Promise<void> {
    if (ready) return;
    if (closed) throw new MediaError('MEDIA_UNAVAILABLE', 'embedding adapter is disposed');
    const { cacheDir } = cacheSettings();
    const moduleRoot = options.moduleRoot ?? (typeof process.env.DSH_MEDIA_EMBEDDING_MODULE_ROOT === 'string' ? process.env.DSH_MEDIA_EMBEDDING_MODULE_ROOT : undefined);
    module = await loadTransformersModule(moduleRoot);
    const env = module.env;
    env.cacheDir = cacheDir;
    env.allowRemoteModels = false;
    env.allowLocalModels = true;
    try {
      processor = await module.AutoProcessor.from_pretrained(cacheSettings().loadId);
      tokenizer = await module.AutoTokenizer.from_pretrained(cacheSettings().loadId);
    } catch (error) {
      throw upstreamEmbeddingError(error, 'local embedding processor/tokenizer could not be loaded');
    }
    const wantsGpu = requestedDevice !== 'cpu';
    let release: (() => void) | undefined;
    if (wantsGpu && options.gpuLockDir !== undefined) release = await acquireEmbeddingGpuLock(resolve(options.gpuLockDir), gpuLockTimeoutMs, signal, gpuLockStaleMs);
    try {
      if (signal?.aborted === true) throw new MediaError('MEDIA_CANCELLED', 'operation was cancelled');
      if (requestedDevice === 'cpu') {
        backend = 'cpu';
        await initializeDevice('cpu');
        ready = true;
        return;
      }
      try {
        backend = 'directml';
        await initializeDevice('dml');
        ready = true;
        return;
      } catch (error) {
        if (error instanceof MediaError && error.code === 'MEDIA_CANCELLED') throw error;
        // DirectML unavailable/failed: fall back to the same combined q8 model on local CPU.
        try { await model?.dispose?.(); } catch { /* best effort */ }
        model = undefined; dummyAudioInputs = undefined;
        if (requestedDevice === 'directml') {
          throw upstreamEmbeddingError(error, 'DirectML embedding initialization failed and CPU fallback was not requested');
        }
        backend = 'cpu';
        try {
          await initializeDevice('cpu');
        } catch (cpuError) {
          throw upstreamEmbeddingError(cpuError, 'local embedding model could not be initialized on CPU');
        }
        ready = true;
      }
    } finally {
      if (release !== undefined) { try { release(); } catch { /* best effort */ } }
    }
  }

  function prepareWith(signal: AbortSignal | undefined): Promise<void> {
    if (ready) return Promise.resolve();
    if (preparedPromise === undefined) {
      preparedPromise = prepareInternal(signal).catch((error: unknown) => {
        preparedPromise = undefined;
        ready = false;
        throw error;
      });
    }
    return preparedPromise;
  }

  async function withGpuLock<T>(signal: AbortSignal | undefined, action: () => Promise<T>): Promise<T> {
    if (backend === 'cpu' || options.gpuLockDir === undefined) return action();
    const release = await acquireEmbeddingGpuLock(resolve(options.gpuLockDir), gpuLockTimeoutMs, signal, gpuLockStaleMs);
    try { return await action(); } finally { try { release(); } catch { /* best effort */ } }
  }

  return {
    get info(): MediaEmbeddingAdapterInfo { return info(); },
    async prepare(): Promise<void> { await prepareWith(undefined); },
    async embedText(request: MediaEmbeddingTextRequest): Promise<MediaEmbeddingAdapterResult> {
      if (closed) throw new MediaError('MEDIA_UNAVAILABLE', 'embedding adapter is disposed');
      if (signalAborted(request.signal)) throw new MediaError('MEDIA_CANCELLED', 'operation was cancelled');
      if (!Array.isArray(request.texts) || request.texts.length === 0 || request.texts.length > 512) throw new MediaError('MEDIA_INVALID_INPUT', 'embedding texts must be a non-empty bounded array');
      if (request.texts.some((text) => typeof text !== 'string' || text.length === 0 || text.length > 8000)) throw new MediaError('MEDIA_INVALID_INPUT', 'embedding text must be a bounded non-empty string');
      await prepareWith(request.signal);
      if (tokenizer === undefined || model === undefined || dummyAudioInputs === undefined || processor === undefined) throw new MediaError('MEDIA_UNAVAILABLE', 'embedding model is not ready');
      return withGpuLock(request.signal, async () => {
        const vectors: number[][] = [];
        const batchSizes: number[] = [];
        for (let start = 0; start < request.texts.length; start += batchSize) {
          if (signalAborted(request.signal)) throw new MediaError('MEDIA_CANCELLED', 'operation was cancelled');
          const batch = request.texts.slice(start, start + batchSize);
          let result: { texts: number[][]; audio: number[][] } | undefined;
          try { result = await runCombined(batch, dummyAudioInputs as Record<string, unknown>); }
          catch (error) { throw upstreamEmbeddingError(error, 'local text embedding inference failed'); }
          if (result === undefined) throw new MediaError('MEDIA_ANALYSIS_FAILED', 'local text embedding returned an unexpected shape');
          vectors.push(...result.texts);
          batchSizes.push(batch.length);
        }
        return { vectors, batchSizes };
      });
    },
    async embedAudio(request: MediaEmbeddingAudioRequest): Promise<MediaEmbeddingAdapterResult> {
      if (closed) throw new MediaError('MEDIA_UNAVAILABLE', 'embedding adapter is disposed');
      if (signalAborted(request.signal)) throw new MediaError('MEDIA_CANCELLED', 'operation was cancelled');
      if (!isAbsolute(request.path)) throw new MediaError('MEDIA_INVALID_INPUT', 'embedding audio path must be absolute');
      if (!Number.isSafeInteger(request.startMs) || !Number.isSafeInteger(request.endMs) || request.startMs < 0 || request.endMs <= request.startMs) throw new MediaError('MEDIA_INVALID_INPUT', 'embedding audio range is invalid');
      if (!Number.isSafeInteger(request.streamIndex) || request.streamIndex < 0) throw new MediaError('MEDIA_INVALID_INPUT', 'embedding audio stream index is invalid');
      await prepareWith(request.signal);
      if (tokenizer === undefined || model === undefined || dummyAudioInputs === undefined || processor === undefined) throw new MediaError('MEDIA_UNAVAILABLE', 'embedding model is not ready');
      const activeProcessor = processor;
      const ffmpegPath = options.ffmpegPath ?? findExecutable('ffmpeg');
      if (ffmpegPath === undefined || !isAbsolute(ffmpegPath)) throw new MediaError('MEDIA_UNAVAILABLE', 'ffmpeg is not available for local embedding audio extraction');
      const startedAt = Date.now();
      const workDir = options.workDir ?? join(dirname(request.path), '.dsh-media-embedding');
      let tmpDir: string | undefined;
      let audioVectors: number[][] | undefined;
      try {
        await withGpuLock(request.signal, async () => {
          try { mkdirSync(workDir, { recursive: true }); tmpDir = mkdtempSync(join(workDir, 'embed-')); }
          catch { throw new MediaError('MEDIA_UNAVAILABLE', 'embedding work directory is unavailable'); }
          const audioPath = join(tmpDir as string, 'audio.f32');
          const durationMs = Math.min(request.endMs - request.startMs, maxAudioMs);
          const remaining = (): number => Math.max(1, request.timeoutMs - (Date.now() - startedAt));
          if (remaining() <= 1) throw new MediaError('MEDIA_TIMEOUT', 'embedding audio extraction timed out');
          await runToolProcess(ffmpegPath, [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-ss', (request.startMs / 1000).toString(), '-t', (durationMs / 1000).toString(),
            '-i', request.path, '-map', '0:' + request.streamIndex, '-vn', '-ac', '1', '-ar', '48000', '-f', 'f32le', audioPath,
          ], { timeoutMs: remaining(), ...(request.signal === undefined ? {} : { signal: request.signal }), maxOutputBytes: 64 * 1024 });
          if (signalAborted(request.signal)) throw new MediaError('MEDIA_CANCELLED', 'operation was cancelled');
          let bytes: Buffer;
          try { bytes = readFileSync(audioPath); } catch { throw new MediaError('MEDIA_ANALYSIS_FAILED', 'local embedding audio extraction produced no samples'); }
          if (bytes.length < 4 || bytes.length > 64 * 1024 * 1024) throw new MediaError('MEDIA_ANALYSIS_FAILED', 'local embedding audio extraction produced an unusable sample buffer');
          const usable = bytes.length - (bytes.length % 4);
          const copy = new Float32Array(usable / 4);
          for (let offset = 0; offset < usable; offset += 4) copy[offset / 4] = bytes.readFloatLE(offset);
          let processed: Record<string, unknown>;
          try { processed = await activeProcessor(copy); }
          catch (error) { throw upstreamEmbeddingError(error, 'local embedding audio preprocessing failed'); }
          let result: { texts: number[][]; audio: number[][] } | undefined;
          try { result = await runCombined([''], processed); }
          catch (error) { throw upstreamEmbeddingError(error, 'local audio embedding inference failed'); }
          if (result === undefined) throw new MediaError('MEDIA_ANALYSIS_FAILED', 'local audio embedding returned an unexpected shape');
          audioVectors = result.audio;
        });
        if (audioVectors === undefined || audioVectors.length !== 1) throw new MediaError('MEDIA_ANALYSIS_FAILED', 'local audio embedding returned an unexpected vector count');
        return { vectors: audioVectors, batchSizes: [1] };
      } finally {
        if (tmpDir !== undefined) { try { rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 }); } catch { /* best effort */ } }
      }
    },
    async dispose(): Promise<void> {
      if (closed) return;
      closed = true; ready = false;
      try { await model?.dispose?.(); } catch { /* best effort */ }
      model = undefined; processor = undefined; tokenizer = undefined; dummyAudioInputs = undefined; module = undefined;
    },
  };
}

/** Resolve an explicitly configured local CLAP adapter (env overrides for acceptance; no implicit download). */
export function createManagedEmbeddingAdapter(dataDir: string, env: NodeJS.ProcessEnv = process.env): MediaEmbeddingAdapter | undefined {
  const rawCache = env.DSH_MEDIA_EMBEDDING_CACHE_DIR;
  const rawModelDir = env.DSH_MEDIA_EMBEDDING_MODEL_DIR;
  const moduleRoot = env.DSH_MEDIA_EMBEDDING_MODULE_ROOT;
  if (moduleRoot === undefined || moduleRoot.trim().length === 0) return undefined;
  const cacheDir = rawCache !== undefined && rawCache.trim().length > 0 ? resolve(rawCache.trim()) : undefined;
  let modelDir = rawModelDir !== undefined && rawModelDir.trim().length > 0 ? resolve(rawModelDir.trim()) : undefined;
  if (cacheDir === undefined && modelDir === undefined) return undefined;
  const checkFiles = (dir: string): boolean => {
    try {
      return statSync(join(dir, 'config.json')).isFile()
        && statSync(join(dir, 'tokenizer.json')).isFile()
        && statSync(join(dir, 'preprocessor_config.json')).isFile()
        && statSync(join(dir, 'onnx', 'model_quantized.onnx')).isFile();
    } catch { return false; }
  };
  let filesOk = false;
  if (modelDir !== undefined) filesOk = checkFiles(modelDir);
  if (!filesOk && cacheDir !== undefined && modelDir === undefined) {
    const modelId = env.DSH_MEDIA_EMBEDDING_MODEL_ID !== undefined && env.DSH_MEDIA_EMBEDDING_MODEL_ID.trim().length > 0 ? env.DSH_MEDIA_EMBEDDING_MODEL_ID.trim() : MEDIA_EMBEDDING_MODEL_ID;
    filesOk = checkFiles(join(cacheDir, ...modelId.split('/')));
  }
  if (!filesOk) return undefined;
  if (modelDir !== undefined && !checkFiles(modelDir)) modelDir = undefined;
  const rawDevice = env.DSH_MEDIA_EMBEDDING_DEVICE;
  const device: LocalClapEmbeddingAdapterOptions['device'] = rawDevice === 'cpu' ? 'cpu' : rawDevice === 'dml' || rawDevice === 'directml' ? 'directml' : 'auto';
  const parsedDml = env.DSH_MEDIA_EMBEDDING_DML_DEVICE_ID !== undefined ? Number(env.DSH_MEDIA_EMBEDDING_DML_DEVICE_ID) : Number.NaN;
  const parsedBatch = env.DSH_MEDIA_EMBEDDING_BATCH_SIZE !== undefined ? Number(env.DSH_MEDIA_EMBEDDING_BATCH_SIZE) : Number.NaN;
  const gpuLockDir = env.DSH_MEDIA_GPU_LOCK_DIR !== undefined && env.DSH_MEDIA_GPU_LOCK_DIR.trim().length > 0
    ? resolve(env.DSH_MEDIA_GPU_LOCK_DIR.trim()) : join(dataDir, 'cache', 'embedding', 'gpu.lock');
  try {
    return createLocalClapEmbeddingAdapter({
      moduleRoot: resolve(moduleRoot.trim()),
      ...(cacheDir === undefined ? {} : { cacheDir }),
      ...(modelDir === undefined ? {} : { modelDir }),
      device,
      ...(Number.isInteger(parsedDml) && parsedDml >= 0 ? { dmlDeviceId: parsedDml } : {}),
      ...(Number.isInteger(parsedBatch) && parsedBatch >= 1 ? { batchSize: parsedBatch } : {}),
      workDir: join(dataDir, 'cache', 'embedding'),
      gpuLockDir,
    });
  } catch { return undefined; }
}
