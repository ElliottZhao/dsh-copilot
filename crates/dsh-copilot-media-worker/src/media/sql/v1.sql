CREATE TABLE schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE media_assets (
    media_id TEXT PRIMARY KEY,
    content_hash TEXT NOT NULL UNIQUE,
    size_bytes INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL CHECK(duration_ms > 0),
    container_json TEXT NOT NULL,
    probe_backend TEXT NOT NULL,
    index_state TEXT NOT NULL DEFAULT 'structure_only',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE media_sources (
    source_id TEXT PRIMARY KEY,
    media_id TEXT NOT NULL REFERENCES media_assets(media_id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('local_path','dsh_attachment')),
    locator TEXT NOT NULL,
    attachment_id TEXT,
    display_name TEXT,
    size_bytes INTEGER NOT NULL,
    availability TEXT NOT NULL DEFAULT 'available',
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  );
  CREATE INDEX idx_media_sources_locator ON media_sources(kind, locator);
  CREATE INDEX idx_media_sources_media ON media_sources(media_id);
  CREATE TABLE media_streams (
    stream_id TEXT PRIMARY KEY,
    media_id TEXT NOT NULL REFERENCES media_assets(media_id) ON DELETE CASCADE,
    stream_index INTEGER NOT NULL,
    kind TEXT NOT NULL,
    codec TEXT NOT NULL,
    metadata_json TEXT NOT NULL,
    UNIQUE(media_id, stream_index)
  );
  CREATE TABLE media_evidence (
    evidence_id TEXT PRIMARY KEY,
    media_id TEXT NOT NULL REFERENCES media_assets(media_id) ON DELETE CASCADE,
    stream_id TEXT NOT NULL REFERENCES media_streams(stream_id) ON DELETE CASCADE,
    modality TEXT NOT NULL,
    kind TEXT NOT NULL,
    timing_kind TEXT NOT NULL CHECK(timing_kind IN ('point','interval')),
    at_ms INTEGER,
    at_pts INTEGER,
    at_frame_index INTEGER,
    start_ms INTEGER,
    end_ms INTEGER,
    tolerance_ms INTEGER,
    payload_json TEXT NOT NULL,
    confidence REAL NOT NULL CHECK(confidence >= 0 AND confidence <= 1),
    basis TEXT NOT NULL CHECK(basis IN ('observed','inferred')),
    analyzer_id TEXT NOT NULL,
    analyzer_version TEXT NOT NULL,
    analyzer_model TEXT,
    run_id TEXT NOT NULL,
    params_hash TEXT NOT NULL,
    derived_from_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    CHECK (
      (timing_kind = 'point' AND at_ms IS NOT NULL AND start_ms IS NULL AND end_ms IS NULL)
      OR (timing_kind = 'interval' AND start_ms IS NOT NULL AND end_ms IS NOT NULL AND end_ms > start_ms AND at_ms IS NULL)
    )
  );
  CREATE INDEX idx_media_evidence_media ON media_evidence(media_id, stream_id, start_ms, at_ms);
  CREATE INDEX idx_media_evidence_kind ON media_evidence(media_id, kind);
  CREATE TRIGGER media_evidence_no_update BEFORE UPDATE ON media_evidence
  BEGIN
    SELECT RAISE(ABORT, 'media evidence is immutable');
  END;
  CREATE TRIGGER media_evidence_no_delete BEFORE DELETE ON media_evidence
  WHEN EXISTS (SELECT 1 FROM media_assets WHERE media_id = OLD.media_id)
  BEGIN
    SELECT RAISE(ABORT, 'media evidence is immutable while its media exists');
  END;
  CREATE TABLE media_analysis_runs (
    run_id TEXT PRIMARY KEY,
    media_id TEXT NOT NULL REFERENCES media_assets(media_id) ON DELETE CASCADE,
    analyzer_id TEXT NOT NULL,
    analyzer_version TEXT NOT NULL,
    tier TEXT NOT NULL,
    status TEXT NOT NULL,
    evidence_count INTEGER NOT NULL DEFAULT 0,
    error_code TEXT,
    params_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_media_analysis_runs_media ON media_analysis_runs(media_id, created_at);
  CREATE TABLE media_coverage (
    coverage_id TEXT PRIMARY KEY,
    media_id TEXT NOT NULL REFERENCES media_assets(media_id) ON DELETE CASCADE,
    stream_id TEXT NOT NULL REFERENCES media_streams(stream_id) ON DELETE CASCADE,
    coverage_kind TEXT NOT NULL CHECK(coverage_kind IN ('analyzed','sampled')),
    modality TEXT NOT NULL,
    start_ms INTEGER NOT NULL,
    end_ms INTEGER NOT NULL,
    strategy TEXT NOT NULL,
    analyzer_id TEXT NOT NULL,
    analyzer_version TEXT NOT NULL,
    evidence_ids_json TEXT NOT NULL DEFAULT '[]',
    representative_frames_json TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL,
    CHECK(start_ms >= 0 AND end_ms > start_ms)
  );
  CREATE INDEX idx_media_coverage_media ON media_coverage(media_id, stream_id, start_ms);
  CREATE TABLE sampling_plans (
    plan_id TEXT PRIMARY KEY,
    media_id TEXT NOT NULL REFERENCES media_assets(media_id) ON DELETE CASCADE,
    stream_id TEXT,
    window_start_ms INTEGER,
    window_end_ms INTEGER,
    fps REAL,
    width INTEGER,
    height INTEGER,
    crop_json TEXT,
    budget_json TEXT,
    reason TEXT,
    params_hash TEXT,
    plan_version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  CREATE TABLE media_requests (
    request_id TEXT PRIMARY KEY,
    media_id TEXT NOT NULL REFERENCES media_assets(media_id) ON DELETE CASCADE,
    tool TEXT NOT NULL,
    status TEXT NOT NULL,
    requested_ms_json TEXT,
    delivered_json TEXT,
    coverage_unknown INTEGER NOT NULL DEFAULT 0,
    error_code TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE media_tasks (
    task_id TEXT PRIMARY KEY,
    media_id TEXT REFERENCES media_assets(media_id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('queued','probing','indexing','analyzing','complete','partial','failed','cancelled')),
    spec_hash TEXT NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    progress REAL NOT NULL DEFAULT 0,
    diagnostic_code TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  INSERT INTO schema_meta(key, value) VALUES ('schema_version', '1');
  INSERT INTO schema_meta(key, value) VALUES ('created_by', 'dsh-copilot-media');
  INSERT INTO schema_meta(key, value) VALUES ('evidence_policy', 'append-only');
