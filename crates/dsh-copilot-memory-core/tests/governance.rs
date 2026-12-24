use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::memory::{
    MemoryEnvelopeBlockInput, MemoryEnvelopeInput, MemoryGovernRequest, MemoryIngestRequest,
    MemoryKind, MemoryPolicyRequest, MemoryProposalInput, MemoryRememberRequest, MemoryStatus, RememberInput,
};
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};
use rusqlite::Connection;

fn tmp(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-governance-{label}-{}-{nonce}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}
fn actor() -> Actor {
    Actor {
        principal: Principal { id: "owner".into(), kind: PrincipalKind::Owner },
        scopes: vec![
            ScopeRef { kind: ScopeKind::User, id: "owner".into() },
            ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() },
            ScopeRef { kind: ScopeKind::Session, id: "sess-alpha".into() },
        ],
        is_subagent: false, agent_id: None, cwd: None, roles: vec!["owner".into()],
    }
}
fn ctx_for(actor: &Actor, request_id: &str) -> CallCtx {
    CallCtx { actor: actor.clone(), purpose: CallPurpose::Tool, request_id: request_id.into(), deadline: None, signal: None }
}
fn ctx(request_id: &str) -> CallCtx { ctx_for(&actor(), request_id) }
fn rt(now: &str, ids: &[&str]) -> CallRuntime {
    CallRuntime { now: Some(now.into()), ids: Some(ids.iter().map(|id| id.to_string()).collect()), ..Default::default() }
}
fn scope() -> ScopeRef { ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() } }
fn envelope_with(blocks: &[&str], trust: Option<&str>) -> MemoryIngestRequest {
    MemoryIngestRequest::Envelope { envelope: MemoryEnvelopeInput {
        source_kind: "session_log".into(), source_id: "session-alpha:turn:1".into(),
        source_locator: "session://session-alpha/events/1".into(), source_hash: None,
        recorded_at: Some("2026-12-23T10:00:01.000Z".into()), occurred_at: Some("2026-12-23T10:00:00.000Z".into()),
        sensitivity: None, source_trust: trust.map(str::to_string), scope: Some(scope()),
        blocks: blocks.iter().enumerate().map(|(ordinal, content)| MemoryEnvelopeBlockInput {
            ordinal: ordinal as u32, content: content.to_string(), locator: Some(format!("message:{ordinal}")), occurred_at: None, media_ref: None,
        }).collect(),
    } }
}
fn proposal(content: &str, kind: MemoryKind, predicate: Option<&str>, attempt: bool, refs: Option<&[&str]>, origin: Option<&str>, trust: Option<&str>) -> MemoryRememberRequest {
    MemoryRememberRequest::Proposal { input: MemoryProposalInput {
        content: content.into(), kind, scope: scope(), evidence_refs: refs.map(|values| values.iter().map(|v| v.to_string()).collect()),
        predicate: predicate.map(str::to_string), confidence: Some(0.9), attempt_auto_activate: Some(attempt),
        sensitivity: None, origin: origin.map(str::to_string), source_trust: trust.map(str::to_string),
        valid_from: None, valid_to: None, asserted_at: None, reason: None,
    } }
}
async fn open(label: &str) -> (PathBuf, MemoryEngine) {
    let dir = tmp(label);
    let engine = MemoryEngine::open(dir.join("memory.sqlite"), OpenOptions { busy_timeout_ms: Some(500), readers: Some(2), ..Default::default() }).await.unwrap();
    (dir, engine)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn proposals_activate_only_through_policy_and_transitions_require_matching_revision() {
    let (dir, engine) = open("lifecycle").await;
    let ing = engine.ingest(envelope_with(&["Use Rust domain cores."], Some("user_direct")), ctx("ingest"), rt("2026-12-23T10:00:02.000Z", &["env_1", "ev_1"])).await.unwrap();
    assert_eq!(ing.evidence_ids, vec!["ev_1"]);

    let remembered = engine.remember(
        MemoryRememberRequest::Candidate { input: RememberInput {
            content: "Use TypeScript services.".into(), kind: MemoryKind::Decision, scope: scope(),
            evidence_refs: Some(vec!["ev_1".into()]), predicate: Some("project.architecture_decision".into()), confidence: Some(0.8),
        } },
        ctx("remember"), rt("2026-12-23T10:00:03.000Z", &["ev_candidate", "mem_candidate"]),
    ).await.unwrap();
    let candidate = remembered.record.clone().unwrap();
    assert_eq!(candidate.id, "mem_candidate");
    assert_eq!(candidate.status, MemoryStatus::Candidate);
    assert_eq!(candidate.rev, Some(1));
    assert_eq!(candidate.evidence_ids, vec!["ev_candidate", "ev_1"]);
    assert!(candidate.flags.candidate && !candidate.actionable);
    let got = engine.govern(MemoryGovernRequest::Get { id: candidate.id.clone() }, ctx("get"), rt("2026-12-23T10:00:04.000Z", &[])).await.unwrap();
    let audit = got.audit.unwrap();
    assert_eq!(audit.len(), 1);
    assert_eq!(audit[0]["reason"], "remember_candidate");
    assert_eq!(audit[0]["fromStatus"], serde_json::Value::Null);
    assert_eq!(audit[0]["toStatus"], "candidate");

    let activated = engine.remember(
        proposal("response style: concise", MemoryKind::Preference, Some("user.response_style"), true, Some(&["ev_1"]), Some("user_direct"), Some("user_direct")),
        ctx("proposal"), rt("2026-12-23T10:00:05.000Z", &["mem_style", "ev_unused"]),
    ).await.unwrap();
    let active = activated.record.clone().unwrap();
    assert_eq!(active.status, MemoryStatus::Active);
    assert!(active.actionable);
    assert_eq!(active.rev, Some(1));
    let active_audit = engine.govern(MemoryGovernRequest::Get { id: active.id.clone() }, ctx("get-active"), rt("2026-12-23T10:00:05.000Z", &[])).await.unwrap().audit.unwrap();
    assert_eq!(active_audit[0]["decisionCode"], "auto_activated");
    assert_eq!(active_audit[0]["reason"], "auto_activated_low_risk_user_direct:user.response_style@1");

    let blocked = engine.remember(
        proposal("Use short paragraphs.", MemoryKind::Preference, Some("user.response_style"), true, Some(&["ev_1"]), Some("model_inference"), Some("model_submitted")),
        ctx("blocked"), rt("2026-12-23T10:00:06.000Z", &["mem_blocked", "ev_unused2"]),
    ).await.unwrap();
    let blocked_record = blocked.record.unwrap();
    assert_eq!(blocked.accepted, true);
    assert_eq!(blocked_record.status, MemoryStatus::Candidate);
    assert!(!blocked_record.actionable);
    let blocked_audit = engine.govern(MemoryGovernRequest::Get { id: blocked_record.id.clone() }, ctx("get-blocked"), rt("2026-12-23T10:00:06.000Z", &[])).await.unwrap().audit.unwrap();
    assert_eq!(blocked_audit[0]["decisionCode"], "auto_activation_blocked");
    let reason = blocked_audit[0]["reason"].as_str().unwrap();
    assert!(reason.contains("model_inference") && reason.contains("low_trust_source"), "{reason}");

    // A stale revision conflicts before any write and leaves audited state intact.
    let stale = engine.govern(MemoryGovernRequest::Confirm { id: candidate.id.clone(), reason: "user approved".into(), expected_rev: Some(9) }, ctx("stale"), rt("2026-12-23T10:00:07.000Z", &[])).await.unwrap_err();
    assert_eq!(stale.code, DomainErrorCode::Conflict);
    assert!(!stale.retryable);
    let still = engine.govern(MemoryGovernRequest::Get { id: candidate.id.clone() }, ctx("still"), rt("2026-12-23T10:00:07.000Z", &[])).await.unwrap();
    assert_eq!(still.record.unwrap().status, MemoryStatus::Candidate);
    assert_eq!(still.rev, Some(1));
    assert_eq!(still.audit.unwrap().len(), 1);

    let confirmed = engine.govern(MemoryGovernRequest::Confirm { id: candidate.id.clone(), reason: "user approved".into(), expected_rev: Some(1) }, ctx("confirm"), rt("2026-12-23T10:00:08.000Z", &[])).await.unwrap();
    assert_eq!(confirmed.record.as_ref().unwrap().status, MemoryStatus::Active);
    assert_eq!(confirmed.rev, Some(2));
    assert!(confirmed.record.as_ref().unwrap().flags.user_confirmed);
    assert_eq!(confirmed.audit.unwrap().len(), 2);
    let idempotent = engine.govern(MemoryGovernRequest::Confirm { id: candidate.id.clone(), reason: "again".into(), expected_rev: Some(2) }, ctx("confirm-again"), rt("2026-12-23T10:00:09.000Z", &[])).await.unwrap();
    assert_eq!(idempotent.rev, Some(2));
    assert_eq!(idempotent.audit.unwrap().len(), 2);
    let stale_again = engine.govern(MemoryGovernRequest::Confirm { id: candidate.id.clone(), reason: "old token".into(), expected_rev: Some(1) }, ctx("stale-again"), rt("2026-12-23T10:00:10.000Z", &[])).await.unwrap_err();
    assert_eq!(stale_again.code, DomainErrorCode::Conflict);
    let illegal = engine.govern(MemoryGovernRequest::Reject { id: candidate.id.clone(), reason: "cannot reject active".into(), expected_rev: None }, ctx("reject-active"), rt("2026-12-23T10:00:10.000Z", &[])).await.unwrap_err();
    assert_eq!(illegal.code, DomainErrorCode::MemoryInvalidTransition);
    let active_now = engine.govern(MemoryGovernRequest::Get { id: candidate.id.clone() }, ctx("get-confirmed"), rt("2026-12-23T10:00:10.000Z", &[])).await.unwrap();
    assert_eq!(active_now.record.unwrap().status, MemoryStatus::Active);
    assert_eq!(active_now.audit.unwrap().len(), 2);

    let rejected = engine.govern(MemoryGovernRequest::Reject { id: blocked_record.id.clone(), reason: "wrong".into(), expected_rev: Some(1) }, ctx("reject"), rt("2026-12-23T10:00:11.000Z", &[])).await.unwrap();
    assert_eq!(rejected.record.unwrap().status, MemoryStatus::Rejected);
    assert_eq!(rejected.rev, Some(2));
    let rejected_again = engine.govern(MemoryGovernRequest::Reject { id: blocked_record.id.clone(), reason: "again".into(), expected_rev: Some(2) }, ctx("reject-again"), rt("2026-12-23T10:00:12.000Z", &[])).await.unwrap();
    assert_eq!(rejected_again.rev, Some(2));
    assert_eq!(rejected_again.audit.unwrap().len(), 2);
    let illegal = engine.govern(MemoryGovernRequest::Confirm { id: blocked_record.id.clone(), reason: "revive".into(), expected_rev: None }, ctx("confirm-rejected"), rt("2026-12-23T10:00:12.000Z", &[])).await.unwrap_err();
    assert_eq!(illegal.code, DomainErrorCode::MemoryInvalidTransition);
    let illegal_archive = engine.govern(MemoryGovernRequest::Archive { id: blocked_record.id.clone(), reason: "archive rejected".into(), expected_rev: None }, ctx("archive-rejected"), rt("2026-12-23T10:00:12.000Z", &[])).await.unwrap_err();
    assert_eq!(illegal_archive.code, DomainErrorCode::MemoryInvalidTransition);

    let retracted = engine.govern(MemoryGovernRequest::Retract { id: candidate.id.clone(), reason: "no longer true".into(), expected_rev: Some(2) }, ctx("retract"), rt("2026-12-23T10:00:13.000Z", &[])).await.unwrap();
    assert_eq!(retracted.record.clone().unwrap().status, MemoryStatus::Retracted);
    assert_eq!(retracted.rev, Some(3));
    assert!(!retracted.record.unwrap().actionable);
    let retracted_again = engine.govern(MemoryGovernRequest::Retract { id: candidate.id.clone(), reason: "again".into(), expected_rev: Some(3) }, ctx("retract-again"), rt("2026-12-23T10:00:14.000Z", &[])).await.unwrap();
    assert_eq!(retracted_again.rev, Some(3));
    let archived = engine.govern(MemoryGovernRequest::Archive { id: candidate.id.clone(), reason: "cold storage".into(), expected_rev: Some(3) }, ctx("archive"), rt("2026-12-23T10:00:15.000Z", &[])).await.unwrap();
    assert_eq!(archived.record.unwrap().status, MemoryStatus::Archived);
    assert_eq!(archived.rev, Some(4));
    let archived_again = engine.govern(MemoryGovernRequest::Archive { id: candidate.id.clone(), reason: "again".into(), expected_rev: None }, ctx("archive-again"), rt("2026-12-23T10:00:16.000Z", &[])).await.unwrap();
    assert_eq!(archived_again.rev, Some(4));

    let other = Actor { principal: Principal { id: "other".into(), kind: PrincipalKind::User }, scopes: vec![ScopeRef { kind: ScopeKind::Project, id: "proj-other".into() }], is_subagent: false, agent_id: None, cwd: None, roles: vec![] };
    let missing = engine.govern(MemoryGovernRequest::Get { id: "no-such-record".into() }, ctx_for(&other, "other-missing"), rt("2026-12-23T10:00:16.000Z", &[])).await.unwrap_err();
    let hidden = engine.govern(MemoryGovernRequest::Get { id: candidate.id.clone() }, ctx_for(&other, "other-hidden"), rt("2026-12-23T10:00:16.000Z", &[])).await.unwrap_err();
    assert_eq!(hidden.code, DomainErrorCode::MemoryNotFound);
    assert_eq!(hidden.code, missing.code);
    assert_eq!(hidden.message, missing.message);
    assert!(!hidden.message.contains(&candidate.id) && !missing.message.contains(&candidate.id));
    let hidden_confirm = engine.govern(MemoryGovernRequest::Confirm { id: candidate.id.clone(), reason: "cross-scope".into(), expected_rev: None }, ctx_for(&other, "other-confirm"), rt("2026-12-23T10:00:16.000Z", &[])).await.unwrap_err();
    assert_eq!(hidden_confirm.code, DomainErrorCode::MemoryNotFound);
    let hidden_audit = engine.govern(MemoryGovernRequest::Get { id: candidate.id.clone() }, ctx("after-hidden"), rt("2026-12-23T10:00:16.000Z", &[])).await.unwrap().audit.unwrap();
    assert_eq!(hidden_audit.len(), 4);

    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn conflicts_are_never_latest_wins_and_authoritative_updates_close_validity() {
    let (dir, engine) = open("conflicts").await;
    engine.ingest(envelope_with(&["pnpm is used for packages."], Some("tool_observation")), ctx("ingest-tool"), rt("2026-12-23T10:00:02.000Z", &["env_tool", "ev_tool"])).await.unwrap();

    engine.ingest(envelope_with(&["I use pnpm for this project."], Some("user_direct")), ctx("ingest-user"), rt("2026-12-23T10:00:03.000Z", &["env_u", "ev_u"])).await.unwrap();
    let first = engine.remember(
        proposal("package manager: pnpm", MemoryKind::Fact, Some("project.package_manager"), true, Some(&["ev_u"]), Some("user_direct"), Some("user_direct")),
        ctx("first-authoritative"), rt("2026-12-23T10:00:04.000Z", &["mem_pnpm", "ev_unused_a"]),
    ).await.unwrap();
    assert_eq!(first.record.clone().unwrap().status, MemoryStatus::Active);
    let first_audit = engine.govern(MemoryGovernRequest::Get { id: "mem_pnpm".into() }, ctx("audit-pnpm"), rt("2026-12-23T10:00:04.000Z", &[])).await.unwrap().audit.unwrap();
    assert_eq!(first_audit[0]["decisionCode"], "auto_activated");

    let second = engine.remember(
        proposal("package manager: npm", MemoryKind::Fact, Some("project.package_manager"), false, Some(&["ev_tool"]), Some("tool_observation"), Some("tool_observation")),
        ctx("second-authoritative"), rt("2026-12-23T10:00:05.000Z", &["mem_npm", "ev_unused_b"]),
    ).await.unwrap();
    assert!(second.code.is_none(), "authoritative update is not an error: {:?}", second.code);
    let npm = second.record.unwrap();
    assert_eq!(npm.id, "mem_npm");
    assert_eq!(npm.status, MemoryStatus::Active);
    assert_eq!(npm.rev, Some(1));
    let second_audit = engine.govern(MemoryGovernRequest::Get { id: "mem_npm".into() }, ctx("audit-npm"), rt("2026-12-23T10:00:05.000Z", &[])).await.unwrap().audit.unwrap();
    assert_eq!(second_audit[0]["decisionCode"], "authoritative_update");
    let old = engine.govern(MemoryGovernRequest::Get { id: "mem_pnpm".into() }, ctx("get-pnpm"), rt("2026-12-23T10:00:05.000Z", &[])).await.unwrap();
    let old_record = old.record.unwrap();
    assert_eq!(old_record.status, MemoryStatus::Active);
    assert_eq!(old_record.valid_to.as_deref(), Some("2026-12-23T10:00:05.000Z"));
    assert!(old_record.flags.expired && old_record.flags.historical && !old_record.actionable);
    assert_eq!(old.rev, Some(2));
    let old_audit = old.audit.unwrap();
    assert_eq!(old_audit.len(), 2);
    assert_eq!(old_audit[1]["decisionCode"], "authoritative_update");
    assert_eq!(old_audit[1]["details"]["updatedBy"], "mem_npm");
    assert_eq!(old_audit[1]["details"]["previousValidTo"], serde_json::Value::Null);
    assert_eq!(old_audit[1]["details"]["closedValidTo"], "2026-12-23T10:00:05.000Z");

    // Direct-user claims carry enough evidence for the low-risk gate, then a same-priority conflict is explicit.
    // Reuse the direct-user evidence already ingested for the user's own statement.
    let direct_first = engine.remember(
        proposal("response style: concise", MemoryKind::Preference, Some("user.response_style"), true, Some(&["ev_u"]), Some("user_direct"), Some("user_direct")),
        ctx("direct-first"), rt("2026-12-23T10:00:06.000Z", &["mem_direct_a", "ev_ua"]),
    ).await.unwrap();
    assert_eq!(direct_first.record.clone().unwrap().status, MemoryStatus::Active);
    let direct_conflict = engine.remember(
        proposal("response style: detailed", MemoryKind::Preference, Some("user.response_style"), true, Some(&["ev_u"]), Some("user_direct"), Some("user_direct")),
        ctx("direct-second"), rt("2026-12-23T10:00:07.000Z", &["mem_direct_b", "ev_ub"]),
    ).await.unwrap();
    assert_eq!(direct_conflict.record.as_ref().unwrap().status, MemoryStatus::Disputed);
    assert_eq!(direct_conflict.code, Some(DomainErrorCode::Conflict));
    assert_eq!(direct_conflict.reason.as_deref(), Some("same_priority_conflict_requires_clarification"));
    let d_audit = engine.govern(MemoryGovernRequest::Get { id: "mem_direct_a".into() }, ctx("ad-a"), rt("2026-12-23T10:00:07.000Z", &[])).await.unwrap().audit.unwrap();
    assert_eq!(d_audit[0]["decisionCode"], "auto_activated");
    assert_eq!(d_audit[0]["details"]["conflict"], serde_json::Value::Null);
    let disputed_audit = engine.govern(MemoryGovernRequest::Get { id: "mem_direct_b".into() }, ctx("audit-style"), rt("2026-12-23T10:00:07.000Z", &[])).await.unwrap().audit.unwrap();
    assert_eq!(disputed_audit[0]["decisionCode"], "conflict_clarification_requested");
    assert_eq!(disputed_audit[0]["details"]["adjudication"]["clarificationRequested"], true);

    let low = engine.remember(
        proposal("response style: verbose", MemoryKind::Preference, Some("user.response_style"), false, Some(&["ev_u"]), None, None),
        ctx("low-trust"), rt("2026-12-23T10:00:08.000Z", &["mem_low", "ev_low"]),
    ).await.unwrap();
    assert_eq!(low.record.as_ref().unwrap().status, MemoryStatus::Disputed);
    assert_eq!(low.code, Some(DomainErrorCode::Conflict));
    assert_eq!(low.reason.as_deref(), Some("low_trust_conflict_disputed"));
    let low_audit = engine.govern(MemoryGovernRequest::Get { id: "mem_low".into() }, ctx("ad-low"), rt("2026-12-23T10:00:08.000Z", &[])).await.unwrap().audit.unwrap();
    assert_eq!(low_audit[0]["decisionCode"], "conflict_disputed");
    assert_eq!(low_audit[0]["details"]["adjudication"]["decision"], "dispute");

    // Confirming the disputed direct-user claim resolves the conflict explicitly and closes the loser's validity.
    let resolved = engine.govern(MemoryGovernRequest::Confirm { id: "mem_direct_b".into(), reason: "the user picked detail".into(), expected_rev: Some(1) }, ctx("resolve"), rt("2026-12-23T10:00:10.000Z", &[])).await.unwrap();
    let winner = resolved.record.unwrap();
    assert_eq!(winner.status, MemoryStatus::Active);
    assert!(winner.flags.user_confirmed);
    assert_eq!(resolved.rev, Some(2));
    let resolved_audit = resolved.audit.unwrap();
    assert_eq!(resolved_audit[1]["decisionCode"], "user_resolved_dispute");
    assert_eq!(resolved_audit[1]["details"]["adjudication"]["winnerId"], "mem_direct_b");
    assert_eq!(resolved_audit[1]["details"]["adjudication"]["loserIds"], serde_json::json!(["mem_direct_a"]));
    let loser = engine.govern(MemoryGovernRequest::Get { id: "mem_direct_a".into() }, ctx("loser"), rt("2026-12-23T10:00:10.000Z", &[])).await.unwrap();
    assert_eq!(loser.record.clone().unwrap().valid_to.as_deref(), Some("2026-12-23T10:00:10.000Z"));
    assert!(loser.record.unwrap().flags.expired);
    let loser_audit = loser.audit.unwrap();
    assert_eq!(loser_audit.last().unwrap()["decisionCode"], "user_resolved_dispute");
    assert_eq!(loser_audit.last().unwrap()["reason"], "user_confirmed_replacement: the user picked detail");
    assert!(loser_audit.last().unwrap()["reason"].as_str().unwrap().contains("the user picked detail"));

    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn correction_supersedes_atomically_and_forget_erases_owned_rows_with_audit() {
    let (dir, engine) = open("correction-forget").await;
    engine.ingest(envelope_with(&["The deploy target is staging.", "Backups run nightly."], Some("user_direct")), ctx("ingest"), rt("2026-12-23T10:00:02.000Z", &["env_1", "ev_1", "ev_2"])).await.unwrap();
    let original = engine.remember(
        MemoryRememberRequest::Candidate { input: RememberInput { content: "The deploy target is staging.".into(), kind: MemoryKind::Fact, scope: scope(), evidence_refs: Some(vec!["ev_1".into()]), predicate: Some("deploy.target".into()), confidence: Some(0.8) } },
        ctx("remember"), rt("2026-12-23T10:00:03.000Z", &["ev_claim", "mem_original"]),
    ).await.unwrap().record.unwrap();
    let confirmed = engine.govern(MemoryGovernRequest::Confirm { id: original.id.clone(), reason: "verified".into(), expected_rev: Some(1) }, ctx("confirm"), rt("2026-12-23T10:00:04.000Z", &[])).await.unwrap();
    assert_eq!(confirmed.rev, Some(2));
    assert_eq!(confirmed.record.unwrap().status, MemoryStatus::Active);

    let no_change = engine.govern(MemoryGovernRequest::Correct { id: original.id.clone(), content: "The deploy target is production.".into(), reason: "stale info".into(), expected_rev: Some(99) }, ctx("correct-stale"), rt("2026-12-23T10:00:05.000Z", &["mem_unused", "ev_unused"])).await.unwrap_err();
    assert_eq!(no_change.code, DomainErrorCode::Conflict);
    let same_content = engine.govern(MemoryGovernRequest::Correct { id: original.id.clone(), content: original.content.clone(), reason: "noop".into(), expected_rev: Some(2) }, ctx("correct-same"), rt("2026-12-23T10:00:05.000Z", &["mem_unused", "ev_unused"])).await.unwrap_err();
    assert_eq!(same_content.code, DomainErrorCode::MemoryInvalidInput);
    let still = engine.govern(MemoryGovernRequest::Get { id: original.id.clone() }, ctx("still"), rt("2026-12-23T10:00:05.000Z", &[])).await.unwrap();
    assert_eq!(still.record.unwrap().status, MemoryStatus::Active);
    assert_eq!(still.rev, Some(2));
    assert_eq!(still.audit.unwrap().len(), 2);

    let corrected = engine.govern(MemoryGovernRequest::Correct { id: original.id.clone(), content: "The deploy target is production.".into(), reason: "stale info".into(), expected_rev: Some(2) }, ctx("correct"), rt("2026-12-23T10:00:06.000Z", &["ev_corrected", "mem_corrected"])).await.unwrap();
    let new_record = corrected.record.unwrap();
    assert_eq!(new_record.id, "mem_corrected");
    assert_eq!(new_record.status, MemoryStatus::Active);
    assert!(new_record.flags.user_confirmed);
    assert_eq!(new_record.rev, Some(1));
    assert_eq!(new_record.content, "The deploy target is production.");
    assert_eq!(new_record.evidence_ids.first().map(String::as_str), Some("ev_corrected"));
    assert!(new_record.evidence_ids.contains(&"ev_claim".to_string()), "prior evidence is linked as prior, not lost");
    let corrected_audit = corrected.audit.unwrap();
    assert_eq!(corrected_audit.len(), 1);
    assert_eq!(corrected_audit[0]["decisionCode"], "user_correction");
    assert_eq!(corrected_audit[0]["details"]["supersedesId"], original.id);
    assert_eq!(corrected_audit[0]["details"]["adjudication"]["decision"], "user_correction");
    assert_eq!(corrected_audit[0]["details"]["adjudication"]["loserIds"], serde_json::json!([original.id]));

    let old = engine.govern(MemoryGovernRequest::Get { id: original.id.clone() }, ctx("old"), rt("2026-12-23T10:00:06.000Z", &[])).await.unwrap();
    let old_record = old.record.unwrap();
    assert_eq!(old_record.status, MemoryStatus::Superseded);
    assert_eq!(old.rev, Some(3));
    assert!(old_record.flags.historical && !old_record.actionable);
    let old_audit = old.audit.unwrap();
    assert_eq!(old_audit.len(), 3);
    assert_eq!(old_audit[2]["decisionCode"], "user_correction");
    assert_eq!(old_audit[2]["details"]["supersededBy"], "mem_corrected");
    let recorrect = engine.govern(MemoryGovernRequest::Correct { id: original.id.clone(), content: "Another value.".into(), reason: "late".into(), expected_rev: Some(3) }, ctx("recorrect"), rt("2026-12-23T10:00:07.000Z", &["mem_x", "ev_x"])).await.unwrap_err();
    assert_eq!(recorrect.code, DomainErrorCode::MemoryInvalidTransition);

    let superseded = engine.govern(MemoryGovernRequest::Supersede { id: "mem_corrected".into(), content: "The deploy target is now canary.".into(), reason: "rollout changed".into(), expected_rev: Some(1) }, ctx("supersede"), rt("2026-12-23T10:00:08.000Z", &["ev_canary", "mem_canary"])).await.unwrap();
    assert_eq!(superseded.record.clone().unwrap().status, MemoryStatus::Active);
    assert_eq!(superseded.record.unwrap().id, "mem_canary");
    let sup_audit = superseded.audit.unwrap();
    assert_eq!(sup_audit[0]["decisionCode"], "user_supersede");
    let middle = engine.govern(MemoryGovernRequest::Get { id: "mem_corrected".into() }, ctx("middle"), rt("2026-12-23T10:00:08.000Z", &[])).await.unwrap();
    assert_eq!(middle.record.unwrap().status, MemoryStatus::Superseded);
    assert_eq!(middle.audit.unwrap().last().unwrap()["decisionCode"], "user_supersede");

    // Stale forget is a conflict with zero side effects.
    let stale_forget = engine.govern(MemoryGovernRequest::Forget { id: "mem_canary".into(), reason: "erase".into(), target: None, expected_rev: Some(8) }, ctx("forget-stale"), rt("2026-12-23T10:00:09.000Z", &[])).await.unwrap_err();
    assert_eq!(stale_forget.code, DomainErrorCode::Conflict);
    assert!(engine.govern(MemoryGovernRequest::Get { id: "mem_canary".into() }, ctx("before-forget"), rt("2026-12-23T10:00:09.000Z", &[])).await.is_ok());

    let forgotten = engine.govern(MemoryGovernRequest::Forget { id: "mem_canary".into(), reason: "user requested erasure".into(), target: None, expected_rev: Some(1) }, ctx("forget"), rt("2026-12-23T10:00:10.000Z", &[])).await.unwrap();
    assert_eq!(forgotten.ok, true);
    assert_eq!(forgotten.deleted, Some(true));
    let forget_audit = forgotten.audit.unwrap();
    assert_eq!(forget_audit[0]["action"], "forget");
    assert_eq!(forget_audit[0]["counts"]["commitments"], 1);
    assert_eq!(forget_audit[0]["counts"]["evidence"], 1, "only evidence unreferenced by surviving chain members is erased");
    let erased = engine.govern(MemoryGovernRequest::Get { id: "mem_canary".into() }, ctx("erased"), rt("2026-12-23T10:00:10.000Z", &[])).await.unwrap_err();
    assert_eq!(erased.code, DomainErrorCode::MemoryNotFound);
    // Evidence erased with the record can no longer be linked by a new candidate.
    let dangling = engine.remember(
        MemoryRememberRequest::Candidate { input: RememberInput { content: "A new claim".into(), kind: MemoryKind::Fact, scope: scope(), evidence_refs: Some(vec!["ev_canary".into()]), predicate: None, confidence: Some(0.5) } },
        ctx("dangling"), rt("2026-12-23T10:00:11.000Z", &["ev_new", "mem_new"]),
    ).await.unwrap_err();
    assert_eq!(dangling.code, DomainErrorCode::MemoryInvalidInput);

    // Forget of an envelope is refused while a commitment still references its evidence, with no partial deletion.
    let blocked = engine.govern(MemoryGovernRequest::Forget { id: "env_1".into(), reason: "erase envelope".into(), target: Some(dsh_copilot_contracts::memory::MemoryForgetTarget::Envelope), expected_rev: None }, ctx("forget-env-blocked"), rt("2026-12-23T10:00:12.000Z", &[])).await;
    let blocked = blocked.unwrap_err();
    assert_eq!(blocked.code, DomainErrorCode::Conflict);
    let survivor = engine.govern(MemoryGovernRequest::Get { id: "mem_original".into() }, ctx("survivor"), rt("2026-12-23T10:00:12.000Z", &[])).await.unwrap();
    assert!(survivor.record.unwrap().evidence_ids.contains(&"ev_1".to_string()), "blocked envelope forget must not remove shared evidence");

    // Erase the remaining chain, then the now-unreferenced envelope can be forgotten too.
    for (id, label) in [("mem_original", "forget-old"), ("mem_corrected", "forget-middle")] {
        let current = engine.govern(MemoryGovernRequest::Get { id: id.into() }, ctx(label), rt("2026-12-23T10:00:13.000Z", &[])).await.unwrap();
        let expected = current.rev.expect("govern reads carry the current revision");
        let result = engine.govern(MemoryGovernRequest::Forget { id: id.into(), reason: "erase chain".into(), target: None, expected_rev: Some(expected) }, ctx(label), rt("2026-12-23T10:00:13.000Z", &[])).await.unwrap();
        assert_eq!(result.deleted, Some(true));
    }
    let env_deleted = engine.govern(MemoryGovernRequest::Forget { id: "env_1".into(), reason: "erase envelope".into(), target: Some(dsh_copilot_contracts::memory::MemoryForgetTarget::Envelope), expected_rev: None }, ctx("forget-env"), rt("2026-12-23T10:00:14.000Z", &[])).await.unwrap();
    assert_eq!(env_deleted.deleted, Some(true));
    assert_eq!(env_deleted.audit.unwrap()[0]["action"], "forgetEnvelope");
    let gone = engine.govern(MemoryGovernRequest::Forget { id: "env_1".into(), reason: "already gone".into(), target: Some(dsh_copilot_contracts::memory::MemoryForgetTarget::Envelope), expected_rev: None }, ctx("forget-env-again"), rt("2026-12-23T10:00:15.000Z", &[])).await.unwrap_err();
    assert_eq!(gone.code, DomainErrorCode::MemoryNotFound);

    // Audit rows are contentless: the public deletion-audit projection carries counters, not deleted text.
    let audit = engine.policy(
        MemoryPolicyRequest::AuditDeletion { limit: Some(10) },
        ctx("audit-deletion"), rt("2026-12-23T10:00:15.500Z", &[]),
    ).await.unwrap();
    let entries = audit.audit.clone().unwrap_or_default();
    assert!(!entries.is_empty(), "deletions are audited");
    assert!(entries.iter().all(|entry| entry.get("counts").is_some()), "audit entries expose counters");
    let text = serde_json::to_string(&entries).unwrap();
    assert!(!text.contains("The deploy target") && !text.contains("Backups run nightly"), "audit rows never copy deleted content");
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_audit_write_rolls_back_status_update_and_allows_clean_retry() {
    let (dir, engine) = open("rollback").await;
    engine.ingest(envelope_with(&["Atomicity matters."], None), ctx("ingest"), rt("2026-12-23T10:00:02.000Z", &["env_r", "ev_r"])).await.unwrap();
    let candidate = engine.remember(
        MemoryRememberRequest::Candidate { input: RememberInput { content: "Atomic write.".into(), kind: MemoryKind::Fact, scope: scope(), evidence_refs: Some(vec!["ev_r".into()]), predicate: None, confidence: Some(0.7) } },
        ctx("remember"), rt("2026-12-23T10:00:03.000Z", &["ev_c", "mem_r"]),
    ).await.unwrap().record.unwrap();
    {
        let raw = Connection::open(dir.join("memory.sqlite")).unwrap();
        raw.execute_batch("CREATE TRIGGER fail_audit BEFORE INSERT ON commitment_revisions BEGIN SELECT RAISE(ABORT, 'injected_a_secret_must_not_leak'); END;").unwrap();
    }
    let failed = engine.govern(MemoryGovernRequest::Confirm { id: candidate.id.clone(), reason: "would confirm".into(), expected_rev: Some(1) }, ctx("confirm-fail"), rt("2026-12-23T10:00:04.000Z", &[])).await.unwrap_err();
    assert_eq!(failed.code, DomainErrorCode::MemoryLedgerWriteFailed);
    assert!(!failed.message.contains("injected_a_secret"));
    {
        let raw = Connection::open(dir.join("memory.sqlite")).unwrap();
        raw.execute_batch("DROP TRIGGER fail_audit;").unwrap();
    }
    let after = engine.govern(MemoryGovernRequest::Get { id: candidate.id.clone() }, ctx("get-after-fail"), rt("2026-12-23T10:00:05.000Z", &[])).await.unwrap();
    assert_eq!(after.record.unwrap().status, MemoryStatus::Candidate);
    assert_eq!(after.rev, Some(1));
    assert_eq!(after.audit.unwrap().len(), 1);
    let retry = engine.govern(MemoryGovernRequest::Confirm { id: candidate.id.clone(), reason: "clean retry".into(), expected_rev: Some(1) }, ctx("confirm-retry"), rt("2026-12-23T10:00:06.000Z", &[])).await.unwrap();
    assert_eq!(retry.record.unwrap().status, MemoryStatus::Active);
    assert_eq!(retry.rev, Some(2));
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn envelope_projection_staleness_and_scope_filters_are_first_reason_wins() {
    let (dir, engine) = open("envelopes").await;
    engine.ingest(envelope_with(&["First block.", "Second block."], None), ctx("ingest"), rt("2026-12-23T10:00:02.000Z", &["env_1", "ev_1", "ev_2"])).await.unwrap();
    let got = engine.govern(MemoryGovernRequest::GetEnvelope { id: "env_1".into() }, ctx("get-env"), rt("2026-12-23T10:00:02.000Z", &[])).await.unwrap();
    let envelope = &got.data.as_ref().unwrap()["envelope"];
    assert_eq!(envelope["id"], "env_1");
    assert_eq!(envelope["schemaVersion"], 1);
    assert_eq!(envelope["sourceKind"], "session_log");
    assert_eq!(envelope["sourceTrust"], "session_log");
    assert_eq!(envelope["stale"], false);
    assert_eq!(envelope["scope"], serde_json::json!({"kind":"project","id":"proj-alpha"}));
    assert_eq!(envelope["blocks"].as_array().unwrap().len(), 2);
    assert_eq!(envelope["blocks"][0]["evidenceId"], "ev_1");
    assert_eq!(envelope["blocks"][1]["content"], "Second block.");

    let other = Actor { principal: Principal { id: "other".into(), kind: PrincipalKind::User }, scopes: vec![ScopeRef { kind: ScopeKind::Project, id: "proj-other".into() }], is_subagent: false, agent_id: None, cwd: None, roles: vec![] };
    let hidden = engine.govern(MemoryGovernRequest::GetEnvelope { id: "env_1".into() }, ctx_for(&other, "hidden-env"), rt("2026-12-23T10:00:02.000Z", &[])).await.unwrap_err();
    let missing = engine.govern(MemoryGovernRequest::GetEnvelope { id: "env_missing".into() }, ctx_for(&other, "missing-env"), rt("2026-12-23T10:00:02.000Z", &[])).await.unwrap_err();
    assert_eq!(hidden.code, DomainErrorCode::MemoryNotFound);
    assert_eq!(hidden.message, missing.message);
    let hidden_stale = engine.govern(MemoryGovernRequest::MarkEnvelopeStale { id: "env_1".into(), reason: "forged".into() }, ctx_for(&other, "hidden-stale"), rt("2026-12-23T10:00:02.000Z", &[])).await.unwrap_err();
    assert_eq!(hidden_stale.code, DomainErrorCode::MemoryNotFound);

    let listed = engine.govern(MemoryGovernRequest::ListEnvelopes { scopes: Some(vec![scope()]), source_kind: Some("session_log".into()), source_id: Some("session-alpha:turn:1".into()), limit: Some(10) }, ctx("list-env"), rt("2026-12-23T10:00:02.000Z", &[])).await.unwrap();
    assert_eq!(listed.data.as_ref().unwrap()["total"], 1);
    assert_eq!(listed.data.as_ref().unwrap()["envelopes"][0]["id"], "env_1");
    let forbidden = engine.govern(MemoryGovernRequest::ListEnvelopes { scopes: Some(vec![ScopeRef { kind: ScopeKind::Project, id: "proj-other".into() }]), source_kind: None, source_id: None, limit: None }, ctx("list-forbidden"), rt("2026-12-23T10:00:02.000Z", &[])).await.unwrap_err();
    assert_eq!(forbidden.code, DomainErrorCode::Forbidden);

    let secret = engine.govern(MemoryGovernRequest::MarkEnvelopeStale { id: "env_1".into(), reason: "token=abcdef123456789".into() }, ctx("stale-secret"), rt("2026-12-23T10:00:03.000Z", &[])).await.unwrap_err();
    assert_eq!(secret.code, DomainErrorCode::MemoryContentBlocked);
    let marked = engine.govern(MemoryGovernRequest::MarkEnvelopeStale { id: "env_1".into(), reason: "source updated".into() }, ctx("stale"), rt("2026-12-23T10:00:03.000Z", &[])).await.unwrap();
    assert_eq!(marked.data.as_ref().unwrap()["envelope"]["stale"], true);
    assert_eq!(marked.data.as_ref().unwrap()["envelope"]["staleReason"], "source updated");
    let again = engine.govern(MemoryGovernRequest::MarkEnvelopeStale { id: "env_1".into(), reason: "second reason".into() }, ctx("stale-again"), rt("2026-12-23T10:00:04.000Z", &[])).await.unwrap();
    assert_eq!(again.data.as_ref().unwrap()["envelope"]["staleReason"], "source updated", "the first stale reason is preserved");
    assert_eq!(again.data.as_ref().unwrap()["envelope"]["blocks"].as_array().unwrap().len(), 2, "marking stale never rewrites evidence or blocks");

    let new_snapshot = engine.ingest(envelope_with(&["First block.", "Second block."], None), ctx("ingest-again"), rt("2026-12-23T10:00:05.000Z", &["env_2", "ev_3", "ev_4"])).await.unwrap();
    assert_eq!(new_snapshot.reused, false);
    assert_eq!(new_snapshot.envelope_id.as_deref(), Some("env_2"));
    let after = engine.govern(MemoryGovernRequest::ListEnvelopes { scopes: None, source_kind: None, source_id: None, limit: None }, ctx("list-after"), rt("2026-12-23T10:00:05.000Z", &[])).await.unwrap();
    assert_eq!(after.data.as_ref().unwrap()["total"], 2);
    assert_eq!(after.data.as_ref().unwrap()["envelopes"][0]["id"], "env_2");
    assert_eq!(after.data.as_ref().unwrap()["envelopes"][0]["previousEnvelopeId"], "env_1");
    assert_eq!(after.data.as_ref().unwrap()["envelopes"][0]["stale"], false);

    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}
