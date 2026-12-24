//! Round-2 review regression tests (Spec #67):
//! - F-04: a team scope inside Actor.scopes never bypasses live MemorySpace membership/role.
//! - F-03: decision / credit / evaluation / verification use the live team ACL for reads and writes
//!   and revocation is immediate.
//! - F-08: decision ordinal answers must be integer levels, fallbackUsed is honest, scopeKeys rejected.

use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{
    MemoryPolicyRequest, MemorySpaceCreateInput, MemorySpaceMemberGrantInput, MemorySpaceMemberTarget,
    MemorySpacePrincipalType, MemorySpaceRole, MemorySpaceType,
};
use dsh_copilot_contracts::memory_credit::*;
use dsh_copilot_contracts::memory_decision::*;
use dsh_copilot_contracts::memory_evaluation::*;
use dsh_copilot_contracts::memory_verification::*;
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};
use serde_json::json;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

const T0: &str = "2026-12-24T08:00:00.000Z";

fn tmp(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-review2-{label}-{}-{nonce}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn owner_console() -> Actor {
    Actor {
        principal: Principal { id: "owner-console".into(), kind: PrincipalKind::OwnerConsole },
        scopes: vec![ScopeRef { kind: ScopeKind::User, id: "owner".into() }],
        is_subagent: false, agent_id: None, cwd: None,
        roles: vec!["owner-console".into()],
    }
}

fn user(id: &str) -> Actor {
    Actor {
        principal: Principal { id: id.into(), kind: PrincipalKind::User },
        scopes: vec![ScopeRef { kind: ScopeKind::User, id: id.into() }],
        is_subagent: false, agent_id: None, cwd: None,
        roles: vec!["user".into()],
    }
}

fn user_with_scopes(id: &str, extra: Vec<ScopeRef>) -> Actor {
    let mut actor = user(id);
    actor.scopes.extend(extra);
    actor
}

fn ctx_for(actor: &Actor, request_id: &str) -> CallCtx {
    CallCtx { actor: actor.clone(), purpose: CallPurpose::Tool, request_id: request_id.into(), deadline: None, signal: None }
}
fn rt(now: &str, ids: &[&str]) -> CallRuntime {
    CallRuntime { now: Some(now.into()), ids: Some(ids.iter().map(|id| id.to_string()).collect()), ..Default::default() }
}
fn team(id: &str) -> ScopeRef { ScopeRef { kind: ScopeKind::Team, id: id.into() } }
fn task(id: &str) -> ScopeRef { ScopeRef { kind: ScopeKind::Task, id: id.into() } }

async fn open(label: &str) -> (PathBuf, MemoryEngine) {
    let dir = tmp(label);
    let engine = MemoryEngine::open(dir.join("memory.sqlite"), OpenOptions { busy_timeout_ms: Some(500), readers: Some(2), ..Default::default() }).await.unwrap();
    (dir, engine)
}

async fn create_space(engine: &MemoryEngine, id: &str) {
    let created = engine.policy(
        MemoryPolicyRequest::SpaceCreate { input: MemorySpaceCreateInput { id: Some(id.into()), name: "Team Alpha".into(), r#type: Some(MemorySpaceType::Team), owner_id: None } },
        ctx_for(&owner_console(), "create-space"),
        rt(T0, &["space_unused", "spmem_owner", "spaud_1"]),
    ).await.unwrap();
    assert_eq!(created.space.unwrap().id, id);
}

async fn grant(engine: &MemoryEngine, space: &str, principal_id: &str, role: MemorySpaceRole, ids: &[&str]) {
    engine.policy(
        MemoryPolicyRequest::SpaceGrant { space_id: space.into(), input: MemorySpaceMemberGrantInput { principal_type: MemorySpacePrincipalType::User, principal_id: principal_id.into(), role } },
        ctx_for(&owner_console(), "grant"),
        rt(T0, ids),
    ).await.unwrap();
}

async fn revoke(engine: &MemoryEngine, space: &str, principal_id: &str, ids: &[&str]) {
    engine.policy(
        MemoryPolicyRequest::SpaceRevoke { space_id: space.into(), target: MemorySpaceMemberTarget { principal_type: MemorySpacePrincipalType::User, principal_id: principal_id.into() } },
        ctx_for(&owner_console(), "revoke"),
        rt(T0, ids),
    ).await.unwrap();
}

fn decision_input(scope: ScopeRef) -> DecisionInput {
    serde_json::from_value(json!({
        "questionKey": "team-question",
        "type": "noul",
        "state": { "task": "team-decision" },
        "scope": scope,
        "model": "m1"
    })).unwrap()
}

fn receipt_input(scope: ScopeRef) -> RecallReceiptInput {
    serde_json::from_value(json!({
        "surface": "memory_search",
        "injected": [{ "logicalId": "mem-team-1", "versionId": "mem-team-1@r1", "recordKind": "fact", "rank": 1 }],
        "renderedChars": 12,
        "scope": scope
    })).unwrap()
}

fn team_goal_input(space: &str, task_id: &str) -> GoalSpecInput {
    serde_json::from_value(json!({
        "taskId": task_id,
        "scope": team(space),
        "statement": "Team-scoped goal",
        "criteria": [{ "id": "c1", "weight": 1.0, "kind": "test_pass", "check": "cargo test", "required": true }],
        "goalAuthority": "user_explicit"
    })).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn actor_scopes_team_entry_never_bypasses_live_membership_or_role() {
    let (_dir, engine) = open("forged-team-scope").await;
    create_space(&engine, "team_alpha").await;
    // A real reader member exists, but the forged actor below is not that member.
    grant(&engine, "team_alpha", "reader", MemorySpaceRole::Reader, &["spmem_reader", "spaud_2"]).await;

    // The actor carries team_alpha in Actor.scopes. That used to be enough to read and write it.
    let forged = user_with_scopes("forged", vec![team("team_alpha")]);

    let denied_decision = engine.decision(
        MemoryDecisionRequest::Judge { input: decision_input(team("team_alpha")) },
        ctx_for(&forged, "forged-decision"),
        rt(T0, &["decision_forged"]),
    ).await.unwrap_err();
    assert_eq!(denied_decision.code, DomainErrorCode::Forbidden, "a forged team scope cannot write a decision in that team");

    let root = tmp("team-root");
    let denied_root = engine.verification(
        MemoryVerificationRequest::RegisterScopeRoot { input: VerificationScopeRootInput { scope: team("team_alpha"), root_dir: root.to_string_lossy().to_string() } },
        ctx_for(&forged, "forged-root"),
        rt(T0, &[]),
    ).await.unwrap_err();
    assert_eq!(denied_root.code, DomainErrorCode::Forbidden, "a forged team scope cannot register a verification root");

    // Even an existing team root is invisible to the forged actor (read path).
    engine.verification(
        MemoryVerificationRequest::RegisterScopeRoot { input: VerificationScopeRootInput { scope: team("team_alpha"), root_dir: root.to_string_lossy().to_string() } },
        ctx_for(&owner_console(), "owner-root"),
        rt(T0, &[]),
    ).await.unwrap();
    let forged_roots = engine.verification(MemoryVerificationRequest::ListScopeRoots, ctx_for(&forged, "forged-list"), rt(T0, &[])).await.unwrap().scope_roots.unwrap();
    assert!(forged_roots.iter().all(|entry| entry.scope != team("team_alpha")), "forged team scope does not grant reads");

    // The genuine reader sees the root but still cannot write it; the genuine writer can.
    let reader = user("reader");
    let reader_roots = engine.verification(MemoryVerificationRequest::ListScopeRoots, ctx_for(&reader, "reader-list"), rt(T0, &[])).await.unwrap().scope_roots.unwrap();
    assert!(reader_roots.iter().any(|entry| entry.scope == team("team_alpha")), "live reader membership grants read");
    let reader_write = engine.verification(
        MemoryVerificationRequest::RegisterScopeRoot { input: VerificationScopeRootInput { scope: team("team_alpha"), root_dir: root.to_string_lossy().to_string() } },
        ctx_for(&reader, "reader-write"),
        rt(T0, &[]),
    ).await.unwrap_err();
    assert_eq!(reader_write.code, DomainErrorCode::Forbidden, "reader cannot write despite live membership");

    grant(&engine, "team_alpha", "writer", MemorySpaceRole::Writer, &["spmem_writer", "spaud_3"]).await;
    let writer = user("writer");
    let root2 = tmp("team-root-2");
    let written = engine.verification(
        MemoryVerificationRequest::RegisterScopeRoot { input: VerificationScopeRootInput { scope: team("team_alpha"), root_dir: root2.to_string_lossy().to_string() } },
        ctx_for(&writer, "writer-root"),
        rt(T0, &[]),
    ).await.unwrap().scope_root.unwrap();
    assert_eq!(written.scope, team("team_alpha"));

    // Revocation is immediate for both reads and writes.
    revoke(&engine, "team_alpha", "reader", &["spaud_revoke_reader"]).await;
    let reader_after = engine.verification(MemoryVerificationRequest::ListScopeRoots, ctx_for(&reader, "reader-after"), rt(T0, &[])).await.unwrap().scope_roots.unwrap();
    assert!(reader_after.iter().all(|entry| entry.scope != team("team_alpha")), "revoked reader loses the team root");
    let reader_after_write = engine.verification(
        MemoryVerificationRequest::RegisterScopeRoot { input: VerificationScopeRootInput { scope: team("team_alpha"), root_dir: root.to_string_lossy().to_string() } },
        ctx_for(&reader, "reader-after-write"),
        rt(T0, &[]),
    ).await.unwrap_err();
    assert_eq!(reader_after_write.code, DomainErrorCode::Forbidden);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_team_acl_covers_decision_credit_evaluation_and_verification() {
    let (_dir, engine) = open("live-team-domains").await;
    create_space(&engine, "team_alpha").await;
    grant(&engine, "team_alpha", "writer-d", MemorySpaceRole::Writer, &["spmem_wd", "spaud_wd"]).await;
    grant(&engine, "team_alpha", "reader-d", MemorySpaceRole::Reader, &["spmem_rd", "spaud_rd"]).await;
    grant(&engine, "team_alpha", "writer-c", MemorySpaceRole::Writer, &["spmem_wc", "spaud_wc"]).await;
    grant(&engine, "team_alpha", "reader-c", MemorySpaceRole::Reader, &["spmem_rc", "spaud_rc"]).await;
    grant(&engine, "team_alpha", "writer-e", MemorySpaceRole::Writer, &["spmem_we", "spaud_we"]).await;
    grant(&engine, "team_alpha", "reader-e", MemorySpaceRole::Reader, &["spmem_re", "spaud_re"]).await;

    let writer_d = user("writer-d");
    let reader_d = user("reader-d");
    let stranger = user("stranger");

    // --- Decision: judge (write) then read runs; revoke takes effect immediately. ---
    let judged = engine.decision(
        MemoryDecisionRequest::Judge { input: decision_input(team("team_alpha")) },
        ctx_for(&writer_d, "team-judge"),
        rt(T0, &["decision_team_1"]),
    ).await.unwrap();
    assert_eq!(judged.result.as_ref().unwrap().run.scope, team("team_alpha"));
    let reader_runs = engine.decision(MemoryDecisionRequest::ListRuns { filter: DecisionRunFilter::default() }, ctx_for(&reader_d, "team-list"), rt(T0, &[])).await.unwrap().runs.unwrap();
    assert!(reader_runs.iter().any(|run| run.id == "decision_team_1"), "live team reader sees the team decision run");
    let stranger_runs = engine.decision(MemoryDecisionRequest::ListRuns { filter: DecisionRunFilter::default() }, ctx_for(&stranger, "stranger-list"), rt(T0, &[])).await.unwrap().runs.unwrap();
    assert!(stranger_runs.is_empty(), "non-member sees no decision run");
    let reader_judge = engine.decision(
        MemoryDecisionRequest::Judge { input: decision_input(team("team_alpha")) },
        ctx_for(&reader_d, "reader-judge"),
        rt(T0, &["decision_reader_denied"]),
    ).await.unwrap_err();
    assert_eq!(reader_judge.code, DomainErrorCode::Forbidden, "a live team reader cannot judge (writer+)");
    revoke(&engine, "team_alpha", "reader-d", &["spaud_rd_revoke"]).await;
    let after_revoke = engine.decision(MemoryDecisionRequest::ListRuns { filter: DecisionRunFilter::default() }, ctx_for(&reader_d, "reader-after"), rt(T0, &[])).await.unwrap().runs.unwrap();
    assert!(after_revoke.is_empty(), "revoked reader loses decision runs immediately");

    // --- Credit: record a receipt in the team scope, then read it as a member. ---
    let writer_c = user("writer-c");
    let reader_c = user("reader-c");
    let recorded = engine.credit(
        MemoryCreditRequest::RecordReceipt { input: receipt_input(team("team_alpha")) },
        ctx_for(&writer_c, "team-receipt"),
        rt(T0, &["receipt_team_1"]),
    ).await.unwrap();
    assert_eq!(recorded.receipt.as_ref().unwrap().scope, team("team_alpha"));
    let visible = engine.credit(MemoryCreditRequest::GetReceipt { recall_event_id: "receipt_team_1".into() }, ctx_for(&reader_c, "reader-receipt"), rt(T0, &[])).await.unwrap();
    assert!(visible.receipt_view.is_some(), "live team reader can read the receipt view");
    let hidden = engine.credit(MemoryCreditRequest::GetReceipt { recall_event_id: "receipt_team_1".into() }, ctx_for(&stranger, "stranger-receipt"), rt(T0, &[])).await.unwrap();
    assert!(hidden.receipt_view.is_none(), "non-member cannot read the team receipt");
    // S-R4-05: a receipt records an exposure the reader actually observed, so read ACL suffices.
    let reader_write = engine.credit(
        MemoryCreditRequest::RecordReceipt { input: receipt_input(team("team_alpha")) },
        ctx_for(&reader_c, "reader-receipt-write"),
        rt(T0, &["receipt_reader_allowed"]),
    ).await.unwrap();
    assert!(reader_write.receipt.is_some(), "a live team reader can record an exposure receipt for what it reads");
    revoke(&engine, "team_alpha", "reader-c", &["spaud_rc_revoke"]).await;
    let hidden_after = engine.credit(MemoryCreditRequest::GetReceipt { recall_event_id: "receipt_team_1".into() }, ctx_for(&reader_c, "reader-receipt-after"), rt(T0, &[])).await.unwrap();
    assert!(hidden_after.receipt_view.is_none(), "revoked reader loses credit visibility immediately");

    // --- Evaluation: a team writer creates a team-scoped goal; a team reader can read it. ---
    let mut writer_e = user("writer-e");
    writer_e.scopes.push(task("task-team-1"));
    let created = engine.evaluation(
        MemoryEvaluationRequest::CreateGoalSpec { input: team_goal_input("team_alpha", "task-team-1") },
        ctx_for(&writer_e, "team-goal"),
        rt(T0, &["goal_team_1"]),
    ).await.unwrap().goal_spec.unwrap();
    assert_eq!(created.scope, team("team_alpha"));
    let reader_e = user("reader-e");
    let read_goal = engine.evaluation(MemoryEvaluationRequest::GetGoalSpec { id: "goal_team_1".into() }, ctx_for(&reader_e, "reader-goal"), rt(T0, &[])).await.unwrap().goal_spec.unwrap();
    assert_eq!(read_goal.id, "goal_team_1", "live team reader can read the team-scoped goal");
    let listed = engine.evaluation(MemoryEvaluationRequest::ListGoalSpecs { task_id: None }, ctx_for(&reader_e, "reader-goals"), rt(T0, &[])).await.unwrap().goal_specs.unwrap();
    assert!(listed.iter().any(|goal| goal.id == "goal_team_1"), "live team reader lists the team-scoped goal");
    let stranger_goal = engine.evaluation(MemoryEvaluationRequest::GetGoalSpec { id: "goal_team_1".into() }, ctx_for(&stranger, "stranger-goal"), rt(T0, &[])).await.unwrap_err();
    assert_eq!(stranger_goal.code, DomainErrorCode::MemoryNotFound, "non-member cannot read the team goal");
    let reader_create = engine.evaluation(
        MemoryEvaluationRequest::CreateGoalSpec { input: team_goal_input("team_alpha", "task-team-1") },
        ctx_for(&reader_e, "reader-goal-write"),
        rt(T0, &["goal_reader_denied"]),
    ).await.unwrap_err();
    assert_eq!(reader_create.code, DomainErrorCode::Forbidden, "a live team reader cannot write goal specs");
    revoke(&engine, "team_alpha", "reader-e", &["spaud_re_revoke"]).await;
    let gone = engine.evaluation(MemoryEvaluationRequest::GetGoalSpec { id: "goal_team_1".into() }, ctx_for(&reader_e, "reader-goal-after"), rt(T0, &[])).await.unwrap_err();
    assert_eq!(gone.code, DomainErrorCode::MemoryNotFound, "revoked reader loses the team goal immediately");
    revoke(&engine, "team_alpha", "writer-e", &["spaud_we_revoke"]).await;
    let writer_revoked = engine.evaluation(
        MemoryEvaluationRequest::CreateGoalSpec { input: team_goal_input("team_alpha", "task-team-1") },
        ctx_for(&writer_e, "writer-goal-revoked"),
        rt(T0, &["goal_writer_denied"]),
    ).await.unwrap_err();
    assert_eq!(writer_revoked.code, DomainErrorCode::Forbidden, "revoked writer can no longer write a team-scoped goal");

    // --- Verification team read/write/revoke is covered in the forged-scope test above. ---
}

struct FixedModel(DecisionModelResult);
impl MemoryDecisionModel for FixedModel {
    async fn judge(&self, _request: DecisionModelRequest, _ctx: CallCtx) -> Result<DecisionModelResult, DomainErrorInfo> { Ok(self.0.clone()) }
}
struct FailingDecisionModel;
impl MemoryDecisionModel for FailingDecisionModel {
    async fn judge(&self, _request: DecisionModelRequest, _ctx: CallCtx) -> Result<DecisionModelResult, DomainErrorInfo> {
        Err(DomainErrorInfo { code: DomainErrorCode::HostPortFailed, message: "model unavailable".into(), retryable: true, details: None })
    }
}

fn ordinal_input() -> DecisionInput {
    serde_json::from_value(json!({
        "questionKey": "ordinal-q",
        "type": "score",
        "state": { "task": "ordinal" },
        "criteria": ["low", "mid", "high"],
        "scale": "ordinal",
        "model": "m1",
        "scope": { "kind": "user", "id": "owner" }
    })).unwrap()
}

fn ordinal_model(score: f64) -> DecisionModelResult {
    let mut answers = BTreeMap::new();
    answers.insert("ordinal-q".to_string(), DecisionPrediction {
        question_type: DecisionQuestionType::Score,
        score: Some(score),
        ..DecisionPrediction::empty(DecisionQuestionType::Score, false, false)
    });
    DecisionModelResult { answers, usage: DecisionTokenUsage::default(), model: "m1".into(), provider: "fake".into(), latency_ms: 5, trace_id: None }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn decision_ordinal_answers_are_integer_levels_and_failure_metadata_is_honest() {
    let dir = tmp("decision-f08");
    let engine = MemoryEngine::open(dir.join("memory.sqlite"), OpenOptions { busy_timeout_ms: Some(500), readers: Some(2), ..Default::default() }).await.unwrap();
    let actor = Actor {
        principal: Principal { id: "owner".into(), kind: PrincipalKind::Owner },
        scopes: vec![ScopeRef { kind: ScopeKind::User, id: "owner".into() }],
        is_subagent: false, agent_id: None, cwd: None, roles: vec!["owner".into()],
    };
    let ctx = ctx_for(&actor, "f08");
    // The runtime decision cache is enabled by default; this test must exercise each model answer,
    // including invalid ones, with the same question key, so turn the cache off first.
    let mut policy_ctx = ctx.clone(); policy_ctx.actor.roles = vec!["owner-console".into()];
    engine.decision(MemoryDecisionRequest::SetRuntimePolicy { policy: DecisionRuntimePolicy { cache_enabled: false, ..Default::default() } }, policy_ctx, rt(T0, &[])).await.unwrap();

    // A fractional ordinal level index is rejected as an invalid model response (honest failure run).
    let fractional = engine.decision_with_models(MemoryDecisionRequest::Judge { input: ordinal_input() }, ctx.clone(), rt(T0, &["decision_frac"]), None, &FixedModel(ordinal_model(1.5))).await.unwrap().result.unwrap();
    assert_eq!(fractional.run.outcome, DecisionRunOutcome::Failure, "score 1.5 is not a valid ordinal level");
    assert_eq!(fractional.run.error_code.as_deref(), Some("decision-invalid-response"));
    assert!(!fractional.run.fallback_used, "no fallback answer was supplied, so fallbackUsed must be false");

    // An integer level index inside the closed labels is accepted and scored.
    let valid = engine.decision_with_models(MemoryDecisionRequest::Judge { input: ordinal_input() }, ctx.clone(), rt(T0, &["decision_valid"]), None, &FixedModel(ordinal_model(1.0))).await.unwrap().result.unwrap();
    assert_eq!(valid.run.outcome, DecisionRunOutcome::Success);
    assert_eq!(valid.run.score, Some(1.0));
    assert!(valid.run.raw.as_ref().and_then(|prediction| prediction.distribution.as_ref()).is_some(), "the ordinal one-hot distribution is derived from the integer level");

    // An out-of-range integer is rejected too.
    let out_of_range = engine.decision_with_models(MemoryDecisionRequest::Judge { input: ordinal_input() }, ctx.clone(), rt(T0, &["decision_oor"]), None, &FixedModel(ordinal_model(3.0))).await.unwrap().result.unwrap();
    assert_eq!(out_of_range.run.outcome, DecisionRunOutcome::Failure);
    assert_eq!(out_of_range.run.error_code.as_deref(), Some("decision-invalid-response"));

    // Provider failure without a fallback is recorded as abstain, but fallback_used stays false.
    let unavailable = engine.decision_with_models(MemoryDecisionRequest::Judge { input: ordinal_input() }, ctx.clone(), rt(T0, &["decision_unavailable"]), None, &FailingDecisionModel).await.unwrap().result.unwrap();
    assert_eq!(unavailable.run.outcome, DecisionRunOutcome::Skipped);
    assert_eq!(unavailable.run.error_code.as_deref(), Some("decision-provider-unavailable"));
    assert!(!unavailable.run.fallback_used, "provider-unavailable without a fallback must not claim fallbackUsed");

    // scopeKeys is not interpreted: a non-empty value is rejected instead of being silently ignored.
    let mut with_keys = ordinal_input();
    with_keys.scope_keys = Some(vec!["project:proj-alpha".into()]);
    let rejected = engine.decision(MemoryDecisionRequest::Judge { input: with_keys }, ctx, rt(T0, &["decision_scope_keys"])).await.unwrap_err();
    assert_eq!(rejected.code, DomainErrorCode::Unsupported);
}
