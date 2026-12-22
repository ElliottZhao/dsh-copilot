import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  MediaService, MediaError, createFfprobeProbe, createFfmpegFrameExtractor,
  planFrameTargets, mapStreamPtsToCanonicalMs, readImageDimensions,
} from '../dist/index.js';
import {
  cleanupDir, makeTempDir, makeWavFile, makeIds, makeClock, makeFakeProbe, videoProbeResult, audioProbeResult,
  makeAudioAnalyzer, makeSpeechAnalyzer, makeFakeHardware, waitUntil,
} from '../test-support/harness.mjs';
import { makeFakeFrameExtractor, makePng, defaultFakeFrameResult } from '../test-support/inspect-fixtures.mjs';

function auth(localPaths = []) { return { turnId: 'turn-1', localPaths, attachments: [], cwd: null }; }
function workspace(prefix = 'dsh-media-inspect-') {
  const dir = makeTempDir(prefix);
  const mediaDir = join(dir, 'media');
  mkdirSync(mediaDir, { recursive: true });
  const wav = join(mediaDir, 'sample.wav');
  const made = makeWavFile(wav, { durationMs: 1200, toneMs: 500 });
  return { dir, mediaDir, wav, dataDir: join(dir, 'data'), ...made };
}
function makeService({ dataDir, probe, frameExtractor, speechAnalyzer, analyzers = [], config = {}, dependencies = {} } = {}) {
  return new MediaService({
    dataDir, config,
    dependencies: {
      clock: makeClock().clock, ids: makeIds(), probe, analyzers, hardware: makeFakeHardware(),
      ...(frameExtractor === undefined ? {} : { frameExtractor }),
      ...(speechAnalyzer === undefined ? {} : { speechAnalyzer }),
      ...dependencies,
    },
  });
}
async function expectCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof MediaError, 'expected MediaError, got ' + error?.name);
    assert.equal(error.code, code);
    return true;
  });
}

test('media_inspect validates range/modalities/fps/resolution/crop, enforces duration/frame/pixel budgets and records requested vs delivered', async () => {
  const w = workspace();
  const extractor = makeFakeFrameExtractor();
  const service = makeService({
    dataDir: w.dataDir, probe: makeFakeProbe(videoProbeResult({ durationMs: 5000 })), frameExtractor: extractor,
    config: { inspectMaxDurationMs: 3000, inspectMaxFrames: 3, inspectMaxFramePixels: 100_000, inspectMaxTotalPixels: 250_000, inspectAudioMaxDurationMs: 1000 },
  });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const mediaId = opened.mediaId;
    const bad = [
      { startMs: 1000, endMs: 1000, modalities: ['frames'] },
      { startMs: -1, modalities: ['frames'] },
      { endMs: 5001, modalities: ['frames'] },
      { fps: 0, modalities: ['frames'] },
      { fps: 31, modalities: ['frames'] },
      { modalities: ['video'] },
      { modalities: [] },
      { resolution: 'wide', modalities: ['frames'] },
      { resolution: '640x360', size: '360p', modalities: ['frames'] },
      { startMs: 0, endMs: 1000, crop: { x: 1200, y: 0, width: 200, height: 100 }, modalities: ['frames'] },
      { startMs: 0, endMs: 1000, crop: { x: 0, y: 700, width: 100, height: 100 }, modalities: ['frames'] },
      { startMs: 0, endMs: 1000, crop: { x: -1, y: 0, width: 100, height: 100 }, modalities: ['frames'] },
      { startMs: 0, endMs: 1000, crop: { x: 0, y: 0, width: 0, height: 100 }, modalities: ['frames'] },
    ];
    for (const input of bad) await expectCode(service.inspectMedia({ mediaId, ...input }, { imageCapability: 'supported' }), 'MEDIA_INVALID_INPUT');
    assert.equal(extractor.calls.length, 0, 'invalid parameters must be rejected before extraction');
    await expectCode(service.inspectMedia({ mediaId, startMs: 1000, endMs: 4500, modalities: ['frames'], fps: 1 }, { imageCapability: 'supported' }), 'MEDIA_BUDGET_EXCEEDED');
    await expectCode(service.inspectMedia({ mediaId, startMs: 1000, endMs: 3000, modalities: ['frames'], fps: 2 }, { imageCapability: 'supported' }), 'MEDIA_BUDGET_EXCEEDED');
    await expectCode(service.inspectMedia({ mediaId, startMs: 1000, endMs: 3000, modalities: ['frames'], fps: 1, resolution: '400x300' }, { imageCapability: 'supported' }), 'MEDIA_BUDGET_EXCEEDED');
    await expectCode(service.inspectMedia({ mediaId, startMs: 1000, endMs: 4000, modalities: ['frames'], fps: 1, resolution: '300x300' }, { imageCapability: 'supported' }), 'MEDIA_BUDGET_EXCEEDED');
    await expectCode(service.inspectMedia({ mediaId, startMs: 600, endMs: 1800, modalities: ['audio'] }, { imageCapability: 'supported' }), 'MEDIA_BUDGET_EXCEEDED');
    assert.equal(extractor.calls.length, 0, 'budget-rejected requests must never reach the frame extractor');
    const countsAfterRejections = service.getStatus().counts;
    assert.equal(countsAfterRejections.evidence, 0);
    assert.equal(countsAfterRejections.coverage, 0);
    assert.ok(countsAfterRejections.requests >= 5, 'budget rejections are recorded as failed inspection requests with coverage unknown');
    const rejected = (await service.listRequests(mediaId))[0];
    assert.equal(rejected.tool, 'media_inspect');
    assert.equal(rejected.status, 'budget_exceeded');
    assert.equal(rejected.coverageUnknown, true);
    assert.equal(rejected.delivered, null);
    assert.equal(rejected.errorCode, 'MEDIA_BUDGET_EXCEEDED');
    const result = await service.inspectMedia({
      mediaId, startMs: 1000, endMs: 3000, modalities: ['frames'], fps: 1, resolution: '200x150', crop: { x: 100, y: 50, width: 400, height: 300 },
    }, { imageCapability: 'supported' });
    assert.equal(result.ok, true);
    assert.equal(result.tool, 'media_inspect');
    assert.equal(result.status, 'ok');
    assert.equal(result.contractVersion, 1);
    assert.equal(result.coverageUnknown, false);
    assert.equal(result.imageCapability, 'supported');
    assert.equal(result.imageDelivery, 'images');
    assert.deepEqual(result.requested, {
      mediaId, range: { startMs: 1000, endMs: 3000 }, modalities: ['frames'], fps: 1, resolution: '200x150', size: null,
      crop: { x: 100, y: 50, width: 400, height: 300 }, imageCapability: 'supported',
    });
    assert.equal(extractor.calls.length, 1);
    assert.deepEqual(extractor.calls[0].range, { startMs: 1000, endMs: 3000 });
    assert.equal(extractor.calls[0].fps, 1);
    assert.equal(extractor.calls[0].targetWidth, 200);
    assert.equal(extractor.calls[0].targetHeight, 150);
    assert.deepEqual(extractor.calls[0].crop, { x: 100, y: 50, width: 400, height: 300 });
    assert.equal(extractor.calls[0].path, w.wav, 'original source path is used only inside the host-internal extractor seam');
    assert.deepEqual(result.delivered.modalities, ['frames']);
    assert.equal(result.delivered.fps, 1);
    assert.equal(result.delivered.width, 200);
    assert.equal(result.delivered.height, 150);
    assert.deepEqual(result.delivered.crop, { x: 100, y: 50, width: 400, height: 300 });
    assert.deepEqual(result.delivered.intervals, [
      { modality: 'frames', streamId: opened.streams[0].streamId, startMs: 1000, endMs: 1001 },
      { modality: 'frames', streamId: opened.streams[0].streamId, startMs: 2000, endMs: 2001 },
    ]);
    assert.equal(result.frames.length, 2);
    assert.equal(result.audio.length, 0);
    assert.deepEqual(result.frames.map((frame) => frame.atMs), [1000, 2000]);
    assert.deepEqual(result.frames.map((frame) => frame.pts), [90000, 180000]);
    assert.equal(result.frames[0].mediaType, 'image/png');
    assert.equal(result.frames[0].width, 200);
    assert.equal(result.frames[0].height, 150);
    assert.match(result.frames[0].evidenceId, /^evd_/);
    assert.match(result.frames[0].samplingPlanId, /^plan_/);
    assert.equal(result.frames[0].reused, false);
    assert.equal(result.planIds.length, 1);
    for (const frame of result.frames) {
      const evidence = await service.getEvidence(frame.evidenceId);
      assert.equal(evidence.modality, 'visual');
      assert.equal(evidence.kind, 'frame');
      assert.equal(evidence.basis, 'observed');
      assert.equal(evidence.confidence, 1);
      assert.equal(evidence.timing, 'point');
      assert.equal(evidence.at.ms, frame.atMs);
      assert.equal(evidence.at.pts, frame.pts);
      assert.equal(evidence.analyzer.id, 'fake-frames');
      assert.match(evidence.analyzer.paramsHash, /^[0-9a-f]{64}$/);
      assert.equal(evidence.payload.samplingPlanId, frame.samplingPlanId);
      assert.equal(evidence.payload.width, 200);
      assert.equal(evidence.payload.height, 150);
      assert.deepEqual(evidence.payload.crop, { x: 100, y: 50, width: 400, height: 300 });
      const image = await service.getInspectFrameImage(mediaId, frame.evidenceId);
      assert.equal(image.mediaType, 'image/png');
      assert.deepEqual(readImageDimensions(image.data, image.mediaType), { width: 200, height: 150 });
    }
    const plans = await service.listSamplingPlans(mediaId);
    assert.equal(plans.length, 1);
    assert.equal(plans[0].modality, 'frames');
    assert.equal(plans[0].executed, true);
    assert.deepEqual(plans[0].window, { startMs: 1000, endMs: 3000 });
    assert.equal(plans[0].fps, 1);
    assert.equal(plans[0].width, 200);
    assert.equal(plans[0].height, 150);
    assert.deepEqual(plans[0].crop, { x: 100, y: 50, width: 400, height: 300 });
    assert.equal(plans[0].budget.maxFrames, 3);
    assert.match(plans[0].reason, /frames/i);
    assert.equal(plans[0].paramsHash, result.frames[0].analyzer.paramsHash);
    const requests = await service.listRequests(mediaId);
    assert.equal(requests[0].requestId, result.requestId);
    assert.equal(requests[0].tool, 'media_inspect');
    assert.equal(requests[0].status, 'delivered');
    assert.equal(requests[0].reused, false);
    assert.equal(requests[0].coverageUnknown, false);
    assert.deepEqual(requests[0].requested, result.requested);
    assert.deepEqual(requests[0].delivered, result.delivered);
    const videoCoverage = result.coverage.streams.find((stream) => stream.streamId === opened.streams[0].streamId);
    assert.equal(videoCoverage.sampled.length, 2);
    assert.equal(videoCoverage.sampled[0].coverageKind, 'sampled');
    assert.equal(videoCoverage.sampled[0].representativeFrames[0].atMs, 1000);
    assert.equal(videoCoverage.sampled[0].evidenceIds.includes(result.frames[0].evidenceId), true);
    const serialized = JSON.stringify(result);
    for (const forbidden of [w.wav, w.dir, w.dataDir, 'base64']) assert.equal(serialized.includes(forbidden), false);
    assert.equal(Object.isFrozen(result), true);
    assert.equal(Object.isFrozen(result.frames[0]), true);
  } finally { await service.close(); cleanupDir(w.dir); }
});

test('frame times come from actual stream PTS through timebase/startPts mapping (VFR), never frameIndex/average-FPS arithmetic', async () => {
  const w = workspace('dsh-media-inspect-vfr-');
  const actualAt = [1150, 2470, 3890, 4790];
  const extractor = makeFakeFrameExtractor({
    respond(input) {
      const targets = planFrameTargets(input.range, input.fps, input.maxFrames);
      const tb = input.stream.timeBase;
      const frames = targets.map((target, index) => {
        const atMs = actualAt[index] ?? target;
        const pts = Math.round(input.stream.startPts + ((atMs - input.stream.originMs) * tb.denominator) / (tb.numerator * 1000));
        return { pts, frameIndex: 100 - index, targetMs: target, width: input.targetWidth, height: input.targetHeight, mediaType: 'image/png', data: makePng(input.targetWidth, input.targetHeight, [index, 80, 120]) };
      });
      const endPts = Math.round(input.stream.startPts + ((input.range.endMs - input.stream.originMs) * tb.denominator) / (tb.numerator * 1000));
      frames.push({ pts: endPts, frameIndex: 999, targetMs: input.range.endMs, width: input.targetWidth, height: input.targetHeight, mediaType: 'image/png', data: makePng(input.targetWidth, input.targetHeight, [9, 9, 9]) });
      return { frames, missing: [] };
    },
  });
  const probe = makeFakeProbe(videoProbeResult({ durationMs: 5000 }));
  const service = makeService({ dataDir: w.dataDir, probe, frameExtractor: extractor, config: { inspectMaxFrames: 8, inspectMaxTotalPixels: 20_000_000 } });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const video = opened.streams.find((stream) => stream.kind === 'video');
    assert.equal(video.vfr, true);
    assert.equal(video.timeBase.raw, '1/90000');
    assert.equal(video.startPts, 90000);
    assert.equal(video.originMs, 1000);
    const result = await service.inspectMedia({ mediaId: opened.mediaId, startMs: 1000, endMs: 5000, modalities: ['frames'], fps: 1 }, { imageCapability: 'supported' });
    assert.equal(result.status, 'ok');
    assert.deepEqual(result.frames.map((frame) => frame.atMs), actualAt, 'irregular VFR frame times are preserved, not replaced by 1000/2000/3000/4000 targets');
    for (const frame of result.frames) {
      assert.equal(frame.at.ms, mapStreamPtsToCanonicalMs(video, frame.at.pts));
      assert.equal(frame.atMs, mapStreamPtsToCanonicalMs(video, frame.pts));
      assert.equal(frame.at.frameIndex, frame.frameIndex);
      const evidence = await service.getEvidence(frame.evidenceId);
      assert.equal(evidence.at.ms, frame.atMs);
      assert.equal(evidence.at.pts, frame.pts);
    }
    assert.equal(result.frames.every((frame) => frame.atMs < 5000), true, 'a frame at the right-open end must not be delivered');
    assert.equal(result.coverageUnknown, false);
    assert.match(result.notes.join(' '), /outside the requested half-open range/);
    assert.equal(extractor.calls[0].range.endMs, 5000);
    assert.equal(JSON.stringify(result).includes(w.wav), false);
  } finally { await service.close(); cleanupDir(w.dir); }
});

test('image capability gates frame delivery: supported extracts, unsupported and unknown degrade to explicit text without placeholders or another model', async () => {
  const w = workspace('dsh-media-inspect-gate-');
  const extractor = makeFakeFrameExtractor();
  const service = makeService({ dataDir: w.dataDir, probe: makeFakeProbe(videoProbeResult({ durationMs: 5000 })), frameExtractor: extractor });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const mediaId = opened.mediaId;
    const unsupported = await service.inspectMedia({ mediaId, startMs: 0, endMs: 1000, modalities: ['frames'], fps: 1 }, { imageCapability: 'unsupported' });
    assert.equal(unsupported.ok, true);
    assert.equal(unsupported.status, 'gap');
    assert.equal(extractor.calls.length, 0, 'unsupported image route must not extract frames');
    assert.equal(unsupported.imageCapability, 'unsupported');
    assert.equal(unsupported.imageDelivery, 'text_degraded');
    assert.deepEqual(unsupported.frames, []);
    assert.deepEqual(unsupported.delivered.modalities, []);
    assert.deepEqual(unsupported.delivered.intervals, []);
    assert.equal(unsupported.coverageUnknown, true);
    assert.equal(unsupported.delivered.coverageUnknown, true);
    assert.equal(unsupported.delivered.missing.some((item) => item.code === 'image_capability_unsupported'), true);
    assert.match(unsupported.notes.join(' '), /does not accept image input/);
    assert.match(unsupported.notes.join(' '), /explicit text-only degradation/);
    assert.match(unsupported.notes.join(' '), /no image placeholder and no substitute vision or OCR model/);
    assert.equal(JSON.stringify(unsupported).includes('hostImage'), false);
    assert.equal(unsupported.planIds.length, 1);
    const plansAfterUnsupported = await service.listSamplingPlans(mediaId);
    assert.equal(plansAfterUnsupported.length, 1);
    assert.equal(plansAfterUnsupported[0].executed, false);
    assert.match(plansAfterUnsupported[0].reason, /not executed.*image capability unsupported/i);
    const unknown = await service.inspectMedia({ mediaId, startMs: 0, endMs: 1000, modalities: ['frames'], fps: 1 });
    assert.equal(unknown.status, 'gap');
    assert.equal(extractor.calls.length, 0);
    assert.equal(unknown.imageCapability, 'unknown');
    assert.equal(unknown.imageDelivery, 'text_degraded');
    assert.equal(unknown.frames.length, 0);
    assert.equal(unknown.delivered.missing.some((item) => item.code === 'image_capability_unknown'), true);
    assert.match(unknown.notes.join(' '), /could not be determined/);
    assert.equal(service.getStatus().counts.evidence, 0);
    assert.equal(service.getStatus().counts.coverage, 0);
    const supported = await service.inspectMedia({ mediaId, startMs: 0, endMs: 1000, modalities: ['frames'], fps: 1 }, { imageCapability: 'supported' });
    assert.equal(supported.status, 'ok');
    assert.equal(extractor.calls.length, 1);
    assert.equal(supported.imageCapability, 'supported');
    assert.equal(supported.imageDelivery, 'images');
    assert.equal(supported.frames.length, 1);
    assert.equal(supported.coverageUnknown, false);
    assert.equal(service.getStatus().counts.evidence, 1);
    assert.equal(service.getStatus().counts.coverage, 1);
    const records = await service.listRequests(mediaId);
    assert.equal(records[2].status, 'gap');
    assert.equal(records[2].coverageUnknown, true);
    assert.equal(records[0].tool, 'media_inspect');
    assert.equal(records[0].status, 'delivered');
  } finally { await service.close(); cleanupDir(w.dir); }
});

test('identical inspect reuses cached frames and evidence across reopen; changed parameters extract new evidence from the original', async () => {
  const w = workspace('dsh-media-inspect-cache-');
  const extractor = makeFakeFrameExtractor();
  const probe = makeFakeProbe(videoProbeResult({ durationMs: 5000 }));
  let service = makeService({ dataDir: w.dataDir, probe, frameExtractor: extractor });
  let mediaId;
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    mediaId = opened.mediaId;
    const first = await service.inspectMedia({ mediaId, startMs: 0, endMs: 2000, modalities: ['frames'], fps: 1 }, { imageCapability: 'supported' });
    assert.equal(first.status, 'ok');
    assert.equal(first.frames.length, 2);
    assert.equal(extractor.calls.length, 1);
    const afterFirst = service.getStatus().counts;
    assert.equal(afterFirst.evidence, 2);
    assert.equal(afterFirst.coverage, 2);
    assert.equal(afterFirst.requests, 1);
    const second = await service.inspectMedia({ mediaId, startMs: 0, endMs: 2000, modalities: ['frames'], fps: 1 }, { imageCapability: 'supported' });
    assert.equal(extractor.calls.length, 1, 'identical request must not decode again');
    assert.equal(second.reused, true);
    assert.equal(second.reusedFromRequestId, first.requestId);
    assert.deepEqual(second.frames.map((frame) => frame.evidenceId), first.frames.map((frame) => frame.evidenceId));
    assert.equal(second.frames.every((frame) => frame.reused === true), true);
    assert.match(second.notes.join(' '), /not new observations/);
    const afterSecond = service.getStatus().counts;
    assert.equal(afterSecond.evidence, afterFirst.evidence);
    assert.equal(afterSecond.coverage, afterFirst.coverage);
    assert.equal(afterSecond.requests, afterFirst.requests + 1);
    assert.equal((await service.listSamplingPlans(mediaId)).length, 1, 'a cache hit adds no new sampling plan');
    assert.equal((await service.listRequests(mediaId))[0].reused, true);
    const changed = await service.inspectMedia({ mediaId, startMs: 0, endMs: 2000, modalities: ['frames'], fps: 2 }, { imageCapability: 'supported' });
    assert.equal(extractor.calls.length, 2, 'changed fps must re-extract from the original media');
    assert.equal(changed.reused, false);
    assert.equal(changed.frames.length, 4);
    assert.equal(changed.delivered.fps, 2);
    const firstIds = new Set(first.frames.map((frame) => frame.evidenceId));
    assert.equal(changed.frames.some((frame) => firstIds.has(frame.evidenceId)), false, 'changed parameters generate new evidence ids');
    assert.equal(new Set(changed.frames.map((frame) => frame.evidenceId)).size, 4);
    const oldEvidence = await service.getEvidence(first.frames[0].evidenceId);
    assert.equal(oldEvidence.at.ms, 0, 'old evidence remains immutable and readable');
    assert.equal((await service.listSamplingPlans(mediaId)).length, 2);
    const resized = await service.inspectMedia({ mediaId, startMs: 0, endMs: 1000, modalities: ['frames'], fps: 1, resolution: '160x90' }, { imageCapability: 'supported' });
    assert.equal(extractor.calls.length, 3);
    assert.equal(resized.delivered.width, 160);
    assert.equal(resized.delivered.height, 90);
    assert.equal(resized.frames[0].reused, false);
    const evidenceBeforeReopen = service.getStatus().counts.evidence;
    await service.close();
    const extractor2 = makeFakeFrameExtractor();
    service = makeService({ dataDir: w.dataDir, probe, frameExtractor: extractor2 });
    const reopenedFirstId = first.frames[0].evidenceId;
    const reopened = await service.inspectMedia({ mediaId, startMs: 0, endMs: 2000, modalities: ['frames'], fps: 1 }, { imageCapability: 'supported' });
    assert.equal(extractor2.calls.length, 0, 'frame cache persists across service reopen');
    assert.equal(reopened.reused, true);
    assert.equal(reopened.frames[0].evidenceId, reopenedFirstId);
    assert.equal(reopened.frames.every((frame) => frame.reused === true), true);
    assert.equal(service.getStatus().counts.evidence, evidenceBeforeReopen);
    const framesDir = join(w.dataDir, 'cache', 'inspect', 'frames', createHash('sha256').update(mediaId).digest('hex'));
    assert.equal(existsSync(framesDir), true);
    assert.equal(await service.deleteMedia(mediaId), true);
    assert.equal(existsSync(framesDir), false, 'deleting media cascades its derived frame cache files');
    assert.equal(existsSync(w.wav), true, 'original media is never deleted');
  } finally { await service.close(); cleanupDir(w.dir); }
});

test('partial frame failure keeps only delivered frames/coverage; repeated partial reuses cache; total extraction failure and cancellation are stable and audited', async () => {
  const w = workspace('dsh-media-inspect-partial-');
  let mode = 'partial';
  const targetsFor = (input) => planFrameTargets(input.range, input.fps, input.maxFrames);
  const extractor = makeFakeFrameExtractor({
    respond(input) {
      if (mode === 'fail') throw new MediaError('MEDIA_EXTRACT_FAILED', 'simulated decode failure');
      const base = defaultFakeFrameResult(input);
      const targets = targetsFor(input);
      return { frames: base.frames.slice(0, 1), missing: [{ targetMs: targets[1], code: 'decode_failed', reason: 'simulated one-frame failure' }], truncated: true };
    },
  });
  const service = makeService({ dataDir: w.dataDir, probe: makeFakeProbe(videoProbeResult({ durationMs: 5000 })), frameExtractor: extractor });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const mediaId = opened.mediaId;
    const partial = await service.inspectMedia({ mediaId, startMs: 0, endMs: 2000, modalities: ['frames'], fps: 1 }, { imageCapability: 'supported' });
    assert.equal(partial.ok, true);
    assert.equal(partial.status, 'partial');
    assert.equal(partial.coverageUnknown, true);
    assert.equal(partial.delivered.coverageUnknown, true);
    assert.equal(partial.delivered.truncated, true);
    assert.equal(partial.frames.length, 1);
    assert.equal(partial.frames[0].atMs, 0);
    assert.deepEqual(partial.delivered.intervals, [{ modality: 'frames', streamId: opened.streams[0].streamId, startMs: 0, endMs: 1 }]);
    assert.equal(partial.delivered.missing.length, 1);
    assert.equal(partial.delivered.missing[0].code, 'decode_failed');
    assert.equal(partial.delivered.missing[0].startMs, 1000);
    assert.equal(partial.delivered.missing[0].reason.includes('simulated one-frame failure'), true);
    const countsAfterPartial = service.getStatus().counts;
    assert.equal(countsAfterPartial.evidence, 1, 'only the actually delivered frame becomes evidence');
    assert.equal(countsAfterPartial.coverage, 1, 'only the actually delivered frame counts as sampled coverage');
    const cachedPartial = await service.inspectMedia({ mediaId, startMs: 0, endMs: 2000, modalities: ['frames'], fps: 1 }, { imageCapability: 'supported' });
    assert.equal(extractor.calls.length, 1);
    assert.equal(cachedPartial.reused, true);
    assert.equal(cachedPartial.status, 'partial');
    assert.equal(cachedPartial.frames.length, 1);
    assert.equal(cachedPartial.frames[0].reused, true);
    assert.equal(cachedPartial.delivered.missing.some((item) => item.code === 'missing_cached_frame' && item.startMs === 1000), true);
    assert.equal(service.getStatus().counts.evidence, countsAfterPartial.evidence);
    mode = 'fail';
    await expectCode(service.inspectMedia({ mediaId, startMs: 0, endMs: 1500, modalities: ['frames'], fps: 1 }, { imageCapability: 'supported' }), 'MEDIA_EXTRACT_FAILED');
    assert.equal(service.getStatus().counts.evidence, countsAfterPartial.evidence, 'failed extraction adds no evidence');
    assert.equal(service.getStatus().counts.coverage, countsAfterPartial.coverage, 'failed extraction adds no coverage');
    const failedRecord = (await service.listRequests(mediaId))[0];
    assert.equal(failedRecord.status, 'failed');
    assert.equal(failedRecord.coverageUnknown, true);
    assert.equal(failedRecord.errorCode, 'MEDIA_EXTRACT_FAILED');
    assert.equal(failedRecord.delivered, null);
  } finally { await service.close(); cleanupDir(w.dir); }

  const w2 = workspace('dsh-media-inspect-cancel-');
  let observedSignal;
  const hang = makeFakeFrameExtractor({
    respond(input) {
      observedSignal = input.signal;
      return new Promise((_resolve, reject) => {
        const onAbort = () => reject(new MediaError('MEDIA_CANCELLED', 'cancelled during extraction'));
        if (input.signal?.aborted === true) onAbort();
        else input.signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  });
  const service2 = makeService({ dataDir: w2.dataDir, probe: makeFakeProbe(videoProbeResult({ durationMs: 5000 })), frameExtractor: hang });
  try {
    const opened = await service2.openMedia({ path: w2.wav }, auth([w2.wav]));
    const controller = new AbortController();
    const pending = service2.inspectMedia({ mediaId: opened.mediaId, startMs: 0, endMs: 1000, modalities: ['frames'], fps: 1 }, { imageCapability: 'supported', signal: controller.signal });
    await waitUntil(() => observedSignal !== undefined);
    assert.notEqual(observedSignal, undefined);
    controller.abort();
    await expectCode(pending, 'MEDIA_CANCELLED');
    assert.equal(service2.getStatus().counts.evidence, 0);
    assert.equal(service2.getStatus().counts.coverage, 0);
    const record = (await service2.listRequests(opened.mediaId))[0];
    assert.equal(record.status, 'cancelled');
    assert.equal(record.coverageUnknown, true);
    assert.equal(record.errorCode, 'MEDIA_CANCELLED');
  } finally { await service2.close(); cleanupDir(w2.dir); }
});

test('unload aborts an in-flight inspect extraction, waits for cleanup and releases the store', async () => {
  const w = workspace('dsh-media-inspect-unload-');
  let started = false;
  const hang = makeFakeFrameExtractor({
    respond(input) {
      started = true;
      return new Promise((resolve) => {
        const finish = () => resolve({ frames: [], missing: [] });
        if (input.signal?.aborted === true) finish();
        else input.signal?.addEventListener('abort', finish, { once: true });
      });
    },
  });
  const service = makeService({ dataDir: w.dataDir, probe: makeFakeProbe(videoProbeResult({ durationMs: 5000 })), frameExtractor: hang });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const pending = service.inspectMedia({ mediaId: opened.mediaId, startMs: 0, endMs: 1000, modalities: ['frames'], fps: 1 }, { imageCapability: 'supported' });
    pending.catch(() => {});
    await waitUntil(() => started);
    const closed = service.close();
    await closed;
    await expectCode(pending, 'MEDIA_CANCELLED');
    assert.equal(service.getStatus().ready, false);
    assert.equal(service.getStatus().counts.evidence, 0);
    assert.equal(service.getStatus().counts.coverage, 0);
    assert.equal(existsSync(join(w.dataDir, 'cache', 'inspect', 'tmp')), false, 'unload removes the inspect temp work directory');
    assert.equal(existsSync(w.wav), true);
  } finally { cleanupDir(w.dir); }
});

test('audio inspect returns only local transcript/label text, never binary audio or image blocks; no analyzer is a safe text fallback; identical audio reuses evidence', async () => {
  const w = workspace('dsh-media-inspect-audio-');
  const speechCalls = [];
  const speechAnalyzer = makeSpeechAnalyzer({ calls: speechCalls });
  const service = makeService({ dataDir: w.dataDir, probe: makeFakeProbe(audioProbeResult({ durationMs: 1200 })), analyzers: [makeAudioAnalyzer()], speechAnalyzer });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const mediaId = opened.mediaId;
    const first = await service.inspectMedia({ mediaId, startMs: 0, endMs: 600, modalities: ['audio'] }, { imageCapability: 'unsupported' });
    assert.equal(first.ok, true);
    assert.equal(first.status, 'ok');
    assert.equal(speechCalls.length, 1);
    assert.deepEqual(speechCalls[0].window, { startMs: 0, endMs: 600 });
    assert.equal(first.imageDelivery, 'not_requested');
    assert.deepEqual(first.frames, []);
    assert.deepEqual(first.delivered.frames, []);
    assert.deepEqual(first.delivered.modalities, ['audio']);
    assert.equal(first.delivered.fps, null);
    assert.equal(first.analysis.status, 'analyzed');
    assert.equal(first.audio.length >= 1, true);
    const transcript = first.audio.find((item) => item.modality === 'speech' && item.kind === 'transcript');
    assert.ok(transcript);
    assert.equal(transcript.text, 'spoken 0-300');
    assert.equal(transcript.basis, 'observed');
    assert.equal(transcript.provenance.id, 'fake-speech');
    assert.match(transcript.evidenceId, /^evd_/);
    assert.equal(first.audio.every((item) => typeof item.text === 'string' && item.hostImage === undefined), true);
    assert.equal(first.coverageUnknown, false);
    assert.equal(first.planIds.length >= 1, true);
    const plans = await service.listSamplingPlans(mediaId);
    assert.equal(plans.some((plan) => plan.modality === 'audio' && plan.executed === true), true);
    assert.equal(JSON.stringify(first).includes(w.wav), false);
    assert.equal(service.getStatus().counts.evidence >= 1, true);
    const evidenceBeforeSecond = service.getStatus().counts.evidence;
    const second = await service.inspectMedia({ mediaId, startMs: 0, endMs: 600, modalities: ['audio'] }, { imageCapability: 'unsupported' });
    assert.equal(speechCalls.length, 1, 'covered audio range must not be re-transcribed');
    assert.equal(second.reused, true);
    assert.equal(second.reusedFromRequestId, first.requestId);
    assert.equal(second.audio.some((item) => item.modality === 'speech' && item.reused === true), true);
    assert.equal((await service.listRequests(mediaId))[0].reused, true);
    assert.equal(service.getStatus().counts.evidence, evidenceBeforeSecond, 'covered audio reuse adds no new evidence');
  } finally { await service.close(); cleanupDir(w.dir); }

  const w2 = workspace('dsh-media-inspect-audio-fallback-');
  const service2 = makeService({ dataDir: w2.dataDir, probe: makeFakeProbe(audioProbeResult({ durationMs: 1200 })), analyzers: [makeAudioAnalyzer()] });
  try {
    const opened = await service2.openMedia({ path: w2.wav }, auth([w2.wav]));
    const fallback = await service2.inspectMedia({ mediaId: opened.mediaId, startMs: 0, endMs: 500, modalities: ['audio'] }, { imageCapability: 'supported' });
    assert.equal(fallback.ok, true);
    assert.equal(fallback.analysis.status, 'not_configured');
    assert.equal(fallback.coverageUnknown, true);
    assert.equal(fallback.status, 'partial');
    assert.equal(fallback.frames.length, 0);
    assert.equal(fallback.imageDelivery, 'not_requested');
    assert.equal(fallback.delivered.missing.some((item) => item.code === 'audio_not_configured'), true);
    assert.match(fallback.notes.join(' '), /No local speech analyzer is configured/);
    assert.match(fallback.notes.join(' '), /No raw audio was returned or uploaded/);
    assert.equal(fallback.audio.every((item) => ['speech', 'audio_event', 'music'].includes(item.modality) && typeof item.text === 'string'), true);
    assert.equal(JSON.stringify(fallback).includes('base64'), false);
  } finally { await service2.close(); cleanupDir(w2.dir); }
});

test('real ffmpeg/ffprobe extraction: crop then scale a generated small video, persist actual PTS evidence, cache it, and leave no temp files after timeout', async (t) => {
  if (spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status !== 0 || spawnSync('ffprobe', ['-version'], { encoding: 'utf8' }).status !== 0) {
    t.skip('ffprobe/ffmpeg are not available on PATH');
    return;
  }
  const w = workspace('dsh-media-inspect-real-');
  const videoPath = join(w.dir, 'sample-video.mp4');
  const made = spawnSync('ffmpeg', [
    '-hide_banner', '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10:duration=1.6',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=1.6',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', videoPath,
  ], { encoding: 'utf8', windowsHide: true, shell: false });
  assert.equal(made.status, 0, 'ffmpeg should generate the deterministic AV fixture: ' + String(made.stderr).slice(0, 400));
  const service = new MediaService({
    dataDir: w.dataDir, config: { inspectMaxFrames: 4, inspectTimeoutMs: 20_000 },
    dependencies: { clock: makeClock().clock, ids: makeIds(), probe: createFfprobeProbe(), analyzers: [], frameExtractor: createFfmpegFrameExtractor() },
  });
  try {
    const opened = await service.openMedia({ path: videoPath }, auth([videoPath]));
    assert.equal(opened.ok, true);
    assert.equal(opened.streams.some((stream) => stream.kind === 'video'), true);
    assert.equal(opened.streams.some((stream) => stream.kind === 'audio'), true);
    assert.ok(opened.durationMs >= 1400 && opened.durationMs <= 1800, 'got duration ' + opened.durationMs);
    const video = opened.streams.find((stream) => stream.kind === 'video');
    assert.equal(video.width, 320);
    assert.equal(video.height, 180);
    assert.equal(video.timeBase.numerator, 1);
    assert.ok(Number.isSafeInteger(video.startPts));
    const result = await service.inspectMedia({
      mediaId: opened.mediaId, startMs: 300, endMs: 1300, modalities: ['frames'], fps: 2, crop: { x: 40, y: 20, width: 160, height: 90 }, resolution: '80x45',
    }, { imageCapability: 'supported' });
    assert.equal(result.ok, true, JSON.stringify(result.delivered.missing));
    assert.equal(result.status, 'ok');
    assert.equal(result.coverageUnknown, false);
    assert.equal(result.frames.length, 2);
    assert.equal(result.delivered.width, 80);
    assert.equal(result.delivered.height, 45);
    assert.deepEqual(result.delivered.crop, { x: 40, y: 20, width: 160, height: 90 });
    assert.equal(result.delivered.intervals.length, 2);
    let previous = -1;
    for (const frame of result.frames) {
      assert.equal(Number.isSafeInteger(frame.pts), true);
      assert.equal(frame.atMs, mapStreamPtsToCanonicalMs(video, frame.pts));
      assert.ok(frame.atMs >= 300 && frame.atMs < 1300, 'actual frame time must be inside the requested half-open window; got ' + frame.atMs);
      assert.ok(frame.atMs > previous, 'frames are time ordered');
      previous = frame.atMs;
      assert.equal(frame.mediaType, 'image/jpeg');
      assert.equal(frame.width, 80);
      assert.equal(frame.height, 45);
      assert.ok(frame.bytes > 100 && frame.bytes < 2_000_000);
      const image = await service.getInspectFrameImage(opened.mediaId, frame.evidenceId);
      assert.equal(image.mediaType, 'image/jpeg');
      assert.equal(image.bytes, frame.bytes);
      assert.deepEqual(readImageDimensions(image.data, image.mediaType), { width: 80, height: 45 });
      const evidence = await service.getEvidence(frame.evidenceId);
      assert.equal(evidence.timing, 'point');
      assert.equal(evidence.at.ms, frame.atMs);
      assert.equal(evidence.at.pts, frame.pts);
      assert.equal(evidence.analyzer.id, 'ffmpeg-frame-extractor');
      assert.equal(evidence.payload.samplingPlanId, frame.samplingPlanId);
    }
    assert.equal(result.frames[0].atMs < result.frames[1].atMs, true);
    const replay = await service.inspectMedia({
      mediaId: opened.mediaId, startMs: 300, endMs: 1300, modalities: ['frames'], fps: 2, crop: { x: 40, y: 20, width: 160, height: 90 }, resolution: '80x45',
    }, { imageCapability: 'supported' });
    assert.equal(replay.reused, true);
    assert.deepEqual(replay.frames.map((frame) => frame.evidenceId), result.frames.map((frame) => frame.evidenceId));
    assert.equal(replay.frames.every((frame) => frame.reused === true), true);
    const extractor = createFfmpegFrameExtractor();
    const workDir = join(w.dir, 'extract-temp');
    await expectCode(extractor.extract({
      path: videoPath, mediaId: opened.mediaId, contentHash: 'test', stream: video,
      range: { startMs: 300, endMs: 1300 }, fps: 2, targetWidth: 320, targetHeight: 180, crop: null,
      maxFrames: 4, maxTotalPixels: 1_000_000, timeoutMs: 1, workDir,
    }), 'MEDIA_TIMEOUT');
    if (existsSync(workDir)) assert.deepEqual(readdirSync(workDir), [], 'timeout must clean the extractor temp directory');
  } finally { await service.close(); cleanupDir(w.dir); }
});
