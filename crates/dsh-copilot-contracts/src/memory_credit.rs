//! Recall receipt / memory use / attribution / credit / counterfactual posterior contracts.
//!
//! These DTOs are the wire contract for the Rust-owned recall-credit domain. Every write requires
//! real evidence (a recorded receipt, an observed use, a qualification input, or a replay run);
//! nothing here fabricates credit data.

use crate::core::ScopeRef;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const RECALL_POLICY_VERSION: &str = "memory-recall-policy/v1";
pub const RECALL_CREDIT_POLICY_VERSION: &str = "memory-credit-policy/v1";
pub const RECALL_CREDIT_GENERATOR_VERSION: &str = "dsh-copilot-memory/recall-credit-1";
pub const DEFAULT_MIN_INDEPENDENT_TRIALS: f64 = 3.0;
pub const DEFAULT_PROMOTION_CONFIDENCE_THRESHOLD: f64 = 0.6;
pub const DEFAULT_DEGRADATION_MISLED_LOWER_BOUND: f64 = 0.2;
pub const DEFAULT_POSTERIOR_LOWER_QUANTILE: f64 = 0.025;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecallSurface {
    AutoCard,
    MemorySearch,
    MemoryGet,
    MemoryReflect,
    Page,
    Observation,
    Skill,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallInjectedItemInput {
    pub logical_id: String,
    pub version_id: String,
    #[serde(default)]
    pub record_kind: Option<String>,
    #[serde(default)]
    pub rank: Option<u32>,
    #[serde(default)]
    pub score: Option<f64>,
    #[serde(default)]
    pub tokens: Option<u32>,
    #[serde(default)]
    pub region: Option<String>,
    #[serde(default)]
    pub rendered_chars: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallInjectedItem {
    pub logical_id: String,
    pub version_id: String,
    pub record_kind: Option<String>,
    pub rank: u32,
    pub score: Option<f64>,
    pub tokens: Option<u32>,
    pub region: Option<String>,
    pub rendered_chars: Option<u32>,
}

/// Adapter-level receipt context attached to one recall call. It is stripped by the TS adapter
/// before the core RecallRequest crosses the native boundary and passed separately to the recall use case.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallReceiptContext {
    pub surface: RecallSurface,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub turn: Option<i64>,
    #[serde(default)]
    pub step: Option<i64>,
    #[serde(default)]
    pub scope: Option<ScopeRef>,
    #[serde(default)]
    pub policy_version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallReceiptInput {
    pub surface: RecallSurface,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub turn: Option<i64>,
    #[serde(default)]
    pub step: Option<i64>,
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub query_hash: Option<String>,
    #[serde(default)]
    pub policy_version: Option<String>,
    pub injected: Vec<RecallInjectedItemInput>,
    #[serde(default)]
    pub rendered_chars: Option<u32>,
    #[serde(default)]
    pub budget_chars: Option<u32>,
    #[serde(default)]
    pub scope: Option<ScopeRef>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallReceipt {
    pub recall_event_id: String,
    pub scope: ScopeRef,
    pub task_id: Option<String>,
    pub session_id: Option<String>,
    pub turn: Option<i64>,
    pub step: Option<i64>,
    pub surface: RecallSurface,
    pub query_hash: Option<String>,
    pub policy_version: String,
    pub injected: Vec<RecallInjectedItem>,
    pub rendered_chars: u32,
    pub budget_chars: Option<u32>,
    pub created_at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallReceiptFilter {
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub turn: Option<i64>,
    #[serde(default)]
    pub surface: Option<RecallSurface>,
    #[serde(default)]
    pub scope: Option<ScopeRef>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallReceiptOutcomeSummary {
    pub attribution_id: String,
    pub outcome_ref: Option<String>,
    pub effect_label: RecallEffectLabel,
    pub effect_evidence: RecallEffectEvidenceLevel,
    pub content_truth: RecallContentTruth,
    pub cause: Option<RecallCause>,
    pub method: String,
    pub confidence: f64,
    pub cost_flag: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallReceiptItemView {
    pub logical_id: String,
    pub version_id: String,
    pub record_kind: Option<String>,
    pub rank: u32,
    pub score: Option<f64>,
    pub tokens: Option<u32>,
    pub region: Option<String>,
    pub rendered_chars: Option<u32>,
    pub read_expanded: bool,
    pub cited: bool,
    pub applied: bool,
    pub observed_use: RecallUseEvidence,
    pub why_selected: String,
    pub uses: Vec<MemoryUseRecord>,
    pub last_outcome: Option<RecallReceiptOutcomeSummary>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallReceiptExplanation {
    pub why_selected: String,
    pub version_refs: Vec<String>,
    pub read: Vec<String>,
    pub cited: Vec<String>,
    pub applied: Vec<String>,
    pub outcomes: Vec<RecallReceiptOutcomeSummary>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallReceiptView {
    pub recall_event_id: String,
    pub scope: ScopeRef,
    pub task_id: Option<String>,
    pub session_id: Option<String>,
    pub turn: Option<i64>,
    pub step: Option<i64>,
    pub surface: RecallSurface,
    pub query_hash: Option<String>,
    pub policy_version: String,
    pub injected: Vec<RecallInjectedItem>,
    pub rendered_chars: u32,
    pub budget_chars: Option<u32>,
    pub created_at: String,
    pub items: Vec<RecallReceiptItemView>,
    pub uses: Vec<MemoryUseRecord>,
    pub attributions: Vec<RecallAttribution>,
    pub explanation: RecallReceiptExplanation,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryUseKind {
    ReadExpanded,
    Cited,
    Applied,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemoryUseReporter {
    Tool,
    Host,
    Policy,
    Model,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecallUseEvidence {
    NoneObserved,
    ReadExpanded,
    Cited,
    Applied,
}

impl RecallUseEvidence {
    pub fn strength(self) -> u8 {
        match self {
            Self::NoneObserved => 0,
            Self::ReadExpanded => 1,
            Self::Cited => 2,
            Self::Applied => 3,
        }
    }
    pub fn from_kind(kind: MemoryUseKind) -> Self {
        match kind {
            MemoryUseKind::ReadExpanded => Self::ReadExpanded,
            MemoryUseKind::Cited => Self::Cited,
            MemoryUseKind::Applied => Self::Applied,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryUseInput {
    #[serde(default)]
    pub recall_event_id: Option<String>,
    #[serde(default)]
    pub logical_id: Option<String>,
    #[serde(default)]
    pub version_id: Option<String>,
    pub use_kind: MemoryUseKind,
    #[serde(default)]
    pub anchor_ref: Option<String>,
    #[serde(default)]
    pub reporter: Option<MemoryUseReporter>,
    #[serde(default)]
    pub confidence: Option<f64>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub turn: Option<i64>,
    #[serde(default)]
    pub step: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryUseRecord {
    pub id: String,
    pub recall_event_id: String,
    pub logical_id: String,
    pub version_id: String,
    pub task_id: Option<String>,
    pub session_id: Option<String>,
    pub turn: Option<i64>,
    pub step: Option<i64>,
    pub use_kind: MemoryUseKind,
    pub anchor_ref: Option<String>,
    pub reporter: MemoryUseReporter,
    pub confidence: f64,
    pub self_reported: bool,
    pub scope: ScopeRef,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryUseResult {
    pub recorded: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r#use: Option<MemoryUseRecord>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryUseFilter {
    #[serde(default)]
    pub recall_event_id: Option<String>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub turn: Option<i64>,
    #[serde(default)]
    pub logical_id: Option<String>,
    #[serde(default)]
    pub version_id: Option<String>,
    #[serde(default)]
    pub use_kind: Option<MemoryUseKind>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecallContentTruth {
    VerifiedTrue,
    VerifiedFalse,
    Contested,
    Unverified,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RecallEffectLabel {
    Supported,
    Misled,
    Neutral,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RecallEffectEvidenceLevel {
    None,
    Associational,
    Evidential,
    Interventional,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RecallEstimand {
    Inclusion,
    Matched,
    Use,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecallEffectDesign {
    None,
    Observational,
    HardVerification,
    Evidential,
    Randomized,
    PairedAblation,
    Counterfactual,
    Interventional,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecallCause {
    False,
    Outdated,
    Overgeneralized,
    Misapplied,
    ModelError,
    Environment,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RecallExecutionContext {
    Online,
    Offline,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecallVerificationSource {
    HardVerification,
    Judge,
    Soft,
    Observational,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallCredibleInterval {
    pub low: f64,
    pub high: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RecallCredibleIntervalInput {
    Pair([f64; 2]),
    Object {
        low: f64,
        high: f64,
        #[serde(default)]
        level: Option<f64>,
    },
}

impl RecallCredibleIntervalInput {
    pub fn bounds(&self) -> (f64, f64, Option<f64>) {
        match self {
            Self::Pair([low, high]) => (*low, *high, None),
            Self::Object { low, high, level } => (*low, *high, *level),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallEffectInput {
    #[serde(default)]
    pub estimand: Option<RecallEstimand>,
    #[serde(default)]
    pub design: Option<RecallEffectDesign>,
    #[serde(default)]
    pub estimate: Option<f64>,
    #[serde(default)]
    pub ci: Option<RecallCredibleIntervalInput>,
    #[serde(default)]
    pub delta: Option<f64>,
    #[serde(default)]
    pub mde: Option<f64>,
    #[serde(default)]
    pub power: Option<f64>,
    #[serde(default)]
    pub n: Option<f64>,
    #[serde(default, rename = "replayOK")]
    pub replay_ok: Option<bool>,
    #[serde(default, rename = "resetOK")]
    pub reset_ok: Option<bool>,
    #[serde(default)]
    pub replay_failures: Option<f64>,
    #[serde(default)]
    pub usage_coverage: Option<f64>,
    #[serde(default)]
    pub itt: Option<bool>,
    #[serde(default)]
    pub noncompliance: Option<f64>,
    #[serde(default)]
    pub instrument: Option<String>,
    #[serde(default)]
    pub exclusion_restriction: Option<bool>,
    #[serde(default)]
    pub randomized: Option<bool>,
    #[serde(default)]
    pub identified: Option<bool>,
    #[serde(default)]
    pub method: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallEffectEvidence {
    pub estimand: RecallEstimand,
    pub design: RecallEffectDesign,
    pub estimate: Option<f64>,
    pub ci: Option<RecallCredibleInterval>,
    pub delta: Option<f64>,
    pub mde: Option<f64>,
    pub power: Option<f64>,
    pub n: Option<f64>,
    #[serde(rename = "replayOK")]
    pub replay_ok: Option<bool>,
    #[serde(rename = "resetOK")]
    pub reset_ok: Option<bool>,
    pub replay_failures: Option<f64>,
    pub usage_coverage: Option<f64>,
    pub itt: Option<bool>,
    pub noncompliance: Option<f64>,
    pub instrument: Option<String>,
    pub exclusion_restriction: Option<bool>,
    pub randomized: Option<bool>,
    pub identified: bool,
    pub causal: bool,
    pub method: String,
    pub target_interpretation: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallVerificationInput {
    #[serde(default)]
    pub r#ref: Option<String>,
    pub passed: bool,
    #[serde(default)]
    pub independent: Option<bool>,
    #[serde(default)]
    pub source: Option<RecallVerificationSource>,
    #[serde(default)]
    pub outcome_ref: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallAttributionInput {
    pub recall_event_id: String,
    #[serde(default)]
    pub logical_id: Option<String>,
    #[serde(default)]
    pub version_id: Option<String>,
    #[serde(default)]
    pub content_truth: Option<RecallContentTruth>,
    #[serde(default)]
    pub effect: Option<RecallEffectInput>,
    #[serde(default)]
    pub verification: Option<RecallVerificationInput>,
    #[serde(default)]
    pub cause: Option<RecallCause>,
    #[serde(default)]
    pub cause_detail: Option<String>,
    #[serde(default)]
    pub independence_key: Option<String>,
    #[serde(default)]
    pub independence: Option<f64>,
    #[serde(default)]
    pub outcome_ref: Option<String>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub turn: Option<i64>,
    #[serde(default)]
    pub step: Option<i64>,
    #[serde(default)]
    pub execution_context: Option<RecallExecutionContext>,
    #[serde(default)]
    pub soft: Option<bool>,
    #[serde(default)]
    pub judge_only: Option<bool>,
    #[serde(default)]
    pub counterfactual_run_id: Option<String>,
    #[serde(default)]
    pub verification_refs: Option<Vec<String>>,
    #[serde(default)]
    pub outcome_class: Option<String>,
    #[serde(default)]
    pub method: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallUseSummary {
    pub use_evidence: RecallUseEvidence,
    pub observed_use: bool,
    pub use_refs: Vec<String>,
    pub anchors: Vec<String>,
    pub self_reported_only: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallCostFlag {
    pub cost_flag: bool,
    pub tokens: Option<u32>,
    pub exposed: bool,
    pub observed_use: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallAttribution {
    pub id: String,
    pub scope: ScopeRef,
    pub task_id: Option<String>,
    pub session_id: Option<String>,
    pub turn: Option<i64>,
    pub step: Option<i64>,
    pub recall_event_id: String,
    pub logical_id: String,
    pub version_id: String,
    pub exposure: bool,
    pub r#use: RecallUseSummary,
    pub content_truth: RecallContentTruth,
    pub effect: RecallEffectEvidence,
    pub effect_label: RecallEffectLabel,
    pub effect_evidence: RecallEffectEvidenceLevel,
    pub cause: Option<RecallCause>,
    pub memory_defect: bool,
    pub usage_issue: bool,
    pub credit_eligible: bool,
    pub high_confidence: bool,
    pub confidence: f64,
    pub weak_update: bool,
    pub soft_signal: Option<RecallEffectLabel>,
    pub cost_flag: RecallCostFlag,
    pub outcome_ref: Option<String>,
    pub independence_key: String,
    pub independence: f64,
    pub execution_context: RecallExecutionContext,
    pub counterfactual_run_id: Option<String>,
    pub verification_refs: Vec<String>,
    pub outcome_class: Option<String>,
    pub method: String,
    pub rationale: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallAttributionFilter {
    #[serde(default)]
    pub recall_event_id: Option<String>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub logical_id: Option<String>,
    #[serde(default)]
    pub memory_version_id: Option<String>,
    #[serde(default)]
    pub version_id: Option<String>,
    #[serde(default)]
    pub outcome_ref: Option<String>,
    #[serde(default)]
    pub effect_label: Option<RecallEffectLabel>,
    #[serde(default)]
    pub effect_evidence: Option<RecallEffectEvidenceLevel>,
    #[serde(default)]
    pub execution_context: Option<RecallExecutionContext>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MemoryCreditMethod {
    InterventionalTarget,
    InterventionalCoalition,
    UseAnchors,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryCreditSignal {
    Supported,
    MisledMemoryDefect,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallCreditSettlementInput {
    pub outcome_ref: String,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub turn: Option<i64>,
    #[serde(default)]
    pub outcome_class: Option<String>,
    #[serde(default)]
    pub hard_verified_success: Option<bool>,
    #[serde(default)]
    pub soft: Option<bool>,
    #[serde(default)]
    pub judge_only: Option<bool>,
    #[serde(default)]
    pub attribution_ids: Option<Vec<String>>,
    #[serde(default)]
    pub execution_context: Option<RecallExecutionContext>,
    #[serde(default)]
    pub shared_coalition_shares: Option<BTreeMap<String, f64>>,
    #[serde(default)]
    pub preregistered_coalition: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryCreditRecord {
    pub id: String,
    pub scope: ScopeRef,
    pub memory_version_id: String,
    pub logical_id: String,
    pub attribution_id: String,
    pub outcome_ref: String,
    pub task_id: Option<String>,
    pub signal: MemoryCreditSignal,
    pub polarity: i32,
    pub weight: f64,
    pub share: f64,
    pub independence: f64,
    pub credit: f64,
    pub attribution_evidence: RecallEffectEvidenceLevel,
    pub method: MemoryCreditMethod,
    pub cause: Option<RecallCause>,
    pub independence_key: String,
    pub shared_credit: bool,
    pub confidence_reduction: f64,
    pub context: RecallExecutionContext,
    pub rationale: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryCreditSkipped {
    pub logical_id: Option<String>,
    pub memory_version_id: Option<String>,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SkillCascadeEntry {
    pub skill_id: String,
    pub rule_logical_id: String,
    pub previous_lifecycle: String,
    pub lifecycle: String,
    pub reason: String,
    pub outbox_action: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryCreditSettlement {
    pub outcome_ref: String,
    pub y: i32,
    pub method: String,
    pub credits: Vec<MemoryCreditRecord>,
    pub skipped: Vec<MemoryCreditSkipped>,
    pub weak_only: bool,
    pub execution_context: RecallExecutionContext,
    pub idempotent: bool,
    #[serde(default)]
    pub skill_cascade: Vec<SkillCascadeEntry>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryCreditFilter {
    #[serde(default)]
    pub memory_version_id: Option<String>,
    #[serde(default)]
    pub logical_id: Option<String>,
    #[serde(default)]
    pub outcome_ref: Option<String>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub context: Option<RecallExecutionContext>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PosteriorClassification {
    Supported,
    MisledMemoryDefect,
    Neutral,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryTrialCounts {
    #[serde(default)]
    pub supported: u32,
    #[serde(default)]
    pub misled_memory_defect: u32,
    #[serde(default)]
    pub neutral: u32,
    #[serde(default)]
    pub unknown: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryValuePosteriorOptions {
    #[serde(default)]
    pub min_independent_trials_for_promotion: Option<f64>,
    #[serde(default)]
    pub promotion_confidence_threshold: Option<f64>,
    #[serde(default)]
    pub degradation_misled_lower_bound: Option<f64>,
    #[serde(default)]
    pub lower_quantile: Option<f64>,
    #[serde(default)]
    pub include_offline: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryTrialDetail {
    pub key: String,
    pub task_id: Option<String>,
    pub memory_version_id: String,
    pub independence_key: String,
    pub discount: f64,
    pub classification: PosteriorClassification,
    pub attribution_ids: Vec<String>,
    pub shared_credit: bool,
    pub weak: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryValuePosteriorThresholds {
    pub min_independent_trials_for_promotion: f64,
    pub promotion_confidence_threshold: f64,
    pub degradation_misled_lower_bound: f64,
    pub lower_quantile: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryValuePosterior {
    pub memory_version_id: String,
    pub counts: MemoryTrialCounts,
    pub weak_counts: MemoryTrialCounts,
    pub posterior_alpha: [f64; 4],
    pub memory_value: f64,
    pub confidence: f64,
    pub misled_mean: f64,
    pub misled_lower_bound: f64,
    pub trials: u32,
    pub weak_trials: u32,
    pub n_eff: f64,
    pub prior_only: bool,
    pub include_offline: bool,
    pub thresholds: MemoryValuePosteriorThresholds,
    pub promotion_eligible: bool,
    pub degradation_eligible: bool,
    pub established_eligible: bool,
    pub weak_update_only: bool,
    pub trials_detail: Vec<MemoryTrialDetail>,
    pub method: String,
    pub policy_version: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CounterfactualEffectEvidence {
    None,
    Associational,
    Evidential,
    Interventional,
    Observational,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CounterfactualCi {
    pub low: f64,
    pub high: f64,
    pub level: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CounterfactualRunInput {
    pub target_memory_version: String,
    pub task_id: String,
    #[serde(default)]
    pub checkpoint_ref: Option<String>,
    pub harness_version: String,
    pub policy_config_hash: String,
    pub model_version: String,
    pub seed: i64,
    pub replicates: u32,
    #[serde(rename = "resetOK")]
    pub reset_ok: bool,
    #[serde(default, rename = "replayOK")]
    pub replay_ok: Option<bool>,
    #[serde(default)]
    pub replay_failures: Option<u32>,
    pub temperature: f64,
    pub tool_sandbox: String,
    pub task_snapshot_hash: String,
    pub memory_snapshot_hash: String,
    #[serde(default)]
    pub outcome_diff: Option<f64>,
    #[serde(default)]
    pub ci: Option<RecallCredibleIntervalInput>,
    #[serde(default)]
    pub write_frozen: Option<bool>,
    #[serde(default)]
    pub estimand: Option<RecallEstimand>,
    #[serde(default)]
    pub design: Option<RecallEffectDesign>,
    #[serde(default)]
    pub effect_evidence: Option<CounterfactualEffectEvidence>,
    #[serde(default)]
    pub irreversible_actions: Option<u32>,
    #[serde(default)]
    pub replay_attempted: Option<bool>,
    #[serde(default)]
    pub snapshot_restored: Option<bool>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub scope: Option<ScopeRef>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CounterfactualRun {
    pub id: String,
    pub target_memory_version: String,
    pub task_id: String,
    pub checkpoint_ref: Option<String>,
    pub harness_version: String,
    pub policy_config_hash: String,
    pub model_version: String,
    pub seed: i64,
    pub replicates: u32,
    #[serde(rename = "resetOK")]
    pub reset_ok: bool,
    #[serde(rename = "replayOK")]
    pub replay_ok: bool,
    pub replay_failures: u32,
    pub temperature: f64,
    pub tool_sandbox: String,
    pub task_snapshot_hash: String,
    pub memory_snapshot_hash: String,
    pub outcome_diff: Option<f64>,
    pub ci: Option<CounterfactualCi>,
    pub write_frozen: bool,
    pub estimand: RecallEstimand,
    pub design: RecallEffectDesign,
    pub effect_evidence: CounterfactualEffectEvidence,
    pub causal: bool,
    pub online_use: String,
    pub irreversible_actions: u32,
    pub replay_attempted: bool,
    pub snapshot_restored: bool,
    pub status: String,
    pub scope: ScopeRef,
    pub created_at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CounterfactualRunFilter {
    #[serde(default)]
    pub target_memory_version: Option<String>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LinkedSkillRule {
    pub skill_id: String,
    pub rule_logical_id: String,
    pub rule_version_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum MemoryCreditRequest {
    RecordReceipt { input: RecallReceiptInput },
    GetReceipt { recall_event_id: String },
    ListReceipts {
        #[serde(default)]
        filter: RecallReceiptFilter,
    },
    RecordUse { input: MemoryUseInput },
    ListUses {
        #[serde(default)]
        filter: MemoryUseFilter,
    },
    RecordAttribution { input: RecallAttributionInput },
    ListAttributions {
        #[serde(default)]
        filter: RecallAttributionFilter,
    },
    RecordCounterfactualRun { input: CounterfactualRunInput },
    ListCounterfactualRuns {
        #[serde(default)]
        filter: CounterfactualRunFilter,
    },
    SettleOutcomeCredit { input: RecallCreditSettlementInput },
    ListCredits {
        #[serde(default)]
        filter: MemoryCreditFilter,
    },
    GetMemoryValuePosterior {
        memory_version_id: String,
        #[serde(default)]
        options: MemoryValuePosteriorOptions,
    },
    LinkSkillRule {
        skill_id: String,
        rule_logical_id: String,
        #[serde(default)]
        rule_version_id: Option<String>,
    },
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryCreditResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub receipt: Option<RecallReceipt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub receipts: Option<Vec<RecallReceipt>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub receipt_view: Option<RecallReceiptView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_result: Option<MemoryUseResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uses: Option<Vec<MemoryUseRecord>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attribution: Option<RecallAttribution>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attributions: Option<Vec<RecallAttribution>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub counterfactual_run: Option<CounterfactualRun>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub counterfactual_runs: Option<Vec<CounterfactualRun>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settlement: Option<MemoryCreditSettlement>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credits: Option<Vec<MemoryCreditRecord>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub posterior: Option<MemoryValuePosterior>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub linked_skill: Option<LinkedSkillRule>,
}

impl MemoryCreditResult {
    pub fn ok() -> Self {
        Self { ok: true, ..Self::default() }
    }
}
