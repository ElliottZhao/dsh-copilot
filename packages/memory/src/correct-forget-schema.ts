/** Schema v10 additive DDL for correction/retraction proposals, forget requests and numeric cascade audits (T08 / #45). */
export const CORRECT_FORGET_SCHEMA_V10_SQL = `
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
`;
