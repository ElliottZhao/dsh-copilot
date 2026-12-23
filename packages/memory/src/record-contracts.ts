/** Public contract for versioned, context-rich MemoryRecords (Spec #37 T03 / ticket #40). */
import type { MemoryScope, MemoryScopeFilter, MemoryScopeInput } from './contracts.ts';

export const MEMORY_RECORD_KINDS = ['commitment', 'rule', 'prediction'] as const;
export type MemoryRecordKind = (typeof MEMORY_RECORD_KINDS)[number];

export const MEMORY_RECORD_TYPES = [
  'fact', 'decision', 'preference', 'constraint',
  'procedure', 'rule', 'hypothesis', 'prediction',
] as const;
export type MemoryRecordMemoryType = (typeof MEMORY_RECORD_TYPES)[number];

export const MEMORY_RECORD_UNCLASSIFIED_TYPES = ['unknown', 'mixed'] as const;
export type MemoryRecordUnclassifiedType = (typeof MEMORY_RECORD_UNCLASSIFIED_TYPES)[number];

/** Types that belong to TaskState/DerivedView/Reflection and must not be coerced into a MemoryRecord. */
export const NON_RECORD_MEMORY_TYPES = [
  'state', 'task_state', 'reflection', 'reflection_episode', 'observation', 'page', 'profile', 'derived_view',
] as const;
export type NonRecordMemoryType = (typeof NON_RECORD_MEMORY_TYPES)[number];

/** Deterministic recordKind mapping; unknown/mixed types stay unclassified candidates. */
export const MEMORY_RECORD_TYPE_TO_KIND: Readonly<Record<MemoryRecordMemoryType, MemoryRecordKind>> = Object.freeze({
  fact: 'commitment',
  decision: 'commitment',
  preference: 'commitment',
  constraint: 'commitment',
  procedure: 'rule',
  rule: 'rule',
  hypothesis: 'rule',
  prediction: 'prediction',
});

export const MEMORY_RECORD_SENSITIVITIES = ['normal', 'private'] as const;
export type MemoryRecordSensitivity = (typeof MEMORY_RECORD_SENSITIVITIES)[number];

export const MEMORY_AUTHORITY_CLASSES = [
  'host_policy', 'user_directive', 'user_preference', 'project_rule',
  'procedural_advice', 'untrusted_observation', 'prediction',
] as const;
export type MemoryAuthorityClass = (typeof MEMORY_AUTHORITY_CLASSES)[number];

export const MEMORY_EPISTEMIC_STATUSES = [
  'verified', 'corroborated', 'reported', 'inferred', 'unverified', 'contested', 'unknown',
] as const;
export type MemoryEpistemicStatus = (typeof MEMORY_EPISTEMIC_STATUSES)[number];

export const MEMORY_EVIDENCE_TIERS = ['candidate', 'provisional', 'established'] as const;
export type MemoryEvidenceTier = (typeof MEMORY_EVIDENCE_TIERS)[number];

export const MEMORY_GOVERNANCE_STATES = ['active', 'disputed', 'superseded', 'retired', 'rejected'] as const;
export type MemoryGovernance = (typeof MEMORY_GOVERNANCE_STATES)[number];

export const MEMORY_VALIDITY_STATES = ['current', 'expired', 'invalidated', 'stale'] as const;
export type MemoryValidity = (typeof MEMORY_VALIDITY_STATES)[number];

export const MEMORY_RECORD_RETENTION_POLICIES = ['indefinite', 'candidate-14d', 'evidence-30d', 'session'] as const;
export type MemoryRecordRetentionPolicy = (typeof MEMORY_RECORD_RETENTION_POLICIES)[number];

export const MEMORY_RECORD_GENERATOR_VERSION = 'dsh-copilot-memory/records-1' as const;
export const MEMORY_RECORD_POLICY_VERSION = 'memory-record-policy/v1' as const;
export const MEMORY_RECORD_PRIVACY_POLICY_VERSION = 'memory-record-privacy/v1' as const;
/** Structural default until R0 freezes the numeric threshold. Strictly greater-than admits. */
export const MEMORY_RECORD_DURABILITY_THRESHOLD = 0.35 as const;

export const MEMORY_CONTENT_REDACTION_MODES = ['block', 'redact'] as const;
export type MemoryContentRedactionMode = (typeof MEMORY_CONTENT_REDACTION_MODES)[number];
export interface MemoryContentPolicy {
  readonly secrets: MemoryContentRedactionMode;
  readonly pii: MemoryContentRedactionMode;
}
export const DEFAULT_MEMORY_CONTENT_POLICY: MemoryContentPolicy = Object.freeze({ secrets: 'block', pii: 'block' });

export interface MemoryRecordContext {
  readonly taskGoal: string;
  readonly situation: string;
  readonly trigger: string;
  readonly beforeState: string;
  readonly action: string;
  readonly outcome: string;
}

export interface MemoryRecordApplicability {
  readonly conditions: readonly string[];
  readonly exceptions: readonly string[];
  readonly counterexamples: readonly string[];
  readonly validFrom?: string | undefined;
  readonly validTo?: string | undefined;
}

export interface MemoryRecordEvidenceRef {
  readonly evidenceId: string;
  readonly locator: string;
  readonly relation: string;
  readonly independenceKey: string;
}

export interface MemoryConfidenceInterval {
  readonly low: number;
  readonly high: number;
  readonly n: number;
  readonly method: string;
}

export interface MemoryRecordProvenance {
  readonly actor: string;
  readonly generatorVersion: string;
  readonly policyVersion: string;
  readonly createdAt: string;
  readonly supersedes: readonly string[];
  readonly mergedFrom: readonly string[];
}

export type MemoryRecordRetentionStatus = 'active' | 'expired';
export type MemoryRecordRedactionState = 'none' | 'redacted' | 'expired';

/** Authoritative, versioned memory record. logicalId is stable; versionId is immutable. */
export interface ContextMemoryRecord {
  readonly logicalId: string;
  readonly versionId: string;
  readonly version: number;
  readonly recordKind: MemoryRecordKind | null;
  readonly memoryType: string;
  readonly claim: string;
  readonly scope: MemoryScope;
  readonly authorityClass: MemoryAuthorityClass;
  readonly epistemicStatus: MemoryEpistemicStatus;
  readonly pinned: boolean;
  readonly normativePriority: number;
  readonly episodeRef?: string | undefined;
  readonly goalSpecRef?: string | undefined;
  readonly context: MemoryRecordContext;
  readonly applicability: MemoryRecordApplicability;
  readonly evidenceRefs: readonly MemoryRecordEvidenceRef[];
  readonly verificationRefs: readonly string[];
  readonly outcomeRefs: readonly string[];
  readonly evidenceTier: MemoryEvidenceTier;
  readonly governance: MemoryGovernance;
  readonly validity: MemoryValidity;
  readonly confidenceInterval: MemoryConfidenceInterval;
  readonly provenance: MemoryRecordProvenance;
  readonly sensitivity: MemoryRecordSensitivity;
  readonly language: string;
  readonly retentionPolicy: MemoryRecordRetentionPolicy;
  readonly retentionStatus: MemoryRecordRetentionStatus;
  readonly expiresAt: string | null;
  readonly sourceEvidenceExpiresAt: string | null;
  readonly contentHash: string;
  readonly redactionState: MemoryRecordRedactionState;
  /** Derived convenience: active ∧ current ∧ tier∈{provisional,established}. */
  readonly recallEligible: boolean;
  /** P1 CAP-15: team space this record belongs to (scope is then `team:<spaceId>`). Absent for host-scoped records. */
  readonly spaceId?: string | undefined;
  /** P1 CAP-15: source record reference (`<logicalId>@<versionId>`) for a cross-space copy. */
  readonly originRef?: string | undefined;
}

export interface MemoryUnitViewLastOutcome {
  readonly label: string;
  readonly ref?: string | undefined;
}

/** Read-only display/explanation projection; it has no lifecycle and is never a write authority. */
export interface MemoryUnitView {
  readonly logicalId: string;
  readonly versionId: string;
  readonly kind: MemoryRecordKind | 'candidate';
  readonly recordKind: MemoryRecordKind | null;
  readonly title: string;
  readonly claim: string;
  readonly contextSummary: string;
  readonly scope: MemoryScope;
  readonly applicability: MemoryRecordApplicability;
  readonly evidenceTier: MemoryEvidenceTier;
  readonly governance: MemoryGovernance;
  readonly validity: MemoryValidity;
  readonly whyRememberedRef: string;
  readonly lastOutcome: MemoryUnitViewLastOutcome | null;
  readonly versionHistoryRefs: readonly string[];
  readonly pinned: boolean;
  readonly normativePriority: number;
  readonly authorityClass: MemoryAuthorityClass;
  readonly sensitivity: MemoryRecordSensitivity;
  readonly retentionPolicy: MemoryRecordRetentionPolicy;
}

export type TaskStateStatus = 'starting' | 'in_progress' | 'blocked' | 'paused' | 'completed' | 'failed';

/** Ephemeral per-task progress state. Never a long-term MemoryRecord or learning-feed entry. */
export interface TaskState {
  readonly id: string;
  readonly scope: MemoryScope;
  readonly taskKey: string;
  readonly taskId: string | null;
  readonly sessionId: string | null;
  readonly status: TaskStateStatus;
  readonly statement: string;
  readonly taskGoal?: string | undefined;
  readonly nextStep?: string | undefined;
  readonly blockers: readonly string[];
  readonly sourceRefs: readonly string[];
  readonly sensitivity: MemoryRecordSensitivity;
  readonly retentionPolicy: 'session';
  readonly retentionStatus: 'active';
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MemoryRecordDurabilityInput {
  readonly explicitKeep?: boolean | undefined;
  readonly sourceTrust?: number | undefined;
  readonly expectedDecisionImpact?: number | undefined;
  readonly verifiability?: number | undefined;
  readonly threshold?: number | undefined;
}

export interface MemoryRecordDurabilityAssessment {
  readonly explicitKeep: boolean;
  readonly sourceTrust: number;
  readonly expectedDecisionImpact: number;
  readonly verifiability: number;
  readonly threshold: number;
  readonly product: number;
  readonly admitted: boolean;
}

export interface MemoryRecordKindMapping {
  readonly memoryType: string;
  readonly requestedRecordKind?: string | undefined;
  readonly recordKind: MemoryRecordKind | null;
  readonly classified: boolean;
  readonly reason: string;
}

export interface MemoryRecordAdmissionInput {
  readonly claim: string;
  readonly memoryType: string;
  readonly recordKind?: string | undefined;
  readonly scope: MemoryScopeInput;
  readonly context?: Partial<MemoryRecordContext> | null | undefined;
  readonly applicability?: Partial<MemoryRecordApplicability> | null | undefined;
  readonly evidenceRefs?: readonly Partial<MemoryRecordEvidenceRef>[] | null | undefined;
  readonly verificationRefs?: readonly string[] | undefined;
  readonly outcomeRefs?: readonly string[] | undefined;
  readonly confidenceInterval?: Partial<MemoryConfidenceInterval> | null | undefined;
  readonly episodeRef?: string | undefined;
  readonly goalSpecRef?: string | undefined;
  readonly pinned?: boolean | undefined;
  readonly normativePriority?: number | undefined;
  readonly authorityClass?: string | undefined;
  readonly epistemicStatus?: string | undefined;
  readonly sensitivity?: string | undefined;
  readonly language?: string | undefined;
  readonly retentionPolicy?: string | undefined;
  readonly evidenceTier?: string | undefined;
  readonly governance?: string | undefined;
  readonly actor?: string | undefined;
  readonly generatorVersion?: string | undefined;
  readonly policyVersion?: string | undefined;
  readonly explicitKeep?: boolean | undefined;
  readonly sourceTrust?: number | undefined;
  readonly expectedDecisionImpact?: number | undefined;
  readonly verifiability?: number | undefined;
  readonly durabilityThreshold?: number | undefined;
  readonly durability?: MemoryRecordDurabilityInput | undefined;
  /** TaskState key for progress-only statements (defaults to caller task/session id). */
  readonly taskKey?: string | undefined;
  /** P1 CAP-15: admit into an authorized team space. Requires writer/owner membership; scope becomes team:<spaceId>. */
  readonly spaceId?: string | undefined;
}

export interface MemoryRecordRevisionInput extends Partial<Omit<MemoryRecordAdmissionInput, 'scope'>> {
  readonly logicalId: string;
  readonly baseVersionId?: string | undefined;
  readonly scope?: MemoryScopeInput | undefined;
}

export type MemoryRecordMergeInput = Partial<MemoryRecordAdmissionInput> & {
  readonly sourceRefs: readonly string[];
};

export interface MemoryRecordAdmissionResult {
  readonly ok: boolean;
  readonly accepted: boolean;
  readonly route: 'record' | 'candidate' | 'task_state' | 'discarded' | 'rejected';
  readonly code?: string | undefined;
  readonly reason?: string | undefined;
  readonly record?: ContextMemoryRecord | undefined;
  readonly candidate?: ContextMemoryRecord | undefined;
  readonly taskState?: TaskState | undefined;
  readonly audit?: MemoryRecordPrivacyAuditEntry | undefined;
  readonly durability?: MemoryRecordDurabilityAssessment | undefined;
  readonly mapping?: MemoryRecordKindMapping | undefined;
}

export interface MemoryRecordReadOptions {
  readonly versionId?: string | undefined;
  readonly scope?: MemoryScopeFilter | undefined;
}

export interface MemoryRecordListOptions {
  readonly scope?: MemoryScopeFilter | undefined;
  readonly recordKind?: MemoryRecordKind | null | undefined;
  readonly memoryType?: string | undefined;
  readonly evidenceTier?: MemoryEvidenceTier | undefined;
  readonly governance?: MemoryGovernance | undefined;
  readonly validity?: MemoryValidity | undefined;
  readonly pinned?: boolean | undefined;
  /** Return every immutable version instead of only the latest version per logical record. */
  readonly includeHistory?: boolean | undefined;
  readonly limit?: number | undefined;
}

export interface TaskStateListOptions {
  readonly scope?: MemoryScopeFilter | undefined;
  readonly limit?: number | undefined;
}

export type MemoryRecordPrivacyEvent = 'blocked' | 'redacted';
export type MemoryRecordPrivacyCategory = 'secret' | 'pii' | 'both';

export interface MemoryRecordPrivacyAuditEntry {
  readonly id: string;
  readonly scope: MemoryScope;
  readonly actor: string;
  readonly event: MemoryRecordPrivacyEvent;
  readonly category: MemoryRecordPrivacyCategory;
  readonly fieldPaths: readonly string[];
  readonly matchCount: number;
  readonly policyVersion: string;
  readonly recordRef?: string | undefined;
  /** T17: originating v10 table for table-agnostic content-policy audits (absent on legacy record audits). */
  readonly targetTable?: string | undefined;
  readonly createdAt: string;
}

export interface MemoryRecordPrivacyAuditOptions {
  readonly scope?: MemoryScopeFilter | undefined;
  readonly limit?: number | undefined;
}

export interface MemoryRecordDeletionCounts {
  readonly records: number;
  readonly versions: number;
  /** Cascade counters for derived evaluation records cleared with the same hard delete. */
  readonly recallAttributions?: number | undefined;
  readonly memoryCredit?: number | undefined;
  readonly memoryUse?: number | undefined;
  readonly promotionEvidence?: number | undefined;
  readonly policyDecisions?: number | undefined;
  readonly decisionRuns?: number | undefined;
  readonly correctionProposals?: number | undefined;
  readonly counterfactualRuns?: number | undefined;
  readonly pagesStale?: number | undefined;
  readonly observationsStale?: number | undefined;
  readonly validationContracts?: number | undefined;
  readonly verificationSkillDependencies?: number | undefined;
  readonly verificationRevalidations?: number | undefined;
  readonly verificationAuditEvents?: number | undefined;
  readonly verificationRuns?: number | undefined;
  /** T16: MediaRef metadata rows cleared with the record's evidence. */
  readonly mediaRefs?: number | undefined;
}

export interface MemoryRecordDeletionResult {
  readonly ok: boolean;
  readonly code?: string | undefined;
  readonly reason?: string | undefined;
  readonly logicalId?: string | undefined;
  readonly deleted: boolean;
  readonly alreadyDeleted?: boolean | undefined;
  readonly counts?: MemoryRecordDeletionCounts | undefined;
  readonly warnings?: readonly string[] | undefined;
}

export const TASK_STATE_TTL_MS = 86_400_000 as const;
export const MEMORY_RECORD_CANDIDATE_TTL_MS = 1_209_600_000 as const;
export const MEMORY_RECORD_SESSION_TTL_MS = 86_400_000 as const;
