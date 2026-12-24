//! Decision-model contracts: closed questions, normalized predictions, decision runs,
//! proper-score calibration state and explicit gating policy.
//!
//! The Rust memory core owns all validation, persistence, scoring and gate evaluation. The host
//! supplies model output only through the explicit MemoryDecisionModel port below.

use crate::core::{CallCtx, ScopeRef};
use crate::error::DomainErrorInfo;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub const DECISION_POLICY_VERSION: &str = "memory-decision-policy/v1";
pub const DEFAULT_DECISION_MAX_STATE_CHARS: usize = 32_000;
pub const DEFAULT_DECISION_MAX_QUESTIONS: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum DecisionQuestionType {
    #[default]
    Noul,
    Choice,
    Score,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DecisionScoreScale {
    Ordinal,
    Continuous,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DecisionSplit {
    Fit,
    Calibration,
    Heldout,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DecisionUse {
    Analysis,
    Display,
    Gate,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecisionRunOutcome {
    Success,
    Failure,
    Timeout,
    Skipped,
    Degraded,
    CacheHit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecisionRawCalibrated {
    Raw,
    Calibrated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecisionCalibrationStatus {
    Insufficient,
    Ready,
    Calibrated,
    Uncalibrated,
    Invalidated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecisionProperScoreName {
    Brier,
    LogLoss,
    OrdinalBrier,
    Crps,
    Mae,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionTokenUsage {
    #[serde(default)]
    pub input_tokens: Option<u64>,
    #[serde(default)]
    pub output_tokens: Option<u64>,
    #[serde(default)]
    pub total_tokens: Option<u64>,
}

impl Default for DecisionTokenUsage {
    fn default() -> Self {
        Self { input_tokens: None, output_tokens: None, total_tokens: None }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionInterval {
    pub low: f64,
    pub high: f64,
}

/// Normalized closed-space prediction. Abstain/unknown are first-class values; a missing
/// probability/choice/score is null and never fabricated as zero.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionPrediction {
    #[serde(rename = "type")]
    pub question_type: DecisionQuestionType,
    #[serde(default)]
    pub abstain: bool,
    #[serde(default)]
    pub unknown: bool,
    #[serde(default)]
    pub probability: Option<f64>,
    #[serde(default)]
    pub choice: Option<String>,
    #[serde(default)]
    pub probabilities: Option<BTreeMap<String, f64>>,
    #[serde(default)]
    pub score: Option<f64>,
    #[serde(default)]
    pub distribution: Option<Vec<f64>>,
    #[serde(default)]
    pub interval: Option<DecisionInterval>,
    #[serde(default)]
    pub confidence: Option<f64>,
}

impl DecisionPrediction {
    pub fn empty(question_type: DecisionQuestionType, abstain: bool, unknown: bool) -> Self {
        Self {
            question_type,
            abstain,
            unknown,
            probability: None,
            choice: None,
            probabilities: None,
            score: None,
            distribution: None,
            interval: None,
            confidence: None,
        }
    }
    pub fn is_abstain(&self) -> bool {
        self.abstain || self.unknown
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionQuestionSpec {
    #[serde(rename = "type")]
    pub question_type: DecisionQuestionType,
    #[serde(default)]
    pub instructions: Option<String>,
    #[serde(default)]
    pub criteria: Option<Vec<String>>,
    #[serde(default)]
    pub scale: Option<DecisionScoreScale>,
    #[serde(default)]
    pub allow_abstain: Option<bool>,
}

/// Adapter request for the pluggable MemoryDecisionModel port. It carries only the caller's
/// explicit state and closed question specs; credentials and transports stay in the host.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionModelRequest {
    #[serde(default)]
    pub kind: Option<DecisionQuestionType>,
    pub state: Value,
    pub questions: BTreeMap<String, DecisionQuestionSpec>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub budget_ms: Option<u64>,
    #[serde(default)]
    pub trace_id: Option<String>,
    #[serde(default)]
    pub scope_keys: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionModelResult {
    pub answers: BTreeMap<String, DecisionPrediction>,
    #[serde(default)]
    pub usage: DecisionTokenUsage,
    pub model: String,
    pub provider: String,
    #[serde(default)]
    pub latency_ms: u64,
    #[serde(default)]
    pub trace_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionFallbackAnswer {
    #[serde(default)]
    pub probability: Option<f64>,
    #[serde(default)]
    pub choice: Option<String>,
    #[serde(default)]
    pub score: Option<f64>,
    #[serde(default)]
    pub confidence: Option<f64>,
    #[serde(default)]
    pub interval: Option<DecisionInterval>,
    #[serde(default)]
    pub abstain: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionInput {
    pub question_key: String,
    #[serde(rename = "type")]
    pub question_type: DecisionQuestionType,
    pub state: Value,
    #[serde(default)]
    pub instructions: Option<String>,
    #[serde(default)]
    pub criteria: Option<Vec<String>>,
    #[serde(default)]
    pub scale: Option<DecisionScoreScale>,
    #[serde(default)]
    pub allow_abstain: Option<bool>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub generator: Option<String>,
    #[serde(default)]
    pub question_version: Option<String>,
    #[serde(default)]
    pub rubric_version: Option<String>,
    #[serde(default)]
    pub threshold: Option<f64>,
    #[serde(default)]
    pub scope: Option<ScopeRef>,
    #[serde(default)]
    pub scope_keys: Option<Vec<String>>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub turn: Option<i64>,
    #[serde(default)]
    pub recall_event_id: Option<String>,
    #[serde(default)]
    pub trace_id: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub intended_use: Option<DecisionUse>,
    #[serde(default)]
    pub fallback: Option<DecisionFallbackAnswer>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionRun {
    pub id: String,
    pub question_key: String,
    #[serde(rename = "type")]
    pub question_type: DecisionQuestionType,
    pub model: String,
    pub provider: Option<String>,
    pub generator: String,
    pub question_version: String,
    pub rubric_version: String,
    pub scope: ScopeRef,
    pub task_id: Option<String>,
    pub session_id: Option<String>,
    pub turn: Option<i64>,
    pub recall_event_id: Option<String>,
    pub trace_id: Option<String>,
    pub state_hash: String,
    pub input_hash: String,
    pub criteria: Vec<String>,
    pub scale: DecisionScoreScale,
    pub raw: Option<DecisionPrediction>,
    pub calibrated: Option<DecisionPrediction>,
    pub probability: Option<f64>,
    pub choice: Option<String>,
    pub score: Option<f64>,
    pub threshold: Option<f64>,
    pub abstain: bool,
    pub decision: Option<Value>,
    pub calibration_id: Option<String>,
    pub fallback_used: bool,
    pub fallback: Option<DecisionFallbackAnswer>,
    pub intended_use: DecisionUse,
    pub gate_eligible: bool,
    pub applied: bool,
    pub apply_reason: String,
    pub latency_ms: Option<u64>,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub total_tokens: Option<u64>,
    pub usage: DecisionTokenUsage,
    pub outcome: DecisionRunOutcome,
    pub error_code: Option<String>,
    pub cached: bool,
    pub observed: Option<Value>,
    pub observed_at: Option<String>,
    pub split: Option<DecisionSplit>,
    pub cluster_key: Option<String>,
    pub independence_key: Option<String>,
    pub independence_weight: f64,
    pub intervention_contaminated: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionResult {
    pub run: DecisionRun,
    pub decision: Option<Value>,
    pub advisory_decision: Option<Value>,
    pub effective_decision: Option<Value>,
    pub gate_eligible: bool,
    pub applied: bool,
    pub apply_reason: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionOutcomeInput {
    #[serde(default)]
    pub run_id: Option<String>,
    #[serde(default)]
    pub decision_run_id: Option<String>,
    pub observed: Value,
    #[serde(default)]
    pub split: Option<DecisionSplit>,
    #[serde(default)]
    pub cluster_key: Option<String>,
    #[serde(default)]
    pub independence_key: Option<String>,
    #[serde(default)]
    pub independence_weight: Option<f64>,
    #[serde(default)]
    pub intervention_contaminated: Option<bool>,
    #[serde(default)]
    pub observed_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionReliabilityBin {
    pub low: f64,
    pub high: f64,
    pub count: u32,
    pub mean_confidence: Option<f64>,
    pub observed_rate: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionClusterCI {
    pub low: f64,
    pub high: f64,
    pub level: f64,
    pub method: String,
    pub clusters: u32,
    pub bootstrap_samples: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionCalibrationPolicy {
    pub id: String,
    pub frozen: bool,
    pub required_split: DecisionSplit,
    pub min_samples: u32,
    pub min_tasks: u32,
    pub min_n_eff: f64,
    pub max_ece: f64,
    #[serde(default)]
    pub max_proper_score: Option<f64>,
    #[serde(default)]
    pub min_brier_skill_score: Option<f64>,
}

impl Default for DecisionCalibrationPolicy {
    fn default() -> Self {
        Self {
            id: "structural-r0-not-frozen".to_string(),
            frozen: false,
            required_split: DecisionSplit::Heldout,
            min_samples: 1_000_000,
            min_tasks: 1_000_000,
            min_n_eff: 1_000_000.0,
            max_ece: 0.0,
            max_proper_score: Some(0.0),
            min_brier_skill_score: Some(1.0),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionRunFilter {
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub question_key: Option<String>,
    #[serde(default, rename = "type")]
    pub question_type: Option<DecisionQuestionType>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub outcome: Option<DecisionRunOutcome>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CalibrationStateFilter {
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub generator: Option<String>,
    #[serde(default)]
    pub predicate: Option<String>,
    #[serde(default, rename = "type")]
    pub question_type: Option<DecisionQuestionType>,
    #[serde(default)]
    pub question_version: Option<String>,
    #[serde(default)]
    pub rubric_version: Option<String>,
    #[serde(default)]
    pub scope: Option<ScopeRef>,
    #[serde(default)]
    pub split: Option<DecisionSplit>,
    #[serde(default)]
    pub raw_calibrated: Option<DecisionRawCalibrated>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionCalibrationState {
    pub id: String,
    pub model: String,
    pub provider: Option<String>,
    pub generator: String,
    pub predicate: String,
    #[serde(rename = "type")]
    pub question_type: DecisionQuestionType,
    pub scope: ScopeRef,
    pub question_version: String,
    pub rubric_version: String,
    pub split: DecisionSplit,
    pub raw_calibrated: DecisionRawCalibrated,
    pub status: DecisionCalibrationStatus,
    pub n: u32,
    pub n_tasks: u32,
    pub n_eff: f64,
    pub independent_trials: u32,
    pub abstain_count: u32,
    pub estimator: Option<String>,
    pub proper_score: Option<DecisionProperScoreName>,
    pub proper_score_value: Option<f64>,
    pub base_rate: Option<f64>,
    pub brier: Option<f64>,
    pub brier_skill_score: Option<f64>,
    pub log_loss: Option<f64>,
    pub multiclass_brier: Option<f64>,
    pub mae: Option<f64>,
    pub rmse: Option<f64>,
    pub crps: Option<f64>,
    pub ordinal_brier: Option<f64>,
    pub interval_coverage: Option<f64>,
    pub ece: Option<f64>,
    pub reliability_bins: Vec<DecisionReliabilityBin>,
    pub ci: Option<DecisionClusterCI>,
    pub contaminated_excluded: u32,
    pub invalidated: bool,
    pub invalidation_reason: Option<String>,
    pub window_started_at: Option<String>,
    pub window_ended_at: Option<String>,
    pub gate_eligible: bool,
    pub gate_reason: String,
    pub created_at: String,
    pub updated_at: String,
}

/// Runtime gate for host-model decisions. Rust enforces every field; the host adapter only
/// forwards `decision_disabled`, `max_*_per_task` and `external_inference_allowed` from settings.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct DecisionRuntimePolicy {
    pub decision_disabled: bool,
    pub cache_enabled: bool,
    pub max_calls_per_task: Option<u32>,
    pub max_tokens_per_task: Option<u64>,
    pub external_inference_allowed: bool,
}

impl Default for DecisionRuntimePolicy {
    fn default() -> Self {
        Self { decision_disabled: false, cache_enabled: true, max_calls_per_task: None, max_tokens_per_task: None, external_inference_allowed: true }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum MemoryDecisionRequest {
    Judge { input: DecisionInput },
    GetRuntimePolicy,
    SetRuntimePolicy { policy: DecisionRuntimePolicy },
    GetRun { id: String },
    ListRuns {
        #[serde(default)]
        filter: DecisionRunFilter,
    },
    RecordOutcome { input: DecisionOutcomeInput },
    ListCalibration {
        #[serde(default)]
        filter: CalibrationStateFilter,
    },
    GetCalibration { filter: CalibrationStateFilter },
    RebuildCalibration,
    GetPolicy,
    SetPolicy { policy: DecisionCalibrationPolicy },
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryDecisionResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<DecisionResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<DecisionRun>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runs: Option<Vec<DecisionRun>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub calibration: Option<Vec<DecisionCalibrationState>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub calibration_state: Option<DecisionCalibrationState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy: Option<DecisionCalibrationPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_policy: Option<DecisionRuntimePolicy>,
}

impl MemoryDecisionResult {
    pub fn ok() -> Self {
        Self { ok: true, ..Self::default() }
    }
}

/// Explicit host model port. Rust decides when to call it and validates every answer; credentials
/// and network transports remain entirely inside the host adapter.
#[allow(async_fn_in_trait)]
pub trait MemoryDecisionModel {
    async fn judge(&self, request: DecisionModelRequest, ctx: CallCtx) -> Result<DecisionModelResult, DomainErrorInfo>;
}
