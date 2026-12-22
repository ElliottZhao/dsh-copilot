/** Plugin-owned single-file SQLite store: explicit schema version, ordered migration v1 and append-only evidence. */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { MediaError } from './contracts.ts';
import { openSqliteDatabase, type SqliteDatabase } from './sqlite.ts';

export const CURRENT_MEDIA_SCHEMA_VERSION = 5;
export const WAL_AUTOCHECKPOINT_PAGES = 512;
const MEDIA_SEARCH_FTS_SQL = `CREATE VIRTUAL TABLE media_search_fts USING fts5(tokens, evidence_id UNINDEXED, media_id UNINDEXED, tokenize = 'unicode61 remove_diacritics 2');`;
const MEDIA_SEARCH_META_SQL = `CREATE TABLE IF NOT EXISTS media_search_index_meta (
  media_id TEXT PRIMARY KEY REFERENCES media_assets(media_id) ON DELETE CASCADE,
  index_id TEXT NOT NULL,
  index_version TEXT NOT NULL,
  tokenizer_id TEXT NOT NULL,
  tokenizer_version TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  document_count INTEGER NOT NULL CHECK(document_count >= 0),
  signature TEXT NOT NULL,
  built_at TEXT NOT NULL
);`;
const MEDIA_EMBEDDING_META_SQL = `CREATE TABLE IF NOT EXISTS media_embedding_index_meta (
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
);`;
const MEDIA_EMBEDDING_VECTORS_SQL = `CREATE TABLE IF NOT EXISTS media_embedding_vectors (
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
);`;
const MEDIA_EMBEDDING_VECTORS_INDEX_SQL = `CREATE INDEX IF NOT EXISTS idx_media_embedding_vectors_media_key ON media_embedding_vectors(media_id, embedding_key);`;

export interface MediaSchemaMigration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

const V1_SQL = `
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
`;

const V2_SQL = `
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
`;

const V3_SQL = `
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
  ${MEDIA_SEARCH_META_SQL}
  ${MEDIA_SEARCH_FTS_SQL}
`;

const V4_SQL = `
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
`;

const V5_SQL = `
  ${MEDIA_EMBEDDING_META_SQL}
  ${MEDIA_EMBEDDING_VECTORS_SQL}
  ${MEDIA_EMBEDDING_VECTORS_INDEX_SQL}
`;

export const MEDIA_SCHEMA_MIGRATIONS: readonly MediaSchemaMigration[] = Object.freeze([
  Object.freeze({ version: 1, name: 'media-tracer-schema-v1', sql: V1_SQL }),
  Object.freeze({ version: 2, name: 'media-speech-read-v2', sql: V2_SQL }),
  Object.freeze({ version: 3, name: 'media-search-and-inspect-v3', sql: V3_SQL }),
  Object.freeze({ version: 4, name: 'media-music-and-diarization-v4', sql: V4_SQL }),
  Object.freeze({ version: 5, name: 'media-embedding-index-v5', sql: V5_SQL }),
]);

export interface MediaAssetRow {
  readonly media_id: string;
  readonly content_hash: string;
  readonly size_bytes: number;
  readonly duration_ms: number;
  readonly container_json: string;
  readonly probe_backend: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface MediaStreamRow {
  readonly stream_id: string;
  readonly media_id: string;
  readonly stream_index: number;
  readonly kind: string;
  readonly codec: string;
  readonly metadata_json: string;
}

export interface MediaEvidenceRow {
  readonly evidence_id: string;
  readonly media_id: string;
  readonly stream_id: string;
  readonly modality: string;
  readonly kind: string;
  readonly timing_kind: 'point' | 'interval';
  readonly at_ms: number | null;
  readonly at_pts: number | null;
  readonly at_frame_index: number | null;
  readonly start_ms: number | null;
  readonly end_ms: number | null;
  readonly tolerance_ms: number | null;
  readonly payload_json: string;
  readonly confidence: number;
  readonly basis: string;
  readonly analyzer_id: string;
  readonly analyzer_version: string;
  readonly analyzer_model: string | null;
  readonly run_id: string;
  readonly params_hash: string;
  readonly derived_from_json: string;
  readonly created_at: string;
}

export interface MediaCoverageRow {
  readonly coverage_id: string;
  readonly media_id: string;
  readonly stream_id: string;
  readonly coverage_kind: 'analyzed' | 'sampled';
  readonly modality: string;
  readonly start_ms: number;
  readonly end_ms: number;
  readonly strategy: string;
  readonly analyzer_id: string;
  readonly analyzer_version: string;
  readonly evidence_ids_json: string;
  readonly representative_frames_json: string;
  readonly updated_at: string;
}

export interface MediaTaskRow {
  readonly task_id: string;
  readonly media_id: string | null;
  readonly kind: string;
  readonly status: string;
  readonly progress: number;
  readonly diagnostic_code: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface MediaAnalysisRunRow {
  readonly run_id: string;
  readonly media_id: string;
  readonly analyzer_id: string;
  readonly analyzer_version: string;
  readonly tier: string;
  readonly status: string;
  readonly evidence_count: number;
  readonly error_code: string | null;
  readonly params_hash: string;
  readonly created_at: string;
}

export interface MediaSourceWrite {
  readonly sourceId: string;
  readonly kind: 'local_path' | 'dsh_attachment';
  readonly locator: string;
  readonly attachmentId: string | null;
  readonly displayName: string | null;
  readonly sizeBytes: number;
}

export type MediaSpeechWindowStatus = 'pending' | 'complete' | 'failed';

export interface MediaSpeechWindow {
  readonly index: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly status: MediaSpeechWindowStatus;
  readonly evidenceIds?: readonly string[];
}

export interface MediaSpeechJobRow {
  readonly job_id: string;
  readonly media_id: string;
  readonly stream_id: string;
  readonly analyzer_id: string;
  readonly analyzer_version: string;
  readonly analyzer_model: string;
  readonly params_hash: string;
  readonly spec_hash: string;
  readonly idempotency_key: string;
  readonly run_id: string;
  readonly status: string;
  readonly progress: number;
  readonly diagnostic_code: string | null;
  readonly windows_json: string;
  readonly evidence_ids_json: string;
  readonly calls_made: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly started_at: string | null;
  readonly finished_at: string | null;
}

export interface MediaSpeechJobPatch {
  readonly status?: string;
  readonly progress?: number;
  readonly diagnostic_code?: string | null;
  readonly windows_json?: string;
  readonly evidence_ids_json?: string;
  readonly calls_made?: number;
  readonly started_at?: string | null;
  readonly finished_at?: string | null;
  readonly updated_at?: string;
}

export interface MediaDiarizationJobRow {
  readonly job_id: string;
  readonly media_id: string;
  readonly stream_id: string;
  readonly analyzer_id: string;
  readonly analyzer_version: string;
  readonly analyzer_model: string;
  readonly params_hash: string;
  readonly spec_hash: string;
  readonly idempotency_key: string;
  readonly run_id: string;
  readonly status: string;
  readonly progress: number;
  readonly diagnostic_code: string | null;
  readonly range_start_ms: number;
  readonly range_end_ms: number;
  readonly evidence_ids_json: string;
  readonly alignment_ids_json: string;
  readonly calls_made: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly started_at: string | null;
  readonly finished_at: string | null;
}

export interface MediaDiarizationJobPatch {
  readonly status?: string;
  readonly progress?: number;
  readonly diagnostic_code?: string | null;
  readonly evidence_ids_json?: string;
  readonly alignment_ids_json?: string;
  readonly calls_made?: number;
  readonly started_at?: string | null;
  readonly finished_at?: string | null;
  readonly updated_at?: string;
}

export interface MediaRequestRow {
  readonly request_id: string;
  readonly media_id: string;
  readonly tool: string;
  readonly status: string;
  readonly requested_ms_json: string | null;
  readonly delivered_json: string | null;
  readonly coverage_unknown: number;
  readonly error_code: string | null;
  readonly requested_hash: string | null;
  readonly reused: number;
  readonly created_at: string;
}

export interface MediaSearchIndexMetaRow {
  readonly media_id: string;
  readonly index_id: string;
  readonly index_version: string;
  readonly tokenizer_id: string;
  readonly tokenizer_version: string;
  readonly schema_version: number;
  readonly document_count: number;
  readonly signature: string;
  readonly built_at: string;
}

export interface MediaSearchIndexDocRow {
  readonly evidence_id: string;
  readonly tokens: string;
}

export interface MediaSearchIndexDocWrite {
  readonly evidenceId: string;
  readonly tokens: string;
}

export interface MediaEmbeddingIndexMetaRow {
  readonly media_id: string;
  readonly index_id: string;
  readonly index_version: string;
  readonly schema_version: number;
  readonly embedding_key: string;
  readonly model_json: string;
  readonly dimension: number;
  readonly text_version: string;
  readonly dtype: string;
  readonly provider: string;
  readonly backend: string;
  readonly batch_size: number;
  readonly document_count: number;
  readonly signature: string;
  readonly built_at: string;
}

export interface MediaEmbeddingVectorRow {
  readonly media_id: string;
  readonly evidence_id: string;
  readonly embedding_key: string;
  readonly input_kind: string;
  readonly input_hash: string;
  readonly text_version: string;
  readonly dimension: number;
  readonly batch_size: number;
  readonly vector_json: string;
  readonly created_at: string;
}

export interface MediaEmbeddingVectorWrite {
  readonly evidenceId: string;
  readonly embeddingKey: string;
  readonly inputKind: string;
  readonly inputHash: string;
  readonly textVersion: string;
  readonly dimension: number;
  readonly batchSize: number;
  readonly vectorJson: string;
  readonly createdAt: string;
}

export interface MediaRequestWrite {
  readonly requestId: string;
  readonly mediaId: string;
  readonly tool: string;
  readonly status: string;
  readonly requestedJson: string;
  readonly deliveredJson: string | null;
  readonly coverageUnknown: boolean;
  readonly errorCode: string | null;
  readonly requestedHash: string;
  readonly reused: boolean;
  readonly createdAt: string;
}

export interface MediaAssetBundle {
  readonly asset: MediaAssetRow;
  readonly source: MediaSourceWrite;
  readonly streams: readonly MediaStreamRow[];
  readonly evidence: readonly MediaEvidenceRow[];
  readonly coverage: readonly MediaCoverageRow[];
  readonly analysisRuns: readonly MediaAnalysisRunRow[];
}

export interface MediaSamplingPlanRow {
  readonly plan_id: string;
  readonly media_id: string;
  readonly stream_id: string | null;
  readonly modality: string | null;
  readonly window_start_ms: number | null;
  readonly window_end_ms: number | null;
  readonly fps: number | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly crop_json: string | null;
  readonly budget_json: string | null;
  readonly reason: string | null;
  readonly params_hash: string | null;
  readonly plan_version: number;
  readonly executed: number;
  readonly request_id: string | null;
  readonly created_at: string;
}

export interface MediaMusicWorkRow {
  readonly music_work_id: string;
  readonly title: string | null;
  readonly creators_json: string;
  readonly source_json: string;
  readonly created_at: string;
}

export interface MediaMusicRecordingRow {
  readonly recording_id: string;
  readonly music_work_id: string | null;
  readonly title: string | null;
  readonly performers_json: string;
  readonly source_json: string;
  readonly created_at: string;
}

export interface MediaMusicRecordingLinkRow {
  readonly link_id: string;
  readonly recording_id: string;
  readonly media_id: string;
  readonly stream_id: string | null;
  readonly start_ms: number | null;
  readonly end_ms: number | null;
  readonly source_json: string;
  readonly created_at: string;
}

export interface MediaInspectFrameRow {
  readonly artifact_id: string;
  readonly batch_id: string;
  readonly request_key: string;
  readonly media_id: string;
  readonly stream_id: string;
  readonly evidence_id: string;
  readonly plan_id: string;
  readonly at_ms: number;
  readonly pts: number;
  readonly frame_index: number | null;
  readonly target_ms: number | null;
  readonly media_type: string;
  readonly width: number;
  readonly height: number;
  readonly byte_length: number;
  readonly sha256: string;
  readonly file_name: string;
  readonly analyzer_id: string;
  readonly analyzer_version: string;
  readonly created_at: string;
}

export interface MediaInspectBundle {
  readonly updatedAt: string;
  readonly plans: readonly MediaSamplingPlanRow[];
  readonly evidence: readonly MediaEvidenceRow[];
  readonly coverage: readonly MediaCoverageRow[];
  readonly frames: readonly MediaInspectFrameRow[];
  readonly request: MediaRequestWrite | null;
}

function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  return fallback;
}

/** Thin SQL wrapper with stable error mapping. It never exposes raw SQLite errors (which may carry paths). */
export class MediaStore {
  readonly file: string;
  readonly backend = 'node:sqlite';
  readonly journalMode: string;
  readonly schemaVersion: number;
  private readonly db: SqliteDatabase;
  private closed = false;
  private depth = 0;

  constructor(file: string, options: { readonly busyTimeoutMs: number }) {
    this.file = file;
    try {
      mkdirSync(dirname(file), { recursive: true });
    } catch {
      throw new MediaError('MEDIA_STORE_UNAVAILABLE', 'media data directory is unavailable');
    }
    let db: SqliteDatabase;
    try {
      db = openSqliteDatabase(file).db;
    } catch {
      throw new MediaError('MEDIA_STORE_UNAVAILABLE', 'media store could not be opened');
    }
    try {
      const journal = db.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode?: unknown } | undefined;
      this.journalMode = typeof journal?.journal_mode === 'string' ? journal.journal_mode.toLowerCase() : 'unknown';
      db.exec('PRAGMA synchronous = NORMAL');
      db.exec('PRAGMA foreign_keys = ON');
      db.exec(`PRAGMA busy_timeout = ${options.busyTimeoutMs}`);
      db.exec(`PRAGMA wal_autocheckpoint = ${WAL_AUTOCHECKPOINT_PAGES}`);
      this.schemaVersion = this.migrate(db);
    } catch (error) {
      try { db.close(); } catch { /* best effort */ }
      if (error instanceof MediaError) throw error;
      throw new MediaError('MEDIA_STORE_UNAVAILABLE', 'media store initialization failed');
    }
    this.db = db;
  }

  private migrate(db: SqliteDatabase): number {
    let expected = 0;
    for (const migration of MEDIA_SCHEMA_MIGRATIONS) {
      if (migration.version !== expected + 1) {
        throw new MediaError('MEDIA_MIGRATION_FAILED', 'media schema migrations are not contiguously ordered');
      }
      expected = migration.version;
    }
    if (expected !== CURRENT_MEDIA_SCHEMA_VERSION) {
      throw new MediaError('MEDIA_MIGRATION_FAILED', 'media schema migration manifest does not reach the supported version');
    }
    const row = db.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined;
    let version = asNumber(row?.user_version, 0);
    if (version > CURRENT_MEDIA_SCHEMA_VERSION) {
      throw new MediaError('MEDIA_MIGRATION_FAILED', 'media store schema is newer than this plugin supports');
    }
    if (version === CURRENT_MEDIA_SCHEMA_VERSION) { this.ensureAdditiveInspectObjects(db); return version; }
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const migration of MEDIA_SCHEMA_MIGRATIONS) {
        if (migration.version <= version) continue;
        if (migration.version !== version + 1) {
          throw new MediaError('MEDIA_MIGRATION_FAILED', 'media schema migration is out of order');
        }
        db.exec(migration.sql);
        db.exec(`PRAGMA user_version = ${migration.version}`);
        version = migration.version;
      }
      try {
        db.prepare('INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)').run('schema_version', String(version));
      } catch { /* schema_meta is diagnostic only; PRAGMA user_version remains authoritative */ }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve the migration diagnostic */ }
      if (error instanceof MediaError) throw error;
      throw new MediaError('MEDIA_MIGRATION_FAILED', 'media schema migration failed');
    }
    this.ensureAdditiveInspectObjects(db);
    return version;
  }

  /** Repair the additive v3 inspect objects for databases that were already at the old v3 FTS-only schema. */
  private ensureAdditiveInspectObjects(db: SqliteDatabase): void {
    try {
      const rows = db.prepare('PRAGMA table_info(sampling_plans)').all() as { name?: unknown }[];
      const columns = new Set(rows.map((row) => typeof row.name === 'string' ? row.name : ''));
      if (!columns.has('modality')) db.exec('ALTER TABLE sampling_plans ADD COLUMN modality TEXT');
      if (!columns.has('executed')) db.exec('ALTER TABLE sampling_plans ADD COLUMN executed INTEGER NOT NULL DEFAULT 0');
      if (!columns.has('request_id')) db.exec('ALTER TABLE sampling_plans ADD COLUMN request_id TEXT');
      db.exec('CREATE INDEX IF NOT EXISTS idx_sampling_plans_media ON sampling_plans(media_id, created_at)');
      db.exec(`CREATE TABLE IF NOT EXISTS media_inspect_frames (
        artifact_id TEXT PRIMARY KEY, batch_id TEXT NOT NULL, request_key TEXT NOT NULL,
        media_id TEXT NOT NULL REFERENCES media_assets(media_id) ON DELETE CASCADE,
        stream_id TEXT NOT NULL REFERENCES media_streams(stream_id) ON DELETE CASCADE,
        evidence_id TEXT NOT NULL, plan_id TEXT NOT NULL, at_ms INTEGER NOT NULL, pts INTEGER NOT NULL,
        frame_index INTEGER, target_ms INTEGER, media_type TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL,
        byte_length INTEGER NOT NULL, sha256 TEXT NOT NULL, file_name TEXT NOT NULL,
        analyzer_id TEXT NOT NULL, analyzer_version TEXT NOT NULL, created_at TEXT NOT NULL
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_inspect_frames_key ON media_inspect_frames(media_id, request_key, batch_id)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_inspect_frames_evidence ON media_inspect_frames(evidence_id)');
    } catch { throw new MediaError('MEDIA_MIGRATION_FAILED', 'media store additive schema repair failed'); }
  }

  private assertOpen(): void {
    if (this.closed) throw new MediaError('MEDIA_STORE_UNAVAILABLE', 'media store is closed');
  }

  private write<T>(operation: () => T): T {
    this.assertOpen();
    try {
      if (this.depth === 0) this.db.exec('BEGIN IMMEDIATE');
      this.depth += 1;
      try {
        const value = operation();
        this.depth -= 1;
        if (this.depth === 0) this.db.exec('COMMIT');
        return value;
      } catch (error) {
        this.depth -= 1;
        if (this.depth === 0) {
          try { this.db.exec('ROLLBACK'); } catch { /* preserve original failure */ }
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof MediaError) throw error;
      throw new MediaError('MEDIA_WRITE_FAILED', 'media store write failed', { cause: error });
    }
  }

  transaction<T>(operation: () => T): T {
    return this.write(operation);
  }

  private query<T>(operation: () => T): T {
    this.assertOpen();
    try { return operation(); }
    catch (error) {
      if (error instanceof MediaError) throw error;
      throw new MediaError('MEDIA_STORE_UNAVAILABLE', 'media store read failed');
    }
  }

  findAssetByHash(hash: string): MediaAssetRow | undefined {
    return this.query(() => this.db.prepare('SELECT * FROM media_assets WHERE content_hash = ?').get(hash) as MediaAssetRow | undefined);
  }

  getAsset(mediaId: string): MediaAssetRow | undefined {
    return this.query(() => this.db.prepare('SELECT * FROM media_assets WHERE media_id = ?').get(mediaId) as MediaAssetRow | undefined);
  }

  listAssets(): MediaAssetRow[] {
    return this.query(() => this.db.prepare('SELECT * FROM media_assets ORDER BY created_at ASC, media_id ASC').all() as MediaAssetRow[]);
  }

  listStreams(mediaId: string): MediaStreamRow[] {
    return this.query(() => this.db.prepare('SELECT * FROM media_streams WHERE media_id = ? ORDER BY stream_index ASC').all(mediaId) as MediaStreamRow[]);
  }

  listEvidence(mediaId: string): MediaEvidenceRow[] {
    return this.query(() => this.db.prepare('SELECT * FROM media_evidence WHERE media_id = ? ORDER BY COALESCE(start_ms, at_ms) ASC, evidence_id ASC').all(mediaId) as MediaEvidenceRow[]);
  }

  /** Authoritative evidence in insertion order (used only to pick the most recent alignment/annotation per transcript). */
  listEvidenceByInsertion(mediaId: string): MediaEvidenceRow[] {
    return this.query(() => this.db.prepare('SELECT * FROM media_evidence WHERE media_id = ? ORDER BY rowid ASC').all(mediaId) as MediaEvidenceRow[]);
  }

  getEvidence(evidenceId: string): MediaEvidenceRow | undefined {
    return this.query(() => this.db.prepare('SELECT * FROM media_evidence WHERE evidence_id = ?').get(evidenceId) as MediaEvidenceRow | undefined);
  }

  listAnalysisRuns(mediaId: string): MediaAnalysisRunRow[] {
    return this.query(() => this.db.prepare('SELECT * FROM media_analysis_runs WHERE media_id = ? ORDER BY created_at ASC, run_id ASC').all(mediaId) as MediaAnalysisRunRow[]);
  }

  listCoverage(mediaId: string): MediaCoverageRow[] {
    return this.query(() => this.db.prepare('SELECT * FROM media_coverage WHERE media_id = ? ORDER BY stream_id ASC, start_ms ASC, coverage_id ASC').all(mediaId) as MediaCoverageRow[]);
  }

  listSources(mediaId: string): { source_id: string; kind: string; locator: string; attachment_id: string | null; display_name: string | null; size_bytes: number; availability: string; first_seen_at: string; last_seen_at: string }[] {
    return this.query(() => this.db.prepare('SELECT source_id, kind, locator, attachment_id, display_name, size_bytes, availability, first_seen_at, last_seen_at FROM media_sources WHERE media_id = ? ORDER BY first_seen_at ASC').all(mediaId) as never);
  }

  listTasks(limit = 20): MediaTaskRow[] {
    const bounded = Math.max(1, Math.min(100, Math.trunc(limit)));
    return this.query(() => this.db.prepare('SELECT * FROM media_tasks ORDER BY created_at DESC LIMIT ?').all(bounded) as MediaTaskRow[]);
  }

  getCounts(): { assets: number; streams: number; evidence: number; coverage: number; tasks: number; requests: number } {
    return this.query(() => {
      const count = (table: string): number => asNumber((this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n?: unknown } | undefined)?.n, 0);
      return { assets: count('media_assets'), streams: count('media_streams'), evidence: count('media_evidence'), coverage: count('media_coverage'), tasks: count('media_tasks') + count('media_speech_jobs') + count('media_diarization_jobs'), requests: count('media_requests') };
    });
  }

  listSpeechJobs(mediaId: string | undefined = undefined, limit = 100): MediaSpeechJobRow[] {
    const bounded = Math.max(1, Math.min(500, Math.trunc(limit)));
    return this.query(() => mediaId === undefined
      ? this.db.prepare('SELECT * FROM media_speech_jobs ORDER BY rowid DESC LIMIT ?').all(bounded) as MediaSpeechJobRow[]
      : this.db.prepare('SELECT * FROM media_speech_jobs WHERE media_id = ? ORDER BY rowid DESC LIMIT ?').all(mediaId, bounded) as MediaSpeechJobRow[]);
  }

  getSpeechJob(jobId: string): MediaSpeechJobRow | undefined {
    return this.query(() => this.db.prepare('SELECT * FROM media_speech_jobs WHERE job_id = ?').get(jobId) as MediaSpeechJobRow | undefined);
  }

  findSpeechJobByKey(idempotencyKey: string): MediaSpeechJobRow | undefined {
    return this.query(() => this.db.prepare('SELECT * FROM media_speech_jobs WHERE idempotency_key = ?').get(idempotencyKey) as MediaSpeechJobRow | undefined);
  }

  countSpeechCalls(): number {
    return this.query(() => asNumber((this.db.prepare('SELECT COALESCE(SUM(calls_made), 0) AS n FROM media_speech_jobs').get() as { n?: unknown } | undefined)?.n, 0));
  }

  listDiarizationJobs(mediaId: string | undefined = undefined, limit = 100): MediaDiarizationJobRow[] {
    const bounded = Math.max(1, Math.min(500, Math.trunc(limit)));
    return this.query(() => mediaId === undefined
      ? this.db.prepare('SELECT * FROM media_diarization_jobs ORDER BY rowid DESC LIMIT ?').all(bounded) as MediaDiarizationJobRow[]
      : this.db.prepare('SELECT * FROM media_diarization_jobs WHERE media_id = ? ORDER BY rowid DESC LIMIT ?').all(mediaId, bounded) as MediaDiarizationJobRow[]);
  }

  getDiarizationJob(jobId: string): MediaDiarizationJobRow | undefined {
    return this.query(() => this.db.prepare('SELECT * FROM media_diarization_jobs WHERE job_id = ?').get(jobId) as MediaDiarizationJobRow | undefined);
  }

  findDiarizationJobByKey(idempotencyKey: string): MediaDiarizationJobRow | undefined {
    return this.query(() => this.db.prepare('SELECT * FROM media_diarization_jobs WHERE idempotency_key = ?').get(idempotencyKey) as MediaDiarizationJobRow | undefined);
  }

  countDiarizationCalls(): number {
    return this.query(() => asNumber((this.db.prepare('SELECT COALESCE(SUM(calls_made), 0) AS n FROM media_diarization_jobs').get() as { n?: unknown } | undefined)?.n, 0));
  }

  insertDiarizationJob(row: MediaDiarizationJobRow): void {
    this.write(() => {
      this.db.prepare(`INSERT INTO media_diarization_jobs(job_id, media_id, stream_id, analyzer_id, analyzer_version, analyzer_model, params_hash, spec_hash, idempotency_key, run_id, status, progress, diagnostic_code, range_start_ms, range_end_ms, evidence_ids_json, alignment_ids_json, calls_made, created_at, updated_at, started_at, finished_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        row.job_id, row.media_id, row.stream_id, row.analyzer_id, row.analyzer_version, row.analyzer_model, row.params_hash, row.spec_hash, row.idempotency_key, row.run_id, row.status, row.progress, row.diagnostic_code,
        row.range_start_ms, row.range_end_ms, row.evidence_ids_json, row.alignment_ids_json, row.calls_made, row.created_at, row.updated_at, row.started_at, row.finished_at,
      );
    });
  }

  private applyDiarizationJobPatch(jobId: string, patch: MediaDiarizationJobPatch): void {
    const assignments: string[] = [];
    const values: unknown[] = [];
    for (const key of ['status', 'progress', 'diagnostic_code', 'evidence_ids_json', 'alignment_ids_json', 'calls_made', 'started_at', 'finished_at', 'updated_at'] as const) {
      if (patch[key] === undefined) continue;
      assignments.push(`${key} = ?`);
      values.push(patch[key]);
    }
    if (assignments.length === 0) return;
    values.push(jobId);
    this.db.prepare(`UPDATE media_diarization_jobs SET ${assignments.join(', ')} WHERE job_id = ?`).run(...values);
  }

  updateDiarizationJob(jobId: string, patch: MediaDiarizationJobPatch): void {
    this.write(() => { this.applyDiarizationJobPatch(jobId, patch); });
  }

  /** Atomically append an analyzed range's speaker turns, alignment evidence, coverage and job checkpoint. */
  appendDiarizationResult(jobId: string, evidence: readonly MediaEvidenceRow[], alignments: readonly MediaEvidenceRow[], coverage: readonly MediaCoverageRow[], patch: MediaDiarizationJobPatch): void {
    this.write(() => {
      for (const e of evidence) this.insertEvidenceRow(e);
      for (const e of alignments) this.insertEvidenceRow(e);
      for (const c of coverage) {
        this.db.prepare(`INSERT INTO media_coverage(coverage_id, media_id, stream_id, coverage_kind, modality, start_ms, end_ms, strategy, analyzer_id, analyzer_version, evidence_ids_json, representative_frames_json, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(c.coverage_id, c.media_id, c.stream_id, c.coverage_kind, c.modality, c.start_ms, c.end_ms, c.strategy, c.analyzer_id, c.analyzer_version, c.evidence_ids_json, c.representative_frames_json, c.updated_at);
      }
      this.applyDiarizationJobPatch(jobId, patch);
    });
  }

  insertSpeechJob(row: MediaSpeechJobRow): void {
    this.write(() => {
      this.db.prepare(`INSERT INTO media_speech_jobs(job_id, media_id, stream_id, analyzer_id, analyzer_version, analyzer_model, params_hash, spec_hash, idempotency_key, run_id, status, progress, diagnostic_code, windows_json, evidence_ids_json, calls_made, created_at, updated_at, started_at, finished_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        row.job_id, row.media_id, row.stream_id, row.analyzer_id, row.analyzer_version, row.analyzer_model, row.params_hash, row.spec_hash, row.idempotency_key, row.run_id, row.status, row.progress, row.diagnostic_code, row.windows_json, row.evidence_ids_json, row.calls_made, row.created_at, row.updated_at, row.started_at, row.finished_at,
      );
    });
  }

  private applySpeechJobPatch(jobId: string, patch: MediaSpeechJobPatch): void {
    const assignments: string[] = [];
    const values: unknown[] = [];
    for (const key of ['status', 'progress', 'diagnostic_code', 'windows_json', 'evidence_ids_json', 'calls_made', 'started_at', 'finished_at', 'updated_at'] as const) {
      if (patch[key] === undefined) continue;
      assignments.push(`${key} = ?`);
      values.push(patch[key]);
    }
    if (assignments.length === 0) return;
    values.push(jobId);
    this.db.prepare(`UPDATE media_speech_jobs SET ${assignments.join(', ')} WHERE job_id = ?`).run(...values);
  }

  updateSpeechJob(jobId: string, patch: MediaSpeechJobPatch): void {
    this.write(() => { this.applySpeechJobPatch(jobId, patch); });
  }

  /** Atomically append one analyzed window's evidence/coverage and advance its job checkpoint. */
  appendSpeechWindowResult(jobId: string, evidence: readonly MediaEvidenceRow[], coverage: readonly MediaCoverageRow[], patch: MediaSpeechJobPatch): void {
    this.write(() => {
      for (const e of evidence) this.insertEvidenceRow(e);
      for (const c of coverage) {
        this.db.prepare(`INSERT INTO media_coverage(coverage_id, media_id, stream_id, coverage_kind, modality, start_ms, end_ms, strategy, analyzer_id, analyzer_version, evidence_ids_json, representative_frames_json, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(c.coverage_id, c.media_id, c.stream_id, c.coverage_kind, c.modality, c.start_ms, c.end_ms, c.strategy, c.analyzer_id, c.analyzer_version, c.evidence_ids_json, c.representative_frames_json, c.updated_at);
      }
      this.applySpeechJobPatch(jobId, patch);
    });
  }

  insertRequest(row: MediaRequestWrite): void {
    this.write(() => {
      this.db.prepare(`INSERT INTO media_requests(request_id, media_id, tool, status, requested_ms_json, delivered_json, coverage_unknown, error_code, created_at, requested_hash, reused)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(row.requestId, row.mediaId, row.tool, row.status, row.requestedJson, row.deliveredJson, row.coverageUnknown ? 1 : 0, row.errorCode, row.createdAt, row.requestedHash, row.reused ? 1 : 0);
    });
  }

  listRequests(mediaId: string, limit = 100): MediaRequestRow[] {
    const bounded = Math.max(1, Math.min(500, Math.trunc(limit)));
    return this.query(() => this.db.prepare('SELECT * FROM media_requests WHERE media_id = ? ORDER BY rowid DESC LIMIT ?').all(mediaId, bounded) as MediaRequestRow[]);
  }

  findLatestReadRequest(mediaId: string, requestedHash: string): MediaRequestRow | undefined {
    return this.query(() => this.db.prepare("SELECT * FROM media_requests WHERE media_id = ? AND tool = 'media_read' AND requested_hash = ? ORDER BY rowid DESC LIMIT 1").get(mediaId, requestedHash) as MediaRequestRow | undefined);
  }

  findLatestRequest(mediaId: string, tool: string, requestedHash: string): MediaRequestRow | undefined {
    return this.query(() => this.db.prepare('SELECT * FROM media_requests WHERE media_id = ? AND tool = ? AND requested_hash = ? ORDER BY rowid DESC LIMIT 1').get(mediaId, tool, requestedHash) as MediaRequestRow | undefined);
  }

  listSamplingPlans(mediaId: string, limit = 500): MediaSamplingPlanRow[] {
    const bounded = Math.max(1, Math.min(500, Math.trunc(limit)));
    return this.query(() => this.db.prepare('SELECT * FROM sampling_plans WHERE media_id = ? ORDER BY rowid ASC LIMIT ?').all(mediaId, bounded) as MediaSamplingPlanRow[]);
  }

  /** Newest extraction batch for one normalized inspect request key (rows newest first). */
  listInspectFramesByKey(mediaId: string, requestKey: string): MediaInspectFrameRow[] {
    return this.query(() => {
      const rows = this.db.prepare('SELECT * FROM media_inspect_frames WHERE media_id = ? AND request_key = ? ORDER BY rowid DESC LIMIT 128').all(mediaId, requestKey) as MediaInspectFrameRow[];
      const batch = rows[0]?.batch_id;
      return batch === undefined ? [] : rows.filter((row) => row.batch_id === batch);
    });
  }

  getInspectFrameByEvidence(mediaId: string, evidenceId: string): MediaInspectFrameRow | undefined {
    return this.query(() => this.db.prepare('SELECT * FROM media_inspect_frames WHERE media_id = ? AND evidence_id = ? LIMIT 1').get(mediaId, evidenceId) as MediaInspectFrameRow | undefined);
  }

  listInspectFrameEvidence(mediaId: string): MediaInspectFrameRow[] {
    return this.query(() => this.db.prepare('SELECT * FROM media_inspect_frames WHERE media_id = ? ORDER BY rowid ASC').all(mediaId) as MediaInspectFrameRow[]);
  }

  /** Atomically persist inspect sampling plan(s), frame/audio evidence, sampled coverage, frame cache metadata and request record. */
  commitInspect(bundle: MediaInspectBundle): void {
    this.write(() => {
      for (const plan of bundle.plans) {
        this.db.prepare(`INSERT INTO sampling_plans(plan_id, media_id, stream_id, window_start_ms, window_end_ms, fps, width, height, crop_json, budget_json, reason, params_hash, plan_version, created_at, modality, executed, request_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          plan.plan_id, plan.media_id, plan.stream_id, plan.window_start_ms, plan.window_end_ms, plan.fps, plan.width, plan.height,
          plan.crop_json, plan.budget_json, plan.reason, plan.params_hash, plan.plan_version, plan.created_at, plan.modality, plan.executed, plan.request_id,
        );
      }
      for (const e of bundle.evidence) this.insertEvidenceRow(e);
      for (const c of bundle.coverage) {
        this.db.prepare(`INSERT INTO media_coverage(coverage_id, media_id, stream_id, coverage_kind, modality, start_ms, end_ms, strategy, analyzer_id, analyzer_version, evidence_ids_json, representative_frames_json, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(c.coverage_id, c.media_id, c.stream_id, c.coverage_kind, c.modality, c.start_ms, c.end_ms, c.strategy, c.analyzer_id, c.analyzer_version, c.evidence_ids_json, c.representative_frames_json, c.updated_at);
      }
      for (const f of bundle.frames) {
        this.db.prepare(`INSERT INTO media_inspect_frames(artifact_id, batch_id, request_key, media_id, stream_id, evidence_id, plan_id, at_ms, pts, frame_index, target_ms, media_type, width, height, byte_length, sha256, file_name, analyzer_id, analyzer_version, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          f.artifact_id, f.batch_id, f.request_key, f.media_id, f.stream_id, f.evidence_id, f.plan_id, f.at_ms, f.pts, f.frame_index, f.target_ms,
          f.media_type, f.width, f.height, f.byte_length, f.sha256, f.file_name, f.analyzer_id, f.analyzer_version, f.created_at,
        );
      }
      if (bundle.request !== null) {
        const r = bundle.request;
        this.db.prepare(`INSERT INTO media_requests(request_id, media_id, tool, status, requested_ms_json, delivered_json, coverage_unknown, error_code, created_at, requested_hash, reused)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(r.requestId, r.mediaId, r.tool, r.status, r.requestedJson, r.deliveredJson, r.coverageUnknown ? 1 : 0, r.errorCode, r.createdAt, r.requestedHash, r.reused ? 1 : 0);
      }
      const mediaId = bundle.request?.mediaId ?? bundle.plans[0]?.media_id ?? bundle.frames[0]?.media_id ?? bundle.evidence[0]?.media_id ?? bundle.coverage[0]?.media_id;
      if (mediaId !== undefined) this.db.prepare('UPDATE media_assets SET updated_at = ? WHERE media_id = ?').run(bundle.updatedAt, mediaId);
    });
  }

  // ---- Derived full-text search index (disposable; never authoritative) ----

  getSearchIndexMeta(mediaId: string): MediaSearchIndexMetaRow | undefined {
    return this.query(() => this.db.prepare('SELECT * FROM media_search_index_meta WHERE media_id = ?').get(mediaId) as MediaSearchIndexMetaRow | undefined);
  }

  listSearchIndexDocs(mediaId: string): MediaSearchIndexDocRow[] {
    return this.query(() => {
      const rows = this.db.prepare('SELECT evidence_id, tokens FROM media_search_fts WHERE media_id = ? ORDER BY evidence_id ASC').all(mediaId) as unknown[];
      const docs: MediaSearchIndexDocRow[] = [];
      for (const raw of rows) {
        const row = raw as { evidence_id?: unknown; tokens?: unknown };
        if (typeof row.evidence_id !== 'string' || typeof row.tokens !== 'string') throw new MediaError('MEDIA_SEARCH_INDEX_UNAVAILABLE', 'search index contains malformed rows');
        docs.push({ evidence_id: row.evidence_id, tokens: row.tokens });
      }
      return docs;
    });
  }

  assertSearchIndexIntegrity(): void {
    this.query(() => {
      this.db.exec("INSERT INTO media_search_fts(media_search_fts) VALUES('integrity-check')");
      return undefined;
    });
  }

  searchSearchIndex(mediaId: string, matchExpression: string): string[] {
    return this.query(() => {
      const rows = this.db.prepare('SELECT evidence_id FROM media_search_fts WHERE media_search_fts MATCH ? AND media_id = ?').all(matchExpression, mediaId) as unknown[];
      const ids: string[] = [];
      for (const raw of rows) {
        const id = (raw as { evidence_id?: unknown }).evidence_id;
        if (typeof id === 'string' && id.length > 0) ids.push(id);
      }
      return ids;
    });
  }

  upsertSearchIndexDocs(mediaId: string, docs: readonly MediaSearchIndexDocWrite[]): void {
    this.write(() => {
      const remove = this.db.prepare('DELETE FROM media_search_fts WHERE media_id = ? AND evidence_id = ?');
      const insert = this.db.prepare('INSERT INTO media_search_fts(tokens, evidence_id, media_id) VALUES (?, ?, ?)');
      for (const doc of docs) { remove.run(mediaId, doc.evidenceId); insert.run(doc.tokens, doc.evidenceId, mediaId); }
    });
  }

  writeSearchIndexMeta(meta: MediaSearchIndexMetaRow): void {
    this.write(() => { this.insertSearchIndexMetaRow(meta); });
  }

  /** Replace this media's derived index rows and metadata atomically. Authoritative evidence is never touched. */
  replaceSearchIndexForMedia(mediaId: string, docs: readonly MediaSearchIndexDocWrite[], meta: MediaSearchIndexMetaRow): void {
    this.write(() => {
      this.db.prepare('DELETE FROM media_search_fts WHERE media_id = ?').run(mediaId);
      const insert = this.db.prepare('INSERT INTO media_search_fts(tokens, evidence_id, media_id) VALUES (?, ?, ?)');
      for (const doc of docs) insert.run(doc.tokens, doc.evidenceId, mediaId);
      this.insertSearchIndexMetaRow(meta);
    });
  }

  /** Delete only derived index rows and metadata for one media asset. */
  deleteSearchIndexForMedia(mediaId: string): boolean {
    return this.write(() => {
      const rows = this.db.prepare('DELETE FROM media_search_fts WHERE media_id = ?').run(mediaId);
      const meta = this.db.prepare('DELETE FROM media_search_index_meta WHERE media_id = ?').run(mediaId);
      return Number(rows.changes) > 0 || Number(meta.changes) > 0;
    });
  }

  /** Recreate the disposable FTS table after missing/corrupt derived state; authoritative tables stay untouched. */
  resetSearchIndexTable(): void {
    this.write(() => {
      this.db.exec('DROP TABLE IF EXISTS media_search_fts');
      this.db.exec(MEDIA_SEARCH_FTS_SQL);
      this.db.exec(MEDIA_SEARCH_META_SQL);
      this.db.prepare('DELETE FROM media_search_index_meta').run();
    });
  }

  private insertSearchIndexMetaRow(meta: MediaSearchIndexMetaRow): void {
    this.db.prepare(`INSERT INTO media_search_index_meta(media_id, index_id, index_version, tokenizer_id, tokenizer_version, schema_version, document_count, signature, built_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(media_id) DO UPDATE SET
        index_id = excluded.index_id, index_version = excluded.index_version, tokenizer_id = excluded.tokenizer_id, tokenizer_version = excluded.tokenizer_version,
        schema_version = excluded.schema_version, document_count = excluded.document_count, signature = excluded.signature, built_at = excluded.built_at`)
      .run(meta.media_id, meta.index_id, meta.index_version, meta.tokenizer_id, meta.tokenizer_version, meta.schema_version, meta.document_count, meta.signature, meta.built_at);
  }

  // ---- Derived embedding/vector index (disposable; never authoritative) ----

  getEmbeddingIndexMeta(mediaId: string): MediaEmbeddingIndexMetaRow | undefined {
    return this.query(() => this.db.prepare('SELECT * FROM media_embedding_index_meta WHERE media_id = ?').get(mediaId) as MediaEmbeddingIndexMetaRow | undefined);
  }

  listEmbeddingVectors(mediaId: string): MediaEmbeddingVectorRow[] {
    return this.query(() => this.db.prepare('SELECT * FROM media_embedding_vectors WHERE media_id = ? ORDER BY evidence_id ASC, embedding_key ASC').all(mediaId) as MediaEmbeddingVectorRow[]);
  }

  /** Replace this media's derived vectors and metadata atomically. Authoritative evidence is never touched. */
  replaceEmbeddingIndexForMedia(mediaId: string, vectors: readonly MediaEmbeddingVectorWrite[], meta: MediaEmbeddingIndexMetaRow): void {
    this.write(() => {
      this.db.prepare('DELETE FROM media_embedding_vectors WHERE media_id = ?').run(mediaId);
      const insert = this.db.prepare(`INSERT INTO media_embedding_vectors(media_id, evidence_id, embedding_key, input_kind, input_hash, text_version, dimension, batch_size, vector_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const vector of vectors) {
        insert.run(mediaId, vector.evidenceId, vector.embeddingKey, vector.inputKind, vector.inputHash, vector.textVersion, vector.dimension, vector.batchSize, vector.vectorJson, vector.createdAt);
      }
      this.insertEmbeddingMetaRow(meta);
    });
  }

  /** Incrementally upsert derived vectors for one embedding key and replace its metadata atomically. */
  upsertEmbeddingVectorsForMedia(mediaId: string, vectors: readonly MediaEmbeddingVectorWrite[], meta: MediaEmbeddingIndexMetaRow): void {
    this.write(() => {
      const statement = this.db.prepare(`INSERT INTO media_embedding_vectors(media_id, evidence_id, embedding_key, input_kind, input_hash, text_version, dimension, batch_size, vector_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(media_id, evidence_id, embedding_key) DO UPDATE SET
        input_kind = excluded.input_kind, input_hash = excluded.input_hash, text_version = excluded.text_version, dimension = excluded.dimension,
        batch_size = excluded.batch_size, vector_json = excluded.vector_json, created_at = excluded.created_at`);
      for (const vector of vectors) {
        statement.run(mediaId, vector.evidenceId, vector.embeddingKey, vector.inputKind, vector.inputHash, vector.textVersion, vector.dimension, vector.batchSize, vector.vectorJson, vector.createdAt);
      }
      this.insertEmbeddingMetaRow(meta);
    });
  }

  /** Delete only derived vector rows and metadata for one media asset. */
  deleteEmbeddingIndexForMedia(mediaId: string): boolean {
    return this.write(() => {
      const rows = this.db.prepare('DELETE FROM media_embedding_vectors WHERE media_id = ?').run(mediaId);
      const meta = this.db.prepare('DELETE FROM media_embedding_index_meta WHERE media_id = ?').run(mediaId);
      return Number(rows.changes) > 0 || Number(meta.changes) > 0;
    });
  }

  /** Recreate the disposable embedding tables after missing/corrupt derived state; authoritative tables stay untouched. */
  resetEmbeddingIndexTables(): void {
    this.write(() => {
      this.db.exec('DROP TABLE IF EXISTS media_embedding_vectors');
      this.db.exec('DROP TABLE IF EXISTS media_embedding_index_meta');
      this.db.exec(MEDIA_EMBEDDING_META_SQL);
      this.db.exec(MEDIA_EMBEDDING_VECTORS_SQL);
      this.db.exec(MEDIA_EMBEDDING_VECTORS_INDEX_SQL);
    });
  }

  private insertEmbeddingMetaRow(meta: MediaEmbeddingIndexMetaRow): void {
    this.db.prepare(`INSERT INTO media_embedding_index_meta(media_id, index_id, index_version, schema_version, embedding_key, model_json, dimension, text_version, dtype, provider, backend, batch_size, document_count, signature, built_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(media_id) DO UPDATE SET
      index_id = excluded.index_id, index_version = excluded.index_version, schema_version = excluded.schema_version, embedding_key = excluded.embedding_key,
      model_json = excluded.model_json, dimension = excluded.dimension, text_version = excluded.text_version, dtype = excluded.dtype, provider = excluded.provider,
      backend = excluded.backend, batch_size = excluded.batch_size, document_count = excluded.document_count, signature = excluded.signature, built_at = excluded.built_at`)
      .run(meta.media_id, meta.index_id, meta.index_version, meta.schema_version, meta.embedding_key, meta.model_json, meta.dimension, meta.text_version, meta.dtype, meta.provider, meta.backend, meta.batch_size, meta.document_count, meta.signature, meta.built_at);
  }

  /** Atomically persist one first-open bundle (asset + source + streams + evidence + coverage). */
  insertBundle(bundle: MediaAssetBundle): void {
    this.write(() => {
      const a = bundle.asset;
      this.db.prepare(`INSERT INTO media_assets(media_id, content_hash, size_bytes, duration_ms, container_json, probe_backend, index_state, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'structure_only', ?, ?)`).run(a.media_id, a.content_hash, a.size_bytes, a.duration_ms, a.container_json, a.probe_backend, a.created_at, a.updated_at);
      this.insertSourceRow(bundle.source, a.media_id, a.created_at);
      for (const s of bundle.streams) {
        this.db.prepare('INSERT INTO media_streams(stream_id, media_id, stream_index, kind, codec, metadata_json) VALUES (?, ?, ?, ?, ?, ?)')
          .run(s.stream_id, s.media_id, s.stream_index, s.kind, s.codec, s.metadata_json);
      }
      for (const e of bundle.evidence) this.insertEvidenceRow(e);
      for (const run of bundle.analysisRuns) {
        this.db.prepare(`INSERT INTO media_analysis_runs(run_id, media_id, analyzer_id, analyzer_version, tier, status, evidence_count, error_code, params_hash, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(run.run_id, run.media_id, run.analyzer_id, run.analyzer_version, run.tier, run.status, run.evidence_count, run.error_code, run.params_hash, run.created_at);
      }
      for (const c of bundle.coverage) {
        this.db.prepare(`INSERT INTO media_coverage(coverage_id, media_id, stream_id, coverage_kind, modality, start_ms, end_ms, strategy, analyzer_id, analyzer_version, evidence_ids_json, representative_frames_json, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(c.coverage_id, c.media_id, c.stream_id, c.coverage_kind, c.modality, c.start_ms, c.end_ms, c.strategy, c.analyzer_id, c.analyzer_version, c.evidence_ids_json, c.representative_frames_json, c.updated_at);
      }
    });
  }

  /** Append new analysis artifacts for an existing asset without touching earlier evidence or coverage rows. */
  appendAnalysis(mediaId: string, evidence: readonly MediaEvidenceRow[], coverage: readonly MediaCoverageRow[], analysisRuns: readonly MediaAnalysisRunRow[], updatedAt: string): void {
    this.write(() => {
      for (const e of evidence) this.insertEvidenceRow(e);
      for (const run of analysisRuns) {
        this.db.prepare(`INSERT INTO media_analysis_runs(run_id, media_id, analyzer_id, analyzer_version, tier, status, evidence_count, error_code, params_hash, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(run.run_id, run.media_id, run.analyzer_id, run.analyzer_version, run.tier, run.status, run.evidence_count, run.error_code, run.params_hash, run.created_at);
      }
      for (const c of coverage) {
        this.db.prepare(`INSERT INTO media_coverage(coverage_id, media_id, stream_id, coverage_kind, modality, start_ms, end_ms, strategy, analyzer_id, analyzer_version, evidence_ids_json, representative_frames_json, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(c.coverage_id, c.media_id, c.stream_id, c.coverage_kind, c.modality, c.start_ms, c.end_ms, c.strategy, c.analyzer_id, c.analyzer_version, c.evidence_ids_json, c.representative_frames_json, c.updated_at);
      }
      this.db.prepare('UPDATE media_assets SET updated_at = ? WHERE media_id = ?').run(updatedAt, mediaId);
    });
  }

  private insertEvidenceRow(e: MediaEvidenceRow): void {
    this.db.prepare(`INSERT INTO media_evidence(evidence_id, media_id, stream_id, modality, kind, timing_kind, at_ms, at_pts, at_frame_index, start_ms, end_ms, tolerance_ms, payload_json, confidence, basis, analyzer_id, analyzer_version, analyzer_model, run_id, params_hash, derived_from_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      e.evidence_id, e.media_id, e.stream_id, e.modality, e.kind, e.timing_kind, e.at_ms, e.at_pts, e.at_frame_index, e.start_ms, e.end_ms,
      e.tolerance_ms, e.payload_json, e.confidence, e.basis, e.analyzer_id, e.analyzer_version, e.analyzer_model, e.run_id, e.params_hash, e.derived_from_json, e.created_at,
    );
  }

  private insertSourceRow(source: MediaSourceWrite, mediaId: string, now: string): void {
    this.db.prepare(`INSERT INTO media_sources(source_id, media_id, kind, locator, attachment_id, display_name, size_bytes, availability, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'available', ?, ?)`).run(source.sourceId, mediaId, source.kind, source.locator, source.attachmentId, source.displayName, source.sizeBytes, now, now);
  }

  /** Add another authorized source reference for an existing content hash (never copies the media). */
  addSourceReference(mediaId: string, source: MediaSourceWrite, now: string): boolean {
    return this.write(() => {
      const existing = this.db.prepare('SELECT source_id FROM media_sources WHERE media_id = ? AND kind = ? AND locator = ? AND COALESCE(attachment_id, \'\') = COALESCE(?, \'\') LIMIT 1')
        .get(mediaId, source.kind, source.locator, source.attachmentId) as { source_id?: unknown } | undefined;
      if (typeof existing?.source_id === 'string') {
        this.db.prepare('UPDATE media_sources SET last_seen_at = ?, availability = \'available\' WHERE source_id = ?').run(now, existing.source_id);
        this.db.prepare('UPDATE media_assets SET updated_at = ? WHERE media_id = ?').run(now, mediaId);
        return false;
      }
      this.insertSourceRow(source, mediaId, now);
      this.db.prepare('UPDATE media_assets SET updated_at = ? WHERE media_id = ?').run(now, mediaId);
      return true;
    });
  }

  /** Delete one media asset and everything derived from it. Never touches the original source file. */
  deleteMedia(mediaId: string): boolean {
    return this.write(() => {
      try {
        this.db.prepare('DELETE FROM media_search_fts WHERE media_id = ?').run(mediaId);
        this.db.prepare('DELETE FROM media_search_index_meta WHERE media_id = ?').run(mediaId);
      } catch {
        // A damaged derived index must never block forgetting authoritative media rows.
        try {
          this.db.exec('DROP TABLE IF EXISTS media_search_fts');
          this.db.exec(MEDIA_SEARCH_FTS_SQL);
          this.db.exec(MEDIA_SEARCH_META_SQL);
          this.db.prepare('DELETE FROM media_search_index_meta').run();
        } catch { /* asset deletion still removes authoritative evidence below */ }
      }
      try {
        this.db.prepare('DELETE FROM media_embedding_vectors WHERE media_id = ?').run(mediaId);
        this.db.prepare('DELETE FROM media_embedding_index_meta WHERE media_id = ?').run(mediaId);
      } catch {
        // A damaged derived vector index must never block forgetting authoritative media rows.
        try {
          this.db.exec('DROP TABLE IF EXISTS media_embedding_vectors');
          this.db.exec('DROP TABLE IF EXISTS media_embedding_index_meta');
          this.db.exec(MEDIA_EMBEDDING_META_SQL);
          this.db.exec(MEDIA_EMBEDDING_VECTORS_SQL);
          this.db.exec(MEDIA_EMBEDDING_VECTORS_INDEX_SQL);
        } catch { /* asset deletion still removes authoritative evidence below */ }
      }
      const result = this.db.prepare('DELETE FROM media_assets WHERE media_id = ?').run(mediaId);
      return Number(result.changes) > 0;
    });
  }

  // ---- Sampling plans (no model output) ----

  insertSamplingPlan(row: MediaSamplingPlanRow): void {
    this.write(() => {
      this.db.prepare(`INSERT INTO sampling_plans(plan_id, media_id, stream_id, window_start_ms, window_end_ms, fps, width, height, crop_json, budget_json, reason, params_hash, plan_version, created_at, modality, executed, request_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        row.plan_id, row.media_id, row.stream_id, row.window_start_ms, row.window_end_ms, row.fps, row.width, row.height,
        row.crop_json, row.budget_json, row.reason, row.params_hash, row.plan_version, row.created_at, row.modality, row.executed, row.request_id,
      );
    });
  }

  // ---- Reserved music domain registry: works and recordings are explicitly declared, never auto-created from labels ----

  insertMusicWork(row: MediaMusicWorkRow): void {
    this.write(() => {
      this.db.prepare('INSERT INTO media_music_works(music_work_id, title, creators_json, source_json, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(row.music_work_id, row.title, row.creators_json, row.source_json, row.created_at);
    });
  }

  getMusicWork(musicWorkId: string): MediaMusicWorkRow | undefined {
    return this.query(() => this.db.prepare('SELECT * FROM media_music_works WHERE music_work_id = ?').get(musicWorkId) as MediaMusicWorkRow | undefined);
  }

  listMusicWorks(): MediaMusicWorkRow[] {
    return this.query(() => this.db.prepare('SELECT * FROM media_music_works ORDER BY created_at ASC, music_work_id ASC').all() as MediaMusicWorkRow[]);
  }

  insertMusicRecording(row: MediaMusicRecordingRow): void {
    this.write(() => {
      this.db.prepare('INSERT INTO media_music_recordings(recording_id, music_work_id, title, performers_json, source_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(row.recording_id, row.music_work_id, row.title, row.performers_json, row.source_json, row.created_at);
    });
  }

  getMusicRecording(recordingId: string): MediaMusicRecordingRow | undefined {
    return this.query(() => this.db.prepare('SELECT * FROM media_music_recordings WHERE recording_id = ?').get(recordingId) as MediaMusicRecordingRow | undefined);
  }

  listMusicRecordings(): MediaMusicRecordingRow[] {
    return this.query(() => this.db.prepare('SELECT * FROM media_music_recordings ORDER BY created_at ASC, recording_id ASC').all() as MediaMusicRecordingRow[]);
  }

  insertMusicRecordingLink(row: MediaMusicRecordingLinkRow): void {
    this.write(() => {
      this.db.prepare('INSERT INTO media_music_recording_links(link_id, recording_id, media_id, stream_id, start_ms, end_ms, source_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(row.link_id, row.recording_id, row.media_id, row.stream_id, row.start_ms, row.end_ms, row.source_json, row.created_at);
    });
  }

  listMusicRecordingLinks(mediaId: string | undefined = undefined): MediaMusicRecordingLinkRow[] {
    return this.query(() => mediaId === undefined
      ? this.db.prepare('SELECT * FROM media_music_recording_links ORDER BY rowid ASC').all() as MediaMusicRecordingLinkRow[]
      : this.db.prepare('SELECT * FROM media_music_recording_links WHERE media_id = ? ORDER BY rowid ASC').all(mediaId) as MediaMusicRecordingLinkRow[]);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.db.close(); } catch { /* handle already closed */ }
  }
}
