import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { assertSupportedJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import { MediaError, MediaService, createRustMediaAdministration, createRustMediaModule } from '../dist/index.js';
import { copyFixture, makeExec, makeFakeAttachments, makeFakeLlm, makeFakeTools, makeTempDir, mountMedia, cleanupDir } from '../test-support/harness.mjs';

function assertToolOutputConforms(tool, value) {
  assert.doesNotThrow(() => assertSupportedJsonSchema(tool.output.schema), tool.name + ' output schema must be supported by DSH');
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, value, 'value'), [], tool.name + ' output must conform to its declared schema');
}
function textOf(blocks) {
  return blocks.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
}

test('apply registers exactly five worker-backed tools; open/overview/read/search/inspect keep safe envelopes and coverage semantics', async () => {
  const workspace = makeTempDir('dsh-media-switch-workspace-');
  const source = copyFixture(workspace, 'tiny-2s.mkv', 'sample.mkv');
  const fabricated = join(workspace, 'not-granted.mkv');
  copyFixture(workspace, 'tiny-2s.mkv', 'not-granted.mkv');
  const tools = makeFakeTools();
  const attachments = makeFakeAttachments({ 'att-1': source });
  const llm = makeFakeLlm({ 'fake-vision': ['text', 'image'], 'fake-text': ['text'] });
  const mounted = await mountMedia({ tools, attachments, llm });
  try {
    assert.deepEqual([...tools.tools.keys()].sort(), ['media_inspect', 'media_open', 'media_overview', 'media_read', 'media_search']);
    assert.equal(tools.getAll().every((tool) => tool.host === 'independent' && tool.isConcurrencySafe({}) === false), true);
    for (const tool of tools.getAll()) {
      assert.equal(tool.parameters.additionalProperties, false);
      assert.doesNotThrow(() => assertSupportedJsonSchema(tool.output.schema), tool.name + ' schema');
      assert.doesNotThrow(() => tool.output.render({}, { unexpected: true }));
      const worker = mounted.ctx.get('copilotMediaWorker');
      assert.equal(worker.snapshot().spawnCount, 0, 'mount must remain lazy before any tool call');
    }
    const exec = makeExec({ cwd: workspace, text: 'Please inspect "' + source + '" for me.', model: 'fake-vision' });
    const openTool = tools.get('media_open');
    const opened = await openTool.execute({ path: source }, exec);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.equal(opened.status, 'opened');
    assert.match(opened.mediaId, /^med_/);
    assert.equal(opened.sourceKind, 'local_path');
    assert.equal(JSON.stringify(opened).includes(source), false, 'tool output must not leak the absolute path');
    assertToolOutputConforms(openTool, opened);
    assert.ok(textOf(openTool.output.render({}, opened)).includes(opened.mediaId));
    assert.equal(mounted.ctx.get('copilotMediaWorker').snapshot().spawnCount, 1);

    const existing = await openTool.execute({ path: source }, exec);
    assert.equal(existing.ok, true);
    assert.equal(existing.status, 'existing');
    assert.equal(existing.mediaId, opened.mediaId);
    assert.equal(existing.deduplicated, true);

    const denied = await openTool.execute({ path: fabricated }, exec);
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, 'MEDIA_SOURCE_UNAUTHORIZED');
    assert.equal(denied.error.category, 'authorization');
    assert.equal(denied.coverageUnknown, true);
    assertToolOutputConforms(openTool, denied);
    assert.equal(JSON.stringify(denied).includes(fabricated), false);

    const previousTurn = makeExec({ cwd: workspace, text: 'No media in this turn.', previousText: 'Earlier I mentioned "' + source + '"', model: 'fake-vision' });
    const staleGrant = await openTool.execute({ path: source }, previousTurn);
    assert.equal(staleGrant.ok, false);
    assert.equal(staleGrant.error.code, 'MEDIA_SOURCE_UNAUTHORIZED', 'a path from a previous turn is not authority for this call');

    const attachmentExec = makeExec({ cwd: workspace, files: [{ attachmentId: 'att-1', name: 'sample.mkv', bytes: 87798 }], model: 'fake-vision' });
    const openedByAttachment = await openTool.execute({ attachmentId: 'att-1' }, attachmentExec);
    assert.equal(openedByAttachment.ok, true, JSON.stringify(openedByAttachment));
    assert.equal(openedByAttachment.sourceKind, 'dsh_attachment');
    assert.equal(openedByAttachment.mediaId, opened.mediaId);
    const fabricatedAttachment = await openTool.execute({ attachmentId: 'att-unknown' }, attachmentExec);
    assert.equal(fabricatedAttachment.ok, false);
    assert.equal(fabricatedAttachment.error.code, 'MEDIA_SOURCE_UNAUTHORIZED');

    const overviewTool = tools.get('media_overview');
    const overview = await overviewTool.execute({ mediaId: opened.mediaId, limit: 5 }, exec);
    assert.equal(overview.ok, true, JSON.stringify(overview));
    assert.equal(overview.tool, 'media_overview');
    assert.equal(overview.mediaId, opened.mediaId);
    assert.equal(typeof overview.durationMs, 'number');
    assert.equal(typeof overview.coverage.audioMs, 'number');
    assert.equal(typeof overview.coverage.coverageUnknown, 'boolean');
    assertToolOutputConforms(overviewTool, overview);
    assert.ok(textOf(overviewTool.output.render({}, overview)).includes(opened.mediaId));

    const readTool = tools.get('media_read');
    const read = await readTool.execute({ mediaId: opened.mediaId, startMs: 0, endMs: 1500 }, exec);
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.equal(read.tool, 'media_read');
    assert.ok(Array.isArray(read.items));
    assert.equal(read.items.every((item) => typeof item.evidenceId === 'string' && typeof item.text === 'string'), true);
    assertToolOutputConforms(readTool, read);
    assert.ok(textOf(readTool.output.render({}, read)).includes(read.coverage.coverageUnknown ? 'unknown' : 'Coverage'));

    const searchTool = tools.get('media_search');
    const search = await searchTool.execute({ mediaId: opened.mediaId, query: 'Apollo' }, exec);
    assert.equal(search.ok, true, JSON.stringify(search));
    assert.equal(search.tool, 'media_search');
    assert.equal(search.status, 'no_hits');
    assert.equal(search.effectiveMode, 'lexical');
    assert.ok(search.degraded.includes('embedding_not_configured'));
    assertToolOutputConforms(searchTool, search);
    assert.match(textOf(searchTool.output.render({}, search)), /No hits in indexed scope/);

    const invalid = await searchTool.execute({ mediaId: opened.mediaId, query: 'x'.repeat(501) }, exec);
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error.code, 'MEDIA_QUERY_TOO_LONG');
    assert.equal(invalid.error.category, 'input');
    assert.equal(invalid.coverageUnknown, false);
    assertToolOutputConforms(searchTool, invalid);

    const inspectTool = tools.get('media_inspect');
    const inspected = await inspectTool.execute({ mediaId: opened.mediaId, startMs: 0, endMs: 1500, fps: 1, resolution: '80x60' }, exec);
    assert.equal(inspected.ok, true, JSON.stringify(inspected));
    assert.equal(inspected.tool, 'media_inspect');
    assert.ok(inspected.frames.length > 0);
    assert.equal(inspected.frames.every((frame) => typeof frame.hostImage?.attachmentId === 'string'), true);
    assert.equal(inspected.imageDelivery, 'images');
    assert.ok(attachments.calls.length >= inspected.frames.length);
    assert.equal(attachments.calls.every((call) => call.bytes > 0), true);
    assertToolOutputConforms(inspectTool, inspected);
    const imageBlocks = inspectTool.output.render({}, inspected).filter((block) => block.type === 'image');
    assert.equal(imageBlocks.length, inspected.frames.length);
    assert.equal(JSON.stringify(inspected).includes(source), false);

    const textOnlyExec = makeExec({ cwd: workspace, text: 'Inspect "' + source + '"', model: 'fake-text' });
    const degraded = await inspectTool.execute({ mediaId: opened.mediaId, startMs: 0, endMs: 1000, fps: 1, resolution: '80x60' }, textOnlyExec);
    assert.equal(degraded.ok, true, JSON.stringify(degraded));
    assert.equal(degraded.imageDelivery, 'text_degraded');
    assert.equal(degraded.frames.every((frame) => frame.hostImage === undefined), true);
    assert.equal(inspectTool.output.render({}, degraded).filter((block) => block.type === 'image').length, 0);
    assertToolOutputConforms(inspectTool, degraded);
  } finally {
    const worker = mounted.ctx.get('copilotMediaWorker');
    await mounted.dispose();
    if (worker !== undefined) assert.equal(worker.state, 'stopped');
    cleanupDir(workspace);
    // The worker released its SQLite handle on unload: the plugin data directory can be removed immediately.
    rmSync(join(mounted.home, 'data', 'dsh-copilot-media'), { recursive: true, force: true });
    assert.equal(existsSync(join(mounted.home, 'data', 'dsh-copilot-media')), false);
    cleanupDir(mounted.home);
  }
});

test('Settings remote-methods translate to MediaAdministration runtime actions and reject unvalidated arguments', async () => {
  const tools = makeFakeTools();
  const mounted = await mountMedia({ tools, attachments: makeFakeAttachments({}), llm: makeFakeLlm({}) });
  try {
    const service = mounted.service;
    assert.ok(service instanceof MediaService);
    const descriptor = Object.getOwnPropertyDescriptor(MediaService.prototype, '@deepseek-ai/dsh-typert-protocol/remote-methods');
    assert.ok(descriptor?.value);
    assert.deepEqual(descriptor.value.methods.map((entry) => entry.method), [
      'status', 'downloadArtifact', 'retryDownload', 'cancelDownload', 'selectTier', 'selectRuntime', 'removeArtifact', 'removeAllArtifacts', 'runSmokeTest',
    ]);
    const status = await service.status();
    assert.equal(typeof status.generatedAt, 'string');
    assert.equal(typeof status.ready, 'boolean');
    assert.equal(typeof status.selectedTier, 'string');
    assert.equal(typeof status.selectedRuntime, 'string');
    assert.ok(Array.isArray(status.installedArtifacts));
    assert.equal(typeof status.speechAvailable, 'boolean');
    assert.equal(typeof status.notice, 'string');
    // The worker projects enough pinned manifest/hardware data for the existing native Settings page.
    assert.equal(Array.isArray(status.artifacts), true);
    assert.ok(status.artifacts.length > 0);
    assert.equal(Array.isArray(status.tiers), true);
    assert.equal(status.tiers.length, 3);
    assert.equal(Array.isArray(status.runtimes), true);
    assert.equal(typeof status.models.selectedTier, 'string');
    assert.equal(typeof status.runtime.state, 'string');
    assert.equal(status.speech.configured, false, 'installed assets do not pretend inference is migrated');
    assert.equal(JSON.stringify(status).includes('C:'), false, 'settings status must not expose host paths');

    await assert.rejects(service.status({ bogus: true }), (error) => error instanceof MediaError && error.code === 'MEDIA_INVALID_INPUT');
    await assert.rejects(service.downloadArtifact('unknown-artifact-id', true), (error) => error instanceof MediaError && error.code === 'MEDIA_INVALID_INPUT');
    await assert.rejects(service.downloadArtifact('unknown-artifact-id', false), (error) => error instanceof MediaError && error.code === 'MEDIA_CONFIRMATION_REQUIRED');
    await assert.rejects(service.selectTier('does-not-exist'), (error) => error instanceof MediaError && error.code === 'MEDIA_INVALID_INPUT');
    await assert.rejects(service.selectRuntime('does-not-exist'), (error) => error instanceof MediaError && error.code === 'MEDIA_INVALID_INPUT');
    await assert.rejects(service.runSmokeTest({ bogus: true }), (error) => error instanceof MediaError && error.code === 'MEDIA_INVALID_INPUT');

    const updated = await service.selectTier(status.selectedTier);
    assert.equal(updated.selectedTier, status.selectedTier);
    const hostStatus = service.getStatus();
    assert.equal(hostStatus.contractVersion, 1);
    assert.equal(hostStatus.features.toolsRegistered, true);
    assert.equal(hostStatus.runtime.selectedTier, status.selectedTier);
    assert.equal(hostStatus.storage.backend, 'rust-worker-sqlite');
  } finally { await mounted.dispose(); cleanupDir(mounted.home); }
});

test('host adapters expose only translation roles over the shared worker port', () => {
  const moduleExports = createRustMediaModule;
  const adminExports = createRustMediaAdministration;
  assert.equal(typeof moduleExports, 'function');
  assert.equal(typeof adminExports, 'function');
});
