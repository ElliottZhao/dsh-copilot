//! Worker-owned media maintenance: cleanup audit, orphan/recon cleanup, consistency and source refresh.

use dsh_copilot_contracts::media::{
    MediaMaintenanceAdminAction as Action, MediaMaintenanceAdminRequest, MediaMaintenanceAdminResult,
    MediaTaskSummary,
};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

use super::error::MediaError;
use super::{MediaCore, CURRENT_SCHEMA_VERSION};

fn count(conn: &rusqlite::Connection, table: &str) -> i64 {
    conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| row.get(0)).unwrap_or(0)
}

fn audit_json_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let removed: String = row.get(4)?;
    Ok(json!({
        "auditId": row.get::<_, String>(0)?,
        "mediaId": row.get::<_, String>(1)?,
        "trigger": row.get::<_, String>(2)?,
        "outcome": row.get::<_, String>(3)?,
        "removed": serde_json::from_str::<Value>(&removed).unwrap_or(Value::Null),
        "cacheRemovedFiles": row.get::<_, i64>(5)?,
        "cacheRemovedBytes": row.get::<_, i64>(6)?,
        "diagnosticCode": row.get::<_, Option<String>>(7)?,
        "startedAt": row.get::<_, String>(8)?,
        "completedAt": row.get::<_, String>(9)?,
    }))
}

impl MediaCore {
    pub fn maintenance(&self, input: &MediaMaintenanceAdminRequest) -> Result<MediaMaintenanceAdminResult, MediaError> {
        let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
        match input.action {
            Action::MaintenanceStatus => {
                let report: Option<String> = conn.query_row("SELECT value FROM schema_meta WHERE key = 'maintenance_last'", [], |row| row.get(0)).optional().map_err(|_| MediaError::storage())?;
                Ok(MediaMaintenanceAdminResult { ok: true, status: Some(if report.is_some() { "completed".into() } else { "idle".into() }), tasks: None, audit: None, report: report.and_then(|text| serde_json::from_str(&text).ok()) })
            }
            Action::RunMaintenance => { drop(conn); self.run_maintenance_sweep(input.dry_run == Some(true), input.trigger.as_deref().unwrap_or("manual")) }
            Action::Delete | Action::Purge => {
                let media_id = input.media_id.as_deref().ok_or_else(|| MediaError::invalid("mediaId is required"))?;
                drop(conn);
                let existed = self.delete_media(media_id)?;
                Ok(MediaMaintenanceAdminResult { ok: true, status: Some(if existed { "deleted".into() } else { "not_found".into() }), tasks: None, audit: None, report: Some(json!({"deleted": existed, "mediaId": media_id})) })
            }
            Action::ListTasks => {
                let limit = input.limit.unwrap_or(50).min(500) as i64;
                let mut statement = conn.prepare("SELECT task_id, kind, status, progress FROM media_tasks ORDER BY created_at LIMIT ?1").map_err(|_| MediaError::storage())?;
                let rows = statement.query_map([limit], |row| Ok(MediaTaskSummary { job_id: row.get(0)?, kind: row.get(1)?, status: row.get(2)?, progress: Some(row.get(3)?) })).map_err(|_| MediaError::storage())?;
                let tasks: Vec<MediaTaskSummary> = rows.flatten().collect();
                Ok(MediaMaintenanceAdminResult { ok: true, status: None, tasks: Some(tasks), audit: None, report: None })
            }
            Action::ListCleanupAudit => {
                let limit = input.limit.unwrap_or(50).min(500) as i64;
                let mut statement = conn.prepare("SELECT audit_id, media_id, trigger, outcome, removed_json, cache_removed_files, cache_removed_bytes, diagnostic_code, started_at, completed_at FROM media_cleanup_audit ORDER BY completed_at DESC, audit_id DESC LIMIT ?1").map_err(|_| MediaError::storage())?;
                let rows = statement.query_map([limit], audit_json_row).map_err(|_| MediaError::storage())?;
                let audit: Vec<Value> = rows.flatten().collect();
                Ok(MediaMaintenanceAdminResult { ok: true, status: None, tasks: None, audit: Some(audit), report: None })
            }
            Action::MigrationStatus => {
                let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0)).map_err(|_| MediaError::storage())?;
                Ok(MediaMaintenanceAdminResult { ok: true, status: Some("ok".into()), tasks: None, audit: None, report: Some(json!({"schemaVersion": version, "current": CURRENT_SCHEMA_VERSION, "upToDate": version == CURRENT_SCHEMA_VERSION})) })
            }
            Action::ConsistencyCheck => {
                drop(conn);
                let report = self.consistency_check_report(input.media_id.as_deref())?;
                let integrity_ok = report["integrity"] == "ok";
                let healthy = report["healthy"] == true;
                Ok(MediaMaintenanceAdminResult { ok: integrity_ok, status: Some(if !integrity_ok { "failed".into() } else if healthy { "ok".into() } else { "issues".into() }), tasks: None, audit: None, report: Some(report) })
            }
            Action::ConsistencyRepair => {
                drop(conn);
                let report = self.consistency_repair_report(input.media_id.as_deref(), input.dry_run == Some(true))?;
                let dry_run = report["dryRun"] == true;
                let healthy = report["repaired"] == true;
                let integrity_ok = report["report"]["integrity"] == "ok";
                let status = if dry_run { "dry-run" } else if healthy { "ok" } else { "partial" };
                Ok(MediaMaintenanceAdminResult { ok: integrity_ok, status: Some(status.into()), tasks: None, audit: None, report: Some(report) })
            }
            Action::SourceState => {
                let media_id = input.media_id.as_deref().ok_or_else(|| MediaError::invalid("mediaId is required"))?;
                let row: Option<(String, Option<String>, Option<String>)> = conn.query_row("SELECT availability, availability_reason, availability_checked_at FROM media_assets WHERE media_id = ?1", [media_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).optional().map_err(|_| MediaError::storage())?;
                match row {
                    Some((availability, reason, checked)) => Ok(MediaMaintenanceAdminResult { ok: true, status: Some(availability.clone()), tasks: None, audit: None, report: Some(json!({"availability": availability, "reason": reason, "checkedAt": checked})) }),
                    None => Ok(MediaMaintenanceAdminResult { ok: false, status: Some("not_found".into()), tasks: None, audit: None, report: None }),
                }
            }
            Action::RefreshSource => {
                let media_id = input.media_id.as_deref().ok_or_else(|| MediaError::invalid("mediaId is required"))?;
                let checked = self.refresh_sources(&conn, Some(media_id))?;
                Ok(MediaMaintenanceAdminResult { ok: true, status: Some("ok".into()), tasks: None, audit: None, report: Some(checked) })
            }
            Action::RefreshSources => {
                let checked = self.refresh_sources(&conn, None)?;
                Ok(MediaMaintenanceAdminResult { ok: true, status: Some("ok".into()), tasks: None, audit: None, report: Some(checked) })
            }
        }
    }

    fn refresh_sources(&self, conn: &rusqlite::Connection, media_id: Option<&str>) -> Result<Value, MediaError> {
        let now = self.now();
        let rows: Vec<(String, String, String)> = match media_id {
            Some(media_id) => { let mut statement = conn.prepare("SELECT source_id, media_id, locator FROM media_sources WHERE media_id = ?1").map_err(|_| MediaError::storage())?; statement.query_map([media_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).map_err(|_| MediaError::storage())?.flatten().collect() }
            None => { let mut statement = conn.prepare("SELECT source_id, media_id, locator FROM media_sources").map_err(|_| MediaError::storage())?; statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).map_err(|_| MediaError::storage())?.flatten().collect() }
        };
        let mut available = 0i64; let mut missing = 0i64;
        for (source_id, media_id, locator) in rows {
            let exists = std::path::Path::new(&locator).is_file();
            let availability = if exists { "available" } else { "missing" };
            if exists { available += 1 } else { missing += 1 }
            conn.execute("UPDATE media_sources SET availability = ?1, availability_checked_at = ?2 WHERE source_id = ?3", params![availability, now, source_id]).map_err(|_| MediaError::write_failed())?;
            conn.execute("UPDATE media_assets SET availability = ?1, availability_checked_at = ?2 WHERE media_id = ?3", params![availability, now, media_id]).map_err(|_| MediaError::write_failed())?;
        }
        Ok(json!({"checked": available + missing, "available": available, "missing": missing}))
    }

    /// TTL sweep + source refresh + orphan cleanup (legacy `runMaintenance` behavior): assets whose
    /// `updated_at` anchor is older than the retention TTL are purged through the idempotent
    /// transactional cascade with trigger `ttl` (originals are never touched). `dryRun` only reports
    /// which assets would expire.
    pub fn run_maintenance_sweep(&self, dry_run: bool, trigger: &str) -> Result<MediaMaintenanceAdminResult, MediaError> {
        let run_id = self.next_id("mnt");
        let started_at = self.now();
        let ttl_ms = self.retention_ttl_ms();
        let now_ms = chrono::Utc::now().timestamp_millis();
        let batch = self.config.maintenance_batch_size;
        let listed: Vec<(String, String)> = {
            let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
            let mut statement = conn.prepare("SELECT media_id, updated_at FROM media_assets ORDER BY updated_at, media_id LIMIT ?1").map_err(|_| MediaError::storage())?;
            statement.query_map([batch as i64], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))).map_err(|_| MediaError::storage())?.filter_map(std::result::Result::ok).collect()
        };
        let mut expired_asset_ids: Vec<String> = Vec::new();
        let mut purged: Vec<Value> = Vec::new();
        let mut failed: Vec<Value> = Vec::new();
        let mut source_changes: Vec<Value> = Vec::new();
        for (media_id, updated_at) in &listed {
            if !dry_run {
                let refreshed = {
                    let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
                    self.refresh_sources(&conn, Some(media_id))
                };
                match refreshed {
                    Ok(detail) => source_changes.push(json!({"mediaId": media_id, "detail": detail})),
                    Err(error) => failed.push(json!({"mediaId": media_id, "diagnosticCode": format!("{:?}", error.code), "message": "source availability check failed"})),
                }
            }
            if ttl_ms > 0 {
                if let Ok(parsed) = chrono::DateTime::parse_from_rfc3339(updated_at) {
                    if now_ms - parsed.timestamp_millis() >= ttl_ms {
                        expired_asset_ids.push(media_id.clone());
                        if !dry_run {
                            match self.delete_media_with_trigger(media_id, "ttl") {
                                Ok((existed, files, bytes)) => purged.push(json!({"mediaId": media_id, "existed": existed, "trigger": "ttl", "cacheRemovedFiles": files, "cacheRemovedBytes": bytes})),
                                Err(error) => failed.push(json!({"mediaId": media_id, "diagnosticCode": format!("{:?}", error.code), "message": "ttl cleanup failed"})),
                            }
                        }
                    }
                }
            }
        }
        let now = self.now();
        let (recon_jobs, recon_snapshots, orphan_requests, snapshot) = {
            let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
            let recon_jobs = conn.execute("DELETE FROM media_recon_jobs WHERE media_id NOT IN (SELECT media_id FROM media_assets)", []).unwrap_or(0) as i64;
            let recon_snapshots = conn.execute("DELETE FROM media_recon_snapshots WHERE media_id NOT IN (SELECT media_id FROM media_assets)", []).unwrap_or(0) as i64;
            let orphan_requests = conn.execute("DELETE FROM media_requests WHERE media_id NOT IN (SELECT media_id FROM media_assets)", []).unwrap_or(0) as i64;
            let counts = json!({
                "assets": count(&conn, "media_assets"), "evidence": count(&conn, "media_evidence"), "tasks": count(&conn, "media_tasks"),
                "requests": count(&conn, "media_requests"), "tombstones": count(&conn, "media_tombstones"), "cleanupAudit": count(&conn, "media_cleanup_audit"),
                "reconJobs": count(&conn, "media_recon_jobs"), "reconSnapshots": count(&conn, "media_recon_snapshots"),
            });
            (recon_jobs, recon_snapshots, orphan_requests, counts)
        };
        let outcome = if failed.is_empty() { "completed" } else if purged.is_empty() && source_changes.is_empty() { "failed" } else { "partial" };
        let report = json!({
            "runId": run_id, "trigger": trigger, "outcome": outcome, "startedAt": started_at, "completedAt": now,
            "dryRun": dry_run, "ttlMs": ttl_ms, "scannedAssets": listed.len(),
            "expiredAssetIds": expired_asset_ids, "purged": purged, "failed": failed, "sourceChanges": source_changes,
            "removed": {"reconJobs": recon_jobs, "reconSnapshots": recon_snapshots, "orphanRequests": orphan_requests},
            "counts": snapshot,
        });
        let audit_id = self.next_id("cln");
        if !dry_run {
            let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
            conn.execute("INSERT INTO media_cleanup_audit(audit_id, media_id, trigger, outcome, removed_json, cache_removed_files, cache_removed_bytes, diagnostic_code, started_at, completed_at) VALUES (?1, 'maintenance', 'maintenance', ?2, ?3, 0, 0, NULL, ?4, ?4)", params![audit_id, outcome, report.to_string(), now]).map_err(|_| MediaError::write_failed())?;
            conn.execute("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('maintenance_last', ?1)", [report.to_string()]).map_err(|_| MediaError::write_failed())?;
        }
        Ok(MediaMaintenanceAdminResult { ok: true, status: Some(outcome.into()), tasks: None, audit: if dry_run { None } else { Some(vec![json!({"auditId": audit_id, "trigger": "maintenance", "outcome": outcome})]) }, report: Some(report) })
    }

    /// Scheduled (background) maintenance entry: same sweep with trigger `scheduled`.
    pub fn run_scheduled_maintenance(&self) {
        let _ = self.run_maintenance_sweep(false, "scheduled");
    }
}
