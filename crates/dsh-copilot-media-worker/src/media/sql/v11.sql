-- v11: dedicated reconnaissance quota ledger and persistent queue accounting (Spec #55 / #60).
-- Additive only: existing jobs, snapshots, observations and raw evidence are untouched.
-- Each row is one owner quota scope for one media (turn scopes) or the owner aggregate
-- (session scopes, media_id = ''). `audio_ms`, `frames` and `speech_calls` hold admitted work
-- (reserved until the job settles, then released down to actual usage). `jobs` and `media` are
-- charged for accepted attempts only; a terminal deferred_budget job is never charged.
CREATE TABLE media_recon_ledger (
  scope_kind TEXT NOT NULL CHECK(scope_kind IN ('turn','session')),
  scope_id TEXT NOT NULL,
  media_id TEXT NOT NULL DEFAULT '',
  audio_ms INTEGER NOT NULL DEFAULT 0 CHECK(audio_ms >= 0),
  frames INTEGER NOT NULL DEFAULT 0 CHECK(frames >= 0),
  speech_calls INTEGER NOT NULL DEFAULT 0 CHECK(speech_calls >= 0),
  jobs INTEGER NOT NULL DEFAULT 0 CHECK(jobs >= 0),
  media INTEGER NOT NULL DEFAULT 0 CHECK(media IN (0,1)),
  observations INTEGER NOT NULL DEFAULT 0 CHECK(observations >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(scope_kind, scope_id, media_id)
);
CREATE INDEX idx_media_recon_ledger_scope ON media_recon_ledger(scope_kind, scope_id);
-- One row per accepted job settlement: prevents releasing the same reservation twice.
CREATE TABLE media_recon_ledger_settlements (
  job_id TEXT PRIMARY KEY REFERENCES media_recon_jobs(job_id) ON DELETE CASCADE,
  actual_audio_ms INTEGER NOT NULL DEFAULT 0 CHECK(actual_audio_ms >= 0),
  actual_frames INTEGER NOT NULL DEFAULT 0 CHECK(actual_frames >= 0),
  actual_speech_calls INTEGER NOT NULL DEFAULT 0 CHECK(actual_speech_calls >= 0),
  actual_observations INTEGER NOT NULL DEFAULT 0 CHECK(actual_observations >= 0),
  settled_at TEXT NOT NULL
);
