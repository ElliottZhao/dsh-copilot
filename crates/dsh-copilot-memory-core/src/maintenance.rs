//! Maintenance use cases: index rebuild/verify, WAL checkpoint, optional VACUUM and status.
use crate::error::{self};
use crate::retrieval;
use crate::retention;
use crate::runtime::{CallRuntime, JobControl};
use crate::timeutil;
use dsh_copilot_contracts::core::CallCtx;
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{
    MemoryIndexReport, MemoryMaintainAction, MemoryMaintainRequest, MemoryMaintainResult,
    MemoryModuleCounts, MemoryModuleEmbeddingSpace, MemoryModuleFtsStatus, MemoryModuleGraphStatus,
    MemoryModuleQueues, MemoryModuleRetrievalStatus, MemoryModuleSkillCounts, MemoryModuleStatus,
    MemoryModuleVectorStatus, MemoryModuleWriteCounters, MemoryStorageMaintenanceSummary,
};
use rusqlite::Connection;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Instant;

/// Live counters for the single writer connection. SQLite reports real row changes and transaction
/// outcomes through the commit/rollback/update hooks registered by the engine, so a commit is only
/// counted when the transaction actually changed rows.
#[derive(Default)]
pub(crate) struct WriteCounters {
    committed: AtomicU64,
    failed: AtomicU64,
    rows_since_commit: AtomicBool,
}

impl WriteCounters {
    /// SQLite update hook: a row was inserted, updated or deleted inside the open transaction.
    pub(crate) fn note_row_change(&self) {
        self.rows_since_commit.store(true, Ordering::Relaxed);
    }
    /// SQLite commit hook: count the transaction only when it wrote rows, then start a new window.
    pub(crate) fn note_commit(&self) {
        if self.rows_since_commit.swap(false, Ordering::Relaxed) {
            self.committed.fetch_add(1, Ordering::Relaxed);
        }
    }
    /// SQLite rollback hook: the transaction was undone, so its row changes never commit.
    pub(crate) fn note_rollback(&self) {
        self.rows_since_commit.store(false, Ordering::Relaxed);
    }
    pub(crate) fn record_failure(&self) {
        self.failed.fetch_add(1, Ordering::Relaxed);
    }
    fn snapshot(&self) -> MemoryModuleWriteCounters {
        MemoryModuleWriteCounters {
            committed: self.committed.load(Ordering::Relaxed),
            failed: self.failed.load(Ordering::Relaxed),
        }
    }
}

fn read_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed")
}
fn write_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed")
}

pub(crate) fn execute_maintain(conn: &mut Connection, request: MemoryMaintainRequest, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl, write_counters: &WriteCounters, sqlite_vec_available: bool) -> Result<MemoryMaintainResult, DomainErrorInfo> {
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
            let counts = status_counts(conn)?;
            let retrieval = status_retrieval(conn, sqlite_vec_available)?;
            let queues = status_queues(conn, retrieval.vectors.pending)?;
            let skills = status_skills(conn)?;
            result.status = Some(MemoryModuleStatus {
                open: true,
                schema_version: version as u32,
                degraded: Vec::new(),
                record_count: counts.total,
                counts,
                writes: write_counters.snapshot(),
                queues,
                retrieval,
                skills,
            });
        }
    }
    Ok(result)
}

/// Whether the optional sqlite-vec extension is actually loaded on this connection.
/// The vec0 module can only be inspected through it; without it vector search is unavailable.
pub(crate) fn sqlite_vec_loaded_on(conn: &Connection) -> bool {
    conn.query_row("SELECT vec_version()", [], |row| row.get::<_, String>(0)).is_ok()
}

fn status_counts(conn: &Connection) -> Result<MemoryModuleCounts, DomainErrorInfo> {
    let mut statement = conn.prepare("SELECT status, COUNT(*) FROM commitments GROUP BY status").map_err(|err| read_failure(&err))?;
    let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))).map_err(|err| read_failure(&err))?;
    let mut counts = MemoryModuleCounts { active: 0, candidate: 0, total: 0 };
    for row in rows {
        let (status, count) = row.map_err(|err| read_failure(&err))?;
        let count = count.max(0) as u64;
        counts.total += count;
        if status == "active" { counts.active += count; }
        if status == "candidate" { counts.candidate += count; }
    }
    Ok(counts)
}

fn status_skills(conn: &Connection) -> Result<MemoryModuleSkillCounts, DomainErrorInfo> {
    let mut statement = conn.prepare("SELECT status, COUNT(*) FROM memory_skill_records GROUP BY status").map_err(|err| read_failure(&err))?;
    let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))).map_err(|err| read_failure(&err))?;
    let mut counts = MemoryModuleSkillCounts { total: 0, candidate: 0, active: 0, rejected: 0, retracted: 0 };
    for row in rows {
        let (status, count) = row.map_err(|err| read_failure(&err))?;
        let count = count.max(0) as u64;
        counts.total += count;
        match status.as_str() {
            "candidate" => counts.candidate += count,
            "active" => counts.active += count,
            "rejected" => counts.rejected += count,
            "retracted" => counts.retracted += count,
            _ => {}
        }
    }
    Ok(counts)
}

fn status_queues(conn: &Connection, embeddings_pending: u64) -> Result<MemoryModuleQueues, DomainErrorInfo> {
    let mut statement = conn.prepare("SELECT kind, status, COUNT(*) FROM memory_background_jobs GROUP BY kind, status").map_err(|err| read_failure(&err))?;
    let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?))).map_err(|err| read_failure(&err))?;
    let mut queues = MemoryModuleQueues {
        background_pending: 0, background_active: 0, background_queued: 0, background_completed: 0,
        background_failed: 0, task_experience_pending: 0, consolidation_pending: 0, embeddings_pending,
    };
    for row in rows {
        let (kind, status, count) = row.map_err(|err| read_failure(&err))?;
        let count = count.max(0) as u64;
        let derived = kind == "consolidate" || kind == "reflect";
        match status.as_str() {
            "pending" => {
                queues.background_queued += count;
                queues.background_pending += count;
                if derived { queues.consolidation_pending += count; }
                if kind == "task_experience" { queues.task_experience_pending += count; }
            }
            "leased" => {
                queues.background_active += count;
                queues.background_pending += count;
                if derived { queues.consolidation_pending += count; }
                if kind == "task_experience" { queues.task_experience_pending += count; }
            }
            "completed" => queues.background_completed += count,
            "failed" => queues.background_failed += count,
            _ => {}
        }
    }
    Ok(queues)
}

fn status_retrieval(conn: &Connection, sqlite_vec_available: bool) -> Result<MemoryModuleRetrievalStatus, DomainErrorInfo> {
    let fts = match retrieval::fts::fts_count(conn) {
        Ok(count) => MemoryModuleFtsStatus { available: true, indexed: count.max(0) as u64 },
        Err(_) => MemoryModuleFtsStatus { available: false, indexed: 0 },
    };
    let graph = match retrieval::graph::edge_count(conn) {
        Ok(count) => MemoryModuleGraphStatus { available: true, edges: count as u64 },
        Err(_) => MemoryModuleGraphStatus { available: false, edges: 0 },
    };
    let active = retrieval::vector::active_space(conn).map_err(|err| read_failure(&err))?;
    let (active_space, fresh, pending) = match active {
        Some((space, generation, _updated_at)) => {
            let fresh: i64 = conn.query_row(
                "SELECT COUNT(*) FROM vector_entries v JOIN commitments c ON c.id = v.commitment_id WHERE v.model = ?1 AND v.dimension = ?2 AND v.text_version = ?3 AND v.stale = 0 AND v.content_hash = c.content_hash",
                rusqlite::params![space.model.as_str(), space.dimension as i64, space.text_version.as_str()],
                |row| row.get(0),
            ).map_err(|err| read_failure(&err))?;
            let pending = retrieval::vector::pending_rows(conn, &space).map_err(|err| read_failure(&err))?.len() as u64;
            (Some(MemoryModuleEmbeddingSpace { model: space.model, dimension: space.dimension, text_version: space.text_version, generation }), fresh.max(0) as u64, pending)
        }
        None => (None, 0, 0),
    };
    let stale: i64 = conn.query_row("SELECT COUNT(*) FROM vector_entries WHERE stale = 1", [], |row| row.get(0)).map_err(|err| read_failure(&err))?;
    Ok(MemoryModuleRetrievalStatus {
        fts,
        vectors: MemoryModuleVectorStatus { available: sqlite_vec_available, active: active_space, fresh, stale: stale.max(0) as u64, pending, error: None },
        graph,
    })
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
