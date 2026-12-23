/** Public contracts for the pluggable decision-model layer, decision runs and calibration state. */
import type { MemoryScope, MemoryScopeInput } from './contracts.ts';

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
  /** noul only; probability of "yes". */
  readonly probability: number | null;
  /** choice only; the selected closed label. */
  readonly choice: string | null;
  /** choice only; normalized probability distribution over the closed label space. */
  readonly probabilities: Readonly<Record<string, number>> | null;
  /** score only; point forecast in the closed ordinal or continuous scale. */
  readonly score: number | null;
  /** score only; normalized distribution over ordered ordinal levels when supplied. */
  readonly distribution: readonly number[] | null;
  /** score only; optional forecast interval. */
  readonly interval: DecisionInterval | null;
  readonly confidence: number | null;
}

export interface DecisionQuestionSpec {
  readonly type: DecisionQuestionType;
  readonly instructions?: string | undefined;
  /** Closed answer labels for choice; ordered levels for ordinal score. */
  readonly criteria?: readonly string[] | undefined;
  /** score only. Defaults to ordinal when at least two ordered criteria are supplied, otherwise continuous. */
  readonly scale?: DecisionScoreScale | undefined;
  /** Explicit abstain/unknown is always accepted unless disabled. */
  readonly allowAbstain?: boolean | undefined;
}

/** Adapter request for a pluggable MemoryDecisionModel. */
export interface MemoryDecisionModelRequest {
  readonly kind?: DecisionQuestionType | undefined;
  readonly state: DecisionState;
  readonly questions: Readonly<Record<string, DecisionQuestionSpec>> | readonly (DecisionQuestionSpec & { readonly key: string })[];
  readonly model?: string | undefined;
  readonly provider?: string | undefined;
  readonly timeoutMs?: number | undefined;
  /** Legacy/alternate name for the per-call decision budget in milliseconds. */
  readonly budgetMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Human/interpreter scope keys used only for external-inference off-scope gating. */
  readonly scopeKeys?: readonly string[] | undefined;
  readonly traceId?: string | undefined;
}

export interface MemoryDecisionAnswer extends DecisionPrediction {}

export interface MemoryDecisionModelResult {
  readonly answers: Readonly<Record<string, MemoryDecisionAnswer>>;
  readonly usage: DecisionTokenUsage;
  readonly model: string;
  readonly provider: string;
  readonly latencyMs: number;
  readonly traceId?: string | undefined;
}

/** Pluggable closed-question decision adapter. It cannot generate free text or replace hard verification. */
export interface MemoryDecisionModel {
  readonly id?: string | undefined;
  /** False only for local/non-external providers; defaults to true so external-inference gates apply. */
  readonly external?: boolean | undefined;
  judge(request: MemoryDecisionModelRequest): Promise<MemoryDecisionModelResult>;
}

export interface DecisionFallbackAnswer {
  readonly probability?: number | undefined;
  readonly choice?: string | undefined;
  readonly score?: number | undefined;
  readonly confidence?: number | undefined;
  readonly interval?: DecisionInterval | undefined;
  readonly abstain?: boolean | undefined;
}

export interface DecisionInput {
  readonly questionKey: string;
  readonly type: DecisionQuestionType;
  readonly state: DecisionState;
  readonly instructions?: string | undefined;
  readonly criteria?: readonly string[] | undefined;
  readonly scale?: DecisionScoreScale | undefined;
  readonly allowAbstain?: boolean | undefined;
  readonly model?: string | undefined;
  readonly generator?: string | undefined;
  readonly questionVersion?: string | undefined;
  readonly rubricVersion?: string | undefined;
  readonly threshold?: number | undefined;
  readonly scope?: MemoryScopeInput | undefined;
  readonly scopeKeys?: readonly string[] | undefined;
  readonly taskId?: string | null | undefined;
  readonly sessionId?: string | null | undefined;
  readonly turn?: number | null | undefined;
  readonly recallEventId?: string | null | undefined;
  readonly traceId?: string | null | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  /** analysis/display are advisory; only a calibrated, explicitly gated run may apply a closed decision. */
  readonly intendedUse?: DecisionUse | undefined;
  readonly cache?: boolean | undefined;
  /** Caller-provided deterministic rule fallback; never fabricated from a failed model response. */
  readonly fallback?: DecisionFallbackAnswer | undefined;
}

export type DecisionClosedValue = string | number;

export type DecisionObservedValue = string | number;

/** Authoritative, content-free decision log row. Raw and calibrated predictions are stored separately. */
export interface DecisionRun {
  readonly id: string;
  readonly questionKey: string;
  readonly type: DecisionQuestionType;
  readonly model: string;
  readonly provider: string | null;
  readonly generator: string;
  readonly questionVersion: string;
  readonly rubricVersion: string;
  readonly scope: MemoryScope;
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
  /** Effective prediction used for the advisory decision: calibrated when present, otherwise raw/rule fallback. */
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
  /** Advisory closed decision (may be used for display/analysis, never as an applied gate unless applied=true). */
  readonly decision: DecisionClosedValue | null;
  readonly advisoryDecision: DecisionClosedValue | null;
  /** Non-null only when a calibrated model output was allowed to apply under an explicit frozen policy. */
  readonly effectiveDecision: DecisionClosedValue | null;
  readonly gateEligible: boolean;
  readonly applied: boolean;
  readonly applyReason: string;
}

export interface DecisionOutcomeInput {
  /** The decision run receiving an observed closed-space label. */
  readonly runId?: string | undefined;
  readonly decisionRunId?: string | undefined;
  /** noul: boolean or 0/1; choice: closed label; score: number (ordinal index for ordinal scales). */
  readonly observed: boolean | number | string;
  readonly split?: DecisionSplit | undefined;
  readonly clusterKey?: string | null | undefined;
  readonly independenceKey?: string | null | undefined;
  readonly independenceWeight?: number | undefined;
  readonly interventionContaminated?: boolean | undefined;
  readonly observedAt?: string | Date | undefined;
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
  readonly method: 'cluster-bootstrap-percentile';
  readonly clusters: number;
  readonly bootstrapSamples: number;
}

/** Derived, rebuildable calibration summary for one exact bucket and split. */
export interface CalibrationState {
  readonly id: string;
  readonly model: string;
  readonly provider: string | null;
  readonly generator: string;
  readonly predicate: string;
  readonly type: DecisionQuestionType;
  readonly scope: MemoryScope;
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
  /** Diagnostic only (non-proper), always reported with proper score and reliability bins. */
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

export interface DecisionCalibrationPolicy {
  readonly id: string;
  /** Numeric thresholds are not frozen in structural R0 defaults; only an explicit frozen policy may gate. */
  readonly frozen: boolean;
  readonly requiredSplit: DecisionSplit;
  readonly minSamples: number;
  readonly minTasks: number;
  readonly minNEff: number;
  readonly maxEce: number;
  /** A proper-score gate criterion is mandatory; ECE alone is diagnostic and never sufficient. */
  readonly maxProperScore?: number | undefined;
  readonly minBrierSkillScore?: number | undefined;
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

export interface DecisionRunFilter {
  readonly taskId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly questionKey?: string | undefined;
  readonly type?: DecisionQuestionType | undefined;
  readonly model?: string | undefined;
  readonly outcome?: DecisionRunOutcome | undefined;
  readonly limit?: number | undefined;
}

export interface CalibrationStateFilter {
  readonly model?: string | undefined;
  readonly generator?: string | undefined;
  readonly predicate?: string | undefined;
  readonly type?: DecisionQuestionType | undefined;
  readonly questionVersion?: string | undefined;
  readonly rubricVersion?: string | undefined;
  readonly scope?: MemoryScopeInput | undefined;
  readonly split?: DecisionSplit | undefined;
  readonly rawCalibrated?: DecisionRawCalibrated | undefined;
  readonly limit?: number | undefined;
}
