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
         CREATE TABLE IF NOT EXISTS memory_background_job_tombstones (
             job_id TEXT PRIMARY KEY,
             kind TEXT NOT NULL,
             status TEXT NOT NULL,
             created_at TEXT NOT NULL,
             completed_at TEXT NOT NULL,
             purged_at TEXT NOT NULL,
             purge_reason TEXT NOT NULL,
             attempts INTEGER NOT NULL DEFAULT 0,
             last_error_code TEXT
         );
         CREATE INDEX IF NOT EXISTS idx_memory_background_job_tombstones_purged ON memory_background_job_tombstones(purged_at DESC, job_id ASC);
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
    ensure_verification_schema(conn)?;
    ensure_task_lineage_schema(conn)?;
    ensure_world_aux_schema(conn)?;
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
/// Verification command-template registry and in-flight concurrency leases (round 4 W1). Both are
/// additive aux tables so existing v10 ledgers upgrade in place without a schema renumber.
fn ensure_verification_schema(conn: &Connection) -> Result<(), DomainErrorInfo> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS verification_command_templates (
             command_id TEXT PRIMARY KEY,
             kind TEXT NOT NULL,
             argv_json TEXT NOT NULL,
             cwd TEXT,
             timeout_ms INTEGER,
             output_cap INTEGER,
             max_concurrency INTEGER,
             description TEXT,
             created_at TEXT NOT NULL,
             updated_at TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS verification_run_leases (
             lease_id TEXT PRIMARY KEY,
             command_id TEXT NOT NULL,
             created_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_verification_run_leases_command ON verification_run_leases(command_id, created_at);
         CREATE TABLE IF NOT EXISTS decision_cache (
             cache_key TEXT PRIMARY KEY,
             result_json TEXT NOT NULL,
             created_at TEXT NOT NULL
         );"
    )
    .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "verification command template tables are unavailable"))?;
    Ok(())
}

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

/// World-domain aux schema: persistent cross-turn prediction injection dedup and the copy
/// provenance marker on task experiences. Additive and idempotent; v10 is not renumbered.
fn ensure_world_aux_schema(conn: &Connection) -> Result<(), DomainErrorInfo> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS world_prediction_injections (
             session_id TEXT NOT NULL,
             prediction_id TEXT NOT NULL,
             scope_type TEXT NOT NULL,
             scope_id TEXT NOT NULL,
             injected_at TEXT NOT NULL,
             PRIMARY KEY(session_id, prediction_id)
         );
         CREATE INDEX IF NOT EXISTS idx_world_prediction_injections_pred ON world_prediction_injections(prediction_id);"
    ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "world prediction injection table is unavailable"))?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS world_prediction_credits (
             prediction_id TEXT NOT NULL,
             credit_id TEXT NOT NULL,
             outcome_ref TEXT NOT NULL,
             outcome_class TEXT,
             created_at TEXT NOT NULL,
             PRIMARY KEY(prediction_id, credit_id)
         );
         CREATE INDEX IF NOT EXISTS idx_world_prediction_credits_credit ON world_prediction_credits(credit_id);"
    ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "world prediction credit link table is unavailable"))?;
    let mut statement = conn
        .prepare("PRAGMA table_info(task_experiences)")
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "task experience copy column is unavailable"))?;
    let names = statement
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "task experience copy column is unavailable"))?
        .collect::<rusqlite::Result<Vec<String>>>()
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "task experience copy column is unavailable"))?;
    if !names.is_empty() && !names.iter().any(|name| name == "copied_from") {
        conn.execute_batch("ALTER TABLE task_experiences ADD COLUMN copied_from TEXT")
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "task experience copy column is unavailable"))?;
    }
    Ok(())
}

/// Task-experience ownership scope + Rust-owned run lineage registry (#90). Both are additive
/// aux-schema objects: existing v10 ledgers are upgraded in place and legacy rows are backfilled
/// to their former implicit owner (project when present, otherwise task) without touching content.
fn ensure_task_lineage_schema(conn: &Connection) -> Result<(), DomainErrorInfo> {
    let mut statement = conn
        .prepare("PRAGMA table_info(task_experiences)")
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "task experience scope columns are unavailable"))?;
    let names = statement
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "task experience scope columns are unavailable"))?
        .collect::<rusqlite::Result<Vec<String>>>()
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "task experience scope columns are unavailable"))?;
    if !names.is_empty() {
        for column in ["scope_type", "scope_id"] {
            if names.iter().any(|name| name == column) { continue; }
            conn.execute_batch(&format!("ALTER TABLE task_experiences ADD COLUMN {column} TEXT"))
                .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "task experience scope columns are unavailable"))?;
        }
        conn.execute_batch(
            "UPDATE task_experiences
                SET scope_type = CASE WHEN project_id IS NOT NULL AND TRIM(project_id) <> '' THEN 'project' ELSE 'task' END,
                    scope_id = CASE WHEN project_id IS NOT NULL AND TRIM(project_id) <> '' THEN project_id ELSE task_id END
              WHERE scope_type IS NULL OR scope_type = '' OR scope_id IS NULL OR scope_id = '';"
        )
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "task experience scope backfill failed"))?;
        conn.execute_batch("CREATE INDEX IF NOT EXISTS idx_task_experiences_scope ON task_experiences(scope_type, scope_id)")
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "task experience scope index is unavailable"))?;
    }
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS task_run_lineage (
             child_session_id TEXT NOT NULL,
             run_id TEXT NOT NULL,
             task_id TEXT NOT NULL,
             parent_session_id TEXT NOT NULL,
             parent_run_id TEXT,
             root_session_id TEXT NOT NULL,
             root_turn INTEGER NOT NULL,
             depth INTEGER NOT NULL,
             ancestor_run_ids_json TEXT NOT NULL,
             activation_index INTEGER NOT NULL,
             provider TEXT NOT NULL,
             origin TEXT NOT NULL,
             project_id TEXT,
             scope_type TEXT,
             scope_id TEXT,
             started_at TEXT NOT NULL,
             created_at TEXT NOT NULL,
             updated_at TEXT NOT NULL,
             PRIMARY KEY(child_session_id, run_id)
         );
         CREATE INDEX IF NOT EXISTS idx_task_run_lineage_run ON task_run_lineage(run_id);"
    )
    .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "task run lineage registry is unavailable"))?;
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
