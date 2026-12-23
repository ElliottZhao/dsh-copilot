import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { assertSupportedJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import { cleanupDir, makeTempDir, makeWavFile, makeIds, makeClock, makeFakeTools, makeFakeAttachments, makeFakeLlm, makeFakeProbe, makeFakeHardware, makeAudioAnalyzer, makeSpeechAnalyzer, audioProbeResult, makeExec, mountMedia } from '../test-support/harness.mjs';

function assertToolOutputConforms(tool, value) {
  assert.doesNotThrow(() => assertSupportedJsonSchema(tool.output.schema), `${tool.name} output schema must be supported by DSH`);
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, value, 'value'), [], `${tool.name} output must conform to its declared schema`);
}
function renderText(tool, value, args = {}) {
  const blocks = tool.output.render(args, value);
  assert.equal(Array.isArray(blocks), true);
  assert.ok(blocks.length > 0);
  for (const block of blocks) { assert.equal(block.type, 'text'); assert.equal(typeof block.text, 'string'); }
  return blocks.map((block) => block.text).join('\n');
}
function workspaceWithWav(prefix = 'dsh-media-host-') {
  const dir = makeTempDir(prefix);
  const mediaDir = join(dir, 'media');
  mkdirSync(mediaDir, { recursive: true });
  const wav = join(mediaDir, 'sample.wav');
  const made = makeWavFile(wav, { durationMs: 1200, toneMs: 500 });
  return { dir, mediaDir, wav, ...made };
}

test('host wiring exposes implemented media_read and speech-aware overview: confirm gating, bounded auto analysis, transcript rendering and schema conformance', async () => {
  const w = workspaceWithWav('dsh-media-host-speech-');
  const tools = makeFakeTools();
  const speechCalls = [];
  const mounted = await mountMedia({
    tools, attachments: makeFakeAttachments({}), llm: makeFakeLlm({}),
    config: { speechAutoConfirmMs: 1000 },
    runtimeOptions: { dependencies: { clock: makeClock().clock, ids: makeIds(), probe: makeFakeProbe(audioProbeResult({ durationMs: 1200 })), analyzers: [makeAudioAnalyzer()], speechAnalyzer: makeSpeechAnalyzer({ calls: speechCalls }), hardware: makeFakeHardware() } },
  });
  try {
    const exec = makeExec({ cwd: w.dir, text: 'Open "' + w.wav + '".' });
    const opened = await tools.get('media_open').execute({ path: w.wav }, exec);
    assert.equal(opened.ok, true);
    assert.equal(speechCalls.length, 0, 'media_open must stay light even when a speech analyzer is wired');
    assert.equal(mounted.service.getStatus().features.read, true);
    assert.equal(mounted.service.getStatus().features.speech, true);
    assert.equal(mounted.service.getStatus().features.heavyAnalysis, true);
    const readTool = tools.get('media_read');
    const overviewTool = tools.get('media_overview');
    const unconfirmed = await readTool.execute({ mediaId: opened.mediaId, modalities: ['speech'] }, exec);
    assert.equal(unconfirmed.ok, true);
    assert.equal(unconfirmed.analysis.status, 'confirmation_required');
    assert.equal(unconfirmed.analysis.estimate.requiresConfirmation, true);
    assert.equal(unconfirmed.analysis.jobs.length, 0);
    assert.equal(speechCalls.length, 0);
    assertToolOutputConforms(readTool, unconfirmed);
    assert.match(renderText(readTool, unconfirmed), /confirmation|confirm:true/i);
    const narrow = await readTool.execute({ mediaId: opened.mediaId, startMs: 0, endMs: 600, modalities: ['speech'] }, exec);
    assert.equal(narrow.ok, true);
    assert.equal(narrow.analysis.status, 'analyzed');
    assert.equal(speechCalls.length, 1);
    assert.deepEqual(speechCalls[0].window, { startMs: 0, endMs: 600 });
    assert.equal(narrow.items.length, 1);
    assert.equal(narrow.items[0].textType, 'verbatim_transcript');
    assertToolOutputConforms(readTool, narrow);
    const narrowText = renderText(readTool, narrow);
    assert.ok(narrowText.includes(narrow.items[0].evidenceId));
    assert.match(narrowText, /verbatim_transcript/);
    assert.match(narrowText, /Speech coverage/);
    const overview = await overviewTool.execute({ mediaId: opened.mediaId }, exec);
    assert.equal(overview.ok, true);
    assert.equal(overview.speechCoverage.streams[0].coveredMs, 600);
    assert.equal(overview.speechAnalysis.status, 'confirmation_required');
    assert.equal(overview.semantic.status, 'available');
    assert.equal(overview.semantic.speech.length, 1);
    assert.equal(overview.semantic.speech[0].text, narrow.items[0].text);
    assert.equal(speechCalls.length, 1);
    assertToolOutputConforms(overviewTool, overview);
    const overviewText = renderText(overviewTool, overview);
    assert.ok(overviewText.includes(overview.semantic.speech[0].evidenceId));
    assert.match(overviewText, /Speech coverage/);
    assert.match(overviewText, /Speech analysis: confirmation_required/);
    const confirmed = await overviewTool.execute({ mediaId: opened.mediaId, confirm: true }, exec);
    assert.equal(confirmed.ok, true);
    assert.equal(speechCalls.length, 2);
    assert.equal(confirmed.speechAnalysis.status, 'analyzed');
    assert.equal(confirmed.speechCoverage.streams[0].status, 'full');
    assert.equal(confirmed.semantic.speech.length, 2);
    assert.equal(confirmed.truncated, false);
    assertToolOutputConforms(overviewTool, confirmed);
    const repeat = await readTool.execute({ mediaId: opened.mediaId, startMs: 0, endMs: 600, modalities: ['speech'] }, exec);
    assert.equal(repeat.reused, true);
    assert.equal(repeat.items[0].reused, true);
    assert.equal(speechCalls.length, 2);
    assertToolOutputConforms(readTool, repeat);
    const badConfirm = await readTool.execute({ mediaId: opened.mediaId, startMs: 0, endMs: 600, confirm: 'yes' }, exec);
    assert.equal(badConfirm.status, 'error');
    assert.equal(badConfirm.error.code, 'MEDIA_INVALID_INPUT');
    assertToolOutputConforms(readTool, badConfirm);
    const badOverviewConfirm = await overviewTool.execute({ mediaId: opened.mediaId, confirm: 1 }, exec);
    assert.equal(badOverviewConfirm.error.code, 'MEDIA_INVALID_INPUT');
    assertToolOutputConforms(overviewTool, badOverviewConfirm);
    assert.equal(JSON.stringify(confirmed).includes(w.wav), false);
    assert.equal(renderText(readTool, narrow).includes(w.wav), false);
  } finally {
    await mounted.dispose();
    cleanupDir(w.dir);
  }
});
