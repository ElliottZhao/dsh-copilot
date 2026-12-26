//! Domain tests for host-provided embedding generation: derived index rebuild, hybrid query
//! embedding supply, honest unconfigured/failure paths, cancellation and no-partial-write.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;

use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, CancelSignal, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::media::{
    MediaCallCtx, MediaEmbeddingModelInfo, MediaImageCapability, MediaIndexAdminAction as IndexAction,
    MediaIndexAdminRequest as IndexRequest, MediaIndexKind as IndexKind, MediaInputGrant, MediaInputKind,
    MediaOpenRequest, MediaSearchMode, MediaSearchRequest, MediaSourceRequest,
};
use dsh_copilot_contracts::ports::HostInferOperation;
use dsh_copilot_media_worker::media::search::embedding::media_embedding_identity_key;
use dsh_copilot_media_worker::media::{
    AppendEvidence, EvidenceTiming, HostInferCall, HostInferPort, MediaCore, MediaCoreConfig, MediaError,
    MediaResult,
};
use serde_json::{json, Value};

fn index_admin_ctx() -> CallCtx {
    CallCtx {
        actor: Actor {
            principal: Principal { id: "test-owner".into(), kind: PrincipalKind::Owner },
            scopes: Vec::new(), is_subagent: false, agent_id: None, cwd: None, roles: Vec::new(),
        },
        purpose: CallPurpose::Admin,
        request_id: "test-index-admin".into(),
        deadline: None,
        signal: None,
    }
}


static NEXT: AtomicU64 = AtomicU64::new(1);

fn temp_dir() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("dsh-host-infer-embed-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join(name)
}

fn actor() -> Actor {
    Actor {
        principal: Principal { id: "owner".into(), kind: PrincipalKind::Owner },
        scopes: vec![ScopeRef { kind: ScopeKind::Session, id: "session-1".into() }],
        is_subagent: false, agent_id: None, cwd: None, roles: vec!["media-admin".into()],
    }
}

fn admin_ctx(request_id: &str) -> CallCtx {
    CallCtx { actor: actor(), purpose: CallPurpose::Admin, request_id: request_id.into(), deadline: None, signal: None }
}

fn admin_ctx_with_signal(request_id: &str, signal: CancelSignal) -> CallCtx {
    CallCtx { actor: actor(), purpose: CallPurpose::Admin, request_id: request_id.into(), deadline: None, signal: Some(signal) }
}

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

struct Opened { dir: PathBuf, source: PathBuf, core: MediaCore, media_id: String }

fn open_with(port: Option<Arc<dyn HostInferPort>>) -> Opened {
    let dir = temp_dir();
    let db = dir.join("media.sqlite");
    let source = dir.join("tiny.mkv");
    fs::copy(fixture("tiny-2s.mkv"), &source).unwrap();
    let mut config = MediaCoreConfig::new(&db);
    config.host_infer = port;
    let core = MediaCore::open_with_config(config).expect("open media core");
    let opened = core.open_media(MediaOpenRequest { recon_opt_out: None,  recon: None, source: MediaSourceRequest::LocalPath { locator: source.to_string_lossy().into() } }, media_ctx(&source, "embed-open")).expect("open media");
    Opened { dir, source, core, media_id: opened.media_id }
}

fn append_transcript(opened: &Opened, text: &str, start_ms: i64, end_ms: i64) -> String {
    let conn = rusqlite::Connection::open(opened.dir.join("media.sqlite")).unwrap();
    let stream_id: String = conn.query_row("SELECT stream_id FROM media_streams WHERE media_id=?1 AND kind='audio' ORDER BY stream_index LIMIT 1", [&opened.media_id], |row| row.get(0)).unwrap();
    drop(conn);
    opened.core.append_evidence(AppendEvidence {
        media_id: opened.media_id.clone(), stream_id, modality: "speech".into(), kind: "transcript".into(),
        timing: EvidenceTiming::Interval { start_ms: start_ms as u64, end_ms: end_ms as u64 }, text: Some(text.into()),
        payload: json!({"confidenceCalibrated": false}), confidence: 0.0, basis: "observed".into(),
        analyzer_id: "fixture-asr".into(), analyzer_version: "1".into(), analyzer_model: Some("fixture".into()),
        run_id: "run_fixture".into(), params_hash: "a".repeat(64),
    }).expect("append transcript evidence")
}

fn embedding_model() -> MediaEmbeddingModelInfo {
    let mut model = MediaEmbeddingModelInfo {
        id: "fake-embed-v1".into(), version: "1".into(), model: "fixture-embed".into(), model_version: "1".into(),
        model_sha256: None, dimension: 4, text_version: "test-text-v1".into(), dtype: "f32".into(),
        provider: "fake-host".into(), backend: "cpu".into(), batch_size: 4, embedding_key: String::new(),
    };
    model.embedding_key = media_embedding_identity_key(&model);
    model
}

fn vector_for(text: &str) -> Vec<f64> {
    if text.to_lowercase().contains("music") { vec![1.0, 0.0, 0.0, 0.0] } else { vec![0.0, 1.0, 0.0, 0.0] }
}

struct EmbedPort<F> {
    calls: Arc<AtomicU64>,
    inputs: Arc<Mutex<Vec<Value>>>,
    handler: F,
}

impl<F> HostInferPort for EmbedPort<F>
where F: Fn(&HostInferCall, &CallCtx) -> MediaResult<Value> + Send + Sync {
    fn infer(&self, call: HostInferCall, ctx: &CallCtx) -> MediaResult<Value> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.inputs.lock().unwrap().push(call.input.clone());
        (self.handler)(&call, ctx)
    }
}

fn embed_port<F>(handler: F) -> (Arc<dyn HostInferPort>, Arc<AtomicU64>, Arc<Mutex<Vec<Value>>>)
where F: Fn(&HostInferCall, &CallCtx) -> MediaResult<Value> + Send + Sync + 'static {
    let calls = Arc::new(AtomicU64::new(0));
    let inputs = Arc::new(Mutex::new(Vec::new()));
    let port = Arc::new(EmbedPort { calls: calls.clone(), inputs: inputs.clone(), handler });
    (port, calls, inputs)
}

fn embedding_request(media_id: &str, action: IndexAction) -> IndexRequest {
    IndexRequest { media_id: media_id.to_string(), index: IndexKind::Embedding, action }
}

fn search_request(media_id: &str, query: &str, mode: MediaSearchMode) -> MediaSearchRequest {
    MediaSearchRequest {
        media_id: media_id.to_string(), query: query.to_string(), range: None, modalities: None,
        speaker_id: None, label: None, limit: None, max_chars: None, mode: Some(mode),
    }
}

fn derived_counts_at(db: &Path, media_id: &str) -> (i64, i64) {
    let conn = rusqlite::Connection::open(db).unwrap();
    let meta: i64 = conn.query_row("SELECT count(*) FROM media_embedding_index_meta WHERE media_id=?1", [media_id], |row| row.get(0)).unwrap();
    let vectors: i64 = conn.query_row("SELECT count(*) FROM media_embedding_vectors WHERE media_id=?1", [media_id], |row| row.get(0)).unwrap();
    (meta, vectors)
}

fn derived_counts(opened: &Opened) -> (i64, i64) {
    derived_counts_at(&opened.dir.join("media.sqlite"), &opened.media_id)
}

#[test]
fn embedding_index_rebuilds_from_host_port_and_hybrid_search_uses_host_query_embedding() {
    let model = embedding_model();
    let handler_model = model.clone();
    let (port, calls, inputs) = embed_port(move |call, _ctx| {
        assert_eq!(call.operation, HostInferOperation::Embed);
        let texts: Vec<String> = call.input["texts"].as_array().expect("texts").iter().map(|value| value.as_str().expect("text").to_string()).collect();
        let vectors: Vec<Vec<f64>> = texts.iter().map(|text| vector_for(text)).collect();
        Ok(json!({"model": handler_model.clone(), "vectors": vectors}))
    });
    let opened = open_with(Some(port));
    append_transcript(&opened, "quiet forest morning", 0, 800);
    append_transcript(&opened, "loud music performance with drums", 800, 1600);

    let status = opened.core.index_admin_with_ctx(&embedding_request(&opened.media_id, IndexAction::Status), &index_admin_ctx()).expect("embedding status");
    assert_eq!(status.state, "missing");
    let before = opened.core.search_with_host_embedding(search_request(&opened.media_id, "music", MediaSearchMode::Hybrid), media_ctx(&opened.source, "embed-search-before")).expect("search before rebuild");
    assert_eq!(before.effective_mode, MediaSearchMode::Lexical, "no embedding index degrades honestly to lexical");
    assert!(before.degraded.iter().any(|reason| reason == "embedding_index_unavailable"), "degraded={:?}", before.degraded);
    assert_eq!(calls.load(Ordering::SeqCst), 1, "query embedding was generated through the host port before index lookup");

    let rebuild = opened.core.index_admin_with_ctx(&embedding_request(&opened.media_id, IndexAction::Rebuild), &admin_ctx("embed-rebuild-1")).expect("embedding rebuild");
    assert!(rebuild.ok, "rebuild={rebuild:?}");
    assert!(rebuild.rebuilt);
    assert_eq!(rebuild.state, "ready");
    assert_eq!(calls.load(Ordering::SeqCst), 2, "one embed call for all rebuild documents");
    {
        let recorded = inputs.lock().unwrap();
        assert_eq!(recorded.len(), 2);
        assert_eq!(recorded[1]["task"], "media_embedding");
        assert_eq!(recorded[1]["schemaVersion"], 1);
        assert_eq!(recorded[1]["mediaId"], opened.media_id);
        let texts: Vec<&str> = recorded[1]["texts"].as_array().unwrap().iter().map(|value| value.as_str().unwrap()).collect();
        assert_eq!(texts.len(), 2);
        assert!(texts.contains(&"quiet forest morning"));
        assert!(texts.contains(&"loud music performance with drums"));
        assert_eq!(recorded[0]["task"], "media_query_embedding");
        assert_eq!(recorded[0]["texts"], json!(["music"]));
    }
    assert_eq!(derived_counts(&opened), (1, 2), "meta + one vector per embedding document");
    {
        let conn = rusqlite::Connection::open(opened.dir.join("media.sqlite")).unwrap();
        let model_json: String = conn.query_row("SELECT model_json FROM media_embedding_index_meta WHERE media_id=?1", [&opened.media_id], |row| row.get(0)).unwrap();
        let stored: MediaEmbeddingModelInfo = serde_json::from_str(&model_json).unwrap();
        assert_eq!(stored.embedding_key, model.embedding_key);
        let dimensions: Vec<i64> = { let mut stmt = conn.prepare("SELECT dimension FROM media_embedding_vectors WHERE media_id=?1").unwrap(); let rows = stmt.query_map([&opened.media_id], |row| row.get(0)).unwrap(); rows.map(Result::unwrap).collect() };
        assert_eq!(dimensions, vec![4, 4]);
    }

    let search = opened.core.search_with_host_embedding(search_request(&opened.media_id, "music", MediaSearchMode::Hybrid), media_ctx(&opened.source, "embed-search-1")).expect("hybrid search");
    assert_eq!(search.effective_mode, MediaSearchMode::Hybrid, "search={search:?}");
    assert!(search.degraded.is_empty(), "degraded={:?}", search.degraded);
    assert_eq!(calls.load(Ordering::SeqCst), 3, "query embedding supplied by the host port");
    let retrieval = search.retrieval.clone().expect("retrieval details");
    assert!(retrieval.query_embedded);
    assert_eq!(retrieval.effective_mode, MediaSearchMode::Hybrid);
    assert_eq!(retrieval.semantic_candidates, 1);
    assert_eq!(retrieval.embedding_index.as_ref().map(|info| info.state.as_str()), Some("ready"));
    let embedding_index = search.embedding_index.clone().expect("embedding index detail");
    assert_eq!(embedding_index.state, "ready");
    assert_eq!(embedding_index.indexed_documents, 2);
    let top = search.hits.first().expect("at least one hit");
    assert!(top.text.contains("music"), "top hit should be the semantically matching transcript, got {:?}", top.text);
    assert!(top.semantic_score.is_some_and(|score| score > 0.9), "semantic score={:?}", top.semantic_score);
    assert!(top.match_reason.as_deref().is_some_and(|reason| reason.contains("hybrid")), "match reason={:?}", top.match_reason);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);
}

#[test]
fn embedding_rebuild_refuses_unconfigured_and_invalid_host_results_without_derived_writes() {
    // No host inference port: explicit ok:false refusal; search degrades to lexical without a model call.
    let opened = open_with(None);
    append_transcript(&opened, "quiet forest morning", 0, 800);
    let refused = opened.core.index_admin_with_ctx(&embedding_request(&opened.media_id, IndexAction::Rebuild), &index_admin_ctx()).expect("unconfigured rebuild returns an explicit result");
    assert!(!refused.ok);
    assert!(!refused.rebuilt);
    assert_eq!(refused.state, "missing");
    assert!(refused.message.as_deref().is_some_and(|message| message.contains("host inference port")), "message={:?}", refused.message);
    assert_eq!(derived_counts(&opened), (0, 0));
    let lexical = opened.core.search_with_host_embedding(search_request(&opened.media_id, "music", MediaSearchMode::Hybrid), media_ctx(&opened.source, "embed-search-no-port")).expect("no-port search degrades to lexical");
    assert_eq!(lexical.effective_mode, MediaSearchMode::Lexical);
    assert!(lexical.degraded.iter().any(|reason| reason == "embedding_not_configured"), "degraded={:?}", lexical.degraded);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);

    // Invalid embedding identity / wrong vector shape fails closed with no partial derived rows.
    for bad_output in [
        json!({"model": {"id":"bad","version":"1","model":"bad","modelVersion":"1","modelSha256":null,"dimension":4,"textVersion":"v1","dtype":"f32","provider":"fake","backend":"cpu","batchSize":1,"embeddingKey":"not-the-identity-key"}, "vectors": [[1.0,0.0,0.0,0.0]]}),
        json!({"model": embedding_model(), "vectors": [[1.0, 0.0]]}),
        json!({"model": embedding_model(), "vectors": []}),
        json!({"model": embedding_model(), "vectors": [[1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, 0.0]]}),
    ] {
        let bad_for_closure = bad_output.clone();
        let (port, _, _) = embed_port(move |_call, _ctx| Ok(bad_for_closure.clone()));
        let opened = open_with(Some(port));
        append_transcript(&opened, "quiet forest morning", 0, 800);
        let error = opened.core.index_admin_with_ctx(&embedding_request(&opened.media_id, IndexAction::Rebuild), &index_admin_ctx()).expect_err("invalid host embedding output fails closed");
        assert_eq!(error.code, DomainErrorCode::MediaAnalysisFailed, "bad output: {bad_output}");
        assert_eq!(derived_counts(&opened), (0, 0), "no partially written vector rows");
        drop(opened.core);
        let _ = fs::remove_dir_all(&opened.dir);
    }

    // A real host port failure keeps its stable code and writes nothing.
    let (failing_port, _, _) = embed_port(|_call, _ctx| Err(MediaError::new(DomainErrorCode::HostPortFailed, "host inference failed")));
    let opened = open_with(Some(failing_port));
    append_transcript(&opened, "quiet forest morning", 0, 800);
    let error = opened.core.index_admin_with_ctx(&embedding_request(&opened.media_id, IndexAction::Rebuild), &index_admin_ctx()).expect_err("host port failure propagates");
    assert_eq!(error.code, DomainErrorCode::HostPortFailed);
    assert_eq!(derived_counts(&opened), (0, 0));
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);
}

#[test]
fn embedding_rebuild_cancellation_aborts_the_host_inference_and_writes_no_derived_rows() {
    let (started_tx, started_rx) = mpsc::channel();
    let started_tx = Mutex::new(started_tx);
    let (port, calls, _) = embed_port(move |_call, ctx| {
        let _ = started_tx.lock().unwrap().send(());
        loop {
            if ctx.is_cancelled() { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled")); }
            thread::sleep(Duration::from_millis(5));
        }
    });
    let opened = open_with(Some(port));
    append_transcript(&opened, "quiet forest morning", 0, 800);
    let db = opened.dir.join("media.sqlite");
    let media_id = opened.media_id.clone();
    let core = Arc::new(opened.core);
    let signal = CancelSignal::new();
    let request = embedding_request(&opened.media_id, IndexAction::Rebuild);
    let ctx = admin_ctx_with_signal("embed-cancel-1", signal.clone());
    let run_core = core.clone();
    let handle = thread::spawn(move || run_core.index_admin_with_ctx(&request, &ctx));
    started_rx.recv_timeout(Duration::from_secs(10)).expect("embedding host call started");
    signal.cancel();
    let error = handle.join().unwrap().expect_err("cancelled embedding rebuild is interrupted");
    assert_eq!(error.code, DomainErrorCode::MediaCancelled);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(derived_counts_at(&db, &media_id), (0, 0), "cancelled embedding generation writes no derived rows");
    drop(core);
    let _ = fs::remove_dir_all(&opened.dir);
}
