ALTER TABLE media_assets ADD COLUMN availability TEXT NOT NULL DEFAULT 'available';
  ALTER TABLE media_assets ADD COLUMN availability_reason TEXT;
  ALTER TABLE media_assets ADD COLUMN availability_checked_at TEXT;
  ALTER TABLE media_assets ADD COLUMN invalidated_at TEXT;
  ALTER TABLE media_sources ADD COLUMN mtime_ms INTEGER;
  ALTER TABLE media_sources ADD COLUMN availability_reason TEXT;
  ALTER TABLE media_sources ADD COLUMN availability_checked_at TEXT;
  CREATE TABLE media_cleanup_audit (
    audit_id TEXT PRIMARY KEY,
    media_id TEXT NOT NULL,
    trigger TEXT NOT NULL,
    outcome TEXT NOT NULL,
    removed_json TEXT NOT NULL,
    cache_removed_files INTEGER NOT NULL DEFAULT 0,
    cache_removed_bytes INTEGER NOT NULL DEFAULT 0,
    diagnostic_code TEXT,
    started_at TEXT NOT NULL,
    completed_at TEXT NOT NULL
  );
  CREATE INDEX idx_media_cleanup_audit_completed ON media_cleanup_audit(completed_at, audit_id);
  CREATE TABLE media_tombstones (
    media_id TEXT PRIMARY KEY,
    generation INTEGER NOT NULL CHECK(generation >= 1),
    audit_id TEXT NOT NULL,
    deleted_at TEXT NOT NULL
  );
