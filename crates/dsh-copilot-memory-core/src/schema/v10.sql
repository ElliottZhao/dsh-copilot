
CREATE TABLE IF NOT EXISTS legacy_record_bridge (
  commitment_id TEXT PRIMARY KEY,
  logical_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  sensitivity TEXT NOT NULL DEFAULT 'normal',
  retention_policy TEXT NOT NULL DEFAULT 'state'
);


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


      CREATE TABLE IF NOT EXISTS memory_records (
        logical_id TEXT PRIMARY KEY,
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        latest_version_id TEXT NOT NULL,
        version_count INTEGER NOT NULL DEFAULT 1,
        sensitivity TEXT NOT NULL DEFAULT 'normal',
        retention_status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_records_scope ON memory_records(scope_type, scope_id, updated_at);
      CREATE TABLE IF NOT EXISTS memory_record_versions (
        version_id TEXT PRIMARY KEY,
        logical_id TEXT NOT NULL REFERENCES memory_records(logical_id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        record_kind TEXT,
        memory_type TEXT NOT NULL,
        claim TEXT NOT NULL,
        context_json TEXT NOT NULL,
        applicability_json TEXT NOT NULL,
        evidence_refs_json TEXT NOT NULL,
        verification_refs_json TEXT NOT NULL,
        outcome_refs_json TEXT NOT NULL,
        confidence_interval_json TEXT NOT NULL,
        provenance_json TEXT NOT NULL,
        episode_ref TEXT,
        goal_spec_ref TEXT,
        authority_class TEXT NOT NULL,
        epistemic_status TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        normative_priority REAL NOT NULL DEFAULT 0,
        evidence_tier TEXT NOT NULL,
        governance TEXT NOT NULL DEFAULT 'active',
        validity TEXT NOT NULL DEFAULT 'current',
        sensitivity TEXT NOT NULL DEFAULT 'normal',
        language TEXT NOT NULL DEFAULT 'und',
        retention_policy TEXT NOT NULL DEFAULT 'evidence-30d',
        retention_status TEXT NOT NULL DEFAULT 'active',
        expires_at TEXT,
        source_evidence_expires_at TEXT,
        content_hash TEXT NOT NULL,
        redaction_state TEXT NOT NULL DEFAULT 'none',
        created_at TEXT NOT NULL,
        UNIQUE(logical_id, version),
        UNIQUE(logical_id, version_id)
      );
      CREATE INDEX IF NOT EXISTS idx_memory_record_versions_logical ON memory_record_versions(logical_id, version);
      CREATE INDEX IF NOT EXISTS idx_memory_record_versions_scope ON memory_record_versions(scope_type, scope_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_memory_record_versions_retention ON memory_record_versions(retention_status, expires_at);
      CREATE TABLE IF NOT EXISTS memory_task_states (
        id TEXT PRIMARY KEY,
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        task_key TEXT NOT NULL,
        task_id TEXT,
        session_id TEXT,
        status TEXT NOT NULL,
        statement TEXT NOT NULL,
        task_goal TEXT,
        next_step TEXT,
        blockers_json TEXT NOT NULL DEFAULT '[]',
        source_refs_json TEXT NOT NULL DEFAULT '[]',
        sensitivity TEXT NOT NULL DEFAULT 'normal',
        retention_policy TEXT NOT NULL DEFAULT 'session',
        retention_status TEXT NOT NULL DEFAULT 'active',
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(scope_type, scope_id, task_key)
      );
      CREATE INDEX IF NOT EXISTS idx_memory_task_states_scope ON memory_task_states(scope_type, scope_id, updated_at);
      CREATE INDEX IF NOT EXISTS idx_memory_task_states_expiry ON memory_task_states(expires_at);
      CREATE TABLE IF NOT EXISTS memory_record_privacy_audit (
        id TEXT PRIMARY KEY,
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        event TEXT NOT NULL,
        category TEXT NOT NULL,
        field_paths_json TEXT NOT NULL,
        match_count INTEGER NOT NULL DEFAULT 0,
        policy_version TEXT NOT NULL,
        record_ref TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_record_privacy_audit_scope ON memory_record_privacy_audit(scope_type, scope_id, created_at);
      CREATE TABLE IF NOT EXISTS memory_record_deletion_audit (
        id TEXT PRIMARY KEY,
        logical_id TEXT NOT NULL,
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        reason_code TEXT NOT NULL,
        outcome TEXT NOT NULL,
        deleted_at TEXT NOT NULL,
        counts_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_record_deletion_audit_logical ON memory_record_deletion_audit(logical_id, deleted_at);
      CREATE INDEX IF NOT EXISTS idx_memory_record_deletion_audit_deleted ON memory_record_deletion_audit(deleted_at);
    

CREATE TABLE IF NOT EXISTS recall_events (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  session_id TEXT,
  turn INTEGER,
  step INTEGER,
  surface TEXT NOT NULL,
  query_hash TEXT,
  policy_version TEXT NOT NULL,
  injected_json TEXT NOT NULL,
  rendered_chars INTEGER NOT NULL,
  budget_chars INTEGER,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recall_events_task ON recall_events(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_recall_events_session ON recall_events(session_id, turn);
CREATE INDEX IF NOT EXISTS idx_recall_events_scope ON recall_events(scope_type, scope_id);

CREATE TABLE IF NOT EXISTS memory_use (
  id TEXT PRIMARY KEY,
  recall_event_id TEXT NOT NULL,
  logical_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  task_id TEXT,
  session_id TEXT,
  turn INTEGER,
  step INTEGER,
  use_kind TEXT NOT NULL,
  anchor_ref TEXT,
  reporter TEXT NOT NULL,
  confidence REAL NOT NULL,
  self_reported INTEGER NOT NULL DEFAULT 0,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_use_recall ON memory_use(recall_event_id);
CREATE INDEX IF NOT EXISTS idx_memory_use_task ON memory_use(task_id, logical_id, version_id);
CREATE INDEX IF NOT EXISTS idx_memory_use_session ON memory_use(session_id, turn);
CREATE INDEX IF NOT EXISTS idx_memory_use_scope ON memory_use(scope_type, scope_id);

CREATE TABLE IF NOT EXISTS recall_attributions (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  session_id TEXT,
  turn INTEGER,
  step INTEGER,
  recall_event_id TEXT NOT NULL,
  logical_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  exposure INTEGER NOT NULL DEFAULT 1,
  use_evidence TEXT NOT NULL,
  use_refs_json TEXT NOT NULL,
  use_anchors_json TEXT NOT NULL,
  self_reported_only INTEGER NOT NULL DEFAULT 0,
  content_truth TEXT NOT NULL,
  effect_json TEXT NOT NULL,
  effect_label TEXT NOT NULL,
  effect_evidence TEXT NOT NULL,
  cause TEXT,
  memory_defect INTEGER NOT NULL DEFAULT 0,
  usage_issue INTEGER NOT NULL DEFAULT 0,
  credit_eligible INTEGER NOT NULL DEFAULT 0,
  high_confidence INTEGER NOT NULL DEFAULT 0,
  confidence REAL NOT NULL,
  weak_update INTEGER NOT NULL DEFAULT 0,
  soft_signal TEXT,
  cost_flag_json TEXT NOT NULL,
  outcome_ref TEXT,
  independence_key TEXT NOT NULL,
  independence REAL NOT NULL,
  execution_context TEXT NOT NULL DEFAULT 'online',
  counterfactual_run_id TEXT,
  verification_refs_json TEXT NOT NULL,
  outcome_class TEXT,
  method TEXT NOT NULL,
  rationale TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recall_attributions_recall ON recall_attributions(recall_event_id);
CREATE INDEX IF NOT EXISTS idx_recall_attributions_task ON recall_attributions(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_recall_attributions_version ON recall_attributions(version_id, created_at);
CREATE INDEX IF NOT EXISTS idx_recall_attributions_outcome ON recall_attributions(outcome_ref);
CREATE INDEX IF NOT EXISTS idx_recall_attributions_scope ON recall_attributions(scope_type, scope_id);

CREATE TABLE IF NOT EXISTS memory_credit (
  id TEXT PRIMARY KEY,
  memory_version_id TEXT NOT NULL,
  logical_id TEXT NOT NULL,
  attribution_id TEXT NOT NULL,
  outcome_ref TEXT NOT NULL,
  task_id TEXT,
  signal TEXT NOT NULL,
  polarity INTEGER NOT NULL,
  weight REAL NOT NULL,
  share REAL NOT NULL,
  independence REAL NOT NULL,
  credit REAL NOT NULL,
  attribution_evidence TEXT NOT NULL,
  method TEXT NOT NULL,
  cause TEXT,
  independence_key TEXT NOT NULL,
  shared_credit INTEGER NOT NULL DEFAULT 0,
  confidence_reduction REAL NOT NULL DEFAULT 1,
  context TEXT NOT NULL DEFAULT 'online',
  rationale TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_credit_version ON memory_credit(memory_version_id, created_at);
CREATE INDEX IF NOT EXISTS idx_memory_credit_outcome ON memory_credit(outcome_ref, context);
CREATE INDEX IF NOT EXISTS idx_memory_credit_scope ON memory_credit(scope_type, scope_id);

CREATE TABLE IF NOT EXISTS counterfactual_runs (
  id TEXT PRIMARY KEY,
  target_memory_version TEXT NOT NULL,
  task_id TEXT NOT NULL,
  checkpoint_ref TEXT,
  harness_version TEXT NOT NULL,
  policy_config_hash TEXT NOT NULL,
  model_version TEXT NOT NULL,
  seed INTEGER NOT NULL,
  replicates INTEGER NOT NULL,
  reset_ok INTEGER NOT NULL,
  replay_ok INTEGER NOT NULL,
  replay_failures INTEGER NOT NULL DEFAULT 0,
  temperature REAL NOT NULL,
  tool_sandbox TEXT NOT NULL,
  task_snapshot_hash TEXT NOT NULL,
  memory_snapshot_hash TEXT NOT NULL,
  outcome_diff REAL,
  ci_json TEXT,
  write_frozen INTEGER NOT NULL DEFAULT 1,
  estimand TEXT NOT NULL DEFAULT 'inclusion',
  design TEXT NOT NULL,
  effect_evidence TEXT NOT NULL,
  causal INTEGER NOT NULL DEFAULT 0,
  online_use TEXT NOT NULL DEFAULT 'forbidden',
  irreversible_actions INTEGER NOT NULL DEFAULT 0,
  replay_attempted INTEGER NOT NULL DEFAULT 0,
  snapshot_restored INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_counterfactual_runs_version ON counterfactual_runs(target_memory_version, created_at);
CREATE INDEX IF NOT EXISTS idx_counterfactual_runs_task ON counterfactual_runs(task_id, created_at);


CREATE TABLE IF NOT EXISTS decision_runs (
  id TEXT PRIMARY KEY,
  question_key TEXT NOT NULL,
  question_type TEXT NOT NULL,
  model TEXT NOT NULL,
  provider TEXT,
  generator TEXT NOT NULL,
  question_version TEXT NOT NULL,
  rubric_version TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  task_id TEXT,
  session_id TEXT,
  turn INTEGER,
  recall_event_id TEXT,
  trace_id TEXT,
  state_hash TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  criteria_json TEXT NOT NULL DEFAULT '[]',
  scale TEXT NOT NULL DEFAULT 'ordinal',
  raw_json TEXT,
  calibrated_json TEXT,
  probability REAL,
  choice TEXT,
  score REAL,
  threshold REAL,
  abstain INTEGER NOT NULL DEFAULT 0,
  decision_json TEXT,
  calibration_id TEXT,
  fallback_used INTEGER NOT NULL DEFAULT 0,
  fallback_json TEXT,
  intended_use TEXT NOT NULL DEFAULT 'analysis',
  gate_eligible INTEGER NOT NULL DEFAULT 0,
  applied INTEGER NOT NULL DEFAULT 0,
  apply_reason TEXT NOT NULL,
  latency_ms INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  total_tokens INTEGER,
  usage_json TEXT NOT NULL,
  outcome TEXT NOT NULL,
  error_code TEXT,
  observed_label_json TEXT,
  observed_at TEXT,
  split TEXT,
  cluster_key TEXT,
  independence_key TEXT,
  independence_weight REAL,
  intervention_contaminated INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_decision_runs_task ON decision_runs(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_decision_runs_scope ON decision_runs(scope_type, scope_id, created_at);
CREATE INDEX IF NOT EXISTS idx_decision_runs_input_hash ON decision_runs(input_hash, model, outcome);
CREATE INDEX IF NOT EXISTS idx_decision_runs_bucket ON decision_runs(model, generator, question_key, question_version, rubric_version, created_at);

CREATE TABLE IF NOT EXISTS calibration_state (
  id TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  provider TEXT,
  generator TEXT NOT NULL,
  predicate TEXT NOT NULL,
  question_type TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  question_version TEXT NOT NULL,
  rubric_version TEXT NOT NULL,
  split TEXT NOT NULL,
  raw_calibrated TEXT NOT NULL,
  status TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  n_tasks INTEGER NOT NULL DEFAULT 0,
  n_eff REAL NOT NULL DEFAULT 0,
  independent_trials INTEGER NOT NULL DEFAULT 0,
  abstain_count INTEGER NOT NULL DEFAULT 0,
  estimator TEXT,
  proper_score TEXT,
  proper_score_value REAL,
  base_rate REAL,
  brier REAL,
  brier_skill_score REAL,
  log_loss REAL,
  multiclass_brier REAL,
  mae REAL,
  rmse REAL,
  crps REAL,
  ordinal_brier REAL,
  interval_coverage REAL,
  ece REAL,
  reliability_bins_json TEXT NOT NULL DEFAULT '[]',
  cluster_ci_json TEXT,
  contaminated_excluded INTEGER NOT NULL DEFAULT 0,
  invalidated INTEGER NOT NULL DEFAULT 0,
  invalidation_reason TEXT,
  window_started_at TEXT,
  window_ended_at TEXT,
  gate_eligible INTEGER NOT NULL DEFAULT 0,
  gate_reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(model, generator, predicate, question_type, scope_type, scope_id, question_version, rubric_version, split, raw_calibrated)
);
CREATE INDEX IF NOT EXISTS idx_calibration_state_bucket ON calibration_state(model, generator, predicate, question_type, scope_type, scope_id);
CREATE INDEX IF NOT EXISTS idx_calibration_state_split ON calibration_state(split, raw_calibrated, updated_at);


CREATE TABLE IF NOT EXISTS reflection_episodes (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  task_id TEXT,
  session_id TEXT,
  turn INTEGER,
  trigger_kind TEXT NOT NULL,
  trigger_ref TEXT NOT NULL,
  mode TEXT NOT NULL,
  task_ref TEXT,
  query_hash TEXT,
  generator_version TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_attempt_at TEXT,
  budget_level TEXT NOT NULL DEFAULT 'low',
  budget_tokens INTEGER,
  budget_used_json TEXT,
  error_code TEXT,
  degraded_json TEXT NOT NULL DEFAULT '[]',
  input_hash TEXT NOT NULL,
  expected TEXT,
  observed TEXT,
  discrepancy TEXT,
  attribution_json TEXT NOT NULL DEFAULT '[]',
  recall_event_ids_json TEXT NOT NULL DEFAULT '[]',
  outcome_refs_json TEXT NOT NULL DEFAULT '[]',
  produced_candidate_refs_json TEXT NOT NULL DEFAULT '[]',
  source_refs_json TEXT NOT NULL DEFAULT '[]',
  report_json TEXT,
  citations_json TEXT NOT NULL DEFAULT '[]',
  uncertainties_json TEXT NOT NULL DEFAULT '[]',
  suggested_reads_json TEXT NOT NULL DEFAULT '[]',
  synthesis TEXT,
  model TEXT,
  provider TEXT,
  usage_json TEXT NOT NULL DEFAULT '{}',
  latency_ms INTEGER,
  job_id TEXT,
  sensitivity TEXT NOT NULL DEFAULT 'normal',
  retention_policy TEXT NOT NULL DEFAULT 'evidence-30d',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE(trigger_ref, generator_version)
);
CREATE INDEX IF NOT EXISTS idx_reflection_episodes_task ON reflection_episodes(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_reflection_episodes_scope ON reflection_episodes(scope_type, scope_id);
CREATE INDEX IF NOT EXISTS idx_reflection_episodes_status ON reflection_episodes(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_reflection_episodes_trigger ON reflection_episodes(trigger_kind, created_at);
CREATE INDEX IF NOT EXISTS idx_reflection_episodes_job ON reflection_episodes(job_id);


CREATE TABLE IF NOT EXISTS observations (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  task_id TEXT,
  statement TEXT NOT NULL,
  statement_hash TEXT NOT NULL,
  evidence_ids_json TEXT NOT NULL DEFAULT '[]',
  contradiction_evidence_ids_json TEXT NOT NULL DEFAULT '[]',
  quote_refs_json TEXT NOT NULL DEFAULT '[]',
  support_count_distinct INTEGER NOT NULL DEFAULT 0,
  contradiction_count INTEGER NOT NULL DEFAULT 0,
  independent_source_count INTEGER NOT NULL DEFAULT 0,
  first_seen_at TEXT,
  last_seen_at TEXT,
  stale INTEGER NOT NULL DEFAULT 0,
  stale_reason TEXT,
  derived INTEGER NOT NULL DEFAULT 1 CHECK (derived = 1),
  generator_version TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  sensitivity TEXT NOT NULL DEFAULT 'normal',
  retention_policy TEXT NOT NULL DEFAULT 'evidence-30d',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(scope_type, scope_id, statement_hash)
);
CREATE INDEX IF NOT EXISTS idx_observations_scope ON observations(scope_type, scope_id, stale);
CREATE INDEX IF NOT EXISTS idx_observations_updated ON observations(updated_at);
CREATE TABLE IF NOT EXISTS pages (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  name TEXT NOT NULL,
  question TEXT,
  folder TEXT,
  content TEXT NOT NULL DEFAULT '',
  citations_json TEXT NOT NULL DEFAULT '[]',
  version INTEGER NOT NULL DEFAULT 1,
  as_of TEXT,
  stale INTEGER NOT NULL DEFAULT 0,
  stale_reason TEXT,
  refreshed_at TEXT,
  generated_by TEXT NOT NULL DEFAULT 'page_refresh',
  user_edited INTEGER NOT NULL DEFAULT 0,
  derived INTEGER NOT NULL DEFAULT 1 CHECK (derived = 1),
  generator_version TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  sensitivity TEXT NOT NULL DEFAULT 'normal',
  retention_policy TEXT NOT NULL DEFAULT 'evidence-30d',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(scope_type, scope_id, name)
);
CREATE INDEX IF NOT EXISTS idx_pages_scope ON pages(scope_type, scope_id, stale);
CREATE INDEX IF NOT EXISTS idx_pages_folder ON pages(scope_type, scope_id, folder);
CREATE TABLE IF NOT EXISTS page_revisions (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL REFERENCES pages(id),
  revision INTEGER NOT NULL,
  content TEXT NOT NULL,
  citations_json TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL,
  edited_by TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(page_id, revision)
);
CREATE INDEX IF NOT EXISTS idx_page_revisions_page ON page_revisions(page_id, revision);


CREATE TABLE IF NOT EXISTS promotion_evidence (
  id TEXT PRIMARY KEY,
  memory_version_id TEXT NOT NULL,
  logical_id TEXT NOT NULL,
  evidence_kind TEXT NOT NULL,
  independence_key TEXT NOT NULL,
  coverage_path TEXT NOT NULL,
  hard_verified INTEGER NOT NULL DEFAULT 0,
  soft INTEGER NOT NULL DEFAULT 0,
  judge_only INTEGER NOT NULL DEFAULT 0,
  inferred_criteria INTEGER NOT NULL DEFAULT 0,
  source_ref TEXT,
  outcome_ref TEXT,
  task_id TEXT,
  note TEXT,
  dedupe_key TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_promotion_evidence_dedupe ON promotion_evidence(dedupe_key);
CREATE INDEX IF NOT EXISTS idx_promotion_evidence_version ON promotion_evidence(memory_version_id, created_at);
CREATE INDEX IF NOT EXISTS idx_promotion_evidence_logical ON promotion_evidence(logical_id, created_at);
CREATE INDEX IF NOT EXISTS idx_promotion_evidence_scope ON promotion_evidence(scope_type, scope_id);

CREATE TABLE IF NOT EXISTS policy_decisions (
  id TEXT PRIMARY KEY,
  decision_kind TEXT NOT NULL,
  decision_code TEXT NOT NULL,
  applied INTEGER NOT NULL,
  policy_version TEXT NOT NULL,
  decided_by TEXT NOT NULL DEFAULT 'policy_engine',
  logical_id TEXT,
  memory_version_id TEXT,
  from_version_id TEXT,
  to_version_id TEXT,
  from_evidence_tier TEXT,
  to_evidence_tier TEXT,
  from_governance TEXT,
  to_governance TEXT,
  from_validity TEXT,
  to_validity TEXT,
  trigger_kind TEXT NOT NULL,
  trigger_ref TEXT,
  evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  reason TEXT NOT NULL,
  pinned_protected INTEGER NOT NULL DEFAULT 0,
  autonomy_scale REAL,
  scope_type TEXT,
  scope_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_policy_decisions_logical ON policy_decisions(logical_id, created_at);
CREATE INDEX IF NOT EXISTS idx_policy_decisions_version ON policy_decisions(memory_version_id, created_at);
CREATE INDEX IF NOT EXISTS idx_policy_decisions_code ON policy_decisions(decision_code, created_at);
CREATE INDEX IF NOT EXISTS idx_policy_decisions_scope ON policy_decisions(scope_type, scope_id);

CREATE TABLE IF NOT EXISTS promotion_autonomy_state (
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '*',
  autonomy_scale REAL NOT NULL DEFAULT 1,
  reliability_lcb REAL,
  harm_rate REAL,
  freeze_factor REAL,
  consecutive_low_windows INTEGER NOT NULL DEFAULT 0,
  suspended INTEGER NOT NULL DEFAULT 0,
  window_key TEXT,
  promotions_used INTEGER NOT NULL DEFAULT 0,
  policy_version TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope_type, scope_id, source)
);

CREATE TABLE IF NOT EXISTS clarification_gates (
  id TEXT PRIMARY KEY,
  task_tree_id TEXT NOT NULL,
  action_ref TEXT NOT NULL,
  action_reversibility TEXT NOT NULL,
  action_impact TEXT NOT NULL,
  claim_version_ref TEXT NOT NULL,
  conflict_refs_json TEXT NOT NULL DEFAULT '[]',
  trigger_code TEXT NOT NULL,
  question_text TEXT NOT NULL,
  anchor_text TEXT NOT NULL,
  channel TEXT NOT NULL,
  asked_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  default_action TEXT NOT NULL,
  response_kind TEXT,
  response_text_ref TEXT,
  response_answered_at TEXT,
  resolution TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  recipient TEXT NOT NULL,
  blocking INTEGER NOT NULL DEFAULT 1,
  answer_effect TEXT NOT NULL,
  never_ask_config_ref TEXT NOT NULL,
  scope_type TEXT,
  scope_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_clarification_gates_task_tree ON clarification_gates(task_tree_id);
CREATE INDEX IF NOT EXISTS idx_clarification_gates_resolution ON clarification_gates(resolution, expires_at);
CREATE INDEX IF NOT EXISTS idx_clarification_gates_scope ON clarification_gates(scope_type, scope_id);

CREATE TABLE IF NOT EXISTS memory_policy_legacy_audits (
  id TEXT PRIMARY KEY,
  commitment_id TEXT NOT NULL,
  legacy_status TEXT NOT NULL,
  mapped_evidence_tier TEXT NOT NULL,
  mapped_governance TEXT NOT NULL,
  mapped_validity TEXT NOT NULL,
  requires_user_confirmation INTEGER NOT NULL DEFAULT 0,
  audit_revision_count INTEGER NOT NULL DEFAULT 0,
  policy_version TEXT NOT NULL,
  migrated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_policy_legacy_audits_status ON memory_policy_legacy_audits(legacy_status);


CREATE TABLE IF NOT EXISTS verification_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  contract_id TEXT,
  target_refs_json TEXT NOT NULL DEFAULT '[]',
  command_id TEXT NOT NULL,
  argv_json TEXT NOT NULL DEFAULT '[]',
  cwd TEXT NOT NULL,
  exit_code INTEGER,
  passed INTEGER,
  outcome_class TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  duration_ms INTEGER,
  output_hash TEXT,
  excerpt TEXT,
  output_truncated INTEGER NOT NULL DEFAULT 0,
  output_chars INTEGER,
  workspace_fingerprint TEXT,
  commit_sha TEXT,
  host_service_version TEXT,
  timeout_ms INTEGER NOT NULL,
  output_cap INTEGER NOT NULL,
  error_code TEXT,
  invalidated INTEGER NOT NULL DEFAULT 0,
  invalidated_at TEXT,
  invalidation_reason TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_verification_runs_task ON verification_runs(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_verification_runs_scope ON verification_runs(scope_type, scope_id);
CREATE INDEX IF NOT EXISTS idx_verification_runs_contract ON verification_runs(contract_id, created_at);
CREATE INDEX IF NOT EXISTS idx_verification_runs_fingerprint ON verification_runs(workspace_fingerprint);
CREATE INDEX IF NOT EXISTS idx_verification_runs_commit ON verification_runs(commit_sha);

CREATE TABLE IF NOT EXISTS validation_contracts (
  id TEXT PRIMARY KEY,
  logical_id TEXT NOT NULL,
  memory_version_id TEXT NOT NULL,
  claim TEXT NOT NULL,
  expected_effect TEXT NOT NULL,
  command_id TEXT NOT NULL,
  coverage_path TEXT NOT NULL,
  independence_key TEXT NOT NULL,
  cwd TEXT NOT NULL,
  timeout_ms INTEGER NOT NULL,
  output_cap INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  suspended_at TEXT,
  suspension_reason TEXT,
  revalidated_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_validation_contracts_logical ON validation_contracts(logical_id, created_at);
CREATE INDEX IF NOT EXISTS idx_validation_contracts_status ON validation_contracts(status);
CREATE INDEX IF NOT EXISTS idx_validation_contracts_path ON validation_contracts(coverage_path);

CREATE TABLE IF NOT EXISTS verification_scope_roots (
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  root_dir TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (scope_type, scope_id)
);

CREATE TABLE IF NOT EXISTS verification_skill_dependencies (
  id TEXT PRIMARY KEY,
  logical_id TEXT NOT NULL,
  memory_version_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  suspended_at TEXT,
  suspension_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(logical_id, skill_id)
);
CREATE INDEX IF NOT EXISTS idx_verification_skill_dependencies_logical ON verification_skill_dependencies(logical_id);
CREATE INDEX IF NOT EXISTS idx_verification_skill_dependencies_skill ON verification_skill_dependencies(skill_id);

CREATE TABLE IF NOT EXISTS verification_revalidations (
  id TEXT PRIMARY KEY,
  contract_id TEXT NOT NULL,
  logical_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_run_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_verification_revalidations_status ON verification_revalidations(status, created_at);
CREATE INDEX IF NOT EXISTS idx_verification_revalidations_contract ON verification_revalidations(contract_id);

CREATE TABLE IF NOT EXISTS verification_audit_events (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  contract_id TEXT,
  run_id TEXT,
  logical_id TEXT,
  skill_id TEXT,
  detail TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_verification_audit_events_kind ON verification_audit_events(kind, created_at);
CREATE INDEX IF NOT EXISTS idx_verification_audit_events_contract ON verification_audit_events(contract_id);
CREATE INDEX IF NOT EXISTS idx_verification_audit_events_run ON verification_audit_events(run_id);


CREATE TABLE IF NOT EXISTS memory_correction_proposals (
  id TEXT PRIMARY KEY,
  logical_id TEXT NOT NULL,
  base_version_id TEXT,
  request_kind TEXT NOT NULL,
  proposed_claim TEXT,
  proposed_memory_type TEXT,
  proposed_validity TEXT,
  evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  reason TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  status TEXT NOT NULL,
  decision_code TEXT NOT NULL,
  decision_reason TEXT NOT NULL,
  result_version_id TEXT,
  policy_version TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  task_id TEXT,
  sensitivity TEXT NOT NULL DEFAULT 'normal',
  retention_policy TEXT NOT NULL DEFAULT 'evidence-30d',
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_memory_correction_proposals_logical ON memory_correction_proposals(logical_id, created_at);
CREATE INDEX IF NOT EXISTS idx_memory_correction_proposals_scope ON memory_correction_proposals(scope_type, scope_id);
CREATE INDEX IF NOT EXISTS idx_memory_correction_proposals_status ON memory_correction_proposals(status, created_at);

CREATE TABLE IF NOT EXISTS memory_forget_requests (
  id TEXT PRIMARY KEY,
  logical_id TEXT NOT NULL,
  target_version_id TEXT,
  reason TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  status TEXT NOT NULL,
  decision_code TEXT,
  decision_reason TEXT,
  released_by TEXT,
  released_at TEXT,
  result_counts_json TEXT,
  policy_version TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  task_id TEXT,
  sensitivity TEXT NOT NULL DEFAULT 'normal',
  retention_policy TEXT NOT NULL DEFAULT 'evidence-30d',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_forget_requests_logical ON memory_forget_requests(logical_id, created_at);
CREATE INDEX IF NOT EXISTS idx_memory_forget_requests_status ON memory_forget_requests(status, created_at);
CREATE INDEX IF NOT EXISTS idx_memory_forget_requests_scope ON memory_forget_requests(scope_type, scope_id);

CREATE TABLE IF NOT EXISTS memory_cascade_audits (
  id TEXT PRIMARY KEY,
  audit_kind TEXT NOT NULL,
  target_ref TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  outcome TEXT NOT NULL,
  counts_json TEXT NOT NULL,
  error_code TEXT,
  sensitivity TEXT NOT NULL DEFAULT 'normal',
  retention_policy TEXT NOT NULL DEFAULT 'evidence-30d',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_cascade_audits_target ON memory_cascade_audits(target_ref, created_at);
CREATE INDEX IF NOT EXISTS idx_memory_cascade_audits_kind ON memory_cascade_audits(audit_kind, created_at);
CREATE INDEX IF NOT EXISTS idx_memory_cascade_audits_scope ON memory_cascade_audits(scope_type, scope_id);


CREATE TABLE IF NOT EXISTS entities (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  task_id TEXT,
  canonical_name TEXT NOT NULL,
  canonical_key TEXT NOT NULL,
  entity_type TEXT NOT NULL DEFAULT 'unknown',
  language TEXT NOT NULL DEFAULT 'und',
  evidence_ids_json TEXT NOT NULL DEFAULT '[]',
  mention_count INTEGER NOT NULL DEFAULT 1,
  merged_into_entity_id TEXT,
  merged_at TEXT,
  sensitivity TEXT NOT NULL DEFAULT 'normal',
  retention_policy TEXT NOT NULL DEFAULT 'evidence-30d',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(scope_type, scope_id, canonical_key)
);
CREATE INDEX IF NOT EXISTS idx_entities_scope ON entities(scope_type, scope_id);
CREATE INDEX IF NOT EXISTS idx_entities_merged ON entities(merged_into_entity_id);
CREATE TABLE IF NOT EXISTS entity_aliases (
  id TEXT PRIMARY KEY,
  entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  alias TEXT NOT NULL,
  alias_key TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'und',
  source TEXT NOT NULL DEFAULT 'extracted',
  evidence_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(scope_type, scope_id, alias_key)
);
CREATE INDEX IF NOT EXISTS idx_entity_aliases_entity ON entity_aliases(entity_id);
CREATE INDEX IF NOT EXISTS idx_entity_aliases_scope ON entity_aliases(scope_type, scope_id);
CREATE TABLE IF NOT EXISTS memory_entities (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  memory_kind TEXT NOT NULL,
  memory_id TEXT NOT NULL,
  memory_version_id TEXT,
  mention_text TEXT,
  evidence_id TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_entities_unique ON memory_entities(scope_type, scope_id, entity_id, memory_kind, memory_id, IFNULL(memory_version_id, ''));
CREATE INDEX IF NOT EXISTS idx_memory_entities_memory ON memory_entities(memory_kind, memory_id);
CREATE INDEX IF NOT EXISTS idx_memory_entities_entity ON memory_entities(entity_id);
CREATE INDEX IF NOT EXISTS idx_memory_entities_version ON memory_entities(memory_version_id);
CREATE TABLE IF NOT EXISTS entity_merge_events (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  action TEXT NOT NULL,
  source_entity_id TEXT NOT NULL,
  target_entity_id TEXT,
  actor TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_entity_merge_events_scope ON entity_merge_events(scope_type, scope_id, created_at);
CREATE INDEX IF NOT EXISTS idx_entity_merge_events_source ON entity_merge_events(source_entity_id);
CREATE TABLE IF NOT EXISTS conflict_cases (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  task_id TEXT,
  type TEXT NOT NULL,
  claim_refs_json TEXT NOT NULL DEFAULT '[]',
  evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  authority_classes_json TEXT NOT NULL DEFAULT '[]',
  relation TEXT NOT NULL,
  outcome TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  resolution_json TEXT NOT NULL,
  residual_risk TEXT NOT NULL,
  experiment_ref TEXT,
  created_by TEXT NOT NULL DEFAULT 'policy_engine',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conflict_cases_scope ON conflict_cases(scope_type, scope_id, created_at);
CREATE INDEX IF NOT EXISTS idx_conflict_cases_type ON conflict_cases(type, created_at);
CREATE INDEX IF NOT EXISTS idx_conflict_cases_outcome ON conflict_cases(outcome, created_at);
CREATE INDEX IF NOT EXISTS idx_conflict_cases_experiment ON conflict_cases(experiment_ref);
CREATE TABLE IF NOT EXISTS world_experiments (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  task_id TEXT,
  hypothesis_refs_json TEXT NOT NULL DEFAULT '[]',
  discriminating_test TEXT NOT NULL,
  allowed_command_id TEXT NOT NULL,
  expected_if_true TEXT,
  expected_if_false TEXT,
  budget_json TEXT NOT NULL,
  runs_used INTEGER NOT NULL DEFAULT 0,
  tokens_used INTEGER,
  status TEXT NOT NULL DEFAULT 'planned',
  verification_run_ids_json TEXT NOT NULL DEFAULT '[]',
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_world_experiments_scope ON world_experiments(scope_type, scope_id, created_at);
CREATE INDEX IF NOT EXISTS idx_world_experiments_status ON world_experiments(status, created_at);


  CREATE TABLE IF NOT EXISTS task_experience_provenance (
    task_experience_id TEXT PRIMARY KEY,
    source_kind TEXT NOT NULL DEFAULT 'local_subagent',
    trusted INTEGER NOT NULL DEFAULT 1,
    intent TEXT NOT NULL DEFAULT '',
    outcome_class TEXT NOT NULL DEFAULT 'completed_unverified',
    verification_run_ids_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_task_experience_provenance_kind
    ON task_experience_provenance(source_kind, trusted);

  CREATE TABLE IF NOT EXISTS memory_skill_trust (
    skill_id TEXT PRIMARY KEY,
    trust_tier TEXT NOT NULL DEFAULT 'draft',
    lifecycle TEXT NOT NULL DEFAULT 'draft',
    auto_published INTEGER NOT NULL DEFAULT 0,
    class_key TEXT NOT NULL DEFAULT '',
    rule_logical_id TEXT,
    rule_version_id TEXT,
    model_gate_verified INTEGER NOT NULL DEFAULT 0,
    suspended_at TEXT,
    suspended_reason TEXT,
    revoked_at TEXT,
    revoked_reason TEXT,
    merged_into TEXT,
    retention_status TEXT NOT NULL DEFAULT 'active',
    expires_at TEXT,
    scope_type TEXT NOT NULL DEFAULT 'user',
    scope_id TEXT NOT NULL DEFAULT 'owner',
    source_task_experience_id TEXT,
    source_verification_run_ids_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_memory_skill_trust_scope ON memory_skill_trust(scope_type, scope_id, lifecycle);
  CREATE INDEX IF NOT EXISTS idx_memory_skill_trust_rule ON memory_skill_trust(rule_logical_id);
  CREATE INDEX IF NOT EXISTS idx_memory_skill_trust_class ON memory_skill_trust(scope_type, scope_id, class_key);

  CREATE TABLE IF NOT EXISTS memory_skill_sources (
    skill_id TEXT NOT NULL REFERENCES memory_skill_records(id),
    task_experience_id TEXT NOT NULL,
    class_key TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'source',
    created_at TEXT NOT NULL,
    PRIMARY KEY (skill_id, task_experience_id)
  );
  CREATE INDEX IF NOT EXISTS idx_memory_skill_sources_experience ON memory_skill_sources(task_experience_id);

  CREATE TABLE IF NOT EXISTS memory_skill_versions (
    id TEXT PRIMARY KEY,
    skill_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    description TEXT NOT NULL,
    content TEXT NOT NULL,
    model_invocable INTEGER NOT NULL DEFAULT 0,
    trust_tier TEXT NOT NULL DEFAULT 'draft',
    lifecycle TEXT NOT NULL DEFAULT 'draft',
    reason TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL DEFAULT 'system',
    source_task_experience_id TEXT,
    rule_logical_id TEXT,
    rule_version_id TEXT,
    created_at TEXT NOT NULL,
    UNIQUE(skill_id, version)
  );
  CREATE INDEX IF NOT EXISTS idx_memory_skill_versions_skill ON memory_skill_versions(skill_id, version);

  CREATE TABLE IF NOT EXISTS memory_skill_deletion_audit (
    id TEXT PRIMARY KEY,
    skill_id TEXT NOT NULL,
    name TEXT NOT NULL,
    scope_type TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    actor TEXT NOT NULL,
    reason_code TEXT NOT NULL,
    outcome TEXT NOT NULL,
    deleted_at TEXT NOT NULL,
    counts_json TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS idx_memory_skill_deletion_audit_at ON memory_skill_deletion_audit(deleted_at);


CREATE TABLE IF NOT EXISTS world_rules (
  id TEXT PRIMARY KEY,
  logical_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  supersedes_id TEXT,
  superseded_by_id TEXT,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  task_id TEXT,
  rule_kind TEXT NOT NULL DEFAULT 'factual',
  content TEXT NOT NULL,
  condition_text TEXT,
  trigger_text TEXT,
  action_text TEXT,
  expected_effect TEXT,
  validation TEXT,
  status TEXT NOT NULL,
  confidence REAL,
  valid_from TEXT,
  valid_to TEXT,
  expires_at TEXT,
  evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  verification_run_ids_json TEXT NOT NULL DEFAULT '[]',
  reason TEXT,
  policy_version TEXT NOT NULL,
  generator_version TEXT NOT NULL,
  sensitivity TEXT NOT NULL DEFAULT 'normal',
  retention_policy TEXT NOT NULL DEFAULT 'world-model',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_world_rules_logical ON world_rules(logical_id, revision);
CREATE INDEX IF NOT EXISTS idx_world_rules_scope ON world_rules(scope_type, scope_id, status);
CREATE INDEX IF NOT EXISTS idx_world_rules_task ON world_rules(task_id, created_at);

CREATE TABLE IF NOT EXISTS world_predictions (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  task_id TEXT,
  session_id TEXT,
  mode TEXT NOT NULL DEFAULT 'prediction',
  statement TEXT NOT NULL,
  raw_probability REAL NOT NULL,
  calibrated_probability REAL,
  resolution_rule TEXT NOT NULL,
  resolver TEXT NOT NULL,
  resolver_ref TEXT,
  deadline TEXT NOT NULL,
  validation TEXT,
  question_key TEXT NOT NULL DEFAULT 'world_prediction',
  question_version TEXT NOT NULL DEFAULT 'v1',
  model_version TEXT NOT NULL DEFAULT 'v1',
  rule_refs_json TEXT NOT NULL DEFAULT '[]',
  hypothesis_refs_json TEXT NOT NULL DEFAULT '[]',
  state_refs_json TEXT NOT NULL DEFAULT '[]',
  evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  independence_key TEXT,
  calibration_split TEXT NOT NULL DEFAULT 'calibration',
  status TEXT NOT NULL DEFAULT 'open',
  outcome TEXT,
  observed_true INTEGER,
  brier REAL,
  raw_brier REAL,
  observed_at TEXT,
  settled_at TEXT,
  outcome_ref TEXT,
  verification_run_id TEXT,
  intervention_contaminated INTEGER NOT NULL DEFAULT 0,
  contaminated_reason TEXT,
  policy_version TEXT NOT NULL,
  generator_version TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_world_predictions_scope ON world_predictions(scope_type, scope_id, status);
CREATE INDEX IF NOT EXISTS idx_world_predictions_task ON world_predictions(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_world_predictions_bucket ON world_predictions(question_key, question_version, model_version, scope_type, scope_id);
CREATE INDEX IF NOT EXISTS idx_world_predictions_deadline ON world_predictions(status, deadline);

CREATE TABLE IF NOT EXISTS world_calibration_state (
  id TEXT PRIMARY KEY,
  bucket_key TEXT NOT NULL UNIQUE,
  question_key TEXT NOT NULL,
  question_version TEXT NOT NULL,
  model_version TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  status TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  n_tasks INTEGER NOT NULL DEFAULT 0,
  n_eff REAL NOT NULL DEFAULT 0,
  supported INTEGER NOT NULL DEFAULT 0,
  refuted INTEGER NOT NULL DEFAULT 0,
  brier REAL,
  raw_brier REAL,
  shrunk_brier REAL,
  shrink_weight REAL,
  base_rate REAL,
  base_rate_brier REAL,
  brier_skill_score REAL,
  proper_score TEXT NOT NULL DEFAULT 'brier',
  proper_score_value REAL,
  ece REAL,
  reliability_bins_json TEXT NOT NULL DEFAULT '[]',
  ci_json TEXT,
  coverage REAL NOT NULL DEFAULT 0,
  contaminated_excluded INTEGER NOT NULL DEFAULT 0,
  invalidated INTEGER NOT NULL DEFAULT 0,
  invalidation_reason TEXT,
  min_samples INTEGER NOT NULL,
  min_tasks INTEGER NOT NULL,
  min_n_eff INTEGER NOT NULL,
  max_ece REAL NOT NULL,
  min_brier_skill REAL NOT NULL,
  gate_eligible INTEGER NOT NULL DEFAULT 0,
  gate_reason TEXT NOT NULL DEFAULT '',
  policy_version TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_world_calibration_scope ON world_calibration_state(scope_type, scope_id, question_key);
CREATE INDEX IF NOT EXISTS idx_world_calibration_gate ON world_calibration_state(gate_eligible, question_key);

CREATE TABLE IF NOT EXISTS memory_meta (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  meta_key TEXT NOT NULL,
  label TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  n_eff REAL NOT NULL DEFAULT 0,
  reliability REAL,
  calibrated INTEGER NOT NULL DEFAULT 0,
  calibration_status TEXT,
  brier REAL,
  ece REAL,
  drift REAL,
  status TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_meta_kind ON memory_meta(kind, scope_type, scope_id);


CREATE TABLE IF NOT EXISTS memory_controls (
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  control_key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  expires_at TEXT,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  PRIMARY KEY (scope_type, scope_id, control_key)
);
CREATE INDEX IF NOT EXISTS idx_memory_controls_key ON memory_controls(control_key, expires_at);
CREATE TABLE IF NOT EXISTS memory_control_audit (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  scope_type TEXT,
  scope_id TEXT,
  target_ref TEXT,
  actor TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  outcome TEXT NOT NULL,
  error_code TEXT,
  before_json TEXT NOT NULL,
  after_json TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_control_audit_created ON memory_control_audit(created_at);
CREATE INDEX IF NOT EXISTS idx_memory_control_audit_scope ON memory_control_audit(scope_type, scope_id);
CREATE TABLE IF NOT EXISTS memory_learning_aggregates (
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  category TEXT NOT NULL,
  code TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope_type, scope_id, category, code)
);
CREATE INDEX IF NOT EXISTS idx_memory_learning_aggregates_category ON memory_learning_aggregates(category, code);


      CREATE TABLE IF NOT EXISTS memory_spaces (
        id TEXT PRIMARY KEY,
        space_type TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sensitivity TEXT NOT NULL DEFAULT 'normal',
        retention_policy TEXT NOT NULL DEFAULT 'state'
      );
      CREATE INDEX IF NOT EXISTS idx_memory_spaces_owner ON memory_spaces(owner_id, updated_at);
      CREATE TABLE IF NOT EXISTS memory_space_members (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL REFERENCES memory_spaces(id) ON DELETE CASCADE,
        principal_type TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT,
        granted_by TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sensitivity TEXT NOT NULL DEFAULT 'normal',
        retention_policy TEXT NOT NULL DEFAULT 'state',
        UNIQUE(space_id, principal_type, principal_id)
      );
      CREATE INDEX IF NOT EXISTS idx_memory_space_members_principal ON memory_space_members(principal_type, principal_id, revoked_at);
      CREATE TABLE IF NOT EXISTS memory_space_audit (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        target_principal_type TEXT,
        target_principal_id TEXT,
        detail_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        sensitivity TEXT NOT NULL DEFAULT 'normal',
        retention_policy TEXT NOT NULL DEFAULT 'indefinite'
      );
      CREATE INDEX IF NOT EXISTS idx_memory_space_audit_space ON memory_space_audit(space_id, created_at, id);
    

      CREATE TABLE IF NOT EXISTS media_refs (
        id TEXT PRIMARY KEY,
        media_id TEXT NOT NULL,
        evidence_id TEXT,
        envelope_id TEXT,
        kind TEXT NOT NULL,
        locator TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        mime TEXT NOT NULL,
        language TEXT NOT NULL,
        time_range_json TEXT,
        transcript_ref TEXT,
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sensitivity TEXT NOT NULL DEFAULT 'normal',
        retention_policy TEXT NOT NULL DEFAULT 'evidence-30d'
      );
      CREATE INDEX IF NOT EXISTS idx_media_refs_evidence ON media_refs(evidence_id);
      CREATE INDEX IF NOT EXISTS idx_media_refs_media ON media_refs(media_id);
      CREATE INDEX IF NOT EXISTS idx_media_refs_scope ON media_refs(scope_type, scope_id, created_at);
    

      CREATE TABLE IF NOT EXISTS memory_webhooks (
        id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        events_json TEXT NOT NULL DEFAULT '[]',
        active INTEGER NOT NULL DEFAULT 1,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sensitivity TEXT NOT NULL DEFAULT 'normal',
        retention_policy TEXT NOT NULL DEFAULT 'state'
      );
      CREATE INDEX IF NOT EXISTS idx_memory_webhooks_active ON memory_webhooks(active, created_at);
      CREATE TABLE IF NOT EXISTS memory_webhook_deliveries (
        id TEXT PRIMARY KEY,
        webhook_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_status_code INTEGER,
        error_code TEXT,
        created_at TEXT NOT NULL,
        delivered_at TEXT,
        sensitivity TEXT NOT NULL DEFAULT 'normal',
        retention_policy TEXT NOT NULL DEFAULT 'evidence-30d'
      );
      CREATE INDEX IF NOT EXISTS idx_memory_webhook_deliveries_status ON memory_webhook_deliveries(status, created_at);
    