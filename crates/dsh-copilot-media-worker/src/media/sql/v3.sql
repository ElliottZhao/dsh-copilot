ALTER TABLE sampling_plans ADD COLUMN modality TEXT;
  ALTER TABLE sampling_plans ADD COLUMN executed INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sampling_plans ADD COLUMN request_id TEXT;
  CREATE INDEX idx_sampling_plans_media ON sampling_plans(media_id, created_at);
  CREATE TABLE media_inspect_frames (
    artifact_id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL,
    request_key TEXT NOT NULL,
    media_id TEXT NOT NULL REFERENCES media_assets(media_id) ON DELETE CASCADE,
    stream_id TEXT NOT NULL REFERENCES media_streams(stream_id) ON DELETE CASCADE,
    evidence_id TEXT NOT NULL,
    plan_id TEXT NOT NULL,
    at_ms INTEGER NOT NULL,
    pts INTEGER NOT NULL,
    frame_index INTEGER,
    target_ms INTEGER,
    media_type TEXT NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    byte_length INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    file_name TEXT NOT NULL,
    analyzer_id TEXT NOT NULL,
    analyzer_version TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_inspect_frames_key ON media_inspect_frames(media_id, request_key, batch_id);
  CREATE INDEX idx_inspect_frames_evidence ON media_inspect_frames(evidence_id);
  CREATE TABLE IF NOT EXISTS media_search_index_meta (
  media_id TEXT PRIMARY KEY REFERENCES media_assets(media_id) ON DELETE CASCADE,
  index_id TEXT NOT NULL,
  index_version TEXT NOT NULL,
  tokenizer_id TEXT NOT NULL,
  tokenizer_version TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  document_count INTEGER NOT NULL CHECK(document_count >= 0),
  signature TEXT NOT NULL,
  built_at TEXT NOT NULL
);
  CREATE VIRTUAL TABLE media_search_fts USING fts5(tokens, evidence_id UNINDEXED, media_id UNINDEXED, tokenize = 'unicode61 remove_diacritics 2');
