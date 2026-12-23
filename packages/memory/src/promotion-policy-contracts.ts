/** Public contracts for the T06 promotion policy: evidence ladder, policy decisions, autonomy budget and ClarificationGate. */
import type { MemoryScope, MemoryScopeInput } from './contracts.ts';
import type { MemoryEvidenceTier, MemoryGovernance, MemoryValidity } from './record-contracts.ts';

export const PROMOTION_POLICY_VERSION = 'memory-promotion-policy/v1' as const;
export const PROMOTION_POLICY_GENERATOR_VERSION = 'dsh-copilot-memory/promotion-policy-1' as const;
export const PROMOTION_POLICY_ENGINE_ACTOR = 'policy_engine' as const;

/** Evidence kinds accepted from the T07 verification-evidence seam (fake evidence in T06 tests). */
export const PROMOTION_EVIDENCE_KINDS = [
  'verification_pass',
  'verification_failure',
  'counterexample',
  'reuse_success',
  'independent_evidence',
  'negative_evidence',
  'user_correction',
  /** Legacy pre-versioned governance activation carried over by the bridge; never independent verification. */
  'legacy_activation',
] as const;
export type PromotionEvidenceKind = (typeof PROMOTION_EVIDENCE_KINDS)[number];

/**
 * The injectable verification-evidence seam (T06 defines it; T07 fills it with the real
 * HostVerificationService adapter). A hard single-pass verification can only reach provisional;
 * two independent coverage paths (not two command strings) or a successful reuse reaches established.
 */
export interface VerificationEvidenceInput {
  readonly memoryVersionId: string;
  readonly kind: PromotionEvidenceKind;
  readonly independenceKey: string;
  readonly coveragePath?: string | undefined;
  readonly evidenceId?: string | undefined;
  readonly hardVerified?: boolean | undefined;
  readonly soft?: boolean | undefined;
  readonly judgeOnly?: boolean | undefined;
  readonly inferredCriteria?: boolean | undefined;
  readonly sourceRef?: string | undefined;
  readonly outcomeRef?: string | undefined;
  readonly taskId?: string | undefined;
  readonly note?: string | undefined;
  readonly observedAt?: string | undefined;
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
  readonly scope: MemoryScope;
  readonly createdAt: string;
}

export const POLICY_DECISION_KINDS = [
  'promotion', 'demotion', 'protected', 'denied', 'weak_update', 'no_change', 'clarification_gate', 'legacy_migration',
  'correction', 'retraction', 'autonomy_budget',
] as const;
export type PolicyDecisionKind = (typeof POLICY_DECISION_KINDS)[number];

export const POLICY_DECISION_CODES = Object.freeze({
  PROMOTED_TO_PROVISIONAL: 'promoted_to_provisional',
  PROMOTED_TO_ESTABLISHED: 'promoted_to_established',
  DEMOTED_TO_PROVISIONAL: 'demoted_to_provisional',
  INVALIDATED_BY_NEGATIVE_EVIDENCE: 'invalidated_by_negative_evidence',
  RETIRED_BY_NEGATIVE_EVIDENCE: 'retired_by_negative_evidence',
  PINNED_PROTECTED: 'pinned_protected',
  AUTONOMY_QUOTA_DENIED: 'autonomy_quota_denied',
  AUTONOMY_SUSPENDED: 'autonomy_suspended',
  AUTONOMY_SCALE_REPORTED: 'autonomy_scale_reported',
  AUTONOMY_DOWNGRADED: 'autonomy_downgraded',
  AUTONOMY_RECOVERED: 'autonomy_recovered',
  AUTONOMY_HARM_PAUSED: 'autonomy_harm_rate_paused',
  WEAK_UPDATE_ONLY: 'weak_update_only',
  INFERRED_CRITERIA_NOT_HARD_GATE: 'inferred_criteria_not_hard_gate',
  LEARNING_PAUSED: 'learning_paused',
  NO_CHANGE: 'no_change',
});

/** Immutable audit row for a policy-engine decision (the only writer of tier/governance/validity transitions). */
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
  readonly scope: MemoryScope | null;
  readonly createdAt: string;
}

export interface PolicyDecisionFilter {
  readonly kind?: PolicyDecisionKind | undefined;
  readonly decisionCode?: string | undefined;
  readonly logicalId?: string | undefined;
  readonly memoryVersionId?: string | undefined;
  readonly triggerKind?: string | undefined;
  readonly scope?: MemoryScopeInput | undefined;
  readonly applied?: boolean | undefined;
  readonly limit?: number | undefined;
}

export interface PolicyEvidenceFilter {
  readonly memoryVersionId?: string | undefined;
  readonly logicalId?: string | undefined;
  readonly kind?: PromotionEvidenceKind | undefined;
  readonly limit?: number | undefined;
}

export interface VerificationEvidenceResult {
  readonly evidence: PromotionEvidenceRecord;
  readonly decision: PolicyDecision;
  readonly record: import('./record-contracts.ts').ContextMemoryRecord;
  readonly applied: boolean;
  readonly weakUpdateOnly: boolean;
  readonly pinnedProtected: boolean;
  readonly autonomyDenied: boolean;
  readonly duplicate: boolean;
}

/** Read-only summary used by the policy seam to explain the current candidate ladder. */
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

/** Structural defaults for the evidence ladder until R0 freezes numeric thresholds. */
export const DEFAULT_MIN_INDEPENDENT_VERIFICATION_PATHS = 2 as const;
export const DEFAULT_MIN_INDEPENDENT_EVIDENCE_FOR_PROVISIONAL = 2 as const;
export const DEFAULT_MIN_INDEPENDENT_EVIDENCE_FOR_ESTABLISHED = 3 as const;
export const DEFAULT_NEGATIVE_EVIDENCE_RETIRE_THRESHOLD = 2 as const;

// ---- autonomy budget (shared input written by the T15 evaluation/budget output) ----

export const DEFAULT_AUTONOMY_BASE_PROMOTION_QUOTA = 4 as const;
export const DEFAULT_AUTONOMY_TAU_LOW = 0.3 as const;
export const DEFAULT_AUTONOMY_TAU_HIGH = 0.8 as const;
export const DEFAULT_AUTONOMY_RELIABILITY_THRESHOLD = 0.4 as const;
export const DEFAULT_AUTONOMY_CONSECUTIVE_LOW_WINDOWS_LIMIT = 2 as const;

export interface AutonomyScaleFormulaInput {
  readonly reliabilityLcb: number;
  readonly harmRate: number;
  readonly freezeFactor: number;
  readonly tauLow?: number | undefined;
  readonly tauHigh?: number | undefined;
}

/** autonomyScale = clamp(min(1,(LCB-tauLow)/(tauHigh-tauLow)) * (1-harmRate) * freezeFactor, 0, 1). */
export function computeAutonomyScale(input: AutonomyScaleFormulaInput): number {
  const tauLow = input.tauLow ?? DEFAULT_AUTONOMY_TAU_LOW;
  const tauHigh = input.tauHigh ?? DEFAULT_AUTONOMY_TAU_HIGH;
  if (![input.reliabilityLcb, input.harmRate, input.freezeFactor, tauLow, tauHigh].every((value) => typeof value === 'number' && Number.isFinite(value))) return 0;
  if (tauHigh <= tauLow) return 0;
  const reliabilityTerm = Math.min(1, Math.max(0, (input.reliabilityLcb - tauLow) / (tauHigh - tauLow)));
  const harmTerm = Math.min(1, Math.max(0, 1 - input.harmRate));
  const freezeTerm = Math.min(1, Math.max(0, input.freezeFactor));
  return Math.min(1, Math.max(0, reliabilityTerm * harmTerm * freezeTerm));
}

export interface AutonomyStateInput {
  readonly scope: MemoryScopeInput;
  /** Scope-wide ('*') or a named learning source such as 'promotion' / 'prediction'. */
  readonly source?: string | undefined;
  readonly autonomyScale: number;
  readonly reliabilityLcb?: number | undefined;
  readonly harmRate?: number | undefined;
  readonly freezeFactor?: number | undefined;
  readonly reliabilityThreshold?: number | undefined;
  readonly harmRatePauseThreshold?: number | undefined;
  readonly windowKey?: string | undefined;
}

export interface AutonomyState {
  readonly scope: MemoryScope;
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

// ---- ClarificationGate (the only optional question; off by default) ----

export const CLARIFICATION_GATE_QUESTION_TEXT = '这是真的吗？' as const;
export const CLARIFICATION_GATE_DEFAULT_ACTION = 'skip_irreversible' as const;
export const CLARIFICATION_GATE_POLICY_VERSION = 'memory-clarification-gate/v1' as const;
export const CLARIFICATION_GATE_DEFAULT_TTL_MS = 120_000 as const;
export const CLARIFICATION_GATE_NEVER_ASK_CONFIG_REF = 'memory-config.neverAsk' as const;

/** Only these conflict classes may ever reach the optional normative clarification gate. Facts never do. */
export const CLARIFICATION_GATE_ELIGIBLE_CONFLICT_TYPES = ['normative', 'permission', 'intent_attribution'] as const;
export type ClarificationGateConflictType =
  | 'normative' | 'permission' | 'intent_attribution' | 'factual' | 'procedural' | 'temporal' | 'value';

export const CLARIFICATION_GATE_EXPLICIT_AUTHORITIES = ['user_explicit', 'user_explicit_instruction', 'user_explicit_preference', 'host_policy'] as const;

export type ClarificationGateResponseKind = 'yes' | 'no' | 'unknown' | 'no_answer';
export interface ClarificationGateResponse {
  readonly kind: ClarificationGateResponseKind | null;
  readonly textRef: string | null;
  readonly answeredAt: string | null;
}
export type ClarificationGateResolution = 'pending' | 'confirmed' | 'blocked' | 'unconfirmed' | 'expired' | 'closed';

export interface ClarificationGate {
  readonly id: string;
  readonly taskTreeId: string;
  readonly actionRef: string;
  readonly actionReversibility: 'irreversible';
  readonly actionImpact: 'high';
  readonly claimVersionRef: string;
  readonly conflictRefs: readonly string[];
  readonly triggerCode: string;
  readonly questionText: typeof CLARIFICATION_GATE_QUESTION_TEXT;
  readonly anchorText: string;
  readonly channel: string;
  readonly askedAt: string;
  readonly expiresAt: string;
  readonly defaultAction: typeof CLARIFICATION_GATE_DEFAULT_ACTION;
  readonly response: ClarificationGateResponse;
  readonly resolution: ClarificationGateResolution;
  readonly policyVersion: string;
  readonly recipient: string;
  readonly blocking: true;
  readonly answerEffect: string;
  readonly neverAskConfigRef: string;
  readonly scope: MemoryScope | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ClarificationGateRequest {
  readonly taskTreeId: string;
  readonly actionRef: string;
  readonly actionReversibility: 'reversible' | 'irreversible';
  readonly actionImpact: 'low' | 'medium' | 'high';
  readonly claimVersionRef: string;
  readonly conflictRefs?: readonly string[] | undefined;
  readonly triggerCode?: string | undefined;
  readonly anchorText: string;
  readonly channel?: string | undefined;
  readonly recipient?: string | undefined;
  readonly expiresAt?: string | undefined;
  readonly conflictType: ClarificationGateConflictType;
  readonly conflictingAuthority?: string | undefined;
  readonly highConfidence?: boolean | undefined;
  readonly noSafeDefault?: boolean | undefined;
  readonly scope?: MemoryScopeInput | undefined;
}

export interface ClarificationGateRequestResult {
  readonly created: boolean;
  readonly reason: string;
  readonly gate: ClarificationGate | null;
  readonly blocking: boolean;
  readonly questionShown: boolean;
  readonly actionOutcome: 'pending' | 'blocked' | 'safe_fallback' | 'reversible_allowed';
  readonly defaultAction: 'skip_irreversible' | 'proceed_reversible';
  readonly auditId: string;
}

export interface ClarificationGateResponseInput {
  readonly kind: ClarificationGateResponseKind;
  readonly textRef?: string | undefined;
}

export interface ClarificationGateFilter {
  readonly taskTreeId?: string | undefined;
  readonly resolution?: ClarificationGateResolution | undefined;
  readonly limit?: number | undefined;
}

export interface ZeroQuestionPolicy {
  readonly neverAsk: boolean;
  readonly candidateApprovalQueue: 'removed';
  readonly candidateApprovalRequired: false;
  readonly clarificationGateEnabled: boolean;
  readonly clarificationGateConflictTypes: readonly string[];
  readonly questionText: string;
  readonly maxPerTaskTree: 1;
  readonly defaultAction: typeof CLARIFICATION_GATE_DEFAULT_ACTION;
  readonly neverAskConfigRef: string;
}

// ---- legacy candidate/disputed migration (no user click; audit preserved) ----

export interface LegacyPolicyAudit {
  readonly id: string;
  readonly commitmentId: string;
  readonly legacyStatus: 'candidate' | 'disputed';
  readonly mappedEvidenceTier: 'candidate' | 'provisional';
  readonly mappedGovernance: 'active' | 'disputed';
  readonly mappedValidity: 'current';
  readonly requiresUserConfirmation: false;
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