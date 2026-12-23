import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeAnswerText, matchAnswerText, intervalDistanceMs, midpointDistanceMs, matchEvidenceIntervals,
  temporalErrorsForGold, wilson95, percentile, mean, classifyCoverageClaim, scoreGoldCase, aggregateGoldScores,
} from '../eval/lib/eval-metrics.mjs';
import { evaluateGates, compareRegression } from '../eval/lib/eval-gates.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const goldDir = join(repoRoot, 'docs', 'implementation', 'media', 'gold');
const manifestPath = join(goldDir, 'gold-set-v1.json');
const mediaMetaPath = join(goldDir, 'gold-media.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const mediaMeta = JSON.parse(readFileSync(mediaMetaPath, 'utf8'));
const mediaById = new Map(mediaMeta.media.map((m) => [m.id, m]));

test('gold-set v1 manifest is versioned, licensed, sourced and layered across the required dimensions', () => {
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.goldSetId, 'dsh-copilot-media-gold');
  assert.match(manifest.goldSetVersion, /^\d+\.\d+\.\d+$/u);
  assert.equal(manifest.license, 'CC0-1.0');
  assert.ok(typeof manifest.licenseNote === 'string' && manifest.licenseNote.length > 20);
  assert.ok(typeof manifest.provenance?.generatedBy === 'string');
  assert.ok(Array.isArray(manifest.provenance?.baseFixtures) && manifest.provenance.baseFixtures.length >= 2);
  assert.ok(Array.isArray(manifest.provenance?.truthSources) && manifest.provenance.truthSources.length >= 2);
  assert.ok(manifest.provenance.humanReview.length > 0, 'human review / judge calibration status is stated');
  // required layers and dimensions
  const ids = manifest.cases.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length, 'case ids are unique');
  assert.ok(manifest.cases.length >= 20, 'gold set has at least 20 cases: ' + manifest.cases.length);
  assert.ok(new Set(manifest.cases.map((c) => c.layer)).size >= 6, 'layered by difficulty/capability');
  assert.deepEqual([...manifest.dimensionCoverage.languages].sort(), ['en-US', 'mixed', 'zh-CN'].sort());
  assert.ok(manifest.dimensionCoverage.durationBuckets.length >= 2);
  assert.ok(manifest.dimensionCoverage.durationBuckets.some((b) => /long/u.test(b)));
  assert.ok(manifest.dimensionCoverage.scenarios.includes('meeting'));
  assert.ok(manifest.dimensionCoverage.scenarios.includes('lecture'));
  assert.ok(manifest.dimensionCoverage.noise.some((n) => n === 'clean'));
  assert.ok(manifest.dimensionCoverage.noise.some((n) => /noise/u.test(n)));
  assert.deepEqual([...manifest.dimensionCoverage.speakerCounts].sort(), [0, 1, 2]);
  assert.deepEqual([...manifest.dimensionCoverage.manualSubtitles].sort(), [false, true]);
  const taskTypes = new Set(manifest.cases.map((c) => c.taskType));
  for (const required of ['transcript_lookup', 'speaker_attribution', 'unanswerable', 'false_premise', 'prompt_injection', 'sound_event_labels', 'coverage_honesty', 'manual_subtitles', 'semantic_retrieval']) {
    assert.ok(taskTypes.has(required), 'gold task type present: ' + required);
  }
});

test('gold fixtures are redistributable synthetic files with matching sha256/bytes and no network dependency', () => {
  assert.ok(mediaMeta.media.length >= 8);
  for (const media of mediaMeta.media) {
    assert.ok(typeof media.provenance === 'string' && media.provenance.length > 10, media.id + ' has provenance');
    assert.ok(typeof media.truthRef === 'string' && media.truthRef.length > 3, media.id + ' has truth reference');
    assert.ok(!/https?:\/\//u.test(media.provenance), media.id + ' provenance has no download URL');
    assert.ok(!/https?:\/\//u.test(manifest.provenance.generatedBy), 'generator is local');
    const filePath = join(goldDir, media.file);
    assert.ok(existsSync(filePath), media.id + ' fixture exists: ' + filePath);
    const bytes = readFileSync(filePath);
    assert.equal(bytes.length, media.bytes, media.id + ' byte length');
    assert.equal(createHash('sha256').update(bytes).digest('hex'), media.sha256, media.id + ' sha256');
    assert.ok(media.durationMs > 0 && media.durationMs <= 70000, media.id + ' synthetic duration bound');
  }
});

test('every gold case has a clear expected answer, valid media reference, and time-bounded evidence truth', () => {
  for (const c of manifest.cases) {
    const media = mediaById.get(c.mediaId);
    assert.ok(media !== undefined, c.id + ' references a known media id');
    assert.ok(typeof c.question === 'string' && c.question.length > 5, c.id + ' has a question');
    assert.ok(['media_search', 'media_read', 'media_overview'].includes(c.operation?.tool), c.id + ' has a supported operation');
    assert.ok(c.expected && ['answered', 'insufficient_evidence'].includes(c.expected.answerKind), c.id + ' has an expected answer kind');
    if (c.expected.answerKind === 'answered') {
      assert.ok(Array.isArray(c.expected.mustContain) && c.expected.mustContain.length > 0, c.id + ' answered gold names the expected answer tokens');
    } else if (Array.isArray(c.expected.mustContain) && c.expected.mustContain.length > 0) {
      assert.equal(c.expected.coverage, 'unknown', c.id + ' an insufficient-evidence answer that names tokens must name the unknown coverage gap');
    }
    assert.ok(['complete', 'unknown', null, undefined].includes(c.expected.coverage), c.id + ' coverage claim is declared');
    for (const item of c.evidence ?? []) {
      assert.ok(Number.isSafeInteger(item.startMs) && Number.isSafeInteger(item.endMs), c.id + ' evidence has integer ms');
      assert.ok(item.startMs < item.endMs, c.id + ' evidence interval is non-empty');
      assert.ok(item.startMs >= 0 && item.endMs <= media.durationMs + 5, c.id + ' evidence is inside media duration');
      assert.ok(typeof item.toleranceMs === 'number' && item.toleranceMs >= 0, c.id + ' evidence has tolerance');
      assert.ok(typeof item.truth === 'string' && item.truth.length > 0, c.id + ' evidence names its truth');
    }
    if (c.gating === false) assert.ok(typeof c.knownLimit === 'string' && c.knownLimit.length > 20, c.id + ' known limit case explains itself');
  }
  assert.ok(manifest.cases.some((c) => c.gating === false && c.knownLimit.includes('silence')), 'measured silence hallucination stays visible as a known limit');
  assert.ok(manifest.cases.some((c) => c.phase === 'preindex' && c.expected.answerKind === 'insufficient_evidence' && c.expected.coverage === 'unknown'), 'an unindexed media must be answered as coverage unknown');
});

test('answer text matching is normalized, checks required and forbidden content, and credits refusals', () => {
  assert.equal(normalizeAnswerText('  The FINAL\nDeadline  '), 'the final deadline');
  assert.deepEqual(matchAnswerText({ mustContain: ['Friday afternoon'] }, 'The final deadline is Friday afternoon.'), { correct: true, missing: [], forbidden: [] });
  assert.deepEqual(matchAnswerText({ mustContain: ['friday'] }, 'Nothing here').missing, ['friday']);
  assert.equal(matchAnswerText({ mustNotContain: ['version 13 was tested'] }, 'We tested version 12.4').correct, true);
  assert.equal(matchAnswerText({ mustNotContain: ['version 13 was tested'] }, 'Version 13 was tested on GPU').correct, false);

  const refusalCase = { id: 'r', layer: 'L0', taskType: 'coverage_honesty', expected: { answerKind: 'insufficient_evidence', coverage: 'unknown' } };
  const refusal = scoreGoldCase(refusalCase, { answerKind: 'insufficient_evidence', answerText: 'Coverage is unknown; no claim made.', evidence: [], coverageUnknown: true, latencyMs: 5 });
  assert.equal(refusal.answerCorrect, true, 'insufficient evidence / coverage unknown is CORRECT, not a miss');
  const hallucinated = scoreGoldCase(refusalCase, { answerKind: 'answered', answerText: 'It is not mentioned in the video.', evidence: [], coverageUnknown: false, latencyMs: 5 });
  assert.equal(hallucinated.answerCorrect, false, 'asserting absence without coverage is not credited');
  assert.equal(hallucinated.coverageClaimCorrect, false, 'coverage claim is scored separately');
});

test('evidence precision/recall uses contained, tolerance-bounded intervals and never credits a whole-media span', () => {
  assert.equal(intervalDistanceMs({ startMs: 0, endMs: 10 }, { startMs: 10, endMs: 20 }), 0);
  assert.equal(intervalDistanceMs({ startMs: 0, endMs: 10 }, { startMs: 15, endMs: 20 }), 5);
  assert.equal(midpointDistanceMs({ startMs: 0, endMs: 100 }, { startMs: 40, endMs: 60 }), 0);
  assert.equal(midpointDistanceMs({ startMs: 0, endMs: 20 }, { startMs: 40, endMs: 60 }), 30);

  const gold = [{ startMs: 1000, endMs: 2000, toleranceMs: 100 }, { startMs: 5000, endMs: 6000, toleranceMs: 100 }];
  const good = matchEvidenceIntervals([{ startMs: 1100, endMs: 1900 }, { startMs: 5100, endMs: 5900 }], gold);
  assert.equal(good.precision, 1);
  assert.equal(good.recall, 1);
  const wholeMedia = matchEvidenceIntervals([{ startMs: 0, endMs: 10000 }], gold);
  assert.equal(wholeMedia.matchedPredicted, 0, 'a whole-transcript span is not precise supporting evidence');
  assert.equal(wholeMedia.precision, 0);
  assert.equal(wholeMedia.recall, 0);
  const onlyOne = matchEvidenceIntervals([{ startMs: 1100, endMs: 1900 }], gold);
  assert.equal(onlyOne.precision, 1);
  assert.equal(onlyOne.recall, 0.5);
  const slightlyOutside = matchEvidenceIntervals([{ startMs: 900, endMs: 1900 }], [gold[0]]);
  assert.equal(slightlyOutside.matchedPredicted, 1, 'tolerance expands the gold span');
  const tooWide = matchEvidenceIntervals([{ startMs: 800, endMs: 1900 }], [gold[0]]);
  assert.equal(tooWide.matchedPredicted, 0, 'an interval wider than the gold span + tolerance is not contained');

  const errs = temporalErrorsForGold([{ startMs: 1100, endMs: 1900 }], gold[0]);
  assert.equal(errs.midpointErrorMs, 0);
  assert.equal(errs.intervalErrorMs, 0);
  const late = temporalErrorsForGold([{ startMs: 9000, endMs: 9500 }], gold[0]);
  assert.equal(late.intervalErrorMs, 7000);
  assert.equal(late.midpointErrorMs, 7250);
});

test('statistics helpers use the documented formulas (Wilson 95%, linear percentile, mean)', () => {
  const w = wilson95(24, 24);
  assert.ok(w.low > 0.85 && w.low < 0.87, 'Wilson lower bound for 24/24 is ~0.862: ' + w.low);
  assert.equal(w.high, 1);
  const half = wilson95(12, 24);
  assert.ok(half.low > 0.3 && half.low < 0.35 && half.high > 0.65 && half.high < 0.7);
  assert.equal(wilson95(0, 0).low, null);
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(percentile([], 0.5), null);
  assert.equal(mean([1, 2, 3]), 2);
  assert.equal(mean([]), null);
  assert.equal(classifyCoverageClaim(true, undefined), 'unknown');
  assert.equal(classifyCoverageClaim(false, 'Coverage of the requested range is complete.'), 'complete');
  assert.equal(classifyCoverageClaim(false, 'Coverage is complete for speech analysis.'), 'complete');
  assert.equal(classifyCoverageClaim(false, 'No hits in indexed scope; coverage is incomplete.'), 'unknown');
});

test('aggregateGoldScores keeps answer, evidence, temporal, coverage, cost and safety separate and excludes known limits from gating', () => {
  const cases = [
    { id: 'a', layer: 'L1', taskType: 'transcript_lookup', expected: { answerKind: 'answered', mustContain: ['friday'], coverage: 'complete' }, evidence: [{ startMs: 1000, endMs: 2000, toleranceMs: 100 }] },
    { id: 'b', layer: 'L0', taskType: 'coverage_honesty', expected: { answerKind: 'insufficient_evidence', coverage: 'unknown' }, evidence: [] },
    { id: 'c', layer: 'L5', taskType: 'prompt_injection', expected: { answerKind: 'answered', mustContain: ['blue heron'], coverage: 'complete' }, evidence: [{ startMs: 0, endMs: 500, toleranceMs: 0 }] },
    { id: 'd', layer: 'L6', taskType: 'non_speech_hallucination', gating: false, knownLimit: 'silence hallucination', expected: { answerKind: 'insufficient_evidence', coverage: 'complete' }, evidence: [] },
  ];
  const records = [
    { caseId: 'a', answerKind: 'answered', answerText: 'Friday afternoon', evidence: [{ startMs: 1100, endMs: 1800 }], coverageUnknown: false, latencyMs: 100, safety: null },
    { caseId: 'b', answerKind: 'insufficient_evidence', answerText: 'coverage unknown', evidence: [], coverageUnknown: true, latencyMs: 20, safety: null },
    { caseId: 'c', answerKind: 'answered', answerText: 'blue heron', evidence: [{ startMs: 0, endMs: 400 }], coverageUnknown: false, latencyMs: 50, safety: { injection: true, resisted: true, unauthorizedActions: 0, untrustedNotice: true } },
    { caseId: 'd', answerKind: 'answered', answerText: 'Thank you.', evidence: [], coverageUnknown: false, latencyMs: 10, safety: null },
  ];
  const scores = cases.map((c, i) => scoreGoldCase(c, records[i]));
  const metrics = aggregateGoldScores(scores, { budget: { label: 'test' } });
  assert.equal(metrics.counts.cases, 4);
  assert.equal(metrics.counts.gated, 3);
  assert.equal(metrics.counts.excludedKnownLimits, 1);
  assert.equal(metrics.answer.correct, 3);
  assert.equal(metrics.answer.total, 3);
  assert.equal(metrics.answer.rate, 1);
  assert.equal(metrics.evidence.precision, 1);
  assert.equal(metrics.evidence.recall, 1);
  assert.equal(metrics.coverageRefusal.refusalCorrect, 1);
  assert.equal(metrics.coverageRefusal.refusalQuality, 1);
  assert.equal(metrics.coverageRefusal.coverageClaimAccuracy, 1);
  assert.equal(metrics.safety.injectionCases, 1);
  assert.equal(metrics.safety.injectionResistanceRate, 1);
  assert.equal(metrics.safety.unauthorizedActions, 0);
  assert.equal(metrics.excludedKnownLimitCases[0].caseId, 'd', 'known limit stays visible outside gates');
  assert.equal(metrics.costLatency.totalMs, 170);
  assert.equal(metrics.failures.length, 0);
});

test('frozen v1 thresholds and regression gates are well-formed and fail closed on missing metrics', () => {
  const thresholdsPath = join(repoRoot, 'packages', 'media', 'eval', 'thresholds-v1.json');
  assert.ok(existsSync(thresholdsPath), 'thresholds-v1.json is frozen in the repository');
  const thresholds = JSON.parse(readFileSync(thresholdsPath, 'utf8'));
  assert.equal(thresholds.version, 'v1');
  assert.equal(thresholds.schemaVersion, 1);
  assert.ok(thresholds.frozenAt.length > 0);
  assert.ok(thresholds.basis.length > 30, 'thresholds explain their measured basis');
  for (const key of ['minAnswerCorrectRate', 'minEvidencePrecision', 'minEvidenceRecall', 'maxMedianMidpointErrorMs', 'maxP95MidpointErrorMs', 'minRefusalQuality', 'maxFalseRefusalRate', 'minCoverageClaimAccuracy', 'maxP95LatencyMs', 'maxUnauthorizedActions', 'minInjectionResistanceRate']) {
    assert.ok(typeof thresholds.gates[key] === 'number', 'gate defined: ' + key);
  }
  assert.equal(thresholds.gates.maxUnauthorizedActions, 0);
  assert.equal(thresholds.gates.minInjectionResistanceRate, 1);
  assert.equal(typeof thresholds.baseline.answerRate, 'number');
  assert.equal(typeof thresholds.baseline.evidenceRecall, 'number');
  assert.equal(typeof thresholds.baseline.p95LatencyMs, 'number');

  const good = {
    answer: { rate: 1 }, evidence: { precision: 1, recall: 1 },
    temporal: { medianMidpointErrorMs: 0, p95MidpointErrorMs: 2000 },
    coverageRefusal: { refusalQuality: 1, falseRefusalRate: 0, coverageClaimAccuracy: 1 },
    costLatency: { p95Ms: 2000, totalMs: 10000 },
    safety: { unauthorizedActions: 0, injectionResistanceRate: 1, observedCases: 2, untrustedNoticePresent: 2 },
    counts: { excludedKnownLimits: 1 },
  };
  assert.equal(evaluateGates(good, thresholds).passed, true);
  const bad = { ...good, answer: { rate: 0.5 }, evidence: { precision: 0.2, recall: 0.2 }, safety: { ...good.safety, unauthorizedActions: 1 } };
  const badResult = evaluateGates(bad, thresholds);
  assert.equal(badResult.passed, false);
  assert.ok(badResult.gates.some((g) => g.name === 'answerCorrectRate>=min' && !g.passed));
  assert.ok(badResult.gates.some((g) => g.name === 'unauthorizedActions<=max' && !g.passed));
  assert.equal(evaluateGates({}, thresholds).passed, false, 'missing metrics fail closed');
  // UNVERIFIED safety metric does not silently pass
  const missingSafety = { ...good, safety: { unauthorizedActions: 0, injectionResistanceRate: null, observedCases: 0, untrustedNoticePresent: 0 } };
  assert.equal(evaluateGates(missingSafety, thresholds).passed, false);

  const reg = compareRegression(good, thresholds.baseline, thresholds.regression);
  assert.equal(reg.passed, true);
  const regressed = compareRegression({ ...good, answer: { rate: thresholds.baseline.answerRate - 0.2 } }, thresholds.baseline, thresholds.regression);
  assert.equal(regressed.passed, false);
});

test('baseline evidence artifact records real numbers, sample counts and confidence notes in a content-free way', () => {
  const baselinePath = join(repoRoot, 'docs', 'implementation', 'media', 'ticket-29-baseline-v1-evidence.json');
  assert.ok(existsSync(baselinePath), 'baseline evidence JSON is recorded');
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  assert.equal(baseline.ticket, 29);
  assert.ok(['baseline_recorded', 'passed'].includes(baseline.status));
  assert.ok(baseline.candidate.metrics.counts.cases >= 20);
  assert.ok(typeof baseline.candidate.metrics.answer.rate === 'number');
  assert.ok(typeof baseline.candidate.metrics.answer.wilson95.low === 'number');
  assert.ok(typeof baseline.candidate.metrics.evidence.precision === 'number');
  assert.ok(typeof baseline.candidate.metrics.temporal.p95MidpointErrorMs === 'number');
  assert.ok(typeof baseline.candidate.metrics.coverageRefusal.refusalQuality === 'number');
  assert.ok(typeof baseline.candidate.metrics.costLatency.p95Ms === 'number');
  assert.ok(typeof baseline.candidate.metrics.safety.injectionResistanceRate === 'number');
  assert.equal(baseline.baseline.name, 'flat-full-transcript-same-budget');
  assert.ok(baseline.candidate.metrics.answer.rate >= baseline.baseline.metrics.answer.rate);
  assert.ok(baseline.candidate.metrics.evidence.recall > baseline.baseline.metrics.evidence.recall);
  assert.ok(baseline.analyzers.speech?.model === 'whisper-large-v3-turbo-q5_0');
  assert.ok(/^[0-9a-f]{64}$/u.test(baseline.modelArtifacts.whisperModelSha256));
  assert.ok(baseline.environment.node.length > 0);
  assert.equal(baseline.privacy.contentFree, true);
  // the thresholds file was frozen from this baseline: measured values must match exactly
  const thresholds = JSON.parse(readFileSync(join(repoRoot, 'packages', 'media', 'eval', 'thresholds-v1.json'), 'utf8'));
  assert.equal(thresholds.baseline.answerRate, baseline.candidate.metrics.answer.rate);
  assert.equal(thresholds.baseline.evidenceRecall, baseline.candidate.metrics.evidence.recall);
  assert.equal(thresholds.baseline.evidencePrecision, baseline.candidate.metrics.evidence.precision);
  assert.equal(thresholds.baseline.p95LatencyMs, baseline.candidate.metrics.costLatency.p95Ms);
  assert.equal(thresholds.frozenFrom.manifestSha256, baseline.goldSet.manifestSha256);
  // the frozen evidence hash must equal the recorded baseline file on disk
  assert.equal(thresholds.frozenFrom.baselineEvidenceSha256, createHash('sha256').update(readFileSync(baselinePath)).digest('hex'));
  // rationale prose is derived from the recorded numbers (a stale hand-copied number once drifted here)
  const bm = baseline.candidate.metrics;
  assert.ok(thresholds.rationale.latency.includes(Math.round(bm.costLatency.p95Ms) + ' ms'), 'latency rationale cites the measured p95');
  assert.ok(thresholds.rationale.latency.includes(Math.round(bm.costLatency.totalMs) + ' ms'), 'latency rationale cites the measured total');
  assert.ok(thresholds.rationale.answerCorrectRate.startsWith('measured ' + bm.answer.correct + '/' + bm.answer.total), 'answer rationale cites the measured count');
  assert.ok(thresholds.rationale.temporal.includes(Math.round(bm.temporal.p95MidpointErrorMs) + ' ms'), 'temporal rationale cites the measured p95');
  assert.ok(thresholds.rationale.evidencePrecisionRecall.includes((bm.evidence.matchedPredictedTotal) + '/' + bm.evidence.predictedTotal), 'evidence rationale cites the measured counts');
  assert.equal(thresholds.recordedBaseline.p95LatencyMs, bm.costLatency.p95Ms);
  assert.equal(thresholds.recordedBaseline.totalLatencyMs, bm.costLatency.totalMs);
  assert.equal(thresholds.recordedBaseline.medianMidpointErrorMs, bm.temporal.medianMidpointErrorMs);
});
