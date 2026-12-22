import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { MediaService, MediaError } from '../dist/index.js';
import {
  makeTempDir, cleanupDir, makeWavFile, makeIds, makeClock, audioProbeResult, makeFakeProbe,
  makeAudioAnalyzer, makeSpeechAnalyzer, makeTagAnalyzer,
} from '../test-support/harness.mjs';

function auth(localPaths = []) { return { turnId: 'turn-1', localPaths, attachments: [], cwd: null }; }
function workspace(durationMs = 12000) {
  const dir = makeTempDir('dsh-media-tags-');
  const mediaDir = join(dir, 'media');
  mkdirSync(mediaDir, { recursive: true });
  const wav = join(mediaDir, 'sample.wav');
  const made = makeWavFile(wav, { durationMs, toneMs: Math.min(500, Math.max(100, Math.round(durationMs / 2))) });
  return { dir, mediaDir, wav, dataDir: join(dir, 'data'), ...made };
}
function makeService({ dataDir, tagAnalyzer, speechAnalyzer, analyzers = [], config = {}, dependencies = {}, clock = makeClock(), ids = makeIds(), durationMs = 12000 } = {}) {
  const service = new MediaService({
    dataDir, config: { tagWindowMs: 4000, speechWindowMs: 4000, speechAutoConfirmMs: 120000, tagAutoConfirmMs: 120000, ...config },
    dependencies: {
      clock: clock.clock, ids, probe: makeFakeProbe(audioProbeResult({ durationMs })), analyzers,
      ...(tagAnalyzer === undefined ? {} : { tagAnalyzer }), ...(speechAnalyzer === undefined ? {} : { speechAnalyzer }), ...dependencies,
    },
  });
  return { service, clock, ids };
}
async function expectCode(promise, code) {
  await assert.rejects(promise, (error) => { assert.ok(error instanceof MediaError, 'expected MediaError, got ' + error?.name); assert.equal(error.code, code); return true; });
}

test('window-level sound/music labels append immutable evidence, sampling plans and sampled coverage, and are distinct from verbatim transcripts', async () => {
  const w = workspace();
  const calls = [];
  const tagAnalyzer = makeTagAnalyzer({ calls });
  const { service } = makeService({ dataDir: w.dataDir, tagAnalyzer });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const mediaId = opened.mediaId;
    assert.equal(calls.length, 0, 'media_open never runs tag analysis');
    assert.equal(service.getStatus().features.tags, true);
    const before = service.getStatus().counts;
    const read = await service.readMedia({ mediaId, startMs: 0, endMs: 4000, modalities: ['audio_event'] });
    assert.equal(read.ok, true);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].window, { startMs: 0, endMs: 4000 });
    assert.equal(calls[0].streamIndex, 0);
    assert.equal(read.items.length, 2, 'only audio_event label evidence matches the modality filter');
    for (const item of read.items) {
      assert.equal(item.modality, 'audio_event');
      assert.equal(item.kind, 'sound_label');
      assert.equal(item.textType, 'summary_or_inference', 'labels are inferred analyzer output, never verbatim transcripts');
      assert.equal(item.basis, 'inferred');
      assert.deepEqual(item.interval, { startMs: 0, endMs: 4000 });
      assert.match(item.evidenceId, /^evd_/);
      assert.ok(item.text.includes('window-level analyzer label'));
      assert.ok(item.text.includes('not a calibrated probability'));
      assert.ok(item.text.includes('not a precise event boundary'));
      assert.match(item.provenance.paramsHash, /^[0-9a-f]{64}$/);
      assert.equal(item.provenance.model, 'fake-ast-q8');
    }
    assert.deepEqual(read.items.map((item) => item.text.split(' — ')[0]).sort(), ['Sine wave', 'Speech']);
    assert.equal(read.tagAnalysis.status, 'analyzed');
    assert.equal(read.tagAnalysis.uncovered.length, 0);
    assert.equal(read.tagAnalysis.plans.length, 1);
    assert.deepEqual(read.tagAnalysis.plans[0].window, { startMs: 0, endMs: 4000 });
    assert.equal(read.tagAnalysis.plans[0].streamId, opened.streams[0].streamId);
    assert.match(read.tagAnalysis.plans[0].reason, /^local_tag_window:/);
    assert.equal(read.tagAnalysis.plans[0].budget.kind, 'tag_sampling_window');
    assert.equal(JSON.stringify(read.tagAnalysis.plans[0]).includes('Speech'), false, 'sampling plans never contain model output');
    assert.equal(read.tagAnalysis.windowLevelOnly, true);
    assert.equal(read.tagAnalysis.scoresCalibrated, false);
    const tagStream = read.tagCoverage.streams[0];
    assert.equal(tagStream.status, 'partial');
    assert.equal(tagStream.coveredMs, 4000);
    assert.deepEqual(tagStream.gaps, [{ startMs: 4000, endMs: 12000 }]);
    assert.equal(tagStream.sampled.length, 2, 'one sampled window is recorded for each tag modality');
    assert.equal(tagStream.sampled.every((segment) => segment.coverageKind === 'sampled' && segment.startMs === 0 && segment.endMs === 4000), true);
    assert.equal(tagStream.sampled.every((segment) => segment.evidenceIds.length >= 1), true);
    const plans = await service.listSamplingPlans(mediaId);
    assert.equal(plans.length, 1);
    assert.deepEqual(plans[0], read.tagAnalysis.plans[0]);
    assert.equal(JSON.stringify(plans[0]).includes('Speech'), false, 'plans carry no model labels');

    const evidence = await service.getEvidence(read.items[0].evidenceId);
    assert.equal(evidence.modality, 'audio_event');
    assert.equal(evidence.kind, 'sound_label');
    assert.equal(evidence.timing, 'interval');
    assert.deepEqual(evidence.interval, { startMs: 0, endMs: 4000 });
    assert.equal(evidence.basis, 'inferred');
    assert.equal(evidence.analyzer.id, 'fake-tag');
    assert.equal(evidence.analyzer.version, '1');
    assert.equal(evidence.analyzer.model, 'fake-ast-q8');
    assert.match(evidence.analyzer.runId, /^run_/);
    assert.match(evidence.analyzer.paramsHash, /^[0-9a-f]{64}$/);
    assert.equal(evidence.payload.rawLabel, evidence.payload.label);
    assert.equal(evidence.payload.windowLevel, true);
    assert.equal(evidence.payload.calibratedProbability, false);
    assert.equal(evidence.payload.boundaryPrecision, 'window_only');
    assert.equal(evidence.payload.preciseEventBoundary, false);
    assert.equal(evidence.payload.runtime, 'fake-cpu');
    assert.equal(evidence.payload.samplingPlanId, plans[0].planId);
    assert.deepEqual(evidence.payload.window, { startMs: 0, endMs: 4000 });
    assert.equal(Object.isFrozen(evidence), true);
    assert.equal(Object.isFrozen(evidence.payload), true);

    const counts = service.getStatus().counts;
    assert.equal(counts.evidence, before.evidence + 3, 'two sound labels and one music label for the window');
    assert.equal(counts.coverage, before.coverage + 2, 'sampled coverage rows for audio_event and music');
    assert.equal(counts.tasks, 0, 'no sixth tool or task row was invented for synchronous tag windows');
    assert.equal(counts.requests, before.requests + 1);
    assert.equal(JSON.stringify(read).includes(w.wav), false, 'no source path leaks');
    // Re-reading the covered range reuses evidence without calling the analyzer again.
    const again = await service.readMedia({ mediaId, startMs: 0, endMs: 4000, modalities: ['audio_event'] });
    assert.equal(calls.length, 1);
    assert.equal(again.tagAnalysis.status, 'covered');
    assert.equal(again.reused, true);
    assert.equal(service.getStatus().counts.evidence, counts.evidence);
  } finally { service.close(); cleanupDir(w.dir); }
});

test('tag coverage is planned in bounded windows, requires confirmation for full media, and leaves gaps unknown', async () => {
  const w = workspace();
  const calls = [];
  const tagAnalyzer = makeTagAnalyzer({ calls });
  const { service } = makeService({ dataDir: w.dataDir, tagAnalyzer, config: { tagWindowMs: 5000 } });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const mediaId = opened.mediaId;
    const before = service.getStatus().counts;
    const unconfirmed = await service.readMedia({ mediaId, modalities: ['audio_event'] });
    assert.equal(unconfirmed.status, 'gap');
    assert.equal(unconfirmed.tagAnalysis.status, 'confirmation_required');
    assert.deepEqual(unconfirmed.tagAnalysis.estimate.windows, 3);
    assert.equal(unconfirmed.tagAnalysis.estimate.requiresConfirmation, true);
    assert.equal(unconfirmed.tagAnalysis.estimate.confirmationReason, 'full_media_index');
    assert.equal(unconfirmed.tagAnalysis.plans.length, 0);
    assert.equal(calls.length, 0);
    assert.equal(service.getStatus().counts.coverage, before.coverage, 'no coverage added without confirmation');
    assert.equal(service.getStatus().counts.evidence, before.evidence);
    assert.equal((await service.listSamplingPlans(mediaId)).length, 0);
    assert.match(unconfirmed.continuation, /confirm:true/);
    const tagCall = (await service.listRequests(mediaId))[0];
    assert.equal(tagCall.status, 'confirmation_required');
    assert.equal(tagCall.coverageUnknown, true);
    assert.equal(tagCall.delivered.parts.length, 0);

    const confirmed = await service.readMedia({ mediaId, modalities: ['audio_event', 'music'], confirm: true });
    assert.equal(confirmed.ok, true);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map((entry) => entry.window), [
      { startMs: 0, endMs: 5000 }, { startMs: 5000, endMs: 10000 }, { startMs: 10000, endMs: 12000 },
    ]);
    assert.equal(confirmed.tagAnalysis.status, 'analyzed');
    assert.equal(confirmed.tagAnalysis.uncovered.length, 0);
    assert.equal(confirmed.tagAnalysis.plans.length, 3);
    assert.deepEqual(confirmed.tagAnalysis.plans.map((plan) => plan.window), calls.map((entry) => entry.window));
    const tagStream = confirmed.tagCoverage.streams[0];
    assert.equal(tagStream.status, 'full');
    assert.equal(tagStream.gaps.length, 0);
    assert.equal(tagStream.coveredMs, 12000);
    assert.equal(confirmed.items.length, 9, 'three labels per window across two modalities');
    assert.equal(confirmed.items.filter((item) => item.modality === 'music').length, 3);
    assert.equal(confirmed.items.every((item) => item.kind === 'music_label' || item.kind === 'sound_label'), true);
  } finally { service.close(); cleanupDir(w.dir); }
});

test('media_search supports tag modalities and exact label filters with coverage-aware ranking and no-hit wording', async () => {
  const w = workspace();
  const tagAnalyzer = makeTagAnalyzer({});
  const { service } = makeService({ dataDir: w.dataDir, tagAnalyzer });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const mediaId = opened.mediaId;
    await service.readMedia({ mediaId, startMs: 0, endMs: 4000, modalities: ['audio_event'] });
    const counts = service.getStatus().counts;

    const tagHit = await service.searchMedia({ mediaId, query: 'speech', modalities: ['audio_event'] });
    assert.equal(tagHit.status, 'ok');
    assert.equal(tagHit.returned, 1);
    const hit = tagHit.hits[0];
    assert.equal(hit.modality, 'audio_event');
    assert.equal(hit.kind, 'sound_label');
    assert.equal(hit.textType, 'summary_or_inference');
    assert.equal(hit.basis, 'inferred');
    assert.equal(hit.excerpt, 'Speech');
    assert.equal(hit.score, 0.92);
    assert.match(hit.matchReason, /^analyzer label exact phrase match/);
    assert.deepEqual(hit.interval, { startMs: 0, endMs: 4000 });
    assert.match(hit.provenance.id, /^fake-tag$/);
    assert.equal(tagHit.requested.modalities.includes('audio_event'), true);
    assert.deepEqual(tagHit.coverage.modalities, ['audio_event']);
    assert.equal(tagHit.coverage.status, 'partial');
    assert.equal(tagHit.coverage.complete, false);
    assert.equal(tagHit.coverageUnknown, true);
    assert.deepEqual(tagHit.coverage.gaps.map((gap) => [gap.startMs, gap.endMs]), [[4000, 12000]]);
    assert.match(tagHit.coverageStatement, /incomplete/);

    const labelOnly = await service.searchMedia({ mediaId, query: 'speech', label: 'Speech' });
    assert.equal(labelOnly.status, 'ok');
    assert.equal(labelOnly.returned, 1);
    assert.equal(labelOnly.hits[0].evidenceId, hit.evidenceId);
    assert.equal(labelOnly.requested.label, 'Speech');
    assert.deepEqual(labelOnly.coverage.modalities, ['audio_event', 'music']);
    const normalized = await service.searchMedia({ mediaId, query: 'sine', label: 'sine_wave' });
    assert.equal(normalized.status, 'ok');
    assert.equal(normalized.hits[0].excerpt, 'Sine wave');
    const excluded = await service.searchMedia({ mediaId, query: 'speech', label: 'Sine wave' });
    assert.equal(excluded.status, 'no_hits');
    assert.equal(excluded.returned, 0);
    assert.match(excluded.coverageStatement, /No hits in indexed scope/);
    assert.match(excluded.coverageStatement, /incomplete/);
    assert.match(excluded.coverageStatement, /unknown/);
    const musicHit = await service.searchMedia({ mediaId, query: 'music', modalities: ['music'] });
    assert.equal(musicHit.status, 'ok');
    assert.equal(musicHit.hits[0].modality, 'music');
    assert.equal(musicHit.hits[0].kind, 'music_label');
    assert.equal(musicHit.hits[0].textType, 'summary_or_inference');
    const speechScope = await service.searchMedia({ mediaId, query: 'speech', modalities: ['speech'] });
    assert.equal(speechScope.status, 'no_hits', 'speech scope never returns tag evidence');
    assert.equal(speechScope.returned, 0);
    assert.deepEqual(speechScope.coverage.modalities, ['speech']);
    assert.equal(speechScope.coverage.status, 'none');
    const defaultScope = await service.searchMedia({ mediaId, query: 'Speech' });
    assert.equal(defaultScope.status, 'ok');
    assert.equal(defaultScope.hits[0].modality, 'audio_event');
    assert.deepEqual(defaultScope.coverage.modalities, ['speech', 'audio_event', 'music']);
    assert.equal(defaultScope.coverage.complete, false, 'speech and tag coverage are both required for default scope completeness');
    await expectCode(service.searchMedia({ mediaId, query: 'speech', modalities: ['speech'], label: 'Speech' }), 'MEDIA_INVALID_INPUT');
    const speakerScope = await service.searchMedia({ mediaId, query: 'speech', modalities: ['speaker'] });
    assert.equal(speakerScope.status, 'no_hits', 'speaker-filtered search only returns attributed transcripts, never tag evidence');
    await expectCode(service.searchMedia({ mediaId, query: 'speech', modalities: ['embedding'] }), 'MEDIA_NOT_IMPLEMENTED');
    assert.deepEqual(service.getStatus().counts, counts, 'search never changes authoritative rows');
  } finally { service.close(); cleanupDir(w.dir); }
});

test('tag analyzer failure or absence degrades clearly while transcription and lexical transcript search still work', async () => {
  const w = workspace();
  const speechAnalyzer = makeSpeechAnalyzer({ id: 'fake-speech', version: '1', model: 'fake-whisper' });
  const failing = makeTagAnalyzer({ fail: true });
  const { service } = makeService({ dataDir: w.dataDir, tagAnalyzer: failing, speechAnalyzer });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const mediaId = opened.mediaId;
    const read = await service.readMedia({ mediaId, startMs: 0, endMs: 4000, modalities: ['speech', 'audio_event'] });
    assert.equal(read.ok, true);
    assert.equal(read.analysis.status, 'analyzed');
    assert.equal(read.items.length, 1, 'the transcript still arrives even though tag analysis failed');
    assert.ok(read.items.some((item) => item.modality === 'speech' && item.textType === 'verbatim_transcript'));
    assert.equal(read.tagAnalysis.status, 'failed');
    assert.equal(read.tagAnalysis.diagnosticCode, 'MEDIA_ANALYSIS_FAILED');
    assert.match(read.tagAnalysis.note, /Speech transcription and lexical transcript search are unaffected/);
    assert.equal(read.tagCoverage.streams[0].status, 'not_analyzed');
    assert.equal(read.delivered.coverageUnknown, true);
    const search = await service.searchMedia({ mediaId, query: 'spoken', modalities: ['speech'] });
    assert.equal(search.status, 'ok');
    assert.equal(search.hits[0].textType, 'verbatim_transcript');
  } finally { service.close(); cleanupDir(w.dir); }

  const w2 = workspace();
  const speech2 = makeSpeechAnalyzer({ id: 'fake-speech', version: '1', model: 'fake-whisper' });
  const { service: noTags } = makeService({ dataDir: w2.dataDir, speechAnalyzer: speech2 });
  try {
    const opened = await noTags.openMedia({ path: w2.wav }, auth([w2.wav]));
    assert.equal(noTags.getStatus().features.tags, false);
    assert.equal(noTags.getStatus().features.speech, true);
    const status = await noTags.getRuntimeStatus();
    assert.equal(status.tag.configured, false);
    assert.equal(status.tag.windowLevelOnly, true);
    assert.equal(status.tag.scoresCalibrated, false);
    assert.equal(status.capabilities.soundMusicLabels, false);
    assert.equal(status.capabilities.speechRecognition, true);
    assert.equal(status.degraded.includes('tag-analyzer-unavailable'), true);
    assert.match(status.tag.note, /transcription and lexical transcript search continue/i);
    const read = await noTags.readMedia({ mediaId: opened.mediaId, startMs: 0, endMs: 4000, modalities: ['speech', 'audio_event'] });
    assert.equal(read.ok, true);
    assert.equal(read.analysis.status, 'analyzed');
    assert.equal(read.tagAnalysis.status, 'not_configured');
    assert.match(read.tagAnalysis.note, /Label coverage remains unknown/);
    assert.equal(read.items.some((item) => item.modality === 'speech'), true);
    const search = await noTags.searchMedia({ mediaId: opened.mediaId, query: 'spoken', modalities: ['speech'] });
    assert.equal(search.status, 'ok');
    assert.equal(search.returned, 1);
  } finally { noTags.close(); cleanupDir(w2.dir); }
});

test('a new analyzer version or explicit rerun appends new evidence and never rewrites old evidence', async () => {
  const w = workspace();
  const calls = [];
  const tagAnalyzer = makeTagAnalyzer({ calls });
  const { service } = makeService({ dataDir: w.dataDir, tagAnalyzer });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const mediaId = opened.mediaId;
    const first = await service.readMedia({ mediaId, startMs: 0, endMs: 4000, modalities: ['audio_event'] });
    const oldIds = first.items.map((item) => item.evidenceId);
    const oldEvidence = await service.getEvidence(oldIds[0]);
    const oldSerialized = JSON.stringify(oldEvidence);
    assert.equal(calls.length, 1);

    tagAnalyzer.version = '2';
    tagAnalyzer.model = 'fake-ast-q8-v2';
    const second = await service.readMedia({ mediaId, startMs: 0, endMs: 4000, modalities: ['audio_event'] });
    assert.equal(second.tagAnalysis.status, 'analyzed');
    assert.equal(calls.length, 2, 'a new analyzer identity treats the window as uncovered for its own coverage');
    assert.equal(second.items.length, 4, 'the read shows both the immutable old audio_event labels and the new version labels');
    const newIds = second.items.map((item) => item.evidenceId).filter((id) => !oldIds.includes(id));
    assert.equal(newIds.length, 2);
    assert.equal(JSON.stringify(await service.getEvidence(oldIds[0])), oldSerialized, 'old evidence is immutable');
    const newEvidence = await service.getEvidence(newIds[0]);
    assert.equal(newEvidence.analyzer.version, '2');
    assert.equal(newEvidence.analyzer.model, 'fake-ast-q8-v2');
    assert.notEqual(newEvidence.analyzer.paramsHash, oldEvidence.analyzer.paramsHash);
    assert.notEqual(newEvidence.analyzer.runId, oldEvidence.analyzer.runId);
    assert.deepEqual(newEvidence.interval, oldEvidence.interval);
    assert.equal((await service.listSamplingPlans(mediaId)).length, 2);
    assert.equal((await service.getStatus()).counts.evidence, 6, '3 old labels + 3 new labels');

    const rerun = await service.rerunTagAnalysis(mediaId, { startMs: 0, endMs: 4000 });
    assert.equal(rerun.ok, true);
    assert.equal(rerun.analysis.status, 'complete');
    assert.equal(rerun.addedEvidenceIds.length, 3);
    assert.equal(rerun.analysis.runs.length, 1);
    assert.deepEqual(rerun.analysis.runs[0], { analyzerId: 'fake-tag', analyzerVersion: '2', tier: 'heavy', status: 'complete', evidenceCount: 3, errorCode: null });
    assert.equal(rerun.addedEvidenceIds.some((id) => oldIds.includes(id) || newIds.includes(id)), false);
    assert.equal(JSON.stringify(await service.getEvidence(oldIds[0])), oldSerialized);
    assert.equal(JSON.stringify(await service.getEvidence(newIds[0])) === JSON.stringify(oldEvidence), false);
    assert.equal(rerun.samplingPlans.length, 3);
    assert.equal((await service.getStatus()).counts.evidence, 9);
    await expectCode(service.rerunTagAnalysis(mediaId, { startMs: 0, endMs: 12001 }), 'MEDIA_INVALID_INPUT');
  } finally { service.close(); cleanupDir(w.dir); }
});

test('media_overview shows sound/music labels with time and evidence ids without mixing them into structural observations', async () => {
  const w = workspace();
  const tagAnalyzer = makeTagAnalyzer({});
  const { service } = makeService({ dataDir: w.dataDir, tagAnalyzer });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const read = await service.readMedia({ mediaId: opened.mediaId, startMs: 0, endMs: 4000, modalities: ['audio_event'] });
    const overview = await service.getMediaOverview({ mediaId: opened.mediaId });
    assert.equal(overview.semantic.status, 'available');
    assert.equal(overview.semantic.soundLabels.length, 2);
    assert.equal(overview.semantic.music.length, 1);
    assert.equal(overview.semantic.soundLabelsTotal, 2);
    assert.equal(overview.semantic.soundLabelsTruncated, false);
    for (const item of [...overview.semantic.soundLabels, ...overview.semantic.music]) {
      assert.match(item.evidenceId, /^evd_/);
      assert.equal(item.startMs, 0);
      assert.equal(item.endMs, 4000);
      assert.equal(item.basis, 'inferred');
      assert.equal(typeof item.confidence, 'number');
      assert.match(item.text, /window-level analyzer label/);
      assert.equal(read.items.some((readItem) => readItem.evidenceId === item.evidenceId) || overview.semantic.music.some((musicItem) => musicItem.evidenceId === item.evidenceId), true);
    }
    assert.equal(overview.semantic.music[0].modality, 'music');
    assert.equal(overview.semantic.music[0].kind, 'music_label');
    assert.equal(overview.structural.items.some((item) => item.kind === 'sound_label' || item.kind === 'music_label'), false);
    assert.equal(overview.tagCoverage.streams[0].status, 'partial');
    assert.equal(overview.tagCoverage.streams[0].coveredMs, 4000);
    assert.equal(overview.tagAnalysis.status, 'confirmation_required');
    assert.match(overview.semantic.note, /automatic window-level analyzer labels/);
    assert.match(overview.semantic.note, /anonymous speaker annotations/i);
    assert.equal(JSON.stringify(overview).includes(w.wav), false);
  } finally { service.close(); cleanupDir(w.dir); }
});

test('music domain reserves stable Work, Recording and Media Asset identities; automatic labels never become work attributes and nothing touches memory', async () => {
  const w = workspace();
  const tagAnalyzer = makeTagAnalyzer({});
  const { service } = makeService({ dataDir: w.dataDir, tagAnalyzer });
  const work = await (async () => {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const mediaId = opened.mediaId;
    const read = await service.readMedia({ mediaId, startMs: 0, endMs: 4000, modalities: ['audio_event'] });
    const created = await service.registerMusicWork({ title: 'User declared work', creators: ['Trusted Creator'], source: { kind: 'user_declared', reference: 'user:turn-1' } });
    assert.match(created.musicWorkId, /^mwk_/);
    assert.equal(created.kind, 'music_work');
    assert.equal(created.schemaVersion, 1);
    assert.deepEqual(created.source, { kind: 'user_declared', externalId: null, reference: 'user:turn-1', note: null });
    assert.equal(Object.isFrozen(created), true);
    await expectCode(service.registerMusicWork({ title: 'bad', source: { kind: 'automatic_observation' } }), 'MEDIA_INVALID_INPUT');
    const recording = await service.registerMusicRecording({ musicWorkId: created.musicWorkId, title: 'Studio recording', performers: ['Some Performer'], source: { kind: 'trusted_catalog', externalId: 'cat:123' } });
    assert.match(recording.recordingId, /^rec_/);
    assert.equal(recording.musicWorkId, created.musicWorkId);
    assert.equal(recording.kind, 'recording');
    const live = await service.registerMusicRecording({ musicWorkId: created.musicWorkId, title: 'Live recording', source: { kind: 'user_declared' } });
    assert.notEqual(live.recordingId, recording.recordingId, 'concrete recordings of one work have distinct ids');
    await expectCode(service.registerMusicRecording({ musicWorkId: 'mwk_missing', source: { kind: 'user_declared' } }), 'MEDIA_NOT_FOUND');
    const link = await service.linkMusicRecordingToAsset({ recordingId: recording.recordingId, mediaId, streamId: opened.streams[0].streamId, startMs: 0, endMs: 4000, source: { kind: 'user_declared', note: 'segment identified by user' } });
    assert.match(link.linkId, /^rln_/);
    assert.deepEqual(link.interval, { startMs: 0, endMs: 4000 });
    await expectCode(service.linkMusicRecordingToAsset({ recordingId: 'rec_missing', mediaId, source: { kind: 'user_declared' } }), 'MEDIA_NOT_FOUND');
    const exported = await service.exportMusicDomain({ mediaId });
    assert.equal(exported.schemaVersion, 1);
    assert.equal(exported.works.length, 1);
    assert.equal(exported.recordings.length, 1);
    assert.equal(exported.assets.length, 1);
    assert.equal(exported.assets[0].mediaId, mediaId);
    assert.deepEqual(exported.assets[0].recordingIds, [recording.recordingId]);
    assert.equal(exported.links.length, 1);
    assert.equal(exported.fragments.length, 1);
    assert.equal(exported.fragments[0].recordingId, recording.recordingId);
    assert.deepEqual(exported.fragments[0].interval, { startMs: 0, endMs: 4000 });
    assert.match(exported.fragments[0].fragmentId, /^frag_/);
    assert.equal(exported.labelObservations.length, 3);
    assert.equal(exported.labelObservations.every((entry) => entry.recordingId === recording.recordingId && entry.fragmentId === exported.fragments[0].fragmentId), true);
    assert.equal(exported.labelObservations.every((entry) => entry.windowLevelOnly === true && entry.calibratedProbability === false && entry.basis === 'inferred'), true);
    assert.equal(exported.labelObservations.some((entry) => entry.evidenceId === read.items[0].evidenceId), true);
    const exportedWork = exported.works[0];
    assert.equal(exportedWork.musicWorkId, created.musicWorkId);
    for (const forbiddenKey of ['labels', 'genres', 'moods', 'attributes', 'soundLabels', 'musicLabels', 'observations']) assert.equal(forbiddenKey in exportedWork, false, 'work must not carry automatic attributes: ' + forbiddenKey);
    assert.equal(JSON.stringify(exportedWork).includes('Speech'), false);
    assert.equal(JSON.stringify(exportedWork).includes('Music'), false);
    assert.equal(JSON.stringify(exported).includes('memory'), true, 'only the explicit note mentions memory; no ledger is written');
    const again = await service.exportMusicDomain({ mediaId });
    assert.deepEqual(again.works, exported.works);
    assert.deepEqual(again.recordings, exported.recordings);
    assert.deepEqual(again.assets, exported.assets);
    assert.deepEqual(again.links, exported.links);
    assert.deepEqual(again.fragments, exported.fragments);
    assert.deepEqual(again.labelObservations, exported.labelObservations);
    await expectCode(service.exportMusicDomain({ mediaId: 'med_missing' }), 'MEDIA_NOT_FOUND');
    return { mediaId, workId: created.musicWorkId, recordingId: recording.recordingId, exported };
  })();
  await service.close();
  // Stable ids and explicit sources survive reopening the same single SQLite store.
  const reopened = makeService({ dataDir: w.dataDir, tagAnalyzer: makeTagAnalyzer({}) });
  try {
    const persisted = await reopened.service.exportMusicDomain({ mediaId: work.mediaId });
    assert.equal(persisted.works[0].musicWorkId, work.workId);
    assert.equal(persisted.recordings[0].recordingId, work.recordingId);
    assert.equal(persisted.assets[0].recordingIds[0], work.recordingId);
    assert.deepEqual(persisted, { ...work.exported, generatedAt: persisted.generatedAt });
  } finally { reopened.service.close(); cleanupDir(w.dir); }
});

test('structured label and tag-modality filters apply before hybrid and semantic ranking', async () => {
  const w = workspace();
  const info = { id: 'fake-embed', version: '1', model: 'fake-embed-model', modelVersion: '1', modelSha256: null, dimension: 3, textVersion: 'v1', dtype: 'q8', provider: 'fake', backend: 'cpu', batchSize: 4 };
  const keywordVectors = [['speech', [1, 0, 0]], ['sine wave', [1, 0, 0.1]], ['music', [0.8, 0.2, 0]]];
  const embeddingAdapter = {
    info,
    async prepare() {},
    async embedText(request) {
      return { vectors: request.texts.map((raw) => { const lowered = raw.toLowerCase(); const hit = keywordVectors.find(([needle]) => lowered.includes(needle)); return hit ? hit[1].slice() : [0, 0, 1]; }), batchSizes: [request.texts.length] };
    },
    async embedAudio() { return { vectors: [[0, 0, 1]], batchSizes: [1] }; },
  };
  const { service } = makeService({ dataDir: w.dataDir, tagAnalyzer: makeTagAnalyzer({}), dependencies: { embeddingAdapter } });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const mediaId = opened.mediaId;
    await service.readMedia({ mediaId, startMs: 0, endMs: 4000, modalities: ['audio_event'] });
    const allAudioEvents = await service.searchMedia({ mediaId, query: 'speech', modalities: ['audio_event'], mode: 'hybrid' });
    assert.equal(allAudioEvents.retrieval.effectiveMode, 'hybrid');
    assert.equal(allAudioEvents.retrieval.degraded, false);
    assert.equal(allAudioEvents.retrieval.lexicalCandidates, 1);
    assert.equal(allAudioEvents.retrieval.semanticCandidates, 2, 'both audio_event labels are semantically in scope');
    assert.equal(allAudioEvents.total, 2);
    assert.deepEqual(allAudioEvents.hits.map((hit) => hit.excerpt).sort(), ['Sine wave', 'Speech']);
    assert.equal(allAudioEvents.hits.some((hit) => hit.modality === 'music'), false);
    const speechLabel = await service.searchMedia({ mediaId, query: 'speech', label: 'Speech', mode: 'hybrid' });
    assert.equal(speechLabel.status, 'ok');
    assert.equal(speechLabel.total, 1);
    assert.equal(speechLabel.retrieval.lexicalCandidates, 1);
    assert.equal(speechLabel.retrieval.semanticCandidates, 1, 'label filter removes other labels before semantic candidate construction');
    assert.equal(speechLabel.hits[0].excerpt, 'Speech');
    assert.equal(speechLabel.hits[0].modality, 'audio_event');
    assert.equal(speechLabel.hits[0].textType, 'summary_or_inference');
    assert.equal(typeof speechLabel.hits[0].semanticScore, 'number');
    const sineLabel = await service.searchMedia({ mediaId, query: 'speech', label: 'Sine wave', mode: 'semantic' });
    assert.equal(sineLabel.status, 'ok');
    assert.equal(sineLabel.total, 1);
    assert.equal(sineLabel.retrieval.lexicalCandidates, 0, 'no lexical term match for Sine wave');
    assert.equal(sineLabel.retrieval.semanticCandidates, 1);
    assert.equal(sineLabel.hits[0].excerpt, 'Sine wave');
    assert.equal(sineLabel.hits[0].lexicalScore, null);
    assert.equal(sineLabel.hits[0].modality, 'audio_event');
    assert.equal(sineLabel.hits[0].kind, 'sound_label');
    assert.equal(sineLabel.hits[0].basis, 'inferred');
    assert.equal(typeof sineLabel.hits[0].semanticScore, 'number');
    const musicOnly = await service.searchMedia({ mediaId, query: 'speech', modalities: ['music'], mode: 'semantic' });
    assert.equal(musicOnly.status, 'ok');
    assert.equal(musicOnly.total, 1);
    assert.equal(musicOnly.retrieval.semanticCandidates, 1);
    assert.equal(musicOnly.hits[0].modality, 'music');
    assert.equal(musicOnly.hits[0].kind, 'music_label');
    assert.equal(musicOnly.hits[0].excerpt, 'Music');
    assert.equal(musicOnly.hits[0].textType, 'summary_or_inference');
    const filteredNoHit = await service.searchMedia({ mediaId, startMs: 0, endMs: 4000, query: 'zzzznomatch', label: 'Music', mode: 'hybrid' });
    assert.equal(filteredNoHit.status, 'no_hits');
    assert.equal(filteredNoHit.retrieval.lexicalCandidates, 0);
    assert.equal(filteredNoHit.retrieval.semanticCandidates, 0, 'non-matching labels are excluded before cosine scoring');
    assert.deepEqual(filteredNoHit.coverage.modalities, ['audio_event', 'music']);
    assert.equal(filteredNoHit.coverage.complete, true);
    assert.match(filteredNoHit.coverageStatement, /No hits in indexed scope/);
    assert.match(filteredNoHit.coverageStatement, /lexical\+semantic result/);
    assert.match(filteredNoHit.coverageStatement, /not proof/);
  } finally { service.close(); cleanupDir(w.dir); }
});
