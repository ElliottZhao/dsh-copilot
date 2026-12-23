/** Spec #37 T15: frozen R0 autonomy-budget thresholds, sliding-window evaluation and shared policy-state input. */
import type { MemoryScopeInput } from './contracts.ts';
import { betaQuantile } from './recall-credit-math.ts';
import { computeAutonomyScale, type AutonomyState } from './promotion-policy-contracts.ts';

export const AUTONOMY_TRIAL_OUTCOMES = ['supported', 'misled_memory_defect', 'neutral', 'unknown'] as const;
export type AutonomyTrialOutcome = (typeof AUTONOMY_TRIAL_OUTCOMES)[number];

export interface AutonomyTrial {
  readonly trialKey: string;
  readonly outcome: AutonomyTrialOutcome;
  readonly occurredAt?: string | undefined;
}

/** R0-frozen thresholds/window for autonomy budget. Do not tune from the same evaluation windows. */
export const AUTONOMY_BUDGET_R0_CONFIG = Object.freeze({
  policyVersion: 'memory-autonomy-budget/r0-v1',
  windowSize: 100,
  tauLow: 0.3,
  tauHigh: 0.8,
  reliabilityThreshold: 0.4,
  consecutiveLowWindowsLimit: 2,
  harmRatePauseThreshold: 0.05,
  freezeRollbackThreshold: 0.25,
  freezeCalibrationDriftThreshold: 0.1,
  lcbConfidence: 0.95,
  thresholdsFrozen: true,
});
export type AutonomyBudgetConfig = typeof AUTONOMY_BUDGET_R0_CONFIG;

export interface AutonomyBudgetWindowInput {
  readonly trials: readonly AutonomyTrial[];
  readonly frozen?: boolean | undefined;
  readonly freezeFactor?: number | undefined;
  readonly rollbackRate?: number | null | undefined;
  readonly calibrationDrift?: number | null | undefined;
}

export interface AutonomyBudgetWindowResult {
  readonly policyVersion: string;
  readonly windowSize: number;
  readonly inputTrials: number;
  readonly uniqueTrials: number;
  readonly duplicateTrialKeys: number;
  readonly excludedBeforeWindow: number;
  readonly counts: Readonly<Record<AutonomyTrialOutcome, number>>;
  readonly knownTrials: number;
  readonly unknownTrials: number;
  readonly unknownRate: number | null;
  readonly reliabilityEstimate: number | null;
  readonly reliabilityLcb: number | null;
  readonly harmRate: number | null;
  readonly rollbackRate: number | null;
  readonly calibrationDrift: number | null;
  readonly freezeFactor: number;
  readonly frozen: boolean;
  readonly reliabilityTerm: number;
  readonly harmTerm: number;
  readonly tauLow: number;
  readonly tauHigh: number;
  readonly autonomyScale: number;
  readonly lowReliability: boolean;
  readonly harmRateExceeded: boolean;
  readonly insufficientEvidence: boolean;
  readonly thresholdsFrozen: true;
  readonly lcbMethod: string;
}

export interface AutonomyBudgetWindowApplyInput extends AutonomyBudgetWindowInput {
  readonly scope: MemoryScopeInput;
  readonly source?: string | undefined;
  readonly windowKey: string;
}

export interface AutonomyBudgetWindowApplyResult {
  readonly window: AutonomyBudgetWindowResult;
  readonly state: AutonomyState;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** One-sided 95% Clopper-Pearson lower bound for a binomial success count (0 successes -> 0). */
export function binomialLowerBound(successes: number, trials: number, alpha = 0.05): number | null {
  if (!Number.isFinite(successes) || !Number.isFinite(trials) || trials <= 0) return null;
  const k = Math.min(trials, Math.max(0, Math.trunc(successes)));
  if (k === 0) return 0;
  if (k >= trials) return Math.pow(alpha, 1 / trials);
  return clamp01(betaQuantile(alpha, k, trials - k + 1));
}

export function evaluateAutonomyBudgetWindow(input: AutonomyBudgetWindowInput, config: AutonomyBudgetConfig = AUTONOMY_BUDGET_R0_CONFIG): AutonomyBudgetWindowResult {
  const windowSize = Math.max(1, Math.trunc(config.windowSize));
  const trials: readonly AutonomyTrial[] = Array.isArray(input?.trials) ? input.trials : [];
  // Deduplicate independent trials by trialKey; harm dominates for the same key so a repeated
  // exposure can never turn a harmful trial into a positive one.
  const precedence: Record<AutonomyTrialOutcome, number> = { unknown: 0, neutral: 1, supported: 2, misled_memory_defect: 3 };
  const byKey = new Map<string, AutonomyTrialOutcome>();
  let duplicates = 0;
  for (const trial of trials) {
    if (trial === null || typeof trial !== 'object' || typeof trial.trialKey !== 'string' || trial.trialKey.trim().length === 0) continue;
    if (!(AUTONOMY_TRIAL_OUTCOMES as readonly string[]).includes(trial.outcome)) continue;
    const key = trial.trialKey.trim();
    const previous = byKey.get(key);
    if (previous !== undefined) duplicates += 1;
    if (previous === undefined || precedence[trial.outcome] > precedence[previous]) byKey.set(key, trial.outcome);
  }
  const unique = [...byKey.values()];
  const windowed = unique.slice(-windowSize);
  const excludedBeforeWindow = unique.length - windowed.length;
  const counts: Record<AutonomyTrialOutcome, number> = { supported: 0, misled_memory_defect: 0, neutral: 0, unknown: 0 };
  for (const outcome of windowed) counts[outcome] += 1;
  const knownTrials = counts.supported + counts.misled_memory_defect + counts.neutral;
  const total = windowed.length;
  const reliabilityEstimate = knownTrials > 0 ? counts.supported / knownTrials : null;
  const alpha = 1 - config.lcbConfidence;
  const reliabilityLcb = knownTrials > 0 ? binomialLowerBound(counts.supported, knownTrials, alpha) : null;
  const harmRate = knownTrials > 0 ? counts.misled_memory_defect / knownTrials : null;
  const rollbackRate = finiteOrNull(input.rollbackRate);
  const calibrationDrift = finiteOrNull(input.calibrationDrift);
  const explicitFreeze = finiteOrNull(input.freezeFactor);
  let freezeFactor: number;
  if (explicitFreeze !== null) freezeFactor = clamp01(explicitFreeze);
  else if (input.frozen === true) freezeFactor = 0;
  else if (rollbackRate !== null && rollbackRate > config.freezeRollbackThreshold) freezeFactor = 0;
  else if (calibrationDrift !== null && calibrationDrift > config.freezeCalibrationDriftThreshold) freezeFactor = 0;
  else freezeFactor = 1;
  const effectiveLcb = reliabilityLcb ?? 0;
  const effectiveHarm = harmRate ?? 0;
  const autonomyScale = computeAutonomyScale({
    reliabilityLcb: effectiveLcb, harmRate: effectiveHarm, freezeFactor,
    tauLow: config.tauLow, tauHigh: config.tauHigh,
  });
  const reliabilityTerm = Math.min(1, Math.max(0, (effectiveLcb - config.tauLow) / (config.tauHigh - config.tauLow)));
  const harmTerm = clamp01(1 - effectiveHarm);
  return {
    policyVersion: config.policyVersion,
    windowSize, inputTrials: trials.length, uniqueTrials: unique.length,
    duplicateTrialKeys: duplicates, excludedBeforeWindow,
    counts, knownTrials, unknownTrials: counts.unknown,
    unknownRate: total > 0 ? counts.unknown / total : null,
    reliabilityEstimate, reliabilityLcb, harmRate, rollbackRate, calibrationDrift,
    freezeFactor, frozen: input.frozen === true,
    reliabilityTerm, harmTerm, tauLow: config.tauLow, tauHigh: config.tauHigh,
    autonomyScale, lowReliability: reliabilityLcb !== null && reliabilityLcb < config.reliabilityThreshold,
    harmRateExceeded: harmRate !== null && harmRate > config.harmRatePauseThreshold,
    insufficientEvidence: knownTrials === 0,
    thresholdsFrozen: true,
    lcbMethod: 'one-sided-clopper-pearson',
  };
}
