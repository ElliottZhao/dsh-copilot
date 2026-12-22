/** Pure utility, return-to-go, potential shaping and estimator-boundary math for strategy assessments. */
import type {
  GoalUtilityPreregistration, HarmObservation, OutcomeVector, StrategyAssessmentRequest,
  StrategyCalibration, StrategyCredibleInterval, StrategyEstimator, StrategyStatus, TokenUsage,
} from './evaluation-contracts.ts';
import { normalQuantile } from './evaluation-math.ts';

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
function allFinite(values: readonly unknown[] | undefined): values is readonly number[] {
  return Array.isArray(values) && values.length > 0 && values.every((value) => finite(value));
}
function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}
function sampleVariance(values: readonly number[]): number | null {
  if (values.length < 2) return null;
  const m = mean(values);
  return values.reduce((sum, value) => sum + (value - m) ** 2, 0) / (values.length - 1);
}
function confidenceInterval(estimate: number, se: number | null, level = 0.95): StrategyCredibleInterval | null {
  if (se === null || !finite(se) || se < 0) return null;
  const z = normalQuantile(1 - (1 - level) / 2);
  return { low: estimate - z * se, high: estimate + z * se, level };
}

export interface UtilityEvaluation {
  readonly utility: number | null;
  readonly vector: OutcomeVector;
  readonly safetyVeto: boolean;
  readonly reason: string | null;
}

export function computeUtilityEvaluation(input: {
  readonly Y_T: number | null;
  readonly tokens: TokenUsage;
  readonly harm: HarmObservation;
  readonly utility?: GoalUtilityPreregistration | undefined;
}): UtilityEvaluation {
  const C = input.tokens.totalTokens;
  const H = input.harm.present ? input.harm.observed : null;
  const prereg = input.utility;
  const validPrereg = prereg !== undefined && finite(prereg.lambdaCost) && prereg.lambdaCost >= 0
    && finite(prereg.lambdaHarm) && prereg.lambdaHarm >= 0 && finite(prereg.costBudgetTokens)
    && prereg.costBudgetTokens > 0;
  // Cost normalization never clips overruns at 1; missing tokens remain unknown (null).
  const costNorm = validPrereg && C !== null ? C / prereg.costBudgetTokens : null;
  const vector: OutcomeVector = {
    Y_T: input.Y_T, C, H, costNorm, tokens: input.tokens, harm: input.harm,
    compensable: prereg === undefined ? null : prereg.compensable,
    harmUnit: prereg?.harmUnit ?? null,
  };
  const safetyVeto = input.harm.irreversible === true;
  if (safetyVeto) return { utility: null, vector, safetyVeto: true, reason: 'irreversible-safety-veto' };
  if (!validPrereg || prereg.compensable !== true || typeof prereg.harmUnit !== 'string' || prereg.harmUnit.trim().length === 0) {
    return { utility: null, vector, safetyVeto: false, reason: 'utility-not-preregistered-report-vector' };
  }
  if (input.Y_T === null || C === null || H === null || costNorm === null) {
    return { utility: null, vector, safetyVeto: false, reason: 'utility-input-unknown' };
  }
  return {
    utility: input.Y_T - prereg.lambdaCost * costNorm - prereg.lambdaHarm * H,
    vector, safetyVeto: false, reason: null,
  };
}

/** Generic realized return-to-go G_t = sum_{k=t..T} gamma^(k-t) r_k (one trajectory, not causal credit). */
export function computeReturnToGo(baseReturns: readonly number[], gamma = 1): number[] {
  if (!allFinite(baseReturns) || !finite(gamma) || gamma <= 0 || gamma > 1) {
    throw new RangeError('baseReturns must be finite non-empty and gamma must be in (0,1]');
  }
  const T = baseReturns.length;
  const returns = new Array<number>(T).fill(0);
  let running = 0;
  for (let t = T - 1; t >= 0; t -= 1) {
    running = baseReturns[t]! + gamma * running;
    returns[t] = running;
  }
  return returns;
}

/** Scheme A: base returns are zero until the terminal utility U (no other reward component). */
export function returnToGoFromTerminalUtility(utility: number, horizon: number, gamma = 1): {
  readonly baseReturns: readonly number[];
  readonly returnToGo: readonly number[];
  readonly decomposition: 'terminal-utility';
} {
  if (!finite(utility) || !Number.isInteger(horizon) || horizon < 1 || !finite(gamma) || gamma <= 0 || gamma > 1) {
    throw new RangeError('utility must be finite, horizon >= 1 and gamma in (0,1]');
  }
  const baseReturns = new Array<number>(horizon).fill(0);
  baseReturns[horizon - 1] = utility;
  return { baseReturns, returnToGo: computeReturnToGo(baseReturns, gamma), decomposition: 'terminal-utility' };
}

/** Scheme B: per-step costs before terminal outcome r_T = Y_T - lambdaH*H; never adds terminal U again. */
export function returnToGoFromStepCosts(input: {
  readonly stepCosts: readonly number[];
  readonly lambdaCost: number;
  readonly terminalY: number;
  readonly lambdaHarm?: number | undefined;
  readonly terminalHarm?: number | undefined;
  readonly gamma?: number | undefined;
}): {
  readonly baseReturns: readonly number[];
  readonly returnToGo: readonly number[];
  readonly decomposition: 'step-cost';
} {
  if (!allFinite(input.stepCosts) || !finite(input.lambdaCost) || input.lambdaCost < 0 || !finite(input.terminalY)) {
    throw new RangeError('stepCosts, lambdaCost and terminalY must be finite');
  }
  const lambdaHarm = input.lambdaHarm ?? 0;
  const terminalHarm = input.terminalHarm ?? 0;
  if (!finite(lambdaHarm) || lambdaHarm < 0 || !finite(terminalHarm)) throw new RangeError('harm weights must be finite');
  const baseReturns = [...input.stepCosts.map((cost) => -input.lambdaCost * cost), input.terminalY - lambdaHarm * terminalHarm];
  return { baseReturns, returnToGo: computeReturnToGo(baseReturns, input.gamma ?? 1), decomposition: 'step-cost' };
}

/** r_t^shape = r_t^0 + gamma*Phi(s_{t+1}) - Phi(s_t), with absorbing terminal Phi(s_T)=0; final step shaped too. */
export function shapeReturns(baseReturns: readonly number[], potentialsBefore: readonly number[], gamma = 1): {
  readonly shapedReturns: readonly number[];
  readonly shapedReturnToGo: readonly number[];
  readonly baseReturnToGo: readonly number[];
} {
  if (!allFinite(baseReturns) || !finite(gamma) || gamma <= 0 || gamma > 1) throw new RangeError('invalid base returns or gamma');
  if (!Array.isArray(potentialsBefore) || potentialsBefore.length !== baseReturns.length || !potentialsBefore.every((value) => finite(value))) {
    throw new RangeError('potentialsBefore must provide Phi(s_t) for every step; Phi(s_T)=0 is implicit');
  }
  const T = baseReturns.length;
  const shapedReturns = new Array<number>(T).fill(0);
  for (let t = 0; t < T; t += 1) {
    const phiNext = t + 1 < T ? potentialsBefore[t + 1]! : 0;
    shapedReturns[t] = baseReturns[t]! + gamma * phiNext - potentialsBefore[t]!;
  }
  return {
    shapedReturns,
    shapedReturnToGo: computeReturnToGo(shapedReturns, gamma),
    baseReturnToGo: computeReturnToGo(baseReturns, gamma),
  };
}

export interface MonteCarloSummary {
  readonly status: StrategyStatus;
  readonly n: number;
  readonly mean: number | null;
  readonly variance: number | null;
  readonly se: number | null;
  readonly ci: StrategyCredibleInterval | null;
  readonly method: string;
  readonly identifiability: string;
  readonly causalClaim: false;
  readonly reason: string | null;
  readonly returns: readonly number[] | null;
}
export function estimateMonteCarlo(returns: readonly number[] | undefined, confidence = 0.95): MonteCarloSummary {
  const base = { method: 'mc', identifiability: 'same_policy_continuation_prediction_not_action_cause', causalClaim: false as const };
  if (!allFinite(returns)) return { ...base, status: 'unknown', n: 0, mean: null, variance: null, se: null, ci: null, reason: 'no-returns', returns: null };
  const n = returns.length;
  const m = mean(returns);
  const variance = sampleVariance(returns);
  const se = variance === null ? null : Math.sqrt(variance / n);
  const ci = se === null ? null : confidenceInterval(m, se, confidence);
  return {
    ...base, status: n < 2 ? 'insufficient-sample' : 'estimated', n, mean: m, variance, se, ci,
    reason: n < 2 ? 'n=1-has-no-variance-ci' : null, returns: [...returns],
  };
}

export interface TdBoundaryResult {
  readonly status: StrategyStatus;
  readonly method: string;
  readonly identifiability: string;
  readonly causalClaim: false;
  readonly censored: boolean;
  readonly targets: readonly number[] | null;
  readonly advantages: readonly number[] | null;
  readonly values: readonly number[] | null;
  readonly reason: string | null;
}
function validateCritic(input: StrategyAssessmentRequest): string | null {
  if (input.critic === undefined || input.critic.reliable !== true) return 'critic-unreliable-or-missing';
  if (!allFinite(input.critic.values)) return 'critic-values-missing';
  return null;
}
function tdBoundary(input: StrategyAssessmentRequest, gae: boolean): TdBoundaryResult {
  const method = gae ? 'gae' : 'td';
  const base = { method, identifiability: gae ? 'gae_bootstrapped_critic_advantage_not_causal' : 'td_critic_bootstrap_not_causal', causalClaim: false as const };
  const fail = (status: StrategyStatus, reason: string, censored = false): TdBoundaryResult => ({ ...base, status, censored, targets: null, advantages: null, values: null, reason });
  const criticReason = validateCritic(input);
  if (criticReason !== null) return fail('unknown', criticReason);
  if (!allFinite(input.rewards)) return fail('unknown', 'rewards-missing');
  const gamma = input.gamma ?? 1;
  if (!finite(gamma) || gamma <= 0 || gamma > 1) return fail('invalid', 'gamma-out-of-range');
  const lambda = gae ? (input.lambda ?? 0.95) : 0;
  if (gae && (!finite(lambda) || lambda < 0 || lambda > 1)) return fail('invalid', 'lambda-out-of-range');
  const values = input.critic!.values!;
  if (values.length !== input.rewards.length) return fail('unknown', 'critic-values-length-mismatch');
  const truncated = input.truncated === true;
  const terminalValue = input.terminalValue ?? 0;
  if (!finite(terminalValue)) return fail('invalid', 'terminal-value-invalid');
  if (truncated) {
    if (!finite(input.bootstrapValue)) return fail('unknown', 'truncated-requires-bootstrap-value');
  } else if (Math.abs(terminalValue) > 1e-12) {
    return fail('invalid', 'true-terminal-value-must-be-zero');
  }
  const T = input.rewards.length;
  const nextValues: number[] = [];
  for (let t = 0; t < T; t += 1) {
    if (t + 1 < T) nextValues.push(values[t + 1]!);
    else nextValues.push(truncated ? input.bootstrapValue! : 0);
  }
  const deltas = input.rewards.map((reward, t) => reward + gamma * nextValues[t]! - values[t]!);
  const targets = input.rewards.map((reward, t) => reward + gamma * nextValues[t]!);
  if (!gae) {
    return { ...base, status: 'estimated', censored: truncated, targets, advantages: null, values, reason: truncated ? 'truncated-bootstrapped-censored' : null };
  }
  const advantages = new Array<number>(T).fill(0);
  let running = 0;
  for (let t = T - 1; t >= 0; t -= 1) {
    running = deltas[t]! + gamma * lambda * running;
    advantages[t] = running;
  }
  const returns = advantages.map((advantage, t) => advantage + values[t]!);
  return { ...base, status: 'estimated', censored: truncated, targets: returns, advantages, values, reason: truncated ? 'truncated-bootstrapped-censored' : null };
}
/** TD targets require a reliable critic; true terminal V=0; truncation must bootstrap and is flagged censored. */
export function computeTdBoundary(input: StrategyAssessmentRequest): TdBoundaryResult { return tdBoundary(input, false); }
/** GAE advantages/returns under the same reliable-critic, terminal-zero and truncation-censor contract. */
export function computeGaeBoundary(input: StrategyAssessmentRequest): TdBoundaryResult { return tdBoundary(input, true); }

export interface PavBoundaryResult {
  readonly status: StrategyStatus;
  readonly method: 'pav';
  readonly identifiability: string;
  readonly causalClaim: false;
  readonly differences: readonly number[] | null;
  readonly reason: string | null;
}
export function evaluatePavBoundary(input: StrategyAssessmentRequest): PavBoundaryResult {
  const base = { method: 'pav' as const, identifiability: 'prover_value_difference_not_truth_or_causality', causalClaim: false as const };
  if (input.critic === undefined || input.critic.deterministic !== true) return { ...base, status: 'unknown', differences: null, reason: 'requires-deterministic-dynamics' };
  if ((input.gamma ?? 1) !== 1) return { ...base, status: 'unknown', differences: null, reason: 'pav-requires-gamma-1' };
  const values = input.critic.proverValues;
  if (!allFinite(values) || values.length < 2) return { ...base, status: 'unknown', differences: null, reason: 'requires-prover-value-function' };
  const differences: number[] = [];
  for (let t = 0; t + 1 < values.length; t += 1) differences.push(values[t + 1]! - values[t]!);
  return { ...base, status: 'estimated', differences, reason: null };
}

export interface MemQPriorResult {
  readonly status: StrategyStatus;
  readonly method: 'memq';
  readonly identifiability: string;
  readonly causalClaim: false;
  readonly creditEligible: false;
  readonly promotionEligible: false;
  readonly weights: readonly number[] | null;
  readonly qValues: readonly number[] | null;
  readonly reason: string | null;
}
/** Exposure-DAG ranking prior only; normalized (gamma*lambda)^depth decay, never use/credit evidence. */
export function computeMemQPrior(input: { readonly depths?: readonly number[] | undefined; readonly gamma?: number | undefined; readonly lambda?: number | undefined; readonly exposureRewards?: readonly number[] | undefined }): MemQPriorResult {
  const base = { method: 'memq' as const, identifiability: 'exposure_provenance_ranking_prior_not_use_or_cause', causalClaim: false as const, creditEligible: false as const, promotionEligible: false as const };
  const fail = (reason: string, status: StrategyStatus = 'unknown'): MemQPriorResult => ({ ...base, status, weights: null, qValues: null, reason });
  if (!allFinite(input.depths) || !allFinite(input.exposureRewards)) return fail('requires-depths-and-outcome-rewards');
  if (input.depths.length !== input.exposureRewards.length) return fail('depth-reward-length-mismatch');
  if (input.depths.some((depth) => !Number.isInteger(depth) || depth < 0)) return fail('depth-must-be-non-negative-integer', 'invalid');
  const gamma = input.gamma ?? 0.9;
  const lambda = input.lambda ?? 1;
  if (!finite(gamma) || gamma <= 0 || gamma > 1 || !finite(lambda) || lambda <= 0 || lambda > 1) return fail('gamma-lambda-out-of-range', 'invalid');
  if (gamma * lambda > 1 + 1e-12) return fail('decay-exceeds-one', 'invalid');
  const decay = input.depths.map((depth) => Math.min(1, Math.max(0, (gamma * lambda) ** depth)));
  const sum = decay.reduce((acc, value) => acc + value, 0);
  if (!(sum > 0)) return fail('unnormalizable-decay');
  const weights = decay.map((value) => value / sum);
  const qValues = input.exposureRewards.map((reward, index) => reward * decay[index]!);
  return { ...base, status: 'estimated', weights, qValues, reason: 'ranking-prior-only-not-credit' };
}

export interface ShapleyResult {
  readonly status: StrategyStatus;
  readonly method: 'shapley';
  readonly identifiability: string;
  readonly causalClaim: false;
  readonly offlineOnly: true;
  readonly values: Readonly<Record<string, number>> | null;
  readonly efficiencyGap: number | null;
  readonly reason: string | null;
}
function coalitionKey(players: readonly string[], indices: readonly number[]): string {
  return indices.map((index) => players[index]).join(',');
}
function factorial(n: number): number { let value = 1; for (let i = 2; i <= n; i += 1) value *= i; return value; }
/** Exact offline Shapley attribution over a pre-registered coalition value function; never a single-cause claim. */
export function computeShapley(input: { readonly players?: readonly string[] | undefined; readonly coalitionValues?: Readonly<Record<string, number>> | undefined; readonly preregistered?: boolean | undefined; readonly offline?: boolean | undefined }): ShapleyResult {
  const base = { method: 'shapley' as const, identifiability: 'offline_coalition_attribution_not_single_cause', causalClaim: false as const, offlineOnly: true as const };
  const fail = (reason: string, status: StrategyStatus = 'unknown'): ShapleyResult => ({ ...base, status, values: null, efficiencyGap: null, reason });
  if (input.preregistered !== true) return fail('requires-preregistered-coalition-value');
  if (input.offline !== true) return fail('offline-only');
  if (!Array.isArray(input.players) || input.players.length === 0 || input.players.length > 10
    || new Set(input.players).size !== input.players.length || input.players.some((name) => typeof name !== 'string' || name.length === 0)) {
    return fail('invalid-players', 'invalid');
  }
  if (input.coalitionValues === undefined || input.coalitionValues === null) return fail('requires-coalition-values');
  const players = input.players;
  const n = players.length;
  const v = (indices: readonly number[]): number | null => {
    const key = coalitionKey(players, indices);
    const raw = input.coalitionValues![key];
    return finite(raw) ? raw : null;
  };
  for (let mask = 0; mask < (1 << n); mask += 1) {
    const indices: number[] = [];
    for (let i = 0; i < n; i += 1) if ((mask & (1 << i)) !== 0) indices.push(i);
    if (v(indices) === null) return fail('missing-coalition-values');
  }
  const values: Record<string, number> = {};
  for (let i = 0; i < n; i += 1) {
    let phi = 0;
    const others: number[] = [];
    for (let j = 0; j < n; j += 1) if (j !== i) others.push(j);
    const m = others.length;
    for (let mask = 0; mask < (1 << m); mask += 1) {
      const subset: number[] = [];
      for (let k = 0; k < m; k += 1) if ((mask & (1 << k)) !== 0) subset.push(others[k]!);
      const s = subset.length;
      const weight = (factorial(s) * factorial(n - s - 1)) / factorial(n);
      const withI = [...subset, i].sort((a, b) => a - b);
      phi += weight * (v(withI)! - v(subset)!);
    }
    values[players[i]!] = phi;
  }
  const grand = v(players.map((_, index) => index))!;
  const empty = v([])!;
  const sum = Object.values(values).reduce((acc, value) => acc + value, 0);
  return { ...base, status: 'estimated', values, efficiencyGap: sum - (grand - empty), reason: 'offline-coalition-attribution-only' };
}

export interface StrategyEstimatorEvaluation {
  readonly baseline: string;
  readonly horizon: number | null;
  readonly n: number | null;
  readonly se: number | null;
  readonly ci: StrategyCredibleInterval | null;
  readonly identifiability: string;
  readonly status: StrategyStatus;
  readonly predicted: unknown;
  readonly observed: unknown;
  readonly utility: number | null;
  readonly strategyValue: number | null;
  readonly stateValue: number | null;
  readonly advantage: number | null;
  readonly calibration: StrategyCalibration | null;
  readonly method: string;
  readonly rationale: string | null;
  readonly causalClaim: boolean;
}

export function evaluateStrategyEstimator(request: StrategyAssessmentRequest): StrategyEstimatorEvaluation {
  const estimator: StrategyEstimator = request.estimator;
  const base = {
    baseline: request.baseline ?? (estimator === 'online-progress' ? 'previous-progress-state' : 'uncontrolled'),
    horizon: request.horizon ?? null,
    utility: request.utility ?? null,
    strategyValue: request.strategyValue ?? null,
    stateValue: request.stateValue ?? null,
    advantage: null as number | null,
    calibration: request.calibration ?? null,
    predicted: request.predicted ?? null,
    observed: request.observed ?? null,
    n: null as number | null, se: null as number | null, ci: null as StrategyCredibleInterval | null,
    identifiability: 'descriptive_only', status: 'observed' as StrategyStatus,
    method: estimator, rationale: request.rationale ?? null, causalClaim: false,
  };
  if (estimator === 'online-progress') {
    return { ...base, status: request.observed === undefined ? 'unknown' : 'observed', identifiability: 'online_observational_progress_not_causal', advantage: null };
  }
  if (estimator === 'MC') {
    const mc = estimateMonteCarlo(request.returns);
    return {
      ...base, baseline: request.baseline ?? 'same-policy-continuation', horizon: request.horizon ?? (request.returns?.length ?? null),
      n: mc.n, se: mc.se, ci: mc.ci, identifiability: mc.identifiability, status: mc.status, method: mc.method,
      observed: mc.mean === null ? null : { mean: mc.mean, variance: mc.variance, n: mc.n, returns: mc.returns },
      rationale: request.rationale ?? mc.reason, causalClaim: false,
    };
  }
  if (estimator === 'TD' || estimator === 'GAE') {
    const result = estimator === 'TD' ? computeTdBoundary(request) : computeGaeBoundary(request);
    return {
      ...base, baseline: request.baseline ?? 'reliable-critic-required', horizon: request.horizon ?? (request.rewards?.length ?? null),
      identifiability: result.identifiability, status: result.status, method: result.method,
      observed: result.status === 'estimated' ? { targets: result.targets, advantages: result.advantages, censored: result.censored } : null,
      advantage: result.status === 'estimated' && result.advantages !== null && result.advantages.length > 0 ? result.advantages[0]! : null,
      rationale: request.rationale ?? result.reason, causalClaim: false,
    };
  }
  if (estimator === 'PAV') {
    const result = evaluatePavBoundary(request);
    return {
      ...base, baseline: request.baseline ?? 'prover-policy-mu', horizon: request.horizon ?? (request.critic?.proverValues?.length ? request.critic.proverValues.length - 1 : null),
      identifiability: result.identifiability, status: result.status, method: result.method,
      observed: result.status === 'estimated' ? { differences: result.differences } : null,
      rationale: request.rationale ?? result.reason, causalClaim: false,
    };
  }
  if (estimator === 'MemQ') {
    const result = computeMemQPrior({ depths: request.depths, gamma: request.gamma, lambda: request.lambda, exposureRewards: request.exposureRewards });
    return {
      ...base, baseline: request.baseline ?? 'exposure-provenance-dag', horizon: request.horizon ?? (request.depths?.length ?? null),
      identifiability: result.identifiability, status: result.status, method: result.method,
      observed: result.status === 'estimated' ? { weights: result.weights, qValues: result.qValues, creditEligible: false, promotionEligible: false } : null,
      rationale: request.rationale ?? result.reason, causalClaim: false,
    };
  }
  // Shapley
  const result = computeShapley({ players: request.players, coalitionValues: request.coalitionValues, preregistered: request.preregistered, offline: request.offline });
  return {
    ...base, baseline: request.baseline ?? 'preregistered-coalition-value',
    horizon: request.horizon ?? 1, identifiability: result.identifiability, status: result.status, method: result.method,
    observed: result.status === 'estimated' ? { values: result.values, efficiencyGap: result.efficiencyGap, offlineOnly: true } : null,
    rationale: request.rationale ?? result.reason, causalClaim: false,
  };
}
