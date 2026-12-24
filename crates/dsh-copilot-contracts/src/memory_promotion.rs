//! Promotion policy, autonomy budget and clarification-gate contracts.
//!
//! C-01 round 3: promotion evidence ladder, policy-decision audit rows, the frozen R0
//! autonomy budget state machine, the optional clarification gate and the legacy audit.
//! The Rust memory core owns every rule and every write; the host supplies identities,
//! clock and authenticated actor scopes only.

use crate::core::ScopeRef;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const PROMOTION_POLICY_VERSION: &str = "memory-promotion-policy/v1";
pub const PROMOTION_POLICY_GENERATOR_VERSION: &str = "dsh-copilot-memory/promotion-policy-1";
pub const PROMOTION_POLICY_ENGINE_ACTOR: &str = "policy_engine";
pub const PROMOTION_POLICY_ID_PREFIX: &str = "pev";

pub const DEFAULT_MIN_INDEPENDENT_VERIFICATION_PATHS: u32 = 2;
pub const DEFAULT_MIN_INDEPENDENT_EVIDENCE_FOR_PROVISIONAL: u32 = 2;
pub const DEFAULT_MIN_INDEPENDENT_EVIDENCE_FOR_ESTABLISHED: u32 = 3;
pub const DEFAULT_NEGATIVE_EVIDENCE_RETIRE_THRESHOLD: u32 = 2;

pub const DEFAULT_AUTONOMY_BASE_PROMOTION_QUOTA: u32 = 4;
pub const DEFAULT_AUTONOMY_TAU_LOW: f64 = 0.3;
pub const DEFAULT_AUTONOMY_TAU_HIGH: f64 = 0.8;
pub const DEFAULT_AUTONOMY_RELIABILITY_THRESHOLD: f64 = 0.4;
pub const DEFAULT_AUTONOMY_CONSECUTIVE_LOW_WINDOWS_LIMIT: u32 = 2;

pub const AUTONOMY_POLICY_VERSION: &str = "memory-autonomy-budget/r0-v1";
pub const AUTONOMY_HARM_RATE_PAUSE_THRESHOLD: f64 = 0.05;
pub const AUTONOMY_FREEZE_ROLLBACK_THRESHOLD: f64 = 0.25;
pub const AUTONOMY_FREEZE_CALIBRATION_DRIFT_THRESHOLD: f64 = 0.1;
pub const AUTONOMY_LCB_CONFIDENCE: f64 = 0.95;

pub const CLARIFICATION_GATE_QUESTION_TEXT: &str = "这是真的吗？";
pub const CLARIFICATION_GATE_DEFAULT_ACTION: &str = "skip_irreversible";
pub const CLARIFICATION_GATE_POLICY_VERSION: &str = "memory-clarification-gate/v1";
pub const CLARIFICATION_GATE_DEFAULT_TTL_MS: i64 = 120_000;
pub const CLARIFICATION_GATE_NEVER_ASK_CONFIG_REF: &str = "memory-config.neverAsk";

/// Only these conflict classes may ever reach the optional normative clarification gate.
pub const CLARIFICATION_GATE_ELIGIBLE_CONFLICT_TYPES: [&str; 3] = ["normative", "permission", "intent_attribution"];
pub const CLARIFICATION_GATE_EXPLICIT_AUTHORITIES: [&str; 4] = [
    "user_explicit",
    "user_explicit_instruction",
    "user_explicit_preference",
    "host_policy",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PromotionEvidenceKind {
    VerificationPass,
    VerificationFailure,
    Counterexample,
    ReuseSuccess,
    IndependentEvidence,
    NegativeEvidence,
    UserCorrection,
    /// Legacy pre-versioned governance activation carried over by the bridge; never independent verification.
    LegacyActivation,
}

impl PromotionEvidenceKind {
    pub fn is_negative(self) -> bool {
        matches!(
            self,
            PromotionEvidenceKind::VerificationFailure
                | PromotionEvidenceKind::Counterexample
                | PromotionEvidenceKind::NegativeEvidence
                | PromotionEvidenceKind::UserCorrection
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PolicyDecisionKind {
    Promotion,
    Demotion,
    Protected,
    Denied,
    WeakUpdate,
    NoChange,
    ClarificationGate,
    LegacyMigration,
    Correction,
    Retraction,
    AutonomyBudget,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemoryEvidenceTier {
    Candidate,
    Provisional,
    Established,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemoryGovernance {
    Active,
    Disputed,
    Retired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemoryValidity {
    Current,
    Invalidated,
}

pub const DECISION_CODE_PROMOTED_TO_PROVISIONAL: &str = "promoted_to_provisional";
pub const DECISION_CODE_PROMOTED_TO_ESTABLISHED: &str = "promoted_to_established";
pub const DECISION_CODE_DEMOTED_TO_PROVISIONAL: &str = "demoted_to_provisional";
pub const DECISION_CODE_INVALIDATED_BY_NEGATIVE_EVIDENCE: &str = "invalidated_by_negative_evidence";
pub const DECISION_CODE_RETIRED_BY_NEGATIVE_EVIDENCE: &str = "retired_by_negative_evidence";
pub const DECISION_CODE_PINNED_PROTECTED: &str = "pinned_protected";
pub const DECISION_CODE_AUTONOMY_QUOTA_DENIED: &str = "autonomy_quota_denied";
pub const DECISION_CODE_AUTONOMY_SUSPENDED: &str = "autonomy_suspended";
pub const DECISION_CODE_AUTONOMY_SCALE_REPORTED: &str = "autonomy_scale_reported";
pub const DECISION_CODE_AUTONOMY_DOWNGRADED: &str = "autonomy_downgraded";
pub const DECISION_CODE_AUTONOMY_RECOVERED: &str = "autonomy_recovered";
pub const DECISION_CODE_AUTONOMY_HARM_PAUSED: &str = "autonomy_harm_rate_paused";
pub const DECISION_CODE_WEAK_UPDATE_ONLY: &str = "weak_update_only";
pub const DECISION_CODE_INFERRED_CRITERIA_NOT_HARD_GATE: &str = "inferred_criteria_not_hard_gate";
pub const DECISION_CODE_LEARNING_PAUSED: &str = "learning_paused";
pub const DECISION_CODE_CLARIFICATION_GATE_PENDING: &str = "clarification_gate_pending";
pub const DECISION_CODE_NO_CHANGE: &str = "no_change";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PromotionEvidenceInput {
    pub memory_version_id: String,
    pub kind: PromotionEvidenceKind,
    pub independence_key: String,
    #[serde(default)]
    pub coverage_path: Option<String>,
    #[serde(default)]
    pub hard_verified: Option<bool>,
    #[serde(default)]
    pub soft: Option<bool>,
    #[serde(default)]
    pub judge_only: Option<bool>,
    #[serde(default)]
    pub inferred_criteria: Option<bool>,
    #[serde(default)]
    pub source_ref: Option<String>,
    #[serde(default)]
    pub outcome_ref: Option<String>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PromotionEvidenceRecord {
    pub id: String,
    pub memory_version_id: String,
    pub logical_id: String,
    pub kind: PromotionEvidenceKind,
    pub independence_key: String,
    pub coverage_path: String,
    pub hard_verified: bool,
    pub soft: bool,
    pub judge_only: bool,
    pub inferred_criteria: bool,
    pub source_ref: Option<String>,
    pub outcome_ref: Option<String>,
    pub task_id: Option<String>,
    pub note: Option<String>,
    pub scope: ScopeRef,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyDecision {
    pub id: String,
    pub kind: PolicyDecisionKind,
    pub decision_code: String,
    pub applied: bool,
    pub policy_version: String,
    pub decided_by: String,
    pub logical_id: Option<String>,
    pub memory_version_id: Option<String>,
    pub from_version_id: Option<String>,
    pub to_version_id: Option<String>,
    pub from_evidence_tier: Option<MemoryEvidenceTier>,
    pub to_evidence_tier: Option<MemoryEvidenceTier>,
    pub from_governance: Option<MemoryGovernance>,
    pub to_governance: Option<MemoryGovernance>,
    pub from_validity: Option<MemoryValidity>,
    pub to_validity: Option<MemoryValidity>,
    pub trigger_kind: String,
    pub trigger_ref: Option<String>,
    pub evidence_refs: Vec<String>,
    pub reason: String,
    pub pinned_protected: bool,
    pub autonomy_scale: Option<f64>,
    pub scope: Option<ScopeRef>,
    pub created_at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyDecisionFilter {
    #[serde(default)]
    pub kind: Option<PolicyDecisionKind>,
    #[serde(default)]
    pub decision_code: Option<String>,
    #[serde(default)]
    pub logical_id: Option<String>,
    #[serde(default)]
    pub memory_version_id: Option<String>,
    #[serde(default)]
    pub trigger_kind: Option<String>,
    #[serde(default)]
    pub scope: Option<ScopeRef>,
    #[serde(default)]
    pub applied: Option<bool>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyEvidenceFilter {
    #[serde(default)]
    pub memory_version_id: Option<String>,
    #[serde(default)]
    pub logical_id: Option<String>,
    #[serde(default)]
    pub kind: Option<PromotionEvidenceKind>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PromotionEvidenceResult {
    pub evidence: PromotionEvidenceRecord,
    pub decision: PolicyDecision,
    pub record: crate::memory::MemoryRecord,
    pub applied: bool,
    pub weak_update_only: bool,
    pub pinned_protected: bool,
    pub autonomy_denied: bool,
    pub duplicate: bool,
}

/// Read-only summary used to explain the current candidate ladder.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyState {
    pub memory_version_id: String,
    pub logical_id: String,
    pub evidence_tier: MemoryEvidenceTier,
    pub governance: MemoryGovernance,
    pub validity: MemoryValidity,
    pub recall_eligible: bool,
    pub pinned: bool,
    pub independent_verification_paths: u32,
    pub independent_evidence_keys: u32,
    pub reuse_successes: u32,
    pub negative_evidence_count: u32,
}

// ---- autonomy budget ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum AutonomyTrialOutcome {
    Supported,
    MisledMemoryDefect,
    Neutral,
    #[default]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutonomyTrial {
    pub trial_key: String,
    pub outcome: AutonomyTrialOutcome,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutonomyTrialCounts {
    pub supported: u32,
    pub misled_memory_defect: u32,
    pub neutral: u32,
    pub unknown: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutonomyBudgetWindowInput {
    pub trials: Vec<AutonomyTrial>,
    #[serde(default)]
    pub frozen: Option<bool>,
    #[serde(default)]
    pub freeze_factor: Option<f64>,
    #[serde(default)]
    pub rollback_rate: Option<f64>,
    #[serde(default)]
    pub calibration_drift: Option<f64>,
    pub scope: ScopeRef,
    #[serde(default)]
    pub source: Option<String>,
    pub window_key: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutonomyBudgetWindowResult {
    pub policy_version: String,
    pub window_size: u32,
    pub input_trials: u32,
    pub unique_trials: u32,
    pub duplicate_trial_keys: u32,
    pub excluded_before_window: u32,
    pub counts: AutonomyTrialCounts,
    pub known_trials: u32,
    pub unknown_trials: u32,
    pub unknown_rate: Option<f64>,
    pub reliability_estimate: Option<f64>,
    pub reliability_lcb: Option<f64>,
    pub harm_rate: Option<f64>,
    pub rollback_rate: Option<f64>,
    pub calibration_drift: Option<f64>,
    pub freeze_factor: f64,
    pub frozen: bool,
    pub reliability_term: f64,
    pub harm_term: f64,
    pub tau_low: f64,
    pub tau_high: f64,
    pub autonomy_scale: f64,
    pub low_reliability: bool,
    pub harm_rate_exceeded: bool,
    pub insufficient_evidence: bool,
    pub thresholds_frozen: bool,
    pub lcb_method: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutonomyStateInput {
    pub scope: ScopeRef,
    #[serde(default)]
    pub source: Option<String>,
    pub autonomy_scale: f64,
    #[serde(default)]
    pub reliability_lcb: Option<f64>,
    #[serde(default)]
    pub harm_rate: Option<f64>,
    #[serde(default)]
    pub freeze_factor: Option<f64>,
    #[serde(default)]
    pub reliability_threshold: Option<f64>,
    #[serde(default)]
    pub harm_rate_pause_threshold: Option<f64>,
    #[serde(default)]
    pub window_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutonomyState {
    pub scope: ScopeRef,
    pub source: String,
    pub autonomy_scale: f64,
    pub effective_autonomy_scale: f64,
    pub reliability_lcb: Option<f64>,
    pub harm_rate: Option<f64>,
    pub freeze_factor: Option<f64>,
    pub consecutive_low_windows: u32,
    pub suspended: bool,
    pub effective_promotion_quota: u32,
    pub promotions_used: u32,
    pub window_key: Option<String>,
    pub policy_version: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutonomyBudgetWindowApplyResult {
    pub window: AutonomyBudgetWindowResult,
    pub state: AutonomyState,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutonomyBudgetAuditFilter {
    #[serde(default)]
    pub scope: Option<ScopeRef>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

// ---- clarification gate ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClarificationGateResponseKind {
    Yes,
    No,
    Unknown,
    NoAnswer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClarificationGateResolution {
    Pending,
    Confirmed,
    Blocked,
    Unconfirmed,
    Expired,
    Closed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClarificationGateResponse {
    pub kind: Option<ClarificationGateResponseKind>,
    pub text_ref: Option<String>,
    pub answered_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClarificationGate {
    pub id: String,
    pub task_tree_id: String,
    pub action_ref: String,
    pub action_reversibility: String,
    pub action_impact: String,
    pub claim_version_ref: String,
    pub conflict_refs: Vec<String>,
    pub trigger_code: String,
    pub question_text: String,
    pub anchor_text: String,
    pub channel: String,
    pub asked_at: String,
    pub expires_at: String,
    pub default_action: String,
    pub response: ClarificationGateResponse,
    pub resolution: ClarificationGateResolution,
    pub policy_version: String,
    pub recipient: String,
    pub blocking: bool,
    pub answer_effect: String,
    pub never_ask_config_ref: String,
    pub scope: Option<ScopeRef>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClarificationGateRequest {
    pub task_tree_id: String,
    pub action_ref: String,
    pub action_reversibility: String,
    pub action_impact: String,
    pub claim_version_ref: String,
    #[serde(default)]
    pub conflict_refs: Option<Vec<String>>,
    #[serde(default)]
    pub trigger_code: Option<String>,
    pub anchor_text: String,
    #[serde(default)]
    pub channel: Option<String>,
    #[serde(default)]
    pub recipient: Option<String>,
    #[serde(default)]
    pub expires_at: Option<String>,
    pub conflict_type: String,
    #[serde(default)]
    pub conflicting_authority: Option<String>,
    #[serde(default)]
    pub high_confidence: Option<bool>,
    #[serde(default)]
    pub no_safe_default: Option<bool>,
    #[serde(default)]
    pub scope: Option<ScopeRef>,
    /// Host zero-question config; the optional gate is off unless the host explicitly passes false.
    #[serde(default)]
    pub never_ask: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClarificationGateRequestResult {
    pub created: bool,
    pub reason: String,
    pub gate: Option<ClarificationGate>,
    pub blocking: bool,
    pub question_shown: bool,
    pub action_outcome: String,
    pub default_action: String,
    pub audit_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClarificationGateResponseInput {
    pub kind: ClarificationGateResponseKind,
    #[serde(default)]
    pub text_ref: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClarificationGateFilter {
    #[serde(default)]
    pub task_tree_id: Option<String>,
    #[serde(default)]
    pub resolution: Option<ClarificationGateResolution>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ZeroQuestionPolicy {
    pub never_ask: bool,
    pub candidate_approval_queue: String,
    pub candidate_approval_required: bool,
    pub clarification_gate_enabled: bool,
    pub clarification_gate_conflict_types: Vec<String>,
    pub question_text: String,
    pub max_per_task_tree: u32,
    pub default_action: String,
    pub never_ask_config_ref: String,
}

// ---- legacy candidate/disputed migration ----

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LegacyPolicyAudit {
    pub id: String,
    pub commitment_id: String,
    pub legacy_status: String,
    pub mapped_evidence_tier: MemoryEvidenceTier,
    pub mapped_governance: MemoryGovernance,
    pub mapped_validity: MemoryValidity,
    pub requires_user_confirmation: bool,
    pub audit_revision_count: u32,
    pub policy_version: String,
    pub migrated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LegacyPolicyMigrationReport {
    pub scanned: u32,
    pub migrated: u32,
    pub already_migrated: u32,
    pub by_status: BTreeMap<String, u32>,
    pub audits: Vec<LegacyPolicyAudit>,
}

/// One host-only entrypoint for the promotion/autonomy/clarification domain. The action union is
/// parsed and validated inside the Rust core; there is no generic execute-cmd string entry.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum MemoryPromotionRequest {
    RecordEvidence { input: PromotionEvidenceInput },
    ListEvidence {
        #[serde(default)]
        filter: PolicyEvidenceFilter,
    },
    GetPolicyState { memory_version_id: String },
    ListDecisions {
        #[serde(default)]
        filter: PolicyDecisionFilter,
    },
    ReportAutonomyState { input: AutonomyStateInput },
    GetAutonomyState {
        scope: ScopeRef,
        #[serde(default)]
        source: Option<String>,
    },
    ApplyAutonomyBudgetWindow { input: AutonomyBudgetWindowInput },
    /// Host-driven window feeder: Rust aggregates real settled credit trials in `scope` into the
    /// frozen R0 autonomy window, evaluates it and persists the resulting state atomically.
    FeedAutonomyWindow {
        scope: ScopeRef,
        #[serde(default)]
        source: Option<String>,
        #[serde(default)]
        window_key: Option<String>,
        #[serde(default)]
        rollback_rate: Option<f64>,
        #[serde(default)]
        calibration_drift: Option<f64>,
        #[serde(default)]
        freeze_factor: Option<f64>,
        #[serde(default)]
        frozen: Option<bool>,
        #[serde(default)]
        limit: Option<u32>,
    },
    ListAutonomyAudit {
        #[serde(default)]
        filter: AutonomyBudgetAuditFilter,
    },
    RequestClarificationGate { input: ClarificationGateRequest },
    RespondClarificationGate {
        id: String,
        input: ClarificationGateResponseInput,
    },
    ExpireClarificationGates,
    CloseClarificationGate { id: String },
    GetClarificationGate { id: String },
    ListClarificationGates {
        #[serde(default)]
        filter: ClarificationGateFilter,
    },
    GetZeroQuestionPolicy {
        #[serde(default)]
        never_ask: Option<bool>,
    },
    ListLegacyPolicyAudits {
        #[serde(default)]
        legacy_status: Option<String>,
    },
    MigrateLegacyPolicyState,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryPromotionResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<PromotionEvidenceRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence_result: Option<PromotionEvidenceResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence_list: Option<Vec<PromotionEvidenceRecord>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_state: Option<PolicyState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decisions: Option<Vec<PolicyDecision>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub autonomy_state: Option<AutonomyState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub autonomy_window: Option<AutonomyBudgetWindowApplyResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clarification_gate: Option<ClarificationGate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clarification_gates: Option<Vec<ClarificationGate>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clarification_request: Option<ClarificationGateRequestResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zero_question_policy: Option<ZeroQuestionPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy_report: Option<LegacyPolicyMigrationReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy_audits: Option<Vec<LegacyPolicyAudit>>,
}

impl MemoryPromotionResult {
    pub fn ok() -> Self {
        Self { ok: true, ..Self::default() }
    }
}
