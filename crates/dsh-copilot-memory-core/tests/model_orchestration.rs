use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::background::{MemoryBackgroundJobKind, MemoryBackgroundRequest};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{
    MemoryCaptureRequest, MemoryEnvelopeBlockInput, MemoryEnvelopeInput, MemoryGovernRequest,
    MemoryIngestRequest, MemoryStatus, TaskExperienceRecord, TaskRunInput,
};
use dsh_copilot_contracts::ports::{
    EmbedRequest, EmbedResult, ExtractedCandidate, MemoryExtractionRequest, MemoryExtractionResult,
    MemoryModels, RerankRequest, RerankResult,
};
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};
use std::sync::Mutex;

fn temp_dir(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-models-{label}-{}-{nonce}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn ctx() -> CallCtx {
    CallCtx {
        actor: Actor {
            principal: Principal { id: "owner".into(), kind: PrincipalKind::Owner },
            scopes: vec![
                ScopeRef { kind: ScopeKind::User, id: "owner".into() },
                ScopeRef { kind: ScopeKind::Project, id: "proj-models".into() },
            ],
            is_subagent: false, agent_id: None, cwd: None, roles: vec!["owner".into()],
        },
        purpose: CallPurpose::Tool, request_id: "models-test".into(), deadline: None, signal: None,
    }
}

fn runtime(ids: &[&str]) -> CallRuntime {
    CallRuntime { now: Some("2026-12-24T10:00:00.000Z".into()), ids: Some(ids.iter().map(|id| id.to_string()).collect()), ..Default::default() }
}

fn run(stop_reason: &str, local: bool) -> TaskRunInput {
    TaskRunInput {
        task_id: "session-parent:turn:7".into(), project_id: None,
        parent_session_id: "session-parent".into(), child_session_id: "child-1".into(),
        run_id: "run-1".into(), provider: "local-subagent".into(), local,
        stop_reason: stop_reason.into(), result_summary: String::new(),
        validated_findings: vec![], failure_modes: vec![], lessons: vec![], evidence_refs: vec![],
        started_at: "2026-12-24T09:59:50.000Z".into(), ended_at: None, recorded_at: None,
        origin: None, phase: None, parent_run_id: None, root_session_id: None, root_turn: None,
        scope: None, verification_run_ids: None, intent: None,
    }
}

fn task(result: &dsh_copilot_contracts::memory::MemoryGovernResult) -> TaskExperienceRecord {
    serde_json::from_value(result.data.as_ref().unwrap()["taskExperience"].clone()).unwrap()
}

struct FakeModels {
    candidates: Vec<ExtractedCandidate>,
    fail: bool,
    requests: Mutex<Vec<MemoryExtractionRequest>>,
}

impl FakeModels {
    fn returning(candidates: Vec<ExtractedCandidate>) -> Self { Self { candidates, fail: false, requests: Mutex::new(Vec::new()) } }
}

impl MemoryModels for FakeModels {
    async fn extract_candidates(&self, request: MemoryExtractionRequest, _ctx: CallCtx) -> Result<MemoryExtractionResult, DomainErrorInfo> {
        self.requests.lock().unwrap().push(request);
        if self.fail { return Err(DomainErrorInfo { code: DomainErrorCode::HostPortFailed, message: "model unavailable".into(), retryable: true, details: None }); }
        Ok(MemoryExtractionResult { candidates: self.candidates.clone() })
    }
    async fn embed(&self, _request: EmbedRequest, _ctx: CallCtx) -> Result<EmbedResult, DomainErrorInfo> { unreachable!("extraction tests do not embed") }
    async fn rerank(&self, _request: RerankRequest, _ctx: CallCtx) -> Result<RerankResult, DomainErrorInfo> { unreachable!("extraction tests do not rerank") }
}

fn candidate(content: &str, kind: dsh_copilot_contracts::memory::MemoryKind, confidence: Option<f64>) -> ExtractedCandidate {
    ExtractedCandidate { content: content.into(), kind, predicate: None, confidence, evidence_excerpt: None }
}

fn envelope_request() -> MemoryIngestRequest {
    MemoryIngestRequest::Envelope { envelope: MemoryEnvelopeInput {
        source_kind: "session_log".into(), source_id: "session-models:turn:1".into(), source_locator: "session://session-models/1".into(),
        source_hash: None, recorded_at: None, occurred_at: None, sensitivity: None, source_trust: None,
        scope: Some(ScopeRef { kind: ScopeKind::Project, id: "proj-models".into() }),
        blocks: vec![
            MemoryEnvelopeBlockInput { ordinal: 0, content: "The user prefers concise answers and Rust-owned governance.".into(), locator: Some("message:u1".into()), occurred_at: None, media_ref: None },
            MemoryEnvelopeBlockInput { ordinal: 1, content: "Release windows are reviewed every Friday.".into(), locator: Some("message:a1".into()), occurred_at: None, media_ref: None },
        ],
    } }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn production_capture_orchestrates_extraction_as_candidates_and_is_idempotent() {
    let dir = temp_dir("capture");
    let engine = MemoryEngine::open(dir.join("memory.sqlite"), OpenOptions::default()).await.unwrap();
    let ingested = engine.ingest(envelope_request(), ctx(), runtime(&["envelope_capture", "evidence_capture_1", "evidence_capture_2", "unused"])).await.unwrap();
    let envelope_id = ingested.envelope_id.unwrap();
    assert_eq!(envelope_id, "envelope_capture");

    let listed = engine.background_with_token(MemoryBackgroundRequest::List { statuses: None, kind: None, limit: None }, ctx(), runtime(&[]), None).await.unwrap().jobs.unwrap();
    for kind in [MemoryBackgroundJobKind::Capture, MemoryBackgroundJobKind::Consolidate, MemoryBackgroundJobKind::Reflect] {
        assert_eq!(listed.iter().filter(|job| job.kind == kind).count(), 1, "{kind:?} must be durably enqueued by production ingest");
        assert!(listed.iter().filter(|job| job.kind == kind).all(|job| job.status == dsh_copilot_contracts::background::MemoryBackgroundJobStatus::Pending));
        assert!(listed.iter().filter(|job| job.kind == kind).all(|job| job.payload["envelopeId"] == envelope_id));
    }

    let models = FakeModels::returning(vec![
        candidate("The user prefers concise answers.", dsh_copilot_contracts::memory::MemoryKind::Preference, Some(0.91)),
        candidate("   ", dsh_copilot_contracts::memory::MemoryKind::Fact, None),
        candidate("Invalid confidence cannot enter governance.", dsh_copilot_contracts::memory::MemoryKind::Fact, Some(1.1)),
        candidate("The user prefers concise answers.", dsh_copilot_contracts::memory::MemoryKind::Fact, Some(0.8)),
    ]);
    let captured = engine.capture_with_models(MemoryCaptureRequest { envelope_id: envelope_id.clone(), max_candidates: None }, ctx(), runtime(&[]), None, &models).await.unwrap();
    assert!(captured.ok);
    assert_eq!(captured.envelope_id, envelope_id);
    assert_eq!(captured.candidates.len(), 1);
    assert_eq!(captured.records.len(), 1);
    assert_eq!(captured.rejected, 3);
    assert!(captured.degraded.is_empty());
    assert_eq!(captured.records[0].status, MemoryStatus::Candidate, "model extraction only proposes candidates");
    assert_eq!(captured.records[0].kind, dsh_copilot_contracts::memory::MemoryKind::Preference);
    let requests = models.requests.lock().unwrap();
    assert_eq!(requests.len(), 1);
    assert!(requests[0].source_text.contains("concise answers"));
    assert!(requests[0].source_text.contains("Release windows"));
    assert!(requests[0].existing_candidates.is_none());
    drop(requests);

    // A retried background job re-reads candidates and asks the same model again; it cannot duplicate rows.
    let replayed = engine.capture_with_models(MemoryCaptureRequest { envelope_id, max_candidates: None }, ctx(), runtime(&[]), None, &models).await.unwrap();
    assert!(replayed.records.is_empty());
    assert!(replayed.candidates.is_empty());
    assert_eq!(replayed.rejected, 4);
    assert_eq!(replayed.degraded, vec!["extraction-output-rejected"]);
    assert!(models.requests.lock().unwrap()[1].existing_candidates.as_ref().unwrap().iter().any(|value| value.contains("concise answers")));
    let review = engine.govern(MemoryGovernRequest::Review { scopes: None, statuses: Some(vec![MemoryStatus::Candidate]), limit: None }, ctx(), runtime(&[])).await.unwrap();
    assert_eq!(review.records.unwrap().len(), 1, "retry must not duplicate a captured candidate");
    let active = engine.govern(MemoryGovernRequest::Review { scopes: None, statuses: Some(vec![MemoryStatus::Active]), limit: None }, ctx(), runtime(&[])).await.unwrap();
    assert!(active.records.unwrap().is_empty(), "extraction never activates a commitment directly");

    let failing = FakeModels { candidates: vec![], fail: true, requests: Mutex::new(Vec::new()) };
    let failed = engine.capture_with_models(MemoryCaptureRequest { envelope_id: "envelope_capture".into(), max_candidates: None }, ctx(), runtime(&[]), None, &failing).await.unwrap_err();
    assert_eq!(failed.code, DomainErrorCode::HostPortFailed);

    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn extraction_proxy_calls_the_memory_models_port_without_persisting_proposals() {
    let dir = temp_dir("extract-proxy");
    let engine = MemoryEngine::open(dir.join("memory.sqlite"), OpenOptions::default()).await.unwrap();
    let models = FakeModels::returning(vec![candidate("A proposed durable fact.", dsh_copilot_contracts::memory::MemoryKind::Fact, Some(0.7))]);
    let request = MemoryExtractionRequest { source_text: "source text".into(), source_kind: "session_log".into(), scopes: vec![], existing_candidates: None, model: None };
    let result = engine.extract_candidates_with_models(request, ctx(), runtime(&[]), None, &models).await.unwrap();
    assert_eq!(result.candidates.len(), 1);
    assert_eq!(models.requests.lock().unwrap().len(), 1);
    let review = engine.govern(MemoryGovernRequest::Review { scopes: None, statuses: None, limit: None }, ctx(), runtime(&[])).await.unwrap();
    assert!(review.records.unwrap().is_empty(), "the low-level extraction proxy never writes governance state");
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rust_classifies_exact_stop_reasons_and_derives_lineage_for_local_subagent_runs() {
    let dir = temp_dir("classification");
    let engine = MemoryEngine::open(dir.join("memory.sqlite"), OpenOptions::default()).await.unwrap();

    for (index, reason) in ["completed", " END_TURN ", "succeeded", "Complete", "success", "end-turn"].iter().enumerate() {
        let mut input = run(reason, true);
        input.run_id = format!("run-success-{index}"); input.child_session_id = format!("child-success-{index}");
        let recorded = engine.govern(MemoryGovernRequest::RecordTaskRun { input }, ctx(), runtime(&[&format!("texp_success_{index}")])).await.unwrap();
        let experience = task(&recorded);
        assert_eq!(experience.outcome, "success", "{reason} must be an exact success token");
        assert_eq!(experience.lineage.root_session_id, "session-parent");
        assert_eq!(experience.lineage.root_turn, 7);
        assert_eq!(experience.lineage.parent_session_id, "session-parent");
        assert_eq!(experience.lineage.depth, 1);
        assert_eq!(experience.lineage.activation_index, 1);
        assert!(experience.lineage.ancestor_run_ids.is_empty());
        assert!(experience.result_summary.contains(reason.trim()), "the Rust domain owns the empty-summary fallback");
        assert!(experience.source_kind == "local_subagent");
    }

    for (index, reason) in ["incomplete", "unsuccessful", "not_complete", "not completed", "", "halted"].iter().enumerate() {
        let mut input = run(reason, true);
        input.run_id = format!("run-negative-{index}"); input.child_session_id = format!("child-negative-{index}");
        let recorded = engine.govern(MemoryGovernRequest::RecordTaskRun { input }, ctx(), runtime(&[&format!("texp_negative_{index}")])).await.unwrap();
        let experience = task(&recorded);
        assert_eq!(experience.outcome, "negative_candidate", "{reason:?} must not match a success token");
        assert_eq!(experience.failure_modes, vec![if reason.trim().is_empty() { "unknown".to_string() } else { reason.trim().to_string() }]);
    }

    let external = engine.govern(MemoryGovernRequest::RecordTaskRun { input: run("completed", false) }, ctx(), runtime(&["texp_external"])).await.unwrap();
    let external = task(&external);
    assert_eq!(external.source_kind, "external_agent");
    assert!(!external.trusted);

    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}
