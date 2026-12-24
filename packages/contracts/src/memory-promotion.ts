/**
 * Promotion policy, R0 autonomy budget, clarification gate and legacy policy-audit contracts.
 * Rust owns the whole domain; TS adapters translate DTOs only.
 */
import type { CallCtx, ScopeRef } from './core.ts';
import type { MemoryRecord } from './memory.ts';

export const PROMOTION_POLICY_VERSION = 'memory-promotion-policy/v1';
export const PROMOTION_POLICY_ENGINE_ACTOR = 'policy_engine';
export const DEFAULT_MIN_INDEPENDENT_VERIFICATION_PATHS = 2;
export const DEFAULT_MIN_INDEPENDENT_EVIDENCE_FOR_PROVISIONAL = 2;
export const DEFAULT_MIN_INDEPENDENT_EVIDENCE_FOR_ESTABLISHED = 3;
export const DEFAULT_NEGATIVE_EVIDENCE_RETIRE_THRESHOLD = 2;
export const DEFAULT_AUTONOMY_BASE_PROMOTION_QUOTA = 4;
export const DEFAULT_AUTONOMY_TAU_LOW = 0.3;
export const DEFAULT_AUTONOMY_TAU_HIGH = 0.8;
export const DEFAULT_AUTONOMY_RELIABILITY_THRESHOLD = 0.4;
export const DEFAULT_AUTONOMY_CONSECUTIVE_LOW_WINDOWS_LIMIT = 2;
export const AUTONOMY_POLICY_VERSION = 'memory-autonomy-budget/r0-v1';
export const AUTONOMY_HARM_RATE_PAUSE_THRESHOLD = 0.05;
export const AUTONOMY_FREEZE_ROLLBACK_THRESHOLD = 0.25;
export const AUTONOMY_FREEZE_CALIBRATION_DRIFT_THRESHOLD = 0.1;
export const AUTONOMY_LCB_CONFIDENCE = 0.95;
export const CLARIFICATION_GATE_QUESTION_TEXT = '这是真的吗？';
export const CLARIFICATION_GATE_DEFAULT_ACTION = 'skip_irreversible';
export const CLARIFICATION_GATE_POLICY_VERSION = 'memory-clarification-gate/v1';
export const CLARIFICATION_GATE_DEFAULT_TTL_MS = 120_000;
export const CLARIFICATION_GATE_NEVER_ASK_CONFIG_REF = 'memory-config.neverAsk';
export const CLARIFICATION_GATE_ELIGIBLE_CONFLICT_TYPES = ['normative', 'permission', 'intent_attribution'] as const;
export const CLARIFICATION_GATE_EXPLICIT_AUTHORITIES = ['user_explicit', 'user_explicit_instruction', 'user_explicit_preference', 'host_policy'] as const;

export const PROMOTION_EVIDENCE_KINDS = [
  'verification_pass', 'verification_failure', 'counterexample', 'reuse_success',
  'independent_evidence', 'negative_evidence', 'user_correction', 'legacy_activation',
] as const;
export type PromotionEvidenceKind = (typeof PROMOTION_EVIDENCE_KINDS)[number];
export type PolicyDecisionKind = 'promotion' | 'demotion' | 'protected' | 'denied' | 'weak_update' | 'no_change' | 'clarification_gate' | 'legacy_migration' | 'correction' | 'retraction' | 'autonomy_budget';
export type MemoryEvidenceTier = 'candidate' | 'provisional' | 'established';
export type MemoryGovernance = 'active' | 'disputed' | 'retired';
export type MemoryValidity = 'current' | 'invalidated';
export type AutonomyTrialOutcome = 'supported' | 'misled_memory_defect' | 'neutral' | 'unknown';
export type ClarificationGateResponseKind = 'yes' | 'no' | 'unknown' | 'no_answer';
export type ClarificationGateResolution = 'pending' | 'confirmed' | 'blocked' | 'unconfirmed' | 'expired' | 'closed';

export interface PromotionEvidenceInput {
  readonly memoryVersionId: string;
  readonly kind: PromotionEvidenceKind;
  readonly independenceKey: string;
  readonly coveragePath?: string;
  readonly hardVerified?: boolean;
  readonly soft?: boolean;
  readonly judgeOnly?: boolean;
  readonly inferredCriteria?: boolean;
  readonly sourceRef?: string;
  readonly outcomeRef?: string;
  readonly taskId?: string;
  readonly note?: string;
}

export interface PromotionEvidenceRecord {
  readonly id: string;
  readonly memoryVersionId: string;
  readonly logicalId: string;
  readonly kind: PromotionEvidenceKind;
  readonly independenceKey: string;
  readonly coveragePath: string;
  readonly hardVerified: boolean;
  readonly soft: boolean;
  readonly judgeOnly: boolean;
  readonly inferredCriteria: boolean;
  readonly sourceRef: string | null;
  readonly outcomeRef: string | null;
  readonly taskId: string | null;
  readonly note: string | null;
  readonly scope: ScopeRef;
  readonly createdAt: string;
}

export interface PolicyDecision {
  readonly id: string;
  readonly kind: PolicyDecisionKind;
  readonly decisionCode: string;
  readonly applied: boolean;
  readonly policyVersion: string;
  readonly decidedBy: string;
  readonly logicalId: string | null;
  readonly memoryVersionId: string | null;
  readonly fromVersionId: string | null;
  readonly toVersionId: string | null;
  readonly fromEvidenceTier: MemoryEvidenceTier | null;
  readonly toEvidenceTier: MemoryEvidenceTier | null;
  readonly fromGovernance: MemoryGovernance | null;
  readonly toGovernance: MemoryGovernance | null;
  readonly fromValidity: MemoryValidity | null;
  readonly toValidity: MemoryValidity | null;
  readonly triggerKind: string;
  readonly triggerRef: string | null;
  readonly evidenceRefs: readonly string[];
  readonly reason: string;
  readonly pinnedProtected: boolean;
  readonly autonomyScale: number | null;
  readonly scope: ScopeRef | null;
  readonly createdAt: string;
}

export interface PolicyDecisionFilter {
  readonly kind?: PolicyDecisionKind;
  readonly decisionCode?: string;
  readonly logicalId?: string;
  readonly memoryVersionId?: string;
  readonly triggerKind?: string;
  readonly scope?: ScopeRef;
  readonly applied?: boolean;
  readonly limit?: number;
}

export interface PolicyEvidenceFilter {
  readonly memoryVersionId?: string;
  readonly logicalId?: string;
  readonly kind?: PromotionEvidenceKind;
  readonly limit?: number;
}

export interface PromotionEvidenceResult {
  readonly evidence: PromotionEvidenceRecord;
  readonly decision: PolicyDecision;
  readonly record: MemoryRecord;
  readonly applied: boolean;
  readonly weakUpdateOnly: boolean;
  readonly pinnedProtected: boolean;
  readonly autonomyDenied: boolean;
  readonly duplicate: boolean;
}

export interface PolicyState {
  readonly memoryVersionId: string;
  readonly logicalId: string;
  readonly evidenceTier: MemoryEvidenceTier;
  readonly governance: MemoryGovernance;
  readonly validity: MemoryValidity;
  readonly recallEligible: boolean;
  readonly pinned: boolean;
  readonly independentVerificationPaths: number;
  readonly independentEvidenceKeys: number;
  readonly reuseSuccesses: number;
  readonly negativeEvidenceCount: number;
}

export interface AutonomyTrial {
  readonly trialKey: string;
  readonly outcome: AutonomyTrialOutcome;
}

export interface AutonomyTrialCounts {
  readonly supported: number;
  readonly misledMemoryDefect: number;
  readonly neutral: number;
  readonly unknown: number;
}

export interface AutonomyBudgetWindowInput {
  readonly trials: readonly AutonomyTrial[];
  readonly frozen?: boolean;
  readonly freezeFactor?: number;
  readonly rollbackRate?: number | null;
  readonly calibrationDrift?: number | null;
  readonly scope: ScopeRef;
  readonly source?: string;
  readonly windowKey: string;
}

export interface AutonomyBudgetWindowResult {
  readonly policyVersion: string;
  readonly windowSize: number;
  readonly inputTrials: number;
  readonly uniqueTrials: number;
  readonly duplicateTrialKeys: number;
  readonly excludedBeforeWindow: number;
  readonly counts: AutonomyTrialCounts;
  readonly knownTrials: number;
  readonly unknownTrials: number;
  readonly unknownRate: number | null;
  readonly reliabilityEstimate: number | null;
  readonly reliabilityLcb: number | null;
  readonly harmRate: number | null;
  readonly rollbackRate: number | null;
  readonly calibrationDrift: number | null;
  readonly freezeFactor: number;
  readonly frozen: boolean;
  readonly reliabilityTerm: number;
  readonly harmTerm: number;
  readonly tauLow: number;
  readonly tauHigh: number;
  readonly autonomyScale: number;
  readonly lowReliability: boolean;
  readonly harmRateExceeded: boolean;
  readonly insufficientEvidence: boolean;
  readonly thresholdsFrozen: boolean;
  readonly lcbMethod: string;
}

export interface AutonomyStateInput {
  readonly scope: ScopeRef;
  readonly source?: string;
  readonly autonomyScale: number;
  readonly reliabilityLcb?: number;
  readonly harmRate?: number;
  readonly freezeFactor?: number;
  readonly reliabilityThreshold?: number;
  readonly harmRatePauseThreshold?: number;
  readonly windowKey?: string;
}

export interface AutonomyState {
  readonly scope: ScopeRef;
  readonly source: string;
  readonly autonomyScale: number;
  readonly effectiveAutonomyScale: number;
  readonly reliabilityLcb: number | null;
  readonly harmRate: number | null;
  readonly freezeFactor: number | null;
  readonly consecutiveLowWindows: number;
  readonly suspended: boolean;
  readonly effectivePromotionQuota: number;
  readonly promotionsUsed: number;
  readonly windowKey: string | null;
  readonly policyVersion: string;
  readonly updatedAt: string;
}

export interface AutonomyBudgetWindowApplyResult {
  readonly window: AutonomyBudgetWindowResult;
  readonly state: AutonomyState;
}

export interface AutonomyBudgetAuditFilter {
  readonly scope?: ScopeRef;
  readonly source?: string;
  readonly limit?: number;
}

export interface ClarificationGateResponse {
  readonly kind: ClarificationGateResponseKind | null;
  readonly textRef: string | null;
  readonly answeredAt: string | null;
}

export interface ClarificationGate {
  readonly id: string;
  readonly taskTreeId: string;
  readonly actionRef: string;
  readonly actionReversibility: string;
  readonly actionImpact: string;
  readonly claimVersionRef: string;
  readonly conflictRefs: readonly string[];
  readonly triggerCode: string;
  readonly questionText: string;
  readonly anchorText: string;
  readonly channel: string;
  readonly askedAt: string;
  readonly expiresAt: string;
  readonly defaultAction: string;
  readonly response: ClarificationGateResponse;
  readonly resolution: ClarificationGateResolution;
  readonly policyVersion: string;
  readonly recipient: string;
  readonly blocking: boolean;
  readonly answerEffect: string;
  readonly neverAskConfigRef: string;
  readonly scope: ScopeRef | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ClarificationGateRequest {
  readonly taskTreeId: string;
  readonly actionRef: string;
  readonly actionReversibility: string;
  readonly actionImpact: string;
  readonly claimVersionRef: string;
  readonly conflictRefs?: readonly string[];
  readonly triggerCode?: string;
  readonly anchorText: string;
  readonly channel?: string;
  readonly recipient?: string;
  readonly expiresAt?: string;
  readonly conflictType: string;
  readonly conflictingAuthority?: string;
  readonly highConfidence?: boolean;
  readonly noSafeDefault?: boolean;
  readonly scope?: ScopeRef;
  readonly neverAsk?: boolean;
}

export interface ClarificationGateRequestResult {
  readonly created: boolean;
  readonly reason: string;
  readonly gate: ClarificationGate | null;
  readonly blocking: boolean;
  readonly questionShown: boolean;
  readonly actionOutcome: string;
  readonly defaultAction: string;
  readonly auditId: string;
}

export interface ClarificationGateResponseInput {
  readonly kind: ClarificationGateResponseKind;
  readonly textRef?: string;
}

export interface ClarificationGateFilter {
  readonly taskTreeId?: string;
  readonly resolution?: ClarificationGateResolution;
  readonly limit?: number;
}

export interface ZeroQuestionPolicy {
  readonly neverAsk: boolean;
  readonly candidateApprovalQueue: string;
  readonly candidateApprovalRequired: boolean;
  readonly clarificationGateEnabled: boolean;
  readonly clarificationGateConflictTypes: readonly string[];
  readonly questionText: string;
  readonly maxPerTaskTree: number;
  readonly defaultAction: string;
  readonly neverAskConfigRef: string;
}

export interface LegacyPolicyAudit {
  readonly id: string;
  readonly commitmentId: string;
  readonly legacyStatus: string;
  readonly mappedEvidenceTier: MemoryEvidenceTier;
  readonly mappedGovernance: MemoryGovernance;
  readonly mappedValidity: MemoryValidity;
  readonly requiresUserConfirmation: boolean;
  readonly auditRevisionCount: number;
  readonly policyVersion: string;
  readonly migratedAt: string;
}

export interface LegacyPolicyMigrationReport {
  readonly scanned: number;
  readonly migrated: number;
  readonly alreadyMigrated: number;
  readonly byStatus: Readonly<Record<string, number>>;
  readonly audits: readonly LegacyPolicyAudit[];
}

export type MemoryPromotionRequest =
  | { readonly action: 'record-evidence'; readonly input: PromotionEvidenceInput }
  | { readonly action: 'list-evidence'; readonly filter?: PolicyEvidenceFilter }
  | { readonly action: 'get-policy-state'; readonly memoryVersionId: string }
  | { readonly action: 'list-decisions'; readonly filter?: PolicyDecisionFilter }
  | { readonly action: 'report-autonomy-state'; readonly input: AutonomyStateInput }
  | { readonly action: 'get-autonomy-state'; readonly scope: ScopeRef; readonly source?: string }
  | { readonly action: 'apply-autonomy-budget-window'; readonly input: AutonomyBudgetWindowInput }
  | {
      readonly action: 'feed-autonomy-window';
      readonly scope: ScopeRef;
      readonly source?: string;
      readonly windowKey?: string;
      readonly rollbackRate?: number | null;
      readonly calibrationDrift?: number | null;
      readonly freezeFactor?: number | null;
      readonly frozen?: boolean;
      readonly limit?: number;
    }
  | { readonly action: 'list-autonomy-audit'; readonly filter?: AutonomyBudgetAuditFilter }
  | { readonly action: 'request-clarification-gate'; readonly input: ClarificationGateRequest }
  | { readonly action: 'respond-clarification-gate'; readonly id: string; readonly input: ClarificationGateResponseInput }
  | { readonly action: 'expire-clarification-gates' }
  | { readonly action: 'close-clarification-gate'; readonly id: string }
  | { readonly action: 'get-clarification-gate'; readonly id: string }
  | { readonly action: 'list-clarification-gates'; readonly filter?: ClarificationGateFilter }
  | { readonly action: 'get-zero-question-policy'; readonly neverAsk?: boolean }
  | { readonly action: 'list-legacy-policy-audits'; readonly legacyStatus?: string }
  | { readonly action: 'migrate-legacy-policy-state' };

export interface MemoryPromotionResult {
  readonly ok: boolean;
  readonly evidence?: PromotionEvidenceRecord;
  readonly evidenceResult?: PromotionEvidenceResult;
  readonly evidenceList?: readonly PromotionEvidenceRecord[];
  readonly policyState?: PolicyState;
  readonly decisions?: readonly PolicyDecision[];
  readonly autonomyState?: AutonomyState;
  readonly autonomyWindow?: AutonomyBudgetWindowApplyResult;
  readonly clarificationGate?: ClarificationGate;
  readonly clarificationGates?: readonly ClarificationGate[];
  readonly clarificationRequest?: ClarificationGateRequestResult;
  readonly zeroQuestionPolicy?: ZeroQuestionPolicy;
  readonly legacyReport?: LegacyPolicyMigrationReport;
  readonly legacyAudits?: readonly LegacyPolicyAudit[];
}

/** Host-only promotion role over the native memory core. Never exposed to model tools. */
export interface MemoryPromotionModule {
  promotion(input: MemoryPromotionRequest, ctx: CallCtx): Promise<MemoryPromotionResult>;
}
