CREATE TABLE IF NOT EXISTS media_embedding_index_meta (
  media_id TEXT PRIMARY KEY REFERENCES media_assets(media_id) ON DELETE CASCADE,
  index_id TEXT NOT NULL,
  index_version TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  embedding_key TEXT NOT NULL,
  model_json TEXT NOT NULL,
  dimension INTEGER NOT NULL CHECK(dimension > 0),
  text_version TEXT NOT NULL,
  dtype TEXT NOT NULL,
  provider TEXT NOT NULL,
  backend TEXT NOT NULL,
  batch_size INTEGER NOT NULL CHECK(batch_size > 0),
  document_count INTEGER NOT NULL CHECK(document_count >= 0),
  signature TEXT NOT NULL,
  built_at TEXT NOT NULL
);
  CREATE TABLE IF NOT EXISTS media_embedding_vectors (
  media_id TEXT NOT NULL REFERENCES media_assets(media_id) ON DELETE CASCADE,
  evidence_id TEXT NOT NULL REFERENCES media_evidence(evidence_id) ON DELETE CASCADE,
  embedding_key TEXT NOT NULL,
  input_kind TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  text_version TEXT NOT NULL,
  dimension INTEGER NOT NULL CHECK(dimension > 0),
  batch_size INTEGER NOT NULL CHECK(batch_size > 0),
  vector_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (media_id, evidence_id, embedding_key)
);
  CREATE INDEX IF NOT EXISTS idx_media_embedding_vectors_media_key ON media_embedding_vectors(media_id, embedding_key);
