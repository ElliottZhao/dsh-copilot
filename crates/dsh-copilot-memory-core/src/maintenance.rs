//! Maintenance use cases: index rebuild/verify, WAL checkpoint, optional VACUUM and status.
use crate::error::{self};
use crate::retrieval;
use crate::retention;
use crate::runtime::{CallRuntime, JobControl};
use crate::timeutil;
use dsh_copilot_contracts::core::CallCtx;
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{
    MemoryIndexReport, MemoryMaintainAction, MemoryMaintainRequest, MemoryMaintainResult, MemoryModuleStatus,
    MemoryStorageMaintenanceSummary,
};
use rusqlite::Connection;
use std::time::Instant;

fn read_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed")
}
fn write_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed")
}

pub(crate) fn execute_maintain(conn: &mut Connection, request: MemoryMaintainRequest, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryMaintainResult, DomainErrorInfo> {
    control.checkpoint()?;
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    let mut result = MemoryMaintainResult { action: request.action, ok: true, status: None, retention: None, maintenance: None, index: None, background: None, tombstones: None };
    match request.action {
        MemoryMaintainAction::Retention => {
            let summary = retention::execute_retention(conn, ctx, now_dt, control)?;
            result.retention = Some(summary);
        }
        MemoryMaintainAction::RebuildIndex => {
            let report = rebuild_index(conn, &now, control)?;
            result.index = Some(report);
        }
        MemoryMaintainAction::VerifyIndex => {
            let report = verify_index(conn, control)?;
            result.ok = report.ok;
            result.index = Some(report);
        }
        MemoryMaintainAction::Storage => {
            let summary = storage_maintenance(conn, request.compact.unwrap_or(false))?;
            result.maintenance = Some(summary);
        }
        MemoryMaintainAction::BackgroundRetention => {
            let summary = crate::background_jobs::execute_background_retention(conn, now_dt, control)?;
            result.background = Some(summary);
        }
        MemoryMaintainAction::BackgroundTombstones => {
            result.tombstones = Some(crate::background_jobs::read_background_tombstones(conn, None)?);
        }
        MemoryMaintainAction::Status => {
            let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0)).map_err(|err| read_failure(&err))?;
            let count: i64 = conn.query_row("SELECT COUNT(*) FROM commitments", [], |row| row.get(0)).map_err(|err| read_failure(&err))?;
            result.status = Some(MemoryModuleStatus { open: true, schema_version: version as u32, degraded: Vec::new(), record_count: count.max(0) as u64 });
        }
    }
    Ok(result)
}

fn rebuild_index(conn: &mut Connection, now: &str, control: &JobControl) -> Result<MemoryIndexReport, DomainErrorInfo> {
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
    control.checkpoint()?;
    tx.execute("DELETE FROM memory_maintenance_index", []).map_err(|err| write_failure(&err))?;
    let expected = tx.execute("INSERT INTO memory_maintenance_index(commitment_id, content_hash, indexed_at) SELECT id, content_hash, ?1 FROM commitments ORDER BY id ASC", [now]).map_err(|err| write_failure(&err))? as u64;
    // Rebuild the authoritative-derived FTS5/graph indexes in the same short write transaction.
    retrieval::rebuild_derived(&tx)?;
    control.checkpoint()?;
    tx.commit().map_err(|err| write_failure(&err))?;
    let indexed = count_index(conn)?.min(count_fts(conn)?);
    Ok(MemoryIndexReport { ok: indexed == expected, expected, indexed, missing: expected.saturating_sub(indexed), repaired: true })
}

pub(crate) fn verify_index(conn: &Connection, control: &JobControl) -> Result<MemoryIndexReport, DomainErrorInfo> {
    control.checkpoint()?;
    let detailed = retrieval::verify_derived(conn)?;
    let expected = detailed.expected;
    let maintenance = count_index(conn)?;
    let indexed = detailed.indexed.min(maintenance);
    let ok = detailed.ok && maintenance == expected && detailed.indexed == expected;
    Ok(MemoryIndexReport { ok, expected, indexed, missing: expected.saturating_sub(indexed), repaired: false })
}

fn count_index(conn: &Connection) -> Result<u64, DomainErrorInfo> {
    conn.query_row("SELECT COUNT(*) FROM memory_maintenance_index i JOIN commitments c ON c.id = i.commitment_id AND c.content_hash = i.content_hash", [], |row| row.get::<_, i64>(0))
        .map(|value| value.max(0) as u64)
        .map_err(|err| read_failure(&err))
}

fn count_fts(conn: &Connection) -> Result<u64, DomainErrorInfo> {
    conn.query_row("SELECT COUNT(*) FROM commitment_fts", [], |row| row.get::<_, i64>(0))
        .map(|value| value.max(0) as u64)
        .map_err(|err| read_failure(&err))
}

fn file_bytes(path: &std::path::Path) -> u64 {
    std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0)
}

fn storage_maintenance(conn: &mut Connection, compact: bool) -> Result<MemoryStorageMaintenanceSummary, DomainErrorInfo> {
    let started = Instant::now();
    let db_path = conn.path().map(std::path::PathBuf::from);
    let wal_path = db_path.as_ref().map(|path| {
        let mut raw = path.as_os_str().to_os_string();
        raw.push("-wal");
        std::path::PathBuf::from(raw)
    });
    let db_before = db_path.as_ref().map(|path| file_bytes(path)).unwrap_or(0);
    let wal_before = wal_path.as_ref().map(|path| file_bytes(path)).unwrap_or(0);
    let mut warnings: Vec<String> = Vec::new();
    let mut busy = false;
    let mut compacted = false;
    match conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?, row.get::<_, i64>(2)?))) {
        Ok((busy_flag, _, _)) => {
            if busy_flag != 0 {
                busy = true;
                warnings.push("wal-checkpoint-busy".to_string());
            }
        }
        Err(_) => warnings.push("wal-checkpoint-failed".to_string()),
    }
    if compact {
        match conn.execute_batch("VACUUM") {
            Ok(()) => compacted = true,
            Err(err) => {
                use rusqlite::ErrorCode;
                match err.sqlite_error_code() {
                    Some(ErrorCode::DatabaseBusy) | Some(ErrorCode::DatabaseLocked) => {
                        busy = true;
                        warnings.push("vacuum-busy".to_string());
                    }
                    _ => warnings.push("vacuum-failed".to_string()),
                }
            }
        }
    }
    let db_after = db_path.as_ref().map(|path| file_bytes(path)).unwrap_or(0);
    let wal_after = wal_path.as_ref().map(|path| file_bytes(path)).unwrap_or(0);
    Ok(MemoryStorageMaintenanceSummary {
        compacted,
        busy,
        database_bytes_before: db_before,
        database_bytes_after: db_after,
        wal_bytes_before: wal_before,
        wal_bytes_after: wal_after,
        duration_ms: started.elapsed().as_millis().min(u64::MAX as u128) as u64,
        warnings,
    })
}
