#!/usr/bin/env node
// Real fixed-sample acceptance for issue #23: real sherpa-onnx diarization over the committed phase 0A WAV.
// No network, no Python, no cloud. Speech may be the real local Whisper route or deterministic fixture-truth segments.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MediaService, createFfprobeProbe, createFfmpegStructuralAnalyzers, createSystemHardwareProbe,
  createManagedSpeechAnalyzer, createSherpaOnnxDiarizationAnalyzer, createManagedDiarizationAnalyzer,
} from '../dist/index.js';
import { diarizationMetrics } from '../../../docs/implementation/media/scripts/phase0a-metrics.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const args = process.argv.slice(2);
function arg(name, fallback) { const i = args.indexOf(name); return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback; }
const reportPath = arg('--report', null);
const speechMode = arg('--speech', 'real');
const phase0aRoot = arg('--phase0a-root', process.env.DSH_MEDIA_PHASE0A_ROOT || 'C:/Users/ellio/.dsh/media-spike/phase0a');
const fixturePath = resolve(repoRoot, 'docs/implementation/media/fixtures/phase0a-fixed-speech-16k-mono.wav');
const truthPath = resolve(repoRoot, 'docs/implementation/media/fixtures/phase0a-fixture-truth.json');
const startedAt = new Date().toISOString();
const checks = [];
function check(id, ok, detail) { checks.push({ id, ok: Boolean(ok), detail }); if (!ok) process.stderr.write('CHECK FAILED: ' + id + ' ' + (detail === undefined ? '' : JSON.stringify(detail)) + '\n'); }
function sha256File(path) { return createHash('sha256').update(readFileSync(path)).digest('hex'); }
function sha256Text(text) { return createHash('sha256').update(text).digest('hex'); }
const truth = JSON.parse(readFileSync(truthPath, 'utf8'));
const expectedFixtureSha = truth.sha256;
const actualFixtureSha = sha256File(fixturePath);
const report = {
  schemaVersion: 1, ticket: 23, branch: 'ticket-23-speakers-alignment', startedAt, finishedAt: null, status: 'failed',
  route: {
    diarizer: 'sherpa-onnx-node@2.0.4 OfflineSpeakerDiarization CPU, pyannote segmentation 3.0 ONNX + 3D-Speaker ERes2Net base zh-cn ONNX, numClusters=-1 threshold=0.5',
    speech: speechMode === 'truth' ? 'deterministic fixture-truth transcript segments (oracle text/timestamps; only for isolating alignment; real diarizer still runs)' : 'phase 0A selected whisper.cpp v1.9.2 CUDA 12.4 sidecar + Whisper large-v3-turbo ggml Q5_0',
  },
  fixture: { id: truth.fixtureId, durationMs: truth.durationMs, expectedSha256: expectedFixtureSha, actualSha256: actualFixtureSha, truthTurns: truth.truth.turns.length, provenance: truth.provenance.kind, limitation: truth.provenance.limitation },
  artifacts: { phase0aRoot, segmentation: null, embedding: null, whisperCli: null, whisperModel: null },
  environment: { node: process.version, platform: process.platform, arch: process.arch, electronAsNode: process.env.ELECTRON_RUN_AS_NODE === '1' },
  checks, timing: {}, evidence: null, metrics: null, search: null, limitations: [
    'Synthetic two-voice TTS fixture, 29.86s, clean turns; not a real meeting, overlap, noise or long-form benchmark.',
    'Diarization confidence is 0 because sherpa Onnx OfflineSpeakerDiarization returns cluster segments without scores; zero means not provided, not calibrated probability.',
    'Speaker labels are anonymous analysis-local cluster labels; no identity/face binding and no memory write.',
    'Speaker labels are deterministic by first appearance within this run; model/parameter/version reruns may relabel clusters and are separate evidence.',
    'The sherpa-onnx-node runtime package is not bundled into the plugin package dependencies; the real adapter resolves an operator-provisioned package plus verified model artifacts. Without those, production falls back to not-configured speaker attribution while transcription/search continue.',
  ],
};
let workDir;
let service;
try {
  check('fixtureSha256MatchesTruth', actualFixtureSha === expectedFixtureSha, { expected: expectedFixtureSha, actual: actualFixtureSha });
  const segmentationPath = resolve(phase0aRoot, 'models/diarization/segmentation-3.0.onnx');
  const embeddingPath = resolve(phase0aRoot, 'models/diarization/3dspeaker_eres2net_base_zh-cn.onnx');
  const libRoot = resolve(phase0aRoot, 'tools/sherpa');
  const whisperCli = resolve(phase0aRoot, 'tools/whisper-cpp-1.9.2-cuda12.4/Release/whisper-cli.exe');
  const whisperModel = resolve(phase0aRoot, 'models/ggml-large-v3-turbo-q5_0.bin');
  report.artifacts.segmentation = { present: existsSync(segmentationPath), bytes: existsSync(segmentationPath) ? statSync(segmentationPath).size : null, sha256: existsSync(segmentationPath) ? sha256File(segmentationPath) : null };
  report.artifacts.embedding = { present: existsSync(embeddingPath), bytes: existsSync(embeddingPath) ? statSync(embeddingPath).size : null, sha256: existsSync(embeddingPath) ? sha256File(embeddingPath) : null };
  report.artifacts.whisperCli = { present: existsSync(whisperCli), bytes: existsSync(whisperCli) ? statSync(whisperCli).size : null };
  report.artifacts.whisperModel = { present: existsSync(whisperModel), bytes: existsSync(whisperModel) ? statSync(whisperModel).size : null };
  check('segmentationModelPresentAndPinnedHash', report.artifacts.segmentation.present && report.artifacts.segmentation.sha256 === '220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079', report.artifacts.segmentation);
  check('embeddingModelPresentAndPinnedHash', report.artifacts.embedding.present && report.artifacts.embedding.sha256 === 'f1ee61be04000b50392a63442e5dd9feaea7e81dddd494d3647cf1c3d88a1498', report.artifacts.embedding);
  check('sherpaRuntimePackagePresent', existsSync(join(libRoot, 'node_modules/sherpa-onnx-node/package.json')));
  if (speechMode === 'real') {
    check('whisperRuntimeAndModelPresent', report.artifacts.whisperCli.present && report.artifacts.whisperModel.present);
  }
  workDir = mkdtempSync(join(tmpdir(), 'dsh-media-t23-'));
  const dataDir = join(workDir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const rawDiarizer = createSherpaOnnxDiarizationAnalyzer({
    libRoot, segmentationModelPath: segmentationPath, embeddingModelPath: embeddingPath,
    workDir: join(dataDir, 'cache', 'diarization'), threads: 4, threshold: 0.5, numClusters: -1, minDurationOn: 0.3, minDurationOff: 0.5,
  });
  report.route.diarizerModel = rawDiarizer.model;
  report.route.diarizerParams = rawDiarizer.params;
  const diarizer = {
    id: rawDiarizer.id, version: rawDiarizer.version, model: rawDiarizer.model, resource: rawDiarizer.resource, params: rawDiarizer.params,
    async analyze(input) { const t = Date.now(); try { const result = await rawDiarizer.analyze(input); report.timing.diarization = { wallMs: Date.now() - t, segments: result.segments.length }; return result; } catch (error) { report.timing.diarization = { wallMs: Date.now() - t, error: error?.code ?? 'failed' }; throw error; } },
  };
  let speech;
  if (speechMode === 'truth') {
    speech = {
      id: 'fixture-truth-speech', version: '1', model: 'phase0a-fixture-truth', resource: 'cpu', params: { source: 'fixture-truth', language: 'mixed' },
      async analyze(input) {
        const segments = truth.truth.turns.filter((turn) => turn.startMs >= input.window.startMs && turn.endMs <= input.window.endMs).map((turn) => ({ startMs: turn.startMs, endMs: turn.endMs, text: turn.text, confidence: 0.95, basis: 'observed', language: turn.language }));
        return { segments, language: 'mixed', analyzed: { ...input.window }, costUsd: 0 };
      },
    };
  } else {
    const env = { ...process.env, DSH_MEDIA_WHISPER_CLI: whisperCli, DSH_MEDIA_WHISPER_MODEL: whisperModel, DSH_MEDIA_WHISPER_MODEL_ID: 'whisper-large-v3-turbo-q5_0', DSH_MEDIA_WHISPER_THREADS: '4', DSH_MEDIA_WHISPER_LANGUAGE: 'auto', DSH_MEDIA_GPU_LOCK_DIR: 'C:/Users/ellio/.dsh/media-spike/gpu.lock' };
    const inner = createManagedSpeechAnalyzer(dataDir, env);
    check('realWhisperAnalyzerConfigured', inner !== undefined);
    if (inner === undefined) throw new Error('real Whisper analyzer could not be configured');
    speech = {
      id: inner.id, version: inner.version, model: inner.model, resource: inner.resource, requiredFreeVramBytes: inner.requiredFreeVramBytes, params: inner.params,
      async analyze(input) { const t = Date.now(); try { const result = await inner.analyze(input); report.timing.speech = { wallMs: Date.now() - t, segments: result.segments.length, language: result.language ?? null }; return result; } catch (error) { report.timing.speech = { wallMs: Date.now() - t, error: error?.code ?? 'failed' }; throw error; } },
    };
  }
  service = new MediaService({
    dataDir,
    config: { speechAutoConfirmMs: 60000, speakerAutoConfirmMs: 60000, speechWindowMs: 60000, speechMaxWallMsPerJob: 180000, speakerMaxWallMsPerJob: 180000, speechMinFreeVramBytes: 512 * 1024 * 1024 },
    dependencies: { probe: createFfprobeProbe(), analyzers: createFfmpegStructuralAnalyzers(), hardware: createSystemHardwareProbe(), speechAnalyzer: speech, diarizationAnalyzer: diarizer },
  });
  const opened = await service.openMedia({ path: fixturePath }, { turnId: 'ticket-23-real-acceptance', localPaths: [fixturePath], attachments: [], cwd: null });
  check('mediaOpenedLightly', opened.ok === true && opened.durationMs === truth.durationMs, { durationMs: opened.durationMs, status: opened.status });
  const t0 = Date.now();
  const read = await service.readMedia({ mediaId: opened.mediaId, confirm: true, startMs: 0, endMs: opened.durationMs, limit: 50, maxChars: 20000 });
  report.timing.readWallMs = Date.now() - t0;
  check('mediaReadOk', read.ok === true);
  check('speechAnalysisCompleted', read.analysis.status === 'analyzed' || read.analysis.status === 'covered', { status: read.analysis.status, diagnostic: read.analysis.diagnosticCode });
  check('speakerAnalysisCompleted', read.speakerAnalysis.status === 'analyzed' || read.speakerAnalysis.status === 'covered', { status: read.speakerAnalysis.status, diagnostic: read.speakerAnalysis.diagnosticCode, degradedReason: read.speakerAnalysis.degradedReason });
  const transcripts = read.items.filter((item) => item.modality === 'speech' && item.kind === 'transcript');
  const turns = read.items.filter((item) => item.modality === 'speaker' && item.kind === 'speaker_turn');
  const alignments = read.items.filter((item) => item.modality === 'alignment' && item.kind === 'speaker_alignment');
  check('realDiarizerProducedTurns', turns.length > 0 && turns.length === 8, { turns: turns.length });
  const labels = [...new Set(turns.map((item) => item.text.match(/SPEAKER_\d{2,}/)?.[0]).filter(Boolean))].sort();
  check('anonymousLabelsOnly', labels.length === 2 && labels.every((label) => /^SPEAKER_\d{2,}$/.test(label)), labels);
  check('transcriptsExist', transcripts.length > 0, { transcripts: transcripts.length });
  check('oneIndependentAlignmentPerTranscript', alignments.length === transcripts.length, { alignments: alignments.length, transcripts: transcripts.length });
  check('allTurnsObservedWithProvenance', turns.every((item) => item.basis === 'observed' && /^evd_/.test(item.evidenceId)), { sample: turns[0]?.evidenceId });
  check('allAlignmentsInferredWithBothSides', alignments.every((item) => item.basis === 'inferred' && item.textType === 'summary_or_inference' && item.text.startsWith('speaker alignment:')), { sample: alignments.map((item) => item.text) });
  const turnEvidence = [];
  for (const turn of turns) {
    const evidence = await service.getEvidence(turn.evidenceId);
    if (!evidence) { check('turnEvidenceReadable', false, turn.evidenceId); continue; }
    const payload = evidence.payload;
    check('turnEvidenceShape:' + evidence.evidenceId, evidence.modality === 'speaker' && evidence.kind === 'speaker_turn' && evidence.streamId.length > 0 && evidence.timing === 'interval' && evidence.interval.startMs < evidence.interval.endMs && /^SPEAKER_\d{2,}$/.test(payload.speakerId) && payload.anonymous === true && payload.identityBound === false && evidence.confidence >= 0 && evidence.confidence <= 1 && evidence.analyzer.id === 'sherpa-onnx-offline-speaker-diarization' && evidence.analyzer.version.length > 0 && evidence.analyzer.model.includes('sherpa-onnx-node@2.0.4') && /^[0-9a-f]{64}$/.test(evidence.analyzer.paramsHash) && evidence.analyzer.runId.length > 0 && Object.isFrozen(evidence), { startMs: evidence.interval.startMs, endMs: evidence.interval.endMs, speakerId: payload.speakerId, confidence: evidence.confidence });
    turnEvidence.push({ evidenceId: evidence.evidenceId, speakerId: payload.speakerId, startMs: evidence.interval.startMs, endMs: evidence.interval.endMs, confidence: evidence.confidence, confidenceProvided: payload.confidenceProvided, provenance: evidence.analyzer });
  }
  const annotationCounts = { assigned: 0, conflict: 0, unassigned: 0, not_analyzed: 0 };
  const transcriptEvidence = [];
  for (const item of transcripts) {
    if (item.speaker) annotationCounts[item.speaker.status] += 1;
    const evidence = await service.getEvidence(item.evidenceId);
    transcriptEvidence.push({ evidenceId: item.evidenceId, startMs: item.startMs, endMs: item.endMs, text: item.text, textType: item.textType, speaker: item.speaker, textEvidenceUnchangedByAlignment: evidence !== undefined && evidence.payload.text === item.text.slice(0, evidence.payload.text.length) ? true : (evidence?.payload.text?.length === item.text.length || item.textTruncated === true) });
    if (item.speaker?.alignmentEvidenceIds?.length) {
      for (const alignmentId of item.speaker.alignmentEvidenceIds) {
        const alignment = await service.getEvidence(alignmentId);
        check('alignmentEvidenceShape:' + alignmentId, alignment !== undefined && alignment.modality === 'alignment' && alignment.kind === 'speaker_alignment' && alignment.basis === 'inferred' && alignment.payload.transcriptEvidenceId === item.evidenceId && alignment.payload.method === 'time_overlap_v1' && Array.isArray(alignment.payload.candidates) && alignment.derivedFrom.includes(item.evidenceId) && Object.isFrozen(alignment), alignment === undefined ? 'missing' : { status: alignment.payload.status, confidence: alignment.confidence });
        if (alignmentId === item.speaker.alignmentEvidenceIds[0] && alignment !== undefined) {
          transcriptEvidence[transcriptEvidence.length - 1].alignment = { evidenceId: alignment.evidenceId, status: alignment.payload.status, speakerId: alignment.payload.speakerId, speakerIds: alignment.payload.speakerIds, confidence: alignment.confidence, method: alignment.payload.method, derivedFrom: alignment.derivedFrom, turnEvidenceIds: alignment.payload.turnEvidenceIds, candidates: alignment.payload.candidates };
        }
      }
    }
  }
  report.evidence = {
    mediaId: opened.mediaId, durationMs: opened.durationMs, counts: service.getStatus().counts,
    speakerTurnCount: turns.length, transcriptCount: transcripts.length, alignmentCount: alignments.length,
    labels, annotationCounts, turns: turnEvidence, transcripts: transcriptEvidence,
  };
  const predicted = turnEvidence.map((turn) => ({ start: turn.startMs / 1000, end: turn.endMs / 1000, speaker: Number(turn.speakerId.slice('SPEAKER_'.length)) - 1 }));
  const metrics = diarizationMetrics(truth.truth.turns, predicted, { durationMs: truth.durationMs, collarMs: 250, stepMs: 10 });
  report.metrics = metrics;
  check('predictedTwoAnonymousSpeakers', metrics.predictedSpeakerCount === 2, { count: metrics.predictedSpeakerCount, mapping: metrics.mapping });
  check('turnAssignmentsConsistentWithFixtureTruth', metrics.consistentTurnAssignment === true, metrics.turnAssignments);
  check('diarizationCloseToPhase0aFixedSample', metrics.der !== null && metrics.der <= 0.2 && metrics.purity === 1, { der: metrics.der, purity: metrics.purity });
  check('noForcedSpeakerOnLowConfidenceOrOverlap', annotationCounts.conflict === 0 && annotationCounts.not_analyzed === 0 && annotationCounts.assigned > 0, annotationCounts);
  // Search by each anonymous label using a token from a transcript assigned to that speaker.
  report.search = { bySpeaker: {}, all: null, conflictSamples: [] };
  const allSearch = await service.searchMedia({ mediaId: opened.mediaId, query: '的', limit: 20 });
  report.search.all = { query: '的', returned: allSearch.returned, total: allSearch.total, coverageComplete: allSearch.coverage.complete, evidenceIds: allSearch.hits.map((hit) => hit.evidenceId), speakerStatuses: allSearch.hits.map((hit) => hit.speaker.status) };
  for (const label of labels) {
    const assigned = transcriptEvidence.find((item) => item.speaker?.status === 'assigned' && item.speaker.speakerId === label);
    if (!assigned) { check('assignedTranscriptFor:' + label, false); continue; }
    const latin = assigned.text.match(/[A-Za-z][A-Za-z0-9]{3,}/g);
    const cjk = assigned.text.match(/[\u4e00-\u9fff]{2}/);
    const query = latin ? latin[0] : (cjk ? cjk[0] : '的');
    const search = await service.searchMedia({ mediaId: opened.mediaId, query, speakerId: label, limit: 20 });
    report.search.bySpeaker[label] = { query, returned: search.returned, total: search.total, evidenceIds: search.hits.map((hit) => hit.evidenceId), speakers: search.hits.map((hit) => hit.speaker.speakerId), statuses: search.hits.map((hit) => hit.speaker.status), coverageComplete: search.speakerCoverage?.complete ?? null, coverageStatement: search.coverageStatement, speakerCoverageStatement: search.speakerCoverageStatement };
    check('speakerFilterReturnsEvidenceIds:' + label, search.ok === true && search.hits.length > 0 && search.hits.every((hit) => hit.speaker.status === 'assigned' && hit.speaker.speakerId === label && typeof hit.evidenceId === 'string'), { label, returned: search.hits.length, total: search.total });
    check('speakerFilterFindsAssignedTranscript:' + label, search.hits.some((hit) => hit.evidenceId === assigned.evidenceId), { expected: assigned.evidenceId, actual: search.hits.map((hit) => hit.evidenceId) });
  }
  const countsBeforeSearch = service.getStatus().counts;
  const unknown = await service.searchMedia({ mediaId: opened.mediaId, query: '的', speakerId: 'SPEAKER_09', limit: 20 });
  report.search.unknown = { status: unknown.status, returned: unknown.returned, coverageStatement: unknown.coverageStatement, speakerCoverageStatement: unknown.speakerCoverageStatement, speakerCoverageComplete: unknown.speakerCoverage?.complete ?? null };
  check('unknownSpeakerHasNoHitsWithCoverageWording', unknown.status === 'no_hits' && unknown.returned === 0 && /No hits in indexed scope/.test(unknown.coverageStatement), report.search.unknown);
  check('searchDoesNotMutateAuthoritativeState', JSON.stringify(service.getStatus().counts) === JSON.stringify(countsBeforeSearch));
  // Repeat read is idempotent and adds no evidence/tasks.
  const beforeRepeat = service.getStatus().counts;
  const repeat = await service.readMedia({ mediaId: opened.mediaId, confirm: true, startMs: 0, endMs: opened.durationMs, limit: 50, maxChars: 20000 });
  const afterRepeat = service.getStatus().counts;
  const repeatSameEvidence = ['assets', 'streams', 'evidence', 'coverage', 'tasks'].every((key) => beforeRepeat[key] === afterRepeat[key]) && afterRepeat.requests === beforeRepeat.requests + 1;
  check('repeatReadIsIdempotent', repeat.ok === true && repeatSameEvidence, { before: beforeRepeat, after: afterRepeat });
  check('repeatReadReusedFlag', repeat.reused === true, { reused: repeat.reused, reusedFromRequestId: repeat.reusedFromRequestId });
  report.finishedAt = new Date().toISOString();
  report.status = checks.every((entry) => entry.ok) ? 'passed' : 'failed';
} catch (error) {
  report.finishedAt = new Date().toISOString();
  report.error = { code: error?.code ?? error?.name ?? 'Error', message: String(error?.message ?? error).slice(0, 1000) };
  check('acceptanceCompletedWithoutException', false, report.error);
} finally {
  try { await service?.close(); } catch { /* best effort */ }
  try { if (workDir !== undefined) rmSync(workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* best effort */ }
}
report.checksSummary = { passed: checks.filter((entry) => entry.ok).length, failed: checks.filter((entry) => !entry.ok).length, total: checks.length };
if (reportPath !== null) { const out = resolve(reportPath); mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, JSON.stringify(report, null, 2) + '\n', 'utf8'); }
process.stdout.write(JSON.stringify({ status: report.status, checks: report.checksSummary, timing: report.timing, transcriptCount: report.evidence?.transcriptCount, speakerTurnCount: report.evidence?.speakerTurnCount, alignmentCount: report.evidence?.alignmentCount, labels: report.evidence?.labels, annotationCounts: report.evidence?.annotationCounts, metrics: report.metrics ? { der: report.metrics.der, purity: report.metrics.purity, predictedSpeakerCount: report.metrics.predictedSpeakerCount, consistentTurnAssignment: report.metrics.consistentTurnAssignment, mapping: report.metrics.mapping } : null, speech: report.timing.speech, diarization: report.timing.diarization, error: report.error ?? null }, null, 2) + '\n');
process.exitCode = report.status === 'passed' ? 0 : 1;
