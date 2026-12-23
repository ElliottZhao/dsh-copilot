
      CREATE TABLE IF NOT EXISTS consolidation_artifacts (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'fresh',
        summary TEXT NOT NULL,
        generator_version TEXT NOT NULL,
        input_refs_json TEXT NOT NULL DEFAULT '[]',
        stale_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_consolidation_artifacts_session ON consolidation_artifacts(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_consolidation_artifacts_status ON consolidation_artifacts(status, updated_at);
    