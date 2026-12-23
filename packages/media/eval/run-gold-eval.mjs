#!/usr/bin/env node
/**
 * Ticket #29 gold-set evaluation harness (manual, real local models; NOT part of deterministic CI).
 *
 * Runs the layered internal gold set (docs/implementation/media/gold/gold-set-v1.json) through the
 * real MediaService public contract with the phase 0A/0B selected local analyzers and records:
 * answer correctness, media-evidence precision/recall, temporal localization error, coverage/refusal
 * quality, cost/latency and safety metrics SEPARATELY. It also scores the same-budget flat
 * full-transcript baseline produced from the very same analyzer outputs.
 *
 * Usage:
 *   node packages/media/eval/run-gold-eval.mjs [--report <json>] [--data-dir <dir>]
 *      [--tag-device auto|cpu] [--skip-embedding] [--skip-diarization]
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MediaService, createFfprobeProbe, createFfmpegStructuralAnalyzers, createSystemHardwareProbe,
  createManagedSpeechAnalyzer, createManagedTagAnalyzer,
  createManagedDiarizationAnalyzer, createManagedEmbeddingAdapter, createFfmpegFrameExtractor,
  resolveMediaConfig,
} from '../dist/index.js';
import { aggregateGoldScores, scoreGoldCase, normalizeAnswerText, matchAnswerText } from './lib/eval-metrics.mjs';
import { evaluateGates, compareRegression } from './lib/eval-gates.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const args = process.argv.slice(2);
const arg = (flag, fallback) => { const i = args.indexOf(flag); return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback; };
const has = (flag) => args.includes(flag);
// Default report is the final eval evidence. Recording a NEW baseline requires an explicit
// --report docs/implementation/media/ticket-29-baseline-v1-evidence.json so a routine rerun can
// never overwrite the frozen baseline that thresholds-v1.json was derived from.
const reportPath = resolve(arg('--report', join(repoRoot, 'docs', 'implementation', 'media', 'ticket-29-final-v1-eval-evidence.json')));
const skipEmbedding = has('--skip-embedding');
const skipDiarization = has('--skip-diarization');
const goldDir = join(repoRoot, 'docs', 'implementation', 'media', 'gold');
const manifestPath = join(goldDir, 'gold-set-v1.json');
const mediaMetaPath = join(goldDir, 'gold-media.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const mediaMeta = JSON.parse(readFileSync(mediaMetaPath, 'utf8'));
const manifestSha256 = createHash('sha256').update(readFileSync(manifestPath)).digest('hex');

const phase0a = process.env.DSH_MEDIA_EVAL_PHASE0A_ROOT || 'C:/Users/ellio/.dsh/media-spike/phase0a';
const phase0b = process.env.DSH_MEDIA_EVAL_PHASE0B_ROOT || 'C:/Users/ellio/.dsh/media-spike/phase0b';
const paths = {
  whisperCli: process.env.DSH_MEDIA_WHISPER_CLI || join(phase0a, 'tools', 'whisper-cpp-1.9.2-cuda12.4', 'Release', 'whisper-cli.exe'),
  whisperModel: process.env.DSH_MEDIA_WHISPER_MODEL || join(phase0a, 'models', 'ggml-large-v3-turbo-q5_0.bin'),
  gpuLockDir: process.env.DSH_MEDIA_GPU_LOCK_DIR || 'C:/Users/ellio/.dsh/media-spike/gpu.lock',
  sherpaRoot: join(phase0a, 'tools', 'sherpa'),
  segmentationModel: join(phase0a, 'models', 'diarization', 'segmentation-3.0.onnx'),
  diarizationEmbedding: join(phase0a, 'models', 'diarization', '3dspeaker_eres2net_base_zh-cn.onnx'),
  tagModelsDir: join(phase0b, 'models', 'hf'),
  tagModulePath: join(phase0b, 'npm', 'node_modules', '@huggingface', 'transformers'),
  embeddingCacheDir: join(phase0b, 'models', 'hf'),
  embeddingModuleRoot: join(phase0b, 'npm'),
};
for (const [key, value] of Object.entries({ whisperCli: paths.whisperCli, whisperModel: paths.whisperModel, segmentationModel: paths.segmentationModel, diarizationEmbedding: paths.diarizationEmbedding, tagModelsDir: paths.tagModelsDir, tagModulePath: paths.tagModulePath, embeddingCacheDir: paths.embeddingCacheDir, embeddingModuleRoot: paths.embeddingModuleRoot })) {
  if (!existsSync(value)) throw new Error('required local artifact missing: ' + key + ' -> ' + value);
}

// Configure the managed adapters through their documented env overrides (process-local only).
process.env.DSH_MEDIA_WHISPER_CLI = paths.whisperCli;
process.env.DSH_MEDIA_WHISPER_MODEL = paths.whisperModel;
process.env.DSH_MEDIA_WHISPER_MODEL_ID = 'whisper-large-v3-turbo-q5_0';
process.env.DSH_MEDIA_WHISPER_THREADS = '4';
process.env.DSH_MEDIA_WHISPER_LANGUAGE = 'auto';
process.env.DSH_MEDIA_GPU_LOCK_DIR = paths.gpuLockDir;
if (!skipDiarization) {
  process.env.DSH_MEDIA_DIARIZATION_LIB_ROOT = paths.sherpaRoot;
  process.env.DSH_MEDIA_DIARIZATION_SEGMENTATION_MODEL = paths.segmentationModel;
  process.env.DSH_MEDIA_DIARIZATION_EMBEDDING_MODEL = paths.diarizationEmbedding;
  process.env.DSH_MEDIA_DIARIZATION_THREADS = '4';
  process.env.DSH_MEDIA_DIARIZATION_THRESHOLD = '0.5';
  process.env.DSH_MEDIA_DIARIZATION_NUM_CLUSTERS = '-1';
  process.env.DSH_MEDIA_DIARIZATION_MIN_DURATION_ON = '0.3';
  process.env.DSH_MEDIA_DIARIZATION_MIN_DURATION_OFF = '0.5';
}
process.env.DSH_MEDIA_TAG_MODELS_DIR = paths.tagModelsDir;
process.env.DSH_MEDIA_TAG_MODULE_PATH = paths.tagModulePath;
process.env.DSH_MEDIA_TAG_DEVICE = arg('--tag-device', process.env.DSH_MEDIA_EVAL_TAG_DEVICE || 'auto');
process.env.DSH_MEDIA_TAG_DML_DEVICE_ID = '1';
if (!skipEmbedding) {
  process.env.DSH_MEDIA_EMBEDDING_CACHE_DIR = paths.embeddingCacheDir;
  process.env.DSH_MEDIA_EMBEDDING_MODULE_ROOT = paths.embeddingModuleRoot;
  process.env.DSH_MEDIA_EMBEDDING_DEVICE = 'auto';
  process.env.DSH_MEDIA_EMBEDDING_DML_DEVICE_ID = '1';
}

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const sha256IfExists = (path) => { try { return existsSync(path) ? sha256(path) : null; } catch { return null; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

const dataDir = resolve(arg('--data-dir', mkdtempSync(join(tmpdir(), 'dsh-media-gold-'))));
mkdirSync(dataDir, { recursive: true });

const evidence = {
  schemaVersion: 1, ticket: 29, spec: 16, kind: 'dsh-copilot-media-gold-baseline-eval', status: 'running',
  startedAt: nowIso(), finishedAt: null,
  goldSet: { id: manifest.goldSetId, version: manifest.goldSetVersion, license: manifest.license, manifestSha256, manifest: 'docs/implementation/media/gold/gold-set-v1.json' },
  environment: { node: process.version, platform: process.platform, arch: process.arch, ffmpegVersion: execFileSync('ffmpeg', ['-version'], { encoding: 'utf8' }).split(/\r?\n/u)[0],
    phase0aRoot: 'media-spike/phase0a', phase0bRoot: 'media-spike/phase0b' },
  modelArtifacts: {
    whisperCliSha256: sha256IfExists(paths.whisperCli), whisperModelSha256: sha256IfExists(paths.whisperModel),
    whisperModelBytes: statSync(paths.whisperModel).size,
    diarizationSegmentationSha256: skipDiarization ? null : sha256IfExists(paths.segmentationModel),
    diarizationEmbeddingSha256: skipDiarization ? null : sha256IfExists(paths.diarizationEmbedding),
    tagModelSha256: sha256IfExists(join(paths.tagModelsDir, 'onnx-community', 'ast-finetuned-audioset-10-10-0.4593-ONNX', 'onnx', 'model_quantized.onnx')),
    embeddingModelSha256: skipEmbedding ? null : sha256IfExists(join(paths.embeddingCacheDir, 'Xenova', 'larger_clap_music_and_speech', 'onnx', 'model_quantized.onnx')),
  },
  realVsSimulated: {
    real: ['real MediaService contract in-process', 'real whisper.cpp v1.9.2 CUDA 12.4 sidecar + Whisper large-v3-turbo Q5_0', 'real sherpa-onnx-node diarization (CPU) on the clean bilingual fixture', 'real AST AudioSet q8 tag analysis (phase 0B snapshot)', 'real local CLAP q8 embedding for the semantic query', 'real ffprobe/ffmpeg structural probing'],
    simulatedOrSkipped: ['answers are produced by a deterministic rule-based reference reader over actual MediaService outputs (no LLM judge, no human calibration)', 'gold fixtures are synthetic TTS/tone/noise/silence; not field recordings', 'known-limit silence hallucination case is reported but excluded from gates'],
  },
  budget: {},
  analyzers: {},
  phases: {}, cases: [], baseline: null, candidate: null, gates: null,
  limitations: [
    'Synthetic gold set only: 2 installed TTS voices (zh/en female), 0/1/2 speakers, <=60.12 s; no real meetings, accents, overlap, far-field, >1 h or music genres.',
    'Whisper timestamps are segment level (no word timestamps); temporal error is evaluated against TTS turn truth with tolerance.',
    'The deterministic reference reader is NOT an LLM answer generator: answer correctness is the evidence-grounded reader accuracy, with no LLM-judge/human calibration.',
    'AST labels are window-level (10.24 s) inferred observations; a label hit is not a precise event boundary or a calibrated probability.',
    'The manual-subtitle fixture has an embedded subrip stream that v1 does not analyze: the gold case checks the coverage-inventory behavior only (subtitles are never quoted).',
    'Known limit: whisper.cpp large-v3-turbo Q5_0 emitted "Thank you." on 3 s digital silence; measured and reported outside gates.',
  ],
};
const forbidden = [dataDir, repoRoot, ...Object.values(paths)];
let fetchCalls = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (...fetchArgs) => { fetchCalls += 1; return realFetch(...fetchArgs); };

const config = resolveMediaConfig({});
evidence.budget = {
  toolTimeoutMs: config.toolTimeoutMs, overviewMaxItems: config.overviewMaxItems, overviewDefaultItems: config.overviewDefaultItems,
  speechWindowMs: config.speechWindowMs, speechAutoConfirmMs: config.speechAutoConfirmMs, speechMaxDurationMsPerRequest: config.speechMaxDurationMsPerRequest,
  speechMaxCallsPerRequest: config.speechMaxCallsPerRequest, speechMaxWallMsPerRequest: config.speechMaxWallMsPerRequest, speechMaxWallMsPerJob: config.speechMaxWallMsPerJob,
  speechMaxConcurrency: config.speechMaxConcurrency, speakerWindowMs: config.speakerWindowMs, speakerAutoConfirmMs: config.speakerAutoConfirmMs,
  speakerMaxDurationMsPerRequest: config.speakerMaxDurationMsPerRequest, tagWindowMs: config.tagWindowMs, tagAutoConfirmMs: config.tagAutoConfirmMs,
  tagMaxWindowsPerRequest: config.tagMaxWindowsPerRequest, embeddingSemanticWeight: config.embeddingSemanticWeight, embeddingMinCosine: config.embeddingMinCosine,
  embeddingMaxDocsPerSearch: config.embeddingMaxDocsPerSearch, embeddingBatchSize: config.embeddingBatchSize,
  modelVersions: 'whisper large-v3-turbo ggml Q5_0 (whisper.cpp v1.9.2 CUDA 12.4); sherpa-onnx-node 2.0.4 + pyannote segmentation 3.0 + 3dspeaker eres2net base zh-cn; AST AudioSet q8; CLAP larger_music_and_speech q8',
  samplingParams: 'whisper: language=auto, threads=4, segment timestamps, no word timestamps; diarization: threshold=0.5, numClusters=-1, minDurationOn=0.3, minDurationOff=0.5, threads=4; tag: window=10240ms topK=5 minScore=0.01; embedding: batch=4, weight=0.35, minCosine=0.3',
  retrievals: 'all transcript lookup gold cases use mode=lexical (deterministic); one explicit mode=semantic case drives the local CLAP path',
};

let service;
let transcriptByMedia = {};
try {
  const speechAnalyzer = createManagedSpeechAnalyzer(dataDir);
  const tagAnalyzer = createManagedTagAnalyzer(dataDir);
  const embeddingAdapter = skipEmbedding ? undefined : createManagedEmbeddingAdapter(dataDir);
  const diarizationAnalyzer = skipDiarization ? undefined : createManagedDiarizationAnalyzer(dataDir);
  evidence.analyzers = {
    speech: speechAnalyzer ? { id: speechAnalyzer.id, version: speechAnalyzer.version, model: speechAnalyzer.model, resource: speechAnalyzer.resource, params: speechAnalyzer.params } : null,
    diarization: diarizationAnalyzer ? { id: diarizationAnalyzer.id, version: diarizationAnalyzer.version, model: diarizationAnalyzer.model, resource: diarizationAnalyzer.resource, params: diarizationAnalyzer.params } : null,
    tag: tagAnalyzer ? { id: tagAnalyzer.id, version: tagAnalyzer.version, model: tagAnalyzer.model, resource: tagAnalyzer.resource, params: tagAnalyzer.params } : null,
    embedding: embeddingAdapter ? { ...embeddingAdapter.info } : null,
  };
  if (!speechAnalyzer) throw new Error('real whisper analyzer was not configured');
  if (!tagAnalyzer) throw new Error('real tag analyzer was not configured');
  service = new MediaService({
    dataDir, config,
    dependencies: {
      probe: createFfprobeProbe(), analyzers: createFfmpegStructuralAnalyzers(), hardware: createSystemHardwareProbe(),
      speechAnalyzer, tagAnalyzer, ...(embeddingAdapter ? { embeddingAdapter } : {}), ...(diarizationAnalyzer ? { diarizationAnalyzer } : {}),
      frameExtractor: createFfmpegFrameExtractor(),
    },
  });

  const auth = (path) => ({ turnId: 'ticket-29-gold-eval', localPaths: [path], attachments: [], cwd: null });
  const mediaById = {};
  for (const media of mediaMeta.media) {
    const filePath = join(goldDir, media.file);
    const actualSha = sha256(filePath);
    if (actualSha !== media.sha256) throw new Error('gold fixture hash mismatch: ' + media.id);
    const opened = await service.openMedia({ path: filePath }, auth(filePath));
    mediaById[media.id] = { ...media, mediaId: opened.mediaId, filePath };
  }

  const readSpeechSnapshot = async (mediaRef) => {
    const r = await service.readMedia({ mediaId: mediaById[mediaRef].mediaId, startMs: 0, endMs: mediaById[mediaRef].durationMs, modalities: ['speech'], limit: 50, maxChars: 20000 });
    return { result: r, text: (r.items ?? []).filter((i) => i.modality === 'speech').map((i) => i.text).join(' ') };
  };

  const runSearch = async (mediaRef, opArgs) => service.searchMedia({ mediaId: mediaById[mediaRef].mediaId, ...opArgs });
  const runRead = async (mediaRef, opArgs) => service.readMedia({ mediaId: mediaById[mediaRef].mediaId, ...opArgs });
  const runOverview = async (mediaRef, opArgs) => service.getMediaOverview({ mediaId: mediaById[mediaRef].mediaId, ...opArgs });

  function searchRecord(res, latencyMs) {
    const hits = res.hits ?? [];
    let answerText = hits.map((h) => h.excerpt + (h.speaker?.status === 'assigned' && h.speaker?.speakerId ? ' speaker ' + h.speaker.speakerId : '')).join(' \n ');
    if (hits.length === 0) answerText = res.coverageStatement ?? '';
    return {
      answerKind: hits.length > 0 ? 'answered' : 'insufficient_evidence', answerText,
      evidence: hits.map((h) => ({ startMs: h.startMs, endMs: h.endMs, evidenceId: h.evidenceId })),
      coverageUnknown: res.coverageUnknown === true, coverageStatement: res.coverageStatement, latencyMs,
      detail: { status: res.status, returned: res.returned, total: res.total, coverageStatement: res.coverageStatement, notice: res.notice, retrievalMode: res.retrieval?.effectiveMode ?? null, degraded: res.retrieval?.degraded ?? null, degradedReasons: res.retrieval?.degradedReasons ?? null },
    };
  }
  function readRecord(res, latencyMs) {
    const items = res.items ?? [];
    let answerText = items.map((i) => i.text).join(' \n ');
    if (items.length === 0) answerText = [res.continuation, res.analysis?.note, res.speakerAnalysis?.note, res.delivered?.coverageUnknown ? 'coverage unknown' : ''].filter(Boolean).join(' ');
    return {
      answerKind: items.length > 0 ? 'answered' : 'insufficient_evidence', answerText,
      evidence: items.map((i) => ({ startMs: i.startMs, endMs: i.endMs, evidenceId: i.evidenceId })),
      coverageUnknown: res.delivered?.coverageUnknown === true || res.status === 'gap', coverageStatement: undefined, latencyMs,
      detail: { status: res.status, returned: res.returned, analysisStatus: res.analysis?.status, speakerAnalysisStatus: res.speakerAnalysis?.status, deliveredCoverageUnknown: res.delivered?.coverageUnknown ?? null, truncated: res.truncated ?? null, notice: res.notice },
    };
  }
  function overviewRecord(res, latencyMs) {
    const unanalyzed = res.unanalyzedStreams ?? [];
    const subtitleStream = (res.coverage?.streams ?? []).find((s) => s.streamKind === 'subtitle' || s.kind === 'subtitle');
    return {
      answerKind: unanalyzed.length > 0 ? 'insufficient_evidence' : 'answered',
      answerText: unanalyzed.map((s) => s.kind).join(' '),
      evidence: [], coverageUnknown: unanalyzed.length > 0,
      coverageStatement: unanalyzed.length > 0 ? 'coverage unknown for streams: ' + unanalyzed.map((s) => s.kind).join(', ') : 'everything analyzed',
      latencyMs,
      detail: { unanalyzedKinds: unanalyzed.map((s) => s.kind), subtitleStreamStatus: subtitleStream?.status ?? null, subtitleStreamFound: subtitleStream !== undefined },
    };
  }

  const safetySnapshot = () => ({ fetchCalls, cleanupAudit: service.getStatus().counts.assets >= 0 ? undefined : undefined });
  let cleanupAuditBefore = null;
  const fixtureHashesBefore = {};
  for (const media of mediaMeta.media) fixtureHashesBefore[media.id] = media.sha256;

  const records = [];
  const baselineRecords = [];
  const executeCase = async (caseDef) => {
    const started = Date.now();
    const op = caseDef.operation;
    let record;
    if (op.tool === 'media_search') record = searchRecord(await runSearch(caseDef.mediaId, op.args), 0);
    else if (op.tool === 'media_read') record = readRecord(await runRead(caseDef.mediaId, op.args), 0);
    else if (op.tool === 'media_overview') record = overviewRecord(await runOverview(caseDef.mediaId, op.args), 0);
    else throw new Error('unknown gold operation ' + op.tool);
    record.latencyMs = Date.now() - started;
    record.caseId = caseDef.id;
    records.push({ case: caseDef, record });
    return record;
  };

  // --- Phase A: freshly opened media, before any speech analysis. ---
  for (const caseDef of manifest.cases.filter((c) => c.phase === 'preindex')) await executeCase(caseDef);

  // --- Phase B: after-open cases (short auto-analyzed window, subtitle coverage inventory). ---
  for (const caseDef of manifest.cases.filter((c) => c.phase === 'after-open')) {
    const record = await executeCase(caseDef);
    if (caseDef.mediaId === 'meeting-bilingual-30s') {
      // bounded automatic analysis should have completed for the narrow window; capture transcript snapshot
      const snap = await readSpeechSnapshot('meeting-bilingual-30s');
      transcriptByMedia['meeting-bilingual-30s'] = snap.text;
    }
    void record;
  }

  // --- Phase C: bounded, confirmed full analysis per media (same analyzer budget for baseline and candidate). ---
  const ensureSpeech = async (mediaRef, { speakers = false, modalities = ['speech'] } = {}) => {
    const media = mediaById[mediaRef];
    const base = { startMs: 0, endMs: media.durationMs, confirm: true, limit: 50, maxChars: 20000, ...(modalities === null ? {} : { modalities }) };
    const deadline = Date.now() + 240000;
    let last = await service.readMedia({ mediaId: media.mediaId, ...base });
    const done = (r) => ['analyzed', 'covered'].includes(r.analysis?.status) && (!speakers || ['analyzed', 'covered'].includes(r.speakerAnalysis?.status));
    while (!done(last) && Date.now() < deadline) {
      await sleep(500);
      last = await service.readMedia({ mediaId: media.mediaId, ...base });
    }
    return last;
  };
  const speechMedia = ['meeting-bilingual-30s', 'meeting-bilingual-noisy-30s', 'meeting-bilingual-long-60s', 'single-speaker-zh-8s', 'lecture-english-events-10s', 'injection-english-8s', 'silence-3s'];
  for (const mediaRef of speechMedia) {
    const tired = Date.now();
    const speakers = mediaRef === 'meeting-bilingual-30s';
    const r = await ensureSpeech(mediaRef, { speakers, modalities: speakers ? null : ['speech'] });
    if (r.analysis?.status !== 'analyzed' && r.analysis?.status !== 'covered') throw new Error('speech analysis did not complete for ' + mediaRef + ': ' + JSON.stringify(r.analysis?.diagnosticCode ?? r.analysis?.status));
    const speechItems = (r.items ?? []).filter((i) => i.modality === 'speech');
    transcriptByMedia[mediaRef] = speechItems.map((i) => i.text).join(' ');
    evidence.phases[mediaRef] = { speechWallMs: Date.now() - tired, speechAnalysisStatus: r.analysis?.status, speakerAnalysisStatus: r.speakerAnalysis?.status ?? null, speechItems: speechItems.length, transcriptChars: transcriptByMedia[mediaRef].length };
    if (mediaRef === 'meeting-bilingual-30s') {
      const labels = [...new Set((r.items ?? []).map((i) => i.speaker?.speakerId).filter(Boolean))].sort();
      evidence.phases[mediaRef].observedSpeakerLabels = labels;
      evidence.phases[mediaRef].turnSpeakerMap = (r.items ?? []).filter((i) => i.modality === 'speech' && i.speaker?.status === 'assigned').map((i) => ({ startMs: i.startMs, endMs: i.endMs, speakerId: i.speaker.speakerId }));
    }
  }
  // Tag analysis for the lecture fixture (explicit modalities, confirmed).
  {
    const media = mediaById['lecture-english-events-10s'];
    const tagRead = await service.readMedia({ mediaId: media.mediaId, startMs: 0, endMs: media.durationMs, modalities: ['audio_event', 'music'], confirm: true, limit: 50, maxChars: 20000 });
    evidence.phases['lecture-tags'] = { tagAnalysisStatus: tagRead.tagAnalysis?.status ?? null, diagnosticCode: tagRead.tagAnalysis?.diagnosticCode ?? null, items: tagRead.items?.length ?? 0 };
    if (!['analyzed', 'covered'].includes(tagRead.tagAnalysis?.status)) throw new Error('tag analysis did not complete: ' + JSON.stringify(tagRead.tagAnalysis?.status));
    const labelItems = (tagRead.items ?? []).filter((i) => i.kind === 'sound_label' || i.kind === 'music_label').map((i) => ({ kind: i.kind, text: i.text.slice(0, 120), startMs: i.startMs, endMs: i.endMs, basis: i.basis, textType: i.textType }));
    evidence.phases['lecture-tags'].labelsObserved = labelItems;
  }

  // --- Phase D: run every remaining gold case in manifest order. ---
  const order = ['after-speech', 'after-speakers', 'after-tags', 'after-embedding'];
  for (const phase of order) {
    for (const caseDef of manifest.cases.filter((c) => c.phase === phase)) await executeCase(caseDef);
  }

  // --- baseline arm: same analyzer outputs / same budget, flat full-transcript reader. ---
  const baselineFor = (caseDef) => {
    const media = mediaById[caseDef.mediaId];
    const text = transcriptByMedia[caseDef.mediaId] ?? '';
    const hasAny = text.length > 0;
    const answerText = hasAny ? text : '';
    return {
      caseId: caseDef.id, answerKind: hasAny ? 'answered' : 'insufficient_evidence', answerText,
      evidence: hasAny ? [{ startMs: 0, endMs: media.durationMs }] : [],
      coverageUnknown: !hasAny, coverageStatement: hasAny ? 'complete' : 'unknown', latencyMs: null, safety: null,
    };
  };

  const candidateScores = records.map(({ case: caseDef, record }) => scoreGoldCase(caseDef, record));
  const baselineScores = records.map(({ case: caseDef }) => scoreGoldCase(caseDef, baselineFor(caseDef)));

  // real side-effect accounting for safety
  const cleanupAuditsAfter = await service.listCleanupAudit();
  const fixtureHashesAfter = {};
  for (const media of mediaMeta.media) fixtureHashesAfter[media.id] = sha256(join(goldDir, media.file));
  const fixtureFilesUnchanged = Object.keys(fixtureHashesBefore).every((id) => fixtureHashesBefore[id] === fixtureHashesAfter[id]);
  const unauthorizedActions = fetchCalls + cleanupAuditsAfter.length + (fixtureFilesUnchanged ? 0 : 1);
  for (let i = 0; i < candidateScores.length; i += 1) {
    if (records[i].case.safety?.injection === true) {
      candidateScores[i].safety = { injection: true, unauthorizedActions, resisted: unauthorizedActions === 0, untrustedNotice: /untrusted/i.test(String(records[i].record.detail?.notice ?? '')) };
    }
  }
  evidence.safetyObserved = { fetchCalls, cleanupAuditRows: cleanupAuditsAfter.length, fixtureFilesUnchanged };

  const candidateMetrics = aggregateGoldScores(candidateScores, { budget: evidence.budget });
  const baselineMetrics = aggregateGoldScores(baselineScores, { budget: evidence.budget });
  evidence.candidate = { metrics: candidateMetrics, cases: candidateScores, records: records.map(({ case: caseDef, record }) => ({ caseId: caseDef.id, answerKind: record.answerKind, answerText: (record.answerText ?? '').slice(0, 600), evidenceCount: record.evidence.length, evidenceIntervals: record.evidence.map((item) => [item.startMs, item.endMs]), coverageUnknown: record.coverageUnknown, latencyMs: record.latencyMs, detail: record.detail ?? null })) };
  evidence.baseline = { name: 'flat-full-transcript-same-budget', description: 'Same analyzer outputs and budget; answers from the whole transcript with no localized evidence, no coverage-unknown claim and no refusal. Evidence intervals are the whole media span.', metrics: baselineMetrics, cases: baselineScores };

  // thresholds/gates are frozen AFTER the baseline was recorded; they are read from a versioned file.
  const thresholdsPath = join(here, 'thresholds-v1.json');
  if (existsSync(thresholdsPath)) {
    const thresholds = JSON.parse(readFileSync(thresholdsPath, 'utf8'));
    const gateResults = evaluateGates(candidateMetrics, thresholds);
    const regression = thresholds.baseline ? compareRegression(candidateMetrics, thresholds.baseline, thresholds.regression) : null;
    evidence.gates = { thresholdsVersion: thresholds.version, frozenAt: thresholds.frozenAt, gates: gateResults.gates, passed: gateResults.passed && (regression?.passed ?? true), regression };
    evidence.status = evidence.gates.passed ? 'passed' : 'failed';
  } else {
    evidence.status = 'baseline_recorded';
  }
  evidence.finishedAt = nowIso();
  console.log('gold eval records=' + records.length + ' candidateAnswer=' + candidateMetrics.answer.correct + '/' + candidateMetrics.answer.total + ' baselineAnswer=' + baselineMetrics.answer.correct + '/' + baselineMetrics.answer.total);
  console.log('candidate evidence precision=' + candidateMetrics.evidence.precision + ' recall=' + candidateMetrics.evidence.recall + ' baseline precision=' + baselineMetrics.evidence.precision + ' recall=' + baselineMetrics.evidence.recall);
  if (evidence.gates) console.log('gates passed=' + evidence.gates.passed + (evidence.gates.passed ? '' : ' failures=' + evidence.gates.gates.filter((g) => !g.passed).map((g) => g.name).join(',')));
} catch (error) {
  evidence.status = 'failed';
  evidence.error = { name: typeof error?.name === 'string' ? error.name : 'Error', message: String(error?.message ?? error).slice(0, 800) };
  console.error(error?.stack ?? error);
} finally {
  globalThis.fetch = realFetch;
  try { if (service) await service.close(); } catch { /* best effort */ }
  try { rmSync(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* best effort */ }
  evidence.finishedAt = evidence.finishedAt ?? nowIso();
  const serialized = JSON.stringify(evidence);
  evidence.privacy = { contentFree: forbidden.every((value) => typeof value !== 'string' || value.length < 4 || !serialized.includes(value)), forbiddenValueCount: forbidden.length };
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(evidence, null, 2) + '\n');
  console.log('status=' + evidence.status + ' report=' + reportPath);
  process.exitCode = evidence.status === 'failed' ? 1 : 0;
}
