/** Pure recall-attribution and posterior math (Spec #37 T04 / ticket #41). */
import type {
  MemoryCreditMethod, MemoryCreditSkipped, MemoryCreditSignal, MemoryTrialCounts, MemoryTrialDetail, MemoryUseKind,
  MemoryValuePosterior, MemoryValuePosteriorOptions,
  PosteriorClassification, RecallAttribution, RecallCause, RecallContentTruth, RecallCredibleIntervalInput,
  RecallEffectDesign, RecallEffectEvidence, RecallEffectEvidenceLevel, RecallEffectInput, RecallEffectLabel,
  RecallEstimand, RecallExecutionContext, RecallVerificationInput, RecallVerificationSource,
} from './recall-credit-contracts.ts';
import {
  DEFAULT_DEGRADATION_MISLED_LOWER_BOUND, DEFAULT_MIN_INDEPENDENT_TRIALS, DEFAULT_POSTERIOR_LOWER_QUANTILE,
  DEFAULT_PROMOTION_CONFIDENCE_THRESHOLD, DIRICHLET_PRIOR, MEMORY_DEFECT_CAUSES, MEMORY_USE_WEIGHTS,
  MODEL_SELF_REPORT_WEIGHT, RECALL_CREDIT_POLICY_VERSION, USAGE_ISSUE_CAUSES,
} from './recall-credit-contracts.ts';

const DEFECT_CAUSES = new Set<string>(MEMORY_DEFECT_CAUSES);
const USAGE_CAUSES = new Set<string>(USAGE_ISSUE_CAUSES);
const DESIGNS: readonly RecallEffectDesign[] = ['none', 'observational', 'hard_verification', 'evidential', 'randomized', 'paired_ablation', 'counterfactual', 'interventional'];
const ESTIMANDS: readonly RecallEstimand[] = ['inclusion', 'matched', 'use'];
const VERIFICATION_SOURCES: readonly RecallVerificationSource[] = ['hard_verification', 'judge', 'soft', 'observational'];

export function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
export function clampProbability(value: number): number { return Math.min(1, Math.max(0, value)); }

export interface NormalizedCredibleInterval { readonly low: number; readonly high: number; }
export function normalizeCi(value: RecallCredibleIntervalInput | null | undefined): NormalizedCredibleInterval | null {
  if (value === null || value === undefined) return null;
  let low: unknown; let high: unknown;
  if (Array.isArray(value)) { [low, high] = value as readonly [unknown, unknown]; }
  else if (typeof value === 'object') { low = (value as { low?: unknown }).low; high = (value as { high?: unknown }).high; }
  if (typeof low !== 'number' || typeof high !== 'number' || !Number.isFinite(low) || !Number.isFinite(high) || low > high) {
    throw new Error('invalid credible interval');
  }
  return { low, high };
}

export function estimandInterpretation(estimand: RecallEstimand): string {
  if (estimand === 'matched') return 'τ_matched: equal-length placeholder or matched irrelevant control';
  if (estimand === 'use') return 'τ_use: requires manipulable use or IV/LATE with exclusion restriction; never identified by with/without alone';
  return 'τ_inclusion: with/without card inclusion (not do(use))';
}

export function qualifyRecallEffect(
  input: RecallEffectInput | null | undefined,
  executionContext: RecallExecutionContext,
  counterfactualQualified: boolean | null,
): RecallEffectEvidence {
  const raw = input ?? {};
  const estimand: RecallEstimand = raw.estimand !== undefined && raw.estimand !== null && (ESTIMANDS as readonly string[]).includes(raw.estimand) ? raw.estimand : 'inclusion';
  if (raw.estimand !== undefined && raw.estimand !== null && !(ESTIMANDS as readonly string[]).includes(raw.estimand)) {
    throw new Error('invalid estimand');
  }
  const ci = normalizeCi(raw.ci ?? null);
  const delta = finiteNumber(raw.delta);
  const mde = finiteNumber(raw.mde);
  const power = finiteNumber(raw.power);
  const n = finiteNumber(raw.n);
  const estimate = finiteNumber(raw.estimate);
  const replayOK = typeof raw.replayOK === 'boolean' ? raw.replayOK : null;
  const resetOK = typeof raw.resetOK === 'boolean' ? raw.resetOK : null;
  const replayFailures = finiteNumber(raw.replayFailures);
  const usageCoverage = finiteNumber(raw.usageCoverage);
  const noncompliance = finiteNumber(raw.noncompliance);
  const instrument = typeof raw.instrument === 'string' && raw.instrument.trim().length > 0 ? raw.instrument.trim() : null;
  const exclusionRestriction = typeof raw.exclusionRestriction === 'boolean' ? raw.exclusionRestriction : null;
  const randomized = typeof raw.randomized === 'boolean' ? raw.randomized : null;
  const itt = typeof raw.itt === 'boolean' ? raw.itt : true;
  const hasStats = ci !== null || estimate !== null || delta !== null || mde !== null || power !== null || n !== null;
  let design: RecallEffectDesign;
  if (raw.design !== undefined && raw.design !== null) {
    if (!(DESIGNS as readonly string[]).includes(raw.design)) throw new Error('invalid effect design');
    design = raw.design;
  } else {
    design = hasStats ? 'evidential' : 'none';
  }
  const causalDesign = design === 'randomized' || design === 'paired_ablation' || design === 'counterfactual' || design === 'interventional';
  const hasIvLate = instrument !== null && exclusionRestriction === true;
  let causal = false;
  let reason = 'no-qualified-intervention';
  if (causalDesign) {
    if (executionContext !== 'offline') {
      reason = 'online-evidence-cannot-be-interventional';
    } else if (design === 'randomized' || design === 'interventional') {
      if (randomized === false) reason = 'not-randomized';
      else if (raw.identified === false) reason = 'not-identified';
      else if (estimand === 'use' && !hasIvLate) reason = 'tau-use-not-identified-without-iv';
      else if (itt === false && !hasIvLate) reason = 'noncompliance-needs-iv-late';
      else if (noncompliance !== null && noncompliance > 0 && itt === false && !hasIvLate) reason = 'noncompliance-needs-iv-late';
      else { causal = true; reason = 'qualified-randomized-intervention'; }
    } else {
      // paired ablation / counterfactual replay requires full reset + replay and no failed replays.
      if (raw.identified === false) reason = 'not-identified';
      else if (resetOK !== true || replayOK !== true || (replayFailures ?? 0) > 0) reason = 'reset-or-replay-not-qualified';
      else if (counterfactualQualified === false) reason = 'counterfactual-run-not-qualified';
      else if (estimand === 'use' && !hasIvLate) reason = 'tau-use-not-identified-without-iv';
      else if (itt === false && !hasIvLate) reason = 'noncompliance-needs-iv-late';
      else { causal = true; reason = 'qualified-paired-or-counterfactual-intervention'; }
    }
  }
  let method: string;
  if (causal) {
    if (hasIvLate && (itt === false || estimand === 'use')) method = 'IV/LATE';
    else if (design === 'paired_ablation' || design === 'counterfactual') method = 'paired-ablation-ITT';
    else method = 'randomized-ITT';
  } else if (raw.method !== undefined && raw.method !== null && typeof raw.method === 'string' && raw.method.trim().length > 0) {
    method = raw.method.trim();
  } else {
    method = causalDesign ? 'observational' : design;
  }
  void reason;
  return {
    estimand, design, estimate, ci, delta, mde, power, n, replayOK, resetOK, replayFailures, usageCoverage, itt,
    noncompliance, instrument, exclusionRestriction, randomized, identified: causal, causal, method,
    targetInterpretation: estimandInterpretation(estimand),
  };
}

export function effectQualificationReason(
  input: RecallEffectInput | null | undefined,
  executionContext: RecallExecutionContext,
  counterfactualQualified: boolean | null,
): string {
  // Recompute the concise reason without exposing it as persisted free text.
  const evidence = qualifyRecallEffect(input, executionContext, counterfactualQualified);
  if (evidence.causal) return 'qualified';
  if (evidence.design === 'randomized' || evidence.design === 'interventional' || evidence.design === 'paired_ablation' || evidence.design === 'counterfactual') {
    if (executionContext !== 'offline') return 'online-cannot-claim-interventional';
    return 'intervention-not-qualified';
  }
  return evidence.design;
}

export interface VerificationNormalized {
  readonly passed: boolean;
  readonly independent: boolean;
  readonly source: RecallVerificationSource;
  readonly ref: string | null;
}
export function normalizeVerification(input: RecallVerificationInput | null | undefined): VerificationNormalized | null {
  if (input === null || input === undefined) return null;
  if (typeof input !== 'object' || typeof input.passed !== 'boolean') throw new Error('invalid verification');
  const source = input.source !== undefined && input.source !== null ? input.source : 'hard_verification';
  if (!(VERIFICATION_SOURCES as readonly string[]).includes(source)) throw new Error('invalid verification source');
  return {
    passed: input.passed,
    independent: input.independent === true,
    source,
    ref: typeof input.ref === 'string' && input.ref.trim().length > 0 ? input.ref.trim() : null,
  };
}

export interface AttributionClassificationInput {
  readonly useEvidence: MemoryUseKind | 'none_observed';
  readonly contentTruth: RecallContentTruth;
  readonly verification: VerificationNormalized | null;
  readonly effect: RecallEffectEvidence;
  readonly cause: RecallCause | null;
  readonly soft: boolean;
}
export interface AttributionClassification {
  readonly effectLabel: RecallEffectLabel;
  readonly effectEvidence: RecallEffectEvidenceLevel;
  readonly cause: RecallCause | null;
  readonly memoryDefect: boolean;
  readonly usageIssue: boolean;
  readonly creditEligible: boolean;
  readonly highConfidence: boolean;
  readonly confidence: number;
  readonly weakUpdate: boolean;
  readonly softSignal: RecallEffectLabel | null;
  readonly rationale: string;
}

function equivalencePassed(effect: RecallEffectEvidence, useObserved: boolean): { passed: boolean; reason: string } {
  if (!useObserved) return { passed: false, reason: 'equivalence-requires-observed-use' };
  if (effect.ci === null || effect.delta === null || effect.delta <= 0) return { passed: false, reason: 'equivalence-requires-ci-and-positive-delta' };
  if (effect.ci.low < -effect.delta || effect.ci.high > effect.delta) return { passed: false, reason: 'ci-crosses-equivalence-margin' };
  if (effect.power === null || effect.power < 0.8) return { passed: false, reason: 'underpowered-equivalence-test' };
  if (effect.n === null || effect.n <= 0) return { passed: false, reason: 'equivalence-requires-sample-size' };
  if (effect.mde !== null && effect.mde > effect.delta) return { passed: false, reason: 'mde-exceeds-equivalence-margin' };
  return { passed: true, reason: 'ci-within-equivalence-margin-with-adequate-power' };
}

function softHint(input: AttributionClassificationInput, useObserved: boolean): RecallEffectLabel {
  const { effect, verification, contentTruth, useEvidence } = input;
  const hardUse = useEvidence === 'applied' || useEvidence === 'cited';
  if (verification !== null && hardUse) {
    if (verification.passed && contentTruth === 'verified_true') return 'supported';
    if (!verification.passed && contentTruth === 'verified_false') return 'misled';
  }
  if (equivalencePassed(effect, useObserved).passed) return 'neutral';
  return 'unknown';
}

export function classifyRecallAttribution(input: AttributionClassificationInput): AttributionClassification {
  const { useEvidence, contentTruth, verification, effect, cause } = input;
  const observedUse = useEvidence !== 'none_observed';
  const hardUse = useEvidence === 'applied' || useEvidence === 'cited';
  const defectCause = cause !== null && DEFECT_CAUSES.has(cause);
  const usageCause = cause !== null && USAGE_CAUSES.has(cause);
  const make = (
    effectLabel: RecallEffectLabel, effectEvidence: RecallEffectEvidenceLevel, confidence: number,
    highConfidence: boolean, rationale: string, weakUpdate = false, softSignal: RecallEffectLabel | null = null,
  ): AttributionClassification => {
    const resolvedCause = effectLabel === 'misled' ? cause ?? (contentTruth === 'verified_false' ? 'false' : null) : cause;
    const memoryDefect = effectLabel === 'misled' && resolvedCause !== null && DEFECT_CAUSES.has(resolvedCause);
    const usageIssue = resolvedCause !== null && USAGE_CAUSES.has(resolvedCause);
    const evidentialStrong = effectEvidence === 'evidential' || effectEvidence === 'interventional';
    const creditEligible = !weakUpdate && evidentialStrong && (
      effectLabel === 'supported' || (effectLabel === 'misled' && memoryDefect && highConfidence)
    );
    return {
      effectLabel, effectEvidence, cause: resolvedCause, memoryDefect, usageIssue, creditEligible,
      highConfidence, confidence: clampProbability(confidence), weakUpdate, softSignal, rationale,
    };
  };
  if (input.soft) {
    const hint = softHint(input, observedUse);
    return make('unknown', 'none', 0.4, false, 'soft/judge-only evidence is a provisional weak update; never hard support, promotion or veto', true, hint);
  }
  const causalDesign = effect.design === 'randomized' || effect.design === 'interventional' || effect.design === 'paired_ablation' || effect.design === 'counterfactual';
  if (effect.causal && effect.ci !== null) {
    const threshold = effect.delta !== null && effect.delta >= 0 ? effect.delta : 0;
    const eq = equivalencePassed(effect, observedUse);
    if (effect.ci.low > threshold) {
      return make('supported', 'interventional', 0.95, true, 'qualified offline causal estimate: CI lower above +delta');
    }
    if (effect.ci.high < -threshold) {
      return make('misled', 'interventional', 0.95, true, 'qualified offline causal estimate: CI upper below -delta');
    }
    if (eq.passed) {
      return make('neutral', 'interventional', 0.95, true, 'qualified equivalence test inside +/-delta');
    }
    return make('unknown', 'interventional', 0.7, false, 'interventional design with CI crossing or equivalence not established');
  }
  if (causalDesign) {
    // A non-qualified causal claim degrades to observational/associational evidence and can never be labelled causal.
    const hardChain = verification !== null && verification.source === 'hard_verification' && verification.independent && hardUse;
    if (hardChain && contentTruth === 'verified_true' && verification.passed) {
      return make('supported', 'evidential', 0.9, true, 'independent hard verification supports applied/cited content (not causal)');
    }
    if (hardChain && contentTruth === 'verified_false' && !verification.passed) {
      return make('misled', 'evidential', 0.9, true, 'independent hard verification refutes applied/cited content (not causal)');
    }
    return make('unknown', 'associational', 0.6, false, 'causal design not qualified (online, reset/replay, identification, IV or counterfactual constraint)');
  }
  if (effect.design === 'observational') {
    return make('unknown', 'associational', 0.6, false, 'observational association is associational only and never a supported/misled/neutral label');
  }
  const independentHard = verification !== null && verification.source === 'hard_verification' && verification.independent;
  if (independentHard && hardUse) {
    if (contentTruth === 'verified_true' && verification.passed) {
      return make('supported', 'evidential', 0.9, true, 'independent hard verification and applied/cited use support the content');
    }
    if (contentTruth === 'verified_false' && !verification.passed) {
      return make('misled', 'evidential', 0.9, true, 'independent hard verification of false content applied/cited caused a negative outcome');
    }
    return make('unknown', 'evidential', 0.6, false, 'hard verification result does not establish supported/misled for this content truth and use');
  }
  if (verification !== null && hardUse) {
    if (contentTruth === 'verified_true' && verification.passed) {
      return make('unknown', 'none', 0.5, false, 'single/non-independent verification is not evidential and is only a provisional weak update');
    }
    if (contentTruth === 'verified_false' && !verification.passed) {
      return make('unknown', 'none', 0.5, false, 'single/non-independent verification is not evidential and is only a provisional weak update');
    }
  }
  if (effect.ci !== null) {
    const eq = equivalencePassed(effect, observedUse);
    if (eq.passed) {
      return make('neutral', 'evidential', 0.9, false, 'adequate equivalence test inside +/-delta informs neutral without credit');
    }
    if (effect.ci.low >= -((effect.delta ?? 0)) && effect.ci.high <= ((effect.delta ?? 0)) && effect.delta !== null && effect.delta > 0) {
      return make('unknown', 'evidential', 0.6, false, 'equivalence test not adequately powered or insufficient sample/MDE');
    }
  }
  if (!observedUse) {
    return make('unknown', 'none', 0.5, false, 'exposure with no observed use is unknown; costFlag records context cost only and never lowers correctness');
  }
  return make('unknown', 'none', 0.5, false, 'insufficient evidence for supported/misled/neutral');
}

export function computeUseWeight(useEvidence: MemoryUseKind | 'none_observed', selfReportedOnly: boolean): number {
  if (useEvidence === 'none_observed') return 0;
  const base = MEMORY_USE_WEIGHTS[useEvidence];
  return selfReportedOnly ? base * MODEL_SELF_REPORT_WEIGHT : base;
}

function logGamma(z: number): number {
  const coefficients = [
    676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012,
    9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  let x = 0.99999999999980993;
  const shifted = z - 1;
  for (let index = 0; index < coefficients.length; index += 1) x += coefficients[index]! / (shifted + index + 1);
  const t = shifted + coefficients.length - 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (shifted + 0.5) * Math.log(t) - t + Math.log(x);
}

function betaContinuedFraction(x: number, a: number, b: number): number {
  const tiny = 1e-300;
  const maxIterations = 400;
  const epsilon = 3e-14;
  const qab = a + b; const qap = a + 1; const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < tiny) d = tiny;
  d = 1 / d;
  let h = d;
  for (let iteration = 1; iteration <= maxIterations; iteration += 1) {
    const m2 = 2 * iteration;
    let aa = (iteration * (b - iteration) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c; if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d; h *= d * c;
    aa = (-(a + iteration) * (qab + iteration) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d; if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c; if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const delta = d * c; h *= delta;
    if (Math.abs(delta - 1) < epsilon) break;
  }
  return h;
}

export function regularizedIncompleteBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  if (x < (a + 1) / (a + b + 2)) return (front * betaContinuedFraction(x, a, b)) / a;
  return 1 - (front * betaContinuedFraction(1 - x, b, a)) / b;
}

export function betaQuantile(p: number, a: number, b: number): number {
  if (!(p > 0 && p < 1)) return p <= 0 ? 0 : 1;
  if (!(a > 0 && b > 0)) throw new Error('beta parameters must be positive');
  let low = 0; let high = 1;
  for (let iteration = 0; iteration < 120; iteration += 1) {
    const mid = (low + high) / 2;
    if (regularizedIncompleteBeta(mid, a, b) < p) low = mid; else high = mid;
  }
  return (low + high) / 2;
}

export interface DirichletPosteriorSummary {
  readonly alpha: readonly [number, number, number, number];
  readonly memoryValue: number;
  readonly confidence: number;
  readonly misledMean: number;
  readonly misledLowerBound: number;
}

export function dirichletPosteriorSummary(
  counts: MemoryTrialCounts, lowerQuantile = DEFAULT_POSTERIOR_LOWER_QUANTILE,
): DirichletPosteriorSummary {
  const alpha: [number, number, number, number] = [
    DIRICHLET_PRIOR[0] + counts.supported, DIRICHLET_PRIOR[1] + counts.misledMemoryDefect,
    DIRICHLET_PRIOR[2] + counts.neutral, DIRICHLET_PRIOR[3] + counts.unknown,
  ];
  const total = alpha[0] + alpha[1] + alpha[2] + alpha[3];
  return {
    alpha, memoryValue: alpha[0] / total,
    confidence: betaQuantile(lowerQuantile, alpha[0], total - alpha[0]),
    misledMean: alpha[1] / total,
    misledLowerBound: betaQuantile(lowerQuantile, alpha[1], total - alpha[1]),
  };
}

function emptyCounts(): MemoryTrialCounts {
  return { supported: 0, misledMemoryDefect: 0, neutral: 0, unknown: 0 };
}
function validCount(value: unknown, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} is out of range`);
  }
  return value;
}

interface TrialGroup { readonly taskId: string | null; readonly independenceKey: string; readonly discount: number; readonly attributions: RecallAttribution[]; }
function groupTrials(attributions: readonly RecallAttribution[]): TrialGroup[] {
  const parent = attributions.map((_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (parent[root] !== root) root = parent[root]!;
    let cursor = index;
    while (parent[cursor] !== cursor) { const next = parent[cursor]!; parent[cursor] = root; cursor = next; }
    return root;
  };
  const union = (left: number, right: number): void => {
    const a = find(left); const b = find(right);
    if (a !== b) parent[b] = a;
  };
  const byTask = new Map<string, number>();
  const byIndependence = new Map<string, number>();
  for (const [index, attribution] of attributions.entries()) {
    if (attribution.taskId !== null) {
      const existing = byTask.get(attribution.taskId);
      if (existing === undefined) byTask.set(attribution.taskId, index); else union(existing, index);
    }
    const key = attribution.independenceKey;
    const existingKey = byIndependence.get(key);
    if (existingKey === undefined) byIndependence.set(key, index); else union(existingKey, index);
  }
  const groups = new Map<number, RecallAttribution[]>();
  for (const [index, attribution] of attributions.entries()) {
    const root = find(index);
    const list = groups.get(root);
    if (list === undefined) groups.set(root, [attribution]); else list.push(attribution);
  }
  return [...groups.values()].map((items) => ({
    taskId: items.find((item) => item.taskId !== null)?.taskId ?? null,
    independenceKey: items[0]!.independenceKey,
    discount: Math.min(...items.map((item) => item.independence)),
    attributions: items,
  }));
}

function classifyHardTrial(items: readonly RecallAttribution[]): PosteriorClassification {
  if (items.some((item) => item.effectLabel === 'supported')) return 'supported';
  if (items.some((item) => item.effectLabel === 'misled' && item.memoryDefect)) return 'misled_memory_defect';
  if (items.some((item) => item.effectLabel === 'neutral')) return 'neutral';
  return 'unknown';
}
function classifyWeakTrial(items: readonly RecallAttribution[]): PosteriorClassification {
  const hints = items.map((item) => item.softSignal);
  if (hints.includes('supported')) return 'supported';
  if (hints.includes('misled')) return 'misled_memory_defect';
  if (hints.includes('neutral')) return 'neutral';
  return 'unknown';
}
function addCount(counts: MemoryTrialCounts, classification: PosteriorClassification): void {
  // Counts objects are local mutable accumulators only.
  (counts as { -readonly [K in keyof MemoryTrialCounts]: number })[
    classification === 'misled_memory_defect' ? 'misledMemoryDefect' : classification
  ] += 1;
}

export function computeMemoryValuePosterior(
  memoryVersionId: string,
  attributions: readonly RecallAttribution[],
  options: MemoryValuePosteriorOptions = {},
): MemoryValuePosterior {
  const includeOffline = options.includeOffline === true;
  const minIndependentTrialsForPromotion = validCount(options.minIndependentTrialsForPromotion, 'minIndependentTrialsForPromotion', DEFAULT_MIN_INDEPENDENT_TRIALS, 1, 1000);
  if (!Number.isInteger(minIndependentTrialsForPromotion)) throw new Error('minIndependentTrialsForPromotion must be an integer');
  const promotionConfidenceThreshold = validCount(options.promotionConfidenceThreshold, 'promotionConfidenceThreshold', DEFAULT_PROMOTION_CONFIDENCE_THRESHOLD, 0, 1);
  const degradationMisledLowerBound = validCount(options.degradationMisledLowerBound, 'degradationMisledLowerBound', DEFAULT_DEGRADATION_MISLED_LOWER_BOUND, 0, 1);
  const lowerQuantile = validCount(options.lowerQuantile, 'lowerQuantile', DEFAULT_POSTERIOR_LOWER_QUANTILE, 0.000001, 0.499999);
  const inContext = attributions.filter((attribution) => attribution.versionId === memoryVersionId && (includeOffline || attribution.executionContext === 'online'));
  // Exposure cost-only (no observed use, no effect or verification evidence) is a cost flag,
  // never evidence of lowered value/confidence, so it does not enter the Dirichlet trial counts.
  const relevant = inContext.filter((attribution) => !(
    !attribution.weakUpdate && attribution.costFlag.costFlag && attribution.effectLabel === 'unknown'
    && attribution.effectEvidence === 'none' && attribution.verificationRefs.length === 0
  ));
  const hardAttributions = relevant.filter((attribution) => !attribution.weakUpdate);
  const weakAttributions = relevant.filter((attribution) => attribution.weakUpdate);
  const hardGroups = groupTrials(hardAttributions);
  const weakGroups = groupTrials(weakAttributions);
  const counts = emptyCounts();
  const weakCounts = emptyCounts();
  const trialsDetail: MemoryTrialDetail[] = [];
  for (const group of hardGroups) {
    const classification = classifyHardTrial(group.attributions);
    addCount(counts, classification);
    trialsDetail.push({
      key: `${memoryVersionId}|${group.independenceKey}|${group.taskId ?? 'no-task'}`,
      taskId: group.taskId, memoryVersionId, independenceKey: group.independenceKey,
      discount: group.discount, classification, attributionIds: group.attributions.map((item) => item.id),
      sharedCredit: false, weak: false,
    });
  }
  for (const group of weakGroups) {
    const classification = classifyWeakTrial(group.attributions);
    addCount(weakCounts, classification);
    trialsDetail.push({
      key: `weak|${memoryVersionId}|${group.independenceKey}|${group.taskId ?? 'no-task'}`,
      taskId: group.taskId, memoryVersionId, independenceKey: group.independenceKey,
      discount: group.discount, classification, attributionIds: group.attributions.map((item) => item.id),
      sharedCredit: false, weak: true,
    });
  }
  const posterior = dirichletPosteriorSummary(counts, lowerQuantile);
  const sumD = hardGroups.reduce((sum, group) => sum + group.discount, 0);
  const sumD2 = hardGroups.reduce((sum, group) => sum + group.discount * group.discount, 0);
  const nEff = sumD2 > 0 ? (sumD * sumD) / sumD2 : 0;
  const trials = hardGroups.length;
  const weakTrials = weakGroups.length;
  const promotionEligible = trials > 0 && nEff >= minIndependentTrialsForPromotion && posterior.confidence >= promotionConfidenceThreshold;
  const degradationEligible = posterior.misledLowerBound >= degradationMisledLowerBound;
  return {
    memoryVersionId, counts, weakCounts, posteriorAlpha: posterior.alpha,
    memoryValue: posterior.memoryValue, confidence: posterior.confidence,
    misledMean: posterior.misledMean, misledLowerBound: posterior.misledLowerBound,
    trials, weakTrials, nEff, priorOnly: trials === 0, includeOffline,
    thresholds: { minIndependentTrialsForPromotion, promotionConfidenceThreshold, degradationMisledLowerBound, lowerQuantile },
    promotionEligible, degradationEligible, establishedEligible: promotionEligible,
    weakUpdateOnly: trials === 0 && weakTrials > 0,
    trialsDetail, method: 'dirichlet-4class', policyVersion: RECALL_CREDIT_POLICY_VERSION,
  };
}

export { DEFAULT_MIN_INDEPENDENT_TRIALS, DEFAULT_PROMOTION_CONFIDENCE_THRESHOLD, DEFAULT_DEGRADATION_MISLED_LOWER_BOUND, DEFAULT_POSTERIOR_LOWER_QUANTILE };

export interface CreditAllocationInput {
  readonly outcomeRef: string;
  readonly y: 1 | 0 | -1;
  readonly attributions: readonly RecallAttribution[];
  readonly preregisteredCoalition?: boolean | undefined;
  readonly sharedCoalitionShares?: Readonly<Record<string, number>> | null | undefined;
}
export interface CreditAllocationEntry {
  readonly attribution: RecallAttribution;
  readonly signal: MemoryCreditSignal;
  readonly weight: number;
  readonly share: number;
  readonly independence: number;
  readonly credit: number;
  readonly method: MemoryCreditMethod;
  readonly sharedCredit: boolean;
  readonly confidenceReduction: number;
  readonly rationale: string;
}
export interface CreditAllocationResult {
  readonly y: 1 | 0 | -1;
  readonly method: string;
  readonly entries: readonly CreditAllocationEntry[];
  readonly skipped: readonly MemoryCreditSkipped[];
}

function skippedEntry(attribution: RecallAttribution, reason: string): MemoryCreditSkipped {
  return { logicalId: attribution.logicalId, memoryVersionId: attribution.versionId, reason };
}
function clipCredit(value: number): number { return Math.min(1, Math.max(-1, value)); }

export function allocateMemoryCredit(input: CreditAllocationInput): CreditAllocationResult {
  if (input.y === 0) return { y: 0, method: 'none', entries: [], skipped: [] };
  const skipped: MemoryCreditSkipped[] = [];
  const eligible: RecallAttribution[] = [];
  for (const attribution of input.attributions) {
    if (attribution.weakUpdate) { skipped.push(skippedEntry(attribution, 'weak-update-never-credit')); continue; }
    const matchesSignal = input.y === 1
      ? attribution.effectLabel === 'supported'
      : attribution.effectLabel === 'misled' && attribution.memoryDefect && attribution.highConfidence;
    const strongEvidence = attribution.effectEvidence === 'evidential' || attribution.effectEvidence === 'interventional';
    if (matchesSignal && strongEvidence && attribution.creditEligible) eligible.push(attribution);
    else skipped.push(skippedEntry(attribution, matchesSignal ? 'not-credit-eligible' : 'not-credited-signal'));
  }
  // Same pre-registered independence key within one outcome counts once.
  const unique: RecallAttribution[] = [];
  const seenKeys = new Set<string>();
  for (const attribution of eligible) {
    const key = `${attribution.versionId}|${attribution.independenceKey}`;
    if (seenKeys.has(key)) { skipped.push(skippedEntry(attribution, 'duplicate-independence-key')); continue; }
    seenKeys.add(key);
    unique.push(attribution);
  }
  const signal: MemoryCreditSignal = input.y === 1 ? 'supported' : 'misled_memory_defect';
  // (1) Qualified interventional targeting takes precedence and excludes use-anchor credit for the same outcome.
  const interventional = unique.filter((attribution) => attribution.effectEvidence === 'interventional' && attribution.effect.causal && attribution.effect.identified);
  if (interventional.length > 0) {
    const byVersion = new Map<string, RecallAttribution>();
    for (const attribution of unique) {
      if (!interventional.includes(attribution)) { skipped.push(skippedEntry(attribution, 'interventional-targeting-priority')); continue; }
      if (byVersion.has(attribution.versionId)) { skipped.push(skippedEntry(attribution, 'duplicate-target-version')); continue; }
      byVersion.set(attribution.versionId, attribution);
    }
    const targets = [...byVersion.entries()];
    let shares = new Map<string, number>();
    let sharedCredit = false;
    if (targets.length === 1) {
      shares.set(targets[0]![1].versionId, 1);
    } else {
      let usedPreregistered = false;
      if (input.preregisteredCoalition === true && input.sharedCoalitionShares !== undefined && input.sharedCoalitionShares !== null) {
        const rawShares = input.sharedCoalitionShares;
        let total = 0; let valid = true;
        for (const [, attribution] of targets) {
          const value = rawShares[attribution.versionId];
          if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) { valid = false; break; }
          total += value;
        }
        if (valid && total > 0) {
          usedPreregistered = true;
          sharedCredit = Math.abs(total - 1) > 1e-9;
          for (const [, attribution] of targets) shares.set(attribution.versionId, (rawShares[attribution.versionId] as number) / total);
        }
      }
      if (!usedPreregistered) {
        sharedCredit = true;
        for (const [, attribution] of targets) shares.set(attribution.versionId, 1 / targets.length);
      }
    }
    const method: MemoryCreditMethod = targets.length === 1 ? 'interventional-target' : 'interventional-coalition';
    const entries: CreditAllocationEntry[] = targets.map(([versionId, attribution]) => {
      const share = shares.get(versionId) ?? 0;
      const credit = clipCredit(input.y * share * attribution.independence);
      return {
        attribution, signal, weight: 1, share, independence: attribution.independence, credit, method,
        sharedCredit, confidenceReduction: sharedCredit ? 0.8 : 1,
        rationale: sharedCredit
          ? 'qualified interventional target; unregistered coalition uses equal share and shared-credit confidence reduction'
          : 'qualified interventional target shared only inside the targeting set (no use-anchor bonus)',
      };
    });
    return { y: input.y, method, entries, skipped };
  }
  // (2) Otherwise share only among observed-use anchors weighted by u(m).
  const useAnchors: { attribution: RecallAttribution; weight: number }[] = [];
  for (const attribution of unique) {
    if (!attribution.use.observedUse) { skipped.push(skippedEntry(attribution, 'no-use-anchor')); continue; }
    const weight = computeUseWeight(attribution.use.useEvidence, attribution.use.selfReportedOnly);
    if (weight <= 0) { skipped.push(skippedEntry(attribution, 'no-use-anchor')); continue; }
    useAnchors.push({ attribution, weight });
  }
  if (useAnchors.length === 0) return { y: input.y, method: 'none', entries: [], skipped };
  const byVersion = new Map<string, { attribution: RecallAttribution; weight: number }>();
  for (const candidate of useAnchors) {
    const existing = byVersion.get(candidate.attribution.versionId);
    if (existing === undefined) { byVersion.set(candidate.attribution.versionId, candidate); continue; }
    skipped.push(skippedEntry(candidate.attribution, 'duplicate-target-version'));
    if (candidate.weight > existing.weight) byVersion.set(candidate.attribution.versionId, candidate);
  }
  const anchors = [...byVersion.values()];
  const totalWeight = anchors.reduce((sum, entry) => sum + entry.weight, 0);
  const entries: CreditAllocationEntry[] = anchors.map(({ attribution, weight }) => {
    const share = weight / totalWeight;
    const credit = clipCredit(input.y * share * attribution.independence);
    return {
      attribution, signal, weight, share, independence: attribution.independence, credit, method: 'use-anchors',
      sharedCredit: false, confidenceReduction: 1,
      rationale: `use-anchor share proportional to u(m)=${weight} with independence ${attribution.independence}; credit=y*share*independence clipped to [-1,1]`,
    };
  });
  return { y: input.y, method: 'use-anchors', entries, skipped };
}
