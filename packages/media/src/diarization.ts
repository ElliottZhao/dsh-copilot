/** Production local diarization adapter: phase 0A selected sherpa-onnx CPU OfflineSpeakerDiarization in a killable worker. */
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MEDIA_DIARIZATION_ANALYZER_ID,
  MediaError,
  type MediaDiarizationAnalyzer,
  type MediaDiarizationAnalyzerInput,
  type MediaDiarizationAnalyzerResult,
  type MediaDiarizationSegment,
} from './contracts.ts';
import { findExecutable } from './probe.ts';
import { runToolProcess } from './speech.ts';

export interface SherpaOnnxDiarizationAnalyzerOptions {
  /** Directory from which `require('sherpa-onnx-node')` resolves (for example the phase 0A tools/sherpa directory). */
  readonly libRoot: string;
  readonly segmentationModelPath: string;
  readonly embeddingModelPath: string;
  /** Plugin-owned directory for temporary extracted f32 audio and worker job files. */
  readonly workDir: string;
  readonly ffmpegPath?: string | undefined;
  readonly threads?: number | undefined;
  readonly threshold?: number | undefined;
  readonly numClusters?: number | undefined;
  readonly minDurationOn?: number | undefined;
  readonly minDurationOff?: number | undefined;
  readonly id?: string | undefined;
  readonly version?: string | undefined;
}

export interface DiarizationWorkerJob {
  readonly modulePath: string;
  readonly audioPath: string;
  readonly segmentationModelPath: string;
  readonly embeddingModelPath: string;
  readonly sampleRate: 16000;
  readonly threads: number;
  readonly threshold: number;
  readonly numClusters: number;
  readonly minDurationOn: number;
  readonly minDurationOff: number;
}

function intOption(value: number | undefined, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, Math.trunc(value))) : fallback;
}

function numberOption(value: number | undefined, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

function resolveSherpaModule(libRoot: string): { readonly modulePath: string; readonly packageVersion: string | null } | undefined {
  try {
    const root = resolve(libRoot);
    const packageJson = join(root, 'package.json');
    if (existsSync(packageJson)) {
      const pkg = JSON.parse(readFileSync(packageJson, 'utf8')) as { name?: unknown; version?: unknown; main?: unknown };
      if (pkg.name === 'sherpa-onnx-node') {
        const main = typeof pkg.main === 'string' ? resolve(root, pkg.main) : resolve(root, 'sherpa-onnx.js');
        return { modulePath: main, packageVersion: typeof pkg.version === 'string' ? pkg.version : null };
      }
    }
    const resolver = createRequire(join(root, '__dsh_media_diarization_resolver.cjs'));
    const modulePath = resolver.resolve('sherpa-onnx-node');
    let packageVersion: string | null = null;
    try {
      const pkg = resolver('sherpa-onnx-node/package.json') as { version?: unknown };
      if (typeof pkg?.version === 'string') packageVersion = pkg.version;
    } catch { /* package version is diagnostic only */ }
    return { modulePath, packageVersion };
  } catch { return undefined; }
}

/** ffmpeg extraction args: only the requested canonical range is decoded as 16 kHz mono float32 raw audio. */
export function buildDiarizationFfmpegArgs(input: { readonly inputPath: string; readonly streamIndex: number; readonly range: { readonly startMs: number; readonly endMs: number }; readonly audioPath: string }): string[] {
  const durationMs = input.range.endMs - input.range.startMs;
  return [
    '-hide_banner', '-nostats', '-nostdin', '-v', 'error', '-y',
    '-ss', (input.range.startMs / 1000).toFixed(3),
    '-t', (durationMs / 1000).toFixed(3),
    '-i', input.inputPath,
    '-map', '0:' + String(input.streamIndex),
    '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', '-c:a', 'pcm_f32le',
    input.audioPath,
  ];
}

/** Pure parser for the worker stdout contract (one JSON object). */
export function parseDiarizationWorkerOutput(raw: string): readonly MediaDiarizationSegment[] {
  let parsed: unknown;
  try { parsed = JSON.parse(raw.trim()); } catch { throw new MediaError('MEDIA_ANALYSIS_FAILED', 'local diarization worker returned malformed output'); }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new MediaError('MEDIA_ANALYSIS_FAILED', 'local diarization worker returned an unexpected result');
  const segments = (parsed as { segments?: unknown }).segments;
  if (!Array.isArray(segments)) throw new MediaError('MEDIA_ANALYSIS_FAILED', 'local diarization worker returned no segments array');
  const output: MediaDiarizationSegment[] = [];
  for (const entry of segments) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new MediaError('MEDIA_ANALYSIS_FAILED', 'local diarization worker returned a malformed segment');
    const item = entry as Record<string, unknown>;
    if (typeof item.startMs !== 'number' || typeof item.endMs !== 'number' || !Number.isInteger(item.startMs) || !Number.isInteger(item.endMs) || item.endMs <= item.startMs) continue;
    if (typeof item.speakerId !== 'string' || item.speakerId.length === 0 || item.speakerId.length > 128) continue;
    output.push({ startMs: item.startMs, endMs: item.endMs, speakerId: item.speakerId, confidence: 0, basis: 'observed' });
  }
  return output;
}

export function createSherpaOnnxDiarizationAnalyzer(options: SherpaOnnxDiarizationAnalyzerOptions): MediaDiarizationAnalyzer {
  if (!isAbsolute(options.libRoot)) throw new MediaError('MEDIA_UNAVAILABLE', 'diarization runtime root must be absolute');
  if (!isAbsolute(options.segmentationModelPath) || !isAbsolute(options.embeddingModelPath)) throw new MediaError('MEDIA_UNAVAILABLE', 'diarization model paths must be absolute');
  if (!isAbsolute(options.workDir)) throw new MediaError('MEDIA_UNAVAILABLE', 'diarization work directory must be absolute');
  try { if (!statSync(options.segmentationModelPath).isFile() || !statSync(options.embeddingModelPath).isFile()) throw new Error('missing'); } catch { throw new MediaError('MEDIA_UNAVAILABLE', 'selected diarization models are not installed'); }
  const resolved = resolveSherpaModule(options.libRoot);
  if (resolved === undefined) throw new MediaError('MEDIA_UNAVAILABLE', 'sherpa-onnx-node is not resolvable from the configured runtime root');
  const threads = intOption(options.threads, 4, 1, 32);
  const threshold = numberOption(options.threshold, 0.5, 0, 1);
  const numClusters = intOption(options.numClusters, -1, -1, 256);
  const minDurationOn = numberOption(options.minDurationOn, 0.3, 0, 60);
  const minDurationOff = numberOption(options.minDurationOff, 0.5, 0, 60);
  const runtimeVersion = resolved.packageVersion ?? '2.0.4';
  const params = Object.freeze({
    backend: 'cpu', runtime: 'sherpa-onnx-node', runtimeVersion, sampleRate: 16000,
    segmentationModel: 'pyannote-segmentation-3.0-onnx', embeddingModel: '3dspeaker-eres2net-base-zh-cn-onnx',
    threads, clusteringThreshold: threshold, numClusters, minDurationOn, minDurationOff, provider: 'cpu',
  });
  const workerPath = fileURLToPath(new URL('./diarization-worker.js', import.meta.url));
  return {
    id: options.id ?? MEDIA_DIARIZATION_ANALYZER_ID,
    version: options.version ?? '1',
    model: 'sherpa-onnx-node@' + runtimeVersion + ':pyannote-segmentation-3.0+3dspeaker-eres2net-base-zh-cn',
    resource: 'cpu',
    params,
    async analyze(input: MediaDiarizationAnalyzerInput): Promise<MediaDiarizationAnalyzerResult> {
      if (input.signal?.aborted === true) throw new MediaError('MEDIA_CANCELLED', 'operation was cancelled');
      const startedAt = Date.now();
      const remaining = (): number => Math.max(1, input.timeoutMs - (Date.now() - startedAt));
      const ffmpegPath = options.ffmpegPath ?? findExecutable('ffmpeg');
      if (ffmpegPath === undefined || !isAbsolute(ffmpegPath)) throw new MediaError('MEDIA_UNAVAILABLE', 'ffmpeg is not available for local diarization window extraction');
      try { mkdirSync(options.workDir, { recursive: true }); } catch { throw new MediaError('MEDIA_UNAVAILABLE', 'diarization work directory is unavailable'); }
      let tmpDir: string | undefined;
      try {
        try { tmpDir = mkdtempSync(join(options.workDir, 'diarize-')); } catch { throw new MediaError('MEDIA_UNAVAILABLE', 'diarization temporary directory is unavailable'); }
        const audioPath = join(tmpDir, 'window.f32le');
        const jobPath = join(tmpDir, 'job.json');
        const outPath = join(tmpDir, 'out.json');
        await runToolProcess(ffmpegPath, buildDiarizationFfmpegArgs({ inputPath: input.path, streamIndex: input.streamIndex, range: input.range, audioPath }), { timeoutMs: remaining(), ...(input.signal === undefined ? {} : { signal: input.signal }), maxOutputBytes: 64 * 1024 });
        if ((input.signal as AbortSignal | undefined)?.aborted === true) throw new MediaError('MEDIA_CANCELLED', 'operation was cancelled');
        const job: DiarizationWorkerJob = {
          modulePath: resolved.modulePath, audioPath, segmentationModelPath: options.segmentationModelPath, embeddingModelPath: options.embeddingModelPath,
          sampleRate: 16000, threads, threshold, numClusters, minDurationOn, minDurationOff,
        };
        writeFileSync(jobPath, JSON.stringify(job), 'utf8');
        await runToolProcess(process.execPath, [workerPath, '--job', jobPath, '--out', outPath], {
          timeoutMs: remaining(), ...(input.signal === undefined ? {} : { signal: input.signal }), maxOutputBytes: 64 * 1024, env: { ELECTRON_RUN_AS_NODE: '1' },
        });
        let raw: string;
        try { raw = readFileSync(outPath, 'utf8'); } catch { throw new MediaError('MEDIA_ANALYSIS_FAILED', 'local diarization worker produced no result file'); }
        if (raw.length === 0 || raw.length > 8 * 1024 * 1024) throw new MediaError('MEDIA_ANALYSIS_FAILED', 'local diarization worker result is missing or too large');
        const segments = parseDiarizationWorkerOutput(raw);
        return { segments, analyzed: input.range, costUsd: 0 };
      } finally {
        if (tmpDir !== undefined) { try { rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 }); } catch { /* best effort */ } }
      }
    },
  };
}

/** Resolve the optional managed diarization route. Runtime package provisioning is external (no silent download). */
export function createManagedDiarizationAnalyzer(dataDir: string, env: NodeJS.ProcessEnv = process.env): MediaDiarizationAnalyzer | undefined {
  const resolveMaybe = (value: string | undefined, fallback: string): string => resolve(value !== undefined && value.trim().length > 0 ? value.trim() : fallback);
  const segmentationModelPath = resolveMaybe(env.DSH_MEDIA_DIARIZATION_SEGMENTATION_MODEL, join(dataDir, 'artifacts', 'component', 'diarization-segmentation-3.0', 'segmentation-3.0.onnx'));
  const embeddingModelPath = resolveMaybe(env.DSH_MEDIA_DIARIZATION_EMBEDDING_MODEL, join(dataDir, 'artifacts', 'component', 'diarization-embedding-3dspeaker', '3dspeaker_eres2net_base_zh-cn.onnx'));
  let libRoot = env.DSH_MEDIA_DIARIZATION_LIB_ROOT !== undefined && env.DSH_MEDIA_DIARIZATION_LIB_ROOT.trim().length > 0 ? resolve(env.DSH_MEDIA_DIARIZATION_LIB_ROOT.trim()) : undefined;
  if (libRoot === undefined) {
    try {
      const req = createRequire(import.meta.url);
      const modulePath = req.resolve('sherpa-onnx-node');
      libRoot = resolve(dirname(modulePath), '..');
    } catch { return undefined; }
  }
  const parseNumber = (raw: string | undefined): number | undefined => raw !== undefined && raw.trim().length > 0 && Number.isFinite(Number(raw)) ? Number(raw) : undefined;
  try {
    return createSherpaOnnxDiarizationAnalyzer({
      libRoot, segmentationModelPath, embeddingModelPath,
      workDir: join(dataDir, 'cache', 'diarization'),
      ffmpegPath: findExecutable('ffmpeg') ?? undefined,
      threads: parseNumber(env.DSH_MEDIA_DIARIZATION_THREADS),
      threshold: parseNumber(env.DSH_MEDIA_DIARIZATION_THRESHOLD),
      numClusters: parseNumber(env.DSH_MEDIA_DIARIZATION_NUM_CLUSTERS),
      minDurationOn: parseNumber(env.DSH_MEDIA_DIARIZATION_MIN_DURATION_ON),
      minDurationOff: parseNumber(env.DSH_MEDIA_DIARIZATION_MIN_DURATION_OFF),
    });
  } catch { return undefined; }
}
