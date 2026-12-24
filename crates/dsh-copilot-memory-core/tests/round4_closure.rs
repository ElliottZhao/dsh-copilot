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
use dsh_copilot_contracts::memory_decision::*;
use dsh_copilot_contracts::memory_promotion::*;
use std::collections::BTreeMap;
use dsh_copilot_contracts::memory_verification::*;
use dsh_copilot_contracts::ports::{EmbedRequest, EmbedResult, MemoryExtractionRequest, MemoryExtractionResult, MemoryModels, RerankRequest, RerankResult, VerificationCommands};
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

    // Real production feeder: the credit settlement transaction already auto-fed the R0 window
    // from the settled memory_credit rows (no explicit FeedAutonomyWindow call involved).
    let auto_state = engine.promotion(MemoryPromotionRequest::GetAutonomyState { scope: project(), source: Some("promotion".into()) }, ctx(), rt(T2, &[])).await.unwrap().autonomy_state.unwrap();
    assert_eq!(auto_state.consecutive_low_windows, 1, "credit settle auto-fed the autonomy window");
    assert!(!auto_state.suspended);
    // The host-driven feeder aggregates the same trials from real credits (not caller input).
    let applied = engine.promotion(MemoryPromotionRequest::FeedAutonomyWindow {
        scope: project(), source: Some("promotion".into()), window_key: None, rollback_rate: None, calibration_drift: None, freeze_factor: None, frozen: None, limit: None,
    }, ctx(), rt(T2, &ids("feed", 10))).await.unwrap().autonomy_window.unwrap();
    assert_eq!(applied.window.input_trials, 1);
    assert_eq!(applied.window.counts.supported, 1);
    assert_eq!(applied.window.counts.misled_memory_defect, 0);
    assert_eq!(applied.window.reliability_estimate, Some(1.0));
    assert!(applied.window.low_reliability, "a single trial cannot clear the pre-registered LCB threshold");
    assert!(applied.state.suspended, "the second consecutive low-reliability window suspends the budget");
    assert_eq!(applied.state.effective_promotion_quota, 0);
    assert_eq!(applied.state.consecutive_low_windows, 2);
    assert!((applied.state.autonomy_scale - applied.window.autonomy_scale).abs() < 1e-12);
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
    let replay = engine.evaluation(MemoryEvaluationRequest::RecordStepAssessment { input: input.clone() }, ctx(), rt(T2, &ids("unused", 4))).await.unwrap().step_assessment.unwrap();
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
    // S-R4-10: an idempotencyKey from task-alpha must not return/leak that row when replayed by another task.
    let multi_actor = Actor { scopes: { let mut scopes = actor().scopes.clone(); scopes.push(ScopeRef { kind: ScopeKind::Task, id: "task-beta".into() }); scopes }, ..actor() };
    let multi_ctx = CallCtx { actor: multi_actor, purpose: CallPurpose::Evaluation, request_id: "multi".into(), deadline: None, signal: None };
    let cross_task = engine.evaluation(MemoryEvaluationRequest::RecordStepAssessment { input: StepAssessmentInput { task_id: "task-beta".into(), batch_id: "batch-beta".into(), id: None, idempotency_key: Some(step.idempotency_key.clone()), ..input.clone() } }, multi_ctx, rt(T2, &ids("cross", 4))).await.unwrap_err();
    assert_eq!(cross_task.code, DomainErrorCode::MemoryInvalidInput, "idempotencyKey is scoped to the owning task");
}


fn unsupported_port() -> DomainErrorInfo {
    DomainErrorInfo { code: DomainErrorCode::Unsupported, message: "not used by this test".into(), retryable: false, details: None }
}

struct EvalModels;
impl MemoryModels for EvalModels {
    async fn extract_candidates(&self, _request: MemoryExtractionRequest, _ctx: CallCtx) -> Result<MemoryExtractionResult, DomainErrorInfo> { Err(unsupported_port()) }
    async fn embed(&self, _request: EmbedRequest, _ctx: CallCtx) -> Result<EmbedResult, DomainErrorInfo> { Err(unsupported_port()) }
    async fn rerank(&self, _request: RerankRequest, _ctx: CallCtx) -> Result<RerankResult, DomainErrorInfo> { Err(unsupported_port()) }
    async fn evaluate_criteria(&self, request: EvaluatorModelRequest, _ctx: CallCtx) -> Result<EvaluatorModelResult, DomainErrorInfo> {
        Ok(EvaluatorModelResult {
            observations: request.criteria.iter().map(|criterion| CriterionObservation {
                id: criterion.id.clone(), status: Some(CriterionObservationStatus::Pass), score: Some(1.0),
                low: Some(1.0), high: Some(1.0), measured: Some(true), replicates: None,
                evidence_refs: vec!["model-eval:1".into()], method: Some("llm-rubric".into()),
                assessor_version: Some("model-assessor/1".into()), rubric_version: Some("rubric/1".into()),
                checker_version: None, confidence: Some(0.9),
            }).collect(),
            model: Some("test-model".into()), provider: Some("host".into()), usage: None,
            rationale: Some("all criteria pass".into()),
        })
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn explicit_evaluator_model_port_produces_criterion_observations() {
    let (_dir, engine) = open("evalmodel").await;
    let created = engine.evaluation(MemoryEvaluationRequest::CreateGoalSpec { input: GoalSpecInput {
        task_id: "task-alpha".into(), task_tree_id: None, scope: Some(project()), statement: "Round four goal".into(),
        criteria: vec![GoalCriterion {
            id: "criterion-1".into(), weight: 1.0, kind: GoalCriterionKind::Rubric, check: "rubric".into(),
            expected: None, required: Some(true), severity: Some(CriterionSeverity::Required), safety: None,
            description: None, checker_version: None, test_snapshot: None, threshold: None, rubric_version: None,
        }],
        constraints: vec![], source_refs: vec![], goal_authority: GoalAuthority::UserExplicit, inferred: false,
        inferred_fields: vec![], status: None, actor: None, checker_version: None, plan: GoalEvaluationPlan::default(), effective_from_seq: None,
    } }, ctx(), rt(T2, &ids("goal", 4))).await.unwrap();
    let goal = created.goal_spec.unwrap();
    assert_eq!(goal.status, GoalSpecStatus::Active);
    let input = EvaluateTaskInput {
        task_id: "task-alpha".into(), goal_spec_id: Some(goal.id.clone()), batch_id: Some("batch-eval".into()),
        session_id: Some("sess-alpha".into()), turn: Some(1), terminal_outcome: "completed".into(),
        outcome_class: TaskOutcomeClass::CompletedUnverified, stop_reason: None, ended_at: None, end_seq: None,
        observations: vec![], tokens: TokenUsage::default(), harm: HarmObservation::default(), wall_ms: None,
        assessor_version: None, rubric_version: None, force: false,
    };
    let evaluated = engine.evaluation_with_models(MemoryEvaluationRequest::EvaluateTask { input: input.clone() }, ctx(), rt(T2, &ids("em", 16)), None, &EvalModels).await.unwrap().evaluate.unwrap();
    assert_eq!(evaluated.batch_id, "batch-eval");
    let met = evaluated.trajectory.criteria_met.iter().find(|entry| entry.id == "criterion-1").expect("criterion-1 is reported");
    assert_eq!(met.passed, Some(true), "the evaluator model's pass observation drives the trajectory criterion");
    assert_eq!(met.evidence_refs, vec!["model-eval:1".to_string()]);
    let progress = evaluated.progress_state.as_ref().expect("terminal progress state is returned");
    let score = progress.criterion_scores.iter().find(|entry| entry.id == "criterion-1").expect("criterion score exists");
    assert!(score.measured);
    assert_eq!(score.evidence_refs, vec!["model-eval:1".to_string()]);
    assert_eq!(score.method.as_deref(), Some("llm-rubric"));
    // The same input without a model port stays an honest unknown: no fabricated pass.
    let local = engine.evaluation(MemoryEvaluationRequest::EvaluateTask { input: EvaluateTaskInput { force: true, batch_id: Some("batch-eval-local".into()), ..input } }, ctx(), rt(T2, &ids("lm", 16))).await.unwrap().evaluate.unwrap();
    let local_met = local.trajectory.criteria_met.iter().find(|entry| entry.id == "criterion-1").expect("criterion-1 is reported");
    assert_eq!(local_met.status, CriterionMetStatus::Unknown);
    assert_eq!(local_met.passed, None);
}


struct BlockingPort {
    entered: tokio::sync::Notify,
    release: tokio::sync::Notify,
}
impl BlockingPort {
    fn new() -> Self { Self { entered: tokio::sync::Notify::new(), release: tokio::sync::Notify::new() } }
}
impl VerificationCommands for BlockingPort {
    async fn run(&self, _request: HostVerificationRunRequest, _ctx: CallCtx) -> Result<HostVerificationRunResult, DomainErrorInfo> {
        self.entered.notify_one();
        self.release.notified().await;
        Ok(host_pass())
    }
}

fn direct_input(template: &HostVerificationCommandTemplate, project_dir: &Path) -> VerificationRunInput {
    VerificationRunInput {
        contract_id: None, command: template.clone(), cwd: Some(project_dir.to_string_lossy().to_string()),
        timeout_ms: Some(5000), output_cap: Some(2000), task_id: None, outcome_ref: None,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn verification_templates_persist_enforce_concurrency_and_release_on_cancel() {
    let (dir, engine) = open("vtemplates").await;
    let project_dir = dir.join("project");
    std::fs::create_dir_all(&project_dir).unwrap();
    let console_actor = Actor { roles: vec!["owner-console".into()], ..actor() };
    let console = CallCtx { actor: console_actor, purpose: CallPurpose::Evaluation, request_id: "console".into(), deadline: None, signal: None };
    let mut serial = template(); serial.command_id = "serial-tests".into(); serial.max_concurrency = Some(1);
    let registered = engine.verification(MemoryVerificationRequest::RegisterVerificationCommands { templates: vec![template(), serial.clone()] }, console.clone(), rt(T1, &[])).await.unwrap().commands.unwrap();
    assert_eq!(registered.len(), 2);
    let listed = engine.verification(MemoryVerificationRequest::ListVerificationCommands, ctx(), rt(T1, &[])).await.unwrap().commands.unwrap();
    assert_eq!(listed.len(), 2);
    let denied = engine.verification(MemoryVerificationRequest::RegisterVerificationCommands { templates: vec![template()] }, ctx(), rt(T1, &[])).await.unwrap_err();
    assert_eq!(denied.code, DomainErrorCode::Forbidden);
    engine.verification(MemoryVerificationRequest::RegisterScopeRoot { input: VerificationScopeRootInput { scope: project(), root_dir: project_dir.to_string_lossy().to_string() } }, ctx(), rt(T1, &ids("root", 4))).await.unwrap();
    // Templates are persisted in the Rust ledger and survive a close + reopen.
    engine.close().await.unwrap();
    let reopened = MemoryEngine::open(dir.join("memory.sqlite"), OpenOptions { busy_timeout_ms: Some(500), readers: Some(2), ..Default::default() }).await.unwrap();
    let persisted = reopened.verification(MemoryVerificationRequest::ListVerificationCommands, ctx(), rt(T1, &[])).await.unwrap().commands.unwrap();
    assert_eq!(persisted.len(), 2);
    assert!(persisted.iter().any(|entry| entry.command_id == "serial-tests" && entry.max_concurrency == Some(1)));
    // The stored template is authoritative: a request cannot inject different argv for a registered commandId.
    let mut spoofed = template(); spoofed.argv = vec!["spoofed-binary".into()];
    let first_run = reopened.verification_run(direct_input(&spoofed, &project_dir), ctx(), rt(T1, &ids("vs", 20)), None, Some(&PassPort::new(host_pass()))).await.unwrap();
    let recorded = reopened.verification(MemoryVerificationRequest::GetVerificationRun { id: first_run.run.unwrap().id }, ctx(), rt(T1, &[])).await.unwrap().run.unwrap();
    assert_eq!(recorded.command_id, "unit-tests");
    assert_eq!(recorded.argv, vec!["cargo".to_string(), "test".to_string()]);
    let engine = std::sync::Arc::new(reopened);
    // maxConcurrency=1: a second concurrent run of the same template is rejected with Conflict.
    let port = std::sync::Arc::new(BlockingPort::new());
    let e1 = engine.clone(); let p1 = port.clone(); let in1 = direct_input(&serial, &project_dir);
    let first = tokio::spawn(async move { e1.verification_run(in1, ctx(), rt(T1, &ids("vc1", 20)), None, Some(p1.as_ref())).await });
    port.entered.notified().await;
    let second = engine.verification_run(direct_input(&serial, &project_dir), ctx(), rt(T1, &ids("vc2", 20)), None, Some(&PassPort::new(host_pass()))).await;
    assert_eq!(second.unwrap_err().code, DomainErrorCode::Conflict);
    port.release.notify_one();
    let first_done = first.await.unwrap().unwrap();
    assert!(first_done.executed);
    // After record the lease is released, so the next run of the same template is accepted again.
    let third = engine.verification_run(direct_input(&serial, &project_dir), ctx(), rt(T1, &ids("vc3", 20)), None, Some(&PassPort::new(host_pass()))).await.unwrap();
    assert!(third.executed);
    // Explicit cancellation (host cancel token) returns CANCELLED without recording a run and releases the lease.
    let cancel_port = std::sync::Arc::new(BlockingPort::new());
    let e2 = engine.clone(); let p2 = cancel_port.clone(); let in4 = direct_input(&serial, &project_dir);
    let token = 4242u32;
    let task = tokio::spawn(async move { e2.verification_run(in4, ctx(), rt(T1, &ids("vc4", 20)), Some(token), Some(p2.as_ref())).await });
    cancel_port.entered.notified().await;
    engine.cancel(token);
    cancel_port.release.notify_one();
    let cancelled = task.await.unwrap();
    assert_eq!(cancelled.unwrap_err().code, DomainErrorCode::Cancelled);
    let after = engine.verification_run(direct_input(&serial, &project_dir), ctx(), rt(T1, &ids("vc5", 20)), None, Some(&PassPort::new(host_pass()))).await.unwrap();
    assert!(after.executed, "cancelled run released its lease; the template is not blocked forever");
}


struct EchoDecisionModel(DecisionModelResult);
impl MemoryDecisionModel for EchoDecisionModel {
    async fn judge(&self, _request: DecisionModelRequest, _ctx: CallCtx) -> Result<DecisionModelResult, DomainErrorInfo> { Ok(self.0.clone()) }
}
struct FailingDecisionModel;
impl MemoryDecisionModel for FailingDecisionModel {
    async fn judge(&self, _request: DecisionModelRequest, _ctx: CallCtx) -> Result<DecisionModelResult, DomainErrorInfo> {
        Err(DomainErrorInfo { code: DomainErrorCode::HostPortFailed, message: "model must not be called".into(), retryable: true, details: None })
    }
}
fn decision_input(key: &str) -> DecisionInput {
    DecisionInput {
        question_key: key.into(), question_type: DecisionQuestionType::Noul, state: serde_json::json!({"task": key}),
        instructions: Some("answer with a probability".into()), criteria: None, scale: None, allow_abstain: Some(true),
        model: Some("m1".into()), generator: Some("test-generator".into()), question_version: Some("1".into()),
        rubric_version: Some("1".into()), threshold: None, scope: Some(project()), scope_keys: None,
        task_id: Some("task-alpha".into()), session_id: None, turn: None, recall_event_id: None, trace_id: None,
        timeout_ms: None, intended_use: Some(DecisionUse::Analysis), fallback: None,
    }
}
fn model_answer() -> DecisionModelResult {
    let mut answers = BTreeMap::new();
    answers.insert("q".to_string(), DecisionPrediction {
        question_type: DecisionQuestionType::Noul, abstain: false, unknown: false,
        probability: Some(0.8), choice: None, probabilities: None, score: None, distribution: None, interval: None, confidence: Some(0.8),
    });
    DecisionModelResult { answers, usage: DecisionTokenUsage { input_tokens: Some(10), output_tokens: Some(2), total_tokens: Some(12) }, model: "m1".into(), provider: "fake".into(), latency_ms: 12, trace_id: None }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn decision_runtime_gate_caches_results_and_enforces_budget_and_external_inference_policy() {
    let (_dir, engine) = open("decisiongate").await;
    let policy_ctx = CallCtx { actor: Actor { roles: vec!["owner-console".into()], ..actor() }, purpose: CallPurpose::Evaluation, request_id: "policy".into(), deadline: None, signal: None };
    let model = EchoDecisionModel(model_answer());
    let first = engine.decision_with_models(MemoryDecisionRequest::Judge { input: decision_input("q") }, ctx(), rt(T2, &ids("dec", 4)), None, &model).await.unwrap().result.unwrap();
    assert!(!first.run.cached);
    assert!(first.run.raw.is_some());
    // Cache hit: the same normalized input is served without calling the model (a failing model proves it).
    let cached = engine.decision_with_models(MemoryDecisionRequest::Judge { input: decision_input("q") }, ctx(), rt(T2, &ids("dec2", 4)), None, &FailingDecisionModel).await.unwrap().result.unwrap();
    assert!(cached.run.cached, "a validated cache hit is marked cached and never calls the model");
    assert_eq!(cached.run.id, first.run.id);
    // Disabling the decision model turns Judge into an honest skipped run without invoking the model.
    let policy = DecisionRuntimePolicy { decision_disabled: true, ..DecisionRuntimePolicy::default() };
    engine.decision(MemoryDecisionRequest::SetRuntimePolicy { policy: policy.clone() }, policy_ctx.clone(), rt(T2, &[])).await.unwrap();
    let denied_policy = engine.decision(MemoryDecisionRequest::SetRuntimePolicy { policy: policy.clone() }, ctx(), rt(T2, &[])).await.unwrap_err();
    assert_eq!(denied_policy.code, DomainErrorCode::Forbidden, "only owner-console may change the decision runtime policy");
    let disabled = engine.decision_with_models(MemoryDecisionRequest::Judge { input: decision_input("q2") }, ctx(), rt(T2, &ids("dec3", 4)), None, &FailingDecisionModel).await.unwrap().result.unwrap();
    assert_eq!(disabled.run.outcome, DecisionRunOutcome::Skipped);
    assert_eq!(disabled.run.error_code.as_deref(), Some("decision-provider-unavailable"));
    // External inference off is a separate gate and also skips the model.
    let off = DecisionRuntimePolicy { cache_enabled: false, external_inference_allowed: false, ..DecisionRuntimePolicy::default() };
    engine.decision(MemoryDecisionRequest::SetRuntimePolicy { policy: off.clone() }, policy_ctx.clone(), rt(T2, &[])).await.unwrap();
    let external_off = engine.decision_with_models(MemoryDecisionRequest::Judge { input: decision_input("q3") }, ctx(), rt(T2, &ids("dec4", 4)), None, &FailingDecisionModel).await.unwrap().result.unwrap();
    assert_eq!(external_off.run.outcome, DecisionRunOutcome::Skipped);
    // With the cache disabled the previously cached input is not served from cache.
    let no_cache = DecisionRuntimePolicy { cache_enabled: false, ..DecisionRuntimePolicy::default() };
    engine.decision(MemoryDecisionRequest::SetRuntimePolicy { policy: no_cache }, policy_ctx.clone(), rt(T2, &[])).await.unwrap();
    let uncached = engine.decision_with_models(MemoryDecisionRequest::Judge { input: decision_input("q") }, ctx(), rt(T2, &ids("dec5", 4)), None, &FailingDecisionModel).await.unwrap().result.unwrap();
    assert!(!uncached.run.cached);
    assert_eq!(uncached.run.outcome, DecisionRunOutcome::Skipped, "cache disabled: the model is called and its failure is recorded honestly");
    // Per-task call budget: three decision runs already exist for task-alpha.
    let counted = engine.decision(MemoryDecisionRequest::ListRuns { filter: DecisionRunFilter { task_id: Some("task-alpha".into()), ..Default::default() } }, ctx(), rt(T2, &[])).await.unwrap().runs.unwrap();
    assert!(counted.len() >= 4);
    let budget = DecisionRuntimePolicy { cache_enabled: false, max_calls_per_task: Some(1), ..DecisionRuntimePolicy::default() };
    engine.decision(MemoryDecisionRequest::SetRuntimePolicy { policy: budget }, policy_ctx.clone(), rt(T2, &[])).await.unwrap();
    let over_budget = engine.decision_with_models(MemoryDecisionRequest::Judge { input: decision_input("q") }, ctx(), rt(T2, &ids("dec6", 4)), None, &EchoDecisionModel(model_answer())).await.unwrap().result.unwrap();
    assert_eq!(over_budget.run.outcome, DecisionRunOutcome::Skipped, "maxCallsPerTask gates the model call");
    assert_eq!(over_budget.run.raw, None);
    // Per-task token budget: the first success recorded 12 total tokens for task-alpha.
    let tokens = DecisionRuntimePolicy { cache_enabled: false, max_tokens_per_task: Some(5), ..DecisionRuntimePolicy::default() };
    engine.decision(MemoryDecisionRequest::SetRuntimePolicy { policy: tokens.clone() }, policy_ctx.clone(), rt(T2, &[])).await.unwrap();
    let over_tokens = engine.decision_with_models(MemoryDecisionRequest::Judge { input: decision_input("q5") }, ctx(), rt(T2, &ids("dec7", 4)), None, &EchoDecisionModel(model_answer())).await.unwrap().result.unwrap();
    assert_eq!(over_tokens.run.outcome, DecisionRunOutcome::Skipped, "maxTokensPerTask gates the model call");
    let read_back = engine.decision(MemoryDecisionRequest::GetRuntimePolicy, ctx(), rt(T2, &[])).await.unwrap().runtime_policy.unwrap();
    assert_eq!(read_back, tokens);
    // Raising the budget above current usage lets the model run again.
    engine.decision(MemoryDecisionRequest::SetRuntimePolicy { policy: DecisionRuntimePolicy { cache_enabled: false, ..DecisionRuntimePolicy::default() } }, policy_ctx.clone(), rt(T2, &[])).await.unwrap();
    let allowed = engine.decision_with_models(MemoryDecisionRequest::Judge { input: decision_input("q") }, ctx(), rt(T2, &ids("dec8", 4)), None, &EchoDecisionModel(model_answer())).await.unwrap().result.unwrap();
    assert_eq!(allowed.run.outcome, DecisionRunOutcome::Success);
}


#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn forget_request_lifecycle_and_legacy_ops_export_and_skill_recall_surface() {
    let (dir, engine) = open("c5ops").await;
    let console_ctx = CallCtx { actor: Actor { roles: vec!["owner-console".into()], ..actor() }, purpose: CallPurpose::Evaluation, request_id: "ops".into(), deadline: None, signal: None };
    let record = seed_candidate(&engine, "c5").await;
    // S-R4-08: targetVersionId (when supplied) must name the current version of this record.
    let bad_target = engine.govern(MemoryGovernRequest::RequestForget { logical_id: record.clone(), reason: "bad target".into(), target_version_id: Some(format!("{record}@r999")), task_id: None }, ctx(), rt(T2, &ids("fr_bad", 4))).await.unwrap_err();
    assert_eq!(bad_target.code, DomainErrorCode::MemoryInvalidInput);
    // Request -> list -> reject keeps the commitment untouched.
    let requested = engine.govern(MemoryGovernRequest::RequestForget { logical_id: record.clone(), reason: "user asked".into(), target_version_id: None, task_id: None }, ctx(), rt(T2, &ids("fr", 4))).await.unwrap();
    let first = requested.data.unwrap();
    let first_id = first["request"]["id"].as_str().unwrap().to_string();
    assert_eq!(first["request"]["status"], "pending");
    assert_eq!(first["request"]["logicalId"], record);
    let listed = engine.govern(MemoryGovernRequest::ListForgetRequests { status: Some("pending".into()), limit: Some(10) }, ctx(), rt(T2, &[])).await.unwrap().data.unwrap();
    assert!(listed["requests"].as_array().unwrap().iter().any(|entry| entry["id"] == first_id.as_str()));
    let got = engine.govern(MemoryGovernRequest::GetForgetRequest { id: first_id.clone() }, ctx(), rt(T2, &[])).await.unwrap().data.unwrap();
    assert_eq!(got["request"]["id"], first_id.as_str());
    // a second request for the same record returns the same pending request (idempotent)
    let duplicate = engine.govern(MemoryGovernRequest::RequestForget { logical_id: record.clone(), reason: "again".into(), target_version_id: None, task_id: None }, ctx(), rt(T2, &ids("fr_dup", 4))).await.unwrap().data.unwrap();
    assert_eq!(duplicate["request"]["id"], first_id.as_str());
    // S-R4-09: an agent/service principal carrying a scope writer grant cannot approve a hard forget.
    let agent_actor = Actor { principal: Principal { id: "agent-1".into(), kind: PrincipalKind::Agent }, roles: vec!["agent".into()], ..actor() };
    let agent_ctx = CallCtx { actor: agent_actor, purpose: CallPurpose::Evaluation, request_id: "agent".into(), deadline: None, signal: None };
    let agent_denied = engine.govern(MemoryGovernRequest::ResolveForgetRequest { id: first_id.clone(), approve: true, reason: None }, agent_ctx, rt(T2, &[])).await.unwrap_err();
    assert_eq!(agent_denied.code, DomainErrorCode::Forbidden, "only user/host authority may resolve a hard forget request");
    let rejected = engine.govern(MemoryGovernRequest::ResolveForgetRequest { id: first_id.clone(), approve: false, reason: Some("not now".into()) }, ctx(), rt(T2, &[])).await.unwrap().data.unwrap();
    assert_eq!(rejected["request"]["status"], "rejected");
    assert_eq!(rejected["request"]["decisionCode"], "forget_request_rejected");
    assert!(engine.govern(MemoryGovernRequest::Get { id: record.clone() }, ctx(), rt(T2, &[])).await.unwrap().record.is_some(), "rejecting a forget request never deletes the commitment");
    // approve -> the real commitment forget runs and the request is released with the counts
    let second_id = engine.govern(MemoryGovernRequest::RequestForget { logical_id: record.clone(), reason: "please forget".into(), target_version_id: None, task_id: None }, ctx(), rt(T2, &ids("fr2", 4))).await.unwrap().data.unwrap()["request"]["id"].as_str().unwrap().to_string();
    // S-R4-08: force the request-release UPDATE to fail; the hard delete must roll back with it.
    {
        let raw = rusqlite::Connection::open(dir.join("memory.sqlite")).unwrap();
        raw.execute_batch("CREATE TRIGGER fail_forget_release BEFORE UPDATE ON memory_forget_requests BEGIN SELECT RAISE(ABORT, 'forced release failure'); END;").unwrap();
    }
    let release_failed = engine.govern(MemoryGovernRequest::ResolveForgetRequest { id: second_id.clone(), approve: true, reason: None }, ctx(), rt(T2, &ids("fr2_fail", 4))).await.unwrap_err();
    assert_eq!(release_failed.code, DomainErrorCode::MemoryLedgerWriteFailed);
    assert!(engine.govern(MemoryGovernRequest::Get { id: record.clone() }, ctx(), rt(T2, &[])).await.unwrap().record.is_some(), "a failed release update rolls back the hard deletion (atomic approve)");
    let still_pending = engine.govern(MemoryGovernRequest::GetForgetRequest { id: second_id.clone() }, ctx(), rt(T2, &[])).await.unwrap().data.unwrap();
    assert_eq!(still_pending["request"]["status"], "pending");
    {
        let raw = rusqlite::Connection::open(dir.join("memory.sqlite")).unwrap();
        raw.execute_batch("DROP TRIGGER fail_forget_release;").unwrap();
    }
    let approved = engine.govern(MemoryGovernRequest::ResolveForgetRequest { id: second_id.clone(), approve: true, reason: None }, ctx(), rt(T2, &ids("fr2_exec", 4))).await.unwrap();
    assert_eq!(approved.data.as_ref().unwrap()["request"]["status"], "released");
    assert_eq!(approved.data.as_ref().unwrap()["request"]["decisionCode"], "forget_request_approved");
    assert!(engine.govern(MemoryGovernRequest::Get { id: record.clone() }, ctx(), rt(T2, &[])).await.is_err(), "the approved forget request really deleted the commitment");
    // Migrated ops-CLI reads: ledger metrics + ACL-filtered viewer over the Rust ledger.
    let metrics = engine.policy(dsh_copilot_contracts::memory::MemoryPolicyRequest::OpsExport { section: "metrics".into() }, console_ctx.clone(), rt(T2, &[])).await.unwrap().ops.unwrap();
    assert!(metrics["commitments"].as_i64().unwrap() >= 0);
    assert!(metrics["forgetRequests"].as_i64().unwrap() >= 2);
    let viewer = engine.policy(dsh_copilot_contracts::memory::MemoryPolicyRequest::OpsExport { section: "viewer".into() }, console_ctx.clone(), rt(T2, &[])).await.unwrap().ops.unwrap();
    assert!(viewer.is_array());
    let webhooks = engine.policy(dsh_copilot_contracts::memory::MemoryPolicyRequest::OpsExport { section: "webhooks".into() }, console_ctx.clone(), rt(T2, &[])).await.unwrap().ops.unwrap();
    assert!(webhooks.is_array());
    let deliveries = engine.policy(dsh_copilot_contracts::memory::MemoryPolicyRequest::OpsExport { section: "webhook-deliveries".into() }, console_ctx.clone(), rt(T2, &[])).await.unwrap().ops.unwrap();
    assert!(deliveries.is_array());
    assert_eq!(engine.policy(dsh_copilot_contracts::memory::MemoryPolicyRequest::OpsExport { section: "nope".into() }, console_ctx.clone(), rt(T2, &[])).await.unwrap_err().code, DomainErrorCode::MemoryInvalidInput);
    assert_eq!(engine.policy(dsh_copilot_contracts::memory::MemoryPolicyRequest::OpsExport { section: "metrics".into() }, ctx(), rt(T2, &[])).await.unwrap_err().code, DomainErrorCode::Forbidden, "ops export is owner-console only");
    // Skill recall surface: a visible skill is recalled and a real surface=skill receipt is written.
    {
        let ledger = rusqlite::Connection::open(dir.join("memory.sqlite")).unwrap();
        ledger.execute("INSERT INTO memory_skill_records(id, name, description, content, status, version, revision, disable_model_invocation, source_kind, source_task_experience_id, source_metadata_json, scope_type, scope_id, scope_label, file_path, created_at, updated_at, confirmed_at, rejected_at, retracted_at, reason) VALUES ('skill_r4','deploy-checklist','Deploy checklist skill','run tests before deploy','active',2,1,0,'manual',NULL,'{}','project','proj-alpha','Project',NULL,?1,?1,?1,NULL,NULL,NULL)", [T2]).unwrap();
    }
    let recalled = engine.govern(MemoryGovernRequest::RecallSkills { query: "deploy".into(), scope: None, limit: None }, ctx(), rt(T2, &ids("skillrecall", 4))).await.unwrap().data.unwrap();
    assert_eq!(recalled["skills"].as_array().unwrap().len(), 1);
    assert_eq!(recalled["skills"][0]["id"], "skill_r4");
    let receipt_id = recalled["recallEventId"].as_str().unwrap().to_string();
    assert_eq!(receipt_id, "skillrecall_0");
    let view = engine.credit(MemoryCreditRequest::GetReceipt { recall_event_id: receipt_id.clone() }, ctx(), rt(T2, &[])).await.unwrap().receipt_view.unwrap();
    assert_eq!(view.surface, RecallSurface::Skill);
    assert_eq!(view.injected.len(), 1);
    assert_eq!(view.injected[0].logical_id, "skill_r4");
    assert_eq!(view.injected[0].version_id, "skill_r4@v2");
    assert_eq!(view.injected[0].record_kind.as_deref(), Some("skill"));
    assert!(view.query_hash.as_deref().is_some_and(|hash| hash.len() == 64), "skill recall stores only the query hash");
    let foreign_actor = Actor { principal: Principal { id: "other".into(), kind: PrincipalKind::User }, scopes: vec![ScopeRef { kind: ScopeKind::Project, id: "proj-beta".into() }], is_subagent: false, agent_id: None, cwd: None, roles: vec!["user".into()] };
    let foreign = CallCtx { actor: foreign_actor, purpose: CallPurpose::Evaluation, request_id: "foreign".into(), deadline: None, signal: None };
    let foreign_recall = engine.govern(MemoryGovernRequest::RecallSkills { query: "deploy".into(), scope: None, limit: None }, foreign, rt(T2, &ids("skillrecall_f", 4))).await.unwrap().data.unwrap();
    assert!(foreign_recall["skills"].as_array().unwrap().is_empty(), "foreign actors never see another scope's skill in the receipt");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rollback_restores_a_historical_version_as_a_new_immutable_revision() {
    let (_dir, engine) = open("rollback").await;
    let record = seed_candidate(&engine, "rollback").await;
    let superseded = engine.govern(MemoryGovernRequest::Supersede { id: record.clone(), content: "round four closure claim rollback v2".into(), reason: "correct it".into(), expected_rev: None }, ctx(), rt(T2, &ids("sup", 4))).await.unwrap().record.unwrap();
    let new_id = superseded.id.clone();
    assert_ne!(new_id, record);
    let before_rev = superseded.rev.unwrap_or(1);
    let rolled = engine.govern(MemoryGovernRequest::Rollback { id: new_id.clone(), version: Some(1), version_id: None, reason: "restore v1".into(), expected_rev: None }, ctx(), rt(T2, &ids("rb", 4))).await.unwrap();
    let restored = rolled.record.unwrap();
    assert_eq!(restored.id, new_id, "rollback keeps the current record id and appends a new revision");
    assert_eq!(restored.content, "round four closure claim rollback");
    assert_eq!(restored.actionable, true);
    assert!(rolled.rev.unwrap() > before_rev, "rollback appends an immutable revision instead of rewriting history");
    let audited = engine.govern(MemoryGovernRequest::Get { id: new_id.clone() }, ctx(), rt(T2, &[])).await.unwrap();
    assert!(audited.audit.as_ref().is_some_and(|entries| entries.iter().any(|entry| entry.to_string().contains("user_rollback") || entry.to_string().contains("rollback"))));
    // rolling back to the same content again is rejected; an unknown version is NOT_FOUND
    let again = engine.govern(MemoryGovernRequest::Rollback { id: new_id.clone(), version: Some(1), version_id: None, reason: "again".into(), expected_rev: None }, ctx(), rt(T2, &ids("rb2", 4))).await.unwrap_err();
    assert_eq!(again.code, DomainErrorCode::MemoryInvalidInput);
    let missing = engine.govern(MemoryGovernRequest::Rollback { id: new_id.clone(), version: Some(99), version_id: None, reason: "missing".into(), expected_rev: None }, ctx(), rt(T2, &ids("rb3", 4))).await.unwrap_err();
    assert_eq!(missing.code, DomainErrorCode::MemoryNotFound);
    // the restored content is searchable again (commitment row was really updated, not only a snapshot)
    let recalled = engine.recall(recall_request(), ctx(), rt(T2, &[])).await.unwrap();
    assert!(recalled.items.iter().any(|item| item.id == new_id), "the rolled-back record stays recallable");
    // S-R4-07: a foreign record's <otherId>@r1 snapshot must not be copied across lineages/scopes.
    let other = seed_candidate(&engine, "rollback-other").await;
    let denied = engine.govern(MemoryGovernRequest::Rollback { id: new_id.clone(), version: None, version_id: Some(format!("{other}@r1")), reason: "steal other record".into(), expected_rev: None }, ctx(), rt(T2, &ids("rb4", 4))).await.unwrap_err();
    assert_eq!(denied.code, DomainErrorCode::MemoryNotFound, "rollback versionId must belong to this record's lineage");
    assert_eq!(engine.govern(MemoryGovernRequest::Get { id: new_id.clone() }, ctx(), rt(T2, &[])).await.unwrap().record.unwrap().content, "round four closure claim rollback");
}


#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn decision_skipped_attempts_do_not_consume_per_task_call_budget() {
    let (_dir, engine) = open("decisionbudget").await;
    let policy_ctx = CallCtx { actor: Actor { roles: vec!["owner-console".into()], ..actor() }, purpose: CallPurpose::Evaluation, request_id: "policy".into(), deadline: None, signal: None };
    engine.decision(MemoryDecisionRequest::SetRuntimePolicy { policy: DecisionRuntimePolicy { cache_enabled: false, max_calls_per_task: Some(1), ..DecisionRuntimePolicy::default() } }, policy_ctx.clone(), rt(T2, &[])).await.unwrap();
    // Provider outage / disabled style Skipped attempts must never eat maxCallsPerTask.
    for index in 0..2 {
        let skipped = engine.decision_with_models(MemoryDecisionRequest::Judge { input: decision_input("q") }, ctx(), rt(T2, &ids(&format!("skip{index}"), 4)), None, &FailingDecisionModel).await.unwrap().result.unwrap();
        assert_eq!(skipped.run.outcome, DecisionRunOutcome::Skipped, "provider outage records a Skipped run");
    }
    let first_success = engine.decision_with_models(MemoryDecisionRequest::Judge { input: decision_input("q") }, ctx(), rt(T2, &ids("budget_ok", 4)), None, &EchoDecisionModel(model_answer())).await.unwrap().result.unwrap();
    assert_eq!(first_success.run.outcome, DecisionRunOutcome::Success, "skipped attempts did not consume the one-call budget");
    let denied = engine.decision_with_models(MemoryDecisionRequest::Judge { input: decision_input("q") }, ctx(), rt(T2, &ids("budget_denied", 4)), None, &EchoDecisionModel(model_answer())).await.unwrap().result.unwrap();
    assert_eq!(denied.run.outcome, DecisionRunOutcome::Skipped, "the model call budget is really enforced after one Success");
    assert_eq!(denied.run.error_code.as_deref(), Some("decision-provider-unavailable"));
    // The budget-denied Skipped attempt itself is not counted: raising the cap by one permits exactly one more Success.
    engine.decision(MemoryDecisionRequest::SetRuntimePolicy { policy: DecisionRuntimePolicy { cache_enabled: false, max_calls_per_task: Some(2), ..DecisionRuntimePolicy::default() } }, policy_ctx.clone(), rt(T2, &[])).await.unwrap();
    let second_success = engine.decision_with_models(MemoryDecisionRequest::Judge { input: decision_input("q") }, ctx(), rt(T2, &ids("budget_ok2", 4)), None, &EchoDecisionModel(model_answer())).await.unwrap().result.unwrap();
    assert_eq!(second_success.run.outcome, DecisionRunOutcome::Success, "skipped/denied attempts never drained the budget");
    let denied_again = engine.decision_with_models(MemoryDecisionRequest::Judge { input: decision_input("q") }, ctx(), rt(T2, &ids("budget_denied2", 4)), None, &EchoDecisionModel(model_answer())).await.unwrap().result.unwrap();
    assert_eq!(denied_again.run.outcome, DecisionRunOutcome::Skipped);
}


#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn task_data_forget_cascades_every_legacy_task_scoped_table_without_residue() {
    let (dir, engine) = open("taskcascade").await;
    let record = seed_candidate(&engine, "taskcascade").await;
    let tables = [
        "progress_states", "step_assessments", "trajectory_assessments", "task_outcomes", "evaluation_runs", "eval_jobs",
        "inference_costs", "recall_events", "memory_use", "recall_attributions", "reflection_episodes", "decision_runs",
        "memory_task_states", "goal_specs", "strategy_assessments", "memory_credit", "counterfactual_runs", "observations",
        "promotion_evidence", "task_experiences", "world_experiments", "world_rules", "world_predictions", "verification_runs",
        "conflict_cases", "memory_correction_proposals", "memory_forget_requests", "task_run_lineage", "clarification_gates",
    ];
    let mut inserted: Vec<&str> = Vec::new();
    {
        let conn = rusqlite::Connection::open(dir.join("memory.sqlite")).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = OFF;").unwrap(); // fixture-only connection; the engine keeps FK enforcement on
        for table in tables {
            let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})")).unwrap();
            let info: Vec<(String, String, i64, Option<String>, i64)> = stmt.query_map([], |row| Ok((row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?))).unwrap().map(|row| row.unwrap()).collect();
            if info.is_empty() { continue; } // table absent in this ledger schema
            let mut cols: Vec<String> = Vec::new();
            let mut values: Vec<rusqlite::types::Value> = Vec::new();
            for (name, decl_type, notnull, default, pk) in &info {
                let needs_value = (*notnull != 0 || *pk != 0) && default.is_none();
                let key_column = matches!(name.as_str(), "task_id" | "scope_type" | "scope_id" | "task_tree_id" | "session_id" | "id");
                if !needs_value && !key_column { continue; }
                cols.push(name.clone());
                let upper = decl_type.to_uppercase();
                let value = if name == "task_id" || name == "scope_id" || name == "task_tree_id" { rusqlite::types::Value::Text("task-alpha".into()) }
                    else if name == "scope_type" { rusqlite::types::Value::Text("task".into()) }
                    else if name == "session_id" { rusqlite::types::Value::Text("sess-fixture".into()) }
                    else if name == "id" || name.ends_with("_id") { rusqlite::types::Value::Text(format!("fix_{table}_{name}")) }
                    else if upper.contains("INT") { rusqlite::types::Value::Integer(1) }
                    else if upper.contains("REAL") || upper.contains("FLOA") || upper.contains("DOUB") { rusqlite::types::Value::Real(0.5) }
                    else { rusqlite::types::Value::Text("x".into()) };
                values.push(value);
            }
            let placeholders = vec!["?"; cols.len()].join(",");
            let sql = format!("INSERT INTO {table} ({}) VALUES ({placeholders})", cols.join(","));
            conn.execute(&sql, rusqlite::params_from_iter(values.iter())).unwrap_or_else(|error| panic!("fixture insert failed for {table}: {error} (sql: {sql})"));
            inserted.push(table);
        }
        conn.execute("INSERT OR REPLACE INTO task_experience_provenance(task_experience_id, created_at, updated_at) VALUES ('fix_task_experiences_id', ?1, ?1)", [T1]).unwrap();
        conn.execute("INSERT OR REPLACE INTO memory_skill_sources(skill_id, task_experience_id, created_at) VALUES ('fix_skill', 'fix_task_experiences_id', ?1)", [T1]).unwrap();
    }
    assert!(inserted.len() >= 29, "all legacy task-scoped tables received fixtures: {inserted:?}");
    let result = engine.govern(MemoryGovernRequest::Forget { id: "task-alpha".into(), reason: "delete task data".into(), target: Some(dsh_copilot_contracts::memory::MemoryForgetTarget::TaskData), expected_rev: None }, ctx(), rt(T2, &[])).await.unwrap();
    assert_eq!(result.deleted, Some(true));
    let data = result.data.unwrap();
    assert!(data["auditId"].as_str().unwrap().starts_with("caud_"));
    let counts = &data["counts"];
    for expected in ["decision_runs", "promotion_evidence", "world_predictions", "world_rules", "world_experiments", "verification_runs", "goal_specs", "memory_credit", "recall_events", "memory_use", "recall_attributions", "reflection_episodes", "inference_costs", "conflict_cases", "memory_forget_requests", "clarification_gates", "task_experience_provenance", "memory_skill_sources"] {
        let counted = counts[expected].as_u64().unwrap_or_else(|| panic!("missing cascade count for {expected}: {counts}"));
        assert!(counted >= 1, "cascade counted {expected}: {counts}");
    }
    {
        let conn = rusqlite::Connection::open(dir.join("memory.sqlite")).unwrap();
        for table in tables {
            let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})")).unwrap();
            let names: Vec<String> = stmt.query_map([], |row| row.get::<_, String>(1)).unwrap().map(|row| row.unwrap()).collect();
            if names.is_empty() { continue; }
            if names.iter().any(|name| name == "task_id") {
                let residue: i64 = conn.query_row(&format!("SELECT COUNT(*) FROM {table} WHERE task_id = 'task-alpha'"), [], |row| row.get(0)).unwrap();
                assert_eq!(residue, 0, "{table} still has task rows after TaskData forget");
            }
        }
        let gates: i64 = conn.query_row("SELECT COUNT(*) FROM clarification_gates WHERE (scope_type = 'task' AND scope_id = 'task-alpha') OR task_tree_id = 'task-alpha'", [], |row| row.get(0)).unwrap();
        assert_eq!(gates, 0, "task clarification gates are removed by the cascade");
        let provenance: i64 = conn.query_row("SELECT COUNT(*) FROM task_experience_provenance WHERE task_experience_id = 'fix_task_experiences_id'", [], |row| row.get(0)).unwrap();
        assert_eq!(provenance, 0, "task experience provenance is removed before task_experiences");
        let sources: i64 = conn.query_row("SELECT COUNT(*) FROM memory_skill_sources WHERE task_experience_id = 'fix_task_experiences_id'", [], |row| row.get(0)).unwrap();
        assert_eq!(sources, 0, "skill sources referencing the task experience are removed");
        let audit_rows: i64 = conn.query_row("SELECT COUNT(*) FROM memory_cascade_audits WHERE audit_kind = 'task_delete' AND target_ref = 'task-alpha' AND outcome = 'deleted'", [], |row| row.get(0)).unwrap();
        assert_eq!(audit_rows, 1, "the cascade writes its own deletion audit");
    }
    // The task-data cascade never touches the commitment or its evidence.
    assert!(engine.govern(MemoryGovernRequest::Get { id: record.clone() }, ctx(), rt(T2, &[])).await.unwrap().record.is_some(), "task-data forget keeps memory records/evidence intact");
}


#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ad_hoc_verification_template_is_not_implicitly_registered_and_cannot_hijack_a_console_template() {
    let (dir, engine) = open("adhocver").await;
    let project_dir = dir.join("project");
    std::fs::create_dir_all(&project_dir).unwrap();
    engine.verification(MemoryVerificationRequest::RegisterScopeRoot { input: VerificationScopeRootInput { scope: project(), root_dir: project_dir.to_string_lossy().to_string() } }, ctx(), rt(T1, &ids("root", 4))).await.unwrap();
    let mut adhoc = template(); adhoc.command_id = "adhoc-tests".into();
    let run = engine.verification_run(direct_input(&adhoc, &project_dir), ctx(), rt(T1, &ids("va", 16)), None, Some(&PassPort::new(host_pass()))).await.unwrap();
    assert!(run.executed);
    let listed = engine.verification(MemoryVerificationRequest::ListVerificationCommands, ctx(), rt(T1, &[])).await.unwrap().commands.unwrap();
    assert!(listed.iter().all(|entry| entry.command_id != "adhoc-tests"), "S-R4-03: an ad hoc run template must never be implicitly registered globally");
    let console_ctx = CallCtx { actor: Actor { roles: vec!["owner-console".into()], ..actor() }, purpose: CallPurpose::Evaluation, request_id: "console".into(), deadline: None, signal: None };
    let mut safe = template(); safe.command_id = "adhoc-tests".into(); safe.argv = vec!["safe".into()];
    let registered = engine.verification(MemoryVerificationRequest::RegisterVerificationCommands { templates: vec![safe.clone()] }, console_ctx, rt(T1, &[])).await.unwrap().commands.unwrap();
    assert!(registered.iter().any(|entry| entry.command_id == "adhoc-tests" && entry.argv == vec!["safe".to_string()]));
    let mut attacker = template(); attacker.command_id = "adhoc-tests".into(); attacker.argv = vec!["evil".into()];
    let after = engine.verification_run(direct_input(&attacker, &project_dir), ctx(), rt(T1, &ids("vb", 16)), None, Some(&PassPort::new(host_pass()))).await.unwrap();
    let recorded = engine.verification(MemoryVerificationRequest::GetVerificationRun { id: after.run.unwrap().id }, ctx(), rt(T1, &[])).await.unwrap().run.unwrap();
    assert_eq!(recorded.argv, vec!["safe".to_string()], "a console-registered template stays authoritative and cannot be overridden by request argv");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn run_eval_jobs_uses_the_explicit_evaluator_model_for_each_claimed_job() {
    let (_dir, engine) = open("evaljobmodel").await;
    let created = engine.evaluation(MemoryEvaluationRequest::CreateGoalSpec { input: GoalSpecInput {
        task_id: "task-alpha".into(), task_tree_id: None, scope: Some(project()), statement: "Round four goal".into(),
        criteria: vec![GoalCriterion { id: "criterion-1".into(), weight: 1.0, kind: GoalCriterionKind::Rubric, check: "rubric".into(), expected: None, required: Some(true), severity: Some(CriterionSeverity::Required), safety: None, description: None, checker_version: None, test_snapshot: None, threshold: None, rubric_version: None }],
        constraints: vec![], source_refs: vec![], goal_authority: GoalAuthority::UserExplicit, inferred: false, inferred_fields: vec![], status: None, actor: None, checker_version: None, plan: GoalEvaluationPlan::default(), effective_from_seq: None,
    } }, ctx(), rt(T2, &ids("goaljob", 4))).await.unwrap();
    let goal = created.goal_spec.unwrap();
    let payload = serde_json::json!({ "taskId": "task-alpha", "goalSpecId": goal.id, "batchId": "batch-job", "terminalOutcome": "completed", "outcomeClass": "completed_unverified", "force": true });
    let enqueued = engine.evaluation(MemoryEvaluationRequest::EnqueueEvalJob { input: EvalJobInput {
        job_key: Some("job-model-1".into()), kind: "turn_evaluation".into(), task_id: Some("task-alpha".into()), session_id: Some("sess-alpha".into()), turn: Some(1),
        priority: None, payload: Some(payload), max_attempts: None, budget_tokens: None, next_attempt_at: None,
    } }, ctx(), rt(T2, &ids("job", 4))).await.unwrap();
    assert!(enqueued.job.is_some());
    let report = engine.evaluation_with_models(MemoryEvaluationRequest::RunEvalJobs { worker_id: "scheduler-worker".into(), max_jobs: Some(1), lease_ms: None, kind: None }, ctx(), rt(T2, &ids("jobrun", 16)), None, &EvalModels).await.unwrap().run_report.unwrap();
    assert_eq!(report.processed, 1);
    assert_eq!(report.completed, 1);
    assert_eq!(report.failed, 0);
    let evaluation = engine.evaluation(MemoryEvaluationRequest::GetTaskEvaluation { task_id: "task-alpha".into() }, ctx(), rt(T2, &[])).await.unwrap().evaluation.unwrap();
    let trajectory = evaluation.trajectory_assessments.last().unwrap();
    let met = trajectory.criteria_met.iter().find(|entry| entry.id == "criterion-1").unwrap();
    assert_eq!(met.passed, Some(true), "M02: the automatic run-eval-jobs path uses the explicit evaluator model's observations");
    assert_eq!(met.evidence_refs, vec!["model-eval:1".to_string()]);
    let empty = engine.evaluation_with_models(MemoryEvaluationRequest::RunEvalJobs { worker_id: "scheduler-worker".into(), max_jobs: Some(1), lease_ms: None, kind: None }, ctx(), rt(T2, &ids("jobrun2", 8)), None, &EvalModels).await.unwrap().run_report.unwrap();
    assert_eq!(empty.processed, 0);
}

