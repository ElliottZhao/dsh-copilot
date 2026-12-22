/** Schema v10 additive DDL for structured reflection episodes (T05 / #42). Appended to the single v9->v10 migration only. */
export const REFLECTION_SCHEMA_V10_SQL = `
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
`;
