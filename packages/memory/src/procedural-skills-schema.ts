/** T13 (#50) DDL: task-experience provenance, skill trustTier state and immutable skill versions. Additive v10. */
export const PROCEDURAL_SKILLS_SCHEMA_V10_SQL = `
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
`;
