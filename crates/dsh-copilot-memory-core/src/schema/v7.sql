
      CREATE TABLE IF NOT EXISTS memory_relations (
        id TEXT PRIMARY KEY,
        from_id TEXT NOT NULL,
        relation TEXT NOT NULL,
        to_id TEXT NOT NULL,
        weight REAL NOT NULL DEFAULT 1.0,
        created_at TEXT NOT NULL,
        UNIQUE (from_id, relation, to_id)
      );
      CREATE INDEX IF NOT EXISTS idx_memory_relations_from ON memory_relations(from_id);
      CREATE INDEX IF NOT EXISTS idx_memory_relations_to ON memory_relations(to_id);
      CREATE TABLE IF NOT EXISTS capture_jobs (
        job_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        session_id TEXT NOT NULL,
        turn INTEGER,
        end_seq INTEGER,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL DEFAULT '{}',
        last_error_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_capture_jobs_recovery ON capture_jobs(status, updated_at);
    