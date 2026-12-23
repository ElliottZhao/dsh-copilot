
      CREATE TABLE deletion_audit (
        id TEXT PRIMARY KEY,
        commitment_id TEXT NOT NULL UNIQUE,
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        reason_code TEXT NOT NULL,
        outcome TEXT NOT NULL,
        deleted_at TEXT NOT NULL,
        counts_json TEXT NOT NULL
      );
      CREATE INDEX idx_deletion_audit_deleted_at ON deletion_audit(deleted_at);
      CREATE TABLE export_copies (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        schema_version INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size INTEGER NOT NULL,
        summary_json TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX idx_export_copies_created ON export_copies(created_at);
    