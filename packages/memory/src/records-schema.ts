export const RECORDS_SCHEMA_V10_SQL = `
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
    `;
