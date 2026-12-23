
      CREATE TABLE schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE evidence (
        id TEXT PRIMARY KEY,
        source_kind TEXT NOT NULL,
        source_session_id TEXT,
        source_event_seq INTEGER,
        source_message_id TEXT,
        source_ref TEXT NOT NULL,
        excerpt TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        occurred_at TEXT,
        recorded_at TEXT NOT NULL,
        source_trust TEXT NOT NULL,
        sensitivity TEXT NOT NULL DEFAULT 'normal',
        retention_status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_evidence_source_event
        ON evidence(source_session_id, source_event_seq, source_message_id);
      CREATE TABLE commitments (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        content TEXT NOT NULL,
        excerpt TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        evidence_id TEXT REFERENCES evidence(id),
        source_trust TEXT NOT NULL,
        policy_version TEXT NOT NULL,
        generator_version TEXT NOT NULL,
        confidence REAL,
        entrenchment REAL,
        salience REAL,
        user_confirmed INTEGER NOT NULL DEFAULT 0,
        valid_from TEXT,
        valid_to TEXT,
        asserted_at TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        supersedes_id TEXT REFERENCES commitments(id),
        superseded_by_id TEXT REFERENCES commitments(id),
        reason TEXT
      );
      CREATE INDEX idx_commitments_scope ON commitments(scope_type, scope_id, status);
      CREATE INDEX idx_commitments_evidence ON commitments(evidence_id);
      CREATE TABLE commitment_revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        commitment_id TEXT NOT NULL REFERENCES commitments(id),
        revision INTEGER NOT NULL,
        from_status TEXT,
        to_status TEXT NOT NULL,
        reason TEXT NOT NULL,
        actor TEXT NOT NULL,
        policy_version TEXT NOT NULL,
        generator_version TEXT NOT NULL,
        at TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        UNIQUE(commitment_id, revision)
      );
      CREATE TABLE extraction_runs (
        run_key TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn INTEGER NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        evidence_count INTEGER NOT NULL,
        candidate_count INTEGER NOT NULL
      );
      CREATE TABLE memory_skills (
        name TEXT PRIMARY KEY,
        description TEXT NOT NULL,
        content TEXT NOT NULL,
        disable_model_invocation INTEGER NOT NULL DEFAULT 1,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO schema_meta(key, value) VALUES ('schema_version', '1');
      INSERT INTO schema_meta(key, value) VALUES ('created_by', 'dsh-copilot-memory');
    