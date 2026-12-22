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
  return blocks.map((block) => block.text).join('\n');
}
function workspaceWithWav() {
  const dir = makeTempDir('dsh-media-embedding-host-');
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
function fixedVector(text) {
  if (text.includes('Apollo')) return [0.9, 0.1, 0];
  if (text.includes('混合检索')) return [0.9, 0.1, 0];
  return [0.05, 0.05, 0.95];
}
function queryVector(text) {
  return text.includes('Apollo') ? [1, 0, 0] : [0, 0, 1];
}

test('media_search exposes mode/retrieval through the real host tools seam; exactly five tools remain, schemas validate and degraded lexical output is explicit', async () => {
  const w = workspaceWithWav();
  const tools = makeFakeTools();
  const adapterCalls = [];
  const adapter = {
    info: { id: 'fake-embedding', version: '1', model: 'fake-clap', modelVersion: '1', modelSha256: null, dimension: 3, textVersion: 'fake-text-v1', dtype: 'q8', provider: 'fake-local', backend: 'cpu', batchSize: 2 },
    async prepare() {},
    async embedText(request) { adapterCalls.push([...request.texts]); return { vectors: request.texts.map((text) => fixedVector(text)), batchSizes: [request.texts.length] }; },
    async embedAudio() { return { vectors: [[0, 0, 1]] }; },
  };
  const mounted = await mountMedia({
    tools, attachments: makeFakeAttachments({}), llm: makeFakeLlm({}),
    config: { speechAutoConfirmMs: 120000, speechWindowMs: 120000 },
    runtimeOptions: { dependencies: {
      clock: makeClock().clock, ids: makeIds(), probe: makeFakeProbe(audioProbeResult({ durationMs: 1200 })),
      analyzers: [makeAudioAnalyzer()], hardware: makeFakeHardware(), embeddingAdapter: adapter,
      speechAnalyzer: makeSpeechAnalyzer({ respond: async (input) => ({ language: 'mixed', analyzed: { ...input.window }, segments: SEGMENTS.map((segment) => ({ ...segment, confidence: 0.8, basis: 'observed' })) }) }),
    } },
  });
  try {
    assert.deepEqual(tools.getAll().map((tool) => tool.name).sort(), ['media_inspect', 'media_open', 'media_overview', 'media_read', 'media_search']);
    const openTool = tools.get('media_open');
    const readTool = tools.get('media_read');
    const searchTool = tools.get('media_search');
    assert.equal(searchTool.parameters.additionalProperties, false);
    assert.deepEqual(searchTool.parameters.properties.mode.enum, ['lexical', 'hybrid', 'semantic']);
    assert.match(searchTool.description, /semantic/i);
    assert.ok(searchTool.description.length < 400);
    const exec = makeExec({ cwd: w.dir, text: 'Open "' + w.wav + '".', model: 'fake-text' });
    const opened = await openTool.execute({ path: w.wav }, exec);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const read = await readTool.execute({ mediaId: opened.mediaId, modalities: ['speech'], confirm: true }, exec);
    assert.equal(read.ok, true);
    assert.equal(read.items.length, 2);

    const hybrid = await searchTool.execute({ mediaId: opened.mediaId, query: 'Apollo', mode: 'hybrid' }, exec);
    assert.equal(hybrid.ok, true, JSON.stringify(hybrid).slice(0, 400));
    assert.equal(hybrid.retrieval.requestedMode, 'hybrid');
    assert.equal(hybrid.retrieval.effectiveMode, 'hybrid');
    assert.equal(hybrid.retrieval.degraded, false);
    assert.equal(hybrid.retrieval.queryEmbedded, true);
    assert.equal(hybrid.returned, 1);
    assert.equal(hybrid.hits[0].evidenceId, read.items[0].evidenceId);
    assert.equal(typeof hybrid.hits[0].lexicalScore, 'number');
    assert.equal(typeof hybrid.hits[0].semanticScore, 'number');
    assert.equal(typeof hybrid.hits[0].semanticCosine, 'number');
    assert.equal(hybrid.embeddingIndex.state, 'rebuilt');
    assert.equal(hybrid.embeddingIndex.indexedDocuments, 2);
    assert.equal(hybrid.embeddingIndex.model.model, 'fake-clap');
    assertToolOutputConforms(searchTool, hybrid);
    const hybridText = renderText(searchTool, hybrid, { mediaId: opened.mediaId, query: 'Apollo', mode: 'hybrid' });
    assert.match(hybridText, /Retrieval: requested hybrid · effective hybrid/);
    assert.match(hybridText, /Semantic index: rebuilt/);
    assert.match(hybridText, /semantic 1 \(cosine 1\)/);
    assert.match(hybridText, /model fake-clap · q8 · fake-local\/cpu · 3-d · text fake-text-v1 · batch 2/);
    assert.equal(hybridText.includes(w.wav), false);
    assert.equal(JSON.stringify(hybrid).includes(w.wav), false);

    const lexical = await searchTool.execute({ mediaId: opened.mediaId, query: 'Apollo', mode: 'lexical' }, exec);
    assert.equal(lexical.ok, true);
    assert.equal(lexical.retrieval.requestedMode, 'lexical');
    assert.equal(lexical.retrieval.effectiveMode, 'lexical');
    assert.equal(lexical.retrieval.embedding, null);
    assertToolOutputConforms(searchTool, lexical);
    assert.match(renderText(searchTool, lexical), /Retrieval: requested lexical · effective lexical/);

    const semantic = await searchTool.execute({ mediaId: opened.mediaId, query: 'Apollo', mode: 'semantic' }, exec);
    assert.equal(semantic.ok, true);
    assert.equal(semantic.retrieval.effectiveMode, 'semantic');
    assert.equal(semantic.hits[0].evidenceId, read.items[0].evidenceId);
    assertToolOutputConforms(searchTool, semantic);

    const invalidMode = await searchTool.execute({ mediaId: opened.mediaId, query: 'Apollo', mode: 'bogus' }, exec);
    assert.equal(invalidMode.ok, false);
    assert.equal(invalidMode.error.code, 'MEDIA_INVALID_INPUT');
    assertToolOutputConforms(searchTool, invalidMode);
  } finally {
    await mounted.dispose();
    cleanupDir(w.dir);
  }

  // Without any embedding adapter the same tool returns lexical hits with an explicit degraded status and renderer line.
  const w2 = workspaceWithWav();
  const tools2 = makeFakeTools();
  const mounted2 = await mountMedia({
    tools: tools2, attachments: makeFakeAttachments({}), llm: makeFakeLlm({}),
    config: { speechAutoConfirmMs: 120000, speechWindowMs: 120000 },
    runtimeOptions: { dependencies: {
      clock: makeClock().clock, ids: makeIds(), probe: makeFakeProbe(audioProbeResult({ durationMs: 1200 })),
      analyzers: [makeAudioAnalyzer()], hardware: makeFakeHardware(),
      speechAnalyzer: makeSpeechAnalyzer({ respond: async (input) => ({ language: 'mixed', analyzed: { ...input.window }, segments: SEGMENTS.map((segment) => ({ ...segment, confidence: 0.8, basis: 'observed' })) }) }),
    } },
  });
  try {
    const exec = makeExec({ cwd: w2.dir, text: 'Open "' + w2.wav + '".', model: 'fake-text' });
    const opened = await tools2.get('media_open').execute({ path: w2.wav }, exec);
    assert.equal(opened.ok, true);
    const read = await tools2.get('media_read').execute({ mediaId: opened.mediaId, modalities: ['speech'], confirm: true }, exec);
    assert.equal(read.ok, true);
    const fallback = await tools2.get('media_search').execute({ mediaId: opened.mediaId, query: 'Apollo' }, exec);
    assert.equal(fallback.ok, true);
    assert.equal(fallback.retrieval.effectiveMode, 'lexical');
    assert.equal(fallback.retrieval.degraded, true);
    assert.deepEqual([...fallback.retrieval.degradedReasons], ['embedding_not_configured']);
    assert.equal(fallback.hits[0].score, 0.92);
    assert.equal(fallback.embeddingIndex, null);
    assertToolOutputConforms(tools2.get('media_search'), fallback);
    const text = renderText(tools2.get('media_search'), fallback);
    assert.match(text, /DEGRADED \(embedding_not_configured\) — lexical results retained/);
    assert.match(text, /lexical-only/);
    assert.equal(JSON.stringify(tools2.getAll().map((tool) => tool.name)).includes('embedding'), false);
  } finally {
    await mounted2.dispose();
    cleanupDir(w2.dir);
  }
});
