/** Deterministic test harness for the two agreed seams: MediaService contract + apply(ctx, config) host wiring. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import * as mediaPlugin from '../dist/index.js';

export { mediaPlugin };

export function makeTempDir(prefix = 'dsh-media-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function cleanupDir(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* OS cleans unique temp dirs later */ }
}

export function withEnv(home) {
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  return () => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  };
}

/** Generate a small deterministic PCM WAV: a tone for toneMs followed by silence. No ffmpeg/network needed. */
export function makeWavFile(path, { sampleRate = 16000, durationMs = 1200, toneMs = 500, frequency = 440, amplitude = 12000 } = {}) {
  const samples = Math.floor((sampleRate * durationMs) / 1000);
  const dataBytes = samples * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataBytes, 40);
  const toneSamples = Math.floor((sampleRate * toneMs) / 1000);
  for (let index = 0; index < samples; index += 1) {
    const value = index < toneSamples ? Math.round(Math.sin((2 * Math.PI * frequency * index) / sampleRate) * amplitude) : 0;
    buffer.writeInt16LE(value, 44 + index * 2);
  }
  writeFileSync(path, buffer);
  return { path, bytes: buffer.length, sha256: createHash('sha256').update(buffer).digest('hex') };
}

export function makeIds() {
  let counter = 0;
  return (prefix) => `${++counter}`;
}

export function makeClock(iso = '2030-01-02T03:04:05.000Z') {
  let now = Date.parse(iso);
  return {
    clock: () => new Date(now),
    advance(ms) { now += ms; },
    set(ms) { now = ms; },
  };
}

function nullableStream(overrides = {}) {
  return {
    streamIndex: 0, kind: 'audio', codec: 'pcm_s16le', codecLongName: null, language: null, title: null,
    timeBaseRaw: '1/16000', startPts: 0, startTimeMs: 0, durationMs: 1200, durationTicks: 19200, nbFrames: null,
    avgFrameRate: null, rFrameRate: null, nominalFrameRate: null, vfr: null, vfrReason: null,
    width: null, height: null, sampleRate: 16000, channels: 1, channelLayout: 'mono', isDefault: true,
    ...overrides,
  };
}

export function audioProbeResult({ durationMs = 1200, sampleRate = 16000, streamIndex = 0 } = {}) {
  return {
    containerFormat: 'wav', containerFormatLongName: 'WAV (Waveform Audio)', containerStartMs: 0, containerBitRate: sampleRate * 16,
    durationMs, backend: 'fake-probe',
    streams: [nullableStream({ streamIndex, codec: 'pcm_s16le', timeBaseRaw: `1/${sampleRate}`, startPts: 0, startTimeMs: 0, durationMs, durationTicks: Math.round((sampleRate * durationMs) / 1000), sampleRate, channels: 1, channelLayout: 'mono' })],
  };
}

/** Multi-stream probe fixture: VFR video with a non-zero origin PTS, audio and an unanalyzed subtitle stream. */
export function videoProbeResult({ durationMs = 5000 } = {}) {
  return {
    containerFormat: 'matroska,webm', containerFormatLongName: 'Matroska / WebM', containerStartMs: 500, containerBitRate: 900000,
    durationMs, backend: 'fake-probe',
    streams: [
      nullableStream({
        streamIndex: 0, kind: 'video', codec: 'h264', codecLongName: 'H.264 / AVC', timeBaseRaw: '1/90000', startPts: 90000,
        startTimeMs: 1500, durationMs, durationTicks: 450000, nbFrames: 150, avgFrameRate: '30000/1001', rFrameRate: '30/1',
        nominalFrameRate: 29.97, vfr: true, vfrReason: 'avg_frame_rate differs from r_frame_rate', width: 1280, height: 720,
        sampleRate: null, channels: null, channelLayout: null, isDefault: true,
      }),
      nullableStream({
        streamIndex: 1, kind: 'audio', codec: 'aac', codecLongName: 'AAC', language: 'eng', timeBaseRaw: '1/48000', startPts: 0,
        startTimeMs: 500, durationMs, durationTicks: 240000, sampleRate: 48000, channels: 2, channelLayout: 'stereo', isDefault: true,
      }),
      nullableStream({
        streamIndex: 2, kind: 'subtitle', codec: 'subrip', codecLongName: 'SubRip subtitle', language: 'eng', timeBaseRaw: '1/1000', startPts: 0,
        startTimeMs: 500, durationMs: null, durationTicks: null, sampleRate: null, channels: null, channelLayout: null, isDefault: false,
      }),
    ],
  };
}

export function makeFakeProbe(result, options = {}) {
  const calls = [];
  return {
    calls,
    async probe(request) {
      calls.push({ path: request.path, timeoutMs: request.timeoutMs });
      if (options.onProbe) await options.onProbe(request);
      return structuredClone(result);
    },
  };
}

export function makeAudioAnalyzer({ id = 'fake-audio', version = '1', calls, fail = false, coversUntilMs = null, payloadExtra = {} } = {}) {
  return {
    id, version, tier: 'light', modality: 'audio_event', params: { kind: 'fake-energy', threshold: -33 },
    async analyze(input) {
      if (calls) calls.push({ id, version, mediaId: input.mediaId, tier: 'light' });
      if (fail) throw new mediaPlugin.MediaError('MEDIA_ANALYSIS_FAILED', 'fake analyzer failure');
      const audio = input.streams.find((stream) => stream.kind === 'audio');
      if (audio === undefined) return { findings: [], coverage: [] };
      const endMs = coversUntilMs === null ? input.durationMs : Math.min(input.durationMs, coversUntilMs);
      const half = Math.max(1, Math.min(endMs, Math.round(endMs / 2)));
      const findings = [
        { streamIndex: audio.streamIndex, modality: 'audio_event', kind: 'audio_activity', interval: { startMs: 0, endMs: half }, payload: { state: 'silence', ...payloadExtra }, confidence: 0.75, basis: 'observed' },
        { streamIndex: audio.streamIndex, modality: 'audio_event', kind: 'audio_activity', interval: { startMs: half, endMs }, payload: { state: 'sound', ...payloadExtra }, confidence: 0.75, basis: 'observed' },
      ];
      return {
        findings,
        coverage: [{ streamIndex: audio.streamIndex, coverageKind: 'analyzed', modality: 'audio_event', startMs: 0, endMs, strategy: 'fake-energy' }],
      };
    },
  };
}

export function makeShotAnalyzer({ id = 'fake-shots', version = '1', calls, points = null, fail = false, payloadExtra = {} } = {}) {
  return {
    id, version, tier: 'light', modality: 'visual', params: { threshold: 0.3 },
    async analyze(input) {
      if (calls) calls.push({ id, version, mediaId: input.mediaId, tier: 'light' });
      if (fail) throw new mediaPlugin.MediaError('MEDIA_ANALYSIS_FAILED', 'fake shot analyzer failure');
      const video = input.streams.find((stream) => stream.kind === 'video');
      if (video === undefined) return { findings: [], coverage: [] };
      const chosen = points ?? [
        { pts: (video.startPts ?? 0) + 45000, frameIndex: 45 },
        { pts: (video.startPts ?? 0) + 225000, frameIndex: 90 },
      ];
      const findings = chosen.map((point) => ({
        streamIndex: video.streamIndex, modality: 'visual', kind: 'shot_cut', point: { pts: point.pts, ...(point.frameIndex === undefined ? {} : { frameIndex: point.frameIndex }) },
        payload: { detector: 'fake-scene', ...payloadExtra }, confidence: 0.6, basis: 'observed', toleranceMs: 2,
      }));
      return {
        findings,
        coverage: [{ streamIndex: video.streamIndex, coverageKind: 'analyzed', modality: 'visual', startMs: 0, endMs: input.durationMs, strategy: 'fake-scenes', representativeFrames: [{ atMs: 0, frameIndex: 0 }] }],
      };
    },
  };
}

export function makeHeavyAnalyzer(calls) {
  return {
    id: 'fake-asr-heavy', version: '1', tier: 'heavy', modality: 'speech',
    async analyze(input) { if (calls) calls.push({ id: 'fake-asr-heavy', mediaId: input.mediaId, tier: 'heavy' }); return { findings: [], coverage: [] }; },
  };
}

/*** Deterministic speech analyzer. Default: one segment covering the first half of each window. */
export function makeSpeechAnalyzer({ id = 'fake-speech', version = '1', model = 'fake-whisper-segment', params = { language: 'auto' }, resource = 'cpu', calls = [], respond = null, ...rest } = {}) {
  return {
    id, version, model, resource, params, ...rest,
    async analyze(input) {
      const entry = { id, version, mediaId: input.mediaId, streamIndex: input.streamIndex, window: { ...input.window }, timeoutMs: input.timeoutMs, aborted: input.signal?.aborted === true };
      calls.push(entry);
      if (respond) return await respond(input, calls.length - 1, calls);
      const end = Math.min(input.window.endMs, input.window.startMs + Math.max(1, Math.round((input.window.endMs - input.window.startMs) / 2)));
      return { language: 'en', analyzed: { ...input.window }, segments: [{ startMs: input.window.startMs, endMs: end, text: 'spoken ' + input.window.startMs + '-' + end, confidence: 0.75, basis: 'observed' }] };
    },
  };
}

/*** Deterministic local sound/music label analyzer. Scores are analyzer outputs, not calibrated probabilities. */
export function makeTagAnalyzer({ id = 'fake-tag', version = '1', model = 'fake-ast-q8', params = { taxonomy: 'audioset', topK: 3 }, resource = 'cpu', calls = [], respond = null, fail = false, labels = null, runtime = 'fake-cpu', ...rest } = {}) {
  return {
    id, version, model, resource, params, ...rest,
    async analyze(input) {
      const entry = { id, version, model, mediaId: input.mediaId, streamIndex: input.streamIndex, window: { ...input.window }, timeoutMs: input.timeoutMs, aborted: input.signal?.aborted === true };
      calls.push(entry);
      if (respond) return await respond(input, calls.length - 1, calls);
      if (fail) throw new mediaPlugin.MediaError('MEDIA_ANALYSIS_FAILED', 'fake tag analyzer failure');
      return {
        runtime, analyzed: { ...input.window },
        labels: labels ?? [
          { label: 'Speech', confidence: 0.82, modality: 'audio_event', taxonomy: 'audioset', category: null, rank: 1 },
          { label: 'Sine wave', confidence: 0.91, modality: 'audio_event', taxonomy: 'audioset', category: null, rank: 2 },
          { label: 'Music', confidence: 0.33, modality: 'music', taxonomy: 'audioset', category: null, rank: 1 },
        ],
      };
    },
  };
}
/*** Deterministic injectable speaker diarizer. Default: two anonymous clusters split at the middle of the requested range. */
/*** Deterministic injectable speaker diarizer. Default: two anonymous clusters split at the middle of the requested range. */
export function makeDiarizationAnalyzer({ id = 'fake-diarization', version = '1', model = 'fake-diarizer', params = { clusteringThreshold: 0.5, clusters: 2 }, resource = 'cpu', calls = [], respond = null, ...rest } = {}) {
  return {
    id, version, model, resource, params, ...rest,
    async analyze(input) {
      const entry = { id, version, mediaId: input.mediaId, streamIndex: input.streamIndex, range: { ...input.range }, timeoutMs: input.timeoutMs, aborted: input.signal?.aborted === true };
      calls.push(entry);
      if (respond) return await respond(input, calls.length - 1, calls);
      const start = input.range.startMs;
      const end = input.range.endMs;
      const mid = start + Math.round((end - start) / 2);
      return {
        analyzed: { ...input.range },
        segments: [
          { startMs: start, endMs: mid, speakerId: 'raw_a', confidence: 0.8, basis: 'observed' },
          { startMs: mid, endMs: end, speakerId: 'raw_b', confidence: 0.75, basis: 'observed' },
        ],
      };
    },
  };
}

/*** Wait until a predicate holds (real timers). */
export async function waitUntil(predicate, { timeoutMs = 3000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolveWait) => setTimeout(resolveWait, intervalMs));
  }
  throw new Error('condition was not reached within ' + timeoutMs + 'ms');
}

export function makeFakeHardware(snapshot = null) {
  const calls = [];
  const fallback = {
    probedAt: '2030-01-02T03:04:05.000Z', platform: 'win32', arch: 'x64',
    ram: { totalBytes: 32 * 1024 ** 3, freeBytes: 12 * 1024 ** 3 },
    disk: { scope: 'plugin_data', totalBytes: 200 * 1024 ** 3, freeBytes: 75 * 1024 ** 3 },
    gpus: [{ index: 0, name: 'Fake RTX 4060 Laptop GPU', totalVramBytes: 8 * 1024 ** 3, freeVramBytes: 3 * 1024 ** 3, usedVramBytes: 5 * 1024 ** 3, driverVersion: '591.74' }],
    gpuStatus: 'available', gpuBackend: 'fake-hardware', gpuErrorCode: null,
  };
  let current = snapshot ?? null;
  return {
    calls,
    setSnapshot(next) { current = next; },
    async probe(request) { calls.push({ dataDir: request.dataDir, timeoutMs: request.timeoutMs }); return structuredClone(current ?? fallback); },
  };
}

export function makeFakeTools() {
  const tools = new Map();
  return {
    tools,
    register(tool) {
      if (tools.has(tool.name)) throw new Error(`tool "${tool.name}" is already registered`);
      tools.set(tool.name, tool);
      let disposed = false;
      return () => { if (disposed) return; disposed = true; tools.delete(tool.name); };
    },
    getAll() { return [...tools.values()]; },
    get(name) { return tools.get(name); },
  };
}

export function makeFakeAttachments(pathById) {
  const map = pathById instanceof Map ? pathById : new Map(Object.entries(pathById ?? {}));
  const images = new Map();
  let imageCounter = 0;
  return {
    map, images,
    fileHostPath(ref) { return map.get(ref?.attachmentId); },
    async saveImages(inputs) {
      if (!Array.isArray(inputs)) throw new Error('saveImages requires inputs');
      const refs = [];
      for (const input of inputs) {
        if (!input || !(input.data instanceof Uint8Array) || input.data.byteLength === 0) throw new Error('image bytes are required');
        if (input.mediaType !== 'image/jpeg' && input.mediaType !== 'image/png') throw new Error('unsupported image media type');
        const dims = mediaPlugin.readImageDimensions(input.data, input.mediaType);
        if (dims === null) throw new Error('image bytes are not a valid raster');
        const ref = { attachmentId: 'img_' + (++imageCounter), mediaType: input.mediaType, bytes: input.data.byteLength, width: dims.width, height: dims.height, ...(typeof input.name === 'string' && input.name.length > 0 ? { name: input.name } : {}) };
        images.set(ref.attachmentId, { ref, data: input.data });
        refs.push(ref);
      }
      return refs;
    },
  };
}

export function makeFakeLlm(capabilities = {}) {
  const calls = [];
  return {
    calls,
    async resolveModelInfo(provider, model, signal) {
      calls.push({ provider, model, aborted: signal?.aborted === true });
      const inputModalities = capabilities[model];
      return inputModalities === undefined ? { provider, id: model, name: model } : { provider, id: model, name: model, inputModalities };
    },
  };
}

export function makeSessionEvents({ text = '', files = [], turn = 1, previousText = null, userId = 'user-turn' } = {}) {
  const events = [];
  let seq = 1;
  if (previousText !== null) {
    events.push({ seq: seq++, type: 'turn/start', data: { turn: 0 } });
    events.push({ seq: seq++, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: previousText }] } });
    events.push({ seq: seq++, type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
  }
  events.push({ seq: seq++, type: 'turn/start', data: { turn } });
  const content = [];
  if (text.length > 0) content.push({ type: 'text', text });
  for (const file of files) content.push({ type: 'file', attachment: file });
  events.push({ seq: seq++, type: 'user/message', data: { role: 'user', id: userId, source: { kind: 'user' }, content } });
  return events;
}

export function makeExec({ sessionId = 'session-1', events, text = '', files = [], previousText = null, cwd = tmpdir(), provider = 'fake-provider', model = 'fake-vision', signal = undefined, readEvents } = {}) {
  const sessionEvents = events ?? makeSessionEvents({ text, files, previousText });
  const session = {
    id: sessionId,
    header: { cwd },
    readEvents: readEvents ?? (async () => sessionEvents.map((event) => structuredClone(event))),
    requestHeader() { return { config: { provider, model } }; },
  };
  return { agent: { id: sessionId, session }, signal: signal ?? new AbortController().signal, session };
}

/** Mount the plugin; runtimeOptions may inject deterministic dependencies (same apply seam, third arg as in memory tests). */
export async function mountMedia({ config = {}, runtimeOptions = undefined, tools, attachments, llm, extraServices = {}, dataDir = undefined } = {}) {
  const home = makeTempDir('dsh-media-home-');
  const restore = withEnv(home);
  const ctx = new Context();
  const pluginDataDir = dataDir ?? join(home, 'data', 'dsh-copilot-media');
  for (const [key, value] of Object.entries({ tools, attachments, llm, ...extraServices })) {
    if (value !== undefined) ctx.provide(key, value);
  }
  let plugin = mediaPlugin;
  if (runtimeOptions !== undefined) {
    plugin = {
      name: 'dsh-copilot-media-test-wrapper',
      apply(pluginCtx, pluginConfig) { return mediaPlugin.apply(pluginCtx, pluginConfig, { dataDir: pluginDataDir, ...runtimeOptions }); },
    };
  }
  const fiber = ctx.plugin(plugin, config);
  await fiber;
  const service = ctx.get('copilotMedia');
  return {
    ctx, fiber, service, home, dataDir: pluginDataDir,
    async dispose() {
      await fiber.dispose();
      restore();
    },
    restore,
    cleanup() { restore(); cleanupDir(home); },
  };
}

export function listSqliteFiles(dir) {
  try { return readdirSync(dir).filter((file) => file.endsWith('.sqlite')); } catch { return []; }
}

export function fileExists(path) { return existsSync(path); }
