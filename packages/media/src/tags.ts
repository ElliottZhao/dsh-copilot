/** Production local sound/music tag adapters: phase 0B selected AST ONNX q8 (+ optional CLAP zero-shot fallback).
 * TypeScript orchestration only: no Python, no cloud audio API, no automatic model download. */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  MediaError,
  type MediaInterval,
  type MediaJsonValue,
  type MediaTagAnalyzer,
  type MediaTagAnalyzerInput,
  type MediaTagAnalyzerResult,
  type MediaTagLabel,
  type MediaTagRouteInfo,
} from './contracts.ts';
import { runToolProcess } from './speech.ts';
import { findExecutable } from './probe.ts';

export const AST_TAG_ANALYZER_ID = 'ast-audioset-onnx';
export const AST_TAG_ANALYZER_VERSION = '1';
export const AST_TAG_MODEL_ID = 'onnx-community/ast-finetuned-audioset-10-10-0.4593-ONNX';
export const AST_TAG_MODEL_REVISION = '2fe67046c486b8b8bc90a7b469239b2dec822f72';
export const AST_TAG_MODEL_FILE = 'onnx/model_quantized.onnx';
export const AST_TAG_MODEL = `${AST_TAG_MODEL_ID}/${AST_TAG_MODEL_FILE}@${AST_TAG_MODEL_REVISION}`;
export const CLAP_TAG_ANALYZER_ID = 'clap-zero-shot-combined-onnx';
export const CLAP_TAG_ANALYZER_VERSION = '1';
export const CLAP_TAG_MODEL_ID = 'Xenova/larger_clap_music_and_speech';
export const CLAP_TAG_MODEL_REVISION = 'e9fd5ac1dbf3280936a7fc3ec8a020453ff184db';
export const CLAP_TAG_MODEL_FILE = 'onnx/model_quantized.onnx';
export const CLAP_TAG_MODEL = `${CLAP_TAG_MODEL_ID}/${CLAP_TAG_MODEL_FILE}@${CLAP_TAG_MODEL_REVISION}`;

/** Phase 0B route facts. Only the configured analyzer is used; fallbacks are never silently substituted. */
export const MEDIA_TAG_ROUTES: readonly MediaTagRouteInfo[] = Object.freeze([
  Object.freeze({ route: 'ast-audioset-onnx-q8', status: 'selected', reason: 'phase 0B selected AST AudioSet classifier (model_quantized.onnx q8) through @huggingface/transformers 4.3.2 resolving onnxruntime-node 1.30.0; explicit DirectML discrete adapter on Windows with CPU fallback' }),
  Object.freeze({ route: 'clap-zero-shot-combined-q8', status: 'fallback_available', reason: 'phase 0B verified the combined CLAP q8 model for zero-shot labels and embeddings on CPU/DirectML; task phrasing is sensitive and the sample was a tiny closed candidate set' }),
  Object.freeze({ route: 'clap-embedding-combined-q8', status: 'not_shipped', reason: 'audio/text embedding retrieval is not wired by this ticket; vectors are never mixed across model files, dtype or execution backend' }),
  Object.freeze({ route: 'muq-jev / mt3 / mert / muq', status: 'not_shipped', reason: 'excluded heavy music models are not defaults: Python-dependent or not validated as pure Node routes under the v1 distribution constraints' }),
]);

export const MEDIA_TAG_ROUTE_POLICY = 'Only a configured local sound/music tag analyzer runs. The phase 0B selected route is AST AudioSet q8 with an explicit DirectML adapter and CPU fallback; CLAP zero-shot is an explicit optional adapter, never a silent substitute. Missing runtime/model leaves tag coverage unknown without affecting transcription or lexical transcript search.';

const MUSIC_LABELS: readonly string[] = [
  'music', 'pop music', 'rock music', 'hip hop music', 'jazz', 'classical music', 'electronic music', 'reggae', 'country',
  'folk music', 'blues', 'funk', 'soul music', 'punk rock', 'heavy metal', 'drum and bass', 'dubstep', 'techno', 'house music',
  'ambient music', 'background music', 'soundtrack music', 'lullaby', 'new-age music', 'vocal music', 'a capella', 'choir',
  'music for children', 'music of bollywood', 'music of asia', 'music of africa', 'music of latin america', 'traditional music',
  'independent music', 'ska', 'swing music', 'bluegrass', 'salsa music', 'flamenco', 'opera', 'singing', 'male singing',
  'female singing', 'child singing', 'synthetic singing', 'yodeling', 'chant', 'mantra', 'rapping', 'humming',
];
const MUSIC_LABEL_SET = new Set(MUSIC_LABELS);

/** Deterministic, documented mapping from an AudioSet class name to the coarse music/sound modality. */
export function tagLabelModality(rawLabel: string): 'audio_event' | 'music' {
  const normalized = rawLabel.trim().toLowerCase().replace(/\s+/gu, ' ');
  if (MUSIC_LABEL_SET.has(normalized)) return 'music';
  if (/\bmusic\b/u.test(normalized)) return 'music';
  return 'audio_event';
}

export interface NormalizeTagOutputOptions {
  readonly topK?: number | undefined;
  readonly minScore?: number | undefined;
  readonly taxonomy?: string | null | undefined;
}

function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** Normalize pipeline classifier output into raw labels. No label renaming; scores are clamped analyzer outputs. */
export function normalizeTagClassifierOutput(raw: unknown, options: NormalizeTagOutputOptions = {}): MediaTagLabel[] {
  const topK = Math.max(1, Math.min(64, Math.trunc(options.topK ?? 5)));
  const minScore = typeof options.minScore === 'number' && Number.isFinite(options.minScore) ? Math.max(0, Math.min(1, options.minScore)) : 0;
  const list = Array.isArray(raw) ? raw : (raw !== null && typeof raw === 'object' && Array.isArray((raw as { labels?: unknown }).labels) ? (raw as { labels: unknown[] }).labels : []);
  const normalized: MediaTagLabel[] = [];
  for (const entry of list) {
    if (entry === null || typeof entry !== 'object') continue;
    const record = entry as { label?: unknown; score?: unknown };
    if (typeof record.label !== 'string' || record.label.trim().length === 0 || record.label.length > 256) continue;
    if (typeof record.score !== 'number' || !Number.isFinite(record.score)) continue;
    const score = Math.max(0, Math.min(1, record.score));
    if (score < minScore) continue;
    const rawLabel = record.label;
    normalized.push({ label: rawLabel, confidence: score, modality: tagLabelModality(rawLabel), taxonomy: options.taxonomy ?? null, category: null, rank: null });
  }
  normalized.sort((a, b) => b.confidence - a.confidence || (a.label < b.label ? -1 : (a.label > b.label ? 1 : 0)));
  return normalized.slice(0, topK).map((label, index) => ({ ...label, rank: index + 1 }));
}

export function buildFfmpegTagWindowArgs(input: {
  readonly path: string; readonly streamIndex: number; readonly window: MediaInterval;
  readonly sampleRate: number; readonly outPath: string;
}): string[] {
  const startSeconds = (input.window.startMs / 1000).toFixed(3);
  const durationSeconds = ((input.window.endMs - input.window.startMs) / 1000).toFixed(3);
  return [
    '-hide_banner', '-nostdin', '-y', '-loglevel', 'error',
    '-ss', startSeconds, '-t', durationSeconds, '-i', input.path,
    '-map', `0:${input.streamIndex}`, '-vn', '-ac', '1', '-ar', String(input.sampleRate), '-f', 'f32le', input.outPath,
  ];
}

async function decodeWindow(input: MediaTagAnalyzerInput, ffmpegPath: string, sampleRate: number): Promise<Float32Array> {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-media-tag-'));
  const outPath = join(directory, 'window.f32');
  try {
    const args = buildFfmpegTagWindowArgs({ path: input.path, streamIndex: input.streamIndex, window: input.window, sampleRate, outPath });
    await runToolProcess(ffmpegPath, args, {
      timeoutMs: Math.max(1, input.timeoutMs),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      maxOutputBytes: 64 * 1024,
    });
    let bytes: Buffer;
    try { bytes = readFileSync(outPath); } catch { throw new MediaError('MEDIA_ANALYSIS_FAILED', 'tag audio window could not be decoded'); }
    if (bytes.length === 0 || bytes.length % 4 !== 0) throw new MediaError('MEDIA_ANALYSIS_FAILED', 'tag audio window decoding produced no samples');
    const samples = new Float32Array(bytes.length / 4);
    for (let index = 0; index < samples.length; index += 1) samples[index] = bytes.readFloatLE(index * 4);
    return samples;
  } finally {
    try { rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* best effort temporary window cleanup */ }
  }
}

interface TransformersModule {
  pipeline(task: string, model: string, options: Record<string, unknown>): Promise<unknown>;
  env: Record<string, unknown>;
}

function snapshotPresent(modelsDir: string, modelId: string, modelFile: string): boolean {
  try {
    const root = join(modelsDir, ...modelId.split('/'));
    return existsSync(join(root, 'config.json')) && existsSync(join(root, ...modelFile.split('/'))) && statSync(join(root, ...modelFile.split('/'))).size > 0;
  } catch { return false; }
}

async function loadTransformers(modulePath: string | undefined): Promise<TransformersModule> {
  let specifier = '@huggingface/transformers';
  if (typeof modulePath === 'string' && modulePath.length > 0) {
    const trimmed = modulePath.replace(/[\\/]+$/u, '');
    if (existsSync(trimmed)) {
      if (statSync(trimmed).isDirectory()) {
        const entry = join(trimmed, 'dist', 'transformers.node.mjs');
        if (!existsSync(entry)) throw new MediaError('MEDIA_UNAVAILABLE', 'configured tag runtime module has no Node entry');
        specifier = pathToFileURL(entry).href;
      } else specifier = pathToFileURL(trimmed).href;
    } else if (isAbsolute(modulePath)) {
      throw new MediaError('MEDIA_UNAVAILABLE', 'configured tag runtime module path does not exist');
    } else specifier = modulePath;
  }
  try {
    const loaded: unknown = await import(specifier);
    const record = loaded as Partial<TransformersModule>;
    if (typeof record.pipeline !== 'function' || record.env === undefined || record.env === null) throw new Error('invalid module');
    return record as TransformersModule;
  } catch (error) {
    if (error instanceof MediaError) throw error;
    throw new MediaError('MEDIA_UNAVAILABLE', 'local tag runtime (@huggingface/transformers) is not installed or could not be loaded');
  }
}

export interface OnnxTagAnalyzerOptions {
  /** Absolute directory/file path of @huggingface/transformers 4.3.2 or a resolvable module specifier. */
  readonly modulePath?: string | undefined;
  /** Directory containing the cached Hugging Face model snapshot layout (modelId/config.json + onnx file). */
  readonly modelsDir: string;
  /** Absolute ffmpeg executable path. */
  readonly ffmpegPath: string;
  readonly model?: string | undefined;
  readonly modelFile?: string | undefined;
  readonly revision?: string | undefined;
  /** auto = try explicit DirectML device on Windows then fall back to CPU; cpu forces CPU. */
  readonly device?: 'auto' | 'cpu' | undefined;
  readonly dmlDeviceId?: number | undefined;
  readonly dtype?: 'q8' | undefined;
  readonly topK?: number | undefined;
  readonly minScore?: number | undefined;
  /** Candidate labels for CLAP zero-shot (required by createClapZeroShotTagAnalyzer). */
  readonly candidateLabels?: readonly string[] | undefined;
  readonly hypothesisTemplate?: string | undefined;
}

function validateOptions(options: OnnxTagAnalyzerOptions): void {
  if (options === null || typeof options !== 'object') throw new MediaError('MEDIA_INVALID_INPUT', 'tag analyzer options are required');
  if (typeof options.modelsDir !== 'string' || options.modelsDir.length === 0 || !existsSync(options.modelsDir)) throw new MediaError('MEDIA_UNAVAILABLE', 'local tag model directory is unavailable');
  if (typeof options.ffmpegPath !== 'string' || options.ffmpegPath.length === 0 || !isAbsolute(options.ffmpegPath)) throw new MediaError('MEDIA_UNAVAILABLE', 'ffmpeg executable path must be absolute for local tag decoding');
  if (options.device !== undefined && options.device !== 'auto' && options.device !== 'cpu') throw new MediaError('MEDIA_INVALID_INPUT', 'tag device must be auto or cpu');
  if (options.dmlDeviceId !== undefined && (!Number.isSafeInteger(options.dmlDeviceId) || options.dmlDeviceId < 0 || options.dmlDeviceId > 64)) throw new MediaError('MEDIA_INVALID_INPUT', 'dmlDeviceId must be a small non-negative integer');
}

interface LoadedPipeline { readonly pipeline: (audio: Float32Array, options?: Record<string, unknown>) => Promise<unknown>; readonly backend: 'dml' | 'cpu'; readonly dispose: () => Promise<void> | void; }

function createPipelineTagAnalyzer(createOptions: {
  readonly id: string; readonly version: string; readonly model: string; readonly task: string; readonly modelId: string; readonly modelFile: string;
  readonly sampleRate: number; readonly options: OnnxTagAnalyzerOptions; readonly zeroShot: boolean;
}): MediaTagAnalyzer {
  const { options, modelId, modelFile, sampleRate } = createOptions;
  validateOptions(options);
  const dtype = options.dtype ?? 'q8';
  const topK = options.topK ?? 5;
  const minScore = options.minScore ?? 0.01;
  const configuredDevice = options.device ?? 'auto';
  const existingSnapshot = snapshotPresent(options.modelsDir, modelId, modelFile);
  if (!existingSnapshot) throw new MediaError('MEDIA_UNAVAILABLE', 'local tag model snapshot is not present in the configured model directory');
  let loaded: LoadedPipeline | undefined;
  let loading: Promise<LoadedPipeline> | undefined;
  let disposed = false;
  let queue: Promise<void> = Promise.resolve();
  const dmlDeviceId = options.dmlDeviceId ?? 1;

  async function loadBackend(backend: 'dml' | 'cpu'): Promise<LoadedPipeline> {
    const module = await loadTransformers(options.modulePath);
    module.env.cacheDir = options.modelsDir;
    module.env.allowRemoteModels = false;
    module.env.allowLocalModels = true;
    const pipelineOptions: Record<string, unknown> = { device: backend === 'dml' ? 'dml' : 'cpu', dtype };
    if (backend === 'dml') pipelineOptions.session_options = { executionProviders: [{ name: 'dml', deviceId: dmlDeviceId }] };
    const instance = await module.pipeline(createOptions.task, modelId, pipelineOptions);
    const callable = instance as { dispose?: () => Promise<void> | void };
    const pipeline = instance as unknown as (audio: Float32Array, options?: Record<string, unknown>) => Promise<unknown>;
    if (typeof pipeline !== 'function') throw new Error('pipeline is not callable');
    return { pipeline, backend, dispose: typeof callable.dispose === 'function' ? callable.dispose.bind(callable) : () => undefined };
  }

  async function ensureLoaded(): Promise<LoadedPipeline> {
    if (disposed) throw new MediaError('MEDIA_UNAVAILABLE', 'tag analyzer has been disposed');
    if (loaded !== undefined) return loaded;
    if (loading === undefined) {
      loading = (async () => {
        if (configuredDevice === 'cpu' || process.platform !== 'win32') return await loadBackend('cpu');
        try { return await loadBackend('dml'); }
        catch {
          try { return await loadBackend('cpu'); }
          catch { throw new MediaError('MEDIA_UNAVAILABLE', 'local tag runtime/model could not be loaded on DirectML or CPU'); }
        }
      })();
    }
    try { loaded = await loading; return loaded; }
    catch (error) { loading = undefined; if (error instanceof MediaError) throw error; throw new MediaError('MEDIA_UNAVAILABLE', 'local tag runtime/model could not be loaded'); }
  }

  async function runOnce(input: MediaTagAnalyzerInput): Promise<MediaTagAnalyzerResult> {
    if (signalAborted(input.signal)) throw new MediaError('MEDIA_CANCELLED', 'operation was cancelled');
    if (!Number.isSafeInteger(input.window.startMs) || !Number.isSafeInteger(input.window.endMs) || input.window.startMs < 0 || input.window.endMs <= input.window.startMs) throw new MediaError('MEDIA_ANALYSIS_FAILED', 'tag analyzer received an invalid window');
    const audio = await decodeWindow(input, options.ffmpegPath, sampleRate);
    if (signalAborted(input.signal)) throw new MediaError('MEDIA_CANCELLED', 'operation was cancelled');
    let current = await ensureLoaded();
    let raw: unknown;
    try {
      raw = createOptions.zeroShot
        ? await current.pipeline(audio, { labels: [...(options.candidateLabels ?? [])], hypothesis_template: options.hypothesisTemplate ?? 'This is a sound of {}.' })
        : await current.pipeline(audio, { top_k: topK });
    } catch (error) {
      if (current.backend === 'dml' && configuredDevice === 'auto' && !disposed) {
        try { await current.dispose(); } catch { /* best effort */ }
        loaded = undefined; loading = undefined;
        current = await ensureLoaded();
        try {
          raw = createOptions.zeroShot
            ? await current.pipeline(audio, { labels: [...(options.candidateLabels ?? [])], hypothesis_template: options.hypothesisTemplate ?? 'This is a sound of {}.' })
            : await current.pipeline(audio, { top_k: topK });
        } catch { throw new MediaError('MEDIA_ANALYSIS_FAILED', 'local tag inference failed on DirectML and CPU fallback'); }
      } else throw new MediaError('MEDIA_ANALYSIS_FAILED', 'local tag inference failed');
    }
    if (signalAborted(input.signal)) throw new MediaError('MEDIA_CANCELLED', 'operation was cancelled');
    const labels = normalizeTagClassifierOutput(raw, { topK, minScore, taxonomy: createOptions.zeroShot ? 'clap-zero-shot' : 'audioset' });
    return { labels, analyzed: { startMs: input.window.startMs, endMs: input.window.endMs }, costUsd: 0, runtime: current.backend === 'dml' ? `dml:${dmlDeviceId}` : 'cpu' };
  }

  const params: Record<string, MediaJsonValue> = {
    dtype, topK, minScore, configuredDevice, dmlDeviceId: configuredDevice === 'cpu' ? null : dmlDeviceId,
    sampleRate, modelId, modelFile, revision: createOptions.options.revision ?? null,
  };
  if (createOptions.zeroShot) params.candidateLabels = [...(options.candidateLabels ?? [])] as unknown as MediaJsonValue;

  return {
    id: createOptions.id, version: createOptions.version, model: createOptions.model, resource: configuredDevice === 'cpu' || process.platform !== 'win32' ? 'cpu' : 'gpu', params,
    async analyze(input) {
      const result = queue.then(() => runOnce(input), () => runOnce(input));
      queue = result.then(() => undefined, () => undefined);
      return await result;
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      const current = loaded;
      loaded = undefined; loading = undefined;
      await queue.catch(() => undefined);
      if (current !== undefined) { try { await current.dispose(); } catch { /* best effort */ } }
    },
  };
}

/** AST AudioSet q8 raw-label adapter (phase 0B selected). Lazy loads the model; no download is attempted. */
export function createAstOnnxTagAnalyzer(options: OnnxTagAnalyzerOptions): MediaTagAnalyzer {
  return createPipelineTagAnalyzer({
    id: AST_TAG_ANALYZER_ID, version: AST_TAG_ANALYZER_VERSION,
    model: `${options.model ?? AST_TAG_MODEL_ID}/${options.modelFile ?? AST_TAG_MODEL_FILE}@${options.revision ?? AST_TAG_MODEL_REVISION}`,
    task: 'audio-classification', modelId: options.model ?? AST_TAG_MODEL_ID, modelFile: options.modelFile ?? AST_TAG_MODEL_FILE,
    sampleRate: 16000, options, zeroShot: false,
  });
}

/** Optional CLAP combined q8 zero-shot adapter with an explicit closed candidate-label set. */
export function createClapZeroShotTagAnalyzer(options: OnnxTagAnalyzerOptions): MediaTagAnalyzer {
  if (!Array.isArray(options.candidateLabels) || options.candidateLabels.length === 0 || options.candidateLabels.length > 64
    || options.candidateLabels.some((label) => typeof label !== 'string' || label.trim().length === 0 || label.length > 128)) {
    throw new MediaError('MEDIA_INVALID_INPUT', 'CLAP zero-shot tag analyzer requires 1-64 non-empty candidate labels');
  }
  return createPipelineTagAnalyzer({
    id: CLAP_TAG_ANALYZER_ID, version: CLAP_TAG_ANALYZER_VERSION,
    model: `${options.model ?? CLAP_TAG_MODEL_ID}/${options.modelFile ?? CLAP_TAG_MODEL_FILE}@${options.revision ?? CLAP_TAG_MODEL_REVISION}`,
    task: 'zero-shot-audio-classification', modelId: options.model ?? CLAP_TAG_MODEL_ID, modelFile: options.modelFile ?? CLAP_TAG_MODEL_FILE,
    sampleRate: 48000, options, zeroShot: true,
  });
}

/** Managed discovery: only an existing configured model snapshot + explicit runtime module enables tagging. */
export function createManagedTagAnalyzer(dataDir: string, env: NodeJS.ProcessEnv = process.env): MediaTagAnalyzer | undefined {
  if (env.DSH_MEDIA_TAG_ANALYZER === 'off') return undefined;
  const modelsDir = typeof env.DSH_MEDIA_TAG_MODELS_DIR === 'string' && env.DSH_MEDIA_TAG_MODELS_DIR.trim().length > 0 ? env.DSH_MEDIA_TAG_MODELS_DIR.trim() : join(dataDir, 'models', 'hf');
  const modulePath = typeof env.DSH_MEDIA_TAG_MODULE_PATH === 'string' && env.DSH_MEDIA_TAG_MODULE_PATH.trim().length > 0 ? env.DSH_MEDIA_TAG_MODULE_PATH.trim() : undefined;
  const modelId = typeof env.DSH_MEDIA_TAG_AST_MODEL === 'string' && env.DSH_MEDIA_TAG_AST_MODEL.trim().length > 0 ? env.DSH_MEDIA_TAG_AST_MODEL.trim() : AST_TAG_MODEL_ID;
  const modelFile = env.DSH_MEDIA_TAG_AST_FILE?.trim() || AST_TAG_MODEL_FILE;
  if (!snapshotPresent(modelsDir, modelId, modelFile)) return undefined;
  const discovered = env.DSH_MEDIA_FFMPEG_PATH?.trim() || findExecutable('ffmpeg');
  const ffmpegPath = typeof discovered === 'string' ? discovered : '';
  if (ffmpegPath.length === 0 || !isAbsolute(ffmpegPath)) return undefined;
  const rawDevice = env.DSH_MEDIA_TAG_DEVICE?.trim().toLowerCase();
  const device: 'auto' | 'cpu' = rawDevice === 'cpu' ? 'cpu' : 'auto';
  const rawDml = env.DSH_MEDIA_TAG_DML_DEVICE_ID?.trim();
  const parsedDml = rawDml === undefined || rawDml.length === 0 ? undefined : Number(rawDml);
  const dmlDeviceId = parsedDml !== undefined && Number.isSafeInteger(parsedDml) && parsedDml >= 0 && parsedDml <= 64 ? parsedDml : undefined;
  try {
    return createAstOnnxTagAnalyzer({
      ...(modulePath === undefined ? {} : { modulePath }), modelsDir, ffmpegPath, model: modelId, modelFile, device,
      ...(dmlDeviceId === undefined ? {} : { dmlDeviceId }),
      topK: 5, minScore: 0.01,
    });
  } catch { return undefined; }
}
