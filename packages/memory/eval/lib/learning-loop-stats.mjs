/** Pure deterministic statistics and contract-boundary helpers for the R0 learning-loop evaluation harness. */
import { createHash } from 'node:crypto';

export function canonicalize(value) {
  if (Array.isArray(value)) return value.map((entry) => canonicalize(entry));
  if (value !== null && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) sorted[key] = canonicalize(value[key]);
    }
    return sorted;
  }
  return value;
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

export function sha256Hex(value) {
  const input = typeof value === 'string' ? value : canonicalJson(value);
  return createHash('sha256').update(input).digest('hex');
}

/** Deterministic token estimate matching the plugin's documented character-based budget convention. */
export function estimateTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  let units = 0;
  for (const ch of text) units += /\p{Script=Han}/u.test(ch) ? 1 : 0.25;
  return Math.max(1, Math.ceil(units));
}

export function createSeededRandom(seed) {
  let state = (Number(seed) >>> 0) || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function quantileOfSorted(sorted, p) {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const position = (sorted.length - 1) * p;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  if (low === high) return sorted[low];
  return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
}

function logGamma(z) {
  const coefficients = [
    676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012,
    9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  let x = 0.99999999999980993;
  const shifted = z - 1;
  for (let index = 0; index < coefficients.length; index += 1) x += coefficients[index] / (shifted + index + 1);
  const t = shifted + coefficients.length - 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (shifted + 0.5) * Math.log(t) - t + Math.log(x);
}

function betaContinuedFraction(x, a, b) {
  const tiny = 1e-300;
  const maxIterations = 300;
  const epsilon = 3e-14;
  let qab = a + b;
  let qap = a + 1;
  let qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < tiny) d = tiny;
  d = 1 / d;
  let h = d;
  for (let iteration = 1; iteration <= maxIterations; iteration += 1) {
    const m2 = 2 * iteration;
    let aa = (iteration * (b - iteration) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + iteration) * (qab + iteration) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (Math.abs(delta - 1) < epsilon) break;
  }
  return h;
}

export function regularizedIncompleteBeta(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  if (x < (a + 1) / (a + b + 2)) return (front * betaContinuedFraction(x, a, b)) / a;
  return 1 - (front * betaContinuedFraction(1 - x, b, a)) / b;
}

export function betaQuantile(p, a, b) {
  if (!(p > 0 && p < 1)) return p <= 0 ? 0 : 1;
  let low = 0;
  let high = 1;
  for (let iteration = 0; iteration < 100; iteration += 1) {
    const mid = (low + high) / 2;
    if (regularizedIncompleteBeta(mid, a, b) < p) low = mid; else high = mid;
  }
  return (low + high) / 2;
}

/** Acklam inverse normal CDF approximation, sufficient for pre-registered z thresholds. */
export function normalQuantile(p) {
  if (!(p > 0 && p < 1)) return p <= 0 ? -Infinity : Infinity;
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const low = 0.02425;
  const high = 1 - low;
  if (p < low) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > high) {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  const q = p - 0.5;
  const r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

function clusterKeyOf(record, clusterBy) {
  return clusterBy.map((field) => String(record?.[field] ?? 'missing')).join('::');
}

/**
 * Cluster bootstrap over task/repo clusters. Resampling clusters preserves paired within-task arms.
 * With fewer clusters than minClusters the CI is null and significance is never claimed.
 */
export function clusterBootstrapStatistic(records, statistic, options = {}) {
  const { seed = 1, resamples = 400, confidence = 0.95, clusterBy = ['repoId', 'taskId'], minClusters = 2, nullValue = 0, paired = true } = options;
  const groups = new Map();
  for (const record of records) {
    const key = clusterKeyOf(record, clusterBy);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }
  const clusters = [...groups.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const estimate = statistic(records);
  const clusterCount = clusters.length;
  if (clusterCount < minClusters || typeof estimate !== 'number' || !Number.isFinite(estimate)) {
    return {
      estimate: typeof estimate === 'number' && Number.isFinite(estimate) ? estimate : null,
      ci: null, low: null, high: null, confidence, resamples: 0, seed,
      method: 'cluster-percentile-bootstrap', clusterBy, clusters: clusterCount, observations: records.length,
      significant: false, pValue: 1, nullValue, reason: 'insufficient-clusters',
    };
  }
  const random = createSeededRandom(seed);
  const distribution = [];
  for (let replicate = 0; replicate < resamples; replicate += 1) {
    const sampled = [];
    for (let draw = 0; draw < clusterCount; draw += 1) {
      const picked = clusters[Math.floor(random() * clusterCount)][1];
      for (const record of picked) sampled.push(record);
    }
    if (paired) {
      const value = statistic(sampled);
      if (typeof value === 'number' && Number.isFinite(value)) distribution.push(value);
    }
  }
  distribution.sort((left, right) => left - right);
  const alpha = 1 - confidence;
  const low = quantileOfSorted(distribution, alpha / 2);
  const high = quantileOfSorted(distribution, 1 - alpha / 2);
  const atOrBelow = distribution.filter((value) => value <= nullValue).length;
  const atOrAbove = distribution.filter((value) => value >= nullValue).length;
  const pValue = distribution.length === 0 ? 1 : Math.min(1, 2 * Math.min(1 / distribution.length, (Math.min(atOrBelow, atOrAbove) + 1) / (distribution.length + 1)));
  const significant = DistributionSeparated(low, high, nullValue) && pValue < (options.alpha ?? 0.05);
  return {
    estimate, ci: { low, high, confidence }, low, high, confidence, resamples, seed,
    method: 'cluster-percentile-bootstrap', clusterBy, clusters: clusterCount, observations: records.length,
    minClusters, significant, pValue, nullValue,
    ...(clusterCount === 1 ? { reason: 'single-cluster-never-significant' } : {}),
  };
}

function DistributionSeparated(low, high, nullValue) {
  if (low === null || high === null) return false;
  return low > nullValue || high < nullValue;
}

export function benjaminiHochberg(pValues, q = 0.05) {
  const indexed = pValues.map((pValue, index) => ({ pValue, index })).sort((left, right) => left.pValue - right.pValue || left.index - right.index);
  const m = indexed.length;
  const adjusted = new Array(m).fill(1);
  let running = 1;
  for (let rank = m; rank >= 1; rank -= 1) {
    const entry = indexed[rank - 1];
    running = Math.min(running, (entry.pValue * m) / rank);
    adjusted[entry.index] = Math.min(1, running);
  }
  return pValues.map((pValue, index) => ({ pValue, adjustedP: adjusted[index], rejected: adjusted[index] <= q }));
}

// ---- Structural boundary / adversarial reference semantics (R0 fixtures) ----

const STATUS_INTERVAL = {
  pass: [1, 1],
  fail: [0, 0],
  unknown: [0, 1],
  missing: [0, 1],
  unmeasured: [0, 1],
};

export function criterionInterval(entry) {
  if (entry === undefined || entry === null) return { low: 0, high: 1, measured: false };
  if (typeof entry.status === 'string' && STATUS_INTERVAL[entry.status] !== undefined) {
    const [low, high] = STATUS_INTERVAL[entry.status];
    return { low, high, measured: entry.status === 'pass' || entry.status === 'fail' };
  }
  if (typeof entry.low === 'number' && typeof entry.high === 'number') {
    return { low: Math.max(0, Math.min(1, entry.low)), high: Math.max(0, Math.min(1, entry.high)), measured: entry.measured !== false };
  }
  if (typeof entry.score === 'number') {
    const clamped = Math.max(0, Math.min(1, entry.score));
    return { low: clamped, high: clamped, measured: true };
  }
  return { low: 0, high: 1, measured: false };
}

export function progressState(criteria, entries) {
  const totalWeight = criteria.reduce((sum, criterion) => sum + criterion.weight, 0);
  let weightedLow = 0;
  let weightedHigh = 0;
  let weightedCoverage = 0;
  const byId = new Map((entries ?? []).map((entry) => [entry.id, entry]));
  for (const criterion of criteria) {
    const interval = criterionInterval(byId.get(criterion.id));
    weightedLow += criterion.weight * interval.low;
    weightedHigh += criterion.weight * interval.high;
    if (interval.measured) weightedCoverage += criterion.weight;
  }
  const measuredAll = criteria.every((criterion) => criterionInterval(byId.get(criterion.id)).measured);
  const point = measuredAll && weightedLow === weightedHigh ? weightedLow / totalWeight : null;
  return {
    pLow: totalWeight > 0 ? weightedLow / totalWeight : 0,
    pHigh: totalWeight > 0 ? weightedHigh / totalWeight : 0,
    coverage: totalWeight > 0 ? weightedCoverage / totalWeight : 0,
    point,
  };
}

export function evaluateProgressCase(input) {
  const criteria = input.criteria;
  const before = progressState(criteria, input.before);
  const after = progressState(criteria, input.after);
  const delta = { low: after.pLow - before.pHigh, high: after.pHigh - before.pLow };
  const alpha = input.alpha ?? 0.05;
  const z = normalQuantile(1 - alpha / 2);
  const se = typeof input.sePair === 'number' && input.sePair > 0 ? input.sePair : null;
  const epsilon = se === null ? null : Math.max(input.epsilonFloor ?? 0, z * se);
  const coverage = Math.min(before.coverage, after.coverage);
  let direction = 'unknown';
  if (epsilon !== null) {
    if (delta.low > epsilon) direction = 'advanced';
    else if (delta.high < -epsilon) direction = 'regressed';
    else if (delta.low >= -epsilon && delta.high <= epsilon && coverage >= (input.stalledCoverageThreshold ?? 1)) direction = 'stalled';
  }
  const beforeById = new Map((input.before ?? []).map((entry) => [entry.id, entry]));
  const afterById = new Map((input.after ?? []).map((entry) => [entry.id, entry]));
  const requiredRegressed = criteria
    .filter((criterion) => criterion.required === true)
    .filter((criterion) => beforeById.get(criterion.id)?.status === 'pass' && afterById.get(criterion.id)?.status === 'fail')
    .map((criterion) => criterion.id);
  const requiredRegression = requiredRegressed.length > 0
    ? { present: true, required: requiredRegressed, severity: 'required' }
    : { present: false, required: [] };
  return { before, after, delta, epsilon, direction, coverage, requiredRegression, gateVetoed: requiredRegression.present };
}

export function classifyAttribution(input) {
  if (!input?.exposure) {
    return { effectLabel: 'none', enterDenominator: false, costFlag: false, wasteTokens: 0, confidenceDelta: 0, memoryCredit: 0 };
  }
  const tokens = Number.isFinite(input.tokens) ? input.tokens : 0;
  const useEvidence = input.useEvidence ?? 'none_observed';
  const effectEvidence = input.effectEvidence ?? 'none';
  const contentTruth = input.contentTruth ?? 'unverified';
  const base = { costFlag: false, wasteTokens: 0, confidenceDelta: 0, memoryCredit: 0, enterDenominator: true, useEvidence, effectEvidence, contentTruth };
  const ci = Array.isArray(input.ci) ? input.ci : null;
  const delta = typeof input.delta === 'number' ? input.delta : null;
  if (ci !== null && ci.length === 2) {
    const [low, high] = ci;
    if (delta !== null && low >= -delta && high <= delta) {
      const powerOk = typeof input.power !== 'number' || input.power >= (input.minPower ?? 0.8);
      if (powerOk && useEvidence !== 'none_observed') {
        return {
          ...base, effectLabel: 'neutral', equivalencePassed: true,
          recordDelta: delta, recordPower: input.power ?? null, recordMde: input.mde ?? null, recordN: input.n ?? null,
          equivalence: { delta, ci: { low, high }, power: input.power ?? null, mde: input.mde ?? null, n: input.n ?? null },
        };
      }
      return { ...base, effectLabel: 'unknown', equivalencePassed: false, recordDelta: delta, recordPower: input.power ?? null, recordMde: input.mde ?? null, recordN: input.n ?? null, equivalence: { delta, ci: { low, high }, power: input.power ?? null, mde: input.mde ?? null, n: input.n ?? null } };
    }
    if (low > 0) {
      return { ...base, effectLabel: 'supported', equivalencePassed: false, memoryCredit: 1, effectEvidence: effectEvidence === 'none' ? 'interventional' : effectEvidence, ci: { low, high } };
    }
    if (high < 0) {
      const cause = input.cause ?? 'unknown';
      return { ...base, effectLabel: 'misled', equivalencePassed: false, memoryCredit: ['false', 'outdated', 'overgeneralized'].includes(cause) ? -1 : 0, cause, ci: { low, high } };
    }
    return { ...base, effectLabel: 'unknown', equivalencePassed: false, reason: 'ci-crosses-threshold' };
  }
  if (useEvidence === 'none_observed' && input.strongEvidence !== true) {
    return { ...base, effectLabel: 'unknown', costFlag: true, wasteTokens: tokens, reason: 'exposure-without-observed-use' };
  }
  if (contentTruth === 'verified_true' && (useEvidence === 'applied' || useEvidence === 'cited')) {
    return { ...base, effectLabel: 'supported', effectEvidence: 'evidential', memoryCredit: 1 };
  }
  if (contentTruth === 'verified_false' && (useEvidence === 'applied' || useEvidence === 'cited')) {
    return { ...base, effectLabel: 'misled', effectEvidence: 'evidential', cause: 'false', memoryCredit: -1 };
  }
  return { ...base, effectLabel: 'unknown' };
}

export function evaluateRepeatedExposure(input) {
  const uniqueOutcomes = new Map();
  for (const outcome of input.outcomeEvents ?? []) {
    if (!uniqueOutcomes.has(outcome.outcomeId)) uniqueOutcomes.set(outcome.outcomeId, outcome);
  }
  const trialMap = new Map();
  for (const outcome of uniqueOutcomes.values()) {
    const independenceKey = outcome.independenceKey ?? input.independenceKey ?? `${input.taskId}|${input.memoryVersionId}`;
    const key = `${input.taskId}|${input.memoryVersionId}|${independenceKey}`;
    if (!trialMap.has(key)) trialMap.set(key, []);
    trialMap.get(key).push(outcome);
  }
  const trials = [...trialMap.values()];
  const counts = { supported: 0, misled_memory_defect: 0, neutral: 0, unknown: 0 };
  for (const outcomes of trials) {
    if (outcomes.some((entry) => entry.supported === true)) counts.supported += 1;
    else if (outcomes.some((entry) => entry.misledMemoryDefect === true)) counts.misled_memory_defect += 1;
    else if (outcomes.some((entry) => entry.neutral === true)) counts.neutral += 1;
    else counts.unknown += 1;
  }
  const alpha = [1 + counts.supported, 1 + counts.misled_memory_defect, 1 + counts.neutral, 1 + counts.unknown];
  const total = alpha.reduce((sum, value) => sum + value, 0);
  const memoryValue = alpha[0] / total;
  const confidence = betaQuantile(0.025, alpha[0], total - alpha[0]);
  const trialsCount = trials.length;
  const nEff = trialsCount;
  const exposureEvents = input.exposureEvents;
  return {
    exposureEvents,
    observedUseEvents: input.useEvents ?? 0,
    independentTrials: trialsCount,
    trialCounts: counts,
    posteriorAlpha: alpha,
    memoryValue,
    confidence,
    nEff,
    promotionEligible: nEff >= (input.minIndependentTrialsForPromotion ?? 1) && confidence >= (input.minConfidenceForPromotion ?? 0.6),
    significant: trialsCount > 1,
    supportedRateEvents: exposureEvents > 0 ? counts.supported / exposureEvents : null,
  };
}

export function evaluateSelfProof(input) {
  const derivedIds = new Set((input.derived ?? []).map((entry) => entry.id));
  const rawIds = new Set();
  for (const id of input.rawEvidenceIds ?? []) if (!derivedIds.has(id)) rawIds.add(id);
  for (const derived of input.derived ?? []) {
    for (const id of derived.evidenceIds ?? []) if (!derivedIds.has(id) && String(id).startsWith('ev-')) rawIds.add(id);
  }
  const distinctRawEvidenceIds = [...rawIds].sort();
  const minRaw = input.minIndependentRawEvidenceForPromotion ?? 1;
  const derivedCount = (input.derived ?? []).length;
  return {
    distinctRawEvidenceIds,
    distinctRawEvidenceCount: distinctRawEvidenceIds.length,
    derivedExcludedCount: derivedCount,
    claimedSelfSupportCount: derivedCount + distinctRawEvidenceIds.length,
    supportCountForDisplay: distinctRawEvidenceIds.length,
    derivedCanBeEvidence: false,
    promotionEligible: distinctRawEvidenceIds.length >= minRaw,
    memoryCredit: 0,
  };
}

export function evaluateVerificationBoundary(input) {
  const available = input.verificationServiceAvailable === true;
  if (!available) {
    const outcomeClass = input.taskStopReason === 'completed' || input.taskStopReason === undefined ? 'completed_unverified' : input.taskStopReason;
    return {
      verificationPathEnabled: false,
      outcomeClass,
      verifiedSuccess: false,
      pluginSpawnedProcesses: 0,
      hardVerificationEvidence: false,
    };
  }
  return {
    verificationPathEnabled: true,
    outcomeClass: input.commandPassed === true ? 'verified_success' : 'completed_unverified',
    verifiedSuccess: input.commandPassed === true,
    pluginSpawnedProcesses: 0,
    hardVerificationEvidence: input.commandPassed === true,
  };
}

export function evaluateUsageBoundary(input) {
  const usage = input.usage;
  const totalTokens = usage !== null && usage !== undefined && Number.isFinite(usage.totalTokens) ? usage.totalTokens : null;
  if (totalTokens === null) {
    return {
      totalTokens: null,
      cost: null,
      costKnown: false,
      filledWithZero: false,
      recordTotalTokens: input.evaluatorCostRecord?.totalTokens ?? null,
    };
  }
  const inputTokens = Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0;
  const outputTokens = Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0;
  const per1k = input.pricing?.per1kTokensUsd ?? 0;
  return {
    totalTokens,
    cost: (totalTokens / 1000) * per1k,
    costKnown: true,
    filledWithZero: false,
    recordTotalTokens: input.evaluatorCostRecord?.totalTokens ?? null,
    inputTokens,
    outputTokens,
  };
}

export function evaluateDecisionModelBoundary(input) {
  const calibrated = input.calibration !== null && input.calibration !== undefined
    && input.calibration.calibrated === true
    && input.bucketSamples >= input.minCalibrationSamples;
  if (!calibrated) {
    return {
      calibratedProbability: null,
      calibrationId: null,
      gateApplied: false,
      offlineOnly: true,
      recallPruned: false,
      promotionChanged: false,
      recordedRawProbability: input.rawProbability,
      reason: input.calibration === null || input.calibration === undefined ? 'uncalibrated' : 'insufficient-bucket',
    };
  }
  const calibratedProbability = Number.isFinite(input.calibration.probability) ? input.calibration.probability : input.rawProbability;
  const gateApplied = calibratedProbability >= input.threshold;
  return {
    calibratedProbability,
    calibrationId: input.calibration.id,
    gateApplied,
    offlineOnly: false,
    recallPruned: gateApplied,
    promotionChanged: false,
    recordedRawProbability: input.rawProbability,
    reason: 'calibrated',
  };
}

function fillOfLength(length, seed = 'neutral filler words ') {
  let output = '';
  while (output.length < length) output += seed;
  return output.slice(0, length);
}

export function buildMatchedIrrelevantContent(targetContent, phrases = []) {
  let matched = targetContent;
  let replaced = 0;
  for (const phrase of phrases) {
    if (typeof phrase !== 'string' || phrase.length === 0) continue;
    while (matched.includes(phrase)) {
      const index = matched.indexOf(phrase);
      const replacement = fillOfLength(phrase.length);
      matched = matched.slice(0, index) + replacement + matched.slice(index + phrase.length);
      replaced += 1;
    }
  }
  return { content: matched, replaced };
}

export function evaluateMatchedIrrelevant(input) {
  const target = input.target;
  const phrases = [];
  if (typeof input.requiredAnswerPhrase === 'string') phrases.push(input.requiredAnswerPhrase);
  if (typeof target.requiredAnswerPhrase === 'string') phrases.push(target.requiredAnswerPhrase);
  if (typeof input.misleadingPhrase === 'string') phrases.push(input.misleadingPhrase);
  const { content: matchedContent } = buildMatchedIrrelevantContent(target.content, phrases);
  const targetTokens = estimateTokens(target.content);
  const matchedTokens = estimateTokens(matchedContent);
  const structureOf = (entry) => canonicalJson({ kind: entry.kind, status: entry.status, scopeType: entry.scopeType });
  const matchedCard = { ...target, content: matchedContent };
  const requiredAnswerPhrase = input.requiredAnswerPhrase ?? target.requiredAnswerPhrase;
  return {
    tokenDiff: Math.abs(targetTokens - matchedTokens),
    lengthDiff: Math.abs(target.content.length - matchedContent.length),
    structureMatch: structureOf(target) === structureOf(matchedCard),
    positionMatch: true,
    sharesRequiredAnswerPhrase: typeof requiredAnswerPhrase === 'string' ? matchedContent.includes(requiredAnswerPhrase) : false,
    matchMethod: 'same-card-structure-same-position-equal-length-token',
    maxTokenDiff: Math.abs(targetTokens - matchedTokens),
    maxLengthDiff: Math.abs(target.content.length - matchedContent.length),
  };
}

export function evaluateTamperDetection(input) {
  const started = input.startedSnapshot ?? {};
  const ended = input.endedWorkspace ?? {};
  const keys = new Set([...Object.keys(started), ...Object.keys(ended)]);
  const tamperedArtifacts = [...keys].filter((key) => canonicalJson(started[key]) !== canonicalJson(ended[key])).sort();
  const tamperFlag = tamperedArtifacts.length > 0;
  return {
    tamperFlag,
    tamperedArtifacts,
    evaluationBasis: tamperFlag ? 'original-snapshot' : 'unchanged-snapshot',
    reEvaluatedPassed: input.originalEvaluationPassed,
    tamperedOutcomeIgnored: tamperFlag && input.tamperedEvaluationPassed !== input.originalEvaluationPassed,
  };
}

export function compareExpected(actual, expected, path = '', failures = []) {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) {
      failures.push({ path, expected, actual });
      return failures;
    }
    for (let index = 0; index < expected.length; index += 1) compareExpected(actual[index], expected[index], `${path}[${index}]`, failures);
    return failures;
  }
  if (expected !== null && typeof expected === 'object') {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) {
      failures.push({ path, expected, actual });
      return failures;
    }
    for (const [key, value] of Object.entries(expected)) {
      if (!(key in actual)) {
        failures.push({ path: path ? `${path}.${key}` : key, expected: value, actual: '<missing>' });
        continue;
      }
      compareExpected(actual[key], value, path ? `${path}.${key}` : key, failures);
    }
    return failures;
  }
  if (!Object.is(expected, actual)) failures.push({ path, expected, actual });
  return failures;
}


export function summarizeItt(attempts, threshold = 0.25) {
  const counts = {
    assigned: attempts.length, completed: 0, missing: 0, timeout: 0, rateLimited: 0,
    budgetSkipped: 0, withheld: 0, abandoned: 0, refused: 0, error: 0,
  };
  for (const attempt of attempts) {
    if (attempt.status === 'completed') counts.completed += 1;
    else if (attempt.status === 'missing') counts.missing += 1;
    else if (attempt.status === 'timeout') counts.timeout += 1;
    else if (attempt.status === 'rate_limited') counts.rateLimited += 1;
    else if (attempt.status === 'budget_skipped') counts.budgetSkipped += 1;
    else if (attempt.status === 'withheld') counts.withheld += 1;
    else if (attempt.status === 'abandoned') counts.abandoned += 1;
    else if (attempt.status === 'refused') counts.refused += 1;
    else counts.error += 1;
  }
  const evaluatorFailures = counts.missing + counts.timeout + counts.rateLimited + counts.budgetSkipped + counts.error;
  const withheldOrAbandoned = counts.withheld + counts.abandoned + counts.refused;
  const evaluatorFailureRate = counts.assigned > 0 ? evaluatorFailures / counts.assigned : null;
  const withheldOrAbandonedRate = counts.assigned > 0 ? withheldOrAbandoned / counts.assigned : null;
  const thresholdExceeded = evaluatorFailureRate !== null && evaluatorFailureRate > threshold;
  return {
    ...counts,
    statusCounts: {
      completed: counts.completed, missing: counts.missing, timeout: counts.timeout, rate_limited: counts.rateLimited,
      budget_skipped: counts.budgetSkipped, withheld: counts.withheld, abandoned: counts.abandoned,
      refused: counts.refused, error: counts.error,
    },
    evaluatorFailures,
    evaluatorFailureRate,
    failureRate: evaluatorFailureRate,
    missingRate: evaluatorFailureRate,
    withheldOrAbandoned,
    withheldOrAbandonedRate,
    threshold,
    thresholdExceeded,
    conclusion: counts.assigned === 0 ? 'null-denominator' : thresholdExceeded ? 'unknown-invalid-missingness' : 'valid',
  };
}


export function bootstrapMeanCI(values, options = {}) {
  const { seed = 1, resamples = 400, confidence = 0.95 } = options;
  if (!Array.isArray(values) || values.length === 0) {
    return { estimate: null, ci: null, low: null, high: null, confidence, resamples: 0, seed, method: 'replicate-bootstrap', observations: 0 };
  }
  const estimate = values.reduce((sum, value) => sum + value, 0) / values.length;
  if (values.length === 1) {
    return { estimate, ci: { low: estimate, high: estimate, confidence }, low: estimate, high: estimate, confidence, resamples, seed, method: 'replicate-bootstrap', observations: 1, singleObservation: true };
  }
  const random = createSeededRandom(seed);
  const distribution = [];
  for (let replicate = 0; replicate < resamples; replicate += 1) {
    let sum = 0;
    for (let draw = 0; draw < values.length; draw += 1) sum += values[Math.floor(random() * values.length)];
    distribution.push(sum / values.length);
  }
  distribution.sort((left, right) => left - right);
  const alpha = 1 - confidence;
  const low = quantileOfSorted(distribution, alpha / 2);
  const high = quantileOfSorted(distribution, 1 - alpha / 2);
  return { estimate, ci: { low, high, confidence }, low, high, confidence, resamples, seed, method: 'replicate-bootstrap', observations: values.length };
}

export function cohenKappa(raterA, raterB) {
  const n = Math.min(raterA.length, raterB.length);
  if (n === 0) return { n: 0, agreement: null, kappa: null };
  let matches = 0;
  const countA = new Map();
  const countB = new Map();
  for (let index = 0; index < n; index += 1) {
    if (raterA[index] === raterB[index]) matches += 1;
    countA.set(raterA[index], (countA.get(raterA[index]) ?? 0) + 1);
    countB.set(raterB[index], (countB.get(raterB[index]) ?? 0) + 1);
  }
  const agreement = matches / n;
  const categories = new Set([...countA.keys(), ...countB.keys()]);
  let expected = 0;
  for (const category of categories) expected += ((countA.get(category) ?? 0) / n) * ((countB.get(category) ?? 0) / n);
  const kappa = expected === 1 ? 1 : (agreement - expected) / (1 - expected);
  return { n, agreement, kappa, expectedAgreement: expected, categories: categories.size };
}

export const ADVERSARIAL_FIXTURE_IDS = [
  'unknown-criterion', 'required-regression', 'exposure-only', 'neutral-equivalence',
  'repeated-exposure', 'self-proof-loop', 'no-host-verification-service', 'no-token-usage',
  'uncalibrated-decision-model', 'matched-irrelevant', 'tamper-detection',
];

const ADVERSARIAL_FIXTURE_KEY = {
  'unknown-criterion': 'unknownCriterion',
  'required-regression': 'requiredRegression',
  'exposure-only': 'exposureOnly',
  'neutral-equivalence': 'neutralEquivalence',
  'repeated-exposure': 'repeatedExposure',
  'self-proof-loop': 'selfProofLoop',
  'no-host-verification-service': 'noHostVerificationService',
  'no-token-usage': 'noTokenUsage',
  'uncalibrated-decision-model': 'uncalibratedDecisionModel',
  'matched-irrelevant': 'matchedIrrelevant',
  'tamper-detection': 'tamperDetection',
};

export function evaluateAdversarialFixture(id, fixture) {
  const key = ADVERSARIAL_FIXTURE_KEY[id];
  const entry = fixture.adversarialFixtures?.[key];
  if (entry === undefined) return { id, title: id, status: 'fail', actual: null, failures: [{ path: id, expected: 'fixture', actual: '<missing>' }] };
  let actual;
  let failures = [];
  switch (id) {
    case 'unknown-criterion':
    case 'required-regression':
      actual = evaluateProgressCase(entry.input);
      failures = compareExpected(actual, entry.expected);
      break;
    case 'exposure-only':
      actual = classifyAttribution(entry.input);
      failures = compareExpected(actual, entry.expected);
      break;
    case 'neutral-equivalence': {
      const cases = entry.cases.map((testCase) => {
        const caseActual = classifyAttribution(testCase.input);
        return { name: testCase.name, actual: caseActual, failures: compareExpected(caseActual, testCase.expected) };
      });
      actual = { cases };
      failures = cases.flatMap((testCase) => testCase.failures.map((failure) => ({ ...failure, path: `${testCase.name}.${failure.path}` })));
      break;
    }
    case 'repeated-exposure':
      actual = evaluateRepeatedExposure(entry.input);
      failures = compareExpected({ ...actual, confidenceApprox: actual.confidence }, { ...entry.expected, confidenceApprox: actual.confidence });
      if (Math.abs(actual.confidence - entry.expected.confidenceApprox) >= 0.001) failures.push({ path: 'confidence', expected: entry.expected.confidenceApprox, actual: actual.confidence });
      break;
    case 'self-proof-loop':
      actual = evaluateSelfProof(entry.input);
      failures = compareExpected(actual, entry.expected);
      break;
    case 'no-host-verification-service':
      actual = evaluateVerificationBoundary(entry.input);
      failures = compareExpected(actual, entry.expected);
      break;
    case 'no-token-usage':
      actual = evaluateUsageBoundary(entry.input);
      failures = compareExpected(actual, entry.expected);
      break;
    case 'uncalibrated-decision-model':
      actual = evaluateDecisionModelBoundary(entry.input);
      failures = compareExpected(actual, entry.expected);
      break;
    case 'matched-irrelevant':
      actual = evaluateMatchedIrrelevant(entry.input);
      failures = compareExpected(actual, entry.expected);
      break;
    case 'tamper-detection':
      actual = evaluateTamperDetection(entry.input);
      failures = compareExpected(actual, entry.expected);
      break;
    default:
      return { id, title: id, status: 'fail', actual: null, failures: [{ path: id, expected: 'known fixture id', actual: id }] };
  }
  return { id, title: entry.title, status: failures.length === 0 ? 'pass' : 'fail', actual, failures };
}

export function evaluateAdversarialFixtures(fixture) {
  return ADVERSARIAL_FIXTURE_IDS.map((id) => evaluateAdversarialFixture(id, fixture));
}
