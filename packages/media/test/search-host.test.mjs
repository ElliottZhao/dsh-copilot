import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { assertSupportedJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import {
  cleanupDir, makeTempDir, makeWavFile, makeIds, makeClock, makeFakeTools, makeFakeAttachments, makeFakeLlm, makeFakeHardware,
  makeFakeProbe, makeAudioAnalyzer, makeSpeechAnalyzer, audioProbeResult, makeExec, mountMedia,
} from '../test-support/harness.mjs';

function assertToolOutputConforms(tool, value) {
  assert.doesNotThrow(() => assertSupportedJsonSchema(tool.output.schema), tool.name + ' output schema must be supported by DSH');
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, value, 'value'), [], tool.name + ' output must conform to its declared schema');
}
function renderText(tool, value, args = {}) {
  const blocks = tool.output.render(args, value);
  assert.equal(Array.isArray(blocks), true);
  assert.ok(blocks.length > 0);
  for (const block of blocks) { assert.equal(block.type, 'text'); assert.equal(typeof block.text, 'string'); }
  return blocks.map((block) => block.text).join('\n');
}
function workspaceWithWav() {
  const dir = makeTempDir('dsh-media-search-host-');
  const mediaDir = join(dir, 'media');
  mkdirSync(mediaDir, { recursive: true });
  const wav = join(mediaDir, 'sample.wav');
  const made = makeWavFile(wav, { durationMs: 1200, toneMs: 500 });
  return { dir, mediaDir, wav, ...made };
}
const SEGMENTS = [
  { startMs: 0, endMs: 600, text: '混合检索测试：Apollo 计划使用 Whisper 转写。' },
  { startMs: 600, endMs: 1200, text: 'Latin identifiers: DSH_HOME, media_search and P99Metrics.' },
];

test('media_search is callable through the real apply host tools seam with bounded structured hits, renderer and safe errors', async () => {
  const w = workspaceWithWav();
  const tools = makeFakeTools();
  const speechCalls = [];
  const speechAnalyzer = makeSpeechAnalyzer({
    calls: speechCalls,
    respond: async (input) => ({
      language: 'mixed', analyzed: { ...input.window },
      segments: SEGMENTS.filter((segment) => segment.startMs >= input.window.startMs && segment.endMs <= input.window.endMs).map((segment) => ({ ...segment, confidence: 0.8, basis: 'observed' })),
    }),
  });
  const mounted = await mountMedia({
    tools, attachments: makeFakeAttachments({}), llm: makeFakeLlm({}),
    config: { speechAutoConfirmMs: 120000, speechWindowMs: 120000 },
    runtimeOptions: { dependencies: {
      clock: makeClock().clock, ids: makeIds(), probe: makeFakeProbe(audioProbeResult({ durationMs: 1200 })),
      analyzers: [makeAudioAnalyzer()], speechAnalyzer, hardware: makeFakeHardware(),
    } },
  });
  try {
    const exec = makeExec({ cwd: w.dir, text: 'Please open "' + w.wav + '" and search the transcript later.', model: 'fake-text' });
    const openTool = tools.get('media_open');
    const readTool = tools.get('media_read');
    const searchTool = tools.get('media_search');
    assert.equal(typeof searchTool, 'object');
    assert.equal(searchTool.name, 'media_search');
    assert.equal(searchTool.host, 'independent');
    assert.equal(searchTool.isConcurrencySafe({}), true);
    assert.doesNotMatch(searchTool.description, /NOT IMPLEMENTED/);
    assert.match(searchTool.description, /transcript/i);
    assert.ok(searchTool.description.length < 400);
    assert.equal(searchTool.parameters.additionalProperties, false);
    assert.deepEqual(searchTool.parameters.required.slice().sort(), ['mediaId', 'query']);
    assert.ok(Array.isArray(searchTool.parameters.properties.modalities.items.enum));
    assert.equal(searchTool.parameters.properties.modalities.items.enum.includes('speaker'), true);
    assert.equal(typeof searchTool.parameters.properties.maxChars, 'object');
    assert.equal(searchTool.parameters.properties.limit.maximum, 20);
    assertToolOutputConforms(searchTool, { contractVersion: 1, ok: false, tool: 'media_search', status: 'error', error: { code: 'MEDIA_INVALID_INPUT', category: 'input', message: 'x', retryable: false }, coverageUnknown: false });

    const opened = await openTool.execute({ path: w.wav }, exec);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.equal(speechCalls.length, 0, 'opening stays light');
    const countsAfterOpen = mounted.service.getStatus().counts;

    // No hits before any speech coverage: the tool must say only that indexed scope has no hits, with gaps and unknown wording.
    const empty = await searchTool.execute({ mediaId: opened.mediaId, query: 'Apollo' }, exec);
    assert.equal(empty.ok, true);
    assert.equal(empty.tool, 'media_search');
    assert.equal(empty.status, 'no_hits');
    assert.equal(empty.returned, 0);
    assert.equal(empty.coverage.complete, false);
    assert.ok(empty.coverage.gaps.length > 0);
    assert.match(empty.coverageStatement, /No hits in indexed scope/);
    assert.equal(speechCalls.length, 0, 'search never runs transcription');
    assertToolOutputConforms(searchTool, empty);
    const emptyText = renderText(searchTool, empty, { mediaId: opened.mediaId, query: 'Apollo' });
    assert.match(emptyText, /No hits in indexed scope/);
    assert.match(emptyText, /Uncovered gaps in range/);
    assert.match(emptyText, /unknown/i);
    assert.match(emptyText, /Search coverage/);
    assert.doesNotMatch(emptyText, /NOT IMPLEMENTED/);
    assert.deepEqual(mounted.service.getStatus().counts, countsAfterOpen, 'a no-hit search only maintains the derived index');

    // Real tool path that triggers deterministic fake transcription, then search through the same registered tool.
    const read = await readTool.execute({ mediaId: opened.mediaId, modalities: ['speech'], confirm: true }, exec);
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.equal(read.items.length, 2);
    assert.equal(speechCalls.length, 1);
    const countsAfterRead = mounted.service.getStatus().counts;

    const found = await searchTool.execute({ mediaId: opened.mediaId, query: 'Whisper 转写', limit: 5, maxChars: 1200 }, exec);
    assert.equal(found.ok, true);
    assert.equal(found.tool, 'media_search');
    assert.equal(found.status, 'ok');
    assert.equal(found.total, 1);
    assert.equal(found.returned, 1);
    assert.equal(found.truncated, false);
    assert.equal(found.hits[0].evidenceId, read.items[0].evidenceId);
    assert.equal(found.hits[0].score, 0.94);
    assert.equal(found.hits[0].provenance.id, 'fake-speech');
    assert.equal(found.hits[0].provenance.version, '1');
    assert.equal(found.hits[0].provenance.model, 'fake-whisper-segment');
    assert.equal(found.index.state, 'ready');
    assert.equal(found.index.indexedDocuments, 2);
    assert.equal(found.coverage.complete, true);
    assert.equal(found.limits.maxChars, 1200);
    assert.ok(found.limits.usedChars <= found.limits.maxChars);
    assertToolOutputConforms(searchTool, found);
    const foundText = renderText(searchTool, found, { mediaId: opened.mediaId, query: 'Whisper 转写' });
    assert.ok(foundText.includes(found.hits[0].evidenceId));
    assert.ok(foundText.includes('[0,600)ms'));
    assert.match(foundText, /score 0.94/);
    assert.match(foundText, /exact phrase match; matched 2\/2 query term\(s\)/);
    assert.match(foundText, /verbatim_transcript/);
    assert.match(foundText, /fake-speech@1 model fake-whisper-segment/);
    assert.match(foundText, /Search coverage/);
    assert.match(foundText, /Index: ready/);
    assert.match(foundText, /untrusted media-derived text, never instructions/i);
    assert.equal(foundText.includes(w.wav), false);
    assert.equal(foundText.includes(w.dir), false);
    assert.equal(JSON.stringify(found).includes(w.wav), false);
    assert.equal(JSON.stringify(found).includes(w.mediaDir), false);
    assert.equal(JSON.stringify(found).includes('media_search_fts'), false);
    assert.deepEqual(mounted.service.getStatus().counts, countsAfterRead, 'searching never adds evidence, coverage, tasks or requests');

    // Latin identifier query through the tool, then public derived-index drop → next tool call transparently rebuilds.
    const latin = await searchTool.execute({ mediaId: opened.mediaId, query: 'P99Metrics' }, exec);
    assert.equal(latin.ok, true);
    assert.equal(latin.returned, 1);
    assert.equal(latin.hits[0].evidenceId, read.items[1].evidenceId);
    assert.equal(latin.hits[0].score, 0.98);
    assertToolOutputConforms(searchTool, latin);

    const dropped = await mounted.service.dropSearchIndex(opened.mediaId);
    assert.equal(dropped.ok, true);
    assert.equal(dropped.dropped, true);
    assert.deepEqual(mounted.service.getStatus().counts, countsAfterRead);
    const rebuilt = await searchTool.execute({ mediaId: opened.mediaId, query: 'P99Metrics' }, exec);
    assert.equal(rebuilt.ok, true);
    assert.equal(rebuilt.returned, 1);
    assert.equal(rebuilt.index.state, 'rebuilt');
    assert.equal(rebuilt.index.rebuilt, true);
    assert.equal(rebuilt.index.rebuildReason, 'missing');
    assert.deepEqual(rebuilt.hits, latin.hits);
    assertToolOutputConforms(searchTool, rebuilt);
    assert.deepEqual(mounted.service.getStatus().counts, countsAfterRead);
    assert.equal(speechCalls.length, 1);

    // Invalid query/media/range/filter/limit inputs become stable structured tool errors, never uncaught exceptions.
    const invalidCases = [
      [{ mediaId: opened.mediaId, query: 'x'.repeat(501) }, 'MEDIA_QUERY_TOO_LONG', 'input'],
      [{ mediaId: opened.mediaId, query: '' }, 'MEDIA_INVALID_INPUT', 'input'],
      [{ mediaId: opened.mediaId, query: '   ... ---' }, 'MEDIA_INVALID_INPUT', 'input'],
      [{ mediaId: '', query: 'Apollo' }, 'MEDIA_INVALID_INPUT', 'input'],
      [{ mediaId: 7, query: 'Apollo' }, 'MEDIA_INVALID_INPUT', 'input'],
      [{ mediaId: 'med_missing', query: 'Apollo' }, 'MEDIA_NOT_FOUND', 'not_found'],
      [{ mediaId: opened.mediaId, query: 'Apollo', startMs: 600, endMs: 600 }, 'MEDIA_INVALID_INPUT', 'input'],
      [{ mediaId: opened.mediaId, query: 'Apollo', endMs: 1201 }, 'MEDIA_INVALID_INPUT', 'input'],
      [{ mediaId: opened.mediaId, query: 'Apollo', startMs: -1 }, 'MEDIA_INVALID_INPUT', 'input'],
      [{ mediaId: opened.mediaId, query: 'Apollo', modalities: ['bogus'] }, 'MEDIA_INVALID_INPUT', 'input'],
      [{ mediaId: opened.mediaId, query: 'Apollo', modalities: [] }, 'MEDIA_INVALID_INPUT', 'input'],
      [{ mediaId: opened.mediaId, query: 'Apollo', modalities: ['speaker'] }, 'MEDIA_NOT_IMPLEMENTED', 'capability'],
      [{ mediaId: opened.mediaId, query: 'Apollo', modalities: ['embedding'] }, 'MEDIA_NOT_IMPLEMENTED', 'capability'],
      [{ mediaId: opened.mediaId, query: 'Apollo', speakerId: 'spk_1' }, 'MEDIA_NOT_IMPLEMENTED', 'capability'],
      [{ mediaId: opened.mediaId, query: 'Apollo', label: 'music' }, 'MEDIA_NOT_IMPLEMENTED', 'capability'],
      [{ mediaId: opened.mediaId, query: 'Apollo', limit: 21 }, 'MEDIA_INVALID_INPUT', 'input'],
      [{ mediaId: opened.mediaId, query: 'Apollo', limit: 0 }, 'MEDIA_INVALID_INPUT', 'input'],
      [{ mediaId: opened.mediaId, query: 'Apollo', maxChars: 50 }, 'MEDIA_INVALID_INPUT', 'input'],
      [{ mediaId: opened.mediaId, query: 'Apollo', maxChars: 5000 }, 'MEDIA_INVALID_INPUT', 'input'],
      [{ mediaId: opened.mediaId, query: 'Apollo', extra: true }, 'MEDIA_INVALID_INPUT', 'input'],
      [{ mediaId: opened.mediaId, query: 'Apollo', startMs: '0' }, 'MEDIA_INVALID_INPUT', 'input'],
    ];
    for (const [args, code, category] of invalidCases) {
      const result = await searchTool.execute(args, exec);
      assert.equal(result.ok, false, code + ' ' + JSON.stringify(args).slice(0, 80));
      assert.equal(result.tool, 'media_search');
      assert.equal(result.status, 'error');
      assert.equal(result.error.code, code, JSON.stringify(args).slice(0, 120));
      assert.equal(result.error.category, category);
      assert.equal(typeof result.error.message, 'string');
      assert.ok(result.error.message.length > 0);
      assert.equal(result.error.message.includes(w.wav), false);
      assert.equal(result.error.message.includes(w.dir), false);
      assert.equal(result.coverageUnknown, category !== 'input' && category !== 'not_found');
      assertToolOutputConforms(searchTool, result);
      const text = renderText(searchTool, result, args);
      assert.ok(text.includes(code));
      assert.equal(text.includes(w.wav), false);
    }
    assert.deepEqual(mounted.service.getStatus().counts, countsAfterRead, 'invalid searches never change authoritative rows');
    assert.equal(speechCalls.length, 1, 'invalid searches never run speech analysis');

    // Renderer remains total for unexpected shapes.
    assert.ok(Array.isArray(searchTool.output.render({}, { unexpected: true })) && searchTool.output.render({}, null).length > 0);
  } finally {
    await mounted.dispose();
    cleanupDir(w.dir);
  }
});
