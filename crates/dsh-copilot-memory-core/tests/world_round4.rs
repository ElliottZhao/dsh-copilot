//! Round 4 W2: world experiment executor/evidence, auto temporal adjudication, claim ref aliases,
//! prediction reflection scheduling, persistent injection dedup, prediction credit downstream and
//! task-experience list/get/copy/transfer.
use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::memory::*;
use dsh_copilot_contracts::memory_credit::*;
use dsh_copilot_contracts::memory_derived::{MemoryDerivedRequest, MemoryDerivedResult, MemoryReflectRequest};
use dsh_copilot_contracts::memory_evaluation::TaskOutcomeClass;
use dsh_copilot_contracts::memory_promotion::*;
use dsh_copilot_contracts::memory_verification::*;
use dsh_copilot_contracts::memory_world::*;
use dsh_copilot_contracts::ports::VerificationCommands;
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const T0: &str = "2026-03-01T00:00:00.000Z";
fn tmp(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-round4-{label}-{}-{nonce}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}
fn project() -> ScopeRef { ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() } }
fn owner() -> Actor {
    Actor { principal: Principal { id: "owner".into(), kind: PrincipalKind::Owner }, scopes: vec![ScopeRef { kind: ScopeKind::User, id: "owner".into() }, project(), ScopeRef { kind: ScopeKind::Task, id: "task-1".into() }], is_subagent: false, agent_id: None, cwd: None, roles: vec!["owner".into()] }
}
fn user(id: &str) -> Actor { Actor { principal: Principal { id: id.into(), kind: PrincipalKind::User }, scopes: vec![ScopeRef { kind: ScopeKind::User, id: id.into() }], is_subagent: false, agent_id: None, cwd: None, roles: vec!["user".into()] } }
fn console() -> Actor { Actor { principal: Principal { id: "owner-console".into(), kind: PrincipalKind::OwnerConsole }, scopes: vec![ScopeRef { kind: ScopeKind::User, id: "owner".into() }], is_subagent: false, agent_id: None, cwd: None, roles: vec!["owner-console".into()] } }
fn ctx_for(actor: &Actor) -> CallCtx { CallCtx { actor: actor.clone(), purpose: CallPurpose::Admin, request_id: "req".into(), deadline: None, signal: None } }
fn ctx() -> CallCtx { ctx_for(&owner()) }
fn rt(now: &str, ids: &[&str]) -> CallRuntime { CallRuntime { now: Some(now.into()), ids: Some(ids.iter().map(|id| id.to_string()).collect()), ..Default::default() } }
async fn open(label: &str) -> (PathBuf, MemoryEngine) {
    let dir = tmp(label);
    let engine = MemoryEngine::open(dir.join("memory.sqlite"), OpenOptions { busy_timeout_ms: Some(500), readers: Some(2), ..Default::default() }).await.unwrap();
    (dir, engine)
}
fn experience_input(child: &str, run: &str, scope: Option<ScopeRef>, summary: &str) -> TaskExperienceInput {
    TaskExperienceInput {
        lineage: TaskExperienceLineage { task_id: format!("task-{child}"), root_session_id: "sess-root".into(), root_turn: 1, parent_session_id: "sess-parent".into(), child_session_id: child.into(), run_id: run.into(), provider: "local-subagent".into(), depth: 1, ancestor_run_ids: vec![], activation_index: 1 },
        task_id: format!("task-{child}"), project_id: Some("proj-alpha".into()), scope, child_session_id: child.into(), run_id: run.into(),
        provider: "local-subagent".into(), stop_reason: "completed".into(), outcome: "success".into(), result_summary: summary.into(),
        validated_findings: vec!["verified finding".into()], failure_modes: vec![], lessons: vec!["lesson".into()], evidence_refs: vec![],
        started_at: T0.into(), ended_at: T0.into(), recorded_at: None, source_kind: Some("local_subagent".into()), intent: Some("test".into()), outcome_class: None, verification_run_ids: None,
    }
}
fn claim(reference: &str, claim_text: &str) -> ConflictClaimInput {
    ConflictClaimInput { r#ref: reference.into(), claim: claim_text.into(), ..Default::default() }
}
async fn remember_candidate(engine: &MemoryEngine, content: &str, id: &str, now: &str) {
    let aux = format!("ev_aux_{id}");
    let remembered = engine.remember(MemoryRememberRequest::Candidate { input: RememberInput { content: content.into(), kind: MemoryKind::Fact, scope: project(), evidence_refs: None, predicate: None, confidence: Some(0.9) } }, ctx(), rt(now, &[&aux, id])).await.unwrap();
    assert_eq!(remembered.record.unwrap().id, id);
}
async fn activate(engine: &MemoryEngine, id: &str, now: &str) -> dsh_copilot_contracts::memory::MemoryGovernResult {
    engine.govern(MemoryGovernRequest::Confirm { id: id.into(), reason: "confirmed".into(), expected_rev: Some(1) }, ctx(), rt(now, &[])).await.unwrap()
}

#[derive(Clone)]
struct FakePort { result: std::sync::Arc<Mutex<Option<Result<HostVerificationRunResult, dsh_copilot_contracts::error::DomainErrorInfo>>>> , seen: std::sync::Arc<Mutex<Vec<HostVerificationRunRequest>>> }
impl FakePort {
    fn new(exit: i64) -> Self { Self { result: std::sync::Arc::new(Mutex::new(Some(Ok(host_outcome(exit))))), seen: std::sync::Arc::new(Mutex::new(Vec::new())) } }
}
fn host_outcome(exit_code: i64) -> HostVerificationRunResult {
    HostVerificationRunResult { exit_code: Some(exit_code), started_at: "2026-03-01T00:00:10.000Z".into(), ended_at: "2026-03-01T00:00:11.000Z".into(), output: "experiment output".into(), output_hash: None, workspace_fingerprint: Some("fp-round4".into()), commit: Some("commit-round4".into()), host_service_version: Some("host/1".into()) }
}
impl VerificationCommands for FakePort {
    async fn run(&self, request: HostVerificationRunRequest, _ctx: CallCtx) -> Result<HostVerificationRunResult, dsh_copilot_contracts::error::DomainErrorInfo> {
        self.seen.lock().unwrap().push(request);
        let inner = self.result.lock().unwrap().take().ok_or_else(|| dsh_copilot_contracts::error::DomainErrorInfo { code: dsh_copilot_contracts::error::DomainErrorCode::HostPortFailed, message: "port exhausted".into(), retryable: true, details: None })?;
        inner
    }
}
fn experiment_template() -> HostVerificationCommandTemplate {
    HostVerificationCommandTemplate { command_id: "unit-tests".into(), kind: VerificationCommandKind::Test, argv: vec!["cargo".into(), "test".into()], cwd: None, timeout_ms: Some(5000), output_cap: Some(500), max_concurrency: Some(1), description: None }
}
fn experiment_input(hypothesis: &str, budget: Option<WorldExperimentBudget>) -> WorldExperimentInput {
    WorldExperimentInput { scope: project(), task_id: Some("task-1".into()), hypothesis_refs: vec![hypothesis.into()], discriminating_test: "Run the host-registered test".into(), allowed_command_id: "unit-tests".into(), expected_if_true: Some("claim holds".into()), expected_if_false: Some("claim fails".into()), budget, signal: None }
}
const RUN_IDS: [&str; 16] = ["vrun_r4", "vaud_r4", "pev_r4_1", "pdec_r4_1", "pev_r4_2", "pdec_r4_2", "pev_r4_3", "pdec_r4_3", "pev_r4_4", "pdec_r4_4", "aux_r4_1", "aux_r4_2", "aux_r4_3", "aux_r4_4", "aux_r4_5", "aux_r4_6"];
const RUN_IDS_FAIL: [&str; 16] = ["vrun_r4f", "vaud_r4f", "pev_r4f_1", "pdec_r4f_1", "pev_r4f_2", "pdec_r4f_2", "pev_r4f_3", "pdec_r4f_3", "pev_r4f_4", "pdec_r4f_4", "auxf_r4_1", "auxf_r4_2", "auxf_r4_3", "auxf_r4_4", "auxf_r4_5", "auxf_r4_6"];

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn experiment_executor_runs_host_port_records_result_and_writes_hypothesis_evidence() {
    let (dir, engine) = open("experiment").await;
    let project_dir = dir.join("repo");
    std::fs::create_dir_all(&project_dir).unwrap();
    engine.verification(MemoryVerificationRequest::RegisterScopeRoot { input: VerificationScopeRootInput { scope: project(), root_dir: project_dir.to_string_lossy().to_string() } }, ctx(), rt(T0, &[])).await.unwrap();
    remember_candidate(&engine, "deploy strategy is blue-green", "rec_hyp", "2026-03-01T00:00:01.000Z").await;
    let confirmed = activate(&engine, "rec_hyp", "2026-03-01T00:00:02.000Z").await;
    assert!(confirmed.ok);
    let created = engine.world(MemoryWorldRequest::CreateExperiment { input: experiment_input("rec_hyp", Some(WorldExperimentBudget { max_runs: 1, max_tokens: None, max_duration_ms: Some(6000) })) }, ctx(), rt("2026-03-01T00:00:03.000Z", &["wexp_r4"])).await.unwrap().experiment.unwrap();
    let port = FakePort::new(0);
    let passed = engine.world_experiment_run(WorldExperimentRunInput { id: created.id.clone(), commands: vec![experiment_template()] }, ctx(), rt("2026-03-01T00:00:04.000Z", &RUN_IDS), None, Some(&port)).await.unwrap();
    assert!(passed.executed);
    assert_eq!(passed.passed, Some(true));
    assert_eq!(passed.outcome_class, TaskOutcomeClass::CompletedUnverified);
    let run_id = passed.run_id.clone().expect("verification run recorded");
    assert_eq!(passed.experiment.runs_used, 1);
    assert_eq!(passed.experiment.status, "completed");
    assert_eq!(passed.experiment.verification_run_ids, vec![run_id.clone()]);
    assert_eq!(passed.experiment.result.as_ref().and_then(|value| value.get("assertsHypothesis")).and_then(|value| value.as_bool()), Some(true));
    assert_eq!(passed.verification_evidence.len(), 1, "one real hypothesis commitment receives evidence");
    assert_eq!(passed.verification_evidence[0].evidence.kind, PromotionEvidenceKind::VerificationPass);
    assert_eq!(passed.verification_evidence[0].evidence.memory_version_id, "rec_hyp");
    assert_eq!(passed.verification_evidence[0].evidence.source_ref.as_deref(), Some(run_id.as_str()));
    assert_eq!(passed.verification_evidence[0].evidence.independence_key, format!("world_experiment:{}", created.id));
    let evidence = engine.promotion(MemoryPromotionRequest::ListEvidence { filter: PolicyEvidenceFilter { memory_version_id: Some("rec_hyp".into()), ..Default::default() } }, ctx(), rt(T0, &[])).await.unwrap().evidence_list.unwrap();
    assert!(evidence.iter().any(|entry| entry.kind == PromotionEvidenceKind::VerificationPass && entry.source_ref.as_deref() == Some(run_id.as_str())));
    let runs = engine.verification(MemoryVerificationRequest::ListVerificationRuns { filter: VerificationRunFilter::default() }, ctx(), rt(T0, &[])).await.unwrap().runs.unwrap();
    assert!(runs.iter().any(|run| run.id == run_id && run.passed == Some(true)));
    let seen = port.seen.lock().unwrap().clone();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].command_id, "unit-tests");
    assert_eq!(seen[0].timeout_ms, 5000, "experiment maxDuration caps the template timeout");

    // A second attempt hits the persisted budget and does not call the host port again.
    let exhausted = engine.world_experiment_run(WorldExperimentRunInput { id: created.id.clone(), commands: vec![experiment_template()] }, ctx(), rt("2026-03-01T00:00:05.000Z", &[]), None, Some(&FakePort::new(0))).await.unwrap();
    assert!(!exhausted.executed);
    assert_eq!(exhausted.reason.as_deref(), Some("experiment_budget_exhausted"));
    assert_eq!(exhausted.experiment.status, "budget_exhausted");
    assert_eq!(exhausted.experiment.runs_used, 1);
    assert_eq!(port.seen.lock().unwrap().len(), 1, "the host port is never called past budget");

    // A failing discriminating test writes failure evidence and a failed experiment status.
    remember_candidate(&engine, "deploy strategy is canary", "rec_hyp_fail", "2026-03-01T00:00:06.000Z").await;
    activate(&engine, "rec_hyp_fail", "2026-03-01T00:00:07.000Z").await;
    let second = engine.world(MemoryWorldRequest::CreateExperiment { input: experiment_input("rec_hyp_fail", Some(WorldExperimentBudget { max_runs: 1, max_tokens: None, max_duration_ms: None })) }, ctx(), rt("2026-03-01T00:00:08.000Z", &["wexp_r4_fail"])).await.unwrap().experiment.unwrap();
    let failed = engine.world_experiment_run(WorldExperimentRunInput { id: second.id.clone(), commands: vec![experiment_template()] }, ctx(), rt("2026-03-01T00:00:09.000Z", &RUN_IDS_FAIL), None, Some(&FakePort::new(1))).await.unwrap();
    assert!(failed.executed);
    assert_eq!(failed.passed, Some(false));
    assert_eq!(failed.outcome_class, TaskOutcomeClass::Failed);
    assert_eq!(failed.experiment.status, "failed");
    assert_eq!(failed.verification_evidence.len(), 1);
    assert_eq!(failed.verification_evidence[0].evidence.kind, PromotionEvidenceKind::VerificationFailure);
    assert_eq!(failed.experiment.result.as_ref().and_then(|value| value.get("assertsHypothesis")).and_then(|value| value.as_bool()), Some(false));

    // Integer-only id budget: no host ids are needed for the immediate non-executed paths.
    let planned = engine.world(MemoryWorldRequest::CreateExperiment { input: experiment_input("rec_hyp_fail", None) }, ctx(), rt("2026-03-01T00:00:10.000Z", &["wexp_r4_planned"])).await.unwrap().experiment.unwrap();
    let no_template = engine.world_experiment_run(WorldExperimentRunInput { id: planned.id.clone(), commands: vec![] }, ctx(), rt("2026-03-01T00:00:10.000Z", &[]), None, Some(&FakePort::new(0))).await;
    assert!(no_template.is_err(), "an experiment without its host-registered template cannot run");
    engine.close().await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn auto_adjudicate_new_record_alias_and_stored_authority_are_applied() {
    let (dir, engine) = open("auto").await;
    // Same claim key, different value: confirming the newer fact closes the old one's validTo.
    remember_candidate(&engine, "database engine is sqlite", "rec_old", "2026-03-01T00:00:01.000Z").await;
    activate(&engine, "rec_old", "2026-03-01T00:00:02.000Z").await;
    remember_candidate(&engine, "database engine is postgres", "rec_new", "2026-03-01T00:00:03.000Z").await;
    activate(&engine, "rec_new", "2026-03-01T00:00:04.000Z").await;
    let old = engine.govern(MemoryGovernRequest::Get { id: "rec_old".into() }, ctx(), rt(T0, &[])).await.unwrap().record.unwrap();
    assert_eq!(old.status, MemoryStatus::Superseded, "auto temporal adjudication supersedes the old fact");
    assert_eq!(old.valid_to.as_deref(), Some("2026-03-01T00:00:03.000Z"), "validity closes at the newer observation, not at confirm time");
    let new = engine.govern(MemoryGovernRequest::Get { id: "rec_new".into() }, ctx(), rt(T0, &[])).await.unwrap().record.unwrap();
    assert_eq!(new.status, MemoryStatus::Active);
    let conflicts = engine.world(MemoryWorldRequest::ListConflicts { filter: ConflictCaseListFilter { r#type: Some(ConflictType::Temporal), ..Default::default() } }, ctx(), rt(T0, &[])).await.unwrap().conflicts.unwrap();
    assert!(conflicts.iter().any(|case| case.claim_refs.contains(&"rec_old".to_string()) && case.claim_refs.contains(&"rec_new".to_string())), "the automatic temporal case is persisted");
    let decisions = engine.promotion(MemoryPromotionRequest::ListDecisions { filter: PolicyDecisionFilter { trigger_kind: Some("conflict_adjudication".into()), ..Default::default() } }, ctx(), rt(T0, &[])).await.unwrap().decisions.unwrap();
    assert!(decisions.iter().any(|decision| decision.logical_id.as_deref() == Some("rec_old") && decision.decision_code == "superseded_by_new_valid_observation"));

    // A confirmation does not auto-supersede an unrelated claim key.
    remember_candidate(&engine, "queue backend is redis", "rec_queue_old", "2026-03-01T00:00:05.000Z").await;
    activate(&engine, "rec_queue_old", "2026-03-01T00:00:06.000Z").await;
    remember_candidate(&engine, "cache backend is memcached", "rec_cache_new", "2026-03-01T00:00:07.000Z").await;
    activate(&engine, "rec_cache_new", "2026-03-01T00:00:08.000Z").await;
    assert_eq!(engine.govern(MemoryGovernRequest::Get { id: "rec_queue_old".into() }, ctx(), rt(T0, &[])).await.unwrap().record.unwrap().status, MemoryStatus::Active);

    // Revision snapshot alias + stored authority: a user-confirmed fact (authority derived from
    // stored user_confirmed/source_trust) wins over a model-submitted candidate when claims omit authority.
    remember_candidate(&engine, "release window opens on monday", "rec_auth_user", "2026-03-01T00:00:09.000Z").await;
    let confirmed = activate(&engine, "rec_auth_user", "2026-03-01T00:00:10.000Z").await;
    assert_eq!(confirmed.record.unwrap().rev, Some(2));
    remember_candidate(&engine, "release window opens on friday", "rec_auth_model", "2026-03-01T00:00:11.000Z").await;
    let adjudicated = engine.world(MemoryWorldRequest::AdjudicateConflict { input: ConflictAdjudicationInput {
        r#type: ConflictType::Normative, scope: project(), task_id: None,
        claims: vec![claim("rec_auth_user@r2", "release window opens on monday"), claim("rec_auth_model", "release window opens on friday")],
        relation: None, evidence_refs: vec![], experiment_ref: None, create_experiment: Some(false), allowed_command_id: None, discriminating_test: None, expected_if_true: None, expected_if_false: None, budget: None, apply: None,
    } }, ctx(), rt("2026-03-01T00:00:12.000Z", &["conf_alias"])).await.unwrap().conflict.unwrap();
    assert_eq!(adjudicated.adjudication.outcome, ConflictOutcome::Winner);
    assert_eq!(adjudicated.adjudication.resolution.winner_ref.as_deref(), Some("rec_auth_user@r2"), "the @rN revision alias resolves to the stored commitment");
    assert!(adjudicated.decisions.iter().any(|decision| decision.get("logicalId").and_then(|value| value.as_str()) == Some("rec_auth_model")));
    let loser = engine.govern(MemoryGovernRequest::Get { id: "rec_auth_model".into() }, ctx(), rt(T0, &[])).await.unwrap().record.unwrap();
    assert_eq!(loser.status, MemoryStatus::Superseded);
    // An unknown revision suffix is never resolved into a fabricated commitment.
    let unknown = engine.world(MemoryWorldRequest::AdjudicateConflict { input: ConflictAdjudicationInput {
        r#type: ConflictType::Temporal, scope: project(), task_id: None,
        claims: vec![claim("rec_auth_user@r99", "release window opens on monday"), claim("rec_auth_model", "release window opens on friday")],
        relation: None, evidence_refs: vec![], experiment_ref: None, create_experiment: Some(false), allowed_command_id: None, discriminating_test: None, expected_if_true: None, expected_if_false: None, budget: None, apply: None,
    } }, ctx(), rt("2026-03-01T00:00:13.000Z", &["conf_unknown_alias"])).await.unwrap().conflict.unwrap();
    assert!(unknown.decisions.is_empty(), "an unknown revision alias is not resolved and writes no decision");
    engine.close().await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

fn prediction_input(resolver: &str, statement: &str, p: f64, deadline: &str, key: &str) -> WorldPredictionInput {
    WorldPredictionInput { scope: Some(project()), task_id: Some("task-1".into()), session_id: None, mode: Some(WorldPredictionMode::Prediction), statement: statement.into(), raw_probability: p, calibrated_probability: Some(p), resolution_rule: "unit tests pass".into(), resolver: resolver.into(), resolver_ref: None, deadline: deadline.into(), validation: None, question_key: Some(key.into()), question_version: Some("v1".into()), model_version: Some("m1".into()), rule_refs: vec![], hypothesis_refs: vec![], state_refs: vec![], evidence_refs: vec![], independence_key: None, calibration_split: None }
}
fn recall_with_session(query: &str, session: Option<&str>) -> MemoryRecallRequest {
    MemoryRecallRequest { query: query.into(), scopes: Some(vec![project()]), kinds: None, statuses: Some(vec![MemoryStatus::Active]), include_history: Some(false), limit: Some(5), max_chars: None, deep: Some(false), as_of: None, session_id: session.map(str::to_string) }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn prediction_reflection_is_scheduled_persistently_and_injection_dedup_survives_turns() {
    let (dir, engine) = open("prediction").await;
    remember_candidate(&engine, "Widget deploy canary rollout requires verification before release", "rec_pred_mem", "2026-03-01T00:00:01.000Z").await;
    activate(&engine, "rec_pred_mem", "2026-03-01T00:00:02.000Z").await;
    for (index, (task, p, observed)) in [("task-c1", 0.9, true), ("task-c1", 0.9, true), ("task-c2", 0.1, false), ("task-c2", 0.1, false)].into_iter().enumerate() {
        let mut input = prediction_input("verification", &format!("calibration sample {index}"), p, "2026-03-10T00:00:00.000Z", "dedup_key");
        input.task_id = Some(task.into());
        let id = format!("cal_dedup_{index}");
        let registered = engine.world(MemoryWorldRequest::RegisterPrediction { input }, ctx(), rt("2026-03-01T00:00:03.000Z", &[id.as_str()])).await.unwrap().prediction.unwrap();
        engine.world(MemoryWorldRequest::SettlePrediction { id: registered.id, input: WorldPredictionSettlement { observed_true: observed, observed_at: None, outcome_ref: None, verification_run_id: None, intervention_contaminated: None, contaminated_reason: None, via: None } }, ctx(), rt("2026-03-01T00:00:03.500Z", &[])).await.unwrap();
    }
    let mut open_input = prediction_input("verification", "Widget deploy canary forecast succeeds this week", 0.7, "2026-03-10T00:00:00.000Z", "dedup_key");
    open_input.calibrated_probability = Some(0.65);
    let open = engine.world(MemoryWorldRequest::RegisterPrediction { input: open_input }, ctx(), rt("2026-03-01T00:00:04.000Z", &["pred_dedup"])).await.unwrap().prediction.unwrap();
    // Receipt context session id participates in the persistent dedup too.
    let first = engine.recall_with_receipt(recall_with_session("widget deploy canary", Some("sess-dedup")), Some(RecallReceiptContext { surface: RecallSurface::AutoCard, task_id: Some("task-1".into()), session_id: Some("sess-dedup".into()), turn: Some(1), step: None, scope: Some(project()), policy_version: None }), ctx(), rt("2026-03-01T00:00:05.000Z", &["recall_r4_1"])).await.unwrap();
    assert_eq!(first.world_predictions.as_ref().map(|items| items.len()), Some(1), "first turn injects the calibrated prediction");
    let receipt_id = first.recall_event_id.clone().unwrap();
    let again = engine.recall_with_receipt(recall_with_session("widget deploy canary", Some("sess-dedup")), Some(RecallReceiptContext { surface: RecallSurface::AutoCard, task_id: Some("task-1".into()), session_id: Some("sess-dedup".into()), turn: Some(2), step: None, scope: Some(project()), policy_version: None }), ctx(), rt("2026-03-01T00:00:06.000Z", &["recall_r4_2"])).await.unwrap();
    assert!(again.world_predictions.is_none(), "the same session never receives the same prediction on a later turn");
    assert!(again.recall_event_id.is_some(), "the second turn still records its own receipt for the memory item");
    let other_session = engine.recall(recall_with_session("widget deploy canary", Some("sess-other")), ctx(), rt("2026-03-01T00:00:07.000Z", &[])).await.unwrap();
    assert!(other_session.world_predictions.is_some(), "a different session still receives the prediction");
    let third = engine.recall(recall_with_session("widget deploy canary", Some("sess-dedup")), ctx(), rt("2026-03-01T00:00:08.000Z", &[])).await.unwrap();
    assert!(third.world_predictions.is_none(), "a request-level sessionId also filters persistently");

    // Credit downstream: the receipt exposes the prediction as a world_prediction injected item,
    // a cited use is attributable and the hard outcome settles a credit record for the prediction.
    let receipts = engine.credit(MemoryCreditRequest::ListReceipts { filter: Default::default() }, ctx(), rt(T0, &[])).await.unwrap().receipts.unwrap();
    let receipt = receipts.into_iter().find(|entry| entry.recall_event_id == receipt_id).unwrap();
    assert!(receipt.injected.iter().any(|item| item.logical_id == open.id && item.record_kind.as_deref() == Some("world_prediction") && item.region.as_deref() == Some("world_injection")));
    let used = engine.credit(MemoryCreditRequest::RecordUse { input: MemoryUseInput { recall_event_id: Some(receipt_id.clone()), logical_id: Some(open.id.clone()), version_id: Some(open.id.clone()), use_kind: MemoryUseKind::Cited, anchor_ref: Some("assistant:message:1".into()), reporter: Some(MemoryUseReporter::Model), confidence: None, task_id: None, session_id: None, turn: None, step: None } }, ctx(), rt("2026-03-01T00:00:09.000Z", &["use_r4"])).await.unwrap();
    assert!(used.use_result.as_ref().is_some_and(|entry| entry.recorded), "the cited prediction use is recorded");
    let attribution = engine.credit(MemoryCreditRequest::RecordAttribution { input: RecallAttributionInput { recall_event_id: receipt_id.clone(), logical_id: Some(open.id.clone()), version_id: Some(open.id.clone()), content_truth: Some(RecallContentTruth::VerifiedTrue), effect: None, verification: Some(RecallVerificationInput { r#ref: Some("ver_r4".into()), passed: true, independent: Some(true), source: Some(RecallVerificationSource::HardVerification), outcome_ref: None }), cause: None, cause_detail: None, independence_key: None, independence: None, outcome_ref: Some("outcome_r4".into()), task_id: None, session_id: None, turn: None, step: None, execution_context: None, soft: None, judge_only: None, counterfactual_run_id: None, verification_refs: None, outcome_class: Some("verified_success".into()), method: None } }, ctx(), rt("2026-03-01T00:00:10.000Z", &["attr_r4"])).await.unwrap().attribution.unwrap();
    assert!(attribution.credit_eligible, "hard-verified cited prediction use is credit eligible");
    let settlement = engine.credit(MemoryCreditRequest::SettleOutcomeCredit { input: RecallCreditSettlementInput { outcome_ref: "outcome_r4".into(), task_id: None, session_id: None, turn: None, outcome_class: Some("verified_success".into()), hard_verified_success: Some(true), soft: None, judge_only: None, attribution_ids: Some(vec![attribution.id.clone()]), execution_context: None, shared_coalition_shares: None, preregistered_coalition: None } }, ctx(), rt("2026-03-01T00:00:11.000Z", &["credit_r4"])).await.unwrap().settlement.unwrap();
    assert!(settlement.credits.iter().any(|credit| credit.logical_id == open.id && credit.memory_version_id == open.id && credit.credit > 0.0), "the world prediction receives downstream credit");
    let listed = engine.credit(MemoryCreditRequest::ListCredits { filter: MemoryCreditFilter { logical_id: Some(open.id.clone()), ..Default::default() } }, ctx(), rt(T0, &[])).await.unwrap().credits.unwrap();
    assert!(listed.iter().any(|credit| credit.outcome_ref == "outcome_r4" && credit.polarity == 1));

    // Settling a prediction schedules one persisted automatic reflection; explicit reflect with the
    // same triggerRef completes that same episode instead of creating an unrelated one.
    let settled = engine.world(MemoryWorldRequest::SettlePrediction { id: open.id.clone(), input: WorldPredictionSettlement { observed_true: true, observed_at: None, outcome_ref: Some("outcome_r4".into()), verification_run_id: None, intervention_contaminated: None, contaminated_reason: None, via: None } }, ctx(), rt("2026-03-01T00:00:12.000Z", &[])).await.unwrap();
    let scheduled = settled.reflections_scheduled.clone().expect("settlement reports the scheduled reflection trigger");
    assert_eq!(scheduled, vec![format!("world_prediction:{}:observed_true", open.id)]);
    let derived = engine.derived(MemoryDerivedRequest::Reflect { input: MemoryReflectRequest { query: "widget deploy canary".into(), scope: Some(project()), types: None, budget: None, limit: None, trigger_ref: Some(scheduled[0].clone()) } }, ctx(), rt("2026-03-01T00:00:13.000Z", &["reflect_r4"])).await.unwrap();
    let reflected = match derived { MemoryDerivedResult::Reflect { result } => result, _ => panic!("reflect result expected") };
    assert!(reflected.episode_id.starts_with("reflect_pred_"), "the scheduled automatic episode id is reused: {}", reflected.episode_id);
    assert_eq!(reflected.status, dsh_copilot_contracts::memory_derived::MemoryReflectionStatus::Completed);
    let replay = engine.world(MemoryWorldRequest::SettlePrediction { id: open.id.clone(), input: WorldPredictionSettlement { observed_true: true, observed_at: None, outcome_ref: None, verification_run_id: None, intervention_contaminated: None, contaminated_reason: None, via: None } }, ctx(), rt("2026-03-01T00:00:14.000Z", &[])).await;
    assert!(replay.is_err(), "a terminal prediction cannot be settled twice");
    engine.close().await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

async fn create_team(engine: &MemoryEngine, space: &str) {
    engine.policy(MemoryPolicyRequest::SpaceCreate { input: MemorySpaceCreateInput { id: Some(space.into()), name: "Round 4 Team".into(), r#type: Some(MemorySpaceType::Team), owner_id: None } }, ctx(), rt(T0, &["spc_r4", "spm_r4", "spa_r4"])).await.unwrap();
}
async fn grant_member(engine: &MemoryEngine, space: &str, principal: &str, role: MemorySpaceRole) {
    let member = format!("spg_r4_{principal}");
    let audit = format!("spa_r4_{principal}");
    engine.policy(MemoryPolicyRequest::SpaceGrant { space_id: space.into(), input: MemorySpaceMemberGrantInput { principal_type: MemorySpacePrincipalType::User, principal_id: principal.into(), role } }, ctx(), rt(T0, &[&member, &audit])).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn task_experience_list_get_copy_and_transfer_preserve_scope_and_acl() {
    let (dir, engine) = open("task").await;
    create_team(&engine, "team_r4").await;
    grant_member(&engine, "team_r4", "owner", MemorySpaceRole::Writer).await;
    grant_member(&engine, "team_r4", "reader", MemorySpaceRole::Reader).await;
    let team = ScopeRef { kind: ScopeKind::Team, id: "team_r4".into() };
    let project_exp = engine.govern(MemoryGovernRequest::RecordTaskExperience { input: experience_input("child-proj", "run-proj", None, "Project scoped teal checklist verified.") }, ctx(), rt("2026-03-01T00:00:01.000Z", &["texp_r4_proj"])).await.unwrap();
    let project_id = project_exp.data.as_ref().unwrap().get("taskExperience").unwrap().get("id").unwrap().as_str().unwrap().to_string();
    assert_eq!(project_exp.data.as_ref().unwrap()["taskExperience"]["scope"]["kind"], "project");
    let team_exp = engine.govern(MemoryGovernRequest::RecordTaskExperience { input: experience_input("child-team", "run-team", Some(team.clone()), "Team shared amber checklist verified.") }, ctx(), rt("2026-03-01T00:00:02.000Z", &["texp_r4_team"])).await.unwrap();
    let team_id = team_exp.data.as_ref().unwrap()["taskExperience"]["id"].as_str().unwrap().to_string();
    assert_eq!(team_exp.data.as_ref().unwrap()["taskExperience"]["scope"]["id"], "team_r4");

    // Independent list query: live ACL, explicit scope filters, pagination fields.
    let reader_ctx = ctx_for(&user("reader"));
    let reader_list = engine.govern(MemoryGovernRequest::ListTaskExperiences { filter: TaskExperienceListFilter { scope: Some("team:team_r4".into()), ..Default::default() } }, reader_ctx.clone(), rt(T0, &[])).await.unwrap().data.unwrap();
    assert_eq!(reader_list["total"], 1);
    assert_eq!(reader_list["items"][0]["id"], team_id.as_str());
    let stranger_list = engine.govern(MemoryGovernRequest::ListTaskExperiences { filter: TaskExperienceListFilter { scope: Some("team:team_r4".into()), ..Default::default() } }, ctx_for(&user("stranger")), rt(T0, &[])).await.unwrap().data.unwrap();
    assert_eq!(stranger_list["total"], 0);
    let project_list = engine.govern(MemoryGovernRequest::ListTaskExperiences { filter: TaskExperienceListFilter { scope: Some("project".into()), ..Default::default() } }, ctx(), rt(T0, &[])).await.unwrap().data.unwrap();
    assert_eq!(project_list["total"], 1);
    assert_eq!(project_list["items"][0]["id"], project_id.as_str());
    let page = engine.govern(MemoryGovernRequest::ListTaskExperiences { filter: TaskExperienceListFilter { limit: Some(1), offset: Some(1), ..Default::default() } }, ctx_for(&console()), rt(T0, &[])).await.unwrap().data.unwrap();
    assert_eq!(page["total"], 2);
    assert_eq!(page["items"].as_array().unwrap().len(), 1);
    assert_eq!(page["limit"], 1);
    assert_eq!(page["offset"], 1);

    let got = engine.govern(MemoryGovernRequest::GetTaskExperience { id: project_id.clone() }, ctx(), rt(T0, &[])).await.unwrap().data.unwrap();
    assert_eq!(got["taskExperience"]["resultSummary"], "Project scoped teal checklist verified.");
    let hidden_get = engine.govern(MemoryGovernRequest::GetTaskExperience { id: team_id.clone() }, ctx_for(&user("stranger")), rt(T0, &[])).await;
    assert!(hidden_get.is_err(), "get uses the same live ACL as list");

    // Copy into a live-writable team keeps the source intact and records provenance.
    let copied = engine.govern(MemoryGovernRequest::CopyTaskExperience { id: project_id.clone(), target_scope: team.clone() }, ctx(), rt("2026-03-01T00:00:03.000Z", &["texp_r4_copy"])).await.unwrap();
    let copy = &copied.data.as_ref().unwrap()["taskExperience"];
    let copy_id = copy["id"].as_str().unwrap().to_string();
    assert_ne!(copy_id, project_id);
    assert_eq!(copy["scope"]["kind"], "team");
    assert_eq!(copy["scope"]["id"], "team_r4");
    assert_eq!(copy["status"], "candidate", "a copy is a candidate, never auto-activated");
    assert_eq!(copy["promotion"]["copiedFrom"], project_id.as_str());
    assert_eq!(copy["resultSummary"], "Project scoped teal checklist verified.");
    let source_after = engine.govern(MemoryGovernRequest::GetTaskExperience { id: project_id.clone() }, ctx(), rt(T0, &[])).await.unwrap().data.unwrap();
    assert_eq!(source_after["taskExperience"]["scope"]["kind"], "project");
    assert_eq!(source_after["taskExperience"]["status"], "candidate");
    let reader_team_list = engine.govern(MemoryGovernRequest::ListTaskExperiences { filter: TaskExperienceListFilter { scope: Some("team".into()), ..Default::default() } }, reader_ctx.clone(), rt(T0, &[])).await.unwrap().data.unwrap();
    assert_eq!(reader_team_list["total"], 2, "team list now sees the original team row and the copy");
    let reader_copy = engine.govern(MemoryGovernRequest::CopyTaskExperience { id: team_id.clone(), target_scope: team.clone() }, reader_ctx.clone(), rt(T0, &[])).await;
    assert!(reader_copy.is_err(), "a reader cannot copy into the team");
    let missing_target = engine.govern(MemoryGovernRequest::CopyTaskExperience { id: project_id.clone(), target_scope: ScopeRef { kind: ScopeKind::Team, id: "team_other".into() } }, ctx(), rt(T0, &[])).await;
    assert!(missing_target.is_err(), "copy never creates membership or writes to an unauthorized team");

    // Transfer export keeps task experiences with their Rust scope + provenance; import restores them.
    let exported = engine.transfer(MemoryTransferRequest::Export, ctx(), rt("2026-03-01T00:00:04.000Z", &[])).await.unwrap().document.unwrap();
    let rows = exported.data["taskExperiences"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    assert_eq!(exported.data["summary"]["taskExperiences"], 3);
    let team_row = rows.iter().find(|row| row["id"] == team_id.as_str()).unwrap();
    assert_eq!(team_row["scope"]["type"], "team");
    assert_eq!(team_row["scope"]["id"], "team_r4");
    assert_eq!(team_row["provenance"]["sourceKind"], "local_subagent");
    let copy_row = rows.iter().find(|row| row["id"] == copy_id.as_str()).unwrap();
    assert_eq!(copy_row["copiedFrom"], project_id.as_str());
    let (dir2, engine2) = open("task-import").await;
    let summary = engine2.transfer(MemoryTransferRequest::Import { document: exported.clone() }, ctx(), rt("2026-03-01T00:00:05.000Z", &[])).await.unwrap().imported.unwrap();
    assert_eq!(summary.task_experiences, 3);
    let imported = engine2.govern(MemoryGovernRequest::ListTaskExperiences { filter: TaskExperienceListFilter::default() }, ctx_for(&console()), rt(T0, &[])).await.unwrap().data.unwrap();
    assert_eq!(imported["total"], 3);
    let imported_team = imported["items"].as_array().unwrap().iter().find(|item| item["id"] == team_id.as_str()).unwrap();
    assert_eq!(imported_team["scope"]["kind"], "team");
    assert_eq!(imported_team["scope"]["id"], "team_r4", "team scope survives transfer");
    assert_eq!(imported_team["resultSummary"], "Team shared amber checklist verified.");
    assert_eq!(imported_team["sourceKind"], "local_subagent");
    let imported_project = imported["items"].as_array().unwrap().iter().find(|item| item["id"] == project_id.as_str()).unwrap();
    assert_eq!(imported_project["scope"]["kind"], "project");
    let reimport = engine2.transfer(MemoryTransferRequest::Import { document: exported.clone() }, ctx(), rt("2026-03-01T00:00:06.000Z", &[])).await.unwrap();
    assert!(reimport.ok);
    engine2.close().await.unwrap();
    let _ = std::fs::remove_dir_all(dir2);
    engine.close().await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::ports::{EmbedRequest, EmbedResult, MemoryExtractionRequest, MemoryExtractionResult, MemoryModels, RerankRequest, RerankResult};

struct RerankModels;
impl MemoryModels for RerankModels {
    async fn extract_candidates(&self, _request: MemoryExtractionRequest, _ctx: CallCtx) -> Result<MemoryExtractionResult, DomainErrorInfo> {
        Err(DomainErrorInfo { code: DomainErrorCode::Unsupported, message: "not used".into(), retryable: false, details: None })
    }
    async fn embed(&self, _request: EmbedRequest, _ctx: CallCtx) -> Result<EmbedResult, DomainErrorInfo> {
        Err(DomainErrorInfo { code: DomainErrorCode::Unsupported, message: "not used".into(), retryable: false, details: None })
    }
    async fn rerank(&self, request: RerankRequest, _ctx: CallCtx) -> Result<RerankResult, DomainErrorInfo> {
        Ok(RerankResult { order: (0..request.documents.len() as u32).collect(), scores: None })
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rerank_recall_rebudgets_world_predictions_with_the_original_budget() {
    let (dir, engine) = open("rerank").await;
    remember_candidate(&engine, "Widget deploy canary rollout requires verification before release", "rec_rerank_mem", "2026-03-01T00:00:01.000Z").await;
    activate(&engine, "rec_rerank_mem", "2026-03-01T00:00:02.000Z").await;
    for (index, (task, p, observed)) in [("task-c1", 0.9, true), ("task-c1", 0.9, true), ("task-c2", 0.1, false), ("task-c2", 0.1, false)].into_iter().enumerate() {
        let mut input = prediction_input("verification", &format!("rerank calibration {index}"), p, "2026-03-10T00:00:00.000Z", "rerank_key");
        input.task_id = Some(task.into());
        let id = format!("cal_rerank_{index}");
        let registered = engine.world(MemoryWorldRequest::RegisterPrediction { input }, ctx(), rt("2026-03-01T00:00:03.000Z", &[id.as_str()])).await.unwrap().prediction.unwrap();
        engine.world(MemoryWorldRequest::SettlePrediction { id: registered.id, input: WorldPredictionSettlement { observed_true: observed, observed_at: None, outcome_ref: None, verification_run_id: None, intervention_contaminated: None, contaminated_reason: None, via: None } }, ctx(), rt("2026-03-01T00:00:03.500Z", &[])).await.unwrap();
    }
    let mut open_input = prediction_input("verification", "Widget deploy canary forecast succeeds this week", 0.7, "2026-03-10T00:00:00.000Z", "rerank_key");
    open_input.calibrated_probability = Some(0.65);
    engine.world(MemoryWorldRequest::RegisterPrediction { input: open_input }, ctx(), rt("2026-03-01T00:00:04.000Z", &["pred_rerank"])).await.unwrap();
    let mut deep_rt = rt("2026-03-01T00:00:05.000Z", &[]);
    deep_rt.rerank = Some(dsh_copilot_memory_core::runtime::RerankRuntimeConfig { model: None, max_candidates: Some(5), max_document_chars: None, timeout_ms: Some(1000) });
    let mut deep_request = recall_with_session("widget deploy canary", None);
    deep_request.deep = Some(true);
    let deep = engine.recall_with_models(deep_request, ctx(), deep_rt.clone(), None, &RerankModels).await.unwrap();
    assert_eq!(deep.reranked, Some(true), "the rerank + world path is exercised");
    assert!(!deep.items.is_empty());
    let prediction = deep.world_predictions.as_ref().expect("prediction still fits after rerank")[0].clone();
    let item_chars: u32 = deep.items.iter().map(|item| item.excerpt.chars().count() as u32).sum();
    assert_eq!(deep.budget.as_ref().unwrap().used_chars, item_chars + prediction.chars, "finalize_recall re-packs memories and the world prediction in the same budget after rerank");
    let full = item_chars + prediction.chars;
    // One character short after the rerank path: the world prediction is re-budgeted out honestly.
    let mut tight_request = recall_with_session("widget deploy canary", None);
    tight_request.deep = Some(true);
    tight_request.max_chars = Some(full - 1);
    let tight = engine.recall_with_models(tight_request, ctx(), deep_rt, None, &RerankModels).await.unwrap();
    assert_eq!(tight.reranked, Some(true));
    assert!(tight.world_predictions.is_none(), "rerank never bypasses the original maxChars for world predictions");
    assert_eq!(tight.budget.as_ref().unwrap().used_chars, item_chars);
    assert!(tight.truncated);
    assert!(tight.degraded.as_ref().is_some_and(|degraded| degraded.iter().any(|entry| entry == "world-injection-budget-exhausted")));
    engine.close().await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}
