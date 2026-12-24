use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use dsh_copilot_contracts::background::{
    MemoryBackgroundJobKind, MemoryBackgroundJobStatus, MemoryBackgroundRequest, MemoryBackgroundRunRequest,
};
use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{
    MemoryEnvelopeBlockInput, MemoryEnvelopeInput, MemoryGovernRequest, MemoryIngestRequest, MemoryKind,
    MemoryMaintainAction, MemoryMaintainRequest, MemoryPolicyRequest, MemoryRememberRequest, MemoryStatus, RememberInput,
};
use dsh_copilot_contracts::memory_derived::{
    MemoryDerivedRequest, MemoryDerivedResult, MemoryReflectRequest, MemoryReflectionOutcome, MemoryReflectionStatus,
};
use dsh_copilot_contracts::ports::{
    EmbedRequest, EmbedResult, MemoryExtractionRequest, MemoryExtractionResult, MemoryModels,
    MemorySynthesisRequest, MemorySynthesisResult, RerankRequest, RerankResult,
};
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};

fn tmp(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-bgjobs-{label}-{}-{nonce}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}
fn actor() -> Actor {
    Actor {
        principal: Principal { id: "owner".into(), kind: PrincipalKind::Owner },
        scopes: vec![
            ScopeRef { kind: ScopeKind::User, id: "owner".into() },
            ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() },
        ],
        is_subagent: false, agent_id: None, cwd: None, roles: vec!["owner".into()],
    }
}
fn ctx(request_id: &str) -> CallCtx {
    CallCtx { actor: actor(), purpose: CallPurpose::Tool, request_id: request_id.into(), deadline: None, signal: None }
}
fn rt(now: &str, ids: &[&str]) -> CallRuntime {
    CallRuntime { now: Some(now.into()), ids: Some(ids.iter().map(|id| id.to_string()).collect()), ..Default::default() }
}
fn project() -> ScopeRef { ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() } }
async fn open(label: &str) -> (PathBuf, PathBuf, MemoryEngine) {
    let dir = tmp(label);
    let path = dir.join("memory.sqlite");
    let engine = MemoryEngine::open(&path, OpenOptions { busy_timeout_ms: Some(500), readers: Some(2), ..Default::default() }).await.unwrap();
    (dir, path, engine)
}
fn envelope(source_id: &str, block: &str) -> MemoryIngestRequest {
    MemoryIngestRequest::Envelope { envelope: MemoryEnvelopeInput {
        source_kind: "session_log".into(), source_id: source_id.into(),
        source_locator: format!("session://sess-alpha/events/{source_id}"), source_hash: None,
        recorded_at: Some("2026-12-24T10:00:01.000Z".into()), occurred_at: Some("2026-12-24T10:00:00.000Z".into()),
        sensitivity: None, source_trust: Some("user_direct".into()), scope: Some(project()),
        blocks: vec![MemoryEnvelopeBlockInput { ordinal: 0, content: block.into(), locator: Some("message:0".into()), occurred_at: None, media_ref: None }],
    } }
}
async fn remember_active(engine: &MemoryEngine, content: &str, evidence_id: &str, record_id: &str) {
    let auxiliary = format!("ev_aux_{record_id}");
    let remembered = engine.remember(
        MemoryRememberRequest::Candidate { input: RememberInput {
            content: content.into(), kind: MemoryKind::Fact, scope: project(),
            evidence_refs: Some(vec![evidence_id.into()]), predicate: None, confidence: Some(0.9),
        } },
        ctx("remember"), rt("2026-12-24T10:00:03.000Z", &[&auxiliary, record_id]),
    ).await.unwrap();
    assert_eq!(remembered.record.unwrap().id, record_id);
    let confirmed = engine.govern(
        MemoryGovernRequest::Confirm { id: record_id.to_string(), reason: "confirmed in background jobs test".into(), expected_rev: Some(1) },
        ctx("confirm"), rt("2026-12-24T10:00:04.000Z", &[]),
    ).await.unwrap();
    assert_eq!(confirmed.record.unwrap().status, MemoryStatus::Active);
}
async fn active_count(engine: &MemoryEngine) -> usize {
    engine.govern(MemoryGovernRequest::Review { scopes: None, statuses: Some(vec![MemoryStatus::Active]), limit: None }, ctx("review-active"), rt("2026-12-24T10:00:05.000Z", &[])).await.unwrap().records.unwrap_or_default().len()
}
async fn list_jobs(engine: &MemoryEngine) -> Vec<dsh_copilot_contracts::background::MemoryBackgroundJob> {
    engine.background_with_token(MemoryBackgroundRequest::List { statuses: None, kind: None, limit: Some(200) }, ctx("list-jobs"), rt("2026-12-24T10:00:05.000Z", &[]), None).await.unwrap().jobs.unwrap_or_default()
}
async fn claim(engine: &MemoryEngine, worker: &str, kind: MemoryBackgroundJobKind, now: &str) -> dsh_copilot_contracts::background::MemoryBackgroundJob {
    let mut claimed = engine.background_with_token(
        MemoryBackgroundRequest::Claim { worker_id: worker.into(), lease_ms: 60_000, kinds: Some(vec![kind]), limit: Some(1) },
        ctx("claim"), rt(now, &[]), None,
    ).await.unwrap().jobs.unwrap_or_default();
    claimed.pop().expect("a due job should be claimable")
}
fn run_request(job: &dsh_copilot_contracts::background::MemoryBackgroundJob, worker: &str) -> MemoryBackgroundRunRequest {
    MemoryBackgroundRunRequest {
        job_id: job.id.clone(),
        worker_id: worker.into(),
        lease_token: job.lease_token.clone().expect("claimed job has a lease token"),
    }
}
#[derive(Clone)]
enum SynthBehavior { Success(String), Fail, Invalid(String) }

struct FakeModels {
    requests: Mutex<Vec<MemorySynthesisRequest>>,
    behavior: Mutex<SynthBehavior>,
}
impl FakeModels {
    fn success(text: &str) -> Self { Self { requests: Mutex::new(Vec::new()), behavior: Mutex::new(SynthBehavior::Success(text.into())) } }
    fn set(&self, behavior: SynthBehavior) { *self.behavior.lock().unwrap() = behavior; }
}
impl MemoryModels for FakeModels {
    async fn extract_candidates(&self, _request: MemoryExtractionRequest, _ctx: CallCtx) -> Result<MemoryExtractionResult, DomainErrorInfo> { unreachable!("background synthesis tests do not extract") }
    async fn embed(&self, _request: EmbedRequest, _ctx: CallCtx) -> Result<EmbedResult, DomainErrorInfo> { unreachable!("background synthesis tests do not embed") }
    async fn rerank(&self, _request: RerankRequest, _ctx: CallCtx) -> Result<RerankResult, DomainErrorInfo> { unreachable!("background synthesis tests do not rerank") }
    async fn synthesize(&self, request: MemorySynthesisRequest, _ctx: CallCtx) -> Result<MemorySynthesisResult, DomainErrorInfo> {
        self.requests.lock().unwrap().push(request);
        let behavior = self.behavior.lock().unwrap().clone();
        match behavior {
            SynthBehavior::Success(text) => Ok(MemorySynthesisResult {
                text, model: Some("fake-model".into()), provider: Some("fake-provider".into()),
                input_tokens: Some(12), output_tokens: Some(8), total_tokens: Some(20),
            }),
            SynthBehavior::Fail => Err(DomainErrorInfo { code: DomainErrorCode::HostPortFailed, message: "model unavailable".into(), retryable: true, details: None }),
            SynthBehavior::Invalid(text) => Ok(MemorySynthesisResult { text, model: None, provider: None, input_tokens: None, output_tokens: None, total_tokens: None }),
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn leased_consolidate_and_reflect_jobs_complete_as_derived_outputs_without_auto_confirm() {
    let (dir, _path, engine) = open("leased").await;
    let ingested = engine.ingest(envelope("sess-bg:turn:1", "Deployment uses Rust domain cores on Friday."), ctx("ingest"), rt("2026-12-24T10:00:00.000Z", &["env_bg", "ev_bg"])).await.unwrap();
    let envelope_id = ingested.envelope_id.clone().unwrap();
    remember_active(&engine, "Deployment uses Rust domain cores on Friday.", &ingested.evidence_ids[0], "mem_bg_1").await;
    let active_before = active_count(&engine).await;
    assert_eq!(active_before, 1);

    let jobs = list_jobs(&engine).await;
    for kind in [MemoryBackgroundJobKind::Capture, MemoryBackgroundJobKind::Consolidate, MemoryBackgroundJobKind::Reflect] {
        assert!(jobs.iter().any(|job| job.kind == kind && job.status == MemoryBackgroundJobStatus::Pending), "{kind:?} intent must be pending");
    }

    let now = "2026-12-24T10:01:00.000Z";
    let consolidate_job = claim(&engine, "worker-a", MemoryBackgroundJobKind::Consolidate, now).await;
    let request = run_request(&consolidate_job, "worker-a");
    // A forged or foreign lease cannot execute the domain use case.
    let forged = MemoryBackgroundRunRequest { lease_token: "forged".into(), ..request.clone() };
    assert_eq!(engine.consolidate_background_local(forged, ctx("forged"), rt(now, &[]), None).await.unwrap_err().code, DomainErrorCode::Conflict);
    let wrong_kind = MemoryBackgroundRunRequest { job_id: consolidate_job.id.clone(), worker_id: "worker-a".into(), lease_token: request.lease_token.clone() };
    assert_eq!(engine.reflect_background_local(wrong_kind, ctx("wrong-kind"), rt(now, &[]), None).await.unwrap_err().code, DomainErrorCode::MemoryInvalidInput);

    let consolidated = engine.consolidate_background_local(request.clone(), ctx("consolidate"), rt(now, &[]), None).await.unwrap();
    assert!(consolidated.ok);
    assert_eq!(consolidated.envelope_id, envelope_id);
    assert!(consolidated.derived && !consolidated.evidence && !consolidated.active);
    assert!(consolidated.created);
    let artifact_id = consolidated.artifact_id.clone().expect("a consolidation artifact is persisted");
    assert!(consolidated.summary.contains("mem_bg_1"));
    assert_eq!(consolidated.llm_calls, 0);
    assert_eq!(consolidated.status, "fresh");
    assert!(consolidated.degraded.iter().any(|reason| reason == "llm-runtime-unavailable"));
    assert!(consolidated.citations.iter().any(|citation| citation.memory_id == "mem_bg_1"));

    // Replaying the same leased job is idempotent: same artifact, no duplicate row.
    let replay = engine.consolidate_background_local(request.clone(), ctx("consolidate-replay"), rt(now, &[]), None).await.unwrap();
    assert!(!replay.created);
    assert_eq!(replay.artifact_id.as_deref(), Some(artifact_id.as_str()));

    let completed = engine.background_with_token(
        MemoryBackgroundRequest::Complete { id: consolidate_job.id.clone(), worker_id: "worker-a".into(), lease_token: request.lease_token.clone(), result: serde_json::to_value(&consolidated).unwrap() },
        ctx("complete-consolidate"), rt(now, &[]), None,
    ).await.unwrap().job.unwrap();
    assert_eq!(completed.status, MemoryBackgroundJobStatus::Completed);

    let reflect_job = claim(&engine, "worker-a", MemoryBackgroundJobKind::Reflect, now).await;
    let reflect_request = run_request(&reflect_job, "worker-a");
    let reflected = engine.reflect_background_local(reflect_request.clone(), ctx("reflect"), rt(now, &[]), None).await.unwrap();
    assert_eq!(reflected.status, MemoryReflectionStatus::Completed);
    assert_eq!(reflected.mode, "background");
    assert_eq!(reflected.trigger, "background");
    assert!(reflected.derived && !reflected.evidence && !reflected.active);
    assert!(reflected.citations.iter().any(|citation| citation.memory_id == "mem_bg_1"));
    assert!(reflected.synthesis.contains("mem_bg_1"));
    assert_eq!(reflected.budget_used.llm_calls, 0);
    assert_eq!(reflected.budget_used.outcome, MemoryReflectionOutcome::Skipped);
    assert!(reflected.degraded.iter().any(|reason| reason == "llm-runtime-unavailable"));
    assert_eq!(reflected.budget_used.used_chars as usize, reflected.synthesis.chars().count());
    let episode_id = reflected.episode_id.clone();
    assert!(episode_id.starts_with("reflect_"));

    let reflected_replay = engine.reflect_background_local(reflect_request.clone(), ctx("reflect-replay"), rt(now, &[]), None).await.unwrap();
    assert_eq!(reflected_replay.episode_id, episode_id);
    // Read the persisted background episode back through the public derived API: its background
    // trigger reference is the job id under which the Rust pass stored it.
    let episode_view = engine.derived(
        MemoryDerivedRequest::Reflect { input: MemoryReflectRequest {
            query: "Deployment uses Rust domain cores on Friday.".into(), scope: Some(project()),
            types: None, budget: None, limit: None, trigger_ref: Some(format!("background:{}", reflect_job.id)),
        } },
        ctx("reflect-read-background"), rt(now, &[]),
    ).await.unwrap();
    let MemoryDerivedResult::Reflect { result: episode } = episode_view else { panic!("expected a reflection result") };
    assert_eq!(episode.episode_id, episode_id, "the background episode is stored and replayable");
    assert_eq!((episode.mode.as_str(), episode.trigger.as_str()), ("background", "background"));
    assert_eq!(episode.status, MemoryReflectionStatus::Completed);

    engine.background_with_token(
        MemoryBackgroundRequest::Complete { id: reflect_job.id.clone(), worker_id: "worker-a".into(), lease_token: reflect_request.lease_token.clone(), result: serde_json::to_value(&reflected).unwrap() },
        ctx("complete-reflect"), rt(now, &[]), None,
    ).await.unwrap();

    // Neither the consolidation artifact nor the reflection episode ever confirms or creates active memory.
    assert_eq!(active_count(&engine).await, 1, "background derived jobs must never auto-confirm memory");
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn model_synthesis_is_bounded_validated_and_failures_retry_without_partial_artifacts() {
    let (dir, _path, engine) = open("synthesis").await;
    let ingested = engine.ingest(envelope("sess-synth:turn:1", "Release windows are reviewed every Friday."), ctx("ingest"), rt("2026-12-24T10:00:00.000Z", &["env_synth", "ev_synth"])).await.unwrap();
    remember_active(&engine, "Release windows are reviewed every Friday.", &ingested.evidence_ids[0], "mem_synth_1").await;
    let active_before = active_count(&engine).await;

    let models = FakeModels::success("Consolidated: weekly Friday release review, derived from mem_synth_1@mem_synth_1.");
    let now = "2026-12-24T10:01:00.000Z";
    let consolidate_job = claim(&engine, "worker-a", MemoryBackgroundJobKind::Consolidate, now).await;
    let request = run_request(&consolidate_job, "worker-a");
    let consolidated = engine.consolidate_background_with_models(request.clone(), ctx("consolidate-model"), rt(now, &[]), None, &models).await.unwrap();
    assert_eq!(consolidated.summary, "Consolidated: weekly Friday release review, derived from mem_synth_1@mem_synth_1.");
    assert_eq!(consolidated.llm_calls, 1);
    assert_eq!(consolidated.model.as_deref(), Some("fake-model"));
    assert_eq!(consolidated.provider.as_deref(), Some("fake-provider"));
    assert_eq!(consolidated.input_tokens, Some(12));
    assert_eq!(consolidated.output_tokens, Some(8));
    assert_eq!(consolidated.total_tokens, Some(20));
    assert!(!consolidated.degraded.iter().any(|reason| reason == "llm-runtime-unavailable"));
    assert!(consolidated.created);
    {
        let requests = models.requests.lock().unwrap();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].operation, "consolidate");
        assert!(requests[0].source_text.contains("mem_synth_1"));
        assert!(requests[0].citations.iter().any(|citation| citation == "mem_synth_1@mem_synth_1"));
        assert_eq!(requests[0].scopes, vec![project()]);
        assert!(requests[0].max_chars > 0 && requests[0].max_chars <= 1200);
    }
    // Replaying the same lease through the public pass returns the stored summary and metadata
    // instead of creating another artifact; this replaces the old private-table read.
    let model_replay = engine.consolidate_background_local(request.clone(), ctx("consolidate-model-replay"), rt(now, &[]), None).await.unwrap();
    assert!(!model_replay.created, "the model-backed artifact is stored and replayed idempotently");
    assert_eq!(model_replay.artifact_id, consolidated.artifact_id);
    assert_eq!(model_replay.summary, consolidated.summary);
    assert_eq!(model_replay.model.as_deref(), Some("fake-model"));
    assert_eq!(model_replay.llm_calls, 1);
    engine.background_with_token(
        MemoryBackgroundRequest::Complete { id: consolidate_job.id.clone(), worker_id: "worker-a".into(), lease_token: request.lease_token.clone(), result: serde_json::to_value(&consolidated).unwrap() },
        ctx("complete-model"), rt(now, &[]), None,
    ).await.unwrap();

    let reflect_job = claim(&engine, "worker-a", MemoryBackgroundJobKind::Reflect, now).await;
    let reflect_request = run_request(&reflect_job, "worker-a");
    let reflected = engine.reflect_background_with_models(reflect_request.clone(), ctx("reflect-model"), rt(now, &[]), None, &models).await.unwrap();
    assert_eq!(reflected.synthesis, "Consolidated: weekly Friday release review, derived from mem_synth_1@mem_synth_1.");
    assert_eq!(reflected.budget_used.llm_calls, 1);
    assert_eq!(reflected.budget_used.input_tokens, Some(12));
    assert_eq!(reflected.budget_used.output_tokens, Some(8));
    assert_eq!(reflected.budget_used.total_tokens, Some(20));
    assert_eq!(reflected.budget_used.outcome, MemoryReflectionOutcome::Success);
    assert!(!reflected.degraded.iter().any(|reason| reason == "llm-runtime-unavailable"));
    assert_eq!(models.requests.lock().unwrap()[1].operation, "reflect");
    engine.background_with_token(
        MemoryBackgroundRequest::Complete { id: reflect_job.id.clone(), worker_id: "worker-a".into(), lease_token: reflect_request.lease_token.clone(), result: serde_json::to_value(&reflected).unwrap() },
        ctx("complete-reflect-model"), rt(now, &[]), None,
    ).await.unwrap();
    assert_eq!(active_count(&engine).await, active_before, "model synthesis never auto-confirms memory");

    // Model failure: no artifact row is written, the job records a retryable error and converges on retry.
    let manual = engine.background_with_token(
        MemoryBackgroundRequest::Enqueue {
            idempotency_key: "consolidate:manual-failure".into(), kind: MemoryBackgroundJobKind::Consolidate,
            payload: serde_json::json!({ "envelopeId": ingested.envelope_id.clone().unwrap() }), max_attempts: Some(2), available_at: None,
        },
        ctx("enqueue-failure"), rt(now, &["job_manual_failure"]), None,
    ).await.unwrap().job.unwrap();
    let failing_job = claim(&engine, "worker-a", MemoryBackgroundJobKind::Consolidate, now).await;
    assert_eq!(failing_job.id, manual.id);
    let failure_request = run_request(&failing_job, "worker-a");
    models.set(SynthBehavior::Fail);
    let failed = engine.consolidate_background_with_models(failure_request.clone(), ctx("consolidate-fail"), rt(now, &[]), None, &models).await.unwrap_err();
    assert_eq!(failed.code, DomainErrorCode::HostPortFailed);
    assert!(failed.retryable);
    // A failed model call leaves no reusable artifact: the later retry below must create one.
    let retried = engine.background_with_token(
        MemoryBackgroundRequest::Fail { id: failing_job.id.clone(), worker_id: "worker-a".into(), lease_token: failure_request.lease_token.clone(), error_code: "HOST_PORT_FAILED".into(), error_message: Some("model unavailable".into()), retryable: Some(true), retry_after_ms: None },
        ctx("fail-model"), rt(now, &[]), None,
    ).await.unwrap().job.unwrap();
    assert_eq!(retried.status, MemoryBackgroundJobStatus::Pending);
    assert_eq!(retried.last_error_code.as_deref(), Some("HOST_PORT_FAILED"));
    let too_early = engine.background_with_token(MemoryBackgroundRequest::Claim { worker_id: "worker-a".into(), lease_ms: 60_000, kinds: Some(vec![MemoryBackgroundJobKind::Consolidate]), limit: Some(1) }, ctx("claim-early"), rt(now, &[]), None).await.unwrap();
    assert!(too_early.jobs.unwrap_or_default().is_empty(), "retry backoff is owned by the Rust queue");
    let later = "2026-12-24T10:01:05.000Z";
    let retry_job = claim(&engine, "worker-b", MemoryBackgroundJobKind::Consolidate, later).await;
    assert_eq!(retry_job.id, failing_job.id);
    assert_eq!(retry_job.attempts, 2);
    models.set(SynthBehavior::Success("Retried consolidated summary.".into()));
    let retry_request = run_request(&retry_job, "worker-b");
    let recovered = engine.consolidate_background_with_models(retry_request.clone(), ctx("consolidate-retry"), rt(later, &[]), None, &models).await.unwrap();
    assert_eq!(recovered.summary, "Retried consolidated summary.");
    assert!(recovered.created, "the retry creates an artifact; the failed call left none to replay");
    engine.background_with_token(
        MemoryBackgroundRequest::Complete { id: retry_job.id.clone(), worker_id: "worker-b".into(), lease_token: retry_request.lease_token.clone(), result: serde_json::to_value(&recovered).unwrap() },
        ctx("complete-retry"), rt(later, &[]), None,
    ).await.unwrap();

    // Invalid output (verbatim excerpt copy) is rejected with a retryable error and no partial write.
    let manual2 = engine.background_with_token(
        MemoryBackgroundRequest::Enqueue {
            idempotency_key: "consolidate:manual-invalid".into(), kind: MemoryBackgroundJobKind::Consolidate,
            payload: serde_json::json!({ "envelopeId": ingested.envelope_id.clone().unwrap() }), max_attempts: Some(1), available_at: None,
        },
        ctx("enqueue-invalid"), rt(later, &["job_manual_invalid"]), None,
    ).await.unwrap().job.unwrap();
    let invalid_job = claim(&engine, "worker-a", MemoryBackgroundJobKind::Consolidate, later).await;
    assert_eq!(invalid_job.id, manual2.id);
    let invalid_request = run_request(&invalid_job, "worker-a");
    models.set(SynthBehavior::Invalid("Release windows are reviewed every Friday.".into()));
    let invalid = engine.consolidate_background_with_models(invalid_request.clone(), ctx("consolidate-invalid"), rt(later, &[]), None, &models).await.unwrap_err();
    assert_eq!(invalid.code, DomainErrorCode::HostPortFailed);
    assert!(invalid.retryable);
    // Rejected verbatim output left no reusable artifact: a valid synthesis on the same lease creates
    // a new artifact with the new summary rather than replaying the rejected text.
    models.set(SynthBehavior::Success("Recovered summary after rejected synthesis.".into()));
    let after_invalid = engine.consolidate_background_with_models(invalid_request.clone(), ctx("consolidate-after-invalid"), rt(later, &[]), None, &models).await.unwrap();
    assert!(after_invalid.created, "rejected synthesis text must not be persisted");
    assert_eq!(after_invalid.summary, "Recovered summary after rejected synthesis.");
    let exhausted = engine.background_with_token(
        MemoryBackgroundRequest::Fail { id: invalid_job.id.clone(), worker_id: "worker-a".into(), lease_token: invalid_request.lease_token.clone(), error_code: "HOST_PORT_FAILED".into(), error_message: Some("memory synthesis output was rejected".into()), retryable: Some(true), retry_after_ms: None },
        ctx("fail-invalid"), rt(later, &[]), None,
    ).await.unwrap().job.unwrap();
    assert_eq!(exhausted.status, MemoryBackgroundJobStatus::Failed);
    assert_eq!(exhausted.last_error_code.as_deref(), Some("HOST_PORT_FAILED"));
    assert_eq!(active_count(&engine).await, active_before);
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn duplicate_claim_and_lease_expiry_recovery_converge_to_one_artifact() {
    let (dir, _path, engine) = open("reclaim").await;
    let ingested = engine.ingest(envelope("sess-reclaim:turn:1", "Kestrel deployments run on Tuesdays."), ctx("ingest"), rt("2026-12-24T10:00:00.000Z", &["env_reclaim", "ev_reclaim"])).await.unwrap();
    remember_active(&engine, "Kestrel deployments run on Tuesdays.", &ingested.evidence_ids[0], "mem_reclaim_1").await;
    // Remove the production consolidate intent so only the manual job under test is claimable.
    let production = list_jobs(&engine).await.into_iter().find(|job| job.kind == MemoryBackgroundJobKind::Consolidate && job.status == MemoryBackgroundJobStatus::Pending).expect("production consolidate intent");
    engine.background_with_token(MemoryBackgroundRequest::Cancel { id: production.id, reason: Some("test setup".into()) }, ctx("cancel-production"), rt("2026-12-24T10:00:00.000Z", &[]), None).await.unwrap();
    let payload = serde_json::json!({ "envelopeId": ingested.envelope_id.clone().unwrap() });
    engine.background_with_token(
        MemoryBackgroundRequest::Enqueue { idempotency_key: "consolidate:reclaim".into(), kind: MemoryBackgroundJobKind::Consolidate, payload, max_attempts: Some(3), available_at: None },
        ctx("enqueue"), rt("2026-12-24T10:00:00.000Z", &["job_reclaim"]), None,
    ).await.unwrap();
    let now = "2026-12-24T10:01:00.000Z";
    let first = claim(&engine, "worker-a", MemoryBackgroundJobKind::Consolidate, now).await;
    let duplicate = engine.background_with_token(MemoryBackgroundRequest::Claim { worker_id: "worker-b".into(), lease_ms: 60_000, kinds: Some(vec![MemoryBackgroundJobKind::Consolidate]), limit: Some(1) }, ctx("claim-dup"), rt(now, &[]), None).await.unwrap();
    assert!(duplicate.jobs.unwrap_or_default().is_empty(), "a leased job is never offered twice");
    let first_request = run_request(&first, "worker-a");
    let first_result = engine.consolidate_background_local(first_request.clone(), ctx("run-first"), rt(now, &[]), None).await.unwrap();
    assert!(first_result.created);
    let artifact_id = first_result.artifact_id.unwrap();

    // The worker disappears; the lease expires and Recover requeues the same job with backoff.
    let expired_now = "2026-12-24T10:02:30.000Z";
    let recovered = engine.background_with_token(MemoryBackgroundRequest::Recover, ctx("recover"), rt(expired_now, &[]), None).await.unwrap();
    assert_eq!(recovered.recovered, Some(1));
    let after = engine.background_with_token(MemoryBackgroundRequest::Get { id: first.id.clone() }, ctx("get-recovered"), rt(expired_now, &[]), None).await.unwrap().job.unwrap();
    assert_eq!(after.status, MemoryBackgroundJobStatus::Pending);
    assert_eq!(after.last_error_code.as_deref(), Some("lease-expired"));
    let stale = engine.consolidate_background_local(first_request, ctx("stale-lease"), rt(expired_now, &[]), None).await.unwrap_err();
    assert_eq!(stale.code, DomainErrorCode::Conflict, "the expired lease cannot execute again");

    let later = "2026-12-24T10:03:30.000Z";
    let second = claim(&engine, "worker-b", MemoryBackgroundJobKind::Consolidate, later).await;
    assert_eq!(second.id, first.id);
    assert_eq!(second.attempts, 2);
    let second_request = run_request(&second, "worker-b");
    let second_result = engine.consolidate_background_local(second_request.clone(), ctx("run-second"), rt(later, &[]), None).await.unwrap();
    assert!(!second_result.created, "re-execution after lease recovery must not duplicate the artifact");
    assert_eq!(second_result.artifact_id.as_deref(), Some(artifact_id.as_str()));
    engine.background_with_token(
        MemoryBackgroundRequest::Complete { id: second.id.clone(), worker_id: "worker-b".into(), lease_token: second_request.lease_token.clone(), result: serde_json::to_value(&second_result).unwrap() },
        ctx("complete-reclaim"), rt(later, &[]), None,
    ).await.unwrap();
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn background_retention_caps_pending_derived_jobs_prunes_terminal_rows_and_protects_capture() {
    let (dir, _path, engine) = open("retention").await;
    let ingested = engine.ingest(envelope("sess-ret:turn:1", "Retention test envelope."), ctx("ingest"), rt("2026-12-24T10:00:00.000Z", &["env_ret", "ev_ret"])).await.unwrap();
    let _ = ingested;
    // Add many pending derived intents beyond the Rust-owned per-kind cap.
    for index in 0..40u32 {
        let id = format!("job_cons_{index}");
        engine.background_with_token(
            MemoryBackgroundRequest::Enqueue {
                idempotency_key: format!("consolidate:ret:{index}"), kind: MemoryBackgroundJobKind::Consolidate,
                payload: serde_json::json!({ "scope": "all" }), max_attempts: None, available_at: None,
            },
            ctx("enqueue-many"), rt("2026-12-24T10:00:00.000Z", &[&id]), None,
        ).await.unwrap();
    }
    for index in 0..3u32 {
        let id = format!("job_cap_{index}");
        engine.background_with_token(
            MemoryBackgroundRequest::Enqueue { idempotency_key: format!("capture:ret:{index}"), kind: MemoryBackgroundJobKind::Capture, payload: serde_json::json!({ "sessionId": format!("s{index}") }), max_attempts: None, available_at: None },
            ctx("enqueue-capture"), rt("2026-12-24T10:00:00.000Z", &[&id]), None,
        ).await.unwrap();
    }

    let retained = engine.maintain(
        MemoryMaintainRequest { action: MemoryMaintainAction::BackgroundRetention, compact: None },
        ctx("maintain-background"), rt("2026-12-24T10:05:00.000Z", &[]),
    ).await.unwrap();
    assert!(retained.ok);
    assert_eq!(retained.action, MemoryMaintainAction::BackgroundRetention);
    let summary = retained.background.expect("background retention summary is reported");
    assert_eq!(summary.max_pending_per_kind, 32);
    assert_eq!(summary.terminal_ttl_days, 7);
    assert_eq!(summary.excess_pending_cancelled, 9, "40 manually enqueued + 1 production consolidate jobs exceed the cap of 32");
    assert_eq!(summary.capture_pending_remaining, 4, "production capture plus three manual capture jobs stay pending");
    assert!(summary.pending_remaining >= 32);

    let listed = engine.background_with_token(MemoryBackgroundRequest::List { statuses: Some(vec![MemoryBackgroundJobStatus::Cancelled]), kind: Some(MemoryBackgroundJobKind::Consolidate), limit: Some(200) }, ctx("list-cancelled"), rt("2026-12-24T10:05:00.000Z", &[]), None).await.unwrap().jobs.unwrap_or_default();
    assert_eq!(listed.len(), 9);
    assert!(listed.iter().all(|job| job.last_error_code.as_deref() == Some("retention-cap-exceeded")));
    let pending_capture = engine.background_with_token(MemoryBackgroundRequest::List { statuses: Some(vec![MemoryBackgroundJobStatus::Pending]), kind: Some(MemoryBackgroundJobKind::Capture), limit: Some(200) }, ctx("list-capture"), rt("2026-12-24T10:05:00.000Z", &[]), None).await.unwrap().jobs.unwrap_or_default();
    assert_eq!(pending_capture.len(), 4, "pending capture work is protected from the derived-job cap");
    let pending_consolidate = engine.background_with_token(MemoryBackgroundRequest::List { statuses: Some(vec![MemoryBackgroundJobStatus::Pending]), kind: Some(MemoryBackgroundJobKind::Consolidate), limit: Some(200) }, ctx("list-consolidate"), rt("2026-12-24T10:05:00.000Z", &[]), None).await.unwrap().jobs.unwrap_or_default();
    assert_eq!(pending_consolidate.len(), 32);

    // Terminal rows survive until the TTL, then the sweep removes them (they are not governance audit rows).
    let after_ttl = "2026-12-25T10:05:00.000Z";
    let early = engine.maintain(MemoryMaintainRequest { action: MemoryMaintainAction::BackgroundRetention, compact: None }, ctx("maintain-early"), rt(after_ttl, &[])).await.unwrap();
    assert_eq!(early.background.unwrap().expired_terminal_removed, 0, "cancelled jobs remain observable until the terminal TTL");
    let later = "2026-12-31T11:00:00.000Z";
    let swept = engine.maintain(MemoryMaintainRequest { action: MemoryMaintainAction::BackgroundRetention, compact: None }, ctx("maintain-late"), rt(later, &[])).await.unwrap();
    let swept = swept.background.unwrap();
    assert!(swept.expired_terminal_removed >= 9, "terminal rows older than 7 days are pruned");
    let remaining_cancelled = engine.background_with_token(MemoryBackgroundRequest::List { statuses: Some(vec![MemoryBackgroundJobStatus::Cancelled]), kind: None, limit: Some(200) }, ctx("list-after-ttl"), rt(later, &[]), None).await.unwrap().jobs.unwrap_or_default();
    assert!(remaining_cancelled.is_empty());
    // The active ledger is untouched by operational queue cleanup: the original envelope is still
    // readable through the public governance projection.
    let retained_envelope = engine.govern(
        MemoryGovernRequest::GetEnvelope { id: "env_ret".into() }, ctx("get-retained-envelope"), rt(later, &[]),
    ).await.unwrap();
    assert_eq!(
        retained_envelope.data.as_ref().and_then(|data| data.pointer("/envelope/id")).and_then(|id| id.as_str()),
        Some("env_ret"),
    );
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn purged_terminal_background_jobs_leave_contentless_queryable_tombstones() {
    let (dir, _path, engine) = open("tombstones").await;
    let t0 = "2026-12-24T10:00:00.000Z";
    for (index, marker) in ["TOP_SECRET_DONE_PAYLOAD", "TOP_SECRET_FAILED_PAYLOAD", "TOP_SECRET_CANCELLED_PAYLOAD"].iter().enumerate() {
        let id = format!("job_tomb_{index}");
        engine.background_with_token(
            MemoryBackgroundRequest::Enqueue {
                idempotency_key: format!("capture:tombstone:{index}"), kind: MemoryBackgroundJobKind::Capture,
                payload: serde_json::json!({ "sessionId": "sess-tomb", "turn": index, "marker": marker }),
                max_attempts: Some(1), available_at: None,
            },
            ctx("enqueue-tombstone"), rt(t0, &[&id]), None,
        ).await.unwrap();
    }
    let completed = claim(&engine, "worker-done", MemoryBackgroundJobKind::Capture, t0).await;
    assert_eq!(completed.id, "job_tomb_0");
    engine.background_with_token(
        MemoryBackgroundRequest::Complete { id: completed.id.clone(), worker_id: "worker-done".into(), lease_token: completed.lease_token.clone().unwrap(), result: serde_json::json!({ "marker": "TOP_SECRET_DONE_RESULT" }) },
        ctx("complete-tombstone"), rt(t0, &[]), None,
    ).await.unwrap();
    let failed = claim(&engine, "worker-fail", MemoryBackgroundJobKind::Capture, t0).await;
    assert_eq!(failed.id, "job_tomb_1");
    engine.background_with_token(
        MemoryBackgroundRequest::Fail { id: failed.id.clone(), worker_id: "worker-fail".into(), lease_token: failed.lease_token.clone().unwrap(), error_code: "HOST_PORT_FAILED".into(), error_message: Some("TOP_SECRET_FAILURE_MESSAGE".into()), retryable: Some(false), retry_after_ms: None },
        ctx("fail-tombstone"), rt(t0, &[]), None,
    ).await.unwrap();
    engine.background_with_token(
        MemoryBackgroundRequest::Cancel { id: "job_tomb_2".into(), reason: Some("TOP_SECRET_CANCEL_REASON".into()) },
        ctx("cancel-tombstone"), rt(t0, &[]), None,
    ).await.unwrap();

    // Before the terminal TTL expires nothing is purged and no tombstone exists.
    let early = engine.maintain(MemoryMaintainRequest { action: MemoryMaintainAction::BackgroundRetention, compact: None }, ctx("tombstone-early"), rt("2026-12-25T10:00:00.000Z", &[])).await.unwrap().background.unwrap();
    assert_eq!(early.expired_terminal_removed, 0);
    assert_eq!(early.tombstones_recorded, 0);
    let none = engine.maintain(MemoryMaintainRequest { action: MemoryMaintainAction::BackgroundTombstones, compact: None }, ctx("tombstone-none"), rt("2026-12-25T10:00:00.000Z", &[])).await.unwrap();
    assert_eq!(none.action, MemoryMaintainAction::BackgroundTombstones);
    let none = none.tombstones.expect("tombstone report is returned");
    assert_eq!(none.total, 0);
    assert!(none.tombstones.is_empty());

    // Past the TTL the queue rows are physically deleted and replaced by content-free tombstones in the same transaction.
    let later = "2026-12-31T11:00:00.000Z";
    let swept = engine.maintain(MemoryMaintainRequest { action: MemoryMaintainAction::BackgroundRetention, compact: None }, ctx("tombstone-sweep"), rt(later, &[])).await.unwrap().background.unwrap();
    assert_eq!(swept.expired_terminal_removed, 3);
    assert_eq!(swept.tombstones_recorded, 3);
    let queued = list_jobs(&engine).await;
    assert!(queued.iter().all(|job| !matches!(job.status, MemoryBackgroundJobStatus::Completed | MemoryBackgroundJobStatus::Failed | MemoryBackgroundJobStatus::Cancelled)), "purged terminal rows are no longer in the queue");
    let report = engine.maintain(MemoryMaintainRequest { action: MemoryMaintainAction::BackgroundTombstones, compact: None }, ctx("tombstone-list"), rt(later, &[])).await.unwrap();
    assert!(report.ok);
    let tombstones = report.tombstones.expect("tombstone report is returned");
    assert_eq!(tombstones.total, 3);
    assert_eq!(tombstones.tombstones.len(), 3);
    let by_id = |id: &str| tombstones.tombstones.iter().find(|entry| entry.job_id == id).expect("tombstone for purged job");
    let done = by_id("job_tomb_0");
    assert_eq!(done.kind, "capture");
    assert_eq!(done.status, "completed");
    assert_eq!(done.created_at, t0);
    assert_eq!(done.purged_at, later);
    assert_eq!(done.purge_reason, "terminal-ttl-expired");
    assert_eq!(done.attempts, 1);
    assert_eq!(done.last_error_code, None);
    let bad = by_id("job_tomb_1");
    assert_eq!(bad.status, "failed");
    assert_eq!(bad.last_error_code.as_deref(), Some("HOST_PORT_FAILED"));
    let cancelled = by_id("job_tomb_2");
    assert_eq!(cancelled.status, "cancelled");
    let serialized = serde_json::to_string(&tombstones).unwrap();
    for secret in ["TOP_SECRET_DONE_PAYLOAD", "TOP_SECRET_DONE_RESULT", "TOP_SECRET_FAILED_PAYLOAD", "TOP_SECRET_FAILURE_MESSAGE", "TOP_SECRET_CANCELLED_PAYLOAD", "TOP_SECRET_CANCEL_REASON", "sess-tomb"] {
        assert!(!serialized.contains(secret), "tombstones are metadata only and must not retain payload/result/error text ({secret})");
    }

    // Re-running retention is idempotent: no duplicate tombstones and no new counts.
    let again = engine.maintain(MemoryMaintainRequest { action: MemoryMaintainAction::BackgroundRetention, compact: None }, ctx("tombstone-again"), rt("2027-01-10T11:00:00.000Z", &[])).await.unwrap().background.unwrap();
    assert_eq!(again.expired_terminal_removed, 0);
    assert_eq!(again.tombstones_recorded, 0);
    let still = engine.maintain(MemoryMaintainRequest { action: MemoryMaintainAction::BackgroundTombstones, compact: None }, ctx("tombstone-still"), rt("2027-01-10T11:00:00.000Z", &[])).await.unwrap().tombstones.unwrap();
    assert_eq!(still.total, 3);
    assert_eq!(still.tombstones.len(), 3);
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

async fn set_learning_pause(engine: &MemoryEngine, paused: bool, id: &str) {
    engine.policy(
        MemoryPolicyRequest::ControlApply { kind: "learning".into(), paused, scope: None, ttl_ms: None },
        ctx("learning-control"), rt("2026-12-24T10:01:01.000Z", &[id]),
    ).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn learning_pause_is_rechecked_at_consolidate_and_reflect_commit() {
    let (dir, _path, engine) = open("pause-commit").await;
    let ingested = engine.ingest(envelope("sess-pause:turn:1", "Deployment uses Rust domain cores on Friday."), ctx("ingest"), rt("2026-12-24T10:00:00.000Z", &["env_pause", "ev_pause"])).await.unwrap();
    remember_active(&engine, "Deployment uses Rust domain cores on Friday.", &ingested.evidence_ids[0], "mem_pause_1").await;
    let now = "2026-12-24T10:01:00.000Z";

    // The consolidate job is leased BEFORE learning is paused; the commit boundary must still refuse.
    let consolidate_job = claim(&engine, "worker-a", MemoryBackgroundJobKind::Consolidate, now).await;
    let request = run_request(&consolidate_job, "worker-a");
    set_learning_pause(&engine, true, "mctl_pause_consolidate").await;
    let blocked = engine.consolidate_background_local(request.clone(), ctx("consolidate-paused"), rt(now, &[]), None).await.unwrap_err();
    assert_eq!(blocked.code, DomainErrorCode::MemoryInvalidTransition, "a leased consolidate cannot commit while learning is paused");
    // Still no artifact: the second paused attempt is refused again rather than replaying a stored artifact.
    let still_blocked = engine.consolidate_background_local(request.clone(), ctx("consolidate-paused-2"), rt(now, &[]), None).await.unwrap_err();
    assert_eq!(still_blocked.code, DomainErrorCode::MemoryInvalidTransition, "no consolidation artifact was written while paused");
    set_learning_pause(&engine, false, "mctl_resume_consolidate").await;
    let committed = engine.consolidate_background_local(request.clone(), ctx("consolidate-resumed"), rt(now, &[]), None).await.unwrap();
    assert!(committed.created, "after resume the leased job commits its artifact");
    assert!(!committed.summary.is_empty());

    let reflect_job = claim(&engine, "worker-a", MemoryBackgroundJobKind::Reflect, now).await;
    let reflect_request = run_request(&reflect_job, "worker-a");
    set_learning_pause(&engine, true, "mctl_pause_reflect").await;
    let blocked_reflect = engine.reflect_background_local(reflect_request.clone(), ctx("reflect-paused"), rt(now, &[]), None).await.unwrap_err();
    assert_eq!(blocked_reflect.code, DomainErrorCode::MemoryInvalidTransition, "a leased reflect cannot commit while learning is paused");
    let still_blocked_reflect = engine.reflect_background_local(reflect_request.clone(), ctx("reflect-paused-2"), rt(now, &[]), None).await.unwrap_err();
    assert_eq!(still_blocked_reflect.code, DomainErrorCode::MemoryInvalidTransition, "no reflection episode was written while paused");
    set_learning_pause(&engine, false, "mctl_resume_reflect").await;
    let reflected = engine.reflect_background_local(reflect_request, ctx("reflect-resumed"), rt(now, &[]), None).await.unwrap();
    assert_eq!(reflected.status, MemoryReflectionStatus::Completed, "after resume the leased reflect commits its episode");

    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn consolidate_replay_reports_first_committed_metadata_not_the_replay_arguments() {
    let (dir, _path, engine) = open("replay-meta").await;
    let ingested = engine.ingest(envelope("sess-replay:turn:1", "Release windows are reviewed every Friday."), ctx("ingest"), rt("2026-12-24T10:00:00.000Z", &["env_replay", "ev_replay"])).await.unwrap();
    remember_active(&engine, "Release windows are reviewed every Friday.", &ingested.evidence_ids[0], "mem_replay_1").await;
    let now = "2026-12-24T10:01:00.000Z";
    let job = claim(&engine, "worker-a", MemoryBackgroundJobKind::Consolidate, now).await;
    let request = run_request(&job, "worker-a");

    let first_models = FakeModels::success("Consolidated: weekly Friday release review, derived from mem_replay_1@mem_replay_1.");
    let first = engine.consolidate_background_with_models(request.clone(), ctx("first"), rt(now, &[]), None, &first_models).await.unwrap();
    assert!(first.created);
    assert_eq!(first.llm_calls, 1);
    assert_eq!(first.model.as_deref(), Some("fake-model"));
    assert_eq!(first.provider.as_deref(), Some("fake-provider"));
    assert_eq!(first.input_tokens, Some(12));
    assert_eq!(first.output_tokens, Some(8));
    assert_eq!(first.total_tokens, Some(20));
    assert!(!first.degraded.iter().any(|reason| reason == "llm-runtime-unavailable"));

    // Replaying through the no-model/local path has different call arguments (llmCalls=0,
    // llm-runtime-unavailable). The replay must report the FIRST committed metadata.
    let replay_local = engine.consolidate_background_local(request.clone(), ctx("replay-local"), rt(now, &[]), None).await.unwrap();
    assert!(!replay_local.created);
    assert_eq!(replay_local.artifact_id, first.artifact_id);
    assert_eq!(replay_local.summary, first.summary, "replay reports the stored summary");
    assert_eq!(replay_local.llm_calls, first.llm_calls, "replay reports the first llmCalls, not 0");
    assert_eq!(replay_local.model, first.model);
    assert_eq!(replay_local.provider, first.provider);
    assert_eq!(replay_local.input_tokens, first.input_tokens);
    assert_eq!(replay_local.output_tokens, first.output_tokens);
    assert_eq!(replay_local.total_tokens, first.total_tokens);
    assert_eq!(replay_local.degraded, first.degraded, "replay reports the first degraded list");
    assert_eq!(replay_local.citations, first.citations);
    assert_eq!(replay_local.input_refs, first.input_refs);

    // Replaying with another model synthesis must neither replace the summary nor its metadata.
    let other_models = FakeModels::success("Consolidated: a totally different replay synthesis for mem_replay_1@mem_replay_1.");
    let replay_model = engine.consolidate_background_with_models(request, ctx("replay-model"), rt(now, &[]), None, &other_models).await.unwrap();
    assert!(!replay_model.created);
    assert_eq!(replay_model.summary, first.summary);
    assert_eq!(replay_model.llm_calls, first.llm_calls);
    assert_eq!(replay_model.model, first.model);

    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}
