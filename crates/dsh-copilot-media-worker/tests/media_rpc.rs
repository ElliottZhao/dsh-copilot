use std::fs;
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::Duration;

use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_media_worker::protocol::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

static NEXT: AtomicU64 = AtomicU64::new(1);
const TOKEN: &str = "0123456789abcdef0123456789abcdef";

struct Harness { child: Child, stdin: ChildStdin, frames: Receiver<Frame> }
impl Harness {
    fn spawn(db: &Path) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_dsh-copilot-media-worker"))
            .env("DSH_MEDIA_WORKER_TOKEN", TOKEN).env("DSH_MEDIA_WORKER_TEST_HOOKS", "0").env("DSH_MEDIA_DB_PATH", db)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().expect("spawn worker");
        let stdin = child.stdin.take().unwrap(); let stdout = child.stdout.take().unwrap();
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || { let mut reader = BufReader::new(stdout); while let Ok(Some(frame)) = read_frame(&mut reader, DEFAULT_MAX_FRAME_BYTES) { if tx.send(frame).is_err() { break; } } });
        let mut harness = Self { child, stdin, frames: rx };
        harness.send(&WireMessage::Hello(Hello { token: TOKEN.into(), protocol_min: 1, protocol_max: 1, schema_version: SCHEMA_VERSION, capabilities: vec!["status".into(),"ping".into(),"media".into(),"credit".into(),"artifacts".into()], required_capabilities: vec!["status".into(),"ping".into()], client: None }));
        match harness.message() { WireMessage::Ready(ready) => assert!(ready.capabilities.contains(&"media".to_string())), other => panic!("expected ready: {other:?}") }
        harness
    }
    fn send(&mut self, message: &WireMessage) { let bytes = encode_message(message, DEFAULT_MAX_FRAME_BYTES).unwrap(); self.stdin.write_all(&bytes).unwrap(); self.stdin.flush().unwrap(); }
    fn message(&self) -> WireMessage { let frame = self.frames.recv_timeout(Duration::from_secs(10)).expect("worker frame"); decode_cbor(&frame.payload).expect("decode") }
    fn request(&mut self, req: Req) -> WireMessage { self.send(&WireMessage::Req(req)); loop { match self.message() { WireMessage::Event(_) => continue, m @ (WireMessage::Done(_) | WireMessage::Fail(_)) => return m, other => panic!("unexpected response: {other:?}") } } }
    fn done(&mut self, req: Req) -> Value { match self.request(req) { WireMessage::Done(done) => done.result, other => panic!("expected done: {other:?}") } }
    fn fail(&mut self, req: Req) -> dsh_copilot_contracts::error::DomainErrorInfo { match self.request(req) { WireMessage::Fail(fail) => fail.error, other => panic!("expected fail: {other:?}") } }
    fn close(mut self) { drop(self.stdin); let deadline = std::time::Instant::now() + Duration::from_secs(5); loop { if self.child.try_wait().unwrap().is_some() { break; } if std::time::Instant::now() > deadline { let _ = self.child.kill(); panic!("worker did not exit"); } thread::sleep(Duration::from_millis(10)); } }
}

fn temp_dir() -> PathBuf { let dir = std::env::temp_dir().join(format!("dsh-media-rpc-test-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed))); let _ = fs::remove_dir_all(&dir); fs::create_dir_all(&dir).unwrap(); dir }
fn fixture(name: &str) -> PathBuf { Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join(name) }
fn ctx(path: Option<&Path>, request_id: &str) -> Value {
    let inputs = match path { Some(path) => { let value = path.to_string_lossy().to_string(); vec![json!({"kind":"local_path","locator":value,"hostPath":value,"displayName":"fixture"})] }, None => vec![] };
    json!({ "actor": { "principal": { "id": "owner", "kind": "owner" }, "scopes": [{"kind":"session","id":"session-1"}], "isSubagent": false, "roles": ["media-user"] }, "purpose": "tool", "requestId": request_id, "turnId": "turn-1", "inputs": inputs, "imageCapability": "supported" })
}
fn req(id: ReqId, method: &str, params: Value, job_id: Option<&str>, idempotency_key: Option<&str>, deadline_ms: Option<u64>) -> Req { Req { id, method: method.into(), params: Some(params), job_id: job_id.map(str::to_string), deadline_ms, idempotency_key: idempotency_key.map(str::to_string) } }
fn media_params(input: Value, ctx: Value) -> Value { json!({ "input": input, "ctx": ctx }) }

#[test]
fn media_open_overview_read_inspect_and_artifact_pull_work_through_the_real_worker() {
    let dir = temp_dir(); let db = dir.join("media.sqlite"); let source = dir.join("tiny.mkv"); fs::copy(fixture("tiny-2s.mkv"), &source).unwrap();
    let mut harness = Harness::spawn(&db);
    let opened = harness.done(req(1, "media.open", media_params(json!({"source":{"kind":"local_path","locator":source.to_string_lossy()}}), ctx(Some(&source), "rpc-open-1")), None, Some("idem-open-1"), None));
    let media_id = opened["mediaId"].as_str().unwrap().to_string(); assert!(media_id.starts_with("med_")); assert_eq!(opened["status"], "opened"); assert_eq!(opened["contentHash"].as_str().unwrap().len(), 64);
    assert!(!opened.to_string().contains(source.to_string_lossy().as_ref()));
    let overview = harness.done(req(2, "media.overview", media_params(json!({"mediaId":media_id}), ctx(None, "rpc-overview-1")), None, None, None));
    assert_eq!(overview["mediaId"], media_id); assert!(overview["durationMs"].as_u64().unwrap() >= 2000); assert!(overview["coverage"].is_object());
    let read = harness.done(req(3, "media.read", media_params(json!({"mediaId":media_id,"limit":1}), ctx(None, "rpc-read-1")), None, Some("idem-read-1"), None));
    assert_eq!(read["returned"], 1); assert!(read["items"].as_array().unwrap().len() == 1);
    let inspect_result = harness.done(req(4, "media.inspect", media_params(json!({"mediaId":media_id,"range":{"startMs":0,"endMs":1500},"fps":1,"resolution":"80x60"}), ctx(Some(&source), "rpc-inspect-1")), Some("job-rpc-inspect-1"), Some("idem-inspect-1"), None));
    assert_eq!(inspect_result["status"], "ok"); let frames = inspect_result["frames"].as_array().unwrap(); assert!(!frames.is_empty());
    let artifact = &frames[0]["artifact"]; let artifact_id = artifact["artifactId"].as_str().unwrap(); let expected = artifact["bytes"].as_u64().unwrap(); let expected_sha = artifact["sha256"].as_str().unwrap().to_string();
    harness.send(&WireMessage::Credit(Credit { job_id: "job-rpc-inspect-1".into(), events: 0, bytes: 1_000_000 }));
    harness.send(&WireMessage::Pull(Pull { id: 5, job_id: "job-rpc-inspect-1".into(), artifact_id: artifact_id.into(), offset: 0, max_bytes: 512 * 1024, deadline_ms: None }));
    let bytes = match harness.message() { WireMessage::Blob(blob) => { assert_eq!(blob.offset, 0); assert_eq!(blob.total_bytes, expected); assert_eq!(blob.data.len() as u64, expected); assert!(blob.eof); blob.data }, other => panic!("expected blob: {other:?}") };
    let digest = Sha256::digest(&bytes); let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect(); assert_eq!(hex, expected_sha); assert!(bytes.starts_with(&[0xff, 0xd8]));
    let read_after = harness.done(req(6, "media.read", media_params(json!({"mediaId":media_id,"limit":2}), ctx(None, "rpc-read-2")), None, Some("idem-read-2"), None));
    assert!(read_after["items"].as_array().unwrap().iter().any(|item| item["modality"] == "visual"));
    harness.close(); let _ = fs::remove_dir_all(&dir);
}

#[test]
fn media_rpc_enforces_idempotency_authorization_and_maps_timeout_without_losing_evidence() {
    let dir = temp_dir(); let db = dir.join("media.sqlite"); let source = dir.join("tiny.mkv"); fs::copy(fixture("tiny-2s.mkv"), &source).unwrap();
    let mut harness = Harness::spawn(&db);
    let opened = harness.done(req(1, "media.open", media_params(json!({"source":{"kind":"local_path","locator":source.to_string_lossy()}}), ctx(Some(&source), "rpc-open-2")), None, Some("idem-open-2"), None));
    let media_id = opened["mediaId"].as_str().unwrap();
    let denied = harness.fail(req(2, "media.open", media_params(json!({"source":{"kind":"local_path","locator":source.to_string_lossy()}}), ctx(None, "rpc-open-denied")), None, Some("idem-denied"), None));
    assert_eq!(denied.code, DomainErrorCode::MediaSourceUnauthorized); assert!(!denied.message.contains(source.to_string_lossy().as_ref()));
    let invalid = harness.fail(req(3, "media.read", media_params(json!({"mediaId":media_id}), ctx(None, "rpc-read-no-key")), None, None, None));
    assert_eq!(invalid.code, DomainErrorCode::MediaInvalidInput);
    let before = harness.done(req(4, "media.read", media_params(json!({"mediaId":media_id,"limit":5}), ctx(None, "rpc-read-before-timeout")), None, Some("idem-read-before"), None));
    assert!(before["returned"].as_u64().unwrap() >= 1);
    let timeout = harness.fail(req(5, "media.inspect", media_params(json!({"mediaId":media_id,"range":{"startMs":0,"endMs":1500},"fps":1,"resolution":"80x60"}), ctx(Some(&source), "rpc-inspect-timeout")), None, Some("idem-inspect-timeout"), Some(0)));
    assert!(matches!(timeout.code, DomainErrorCode::MediaTimeout | DomainErrorCode::DeadlineExceeded), "unexpected timeout code: {:?}", timeout.code);
    let after = harness.done(req(6, "media.read", media_params(json!({"mediaId":media_id,"limit":5}), ctx(None, "rpc-read-after-timeout")), None, Some("idem-read-after"), None));
    assert_eq!(after["returned"], before["returned"], "timeout must not drop committed evidence");
    let pong = harness.done(req(7, "ping", json!({"echo":"still-healthy"}), None, None, None)); assert_eq!(pong["echo"], "still-healthy");
    harness.close(); let _ = fs::remove_dir_all(&dir);
}


#[test]
fn media_method_golden_matches_protocol_constants_and_versions() {
    let golden: Value = serde_json::from_str(include_str!("media-methods-v1.json")).unwrap();
    assert_eq!(golden["protocolVersion"], PROTOCOL_VERSION);
    assert_eq!(golden["schemaVersion"], SCHEMA_VERSION);
    assert_eq!(golden["mediaContractVersion"], 1);
    let methods = golden["methods"].as_array().unwrap();
    let names: Vec<&str> = methods.iter().map(|entry| entry["name"].as_str().unwrap()).collect();
    assert_eq!(names, MEDIA_METHODS.to_vec());
    for method in methods {
        let name = method["name"].as_str().unwrap();
        let requires_key = method["requiresIdempotencyKey"].as_bool().unwrap();
        assert_eq!(requires_key, matches!(name, "media.open" | "media.read" | "media.inspect" | "media.search.index" | "media.search.consistency" | "media.search.embedding"));
    }
}


#[test]
fn media_rpc_cancel_stops_inflight_ffmpeg_and_keeps_existing_evidence_readable() {
    let dir = temp_dir(); let db = dir.join("media.sqlite"); let source = dir.join("large.mkv"); fs::copy(fixture("large-2s.mkv"), &source).unwrap();
    let mut harness = Harness::spawn(&db);
    let opened = harness.done(req(1, "media.open", media_params(json!({"source":{"kind":"local_path","locator":source.to_string_lossy()}}), ctx(Some(&source), "rpc-cancel-open")), None, Some("idem-cancel-open"), None));
    let media_id = opened["mediaId"].as_str().unwrap();
    let before = harness.done(req(2, "media.read", media_params(json!({"mediaId":media_id,"limit":10}), ctx(None, "rpc-cancel-read-before")), None, Some("idem-cancel-read-before"), None));
    let before_returned = before["returned"].as_u64().unwrap();
    assert!(before_returned >= 1);
    harness.send(&WireMessage::Req(req(3, "media.inspect", media_params(json!({"mediaId":media_id,"range":{"startMs":0,"endMs":2000},"fps":12,"resolution":"1280x720"}), ctx(Some(&source), "rpc-cancel-inspect")), Some("job-cancel-inspect"), Some("idem-cancel-inspect"), None)));
    harness.send(&WireMessage::Cancel(Cancel { id: Some(3), job_id: Some("job-cancel-inspect".into()), reason: Some("test".into()) }));
    let terminal = loop { match harness.message() { WireMessage::Event(_) => continue, m @ (WireMessage::Done(_) | WireMessage::Fail(_)) => break m, other => panic!("unexpected frame: {other:?}") } };
    match terminal {
        WireMessage::Fail(fail) => assert!(matches!(fail.error.code, DomainErrorCode::Cancelled | DomainErrorCode::MediaCancelled), "unexpected cancellation code: {:?}", fail.error.code),
        WireMessage::Done(_) => panic!("inspection completed before the cancellation was observed; test fixture is too fast to be deterministic"),
        _ => unreachable!(),
    }
    let after = harness.done(req(4, "media.read", media_params(json!({"mediaId":media_id,"limit":10}), ctx(None, "rpc-cancel-read-after")), None, Some("idem-cancel-read-after"), None));
    assert!(after["returned"].as_u64().unwrap() >= before_returned, "cancel must not lose committed evidence");
    harness.close(); let _ = fs::remove_dir_all(&dir);
}

#[test]
fn media_search_index_consistency_and_embedding_methods_work_through_the_real_worker() {
    let dir = temp_dir(); let db = dir.join("media.sqlite"); let source = dir.join("tiny.mkv"); fs::copy(fixture("tiny-2s.mkv"), &source).unwrap();
    let mut harness = Harness::spawn(&db);
    let opened = harness.done(req(1, "media.open", media_params(json!({"source":{"kind":"local_path","locator":source.to_string_lossy()}}), ctx(Some(&source), "rpc-search-open")), None, Some("idem-search-open"), None));
    let media_id = opened["mediaId"].as_str().unwrap().to_string();
    let duration_ms = opened["durationMs"].as_u64().unwrap() as i64;
    let conn = rusqlite::Connection::open(&db).unwrap();
    let stream_id: String = conn.query_row("SELECT stream_id FROM media_streams WHERE media_id=?1 AND kind='audio' ORDER BY stream_index LIMIT 1", [&media_id], |row| row.get(0)).unwrap();
    for (evidence_id, start, end, text) in [("evd_search_1", 0i64, 1000i64, "Apollo mission needle"), ("evd_search_2", 1000i64, 2000i64, "needle second")] {
        conn.execute("INSERT INTO media_evidence(evidence_id, media_id, stream_id, modality, kind, timing_kind, start_ms, end_ms, payload_json, confidence, basis, analyzer_id, analyzer_version, analyzer_model, run_id, params_hash, created_at) VALUES (?1,?2,?3,'speech','transcript','interval',?4,?5,?6,0.9,'observed','fake-speech','1','fake-model','run-1',?7,'2026-01-01T00:00:00.000Z')",
            rusqlite::params![evidence_id, media_id, stream_id, start, end, json!({"text": text}).to_string(), "0".repeat(64)]).unwrap();
    }
    conn.execute("INSERT INTO media_coverage(coverage_id, media_id, stream_id, coverage_kind, modality, start_ms, end_ms, strategy, analyzer_id, analyzer_version, updated_at) VALUES ('cov-search-1',?1,?2,'analyzed','speech',0,?3,'local_speech_segments:fake:1','fake','1','2026-01-01T00:00:00.000Z')", rusqlite::params![media_id, stream_id, duration_ms]).unwrap();
    drop(conn);

    let first = harness.done(req(2, "media.search", media_params(json!({"mediaId": media_id, "query": "needle"}), ctx(None, "rpc-search-1")), None, None, None));
    assert_eq!(first["status"], "ok");
    assert_eq!(first["returned"], 2);
    assert_eq!(first["hits"][0]["evidenceId"], "evd_search_1");
    assert_eq!(first["hits"][0]["score"], 0.92);
    assert_eq!(first["index"]["state"], "rebuilt");
    assert_eq!(first["retrieval"]["effectiveMode"], "lexical");
    assert_eq!(first["retrieval"]["degradedReasons"][0], "embedding_not_configured");
    assert_eq!(first["coverage"]["complete"], true);
    let second = harness.done(req(3, "media.search", media_params(json!({"mediaId": media_id, "query": "needle"}), ctx(None, "rpc-search-2")), None, None, None));
    assert_eq!(second["index"]["state"], "ready");

    let status = harness.done(req(4, "media.search.index", media_params(json!({"mediaId": media_id, "index": "search", "action": "status"}), ctx(None, "rpc-search-index-status")), None, Some("idem-search-index-status"), None));
    assert_eq!(status["state"], "ready");
    let no_key = harness.fail(req(5, "media.search.index", media_params(json!({"mediaId": media_id, "index": "search", "action": "drop"}), ctx(None, "rpc-search-index-nokey")), None, None, None));
    assert_eq!(no_key.code, DomainErrorCode::MediaInvalidInput);
    let dropped = harness.done(req(6, "media.search.index", media_params(json!({"mediaId": media_id, "index": "search", "action": "drop"}), ctx(None, "rpc-search-index-drop")), None, Some("idem-search-index-drop"), None));
    assert_eq!(dropped["dropped"], true);
    let missing = harness.done(req(7, "media.search.consistency", media_params(json!({"action": "check"}), ctx(None, "rpc-search-consistency-check")), None, Some("idem-search-consistency-check"), None));
    assert_eq!(missing["healthy"], false);
    let repaired = harness.done(req(8, "media.search.consistency", media_params(json!({"action": "repair"}), ctx(None, "rpc-search-consistency-repair")), None, Some("idem-search-consistency-repair"), None));
    assert_eq!(repaired["rebuiltIndexes"][0], media_id);
    let after = harness.done(req(9, "media.search.consistency", media_params(json!({"action": "check"}), ctx(None, "rpc-search-consistency-check-2")), None, Some("idem-search-consistency-check-2"), None));
    assert_eq!(after["healthy"], true);

    // Host-supplied embedding identity + query vector enables semantic/hybrid ranking through the protocol.
    let mut model = json!({"id": "fake-embed", "version": "1", "model": "fake-model", "modelVersion": "v1", "modelSha256": null, "dimension": 4, "textVersion": "text-v1", "dtype": "q8", "provider": "fake", "backend": "cpu", "batchSize": 4, "embeddingKey": ""});
    let mut identity: dsh_copilot_contracts::media::MediaEmbeddingModelInfo = serde_json::from_value(model.clone()).unwrap();
    identity.embedding_key = dsh_copilot_media_worker::media::search::embedding::media_embedding_identity_key(&identity);
    model = serde_json::to_value(&identity).unwrap();
    let stored = harness.done(req(10, "media.search.embedding", media_params(json!({"mediaId": media_id, "model": model, "vectors": [{"evidenceId": "evd_search_1", "vector": [1.0, 0.0, 0.0, 0.0]}, {"evidenceId": "evd_search_2", "vector": [0.0, 1.0, 0.0, 0.0]}]}), ctx(None, "rpc-search-embedding")), None, Some("idem-search-embedding"), None));
    assert_eq!(stored["indexedDocuments"], 2);
    let semantic = harness.done(req(11, "media.search", json!({"input": {"mediaId": media_id, "query": "zzz", "mode": "semantic"}, "ctx": ctx(None, "rpc-search-semantic"), "embedding": {"model": model, "queryVector": [0.0, 1.0, 0.0, 0.0]}}), None, None, None));
    assert_eq!(semantic["retrieval"]["effectiveMode"], "semantic");
    assert_eq!(semantic["returned"], 1);
    assert_eq!(semantic["hits"][0]["evidenceId"], "evd_search_2");
    assert_eq!(semantic["hits"][0]["semanticCosine"], 1.0);
    harness.close(); let _ = fs::remove_dir_all(&dir);
}

#[test]
fn media_admin_analyze_emits_credited_progress_events_when_the_host_supplies_a_job_id() {
    let dir = temp_dir(); let db = dir.join("media.sqlite"); let source = dir.join("tiny.mkv"); fs::copy(fixture("tiny-2s.mkv"), &source).unwrap();
    let mut harness = Harness::spawn(&db);
    let opened = harness.done(req(1, "media.open", media_params(json!({"source":{"kind":"local_path","locator":source.to_string_lossy()}}), ctx(Some(&source), "rpc-admin-open")), None, Some("idem-admin-open"), None));
    let media_id = opened["mediaId"].as_str().unwrap().to_string();
    let admin_ctx = json!({ "actor": { "principal": { "id": "owner", "kind": "owner" }, "scopes": [{"kind":"session","id":"session-1"}], "isSubagent": false, "roles": ["media-admin"] }, "purpose": "admin", "requestId": "rpc-admin-analyze-1" });
    let request = req(2, "media.admin.analyze", media_params(json!({"action":"rerun","target":"light","mediaId": media_id}), admin_ctx), Some("job-admin-analyze-1"), Some("idem-admin-analyze-1"), None);
    harness.send(&WireMessage::Req(request));
    harness.send(&WireMessage::Credit(Credit { job_id: "job-admin-analyze-1".into(), events: 16, bytes: 1_000_000 }));
    let mut events = Vec::new();
    let mut accepted = false;
    let result = loop {
        match harness.message() {
            WireMessage::Accepted(accepted_frame) => {
                assert_eq!(accepted_frame.id, 2);
                assert_eq!(accepted_frame.job_id, "job-admin-analyze-1");
                accepted = true;
            }
            WireMessage::Event(event) => {
                assert_eq!(event.id, 2);
                assert_eq!(event.job_id, "job-admin-analyze-1");
                events.push(event);
            }
            WireMessage::Done(done) => break done.result,
            WireMessage::Fail(failure) => panic!("admin analyze failed: {:?}", failure.error),
            other => panic!("unexpected frame: {other:?}"),
        }
    };
    assert!(accepted, "analyze with a host jobId is accepted before progress events");
    assert!(!events.is_empty(), "analysis should emit real progress events when the host granted credit");
    for (index, event) in events.iter().enumerate() {
        assert_eq!(event.seq as usize, index + 1);
        assert_eq!(event.data["kind"], "light_analysis");
        assert!(event.data["taskId"].as_str().unwrap().starts_with("tsk_"));
        assert!(event.data["progress"].as_f64().unwrap() >= 0.0);
    }
    let final_event = events.last().unwrap();
    assert_eq!(final_event.data["status"], "complete");
    assert_eq!(final_event.data["progress"].as_f64(), Some(1.0));
    assert_eq!(result["status"], "complete");
    harness.close(); let _ = fs::remove_dir_all(&dir);
}