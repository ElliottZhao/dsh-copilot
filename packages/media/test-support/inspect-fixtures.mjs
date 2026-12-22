/** Deterministic inspect test fixtures: valid tiny PNGs and a fake frame extractor (no ffmpeg, no model). */
import { deflateSync } from 'node:zlib';
import * as mediaPlugin from '../dist/index.js';

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc ^= buffer[index];
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

/** Encode a valid RGB PNG with a solid color; deterministic bytes for a given (w,h,color). */
export function makePng(width, height, rgb = [32, 96, 160]) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x += 1) { row[1 + x * 3] = rgb[0]; row[2 + x * 3] = rgb[1]; row[3 + x * 3] = rgb[2]; }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return new Uint8Array(Buffer.concat([signature, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

export function defaultFakeFrameResult(input) {
  const targets = mediaPlugin.planFrameTargets(input.range, input.fps, input.maxFrames);
  const frames = [];
  for (const targetMs of targets) {
    const tb = input.stream.timeBase;
    const pts = Math.round((input.stream.startPts ?? 0) + ((targetMs - input.stream.originMs) * tb.denominator) / (tb.numerator * 1000));
    const atMs = mediaPlugin.mapStreamPtsToCanonicalMs(input.stream, pts);
    if (atMs < input.range.startMs || atMs >= input.range.endMs) continue;
    frames.push({
      pts, frameIndex: targets.indexOf(targetMs), targetMs, width: input.targetWidth, height: input.targetHeight,
      mediaType: 'image/png', data: makePng(input.targetWidth, input.targetHeight, [atMs % 256, 96, 160]),
    });
  }
  return { frames, missing: [] };
}

/** Fake extractor: records inputs; respond(input, callIndex, calls) may override the result or throw. */
export function makeFakeFrameExtractor(options = {}) {
  const id = options.id ?? 'fake-frames';
  const version = options.version ?? '1';
  const calls = [];
  const extractor = {
    id, version, calls,
    async extract(input) {
      calls.push({
        path: input.path, mediaId: input.mediaId, streamId: input.stream.streamId, range: input.range, fps: input.fps,
        targetWidth: input.targetWidth, targetHeight: input.targetHeight, crop: input.crop, maxFrames: input.maxFrames,
        timeoutMs: input.timeoutMs, signal: input.signal, workDir: input.workDir,
      });
      if (input.signal?.aborted === true) throw new mediaPlugin.MediaError('MEDIA_CANCELLED', 'operation was cancelled');
      if (options.gate) await options.gate;
      if (options.respond) {
        const override = await options.respond(input, calls.length - 1, calls);
        if (override !== undefined) return override;
      }
      if (input.signal?.aborted === true) throw new mediaPlugin.MediaError('MEDIA_CANCELLED', 'operation was cancelled');
      return defaultFakeFrameResult(input);
    },
  };
  return extractor;
}
