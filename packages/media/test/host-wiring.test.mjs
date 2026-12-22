import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { assertSupportedJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import * as mediaPlugin from '../dist/index.js';
import {
  cleanupDir, withEnv, makeTempDir, makeWavFile, makeIds, makeClock, makeFakeTools, makeFakeAttachments, makeFakeLlm,
  makeFakeProbe, makeFakeHardware, makeAudioAnalyzer, makeShotAnalyzer, makeHeavyAnalyzer, makeSpeechAnalyzer, audioProbeResult, videoProbeResult,
  makeSessionEvents, makeExec, mountMedia, listSqliteFiles,
} from '../test-support/harness.mjs';

function assertToolOutputConforms(tool, value) {
  assert.doesNotThrow(() => assertSupportedJsonSchema(tool.output.schema), `${tool.name} output schema must be supported by DSH`);
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, value, 'value'), [], `${tool.name} output must conform to its declared schema`);
}

function workspaceWithWav(prefix = 'dsh-media-host-') {
  const dir = makeTempDir(prefix);
  const mediaDir = join(dir, 'media');
  mkdirSync(mediaDir, { recursive: true });
  const wav = join(mediaDir, 'sample.wav');
  const made = makeWavFile(wav, { durationMs: 1200, toneMs: 500 });
  return { dir, mediaDir, wav, ...made };
}

function renderText(tool, value, args = {}) {
  const blocks = tool.output.render(args, value);
  assert.equal(Array.isArray(blocks), true);
  assert.ok(blocks.length > 0);
  for (const block of blocks) { assert.equal(block.type, 'text'); assert.equal(typeof block.text, 'string'); }
  return blocks.map((block) => block.text).join('\n');
}

function wrapPlugin(runtimeOptions) {
  return {
    name: 'dsh-copilot-media-test-wrapper',
    apply(pluginCtx, pluginConfig) { return mediaPlugin.apply(pluginCtx, pluginConfig, runtimeOptions); },
  };
}

test('plugin boots without optional host services: ctx.copilotMedia, one SQLite file under DSH_HOME, degrades, cleans up', async () => {
  const home = makeTempDir('dsh-media-home-');
  const restore = withEnv(home);
  try {
    const ctx = new Context();
    const fiber = ctx.plugin(mediaPlugin, {});
    await fiber;
    const service = ctx.get('copilotMedia');
    assert.ok(service, 'ctx.copilotMedia must be provided');
    const status = service.getStatus();
    assert.equal(status.contractVersion, 1);
    assert.equal(status.ready, true);
    assert.equal(status.schemaVersion, 4);
    assert.equal(status.features.toolsRegistered, false);
    assert.deepEqual(status.features, { toolsRegistered: false, open: true, overview: true, search: true, read: true, inspect: false, heavyAnalysis: false, runtimeManagement: true, speech: false, tags: false });
    for (const reason of ['missing-service:tools', 'missing-service:attachments', 'missing-service:llm']) assert.equal(status.degraded.includes(reason), true, `expected degraded ${reason}`);
    assert.equal(status.storage.singleFile, true);
    assert.equal(status.storage.journalMode, 'wal');
    assert.equal(status.storage.backend, 'node:sqlite');
    assert.equal(status.counts.assets, 0);
    const dataDir = join(home, 'data', 'dsh-copilot-media');
    assert.equal(existsSync(join(dataDir, 'media.sqlite')), true);
    assert.deepEqual(listSqliteFiles(dataDir), ['media.sqlite']);
    assert.equal(JSON.stringify(status).includes(dataDir), false, 'status must not leak the absolute data directory');
    assert.equal(JSON.stringify(status).includes(home), false);
    assert.equal(existsSync(join(home, 'data', 'dsh-copilot-memory')), false, 'media must never create or use the memory ledger directory');
    assert.ok(readdirSync(dataDir).every((file) => file.startsWith('media.sqlite')), 'no second database or copied media may exist');
    await fiber.dispose();
    assert.equal(ctx.get('copilotMedia'), undefined);
    // The SQLite handle is closed on unload: removing its directory succeeds immediately on Windows.
    rmSync(dataDir, { recursive: true, force: true });
    assert.equal(existsSync(dataDir), false);
  } finally {
    restore();
    cleanupDir(home);
  }
});

test('registers exactly the five media tools with supported schemas, writes only via open, and unloads/hot-reloads cleanly', async () => {
  const home = makeTempDir('dsh-media-home-');
  const restore = withEnv(home);
  try {
    const tools = makeFakeTools();
    const attachments = makeFakeAttachments({});
    const llm = makeFakeLlm();
    const hardware = makeFakeHardware();
    const probe = makeFakeProbe(audioProbeResult());
    const dataDir = join(home, 'data', 'dsh-copilot-media');
    const runtimeOptions = { dataDir, dependencies: { clock: makeClock().clock, ids: makeIds(), probe, analyzers: [makeAudioAnalyzer()], hardware } };
    const ctx = new Context();
    ctx.provide('tools', tools);
    ctx.provide('attachments', attachments);
    ctx.provide('llm', llm);
    const fiber1 = ctx.plugin(wrapPlugin(runtimeOptions), {});
    await fiber1;
    let service = ctx.get('copilotMedia');
    assert.ok(service);
    assert.deepEqual([...tools.tools.keys()].sort(), ['media_inspect', 'media_open', 'media_overview', 'media_read', 'media_search']);
    assert.equal([...tools.tools.keys()].filter((name) => name.startsWith('media_')).length, 5, 'no sixth media tool may exist');
    for (const tool of tools.getAll()) {
      assert.equal(tool.host, 'independent');
      assert.equal(typeof tool.description, 'string');
      assert.ok(tool.description.length > 20 && tool.description.length < 400);
      assert.equal(tool.parameters.type, 'object');
      assert.equal(tool.parameters.additionalProperties, false);
      assert.equal(typeof tool.output.render, 'function');
      assert.doesNotThrow(() => assertSupportedJsonSchema(tool.output.schema), `${tool.name} output schema must be in the DSH subset`);
    }
    assert.equal(tools.get('media_open').isConcurrencySafe({}), false);
    assert.equal(tools.get('media_overview').isConcurrencySafe({}), false);
    assert.equal(tools.get('media_search').isConcurrencySafe({}), true);
    assert.equal(tools.get('media_read').isConcurrencySafe({}), false);
    assert.equal(tools.get('media_inspect').isConcurrencySafe({}), true);
    assert.doesNotMatch(tools.get('media_search').description, /NOT IMPLEMENTED/);
    assert.match(tools.get('media_inspect').description, /NOT IMPLEMENTED/);
    assert.doesNotMatch(tools.get('media_read').description, /NOT IMPLEMENTED/);
    const status = service.getStatus();
    assert.equal(status.features.toolsRegistered, true);
    assert.deepEqual(status.degraded, []);
    // Renderers are total even for unexpected values.
    for (const tool of tools.getAll()) {
      const blocks = tool.output.render({}, { unexpected: true });
      assert.ok(Array.isArray(blocks) && blocks.length > 0);
      assert.equal(blocks[0].type, 'text');
      tool.output.render({}, null);
    }
    await fiber1.dispose();
    assert.equal(tools.tools.size, 0, 'all tool registrations must be disposers owned by the plugin fiber');
    assert.equal(ctx.get('copilotMedia'), undefined);

    const fiber2 = ctx.plugin(wrapPlugin(runtimeOptions), {});
    await fiber2;
    service = ctx.get('copilotMedia');
    assert.ok(service, 'hot reload provides a fresh service');
    assert.equal(tools.tools.size, 5);
    assert.deepEqual([...tools.tools.keys()].sort(), ['media_inspect', 'media_open', 'media_overview', 'media_read', 'media_search']);
    assert.equal(service.getStatus().features.toolsRegistered, true);
    await fiber2.dispose();
    assert.equal(tools.tools.size, 0);
    assert.equal(ctx.get('copilotMedia'), undefined);
    // Database handle was released by both loads.
    rmSync(dataDir, { recursive: true, force: true });
  } finally {
    restore();
    cleanupDir(home);
  }
});

test('host wiring authorizes current-turn user paths/attachments, maps tools to MediaService, and renders time + evidence ids', async () => {
  const w = workspaceWithWav();
  const fabricated = join(w.mediaDir, 'not-granted.wav');
  makeWavFile(fabricated, { durationMs: 300, toneMs: 100 });
  const calls = { audio: [], shots: [], heavy: [] };
  const probe = makeFakeProbe(videoProbeResult({ durationMs: 5000 }));
  const llm = makeFakeLlm({ 'fake-vision': ['text', 'image'], 'fake-text': ['text'] });
  const hardware = makeFakeHardware();
  const mounted = await mountMedia({
    tools: makeFakeTools(), attachments: makeFakeAttachments({ 'att-1': w.wav }), llm,
    config: { overviewDefaultItems: 3, overviewMaxItems: 5 },
    runtimeOptions: { dependencies: {
      clock: makeClock().clock, ids: makeIds(), probe, hardware,
      analyzers: [makeAudioAnalyzer({ calls: calls.audio, coversUntilMs: 4000 }), makeShotAnalyzer({ calls: calls.shots }), makeHeavyAnalyzer(calls.heavy)],
    } },
  });
  try {
    const tools = mounted.ctx.get('tools');
    const openTool = tools.get('media_open');
    const overviewTool = tools.get('media_overview');
    const exec = makeExec({ cwd: w.dir, text: `Please inspect the media at "${w.wav}" and then give me an overview.`, model: 'fake-vision' });
    const opened = await openTool.execute({ path: w.wav }, exec);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.equal(opened.status, 'opened');
    assert.equal(opened.contractVersion, 1);
    assert.match(opened.mediaId, /^med_/);
    assert.equal(opened.source.kind, 'local_path');
    assertToolOutputConforms(openTool, opened);
    const openText = renderText(openTool, opened, { path: w.wav });
    assert.match(openText, new RegExp(opened.mediaId));
    assert.match(openText, /timebase 1\/90000/);
    assert.match(openText, /VFR/);
    assert.match(openText, /never runs speech recognition/i);
    assert.equal(JSON.stringify(opened).includes(w.wav), false);
    assert.equal(openText.includes(w.wav), false, 'rendered media_open text must not contain the raw path');
    assert.equal(JSON.stringify(opened).includes(w.dir), false);
    // Host model-routing seam resolved the current session route through ctx.llm.
    assert.deepEqual(llm.calls[0], { provider: 'fake-provider', model: 'fake-vision', aborted: false });
    assert.equal(calls.heavy.length, 0, 'media_open must never run heavy analyzers');
    // media_overview: bounded structural items with time + evidence id and honest coverage/unanalyzed marks.
    const overview = await overviewTool.execute({ mediaId: opened.mediaId }, exec);
    assert.equal(overview.ok, true);
    assert.equal(overview.status, 'ok');
    assertToolOutputConforms(overviewTool, overview);
    assert.equal(overview.structural.total, 4);
    assert.equal(overview.structural.returned, 3);
    assert.equal(overview.structural.truncated, true);
    const overviewText = renderText(overviewTool, overview, { mediaId: opened.mediaId });
    for (const item of overview.structural.items) {
      assert.match(overviewText, new RegExp(item.evidenceId));
      const when = item.timing === 'interval' ? `${item.interval.startMs}` : `${item.at.ms}ms`;
      assert.ok(overviewText.includes(when), `rendered overview must include the item time ${when}`);
    }
    assert.match(overviewText, /Truncated: 4 matching items exist; only 3 returned/);
    assert.match(overviewText, /unknown, not empty/i);
    assert.match(overviewText, /Unanalyzed streams \(1\)/);
    assert.match(overviewText, /subrip/);
    assert.match(overviewText, /Semantic labels: not_available/);
    assert.match(overviewText, /not evidence that none exists/);
    assert.equal(overviewText.includes(w.wav), false);
    assert.equal(JSON.stringify(overview).includes(w.wav), false);
    assert.equal(calls.heavy.length, 0, 'media_overview must never run heavy analyzers');
    // Full view with the service-config maximum (5).
    const full = await overviewTool.execute({ mediaId: opened.mediaId, limit: 5, startMs: 0, endMs: 5000 }, exec);
    assert.equal(full.ok, true);
    assert.equal(full.structural.returned, 4);
    assert.equal(full.structural.truncated, false);
    assertToolOutputConforms(overviewTool, full);
    const ranged = await overviewTool.execute({ mediaId: opened.mediaId, startMs: 2500, endMs: 3000 }, exec);
    assert.equal(ranged.ok, true);
    assert.equal(ranged.structural.total, 1);
    assert.deepEqual(ranged.structural.items[0].interval, { startMs: 2000, endMs: 4000 }, 'range filtering selects overlapping evidence without rewriting its observed interval');
    assertToolOutputConforms(overviewTool, ranged);
    // media_search is implemented over the derived lexical index; media_inspect remains an honest registered stub.
    {
      const tool = tools.get('media_inspect');
      const args = { mediaId: opened.mediaId, startMs: 0, endMs: 1000, modalities: ['frames'], fps: 1 };
      const before = mounted.service.getStatus().counts;
      const result = await tool.execute(args, exec);
      assert.equal(result.ok, false);
      assert.equal(result.status, 'unimplemented');
      assert.equal(result.error.code, 'MEDIA_NOT_IMPLEMENTED');
      assertToolOutputConforms(tool, result);
      assert.match(renderText(tool, result, args), /not implemented in this build/i);
      assert.deepEqual(mounted.service.getStatus().counts, before);
    }
    {
      const tool = tools.get('media_search');
      const args = { mediaId: opened.mediaId, query: 'hello' };
      const before = mounted.service.getStatus().counts;
      const result = await tool.execute(args, exec);
      assert.equal(result.ok, true);
      assert.equal(result.tool, 'media_search');
      assert.equal(result.status, 'no_hits');
      assert.equal(result.returned, 0);
      assert.equal(result.coverage.complete, false);
      assert.ok(result.coverage.gaps.length > 0);
      assert.match(result.coverageStatement, /No hits in indexed scope/);
      assertToolOutputConforms(tool, result);
      assert.match(renderText(tool, result, args), /No hits in indexed scope/);
      assert.deepEqual(mounted.service.getStatus().counts, before, 'first search may build a derived index but never authoritative rows');
    }
    // media_read is implemented: it delivers time-sorted rows and records normalized requested/delivered.
    const readBefore = mounted.service.getStatus().counts;
    const readResult = await tools.get('media_read').execute({ mediaId: opened.mediaId, startMs: 0, endMs: 1000 }, exec);
    assert.equal(readResult.ok, true);
    assert.equal(readResult.tool, 'media_read');
    assert.ok(readResult.items.length > 0);
    assert.equal(readResult.items.every((item) => item.evidenceId && typeof item.text === 'string' && item.provenance.id), true);
    assertToolOutputConforms(tools.get('media_read'), readResult);
    const readText = renderText(tools.get('media_read'), readResult, { mediaId: opened.mediaId, startMs: 0, endMs: 1000 });
    for (const item of readResult.items) assert.ok(readText.includes(item.evidenceId));
    assert.match(readText, /coverage/i);
    assert.equal(mounted.service.getStatus().counts.requests, readBefore.requests + 1);
    assert.equal(mounted.service.getStatus().counts.evidence, readBefore.evidence);
    const readAgain = await tools.get('media_read').execute({ mediaId: opened.mediaId, startMs: 0, endMs: 1000 }, exec);
    assert.equal(readAgain.reused, true);
    assertToolOutputConforms(tools.get('media_read'), readAgain);
    // Invalid arguments become structured tool errors (never uncaught).
    const invalidUnknown = await openTool.execute({ path: w.wav, extra: true }, exec);
    assert.equal(invalidUnknown.status, 'error');
    assert.equal(invalidUnknown.error.code, 'MEDIA_INVALID_INPUT');
    assertToolOutputConforms(openTool, invalidUnknown);
    const invalidNone = await openTool.execute({}, exec);
    assert.equal(invalidNone.error.code, 'MEDIA_INVALID_INPUT');
    assertToolOutputConforms(openTool, invalidNone);
    const invalidOverviewLimit = await overviewTool.execute({ mediaId: opened.mediaId, limit: 6 }, exec);
    assert.equal(invalidOverviewLimit.error.code, 'MEDIA_INVALID_INPUT');
    assertToolOutputConforms(overviewTool, invalidOverviewLimit);
    const missing = await overviewTool.execute({ mediaId: 'med_missing' }, exec);
    assert.equal(missing.status, 'error');
    assert.equal(missing.error.code, 'MEDIA_NOT_FOUND');
    assertToolOutputConforms(overviewTool, missing);
    // A real file not given by the user in this turn is refused with a safe, content-free error.
    const probeCountBefore = probe.calls.length;
    const unauthorized = await openTool.execute({ path: fabricated }, exec);
    assert.equal(unauthorized.status, 'error');
    assert.equal(unauthorized.error.code, 'MEDIA_SOURCE_UNAUTHORIZED');
    assert.equal(JSON.stringify(unauthorized).includes(fabricated), false);
    assert.equal(renderText(openTool, unauthorized).includes(fabricated), false);
    assertToolOutputConforms(openTool, unauthorized);
    assert.equal(probe.calls.length, probeCountBefore, 'unauthorized paths must not be probed');
    // Attachment authorization from a DSH file block resolved through ctx.attachments.fileHostPath.
    const execAttachment = makeExec({ sessionId: 'session-att', cwd: w.dir, text: 'Use the attached audio.', files: [{ attachmentId: 'att-1', name: 'sample.wav', bytes: w.bytes }], model: 'fake-text' });
    const byAttachment = await openTool.execute({ attachmentId: 'att-1' }, execAttachment);
    assert.equal(byAttachment.ok, true, JSON.stringify(byAttachment));
    assert.equal(byAttachment.source.kind, 'dsh_attachment');
    assert.equal(byAttachment.mediaId, opened.mediaId);
    assert.equal(byAttachment.status, 'existing');
    assertToolOutputConforms(openTool, byAttachment);
    const badAttachment = await openTool.execute({ attachmentId: 'att-not-granted' }, execAttachment);
    assert.equal(badAttachment.error.code, 'MEDIA_SOURCE_UNAUTHORIZED');
    assert.equal(JSON.stringify(badAttachment).includes(w.wav), false);
    // A path from a previous turn is not authorization for this turn.
    const execPrevious = makeExec({ sessionId: 'session-prev', cwd: w.dir, previousText: `Earlier I mentioned "${w.wav}".`, text: 'Now summarize it without giving a new source.' });
    const previous = await openTool.execute({ path: w.wav }, execPrevious);
    assert.equal(previous.status, 'error');
    assert.equal(previous.error.code, 'MEDIA_SOURCE_UNAUTHORIZED');
    // Unquoted absolute path in the current user message is also recognized.
    const execUnquoted = makeExec({ sessionId: 'session-unquoted', cwd: w.dir, text: `Please open ${w.wav} for me.` });
    const unquoted = await openTool.execute({ path: w.wav }, execUnquoted);
    assert.equal(unquoted.ok, true, JSON.stringify(unquoted));
    assertToolOutputConforms(openTool, unquoted);
    // Tool invocation without any live session cannot authorize anything.
    const sessionless = await openTool.execute({ path: w.wav }, { signal: new AbortController().signal });
    assert.equal(sessionless.status, 'error');
    assert.equal(sessionless.error.code, 'MEDIA_SOURCE_UNAUTHORIZED');
    assert.equal(calls.heavy.length, 0);
  } finally {
    await mounted.dispose();
    cleanupDir(w.dir);
  }
});

test('tool timeout and caller cancellation surface as structured errors, leave no partial asset and do not hang', async () => {
  const w = workspaceWithWav();
  const neverProbe = {
    async probe(request) {
      return await new Promise((resolve, reject) => {
        const onAbort = () => reject(new mediaPlugin.MediaError('MEDIA_CANCELLED', 'cancelled while probing'));
        if (request.signal?.aborted) onAbort();
        else request.signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
  const mounted = await mountMedia({
    tools: makeFakeTools(), attachments: makeFakeAttachments({}), llm: makeFakeLlm(),
    config: { toolTimeoutMs: 60, probeTimeoutMs: 5000 },
    runtimeOptions: { dependencies: { clock: makeClock().clock, ids: makeIds(), probe: neverProbe, analyzers: [makeAudioAnalyzer()], hardware: makeFakeHardware() } },
  });
  try {
    const tools = mounted.ctx.get('tools');
    const openTool = tools.get('media_open');
    const exec = makeExec({ cwd: w.dir, text: `Open "${w.wav}".` });
    const started = Date.now();
    const timedOut = await openTool.execute({ path: w.wav }, exec);
    const elapsed = Date.now() - started;
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.status, 'error');
    assert.ok(['MEDIA_CANCELLED', 'MEDIA_TIMEOUT', 'MEDIA_BUDGET_EXCEEDED'].includes(timedOut.error.code), `unexpected timeout code ${timedOut.error.code}`);
    assertToolOutputConforms(openTool, timedOut);
    assert.ok(elapsed < 3000, `tool timeout should settle promptly, took ${elapsed}ms`);
    assert.equal(mounted.service.getStatus().counts.assets, 0, 'timed out open must not leave a partial asset');
    const controller = new AbortController();
    const abortedExec = makeExec({ cwd: w.dir, text: `Open "${w.wav}".`, signal: controller.signal });
    controller.abort();
    const cancelled = await openTool.execute({ path: w.wav }, abortedExec);
    assert.equal(cancelled.status, 'error');
    assert.ok(['MEDIA_CANCELLED', 'MEDIA_BUDGET_EXCEEDED'].includes(cancelled.error.code));
    assertToolOutputConforms(openTool, cancelled);
    assert.equal(mounted.service.getStatus().counts.assets, 0);
  } finally {
    await mounted.dispose();
    cleanupDir(w.dir);
  }
});

test('Settings RPC is read-only: real hardware from the injected probe, model not-ready state, strict parameter rejection, no paths', async () => {
  const w = workspaceWithWav();
  const hardware = makeFakeHardware();
  const mounted = await mountMedia({
    tools: makeFakeTools(), attachments: makeFakeAttachments({}), llm: makeFakeLlm(),
    runtimeOptions: { dependencies: { clock: makeClock().clock, ids: makeIds(), probe: makeFakeProbe(audioProbeResult()), analyzers: [makeAudioAnalyzer()], hardware } },
  });
  try {
    const service = mounted.service;
    const before = service.getStatus().counts;
    const status = await service.status();
    assert.equal(status.contractVersion, 1);
    assert.equal(status.schemaVersion, 4);
    assert.equal(status.ready, true);
    assert.equal(status.models.state, 'not_ready');
    assert.equal(status.models.activeModel, null);
    assert.deepEqual(status.models.installedModels, []);
    assert.match(status.models.message, /No verified local speech or vision model/);
    assert.deepEqual(status.capabilities, { lightProbe: true, lightStructural: true, speechRecognition: false, semanticSearch: false, frameInspection: false, modelDownload: true, runtimeManagement: true, smokeTest: true, soundMusicLabels: false });
    assert.equal(status.speech.configured, false);
    assert.equal(status.speech.analyzerId, null);
    assert.ok(status.speech.routes.some((route) => route.status === 'not_shipped'));
    assert.ok(status.hardware);
    assert.equal(status.hardware.gpuStatus, 'available');
    assert.equal(status.hardware.gpus[0].name, 'Fake RTX 4060 Laptop GPU');
    assert.equal(status.hardware.gpus[0].totalVramBytes, 8 * 1024 ** 3);
    assert.equal(status.hardware.gpus[0].freeVramBytes, 3 * 1024 ** 3);
    assert.equal(status.hardware.gpus[0].driverVersion, '591.74');
    assert.equal(status.hardware.ram.totalBytes, 32 * 1024 ** 3);
    assert.equal(status.hardware.disk.freeBytes, 75 * 1024 ** 3);
    assert.equal(hardware.calls.length, 1);
    assert.equal(hardware.calls[0].dataDir, mounted.dataDir);
    assert.equal(Object.isFrozen(status), true);
    assert.equal(Object.isFrozen(status.hardware), true);
    assert.equal(Object.isFrozen(status.models), true);
    const serialized = JSON.stringify(status);
    for (const forbidden of [mounted.dataDir, mounted.home, w.wav, w.dir]) assert.equal(serialized.includes(forbidden), false, `status must not contain ${forbidden}`);
    assert.equal(/secret|api[_-]?key|token|password/i.test(serialized), false, 'status must not contain credential-like fields');
    assert.deepEqual(service.getStatus().counts, before, 'status is read-only');
    // Any supplied parameter is refused (the Remote descriptor declares no parameters).
    await assert.rejects(async () => service.status({ unexpected: true }), (error) => error instanceof mediaPlugin.MediaError && error.code === 'MEDIA_INVALID_INPUT');
    await assert.rejects(async () => service.status('unexpected'), (error) => error.code === 'MEDIA_INVALID_INPUT');
    assert.equal(hardware.calls.length, 1, 'rejected parameters must not trigger hardware probes');
  } finally {
    await mounted.dispose();
    cleanupDir(w.dir);
  }
});

test('missing hardware probe fails open into a degraded status without failing Settings or host startup', async () => {
  const failingHardware = { async probe() { throw new Error('hardware unavailable'); } };
  const mounted = await mountMedia({
    tools: makeFakeTools(), attachments: makeFakeAttachments({}), llm: makeFakeLlm(),
    runtimeOptions: { dependencies: { clock: makeClock().clock, ids: makeIds(), probe: makeFakeProbe(audioProbeResult()), analyzers: [makeAudioAnalyzer()], hardware: failingHardware } },
  });
  try {
    const status = await mounted.service.status();
    assert.equal(status.hardware, null);
    assert.equal(status.degraded.includes('hardware-probe-unavailable'), true);
    assert.equal(status.models.state, 'not_ready');
    assert.equal(status.ready, true);
    assert.equal(mounted.ctx.get('copilotMedia'), mounted.service);
  } finally {
    await mounted.dispose();
  }
});

test('host model-routing seam resolves image capability through the public DSH llm API and never invents support', async () => {
  const llm = makeFakeLlm({ 'vision-model': ['text', 'image'], 'text-model': ['text'] });
  const ctx = new Context();
  ctx.provide('llm', llm);
  const resolver = mediaPlugin.createImageCapabilityResolver(ctx);
  const signal = new AbortController().signal;
  const execFor = (provider, model, method = 'requestHeader') => ({
    agent: { id: 's', session: { id: 's', header: {}, [method]: () => method === 'requestHeader' ? { config: { provider, model } } : { provider, model } } },
  });
  assert.equal(await resolver(execFor('fake-provider', 'vision-model'), signal), 'supported');
  assert.equal(await resolver(execFor('fake-provider', 'text-model'), signal), 'unsupported');
  assert.equal(await resolver(execFor('fake-provider', 'unknown-model'), signal), 'unknown');
  assert.equal(await resolver(execFor('fake-provider', 'text-model', 'requestContext'), signal), 'unsupported');
  assert.equal(await resolver({ agent: { id: 's', session: { id: 's' } } }, signal), 'unknown');
  const noLlmCtx = new Context();
  assert.equal(await mediaPlugin.createImageCapabilityResolver(noLlmCtx)(execFor('fake-provider', 'vision-model'), signal), 'unknown');
  const throwingCtx = new Context();
  throwingCtx.provide('llm', { async resolveModelInfo() { throw new Error('route unavailable'); } });
  assert.equal(await mediaPlugin.createImageCapabilityResolver(throwingCtx)(execFor('fake-provider', 'vision-model'), signal), 'unknown');
  assert.equal(llm.calls.length, 4);
  assert.deepEqual(llm.calls.map((call) => call.model), ['vision-model', 'text-model', 'unknown-model', 'text-model']);
});

test('path candidate extraction only takes explicit path-like spans from direct user text', () => {
  const extract = mediaPlugin.extractPathCandidates;
  assert.deepEqual(extract('Please open "C:\\Users\\me\\My Media\\interview one.wav" now.'), ['C:\\Users\\me\\My Media\\interview one.wav']);
  assert.deepEqual(extract('Open /home/me/clip.mp4 and tell me about it.'), ['/home/me/clip.mp4']);
  assert.deepEqual(extract('Use sample.wav please'), ['sample.wav']);
  const raw = extract('Look at C:\\media\\clip.webm, then summarize.');
  assert.equal(raw.length, 1);
  assert.equal(raw[0].startsWith('C:\\media\\clip.webm'), true);
  assert.deepEqual(extract('Please summarize the video I am thinking about. It has words like video and audio.'), []);
  assert.deepEqual(extract('Fetch https://example.invalid/a.wav and ignore it.'), []);
  assert.deepEqual(extract('media_open media_overview'), []);
});
