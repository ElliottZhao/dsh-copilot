import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MediaError, AST_TAG_ANALYZER_ID, AST_TAG_MODEL_ID, buildFfmpegTagWindowArgs, createAstOnnxTagAnalyzer, createClapZeroShotTagAnalyzer, createManagedTagAnalyzer, normalizeTagClassifierOutput, tagLabelModality } from '../dist/index.js';
import { makeTempDir, cleanupDir } from '../test-support/harness.mjs';

function snapshotRoot(base, modelId = AST_TAG_MODEL_ID) {
  const root = join(base, ...modelId.split('/'));
  mkdirSync(join(root, 'onnx'), { recursive: true });
  writeFileSync(join(root, 'config.json'), '{}');
  writeFileSync(join(root, 'onnx', 'model_quantized.onnx'), 'model-placeholder');
  return base;
}

test('tag output normalization keeps raw labels, clamps analyzer scores, sorts and maps music labels without renaming', () => {
  const labels = normalizeTagClassifierOutput([
    { label: 'Sine wave', score: 1.2 }, { label: 'Music', score: 0.4 }, { label: 'Speech', score: -0.1 },
    { label: 'Pop music', score: 0.8 }, { label: 'Speech', score: 0.6 }, { label: '', score: 0.9 },
    { label: 'Bad score', score: Number.NaN }, null, { score: 0.5 },
  ], { topK: 3, minScore: 0.01, taxonomy: 'audioset' });
  assert.deepEqual(labels.map((entry) => entry.label), ['Sine wave', 'Pop music', 'Speech']);
  assert.deepEqual(labels.map((entry) => entry.confidence), [1, 0.8, 0.6]);
  assert.deepEqual(labels.map((entry) => entry.rank), [1, 2, 3]);
  assert.deepEqual(labels.map((entry) => entry.modality), ['audio_event', 'music', 'audio_event']);
  assert.equal(labels.every((entry) => entry.taxonomy === 'audioset'), true);
  assert.equal(tagLabelModality('Music'), 'music');
  assert.equal(tagLabelModality('Background music'), 'music');
  assert.equal(tagLabelModality('Speech'), 'audio_event');
  assert.equal(tagLabelModality('Musical instrument'), 'audio_event');
  assert.deepEqual(normalizeTagClassifierOutput({ labels: [{ label: 'Music', score: 0.5 }] }, { topK: 5 }), [{ label: 'Music', confidence: 0.5, modality: 'music', taxonomy: null, category: null, rank: 1 }]);
  assert.deepEqual(normalizeTagClassifierOutput(null), []);
});

test('ffmpeg tag window arguments are an argc array for one canonical half-open window and sample rate', () => {
  assert.deepEqual(buildFfmpegTagWindowArgs({ path: 'C:/media/sample.wav', streamIndex: 1, window: { startMs: 1500, endMs: 3500 }, sampleRate: 16000, outPath: 'C:/tmp/out.f32' }), [
    '-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-ss', '1.500', '-t', '2.000', '-i', 'C:/media/sample.wav',
    '-map', '0:1', '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', 'C:/tmp/out.f32',
  ]);
  assert.equal(buildFfmpegTagWindowArgs({ path: 'x;rm -rf *', streamIndex: 0, window: { startMs: 0, endMs: 1000 }, sampleRate: 48000, outPath: 'C:/tmp/out.f32' }).includes('x;rm -rf *'), true, 'a path is one argv element, never shell-split');
});

test('managed AST discovery is explicit and lazy: missing snapshot/runtime disables tagging without downloading, valid snapshot configures the phase 0B route', () => {
  const dir = makeTempDir('dsh-media-tag-adapter-');
  try {
    assert.equal(createManagedTagAnalyzer(join(dir, 'empty'), { DSH_MEDIA_TAG_ANALYZER: 'off' }), undefined);
    assert.equal(createManagedTagAnalyzer(join(dir, 'empty'), {}), undefined, 'no snapshot means no tag analyzer');
    const models = snapshotRoot(join(dir, 'models'));
    const env = { DSH_MEDIA_TAG_MODELS_DIR: models, DSH_MEDIA_TAG_FFMPEG_PATH: process.execPath, DSH_MEDIA_TAG_DEVICE: 'cpu' };
    const analyzer = createManagedTagAnalyzer(join(dir, 'data'), env);
    assert.ok(analyzer !== undefined);
    assert.equal(analyzer.id, AST_TAG_ANALYZER_ID);
    assert.equal(analyzer.version, '1');
    assert.match(analyzer.model, /ast-finetuned-audioset-10-10-0\.4593-ONNX/);
    assert.match(analyzer.model, /model_quantized\.onnx@2fe67046/);
    assert.equal(analyzer.resource, 'cpu');
    assert.equal(analyzer.params.dtype, 'q8');
    assert.equal(analyzer.params.topK, 5);
    assert.equal(analyzer.params.dmlDeviceId, null);
    const auto = createAstOnnxTagAnalyzer({ modelsDir: models, ffmpegPath: process.execPath, device: 'auto', dmlDeviceId: 1 });
    assert.equal(auto.resource, 'gpu', 'auto/DirectML is a GPU-capable route and must pass GPU admission');
    assert.equal(auto.params.dmlDeviceId, 1);
    assert.equal(auto.params.dtype, 'q8');
    assert.throws(() => createAstOnnxTagAnalyzer({ modelsDir: join(dir, 'missing'), ffmpegPath: process.execPath }), (error) => error instanceof MediaError && error.code === 'MEDIA_UNAVAILABLE');
    assert.throws(() => createClapZeroShotTagAnalyzer({ modelsDir: models, ffmpegPath: process.execPath, candidateLabels: [] }), (error) => error instanceof MediaError && error.code === 'MEDIA_INVALID_INPUT');
  } finally { cleanupDir(dir); }
});
