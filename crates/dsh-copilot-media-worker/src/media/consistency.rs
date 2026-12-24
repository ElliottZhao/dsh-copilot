//! Worker-owned maintenance consistency: detect and repair derived search/embedding indexes and orphan frame cache files without touching authoritative evidence.

use std::collections::{HashMap, HashSet};
use std::fs;

use rusqlite::Connection;
use serde_json::{json, Value};

use super::search::search_index_status_for;
use super::{MediaCore, MediaError, MediaResult};

const MAX_REPORTED_ISSUES: usize = 500;

fn count(conn: &Connection, table: &str) -> i64 {
    conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| row.get(0)).unwrap_or(0)
}

fn asset_ids(conn: &Connection, media_id: Option<&str>) -> Vec<String> {
    match media_id {
        Some(id) => vec![id.to_string()],
        None => {
            let Ok(mut statement) = conn.prepare("SELECT media_id FROM media_assets ORDER BY media_id") else { return Vec::new(); };
            let Ok(rows) = statement.query_map([], |row| row.get::<_, String>(0)) else { return Vec::new(); };
            rows.filter_map(std::result::Result::ok).collect()
        }
    }
}

fn known_asset_ids(conn: &Connection) -> HashSet<String> {
    let Ok(mut statement) = conn.prepare("SELECT media_id FROM media_assets") else { return HashSet::new(); };
    let Ok(rows) = statement.query_map([], |row| row.get::<_, String>(0)) else { return HashSet::new(); };
    rows.filter_map(std::result::Result::ok).collect()
}

fn derived_media_ids(conn: &Connection, queries: &[&str]) -> HashSet<String> {
    let mut ids = HashSet::new();
    for sql in queries {
        let Ok(mut statement) = conn.prepare(sql) else { continue; };
        let Ok(rows) = statement.query_map([], |row| row.get::<_, String>(0)) else { continue; };
        for id in rows.filter_map(std::result::Result::ok) { ids.insert(id); }
    }
    ids
}

fn referenced_frame_files(conn: &Connection) -> Vec<(String, String)> {
    let Ok(mut statement) = conn.prepare("SELECT file_name, media_id FROM media_inspect_frames ORDER BY media_id, file_name") else { return Vec::new(); };
    let Ok(rows) = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))) else { return Vec::new(); };
    rows.filter_map(std::result::Result::ok).collect()
}

fn disk_cache_files(dir: &std::path::Path) -> Vec<String> {
    fn walk(root: &std::path::Path, current: &std::path::Path, out: &mut Vec<String>) {
        let Ok(entries) = fs::read_dir(current) else { return; };
        for entry in entries.filter_map(std::result::Result::ok) {
            let Ok(name) = entry.file_name().into_string() else { continue; };
            let path = entry.path();
            if entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
                // Transient extraction work directories are not cache layers.
                if current == root && name.starts_with("tmp-") { continue; }
                walk(root, &path, out);
            } else if path.is_file() {
                if let Ok(relative) = path.strip_prefix(root) { out.push(relative.to_string_lossy().replace('\\', "/")); }
            }
        }
    }
    let mut out = Vec::new();
    walk(dir, dir, &mut out);
    out.sort();
    out
}

impl MediaCore {
    pub fn consistency_check_report(&self, media_id: Option<&str>) -> MediaResult<Value> {
        let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
        if let Some(id) = media_id { self.get_asset(&conn, id)?; }
        self.consistency_report_locked(&conn, media_id)
    }

    fn consistency_report_locked(&self, conn: &Connection, media_id: Option<&str>) -> MediaResult<Value> {
        let assets = asset_ids(conn, media_id);
        let mut issues: Vec<Value> = Vec::new();
        let mut push_issue = |code: &str, asset: Option<&str>, repairable: bool, severity: &str| {
            if issues.len() < MAX_REPORTED_ISSUES {
                issues.push(json!({ "code": code, "mediaId": asset, "severity": severity, "repairable": repairable }));
            }
        };
        let integrity: String = conn.query_row("PRAGMA quick_check", [], |row| row.get(0)).unwrap_or_else(|_| "error".into());
        let integrity_ok = integrity == "ok";
        if !integrity_ok { push_issue("sqlite_integrity_failed", None, false, "error"); }
        let foreign_key_violations: i64 = match conn.prepare("PRAGMA foreign_key_check") {
            Ok(mut statement) => statement.query_map([], |_row| Ok(())).map(|rows| rows.filter_map(std::result::Result::ok).count() as i64).unwrap_or(-1),
            Err(_) => -1,
        };
        if foreign_key_violations > 0 { push_issue("sqlite_foreign_key_violation", None, false, "error"); }

        let mut search_checked = 0u32; let mut search_ready = 0u32; let mut search_rebuild_required = 0u32;
        for asset_id in &assets {
            search_checked += 1;
            match search_index_status_for(conn, asset_id) {
                Ok(status) => {
                    if status.state == "ready" || status.expected_documents == 0 { search_ready += 1; }
                    else {
                        search_rebuild_required += 1;
                        let code = format!("search_index_{}", status.state);
                        push_issue(&code, Some(asset_id), true, "warning");
                    }
                }
                Err(_) => { search_rebuild_required += 1; push_issue("search_index_unreadable", Some(asset_id), true, "warning"); }
            }
        }

        let known = known_asset_ids(conn);
        let orphan_search_ids = derived_media_ids(conn, &["SELECT DISTINCT media_id FROM media_search_fts", "SELECT media_id FROM media_search_index_meta"]).into_iter().filter(|id| !known.contains(id)).collect::<Vec<_>>();
        let orphan_embedding_ids = derived_media_ids(conn, &["SELECT DISTINCT media_id FROM media_embedding_vectors", "SELECT media_id FROM media_embedding_index_meta"]).into_iter().filter(|id| !known.contains(id)).collect::<Vec<_>>();
        if !orphan_search_ids.is_empty() { push_issue("orphan_search_index_rows", None, true, "warning"); }
        if !orphan_embedding_ids.is_empty() { push_issue("orphan_embedding_index_rows", None, true, "warning"); }

        let mut sources_checked = 0u32; let mut sources_unavailable = 0u32;
        for asset_id in &assets {
            let availability: Option<(String, Option<String>)> = conn.query_row("SELECT availability, availability_reason FROM media_assets WHERE media_id=?1", [asset_id], |row| Ok((row.get(0)?, row.get(1)?))).ok();
            if let Some((availability, _reason)) = availability {
                sources_checked += 1;
                if availability != "available" {
                    sources_unavailable += 1;
                    let code = format!("source_{availability}");
                    push_issue(&code, Some(asset_id), true, "warning");
                }
            }
        }

        let referenced = referenced_frame_files(conn);
        // Layered cache keys are relative to the artifact root: `<mediaId>/<fileName>`.
        let referenced_names: HashSet<String> = referenced.iter().map(|(name, owner)| format!("{owner}/{name}")).collect();
        let disk_files = disk_cache_files(&self.artifact_dir);
        let orphan_files = disk_files.iter().filter(|name| !referenced_names.contains(name.as_str())).count() as u32;
        if orphan_files > 0 { push_issue("orphan_cache_file", None, true, "warning"); }
        let scoped: HashSet<&str> = assets.iter().map(String::as_str).collect();
        let mut missing_files = 0u32;
        let mut missing_seen: HashSet<String> = HashSet::new();
        for (name, owner) in &referenced {
            let relative = format!("{owner}/{name}");
            if !scoped.contains(owner.as_str()) || missing_seen.contains(&relative) { continue; }
            if !self.frame_cache_path(owner, name).is_file() {
                missing_seen.insert(relative);
                missing_files += 1;
                push_issue("inspect_frame_file_missing", Some(owner), false, "warning");
            }
        }

        let healthy = issues.is_empty();
        let repairable = issues.iter().any(|issue| issue["repairable"] == true);
        Ok(json!({
            "contractVersion": 1,
            "checkedAt": self.now(),
            "integrity": integrity,
            "foreignKeyViolations": foreign_key_violations.max(0),
            "healthy": healthy,
            "repairable": repairable,
            "issues": issues,
            "assets": count(conn, "media_assets"),
            "evidence": count(conn, "media_evidence"),
            "tombstones": count(conn, "media_tombstones"),
            "scope": { "mediaId": media_id, "assetsChecked": assets.len() },
            "indexes": {
                "search": { "checked": search_checked, "ready": search_ready, "rebuildRequired": search_rebuild_required },
                "embedding": { "checked": 0, "ready": 0, "rebuildRequired": 0, "configured": false }
            },
            "cache": { "frameFiles": disk_files.len(), "orphanFiles": orphan_files, "missingFiles": missing_files },
            "sources": { "checked": sources_checked, "unavailable": sources_unavailable }
        }))
    }

    pub fn consistency_repair_report(&self, media_id: Option<&str>, dry_run: bool) -> MediaResult<Value> {
        {
            let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
            if let Some(id) = media_id { self.get_asset(&conn, id)?; }
        }
        if dry_run {
            let report = self.consistency_check_report(media_id)?;
            return Ok(json!({
                "dryRun": true, "repaired": false, "repairedAt": self.now(),
                "rebuiltSearchIndexes": [], "removedOrphanCacheFiles": 0, "removedOrphanIndexRows": 0,
                "remainingIssues": report["issues"].clone(), "report": report,
            }));
        }
        // Derived text indexes can be rebuilt safely from authoritative evidence; orphan FTS/meta rows are purged.
        let search_repair = self.search_consistency_repair()?;
        let mut removed_orphan_embedding_rows = 0u32;
        let mut removed_orphan_cache_files = 0u32;
        {
            let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
            if media_id.is_some() {
                // Scoped repair only refreshes the requested asset, but rebuild lists still report the global derived pass below.
            }
            removed_orphan_embedding_rows += conn.execute("DELETE FROM media_embedding_vectors WHERE media_id NOT IN (SELECT media_id FROM media_assets)", []).map_err(|_| MediaError::write_failed())? as u32;
            removed_orphan_embedding_rows += conn.execute("DELETE FROM media_embedding_index_meta WHERE media_id NOT IN (SELECT media_id FROM media_assets)", []).map_err(|_| MediaError::write_failed())? as u32;
            let referenced: HashSet<String> = referenced_frame_files(&conn).into_iter().map(|(name, owner)| format!("{owner}/{name}")).collect();
            for relative in disk_cache_files(&self.artifact_dir) {
                if referenced.contains(&relative) { continue; }
                let path = self.artifact_dir.join(relative.replace('/', std::path::MAIN_SEPARATOR_STR));
                if fs::remove_file(&path).is_ok() { removed_orphan_cache_files += 1; }
            }
            let scoped = asset_ids(&conn, media_id);
            for asset_id in scoped { let _ = self.refresh_source_state(&conn, &asset_id); }
        }
        let report = self.consistency_check_report(media_id)?;
        let healthy = report["healthy"] == true;
        Ok(json!({
            "dryRun": false,
            "repaired": healthy,
            "repairedAt": self.now(),
            "rebuiltSearchIndexes": search_repair.rebuilt_indexes,
            "removedOrphanCacheFiles": removed_orphan_cache_files,
            "removedOrphanIndexRows": search_repair.removed_orphan_rows + removed_orphan_embedding_rows,
            "remainingIssues": report["issues"].clone(),
            "report": report,
        }))
    }
}
