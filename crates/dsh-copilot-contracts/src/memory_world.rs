//! World model, entities, typed conflict adjudication and world experiment contracts.
//!
//! These DTOs are the wire contract for the Rust-owned world/entities domain. They mirror the
//! pre-Spec-67 semantics without restoring any TypeScript domain implementation: all rules,
//! persistence and evaluation live in `dsh-copilot-memory-core`.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

use crate::core::ScopeRef;
use crate::memory_evaluation::TaskOutcomeClass;
use crate::memory_promotion::PromotionEvidenceResult;
use crate::memory_verification::HostVerificationCommandTemplate;

pub const WORLD_POLICY_VERSION: &str = "memory-world-model-policy/v1";
pub const WORLD_GENERATOR_VERSION: &str = "dsh-copilot-memory/world-model-1";
pub const ENTITY_POLICY_VERSION: &str = "memory-entities/v1";
pub const ENTITY_GENERATOR_VERSION: &str = "dsh-copilot-memory/entities-1";
pub const CONFLICT_POLICY_VERSION: &str = "memory-conflict-policy/v1";
pub const WORLD_EXPERIMENT_POLICY_VERSION: &str = "memory-world-experiment/v1";

// ---------------------------------------------------------------------------
// World rules
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorldRuleKind { Factual, Procedural }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorldRuleStatus { Hypothesis, Candidate, Verified, Active, Retired, Refuted, Superseded }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldRule {
    pub id: String,
    pub logical_id: String,
    pub revision: u32,
    pub supersedes_id: Option<String>,
    pub superseded_by_id: Option<String>,
    pub scope: ScopeRef,
    pub task_id: Option<String>,
    pub rule_kind: WorldRuleKind,
    pub content: String,
    pub condition: Option<String>,
    pub trigger: Option<String>,
    pub action: Option<String>,
    pub expected_effect: Option<String>,
    pub validation: Option<String>,
    pub status: WorldRuleStatus,
    pub confidence: Option<f64>,
    pub valid_from: Option<String>,
    pub valid_to: Option<String>,
    pub expires_at: Option<String>,
    pub evidence_refs: Vec<String>,
    pub verification_run_ids: Vec<String>,
    pub reason: Option<String>,
    pub record_kind: String,
    pub authority_class: String,
    pub policy_version: String,
    pub generator_version: String,
    pub sensitivity: String,
    pub retention_policy: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldRuleInput {
    #[serde(default)]
    pub scope: Option<ScopeRef>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub rule_kind: Option<WorldRuleKind>,
    pub content: String,
    #[serde(default)]
    pub condition: Option<String>,
    #[serde(default)]
    pub trigger: Option<String>,
    #[serde(default)]
    pub action: Option<String>,
    #[serde(default)]
    pub expected_effect: Option<String>,
    #[serde(default)]
    pub validation: Option<String>,
    #[serde(default)]
    pub confidence: Option<f64>,
    #[serde(default)]
    pub valid_from: Option<String>,
    #[serde(default)]
    pub valid_to: Option<String>,
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub evidence_refs: Vec<String>,
    #[serde(default)]
    pub verification_run_ids: Vec<String>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub status: Option<WorldRuleStatus>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldRuleRevisionInput {
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub rule_kind: Option<WorldRuleKind>,
    #[serde(default)]
    pub condition: Option<String>,
    #[serde(default)]
    pub trigger: Option<String>,
    #[serde(default)]
    pub action: Option<String>,
    #[serde(default)]
    pub expected_effect: Option<String>,
    #[serde(default)]
    pub validation: Option<String>,
    #[serde(default)]
    pub confidence: Option<f64>,
    #[serde(default)]
    pub valid_from: Option<String>,
    #[serde(default)]
    pub valid_to: Option<String>,
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub evidence_refs: Option<Vec<String>>,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldRuleVerificationInput {
    pub passed: bool,
    #[serde(default)]
    pub verification_run_ids: Vec<String>,
    #[serde(default)]
    pub evidence_refs: Vec<String>,
    #[serde(default)]
    pub confidence: Option<f64>,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldRuleTransitionInput {
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub evidence_refs: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldRuleListFilter {
    #[serde(default)]
    pub scope: Option<ScopeRef>,
    #[serde(default)]
    pub status: Option<WorldRuleStatus>,
    #[serde(default)]
    pub rule_kind: Option<WorldRuleKind>,
    #[serde(default)]
    pub logical_id: Option<String>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub include_history: bool,
    #[serde(default)]
    pub limit: Option<u32>,
}

// ---------------------------------------------------------------------------
// World predictions and calibration
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorldPredictionMode { Prediction, Counterfactual }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorldPredictionStatus { Open, ObservedTrue, ObservedFalse, Expired, Unscorable }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorldPredictionOutcome { ObservedTrue, ObservedFalse, Expired, Unscorable }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorldCalibrationSplit { Fit, Calibration, Heldout }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldPredictionInput {
    #[serde(default)]
    pub scope: Option<ScopeRef>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub mode: Option<WorldPredictionMode>,
    pub statement: String,
    pub raw_probability: f64,
    #[serde(default)]
    pub calibrated_probability: Option<f64>,
    pub resolution_rule: String,
    pub resolver: String,
    #[serde(default)]
    pub resolver_ref: Option<String>,
    pub deadline: String,
    #[serde(default)]
    pub validation: Option<String>,
    #[serde(default)]
    pub question_key: Option<String>,
    #[serde(default)]
    pub question_version: Option<String>,
    #[serde(default)]
    pub model_version: Option<String>,
    #[serde(default)]
    pub rule_refs: Vec<String>,
    #[serde(default)]
    pub hypothesis_refs: Vec<String>,
    #[serde(default)]
    pub state_refs: Vec<String>,
    #[serde(default)]
    pub evidence_refs: Vec<String>,
    #[serde(default)]
    pub independence_key: Option<String>,
    #[serde(default)]
    pub calibration_split: Option<WorldCalibrationSplit>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldPrediction {
    pub id: String,
    pub scope: ScopeRef,
    pub task_id: Option<String>,
    pub session_id: Option<String>,
    pub mode: WorldPredictionMode,
    pub statement: String,
    pub raw_probability: f64,
    pub calibrated_probability: Option<f64>,
    pub resolution_rule: String,
    pub resolver: String,
    pub resolver_ref: Option<String>,
    pub deadline: String,
    pub validation: Option<String>,
    pub question_key: String,
    pub question_version: String,
    pub model_version: String,
    pub rule_refs: Vec<String>,
    pub hypothesis_refs: Vec<String>,
    pub state_refs: Vec<String>,
    pub evidence_refs: Vec<String>,
    pub independence_key: Option<String>,
    pub calibration_split: WorldCalibrationSplit,
    pub status: WorldPredictionStatus,
    pub outcome: Option<WorldPredictionOutcome>,
    pub observed_true: Option<bool>,
    pub brier: Option<f64>,
    pub raw_brier: Option<f64>,
    pub observed_at: Option<String>,
    pub settled_at: Option<String>,
    pub outcome_ref: Option<String>,
    pub verification_run_id: Option<String>,
    pub intervention_contaminated: bool,
    pub contaminated_reason: Option<String>,
    pub record_kind: String,
    pub authority_class: String,
    pub active: bool,
    pub is_fact: bool,
    pub is_instruction: bool,
    pub policy_version: String,
    pub generator_version: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldPredictionSettlement {
    pub observed_true: bool,
    #[serde(default)]
    pub observed_at: Option<String>,
    #[serde(default)]
    pub outcome_ref: Option<String>,
    #[serde(default)]
    pub verification_run_id: Option<String>,
    #[serde(default)]
    pub intervention_contaminated: Option<bool>,
    #[serde(default)]
    pub contaminated_reason: Option<String>,
    #[serde(default)]
    pub via: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldPredictionContaminationInput {
    #[serde(default)]
    pub intervention_contaminated: Option<bool>,
    #[serde(default)]
    pub contaminated_reason: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldPredictionListFilter {
    #[serde(default)]
    pub scope: Option<ScopeRef>,
    #[serde(default)]
    pub status: Option<WorldPredictionStatus>,
    #[serde(default)]
    pub mode: Option<WorldPredictionMode>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub question_key: Option<String>,
    #[serde(default)]
    pub question_version: Option<String>,
    #[serde(default)]
    pub model_version: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldPredictionProcessOptions {
    #[serde(default)]
    pub limit: Option<u32>,
    /// Auto-settle open predictions whose resolver matches this recorded verification run.
    #[serde(default)]
    pub verification_run_id: Option<String>,
    /// Auto-settle open predictions whose resolver matches this recorded task outcome.
    #[serde(default)]
    pub task_outcome_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldPredictionProcessReport {
    pub expired: Vec<WorldPrediction>,
    pub settled: Vec<WorldPrediction>,
    pub unscorable: Vec<WorldPrediction>,
    pub skipped: Vec<String>,
    /// Trigger refs of automatic prediction reflections scheduled by this pass.
    #[serde(default)]
    pub reflections_scheduled: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldReliabilityBin {
    pub low: f64,
    pub high: f64,
    pub n: u32,
    pub mean_probability: Option<f64>,
    pub observed_rate: Option<f64>,
    pub abs_gap: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldCalibrationInterval {
    pub low: f64,
    pub high: f64,
    pub level: f64,
    pub method: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldCalibrationState {
    pub id: String,
    pub question_key: String,
    pub question_version: String,
    pub model_version: String,
    pub scope: ScopeRef,
    pub status: String,
    pub n: u32,
    pub n_tasks: u32,
    pub n_eff: f64,
    pub supported: u32,
    pub refuted: u32,
    pub brier: Option<f64>,
    pub raw_brier: Option<f64>,
    pub shrunk_brier: Option<f64>,
    pub shrink_weight: Option<f64>,
    pub base_rate: Option<f64>,
    pub base_rate_brier: Option<f64>,
    pub brier_skill_score: Option<f64>,
    pub proper_score: String,
    pub proper_score_value: Option<f64>,
    pub ece: Option<f64>,
    pub reliability_bins: Vec<WorldReliabilityBin>,
    pub ci: Option<WorldCalibrationInterval>,
    pub coverage: f64,
    pub contaminated_excluded: u32,
    pub invalidated: bool,
    pub invalidation_reason: Option<String>,
    pub min_samples: u32,
    pub min_tasks: u32,
    pub min_n_eff: f64,
    pub max_ece: f64,
    pub min_brier_skill: f64,
    pub gate_eligible: bool,
    pub gate_reason: String,
    pub derived: bool,
    pub policy_version: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldCalibrationFilter {
    #[serde(default)]
    pub question_key: Option<String>,
    #[serde(default)]
    pub question_version: Option<String>,
    #[serde(default)]
    pub model_version: Option<String>,
    #[serde(default)]
    pub scope: Option<ScopeRef>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub gate_eligible: Option<bool>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldInjectionQuota {
    pub scope: ScopeRef,
    pub source: String,
    pub autonomy_scale: f64,
    pub effective_autonomy_scale: f64,
    pub suspended: bool,
    pub max_predictions: u32,
    pub quota: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldPredictionExclusion {
    pub prediction_id: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldPredictionSelection {
    pub predictions: Vec<WorldPrediction>,
    pub candidates: u32,
    pub relevant: u32,
    pub qualified: u32,
    pub quota: WorldInjectionQuota,
    pub excluded: Vec<WorldPredictionExclusion>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldPredictionSelectionOptions {
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub source: Option<String>,
    /// When present, predictions already injected into this session on an earlier turn are
    /// excluded (persistent cross-turn injection dedup owned by Rust).
    #[serde(default)]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldStateCardItem {
    pub page_id: String,
    pub name: String,
    pub question: Option<String>,
    pub scope: ScopeRef,
    pub content: String,
    pub as_of: Option<String>,
    pub stale: bool,
    pub stale_reason: Option<String>,
    pub version: u32,
    pub derived: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldStateCard {
    pub generated_at: String,
    pub as_of: Option<String>,
    pub stale: bool,
    pub unknown: bool,
    pub items: Vec<WorldStateCardItem>,
    pub unknowns: Vec<String>,
    pub derived: bool,
    pub evidence: bool,
    pub notice: String,
    pub policy_version: String,
    pub generator_version: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldStateCardOptions {
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryMetaEntry {
    pub id: String,
    pub kind: String,
    pub scope: ScopeRef,
    pub key: String,
    pub label: String,
    pub n: u32,
    pub n_eff: f64,
    pub reliability: Option<f64>,
    pub calibrated: bool,
    pub calibration_status: Option<String>,
    pub brier: Option<f64>,
    pub ece: Option<f64>,
    pub drift: Option<f64>,
    pub status: String,
    pub details: Value,
    pub derived: bool,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldMetaFilter {
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub scope: Option<ScopeRef>,
    #[serde(default)]
    pub key: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldExperimentSignalValue {
    pub uncertainty: f64,
    pub value: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldExperimentSignal {
    pub hypothesis_ref: String,
    pub kind: String,
    pub scope: ScopeRef,
    pub uncertainty: f64,
    pub value: f64,
    pub score: f64,
    pub reason: String,
    pub signal: WorldExperimentSignalValue,
    pub derived: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldExperimentSignalOptions {
    #[serde(default)]
    pub limit: Option<u32>,
}

// ---------------------------------------------------------------------------
// Entities
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryEntity {
    pub id: String,
    pub scope: ScopeRef,
    pub canonical_name: String,
    pub entity_type: String,
    pub language: String,
    pub aliases: Vec<String>,
    pub evidence_ids: Vec<String>,
    pub mention_count: u32,
    pub merged_into_entity_id: Option<String>,
    pub merged_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntityUpsertInput {
    #[serde(default)]
    pub scope: Option<ScopeRef>,
    #[serde(default)]
    pub task_id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub entity_type: Option<String>,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub evidence_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntityListFilter {
    #[serde(default)]
    pub scope: Option<ScopeRef>,
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub include_merged: Option<bool>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntityLinkFilter {
    #[serde(default)]
    pub memory_id: Option<String>,
    #[serde(default)]
    pub entity_id: Option<String>,
    #[serde(default)]
    pub memory_kind: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntityMergeInput {
    pub target_id: String,
    pub source_id: String,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntityMergeResult {
    pub entity: MemoryEntity,
    pub source: MemoryEntity,
    pub action: String,
    pub changed: bool,
    pub audit_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryEntityLink {
    pub id: String,
    pub entity_id: String,
    pub memory_kind: String,
    pub memory_id: String,
    pub memory_version_id: Option<String>,
    pub mention_text: Option<String>,
    pub evidence_id: Option<String>,
    pub created_at: String,
}

// ---------------------------------------------------------------------------
// Typed conflict adjudication
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConflictType { Normative, Factual, Procedural, Temporal, Value }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConflictRelation { Contradicts, Extends, Support, Independent, Supersedes, Overlaps }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictOutcome { Winner, Disputed, Tie, Coexist, NoConflict }

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConflictClaimInput {
    pub r#ref: String,
    pub claim: String,
    #[serde(default)]
    pub authority_class: Option<String>,
    #[serde(default)]
    pub source_trust: Option<String>,
    #[serde(default)]
    pub evidence_refs: Vec<String>,
    #[serde(default)]
    pub covering_primary: Option<bool>,
    #[serde(default)]
    pub coverage: Option<f64>,
    #[serde(default)]
    pub independent_keys: Vec<String>,
    #[serde(default)]
    pub occurred_at: Option<String>,
    #[serde(default)]
    pub asserted_at: Option<String>,
    #[serde(default)]
    pub system_time: Option<String>,
    #[serde(default)]
    pub valid_from: Option<String>,
    #[serde(default)]
    pub valid_to: Option<String>,
    #[serde(default)]
    pub conditions: Vec<String>,
    #[serde(default)]
    pub verified: Option<bool>,
    #[serde(default)]
    pub trusted: Option<bool>,
    #[serde(default)]
    pub explicit_priority: Option<f64>,
    #[serde(default)]
    pub user_explicit: Option<bool>,
    #[serde(default)]
    pub is_new: Option<bool>,
    #[serde(default)]
    pub subject: Option<String>,
    #[serde(default)]
    pub attribute: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldExperimentBudget {
    #[serde(default = "default_budget_runs")]
    pub max_runs: u32,
    #[serde(default)]
    pub max_tokens: Option<u64>,
    #[serde(default)]
    pub max_duration_ms: Option<u64>,
}

fn default_budget_runs() -> u32 { 1 }

impl Default for WorldExperimentBudget {
    fn default() -> Self {
        Self { max_runs: default_budget_runs(), max_tokens: None, max_duration_ms: None }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConflictAdjudicationInput {
    pub r#type: ConflictType,
    pub scope: ScopeRef,
    #[serde(default)]
    pub task_id: Option<String>,
    pub claims: Vec<ConflictClaimInput>,
    #[serde(default)]
    pub relation: Option<ConflictRelation>,
    #[serde(default)]
    pub evidence_refs: Vec<String>,
    #[serde(default)]
    pub experiment_ref: Option<String>,
    #[serde(default)]
    pub create_experiment: Option<bool>,
    #[serde(default)]
    pub allowed_command_id: Option<String>,
    #[serde(default)]
    pub discriminating_test: Option<String>,
    #[serde(default)]
    pub expected_if_true: Option<String>,
    #[serde(default)]
    pub expected_if_false: Option<String>,
    #[serde(default)]
    pub budget: Option<WorldExperimentBudget>,
    #[serde(default)]
    pub apply: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConflictCriterion {
    pub dimension: String,
    pub left: String,
    pub right: String,
    pub result: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConflictPriorValidity {
    pub valid_from: Option<String>,
    pub valid_to: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConflictClosedValidTo {
    pub r#ref: String,
    pub from: Option<String>,
    pub to: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConflictResolution {
    pub rule: String,
    pub winner_ref: Option<String>,
    pub loser_ref: Option<String>,
    pub retained_refs: Vec<String>,
    pub closed_valid_to: Option<ConflictClosedValidTo>,
    pub reason: String,
    pub criteria: Vec<ConflictCriterion>,
    pub blocks_high_impact: bool,
    pub model_invocable_blocked: bool,
    pub asserted_at: Option<String>,
    pub system_time: Option<String>,
    pub retroactive: Option<bool>,
    pub prior_validity: BTreeMap<String, ConflictPriorValidity>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConflictCase {
    pub id: String,
    pub scope: ScopeRef,
    pub task_id: Option<String>,
    pub r#type: ConflictType,
    pub claim_refs: Vec<String>,
    pub evidence_refs: Vec<String>,
    pub authority_classes: Vec<String>,
    pub relation: ConflictRelation,
    pub outcome: ConflictOutcome,
    pub policy_version: String,
    pub resolution: ConflictResolution,
    pub residual_risk: String,
    pub experiment_ref: Option<String>,
    pub created_by: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConflictEvaluation {
    pub r#type: ConflictType,
    pub outcome: ConflictOutcome,
    pub relation: ConflictRelation,
    pub resolution: ConflictResolution,
    pub residual_risk: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConflictPolicyEntry {
    pub precedence: Vec<String>,
    pub unresolved: String,
    pub linear_score: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConflictPolicyTable {
    pub policy_version: String,
    pub types: BTreeMap<String, ConflictPolicyEntry>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldExperiment {
    pub id: String,
    pub scope: ScopeRef,
    pub task_id: Option<String>,
    pub hypothesis_refs: Vec<String>,
    pub discriminating_test: String,
    pub allowed_command_id: String,
    pub expected_if_true: Option<String>,
    pub expected_if_false: Option<String>,
    pub budget: WorldExperimentBudget,
    pub runs_used: u32,
    pub tokens_used: Option<u64>,
    pub status: String,
    pub verification_run_ids: Vec<String>,
    pub result: Option<Value>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldExperimentInput {
    pub scope: ScopeRef,
    #[serde(default)]
    pub task_id: Option<String>,
    pub hypothesis_refs: Vec<String>,
    pub discriminating_test: String,
    pub allowed_command_id: String,
    #[serde(default)]
    pub expected_if_true: Option<String>,
    #[serde(default)]
    pub expected_if_false: Option<String>,
    #[serde(default)]
    pub budget: Option<WorldExperimentBudget>,
    #[serde(default)]
    pub signal: Option<WorldExperimentSignalValue>,
}

/// Outcome of one attempt to run an experiment through a host-registered verification command.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldExperimentRunResult {
    pub experiment: WorldExperiment,
    pub executed: bool,
    #[serde(default)]
    pub reason: Option<String>,
    pub outcome_class: TaskOutcomeClass,
    #[serde(default)]
    pub run_id: Option<String>,
    #[serde(default)]
    pub passed: Option<bool>,
    /// Promotion evidence written back for the experiment's hypothesis refs (only real memory
    /// commitments with the same scope are evidence targets).
    #[serde(default)]
    pub verification_evidence: Vec<PromotionEvidenceResult>,
}

/// Input for running one experiment. The host supplies the current registered verification
/// command templates; Rust never stores or invents argv, and only the experiment's own
/// allowedCommandId can be selected.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldExperimentRunInput {
    pub id: String,
    #[serde(default)]
    pub commands: Vec<HostVerificationCommandTemplate>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldExperimentListFilter {
    #[serde(default)]
    pub scope: Option<ScopeRef>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConflictAdjudicationResult {
    pub conflict_case: ConflictCase,
    pub adjudication: ConflictEvaluation,
    pub decisions: Vec<Value>,
    pub experiment: Option<WorldExperiment>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConflictCaseListFilter {
    #[serde(default)]
    pub scope: Option<ScopeRef>,
    #[serde(default)]
    pub r#type: Option<ConflictType>,
    #[serde(default)]
    pub outcome: Option<ConflictOutcome>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

// ---------------------------------------------------------------------------
// Requests / results
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum MemoryWorldRequest {
    CreateRule { input: WorldRuleInput },
    GetRule { id: String },
    ListRules { #[serde(default)] filter: WorldRuleListFilter },
    SubmitRule { id: String },
    VerifyRule { id: String, input: WorldRuleVerificationInput },
    ActivateRule { id: String },
    RetireRule { id: String, #[serde(default)] input: WorldRuleTransitionInput },
    RefuteRule { id: String, #[serde(default)] input: WorldRuleTransitionInput },
    ReviseRule { id: String, input: WorldRuleRevisionInput },

    RegisterPrediction { input: WorldPredictionInput },
    GetPrediction { id: String },
    ListPredictions { #[serde(default)] filter: WorldPredictionListFilter },
    SettlePrediction { id: String, input: WorldPredictionSettlement },
    MarkPredictionContaminated { id: String, input: WorldPredictionContaminationInput },
    ProcessPredictions { #[serde(default)] options: WorldPredictionProcessOptions },
    RebuildCalibration,
    ListCalibration { #[serde(default)] filter: WorldCalibrationFilter },
    GetCalibration { filter: WorldCalibrationFilter },
    SelectInjectable { #[serde(default)] options: WorldPredictionSelectionOptions },
    StateCard { #[serde(default)] options: WorldStateCardOptions },
    RebuildMeta,
    ListMeta { #[serde(default)] filter: WorldMetaFilter },
    ExperimentSignals { #[serde(default)] options: WorldExperimentSignalOptions },

    UpsertEntity { input: EntityUpsertInput },
    GetEntity { reference: String },
    ListEntities { #[serde(default)] filter: EntityListFilter },
    MergeEntities { input: EntityMergeInput },
    SplitEntity { entity_id: String, #[serde(default)] reason: Option<String> },
    ListEntityLinks { #[serde(default)] filter: EntityLinkFilter },

    AdjudicateConflict { input: ConflictAdjudicationInput },
    ListConflicts { #[serde(default)] filter: ConflictCaseListFilter },
    GetConflict { id: String },
    ConflictPolicyTable,

    CreateExperiment { input: WorldExperimentInput },
    GetExperiment { id: String },
    ListExperiments { #[serde(default)] filter: WorldExperimentListFilter },
}

/// One result envelope for the whole world/entities domain. Only the fields relevant to the
/// requested action are populated (all others are omitted). This keeps the native boundary a single
/// versioned JSON DTO while still giving TypeScript a typed view of every result kind.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryWorldResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule: Option<WorldRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rules: Option<Vec<WorldRule>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prediction: Option<WorldPrediction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub predictions: Option<Vec<WorldPrediction>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub process: Option<WorldPredictionProcessReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub calibration: Option<Vec<WorldCalibrationState>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub calibration_state: Option<WorldCalibrationState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selection: Option<WorldPredictionSelection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_card: Option<WorldStateCard>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<Vec<MemoryMetaEntry>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signals: Option<Vec<WorldExperimentSignal>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entity: Option<MemoryEntity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entities: Option<Vec<MemoryEntity>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge: Option<EntityMergeResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub links: Option<Vec<MemoryEntityLink>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conflict: Option<ConflictAdjudicationResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conflicts: Option<Vec<ConflictCase>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conflict_policy: Option<ConflictPolicyTable>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub experiment: Option<WorldExperiment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub experiments: Option<Vec<WorldExperiment>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reflections_scheduled: Option<Vec<String>>,
}
