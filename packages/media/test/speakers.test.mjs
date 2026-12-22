import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { MediaService, MediaError } from '../dist/index.js';
import { makeTempDir, cleanupDir, makeWavFile, makeIds, makeClock, audioProbeResult, makeFakeProbe, makeAudioAnalyzer, makeSpeechAnalyzer, makeDiarizationAnalyzer, waitUntil } from '../test-support/harness.mjs';

function auth(localPaths = []) { return { turnId: 'turn-1', localPaths, attachments: [], cwd: null }; }
function workspace(durationMs = 5000) {
  const dir = makeTempDir('dsh-media-speakers-');
  const mediaDir = join(dir, 'media');
  mkdirSync(mediaDir, { recursive: true });
  const wav = join(mediaDir, 'sample.wav');
  const made = makeWavFile(wav, { durationMs, toneMs: Math.min(500, Math.max(100, Math.round(durationMs / 2))) });
  return { dir, mediaDir, wav, dataDir: join(dir, 'data'), ...made };
}
function makeService({ dataDir, durationMs = 5000, speechAnalyzer, diarizationAnalyzer, config = {}, dependencies = {}, clock = makeClock(), ids = makeIds() } = {}) {
  const service = new MediaService({ dataDir, config, dependencies: { clock: clock.clock, ids, probe: makeFakeProbe(audioProbeResult({ durationMs })), analyzers: [makeAudioAnalyzer()], ...(speechAnalyzer === undefined ? {} : { speechAnalyzer }), ...(diarizationAnalyzer === undefined ? {} : { diarizationAnalyzer }), ...dependencies } });
  return { service, clock, ids };
}
function speechFrom(segments) {
  return makeSpeechAnalyzer({ respond: async (input) => ({ language: 'en', analyzed: { ...input.window }, segments: segments.filter((segment) => segment.startMs >= input.window.startMs && segment.endMs <= input.window.endMs).map((segment) => ({ ...segment })) }) });
}
function diarizationFrom(segments) {
  return makeDiarizationAnalyzer({ respond: async (input) => ({ analyzed: { ...input.range }, segments: segments.filter((segment) => segment.startMs >= input.range.startMs && segment.endMs <= input.range.endMs).map((segment) => ({ ...segment })) }) });
}

const BASE_TRANSCRIPTS = [
  { startMs: 0, endMs: 1000, text: 'alpha unique', confidence: 0.6, basis: 'observed' },
  { startMs: 1000, endMs: 2000, text: 'beta conflict', confidence: 0.6, basis: 'observed' },
  { startMs: 2000, endMs: 3000, text: 'gamma faint', confidence: 0.6, basis: 'observed' },
  { startMs: 3000, endMs: 4000, text: 'delta silent', confidence: 0.6, basis: 'observed' },
  { startMs: 4000, endMs: 5000, text: 'epsilon again', confidence: 0.6, basis: 'observed' },
];
const BASE_TURNS = [
  { startMs: 0, endMs: 850, speakerId: 'raw_a', confidence: 0.9, basis: 'observed' },
  { startMs: 1000, endMs: 1550, speakerId: 'raw_a', confidence: 0.9, basis: 'observed' },
  { startMs: 1450, endMs: 2000, speakerId: 'raw_b', confidence: 0.8, basis: 'observed' },
  { startMs: 2080, endMs: 2200, speakerId: 'raw_b', confidence: 0.8, basis: 'observed' },
  { startMs: 4300, endMs: 5000, speakerId: 'raw_b', confidence: 0.8, basis: 'observed' },
];

test('service seam: diarization produces immutable anonymous speaker turns and independent overlap alignments; conflicts, low confidence and no overlap stay explicit', async () => {
  const w = workspace(5000);
  const { service } = makeService({ dataDir: w.dataDir, durationMs: 5000, speechAnalyzer: speechFrom(BASE_TRANSCRIPTS), diarizationAnalyzer: diarizationFrom(BASE_TURNS) });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    assert.equal(service.getStatus().features.speakerDiarization, true);
    const runtime = await service.getRuntimeStatus();
    assert.equal(runtime.diarization.configured, true);
    assert.equal(runtime.diarization.analyzerId, 'fake-diarization');
    const read = await service.readMedia({ mediaId: opened.mediaId, confirm: true, startMs: 0, endMs: 5000 });
    assert.equal(read.ok, true);
    assert.equal(read.analysis.status, 'analyzed');
    assert.equal(read.speakerAnalysis.status, 'analyzed');
    assert.equal(read.speakerAnalysis.degraded, false);
    assert.equal(read.speakerAnalysis.degradedReason, null);
    assert.equal(read.speakerCoverage.streams[0].status, 'full');
    const transcripts = read.items.filter((item) => item.kind === 'transcript');
    const turns = read.items.filter((item) => item.modality === 'speaker' && item.kind === 'speaker_turn');
    const alignments = read.items.filter((item) => item.modality === 'alignment' && item.kind === 'speaker_alignment');
    assert.equal(transcripts.length, 5);
    assert.equal(turns.length, 5);
    assert.equal(alignments.length, 5);
    const byText = new Map(transcripts.map((item) => [item.text, item]));
    const t1 = byText.get('alpha unique');
    const t2 = byText.get('beta conflict');
    const t3 = byText.get('gamma faint');
    const t4 = byText.get('delta silent');
    const t5 = byText.get('epsilon again');
    assert.equal(t1.speaker.status, 'assigned');
    assert.equal(t1.speaker.speakerId, 'SPEAKER_01');
    assert.equal(t1.speaker.confidence, 0.85);
    assert.equal(t1.speaker.method, 'time_overlap_v1');
    assert.equal(t1.speaker.alignmentEvidenceIds.length, 1);
    assert.equal(t1.speaker.turnEvidenceIds.length, 1);
    assert.equal(t2.speaker.status, 'conflict');
    assert.equal(t2.speaker.speakerId, null);
    assert.deepEqual([...t2.speaker.speakerIds].sort(), ['SPEAKER_01', 'SPEAKER_02']);
    assert.equal(t2.speaker.reason, 'multiple_speakers_overlap');
    assert.equal(t3.speaker.status, 'unassigned');
    assert.equal(t3.speaker.speakerId, null);
    assert.equal(t3.speaker.reason, 'low_confidence');
    assert.equal(t3.speaker.confidence, 0.12);
    assert.equal(t4.speaker.status, 'unassigned');
    assert.equal(t4.speaker.reason, 'no_overlap');
    assert.equal(t4.speaker.confidence, 0);
    assert.deepEqual(t4.speaker.turnEvidenceIds, []);
    assert.equal(t5.speaker.status, 'assigned');
    assert.equal(t5.speaker.speakerId, 'SPEAKER_02');
    assert.equal(t5.speaker.confidence, 0.7);
    assert.equal(new Set(turns.map((item) => item.evidenceId)).size, 5);
    assert.ok(turns.every((item) => item.text.includes('anonymous speaker turn') && item.basis === 'observed' && (item.confidence === 0.9 || item.confidence === 0.8)));
    assert.ok(alignments.every((item) => item.textType === 'summary_or_inference' && item.basis === 'inferred'));
    // Every speaker turn is an immutable, provenance-carrying media evidence row.
    const firstTurn = await service.getEvidence(turns[0].evidenceId);
    assert.equal(firstTurn.kind, 'speaker_turn');
    assert.equal(firstTurn.modality, 'speaker');
    assert.equal(firstTurn.payload.speakerId, 'SPEAKER_01');
    assert.equal(firstTurn.payload.anonymous, true);
    assert.equal(firstTurn.payload.identityBound, false);
    assert.equal(firstTurn.analyzer.id, 'fake-diarization');
    assert.equal(firstTurn.analyzer.version, '1');
    assert.equal(firstTurn.analyzer.model, 'fake-diarizer');
    assert.equal(firstTurn.analyzer.runId.length > 0, true);
    assert.match(firstTurn.analyzer.paramsHash, /^[0-9a-f]{64}$/);
    assert.equal(Object.isFrozen(firstTurn), true);
    // The alignment is independent evidence with both sides referenced; the transcript is untouched.
    const conflictAlignment = await service.getEvidence(t2.speaker.alignmentEvidenceIds[0]);
    assert.equal(conflictAlignment.kind, 'speaker_alignment');
    assert.equal(conflictAlignment.modality, 'alignment');
    assert.equal(conflictAlignment.basis, 'inferred');
    assert.equal(conflictAlignment.confidence, 0.55);
    assert.equal(conflictAlignment.payload.transcriptEvidenceId, t2.evidenceId);
    assert.equal(conflictAlignment.payload.status, 'conflict');
    assert.equal(conflictAlignment.payload.method, 'time_overlap_v1');
    assert.equal(conflictAlignment.payload.turnEvidenceIds.length, 2);
    assert.deepEqual(conflictAlignment.derivedFrom, [t2.evidenceId, ...conflictAlignment.payload.turnEvidenceIds]);
    assert.equal(conflictAlignment.analyzer.id, 'media-speaker-time-overlap');
    assert.match(conflictAlignment.analyzer.paramsHash, /^[0-9a-f]{64}$/);
    const transcriptEvidence = await service.getEvidence(t2.evidenceId);
    assert.equal(transcriptEvidence.payload.text, 'beta conflict');
    assert.equal(transcriptEvidence.payload.text.includes('SPEAKER_'), false);
    assert.equal(transcriptEvidence.confidence, 0.6);
    // Media read can show speaker rows and alignment rows separately or together.
    const onlySpeakers = await service.readMedia({ mediaId: opened.mediaId, confirm: true, startMs: 0, endMs: 5000, modalities: ['speaker'] });
    assert.equal(onlySpeakers.items.length, 5);
    assert.ok(onlySpeakers.items.every((item) => item.modality === 'speaker' && item.kind === 'speaker_turn'));
    const onlyAlignments = await service.readMedia({ mediaId: opened.mediaId, confirm: true, startMs: 0, endMs: 5000, modalities: ['alignment'] });
    assert.equal(onlyAlignments.items.length, 5);
    assert.ok(onlyAlignments.items.every((item) => item.modality === 'alignment' && item.textType === 'summary_or_inference'));
    // Search hits carry the same independent annotation and evidence ids, never a forced speaker.
    const beta = await service.searchMedia({ mediaId: opened.mediaId, query: 'beta' });
    assert.equal(beta.hits.length, 1);
    assert.equal(beta.hits[0].evidenceId, t2.evidenceId);
    assert.equal(beta.hits[0].speaker.status, 'conflict');
    assert.equal(beta.hits[0].speaker.speakerId, null);
    assert.deepEqual(beta.hits[0].speaker.alignmentEvidenceIds, t2.speaker.alignmentEvidenceIds);
    const alpha = await service.searchMedia({ mediaId: opened.mediaId, query: 'alpha' });
    assert.equal(alpha.hits[0].speaker.speakerId, 'SPEAKER_01');
    // Overview exposes speaker turns/annotations and counts, and excludes them from structural items.
    const overview = await service.getMediaOverview({ mediaId: opened.mediaId, confirm: true, limit: 20 });
    assert.equal(overview.speakerAnalysis.status, 'covered');
    assert.equal(overview.speakerCoverage.streams[0].status, 'full');
    assert.equal(overview.semantic.speech.length, 5);
    assert.ok(overview.semantic.speech.every((item) => item.speaker !== undefined));
    assert.equal(overview.semantic.speakers.length, 5);
    assert.equal(overview.semantic.speakerTotal, 5);
    assert.equal(overview.semantic.speakerAlignments.length, 5);
    assert.equal(overview.semantic.speakerConflicts, 1);
    assert.equal(overview.semantic.speakerUnassigned, 2);
    assert.equal(overview.semantic.speakerNotAnalyzed, 0);
    assert.deepEqual([...new Set(overview.semantic.speakers.map((item) => item.speakerId))].sort(), ['SPEAKER_01', 'SPEAKER_02']);
    assert.ok(overview.structural.items.every((item) => item.kind === 'audio_activity'));
    assert.equal((await service.getEvidence(turns[0].evidenceId)).payload.speakerId, 'SPEAKER_01');
  } finally { service.close(); cleanupDir(w.dir); }
});

test('service seam: media_search filters boundedly by anonymous speaker label/modality, preserves ranking, excludes conflicts/unassigned, and never mutates evidence', async () => {
  const w = workspace(5000);
  const words = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
  const transcripts = BASE_TRANSCRIPTS.map((segment, index) => ({ ...segment, text: 'common ' + words[index] }));
  const turns = [
    { startMs: 0, endMs: 2000, speakerId: 'raw_a', confidence: 0.9, basis: 'observed' },
    { startMs: 1900, endMs: 2500, speakerId: 'raw_a', confidence: 0.9, basis: 'observed' },
    { startMs: 2400, endMs: 3000, speakerId: 'raw_b', confidence: 0.8, basis: 'observed' },
    { startMs: 3100, endMs: 4000, speakerId: 'raw_b', confidence: 0.8, basis: 'observed' },
  ];
  const { service } = makeService({ dataDir: w.dataDir, durationMs: 5000, speechAnalyzer: speechFrom(transcripts), diarizationAnalyzer: diarizationFrom(turns) });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const read = await service.readMedia({ mediaId: opened.mediaId, confirm: true, startMs: 0, endMs: 5000 });
    const rowAt = (startMs) => read.items.find((item) => item.kind === 'transcript' && item.startMs === startMs);
    assert.equal(rowAt(0).speaker.status, 'assigned');
    assert.equal(rowAt(0).speaker.speakerId, 'SPEAKER_01');
    assert.equal(rowAt(1000).speaker.speakerId, 'SPEAKER_01');
    assert.equal(rowAt(2000).speaker.status, 'conflict');
    assert.equal(rowAt(3000).speaker.status, 'assigned');
    assert.equal(rowAt(3000).speaker.speakerId, 'SPEAKER_02');
    assert.equal(rowAt(4000).speaker.status, 'unassigned');
    const countsBeforeSearch = service.getStatus().counts;
    const all = await service.searchMedia({ mediaId: opened.mediaId, query: 'common', limit: 20 });
    assert.equal(all.status, 'ok');
    assert.equal(all.total, 5);
    assert.equal(all.returned, 5);
    assert.equal(all.requested.speakerId, null);
    assert.equal(all.speakerCoverage, null);
    assert.ok(all.hits.every((hit) => typeof hit.evidenceId === 'string' && hit.speaker !== undefined));
    const unfilteredIds = all.hits.map((hit) => hit.evidenceId);
    const byStart = (hit) => hit.startMs;
    const expected = [0, 1000, 2000, 3000, 4000].map((ms) => rowAt(ms).evidenceId);
    const first = await service.searchMedia({ mediaId: opened.mediaId, query: 'common', speakerId: 'SPEAKER_01', limit: 20 });
    assert.equal(first.status, 'ok');
    assert.deepEqual(first.hits.map((hit) => hit.startMs), [0, 1000]);
    assert.deepEqual(first.hits.map((hit) => hit.evidenceId), expected.slice(0, 2));
    assert.deepEqual(first.hits.map((hit) => hit.evidenceId), unfilteredIds.filter((id) => expected.slice(0, 2).includes(id)), 'ranking of filtered subset is unchanged');
    assert.ok(first.hits.every((hit) => hit.speaker.status === 'assigned' && hit.speaker.speakerId === 'SPEAKER_01'));
    assert.equal(first.requested.speakerId, 'SPEAKER_01');
    assert.notEqual(first.speakerCoverage, null);
    assert.equal(first.speakerCoverage.complete, true);
    assert.match(first.speakerCoverageStatement, /complete/i);
    const second = await service.searchMedia({ mediaId: opened.mediaId, query: 'common', speakerId: 'SPEAKER_02', limit: 20 });
    assert.deepEqual(second.hits.map((hit) => hit.startMs), [3000]);
    assert.equal(second.hits[0].speaker.speakerId, 'SPEAKER_02');
    assert.deepEqual(second.hits[0].speaker.alignmentEvidenceIds, [rowAt(3000).speaker.alignmentEvidenceIds[0]]);
    const speakerModality = await service.searchMedia({ mediaId: opened.mediaId, query: 'common', modalities: ['speaker'], limit: 20 });
    assert.deepEqual(speakerModality.hits.map((hit) => hit.startMs), [0, 1000, 3000]);
    assert.deepEqual(speakerModality.requested.modalities, ['speaker']);
    assert.equal(speakerModality.speakerCoverage.complete, true);
    const combined = await service.searchMedia({ mediaId: opened.mediaId, query: 'common', modalities: ['transcript', 'speaker'], speakerId: 'SPEAKER_02', limit: 20 });
    assert.deepEqual(combined.hits.map((hit) => hit.startMs), [3000]);
    assert.deepEqual(combined.requested.modalities, ['speech', 'speaker']);
    const unknown = await service.searchMedia({ mediaId: opened.mediaId, query: 'common', speakerId: 'SPEAKER_09', limit: 20 });
    assert.equal(unknown.status, 'no_hits');
    assert.equal(unknown.hits.length, 0);
    assert.equal(unknown.total, 0);
    assert.match(unknown.coverageStatement, /No hits in indexed scope/);
    assert.equal(unknown.speakerCoverage.complete, true);
    assert.match(unknown.speakerCoverageStatement, /complete/i);
    assert.match(unknown.speakerCoverageStatement, /not proof/i);
    assert.equal(unknown.coverageUnknown, false);
    for (const invalid of ['spk_1', 'SPEAKER_1', 'Alice', 'SPEAKER_00x']) {
      await assert.rejects(service.searchMedia({ mediaId: opened.mediaId, query: 'common', speakerId: invalid }), (error) => error instanceof MediaError && error.code === 'MEDIA_INVALID_INPUT');
    }
    assert.deepEqual(service.getStatus().counts, countsBeforeSearch, 'search filters and annotations never mutate authoritative rows');
    assert.equal(byStart(all.hits[0]) <= byStart(all.hits[1]), true);
  } finally { service.close(); cleanupDir(w.dir); }
});

test('service seam: repeated reads and same-version reruns are idempotent; a new diarizer version appends new turns and alignments while old evidence stays auditable', async () => {
  const w = workspace(3000);
  const transcripts = [
    { startMs: 0, endMs: 1000, text: 'first line', confidence: 0.7, basis: 'observed' },
    { startMs: 1000, endMs: 2000, text: 'second line', confidence: 0.7, basis: 'observed' },
    { startMs: 2000, endMs: 3000, text: 'third line', confidence: 0.7, basis: 'observed' },
  ];
  const callsV1 = [];
  const v1 = makeDiarizationAnalyzer({ calls: callsV1, respond: async (input) => ({ analyzed: { ...input.range }, segments: [
    { startMs: 0, endMs: 1500, speakerId: 'a', confidence: 0.9, basis: 'observed' },
    { startMs: 1500, endMs: 3000, speakerId: 'b', confidence: 0.8, basis: 'observed' },
  ] }) });
  const ids = makeIds();
  const first = makeService({ dataDir: w.dataDir, durationMs: 3000, speechAnalyzer: speechFrom(transcripts), diarizationAnalyzer: v1, ids });
  let oldTurnIds = []; let oldAlignmentIds = []; let oldTurnSnapshot; let jobId;
  try {
    const opened = await first.service.openMedia({ path: w.wav }, auth([w.wav]));
    const read1 = await first.service.readMedia({ mediaId: opened.mediaId, confirm: true, startMs: 0, endMs: 3000 });
    assert.equal(callsV1.length, 1);
    const read2 = await first.service.readMedia({ mediaId: opened.mediaId, confirm: true, startMs: 0, endMs: 3000 });
    assert.equal(callsV1.length, 1, 'same-version covered read must not call the diarizer again');
    assert.equal(read1.items.filter((item) => item.kind === 'speaker_turn').length, 2);
    assert.equal(read2.items.filter((item) => item.kind === 'speaker_turn').length, 2);
    assert.equal(read2.items.filter((item) => item.kind === 'speaker_alignment').length, 3);
    const counts = first.service.getStatus().counts;
    const rerun = await first.service.rerunSpeakerAnalysis(opened.mediaId);
    assert.equal(rerun.jobs.length, 1);
    jobId = rerun.jobs[0].taskId;
    await waitUntil(() => first.service.listTasks().then((tasks) => tasks.find((task) => task.taskId === jobId)?.status === 'complete'));
    assert.equal(callsV1.length, 1, 'same-version explicit rerun reuses the complete idempotent job');
    assert.deepEqual(first.service.getStatus().counts, counts, 'same-version rerun never duplicates turns, alignments, coverage or tasks');
    oldTurnIds = read1.items.filter((item) => item.kind === 'speaker_turn').map((item) => item.evidenceId);
    oldAlignmentIds = read1.items.filter((item) => item.kind === 'speaker_alignment').map((item) => item.evidenceId);
    oldTurnSnapshot = await first.service.getEvidence(oldTurnIds[0]);
    assert.equal((await first.service.searchMedia({ mediaId: opened.mediaId, query: 'first' })).hits[0].speaker.speakerId, 'SPEAKER_01');
    assert.equal((await first.service.searchMedia({ mediaId: opened.mediaId, query: 'second' })).hits[0].speaker.status, 'conflict');
  } finally { first.service.close(); }
  const callsV2 = [];
  const v2 = makeDiarizationAnalyzer({ version: '2', model: 'fake-diarizer-v2', params: { clusters: 3 }, calls: callsV2, respond: async (input) => ({ analyzed: { ...input.range }, segments: [
    { startMs: 0, endMs: 1000, speakerId: 'x', confidence: 0.95, basis: 'observed' },
    { startMs: 1000, endMs: 2000, speakerId: 'y', confidence: 0.85, basis: 'observed' },
    { startMs: 2000, endMs: 3000, speakerId: 'z', confidence: 0.75, basis: 'observed' },
  ] }) });
  const second = makeService({ dataDir: w.dataDir, durationMs: 3000, speechAnalyzer: speechFrom(transcripts), diarizationAnalyzer: v2, ids });
  try {
    const opened = await second.service.openMedia({ path: w.wav }, auth([w.wav]));
    const read3 = await second.service.readMedia({ mediaId: opened.mediaId, confirm: true, startMs: 0, endMs: 3000 });
    assert.equal(callsV2.length, 1, 'a new diarizer model/version/params reruns over previously covered range');
    const allTurns = read3.items.filter((item) => item.kind === 'speaker_turn');
    const newTurns = allTurns.filter((item) => !oldTurnIds.includes(item.evidenceId));
    const newAlignments = read3.items.filter((item) => item.kind === 'speaker_alignment');
    assert.equal(allTurns.length, 5);
    assert.equal(newTurns.length, 3, 'speaker-count change from two to three clusters is reflected');
    assert.equal(newAlignments.length, 6, 'old three alignments plus three new alignments stay auditable');
    assert.equal(new Set(newTurns.map((item) => item.text)).size, 3);
    const newTexts = newTurns.map((item) => item.evidenceId);
    assert.equal(newTexts.some((id) => oldTurnIds.includes(id)), false);
    assert.equal(newAlignments.some((item) => oldAlignmentIds.includes(item.evidenceId)), true);
    const old = await second.service.getEvidence(oldTurnIds[0]);
    assert.deepEqual(old, oldTurnSnapshot, 'old evidence is retained byte-for-byte after version rerun');
    const annotated = read3.items.filter((item) => item.kind === 'transcript');
    assert.deepEqual(annotated.map((item) => item.speaker.speakerId), ['SPEAKER_01', 'SPEAKER_02', 'SPEAKER_03']);
    const rerunV2 = await second.service.rerunSpeakerAnalysis(opened.mediaId);
    assert.equal(rerunV2.jobs.length, 1);
    await waitUntil(async () => (await second.service.listTasks()).find((task) => task.taskId === rerunV2.jobs[0].taskId)?.status === 'complete');
    assert.equal(callsV2.length, 1, 'new-version job is idempotent too');
    const after = await second.service.readMedia({ mediaId: opened.mediaId, confirm: true, startMs: 0, endMs: 3000 });
    assert.equal(after.items.filter((item) => item.kind === 'speaker_turn').length, 5);
    assert.equal(after.items.filter((item) => item.kind === 'speaker_alignment').length, 6);
    const oldJob = (await second.service.listTasks()).find((task) => task.taskId === jobId);
    assert.equal(oldJob?.kind, 'speaker_diarization');
    assert.equal(oldJob?.status, 'complete');
  } finally { second.service.close(); cleanupDir(w.dir); }
});

test('service seam: diarization failure and empty/low-audio results degrade speaker attribution only; transcripts and lexical search stay usable', async () => {
  const w = workspace(2000);
  const transcripts = [
    { startMs: 0, endMs: 1000, text: 'searchable survivor', confidence: 0.8, basis: 'observed' },
    { startMs: 1000, endMs: 2000, text: 'second survivor', confidence: 0.8, basis: 'observed' },
  ];
  const failing = makeDiarizationAnalyzer({ calls: [], respond: async () => { throw new MediaError('MEDIA_ANALYSIS_FAILED', 'fake diarizer failure'); } });
  const first = makeService({ dataDir: join(w.dir, 'data-fail'), durationMs: 2000, speechAnalyzer: speechFrom(transcripts), diarizationAnalyzer: failing });
  try {
    const opened = await first.service.openMedia({ path: w.wav }, auth([w.wav]));
    const read = await first.service.readMedia({ mediaId: opened.mediaId, confirm: true, startMs: 0, endMs: 2000 });
    assert.equal(read.ok, true);
    assert.equal(read.analysis.status, 'analyzed');
    assert.equal(read.items.filter((item) => item.kind === 'transcript').length, 2);
    assert.equal(read.speakerAnalysis.status, 'failed');
    assert.equal(read.speakerAnalysis.degraded, true);
    assert.equal(read.speakerAnalysis.degradedReason, 'diarization-failed');
    assert.equal(read.speakerAnalysis.diagnosticCode, 'MEDIA_ANALYSIS_FAILED');
    assert.match(read.speakerAnalysis.note, /transcription and lexical search are unaffected/i);
    assert.ok(read.items.filter((item) => item.kind === 'transcript').every((item) => item.speaker.status === 'not_analyzed'));
    assert.equal(read.items.filter((item) => item.kind === 'speaker_turn').length, 0);
    const search = await first.service.searchMedia({ mediaId: opened.mediaId, query: 'searchable' });
    assert.equal(search.status, 'ok');
    assert.equal(search.hits.length, 1);
    assert.equal(search.hits[0].evidenceId, read.items.find((item) => item.text.startsWith('searchable')).evidenceId);
    assert.equal(search.hits[0].speaker.status, 'not_analyzed');
    const overview = await first.service.getMediaOverview({ mediaId: opened.mediaId, confirm: true });
    assert.equal(overview.speakerAnalysis.status, 'failed');
    assert.equal(overview.speakerAnalysis.degraded, true);
    assert.equal(overview.semantic.speech.length, 2);
    const tasks = await first.service.listTasks();
    assert.equal(tasks.some((task) => task.kind === 'speaker_diarization' && task.status === 'failed' && task.diagnosticCode === 'MEDIA_ANALYSIS_FAILED'), true);
  } finally { first.service.close(); }
  const empty = makeDiarizationAnalyzer({ respond: async (input) => ({ analyzed: { ...input.range }, segments: [] }) });
  const second = makeService({ dataDir: join(w.dir, 'data-empty'), durationMs: 2000, speechAnalyzer: speechFrom(transcripts), diarizationAnalyzer: empty });
  try {
    const opened = await second.service.openMedia({ path: w.wav }, auth([w.wav]));
    const read = await second.service.readMedia({ mediaId: opened.mediaId, confirm: true, startMs: 0, endMs: 2000 });
    assert.equal(read.ok, true);
    assert.equal(read.analysis.status, 'analyzed');
    assert.equal(read.speakerAnalysis.status, 'analyzed');
    assert.equal(read.speakerAnalysis.degraded, true);
    assert.equal(read.speakerAnalysis.degradedReason, 'no-speaker-turns');
    assert.match(read.speakerAnalysis.note, /no speaker turns/i);
    assert.equal(read.items.filter((item) => item.kind === 'transcript').length, 2);
    assert.ok(read.items.filter((item) => item.kind === 'transcript').every((item) => item.speaker.status === 'unassigned'));
    assert.equal(read.speakerCoverage.streams[0].status, 'full');
    assert.equal((await second.service.searchMedia({ mediaId: opened.mediaId, query: 'survivor' })).hits.length, 2);
  } finally { second.service.close(); cleanupDir(w.dir); }
});

test('service seam: a running diarization job is cancellable, records a stable status and adds no partial evidence', async () => {
  const w = workspace(2000);
  const calls = [];
  const hanging = makeDiarizationAnalyzer({ calls, respond: async (input) => await new Promise((_resolve, reject) => {
    input.signal?.addEventListener('abort', () => reject(new MediaError('MEDIA_CANCELLED', 'cancelled by test')), { once: true });
  }) });
  const { service } = makeService({ dataDir: w.dataDir, durationMs: 2000, diarizationAnalyzer: hanging });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const before = service.getStatus().counts;
    const rerun = await service.rerunSpeakerAnalysis(opened.mediaId);
    assert.equal(rerun.jobs.length, 1);
    assert.equal(rerun.jobs[0].kind, 'speaker_diarization');
    assert.ok(rerun.jobs[0].status === 'queued' || rerun.jobs[0].status === 'running');
    const jobId = rerun.jobs[0].taskId;
    await waitUntil(() => calls.length === 1);
    const cancelled = await service.cancelDiarizationJob(jobId);
    assert.equal(cancelled.taskId, jobId);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.diagnosticCode, 'MEDIA_CANCELLED');
    await waitUntil(async () => (await service.listTasks()).find((task) => task.taskId === jobId)?.status === 'cancelled');
    const after = service.getStatus().counts;
    assert.equal(after.evidence, before.evidence, 'cancelled diarization adds no turns or alignments');
    assert.equal(after.coverage, before.coverage, 'cancelled diarization adds no speaker coverage');
    assert.equal(after.tasks, before.tasks + 1);
    const resumed = await service.resumeDiarizationJob(jobId);
    assert.equal(resumed.status, 'queued');
    await waitUntil(() => calls.length >= 2);
    assert.equal((await service.cancelDiarizationJob(jobId)).status, 'cancelled');
  } finally { service.close(); cleanupDir(w.dir); }
});
