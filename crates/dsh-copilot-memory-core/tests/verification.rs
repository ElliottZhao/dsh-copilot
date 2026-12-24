//! Verification domain contract tests: validation contracts bound to real memory claims,
//! scope-root cwd containment, host command port execution and failure propagation, invalidation,
//! revalidation writeback, skill dependencies, audit and task-outcome verification linkage.
use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{MemoryEnvelopeBlockInput, MemoryEnvelopeInput, MemoryGovernRequest, MemoryIngestRequest, MemoryKind, MemoryRememberRequest, RememberInput};
use dsh_copilot_contracts::memory_evaluation::*;
use dsh_copilot_contracts::memory_verification::*;
use dsh_copilot_contracts::ports::VerificationCommands;
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const T0: &str = "2026-03-01T00:00:00.000Z";

fn tmp(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-verification-{label}-{}-{nonce}", std::process::id()));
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
    CallCtx { actor: actor.clone(), purpose: CallPurpose::Evaluation, request_id: "req".into(), deadline: None, signal: None }
}
fn ctx() -> CallCtx { ctx_for(&actor()) }
fn rt(now: &str, ids: &[&str]) -> CallRuntime {
    CallRuntime { now: Some(now.into()), ids: Some(ids.iter().map(|id| id.to_string()).collect()), ..Default::default() }
}
fn project_scope() -> ScopeRef { ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() } }
async fn open(label: &str) -> (PathBuf, MemoryEngine) {
    let dir = tmp(label);
    let engine = MemoryEngine::open(dir.join("memory.sqlite"), OpenOptions { busy_timeout_ms: Some(500), readers: Some(2), ..Default::default() }).await.unwrap();
    (dir, engine)
}

async fn create_commitment(engine: &MemoryEngine, content: &str) -> String {
    let ingest = MemoryIngestRequest::Envelope { envelope: MemoryEnvelopeInput {
        source_kind: "session_log".into(), source_id: "session-alpha:turn:1".into(),
        source_locator: "session://session-alpha/events/1".into(), source_hash: None,
        recorded_at: Some("2026-03-01T00:00:00.000Z".into()), occurred_at: Some("2026-03-01T00:00:00.000Z".into()),
        sensitivity: None, source_trust: Some("user_direct".into()), scope: Some(project_scope()),
        blocks: vec![MemoryEnvelopeBlockInput { ordinal: 0, content: content.to_string(), locator: Some("message:0".into()), occurred_at: None, media_ref: None }],
    } };
    let ing = engine.ingest(ingest, ctx(), rt("2026-03-01T00:00:01.000Z", &["env_v", "ev_v"])).await.unwrap();
    let remembered = engine.remember(
        MemoryRememberRequest::Candidate { input: RememberInput {
            content: content.to_string(), kind: MemoryKind::Fact, scope: project_scope(),
            evidence_refs: Some(ing.evidence_ids.clone()), predicate: None, confidence: Some(0.8),
        } },
        ctx(), rt("2026-03-01T00:00:02.000Z", &["ev_candidate", "mem_v"]),
    ).await.unwrap();
    let record = remembered.record.expect("candidate record is returned");
    let confirmed = engine.govern(
        MemoryGovernRequest::Confirm { id: record.id.clone(), reason: "claim confirmed by owner".into(), expected_rev: Some(record.rev.unwrap_or(1)) },
        ctx(), rt("2026-03-01T00:00:03.000Z", &[]),
    ).await.unwrap();
    assert_eq!(confirmed.record.as_ref().map(|value| value.status), Some(dsh_copilot_contracts::memory::MemoryStatus::Active));
    record.id
}

fn template() -> HostVerificationCommandTemplate {
    HostVerificationCommandTemplate {
        command_id: "unit-tests".into(), kind: VerificationCommandKind::Test,
        argv: vec!["cargo".into(), "test".into()], cwd: None,
        timeout_ms: Some(5000), output_cap: Some(20), max_concurrency: Some(1), description: Some("unit tests".into()),
    }
}

fn contract_input(record_id: &str, claim: &str, cwd: &Path) -> ValidationContractInput {
    ValidationContractInput {
        memory_version_id: record_id.into(), claim: claim.into(), expected_effect: ValidationExpectedEffect::PassSupportsClaim,
        command_id: "unit-tests".into(), coverage_path: "tests/unit".into(),
        cwd: Some(cwd.to_string_lossy().to_string()), timeout_ms: None, output_cap: None, independence_key: None,
        command: template(),
    }
}

struct FakePort {
    result: Mutex<Result<HostVerificationRunResult, DomainErrorInfo>>,
    calls: Mutex<Vec<HostVerificationRunRequest>>,
}

impl FakePort {
    fn new(result: Result<HostVerificationRunResult, DomainErrorInfo>) -> Self {
        Self { result: Mutex::new(result), calls: Mutex::new(Vec::new()) }
    }
}

impl VerificationCommands for FakePort {
    async fn run(&self, request: HostVerificationRunRequest, _ctx: CallCtx) -> Result<HostVerificationRunResult, DomainErrorInfo> {
        self.calls.lock().unwrap().push(request);
        let mut guard = self.result.lock().unwrap();
        std::mem::replace(&mut *guard, Err(dsh_copilot_contracts::error::DomainErrorInfo { code: DomainErrorCode::HostPortFailed, message: "port exhausted".into(), retryable: true, details: None }))
    }
}

fn host_pass(fingerprint: Option<&str>, commit: Option<&str>) -> HostVerificationRunResult {
    HostVerificationRunResult {
        exit_code: Some(0), started_at: "2026-03-01T00:00:01.000Z".into(), ended_at: "2026-03-01T00:00:02.000Z".into(),
        output: "all tests passed with a long tail".into(), output_hash: None,
        workspace_fingerprint: fingerprint.map(str::to_string), commit: commit.map(str::to_string),
        host_service_version: Some("host-verification/1".into()),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn validation_contracts_bind_real_claims_and_scope_roots() {
    let (dir, engine) = open("contracts").await;
    let project_dir = dir.join("project");
    std::fs::create_dir_all(&project_dir).unwrap();
    let outside_dir = dir.join("outside");
    std::fs::create_dir_all(&outside_dir).unwrap();
    let record_id = create_commitment(&engine, "Deploy target is staging.").await;

    let denied_root = engine.verification(
        MemoryVerificationRequest::RegisterScopeRoot { input: VerificationScopeRootInput { scope: project_scope(), root_dir: project_dir.to_string_lossy().to_string() } },
        ctx_for(&foreign_actor()), rt(T0, &[]),
    ).await.unwrap_err();
    assert_eq!(denied_root.code, DomainErrorCode::Forbidden);

    let root = engine.verification(
        MemoryVerificationRequest::RegisterScopeRoot { input: VerificationScopeRootInput { scope: project_scope(), root_dir: project_dir.to_string_lossy().to_string() } },
        ctx(), rt(T0, &[]),
    ).await.unwrap().scope_root.unwrap();
    assert_eq!(root.scope, project_scope());
    let roots = engine.verification(MemoryVerificationRequest::ListScopeRoots, ctx(), rt(T0, &[])).await.unwrap().scope_roots.unwrap();
    assert_eq!(roots.len(), 1);
    let foreign_roots = engine.verification(MemoryVerificationRequest::ListScopeRoots, ctx_for(&foreign_actor()), rt(T0, &[])).await.unwrap().scope_roots.unwrap();
    assert!(foreign_roots.is_empty(), "scope roots are hidden from foreign actors");

    let contract = engine.verification(
        MemoryVerificationRequest::RegisterValidationContract { input: contract_input(&record_id, "Deploy target is staging", &project_dir) },
        ctx(), rt("2026-03-01T00:00:04.000Z", &["vcon_1", "vaud_1"]),
    ).await.unwrap().contract.unwrap();
    assert_eq!(contract.id, "vcon_1");
    assert_eq!(contract.logical_id, record_id);
    assert_eq!(contract.memory_version_id, record_id);
    assert_eq!(contract.status, ValidationContractStatus::Active);
    assert_eq!(contract.command_id, "unit-tests");
    assert_eq!(contract.timeout_ms, 5000);
    assert_eq!(contract.output_cap, 20);
    assert_eq!(contract.independence_key, "contract:tests/unit");
    assert_eq!(PathBuf::from(&contract.cwd), project_dir);
    assert!(contract.revalidated_at.is_none());

    let broader = engine.verification(
        MemoryVerificationRequest::RegisterValidationContract { input: contract_input(&record_id, "Deploy target is production", &project_dir) },
        ctx(), rt(T0, &["vcon_bad", "vaud_bad"]),
    ).await.unwrap_err();
    assert_eq!(broader.code, DomainErrorCode::MemoryInvalidInput, "a contract cannot prove a broader claim");
    let missing = engine.verification(
        MemoryVerificationRequest::RegisterValidationContract { input: contract_input("mem_missing", "anything", &project_dir) },
        ctx(), rt(T0, &["vcon_missing", "vaud_missing"]),
    ).await.unwrap_err();
    assert_eq!(missing.code, DomainErrorCode::MemoryNotFound);
    let outside = engine.verification(
        MemoryVerificationRequest::RegisterValidationContract { input: contract_input(&record_id, "Deploy target is staging", &outside_dir) },
        ctx(), rt(T0, &["vcon_outside", "vaud_outside"]),
    ).await.unwrap_err();
    assert_eq!(outside.code, DomainErrorCode::Forbidden, "cwd must stay inside the registered scope root");
    let wrong_command = engine.verification(
        MemoryVerificationRequest::RegisterValidationContract { input: ValidationContractInput { command_id: "other-command".into(), ..contract_input(&record_id, "Deploy target is staging", &project_dir) } },
        ctx(), rt(T0, &["vcon_wrong", "vaud_wrong"]),
    ).await.unwrap_err();
    assert_eq!(wrong_command.code, DomainErrorCode::MemoryInvalidInput);

    let got = engine.verification(MemoryVerificationRequest::GetValidationContract { id: "vcon_1".into() }, ctx(), rt(T0, &[])).await.unwrap().contract.unwrap();
    assert_eq!(got.id, "vcon_1");
    let hidden = engine.verification(MemoryVerificationRequest::GetValidationContract { id: "vcon_1".into() }, ctx_for(&foreign_actor()), rt(T0, &[])).await.unwrap_err();
    assert_eq!(hidden.code, DomainErrorCode::MemoryNotFound);
    let listed = engine.verification(
        MemoryVerificationRequest::ListValidationContracts { filter: ValidationContractFilter { logical_id: Some(record_id.clone()), ..Default::default() } },
        ctx(), rt(T0, &[]),
    ).await.unwrap().contracts.unwrap();
    assert_eq!(listed.len(), 1);
    let foreign_listed = engine.verification(
        MemoryVerificationRequest::ListValidationContracts { filter: ValidationContractFilter { logical_id: Some(record_id.clone()), ..Default::default() } },
        ctx_for(&foreign_actor()), rt(T0, &[]),
    ).await.unwrap().contracts.unwrap();
    assert!(foreign_listed.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn verification_runs_use_host_port_and_propagate_failures_with_revalidation() {
    let (dir, engine) = open("runs").await;
    let project_dir = dir.join("project");
    std::fs::create_dir_all(&project_dir).unwrap();
    let record_id = create_commitment(&engine, "Deploy target is staging.").await;
    engine.verification(
        MemoryVerificationRequest::RegisterScopeRoot { input: VerificationScopeRootInput { scope: project_scope(), root_dir: project_dir.to_string_lossy().to_string() } },
        ctx(), rt(T0, &[]),
    ).await.unwrap();
    engine.verification(
        MemoryVerificationRequest::RegisterValidationContract { input: contract_input(&record_id, "Deploy target is staging", &project_dir) },
        ctx(), rt("2026-03-01T00:00:04.000Z", &["vcon_1", "vaud_1"]),
    ).await.unwrap();
    let dependency = engine.verification(
        MemoryVerificationRequest::LinkSkillDependency { input: VerificationSkillDependencyInput { memory_version_id: record_id.clone(), skill_id: "skill-1".into() } },
        ctx(), rt("2026-03-01T00:00:05.000Z", &["vdep_1"]),
    ).await.unwrap().dependency.unwrap();
    assert_eq!(dependency.status, VerificationSkillDependencyStatus::Active);

    let pass_port = FakePort::new(Ok(host_pass(Some("fp-1"), Some("abc123"))));
    let run_input = VerificationRunInput {
        contract_id: Some("vcon_1".into()), command: template(), cwd: None, timeout_ms: None, output_cap: None,
        task_id: Some("task-1".into()), outcome_ref: None,
    };
    let passed = engine.verification_run(run_input.clone(), ctx(), rt("2026-03-01T00:00:10.000Z", &["vrun_1", "vaud_2"]), None, Some(&pass_port)).await.unwrap();
    assert!(passed.executed);
    assert!(passed.verification_path_enabled);
    assert_eq!(passed.outcome_class, TaskOutcomeClass::VerifiedSuccess);
    let run = passed.run.unwrap();
    assert_eq!(run.id, "vrun_1");
    assert_eq!(run.contract_id.as_deref(), Some("vcon_1"));
    assert_eq!(run.target_refs, vec![record_id.clone()]);
    assert_eq!(run.exit_code, Some(0));
    assert_eq!(run.passed, Some(true));
    assert!(run.output_truncated, "output longer than the cap is truncated and flagged");
    assert_eq!(run.excerpt.as_ref().unwrap().chars().count(), 20);
    assert_eq!(run.output_chars, Some(33));
    assert!(run.output_hash.is_some());
    assert_eq!(run.duration_ms, Some(1000));
    assert_eq!(run.workspace_fingerprint.as_deref(), Some("fp-1"));
    assert_eq!(run.commit.as_deref(), Some("abc123"));
    assert_eq!(run.host_service_version.as_deref(), Some("host-verification/1"));
    assert_eq!(run.timeout_ms, 5000);
    assert_eq!(run.output_cap, 20);
    {
        let calls = pass_port.calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].argv, vec!["cargo".to_string(), "test".to_string()]);
        assert_eq!(PathBuf::from(&calls[0].cwd), project_dir);
        assert_eq!(calls[0].timeout_ms, 5000);
        assert_eq!(calls[0].output_cap, 20);
    }

    let fetched = engine.verification(MemoryVerificationRequest::GetVerificationRun { id: "vrun_1".into() }, ctx(), rt(T0, &[])).await.unwrap().run.unwrap();
    assert_eq!(fetched.id, "vrun_1");
    let hidden = engine.verification(MemoryVerificationRequest::GetVerificationRun { id: "vrun_1".into() }, ctx_for(&foreign_actor()), rt(T0, &[])).await.unwrap_err();
    assert_eq!(hidden.code, DomainErrorCode::MemoryNotFound);

    // A bound verified_success run upgrades a completed_unverified task outcome.
    let evaluated = engine.evaluation(
        MemoryEvaluationRequest::EvaluateTask { input: EvaluateTaskInput {
            task_id: "task-1".into(), goal_spec_id: None, batch_id: None, session_id: None, turn: None,
            terminal_outcome: "completed".into(), outcome_class: TaskOutcomeClass::CompletedUnverified,
            stop_reason: None, ended_at: None, end_seq: None, observations: vec![], tokens: TokenUsage::default(),
            harm: HarmObservation::default(), wall_ms: None, assessor_version: None, rubric_version: None, force: false,
        } },
        ctx(), rt("2026-03-01T00:00:11.000Z", &["batch_v", "prog_v", "traj_v", "outcome_v", "strat_v", "evalrun_v"]),
    ).await.unwrap().evaluate.unwrap();
    assert_eq!(evaluated.outcome.outcome_class, TaskOutcomeClass::VerifiedSuccess);
    assert_eq!(evaluated.outcome.verification_run_ids, vec!["vrun_1".to_string()]);

    // Invalidation suspends the contract and skill dependency, queues revalidation and audits.
    let report = engine.verification(
        MemoryVerificationRequest::InvalidateVerificationRuns { input: VerificationInvalidationInput {
            workspace_fingerprint: Some("fp-2".into()), commit: None, task_id: None, reason: Some("workspace changed".into()),
        } },
        ctx(), rt("2026-03-01T00:00:20.000Z", &["vaud_3", "vaud_4", "vreval_1", "vaud_5", "vaud_6"]),
    ).await.unwrap().invalidation.unwrap();
    assert_eq!(report.invalidated_run_ids, vec!["vrun_1".to_string()]);
    assert_eq!(report.suspended_contract_ids, vec!["vcon_1".to_string()]);
    assert_eq!(report.suspended_skill_ids, vec!["skill-1".to_string()]);
    assert!(report.revoked_skill_ids.is_empty());
    assert_eq!(report.revalidation_ids, vec!["vreval_1".to_string()]);
    assert_eq!(report.reason_codes, vec!["workspace_fingerprint_changed".to_string()]);
    let invalidated = engine.verification(MemoryVerificationRequest::GetVerificationRun { id: "vrun_1".into() }, ctx(), rt(T0, &[])).await.unwrap().run.unwrap();
    assert!(invalidated.invalidated);
    assert_eq!(invalidated.invalidation_reason.as_deref(), Some("workspace_fingerprint_changed:workspace changed"));
    let suspended = engine.verification(MemoryVerificationRequest::GetValidationContract { id: "vcon_1".into() }, ctx(), rt(T0, &[])).await.unwrap().contract.unwrap();
    assert_eq!(suspended.status, ValidationContractStatus::Suspended);
    assert_eq!(suspended.suspension_reason.as_deref(), Some("verification_invalidated"));
    let pending = engine.verification(
        MemoryVerificationRequest::ListVerificationRevalidations { filter: VerificationRevalidationFilter { contract_id: Some("vcon_1".into()), ..Default::default() } },
        ctx(), rt(T0, &[]),
    ).await.unwrap().revalidations.unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].id, "vreval_1");
    assert_eq!(pending[0].status, VerificationRevalidationStatus::Pending);
    let deps = engine.verification(
        MemoryVerificationRequest::ListSkillDependencies { filter: VerificationSkillDependencyFilter { logical_id: Some(record_id.clone()), ..Default::default() } },
        ctx(), rt(T0, &[]),
    ).await.unwrap().dependencies.unwrap();
    assert_eq!(deps.len(), 1);
    assert_eq!(deps[0].status, VerificationSkillDependencyStatus::Suspended);

    // A fresh passing run on the suspended contract revalidates it and resolves the pending row.
    let revalidate_port = FakePort::new(Ok(HostVerificationRunResult {
        exit_code: Some(0), started_at: "2026-03-01T00:00:30.000Z".into(), ended_at: "2026-03-01T00:00:31.000Z".into(),
        output: "ok".into(), output_hash: None, workspace_fingerprint: Some("fp-2".into()),
        commit: Some("abc123".into()), host_service_version: Some("host-verification/1".into()),
    }));
    let revalidated = engine.verification_run(run_input.clone(), ctx(), rt("2026-03-01T00:00:31.000Z", &["vrun_2", "vaud_7", "vaud_8"]), None, Some(&revalidate_port)).await.unwrap();
    assert_eq!(revalidated.outcome_class, TaskOutcomeClass::VerifiedSuccess);
    let active = engine.verification(MemoryVerificationRequest::GetValidationContract { id: "vcon_1".into() }, ctx(), rt(T0, &[])).await.unwrap().contract.unwrap();
    assert_eq!(active.status, ValidationContractStatus::Active);
    assert!(active.suspension_reason.is_none());
    assert!(active.revalidated_at.is_some());
    let resolved = engine.verification(
        MemoryVerificationRequest::ListVerificationRevalidations { filter: VerificationRevalidationFilter { contract_id: Some("vcon_1".into()), ..Default::default() } },
        ctx(), rt(T0, &[]),
    ).await.unwrap().revalidations.unwrap();
    assert_eq!(resolved[0].status, VerificationRevalidationStatus::Resolved);
    assert_eq!(resolved[0].resolved_run_id.as_deref(), Some("vrun_2"));

    // Host port failure is persisted as a failed run, never thrown away.
    let failed_port = FakePort::new(Err(DomainErrorInfo { code: DomainErrorCode::HostPortFailed, message: "spawn failed".into(), retryable: true, details: None }));
    let direct = VerificationRunInput { contract_id: None, command: template(), cwd: Some(project_dir.to_string_lossy().to_string()), timeout_ms: None, output_cap: None, task_id: None, outcome_ref: None };
    let failed = engine.verification_run(direct.clone(), ctx(), rt("2026-03-01T00:00:40.000Z", &["vrun_3", "vaud_9"]), None, Some(&failed_port)).await.unwrap();
    assert!(failed.executed);
    assert_eq!(failed.outcome_class, TaskOutcomeClass::Failed);
    assert_eq!(failed.reason.as_deref(), Some("HOST_PORT_FAILED"));
    let failed_run = failed.run.unwrap();
    assert_eq!(failed_run.error_code.as_deref(), Some("HOST_PORT_FAILED"));
    assert!(failed_run.passed.is_none());
    assert_eq!(failed_run.scope, project_scope());

    let timeout_port = FakePort::new(Err(DomainErrorInfo { code: DomainErrorCode::DeadlineExceeded, message: "timed out".into(), retryable: true, details: None }));
    let timed_out = engine.verification_run(direct.clone(), ctx(), rt("2026-03-01T00:00:50.000Z", &["vrun_4", "vaud_10"]), None, Some(&timeout_port)).await.unwrap();
    assert_eq!(timed_out.outcome_class, TaskOutcomeClass::Timeout);

    // A pass without fingerprint/commit stays completed_unverified even with a pass_supports_claim contract.
    let unbound_port = FakePort::new(Ok(host_pass(None, None)));
    let unbound = engine.verification_run(run_input.clone(), ctx(), rt("2026-03-01T00:01:00.000Z", &["vrun_5", "vaud_11"]), None, Some(&unbound_port)).await.unwrap();
    assert_eq!(unbound.outcome_class, TaskOutcomeClass::CompletedUnverified);
    assert_eq!(unbound.run.unwrap().workspace_fingerprint, None);

    // Without a host port the path is explicitly disabled and the run is recorded unverified.
    let disabled = engine.verification_run(direct.clone(), ctx(), rt("2026-03-01T00:01:10.000Z", &["vrun_6", "vaud_12"]), None, None::<&FakePort>).await.unwrap();
    assert!(!disabled.executed);
    assert!(!disabled.verification_path_enabled);
    assert_eq!(disabled.reason.as_deref(), Some("verification_path_disabled"));
    assert_eq!(disabled.outcome_class, TaskOutcomeClass::CompletedUnverified);
    assert_eq!(disabled.run.unwrap().error_code.as_deref(), Some("verification_path_disabled"));

    // Direct runs require the cwd inside a registered root, and a contract's command must match.
    let outside_dir = dir.join("outside");
    std::fs::create_dir_all(&outside_dir).unwrap();
    let outside_run = VerificationRunInput { cwd: Some(outside_dir.to_string_lossy().to_string()), ..direct.clone() };
    let out_of_scope = engine.verification_run(outside_run, ctx(), rt(T0, &[]), None, None::<&FakePort>).await.unwrap_err();
    assert_eq!(out_of_scope.code, DomainErrorCode::Forbidden);
    let mismatched = VerificationRunInput { command: HostVerificationCommandTemplate { command_id: "other".into(), ..template() }, ..run_input.clone() };
    let mismatch = engine.verification_run(mismatched, ctx(), rt(T0, &[]), None, None::<&FakePort>).await.unwrap_err();
    assert_eq!(mismatch.code, DomainErrorCode::MemoryInvalidInput);

    let audit = engine.verification(
        MemoryVerificationRequest::ListVerificationAudit { filter: VerificationAuditFilter { contract_id: Some("vcon_1".into()), limit: Some(200), ..Default::default() } },
        ctx(), rt(T0, &[]),
    ).await.unwrap().audit.unwrap();
    let kinds: Vec<&str> = audit.iter().map(|entry| entry.kind.as_str()).collect();
    for expected in ["validation_contract_registered", "verification_run_recorded", "verification_run_invalidated", "validation_contract_suspended", "verification_revalidation_queued", "validation_contract_revalidated"] {
        assert!(kinds.contains(&expected), "audit contains {expected}");
    }
    let runs = engine.verification(
        MemoryVerificationRequest::ListVerificationRuns { filter: VerificationRunFilter { contract_id: Some("vcon_1".into()), ..Default::default() } },
        ctx(), rt(T0, &[]),
    ).await.unwrap().runs.unwrap();
    assert!(runs.iter().any(|run| run.id == "vrun_1" && run.invalidated));
    assert!(runs.iter().any(|run| run.id == "vrun_2" && !run.invalidated));
}