#!/usr/bin/env node
// Ticket #25 real-adapter acceptance: fixed synthetic phase 0B fixture, local CLAP combined q8 (DirectML deviceId 1 or CPU).
// Manual acceptance only: not part of the offline CI test suite. No network access is permitted by the adapter.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MediaService, createLocalClapEmbeddingAdapter, mediaEmbeddingCosine,
} from '../dist/index.js';
import {
  makeSpeechAnalyzer, makeFakeProbe, makeAudioAnalyzer, makeIds, makeClock, audioProbeResult,
} from '../test-support/harness.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..');
const args = process.argv.slice(2);
function arg(name, fallback) { const i = args.indexOf(name); return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback; }
const fixturePath = resolve(repoRoot, 'docs', 'implementation', 'media', 'phase0b', 'fixture', 'master48k.wav');
const reportPath = arg('--report', undefined);
const cacheDir = resolve(arg('--cache-dir', process.env.DSH_MEDIA_EMBEDDING_CACHE_DIR || 'C:/Users/ellio/.dsh/media-spike/phase0b/models/hf'));
const moduleRoot = resolve(arg('--module-root', process.env.DSH_MEDIA_EMBEDDING_MODULE_ROOT || 'C:/Users/ellio/.dsh/media-spike/phase0b/npm'));
const device = arg('--device', process.env.DSH_MEDIA_EMBEDDING_DEVICE || 'auto');
const dmlDeviceIdRaw = arg('--dml-device-id', process.env.DSH_MEDIA_EMBEDDING_DML_DEVICE_ID || '1');
const dmlDeviceId = Number(dmlDeviceIdRaw);
const gpuLockDir = resolve(arg('--gpu-lock-dir', process.env.DSH_MEDIA_GPU_LOCK_DIR || 'C:/Users/ellio/.dsh/media-spike/gpu.lock'));
const startedAt = new Date().toISOString();
const report = {
  schema: 'dsh-media.ticket-25-embedding-acceptance.v1',
  generatedAt: startedAt,
  host: { node: process.version, platform: process.platform, arch: process.arch, electron: process.versions.electron ?? null },
  route: {
    model: 'Xenova/larger_clap_music_and_speech', revision: 'e9fd5ac1dbf3280936a7fc3ec8a020453ff184db',
    file: 'onnx/model_quantized.onnx', dtype: 'q8', dimension: 512, provider: 'onnxruntime-node',
    requestedDevice: device, explicitDmlDeviceId: Number.isInteger(dmlDeviceId) ? dmlDeviceId : 1,
    note: 'Phase 0B selected combined ClapModel; DirectML with explicit discrete device id or local CPU fallback. No cloud API, no download.',
  },
  fixture: null,
  directAdapter: null,
  serviceSeam: null,
  checks: [],
  limitations: [
    'The fixed fixture is synthetic TTS speech + a sine tone + white noise + silence. It is not human speech, music or a quality benchmark.',
    'Raw free-text CLAP cosine similarity was unreliable on the phase 0B single fixture (speech query did not always rank the speech clip first). Semantic similarity is therefore thresholded and fused with lexical ranking by default; weak similarity never overrides lexical evidence on its own.',
    'Evidence text embeddings use the CLAP text tower over authoritative evidence text; the audio tower is validated directly here for audio-to-audio similarity. Text-to-audio ranking quality is not claimed.',
    'Only the fixed sample, one host and one model/backend combination are observed. Timings are single-run observations including desktop noise, not an SLA.',
  ],
  cleanup: { adapterDisposed: false, serviceClosed: false, gpuLockReleased: null },
};
function addCheck(id, passed, detail) { report.checks.push({ id, passed: passed === true, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) }); }
function round6(value) { return Math.round(value * 1e6) / 1e6; }
function vectorDigest(vector) { return createHash('sha256').update(Buffer.from(new Float32Array(vector).buffer)).digest('hex').slice(0, 16); }
function norm(vector) { return Math.sqrt(vector.reduce((total, value) => total + value * value, 0)); }
function sha256File(path) { return createHash('sha256').update(readFileSync(path)).digest('hex'); }
function rankTextAudio(textVectors, audioVectors, queries, slices) {
  const matrix = {};
  for (let q = 0; q < queries.length; q += 1) {
    matrix[queries[q]] = {};
    for (const slice of slices) matrix[queries[q]][slice.name] = round6(mediaEmbeddingCosine(textVectors[q], audioVectors[slice.name]));
  }
  return matrix;
}

const workDir = mkdtempSync(join(tmpdir(), 'dsh-media-ticket25-'));
let service = null;
let adapter = null;
try {
  if (!existsSync(fixturePath)) throw new Error('fixed phase 0B fixture is missing');
  const fixtureStat = statSync(fixturePath);
  report.fixture = { name: 'phase0b/fixture/master48k.wav', bytes: fixtureStat.size, sha256: sha256File(fixturePath), durationMs: 10240, slices: [
    { name: 'speech', startMs: 0, endMs: 5360 }, { name: 'tone', startMs: 5360, endMs: 7360 },
    { name: 'noise', startMs: 7360, endMs: 8600 }, { name: 'silence', startMs: 8600, endMs: 10240 },
  ] };
  addCheck('fixtureSha256Pinned', report.fixture.sha256 === 'bf74ceeed860a1a9a73c30ed00e19f1dff61718e12de868933ee769fe6ca3a6a', report.fixture.sha256);

  const loadStarted = Date.now();
  adapter = createLocalClapEmbeddingAdapter({
    cacheDir, moduleRoot, device: device === 'cpu' ? 'cpu' : device === 'dml' || device === 'directml' ? 'directml' : 'auto',
    ...(Number.isInteger(dmlDeviceId) && dmlDeviceId >= 0 ? { dmlDeviceId } : {}), batchSize: 4,
    workDir: join(workDir, 'embedding'), gpuLockDir, gpuLockTimeoutMs: 180000,
  });
  await adapter.prepare();
  const loadMs = Date.now() - loadStarted;
  const info = adapter.info;
  addCheck('adapterPreparedLocally', true, { backend: info.backend, provider: info.provider, dtype: info.dtype });
  addCheck('adapterIdentity', info.dimension === 512 && info.dtype === 'q8' && info.model === 'Xenova/larger_clap_music_and_speech' && info.provider === 'onnxruntime-node', info);
  addCheck('adapterNoCloudProvider', info.provider === 'onnxruntime-node' && (info.backend === 'directml' || info.backend === 'cpu'), { provider: info.provider, backend: info.backend });

  const queries = ['a person speaking a sentence', 'a pure tone beep', 'white noise', 'silence', 'music'];
  const textStarted = Date.now();
  const textResult = await adapter.embedText({ texts: queries });
  const textMs = Date.now() - textStarted;
  const textVectors = textResult.vectors.map((vector) => [...vector]);
  addCheck('textEmbeddings512', textVectors.length === queries.length && textVectors.every((vector) => vector.length === 512 && vector.every((value) => Number.isFinite(value))), { count: textVectors.length, dimension: textVectors[0]?.length, batchSizes: textResult.batchSizes ?? null });
  addCheck('textEmbeddingsNonZero', textVectors.every((vector) => norm(vector) > 0), textVectors.map((vector) => round6(norm(vector))));

  const slices = [
    { name: 'speech', startMs: 0, endMs: 5360 }, { name: 'tone', startMs: 5360, endMs: 7360 },
    { name: 'noise', startMs: 7360, endMs: 8600 }, { name: 'silence', startMs: 8600, endMs: 10240 },
    { name: 'master', startMs: 0, endMs: 10240 },
  ];
  const audioVectors = {};
  const audioRuns = [];
  for (const slice of slices) {
    const audioStarted = Date.now();
    const result = await adapter.embedAudio({ path: fixturePath, streamIndex: 0, startMs: slice.startMs, endMs: slice.endMs, timeoutMs: 180000 });
    const vector = [...result.vectors[0]];
    audioVectors[slice.name] = vector;
    audioRuns.push({ name: slice.name, startMs: slice.startMs, endMs: slice.endMs, ms: Date.now() - audioStarted, dimension: vector.length, norm: round6(norm(vector)), vectorDigest: vectorDigest(vector) });
  }
  addCheck('audioEmbeddings512', audioRuns.every((run) => run.dimension === 512), audioRuns.map((run) => ({ name: run.name, dimension: run.dimension })));
  const textToAudio = rankTextAudio(textVectors, audioVectors, queries, slices);
  const expectedTop1 = { 'a person speaking a sentence': 'speech', 'a pure tone beep': 'tone', 'white noise': 'noise', 'silence': 'silence' };
  const labelChecks = queries.map((query) => {
    const entries = Object.entries(textToAudio[query]).sort((a, b) => b[1] - a[1]);
    const top = entries[0][0];
    return { query, top1: top, top1Cosine: entries[0][1], expected: expectedTop1[query] ?? null, correct: expectedTop1[query] === undefined ? null : top === expectedTop1[query], ranking: entries.map(([name, cosine]) => ({ slice: name, cosine })) };
  });
  const knownLabelQueries = labelChecks.filter((entry) => entry.expected !== null);
  const audioToAudio = {};
  for (const a of ['speech', 'tone', 'noise', 'silence']) {
    audioToAudio[a] = {};
    for (const b of ['speech', 'tone', 'noise', 'silence']) audioToAudio[a][b] = round6(mediaEmbeddingCosine(audioVectors[a], audioVectors[b]));
  }
  report.directAdapter = {
    loadMs, textEmbedding: { ms: textMs, count: textVectors.length, dimension: textVectors[0].length, batchSizes: textResult.batchSizes ?? null, vectors: textVectors.map((vector) => ({ norm: round6(norm(vector)), vectorDigest: vectorDigest(vector) })) },
    audioEmbedding: { runs: audioRuns }, cosineTextToAudio: textToAudio, cosineAudioToAudio: audioToAudio,
    labelChecks, knownLabelCorrect: knownLabelQueries.filter((entry) => entry.correct === true).length, knownLabelTotal: knownLabelQueries.length,
    qualityNote: 'Label correctness is a tiny closed synthetic 4-category check. It is not retrieval quality; free-text ranking was unreliable in phase 0B and is the reason for thresholded hybrid ranking and lexical fallback.',
  };
  addCheck('labelQueriesEvaluated', labelChecks.length === 5, { knownLabelCorrect: report.directAdapter.knownLabelCorrect, knownLabelTotal: report.directAdapter.knownLabelTotal });

  // MediaService main-seam integration with the real embedding adapter and a deterministic local transcript analyzer.
  const segments = [
    { startMs: 0, endMs: 5360, text: "Please remember to water the plants on the balcony before the meeting starts at three o'clock." },
    { startMs: 5360, endMs: 7360, text: 'Synthetic pure tone beep.' },
    { startMs: 7360, endMs: 8600, text: 'White noise static.' },
    { startMs: 8600, endMs: 10240, text: 'Silence.' },
  ];
  const speechAnalyzer = makeSpeechAnalyzer({ respond: async (input) => ({ language: 'en', analyzed: { ...input.window }, segments: segments.map((segment) => ({ ...segment, confidence: 0.8, basis: 'observed' })) }) });
  const dataDir = join(workDir, 'data');
  const clock = makeClock('2030-01-02T03:04:05.000Z');
  service = new MediaService({
    dataDir, config: { speechAutoConfirmMs: 120000, speechWindowMs: 120000 },
    dependencies: {
      clock: clock.clock, ids: makeIds(), probe: makeFakeProbe(audioProbeResult({ durationMs: 10240, sampleRate: 48000 })), analyzers: [makeAudioAnalyzer()], speechAnalyzer, embeddingAdapter: adapter,
    },
  });
  const authorization = { turnId: 'turn-1', localPaths: [fixturePath], attachments: [], cwd: null };
  const opened = await service.openMedia({ path: fixturePath }, authorization);
  const read = await service.readMedia({ mediaId: opened.mediaId, modalities: ['speech'], confirm: true });
  addCheck('serviceTranscriptEvidence', read.items.length === 4 && read.items.every((item) => typeof item.evidenceId === 'string'), { items: read.items.length });
  const countsBefore = service.getStatus().counts;
  let semanticSearch = null;
  try {
    semanticSearch = await service.searchMedia({ mediaId: opened.mediaId, query: 'watering plants on the balcony', mode: 'hybrid' });
  } catch (error) {
    addCheck('serviceHybridSearchCompleted', false, { name: error?.name ?? 'Error', code: error?.code ?? null, message: String(error?.message ?? '').slice(0, 200) });
  }
  if (semanticSearch !== null) {
    addCheck('serviceHybridSearchCompleted', semanticSearch.ok === true, { status: semanticSearch.status });
    addCheck('serviceHybridNotDegraded', semanticSearch.retrieval.degraded === false && semanticSearch.retrieval.effectiveMode === 'hybrid', semanticSearch.retrieval.degradedReasons);
    addCheck('serviceHybridIndexRebuilt', semanticSearch.embeddingIndex !== null && semanticSearch.embeddingIndex.indexedDocuments === 4 && semanticSearch.embeddingIndex.expectedDocuments === 4, semanticSearch.embeddingIndex);
    addCheck('serviceHybridHasHits', semanticSearch.returned > 0, { returned: semanticSearch.returned, total: semanticSearch.total });
    addCheck('serviceSearchLeavesAuthoritativeCounts', JSON.stringify(service.getStatus().counts) === JSON.stringify(countsBefore), { before: countsBefore, after: service.getStatus().counts });
    const modelInfo = semanticSearch.embeddingIndex?.model ?? null;
    addCheck('serviceModelInfoRecorded', modelInfo !== null && modelInfo.dimension === 512 && typeof modelInfo.model === 'string' && typeof modelInfo.version === 'string' && typeof modelInfo.textVersion === 'string' && typeof modelInfo.batchSize === 'number', modelInfo);
    const embeddingStatus = await service.getEmbeddingIndexStatus(opened.mediaId);
    addCheck('serviceStatusReady', embeddingStatus.state === 'ready' && embeddingStatus.indexedDocuments === 4, { state: embeddingStatus.state, indexed: embeddingStatus.indexedDocuments });
    const dropped = await service.dropEmbeddingIndex(opened.mediaId);
    const afterDrop = await service.getEmbeddingIndexStatus(opened.mediaId);
    addCheck('serviceDropLeavesEvidence', dropped.dropped === true && afterDrop.state === 'missing' && JSON.stringify(service.getStatus().counts) === JSON.stringify(countsBefore), { afterDrop: afterDrop.state });
    const semanticRebuild = await service.searchMedia({ mediaId: opened.mediaId, query: 'watering plants on the balcony', mode: 'hybrid' });
    addCheck('serviceRebuildAfterDrop', semanticRebuild.embeddingIndex?.rebuilt === true && semanticRebuild.embeddingIndex?.rebuildReason === 'missing' && semanticRebuild.returned > 0, { reason: semanticRebuild.embeddingIndex?.rebuildReason ?? null, embeddedNow: semanticRebuild.embeddingIndex?.embeddedNow ?? null });
    addCheck('serviceRebuildKeepsCounts', JSON.stringify(service.getStatus().counts) === JSON.stringify(countsBefore));
    report.serviceSeam = {
      query: 'watering plants on the balcony', mode: 'hybrid', evidenceItems: read.items.length,
      firstSearch: {
        status: semanticSearch.status, returned: semanticSearch.returned, total: semanticSearch.total, truncated: semanticSearch.truncated,
        retrieval: semanticSearch.retrieval, embeddingIndex: semanticSearch.embeddingIndex,
        hits: semanticSearch.hits.map((hit) => ({
          evidenceId: hit.evidenceId, startMs: hit.startMs, endMs: hit.endMs, score: hit.score, lexicalScore: hit.lexicalScore,
          semanticScore: hit.semanticScore, semanticCosine: hit.semanticCosine, matchReason: hit.matchReason, matchedTerms: hit.matchedTerms,
          phraseMatch: hit.phraseMatch, excerpt: hit.excerpt,
        })),
      },
      embeddingStatus: { state: embeddingStatus.state, indexedDocuments: embeddingStatus.indexedDocuments, model: embeddingStatus.model },
      afterDrop: { state: afterDrop.state, indexedDocuments: afterDrop.indexedDocuments },
      rebuild: { status: semanticRebuild.status, returned: semanticRebuild.returned, embeddingIndex: semanticRebuild.embeddingIndex },
      countsBefore, countsAfter: service.getStatus().counts,
    };
  }
  addCheck('serviceCleanup', true, 'pending close');
} catch (error) {
  addCheck('acceptanceCompletedWithoutException', false, { name: error?.name ?? 'Error', code: error?.code ?? null, message: String(error?.message ?? '').slice(0, 400) });
  report.error = { name: error?.name ?? 'Error', code: error?.code ?? null, message: String(error?.message ?? '').slice(0, 400) };
} finally {
  if (service !== null) {
    try { await service.close(); report.cleanup.serviceClosed = true; } catch { report.cleanup.serviceClosed = false; }
  }
  if (adapter !== null) {
    try { await adapter.dispose(); report.cleanup.adapterDisposed = true; } catch { report.cleanup.adapterDisposed = false; }
  }
  report.cleanup.gpuLockReleased = !existsSync(gpuLockDir);
  try { rmSync(workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* temp cleanup best effort */ }
}
// Replace the pending cleanup check with the real outcome.
const cleanupCheck = report.checks.find((check) => check.id === 'serviceCleanup');
if (cleanupCheck) { cleanupCheck.passed = report.cleanup.serviceClosed === true && report.cleanup.adapterDisposed === true; cleanupCheck.detail = report.cleanup; }
report.finishedAt = new Date().toISOString();
report.ok = report.checks.every((check) => check.passed === true);
if (reportPath !== undefined) {
  mkdirSync(dirname(resolve(reportPath)), { recursive: true });
  writeFileSync(resolve(reportPath), JSON.stringify(report, null, 2) + '\n', 'utf8');
}
console.log(JSON.stringify({ ok: report.ok, checks: report.checks.length, failed: report.checks.filter((check) => !check.passed).map((check) => check.id), backend: report.directAdapter?.audioEmbedding ? report.checks.find((check) => check.id === 'adapterPreparedLocally')?.detail : null, knownLabelCorrect: report.directAdapter?.knownLabelCorrect ?? null, serviceReturned: report.serviceSeam?.firstSearch?.returned ?? null, report: reportPath ?? null }));
process.exitCode = report.ok ? 0 : 1;
