//! Evaluation domain contracts (Spec #67 C-01 follow-up): goal specs, interval progress,
//! trajectory scoring, durable eval jobs, inference cost accounting and strategy assessments.
//! All math and persistence rules live in the Rust memory core; TypeScript only forwards DTOs.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

use crate::core::ScopeRef;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GoalAuthority { UserExplicit, VerifierDerived, Inferred }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GoalSpecStatus { Proposed, Active, Replaced }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GoalSpecActor { User, Host, Agent, System }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GoalCriterionKind { CommandExit, TestPass, FileState, Assertion, Rubric }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CriterionSeverity { Minor, Required, Safety }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GoalCriterion {
    pub id: String,
    pub weight: f64,
    pub kind: GoalCriterionKind,
    pub check: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub severity: Option<CriterionSeverity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safety: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checker_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub test_snapshot: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub threshold: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rubric_version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GoalHypothesis {
    pub id: String,
    pub prior: f64,
    pub criterion_id: String,
    pub predicted_pass: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub likelihood_match: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub likelihood_mismatch: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GoalUtilityPreregistration {
    pub lambda_cost: f64,
    pub lambda_harm: f64,
    pub cost_budget_tokens: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harm_unit: Option<String>,
    pub compensable: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct GoalEvaluationPlan {
    pub alpha_family: Option<f64>,
    pub alpha_schedule: Option<Vec<f64>>,
    pub epsilon_floor: Option<f64>,
    pub stalled_coverage_threshold: Option<f64>,
    pub horizon: Option<u32>,
    pub hypotheses: Option<Vec<GoalHypothesis>>,
    pub initial_observations: Option<Vec<CriterionObservation>>,
    pub assessor_version: Option<String>,
    pub rubric_version: Option<String>,
    pub utility: Option<GoalUtilityPreregistration>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GoalSpecInput {
    pub task_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_tree_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<ScopeRef>,
    pub statement: String,
    #[serde(default)]
    pub criteria: Vec<GoalCriterion>,
    #[serde(default)]
    pub constraints: Vec<String>,
    #[serde(default)]
    pub source_refs: Vec<String>,
    pub goal_authority: GoalAuthority,
    #[serde(default)]
    pub inferred: bool,
    #[serde(default)]
    pub inferred_fields: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<GoalSpecStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor: Option<GoalSpecActor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checker_version: Option<String>,
    #[serde(default)]
    pub plan: GoalEvaluationPlan,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_from_seq: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GoalSpec {
    pub id: String,
    pub task_id: String,
    pub task_tree_id: Option<String>,
    pub scope: ScopeRef,
    pub version: u32,
    pub statement: String,
    pub criteria: Vec<GoalCriterion>,
    pub constraints: Vec<String>,
    pub source_refs: Vec<String>,
    pub goal_authority: GoalAuthority,
    pub inferred: bool,
    pub inferred_fields: Vec<String>,
    pub status: GoalSpecStatus,
    pub checker_version: String,
    pub plan: GoalEvaluationPlan,
    pub supersedes_id: Option<String>,
    pub effective_from_seq: Option<i64>,
    pub hard_gate_eligible: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CriterionObservationStatus { Pass, Fail, Unknown }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CriterionReplicateDetail {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<CriterionObservationStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub score: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub low: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub high: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub measured: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CriterionReplicate { Number(f64), Detail(CriterionReplicateDetail) }

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct CriterionObservation {
    pub id: String,
    pub status: Option<CriterionObservationStatus>,
    pub score: Option<f64>,
    pub low: Option<f64>,
    pub high: Option<f64>,
    pub measured: Option<bool>,
    pub replicates: Option<Vec<CriterionReplicate>>,
    pub evidence_refs: Vec<String>,
    pub method: Option<String>,
    pub assessor_version: Option<String>,
    pub rubric_version: Option<String>,
    pub checker_version: Option<String>,
    pub confidence: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CriterionScoreStatus { Pass, Fail, Unknown, Measured }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CriterionScore {
    pub id: String,
    pub low: f64,
    pub high: f64,
    pub measured: bool,
    pub passed: Option<bool>,
    pub status: CriterionScoreStatus,
    pub evidence_refs: Vec<String>,
    pub method: Option<String>,
    pub replicates: Option<Vec<f64>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProgressKind { Initial, AfterStep, Terminal }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProgressStatus { Known, Partial, Unknown }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProgressState {
    pub id: String,
    pub batch_id: String,
    pub task_id: String,
    pub goal_spec_id: Option<String>,
    pub goal_spec_version: Option<u32>,
    pub session_id: Option<String>,
    pub turn: Option<i64>,
    pub step_ordinal: i64,
    pub kind: ProgressKind,
    pub at_seq: Option<i64>,
    pub p_low: Option<f64>,
    pub p_high: Option<f64>,
    pub coverage: f64,
    pub point: Option<f64>,
    pub status: ProgressStatus,
    pub criterion_scores: Vec<CriterionScore>,
    pub evidence_refs: Vec<String>,
    pub source_hash: Option<String>,
    pub assessor_version: String,
    pub rubric_version: String,
    pub checker_version: Option<String>,
    pub method: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskOutcomeClass { VerifiedSuccess, CompletedUnverified, Failed, Cancelled, Corrected, Timeout }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskOutcome {
    pub id: String,
    pub batch_id: String,
    pub task_id: String,
    pub session_id: Option<String>,
    pub turn: Option<i64>,
    pub outcome_class: TaskOutcomeClass,
    pub stop_reason: Option<String>,
    pub verification_run_ids: Vec<String>,
    pub summary: Option<String>,
    pub ended_at: Option<String>,
    pub scope: ScopeRef,
    pub created_at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct TokenUsage {
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub total_tokens: Option<u64>,
    pub source: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct HarmObservation {
    pub present: bool,
    pub observed: Option<f64>,
    pub irreversible: bool,
    pub refs: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OutcomeVector {
    #[serde(rename = "Y_T")]
    pub y_t: Option<f64>,
    #[serde(rename = "C")]
    pub c: Option<u64>,
    #[serde(rename = "H")]
    pub h: Option<f64>,
    pub cost_norm: Option<f64>,
    pub tokens: TokenUsage,
    pub harm: HarmObservation,
    pub compensable: Option<bool>,
    pub harm_unit: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CriterionMetStatus { Met, Unmet, Unknown }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CriterionMet {
    pub id: String,
    pub status: CriterionMetStatus,
    pub passed: Option<bool>,
    pub low: f64,
    pub high: f64,
    pub covered: bool,
    pub required: bool,
    pub weight: f64,
    pub evidence_refs: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HardGateSummary {
    pub eligible: bool,
    pub passed: Option<bool>,
    pub vetoed: bool,
    pub reasons: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TrajectoryStatus { Complete, Partial, Unknown }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TrajectoryAssessment {
    pub id: String,
    pub batch_id: String,
    pub task_id: String,
    pub goal_spec_id: Option<String>,
    pub goal_spec_version: Option<u32>,
    pub session_id: Option<String>,
    pub turn: Option<i64>,
    pub end_seq: Option<i64>,
    pub terminal_outcome: String,
    pub outcome_class: TaskOutcomeClass,
    pub criteria_met: Vec<CriterionMet>,
    pub progress_ratio: Option<f64>,
    pub progress_ratio_reason: Option<String>,
    pub utility: Option<f64>,
    pub outcome_vector: OutcomeVector,
    pub tokens: TokenUsage,
    pub harm: HarmObservation,
    pub safety_veto: bool,
    pub hard_gate: HardGateSummary,
    pub steps: u32,
    pub valid_steps: u32,
    pub wall_ms: Option<i64>,
    pub method: String,
    pub status: TrajectoryStatus,
    pub assessor_version: String,
    pub rubric_version: String,
    pub checker_version: Option<String>,
    pub source_hash: String,
    pub evidence_refs: Vec<String>,
    pub idempotency_key: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EvaluationRunStatus { Scheduled, Attempted, Completed, Failed, Timeout, Excluded, BudgetSkipped, Skipped, Degraded }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvaluationRun {
    pub id: String,
    pub job_id: Option<String>,
    pub batch_id: Option<String>,
    pub task_id: Option<String>,
    pub session_id: Option<String>,
    pub turn: Option<i64>,
    pub kind: String,
    pub attempt: u32,
    pub input_hash: Option<String>,
    pub prompt_version: Option<String>,
    pub rubric_version: Option<String>,
    pub model: Option<String>,
    pub provider: Option<String>,
    pub usage: TokenUsage,
    pub status: EvaluationRunStatus,
    pub outcome: Option<String>,
    pub error_code: Option<String>,
    pub latency_ms: Option<i64>,
    pub scope: ScopeRef,
    pub created_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EvalJobStatus { Pending, Leased, Completed, Failed, Timeout, BudgetSkipped }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvalJobInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_key: Option<String>,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_attempts: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_attempt_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvalJob {
    pub id: String,
    pub job_key: String,
    pub kind: String,
    pub task_id: Option<String>,
    pub session_id: Option<String>,
    pub turn: Option<i64>,
    pub priority: i64,
    pub input_hash: Option<String>,
    pub payload: Value,
    pub status: EvalJobStatus,
    pub attempts: u32,
    pub max_attempts: u32,
    pub next_attempt_at: Option<String>,
    pub lease_until: Option<String>,
    /// Owner that received the current lease; cleared when the lease is released or recovered.
    #[serde(default)]
    pub lease_owner: Option<String>,
    /// Fencing token returned by claim-eval-job; complete/fail must present the same owner + token.
    #[serde(default)]
    pub lease_token: Option<String>,
    pub budget_tokens: Option<u64>,
    pub used_tokens: u64,
    pub estimated_tokens: Option<u64>,
    pub error_code: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct EvalJobFilter {
    pub task_id: Option<String>,
    pub session_id: Option<String>,
    pub kind: Option<String>,
    pub status: Option<Vec<EvalJobStatus>>,
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvalJobRunReport {
    pub processed: u32,
    pub completed: u32,
    pub failed: u32,
    pub timeout: u32,
    pub budget_skipped: u32,
    pub retried: u32,
    pub skipped: u32,
    pub jobs: Vec<EvalJob>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InferenceCostPurpose { Extraction, Consolidation, SkillDraft, Evaluation, Reflection, DecisionModel, Embedding, Rerank, Other }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InferenceCostOutcome { Success, Failure, Timeout, Skipped, Degraded }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InferenceCostInput {
    pub purpose: InferenceCostPurpose,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<f64>,
    pub outcome: InferenceCostOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recall_event_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InferenceCostRecord {
    pub id: String,
    pub purpose: InferenceCostPurpose,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub input_tokens: Option<i64>,
    pub output_tokens: Option<i64>,
    pub total_tokens: Option<i64>,
    pub latency_ms: Option<i64>,
    pub outcome: InferenceCostOutcome,
    pub error_code: Option<String>,
    pub task_id: Option<String>,
    pub session_id: Option<String>,
    pub turn: Option<i64>,
    pub recall_event_id: Option<String>,
    pub trace_id: Option<String>,
    pub job_id: Option<String>,
    pub scope: ScopeRef,
    pub created_at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct InferenceCostFilter {
    pub task_id: Option<String>,
    pub session_id: Option<String>,
    pub purpose: Option<InferenceCostPurpose>,
    pub outcome: Option<InferenceCostOutcome>,
    pub job_id: Option<String>,
    pub trace_id: Option<String>,
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct InferenceCostBucket {
    pub rows: u64,
    pub successes: u64,
    pub failures: u64,
    pub timeouts: u64,
    pub skipped: u64,
    pub degraded: u64,
    pub known_token_rows: u64,
    pub unknown_token_rows: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InferenceCostSummary {
    pub total_rows: u64,
    pub by_purpose: BTreeMap<String, InferenceCostBucket>,
    pub by_outcome: BTreeMap<String, InferenceCostBucket>,
    pub total_tokens: u64,
    pub unknown_token_rows: u64,
    pub unknown_usage_rows: u64,
    pub known_token_rows: u64,
    pub failed_or_skipped_rows: u64,
    pub success_rows: u64,
    pub failure_rows: u64,
    pub timeout_rows: u64,
    pub skipped_rows: u64,
    pub degraded_rows: u64,
    pub sum_by_purpose_rows: u64,
    pub sum_by_purpose_tokens: u64,
    pub mutually_exclusive: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum StrategyEstimator {
    #[serde(rename = "online-progress")] OnlineProgress,
    #[serde(rename = "MC")] MonteCarlo,
    #[serde(rename = "TD")] Td,
    #[serde(rename = "GAE")] Gae,
    #[serde(rename = "PAV")] Pav,
    #[serde(rename = "MemQ")] MemQ,
    #[serde(rename = "Shapley")] Shapley,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StrategyStatus { Estimated, Observed, Unknown, InsufficientSample, Invalid }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StrategyScope { Local, Global }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StrategyCredibleInterval { pub low: f64, pub high: f64, pub level: f64 }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StrategyCalibration {
    pub proper_score: Option<f64>,
    pub method: Option<String>,
    pub note: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StrategyAssessment {
    pub id: String,
    pub batch_id: Option<String>,
    pub task_id: String,
    pub plan_ref: Option<String>,
    pub scope: StrategyScope,
    pub estimator: StrategyEstimator,
    pub baseline: String,
    pub horizon: Option<i64>,
    pub n: Option<i64>,
    pub se: Option<f64>,
    pub ci: Option<StrategyCredibleInterval>,
    pub identifiability: String,
    pub status: StrategyStatus,
    pub predicted: Value,
    pub observed: Value,
    pub utility: Option<f64>,
    pub strategy_value: Option<f64>,
    pub state_value: Option<f64>,
    pub advantage: Option<f64>,
    pub calibration: Option<StrategyCalibration>,
    pub method: String,
    pub rationale: Option<String>,
    pub causal_claim: bool,
    pub evidence_refs: Vec<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct StrategyCritic {
    pub reliable: bool,
    pub values: Option<Vec<f64>>,
    pub prover_values: Option<Vec<f64>>,
    pub deterministic: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StrategyAssessmentInput {
    pub task_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<StrategyScope>,
    pub estimator: StrategyEstimator,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub horizon: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub predicted: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence_refs: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub utility: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub strategy_value: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_value: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub calibration: Option<StrategyCalibration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub returns: Option<Vec<f64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rewards: Option<Vec<f64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gamma: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lambda: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub critic: Option<StrategyCritic>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_value: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bootstrap_value: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub depths: Option<Vec<f64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exposure_rewards: Option<Vec<f64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub players: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coalition_values: Option<BTreeMap<String, f64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preregistered: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offline: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rationale: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProgressInput {
    pub task_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal_spec_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_ordinal: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<ProgressKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at_seq: Option<i64>,
    #[serde(default)]
    pub observations: Vec<CriterionObservation>,
    #[serde(default)]
    pub evidence_refs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assessor_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rubric_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvaluateTaskInput {
    pub task_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal_spec_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<i64>,
    #[serde(default)]
    pub terminal_outcome: String,
    pub outcome_class: TaskOutcomeClass,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_seq: Option<i64>,
    #[serde(default)]
    pub observations: Vec<CriterionObservation>,
    #[serde(default)]
    pub tokens: TokenUsage,
    #[serde(default)]
    pub harm: HarmObservation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wall_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assessor_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rubric_version: Option<String>,
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvaluateTaskResult {
    pub batch_id: String,
    pub created: bool,
    pub trajectory: TrajectoryAssessment,
    pub outcome: TaskOutcome,
    pub progress_state: Option<ProgressState>,
    pub strategy_assessment: Option<StrategyAssessment>,
    pub evaluation_run: Option<EvaluationRun>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct EvaluationRunFilter {
    pub task_id: Option<String>,
    pub job_id: Option<String>,
    pub batch_id: Option<String>,
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskEvaluation {
    pub task_id: String,
    pub goal_spec: Option<GoalSpec>,
    pub goal_specs: Vec<GoalSpec>,
    pub outcome_class: Option<TaskOutcomeClass>,
    pub outcome: Option<TaskOutcome>,
    pub progress_states: Vec<ProgressState>,
    pub trajectory_assessment: Option<TrajectoryAssessment>,
    pub trajectory_assessments: Vec<TrajectoryAssessment>,
    pub strategy_assessments: Vec<StrategyAssessment>,
    pub evaluation_runs: Vec<EvaluationRun>,
    pub eval_jobs: Vec<EvalJob>,
}


/// One trajectory step assessment. Rust persists the full row in `step_assessments`; the caller
/// supplies only observed deltas/coverage evidence, never a reusable verdict.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StepAssessmentInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub batch_id: String,
    pub task_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal_spec_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal_spec_version: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default)]
    pub turn: i64,
    pub step_ordinal: i64,
    pub first_seq: i64,
    pub last_seq: i64,
    pub closure: String,
    pub source_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_state_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_state_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delta_low: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delta_high: Option<f64>,
    pub direction: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub epsilon: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub se_pair: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub se_pair_n: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alpha: Option<f64>,
    pub coverage: f64,
    pub before_coverage: f64,
    pub after_coverage: f64,
    #[serde(default)]
    pub required_regression: serde_json::Value,
    #[serde(default)]
    pub regression: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub info_gain: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub info_gain_method: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub horizon: Option<i64>,
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub predicted_delta: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub surprise: Option<f64>,
    #[serde(default)]
    pub method_change: bool,
    #[serde(default)]
    pub tamper_flag: bool,
    #[serde(default)]
    pub tampered_artifacts: Vec<String>,
    #[serde(default = "default_evaluation_basis")]
    pub evaluation_basis: String,
    #[serde(default = "default_step_included")]
    pub included: bool,
    #[serde(default)]
    pub evidence_refs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<serde_json::Value>,
    pub assessor_version: String,
    pub rubric_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checker_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
}

fn default_evaluation_basis() -> String { "live".to_string() }
fn default_step_included() -> bool { true }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StepAssessment {
    pub id: String,
    pub batch_id: String,
    pub task_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal_spec_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal_spec_version: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub turn: i64,
    pub step_ordinal: i64,
    pub first_seq: i64,
    pub last_seq: i64,
    pub closure: String,
    pub source_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_state_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_state_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delta_low: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delta_high: Option<f64>,
    pub direction: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub epsilon: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub se_pair: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub se_pair_n: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alpha: Option<f64>,
    pub coverage: f64,
    pub before_coverage: f64,
    pub after_coverage: f64,
    pub required_regression: serde_json::Value,
    pub regression: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub info_gain: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub info_gain_method: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub horizon: Option<i64>,
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub predicted_delta: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub surprise: Option<f64>,
    pub method_change: bool,
    pub tamper_flag: bool,
    pub tampered_artifacts: Vec<String>,
    pub evaluation_basis: String,
    pub included: bool,
    pub evidence_refs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<serde_json::Value>,
    pub assessor_version: String,
    pub rubric_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checker_version: Option<String>,
    pub created_at: String,
    pub idempotency_key: String,
}


/// Explicit host evaluator-model port request: Rust hands a goal's criteria plus any already
/// observed criterion readings to the host model and expects back structured observations.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvaluatorModelRequest {
    pub task_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal_spec_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal_spec_version: Option<u32>,
    pub criteria: Vec<GoalCriterion>,
    #[serde(default)]
    pub observations: Vec<CriterionObservation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub statement: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvaluatorModelResult {
    pub observations: Vec<CriterionObservation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<TokenUsage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rationale: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum MemoryEvaluationRequest {
    CreateGoalSpec { input: GoalSpecInput },
    ActivateGoalSpec { id: String },
    GetGoalSpec { id: String },
    ListGoalSpecs { #[serde(default, skip_serializing_if = "Option::is_none")] task_id: Option<String> },
    RecordProgress { input: ProgressInput },
    ListProgress { #[serde(default, skip_serializing_if = "Option::is_none")] task_id: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] batch_id: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] limit: Option<u32> },
    EvaluateTask { input: EvaluateTaskInput },
    GetTaskEvaluation { task_id: String },
    ListEvaluationRuns { #[serde(default)] filter: EvaluationRunFilter },
    EnqueueEvalJob { input: EvalJobInput },
    GetEvalJob { id_or_key: String },
    ListEvalJobs { #[serde(default)] filter: EvalJobFilter },
    ClaimEvalJob { worker_id: String, #[serde(default, skip_serializing_if = "Option::is_none")] lease_ms: Option<u32>, #[serde(default, skip_serializing_if = "Option::is_none")] kind: Option<String> },
    CompleteEvalJob { id: String, worker_id: String, #[serde(default)] lease_token: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] result: Option<Value> },
    FailEvalJob { id: String, worker_id: String, #[serde(default)] lease_token: Option<String>, error_code: String, #[serde(default, skip_serializing_if = "Option::is_none")] retryable: Option<bool>, #[serde(default, skip_serializing_if = "Option::is_none")] retry_after_ms: Option<u64> },
    RecoverEvalJobs,
    RunEvalJobs { worker_id: String, #[serde(default, skip_serializing_if = "Option::is_none")] max_jobs: Option<u32>, #[serde(default, skip_serializing_if = "Option::is_none")] lease_ms: Option<u32>, #[serde(default, skip_serializing_if = "Option::is_none")] kind: Option<String> },
    RecordInferenceCost { input: InferenceCostInput },
    ListInferenceCosts { #[serde(default)] filter: InferenceCostFilter },
    InferenceCostSummary { #[serde(default)] filter: InferenceCostFilter },
    RecordStrategyAssessment { input: StrategyAssessmentInput },
    ListStrategyAssessments { #[serde(default, skip_serializing_if = "Option::is_none")] task_id: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] limit: Option<u32> },
    RecordStepAssessment { input: StepAssessmentInput },
    ListStepAssessments { task_id: String, #[serde(default, skip_serializing_if = "Option::is_none")] batch_id: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] limit: Option<u32> },
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct MemoryEvaluationResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub goal_spec: Option<GoalSpec>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub goal_specs: Option<Vec<GoalSpec>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress_state: Option<ProgressState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress_states: Option<Vec<ProgressState>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trajectory: Option<TrajectoryAssessment>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outcome: Option<TaskOutcome>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub strategy: Option<StrategyAssessment>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub strategies: Option<Vec<StrategyAssessment>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evaluation_run: Option<EvaluationRun>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evaluation_runs: Option<Vec<EvaluationRun>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evaluation: Option<TaskEvaluation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub job: Option<EvalJob>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jobs: Option<Vec<EvalJob>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_report: Option<EvalJobRunReport>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost: Option<InferenceCostRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub costs: Option<Vec<InferenceCostRecord>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost_summary: Option<InferenceCostSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recovered: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evaluate: Option<EvaluateTaskResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_assessment: Option<StepAssessment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_assessments: Option<Vec<StepAssessment>>,
}
