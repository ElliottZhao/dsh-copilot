import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  MediaService, MediaError, createFfprobeProbe, createFfmpegStructuralAnalyzers,
} from '../dist/index.js';
import {
  cleanupDir, makeTempDir, makeWavFile, makeIds, makeClock, audioProbeResult, videoProbeResult,
  makeFakeProbe, makeAudioAnalyzer, makeShotAnalyzer, makeHeavyAnalyzer,
} from '../test-support/harness.mjs';

function auth(localPaths = [], options = {}) {
  return { turnId: 'turn-1', localPaths, attachments: options.attachments ?? [], cwd: options.cwd ?? null };
}

function makeService({ dataDir, probe, analyzers = [], config = {}, dependencies = {}, clock = makeClock(), ids = makeIds() } = {}) {
  const service = new MediaService({
    dataDir,
    config,
    dependencies: { clock: clock.clock, ids, probe, analyzers, ...dependencies },
  });
  return { service, clock, ids };
}

async function expectCode(promiseOrFunction, code) {
  await assert.rejects(promiseOrFunction, (error) => {
    assert.ok(error instanceof MediaError, `expected MediaError, got ${error?.name}`);
    assert.equal(error.code, code);
    return true;
  });
}

function workspace() {
  const dir = makeTempDir('dsh-media-svc-');
  const mediaDir = join(dir, 'media');
  mkdirSync(mediaDir, { recursive: true });
  const dataDir = join(dir, 'data');
  const wav = join(mediaDir, 'sample.wav');
  const made = makeWavFile(wav, { durationMs: 1200, toneMs: 500 });
  return { dir, mediaDir, dataDir, wav, ...made };
}

test('media_open accepts only explicitly granted current-turn local paths or attachments and rejects unsafe sources', async () => {
  const w = workspace();
  const fakeProbe = makeFakeProbe(audioProbeResult());
  const { service } = makeService({ dataDir: w.dataDir, probe: fakeProbe, analyzers: [makeAudioAnalyzer()], config: { sourceMaxBytes: 10 * 1024 * 1024 } });
  try {
    const fabricated = join(w.mediaDir, 'fabricated.wav');
    makeWavFile(fabricated, { durationMs: 300, toneMs: 100 });
    const accepted = await service.openMedia({ path: w.wav }, auth([w.wav]));
    assert.equal(accepted.ok, true);
    assert.equal(accepted.status, 'opened');
    assert.equal(accepted.duplicate, undefined);
    assert.match(accepted.mediaId, /^med_/);

    // A real file that the user did not provide in this turn is refused before any filesystem probe.
    await expectCode(service.openMedia({ path: fabricated }, auth([w.wav])), 'MEDIA_SOURCE_UNAUTHORIZED');
    await expectCode(service.openMedia({ path: w.wav }, auth([])), 'MEDIA_SOURCE_UNAUTHORIZED');
    await expectCode(service.openMedia({ path: w.wav }, { turnId: 't', localPaths: [], attachments: [], cwd: null }), 'MEDIA_SOURCE_UNAUTHORIZED');

    // Traversal, device paths, URI schemes and UNC/device namespaces are lexically rejected even if granted.
    const traversal = w.wav.replace('sample.wav', '..\\media\\sample.wav');
    await expectCode(service.openMedia({ path: traversal }, auth([traversal, w.wav])), 'MEDIA_SOURCE_UNSAFE_PATH');
    for (const bad of ['CON', 'NUL', 'COM1', '\\\\?\\C:\\media\\x.wav', '\\\\.\\pipe\\x', 'file:///C:/media/x.wav', 'https://example.invalid/a.wav', 'C:relative.wav']) {
      await expectCode(service.openMedia({ path: bad }, auth([bad])), 'MEDIA_SOURCE_UNSAFE_PATH');
    }

    // Directory, empty file and size limit are refused.
    const dirPath = join(w.mediaDir, 'folder');
    mkdirSync(dirPath);
    await expectCode(service.openMedia({ path: dirPath }, auth([dirPath])), 'MEDIA_SOURCE_NOT_FILE');
    const empty = join(w.mediaDir, 'empty.wav');
    writeFileSync(empty, Buffer.alloc(0));
    await expectCode(service.openMedia({ path: empty }, auth([empty])), 'MEDIA_SOURCE_EMPTY');
    const big = makeWavFile(join(w.mediaDir, 'big.wav'), { durationMs: 1000 });
    const small = makeService({ dataDir: join(w.dir, 'small-data'), probe: fakeProbe, analyzers: [makeAudioAnalyzer()], config: { sourceMaxBytes: 100 } });
    try { await expectCode(small.service.openMedia({ path: big.path }, auth([big.path])), 'MEDIA_SOURCE_TOO_LARGE'); } finally { small.service.close(); }

    // Symlink/junction components are refused. Junctions work without extra Windows privileges.
    const realDir = join(w.mediaDir, 'real');
    mkdirSync(realDir);
    const nested = join(realDir, 'inside.wav');
    makeWavFile(nested, { durationMs: 300, toneMs: 100 });
    const junction = join(w.mediaDir, 'junction');
    let junctionMade = false;
    try { symlinkSync(realDir, junction, process.platform === 'win32' ? 'junction' : 'dir'); junctionMade = true; } catch { /* platform without symlink support */ }
    if (junctionMade) await expectCode(service.openMedia({ path: join(junction, 'inside.wav') }, auth([join(junction, 'inside.wav')])), 'MEDIA_SOURCE_UNSAFE_PATH');

    // Attachments: only ids granted for this turn and with a host-resolved path are allowed.
    const attachment = { attachmentId: 'att-1', path: w.wav, name: 'sample.wav', declaredBytes: w.bytes };
    const attachmentAuth = auth([], { attachments: [attachment] });
    const byAttachment = await service.openMedia({ attachmentId: 'att-1' }, attachmentAuth);
    assert.equal(byAttachment.ok, true);
    assert.equal(byAttachment.source.kind, 'dsh_attachment');
    assert.equal(byAttachment.status, 'existing');
    assert.equal(byAttachment.mediaId, accepted.mediaId);
    await expectCode(service.openMedia({ attachmentId: 'att-unknown' }, attachmentAuth), 'MEDIA_SOURCE_UNAUTHORIZED');
    await expectCode(service.openMedia({ path: w.wav }, auth([], { attachments: [attachment] })), 'MEDIA_SOURCE_UNAUTHORIZED');

    // Input validation and failed attempts never persisted an asset.
    await expectCode(service.openMedia({}, auth([w.wav])), 'MEDIA_INVALID_INPUT');
    await expectCode(service.openMedia({ path: w.wav, attachmentId: 'att-1' }, auth([w.wav])), 'MEDIA_INVALID_INPUT');
    await expectCode(service.openMedia({ path: 42 }, auth([w.wav])), 'MEDIA_INVALID_INPUT');
    assert.equal(service.getStatus().counts.assets, 1);
    const resultText = JSON.stringify(accepted);
    assert.equal(resultText.includes(w.wav), false, 'media_open result must not contain the raw path');
    assert.equal(resultText.includes(w.mediaDir), false, 'media_open result must not contain the source directory');
  } finally {
    service.close();
    cleanupDir(w.dir);
  }
});

test('media_open hashes content, dedupes by content hash, is idempotent, copies no original and leaks no base64', async () => {
  const w = workspace();
  const probeCalls = [];
  const analyzerCalls = [];
  const probe = makeFakeProbe(audioProbeResult(), { onProbe(input) { probeCalls.push(input.path); } });
  const { service } = makeService({ dataDir: w.dataDir, probe, analyzers: [makeAudioAnalyzer({ calls: analyzerCalls })] });
  try {
    const first = await service.openMedia({ path: w.wav }, auth([w.wav]));
    assert.equal(first.ok, true);
    assert.equal(first.status, 'opened');
    assert.equal(first.deduplicated, false);
    assert.equal(first.contentHash, w.sha256);
    assert.equal(first.sizeBytes, w.bytes);
    assert.equal(first.durationMs, 1200);
    assert.equal(first.indexing.state, 'structure_only');
    assert.equal(first.indexing.heavyAnalysis, false);
    assert.equal(first.probe.status, 'complete');
    assert.equal(first.analysis.status, 'complete');
    assert.equal(first.tasks.length, 0);
    assert.deepEqual(first.next, ['media_overview']);
    assert.match(first.notice, /never runs speech recognition/i);
    const serialized = JSON.stringify(first);
    assert.equal(serialized.includes(w.wav), false);
    assert.equal(serialized.includes(w.dir), false);
    assert.equal(serialized.includes(w.mediaDir), false);
    assert.equal(serialized.includes(readFileSync(w.wav).toString('base64').slice(0, 32)), false, 'raw media bytes must never be embedded as base64');
    assert.equal(Object.isFrozen(first), true);
    assert.equal(Object.isFrozen(first.streams), true);
    assert.equal(Object.isFrozen(first.coverage.streams[0]), true);
    assert.equal(Object.isFrozen(first.analysis.runs[0]), true);
    assert.equal(JSON.parse(JSON.stringify(first)).contractVersion, 1);

    const before = service.getStatus().counts;
    assert.equal(before.assets, 1);
    assert.equal(before.streams, 1);
    assert.ok(before.evidence >= 2);
    assert.equal(before.coverage, 1);
    const firstEvidenceIds = first.coverage.streams[0].analyzed[0].evidenceIds;

    // Re-open the same path: idempotent, no new probe/analysis, no duplicate evidence or asset.
    const second = await service.openMedia({ path: w.wav }, auth([w.wav]));
    assert.equal(second.status, 'existing');
    assert.equal(second.deduplicated, true);
    assert.equal(second.mediaId, first.mediaId);
    assert.deepEqual(second.coverage.streams[0].analyzed[0].evidenceIds, firstEvidenceIds);
    assert.deepEqual(service.getStatus().counts, before);
    assert.equal(probeCalls.length, 1);
    assert.equal(analyzerCalls.length, 1);

    // Same content at a different path / attachment dedupes to the same media_id without copying the original.
    const copy = join(w.mediaDir, 'copy.wav');
    copyFileSync(w.wav, copy);
    const third = await service.openMedia({ path: copy }, auth([copy]));
    assert.equal(third.mediaId, first.mediaId);
    assert.equal(third.status, 'existing');
    assert.equal(third.deduplicated, true);
    assert.deepEqual(service.getStatus().counts, before);
    assert.equal(probeCalls.length, 1);
    assert.equal(existsSync(w.wav), true);
    assert.equal(existsSync(copy), true);

    // The plugin data directory holds one SQLite file (plus WAL sidecars) and no copied media.
    const dataFiles = readdirSync(w.dataDir);
    assert.deepEqual(dataFiles.filter((file) => file.endsWith('.sqlite')), ['media.sqlite']);
    assert.deepEqual(dataFiles.filter((file) => !file.startsWith('media.sqlite')), []);
    assert.equal(statSync(w.wav).size, w.bytes);

    sortCheck: {
      assert.deepEqual([...new Set(firstEvidenceIds)].length, firstEvidenceIds.length);
    }
  } finally {
    service.close();
    cleanupDir(w.dir);
  }
});

test('open preserves canonical integer-ms timeline, timebase/PTS/VFR metadata, point/interval separation and per-stream coverage', async () => {
  const w = workspace();
  const audioCalls = [];
  const shotCalls = [];
  const probe = makeFakeProbe(videoProbeResult({ durationMs: 5000 }));
  const { service } = makeService({
    dataDir: w.dataDir, probe,
    analyzers: [makeAudioAnalyzer({ calls: audioCalls, coversUntilMs: 4000 }), makeShotAnalyzer({ calls: shotCalls })],
  });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    assert.equal(opened.durationMs, 5000);
    assert.equal(opened.streams.length, 3);
    const video = opened.streams.find((stream) => stream.kind === 'video');
    const audio = opened.streams.find((stream) => stream.kind === 'audio');
    const subtitle = opened.streams.find((stream) => stream.kind === 'subtitle');
    assert.deepEqual(video.timeBase, { raw: '1/90000', numerator: 1, denominator: 90000 });
    assert.equal(video.startPts, 90000);
    assert.equal(video.originMs, 1000);
    assert.equal(video.durationMs, 5000);
    assert.equal(video.avgFrameRate, '30000/1001');
    assert.equal(video.rFrameRate, '30/1');
    assert.equal(video.vfr, true);
    assert.match(video.vfrReason, /avg_frame_rate differs/);
    assert.equal(video.width, 1280);
    assert.equal(video.height, 720);
    assert.equal(video.nbFrames, 150);
    assert.equal(audio.originMs, 0);
    assert.equal(audio.sampleRate, 48000);
    assert.equal(audio.channels, 2);
    assert.equal(audio.channelLayout, 'stereo');
    assert.equal(subtitle.originMs, 0);
    assert.notEqual(video.streamId, audio.streamId);

    const overview = await service.getMediaOverview({ mediaId: opened.mediaId, limit: 20 });
    assert.equal(overview.contractVersion, 1);
    assert.equal(overview.ok, true);
    assert.equal(overview.status, 'ok');
    assert.deepEqual(overview.range, { startMs: 0, endMs: 5000 });
    assert.equal(overview.structural.total, 4);
    assert.equal(overview.structural.returned, 4);
    assert.equal(overview.structural.truncated, false);
    assert.deepEqual(overview.structural.byKind, { audioActivity: 2, shots: 2, other: 0 });
    assert.equal(overview.structural.status, 'partial');
    assert.deepEqual(overview.structural.items.map((item) => item.kind), ['audio_activity', 'shot_cut', 'audio_activity', 'shot_cut']);
    const points = overview.structural.items.filter((item) => item.kind === 'shot_cut');
    const intervals = overview.structural.items.filter((item) => item.kind === 'audio_activity');
    for (const item of overview.structural.items) {
      assert.match(item.evidenceId, /^evd_/);
      assert.equal(typeof item.basis, 'string');
      assert.equal(typeof item.confidence, 'number');
      assert.equal(typeof item.analyzerId, 'string');
      assert.equal(item.analyzerVersion, '1');
      assert.equal(typeof item.streamId, 'string');
      assert.equal(typeof item.summary, 'string');
    }
    // Point observations carry at (mapped from stream PTS using the preserved timebase) and never interval.
    assert.equal(points[0].timing, 'point');
    assert.equal(Object.hasOwn(points[0], 'at'), true);
    assert.equal(Object.hasOwn(points[0], 'interval'), false);
    assert.deepEqual(points[0].at, { ms: 1500, pts: 135000, frameIndex: 45 });
    assert.deepEqual(points[1].at, { ms: 3500, pts: 315000, frameIndex: 90 });
    assert.equal(points[0].streamId, video.streamId);
    assert.equal(points[0].modality, 'visual');
    // Interval observations are left-closed right-open integer milliseconds and never have at.
    for (const item of intervals) {
      assert.equal(item.timing, 'interval');
      assert.equal(Object.hasOwn(item, 'interval'), true);
      assert.equal(Object.hasOwn(item, 'at'), false);
      assert.ok(Number.isSafeInteger(item.interval.startMs) && Number.isSafeInteger(item.interval.endMs));
      assert.ok(item.interval.startMs < item.interval.endMs);
    }
    assert.deepEqual(intervals.map((item) => item.interval), [{ startMs: 0, endMs: 2000 }, { startMs: 2000, endMs: 4000 }]);

    // Point evidence is persisted with the stream PTS, analyzer/version/run/params hash, confidence and basis.
    const evidence = await service.getEvidence(points[0].evidenceId);
    assert.equal(evidence.contractVersion, 1);
    assert.equal(evidence.timing, 'point');
    assert.deepEqual(evidence.at, { ms: 1500, pts: 135000, frameIndex: 45 });
    assert.deepEqual(evidence.analyzer.id, 'fake-shots');
    assert.equal(evidence.analyzer.version, '1');
    assert.equal(evidence.analyzer.model, null);
    assert.match(evidence.analyzer.runId, /^run_/);
    assert.match(evidence.analyzer.paramsHash, /^[0-9a-f]{64}$/);
    assert.equal(evidence.basis, 'observed');
    assert.equal(evidence.toleranceMs, 2);
    assert.deepEqual(evidence.derivedFrom, []);
    assert.equal(evidence.payload.detector, 'fake-scene');
    assert.equal(Object.isFrozen(evidence), true);
    assert.equal(Object.isFrozen(evidence.analyzer), true);
    assert.equal(await service.getEvidence('evd_missing'), undefined);

    // Per-stream coverage: audio has a gap [4000,5000), video is fully analyzed, subtitle is explicitly unanalyzed.
    assert.equal(overview.coverage.streams.length, 3);
    const audioCoverage = overview.coverage.streams.find((stream) => stream.streamId === audio.streamId);
    const videoCoverage = overview.coverage.streams.find((stream) => stream.streamId === video.streamId);
    const subtitleCoverage = overview.coverage.streams.find((stream) => stream.streamId === subtitle.streamId);
    assert.equal(audioCoverage.status, 'partial');
    assert.equal(audioCoverage.unanalyzed, false);
    assert.equal(audioCoverage.analyzed.length, 1);
    assert.equal(audioCoverage.analyzed[0].coverageKind, 'analyzed');
    assert.equal(audioCoverage.analyzed[0].startMs, 0);
    assert.equal(audioCoverage.analyzed[0].endMs, 4000);
    assert.equal(audioCoverage.analyzed[0].strategy, 'fake-energy');
    assert.deepEqual(audioCoverage.sampled, []);
    assert.deepEqual(audioCoverage.gaps, [{ startMs: 4000, endMs: 5000 }]);
    assert.equal(audioCoverage.coveredMs, 4000);
    assert.equal(audioCoverage.gapMs, 1000);
    assert.equal(audioCoverage.analyzed[0].evidenceIds.length, 2);
    assert.equal(videoCoverage.status, 'full');
    assert.equal(videoCoverage.coveredMs, 5000);
    assert.deepEqual(videoCoverage.gaps, []);
    assert.deepEqual(videoCoverage.sampled, []);
    assert.deepEqual([...videoCoverage.analyzed[0].representativeFrames], [{ atMs: 0, frameIndex: 0 }]);
    assert.equal(subtitleCoverage.status, 'not_analyzed');
    assert.equal(subtitleCoverage.unanalyzed, true);
    assert.deepEqual(subtitleCoverage.analyzed, []);
    assert.deepEqual(subtitleCoverage.gaps, [{ startMs: 0, endMs: 5000 }]);
    assert.equal(subtitleCoverage.coveredMs, 0);
    assert.deepEqual(overview.unanalyzedStreams, [{ streamId: subtitle.streamId, streamIndex: 2, kind: 'subtitle', codec: 'subrip', reason: 'no_coverage' }]);
    assert.match(overview.coverage.note, /unknown, not empty/i);
    assert.match(overview.notice, /uncovered ranges remain unknown/i);
    assert.equal(overview.semantic.status, 'not_available');
    assert.deepEqual(overview.semantic.speech, []);
    assert.deepEqual(overview.semantic.speakers, []);
    assert.deepEqual(overview.semantic.soundLabels, []);
    assert.deepEqual(overview.semantic.music, []);
    assert.match(overview.semantic.note, /not evidence that none exists/i);
    assert.equal(Object.isFrozen(overview), true);
    assert.equal(Object.isFrozen(overview.structural.items[0]), true);
    assert.equal(Object.isFrozen(overview.structural.items[0].interval), true);
    assert.deepEqual(audioCalls, [{ id: 'fake-audio', version: '1', mediaId: opened.mediaId, tier: 'light' }]);
    assert.equal(shotCalls.length, 1);
  } finally {
    service.close();
    cleanupDir(w.dir);
  }
});

test('coverage semantics: sampled ranges stay separate, adjacent analyzed ranges merge and gaps are computed honestly', async () => {
  const w = workspace();
  const probe = makeFakeProbe(audioProbeResult({ durationMs: 4000 }));
  const coverageAnalyzer = {
    id: 'fake-cover', version: '1', tier: 'light', modality: 'audio_event', params: { plan: 'test' },
    async analyze(input) {
      const audio = input.streams.find((stream) => stream.kind === 'audio');
      return {
        findings: [
          { streamIndex: audio.streamIndex, modality: 'audio_event', kind: 'audio_activity', interval: { startMs: 0, endMs: 1000 }, payload: { state: 'sound' }, confidence: 0.5, basis: 'observed' },
          { streamIndex: audio.streamIndex, modality: 'audio_event', kind: 'audio_activity', interval: { startMs: 1000, endMs: 2000 }, payload: { state: 'sound' }, confidence: 0.5, basis: 'observed' },
        ],
        coverage: [
          { streamIndex: audio.streamIndex, coverageKind: 'analyzed', modality: 'audio_event', startMs: 0, endMs: 1000, strategy: 'fake-a' },
          { streamIndex: audio.streamIndex, coverageKind: 'analyzed', modality: 'audio_event', startMs: 1000, endMs: 2000, strategy: 'fake-a' },
          { streamIndex: audio.streamIndex, coverageKind: 'sampled', modality: 'audio_event', startMs: 2500, endMs: 3000, strategy: 'fake-s', representativeFrames: [{ atMs: 2600, frameIndex: 7 }] },
        ],
      };
    },
  };
  const { service } = makeService({ dataDir: w.dataDir, probe, analyzers: [coverageAnalyzer] });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const overview = await service.getMediaOverview({ mediaId: opened.mediaId });
    const cover = overview.coverage.streams[0];
    assert.equal(cover.analyzed.length, 2, 'source coverage segments remain separately auditable');
    assert.equal(cover.sampled.length, 1);
    assert.equal(cover.sampled[0].coverageKind, 'sampled');
    assert.equal(cover.sampled[0].strategy, 'fake-s');
    assert.deepEqual(cover.sampled[0].representativeFrames, [{ atMs: 2600, frameIndex: 7 }]);
    assert.deepEqual(cover.sampled[0].evidenceIds, [], 'sampling without evidence never invents evidence ids');
    assert.equal(cover.analyzed[0].evidenceIds.length, 1);
    assert.equal(cover.analyzed[1].evidenceIds.length, 1);
    assert.equal(cover.analyzed[0].evidenceIds[0] !== cover.analyzed[1].evidenceIds[0], true);
    assert.deepEqual(cover.gaps, [{ startMs: 2000, endMs: 2500 }, { startMs: 3000, endMs: 4000 }]);
    assert.equal(cover.coveredMs, 2500);
    assert.equal(cover.gapMs, 1500);
    assert.equal(cover.status, 'partial');
    assert.equal(cover.unanalyzed, false);
    assert.equal(cover.analyzed[0].modality, 'audio_event');
    assert.equal(cover.analyzed[0].analyzerId, 'fake-cover');
    assert.equal(cover.analyzed[0].analyzerVersion, '1');
    assert.equal(cover.analyzed[0].updatedAt, '2030-01-02T03:04:05.000Z');
    assert.equal(opened.coverage.streams[0].coveredMs, 2500);
  } finally {
    service.close();
    cleanupDir(w.dir);
  }
});

test('analyzer failure degrades without throwing; uncovered streams stay explicitly unknown and nothing is claimed', async () => {
  const w = workspace();
  const probe = makeFakeProbe(audioProbeResult({ durationMs: 1200 }));
  const { service } = makeService({ dataDir: w.dataDir, probe, analyzers: [makeAudioAnalyzer({ id: 'failing-audio', fail: true })] });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    assert.equal(opened.ok, true);
    assert.equal(opened.analysis.status, 'partial');
    assert.equal(opened.analysis.runs.length, 1);
    assert.deepEqual({ ...opened.analysis.runs[0] }, { analyzerId: 'failing-audio', analyzerVersion: '1', tier: 'light', status: 'failed', evidenceCount: 0, errorCode: 'MEDIA_ANALYSIS_FAILED' });
    const stream = opened.coverage.streams[0];
    assert.equal(stream.status, 'not_analyzed');
    assert.deepEqual(stream.gaps, [{ startMs: 0, endMs: 1200 }]);
    assert.deepEqual(stream.analyzed, []);
    assert.equal(stream.coveredMs, 0);
    assert.equal(opened.coverage.streams.length, 1);
    const overview = await service.getMediaOverview({ mediaId: opened.mediaId });
    assert.equal(overview.structural.status, 'not_analyzed');
    assert.deepEqual(overview.structural.items, []);
    assert.equal(overview.structural.total, 0);
    assert.equal(overview.structural.truncated, false);
    assert.equal(overview.unanalyzedStreams.length, 1);
    assert.equal(overview.unanalyzedStreams[0].streamId, stream.streamId);
    assert.match(overview.structural.note, /unknown/i);
    assert.match(overview.coverage.note, /never evidence that nothing occurred/i);
    assert.equal(service.getStatus().features.toolsRegistered, false);
  } finally {
    service.close();
    cleanupDir(w.dir);
  }
});

test('evidence is immutable: rerun with a new analyzer version appends new evidence and keeps old observations auditable', async () => {
  const w = workspace();
  const probe = makeFakeProbe(audioProbeResult({ durationMs: 1200 }));
  const clock = makeClock();
  const ids = makeIds();
  const firstDir = w.dataDir;
  const v1 = makeService({ dataDir: firstDir, probe, analyzers: [makeAudioAnalyzer({ version: '1' })], clock, ids });
  let mediaId;
  let oldIds;
  let oldRecord;
  try {
    const opened = await v1.service.openMedia({ path: w.wav }, auth([w.wav]));
    mediaId = opened.mediaId;
    oldIds = opened.coverage.streams[0].analyzed[0].evidenceIds;
    assert.equal(oldIds.length, 2);
    oldRecord = await v1.service.getEvidence(oldIds[0]);
    assert.equal(oldRecord.analyzer.version, '1');
    assert.equal(Object.isFrozen(oldRecord), true);
  } finally {
    v1.service.close();
  }

  // New service generation, new IDs, same database, new analyzer version.
  const v2 = makeService({ dataDir: firstDir, probe, analyzers: [makeAudioAnalyzer({ version: '2' }), makeAudioAnalyzer({ id: 'fake-audio-b', version: '1' })], clock, ids });
  try {
    const before = JSON.stringify(oldRecord);
    const rerun = await v2.service.rerunLightAnalysis(mediaId);
    assert.equal(rerun.ok, true);
    assert.equal(rerun.contractVersion, 1);
    assert.equal(rerun.analysis.status, 'complete');
    assert.equal(rerun.analysis.runs.length, 2);
    assert.equal(rerun.addedEvidenceIds.length, 4);
    for (const id of rerun.addedEvidenceIds) assert.equal(oldIds.includes(id), false, 'new run must mint new evidence ids');
    // Old evidence is still readable, byte-for-byte unchanged and frozen.
    const oldAfter = await v2.service.getEvidence(oldIds[0]);
    assert.equal(JSON.stringify(oldAfter), before);
    assert.equal(oldAfter.analyzer.version, '1');
    assert.equal(oldAfter.analyzer.runId, oldRecord.analyzer.runId);
    assert.equal(oldAfter.analyzer.paramsHash, oldRecord.analyzer.paramsHash);
    // New version produced new evidence with distinct run and params hash.
    const newRecord = await v2.service.getEvidence(rerun.addedEvidenceIds.find((id) => oldIds.includes(id) === false && rerun.addedEvidenceIds.indexOf(id) < 2));
    assert.equal(newRecord.analyzer.version, '2');
    assert.notEqual(newRecord.analyzer.runId, oldRecord.analyzer.runId);
    assert.notEqual(newRecord.analyzer.paramsHash, oldRecord.analyzer.paramsHash);
    // The overview now shows both versions; nothing was silently overwritten.
    const overview = await v2.service.getMediaOverview({ mediaId, limit: 20 });
    const versions = new Set(overview.structural.items.map((item) => `${item.analyzerId}@${item.analyzerVersion}`));
    assert.equal(versions.has('fake-audio@1'), true);
    assert.equal(versions.has('fake-audio@2'), true);
    assert.equal(versions.has('fake-audio-b@1'), true);
    assert.equal(overview.structural.total, 6);
    assert.equal(overview.structural.items.filter((item) => item.evidenceId === oldIds[0]).length, 1);
    const counts = v2.service.getStatus().counts;
    assert.equal(counts.evidence, 6);
    assert.equal(counts.assets, 1);
    assert.ok(counts.coverage >= 3);
    // Probe ran once on open and once on rerun; no heavy analyzer is invoked.
    assert.equal(probe.calls.length, 2);
  } finally {
    v2.service.close();
    cleanupDir(w.dir);
  }
});

test('evidence provenance fields (basis, derivedFrom, toleranceMs, payload, model) survive storage and DTO freezing', async () => {
  const w = workspace();
  const probe = makeFakeProbe(audioProbeResult({ durationMs: 1200 }));
  const provenanceAnalyzer = {
    id: 'fake-provenance', version: '3', tier: 'light', modality: 'audio_event', params: { p: 1 },
    async analyze(input) {
      const audio = input.streams.find((stream) => stream.kind === 'audio');
      return {
        findings: [{
          streamIndex: audio.streamIndex, modality: 'audio_event', kind: 'audio_activity', interval: { startMs: 0, endMs: 600 },
          payload: { state: 'sound', note: 'payload\u0000with unicode' }, confidence: 0.333, basis: 'inferred',
          derivedFrom: ['evd_source_a', 'evd_source_b'], toleranceMs: 25,
        }],
        coverage: [{ streamIndex: audio.streamIndex, coverageKind: 'analyzed', modality: 'audio_event', startMs: 0, endMs: 600, strategy: 'provenance', representativeFrames: [{ atMs: 100, frameIndex: 3 }] }],
      };
    },
  };
  const { service } = makeService({ dataDir: w.dataDir, probe, analyzers: [provenanceAnalyzer] });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const id = opened.coverage.streams[0].analyzed[0].evidenceIds[0];
    const record = await service.getEvidence(id);
    assert.equal(record.basis, 'inferred');
    assert.deepEqual(record.derivedFrom, ['evd_source_a', 'evd_source_b']);
    assert.equal(record.toleranceMs, 25);
    assert.equal(record.confidence, 0.333);
    assert.equal(record.payload.note, 'payload\u0000with unicode');
    assert.deepEqual(record.analyzer, { id: 'fake-provenance', version: '3', model: null, runId: record.analyzer.runId, paramsHash: record.analyzer.paramsHash });
    assert.equal(record.interval.startMs, 0);
    assert.equal(record.timing, 'interval');
    assert.equal(Object.isFrozen(record.payload), true);
    assert.equal(Object.isFrozen(record.derivedFrom), true);
    const overview = await service.getMediaOverview({ mediaId: opened.mediaId });
    const item = overview.structural.items[0];
    assert.equal(item.basis, 'inferred');
    assert.equal(item.confidence, 0.333);
    assert.equal(item.analyzerId, 'fake-provenance');
    assert.equal(item.analyzerVersion, '3');
  } finally {
    service.close();
    cleanupDir(w.dir);
  }
});

test('media_overview enforces fixed item limits, range filtering, ordering and stable invalid-input errors', async () => {
  const w = workspace();
  const probe = makeFakeProbe(audioProbeResult({ durationMs: 3600 }));
  const manyAnalyzer = {
    id: 'fake-many', version: '1', tier: 'light', modality: 'audio_event',
    async analyze(input) {
      const audio = input.streams.find((stream) => stream.kind === 'audio');
      const findings = [];
      for (let i = 0; i < 12; i += 1) {
        findings.push({ streamIndex: audio.streamIndex, modality: 'audio_event', kind: 'audio_activity', interval: { startMs: i * 300, endMs: i * 300 + 300 }, payload: { state: i % 2 === 0 ? 'sound' : 'silence' }, confidence: 0.9, basis: 'observed' });
      }
      return { findings, coverage: [{ streamIndex: audio.streamIndex, coverageKind: 'analyzed', modality: 'audio_event', startMs: 0, endMs: 3600, strategy: 'many' }] };
    },
  };
  const { service } = makeService({ dataDir: w.dataDir, probe, analyzers: [manyAnalyzer], config: { overviewDefaultItems: 3, overviewMaxItems: 5 } });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const mediaId = opened.mediaId;
    const defaults = await service.getMediaOverview({ mediaId });
    assert.equal(defaults.structural.total, 12);
    assert.equal(defaults.structural.returned, 3);
    assert.equal(defaults.structural.items.length, 3);
    assert.equal(defaults.structural.truncated, true);
    assert.equal(defaults.truncated, true);
    assert.equal(typeof defaults.continuation, 'string');
    assert.match(defaults.continuation, /remaining 9 items/);
    assert.deepEqual(defaults.limits, { items: 3, maxItems: 5, defaultItems: 3, absoluteMaxItems: 50 });
    assert.equal(defaults.range.startMs, 0);
    assert.equal(defaults.range.endMs, 3600);
    assert.deepEqual(defaults.structural.items.map((item) => item.interval.startMs), [0, 300, 600]);
    // Item ids are unique and stable across identical overview calls (read-only).
    const again = await service.getMediaOverview({ mediaId });
    assert.deepEqual(again.structural.items.map((item) => item.evidenceId), defaults.structural.items.map((item) => item.evidenceId));
    const capped = await service.getMediaOverview({ mediaId, limit: 5 });
    assert.equal(capped.structural.items.length, 5);
    assert.equal(capped.structural.total, 12);
    assert.equal(capped.structural.returned, 5);
    assert.equal(capped.structural.truncated, true);
    assert.equal(capped.limits.items, 5);
    const full = await service.getMediaOverview({ mediaId, limit: 5, startMs: 0, endMs: 3600 });
    assert.equal(JSON.stringify(full.structural.items.map((item) => item.evidenceId)), JSON.stringify(capped.structural.items.map((item) => item.evidenceId)));
    // Range filtering: half-open overlap, items in canonical time order.
    const ranged = await service.getMediaOverview({ mediaId, startMs: 900, endMs: 1500 });
    assert.deepEqual(ranged.range, { startMs: 900, endMs: 1500 });
    assert.equal(ranged.structural.total, 2);
    assert.equal(ranged.structural.truncated, false);
    assert.equal(ranged.continuation, null);
    assert.deepEqual(ranged.structural.items.map((item) => item.interval), [{ startMs: 900, endMs: 1200 }, { startMs: 1200, endMs: 1500 }]);
    // An empty or inverted half-open range is rejected (boundary checks are strict).
    await expectCode(service.getMediaOverview({ mediaId, startMs: 900, endMs: 900 }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.getMediaOverview({ mediaId, startMs: 0, endMs: 3601 }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.getMediaOverview({ mediaId, startMs: -1 }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.getMediaOverview({ mediaId, limit: 0 }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.getMediaOverview({ mediaId, limit: 6 }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.getMediaOverview({ mediaId, limit: 1.5 }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.getMediaOverview({ mediaId, level: 'deep' }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.getMediaOverview({ mediaId: 'med_missing' }), 'MEDIA_NOT_FOUND');
    await expectCode(service.getMediaOverview({}), 'MEDIA_INVALID_INPUT');
    const readOnlyBefore = service.getStatus().counts;
    await service.getMediaOverview({ mediaId, limit: 5 });
    assert.deepEqual(service.getStatus().counts, readOnlyBefore);
  } finally {
    service.close();
    cleanupDir(w.dir);
  }
});

test('search reports no hits in indexed scope, inspect stays an honest unimplemented result; read reports coverage gaps and validates inputs', async () => {
  const w = workspace();
  const probe = makeFakeProbe(audioProbeResult({ durationMs: 1200 }));
  const { service } = makeService({ dataDir: w.dataDir, probe, analyzers: [makeAudioAnalyzer()] });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const before = service.getStatus().counts;
    const inspect = await service.inspectMedia({ mediaId: opened.mediaId, startMs: 0, endMs: 500, modalities: ['frames'], fps: 1 });
    assert.equal(inspect.contractVersion, 1);
    assert.equal(inspect.ok, false);
    assert.equal(inspect.tool, 'media_inspect');
    assert.equal(inspect.status, 'unimplemented');
    assert.equal(inspect.error.code, 'MEDIA_NOT_IMPLEMENTED');
    assert.equal(inspect.error.category, 'capability');
    assert.equal(inspect.error.retryable, false);
    assert.equal(inspect.coverageUnknown, true);
    assert.match(inspect.error.message, /not implemented in this build/);
    assert.match(inspect.notice, /not implemented in this build/i);
    assert.match(inspect.notice, /no coverage was added/i);
    assert.equal(Object.isFrozen(inspect), true);
    assert.equal(Object.isFrozen(inspect.error), true);
    const noHits = await service.searchMedia({ mediaId: opened.mediaId, query: 'hello' });
    assert.equal(noHits.contractVersion, 1);
    assert.equal(noHits.ok, true);
    assert.equal(noHits.tool, 'media_search');
    assert.equal(noHits.status, 'no_hits');
    assert.equal(noHits.returned, 0);
    assert.deepEqual(noHits.hits, []);
    assert.equal(noHits.truncated, false);
    assert.equal(noHits.coverage.complete, false);
    assert.equal(noHits.coverage.status, 'none');
    assert.ok(noHits.coverage.gaps.length > 0);
    assert.equal(noHits.coverageUnknown, true);
    assert.match(noHits.coverageStatement, /No hits in indexed scope/i);
    assert.match(noHits.coverageStatement, /incomplete|unknown/i);
    assert.equal(Object.isFrozen(noHits), true);
    assert.equal(Object.isFrozen(noHits.coverage), true);
    assert.deepEqual(service.getStatus().counts, before, 'inspect and derived-index search must not add authoritative evidence, coverage, tasks or requests');
    const gapRead = await service.readMedia({ mediaId: opened.mediaId, startMs: 0, endMs: 500, modalities: ['speech'] });
    assert.equal(gapRead.ok, true);
    assert.equal(gapRead.status, 'gap');
    assert.deepEqual(gapRead.items, []);
    assert.equal(gapRead.analysis.status, 'not_configured');
    assert.ok(gapRead.speechCoverage.streams[0].gaps.length > 0);
    assert.ok(gapRead.analysis.uncovered.length > 0);
    assert.match(gapRead.notice, /not evidence that nothing occurred/i);
    assert.equal(service.getStatus().counts.evidence, before.evidence);
    assert.equal(service.getStatus().counts.coverage, before.coverage);
    assert.equal(service.getStatus().counts.requests, before.requests + 1);
    const requests = await service.listRequests(opened.mediaId);
    assert.equal(requests[0].requestId, gapRead.requestId);
    assert.deepEqual(requests[0].requested.range, { startMs: 0, endMs: 500 });
    assert.equal(requests[0].coverageUnknown, true);
    await expectCode(service.searchMedia({ mediaId: opened.mediaId, query: '' }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.searchMedia({ mediaId: opened.mediaId, query: 'x', limit: 21 }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.readMedia({ mediaId: opened.mediaId, startMs: 500, endMs: 500 }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.readMedia({ mediaId: opened.mediaId, maxChars: 10 }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.inspectMedia({ mediaId: opened.mediaId, fps: 0 }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.inspectMedia({ mediaId: opened.mediaId, crop: { x: 0, y: 0, width: 0, height: 10 } }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.inspectMedia({ mediaId: opened.mediaId, modalities: ['video'] }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.searchMedia({ mediaId: 'med_missing', query: 'x' }), 'MEDIA_NOT_FOUND');
    await expectCode(service.readMedia({ mediaId: 'med_missing' }), 'MEDIA_NOT_FOUND');
    await expectCode(service.inspectMedia({ mediaId: 'med_missing' }), 'MEDIA_NOT_FOUND');
  } finally {
    service.close();
    cleanupDir(w.dir);
  }
});

test('cancellation, host budget and heavy-analyzer isolation leave no partial asset writes', async () => {
  const w = workspace();
  const clock = makeClock();
  const probe = makeFakeProbe(audioProbeResult(), { onProbe() { clock.advance(200); } });
  const calls = [];
  const { service } = makeService({ dataDir: w.dataDir, probe, analyzers: [makeAudioAnalyzer({ calls }), makeShotAnalyzer({ calls }), makeHeavyAnalyzer(calls)], clock });
  try {
    const controller = new AbortController();
    controller.abort();
    await expectCode(service.openMedia({ path: w.wav }, auth([w.wav]), { signal: controller.signal }), 'MEDIA_CANCELLED');
    assert.equal(service.getStatus().counts.assets, 0);

    await expectCode(service.openMedia({ path: w.wav }, auth([w.wav]), { budgetMs: 50 }), 'MEDIA_BUDGET_EXCEEDED');
    assert.equal(service.getStatus().counts.assets, 0, 'budget refusal must not leave a partial asset or evidence');
    assert.equal(service.getStatus().counts.evidence, 0);
    assert.equal(probe.calls.length, 1, 'only the non-aborted budget call reached the probe; the aborted call was gated before probe');
    assert.equal(calls.length, 0, 'budget is checked before analyzers run');

    const ok = await service.openMedia({ path: w.wav }, auth([w.wav]), { budgetMs: 10_000 });
    assert.equal(ok.ok, true);
    // A heavy analyzer was registered in dependencies but must never be invoked by open or overview.
    assert.equal(calls.some((entry) => entry.tier === 'heavy'), false);
    assert.equal(ok.indexing.heavyAnalysis, false);
    const overview = await service.getMediaOverview({ mediaId: ok.mediaId });
    assert.equal(overview.ok, true);
    assert.equal(calls.some((entry) => entry.tier === 'heavy'), false);
    const rerun = await service.rerunLightAnalysis(ok.mediaId);
    assert.equal(rerun.ok, true);
    assert.equal(calls.some((entry) => entry.tier === 'heavy'), false);
  } finally {
    service.close();
    cleanupDir(w.dir);
  }
});

test('schema migration failure and corrupted/unsupported versions degrade with stable codes and refuse writes', async () => {
  const w = workspace();
  const probe = makeFakeProbe(audioProbeResult());
  const { MediaService: Service } = await import('../dist/index.js');
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); } catch { return; }
  mkdirSync(w.dataDir, { recursive: true });
  const db = new DatabaseSync(join(w.dataDir, 'media.sqlite'));
  db.exec('PRAGMA user_version = 99');
  db.close();
  const service = new Service({ dataDir: w.dataDir, dependencies: { clock: () => new Date('2030-01-02T03:04:05.000Z'), ids: makeIds(), probe } });
  try {
    const status = service.getStatus();
    assert.equal(status.ready, false);
    assert.equal(status.schemaVersion, 0);
    assert.equal(status.degraded.includes('store-migration-failed'), true);
    assert.equal(typeof status.counts.assets, 'number');
    const serialized = JSON.stringify(status);
    assert.equal(serialized.includes(w.dataDir), false, 'status must not expose the absolute data directory');
    await expectCode(service.openMedia({ path: w.wav }, auth([w.wav])), 'MEDIA_MIGRATION_FAILED');
    await expectCode(service.getMediaOverview({ mediaId: 'med_any' }), 'MEDIA_MIGRATION_FAILED');
    // Opening an already migrated store at the current version is a no-op and keeps the explicit version.
    service.close();
    const freshDir = join(w.dir, 'fresh');
    const fresh = new Service({ dataDir: freshDir, dependencies: { probe } });
    try {
      const freshStatus = fresh.getStatus();
      assert.equal(freshStatus.ready, true);
    assert.equal(freshStatus.schemaVersion, 3);
      assert.equal(freshStatus.storage.singleFile, true);
      assert.equal(freshStatus.storage.journalMode, 'wal');
      assert.equal(freshStatus.storage.backend, 'node:sqlite');
    } finally { fresh.close(); }
  } finally {
    cleanupDir(w.dir);
  }
});

test('SQLite data survives close/reopen; deleteMedia cascades and never deletes the original file; idempotent', async () => {
  const w = workspace();
  const probe = makeFakeProbe(audioProbeResult());
  const sharedIds = makeIds();
  const first = makeService({ dataDir: w.dataDir, probe, analyzers: [makeAudioAnalyzer(), makeShotAnalyzer()], ids: sharedIds });
  let mediaId;
  let evidenceIds;
  try {
    const opened = await first.service.openMedia({ path: w.wav }, auth([w.wav]));
    mediaId = opened.mediaId;
    evidenceIds = opened.coverage.streams[0].analyzed[0].evidenceIds;
    assert.equal(existsSync(join(w.dataDir, 'media.sqlite')), true);
  } finally {
    first.service.close();
  }
  // Closed service refuses work instead of touching a closed handle.
  await expectCode(first.service.getMediaOverview({ mediaId }), 'MEDIA_STORE_UNAVAILABLE');
  assert.equal(first.service.getStatus().ready, false);

  const second = makeService({ dataDir: w.dataDir, probe, analyzers: [makeAudioAnalyzer(), makeShotAnalyzer()], ids: sharedIds });
  try {
    const overview = await second.service.getMediaOverview({ mediaId });
    assert.equal(overview.ok, true);
    assert.ok(overview.structural.total >= 2);
    assert.ok((await second.service.getEvidence(evidenceIds[0])) !== undefined);
    assert.equal(second.service.getStatus().counts.assets, 1);
    assert.equal(await second.service.deleteMedia(mediaId), true);
    await expectCode(second.service.getMediaOverview({ mediaId }), 'MEDIA_NOT_FOUND');
    assert.equal(await second.service.getEvidence(evidenceIds[0]), undefined);
    assert.equal(existsSync(w.wav), true, 'deleting derived media data must never delete the original source');
    assert.equal(statSync(w.wav).size, w.bytes);
    assert.equal(await second.service.deleteMedia(mediaId), false);
    const counts = second.service.getStatus().counts;
    assert.equal(counts.assets, 0);
    assert.equal(counts.streams, 0);
    assert.equal(counts.evidence, 0);
    assert.equal(counts.coverage, 0);
    // The same content can be opened again after deletion with a new media id and no resurrected rows.
    const reopened = await second.service.openMedia({ path: w.wav }, auth([w.wav]));
    assert.equal(reopened.ok, true);
    assert.notEqual(reopened.mediaId, mediaId);
    assert.equal(evidenceIds.includes(reopened.coverage.streams[0].analyzed[0].evidenceIds[0]), false);
  } finally {
    second.service.close();
    cleanupDir(w.dir);
  }
});

test('real ffprobe/ffmpeg adapters probe a generated WAV fixture and produce light structural evidence offline', async (t) => {
  if (spawnSync('ffprobe', ['-version'], { encoding: 'utf8' }).status !== 0 || spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status !== 0) {
    t.skip('ffprobe/ffmpeg are not available on PATH');
    return;
  }
  const w = workspace();
  const service = new MediaService({
    dataDir: w.dataDir,
    dependencies: { probe: createFfprobeProbe(), analyzers: createFfmpegStructuralAnalyzers() },
  });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    assert.equal(opened.ok, true);
    assert.equal(opened.status, 'opened');
    assert.equal(opened.durationMs, 1200);
    assert.equal(opened.streams.length, 1);
    assert.equal(opened.streams[0].kind, 'audio');
    assert.equal(opened.streams[0].codec, 'pcm_s16le');
    assert.equal(opened.streams[0].sampleRate, 16000);
    assert.equal(opened.streams[0].originMs, 0);
    assert.equal(opened.streams[0].timeBase.raw, '1/16000');
    assert.equal(opened.probe.backend, 'ffprobe');
    assert.equal(opened.analysis.runs.length, 2);
    assert.equal(opened.analysis.runs.find((run) => run.analyzerId === 'ffmpeg-silencedetect').status, 'complete');
    const overview = await service.getMediaOverview({ mediaId: opened.mediaId });
    assert.ok(overview.structural.items.length >= 2);
    assert.equal(overview.structural.items.every((item) => item.kind === 'audio_activity' && item.timing === 'interval' && /^evd_/.test(item.evidenceId)), true);
    const states = new Set(overview.structural.items.map((item) => item.payload.state));
    assert.equal(states.has('sound'), true);
    assert.equal(states.has('silence'), true);
    const streamCoverage = overview.coverage.streams[0];
    assert.equal(streamCoverage.status, 'full');
    assert.equal(streamCoverage.coveredMs, 1200);
    assert.deepEqual(streamCoverage.gaps, []);
    assert.equal(streamCoverage.analyzed[0].analyzerId, 'ffmpeg-silencedetect');
    const silent = overview.structural.items.find((item) => item.payload.state === 'silence');
    assert.ok(silent.interval.startMs >= 400 && silent.interval.startMs <= 550, `silence should start near 500ms, got ${silent.interval.startMs}`);
    assert.equal(silent.interval.endMs, 1200);
    const again = await service.openMedia({ path: w.wav }, auth([w.wav]));
    assert.equal(again.status, 'existing');
    assert.equal(again.mediaId, opened.mediaId);
  } finally {
    service.close();
    cleanupDir(w.dir);
  }
});
