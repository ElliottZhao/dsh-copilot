/**
 * Decision-model contracts: closed questions, normalized predictions, decision runs,
 * proper-score calibration state and explicit gating policy.
 */
import type { CallCtx, ScopeRef } from './core.ts';

export const DECISION_POLICY_VERSION = 'memory-decision-policy/v1';
export const DECISION_QUESTION_TYPES = ['noul', 'choice', 'score'] as const;
export type DecisionQuestionType = (typeof DECISION_QUESTION_TYPES)[number];
export const DECISION_SCORE_SCALES = ['ordinal', 'continuous'] as const;
export type DecisionScoreScale = (typeof DECISION_SCORE_SCALES)[number];
export const DECISION_SPLITS = ['fit', 'calibration', 'heldout'] as const;
export type DecisionSplit = (typeof DECISION_SPLITS)[number];
export const DECISION_RUN_OUTCOMES = ['success', 'failure', 'timeout', 'skipped', 'degraded', 'cache_hit'] as const;
export type DecisionRunOutcome = (typeof DECISION_RUN_OUTCOMES)[number];
export const DECISION_USES = ['analysis', 'display', 'gate'] as const;
export type DecisionUse = (typeof DECISION_USES)[number];
export const DECISION_RAW_CALIBRATED = ['raw', 'calibrated'] as const;
export type DecisionRawCalibrated = (typeof DECISION_RAW_CALIBRATED)[number];
export const DECISION_CALIBRATION_STATUSES = ['insufficient', 'ready', 'calibrated', 'uncalibrated', 'invalidated'] as const;
export type DecisionCalibrationStatus = (typeof DECISION_CALIBRATION_STATUSES)[number];
export const DECISION_PROPER_SCORE_NAMES = ['brier', 'log_loss', 'ordinal_brier', 'crps', 'mae'] as const;
export type DecisionProperScoreName = (typeof DECISION_PROPER_SCORE_NAMES)[number];

export type DecisionState = string | Readonly<Record<string, unknown>> | readonly unknown[];
export type DecisionClosedValue = string | number;
export type DecisionObservedValue = string | number;

export interface DecisionTokenUsage {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
}

export interface DecisionInterval {
  readonly low: number;
  readonly high: number;
}

/** Normalized closed-space prediction. Abstain/unknown are first-class values, never fabricated zeros. */
export interface DecisionPrediction {
  readonly type: DecisionQuestionType;
  readonly abstain: boolean;
  readonly unknown: boolean;
  readonly probability: number | null;
  readonly choice: string | null;
  readonly probabilities: Readonly<Record<string, number>> | null;
  readonly score: number | null;
  readonly distribution: readonly number[] | null;
  readonly interval: DecisionInterval | null;
  readonly confidence: number | null;
}

export interface DecisionQuestionSpec {
  readonly type: DecisionQuestionType;
  readonly instructions?: string;
  readonly criteria?: readonly string[];
  readonly scale?: DecisionScoreScale;
  readonly allowAbstain?: boolean;
}

/** Adapter request for a pluggable host MemoryDecisionModel. */
export interface DecisionModelRequest {
  readonly kind?: DecisionQuestionType;
  readonly state: DecisionState;
  readonly questions: Readonly<Record<string, DecisionQuestionSpec>>;
  readonly model?: string;
  readonly provider?: string;
  readonly timeoutMs?: number;
  readonly budgetMs?: number;
  readonly traceId?: string;
  readonly scopeKeys?: readonly string[];
}

export interface DecisionModelResult {
  readonly answers: Readonly<Record<string, DecisionPrediction>>;
  readonly usage: DecisionTokenUsage;
  readonly model: string;
  readonly provider: string;
  readonly latencyMs: number;
  readonly traceId?: string;
}

/** Explicit host model port. Rust decides when to call it and validates every answer. */
export interface MemoryDecisionModel {
  readonly id?: string;
  readonly external?: boolean;
  judge(request: DecisionModelRequest, ctx: CallCtx): Promise<DecisionModelResult>;
}

export interface DecisionFallbackAnswer {
  readonly probability?: number;
  readonly choice?: string;
  readonly score?: number;
  readonly confidence?: number;
  readonly interval?: DecisionInterval;
  readonly abstain?: boolean;
}

export interface DecisionInput {
  readonly questionKey: string;
  readonly type: DecisionQuestionType;
  readonly state: DecisionState;
  readonly instructions?: string;
  readonly criteria?: readonly string[];
  readonly scale?: DecisionScoreScale;
  readonly allowAbstain?: boolean;
  readonly model?: string;
  readonly generator?: string;
  readonly questionVersion?: string;
  readonly rubricVersion?: string;
  readonly threshold?: number;
  readonly scope?: ScopeRef;
  readonly scopeKeys?: readonly string[];
  readonly taskId?: string | null;
  readonly sessionId?: string | null;
  readonly turn?: number | null;
  readonly recallEventId?: string | null;
  readonly traceId?: string | null;
  readonly timeoutMs?: number;
  readonly intendedUse?: DecisionUse;
  readonly fallback?: DecisionFallbackAnswer;
}

export interface DecisionRun {
  readonly id: string;
  readonly questionKey: string;
  readonly type: DecisionQuestionType;
  readonly model: string;
  readonly provider: string | null;
  readonly generator: string;
  readonly questionVersion: string;
  readonly rubricVersion: string;
  readonly scope: ScopeRef;
  readonly taskId: string | null;
  readonly sessionId: string | null;
  readonly turn: number | null;
  readonly recallEventId: string | null;
  readonly traceId: string | null;
  readonly stateHash: string;
  readonly inputHash: string;
  readonly criteria: readonly string[];
  readonly scale: DecisionScoreScale;
  readonly raw: DecisionPrediction | null;
  readonly calibrated: DecisionPrediction | null;
  readonly probability: number | null;
  readonly choice: string | null;
  readonly score: number | null;
  readonly threshold: number | null;
  readonly abstain: boolean;
  readonly decision: DecisionClosedValue | null;
  readonly calibrationId: string | null;
  readonly fallbackUsed: boolean;
  readonly fallback: DecisionFallbackAnswer | null;
  readonly intendedUse: DecisionUse;
  readonly gateEligible: boolean;
  readonly applied: boolean;
  readonly applyReason: string;
  readonly latencyMs: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
  readonly usage: DecisionTokenUsage;
  readonly outcome: DecisionRunOutcome;
  readonly errorCode: string | null;
  readonly cached: boolean;
  readonly observed: DecisionObservedValue | null;
  readonly observedAt: string | null;
  readonly split: DecisionSplit | null;
  readonly clusterKey: string | null;
  readonly independenceKey: string | null;
  readonly independenceWeight: number;
  readonly interventionContaminated: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DecisionResult {
  readonly run: DecisionRun;
  readonly decision: DecisionClosedValue | null;
  readonly advisoryDecision: DecisionClosedValue | null;
  readonly effectiveDecision: DecisionClosedValue | null;
  readonly gateEligible: boolean;
  readonly applied: boolean;
  readonly applyReason: string;
}

export interface DecisionOutcomeInput {
  readonly runId?: string;
  readonly decisionRunId?: string;
  readonly observed: boolean | number | string;
  readonly split?: DecisionSplit;
  readonly clusterKey?: string | null;
  readonly independenceKey?: string | null;
  readonly independenceWeight?: number;
  readonly interventionContaminated?: boolean;
  readonly observedAt?: string;
}

export interface DecisionReliabilityBin {
  readonly low: number;
  readonly high: number;
  readonly count: number;
  readonly meanConfidence: number | null;
  readonly observedRate: number | null;
}

export interface DecisionClusterCI {
  readonly low: number;
  readonly high: number;
  readonly level: number;
  readonly method: string;
  readonly clusters: number;
  readonly bootstrapSamples: number;
}

export interface DecisionCalibrationPolicy {
  readonly id: string;
  readonly frozen: boolean;
  readonly requiredSplit: DecisionSplit;
  readonly minSamples: number;
  readonly minTasks: number;
  readonly minNEff: number;
  readonly maxEce: number;
  readonly maxProperScore?: number;
  readonly minBrierSkillScore?: number;
}

export const DEFAULT_DECISION_CALIBRATION_POLICY: DecisionCalibrationPolicy = Object.freeze({
  id: 'structural-r0-not-frozen',
  frozen: false,
  requiredSplit: 'heldout',
  minSamples: 1_000_000,
  minTasks: 1_000_000,
  minNEff: 1_000_000,
  maxEce: 0,
  maxProperScore: 0,
  minBrierSkillScore: 1,
});

export interface DecisionCalibrationState {
  readonly id: string;
  readonly model: string;
  readonly provider: string | null;
  readonly generator: string;
  readonly predicate: string;
  readonly type: DecisionQuestionType;
  readonly scope: ScopeRef;
  readonly questionVersion: string;
  readonly rubricVersion: string;
  readonly split: DecisionSplit;
  readonly rawCalibrated: DecisionRawCalibrated;
  readonly status: DecisionCalibrationStatus;
  readonly n: number;
  readonly nTasks: number;
  readonly nEff: number;
  readonly independentTrials: number;
  readonly abstainCount: number;
  readonly estimator: string | null;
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
  readonly contaminatedExcluded: number;
  readonly invalidated: boolean;
  readonly invalidationReason: string | null;
  readonly windowStartedAt: string | null;
  readonly windowEndedAt: string | null;
  readonly gateEligible: boolean;
  readonly gateReason: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DecisionRunFilter {
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly questionKey?: string;
  readonly type?: DecisionQuestionType;
  readonly model?: string;
  readonly outcome?: DecisionRunOutcome;
  readonly limit?: number;
}

export interface CalibrationStateFilter {
  readonly model?: string;
  readonly generator?: string;
  readonly predicate?: string;
  readonly type?: DecisionQuestionType;
  readonly questionVersion?: string;
  readonly rubricVersion?: string;
  readonly scope?: ScopeRef;
  readonly split?: DecisionSplit;
  readonly rawCalibrated?: DecisionRawCalibrated;
  readonly limit?: number;
}


export interface DecisionRuntimePolicy {
  readonly decisionDisabled: boolean;
  readonly cacheEnabled: boolean;
  readonly maxCallsPerTask?: number;
  readonly maxTokensPerTask?: number;
  readonly externalInferenceAllowed: boolean;
}

export type MemoryDecisionRequest =
  | { readonly action: 'judge'; readonly input: DecisionInput }
  | { readonly action: 'get-run'; readonly id: string }
  | { readonly action: 'list-runs'; readonly filter?: DecisionRunFilter }
  | { readonly action: 'record-outcome'; readonly input: DecisionOutcomeInput }
  | { readonly action: 'list-calibration'; readonly filter?: CalibrationStateFilter }
  | { readonly action: 'get-calibration'; readonly filter: CalibrationStateFilter }
  | { readonly action: 'rebuild-calibration' }
  | { readonly action: 'get-policy' }
  | { readonly action: 'set-policy'; readonly policy: DecisionCalibrationPolicy }
  | { readonly action: 'get-runtime-policy' }
  | { readonly action: 'set-runtime-policy'; readonly policy: DecisionRuntimePolicy };

export interface MemoryDecisionResult {
  readonly ok: boolean;
  readonly result?: DecisionResult;
  readonly run?: DecisionRun;
  readonly runs?: readonly DecisionRun[];
  readonly calibration?: readonly DecisionCalibrationState[];
  readonly calibrationState?: DecisionCalibrationState;
  readonly policy?: DecisionCalibrationPolicy;
  readonly runtimePolicy?: DecisionRuntimePolicy;
}

/** Host-only decision use-case surface (not a model tool). */
export interface MemoryDecisionModule {
  decision(input: MemoryDecisionRequest, ctx: CallCtx): Promise<MemoryDecisionResult>;
}

