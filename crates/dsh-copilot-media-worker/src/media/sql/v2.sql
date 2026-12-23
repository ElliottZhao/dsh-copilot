ALTER TABLE media_requests ADD COLUMN requested_hash TEXT;
  ALTER TABLE media_requests ADD COLUMN reused INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX idx_media_requests_media ON media_requests(media_id, created_at);
  CREATE INDEX idx_media_requests_hash ON media_requests(media_id, tool, requested_hash);
  CREATE TABLE media_speech_jobs (
    job_id TEXT PRIMARY KEY,
    media_id TEXT NOT NULL REFERENCES media_assets(media_id) ON DELETE CASCADE,
    stream_id TEXT NOT NULL REFERENCES media_streams(stream_id) ON DELETE CASCADE,
    analyzer_id TEXT NOT NULL,
    analyzer_version TEXT NOT NULL,
    analyzer_model TEXT NOT NULL,
    params_hash TEXT NOT NULL,
    spec_hash TEXT NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    run_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('queued','running','partial','complete','failed','cancelled')),
    progress REAL NOT NULL DEFAULT 0 CHECK(progress >= 0 AND progress <= 1),
    diagnostic_code TEXT,
    windows_json TEXT NOT NULL,
    evidence_ids_json TEXT NOT NULL DEFAULT '[]',
    calls_made INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
  );
  CREATE INDEX idx_media_speech_jobs_media ON media_speech_jobs(media_id, created_at);
  CREATE INDEX idx_media_speech_jobs_status ON media_speech_jobs(status);
