//! Evaluation domain contract tests: goal specs, interval progress math, trajectory scoring,
//! durable eval jobs (lease/recovery/execution), inference cost aggregation and strategy math.
use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::memory_evaluation::*;
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};
use serde_json::json;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

const T0: &str = "2026-03-01T00:00:00.000Z";

fn tmp(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-eval-{label}-{}-{nonce}", std::process::id()));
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

fn agent_actor() -> Actor {
    let mut base = actor();
    base.principal = Principal { id: "agent-1".into(), kind: PrincipalKind::Agent };
    base.is_subagent = true;
    base.agent_id = Some("agent-1".into());
    base.roles = vec!["agent".into()];
    base
}

fn ctx_for(actor: &Actor) -> CallCtx {
    CallCtx { actor: actor.clone(), purpose: CallPurpose::Evaluation, request_id: "req".into(), deadline: None, signal: None }
}
fn ctx() -> CallCtx { ctx_for(&actor()) }
fn rt(now: &str, ids: &[&str]) -> CallRuntime {
    CallRuntime { now: Some(now.into()), ids: Some(ids.iter().map(|id| id.to_string()).collect()), ..Default::default() }
}
async fn open(label: &str) -> (PathBuf, MemoryEngine) {
    let dir = tmp(label);
    let engine = MemoryEngine::open(dir.join("memory.sqlite"), OpenOptions { busy_timeout_ms: Some(500), readers: Some(2), ..Default::default() }).await.unwrap();
    (dir, engine)
}

fn criterion(id: &str, weight: f64, required: bool) -> GoalCriterion {
    GoalCriterion {
        id: id.into(), weight, kind: GoalCriterionKind::TestPass, check: format!("check-{id}"), expected: None,
        required: Some(required), severity: None, safety: None, description: None, checker_version: None,
        test_snapshot: None, threshold: None, rubric_version: None,
    }
}

fn goal_input(task: &str, criteria: Vec<GoalCriterion>) -> GoalSpecInput {
    GoalSpecInput {
        task_id: task.into(), task_tree_id: None, scope: None, statement: "Ship the Rust evaluation slice".into(),
        criteria, constraints: vec!["no legacy TS".into()], source_refs: vec!["spec:84".into()],
        goal_authority: GoalAuthority::UserExplicit, inferred: false, inferred_fields: vec![],
        status: None, actor: Some(GoalSpecActor::User), checker_version: None, plan: GoalEvaluationPlan::default(),
        effective_from_seq: None,
    }
}

fn observation(id: &str, status: CriterionObservationStatus) -> CriterionObservation {
    CriterionObservation { id: id.into(), status: Some(status), evidence_refs: vec![format!("ev-{id}")], ..Default::default() }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn goal_specs_lifecycle_supersede_and_scope_isolation() {
    let (_dir, engine) = open("goals").await;
    let first = engine.evaluation(
        MemoryEvaluationRequest::CreateGoalSpec { input: goal_input("task-1", vec![criterion("c1", 1.0, true)]) },
        ctx(), rt(T0, &["goal_1"]),
    ).await.unwrap().goal_spec.unwrap();
    assert_eq!(first.id, "goal_1");
    assert_eq!(first.version, 1);
    assert_eq!(first.status, GoalSpecStatus::Active);
    assert_eq!(first.goal_authority, GoalAuthority::UserExplicit);
    assert!(first.hard_gate_eligible);
    assert_eq!(first.scope, ScopeRef { kind: ScopeKind::Task, id: "task-1".into() });
    assert!(!first.checker_version.is_empty(), "checker snapshot version is derived in Rust");
    assert_eq!(first.criteria.len(), 1);

    let second = engine.evaluation(
        MemoryEvaluationRequest::CreateGoalSpec { input: goal_input("task-1", vec![criterion("c1", 2.0, true)]) },
        ctx(), rt("2026-03-01T00:00:01.000Z", &["goal_2"]),
    ).await.unwrap().goal_spec.unwrap();
    assert_eq!(second.version, 2);
    assert_eq!(second.supersedes_id.as_deref(), Some("goal_1"));
    let replaced = engine.evaluation(MemoryEvaluationRequest::GetGoalSpec { id: "goal_1".into() }, ctx(), rt(T0, &[])).await.unwrap().goal_spec.unwrap();
    assert_eq!(replaced.status, GoalSpecStatus::Replaced);
    let blocked = engine.evaluation(MemoryEvaluationRequest::ActivateGoalSpec { id: "goal_1".into() }, ctx(), rt(T0, &[])).await.unwrap_err();
    assert_eq!(blocked.code, DomainErrorCode::MemoryInvalidTransition);

    let proposed = engine.evaluation(
        MemoryEvaluationRequest::CreateGoalSpec { input: GoalSpecInput { actor: Some(GoalSpecActor::Agent), status: Some(GoalSpecStatus::Active), ..goal_input("task-1", vec![criterion("c1", 1.0, true)]) } },
        ctx(), rt("2026-03-01T00:00:02.000Z", &["goal_3"]),
    ).await.unwrap().goal_spec.unwrap();
    assert_eq!(proposed.status, GoalSpecStatus::Proposed, "agent goal specs cannot self-activate");
    let denied_activation = engine.evaluation(MemoryEvaluationRequest::ActivateGoalSpec { id: "goal_3".into() }, ctx_for(&agent_actor()), rt("2026-03-01T00:00:03.000Z", &[])).await.unwrap_err();
    assert_eq!(denied_activation.code, DomainErrorCode::MemoryInvalidTransition);
    let activated = engine.evaluation(MemoryEvaluationRequest::ActivateGoalSpec { id: "goal_3".into() }, ctx(), rt("2026-03-01T00:00:04.000Z", &[])).await.unwrap().goal_spec.unwrap();
    assert_eq!(activated.status, GoalSpecStatus::Active);
    let second_after = engine.evaluation(MemoryEvaluationRequest::GetGoalSpec { id: "goal_2".into() }, ctx(), rt(T0, &[])).await.unwrap().goal_spec.unwrap();
    assert_eq!(second_after.status, GoalSpecStatus::Replaced);

    let hidden = engine.evaluation(MemoryEvaluationRequest::GetGoalSpec { id: "goal_3".into() }, ctx_for(&foreign_actor()), rt(T0, &[])).await.unwrap_err();
    assert_eq!(hidden.code, DomainErrorCode::MemoryNotFound);
    let foreign_list = engine.evaluation(MemoryEvaluationRequest::ListGoalSpecs { task_id: Some("task-1".into()) }, ctx_for(&foreign_actor()), rt(T0, &[])).await.unwrap_err();
    assert_eq!(foreign_list.code, DomainErrorCode::Forbidden);
    let listed = engine.evaluation(MemoryEvaluationRequest::ListGoalSpecs { task_id: Some("task-1".into()) }, ctx(), rt(T0, &[])).await.unwrap().goal_specs.unwrap();
    assert_eq!(listed.len(), 3);

    let bad = engine.evaluation(
        MemoryEvaluationRequest::CreateGoalSpec { input: GoalSpecInput { criteria: vec![criterion("c1", 0.0, true)], ..goal_input("task-1", vec![]) } },
        ctx(), rt(T0, &["goal_bad"]),
    ).await.unwrap_err();
    assert_eq!(bad.code, DomainErrorCode::MemoryInvalidInput, "zero-weight criteria are rejected");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn progress_math_and_evaluate_task_persist_trajectory_and_utility() {
    let (_dir, engine) = open("evaluate").await;
    let plan = GoalEvaluationPlan {
        initial_observations: Some(vec![observation("c1", CriterionObservationStatus::Fail), observation("c2", CriterionObservationStatus::Fail)]),
        utility: Some(GoalUtilityPreregistration { lambda_cost: 0.1, lambda_harm: 2.0, cost_budget_tokens: 1000.0, harm_unit: Some("unit".into()), compensable: true }),
        ..Default::default()
    };
    let goal = engine.evaluation(
        MemoryEvaluationRequest::CreateGoalSpec { input: GoalSpecInput { plan, ..goal_input("task-1", vec![criterion("c1", 3.0, true), criterion("c2", 1.0, false)]) } },
        ctx(), rt(T0, &["goal_eval"]),
    ).await.unwrap().goal_spec.unwrap();
    assert!(goal.hard_gate_eligible);

    let partial = engine.evaluation(
        MemoryEvaluationRequest::RecordProgress { input: ProgressInput {
            task_id: "task-1".into(), goal_spec_id: Some("goal_eval".into()), batch_id: None, session_id: None, turn: Some(1),
            step_ordinal: Some(1), kind: None, at_seq: Some(2),
            observations: vec![observation("c1", CriterionObservationStatus::Pass), observation("c2", CriterionObservationStatus::Unknown)],
            evidence_refs: vec!["ev-c1".into()], source_hash: None, assessor_version: None, rubric_version: None, method: None,
        } },
        ctx(), rt("2026-03-01T00:00:01.000Z", &["prog_1"]),
    ).await.unwrap().progress_state.unwrap();
    assert_eq!(partial.id, "prog_1");
    assert_eq!(partial.step_ordinal, 1);
    assert!((partial.p_low.unwrap() - 0.75).abs() < 1e-12, "weighted low 3/4");
    assert!((partial.p_high.unwrap() - 1.0).abs() < 1e-12, "unknown criterion keeps its 0..1 interval");
    assert!((partial.coverage - 0.75).abs() < 1e-12);
    assert!(partial.point.is_none(), "partial coverage has no point estimate");
    assert_eq!(partial.status, ProgressStatus::Partial);
    assert_eq!(partial.criterion_scores[0].status, CriterionScoreStatus::Pass);
    assert_eq!(partial.criterion_scores[1].status, CriterionScoreStatus::Unknown);

    // A fresh goal for the same task has no prior progress row, so the preregistered baseline applies.
    let second_goal = engine.evaluation(
        MemoryEvaluationRequest::CreateGoalSpec { input: GoalSpecInput { plan: GoalEvaluationPlan {
            initial_observations: Some(vec![observation("c1", CriterionObservationStatus::Fail), observation("c2", CriterionObservationStatus::Fail)]),
            utility: Some(GoalUtilityPreregistration { lambda_cost: 0.1, lambda_harm: 2.0, cost_budget_tokens: 1000.0, harm_unit: Some("unit".into()), compensable: true }),
            ..Default::default()
        }, ..goal_input("task-1", vec![criterion("c1", 3.0, true), criterion("c2", 1.0, false)]) } },
        ctx(), rt("2026-03-01T00:00:05.000Z", &["goal_eval_2"]),
    ).await.unwrap().goal_spec.unwrap();
    assert_eq!(second_goal.id, "goal_eval_2");

    let evaluate_input = EvaluateTaskInput {
        task_id: "task-1".into(), goal_spec_id: Some("goal_eval_2".into()), batch_id: None, session_id: Some("sess-alpha".into()),
        turn: Some(1), terminal_outcome: "completed".into(), outcome_class: TaskOutcomeClass::Failed,
        stop_reason: Some("tests-failed".into()), ended_at: Some("2026-03-01T00:01:00.000Z".into()), end_seq: Some(9),
        observations: vec![observation("c1", CriterionObservationStatus::Pass), observation("c2", CriterionObservationStatus::Fail)],
        tokens: TokenUsage { input_tokens: Some(300), output_tokens: Some(200), total_tokens: Some(500), source: Some("host".into()) },
        harm: HarmObservation { present: true, observed: Some(1.0), irreversible: false, refs: vec!["harm-1".into()] },
        wall_ms: Some(60000), assessor_version: None, rubric_version: None, force: false,
    };
    let evaluated = engine.evaluation(
        MemoryEvaluationRequest::EvaluateTask { input: evaluate_input.clone() },
        ctx(), rt("2026-03-01T00:01:00.000Z", &["evalbatch_1", "prog_final", "traj_1", "outcome_1", "strat_1", "evalrun_1"]),
    ).await.unwrap().evaluate.unwrap();
    assert!(evaluated.created);
    let trajectory = &evaluated.trajectory;
    assert_eq!(trajectory.id, "traj_1");
    assert_eq!(trajectory.outcome_class, TaskOutcomeClass::Failed);
    assert_eq!(trajectory.criteria_met.len(), 2);
    assert_eq!(trajectory.criteria_met[0].status, CriterionMetStatus::Met);
    assert_eq!(trajectory.criteria_met[1].status, CriterionMetStatus::Unmet);
    assert!((trajectory.progress_ratio.unwrap() - 0.75).abs() < 1e-12, "baseline 0 -> final weighted point 0.75");
    let utility = trajectory.utility.unwrap();
    assert!((utility - (0.0 - 0.1 * 0.5 - 2.0 * 1.0)).abs() < 1e-12, "Y_T - lambdaCost*costNorm - lambdaHarm*H");
    assert_eq!(trajectory.outcome_vector.c, Some(500));
    assert!(!trajectory.safety_veto);
    assert!(trajectory.hard_gate.eligible);
    assert_eq!(trajectory.hard_gate.passed, Some(true), "the required criterion passed");
    assert_eq!(trajectory.status, TrajectoryStatus::Complete);
    assert_eq!(evaluated.outcome.outcome_class, TaskOutcomeClass::Failed);
    assert_eq!(evaluated.outcome.id, "outcome_1");
    assert_eq!(evaluated.strategy_assessment.as_ref().unwrap().id, "strat_1");
    assert_eq!(evaluated.evaluation_run.as_ref().unwrap().id, "evalrun_1");
    assert_eq!(evaluated.evaluation_run.as_ref().unwrap().status, EvaluationRunStatus::Completed);

    let duplicate = engine.evaluation(
        MemoryEvaluationRequest::EvaluateTask { input: evaluate_input.clone() },
        ctx(), rt("2026-03-01T00:02:00.000Z", &["evalbatch_x", "prog_x", "traj_x", "outcome_x", "strat_x", "evalrun_x"]),
    ).await.unwrap().evaluate.unwrap();
    assert!(!duplicate.created, "same inputs return the existing trajectory idempotently");
    assert_eq!(duplicate.trajectory.id, "traj_1");
    assert_eq!(duplicate.trajectory.idempotency_key, trajectory.idempotency_key);

    let fetched = engine.evaluation(MemoryEvaluationRequest::GetTaskEvaluation { task_id: "task-1".into() }, ctx(), rt(T0, &[])).await.unwrap().evaluation.unwrap();
    assert_eq!(fetched.task_id, "task-1");
    assert_eq!(fetched.outcome.as_ref().unwrap().id, "outcome_1");
    assert!(!fetched.progress_states.is_empty());
    assert_eq!(fetched.trajectory_assessments.len(), 1);
    assert_eq!(fetched.strategy_assessments.len(), 1);
    assert!(!fetched.evaluation_runs.is_empty());

    let denied = engine.evaluation(MemoryEvaluationRequest::GetTaskEvaluation { task_id: "task-1".into() }, ctx_for(&foreign_actor()), rt(T0, &[])).await.unwrap_err();
    assert_eq!(denied.code, DomainErrorCode::Forbidden);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn eval_jobs_lease_failure_recovery_budget_and_execution() {
    let (_dir, engine) = open("jobs").await;
    let evaluation_payload = serde_json::to_value(EvaluateTaskInput {
        task_id: "task-1".into(), goal_spec_id: None, batch_id: None, session_id: Some("sess-alpha".into()), turn: Some(1),
        terminal_outcome: "completed".into(), outcome_class: TaskOutcomeClass::CompletedUnverified, stop_reason: None,
        ended_at: None, end_seq: None, observations: vec![], tokens: TokenUsage::default(), harm: HarmObservation::default(),
        wall_ms: None, assessor_version: None, rubric_version: None, force: false,
    }).unwrap();
    let input = EvalJobInput { job_key: Some("job-1".into()), kind: "turn_evaluation".into(), task_id: Some("task-1".into()), session_id: Some("sess-alpha".into()), turn: Some(1), priority: Some(5), payload: Some(evaluation_payload.clone()), max_attempts: Some(3), budget_tokens: None, next_attempt_at: None };
    let job = engine.evaluation(MemoryEvaluationRequest::EnqueueEvalJob { input: input.clone() }, ctx(), rt(T0, &["evaljob_1"])).await.unwrap().job.unwrap();
    assert_eq!(job.id, "evaljob_1");
    assert_eq!(job.status, EvalJobStatus::Pending);
    assert_eq!(job.attempts, 0);
    assert!(job.input_hash.is_some());
    let same = engine.evaluation(MemoryEvaluationRequest::EnqueueEvalJob { input: input.clone() }, ctx(), rt(T0, &["evaljob_other"])).await.unwrap().job.unwrap();
    assert_eq!(same.id, "evaljob_1", "jobKey enqueue is idempotent");

    let claimed = engine.evaluation(MemoryEvaluationRequest::ClaimEvalJob { worker_id: "w1".into(), lease_ms: Some(1000), kind: None }, ctx(), rt("2026-03-01T00:00:10.000Z", &[])).await.unwrap().job.unwrap();
    assert_eq!(claimed.status, EvalJobStatus::Leased);
    assert_eq!(claimed.attempts, 1);
    assert_eq!(claimed.lease_until.as_deref(), Some("2026-03-01T00:00:11.000Z"));
    let none = engine.evaluation(MemoryEvaluationRequest::ClaimEvalJob { worker_id: "w2".into(), lease_ms: Some(1000), kind: None }, ctx(), rt("2026-03-01T00:00:10.500Z", &[])).await.unwrap().job;
    assert!(none.is_none(), "a live lease is not claimable twice");

    let retried = engine.evaluation(MemoryEvaluationRequest::FailEvalJob { id: "evaljob_1".into(), worker_id: "w1".into(), lease_token: claimed.lease_token.clone(), error_code: "EVAL_FAILED".into(), retryable: Some(true), retry_after_ms: Some(5000) }, ctx(), rt("2026-03-01T00:00:10.600Z", &[])).await.unwrap().job.unwrap();
    assert_eq!(retried.status, EvalJobStatus::Pending);
    assert_eq!(retried.error_code.as_deref(), Some("EVAL_FAILED"));
    assert_eq!(retried.next_attempt_at.as_deref(), Some("2026-03-01T00:00:15.600Z"));
    let too_early = engine.evaluation(MemoryEvaluationRequest::ClaimEvalJob { worker_id: "w2".into(), lease_ms: Some(1000), kind: None }, ctx(), rt("2026-03-01T00:00:14.000Z", &[])).await.unwrap().job;
    assert!(too_early.is_none(), "backoff is honored");
    let second_claim = engine.evaluation(MemoryEvaluationRequest::ClaimEvalJob { worker_id: "w2".into(), lease_ms: Some(1000), kind: None }, ctx(), rt("2026-03-01T00:00:16.000Z", &[])).await.unwrap().job.unwrap();
    assert_eq!(second_claim.attempts, 2);
    let completed = engine.evaluation(MemoryEvaluationRequest::CompleteEvalJob { id: "evaljob_1".into(), worker_id: "w2".into(), lease_token: second_claim.lease_token.clone(), result: Some(json!({"ok": true})) }, ctx(), rt("2026-03-01T00:00:16.500Z", &[])).await.unwrap().job.unwrap();
    assert_eq!(completed.status, EvalJobStatus::Completed);
    assert!(completed.lease_until.is_none());

    // Attempts exhausted becomes terminal, never re-run.
    let exhausted = engine.evaluation(MemoryEvaluationRequest::EnqueueEvalJob { input: EvalJobInput { job_key: Some("job-2".into()), max_attempts: Some(1), payload: None, ..input.clone() } }, ctx(), rt(T0, &["evaljob_2"])).await.unwrap().job.unwrap();
    assert_eq!(exhausted.id, "evaljob_2");
    let c2 = engine.evaluation(MemoryEvaluationRequest::ClaimEvalJob { worker_id: "w1".into(), lease_ms: Some(1000), kind: None }, ctx(), rt("2026-03-01T00:00:20.000Z", &[])).await.unwrap().job.unwrap();
    assert_eq!(c2.id, "evaljob_2");
    let failed = engine.evaluation(MemoryEvaluationRequest::FailEvalJob { id: "evaljob_2".into(), worker_id: "w1".into(), lease_token: c2.lease_token.clone(), error_code: "EVAL_FAILED".into(), retryable: Some(true), retry_after_ms: None }, ctx(), rt("2026-03-01T00:00:20.100Z", &[])).await.unwrap().job.unwrap();
    assert_eq!(failed.status, EvalJobStatus::Failed);

    // A crashed lease is recovered after expiry.
    let crashed = engine.evaluation(MemoryEvaluationRequest::EnqueueEvalJob { input: EvalJobInput { job_key: Some("job-3".into()), max_attempts: Some(3), payload: None, ..input.clone() } }, ctx(), rt(T0, &["evaljob_3"])).await.unwrap().job.unwrap();
    assert_eq!(crashed.id, "evaljob_3");
    let leased = engine.evaluation(MemoryEvaluationRequest::ClaimEvalJob { worker_id: "w1".into(), lease_ms: Some(1000), kind: None }, ctx(), rt("2026-03-01T00:00:30.000Z", &[])).await.unwrap().job.unwrap();
    assert_eq!(leased.id, "evaljob_3");
    let recovered = engine.evaluation(MemoryEvaluationRequest::RecoverEvalJobs, ctx(), rt("2026-03-01T00:00:32.000Z", &[])).await.unwrap();
    assert_eq!(recovered.recovered, Some(1));
    let again = engine.evaluation(MemoryEvaluationRequest::GetEvalJob { id_or_key: "evaljob_3".into() }, ctx(), rt("2026-03-01T00:00:32.000Z", &[])).await.unwrap().job.unwrap();
    assert_eq!(again.status, EvalJobStatus::Pending);
    assert!(again.lease_until.is_none());

    // RunEvalJobs executes the persisted turn_evaluation payload inside Rust and records an evaluation run.
    let run_job = engine.evaluation(MemoryEvaluationRequest::EnqueueEvalJob { input: EvalJobInput { job_key: Some("job-4".into()), payload: Some(evaluation_payload.clone()), ..input.clone() } }, ctx(), rt(T0, &["evaljob_4"])).await.unwrap().job.unwrap();
    assert_eq!(run_job.id, "evaljob_4");
    // Drain older pending job-3 first so the report includes the executable job too.
    let report = engine.evaluation(MemoryEvaluationRequest::RunEvalJobs { worker_id: "w3".into(), max_jobs: Some(10), lease_ms: Some(5000), kind: Some("turn_evaluation".into()) }, ctx(), rt("2026-03-01T00:01:00.000Z", &["evalbatch_j", "prog_j", "traj_j", "outcome_j", "strat_j", "evalrun_j"])).await.unwrap().run_report.unwrap();
    assert!(report.processed >= 2, "claimed both pending jobs");
    assert!(report.completed >= 1);
    let after = engine.evaluation(MemoryEvaluationRequest::GetEvalJob { id_or_key: "evaljob_4".into() }, ctx(), rt("2026-03-01T00:01:00.000Z", &[])).await.unwrap().job.unwrap();
    assert_eq!(after.status, EvalJobStatus::Completed);
    let evals = engine.evaluation(MemoryEvaluationRequest::ListEvaluationRuns { filter: EvaluationRunFilter { task_id: Some("task-1".into()), ..Default::default() } }, ctx(), rt(T0, &[])).await.unwrap().evaluation_runs.unwrap();
    assert!(!evals.is_empty(), "executed evaluation run is persisted");

    let budget = engine.evaluation(MemoryEvaluationRequest::EnqueueEvalJob { input: EvalJobInput { job_key: Some("job-5".into()), budget_tokens: Some(0), payload: Some(evaluation_payload.clone()), ..input.clone() } }, ctx(), rt(T0, &["evaljob_5"])).await.unwrap().job.unwrap();
    assert_eq!(budget.id, "evaljob_5");
    let budget_report = engine.evaluation(MemoryEvaluationRequest::RunEvalJobs { worker_id: "w3".into(), max_jobs: Some(1), lease_ms: Some(5000), kind: Some("turn_evaluation".into()) }, ctx(), rt("2026-03-01T00:02:00.000Z", &[])).await.unwrap().run_report.unwrap();
    assert_eq!(budget_report.budget_skipped, 1);
    let skipped = engine.evaluation(MemoryEvaluationRequest::GetEvalJob { id_or_key: "evaljob_5".into() }, ctx(), rt(T0, &[])).await.unwrap().job.unwrap();
    assert_eq!(skipped.status, EvalJobStatus::BudgetSkipped);
    assert_eq!(skipped.error_code.as_deref(), Some("EVAL_BUDGET_EXHAUSTED"));

    let unsupported = engine.evaluation(MemoryEvaluationRequest::EnqueueEvalJob { input: EvalJobInput { job_key: Some("job-6".into()), kind: "unknown_kind".into(), ..input.clone() } }, ctx(), rt(T0, &["evaljob_6"])).await.unwrap().job.unwrap();
    assert_eq!(unsupported.id, "evaljob_6");
    let unsupported_report = engine.evaluation(MemoryEvaluationRequest::RunEvalJobs { worker_id: "w3".into(), max_jobs: Some(1), lease_ms: Some(5000), kind: Some("unknown_kind".into()) }, ctx(), rt("2026-03-01T00:03:00.000Z", &[])).await.unwrap().run_report.unwrap();
    assert_eq!(unsupported_report.failed, 1);
    let failed_job = engine.evaluation(MemoryEvaluationRequest::GetEvalJob { id_or_key: "evaljob_6".into() }, ctx(), rt(T0, &[])).await.unwrap().job.unwrap();
    assert_eq!(failed_job.status, EvalJobStatus::Failed);
    assert_eq!(failed_job.error_code.as_deref(), Some("EVAL_JOB_KIND_UNSUPPORTED"));

    let filtered = engine.evaluation(MemoryEvaluationRequest::ListEvalJobs { filter: EvalJobFilter { status: Some(vec![EvalJobStatus::Completed]), ..Default::default() } }, ctx(), rt(T0, &[])).await.unwrap().jobs.unwrap();
    assert!(filtered.iter().all(|job| job.status == EvalJobStatus::Completed));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn inference_costs_aggregate_real_rows_and_update_job_budget() {
    let (_dir, engine) = open("costs").await;
    let job = engine.evaluation(MemoryEvaluationRequest::EnqueueEvalJob { input: EvalJobInput { job_key: Some("cost-job".into()), kind: "turn_evaluation".into(), task_id: Some("task-1".into()), session_id: None, turn: None, priority: None, payload: None, max_attempts: None, budget_tokens: Some(1000), next_attempt_at: None } }, ctx(), rt(T0, &["evaljob_cost"])).await.unwrap().job.unwrap();
    assert_eq!(job.id, "evaljob_cost");
    let success = engine.evaluation(MemoryEvaluationRequest::RecordInferenceCost { input: InferenceCostInput {
        purpose: InferenceCostPurpose::Evaluation, provider: Some("host".into()), model: Some("m1".into()),
        input_tokens: Some(100), output_tokens: Some(50), total_tokens: None, latency_ms: Some(12.6), outcome: InferenceCostOutcome::Success,
        error_code: None, task_id: Some("task-1".into()), session_id: None, turn: None, recall_event_id: None, trace_id: Some("trace-1".into()), job_id: Some("evaljob_cost".into()),
    } }, ctx(), rt("2026-03-01T00:00:01.000Z", &["cost_1"])).await.unwrap().cost.unwrap();
    assert_eq!(success.total_tokens, Some(150), "totalTokens is derived from input+output when omitted");
    assert_eq!(success.latency_ms, Some(13));
    assert_eq!(success.scope, ScopeRef { kind: ScopeKind::Task, id: "task-1".into() });
    let failure = engine.evaluation(MemoryEvaluationRequest::RecordInferenceCost { input: InferenceCostInput {
        purpose: InferenceCostPurpose::Evaluation, provider: None, model: None, input_tokens: None, output_tokens: None, total_tokens: Some(40),
        latency_ms: None, outcome: InferenceCostOutcome::Failure, error_code: Some("HOST_PORT_FAILED".into()), task_id: Some("task-1".into()),
        session_id: None, turn: None, recall_event_id: None, trace_id: None, job_id: None,
    } }, ctx(), rt(T0, &["cost_2"])).await.unwrap().cost.unwrap();
    assert_eq!(failure.total_tokens, Some(40));
    let unknown = engine.evaluation(MemoryEvaluationRequest::RecordInferenceCost { input: InferenceCostInput {
        purpose: InferenceCostPurpose::Reflection, provider: None, model: None, input_tokens: None, output_tokens: None, total_tokens: None,
        latency_ms: None, outcome: InferenceCostOutcome::Timeout, error_code: Some("TIMEOUT".into()), task_id: None, session_id: Some("sess-alpha".into()),
        turn: None, recall_event_id: None, trace_id: None, job_id: None,
    } }, ctx(), rt(T0, &["cost_3"])).await.unwrap().cost.unwrap();
    assert_eq!(unknown.total_tokens, None);
    assert_eq!(unknown.scope, ScopeRef { kind: ScopeKind::Session, id: "sess-alpha".into() });

    let job_after = engine.evaluation(MemoryEvaluationRequest::GetEvalJob { id_or_key: "evaljob_cost".into() }, ctx(), rt(T0, &[])).await.unwrap().job.unwrap();
    assert_eq!(job_after.used_tokens, 150, "cost rows with jobId update usedTokens");

    let listed = engine.evaluation(MemoryEvaluationRequest::ListInferenceCosts { filter: InferenceCostFilter { purpose: Some(InferenceCostPurpose::Evaluation), ..Default::default() } }, ctx(), rt(T0, &[])).await.unwrap().costs.unwrap();
    assert_eq!(listed.len(), 2);
    let summary = engine.evaluation(MemoryEvaluationRequest::InferenceCostSummary { filter: InferenceCostFilter::default() }, ctx(), rt(T0, &[])).await.unwrap().cost_summary.unwrap();
    assert_eq!(summary.total_rows, 3);
    assert_eq!(summary.total_tokens, 190);
    assert_eq!(summary.unknown_token_rows, 1);
    assert_eq!(summary.success_rows, 1);
    assert_eq!(summary.failure_rows, 1);
    assert_eq!(summary.timeout_rows, 1);
    assert_eq!(summary.sum_by_purpose_rows, summary.total_rows, "each row belongs to exactly one purpose bucket");
    assert_eq!(summary.sum_by_purpose_tokens, summary.total_tokens);
    assert!(summary.mutually_exclusive);
    assert_eq!(summary.by_purpose.get("evaluation").unwrap().rows, 2);
    assert_eq!(summary.by_purpose.get("evaluation").unwrap().total_tokens, 190);
    assert_eq!(summary.by_outcome.get("timeout").unwrap().unknown_token_rows, 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn strategy_assessments_compute_in_rust() {
    let (_dir, engine) = open("strategy").await;
    let mc = engine.evaluation(MemoryEvaluationRequest::RecordStrategyAssessment { input: StrategyAssessmentInput {
        task_id: "task-1".into(), batch_id: None, plan_ref: None, scope: None, estimator: StrategyEstimator::MonteCarlo,
        baseline: None, horizon: None, predicted: None, observed: None, evidence_refs: Some(vec!["ev-1".into()]),
        utility: None, strategy_value: None, state_value: None, calibration: None,
        returns: Some(vec![1.0, 2.0, 3.0]), rewards: None, gamma: None, lambda: None, critic: None,
        terminal_value: None, truncated: None, bootstrap_value: None, depths: None, exposure_rewards: None,
        players: None, coalition_values: None, preregistered: None, offline: None, rationale: None,
    } }, ctx(), rt(T0, &["strat_mc"])).await.unwrap().strategy.unwrap();
    assert_eq!(mc.id, "strat_mc");
    assert_eq!(mc.estimator, StrategyEstimator::MonteCarlo);
    assert_eq!(mc.status, StrategyStatus::Estimated);
    assert_eq!(mc.n, Some(3));
    let expected_se = (1.0_f64 / 3.0).sqrt();
    assert!((mc.se.unwrap() - expected_se).abs() < 1e-12);
    let ci = mc.ci.unwrap();
    assert!(ci.low < 2.0 && ci.high > 2.0);
    assert_eq!(ci.level, 0.95);
    assert!(!mc.causal_claim);

    let td = engine.evaluation(MemoryEvaluationRequest::RecordStrategyAssessment { input: StrategyAssessmentInput {
        task_id: "task-1".into(), batch_id: None, plan_ref: None, scope: None, estimator: StrategyEstimator::Td,
        baseline: None, horizon: None, predicted: None, observed: None, evidence_refs: None,
        utility: None, strategy_value: None, state_value: None, calibration: None,
        returns: None, rewards: Some(vec![1.0, 1.0]), gamma: Some(1.0), lambda: None,
        critic: Some(StrategyCritic { reliable: true, values: Some(vec![0.0, 0.5]), prover_values: None, deterministic: None }),
        terminal_value: Some(0.0), truncated: Some(false), bootstrap_value: None, depths: None, exposure_rewards: None,
        players: None, coalition_values: None, preregistered: None, offline: None, rationale: None,
    } }, ctx(), rt(T0, &["strat_td"])).await.unwrap().strategy.unwrap();
    assert_eq!(td.status, StrategyStatus::Estimated);
    assert_eq!(td.method, "td");
    assert_eq!(td.observed["targets"], json!([1.5, 1.0]));
    assert!(td.advantage.is_none(), "TD boundary exposes targets, not GAE advantages");

    let unreliable = engine.evaluation(MemoryEvaluationRequest::RecordStrategyAssessment { input: StrategyAssessmentInput {
        task_id: "task-1".into(), batch_id: None, plan_ref: None, scope: None, estimator: StrategyEstimator::Td,
        baseline: None, horizon: None, predicted: None, observed: None, evidence_refs: None,
        utility: None, strategy_value: None, state_value: None, calibration: None,
        returns: None, rewards: Some(vec![1.0]), gamma: None, lambda: None, critic: Some(StrategyCritic { reliable: false, values: Some(vec![0.0]), prover_values: None, deterministic: None }),
        terminal_value: Some(0.0), truncated: None, bootstrap_value: None, depths: None, exposure_rewards: None,
        players: None, coalition_values: None, preregistered: None, offline: None, rationale: None,
    } }, ctx(), rt(T0, &["strat_unreliable"])).await.unwrap().strategy.unwrap();
    assert_eq!(unreliable.status, StrategyStatus::Unknown);
    assert_eq!(unreliable.observed, json!(null));
    assert!(unreliable.rationale.as_deref().unwrap().contains("critic"));

    let online = engine.evaluation(MemoryEvaluationRequest::RecordStrategyAssessment { input: StrategyAssessmentInput {
        task_id: "task-1".into(), batch_id: None, plan_ref: None, scope: None, estimator: StrategyEstimator::OnlineProgress,
        baseline: None, horizon: Some(1), predicted: None, observed: Some(json!({"direction": "advanced"})), evidence_refs: None,
        utility: Some(0.5), strategy_value: None, state_value: None, calibration: None,
        returns: None, rewards: None, gamma: None, lambda: None, critic: None, terminal_value: None, truncated: None,
        bootstrap_value: None, depths: None, exposure_rewards: None, players: None, coalition_values: None,
        preregistered: None, offline: None, rationale: None,
    } }, ctx(), rt(T0, &["strat_online"])).await.unwrap().strategy.unwrap();
    assert_eq!(online.status, StrategyStatus::Observed);
    assert_eq!(online.utility, Some(0.5));
    assert_eq!(online.observed["direction"], "advanced");

    let listed = engine.evaluation(MemoryEvaluationRequest::ListStrategyAssessments { task_id: Some("task-1".into()), limit: None }, ctx(), rt(T0, &[])).await.unwrap().strategies.unwrap();
    assert_eq!(listed.len(), 4);
    let foreign = engine.evaluation(MemoryEvaluationRequest::ListStrategyAssessments { task_id: Some("task-1".into()), limit: None }, ctx_for(&foreign_actor()), rt(T0, &[])).await.unwrap_err();
    assert_eq!(foreign.code, DomainErrorCode::Forbidden);
}


#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn eval_job_lease_is_fenced_by_owner_and_token_after_reclaim() {
    let (_dir, engine) = open("lease-fencing").await;
    let input = EvalJobInput { job_key: Some("fence-job".into()), kind: "turn_evaluation".into(), task_id: Some("task-1".into()), session_id: None, turn: None, priority: None, payload: None, max_attempts: Some(5), budget_tokens: None, next_attempt_at: None };
    let job = engine.evaluation(MemoryEvaluationRequest::EnqueueEvalJob { input }, ctx(), rt(T0, &["evaljob_f1"])).await.unwrap().job.unwrap();
    assert!(job.lease_owner.is_none() && job.lease_token.is_none(), "a pending job has no lease");

    let first = engine.evaluation(MemoryEvaluationRequest::ClaimEvalJob { worker_id: "w1".into(), lease_ms: Some(1000), kind: None }, ctx(), rt("2026-03-01T00:00:10.000Z", &[])).await.unwrap().job.unwrap();
    assert_eq!(first.lease_owner.as_deref(), Some("w1"));
    let old_token = first.lease_token.clone().expect("claim returns a fencing token");
    assert!(!old_token.is_empty());

    // The lease expires; another worker reclaims it. The new owner gets a new fencing token.
    let second = engine.evaluation(MemoryEvaluationRequest::ClaimEvalJob { worker_id: "w2".into(), lease_ms: Some(5000), kind: None }, ctx(), rt("2026-03-01T00:00:12.000Z", &[])).await.unwrap().job.unwrap();
    assert_eq!(second.lease_owner.as_deref(), Some("w2"));
    assert_eq!(second.attempts, 2);
    let new_token = second.lease_token.clone().unwrap();
    assert_ne!(old_token, new_token);

    // The stale worker is rejected: both an old token and a missing token cannot overwrite the new lease.
    let stale_complete = engine.evaluation(MemoryEvaluationRequest::CompleteEvalJob { id: "evaljob_f1".into(), worker_id: "w1".into(), lease_token: Some(old_token.clone()), result: None }, ctx(), rt("2026-03-01T00:00:12.500Z", &[])).await.unwrap_err();
    assert_eq!(stale_complete.code, DomainErrorCode::Conflict);
    let stale_fail = engine.evaluation(MemoryEvaluationRequest::FailEvalJob { id: "evaljob_f1".into(), worker_id: "w1".into(), lease_token: Some(old_token.clone()), error_code: "EVAL_FAILED".into(), retryable: Some(false), retry_after_ms: None }, ctx(), rt("2026-03-01T00:00:12.600Z", &[])).await.unwrap_err();
    assert_eq!(stale_fail.code, DomainErrorCode::Conflict);
    let borrowed_token = engine.evaluation(MemoryEvaluationRequest::CompleteEvalJob { id: "evaljob_f1".into(), worker_id: "w1".into(), lease_token: Some(new_token.clone()), result: None }, ctx(), rt("2026-03-01T00:00:12.700Z", &[])).await.unwrap_err();
    assert_eq!(borrowed_token.code, DomainErrorCode::Conflict);
    let missing_token = engine.evaluation(MemoryEvaluationRequest::CompleteEvalJob { id: "evaljob_f1".into(), worker_id: "w2".into(), lease_token: None, result: None }, ctx(), rt("2026-03-01T00:00:12.800Z", &[])).await.unwrap_err();
    assert_eq!(missing_token.code, DomainErrorCode::MemoryInvalidInput);

    let still = engine.evaluation(MemoryEvaluationRequest::GetEvalJob { id_or_key: "evaljob_f1".into() }, ctx(), rt("2026-03-01T00:00:12.900Z", &[])).await.unwrap().job.unwrap();
    assert_eq!(still.status, EvalJobStatus::Leased, "stale worker did not change status");
    assert_eq!(still.lease_owner.as_deref(), Some("w2"));

    let done = engine.evaluation(MemoryEvaluationRequest::CompleteEvalJob { id: "evaljob_f1".into(), worker_id: "w2".into(), lease_token: Some(new_token.clone()), result: Some(json!({"ok": true})) }, ctx(), rt("2026-03-01T00:00:13.000Z", &[])).await.unwrap().job.unwrap();
    assert_eq!(done.status, EvalJobStatus::Completed);
    // Idempotent retry by the same owner+token is allowed; the stale token is still rejected.
    let replay = engine.evaluation(MemoryEvaluationRequest::CompleteEvalJob { id: "evaljob_f1".into(), worker_id: "w2".into(), lease_token: Some(new_token), result: None }, ctx(), rt("2026-03-01T00:00:13.100Z", &[])).await.unwrap().job.unwrap();
    assert_eq!(replay.status, EvalJobStatus::Completed);
    let after_done_stale = engine.evaluation(MemoryEvaluationRequest::CompleteEvalJob { id: "evaljob_f1".into(), worker_id: "w1".into(), lease_token: Some(old_token), result: None }, ctx(), rt("2026-03-01T00:00:13.200Z", &[])).await.unwrap_err();
    assert_eq!(after_done_stale.code, DomainErrorCode::Conflict);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn eval_job_idempotent_job_key_never_returns_a_hidden_job() {
    let (_dir, engine) = open("job-key-scope").await;
    let secret_payload = json!({ "taskId": "task-1", "secret": "owner-only-note" });
    let owner_job = engine.evaluation(MemoryEvaluationRequest::EnqueueEvalJob { input: EvalJobInput { job_key: Some("shared-key".into()), kind: "turn_evaluation".into(), task_id: Some("task-1".into()), session_id: None, turn: None, priority: None, payload: Some(secret_payload), max_attempts: None, budget_tokens: None, next_attempt_at: None } }, ctx(), rt(T0, &["evaljob_s1"])).await.unwrap().job.unwrap();
    assert_eq!(owner_job.id, "evaljob_s1");

    // A foreign actor that guesses the jobKey must not receive the owner's job/payload and must not
    // have its own enqueue silently treated as an idempotent success.
    let hidden = engine.evaluation(MemoryEvaluationRequest::EnqueueEvalJob { input: EvalJobInput { job_key: Some("shared-key".into()), kind: "turn_evaluation".into(), task_id: None, session_id: None, turn: None, priority: None, payload: Some(json!({"other": true})), max_attempts: None, budget_tokens: None, next_attempt_at: None } }, ctx_for(&foreign_actor()), rt(T0, &["evaljob_s2"])).await.unwrap_err();
    assert_eq!(hidden.code, DomainErrorCode::Forbidden);
    let visible = engine.evaluation(MemoryEvaluationRequest::GetEvalJob { id_or_key: "shared-key".into() }, ctx_for(&foreign_actor()), rt(T0, &[])).await.unwrap_err();
    assert_eq!(visible.code, DomainErrorCode::MemoryNotFound);
    let foreign_list = engine.evaluation(MemoryEvaluationRequest::ListEvalJobs { filter: EvalJobFilter::default() }, ctx_for(&foreign_actor()), rt(T0, &[])).await.unwrap().jobs.unwrap();
    assert!(foreign_list.is_empty(), "foreign actor sees no job");

    // The owner still owns exactly the original job and its payload.
    let jobs = engine.evaluation(MemoryEvaluationRequest::ListEvalJobs { filter: EvalJobFilter::default() }, ctx(), rt(T0, &[])).await.unwrap().jobs.unwrap();
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0].payload, json!({ "taskId": "task-1", "secret": "owner-only-note" }));
}
