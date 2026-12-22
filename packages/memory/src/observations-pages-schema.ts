/** Schema v10 additive DDL for derived observations, pages and page revisions (T10 / #47). Appended to the single v9->v10 migration only. */
export const OBSERVATIONS_PAGES_SCHEMA_V10_SQL = `
CREATE TABLE IF NOT EXISTS observations (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  task_id TEXT,
  statement TEXT NOT NULL,
  statement_hash TEXT NOT NULL,
  evidence_ids_json TEXT NOT NULL DEFAULT '[]',
  contradiction_evidence_ids_json TEXT NOT NULL DEFAULT '[]',
  quote_refs_json TEXT NOT NULL DEFAULT '[]',
  support_count_distinct INTEGER NOT NULL DEFAULT 0,
  contradiction_count INTEGER NOT NULL DEFAULT 0,
  independent_source_count INTEGER NOT NULL DEFAULT 0,
  first_seen_at TEXT,
  last_seen_at TEXT,
  stale INTEGER NOT NULL DEFAULT 0,
  stale_reason TEXT,
  derived INTEGER NOT NULL DEFAULT 1 CHECK (derived = 1),
  generator_version TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  sensitivity TEXT NOT NULL DEFAULT 'normal',
  retention_policy TEXT NOT NULL DEFAULT 'evidence-30d',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(scope_type, scope_id, statement_hash)
);
CREATE INDEX IF NOT EXISTS idx_observations_scope ON observations(scope_type, scope_id, stale);
CREATE INDEX IF NOT EXISTS idx_observations_updated ON observations(updated_at);
CREATE TABLE IF NOT EXISTS pages (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  name TEXT NOT NULL,
  question TEXT,
  folder TEXT,
  content TEXT NOT NULL DEFAULT '',
  citations_json TEXT NOT NULL DEFAULT '[]',
  version INTEGER NOT NULL DEFAULT 1,
  as_of TEXT,
  stale INTEGER NOT NULL DEFAULT 0,
  stale_reason TEXT,
  refreshed_at TEXT,
  generated_by TEXT NOT NULL DEFAULT 'page_refresh',
  user_edited INTEGER NOT NULL DEFAULT 0,
  derived INTEGER NOT NULL DEFAULT 1 CHECK (derived = 1),
  generator_version TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  sensitivity TEXT NOT NULL DEFAULT 'normal',
  retention_policy TEXT NOT NULL DEFAULT 'evidence-30d',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(scope_type, scope_id, name)
);
CREATE INDEX IF NOT EXISTS idx_pages_scope ON pages(scope_type, scope_id, stale);
CREATE INDEX IF NOT EXISTS idx_pages_folder ON pages(scope_type, scope_id, folder);
CREATE TABLE IF NOT EXISTS page_revisions (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL REFERENCES pages(id),
  revision INTEGER NOT NULL,
  content TEXT NOT NULL,
  citations_json TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL,
  edited_by TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(page_id, revision)
);
CREATE INDEX IF NOT EXISTS idx_page_revisions_page ON page_revisions(page_id, revision);
`;
