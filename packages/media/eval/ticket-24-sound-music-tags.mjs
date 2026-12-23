// Ticket #24 real fixed-sample acceptance: phase 0B AST AudioSet q8 -> immutable window labels -> plans/coverage/search/music export.
// This is a manual non-CI acceptance (real model/runtime, one exclusive GPU lock). It never downloads models and uses no Python.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { MediaService, createManagedTagAnalyzer, createFfprobeProbe } from '../dist/index.js';

const args = process.argv.slice(2);
let reportPath = null;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--report') { reportPath = args[++i]; if (!reportPath) throw new Error('--report requires a path'); }
  else if (args[i] === '--cpu') process.env.DSH_MEDIA_TAG_DEVICE = 'cpu';
  else throw new Error('unknown argument: ' + args[i]);
}

const BASE = process.env.PHASE0B_BASE || 'C:/Users/ellio/.dsh/media-spike/phase0b';
const fixtureRelative = 'docs/implementation/media/phase0b/fixture/master48k.wav';
const fixturePath = resolve(fixtureRelative);
const modulePath = process.env.DSH_MEDIA_TAG_MODULE_PATH || join(BASE, 'npm', 'node_modules', '@huggingface', 'transformers');
const modelsDir = process.env.DSH_MEDIA_TAG_MODELS_DIR || join(BASE, 'models', 'hf');
const lockPath = process.env.DSH_MEDIA_GPU_LOCK_DIR || 'C:/Users/ellio/.dsh/media-spike/gpu.lock';
const expectedSha = 'bf74ceeed860a1a9a73c30ed00e19f1dff61718e12de868933ee769fe6ca3a6a';

const checks = [];
function check(id, passed, detail) { checks.push({ id, passed: passed === true, ...(detail === undefined ? {} : { detail }) }); }
function versionOf(packageJson) { try { return JSON.parse(readFileSync(packageJson, 'utf8')).version; } catch { return null; } }
function readTransformersVersion() { return versionOf(join(modulePath, 'package.json')); }
function readOrtVersion() {
  const nested = join(modulePath, 'node_modules', 'onnxruntime-node', 'package.json');
  return existsSync(nested) ? versionOf(nested) : null;
}
function packageVersions() { return { node: process.versions.node, electron: process.versions.electron ?? null, platform: process.platform, arch: process.arch, transformers: readTransformersVersion(), onnxruntimeNodeResolved: readOrtVersion() }; }

async function acquireGpuLock() {
  const deadline = Date.now() + 180000;
  for (;;) {
    try {
      mkdirSync(lockPath);
      try { writeFileSync(join(lockPath, 'owner.json'), JSON.stringify({ pid: process.pid, purpose: 'ticket-24-sound-music-labels-acceptance', at: new Date().toISOString() })); } catch { /* owner marker is diagnostics only */ }
      return () => { try { rmSync(lockPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* lock cleanup best effort */ } };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      if (Date.now() > deadline) throw new Error('gpu.lock was not acquired within 180s; another GPU job owns it');
      await new Promise((resolveWait) => setTimeout(resolveWait, 1000));
    }
  }
}

const startedAt = new Date().toISOString();
let dataDir = null;
let service = null;
let releaseLock = null;
let peakRss = 0;
let rssTimer = null;
const timings = {};
let labelsObserved = [];
let runtimeObserved = null;
let failure = null;
try {
  const fixtureBytes = statSync(fixturePath).size;
  const fixtureSha = createHash('sha256').update(readFileSync(fixturePath)).digest('hex');
  check('fixture-sha256', fixtureSha === expectedSha, { bytes: fixtureBytes, sha256: fixtureSha });
  check('runtime-module-4.3.2', readTransformersVersion() === '4.3.2', { transformers: readTransformersVersion() });
  check('onnxruntime-node-resolved', readOrtVersion() !== null, { onnxruntimeNode: readOrtVersion() });
  check('model-snapshot-present', existsSync(join(modelsDir, 'onnx-community', 'ast-finetuned-audioset-10-10-0.4593-ONNX', 'onnx', 'model_quantized.onnx')));

  releaseLock = await acquireGpuLock();
  dataDir = mkdtempSync(join(tmpdir(), 'dsh-media-ticket24-'));
  const env = { DSH_MEDIA_TAG_MODELS_DIR: modelsDir, DSH_MEDIA_TAG_MODULE_PATH: modulePath, DSH_MEDIA_TAG_DML_DEVICE_ID: process.env.DSH_MEDIA_TAG_DML_DEVICE_ID || '1', ...(process.env.DSH_MEDIA_TAG_DEVICE ? { DSH_MEDIA_TAG_DEVICE: process.env.DSH_MEDIA_TAG_DEVICE } : {}) };
  const tagAnalyzer = createManagedTagAnalyzer(dataDir, env);
  check('managed-tag-analyzer-configured', tagAnalyzer !== undefined, tagAnalyzer === undefined ? undefined : { id: tagAnalyzer.id, version: tagAnalyzer.version, resource: tagAnalyzer.resource });
  if (tagAnalyzer === undefined) throw new Error('managed tag analyzer is not configured');
  rssTimer = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss); }, 100); rssTimer.unref?.();
  service = new MediaService({
    dataDir, config: { tagWindowMs: 10240, tagAutoConfirmMs: 60000, tagWindowTimeoutMs: 120000 },
    dependencies: { probe: createFfprobeProbe(), analyzers: [], tagAnalyzer },
  });
  check('service-tag-feature', service.getStatus().features.tags === true);
  const status = await service.getRuntimeStatus();
  check('runtime-tag-status-window-level-and-uncalibrated', status.tag.configured === true && status.tag.windowLevelOnly === true && status.tag.scoresCalibrated === false && status.capabilities.soundMusicLabels === true, { route: status.tag.route, model: status.tag.model });

  const authorization = { turnId: 'ticket-24-acceptance', localPaths: [fixturePath], attachments: [], cwd: null };
  let t = performance.now();
  const opened = await service.openMedia({ path: fixturePath }, authorization);
  timings.openMs = Math.round(performance.now() - t);
  check('open-light-duration-and-stream', opened.ok === true && opened.durationMs === 10240 && opened.streams.length === 1 && opened.streams[0].kind === 'audio' && opened.streams[0].sampleRate === 48000, { durationMs: opened.durationMs, streams: opened.streams.length });
  check('open-did-not-run-tag-analyzer', service.getStatus().counts.evidence === 0 && service.getStatus().counts.coverage === 0, service.getStatus().counts);

  t = performance.now();
  const read = await service.readMedia({ mediaId: opened.mediaId, modalities: ['audio_event', 'music'], confirm: true });
  timings.firstTagReadMs = Math.round(performance.now() - t);
  check('read-tag-analysis-analyzed', read.ok === true && read.tagAnalysis.status === 'analyzed' && read.tagAnalysis.uncovered.length === 0, { status: read.tagAnalysis.status, items: read.items.length, plans: read.tagAnalysis.plans.length });
  check('window-plan-matches-fixed-sample', read.tagAnalysis.plans.length === 1 && read.tagAnalysis.plans[0].window.startMs === 0 && read.tagAnalysis.plans[0].window.endMs === 10240 && read.tagAnalysis.plans[0].reason.startsWith('local_tag_window:'), read.tagAnalysis.plans[0]?.window);
  check('sampling-plan-has-no-model-output', JSON.stringify(read.tagAnalysis.plans).includes('Sine wave') === false && JSON.stringify(read.tagAnalysis.plans).includes('Speech') === false);
  const tagStream = read.tagCoverage.streams[0];
  check('sampled-window-coverage-full', tagStream.status === 'full' && tagStream.coveredMs === 10240 && tagStream.gaps.length === 0 && tagStream.sampled.length === 2 && tagStream.sampled.every((s) => s.coverageKind === 'sampled' && s.startMs === 0 && s.endMs === 10240), { status: tagStream.status, coveredMs: tagStream.coveredMs, sampledRows: tagStream.sampled.length });
  check('labels-present', read.items.length > 0 && read.items.every((item) => (item.modality === 'audio_event' || item.modality === 'music') && (item.kind === 'sound_label' || item.kind === 'music_label') && item.textType === 'summary_or_inference' && item.basis === 'inferred' && item.startMs === 0 && item.endMs === 10240), { labels: read.items.length });
  for (const item of read.items) {
    const evidence = await service.getEvidence(item.evidenceId);
    check('evidence-shape-' + item.evidenceId.slice(0, 12), evidence !== undefined && evidence.timing === 'interval' && evidence.interval.startMs === 0 && evidence.interval.endMs === 10240 && evidence.payload.windowLevel === true && evidence.payload.calibratedProbability === false && evidence.payload.boundaryPrecision === 'window_only' && evidence.payload.preciseEventBoundary === false && evidence.payload.samplingPlanId === read.tagAnalysis.plans[0].planId && typeof evidence.payload.rawLabel === 'string' && typeof evidence.payload.runtime === 'string' && /^[0-9a-f]{64}$/.test(evidence.analyzer.paramsHash), { modality: evidence.modality, rawLabel: evidence.payload.rawLabel, runtime: evidence.payload.runtime });
    if (runtimeObserved === null) runtimeObserved = evidence.payload.runtime;
  }
  labelsObserved = read.items.map((item) => ({ label: item.text.split(' — ')[0], modality: item.modality, kind: item.kind, confidence: item.confidence, runtime: runtimeObserved }));
  check('label-scores-are-plausible-synthetic-fixture', read.items.some((item) => item.text.startsWith('Sine wave')) && read.items.some((item) => item.text.startsWith('Speech')), { labels: labelsObserved.map((x) => [x.label, x.modality, x.confidence]) });
  check('read-has-no-source-path', JSON.stringify(read).includes(fixturePath) === false && JSON.stringify(read).includes(dataDir) === false);

  t = performance.now();
  const search = await service.searchMedia({ mediaId: opened.mediaId, query: read.items[0].text.split(' — ')[0], modalities: [read.items[0].modality], label: read.items[0].text.split(' — ')[0] });
  timings.hitSearchMs = Math.round(performance.now() - t);
  check('label-modality-search-hit', search.status === 'ok' && search.returned >= 1 && search.hits[0].modality === read.items[0].modality && search.hits[0].kind === (read.items[0].modality === 'music' ? 'music_label' : 'sound_label') && search.hits[0].textType === 'summary_or_inference' && search.hits[0].basis === 'inferred' && search.hits[0].evidenceId === read.items[0].evidenceId, { status: search.status, returned: search.returned, score: search.hits[0]?.score });
  const noHit = await service.searchMedia({ mediaId: opened.mediaId, query: 'zzzznonexistentlabel', modalities: ['audio_event'] });
  check('no-hit-coverage-wording', noHit.status === 'no_hits' && noHit.coverage.complete === true && /No hits in indexed scope/.test(noHit.coverageStatement) && /complete/.test(noHit.coverageStatement) && /not proof/.test(noHit.coverageStatement), { coverageStatus: noHit.coverage.status, coverageStatement: noHit.coverageStatement });

  t = performance.now();
  const rerun = await service.rerunTagAnalysis(opened.mediaId, { startMs: 0, endMs: 10240 });
  timings.rerunMs = Math.round(performance.now() - t);
  check('rerun-appends-new-run', rerun.analysis.status === 'complete' && rerun.addedEvidenceIds.length === read.items.length && rerun.addedEvidenceIds.every((id) => !read.items.some((item) => item.evidenceId === id)) && rerun.samplingPlans.length === 2, { added: rerun.addedEvidenceIds.length, totalPlans: rerun.samplingPlans.length });
  const oldEvidenceStillPresent = await service.getEvidence(read.items[0].evidenceId);
  check('old-evidence-immutable-after-rerun', oldEvidenceStillPresent !== undefined && oldEvidenceStillPresent.evidenceId === read.items[0].evidenceId && service.getStatus().counts.evidence === read.items.length * 2, { totalEvidence: service.getStatus().counts.evidence });

  const work = await service.registerMusicWork({ title: 'Acceptance work identity', creators: ['ticket-24'], source: { kind: 'user_declared', reference: 'acceptance' } });
  const recording = await service.registerMusicRecording({ musicWorkId: work.musicWorkId, title: 'Acceptance recording identity', source: { kind: 'trusted_catalog', externalId: 'acceptance:1' } });
  const link = await service.linkMusicRecordingToAsset({ recordingId: recording.recordingId, mediaId: opened.mediaId, startMs: 0, endMs: 10240, source: { kind: 'user_declared' } });
  const exported = await service.exportMusicDomain({ mediaId: opened.mediaId });
  const firstLabelObservation = exported.labelObservations[0];
  check('music-export-labels-attach-to-fragment-only', exported.schemaVersion === 1 && exported.fragments.length === 1 && exported.fragments[0].recordingId === recording.recordingId && firstLabelObservation !== undefined && firstLabelObservation.recordingId === recording.recordingId && firstLabelObservation.fragmentId === exported.fragments[0].fragmentId && firstLabelObservation.windowLevelOnly === true && firstLabelObservation.calibratedProbability === false && exported.labelObservations.length === read.items.length * 2, { workId: work.musicWorkId, recordingId: recording.recordingId, fragmentId: exported.fragments[0].fragmentId, observations: exported.labelObservations.length });
  check('music-work-has-no-automatic-attributes', ['labels', 'genres', 'moods', 'attributes', 'soundLabels', 'musicLabels'].every((key) => !(key in exported.works[0])) && JSON.stringify(exported.works[0]).includes('Sine wave') === false && link.recordingId === recording.recordingId);
  check('no-memory-ledger-or-extra-tool', !JSON.stringify(service.getStatus()).includes('memoryCount') && status.tag.windowLevelOnly === true && status.tag.scoresCalibrated === false);
} catch (error) {
  failure = { name: error?.name ?? 'Error', message: String(error?.message ?? error).slice(0, 600) };
} finally {
  if (rssTimer) clearInterval(rssTimer);
  try { await service?.close(); } catch { /* cleanup best effort */ }
  if (dataDir !== null) { try { rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* temp cleanup best effort */ } }
  if (releaseLock !== null) releaseLock();
}

const failures = checks.filter((entry) => !entry.passed);
const report = {
  schema: 'ticket-24.sound-music-labels-acceptance.v1',
  generatedAt: new Date().toISOString(),
  startedAt,
  ok: failure === null && failures.length === 0 && checks.length > 0,
  checks,
  failures: failures.map((entry) => entry.id),
  failure,
  environment: { ...packageVersions(), ffmpegVersion: '9.0.1', deviceRequested: process.env.DSH_MEDIA_TAG_DEVICE === 'cpu' ? 'cpu' : 'auto', dmlDeviceIdRequested: process.env.DSH_MEDIA_TAG_DEVICE === 'cpu' ? null : Number(process.env.DSH_MEDIA_TAG_DML_DEVICE_ID || 1) },
  fixture: { path: fixtureRelative, sha256: expectedSha, bytes: statSync(fixturePath).size, durationMs: 10240, nature: 'synthetic TTS speech + 440Hz tone + white noise + silence (phase 0B fixed master); not human music or a quality benchmark' },
  model: { analyzer: 'ast-audioset-onnx', transformers: readTransformersVersion(), onnxruntimeNode: readOrtVersion(), route: 'AST AudioSet q8 via @huggingface/transformers 4.3.2 pipeline; auto DML deviceId 1 on Windows with CPU fallback', windowMs: 10240 },
  runtimeObserved,
  labelsObserved,
  timings,
  peakRssMiB: peakRss > 0 ? +(peakRss / 1048576).toFixed(1) : null,
  limitations: [
    'Fixed synthetic phase 0B master only: speech/tone/noise/silence are plausible AudioSet classes; this does not measure real music genre/instrument accuracy, noise robustness, event localization or calibrated probabilities.',
    'AST is clip-level classification; production evidence covers exactly the sampled 10.24s window and never claims a precise event boundary.',
    'The real adapter requires an external/controlled @huggingface/transformers 4.3.2 package and full cached model snapshot (config + preprocessor + onnx/model_quantized.onnx). The package does not bundle or auto-download them; #26 single-file component downloads alone are not a runnable snapshot.',
    'This acceptance used the public MediaService contract with real ffprobe = real fixture and real AST inference, not a clean DSH GUI profile; host tool wiring is covered deterministically by tags-host.test.mjs.',
    'GPU runs require the operator shared media-spike/gpu.lock; this script acquires and releases it in finally, serializes model windows in-process, and disposes the session before exit.',
    'CLAP zero-shot adapter exists as an explicit optional factory but was not run in this record; embedding retrieval is not part of ticket #24.',
  ],
  privacy: { reportOmitsSourceAndDataPaths: true, checks: ['fixture path and temporary dataDir are not recorded in this report'] },
};

const text = JSON.stringify(report, null, 2) + '\n';
if (reportPath !== null) { const absolute = resolve(reportPath); mkdirSync(dirname(absolute), { recursive: true }); writeFileSync(absolute, text, 'utf8'); }
console.log(JSON.stringify({ ok: report.ok, checks: checks.length, failures: report.failures, failure: report.failure, runtimeObserved: report.runtimeObserved, timings: report.timings, peakRssMiB: report.peakRssMiB, labels: labelsObserved.map((l) => [l.label, l.modality, +l.confidence.toFixed(4)]) }));
if (!report.ok) process.exitCode = 1;
