
      CREATE TABLE IF NOT EXISTS memory_envelopes (
        id TEXT PRIMARY KEY,
        schema_version INTEGER NOT NULL,
        source_kind TEXT NOT NULL,
        source_id TEXT NOT NULL,
        source_locator TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        previous_envelope_id TEXT,
        recorded_at TEXT NOT NULL,
        occurred_at TEXT,
        valid_from TEXT,
        valid_to TEXT,
        source_trust TEXT NOT NULL,
        sensitivity TEXT NOT NULL,
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        retention_status TEXT NOT NULL DEFAULT 'active',
        stale INTEGER NOT NULL DEFAULT 0,
        stale_reason TEXT,
        completeness TEXT NOT NULL DEFAULT 'complete',
        flags_json TEXT NOT NULL DEFAULT '[]',
        derivation_json TEXT NOT NULL DEFAULT '[]',
        truncated INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_envelopes_scope ON memory_envelopes(scope_type, scope_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_memory_envelopes_source ON memory_envelopes(scope_type, source_kind, source_id);
      CREATE INDEX IF NOT EXISTS idx_memory_envelopes_snapshot ON memory_envelopes(scope_type, scope_id, source_kind, source_id, source_locator, source_hash);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_envelopes_active_snapshot
        ON memory_envelopes(scope_type, scope_id, source_kind, source_id, source_locator, source_hash)
        WHERE stale = 0 AND retention_status = 'active';
      CREATE TABLE IF NOT EXISTS memory_envelope_blocks (
        id TEXT PRIMARY KEY,
        envelope_id TEXT NOT NULL REFERENCES memory_envelopes(id),
        ordinal INTEGER NOT NULL,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        locator TEXT NOT NULL,
        language TEXT,
        occurred_at TEXT,
        valid_from TEXT,
        valid_to TEXT,
        source_trust TEXT NOT NULL,
        truncated INTEGER NOT NULL DEFAULT 0,
        retention_status TEXT NOT NULL DEFAULT 'active',
        evidence_id TEXT NOT NULL REFERENCES evidence(id),
        created_at TEXT NOT NULL,
        UNIQUE(envelope_id, ordinal)
      );
      CREATE INDEX IF NOT EXISTS idx_memory_envelope_blocks_envelope ON memory_envelope_blocks(envelope_id, ordinal);
      CREATE INDEX IF NOT EXISTS idx_memory_envelope_blocks_evidence ON memory_envelope_blocks(evidence_id);
    