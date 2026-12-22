import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { assertSupportedJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import {
  cleanupDir, makeTempDir, makeWavFile, makeIds, makeClock, makeFakeTools, makeFakeAttachments, makeFakeLlm, makeFakeHardware,
  makeFakeProbe, makeAudioAnalyzer, makeSpeechAnalyzer, makeDiarizationAnalyzer, audioProbeResult, makeExec, mountMedia,
} from '../test-support/harness.mjs';

function assertToolOutputConforms(tool, value) {
  assert.doesNotThrow(() => assertSupportedJsonSchema(tool.output.schema), tool.name + ' schema supported');
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, value, 'value'), [], tool.name + ' output conforms');
}
function renderText(tool, value, args = {}) {
  const blocks = tool.output.render(args, value);
  assert.equal(Array.isArray(blocks), true);
  assert.ok(blocks.length > 0);
  for (const block of blocks) { assert.equal(block.type, 'text'); assert.equal(typeof block.text, 'string'); }
  return blocks.map((block) => block.text).join('\n');
}
function workspaceWithWav(durationMs = 4000) {
  const dir = makeTempDir('dsh-media-speakers-host-');
  const mediaDir = join(dir, 'media');
  mkdirSync(mediaDir, { recursive: true });
  const wav = join(mediaDir, 'sample.wav');
  const made = makeWavFile(wav, { durationMs, toneMs: 500 });
  return { dir, mediaDir, wav, ...made };
}
const SEGMENTS = [
  { startMs: 0, endMs: 1000, text: 'common alpha lane', confidence: 0.8, basis: 'observed' },
  { startMs: 1000, endMs: 2000, text: 'common beta overlap', confidence: 0.8, basis: 'observed' },
  { startMs: 2000, endMs: 3000, text: 'common gamma lane', confidence: 0.8, basis: 'observed' },
  { startMs: 3000, endMs: 4000, text: 'common delta silent', confidence: 0.8, basis: 'observed' },
];
const TURNS = [
  { startMs: 0, endMs: 1500, speakerId: 'raw_a', confidence: 0.9, basis: 'observed' },
  { startMs: 1000, endMs: 1600, speakerId: 'raw_b', confidence: 0.85, basis: 'observed' },
  { startMs: 2200, endMs: 3000, speakerId: 'raw_b', confidence: 0.85, basis: 'observed' },
];

test('host seam: apply registers exactly five tools whose read/overview/search output shows anonymous speaker turns, transcript annotations, conflicts/unassigned and speaker filters without any memory write', async () => {
  const w = workspaceWithWav();
  const tools = makeFakeTools();
  const speechCalls = [];
  const diarizationCalls = [];
  const speechAnalyzer = makeSpeechAnalyzer({
    calls: speechCalls,
    respond: async (input) => ({ language: 'en', analyzed: { ...input.window }, segments: SEGMENTS.filter((segment) => segment.startMs >= input.window.startMs && segment.endMs <= input.window.endMs).map((segment) => ({ ...segment })) }),
  });
  const diarizationAnalyzer = makeDiarizationAnalyzer({
    calls: diarizationCalls,
    respond: async (input) => ({ analyzed: { ...input.range }, segments: TURNS.filter((segment) => segment.startMs >= input.range.startMs && segment.endMs <= input.range.endMs).map((segment) => ({ ...segment })) }),
  });
  let memoryReads = 0;
  const memorySentinel = new Proxy({}, { get() { memoryReads += 1; return () => { memoryReads += 1; throw new Error('media must never write memory'); }; } });
  const mounted = await mountMedia({
    tools, attachments: makeFakeAttachments({}), llm: makeFakeLlm({}),
    extraServices: { copilotMemory: memorySentinel },
    config: { speechAutoConfirmMs: 120000, speechWindowMs: 120000, speakerAutoConfirmMs: 120000 },
    runtimeOptions: { dependencies: {
      clock: makeClock().clock, ids: makeIds(), probe: makeFakeProbe(audioProbeResult({ durationMs: 4000 })),
      analyzers: [makeAudioAnalyzer()], speechAnalyzer, diarizationAnalyzer, hardware: makeFakeHardware(),
    } },
  });
  try {
    assert.deepEqual([...tools.tools.keys()].sort(), ['media_inspect', 'media_open', 'media_overview', 'media_read', 'media_search']);
    const openTool = tools.get('media_open');
    const readTool = tools.get('media_read');
    const overviewTool = tools.get('media_overview');
    const searchTool = tools.get('media_search');
    assert.match(searchTool.parameters.properties.speakerId.description, /SPEAKER_01/);
    assert.equal(searchTool.parameters.properties.modalities.items.enum.includes('speaker'), true);
    assert.equal(readTool.parameters.properties.modalities.items.enum.includes('speaker'), true);
    assert.equal(readTool.parameters.properties.modalities.items.enum.includes('alignment'), true);
    const exec = makeExec({ cwd: w.dir, text: 'Open "' + w.wav + '" and inspect who spoke where.', model: 'fake-text' });
    const opened = await openTool.execute({ path: w.wav }, exec);
    assert.equal(opened.ok, true);
    assert.equal(speechCalls.length, 0, 'media_open stays light');
    assert.equal(diarizationCalls.length, 0, 'media_open never diarizes');
    const read = await readTool.execute({ mediaId: opened.mediaId, confirm: true, startMs: 0, endMs: 4000, limit: 50, maxChars: 20000 }, exec);
    assert.equal(read.ok, true);
    assertToolOutputConforms(readTool, read);
    assert.equal(diarizationCalls.length, 1);
    const transcriptByStart = new Map(read.items.filter((item) => item.kind === 'transcript').map((item) => [item.startMs, item]));
    assert.equal(transcriptByStart.get(0).speaker.status, 'assigned');
    assert.equal(transcriptByStart.get(0).speaker.speakerId, 'SPEAKER_01');
    assert.equal(transcriptByStart.get(1000).speaker.status, 'conflict');
    assert.equal(transcriptByStart.get(1000).speaker.speakerId, null);
    assert.equal(transcriptByStart.get(2000).speaker.status, 'assigned');
    assert.equal(transcriptByStart.get(2000).speaker.speakerId, 'SPEAKER_02');
    assert.equal(transcriptByStart.get(3000).speaker.status, 'unassigned');
    const readText = renderText(readTool, read, { mediaId: opened.mediaId });
    assert.match(readText, /speaker SPEAKER_01 \(anonymous/);
    assert.match(readText, /speaker CONFLICT \(overlapping SPEAKER_0[12], SPEAKER_0[12]/);
    assert.match(readText, /speaker UNASSIGNED \(no_overlap/);
    assert.match(readText, /anonymous speaker turn SPEAKER_01/);
    assert.match(readText, /alignment evd_/);
    assert.match(readText, /Speaker analysis: analyzed/);
    assert.equal(readText.includes(w.wav), false, 'tool text must not leak the source path');
    const overview = await overviewTool.execute({ mediaId: opened.mediaId, limit: 20 }, exec);
    assert.equal(overview.ok, true);
    assertToolOutputConforms(overviewTool, overview);
    assert.equal(overview.semantic.speakers.length, 3);
    assert.equal(overview.semantic.speakerConflicts, 1);
    assert.equal(overview.semantic.speakerUnassigned, 1);
    assert.equal(overview.semantic.speakerNotAnalyzed, 0);
    assert.ok(overview.semantic.speech.every((item) => item.speaker !== undefined));
    const overviewText = renderText(overviewTool, overview, { mediaId: opened.mediaId });
    assert.match(overviewText, /Anonymous speaker turns \(showing 3 of 3/);
    assert.match(overviewText, /SPEAKER annotations|Speaker annotations on transcripts/);
    assert.match(overviewText, /1 conflict\(s\), 1 unassigned, 0 not analyzed/);
    assert.equal(overviewText.includes(w.wav), false);
    const speaker1 = await searchTool.execute({ mediaId: opened.mediaId, query: 'common', speakerId: 'SPEAKER_01', limit: 20 }, exec);
    assert.equal(speaker1.ok, true);
    assertToolOutputConforms(searchTool, speaker1);
    assert.deepEqual(speaker1.hits.map((hit) => hit.startMs), [0]);
    assert.equal(speaker1.hits[0].evidenceId, transcriptByStart.get(0).evidenceId);
    assert.equal(speaker1.hits[0].speaker.speakerId, 'SPEAKER_01');
    assert.equal(speaker1.speakerCoverage.complete, true);
    const speaker1Text = renderText(searchTool, speaker1, { mediaId: opened.mediaId, query: 'common', speakerId: 'SPEAKER_01' });
    assert.match(speaker1Text, /speaker SPEAKER_01/);
    assert.match(speaker1Text, /Speaker filter coverage:/);
    const speaker2 = await searchTool.execute({ mediaId: opened.mediaId, query: 'common', speakerId: 'SPEAKER_02', limit: 20 }, exec);
    assert.equal(speaker2.ok, true);
    assert.deepEqual(speaker2.hits.map((hit) => hit.startMs), [2000], 'conflicting overlap transcript is excluded from SPEAKER_02 matches');
    const conflictHit = await searchTool.execute({ mediaId: opened.mediaId, query: 'overlap', limit: 20 }, exec);
    assert.equal(conflictHit.hits.length, 1);
    assert.equal(conflictHit.hits[0].speaker.status, 'conflict');
    assert.equal(conflictHit.hits[0].speaker.speakerId, null);
    const conflictText = renderText(searchTool, conflictHit, { mediaId: opened.mediaId, query: 'overlap' });
    assert.match(conflictText, /speaker CONFLICT/);
    const unknown = await searchTool.execute({ mediaId: opened.mediaId, query: 'common', speakerId: 'SPEAKER_09', limit: 20 }, exec);
    assert.equal(unknown.ok, true);
    assert.equal(unknown.status, 'no_hits');
    assert.match(unknown.coverageStatement, /No hits in indexed scope/);
    assert.match(unknown.speakerCoverageStatement, /Speaker coverage is complete/);
    assert.match(renderText(searchTool, unknown, { mediaId: opened.mediaId, query: 'common', speakerId: 'SPEAKER_09' }), /Speaker filter coverage:/);
    const before = mounted.service.getStatus().counts;
    const badSpeaker = await searchTool.execute({ mediaId: opened.mediaId, query: 'common', speakerId: 'Alice' }, exec);
    assert.equal(badSpeaker.ok, false);
    assert.equal(badSpeaker.tool, 'media_search');
    assert.equal(badSpeaker.status, 'error');
    assert.equal(badSpeaker.error.code, 'MEDIA_INVALID_INPUT');
    assert.equal(badSpeaker.error.category, 'input');
    assert.equal(JSON.stringify(badSpeaker).includes('Alice'), false, 'stable error must not echo the rejected identity string');
    assert.deepEqual(mounted.service.getStatus().counts, before);
    assert.equal(memoryReads, 0, 'media never reads or writes the memory ledger');
    assert.equal(existsSync(join(mounted.home, 'data', 'dsh-copilot-memory')), false);
    assert.equal(tools.getAll().length, 5, 'no sixth tool was added');
  } finally {
    await mounted.dispose();
    cleanupDir(mounted.home);
    cleanupDir(w.dir);
  }
});
