-- v9: durable media access grants (Spec #55 / #56).
-- A grant is separate from current-turn source provenance: it binds a host-resolved principal and
-- live session lineage (session + instance + origin) to one registered source and its asset, a
-- closed set of operations and an expiry, and can be revoked without deleting earlier evidence.
CREATE TABLE media_access_grants (
  grant_id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK(scope IN ('interactive','job')),
  principal_id TEXT NOT NULL,
  principal_kind TEXT NOT NULL,
  session_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  lineage_origin TEXT NOT NULL CHECK(lineage_origin IN ('fresh','fork','resume','subagent')),
  parent_session_id TEXT,
  media_id TEXT NOT NULL REFERENCES media_assets(media_id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES media_sources(source_id) ON DELETE CASCADE,
  content_hash TEXT NOT NULL,
  ops_json TEXT NOT NULL,
  issued_at_ms INTEGER NOT NULL,
  renewed_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  revoked_at_ms INTEGER,
  job_id TEXT,
  parent_grant_id TEXT REFERENCES media_access_grants(grant_id) ON DELETE CASCADE,
  CHECK(expires_at_ms > issued_at_ms),
  CHECK((scope = 'interactive' AND job_id IS NULL AND parent_grant_id IS NULL)
     OR (scope = 'job' AND job_id IS NOT NULL AND parent_grant_id IS NOT NULL))
);
CREATE INDEX idx_media_access_grants_lookup
  ON media_access_grants(media_id, principal_id, session_id, instance_id, lineage_origin, scope, expires_at_ms);
CREATE UNIQUE INDEX idx_media_access_grants_one_interactive
  ON media_access_grants(principal_id, session_id, instance_id, lineage_origin, COALESCE(parent_session_id, ''), media_id, source_id)
  WHERE scope = 'interactive' AND revoked_at_ms IS NULL;
CREATE UNIQUE INDEX idx_media_access_grants_one_job
  ON media_access_grants(job_id) WHERE scope = 'job';
CREATE INDEX idx_media_access_grants_parent ON media_access_grants(parent_grant_id);
