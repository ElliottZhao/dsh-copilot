import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { assertSupportedJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import { MediaError, MediaService, RECON_PREFERENCE_FILE_NAME, resolveMediaConfig } from '../dist/index.js';
import { cleanupDir, copyFixture, makeExec, makeFakeAttachments, makeFakeLlm, makeFakeTools, makeTempDir, mountMedia } from '../test-support/harness.mjs';

function textOf(blocks) {
  return blocks.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
}
function assertToolOutputConforms(tool, value) {
  assert.doesNotThrow(() => assertSupportedJsonSchema(tool.output.schema), tool.name + ' output schema must be supported by DSH');
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, value, 'value'), [], tool.name + ' output must conform to its declared schema');
}
function reconCounts(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const count = (table) => Number(db.prepare('SELECT count(*) AS n FROM ' + table).get().n);
    return { jobs: count('media_recon_jobs'), observations: count('media_recon_observations'), snapshots: count('media_recon_snapshots') };
  } finally { db.close(); }
}
function assertContentFreeAudit(events, forbidden = []) {
  const allowedKeys = new Set(['at', 'type', 'source', 'enabled', 'effectiveEnabled', 'reason', 'sessionId', 'turnId', 'jobIds']);
  for (const event of events) {
    assert.equal(typeof event.at, 'string');
    assert.ok(!Number.isNaN(Date.parse(event.at)), 'audit time is an ISO timestamp');
    for (const key of Object.keys(event)) assert.equal(allowedKeys.has(key), true, 'unexpected audit field: ' + key);
    for (const key of ['enabled', 'effectiveEnabled']) if (event[key] !== undefined) assert.equal(typeof event[key], 'boolean');
  }
  const serialized = JSON.stringify(events);
  for (const value of forbidden) assert.equal(serialized.includes(value), false, 'audit must not contain: ' + value);
  assert.equal(serialized.includes('transcript'), false);
  assert.equal(serialized.includes('observation'), false);
  assert.equal(serialized.includes('base64'), false);
}
function quietWorkerEnv(extra = {}) {
  return { DSH_MEDIA_WHISPER_CLI: '', DSH_MEDIA_WHISPER_MODEL: '', ...extra };
}

test('real worker settings switch: strict boolean Remote, immediate on/off, persistent host preference, content-free audit and getStatus projection', async () => {
  const workspace = makeTempDir('dsh-media-recon-settings-workspace-');
  const sourceA = copyFixture(workspace, 'tiny-2s.mkv', 'first.mkv');
  const sourceB = copyFixture(workspace, 'large-2s.mkv', 'second.mkv');
  const audit = [];
  const tools = makeFakeTools();
  let mounted = await mountMedia({
    tools, attachments: makeFakeAttachments({}), llm: makeFakeLlm({ 'fake-vision': ['text', 'image'] }),
    runtimeOptions: { reconGatePassed: true, reconAudit: (event) => audit.push(event), workerEnvironment: quietWorkerEnv() },
  });
  let firstHome;
  try {
    assert.deepEqual([...tools.tools.keys()].sort(), ['media_inspect', 'media_open', 'media_overview', 'media_read', 'media_search'], 'recon settings add no sixth tool');
    const service = mounted.service;
    assert.ok(service instanceof MediaService);
    const dbPath = join(mounted.dataDir, 'media.sqlite');
    const initial = await service.status();
    assert.deepEqual(initial.recon, { preference: true, gatePassed: true, effectiveEnabled: true, activeJobs: 0, queuedJobs: 0 },
      'final default preference is true and effective when the host gate passed');
    assert.equal('reason' in initial.recon, false, 'no reason is reported while the effective default is on');
    assert.deepEqual(service.getStatus().recon, initial.recon, 'sync getStatus projects the same worker-owned recon state');

    // Strict single-boolean validation before any worker call; rejected attempts are audited content-free.
    for (const args of [['false'], [1], [null], [], [true, { extra: true }]]) {
      await assert.rejects(service.setReconEnabled(...args), (error) => error instanceof MediaError && error.code === 'MEDIA_INVALID_INPUT');
    }
    assert.ok(audit.filter((event) => event.type === 'decision' && event.reason === 'invalid_input').length >= 5);
    assert.equal(reconCounts(dbPath).jobs, 0, 'invalid settings calls do not touch recon jobs');

    const exec = makeExec({ cwd: workspace, text: 'Please look at "' + sourceA + '" for me.', model: 'fake-vision' });
    const execB = makeExec({ cwd: workspace, text: 'Please look at "' + sourceB + '" for me.', model: 'fake-vision' });
    const openTool = tools.get('media_open');
    const overviewTool = tools.get('media_overview');

    // Effective default on: automatic bounded recon starts with the normal tool flow.
    const openedA = await openTool.execute({ path: sourceA }, exec);
    assert.equal(openedA.ok, true, JSON.stringify(openedA));
    assert.equal(openedA.reconnaissance.status, 'partial', 'no local whisper is installed, so only real frame observations are delivered');
    assert.match(openedA.reconJobId, /^recon_/);
    assertToolOutputConforms(openTool, openedA);
    assert.deepEqual(reconCounts(dbPath).jobs, 1);

    // Turn the Settings switch off: the worker applies it immediately and returns fresh effective state.
    const off = await service.setReconEnabled(false);
    assert.ok(off.recon);
    assert.equal(off.recon.preference, false);
    assert.equal(off.recon.gatePassed, true);
    assert.equal(off.recon.effectiveEnabled, false);
    assert.equal(off.recon.reason, 'disabled');
    assert.equal(service.getStatus().recon.preference, false);
    assert.equal(service.getStatus().recon.effectiveEnabled, false);
    const persisted = JSON.parse(readFileSync(join(mounted.dataDir, RECON_PREFERENCE_FILE_NAME), 'utf8'));
    assert.deepEqual(persisted, { schemaVersion: 1, reconEnabled: false }, 'only the host-owned boolean preference is persisted');
    const offAudit = audit.filter((event) => event.type === 'preference').at(-1);
    assert.equal(offAudit.source, 'settings');
    assert.equal(offAudit.enabled, false);
    assert.equal(offAudit.effectiveEnabled, false);
    assert.equal(offAudit.reason, 'disabled');

    // With the preference off, a new open stays structural: no new job, no ASR/frames, honest notice.
    const beforeOffCounts = reconCounts(dbPath);
    const openedB = await openTool.execute({ path: sourceB }, execB);
    assert.equal(openedB.ok, true, JSON.stringify(openedB));
    assert.equal(openedB.reconnaissance, undefined);
    assert.equal(openedB.reconJobId, undefined);
    assert.equal(openedB.indexing.state, 'structure_only');
    assert.equal(openedB.indexing.heavyAnalysis, false);
    assert.match(openedB.notice, /disabled by the user preference/);
    assert.equal(textOf(openTool.output.render({}, openedB)).includes('Reconnaissance:'), false);
    assertToolOutputConforms(openTool, openedB);
    assert.deepEqual(reconCounts(dbPath), beforeOffCounts, 'preference off creates no recon job or observation');
    assert.ok(audit.some((event) => event.type === 'decision' && event.reason === 'disabled' && event.enabled === false), 'the automatic denial is audited with its reason');

    // Overview for the same source stays honest too, and does not create rows.
    const overviewOff = await overviewTool.execute({ mediaId: openedB.mediaId }, exec);
    assert.equal(overviewOff.ok, true, JSON.stringify(overviewOff));
    assert.equal(overviewOff.reconnaissance, undefined);
    assert.match(overviewOff.notice, /disabled by the user preference/);
    assert.deepEqual(reconCounts(dbPath), beforeOffCounts);

    // Turn it back on: subsequent calls trigger a fresh automatic recon; no cancelled job needs to exist for this.
    const on = await service.setReconEnabled(true);
    assert.equal(on.recon.preference, true);
    assert.equal(on.recon.effectiveEnabled, true);
    assert.equal('reason' in on.recon, false);
    const onAudit = audit.filter((event) => event.type === 'preference').at(-1);
    assert.equal(onAudit.enabled, true);
    assert.equal(onAudit.effectiveEnabled, true);
    const reopenedB = await openTool.execute({ path: sourceB }, execB);
    assert.equal(reopenedB.ok, true, JSON.stringify(reopenedB));
    assert.equal(reopenedB.reconnaissance.status, 'partial');
    assert.match(reopenedB.reconJobId, /^recon_/);
    assert.deepEqual(reconCounts(dbPath).jobs, beforeOffCounts.jobs + 1);
    assertToolOutputConforms(openTool, reopenedB);

    // Persist off again, then remount the plugin with the same data directory: the host file restores it.
    await service.setReconEnabled(false);
    const persistedOff = JSON.parse(readFileSync(join(mounted.dataDir, RECON_PREFERENCE_FILE_NAME), 'utf8'));
    assert.equal(persistedOff.reconEnabled, false);
    assertContentFreeAudit(audit, [workspace, sourceA, sourceB, 'first.mkv', 'second.mkv', 'Bounded recon']);

    const worker = mounted.ctx.get('copilotMediaWorker');
    const dataDir = mounted.dataDir;
    firstHome = mounted.home;
    await mounted.dispose();
    if (worker !== undefined) assert.equal(worker.state, 'stopped');

    const tools2 = makeFakeTools();
    mounted = await mountMedia({
      dataDir, tools: tools2, attachments: makeFakeAttachments({}), llm: makeFakeLlm({ 'fake-vision': ['text', 'image'] }),
      runtimeOptions: { reconGatePassed: true, reconAudit: (event) => audit.push(event), workerEnvironment: quietWorkerEnv() },
    });
    const restored = await mounted.service.status();
    assert.equal(restored.recon.preference, false, 'the saved user preference survives a plugin/worker restart');
    assert.equal(restored.recon.gatePassed, true);
    assert.equal(restored.recon.effectiveEnabled, false);
    assert.equal(restored.recon.reason, 'disabled');
    assert.equal(readFileSync(join(mounted.dataDir, RECON_PREFERENCE_FILE_NAME), 'utf8').includes('reconEnabled'), true);
    const exec2 = makeExec({ cwd: workspace, text: 'Please look at "' + sourceA + '" for me.', model: 'fake-vision' });
    const beforeRestoredOpen = reconCounts(join(mounted.dataDir, 'media.sqlite'));
    const refusedAfterRestart = tools2.get('media_open').execute({ path: sourceA }, exec2);
    const refusedResult = await refusedAfterRestart;
    assert.equal(refusedResult.ok, true, JSON.stringify(refusedResult));
    assert.equal(refusedResult.reconnaissance, undefined, 'restored preference off still blocks new automatic recon after restart');
    assert.equal(reconCounts(join(mounted.dataDir, 'media.sqlite')).jobs, beforeRestoredOpen.jobs);
  } finally {
    await mounted.dispose();
    cleanupDir(mounted.home);
    cleanupDir(firstHome);
    cleanupDir(workspace);
  }
});

test('gate-closed build: saved preference never forces effective on; status reports gate_unavailable; explicit recon stays bounded/available', async () => {
  const workspace = makeTempDir('dsh-media-recon-gate-workspace-');
  const sourceA = copyFixture(workspace, 'tiny-2s.mkv', 'gate-a.mkv');
  const sourceB = copyFixture(workspace, 'tiny-2s.mkv', 'gate-b.mkv');
  const audit = [];
  const tools = makeFakeTools();
  const mounted = await mountMedia({
    config: { reconEnabled: true },
    tools, attachments: makeFakeAttachments({}), llm: makeFakeLlm({ 'fake-vision': ['text', 'image'] }),
    runtimeOptions: { reconAudit: (event) => audit.push(event), workerEnvironment: quietWorkerEnv() },
  });
  try {
    const dbPath = join(mounted.dataDir, 'media.sqlite');
    const initial = await mounted.service.status();
    assert.deepEqual(initial.recon, { preference: true, gatePassed: false, effectiveEnabled: false, reason: 'gate_unavailable', activeJobs: 0, queuedJobs: 0 });
    const exec = makeExec({ cwd: workspace, text: 'Please look at "' + sourceA + '" for me.', model: 'fake-vision' });
    const execB = makeExec({ cwd: workspace, text: 'Please look at "' + sourceB + '" for me.', model: 'fake-vision' });
    const openTool = tools.get('media_open');
    const opened = await openTool.execute({ path: sourceA }, exec);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.equal(opened.reconnaissance, undefined, 'the default preference true cannot turn automatic recon on without the host gate');
    assert.equal(opened.indexing.state, 'structure_only');
    assert.match(opened.notice, /host publication gate has not passed/);
    assert.equal(reconCounts(dbPath).jobs, 0);
    assert.ok(audit.some((event) => event.type === 'decision' && event.reason === 'gate_unavailable' && event.effectiveEnabled === false));

    const savedOff = await mounted.service.setReconEnabled(false);
    assert.equal(savedOff.recon.preference, false);
    assert.equal(savedOff.recon.gatePassed, false);
    assert.equal(savedOff.recon.effectiveEnabled, false);
    assert.equal(savedOff.recon.reason, 'disabled', 'an explicit user off is reported ahead of the closed gate');
    const savedOn = await mounted.service.setReconEnabled(true);
    assert.equal(savedOn.recon.preference, true);
    assert.equal(savedOn.recon.gatePassed, false);
    assert.equal(savedOn.recon.effectiveEnabled, false, 'saving true never overrides the fail-closed host publication gate');
    assert.equal(savedOn.recon.reason, 'gate_unavailable');
    const prefOnAudit = audit.filter((event) => event.type === 'preference').at(-1);
    assert.equal(prefOnAudit.enabled, true);
    assert.equal(prefOnAudit.effectiveEnabled, false);
    assert.equal(prefOnAudit.reason, 'gate_unavailable');
    const json = JSON.parse(readFileSync(join(mounted.dataDir, RECON_PREFERENCE_FILE_NAME), 'utf8'));
    assert.equal(json.reconEnabled, true, 'the user preference is still saved even though it cannot take effect yet');

    const openedB = await openTool.execute({ path: sourceB }, execB);
    assert.equal(openedB.ok, true, JSON.stringify(openedB));
    assert.equal(openedB.reconnaissance, undefined, 'after saving true, automatic recon remains off while the gate is closed');
    assert.match(openedB.notice, /host publication gate has not passed/);
    assert.equal(reconCounts(dbPath).jobs, 0);

    // Explicit recon:true is still the allowed bounded path in a gate-closed build (#57/#59 semantics).
    const explicit = await openTool.execute({ path: sourceB, recon: true }, execB);
    assert.equal(explicit.ok, true, JSON.stringify(explicit));
    assert.equal(explicit.reconnaissance.status, 'partial');
    assert.equal(explicit.reconnaissance.reason, 'analyzer_unavailable');
    assert.match(explicit.reconJobId, /^recon_/);
    assert.equal(reconCounts(dbPath).jobs, 1);
    assertContentFreeAudit(audit, [workspace, sourceA, sourceB, 'gate-a.mkv', 'gate-b.mkv']);
  } finally {
    await mounted.dispose();
    cleanupDir(mounted.home);
    cleanupDir(workspace);
  }
});

test('host/session opt-out and per-call recon:false win over the user setting and explicit recon:true, affect only that call/session, and are audited', async () => {
  const workspace = makeTempDir('dsh-media-recon-optout-workspace-');
  const sourceA = copyFixture(workspace, 'tiny-2s.mkv', 'opted-a.mkv');
  const sourceB = copyFixture(workspace, 'large-2s.mkv', 'opted-b.mkv');
  const audit = [];
  const optoutQueries = [];
  const tools = makeFakeTools();
  const mounted = await mountMedia({
    tools, attachments: makeFakeAttachments({}), llm: makeFakeLlm({ 'fake-vision': ['text', 'image'] }),
    runtimeOptions: {
      reconGatePassed: true,
      reconOptOut: (query) => { optoutQueries.push(query); return query.sessionId === 'session-opt-out'; },
      reconAudit: (event) => audit.push(event),
      workerEnvironment: quietWorkerEnv(),
    },
  });
  try {
    const dbPath = join(mounted.dataDir, 'media.sqlite');
    const service = mounted.service;
    const openTool = tools.get('media_open');
    const overviewTool = tools.get('media_overview');
    const execOptOut = makeExec({ cwd: workspace, sessionId: 'session-opt-out', text: 'Do not analyse in this session; open "' + sourceA + '" or "' + sourceB + '".', model: 'fake-vision' });
    const execNormal = makeExec({ cwd: workspace, sessionId: 'session-normal', text: 'Please open "' + sourceB + '" or "' + sourceA + '".', model: 'fake-vision' });

    assert.equal((await service.status()).recon.effectiveEnabled, true);

    // A host-attested session opt-out wins over explicit recon:true and creates no job at all.
    const optedOpen = await openTool.execute({ path: sourceA, recon: true }, execOptOut);
    assert.equal(optedOpen.ok, true, JSON.stringify(optedOpen));
    assert.equal(optedOpen.reconnaissance, undefined);
    assert.equal(optedOpen.reconJobId, undefined);
    assert.equal(optedOpen.indexing.state, 'structure_only');
    assert.match(optedOpen.notice, /opted out/);
    assertToolOutputConforms(openTool, optedOpen);
    assert.deepEqual(reconCounts(dbPath), { jobs: 0, observations: 0, snapshots: 0 });
    assert.ok(optoutQueries.some((query) => query.sessionId === 'session-opt-out' && typeof query.turnId === 'string'), 'the host callback receives host-owned session/turn ids');
    assert.ok(audit.some((event) => event.type === 'opt-out' && event.source === 'host' && event.reason === 'opted_out' && event.sessionId === 'session-opt-out'));
    assert.ok(audit.some((event) => event.type === 'decision' && event.reason === 'opted_out' && event.enabled === false), 'refusing explicit recon:true because of host opt-out is audited');
    const statusAfterOptOut = await service.status();
    assert.equal(statusAfterOptOut.recon.preference, true, 'a host/session opt-out does not rewrite the user preference');
    assert.equal(statusAfterOptOut.recon.effectiveEnabled, true);

    // Automatic overview in the opted-out session also skips (this is not a one-call flag mutation).
    const optedOverview = await overviewTool.execute({ mediaId: optedOpen.mediaId }, execOptOut);
    assert.equal(optedOverview.ok, true, JSON.stringify(optedOverview));
    assert.equal(optedOverview.reconnaissance, undefined);
    assert.match(optedOverview.notice, /opted out/);
    assert.equal(reconCounts(dbPath).jobs, 0);

    // The same preference + gate in another session still runs automatic recon normally.
    const normalOpen = await openTool.execute({ path: sourceB }, execNormal);
    assert.equal(normalOpen.ok, true, JSON.stringify(normalOpen));
    assert.equal(normalOpen.reconnaissance.status, 'partial');
    assert.match(normalOpen.reconJobId, /^recon_/);
    assert.equal(reconCounts(dbPath).jobs, 1);
    assertToolOutputConforms(openTool, normalOpen);

    // Per-call recon:false in a normal session skips without creating a job and is audited as a call opt-out.
    const callOptOut = await openTool.execute({ path: sourceA, recon: false }, execNormal);
    assert.equal(callOptOut.ok, true, JSON.stringify(callOptOut));
    assert.equal(callOptOut.reconnaissance, undefined);
    assert.equal(callOptOut.reconJobId, undefined);
    assert.equal(callOptOut.indexing.state, 'structure_only');
    assert.match(callOptOut.notice, /recon:false/);
    assert.equal(reconCounts(dbPath).jobs, 1, 'recon:false never creates a job');
    assert.ok(audit.some((event) => event.type === 'opt-out' && event.source === 'call' && event.reason === 'recon_false' && event.sessionId === 'session-normal'));
    const normalOverviewOptOut = await overviewTool.execute({ mediaId: callOptOut.mediaId, recon: false }, execNormal);
    assert.equal(normalOverviewOptOut.ok, true, JSON.stringify(normalOverviewOptOut));
    assert.equal(normalOverviewOptOut.reconnaissance, undefined);
    assert.match(normalOverviewOptOut.notice, /recon:false/);
    assert.equal(reconCounts(dbPath).jobs, 1);

    // Subsequent calls are unaffected: automatic recon on the same media now starts.
    const normalOpenAgain = await openTool.execute({ path: sourceA }, execNormal);
    assert.equal(normalOpenAgain.ok, true, JSON.stringify(normalOpenAgain));
    assert.equal(normalOpenAgain.reconnaissance.status, 'partial');
    assert.equal(normalOpenAgain.mediaId, callOptOut.mediaId);
    assert.notEqual(normalOpenAgain.reconJobId, normalOpen.reconJobId);
    assert.equal(reconCounts(dbPath).jobs, 2);

    // Even with the user preference switched off, the opted-out session gets the same honest opt-out notice and no job.
    await service.setReconEnabled(false);
    const optOutOff = await openTool.execute({ path: sourceB, recon: true }, execOptOut);
    assert.equal(optOutOff.ok, true, JSON.stringify(optOutOff));
    assert.equal(optOutOff.reconnaissance, undefined);
    assert.match(optOutOff.notice, /opted out/);
    assert.match(optOutOff.notice, /host or session opted out/);
    assert.equal(reconCounts(dbPath).jobs, 2);
    const enabledAgain = await service.setReconEnabled(true);
    assert.equal(enabledAgain.recon.effectiveEnabled, true);

    assertContentFreeAudit(audit, [workspace, sourceA, sourceB, 'opted-a.mkv', 'opted-b.mkv', 'Do not analyse', 'Please open']);
    for (const event of audit.filter((entry) => entry.reason === 'recon_false')) assert.equal(event.sessionId, 'session-normal');
  } finally {
    await mounted.dispose();
    cleanupDir(mounted.home);
    cleanupDir(workspace);
  }
});

test('host opt-out callback failure fails closed; MediaService validates settings arguments before calling administration', async () => {
  const calls = [];
  const audit = [];
  const administration = {
    async recon(input, ctx) { calls.push({ input, ctx }); return { ok: true, preference: false, gatePassed: true, effectiveEnabled: false, reason: 'disabled', activeJobs: 0, queuedJobs: 0, cancelledJobIds: ['recon-1'] }; },
    async runtime() { return { generatedAt: new Date().toISOString(), ready: true, degraded: [], selectedTier: 'light', selectedRuntime: '', installedArtifacts: [], speechAvailable: false, tagAvailable: false, semanticSearchAvailable: false, notice: 'status', recon: { preference: false, gatePassed: true, effectiveEnabled: false, reason: 'disabled', activeJobs: 0, queuedJobs: 0 } }; },
  };
  const service = new MediaService({ administration, reconAudit: (event) => audit.push(event) });
  await assert.rejects(service.setReconEnabled('true'), (error) => error instanceof MediaError && error.code === 'MEDIA_INVALID_INPUT');
  await assert.rejects(service.setReconEnabled(), (error) => error instanceof MediaError && error.code === 'MEDIA_INVALID_INPUT');
  await assert.rejects(service.setReconEnabled(false, 1), (error) => error instanceof MediaError && error.code === 'MEDIA_INVALID_INPUT');
  assert.equal(calls.length, 0, 'invalid arguments never reach administration');
  assert.equal(audit.every((event) => event.reason === 'invalid_input' && event.type === 'decision'), true);
  const status = await service.setReconEnabled(false);
  assert.equal(calls.length, 1, 'one admin set-preference action');
  assert.deepEqual(calls[0].input, { action: 'set-preference', enabled: false });
  assert.equal(calls[0].ctx.purpose, 'admin');
  assert.equal(calls[0].ctx.actor.roles.includes('media-admin'), true);
  assert.equal(status.recon.preference, false);
  assert.ok(audit.some((event) => event.type === 'preference' && event.enabled === false && event.reason === 'disabled' && event.jobIds?.[0] === 'recon-1'));

  // Host opt-out callback throwing fails closed: the tool wrapper passes reconOptOut:true and audits host opt-out.
  const workspace = makeTempDir('dsh-media-recon-optout-fail-workspace-');
  const source = copyFixture(workspace, 'tiny-2s.mkv', 'fail-closed.mkv');
  const tools = makeFakeTools();
  const audit2 = [];
  const mounted = await mountMedia({
    config: { reconWaitMs: 500 },
    tools, attachments: makeFakeAttachments({}), llm: makeFakeLlm({ 'fake-vision': ['text', 'image'] }),
    runtimeOptions: {
      reconGatePassed: true,
      reconOptOut: () => { throw new Error('host session state unavailable'); },
      reconAudit: (event) => audit2.push(event),
      workerEnvironment: quietWorkerEnv(),
    },
  });
  try {
    const exec = makeExec({ cwd: workspace, text: 'Please open "' + source + '".', model: 'fake-vision' });
    const opened = await tools.get('media_open').execute({ path: source, recon: true }, exec);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.equal(opened.reconnaissance, undefined, 'a failed host opt-out lookup fails closed and starts no recon');
    assert.match(opened.notice, /opted out/);
    assert.equal(reconCounts(join(mounted.dataDir, 'media.sqlite')).jobs, 0);
    assert.ok(audit2.some((event) => event.type === 'opt-out' && event.source === 'host' && event.reason === 'opted_out'));
    assertContentFreeAudit(audit2, [workspace, source, 'host session state unavailable']);
  } finally {
    await mounted.dispose();
    cleanupDir(mounted.home);
    cleanupDir(workspace);
  }
});

test('a host preference write failure rolls the live worker value back, audits persist_failed and never silently keeps the new state', async () => {
  const calls = [];
  const audit = [];
  let livePreference = true;
  let failPersist = true;
  const administration = {
    async recon(input) {
      calls.push(input);
      if (input.action === 'set-preference') livePreference = input.enabled === true;
      return { ok: true, preference: livePreference, gatePassed: true, effectiveEnabled: livePreference, activeJobs: 0, queuedJobs: 0, cancelledJobIds: [] };
    },
    async runtime() {
      return {
        generatedAt: new Date().toISOString(), ready: true, degraded: [], selectedTier: 'light', selectedRuntime: '', installedArtifacts: [],
        speechAvailable: false, tagAvailable: false, semanticSearchAvailable: false, notice: 'status',
        recon: { preference: livePreference, gatePassed: true, effectiveEnabled: livePreference, activeJobs: 0, queuedJobs: 0 },
      };
    },
  };
  const service = new MediaService({
    administration,
    reconAudit: (event) => audit.push(event),
    persistReconEnabled: () => {
      if (failPersist) throw new Error('disk full at C:\\private\\recon-preference.json');
    },
  });
  // Seed the last known worker state so the rollback has a previous value to restore.
  await service.status();
  assert.equal((await service.getStatus()).recon.preference, true);
  await assert.rejects(service.setReconEnabled(false), (error) => error instanceof MediaError && error.code === 'MEDIA_WRITE_FAILED');
  assert.deepEqual(calls.map((input) => [input.action, input.enabled]), [['set-preference', false], ['set-preference', true]],
    'the worker value is restored after the host could not persist the preference');
  assert.equal(livePreference, true, 'the live worker preference ends at the previous value');
  const failure = audit.find((event) => event.reason === 'persist_failed');
  assert.equal(typeof failure, 'object');
  assert.equal(failure.type, 'decision');
  assert.equal(failure.source, 'settings');
  assert.equal(failure.enabled, false);
  assertContentFreeAudit(audit, ['disk full', 'C:\\private', 'recon-preference.json']);

  // Once persistence works again the same switch applies and is audited as a preference event.
  failPersist = false;
  const off = await service.setReconEnabled(false);
  assert.equal(off.recon.preference, false);
  assert.equal(off.recon.effectiveEnabled, false);
  assert.equal(livePreference, false);

  // A throwing audit sink never changes the decision or surfaces to the Settings caller.
  const silent = new MediaService({
    administration,
    reconAudit: () => { throw new Error('audit sink unavailable'); },
    persistReconEnabled: () => {},
  });
  const on = await silent.setReconEnabled(true);
  assert.equal(on.recon.preference, true, 'an audit failure must not alter the applied preference');
});
