import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { MediaService, MediaError, runToolProcess, parseWhisperCppJson, buildWhisperCppArgs, buildFfmpegWindowArgs, createManagedSpeechAnalyzer, createWhisperCppSpeechAnalyzer } from '../dist/index.js';
import { makeTempDir, cleanupDir, makeWavFile, makeIds, makeClock, audioProbeResult, makeFakeProbe, makeAudioAnalyzer, makeSpeechAnalyzer, waitUntil } from '../test-support/harness.mjs';

function auth(localPaths = []) { return { turnId: 'turn-1', localPaths, attachments: [], cwd: null }; }
function workspace(durationMs = 1200) {
  const dir = makeTempDir('dsh-media-speech-');
  const mediaDir = join(dir, 'media');
  mkdirSync(mediaDir, { recursive: true });
  const wav = join(mediaDir, 'sample.wav');
  const made = makeWavFile(wav, { durationMs, toneMs: Math.min(500, Math.max(100, Math.round(durationMs / 2))) });
  return { dir, mediaDir, wav, dataDir: join(dir, 'data'), ...made };
}
function makeService({ dataDir, probe, analyzers = [], speechAnalyzer, config = {}, dependencies = {}, clock = makeClock(), ids = makeIds() } = {}) {
  const service = new MediaService({ dataDir, config, dependencies: { clock: clock.clock, ids, probe, analyzers, ...(speechAnalyzer === undefined ? {} : { speechAnalyzer }), ...dependencies } });
  return { service, clock, ids };
}
async function expectCode(promise, code) {
  await assert.rejects(promise, (error) => { assert.ok(error instanceof MediaError, 'expected MediaError, got ' + error?.name); assert.equal(error.code, code); return true; });
}

test('media_open stays light; media_read auto-analyzes only the requested speech window, appends immutable evidence, marks reuse and keeps speech coverage honest', async () => {
  const w = workspace(1200);
  const speechCalls = [];
  const speechAnalyzer = makeSpeechAnalyzer({ calls: speechCalls });
  const { service } = makeService({ dataDir: w.dataDir, probe: makeFakeProbe(audioProbeResult({ durationMs: 1200 })), analyzers: [makeAudioAnalyzer()], speechAnalyzer });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    assert.equal(opened.ok, true);
    assert.equal(speechCalls.length, 0, 'media_open must never run speech analysis');
    assert.equal(service.getStatus().counts.tasks, 0);
    assert.equal(opened.coverage.streams[0].status, 'full', 'only light structural coverage was added by open');
    assert.equal(service.getStatus().features.read, true);
    assert.equal(service.getStatus().features.speech, true);
    assert.equal(service.getStatus().features.heavyAnalysis, true);
    const before = service.getStatus().counts;
    const first = await service.readMedia({ mediaId: opened.mediaId, startMs: 0, endMs: 600, modalities: ['speech'] });
    assert.equal(first.ok, true);
    assert.equal(first.status, 'ok');
    assert.equal(speechCalls.length, 1);
    assert.deepEqual(speechCalls[0].window, { startMs: 0, endMs: 600 });
    assert.equal(speechCalls[0].streamIndex, 0);
    assert.equal(first.items.length, 1);
    const item = first.items[0];
    assert.equal(item.modality, 'speech');
    assert.equal(item.kind, 'transcript');
    assert.equal(item.textType, 'verbatim_transcript');
    assert.equal(item.basis, 'observed');
    assert.equal(item.text, 'spoken 0-300');
    assert.deepEqual(item.interval, { startMs: 0, endMs: 300 });
    assert.equal(item.confidence, 0.75);
    assert.equal(item.reused, false);
    assert.match(item.evidenceId, /^evd_/);
    assert.equal(item.provenance.id, 'fake-speech');
    assert.equal(item.provenance.version, '1');
    assert.equal(item.provenance.model, 'fake-whisper-segment');
    assert.match(item.provenance.runId, /^run_/);
    assert.match(item.provenance.paramsHash, /^[0-9a-f]{64}$/);
    assert.equal(first.analysis.status, 'analyzed');
    assert.deepEqual(first.analysis.uncovered, []);
    assert.equal(first.analysis.jobs.length, 1);
    assert.equal(first.analysis.jobs[0].kind, 'speech_transcript');
    assert.equal(first.analysis.jobs[0].status, 'complete');
    assert.equal(first.analysis.jobs[0].progress, 1);
    assert.equal(JSON.stringify(first).includes(w.wav), false, 'read results must not leak the source path');
    assert.equal(JSON.stringify(first).includes(w.mediaDir), false);
    const speechStream = first.speechCoverage.streams[0];
    assert.equal(speechStream.status, 'partial');
    assert.equal(speechStream.coveredMs, 600);
    assert.deepEqual(speechStream.gaps, [{ startMs: 600, endMs: 1200 }]);
    const scopeStream = first.coverage.streams[0];
    assert.equal(scopeStream.coveredMs, 600, 'requested-scope coverage is speech-only here');
    assert.deepEqual(scopeStream.gaps, [{ startMs: 600, endMs: 1200 }]);
    assert.equal(first.delivered.coverageUnknown, false);
    assert.equal(first.delivered.parts.length, 1);
    assert.equal(first.delivered.parts[0].evidenceId, item.evidenceId);
    assert.equal(first.delivered.truncated, false);
    assert.equal(first.truncated, false);
    assert.equal(first.nextCursor, null);
    const evidence = await service.getEvidence(item.evidenceId);
    assert.equal(evidence.modality, 'speech');
    assert.equal(evidence.interval.startMs, 0);
    assert.equal(evidence.analyzer.id, 'fake-speech');
    assert.equal(evidence.analyzer.model, 'fake-whisper-segment');
    assert.equal(evidence.payload.text, 'spoken 0-300');
    assert.equal(evidence.payload.wordTimestamps, false);
    assert.equal(evidence.payload.timestampGranularity, 'segment');
    assert.equal(evidence.confidence, 0.75);
    assert.equal(evidence.basis, 'observed');
    assert.equal(JSON.stringify(evidence).includes(w.wav), false);
    // Same request inside the same run is an idempotent reuse: no new model call and no new observation.
    const afterFirst = service.getStatus().counts;
    assert.equal(afterFirst.evidence, before.evidence + 1);
    assert.equal(afterFirst.coverage, before.coverage + 1);
    assert.equal(afterFirst.tasks, 1);
    assert.equal(afterFirst.requests, before.requests + 1);
    const second = await service.readMedia({ mediaId: opened.mediaId, startMs: 0, endMs: 600, modalities: ['speech'] });
    assert.equal(speechCalls.length, 1, 'covered range must not be re-transcribed');
    assert.equal(second.reused, true);
    assert.equal(second.reusedFromRequestId, first.requestId);
    assert.equal(second.items.length, 1);
    assert.equal(second.items[0].reused, true);
    assert.equal(second.items[0].evidenceId, item.evidenceId);
    assert.deepEqual(service.getStatus().counts, { ...afterFirst, requests: afterFirst.requests + 1 }, 'cache hit adds only a request row');
    // A different explicit window triggers exactly one more bounded call and appends a new run.
    const third = await service.readMedia({ mediaId: opened.mediaId, startMs: 600, endMs: 1200, modalities: ['speech'] });
    assert.equal(speechCalls.length, 2);
    assert.deepEqual(speechCalls[1].window, { startMs: 600, endMs: 1200 });
    assert.equal(third.reused, false);
    assert.equal(third.items.length, 1);
    assert.equal(third.items[0].evidenceId !== item.evidenceId, true);
    assert.notEqual(third.items[0].provenance.runId, item.provenance.runId);
    assert.equal(third.analysis.status, 'analyzed');
    assert.equal(third.speechCoverage.streams[0].status, 'full');
    assert.equal(third.speechCoverage.streams[0].coveredMs, 1200);
    assert.deepEqual(third.speechCoverage.streams[0].gaps, []);
    assert.equal((await service.getEvidence(item.evidenceId)).payload.text, 'spoken 0-300', 'old evidence must be unchanged');
    // Overlapping range is already covered: no model call, only overlapping rows.
    const overlap = await service.readMedia({ mediaId: opened.mediaId, startMs: 300, endMs: 900, modalities: ['speech'] });
    assert.equal(speechCalls.length, 2);
    assert.equal(overlap.reused, false, 'a new query window is not a cache hit even when its rows are reused evidence');
    assert.equal(overlap.items[0].reused, true);
    assert.equal(overlap.items.length, 1);
    assert.equal(overlap.items[0].interval.startMs, 600);
    // Requests persist normalized requested vs delivered.
    const requests = await service.listRequests(opened.mediaId);
    assert.equal(requests.length, 4);
    assert.deepEqual(requests[0].requested.range, { startMs: 300, endMs: 900 });
    assert.deepEqual(requests[0].requested.modalities, ['speech']);
    assert.equal(requests[0].reused, false);
    assert.equal(requests[0].requested.limit, 20);
    assert.equal(requests[0].requested.maxChars, 4000);
    const firstRecord = requests[3];
    assert.equal(firstRecord.requestId, first.requestId);
    assert.equal(firstRecord.status, 'delivered');
    assert.equal(firstRecord.coverageUnknown, false);
    assert.equal(firstRecord.delivered.parts.length, 1);
    assert.deepEqual(firstRecord.requested.range, { startMs: 0, endMs: 600 });
    const tasks = await service.listTasks();
    assert.equal(tasks.length, 2);
    assert.equal(tasks.every((task) => task.status === 'complete' && task.kind === 'speech_transcript'), true);
    assert.equal(Object.isFrozen(first), true);
    assert.equal(Object.isFrozen(first.items[0]), true);
  } finally {
    service.close();
    cleanupDir(w.dir);
  }
});
+
test('full-media and high-cost speech work requires explicit confirmation; estimates, bounded automatic windows and hard budgets are enforced', async () => {
  const w = workspace(1200);
  const calls = [];
  const speechAnalyzer = makeSpeechAnalyzer({ calls });
  const { service } = makeService({ dataDir: w.dataDir, probe: makeFakeProbe(audioProbeResult({ durationMs: 1200 })), analyzers: [makeAudioAnalyzer()], speechAnalyzer, config: { speechAutoConfirmMs: 500, speechWindowMs: 300 } });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const mediaId = opened.mediaId;
    const before = service.getStatus().counts;
    const full = await service.readMedia({ mediaId, modalities: ['speech'] });
    assert.equal(full.ok, true);
    assert.equal(full.status, 'gap');
    assert.deepEqual(full.items, []);
    assert.equal(full.analysis.status, 'confirmation_required');
    assert.equal(full.analysis.estimate.durationMs, 1200);
    assert.equal(full.analysis.estimate.windows, 4);
    assert.equal(full.analysis.estimate.decodedBytes, 1200 * 32);
    assert.equal(full.analysis.estimate.requiresConfirmation, true);
    assert.equal(full.analysis.estimate.confirmationReason, 'full_media_index');
    assert.equal(full.analysis.estimate.withinBudget, true);
    assert.equal(full.analysis.estimate.budget.maxConcurrency, 1);
    assert.ok(full.analysis.estimate.estimatedWallMs > 0);
    assert.equal(full.analysis.estimate.estimatedCostUsd, 0);
    assert.match(full.continuation, /confirm:true/);
    assert.equal(calls.length, 0, 'unconfirmed full-media index must not run the analyzer');
    assert.equal((await service.listTasks()).length, 0);
    assert.equal(service.getStatus().counts.coverage, before.coverage, 'no coverage may be added without confirmation');
    assert.equal(service.getStatus().counts.evidence, before.evidence);
    assert.equal(service.getStatus().counts.requests, before.requests + 1);
    const fullRecord = (await service.listRequests(mediaId))[0];
    assert.equal(fullRecord.status, 'confirmation_required');
    assert.equal(fullRecord.coverageUnknown, true);
    assert.equal(fullRecord.delivered.parts.length, 0);
    assert.equal(fullRecord.requested.confirm, false);
    // media_overview also refuses to turn the default whole-media glance into an index.
    const overview = await service.getMediaOverview({ mediaId });
    assert.equal(overview.speechAnalysis.status, 'confirmation_required');
    assert.equal(overview.speechAnalysis.estimate.confirmationReason, 'full_media_index');
    assert.equal(overview.speechCoverage.streams[0].status, 'not_analyzed');
    assert.equal(overview.semantic.status, 'not_analyzed');
    assert.deepEqual(overview.semantic.speech, []);
    assert.equal(overview.speechAnalysis.jobs.length, 0);
    assert.equal(calls.length, 0);
    // A narrow explicit overview range is low-cost and automatically analyzes only that window.
    const narrow = await service.getMediaOverview({ mediaId, startMs: 0, endMs: 300 });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].window, { startMs: 0, endMs: 300 });
    assert.equal(narrow.speechAnalysis.status, 'analyzed');
    assert.equal(narrow.semantic.status, 'available');
    assert.equal(narrow.semantic.speech.length, 1);
    assert.equal(narrow.semantic.speechTotal, 1);
    assert.equal(narrow.semantic.speech[0].text, 'spoken 0-150');
    assert.equal(narrow.semantic.speech[0].basis, 'observed');
    assert.match(narrow.semantic.speech[0].evidenceId, /^evd_/);
    assert.deepEqual(narrow.speechCoverage.streams[0].gaps, [{ startMs: 300, endMs: 1200 }]);
    assert.equal(narrow.speechCoverage.streams[0].coveredMs, 300);
    assert.equal(narrow.structural.items.every((item) => item.modality !== 'speech'), true, 'transcripts belong to semantic speech entries, not structural items');
    // Confirmed remaining work is high-cost (900ms > 500ms auto limit): it starts a background job and returns.
    const confirmed = await service.readMedia({ mediaId, modalities: ['speech'], confirm: true });
    assert.ok(['queued', 'running'].includes(confirmed.analysis.status), 'large confirmed work goes to the background; got ' + confirmed.analysis.status);
    assert.equal(confirmed.analysis.jobs.length, 1);
    assert.ok(['queued', 'running'].includes(confirmed.analysis.jobs[0].status));
    assert.ok(confirmed.analysis.estimate.durationMs === 900);
    assert.equal(confirmed.analysis.estimate.requiresConfirmation, true);
    await waitUntil(async () => { const tasks = await service.listTasks(); return tasks.length === 2 && tasks.every((task) => task.status === 'complete'); });
    assert.equal(calls.length, 4);
    assert.deepEqual(calls.map((call) => call.window), [
      { startMs: 0, endMs: 300 }, { startMs: 300, endMs: 600 }, { startMs: 600, endMs: 900 }, { startMs: 900, endMs: 1200 },
    ]);
    const complete = await service.readMedia({ mediaId, modalities: ['speech'] });
    assert.equal(complete.analysis.status, 'covered');
    assert.equal(complete.speechCoverage.streams[0].status, 'full');
    assert.equal(complete.speechCoverage.streams[0].coveredMs, 1200);
    assert.deepEqual(complete.speechCoverage.streams[0].gaps, []);
    assert.equal(complete.items.length, 4);
    assert.equal(complete.items.every((item) => item.textType === 'verbatim_transcript' && item.basis === 'observed'), true);
    assert.deepEqual(complete.items.map((item) => item.interval.startMs), [0, 300, 600, 900]);
  } finally {
    service.close();
    cleanupDir(w.dir);
  }

  const budgetCases = [
    ['duration', { speechMaxDurationMsPerRequest: 500 }],
    ['calls', { speechWindowMs: 300, speechMaxCallsPerRequest: 2 }],
    ['decoded bytes', { speechMaxDecodedBytesPerRequest: 1000 }],
    ['wall clock', { speechEstimatedLoadMs: 0, speechEstimatedRtf: 1, speechMaxWallMsPerRequest: 500 }],
    ['cost', { speechEstimatedCostPerAudioMsUsd: 0.001, speechMaxCostPerRequestUsd: 0.5 }],
    ['lifetime calls', { speechWindowMs: 300, speechMaxCallsTotal: 2 }],
  ];
  for (const [label, config] of budgetCases) {
    const b = workspace(1200);
    const budgetCalls = [];
    const budgetService = makeService({ dataDir: b.dataDir, probe: makeFakeProbe(audioProbeResult({ durationMs: 1200 })), analyzers: [makeAudioAnalyzer()], speechAnalyzer: makeSpeechAnalyzer({ calls: budgetCalls }), config }).service;
    try {
      const opened = await budgetService.openMedia({ path: b.wav }, auth([b.wav]));
      const before = budgetService.getStatus().counts;
      await expectCode(budgetService.readMedia({ mediaId: opened.mediaId, startMs: 0, endMs: 1200, modalities: ['speech'], confirm: true }), 'MEDIA_BUDGET_EXCEEDED');
      assert.equal(budgetCalls.length, 0, label + ': no analyzer call before the hard budget check');
      assert.equal(budgetService.getStatus().counts.tasks, 0, label + ': no job created');
      assert.equal(budgetService.getStatus().counts.evidence, before.evidence, label);
      assert.equal(budgetService.getStatus().counts.coverage, before.coverage, label);
      const records = await budgetService.listRequests(opened.mediaId);
      assert.equal(records.length, 1, label + ': failed read is still recorded');
      assert.equal(records[0].status, 'budget_exceeded', label);
      assert.equal(records[0].errorCode, 'MEDIA_BUDGET_EXCEEDED', label);
      assert.equal(records[0].coverageUnknown, true, label);
      assert.equal(records[0].delivered, null, label);
      assert.equal(JSON.stringify(records[0]).includes(b.wav), false, label + ': safe error without path');
    } finally {
      budgetService.close();
      cleanupDir(b.dir);
    }
  }
});
+
test('background speech job: progress, cancel with partial evidence readable, checkpoint resume without repeating completed windows, timeout is safe', async () => {
  const w = workspace(1200);
  const calls = [];
  let blockedSecond = true;
  const speechAnalyzer = makeSpeechAnalyzer({ calls, respond: async (input) => {
    if (input.window.startMs === 600 && blockedSecond) {
      blockedSecond = false;
      await new Promise((_resolve, reject) => {
        const onAbort = () => reject(new MediaError('MEDIA_CANCELLED', 'cancelled'));
        if (input.signal?.aborted) onAbort();
        else input.signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    return { language: 'en', analyzed: { ...input.window }, segments: [{ startMs: input.window.startMs, endMs: input.window.endMs, text: 'window ' + input.window.startMs + '-' + input.window.endMs, confidence: 0.9, basis: 'observed' }] };
  } });
  const { service } = makeService({ dataDir: w.dataDir, probe: makeFakeProbe(audioProbeResult({ durationMs: 1200 })), analyzers: [makeAudioAnalyzer()], speechAnalyzer, config: { speechAutoConfirmMs: 600, speechWindowMs: 600 } });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const mediaId = opened.mediaId;
    const started = await service.readMedia({ mediaId, modalities: ['speech'], confirm: true });
    assert.equal(started.ok, true);
    assert.ok(['queued', 'running'].includes(started.analysis.status));
    assert.equal(started.analysis.jobs.length, 1);
    const taskId = started.analysis.jobs[0].taskId;
    assert.match(taskId, /^job_/);
    await waitUntil(async () => (await service.listTasks()).some((task) => task.taskId === taskId && task.progress === 0.5));
    assert.equal(calls.length, 2, 'window 1 completed; window 2 is now blocked on its in-flight analyzer call');
    let task = (await service.listTasks()).find((entry) => entry.taskId === taskId);
    assert.equal(task.status, 'running');
    assert.equal(task.progress, 0.5);
    assert.equal(task.createdAt !== undefined && task.updatedAt !== undefined, true);
    assert.equal(Object.isFrozen(task), true);
    // The first completed window is readable while window 2 is still running; reading it does not duplicate work.
    const partial = await service.readMedia({ mediaId, startMs: 0, endMs: 600, modalities: ['speech'] });
    assert.equal(partial.analysis.status, 'covered');
    assert.equal(partial.items.length, 1);
    assert.equal(partial.items[0].text, 'window 0-600');
    assert.equal(partial.items[0].reused, true, 'evidence produced before this read is marked reused');
    assert.equal(calls.length, 2);
    // Cancel stops the in-flight second window and keeps the first window's evidence + coverage.
    const cancelled = await service.cancelSpeechJob(taskId);
    assert.equal(cancelled.status, 'partial');
    assert.equal(cancelled.diagnosticCode, 'MEDIA_CANCELLED');
    await waitUntil(async () => (await service.listTasks()).find((entry) => entry.taskId === taskId)?.status === 'partial');
    assert.equal(calls.length, 2);
    const afterCancel = await service.readMedia({ mediaId, startMs: 0, endMs: 600, modalities: ['speech'] });
    assert.equal(afterCancel.items.length, 1);
    assert.deepEqual(afterCancel.speechCoverage.streams[0].gaps, [{ startMs: 600, endMs: 1200 }]);
    assert.equal(afterCancel.speechCoverage.streams[0].coveredMs, 600);
    assert.equal(afterCancel.analysis.status, 'covered', 'the range asked about is fully covered; the whole-media gap is still shown in coverage');
    // Resume the same job from its checkpoint: window 1 is not called again; window 2 is retried and appended.
    const resumed = await service.resumeSpeechJob(taskId);
    assert.ok(['queued', 'running'].includes(resumed.status));
    await waitUntil(async () => { const current = (await service.listTasks()).find((entry) => entry.taskId === taskId); return current !== undefined && current.status === 'complete' && current.progress === 1; });
    assert.equal(calls.length, 3, 'first window once, cancelled second window once, resumed second window once');
    assert.deepEqual(calls.map((call) => call.window.startMs), [0, 600, 600]);
    task = (await service.listTasks()).find((entry) => entry.taskId === taskId);
    assert.equal(task.diagnosticCode, null);
    const overview = await service.getMediaOverview({ mediaId });
    assert.equal(overview.speechAnalysis.status, 'covered');
    assert.equal(overview.speechCoverage.streams[0].status, 'full');
    assert.equal(overview.speechCoverage.streams[0].coveredMs, 1200);
    assert.deepEqual(overview.speechCoverage.streams[0].gaps, []);
    assert.equal(overview.semantic.speech.length, 2);
    assert.deepEqual(overview.semantic.speech.map((item) => item.text), ['window 0-600', 'window 600-1200']);
    const fullRead = await service.readMedia({ mediaId, modalities: ['speech'] });
    assert.equal(fullRead.items.length, 2);
    assert.deepEqual(fullRead.items.map((item) => item.text), ['window 0-600', 'window 600-1200']);
    const evidence = await Promise.all(fullRead.items.map((item) => service.getEvidence(item.evidenceId)));
    assert.equal(new Set(evidence.map((entry) => entry.analyzer.runId)).size, 1, 'both windows belong to the same resumed run');
    assert.equal((await service.listTasks()).length, 1, 'checkpoint resume did not create a duplicate job');
  } finally {
    service.close();
    cleanupDir(w.dir);
  }

  // A bounded automatic window whose analyzer times out settles with a safe diagnostic and no coverage.
  const wt = workspace(1200);
  const timeoutCalls = [];
  const hanging = makeSpeechAnalyzer({ calls: timeoutCalls, respond: () => new Promise(() => {}) });
  const timers = makeService({ dataDir: wt.dataDir, probe: makeFakeProbe(audioProbeResult({ durationMs: 1200 })), analyzers: [makeAudioAnalyzer()], speechAnalyzer: hanging, config: { speechAutoConfirmMs: 1000, speechWindowMs: 600, speechMaxWallMsPerJob: 40 } }).service;
  try {
    const opened = await timers.openMedia({ path: wt.wav }, auth([wt.wav]));
    const realStarted = Date.now();
    const timedOut = await timers.readMedia({ mediaId: opened.mediaId, startMs: 0, endMs: 600, modalities: ['speech'] });
    const elapsed = Date.now() - realStarted;
    assert.ok(elapsed < 5000, 'timeout must settle promptly, took ' + elapsed + 'ms');
    assert.equal(timedOut.ok, true);
    assert.equal(timedOut.status, 'gap');
    assert.equal(timedOut.analysis.status, 'timeout');
    assert.equal(timedOut.analysis.diagnosticCode, 'MEDIA_TIMEOUT');
    assert.deepEqual(timedOut.items, []);
    assert.equal(timedOut.speechCoverage.streams[0].coveredMs, 0);
    const timeoutTask = (await timers.listTasks())[0];
    assert.equal(timeoutTask.status, 'failed');
    assert.equal(timeoutTask.diagnosticCode, 'MEDIA_TIMEOUT');
    assert.equal(timeoutCalls.length, 1);
    assert.equal((await timers.listRequests(opened.mediaId))[0].coverageUnknown, true);
  } finally {
    timers.close();
    cleanupDir(wt.dir);
  }
});
+
test('speech evidence is immutable across reopen and new analyzer versions; jobs, coverages and request records persist', async () => {
  const w = workspace(1200);
  const probe = makeFakeProbe(audioProbeResult({ durationMs: 1200 }));
  const calls = [];
  const ids = makeIds();
  const first = makeService({ dataDir: w.dataDir, probe, analyzers: [makeAudioAnalyzer()], speechAnalyzer: makeSpeechAnalyzer({ calls, version: '1', model: 'm1' }), ids });
  let mediaId;
  let oldEvidenceId;
  let oldRunId;
  let oldParamsHash;
  try {
    const opened = await first.service.openMedia({ path: w.wav }, auth([w.wav]));
    mediaId = opened.mediaId;
    const read = await first.service.readMedia({ mediaId, startMs: 0, endMs: 600, modalities: ['speech'] });
    assert.equal(calls.length, 1);
    oldEvidenceId = read.items[0].evidenceId;
    oldRunId = read.items[0].provenance.runId;
    oldParamsHash = read.items[0].provenance.paramsHash;
    assert.equal(read.items[0].provenance.version, '1');
    assert.equal(read.items[0].provenance.model, 'm1');
  } finally { first.service.close(); }

  // Reopen the same real SQLite file. Same analyzer identity is an idempotent reuse, not a rerun.
  const reopenedCalls = [];
  const second = makeService({ dataDir: w.dataDir, probe, analyzers: [makeAudioAnalyzer()], speechAnalyzer: makeSpeechAnalyzer({ calls: reopenedCalls, version: '1', model: 'm1' }), ids });
  try {
    const reopened = await second.service.openMedia({ path: w.wav }, auth([w.wav]));
    assert.equal(reopened.status, 'existing');
    assert.equal(reopened.mediaId, mediaId);
    const again = await second.service.readMedia({ mediaId, startMs: 0, endMs: 600, modalities: ['speech'] });
    assert.equal(reopenedCalls.length, 0, 'persisted coverage must prevent duplicate modeling after reopen');
    assert.equal(again.reused, true);
    assert.equal(again.items.length, 1);
    assert.equal(again.items[0].evidenceId, oldEvidenceId);
    assert.equal(again.items[0].provenance.runId, oldRunId);
    const evidence = await second.service.getEvidence(oldEvidenceId);
    assert.equal(evidence.analyzer.version, '1');
    assert.equal(evidence.analyzer.paramsHash, oldParamsHash);
    const requests = await second.service.listRequests(mediaId);
    assert.equal(requests.length, 2);
    assert.equal(requests.every((record) => record.requested.range.startMs === 0 && record.requested.range.endMs === 600), true);
    assert.equal(requests[0].reused, true);
    assert.equal(requests[1].reused, false);
    const tasks = await second.service.listTasks();
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].status, 'complete');
    assert.equal(tasks[0].analyzerId, 'fake-speech');
    assert.equal(tasks[0].analyzerVersion, '1');
    assert.equal(tasks[0].model, 'm1');
    assert.match(tasks[0].paramsHash, /^[0-9a-f]{64}$/);
    assert.equal(tasks[0].callsMade, 1);
    assert.equal(tasks[0].parentJobId, null);
    assert.equal(typeof tasks[0].startedAt, 'string');
    assert.equal(typeof tasks[0].finishedAt, 'string');
    assert.ok(typeof tasks[0].durationMs === 'number' && tasks[0].durationMs >= 0);
  } finally { second.service.close(); }

  // A new analyzer identity cannot reuse old coverage: it re-analyzes the window with a new run id + params hash and never edits v1 evidence.
  const v2calls = [];
  const third = makeService({ dataDir: w.dataDir, probe, analyzers: [makeAudioAnalyzer()], speechAnalyzer: makeSpeechAnalyzer({ calls: v2calls, version: '2', model: 'm2', params: { language: 'auto', revision: '2' } }), ids });
  try {
    const before = third.service.getStatus().counts;
    const covered = await third.service.readMedia({ mediaId, startMs: 0, endMs: 600, modalities: ['speech'] });
    assert.equal(v2calls.length, 1, 'coverage is scoped to analyzer identity/model/params, so an upgraded analyzer re-analyzes rather than reusing v1 coverage');
    assert.deepEqual(v2calls[0].window, { startMs: 0, endMs: 600 });
    assert.ok(covered.items.some((item) => item.evidenceId === oldEvidenceId), 'v1 evidence stays readable and is never rewritten');
    const upgraded = covered.items.find((item) => item.provenance.version === '2');
    assert.ok(upgraded !== undefined);
    assert.equal(upgraded.provenance.model, 'm2');
    assert.equal(upgraded.reused, false);
    assert.notEqual(upgraded.provenance.runId, oldRunId);
    assert.notEqual(upgraded.provenance.paramsHash, oldParamsHash);
    const read = await third.service.readMedia({ mediaId, startMs: 600, endMs: 1200, modalities: ['speech'] });
    assert.equal(v2calls.length, 2);
    assert.deepEqual(v2calls[1].window, { startMs: 600, endMs: 1200 });
    assert.equal(read.items.length, 1);
    const newItem = read.items[0];
    assert.equal(newItem.provenance.version, '2');
    assert.equal(newItem.provenance.model, 'm2');
    assert.notEqual(newItem.provenance.runId, oldRunId);
    assert.notEqual(newItem.provenance.paramsHash, oldParamsHash);
    assert.equal(newItem.reused, false);
    assert.equal(third.service.getStatus().counts.evidence, before.evidence + 2);
    assert.equal((await third.service.listTasks()).length, 3);
    const oldEvidence = await third.service.getEvidence(oldEvidenceId);
    assert.equal(oldEvidence.analyzer.version, '1');
    assert.equal(oldEvidence.analyzer.runId, oldRunId);
    assert.equal(oldEvidence.analyzer.paramsHash, oldParamsHash);
    assert.equal(oldEvidence.payload.text, 'spoken 0-300');
    const newEvidence = await third.service.getEvidence(newItem.evidenceId);
    assert.equal(newEvidence.analyzer.version, '2');
    assert.equal(newEvidence.analyzer.model, 'm2');
    assert.equal(newEvidence.modality, 'speech');
    assert.equal(newEvidence.interval.startMs, 600);
    assert.equal(newEvidence.interval.endMs, 900);
    // Explicit rerun appends another v2 run over already covered evidence; the earlier v1 and v2 rows stay readable.
    const rerun = await third.service.rerunSpeechAnalysis(mediaId, { startMs: 0, endMs: 600 });
    assert.equal(rerun.ok, true);
    assert.equal(rerun.jobs.length, 1);
    await waitUntil(async () => { const tasks = await third.service.listTasks(); return tasks.length === 4 && tasks.every((task) => task.status === 'complete'); });
    assert.equal(v2calls.length, 3);
    assert.deepEqual(v2calls[2].window, { startMs: 0, endMs: 600 });
    const afterRerun = await third.service.readMedia({ mediaId, startMs: 0, endMs: 600, modalities: ['speech'] });
    assert.equal(afterRerun.items.length, 3, 'old v1 evidence, the automatic v2 evidence and the explicit rerun v2 evidence are all retained');
    const versions = afterRerun.items.map((item) => item.provenance.version).sort();
    assert.deepEqual(versions, ['1', '2', '2']);
    const rerunItem = afterRerun.items.find((item) => item.evidenceId !== oldEvidenceId);
    assert.ok(rerunItem !== undefined);
    const rerunItems = afterRerun.items.filter((item) => item.evidenceId !== oldEvidenceId);
    assert.ok(rerunItems.every((item) => item.provenance.version === '2'));
    assert.equal(new Set(rerunItems.map((item) => item.provenance.runId)).size, 2, 'explicit rerun is a new run, not an in-place rewrite');
    const oldAgain = await third.service.getEvidence(oldEvidenceId);
    assert.equal(oldAgain.analyzer.version, '1');
    assert.equal(oldAgain.payload.text, 'spoken 0-300');
  } finally { third.service.close(); cleanupDir(w.dir); }
});
+
test('media_read returns time-sorted transcripts and observations, paginates with cursor/maxChars, labels inferred text and returns stable input/cancel/budget errors', async () => {
  const w = workspace(1200);
  const speechCalls = [];
  const speechAnalyzer = makeSpeechAnalyzer({ calls: speechCalls, respond: async (input) => {
    if (input.window.startMs === 0 && input.window.endMs === 600) {
      return { language: 'zh', analyzed: { ...input.window }, segments: [
        { startMs: 0, endMs: 200, text: 'A'.repeat(60), confidence: 0.8, basis: 'observed' },
        { startMs: 200, endMs: 500, text: 'B'.repeat(60), confidence: 0.7, basis: 'observed' },
        { startMs: 500, endMs: 600, text: 'inferred summary text', confidence: 0.4, basis: 'inferred' },
      ] };
    }
    return { language: 'en', analyzed: { ...input.window }, segments: [{ startMs: input.window.startMs, endMs: input.window.startMs + 300, text: 'spoken ' + input.window.startMs + '-900', confidence: 0.75, basis: 'observed' }] };
  } });
  const { service } = makeService({ dataDir: w.dataDir, probe: makeFakeProbe(audioProbeResult({ durationMs: 1200 })), analyzers: [makeAudioAnalyzer()], speechAnalyzer, config: { speechWindowMs: 600 } });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const mediaId = opened.mediaId;
    const first = await service.readMedia({ mediaId, startMs: 0, endMs: 600, modalities: ['speech'] });
    assert.equal(first.items.length, 3);
    assert.deepEqual(first.items.map((item) => item.textType), ['verbatim_transcript', 'verbatim_transcript', 'summary_or_inference']);
    assert.deepEqual(first.items.map((item) => item.basis), ['observed', 'observed', 'inferred']);
    assert.equal(first.items[2].text, 'inferred summary text');
    assert.equal(first.items[2].confidence, 0.4);
    // Full-range read with explicit confirmation completes the leftover window automatically (<= auto limit).
    const page1 = await service.readMedia({ mediaId, confirm: true, limit: 2 });
    assert.equal(page1.ok, true);
    assert.equal(page1.status, 'ok');
    assert.equal(page1.total, 6);
    assert.equal(page1.returned, 2);
    assert.equal(page1.truncated, true);
    assert.equal(typeof page1.nextCursor, 'string');
    assert.match(page1.continuation, /cursor=/);
    assert.deepEqual(page1.items.map((item) => [item.startMs, item.endMs, item.kind, item.textType]), [
      [0, 200, 'transcript', 'verbatim_transcript'],
      [0, 600, 'audio_activity', 'observation'],
    ]);
    assert.equal(page1.items[1].modality, 'audio_event');
    assert.equal(page1.delivered.parts.length, 2);
    assert.equal(page1.delivered.truncated, true);
    assert.equal(page1.delivered.coverageUnknown, true);
    assert.deepEqual(page1.limits, { items: 2, maxItems: 50, maxChars: 4000, usedChars: 95 });
    const page2 = await service.readMedia({ mediaId, confirm: true, limit: 2, cursor: page1.nextCursor });
    assert.equal(page2.reused, false);
    assert.deepEqual(page2.items.map((item) => [item.startMs, item.endMs, item.kind, item.textType]), [
      [200, 500, 'transcript', 'verbatim_transcript'],
      [500, 600, 'transcript', 'summary_or_inference'],
    ]);
    assert.equal(page2.reusedFromRequestId, null);
    assert.equal(page2.items.every((item) => item.reused === true), true, 'page 2 rows are existing evidence, read again');
    assert.equal(typeof page2.nextCursor, 'string');
    const page3 = await service.readMedia({ mediaId, confirm: true, limit: 2, cursor: page2.nextCursor });
    assert.deepEqual(page3.items.map((item) => [item.startMs, item.endMs, item.kind]), [
      [600, 900, 'transcript'],
      [600, 1200, 'audio_activity'],
    ]);
    assert.equal(page3.truncated, false);
    assert.equal(page3.nextCursor, null);
    assert.equal(page3.continuation, null);
    const allIds = [...page1.items, ...page2.items, ...page3.items].map((item) => item.evidenceId);
    assert.equal(new Set(allIds).size, 6);
    const requestRows = await service.listRequests(mediaId);
    assert.equal(requestRows.length, 4);
    const page1Record = requestRows.find((row) => row.requestId === page1.requestId);
    assert.ok(page1Record !== undefined);
    assert.deepEqual(page1Record.requested.range, { startMs: 0, endMs: 1200 });
    assert.equal(page1Record.delivered.parts.length, 2);
    assert.equal(page1Record.delivered.truncated, true);
    assert.equal(page1Record.delivered.nextCursor, page1.nextCursor);
    assert.equal(page1Record.status, 'partial');
    assert.equal(page1Record.coverageUnknown, true);
    // maxChars splits a single row with textOffset and resumes exactly where it stopped.
    const charPage1 = await service.readMedia({ mediaId, startMs: 0, endMs: 600, modalities: ['speech'], limit: 50, maxChars: 100 });
    assert.equal(charPage1.items.length, 2);
    assert.equal(charPage1.items[0].text, 'A'.repeat(60));
    assert.equal(charPage1.items[0].textTruncated, false);
    assert.equal(charPage1.items[1].text, 'B'.repeat(40));
    assert.equal(charPage1.items[1].textOffset, 0);
    assert.equal(charPage1.items[1].textTruncated, true);
    assert.equal(charPage1.limits.usedChars, 100);
    assert.equal(charPage1.delivered.parts[1].textComplete, false);
    assert.equal(typeof charPage1.nextCursor, 'string');
    const charPage2 = await service.readMedia({ mediaId, startMs: 0, endMs: 600, modalities: ['speech'], limit: 50, maxChars: 100, cursor: charPage1.nextCursor });
    assert.equal(charPage2.items.length, 2);
    assert.equal(charPage2.items[0].evidenceId, charPage1.items[1].evidenceId);
    assert.equal(charPage2.items[0].textOffset, 40);
    assert.equal(charPage2.items[0].text, 'B'.repeat(20));
    assert.equal(charPage2.items[0].textTruncated, false);
    assert.equal(charPage1.items[1].text + charPage2.items[0].text, 'B'.repeat(60));
    assert.equal(charPage2.items[1].text, 'inferred summary text');
    assert.equal(charPage2.truncated, false);
    assert.equal(charPage2.nextCursor, null);
    // Stable input, range, limit and cursor errors.
    await expectCode(service.readMedia({ mediaId, startMs: -1 }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.readMedia({ mediaId, startMs: 500, endMs: 500 }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.readMedia({ mediaId, startMs: 0, endMs: 1201 }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.readMedia({ mediaId, startMs: 0, endMs: 600, limit: 51 }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.readMedia({ mediaId, startMs: 0, endMs: 600, limit: 0 }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.readMedia({ mediaId, startMs: 0, endMs: 600, maxChars: 99 }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.readMedia({ mediaId, startMs: 0, endMs: 600, maxChars: 20001 }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.readMedia({ mediaId, startMs: 0, endMs: 600, modalities: ['no_such_modality'] }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.readMedia({ mediaId, cursor: 'not-a-cursor' }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.readMedia({ mediaId, startMs: 0, endMs: 600, cursor: page1.nextCursor }), 'MEDIA_INVALID_INPUT');
    await expectCode(service.readMedia({ mediaId: 'med_missing' }), 'MEDIA_NOT_FOUND');
    const aborted = new AbortController(); aborted.abort();
    await expectCode(service.readMedia({ mediaId, startMs: 0, endMs: 600 }, { signal: aborted.signal }), 'MEDIA_CANCELLED');
    await expectCode(service.readMedia({ mediaId, startMs: 0, endMs: 600 }, { budgetMs: 0 }), 'MEDIA_BUDGET_EXCEEDED');
  } finally {
    service.close();
    cleanupDir(w.dir);
  }
});



test('concurrent identical media_read requests share one speech job and never duplicate model calls', async () => {
  const w = workspace(1200);
  const calls = [];
  let release;
  const gate = new Promise((resolveGate) => { release = resolveGate; });
  const speechAnalyzer = makeSpeechAnalyzer({ calls, respond: async (input) => {
    if (calls.length === 1) await gate;
    return { language: 'en', analyzed: { ...input.window }, segments: [{ startMs: input.window.startMs, endMs: input.window.endMs, text: 'deduped window', confidence: 0.8, basis: 'observed' }] };
  } });
  const { service } = makeService({ dataDir: w.dataDir, probe: makeFakeProbe(audioProbeResult({ durationMs: 1200 })), speechAnalyzer });
  try {
    const opened = await service.openMedia({ path: w.wav }, auth([w.wav]));
    const request = { mediaId: opened.mediaId, startMs: 0, endMs: 600, modalities: ['speech'] };
    const firstPromise = service.readMedia(request);
    await waitUntil(() => calls.length === 1);
    const second = await service.readMedia(request);
    assert.equal(second.ok, true);
    assert.ok(['queued', 'running'].includes(second.analysis.status));
    assert.equal(second.analysis.jobs.length, 1);
    assert.equal(second.analysis.jobs[0].taskId, (await service.listTasks())[0].taskId);
    assert.equal(calls.length, 1, 'the second request joined the in-flight job instead of starting another model call');
    assert.equal((await service.listTasks()).length, 1);
    release();
    const first = await firstPromise;
    assert.equal(first.analysis.status, 'analyzed');
    assert.equal(first.items.length, 1);
    assert.equal(calls.length, 1);
    assert.equal((await service.listTasks()).length, 1);
    const requests = await service.listRequests(opened.mediaId);
    assert.equal(requests.length, 2);
    assert.equal(requests.filter((record) => record.coverageUnknown === true).length, 1, 'only the queued/running response was coverage-unknown');
  } finally {
    service.close();
    cleanupDir(w.dir);
  }
});
