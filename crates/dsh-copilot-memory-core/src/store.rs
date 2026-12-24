//! Auxiliary tables owned by retention, portability, maintenance and background execution.
use crate::error::{self, error};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use rusqlite::Connection;

pub(crate) fn ensure_aux_schema(conn: &Connection) -> Result<(), DomainErrorInfo> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS memory_maintenance_index (
             commitment_id TEXT PRIMARY KEY,
             content_hash TEXT NOT NULL,
             indexed_at TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS memory_transfer_sessions (
             id TEXT PRIMARY KEY,
             kind TEXT NOT NULL,
             state TEXT NOT NULL,
             meta_json TEXT NOT NULL DEFAULT '{}',
             result_json TEXT,
             created_at TEXT NOT NULL,
             updated_at TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS memory_transfer_chunks (
             session_id TEXT NOT NULL REFERENCES memory_transfer_sessions(id) ON DELETE CASCADE,
             ordinal INTEGER NOT NULL,
             payload TEXT NOT NULL,
             PRIMARY KEY(session_id, ordinal)
         );
         CREATE TABLE IF NOT EXISTS memory_background_jobs (
             id TEXT PRIMARY KEY,
             idempotency_key TEXT NOT NULL UNIQUE,
             kind TEXT NOT NULL,
             status TEXT NOT NULL,
             payload_json TEXT NOT NULL,
             attempts INTEGER NOT NULL DEFAULT 0,
             max_attempts INTEGER NOT NULL DEFAULT 1,
             available_at TEXT NOT NULL,
             lease_owner TEXT,
             lease_token TEXT,
             lease_expires_at TEXT,
             result_json TEXT,
             last_error_code TEXT,
             last_error_message TEXT,
             created_at TEXT NOT NULL,
             updated_at TEXT NOT NULL,
             completed_at TEXT
         );
         CREATE INDEX IF NOT EXISTS idx_memory_background_jobs_due ON memory_background_jobs(status, available_at);
         CREATE TABLE IF NOT EXISTS consolidation_artifact_meta (
             artifact_id TEXT PRIMARY KEY,
             meta_json TEXT NOT NULL,
             created_at TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS memory_outbox (
             id TEXT PRIMARY KEY,
             idempotency_key TEXT NOT NULL UNIQUE,
             kind TEXT NOT NULL,
             payload_json TEXT NOT NULL,
             status TEXT NOT NULL,
             attempts INTEGER NOT NULL DEFAULT 0,
             max_attempts INTEGER NOT NULL DEFAULT 3,
             available_at TEXT NOT NULL,
             lease_owner TEXT,
             lease_token TEXT,
             lease_expires_at TEXT,
             receipt_json TEXT,
             last_error_code TEXT,
             last_error_message TEXT,
             created_at TEXT NOT NULL,
             updated_at TEXT NOT NULL,
             delivered_at TEXT
         );
         CREATE INDEX IF NOT EXISTS idx_memory_outbox_due ON memory_outbox(status, available_at);"
    )
    .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "memory maintenance tables are unavailable"))?;
    ensure_eval_job_lease_columns(conn)?;
    ensure_promotion_schema(conn)?;
    Ok(())
}

/// Promotion ladder state beside each Rust commitment: one row per commitment, written in the
/// same transaction as the policy decision and the immutable commitment revision it describes.
fn ensure_promotion_schema(conn: &Connection) -> Result<(), DomainErrorInfo> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS promotion_policy_state (\n             commitment_id TEXT PRIMARY KEY,\n             revision INTEGER NOT NULL DEFAULT 0,\n             evidence_tier TEXT NOT NULL,\n             governance TEXT NOT NULL,\n             validity TEXT NOT NULL,\n             pinned INTEGER NOT NULL DEFAULT 0,\n             policy_version TEXT NOT NULL,\n             updated_at TEXT NOT NULL\n         );",
    )
    .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "promotion policy state table is unavailable"))?;
    Ok(())
}

/// Lease fencing columns on the v10 eval_jobs queue. They are added idempotently (like the team
/// ACL columns) so existing v10 ledgers upgrade in place without re-numbering the schema version.
fn ensure_eval_job_lease_columns(conn: &Connection) -> Result<(), DomainErrorInfo> {
    let mut statement = conn
        .prepare("PRAGMA table_info(eval_jobs)")
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "eval job lease columns are unavailable"))?;
    let names = statement
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "eval job lease columns are unavailable"))?
        .collect::<rusqlite::Result<Vec<String>>>()
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "eval job lease columns are unavailable"))?;
    for column in ["lease_owner", "lease_token"] {
        if names.iter().any(|name| name == column) { continue; }
        conn.execute_batch(&format!("ALTER TABLE eval_jobs ADD COLUMN {column} TEXT"))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "eval job lease columns are unavailable"))?;
    }
    Ok(())
}

pub(crate) fn index_commitment(conn: &Connection, id: &str, content_hash: &str, now: &str) -> Result<(), DomainErrorInfo> {
    let _ = conn.execute(
        "INSERT INTO memory_maintenance_index(commitment_id, content_hash, indexed_at) VALUES (?1, ?2, ?3) ON CONFLICT(commitment_id) DO UPDATE SET content_hash = excluded.content_hash, indexed_at = excluded.indexed_at",
        rusqlite::params![id, content_hash, now],
    );
    Ok(())
}

#[allow(dead_code)]
pub(crate) fn unsupported(message: &str) -> DomainErrorInfo { error(DomainErrorCode::Unsupported, message) }
