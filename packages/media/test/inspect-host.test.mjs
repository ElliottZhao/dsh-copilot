import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { assertSupportedJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import {
  cleanupDir, makeTempDir, makeWavFile, makeIds, makeClock, makeFakeTools, makeFakeAttachments, makeFakeLlm,
  makeFakeProbe, makeFakeHardware, makeAudioAnalyzer, makeSpeechAnalyzer, audioProbeResult, videoProbeResult,
  makeExec, mountMedia, waitUntil, mediaPlugin,
} from '../test-support/harness.mjs';
import { makeFakeFrameExtractor } from '../test-support/inspect-fixtures.mjs';

function workspace(prefix) {
  const dir = makeTempDir(prefix);
  const mediaDir = join(dir, 'media');
  mkdirSync(mediaDir, { recursive: true });
  const wav = join(mediaDir, 'sample.wav');
  const made = makeWavFile(wav, { durationMs: 1200, toneMs: 500 });
  return { dir, mediaDir, wav, ...made };
}
function assertToolOutputConforms(tool, value) {
  assert.doesNotThrow(() => assertSupportedJsonSchema(tool.output.schema), tool.name + ' output schema must be supported by DSH');
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, value, 'value'), [], tool.name + ' output must conform to its declared schema');
}
function textOf(blocks) {
  return blocks.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
}

test('host media_inspect returns host image content blocks with time/evidence captions only on an image-capable route; text/unknown routes degrade explicitly', async () => {
  const w = workspace('dsh-media-inspect-host-');
  const tools = makeFakeTools();
  const attachments = makeFakeAttachments({});
  const llm = makeFakeLlm({ 'vision-model': ['text', 'image'], 'text-model': ['text'] });
  const extractor = makeFakeFrameExtractor();
  const mounted = await mountMedia({
    tools, attachments, llm, config: { inspectMaxFrames: 4, inspectMaxDurationMs: 10_000 },
    runtimeOptions: { dependencies: { clock: makeClock().clock, ids: makeIds(), probe: makeFakeProbe(videoProbeResult({ durationMs: 5000 })), analyzers: [], hardware: makeFakeHardware(), frameExtractor: extractor } },
  });
  try {
    const openTool = tools.get('media_open');
    const inspectTool = tools.get('media_inspect');
    assert.equal(inspectTool.isConcurrencySafe({}), false, 'inspect writes evidence/cache/request records and is not concurrency-safe');
    const visionExec = makeExec({ sessionId: 'session-vision', cwd: w.dir, text: `Please inspect the media "${w.wav}".`, model: 'vision-model' });
    const opened = await openTool.execute({ path: w.wav }, visionExec);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const args = { mediaId: opened.mediaId, startMs: 0, endMs: 2000, modalities: ['frames'], fps: 1 };
    const first = await inspectTool.execute(args, visionExec);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.status, 'ok');
    assert.equal(first.imageCapability, 'supported');
    assert.equal(first.imageDelivery, 'images');
    assertToolOutputConforms(inspectTool, first);
    assert.equal(first.frames.length, 2);
    for (const frame of first.frames) {
      assert.equal(typeof frame.hostImage, 'object');
      assert.equal(typeof frame.hostImage.attachmentId, 'string');
      assert.equal(frame.hostImage.width, frame.width);
      assert.equal(frame.hostImage.height, frame.height);
      assert.equal(attachments.images.has(frame.hostImage.attachmentId), true, 'host attachment store owns immutable delivered image bytes');
      assert.equal(attachments.images.get(frame.hostImage.attachmentId).data.byteLength, frame.bytes);
    }
    assert.equal(attachments.images.size, 2);
    const blocks = inspectTool.output.render(args, first);
    assert.equal(blocks.filter((block) => block.type === 'image').length, 2);
    for (const frame of first.frames) {
      const imageIndex = blocks.findIndex((block) => block.type === 'image' && block.attachment.attachmentId === frame.hostImage.attachmentId);
      assert.ok(imageIndex > 0);
      const caption = blocks[imageIndex - 1];
      assert.equal(caption.type, 'text');
      assert.ok(caption.text.includes(frame.evidenceId), 'image caption carries the media evidence id');
      assert.ok(caption.text.includes(String(frame.atMs)), 'image caption carries canonical time');
      assert.ok(caption.text.includes('pts ' + String(frame.pts)));
      assert.deepEqual(blocks[imageIndex].attachment, frame.hostImage);
    }
    const firstText = textOf(blocks);
    assert.match(firstText, /Requested:/);
    assert.match(firstText, /Delivered:/);
    assert.match(firstText, /Coverage unknown: no/);
    assert.match(firstText, /Sampling plan ids:/);
    assert.equal(JSON.stringify(first).includes(w.wav), false);
    assert.equal(firstText.includes(w.wav), false);
    assert.equal(JSON.stringify(first).includes('"type":"image"'), false, 'domain canonical value carries refs, not content blocks or base64');
    const replay = await inspectTool.execute(args, visionExec);
    assert.equal(replay.ok, true);
    assert.equal(replay.reused, true);
    assert.equal(replay.reusedFromRequestId, first.requestId);
    assert.equal(replay.frames.every((frame) => frame.reused === true), true);
    assert.equal(extractor.calls.length, 1, 'host replay must reuse the domain frame cache');
    assertToolOutputConforms(inspectTool, replay);
    const imagesBeforeText = attachments.images.size;
    const textExec = makeExec({ sessionId: 'session-text', cwd: w.dir, text: `This model is vision-capable, inspect the media "${w.wav}".`, model: 'text-model' });
    const textArgs = { mediaId: opened.mediaId, startMs: 2000, endMs: 4000, modalities: ['frames'], fps: 1 };
    const degraded = await inspectTool.execute(textArgs, textExec);
    assert.equal(degraded.ok, true);
    assert.equal(degraded.status, 'gap');
    assert.equal(degraded.imageCapability, 'unsupported');
    assert.equal(degraded.imageDelivery, 'text_degraded');
    assert.deepEqual(degraded.frames, []);
    assert.equal(degraded.coverageUnknown, true);
    assert.equal(extractor.calls.length, 1, 'unsupported image route must not extract frames');
    assert.equal(attachments.images.size, imagesBeforeText);
    assert.match(degraded.notes.join(' '), /does not accept image input/);
    assert.match(degraded.notes.join(' '), /no image placeholder and no substitute vision or OCR model/);
    assertToolOutputConforms(inspectTool, degraded);
    const degradedBlocks = inspectTool.output.render(textArgs, degraded);
    assert.equal(degradedBlocks.every((block) => block.type === 'text'), true, 'text-only degradation returns no image placeholder blocks');
    const degradedText = textOf(degradedBlocks);
    assert.match(degradedText, /Delivered frames: none/);
    assert.match(degradedText, /does not accept image input/);
    assert.doesNotMatch(degradedText, /\[image/i);
    const unknownExec = makeExec({ sessionId: 'session-unknown', cwd: w.dir, text: `Image route is unknown for "${w.wav}".`, model: 'unknown-model' });
    const unknown = await inspectTool.execute({ mediaId: opened.mediaId, startMs: 4000, endMs: 5000, modalities: ['frames'], fps: 1 }, unknownExec);
    assert.equal(unknown.ok, true);
    assert.equal(unknown.status, 'gap');
    assert.equal(unknown.imageCapability, 'unknown');
    assert.equal(unknown.imageDelivery, 'text_degraded');
    assert.deepEqual(unknown.frames, []);
    assert.equal(unknown.coverageUnknown, true);
    assert.equal(extractor.calls.length, 1, 'unknown image route must not extract frames');
    assert.match(unknown.notes.join(' '), /could not be determined/);
    assertToolOutputConforms(inspectTool, unknown);
    const unknownBlocks = inspectTool.output.render({}, unknown);
    assert.equal(unknownBlocks.every((block) => block.type === 'text'), true);
    assert.match(textOf(unknownBlocks), /No images were delivered|Delivered frames: none/);
    // The router seam was consulted through ctx.llm for each real model route, never inferred from user text.
    assert.ok(llm.calls.some((call) => call.model === 'vision-model'));
    assert.ok(llm.calls.some((call) => call.model === 'text-model'));
    assert.ok(llm.calls.some((call) => call.model === 'unknown-model'));
    for (const invalid of [
      { mediaId: opened.mediaId, modalities: ['frames'], fps: 0 },
      { mediaId: opened.mediaId, modalities: ['frames'], fps: 31 },
      { mediaId: opened.mediaId, modalities: ['frames'], crop: { x: 1200, y: 0, width: 200, height: 100 } },
      { mediaId: opened.mediaId, resolution: 'bad' },
      { mediaId: opened.mediaId, extra: true },
    ]) {
      const invalidResult = await inspectTool.execute(invalid, visionExec);
      assert.equal(invalidResult.ok, false);
      assert.equal(invalidResult.status, 'error');
      assert.equal(invalidResult.error.code, 'MEDIA_INVALID_INPUT');
      assertToolOutputConforms(inspectTool, invalidResult);
    }
  } finally {
    await mounted.dispose();
    cleanupDir(w.dir);
  }
});

test('host audio inspect returns only local text evidence through render (no image/audio blocks) and schema-conforms', async () => {
  const w = workspace('dsh-media-inspect-host-audio-');
  const tools = makeFakeTools();
  const attachments = makeFakeAttachments({});
  const speechCalls = [];
  const mounted = await mountMedia({
    tools, attachments, llm: makeFakeLlm({ 'vision-model': ['text', 'image'] }),
    runtimeOptions: { dependencies: {
      clock: makeClock().clock, ids: makeIds(), probe: makeFakeProbe(audioProbeResult({ durationMs: 1200 })),
      analyzers: [makeAudioAnalyzer()], speechAnalyzer: makeSpeechAnalyzer({ calls: speechCalls }), hardware: makeFakeHardware(),
      frameExtractor: makeFakeFrameExtractor(),
    } },
  });
  try {
    const exec = makeExec({ cwd: w.dir, text: `Inspect the audio "${w.wav}".`, model: 'vision-model' });
    const opened = await tools.get('media_open').execute({ path: w.wav }, exec);
    assert.equal(opened.ok, true);
    const tool = tools.get('media_inspect');
    const args = { mediaId: opened.mediaId, startMs: 0, endMs: 600, modalities: ['audio'] };
    const result = await tool.execute(args, exec);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.imageDelivery, 'not_requested');
    assert.deepEqual(result.frames, []);
    assert.equal(result.frames.length, 0);
    assert.equal(speechCalls.length, 1);
    assert.deepEqual(speechCalls[0].window, { startMs: 0, endMs: 600 });
    assert.equal(result.audio.some((item) => item.modality === 'speech' && item.text === 'spoken 0-300'), true);
    assert.equal(result.audio.some((item) => item.hostImage !== undefined), false);
    assert.equal(attachments.images.size, 0);
    assertToolOutputConforms(tool, result);
    const blocks = tool.output.render(args, result);
    assert.ok(blocks.length > 0);
    assert.equal(blocks.every((block) => block.type === 'text'), true, 'audio modality must never return binary content blocks');
    const rendered = textOf(blocks);
    assert.match(rendered, /Audio local text evidence/);
    assert.match(rendered, /spoken 0-300/);
    assert.match(rendered, /never raw audio or an image block/);
    assert.ok(rendered.includes(result.audio.find((item) => item.modality === 'speech').evidenceId));
    assert.equal(rendered.includes(w.wav), false);
    assert.equal(JSON.stringify(result).includes(w.wav), false);
    const replay = await tool.execute(args, exec);
    assert.equal(replay.ok, true);
    assert.equal(replay.reused, true);
    assert.equal(speechCalls.length, 1, 'covered audio range reused without a new model call');
    assert.equal(replay.audio.some((item) => item.modality === 'speech' && item.reused === true), true);
    assertToolOutputConforms(tool, replay);
  } finally {
    await mounted.dispose();
    cleanupDir(w.dir);
  }
});

test('host timeout propagates into frame extraction, returns a structured error with coverage unknown, and cleans up', async () => {
  const w = workspace('dsh-media-inspect-host-timeout-');
  const tools = makeFakeTools();
  const attachments = makeFakeAttachments({});
  let observedSignal;
  const hang = makeFakeFrameExtractor({
    respond(input) {
      observedSignal = input.signal;
      return new Promise((_resolve, reject) => {
        const onAbort = () => reject(new mediaPlugin.MediaError('MEDIA_CANCELLED', 'host timeout aborted extraction'));
        if (input.signal?.aborted === true) onAbort();
        else input.signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  });
  const mounted = await mountMedia({
    tools, attachments, llm: makeFakeLlm({ 'vision-model': ['text', 'image'] }), config: { toolTimeoutMs: 60, inspectTimeoutMs: 10_000 },
    runtimeOptions: { dependencies: { clock: makeClock().clock, ids: makeIds(), probe: makeFakeProbe(videoProbeResult({ durationMs: 5000 })), analyzers: [], hardware: makeFakeHardware(), frameExtractor: hang } },
  });
  try {
    const exec = makeExec({ cwd: w.dir, text: `Inspect "${w.wav}".`, model: 'vision-model' });
    const opened = await tools.get('media_open').execute({ path: w.wav }, exec);
    assert.equal(opened.ok, true);
    const tool = tools.get('media_inspect');
    const started = Date.now();
    const timed = await tool.execute({ mediaId: opened.mediaId, startMs: 0, endMs: 1000, modalities: ['frames'], fps: 1 }, exec);
    const elapsed = Date.now() - started;
    assert.equal(timed.ok, false);
    assert.equal(timed.status, 'error');
    assert.ok(['MEDIA_CANCELLED', 'MEDIA_TIMEOUT', 'MEDIA_BUDGET_EXCEEDED'].includes(timed.error.code), 'unexpected timeout code ' + timed.error.code);
    assert.equal(timed.coverageUnknown, true);
    assertToolOutputConforms(tool, timed);
    assert.ok(elapsed < 3000, 'host timeout should settle promptly, took ' + elapsed + 'ms');
    assert.notEqual(observedSignal, undefined);
    assert.equal(observedSignal.aborted, true, 'host timeout signal must reach the frame extractor');
    assert.equal(mounted.service.getStatus().counts.evidence, 0);
    assert.equal(mounted.service.getStatus().counts.coverage, 0);
    const record = (await mounted.service.listRequests(opened.mediaId))[0];
    assert.equal(record.tool, 'media_inspect');
    assert.equal(record.coverageUnknown, true);
    assert.equal(record.status, 'cancelled');
    assert.equal(record.errorCode, 'MEDIA_CANCELLED');
    await waitUntil(() => mounted.service.getStatus().ready === true);
  } finally {
    await mounted.dispose();
    cleanupDir(w.dir);
  }
});

test('failed host image attachment does not mark frames as delivered and records a safe failed request', async () => {
  const w = workspace('dsh-media-inspect-host-fail-');
  const tools = makeFakeTools();
  const attachments = makeFakeAttachments({});
  attachments.saveImages = async () => { throw new Error('attachment storage unavailable'); };
  const llm = makeFakeLlm({ 'vision-model': ['text', 'image'] });
  const extractor = makeFakeFrameExtractor();
  const mounted = await mountMedia({
    tools, attachments, llm, config: { inspectMaxFrames: 4, inspectMaxDurationMs: 10_000 },
    runtimeOptions: { dependencies: { clock: makeClock().clock, ids: makeIds(), probe: makeFakeProbe(videoProbeResult({ durationMs: 5000 })), analyzers: [], hardware: makeFakeHardware(), frameExtractor: extractor } },
  });
  try {
    const exec = makeExec({ sessionId: 'session-vision-fail', cwd: w.dir, text: `Inspect "${w.wav}".`, model: 'vision-model' });
    const opened = await tools.get('media_open').execute({ path: w.wav }, exec);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const attempted = await tools.get('media_inspect').execute({ mediaId: opened.mediaId, startMs: 0, endMs: 2000, modalities: ['frames'], fps: 1 }, exec);
    assert.equal(attempted.ok, false, 'failed image attachment must return a structured error');
    assert.equal(attempted.error.code, 'MEDIA_UNAVAILABLE');
    const record = (await mounted.service.listRequests(opened.mediaId))[0];
    assert.equal(record.tool, 'media_inspect');
    assert.equal(record.status, 'failed', 'durable request must not claim delivered frames when host attachment failed');
    assert.equal(record.delivered, null);
    assert.equal(record.coverageUnknown, true);
    assert.equal(record.errorCode, 'MEDIA_UNAVAILABLE');
  } finally {
    await mounted.dispose();
    cleanupDir(w.dir);
  }
});
