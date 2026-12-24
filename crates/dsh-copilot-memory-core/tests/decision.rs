//! Contract tests for the Rust-owned decision domain: closed predictions, abstain/unknown,
//! runs/outcomes/costs, calibration scoring, explicit gating policy and scope isolation.
use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory_decision::*;
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

const T0: &str = "2026-12-24T01:00:00.000Z";

fn tmp(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-decision-{label}-{}-{nonce}", std::process::id()));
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

fn foreign_actor() -> Actor {
    Actor {
        principal: Principal { id: "other".into(), kind: PrincipalKind::User },
        scopes: vec![ScopeRef { kind: ScopeKind::Project, id: "proj-beta".into() }],
        is_subagent: false, agent_id: None, cwd: None, roles: vec!["user".into()],
    }
}

fn ctx_for(actor: &Actor) -> CallCtx {
    CallCtx { actor: actor.clone(), purpose: CallPurpose::Tool, request_id: "decision-test".into(), deadline: None, signal: None }
}
fn ctx() -> CallCtx { ctx_for(&actor()) }
fn rt(now: &str, ids: &[&str]) -> CallRuntime {
    CallRuntime { now: Some(now.into()), ids: Some(ids.iter().map(|id| id.to_string()).collect()), ..Default::default() }
}
fn scope() -> ScopeRef { ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() } }

async fn open(label: &str) -> (PathBuf, MemoryEngine) {
    let dir = tmp(label);
    let engine = MemoryEngine::open(dir.join("memory.sqlite"), OpenOptions { busy_timeout_ms: Some(500), readers: Some(2), ..Default::default() }).await.unwrap();
    (dir, engine)
}

fn noul_input(key: &str, model: &str) -> DecisionInput {
    DecisionInput {
        question_key: key.into(), question_type: DecisionQuestionType::Noul, state: serde_json::json!({"task": key}),
        instructions: Some("answer with a probability".into()), criteria: None, scale: None, allow_abstain: Some(true),
        model: Some(model.into()), generator: Some("test-generator".into()), question_version: Some("1".into()),
        rubric_version: Some("1".into()), threshold: None, scope: Some(scope()), scope_keys: None,
        task_id: Some("task-alpha".into()), session_id: None, turn: None, recall_event_id: None, trace_id: None,
        timeout_ms: None, intended_use: Some(DecisionUse::Analysis), fallback: None,
    }
}

fn noul_answer(probability: f64) -> DecisionModelResult {
    let mut answers = BTreeMap::new();
    answers.insert("q".to_string(), DecisionPrediction {
        question_type: DecisionQuestionType::Noul, abstain: false, unknown: false,
        probability: Some(probability), choice: None, probabilities: None, score: None,
        distribution: None, interval: None, confidence: Some(probability),
    });
    DecisionModelResult { answers, usage: DecisionTokenUsage { input_tokens: Some(10), output_tokens: Some(2), total_tokens: None }, model: "m1".into(), provider: "fake".into(), latency_ms: 12, trace_id: None }
}

struct FakeModel(DecisionModelResult);
impl MemoryDecisionModel for FakeModel {
    async fn judge(&self, _request: DecisionModelRequest, _ctx: CallCtx) -> Result<DecisionModelResult, DomainErrorInfo> {
        Ok(self.0.clone())
    }
}

struct FailingModel;
impl MemoryDecisionModel for FailingModel {
    async fn judge(&self, _request: DecisionModelRequest, _ctx: CallCtx) -> Result<DecisionModelResult, DomainErrorInfo> {
        Err(DomainErrorInfo { code: DomainErrorCode::HostPortFailed, message: "model unavailable".into(), retryable: true, details: None })
    }
}

fn noul_with_answer(key: &str, answer: DecisionPrediction) -> DecisionModelResult {
    let mut answers = BTreeMap::new();
    answers.insert(key.to_string(), answer);
    DecisionModelResult { answers, usage: DecisionTokenUsage::default(), model: "m1".into(), provider: "fake".into(), latency_ms: 5, trace_id: None }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn decision_judge_normalizes_closed_predictions_abstain_unknown_and_failures() {
    let (_dir, engine) = open("judge").await;
    // The runtime decision cache is enabled by default. This test sends the same question key
    // repeatedly to check how each model answer is normalized, so turn the cache off first.
    let mut policy_ctx = ctx(); policy_ctx.actor.roles = vec!["owner-console".into()];
    engine.decision(MemoryDecisionRequest::SetRuntimePolicy { policy: DecisionRuntimePolicy { cache_enabled: false, ..Default::default() } }, policy_ctx, rt(T0, &[])).await.unwrap();
    let model = FakeModel(noul_answer(0.8));
    let judged = engine.decision_with_models(MemoryDecisionRequest::Judge { input: noul_input("q", "m1") }, ctx(), rt(T0, &["decision_1"]), None, &model).await.unwrap();
    let result = judged.result.unwrap();
    let run = &result.run;
    assert_eq!(run.id, "decision_1");
    assert_eq!(run.outcome, DecisionRunOutcome::Success);
    assert_eq!(run.model, "m1");
    assert_eq!(run.provider.as_deref(), Some("fake"));
    assert_eq!(run.probability, Some(0.8));
    assert_eq!(run.choice, None);
    assert_eq!(run.score, None);
    assert_eq!(run.decision, Some(serde_json::json!("yes")));
    assert_eq!(result.advisory_decision, Some(serde_json::json!("yes")));
    assert_eq!(result.effective_decision, None, "unfrozen policy never applies an advisory decision");
    assert_eq!(run.gate_eligible, false);
    assert_eq!(run.applied, false);
    assert_eq!(run.apply_reason, "policy-not-frozen");
    assert_eq!(run.usage.total_tokens, Some(12), "total tokens are derived only when input and output are known");
    assert_eq!(run.input_tokens, Some(10));
    assert_eq!(run.output_tokens, Some(2));
    assert_eq!(run.latency_ms, Some(12));
    assert_eq!(run.independence_weight, 1.0);

    // Abstain and unknown are first-class: no fabricated zero probability.
    let abstain = FakeModel(noul_with_answer("q", DecisionPrediction::empty(DecisionQuestionType::Noul, true, false)));
    let abstained = engine.decision_with_models(MemoryDecisionRequest::Judge { input: noul_input("q", "m1") }, ctx(), rt("2026-12-24T01:00:01.000Z", &["decision_2"]), None, &abstain).await.unwrap().result.unwrap();
    assert_eq!(abstained.run.abstain, true);
    assert_eq!(abstained.run.probability, None);
    assert_eq!(abstained.run.decision, Some(serde_json::json!("abstain")));
    assert_eq!(abstained.gate_eligible, false);

    let unknown = FakeModel(noul_with_answer("q", DecisionPrediction::empty(DecisionQuestionType::Noul, true, true)));
    let unknown_run = engine.decision_with_models(MemoryDecisionRequest::Judge { input: noul_input("q", "m1") }, ctx(), rt("2026-12-24T01:00:02.000Z", &["decision_3"]), None, &unknown).await.unwrap().result.unwrap();
    assert_eq!(unknown_run.run.abstain, true);
    assert_eq!(unknown_run.run.probability, None);
    assert_eq!(unknown_run.run.decision, Some(serde_json::json!("unknown")));

    // Invalid model answer is persisted as an honest failure run, never a made-up probability.
    let invalid = FakeModel(noul_with_answer("q", DecisionPrediction::empty(DecisionQuestionType::Noul, false, false)));
    let invalid_run = engine.decision_with_models(MemoryDecisionRequest::Judge { input: noul_input("q", "m1") }, ctx(), rt("2026-12-24T01:00:03.000Z", &["decision_4"]), None, &invalid).await.unwrap().result.unwrap();
    assert_eq!(invalid_run.run.outcome, DecisionRunOutcome::Failure);
    assert_eq!(invalid_run.run.error_code.as_deref(), Some("decision-invalid-response"));
    assert_eq!(invalid_run.run.abstain, true);
    assert_eq!(invalid_run.run.probability, None);
    assert_eq!(invalid_run.run.decision, Some(serde_json::json!("abstain")));

    // No host model port: skipped run with an explicit provider-unavailable error and fallback.
    let skipped = engine.decision(MemoryDecisionRequest::Judge { input: noul_input("q", "m1") }, ctx(), rt("2026-12-24T01:00:04.000Z", &["decision_5"])).await.unwrap().result.unwrap();
    assert_eq!(skipped.run.outcome, DecisionRunOutcome::Skipped);
    assert_eq!(skipped.run.error_code.as_deref(), Some("decision-provider-unavailable"));
    assert_eq!(skipped.run.decision, Some(serde_json::json!("abstain")));
    assert_eq!(skipped.run.abstain, true);

    let mut fallback_input = noul_input("q", "m1");
    fallback_input.fallback = Some(DecisionFallbackAnswer { probability: Some(0.7), ..Default::default() });
    let fallback = engine.decision(MemoryDecisionRequest::Judge { input: fallback_input }, ctx(), rt("2026-12-24T01:00:05.000Z", &["decision_6"])).await.unwrap().result.unwrap();
    assert_eq!(fallback.run.fallback_used, true);
    assert_eq!(fallback.run.probability, Some(0.7));
    assert_eq!(fallback.run.decision, Some(serde_json::json!("yes")));
    assert_eq!(fallback.run.abstain, false);
    assert_eq!(fallback.run.outcome, DecisionRunOutcome::Skipped);

    let failed = engine.decision_with_models(MemoryDecisionRequest::Judge { input: noul_input("q", "m1") }, ctx(), rt("2026-12-24T01:00:06.000Z", &["decision_7"]), None, &FailingModel).await.unwrap().result.unwrap();
    assert_eq!(failed.run.error_code.as_deref(), Some("decision-provider-unavailable"));
    assert_eq!(failed.run.outcome, DecisionRunOutcome::Skipped);

    // Invalid inputs are rejected before any run is written.
    let mut bad = noul_input("q", "m1");
    bad.question_key = "   ".into();
    assert_eq!(engine.decision(MemoryDecisionRequest::Judge { input: bad }, ctx(), rt(T0, &["decision_bad"])).await.unwrap_err().code, DomainErrorCode::MemoryInvalidInput);
    let mut bad = noul_input("q", "m1");
    bad.criteria = Some(vec!["a".into(), "b".into()]);
    assert_eq!(engine.decision(MemoryDecisionRequest::Judge { input: bad }, ctx(), rt(T0, &["decision_bad2"])).await.unwrap_err().code, DomainErrorCode::MemoryInvalidInput);
    let mut bad = noul_input("q", "m1");
    bad.threshold = Some(2.0);
    assert_eq!(engine.decision(MemoryDecisionRequest::Judge { input: bad }, ctx(), rt(T0, &["decision_bad3"])).await.unwrap_err().code, DomainErrorCode::MemoryInvalidInput);
    let mut bad = noul_input("q", "m1");
    bad.state = serde_json::json!("api_key = abcdef123456");
    assert_eq!(engine.decision(MemoryDecisionRequest::Judge { input: bad }, ctx(), rt(T0, &["decision_bad4"])).await.unwrap_err().code, DomainErrorCode::MemoryContentBlocked);

    // Scope isolation: a foreign actor cannot list or fetch this run.
    let foreign_runs = engine.decision(MemoryDecisionRequest::ListRuns { filter: DecisionRunFilter::default() }, ctx_for(&foreign_actor()), rt(T0, &[])).await.unwrap().runs.unwrap();
    assert!(foreign_runs.is_empty());
    let foreign_get = engine.decision(MemoryDecisionRequest::GetRun { id: "decision_1".into() }, ctx_for(&foreign_actor()), rt(T0, &[])).await.unwrap_err();
    assert_eq!(foreign_get.code, DomainErrorCode::MemoryNotFound);
    let own = engine.decision(MemoryDecisionRequest::ListRuns { filter: DecisionRunFilter { question_key: Some("q".into()), limit: Some(100), ..Default::default() } }, ctx(), rt(T0, &[])).await.unwrap().runs.unwrap();
    assert_eq!(own.len(), 7, "all seven real judge attempts are logged");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn decision_outcomes_proper_scores_calibration_gate_and_quality_counts() {
    let (_dir, engine) = open("calibration").await;
    let model_for = |p: f64| FakeModel(noul_with_answer("release-ok", DecisionPrediction {
        question_type: DecisionQuestionType::Noul, abstain: false, unknown: false,
        probability: Some(p), choice: None, probabilities: None, score: None,
        distribution: None, interval: None, confidence: Some(p),
    }));
    let mut fit_ids = Vec::new();
    for (index, (p, observed)) in [(0.2, 0), (0.4, 0), (0.6, 1), (0.8, 1)].into_iter().enumerate() {
        let id = format!("decision_fit_{index}");
        let mut input = noul_input("release-ok", "m1");
        input.task_id = Some(format!("task-fit-{index}"));
        let result = engine.decision_with_models(MemoryDecisionRequest::Judge { input }, ctx(), rt(&format!("2026-12-24T02:00:0{index}.000Z"), &[&id]), None, &model_for(p)).await.unwrap().result.unwrap();
        let outcome = engine.decision(MemoryDecisionRequest::RecordOutcome { input: DecisionOutcomeInput { run_id: Some(result.run.id.clone()), decision_run_id: None, observed: serde_json::json!(observed), split: Some(DecisionSplit::Fit), cluster_key: None, independence_key: None, independence_weight: None, intervention_contaminated: None, observed_at: None } }, ctx(), rt(&format!("2026-12-24T02:01:0{index}.000Z"), &[])).await.unwrap().run.unwrap();
        assert_eq!(outcome.observed, Some(serde_json::json!(observed)));
        assert_eq!(outcome.split, Some(DecisionSplit::Fit));
        fit_ids.push(result.run.id);
    }

    let fit_state = engine.decision(MemoryDecisionRequest::GetCalibration { filter: CalibrationStateFilter { model: Some("m1".into()), generator: Some("test-generator".into()), predicate: Some("release-ok".into()), question_type: Some(DecisionQuestionType::Noul), split: Some(DecisionSplit::Fit), raw_calibrated: Some(DecisionRawCalibrated::Raw), ..Default::default() } }, ctx(), rt("2026-12-24T02:02:00.000Z", &[])).await.unwrap().calibration_state.unwrap();
    assert_eq!(fit_state.status, DecisionCalibrationStatus::Ready);
    assert_eq!(fit_state.n, 4);
    assert_eq!(fit_state.n_tasks, 4);
    assert_eq!(fit_state.proper_score, Some(DecisionProperScoreName::Brier));
    assert!((fit_state.proper_score_value.unwrap() - 0.1).abs() < 1e-9, "brier is computed from the real fit pairs");
    assert!((fit_state.brier.unwrap() - 0.1).abs() < 1e-9);
    assert!((fit_state.base_rate.unwrap() - 0.5).abs() < 1e-9);
    assert!((fit_state.brier_skill_score.unwrap() - 0.6).abs() < 1e-9);
    assert!((fit_state.ece.unwrap() - 0.3).abs() < 1e-9);
    assert_eq!(fit_state.reliability_bins.len(), 10);
    assert_eq!(fit_state.reliability_bins.iter().map(|bin| bin.count).sum::<u32>(), 4);
    assert_eq!(fit_state.ci, None, "cluster bootstrap CI is not migrated");
    assert_eq!(fit_state.gate_eligible, false);
    assert_eq!(fit_state.gate_reason, "policy-not-frozen");

    // Judge heldout runs after fit labels exist: calibrated predictions are fitted only from fit rows.
    let mut heldout_ids = Vec::new();
    for (index, (p, observed)) in [(0.8, 1), (0.2, 0)].into_iter().enumerate() {
        let id = format!("decision_heldout_{index}");
        let mut input = noul_input("release-ok", "m1");
        input.task_id = Some(format!("task-heldout-{index}"));
        let result = engine.decision_with_models(MemoryDecisionRequest::Judge { input }, ctx(), rt(&format!("2026-12-24T02:03:0{index}.000Z"), &[&id]), None, &model_for(p)).await.unwrap().result.unwrap();
        assert!(result.run.calibrated.is_some(), "fit labels yield a real calibrated prediction");
        assert!(result.run.calibration_id.as_deref().unwrap().starts_with("cal_"));
        engine.decision(MemoryDecisionRequest::RecordOutcome { input: DecisionOutcomeInput { run_id: Some(result.run.id.clone()), decision_run_id: None, observed: serde_json::json!(observed), split: Some(DecisionSplit::Heldout), cluster_key: None, independence_key: None, independence_weight: None, intervention_contaminated: None, observed_at: None } }, ctx(), rt(&format!("2026-12-24T02:04:0{index}.000Z"), &[])).await.unwrap();
        heldout_ids.push(result.run.id);
    }

    let heldout_calibrated = engine.decision(MemoryDecisionRequest::GetCalibration { filter: CalibrationStateFilter { model: Some("m1".into()), generator: Some("test-generator".into()), predicate: Some("release-ok".into()), question_type: Some(DecisionQuestionType::Noul), split: Some(DecisionSplit::Heldout), raw_calibrated: Some(DecisionRawCalibrated::Calibrated), ..Default::default() } }, ctx(), rt("2026-12-24T02:05:00.000Z", &[])).await.unwrap().calibration_state.unwrap();
    assert_eq!(heldout_calibrated.status, DecisionCalibrationStatus::Calibrated);
    assert_eq!(heldout_calibrated.estimator.as_deref(), Some("binary-histogram-beta2-pav"));
    assert_eq!(heldout_calibrated.n, 2);
    assert_eq!(heldout_calibrated.proper_score, Some(DecisionProperScoreName::Brier));
    assert!(heldout_calibrated.proper_score_value.unwrap() > 0.0 && heldout_calibrated.proper_score_value.unwrap() < 0.5);
    assert_eq!(heldout_calibrated.gate_eligible, false, "default policy is not frozen");

    // Explicit frozen policy is persisted and only then may a calibrated heldout state gate.
    let policy = DecisionCalibrationPolicy {
        id: "frozen-test".into(), frozen: true, required_split: DecisionSplit::Heldout,
        min_samples: 2, min_tasks: 2, min_n_eff: 2.0, max_ece: 0.5,
        max_proper_score: Some(0.5), min_brier_skill_score: Some(0.0),
    };
    let set = engine.decision(MemoryDecisionRequest::SetPolicy { policy: policy.clone() }, ctx(), rt("2026-12-24T02:06:00.000Z", &[])).await.unwrap();
    assert_eq!(set.policy.unwrap().id, "frozen-test");
    let stored = engine.decision(MemoryDecisionRequest::GetPolicy, ctx(), rt("2026-12-24T02:06:01.000Z", &[])).await.unwrap().policy.unwrap();
    assert_eq!(stored.frozen, true);
    let eligible_state = engine.decision(MemoryDecisionRequest::GetCalibration { filter: CalibrationStateFilter { model: Some("m1".into()), generator: Some("test-generator".into()), predicate: Some("release-ok".into()), question_type: Some(DecisionQuestionType::Noul), split: Some(DecisionSplit::Heldout), raw_calibrated: Some(DecisionRawCalibrated::Calibrated), ..Default::default() } }, ctx(), rt("2026-12-24T02:06:02.000Z", &[])).await.unwrap().calibration_state.unwrap();
    assert_eq!(eligible_state.gate_eligible, true);
    assert_eq!(eligible_state.gate_reason, "calibrated");

    // Gate-intended judge applies only when the gate is eligible and calibrated.
    let mut gate_input = noul_input("release-ok", "m1");
    gate_input.intended_use = Some(DecisionUse::Gate);
    gate_input.task_id = Some("task-gate".into());
    let gate_result = engine.decision_with_models(MemoryDecisionRequest::Judge { input: gate_input }, ctx(), rt("2026-12-24T02:07:00.000Z", &["decision_gate"]), None, &model_for(0.8)).await.unwrap().result.unwrap();
    assert_eq!(gate_result.gate_eligible, true);
    assert_eq!(gate_result.applied, true);
    assert_eq!(gate_result.apply_reason, "calibrated");
    assert_eq!(gate_result.effective_decision, gate_result.decision);
    assert!(gate_result.run.calibrated.is_some());

    let mut analysis_input = noul_input("release-ok", "m1");
    analysis_input.task_id = Some("task-analysis".into());
    let analysis_result = engine.decision_with_models(MemoryDecisionRequest::Judge { input: analysis_input }, ctx(), rt("2026-12-24T02:08:00.000Z", &["decision_analysis"]), None, &model_for(0.8)).await.unwrap().result.unwrap();
    assert_eq!(analysis_result.gate_eligible, true);
    assert_eq!(analysis_result.applied, false);
    assert_eq!(analysis_result.effective_decision, None);

    // A newer question version invalidates older calibration states on rebuild.
    let mut newer = noul_input("release-ok", "m1");
    newer.question_version = Some("2".into());
    newer.task_id = Some("task-v2".into());
    engine.decision_with_models(MemoryDecisionRequest::Judge { input: newer }, ctx(), rt("2026-12-24T02:09:00.000Z", &["decision_v2"]), None, &model_for(0.8)).await.unwrap();
    let invalidated = engine.decision(MemoryDecisionRequest::GetCalibration { filter: CalibrationStateFilter { model: Some("m1".into()), generator: Some("test-generator".into()), predicate: Some("release-ok".into()), question_type: Some(DecisionQuestionType::Noul), question_version: Some("1".into()), split: Some(DecisionSplit::Heldout), raw_calibrated: Some(DecisionRawCalibrated::Calibrated), ..Default::default() } }, ctx(), rt("2026-12-24T02:09:01.000Z", &[])).await.unwrap().calibration_state.unwrap();
    assert_eq!(invalidated.invalidated, true);
    assert_eq!(invalidated.invalidation_reason.as_deref(), Some("question-or-rubric-version-changed"));
    assert_eq!(invalidated.gate_eligible, false);
    assert_eq!(invalidated.gate_reason, "calibration-invalidated");

    // Outcome validation and scope isolation.
    let invalid_observed = engine.decision(MemoryDecisionRequest::RecordOutcome { input: DecisionOutcomeInput { run_id: Some(fit_ids[0].clone()), decision_run_id: None, observed: serde_json::json!("maybe"), split: Some(DecisionSplit::Fit), cluster_key: None, independence_key: None, independence_weight: None, intervention_contaminated: None, observed_at: None } }, ctx(), rt(T0, &[])).await.unwrap_err();
    assert_eq!(invalid_observed.code, DomainErrorCode::MemoryInvalidInput);
    let foreign_outcome = engine.decision(MemoryDecisionRequest::RecordOutcome { input: DecisionOutcomeInput { run_id: Some(fit_ids[0].clone()), decision_run_id: None, observed: serde_json::json!(1), split: Some(DecisionSplit::Fit), cluster_key: None, independence_key: None, independence_weight: None, intervention_contaminated: None, observed_at: None } }, ctx_for(&foreign_actor()), rt(T0, &[])).await.unwrap_err();
    assert_eq!(foreign_outcome.code, DomainErrorCode::MemoryNotFound);
    let failed_run = engine.decision(MemoryDecisionRequest::GetRun { id: "decision_analysis".into() }, ctx(), rt(T0, &[])).await.unwrap().run.unwrap();
    assert_eq!(failed_run.outcome, DecisionRunOutcome::Success);

    let quality = engine.policy(dsh_copilot_contracts::memory::MemoryPolicyRequest::QualityOps, ctx(), rt("2026-12-24T02:10:00.000Z", &[])).await.unwrap().quality.unwrap();
    assert!(quality.decisions.runs >= 9);
    assert_eq!(quality.decisions.with_outcome, 6);
    assert!(quality.decisions.gate_eligible >= 2);
    assert!(quality.decisions.applied >= 1);
    assert!(quality.calibration.decision_states > 0);
    assert_eq!(quality.calibration.decision_gate_eligible, 0, "older version states are invalidated after a newer question version appears");
}
