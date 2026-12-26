//! Round 4 W3: batched host embedding generation (>512 docs and 256 KiB request budget) and the bounded
//! hybrid query-embedding cache keyed by the media embedding index identity.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::media::{
    MediaCallCtx, MediaEmbeddingModelInfo, MediaImageCapability, MediaIndexAdminAction as IndexAction,
    MediaIndexAdminRequest as IndexRequest, MediaIndexKind as IndexKind, MediaInputGrant, MediaInputKind,
    MediaOpenRequest, MediaSearchMode, MediaSearchRequest, MediaSourceRequest,
};
use dsh_copilot_contracts::ports::HostInferOperation;
use dsh_copilot_media_worker::media::search::embedding::media_embedding_identity_key;
use dsh_copilot_media_worker::media::{
    AppendEvidence, EvidenceTiming, HostInferCall, HostInferPort, MediaCore, MediaCoreConfig, MediaResult,
};
use serde_json::{json, Value};

static NEXT: AtomicU64 = AtomicU64::new(1);
fn temp_dir() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("dsh-media-r4-embed-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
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
fn open_fixture(port: Arc<dyn HostInferPort>) -> Opened {
    let dir = temp_dir();
    let db = dir.join("media.sqlite");
    let source = dir.join("tiny.mkv");
    fs::copy(fixture("tiny-2s.mkv"), &source).unwrap();
    let mut config = MediaCoreConfig::new(&db);
    config.host_infer = Some(port);
    config.maintenance_interval_ms = 0;
    let core = MediaCore::open_with_config(config).expect("open media core");
    let opened = core.open_media(MediaOpenRequest { recon_opt_out: None,  recon: None, source: MediaSourceRequest::LocalPath { locator: source.to_string_lossy().into() } }, media_ctx(&source, "embed-open")).expect("open media");
    let conn = rusqlite::Connection::open(&db).unwrap();
    let stream_id: String = conn.query_row("SELECT stream_id FROM media_streams WHERE media_id=?1 AND kind='audio' ORDER BY stream_index LIMIT 1", [&opened.media_id], |row| row.get(0)).unwrap();
    Opened { dir, db, source, core, media_id: opened.media_id, stream_id }
}

fn append_transcript(opened: &Opened, text: &str) -> String {
    opened.core.append_evidence(AppendEvidence {
        media_id: opened.media_id.clone(), stream_id: opened.stream_id.clone(), modality: "speech".into(), kind: "transcript".into(),
        timing: EvidenceTiming::Interval { start_ms: 0, end_ms: 1500 }, text: Some(text.into()),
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

struct EmbedPort<F> { calls: Arc<AtomicU64>, inputs: Arc<Mutex<Vec<Value>>>, handler: F }
impl<F> HostInferPort for EmbedPort<F>
where F: Fn(&HostInferCall) -> MediaResult<Value> + Send + Sync {
    fn infer(&self, call: HostInferCall, _ctx: &CallCtx) -> MediaResult<Value> {
        assert_eq!(call.operation, HostInferOperation::Embed);
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.inputs.lock().unwrap().push(call.input.clone());
        (self.handler)(&call)
    }
}
fn embed_port<F>(handler: F) -> (Arc<dyn HostInferPort>, Arc<AtomicU64>, Arc<Mutex<Vec<Value>>>)
where F: Fn(&HostInferCall) -> MediaResult<Value> + Send + Sync + 'static {
    let calls = Arc::new(AtomicU64::new(0));
    let inputs = Arc::new(Mutex::new(Vec::new()));
    (Arc::new(EmbedPort { calls: calls.clone(), inputs: inputs.clone(), handler }), calls, inputs)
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
fn rebuild_request(media_id: &str) -> IndexRequest {
    IndexRequest { media_id: media_id.into(), index: IndexKind::Embedding, action: IndexAction::Rebuild }
}
fn search_request(media_id: &str, query: &str) -> MediaSearchRequest {
    MediaSearchRequest { media_id: media_id.into(), query: query.into(), range: None, modalities: None, speaker_id: None, label: None, limit: None, max_chars: None, mode: Some(MediaSearchMode::Hybrid) }
}

#[test]
fn embedding_rebuild_batches_more_than_512_documents_respecting_count_and_byte_budgets() {
    let limits = Arc::new(Mutex::new(Vec::<(usize, usize)>::new()));
    let limits_for_closure = limits.clone();
    let (port, calls, inputs) = embed_port(move |call| {
        let texts: Vec<String> = call.input["texts"].as_array().unwrap().iter().map(|value| value.as_str().unwrap().to_string()).collect();
        let bytes = serde_json::to_vec(&call.input).unwrap().len();
        assert!(texts.len() <= 512, "one host request must never carry more than 512 docs (got {})", texts.len());
        assert!(bytes <= 256 * 1024, "one host request must fit the 256 KiB budget (got {bytes})");
        limits_for_closure.lock().unwrap().push((texts.len(), bytes));
        let vectors: Vec<Vec<f64>> = texts.iter().map(|text| vector_for(text)).collect();
        Ok(json!({"model": embedding_model("fixture-embed", 4), "vectors": vectors}))
    });
    let opened = open_fixture(port);
    for index in 0..520 { append_transcript(&opened, &format!("speaker note number {index}")); }
    let rebuilt = opened.core.index_admin_with_ctx(&rebuild_request(&opened.media_id), &admin_ctx("embed-batches-520")).expect("batched rebuild");
    assert!(rebuilt.ok, "rebuilt={rebuilt:?}");
    assert_eq!(rebuilt.state, "ready");
    assert!(rebuilt.rebuilt);
    assert_eq!(calls.load(Ordering::SeqCst), 2, "520 documents need two ordered batches (512 + 8)");
    let limits = limits.lock().unwrap();
    assert_eq!(limits.iter().map(|(count, _)| *count).collect::<Vec<_>>(), vec![512, 8]);
    let batch_texts: Vec<Vec<String>> = inputs.lock().unwrap().iter().map(|input| input["texts"].as_array().unwrap().iter().map(|value| value.as_str().unwrap().to_string()).collect()).collect();
    let mut got: Vec<String> = batch_texts.iter().flatten().cloned().collect();
    let mut expected: Vec<String> = (0..520).map(|index| format!("speaker note number {index}")).collect();
    got.sort();
    expected.sort();
    assert_eq!(got, expected, "every document is embedded exactly once across the ordered batches");
    let conn = rusqlite::Connection::open(&opened.db).unwrap();
    let vectors: i64 = conn.query_row("SELECT count(*) FROM media_embedding_vectors WHERE media_id=?1", [&opened.media_id], |row| row.get(0)).unwrap();
    let document_count: i64 = conn.query_row("SELECT document_count FROM media_embedding_index_meta WHERE media_id=?1", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!((vectors, document_count), (520, 520));
    let ids: i64 = conn.query_row("SELECT count(DISTINCT evidence_id) FROM media_embedding_vectors WHERE media_id=?1", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(ids, 520, "every evidence document receives exactly one vector across batches");
    drop(conn);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);
}

#[test]
fn embedding_rebuild_splits_on_the_256kib_byte_budget_before_reaching_512_documents() {
    let limits = Arc::new(Mutex::new(Vec::<(usize, usize)>::new()));
    let limits_for_closure = limits.clone();
    let (port, calls, _) = embed_port(move |call| {
        let texts: Vec<String> = call.input["texts"].as_array().unwrap().iter().map(|value| value.as_str().unwrap().to_string()).collect();
        let bytes = serde_json::to_vec(&call.input).unwrap().len();
        assert!(texts.len() <= 512);
        assert!(bytes <= 256 * 1024, "serialized request must stay within 256 KiB (got {bytes})");
        limits_for_closure.lock().unwrap().push((texts.len(), bytes));
        let vectors: Vec<Vec<f64>> = texts.iter().map(|text| vector_for(text)).collect();
        Ok(json!({"model": embedding_model("fixture-embed", 4), "vectors": vectors}))
    });
    let opened = open_fixture(port);
    let long = "a".repeat(8000);
    for _ in 0..40 { append_transcript(&opened, &long); }
    let rebuilt = opened.core.index_admin_with_ctx(&rebuild_request(&opened.media_id), &admin_ctx("embed-batches-bytes")).expect("byte-budget batched rebuild");
    assert!(rebuilt.ok, "rebuilt={rebuilt:?}");
    assert_eq!(rebuilt.state, "ready");
    assert_eq!(calls.load(Ordering::SeqCst), 2, "40 x 8000-char documents exceed 256 KiB and must be split into two batches");
    let limits = limits.lock().unwrap();
    assert_eq!(limits.len(), 2);
    assert!(limits.iter().all(|(count, bytes)| *count < 512 && *bytes <= 256 * 1024));
    assert_eq!(limits.iter().map(|(count, _)| *count).sum::<usize>(), 40);
    let conn = rusqlite::Connection::open(&opened.db).unwrap();
    let vectors: i64 = conn.query_row("SELECT count(*) FROM media_embedding_vectors WHERE media_id=?1", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(vectors, 40);
    drop(conn);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);
}

#[test]
fn hybrid_query_embedding_cache_reuses_vectors_until_the_index_identity_changes() {
    let version_two = Arc::new(AtomicBool::new(false));
    let flag = version_two.clone();
    let (port, calls, _) = embed_port(move |call| {
        let model = if flag.load(Ordering::SeqCst) { embedding_model("fixture-embed-v2", 4) } else { embedding_model("fixture-embed", 4) };
        let texts: Vec<String> = call.input["texts"].as_array().unwrap().iter().map(|value| value.as_str().unwrap().to_string()).collect();
        let vectors: Vec<Vec<f64>> = texts.iter().map(|text| vector_for(text)).collect();
        Ok(json!({"model": model, "vectors": vectors}))
    });
    let opened = open_fixture(port);
    append_label(&opened, "Music");
    let rebuilt = opened.core.index_admin_with_ctx(&rebuild_request(&opened.media_id), &admin_ctx("embed-cache-rebuild")).expect("rebuild");
    assert!(rebuilt.ok && rebuilt.state == "ready", "rebuilt={rebuilt:?}");
    assert_eq!(calls.load(Ordering::SeqCst), 1, "one document batch");
    let ctx = media_ctx(&opened.source, "embed-cache-search");
    let first = opened.core.search_with_host_embedding(search_request(&opened.media_id, "Music"), ctx.clone()).expect("first hybrid search");
    assert_eq!(first.effective_mode, MediaSearchMode::Hybrid, "search={first:?}");
    assert!(first.retrieval.as_ref().expect("retrieval").query_embedded);
    assert_eq!(first.retrieval.as_ref().expect("retrieval").semantic_candidates, 1);
    assert_eq!(calls.load(Ordering::SeqCst), 2, "first search embeds the query once");
    let second = opened.core.search_with_host_embedding(search_request(&opened.media_id, "Music"), ctx.clone()).expect("cached hybrid search");
    assert_eq!(second.effective_mode, MediaSearchMode::Hybrid);
    assert!(second.retrieval.as_ref().expect("retrieval").query_embedded);
    assert_eq!(second.retrieval.as_ref().expect("retrieval").semantic_candidates, first.retrieval.as_ref().expect("retrieval").semantic_candidates);
    assert_eq!(second.hits.first().map(|hit| hit.evidence_id.clone()), first.hits.first().map(|hit| hit.evidence_id.clone()));
    assert_eq!(calls.load(Ordering::SeqCst), 2, "an identical hybrid query reuses the cached query vector");
    // A different query is a cache miss and reaches the host port again.
    let other = opened.core.search_with_host_embedding(search_request(&opened.media_id, "Dog"), ctx.clone()).expect("other query");
    assert_eq!(other.effective_mode, MediaSearchMode::Hybrid);
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    // A provider/identity switch changes the embedding model identity on rebuild; the cache key
    // includes the index identity, so the next query must be re-embedded under the new model.
    version_two.store(true, Ordering::SeqCst);
    let rebuilt_v2 = opened.core.index_admin_with_ctx(&rebuild_request(&opened.media_id), &admin_ctx("embed-cache-rebuild-v2")).expect("rebuild v2");
    assert!(rebuilt_v2.ok && rebuilt_v2.state == "ready", "rebuilt={rebuilt_v2:?}");
    assert_eq!(calls.load(Ordering::SeqCst), 4);
    let after_switch = opened.core.search_with_host_embedding(search_request(&opened.media_id, "Music"), ctx.clone()).expect("hybrid search after model switch");
    assert_eq!(after_switch.effective_mode, MediaSearchMode::Hybrid, "search={after_switch:?}");
    assert_eq!(calls.load(Ordering::SeqCst), 5, "query embedding cache is invalidated when the index identity changes");
    let after_switch_again = opened.core.search_with_host_embedding(search_request(&opened.media_id, "Music"), ctx).expect("cached hybrid search after switch");
    assert_eq!(after_switch_again.effective_mode, MediaSearchMode::Hybrid);
    assert_eq!(calls.load(Ordering::SeqCst), 5);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);
}
