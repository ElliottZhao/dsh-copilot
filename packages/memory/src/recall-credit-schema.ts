/** Schema v10 additive DDL for recall receipts, use, attribution, credit and offline counterfactual runs (T04 / #41). */
export const RECALL_CREDIT_SCHEMA_V10_SQL = `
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
`;
