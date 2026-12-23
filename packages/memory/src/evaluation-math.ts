/** Pure interval-progress math and step direction classification. Unknown never becomes 0 and is never re-normalized. */
import type {
  CriterionInterval, CriterionObservation, CriterionReplicate, CriterionScore, GoalCriterion, GoalEvaluationPlan,
  GoalHypothesis, ProgressState, RegressionDetails, RegressionEntry, RequiredRegressionFlag,
  StepDirection, CriterionSeverity,
} from './evaluation-contracts.ts';

export const DEFAULT_EPISODE_ALPHA_FAMILY = 0.05;
export const DEFAULT_EPSILON_FLOOR = 0.05;
export const DEFAULT_STALLED_COVERAGE_THRESHOLD = 1;

export interface ProgressMathState {
  readonly pLow: number | null;
  readonly pHigh: number | null;
  readonly coverage: number;
  readonly point: number | null;
  readonly status: 'known' | 'partial' | 'unknown';
  readonly scores: readonly CriterionScore[];
}

export interface ProgressStepMathInput {
  readonly criteria: readonly GoalCriterion[];
  readonly before: ProgressMathState;
  readonly after: ProgressMathState;
  readonly plan?: GoalEvaluationPlan | undefined;
  readonly stepOrdinal?: number | undefined;
  readonly alpha?: number | undefined;
  readonly sePair?: number | null | undefined;
  readonly sePairN?: number | null | undefined;
  readonly epsilonFloor?: number | undefined;
  readonly stalledCoverageThreshold?: number | undefined;
  /** Method identity (goalSpec@checkerVersion/assessor/rubric); different identities are never mixed. */
  readonly methodVersionBefore?: string | undefined;
  readonly methodVersionAfter?: string | undefined;
}

export interface ProgressStepMathResult {
  readonly deltaLow: number | null;
  readonly deltaHigh: number | null;
  readonly direction: StepDirection;
  readonly epsilon: number | null;
  readonly sePair: number | null;
  readonly sePairN: number | null;
  readonly alpha: number | null;
  readonly z: number | null;
  readonly coverage: number;
  readonly coverageAfter: number;
  readonly requiredRegression: RequiredRegressionFlag;
  readonly regression: RegressionDetails;
  readonly gateVetoed: boolean;
  readonly requiredRegressionPresent: boolean;
  readonly methodChange: boolean;
  readonly method: string;
  readonly confidence: number | null;
}

export function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function statusInterval(status: CriterionObservation['status']): CriterionInterval {
  if (status === 'pass') return { low: 1, high: 1, measured: true };
  if (status === 'fail') return { low: 0, high: 0, measured: true };
  return { low: 0, high: 1, measured: false };
}

export function criterionInterval(entry: CriterionObservation | undefined | null): CriterionInterval {
  if (entry === undefined || entry === null) return { low: 0, high: 1, measured: false };
  if (entry.status !== undefined) return statusInterval(entry.status);
  if (typeof entry.low === 'number' && Number.isFinite(entry.low)
    && typeof entry.high === 'number' && Number.isFinite(entry.high)) {
    const low = clampUnit(Math.min(entry.low, entry.high));
    const high = clampUnit(Math.max(entry.low, entry.high));
    return { low, high, measured: entry.measured !== false };
  }
  if (typeof entry.score === 'number' && Number.isFinite(entry.score)) {
    const value = clampUnit(entry.score);
    return { low: value, high: value, measured: true };
  }
  return { low: 0, high: 1, measured: false };
}

function replicateInterval(value: number | CriterionReplicate): CriterionInterval {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const clamped = clampUnit(value);
    return { low: clamped, high: clamped, measured: true };
  }
  if (value !== null && typeof value === 'object') {
    if (value.status !== undefined) return statusInterval(value.status);
    if (typeof value.low === 'number' && typeof value.high === 'number' && Number.isFinite(value.low) && Number.isFinite(value.high)) {
      const low = clampUnit(Math.min(value.low, value.high));
      const high = clampUnit(Math.max(value.low, value.high));
      return { low, high, measured: value.measured !== false };
    }
    if (typeof value.score === 'number' && Number.isFinite(value.score)) {
      const clamped = clampUnit(value.score);
      return { low: clamped, high: clamped, measured: true };
    }
  }
  return { low: 0, high: 1, measured: false };
}

/** Normalize one raw criterion observation into a scored interval with pass/fail semantics. */
export function normalizeCriterionObservation(
  id: string,
  observation: CriterionObservation | undefined | null,
  fallback?: { evidenceRefs?: readonly string[] | undefined; method?: string | undefined },
): CriterionScore {
  const interval = criterionInterval(observation ?? null);
  const passed = interval.measured && interval.low === 1 && interval.high === 1 ? true
    : interval.measured && interval.low === 0 && interval.high === 0 ? false : null;
  const status: CriterionScore['status'] = !interval.measured ? 'unknown'
    : passed === true ? 'pass' : passed === false ? 'fail' : 'measured';
  const replicates = observation?.replicates === undefined ? undefined
    : observation.replicates.map((entry) => {
      const rep = replicateInterval(entry);
      return (rep.low + rep.high) / 2;
    });
  return {
    id,
    low: interval.low,
    high: interval.high,
    measured: interval.measured,
    passed,
    status,
    evidenceRefs: observation?.evidenceRefs ?? fallback?.evidenceRefs ?? [],
    method: observation?.method ?? fallback?.method,
    replicates,
  };
}

export function computeProgressState(
  criteria: readonly GoalCriterion[],
  observations: readonly CriterionObservation[],
): ProgressMathState {
  const byId = new Map<string, CriterionObservation>();
  for (const observation of observations) byId.set(observation.id, observation);
  const totalWeight = criteria.reduce((sum, criterion) => sum + Math.max(0, Number.isFinite(criterion.weight) ? criterion.weight : 0), 0);
  if (criteria.length === 0 || totalWeight <= 0) {
    return { pLow: null, pHigh: null, coverage: 0, point: null, status: 'unknown', scores: [] };
  }
  const scores: CriterionScore[] = [];
  let weightedLow = 0;
  let weightedHigh = 0;
  let weightedCoverage = 0;
  let allMeasured = true;
  for (const criterion of criteria) {
    const weight = Math.max(0, Number.isFinite(criterion.weight) ? criterion.weight : 0);
    const score = normalizeCriterionObservation(criterion.id, byId.get(criterion.id), {
      evidenceRefs: byId.get(criterion.id)?.evidenceRefs ?? [],
    });
    scores.push(score);
    weightedLow += weight * score.low;
    weightedHigh += weight * score.high;
    if (score.measured) weightedCoverage += weight;
    else allMeasured = false;
  }
  const pLow = weightedLow / totalWeight;
  const pHigh = weightedHigh / totalWeight;
  const coverage = weightedCoverage / totalWeight;
  const point = allMeasured && Math.abs(weightedLow - weightedHigh) < 1e-12 ? pLow : null;
  const status: ProgressMathState['status'] = coverage <= 0 ? 'unknown' : coverage >= 1 - 1e-12 ? 'known' : 'partial';
  return { pLow, pHigh, coverage, point, status, scores };
}

/** Acklam inverse-normal approximation; |error| < 1.2e-9, deterministic and dependency-free. */
export function normalQuantile(p: number): number {
  if (!(p > 0 && p < 1)) throw new RangeError('probability must be in (0,1)');
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.3577518672690, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  let q: number;
  let r: number;
  if (p < pLow) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) / ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  if (p <= pHigh) {
    q = p - 0.5;
    r = q * q;
    return (((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q / (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
  }
  q = Math.sqrt(-2 * Math.log(1 - p));
  return -(((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) / ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
}

export function normalCdf(x: number): number {
  return 0.5 * (1 + erf(x / Math.SQRT2));
}

function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
  return sign * y;
}

export function defaultAlphaForStep(plan: GoalEvaluationPlan | undefined, stepOrdinal: number): number | null {
  if (!Number.isInteger(stepOrdinal) || stepOrdinal < 1) return null;
  const schedule = plan?.alphaSchedule;
  if (schedule !== undefined && schedule.length > 0) {
    const value = schedule[stepOrdinal - 1];
    return typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 1 ? value : null;
  }
  const family = plan?.alphaFamily ?? DEFAULT_EPISODE_ALPHA_FAMILY;
  if (!Number.isFinite(family) || family <= 0 || family >= 1) return null;
  // Pre-registered deterministic spending: alpha_t = family / 2^t (union bound keeps total <= family).
  return family / (2 ** stepOrdinal);
}

export function computeEpsilon(input: {
  readonly alpha: number | null | undefined;
  readonly epsilonFloor?: number | undefined;
  readonly sePair?: number | null | undefined;
  readonly sePairN?: number | null | undefined;
}): { readonly epsilon: number | null; readonly z: number | null; readonly sePair: number | null } {
  const floor = typeof input.epsilonFloor === 'number' && Number.isFinite(input.epsilonFloor) && input.epsilonFloor >= 0
    ? input.epsilonFloor : DEFAULT_EPSILON_FLOOR;
  const se = typeof input.sePair === 'number' && Number.isFinite(input.sePair) && input.sePair >= 0 ? input.sePair : null;
  if (se === null) return { epsilon: null, z: null, sePair: null };
  if (input.sePairN !== undefined && input.sePairN !== null) {
    if (!Number.isFinite(input.sePairN) || input.sePairN < 2) return { epsilon: null, z: null, sePair: null };
  } else if (se === 0) {
    // Zero SE needs explicit replicate evidence N>=2; absence of evidence stays unknown.
    return { epsilon: null, z: null, sePair: null };
  }
  const alpha = input.alpha;
  if (typeof alpha !== 'number' || !Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
    return { epsilon: null, z: null, sePair: null };
  }
  const z = normalQuantile(1 - alpha / 2);
  return { epsilon: Math.max(floor, z * se), z, sePair: se };
}

export function criterionSeverity(criterion: GoalCriterion): CriterionSeverity {
  if (criterion.safety === true || criterion.severity === 'safety') return 'safety';
  if (criterion.required === true || criterion.severity === 'required') return 'required';
  return 'minor';
}

export function classifyProgressStep(input: ProgressStepMathInput): ProgressStepMathResult {
  const criteria = input.criteria;
  const before = input.before;
  const after = input.after;
  const methodChange = input.methodVersionBefore !== undefined && input.methodVersionAfter !== undefined
    && input.methodVersionBefore !== input.methodVersionAfter;
  const coverage = Math.min(before.coverage, after.coverage);
  const alpha = input.alpha !== undefined ? input.alpha : defaultAlphaForStep(input.plan, input.stepOrdinal ?? 1);
  const floor = input.epsilonFloor ?? input.plan?.epsilonFloor ?? DEFAULT_EPSILON_FLOOR;
  const theta = input.stalledCoverageThreshold ?? input.plan?.stalledCoverageThreshold ?? DEFAULT_STALLED_COVERAGE_THRESHOLD;
  const eps = computeEpsilon({ alpha, epsilonFloor: floor, sePair: input.sePair, sePairN: input.sePairN });

  // Required/safety/minor regression is an independent flag and never rewrites direction.
  const beforeById = new Map(before.scores.map((score) => [score.id, score]));
  const afterById = new Map(after.scores.map((score) => [score.id, score]));
  const entries: RegressionEntry[] = [];
  for (const criterion of criteria) {
    const beforeScore = beforeById.get(criterion.id);
    const afterScore = afterById.get(criterion.id);
    if (beforeScore?.passed === true && afterScore?.passed === false) {
      entries.push({
        criterionId: criterion.id,
        severity: criterionSeverity(criterion),
        beforePassed: true,
        afterPassed: false,
        evidenceRefs: [...afterScore.evidenceRefs],
      });
    }
  }
  const required = entries.filter((entry) => entry.severity === 'required').map((entry) => entry.criterionId);
  const safety = entries.filter((entry) => entry.severity === 'safety').map((entry) => entry.criterionId);
  const minor = entries.filter((entry) => entry.severity === 'minor').map((entry) => entry.criterionId);
  const requiredRegression: RequiredRegressionFlag = required.length > 0
    ? { present: true, required, severity: 'required' }
    : { present: false, required: [] };
  const gateVetoed = required.length > 0 || safety.length > 0;
  const regression: RegressionDetails = { required, safety, minor, entries, gateVetoed };

  if (before.pLow === null || before.pHigh === null || after.pLow === null || after.pHigh === null) {
    return {
      deltaLow: null, deltaHigh: null, direction: 'unknown', epsilon: null, sePair: null, sePairN: null,
      alpha: alpha ?? null, z: null, coverage, coverageAfter: after.coverage, requiredRegression, regression,
      gateVetoed, requiredRegressionPresent: requiredRegression.present, methodChange, method: 'no-goal-criteria', confidence: null,
    };
  }

  const alphaValue = alpha ?? null;
  if (methodChange) {
    return {
      deltaLow: null, deltaHigh: null, direction: 'unknown', epsilon: eps.epsilon, sePair: null, sePairN: null,
      alpha: alphaValue, z: eps.z, coverage, coverageAfter: after.coverage, requiredRegression, regression,
      gateVetoed, requiredRegressionPresent: requiredRegression.present, methodChange: true, method: 'method-change', confidence: null,
    };
  }

  const deltaLow = after.pLow - before.pHigh;
  const deltaHigh = after.pHigh - before.pLow;
  let direction: StepDirection = 'unknown';
  let method = 'interval-threshold';
  if (eps.epsilon === null) {
    method = eps.sePair === null ? 'unknown-se-pair' : 'alpha-not-preregistered';
  } else if (deltaLow > eps.epsilon) {
    direction = 'advanced';
  } else if (deltaHigh < -eps.epsilon) {
    direction = 'regressed';
  } else if (deltaLow >= -eps.epsilon && deltaHigh <= eps.epsilon && coverage >= theta) {
    direction = 'stalled';
  }
  return {
    deltaLow, deltaHigh, direction, epsilon: eps.epsilon, sePair: eps.sePair,
    sePairN: input.sePairN ?? null, alpha: alphaValue, z: eps.z, coverage, coverageAfter: after.coverage,
    requiredRegression, regression, gateVetoed, requiredRegressionPresent: requiredRegression.present,
    methodChange: false, method, confidence: direction === 'unknown' || alphaValue === null ? null : 1 - alphaValue,
  };
}

/** Paired standard error from same-assessor/rubric replicate progress vectors; N<2 is unknown. */
export function pairedReplicateSe(
  criteria: readonly GoalCriterion[],
  beforeObservations: readonly CriterionObservation[],
  afterObservations: readonly CriterionObservation[],
  expectedVersions?: { readonly assessorVersion?: string | undefined; readonly rubricVersion?: string | undefined },
): { readonly sePair: number | null; readonly n: number | null } {
  const totalWeight = criteria.reduce((sum, criterion) => sum + Math.max(0, criterion.weight), 0);
  if (criteria.length === 0 || totalWeight <= 0) return { sePair: null, n: null };
  const beforeById = new Map(beforeObservations.map((observation) => [observation.id, observation]));
  const afterById = new Map(afterObservations.map((observation) => [observation.id, observation]));
  // Replicates must exist for every criterion in both states and belong to the current assessor/rubric.
  const replicateArrays: { before: number[]; after: number[]; weight: number }[] = [];
  for (const criterion of criteria) {
    const b = beforeById.get(criterion.id);
    const a = afterById.get(criterion.id);
    if (b?.replicates === undefined || a?.replicates === undefined) return { sePair: null, n: null };
    if (b.replicates.length < 2 || a.replicates.length < 2) return { sePair: null, n: b.replicates.length === a.replicates.length ? b.replicates.length : null };
    if (b.replicates.length !== a.replicates.length) return { sePair: null, n: null };
    // Replicates must be re-assessments under the same assessor/rubric version (before, after and current).
    const expectedAssessor = expectedVersions?.assessorVersion;
    const expectedRubric = expectedVersions?.rubricVersion;
    const bAssessor = b.assessorVersion ?? expectedAssessor;
    const aAssessor = a.assessorVersion ?? expectedAssessor;
    const bRubric = b.rubricVersion ?? expectedRubric;
    const aRubric = a.rubricVersion ?? expectedRubric;
    if (bAssessor !== aAssessor || (expectedAssessor !== undefined && (bAssessor !== expectedAssessor || aAssessor !== expectedAssessor))) {
      return { sePair: null, n: null };
    }
    if (bRubric !== aRubric || (expectedRubric !== undefined && (bRubric !== expectedRubric || aRubric !== expectedRubric))) {
      return { sePair: null, n: null };
    }
    const beforePoints = b.replicates.map((entry) => typeof entry === 'number' ? clampUnit(entry) : replicateMidpoint(entry));
    const afterPoints = a.replicates.map((entry) => typeof entry === 'number' ? clampUnit(entry) : replicateMidpoint(entry));
    replicateArrays.push({ before: beforePoints, after: afterPoints, weight: Math.max(0, criterion.weight) });
  }
  const n = replicateArrays[0]?.before.length ?? 0;
  if (n < 2 || replicateArrays.some((entry) => entry.before.length !== n || entry.after.length !== n)) {
    return { sePair: null, n: n >= 2 ? n : n === 1 ? 1 : null };
  }
  const diffs: number[] = [];
  for (let r = 0; r < n; r += 1) {
    let beforeP = 0;
    let afterP = 0;
    for (const entry of replicateArrays) {
      beforeP += entry.weight * (entry.before[r] ?? 0);
      afterP += entry.weight * (entry.after[r] ?? 0);
    }
    diffs.push((afterP - beforeP) / totalWeight);
  }
  const mean = diffs.reduce((sum, value) => sum + value, 0) / n;
  const variance = diffs.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (n - 1);
  return { sePair: Math.sqrt(Math.max(0, variance) / n), n };
}

function replicateMidpoint(entry: number | CriterionReplicate): number {
  if (typeof entry === 'number') return clampUnit(entry);
  if (entry.status === 'pass') return 1;
  if (entry.status === 'fail') return 0;
  if (typeof entry.score === 'number' && Number.isFinite(entry.score)) return clampUnit(entry.score);
  if (typeof entry.low === 'number' && typeof entry.high === 'number' && Number.isFinite(entry.low) && Number.isFinite(entry.high)) {
    return clampUnit((entry.low + entry.high) / 2);
  }
  return 0.5;
}

export function computeProgressRatio(
  initial: { readonly pLow: number | null; readonly pHigh: number | null; readonly coverage: number; readonly point: number | null },
  final: { readonly pLow: number | null; readonly pHigh: number | null; readonly coverage: number; readonly point: number | null },
): { readonly value: number | null; readonly reason: string | null } {
  if (initial.point === null || final.point === null) return { value: null, reason: 'point-estimate-unavailable' };
  if (initial.point >= 1 - 1e-12) return { value: null, reason: 'baseline-complete' };
  return { value: (final.point - initial.point) / (1 - initial.point), reason: null };
}

function entropy(distribution: readonly number[]): number {
  let value = 0;
  for (const probability of distribution) {
    if (probability > 0) value -= probability * Math.log2(probability);
  }
  return value;
}

/** Information gain only on a pre-registered hypothesis set with explicit criterion predictions. */
export function computeInformationGain(
  hypotheses: readonly GoalHypothesis[] | undefined,
  before: ProgressMathState,
  after: ProgressMathState,
): { readonly infoGain: number | null; readonly method: string | null; readonly entropyBefore: number | null; readonly entropyAfter: number | null } {
  if (hypotheses === undefined || hypotheses.length < 2) return { infoGain: null, method: null, entropyBefore: null, entropyAfter: null };
  const priors = hypotheses.map((hypothesis) => Math.max(0, hypothesis.prior));
  const sum = priors.reduce((acc, value) => acc + value, 0);
  if (!(sum > 0)) return { infoGain: null, method: null, entropyBefore: null, entropyAfter: null };
  let distribution = priors.map((value) => value / sum);
  const entropyBefore = entropy(distribution);
  const afterById = new Map(after.scores.map((score) => [score.id, score]));
  let updated = false;
  for (const hypothesis of hypotheses) {
    if (afterById.get(hypothesis.criterionId)?.passed === null || afterById.get(hypothesis.criterionId)?.passed === undefined) continue;
    updated = true;
  }
  if (!updated) return { infoGain: null, method: 'preregistered-hypotheses-no-evidence', entropyBefore, entropyAfter: entropyBefore };
  const criteria = [...new Set(hypotheses.map((hypothesis) => hypothesis.criterionId))];
  for (const criterionId of criteria) {
    const observed = afterById.get(criterionId)?.passed;
    if (observed === null || observed === undefined) continue;
    const likelihoods = hypotheses.map((hypothesis) => {
      if (hypothesis.criterionId !== criterionId) return 1;
      const match = hypothesis.likelihoodMatch ?? 0.9;
      const mismatch = hypothesis.likelihoodMismatch ?? 0.1;
      return hypothesis.predictedPass === observed ? match : mismatch;
    });
    const joint = distribution.map((probability, index) => probability * (likelihoods[index] ?? 1));
    const normalizer = joint.reduce((acc, value) => acc + value, 0);
    if (normalizer > 0) distribution = joint.map((value) => value / normalizer);
  }
  const entropyAfter = entropy(distribution);
  return { infoGain: entropyBefore - entropyAfter, method: 'preregistered-hypotheses-bayes', entropyBefore, entropyAfter };
}
