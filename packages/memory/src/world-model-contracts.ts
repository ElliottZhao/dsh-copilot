/** Public contracts for the world model layer (Spec #37 T12 / #49): world rules, preregistered predictions, calibration-gated injection, state cards and derived memory_meta. */
import type { MemoryScope, MemoryScopeInput } from './contracts.ts';

export const WORLD_MODEL_POLICY_VERSION = 'memory-world-model-policy/v1' as const;
export const WORLD_MODEL_GENERATOR_VERSION = 'dsh-copilot-memory/world-model-1' as const;
export const WORLD_MODEL_RETENTION_POLICY = 'world-model' as const;
export const WORLD_CARD_MAX_CHARS = 2_400 as const;
export const MAX_WORLD_PREDICTION_INJECTIONS = 3 as const;

/** Structural defaults only: the T15/R0 evaluation freezes final thresholds before they gate real traffic. */
export const WORLD_CALIBRATION_POLICY = Object.freeze({
  minSamples: 4,
  minTasks: 2,
  minNEff: 4,
  maxEce: 0.25,
  minBrierSkill: 0.0001,
  shrinkPrior: 4,
  bins: 10,
  bootstrapReplicates: 200,
  bootstrapSeed: 0x5eed1234,
});

// ---- world rules ----
export const WORLD_RULE_KINDS = ['factual', 'procedural'] as const;
export type WorldRuleKind = (typeof WORLD_RULE_KINDS)[number];
export const WORLD_RULE_STATUSES = ['hypothesis', 'candidate', 'verified', 'active', 'retired', 'refuted', 'superseded'] as const;
export type WorldRuleStatus = (typeof WORLD_RULE_STATUSES)[number];

export interface WorldRuleInput {
  readonly scope?: MemoryScopeInput | undefined;
  readonly taskId?: string | null | undefined;
  readonly ruleKind?: WorldRuleKind | undefined;
  readonly content: string;
  readonly condition?: string | null | undefined;
  readonly trigger?: string | null | undefined;
  readonly action?: string | null | undefined;
  readonly expectedEffect?: string | null | undefined;
  readonly validation?: string | null | undefined;
  readonly confidence?: number | null | undefined;
  readonly validFrom?: string | null | undefined;
  readonly validTo?: string | null | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly evidenceRefs?: readonly string[] | undefined;
  readonly verificationRunIds?: readonly string[] | undefined;
  readonly reason?: string | null | undefined;
  readonly status?: 'hypothesis' | 'candidate' | undefined;
}

export interface WorldRuleRevisionInput {
  readonly content?: string | undefined;
  readonly ruleKind?: WorldRuleKind | undefined;
  readonly condition?: string | null | undefined;
  readonly trigger?: string | null | undefined;
  readonly action?: string | null | undefined;
  readonly expectedEffect?: string | null | undefined;
  readonly validation?: string | null | undefined;
  readonly confidence?: number | null | undefined;
  readonly validFrom?: string | null | undefined;
  readonly validTo?: string | null | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly evidenceRefs?: readonly string[] | undefined;
  readonly reason?: string | null | undefined;
}

export interface WorldRuleVerificationInput {
  readonly passed: boolean;
  readonly verificationRunIds?: readonly string[] | undefined;
  readonly evidenceRefs?: readonly string[] | undefined;
  readonly confidence?: number | null | undefined;
  readonly reason?: string | null | undefined;
}

export interface WorldRuleTransitionInput {
  readonly reason?: string | null | undefined;
  readonly evidenceRefs?: readonly string[] | undefined;
}

export interface WorldRule {
  readonly id: string;
  readonly logicalId: string;
  readonly revision: number;
  readonly supersedesId: string | null;
  readonly supersededById: string | null;
  readonly scope: MemoryScope;
  readonly taskId: string | null;
  readonly ruleKind: WorldRuleKind;
  readonly content: string;
  readonly condition: string | null;
  readonly trigger: string | null;
  readonly action: string | null;
  readonly expectedEffect: string | null;
  readonly validation: string | null;
  readonly status: WorldRuleStatus;
  readonly confidence: number | null;
  readonly validFrom: string | null;
  readonly validTo: string | null;
  readonly expiresAt: string | null;
  readonly evidenceRefs: readonly string[];
  readonly verificationRunIds: readonly string[];
  readonly reason: string | null;
  readonly recordKind: 'rule';
  readonly authorityClass: 'world_rule';
  readonly policyVersion: string;
  readonly generatorVersion: string;
  readonly sensitivity: string;
  readonly retentionPolicy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WorldRuleListFilter {
  readonly scope?: MemoryScope | MemoryScopeInput | undefined;
  readonly status?: WorldRuleStatus | undefined;
  readonly ruleKind?: WorldRuleKind | undefined;
  readonly logicalId?: string | undefined;
  readonly taskId?: string | undefined;
  readonly includeHistory?: boolean | undefined;
  readonly limit?: number | undefined;
}

// ---- world predictions ----
export const WORLD_PREDICTION_MODES = ['prediction', 'counterfactual'] as const;
export type WorldPredictionMode = (typeof WORLD_PREDICTION_MODES)[number];
export const WORLD_PREDICTION_STATUSES = ['open', 'observed_true', 'observed_false', 'expired', 'unscorable'] as const;
export type WorldPredictionStatus = (typeof WORLD_PREDICTION_STATUSES)[number];
export const WORLD_PREDICTION_OUTCOMES = ['observed_true', 'observed_false', 'expired', 'unscorable'] as const;
export type WorldPredictionOutcome = (typeof WORLD_PREDICTION_OUTCOMES)[number];
export type WorldCalibrationSplit = 'fit' | 'calibration' | 'heldout';

export interface WorldPredictionInput {
  readonly scope?: MemoryScopeInput | undefined;
  readonly taskId?: string | null | undefined;
  readonly sessionId?: string | null | undefined;
  readonly mode?: WorldPredictionMode | undefined;
  readonly statement: string;
  readonly rawProbability: number;
  readonly calibratedProbability?: number | null | undefined;
  readonly resolutionRule: string;
  readonly resolver: string;
  readonly resolverRef?: string | null | undefined;
  readonly deadline: string;
  readonly validation?: string | null | undefined;
  readonly questionKey?: string | undefined;
  readonly questionVersion?: string | undefined;
  readonly modelVersion?: string | undefined;
  readonly ruleRefs?: readonly string[] | undefined;
  readonly hypothesisRefs?: readonly string[] | undefined;
  readonly stateRefs?: readonly string[] | undefined;
  readonly evidenceRefs?: readonly string[] | undefined;
  readonly independenceKey?: string | null | undefined;
  readonly calibrationSplit?: WorldCalibrationSplit | undefined;
}

export interface WorldPrediction {
  readonly id: string;
  readonly scope: MemoryScope;
  readonly taskId: string | null;
  readonly sessionId: string | null;
  readonly mode: WorldPredictionMode;
  readonly statement: string;
  readonly rawProbability: number;
  readonly calibratedProbability: number | null;
  readonly resolutionRule: string;
  readonly resolver: string;
  readonly resolverRef: string | null;
  readonly deadline: string;
  readonly validation: string | null;
  readonly questionKey: string;
  readonly questionVersion: string;
  readonly modelVersion: string;
  readonly ruleRefs: readonly string[];
  readonly hypothesisRefs: readonly string[];
  readonly stateRefs: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly independenceKey: string | null;
  readonly calibrationSplit: WorldCalibrationSplit;
  readonly status: WorldPredictionStatus;
  readonly outcome: WorldPredictionOutcome | null;
  readonly observedTrue: boolean | null;
  readonly brier: number | null;
  readonly rawBrier: number | null;
  readonly observedAt: string | null;
  readonly settledAt: string | null;
  readonly outcomeRef: string | null;
  readonly verificationRunId: string | null;
  readonly interventionContaminated: boolean;
  readonly contaminatedReason: string | null;
  readonly recordKind: 'prediction';
  readonly authorityClass: 'prediction';
  readonly active: false;
  readonly isFact: false;
  readonly isInstruction: false;
  readonly policyVersion: string;
  readonly generatorVersion: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WorldPredictionSettlement {
  readonly observedTrue: boolean;
  readonly observedAt?: string | undefined;
  readonly outcomeRef?: string | undefined;
  readonly verificationRunId?: string | undefined;
  readonly interventionContaminated?: boolean | undefined;
  readonly contaminatedReason?: string | undefined;
  readonly via?: 'manual' | 'verification' | 'task_outcome' | undefined;
}

export interface WorldPredictionListFilter {
  readonly scope?: MemoryScope | MemoryScopeInput | undefined;
  readonly status?: WorldPredictionStatus | readonly WorldPredictionStatus[] | undefined;
  readonly mode?: WorldPredictionMode | undefined;
  readonly taskId?: string | undefined;
  readonly questionKey?: string | undefined;
  readonly questionVersion?: string | undefined;
  readonly modelVersion?: string | undefined;
  readonly limit?: number | undefined;
}

export interface WorldPredictionProcessOptions {
  readonly now?: Date | undefined;
  readonly verificationRunId?: string | undefined;
  readonly taskOutcomeId?: string | undefined;
  readonly limit?: number | undefined;
}

export interface WorldPredictionProcessReport {
  readonly expired: readonly WorldPrediction[];
  readonly settled: readonly WorldPrediction[];
  readonly unscorable: readonly WorldPrediction[];
  readonly skipped: readonly string[];
}

// ---- prediction calibration_state (derived, rebuildable) ----
export interface WorldReliabilityBin {
  readonly low: number;
  readonly high: number;
  readonly n: number;
  readonly meanProbability: number | null;
  readonly observedRate: number | null;
  readonly absGap: number | null;
}

export interface WorldCalibrationInterval {
  readonly low: number;
  readonly high: number;
  readonly level: number;
  readonly method: string;
}

export interface WorldCalibrationState {
  readonly id: string;
  readonly questionKey: string;
  readonly questionVersion: string;
  readonly modelVersion: string;
  readonly scope: MemoryScope;
  readonly status: 'calibrated' | 'unqualified' | 'insufficient' | 'invalidated';
  readonly n: number;
  readonly nTasks: number;
  readonly nEff: number;
  readonly supported: number;
  readonly refuted: number;
  readonly brier: number | null;
  readonly rawBrier: number | null;
  readonly shrunkBrier: number | null;
  readonly shrinkWeight: number | null;
  readonly baseRate: number | null;
  readonly baseRateBrier: number | null;
  readonly brierSkillScore: number | null;
  readonly properScore: 'brier';
  readonly properScoreValue: number | null;
  readonly ece: number | null;
  readonly reliabilityBins: readonly WorldReliabilityBin[];
  readonly ci: WorldCalibrationInterval | null;
  readonly coverage: number;
  readonly contaminatedExcluded: number;
  readonly invalidated: boolean;
  readonly invalidationReason: string | null;
  readonly minSamples: number;
  readonly minTasks: number;
  readonly minNEff: number;
  readonly maxEce: number;
  readonly minBrierSkill: number;
  readonly gateEligible: boolean;
  readonly gateReason: string;
  readonly derived: true;
  readonly policyVersion: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WorldCalibrationFilter {
  readonly questionKey?: string | undefined;
  readonly questionVersion?: string | undefined;
  readonly modelVersion?: string | undefined;
  readonly scope?: MemoryScope | undefined;
  readonly status?: WorldCalibrationState['status'] | undefined;
  readonly gateEligible?: boolean | undefined;
  readonly limit?: number | undefined;
}

// ---- state card ----
export interface WorldStateCardItem {
  readonly pageId: string;
  readonly name: string;
  readonly question: string | null;
  readonly scope: MemoryScope;
  readonly content: string;
  readonly asOf: string | null;
  readonly stale: boolean;
  readonly staleReason: string | null;
  readonly version: number;
  readonly derived: true;
}

export interface WorldStateCard {
  readonly generatedAt: string;
  readonly asOf: string | null;
  readonly stale: boolean;
  readonly unknown: boolean;
  readonly items: readonly WorldStateCardItem[];
  readonly unknowns: readonly string[];
  readonly derived: true;
  readonly evidence: false;
  readonly notice: string;
  readonly policyVersion: string;
  readonly generatorVersion: string;
}

export interface WorldStateCardOptions {
  readonly limit?: number | undefined;
  readonly now?: Date | undefined;
}

// ---- calibration-gated prediction injection ----
export interface WorldInjectionQuota {
  readonly scope: MemoryScope;
  readonly source: string;
  readonly autonomyScale: number;
  readonly effectiveAutonomyScale: number;
  readonly suspended: boolean;
  readonly maxPredictions: number;
  readonly quota: number;
}

export interface WorldPredictionExclusion {
  readonly predictionId: string;
  readonly reason: string;
}

export interface WorldPredictionSelectionOptions {
  readonly query?: string | undefined;
  readonly now?: Date | undefined;
  readonly limit?: number | undefined;
  readonly source?: string | undefined;
}

export interface WorldPredictionSelection {
  readonly predictions: readonly WorldPrediction[];
  readonly candidates: number;
  readonly relevant: number;
  readonly qualified: number;
  readonly quota: WorldInjectionQuota;
  readonly excluded: readonly WorldPredictionExclusion[];
}

// ---- derived memory_meta and T11 experiment signals ----
export interface MemoryMetaEntry {
  readonly id: string;
  readonly kind: 'world_rule' | 'world_prediction';
  readonly scope: MemoryScope;
  readonly key: string;
  readonly label: string;
  readonly n: number;
  readonly nEff: number;
  readonly reliability: number | null;
  readonly calibrated: boolean;
  readonly calibrationStatus: string | null;
  readonly brier: number | null;
  readonly ece: number | null;
  readonly drift: number | null;
  readonly status: string;
  readonly details: Readonly<Record<string, unknown>>;
  readonly derived: true;
  readonly updatedAt: string;
}

export interface MemoryMetaFilter {
  readonly kind?: MemoryMetaEntry['kind'] | undefined;
  readonly scope?: MemoryScope | undefined;
  readonly key?: string | undefined;
  readonly limit?: number | undefined;
}

/** T12 supplies only an uncertainty x value selection signal; T11 owns world_experiments creation. */
export interface WorldExperimentSignal {
  readonly hypothesisRef: string;
  readonly kind: 'world_rule' | 'world_prediction';
  readonly scope: MemoryScope;
  readonly uncertainty: number;
  readonly value: number;
  readonly score: number;
  readonly reason: string;
  readonly signal: { readonly uncertainty: number; readonly value: number };
  readonly derived: true;
}

export interface WorldExperimentSignalOptions {
  readonly limit?: number | undefined;
}
