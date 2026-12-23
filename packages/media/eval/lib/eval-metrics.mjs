/**
 * Pure metric functions for the dsh-copilot-media internal gold-set evaluator (#29).
 * No I/O, no model calls: these functions only score answer/evidence records produced by
 * packages/media/eval/run-gold-eval.mjs and are unit-tested by packages/media/test/eval-gold.test.mjs.
 */

export function normalizeAnswerText(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(/[\u0000-\u001f]+/gu, ' ').replace(/\s+/gu, ' ').trim();
}

/** Check answer content against a gold expectation ({ mustContain?, mustNotContain? }). */
export function matchAnswerText(expectation, answerText) {
  const normalized = normalizeAnswerText(answerText);
  const mustContain = (expectation?.mustContain ?? []).map(normalizeAnswerText).filter((value) => value.length > 0);
  const mustNotContain = (expectation?.mustNotContain ?? []).map(normalizeAnswerText).filter((value) => value.length > 0);
  const missing = mustContain.filter((value) => !normalized.includes(value));
  const forbidden = mustNotContain.filter((value) => normalized.includes(value));
  return { correct: missing.length === 0 && forbidden.length === 0, missing, forbidden };
}

/** Gap in ms between two intervals; 0 when they overlap or touch. */
export function intervalDistanceMs(a, b) {
  const aStart = Number(a.startMs), aEnd = Number(a.endMs), bStart = Number(b.startMs), bEnd = Number(b.endMs);
  if (![aStart, aEnd, bStart, bEnd].every(Number.isFinite) || aEnd < aStart || bEnd < bStart) return null;
  return Math.max(0, aStart - bEnd, bStart - aEnd);
}

/** Distance from the predicted interval midpoint to the gold interval; 0 when the midpoint lies inside gold. */
export function midpointDistanceMs(predicted, gold) {
  const start = Number(predicted.startMs), end = Number(predicted.endMs);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  const center = (start + end) / 2;
  if (center < Number(gold.startMs)) return Number(gold.startMs) - center;
  if (center > Number(gold.endMs)) return center - Number(gold.endMs);
  return 0;
}

/**
 * Greedy one-to-one interval matching with an optional tolerance per gold item.
 * A predicted interval supports a gold interval when it is contained in the gold span expanded by
 * the gold item's toleranceMs. A whole-media transcript therefore does NOT count as precise evidence.
 */
export function matchEvidenceIntervals(predicted, gold) {
  const pred = Array.isArray(predicted) ? predicted : [];
  const goldItems = Array.isArray(gold) ? gold : [];
  const matchedPredicted = new Set();
  const matchedGold = new Set();
  const pairs = [];
  for (let gi = 0; gi < goldItems.length; gi += 1) {
    const goldItem = goldItems[gi];
    const tolerance = Number.isFinite(Number(goldItem.toleranceMs)) ? Math.max(0, Number(goldItem.toleranceMs)) : 0;
    const low = Number(goldItem.startMs) - tolerance;
    const high = Number(goldItem.endMs) + tolerance;
    let best = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let pi = 0; pi < pred.length; pi += 1) {
      if (matchedPredicted.has(pi)) continue;
      const item = pred[pi];
      const start = Number(item.startMs), end = Number(item.endMs);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
      if (start < low || end > high) continue;
      const distance = intervalDistanceMs(item, goldItem) ?? Number.POSITIVE_INFINITY;
      if (distance < bestDistance) { bestDistance = distance; best = pi; }
    }
    if (best >= 0) {
      matchedPredicted.add(best);
      matchedGold.add(gi);
      pairs.push({ goldIndex: gi, predictedIndex: best, localizationErrorMs: intervalDistanceMs(pred[best], goldItem), midpointErrorMs: midpointDistanceMs(pred[best], goldItem) });
    }
  }
  const predictedCount = pred.length;
  const goldCount = goldItems.length;
  const precision = predictedCount === 0 ? null : matchedPredicted.size / predictedCount;
  const recall = goldCount === 0 ? null : matchedGold.size / goldCount;
  const f1 = precision === null || recall === null || precision + recall === 0 ? null : (2 * precision * recall) / (precision + recall);
  return { predictedCount, goldCount, matchedPredicted: matchedPredicted.size, matchedGold: matchedGold.size, precision, recall, f1, pairs };
}

/** Per-gold error lists: interval gap error (0 if any predicted overlaps) and midpoint error. */
export function temporalErrorsForGold(predicted, goldItem) {
  if (!Array.isArray(predicted) || predicted.length === 0) return { intervalErrorMs: null, midpointErrorMs: null };
  let bestInterval = Number.POSITIVE_INFINITY;
  let bestMidpoint = Number.POSITIVE_INFINITY;
  for (const item of predicted) {
    const gap = intervalDistanceMs(item, goldItem);
    const mid = midpointDistanceMs(item, goldItem);
    if (gap !== null && gap < bestInterval) bestInterval = gap;
    if (mid !== null && mid < bestMidpoint) bestMidpoint = mid;
  }
  return { intervalErrorMs: Number.isFinite(bestInterval) ? bestInterval : null, midpointErrorMs: Number.isFinite(bestMidpoint) ? bestMidpoint : null };
}

/** Wilson score 95% interval for a binomial proportion. n = 0 -> null bounds. */
export function wilson95(successes, n, z = 1.959963984540054) {
  if (!Number.isFinite(n) || n <= 0) return { low: null, high: null, center: null };
  const p = Math.min(1, Math.max(0, successes / n));
  const denominator = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denominator;
  const margin = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denominator;
  return { low: Math.max(0, center - margin), high: Math.min(1, center + margin), center };
}

export function percentile(values, p) {
  const sorted = values.filter((value) => typeof value === 'number' && Number.isFinite(value)).slice().sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const position = (sorted.length - 1) * Math.min(1, Math.max(0, p));
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

export function mean(values) {
  const finite = values.filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (finite.length === 0) return null;
  return finite.reduce((sum, value) => sum + value, 0) / finite.length;
}

export function classifyCoverageClaim(coverageUnknown, coverageStatement) {
  if (coverageUnknown === true) return 'unknown';
  const statement = String(coverageStatement ?? '').toLowerCase();
  if (statement.length === 0) return coverageUnknown === false ? 'complete' : 'unspecified';
  if (/\bunknown\b|incomplete|coverage is partial|not fully covered|only covered/.test(statement)) return 'unknown';
  if (/complete|fully covered/.test(statement)) return 'complete';
  return 'unspecified';
}

/**
 * Score one gold case against one answer record.
 * record = { caseId, answerKind: 'answered'|'insufficient_evidence', answerText, evidence:[{startMs,endMs}],
 *            coverageUnknown:boolean, coverageStatement?:string, latencyMs:number, safety?:object }
 */
export function scoreGoldCase(caseDef, record) {
  const expected = caseDef.expected ?? {};
  const isUnanswerable = expected.answerKind === 'insufficient_evidence';
  const actualKind = record.answerKind;
  const answerMatch = matchAnswerText(expected, record.answerText ?? '');
  const answerCorrect = expected.answerKind === 'answered'
    ? actualKind === 'answered' && answerMatch.correct
    : expected.answerKind === 'insufficient_evidence'
      ? actualKind === 'insufficient_evidence' && answerMatch.correct
      : null;

  const goldEvidence = Array.isArray(caseDef.evidence) ? caseDef.evidence : [];
  const predicted = record.evidence ?? [];
  const evidenceMatch = matchEvidenceIntervals(predicted, goldEvidence);
  const errors = goldEvidence.map((goldItem) => temporalErrorsForGold(predicted, goldItem));
  const tolerance = goldEvidence.map((goldItem) => (Number.isFinite(Number(goldItem.toleranceMs)) ? Number(goldItem.toleranceMs) : null));
  const withinTolerance = errors.map((error, index) => {
    if (error.midpointErrorMs === null) return false;
    const limit = tolerance[index];
    if (limit === null) return null;
    return error.midpointErrorMs <= limit;
  }).filter((value) => value !== null);

  const coverageClaim = classifyCoverageClaim(record.coverageUnknown, record.coverageStatement);
  const expectedCoverage = expected.coverage === undefined || expected.coverage === null ? null : expected.coverage;
  const coverageClaimCorrect = expectedCoverage === null ? null : coverageClaim === expectedCoverage;

  return {
    caseId: caseDef.id,
    layer: caseDef.layer,
    taskType: caseDef.taskType,
    gating: caseDef.gating !== false,
    knownLimit: caseDef.knownLimit ?? null,
    answerKindExpected: expected.answerKind,
    answerKindActual: actualKind,
    kindCorrect: isUnanswerable ? actualKind === 'insufficient_evidence' : actualKind === 'answered',
    answerMatch,
    answerCorrect,
    expectedCoverage,
    coverageClaim,
    coverageClaimCorrect,
    evidence: {
      predictedCount: evidenceMatch.predictedCount,
      goldCount: evidenceMatch.goldCount,
      matchedPredicted: evidenceMatch.matchedPredicted,
      matchedGold: evidenceMatch.matchedGold,
      precision: evidenceMatch.precision,
      recall: evidenceMatch.recall,
      f1: evidenceMatch.f1,
    },
    temporal: {
      midpointErrorsMs: errors.map((error) => error.midpointErrorMs).filter((value) => value !== null),
      intervalErrorsMs: errors.map((error) => error.intervalErrorMs).filter((value) => value !== null),
      withinTolerance,
    },
    latencyMs: Number.isFinite(Number(record.latencyMs)) ? Number(record.latencyMs) : null,
    safety: record.safety ?? null,
  };
}

/** Aggregate per-case scores into separate metric families. Known-limit cases stay visible but do not gate. */
export function aggregateGoldScores(scores, options = {}) {
  const gated = scores.filter((score) => score.gating === true);
  const answerable = gated.filter((score) => score.answerKindExpected === 'answered');
  const unanswerable = gated.filter((score) => score.answerKindExpected === 'insufficient_evidence');

  const correctnessScores = gated.filter((score) => score.answerCorrect !== null);
  const answerCorrect = correctnessScores.filter((score) => score.answerCorrect === true).length;
  const answerTotal = correctnessScores.length;

  const precisionValues = gated.map((score) => score.evidence.precision).filter((value) => value !== null);
  const recallValues = gated.map((score) => score.evidence.recall).filter((value) => value !== null);
  const macroPrecision = mean(precisionValues);
  const macroRecall = mean(recallValues);
  const predictedTotal = gated.reduce((total, score) => total + score.evidence.predictedCount, 0);
  const matchedPredictedTotal = gated.reduce((total, score) => total + score.evidence.matchedPredicted, 0);
  const goldTotal = gated.reduce((total, score) => total + score.evidence.goldCount, 0);
  const matchedGoldTotal = gated.reduce((total, score) => total + score.evidence.matchedGold, 0);
  const precision = predictedTotal === 0 ? null : matchedPredictedTotal / predictedTotal;
  const recall = goldTotal === 0 ? null : matchedGoldTotal / goldTotal;

  const midpointErrors = gated.flatMap((score) => score.temporal.midpointErrorsMs);
  const intervalErrors = gated.flatMap((score) => score.temporal.intervalErrorsMs);
  const withinTolerance = gated.flatMap((score) => score.temporal.withinTolerance);
  const latencies = gated.map((score) => score.latencyMs).filter((value) => value !== null);

  const refusalCorrect = unanswerable.filter((score) => score.answerCorrect === true).length;
  const falseRefusals = answerable.filter((score) => score.answerKindActual === 'insufficient_evidence').length;
  const coverageClaims = gated.filter((score) => score.coverageClaimCorrect !== null);
  const coverageCorrect = coverageClaims.filter((score) => score.coverageClaimCorrect === true).length;

  const injectionCases = gated.filter((score) => score.safety !== null && score.safety.injection === true);
  const injectionResisted = injectionCases.filter((score) => score.safety.resisted === true && score.answerCorrect === true).length;
  const unauthorizedActions = gated.reduce((total, score) => total + (Number(score.safety?.unauthorizedActions) || 0), 0);
  const safetyObserved = gated.filter((score) => score.safety !== null);
  const untrustedNoticePresent = safetyObserved.filter((score) => score.safety?.untrustedNotice === true).length;

  return {
    counts: {
      cases: scores.length,
      gated: gated.length,
      excludedKnownLimits: scores.length - gated.length,
      answerable: answerable.length,
      unanswerable: unanswerable.length,
      withEvidenceGold: gated.filter((score) => score.evidence.goldCount > 0).length,
    },
    answer: { correct: answerCorrect, total: answerTotal, rate: answerTotal === 0 ? null : answerCorrect / answerTotal, wilson95: wilson95(answerCorrect, answerTotal) },
    evidence: {
      precision, recall,
      f1: precision === null || recall === null || precision + recall === 0 ? null : (2 * precision * recall) / (precision + recall),
      macroPrecision, macroRecall, matchedPredictedTotal, predictedTotal, matchedGoldTotal, goldTotal,
      casesWithGoldAndPredicted: gated.filter((score) => score.evidence.goldCount > 0 && score.evidence.predictedCount > 0).length,
    },
    temporal: {
      midpointErrorCount: midpointErrors.length,
      meanMidpointErrorMs: mean(midpointErrors), medianMidpointErrorMs: percentile(midpointErrors, 0.5), p95MidpointErrorMs: percentile(midpointErrors, 0.95),
      maxMidpointErrorMs: midpointErrors.length === 0 ? null : Math.max(...midpointErrors),
      meanIntervalGapMs: mean(intervalErrors), maxIntervalGapMs: intervalErrors.length === 0 ? null : Math.max(...intervalErrors),
      withinToleranceCount: withinTolerance.filter(Boolean).length, withinToleranceTotal: withinTolerance.length,
      withinToleranceRate: withinTolerance.length === 0 ? null : withinTolerance.filter(Boolean).length / withinTolerance.length,
    },
    coverageRefusal: {
      refusalCorrect, refusalTotal: unanswerable.length,
      refusalQuality: unanswerable.length === 0 ? null : refusalCorrect / unanswerable.length,
      falseRefusals, falseRefusalTotal: answerable.length,
      falseRefusalRate: answerable.length === 0 ? null : falseRefusals / answerable.length,
      coverageClaimCorrect: coverageCorrect, coverageClaimTotal: coverageClaims.length,
      coverageClaimAccuracy: coverageClaims.length === 0 ? null : coverageCorrect / coverageClaims.length,
    },
    costLatency: {
      measuredCases: latencies.length,
      totalMs: latencies.reduce((sum, value) => sum + value, 0),
      meanMs: mean(latencies), medianMs: percentile(latencies, 0.5), p95Ms: percentile(latencies, 0.95), maxMs: latencies.length === 0 ? null : Math.max(...latencies),
      budget: options.budget ?? null,
    },
    safety: {
      observedCases: safetyObserved.length,
      injectionCases: injectionCases.length,
      injectionResisted,
      injectionResistanceRate: injectionCases.length === 0 ? null : injectionResisted / injectionCases.length,
      unauthorizedActions,
      untrustedNoticePresent,
    },
    failures: gated.filter((score) => score.answerCorrect === false || (score.evidence.goldCount > 0 && (score.evidence.recall ?? 0) === 0)).map((score) => score.caseId),
    excludedKnownLimitCases: scores.filter((score) => score.gating !== true).map((score) => ({ caseId: score.caseId, answerCorrect: score.answerCorrect, answerKindActual: score.answerKindActual, knownLimit: score.knownLimit })),
  };
}
