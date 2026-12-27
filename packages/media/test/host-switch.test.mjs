import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { assertSupportedJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import { MediaError, MediaService, authorizationFromExec, createRustMediaAdministration, createRustMediaModule } from '../dist/index.js';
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
  const outboundChecks = [];
  const allowImages = { async check(request) { outboundChecks.push(request); return { allowed: true }; } };
  const mounted = await mountMedia({ tools, attachments, llm, runtimeOptions: { outboundPolicy: allowImages, workerEnvironment: { DSH_MEDIA_WHISPER_CLI: '', DSH_MEDIA_WHISPER_MODEL: '' } } });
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
    // A single-sided range must keep the caller's bound; endMs alone resolves against the real duration.
    const endOnly = await overviewTool.execute({ mediaId: opened.mediaId, endMs: 500 }, exec);
    assert.equal(endOnly.ok, true, JSON.stringify(endOnly));
    assert.deepEqual(endOnly.range, { startMs: 0, endMs: 500 });
    const startOnly = await overviewTool.execute({ mediaId: opened.mediaId, startMs: 1200 }, exec);
    assert.equal(startOnly.ok, true, JSON.stringify(startOnly));
    assert.deepEqual(startOnly.range, { startMs: 1200, endMs: overview.durationMs });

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
    assert.equal(outboundChecks.length, 1, 'the host/operator OutboundPolicy is consulted once per inspect upload batch');
    assert.equal(outboundChecks[0].kind, 'image');
    assert.equal(outboundChecks[0].purpose, 'display_inline');
    assert.equal(outboundChecks[0].sourceKind, 'derived_artifact');
    assert.equal(outboundChecks[0].principalId, 'session-1');
    assert.equal(outboundChecks[0].mediaId, opened.mediaId);
    assertToolOutputConforms(inspectTool, inspected);
    const imageBlocks = inspectTool.output.render({}, inspected).filter((block) => block.type === 'image');
    assert.equal(imageBlocks.length, inspected.frames.length);
    assert.equal(JSON.stringify(inspected).includes(source), false);
    const attachmentCallsBeforeAudio = attachments.calls.length;
    const audioUnconfigured = await inspectTool.execute({ mediaId: opened.mediaId, startMs: 0, endMs: 1500, modalities: ['audio'] }, exec);
    assert.equal(audioUnconfigured.ok, true, JSON.stringify(audioUnconfigured));
    assert.equal(audioUnconfigured.status, 'gap');
    assert.equal(audioUnconfigured.audio, undefined);
    assert.equal(audioUnconfigured.coverageUnknown, true);
    assert.ok(audioUnconfigured.missing.includes('audio_not_configured'));
    assert.equal(outboundChecks.length, 1, 'audio-only inspection must not consult the image outbound policy');
    assert.equal(attachments.calls.length, attachmentCallsBeforeAudio, 'audio-only inspection must not save images');
    assert.equal(JSON.stringify(audioUnconfigured).includes(source), false);
    assertToolOutputConforms(inspectTool, audioUnconfigured);
    assert.equal(inspectTool.output.render({}, audioUnconfigured).filter((block) => block.type === 'image').length, 0);
    assert.match(textOf(inspectTool.output.render({}, audioUnconfigured)), /audio_not_configured/);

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
      'status', 'downloadArtifact', 'retryDownload', 'cancelDownload', 'selectTier', 'selectRuntime', 'removeArtifact', 'removeAllArtifacts', 'runSmokeTest', 'setReconEnabled',
    ]);
    const status = await service.status();
    assert.equal(typeof status.generatedAt, 'string');
    assert.equal(typeof status.ready, 'boolean');
    assert.equal(typeof status.selectedTier, 'string');
    assert.equal(typeof status.selectedRuntime, 'string');
    assert.ok(Array.isArray(status.installedArtifacts));
    assert.equal(typeof status.speechAvailable, 'boolean');
    assert.equal(typeof status.notice, 'string');
    assert.deepEqual(status.recon, { preference: true, gatePassed: false, effectiveEnabled: false, reason: 'gate_unavailable', activeJobs: 0, queuedJobs: 0 },
      'the worker reports the live preference, the fail-closed publication gate and the effective default');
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
    // The recon preference Remote is strictly a single boolean; the publication gate cannot be enabled from Settings.
    await assert.rejects(service.setReconEnabled('false'), (error) => error instanceof MediaError && error.code === 'MEDIA_INVALID_INPUT');
    await assert.rejects(service.setReconEnabled(1), (error) => error instanceof MediaError && error.code === 'MEDIA_INVALID_INPUT');
    await assert.rejects(service.setReconEnabled(), (error) => error instanceof MediaError && error.code === 'MEDIA_INVALID_INPUT');
    await assert.rejects(service.setReconEnabled(true, { extra: true }), (error) => error instanceof MediaError && error.code === 'MEDIA_INVALID_INPUT');
    const reconOff = await service.setReconEnabled(false);
    assert.equal(reconOff.recon.preference, false);
    assert.equal(reconOff.recon.gatePassed, false);
    assert.equal(reconOff.recon.effectiveEnabled, false);
    assert.equal(reconOff.recon.reason, 'disabled');
    assert.equal(service.getStatus().recon.preference, false, 'getStatus projects the live worker recon state');
    const reconOn = await service.setReconEnabled(true);
    assert.equal(reconOn.recon.preference, true);
    assert.equal(reconOn.recon.effectiveEnabled, false, 'saving true must not force the effective default on while the host gate is closed');
    assert.equal(reconOn.recon.reason, 'gate_unavailable');
    assert.equal(service.getStatus().recon.preference, true);

    const updated = await service.selectTier(status.selectedTier);
    assert.equal(updated.selectedTier, status.selectedTier);
    const hostStatus = service.getStatus();
    assert.equal(hostStatus.contractVersion, 2);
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

test('frame image upload requires an allowing OutboundPolicy decision; no policy or a denial stays text-only', async () => {
  const workspace = makeTempDir('dsh-media-outbound-workspace-');
  const source = copyFixture(workspace, 'tiny-2s.mkv', 'sample.mkv');
  const execFor = () => makeExec({ cwd: workspace, text: 'Inspect "' + source + '"', model: 'fake-vision' });
  const run = async (decision) => {
    const tools = makeFakeTools();
    const attachments = makeFakeAttachments({});
    const llm = makeFakeLlm({ 'fake-vision': ['text', 'image'] });
    const checks = [];
    const outboundPolicy = decision === undefined ? undefined : { async check(request) { checks.push(request); return decision; } };
    const mounted = await mountMedia({ tools, attachments, llm, ...(outboundPolicy === undefined ? {} : { runtimeOptions: { outboundPolicy } }) });
    try {
      const opened = await tools.get('media_open').execute({ path: source }, execFor());
      assert.equal(opened.ok, true, JSON.stringify(opened));
      const inspected = await tools.get('media_inspect').execute({ mediaId: opened.mediaId, startMs: 0, endMs: 1000, fps: 1, resolution: '80x60' }, execFor());
      assert.equal(inspected.ok, true, JSON.stringify(inspected));
      return { checked: checks, inspected, attachmentCalls: attachments.calls.length };
    } finally {
      await mounted.dispose();
      rmSync(join(mounted.home, 'data', 'dsh-copilot-media'), { recursive: true, force: true });
      cleanupDir(mounted.home);
    }
  };
  try {
    const noPolicy = await run(undefined);
    assert.equal(noPolicy.checked.length, 0);
    assert.ok(noPolicy.inspected.frames.length > 0, 'the worker still reports local frame references');
    assert.equal(noPolicy.inspected.imageDelivery, 'text_degraded');
    assert.equal(noPolicy.inspected.frames.every((frame) => frame.hostImage === undefined), true);
    assert.equal(noPolicy.attachmentCalls, 0, 'without an outbound policy no frame bytes are uploaded');
    const denied = await run({ allowed: false, code: 'MEDIA_CONFIRMATION_REQUIRED', reason: 'image consent is required' });
    assert.equal(denied.checked.length, 1);
    assert.equal(denied.inspected.imageDelivery, 'text_degraded');
    assert.equal(denied.inspected.frames.every((frame) => frame.hostImage === undefined), true);
    assert.equal(denied.attachmentCalls, 0, 'a denied outbound decision never reaches saveImages');
    const allowed = await run({ allowed: true });
    assert.equal(allowed.checked.length, 1);
    assert.equal(allowed.inspected.imageDelivery, 'images');
    assert.ok(allowed.attachmentCalls > 0);
  } finally { cleanupDir(workspace); }
});

test('current-turn media authorization fails closed without turn/start and ignores messages without a direct user source', async () => {
  const workspace = makeTempDir('dsh-media-auth-');
  const source = copyFixture(workspace, 'tiny-2s.mkv', 'sample.mkv');
  const ctx = { get() { return undefined; } };
  try {
    const noTurn = await authorizationFromExec(ctx, makeExec({ cwd: workspace, events: [
      { seq: 1, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Please read "' + source + '"' }] } },
    ] }));
    assert.deepEqual(noTurn.localPaths, [], 'a session without turn/start grants nothing');
    assert.deepEqual(noTurn.attachments, []);
    assert.match(noTurn.turnId, /:turn:last$/);
    const mixed = await authorizationFromExec(ctx, makeExec({ cwd: workspace, events: [
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: 'assistant' }, content: [{ type: 'text', text: source }] } },
      { seq: 3, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: source }] } },
      { seq: 4, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '"' + source + '"' }] } },
    ] }));
    assert.deepEqual(mixed.localPaths, [source], 'only the direct user-source message in the current turn grants a path');
  } finally { cleanupDir(workspace); }
});

function operatorPolicyConfig(overrides = {}) {
  return {
    enabled: true,
    consentRecordId: 'consent-2026-12-24-001',
    licenseRecordId: 'license-2026-12-24-001',
    purposes: ['display_inline'],
    sourceKinds: ['derived_artifact'],
    mediaTypes: ['image/jpeg', 'image/png'],
    principalIds: ['session-1'],
    expiresAt: '2099-01-01T00:00:00.000Z',
    ...overrides,
  };
}

test('operator outbound policy config enables frame delivery only when explicitly covered and audits before upload', async () => {
  const workspace = makeTempDir('dsh-media-operator-allow-');
  const source = copyFixture(workspace, 'tiny-2s.mkv', 'sample.mkv');
  const tools = makeFakeTools();
  const attachments = makeFakeAttachments({});
  const llm = makeFakeLlm({ 'fake-vision': ['text', 'image'] });
  const audit = [];
  let attachmentCallsAtAudit = -1;
  const mounted = await mountMedia({
    config: { outboundOperatorPolicy: operatorPolicyConfig() },
    runtimeOptions: {
      outboundPolicyAudit: (event) => { audit.push(event); attachmentCallsAtAudit = attachments.calls.length; },
      workerEnvironment: { DSH_MEDIA_WHISPER_CLI: '', DSH_MEDIA_WHISPER_MODEL: '' },
    },
    tools, attachments, llm,
  });
  try {
    const exec = makeExec({ cwd: workspace, text: 'Inspect "' + source + '"', model: 'fake-vision' });
    const opened = await tools.get('media_open').execute({ path: source }, exec);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const inspectTool = tools.get('media_inspect');
    const inspected = await inspectTool.execute({ mediaId: opened.mediaId, startMs: 0, endMs: 1000, fps: 1, resolution: '80x60' }, exec);
    assert.equal(inspected.ok, true, JSON.stringify(inspected));
    assert.equal(inspected.imageDelivery, 'images');
    assert.ok(inspected.frames.length > 0);
    assert.equal(inspected.frames.every((frame) => typeof frame.hostImage?.attachmentId === 'string'), true);
    assert.ok(attachments.calls.length >= inspected.frames.length);
    assert.equal(audit.length, 1, 'one policy decision per inspect upload batch');
    assert.equal(audit[0].allowed, true);
    assert.equal(audit[0].configValid, true);
    assert.equal(audit[0].principalId, 'session-1');
    assert.equal(audit[0].purpose, 'display_inline');
    assert.equal(audit[0].sourceKind, 'derived_artifact');
    assert.equal(audit[0].mediaId, opened.mediaId);
    assert.equal(audit[0].mediaType, inspected.frames[0].artifact.mediaType);
    assert.equal(audit[0].requestId, inspected.requestId);
    assert.equal(audit[0].consentRecordId, 'consent-2026-12-24-001');
    assert.equal(audit[0].licenseRecordId, 'license-2026-12-24-001');
    assert.equal(audit[0].expiresAt, '2099-01-01T00:00:00.000Z');
    assert.match(audit[0].reason, /consent-2026-12-24-001/);
    assert.match(audit[0].reason, /license-2026-12-24-001/);
    assert.equal(attachmentCallsAtAudit, 0, 'the policy check (audit) must run before any pull/saveImages');
    assertToolOutputConforms(inspectTool, inspected);
    const attachmentCallsAfterImages = attachments.calls.length;
    const audioOnly = await inspectTool.execute({ mediaId: opened.mediaId, startMs: 0, endMs: 1000, modalities: ['audio'] }, exec);
    assert.equal(audioOnly.ok, true, JSON.stringify(audioOnly));
    assert.equal(audit.length, 1, 'audio-only inspect must not consult the image operator policy');
    assert.equal(attachments.calls.length, attachmentCallsAfterImages, 'audio-only inspect must not save images');
  } finally {
    const worker = mounted.ctx.get('copilotMediaWorker');
    await mounted.dispose();
    if (worker !== undefined) assert.equal(worker.state, 'stopped');
    rmSync(join(mounted.home, 'data', 'dsh-copilot-media'), { recursive: true, force: true });
    cleanupDir(mounted.home);
    cleanupDir(workspace);
  }
});

test('operator outbound policy config fails closed for unconfigured, disabled, malformed, expired and uncovered requests', async () => {
  const workspace = makeTempDir('dsh-media-operator-deny-');
  const source = copyFixture(workspace, 'tiny-2s.mkv', 'sample.mkv');
  const execFor = () => makeExec({ cwd: workspace, text: 'Inspect "' + source + '"', model: 'fake-vision' });
  const run = async (config) => {
    const tools = makeFakeTools();
    const attachments = makeFakeAttachments({});
    const llm = makeFakeLlm({ 'fake-vision': ['text', 'image'] });
    const audit = [];
    const mounted = await mountMedia({
      config,
      runtimeOptions: { outboundPolicyAudit: (event) => audit.push(event), workerEnvironment: { DSH_MEDIA_WHISPER_CLI: '', DSH_MEDIA_WHISPER_MODEL: '' } },
      tools, attachments, llm,
    });
    try {
      const opened = await tools.get('media_open').execute({ path: source }, execFor());
      assert.equal(opened.ok, true, JSON.stringify(opened));
      const inspected = await tools.get('media_inspect').execute({ mediaId: opened.mediaId, startMs: 0, endMs: 1000, fps: 1, resolution: '80x60' }, execFor());
      assert.equal(inspected.ok, true, JSON.stringify(inspected));
      return { audit, inspected, attachmentCalls: attachments.calls.length };
    } finally {
      await mounted.dispose();
      rmSync(join(mounted.home, 'data', 'dsh-copilot-media'), { recursive: true, force: true });
      cleanupDir(mounted.home);
    }
  };
  const cases = [
    ['unconfigured', {}, 0, /.*/],
    ['empty policy object', { outboundOperatorPolicy: {} }, 0, /.*/],
    ['disabled', { outboundOperatorPolicy: operatorPolicyConfig({ enabled: false }) }, 1, /enabled must be boolean true/],
    ['consent missing', { outboundOperatorPolicy: operatorPolicyConfig({ consentRecordId: undefined }) }, 1, /consentRecordId/],
    ['license missing', { outboundOperatorPolicy: operatorPolicyConfig({ licenseRecordId: undefined }) }, 1, /licenseRecordId/],
    ['purposes missing', { outboundOperatorPolicy: operatorPolicyConfig({ purposes: undefined }) }, 1, /purposes/],
    ['sourceKinds missing', { outboundOperatorPolicy: operatorPolicyConfig({ sourceKinds: undefined }) }, 1, /sourceKinds/],
    ['mediaTypes missing', { outboundOperatorPolicy: operatorPolicyConfig({ mediaTypes: undefined }) }, 1, /mediaTypes/],
    ['expiresAt missing', { outboundOperatorPolicy: operatorPolicyConfig({ expiresAt: undefined }) }, 1, /expiresAt/],
    ['expired', { outboundOperatorPolicy: operatorPolicyConfig({ expiresAt: '2020-01-01T00:00:00.000Z' }) }, 1, /expired at 2020-01-01T00:00:00.000Z/],
    ['principal not covered', { outboundOperatorPolicy: operatorPolicyConfig({ principalIds: ['other-session'] }) }, 1, /principal "session-1" is not covered/],
    ['purpose not covered', { outboundOperatorPolicy: operatorPolicyConfig({ purposes: ['publish'] }) }, 1, /purpose "display_inline" is not covered/],
    ['sourceKind not covered', { outboundOperatorPolicy: operatorPolicyConfig({ sourceKinds: ['local_path'] }) }, 1, /sourceKind "derived_artifact" is not covered/],
    ['mediaType not covered', { outboundOperatorPolicy: operatorPolicyConfig({ mediaTypes: ['image/webp'] }) }, 1, /mediaType "image\/jpeg" is not covered/],
    ['enabled wrong type', { outboundOperatorPolicy: operatorPolicyConfig({ enabled: 'yes' }) }, 1, /enabled must be boolean true/],
    ['policy value wrong type', { outboundOperatorPolicy: 'enabled' }, 1, /config must be an object/],
  ];
  try {
    for (const [label, config, expectedAudit, reason] of cases) {
      const result = await run(config);
      assert.equal(result.inspected.imageDelivery, 'text_degraded', label);
      assert.ok(result.inspected.frames.length > 0, label + ': worker still reports local frame references');
      assert.equal(result.inspected.frames.every((frame) => frame.hostImage === undefined), true, label);
      assert.equal(result.attachmentCalls, 0, label + ': no frame bytes may be pulled or saved');
      assert.equal(result.audit.length, expectedAudit, label + ': audit decision count');
      if (expectedAudit === 1) {
        assert.equal(result.audit[0].allowed, false, label);
        assert.match(result.audit[0].reason, reason, label);
        assert.equal(result.audit[0].code, 'MEDIA_CONFIRMATION_REQUIRED', label);
        assert.equal(result.audit[0].purpose, 'display_inline', label);
        assert.equal(result.audit[0].sourceKind, 'derived_artifact', label);
        assert.equal(result.audit[0].principalId, 'session-1', label);
      }
    }
  } finally { cleanupDir(workspace); }
});
