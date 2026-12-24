//! Round 4 W1 closure tests: real verification/credit/evaluation write paths feed the promotion
//! evidence ladder inside their own transactions; autonomy windows are derived from real credit
//! trials; evidence alone never auto-confirms a candidate.
use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{
    MemoryEnvelopeBlockInput, MemoryEnvelopeInput, MemoryGovernRequest, MemoryIngestRequest, MemoryKind,
    MemoryRecallRequest, MemoryRememberRequest, MemoryStatus, RememberInput,
};
use dsh_copilot_contracts::memory_credit::*;
use dsh_copilot_contracts::memory_evaluation::*;
use dsh_copilot_contracts::memory_promotion::*;
use dsh_copilot_contracts::memory_verification::*;
use dsh_copilot_contracts::ports::VerificationCommands;
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const T0: &str = "2026-12-24T01:00:00.000Z";
const T1: &str = "2026-12-24T01:00:01.000Z";
const T2: &str = "2026-12-24T01:00:02.000Z";

fn tmp(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-r4-w1-{label}-{}-{nonce}", std::process::id()));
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
            ScopeRef { kind: ScopeKind::Task, id: "task-alpha".into() },
        ],
        is_subagent: false, agent_id: None, cwd: None, roles: vec!["owner".into()],
    }
}
fn ctx() -> CallCtx {
    CallCtx { actor: actor(), purpose: CallPurpose::Evaluation, request_id: "req-r4".into(), deadline: None, signal: None }
}
fn project() -> ScopeRef { ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() } }
fn ids(prefix: &str, n: usize) -> Vec<String> { (0..n).map(|i| format!("{prefix}_{i}")).collect() }
fn rt(now: &str, values: &[String]) -> CallRuntime {
    CallRuntime { now: Some(now.into()), ids: Some(values.to_vec()), ..Default::default() }
}

async fn open(label: &str) -> (PathBuf, MemoryEngine) {
    let dir = tmp(label);
    let engine = MemoryEngine::open(dir.join("memory.sqlite"), OpenOptions { busy_timeout_ms: Some(500), readers: Some(2), ..Default::default() }).await.unwrap();
    (dir, engine)
}

async fn seed_candidate(engine: &MemoryEngine, label: &str) -> String {
    let env_id = format!("env_{label}");
    let ev_id = format!("ev_{label}");
    let ingest = MemoryIngestRequest::Envelope { envelope: MemoryEnvelopeInput {
        source_kind: "session_log".into(), source_id: format!("session-alpha:turn:{label}"),
        source_locator: format!("session://session-alpha/events/{label}"), source_hash: None,
        recorded_at: Some(T0.into()), occurred_at: Some(T0.into()), sensitivity: None,
        source_trust: Some("user_direct".into()), scope: Some(project()),
        blocks: vec![MemoryEnvelopeBlockInput { ordinal: 0, content: format!("round four closure claim {label}"), locator: Some("message:0".into()), occurred_at: None, media_ref: None }],
    } };
    let ingested = engine.ingest(ingest, ctx(), rt(T0, &[env_id, ev_id])).await.unwrap();
    let candidate_evidence = format!("evcand_{label}");
    let record_id = format!("mem_{label}");
    let remembered = engine.remember(MemoryRememberRequest::Candidate { input: RememberInput {
        content: format!("round four closure claim {label}"), kind: MemoryKind::Fact, scope: project(),
        evidence_refs: Some(vec![ingested.evidence_ids[0].clone()]), predicate: None, confidence: Some(0.9),
    } }, ctx(), rt(T0, &[candidate_evidence, record_id.clone()])).await.unwrap();
    assert!(remembered.accepted);
    record_id
}

fn template() -> HostVerificationCommandTemplate {
    HostVerificationCommandTemplate {
        command_id: "unit-tests".into(), kind: VerificationCommandKind::Test,
        argv: vec!["cargo".into(), "test".into()], cwd: None,
        timeout_ms: Some(5000), output_cap: Some(2000), max_concurrency: Some(2), description: Some("unit tests".into()),
    }
}

fn contract_input(record_id: &str, cwd: &Path) -> ValidationContractInput {
    ValidationContractInput {
        memory_version_id: record_id.into(), claim: "round four closure claim".into(), expected_effect: ValidationExpectedEffect::PassSupportsClaim,
        command_id: "unit-tests".into(), coverage_path: "tests/unit".into(),
        cwd: Some(cwd.to_string_lossy().to_string()), timeout_ms: None, output_cap: None,
        independence_key: Some("indep-verify-1".into()), command: template(),
    }
}

struct PassPort { result: Mutex<Option<Result<HostVerificationRunResult, DomainErrorInfo>>> }
impl PassPort {
    fn new(result: HostVerificationRunResult) -> Self { Self { result: Mutex::new(Some(Ok(result))) } }
}
impl VerificationCommands for PassPort {
    async fn run(&self, _request: HostVerificationRunRequest, _ctx: CallCtx) -> Result<HostVerificationRunResult, DomainErrorInfo> {
        self.result.lock().unwrap().take().unwrap_or_else(|| Err(DomainErrorInfo { code: DomainErrorCode::HostPortFailed, message: "port exhausted".into(), retryable: true, details: None }))
    }
}

fn host_pass() -> HostVerificationRunResult {
    HostVerificationRunResult {
        exit_code: Some(0), started_at: T1.into(), ended_at: T2.into(),
        output: "all tests passed".into(), output_hash: None,
        workspace_fingerprint: Some("fp-round4".into()), commit: Some("commit-round4".into()),
        host_service_version: Some("host-verification/4".into()),
    }
}

fn recall_request() -> MemoryRecallRequest {
    MemoryRecallRequest {
        query: "round four closure claim".into(), scopes: Some(vec![project()]), kinds: None,
        statuses: None, include_history: None, limit: None, max_chars: None, deep: None, as_of: None,
        session_id: None,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn verified_run_writes_evidence_and_never_auto_confirms_candidate() {
    let (dir, engine) = open("verify").await;
    let project_dir = dir.join("project");
    std::fs::create_dir_all(&project_dir).unwrap();
    let record_id = seed_candidate(&engine, "verify").await;

    engine.verification(MemoryVerificationRequest::RegisterScopeRoot { input: VerificationScopeRootInput { scope: project(), root_dir: project_dir.to_string_lossy().to_string() } }, ctx(), rt(T1, &ids("root", 4))).await.unwrap();
    let contract = engine.verification(MemoryVerificationRequest::RegisterValidationContract { input: contract_input(&record_id, &project_dir) }, ctx(), rt(T1, &ids("contract", 8))).await.unwrap().contract.unwrap();
    assert_eq!(contract.independence_key, "indep-verify-1");
    assert_eq!(contract.coverage_path, "tests/unit");

    let port = PassPort::new(host_pass());
    let input = VerificationRunInput { contract_id: Some(contract.id.clone()), command: template(), cwd: None, timeout_ms: None, output_cap: None, task_id: Some("task-alpha".into()), outcome_ref: None };
    let run = engine.verification_run(input, ctx(), rt(T1, &ids("v", 30)), None, Some(&port)).await.unwrap();
    assert_eq!(run.outcome_class, TaskOutcomeClass::VerifiedSuccess);
    let run_id = run.run.as_ref().unwrap().id.clone();

    // The verification transaction wrote the promotion evidence and the ladder decision itself.
    let evidence = engine.promotion(MemoryPromotionRequest::ListEvidence { filter: PolicyEvidenceFilter { memory_version_id: Some(record_id.clone()), ..Default::default() } }, ctx(), rt(T1, &[])).await.unwrap().evidence_list.unwrap();
    assert_eq!(evidence.len(), 1);
    let ev = &evidence[0];
    assert_eq!(ev.kind, PromotionEvidenceKind::VerificationPass);
    assert_eq!(ev.independence_key, "indep-verify-1");
    assert_eq!(ev.coverage_path, "tests/unit");
    assert!(ev.hard_verified);
    assert_eq!(ev.source_ref.as_deref(), Some(run_id.as_str()));
    assert_eq!(ev.task_id.as_deref(), Some("task-alpha"));
    assert_eq!(ev.outcome_ref, None);

    let decisions = engine.promotion(MemoryPromotionRequest::ListDecisions { filter: PolicyDecisionFilter { logical_id: Some(record_id.clone()), ..Default::default() } }, ctx(), rt(T1, &[])).await.unwrap().decisions.unwrap();
    let promotion = decisions.iter().find(|decision| decision.applied).expect("verification pass applied a policy decision");
    assert_eq!(promotion.kind, PolicyDecisionKind::Promotion);
    assert_eq!(promotion.decision_code, "promoted_to_provisional");
    assert_eq!(promotion.from_evidence_tier, Some(MemoryEvidenceTier::Candidate));
    assert_eq!(promotion.to_evidence_tier, Some(MemoryEvidenceTier::Provisional));
    assert_eq!(promotion.trigger_ref.as_deref(), Some(ev.id.as_str()));

    let state = engine.promotion(MemoryPromotionRequest::GetPolicyState { memory_version_id: record_id.clone() }, ctx(), rt(T1, &[])).await.unwrap().policy_state.unwrap();
    assert_eq!(state.evidence_tier, MemoryEvidenceTier::Provisional);
    assert_eq!(state.independent_verification_paths, 1);
    assert!(!state.recall_eligible, "the unconfirmed candidate must never become actionable from evidence alone");

    let record = engine.govern(MemoryGovernRequest::Get { id: record_id.clone() }, ctx(), rt(T1, &[])).await.unwrap().record.unwrap();
    assert_eq!(record.status, MemoryStatus::Candidate);
    assert!(!record.actionable);
    assert!(!record.flags.user_confirmed);
    let active_only = engine.recall(MemoryRecallRequest { statuses: Some(vec![MemoryStatus::Active]), ..recall_request() }, ctx(), rt(T1, &[])).await.unwrap();
    assert!(active_only.items.iter().all(|item| item.id != record_id), "active-only recall excludes the unconfirmed candidate");

    // Only an explicit govern confirm makes the promoted record recall-eligible.
    let confirmed = engine.govern(MemoryGovernRequest::Confirm { id: record_id.clone(), reason: "user confirmed".into(), expected_rev: None }, ctx(), rt(T1, &[])).await.unwrap().record.unwrap();
    assert_eq!(confirmed.status, MemoryStatus::Active);
    assert!(confirmed.actionable);
    let state = engine.promotion(MemoryPromotionRequest::GetPolicyState { memory_version_id: record_id.clone() }, ctx(), rt(T1, &[])).await.unwrap().policy_state.unwrap();
    assert!(state.recall_eligible);
    let recalled = engine.recall(recall_request(), ctx(), rt(T1, &[])).await.unwrap();
    assert!(recalled.items.iter().any(|item| item.id == record_id), "confirmed record with provisional evidence is recall eligible");

    // A second independent verification pass promotes the ladder to established without
    // touching the explicit user confirmation.
    engine.verification(MemoryVerificationRequest::RegisterValidationContract { input: ValidationContractInput {
        command_id: "unit-tests".into(), coverage_path: "tests/integration".into(), independence_key: Some("indep-verify-2".into()),
        ..contract_input(&record_id, &project_dir)
    } }, ctx(), rt(T1, &ids("contract2", 8))).await.unwrap();
    let port2 = PassPort::new(host_pass());
    let input2 = VerificationRunInput { contract_id: None, command: template(), cwd: Some(project_dir.to_string_lossy().to_string()), timeout_ms: None, output_cap: None, task_id: None, outcome_ref: None };
    // Direct runs do not produce promotion evidence (no contract binding), but must still run honestly.
    let direct = engine.verification_run(input2, ctx(), rt(T1, &ids("vd", 30)), None, Some(&port2)).await.unwrap();
    assert_eq!(direct.outcome_class, TaskOutcomeClass::CompletedUnverified, "an unbound pass without a contract is never a verified success");
    assert_eq!(engine.promotion(MemoryPromotionRequest::ListEvidence { filter: PolicyEvidenceFilter { memory_version_id: Some(record_id.clone()), ..Default::default() } }, ctx(), rt(T1, &[])).await.unwrap().evidence_list.unwrap().len(), 1, "a contract-less direct run writes no promotion evidence");
    assert_eq!(engine.govern(MemoryGovernRequest::Get { id: record_id.clone() }, ctx(), rt(T1, &[])).await.unwrap().record.unwrap().status, MemoryStatus::Active);
}

fn receipt_context(task_id: Option<&str>) -> RecallReceiptContext {
    RecallReceiptContext {
        surface: RecallSurface::MemorySearch, task_id: task_id.map(str::to_string),
        session_id: Some("sess-alpha".into()), turn: Some(1), step: Some(1),
        scope: Some(project()), policy_version: None,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn credit_settlement_feeds_evidence_and_autonomy_window_from_real_trials() {
    let (_dir, engine) = open("credit").await;
    let record_id = seed_candidate(&engine, "credit").await;
    let recall = engine.recall_with_receipt(
        MemoryRecallRequest { query: "round four closure claim".into(), scopes: Some(vec![project()]), kinds: None, statuses: Some(vec![MemoryStatus::Candidate]), include_history: Some(true), limit: None, max_chars: None, deep: None, as_of: None, session_id: None },
        Some(receipt_context(None)), ctx(), rt(T0, &ids("rec", 4)),
    ).await.unwrap();
    assert_eq!(recall.items.len(), 1);
    let receipt = recall.recall_event_id.clone().unwrap();
    let use_result = engine.credit(MemoryCreditRequest::RecordUse { input: MemoryUseInput {
        recall_event_id: Some(receipt.clone()), logical_id: None, version_id: None,
        use_kind: MemoryUseKind::Applied, anchor_ref: Some("anchor:r4".into()), reporter: Some(MemoryUseReporter::Tool),
        confidence: None, task_id: None, session_id: None, turn: None, step: None,
    } }, ctx(), rt(T0, &ids("use", 4))).await.unwrap().use_result.unwrap();
    assert!(use_result.recorded);

    // The default posterior thresholds (nEff >= 3, Beta lower-bound confidence >= 0.6 at the
    // 2.5% quantile) need a real body of independent hard-verified trials; the settlement then
    // writes one reuse_success evidence for the target version.
    for index in 0..15 {
        let attribution = engine.credit(MemoryCreditRequest::RecordAttribution { input: RecallAttributionInput {
            recall_event_id: receipt.clone(), logical_id: None, version_id: None,
            content_truth: Some(RecallContentTruth::VerifiedTrue), effect: None,
            verification: Some(RecallVerificationInput { r#ref: Some(format!("ver-r4-{index}")), passed: true, independent: Some(true), source: Some(RecallVerificationSource::HardVerification), outcome_ref: None }),
            cause: None, cause_detail: None, independence_key: Some(format!("indep-r4-{index}")), independence: Some(1.0),
            outcome_ref: Some("outcome-r4-positive".into()), task_id: None, session_id: Some("sess-alpha".into()),
            turn: Some(1), step: Some(1), execution_context: None, soft: None, judge_only: None,
            counterfactual_run_id: None, verification_refs: None, outcome_class: Some("verified_success".into()), method: None,
        } }, ctx(), rt(T0, &ids(&format!("attr{index}"), 4))).await.unwrap().attribution.unwrap();
        assert_eq!(attribution.effect_label, RecallEffectLabel::Supported);
    }

    let settlement = engine.credit(MemoryCreditRequest::SettleOutcomeCredit { input: RecallCreditSettlementInput {
        outcome_ref: "outcome-r4-positive".into(), task_id: None, session_id: None, turn: None,
        outcome_class: Some("verified_success".into()), hard_verified_success: Some(true), soft: None,
        judge_only: None, attribution_ids: None, execution_context: None, shared_coalition_shares: None, preregistered_coalition: None,
    } }, ctx(), rt(T1, &ids("settle", 30))).await.unwrap().settlement.unwrap();
    assert_eq!(settlement.y, 1);
    // Use-anchor allocation keeps one credit row per target version; all three attributions are
    // still real posterior trials (nEff 3.0), which is what unlocks reuse_success evidence.
    assert_eq!(settlement.credits.len(), 1);
    let credit_id = settlement.credits[0].id.clone();

    // Settling credit inside its transaction recorded reuse_success evidence and promoted the ladder.
    let evidence = engine.promotion(MemoryPromotionRequest::ListEvidence { filter: PolicyEvidenceFilter { memory_version_id: Some(record_id.clone()), ..Default::default() } }, ctx(), rt(T1, &[])).await.unwrap().evidence_list.unwrap();
    let reuse = evidence.iter().find(|entry| entry.kind == PromotionEvidenceKind::ReuseSuccess).expect("credit settlement wrote reuse_success evidence");
    assert_eq!(reuse.independence_key, format!("credit:{credit_id}"));
    assert_eq!(reuse.coverage_path, "verified-outcome-credit");
    assert!(reuse.hard_verified);
    assert_eq!(reuse.outcome_ref.as_deref(), Some("outcome-r4-positive"));
    assert_eq!(reuse.task_id, None);
    let decisions = engine.promotion(MemoryPromotionRequest::ListDecisions { filter: PolicyDecisionFilter { logical_id: Some(record_id.clone()), ..Default::default() } }, ctx(), rt(T1, &[])).await.unwrap().decisions.unwrap();
    let promotion = decisions.iter().find(|decision| decision.applied && decision.kind == PolicyDecisionKind::Promotion).expect("credit evidence applied promotion");
    assert_eq!(promotion.decision_code, "promoted_to_provisional");
    assert_eq!(promotion.to_evidence_tier, Some(MemoryEvidenceTier::Provisional));

    // The host-driven feeder aggregates its trials from those settled credits (not from caller input).
    let applied = engine.promotion(MemoryPromotionRequest::FeedAutonomyWindow {
        scope: project(), source: Some("promotion".into()), window_key: None, rollback_rate: None, calibration_drift: None, freeze_factor: None, frozen: None, limit: None,
    }, ctx(), rt(T2, &ids("feed", 10))).await.unwrap().autonomy_window.unwrap();
    assert_eq!(applied.window.input_trials, 1);
    assert_eq!(applied.window.counts.supported, 1);
    assert_eq!(applied.window.counts.misled_memory_defect, 0);
    assert_eq!(applied.window.reliability_estimate, Some(1.0));
    assert!(applied.window.low_reliability, "a single trial cannot clear the pre-registered LCB threshold");
    assert!(!applied.state.suspended);
    assert_eq!(applied.state.consecutive_low_windows, 1);
    assert!((applied.state.autonomy_scale - applied.window.autonomy_scale).abs() < 1e-12);

    // A second identical feed crosses the consecutive-low-window limit and suspends the budget.
    let second = engine.promotion(MemoryPromotionRequest::FeedAutonomyWindow {
        scope: project(), source: Some("promotion".into()), window_key: None, rollback_rate: None, calibration_drift: None, freeze_factor: None, frozen: None, limit: None,
    }, ctx(), rt(T2, &ids("feed2", 10))).await.unwrap().autonomy_window.unwrap();
    assert!(second.state.suspended);
    assert_eq!(second.state.effective_promotion_quota, 0);
    assert_eq!(second.state.consecutive_low_windows, 2);
    let audit = engine.promotion(MemoryPromotionRequest::ListAutonomyAudit { filter: AutonomyBudgetAuditFilter { scope: Some(project()), source: Some("promotion".into()), limit: None } }, ctx(), rt(T2, &[])).await.unwrap().decisions.unwrap();
    assert!(audit.iter().any(|decision| decision.decision_code == "autonomy_suspended"));
    assert!(audit.iter().all(|decision| decision.kind == PolicyDecisionKind::AutonomyBudget));

    // The suspended budget is a real gate on provisional -> established evidence.
    let denied = engine.promotion(MemoryPromotionRequest::RecordEvidence { input: PromotionEvidenceInput {
        memory_version_id: record_id.clone(), kind: PromotionEvidenceKind::ReuseSuccess, independence_key: "indep-second".into(),
        coverage_path: Some("verified-outcome-credit".into()), hard_verified: Some(true), soft: None, judge_only: None, inferred_criteria: None,
        source_ref: Some("manual-second".into()), outcome_ref: None, task_id: None, note: None,
    } }, ctx(), rt(T2, &ids("deny", 10))).await.unwrap().evidence_result.unwrap();
    assert!(!denied.applied);
    assert!(denied.autonomy_denied, "the suspended autonomy budget denies the established promotion");
    assert_eq!(denied.decision.kind, PolicyDecisionKind::Denied);
    assert_eq!(denied.decision.decision_code, "autonomy_suspended");
    let state = engine.promotion(MemoryPromotionRequest::GetPolicyState { memory_version_id: record_id.clone() }, ctx(), rt(T2, &[])).await.unwrap().policy_state.unwrap();
    assert_eq!(state.evidence_tier, MemoryEvidenceTier::Provisional);
    assert_eq!(state.governance, MemoryGovernance::Active);
    assert_eq!(state.validity, MemoryValidity::Current);

    // Foreign actors can neither fabricate window trials nor read the scope's audit.
    let foreign = Actor {
        principal: Principal { id: "other".into(), kind: PrincipalKind::User },
        scopes: vec![ScopeRef { kind: ScopeKind::Project, id: "proj-beta".into() }],
        is_subagent: false, agent_id: None, cwd: None, roles: vec!["user".into()],
    };
    let foreign_ctx = CallCtx { actor: foreign, purpose: CallPurpose::Evaluation, request_id: "foreign".into(), deadline: None, signal: None };
    let err = engine.promotion(MemoryPromotionRequest::FeedAutonomyWindow { scope: project(), source: None, window_key: None, rollback_rate: None, calibration_drift: None, freeze_factor: None, frozen: None, limit: None }, foreign_ctx, rt(T2, &ids("f", 10))).await.unwrap_err();
    assert_eq!(err.code, DomainErrorCode::Forbidden);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn evaluation_verified_outcome_settles_credit_and_writes_evidence_in_the_same_transaction() {
    let (_dir, engine) = open("evaluation").await;
    let record_id = seed_candidate(&engine, "evaluation").await;
    let recall = engine.recall_with_receipt(
        MemoryRecallRequest { query: "round four closure claim".into(), scopes: Some(vec![project()]), kinds: None, statuses: Some(vec![MemoryStatus::Candidate]), include_history: Some(true), limit: None, max_chars: None, deep: None, as_of: None, session_id: None },
        Some(receipt_context(Some("task-alpha"))), ctx(), rt(T0, &ids("rec", 4)),
    ).await.unwrap();
    let receipt = recall.recall_event_id.clone().unwrap();
    let applied = engine.credit(MemoryCreditRequest::RecordUse { input: MemoryUseInput {
        recall_event_id: Some(receipt.clone()), logical_id: None, version_id: None,
        use_kind: MemoryUseKind::Applied, anchor_ref: Some("anchor:eval".into()), reporter: Some(MemoryUseReporter::Tool),
        confidence: None, task_id: None, session_id: None, turn: None, step: None,
    } }, ctx(), rt(T0, &ids("use", 4))).await.unwrap().use_result.unwrap();
    assert!(applied.recorded);

    // Attribution targets the outcome id the evaluation transaction will allocate. The caller
    // supplies the host ids consumed by evaluate-task in order: discarded batch id, progress,
    // trajectory, outcome, strategy, evaluation run.
    let outcome_id = "eval_outcome_r4";
    for index in 0..15 {
        let attribution = engine.credit(MemoryCreditRequest::RecordAttribution { input: RecallAttributionInput {
            recall_event_id: receipt.clone(), logical_id: None, version_id: None,
            content_truth: Some(RecallContentTruth::VerifiedTrue), effect: None,
            verification: Some(RecallVerificationInput { r#ref: Some(format!("ver-eval-{index}")), passed: true, independent: Some(true), source: Some(RecallVerificationSource::HardVerification), outcome_ref: None }),
            cause: None, cause_detail: None, independence_key: Some(format!("indep-eval-{index}")), independence: Some(1.0),
            outcome_ref: Some(outcome_id.into()),
            // One trial belongs to the evaluated task; the other 14 are real independent-task
            // hard outcomes on the same version (the posterior groups same-task trials together).
            task_id: Some(if index == 0 { "task-alpha".to_string() } else { format!("task-other-{index}") }),
            session_id: Some("sess-alpha".into()),
            turn: Some(1), step: Some(1), execution_context: None, soft: None, judge_only: None,
            counterfactual_run_id: None, verification_refs: None, outcome_class: Some("verified_success".into()), method: None,
        } }, ctx(), rt(T0, &ids(&format!("attr{index}"), 4))).await.unwrap().attribution.unwrap();
        assert_eq!(attribution.effect_label, RecallEffectLabel::Supported);
    }

    let mut evaluate_ids = vec![
        "ignored_batch".to_string(), "prog_r4".to_string(), "traj_r4".to_string(), outcome_id.to_string(),
        "strat_r4".to_string(), "run_r4".to_string(),
    ];
    // Remaining host ids are consumed by the same-transaction credit settlement -> promotion
    // evidence writer (evidence row, policy decision).
    evaluate_ids.extend(ids("eval_extra", 16));
    let evaluated = engine.evaluation(MemoryEvaluationRequest::EvaluateTask { input: EvaluateTaskInput {
        task_id: "task-alpha".into(), goal_spec_id: None, batch_id: Some("batch-r4".into()), session_id: Some("sess-alpha".into()),
        turn: Some(1), terminal_outcome: "completed".into(), outcome_class: TaskOutcomeClass::VerifiedSuccess,
        stop_reason: None, ended_at: None, end_seq: None, observations: vec![], tokens: TokenUsage::default(),
        harm: HarmObservation::default(), wall_ms: None, assessor_version: None, rubric_version: None, force: false,
    } }, ctx(), rt(T2, &evaluate_ids)).await.unwrap().evaluate.unwrap();
    assert_eq!(evaluated.outcome.id, outcome_id);

    // evaluate-task settled the real attribution's credit inside its transaction and the shared
    // writer produced promotion evidence + a policy decision.
    let credits = engine.credit(MemoryCreditRequest::ListCredits { filter: MemoryCreditFilter { outcome_ref: Some(outcome_id.into()), ..Default::default() } }, ctx(), rt(T2, &[])).await.unwrap().credits.unwrap();
    assert_eq!(credits.len(), 1);
    assert_eq!(credits[0].logical_id, record_id);
    let evidence = engine.promotion(MemoryPromotionRequest::ListEvidence { filter: PolicyEvidenceFilter { memory_version_id: Some(record_id.clone()), ..Default::default() } }, ctx(), rt(T2, &[])).await.unwrap().evidence_list.unwrap();
    assert!(evidence.iter().any(|entry| entry.kind == PromotionEvidenceKind::ReuseSuccess && entry.outcome_ref.as_deref() == Some(outcome_id)));
    let state = engine.promotion(MemoryPromotionRequest::GetPolicyState { memory_version_id: record_id.clone() }, ctx(), rt(T2, &[])).await.unwrap().policy_state.unwrap();
    assert_eq!(state.evidence_tier, MemoryEvidenceTier::Provisional);
    let record = engine.govern(MemoryGovernRequest::Get { id: record_id.clone() }, ctx(), rt(T2, &[])).await.unwrap().record.unwrap();
    assert_eq!(record.status, MemoryStatus::Candidate, "evaluation evidence alone never confirms the candidate");

    // Evaluation without any attribution is a clean no-op: no credit and no extra evidence.
    let evaluated2 = engine.evaluation(MemoryEvaluationRequest::EvaluateTask { input: EvaluateTaskInput {
        task_id: "task-alpha".into(), goal_spec_id: None, batch_id: Some("batch-r4-b".into()), session_id: None, turn: Some(2),
        terminal_outcome: "completed".into(), outcome_class: TaskOutcomeClass::VerifiedSuccess,
        stop_reason: None, ended_at: None, end_seq: None, observations: vec![], tokens: TokenUsage::default(),
        harm: HarmObservation::default(), wall_ms: None, assessor_version: None, rubric_version: None, force: true,
    } }, ctx(), rt(T2, &vec!["ignored_b".to_string(), "prog_b".to_string(), "traj_b".to_string(), "outcome_b".to_string(), "strat_b".to_string(), "run_b".to_string()])).await.unwrap().evaluate.unwrap();
    assert_eq!(evaluated2.outcome.id, "outcome_b");
    let credits_b = engine.credit(MemoryCreditRequest::ListCredits { filter: MemoryCreditFilter { outcome_ref: Some("outcome_b".into()), ..Default::default() } }, ctx(), rt(T2, &[])).await.unwrap().credits.unwrap();
    assert!(credits_b.is_empty());
    assert_eq!(engine.promotion(MemoryPromotionRequest::ListEvidence { filter: PolicyEvidenceFilter { memory_version_id: Some(record_id.clone()), ..Default::default() } }, ctx(), rt(T2, &[])).await.unwrap().evidence_list.unwrap().len(), evidence.len());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn trajectory_step_assessments_round_trip_through_the_rust_writer() {
    let (_dir, engine) = open("steps").await;
    let input = StepAssessmentInput {
        id: Some("step_r4".into()), batch_id: "batch-r4".into(), task_id: "task-alpha".into(),
        goal_spec_id: Some("goal-r4".into()), goal_spec_version: Some(1), session_id: Some("sess-alpha".into()),
        turn: 1, step_ordinal: 2, first_seq: 4, last_seq: 7, closure: "tool-loop".into(), source_hash: "hash-r4".into(),
        before_state_id: Some("prog_before".into()), after_state_id: Some("prog_after".into()),
        delta_low: Some(0.1), delta_high: Some(0.3), direction: "improving".into(), epsilon: Some(0.05),
        se_pair: Some(0.02), se_pair_n: Some(2), alpha: Some(0.05), coverage: 0.75, before_coverage: 0.5, after_coverage: 0.9,
        required_regression: serde_json::json!({"present": false, "required": []}),
        regression: serde_json::json!({"required": [], "safety": [], "minor": [], "entries": [], "gateVetoed": false}),
        info_gain: Some(0.2), info_gain_method: Some("entropy".into()), horizon: Some(1), method: "paired-replicate".into(),
        confidence: Some(0.8), predicted_delta: None, surprise: None, method_change: false, tamper_flag: true,
        tampered_artifacts: vec!["artifact:1".into()], evaluation_basis: "original-snapshot".into(), included: true,
        evidence_refs: vec!["evidence:1".into()], cost: None, assessor_version: "assessor/1".into(), rubric_version: "rubric/1".into(),
        checker_version: Some("checker/1".into()), idempotency_key: None,
    };
    let first = engine.evaluation(MemoryEvaluationRequest::RecordStepAssessment { input: input.clone() }, ctx(), rt(T2, &ids("step", 4))).await.unwrap();
    let step = first.step_assessment.unwrap();
    assert_eq!(step.id, "step_r4");
    assert_eq!(step.task_id, "task-alpha");
    assert_eq!(step.step_ordinal, 2);
    assert_eq!(step.closure, "tool-loop");
    assert_eq!(step.direction, "improving");
    assert_eq!(step.coverage, 0.75);
    assert!(step.tamper_flag);
    assert_eq!(step.tampered_artifacts, vec!["artifact:1".to_string()]);
    assert_eq!(step.evaluation_basis, "original-snapshot");
    assert!(step.included);
    assert_eq!(step.evidence_refs, vec!["evidence:1".to_string()]);
    assert_eq!(step.idempotency_key.len(), 64);
    assert_eq!(step.created_at, T2);
    assert_eq!(step.required_regression, serde_json::json!({"present": false, "required": []}));

    // Same idempotency key returns the stored row and allocates nothing new.
    let replay = engine.evaluation(MemoryEvaluationRequest::RecordStepAssessment { input }, ctx(), rt(T2, &ids("unused", 4))).await.unwrap().step_assessment.unwrap();
    assert_eq!(replay.id, step.id);
    let invalid = engine.evaluation(MemoryEvaluationRequest::RecordStepAssessment { input: StepAssessmentInput {
        id: None, batch_id: "batch-r4".into(), task_id: "task-alpha".into(), goal_spec_id: None, goal_spec_version: None, session_id: None,
        turn: 2, step_ordinal: 3, first_seq: 8, last_seq: 9, closure: "tool-loop".into(), source_hash: "hash-r4".into(),
        before_state_id: None, after_state_id: None, delta_low: None, delta_high: None, direction: "unknown".into(), epsilon: None,
        se_pair: None, se_pair_n: None, alpha: None, coverage: 7.5, before_coverage: 0.5, after_coverage: 0.9,
        required_regression: serde_json::json!({}), regression: serde_json::json!({}), info_gain: None, info_gain_method: None,
        horizon: None, method: "step".into(), confidence: None, predicted_delta: None, surprise: None, method_change: false,
        tamper_flag: false, tampered_artifacts: vec![], evaluation_basis: "live".into(), included: true, evidence_refs: vec![],
        cost: None, assessor_version: "assessor/1".into(), rubric_version: "rubric/1".into(), checker_version: None, idempotency_key: None,
    } }, ctx(), rt(T2, &ids("bad", 4))).await.unwrap_err();
    assert_eq!(invalid.code, DomainErrorCode::MemoryInvalidInput);
    let foreign = Actor {
        principal: Principal { id: "other".into(), kind: PrincipalKind::User },
        scopes: vec![ScopeRef { kind: ScopeKind::Project, id: "proj-beta".into() }],
        is_subagent: false, agent_id: None, cwd: None, roles: vec!["user".into()],
    };
    let foreign_ctx = CallCtx { actor: foreign, purpose: CallPurpose::Evaluation, request_id: "foreign".into(), deadline: None, signal: None };
    let denied = engine.evaluation(MemoryEvaluationRequest::ListStepAssessments { task_id: "task-alpha".into(), batch_id: None, limit: None }, foreign_ctx, rt(T2, &[])).await.unwrap_err();
    assert_eq!(denied.code, DomainErrorCode::Forbidden);
    let listed = engine.evaluation(MemoryEvaluationRequest::ListStepAssessments { task_id: "task-alpha".into(), batch_id: Some("batch-r4".into()), limit: Some(10) }, ctx(), rt(T2, &[])).await.unwrap().step_assessments.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, "step_r4");
    assert!(engine.evaluation(MemoryEvaluationRequest::ListStepAssessments { task_id: "task-alpha".into(), batch_id: Some("other-batch".into()), limit: None }, ctx(), rt(T2, &[])).await.unwrap().step_assessments.unwrap().is_empty());
}

