/** Production probe adapter: ffprobe (absolute path, argv array, no shell) and normalized media facts. */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import {
  MediaError,
  type MediaProbe,
  type MediaProbeRequest,
  type MediaProbeResult,
  type MediaProbeStream,
  type MediaStreamKind,
} from './contracts.ts';

export interface CommandResult {
  readonly stdout: string;
  readonly stderr: string;
}

export interface CommandOptions {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
  readonly maxBuffer?: number;
}

/** Run an executable directly with an argv array (never a shell). Cooperative cancel + timeout kill. */
export function runCommand(file: string, args: readonly string[], options: CommandOptions): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted === true) {
      reject(new MediaError('MEDIA_CANCELLED', 'operation was cancelled'));
      return;
    }
    const child = execFile(file, [...args], {
      windowsHide: true,
      timeout: Math.max(1, Math.trunc(options.timeoutMs)),
      maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
      encoding: 'utf8',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    }, (error, stdout, stderr) => {
      if (error !== null && error !== undefined) {
        if (options.signal?.aborted === true) {
          reject(new MediaError('MEDIA_CANCELLED', 'operation was cancelled'));
          return;
        }
        const code = (error as { code?: unknown }).code;
        const killed = (error as { killed?: unknown }).killed === true;
        if (killed || code === 'ETIMEDOUT' || code === 'ABORT_ERR') {
          reject(new MediaError('MEDIA_TIMEOUT', 'external media tool timed out'));
          return;
        }
        reject(new MediaError('MEDIA_PROBE_FAILED', 'external media tool failed'));
        return;
      }
      resolve({ stdout: typeof stdout === 'string' ? stdout : '', stderr: typeof stderr === 'string' ? stderr : '' });
    });
    void child;
  });
}

/** Resolve an executable on PATH to an absolute file path. Handles Windows PATH inherited from POSIX-style shells too. */
export function findExecutable(name: string, envPath: string | undefined = process.env.PATH, platform: NodeJS.Platform = process.platform): string | undefined {
  const raw = envPath ?? '';
  let rawDirs: string[];
  if (platform !== 'win32') {
    rawDirs = raw.split(delimiter);
  } else {
    const hasSemicolon = raw.includes(';');
    const posixStyle = !hasSemicolon && (raw.startsWith('/') || /(^|:)\/[A-Za-z]\//u.test(raw));
    rawDirs = posixStyle ? raw.split(':') : raw.split(';');
  }
  const dirs: string[] = [];
  for (const rawDir of rawDirs) {
    const entry = rawDir.trim().replace(/^["'"]+|["'"]+$/gu, '');
    if (entry.length === 0) continue;
    const drive = /^\/([A-Za-z])\/(.*)$/u.exec(entry);
    const letter = drive?.[1];
    if (platform === 'win32' && letter !== undefined) dirs.push(letter.toUpperCase() + ':' + String.fromCharCode(92) + (drive?.[2] ?? '').split('/').join(String.fromCharCode(92)));
    else dirs.push(entry);
  }
  const names = platform === 'win32' && !name.toLowerCase().endsWith('.exe') ? [`${name}.exe`, name] : [name];
  for (const dir of dirs) {
    for (const candidate of names) {
      const full = join(dir, candidate);
      if (isAbsolute(full) && existsSync(full)) return full;
    }
  }
  return undefined;
}

export function parseRatio(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const match = /^(-?\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/u.exec(raw.trim());
  if (match === null) return null;
  const numerator = Number(match[1]);
  const denominator = Number(match[2]);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return null;
  return numerator / denominator;
}

const RATIO_RE = /^(\d+)\/(\d+)$/u;

function frameRateFacts(avgFrameRate: string | null, rFrameRate: string | null): { vfr: boolean | null; reason: string | null } {
  const avg = parseRatio(avgFrameRate);
  const r = parseRatio(rFrameRate);
  if (avg === null || r === null || avg <= 0 || r <= 0) return { vfr: null, reason: null };
  if (Math.abs(avg - r) > Math.max(avg, r) * 0.001) {
    return { vfr: true, reason: 'avg_frame_rate differs from r_frame_rate' };
  }
  return { vfr: false, reason: 'avg_frame_rate equals r_frame_rate' };
}

function num(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function int(value: unknown): number | null {
  const parsed = num(value);
  return parsed === null ? null : Math.round(parsed);
}

function secondsToMs(value: unknown): number | null {
  const parsed = num(value);
  if (parsed === null) return null;
  return Math.round(parsed * 1000);
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function streamKind(value: unknown): MediaStreamKind {
  switch (value) {
    case 'audio': return 'audio';
    case 'video': return 'video';
    case 'subtitle': return 'subtitle';
    case 'data': return 'data';
    case 'attachment': return 'attachment';
    default: return 'unknown';
  }
}

/** Normalize one ffprobe JSON document into the public probe result. Preserves timebase/PTS/frame-rate facts. */
export function normalizeFfprobeJson(raw: unknown): MediaProbeResult {
  if (raw === null || typeof raw !== 'object') throw new MediaError('MEDIA_UNSUPPORTED_FORMAT', 'probe returned no media metadata');
  const root = raw as Record<string, unknown>;
  const format = (root.format !== null && typeof root.format === 'object' ? root.format : undefined) as Record<string, unknown> | undefined;
  const rawStreams = Array.isArray(root.streams) ? root.streams : [];
  if (format === undefined || rawStreams.length === 0) throw new MediaError('MEDIA_UNSUPPORTED_FORMAT', 'file does not contain a recognizable media container');
  const durationMs = secondsToMs(format.duration);
  if (durationMs === null || durationMs <= 0) throw new MediaError('MEDIA_UNSUPPORTED_FORMAT', 'media has no usable duration');
  const containerStartMs = secondsToMs(format.start_time) ?? 0;
  const streams: MediaProbeStream[] = [];
  for (const entry of rawStreams) {
    if (entry === null || typeof entry !== 'object') continue;
    const s = entry as Record<string, unknown>;
    const streamIndex = int(s.index);
    if (streamIndex === null || streamIndex < 0) continue;
    const timeBaseRaw = text(s.time_base) ?? '1/1000';
    const ratio = RATIO_RE.exec(timeBaseRaw);
    if (ratio === null || Number(ratio[2]) === 0) throw new MediaError('MEDIA_UNSUPPORTED_FORMAT', 'media stream has an invalid timebase');
    const avgFrameRate = text(s.avg_frame_rate);
    const rFrameRate = text(s.r_frame_rate);
    const facts = frameRateFacts(avgFrameRate, rFrameRate);
    const tags = (s.tags !== null && typeof s.tags === 'object' ? s.tags : {}) as Record<string, unknown>;
    const disposition = (s.disposition !== null && typeof s.disposition === 'object' ? s.disposition : {}) as Record<string, unknown>;
    streams.push({
      streamIndex,
      kind: streamKind(s.codec_type),
      codec: text(s.codec_name) ?? 'unknown',
      codecLongName: text(s.codec_long_name),
      language: text(tags.language),
      title: text(tags.title),
      timeBaseRaw,
      startPts: int(s.start_pts),
      startTimeMs: secondsToMs(s.start_time),
      durationMs: secondsToMs(s.duration),
      durationTicks: int(s.duration_ts),
      nbFrames: int(s.nb_frames),
      avgFrameRate: avgFrameRate !== null && RATIO_RE.test(avgFrameRate) ? avgFrameRate : null,
      rFrameRate: rFrameRate !== null && RATIO_RE.test(rFrameRate) ? rFrameRate : null,
      nominalFrameRate: null,
      vfr: facts.vfr,
      vfrReason: facts.reason,
      width: int(s.width),
      height: int(s.height),
      sampleRate: int(s.sample_rate),
      channels: int(s.channels),
      channelLayout: text(s.channel_layout),
      isDefault: Number(disposition.default ?? 0) === 1,
    });
  }
  if (streams.length === 0) throw new MediaError('MEDIA_UNSUPPORTED_FORMAT', 'file contains no usable media streams');
  return {
    containerFormat: text(format.format_name) ?? 'unknown',
    containerFormatLongName: text(format.format_long_name),
    containerStartMs,
    containerBitRate: int(format.bit_rate),
    durationMs,
    streams,
    backend: 'ffprobe',
  };
}

/** Production ffprobe adapter. */
export function createFfprobeProbe(options: { readonly ffprobePath?: string } = {}): MediaProbe {
  return {
    async probe(request: MediaProbeRequest): Promise<MediaProbeResult> {
      const executable = options.ffprobePath ?? findExecutable('ffprobe');
      if (executable === undefined) throw new MediaError('MEDIA_UNAVAILABLE', 'ffprobe is not available');
      let result: CommandResult;
      try {
        result = await runCommand(executable, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', request.path], {
          timeoutMs: request.timeoutMs,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
      } catch (error) {
        if (error instanceof MediaError) {
          if (error.code === 'MEDIA_PROBE_FAILED') throw new MediaError('MEDIA_UNSUPPORTED_FORMAT', 'ffprobe could not parse this file as media');
          throw error;
        }
        throw new MediaError('MEDIA_PROBE_FAILED', 'media probe failed');
      }
      let parsed: unknown;
      try { parsed = JSON.parse(result.stdout); } catch { throw new MediaError('MEDIA_PROBE_FAILED', 'ffprobe returned malformed metadata'); }
      return normalizeFfprobeJson(parsed);
    },
  };
}
