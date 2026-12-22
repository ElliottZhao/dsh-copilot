/** Production frame extractor: ffprobe lists real frame PTS, ffmpeg selects/scales frames by exact PTS (no average-FPS arithmetic). */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import {
  MediaError,
  mapStreamPtsToCanonicalMs,
  type MediaExtractedFrame,
  type MediaExtractedFrameMissing,
  type MediaFrameExtractionResult,
  type MediaFrameExtractor,
  type MediaFrameExtractorInput,
  type MediaInterval,
} from './contracts.ts';
import { findExecutable } from './probe.ts';
import { runToolProcess } from './speech.ts';

export const FRAME_EXTRACTOR_ID = 'ffmpeg-frame-extractor';
export const FRAME_EXTRACTOR_VERSION = '1';

/** Planned canonical target timestamps for a half-open range and sampling rate (bounded by maxFrames). */
export function planFrameTargets(range: MediaInterval, fps: number, maxFrames: number): number[] {
  const targets: number[] = [];
  const bounded = Math.max(1, Math.min(24, Math.trunc(maxFrames)));
  for (let index = 0; index < bounded; index += 1) {
    const target = range.startMs + Math.round((index * 1000) / fps);
    if (target >= range.endMs) break;
    targets.push(target);
  }
  return targets;
}

export interface FfprobeFrameFact {
  readonly pts: number;
  readonly atMs: number;
}

/** Parse `ffprobe -show_frames -of json`, keeping real stream PTS mapped through timebase/startPts. */
export function parseFfprobeFrameFacts(raw: string, stream: MediaFrameExtractorInput['stream'], range: MediaInterval): FfprobeFrameFact[] {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new MediaError('MEDIA_EXTRACT_FAILED', 'ffprobe returned malformed frame metadata'); }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new MediaError('MEDIA_EXTRACT_FAILED', 'ffprobe returned unexpected frame metadata');
  const frames = (parsed as { frames?: unknown }).frames;
  if (!Array.isArray(frames)) return [];
  const facts: FfprobeFrameFact[] = [];
  const seen = new Set<number>();
  for (const entry of frames) {
    if (entry === null || typeof entry !== 'object') continue;
    const record = entry as { pts?: unknown; best_effort_timestamp?: unknown };
    const pts = typeof record.pts === 'number' && Number.isSafeInteger(record.pts) ? record.pts
      : (typeof record.best_effort_timestamp === 'number' && Number.isSafeInteger(record.best_effort_timestamp) ? record.best_effort_timestamp : null);
    if (pts === null || seen.has(pts)) continue;
    const atMs = mapStreamPtsToCanonicalMs(stream, pts);
    if (!Number.isSafeInteger(atMs) || atMs < range.startMs || atMs >= range.endMs) continue;
    seen.add(pts);
    facts.push({ pts, atMs });
  }
  return facts.sort((a, b) => a.atMs - b.atMs || a.pts - b.pts);
}

export interface SelectedInspectFrame { readonly pts: number; readonly atMs: number; readonly targetMs: number; }

/** Pick the first real frame at/after each planned target, never synthesizing timestamps or reusing a frame twice. */
export function selectInspectFrames(facts: readonly FfprobeFrameFact[], targets: readonly number[]): { selected: SelectedInspectFrame[]; missing: MediaExtractedFrameMissing[] } {
  const selected: SelectedInspectFrame[] = [];
  const missing: MediaExtractedFrameMissing[] = [];
  const used = new Set<number>();
  for (const targetMs of targets) {
    const found = facts.find((fact) => fact.atMs >= targetMs && !used.has(fact.pts));
    if (found === undefined) {
      missing.push({ targetMs, code: 'no_frame', reason: 'no decoded video frame at or after this sample target inside the requested range' });
      continue;
    }
    used.add(found.pts);
    selected.push({ pts: found.pts, atMs: found.atMs, targetMs });
  }
  return { selected, missing };
}

/** Build the ffmpeg argv (never shell) that selects the exact chosen PTS and applies crop then scale. */
export function buildInspectFfmpegArgs(input: {
  readonly inputPath: string; readonly streamIndex: number; readonly selectedPts: readonly number[]; readonly range: MediaInterval;
  readonly seekSeconds: number; readonly crop: MediaFrameExtractorInput['crop']; readonly targetWidth: number; readonly targetHeight: number; readonly outputPattern: string;
}): string[] {
  const selectTerms = input.selectedPts.map((pts) => `eq(pts\\,${pts})`).join('+');
  const filters = [`select=${selectTerms}`, 'showinfo'];
  if (input.crop !== null) filters.push(`crop=${input.crop.width}:${input.crop.height}:${input.crop.x}:${input.crop.y}`);
  filters.push(`scale=${input.targetWidth}:${input.targetHeight}:flags=bicubic`);
  return [
    '-hide_banner', '-nostats', '-nostdin', '-v', 'info', '-copyts', '-y',
    '-ss', Math.max(0, input.seekSeconds).toFixed(3),
    '-i', input.inputPath,
    '-map', `0:${input.streamIndex}`,
    '-vf', filters.join(','),
    '-fps_mode', 'passthrough', '-an', '-frames:v', String(input.selectedPts.length),
    '-q:v', '2', '-f', 'image2', input.outputPattern,
  ];
}

export function parseShowinfoPts(stderr: string): number[] {
  const result: number[] = [];
  const lines = stderr.split(/\r?\n/u);
  for (const line of lines) {
    if (!line.includes('Parsed_showinfo') || !line.includes(' n:')) continue;
    const match = /\bn:\s*\d+\s+pts:\s*(-?\d+)\s+pts_time:/u.exec(line);
    if (match !== null && match[1] !== undefined) {
      const pts = Number(match[1]);
      if (Number.isSafeInteger(pts)) result.push(pts);
    }
  }
  return result;
}

/** Read actual encoded dimensions from PNG/JPEG bytes (validates ffmpeg's delivered output). */
export function readImageDimensions(data: Uint8Array, mediaType: 'image/jpeg' | 'image/png'): { width: number; height: number } | null {
  if (mediaType === 'image/png') {
    if (data.length < 24 || data[0] !== 0x89 || data[1] !== 0x50 || data[2] !== 0x4e || data[3] !== 0x47) return null;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
  }
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < data.length) {
    if (data[offset] !== 0xff) { offset += 1; continue; }
    while (offset < data.length && data[offset] === 0xff) offset += 1;
    if (offset >= data.length) break;
    const marker = data[offset]; offset += 1;
    if (marker === undefined || marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 1 >= data.length) break;
    const length = (data[offset]! << 8) | data[offset + 1]!;
    if (length < 2) break;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (offset + 6 >= data.length) return null;
      const height = (data[offset + 3]! << 8) | data[offset + 4]!;
      const width = (data[offset + 5]! << 8) | data[offset + 6]!;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += length;
  }
  return null;
}

function wrapExtractionError(error: unknown): MediaError {
  if (error instanceof MediaError) {
    if (error.code === 'MEDIA_CANCELLED' || error.code === 'MEDIA_TIMEOUT' || error.code === 'MEDIA_UNAVAILABLE' || error.code === 'MEDIA_EXTRACT_FAILED') return error;
    return new MediaError('MEDIA_EXTRACT_FAILED', error.code === 'MEDIA_ANALYSIS_FAILED' ? 'local frame extraction failed' : error.message);
  }
  return new MediaError('MEDIA_EXTRACT_FAILED', 'local frame extraction failed');
}

export interface FfmpegFrameExtractorOptions {
  readonly ffmpegPath?: string | undefined;
  readonly ffprobePath?: string | undefined;
  readonly id?: string | undefined;
  readonly version?: string | undefined;
}

/** Production ffmpeg/ffprobe frame extractor. Absolute executables, argv arrays, windowsHide, no shell, timeout/abort tree cleanup and temp cleanup. */
export function createFfmpegFrameExtractor(options: FfmpegFrameExtractorOptions = {}): MediaFrameExtractor {
  const id = options.id ?? FRAME_EXTRACTOR_ID;
  const version = options.version ?? FRAME_EXTRACTOR_VERSION;
  return {
    id, version,
    async extract(input: MediaFrameExtractorInput): Promise<MediaFrameExtractionResult> {
      if (input.signal?.aborted === true) throw new MediaError('MEDIA_CANCELLED', 'operation was cancelled');
      const ffmpeg = options.ffmpegPath ?? findExecutable('ffmpeg');
      const ffprobe = options.ffprobePath ?? findExecutable('ffprobe');
      if (ffmpeg === undefined || ffprobe === undefined) throw new MediaError('MEDIA_UNAVAILABLE', 'ffmpeg and ffprobe are required for frame inspection');
      if (!isAbsolute(ffmpeg) || !isAbsolute(ffprobe)) throw new MediaError('MEDIA_UNAVAILABLE', 'frame extractor executable paths must be absolute');
      const started = Date.now();
      const remaining = (): number => Math.max(1, input.timeoutMs - (Date.now() - started));
      const targets = planFrameTargets(input.range, input.fps, input.maxFrames);
      if (targets.length === 0) return { frames: [], missing: [] };
      try { mkdirSync(input.workDir, { recursive: true }); } catch { throw new MediaError('MEDIA_UNAVAILABLE', 'frame extractor work directory is unavailable'); }
      let tmpDir: string | undefined;
      try {
        tmpDir = mkdtempSync(join(input.workDir, 'run-'));
        const timebase = input.stream.timeBase;
        const startSeconds = (input.stream.startPts ?? 0) * (timebase.numerator / timebase.denominator);
        const baseSeconds = startSeconds - input.stream.originMs / 1000;
        const readStart = Math.max(0, input.range.startMs / 1000 + baseSeconds);
        const readEnd = Math.max(readStart + 0.001, input.range.endMs / 1000 + baseSeconds);
        const probeArgs = ['-v', 'error', '-select_streams', String(input.stream.streamIndex), '-show_frames', '-show_entries', 'frame=pts,best_effort_timestamp', '-read_intervals', `${readStart.toFixed(3)}%${readEnd.toFixed(3)}`, '-of', 'json', input.path];
        const probeResult = await runToolProcess(ffprobe, probeArgs, { timeoutMs: remaining(), ...(input.signal === undefined ? {} : { signal: input.signal }), maxOutputBytes: 16 * 1024 * 1024 });
        const facts = parseFfprobeFrameFacts(probeResult.stdout, input.stream, input.range);
        const picked = selectInspectFrames(facts, targets);
        const missing: MediaExtractedFrameMissing[] = [...picked.missing];
        if (picked.selected.length === 0) return { frames: [], missing, truncated: missing.length > 0 };
        const selected = picked.selected.slice(0, input.maxFrames);
        const seekPoint = Math.min(...selected.map((frame) => frame.pts * (timebase.numerator / timebase.denominator)));
        const outputPattern = join(tmpDir, 'frame_%05d.jpg');
        const args = buildInspectFfmpegArgs({
          inputPath: input.path, streamIndex: input.stream.streamIndex, selectedPts: selected.map((frame) => frame.pts), range: input.range,
          seekSeconds: Math.max(0, seekPoint - 0.05), crop: input.crop, targetWidth: input.targetWidth, targetHeight: input.targetHeight, outputPattern,
        });
        const result = await runToolProcess(ffmpeg, args, { timeoutMs: remaining(), ...(input.signal === undefined ? {} : { signal: input.signal }), maxOutputBytes: 2 * 1024 * 1024 });
        if ((input.signal as AbortSignal | undefined)?.aborted === true) throw new MediaError('MEDIA_CANCELLED', 'operation was cancelled');
        const actualPts = parseShowinfoPts(result.stderr);
        const byPts = new Map<number, SelectedInspectFrame>();
        for (const frame of selected) byPts.set(frame.pts, frame);
        const delivered = new Set<number>();
        const frames: MediaExtractedFrame[] = [];
        for (let index = 0; index < actualPts.length; index += 1) {
          const pts = actualPts[index];
          if (pts === undefined) continue;
          const chosen = byPts.get(pts);
          if (chosen === undefined || delivered.has(pts)) continue;
          const file = join(tmpDir, `frame_${String(index + 1).padStart(5, '0')}.jpg`);
          if (!existsSync(file)) continue;
          let data: Buffer;
          try {
            const info = statSync(file);
            if (info.size <= 0 || info.size > 64 * 1024 * 1024) continue;
            data = readFileSync(file);
          } catch { continue; }
          const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          const dims = readImageDimensions(bytes, 'image/jpeg');
          if (dims === null) continue;
          delivered.add(pts);
          frames.push({ pts, frameIndex: null, targetMs: chosen.targetMs, width: dims.width, height: dims.height, mediaType: 'image/jpeg', data: bytes });
        }
        for (const frame of selected) {
          if (!delivered.has(frame.pts)) missing.push({ targetMs: frame.targetMs, code: 'decode_failed', reason: 'the selected frame was not present in ffmpeg output' });
        }
        missing.sort((a, b) => a.targetMs - b.targetMs);
        return { frames, missing, truncated: missing.length > 0 };
      } catch (error) {
        throw wrapExtractionError(error);
      } finally {
        if (tmpDir !== undefined) { try { rmSync(tmpDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 40 }); } catch { /* best effort temp cleanup */ } }
      }
    },
  };
}
