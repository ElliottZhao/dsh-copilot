/** Host-agnostic memory domain contract: use cases, administration, and wire DTOs. */
import type { CallCtx, ScopeRef } from './core.ts';
import type { DomainErrorCode } from './error.ts';
import type { JsonValue } from './json.ts';
import type { ExtractedCandidate, MemoryExtractionRequest, MemoryExtractionResult } from './ports.ts';
import type { RecallReceiptContext } from './memory-credit.ts';
import { MEMORY_CONTRACT_VERSION } from './versions.ts';

export { MEMORY_CONTRACT_VERSION };
export const MEMORY_DOMAIN_CONTRACT_VERSION = MEMORY_CONTRACT_VERSION;

export const MEMORY_KINDS = ['fact', 'decision', 'preference', 'constraint'] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export const MEMORY_STATUSES = ['candidate', 'active', 'disputed', 'superseded', 'retracted', 'archived', 'rejected'] as const;
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export const MEMORY_SENSITIVITIES = ['normal', 'private', 'secret'] as const;
export type MemorySensitivity = (typeof MEMORY_SENSITIVITIES)[number];

/** Memory scopes are the shared ScopeRef vocabulary; adapters resolve ids from actor.scopes only. */
export type MemoryScope = ScopeRef;

export interface MemoryEnvelopeBlockInput {
  readonly ordinal: number;
  readonly content: string;
  readonly locator?: string;
  readonly occurredAt?: string;
  /** Metadata-only MediaRef carried by this evidence block; Rust validates and registers it in the ingest transaction. */
  readonly mediaRef?: MemoryMediaRefInput;
}

export interface MemoryEnvelopeInput {
  readonly sourceKind: string;
  readonly sourceId: string;
  readonly sourceLocator: string;
  readonly sourceHash?: string;
  readonly recordedAt?: string;
  readonly occurredAt?: string;
  readonly sensitivity?: MemorySensitivity;
  readonly sourceTrust?: string;
  readonly scope?: ScopeRef;
  readonly blocks: readonly MemoryEnvelopeBlockInput[];
}

// Session turns are captured by the host as deterministic `session_log` envelopes; there is no
// separate turn-ingest command (it was removed because the single Rust core never implemented it).
export type MemoryIngestRequest = { readonly action: 'envelope'; readonly envelope: MemoryEnvelopeInput };

export interface MemoryIngestResult {
  readonly ok: boolean;
  readonly envelopeId?: string;
  readonly evidenceIds: readonly string[];
  readonly reused: boolean;
  readonly acceptedBlocks: number;
}

/** Host names a captured envelope; Rust decides when to call MemoryModels and what may be persisted. */
export interface MemoryCaptureRequest {
  readonly envelopeId: string;
  readonly maxCandidates?: number;
}

export interface MemoryCaptureResult {
  readonly ok: boolean;
  readonly envelopeId: string;
  readonly candidates: readonly ExtractedCandidate[];
  readonly records: readonly MemoryRecord[];
  readonly rejected: number;
  readonly degraded: readonly string[];
}

export interface MemoryRecordFlags {
  readonly candidate: boolean;
  readonly disputed: boolean;
  readonly stale: boolean;
  readonly expired: boolean;
  readonly notYetValid: boolean;
  readonly historical: boolean;
  readonly userConfirmed: boolean;
}

/** Stable read model returned by recall and governing reads. */
export interface MemoryRecord {
  readonly id: string;
  readonly kind: MemoryKind;
  readonly status: MemoryStatus;
  readonly content: string;
  readonly excerpt: string;
  readonly scope: ScopeRef;
  readonly sourceTrust: string;
  readonly sensitivity: MemorySensitivity;
  readonly evidenceIds: readonly string[];
  readonly assertedAt: string;
  readonly recordedAt: string;
  readonly updatedAt: string;
  readonly validFrom?: string;
  readonly validTo?: string;
  readonly policyVersion: string;
  readonly actionable: boolean;
  readonly pinned: boolean;
  readonly flags: MemoryRecordFlags;
  /** Monotonic revision; omitted on recall cards to preserve legacy result shape. */
  readonly rev?: number;
}

export interface MemoryRecallRequest {
  readonly query: string;
  readonly scopes?: readonly ScopeRef[];
  readonly kinds?: readonly MemoryKind[];
  readonly statuses?: readonly MemoryStatus[];
  readonly includeHistory?: boolean;
  readonly limit?: number;
  readonly maxChars?: number;
  readonly deep?: boolean;
  readonly asOf?: string;
  /** Optional host session id: Rust persistently dedups world-prediction injection across turns. */
  readonly sessionId?: string;
}

/** Adapter-level recall request: the receipt context is stripped before the Rust recall request. */
export interface MemoryRecallRequestWithReceipt extends MemoryRecallRequest {
  readonly receipt?: RecallReceiptContext;
}

export interface MemoryRecallBudget {
  readonly maxChars: number;
  readonly maxTokens: number;
  readonly usedChars: number;
  readonly usedTokens: number;
}

/** One calibration-gated world prediction injected into a recall card; text is rendered by Rust. */
export interface WorldRecallPrediction {
  readonly predictionId: string;
  readonly statement: string;
  readonly rawProbability: number;
  readonly calibratedProbability: number | null;
  readonly deadline: string;
  readonly scope: ScopeRef;
  readonly text: string;
  readonly chars: number;
}

export interface MemoryRecallResult {
  readonly items: readonly MemoryRecord[];
  readonly total: number;
  readonly truncated: boolean;
  readonly notice: string;
  readonly budget?: MemoryRecallBudget;
  readonly reranked?: boolean;
  readonly degraded?: readonly string[];
  /** Present only when the call requested a receipt and the Rust core recorded one. */
  readonly recallEventId?: string;
  /** Calibrated world predictions injected inside the same character/token budget as memory items. */
  readonly worldPredictions?: readonly WorldRecallPrediction[];
}

export interface RememberInput {
  readonly content: string;
  readonly kind: MemoryKind;
  readonly scope: ScopeRef;
  readonly evidenceRefs?: readonly string[];
  readonly predicate?: string;
  readonly confidence?: number;
}

export type MemoryRememberRequest =
  | { readonly action: 'candidate'; readonly input: RememberInput }
  | { readonly action: 'proposal'; readonly input: RememberInput & {
    readonly attemptAutoActivate?: boolean;
    readonly sensitivity?: MemorySensitivity;
    readonly origin?: string;
    readonly sourceTrust?: string;
    readonly validFrom?: string;
    readonly validTo?: string;
    readonly assertedAt?: string;
    readonly reason?: string;
  } };

export interface MemoryRememberResult {
  readonly accepted: boolean;
  readonly record?: MemoryRecord;
  readonly code?: DomainErrorCode;
  readonly reason?: string;
}

export type MemoryGovernRequest =
  | {
      readonly action: 'review';
      readonly scopes?: readonly ScopeRef[];
      readonly statuses?: readonly MemoryStatus[];
      readonly limit?: number;
    }
  | { readonly action: 'get'; readonly id: string }
  | { readonly action: 'confirm' | 'reject' | 'retract' | 'archive'; readonly id: string; readonly reason: string; readonly expectedRev?: number }
  | { readonly action: 'correct' | 'supersede'; readonly id: string; readonly content: string; readonly reason: string; readonly expectedRev?: number }
  | {
      readonly action: 'forget';
      readonly id: string;
      readonly reason: string;
      readonly target?: 'commitment' | 'record' | 'envelope' | 'task-data';
      readonly expectedRev?: number;
    }
  | { readonly action: 'rollback'; readonly id: string; readonly version?: number; readonly versionId?: string; readonly reason: string; readonly expectedRev?: number }
  | { readonly action: 'request-forget'; readonly logicalId: string; readonly reason: string; readonly targetVersionId?: string; readonly taskId?: string }
  | { readonly action: 'list-forget-requests'; readonly status?: string; readonly limit?: number }
  | { readonly action: 'get-forget-request'; readonly id: string }
  | { readonly action: 'resolve-forget-request'; readonly id: string; readonly approve: boolean; readonly reason?: string }
  | { readonly action: 'record-task-experience'; readonly input: TaskExperienceInput }
  | { readonly action: 'record-task-run'; readonly input: TaskRunInput }
  | { readonly action: 'search-task-experiences'; readonly query: string; readonly scope?: 'task' | 'project' | 'all' | 'team' | `team:${string}`; readonly limit?: number }
  | { readonly action: 'list-task-experiences'; readonly filter?: TaskExperienceListFilter }
  | { readonly action: 'get-task-experience'; readonly id: string }
  | { readonly action: 'copy-task-experience'; readonly id: string; readonly targetScope: ScopeRef }
  | { readonly action: 'promote-task-experience'; readonly input: TaskExperiencePromotionInput }
  | { readonly action: 'draft-skill'; readonly taskExperienceId: string; readonly name?: string; readonly description?: string; readonly content?: string; readonly scope?: 'user' | 'project' | 'task' }
  | { readonly action: 'confirm-skill'; readonly id: string; readonly reason?: string; readonly approveModelInvocation?: boolean; readonly expectedRev?: number }
  | { readonly action: 'update-skill'; readonly id: string; readonly description?: string; readonly content?: string; readonly reason?: string; readonly expectedRev?: number }
  | { readonly action: 'reject-skill' | 'retract-skill' | 'revoke-skill'; readonly id: string; readonly reason?: string; readonly expectedRev?: number }
  | { readonly action: 'set-skill-model-invocable'; readonly id: string; readonly allowed: boolean; readonly reason?: string; readonly expectedRev?: number }
  | { readonly action: 'rollback-skill'; readonly id: string; readonly version: number; readonly reason?: string; readonly expectedRev?: number }
  | { readonly action: 'list-skills'; readonly query?: string; readonly status?: string; readonly limit?: number }
  | { readonly action: 'get-skill'; readonly idOrName: string }
  | { readonly action: 'list-skill-outbox'; readonly status?: string; readonly limit?: number }
  | { readonly action: 'acknowledge-skill-outbox'; readonly outboxId: string; readonly status: 'published' | 'withdrawn'; readonly receipt?: JsonValue }
  | { readonly action: 'recall-skills'; readonly query: string; readonly scope?: ScopeRef; readonly limit?: number }
  | { readonly action: 'get-envelope'; readonly id: string }
  | { readonly action: 'list-envelopes'; readonly scopes?: readonly ScopeRef[]; readonly sourceKind?: string; readonly sourceId?: string; readonly limit?: number }
  | { readonly action: 'mark-envelope-stale'; readonly id: string; readonly reason: string };

export interface MemoryGovernResult {
  readonly ok: boolean;
  readonly record?: MemoryRecord;
  readonly records?: readonly MemoryRecord[];
  readonly deleted?: boolean;
  readonly code?: DomainErrorCode;
  readonly reason?: string;
  readonly rev?: number;
  readonly audit?: readonly JsonValue[];
  readonly data?: JsonValue;
}

export interface TaskExperienceLineage {
  readonly taskId: string;
  readonly rootSessionId: string;
  readonly rootTurn: number;
  readonly parentSessionId: string;
  readonly childSessionId: string;
  readonly runId: string;
  readonly provider: string;
  readonly depth: number;
  readonly ancestorRunIds: readonly string[];
  readonly activationIndex: number;
}

export interface TaskExperienceEvidenceRef {
  readonly sessionId: string;
  readonly seq: number;
  readonly eventType: string;
  readonly sourceKind: string;
  readonly sourceRef: string;
  readonly excerpt: string;
  readonly time: number;
  readonly messageId?: string;
}

export interface TaskExperienceInput {
  readonly lineage: TaskExperienceLineage;
  readonly taskId: string;
  readonly projectId?: string;
  /** Explicit ownership/sharing scope; Rust defaults to project (when present) or the task scope. */
  readonly scope?: ScopeRef;
  readonly childSessionId: string;
  readonly runId: string;
  readonly provider: string;
  readonly stopReason: string;
  readonly outcome: 'success' | 'negative_candidate';
  readonly resultSummary: string;
  readonly validatedFindings: readonly string[];
  readonly failureModes: readonly string[];
  readonly lessons: readonly string[];
  readonly evidenceRefs: readonly TaskExperienceEvidenceRef[];
  readonly startedAt: string;
  readonly endedAt: string;
  readonly recordedAt?: string;
  readonly sourceKind?: 'main_agent' | 'local_subagent' | 'external_agent' | 'untrusted';
  readonly intent?: string;
  readonly outcomeClass?: 'verified_success' | 'completed_unverified' | 'failed' | 'cancelled' | 'corrected' | 'timeout';
  readonly verificationRunIds?: readonly string[];
}

export type TaskRunOrigin = 'main_agent' | 'local_subagent' | 'external_agent';
export type TaskRunPhase = 'started' | 'ended';

/** Raw facts observed by the host; Rust derives outcome classification and lineage. */
export interface TaskRunInput {
  readonly taskId: string;
  readonly projectId?: string;
  readonly parentSessionId: string;
  readonly childSessionId: string;
  readonly runId: string;
  readonly provider: string;
  readonly local: boolean;
  readonly stopReason?: string;
  readonly resultSummary?: string;
  readonly validatedFindings?: readonly string[];
  readonly failureModes?: readonly string[];
  readonly lessons?: readonly string[];
  readonly evidenceRefs?: readonly TaskExperienceEvidenceRef[];
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly recordedAt?: string;
  /** Observed activity origin; omitted keeps the legacy local/external derivation. */
  readonly origin?: TaskRunOrigin;
  /** Defaults to 'ended'. 'started' registers only raw lineage facts for later ends. */
  readonly phase?: TaskRunPhase;
  /** Observed parent activation run id for nested subagents; Rust derives depth and ancestors. */
  readonly parentRunId?: string;
  /** Explicit raw root facts for external/non-turn-form tasks; Rust still validates them. */
  readonly rootSessionId?: string;
  readonly rootTurn?: number;
  /** Optional ownership/sharing scope (team scopes require a live writer). */
  readonly scope?: ScopeRef;
  readonly verificationRunIds?: readonly string[];
  readonly intent?: string;
}

export interface TaskExperienceRecord {
  readonly id: string;
  readonly recordType: 'task_experience';
  readonly layer: 'history_candidate';
  readonly label: string;
  readonly status: 'candidate' | 'promoted' | 'rejected';
  readonly outcome: 'success' | 'negative_candidate';
  readonly taskScope: ScopeRef;
  /** Rust-owned ownership/sharing scope of this experience (backfilled for legacy rows). Optional for backward compatibility with older v1 producers. */
  readonly scope?: ScopeRef;
  readonly taskId: string;
  readonly projectId?: string;
  readonly lineage: TaskExperienceLineage;
  readonly childSessionId: string;
  readonly runId: string;
  readonly provider: string;
  readonly stopReason: string;
  readonly resultSummary: string;
  readonly validatedFindings: readonly string[];
  readonly failureModes: readonly string[];
  readonly lessons: readonly string[];
  readonly evidenceRefs: readonly TaskExperienceEvidenceRef[];
  readonly candidate: boolean;
  readonly historical: boolean;
  readonly trusted: boolean;
  readonly sourceKind: 'main_agent' | 'local_subagent' | 'external_agent' | 'untrusted';
  readonly outcomeClass: string;
  readonly verificationRunIds: readonly string[];
  readonly intent?: string;
  readonly active: false;
  readonly recordedAt: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly updatedAt: string;
  readonly promotedCommitmentId?: string;
  readonly promotedAt?: string;
  readonly promotionMethod?: string;
  readonly promotion: { readonly state: 'not_promoted' | 'promoted'; readonly requires: readonly ['rule', 'user_confirmation'] };
}

export interface TaskExperienceRule { readonly id: string; readonly verified: boolean }

export interface TaskExperienceListFilter {
  /** 'all' (default) | 'task' | 'project' | 'team' | 'team:<spaceId>' */
  readonly scope?: string;
  readonly status?: string;
  readonly taskId?: string;
  readonly limit?: number;
  readonly offset?: number;
}
export interface TaskExperiencePromotionInput {
  readonly id: string;
  readonly kind: MemoryKind;
  readonly content?: string;
  readonly scope?: 'project' | 'task' | 'team' | `team:${string}`;
  readonly userConfirmed?: boolean;
  readonly rule?: TaskExperienceRule;
}

export interface MemoryTransferDocument {
  readonly format: 'dsh-copilot-memory-transfer';
  readonly formatVersion: number;
  readonly exportedAt: string;
  readonly includesSecrets: false;
  readonly data: JsonValue;
}

export type MemoryTransferRequest =
  | { readonly action: 'export' }
  | { readonly action: 'import'; readonly document: MemoryTransferDocument }
  | { readonly action: 'create-export' }
  | { readonly action: 'create-backup' }
  | { readonly action: 'list-copies' }
  | { readonly action: 'get-copy'; readonly id: string }
  | { readonly action: 'delete-copy'; readonly id: string };

export interface MemoryTransferCopy {
  readonly id: string;
  readonly kind: 'export' | 'backup';
  readonly createdAt: string;
  readonly schemaVersion: number;
  readonly sha256: string;
  readonly size: number;
}

export interface MemoryImportSummary {
  readonly commitments: number;
  readonly evidence: number;
  readonly revisions: number;
  readonly memoryRecords: number;
  readonly skills: number;
  readonly taskExperiences?: number;
}

export interface MemoryTransferResult {
  readonly ok: boolean;
  readonly document?: MemoryTransferDocument;
  readonly copy?: MemoryTransferCopy;
  readonly copies?: readonly MemoryTransferCopy[];
  readonly imported?: MemoryImportSummary;
  readonly deleted?: boolean;
  readonly code?: DomainErrorCode;
  readonly reason?: string;
}

export const MEMORY_MAINTAIN_ACTIONS = ['retention', 'rebuild-index', 'verify-index', 'storage', 'status', 'background-retention', 'background-tombstones'] as const;
export type MemoryMaintainAction = (typeof MEMORY_MAINTAIN_ACTIONS)[number];

export interface MemoryMaintainRequest {
  readonly action: MemoryMaintainAction;
  readonly compact?: boolean;
}

export interface MemoryModuleStatus {
  readonly open: boolean;
  readonly schemaVersion: number;
  readonly degraded: readonly string[];
  readonly recordCount: number;
  readonly counts: { readonly active: number; readonly candidate: number; readonly total: number };
  readonly writes: { readonly committed: number; readonly failed: number };
  readonly queues: {
    readonly backgroundPending: number;
    readonly backgroundActive: number;
    readonly backgroundQueued: number;
    readonly backgroundCompleted: number;
    readonly backgroundFailed: number;
    readonly taskExperiencePending: number;
    readonly consolidationPending: number;
    readonly embeddingsPending: number;
  };
  readonly retrieval: {
    readonly fts: { readonly available: boolean; readonly indexed: number };
    readonly vectors: {
      readonly available: boolean;
      readonly active: { readonly model: string; readonly dimension: number; readonly textVersion: string; readonly generation: string } | null;
      readonly fresh: number;
      readonly stale: number;
      readonly pending: number;
      readonly error?: string;
    };
    readonly graph: { readonly available: boolean; readonly edges: number };
  };
  readonly skills: {
    readonly total: number;
    readonly candidate: number;
    readonly active: number;
    readonly rejected: number;
    readonly retracted: number;
  };
}

export interface MemoryRetentionSummary {
  readonly ranAt: string;
  readonly expiredCandidates: number;
  readonly expiredEvidence: number;
  readonly expiredEnvelopes: number;
  readonly expiredRecords: number;
}

/** Rust-owned retention policy summary for the durable background job queue. */
export interface MemoryBackgroundRetentionSummary {
  readonly ranAt: string;
  readonly terminalTtlDays: number;
  readonly maxPendingPerKind: number;
  readonly expiredTerminalRemoved: number;
  /** Content-free tombstone rows written by this sweep (0 on a no-op replay). */
  readonly tombstonesRecorded: number;
  readonly excessPendingCancelled: number;
  readonly orphanedCaptureCancelled: number;
  readonly recoveredLeases: number;
  readonly pendingRemaining: number;
  readonly capturePendingRemaining: number;
}

/** Metadata-only audit record for a terminal background queue row physically deleted after its TTL. */
export interface MemoryBackgroundJobTombstone {
  readonly jobId: string;
  readonly kind: string;
  readonly status: string;
  readonly createdAt: string;
  readonly completedAt: string;
  readonly purgedAt: string;
  readonly purgeReason: string;
  readonly attempts: number;
  readonly lastErrorCode?: string;
}

/** Durable, queryable result of the `background-tombstones` maintenance action. */
export interface MemoryBackgroundTombstoneReport {
  readonly total: number;
  readonly tombstones: readonly MemoryBackgroundJobTombstone[];
}

export interface MemoryStorageMaintenanceSummary {
  readonly compacted: boolean;
  readonly busy: boolean;
  readonly databaseBytesBefore: number;
  readonly databaseBytesAfter: number;
  readonly walBytesBefore: number;
  readonly walBytesAfter: number;
  readonly durationMs: number;
  readonly warnings: readonly string[];
}

export interface MemoryIndexReport {
  readonly ok: boolean;
  readonly expected: number;
  readonly indexed: number;
  readonly missing: number;
  readonly repaired: boolean;
}

export interface MemoryMaintainResult {
  readonly action: MemoryMaintainAction;
  readonly ok: boolean;
  readonly status?: MemoryModuleStatus;
  readonly retention?: MemoryRetentionSummary;
  readonly maintenance?: MemoryStorageMaintenanceSummary;
  readonly index?: MemoryIndexReport;
  readonly background?: MemoryBackgroundRetentionSummary;
  readonly tombstones?: MemoryBackgroundTombstoneReport;
}

/** Common model/tool use-case surface. This is deliberately not a single execute(command) union. */
export interface MemoryModule {
  ingest(input: MemoryIngestRequest, ctx: CallCtx): Promise<MemoryIngestResult>;
  recall(input: MemoryRecallRequestWithReceipt, ctx: CallCtx): Promise<MemoryRecallResult>;
  remember(input: MemoryRememberRequest, ctx: CallCtx): Promise<MemoryRememberResult>;
  govern(input: MemoryGovernRequest, ctx: CallCtx): Promise<MemoryGovernResult>;
  transfer(input: MemoryTransferRequest, ctx: CallCtx): Promise<MemoryTransferResult>;
  maintain(input: MemoryMaintainRequest, ctx: CallCtx): Promise<MemoryMaintainResult>;
}

/** Optional model-backed use cases available when the host injects a MemoryModels port. */
export interface MemoryModelOrchestration {
  extractCandidates(request: MemoryExtractionRequest, ctx: CallCtx): Promise<MemoryExtractionResult>;
  capture(request: MemoryCaptureRequest, ctx: CallCtx): Promise<MemoryCaptureResult>;
}

export interface MemoryAdminQueryRequest {
  readonly query?: string;
  readonly scopes?: readonly ScopeRef[];
  readonly limit?: number;
  readonly reviewQueue?: boolean;
  readonly includeHistory?: boolean;
}

export interface MemoryAdminQueryResult {
  readonly records: readonly MemoryRecord[];
  readonly total: number;
}

export interface MemoryAdminReviewRequest {
  readonly action: 'confirm' | 'reject' | 'correct' | 'retract' | 'forget';
  readonly id: string;
  readonly reason: string;
  readonly content?: string;
}

export const MEMORY_SKILL_ADMIN_ACTIONS = [
  'list', 'get', 'draft', 'confirm', 'update', 'reject', 'retract', 'revoke', 'rollback', 'set-model-invocable', 'audit', 'forget',
] as const;
export type MemorySkillAdminAction = (typeof MEMORY_SKILL_ADMIN_ACTIONS)[number];

export interface MemorySkillAdminRequest {
  readonly action: MemorySkillAdminAction;
  readonly idOrName?: string;
  readonly reason?: string;
  readonly input?: JsonValue;
}

export interface MemorySkillSummary {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly scope: ScopeRef;
  readonly version: number;
  readonly trustTier?: string;
  readonly modelInvocable: boolean;
  readonly updatedAt: string;
}

export interface MemorySkillAdminResult {
  readonly ok: boolean;
  readonly skills?: readonly MemorySkillSummary[];
  readonly skill?: MemorySkillSummary;
  readonly audit?: readonly JsonValue[];
  readonly code?: DomainErrorCode;
  readonly reason?: string;
}

export interface MemoryControlState {
  readonly pausedKinds: readonly string[];
  readonly updatedAt?: string;
  readonly scope?: ScopeRef;
}

export interface MemoryControlAdminRequest {
  readonly action: 'get' | 'apply' | 'audit';
  readonly kind?: string;
  readonly paused?: boolean;
  readonly scope?: ScopeRef;
}

export interface MemoryControlAdminResult {
  readonly state?: MemoryControlState;
  readonly changed?: boolean;
  readonly audit?: readonly JsonValue[];
}

export interface MemoryAuditAdminRequest {
  readonly kind: 'deletion' | 'revision' | 'policy' | 'control' | 'skill';
  readonly limit?: number;
  readonly targetId?: string;
}

export interface MemoryAuditAdminResult {
  readonly entries: readonly JsonValue[];
}

/** Settings/host admin role. Tokens never expose this role to model tools. */
export interface MemoryAdministration {
  status(ctx: CallCtx): Promise<MemoryModuleStatus>;
  query(input: MemoryAdminQueryRequest, ctx: CallCtx): Promise<MemoryAdminQueryResult>;
  review(input: MemoryAdminReviewRequest, ctx: CallCtx): Promise<MemoryGovernResult>;
  manageSkills(input: MemorySkillAdminRequest, ctx: CallCtx): Promise<MemorySkillAdminResult>;
  manageControl(input: MemoryControlAdminRequest, ctx: CallCtx): Promise<MemoryControlAdminResult>;
  inspectAudit(input: MemoryAuditAdminRequest, ctx: CallCtx): Promise<MemoryAuditAdminResult>;
}

// ---------------------------------------------------------------------------------------------
// Policy / ACL / MediaRef / control-plane / quality-ops surface (Spec #67 C-01 follow-up).
// All rules are evaluated by the Rust memory core; these DTOs only describe the wire shape.
// ---------------------------------------------------------------------------------------------

export const MEMORY_SPACE_TYPES = ['personal', 'project', 'team'] as const;
export type MemorySpaceType = (typeof MEMORY_SPACE_TYPES)[number];
export const MEMORY_SPACE_PRINCIPAL_TYPES = ['user', 'agent', 'role'] as const;
export type MemorySpacePrincipalType = (typeof MEMORY_SPACE_PRINCIPAL_TYPES)[number];
export const MEMORY_SPACE_ROLES = ['reader', 'writer', 'owner'] as const;
export type MemorySpaceRole = (typeof MEMORY_SPACE_ROLES)[number];
export const MEMORY_SPACE_POLICY_VERSION = 'memory-space-acl/v1' as const;

export interface MemorySpace {
  readonly id: string;
  readonly type: MemorySpaceType;
  readonly ownerId: string;
  readonly name: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MemorySpaceMember {
  readonly spaceId: string;
  readonly principalType: MemorySpacePrincipalType;
  readonly principalId: string;
  readonly role: MemorySpaceRole;
  readonly createdAt: string;
  readonly revokedAt: string | null;
}

export interface MemorySpaceCreateInput {
  readonly id?: string;
  readonly name: string;
  readonly type?: MemorySpaceType;
  readonly ownerId?: string;
}

export interface MemorySpaceMemberGrantInput {
  readonly principalType: MemorySpacePrincipalType;
  readonly principalId: string;
  readonly role: MemorySpaceRole;
}

export interface MemorySpaceMemberTarget {
  readonly principalType: MemorySpacePrincipalType;
  readonly principalId: string;
}

export interface MemorySpaceAccess {
  readonly space: MemorySpace;
  readonly role: MemorySpaceRole;
}

export interface MemorySpaceAuditEntry {
  readonly id: string;
  readonly spaceId: string;
  readonly actor: string;
  readonly action: string;
  readonly targetPrincipalType?: string;
  readonly targetPrincipalId?: string;
  readonly detail: Readonly<Record<string, JsonValue>>;
  readonly createdAt: string;
}

export const MEMORY_MEDIA_REF_KINDS = ['image', 'audio', 'video', 'file'] as const;
export type MemoryMediaRefKind = (typeof MEMORY_MEDIA_REF_KINDS)[number];
export const MEMORY_MEDIA_REF_POLICY_VERSION = 'memory-media-ref/v1' as const;

export interface MemoryMediaTimeRange {
  readonly startMs?: number;
  readonly endMs?: number;
}

export interface MemoryMediaRefInput {
  readonly mediaId: string;
  readonly kind: MemoryMediaRefKind;
  readonly locator: string;
  readonly contentHash: string;
  readonly mime: string;
  readonly language: string;
  readonly timeRange?: MemoryMediaTimeRange | null;
  readonly transcriptRef?: string;
}

export interface MemoryMediaRef {
  readonly mediaId: string;
  readonly kind: MemoryMediaRefKind;
  readonly locator: string;
  readonly contentHash: string;
  readonly mime: string;
  readonly language: string;
  readonly timeRange: MemoryMediaTimeRange | null;
  readonly transcriptRef?: string;
  readonly evidenceId?: string;
  readonly envelopeId?: string;
  readonly scope?: ScopeRef;
  /** Inherited sensitivity of the owning evidence/envelope. */
  readonly sensitivity?: MemorySensitivity;
}

export interface MemoryMediaRefSearchHit {
  readonly mediaRef: MemoryMediaRef;
  readonly evidenceId?: string;
  readonly envelopeId?: string;
  /** Active memory record ids whose evidence links to this MediaRef. */
  readonly recordRefs?: readonly string[];
}

export interface MemoryMediaRefSearchResult {
  readonly items: readonly MemoryMediaRefSearchHit[];
  readonly total: number;
  readonly truncated: boolean;
}

export const MEMORY_CONTROL_POLICY_VERSION = 'memory-control-policy/v1' as const;
export const MEMORY_CONTROL_PAUSE_KINDS = ['learning', 'recall', 'prediction'] as const;
export type MemoryControlPauseKind = (typeof MEMORY_CONTROL_PAUSE_KINDS)[number];
export const MEMORY_QUALITY_OPS_POLICY_VERSION = 'memory-control-policy/v1' as const;

export interface PausedMemoryControl {
  readonly kind: string;
  readonly paused: boolean;
  readonly expiresAt: string | null;
  readonly updatedAt: string | null;
  readonly updatedBy: string | null;
}

export interface MemoryControlStateView {
  readonly generatedAt: string;
  readonly policyVersion: string;
  readonly neverAsk: boolean;
  readonly paused: Readonly<Record<string, boolean>>;
  readonly pauseItems: readonly PausedMemoryControl[];
  readonly pausedKinds: readonly string[];
}

export interface MemoryQualityAggregate {
  readonly category: string;
  readonly code: string;
  readonly count: number;
}

export interface MemoryPolicyRejection {
  readonly decisionCode: string;
  readonly count: number;
}

export interface MemoryQualityOps {
  readonly generatedAt: string;
  readonly policyVersion: string;
  readonly candidateCount: number;
  readonly discardedAggregates: readonly MemoryQualityAggregate[];
  readonly policyRejections: readonly MemoryPolicyRejection[];
  readonly privacy: { readonly blocked: number; readonly redacted: number };
  readonly jobs: { readonly pending: number; readonly failed: number; readonly completed: number; readonly timeout: number; readonly budgetSkipped: number };
  readonly calibration: { readonly decisionStates: number; readonly decisionGateEligible: number; readonly worldStates: number; readonly worldGateEligible: number; readonly contaminatedExcluded: number };
  readonly promotions: { readonly applied: number; readonly demoted: number; readonly rollbacks: number; readonly automaticPrecision: number | null; readonly rollbackRate: number | null };
  readonly retained: { readonly records: number; readonly expired: number; readonly versions: number };
  readonly decisions: { readonly runs: number; readonly withOutcome: number; readonly gateEligible: number; readonly applied: number };
  readonly credit: { readonly recallEvents: number; readonly uses: number; readonly attributions: number; readonly credits: number; readonly counterfactualRuns: number };
}

export type MemoryPolicyRequest =
  | { readonly action: 'space-create'; readonly input: MemorySpaceCreateInput }
  | { readonly action: 'space-get'; readonly spaceId: string }
  | { readonly action: 'space-list' }
  | { readonly action: 'space-grant'; readonly spaceId: string; readonly input: MemorySpaceMemberGrantInput }
  | { readonly action: 'space-revoke'; readonly spaceId: string; readonly target: MemorySpaceMemberTarget }
  | { readonly action: 'space-list-members'; readonly spaceId: string }
  | { readonly action: 'space-list-audit'; readonly spaceId: string }
  | { readonly action: 'space-access'; readonly spaceId: string }
  | { readonly action: 'media-ref-register'; readonly input: MemoryMediaRefInput; readonly scope?: ScopeRef; readonly evidenceId?: string; readonly envelopeId?: string }
  | { readonly action: 'media-ref-list'; readonly scopes?: readonly ScopeRef[]; readonly kind?: MemoryMediaRefKind; readonly limit?: number }
  | { readonly action: 'media-ref-search'; readonly query: string; readonly scopes?: readonly ScopeRef[]; readonly kind?: MemoryMediaRefKind; readonly limit?: number }
  | { readonly action: 'media-ref-record'; readonly recordId: string; readonly recordVersion?: number; readonly kind?: MemoryMediaRefKind; readonly limit?: number }
  | { readonly action: 'control-state'; readonly scope?: ScopeRef }
  | { readonly action: 'control-apply'; readonly kind: string; readonly paused: boolean; readonly scope?: ScopeRef; readonly ttlMs?: number }
  | { readonly action: 'control-audit'; readonly limit?: number }
  | { readonly action: 'quality-ops' }
  | { readonly action: 'audit-deletion'; readonly limit?: number }
  | { readonly action: 'audit-policy'; readonly limit?: number }
  | { readonly action: 'ops-export'; readonly section: string };

/**
 * Result envelope shared by the policy use cases. Only the fields owned by the executed use case
 * are present; "ok" is always the domain verdict and never a placeholder success.
 */
export interface MemoryPolicyResult {
  readonly ok: boolean;
  readonly space?: MemorySpace;
  readonly spaces?: readonly MemorySpace[];
  readonly member?: MemorySpaceMember;
  readonly members?: readonly MemorySpaceMember[];
  readonly access?: MemorySpaceAccess;
  readonly mediaRef?: MemoryMediaRef;
  readonly mediaRefs?: readonly MemoryMediaRef[];
  readonly hits?: readonly MemoryMediaRefSearchHit[];
  readonly total?: number;
  readonly truncated?: boolean;
  readonly state?: MemoryControlStateView;
  readonly changed?: boolean;
  readonly audit?: readonly JsonValue[];
  readonly quality?: MemoryQualityOps;
  readonly ops?: JsonValue;
  readonly code?: string;
  readonly reason?: string;
}

/** Host-only policy role over the native memory core. Never exposed to model tools. */
export interface MemoryPolicyModule {
  policy(input: MemoryPolicyRequest, ctx: CallCtx): Promise<MemoryPolicyResult>;
}

export * from './memory-world.ts';
export * from './memory-credit.ts';
export * from './memory-decision.ts';
export * from './memory-evaluation.ts';
export * from './memory-verification.ts';
export * from './memory-promotion.ts';
