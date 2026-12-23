CREATE TABLE media_music_works (
    music_work_id TEXT PRIMARY KEY,
    title TEXT,
    creators_json TEXT NOT NULL,
    source_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE media_music_recordings (
    recording_id TEXT PRIMARY KEY,
    music_work_id TEXT REFERENCES media_music_works(music_work_id) ON DELETE SET NULL,
    title TEXT,
    performers_json TEXT NOT NULL,
    source_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_media_music_recordings_work ON media_music_recordings(music_work_id);
  CREATE TABLE media_music_recording_links (
    link_id TEXT PRIMARY KEY,
    recording_id TEXT NOT NULL REFERENCES media_music_recordings(recording_id) ON DELETE CASCADE,
    media_id TEXT NOT NULL REFERENCES media_assets(media_id) ON DELETE CASCADE,
    stream_id TEXT,
    start_ms INTEGER,
    end_ms INTEGER,
    source_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_media_music_recording_links_media ON media_music_recording_links(media_id);
  CREATE INDEX idx_media_music_recording_links_recording ON media_music_recording_links(recording_id);
  CREATE TABLE media_diarization_jobs (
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
    status TEXT NOT NULL CHECK(status IN ('queued','running','complete','failed','cancelled')),
    progress REAL NOT NULL DEFAULT 0 CHECK(progress >= 0 AND progress <= 1),
    diagnostic_code TEXT,
    range_start_ms INTEGER NOT NULL,
    range_end_ms INTEGER NOT NULL,
    evidence_ids_json TEXT NOT NULL DEFAULT '[]',
    alignment_ids_json TEXT NOT NULL DEFAULT '[]',
    calls_made INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    CHECK(range_end_ms > range_start_ms)
  );
  CREATE INDEX idx_media_diarization_jobs_media ON media_diarization_jobs(media_id, created_at);
  CREATE INDEX idx_media_diarization_jobs_status ON media_diarization_jobs(status);
