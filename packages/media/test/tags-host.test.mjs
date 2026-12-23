import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { assertSupportedJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import {
  cleanupDir, makeTempDir, makeWavFile, makeIds, makeClock, makeFakeTools, makeFakeAttachments, makeFakeLlm, makeFakeProbe,
  audioProbeResult, makeTagAnalyzer, makeExec, mountMedia,
} from '../test-support/harness.mjs';

function assertToolOutputConforms(tool, value) {
  assert.doesNotThrow(() => assertSupportedJsonSchema(tool.output.schema), tool.name + ' output schema must be supported');
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, value, 'value'), [], tool.name + ' output must conform to its declared schema');
}
function renderText(tool, value, args = {}) {
  const blocks = tool.output.render(args, value);
  assert.equal(Array.isArray(blocks), true);
  assert.ok(blocks.length > 0);
  for (const block of blocks) { assert.equal(block.type, 'text'); assert.equal(typeof block.text, 'string'); }
  return blocks.map((block) => block.text).join('\n');
}

test('the fixed five host tools expose sound/music label reads, overview entries, search filters and coverage warnings through fake labeler + real wav fixture', async () => {
  const dir = makeTempDir('dsh-media-tags-host-');
  const mediaDir = join(dir, 'media');
  mkdirSync(mediaDir, { recursive: true });
  const wav = join(mediaDir, 'sample.wav');
  makeWavFile(wav, { durationMs: 12000, toneMs: 500 });
  const tools = makeFakeTools();
  const calls = [];
  const tagAnalyzer = makeTagAnalyzer({ calls });
  const mounted = await mountMedia({
    tools, attachments: makeFakeAttachments({}), llm: makeFakeLlm({}),
    config: { tagWindowMs: 4000, speechWindowMs: 4000, speechAutoConfirmMs: 120000, tagAutoConfirmMs: 120000 },
    runtimeOptions: { dependencies: { clock: makeClock().clock, ids: makeIds(), probe: makeFakeProbe(audioProbeResult({ durationMs: 12000 })), analyzers: [], tagAnalyzer } },
  });
  try {
    assert.deepEqual([...tools.tools.keys()].sort(), ['media_inspect', 'media_open', 'media_overview', 'media_read', 'media_search']);
    const exec = makeExec({ cwd: dir, text: 'Please open "' + wav + '" and label its audio.', model: 'fake-text' });
    const openTool = tools.get('media_open');
    const readTool = tools.get('media_read');
    const searchTool = tools.get('media_search');
    const overviewTool = tools.get('media_overview');
    for (const tool of [openTool, readTool, searchTool, overviewTool]) {
      assert.equal(tool.host, 'independent');
      assert.equal(tool.parameters.additionalProperties, false);
      assert.equal(typeof tool.description, 'string');
      assert.ok(tool.description.length > 20 && tool.description.length < 400);
      assert.doesNotThrow(() => assertSupportedJsonSchema(tool.output.schema));
    }
    assert.equal(searchTool.parameters.properties.modalities.items.enum.includes('audio_event'), true);
    assert.equal(searchTool.parameters.properties.modalities.items.enum.includes('music'), true);
    assert.match(searchTool.description, /sound\/music labels/i);
    assert.match(readTool.description, /sound\/music labels/i);
    const opened = await openTool.execute({ path: wav }, exec);
    assert.equal(opened.ok, true);
    assertToolOutputConforms(openTool, opened);
    const mediaId = opened.mediaId;
    assert.equal(mounted.service.getStatus().features.tags, true);
    assert.equal(mounted.service.getStatus().features.speech, false);

    const read = await readTool.execute({ mediaId, startMs: 0, endMs: 4000, modalities: ['audio_event'] }, exec);
    assert.equal(read.ok, true);
    assertToolOutputConforms(readTool, read);
    assert.equal(read.items.length, 2);
    assert.equal(read.items.every((item) => item.modality === 'audio_event' && item.kind === 'sound_label' && item.textType === 'summary_or_inference' && item.basis === 'inferred'), true);
    assert.equal(read.tagAnalysis.status, 'analyzed');
    assert.equal(read.tagCoverage.streams[0].sampled.length, 2);
    const readText = renderText(readTool, read, { mediaId, startMs: 0, endMs: 4000, modalities: ['audio_event'] });
    for (const item of read.items) { assert.ok(readText.includes(item.evidenceId)); assert.ok(readText.includes('window-level analyzer label')); }
    assert.match(readText, /not a calibrated probability/i);
    assert.match(readText, /not a precise event boundary/i);
    assert.match(readText, /summary_or_inference/);
    assert.match(readText, /Sound\/music label coverage/);
    assert.match(readText, /Sampling plans:/);

    const hit = await searchTool.execute({ mediaId, query: 'speech', modalities: ['audio_event'], label: 'Speech' }, exec);
    assert.equal(hit.ok, true);
    assertToolOutputConforms(searchTool, hit);
    assert.equal(hit.status, 'ok');
    assert.equal(hit.returned, 1);
    assert.equal(hit.hits[0].modality, 'audio_event');
    assert.equal(hit.hits[0].textType, 'summary_or_inference');
    assert.equal(hit.hits[0].excerpt, 'Speech');
    assert.equal(hit.coverage.complete, false);
    const hitText = renderText(searchTool, hit, { mediaId, query: 'speech', modalities: ['audio_event'], label: 'Speech' });
    assert.ok(hitText.includes(hit.hits[0].evidenceId));
    assert.match(hitText, /analyzer label exact phrase match/);
    assert.match(hitText, /incomplete/);
    assert.match(hitText, /window-level analyzer outputs, not calibrated probabilities/i);

    const noHit = await searchTool.execute({ mediaId, query: 'zzzunmatched', modalities: ['audio_event'] }, exec);
    assert.equal(noHit.ok, true);
    assert.equal(noHit.status, 'no_hits');
    assertToolOutputConforms(searchTool, noHit);
    const noHitText = renderText(searchTool, noHit, { mediaId, query: 'zzzunmatched', modalities: ['audio_event'] });
    assert.match(noHitText, /No hits in indexed scope/);
    assert.match(noHitText, /incomplete/);
    assert.match(noHitText, /unknown/);

    const overview = await overviewTool.execute({ mediaId }, exec);
    assert.equal(overview.ok, true);
    assertToolOutputConforms(overviewTool, overview);
    assert.equal(overview.semantic.soundLabels.length, 2);
    assert.equal(overview.semantic.music.length, 1);
    assert.equal(overview.semantic.soundLabels.every((item) => /^evd_/.test(item.evidenceId) && item.startMs === 0 && item.endMs === 4000), true);
    assert.equal(overview.semantic.soundLabels[0].basis, 'inferred');
    assert.equal(overview.tagCoverage.streams[0].status, 'partial');
    assert.equal(overview.tagAnalysis.status, 'confirmation_required');
    const overviewText = renderText(overviewTool, overview, { mediaId });
    assert.match(overviewText, /Sound label entries \(showing 2 of 2; window-level automatic analyzer labels, NOT verbatim transcripts and NOT calibrated probabilities\)/);
    assert.match(overviewText, /Music label entries \(showing 1 of 1; window-level automatic analyzer labels/);
    for (const item of [...overview.semantic.soundLabels, ...overview.semantic.music]) assert.ok(overviewText.includes(item.evidenceId));
    assert.match(overviewText, /Tag analysis: confirmation_required/);
    assert.match(overviewText, /Sampling plans:/);
    assert.equal(JSON.stringify([read, hit, noHit, overview]).includes(wav), false, 'tool outputs never leak the source path');
    assert.equal(JSON.stringify(overview).includes('memoryLedger'), false);
  } finally { await mounted.dispose(); cleanupDir(dir); }
});
