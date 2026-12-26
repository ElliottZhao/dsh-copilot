-- v10: additive reconnaissance ownership, observations and snapshot projections (Spec #55 / #57).
-- Rebuild the v7 reserved job table to widen its status set and add owner/plan/sampled/usage
-- columns while preserving every legacy row. No earlier migration or evidence row is rewritten.
CREATE TABLE media_recon_jobs_v10 (
  job_id TEXT PRIMARY KEY,
  media_id TEXT NOT NULL REFERENCES media_assets(media_id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK(status IN ('queued','running','complete','partial','unavailable','failed','cancelled','deferred_budget')),
  range_start_ms INTEGER NOT NULL,
  range_end_ms INTEGER NOT NULL,
  policy TEXT NOT NULL,
  policy_version INTEGER NOT NULL DEFAULT 1,
  snapshot_id TEXT,
  diagnostic_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL DEFAULT 'legacy',
  owner_session_id TEXT,
  owner_instance_id TEXT,
  owner_turn_id TEXT,
  owner_origin TEXT NOT NULL DEFAULT 'fresh' CHECK(owner_origin IN ('fresh','fork','resume','subagent')),
  owner_parent_session_id TEXT,
  origin TEXT NOT NULL DEFAULT 'explicit' CHECK(origin IN ('explicit','automatic')),
  reason TEXT,
  idempotency_key TEXT,
  content_hash TEXT NOT NULL DEFAULT '',
  plan_json TEXT NOT NULL DEFAULT '{}',
  sampled_json TEXT NOT NULL DEFAULT '{}',
  reserved_json TEXT NOT NULL DEFAULT '{}',
  used_json TEXT NOT NULL DEFAULT '{}',
  priority INTEGER NOT NULL DEFAULT 100,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 1,
  lease_until TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  cancel_reason TEXT,
  queued_at TEXT,
  started_at TEXT,
  finished_at TEXT,
  snapshot_revision INTEGER NOT NULL DEFAULT 0,
  grant_id TEXT REFERENCES media_access_grants(grant_id) ON DELETE SET NULL,
  CHECK(range_end_ms > range_start_ms)
);
INSERT INTO media_recon_jobs_v10(job_id, media_id, status, range_start_ms, range_end_ms, policy, policy_version, snapshot_id, diagnostic_code, created_at, updated_at, owner_principal_id, origin)
SELECT job_id, media_id, status, range_start_ms, range_end_ms, policy, policy_version, snapshot_id, diagnostic_code, created_at, updated_at, 'legacy', 'explicit' FROM media_recon_jobs;
DROP TABLE media_recon_jobs;
ALTER TABLE media_recon_jobs_v10 RENAME TO media_recon_jobs;
CREATE INDEX idx_media_recon_jobs_media ON media_recon_jobs(media_id, created_at);
CREATE INDEX idx_media_recon_jobs_status ON media_recon_jobs(status, priority, queued_at);
CREATE INDEX idx_media_recon_jobs_owner ON media_recon_jobs(owner_session_id, owner_instance_id, status);
CREATE UNIQUE INDEX idx_media_recon_jobs_idempotency ON media_recon_jobs(idempotency_key) WHERE idempotency_key IS NOT NULL;

ALTER TABLE media_recon_snapshots ADD COLUMN job_id TEXT REFERENCES media_recon_jobs(job_id) ON DELETE CASCADE;
ALTER TABLE media_recon_snapshots ADD COLUMN status TEXT NOT NULL DEFAULT 'complete';
ALTER TABLE media_recon_snapshots ADD COLUMN sampled_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE media_recon_snapshots ADD COLUMN limits_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE media_recon_snapshots ADD COLUMN reconnaissance_json TEXT;
ALTER TABLE media_recon_snapshots ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
CREATE INDEX idx_media_recon_snapshots_job ON media_recon_snapshots(job_id, revision);

-- Structured observations are immutable like evidence; the owner-scoped job is the only reader.
-- No free-text summary table or column is introduced: the main agent writes any overview.
CREATE TABLE media_recon_observations (
  observation_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES media_recon_jobs(job_id) ON DELETE CASCADE,
  media_id TEXT NOT NULL REFERENCES media_assets(media_id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('transcript','frame','frame_observation','subtitle_text','ocr_text','audio_tag','scene','speaker')),
  stream_id TEXT,
  start_ms INTEGER,
  end_ms INTEGER,
  at_ms INTEGER,
  text TEXT,
  text_provenance TEXT CHECK(text_provenance IS NULL OR text_provenance IN ('system','untrusted_media')),
  text_truncated INTEGER,
  label TEXT,
  label_provenance TEXT CHECK(label_provenance IS NULL OR label_provenance IN ('system','untrusted_media')),
  label_truncated INTEGER,
  evidence_ids_json TEXT NOT NULL DEFAULT '[]',
  artifact_id TEXT,
  basis TEXT NOT NULL CHECK(basis IN ('observed','inferred')),
  verification TEXT NOT NULL CHECK(verification IN ('audio_confirmed','frame_confirmed','unconfirmed')),
  analyzer TEXT NOT NULL,
  model TEXT,
  version TEXT NOT NULL,
  run_id TEXT,
  source_stream TEXT NOT NULL CHECK(source_stream IN ('audio','video','subtitle','metadata','unknown')),
  created_at TEXT NOT NULL,
  UNIQUE(job_id, ordinal)
);
CREATE INDEX idx_media_recon_observations_media ON media_recon_observations(media_id, created_at);
CREATE TRIGGER media_recon_observations_no_update BEFORE UPDATE ON media_recon_observations
BEGIN
  SELECT RAISE(ABORT, 'recon observations are immutable');
END;
CREATE TRIGGER media_recon_observations_no_delete BEFORE DELETE ON media_recon_observations
WHEN EXISTS (SELECT 1 FROM media_assets WHERE media_id = OLD.media_id)
BEGIN
  SELECT RAISE(ABORT, 'recon observations are immutable while their media exists');
END;
