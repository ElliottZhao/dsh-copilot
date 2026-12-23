/** Pure proper-scoring, reliability diagnostics, clustered CI and deterministic calibrators for decision outputs. */
import type {
  DecisionClusterCI,
  DecisionObservedValue,
  DecisionPrediction,
  DecisionProperScoreName,
  DecisionQuestionType,
  DecisionReliabilityBin,
  DecisionScoreScale,
} from './decision-contracts.ts';

export interface DecisionScoringSample {
  readonly runId: string;
  readonly taskId: string | null;
  readonly clusterKey: string | null;
  readonly independenceKey: string;
  readonly independenceWeight: number;
  readonly prediction: DecisionPrediction;
  readonly observed: DecisionObservedValue;
  readonly criteria: readonly string[];
  readonly scale: DecisionScoreScale;
  readonly type: DecisionQuestionType;
}

export interface DecisionScoreMetrics {
  readonly properScore: DecisionProperScoreName | null;
  readonly properScoreValue: number | null;
  readonly baseRate: number | null;
  readonly brier: number | null;
  readonly brierSkillScore: number | null;
  readonly logLoss: number | null;
  readonly multiclassBrier: number | null;
  readonly mae: number | null;
  readonly rmse: number | null;
  readonly crps: number | null;
  readonly ordinalBrier: number | null;
  readonly intervalCoverage: number | null;
  readonly ece: number | null;
  readonly reliabilityBins: readonly DecisionReliabilityBin[];
  readonly ci: DecisionClusterCI | null;
}

const EMPTY_METRICS: DecisionScoreMetrics = {
  properScore: null, properScoreValue: null, baseRate: null, brier: null, brierSkillScore: null,
  logLoss: null, multiclassBrier: null, mae: null, rmse: null, crps: null, ordinalBrier: null,
  intervalCoverage: null, ece: null, reliabilityBins: [], ci: null,
};

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}
function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function reliabilityBins(confidences: readonly number[], outcomes: readonly number[]): { bins: DecisionReliabilityBin[]; ece: number | null } {
  if (confidences.length === 0) return { bins: [], ece: null };
  const bins: DecisionReliabilityBin[] = [];
  let ece = 0;
  for (let index = 0; index < 10; index += 1) {
    const low = index / 10;
    const high = (index + 1) / 10;
    let count = 0;
    let sumConfidence = 0;
    let sumOutcome = 0;
    for (let position = 0; position < confidences.length; position += 1) {
      const confidence = clamp(confidences[position]!, 0, 1);
      const bucket = Math.min(9, Math.floor(confidence * 10));
      if (bucket !== index) continue;
      count += 1;
      sumConfidence += confidence;
      sumOutcome += outcomes[position]!;
    }
    const meanConfidence = count === 0 ? null : sumConfidence / count;
    const observedRate = count === 0 ? null : sumOutcome / count;
    if (count > 0 && meanConfidence !== null && observedRate !== null) {
      ece += (count / confidences.length) * Math.abs(observedRate - meanConfidence);
    }
    bins.push({ low, high, count, meanConfidence, observedRate });
  }
  return { bins, ece };
}

function binaryScorePoint(pairs: readonly { p: number; y: number }[]): { brier: number; bss: number | null; baseRate: number } | null {
  if (pairs.length === 0) return null;
  const brier = pairs.reduce((sum, pair) => sum + (pair.p - pair.y) ** 2, 0) / pairs.length;
  const baseRate = pairs.reduce((sum, pair) => sum + pair.y, 0) / pairs.length;
  const baseBrier = pairs.reduce((sum, pair) => sum + (baseRate - pair.y) ** 2, 0) / pairs.length;
  return { brier, bss: baseBrier > 0 ? 1 - brier / baseBrier : null, baseRate };
}

function binaryMetrics(samples: readonly DecisionScoringSample[]): DecisionScoreMetrics {
  const pairs: { p: number; y: number }[] = [];
  for (const sample of samples) {
    const p = sample.prediction.probability;
    const observed = typeof sample.observed === 'number' ? sample.observed : sample.observed === '1' ? 1 : sample.observed === '0' ? 0 : null;
    if (!finite(p) || p < 0 || p > 1 || (observed !== 0 && observed !== 1)) continue;
    pairs.push({ p, y: observed });
  }
  const point = binaryScorePoint(pairs);
  if (point === null) return EMPTY_METRICS;
  const { bins, ece } = reliabilityBins(pairs.map((pair) => pair.p), pairs.map((pair) => pair.y));
  return {
    ...EMPTY_METRICS,
    properScore: 'brier', properScoreValue: point.brier, baseRate: point.baseRate, brier: point.brier,
    brierSkillScore: point.bss, ece, reliabilityBins: bins,
  };
}

function choiceClasses(samples: readonly DecisionScoringSample[]): string[] {
  const first = samples[0];
  if (first !== undefined && first.criteria.length >= 2) return [...first.criteria];
  const classes = new Set<string>();
  for (const sample of samples) {
    if (typeof sample.observed === 'string') classes.add(sample.observed);
    if (sample.prediction.probabilities !== null) for (const key of Object.keys(sample.prediction.probabilities)) classes.add(key);
    if (sample.prediction.choice !== null) classes.add(sample.prediction.choice);
  }
  return [...classes].sort();
}

function choiceVector(sample: DecisionScoringSample, classes: readonly string[]): number[] | null {
  const raw = sample.prediction.probabilities;
  const values: number[] = [];
  if (raw !== null) {
    let sum = 0;
    for (const label of classes) {
      const value = raw[label] ?? 0;
      if (!finite(value) || value < 0) return null;
      values.push(value);
      sum += value;
    }
    if (!(sum > 0)) return null;
    return values.map((value) => value / sum);
  }
  if (sample.prediction.choice === null) return null;
  return classes.map((label) => (label === sample.prediction.choice ? 1 : 0));
}

function multiclassScorePoint(samples: readonly DecisionScoringSample[], classes: readonly string[]): {
  brier: number;
  logLoss: number;
  bss: number | null;
  baseRate: number;
} | null {
  if (samples.length === 0 || classes.length === 0) return null;
  let brier = 0;
  let logLoss = 0;
  let valid = 0;
  const counts = new Map<string, number>();
  for (const sample of samples) {
    if (typeof sample.observed !== 'string' || !classes.includes(sample.observed)) continue;
    const vector = choiceVector(sample, classes);
    if (vector === null) continue;
    valid += 1;
    counts.set(sample.observed, (counts.get(sample.observed) ?? 0) + 1);
    for (let index = 0; index < classes.length; index += 1) {
      const expected = classes[index] === sample.observed ? 1 : 0;
      brier += (vector[index]! - expected) ** 2;
    }
    const pTrue = vector[classes.indexOf(sample.observed)]!;
    logLoss += -Math.log(Math.max(1e-15, pTrue));
  }
  if (valid === 0) return null;
  brier /= valid;
  logLoss /= valid;
  const frequencies = new Map<string, number>();
  let maxFrequency = 0;
  for (const label of classes) {
    const frequency = (counts.get(label) ?? 0) / valid;
    frequencies.set(label, frequency);
    if (frequency > maxFrequency) maxFrequency = frequency;
  }
  let baseBrier = 0;
  for (const sample of samples) {
    if (typeof sample.observed !== 'string' || !classes.includes(sample.observed)) continue;
    for (const label of classes) {
      const expected = label === sample.observed ? 1 : 0;
      baseBrier += ((frequencies.get(label) ?? 0) - expected) ** 2;
    }
  }
  baseBrier /= valid;
  return { brier, logLoss, bss: baseBrier > 0 ? 1 - brier / baseBrier : null, baseRate: maxFrequency };
}

function multiclassMetrics(samples: readonly DecisionScoringSample[]): DecisionScoreMetrics {
  const classes = choiceClasses(samples);
  const point = multiclassScorePoint(samples, classes);
  if (point === null) return EMPTY_METRICS;
  const confidences: number[] = [];
  const outcomes: number[] = [];
  const frequencies = new Map<string, number>();
  for (const sample of samples) if (typeof sample.observed === 'string') frequencies.set(sample.observed, (frequencies.get(sample.observed) ?? 0) + 1);
  for (const sample of samples) {
    if (typeof sample.observed !== 'string') continue;
    const vector = choiceVector(sample, classes);
    if (vector === null) continue;
    let bestIndex = 0;
    for (let index = 1; index < vector.length; index += 1) if (vector[index]! > vector[bestIndex]!) bestIndex = index;
    confidences.push(vector[bestIndex]!);
    outcomes.push(classes[bestIndex] === sample.observed ? 1 : 0);
  }
  const { bins, ece } = reliabilityBins(confidences, outcomes);
  let baseRate = 0;
  for (const count of frequencies.values()) baseRate = Math.max(baseRate, count / Math.max(1, samples.length));
  return {
    ...EMPTY_METRICS,
    properScore: 'log_loss', properScoreValue: point.logLoss, baseRate, brier: point.brier,
    multiclassBrier: point.brier, logLoss: point.logLoss, brierSkillScore: point.bss, ece, reliabilityBins: bins,
  };
}

function ordinalDistribution(sample: DecisionScoringSample, levels: number): number[] {
  const raw = sample.prediction.distribution;
  if (raw !== null && raw.length === levels) {
    let sum = 0;
    let valid = true;
    for (const value of raw) {
      if (!finite(value) || value < 0) { valid = false; break; }
      sum += value;
    }
    if (valid && sum > 0) return raw.map((value) => value / sum);
  }
  const score = sample.prediction.score;
  const index = finite(score) ? clamp(Math.round(score), 0, levels - 1) : 0;
  return Array.from({ length: levels }, (_entry, position) => (position === index ? 1 : 0));
}

function ordinalMetrics(samples: readonly DecisionScoringSample[]): DecisionScoreMetrics {
  const criteria = samples[0]?.criteria ?? [];
  const levels = criteria.length;
  if (levels < 2) return EMPTY_METRICS;
  const absoluteErrors: number[] = [];
  const ordinalSquares: number[] = [];
  const covered: number[] = [];
  let valid = 0;
  for (const sample of samples) {
    const score = sample.prediction.score;
    if (!finite(score)) continue;
    let observed: number;
    if (typeof sample.observed === 'number') observed = sample.observed;
    else {
      const index = criteria.indexOf(sample.observed);
      if (index < 0) continue;
      observed = index;
    }
    if (!Number.isInteger(observed) || observed < 0 || observed >= levels) continue;
    valid += 1;
    absoluteErrors.push(Math.abs(score - observed));
    const distribution = ordinalDistribution(sample, levels);
    let cumulativeForecast = 0;
    let squareSum = 0;
    for (let threshold = 0; threshold < levels - 1; threshold += 1) {
      cumulativeForecast += distribution[threshold]!;
      const cumulativeOutcome = observed <= threshold ? 1 : 0;
      squareSum += (cumulativeForecast - cumulativeOutcome) ** 2;
    }
    ordinalSquares.push(squareSum / (levels - 1));
    const interval = sample.prediction.interval;
    if (interval !== null && finite(interval.low) && finite(interval.high)) {
      covered.push(interval.low <= observed && observed <= interval.high ? 1 : 0);
    }
  }
  const mae = mean(absoluteErrors);
  const ordinalBrier = mean(ordinalSquares);
  if (valid === 0 || mae === null || ordinalBrier === null) return EMPTY_METRICS;
  let observedSum = 0;
  for (const sample of samples) if (typeof sample.observed === 'number') observedSum += sample.observed;
  return {
    ...EMPTY_METRICS,
    properScore: 'ordinal_brier', properScoreValue: ordinalBrier, ordinalBrier, mae,
    baseRate: valid > 0 ? observedSum / valid : null,
    intervalCoverage: covered.length === 0 ? null : covered.reduce((sum, value) => sum + value, 0) / covered.length,
  };
}

function continuousScorePoint(samples: readonly DecisionScoringSample[], includeRmse: boolean): {
  mae: number; rmse: number | null; crps: number; baseRate: number;
} | null {
  const errors: number[] = [];
  let observedSum = 0;
  for (const sample of samples) {
    const score = sample.prediction.score;
    const observed = sample.observed;
    if (!finite(score) || !finite(observed)) continue;
    errors.push(Math.abs(score - observed));
    observedSum += observed;
  }
  if (errors.length === 0) return null;
  const mae = errors.reduce((sum, value) => sum + value, 0) / errors.length;
  return {
    mae,
    rmse: includeRmse ? Math.sqrt(errors.reduce((sum, value) => sum + value ** 2, 0) / errors.length) : null,
    crps: mae,
    baseRate: observedSum / errors.length,
  };
}

function continuousMetrics(samples: readonly DecisionScoringSample[]): DecisionScoreMetrics {
  const point = continuousScorePoint(samples, true);
  if (point === null) return EMPTY_METRICS;
  const covered: number[] = [];
  for (const sample of samples) {
    const interval = sample.prediction.interval;
    if (interval === null || !finite(sample.observed) || !finite(interval.low) || !finite(interval.high)) continue;
    covered.push(interval.low <= sample.observed && sample.observed <= interval.high ? 1 : 0);
  }
  return {
    ...EMPTY_METRICS,
    properScore: 'crps', properScoreValue: point.crps, crps: point.crps, mae: point.mae, rmse: point.rmse,
    baseRate: point.baseRate,
    intervalCoverage: covered.length === 0 ? null : covered.reduce((sum, value) => sum + value, 0) / covered.length,
  };
}

function metricsFor(type: DecisionQuestionType, samples: readonly DecisionScoringSample[]): DecisionScoreMetrics {
  if (samples.length === 0) return EMPTY_METRICS;
  if (type === 'noul') return binaryMetrics(samples);
  if (type === 'choice') return multiclassMetrics(samples);
  const scale = samples[0]?.scale ?? 'continuous';
  return scale === 'ordinal' ? ordinalMetrics(samples) : continuousMetrics(samples);
}

function primaryScoreFor(type: DecisionQuestionType, samples: readonly DecisionScoringSample[]): number | null {
  if (samples.length === 0) return null;
  if (type === 'noul') {
    const pairs = binaryPairs(samples);
    return binaryScorePoint(pairs)?.brier ?? null;
  }
  if (type === 'choice') return multiclassScorePoint(samples, choiceClasses(samples))?.logLoss ?? null;
  if ((samples[0]?.scale ?? 'continuous') === 'ordinal') {
    const levels = samples[0]?.criteria.length ?? 0;
    if (levels < 2) return null;
    const values: number[] = [];
    for (const sample of samples) {
      const score = sample.prediction.score;
      if (!finite(score) || !finite(sample.observed)) continue;
      const observed = typeof sample.observed === 'number' ? sample.observed : NaN;
      if (!Number.isInteger(observed) || observed < 0 || observed >= levels) continue;
      const distribution = ordinalDistribution(sample, levels);
      let cumulative = 0;
      let squares = 0;
      for (let t = 0; t < levels - 1; t += 1) {
        cumulative += distribution[t]!;
        squares += (cumulative - (observed <= t ? 1 : 0)) ** 2;
      }
      values.push(squares / (levels - 1));
    }
    return mean(values);
  }
  return continuousScorePoint(samples, false)?.crps ?? null;
}

function binaryPairs(samples: readonly DecisionScoringSample[]): { p: number; y: number }[] {
  const pairs: { p: number; y: number }[] = [];
  for (const sample of samples) {
    const p = sample.prediction.probability;
    const observed = typeof sample.observed === 'number' ? sample.observed : null;
    if (!finite(p) || p < 0 || p > 1 || (observed !== 0 && observed !== 1)) continue;
    pairs.push({ p, y: observed });
  }
  return pairs;
}

/** Deterministic clustered percentile bootstrap for the primary proper score (lower is better). */
export function clusteredScoreCI(type: DecisionQuestionType, samples: readonly DecisionScoringSample[]): DecisionClusterCI | null {
  const clusters = new Map<string, DecisionScoringSample[]>();
  for (const sample of samples) {
    const key = sample.clusterKey ?? sample.taskId ?? sample.runId;
    const current = clusters.get(key);
    if (current === undefined) clusters.set(key, [sample]);
    else current.push(sample);
  }
  const keys = [...clusters.keys()].sort();
  if (keys.length < 2 || samples.length < 2) return null;
  const bootstrapSamples = 200;
  let state = 0x9e3779b9;
  const next = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
  const values: number[] = [];
  for (let replicate = 0; replicate < bootstrapSamples; replicate += 1) {
    const resampled: DecisionScoringSample[] = [];
    for (let draw = 0; draw < keys.length; draw += 1) {
      const key = keys[Math.floor(next() * keys.length)]!;
      for (const sample of clusters.get(key) ?? []) resampled.push(sample);
    }
    const value = primaryScoreFor(type, resampled);
    if (value !== null && Number.isFinite(value)) values.push(value);
  }
  if (values.length < 2) return null;
  values.sort((left, right) => left - right);
  const percentile = (q: number): number => {
    const position = q * (values.length - 1);
    const lower = Math.floor(position);
    const upper = Math.ceil(position);
    if (lower === upper) return values[lower]!;
    return values[lower]! + (values[upper]! - values[lower]!) * (position - lower);
  };
  return {
    low: percentile(0.025), high: percentile(0.975), level: 0.95,
    method: 'cluster-bootstrap-percentile', clusters: keys.length, bootstrapSamples,
  };
}

export function evaluateDecisionScores(type: DecisionQuestionType, samples: readonly DecisionScoringSample[]): DecisionScoreMetrics {
  const metrics = metricsFor(type, samples);
  if (metrics.properScore === null) return metrics;
  return { ...metrics, ci: clusteredScoreCI(type, samples) };
}

// ---- deterministic calibrators fitted only from fit-split labels ----

export interface BinaryHistogramCalibrator {
  readonly kind: 'noul';
  readonly estimator: 'binary-histogram-beta2-pav';
  readonly mapping: readonly number[];
  readonly globalRate: number;
}
export interface MulticlassHistogramCalibrator {
  readonly kind: 'choice';
  readonly estimator: 'multiclass-histogram-beta2-pav';
  readonly classes: readonly string[];
  readonly mappings: Readonly<Record<string, readonly number[]>>;
  readonly fallbackRates: Readonly<Record<string, number>>;
}
export interface AffineScoreCalibrator {
  readonly kind: 'score';
  readonly estimator: 'affine-least-squares';
  readonly slope: number;
  readonly intercept: number;
  readonly min: number | null;
  readonly max: number | null;
}
export type DecisionCalibrator = BinaryHistogramCalibrator | MulticlassHistogramCalibrator | AffineScoreCalibrator;

export interface CalibratorSample {
  readonly prediction: DecisionPrediction;
  readonly observed: DecisionObservedValue;
  readonly type: DecisionQuestionType;
  readonly criteria: readonly string[];
  readonly scale: DecisionScoreScale;
}

const HISTOGRAM_BINS = 10;
const HISTOGRAM_PRIOR = 2;

function fitBinaryHistogram(pairs: readonly { p: number; y: number }[]): { mapping: number[]; globalRate: number } | null {
  if (pairs.length < 2) return null;
  const globalRate = pairs.reduce((sum, pair) => sum + pair.y, 0) / pairs.length;
  const count = new Array<number>(HISTOGRAM_BINS).fill(0);
  const positive = new Array<number>(HISTOGRAM_BINS).fill(0);
  for (const pair of pairs) {
    const bucket = Math.min(HISTOGRAM_BINS - 1, Math.floor(clamp(pair.p, 0, 1) * HISTOGRAM_BINS));
    count[bucket] = (count[bucket] ?? 0) + 1;
    positive[bucket] = (positive[bucket] ?? 0) + pair.y;
  }
  interface Block { value: number; weight: number; bins: number[] }
  const blocks: Block[] = [];
  for (let bucket = 0; bucket < HISTOGRAM_BINS; bucket += 1) {
    const weight = count[bucket]! + HISTOGRAM_PRIOR;
    const value = (positive[bucket]! + HISTOGRAM_PRIOR * globalRate) / weight;
    blocks.push({ value, weight, bins: [bucket] });
    while (blocks.length >= 2 && blocks[blocks.length - 2]!.value > blocks[blocks.length - 1]!.value) {
      const right = blocks.pop()!;
      const left = blocks.pop()!;
      blocks.push({
        value: (left.value * left.weight + right.value * right.weight) / (left.weight + right.weight),
        weight: left.weight + right.weight,
        bins: [...left.bins, ...right.bins],
      });
    }
  }
  const mapping = new Array<number>(HISTOGRAM_BINS).fill(clamp(globalRate, 0, 1));
  for (const block of blocks) for (const bucket of block.bins) mapping[bucket] = clamp(block.value, 0, 1);
  return { mapping, globalRate: clamp(globalRate, 0, 1) };
}

export function fitDecisionCalibrator(samples: readonly CalibratorSample[]): DecisionCalibrator | null {
  const valid = samples.filter((sample) => !sample.prediction.abstain && !sample.prediction.unknown);
  if (valid.length < 2) return null;
  const type = valid[0]!.type;
  if (type === 'noul') {
    const pairs: { p: number; y: number }[] = [];
    for (const sample of valid) {
      const p = sample.prediction.probability;
      const y = typeof sample.observed === 'number' ? sample.observed : null;
      if (finite(p) && p >= 0 && p <= 1 && (y === 0 || y === 1)) pairs.push({ p, y });
    }
    const fitted = fitBinaryHistogram(pairs);
    if (fitted === null) return null;
    return { kind: 'noul', estimator: 'binary-histogram-beta2-pav', mapping: fitted.mapping, globalRate: fitted.globalRate };
  }
  if (type === 'choice') {
    const classes = valid[0]!.criteria.length >= 2
      ? [...valid[0]!.criteria]
      : [...new Set(valid.flatMap((sample) => [
        ...(typeof sample.observed === 'string' ? [sample.observed] : []),
        ...Object.keys(sample.prediction.probabilities ?? {}),
      ]))].sort();
    if (classes.length < 2) return null;
    const mappings: Record<string, readonly number[]> = {};
    const fallbackRates: Record<string, number> = {};
    for (const label of classes) {
      const pairs: { p: number; y: number }[] = [];
      for (const sample of valid) {
        if (typeof sample.observed !== 'string') continue;
        const raw = sample.prediction.probabilities;
        const p = raw !== null ? raw[label] ?? 0 : sample.prediction.choice === label ? 1 : 0;
        if (!finite(p) || p < 0 || p > 1) continue;
        pairs.push({ p, y: sample.observed === label ? 1 : 0 });
      }
      const fitted = fitBinaryHistogram(pairs);
      if (fitted === null) return null;
      mappings[label] = fitted.mapping;
      fallbackRates[label] = fitted.globalRate;
    }
    return { kind: 'choice', estimator: 'multiclass-histogram-beta2-pav', classes, mappings, fallbackRates };
  }
  const pairs: { x: number; y: number }[] = [];
  for (const sample of valid) {
    const x = sample.prediction.score;
    const y = typeof sample.observed === 'number' ? sample.observed : null;
    if (finite(x) && finite(y)) pairs.push({ x, y });
  }
  if (pairs.length < 2) return null;
  const meanX = pairs.reduce((sum, pair) => sum + pair.x, 0) / pairs.length;
  const meanY = pairs.reduce((sum, pair) => sum + pair.y, 0) / pairs.length;
  let covariance = 0;
  let variance = 0;
  for (const pair of pairs) {
    covariance += (pair.x - meanX) * (pair.y - meanY);
    variance += (pair.x - meanX) ** 2;
  }
  const slope = variance > 0 ? covariance / variance : 0;
  const intercept = meanY - slope * meanX;
  const ordinal = valid[0]!.scale === 'ordinal' && valid[0]!.criteria.length >= 2;
  return {
    kind: 'score', estimator: 'affine-least-squares', slope, intercept,
    min: ordinal ? 0 : null, max: ordinal ? valid[0]!.criteria.length - 1 : null,
  };
}

function calibratorBin(probability: number): number {
  return Math.min(HISTOGRAM_BINS - 1, Math.max(0, Math.floor(clamp(probability, 0, 1) * HISTOGRAM_BINS)));
}

export function applyDecisionCalibrator(calibrator: DecisionCalibrator, prediction: DecisionPrediction): DecisionPrediction {
  if (prediction.abstain || prediction.unknown) return prediction;
  if (calibrator.kind === 'noul') {
    if (prediction.probability === null || !finite(prediction.probability)) return prediction;
    const probability = clamp(calibrator.mapping[calibratorBin(prediction.probability)] ?? calibrator.globalRate, 0, 1);
    return { ...prediction, probability, confidence: probability };
  }
  if (calibrator.kind === 'choice') {
    if (prediction.probabilities === null && prediction.choice === null) return prediction;
    const calibrated: Record<string, number> = {};
    let total = 0;
    for (const label of calibrator.classes) {
      const raw = prediction.probabilities !== null ? prediction.probabilities[label] ?? 0 : prediction.choice === label ? 1 : 0;
      const mapping = calibrator.mappings[label];
      const value = clamp(mapping?.[calibratorBin(raw)] ?? calibrator.fallbackRates[label] ?? 0, 0, 1);
      calibrated[label] = value;
      total += value;
    }
    if (!(total > 0)) return prediction;
    for (const label of calibrator.classes) calibrated[label] = calibrated[label]! / total;
    let choice = calibrator.classes[0]!;
    let best = -Infinity;
    for (const label of calibrator.classes) {
      const value = calibrated[label]!;
      if (value > best) { best = value; choice = label; }
    }
    return { ...prediction, choice, probabilities: calibrated, confidence: best };
  }
  if (prediction.score === null || !finite(prediction.score)) return prediction;
  let score = calibrator.slope * prediction.score + calibrator.intercept;
  if (calibrator.min !== null) score = Math.max(calibrator.min, score);
  if (calibrator.max !== null) score = Math.min(calibrator.max, score);
  let distribution = prediction.distribution;
  if (calibrator.max !== null && calibrator.min !== null) {
    const levels = Math.round(calibrator.max - calibrator.min) + 1;
    const index = clamp(Math.round(score - calibrator.min), 0, levels - 1);
    distribution = Array.from({ length: levels }, (_entry, position) => (position === index ? 1 : 0));
  }
  return { ...prediction, score, distribution };
}
