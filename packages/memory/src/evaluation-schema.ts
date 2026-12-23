/** Schema v10 additive DDL for the evaluation shadow line (new tables only; no recall/promotion tables). */
export const EVALUATION_SCHEMA_V10_SQL = `
CREATE TABLE IF NOT EXISTS goal_specs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  task_tree_id TEXT,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  statement TEXT NOT NULL,
  criteria_json TEXT NOT NULL,
  constraints_json TEXT NOT NULL,
  source_refs_json TEXT NOT NULL,
  goal_authority TEXT NOT NULL,
  inferred_fields_json TEXT NOT NULL,
  inferred INTEGER NOT NULL DEFAULT 0,
  checker_version TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  effective_from_seq INTEGER,
  supersedes_id TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_goal_specs_task ON goal_specs(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_goal_specs_scope ON goal_specs(scope_type, scope_id);
CREATE INDEX IF NOT EXISTS idx_goal_specs_status ON goal_specs(task_id, status);

CREATE TABLE IF NOT EXISTS progress_states (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  goal_spec_id TEXT,
  goal_spec_version INTEGER,
  session_id TEXT,
  turn INTEGER,
  step_ordinal INTEGER NOT NULL,
  kind TEXT NOT NULL,
  at_seq INTEGER,
  p_low REAL,
  p_high REAL,
  coverage REAL NOT NULL,
  point REAL,
  status TEXT NOT NULL,
  criterion_scores_json TEXT NOT NULL,
  evidence_refs_json TEXT NOT NULL,
  source_hash TEXT,
  assessor_version TEXT NOT NULL,
  rubric_version TEXT NOT NULL,
  checker_version TEXT,
  method TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_progress_states_task ON progress_states(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_progress_states_scope ON progress_states(goal_spec_id, turn);

CREATE TABLE IF NOT EXISTS step_assessments (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  goal_spec_id TEXT,
  goal_spec_version INTEGER,
  session_id TEXT,
  turn INTEGER NOT NULL,
  step_ordinal INTEGER NOT NULL,
  first_seq INTEGER NOT NULL,
  last_seq INTEGER NOT NULL,
  closure TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  before_state_id TEXT,
  after_state_id TEXT,
  delta_low REAL,
  delta_high REAL,
  direction TEXT NOT NULL,
  epsilon REAL,
  se_pair REAL,
  se_pair_n INTEGER,
  alpha REAL,
  coverage REAL NOT NULL,
  before_coverage REAL NOT NULL,
  after_coverage REAL NOT NULL,
  required_regression_json TEXT NOT NULL,
  regression_json TEXT NOT NULL,
  info_gain REAL,
  info_gain_method TEXT,
  horizon INTEGER,
  method TEXT NOT NULL,
  confidence REAL,
  predicted_delta REAL,
  surprise REAL,
  method_change INTEGER NOT NULL DEFAULT 0,
  tamper_flag INTEGER NOT NULL DEFAULT 0,
  tampered_artifacts_json TEXT NOT NULL,
  evaluation_basis TEXT NOT NULL,
  included INTEGER NOT NULL,
  evidence_refs_json TEXT NOT NULL,
  cost_json TEXT,
  assessor_version TEXT NOT NULL,
  rubric_version TEXT NOT NULL,
  checker_version TEXT,
  created_at TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_step_assessments_task ON step_assessments(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_step_assessments_batch ON step_assessments(batch_id, step_ordinal);

CREATE TABLE IF NOT EXISTS trajectory_assessments (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL UNIQUE,
  task_id TEXT NOT NULL,
  goal_spec_id TEXT,
  goal_spec_version INTEGER,
  session_id TEXT,
  turn INTEGER NOT NULL,
  end_seq INTEGER,
  terminal_outcome TEXT NOT NULL,
  outcome_class TEXT NOT NULL,
  criteria_met_json TEXT NOT NULL,
  progress_ratio REAL,
  progress_ratio_reason TEXT,
  utility REAL,
  outcome_vector_json TEXT NOT NULL,
  tokens_json TEXT NOT NULL,
  harm_json TEXT NOT NULL,
  safety_veto INTEGER NOT NULL DEFAULT 0,
  hard_gate_json TEXT NOT NULL,
  steps INTEGER NOT NULL,
  valid_steps INTEGER NOT NULL,
  wall_ms INTEGER,
  method TEXT NOT NULL,
  status TEXT NOT NULL,
  assessor_version TEXT NOT NULL,
  rubric_version TEXT NOT NULL,
  checker_version TEXT,
  source_hash TEXT NOT NULL,
  evidence_refs_json TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_trajectory_assessments_task ON trajectory_assessments(task_id, created_at);

CREATE TABLE IF NOT EXISTS task_outcomes (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  session_id TEXT,
  turn INTEGER,
  outcome_class TEXT NOT NULL,
  stop_reason TEXT,
  verification_run_ids_json TEXT NOT NULL,
  summary TEXT,
  ended_at TEXT,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_outcomes_task ON task_outcomes(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_task_outcomes_scope ON task_outcomes(scope_type, scope_id);

CREATE TABLE IF NOT EXISTS strategy_assessments (
  id TEXT PRIMARY KEY,
  batch_id TEXT,
  task_id TEXT NOT NULL,
  plan_ref TEXT,
  assessment_scope TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  estimator TEXT NOT NULL,
  baseline TEXT NOT NULL,
  horizon INTEGER,
  n INTEGER,
  se REAL,
  ci_low REAL,
  ci_high REAL,
  ci_level REAL,
  identifiability TEXT NOT NULL,
  status TEXT NOT NULL,
  predicted_json TEXT,
  observed_json TEXT,
  utility REAL,
  strategy_value REAL,
  state_value REAL,
  advantage REAL,
  calibration_json TEXT,
  method TEXT NOT NULL,
  rationale TEXT,
  causal_claim INTEGER NOT NULL DEFAULT 0,
  evidence_refs_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_strategy_assessments_task ON strategy_assessments(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_strategy_assessments_batch ON strategy_assessments(batch_id);

CREATE TABLE IF NOT EXISTS evaluation_runs (
  id TEXT PRIMARY KEY,
  job_id TEXT,
  batch_id TEXT,
  task_id TEXT,
  session_id TEXT,
  turn INTEGER,
  kind TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  input_hash TEXT,
  prompt_version TEXT,
  rubric_version TEXT,
  model TEXT,
  provider TEXT,
  usage_json TEXT NOT NULL,
  status TEXT NOT NULL,
  outcome TEXT,
  error_code TEXT,
  latency_ms INTEGER,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_evaluation_runs_task ON evaluation_runs(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_evaluation_runs_job ON evaluation_runs(job_id);

CREATE TABLE IF NOT EXISTS eval_jobs (
  id TEXT PRIMARY KEY,
  job_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  task_id TEXT,
  session_id TEXT,
  turn INTEGER,
  priority INTEGER NOT NULL DEFAULT 0,
  input_hash TEXT,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_attempt_at TEXT,
  lease_until TEXT,
  budget_tokens INTEGER,
  used_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_tokens INTEGER,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_eval_jobs_due ON eval_jobs(status, next_attempt_at, priority);
CREATE INDEX IF NOT EXISTS idx_eval_jobs_task ON eval_jobs(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_eval_jobs_lease ON eval_jobs(status, lease_until);

CREATE TABLE IF NOT EXISTS inference_costs (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,
  model TEXT,
  provider TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  total_tokens INTEGER,
  latency_ms INTEGER,
  outcome TEXT NOT NULL,
  error_code TEXT,
  task_id TEXT,
  session_id TEXT,
  turn INTEGER,
  recall_event_id TEXT,
  trace_id TEXT,
  job_id TEXT,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inference_costs_task ON inference_costs(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_inference_costs_purpose ON inference_costs(purpose, created_at);
CREATE INDEX IF NOT EXISTS idx_inference_costs_job ON inference_costs(job_id);
`;
