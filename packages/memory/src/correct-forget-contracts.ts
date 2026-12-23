/** Public contracts for correction/retraction proposals, forget requests and cascade deletion (Spec #37 T08 / ticket #45). */
import type { MemoryScope, MemoryScopeFilter } from './contracts.ts';
import type { ContextMemoryRecord, MemoryValidity } from './record-contracts.ts';

export const MEMORY_CORRECTION_POLICY_VERSION = 'memory-correction-policy/v1' as const;
export const MEMORY_CORRECTION_GENERATOR_VERSION = 'dsh-copilot-memory/correct-forget-1' as const;
export const MEMORY_CORRECTION_NOTICE = 'Corrections and retractions submitted by the model are evidence proposals adjudicated by the deterministic policy engine. An applied proposal adds a new immutable revision and never overwrites the original text. Hard forget is restricted to the user or host.' as const;
export const MEMORY_FORGET_REQUEST_NOTICE = 'A forget request records a pending privacy request only; the model cannot execute a hard delete. Only the user or host can release the request and run the cascade.' as const;

/** What a correction proposal asks the policy engine to do. */
export const MEMORY_CORRECTION_REQUEST_KINDS = ['correct', 'retract'] as const;
export type MemoryCorrectionRequestKind = (typeof MEMORY_CORRECTION_REQUEST_KINDS)[number];

export const MEMORY_CORRECTION_REQUESTED_BY = ['agent', 'user', 'host'] as const;
export type MemoryCorrectionRequestedBy = (typeof MEMORY_CORRECTION_REQUESTED_BY)[number];

export const MEMORY_CORRECTION_PROPOSAL_STATUSES = ['applied', 'rejected'] as const;
export type MemoryCorrectionProposalStatus = (typeof MEMORY_CORRECTION_PROPOSAL_STATUSES)[number];

/** A model/user/host correction or retraction proposal and its deterministic adjudication. */
export interface MemoryCorrectionProposal {
  readonly id: string;
  readonly logicalId: string;
  readonly baseVersionId: string | null;
  readonly requestKind: MemoryCorrectionRequestKind;
  readonly proposedClaim: string | null;
  readonly proposedMemoryType: string | null;
  readonly proposedValidity: MemoryValidity | null;
  readonly evidenceRefs: readonly string[];
  readonly reason: string;
  readonly requestedBy: MemoryCorrectionRequestedBy;
  readonly status: MemoryCorrectionProposalStatus;
  readonly decisionCode: string;
  readonly decisionReason: string;
  readonly resultVersionId: string | null;
  readonly scope: MemoryScope;
  readonly policyVersion: string;
  readonly createdAt: string;
  readonly decidedAt: string | null;
}

export interface MemoryCorrectionProposalInput {
  /** Target MemoryRecord logicalId (or a known versionId). Always resolved inside caller-visible scope. */
  readonly id: string;
  /** New claim text. At least one of content/kind/validity must change. */
  readonly content?: string | undefined;
  /** Alias for content accepted from API callers that use the record field name. */
  readonly claim?: string | undefined;
  /** New memoryType (fact, decision, preference, constraint, procedure, rule, hypothesis, prediction). */
  readonly kind?: string | undefined;
  readonly memoryType?: string | undefined;
  /** Proposed new validity (current, expired, invalidated, stale). */
  readonly validity?: string | undefined;
  readonly evidenceRefs?: readonly (string | { readonly evidenceId?: string | undefined })[] | undefined;
  readonly reason: string;
  readonly scope?: MemoryScopeFilter | undefined;
}

export interface MemoryRetractionProposalInput {
  readonly id: string;
  readonly evidenceRefs?: readonly (string | { readonly evidenceId?: string | undefined })[] | undefined;
  readonly reason: string;
  readonly scope?: MemoryScopeFilter | undefined;
}

export interface MemoryCorrectionProposalResult {
  readonly ok: boolean;
  readonly code?: string | undefined;
  readonly reason?: string | undefined;
  readonly applied: boolean;
  readonly decisionCode?: string | undefined;
  readonly decisionReason?: string | undefined;
  readonly proposal?: MemoryCorrectionProposal | undefined;
  readonly record?: ContextMemoryRecord | undefined;
  readonly previousRecord?: ContextMemoryRecord | undefined;
}

export interface MemoryCorrectionProposalFilter {
  readonly logicalId?: string | undefined;
  readonly status?: MemoryCorrectionProposalStatus | undefined;
  readonly requestKind?: MemoryCorrectionRequestKind | undefined;
  readonly requestedBy?: MemoryCorrectionRequestedBy | undefined;
  readonly limit?: number | undefined;
}

// ---- forget requests (model may only request; owner/host releases) ----

export const MEMORY_FORGET_REQUEST_STATUSES = ['pending', 'released', 'rejected'] as const;
export type MemoryForgetRequestStatus = (typeof MEMORY_FORGET_REQUEST_STATUSES)[number];

export interface MemoryForgetRequestInput {
  readonly id: string;
  readonly reason: string;
  readonly scope?: MemoryScopeFilter | undefined;
}

export interface MemoryForgetRequest {
  readonly id: string;
  readonly logicalId: string;
  readonly targetVersionId: string | null;
  readonly reason: string;
  readonly requestedBy: string;
  readonly status: MemoryForgetRequestStatus;
  readonly decisionCode: string | null;
  readonly decisionReason: string | null;
  readonly releasedBy: string | null;
  readonly releasedAt: string | null;
  readonly resultCounts: Readonly<Record<string, number>> | null;
  readonly scope: MemoryScope;
  readonly policyVersion: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MemoryForgetRequestResult {
  readonly ok: boolean;
  readonly code?: string | undefined;
  readonly reason?: string | undefined;
  readonly request?: MemoryForgetRequest | undefined;
  /** True when this call created a new request; false when an identical pending request already existed. */
  readonly created?: boolean | undefined;
}

export interface MemoryForgetAttemptResult extends MemoryForgetRequestResult {
  /** Always true: a model-facing hard forget attempt is denied and only leaves a request. */
  readonly denied?: boolean | undefined;
}

export interface MemoryForgetReleaseResult {
  readonly ok: boolean;
  readonly code?: string | undefined;
  readonly reason?: string | undefined;
  readonly request?: MemoryForgetRequest | undefined;
  readonly deleted: boolean;
  readonly alreadyDeleted?: boolean | undefined;
  readonly counts?: Readonly<Record<string, number>> | undefined;
  readonly warnings?: readonly string[] | undefined;
}

export interface MemoryForgetRequestFilter {
  readonly logicalId?: string | undefined;
  readonly status?: MemoryForgetRequestStatus | undefined;
  readonly limit?: number | undefined;
}

// ---- numeric cascade audit ----

export type MemoryCascadeOutcome = 'deleted' | 'failed' | 'partial';

export interface MemoryCascadeAudit {
  readonly id: string;
  readonly auditKind: string;
  readonly targetRef: string;
  readonly scope: MemoryScope;
  readonly actor: string;
  readonly reasonCode: string;
  readonly outcome: MemoryCascadeOutcome;
  readonly counts: Readonly<Record<string, number>>;
  readonly errorCode: string | null;
  readonly createdAt: string;
}

export interface MemoryCascadeAuditFilter {
  readonly auditKind?: string | undefined;
  readonly targetRef?: string | undefined;
  readonly limit?: number | undefined;
}

export interface MemoryTaskDataDeletionResult {
  readonly ok: boolean;
  readonly code?: string | undefined;
  readonly reason?: string | undefined;
  readonly counts: Readonly<Record<string, number>>;
  readonly warnings?: readonly string[] | undefined;
  readonly errorCode?: string | undefined;
  readonly auditId?: string | undefined;
}

/** Top-level export-v2 whitelist: derived view/state tables are never exported (they are rebuildable). */
export const MEMORY_EXPORT_V2_WHITELIST = Object.freeze([
  'format', 'formatVersion', 'schemaVersion', 'exportedAt', 'includesSecrets',
  'commitments', 'evidence', 'revisions', 'relations', 'taskExperiences',
  'memorySkills', 'memoryRecords', 'entities', 'entityAliases', 'memoryEntities',
  'conflictCases', 'worldExperiments',
  'memorySpaces', 'spaceMembers', 'memorySpaceAudit', 'mediaRefs', 'memoryWebhooks', 'summary',
] as const);

export const MEMORY_EXPORT_V2_DERIVED_EXCLUSIONS = Object.freeze([
  'calibration_state', 'memory_meta', 'pages', 'page_revisions', 'observations',
  'memory_unit_views', 'memory_task_states', 'taskStates', 'memoryUnitViews',
  'calibrationState', 'worldCalibrationState', 'world_calibration_state', 'memoryMeta',
  'worldRules', 'worldPredictions', 'reflectionEpisodes', 'decisionRuns', 'recallReceipts',
  'recallAttributions', 'memoryUse', 'memoryCredit', 'evaluationRuns', 'evalJobs',
  'progressStates', 'stepAssessments', 'trajectoryAssessments', 'strategyAssessments',
  'inferenceCosts', 'verificationRuns',
] as const);

/** Numeric-only record deletion audit row (no statement text, excerpts or free-text reasons). */
export interface MemoryRecordDeletionAuditEntry {
  readonly id: string;
  readonly logicalId: string;
  readonly scope: MemoryScope;
  readonly actor: string;
  readonly reasonCode: string;
  readonly outcome: string;
  readonly deletedAt: string;
  readonly counts: Readonly<Record<string, number>>;
}

export interface MemoryRecordDeletionAuditFilter {
  readonly logicalId?: string | undefined;
  readonly limit?: number | undefined;
}
