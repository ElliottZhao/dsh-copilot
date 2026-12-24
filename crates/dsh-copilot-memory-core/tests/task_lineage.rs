//! Spec #67 补齐轮 3 (#90): task-experience scope ownership, live team ACL and Rust-owned
//! main-agent/external/deep-ancestor lineage derivation.
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::memory::{
    MemoryGovernRequest, MemoryGovernResult, MemoryKind, MemoryPolicyRequest, MemorySpaceCreateInput,
    MemorySpaceMemberGrantInput, MemorySpaceMemberTarget, MemorySpacePrincipalType, MemorySpaceRole,
    MemorySpaceType, TaskExperienceInput, TaskExperienceLineage,
    TaskExperiencePromotionInput, TaskExperienceRecord, TaskRunInput, TaskRunOrigin, TaskRunPhase,
};
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};
use rusqlite::Connection;

const TEAM: &str = "team_alpha";

fn tmp(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-lineage-{label}-{}-{nonce}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn actor(id: &str, scopes: Vec<ScopeRef>, roles: Vec<&str>) -> Actor {
    Actor {
        principal: Principal { id: id.into(), kind: if id == "owner-console" { PrincipalKind::OwnerConsole } else if id == "owner" { PrincipalKind::Owner } else { PrincipalKind::User } },
        scopes, is_subagent: false, agent_id: None, cwd: None,
        roles: roles.into_iter().map(str::to_string).collect(),
    }
}
fn user(id: &str) -> Actor { actor(id, vec![ScopeRef { kind: ScopeKind::User, id: id.into() }], vec!["user"]) }
fn owner() -> Actor {
    actor("owner", vec![
        ScopeRef { kind: ScopeKind::User, id: "owner".into() },
        ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() },
    ], vec!["owner"])
}
fn owner_console() -> Actor {
    actor("owner-console", vec![ScopeRef { kind: ScopeKind::User, id: "owner".into() }], vec!["owner-console"])
}
fn project_actor(id: &str) -> Actor { actor(id, vec![ScopeRef { kind: ScopeKind::Project, id: id.into() }], vec!["user"]) }
fn task_actor(id: &str) -> Actor {
    actor("task-owner", vec![
        ScopeRef { kind: ScopeKind::Task, id: id.into() },
        ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() },
    ], vec!["user"])
}
fn ctx_for(actor: &Actor, request_id: &str) -> CallCtx {
    CallCtx { actor: actor.clone(), purpose: CallPurpose::Admin, request_id: request_id.into(), deadline: None, signal: None }
}
fn ctx(request_id: &str) -> CallCtx { ctx_for(&owner(), request_id) }
fn rt(now: &str, ids: &[&str]) -> CallRuntime {
    CallRuntime { now: Some(now.into()), ids: Some(ids.iter().map(|id| id.to_string()).collect()), ..Default::default() }
}
fn team() -> ScopeRef { ScopeRef { kind: ScopeKind::Team, id: TEAM.into() } }

async fn open(label: &str) -> (PathBuf, MemoryEngine) {
    let dir = tmp(label);
    let engine = MemoryEngine::open(dir.join("memory.sqlite"), OpenOptions { busy_timeout_ms: Some(500), readers: Some(2), ..Default::default() }).await.unwrap();
    (dir, engine)
}

async fn create_space(engine: &MemoryEngine, id: &str) {
    let created = engine.policy(
        MemoryPolicyRequest::SpaceCreate { input: MemorySpaceCreateInput { id: Some(id.to_string()), name: "Team Alpha".to_string(), r#type: Some(MemorySpaceType::Team), owner_id: None } },
        ctx("create-space"),
        rt("2026-12-24T07:00:00.000Z", &["space_unused", "spmem_owner", "spaud_1"]),
    ).await.unwrap();
    assert_eq!(created.space.unwrap().id, id);
}

async fn grant(engine: &MemoryEngine, space: &str, principal_id: &str, role: MemorySpaceRole, ids: &[&str]) {
    engine.policy(
        MemoryPolicyRequest::SpaceGrant { space_id: space.to_string(), input: MemorySpaceMemberGrantInput { principal_type: MemorySpacePrincipalType::User, principal_id: principal_id.to_string(), role } },
        ctx("grant"),
        rt("2026-12-24T07:00:01.000Z", ids),
    ).await.unwrap();
}

async fn revoke(engine: &MemoryEngine, space: &str, principal_id: &str, ids: &[&str]) {
    engine.policy(
        MemoryPolicyRequest::SpaceRevoke { space_id: space.to_string(), target: MemorySpaceMemberTarget { principal_type: MemorySpacePrincipalType::User, principal_id: principal_id.to_string() } },
        ctx("revoke"),
        rt("2026-12-24T07:00:09.000Z", ids),
    ).await.unwrap();
}

fn base_run() -> TaskRunInput {
    TaskRunInput {
        task_id: "session-parent:turn:7".into(), project_id: None,
        parent_session_id: "session-parent".into(), child_session_id: "child-1".into(),
        run_id: "run-1".into(), provider: "local-subagent".into(), local: true,
        stop_reason: "completed".into(), result_summary: "Verified the task.".into(),
        validated_findings: vec![], failure_modes: vec![], lessons: vec![], evidence_refs: vec![],
        started_at: "2026-12-24T09:59:50.000Z".into(), ended_at: None, recorded_at: None,
        origin: None, phase: None, parent_run_id: None, root_session_id: None, root_turn: None,
        scope: None, verification_run_ids: None, intent: None,
    }
}

fn experience_input(child: &str, run: &str, project: Option<&str>, summary: &str, scope: Option<ScopeRef>) -> TaskExperienceInput {
    TaskExperienceInput {
        lineage: TaskExperienceLineage {
            task_id: child.to_string(), root_session_id: "sess-root".into(), root_turn: 1,
            parent_session_id: "sess-parent".into(), child_session_id: child.into(), run_id: run.into(),
            provider: "local-subagent".into(), depth: 1, ancestor_run_ids: vec![], activation_index: 1,
        },
        task_id: format!("task-{child}"), project_id: project.map(str::to_string), child_session_id: child.into(),
        run_id: run.into(), provider: "local-subagent".into(), stop_reason: "completed".into(),
        outcome: "success".into(), result_summary: summary.into(),
        validated_findings: vec![], failure_modes: vec![], lessons: vec![], evidence_refs: vec![],
        started_at: "2026-12-24T09:59:50.000Z".into(), ended_at: "2026-12-24T10:00:00.000Z".into(),
        recorded_at: None, source_kind: Some("local_subagent".into()), intent: Some("team task".into()),
        outcome_class: None, verification_run_ids: None, scope,
    }
}

fn task(result: &MemoryGovernResult) -> TaskExperienceRecord {
    serde_json::from_value(result.data.as_ref().unwrap()["taskExperience"].clone()).unwrap()
}
fn items(result: &MemoryGovernResult) -> Vec<TaskExperienceRecord> {
    serde_json::from_value(result.data.as_ref().unwrap()["items"].clone()).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn team_shared_task_experience_uses_live_acl_and_rust_owned_promotion_scope() {
    let (_dir, engine) = open("team-acl").await;
    create_space(&engine, TEAM).await;
    grant(&engine, TEAM, "member", MemorySpaceRole::Writer, &["spmem_member", "spaud_2"]).await;
    grant(&engine, TEAM, "reader", MemorySpaceRole::Reader, &["spmem_reader", "spaud_3"]).await;

    let writer = user("member");
    let reader = user("reader");
    let stranger = user("stranger");

    // A live writer records a team-owned task experience without carrying a team scope in Actor.scopes.
    let mut input = base_run();
    input.task_id = "team-task-1".into();
    input.project_id = Some("proj-teamless".into());
    input.scope = Some(team());
    input.result_summary = "Team cobalt checklist verified.".into();
    let recorded = engine.govern(MemoryGovernRequest::RecordTaskRun { input }, ctx_for(&writer, "writer-record"), rt("2026-12-24T07:00:02.000Z", &["texp_team_1"])).await.unwrap();
    let first = task(&recorded);
    assert_eq!(first.id, "texp_team_1");
    assert_eq!(first.scope.as_ref(), Some(&team()), "the recorded scope is the team ownership scope");
    assert_eq!(recorded.data.as_ref().unwrap()["inserted"], true);

    // A second team experience stays unpromoted for the revocation check below.
    let second_recorded = engine.govern(MemoryGovernRequest::RecordTaskExperience { input: experience_input("team-child-2", "team-run-2", None, "Team amber release checklist verified.", Some(team())) }, ctx_for(&writer, "writer-record-2"), rt("2026-12-24T07:00:02.500Z", &["texp_team_2"])).await.unwrap();
    assert_eq!(task(&second_recorded).scope.as_ref(), Some(&team()));

    // A reader sees both team experiences through live membership (no task/project scopes at all).
    let read_all = engine.govern(MemoryGovernRequest::SearchTaskExperiences { query: "team".into(), scope: None, limit: Some(20) }, ctx_for(&reader, "reader-search-all"), rt("2026-12-24T07:00:03.000Z", &[])).await.unwrap();
    let read_items = items(&read_all);
    assert_eq!(read_items.len(), 2, "live team reader sees the shared task experiences");
    assert!(read_items.iter().all(|entry| entry.scope.as_ref() == Some(&team())));
    let read_team = engine.govern(MemoryGovernRequest::SearchTaskExperiences { query: "cobalt checklist".into(), scope: Some("team".into()), limit: Some(20) }, ctx_for(&reader, "reader-search-team"), rt("2026-12-24T07:00:03.100Z", &[])).await.unwrap();
    assert_eq!(items(&read_team).iter().filter(|entry| entry.id == "texp_team_1").count(), 1);
    let read_specific = engine.govern(MemoryGovernRequest::SearchTaskExperiences { query: "amber".into(), scope: Some(format!("team:{TEAM}")), limit: Some(20) }, ctx_for(&reader, "reader-search-team-id"), rt("2026-12-24T07:00:03.200Z", &[])).await.unwrap();
    assert_eq!(items(&read_specific).len(), 1);
    assert!(items(&read_specific)[0].id == "texp_team_2");
    let read_task_filter = engine.govern(MemoryGovernRequest::SearchTaskExperiences { query: "cobalt".into(), scope: Some("task".into()), limit: Some(20) }, ctx_for(&reader, "reader-search-task-filter"), rt("2026-12-24T07:00:03.300Z", &[])).await.unwrap();
    assert!(items(&read_task_filter).is_empty(), "task filter cannot widen live team ACL");

    // A non-member (even one that forges a team scope into Actor.scopes) cannot read the team row.
    let forged = actor("forged", vec![ScopeRef { kind: ScopeKind::User, id: "forged".into() }, team()], vec!["user"]);
    let forged_search = engine.govern(MemoryGovernRequest::SearchTaskExperiences { query: "team".into(), scope: None, limit: Some(20) }, ctx_for(&forged, "forged-search"), rt("2026-12-24T07:00:04.000Z", &[])).await.unwrap();
    assert!(items(&forged_search).is_empty(), "Actor.scopes team entry never bypasses live membership");
    let forged_record = engine.govern(MemoryGovernRequest::RecordTaskRun { input: base_run_with_scope(team()) }, ctx_for(&forged, "forged-record"), rt("2026-12-24T07:00:04.100Z", &["texp_unused"])).await.unwrap_err();
    assert_eq!(forged_record.code, DomainErrorCode::Forbidden, "only a live team writer may create team-owned experiences");
    let stranger_search = engine.govern(MemoryGovernRequest::SearchTaskExperiences { query: "team".into(), scope: None, limit: Some(20) }, ctx_for(&stranger, "stranger-search"), rt("2026-12-24T07:00:04.200Z", &[])).await.unwrap();
    assert!(items(&stranger_search).is_empty());

    // A reader can see the row but cannot promote it or write another one.
    let reader_promote = engine.govern(MemoryGovernRequest::PromoteTaskExperience { input: TaskExperiencePromotionInput { id: "texp_team_1".into(), kind: MemoryKind::Fact, content: None, scope: None, user_confirmed: Some(true), rule: None } }, ctx_for(&reader, "reader-promote"), rt("2026-12-24T07:00:05.000Z", &["ev_unused", "mem_unused"])).await.unwrap_err();
    assert_eq!(reader_promote.code, DomainErrorCode::Forbidden);
    let reader_record = engine.govern(MemoryGovernRequest::RecordTaskRun { input: base_run_with_scope(team()) }, ctx_for(&reader, "reader-record"), rt("2026-12-24T07:00:05.100Z", &["texp_unused"])).await.unwrap_err();
    assert_eq!(reader_record.code, DomainErrorCode::Forbidden);
    let forged_promote = engine.govern(MemoryGovernRequest::PromoteTaskExperience { input: TaskExperiencePromotionInput { id: "texp_team_1".into(), kind: MemoryKind::Fact, content: None, scope: None, user_confirmed: Some(true), rule: None } }, ctx_for(&forged, "forged-promote"), rt("2026-12-24T07:00:05.200Z", &["ev_unused", "mem_unused"])).await.unwrap_err();
    assert_eq!(forged_promote.code, DomainErrorCode::MemoryNotFound, "hidden rows never leak existence");

    // A live writer promotes; Rust derives the target scope from the experience owner (team), not from Actor.scopes.
    let promoted = engine.govern(MemoryGovernRequest::PromoteTaskExperience { input: TaskExperiencePromotionInput { id: "texp_team_1".into(), kind: MemoryKind::Fact, content: None, scope: None, user_confirmed: Some(true), rule: None } }, ctx_for(&writer, "writer-promote"), rt("2026-12-24T07:00:06.000Z", &["ev_team_promote", "mem_team_promote"])).await.unwrap();
    let commitment = promoted.record.clone().unwrap();
    assert_eq!(commitment.scope, team());
    assert_eq!(task(&promoted).status, "promoted");
    assert_eq!(task(&promoted).scope.as_ref(), Some(&team()));
    // A reader cannot replay a promotion either.
    let reader_replay = engine.govern(MemoryGovernRequest::PromoteTaskExperience { input: TaskExperiencePromotionInput { id: "texp_team_1".into(), kind: MemoryKind::Fact, content: None, scope: None, user_confirmed: Some(true), rule: None } }, ctx_for(&reader, "reader-replay"), rt("2026-12-24T07:00:06.100Z", &[])).await.unwrap_err();
    assert_eq!(reader_replay.code, DomainErrorCode::Forbidden);

    // Revocation is immediate for both search and promotion; the reader's membership still works.
    revoke(&engine, TEAM, "member", &["spaud_4"]).await;
    let revoked_search = engine.govern(MemoryGovernRequest::SearchTaskExperiences { query: "team".into(), scope: Some("team".into()), limit: Some(20) }, ctx_for(&writer, "writer-search-revoked"), rt("2026-12-24T07:00:10.000Z", &[])).await.unwrap();
    assert!(items(&revoked_search).is_empty(), "revoked writer loses team visibility immediately");
    let revoked_promote = engine.govern(MemoryGovernRequest::PromoteTaskExperience { input: TaskExperiencePromotionInput { id: "texp_team_2".into(), kind: MemoryKind::Fact, content: None, scope: None, user_confirmed: Some(true), rule: None } }, ctx_for(&writer, "writer-promote-revoked"), rt("2026-12-24T07:00:10.100Z", &["ev_unused", "mem_unused"])).await.unwrap_err();
    assert_eq!(revoked_promote.code, DomainErrorCode::MemoryNotFound, "revoked writer can no longer see the row to promote it");
    let reader_still = engine.govern(MemoryGovernRequest::SearchTaskExperiences { query: "team".into(), scope: Some("team".into()), limit: Some(20) }, ctx_for(&reader, "reader-search-still"), rt("2026-12-24T07:00:10.200Z", &[])).await.unwrap();
    assert_eq!(items(&reader_still).len(), 2, "revoking the writer does not affect the reader");
    let reader_team_filter = engine.govern(MemoryGovernRequest::SearchTaskExperiences { query: "team".into(), scope: Some("team:someone_else".into()), limit: Some(20) }, ctx_for(&reader, "reader-search-other-team"), rt("2026-12-24T07:00:10.300Z", &[])).await.unwrap();
    assert!(items(&reader_team_filter).is_empty(), "a team-scoped filter cannot select another team");

    // owner-console administers every space without a membership row.
    let console = owner_console();
    let console_all = engine.govern(MemoryGovernRequest::SearchTaskExperiences { query: "*".into(), scope: Some("all".into()), limit: Some(20) }, ctx_for(&console, "console-search"), rt("2026-12-24T07:00:11.000Z", &[])).await.unwrap();
    let console_items = items(&console_all);
    assert_eq!(console_items.len(), 2);
    assert!(console_items.iter().all(|entry| entry.scope.as_ref() == Some(&team())));

    engine.close().await.unwrap();
    std::fs::remove_dir_all(&_dir).ok();
}

fn base_run_with_scope(scope: ScopeRef) -> TaskRunInput {
    let mut input = base_run();
    input.scope = Some(scope);
    input
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn legacy_v10_task_experiences_are_backfilled_and_keep_their_legacy_visibility() {
    let dir = tmp("legacy");
    let path = dir.join("memory.sqlite");
    {
        let engine = MemoryEngine::open(&path, OpenOptions::default()).await.unwrap();
        let first = engine.govern(MemoryGovernRequest::RecordTaskExperience { input: experience_input("legacy-child-1", "legacy-run-1", Some("proj-legacy"), "Legacy memo alpha with a project.", None) }, ctx("record-legacy-1"), rt("2026-12-24T07:20:00.000Z", &["texp_legacy_1"])).await.unwrap();
        assert_eq!(task(&first).scope.as_ref(), Some(&ScopeRef { kind: ScopeKind::Project, id: "proj-legacy".into() }));
        let second = engine.govern(MemoryGovernRequest::RecordTaskExperience { input: experience_input("legacy-child-2", "legacy-run-2", None, "Legacy memo alpha without a project.", None) }, ctx("record-legacy-2"), rt("2026-12-24T07:20:01.000Z", &["texp_legacy_2"])).await.unwrap();
        assert_eq!(task(&second).scope.as_ref(), Some(&ScopeRef { kind: ScopeKind::Task, id: "task-legacy-child-2".into() }));
        engine.close().await.unwrap();
    }
    // Simulate a pre-#90 v10 ledger: the scope columns and the run-lineage aux table did not exist.
    {
        let raw = Connection::open(&path).unwrap();
        raw.execute_batch(
            "DROP INDEX IF EXISTS idx_task_experiences_scope;
             ALTER TABLE task_experiences DROP COLUMN scope_type;
             ALTER TABLE task_experiences DROP COLUMN scope_id;
             DROP TABLE IF EXISTS task_run_lineage;"
        ).unwrap();
        let cols: Vec<String> = raw.prepare("PRAGMA table_info(task_experiences)").unwrap().query_map([], |row| row.get(1)).unwrap().map(|entry| entry.unwrap()).collect();
        assert!(!cols.iter().any(|column| column == "scope_type"), "simulated ledger predates scope columns");
    }

    let engine = MemoryEngine::open(&path, OpenOptions::default()).await.unwrap();
    // The project-scoped legacy row is readable through the legacy project match.
    let project_view = project_actor("proj-legacy");
    let by_project = engine.govern(MemoryGovernRequest::SearchTaskExperiences { query: "legacy memo".into(), scope: Some("project".into()), limit: Some(20) }, ctx_for(&project_view, "legacy-project"), rt("2026-12-24T07:20:02.000Z", &[])).await.unwrap();
    let project_items = items(&by_project);
    assert_eq!(project_items.len(), 1);
    assert_eq!(project_items[0].id, "texp_legacy_1");
    assert_eq!(project_items[0].scope.as_ref(), Some(&ScopeRef { kind: ScopeKind::Project, id: "proj-legacy".into() }), "old rows are backfilled to the project owner scope");
    assert_eq!(project_items[0].result_summary, "Legacy memo alpha with a project.", "old data is preserved");
    // The same old row remains visible to a task-scope actor through the documented legacy task OR project semantics.
    let task_view = task_actor("task-legacy-child-1");
    let by_task = engine.govern(MemoryGovernRequest::SearchTaskExperiences { query: "legacy memo".into(), scope: Some("task".into()), limit: Some(20) }, ctx_for(&task_view, "legacy-task"), rt("2026-12-24T07:20:02.100Z", &[])).await.unwrap();
    assert_eq!(items(&by_task).len(), 1, "old rows keep task/project OR visibility after backfill");
    // No fabricated team scope appears for old rows; owner-console lists both with their backfilled scope.
    let console = owner_console();
    let all = engine.govern(MemoryGovernRequest::SearchTaskExperiences { query: "*".into(), scope: Some("all".into()), limit: Some(20) }, ctx_for(&console, "legacy-console"), rt("2026-12-24T07:20:03.000Z", &[])).await.unwrap();
    let all_items = items(&all);
    assert_eq!(all_items.len(), 2);
    let second = all_items.iter().find(|entry| entry.id == "texp_legacy_2").unwrap();
    assert_eq!(second.scope.as_ref(), Some(&ScopeRef { kind: ScopeKind::Task, id: "task-legacy-child-2".into() }), "rows without a project backfill to their task scope");
    let mut sortable: Vec<String> = all_items.iter().map(|entry| entry.id.clone()).collect();
    sortable.sort();
    assert_eq!(sortable, vec!["texp_legacy_1", "texp_legacy_2"]);
    engine.close().await.unwrap();

    // Re-opening is idempotent: the columns/table exist and the backfill is not repeated or destructive.
    let again = MemoryEngine::open(&path, OpenOptions::default()).await.unwrap();
    let again_all = again.govern(MemoryGovernRequest::SearchTaskExperiences { query: "*".into(), scope: Some("all".into()), limit: Some(20) }, ctx_for(&console, "legacy-console-again"), rt("2026-12-24T07:20:04.000Z", &[])).await.unwrap();
    let again_items = items(&again_all);
    assert_eq!(again_items.len(), 2);
    assert_eq!(again_items.iter().find(|entry| entry.id == "texp_legacy_1").unwrap().scope.as_ref(), Some(&ScopeRef { kind: ScopeKind::Project, id: "proj-legacy".into() }));
    again.close().await.unwrap();

    // An explicit non-default owner scope is authoritative: the old task_id/project_id OR fallback
    // must not widen visibility beyond the explicit scope.
    let explicit_engine = MemoryEngine::open(&path, OpenOptions::default()).await.unwrap();
    let explicit_input = experience_input("explicit-child", "explicit-run", Some("proj-legacy"), "Explicit other-project scope.", Some(ScopeRef { kind: ScopeKind::Project, id: "proj-other".into() }));
    let recorded = explicit_engine.govern(MemoryGovernRequest::RecordTaskExperience { input: explicit_input }, ctx_for(&console, "record-explicit-scope"), rt("2026-12-24T07:21:00.000Z", &["texp_explicit"] )).await.unwrap();
    assert_eq!(task(&recorded).scope.as_ref(), Some(&ScopeRef { kind: ScopeKind::Project, id: "proj-other".into() }));
    let legacy_project_still = explicit_engine.govern(MemoryGovernRequest::SearchTaskExperiences { query: "explicit other-project".into(), scope: Some("project".into()), limit: Some(20) }, ctx_for(&project_view, "legacy-cannot-see-explicit-other"), rt("2026-12-24T07:21:01.000Z", &[])).await.unwrap();
    assert!(items(&legacy_project_still).is_empty(), "projectId alone must not override an explicit owner scope");
    let other_project_view = project_actor("proj-other");
    let other_project_sees = explicit_engine.govern(MemoryGovernRequest::SearchTaskExperiences { query: "explicit other-project".into(), scope: Some("project".into()), limit: Some(20) }, ctx_for(&other_project_view, "explicit-project-sees"), rt("2026-12-24T07:21:02.000Z", &[])).await.unwrap();
    assert_eq!(items(&other_project_sees).len(), 1);
    explicit_engine.close().await.unwrap();
    {
        let raw = Connection::open(&path).unwrap();
        let cols: Vec<String> = raw.prepare("PRAGMA table_info(task_experiences)").unwrap().query_map([], |row| row.get(1)).unwrap().map(|entry| entry.unwrap()).collect();
        assert!(cols.iter().any(|column| column == "scope_type") && cols.iter().any(|column| column == "scope_id"));
        let lineage_table: i64 = raw.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='task_run_lineage'", [], |row| row.get(0)).unwrap();
        assert_eq!(lineage_table, 1, "aux lineage registry is installed idempotently on old v10 ledgers");
    }
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn record_task_run_derives_main_agent_and_external_lineage_from_raw_facts() {
    let (_dir, engine) = open("main-external").await;

    // main-agent ending: the host supplies only observed turn facts and the final assistant text.
    let mut main = base_run();
    main.origin = Some(TaskRunOrigin::MainAgent);
    main.local = false;
    main.provider = "main-agent".into();
    main.task_id = "sess-main:turn:4".into();
    main.parent_session_id = "sess-main".into();
    main.child_session_id = "sess-main".into();
    main.run_id = String::new();
    main.stop_reason = "completed".into();
    main.result_summary = String::new();
    main.project_id = Some("proj-models".into());
    main.started_at = "2026-12-24T09:59:55.000Z".into();
    let main_recorded = engine.govern(MemoryGovernRequest::RecordTaskRun { input: main.clone() }, ctx("main-run"), rt("2026-12-24T10:00:00.000Z", &["texp_main_1"])).await.unwrap();
    let main_exp = task(&main_recorded);
    assert_eq!(main_exp.id, "texp_main_1");
    assert_eq!(main_exp.source_kind, "main_agent");
    assert!(main_exp.trusted, "host-observed main-agent runs are trusted provenance");
    assert_eq!(main_exp.outcome, "success");
    assert_eq!(main_exp.outcome_class, "completed_unverified");
    assert_eq!(main_exp.run_id, "main:sess-main:turn:4", "Rust derives the stable run id for a main-agent turn");
    assert_eq!(main_exp.provider, "main-agent");
    assert_eq!(main_exp.lineage.root_session_id, "sess-main");
    assert_eq!(main_exp.lineage.root_turn, 4);
    assert_eq!(main_exp.lineage.parent_session_id, "sess-main");
    assert_eq!(main_exp.lineage.depth, 1);
    assert!(main_exp.lineage.ancestor_run_ids.is_empty());
    assert!(main_exp.result_summary.contains("main-agent"), "Rust owns the empty-summary fallback");
    assert!(main_exp.result_summary.contains("completed"));
    assert_eq!(main_exp.scope.as_ref(), Some(&ScopeRef { kind: ScopeKind::Project, id: "proj-models".into() }), "main-agent runs default to the observed project owner");

    // Idempotent replay returns the first stored record and does not replace it.
    let mut duplicate = main.clone();
    duplicate.result_summary = "A second summary must not overwrite the first.".into();
    // Replay is now ACL-gated to the owning project scope; an actor carrying proj-models still replays.
    let replay = engine.govern(MemoryGovernRequest::RecordTaskRun { input: duplicate }, ctx_for(&project_actor("proj-models"), "main-run-replay"), rt("2026-12-24T10:00:01.000Z", &["texp_unused"])).await.unwrap();
    assert_eq!(replay.data.as_ref().unwrap()["inserted"], false);
    assert_eq!(task(&replay).id, "texp_main_1");
    assert_eq!(task(&replay).result_summary, main_exp.result_summary);

    // Host-observed verification ids lift the outcome class; a failed ending becomes a negative candidate.
    let mut verified = main.clone();
    verified.run_id = "main-verified-run".into();
    verified.result_summary = "Verified main-agent ending.".into();
    verified.verification_run_ids = Some(vec!["vr_main_1".into()]);
    let verified_exp = task(&engine.govern(MemoryGovernRequest::RecordTaskRun { input: verified }, ctx("main-verified"), rt("2026-12-24T10:00:02.000Z", &["texp_main_2"])).await.unwrap());
    assert_eq!(verified_exp.outcome_class, "verified_success");
    assert_eq!(verified_exp.verification_run_ids, vec!["vr_main_1"]);
    let mut interrupted = main.clone();
    interrupted.task_id = "sess-main:turn:5".into();
    interrupted.stop_reason = "interrupted".into();
    interrupted.result_summary = "Stopped after a tool error.".into();
    let failed = task(&engine.govern(MemoryGovernRequest::RecordTaskRun { input: interrupted }, ctx("main-interrupted"), rt("2026-12-24T10:00:03.000Z", &["texp_main_3"])).await.unwrap());
    assert_eq!(failed.outcome, "negative_candidate");
    assert_eq!(failed.failure_modes, vec!["interrupted"]);
    assert_eq!(failed.result_summary, "Stopped after a tool error.");

    // A main-agent input without any observable turn/root facts is honestly rejected; nothing is fabricated.
    let mut rootless = main.clone();
    rootless.task_id = "sess-main".into();
    rootless.run_id = "main-rootless".into();
    let rejected = engine.govern(MemoryGovernRequest::RecordTaskRun { input: rootless }, ctx("main-rootless"), rt("2026-12-24T10:00:04.000Z", &["texp_unused"])).await.unwrap_err();
    assert_eq!(rejected.code, DomainErrorCode::MemoryInvalidInput);
    // Explicit raw root facts are accepted for a non-turn-form main task id.
    let mut explicit_root = main.clone();
    explicit_root.task_id = "main-task-explicit".into();
    explicit_root.run_id = String::new();
    explicit_root.root_session_id = Some("sess-explicit".into());
    explicit_root.root_turn = Some(9);
    let explicit = task(&engine.govern(MemoryGovernRequest::RecordTaskRun { input: explicit_root }, ctx("main-explicit-root"), rt("2026-12-24T10:00:05.000Z", &["texp_main_4"])).await.unwrap());
    assert_eq!(explicit.lineage.root_session_id, "sess-explicit");
    assert_eq!(explicit.lineage.root_turn, 9);
    assert_eq!(explicit.run_id, "main:sess-main:turn:9");

    // External task: explicit raw facts, Rust still derives outcome/source/lineage; it is never trusted.
    let mut external = base_run();
    external.origin = Some(TaskRunOrigin::ExternalAgent);
    external.local = false;
    external.provider = "remote-runner".into();
    external.task_id = "external-task-1".into();
    external.parent_session_id = "ext-parent".into();
    external.child_session_id = "ext-child".into();
    external.run_id = "run-ext".into();
    external.stop_reason = "completed".into();
    external.result_summary = String::new();
    external.root_session_id = Some("ext-root".into());
    external.root_turn = Some(2);
    let ext = task(&engine.govern(MemoryGovernRequest::RecordTaskRun { input: external.clone() }, ctx("external-run"), rt("2026-12-24T10:00:06.000Z", &["texp_ext_1"])).await.unwrap());
    assert_eq!(ext.source_kind, "external_agent");
    assert!(!ext.trusted);
    assert_eq!(ext.outcome, "success");
    assert_eq!(ext.outcome_class, "completed_unverified");
    assert_eq!(ext.lineage.root_session_id, "ext-root");
    assert_eq!(ext.lineage.root_turn, 2);
    assert_eq!(ext.lineage.depth, 1);
    assert!(ext.lineage.ancestor_run_ids.is_empty());
    assert_eq!(ext.result_summary, "external task run ended: completed");
    let mut ext_failed = external.clone();
    ext_failed.run_id = "run-ext-failed".into();
    ext_failed.child_session_id = "ext-child-2".into();
    ext_failed.stop_reason = "timeout".into();
    ext_failed.result_summary = "Timed out before producing an answer.".into();
    let ext_failed_exp = task(&engine.govern(MemoryGovernRequest::RecordTaskRun { input: ext_failed }, ctx("external-failed"), rt("2026-12-24T10:00:07.000Z", &["texp_ext_2"])).await.unwrap());
    assert_eq!(ext_failed_exp.outcome, "negative_candidate");
    assert_eq!(ext_failed_exp.failure_modes, vec!["timeout"]);
    // Missing observed source facts are rejected rather than inventing a provider/run.
    let mut no_provider = external.clone();
    no_provider.provider = String::new();
    no_provider.child_session_id = "ext-no-provider".into();
    no_provider.run_id = "run-ext-no-provider".into();
    assert_eq!(engine.govern(MemoryGovernRequest::RecordTaskRun { input: no_provider }, ctx("external-no-provider"), rt("2026-12-24T10:00:08.000Z", &["texp_unused"])).await.unwrap_err().code, DomainErrorCode::MemoryInvalidInput);
    let mut no_run = external.clone();
    no_run.run_id = String::new();
    no_run.child_session_id = "ext-no-run".into();
    assert_eq!(engine.govern(MemoryGovernRequest::RecordTaskRun { input: no_run }, ctx("external-no-run"), rt("2026-12-24T10:00:08.100Z", &["texp_unused"])).await.unwrap_err().code, DomainErrorCode::MemoryInvalidInput);
    let mut local_no_run = base_run();
    local_no_run.run_id = String::new();
    assert_eq!(engine.govern(MemoryGovernRequest::RecordTaskRun { input: local_no_run }, ctx("local-no-run"), rt("2026-12-24T10:00:08.200Z", &["texp_unused"])).await.unwrap_err().code, DomainErrorCode::MemoryInvalidInput);

    engine.close().await.unwrap();
    std::fs::remove_dir_all(&_dir).ok();
}

fn start_input(run: &str, child: &str, parent: &str, parent_run: Option<&str>, task: &str) -> TaskRunInput {
    TaskRunInput {
        task_id: task.into(), project_id: None,
        parent_session_id: parent.into(), child_session_id: child.into(),
        run_id: run.into(), provider: "local-subagent".into(), local: true,
        stop_reason: String::new(), result_summary: String::new(),
        validated_findings: vec![], failure_modes: vec![], lessons: vec![], evidence_refs: vec![],
        started_at: "2026-12-24T09:59:50.000Z".into(), ended_at: None, recorded_at: None,
        origin: Some(TaskRunOrigin::LocalSubagent), phase: Some(TaskRunPhase::Started),
        parent_run_id: parent_run.map(str::to_string), root_session_id: None, root_turn: None,
        scope: None, verification_run_ids: None, intent: None,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn deep_subagent_ancestors_are_derived_from_registered_raw_starts() {
    let (_dir, engine) = open("deep-ancestors").await;
    let task_id = "sess-root:turn:2";

    let started_a = engine.govern(MemoryGovernRequest::RecordTaskRun { input: start_input("run-a", "child-a", "sess-root", None, task_id) }, ctx("start-a"), rt("2026-12-24T10:00:00.000Z", &[])).await.unwrap();
    assert_eq!(started_a.data.as_ref().unwrap()["registered"], true);
    assert!(started_a.data.as_ref().unwrap().get("taskExperience").is_none(), "a start observation never creates a finished task experience");
    let started_b = engine.govern(MemoryGovernRequest::RecordTaskRun { input: start_input("run-b", "child-b", "child-a", Some("run-a"), task_id) }, ctx("start-b"), rt("2026-12-24T10:00:00.100Z", &[])).await.unwrap();
    assert_eq!(started_b.data.as_ref().unwrap()["registered"], true);
    // Replay of the same start observation is idempotent.
    let replay_start = engine.govern(MemoryGovernRequest::RecordTaskRun { input: start_input("run-b", "child-b", "child-a", Some("run-a"), task_id) }, ctx("start-b-replay"), rt("2026-12-24T10:00:00.150Z", &[])).await.unwrap();
    assert_eq!(replay_start.data.as_ref().unwrap()["registered"], false);
    engine.govern(MemoryGovernRequest::RecordTaskRun { input: start_input("run-c", "child-c", "child-b", Some("run-b"), task_id) }, ctx("start-c"), rt("2026-12-24T10:00:00.200Z", &[])).await.unwrap();

    // Deepest child ends first, before any parent has ended: ancestry must come from Rust-owned starts.
    let mut end_c = start_input("run-c", "child-c", "child-b", Some("run-b"), task_id);
    end_c.phase = Some(TaskRunPhase::Ended);
    end_c.stop_reason = "completed".into();
    end_c.result_summary = "Child C finished.".into();
    let c_exp = task(&engine.govern(MemoryGovernRequest::RecordTaskRun { input: end_c.clone() }, ctx("end-c"), rt("2026-12-24T10:00:01.000Z", &["texp_c"])).await.unwrap());
    assert_eq!(c_exp.id, "texp_c");
    assert_eq!(c_exp.lineage.depth, 3);
    assert_eq!(c_exp.lineage.ancestor_run_ids, vec!["run-a", "run-b"]);
    assert_eq!(c_exp.lineage.root_session_id, "sess-root");
    assert_eq!(c_exp.lineage.root_turn, 2);
    assert_eq!(c_exp.lineage.parent_session_id, "child-b");
    assert_eq!(c_exp.lineage.activation_index, 1);
    assert_eq!(c_exp.recorded_at, "2026-12-24T10:00:01.000Z");
    assert_eq!(c_exp.started_at, "2026-12-24T09:59:50.000Z");

    let mut end_b = start_input("run-b", "child-b", "child-a", Some("run-a"), task_id);
    end_b.phase = Some(TaskRunPhase::Ended);
    end_b.stop_reason = "completed".into();
    end_b.result_summary = "Child B finished.".into();
    let b_exp = task(&engine.govern(MemoryGovernRequest::RecordTaskRun { input: end_b }, ctx("end-b"), rt("2026-12-24T10:00:02.000Z", &["texp_b"])).await.unwrap());
    assert_eq!(b_exp.lineage.depth, 2);
    assert_eq!(b_exp.lineage.ancestor_run_ids, vec!["run-a"]);
    let mut end_a = start_input("run-a", "child-a", "sess-root", None, task_id);
    end_a.phase = Some(TaskRunPhase::Ended);
    end_a.stop_reason = "completed".into();
    end_a.result_summary = "Child A finished.".into();
    let a_exp = task(&engine.govern(MemoryGovernRequest::RecordTaskRun { input: end_a }, ctx("end-a"), rt("2026-12-24T10:00:03.000Z", &["texp_a"])).await.unwrap());
    assert_eq!(a_exp.lineage.depth, 1);
    assert!(a_exp.lineage.ancestor_run_ids.is_empty());
    assert_eq!(a_exp.lineage.activation_index, 1);

    // A second activation of the same child session gets the next derived activation index.
    engine.govern(MemoryGovernRequest::RecordTaskRun { input: start_input("run-c2", "child-c", "child-b", Some("run-b"), task_id) }, ctx("start-c2"), rt("2026-12-24T10:00:04.000Z", &[])).await.unwrap();
    let mut end_c2 = start_input("run-c2", "child-c", "child-b", Some("run-b"), task_id);
    end_c2.phase = Some(TaskRunPhase::Ended);
    end_c2.stop_reason = "completed".into();
    end_c2.result_summary = "Child C ran again.".into();
    let c2_exp = task(&engine.govern(MemoryGovernRequest::RecordTaskRun { input: end_c2 }, ctx("end-c2"), rt("2026-12-24T10:00:05.000Z", &["texp_c2"])).await.unwrap());
    assert_eq!(c2_exp.lineage.activation_index, 2);
    assert_eq!(c2_exp.lineage.depth, 3);
    assert_eq!(c2_exp.lineage.ancestor_run_ids, vec!["run-a", "run-b"]);

    // An end that claims an unobserved parent run is rejected without writing any candidate.
    let mut orphan = base_run();
    orphan.task_id = task_id.into();
    orphan.parent_session_id = "child-ghost".into();
    orphan.child_session_id = "child-orphan".into();
    orphan.run_id = "run-orphan".into();
    orphan.parent_run_id = Some("run-ghost".into());
    orphan.result_summary = "Must not be stored.".into();
    let orphan_error = engine.govern(MemoryGovernRequest::RecordTaskRun { input: orphan }, ctx("end-orphan"), rt("2026-12-24T10:00:06.000Z", &["texp_orphan_unused"])).await.unwrap_err();
    assert_eq!(orphan_error.code, DomainErrorCode::Unsupported, "unknown parent lineage is refused instead of being flattened to depth 1");

    // An external start with no observed provider is likewise refused (a local host-authenticated
    // subagent keeps its local=true source even when the host has no provider string).
    let mut no_provider_start = start_input("run-no-provider", "child-no-provider", "sess-root", None, task_id);
    no_provider_start.local = false;
    no_provider_start.origin = Some(TaskRunOrigin::ExternalAgent);
    no_provider_start.provider = String::new();
    assert_eq!(engine.govern(MemoryGovernRequest::RecordTaskRun { input: no_provider_start }, ctx("start-no-provider"), rt("2026-12-24T10:00:07.000Z", &[])).await.unwrap_err().code, DomainErrorCode::MemoryInvalidInput);

    // Nothing was written for the two refused activations; four completed experiences remain.
    let console = owner_console();
    let all = engine.govern(MemoryGovernRequest::SearchTaskExperiences { query: "*".into(), scope: Some("all".into()), limit: Some(20) }, ctx_for(&console, "deep-console"), rt("2026-12-24T10:00:08.000Z", &[])).await.unwrap();
    let mut ids: Vec<String> = items(&all).into_iter().map(|entry| entry.id).collect();
    ids.sort();
    assert_eq!(ids, vec!["texp_a", "texp_b", "texp_c", "texp_c2"]);

    engine.close().await.unwrap();
    std::fs::remove_dir_all(&_dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn non_team_task_experience_replay_requires_the_owner_write_acl() {
    let (_dir, engine) = open("replay-acl").await;
    let mut run = base_run();
    run.project_id = Some("proj-alpha".into());
    let recorded = engine.govern(MemoryGovernRequest::RecordTaskRun { input: run.clone() }, ctx("record"), rt("2026-12-24T07:00:00.000Z", &["texp_replay_1"])).await.unwrap();
    let first = task(&recorded);
    assert_eq!(first.id, "texp_replay_1");
    assert_eq!(first.scope.as_ref(), Some(&ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() }));
    // The owner replaying the same activation still gets the record idempotently.
    let replay = engine.govern(MemoryGovernRequest::RecordTaskRun { input: run.clone() }, ctx("replay-owner"), rt("2026-12-24T07:00:01.000Z", &[])).await.unwrap();
    assert_eq!(task(&replay).id, "texp_replay_1");
    // Knowing (childSessionId, runId) is not a capability: another project cannot replay the record.
    let foreign = project_actor("proj-beta");
    let denied = engine.govern(MemoryGovernRequest::RecordTaskRun { input: run.clone() }, ctx_for(&foreign, "replay-foreign"), rt("2026-12-24T07:00:02.000Z", &[])).await.unwrap_err();
    assert_eq!(denied.code, DomainErrorCode::Forbidden);
    let direct = engine.govern(MemoryGovernRequest::RecordTaskExperience { input: experience_input("child-1", "run-1", Some("proj-alpha"), "attempted foreign replay", None) }, ctx_for(&foreign, "experience-foreign"), rt("2026-12-24T07:00:03.000Z", &[])).await.unwrap_err();
    assert_eq!(direct.code, DomainErrorCode::Forbidden);
    // A writer carrying the owning project scope may still replay and observes the same record.
    let alpha = project_actor("proj-alpha");
    let allowed = engine.govern(MemoryGovernRequest::RecordTaskRun { input: run.clone() }, ctx_for(&alpha, "replay-alpha"), rt("2026-12-24T07:00:04.000Z", &[])).await.unwrap();
    assert_eq!(task(&allowed).id, "texp_replay_1");
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&_dir).ok();
}

