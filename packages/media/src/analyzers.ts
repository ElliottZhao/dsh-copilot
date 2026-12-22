/** Light structural analyzers (ffmpeg filters, no models, no ASR): audio activity and shot cuts. */
import {
  MediaError,
  type MediaAnalyzer,
  type MediaAnalyzerCoverage,
  type MediaAnalyzerFinding,
  type MediaAnalyzerInput,
  type MediaAnalyzerResult,
  type MediaJsonValue,
  type MediaStreamInfo,
} from './contracts.ts';
import { findExecutable, runCommand } from './probe.ts';

export interface FfmpegStructuralAnalyzerOptions {
  readonly ffmpegPath?: string;
  readonly noiseThresholdDb?: number;
  readonly minSilenceMs?: number;
  readonly sceneThreshold?: number;
}

function clampMs(valueSeconds: number, durationMs: number): number {
  const raw = Math.round(valueSeconds * 1000);
  return Math.max(0, Math.min(durationMs, raw));
}

interface SilenceInterval { readonly startMs: number; readonly endMs: number }

function parseSilence(stderr: string, durationMs: number): SilenceInterval[] {
  const result: SilenceInterval[] = [];
  let pendingStartSec: number | null = null;
  for (const line of stderr.split(/\r?\n/u)) {
    const startMatch = /silence_start:\s*(-?[0-9]+(?:\.[0-9]+)?)/u.exec(line);
    if (startMatch !== null) {
      const value = Number(startMatch[1]);
      if (Number.isFinite(value)) pendingStartSec = value;
    }
    const endMatch = /silence_end:\s*(-?[0-9]+(?:\.[0-9]+)?)/u.exec(line);
    if (endMatch !== null && pendingStartSec !== null) {
      const value = Number(endMatch[1]);
      if (Number.isFinite(value)) {
        const startMs = clampMs(pendingStartSec, durationMs);
        const endMs = clampMs(value, durationMs);
        if (endMs > startMs) result.push({ startMs, endMs });
      }
      pendingStartSec = null;
    }
  }
  if (pendingStartSec !== null) {
    const startMs = clampMs(pendingStartSec, durationMs);
    if (durationMs > startMs) result.push({ startMs, endMs: durationMs });
  }
  result.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged: SilenceInterval[] = [];
  for (const interval of result) {
    const previous = merged[merged.length - 1];
    if (previous !== undefined && interval.startMs <= previous.endMs) {
      merged[merged.length - 1] = { startMs: previous.startMs, endMs: Math.max(previous.endMs, interval.endMs) };
    } else merged.push(interval);
  }
  return merged;
}

function complement(intervals: readonly SilenceInterval[], durationMs: number): SilenceInterval[] {
  const out: SilenceInterval[] = [];
  let cursor = 0;
  for (const interval of intervals) {
    if (interval.startMs > cursor) out.push({ startMs: cursor, endMs: interval.startMs });
    cursor = Math.max(cursor, interval.endMs);
  }
  if (cursor < durationMs) out.push({ startMs: cursor, endMs: durationMs });
  return out;
}

function audioStreams(input: MediaAnalyzerInput): MediaStreamInfo[] {
  return input.streams.filter((stream) => stream.kind === 'audio');
}

function videoStreams(input: MediaAnalyzerInput): MediaStreamInfo[] {
  return input.streams.filter((stream) => stream.kind === 'video');
}

async function ffmpegExecutable(options: FfmpegStructuralAnalyzerOptions): Promise<string> {
  const executable = options.ffmpegPath ?? findExecutable('ffmpeg');
  if (executable === undefined) throw new MediaError('MEDIA_UNAVAILABLE', 'ffmpeg is not available');
  return executable;
}

function analyzerInputSignal(input: MediaAnalyzerInput): { signal?: AbortSignal } {
  return input.signal === undefined ? {} : { signal: input.signal };
}

/** Energy-threshold audio activity: emits silence and complement "sound" intervals for each audio stream. */
function createAudioActivityAnalyzer(options: FfmpegStructuralAnalyzerOptions): MediaAnalyzer {
  const noiseThresholdDb = options.noiseThresholdDb ?? -35;
  const minSilenceMs = Math.max(10, Math.round(options.minSilenceMs ?? 350));
  const params: Record<string, MediaJsonValue> = { noiseThresholdDb, minSilenceMs };
  return {
    id: 'ffmpeg-silencedetect',
    version: '1',
    tier: 'light',
    modality: 'audio_event',
    params,
    async analyze(input: MediaAnalyzerInput): Promise<MediaAnalyzerResult> {
      const executable = await ffmpegExecutable(options);
      const findings: MediaAnalyzerFinding[] = [];
      const coverage: MediaAnalyzerCoverage[] = [];
      for (const stream of audioStreams(input)) {
        const args = [
          '-hide_banner', '-nostats', '-nostdin', '-v', 'info', '-i', input.path,
          '-map', `0:${stream.streamIndex}`, '-vn',
          '-af', `silencedetect=noise=${noiseThresholdDb}dB:d=${(minSilenceMs / 1000).toFixed(3)}`,
          '-f', 'null', '-',
        ];
        const result = await runCommand(executable, args, { timeoutMs: input.timeoutMs, ...analyzerInputSignal(input) });
        const silence = parseSilence(result.stderr, input.durationMs);
        const sound = complement(silence, input.durationMs);
        const toFinding = (interval: SilenceInterval, state: 'silence' | 'sound'): MediaAnalyzerFinding => ({
          streamIndex: stream.streamIndex,
          modality: 'audio_event',
          kind: 'audio_activity',
          interval: interval,
          payload: { state, detector: 'energy_threshold', noiseThresholdDb, minSilenceMs },
          confidence: 1,
          basis: 'observed',
        });
        const ordered = [
          ...silence.map((interval) => ({ interval, state: 'silence' as const })),
          ...sound.map((interval) => ({ interval, state: 'sound' as const })),
        ].sort((a, b) => a.interval.startMs - b.interval.startMs || a.interval.endMs - b.interval.endMs);
        for (const item of ordered) findings.push(toFinding(item.interval, item.state));
        coverage.push({
          streamIndex: stream.streamIndex,
          coverageKind: 'analyzed',
          modality: 'audio_event',
          startMs: 0,
          endMs: input.durationMs,
          strategy: `energy_threshold:silencedetect:noise=${noiseThresholdDb}dB:minSilenceMs=${minSilenceMs}`,
        });
      }
      return { findings, coverage };
    },
  };
}

/** Scene-change scan: point observations at cut timestamps for each video stream. */
function createShotCutAnalyzer(options: FfmpegStructuralAnalyzerOptions): MediaAnalyzer {
  const sceneThreshold = options.sceneThreshold ?? 0.3;
  const params: Record<string, MediaJsonValue> = { sceneThreshold };
  return {
    id: 'ffmpeg-scene-detect',
    version: '1',
    tier: 'light',
    modality: 'visual',
    params,
    async analyze(input: MediaAnalyzerInput): Promise<MediaAnalyzerResult> {
      const executable = await ffmpegExecutable(options);
      const findings: MediaAnalyzerFinding[] = [];
      const coverage: MediaAnalyzerCoverage[] = [];
      for (const stream of videoStreams(input)) {
        const args = [
          '-hide_banner', '-nostats', '-nostdin', '-v', 'info', '-i', input.path,
          '-map', `0:${stream.streamIndex}`, '-an',
          '-vf', `select='gt(scene,${sceneThreshold})',showinfo`,
          '-f', 'null', '-',
        ];
        const result = await runCommand(executable, args, { timeoutMs: input.timeoutMs, ...analyzerInputSignal(input) });
        const observed = new Set<number>();
        for (const line of result.stderr.split(/\r?\n/u)) {
          if (!line.includes('Parsed_showinfo')) continue;
          const match = /pts_time:\s*([0-9]+(?:\.[0-9]+)?)/u.exec(line);
          if (match === null) continue;
          const seconds = Number(match[1]);
          if (!Number.isFinite(seconds)) continue;
          const ms = Math.round(seconds * 1000);
          if (ms < 0 || ms >= input.durationMs) continue;
          observed.add(ms);
        }
        const timebase = stream.timeBase;
        for (const ms of [...observed].sort((a, b) => a - b)) {
          const pts = Math.round((ms / 1000) * (timebase.denominator / timebase.numerator));
          if (!Number.isSafeInteger(pts) || pts < 0) throw new MediaError('MEDIA_ANALYSIS_FAILED', 'scene timestamp could not be mapped to the stream timebase');
          findings.push({
            streamIndex: stream.streamIndex,
            modality: 'visual',
            kind: 'shot_cut',
            point: { pts },
            payload: { detector: 'scene_change', threshold: sceneThreshold, ptsTimeMs: ms },
            confidence: 1,
            basis: 'observed',
          });
        }
        coverage.push({
          streamIndex: stream.streamIndex,
          coverageKind: 'analyzed',
          modality: 'visual',
          startMs: 0,
          endMs: input.durationMs,
          strategy: `scene_change:gt(scene,${sceneThreshold})`,
        });
      }
      return { findings, coverage };
    },
  };
}

export function createFfmpegStructuralAnalyzers(options: FfmpegStructuralAnalyzerOptions = {}): readonly MediaAnalyzer[] {
  return [createAudioActivityAnalyzer(options), createShotCutAnalyzer(options)];
}
