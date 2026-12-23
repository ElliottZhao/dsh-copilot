/** Schema v10 additive DDL for T07 host verification runs, per-rule validation contracts and invalidation cascade. */
export const VERIFICATION_SCHEMA_V10_SQL = `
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
`;
