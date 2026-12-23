/** Spec #37 T16 (ticket #53) multimodal MediaRef DDL. Metadata only: no media binary is stored in SQLite. */
export const MEDIA_REF_SCHEMA_V10_SQL = `
      CREATE TABLE IF NOT EXISTS media_refs (
        id TEXT PRIMARY KEY,
        media_id TEXT NOT NULL,
        evidence_id TEXT,
        envelope_id TEXT,
        kind TEXT NOT NULL,
        locator TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        mime TEXT NOT NULL,
        language TEXT NOT NULL,
        time_range_json TEXT,
        transcript_ref TEXT,
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sensitivity TEXT NOT NULL DEFAULT 'normal',
        retention_policy TEXT NOT NULL DEFAULT 'evidence-30d'
      );
      CREATE INDEX IF NOT EXISTS idx_media_refs_evidence ON media_refs(evidence_id);
      CREATE INDEX IF NOT EXISTS idx_media_refs_media ON media_refs(media_id);
      CREATE INDEX IF NOT EXISTS idx_media_refs_scope ON media_refs(scope_type, scope_id, created_at);
    `;
