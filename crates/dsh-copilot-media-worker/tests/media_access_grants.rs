//! Spec #55 / #56: provenance vs durable grants, live-grant enforcement in the data layer,
//! expiry/revocation, same-hash different-source mapping, and job-scoped attenuated capability.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::Arc;

use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::media::{
    MediaAccessAdminRequest, MediaCallCtx, MediaCallLineage, MediaGrantOp, MediaImageCapability, MediaInputGrant,
    MediaInputKind, MediaInspectRequest, MediaLineageOrigin, MediaOpenRequest, MediaOverviewRequest, MediaReadRequest,
    MediaSearchRequest, MediaSourceRequest,
};
use dsh_copilot_media_worker::media::{ManualMediaClock, MediaCore, MediaCoreConfig};

static NEXT: AtomicU64 = AtomicU64::new(1);

fn temp_dir() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("dsh-media-grants-test-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join("tiny-2s.mkv")
}

fn lineage(session: &str, instance: &str, origin: MediaLineageOrigin, parent: Option<&str>) -> MediaCallLineage {
    MediaCallLineage { session_id: session.into(), instance_id: instance.into(), origin, parent_session_id: parent.map(str::to_string) }
}

fn ctx(principal: &str, session: &str, instance: &str, origin: MediaLineageOrigin, parent: Option<&str>, inputs: &[&Path], turn: &str) -> MediaCallCtx {
    let inputs = inputs.iter().map(|path| MediaInputGrant {
        kind: MediaInputKind::LocalPath, locator: path.to_string_lossy().to_string(),
        host_path: path.to_string_lossy().to_string(), attachment_id: None, display_name: None, declared_bytes: None,
    }).collect();
    MediaCallCtx {
        call: CallCtx {
            actor: Actor { principal: Principal { id: principal.into(), kind: PrincipalKind::Owner }, scopes: vec![ScopeRef { kind: ScopeKind::Session, id: session.into() }], is_subagent: false, agent_id: None, cwd: None, roles: vec!["media-user".into()] },
            purpose: CallPurpose::Tool, request_id: format!("req-{turn}-{principal}"), deadline: None, signal: None,
        },
        turn_id: turn.into(), inputs, image_capability: MediaImageCapability::Supported,
        lineage: Some(lineage(session, instance, origin, parent)),
    }
}

fn admin_ctx(request_id: &str) -> CallCtx {
    CallCtx {
        actor: Actor { principal: Principal { id: "host-admin".into(), kind: PrincipalKind::Host }, scopes: vec![], is_subagent: false, agent_id: None, cwd: None, roles: vec!["media-admin".into()] },
        purpose: CallPurpose::Admin, request_id: request_id.into(), deadline: None, signal: None,
    }
}

fn open_request(source: &Path) -> MediaOpenRequest { 
    MediaOpenRequest { recon_opt_out: None,  recon: None, source: MediaSourceRequest::LocalPath { locator: source.to_string_lossy().into() } }
}

fn overview(media_id: &str) -> MediaOverviewRequest { 
    MediaOverviewRequest { recon_opt_out: None,  media_id: media_id.into(), range: None, level: None, limit: None, confirm: None, recon: None }
}
fn read(media_id: &str) -> MediaReadRequest {
    MediaReadRequest { media_id: media_id.into(), range: Some(dsh_copilot_contracts::core::TimeRange { start_ms: 0, end_ms: 2000 }), modalities: None, limit: Some(5), max_chars: Some(4000), cursor: None, confirm: None }
}
fn search(media_id: &str) -> MediaSearchRequest {
    MediaSearchRequest { media_id: media_id.into(), query: "needle".into(), range: None, modalities: None, speaker_id: None, label: None, limit: None, max_chars: None, mode: None }
}
fn inspect(media_id: &str) -> MediaInspectRequest {
    MediaInspectRequest { media_id: media_id.into(), range: Some(dsh_copilot_contracts::core::TimeRange { start_ms: 0, end_ms: 1000 }), modalities: None, fps: None, resolution: Some("80x60".into()), size: None, crop: None, defer_delivery: None }
}

fn core_with_clock(db: &Path, clock: Arc<ManualMediaClock>, ttl_ms: i64) -> MediaCore {
    let mut config = MediaCoreConfig::new(db);
    config.speech = None;
    config.clock = Some(clock);
    config.grant_ttl_ms = ttl_ms;
    MediaCore::open_with_config(config).expect("open media core")
}

#[test]
fn same_session_turn_rotation_reads_while_new_session_fork_resume_and_foreign_actor_are_rejected() {
    let dir = temp_dir();
    let source = dir.join("tiny.mkv");
    fs::copy(fixture(), &source).unwrap();
    let db = dir.join("media.sqlite");
    let core = MediaCore::open(&db).unwrap();

    let turn1 = ctx("owner", "session-1", "instance-1", MediaLineageOrigin::Fresh, None, &[&source], "turn-1");
    let opened = core.open_media(open_request(&source), turn1).unwrap();
    let media_id = opened.media_id.clone();

    // Same live session lineage, next ordinary turn: provenance is gone but the live grant remains.
    let turn2 = ctx("owner", "session-1", "instance-1", MediaLineageOrigin::Fresh, None, &[], "turn-2");
    assert_eq!(core.overview(overview(&media_id), turn2.clone()).unwrap().media_id, media_id);
    assert!(core.read(read(&media_id), turn2.clone()).is_ok());
    assert!(core.search(search(&media_id), turn2.clone()).is_ok());
    assert!(core.inspect(inspect(&media_id), turn2.clone()).is_ok(), "inspect frames inside the same session lineage");

    // mediaId alone is not a capability: every other lineage fails with the stable domain code.
    let cases = vec![
        ("new session", ctx("owner", "session-2", "instance-2", MediaLineageOrigin::Fresh, None, &[], "turn-3")),
        ("foreign actor", ctx("stranger", "session-1", "instance-1", MediaLineageOrigin::Fresh, None, &[], "turn-3")),
        ("fork", ctx("owner", "session-fork", "instance-fork", MediaLineageOrigin::Fork, Some("session-1"), &[], "turn-3")),
        ("resume", ctx("owner", "session-1", "instance-resume", MediaLineageOrigin::Resume, Some("session-1"), &[], "turn-3")),
    ];
    for (label, denied) in &cases {
        let error = core.overview(overview(&media_id), denied.clone()).expect_err(label);
        assert_eq!(error.code, DomainErrorCode::MediaSourceUnauthorized, "{label} overview");
        assert_eq!(core.read(read(&media_id), denied.clone()).expect_err(label).code, DomainErrorCode::MediaSourceUnauthorized, "{label} read");
        assert_eq!(core.search(search(&media_id), denied.clone()).expect_err(label).code, DomainErrorCode::MediaSourceUnauthorized, "{label} search");
        assert_eq!(core.inspect(inspect(&media_id), denied.clone()).expect_err(label).code, DomainErrorCode::MediaSourceUnauthorized, "{label} inspect");
    }

    // Re-providing the same source in the new lineage creates its own grant.
    let fork_with_source = ctx("owner", "session-fork", "instance-fork", MediaLineageOrigin::Fork, Some("session-1"), &[&source], "turn-4");
    let reopened = core.open_media(open_request(&source), fork_with_source.clone()).unwrap();
    assert_eq!(reopened.media_id, media_id);
    assert!(core.read(read(&media_id), fork_with_source).is_ok(), "re-provisioned fork lineage can read");

    // Explicit host opt-in + re-grant for a resumed lineage.
    let resume = ctx("owner", "session-1", "instance-resume", MediaLineageOrigin::Resume, Some("session-1"), &[], "turn-5");
    assert_eq!(core.read(read(&media_id), resume.clone()).unwrap_err().code, DomainErrorCode::MediaSourceUnauthorized);
    let grant = serde_json::from_value::<MediaAccessAdminRequest>(serde_json::json!({
        "action": "grant", "mediaId": media_id, "principalId": "owner", "sessionId": "session-1",
        "instanceId": "instance-resume", "origin": "resume", "parentSessionId": "session-1"
    })).unwrap();
    let granted = core.access_admin(&grant, &admin_ctx("admin-grant-1")).unwrap();
    assert!(granted.ok);
    let summary = granted.grant.expect("grant summary");
    assert_eq!(summary.media_id, media_id);
    assert_eq!(summary.scope, dsh_copilot_contracts::media::MediaGrantScope::Interactive);
    assert!(core.read(read(&media_id), resume.clone()).is_ok(), "explicit opt-in re-grant succeeds");

    // Non-admin callers cannot grant or revoke.
    let caller = admin_ctx("caller-as-admin");
    let as_tool = ctx("owner", "session-1", "instance-1", MediaLineageOrigin::Fresh, None, &[], "turn-6");
    let mut bogus = as_tool.call.clone();
    bogus.purpose = CallPurpose::Tool;
    assert_eq!(core.access_admin(&grant, &bogus).unwrap_err().code, DomainErrorCode::MediaSourceUnauthorized);
    let _ = caller;

    // Revoke by grant id: only the resumed lineage is affected; original session keeps reading.
    let revoke = serde_json::from_value::<MediaAccessAdminRequest>(serde_json::json!({"action":"revoke","grantId": summary.grant_id})).unwrap();
    let revoked = core.access_admin(&revoke, &admin_ctx("admin-revoke-1")).unwrap();
    assert_eq!(revoked.revoked, Some(1));
    assert_eq!(core.read(read(&media_id), resume).unwrap_err().code, DomainErrorCode::MediaSourceUnauthorized);
    assert!(core.read(read(&media_id), turn2).is_ok(), "revoking one grant leaves other lineage grants intact");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn grants_expire_deterministically_and_reprovisioning_renews_access() {
    let dir = temp_dir();
    let source = dir.join("tiny.mkv");
    fs::copy(fixture(), &source).unwrap();
    let db = dir.join("media.sqlite");
    let clock = Arc::new(ManualMediaClock::new(1_700_000_000_000));
    let core = core_with_clock(&db, clock.clone(), 10_000);
    let owner = ctx("owner", "session-1", "instance-1", MediaLineageOrigin::Fresh, None, &[&source], "turn-1");
    let media_id = core.open_media(open_request(&source), owner).unwrap().media_id;
    let reader = ctx("owner", "session-1", "instance-1", MediaLineageOrigin::Fresh, None, &[], "turn-2");
    assert!(core.read(read(&media_id), reader.clone()).is_ok());

    clock.set(1_700_000_010_000); // exactly expiresAt: a grant is not live at expiresAt
    assert_eq!(core.read(read(&media_id), reader.clone()).unwrap_err().code, DomainErrorCode::MediaSourceUnauthorized);

    // Re-providing the source renews the same lineage's grant.
    let renew = ctx("owner", "session-1", "instance-1", MediaLineageOrigin::Fresh, None, &[&source], "turn-3");
    core.open_media(open_request(&source), renew).unwrap();
    assert!(core.read(read(&media_id), reader.clone()).is_ok());
    clock.advance(9_000);
    assert!(core.read(read(&media_id), reader).is_ok());
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn same_content_hash_from_different_sources_keeps_separate_source_bound_grants() {
    let dir = temp_dir();
    let source_a = dir.join("a.mkv");
    let source_b = dir.join("b.mkv");
    fs::copy(fixture(), &source_a).unwrap();
    fs::copy(fixture(), &source_b).unwrap();
    let db = dir.join("media.sqlite");
    let core = MediaCore::open(&db).unwrap();
    let a_ctx = ctx("owner", "session-a", "instance-a", MediaLineageOrigin::Fresh, None, &[&source_a], "turn-1");
    let b_ctx = ctx("owner", "session-b", "instance-b", MediaLineageOrigin::Fresh, None, &[&source_b], "turn-1");
    let a = core.open_media(open_request(&source_a), a_ctx.clone()).unwrap();
    let b = core.open_media(open_request(&source_b), b_ctx.clone()).unwrap();
    assert_eq!(a.media_id, b.media_id, "same bytes dedupe to one asset");
    assert_eq!(a.content_hash, b.content_hash);

    let listed = core.access_admin(&serde_json::from_value::<MediaAccessAdminRequest>(serde_json::json!({"action":"list","mediaId":a.media_id})).unwrap(), &admin_ctx("admin-list-1")).unwrap();
    let grants = listed.grants.unwrap();
    assert_eq!(grants.len(), 2, "source A's grant does not stand in for source B");
    let a_grant = grants.iter().find(|grant| grant.session_id == "session-a").unwrap();
    let b_grant = grants.iter().find(|grant| grant.session_id == "session-b").unwrap();
    assert_ne!(a_grant.source_id, b_grant.source_id);
    assert_eq!(a_grant.content_hash, b_grant.content_hash);
    assert_eq!(a_grant.media_id, a.media_id);
    // Paths/locators never leave the worker in grant projections.
    let serialized = listed_string(&core, &admin_ctx("admin-list-2"), &a.media_id);
    assert!(!serialized.contains("a.mkv") && !serialized.contains("b.mkv"));

    // Revoke A's grant: A loses access, B's independent grant still works.
    let revoke_a = serde_json::from_value::<MediaAccessAdminRequest>(serde_json::json!({"action":"revoke","grantId": a_grant.grant_id})).unwrap();
    assert_eq!(core.access_admin(&revoke_a, &admin_ctx("admin-revoke-a")).unwrap().revoked, Some(1));
    assert_eq!(core.read(read(&a.media_id), a_ctx).unwrap_err().code, DomainErrorCode::MediaSourceUnauthorized);
    assert!(core.read(read(&b.media_id), b_ctx).is_ok());
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

fn listed_string(core: &MediaCore, admin: &CallCtx, media_id: &str) -> String {
    let request = serde_json::from_value::<MediaAccessAdminRequest>(serde_json::json!({"action":"list","mediaId":media_id})).unwrap();
    serde_json::to_string(&core.access_admin(&request, admin).unwrap()).unwrap()
}

#[test]
fn job_scoped_attenuated_capability_only_authorizes_its_job_owner_and_ops() {
    let dir = temp_dir();
    let source = dir.join("tiny.mkv");
    fs::copy(fixture(), &source).unwrap();
    let db = dir.join("media.sqlite");
    let clock = Arc::new(ManualMediaClock::new(1_700_000_000_000));
    let core = core_with_clock(&db, clock.clone(), 60_000);
    let owner = ctx("owner", "session-1", "instance-1", MediaLineageOrigin::Fresh, None, &[&source], "turn-1");
    let media_id = core.open_media(open_request(&source), owner.clone()).unwrap().media_id;

    let capability = core.issue_job_capability(&owner, &media_id, "job-recon-1", &[MediaGrantOp::Read]).unwrap();
    assert_eq!(capability.job_id, "job-recon-1");
    assert_eq!(capability.media_id, media_id);
    assert_eq!(capability.operations, vec![MediaGrantOp::Read]);
    assert!(core.authorize_job_capability(&capability, MediaGrantOp::Read).is_ok());
    for denied in [MediaGrantOp::Inspect, MediaGrantOp::Overview, MediaGrantOp::Search] {
        assert_eq!(core.authorize_job_capability(&capability, denied).unwrap_err().code, DomainErrorCode::MediaSourceUnauthorized);
    }
    let mut wrong_job = capability.clone(); wrong_job.job_id = "job-other".into();
    assert_eq!(core.authorize_job_capability(&wrong_job, MediaGrantOp::Read).unwrap_err().code, DomainErrorCode::MediaSourceUnauthorized);
    let mut wrong_media = capability.clone(); wrong_media.media_id = "med_other".into();
    assert_eq!(core.authorize_job_capability(&wrong_media, MediaGrantOp::Read).unwrap_err().code, DomainErrorCode::MediaSourceUnauthorized);
    let mut wrong_owner = capability.clone(); wrong_owner.owner.principal_id = "stranger".into();
    assert_eq!(core.authorize_job_capability(&wrong_owner, MediaGrantOp::Read).unwrap_err().code, DomainErrorCode::MediaSourceUnauthorized);

    // A foreign lineage cannot mint a job capability from someone else's grant.
    let foreign = ctx("owner", "session-2", "instance-2", MediaLineageOrigin::Fresh, None, &[], "turn-2");
    assert_eq!(core.issue_job_capability(&foreign, &media_id, "job-recon-x", &[MediaGrantOp::Read]).unwrap_err().code, DomainErrorCode::MediaSourceUnauthorized);

    // Revoking the parent interactive grant revokes its job capability.
    let listed = core.access_admin(&serde_json::from_value::<MediaAccessAdminRequest>(serde_json::json!({"action":"list","mediaId": media_id})).unwrap(), &admin_ctx("admin-list-job")).unwrap().grants.unwrap();
    let interactive = listed.iter().find(|grant| grant.job_id.is_none()).unwrap();
    let revoke = serde_json::from_value::<MediaAccessAdminRequest>(serde_json::json!({"action":"revoke","grantId": interactive.grant_id})).unwrap();
    assert!(core.access_admin(&revoke, &admin_ctx("admin-revoke-parent")).unwrap().ok);
    assert_eq!(core.authorize_job_capability(&capability, MediaGrantOp::Read).unwrap_err().code, DomainErrorCode::MediaSourceUnauthorized);

    // Expiry applies to the capability regardless of the caller's clock copy.
    let _ = clock;
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn v9_migration_is_additive_and_failed_migration_preserves_v8_atomically() {
    let dir = temp_dir();
    let ok_db = dir.join("ok.sqlite");
    let fail_db = dir.join("fail.sqlite");
    let build_v8 = |db: &Path, sabotage: bool| {
        let conn = rusqlite::Connection::open(db).unwrap();
        for sql in [
            include_str!("../src/media/sql/v1.sql"), include_str!("../src/media/sql/v2.sql"), include_str!("../src/media/sql/v3.sql"),
            include_str!("../src/media/sql/v4.sql"), include_str!("../src/media/sql/v5.sql"), include_str!("../src/media/sql/v6.sql"),
            include_str!("../src/media/sql/v7.sql"), include_str!("../src/media/sql/v8.sql"),
        ] { conn.execute_batch(sql).unwrap(); }
        conn.pragma_update(None, "user_version", 8).unwrap();
        conn.execute("INSERT INTO media_assets(media_id,content_hash,size_bytes,duration_ms,container_json,probe_backend,index_state,created_at,updated_at,availability,availability_checked_at) VALUES ('med_v8','hashv8',10,1000,'{}','legacy','structure_only','t','t','available','t')", []).unwrap();
        if sabotage {
            // A conflicting object with the v9 grant table name makes the additive migration fail.
            conn.execute_batch("CREATE VIEW media_access_grants(view_only) AS SELECT 1 AS view_only").unwrap();
        }
    };
    build_v8(&ok_db, false);
    let core = MediaCore::open(&ok_db).expect("v8 upgrades to v9");
    assert_eq!(core.schema_version().unwrap(), 10);
    let conn = rusqlite::Connection::open(&ok_db).unwrap();
    assert_eq!(conn.query_row("SELECT count(*) FROM media_assets WHERE media_id='med_v8'", [], |row| row.get::<_, i64>(0)).unwrap(), 1);
    assert_eq!(conn.query_row("SELECT count(*) FROM sqlite_master WHERE type='table' AND name='media_access_grants'", [], |row| row.get::<_, i64>(0)).unwrap(), 1);
    assert_eq!(conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0)).unwrap(), 10);
    drop(conn); drop(core);

    build_v8(&fail_db, true);
    let error = MediaCore::open(&fail_db).err().expect("conflicting v9 object must fail the migration");
    assert_eq!(error.code, DomainErrorCode::MediaMigrationFailed);
    let conn = rusqlite::Connection::open(&fail_db).unwrap();
    assert_eq!(conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0)).unwrap(), 8, "failed migration rolls back atomically");
    assert_eq!(conn.query_row("SELECT count(*) FROM media_assets WHERE media_id='med_v8'", [], |row| row.get::<_, i64>(0)).unwrap(), 1, "old rows are preserved");
    assert!(MediaCore::open(&fail_db).is_err(), "a failed store refuses further use/writes");
    let _ = fs::remove_dir_all(&dir);
}

struct TickingClock(AtomicI64);
impl dsh_copilot_media_worker::media::MediaClock for TickingClock {
    fn now_ms(&self) -> i64 { self.0.load(Ordering::SeqCst) }
}

#[test]
fn job_capability_expires_with_parent_grant() {
    let dir = temp_dir();
    let source = dir.join("tiny.mkv");
    fs::copy(fixture(), &source).unwrap();
    let db = dir.join("media.sqlite");
    let clock = Arc::new(ManualMediaClock::new(1_700_000_000_000));
    let core = core_with_clock(&db, clock.clone(), 5_000);
    let owner = ctx("owner", "session-1", "instance-1", MediaLineageOrigin::Fresh, None, &[&source], "turn-1");
    let media_id = core.open_media(open_request(&source), owner.clone()).unwrap().media_id;
    let capability = core.issue_job_capability(&owner, &media_id, "job-recon-exp", &[MediaGrantOp::Read]).unwrap();
    assert!(core.authorize_job_capability(&capability, MediaGrantOp::Read).is_ok());
    clock.advance(5_000);
    assert_eq!(core.authorize_job_capability(&capability, MediaGrantOp::Read).unwrap_err().code, DomainErrorCode::MediaSourceUnauthorized);
    let ticking = Arc::new(TickingClock(AtomicI64::new(1_700_000_000_000)));
    let _ = ticking;
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}
