/** Schema v10 additive DDL for five-view controls and contentless quality aggregates (T14 / #51). */
export const VIEWS_CONTROL_SCHEMA_V10_SQL = `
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
`;
