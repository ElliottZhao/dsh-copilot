/** Schema v10 additive DDL for the T06 promotion policy engine, autonomy budget, ClarificationGate and legacy audit. */
export const PROMOTION_POLICY_SCHEMA_V10_SQL = `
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
`;
