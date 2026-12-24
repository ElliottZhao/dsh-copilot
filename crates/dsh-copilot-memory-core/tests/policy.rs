//! Contract tests for the policy/ACL/MediaRef/control-plane slice. They exercise the public
//! MemoryEngine::policy use case over a real SQLite ledger; no private helpers are reached into.
use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::memory::{
    MemoryControlStateView, MemoryEnvelopeBlockInput, MemoryEnvelopeInput, MemoryGovernRequest,
    MemoryForgetTarget, MemoryIngestRequest, MemoryKind, MemoryMediaRefInput, MemoryMediaRefKind, MemoryMediaTimeRange,
    MemoryPolicyRequest, MemoryPolicyResult, MemoryRememberRequest, MemorySpaceCreateInput,
    MemorySpaceMemberGrantInput, MemorySpaceMemberTarget, MemorySpacePrincipalType, MemorySpaceRole,
    MemorySpaceType, RememberInput,
};
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

fn tmp(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-policy-{label}-{}-{nonce}", std::process::id()));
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
            ScopeRef { kind: ScopeKind::Session, id: "sess-alpha".to_string() },
        ],
        is_subagent: false,
        agent_id: None,
        cwd: None,
        roles: vec!["owner".to_string()],
    }
}

fn agent(id: &str) -> Actor {
    // An agent's principal is distinct from the human owner: it never inherits ownership of spaces.
    let mut actor = user(id);
    actor.agent_id = Some(id.to_string());
    actor
}

fn ctx_for(actor: &Actor, request_id: &str) -> CallCtx {
    CallCtx { actor: actor.clone(), purpose: CallPurpose::Admin, request_id: request_id.to_string(), deadline: None, signal: None }
}

fn ctx(request_id: &str) -> CallCtx {
    ctx_for(&owner(), request_id)
}

fn rt(now: &str, ids: &[&str]) -> CallRuntime {
    CallRuntime { now: Some(now.to_string()), ids: Some(ids.iter().map(|id| id.to_string()).collect()), ..Default::default() }
}

fn rt_ids<'a>(now: &str, values: &'a [String]) -> CallRuntime {
    CallRuntime { now: Some(now.to_string()), ids: Some(values.to_vec()), ..Default::default() }
}

async fn open(label: &str) -> (PathBuf, MemoryEngine) {
    let dir = tmp(label);
    let engine = MemoryEngine::open(dir.join("memory.sqlite"), OpenOptions { busy_timeout_ms: Some(500), readers: Some(2), ..Default::default() }).await.unwrap();
    (dir, engine)
}

fn project_scope() -> ScopeRef {
    ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".to_string() }
}

fn team_scope(id: &str) -> ScopeRef {
    ScopeRef { kind: ScopeKind::Team, id: id.to_string() }
}

fn media_input(media_id: &str) -> MemoryMediaRefInput {
    MemoryMediaRefInput {
        media_id: media_id.to_string(),
        kind: MemoryMediaRefKind::Image,
        locator: "attachment://diagram/1.png".to_string(),
        content_hash: "sha256:0123456789abcdef".to_string(),
        mime: "image/png".to_string(),
        language: "und".to_string(),
        time_range: Some(MemoryMediaTimeRange { start_ms: Some(0.0), end_ms: Some(2500.0) }),
        transcript_ref: None,
    }
}

fn paused_state(result: &MemoryPolicyResult) -> &MemoryControlStateView {
    result.state.as_ref().expect("policy result carries control state")
}

async fn seed_evidence(engine: &MemoryEngine, label: &str) -> String {
    let ids = [format!("env_{label}"), format!("ev_{label}")];
    let ingest = MemoryIngestRequest::Envelope {
        envelope: MemoryEnvelopeInput {
            source_kind: "session_log".to_string(),
            source_id: format!("session-alpha:turn:{label}"),
            source_locator: format!("session://session-alpha/events/{label}"),
            source_hash: None,
            recorded_at: Some("2026-12-24T01:00:01.000Z".to_string()),
            occurred_at: Some("2026-12-24T01:00:00.000Z".to_string()),
            sensitivity: None,
            source_trust: Some("user_direct".to_string()),
            scope: Some(project_scope()),
            blocks: vec![MemoryEnvelopeBlockInput {
                ordinal: 0,
                content: "The release checklist has a diagram in attachment://diagram/1.png".to_string(),
                locator: Some("message:0".to_string()),
                occurred_at: None,
                media_ref: None,
            }],
        },
    };
    let result = engine.ingest(ingest, ctx("ingest"), rt_ids("2026-12-24T01:00:02.000Z", &ids)).await.unwrap();
    result.evidence_ids[0].clone()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn control_plane_pause_resume_never_ask_and_audit() {
    let (_dir, engine) = open("control").await;
    let initial = engine
        .policy(MemoryPolicyRequest::ControlState { scope: None }, ctx("state-0"), rt("2026-12-24T02:00:00.000Z", &[]))
        .await
        .unwrap();
    assert!(initial.ok);
    let state = paused_state(&initial);
    assert!(!state.never_ask);
    assert!(state.paused_kinds.is_empty());
    assert_eq!(state.paused.get("learning"), Some(&false));
    assert_eq!(state.paused.get("recall"), Some(&false));
    assert_eq!(state.paused.get("prediction"), Some(&false));

    let paused = engine
        .policy(
            MemoryPolicyRequest::ControlApply { kind: "all".to_string(), paused: true, scope: None, ttl_ms: None },
            ctx("pause-all"),
            rt("2026-12-24T02:00:01.000Z", &["mctl_pause"]),
        )
        .await
        .unwrap();
    assert!(paused.ok);
    assert_eq!(paused.changed, Some(true));
    let state = paused_state(&paused);
    assert_eq!(state.paused_kinds, vec!["learning", "recall", "prediction"]);
    assert_eq!(state.paused.get("recall"), Some(&true));
    assert!(state.paused.get("learning") == Some(&true));

    let resumed = engine
        .policy(
            MemoryPolicyRequest::ControlApply { kind: "pause:recall".to_string(), paused: false, scope: None, ttl_ms: None },
            ctx("resume-recall"),
            rt("2026-12-24T02:00:02.000Z", &["mctl_resume"]),
        )
        .await
        .unwrap();
    assert_eq!(resumed.changed, Some(true));
    let state = paused_state(&resumed);
    assert_eq!(state.paused_kinds, vec!["learning", "prediction"]);
    assert_eq!(state.paused.get("recall"), Some(&false));

    let no_change = engine
        .policy(
            MemoryPolicyRequest::ControlApply { kind: "recall".to_string(), paused: false, scope: None, ttl_ms: None },
            ctx("resume-recall-again"),
            rt("2026-12-24T02:00:03.000Z", &["mctl_noop"]),
        )
        .await
        .unwrap();
    assert_eq!(no_change.ok, true);
    assert_eq!(no_change.changed, Some(false));

    let never_ask = engine
        .policy(
            MemoryPolicyRequest::ControlApply { kind: "never_ask".to_string(), paused: true, scope: None, ttl_ms: None },
            ctx("never-ask"),
            rt("2026-12-24T02:00:03.500Z", &["mctl_never"]),
        )
        .await
        .unwrap();
    assert_eq!(never_ask.changed, Some(true));
    assert_eq!(never_ask.state.as_ref().unwrap().never_ask, true);
    let reread = engine
        .policy(MemoryPolicyRequest::ControlState { scope: None }, ctx("state-1"), rt("2026-12-24T02:00:03.700Z", &[]))
        .await
        .unwrap();
    assert!(reread.state.unwrap().never_ask, "never-ask preference is durable in the ledger");

    let invalid = engine
        .policy(
            MemoryPolicyRequest::ControlApply { kind: "everything-forever".to_string(), paused: true, scope: None, ttl_ms: None },
            ctx("bad-kind"),
            rt("2026-12-24T02:00:04.000Z", &["mctl_bad"]),
        )
        .await
        .unwrap_err();
    assert_eq!(invalid.code, DomainErrorCode::MemoryInvalidInput);

    // An agent (subagent) may not apply control; authority is derived from the host context only.
    let mut sub = agent("sub-1");
    sub.is_subagent = true;
    let denied = engine
        .policy(
            MemoryPolicyRequest::ControlApply { kind: "recall".to_string(), paused: true, scope: None, ttl_ms: None },
            ctx_for(&sub, "agent-denied"),
            rt("2026-12-24T02:00:05.000Z", &["mctl_denied"]),
        )
        .await
        .unwrap_err();
    assert_eq!(denied.code, DomainErrorCode::Forbidden);

    let audit = engine
        .policy(MemoryPolicyRequest::ControlAudit { limit: Some(10) }, ctx("audit"), rt("2026-12-24T02:00:06.000Z", &[]))
        .await
        .unwrap();
    let entries = audit.audit.unwrap();
    assert_eq!(entries.len(), 4, "invalid and denied attempts write no audit row");
    assert_eq!(entries[0]["action"], "never_ask");
    assert_eq!(entries[0]["outcome"], "applied");
    assert_eq!(entries[1]["action"], "resume");
    assert_eq!(entries[1]["outcome"], "no_change");
    assert_eq!(entries[2]["action"], "resume");
    assert_eq!(entries[2]["outcome"], "applied");
    assert_eq!(entries[3]["action"], "pause");
    assert_eq!(entries[3]["outcome"], "applied");

    // Pause a narrower scope: a scoped state observes its own row in addition to global rows.
    let scoped = engine
        .policy(
            MemoryPolicyRequest::ControlApply { kind: "recall".to_string(), paused: true, scope: Some(ScopeRef { kind: ScopeKind::User, id: "owner".to_string() }), ttl_ms: None },
            ctx("pause-user-recall"),
            rt("2026-12-24T02:00:07.000Z", &["mctl_scoped"]),
        )
        .await
        .unwrap();
    let view = scoped.state.unwrap();
    assert_eq!(view.paused.get("recall"), Some(&true));
    assert!(view.paused.get("learning") == Some(&true), "global pause still visible from the scoped state");
    assert!(view.pause_items.iter().any(|item| item.kind == "recall" && item.paused && item.updated_by.as_deref() == Some("owner")));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn team_space_acl_enforces_roles_and_keeps_audit_history() {
    let (_dir, engine) = open("spaces").await;
    let created = engine
        .policy(
            MemoryPolicyRequest::SpaceCreate {
                input: MemorySpaceCreateInput {
                    id: Some("space_alpha".to_string()),
                    name: "  Team Alpha  ".to_string(),
                    r#type: Some(MemorySpaceType::Team),
                    owner_id: None,
                },
            },
            ctx("create"),
            rt("2026-12-24T03:00:00.000Z", &["sp_unused", "spmem_owner", "spaud_1"]),
        )
        .await
        .unwrap();
    let space = created.space.unwrap();
    assert_eq!(space.id, "space_alpha");
    assert_eq!(space.name, "Team Alpha");
    assert_eq!(space.owner_id, "owner");
    assert_eq!(space.space_type, MemorySpaceType::Team);

    let duplicate = engine
        .policy(
            MemoryPolicyRequest::SpaceCreate { input: MemorySpaceCreateInput { id: Some("space_alpha".to_string()), name: "Again".to_string(), r#type: None, owner_id: None } },
            ctx("duplicate"),
            rt("2026-12-24T03:00:01.000Z", &["sp2", "spmem2", "spaud2"]),
        )
        .await
        .unwrap_err();
    assert_eq!(duplicate.code, DomainErrorCode::MemoryScopeConflict);

    let foreign_owner = engine
        .policy(
            MemoryPolicyRequest::SpaceCreate { input: MemorySpaceCreateInput { id: Some("space_other".to_string()), name: "Other".to_string(), r#type: None, owner_id: Some("someone-else".to_string()) } },
            ctx("foreign-owner"),
            rt("2026-12-24T03:00:02.000Z", &["sp3", "spmem3", "spaud3"]),
        )
        .await
        .unwrap_err();
    assert_eq!(foreign_owner.code, DomainErrorCode::Forbidden);

    let grant = engine
        .policy(
            MemoryPolicyRequest::SpaceGrant {
                space_id: "space_alpha".to_string(),
                input: MemorySpaceMemberGrantInput { principal_type: MemorySpacePrincipalType::Agent, principal_id: "agent-1".to_string(), role: MemorySpaceRole::Writer },
            },
            ctx("grant"),
            rt("2026-12-24T03:00:03.000Z", &["spmem_agent", "spaud_2"]),
        )
        .await
        .unwrap();
    assert_eq!(grant.member.as_ref().unwrap().role, MemorySpaceRole::Writer);
    assert_eq!(grant.member.as_ref().unwrap().revoked_at, None);

    let member_actor = agent("agent-1");
    let access = engine
        .policy(MemoryPolicyRequest::SpaceAccess { space_id: "space_alpha".to_string() }, ctx_for(&member_actor, "member-access"), rt("2026-12-24T03:00:04.000Z", &[]))
        .await
        .unwrap();
    assert_eq!(access.access.as_ref().unwrap().role, MemorySpaceRole::Writer);

    // A non-member cannot even tell whether the space exists.
    let stranger = user("stranger");
    let hidden = engine
        .policy(MemoryPolicyRequest::SpaceAccess { space_id: "space_alpha".to_string() }, ctx_for(&stranger, "stranger-access"), rt("2026-12-24T03:00:05.000Z", &[]))
        .await
        .unwrap_err();
    assert_eq!(hidden.code, DomainErrorCode::MemoryScopeUnavailable);
    let listed_stranger = engine
        .policy(MemoryPolicyRequest::SpaceList, ctx_for(&stranger, "stranger-list"), rt("2026-12-24T03:00:06.000Z", &[]))
        .await
        .unwrap();
    assert_eq!(listed_stranger.spaces.unwrap().len(), 0);
    let hidden_get = engine
        .policy(MemoryPolicyRequest::SpaceGet { space_id: "space_alpha".to_string() }, ctx_for(&stranger, "stranger-get"), rt("2026-12-24T03:00:07.000Z", &[]))
        .await
        .unwrap();
    assert!(hidden_get.space.is_none());

    // A writer cannot grant membership; only an owner can.
    let writer_grant = engine
        .policy(
            MemoryPolicyRequest::SpaceGrant {
                space_id: "space_alpha".to_string(),
                input: MemorySpaceMemberGrantInput { principal_type: MemorySpacePrincipalType::User, principal_id: "friend".to_string(), role: MemorySpaceRole::Reader },
            },
            ctx_for(&member_actor, "writer-grant"),
            rt("2026-12-24T03:00:08.000Z", &["spmem_friend", "spaud_3"]),
        )
        .await
        .unwrap_err();
    assert_eq!(writer_grant.code, DomainErrorCode::Forbidden);

    let members = engine
        .policy(MemoryPolicyRequest::SpaceListMembers { space_id: "space_alpha".to_string() }, ctx_for(&member_actor, "members"), rt("2026-12-24T03:00:09.000Z", &[]))
        .await
        .unwrap();
    let members = members.members.unwrap();
    assert_eq!(members.len(), 2);
    assert!(members.iter().any(|member| member.principal_id == "agent-1" && member.role == MemorySpaceRole::Writer));

    // The owner row is protected; revoking the granted agent succeeds and takes effect immediately.
    let protected = engine
        .policy(
            MemoryPolicyRequest::SpaceRevoke { space_id: "space_alpha".to_string(), target: MemorySpaceMemberTarget { principal_type: MemorySpacePrincipalType::User, principal_id: "owner".to_string() } },
            ctx("revoke-owner"),
            rt("2026-12-24T03:00:10.000Z", &["spaud_4"]),
        )
        .await
        .unwrap_err();
    assert_eq!(protected.code, DomainErrorCode::MemoryScopeConflict);

    let revoked = engine
        .policy(
            MemoryPolicyRequest::SpaceRevoke { space_id: "space_alpha".to_string(), target: MemorySpaceMemberTarget { principal_type: MemorySpacePrincipalType::Agent, principal_id: "agent-1".to_string() } },
            ctx("revoke-agent"),
            rt("2026-12-24T03:00:11.000Z", &["spaud_5"]),
        )
        .await
        .unwrap();
    assert!(revoked.member.as_ref().unwrap().revoked_at.is_some());
    let gone = engine
        .policy(MemoryPolicyRequest::SpaceAccess { space_id: "space_alpha".to_string() }, ctx_for(&member_actor, "after-revoke"), rt("2026-12-24T03:00:12.000Z", &[]))
        .await
        .unwrap_err();
    assert_eq!(gone.code, DomainErrorCode::MemoryScopeUnavailable);

    // Re-granting revives the same membership row instead of duplicating it.
    let regrant = engine
        .policy(
            MemoryPolicyRequest::SpaceGrant {
                space_id: "space_alpha".to_string(),
                input: MemorySpaceMemberGrantInput { principal_type: MemorySpacePrincipalType::Agent, principal_id: "agent-1".to_string(), role: MemorySpaceRole::Reader },
            },
            ctx("regrant"),
            rt("2026-12-24T03:00:13.000Z", &["spmem_agent2", "spaud_6"]),
        )
        .await
        .unwrap();
    assert_eq!(regrant.member.as_ref().unwrap().role, MemorySpaceRole::Reader);
    assert_eq!(regrant.member.as_ref().unwrap().revoked_at, None);
    let members = engine
        .policy(MemoryPolicyRequest::SpaceListMembers { space_id: "space_alpha".to_string() }, ctx("members-again"), rt("2026-12-24T03:00:14.000Z", &[]))
        .await
        .unwrap()
        .members
        .unwrap();
    assert_eq!(members.len(), 2, "membership history is a row update, never a duplicate");
    let reader_revoke = engine
        .policy(
            MemoryPolicyRequest::SpaceGrant {
                space_id: "space_alpha".to_string(),
                input: MemorySpaceMemberGrantInput { principal_type: MemorySpacePrincipalType::User, principal_id: "friend".to_string(), role: MemorySpaceRole::Reader },
            },
            ctx("grant-friend"),
            rt("2026-12-24T03:00:15.000Z", &["spmem_friend", "spaud_7"]),
        )
        .await
        .unwrap();
    assert!(reader_revoke.member.is_some());

    let audit = engine
        .policy(MemoryPolicyRequest::SpaceListAudit { space_id: "space_alpha".to_string() }, ctx("audit"), rt("2026-12-24T03:00:16.000Z", &[]))
        .await
        .unwrap();
    let entries = audit.audit.unwrap();
    let actions: Vec<&str> = entries.iter().map(|entry| entry["action"].as_str().unwrap()).collect();
    assert_eq!(actions.first().copied(), Some("member_granted"));
    assert_eq!(actions.last().copied(), Some("space_created"));
    assert!(actions.contains(&"member_revoked"));
    let revoked_entry = entries.iter().find(|entry| entry["action"] == "member_revoked").unwrap();
    assert_eq!(revoked_entry["targetPrincipalType"], "agent");
    assert_eq!(revoked_entry["targetPrincipalId"], "agent-1");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn media_refs_are_validated_scope_bound_and_searchable_through_team_acl() {
    let (_dir, engine) = open("media-refs").await;
    let evidence_id = seed_evidence(&engine, "a").await;

    let registered = engine
        .policy(
            MemoryPolicyRequest::MediaRefRegister { input: media_input("media_diagram_1"), scope: None, evidence_id: Some(evidence_id.clone()), envelope_id: None },
            ctx("register"),
            rt("2026-12-24T04:00:00.000Z", &["mref_1"]),
        )
        .await
        .unwrap();
    let media_ref = registered.media_ref.unwrap();
    assert_eq!(media_ref.media_id, "media_diagram_1");
    assert_eq!(media_ref.kind, MemoryMediaRefKind::Image);
    assert_eq!(media_ref.evidence_id.as_deref(), Some(evidence_id.as_str()));
    assert_eq!(media_ref.scope.as_ref().map(|scope| scope.kind), Some(ScopeKind::Project));
    assert_eq!(media_ref.transcript_ref.as_deref(), Some(evidence_id.as_str()));
    assert_eq!(media_ref.time_range.as_ref().and_then(|range| range.end_ms), Some(2500.0));

    // data: URIs, credential-looking locators, inverted ranges and malformed hashes are rejected.
    let mut data_uri = media_input("media_bad_1");
    data_uri.locator = " data:image/png;base64,AAAA".to_string();
    let blocked = engine
        .policy(MemoryPolicyRequest::MediaRefRegister { input: data_uri, scope: None, evidence_id: Some(evidence_id.clone()), envelope_id: None }, ctx("bad-data"), rt("2026-12-24T04:00:01.000Z", &["mref_bad1"]))
        .await
        .unwrap_err();
    assert_eq!(blocked.code, DomainErrorCode::MemoryContentBlocked);
    let mut secret = media_input("media_bad_2");
    secret.locator = "sk-abcdefghijklmnop".to_string();
    let blocked = engine
        .policy(MemoryPolicyRequest::MediaRefRegister { input: secret, scope: None, evidence_id: Some(evidence_id.clone()), envelope_id: None }, ctx("bad-secret"), rt("2026-12-24T04:00:02.000Z", &["mref_bad2"]))
        .await
        .unwrap_err();
    assert_eq!(blocked.code, DomainErrorCode::MemoryContentBlocked);
    let mut inverted = media_input("media_bad_3");
    inverted.time_range = Some(MemoryMediaTimeRange { start_ms: Some(900.0), end_ms: Some(100.0) });
    let bad_range = engine
        .policy(MemoryPolicyRequest::MediaRefRegister { input: inverted, scope: None, evidence_id: Some(evidence_id.clone()), envelope_id: None }, ctx("bad-range"), rt("2026-12-24T04:00:03.000Z", &["mref_bad3"]))
        .await
        .unwrap_err();
    assert_eq!(bad_range.code, DomainErrorCode::MemoryInvalidInput);
    let mut bad_hash = media_input("media_bad_4");
    bad_hash.content_hash = "short".to_string();
    let rejected = engine
        .policy(MemoryPolicyRequest::MediaRefRegister { input: bad_hash, scope: None, evidence_id: Some(evidence_id.clone()), envelope_id: None }, ctx("bad-hash"), rt("2026-12-24T04:00:04.000Z", &["mref_bad4"]))
        .await
        .unwrap_err();
    assert_eq!(rejected.code, DomainErrorCode::MemoryInvalidInput);

    // Registering into a scope the actor cannot write is refused.
    let stranger = user("stranger");
    let unauthorized = engine
        .policy(MemoryPolicyRequest::MediaRefRegister { input: media_input("media_bad_5"), scope: Some(project_scope()), evidence_id: None, envelope_id: None }, ctx_for(&stranger, "unauthorized"), rt("2026-12-24T04:00:05.000Z", &["mref_bad5"]))
        .await
        .unwrap_err();
    assert_eq!(unauthorized.code, DomainErrorCode::Forbidden);

    let listed = engine
        .policy(MemoryPolicyRequest::MediaRefList { scopes: Some(vec![project_scope()]), kind: Some(MemoryMediaRefKind::Image), limit: Some(10) }, ctx("list"), rt("2026-12-24T04:00:06.000Z", &[]))
        .await
        .unwrap();
    assert_eq!(listed.total, Some(1));
    assert_eq!(listed.media_refs.unwrap()[0].media_id, "media_diagram_1");
    let filtered_out = engine
        .policy(MemoryPolicyRequest::MediaRefList { scopes: Some(vec![project_scope()]), kind: Some(MemoryMediaRefKind::Audio), limit: None }, ctx("list-audio"), rt("2026-12-24T04:00:07.000Z", &[]))
        .await
        .unwrap();
    assert_eq!(filtered_out.total, Some(0));
    let other_view = engine
        .policy(MemoryPolicyRequest::MediaRefList { scopes: None, kind: None, limit: None }, ctx_for(&stranger, "list-stranger"), rt("2026-12-24T04:00:08.000Z", &[]))
        .await
        .unwrap();
    assert_eq!(other_view.total, Some(0), "media refs inherit evidence visibility");

    let found = engine
        .policy(MemoryPolicyRequest::MediaRefSearch { query: "diagram".to_string(), scopes: None, kind: None, limit: None }, ctx("search"), rt("2026-12-24T04:00:09.000Z", &[]))
        .await
        .unwrap();
    assert_eq!(found.total, Some(1));
    assert_eq!(found.hits.as_ref().unwrap()[0].media_ref.media_id, "media_diagram_1");
    let search_by_evidence_text = engine
        .policy(MemoryPolicyRequest::MediaRefSearch { query: "release checklist".to_string(), scopes: None, kind: None, limit: None }, ctx("search-evidence"), rt("2026-12-24T04:00:10.000Z", &[]))
        .await
        .unwrap();
    assert_eq!(search_by_evidence_text.total, Some(1));
    let no_match = engine
        .policy(MemoryPolicyRequest::MediaRefSearch { query: "zzzz-no-such-token".to_string(), scopes: None, kind: None, limit: None }, ctx("search-none"), rt("2026-12-24T04:00:11.000Z", &[]))
        .await
        .unwrap();
    assert_eq!(no_match.total, Some(0));

    // Team ACL: a reader sees shared evidence refs but cannot register; a writer can; revocation is immediate.
    let member = user("member");
    let space = engine
        .policy(MemoryPolicyRequest::SpaceCreate { input: MemorySpaceCreateInput { id: Some("team_docs".to_string()), name: "Team docs".to_string(), r#type: Some(MemorySpaceType::Team), owner_id: None } }, ctx("space"), rt("2026-12-24T04:00:12.000Z", &["sp", "spmem", "spaud1"]))
        .await
        .unwrap();
    assert!(space.space.is_some());
    let _ = engine
        .policy(MemoryPolicyRequest::SpaceGrant { space_id: "team_docs".to_string(), input: MemorySpaceMemberGrantInput { principal_type: MemorySpacePrincipalType::User, principal_id: "member".to_string(), role: MemorySpaceRole::Reader } }, ctx("grant-reader"), rt("2026-12-24T04:00:13.000Z", &["spmem2", "spaud2"]))
        .await
        .unwrap();
    let reader_denied = engine
        .policy(MemoryPolicyRequest::MediaRefRegister { input: media_input("media_team_1"), scope: Some(team_scope("team_docs")), evidence_id: None, envelope_id: None }, ctx_for(&member, "reader-register"), rt("2026-12-24T04:00:14.000Z", &["mref_team1"]))
        .await
        .unwrap_err();
    assert_eq!(reader_denied.code, DomainErrorCode::Forbidden);
    let _ = engine
        .policy(MemoryPolicyRequest::SpaceGrant { space_id: "team_docs".to_string(), input: MemorySpaceMemberGrantInput { principal_type: MemorySpacePrincipalType::User, principal_id: "member".to_string(), role: MemorySpaceRole::Writer } }, ctx("grant-writer"), rt("2026-12-24T04:00:15.000Z", &["spmem3", "spaud3"]))
        .await
        .unwrap();
    let shared = engine
        .policy(MemoryPolicyRequest::MediaRefRegister { input: media_input("media_team_1"), scope: Some(team_scope("team_docs")), evidence_id: None, envelope_id: None }, ctx_for(&member, "writer-register"), rt("2026-12-24T04:00:16.000Z", &["mref_team2"]))
        .await
        .unwrap();
    assert_eq!(shared.media_ref.unwrap().scope.unwrap().id, "team_docs");
    let member_list = engine
        .policy(MemoryPolicyRequest::MediaRefList { scopes: Some(vec![team_scope("team_docs")]), kind: None, limit: None }, ctx_for(&member, "member-list"), rt("2026-12-24T04:00:17.000Z", &[]))
        .await
        .unwrap();
    assert_eq!(member_list.total, Some(1));
    let _ = engine
        .policy(MemoryPolicyRequest::SpaceRevoke { space_id: "team_docs".to_string(), target: MemorySpaceMemberTarget { principal_type: MemorySpacePrincipalType::User, principal_id: "member".to_string() } }, ctx("revoke"), rt("2026-12-24T04:00:18.000Z", &["spaud4"]))
        .await
        .unwrap();
    let after_revoke = engine
        .policy(MemoryPolicyRequest::MediaRefList { scopes: None, kind: None, limit: None }, ctx_for(&member, "member-after-revoke"), rt("2026-12-24T04:00:19.000Z", &[]))
        .await
        .unwrap();
    assert_eq!(after_revoke.total, Some(0), "revoked members lose access immediately");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn quality_ops_read_the_real_ledger_and_deletion_audit_lists_forgets() {
    let (_dir, engine) = open("quality").await;
    let candidate = engine
        .remember(
            MemoryRememberRequest::Candidate {
                input: RememberInput {
                    content: "Prefer Rust for policy kernels.".to_string(),
                    kind: MemoryKind::Preference,
                    scope: project_scope(),
                    evidence_refs: None,
                    predicate: None,
                    confidence: Some(0.8),
                },
            },
            ctx("remember"),
            rt("2026-12-24T05:00:00.000Z", &["ev_candidate", "mem_candidate"]),
        )
        .await
        .unwrap();
    let record = candidate.record.unwrap();

    let quality = engine
        .policy(MemoryPolicyRequest::QualityOps, ctx("quality"), rt("2026-12-24T05:00:01.000Z", &[]))
        .await
        .unwrap()
        .quality
        .unwrap();
    assert_eq!(quality.candidate_count, 1);
    assert_eq!(quality.retained.records, 1);
    assert_eq!(quality.retained.expired, 0);
    assert!(quality.retained.versions >= 1);
    assert_eq!(quality.promotions.applied, 0);
    assert_eq!(quality.promotions.automatic_precision, None, "no promotions means the precision is unknown, not 0");
    assert_eq!(quality.promotions.rollback_rate, None);
    assert_eq!(quality.jobs.pending, 0);
    assert_eq!(quality.privacy.blocked, 0);
    assert_eq!(quality.calibration.decision_states, 0);
    assert!(quality.discarded_aggregates.is_empty());
    assert!(quality.policy_rejections.is_empty());

    let forgotten = engine
        .govern(MemoryGovernRequest::Forget { id: record.id.clone(), reason: "owner asked to forget".to_string(), target: None, expected_rev: None }, ctx("forget"), rt("2026-12-24T05:00:02.000Z", &[]))
        .await;
    assert!(forgotten.is_ok(), "hard-delete of a record is supported: {forgotten:?}");
    let deletion = engine
        .policy(MemoryPolicyRequest::AuditDeletion { limit: Some(10) }, ctx("deletion"), rt("2026-12-24T05:00:03.000Z", &[]))
        .await
        .unwrap();
    let entries = deletion.audit.unwrap();
    assert_eq!(entries.len(), 1, "forget writes a durable deletion audit row");
    assert_eq!(entries[0]["commitmentId"], record.id);
    assert_eq!(entries[0]["scope"]["kind"], "project");
    assert_eq!(entries[0]["outcome"], "deleted");
    assert!(entries[0]["counts"].is_object());

    let policy_audit = engine
        .policy(MemoryPolicyRequest::AuditPolicy { limit: Some(10) }, ctx("policy-audit"), rt("2026-12-24T05:00:04.000Z", &[]))
        .await
        .unwrap();
    assert!(policy_audit.audit.unwrap().is_empty(), "no policy decisions exist yet; never fabricate rows");

    let after = engine
        .policy(MemoryPolicyRequest::QualityOps, ctx("quality-after"), rt("2026-12-24T05:00:05.000Z", &[]))
        .await
        .unwrap()
        .quality
        .unwrap();
    assert_eq!(after.candidate_count, 0);
    assert_eq!(after.retained.records, 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn forgetting_an_envelope_removes_its_media_refs_with_the_evidence() {
    let (_dir, engine) = open("media-ref-cascade").await;
    let evidence_id = seed_evidence(&engine, "cascade").await;
    let registered = engine
        .policy(
            MemoryPolicyRequest::MediaRefRegister { input: media_input("media_cascade_1"), scope: None, evidence_id: Some(evidence_id.clone()), envelope_id: Some("env_cascade".to_string()) },
            ctx("register"),
            rt("2026-12-24T06:00:00.000Z", &["mref_cascade"]),
        )
        .await
        .unwrap();
    assert!(registered.media_ref.is_some());
    let before = engine
        .policy(MemoryPolicyRequest::MediaRefList { scopes: None, kind: None, limit: None }, ctx("before"), rt("2026-12-24T06:00:01.000Z", &[]))
        .await
        .unwrap();
    assert_eq!(before.total, Some(1));

    let forgotten = engine
        .govern(
            MemoryGovernRequest::Forget { id: "env_cascade".to_string(), reason: "owner forgot the envelope".to_string(), target: Some(MemoryForgetTarget::Envelope), expected_rev: None },
            ctx("forget-envelope"),
            rt("2026-12-24T06:00:02.000Z", &[]),
        )
        .await
        .unwrap();
    assert_eq!(forgotten.ok, true);
    assert_eq!(forgotten.audit.as_ref().unwrap()[0]["counts"]["derived"]["mediaRefs"], 1);

    let after = engine
        .policy(MemoryPolicyRequest::MediaRefList { scopes: None, kind: None, limit: None }, ctx("after"), rt("2026-12-24T06:00:03.000Z", &[]))
        .await
        .unwrap();
    assert_eq!(after.total, Some(0), "metadata pointers are removed with the erased evidence");
}

