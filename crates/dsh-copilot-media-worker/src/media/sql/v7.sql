-- v7: additive sampling-policy fields and reserved default-reconnaissance tables.
-- Default reconnaissance orchestration is delivered by Spec #55 tickets; #75 owns storage only.
ALTER TABLE sampling_plans ADD COLUMN policy TEXT;
ALTER TABLE sampling_plans ADD COLUMN policy_version INTEGER;
ALTER TABLE sampling_plans ADD COLUMN derived_from_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE sampling_plans ADD COLUMN base_frame_evidence_id TEXT;
CREATE TABLE media_recon_jobs (
  job_id TEXT PRIMARY KEY,
  media_id TEXT NOT NULL REFERENCES media_assets(media_id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK(status IN ('queued','running','complete','partial','failed','cancelled')),
  range_start_ms INTEGER NOT NULL,
  range_end_ms INTEGER NOT NULL,
  policy TEXT NOT NULL,
  policy_version INTEGER NOT NULL DEFAULT 1,
  snapshot_id TEXT,
  diagnostic_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(range_end_ms > range_start_ms)
);
CREATE INDEX idx_media_recon_jobs_media ON media_recon_jobs(media_id, created_at);
CREATE TABLE media_recon_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  media_id TEXT NOT NULL REFERENCES media_assets(media_id) ON DELETE CASCADE,
  range_start_ms INTEGER NOT NULL,
  range_end_ms INTEGER NOT NULL,
  coverage_json TEXT NOT NULL,
  missing_json TEXT NOT NULL DEFAULT '[]',
  captured_at TEXT NOT NULL
);
CREATE INDEX idx_media_recon_snapshots_media ON media_recon_snapshots(media_id, captured_at);
