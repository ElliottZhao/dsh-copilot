
      CREATE TABLE memory_skill_records (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        description TEXT NOT NULL,
        content TEXT NOT NULL,
        status TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 1,
        disable_model_invocation INTEGER NOT NULL DEFAULT 1,
        source_kind TEXT NOT NULL,
        source_task_experience_id TEXT,
        source_metadata_json TEXT NOT NULL DEFAULT '{}',
        scope_type TEXT NOT NULL DEFAULT 'user',
        scope_id TEXT NOT NULL DEFAULT 'owner',
        scope_label TEXT NOT NULL DEFAULT 'User (owner)',
        file_path TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        confirmed_at TEXT,
        rejected_at TEXT,
        retracted_at TEXT,
        reason TEXT
      );
      CREATE INDEX idx_memory_skill_records_status ON memory_skill_records(status);
      CREATE TABLE memory_skill_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        skill_id TEXT NOT NULL REFERENCES memory_skill_records(id),
        revision INTEGER NOT NULL,
        version INTEGER NOT NULL,
        action TEXT NOT NULL,
        from_status TEXT,
        to_status TEXT NOT NULL,
        actor TEXT NOT NULL,
        reason TEXT NOT NULL,
        at TEXT NOT NULL,
        snapshot_json TEXT NOT NULL
      );
      CREATE INDEX idx_memory_skill_audit_skill ON memory_skill_audit(skill_id, id);
      INSERT INTO memory_skill_records(
        id, name, description, content, status, version, revision, disable_model_invocation,
        source_kind, source_task_experience_id, source_metadata_json, scope_type, scope_id, scope_label,
        file_path, created_at, updated_at, confirmed_at, rejected_at, retracted_at, reason
      )
      SELECT
        'skl_legacy_' || lower(hex(randomblob(8))), name, description, content, 'candidate', 0, 1, 1,
        'legacy_migration', NULL,
        json_object('legacyTable', 'memory_skills', 'legacyVersion', version),
        'user', 'owner', 'User (owner)',
        NULL, created_at, updated_at, NULL, NULL, NULL, 'legacy unconfirmed skill row migrated to review queue'
      FROM memory_skills;
      INSERT INTO memory_skill_audit(skill_id, revision, version, action, from_status, to_status, actor, reason, at, snapshot_json)
      SELECT id, 1, 0, 'migrated_legacy_candidate', NULL, 'candidate', 'system',
        'legacy unconfirmed skill row migrated to review queue', updated_at,
        json_object('name', name, 'status', 'candidate', 'legacy', 1)
      FROM memory_skill_records WHERE source_kind = 'legacy_migration';
      DROP TABLE memory_skills;
    