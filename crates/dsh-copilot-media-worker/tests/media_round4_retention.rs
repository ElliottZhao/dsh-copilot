//! Round 4 W3: TTL retention sweep, layered per-asset frame cache, missing-frame recovery and purge cascade.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef, TimeRange};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::media::{
    MediaCallCtx, MediaImageCapability, MediaInspectModality, MediaInspectRequest, MediaInspectStatus,
    MediaInputGrant, MediaInputKind, MediaMaintenanceAdminAction as MaintAction,
    MediaMaintenanceAdminRequest as MaintRequest, MediaOpenRequest, MediaOverviewRequest, MediaSourceRequest,
};
use dsh_copilot_media_worker::media::{MediaCore, MediaCoreConfig};
use serde_json::Value;

static NEXT: AtomicU64 = AtomicU64::new(1);
fn temp_dir() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("dsh-media-r4-retention-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}
fn fixture(name: &str) -> PathBuf { Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join(name) }
fn actor() -> Actor {
    Actor {
        principal: Principal { id: "owner".into(), kind: PrincipalKind::Owner },
        scopes: vec![ScopeRef { kind: ScopeKind::Session, id: "session-1".into() }],
        is_subagent: false, agent_id: None, cwd: None, roles: vec!["media-admin".into()],
    }
}
fn admin_ctx(request_id: &str) -> CallCtx { CallCtx { actor: actor(), purpose: CallPurpose::Admin, request_id: request_id.into(), deadline: None, signal: None } }
fn media_ctx(source: &Path, request_id: &str) -> MediaCallCtx {
    let locator = source.to_string_lossy().to_string();
    MediaCallCtx {
        call: CallCtx { actor: actor(), purpose: CallPurpose::Tool, request_id: request_id.into(), deadline: None, signal: None },
        turn_id: "turn-1".into(),
        inputs: vec![MediaInputGrant { kind: MediaInputKind::LocalPath, locator: locator.clone(), host_path: locator, attachment_id: None, display_name: None, declared_bytes: None }],
        image_capability: MediaImageCapability::Supported,
        lineage: None,
    }
}

struct Opened { dir: PathBuf, db: PathBuf, source: PathBuf, core: MediaCore, media_id: String }

fn open_fixture(tweak: impl FnOnce(&mut MediaCoreConfig)) -> Opened {
    let dir = temp_dir();
    let db = dir.join("media.sqlite");
    let source = dir.join("tiny.mkv");
    fs::copy(fixture("tiny-2s.mkv"), &source).unwrap();
    let mut config = MediaCoreConfig::new(&db);
    config.maintenance_interval_ms = 0;
    tweak(&mut config);
    let core = MediaCore::open_with_config(config).expect("open media core");
    let opened = core.open_media(MediaOpenRequest { recon_opt_out: None,  recon: None, source: MediaSourceRequest::LocalPath { locator: source.to_string_lossy().into() } }, media_ctx(&source, "retention-open")).expect("open media");
    Opened { dir, db, source, core, media_id: opened.media_id }
}

fn inspect_request(media_id: &str) -> MediaInspectRequest {
    MediaInspectRequest {
        media_id: media_id.into(),
        range: Some(TimeRange { start_ms: 0, end_ms: 1500 }),
        modalities: Some(vec![MediaInspectModality::Frames]),
        fps: Some(1.0), resolution: None, size: None, crop: None, defer_delivery: None,
    }
}
fn maintenance(action: MaintAction, dry_run: Option<bool>) -> MaintRequest { MaintRequest { action, media_id: None, dry_run, trigger: None, limit: None } }
fn cache_dir(opened: &Opened) -> PathBuf { opened.dir.join("media-worker-artifacts").join(&opened.media_id) }
fn files_in(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(entries) = fs::read_dir(dir) { for entry in entries.filter_map(Result::ok) { let path = entry.path(); if path.is_dir() { out.extend(files_in(&path)); } else if path.is_file() { out.push(path); } } }
    out
}
fn set_updated_at(db: &Path, media_id: &str, value: &str) {
    let conn = rusqlite::Connection::open(db).unwrap();
    conn.execute("UPDATE media_assets SET updated_at=?1 WHERE media_id=?2", rusqlite::params![value, media_id]).unwrap();
}
fn updated_at(db: &Path, media_id: &str) -> String {
    let conn = rusqlite::Connection::open(db).unwrap();
    conn.query_row("SELECT updated_at FROM media_assets WHERE media_id=?1", [media_id], |row| row.get(0)).unwrap()
}

#[test]
fn ttl_retention_dry_run_purges_expired_asset_through_ttl_trigger_and_removes_layered_frame_cache() {
    let opened = open_fixture(|config| { config.retention_ttl_ms = 1000; });
    assert_eq!(opened.core.retention_ttl_ms(), 1000);
    let inspected = opened.core.inspect(inspect_request(&opened.media_id), media_ctx(&opened.source, "retention-inspect")).expect("inspect frames");
    assert_eq!(inspected.result.status, MediaInspectStatus::Ok, "missing={:?}", inspected.result.missing);
    assert!(!inspected.result.frames.is_empty(), "real ffmpeg frames must be extracted");
    // Layered cache: `<artifact_dir>/<mediaId>/<artifact>.jpg`.
    let dir = cache_dir(&opened);
    let cached_files = files_in(&dir);
    assert_eq!(cached_files.len(), inspected.result.frames.len());
    for file in &cached_files { assert_eq!(file.parent(), Some(dir.as_path())); assert!(file.extension().and_then(|value| value.to_str()) == Some("jpg")); }
    let evidence_before: i64 = rusqlite::Connection::open(&opened.db).unwrap().query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1", [&opened.media_id], |row| row.get(0)).unwrap();
    assert!(evidence_before > 0);
    // Touching on successful use refreshes the idle-retention anchor (legacy touchMedia semantics).
    set_updated_at(&opened.db, &opened.media_id, "2000-01-01T00:00:00.000Z");
    opened.core.overview(MediaOverviewRequest { recon_opt_out: None,  media_id: opened.media_id.clone(), range: None, level: None, limit: None, confirm: None, recon: None }, media_ctx(&opened.source, "retention-overview")).expect("overview");
    let touched = updated_at(&opened.db, &opened.media_id);
    assert_ne!(touched, "2000-01-01T00:00:00.000Z", "a successful read/use refreshes the retention anchor");
    set_updated_at(&opened.db, &opened.media_id, "2000-01-01T00:00:00.000Z");
    // Dry run reports the expired asset without deleting anything.
    let dry = opened.core.maintenance(&maintenance(MaintAction::RunMaintenance, Some(true))).expect("dry-run maintenance");
    assert_eq!(dry.status.as_deref(), Some("completed"));
    let report = dry.report.expect("dry-run report");
    assert_eq!(report["dryRun"], true);
    assert_eq!(report["ttlMs"], 1000);
    assert_eq!(report["expiredAssetIds"], serde_json::json!([opened.media_id.clone()]));
    assert_eq!(report["purged"], serde_json::json!([]));
    assert_eq!(report["counts"]["assets"], 1, "dry run never deletes");
    assert!(dir.is_dir() && files_in(&dir).len() == inspected.result.frames.len());
    // Real sweep purges through the transactional cascade with trigger `ttl`.
    let run = opened.core.maintenance(&maintenance(MaintAction::RunMaintenance, None)).expect("ttl maintenance");
    assert!(run.ok);
    assert_eq!(run.status.as_deref(), Some("completed"));
    let report = run.report.expect("maintenance report");
    assert_eq!(report["outcome"], "completed");
    assert_eq!(report["expiredAssetIds"], serde_json::json!([opened.media_id.clone()]));
    let purged = report["purged"].as_array().expect("purged records");
    assert_eq!(purged.len(), 1);
    assert_eq!(purged[0]["trigger"], "ttl");
    assert_eq!(purged[0]["existed"], true);
    assert_eq!(purged[0]["cacheRemovedFiles"], inspected.result.frames.len());
    assert!(purged[0]["cacheRemovedBytes"].as_u64().unwrap() > 0);
    assert_eq!(report["counts"]["assets"], 0);
    assert_eq!(report["counts"]["evidence"], 0);
    assert_eq!(report["counts"]["tombstones"], 1);
    assert!(!dir.exists(), "the per-asset layered frame cache directory is removed");
    assert!(opened.source.is_file(), "TTL cleanup must never delete the original file");
    let conn = rusqlite::Connection::open(&opened.db).unwrap();
    let audit: (String, String, i64, i64) = conn.query_row("SELECT trigger, outcome, cache_removed_files, cache_removed_bytes FROM media_cleanup_audit WHERE media_id=?1 ORDER BY completed_at DESC, audit_id DESC LIMIT 1", [&opened.media_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))).unwrap();
    assert_eq!(audit.0, "ttl");
    assert_eq!(audit.1, "completed");
    assert_eq!(audit.2, inspected.result.frames.len() as i64);
    assert!(audit.3 > 0);
    let maintenance_audit: i64 = conn.query_row("SELECT count(*) FROM media_cleanup_audit WHERE media_id='maintenance' AND trigger='maintenance'", [], |row| row.get(0)).unwrap();
    assert!(maintenance_audit >= 1);
    drop(conn);
    let err = opened.core.overview(MediaOverviewRequest { recon_opt_out: None,  media_id: opened.media_id.clone(), range: None, level: None, limit: None, confirm: None, recon: None }, media_ctx(&opened.source, "retention-overview-after")).expect_err("purged asset is not readable");
    // Authorization is checked before asset existence so a missing grant never reveals whether a
    // purged/foreign media id exists.
    assert_eq!(err.code, DomainErrorCode::MediaSourceUnauthorized);
    let healthy = opened.core.consistency_check_report(None).expect("consistency after purge");
    assert_eq!(healthy["healthy"], true, "report={healthy}");
    assert_eq!(healthy["cache"]["frameFiles"], 0);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);
}

#[test]
fn scheduled_maintenance_sweep_uses_the_ttl_trigger_and_records_its_report() {
    let opened = open_fixture(|config| { config.retention_ttl_ms = 1; });
    set_updated_at(&opened.db, &opened.media_id, "2000-01-01T00:00:00.000Z");
    opened.core.run_scheduled_maintenance();
    let conn = rusqlite::Connection::open(&opened.db).unwrap();
    let assets: i64 = conn.query_row("SELECT count(*) FROM media_assets WHERE media_id=?1", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(assets, 0, "the scheduled sweep purges expired assets");
    let ttl_audit: i64 = conn.query_row("SELECT count(*) FROM media_cleanup_audit WHERE media_id=?1 AND trigger='ttl'", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(ttl_audit, 1);
    let last: String = conn.query_row("SELECT value FROM schema_meta WHERE key='maintenance_last'", [], |row| row.get(0)).unwrap();
    let report: Value = serde_json::from_str(&last).unwrap();
    assert_eq!(report["trigger"], "scheduled");
    assert_eq!(report["outcome"], "completed");
    assert_eq!(report["purged"].as_array().unwrap().len(), 1);
    drop(conn);
    let status = opened.core.maintenance(&maintenance(MaintAction::MaintenanceStatus, None)).expect("maintenance status");
    assert_eq!(status.status.as_deref(), Some("completed"));
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);
}

#[test]
fn inspect_recovers_missing_cached_frame_files_and_consistency_stays_healthy() {
    let opened = open_fixture(|_| {});
    let request = inspect_request(&opened.media_id);
    let first = opened.core.inspect(request.clone(), media_ctx(&opened.source, "recovery-inspect-1")).expect("first inspect");
    assert_eq!(first.result.status, MediaInspectStatus::Ok);
    assert!(!first.result.reused);
    let dir = cache_dir(&opened);
    let files = files_in(&dir);
    assert_eq!(files.len(), first.result.frames.len());
    // Corrupt the cache by deleting one real frame file.
    fs::remove_file(&files[0]).unwrap();
    let damaged = opened.core.consistency_check_report(Some(&opened.media_id)).expect("consistency sees the missing file");
    assert_eq!(damaged["healthy"], false);
    assert_eq!(damaged["cache"]["missingFiles"], 1);
    // Inspect recovers by re-extracting from the source and replacing the stale cache mapping.
    let recovered = opened.core.inspect(request.clone(), media_ctx(&opened.source, "recovery-inspect-2")).expect("recovery inspect");
    assert_eq!(recovered.result.status, MediaInspectStatus::Ok, "missing={:?}", recovered.result.missing);
    assert!(!recovered.result.reused, "a missing cache file forces real re-extraction");
    assert_eq!(recovered.result.frames.len(), first.result.frames.len());
    assert!(recovered.result.missing.is_empty());
    for frame in &recovered.result.frames { assert!(dir.join(format!("{}.jpg", frame.artifact.artifact_id)).is_file(), "recovered frame files exist in the per-asset layer"); }
    let conn = rusqlite::Connection::open(&opened.db).unwrap();
    let rows: i64 = conn.query_row("SELECT count(*) FROM media_inspect_frames WHERE media_id=?1", [&opened.media_id], |row| row.get(0)).unwrap();
    let distinct: i64 = conn.query_row("SELECT count(DISTINCT artifact_id) FROM media_inspect_frames WHERE media_id=?1", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(rows, recovered.result.frames.len() as i64, "stale cache rows are replaced instead of accumulating forever");
    assert_eq!(distinct, rows);
    drop(conn);
    let healthy = opened.core.consistency_check_report(Some(&opened.media_id)).expect("consistency after recovery");
    assert_eq!(healthy["healthy"], true, "report={healthy}");
    assert_eq!(healthy["cache"]["missingFiles"], 0);
    assert_eq!(healthy["cache"]["orphanFiles"], 0);
    // After recovery the fresh cache is reused normally.
    let third = opened.core.inspect(request, media_ctx(&opened.source, "recovery-inspect-3")).expect("cached inspect after recovery");
    assert!(third.result.reused);
    assert_eq!(third.result.status, MediaInspectStatus::Ok);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);
}

#[test]
fn delete_media_cascade_removes_real_layered_cache_files_and_audits_counts_idempotently() {
    let opened = open_fixture(|_| {});
    let inspected = opened.core.inspect(inspect_request(&opened.media_id), media_ctx(&opened.source, "purge-inspect")).expect("inspect frames");
    assert!(!inspected.result.frames.is_empty());
    let dir = cache_dir(&opened);
    assert!(dir.is_dir());
    assert!(opened.core.delete_media(&opened.media_id).expect("delete media"));
    assert!(!dir.exists(), "delete cascade removes the per-asset frame cache directory");
    assert!(opened.source.is_file(), "originals are never deleted");
    let conn = rusqlite::Connection::open(&opened.db).unwrap();
    let audit: (i64, i64, String) = conn.query_row("SELECT cache_removed_files, cache_removed_bytes, trigger FROM media_cleanup_audit WHERE media_id=?1 ORDER BY completed_at DESC, audit_id DESC LIMIT 1", [&opened.media_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap();
    assert_eq!(audit.0, inspected.result.frames.len() as i64);
    assert!(audit.1 > 0);
    assert_eq!(audit.2, "delete");
    let audits_before: i64 = conn.query_row("SELECT count(*) FROM media_cleanup_audit", [], |row| row.get(0)).unwrap();
    drop(conn);
    assert_eq!(opened.core.delete_media(&opened.media_id).expect("second delete"), false, "repeat delete is idempotent");
    let conn = rusqlite::Connection::open(&opened.db).unwrap();
    let audits_after: i64 = conn.query_row("SELECT count(*) FROM media_cleanup_audit", [], |row| row.get(0)).unwrap();
    assert_eq!(audits_after, audits_before, "idempotent repeat writes no new audit row");
    let removed: Value = serde_json::from_str(&conn.query_row("SELECT removed_json FROM media_cleanup_audit WHERE media_id=?1 ORDER BY completed_at DESC, audit_id DESC LIMIT 1", [&opened.media_id], |row| row.get::<_, String>(0)).unwrap()).unwrap();
    assert_eq!(removed["inspectFrames"], inspected.result.frames.len() as i64);
    assert!(removed["evidence"].as_i64().unwrap() >= inspected.result.frames.len() as i64, "all authoritative evidence rows are counted as removed");
    drop(conn);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);
}

#[test]
fn maintenance_delete_rejects_path_traversal_ids_without_touching_files_outside_the_artifact_root() {
    let opened = open_fixture(|_| {});
    // Create the artifact root and a sentinel sibling directory with real files outside it.
    let artifact_root = opened.dir.join("media-worker-artifacts");
    fs::create_dir_all(&artifact_root).unwrap();
    let outside = opened.dir.join("outside");
    fs::create_dir_all(&outside).unwrap();
    let sentinel = outside.join("sentinel.txt");
    fs::write(&sentinel, b"keep me").unwrap();
    let absolute = outside.to_string_lossy().to_string();
    let traversal_ids = ["../outside", "..", ".", "med_x/../../outside", "..\\outside", absolute.as_str(), "sub/child", "C:evil", "med_trailing."];
    for id in traversal_ids {
        for action in [MaintAction::Delete, MaintAction::Purge] {
            let mut req = maintenance(action, None);
            req.media_id = Some(id.to_string());
            let error = opened.core.maintenance(&req).expect_err("path traversal mediaId must be rejected");
            assert_eq!(error.code, DomainErrorCode::MediaInvalidInput, "id={id}");
            assert!(sentinel.is_file(), "sentinel outside artifact_dir must survive id={id}");
        }
        let error = opened.core.delete_media(id).expect_err("delete_media also rejects unsafe ids");
        assert_eq!(error.code, DomainErrorCode::MediaInvalidInput, "id={id}");
    }
    assert!(sentinel.is_file());
    assert_eq!(fs::read(&sentinel).unwrap(), b"keep me");
    // The legitimate asset is untouched by all rejected calls.
    let count: i64 = rusqlite::Connection::open(&opened.db).unwrap().query_row("SELECT count(*) FROM media_assets WHERE media_id=?1", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(count, 1);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);
}

#[test]
fn delete_media_only_cleans_cache_directly_beneath_the_artifact_root() {
    // Nonexistent asset id: a leftover per-asset cache dir under the artifact root is still cleaned,
    // and a symlink/junction escaping the artifact root is never followed or deleted.
    let dir = temp_dir();
    let db = dir.join("media.sqlite");
    let core = MediaCore::open(&db).unwrap();
    let root = dir.join("media-worker-artifacts");
    let leftover = root.join("med_missing");
    fs::create_dir_all(&leftover).unwrap();
    fs::write(leftover.join("frame.jpg"), b"x").unwrap();
    let outside = dir.join("outside");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("keep.txt"), b"keep").unwrap();
    let (existed, removed, bytes) = core.delete_media_with_trigger("med_missing", "delete").expect("safe nonexistent id");
    assert!(!existed);
    assert_eq!((removed, bytes), (1, 1));
    assert!(!leftover.exists());
    assert!(outside.join("keep.txt").is_file());
    #[cfg(windows)] { let _ = std::os::windows::fs::symlink_dir(&outside, root.join("med_link")); }
    #[cfg(unix)] { let _ = std::os::unix::fs::symlink(&outside, root.join("med_link")); }
    let linked = root.join("med_link");
    if linked.symlink_metadata().is_ok() {
        let result = core.delete_media_with_trigger("med_link", "delete").expect("safe segment but escaping link");
        assert_eq!(result, (false, 0, 0), "a symlink escaping artifact_dir must not be followed/deleted");
        assert!(outside.join("keep.txt").is_file());
    }
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}
