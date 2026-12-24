/** Host-agnostic world model, entities, typed conflict adjudication and world experiment contracts. */
import type { CallCtx, ScopeRef } from './core.ts';
import type { JsonValue } from './json.ts';
import type { PromotionEvidenceResult } from './memory-promotion.ts';
import type { TaskOutcomeClass } from './memory-evaluation.ts';
import type { VerificationCommands } from './ports.ts';
import type { HostVerificationCommandTemplate } from './memory-verification.ts';

export const WORLD_POLICY_VERSION = 'memory-world-model-policy/v1' as const;
export const WORLD_GENERATOR_VERSION = 'dsh-copilot-memory/world-model-1' as const;
export const ENTITY_POLICY_VERSION = 'memory-entities/v1' as const;
export const ENTITY_GENERATOR_VERSION = 'dsh-copilot-memory/entities-1' as const;
export const CONFLICT_POLICY_VERSION = 'memory-conflict-policy/v1' as const;
export const WORLD_EXPERIMENT_POLICY_VERSION = 'memory-world-experiment/v1' as const;

export type WorldRuleKind = 'factual' | 'procedural';
export type WorldRuleStatus = 'hypothesis' | 'candidate' | 'verified' | 'active' | 'retired' | 'refuted' | 'superseded';

export interface WorldRule {
  readonly id: string;
  readonly logicalId: string;
  readonly revision: number;
  readonly supersedesId: string | null;
  readonly supersededById: string | null;
  readonly scope: ScopeRef;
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

export interface WorldRuleInput {
  readonly scope?: ScopeRef;
  readonly taskId?: string | null;
  readonly ruleKind?: WorldRuleKind;
  readonly content: string;
  readonly condition?: string | null;
  readonly trigger?: string | null;
  readonly action?: string | null;
  readonly expectedEffect?: string | null;
  readonly validation?: string | null;
  readonly confidence?: number | null;
  readonly validFrom?: string | null;
  readonly validTo?: string | null;
  readonly expiresAt?: string | null;
  readonly evidenceRefs?: readonly string[];
  readonly verificationRunIds?: readonly string[];
  readonly reason?: string | null;
  readonly status?: 'hypothesis' | 'candidate';
}

export interface WorldRuleRevisionInput {
  readonly content?: string;
  readonly ruleKind?: WorldRuleKind;
  readonly condition?: string | null;
  readonly trigger?: string | null;
  readonly action?: string | null;
  readonly expectedEffect?: string | null;
  readonly validation?: string | null;
  readonly confidence?: number | null;
  readonly validFrom?: string | null;
  readonly validTo?: string | null;
  readonly expiresAt?: string | null;
  readonly evidenceRefs?: readonly string[];
  readonly reason?: string | null;
}

export interface WorldRuleVerificationInput {
  readonly passed: boolean;
  readonly verificationRunIds?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly confidence?: number | null;
  readonly reason?: string | null;
}

export interface WorldRuleTransitionInput { readonly reason?: string | null; readonly evidenceRefs?: readonly string[] }

export interface WorldRuleListFilter {
  readonly scope?: ScopeRef;
  readonly status?: WorldRuleStatus;
  readonly ruleKind?: WorldRuleKind;
  readonly logicalId?: string;
  readonly taskId?: string;
  readonly includeHistory?: boolean;
  readonly limit?: number;
}

export type WorldPredictionMode = 'prediction' | 'counterfactual';
export type WorldPredictionStatus = 'open' | 'observed_true' | 'observed_false' | 'expired' | 'unscorable';
export type WorldPredictionOutcome = 'observed_true' | 'observed_false' | 'expired' | 'unscorable';
export type WorldCalibrationSplit = 'fit' | 'calibration' | 'heldout';

export interface WorldPredictionInput {
  readonly scope?: ScopeRef;
  readonly taskId?: string | null;
  readonly sessionId?: string | null;
  readonly mode?: WorldPredictionMode;
  readonly statement: string;
  readonly rawProbability: number;
  readonly calibratedProbability?: number | null;
  readonly resolutionRule: string;
  readonly resolver: string;
  readonly resolverRef?: string | null;
  readonly deadline: string;
  readonly validation?: string | null;
  readonly questionKey?: string;
  readonly questionVersion?: string;
  readonly modelVersion?: string;
  readonly ruleRefs?: readonly string[];
  readonly hypothesisRefs?: readonly string[];
  readonly stateRefs?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly independenceKey?: string | null;
  readonly calibrationSplit?: WorldCalibrationSplit;
}

export interface WorldPrediction {
  readonly id: string;
  readonly scope: ScopeRef;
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
  readonly observedAt?: string;
  readonly outcomeRef?: string;
  readonly verificationRunId?: string;
  readonly interventionContaminated?: boolean;
  readonly contaminatedReason?: string;
  readonly via?: 'manual' | 'verification' | 'task_outcome';
}

export interface WorldPredictionContaminationInput {
  readonly interventionContaminated?: boolean;
  readonly contaminatedReason?: string | null;
}

export interface WorldPredictionListFilter {
  readonly scope?: ScopeRef;
  readonly status?: WorldPredictionStatus;
  readonly mode?: WorldPredictionMode;
  readonly taskId?: string;
  readonly questionKey?: string;
  readonly questionVersion?: string;
  readonly modelVersion?: string;
  readonly limit?: number;
}

export interface WorldPredictionProcessOptions {
  readonly limit?: number;
  /** Auto-settle open predictions whose resolver matches this recorded verification run. */
  readonly verificationRunId?: string;
  /** Auto-settle open predictions whose resolver matches this recorded task outcome. */
  readonly taskOutcomeId?: string;
}

export interface WorldPredictionProcessReport {
  readonly expired: readonly WorldPrediction[];
  readonly settled: readonly WorldPrediction[];
  readonly unscorable: readonly WorldPrediction[];
  readonly skipped: readonly string[];
  readonly reflectionsScheduled?: readonly string[];
}

export interface WorldReliabilityBin {
  readonly low: number;
  readonly high: number;
  readonly n: number;
  readonly meanProbability: number | null;
  readonly observedRate: number | null;
  readonly absGap: number | null;
}

export interface WorldCalibrationInterval { readonly low: number; readonly high: number; readonly level: number; readonly method: string }

export interface WorldCalibrationState {
  readonly id: string;
  readonly questionKey: string;
  readonly questionVersion: string;
  readonly modelVersion: string;
  readonly scope: ScopeRef;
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
  readonly questionKey?: string;
  readonly questionVersion?: string;
  readonly modelVersion?: string;
  readonly scope?: ScopeRef;
  readonly status?: WorldCalibrationState['status'];
  readonly gateEligible?: boolean;
  readonly limit?: number;
}

export interface WorldInjectionQuota {
  readonly scope: ScopeRef;
  readonly source: string;
  readonly autonomyScale: number;
  readonly effectiveAutonomyScale: number;
  readonly suspended: boolean;
  readonly maxPredictions: number;
  readonly quota: number;
}

export interface WorldPredictionExclusion { readonly predictionId: string; readonly reason: string }

export interface WorldPredictionSelection {
  readonly predictions: readonly WorldPrediction[];
  readonly candidates: number;
  readonly relevant: number;
  readonly qualified: number;
  readonly quota: WorldInjectionQuota;
  readonly excluded: readonly WorldPredictionExclusion[];
}

export interface WorldPredictionSelectionOptions {
  readonly query?: string;
  readonly now?: string;
  readonly limit?: number;
  readonly source?: string;
  /** Excludes predictions already injected into this session on an earlier turn (Rust-persisted). */
  readonly sessionId?: string;
}

export interface WorldStateCardItem {
  readonly pageId: string;
  readonly name: string;
  readonly question: string | null;
  readonly scope: ScopeRef;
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

export interface WorldStateCardOptions { readonly limit?: number; readonly now?: string }

export interface MemoryMetaEntry {
  readonly id: string;
  readonly kind: 'world_rule' | 'world_prediction';
  readonly scope: ScopeRef;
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

export interface MemoryMetaFilter { readonly kind?: string; readonly scope?: ScopeRef; readonly key?: string; readonly limit?: number }

export interface WorldExperimentSignal {
  readonly hypothesisRef: string;
  readonly kind: 'world_rule' | 'world_prediction';
  readonly scope: ScopeRef;
  readonly uncertainty: number;
  readonly value: number;
  readonly score: number;
  readonly reason: string;
  readonly signal: { readonly uncertainty: number; readonly value: number };
  readonly derived: true;
}

export interface WorldExperimentSignalOptions { readonly limit?: number }

export interface MemoryEntity {
  readonly id: string;
  readonly scope: ScopeRef;
  readonly canonicalName: string;
  readonly entityType: string;
  readonly language: string;
  readonly aliases: readonly string[];
  readonly evidenceIds: readonly string[];
  readonly mentionCount: number;
  readonly mergedIntoEntityId: string | null;
  readonly mergedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface EntityUpsertInput {
  readonly scope?: ScopeRef;
  readonly taskId?: string;
  readonly name: string;
  readonly entityType?: string;
  readonly language?: string;
  readonly aliases?: readonly string[];
  readonly evidenceId?: string;
}

export interface EntityListFilter {
  readonly scope?: ScopeRef;
  readonly query?: string;
  readonly includeMerged?: boolean;
  readonly limit?: number;
}

export interface EntityLinkFilter {
  readonly memoryId?: string;
  readonly entityId?: string;
  readonly memoryKind?: string;
  readonly limit?: number;
}

export interface EntityMergeInput { readonly targetId: string; readonly sourceId: string; readonly reason?: string }

export interface EntityMergeResult {
  readonly entity: MemoryEntity;
  readonly source: MemoryEntity;
  readonly action: 'merge' | 'split';
  readonly changed: boolean;
  readonly auditId: string;
}

export interface MemoryEntityLink {
  readonly id: string;
  readonly entityId: string;
  readonly memoryKind: 'commitment' | 'record';
  readonly memoryId: string;
  readonly memoryVersionId: string | null;
  readonly mentionText: string | null;
  readonly evidenceId: string | null;
  readonly createdAt: string;
}

export type ConflictType = 'normative' | 'factual' | 'procedural' | 'temporal' | 'value';
export type ConflictRelation = 'contradicts' | 'extends' | 'support' | 'independent' | 'supersedes' | 'overlaps';
export type ConflictOutcome = 'winner' | 'disputed' | 'tie' | 'coexist' | 'no_conflict';

export interface ConflictClaimInput {
  readonly ref: string;
  readonly claim: string;
  readonly authorityClass?: string;
  readonly sourceTrust?: string;
  readonly evidenceRefs?: readonly string[];
  readonly coveringPrimary?: boolean;
  readonly coverage?: number;
  readonly independentKeys?: readonly string[];
  readonly occurredAt?: string;
  readonly assertedAt?: string;
  readonly systemTime?: string;
  readonly validFrom?: string;
  readonly validTo?: string;
  readonly conditions?: readonly string[];
  readonly verified?: boolean;
  readonly trusted?: boolean;
  readonly explicitPriority?: number;
  readonly userExplicit?: boolean;
  readonly isNew?: boolean;
  readonly subject?: string;
  readonly attribute?: string;
}

export interface WorldExperimentBudget { readonly maxRuns?: number; readonly maxTokens?: number | null; readonly maxDurationMs?: number | null }

export interface ConflictAdjudicationInput {
  readonly type: ConflictType;
  readonly scope: ScopeRef;
  readonly taskId?: string;
  readonly claims: readonly ConflictClaimInput[];
  readonly relation?: ConflictRelation;
  readonly evidenceRefs?: readonly string[];
  readonly experimentRef?: string;
  readonly createExperiment?: boolean;
  readonly allowedCommandId?: string;
  readonly discriminatingTest?: string;
  readonly expectedIfTrue?: string;
  readonly expectedIfFalse?: string;
  readonly budget?: WorldExperimentBudget;
  readonly apply?: boolean;
}

export interface ConflictCriterion { readonly dimension: string; readonly left: string; readonly right: string; readonly result: 'left' | 'right' | 'equal' | 'incomparable'; readonly reason: string }

export interface ConflictResolution {
  readonly rule: string;
  readonly winnerRef: string | null;
  readonly loserRef: string | null;
  readonly retainedRefs: readonly string[];
  readonly closedValidTo: { readonly ref: string; readonly from: string | null; readonly to: string | null } | null;
  readonly reason: string;
  readonly criteria: readonly ConflictCriterion[];
  readonly blocksHighImpact: boolean;
  readonly modelInvocableBlocked: boolean;
  readonly assertedAt?: string;
  readonly systemTime?: string;
  readonly retroactive?: boolean;
  readonly priorValidity: Readonly<Record<string, { readonly validFrom: string | null; readonly validTo: string | null }>>;
}

export interface ConflictCase {
  readonly id: string;
  readonly scope: ScopeRef;
  readonly taskId: string | null;
  readonly type: ConflictType;
  readonly claimRefs: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly authorityClasses: readonly string[];
  readonly relation: ConflictRelation;
  readonly outcome: ConflictOutcome;
  readonly policyVersion: string;
  readonly resolution: ConflictResolution;
  readonly residualRisk: string;
  readonly experimentRef: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
}

export interface ConflictEvaluation {
  readonly type: ConflictType;
  readonly outcome: ConflictOutcome;
  readonly relation: ConflictRelation;
  readonly resolution: ConflictResolution;
  readonly residualRisk: string;
}

export interface ConflictPolicyEntry { readonly precedence: readonly string[]; readonly unresolved: string; readonly linearScore: boolean }
export interface ConflictPolicyTable { readonly policyVersion: string; readonly types: Readonly<Record<ConflictType, ConflictPolicyEntry>> }

export interface WorldExperiment {
  readonly id: string;
  readonly scope: ScopeRef;
  readonly taskId: string | null;
  readonly hypothesisRefs: readonly string[];
  readonly discriminatingTest: string;
  readonly allowedCommandId: string;
  readonly expectedIfTrue: string | null;
  readonly expectedIfFalse: string | null;
  readonly budget: WorldExperimentBudget;
  readonly runsUsed: number;
  readonly tokensUsed: number | null;
  readonly status: 'planned' | 'completed' | 'failed' | 'cancelled' | 'budget_exhausted';
  readonly verificationRunIds: readonly string[];
  readonly result: Readonly<Record<string, unknown>> | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WorldExperimentInput {
  readonly scope: ScopeRef;
  readonly taskId?: string;
  readonly hypothesisRefs: readonly string[];
  readonly discriminatingTest: string;
  readonly allowedCommandId: string;
  readonly expectedIfTrue?: string;
  readonly expectedIfFalse?: string;
  readonly budget?: WorldExperimentBudget;
  readonly signal?: { readonly uncertainty: number; readonly value: number };
}

export interface WorldExperimentListFilter { readonly scope?: ScopeRef; readonly status?: string; readonly taskId?: string; readonly limit?: number }

export interface WorldExperimentRunResult {
  readonly experiment: WorldExperiment;
  readonly executed: boolean;
  readonly reason: string | null;
  readonly outcomeClass: TaskOutcomeClass;
  readonly runId: string | null;
  readonly passed: boolean | null;
  readonly verificationEvidence: readonly PromotionEvidenceResult[];
}

export interface WorldExperimentRunInput {
  readonly id: string;
  /** Current host-registered command templates; Rust only accepts the experiment's allowedCommandId. */
  readonly commands?: readonly HostVerificationCommandTemplate[];
}

export interface ConflictAdjudicationResult {
  readonly conflictCase: ConflictCase;
  readonly adjudication: ConflictEvaluation;
  readonly decisions: readonly JsonValue[];
  readonly experiment: WorldExperiment | null;
}

export interface ConflictCaseListFilter {
  readonly scope?: ScopeRef;
  readonly type?: ConflictType;
  readonly outcome?: ConflictOutcome;
  readonly taskId?: string;
  readonly limit?: number;
}

export type MemoryWorldRequest =
  | { readonly action: 'create-rule'; readonly input: WorldRuleInput }
  | { readonly action: 'get-rule'; readonly id: string }
  | { readonly action: 'list-rules'; readonly filter?: WorldRuleListFilter }
  | { readonly action: 'submit-rule'; readonly id: string }
  | { readonly action: 'verify-rule'; readonly id: string; readonly input: WorldRuleVerificationInput }
  | { readonly action: 'activate-rule'; readonly id: string }
  | { readonly action: 'retire-rule'; readonly id: string; readonly input?: WorldRuleTransitionInput }
  | { readonly action: 'refute-rule'; readonly id: string; readonly input?: WorldRuleTransitionInput }
  | { readonly action: 'revise-rule'; readonly id: string; readonly input: WorldRuleRevisionInput }
  | { readonly action: 'register-prediction'; readonly input: WorldPredictionInput }
  | { readonly action: 'get-prediction'; readonly id: string }
  | { readonly action: 'list-predictions'; readonly filter?: WorldPredictionListFilter }
  | { readonly action: 'settle-prediction'; readonly id: string; readonly input: WorldPredictionSettlement }
  | { readonly action: 'mark-prediction-contaminated'; readonly id: string; readonly input: WorldPredictionContaminationInput }
  | { readonly action: 'process-predictions'; readonly options?: WorldPredictionProcessOptions }
  | { readonly action: 'rebuild-calibration' }
  | { readonly action: 'list-calibration'; readonly filter?: WorldCalibrationFilter }
  | { readonly action: 'get-calibration'; readonly filter: WorldCalibrationFilter }
  | { readonly action: 'select-injectable'; readonly options?: WorldPredictionSelectionOptions }
  | { readonly action: 'state-card'; readonly options?: WorldStateCardOptions }
  | { readonly action: 'rebuild-meta' }
  | { readonly action: 'list-meta'; readonly filter?: MemoryMetaFilter }
  | { readonly action: 'experiment-signals'; readonly options?: WorldExperimentSignalOptions }
  | { readonly action: 'upsert-entity'; readonly input: EntityUpsertInput }
  | { readonly action: 'get-entity'; readonly reference: string }
  | { readonly action: 'list-entities'; readonly filter?: EntityListFilter }
  | { readonly action: 'merge-entities'; readonly input: EntityMergeInput }
  | { readonly action: 'split-entity'; readonly entityId: string; readonly reason?: string }
  | { readonly action: 'list-entity-links'; readonly filter?: EntityLinkFilter }
  | { readonly action: 'adjudicate-conflict'; readonly input: ConflictAdjudicationInput }
  | { readonly action: 'list-conflicts'; readonly filter?: ConflictCaseListFilter }
  | { readonly action: 'get-conflict'; readonly id: string }
  | { readonly action: 'conflict-policy-table' }
  | { readonly action: 'create-experiment'; readonly input: WorldExperimentInput }
  | { readonly action: 'get-experiment'; readonly id: string }
  | { readonly action: 'list-experiments'; readonly filter?: WorldExperimentListFilter };

export interface MemoryWorldResult {
  readonly rule?: WorldRule;
  readonly rules?: readonly WorldRule[];
  readonly prediction?: WorldPrediction;
  readonly predictions?: readonly WorldPrediction[];
  readonly process?: WorldPredictionProcessReport;
  readonly calibration?: readonly WorldCalibrationState[];
  readonly calibrationState?: WorldCalibrationState;
  readonly selection?: WorldPredictionSelection;
  readonly stateCard?: WorldStateCard;
  readonly meta?: readonly MemoryMetaEntry[];
  readonly signals?: readonly WorldExperimentSignal[];
  readonly entity?: MemoryEntity;
  readonly entities?: readonly MemoryEntity[];
  readonly merge?: EntityMergeResult;
  readonly links?: readonly MemoryEntityLink[];
  readonly conflict?: ConflictAdjudicationResult;
  readonly conflicts?: readonly ConflictCase[];
  readonly conflictPolicy?: ConflictPolicyTable;
  readonly experiment?: WorldExperiment;
  readonly experiments?: readonly WorldExperiment[];
  readonly reflectionsScheduled?: readonly string[];
}

/** World/entities use-case surface (separate from the core recall/govern MemoryModule). */
export interface MemoryWorldModule {
  world(input: MemoryWorldRequest, ctx: CallCtx): Promise<MemoryWorldResult>;
  /** Runs one experiment through the explicit host VerificationCommands port (Rust never spawns). */
  worldExperimentRun(input: WorldExperimentRunInput, ctx: CallCtx, commands: VerificationCommands): Promise<WorldExperimentRunResult>;
}
