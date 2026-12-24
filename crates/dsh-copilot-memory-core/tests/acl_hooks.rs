//! Spec #67 补齐轮 2 (C-01): live team ACL, control-plane execution hooks and MediaRef ingest lifecycle.
use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::memory::{
    MemoryMaintainAction, MemoryMaintainRequest, MemoryMediaRefInput, MemoryMediaRefKind, MemoryMediaTimeRange, MemorySensitivity, MemoryForgetTarget,
    MemoryEnvelopeBlockInput, MemoryEnvelopeInput, MemoryGovernRequest, MemoryIngestRequest, MemoryKind,
    MemoryPolicyRequest, MemoryRememberRequest, MemorySpaceCreateInput, MemorySpaceMemberGrantInput,
    MemorySpaceMemberTarget, MemorySpacePrincipalType, MemorySpaceRole, MemorySpaceType, MemoryStatus, RememberInput,
};
use dsh_copilot_contracts::memory_derived::{MemoryDerivedRequest, MemoryDerivedResult, MemoryPageCreateInput, MemoryPageQueryRequest};
use dsh_copilot_contracts::memory_world::{EntityListFilter, EntityUpsertInput, MemoryWorldRequest, WorldPredictionInput, WorldPredictionMode, WorldPredictionSelectionOptions, WorldPredictionSettlement, WorldPredictionStatus};
use dsh_copilot_contracts::background::{MemoryBackgroundJobKind, MemoryBackgroundRequest};
use serde_json::json;
use dsh_copilot_contracts::memory::{TaskExperienceEvidenceRef, TaskExperienceInput, TaskExperienceLineage};
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

fn tmp(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-acl-hooks-{label}-{}-{nonce}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn user(id: &str) -> Actor {
    Actor {
        principal: Principal { id: id.to_string(), kind: PrincipalKind::User },
        scopes: vec![ScopeRef { kind: ScopeKind::User, id: id.to_string() }],
        is_subagent: false,
        agent_id: None,
        cwd: None,
        roles: vec!["user".to_string()],
    }
}

fn owner() -> Actor {
    Actor {
        principal: Principal { id: "owner".to_string(), kind: PrincipalKind::Owner },
        scopes: vec![
            ScopeRef { kind: ScopeKind::User, id: "owner".to_string() },
            ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".to_string() },
        ],
        is_subagent: false,
        agent_id: None,
        cwd: None,
        roles: vec!["owner".to_string()],
    }
}

fn owner_console() -> Actor {
    Actor {
        principal: Principal { id: "owner-console".to_string(), kind: PrincipalKind::OwnerConsole },
        scopes: vec![ScopeRef { kind: ScopeKind::User, id: "owner".to_string() }],
        is_subagent: false,
        agent_id: None,
        cwd: None,
        roles: vec!["owner-console".to_string()],
    }
}

fn ctx_for(actor: &Actor, request_id: &str) -> CallCtx {
    CallCtx { actor: actor.clone(), purpose: CallPurpose::Admin, request_id: request_id.to_string(), deadline: None, signal: None }
}
fn ctx(request_id: &str) -> CallCtx { ctx_for(&owner(), request_id) }
fn rt(now: &str, ids: &[&str]) -> CallRuntime {
    CallRuntime { now: Some(now.to_string()), ids: Some(ids.iter().map(|id| id.to_string()).collect()), ..Default::default() }
}
fn team(id: &str) -> ScopeRef { ScopeRef { kind: ScopeKind::Team, id: id.to_string() } }
fn media_input(media_id: &str) -> MemoryMediaRefInput {
    MemoryMediaRefInput {
        media_id: media_id.to_string(),
        kind: MemoryMediaRefKind::Image,
        locator: "attachment://team/flow.png".to_string(),
        content_hash: "sha256:0123456789abcdef".to_string(),
        mime: "image/png".to_string(),
        language: "und".to_string(),
        time_range: Some(MemoryMediaTimeRange { start_ms: Some(0.0), end_ms: Some(2500.0) }),
        transcript_ref: None,
    }
}

fn project() -> ScopeRef { ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".to_string() } }

fn project_envelope(source_id: &str, content: &str) -> MemoryIngestRequest {
    MemoryIngestRequest::Envelope { envelope: MemoryEnvelopeInput {
        source_kind: "session_log".to_string(), source_id: source_id.to_string(),
        source_locator: format!("session://sess-alpha/events/{source_id}"), source_hash: None,
        recorded_at: Some("2026-12-24T08:00:00.000Z".to_string()), occurred_at: Some("2026-12-24T07:59:59.000Z".to_string()),
        sensitivity: None, source_trust: Some("user_direct".to_string()), scope: Some(project()),
        blocks: vec![MemoryEnvelopeBlockInput { ordinal: 0, content: content.to_string(), locator: Some("message:0".to_string()), occurred_at: None, media_ref: None }],
    } }
}

async fn open(label: &str) -> (PathBuf, MemoryEngine) {
    let dir = tmp(label);
    let engine = MemoryEngine::open(dir.join("memory.sqlite"), OpenOptions { busy_timeout_ms: Some(500), readers: Some(2), ..Default::default() }).await.unwrap();
    (dir, engine)
}

fn team_envelope(source_id: &str, content: &str) -> MemoryIngestRequest {
    MemoryIngestRequest::Envelope { envelope: MemoryEnvelopeInput {
        source_kind: "session_log".to_string(),
        source_id: source_id.to_string(),
        source_locator: format!("session://sess-team/events/{source_id}"),
        source_hash: None,
        recorded_at: Some("2026-12-24T07:00:01.000Z".to_string()),
        occurred_at: Some("2026-12-24T07:00:00.000Z".to_string()),
        sensitivity: None,
        source_trust: Some("user_direct".to_string()),
        scope: Some(team("team_alpha")),
        blocks: vec![MemoryEnvelopeBlockInput { ordinal: 0, content: content.to_string(), locator: Some("message:0".to_string()), occurred_at: None, media_ref: None }],
    } }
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn team_acl_is_live_on_record_write_read_and_governance_paths() {
    let (_dir, engine) = open("acl-records").await;
    create_space(&engine, "team_alpha").await;
    grant(&engine, "team_alpha", "member", MemorySpaceRole::Writer, &["spmem_member", "spaud_2"]).await;
    grant(&engine, "team_alpha", "reader", MemorySpaceRole::Reader, &["spmem_reader", "spaud_3"]).await;

    let writer = user("member");
    let reader = user("reader");
    let stranger = user("stranger");

    // A live writer can ingest into a team scope without carrying that scope in Actor.scopes.
    let ingested = engine
        .ingest(team_envelope("team-turn-1", "Team release checklist uses cobalt canary for deploys"), ctx_for(&writer, "writer-ingest"), rt("2026-12-24T07:00:02.000Z", &["env_team_1", "ev_team_1"]))
        .await
        .unwrap();
    let evidence_id = ingested.evidence_ids[0].clone();

    let remembered = engine
        .remember(
            MemoryRememberRequest::Candidate { input: RememberInput { content: "Team release checklist uses cobalt canary for deploys".to_string(), kind: MemoryKind::Fact, scope: team("team_alpha"), evidence_refs: Some(vec![evidence_id.clone()]), predicate: None, confidence: Some(0.9) } },
            ctx_for(&writer, "writer-remember"),
            rt("2026-12-24T07:00:03.000Z", &["ev_aux_team", "rec_team_1"]),
        )
        .await
        .unwrap();
    let record_id = remembered.record.unwrap().id;
    engine
        .govern(MemoryGovernRequest::Confirm { id: record_id.clone(), reason: "writer confirms team record".to_string(), expected_rev: Some(1) }, ctx_for(&writer, "writer-confirm"), rt("2026-12-24T07:00:04.000Z", &[]))
        .await
        .unwrap();

    // A reader can read the shared record via requested scope or the implicit visible-scope list.
    let recalled = engine.recall(dsh_copilot_contracts::memory::MemoryRecallRequest { query: "cobalt canary".to_string(), scopes: Some(vec![team("team_alpha")]), kinds: None, statuses: None, include_history: None, limit: None, max_chars: None, deep: None, as_of: None, session_id: None }, ctx_for(&reader, "reader-recall"), rt("2026-12-24T07:00:05.000Z", &[])).await.unwrap();
    assert!(recalled.items.iter().any(|item| item.id == record_id), "reader recalls a team record through live ACL");
    let implicit = engine.recall(dsh_copilot_contracts::memory::MemoryRecallRequest { query: "cobalt canary".to_string(), scopes: None, kinds: None, statuses: None, include_history: None, limit: None, max_chars: None, deep: None, as_of: None, session_id: None }, ctx_for(&reader, "reader-recall-default"), rt("2026-12-24T07:00:05.500Z", &[])).await.unwrap();
    assert!(implicit.items.iter().any(|item| item.id == record_id), "live team roles contribute visible scopes to default recall");
    let review = engine.govern(MemoryGovernRequest::Review { scopes: Some(vec![team("team_alpha")]), statuses: Some(vec![MemoryStatus::Active]), limit: Some(20) }, ctx_for(&reader, "reader-review"), rt("2026-12-24T07:00:06.000Z", &[])).await.unwrap();
    assert!(review.records.unwrap().iter().any(|record| record.id == record_id), "reader sees the team record in review");
    let got = engine.govern(MemoryGovernRequest::Get { id: record_id.clone() }, ctx_for(&reader, "reader-get"), rt("2026-12-24T07:00:06.500Z", &[])).await.unwrap();
    assert_eq!(got.record.unwrap().id, record_id);

    // A reader cannot mutate the team scope.
    let reader_ingest = engine.ingest(team_envelope("team-turn-reader", "reader must not write"), ctx_for(&reader, "reader-ingest"), rt("2026-12-24T07:00:07.000Z", &["env_reader", "ev_reader"])).await.unwrap_err();
    assert_eq!(reader_ingest.code, DomainErrorCode::Forbidden);
    let reader_remember = engine.remember(MemoryRememberRequest::Candidate { input: RememberInput { content: "reader must not remember".to_string(), kind: MemoryKind::Fact, scope: team("team_alpha"), evidence_refs: None, predicate: None, confidence: None } }, ctx_for(&reader, "reader-remember"), rt("2026-12-24T07:00:07.500Z", &["ev_reader2", "rec_reader2"])).await.unwrap_err();
    assert_eq!(reader_remember.code, DomainErrorCode::Forbidden);

    // A non-member sees neither the team scope nor its records, and keeps existing error codes.
    let stranger_recall = engine.recall(dsh_copilot_contracts::memory::MemoryRecallRequest { query: "cobalt canary".to_string(), scopes: Some(vec![team("team_alpha")]), kinds: None, statuses: None, include_history: None, limit: None, max_chars: None, deep: None, as_of: None, session_id: None }, ctx_for(&stranger, "stranger-recall"), rt("2026-12-24T07:00:08.000Z", &[])).await.unwrap_err();
    assert_eq!(stranger_recall.code, DomainErrorCode::Forbidden);
    let stranger_review = engine.govern(MemoryGovernRequest::Review { scopes: Some(vec![team("team_alpha")]), statuses: Some(vec![MemoryStatus::Active]), limit: Some(20) }, ctx_for(&stranger, "stranger-review"), rt("2026-12-24T07:00:08.100Z", &[])).await.unwrap_err();
    assert_eq!(stranger_review.code, DomainErrorCode::Forbidden);
    let stranger_get = engine.govern(MemoryGovernRequest::Get { id: record_id.clone() }, ctx_for(&stranger, "stranger-get"), rt("2026-12-24T07:00:08.200Z", &[])).await.unwrap_err();
    assert_eq!(stranger_get.code, DomainErrorCode::MemoryNotFound);
    let stranger_ingest = engine.ingest(team_envelope("team-turn-stranger", "stranger must not write"), ctx_for(&stranger, "stranger-ingest"), rt("2026-12-24T07:00:08.300Z", &["env_stranger", "ev_stranger"])).await.unwrap_err();
    assert_eq!(stranger_ingest.code, DomainErrorCode::Forbidden);

    // Revocation is immediate on every path; re-grant is not needed for this assertion.
    revoke(&engine, "team_alpha", "member", &["spaud_4"]).await;
    let revoked_recall = engine.recall(dsh_copilot_contracts::memory::MemoryRecallRequest { query: "cobalt canary".to_string(), scopes: Some(vec![team("team_alpha")]), kinds: None, statuses: None, include_history: None, limit: None, max_chars: None, deep: None, as_of: None, session_id: None }, ctx_for(&writer, "member-recall-after-revoke"), rt("2026-12-24T07:00:10.000Z", &[])).await.unwrap_err();
    assert_eq!(revoked_recall.code, DomainErrorCode::Forbidden);
    let revoked_get = engine.govern(MemoryGovernRequest::Get { id: record_id.clone() }, ctx_for(&writer, "member-get-after-revoke"), rt("2026-12-24T07:00:10.100Z", &[])).await.unwrap_err();
    assert_eq!(revoked_get.code, DomainErrorCode::MemoryNotFound);
    let revoked_review = engine.govern(MemoryGovernRequest::Review { scopes: Some(vec![team("team_alpha")]), statuses: Some(vec![MemoryStatus::Active]), limit: Some(20) }, ctx_for(&writer, "member-review-after-revoke"), rt("2026-12-24T07:00:10.200Z", &[])).await.unwrap_err();
    assert_eq!(revoked_review.code, DomainErrorCode::Forbidden);
    let revoked_ingest = engine.ingest(team_envelope("team-turn-2", "revoked writer must not write"), ctx_for(&writer, "member-ingest-after-revoke"), rt("2026-12-24T07:00:10.300Z", &["env_after_revoke", "ev_after_revoke"])).await.unwrap_err();
    assert_eq!(revoked_ingest.code, DomainErrorCode::Forbidden);
    let revoked_default = engine.recall(dsh_copilot_contracts::memory::MemoryRecallRequest { query: "cobalt canary".to_string(), scopes: None, kinds: None, statuses: None, include_history: None, limit: None, max_chars: None, deep: None, as_of: None, session_id: None }, ctx_for(&writer, "member-default-after-revoke"), rt("2026-12-24T07:00:10.400Z", &[])).await.unwrap();
    assert!(revoked_default.items.is_empty(), "revoked member loses implicit team visibility");

    // owner-console is the trusted host admin role and sees all spaces without a membership row.
    let console_recall = engine.recall(dsh_copilot_contracts::memory::MemoryRecallRequest { query: "cobalt canary".to_string(), scopes: Some(vec![team("team_alpha")]), kinds: None, statuses: None, include_history: None, limit: None, max_chars: None, deep: None, as_of: None, session_id: None }, ctx_for(&owner_console(), "console-recall"), rt("2026-12-24T07:00:11.000Z", &[])).await.unwrap();
    assert!(console_recall.items.iter().any(|item| item.id == record_id), "owner-console has full read authority");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn team_acl_is_live_on_world_derived_and_skill_paths() {
    let (_dir, engine) = open("acl-world-derived-skills").await;
    create_space(&engine, "team_alpha").await;
    grant(&engine, "team_alpha", "member", MemorySpaceRole::Writer, &["spmem_member", "spaud_2"]).await;
    grant(&engine, "team_alpha", "reader", MemorySpaceRole::Reader, &["spmem_reader", "spaud_3"]).await;
    let writer = user("member");
    let reader = user("reader");
    let stranger = user("stranger");

    let created = engine.world(
        MemoryWorldRequest::UpsertEntity { input: EntityUpsertInput { scope: Some(team("team_alpha")), task_id: None, name: "Team Compass".to_string(), entity_type: Some("system".to_string()), language: Some("en".to_string()), aliases: vec![], evidence_id: None } },
        ctx_for(&writer, "writer-world"),
        rt("2026-12-24T07:10:00.000Z", &["ent_team"]),
    ).await.unwrap();
    assert_eq!(created.entity.unwrap().id, "ent_team");
    let listed = engine.world(MemoryWorldRequest::ListEntities { filter: EntityListFilter { scope: Some(team("team_alpha")), ..Default::default() } }, ctx_for(&reader, "reader-world"), rt("2026-12-24T07:10:01.000Z", &[])).await.unwrap();
    assert!(listed.entities.unwrap().iter().any(|entity| entity.id == "ent_team"), "reader sees team world entities through live ACL");
    let reader_world_write = engine.world(MemoryWorldRequest::UpsertEntity { input: EntityUpsertInput { scope: Some(team("team_alpha")), task_id: None, name: "Reader Entity".to_string(), entity_type: None, language: None, aliases: vec![], evidence_id: None } }, ctx_for(&reader, "reader-world-write"), rt("2026-12-24T07:10:02.000Z", &["ent_reader"])).await.unwrap_err();
    assert_eq!(reader_world_write.code, DomainErrorCode::Forbidden);
    let stranger_world = engine.world(MemoryWorldRequest::ListEntities { filter: EntityListFilter { scope: Some(team("team_alpha")), ..Default::default() } }, ctx_for(&stranger, "stranger-world"), rt("2026-12-24T07:10:03.000Z", &[])).await.unwrap_err();
    assert_eq!(stranger_world.code, DomainErrorCode::Forbidden);

    let page = engine.derived(
        MemoryDerivedRequest::CreatePage { input: MemoryPageCreateInput { name: "Team Runbook".to_string(), question: None, scope: Some(team("team_alpha")), folder: None, content: Some("Team deploys use cobalt canary.".to_string()), citations: None, generated_by: None } },
        ctx_for(&writer, "writer-page"),
        rt("2026-12-24T07:10:04.000Z", &["page_team", "pagerev_team"]),
    ).await.unwrap();
    let MemoryDerivedResult::Page { page } = page else { panic!("expected page reply"); };
    assert_eq!(page.name, "Team Runbook");
    let pages = engine.derived(
        MemoryDerivedRequest::QueryPages { input: MemoryPageQueryRequest { name: None, query: Some("cobalt".to_string()), scope: Some(team("team_alpha")), folder: None, limit: Some(20), markdown: None } },
        ctx_for(&reader, "reader-pages"),
        rt("2026-12-24T07:10:05.000Z", &[]),
    ).await.unwrap();
    let MemoryDerivedResult::Pages { result } = pages else { panic!("expected pages reply"); };
    assert!(result.pages.iter().any(|page| page.name == "Team Runbook"), "reader sees team derived pages");
    let reader_page_write = engine.derived(
        MemoryDerivedRequest::CreatePage { input: MemoryPageCreateInput { name: "Reader Page".to_string(), question: None, scope: Some(team("team_alpha")), folder: None, content: Some("reader must not write".to_string()), citations: None, generated_by: None } },
        ctx_for(&reader, "reader-page-write"),
        rt("2026-12-24T07:10:06.000Z", &["page_reader", "pagerev_reader"]),
    ).await.unwrap_err();
    assert_eq!(reader_page_write.code, DomainErrorCode::Forbidden);
    let stranger_pages = engine.derived(
        MemoryDerivedRequest::QueryPages { input: MemoryPageQueryRequest { name: None, query: Some("cobalt".to_string()), scope: Some(team("team_alpha")), folder: None, limit: Some(20), markdown: None } },
        ctx_for(&stranger, "stranger-pages"),
        rt("2026-12-24T07:10:07.000Z", &[]),
    ).await.unwrap_err();
    assert_eq!(stranger_pages.code, DomainErrorCode::Forbidden);

    let experience = TaskExperienceInput {
        lineage: TaskExperienceLineage { task_id: "task-alpha".to_string(), root_session_id: "sess-root".to_string(), root_turn: 1, parent_session_id: "sess-parent".to_string(), child_session_id: "child-team".to_string(), run_id: "run-team".to_string(), provider: "local-subagent".to_string(), depth: 1, ancestor_run_ids: vec![], activation_index: 1 },
        task_id: "task-alpha".to_string(), project_id: Some("proj-alpha".to_string()), scope: None, child_session_id: "child-team".to_string(), run_id: "run-team".to_string(), provider: "local-subagent".to_string(), stop_reason: "completed".to_string(), outcome: "success".to_string(), result_summary: "Executed the team skill task.".to_string(), validated_findings: vec!["Verified the team procedure.".to_string()], failure_modes: vec![], lessons: vec!["Run the team verification first.".to_string()], evidence_refs: vec![TaskExperienceEvidenceRef { session_id: "child-team".to_string(), seq: 1, event_type: "tool_result".to_string(), source_kind: "tool".to_string(), source_ref: "session://child/1".to_string(), excerpt: "Verified.".to_string(), time: 1, message_id: None }], started_at: "2026-12-24T07:00:00.000Z".to_string(), ended_at: "2026-12-24T07:00:10.000Z".to_string(), recorded_at: None, source_kind: Some("local_subagent".to_string()), intent: Some("draft a team skill".to_string()), outcome_class: Some("verified_success".to_string()), verification_run_ids: Some(vec!["v-team".to_string()]),
    };
    engine.govern(MemoryGovernRequest::RecordTaskExperience { input: experience }, ctx("record-experience"), rt("2026-12-24T07:10:08.000Z", &["texp_team"])).await.unwrap();
    let drafted = engine.govern(MemoryGovernRequest::DraftSkill { task_experience_id: "texp_team".to_string(), name: None, description: None, content: None, scope: Some("team:team_alpha".to_string()) }, ctx_for(&writer, "writer-draft-skill"), rt("2026-12-24T07:10:09.000Z", &["skill_team"])).await.unwrap();
    assert_eq!(drafted.data.as_ref().unwrap()["skill"]["scope"], serde_json::json!({"kind": "team", "id": "team_alpha"}));
    let reader_skills = engine.govern(MemoryGovernRequest::ListSkills { query: None, status: None, limit: None }, ctx_for(&reader, "reader-skills"), rt("2026-12-24T07:10:10.000Z", &[])).await.unwrap();
    assert_eq!(reader_skills.data.as_ref().unwrap()["items"].as_array().unwrap().len(), 1, "reader lists team-scoped skills");
    let reader_get_skill = engine.govern(MemoryGovernRequest::GetSkill { id_or_name: "skill_team".to_string() }, ctx_for(&reader, "reader-get-skill"), rt("2026-12-24T07:10:11.000Z", &[])).await.unwrap();
    assert_eq!(reader_get_skill.data.as_ref().unwrap()["skill"]["id"], "skill_team");
    let reader_confirm = engine.govern(MemoryGovernRequest::ConfirmSkill { id: "skill_team".to_string(), reason: Some("reader must not confirm".to_string()), approve_model_invocation: Some(false), expected_rev: Some(1) }, ctx_for(&reader, "reader-confirm-skill"), rt("2026-12-24T07:10:12.000Z", &[])).await.unwrap_err();
    assert_eq!(reader_confirm.code, DomainErrorCode::MemoryNotFound, "reader cannot mutate a team skill");
    let writer_confirm = engine.govern(MemoryGovernRequest::ConfirmSkill { id: "skill_team".to_string(), reason: Some("writer confirms".to_string()), approve_model_invocation: Some(false), expected_rev: Some(1) }, ctx_for(&writer, "writer-confirm-skill"), rt("2026-12-24T07:10:13.000Z", &[])).await.unwrap();
    assert_eq!(writer_confirm.data.as_ref().unwrap()["skill"]["status"], "active");
    let stranger_skills = engine.govern(MemoryGovernRequest::ListSkills { query: None, status: None, limit: None }, ctx_for(&stranger, "stranger-skills"), rt("2026-12-24T07:10:14.000Z", &[])).await.unwrap();
    assert!(stranger_skills.data.as_ref().unwrap()["items"].as_array().unwrap().is_empty(), "non-member sees no team skills");
    revoke(&engine, "team_alpha", "member", &["spaud_4"]).await;
    let revoked_writer_skill = engine.govern(MemoryGovernRequest::GetSkill { id_or_name: "skill_team".to_string() }, ctx_for(&writer, "writer-get-skill-revoked"), rt("2026-12-24T07:10:15.000Z", &[])).await.unwrap_err();
    assert_eq!(revoked_writer_skill.code, DomainErrorCode::MemoryNotFound, "revoked writer loses team skill visibility");
}


#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn control_plane_pauses_and_resumes_learning_recall_prediction_and_never_ask() {
    let (_dir, engine) = open("control-hooks").await;
    let remembered = engine.remember(
        MemoryRememberRequest::Candidate { input: RememberInput { content: "Release train leaves at dawn with amber lanterns".to_string(), kind: MemoryKind::Fact, scope: project(), evidence_refs: None, predicate: None, confidence: Some(0.9) } },
        ctx("seed-remember"),
        rt("2026-12-24T08:00:00.000Z", &["ev_seed_control", "rec_seed_control"]),
    ).await.unwrap();
    let record_id = remembered.record.unwrap().id;
    engine.govern(MemoryGovernRequest::Confirm { id: record_id.clone(), reason: "confirmed baseline".to_string(), expected_rev: Some(1) }, ctx("seed-confirm"), rt("2026-12-24T08:00:01.000Z", &[])).await.unwrap();
    let baseline = engine.recall(dsh_copilot_contracts::memory::MemoryRecallRequest { query: "amber lanterns".to_string(), scopes: Some(vec![project()]), kinds: None, statuses: None, include_history: None, limit: None, max_chars: None, deep: None, as_of: None, session_id: None }, ctx("baseline-recall"), rt("2026-12-24T08:00:02.000Z", &[])).await.unwrap();
    assert!(baseline.items.iter().any(|item| item.id == record_id));

    // Recall pause with TTL: honest empty degraded result, no records or content, expiry restores recall.
    let paused_recall = engine.policy(MemoryPolicyRequest::ControlApply { kind: "recall".to_string(), paused: true, scope: Some(project()), ttl_ms: Some(60_000) }, ctx("pause-recall"), rt("2026-12-24T08:00:03.000Z", &["mctl_pause_recall"])).await.unwrap();
    assert_eq!(paused_recall.state.as_ref().unwrap().paused.get("recall"), Some(&true));
    let hidden = engine.recall(dsh_copilot_contracts::memory::MemoryRecallRequest { query: "amber lanterns".to_string(), scopes: Some(vec![project()]), kinds: None, statuses: None, include_history: None, limit: None, max_chars: None, deep: None, as_of: None, session_id: None }, ctx("paused-recall"), rt("2026-12-24T08:00:33.000Z", &[])).await.unwrap();
    assert!(hidden.items.is_empty(), "paused recall returns no records");
    assert_eq!(hidden.total, 0);
    assert!(hidden.degraded.as_ref().is_some_and(|degraded| degraded.iter().any(|label| label == "recall-paused")), "paused recall is honestly marked degraded");
    assert_eq!(hidden.budget.as_ref().unwrap().used_chars, 0);
    assert!(!serde_json::to_string(&hidden).unwrap().contains("amber lanterns"), "paused recall does not leak record content");
    let after_ttl = engine.recall(dsh_copilot_contracts::memory::MemoryRecallRequest { query: "amber lanterns".to_string(), scopes: Some(vec![project()]), kinds: None, statuses: None, include_history: None, limit: None, max_chars: None, deep: None, as_of: None, session_id: None }, ctx("recall-after-ttl"), rt("2026-12-24T08:01:04.000Z", &[])).await.unwrap();
    assert!(after_ttl.items.iter().any(|item| item.id == record_id), "recall resumes after the pause TTL expires");
    let pause_again = engine.policy(MemoryPolicyRequest::ControlApply { kind: "recall".to_string(), paused: true, scope: Some(project()), ttl_ms: None }, ctx("pause-recall-2"), rt("2026-12-24T08:01:05.000Z", &["mctl_pause_recall_2"])).await.unwrap();
    assert_eq!(pause_again.state.as_ref().unwrap().paused.get("recall"), Some(&true));
    engine.policy(MemoryPolicyRequest::ControlApply { kind: "recall".to_string(), paused: false, scope: Some(project()), ttl_ms: None }, ctx("resume-recall"), rt("2026-12-24T08:01:06.000Z", &["mctl_resume_recall"])).await.unwrap();
    let resumed = engine.recall(dsh_copilot_contracts::memory::MemoryRecallRequest { query: "amber lanterns".to_string(), scopes: Some(vec![project()]), kinds: None, statuses: None, include_history: None, limit: None, max_chars: None, deep: None, as_of: None, session_id: None }, ctx("resumed-recall"), rt("2026-12-24T08:01:07.000Z", &[])).await.unwrap();
    assert!(resumed.items.iter().any(|item| item.id == record_id), "explicit resume restores recall immediately");

    // Learning pause: no capture/consolidate/reflect jobs are enqueued and direct enqueue is refused.
    engine.policy(MemoryPolicyRequest::ControlApply { kind: "learning".to_string(), paused: true, scope: None, ttl_ms: None }, ctx("pause-learning"), rt("2026-12-24T08:02:00.000Z", &["mctl_pause_learning"])).await.unwrap();
    let ingest_paused = engine.ingest(project_envelope("control-turn-paused", "Paused learning should not enqueue capture work"), ctx("ingest-paused-learning"), rt("2026-12-24T08:02:01.000Z", &["env_paused_learning", "ev_paused_learning"])).await.unwrap();
    assert!(ingest_paused.ok);
    let jobs_paused = engine.background_with_token(MemoryBackgroundRequest::List { statuses: None, kind: None, limit: None }, ctx("list-paused-jobs"), rt("2026-12-24T08:02:02.000Z", &[]), None).await.unwrap().jobs.unwrap();
    assert!(jobs_paused.is_empty(), "learning pause enqueues no capture/consolidate/reflect work");
    let direct_enqueue = engine.background_with_token(MemoryBackgroundRequest::Enqueue { idempotency_key: "capture:blocked-while-paused".to_string(), kind: MemoryBackgroundJobKind::Capture, payload: json!({ "scope": { "kind": "project", "id": "proj-alpha" } }), max_attempts: None, available_at: None }, ctx("enqueue-paused-learning"), rt("2026-12-24T08:02:03.000Z", &["job_paused_learning"]), None).await.unwrap_err();
    assert_eq!(direct_enqueue.code, DomainErrorCode::MemoryInvalidTransition);
    engine.policy(MemoryPolicyRequest::ControlApply { kind: "learning".to_string(), paused: false, scope: None, ttl_ms: None }, ctx("resume-learning"), rt("2026-12-24T08:02:04.000Z", &["mctl_resume_learning"])).await.unwrap();
    engine.ingest(project_envelope("control-turn-resumed", "Resumed learning queues capture work again"), ctx("ingest-resumed-learning"), rt("2026-12-24T08:02:05.000Z", &["env_resumed_learning", "ev_resumed_learning"])).await.unwrap();
    let jobs_resumed = engine.background_with_token(MemoryBackgroundRequest::List { statuses: None, kind: None, limit: None }, ctx("list-resumed-jobs"), rt("2026-12-24T08:02:06.000Z", &[]), None).await.unwrap().jobs.unwrap();
    let kinds: Vec<&str> = jobs_resumed.iter().map(|job| match job.kind { MemoryBackgroundJobKind::Capture => "capture", MemoryBackgroundJobKind::Consolidate => "consolidate", MemoryBackgroundJobKind::Reflect => "reflect" }).collect();
    assert_eq!(jobs_resumed.len(), 3, "resume restores capture/consolidate/reflect enqueue");
    assert!(kinds.contains(&"capture") && kinds.contains(&"consolidate") && kinds.contains(&"reflect"));
    engine.policy(MemoryPolicyRequest::ControlApply { kind: "learning".to_string(), paused: true, scope: None, ttl_ms: None }, ctx("pause-learning-2"), rt("2026-12-24T08:02:07.000Z", &["mctl_pause_learning_2"])).await.unwrap();
    let claim_paused = engine.background_with_token(MemoryBackgroundRequest::Claim { worker_id: "worker-paused".to_string(), lease_ms: 5_000, kinds: None, limit: Some(10) }, ctx("claim-paused-learning"), rt("2026-12-24T08:02:08.000Z", &[]), None).await.unwrap().jobs.unwrap();
    assert!(claim_paused.is_empty(), "paused learning cannot lease queued learning jobs");
    engine.policy(MemoryPolicyRequest::ControlApply { kind: "learning".to_string(), paused: false, scope: None, ttl_ms: None }, ctx("resume-learning-2"), rt("2026-12-24T08:02:09.000Z", &["mctl_resume_learning_2"])).await.unwrap();
    let claim_resumed = engine.background_with_token(MemoryBackgroundRequest::Claim { worker_id: "worker-resumed".to_string(), lease_ms: 5_000, kinds: None, limit: Some(10) }, ctx("claim-resumed-learning"), rt("2026-12-24T08:02:10.000Z", &[]), None).await.unwrap().jobs.unwrap();
    assert_eq!(claim_resumed.len(), 3, "resume allows learning jobs to be claimed");

    // Prediction pause: registration and settlement are refused, injection quota is zero, TTL restores.
    let prediction = engine.world(MemoryWorldRequest::RegisterPrediction { input: WorldPredictionInput { scope: Some(project()), task_id: Some("task-control".to_string()), session_id: None, mode: Some(WorldPredictionMode::Prediction), statement: "The canary deploy succeeds".to_string(), raw_probability: 0.7, calibrated_probability: Some(0.7), resolution_rule: "unit tests pass".to_string(), resolver: "verification".to_string(), resolver_ref: None, deadline: "2026-12-31T00:00:00.000Z".to_string(), validation: None, question_key: Some("control_canary".to_string()), question_version: Some("v1".to_string()), model_version: Some("m1".to_string()), rule_refs: vec![], hypothesis_refs: vec![], state_refs: vec![], evidence_refs: vec![], independence_key: None, calibration_split: None } }, ctx("register-prediction"), rt("2026-12-24T08:03:00.000Z", &["wpred_control"])).await.unwrap().prediction.unwrap();
    engine.policy(MemoryPolicyRequest::ControlApply { kind: "prediction".to_string(), paused: true, scope: Some(project()), ttl_ms: Some(30_000) }, ctx("pause-prediction"), rt("2026-12-24T08:03:01.000Z", &["mctl_pause_prediction"])).await.unwrap();
    let settle_paused = engine.world(MemoryWorldRequest::SettlePrediction { id: prediction.id.clone(), input: WorldPredictionSettlement { observed_true: true, observed_at: None, outcome_ref: None, verification_run_id: None, intervention_contaminated: None, contaminated_reason: None, via: None } }, ctx("settle-paused"), rt("2026-12-24T08:03:02.000Z", &[])).await.unwrap_err();
    assert_eq!(settle_paused.code, DomainErrorCode::MemoryInvalidTransition);
    let register_paused = engine.world(MemoryWorldRequest::RegisterPrediction { input: WorldPredictionInput { scope: Some(project()), task_id: None, session_id: None, mode: None, statement: "Paused prediction must not register".to_string(), raw_probability: 0.5, calibrated_probability: None, resolution_rule: "rule".to_string(), resolver: "verification".to_string(), resolver_ref: None, deadline: "2026-12-31T00:00:00.000Z".to_string(), validation: None, question_key: Some("control_paused".to_string()), question_version: None, model_version: None, rule_refs: vec![], hypothesis_refs: vec![], state_refs: vec![], evidence_refs: vec![], independence_key: None, calibration_split: None } }, ctx("register-paused"), rt("2026-12-24T08:03:03.000Z", &["wpred_blocked"])).await.unwrap_err();
    assert_eq!(register_paused.code, DomainErrorCode::MemoryInvalidTransition);
    let selection = engine.world(MemoryWorldRequest::SelectInjectable { options: WorldPredictionSelectionOptions::default() }, ctx("selection-paused"), rt("2026-12-24T08:03:04.000Z", &[])).await.unwrap().selection.unwrap();
    assert!(selection.predictions.is_empty(), "paused prediction is not injected");
    assert_eq!(selection.quota.quota, 0);
    let settled = engine.world(MemoryWorldRequest::SettlePrediction { id: prediction.id.clone(), input: WorldPredictionSettlement { observed_true: true, observed_at: None, outcome_ref: None, verification_run_id: None, intervention_contaminated: None, contaminated_reason: None, via: None } }, ctx("settle-after-ttl"), rt("2026-12-24T08:03:32.000Z", &[])).await.unwrap().prediction.unwrap();
    assert_eq!(settled.status, WorldPredictionStatus::ObservedTrue, "prediction settlement resumes after TTL expiry");

    // never-ask suppresses clarification requests for same-priority conflicts.
    let style_first = engine.remember(MemoryRememberRequest::Candidate { input: RememberInput { content: "response style: concise".to_string(), kind: MemoryKind::Preference, scope: project(), evidence_refs: None, predicate: Some("user.response_style".to_string()), confidence: Some(0.8) } }, ctx("style-first"), rt("2026-12-24T08:03:50.000Z", &["ev_style_a", "rec_style_a"])).await.unwrap();
    let style_first_id = style_first.record.unwrap().id;
    engine.govern(MemoryGovernRequest::Confirm { id: style_first_id, reason: "confirmed style baseline".to_string(), expected_rev: Some(1) }, ctx("style-confirm"), rt("2026-12-24T08:03:51.000Z", &[])).await.unwrap();
    engine.policy(MemoryPolicyRequest::ControlApply { kind: "never_ask".to_string(), paused: true, scope: None, ttl_ms: None }, ctx("never-ask"), rt("2026-12-24T08:04:00.000Z", &["mctl_never_ask"])).await.unwrap();
    let conflict = engine.remember(MemoryRememberRequest::Candidate { input: RememberInput { content: "response style: detailed".to_string(), kind: MemoryKind::Preference, scope: project(), evidence_refs: None, predicate: Some("user.response_style".to_string()), confidence: Some(0.8) } }, ctx("never-ask-conflict"), rt("2026-12-24T08:04:01.000Z", &["ev_style_b", "rec_style_b"])).await.unwrap();
    assert_eq!(conflict.record.as_ref().unwrap().status, MemoryStatus::Disputed);
    assert_eq!(conflict.reason.as_deref(), Some("same_priority_conflict_disputed_without_asking"));
    assert!(!conflict.reason.as_deref().unwrap_or_default().contains("clarification"), "never-ask suppresses clarification");
}


fn media_envelope(source_id: &str, recorded_at: &str, sensitivity: Option<MemorySensitivity>, blocks: Vec<MemoryEnvelopeBlockInput>) -> MemoryIngestRequest {
    MemoryIngestRequest::Envelope { envelope: MemoryEnvelopeInput {
        source_kind: "session_log".to_string(), source_id: source_id.to_string(),
        source_locator: format!("session://sess-alpha/events/{source_id}"), source_hash: None,
        recorded_at: Some(recorded_at.to_string()), occurred_at: Some(recorded_at.to_string()),
        sensitivity, source_trust: Some("user_direct".to_string()), scope: Some(project()), blocks,
    } }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn media_ref_ingest_auto_registers_validates_looks_up_by_record_and_cascades() {
    let (_dir, engine) = open("media-ingest").await;
    let media_block = MemoryEnvelopeBlockInput { ordinal: 0, content: "The flow diagram shows cobalt ingress at attachment://team/flow.png".to_string(), locator: Some("message:0".to_string()), occurred_at: None, media_ref: Some(media_input("media_ingest_1")) };
    let plain_block = MemoryEnvelopeBlockInput { ordinal: 1, content: "Second plain block for the same envelope".to_string(), locator: Some("message:1".to_string()), occurred_at: None, media_ref: None };
    let ingested = engine.ingest(media_envelope("media-turn-1", "2026-12-24T09:00:00.000Z", Some(MemorySensitivity::Private), vec![media_block, plain_block]), ctx("ingest-media"), rt("2026-12-24T09:00:00.000Z", &["env_media_1", "ev_media_1", "ev_media_2", "mref_ingest_1"])).await.unwrap();
    assert_eq!(ingested.evidence_ids.len(), 2);
    let listed = engine.policy(MemoryPolicyRequest::MediaRefList { scopes: Some(vec![project()]), kind: Some(MemoryMediaRefKind::Image), limit: None }, ctx("list-media"), rt("2026-12-24T09:00:01.000Z", &[])).await.unwrap();
    assert_eq!(listed.total, Some(1), "ingest auto-registers the block MediaRef");
    let media_ref = listed.media_refs.unwrap().remove(0);
    assert_eq!(media_ref.media_id, "media_ingest_1");
    assert_eq!(media_ref.evidence_id.as_deref(), Some("ev_media_1"));
    assert_eq!(media_ref.envelope_id.as_deref(), Some("env_media_1"));
    assert_eq!(media_ref.scope.as_ref().map(|scope| (scope.kind, scope.id.as_str())), Some((ScopeKind::Project, "proj-alpha")));
    assert_eq!(media_ref.sensitivity, Some(MemorySensitivity::Private), "MediaRef inherits envelope sensitivity through the public projection");

    // A bad MediaRef aborts the whole ingest transaction: no envelope, evidence or media ref remains.
    let mut bad_media = media_input("media_bad_ingest");
    bad_media.locator = "data:image/png;base64,AAAA".to_string();
    let bad_blocks = vec![
        MemoryEnvelopeBlockInput { ordinal: 0, content: "First block before the invalid media pointer".to_string(), locator: Some("message:0".to_string()), occurred_at: None, media_ref: None },
        MemoryEnvelopeBlockInput { ordinal: 1, content: "Second block with an invalid inline media pointer".to_string(), locator: Some("message:1".to_string()), occurred_at: None, media_ref: Some(bad_media) },
    ];
    let bad = engine.ingest(media_envelope("media-turn-atomic", "2026-12-24T09:00:02.000Z", None, bad_blocks), ctx("ingest-media-bad"), rt("2026-12-24T09:00:02.000Z", &["env_atomic", "ev_atomic_1", "ev_atomic_2", "mref_atomic"])).await.unwrap_err();
    assert_eq!(bad.code, DomainErrorCode::MemoryContentBlocked);
    let atomic_envelope = engine.govern(MemoryGovernRequest::GetEnvelope { id: "env_atomic".to_string() }, ctx("get-atomic-envelope"), rt("2026-12-24T09:00:03.000Z", &[])).await;
    assert!(atomic_envelope.is_err(), "failed ingest leaves no envelope behind");
    let after_atomic = engine.policy(MemoryPolicyRequest::MediaRefList { scopes: Some(vec![project()]), kind: None, limit: None }, ctx("list-after-atomic"), rt("2026-12-24T09:00:04.000Z", &[])).await.unwrap();
    assert_eq!(after_atomic.total, Some(1), "failed ingest leaves no media ref behind");

    // Reverse lookup by record and record version; search hits carry recordRefs.
    let remembered = engine.remember(MemoryRememberRequest::Candidate { input: RememberInput { content: "The flow diagram shows cobalt ingress".to_string(), kind: MemoryKind::Fact, scope: project(), evidence_refs: Some(vec!["ev_media_1".to_string()]), predicate: None, confidence: Some(0.9) } }, ctx("remember-media"), rt("2026-12-24T09:00:05.000Z", &["ev_aux_media", "rec_media_1"])).await.unwrap();
    let record_id = remembered.record.unwrap().id;
    engine.govern(MemoryGovernRequest::Confirm { id: record_id.clone(), reason: "confirmed media record".to_string(), expected_rev: Some(1) }, ctx("confirm-media"), rt("2026-12-24T09:00:06.000Z", &[])).await.unwrap();
    let by_record = engine.policy(MemoryPolicyRequest::MediaRefRecord { record_id: record_id.clone(), record_version: None, kind: None, limit: None }, ctx("media-by-record"), rt("2026-12-24T09:00:07.000Z", &[])).await.unwrap();
    assert_eq!(by_record.total, Some(1), "record reverse lookup finds the MediaRef");
    assert_eq!(by_record.media_refs.unwrap()[0].media_id, "media_ingest_1");
    let by_version = engine.policy(MemoryPolicyRequest::MediaRefRecord { record_id: record_id.clone(), record_version: Some(1), kind: None, limit: None }, ctx("media-by-version"), rt("2026-12-24T09:00:08.000Z", &[])).await.unwrap();
    assert_eq!(by_version.total, Some(1), "record version reverse lookup finds the MediaRef");
    let missing_version = engine.policy(MemoryPolicyRequest::MediaRefRecord { record_id: record_id.clone(), record_version: Some(99), kind: None, limit: None }, ctx("media-by-missing-version"), rt("2026-12-24T09:00:09.000Z", &[])).await.unwrap_err();
    assert_eq!(missing_version.code, DomainErrorCode::MemoryNotFound);
    let hidden_record = engine.policy(MemoryPolicyRequest::MediaRefRecord { record_id: record_id.clone(), record_version: None, kind: None, limit: None }, ctx_for(&user("stranger"), "media-by-hidden-record"), rt("2026-12-24T09:00:10.000Z", &[])).await.unwrap_err();
    assert_eq!(hidden_record.code, DomainErrorCode::MemoryNotFound);
    let searched = engine.policy(MemoryPolicyRequest::MediaRefSearch { query: "flow".to_string(), scopes: None, kind: None, limit: None }, ctx("search-media"), rt("2026-12-24T09:00:11.000Z", &[])).await.unwrap();
    let hits = searched.hits.unwrap();
    assert_eq!(hits.len(), 1);
    assert!(hits[0].record_refs.iter().any(|id| id == &record_id), "search hit carries recordRefs");

    // Forgetting the record cascades to its evidence MediaRef.
    engine.govern(MemoryGovernRequest::Forget { id: record_id.clone(), reason: "forget media record".to_string(), target: None, expected_rev: None }, ctx("forget-media-record"), rt("2026-12-24T09:00:12.000Z", &[])).await.unwrap();
    let after_forget = engine.policy(MemoryPolicyRequest::MediaRefList { scopes: None, kind: None, limit: None }, ctx("list-after-forget"), rt("2026-12-24T09:00:13.000Z", &[])).await.unwrap();
    assert_eq!(after_forget.total, Some(0), "record forget removes derived MediaRefs");

    // Forgetting an envelope removes an auto-registered MediaRef even when it is attached to the envelope.
    let env_forget_blocks = vec![MemoryEnvelopeBlockInput { ordinal: 0, content: "Envelope-level media pointer to forget".to_string(), locator: Some("message:0".to_string()), occurred_at: None, media_ref: Some(media_input("media_ingest_env_forget")) }];
    engine.ingest(media_envelope("media-turn-forget-env", "2026-12-24T09:00:14.000Z", None, env_forget_blocks), ctx("ingest-env-forget"), rt("2026-12-24T09:00:14.000Z", &["env_media_forget", "ev_media_forget", "mref_media_forget"])).await.unwrap();
    let before_env_forget = engine.policy(MemoryPolicyRequest::MediaRefList { scopes: None, kind: None, limit: None }, ctx("list-before-env-forget"), rt("2026-12-24T09:00:15.000Z", &[])).await.unwrap();
    assert_eq!(before_env_forget.total, Some(1));
    engine.govern(MemoryGovernRequest::Forget { id: "env_media_forget".to_string(), reason: "forget media envelope".to_string(), target: Some(MemoryForgetTarget::Envelope), expected_rev: None }, ctx("forget-media-envelope"), rt("2026-12-24T09:00:16.000Z", &[])).await.unwrap();
    let after_env_forget = engine.policy(MemoryPolicyRequest::MediaRefList { scopes: None, kind: None, limit: None }, ctx("list-after-env-forget"), rt("2026-12-24T09:00:17.000Z", &[])).await.unwrap();
    assert_eq!(after_env_forget.total, Some(0), "envelope forget removes derived MediaRefs");

    // Retention expiry also cleans up MediaRefs attached to expired evidence/envelopes.
    let retention_blocks = vec![MemoryEnvelopeBlockInput { ordinal: 0, content: "Old media pointer that retention must expire".to_string(), locator: Some("message:0".to_string()), occurred_at: None, media_ref: Some(media_input("media_ingest_retention")) }];
    engine.ingest(media_envelope("media-turn-retention", "2026-12-24T09:00:18.000Z", None, retention_blocks), ctx("ingest-retention"), rt("2026-12-24T09:00:18.000Z", &["env_media_retention", "ev_media_retention", "mref_media_retention"])).await.unwrap();
    let before_retention = engine.policy(MemoryPolicyRequest::MediaRefList { scopes: None, kind: None, limit: None }, ctx("list-before-retention"), rt("2026-12-24T09:00:19.000Z", &[])).await.unwrap();
    assert_eq!(before_retention.total, Some(1));
    engine.maintain(MemoryMaintainRequest { action: MemoryMaintainAction::Retention, compact: None }, ctx("retention-media"), rt("2027-01-25T09:00:00.000Z", &[])).await.unwrap();
    let after_retention = engine.policy(MemoryPolicyRequest::MediaRefList { scopes: None, kind: None, limit: None }, ctx("list-after-retention"), rt("2027-01-25T09:00:01.000Z", &[])).await.unwrap();
    assert_eq!(after_retention.total, Some(0), "retention expiry removes derived MediaRefs");
}
