//! Worker-owned media maintenance contract tests (#77): cleanup audit, recon tables and consistency.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::media::{
    MediaCallCtx, MediaImageCapability, MediaInputGrant, MediaInputKind, MediaMaintenanceAdminAction as Action,
    MediaMaintenanceAdminRequest, MediaOpenRequest, MediaSourceRequest,
};
use dsh_copilot_media_worker::media::MediaCore;

static NEXT: AtomicU64 = AtomicU64::new(1);

fn temp_dir() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("dsh-media-maintenance-test-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().parent().unwrap()
        .join("docs").join("implementation").join("media").join("gold").join("fixtures").join(name)
}

fn ctx_for(host_path: &Path, request_id: &str) -> MediaCallCtx {
    let locator = host_path.to_string_lossy().to_string();
    MediaCallCtx {
        call: CallCtx {
            actor: Actor { principal: Principal { id: "owner".into(), kind: PrincipalKind::Owner }, scopes: vec![ScopeRef { kind: ScopeKind::Session, id: "session-1".into() }], is_subagent: false, agent_id: None, cwd: None, roles: vec!["media-user".into()] },
            purpose: CallPurpose::Tool, request_id: request_id.into(), deadline: None, signal: None,
        },
        turn_id: "turn-1".into(),
        inputs: vec![MediaInputGrant { kind: MediaInputKind::LocalPath, locator: locator.clone(), host_path: locator, attachment_id: None, display_name: None, declared_bytes: None }],
        image_capability: MediaImageCapability::Supported,
        lineage: None,
    }
}

fn request(action: Action) -> MediaMaintenanceAdminRequest {
    MediaMaintenanceAdminRequest { action, media_id: None, dry_run: None, trigger: None, limit: None }
}

#[test]
fn maintenance_runs_inside_the_worker_and_cleans_recon_tables_and_audit() {
    let dir = temp_dir();
    let db = dir.join("media.sqlite");
    let source = dir.join("tone.wav");
    fs::copy(fixture("tone-2s.wav"), &source).unwrap();
    let core = MediaCore::open(&db).expect("open media core");
    let opened = core.open_media(MediaOpenRequest { recon_opt_out: None,  recon: None, source: MediaSourceRequest::LocalPath { locator: source.to_string_lossy().into() } }, ctx_for(&source, "maint-open-1")).expect("open");
    let media_id = opened.media_id.clone();

    let other = rusqlite::Connection::open(&db).unwrap();
    other.execute("INSERT INTO media_recon_jobs(job_id, media_id, status, range_start_ms, range_end_ms, policy, created_at, updated_at) VALUES ('job-1', ?1, 'queued', 0, 1000, 'default', 't', 't')", [&media_id]).unwrap();
    other.execute("INSERT INTO media_recon_snapshots(snapshot_id, media_id, range_start_ms, range_end_ms, coverage_json, captured_at) VALUES ('snap-1', ?1, 0, 1000, '{}', 't')", [&media_id]).unwrap();

    let run = core.maintenance(&request(Action::RunMaintenance)).expect("run maintenance");
    assert!(run.ok);
    assert_eq!(run.status.as_deref(), Some("completed"));
    let report = run.report.expect("report");
    assert_eq!(report["counts"]["reconJobs"], 1);
    assert_eq!(report["counts"]["reconSnapshots"], 1);
    let status = core.maintenance(&request(Action::MaintenanceStatus)).expect("maintenance status");
    assert_eq!(status.status.as_deref(), Some("completed"));
    assert!(status.report.is_some());

    let audit = core.maintenance(&request(Action::ListCleanupAudit)).expect("audit");
    let entries = audit.audit.unwrap();
    assert!(entries.iter().any(|entry| entry["trigger"] == "maintenance"));

    let migration = core.maintenance(&request(Action::MigrationStatus)).expect("migration status");
    assert_eq!(migration.report.unwrap()["schemaVersion"], 10);

    let consistency = core.maintenance(&request(Action::ConsistencyCheck)).expect("consistency");
    assert!(consistency.ok);
    assert_eq!(consistency.report.unwrap()["integrity"], "ok");

    let mut state = request(Action::SourceState); state.media_id = Some(media_id.clone());
    let state = core.maintenance(&state).expect("source state");
    assert_eq!(state.status.as_deref(), Some("available"));

    assert!(core.delete_media(&media_id).expect("delete media"));
    let jobs: i64 = other.query_row("SELECT count(*) FROM media_recon_jobs WHERE media_id = ?1", [&media_id], |row| row.get(0)).unwrap();
    let snapshots: i64 = other.query_row("SELECT count(*) FROM media_recon_snapshots WHERE media_id = ?1", [&media_id], |row| row.get(0)).unwrap();
    assert_eq!((jobs, snapshots), (0, 0), "delete_media cascades the v7 recon reserve tables");
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn maintenance_delete_action_reports_not_found_and_list_tasks_is_bounded() {
    let dir = temp_dir();
    let db = dir.join("media.sqlite");
    let core = MediaCore::open(&db).expect("open media core");
    let mut delete = request(Action::Delete); delete.media_id = Some("med_missing".into());
    let result = core.maintenance(&delete).expect("delete missing is not an error");
    assert!(result.ok);
    assert_eq!(result.status.as_deref(), Some("not_found"));
    let tasks = core.maintenance(&request(Action::ListTasks)).expect("list tasks");
    assert_eq!(tasks.tasks.unwrap().len(), 0);
    let repair = core.maintenance(&request(Action::ConsistencyRepair)).expect("consistency repair runs");
    assert!(repair.ok);
    assert_eq!(repair.status.as_deref(), Some("ok"));
    assert_eq!(repair.report.expect("repair report")["repaired"], true);
    let refreshed = core.maintenance(&request(Action::RefreshSources)).expect("refresh sources");
    assert_eq!(refreshed.report.unwrap()["checked"], 0);
    let _ = fs::remove_dir_all(&dir);
}
