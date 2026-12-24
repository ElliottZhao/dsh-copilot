//! Contract tests for the Rust-owned promotion policy, autonomy budget and clarification gate.
//! Every assertion goes through the public MemoryEngine use case; no private SQL is read here.
use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::memory::{
    MemoryEnvelopeBlockInput, MemoryEnvelopeInput, MemoryGovernRequest, MemoryIngestRequest, MemoryKind,
    MemoryRecallRequest, MemoryRememberRequest, MemoryStatus, RememberInput,
};
use dsh_copilot_contracts::memory_promotion::*;
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

const T0: &str = "2026-12-24T01:00:00.000Z";
const T05: &str = "2026-12-24T01:00:00.500Z";
const T1: &str = "2026-12-24T01:00:01.000Z";
const T2: &str = "2026-12-24T01:00:02.000Z";
const T3: &str = "2026-12-24T01:00:03.000Z";
const T4: &str = "2026-12-24T01:00:04.000Z";
const T5: &str = "2026-12-24T01:00:05.000Z";
const T6: &str = "2026-12-24T01:00:06.000Z";

fn tmp(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-promotion-{label}-{}-{nonce}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn owner_with(roles: Vec<&str>) -> Actor {
    Actor {
        principal: Principal { id: "owner".into(), kind: PrincipalKind::Owner },
        scopes: vec![
            ScopeRef { kind: ScopeKind::User, id: "owner".into() },
            ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() },
            ScopeRef { kind: ScopeKind::Session, id: "sess-alpha".into() },
            ScopeRef { kind: ScopeKind::Task, id: "task-alpha".into() },
        ],
        is_subagent: false, agent_id: None, cwd: None,
        roles: roles.into_iter().map(str::to_string).collect(),
    }
}
fn owner() -> Actor { owner_with(vec!["owner"]) }
fn console_actor() -> Actor { owner_with(vec!["owner-console"]) }
fn foreign_actor() -> Actor {
    Actor {
        principal: Principal { id: "other".into(), kind: PrincipalKind::User },
        scopes: vec![ScopeRef { kind: ScopeKind::Project, id: "proj-beta".into() }],
        is_subagent: false, agent_id: None, cwd: None, roles: vec!["user".into()],
    }
}
fn ctx_for(actor: &Actor, request_id: &str) -> CallCtx {
    CallCtx { actor: actor.clone(), purpose: CallPurpose::Tool, request_id: request_id.into(), deadline: None, signal: None }
}
fn ctx(request_id: &str) -> CallCtx { ctx_for(&owner(), request_id) }
fn rt(now: &str, ids: &[&str]) -> CallRuntime {
    CallRuntime { now: Some(now.into()), ids: Some(ids.iter().map(|id| id.to_string()).collect()), ..Default::default() }
}
fn project() -> ScopeRef { ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() } }

async fn open(label: &str) -> (PathBuf, MemoryEngine) {
    let dir = tmp(label);
    let engine = MemoryEngine::open(dir.join("memory.sqlite"), OpenOptions { busy_timeout_ms: Some(500), readers: Some(2), ..Default::default() }).await.unwrap();
    (dir, engine)
}

async fn seed_candidate(engine: &MemoryEngine, label: &str) -> String {
    let env_id = format!("env_{label}");
    let ev_id = format!("ev_{label}");
    let ingest = MemoryIngestRequest::Envelope { envelope: MemoryEnvelopeInput {
        source_kind: "session_log".into(),
        source_id: format!("session-alpha:turn:{label}"),
        source_locator: format!("session://session-alpha/events/{label}"),
        source_hash: None,
        recorded_at: Some(T0.into()),
        occurred_at: Some(T0.into()),
        sensitivity: None,
        source_trust: Some("user_direct".into()),
        scope: Some(project()),
        blocks: vec![MemoryEnvelopeBlockInput { ordinal: 0, content: format!("promotion ladder claim {label}"), locator: Some("message:0".into()), occurred_at: None, media_ref: None }],
    } };
    let ingested = engine.ingest(ingest, ctx("ingest"), rt(T0, &[&env_id, &ev_id])).await.unwrap();
    let candidate_evidence = format!("evcand_{label}");
    let record_id = format!("mem_{label}");
    let remembered = engine.remember(MemoryRememberRequest::Candidate { input: RememberInput {
        content: format!("promotion ladder claim {label}"), kind: MemoryKind::Fact, scope: project(),
        evidence_refs: Some(vec![ingested.evidence_ids[0].clone()]), predicate: None, confidence: Some(0.9),
    } }, ctx("remember"), rt(T0, &[&candidate_evidence, &record_id])).await.unwrap();
    assert!(remembered.accepted);
    remembered.record.unwrap().id
}

fn evidence_input(version: &str, kind: PromotionEvidenceKind, key: &str, path: Option<&str>) -> PromotionEvidenceInput {
    PromotionEvidenceInput {
        memory_version_id: version.into(), kind, independence_key: key.into(), coverage_path: path.map(str::to_string),
        hard_verified: Some(true), soft: None, judge_only: None, inferred_criteria: None,
        source_ref: None, outcome_ref: None, task_id: None, note: None,
    }
}

fn gate_request(claim: &str, tree: &str) -> ClarificationGateRequest {
    ClarificationGateRequest {
        task_tree_id: tree.into(), action_ref: "action:deploy".into(), action_reversibility: "irreversible".into(),
        action_impact: "high".into(), claim_version_ref: claim.into(), conflict_refs: Some(vec!["conflict:1".into()]),
        trigger_code: None, anchor_text: "Deploy overwrites production data".into(), channel: Some("chat".into()),
        recipient: None, expires_at: None, conflict_type: "normative".into(), conflicting_authority: Some("user_explicit".into()),
        high_confidence: Some(true), no_safe_default: Some(true), scope: Some(project()), never_ask: None,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn promotion_evidence_ladder_demotes_retires_dedupes_and_changes_recall() {
    let (_dir, engine) = open("ladder").await;
    let record_id = seed_candidate(&engine, "ladder").await;
    assert_eq!(record_id, "mem_ladder");

    let first = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input(&record_id, PromotionEvidenceKind::VerificationPass, "indep-a", Some("path-a")) }, ctx("ev-1"), rt(T0, &["pev_1", "pdec_1"])).await.unwrap().evidence_result.unwrap();
    assert!(first.applied);
    assert_eq!(first.decision.kind, PolicyDecisionKind::Promotion);
    assert_eq!(first.decision.decision_code, "promoted_to_provisional");
    assert_eq!(first.decision.from_evidence_tier, Some(MemoryEvidenceTier::Candidate));
    assert_eq!(first.decision.to_evidence_tier, Some(MemoryEvidenceTier::Provisional));
    assert_eq!(first.decision.from_version_id.as_deref(), Some("mem_ladder@r1"));
    assert_eq!(first.decision.to_version_id.as_deref(), Some("mem_ladder@r2"));
    assert_eq!(first.decision.scope, Some(project()));
    // Evidence alone never confirms: an unconfirmed candidate stays non-actionable.
    assert_eq!(first.record.status, MemoryStatus::Candidate);
    assert!(!first.record.actionable);
    assert!(!first.record.flags.user_confirmed);
    assert!(!first.weak_update_only && !first.pinned_protected && !first.autonomy_denied && !first.duplicate);
    assert_eq!(first.evidence.id, "pev_1");
    assert_eq!(first.evidence.scope, project());

    let state = engine.promotion(MemoryPromotionRequest::GetPolicyState { memory_version_id: record_id.clone() }, ctx("state"), rt(T1, &[])).await.unwrap().policy_state.unwrap();
    assert_eq!(state.evidence_tier, MemoryEvidenceTier::Provisional);
    assert_eq!(state.governance, MemoryGovernance::Active);
    assert_eq!(state.validity, MemoryValidity::Current);
    assert_eq!(state.independent_verification_paths, 1);
    assert!(!state.recall_eligible, "an unconfirmed candidate is never actionable/recall eligible");
    assert!(!state.pinned);

    // Explicit governance confirmation is the only path that turns the record active/actionable.
    let confirmed = engine.govern(MemoryGovernRequest::Confirm { id: record_id.clone(), reason: "user confirmed the promoted candidate".into(), expected_rev: Some(2) }, ctx("confirm"), rt(T1, &[])).await.unwrap().record.unwrap();
    assert_eq!(confirmed.status, MemoryStatus::Active);
    assert!(confirmed.actionable);
    assert!(confirmed.flags.user_confirmed);
    let state = engine.promotion(MemoryPromotionRequest::GetPolicyState { memory_version_id: record_id.clone() }, ctx("state-confirmed"), rt(T1, &[])).await.unwrap().policy_state.unwrap();
    assert_eq!(state.evidence_tier, MemoryEvidenceTier::Provisional);
    assert!(state.recall_eligible);

    let second = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input(&record_id, PromotionEvidenceKind::VerificationPass, "indep-b", Some("path-b")) }, ctx("ev-2"), rt(T2, &["pev_2", "pdec_2"])).await.unwrap().evidence_result.unwrap();
    assert!(second.applied);
    assert_eq!(second.decision.decision_code, "promoted_to_established");
    assert_eq!(second.decision.to_evidence_tier, Some(MemoryEvidenceTier::Established));
    assert_eq!(second.decision.autonomy_scale, Some(1.0));
    assert_eq!(second.record.status, MemoryStatus::Active);

    let autonomy = engine.promotion(MemoryPromotionRequest::GetAutonomyState { scope: project(), source: Some("promotion".into()) }, ctx("autonomy"), rt(T2, &[])).await.unwrap().autonomy_state.unwrap();
    assert_eq!(autonomy.promotions_used, 1);
    assert_eq!(autonomy.effective_promotion_quota, 4);
    assert!(!autonomy.suspended);

    // Replaying identical evidence is idempotent and returns the original decision without a new row.
    let duplicate = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input(&record_id, PromotionEvidenceKind::VerificationPass, "indep-a", Some("path-a")) }, ctx("dup"), rt(T2, &[])).await.unwrap().evidence_result.unwrap();
    assert!(duplicate.duplicate);
    assert!(!duplicate.applied);
    assert_eq!(duplicate.evidence.id, "pev_1");
    assert_eq!(duplicate.decision.decision_code, "promoted_to_provisional");
    let listed = engine.promotion(MemoryPromotionRequest::ListEvidence { filter: PolicyEvidenceFilter { memory_version_id: Some(record_id.clone()), ..Default::default() } }, ctx("list-evidence"), rt(T2, &[])).await.unwrap().evidence_list.unwrap();
    assert_eq!(listed.len(), 2);

    // First distinct negative signal demotes established to provisional.
    let neg1 = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input(&record_id, PromotionEvidenceKind::VerificationFailure, "neg-a", Some("path-neg-a")) }, ctx("neg-1"), rt(T3, &["pev_3", "pdec_3"])).await.unwrap().evidence_result.unwrap();
    assert!(neg1.applied);
    assert_eq!(neg1.decision.kind, PolicyDecisionKind::Demotion);
    assert_eq!(neg1.decision.decision_code, "demoted_to_provisional");
    assert_eq!(neg1.record.status, MemoryStatus::Active);
    let state = engine.promotion(MemoryPromotionRequest::GetPolicyState { memory_version_id: record_id.clone() }, ctx("state-3"), rt(T3, &[])).await.unwrap().policy_state.unwrap();
    assert_eq!(state.evidence_tier, MemoryEvidenceTier::Provisional);
    assert_eq!(state.negative_evidence_count, 1);
    assert!(state.recall_eligible);

    // Second distinct negative signal reaches the retirement threshold and invalidates recall.
    let neg2 = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input(&record_id, PromotionEvidenceKind::VerificationFailure, "neg-b", Some("path-neg-b")) }, ctx("neg-2"), rt(T4, &["pev_4", "pdec_4"])).await.unwrap().evidence_result.unwrap();
    assert!(neg2.applied);
    assert_eq!(neg2.decision.kind, PolicyDecisionKind::Demotion);
    assert_eq!(neg2.decision.decision_code, "retired_by_negative_evidence");
    assert_eq!(neg2.decision.to_governance, Some(MemoryGovernance::Retired));
    assert_eq!(neg2.decision.to_validity, Some(MemoryValidity::Invalidated));
    assert_eq!(neg2.record.status, MemoryStatus::Archived);
    assert!(!neg2.record.actionable);
    let state = engine.promotion(MemoryPromotionRequest::GetPolicyState { memory_version_id: record_id.clone() }, ctx("state-4"), rt(T4, &[])).await.unwrap().policy_state.unwrap();
    assert!(!state.recall_eligible);
    assert_eq!(state.governance, MemoryGovernance::Retired);
    assert_eq!(state.validity, MemoryValidity::Invalidated);

    let recalled = engine.recall(MemoryRecallRequest { query: "promotion ladder claim ladder".into(), scopes: Some(vec![project()]), kinds: None, statuses: None, include_history: None, limit: None, max_chars: None, deep: None, as_of: None, session_id: None }, ctx("recall"), rt(T5, &[])).await.unwrap();
    assert!(recalled.items.iter().all(|item| item.id != record_id), "retired record must not be recalled by default");

    let decisions = engine.promotion(MemoryPromotionRequest::ListDecisions { filter: PolicyDecisionFilter { logical_id: Some(record_id.clone()), ..Default::default() } }, ctx("decisions"), rt(T5, &[])).await.unwrap().decisions.unwrap();
    assert_eq!(decisions.len(), 4);
    assert_eq!(decisions[0].decision_code, "retired_by_negative_evidence");
    assert_eq!(decisions[1].decision_code, "demoted_to_provisional");
    assert_eq!(decisions[2].decision_code, "promoted_to_established");
    assert_eq!(decisions[3].decision_code, "promoted_to_provisional");
    assert!(decisions.iter().all(|decision| decision.decided_by == "policy_engine"));
    assert_eq!(decisions[2].autonomy_scale, Some(1.0));
    assert_eq!(decisions[3].autonomy_scale, None);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn weak_evidence_never_promotes_and_foreign_scopes_are_denied() {
    let (_dir, engine) = open("weak").await;
    let record_id = seed_candidate(&engine, "weak").await;

    let weak = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: PromotionEvidenceInput { soft: Some(true), ..evidence_input(&record_id, PromotionEvidenceKind::IndependentEvidence, "indep-w", Some("path-w")) } }, ctx("weak"), rt(T0, &["pev_w", "pdec_w"])).await.unwrap().evidence_result.unwrap();
    assert!(!weak.applied);
    assert!(weak.weak_update_only);
    assert_eq!(weak.decision.kind, PolicyDecisionKind::WeakUpdate);
    assert_eq!(weak.decision.decision_code, "weak_update_only");
    assert_eq!(weak.evidence.soft, true);

    let inferred = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: PromotionEvidenceInput { inferred_criteria: Some(true), ..evidence_input(&record_id, PromotionEvidenceKind::IndependentEvidence, "indep-i", Some("path-i")) } }, ctx("inferred"), rt(T0, &["pev_i", "pdec_i"])).await.unwrap().evidence_result.unwrap();
    assert!(!inferred.applied);
    assert!(inferred.weak_update_only);
    assert_eq!(inferred.decision.decision_code, "inferred_criteria_not_hard_gate");

    let state = engine.promotion(MemoryPromotionRequest::GetPolicyState { memory_version_id: record_id.clone() }, ctx("state"), rt(T0, &[])).await.unwrap().policy_state.unwrap();
    assert_eq!(state.evidence_tier, MemoryEvidenceTier::Candidate);
    assert!(!state.recall_eligible);
    assert_eq!(state.independent_evidence_keys, 0, "weak signals never count on the ladder");

    let foreign = foreign_actor();
    let denied = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input(&record_id, PromotionEvidenceKind::VerificationPass, "indep-f", Some("path-f")) }, ctx_for(&foreign, "foreign-evidence"), rt(T0, &["pev_f", "pdec_f"])).await.unwrap_err();
    assert_eq!(denied.code, DomainErrorCode::Forbidden);
    let hidden_state = engine.promotion(MemoryPromotionRequest::GetPolicyState { memory_version_id: record_id.clone() }, ctx_for(&foreign, "foreign-state"), rt(T0, &[])).await.unwrap().policy_state;
    assert!(hidden_state.is_none());
    let hidden_decisions = engine.promotion(MemoryPromotionRequest::ListDecisions { filter: PolicyDecisionFilter { logical_id: Some(record_id.clone()), ..Default::default() } }, ctx_for(&foreign, "foreign-decisions"), rt(T0, &[])).await.unwrap().decisions.unwrap();
    assert!(hidden_decisions.is_empty());
    let hidden_evidence = engine.promotion(MemoryPromotionRequest::ListEvidence { filter: PolicyEvidenceFilter { logical_id: Some(record_id.clone()), ..Default::default() } }, ctx_for(&foreign, "foreign-evidence-list"), rt(T0, &[])).await.unwrap().evidence_list.unwrap();
    assert!(hidden_evidence.is_empty());
    let scope_denied = engine.promotion(MemoryPromotionRequest::ListDecisions { filter: PolicyDecisionFilter { scope: Some(project()), ..Default::default() } }, ctx_for(&foreign, "foreign-scope"), rt(T0, &[])).await.unwrap_err();
    assert_eq!(scope_denied.code, DomainErrorCode::Forbidden);

    let missing = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input("missing_record", PromotionEvidenceKind::VerificationPass, "indep-m", Some("path-m")) }, ctx("missing"), rt(T0, &["pev_m", "pdec_m"])).await.unwrap_err();
    assert_eq!(missing.code, DomainErrorCode::MemoryNotFound);
    let empty_version = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input("  ", PromotionEvidenceKind::VerificationPass, "indep-m", Some("path-m")) }, ctx("missing-version"), rt(T0, &["pev_m2", "pdec_m2"])).await.unwrap_err();
    assert_eq!(empty_version.code, DomainErrorCode::MemoryInvalidInput);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn autonomy_budget_suspends_blocks_promotion_recovers_and_quota_denies() {
    let (_dir, engine) = open("autonomy").await;
    let record_id = seed_candidate(&engine, "auto").await;
    let provisional = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input(&record_id, PromotionEvidenceKind::VerificationPass, "indep-a", Some("path-a")) }, ctx("p1"), rt(T0, &["pev_1", "pdec_1"])).await.unwrap().evidence_result.unwrap();
    assert_eq!(provisional.decision.decision_code, "promoted_to_provisional");

    let low_state = AutonomyStateInput { scope: project(), source: Some("promotion".into()), autonomy_scale: 0.5, reliability_lcb: Some(0.2), harm_rate: None, freeze_factor: None, reliability_threshold: None, harm_rate_pause_threshold: None, window_key: Some("w1".into()) };
    let first_low = engine.promotion(MemoryPromotionRequest::ReportAutonomyState { input: low_state.clone() }, ctx("low-1"), rt(T1, &["pdec_a1"])).await.unwrap().autonomy_state.unwrap();
    assert_eq!(first_low.consecutive_low_windows, 1);
    assert!(!first_low.suspended);
    assert_eq!(first_low.effective_promotion_quota, 2);
    assert_eq!(first_low.autonomy_scale, 0.5);

    let second_low = engine.promotion(MemoryPromotionRequest::ReportAutonomyState { input: low_state.clone() }, ctx("low-2"), rt(T2, &["pdec_a2"])).await.unwrap().autonomy_state.unwrap();
    assert_eq!(second_low.consecutive_low_windows, 2);
    assert!(second_low.suspended);
    assert_eq!(second_low.effective_autonomy_scale, 0.0);
    assert_eq!(second_low.effective_promotion_quota, 0);

    let audit = engine.promotion(MemoryPromotionRequest::ListAutonomyAudit { filter: AutonomyBudgetAuditFilter { scope: Some(project()), source: Some("promotion".into()), limit: None } }, ctx("audit"), rt(T2, &[])).await.unwrap().decisions.unwrap();
    assert_eq!(audit.len(), 2);
    assert_eq!(audit[0].decision_code, "autonomy_suspended");
    assert_eq!(audit[0].kind, PolicyDecisionKind::AutonomyBudget);
    assert_eq!(audit[0].autonomy_scale, Some(0.0));
    assert_eq!(audit[1].decision_code, "autonomy_downgraded");
    assert_eq!(audit[0].trigger_kind, "autonomy_budget");
    assert!(audit[0].trigger_ref.as_deref().unwrap().contains("\"promotion\""));

    let denied = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input(&record_id, PromotionEvidenceKind::VerificationPass, "indep-b", Some("path-b")) }, ctx("denied"), rt(T2, &["pev_2", "pdec_2"])).await.unwrap().evidence_result.unwrap();
    assert!(!denied.applied);
    assert!(denied.autonomy_denied);
    assert_eq!(denied.decision.kind, PolicyDecisionKind::Denied);
    assert_eq!(denied.decision.decision_code, "autonomy_suspended");
    assert_eq!(denied.decision.autonomy_scale, Some(0.0));
    assert_eq!(denied.decision.to_evidence_tier, Some(MemoryEvidenceTier::Established));
    assert_eq!(denied.record.status, MemoryStatus::Candidate);
    let state = engine.promotion(MemoryPromotionRequest::GetPolicyState { memory_version_id: record_id.clone() }, ctx("state-denied"), rt(T2, &[])).await.unwrap().policy_state.unwrap();
    assert_eq!(state.evidence_tier, MemoryEvidenceTier::Provisional, "denied promotion never writes the ladder state");

    // A reliable window recovers the budget and lets the recorded evidence finish the promotion.
    let recovered = engine.promotion(MemoryPromotionRequest::ReportAutonomyState { input: AutonomyStateInput { scope: project(), source: Some("promotion".into()), autonomy_scale: 1.0, reliability_lcb: Some(0.9), harm_rate: None, freeze_factor: None, reliability_threshold: None, harm_rate_pause_threshold: None, window_key: Some("w1".into()) } }, ctx("recover"), rt(T3, &["pdec_a3"])).await.unwrap().autonomy_state.unwrap();
    assert!(!recovered.suspended);
    assert_eq!(recovered.consecutive_low_windows, 0);
    assert_eq!(recovered.effective_promotion_quota, 4);
    let audit = engine.promotion(MemoryPromotionRequest::ListAutonomyAudit { filter: AutonomyBudgetAuditFilter { scope: Some(project()), source: Some("promotion".into()), limit: None } }, ctx("audit-recover"), rt(T3, &[])).await.unwrap().decisions.unwrap();
    assert_eq!(audit[0].decision_code, "autonomy_recovered");
    assert_eq!(audit.len(), 3);

    // Third coverage path now applies the promotion (the earlier denied path-b evidence is retained).
    let applied = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input(&record_id, PromotionEvidenceKind::VerificationPass, "indep-c", Some("path-c")) }, ctx("promote"), rt(T3, &["pev_3", "pdec_3"])).await.unwrap().evidence_result.unwrap();
    assert!(applied.applied);
    assert_eq!(applied.decision.decision_code, "promoted_to_established");
    assert_eq!(applied.decision.autonomy_scale, Some(1.0));
    assert!(!applied.autonomy_denied);
    let after = engine.promotion(MemoryPromotionRequest::GetAutonomyState { scope: project(), source: Some("promotion".into()) }, ctx("used"), rt(T3, &[])).await.unwrap().autonomy_state.unwrap();
    assert_eq!(after.promotions_used, 1);

    // Scale 0.25 => quota floor(4 * 0.25) = 1; the single used slot exhausts the window.
    let scaled = engine.promotion(MemoryPromotionRequest::ReportAutonomyState { input: AutonomyStateInput { scope: project(), source: Some("promotion".into()), autonomy_scale: 0.25, reliability_lcb: Some(0.9), harm_rate: None, freeze_factor: None, reliability_threshold: None, harm_rate_pause_threshold: None, window_key: Some("w1".into()) } }, ctx("scaled"), rt(T4, &["pdec_a4"])).await.unwrap().autonomy_state.unwrap();
    assert_eq!(scaled.effective_promotion_quota, 1);
    assert_eq!(scaled.promotions_used, 1);

    let second_record = seed_candidate(&engine, "auto2").await;
    let p2 = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input(&second_record, PromotionEvidenceKind::VerificationPass, "c2-a", Some("c2-path-a")) }, ctx("p2-1"), rt(T4, &["pev_4", "pdec_4"])).await.unwrap().evidence_result.unwrap();
    assert_eq!(p2.decision.decision_code, "promoted_to_provisional");
    let quota_denied = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input(&second_record, PromotionEvidenceKind::VerificationPass, "c2-b", Some("c2-path-b")) }, ctx("p2-2"), rt(T5, &["pev_5", "pdec_5"])).await.unwrap().evidence_result.unwrap();
    assert!(!quota_denied.applied);
    assert!(quota_denied.autonomy_denied);
    assert_eq!(quota_denied.decision.decision_code, "autonomy_quota_denied");
    assert_eq!(quota_denied.decision.autonomy_scale, Some(0.25));
    let state2 = engine.promotion(MemoryPromotionRequest::GetPolicyState { memory_version_id: second_record.clone() }, ctx("state2"), rt(T5, &[])).await.unwrap().policy_state.unwrap();
    assert_eq!(state2.evidence_tier, MemoryEvidenceTier::Provisional);

    // Foreign scopes can neither report nor read the autonomy budget.
    let denied_write = engine.promotion(MemoryPromotionRequest::ReportAutonomyState { input: AutonomyStateInput { scope: project(), source: None, autonomy_scale: 1.0, reliability_lcb: None, harm_rate: None, freeze_factor: None, reliability_threshold: None, harm_rate_pause_threshold: None, window_key: None } }, ctx_for(&foreign_actor(), "foreign-low"), rt(T5, &["pdec_f1"])).await.unwrap_err();
    assert_eq!(denied_write.code, DomainErrorCode::Forbidden);
    let denied_read = engine.promotion(MemoryPromotionRequest::GetAutonomyState { scope: project(), source: None }, ctx_for(&foreign_actor(), "foreign-get"), rt(T5, &[])).await.unwrap_err();
    assert_eq!(denied_read.code, DomainErrorCode::Forbidden);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn autonomy_budget_window_dedupes_trials_and_freezes() {
    let (_dir, engine) = open("window").await;
    let trials = vec![
        AutonomyTrial { trial_key: "t1".into(), outcome: AutonomyTrialOutcome::Supported },
        AutonomyTrial { trial_key: "t2".into(), outcome: AutonomyTrialOutcome::Supported },
        AutonomyTrial { trial_key: "t3".into(), outcome: AutonomyTrialOutcome::Supported },
        AutonomyTrial { trial_key: "t4".into(), outcome: AutonomyTrialOutcome::Supported },
        AutonomyTrial { trial_key: "t5".into(), outcome: AutonomyTrialOutcome::MisledMemoryDefect },
        // Duplicate key with a harmful outcome: harm dominates, so t1 counts as misled.
        AutonomyTrial { trial_key: "t1".into(), outcome: AutonomyTrialOutcome::MisledMemoryDefect },
    ];
    let first = engine.promotion(MemoryPromotionRequest::ApplyAutonomyBudgetWindow { input: AutonomyBudgetWindowInput { trials, frozen: None, freeze_factor: None, rollback_rate: Some(0.3), calibration_drift: None, scope: project(), source: Some("promotion".into()), window_key: "w-freeze".into() } }, ctx("window-1"), rt(T0, &["pdec_w1"])).await.unwrap().autonomy_window.unwrap();
    let window = &first.window;
    assert_eq!(window.policy_version, "memory-autonomy-budget/r0-v1");
    assert_eq!(window.window_size, 100);
    assert_eq!(window.input_trials, 6);
    assert_eq!(window.unique_trials, 5);
    assert_eq!(window.duplicate_trial_keys, 1);
    assert_eq!(window.excluded_before_window, 0);
    assert_eq!(window.counts.supported, 3);
    assert_eq!(window.counts.misled_memory_defect, 2);
    assert_eq!(window.known_trials, 5);
    assert_eq!(window.unknown_trials, 0);
    assert_eq!(window.unknown_rate, Some(0.0));
    assert_eq!(window.reliability_estimate, Some(0.6));
    assert_eq!(window.harm_rate, Some(0.4));
    assert_eq!(window.rollback_rate, Some(0.3));
    assert_eq!(window.freeze_factor, 0.0, "rollback rate above the frozen threshold freezes the scale");
    assert_eq!(window.frozen, false);
    assert_eq!(window.autonomy_scale, 0.0);
    assert_eq!(window.reliability_term, 0.0, "one-sided LCB below tauLow clamps the reliability term to zero");
    assert_eq!(window.harm_term, 0.6);
    assert_eq!(window.tau_low, 0.3);
    assert_eq!(window.tau_high, 0.8);
    assert!(window.low_reliability);
    assert!(window.harm_rate_exceeded);
    assert!(!window.insufficient_evidence);
    assert!(window.thresholds_frozen);
    assert_eq!(window.lcb_method, "one-sided-clopper-pearson");
    let lcb = window.reliability_lcb.unwrap();
    assert!(lcb > 0.0 && lcb < 0.6 && lcb < 0.8, "one-sided Clopper-Pearson lower bound is below the estimate: {lcb}");
    assert!(first.state.suspended, "harm rate above 5% suspends the autonomy state");
    assert_eq!(first.state.effective_autonomy_scale, 0.0);
    assert_eq!(first.state.source, "promotion");
    assert_eq!(first.state.window_key.as_deref(), Some("w-freeze"));

    let frozen = engine.promotion(MemoryPromotionRequest::ApplyAutonomyBudgetWindow { input: AutonomyBudgetWindowInput { trials: (0..4).map(|index| AutonomyTrial { trial_key: format!("ok-{index}"), outcome: AutonomyTrialOutcome::Supported }).collect(), frozen: Some(true), freeze_factor: None, rollback_rate: None, calibration_drift: None, scope: project(), source: Some("promotion".into()), window_key: "w-frozen".into() } }, ctx("window-2"), rt(T1, &["pdec_w2"])).await.unwrap().autonomy_window.unwrap();
    assert_eq!(frozen.window.frozen, true);
    assert_eq!(frozen.window.freeze_factor, 0.0);
    assert_eq!(frozen.window.autonomy_scale, 0.0);
    let frozen_lcb = frozen.window.reliability_lcb.unwrap();
    assert!((frozen_lcb - 0.05f64.powf(1.0 / 4.0)).abs() < 1e-9, "all-success Clopper-Pearson bound is alpha^(1/n): {frozen_lcb}");
    assert_eq!(frozen.window.low_reliability, false);

    let explicit = engine.promotion(MemoryPromotionRequest::ApplyAutonomyBudgetWindow { input: AutonomyBudgetWindowInput { trials: (0..4).map(|index| AutonomyTrial { trial_key: format!("ok-{index}"), outcome: AutonomyTrialOutcome::Supported }).collect(), frozen: None, freeze_factor: Some(0.5), rollback_rate: None, calibration_drift: None, scope: project(), source: Some("prediction".into()), window_key: "w-explicit".into() } }, ctx("window-3"), rt(T2, &["pdec_w3"])).await.unwrap().autonomy_window.unwrap();
    assert_eq!(explicit.window.freeze_factor, 0.5);
    assert!(explicit.window.autonomy_scale > 0.0 && explicit.window.autonomy_scale < 1.0);
    assert_eq!(explicit.state.source, "prediction");

    // Only the last 100 unique trials count in the window.
    // The two trials excluded before the window are Unknown: they must not leak into the counts.
    let many: Vec<AutonomyTrial> = (0..102).map(|index| AutonomyTrial { trial_key: format!("m-{index}"), outcome: if index < 2 { AutonomyTrialOutcome::Unknown } else { AutonomyTrialOutcome::Supported } }).collect();
    let large = engine.promotion(MemoryPromotionRequest::ApplyAutonomyBudgetWindow { input: AutonomyBudgetWindowInput { trials: many, frozen: None, freeze_factor: None, rollback_rate: None, calibration_drift: None, scope: project(), source: Some("prediction".into()), window_key: "w-large".into() } }, ctx("window-4"), rt(T3, &["pdec_w4"])).await.unwrap().autonomy_window.unwrap().window;
    assert_eq!(large.input_trials, 102);
    assert_eq!(large.unique_trials, 102);
    assert_eq!(large.excluded_before_window, 2);
    assert_eq!(large.counts.supported, 100);
    assert_eq!(large.counts.unknown, 0);
    assert_eq!(large.known_trials, 100);
    assert_eq!(large.unknown_trials, 0);
    assert_eq!(large.unknown_rate, Some(0.0));

    // Unknown trials are counted from the real input (previously hard-coded to zero).
    let mixed = engine.promotion(MemoryPromotionRequest::ApplyAutonomyBudgetWindow { input: AutonomyBudgetWindowInput {
        trials: vec![
            AutonomyTrial { trial_key: "u1".into(), outcome: AutonomyTrialOutcome::Supported },
            AutonomyTrial { trial_key: "u2".into(), outcome: AutonomyTrialOutcome::Supported },
            AutonomyTrial { trial_key: "u3".into(), outcome: AutonomyTrialOutcome::Unknown },
            AutonomyTrial { trial_key: "u4".into(), outcome: AutonomyTrialOutcome::Unknown },
            // Duplicate key: a later known outcome dominates the earlier Unknown.
            AutonomyTrial { trial_key: "u4".into(), outcome: AutonomyTrialOutcome::Neutral },
        ],
        frozen: None, freeze_factor: None, rollback_rate: None, calibration_drift: None,
        scope: project(), source: Some("prediction".into()), window_key: "w-unknown".into(),
    } }, ctx("window-unknown"), rt(T4, &["pdec_w5"])).await.unwrap().autonomy_window.unwrap().window;
    assert_eq!(mixed.input_trials, 5);
    assert_eq!(mixed.unique_trials, 4);
    assert_eq!(mixed.duplicate_trial_keys, 1);
    assert_eq!(mixed.counts.supported, 2);
    assert_eq!(mixed.counts.neutral, 1);
    assert_eq!(mixed.counts.unknown, 1);
    assert_eq!(mixed.known_trials, 3);
    assert_eq!(mixed.unknown_trials, 1);
    assert_eq!(mixed.unknown_rate, Some(0.25));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn clarification_gate_lifecycle_blocks_promotion_and_isolates_scopes() {
    let (_dir, engine) = open("gate").await;
    let record_id = seed_candidate(&engine, "gate").await;

    // Off by default: neverAsk unset means the optional gate is never shown.
    let suppressed = engine.promotion(MemoryPromotionRequest::RequestClarificationGate { input: gate_request(&record_id, "tree-1") }, ctx("gate-default"), rt(T0, &["pdec_s1", "unused_s1"])).await.unwrap().clarification_request.unwrap();
    assert!(!suppressed.created);
    assert!(suppressed.gate.is_none());
    assert!(!suppressed.question_shown);
    assert!(!suppressed.blocking);
    assert_eq!(suppressed.reason, "never_ask_enabled");
    assert_eq!(suppressed.action_outcome, "safe_fallback");
    assert_eq!(suppressed.default_action, "skip_irreversible");
    assert_eq!(suppressed.audit_id, "pdec_s1");

    let factual = engine.promotion(MemoryPromotionRequest::RequestClarificationGate { input: ClarificationGateRequest { never_ask: Some(false), conflict_type: "factual".into(), ..gate_request(&record_id, "tree-1") } }, ctx("gate-factual"), rt(T0, &["pdec_s2", "unused_s2"])).await.unwrap().clarification_request.unwrap();
    assert!(!factual.created);
    assert_eq!(factual.reason, "factual_conflict_never_asks");

    let created = engine.promotion(MemoryPromotionRequest::RequestClarificationGate { input: ClarificationGateRequest { never_ask: Some(false), expires_at: Some(T3.into()), ..gate_request(&record_id, "tree-1") } }, ctx("gate-create"), rt(T0, &["cgate_1", "pdec_g1"])).await.unwrap().clarification_request.unwrap();
    assert!(created.created);
    assert!(created.question_shown);
    assert!(created.blocking);
    assert_eq!(created.reason, "gate_created");
    assert_eq!(created.action_outcome, "pending");
    assert_eq!(created.audit_id, "pdec_g1");
    let gate = created.gate.clone().unwrap();
    assert_eq!(gate.id, "cgate_1");
    assert_eq!(gate.resolution, ClarificationGateResolution::Pending);
    assert_eq!(gate.conflict_refs, vec!["conflict:1".to_string()]);
    assert_eq!(gate.question_text, "这是真的吗？");
    assert_eq!(gate.default_action, "skip_irreversible");
    assert_eq!(gate.response.kind, None);
    assert_eq!(gate.scope, Some(project()));
    assert_eq!(gate.trigger_code, "irreversible_high_impact_normative_conflict");
    assert_eq!(gate.recipient, "owner");
    assert_eq!(gate.asked_at, T0);
    assert_eq!(gate.expires_at, T3);

    // At most one gate per task tree.
    let limit = engine.promotion(MemoryPromotionRequest::RequestClarificationGate { input: ClarificationGateRequest { never_ask: Some(false), ..gate_request(&record_id, "tree-1") } }, ctx("gate-limit"), rt(T1, &["pdec_s3", "unused_s3"])).await.unwrap().clarification_request.unwrap();
    assert!(!limit.created);
    assert_eq!(limit.reason, "task_tree_limit_reached");

    // Pending gate is a hard stop for automatic promotion (no ladder state is written).
    let blocked = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input(&record_id, PromotionEvidenceKind::VerificationPass, "indep-a", Some("path-a")) }, ctx("blocked"), rt(T1, &["pev_1", "pdec_1"])).await.unwrap().evidence_result.unwrap();
    assert!(!blocked.applied);
    assert_eq!(blocked.decision.kind, PolicyDecisionKind::Denied);
    assert_eq!(blocked.decision.decision_code, "clarification_gate_pending");
    assert_eq!(blocked.record.status, MemoryStatus::Candidate);

    let foreign = foreign_actor();
    let hidden = engine.promotion(MemoryPromotionRequest::GetClarificationGate { id: "cgate_1".into() }, ctx_for(&foreign, "foreign-get"), rt(T1, &[])).await.unwrap().clarification_gate;
    assert!(hidden.is_none());
    let hidden_list = engine.promotion(MemoryPromotionRequest::ListClarificationGates { filter: ClarificationGateFilter::default() }, ctx_for(&foreign, "foreign-list"), rt(T1, &[])).await.unwrap().clarification_gates.unwrap();
    assert!(hidden_list.is_empty());
    let foreign_respond = engine.promotion(MemoryPromotionRequest::RespondClarificationGate { id: "cgate_1".into(), input: ClarificationGateResponseInput { kind: ClarificationGateResponseKind::Unknown, text_ref: None } }, ctx_for(&foreign, "foreign-respond"), rt(T1, &["pdec_f1", "unused_f1"])).await.unwrap_err();
    assert_eq!(foreign_respond.code, DomainErrorCode::Forbidden);
    let foreign_request = engine.promotion(MemoryPromotionRequest::RequestClarificationGate { input: ClarificationGateRequest { never_ask: Some(false), ..gate_request("mem_other", "tree-foreign") } }, ctx_for(&foreign, "foreign-request"), rt(T1, &["pdec_f2", "unused_f2"])).await.unwrap_err();
    assert_eq!(foreign_request.code, DomainErrorCode::Forbidden);

    // Unknown is not consent: unconfirmed responds are recorded but never release promotion.
    let unconfirmed = engine.promotion(MemoryPromotionRequest::RespondClarificationGate { id: "cgate_1".into(), input: ClarificationGateResponseInput { kind: ClarificationGateResponseKind::Unknown, text_ref: Some("turn:7".into()) } }, ctx("respond-unknown"), rt(T1, &["pdec_g2"])).await.unwrap().clarification_gate.unwrap();
    assert_eq!(unconfirmed.resolution, ClarificationGateResolution::Unconfirmed);
    assert_eq!(unconfirmed.answer_effect, "unknown_is_not_consent_safe_fallback");
    assert_eq!(unconfirmed.response.kind, Some(ClarificationGateResponseKind::Unknown));
    assert_eq!(unconfirmed.response.text_ref.as_deref(), Some("turn:7"));
    assert_eq!(unconfirmed.response.answered_at.as_deref(), Some(T1));
    let repeat = engine.promotion(MemoryPromotionRequest::RespondClarificationGate { id: "cgate_1".into(), input: ClarificationGateResponseInput { kind: ClarificationGateResponseKind::Yes, text_ref: None } }, ctx("respond-repeat"), rt(T1, &[])).await.unwrap().clarification_gate.unwrap();
    assert_eq!(repeat.resolution, ClarificationGateResolution::Unconfirmed, "a resolved gate never accepts a second answer");

    let still_denied = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input(&record_id, PromotionEvidenceKind::VerificationPass, "indep-b", Some("path-b")) }, ctx("still-denied"), rt(T2, &["pev_2", "pdec_2"])).await.unwrap().evidence_result.unwrap();
    assert!(!still_denied.applied);
    assert_eq!(still_denied.decision.decision_code, "clarification_gate_unconfirmed");
    let state = engine.promotion(MemoryPromotionRequest::GetPolicyState { memory_version_id: record_id.clone() }, ctx("state"), rt(T2, &[])).await.unwrap().policy_state.unwrap();
    assert_eq!(state.evidence_tier, MemoryEvidenceTier::Candidate);

    // A closed gate is terminal non-consent: it never consents, but it no longer blocks later evidence.
    let record2 = seed_candidate(&engine, "gate2").await;
    let created2 = engine.promotion(MemoryPromotionRequest::RequestClarificationGate { input: ClarificationGateRequest { never_ask: Some(false), expires_at: Some(T4.into()), ..gate_request(&record2, "tree-2") } }, ctx("gate-create-2"), rt(T2, &["cgate_2", "pdec_g3"])).await.unwrap().clarification_request.unwrap();
    assert!(created2.created);
    let closed = engine.promotion(MemoryPromotionRequest::CloseClarificationGate { id: "cgate_2".into() }, ctx("close"), rt(T2, &[])).await.unwrap().clarification_gate.unwrap();
    assert_eq!(closed.resolution, ClarificationGateResolution::Closed);
    assert_eq!(closed.answer_effect, "closed_is_not_consent_safe_fallback");
    let allowed_after_close = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input(&record2, PromotionEvidenceKind::VerificationPass, "indep-c2", Some("path-c2")) }, ctx("closed-allowed"), rt(T2, &["pev_3", "pdec_3"])).await.unwrap().evidence_result.unwrap();
    assert!(allowed_after_close.applied);
    assert_eq!(allowed_after_close.decision.decision_code, "promoted_to_provisional");
    assert_eq!(allowed_after_close.record.status, MemoryStatus::Candidate);
    let reopened2 = engine.promotion(MemoryPromotionRequest::RequestClarificationGate { input: ClarificationGateRequest { never_ask: Some(false), expires_at: Some(T4.into()), ..gate_request(&record2, "tree-2") } }, ctx("gate-recreate-2"), rt(T2, &["cgate_2b", "pdec_g3b"])).await.unwrap().clarification_request.unwrap();
    assert!(reopened2.created, "a closed gate frees the one-gate task tree budget");

    // Expiry: silence/timeout is never consent.
    let record3 = seed_candidate(&engine, "gate3").await;
    let _ = engine.promotion(MemoryPromotionRequest::RequestClarificationGate { input: ClarificationGateRequest { never_ask: Some(false), expires_at: Some(T1.into()), ..gate_request(&record3, "tree-3") } }, ctx("gate-create-3"), rt(T05, &["cgate_3", "pdec_g4"])).await.unwrap();
    let expired = engine.promotion(MemoryPromotionRequest::ExpireClarificationGates, ctx("expire"), rt(T5, &[])).await.unwrap().clarification_gates.unwrap();
    // cgate_3 and the reopened gate from tree-2 (expires T4) both become expired at T5.
    assert_eq!(expired.len(), 2);
    let expired3 = expired.iter().find(|gate| gate.id == "cgate_3").expect("cgate_3 expires");
    assert_eq!(expired3.resolution, ClarificationGateResolution::Expired);
    assert_eq!(expired3.answer_effect, "timeout_is_not_consent_skip_irreversible");
    let expired_list = engine.promotion(MemoryPromotionRequest::ListClarificationGates { filter: ClarificationGateFilter { resolution: Some(ClarificationGateResolution::Expired), ..Default::default() } }, ctx("list-expired"), rt(T5, &[])).await.unwrap().clarification_gates.unwrap();
    assert_eq!(expired_list.len(), 2);
    assert!(expired_list.iter().any(|gate| gate.id == "cgate_3"));
    let allowed_after_expiry = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input(&record3, PromotionEvidenceKind::VerificationPass, "indep-c3", Some("path-c3")) }, ctx("expired-allowed"), rt(T5, &["pev_4", "pdec_4"])).await.unwrap().evidence_result.unwrap();
    assert!(allowed_after_expiry.applied);
    assert_eq!(allowed_after_expiry.decision.decision_code, "promoted_to_provisional");
    assert_eq!(allowed_after_expiry.record.status, MemoryStatus::Candidate);
    let reopened3 = engine.promotion(MemoryPromotionRequest::RequestClarificationGate { input: ClarificationGateRequest { never_ask: Some(false), expires_at: Some(T6.into()), ..gate_request(&record3, "tree-3") } }, ctx("gate-recreate-3"), rt(T5, &["cgate_3b", "pdec_g4b"])).await.unwrap().clarification_request.unwrap();
    assert!(reopened3.created, "an expired gate no longer consumes the task tree budget");

    // Only an explicit yes confirms and releases; then the promotion is allowed.
    let record4 = seed_candidate(&engine, "gate4").await;
    let _ = engine.promotion(MemoryPromotionRequest::RequestClarificationGate { input: ClarificationGateRequest { never_ask: Some(false), ..gate_request(&record4, "tree-4") } }, ctx("gate-create-4"), rt(T5, &["cgate_4", "pdec_g5"])).await.unwrap();
    let confirmed = engine.promotion(MemoryPromotionRequest::RespondClarificationGate { id: "cgate_4".into(), input: ClarificationGateResponseInput { kind: ClarificationGateResponseKind::Yes, text_ref: None } }, ctx("respond-yes"), rt(T5, &["pdec_g6"])).await.unwrap().clarification_gate.unwrap();
    assert_eq!(confirmed.resolution, ClarificationGateResolution::Confirmed);
    assert_eq!(confirmed.answer_effect, "yes_confirms_normative_conflict_only");
    let allowed = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input(&record4, PromotionEvidenceKind::VerificationPass, "indep-c4", Some("path-c4")) }, ctx("allowed"), rt(T6, &["pev_5", "pdec_5"])).await.unwrap().evidence_result.unwrap();
    assert!(allowed.applied);
    assert_eq!(allowed.decision.decision_code, "promoted_to_provisional");
    assert_eq!(allowed.record.status, MemoryStatus::Candidate);
    assert!(!allowed.record.actionable);
    assert!(!allowed.record.flags.user_confirmed);

    let tree_list = engine.promotion(MemoryPromotionRequest::ListClarificationGates { filter: ClarificationGateFilter { task_tree_id: Some("tree-4".into()), ..Default::default() } }, ctx("list-tree"), rt(T6, &[])).await.unwrap().clarification_gates.unwrap();
    assert_eq!(tree_list.len(), 1);
    assert_eq!(tree_list[0].id, "cgate_4");
    let policy = engine.promotion(MemoryPromotionRequest::GetZeroQuestionPolicy { never_ask: None }, ctx("zero-question"), rt(T6, &[])).await.unwrap().zero_question_policy.unwrap();
    assert!(policy.never_ask);
    assert!(!policy.clarification_gate_enabled);
    assert_eq!(policy.candidate_approval_queue, "removed");
    assert_eq!(policy.max_per_task_tree, 1);
    assert_eq!(policy.question_text, "这是真的吗？");
    assert_eq!(policy.never_ask_config_ref, "memory-config.neverAsk");
    let enabled = engine.promotion(MemoryPromotionRequest::GetZeroQuestionPolicy { never_ask: Some(false) }, ctx("zero-question-2"), rt(T6, &[])).await.unwrap().zero_question_policy.unwrap();
    assert!(enabled.clarification_gate_enabled);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn legacy_candidate_policy_migration_is_audited_idempotent_and_console_only() {
    let (_dir, engine) = open("legacy").await;
    let record1 = seed_candidate(&engine, "legacy1").await;
    let record2 = seed_candidate(&engine, "legacy2").await;

    let non_console = engine.promotion(MemoryPromotionRequest::MigrateLegacyPolicyState, ctx("not-console"), rt(T0, &[])).await.unwrap_err();
    assert_eq!(non_console.code, DomainErrorCode::Forbidden);

    let report = engine.promotion(MemoryPromotionRequest::MigrateLegacyPolicyState, ctx_for(&console_actor(), "migrate"), rt(T0, &["pdec_l1", "pdec_l2"])).await.unwrap().legacy_report.unwrap();
    assert_eq!(report.scanned, 2);
    assert_eq!(report.migrated, 2);
    assert_eq!(report.already_migrated, 0);
    assert_eq!(report.by_status.get("candidate"), Some(&2));
    assert_eq!(report.audits.len(), 2);
    for audit in &report.audits {
        assert!(audit.id.starts_with("legacy_audit:"));
        assert_eq!(audit.legacy_status, "candidate");
        assert_eq!(audit.mapped_evidence_tier, MemoryEvidenceTier::Provisional);
        assert_eq!(audit.mapped_governance, MemoryGovernance::Active);
        assert_eq!(audit.mapped_validity, MemoryValidity::Current);
        assert!(!audit.requires_user_confirmation);
        assert!(audit.audit_revision_count >= 1);
        assert_eq!(audit.policy_version, PROMOTION_POLICY_VERSION);
        assert_eq!(audit.migrated_at, T0);
        assert!(audit.commitment_id == record1 || audit.commitment_id == record2);
    }

    let again = engine.promotion(MemoryPromotionRequest::MigrateLegacyPolicyState, ctx_for(&console_actor(), "migrate-again"), rt(T1, &[])).await.unwrap().legacy_report.unwrap();
    assert_eq!(again.scanned, 2);
    assert_eq!(again.migrated, 0);
    assert_eq!(again.already_migrated, 2);
    assert_eq!(again.audits.len(), 2);

    let audits = engine.promotion(MemoryPromotionRequest::ListLegacyPolicyAudits { legacy_status: Some("candidate".into()) }, ctx_for(&console_actor(), "audit-list"), rt(T1, &[])).await.unwrap().legacy_audits.unwrap();
    assert_eq!(audits.len(), 2);
    let denied_audits = engine.promotion(MemoryPromotionRequest::ListLegacyPolicyAudits { legacy_status: None }, ctx("not-console-list"), rt(T1, &[])).await.unwrap_err();
    assert_eq!(denied_audits.code, DomainErrorCode::Forbidden);

    let decisions = engine.promotion(MemoryPromotionRequest::ListDecisions { filter: PolicyDecisionFilter { kind: Some(PolicyDecisionKind::LegacyMigration), ..Default::default() } }, ctx("legacy-decisions"), rt(T1, &[])).await.unwrap().decisions.unwrap();
    assert_eq!(decisions.len(), 2);
    assert_eq!(decisions[0].decision_code, "legacy_candidate_migrated");
    assert_eq!(decisions[0].trigger_kind, "legacy_migration");
    assert_eq!(decisions[0].kind, PolicyDecisionKind::LegacyMigration);

    // The one-shot reclassification is an audit snapshot: it never rewrites the legacy status.
    let got = engine.govern(MemoryGovernRequest::Get { id: record1.clone() }, ctx("get"), rt(T1, &[])).await.unwrap();
    assert_eq!(got.record.unwrap().status, MemoryStatus::Candidate);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn clarification_gate_terminal_outcomes_and_unconfirmed_expiry_release_the_block() {
    let (_dir, engine) = open("gate-terminal").await;

    // blocked (no) is not consent, but it is terminal: it no longer blocks later evidence and frees the task tree budget.
    let record = seed_candidate(&engine, "gblocked").await;
    let created = engine.promotion(MemoryPromotionRequest::RequestClarificationGate { input: ClarificationGateRequest { never_ask: Some(false), expires_at: Some(T3.into()), ..gate_request(&record, "tree-blocked") } }, ctx("gate-blocked-create"), rt(T0, &["cgate_b1", "pdec_b1"])).await.unwrap().clarification_request.unwrap();
    assert!(created.created);
    let blocked = engine.promotion(MemoryPromotionRequest::RespondClarificationGate { id: "cgate_b1".into(), input: ClarificationGateResponseInput { kind: ClarificationGateResponseKind::No, text_ref: None } }, ctx("respond-no"), rt(T0, &["pdec_b2"])).await.unwrap().clarification_gate.unwrap();
    assert_eq!(blocked.resolution, ClarificationGateResolution::Blocked);
    let allowed = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input(&record, PromotionEvidenceKind::VerificationPass, "indep-b1", Some("path-b1")) }, ctx("blocked-allowed"), rt(T1, &["pev_b1", "pdec_b3"])).await.unwrap().evidence_result.unwrap();
    assert!(allowed.applied);
    assert_eq!(allowed.decision.decision_code, "promoted_to_provisional");
    assert_eq!(allowed.record.status, MemoryStatus::Candidate);
    let recreated = engine.promotion(MemoryPromotionRequest::RequestClarificationGate { input: ClarificationGateRequest { never_ask: Some(false), expires_at: Some(T3.into()), ..gate_request(&record, "tree-blocked") } }, ctx("gate-blocked-recreate"), rt(T1, &["cgate_b2", "pdec_b4"])).await.unwrap().clarification_request.unwrap();
    assert!(recreated.created, "a blocked gate no longer consumes the one-gate task tree budget");

    // unconfirmed blocks only while its validity window is live; after expiry it stops blocking (it never consents).
    let record2 = seed_candidate(&engine, "gunconfirmed").await;
    let created2 = engine.promotion(MemoryPromotionRequest::RequestClarificationGate { input: ClarificationGateRequest { never_ask: Some(false), expires_at: Some(T3.into()), ..gate_request(&record2, "tree-unconfirmed") } }, ctx("gate-unconfirmed-create"), rt(T0, &["cgate_u1", "pdec_u1"])).await.unwrap().clarification_request.unwrap();
    assert!(created2.created);


    let unconfirmed = engine.promotion(MemoryPromotionRequest::RespondClarificationGate { id: "cgate_u1".into(), input: ClarificationGateResponseInput { kind: ClarificationGateResponseKind::Unknown, text_ref: None } }, ctx("respond-unknown"), rt(T0, &["pdec_u2"])).await.unwrap().clarification_gate.unwrap();
    assert_eq!(unconfirmed.resolution, ClarificationGateResolution::Unconfirmed);
    let still_denied = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input(&record2, PromotionEvidenceKind::VerificationPass, "indep-u1", Some("path-u1")) }, ctx("unconfirmed-live"), rt(T1, &["pev_u1", "pdec_u3"])).await.unwrap().evidence_result.unwrap();
    assert!(!still_denied.applied);
    assert_eq!(still_denied.decision.decision_code, "clarification_gate_unconfirmed");
    let allowed_after_window = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input(&record2, PromotionEvidenceKind::VerificationPass, "indep-u2", Some("path-u2")) }, ctx("unconfirmed-expired-window"), rt(T4, &["pev_u2", "pdec_u4"])).await.unwrap().evidence_result.unwrap();
    assert!(allowed_after_window.applied);
    assert_eq!(allowed_after_window.decision.decision_code, "promoted_to_provisional");
    let state = engine.promotion(MemoryPromotionRequest::GetPolicyState { memory_version_id: record2.clone() }, ctx("state-unconfirmed"), rt(T4, &[])).await.unwrap().policy_state.unwrap();
    assert_eq!(state.evidence_tier, MemoryEvidenceTier::Provisional);
    assert!(!state.recall_eligible, "evidence-tier promotion of an unconfirmed candidate is still not recall eligible");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn legacy_policy_migration_scales_beyond_32_rows_without_host_ids() {
    let (_dir, engine) = open("legacy-many").await;
    for index in 0..40 {
        let id = seed_candidate(&engine, &format!("bulk{index}")).await;
        assert!(id.starts_with("mem_bulk"));
    }
    // No host identifiers are supplied: migration derives per-row decision ids itself, so a
    // ledger larger than the old hard-coded 32-id pool no longer rolls back.
    let report = engine.promotion(MemoryPromotionRequest::MigrateLegacyPolicyState, ctx_for(&console_actor(), "migrate-many"), rt(T0, &[])).await.unwrap().legacy_report.unwrap();
    assert_eq!(report.scanned, 40);
    assert_eq!(report.migrated, 40);
    assert_eq!(report.already_migrated, 0);
    assert_eq!(report.audits.len(), 40);
    let decisions = engine.promotion(MemoryPromotionRequest::ListDecisions { filter: PolicyDecisionFilter { kind: Some(PolicyDecisionKind::LegacyMigration), limit: Some(100), ..Default::default() } }, ctx_for(&console_actor(), "migrate-many-decisions"), rt(T0, &[])).await.unwrap().decisions.unwrap();
    assert_eq!(decisions.len(), 40);
    let ids: std::collections::HashSet<&str> = decisions.iter().map(|decision| decision.id.as_str()).collect();
    assert_eq!(ids.len(), 40, "derived legacy decision ids are unique");
    let again = engine.promotion(MemoryPromotionRequest::MigrateLegacyPolicyState, ctx_for(&console_actor(), "migrate-many-again"), rt(T1, &[])).await.unwrap().legacy_report.unwrap();
    assert_eq!(again.migrated, 0);
    assert_eq!(again.already_migrated, 40);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn version_refs_from_policy_decisions_round_trip_into_promotion_inputs() {
    let (_dir, engine) = open("version-ref").await;
    let record_id = seed_candidate(&engine, "version-ref").await;

    let first = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input(&record_id, PromotionEvidenceKind::VerificationPass, "indep-a", Some("path-a")) }, ctx("vr-ev-1"), rt(T0, &["pev_vr1", "pdec_vr1"])).await.unwrap().evidence_result.unwrap();
    let from_version = first.decision.from_version_id.clone().expect("decision carries fromVersionId");
    let to_version = first.decision.to_version_id.clone().expect("decision carries toVersionId");
    assert_eq!(from_version, "mem_version-ref@r1");
    assert_eq!(to_version, "mem_version-ref@r2");

    // Feeding the decision's toVersionId back into record-evidence is accepted and resolves to the
    // current revision of the commitment.
    let second = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input(&to_version, PromotionEvidenceKind::VerificationPass, "indep-b", Some("path-b")) }, ctx("vr-ev-2"), rt(T1, &["pev_vr2", "pdec_vr2"])).await.unwrap().evidence_result.unwrap();
    assert_eq!(second.decision.decision_code, "promoted_to_established");
    assert_eq!(second.evidence.memory_version_id, record_id, "evidence is stored against the canonical commitment id");
    let duplicate = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input(&to_version, PromotionEvidenceKind::VerificationPass, "indep-b", Some("path-b")) }, ctx("vr-ev-dup"), rt(T1, &[])).await.unwrap().evidence_result.unwrap();
    assert!(duplicate.duplicate, "the @rN form dedupes with the same bare-id evidence");

    // get-policy-state accepts an existing revision ref (current or older) and returns the
    // current state with the canonical id; an unknown revision or unknown record resolves to none.
    for existing_ref in [to_version.clone(), from_version.clone()] {
        let state = engine.promotion(MemoryPromotionRequest::GetPolicyState { memory_version_id: existing_ref.clone() }, ctx("vr-state"), rt(T1, &[])).await.unwrap().policy_state.unwrap_or_else(|| panic!("policy state for existing {existing_ref}"));
        assert_eq!(state.memory_version_id, record_id);
        assert_eq!(state.evidence_tier, MemoryEvidenceTier::Established);
        assert!(!state.recall_eligible, "an unconfirmed candidate stays non-actionable");
    }
    for missing in ["mem_version-ref@r999".to_string(), "missing_record@r1".to_string()] {
        let none = engine.promotion(MemoryPromotionRequest::GetPolicyState { memory_version_id: missing.clone() }, ctx("vr-state-none"), rt(T1, &[])).await.unwrap().policy_state;
        assert!(none.is_none(), "no policy state for {missing}");
    }

    // A stale revision and a non-existent revision are rejected on record-evidence.
    let stale = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input(&from_version, PromotionEvidenceKind::VerificationPass, "indep-c", Some("path-c")) }, ctx("vr-stale"), rt(T2, &[])).await.unwrap_err();
    assert_eq!(stale.code, DomainErrorCode::MemoryInvalidTransition);
    let unknown_revision = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input("mem_version-ref@r999", PromotionEvidenceKind::VerificationPass, "indep-d", Some("path-d")) }, ctx("vr-missing-rev"), rt(T2, &[])).await.unwrap_err();
    assert_eq!(unknown_revision.code, DomainErrorCode::MemoryNotFound);
    let unknown_record = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: evidence_input("missing_record@r1", PromotionEvidenceKind::VerificationPass, "indep-e", Some("path-e")) }, ctx("vr-missing-id"), rt(T2, &[])).await.unwrap_err();
    assert_eq!(unknown_record.code, DomainErrorCode::MemoryNotFound);

    // list filters accept the @rN form and compare against the canonical stored id.
    let listed = engine.promotion(MemoryPromotionRequest::ListEvidence { filter: PolicyEvidenceFilter { memory_version_id: Some(to_version.clone()), ..Default::default() } }, ctx("vr-list-ev"), rt(T2, &[])).await.unwrap().evidence_list.unwrap();
    assert_eq!(listed.len(), 2);
    assert!(listed.iter().any(|evidence| evidence.independence_key == "indep-b"));
    let decisions = engine.promotion(MemoryPromotionRequest::ListDecisions { filter: PolicyDecisionFilter { memory_version_id: Some(to_version.clone()), ..Default::default() } }, ctx("vr-list-dec"), rt(T2, &[])).await.unwrap().decisions.unwrap();
    assert_eq!(decisions.len(), 2);
    engine.close().await.unwrap();
}


