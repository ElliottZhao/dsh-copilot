//! Round 4 W3 domain tests: host-inferred anonymous speaker diarization, persisted analyzer identity /
//! provider switch detection, idempotent admin analyze dedupe, batched embedding rebuild and query cache.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;

use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef, TimeRange};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::media::{
    MediaAnalysisAdminAction as AnalysisAction, MediaAnalysisAdminRequest as AnalysisRequest,
    MediaAnalysisTarget as AnalysisTarget, MediaCallCtx, MediaEmbeddingModelInfo, MediaImageCapability,
    MediaIndexAdminAction as IndexAction, MediaIndexAdminRequest as IndexRequest, MediaIndexKind as IndexKind,
    MediaInputGrant, MediaInputKind, MediaOpenRequest, MediaReadRequest, MediaSourceRequest,
};
use dsh_copilot_contracts::ports::HostInferOperation;
use dsh_copilot_media_worker::media::search::embedding::media_embedding_identity_key;
use dsh_copilot_media_worker::media::{
    AnalysisProgress, AppendEvidence, EvidenceTiming, HostInferCall, HostInferPort, MediaCore, MediaCoreConfig,
    MediaError, MediaResult,
};
use serde_json::{json, Value};

static NEXT: AtomicU64 = AtomicU64::new(1);

fn temp_dir() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("dsh-media-round4-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}
fn fixture(name: &str) -> PathBuf { Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join(name) }

fn actor() -> Actor {
    Actor {
        principal: Principal { id: "owner".into(), kind: PrincipalKind::Owner },
        scopes: vec![ScopeRef { kind: ScopeKind::Session, id: "session-1".into() }],
        is_subagent: false, agent_id: None, cwd: None, roles: vec!["media-admin".into()],
    }
}
fn admin_ctx(request_id: &str) -> CallCtx { CallCtx { actor: actor(), purpose: CallPurpose::Admin, request_id: request_id.into(), deadline: None, signal: None } }
fn media_ctx(source: &Path, request_id: &str) -> MediaCallCtx {
    let locator = source.to_string_lossy().to_string();
    MediaCallCtx {
        call: CallCtx { actor: actor(), purpose: CallPurpose::Tool, request_id: request_id.into(), deadline: None, signal: None },
        turn_id: "turn-1".into(),
        inputs: vec![MediaInputGrant { kind: MediaInputKind::LocalPath, locator: locator.clone(), host_path: locator, attachment_id: None, display_name: None, declared_bytes: None }],
        image_capability: MediaImageCapability::Unknown,
        lineage: None,
    }
}

struct Opened { dir: PathBuf, db: PathBuf, source: PathBuf, core: MediaCore, media_id: String, stream_id: String }

fn open_fixture_with(port: Option<Arc<dyn HostInferPort>>, tweak: impl FnOnce(&mut MediaCoreConfig)) -> Opened {
    let dir = temp_dir();
    let db = dir.join("media.sqlite");
    let source = dir.join("tiny.mkv");
    fs::copy(fixture("tiny-2s.mkv"), &source).unwrap();
    let mut config = MediaCoreConfig::new(&db);
    config.host_infer = port;
    config.maintenance_interval_ms = 0;
    tweak(&mut config);
    let core = MediaCore::open_with_config(config).expect("open media core");
    let opened = core.open_media(MediaOpenRequest { recon_opt_out: None,  recon: None, source: MediaSourceRequest::LocalPath { locator: source.to_string_lossy().into() } }, media_ctx(&source, "round4-open")).expect("open media");
    let conn = rusqlite::Connection::open(&db).unwrap();
    let stream_id: String = conn.query_row("SELECT stream_id FROM media_streams WHERE media_id=?1 AND kind='audio' ORDER BY stream_index LIMIT 1", [&opened.media_id], |row| row.get(0)).unwrap();
    Opened { dir, db, source, core, media_id: opened.media_id, stream_id }
}

fn append_transcript(opened: &Opened, text: &str, start_ms: u64, end_ms: u64) -> String {
    opened.core.append_evidence(AppendEvidence {
        media_id: opened.media_id.clone(), stream_id: opened.stream_id.clone(), modality: "speech".into(), kind: "transcript".into(),
        timing: EvidenceTiming::Interval { start_ms, end_ms }, text: Some(text.into()),
        payload: json!({"confidenceCalibrated": false}), confidence: 0.0, basis: "observed".into(),
        analyzer_id: "fixture-asr".into(), analyzer_version: "1".into(), analyzer_model: Some("fixture".into()),
        run_id: "run_fixture".into(), params_hash: "a".repeat(64),
    }).expect("append transcript evidence")
}
fn append_label(opened: &Opened, label: &str) -> String {
    opened.core.append_evidence(AppendEvidence {
        media_id: opened.media_id.clone(), stream_id: opened.stream_id.clone(), modality: "audio_event".into(), kind: "sound_label".into(),
        timing: EvidenceTiming::Interval { start_ms: 0, end_ms: 1500 }, text: None,
        payload: json!({"rawLabel": label, "label": label}), confidence: 0.8, basis: "inferred".into(),
        analyzer_id: "fixture-tag".into(), analyzer_version: "1".into(), analyzer_model: None,
        run_id: "run_fixture_label".into(), params_hash: "b".repeat(64),
    }).expect("append label evidence")
}

struct FakePort<F> { calls: Arc<AtomicU64>, handler: F }
impl<F> HostInferPort for FakePort<F>
where F: Fn(&HostInferCall, &CallCtx) -> MediaResult<Value> + Send + Sync {
    fn infer(&self, call: HostInferCall, ctx: &CallCtx) -> MediaResult<Value> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        (self.handler)(&call, ctx)
    }
}
fn fake_port<F>(handler: F) -> (Arc<dyn HostInferPort>, Arc<AtomicU64>)
where F: Fn(&HostInferCall, &CallCtx) -> MediaResult<Value> + Send + Sync + 'static {
    let calls = Arc::new(AtomicU64::new(0));
    (Arc::new(FakePort { calls: calls.clone(), handler }), calls)
}

fn tag_output(id: &str, version: &str, model: &str, labels: Value) -> Value {
    json!({"analyzer": {"id": id, "version": version, "model": model}, "labels": labels})
}
fn rerun(target: AnalysisTarget, media_id: &str, input: Option<Value>) -> AnalysisRequest {
    AnalysisRequest { action: AnalysisAction::Rerun, target, media_id: Some(media_id.into()), job_id: None, input }
}
fn embedding_model(model: &str, dimension: u32) -> MediaEmbeddingModelInfo {
    let mut info = MediaEmbeddingModelInfo {
        id: "fake-embed".into(), version: "1".into(), model: model.into(), model_version: "1".into(), model_sha256: None,
        dimension, text_version: "test-text-v1".into(), dtype: "f32".into(), provider: "fake-host".into(), backend: "cpu".into(), batch_size: 4, embedding_key: String::new(),
    };
    info.embedding_key = media_embedding_identity_key(&info);
    info
}
fn vector_for(text: &str) -> Vec<f64> {
    if text.to_lowercase().contains("music") { vec![1.0, 0.0, 0.0, 0.0] } else { vec![0.0, 1.0, 0.0, 0.0] }
}

#[test]
fn diarization_executes_through_host_complete_writes_turns_alignment_coverage_run_and_task() {
    let (port, calls) = fake_port(|call, _ctx| {
        assert_eq!(call.operation, HostInferOperation::Complete);
        assert_eq!(call.input["task"], "media_diarization");
        assert_eq!(call.input["schemaVersion"], 1);
        assert!(call.input["streamIndex"].is_u64());
        assert_eq!(call.input["range"], json!({"startMs": 0, "endMs": 1500}));
        assert!(call.input["hostPath"].as_str().is_some_and(|path| path.ends_with("tiny.mkv")));
        Ok(json!({
            "analyzer": {"id": "fake-diarizer", "version": "1", "model": "fixture-diar"},
            "analyzed": {"startMs": 0, "endMs": 1500},
            "segments": [
                {"startMs": 0, "endMs": 1200, "speakerId": "cluster-a", "confidence": 0.8},
                {"startMs": 500, "endMs": 1500, "speakerId": "cluster-b"},
                {"startMs": 600, "endMs": 900, "speakerId": "cluster-a", "confidence": 0.6, "basis": "inferred"}
            ],
        }))
    });
    let opened = open_fixture_with(Some(port), |_| {});
    let transcript_id = append_transcript(&opened, "hello there", 0, 1200);
    let call = admin_ctx("diarization-rerun");
    let request = rerun(AnalysisTarget::Speakers, &opened.media_id, Some(json!({"range": {"startMs": 0, "endMs": 1500}})));
    let first = opened.core.analyze_admin(&request, &call).expect("speaker diarization executes through the explicit host complete operation");
    assert!(first.ok);
    assert_eq!(first.status.as_deref(), Some("complete"));
    assert_eq!(first.task.as_ref().unwrap().kind, "speaker_diarization");
    assert_eq!(first.task.as_ref().unwrap().progress, Some(1.0));
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    let conn = rusqlite::Connection::open(&opened.db).unwrap();
    let rows: Vec<(String, String, i64, i64, f64, String, String, String, Option<String>)> = {
        let mut stmt = conn.prepare("SELECT evidence_id, modality, start_ms, end_ms, confidence, basis, analyzer_id, payload_json, analyzer_model FROM media_evidence WHERE media_id=?1 AND kind='speaker_turn' ORDER BY start_ms, end_ms").unwrap();
        let mapped = stmt.query_map([&opened.media_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?, row.get(7)?, row.get(8)?))).unwrap();
        mapped.map(Result::unwrap).collect()
    };
    assert_eq!(rows.len(), 3);
    let payloads: Vec<Value> = rows.iter().map(|row| serde_json::from_str(&row.7).unwrap()).collect();
    assert_eq!(payloads[0]["speakerId"], "SPEAKER_01", "first appearance of cluster-a becomes SPEAKER_01");
    assert_eq!(payloads[1]["speakerId"], "SPEAKER_02");
    assert_eq!(payloads[2]["speakerId"], "SPEAKER_01");
    for payload in &payloads {
        assert_eq!(payload["anonymous"], true);
        assert_eq!(payload["identityBound"], false);
        assert_eq!(payload["timestampGranularity"], "segment");
        assert!(payload["basisNote"].as_str().unwrap().contains("anonymous"));
    }
    assert_eq!(payloads[1]["confidenceProvided"], false);
    assert_eq!(payloads[0]["confidenceProvided"], true);
    assert_eq!(rows[0].1, "speaker");
    assert_eq!(rows[0].5, "observed");
    assert_eq!(rows[2].5, "inferred");
    assert_eq!(rows[0].6, "fake-diarizer");
    assert_eq!(rows[0].8.as_deref(), Some("fixture-diar"));
    assert_eq!(rows[1].4, 0.0, "missing confidence is recorded as zero, not invented");
    let coverage: (String, String, i64, i64, String, String) = conn.query_row("SELECT coverage_kind, modality, start_ms, end_ms, strategy, analyzer_id FROM media_coverage WHERE media_id=?1 AND modality='speaker'", [&opened.media_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?))).unwrap();
    assert_eq!(coverage, ("analyzed".into(), "speaker".into(), 0, 1500, "host_infer_diarization:fake-diarizer@1:model=fixture-diar".into(), "fake-diarizer".into()));
    let run: (String, String, String, i64, Option<String>) = conn.query_row("SELECT status, tier, analyzer_id, evidence_count, error_code FROM media_analysis_runs WHERE media_id=?1 AND analyzer_id='fake-diarizer'", [&opened.media_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?))).unwrap();
    assert_eq!(run, ("completed".into(), "balanced".into(), "fake-diarizer".into(), 3, None));
    // Time-overlap alignment against the existing transcript evidence (legacy math/defaults).
    let alignment: (String, i64, i64, String, String, String) = conn.query_row("SELECT payload_json, start_ms, end_ms, modality, kind, analyzer_id FROM media_evidence WHERE media_id=?1 AND kind='speaker_alignment'", [&opened.media_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?))).unwrap();
    assert_eq!((alignment.1, alignment.2), (0, 1200));
    assert_eq!((alignment.3.as_str(), alignment.4.as_str(), alignment.5.as_str()), ("alignment", "speaker_alignment", "media-speaker-time-overlap"));
    let alignment_payload: Value = serde_json::from_str(&alignment.0).unwrap();
    assert_eq!(alignment_payload["status"], "conflict", "two material speakers overlapping one transcript must not be guessed");
    assert_eq!(alignment_payload["speakerId"], Value::Null);
    assert_eq!(alignment_payload["speakerIds"], json!(["SPEAKER_01", "SPEAKER_02"]));
    assert_eq!(alignment_payload["transcriptEvidenceId"], transcript_id.as_str());
    assert_eq!(alignment_payload["method"], "time_overlap_v1");
    assert_eq!(alignment_payload["candidates"].as_array().unwrap().len(), 3);
    let read = opened.core.read(MediaReadRequest { media_id: opened.media_id.clone(), range: Some(TimeRange { start_ms: 0, end_ms: 1500 }), modalities: Some(vec!["speaker".into()]), limit: None, max_chars: None, cursor: None, confirm: None }, media_ctx(&opened.source, "diarization-read")).unwrap();
    let turns: Vec<_> = read.items.iter().filter(|item| item.kind.as_deref() == Some("speaker_turn")).collect();
    assert_eq!(turns.len(), 3);
    assert_eq!(turns[0].speaker_id.as_deref(), Some("SPEAKER_01"));
    // Warm reuse: a completed identical run is reused without another host inference call.
    let second = opened.core.analyze_admin(&request, &call).expect("reused diarization");
    assert_eq!(second.status.as_deref(), Some("complete"));
    assert_eq!(second.message.as_deref(), Some("reused completed speaker diarization"));
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    let evidence_count: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1 AND kind='speaker_turn'", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(evidence_count, 3, "reuse never duplicates immutable speaker turns");
    // The diarization target is an alias of the same executor and reuses the same completed run.
    let alias = opened.core.analyze_admin(&rerun(AnalysisTarget::Diarization, &opened.media_id, Some(json!({"range": {"startMs": 0, "endMs": 1500}}))), &call).expect("diarization target alias");
    assert_eq!(alias.status.as_deref(), Some("complete"));
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    drop(conn);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);
}

#[test]
fn diarization_rejects_invalid_host_output_and_host_failures_without_fake_evidence() {
    let (invalid_port, invalid_calls) = fake_port(|_call, _ctx| {
        Ok(json!({"analyzer": {"id": "fake-diarizer", "version": "1", "model": "fixture-diar"}, "segments": [{"startMs": 0, "endMs": 5000, "speakerId": "a"}]}))
    });
    let opened = open_fixture_with(Some(invalid_port), |_| {});
    let error = opened.core.analyze_admin(&rerun(AnalysisTarget::Diarization, &opened.media_id, Some(json!({"range": {"startMs": 0, "endMs": 1500}}))), &admin_ctx("diarization-invalid")).expect_err("out-of-range segments fail closed");
    assert_eq!(error.code, DomainErrorCode::MediaAnalysisFailed);
    assert_eq!(invalid_calls.load(Ordering::SeqCst), 1);
    let conn = rusqlite::Connection::open(&opened.db).unwrap();
    let (status, code): (String, Option<String>) = conn.query_row("SELECT status, diagnostic_code FROM media_tasks WHERE media_id=?1 AND kind='speaker_diarization' ORDER BY created_at DESC, task_id DESC LIMIT 1", [&opened.media_id], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
    assert_eq!(status, "failed");
    assert_eq!(code.as_deref(), Some("MEDIA_ANALYSIS_FAILED"));
    let evidence: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1 AND modality='speaker'", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(evidence, 0);
    let runs: i64 = conn.query_row("SELECT count(*) FROM media_analysis_runs WHERE media_id=?1 AND analyzer_id='fake-diarizer'", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(runs, 0);
    drop(conn);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);

    let (failing_port, failing_calls) = fake_port(|_call, _ctx| Err(MediaError::new(DomainErrorCode::HostPortFailed, "host inference failed")));
    let opened = open_fixture_with(Some(failing_port), |_| {});
    let error = opened.core.analyze_admin(&rerun(AnalysisTarget::Speakers, &opened.media_id, None), &admin_ctx("diarization-host-failure")).expect_err("host failures propagate");
    assert_eq!(error.code, DomainErrorCode::HostPortFailed);
    assert_eq!(failing_calls.load(Ordering::SeqCst), 1);
    let conn = rusqlite::Connection::open(&opened.db).unwrap();
    let (status, code): (String, Option<String>) = conn.query_row("SELECT status, diagnostic_code FROM media_tasks WHERE media_id=?1 AND kind='speaker_diarization' ORDER BY created_at DESC, task_id DESC LIMIT 1", [&opened.media_id], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
    assert_eq!(status, "failed");
    assert_eq!(code.as_deref(), Some("HOST_PORT_FAILED"));
    let evidence: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1 AND modality='speaker'", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(evidence, 0);
    drop(conn);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);
}

#[test]
fn diarization_progress_cancel_and_resume_share_the_tag_lifecycle() {
    let (started_tx, started_rx) = mpsc::channel();
    let started_tx = Mutex::new(started_tx);
    let handler_calls = Arc::new(AtomicU64::new(0));
    let handler_calls_for_closure = handler_calls.clone();
    let (port, calls) = fake_port(move |_call, ctx| {
        let index = handler_calls_for_closure.fetch_add(1, Ordering::SeqCst);
        if index == 0 {
            let _ = started_tx.lock().unwrap().send(());
            loop {
                if ctx.is_cancelled() { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled")); }
                thread::sleep(Duration::from_millis(5));
            }
        }
        Ok(json!({"analyzer": {"id": "fake-diarizer", "version": "1", "model": "fixture-diar"}, "segments": [{"startMs": 100, "endMs": 900, "speakerId": "a", "confidence": 0.9}]}))
    });
    let opened = open_fixture_with(Some(port), |_| {});
    let core = Arc::new(opened.core);
    let progress: Arc<Mutex<Vec<AnalysisProgress>>> = Arc::new(Mutex::new(Vec::new()));
    let progress_sink = progress.clone();
    let cb = move |update: AnalysisProgress| { progress_sink.lock().unwrap().push(update); };
    let run_core = core.clone();
    let media_id = opened.media_id.clone();
    let ctx = admin_ctx("diarization-cancel-run");
    let handle = thread::spawn(move || {
        let request = rerun(AnalysisTarget::Diarization, &media_id, None);
        run_core.analyze_admin_with_progress(&request, &ctx, Some(&cb))
    });
    started_rx.recv_timeout(Duration::from_secs(10)).expect("diarization inference started");
    let task_id: String = {
        let conn = rusqlite::Connection::open(&opened.db).unwrap();
        conn.query_row("SELECT task_id FROM media_tasks WHERE media_id=?1 AND kind='speaker_diarization' AND status='analyzing' ORDER BY created_at DESC LIMIT 1", [&opened.media_id], |row| row.get(0)).unwrap()
    };
    // A read must not wait on the host inference: no SQLite connection is held while the port runs.
    let overview_core = core.clone();
    let overview_media = opened.media_id.clone();
    let (done_tx, done_rx) = mpsc::channel();
    let overview_source = opened.source.clone();
    thread::spawn(move || {
        let result = overview_core.overview(dsh_copilot_contracts::media::MediaOverviewRequest { recon_opt_out: None,  media_id: overview_media, range: None, level: None, limit: None, confirm: None, recon: None }, media_ctx(&overview_source, "overview-while-diarizing"));
        let _ = done_tx.send(result.map(|value| value.duration_ms));
    });
    assert!(done_rx.recv_timeout(Duration::from_secs(5)).expect("overview must not wait for diarization").unwrap() > 0);
    let cancel = AnalysisRequest { action: AnalysisAction::Cancel, target: AnalysisTarget::Diarization, media_id: None, job_id: Some(task_id.clone()), input: None };
    let cancelled = core.analyze_admin(&cancel, &admin_ctx("diarization-cancel")).expect("admin cancel request");
    assert_eq!(cancelled.task.unwrap().status, "cancelled");
    let error = handle.join().unwrap().expect_err("the running diarization is interrupted");
    assert_eq!(error.code, DomainErrorCode::MediaCancelled);
    let conn = rusqlite::Connection::open(&opened.db).unwrap();
    let (status, code): (String, Option<String>) = conn.query_row("SELECT status, diagnostic_code FROM media_tasks WHERE task_id=?1", [&task_id], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
    assert_eq!((status.as_str(), code.as_deref()), ("cancelled", Some("MEDIA_CANCELLED")));
    let evidence: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1 AND modality='speaker'", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(evidence, 0, "a cancelled diarization commits no partial speaker turns");
    {
        let seen = progress.lock().unwrap();
        assert!(seen.iter().any(|update| update.kind == "speaker_diarization" && update.status == "analyzing" && update.stage == "analyzing"), "progress uses the unified stage event shape");
        assert!(seen.iter().any(|update| update.kind == "speaker_diarization" && update.status == "cancelled" && update.stage == "terminal"));
    }
    let resume = AnalysisRequest { action: AnalysisAction::Resume, target: AnalysisTarget::Diarization, media_id: None, job_id: Some(task_id.clone()), input: None };
    let resumed = core.analyze_admin(&resume, &admin_ctx("diarization-resume")).expect("resume cancelled diarization under the same task id");
    assert_eq!(resumed.job_id.as_deref(), Some(task_id.as_str()));
    assert_eq!(resumed.status.as_deref(), Some("complete"));
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert_eq!(handler_calls.load(Ordering::SeqCst), 2);
    let evidence: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1 AND kind='speaker_turn'", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(evidence, 1);
    let identity: (String, String, String) = conn.query_row("SELECT analyzer_id, analyzer_version, analyzer_model FROM media_analyzer_identities WHERE kind='diarization'", [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap();
    assert_eq!(identity, ("fake-diarizer".into(), "1".into(), "fixture-diar".into()));
    drop(conn);
    drop(core);
    let _ = fs::remove_dir_all(&opened.dir);
}

#[test]
fn tag_identity_persists_across_worker_restarts_and_detects_a_provider_switch() {
    let (port, calls) = fake_port(|call, _ctx| {
        assert_eq!(call.operation, HostInferOperation::Classify);
        Ok(tag_output("fake-host-tagger", "2", "fixture-classifier-q8", json!([{"label": "Music", "score": 0.9, "startMs": 0, "endMs": 1000}])))
    });
    let opened = open_fixture_with(Some(port), |_| {});
    let request = rerun(AnalysisTarget::Tags, &opened.media_id, None);
    let first = opened.core.analyze_admin(&request, &admin_ctx("tag-identity-1")).expect("first tag analyze");
    assert_eq!(first.status.as_deref(), Some("complete"));
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    let Opened { dir, db, source: _source, core, media_id, stream_id: _stream_id } = opened;
    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        let identity: (String, String, String) = conn.query_row("SELECT analyzer_id, analyzer_version, analyzer_model FROM media_analyzer_identities WHERE kind='tag'", [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap();
        assert_eq!(identity, ("fake-host-tagger".into(), "2".into(), "fixture-classifier-q8".into()));
    }
    drop(core);
    // Restart the worker core on the same database with a fresh port object and a fresh counter: the
    // persisted identity must give zero-call warm reuse (no in-process memo survives the restart).
    let switched = Arc::new(AtomicBool::new(false));
    let switched_for_closure = switched.clone();
    let restart_calls = Arc::new(AtomicU64::new(0));
    let restart_calls_for_closure = restart_calls.clone();
    let (restart_port, _) = fake_port(move |call, _ctx| {
        assert_eq!(call.operation, HostInferOperation::Classify);
        restart_calls_for_closure.fetch_add(1, Ordering::SeqCst);
        let labels = json!([{"label": "Music", "score": 0.9, "startMs": 0, "endMs": 1000}]);
        if switched_for_closure.load(Ordering::SeqCst) { Ok(tag_output("fake-host-tagger-v2", "3", "fixture-classifier-v2", labels)) } else { Ok(tag_output("fake-host-tagger", "2", "fixture-classifier-q8", labels)) }
    });
    let mut config = MediaCoreConfig::new(&db);
    config.host_infer = Some(restart_port);
    config.maintenance_interval_ms = 0;
    let core = MediaCore::open_with_config(config).expect("reopen media core");
    let reused = core.analyze_admin(&request, &admin_ctx("tag-identity-2")).expect("reuse after restart");
    assert_eq!(reused.status.as_deref(), Some("complete"));
    assert_eq!(reused.message.as_deref(), Some("reused completed tag analysis"));
    assert_eq!(restart_calls.load(Ordering::SeqCst), 0, "the persisted identity gives zero-call warm reuse across restarts");
    // Provider switch: the host now reports a different identity on the next real host inference.
    // A provider/model switch is detected when the port is actually invoked (a cache miss such as a
    // new range); the parsed identity is compared with the persisted one, updated, and the previous
    // run's identity is no longer used for cache keys.
    switched.store(true, Ordering::SeqCst);
    let other_range = rerun(AnalysisTarget::Tags, &media_id, Some(json!({"range": {"startMs": 0, "endMs": 1200}})));
    let switched_run = core.analyze_admin(&other_range, &admin_ctx("tag-identity-3")).expect("provider switch runs under the new identity");
    assert_eq!(switched_run.status.as_deref(), Some("complete"));
    assert_eq!(restart_calls.load(Ordering::SeqCst), 1, "a cache miss reaches the switched provider");
    assert!(switched_run.message.as_deref().unwrap_or("").contains("identity changed"), "message={:?}", switched_run.message);
    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        let identity: (String, String, String) = conn.query_row("SELECT analyzer_id, analyzer_version, analyzer_model FROM media_analyzer_identities WHERE kind='tag'", [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap();
        assert_eq!(identity, ("fake-host-tagger-v2".into(), "3".into(), "fixture-classifier-v2".into()));
        let runs: i64 = conn.query_row("SELECT count(*) FROM media_analysis_runs WHERE media_id=?1 AND analyzer_id='fake-host-tagger-v2'", [&media_id], |row| row.get(0)).unwrap();
        assert_eq!(runs, 1);
        let old_run: i64 = conn.query_row("SELECT count(*) FROM media_analysis_runs WHERE media_id=?1 AND analyzer_id='fake-host-tagger'", [&media_id], |row| row.get(0)).unwrap();
        assert_eq!(old_run, 1, "old immutable evidence and run remain as historical audit");
    }
    // The original range is no longer served from the old identity's completed run: it runs under v2.
    let v2_run = core.analyze_admin(&request, &admin_ctx("tag-identity-4")).expect("original range runs under the persisted v2 identity");
    assert_eq!(v2_run.status.as_deref(), Some("complete"));
    assert_eq!(restart_calls.load(Ordering::SeqCst), 2);
    let again = core.analyze_admin(&request, &admin_ctx("tag-identity-5")).expect("warm reuse under the new identity");
    assert_eq!(again.message.as_deref(), Some("reused completed tag analysis"));
    assert_eq!(restart_calls.load(Ordering::SeqCst), 2, "after the switch the new identity is persisted and reused");
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn admin_analyze_idempotency_key_dedupes_retryable_failures_to_one_task() {
    let attempts = Arc::new(AtomicU64::new(0));
    let attempts_for_closure = attempts.clone();
    let (port, calls) = fake_port(move |call, _ctx| {
        assert_eq!(call.operation, HostInferOperation::Classify);
        if attempts_for_closure.fetch_add(1, Ordering::SeqCst) == 0 {
            return Err(MediaError::new(DomainErrorCode::HostPortFailed, "host inference failed"));
        }
        Ok(tag_output("fake-host-tagger", "2", "fixture-classifier-q8", json!([{"label": "Music", "score": 0.9, "startMs": 0, "endMs": 1000}])))
    });
    let opened = open_fixture_with(Some(port), |_| {});
    let request = rerun(AnalysisTarget::Tags, &opened.media_id, None);
    let key = Some("host-idempotency-1");
    let ctx = admin_ctx("idem-attempt-1");
    let first = opened.core.analyze_admin_with_progress_and_key(&request, &ctx, None, key).expect_err("first attempt fails retryably");
    assert_eq!(first.code, DomainErrorCode::HostPortFailed);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    let conn = rusqlite::Connection::open(&opened.db).unwrap();
    let tasks_after_first: Vec<(String, String, String)> = {
        let mut stmt = conn.prepare("SELECT task_id, status, idempotency_key FROM media_tasks WHERE media_id=?1 ORDER BY created_at").unwrap();
        let mapped = stmt.query_map([&opened.media_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap();
        mapped.map(Result::unwrap).collect()
    };
    assert_eq!(tasks_after_first.len(), 1, "the failed attempt owns exactly one task row");
    assert_eq!(tasks_after_first[0].1, "failed");
    assert_eq!(tasks_after_first[0].2, "analyze:host-idempotency-1");
    let task_id = tasks_after_first[0].0.clone();
    drop(conn);
    // The supervisor retries the same host idempotency key: the same task row is retried in place.
    let second = opened.core.analyze_admin_with_progress_and_key(&request, &admin_ctx("idem-attempt-2"), None, key).expect("retry succeeds on the same task");
    assert_eq!(second.status.as_deref(), Some("complete"));
    assert_eq!(second.job_id.as_deref(), Some(task_id.as_str()), "retry reuses the idempotent task id");
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    let conn = rusqlite::Connection::open(&opened.db).unwrap();
    let task_count: i64 = conn.query_row("SELECT count(*) FROM media_tasks WHERE media_id=?1", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(task_count, 1, "one idempotency key never leaves duplicate task rows");
    let evidence: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1 AND kind IN ('sound_label','music_label')", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(evidence, 1);
    drop(conn);
    // A replay after success returns the same task without calling the host port again.
    let replay = opened.core.analyze_admin_with_progress_and_key(&request, &admin_ctx("idem-attempt-3"), None, key).expect("idempotent replay");
    assert_eq!(replay.job_id.as_deref(), Some(task_id.as_str()));
    assert_eq!(replay.status.as_deref(), Some("complete"));
    assert_eq!(calls.load(Ordering::SeqCst), 2, "replay of a terminal idempotent task never re-runs inference");
    // A different idempotency key is a new task and reuses the completed run (no duplicate evidence).
    let second_key = opened.core.analyze_admin_with_progress_and_key(&request, &admin_ctx("idem-other-key"), None, Some("host-idempotency-2")).expect("new key runs a new task");
    assert_ne!(second_key.job_id.as_deref(), Some(task_id.as_str()));
    assert_eq!(second_key.message.as_deref(), Some("reused completed tag analysis"));
    assert_eq!(calls.load(Ordering::SeqCst), 2, "completed run cache still avoids re-inference");
    let conn = rusqlite::Connection::open(&opened.db).unwrap();
    let task_count: i64 = conn.query_row("SELECT count(*) FROM media_tasks WHERE media_id=?1", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(task_count, 2);
    let evidence: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1 AND kind IN ('sound_label','music_label')", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(evidence, 1);
    drop(conn);
    // Reusing an idempotency key for a different analysis request is rejected, not silently conflated.
    let mismatch = opened.core.analyze_admin_with_progress_and_key(&rerun(AnalysisTarget::Light, &opened.media_id, None), &admin_ctx("idem-mismatch"), None, key).expect_err("idempotency key is bound to its original request");
    assert_eq!(mismatch.code, DomainErrorCode::MediaInvalidInput);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);
}
