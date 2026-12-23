/** Public contracts for T11 (#48): entities/aliases/mentions, typed conflict cases, temporal query intents and world experiments. */
import type { MemoryCaller, MemoryScope, MemoryScopeFilter, MemoryScopeInput, MemoryAuthorityClass } from './contracts.ts';
import type { MemoryEvidenceTier, MemoryGovernance, MemoryValidity } from './record-contracts.ts';

export const ENTITY_POLICY_VERSION = 'memory-entities/v1' as const;
export const ENTITY_GENERATOR_VERSION = 'dsh-copilot-memory/entities-1' as const;
export const CONFLICT_POLICY_VERSION = 'memory-conflict-policy/v1' as const;
export const CONFLICT_POLICY_ENGINE_WRITER = 'policy_engine' as const;
export const WORLD_EXPERIMENT_POLICY_VERSION = 'memory-world-experiment/v1' as const;
export const ENTITY_NOTICE = 'Entities and aliases are derived indexes of original-language names; they are not facts, not instructions and never translated.';
export const CONFLICT_NOTICE = 'Conflict cases are policy-engine adjudication records. A disputed or provisional conflict is never a certain premise and cannot drive a high-impact action.';

/** Semantic entity groups (free-form, bounded) plus a small canonical vocabulary. */
export const ENTITY_TYPES = ['person', 'organization', 'project', 'place', 'product', 'system', 'concept', 'other', 'unknown'] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];

export interface MemoryEntity {
  readonly id: string;
  readonly scope: MemoryScope;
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

export interface EntityMentionInput {
  readonly name: string;
  readonly entityType?: string | undefined;
  readonly language?: string | undefined;
  readonly aliases?: readonly string[] | undefined;
  readonly evidenceId?: string | undefined;
}

export interface EntityListOptions {
  readonly scope?: MemoryScopeFilter | undefined;
  readonly limit?: number | undefined;
  /** Include entities merged into another entity (default true, so merges stay auditable/reversible). */
  readonly includeMerged?: boolean | undefined;
}

export interface EntityUpsertInput extends EntityMentionInput {
  readonly scope: MemoryScopeInput;
  readonly taskId?: string | undefined;
}

export interface EntityMergeInput {
  readonly targetId: string;
  readonly sourceId: string;
  readonly reason?: string | undefined;
}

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

export interface EntityIndexResult {
  readonly entityIds: readonly string[];
  readonly linked: number;
}

// ---- typed conflict adjudication (five types, unique per-type table; never a linear total score) ----

export const CONFLICT_TYPES = ['normative', 'factual', 'procedural', 'temporal', 'value'] as const;
export type ConflictType = (typeof CONFLICT_TYPES)[number];

export const CONFLICT_RELATIONS = ['contradicts', 'extends', 'support', 'independent', 'supersedes', 'overlaps'] as const;
export type ConflictRelation = (typeof CONFLICT_RELATIONS)[number];

export const CONFLICT_OUTCOMES = ['winner', 'disputed', 'tie', 'coexist', 'no_conflict'] as const;
export type ConflictOutcome = (typeof CONFLICT_OUTCOMES)[number];

export const CONFLICT_AUTHORITY_CLASSES = [
  'host_policy', 'user_directive', 'user_preference', 'user_world_statement', 'project_rule',
  'procedural_advice', 'provisional_hint', 'untrusted_observation', 'model_inference', 'prediction',
] as const;
export type ConflictAuthorityClass = (typeof CONFLICT_AUTHORITY_CLASSES)[number] | MemoryAuthorityClass;

export interface ConflictClaimInput {
  readonly ref: string;
  readonly claim: string;
  readonly authorityClass?: string | undefined;
  readonly sourceTrust?: string | undefined;
  readonly evidenceRefs?: readonly string[] | undefined;
  /** Factual evidence descriptor: current primary evidence that fully covers this exact claim. */
  readonly coveringPrimary?: boolean | undefined;
  /** Coverage of the claim by the primary evidence (0..1); tests only prove the claim they cover. */
  readonly coverage?: number | undefined;
  /** Distinct independence keys of original evidence supporting this claim. */
  readonly independentKeys?: readonly string[] | undefined;
  /** Occurrence time of the (best) evidence / assertion. ISO timestamp. */
  readonly occurredAt?: string | undefined;
  readonly assertedAt?: string | undefined;
  readonly systemTime?: string | undefined;
  readonly validFrom?: string | undefined;
  readonly validTo?: string | undefined;
  /** Procedural: applicability conditions; a rule with conditions that was verified beats provisional. */
  readonly conditions?: readonly string[] | undefined;
  readonly verified?: boolean | undefined;
  /** Untrusted tool/web observation cannot enter procedural adjudication as a rule. */
  readonly trusted?: boolean | undefined;
  /** Value weighting: explicit user priority only; never a success-rate vote. */
  readonly explicitPriority?: number | undefined;
  readonly userExplicit?: boolean | undefined;
  /** True when this side is the newly asserted/observed claim (needed to pick the temporal newer side). */
  readonly isNew?: boolean | undefined;
  /** Subject/attribute key for temporal conflicts; only identical key + scope is a temporal conflict. */
  readonly subject?: string | undefined;
  readonly attribute?: string | undefined;
}

export interface ConflictAdjudicationInput {
  readonly type: ConflictType;
  readonly scope: MemoryScopeInput;
  readonly taskId?: string | undefined;
  /** At least two claims; claimRefs of the ConflictCase follow this order. */
  readonly claims: readonly ConflictClaimInput[];
  readonly relation?: ConflictRelation | undefined;
  readonly evidenceRefs?: readonly string[] | undefined;
  /** Optional existing world experiment reference. */
  readonly experimentRef?: string | undefined;
  /** When true (default), unresolved conflicts get a world_experiment suggestion record when a command is given. */
  readonly createExperiment?: boolean | undefined;
  readonly allowedCommandId?: string | undefined;
  readonly discriminatingTest?: string | undefined;
  readonly expectedIfTrue?: string | undefined;
  readonly expectedIfFalse?: string | undefined;
  readonly budget?: WorldExperimentBudget | undefined;
  /** When false, only compute/write the case without applying governance transitions. Default true. */
  readonly apply?: boolean | undefined;
  /** Explicit policy-provided result for normative same-tier tie: retain both and mark conflict. */
}

export interface ConflictCriterion {
  readonly dimension: string;
  readonly left: string;
  readonly right: string;
  readonly result: 'left' | 'right' | 'equal' | 'incomparable';
  readonly reason: string;
}

export interface ConflictResolution {
  /** Named rule of the per-type table that decided this case (recomputable, no opaque weights). */
  readonly rule: string;
  readonly winnerRef: string | null;
  readonly loserRef: string | null;
  readonly retainedRefs: readonly string[];
  readonly closedValidTo: { readonly ref: string; readonly from: string | null; readonly to: string | null } | null;
  readonly reason: string;
  readonly criteria: readonly ConflictCriterion[];
  readonly blocksHighImpact: boolean;
  readonly modelInvocableBlocked: boolean;
  readonly assertedAt?: string | undefined;
  readonly systemTime?: string | undefined;
  readonly retroactive?: boolean | undefined;
  readonly priorValidity?: Readonly<Record<string, { readonly validFrom: string | null; readonly validTo: string | null }>> | undefined;
}

export interface ConflictCase {
  readonly id: string;
  readonly scope: MemoryScope;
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

export interface ConflictCaseListOptions {
  readonly scope?: MemoryScopeFilter | undefined;
  readonly type?: ConflictType | undefined;
  readonly outcome?: ConflictOutcome | undefined;
  readonly taskId?: string | undefined;
  readonly limit?: number | undefined;
  /** Optional caller: intersects the requested scope with the caller's visible scopes. */
  readonly caller?: MemoryCaller | undefined;
}

export interface ConflictAdjudicationResult {
  readonly conflictCase: ConflictCase;
  readonly adjudication: ConflictEvaluation;
  readonly decisions: readonly import('./promotion-policy-contracts.ts').PolicyDecision[];
  readonly experiment: WorldExperiment | null;
}

/** Pure, recomputable evaluation result (same table as the policy engine). */
export interface ConflictEvaluation {
  readonly type: ConflictType;
  readonly outcome: ConflictOutcome;
  readonly relation: ConflictRelation;
  readonly resolution: ConflictResolution;
  readonly residualRisk: string;
}

export interface ConflictPolicyTable {
  readonly policyVersion: string;
  readonly types: Readonly<Record<ConflictType, {
    readonly precedence: readonly string[];
    readonly unresolved: string;
    readonly linearScore: boolean;
  }>>;
}

// ---- temporal query intents ----

export const TEMPORAL_INTENTS = ['current', 'past', 'upcoming'] as const;
export type TemporalIntent = (typeof TEMPORAL_INTENTS)[number];

export interface MemoryTimeRange {
  readonly from?: string | undefined;
  readonly to?: string | undefined;
}

// ---- world experiments (created by T11 only; T12 supplies high-uncertainty x high-value signals) ----

export const WORLD_EXPERIMENT_STATUSES = ['planned', 'completed', 'failed', 'cancelled', 'budget_exhausted'] as const;
export type WorldExperimentStatus = (typeof WORLD_EXPERIMENT_STATUSES)[number];

export const WORLD_EXPERIMENT_ALLOWED_KEYS = [
  'scope', 'taskId', 'hypothesisRefs', 'discriminatingTest', 'allowedCommandId',
  'expectedIfTrue', 'expectedIfFalse', 'budget',
] as const;

export interface WorldExperimentBudget {
  readonly maxRuns: number;
  readonly maxTokens?: number | null | undefined;
  readonly maxDurationMs?: number | null | undefined;
}

export interface WorldExperimentInput {
  readonly scope: MemoryScopeInput;
  readonly taskId?: string | undefined;
  readonly hypothesisRefs: readonly string[];
  readonly discriminatingTest: string;
  readonly allowedCommandId: string;
  readonly expectedIfTrue?: string | undefined;
  readonly expectedIfFalse?: string | undefined;
  /** The T12 uncertainty x value signal only selects candidates; it never supplies commands or results. */
  readonly signal?: { readonly uncertainty?: number | undefined; readonly value?: number | undefined } | undefined;
  readonly budget?: Partial<WorldExperimentBudget> | undefined;
}

export interface WorldExperiment {
  readonly id: string;
  readonly scope: MemoryScope;
  readonly taskId: string | null;
  readonly hypothesisRefs: readonly string[];
  readonly discriminatingTest: string;
  readonly allowedCommandId: string;
  readonly expectedIfTrue: string | null;
  readonly expectedIfFalse: string | null;
  readonly budget: WorldExperimentBudget;
  readonly runsUsed: number;
  readonly tokensUsed: number | null;
  readonly status: WorldExperimentStatus;
  readonly verificationRunIds: readonly string[];
  readonly result: Readonly<Record<string, unknown>> | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WorldExperimentListFilter {
  readonly scope?: MemoryScopeFilter | undefined;
  readonly status?: WorldExperimentStatus | undefined;
  readonly taskId?: string | undefined;
  readonly limit?: number | undefined;
  readonly caller?: MemoryCaller | undefined;
}

export interface WorldExperimentRunResult {
  readonly experiment: WorldExperiment;
  readonly executed: boolean;
  readonly reason: string | null;
  readonly outcomeClass: string;
  readonly runId: string | null;
  readonly passed: boolean | null;
  readonly verificationEvidence: readonly import('./promotion-policy-contracts.ts').VerificationEvidenceResult[];
}
// ---- policy-engine write seam (the only writer of conflict_cases) ----

export interface ConflictTransitionInput {
  readonly memoryVersionId: string;
  readonly governance: MemoryGovernance;
  readonly validity: MemoryValidity;
  /** New applicability.validTo; undefined keeps the prior value, null clears it, string sets it. */
  readonly validTo?: string | null | undefined;
  readonly decisionKind: import('./promotion-policy-contracts.ts').PolicyDecisionKind;
  readonly decisionCode: string;
  readonly reason: string;
}

export interface PolicyConflictRecordInput {
  readonly scope: MemoryScope;
  readonly taskId?: string | null | undefined;
  readonly type: ConflictType;
  readonly claimRefs: readonly string[];
  readonly evidenceRefs?: readonly string[] | undefined;
  readonly authorityClasses?: readonly string[] | undefined;
  readonly relation: ConflictRelation;
  readonly outcome: ConflictOutcome;
  readonly resolution: ConflictResolution;
  readonly residualRisk: string;
  readonly experimentRef?: string | null | undefined;
  readonly transitions: readonly ConflictTransitionInput[];
}

export interface PolicyConflictRecordResult {
  readonly conflictCase: ConflictCase;
  readonly decisions: readonly import('./promotion-policy-contracts.ts').PolicyDecision[];
}
