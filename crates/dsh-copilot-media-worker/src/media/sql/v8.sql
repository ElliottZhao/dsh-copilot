-- v8: persisted host-analyzer identity per analyzer kind (warm cache + provider switch detection).
CREATE TABLE media_analyzer_identities (
  kind TEXT PRIMARY KEY,
  analyzer_id TEXT NOT NULL,
  analyzer_version TEXT NOT NULL,
  analyzer_model TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
