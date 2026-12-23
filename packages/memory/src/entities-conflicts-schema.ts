/** Schema v10 additive DDL for T11 (#48): entities/aliases/mentions, typed conflict cases and world experiments. */
export const ENTITIES_CONFLICTS_SCHEMA_V10_SQL = `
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
`;
