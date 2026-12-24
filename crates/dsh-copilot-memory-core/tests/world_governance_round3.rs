//! Round-3 world governance: conflict decisions write back to memory governance/validity.
use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::memory::{MemoryGovernRequest, MemoryKind, MemoryPolicyRequest, MemoryRecallRequest, MemoryRememberRequest, MemoryStatus, RememberInput};
use dsh_copilot_contracts::memory_credit::{MemoryCreditRequest, RecallReceiptContext, RecallSurface};
use dsh_copilot_contracts::memory_world::*;
use dsh_copilot_contracts::memory_evaluation::*;
use dsh_copilot_contracts::memory_verification::*;
use dsh_copilot_contracts::memory_promotion::{MemoryPromotionRequest, MemoryGovernance, MemoryValidity, PolicyDecisionFilter, PolicyDecisionKind};
use dsh_copilot_contracts::ports::VerificationCommands;
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};
use std::sync::Mutex;
use serde_json::Value;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

const T0: &str = "2026-03-01T00:00:00.000Z";

fn tmp(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-g3-{label}-{}-{nonce}", std::process::id()));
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
            ScopeRef { kind: ScopeKind::Task, id: "task-1".into() },
        ],
        is_subagent: false, agent_id: None, cwd: None, roles: vec!["owner".into()],
    }
}

fn foreign_actor() -> Actor {
    Actor {
        principal: Principal { id: "other".into(), kind: PrincipalKind::User },
        scopes: vec![ScopeRef { kind: ScopeKind::Project, id: "proj-beta".into() }],
        is_subagent: false, agent_id: None, cwd: None, roles: vec!["user".into()],
    }
}

fn ctx_for(actor: &Actor) -> CallCtx {
    CallCtx { actor: actor.clone(), purpose: CallPurpose::Tool, request_id: "req".into(), deadline: None, signal: None }
}
fn ctx() -> CallCtx { ctx_for(&actor()) }
fn rt(now: &str, ids: &[&str]) -> CallRuntime {
    CallRuntime { now: Some(now.into()), ids: Some(ids.iter().map(|id| id.to_string()).collect()), ..Default::default() }
}
fn project() -> ScopeRef { ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() } }

async fn open(label: &str) -> (PathBuf, MemoryEngine) {
    let dir = tmp(label);
    let engine = MemoryEngine::open(dir.join("memory.sqlite"), OpenOptions { busy_timeout_ms: Some(500), readers: Some(2), ..Default::default() }).await.unwrap();
    (dir, engine)
}

async fn remember_active(engine: &MemoryEngine, content: &str, id: &str) -> String {
    let auxiliary = format!("ev_aux_{id}");
    let remembered = engine.remember(
        MemoryRememberRequest::Candidate { input: RememberInput {
            content: content.into(), kind: MemoryKind::Fact, scope: project(),
            evidence_refs: None, predicate: None, confidence: Some(0.9),
        } },
        ctx(), rt("2026-03-01T00:00:01.000Z", &[&auxiliary, id]),
    ).await.unwrap();
    let record = remembered.record.expect("candidate record") ;
    assert_eq!(record.id, id);
    let confirmed = engine.govern(
        MemoryGovernRequest::Confirm { id: id.to_string(), reason: "confirmed in round-3 test".into(), expected_rev: Some(record.rev.unwrap_or(1)) },
        ctx(), rt("2026-03-01T00:00:02.000Z", &[]),
    ).await.unwrap();
    assert_eq!(confirmed.record.unwrap().status, MemoryStatus::Active);
    id.to_string()
}

fn claim(reference: &str, authority: &str) -> ConflictClaimInput {
    ConflictClaimInput { r#ref: reference.into(), claim: format!("claim {reference}"), authority_class: Some(authority.into()), ..Default::default() }
}

fn adjudication(kind: ConflictType, left: ConflictClaimInput, right: ConflictClaimInput) -> ConflictAdjudicationInput {
    ConflictAdjudicationInput { r#type: kind, scope: project(), task_id: None, claims: vec![left, right], relation: None, evidence_refs: vec![], experiment_ref: None, create_experiment: None, allowed_command_id: None, discriminating_test: None, expected_if_true: None, expected_if_false: None, budget: None, apply: None }
}

async fn govern_record(engine: &MemoryEngine, id: &str) -> dsh_copilot_contracts::memory::MemoryGovernResult {
    engine.govern(MemoryGovernRequest::Get { id: id.into() }, ctx(), rt(T0, &[])).await.unwrap()
}

fn assert_audit_decision(govern: &dsh_copilot_contracts::memory::MemoryGovernResult, code: &str) {
    let audit = govern.audit.as_ref().expect("govern audit is returned");
    assert!(audit.iter().any(|entry| entry.get("decisionCode").and_then(Value::as_str) == Some(code) && entry.get("actor").and_then(Value::as_str) == Some("policy_engine")), "missing policy-engine audit {code}: {audit:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn conflict_winner_persists_decisions_and_applies_governance_validity() {
    let (dir, engine) = open("winner").await;
    let keep = remember_active(&engine, "prefer tabs for indentation", "rec_keep").await;
    let loser = remember_active(&engine, "prefer spaces for indentation", "rec_lose").await;
    let conflict = engine.world(
        MemoryWorldRequest::AdjudicateConflict { input: adjudication(ConflictType::Normative, claim(&keep, "host_policy"), claim(&loser, "user_directive")) },
        // Only the conflict case id comes from the host: decision ids are derived deterministically.
        ctx(), rt("2026-03-01T00:00:03.000Z", &["conf_w"]),
    ).await.unwrap().conflict.unwrap();
    assert_eq!(conflict.conflict_case.id, "conf_w");
    assert_eq!(conflict.adjudication.outcome, ConflictOutcome::Winner);
    assert_eq!(conflict.decisions.len(), 1, "the deterministic winner demotes exactly the stored loser");
    let decision = &conflict.decisions[0];
    assert_eq!(decision.get("id").and_then(Value::as_str), Some("pdec_conflict:conf_w:1"));
    assert_eq!(decision.get("triggerKind").and_then(Value::as_str), Some("conflict_adjudication"));
    assert_eq!(decision.get("triggerRef").and_then(Value::as_str), Some("conf_w"));
    assert_eq!(decision.get("decisionCode").and_then(Value::as_str), Some("superseded_by_conflict_adjudication"));
    // `superseded` is not a MemoryGovernance value: the audit row records retired governance
    // and invalidated validity while the commitment keeps its own `superseded` status.
    assert_eq!(decision.get("toGovernance").and_then(Value::as_str), Some("retired"));
    assert_eq!(decision.get("fromGovernance").and_then(Value::as_str), Some("active"));
    assert_eq!(decision.get("fromValidity").and_then(Value::as_str), Some("current"));
    assert_eq!(decision.get("toValidity").and_then(Value::as_str), Some("invalidated"));
    assert_eq!(decision.get("applied").and_then(Value::as_bool), Some(true));
    assert_eq!(decision.get("logicalId").and_then(Value::as_str), Some(loser.as_str()));
    let loser_view = govern_record(&engine, &loser).await;
    let record = loser_view.record.as_ref().unwrap();
    assert_eq!(record.status, MemoryStatus::Superseded);
    assert_eq!(record.valid_to.as_deref(), Some("2026-03-01T00:00:03.000Z"));
    assert!(!record.actionable);
    assert_audit_decision(&loser_view, "superseded_by_conflict_adjudication");
    let keep_view = govern_record(&engine, &keep).await;
    assert_eq!(keep_view.record.as_ref().unwrap().status, MemoryStatus::Active, "the winner is not silently confirmed or rewritten");
    let policy_audit = engine.policy(MemoryPolicyRequest::AuditPolicy { limit: Some(20) }, ctx(), rt(T0, &[])).await.unwrap().audit.unwrap();
    assert!(policy_audit.iter().any(|entry| entry.get("id").and_then(Value::as_str) == Some("pdec_conflict:conf_w:1") && entry.get("triggerRef").and_then(Value::as_str) == Some("conf_w") && entry.get("logicalId").and_then(Value::as_str) == Some(loser.as_str()) && entry.get("applied").and_then(Value::as_i64) == Some(1)), "policy_decisions persistence: {policy_audit:?}");
    // The typed promotion read path must agree with the writeback: legal enum values only.
    let typed = engine.promotion(MemoryPromotionRequest::ListDecisions { filter: PolicyDecisionFilter { trigger_kind: Some("conflict_adjudication".into()), ..Default::default() } }, ctx(), rt(T0, &[])).await.unwrap().decisions.unwrap();
    assert_eq!(typed.len(), 1);
    let recorded = &typed[0];
    assert_eq!(recorded.id, "pdec_conflict:conf_w:1");
    assert_eq!(recorded.kind, PolicyDecisionKind::Demotion);
    assert_eq!(recorded.from_governance, Some(MemoryGovernance::Active));
    assert_eq!(recorded.to_governance, Some(MemoryGovernance::Retired));
    assert_eq!(recorded.from_validity, Some(MemoryValidity::Current));
    assert_eq!(recorded.to_validity, Some(MemoryValidity::Invalidated));
    assert_eq!(recorded.logical_id.as_deref(), Some(loser.as_str()));
    assert!(recorded.applied);
    engine.close().await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn conflict_tie_marks_both_stored_claims_disputed_without_confirming_either() {
    let (dir, engine) = open("tie").await;
    let a = remember_active(&engine, "prefer concise explanations", "rec_tie_a").await;
    let b = remember_active(&engine, "prefer detailed explanations", "rec_tie_b").await;
    let tie = engine.world(
        MemoryWorldRequest::AdjudicateConflict { input: adjudication(ConflictType::Normative, claim(&a, "user_preference"), claim(&b, "user_preference")) },
        // A tie needs two decisions but only one host id (the conflict case).
        ctx(), rt("2026-03-01T00:00:03.000Z", &["conf_t"]),
    ).await.unwrap().conflict.unwrap();
    assert_eq!(tie.adjudication.outcome, ConflictOutcome::Tie);
    assert_eq!(tie.decisions.len(), 2, "both parallel preferences are retained and marked conflicted");
    for (index, id) in [a.as_str(), b.as_str()].into_iter().enumerate() {
        let decision_id = format!("pdec_conflict:conf_t:{index}");
        let decision = tie.decisions.iter().find(|entry| entry.get("id").and_then(Value::as_str) == Some(decision_id.as_str())).expect("derived decision id");
        assert_eq!(decision.get("logicalId").and_then(Value::as_str), Some(id));
        assert_eq!(decision.get("decisionCode").and_then(Value::as_str), Some("conflict_preference_tie_retained_both_marked_conflict"));
        assert_eq!(decision.get("toGovernance").and_then(Value::as_str), Some("disputed"));
        assert_eq!(decision.get("fromGovernance").and_then(Value::as_str), Some("active"));
        let view = govern_record(&engine, id).await;
        let record = view.record.as_ref().unwrap();
        assert_eq!(record.status, MemoryStatus::Disputed);
        assert_eq!(record.valid_to, None, "a dispute does not close the validity window");
        assert_eq!(record.flags.disputed, true);
        assert!(!record.actionable, "a disputed record is not actionable as a confirmed active fact");
        assert_audit_decision(&view, "conflict_preference_tie_retained_both_marked_conflict");
    }
    let typed = engine.promotion(MemoryPromotionRequest::ListDecisions { filter: PolicyDecisionFilter { trigger_kind: Some("conflict_adjudication".into()), ..Default::default() } }, ctx(), rt(T0, &[])).await.unwrap().decisions.unwrap();
    assert_eq!(typed.len(), 2);
    assert!(typed.iter().all(|decision| decision.to_governance == Some(MemoryGovernance::Disputed) && decision.from_governance == Some(MemoryGovernance::Active)));
    engine.close().await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn conflict_writeback_respects_learning_pause_acl_and_does_not_fabricate_missing_targets() {
    let (dir, engine) = open("gates").await;
    let a = remember_active(&engine, "deploy uses blue green", "rec_gate_a").await;
    let b = remember_active(&engine, "deploy uses canary", "rec_gate_b").await;
    // Unrelated hidden record used only by a foreign actor: it must never be modified.
    let foreign_input = adjudication(ConflictType::Normative, claim(&a, "host_policy"), claim(&b, "user_directive"));
    let mut foreign_input = foreign_input;
    foreign_input.scope = ScopeRef { kind: ScopeKind::Project, id: "proj-beta".into() };
    let foreign = engine.world(MemoryWorldRequest::AdjudicateConflict { input: foreign_input }, ctx_for(&foreign_actor()), rt("2026-03-01T00:00:03.000Z", &["conf_foreign"] )).await.unwrap().conflict.unwrap();
    assert!(foreign.decisions.is_empty(), "hidden record ids are not writable or even resolved");
    assert_eq!(govern_record(&engine, &a).await.record.unwrap().status, MemoryStatus::Active);
    assert_eq!(govern_record(&engine, &b).await.record.unwrap().status, MemoryStatus::Active);

    engine.policy(MemoryPolicyRequest::ControlApply { kind: "learning".into(), paused: true, scope: Some(project()), ttl_ms: None }, ctx(), rt("2026-03-01T00:00:04.000Z", &["mctl_pause_g3"])).await.unwrap();
    let paused = engine.world(
        MemoryWorldRequest::AdjudicateConflict { input: adjudication(ConflictType::Normative, claim(&a, "host_policy"), claim(&b, "user_directive")) },
        ctx(), rt("2026-03-01T00:00:05.000Z", &["conf_paused"]),
    ).await.unwrap().conflict.unwrap();
    assert!(paused.decisions.is_empty(), "learning pause defers governance transitions");
    assert_eq!(govern_record(&engine, &b).await.record.unwrap().status, MemoryStatus::Active, "paused adjudication leaves records untouched");
    let after_pause_audit = engine.policy(MemoryPolicyRequest::AuditPolicy { limit: Some(20) }, ctx(), rt(T0, &[])).await.unwrap().audit.unwrap();
    assert!(!after_pause_audit.iter().any(|entry| entry.get("triggerRef").and_then(Value::as_str) == Some("conf_paused")), "no policy decision is fabricated while paused");
    engine.policy(MemoryPolicyRequest::ControlApply { kind: "learning".into(), paused: false, scope: Some(project()), ttl_ms: None }, ctx(), rt("2026-03-01T00:00:06.000Z", &["mctl_resume_g3"])).await.unwrap();
    let resumed = engine.world(
        MemoryWorldRequest::AdjudicateConflict { input: adjudication(ConflictType::Normative, claim(&a, "host_policy"), claim(&b, "user_directive")) },
        ctx(), rt("2026-03-01T00:00:07.000Z", &["conf_resumed"]),
    ).await.unwrap().conflict.unwrap();
    assert_eq!(resumed.decisions.len(), 1);
    assert_eq!(govern_record(&engine, &b).await.record.unwrap().status, MemoryStatus::Superseded);
    engine.close().await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn conflict_temporal_winner_closes_old_validity_window_at_the_resolved_instant() {
    let (dir, engine) = open("temporal").await;
    let old = remember_active(&engine, "database engine is sqlite", "rec_old").await;
    let new = remember_active(&engine, "fresh database engine choice is postgres", "rec_new").await;
    let mut old_claim = claim(&old, "user_directive");
    old_claim.valid_from = Some("2026-01-01T00:00:00.000Z".into());
    old_claim.asserted_at = Some("2026-01-01T00:00:00.000Z".into());
    old_claim.subject = Some("database".into());
    old_claim.attribute = Some("engine".into());
    old_claim.is_new = Some(false);
    let mut new_claim = claim(&new, "user_directive");
    new_claim.valid_from = Some("2026-02-01T00:00:00.000Z".into());
    new_claim.asserted_at = Some("2026-02-01T00:00:00.000Z".into());
    new_claim.subject = Some("database".into());
    new_claim.attribute = Some("engine".into());
    new_claim.is_new = Some(true);
    let temporal = engine.world(
        MemoryWorldRequest::AdjudicateConflict { input: adjudication(ConflictType::Temporal, old_claim, new_claim) },
        ctx(), rt("2026-03-01T00:00:03.000Z", &["conf_tmp"]),
    ).await.unwrap().conflict.unwrap();
    assert_eq!(temporal.adjudication.outcome, ConflictOutcome::Winner);
    assert_eq!(temporal.decisions.len(), 1);
    assert_eq!(temporal.decisions[0].get("decisionCode").and_then(Value::as_str), Some("superseded_by_new_valid_observation"));
    let old_view = govern_record(&engine, &old).await;
    let old_record = old_view.record.unwrap();
    assert_eq!(old_record.status, MemoryStatus::Superseded);
    assert_eq!(old_record.valid_to.as_deref(), Some("2026-02-01T00:00:00.000Z"), "old window closes at the newer observation, not at adjudication time");
    assert_eq!(govern_record(&engine, &new).await.record.unwrap().status, MemoryStatus::Active);
    engine.close().await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}
fn prediction_input(resolver: &str, statement: &str, p: f64, deadline: &str, key: &str) -> WorldPredictionInput {
    WorldPredictionInput {
        scope: Some(project()), task_id: Some("task-1".into()), session_id: None,
        mode: Some(WorldPredictionMode::Prediction), statement: statement.into(),
        raw_probability: p, calibrated_probability: Some(p), resolution_rule: "unit tests pass".into(),
        resolver: resolver.into(), resolver_ref: None, deadline: deadline.into(), validation: None,
        question_key: Some(key.into()), question_version: Some("v1".into()), model_version: Some("m1".into()),
        rule_refs: vec![], hypothesis_refs: vec![], state_refs: vec![], evidence_refs: vec![],
        independence_key: None, calibration_split: None,
    }
}

fn verification_template() -> HostVerificationCommandTemplate {
    HostVerificationCommandTemplate {
        command_id: "unit-tests".into(), kind: VerificationCommandKind::Test,
        argv: vec!["cargo".into(), "test".into()], cwd: None,
        timeout_ms: Some(5000), output_cap: Some(200), max_concurrency: Some(1), description: Some("unit tests".into()),
    }
}

struct FakeVerificationPort {
    result: Mutex<Result<HostVerificationRunResult, dsh_copilot_contracts::error::DomainErrorInfo>>,
}

impl FakeVerificationPort {
    fn new(result: Result<HostVerificationRunResult, dsh_copilot_contracts::error::DomainErrorInfo>) -> Self {
        Self { result: Mutex::new(result) }
    }
}

impl VerificationCommands for FakeVerificationPort {
    async fn run(&self, _request: HostVerificationRunRequest, _ctx: CallCtx) -> Result<HostVerificationRunResult, dsh_copilot_contracts::error::DomainErrorInfo> {
        let mut guard = self.result.lock().unwrap();
        std::mem::replace(&mut *guard, Err(dsh_copilot_contracts::error::DomainErrorInfo {
            code: dsh_copilot_contracts::error::DomainErrorCode::HostPortFailed,
            message: "port exhausted".into(), retryable: true, details: None,
        }))
    }
}

fn verification_outcome(exit_code: Option<i64>) -> HostVerificationRunResult {
    HostVerificationRunResult {
        exit_code, started_at: "2026-03-01T00:00:01.000Z".into(), ended_at: "2026-03-01T00:00:02.000Z".into(),
        output: "verification output".into(), output_hash: None,
        workspace_fingerprint: Some("fp-g3".into()), commit: Some("abc123".into()),
        host_service_version: Some("host-verification/1".into()),
    }
}

async fn get_prediction(engine: &MemoryEngine, id: &str) -> WorldPrediction {
    engine.world(MemoryWorldRequest::GetPrediction { id: id.into() }, ctx(), rt(T0, &[])).await.unwrap().prediction.unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn verification_run_pass_fail_and_timeout_settle_predictions_honestly_and_idempotently() {
    let (dir, engine) = open("auto-verify").await;
    let project_dir = dir.join("project");
    std::fs::create_dir_all(&project_dir).unwrap();
    engine.verification(
        MemoryVerificationRequest::RegisterScopeRoot { input: VerificationScopeRootInput { scope: project(), root_dir: project_dir.to_string_lossy().to_string() } },
        ctx(), rt(T0, &[]),
    ).await.unwrap();
    let direct = VerificationRunInput {
        contract_id: None, command: verification_template(), cwd: Some(project_dir.to_string_lossy().to_string()),
        timeout_ms: None, output_cap: None, task_id: Some("task-1".into()), outcome_ref: None,
    };

    let pass_pred = engine.world(MemoryWorldRequest::RegisterPrediction { input: prediction_input("verification", "verification pass settles the deploy prediction", 0.8, "2026-03-10T00:00:00.000Z", "auto_verify") }, ctx(), rt("2026-03-01T00:00:00.000Z", &["pred_pass"])).await.unwrap().prediction.unwrap();
    let pass_port = FakeVerificationPort::new(Ok(verification_outcome(Some(0))));
    let pass_run = engine.verification_run(direct.clone(), ctx(), rt("2026-03-01T00:00:03.000Z", &["vrun_pass", "vaud_pass"]), None, Some(&pass_port)).await.unwrap();
    let pass_id = pass_run.run.unwrap().id;
    let settled = get_prediction(&engine, &pass_pred.id).await;
    assert_eq!(settled.status, WorldPredictionStatus::ObservedTrue);
    assert_eq!(settled.observed_true, Some(true));
    assert_eq!(settled.verification_run_id.as_deref(), Some(pass_id.as_str()));
    assert_eq!(settled.outcome_ref, None);
    assert_eq!(settled.settled_at.as_deref(), Some("2026-03-01T00:00:03.000Z"));
    assert!((settled.brier.unwrap() - 0.04).abs() < 1e-12, "brier uses calibrated p=0.8 against y=1");
    assert!((settled.raw_brier.unwrap() - 0.04).abs() < 1e-12);
    assert!(!settled.active && !settled.is_fact && !settled.is_instruction);

    // Explicit process-predictions by verificationRunId is idempotent: the already terminal row is untouched.
    let replay = engine.world(MemoryWorldRequest::ProcessPredictions { options: WorldPredictionProcessOptions { limit: None, verification_run_id: Some(pass_id.clone()), task_outcome_id: None } }, ctx(), rt("2026-03-01T00:00:04.000Z", &[])).await.unwrap().process.unwrap();
    assert!(replay.settled.is_empty() && replay.unscorable.is_empty(), "a terminal prediction is not settled twice");
    let after_replay = get_prediction(&engine, &pass_pred.id).await;
    assert_eq!(after_replay.settled_at, settled.settled_at);
    assert_eq!(after_replay.brier, settled.brier);

    let fail_pred = engine.world(MemoryWorldRequest::RegisterPrediction { input: prediction_input("verification", "verification failure refutes the deploy prediction", 0.8, "2026-03-10T00:00:00.000Z", "auto_verify_fail") }, ctx(), rt("2026-03-01T00:00:05.000Z", &["pred_fail"])).await.unwrap().prediction.unwrap();
    let fail_port = FakeVerificationPort::new(Ok(verification_outcome(Some(1))));
    let fail_run = engine.verification_run(direct.clone(), ctx(), rt("2026-03-01T00:00:06.000Z", &["vrun_fail", "vaud_fail"]), None, Some(&fail_port)).await.unwrap();
    let fail_id = fail_run.run.unwrap().id;
    let failed = get_prediction(&engine, &fail_pred.id).await;
    assert_eq!(failed.status, WorldPredictionStatus::ObservedFalse);
    assert_eq!(failed.observed_true, Some(false));
    assert_eq!(failed.verification_run_id.as_deref(), Some(fail_id.as_str()));
    assert!((failed.brier.unwrap() - 0.64).abs() < 1e-12, "brier uses p=0.8 against y=0");

    let timeout_pred = engine.world(MemoryWorldRequest::RegisterPrediction { input: prediction_input("verification", "verification timeout must not be reported as refuted", 0.8, "2026-03-10T00:00:00.000Z", "auto_verify_timeout") }, ctx(), rt("2026-03-01T00:00:07.000Z", &["pred_timeout"])).await.unwrap().prediction.unwrap();
    let timeout_port = FakeVerificationPort::new(Err(dsh_copilot_contracts::error::DomainErrorInfo {
        code: dsh_copilot_contracts::error::DomainErrorCode::DeadlineExceeded,
        message: "timed out".into(), retryable: true, details: None,
    }));
    let timeout_run = engine.verification_run(direct.clone(), ctx(), rt("2026-03-01T00:00:08.000Z", &["vrun_timeout", "vaud_timeout"]), None, Some(&timeout_port)).await.unwrap();
    assert_eq!(timeout_run.outcome_class, TaskOutcomeClass::Timeout);
    let timeout_id = timeout_run.run.unwrap().id;
    let timed_out = get_prediction(&engine, &timeout_pred.id).await;
    assert_eq!(timed_out.status, WorldPredictionStatus::Unscorable);
    assert_eq!(timed_out.observed_true, None, "a timeout is not an observed false");
    assert_eq!(timed_out.brier, None);
    assert_eq!(timed_out.verification_run_id.as_deref(), Some(timeout_id.as_str()));
    assert_eq!(timed_out.settled_at.as_deref(), Some("2026-03-01T00:00:08.000Z"));

    // Explicit verificationRunId processing of an open prediction when no run row exists is honest.
    let missing = engine.world(MemoryWorldRequest::ProcessPredictions { options: WorldPredictionProcessOptions { limit: None, verification_run_id: Some("vrun_missing".into()), task_outcome_id: None } }, ctx(), rt("2026-03-01T00:00:09.000Z", &[])).await.unwrap().process.unwrap();
    assert!(missing.skipped.iter().any(|entry| entry == "verification_run_not_found"));
    assert!(missing.settled.is_empty() && missing.unscorable.is_empty());
    engine.close().await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn task_outcome_write_auto_settles_matching_predictions_and_leaves_others_open() {
    let (dir, engine) = open("auto-outcome").await;
    let mut matched_input = prediction_input("task_outcome", "verified task outcome settles this prediction", 0.9, "2026-03-10T00:00:00.000Z", "auto_outcome_subject");
    matched_input.scope = Some(ScopeRef { kind: ScopeKind::Task, id: "task-1".into() });
    let matched = engine.world(MemoryWorldRequest::RegisterPrediction { input: matched_input }, ctx(), rt("2026-03-01T00:00:01.000Z", &["pred_outcome"])).await.unwrap().prediction.unwrap();
    let other = engine.world(MemoryWorldRequest::RegisterPrediction { input: prediction_input("some_other_resolver", "unrelated resolver stays open", 0.5, "2026-03-10T00:00:00.000Z", "auto_outcome_other") }, ctx(), rt("2026-03-01T00:00:01.000Z", &["pred_other"])).await.unwrap().prediction.unwrap();
    let input = EvaluateTaskInput {
        task_id: "task-1".into(), goal_spec_id: None, batch_id: Some("batch-g3".into()), session_id: Some("sess-alpha".into()),
        turn: None, terminal_outcome: "completed".into(), outcome_class: TaskOutcomeClass::VerifiedSuccess,
        stop_reason: Some("completed".into()), ended_at: Some("2026-03-01T00:00:02.000Z".into()), end_seq: None,
        observations: vec![], tokens: TokenUsage::default(), harm: HarmObservation::default(), wall_ms: None,
        assessor_version: None, rubric_version: None, force: false,
    };
    let evaluated = engine.evaluation(
        MemoryEvaluationRequest::EvaluateTask { input },
        ctx(), rt("2026-03-01T00:00:02.000Z", &["batch_g3_unused", "prog_g3", "traj_g3", "outcome_g3", "strategy_g3", "evalrun_g3"]),
    ).await.unwrap().evaluate.unwrap();
    assert_eq!(evaluated.outcome.outcome_class, TaskOutcomeClass::VerifiedSuccess);
    let settled = get_prediction(&engine, &matched.id).await;
    assert_eq!(settled.status, WorldPredictionStatus::ObservedTrue);
    assert_eq!(settled.outcome_ref.as_deref(), Some(evaluated.outcome.id.as_str()));
    assert_eq!(settled.verification_run_id, None);
    assert_eq!(settled.settled_at.as_deref(), Some("2026-03-01T00:00:02.000Z"));
    assert!((settled.brier.unwrap() - 0.01).abs() < 1e-12);
    let untouched = get_prediction(&engine, &other.id).await;
    assert_eq!(untouched.status, WorldPredictionStatus::Open, "a non-matching resolver is never settled");

    // Replaying the same task outcome id via process-predictions is idempotent and reports nothing twice.
    let replay = engine.world(MemoryWorldRequest::ProcessPredictions { options: WorldPredictionProcessOptions { limit: None, verification_run_id: None, task_outcome_id: Some(evaluated.outcome.id.clone()) } }, ctx(), rt("2026-03-01T00:00:03.000Z", &[])).await.unwrap().process.unwrap();
    assert!(replay.settled.is_empty() && replay.unscorable.is_empty());
    assert_eq!(get_prediction(&engine, &matched.id).await.observed_true, Some(true));
    engine.close().await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}
fn recall_request(query: &str, scopes: Vec<ScopeRef>, max_chars: Option<u32>) -> MemoryRecallRequest {
    MemoryRecallRequest {
        query: query.into(), scopes: Some(scopes), kinds: None,
        statuses: Some(vec![MemoryStatus::Active]), include_history: Some(false),
        limit: Some(5), max_chars, deep: Some(false), as_of: None,
        session_id: None,
    }
}

async fn calibrate_bucket(engine: &MemoryEngine, actor_ctx: &CallCtx, scope: &ScopeRef, key: &str, at: &str) {
    for (index, (task, p, observed)) in [("task-c1", 0.9, true), ("task-c1", 0.9, true), ("task-c2", 0.1, false), ("task-c2", 0.1, false)].into_iter().enumerate() {
        let mut input = prediction_input("verification", &format!("calibration sample {key} {index}"), p, "2026-03-10T00:00:00.000Z", key);
        input.scope = Some(scope.clone());
        input.task_id = Some(task.into());
        let id = format!("cal_{key}_{index}");
        let registered = engine.world(MemoryWorldRequest::RegisterPrediction { input }, actor_ctx.clone(), rt(at, &[id.as_str()])).await.unwrap().prediction.unwrap();
        engine.world(
            MemoryWorldRequest::SettlePrediction { id: registered.id, input: WorldPredictionSettlement { observed_true: observed, observed_at: None, outcome_ref: None, verification_run_id: None, intervention_contaminated: None, contaminated_reason: None, via: None } },
            actor_ctx.clone(), rt(at, &[]),
        ).await.unwrap();
    }
}

async fn open_prediction(engine: &MemoryEngine, actor_ctx: &CallCtx, scope: &ScopeRef, id: &str, key: &str, statement: &str, at: &str) -> WorldPrediction {
    let mut input = prediction_input("verification", statement, 0.7, "2026-03-10T00:00:00.000Z", key);
    input.scope = Some(scope.clone());
    input.calibrated_probability = Some(0.65);
    engine.world(MemoryWorldRequest::RegisterPrediction { input }, actor_ctx.clone(), rt(at, &[id])).await.unwrap().prediction.unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn recall_injects_calibrated_prediction_with_shared_budget_and_receipt() {
    let (dir, engine) = open("recall-basic").await;
    remember_active(&engine, "Widget deploy canary rollout requires verification before release", "rec_recall").await;
    calibrate_bucket(&engine, &ctx(), &project(), "recall_deploy", "2026-03-01T00:00:02.000Z").await;
    let open = open_prediction(&engine, &ctx(), &project(), "pred_recall_open", "recall_deploy", "Widget deploy canary forecast succeeds this week", "2026-03-01T00:00:03.000Z").await;
    let result = engine.recall_with_receipt(
        recall_request("widget deploy canary", vec![project()], None),
        Some(RecallReceiptContext { surface: RecallSurface::AutoCard, task_id: Some("task-1".into()), session_id: Some("sess-alpha".into()), turn: Some(1), step: None, scope: Some(project()), policy_version: None }),
        ctx(), rt("2026-03-01T00:00:05.000Z", &["recall_receipt_g3"]),
    ).await.unwrap();
    assert!(!result.items.is_empty(), "the normal active memory item is still recalled");
    let predictions = result.world_predictions.as_ref().expect("calibrated open prediction is injected");
    assert_eq!(predictions.len(), 1);
    assert_eq!(predictions[0].prediction_id, open.id);
    assert!(predictions[0].text.contains("pred_recall_open"));
    assert!(predictions[0].text.contains("prediction/open"));
    assert_eq!(predictions[0].chars, predictions[0].text.chars().count() as u32);
    let budget = result.budget.as_ref().unwrap();
    assert_eq!(budget.max_chars, 2400, "auto recall uses the shared 2400-char default");
    let expected_chars: u32 = result.items.iter().map(|item| item.excerpt.chars().count() as u32).sum::<u32>() + predictions[0].chars;
    assert_eq!(budget.used_chars, expected_chars, "memory excerpts and prediction text share usedChars");
    let expected_tokens: u32 = result.items.iter().map(|item| dsh_copilot_memory_core::retrieval::fts::estimate_tokens(&item.excerpt)).sum::<u32>()
        + dsh_copilot_memory_core::retrieval::fts::estimate_tokens(&predictions[0].text);
    assert_eq!(budget.used_tokens, expected_tokens, "memory and prediction tokens share usedTokens");
    assert!(budget.used_chars <= budget.max_chars && budget.used_tokens <= budget.max_tokens);
    assert_eq!(result.world_predictions.as_ref().unwrap().iter().filter(|prediction| prediction.prediction_id == open.id).count(), 1, "a prediction is injected at most once per card");
    let event_id = result.recall_event_id.clone().expect("receipt recorded");
    assert_eq!(event_id, "recall_receipt_g3");
    let receipts = engine.credit(MemoryCreditRequest::ListReceipts { filter: Default::default() }, ctx(), rt("2026-03-01T00:00:06.000Z", &[])).await.unwrap().receipts.unwrap();
    let receipt = receipts.into_iter().find(|entry| entry.recall_event_id == event_id).expect("recorded receipt is listable");
    assert!(receipt.injected.iter().any(|item| item.logical_id == "rec_recall" && item.record_kind.as_deref() != Some("world_prediction")));
    let prediction_item = receipt.injected.iter().find(|item| item.logical_id == open.id).expect("receipt records the injected prediction id");
    assert_eq!(prediction_item.record_kind.as_deref(), Some("world_prediction"));
    assert_eq!(prediction_item.region.as_deref(), Some("world_injection"));
    assert_eq!(prediction_item.rendered_chars, Some(predictions[0].chars));
    engine.close().await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn recall_gates_predictions_by_scope_pause_contamination_relevance_and_calibration() {
    let (dir, engine) = open("recall-gates").await;
    remember_active(&engine, "Widget deploy canary rollout requires verification before release", "rec_recall_gate").await;
    let gamma = ScopeRef { kind: ScopeKind::Project, id: "proj-gamma".into() };
    let mut dual = actor();
    dual.scopes.push(gamma.clone());
    let dual_ctx = ctx_for(&dual);

    calibrate_bucket(&engine, &ctx(), &project(), "gate_alpha", "2026-03-01T00:00:02.000Z").await;
    calibrate_bucket(&engine, &dual_ctx, &gamma, "gate_gamma", "2026-03-01T00:00:02.000Z").await;
    let alpha = open_prediction(&engine, &ctx(), &project(), "pred_alpha", "gate_alpha", "Widget deploy canary alpha forecast", "2026-03-01T00:00:03.000Z").await;
    let gamma_pred = open_prediction(&engine, &dual_ctx, &gamma, "pred_gamma", "gate_gamma", "Widget deploy canary gamma forecast", "2026-03-01T00:00:03.000Z").await;

    // Calibrated contamination and unrelated forecasts never inject.
    calibrate_bucket(&engine, &ctx(), &project(), "gate_contam", "2026-03-01T00:00:02.000Z").await;
    let contaminated = open_prediction(&engine, &ctx(), &project(), "pred_contam", "gate_contam", "Widget deploy canary contaminated forecast", "2026-03-01T00:00:03.000Z").await;
    engine.world(
        MemoryWorldRequest::MarkPredictionContaminated { id: contaminated.id.clone(), input: WorldPredictionContaminationInput { intervention_contaminated: Some(true), contaminated_reason: Some("operator intervened after injection".into()) } },
        ctx(), rt("2026-03-01T00:00:04.000Z", &[]),
    ).await.unwrap();
    calibrate_bucket(&engine, &ctx(), &project(), "gate_unrelated", "2026-03-01T00:00:02.000Z").await;
    let unrelated = open_prediction(&engine, &ctx(), &project(), "pred_unrelated", "gate_unrelated", "Zebra unrelated outcome forecast", "2026-03-01T00:00:03.000Z").await;

    let alpha_only = engine.recall(recall_request("widget deploy canary", vec![project()], None), ctx_for(&dual), rt("2026-03-01T00:00:05.000Z", &[])).await.unwrap();
    let ids: Vec<&str> = alpha_only.world_predictions.as_ref().unwrap().iter().map(|prediction| prediction.prediction_id.as_str()).collect();
    assert_eq!(ids, vec![alpha.id.as_str()], "only the calibrated, clean, relevant prediction in the requested scope injects");
    assert!(!ids.contains(&gamma_pred.id.as_str()), "a visible prediction in another project is excluded by the request's recall scopes");
    assert!(!alpha_only.items.is_empty(), "gate exclusions never hide normal memory recall");
    assert!(!alpha_only.world_predictions.as_ref().unwrap().iter().any(|prediction| prediction.prediction_id == unrelated.id), "irrelevant forecast is excluded");

    // The same prediction injects when the recall request explicitly includes its scope.
    let gamma_only = engine.recall(recall_request("widget deploy canary", vec![gamma.clone()], None), ctx_for(&dual), rt("2026-03-01T00:00:05.000Z", &[])).await.unwrap();
    let gamma_ids: Vec<&str> = gamma_only.world_predictions.as_ref().unwrap().iter().map(|prediction| prediction.prediction_id.as_str()).collect();
    assert_eq!(gamma_ids, vec![gamma_pred.id.as_str()]);
    assert!(gamma_only.items.is_empty(), "no normal memory record exists in the gamma scope");

    // pause:prediction on the project makes the forecast quota zero while memory recall still works.
    calibrate_bucket(&engine, &ctx(), &project(), "gate_paused", "2026-03-01T00:00:02.000Z").await;
    let paused_pred = open_prediction(&engine, &ctx(), &project(), "pred_paused", "gate_paused", "Widget deploy canary paused forecast", "2026-03-01T00:00:03.000Z").await;
    engine.policy(MemoryPolicyRequest::ControlApply { kind: "prediction".into(), paused: true, scope: Some(project()), ttl_ms: None }, ctx(), rt("2026-03-01T00:00:06.000Z", &["mctl_pause_prediction_g3"])).await.unwrap();
    let paused = engine.recall(recall_request("widget deploy canary", vec![project()], None), ctx(), rt("2026-03-01T00:00:07.000Z", &[])).await.unwrap();
    assert!(paused.world_predictions.is_none(), "a prediction-paused scope injects no forecasts");
    assert!(!paused.items.is_empty(), "prediction pause does not suppress normal memory items");
    assert!(!serde_json::to_string(&paused).unwrap().contains("paused forecast"));
    assert!(!serde_json::to_string(&paused).unwrap().contains(&paused_pred.id));
    assert!(paused.budget.as_ref().unwrap().used_chars < 2400);
    engine.close().await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn recall_budget_is_shared_between_memory_items_and_world_predictions() {
    let (dir, engine) = open("recall-budget").await;
    remember_active(&engine, "Widget deploy canary rollout requires verification before release", "rec_recall_budget").await;
    calibrate_bucket(&engine, &ctx(), &project(), "budget_key", "2026-03-01T00:00:02.000Z").await;
    let statement = "Widget deploy canary forecast with a deliberately long explanatory statement that still remains one single prediction line for shared budget accounting checks";
    open_prediction(&engine, &ctx(), &project(), "pred_budget", "budget_key", statement, "2026-03-01T00:00:03.000Z").await;
    let generous = engine.recall(recall_request("widget deploy canary", vec![project()], None), ctx(), rt("2026-03-01T00:00:05.000Z", &[])).await.unwrap();
    let item_chars: u32 = generous.items.iter().map(|item| item.excerpt.chars().count() as u32).sum();
    let prediction = generous.world_predictions.as_ref().unwrap()[0].clone();
    let full_chars = item_chars + prediction.chars;
    assert_eq!(generous.budget.as_ref().unwrap().used_chars, full_chars);
    assert!(full_chars <= 2400);

    // Leave one character less than the prediction needs after the memory item is packed first.
    let tight_budget = full_chars - 1;
    let tight = engine.recall(recall_request("widget deploy canary", vec![project()], Some(tight_budget)), ctx(), rt("2026-03-01T00:00:05.000Z", &[])).await.unwrap();
    assert_eq!(tight.items.len(), 1, "the normal memory item still fits its excerpt inside the shared budget");
    assert!(tight.world_predictions.is_none(), "the prediction is not injected past the shared budget");
    assert!(tight.truncated);
    assert_eq!(tight.budget.as_ref().unwrap().used_chars, item_chars);
    assert!(tight.budget.as_ref().unwrap().used_chars <= tight_budget);
    assert!(tight.degraded.as_ref().is_some_and(|degraded| degraded.iter().any(|entry| entry == "world-injection-budget-exhausted")));

    // The memory item consumes the whole budget exactly: world selection must still run so the
    // skipped prediction is reported as world-injection-budget-exhausted (not silently omitted).
    // (a) character budget: one char less trims the excerpt to exactly maxChars; token budget: +3
    // chars raises maxTokens to the item's exact token count while usedChars stays below maxChars.
    for (label, exact_budget) in [("chars", item_chars - 1), ("tokens", item_chars + 3)] {
        let exact = engine.recall(recall_request("widget deploy canary", vec![project()], Some(exact_budget)), ctx(), rt("2026-03-01T00:00:05.000Z", &[])).await.unwrap();
        assert_eq!(exact.items.len(), 1, "{label}: the memory item exactly fills the budget");
        let used = exact.budget.as_ref().unwrap();
        if label == "chars" { assert_eq!(used.used_chars, exact_budget, "chars budget exactly full"); }
        else { assert_eq!(used.used_tokens, exact_budget / 4, "tokens budget exactly full"); assert!(used.used_chars < exact_budget); }
        assert!(exact.world_predictions.is_none(), "{label}: no prediction fits after an exactly full budget");
        assert!(exact.truncated, "{label}: the skipped world prediction makes the recall truncated");
        assert!(exact.degraded.as_ref().is_some_and(|degraded| degraded.iter().any(|entry| entry == "world-injection-budget-exhausted")), "{label}: exactly-full budget must still report the world injection degradation: {:?}", exact.degraded);
    }
    engine.close().await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}
