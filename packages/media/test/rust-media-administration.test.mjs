import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DomainError } from 'dsh-copilot-contracts';
import { MediaWorkerSupervisor, defaultMediaWorkerBinaryPath, methodPolicy } from '../dist/infrastructure/media-worker/index.js';
import { RustMediaAdministration } from '../dist/adapters/rust-media-administration.js';
import { RustMediaModule } from '../dist/adapters/rust-media-module.js';

const manifestPath = fileURLToPath(new URL('../model-manifest.json', import.meta.url));
const goldenPath = fileURLToPath(new URL('../../../crates/dsh-copilot-media-worker/tests/media-admin-methods-v1.json', import.meta.url));
const fixture = fileURLToPath(new URL('../../../crates/dsh-copilot-media-worker/tests/fixtures/tiny-2s.mkv', import.meta.url));
const actor = { principal: { id: 'owner', kind: 'owner' }, scopes: [{ kind: 'session', id: 'session-1' }], isSubagent: false, roles: ['media-admin'] };
function adminCtx(requestId) { return { actor, purpose: 'admin', requestId }; }

test('RustMediaAdministration drives worker-owned runtime and maintenance methods and maps failures', async () => {
  assert.ok(existsSync(defaultMediaWorkerBinaryPath()), 'test runner builds the real worker binary first');
  const dir = mkdtempSync(join(tmpdir(), 'dsh-rust-media-admin-'));
  const worker = new MediaWorkerSupervisor({ idleTimeoutMs: 0, stopGraceMs: 120, env: { DSH_MEDIA_DB_PATH: join(dir, 'media.sqlite'), DSH_MEDIA_MODEL_MANIFEST: manifestPath } });
  const admin = new RustMediaAdministration(worker);
  try {
    const status = await admin.runtime({ action: 'status' }, adminCtx('node-admin-1'));
    assert.equal(status.selectedTier, 'light');
    assert.equal(status.ready, true);
    assert.deepEqual(status.installedArtifacts, []);
    assert.equal(JSON.stringify(status).includes(dir), false, 'status must not leak worker paths');
    const switched = await admin.runtime({ action: 'select-tier', tierId: 'balanced' }, adminCtx('node-admin-2'));
    assert.equal(switched.selectedTier, 'balanced');
    await assert.rejects(admin.runtime({ action: 'select-tier', tierId: 'nope' }, adminCtx('node-admin-3')), (error) => error instanceof DomainError && error.code === 'MEDIA_INVALID_INPUT');
    await assert.rejects(admin.runtime({ action: 'download', artifactId: 'whisper-turbo-q5_0' }, adminCtx('node-admin-4')), (error) => error instanceof DomainError && error.code === 'MEDIA_CONFIRMATION_REQUIRED');
    await assert.rejects(admin.runtime({ action: 'status' }, { ...adminCtx('node-admin-5'), deadline: '2000-01-01T00:00:00.000Z' }), (error) => error instanceof DomainError && error.code === 'MEDIA_TIMEOUT');
    const migration = await admin.maintain({ action: 'migration-status' }, adminCtx('node-admin-6'));
    assert.equal(migration.ok, true);
    assert.equal(migration.report.schemaVersion, 11);
    const maintenance = await admin.maintain({ action: 'run-maintenance' }, adminCtx('node-admin-7'));
    assert.equal(maintenance.status, 'completed');
    const audit = await admin.maintain({ action: 'list-cleanup-audit' }, adminCtx('node-admin-8'));
    assert.ok(audit.audit.some((entry) => entry.trigger === 'maintenance'));
    await assert.rejects(admin.index({ mediaId: 'm', index: 'search', action: 'status' }, adminCtx('node-admin-9')), (error) => error instanceof DomainError && error.code === 'MEDIA_NOT_FOUND');
  } finally { await worker.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('RustMediaAdministration exposes index, music, inspect delivery and light analysis through the real worker', async () => {
  assert.ok(existsSync(defaultMediaWorkerBinaryPath()), 'test runner builds the real worker binary first');
  const dir = mkdtempSync(join(tmpdir(), 'dsh-rust-media-admin-capabilities-'));
  const source = join(dir, 'tiny.mkv');
  copyFileSync(fixture, source);
  const worker = new MediaWorkerSupervisor({ idleTimeoutMs: 0, stopGraceMs: 120, env: { DSH_MEDIA_DB_PATH: join(dir, 'media.sqlite'), DSH_MEDIA_MODEL_MANIFEST: manifestPath } });
  const admin = new RustMediaAdministration(worker);
  const module = new RustMediaModule(worker);
  const toolCtx = (requestId) => ({ actor: { ...actor, roles: ['media-user'] }, purpose: 'tool', requestId, turnId: 'turn-1', inputs: [{ kind: 'local_path', locator: source, hostPath: source, displayName: 'fixture' }], imageCapability: 'supported' });
  try {
    const opened = await module.open({ source: { kind: 'local_path', locator: source } }, toolCtx('node-admin-open-1'));
    assert.equal(opened.status, 'opened');
    const searchStatus = await admin.index({ mediaId: opened.mediaId, index: 'search', action: 'status' }, adminCtx('node-admin-index-status-1'));
    assert.equal(searchStatus.ok, true);
    assert.equal(searchStatus.state, 'missing');
    const searchRebuilt = await admin.index({ mediaId: opened.mediaId, index: 'search', action: 'rebuild' }, adminCtx('node-admin-index-rebuild-1'));
    assert.equal(searchRebuilt.ok, true);
    assert.equal(searchRebuilt.rebuilt, true);
    assert.equal(searchRebuilt.state, 'ready');
    const embeddingStatus = await admin.index({ mediaId: opened.mediaId, index: 'embedding', action: 'status' }, adminCtx('node-admin-index-status-2'));
    assert.equal(embeddingStatus.ok, true);
    assert.equal(embeddingStatus.state, 'missing');
    const embeddingRebuild = await admin.index({ mediaId: opened.mediaId, index: 'embedding', action: 'rebuild' }, adminCtx('node-admin-index-rebuild-2'));
    assert.equal(embeddingRebuild.ok, false, 'no embedding adapter is configured in this worker');

    const work = await admin.music({ action: 'register-work', payload: { title: 'Declared work', creators: ['Creator'], source: { kind: 'user_declared', reference: 'user:1' } } }, adminCtx('node-admin-music-1'));
    assert.equal(work.ok, true);
    assert.match(work.record.musicWorkId, /^mwk_/);
    const recording = await admin.music({ action: 'register-recording', payload: { musicWorkId: work.record.musicWorkId, title: 'Studio recording', source: { kind: 'trusted_catalog', externalId: 'cat:1' } } }, adminCtx('node-admin-music-2'));
    assert.match(recording.record.recordingId, /^rec_/);
    const link = await admin.music({ action: 'link-recording', payload: { recordingId: recording.record.recordingId, mediaId: opened.mediaId, startMs: 0, endMs: 1500, source: { kind: 'user_declared' } } }, adminCtx('node-admin-music-3'));
    assert.match(link.record.linkId, /^rln_/);
    const exported = await admin.music({ action: 'export-domain', payload: { mediaId: opened.mediaId } }, adminCtx('node-admin-music-4'));
    assert.equal(exported.export.schemaVersion, 1);
    assert.equal(exported.export.works.length, 1);
    assert.equal(exported.export.recordings.length, 1);
    assert.equal(exported.export.links.length, 1);
    assert.equal(exported.export.assets[0].recordingIds[0], recording.record.recordingId);
    await assert.rejects(admin.music({ action: 'register-work', payload: { title: 'bad', source: { kind: 'automatic_observation' } } }, adminCtx('node-admin-music-5')), (error) => error instanceof DomainError && error.code === 'MEDIA_INVALID_INPUT');

    const inspectCtx = toolCtx('node-admin-inspect-1');
    const inspected = await module.inspect({ mediaId: opened.mediaId, range: { startMs: 0, endMs: 1500 }, fps: 1, resolution: '80x60', deferDelivery: true }, inspectCtx);
    assert.ok(inspected.frames.length > 0);
    const confirmed = await admin.inspectDelivery({ action: 'confirm', requestId: inspectCtx.requestId, delivered: { modalities: ['frames'], coverageUnknown: false, frames: inspected.frames.map((frame) => ({ index: frame.index, atMs: frame.atMs, width: frame.width, height: frame.height, artifactId: frame.artifact.artifactId })) } }, adminCtx('node-admin-delivery-1'));
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.requestId, inspectCtx.requestId);
    const rejected = await admin.inspectDelivery({ action: 'reject', requestId: inspectCtx.requestId, errorCode: 'MEDIA_CANCELLED' }, adminCtx('node-admin-delivery-2'));
    assert.equal(rejected.ok, true);
    assert.equal(rejected.code, 'MEDIA_CANCELLED');
    await assert.rejects(admin.inspectDelivery({ action: 'confirm', requestId: 'node-admin-missing-request', delivered: { modalities: [], coverageUnknown: false } }, adminCtx('node-admin-delivery-3')), (error) => error instanceof DomainError && error.code === 'MEDIA_NOT_FOUND');

    const analysis = await admin.analyze({ action: 'rerun', target: 'light', mediaId: opened.mediaId }, adminCtx('node-admin-analyze-1'));
    assert.equal(analysis.ok, true);
    assert.equal(analysis.status, 'complete');
    assert.match(analysis.jobId, /^tsk_/);
    const progress = [];
    const progressed = await admin.analyze({ action: 'rerun', target: 'light', mediaId: opened.mediaId }, adminCtx('node-admin-analyze-progress'), { onProgress: (event) => progress.push(event) });
    assert.equal(progressed.status, 'complete');
    assert.ok(progress.length > 0, 'a host job credit channel receives real stage progress');
    assert.ok(progress.every((event) => event.kind === 'light_analysis' && typeof event.taskId === 'string' && event.taskId.startsWith('tsk_') && typeof event.stage === 'string'));
    assert.equal(progress.at(-1).status, 'complete');
    assert.equal(progress.at(-1).progress, 1);
    await assert.rejects(admin.analyze({ action: 'rerun', target: 'speech', mediaId: opened.mediaId }, adminCtx('node-admin-analyze-2')), (error) => error instanceof DomainError && error.code === 'MEDIA_NOT_INSTALLED');
    await assert.rejects(admin.analyze({ action: 'rerun', target: 'speakers', mediaId: opened.mediaId }, adminCtx('node-admin-analyze-3')), (error) => error instanceof DomainError && error.code === 'MEDIA_NOT_INSTALLED');
    await assert.rejects(admin.analyze({ action: 'rerun', target: 'tags', mediaId: opened.mediaId }, adminCtx('node-admin-analyze-4')), (error) => error instanceof DomainError && error.code === 'MEDIA_NOT_INSTALLED');
    await assert.rejects(admin.analyze({ action: 'rerun', target: 'diarization', mediaId: opened.mediaId }, adminCtx('node-admin-analyze-5')), (error) => error instanceof DomainError && error.code === 'MEDIA_NOT_INSTALLED');
  } finally { await worker.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('media admin method golden matches worker method policy on both ends', () => {
  const golden = JSON.parse(readFileSync(goldenPath, 'utf8'));
  assert.equal(golden.protocolVersion, 1);
  assert.equal(golden.schemaVersion, 2);
  assert.equal(golden.mediaContractVersion, 2);
  for (const entry of golden.methods) {
    const policy = methodPolicy(entry.name);
    assert.equal(policy.idempotent, entry.idempotent, entry.name + ' idempotent policy');
    assert.equal(policy.requiresIdempotencyKey, entry.requiresIdempotencyKey, entry.name + ' key policy');
  }
  assert.deepEqual(golden.methods.map((entry) => entry.name), ['media.admin.runtime', 'media.admin.maintain', 'media.admin.index', 'media.admin.analyze', 'media.admin.music', 'media.admin.inspectDelivery', 'media.admin.access', 'media.admin.recon']);
});

test('RustMediaAdministration transfers recon status/preference through media.admin.recon with strict argument validation', async () => {
  assert.ok(existsSync(defaultMediaWorkerBinaryPath()), 'test runner builds the real worker binary first');
  const dir = mkdtempSync(join(tmpdir(), 'dsh-rust-media-admin-recon-'));
  const worker = new MediaWorkerSupervisor({ idleTimeoutMs: 0, stopGraceMs: 120, env: { DSH_MEDIA_DB_PATH: join(dir, 'media.sqlite'), DSH_MEDIA_MODEL_MANIFEST: manifestPath } });
  const admin = new RustMediaAdministration(worker);
  try {
    const initial = await admin.recon({ action: 'status' }, adminCtx('node-recon-admin-status-1'));
    assert.deepEqual(initial, { ok: true, preference: true, gatePassed: false, effectiveEnabled: false, reason: 'gate_unavailable', activeJobs: 0, queuedJobs: 0, cancelledJobIds: [] });
    const runtime = await admin.runtime({ action: 'status' }, adminCtx('node-recon-admin-runtime-1'));
    assert.deepEqual(runtime.recon, { preference: true, gatePassed: false, effectiveEnabled: false, reason: 'gate_unavailable', activeJobs: 0, queuedJobs: 0 },
      'runtime status carries the same live recon projection as the admin status action');
    await assert.rejects(admin.recon({ action: 'status', bogus: true }, adminCtx('node-recon-admin-bad-1')), (error) => error instanceof DomainError && error.code === 'MEDIA_INVALID_INPUT');
    await assert.rejects(admin.recon({ action: 'set-preference' }, adminCtx('node-recon-admin-bad-2')), (error) => error instanceof DomainError && error.code === 'MEDIA_INVALID_INPUT');
    await assert.rejects(admin.recon({ action: 'set-preference', enabled: 'false' }, adminCtx('node-recon-admin-bad-3')), (error) => error instanceof DomainError && error.code === 'MEDIA_INVALID_INPUT');
    await assert.rejects(admin.recon({ action: 'set-preference', enabled: false, sessionId: 'session-1' }, adminCtx('node-recon-admin-bad-4')), (error) => error instanceof DomainError && error.code === 'MEDIA_INVALID_INPUT');
    await assert.rejects(admin.recon({ action: 'cancel' }, adminCtx('node-recon-admin-bad-5')), (error) => error instanceof DomainError && error.code === 'MEDIA_INVALID_INPUT');
    const off = await admin.recon({ action: 'set-preference', enabled: false }, adminCtx('node-recon-admin-off'));
    assert.equal(off.ok, true);
    assert.equal(off.preference, false);
    assert.equal(off.gatePassed, false);
    assert.equal(off.effectiveEnabled, false);
    assert.equal(off.reason, 'disabled');
    assert.deepEqual(off.cancelledJobIds, []);
    const offRuntime = await admin.runtime({ action: 'status' }, adminCtx('node-recon-admin-runtime-2'));
    assert.equal(offRuntime.recon.preference, false);
    assert.equal(offRuntime.recon.reason, 'disabled');
    const on = await admin.recon({ action: 'set-preference', enabled: true }, adminCtx('node-recon-admin-on'));
    assert.equal(on.preference, true);
    assert.equal(on.gatePassed, false);
    assert.equal(on.effectiveEnabled, false, 'saving true cannot open the publication gate');
    assert.equal(on.reason, 'gate_unavailable');
    const unauthorizedCtx = { actor: { principal: { id: 'user', kind: 'user' }, scopes: [], isSubagent: false, roles: ['media-user'] }, purpose: 'admin', requestId: 'node-recon-admin-unauth' };
    await assert.rejects(admin.recon({ action: 'status' }, unauthorizedCtx), (error) => error instanceof DomainError && error.code === 'MEDIA_SOURCE_UNAUTHORIZED');
  } finally { await worker.close(); rmSync(dir, { recursive: true, force: true }); }
});
