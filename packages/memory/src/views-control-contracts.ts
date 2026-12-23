/** Public contracts for the five views and owner/admin control plane (Spec #37 T14 / ticket #51). */
import type { MemoryCaller, MemoryExportPayload, MemoryScope, MemoryScopeFilter } from './contracts.ts';
import type { ContextMemoryRecord, MemoryRecordApplicability, MemoryRecordContext, MemoryEvidenceTier, MemoryGovernance, MemoryValidity, MemoryAuthorityClass, MemoryRecordSensitivity } from './record-contracts.ts';
import type { ConflictCase } from './entities-conflicts-contracts.ts';
import type { MemoryCreditRecord, MemoryUseRecord, RecallAttribution, MemoryValuePosterior } from './recall-credit-contracts.ts';
import type { PolicyDecision } from './promotion-policy-contracts.ts';

export const MEMORY_VIEW_POLICY_VERSION = 'memory-view-policy/v1' as const;
export const MEMORY_CONTROL_POLICY_VERSION = 'memory-control-policy/v1' as const;
export const MEMORY_LEARNING_FEED_EVENTS = ['admitted', 'tier_changed', 'superseded', 'merged', 'demoted', 'retired', 'user_corrected', 'forgotten'] as const;
export type MemoryLearningFeedEventKind = (typeof MEMORY_LEARNING_FEED_EVENTS)[number];
/** Alias retained for callers that name the feed discriminator type. */
export const MEMORY_LEARNING_FEED_EVENT_TYPES = MEMORY_LEARNING_FEED_EVENTS;
export const MEMORY_CARD_ACTIONS = ['view_detail', 'why_remembered', 'view_evidence', 'correct', 'retract', 'forget', 'pause', 'rollback'] as const;
export type MemoryCardAction = (typeof MEMORY_CARD_ACTIONS)[number];
export const MEMORY_CONTROL_PAUSE_KINDS = ['learning', 'recall', 'prediction'] as const;
export type MemoryControlPauseKind = (typeof MEMORY_CONTROL_PAUSE_KINDS)[number];
export const MEMORY_CONTROL_ACTIONS = ['pause', 'resume', 'never_ask', 'export', 'delete', 'retract', 'rollback', 'correct'] as const;
export type MemoryControlAction = (typeof MEMORY_CONTROL_ACTIONS)[number];
export const MEMORY_CONTROL_ACTOR_ROLES = ['owner', 'admin', 'user', 'agent'] as const;
export type MemoryControlActorRole = (typeof MEMORY_CONTROL_ACTOR_ROLES)[number];
export const MEMORY_DETAIL_VIEWS = ['all', 'why', 'evidence', 'applicability', 'result', 'version'] as const;
export type MemoryDetailView = (typeof MEMORY_DETAIL_VIEWS)[number];

export interface MemoryLastOutcomeView {
  readonly label: string;
  readonly method: string;
  readonly confidence: number | null;
  readonly ref: string | null;
  readonly attributionId?: string | null | undefined;
  readonly effectEvidence?: string | null | undefined;
  readonly contentTruth?: string | null | undefined;
  readonly cause?: string | null | undefined;
  readonly costFlag?: boolean | undefined;
}

/** Required minimum fields of one user-visible memory card. */
export interface MemoryViewCard {
  readonly logicalId: string;
  readonly versionId: string | null;
  readonly version: number | null;
  readonly recordKind: string | null;
  readonly memoryType: string | null;
  readonly title: string;
  readonly claim: string;
  readonly contextSummary: string;
  readonly context?: MemoryRecordContext | undefined;
  readonly scope: MemoryScope;
  readonly applicability: MemoryRecordApplicability;
  readonly evidenceTier: MemoryEvidenceTier;
  readonly governanceStatus: MemoryGovernance;
  readonly governance: MemoryGovernance;
  readonly validity: MemoryValidity;
  readonly lastOutcome: MemoryLastOutcomeView;
  readonly tokenCost: number | null;
  readonly actions: readonly MemoryCardAction[];
  readonly whyRememberedRef: string;
  readonly pinned: boolean;
  readonly authorityClass: MemoryAuthorityClass | string;
  readonly sensitivity: MemoryRecordSensitivity | string;
  readonly retentionPolicy: string;
  readonly redacted?: boolean | undefined;
}

export interface MemoryExplanationStage {
  readonly stage: 'evidence' | 'candidate' | 'policy' | 'revision' | 'outcome';
  readonly refs: readonly string[];
  readonly versionRefs: readonly string[];
  readonly at: string | null;
  readonly actor: string | null;
  readonly policyVersion: string | null;
  readonly decisionCode?: string | null | undefined;
}

/** A view generated exclusively from stored evidence/policy/revision/outcome history; never free text input. */
export interface MemoryExplanation {
  readonly generatedFrom: 'decision_history';
  readonly logicalId: string;
  readonly versionId: string;
  readonly generatedAt: string;
  readonly policyVersion: string;
  readonly refs: readonly string[];
  readonly versionRefs: readonly string[];
  readonly decisionRefs: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly stages: readonly MemoryExplanationStage[];
  readonly trace: readonly MemoryExplanationStage[];
  readonly decisionTrace: readonly MemoryExplanationStage[];
  readonly versions: readonly string[];
}

export interface MemoryDetailEvidence {
  readonly evidenceId: string;
  readonly locator: string;
  readonly relation: string;
  readonly independenceKey: string;
  readonly available: boolean;
  readonly sourceKind?: string | null | undefined;
  readonly sourceRef?: string | null | undefined;
  readonly excerpt?: string | null | undefined;
  readonly recordedAt?: string | null | undefined;
  readonly occurredAt?: string | null | undefined;
  readonly retentionStatus?: string | null | undefined;
}

export interface MemoryVersionChange { readonly field: string; readonly before: unknown; readonly after: unknown; }
export interface MemoryVersionDiff {
  readonly fromVersionId: string;
  readonly toVersionId: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly changes: readonly MemoryVersionChange[];
}
export interface MemoryVersionSummary {
  readonly logicalId: string;
  readonly versionId: string;
  readonly version: number;
  readonly claim: string;
  readonly evidenceTier: MemoryEvidenceTier;
  readonly governance: MemoryGovernance;
  readonly validity: MemoryValidity;
  readonly createdAt: string;
  readonly actor: string;
  readonly generatorVersion: string;
  readonly policyVersion: string;
  readonly supersedes: readonly string[];
  readonly mergedFrom: readonly string[];
}
export interface MemoryFalsifier {
  readonly kind: string;
  readonly refs: readonly string[];
  readonly conditions: readonly string[];
  readonly policyVersion: string;
  readonly blocksHighImpact?: boolean | undefined;
}
export interface MemoryDetailMethodSummary {
  readonly useWeights: Readonly<Record<string, number>>;
  readonly useKinds: readonly string[];
  readonly attributionMethods: readonly string[];
  readonly creditMethods: readonly string[];
  readonly posteriorMethod: string;
  readonly confidenceMethod: string;
}
export interface MemoryDetail extends MemoryViewCard {
  readonly whyRemembered: MemoryExplanation;
  readonly explanation: MemoryExplanation;
  readonly evidence: readonly MemoryDetailEvidence[];
  readonly evidenceRefs: readonly unknown[];
  readonly verificationRefs: readonly string[];
  readonly outcomeRefs: readonly string[];
  readonly confidenceInterval: unknown;
  readonly provenance: unknown;
  readonly decisionTrace: readonly MemoryExplanationStage[];
  readonly decisions: readonly PolicyDecision[];
  readonly correctionProposals: readonly unknown[];
  readonly uses: readonly MemoryUseRecord[];
  readonly attributions: readonly RecallAttribution[];
  readonly credits: readonly MemoryCreditRecord[];
  readonly posterior: MemoryValuePosterior;
  readonly useCreditMethod: MemoryDetailMethodSummary;
  readonly conflicts: readonly ConflictCase[];
  readonly versionDiff: MemoryVersionDiff | null;
  readonly versionHistory: readonly MemoryVersionSummary[];
  readonly versionHistoryRefs: readonly string[];
  readonly whatWouldOverturnIt: readonly MemoryFalsifier[];
  readonly falsifiers: readonly MemoryFalsifier[];
  readonly tokenCost: number | null;
  readonly actions: readonly MemoryCardAction[];
}

export interface MemoryLearningFeedEvent extends MemoryViewCard {
  readonly id: string;
  readonly kind: MemoryLearningFeedEventKind;
  readonly type: MemoryLearningFeedEventKind;
  readonly recordedAt: string;
  readonly actor: string | null;
  readonly policyVersion: string | null;
  readonly refs: readonly string[];
  readonly decisionRefs: readonly string[];
  readonly versionRefs: readonly string[];
  readonly fromVersionId: string | null;
  readonly card: MemoryViewCard;
}
export interface LearningFeedOptions {
  readonly scope?: MemoryScopeFilter | undefined;
  readonly kinds?: readonly MemoryLearningFeedEventKind[] | undefined;
  readonly types?: readonly MemoryLearningFeedEventKind[] | undefined;
  readonly logicalId?: string | undefined;
  readonly since?: string | undefined;
  readonly limit?: number | undefined;
}
export interface MemoryLearningFeed {
  readonly generatedAt: string;
  readonly policyVersion: string;
  readonly total: number;
  readonly events: readonly MemoryLearningFeedEvent[];
  readonly items: readonly MemoryLearningFeedEvent[];
}
export interface MemoryDetailOptions { readonly view?: MemoryDetailView | undefined; readonly versionId?: string | undefined; }

export interface PausedMemoryControl {
  readonly kind: MemoryControlPauseKind;
  readonly paused: boolean;
  readonly expiresAt: string | null;
  readonly updatedAt: string | null;
  readonly updatedBy: string | null;
}
export interface MemoryControlState {
  readonly generatedAt: string;
  readonly policyVersion: string;
  readonly neverAsk: boolean;
  readonly neverAskConfigRef: string;
  readonly paused: Readonly<Record<MemoryControlPauseKind, boolean>>;
  readonly pauseItems: readonly PausedMemoryControl[];
  readonly pausedKinds: readonly MemoryControlPauseKind[];
}
export interface MemoryControlActor extends MemoryCaller {
  readonly role?: MemoryControlActorRole | string | undefined;
  readonly actorRole?: MemoryControlActorRole | string | undefined;
}
export interface MemoryControlAppliedChange { readonly key: string; readonly before: unknown; readonly after: unknown; readonly expiresAt: string | null; }
export interface MemoryControlAuditEntry {
  readonly id: string;
  readonly action: MemoryControlAction | string;
  readonly scope: MemoryScope | null;
  readonly targetRef: string | null;
  readonly actor: string;
  readonly actorRole: MemoryControlActorRole | string;
  readonly outcome: 'applied' | 'no_change' | 'denied' | 'failed' | string;
  readonly errorCode: string | null;
  readonly before: unknown;
  readonly after: unknown;
  readonly policyVersion: string;
  readonly createdAt: string;
}
export interface MemoryControlInput {
  readonly action?: MemoryControlAction | string | undefined;
  readonly pause?: boolean | MemoryControlPauseKind | string | readonly (MemoryControlPauseKind | string)[] | Readonly<Record<string, unknown>> | undefined;
  readonly resume?: boolean | MemoryControlPauseKind | string | readonly (MemoryControlPauseKind | string)[] | undefined;
  readonly neverAsk?: boolean | undefined;
  readonly scope?: MemoryScope | string | undefined;
  readonly scopeType?: string | undefined;
  readonly scopeId?: string | undefined;
  readonly ttl?: number | string | null | undefined;
  readonly ttlMs?: number | null | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly ref?: string | undefined;
  readonly id?: string | undefined;
  readonly logicalId?: string | undefined;
  readonly versionId?: string | undefined;
  readonly version?: number | undefined;
  readonly content?: string | undefined;
  readonly claim?: string | undefined;
  readonly kind?: string | undefined;
  readonly memoryType?: string | undefined;
  readonly validity?: string | undefined;
  readonly reason?: string | undefined;
  readonly evidenceRefs?: readonly unknown[] | undefined;
  readonly role?: string | undefined;
  readonly actorRole?: string | undefined;
  readonly caller?: MemoryControlActor | undefined;
  readonly actor?: string | undefined;
}
export interface MemoryControlResult {
  readonly ok: boolean;
  readonly code?: string | undefined;
  readonly reason?: string | undefined;
  readonly action: MemoryControlAction | string;
  readonly state: MemoryControlState;
  readonly changed: boolean;
  readonly changes: readonly MemoryControlAppliedChange[];
  readonly auditId?: string | undefined;
  readonly audit?: MemoryControlAuditEntry | undefined;
  readonly deleted?: boolean | undefined;
  readonly alreadyDeleted?: boolean | undefined;
  readonly counts?: Readonly<Record<string, number>> | undefined;
  readonly applied?: boolean | undefined;
  readonly record?: ContextMemoryRecord | undefined;
  readonly previousRecord?: ContextMemoryRecord | undefined;
  readonly export?: MemoryExportPayload | undefined;
  readonly payload?: MemoryExportPayload | undefined;
}
export interface MemoryControlAuditFilter { readonly action?: string | undefined; readonly scope?: MemoryScopeFilter | undefined; readonly limit?: number | undefined; readonly outcome?: string | undefined; }

export interface MemoryQualityOpsFilter { readonly scope?: MemoryScopeFilter | undefined; readonly limit?: number | undefined; }
export interface MemoryQualityOps {
  readonly generatedAt: string;
  readonly policyVersion: string;
  readonly candidateCount: number;
  readonly discardedAggregates: readonly { readonly category: string; readonly code: string; readonly count: number }[];
  readonly policyRejections: readonly { readonly decisionCode: string; readonly count: number }[];
  readonly privacy: { readonly blocked: number; readonly redacted: number };
  readonly jobs: { readonly pending: number; readonly failed: number; readonly completed: number; readonly timeout: number; readonly budgetSkipped: number };
  readonly calibration: { readonly decisionStates: number; readonly decisionGateEligible: number; readonly worldStates: number; readonly worldGateEligible: number; readonly contaminatedExcluded: number };
  readonly promotions: { readonly applied: number; readonly demoted: number; readonly rollbacks: number; readonly automaticPrecision: number | null; readonly rollbackRate: number | null };
  readonly retained: { readonly records: number; readonly expired: number; readonly versions: number };
  readonly pendingApprovals: 0;
  readonly pendingApprovalItems: readonly never[];
}
