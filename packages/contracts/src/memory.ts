/** Host-agnostic memory domain contract: use cases, administration, and wire DTOs. */
import type { CallCtx, ScopeRef } from './core.ts';
import type { DomainErrorCode } from './error.ts';
import type { JsonValue } from './json.ts';
import type { ExtractedCandidate, MemoryExtractionRequest, MemoryExtractionResult } from './ports.ts';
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
}

export interface MemoryRecallBudget {
  readonly maxChars: number;
  readonly maxTokens: number;
  readonly usedChars: number;
  readonly usedTokens: number;
}

export interface MemoryRecallResult {
  readonly items: readonly MemoryRecord[];
  readonly total: number;
  readonly truncated: boolean;
  readonly notice: string;
  readonly budget?: MemoryRecallBudget;
  readonly reranked?: boolean;
  readonly degraded?: readonly string[];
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
  | { readonly action: 'record-task-experience'; readonly input: TaskExperienceInput }
  | { readonly action: 'record-task-run'; readonly input: TaskRunInput }
  | { readonly action: 'search-task-experiences'; readonly query: string; readonly scope?: 'task' | 'project' | 'all'; readonly limit?: number }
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
}

export interface TaskExperienceRecord {
  readonly id: string;
  readonly recordType: 'task_experience';
  readonly layer: 'history_candidate';
  readonly label: string;
  readonly status: 'candidate' | 'promoted' | 'rejected';
  readonly outcome: 'success' | 'negative_candidate';
  readonly taskScope: ScopeRef;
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
export interface TaskExperiencePromotionInput {
  readonly id: string;
  readonly kind: MemoryKind;
  readonly content?: string;
  readonly scope?: 'project' | 'task';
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

export const MEMORY_MAINTAIN_ACTIONS = ['retention', 'rebuild-index', 'verify-index', 'storage', 'status'] as const;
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
}

export interface MemoryRetentionSummary {
  readonly ranAt: string;
  readonly expiredCandidates: number;
  readonly expiredEvidence: number;
  readonly expiredEnvelopes: number;
  readonly expiredRecords: number;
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
}

/** Common model/tool use-case surface. This is deliberately not a single execute(command) union. */
export interface MemoryModule {
  ingest(input: MemoryIngestRequest, ctx: CallCtx): Promise<MemoryIngestResult>;
  recall(input: MemoryRecallRequest, ctx: CallCtx): Promise<MemoryRecallResult>;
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

export * from './memory-world.ts';
