//! Round-2 review regression tests for transactions, read/write separation and cancellation:
//! H-2 atomic multi-step writes; H-3 reads are served while a write is blocked; H-4 verification_run abort.

use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory_credit::{MemoryCreditFilter, MemoryCreditRequest};
use dsh_copilot_contracts::memory_decision::*;
use dsh_copilot_contracts::memory_evaluation::*;
use dsh_copilot_contracts::memory_verification::*;
use dsh_copilot_contracts::ports::VerificationCommands;
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};
use rusqlite::Connection;
use serde_json::json;
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const T0: &str = "2026-12-24T08:00:00.000Z";

fn tmp(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-review2-rt-{label}-{}-{nonce}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn owner() -> Actor {
    Actor {
        principal: Principal { id: "owner".into(), kind: PrincipalKind::Owner },
        scopes: vec![
            ScopeRef { kind: ScopeKind::User, id: "owner".into() },
            ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() },
            ScopeRef { kind: ScopeKind::Task, id: "task-1".into() },
        ],
        is_subagent: false, agent_id: None, cwd: None, roles: vec!["owner".into()],
    }
}

fn ctx(request_id: &str) -> CallCtx {
    CallCtx { actor: owner(), purpose: CallPurpose::Tool, request_id: request_id.into(), deadline: None, signal: None }
}
fn rt(now: &str, ids: &[&str]) -> CallRuntime {
    CallRuntime { now: Some(now.into()), ids: Some(ids.iter().map(|id| id.to_string()).collect()), ..Default::default() }
}

async fn open(label: &str) -> (PathBuf, PathBuf, MemoryEngine) {
    let dir = tmp(label);
    let path = dir.join("memory.sqlite");
    let engine = MemoryEngine::open(&path, OpenOptions { busy_timeout_ms: Some(500), readers: Some(2), ..Default::default() }).await.unwrap();
    (dir, path, engine)
}

fn goal_input(task_id: &str) -> GoalSpecInput {
    serde_json::from_value(json!({
        "taskId": task_id,
        "statement": "Atomic goal",
        "criteria": [{ "id": "c1", "weight": 1.0, "kind": "test_pass", "check": "cargo test", "required": true }],
        "goalAuthority": "user_explicit"
    })).unwrap()
}

fn evaluate_input() -> EvaluateTaskInput {
    serde_json::from_value(json!({
        "taskId": "task-1",
        "terminalOutcome": "completed",
        "outcomeClass": "completed_unverified"
    })).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn decision_judge_rolls_back_run_and_cost_when_cost_insert_fails() {
    let (dir, path, engine) = open("decision-atomic").await;
    {
        let raw = Connection::open(&path).unwrap();
        raw.execute_batch("CREATE TRIGGER inject_cost_failure BEFORE INSERT ON inference_costs BEGIN SELECT RAISE(ABORT, 'injected inference cost failure'); END;").unwrap();
    }
    let input: DecisionInput = serde_json::from_value(json!({
        "questionKey": "atomic-q", "type": "noul", "state": { "task": "atomic" },
        "scope": { "kind": "user", "id": "owner" }, "model": "m1"
    })).unwrap();
    let failed = engine.decision(MemoryDecisionRequest::Judge { input }, ctx("judge-atomic"), rt(T0, &["decision_atomic_1"])).await.unwrap_err();
    assert!(matches!(failed.code, DomainErrorCode::MemoryLedgerWriteFailed | DomainErrorCode::MemoryLedgerUnavailable), "the injected persistence failure is surfaced: {:?}", failed.code);
    // The run row insert happened before the failing cost insert; it must have been rolled back.
    let fetched = engine.decision(MemoryDecisionRequest::GetRun { id: "decision_atomic_1".into() }, ctx("get-rolled-back"), rt(T0, &[])).await.unwrap_err();
    assert_eq!(fetched.code, DomainErrorCode::MemoryNotFound, "the decision run was rolled back with the failed cost insert");
    let runs = engine.decision(MemoryDecisionRequest::ListRuns { filter: DecisionRunFilter::default() }, ctx("list-rolled-back"), rt(T0, &[])).await.unwrap().runs.unwrap();
    assert!(runs.is_empty(), "no half-written decision run remains");
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn evaluate_task_rolls_back_progress_trajectory_and_outcome_when_strategy_insert_fails() {
    let (dir, path, engine) = open("evaluation-atomic").await;
    {
        let raw = Connection::open(&path).unwrap();
        raw.execute_batch("CREATE TRIGGER inject_strategy_failure BEFORE INSERT ON strategy_assessments BEGIN SELECT RAISE(ABORT, 'injected strategy failure'); END;").unwrap();
    }
    let failed = engine.evaluation(MemoryEvaluationRequest::EvaluateTask { input: evaluate_input() }, ctx("evaluate-atomic"), rt(T0, &["evalbatch_atomic", "prog_atomic", "traj_atomic", "outcome_atomic", "strat_atomic", "evalrun_atomic"])).await.unwrap_err();
    assert!(matches!(failed.code, DomainErrorCode::MemoryLedgerWriteFailed | DomainErrorCode::MemoryLedgerUnavailable), "the injected persistence failure is surfaced: {:?}", failed.code);

    let progress = engine.evaluation(MemoryEvaluationRequest::ListProgress { task_id: Some("task-1".into()), batch_id: None, limit: None }, ctx("list-progress"), rt(T0, &[])).await.unwrap();
    assert!(progress.progress_states.unwrap().is_empty(), "progress row was rolled back");
    let runs = engine.evaluation(MemoryEvaluationRequest::ListEvaluationRuns { filter: EvaluationRunFilter { task_id: Some("task-1".into()), ..Default::default() } }, ctx("list-runs"), rt(T0, &[])).await.unwrap();
    assert!(runs.evaluation_runs.unwrap().is_empty(), "evaluation run row was rolled back");
    let task = engine.evaluation(MemoryEvaluationRequest::GetTaskEvaluation { task_id: "task-1".into() }, ctx("task-eval"), rt(T0, &[])).await.unwrap().evaluation.unwrap();
    assert!(task.outcome.is_none(), "task outcome was rolled back");
    assert!(task.trajectory_assessments.is_empty(), "trajectory assessment was rolled back");
    assert!(task.strategy_assessments.is_empty(), "strategy assessment was rolled back");
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

fn verification_run_input(root: &std::path::Path) -> VerificationRunInput {
    VerificationRunInput {
        contract_id: None,
        command: HostVerificationCommandTemplate {
            command_id: "unit-tests".into(),
            kind: VerificationCommandKind::Test,
            argv: vec!["cargo".into(), "test".into()],
            cwd: None,
            timeout_ms: Some(5000),
            output_cap: Some(1000),
            max_concurrency: Some(1),
            description: None,
        },
        cwd: Some(root.to_string_lossy().to_string()),
        timeout_ms: None,
        output_cap: None,
        task_id: None,
        outcome_ref: None,
    }
}

struct PassPort;
impl VerificationCommands for PassPort {
    async fn run(&self, _request: HostVerificationRunRequest, _ctx: CallCtx) -> Result<HostVerificationRunResult, DomainErrorInfo> {
        Ok(HostVerificationRunResult {
            exit_code: Some(0),
            started_at: "2026-12-24T08:00:01.000Z".into(),
            ended_at: "2026-12-24T08:00:02.000Z".into(),
            output: "all tests passed".into(),
            output_hash: None,
            workspace_fingerprint: Some("sha256:atomic".into()),
            commit: Some("0123456789abcdef".into()),
            host_service_version: Some("test-host".into()),
        })
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn verification_record_rolls_back_run_row_and_audit_when_audit_insert_fails() {
    let (dir, path, engine) = open("verification-atomic").await;
    let root = tmp("verification-atomic-root");
    engine.verification(
        MemoryVerificationRequest::RegisterScopeRoot { input: VerificationScopeRootInput { scope: ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() }, root_dir: root.to_string_lossy().to_string() } },
        ctx("register-root"), rt(T0, &[]),
    ).await.unwrap();
    engine.verification_run(verification_run_input(&root), ctx("run-ok"), rt("2026-12-24T08:00:03.000Z", &["vrun_seed", "vaud_seed"]), None, Some(&PassPort)).await.unwrap();
    {
        let raw = Connection::open(&path).unwrap();
        raw.execute_batch("CREATE TRIGGER inject_audit_failure BEFORE INSERT ON verification_audit_events BEGIN SELECT RAISE(ABORT, 'injected audit failure'); END;").unwrap();
    }
    let failed = engine.verification_run(verification_run_input(&root), ctx("run-atomic"), rt("2026-12-24T08:00:10.000Z", &["vrun_atomic", "vaud_atomic"]), None, Some(&PassPort)).await.unwrap_err();
    assert!(matches!(failed.code, DomainErrorCode::MemoryLedgerWriteFailed | DomainErrorCode::MemoryLedgerUnavailable), "the injected audit failure is surfaced: {:?}", failed.code);
    let missing = engine.verification(MemoryVerificationRequest::GetVerificationRun { id: "vrun_atomic".into() }, ctx("get-atomic"), rt("2026-12-24T08:00:11.000Z", &[])).await.unwrap_err();
    assert_eq!(missing.code, DomainErrorCode::MemoryNotFound, "the run row was rolled back with its failed audit insert");
    let runs = engine.verification(MemoryVerificationRequest::ListVerificationRuns { filter: VerificationRunFilter::default() }, ctx("list-atomic"), rt("2026-12-24T08:00:11.000Z", &[])).await.unwrap().runs.unwrap();
    assert_eq!(runs.len(), 1, "only the earlier complete run remains");

    // After removing the injected failure the same use case commits both the run row and its audit.
    {
        let raw = Connection::open(&path).unwrap();
        raw.execute_batch("DROP TRIGGER inject_audit_failure;").unwrap();
    }
    let recorded = engine.verification_run(verification_run_input(&root), ctx("run-recovered"), rt("2026-12-24T08:00:20.000Z", &["vrun_atomic", "vaud_atomic"]), None, Some(&PassPort)).await.unwrap();
    assert!(recorded.run.is_some());
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
    std::fs::remove_dir_all(&root).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn read_only_domain_queries_are_not_blocked_by_a_blocked_writer() {
    let (dir, path, engine) = open("read-not-blocked").await;
    let seeded = engine.evaluation(MemoryEvaluationRequest::CreateGoalSpec { input: goal_input("task-1") }, ctx("seed-goal"), rt(T0, &["goal_read_1"])).await.unwrap();
    assert_eq!(seeded.goal_spec.as_ref().unwrap().id, "goal_read_1");

    // A separate connection holds the SQLite write lock. The engine's writer thread is now busy
    // waiting on busy_timeout for its next write command, while reader connections (WAL) can read.
    let raw = Connection::open(&path).unwrap();
    raw.execute_batch("BEGIN IMMEDIATE").unwrap();
    let credit_filter: MemoryCreditFilter = serde_json::from_value(json!({})).unwrap();

    let writer = engine.evaluation(MemoryEvaluationRequest::CreateGoalSpec { input: goal_input("task-1") }, ctx("blocked-write"), rt("2026-12-24T08:00:01.000Z", &["goal_read_2"]));
    let goal_read = async {
        tokio::time::sleep(Duration::from_millis(60)).await;
        let started = std::time::Instant::now();
        let result = tokio::time::timeout(Duration::from_millis(250), engine.evaluation(MemoryEvaluationRequest::GetGoalSpec { id: "goal_read_1".into() }, ctx("read-goal"), rt("2026-12-24T08:00:02.000Z", &[]))).await;
        (result, started.elapsed())
    };
    let credit_read = async {
        tokio::time::sleep(Duration::from_millis(60)).await;
        tokio::time::timeout(Duration::from_millis(250), engine.credit(MemoryCreditRequest::ListCredits { filter: credit_filter }, ctx("read-credit"), rt("2026-12-24T08:00:02.000Z", &[]))).await
    };
    let (writer_result, (goal_result, elapsed), credit_result) = tokio::join!(writer, goal_read, credit_read);
    raw.execute_batch("ROLLBACK").unwrap();
    let goal = goal_result.expect("a read-only evaluation query must not wait behind the blocked writer").unwrap().goal_spec.expect("seeded goal is readable");
    assert_eq!(goal.id, "goal_read_1");
    assert!(elapsed < Duration::from_millis(250), "evaluation read returned in {elapsed:?} while the writer was blocked");
    assert!(credit_result.expect("a read-only credit query must not wait behind the blocked writer").is_ok(), "credit read completed while the writer was blocked");
    // The blocked write either succeeded after the lock was released or failed with a ledger-busy/write error.
    if let Ok(value) = writer_result {
        assert!(value.goal_spec.is_some(), "the write observed after rollback still commits normally");
    } else {
        let code = writer_result.unwrap_err().code;
        assert!(matches!(code, DomainErrorCode::MemoryLedgerWriteFailed | DomainErrorCode::MemoryLedgerUnavailable | DomainErrorCode::Busy), "blocked writer fails with a ledger error: {code:?}");
    }
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

struct BlockingPort {
    entered: tokio::sync::Notify,
    release: tokio::sync::Notify,
}
impl VerificationCommands for BlockingPort {
    async fn run(&self, _request: HostVerificationRunRequest, _ctx: CallCtx) -> Result<HostVerificationRunResult, DomainErrorInfo> {
        self.entered.notify_one();
        self.release.notified().await;
        Ok(HostVerificationRunResult {
            exit_code: Some(0),
            started_at: "2026-12-24T08:00:11.000Z".into(),
            ended_at: "2026-12-24T08:00:12.000Z".into(),
            output: "tests passed after the cancellation arrived".into(),
            output_hash: None,
            workspace_fingerprint: Some("sha256:abort".into()),
            commit: Some("fedcba9876543210".into()),
            host_service_version: Some("test-host".into()),
        })
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn verification_run_abort_while_host_port_is_running_returns_cancelled_without_a_run() {
    let (dir, _path, engine) = open("verification-abort").await;
    let root = tmp("verification-abort-root");
    engine.verification(
        MemoryVerificationRequest::RegisterScopeRoot { input: VerificationScopeRootInput { scope: ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() }, root_dir: root.to_string_lossy().to_string() } },
        ctx("register-root"), rt(T0, &[]),
    ).await.unwrap();
    let port = BlockingPort { entered: tokio::sync::Notify::new(), release: tokio::sync::Notify::new() };
    let token = 4242u32;
    let run = engine.verification_run(verification_run_input(&root), ctx("abort-run"), rt("2026-12-24T08:00:10.000Z", &["vrun_aborted", "vaud_aborted"]), Some(token), Some(&port));
    let driver = async {
        port.entered.notified().await;
        engine.cancel(token);
        port.release.notify_one();
    };
    let (result, ()) = tokio::join!(run, driver);
    let failure = result.expect_err("a cancelled verification run must not report success");
    assert_eq!(failure.code, DomainErrorCode::Cancelled, "the abort token reaches verification_run and cancels it");
    let missing = engine.verification(MemoryVerificationRequest::GetVerificationRun { id: "vrun_aborted".into() }, ctx("get-aborted"), rt("2026-12-24T08:00:13.000Z", &[])).await.unwrap_err();
    assert_eq!(missing.code, DomainErrorCode::MemoryNotFound, "cancellation leaves no half-written verification run");
    let runs = engine.verification(MemoryVerificationRequest::ListVerificationRuns { filter: VerificationRunFilter::default() }, ctx("list-aborted"), rt("2026-12-24T08:00:13.000Z", &[])).await.unwrap().runs.unwrap();
    assert!(runs.is_empty(), "no run row nor audit row is persisted for the cancelled run");
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
    std::fs::remove_dir_all(&root).ok();
}
