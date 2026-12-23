import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MediaService, MediaError, MEDIA_SCHEMA_MIGRATIONS } from '../dist/index.js';
import {
  cleanupDir, makeTempDir, makeWavFile, makeIds, makeClock, audioProbeResult, videoProbeResult,
  makeFakeProbe, makeAudioAnalyzer, makeSpeechAnalyzer, waitUntil, mountMedia,
} from '../test-support/harness.mjs';

function auth(localPaths = [], attachments = []) {
  return { turnId: 'turn-1', localPaths, attachments, cwd: null };
}

function workspace() {
  const dir = makeTempDir('dsh-media-retention-');
  const mediaDir = join(dir, 'media');
  mkdirSync(mediaDir, { recursive: true });
  const dataDir = join(dir, 'data');
  const wav = join(mediaDir, 'sample.wav');
  const made = makeWavFile(wav, { durationMs: 1200, toneMs: 500 });
  return { dir, mediaDir, dataDir, wav, ...made };
}

function makeService({ dataDir, probe, analyzers = [], speechAnalyzer, frameExtractor, config = {}, dependencies = {}, clock = makeClock(), ids = makeIds() } = {}) {
  const service = new MediaService({
    dataDir, config,
    dependencies: { clock: clock.clock, ids, probe, analyzers, ...(speechAnalyzer === undefined ? {} : { speechAnalyzer }), ...(frameExtractor === undefined ? {} : { frameExtractor }), ...dependencies },
  });
  return { service, clock, ids };
}

async function expectCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof MediaError, 'expected MediaError, got ' + error?.name);
    assert.equal(error.code, code);
    return true;
  });
}

function listFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full)); else out.push(full);
  }
  return out;
}

function fakeFrameExtractor({ onExtract } = {}) {
  return {
    id: 'fake-retention-frames', version: '1',
    async extract(input) {
      if (onExtract) await onExtract(input);
      return { frames: [{ pts: 0, targetMs: 0, frameIndex: 0, width: 16, height: 16, mediaType: 'image/png', data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]) }], truncated: false };
    },
    async dispose() {},
  };
}

test('TTL retention is configurable and uses the controllable clock; expired assets purge through a scheduled-ready maintenance run', async () => {
  const w = workspace();
  const clock = makeClock('2030-01-02T03:04:05.000Z');
  const { service } = makeService({ dataDir: w.dataDir, probe: makeFakeProbe(audioProbeResult()), analyzers: [makeAudioAnalyzer()], clock, config: { retentionTtlMs: 1000, maintenanceIntervalMs: 0 } });
  try {
    assert.equal(service.getStatus().retention.ttlMs, 1000);
    assert.equal(service.getMaintenanceStatus().scheduler.configured, false);
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const status = service.getMaintenanceStatus();
    assert.equal(status.ttlMs, 1000);
    assert.equal(status.lastRun, null);

    clock.advance(999);
    const early = await service.runMaintenance();
    assert.equal(early.outcome, 'completed');
    assert.deepEqual(early.expiredAssetIds, []);
    assert.equal(early.purged.length, 0);
    assert.equal(service.getStatus().counts.assets, 1);

    clock.advance(1);
    const due = await service.runMaintenance();
    assert.equal(due.trigger, 'manual');
    assert.deepEqual(due.expiredAssetIds, [opened.mediaId]);
    assert.equal(due.purged.length, 1);
    assert.equal(due.purged[0].status, 'completed');
    assert.equal(due.purged[0].trigger, 'ttl');
    assert.equal(due.purged[0].existed, true);
    assert.equal(service.getStatus().counts.assets, 0);
    assert.equal(existsSync(w.wav), true, 'TTL cleanup must never delete the original file');
    assert.equal(statSync(w.wav).size, w.bytes);

    const audits = await service.listCleanupAudit();
    assert.equal(audits.length, 1);
    assert.equal(audits[0].mediaId, opened.mediaId);
    assert.equal(audits[0].trigger, 'ttl');
    assert.equal(audits[0].outcome, 'completed');
    assert.ok(audits[0].removed.evidence > 0);
    const auditText = JSON.stringify(audits);
    assert.equal(auditText.includes('sample.wav'), false, 'cleanup audit is content-free (no path)');
    assert.equal(auditText.includes(w.mediaDir), false);
    assert.equal(auditText.includes('silence'), false, 'cleanup audit is content-free (no media text)');

    const again = await service.runMaintenance();
    assert.deepEqual(again.expiredAssetIds, []);
    assert.equal((await service.listCleanupAudit()).length, 1, 'repeated maintenance does not duplicate the audit');

    const afterStatus = service.getMaintenanceStatus();
    assert.equal(afterStatus.totals.runs, 1);
    assert.equal(afterStatus.totals.deletedAssets, 1);
    assert.equal(afterStatus.lastRun?.runId, again.runId);
  } finally {
    service.close();
    cleanupDir(w.dir);
  }
});

test('purgeMedia is an idempotent transactional cascade that removes evidence, coverage, requests, indexes and real frame cache files; only a content-free audit remains', async () => {
  const w = workspace();
  const videoProbe = videoProbeResult({ durationMs: 5000 });
  const extractor = fakeFrameExtractor();
  const { service } = makeService({
    dataDir: w.dataDir, probe: makeFakeProbe(videoProbe), analyzers: [makeAudioAnalyzer()],
    speechAnalyzer: makeSpeechAnalyzer(), frameExtractor: extractor,
    config: { speechAutoConfirmMs: 60_000 },
  });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const speechRead = await service.readMedia({ mediaId: opened.mediaId, startMs: 0, endMs: 1200, modalities: ['speech'], confirm: true });
    assert.ok(speechRead.items.length > 0);
    const found = await service.searchMedia({ mediaId: opened.mediaId, query: 'spoken' });
    assert.equal(found.ok, true);
    const inspected = await service.inspectMedia({ mediaId: opened.mediaId, startMs: 0, endMs: 1000, modalities: ['frames'], fps: 1 }, { imageCapability: 'supported' });
    assert.equal(inspected.frames.length, 1);
    assert.ok(service.getStatus().counts.evidence > 0);
    const beforeFiles = listFiles(join(w.dataDir, 'cache'));
    assert.ok(beforeFiles.length > 0, 'inspect must have written real frame cache files');
    const evidenceId = speechRead.items[0].evidenceId;
    const evidenceBefore = await service.getEvidence(evidenceId);

    const pendingPurge = service.purgeMedia(opened.mediaId);
    const during = service.getMaintenanceStatus();
    assert.equal(during.activeCleanups.length, 1, 'cleanup in progress is observable');
    assert.equal(during.activeCleanups[0].mediaId, opened.mediaId);
    const result = await pendingPurge;
    const afterPurgeStatus = service.getMaintenanceStatus();
    assert.equal(afterPurgeStatus.activeCleanups.length, 0);
    assert.equal(afterPurgeStatus.lastCleanup?.auditId, result.auditId);
    assert.equal(afterPurgeStatus.lastCleanup?.status, 'completed');
    assert.equal((await service.checkConsistency()).healthy, true, 'no orphan rows or cache entries remain after cascade');
    assert.equal(result.ok, true);
    assert.equal(result.existed, true);
    assert.equal(result.alreadyDeleted, false);
    assert.equal(result.status, 'completed');
    assert.ok(result.auditId.startsWith('cln_'));
    assert.equal(result.removed.assets, 1);
    assert.ok(result.removed.evidence > 0);
    assert.ok(result.removed.coverage > 0);
    assert.ok(result.removed.requests > 0);
    assert.ok(result.removed.samplingPlans > 0);
    assert.ok(result.removed.inspectFrames >= 1);
    assert.ok(result.removed.speechJobs >= 1);
    assert.ok(result.removed.searchDocuments > 0);
    assert.equal(result.boundary.originalMediaTouched, false);
    assert.equal(result.boundary.dshAttachmentsTouched, false);
    assert.equal(result.boundary.sessionLogsTouched, false);
    assert.equal(result.boundary.memoryTouched, false);
    assert.match(result.boundary.notice, /never deletes or modifies the original media file, DSH attachments, Session logs/i);
    assert.equal(result.cache.framesDirectoryExisted, true);
    assert.ok(result.cache.removedFiles > 0);
    assert.equal(result.cache.failedFiles, 0);

    const counts = service.getStatus().counts;
    assert.deepEqual(counts, { assets: 0, streams: 0, evidence: 0, coverage: 0, tasks: 0, requests: 0 });
    assert.equal(await service.getEvidence(evidenceId), undefined);
    await expectCode(service.getMediaOverview({ mediaId: opened.mediaId }), 'MEDIA_NOT_FOUND');
    await expectCode(service.listRequests(opened.mediaId), 'MEDIA_NOT_FOUND');
    await expectCode(service.listSamplingPlans(opened.mediaId), 'MEDIA_NOT_FOUND');
    assert.equal(listFiles(join(w.dataDir, 'cache')).length, 0, 'all real per-asset frame cache files were removed');
    assert.equal(existsSync(w.wav), true, 'original media is untouched');
    assert.equal(statSync(w.wav).size, w.bytes);
    assert.deepEqual(await service.getEvidence(evidenceId), undefined);

    const audit = await service.listCleanupAudit();
    assert.equal(audit.length, 1);
    assert.equal(audit[0].outcome, 'completed');
    assert.equal(audit[0].cacheRemovedFiles, result.cache.removedFiles);
    assert.ok(audit[0].cacheRemovedBytes > 0);
    const auditText = JSON.stringify(audit);
    assert.equal(auditText.includes('sample.wav'), false);
    assert.equal(auditText.includes('spoken 0'), false);

    const again = await service.purgeMedia(opened.mediaId);
    assert.equal(again.existed, false);
    assert.equal(again.alreadyDeleted, true);
    assert.equal((await service.listCleanupAudit()).length, 1);
    assert.equal(await service.deleteMedia(opened.mediaId), false, 'existing boolean API stays idempotent');
    assert.equal(service.getStatus().counts.assets, 0);

    // Restart persistence: the audit/tombstone survive a fresh service on the same SQLite file.
    service.close();
    const reopened = makeService({ dataDir: w.dataDir, probe: makeFakeProbe(audioProbeResult()) });
    try {
      assert.equal((await reopened.service.listCleanupAudit()).length, 1);
      await expectCode(reopened.service.getMediaOverview({ mediaId: opened.mediaId }), 'MEDIA_NOT_FOUND');
      assert.equal(reopened.service.getStatus().counts.assets, 0);
    } finally { reopened.service.close(); }
  } finally {
    try { service.close(); } catch { /* already closed */ }
    cleanupDir(w.dir);
  }
});

test('delete fences in-flight speech and inspect derivations: a late generator cannot write back evidence, index or cache rows', async () => {
  const w = workspace();
  let releaseResolve;
  const release = new Promise((resolve) => { releaseResolve = resolve; });
  let startedResolve;
  const started = new Promise((resolve) => { startedResolve = resolve; });
  const speechAnalyzer = makeSpeechAnalyzer({
    respond: async (input) => {
      startedResolve();
      await release;
      return { analyzed: { ...input.window }, segments: [{ startMs: input.window.startMs, endMs: input.window.endMs, text: 'late transcript', confidence: 0.5, basis: 'observed' }] };
    },
  });
  let extractStartedResolve;
  const extractStarted = new Promise((resolve) => { extractStartedResolve = resolve; });
  let releaseExtractResolve;
  const releaseExtract = new Promise((resolve) => { releaseExtractResolve = resolve; });
  const extractor = {
    id: 'fake-blocked-frames', version: '1',
    async extract() {
      extractStartedResolve();
      await releaseExtract;
      return { frames: [{ pts: 0, targetMs: 0, frameIndex: 0, width: 16, height: 16, mediaType: 'image/png', data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]) }], truncated: false };
    },
    async dispose() {},
  };
  const { service } = makeService({
    dataDir: w.dataDir, probe: makeFakeProbe(videoProbeResult({ durationMs: 5000 })), analyzers: [makeAudioAnalyzer()],
    speechAnalyzer, frameExtractor: extractor,
  });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const rerun = await service.rerunSpeechAnalysis(opened.mediaId, {});
    assert.equal(rerun.ok, true);
    await started;
    const beforeEvidence = service.getStatus().counts.evidence;
    const deleted = await service.purgeMedia(opened.mediaId);
    assert.equal(deleted.existed, true);
    assert.equal(service.getStatus().counts.evidence, 0);
    assert.equal(service.getStatus().counts.assets, 0);

    releaseResolve();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(service.getStatus().counts.assets, 0, 'in-flight speech job must not resurrect evidence after delete');
    assert.equal(service.getStatus().counts.evidence, 0);
    assert.equal(service.getStatus().counts.coverage, 0);
    assert.equal((await service.listCleanupAudit()).length, 1);
    assert.ok(beforeEvidence > 0);

    // Same fencing for a frame inspection that is awaiting extraction when delete happens.
    const w2 = workspace();
    const service2 = new MediaService({
      dataDir: w2.dataDir,
      dependencies: { clock: makeClock().clock, ids: makeIds(), probe: makeFakeProbe(videoProbeResult({ durationMs: 5000 })), analyzers: [makeAudioAnalyzer()], frameExtractor: extractor },
    });
    try {
      const opened2 = await service2.openMedia({ path: w2.wav }, auth([w2.wav]));
      const pendingInspect = service2.inspectMedia({ mediaId: opened2.mediaId, startMs: 0, endMs: 1000, modalities: ['frames'], fps: 1 }, { imageCapability: 'supported' });
      await extractStarted;
      await service2.purgeMedia(opened2.mediaId);
      releaseExtractResolve();
      const inspectResult = await pendingInspect.then(() => 'resolved', (error) => error);
      assert.ok(inspectResult instanceof MediaError, 'late inspect must not report success after its media was deleted');
      assert.equal(service2.getStatus().counts.assets, 0);
      assert.equal(service2.getStatus().counts.evidence, 0);
      assert.equal(listFiles(join(w2.dataDir, 'cache')).length, 0, 'late extraction must not leave orphan cache files');
    } finally { service2.close(); cleanupDir(w2.dir); }
  } finally {
    service.close();
    cleanupDir(w.dir);
  }
});

test('source invalidation marks missing and replaced sources stale without rewriting old evidence; re-opening a new source creates a new reference or version', async () => {
  const w = workspace();
  let attachmentStatus = 'available';
  const attachmentProbe = { status: async ({ attachmentId }) => (attachmentId === 'att-ret-1' ? attachmentStatus : 'unknown') };
  const { service } = makeService({
    dataDir: w.dataDir, probe: makeFakeProbe(audioProbeResult()), analyzers: [makeAudioAnalyzer()],
    dependencies: { attachmentAvailability: attachmentProbe },
  });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    assert.equal(opened.sourceState.current, true);
    assert.equal(opened.sourceState.availability, 'available');
    const initial = await service.getSourceState(opened.mediaId);
    assert.equal(initial.current, true);
    const oldEvidenceId = opened.coverage.streams[0].analyzed[0].evidenceIds[0];
    const evidenceBefore = await service.getEvidence(oldEvidenceId);

    // Missing: the original path disappears.
    unlinkSync(w.wav);
    const missing = await service.refreshSourceState(opened.mediaId);
    assert.equal(missing.availability, 'missing');
    assert.equal(missing.current, false);
    assert.equal(missing.reason, 'source_missing');
    assert.equal(missing.historicalEvidenceRetained, true);
    assert.equal(missing.historicalCoverageRetained, true);
    assert.match(missing.notice, /historical audit/i);
    await expectCode(service.getMediaOverview({ mediaId: opened.mediaId }), 'MEDIA_SOURCE_NOT_FILE');
    await expectCode(service.searchMedia({ mediaId: opened.mediaId, query: 'x' }), 'MEDIA_SOURCE_NOT_FILE');
    await expectCode(service.readMedia({ mediaId: opened.mediaId }), 'MEDIA_SOURCE_NOT_FILE');
    assert.deepEqual(await service.getEvidence(oldEvidenceId), evidenceBefore, 'old evidence is retained as audit info after source invalidation');

    // Moved: same content at a new authorized path re-establishes the asset as a new source reference.
    const moved = join(w.mediaDir, 'moved.wav');
    makeWavFile(moved, { durationMs: 1200, toneMs: 500 });
    const afterMove = await service.openMedia({ path: moved }, auth([moved]));
    assert.equal(afterMove.mediaId, opened.mediaId, 'same content keeps the same asset');
    assert.equal(afterMove.sourceState.current, true);
    assert.equal(afterMove.sourceState.sources.length, 2);
    const overviewAfterMove = await service.getMediaOverview({ mediaId: opened.mediaId });
    assert.equal(overviewAfterMove.sourceState.current, true);
    assert.equal(overviewAfterMove.coverage.current, true);

    // Replaced: same locator now has different content -> stale, old evidence unchanged, new open is a new media version.
    makeWavFile(w.wav, { durationMs: 800, toneMs: 200 });
    // The moved path is unchanged and still valid, so mark replaced by refreshing the same-locator source only:
    // a same-content source still votes available. Force the only-valid source to be replaced instead.
    rmSync(moved, { force: true });
    const replacedState = await service.refreshSourceState(opened.mediaId);
    assert.equal(replacedState.availability, 'stale');
    assert.equal(replacedState.reason, 'source_replaced');
    await expectCode(service.getMediaOverview({ mediaId: opened.mediaId }), 'MEDIA_SOURCE_NOT_FILE');
    assert.deepEqual(await service.getEvidence(oldEvidenceId), evidenceBefore, 'old evidence is never silently rewritten on source replacement');
    const openedNew = await service.openMedia({ path: w.wav }, auth([w.wav]));
    assert.notEqual(openedNew.mediaId, opened.mediaId);
    assert.equal(openedNew.status, 'opened');
    const afterNew = await service.getSourceState(opened.mediaId);
    assert.equal(afterNew.availability, 'stale');
    assert.equal(afterNew.reason, 'source_replaced');

    // DSH attachment expiry uses the host availability seam and is reported with its own reason.
    const attPath = join(w.mediaDir, 'attachment.wav');
    makeWavFile(attPath, { durationMs: 1000, toneMs: 300 });
    const attAuth = auth([], [{ attachmentId: 'att-ret-1', path: attPath, name: 'attachment.wav', declaredBytes: statSync(attPath).size }]);
    const attOpened = await service.openMedia({ attachmentId: 'att-ret-1' }, attAuth);
    assert.equal(attOpened.sourceState.current, true);
    attachmentStatus = 'expired';
    const expired = await service.refreshSourceState(attOpened.mediaId);
    assert.equal(expired.availability, 'stale');
    assert.equal(expired.reason, 'attachment_expired');
    assert.equal(expired.sources[0].kind, 'dsh_attachment');
    assert.equal(existsSync(attPath), true, 'expiry marking never touches the host attachment file');
  } finally {
    service.close();
    cleanupDir(w.dir);
  }
});

test('schema migration is ordered and explicit: a failed migration refuses further writes with diagnostics; a clean retry applies it', async () => {
  const w = workspace();
  mkdirSync(w.dataDir, { recursive: true });
  const dbPath = join(w.dataDir, 'media.sqlite');
  const db = new DatabaseSync(dbPath);
  for (const migration of MEDIA_SCHEMA_MIGRATIONS.filter((m) => m.version <= 5)) db.exec(migration.sql);
  db.exec('PRAGMA user_version = 5');
  db.exec('CREATE TABLE media_cleanup_audit (collide TEXT)');
  db.close();

  const { service } = makeService({ dataDir: w.dataDir, probe: makeFakeProbe(audioProbeResult()) });
  try {
    const status = service.getStatus();
    assert.equal(status.ready, false);
    assert.equal(status.degraded.includes('store-migration-failed'), true);
    const diag = service.getMigrationStatus();
    assert.equal(diag.state, 'failed');
    assert.equal(diag.supportedVersion, MEDIA_SCHEMA_MIGRATIONS.at(-1).version);
    assert.equal(diag.writeBlocked, true);
    assert.equal(diag.diagnosticCode, 'MEDIA_MIGRATION_FAILED');
    assert.equal(diag.failedMigration?.version, 6);
    assert.equal(diag.failedMigration?.name, 'media-retention-cleanup-v6');
    assert.match(diag.failedMigration?.message ?? '', /migration to version 6/i);
    await expectCode(service.openMedia({ path: w.wav }, auth([w.wav])), 'MEDIA_MIGRATION_FAILED');
    await expectCode(service.getMediaOverview({ mediaId: 'med_any' }), 'MEDIA_MIGRATION_FAILED');
    assert.equal(diag.pendingMigrations.length, 1);
  } finally { service.close(); }

  const fix = new DatabaseSync(dbPath);
  fix.exec('DROP TABLE media_cleanup_audit');
  fix.close();
  const recovered = makeService({ dataDir: w.dataDir, probe: makeFakeProbe(audioProbeResult()) });
  try {
    assert.equal(recovered.service.getStatus().ready, true);
    assert.equal(recovered.service.getStatus().schemaVersion, MEDIA_SCHEMA_MIGRATIONS.at(-1).version);
    assert.equal(recovered.service.getMigrationStatus().state, 'ready');
    assert.equal(recovered.service.getMigrationStatus().writeBlocked, false);
  } finally { recovered.service.close(); cleanupDir(w.dir); }
});

test('consistency check and repair rebuild derived indexes from authoritative evidence and clean orphan index rows', async () => {
  const w = workspace();
  const { service } = makeService({ dataDir: w.dataDir, probe: makeFakeProbe(audioProbeResult()), analyzers: [makeAudioAnalyzer()], speechAnalyzer: makeSpeechAnalyzer() });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const read = await service.readMedia({ mediaId: opened.mediaId, startMs: 0, endMs: 1200, modalities: ['speech'], confirm: true });
    assert.ok(read.items.length > 0);
    await service.searchMedia({ mediaId: opened.mediaId, query: 'spoken' });
    const evidenceBefore = await service.getEvidence(read.items[0].evidenceId);

    const healthy = await service.checkConsistency();
    assert.equal(healthy.ok, true);
    assert.equal(healthy.healthy, true);
    assert.equal(healthy.scope.assetsChecked, 1);
    assert.equal(healthy.sqlite.integrity, 'ok');

    // Drop the disposable FTS index through the public maintenance API: the report sees it and repair rebuilds it.
    await service.dropSearchIndex(opened.mediaId);
    const broken = await service.checkConsistency({ mediaId: opened.mediaId });
    assert.equal(broken.healthy, false);
    assert.ok(broken.issues.some((issue) => issue.code.startsWith('search_index_')));
    const repaired = await service.repairConsistency({ mediaId: opened.mediaId });
    assert.equal(repaired.repaired, true);
    assert.ok(repaired.rebuiltSearchIndexes.includes(opened.mediaId));
    assert.deepEqual(repaired.remainingIssues, []);
    assert.equal((await service.getSearchIndexStatus(opened.mediaId)).state, 'ready');
    assert.deepEqual(await service.getEvidence(read.items[0].evidenceId), evidenceBefore, 'index rebuild never modifies authoritative evidence');
    assert.equal((await service.searchMedia({ mediaId: opened.mediaId, query: 'spoken' })).ok, true);

    // An orphan derived row (its asset no longer exists) is reported and removed by repair.
    const db = new DatabaseSync(join(w.dataDir, 'media.sqlite'));
    try { db.prepare('INSERT INTO media_search_fts(tokens, evidence_id, media_id) VALUES (?, ?, ?)').run('orphan tokens', 'evd_orphan', 'med_orphan'); } finally { db.close(); }
    const withOrphan = await service.checkConsistency();
    assert.equal(withOrphan.healthy, false);
    assert.ok(withOrphan.issues.some((issue) => issue.code === 'orphan_search_index_rows'));
    const cleaned = await service.repairConsistency();
    assert.ok(cleaned.removedOrphanIndexRows >= 1);
    assert.equal(cleaned.repaired, true);
  } finally { service.close(); cleanupDir(w.dir); }
});

test('maintenance scheduler follows the plugin lifecycle and leaves no active timer after stop/dispose', async () => {
  const w = workspace();
  const clock = makeClock('2030-01-02T03:04:05.000Z');
  const { service } = makeService({
    dataDir: w.dataDir, probe: makeFakeProbe(audioProbeResult()), analyzers: [makeAudioAnalyzer()], clock,
    config: { retentionTtlMs: 100, maintenanceIntervalMs: 15 },
  });
  try {
    assert.equal(service.getMaintenanceStatus().scheduler.active, true, 'service start activates the scheduler');
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    clock.advance(200);
    await waitUntil(() => service.getMaintenanceStatus().lastRun?.trigger === 'scheduled' && service.getMaintenanceStatus().totals.deletedAssets >= 1, { timeoutMs: 4000, intervalMs: 10 });
    const st = service.getMaintenanceStatus();
    assert.equal(st.scheduler.ticks >= 1, true);
    assert.equal(st.lastRun.outcome, 'completed');
    assert.equal(service.getStatus().counts.assets, 0);
    assert.equal(existsSync(w.wav), true);
    service.stopMaintenance();
    assert.equal(service.getMaintenanceStatus().scheduler.active, false);
    const ticksStopped = service.getMaintenanceStatus().scheduler.ticks;
    clock.advance(1000);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(service.getMaintenanceStatus().scheduler.ticks, ticksStopped, 'stopped scheduler must not tick');
    assert.equal(opened.mediaId.length > 0, true);
  } finally { service.close(); await waitUntil(() => service.getMaintenanceStatus().scheduler.active === false, { timeoutMs: 2000, intervalMs: 10 }); cleanupDir(w.dir); }

  const mounted = await mountMedia({ config: { retentionTtlMs: 1000, maintenanceIntervalMs: 60000 }, runtimeOptions: { dependencies: { probe: makeFakeProbe(audioProbeResult()), analyzers: [makeAudioAnalyzer()] } } });
  try {
    assert.equal(mounted.service.getMaintenanceStatus().scheduler.active, true, 'apply starts maintenance for the plugin lifecycle');
  } finally {
    await mounted.dispose();
    assert.equal(mounted.service.getMaintenanceStatus().scheduler.active, false, 'dispose stops maintenance');
    mounted.cleanup();
  }
});

test('consistency repair rebuilds a dropped embedding index from authoritative evidence when an adapter is configured', async () => {
  const w = workspace();
  const calls = [];
  const adapter = {
    get info() { return { id: 'fake-embed', version: '1', model: 'fake-model', modelVersion: '1', modelSha256: null, dimension: 4, textVersion: 'v1', dtype: 'q8', provider: 'fake', backend: 'cpu', batchSize: 4 }; },
    async prepare() {},
    async embedText(request) { calls.push(request.texts.length); return { vectors: request.texts.map(() => [1, 0, 0, 0]), batchSizes: [request.texts.length] }; },
    async embedAudio() { return { vectors: [[1, 0, 0, 0]], batchSizes: [1] }; },
    async dispose() {},
  };
  const service = new MediaService({ dataDir: w.dataDir, config: { speechAutoConfirmMs: 60000 }, dependencies: { clock: makeClock().clock, ids: makeIds(), probe: makeFakeProbe(audioProbeResult()), analyzers: [makeAudioAnalyzer()], speechAnalyzer: makeSpeechAnalyzer(), embeddingAdapter: adapter } });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    await service.readMedia({ mediaId: opened.mediaId, startMs: 0, endMs: 1200, modalities: ['speech'], confirm: true });
    const built = await service.rebuildEmbeddingIndex(opened.mediaId);
    assert.equal(built.state, 'ready');
    const evidenceBefore = await service.getEvidence(opened.coverage.streams[0].analyzed[0].evidenceIds[0]);
    await service.dropEmbeddingIndex(opened.mediaId);
    const broken = await service.checkConsistency({ mediaId: opened.mediaId });
    assert.equal(broken.healthy, false);
    assert.ok(broken.issues.some((issue) => issue.code.startsWith('embedding_index_')));
    const repaired = await service.repairConsistency({ mediaId: opened.mediaId });
    assert.ok(repaired.rebuiltEmbeddingIndexes.includes(opened.mediaId));
    assert.equal(repaired.repaired, true);
    assert.equal((await service.getEmbeddingIndexStatus(opened.mediaId)).state, 'ready');
    assert.deepEqual(await service.getEvidence(opened.coverage.streams[0].analyzed[0].evidenceIds[0]), evidenceBefore, 'rebuilding vectors never modifies evidence');
  } finally { service.close(); cleanupDir(w.dir); }
});
