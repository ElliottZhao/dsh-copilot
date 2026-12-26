use std::fs;
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::Duration;

use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::core::CallPurpose;
use dsh_copilot_contracts::ports::{HostInferOperation, HostInferResult, HostInferUsage};
use dsh_copilot_media_worker::protocol::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

static NEXT: AtomicU64 = AtomicU64::new(1);
const TOKEN: &str = "0123456789abcdef0123456789abcdef";

struct Harness { child: Child, stdin: ChildStdin, frames: Receiver<Frame> }
impl Harness {
    fn spawn(db: &Path) -> Self {
        Self::spawn_with_capabilities(db, &["status", "ping", "media", "credit", "artifacts", "cancel", "events"])
    }
    fn spawn_with_capabilities(db: &Path, capabilities: &[&str]) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_dsh-copilot-media-worker"))
            .env("DSH_MEDIA_WORKER_TOKEN", TOKEN).env("DSH_MEDIA_WORKER_TEST_HOOKS", "0").env("DSH_MEDIA_DB_PATH", db)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().expect("spawn worker");
        let stdin = child.stdin.take().unwrap(); let stdout = child.stdout.take().unwrap();
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || { let mut reader = BufReader::new(stdout); while let Ok(Some(frame)) = read_frame(&mut reader, DEFAULT_MAX_FRAME_BYTES) { if tx.send(frame).is_err() { break; } } });
        let mut harness = Self { child, stdin, frames: rx };
        harness.send(&WireMessage::Hello(Hello { token: TOKEN.into(), protocol_min: 1, protocol_max: 1, schema_version: SCHEMA_VERSION, capabilities: capabilities.iter().map(|value| value.to_string()).collect(), required_capabilities: vec!["status".into(), "ping".into()], client: None }));
        match harness.message() { WireMessage::Ready(ready) => assert!(ready.capabilities.contains(&"media".to_string())), other => panic!("expected ready: {other:?}") }
        harness
    }
    fn send_req_and_serve_infer(&mut self, request: Req, mut handler: impl FnMut(&InferReq) -> Result<dsh_copilot_contracts::ports::HostInferResult, dsh_copilot_contracts::error::DomainErrorInfo>) -> WireMessage {
        self.send(&WireMessage::Req(request));
        loop {
            match self.message() {
                WireMessage::InferReq(infer) => {
                    match handler(&infer) {
                        Ok(result) => self.send(&WireMessage::InferRes(InferRes { id: infer.id, result })),
                        Err(error) => self.send(&WireMessage::InferFail(InferFail { id: infer.id, error })),
                    }
                }
                WireMessage::Event(_) => continue,
                terminal @ (WireMessage::Done(_) | WireMessage::Fail(_)) => return terminal,
                other => panic!("unexpected worker frame while serving host infer: {other:?}"),
            }
        }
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
    assert_eq!(golden["mediaContractVersion"], dsh_copilot_contracts::version::MEDIA_CONTRACT_VERSION);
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
fn media_rpc_rejects_reads_without_a_live_grant_for_the_callers_lineage() {
    let dir = temp_dir(); let db = dir.join("media.sqlite"); let source = dir.join("tiny.mkv"); fs::copy(fixture("tiny-2s.mkv"), &source).unwrap();
    let mut harness = Harness::spawn(&db);
    let opened = harness.done(req(1, "media.open", media_params(json!({"source":{"kind":"local_path","locator":source.to_string_lossy()}}), ctx(Some(&source), "rpc-grant-open")), None, Some("idem-grant-open"), None));
    let media_id = opened["mediaId"].as_str().unwrap().to_string();

    // A direct RPC caller naming a different live session / principal has no grant.
    let mut foreign = ctx(None, "rpc-grant-foreign");
    foreign["actor"]["principal"]["id"] = json!("intruder");
    foreign["actor"]["scopes"] = json!([{"kind":"session","id":"session-2"}]);
    let denied = harness.fail(req(2, "media.overview", media_params(json!({"mediaId":media_id}), foreign.clone()), None, None, None));
    assert_eq!(denied.code, DomainErrorCode::MediaSourceUnauthorized);
    assert!(!denied.message.contains(&media_id));
    let denied_read = harness.fail(req(3, "media.read", media_params(json!({"mediaId":media_id}), foreign.clone()), None, Some("idem-grant-foreign-read"), None));
    assert_eq!(denied_read.code, DomainErrorCode::MediaSourceUnauthorized);
    let denied_search = harness.fail(req(4, "media.search", media_params(json!({"mediaId":media_id,"query":"needle"}), foreign.clone()), None, None, None));
    assert_eq!(denied_search.code, DomainErrorCode::MediaSourceUnauthorized);
    let denied_inspect = harness.fail(req(5, "media.inspect", media_params(json!({"mediaId":media_id,"range":{"startMs":0,"endMs":1000},"resolution":"80x60"}), foreign.clone()), Some("job-grant-foreign-inspect"), Some("idem-grant-foreign-inspect"), None));
    assert_eq!(denied_inspect.code, DomainErrorCode::MediaSourceUnauthorized);

    // A resumed instance of the same session id is a different lineage until re-provisioned.
    let mut resumed = ctx(None, "rpc-grant-resumed");
    resumed["lineage"] = json!({"sessionId":"session-1","instanceId":"resumed-instance","origin":"resume","parentSessionId":"session-1"});
    let denied_resumed = harness.fail(req(6, "media.overview", media_params(json!({"mediaId":media_id}), resumed.clone()), None, None, None));
    assert_eq!(denied_resumed.code, DomainErrorCode::MediaSourceUnauthorized);

    // Re-providing the same source in that lineage creates a fresh grant.
    let mut resumed_open_ctx = resumed.clone();
    resumed_open_ctx["requestId"] = json!("rpc-grant-resumed-open");
    resumed_open_ctx["inputs"] = json!([{"kind":"local_path","locator":source.to_string_lossy(),"hostPath":source.to_string_lossy(),"displayName":"fixture"}]);
    let resumed_open = harness.done(req(7, "media.open", media_params(json!({"source":{"kind":"local_path","locator":source.to_string_lossy()}}), resumed_open_ctx), None, Some("idem-grant-resumed-open"), None));
    assert_eq!(resumed_open["mediaId"], media_id);
    let _ = resumed_open;
    // The original owner/session lineage still has its grant.
    let ok = harness.done(req(8, "media.overview", media_params(json!({"mediaId":media_id}), ctx(None, "rpc-grant-owner")), None, None, None));
    assert_eq!(ok["mediaId"], media_id);

    // Host-only admin can list and revoke by grant id; after revoke the original lineage is denied.
    let admin = json!({"actor":{"principal":{"id":"owner","kind":"owner"},"scopes":[{"kind":"session","id":"session-1"}],"isSubagent":false,"roles":["media-admin"]},"purpose":"admin","requestId":"rpc-grant-admin"});
    let listed = harness.done(req(9, "media.admin.access", media_params(json!({"action":"list","mediaId":media_id}), admin.clone()), None, Some("idem-admin-list-grants"), None));
    let grants = listed["grants"].as_array().unwrap();
    assert!(grants.len() >= 2, "interactive + job-independent grants are listed");
    let owner_grant = grants.iter().find(|grant| grant["sessionId"] == "session-1" && grant["instanceId"] == "session-1").unwrap();
    let grant_id = owner_grant["grantId"].as_str().unwrap().to_string();
    let revoked = harness.done(req(10, "media.admin.access", media_params(json!({"action":"revoke","grantId":grant_id}), admin), None, Some("idem-admin-revoke-grant"), None));
    assert!(revoked["revoked"].as_u64().unwrap() >= 1);
    let after_revoke = harness.fail(req(11, "media.overview", media_params(json!({"mediaId":media_id}), ctx(None, "rpc-grant-after-revoke")), None, None, None));
    assert_eq!(after_revoke.code, DomainErrorCode::MediaSourceUnauthorized);
    harness.close(); let _ = fs::remove_dir_all(&dir);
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
        let shared: dsh_copilot_contracts::media::MediaAnalysisProgress = serde_json::from_value(event.data.clone()).expect("progress event matches the shared contract");
        assert_eq!(serde_json::to_value(&shared).unwrap(), event.data, "worker progress event is the shared contract shape byte-for-byte");
    }
    let final_event = events.last().unwrap();
    assert_eq!(final_event.data["status"], "complete");
    assert_eq!(final_event.data["progress"].as_f64(), Some(1.0));
    assert_eq!(result["status"], "complete");
    harness.close(); let _ = fs::remove_dir_all(&dir);
}

fn admin_rpc_ctx(request_id: &str) -> Value {
    json!({ "actor": { "principal": { "id": "owner", "kind": "owner" }, "scopes": [{"kind":"session","id":"session-1"}], "isSubagent": false, "roles": ["media-admin"] }, "purpose": "admin", "requestId": request_id })
}

fn embedding_model_json() -> Value {
    let mut model: dsh_copilot_contracts::media::MediaEmbeddingModelInfo = serde_json::from_value(json!({
        "id": "rpc-fake-embed", "version": "1", "model": "fixture-embed", "modelVersion": "v1", "modelSha256": null,
        "dimension": 4, "textVersion": "test-text-v1", "dtype": "f32", "provider": "fake-host", "backend": "cpu",
        "batchSize": 4, "embeddingKey": ""
    })).unwrap();
    model.embedding_key = dsh_copilot_media_worker::media::search::embedding::media_embedding_identity_key(&model);
    serde_json::to_value(&model).unwrap()
}

fn tag_output_json() -> Value {
    json!({"analyzer": {"id": "rpc-fake-tagger", "version": "1", "model": "fixture-tagger"}, "labels": [
        {"label": "Music", "score": 0.9, "startMs": 0, "endMs": 1000},
        {"label": "Dog", "score": 0.3, "startMs": 500, "endMs": 1500}
    ]})
}

fn vector_for_label(text: &str) -> Value {
    if text.to_lowercase().contains("music") { json!([1.0, 0.0, 0.0, 0.0]) } else { json!([0.0, 1.0, 0.0, 0.0]) }
}

#[test]
fn host_infer_capability_drives_tags_embedding_rebuild_and_hybrid_search_through_the_real_worker() {
    let dir = temp_dir(); let db = dir.join("media.sqlite"); let source = dir.join("tiny.mkv"); fs::copy(fixture("tiny-2s.mkv"), &source).unwrap();
    let mut harness = Harness::spawn_with_capabilities(&db, &["status", "ping", "media", "credit", "artifacts", "cancel", "events", "host-infer", "host-infer.classify", "host-infer.embed", "host-infer.complete"]);
    let opened = harness.done(req(1, "media.open", media_params(json!({"source":{"kind":"local_path","locator":source.to_string_lossy()}}), ctx(Some(&source), "rpc-host-infer-open")), None, Some("idem-host-infer-open"), None));
    let media_id = opened["mediaId"].as_str().unwrap().to_string();
    let status = harness.done(req(2, "media.admin.runtime", media_params(json!({"action":"status"}), admin_rpc_ctx("runtime-1")), None, Some("idem-runtime-1"), None));
    assert_eq!(status["tagAvailable"], true);
    assert_eq!(status["semanticSearchAvailable"], true);
    assert_eq!(status["detail"]["capabilities"]["semanticSearch"], true);
    assert_eq!(status["detail"]["capabilities"]["soundMusicLabels"], true);
    assert_eq!(status["detail"]["tag"]["configured"], true);
    assert_eq!(status["detail"]["diarization"]["configured"], true, "host-infer.complete negotiates anonymous diarization");
    assert_eq!(status["detail"]["capabilities"]["speakerDiarization"], true);

    let mut infer_count = 0u64;
    let response = harness.send_req_and_serve_infer(
        req(3, "media.admin.analyze", media_params(json!({"action":"rerun","target":"tags","mediaId":media_id}), admin_rpc_ctx("rpc-tags-analyze")), None, Some("idem-tags-analyze"), None),
        |infer| {
            infer_count += 1;
            assert_eq!(infer.operation, HostInferOperation::Classify);
            assert_eq!(infer.parent_request_id, 3, "inferReq must carry the worker-issued parent request id");
            assert_eq!(infer.input["task"], "media_tag");
            assert_eq!(infer.input["schemaVersion"], 1);
            assert_eq!(infer.ctx.purpose, CallPurpose::Admin);
            assert_eq!(infer.ctx.actor.principal.id, "owner");
            assert!(infer.deadline_ms.unwrap() > 0 && infer.timeout_ms.unwrap() > 0);
            assert!(infer.input.get("hostPath").and_then(Value::as_str).is_some_and(|path| path.ends_with("tiny.mkv")));
            Ok(HostInferResult { output: tag_output_json(), usage: Some(HostInferUsage { input_tokens: Some(12), output_tokens: Some(7) }) })
        },
    );
    let result = match response { WireMessage::Done(done) => done.result, other => panic!("analyze tags failed: {other:?}") };
    assert_eq!(result["ok"], true);
    assert_eq!(result["status"], "complete");
    assert_eq!(result["task"]["kind"], "tag_analysis");
    assert_eq!(infer_count, 1);
    let read = harness.done(req(4, "media.read", media_params(json!({"mediaId":media_id,"modalities":["audio_event","music"],"limit":10}), ctx(None, "rpc-tags-read")), None, Some("idem-tags-read"), None));
    let label_items: Vec<&Value> = read["items"].as_array().unwrap().iter().filter(|item| matches!(item["kind"].as_str(), Some("sound_label") | Some("music_label"))).collect();
    assert_eq!(label_items.len(), 2);
    assert!(label_items.iter().any(|item| item["kind"] == "music_label" && item["text"].as_str().unwrap().contains("Music")));

    let model_json = embedding_model_json();
    let model_for_rebuild = model_json.clone();
    let media_id_for_rebuild = media_id.clone();
    let response = harness.send_req_and_serve_infer(
        req(5, "media.admin.index", media_params(json!({"mediaId": media_id, "index": "embedding", "action": "rebuild"}), admin_rpc_ctx("rpc-embed-rebuild")), None, Some("idem-embed-rebuild"), None),
        move |infer| {
            assert_eq!(infer.operation, HostInferOperation::Embed);
            assert_eq!(infer.parent_request_id, 5);
            assert_eq!(infer.input["task"], "media_embedding");
            assert_eq!(infer.input["mediaId"], media_id_for_rebuild);
            let texts: Vec<String> = infer.input["texts"].as_array().unwrap().iter().map(|value| value.as_str().unwrap().to_string()).collect();
            assert_eq!(texts.len(), 2);
            assert!(texts.contains(&"Music".to_string()) && texts.contains(&"Dog".to_string()));
            let vectors: Vec<Value> = texts.iter().map(|text| vector_for_label(text)).collect();
            Ok(HostInferResult { output: json!({"model": model_for_rebuild, "vectors": vectors}), usage: None })
        },
    );
    let rebuilt = match response { WireMessage::Done(done) => done.result, other => panic!("embedding rebuild failed: {other:?}") };
    assert_eq!(rebuilt["ok"], true, "rebuilt={rebuilt}");
    assert_eq!(rebuilt["state"], "ready");
    assert_eq!(rebuilt["rebuilt"], true);
    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        let meta: i64 = conn.query_row("SELECT count(*) FROM media_embedding_index_meta WHERE media_id=?1", [&media_id], |row| row.get(0)).unwrap();
        let vectors: i64 = conn.query_row("SELECT count(*) FROM media_embedding_vectors WHERE media_id=?1", [&media_id], |row| row.get(0)).unwrap();
        assert_eq!((meta, vectors), (1, 2));
    }

    let model_for_search = model_json.clone();
    let response = harness.send_req_and_serve_infer(
        req(6, "media.search", media_params(json!({"mediaId": media_id, "query": "Music", "mode": "hybrid"}), ctx(None, "rpc-host-search")), None, None, None),
        move |infer| {
            assert_eq!(infer.operation, HostInferOperation::Embed);
            assert_eq!(infer.parent_request_id, 6);
            assert_eq!(infer.input["task"], "media_query_embedding");
            assert_eq!(infer.input["texts"], json!(["Music"]));
            Ok(HostInferResult { output: json!({"model": model_for_search, "vectors": [[1.0, 0.0, 0.0, 0.0]]}), usage: None })
        },
    );
    let search = match response { WireMessage::Done(done) => done.result, other => panic!("hybrid search failed: {other:?}") };
    assert_eq!(search["retrieval"]["effectiveMode"], "hybrid", "search={search}");
    assert_eq!(search["retrieval"]["queryEmbedded"], true);
    assert_eq!(search["retrieval"]["semanticCandidates"], 1);
    assert!(search["degraded"].as_array().unwrap().is_empty());
    assert_eq!(search["embeddingIndex"]["state"], "ready");
    assert_eq!(search["hits"][0]["text"], "Music");
    assert_eq!(search["hits"][0]["semanticCosine"], 1.0);
    assert!(search["hits"][0]["matchReason"].as_str().unwrap().contains("hybrid"));
    harness.close(); let _ = fs::remove_dir_all(&dir);
}

#[test]
fn real_worker_without_host_infer_capability_reports_unavailable_and_refuses_tags_and_embedding_rebuild() {
    let dir = temp_dir(); let db = dir.join("media.sqlite"); let source = dir.join("tiny.mkv"); fs::copy(fixture("tiny-2s.mkv"), &source).unwrap();
    let mut harness = Harness::spawn(&db);
    let opened = harness.done(req(1, "media.open", media_params(json!({"source":{"kind":"local_path","locator":source.to_string_lossy()}}), ctx(Some(&source), "rpc-no-host-open")), None, Some("idem-no-host-open"), None));
    let media_id = opened["mediaId"].as_str().unwrap().to_string();
    let status = harness.done(req(2, "media.admin.runtime", media_params(json!({"action":"status"}), admin_rpc_ctx("runtime-no-host")), None, Some("idem-runtime-no-host"), None));
    assert_eq!(status["tagAvailable"], false);
    assert_eq!(status["semanticSearchAvailable"], false);
    assert_eq!(status["detail"]["capabilities"]["semanticSearch"], false);
    assert_eq!(status["detail"]["tag"]["configured"], false);

    let tags = harness.fail(req(3, "media.admin.analyze", media_params(json!({"action":"rerun","target":"tags","mediaId":media_id}), admin_rpc_ctx("tags-no-host")), None, Some("idem-tags-no-host"), None));
    assert_eq!(tags.code, DomainErrorCode::MediaNotInstalled);
    let rebuild = harness.done(req(4, "media.admin.index", media_params(json!({"mediaId": media_id, "index": "embedding", "action": "rebuild"}), admin_rpc_ctx("embed-no-host")), None, Some("idem-embed-no-host"), None));
    assert_eq!(rebuild["ok"], false);
    assert_eq!(rebuild["state"], "missing");
    assert_eq!(rebuild["rebuilt"], false);
    assert!(rebuild["message"].as_str().unwrap().contains("host inference port"));
    let search = harness.done(req(5, "media.search", media_params(json!({"mediaId": media_id, "query": "needle", "mode": "hybrid"}), ctx(None, "search-no-host")), None, None, None));
    assert_eq!(search["retrieval"]["effectiveMode"], "lexical");
    assert_eq!(search["retrieval"]["degradedReasons"][0], "embedding_not_configured");
    let pong = harness.done(req(6, "ping", json!({"echo":"alive"}), None, None, None));
    assert_eq!(pong["echo"], "alive");
    harness.close(); let _ = fs::remove_dir_all(&dir);
}

#[test]
fn host_infer_cancellation_and_deadline_send_infer_cancel_and_fail_honestly() {
    let dir = temp_dir(); let db = dir.join("media.sqlite"); let source = dir.join("tiny.mkv"); fs::copy(fixture("tiny-2s.mkv"), &source).unwrap();
    let mut harness = Harness::spawn_with_capabilities(&db, &["status", "ping", "media", "credit", "artifacts", "cancel", "events", "host-infer", "host-infer.classify", "host-infer.embed", "host-infer.complete"]);
    let opened = harness.done(req(1, "media.open", media_params(json!({"source":{"kind":"local_path","locator":source.to_string_lossy()}}), ctx(Some(&source), "rpc-cancel-host-open")), None, Some("idem-cancel-host-open"), None));
    let media_id = opened["mediaId"].as_str().unwrap().to_string();

    // Host cancellation of the originating analyze request must cancel the worker's outstanding host inference.
    harness.send(&WireMessage::Req(req(2, "media.admin.analyze", media_params(json!({"action":"rerun","target":"tags","mediaId":media_id}), admin_rpc_ctx("tags-cancel")), None, Some("idem-tags-cancel"), None)));
    let infer = loop {
        match harness.message() {
            WireMessage::InferReq(infer) => break infer,
            WireMessage::Event(_) => continue,
            other => panic!("expected host infer request, got {other:?}"),
        }
    };
    assert_eq!(infer.operation, HostInferOperation::Classify);
    harness.send(&WireMessage::Cancel(Cancel { id: Some(2), job_id: None, reason: Some("test".into()) }));
    let mut saw_infer_cancel = false;
    let mut failure = None;
    loop {
        match harness.message() {
            WireMessage::InferCancel(cancel) => { assert_eq!(cancel.id, infer.id); assert_eq!(cancel.reason.as_deref(), Some("cancelled")); saw_infer_cancel = true; }
            WireMessage::Fail(fail) => { failure = Some(fail); break; }
            WireMessage::Done(_) => panic!("a cancelled tag analysis must not complete"),
            WireMessage::Event(_) => continue,
            other => panic!("unexpected frame while cancelling host infer: {other:?}"),
        }
    }
    assert!(saw_infer_cancel, "worker must send inferCancel when the enclosing request is cancelled");
    let failure = failure.unwrap();
    assert_eq!(failure.id, Some(2));
    assert!(matches!(failure.error.code, DomainErrorCode::MediaCancelled | DomainErrorCode::Cancelled), "cancel code: {:?}", failure.error.code);
    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        let (status, code): (String, Option<String>) = conn.query_row("SELECT status, diagnostic_code FROM media_tasks WHERE media_id=?1 AND kind='tag_analysis' ORDER BY created_at DESC, task_id DESC LIMIT 1", [&media_id], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
        assert_eq!((status.as_str(), code.as_deref()), ("cancelled", Some("MEDIA_CANCELLED")));
        let labels: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1 AND kind IN ('sound_label','music_label')", [&media_id], |row| row.get(0)).unwrap();
        assert_eq!(labels, 0, "cancelled inference commits no tag evidence");
    }

    // Worker-side deadline expiry without a host response also sends inferCancel and fails as a timeout.
    harness.send(&WireMessage::Req(req(3, "media.admin.analyze", media_params(json!({"action":"rerun","target":"tags","mediaId":media_id}), admin_rpc_ctx("tags-deadline")), None, Some("idem-tags-deadline"), Some(150))));
    let deadline_infer = loop {
        match harness.message() {
            WireMessage::InferReq(infer) => break infer,
            WireMessage::Event(_) => continue,
            other => panic!("expected host infer request, got {other:?}"),
        }
    };
    let mut saw_deadline_cancel = false;
    let mut deadline_failure = None;
    loop {
        match harness.message() {
            WireMessage::InferCancel(cancel) => { assert_eq!(cancel.id, deadline_infer.id); assert_eq!(cancel.reason.as_deref(), Some("deadline")); saw_deadline_cancel = true; }
            WireMessage::Fail(fail) => { deadline_failure = Some(fail); break; }
            WireMessage::Done(_) => panic!("a timed out tag analysis must not complete"),
            WireMessage::Event(_) => continue,
            other => panic!("unexpected frame while awaiting host infer deadline: {other:?}"),
        }
    }
    assert!(saw_deadline_cancel, "worker must send inferCancel on inference deadline");
    let deadline_failure = deadline_failure.unwrap();
    assert_eq!(deadline_failure.id, Some(3));
    assert!(matches!(deadline_failure.error.code, DomainErrorCode::MediaTimeout | DomainErrorCode::DeadlineExceeded), "deadline code: {:?}", deadline_failure.error.code);
    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        let (status, code): (String, Option<String>) = conn.query_row("SELECT status, diagnostic_code FROM media_tasks WHERE media_id=?1 AND kind='tag_analysis' ORDER BY created_at DESC, task_id DESC LIMIT 1", [&media_id], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
        assert_eq!((status.as_str(), code.as_deref()), ("failed", Some("MEDIA_TIMEOUT")));
    }
    let pong = harness.done(req(4, "ping", json!({"echo":"alive-after-infer-cancel"}), None, None, None));
    assert_eq!(pong["echo"], "alive-after-infer-cancel");
    harness.close(); let _ = fs::remove_dir_all(&dir);
}

#[test]
fn host_infer_complete_capability_drives_diarization_through_the_real_worker() {
    let dir = temp_dir(); let db = dir.join("media.sqlite"); let source = dir.join("tiny.mkv"); fs::copy(fixture("tiny-2s.mkv"), &source).unwrap();
    let mut harness = Harness::spawn_with_capabilities(&db, &["status", "ping", "media", "credit", "artifacts", "cancel", "events", "host-infer", "host-infer.complete"]);
    let opened = harness.done(req(1, "media.open", media_params(json!({"source":{"kind":"local_path","locator":source.to_string_lossy()}}), ctx(Some(&source), "rpc-diar-open")), None, Some("idem-diar-open"), None));
    let media_id = opened["mediaId"].as_str().unwrap().to_string();
    let status = harness.done(req(2, "media.admin.runtime", media_params(json!({"action":"status"}), admin_rpc_ctx("diar-runtime")), None, Some("idem-diar-runtime"), None));
    assert_eq!(status["detail"]["diarization"]["configured"], true);
    assert_eq!(status["detail"]["capabilities"]["speakerDiarization"], true);
    assert_eq!(status["detail"]["diarization"]["route"], "host-infer");
    assert_eq!(status["tagAvailable"], false, "no classify capability was negotiated");
    let mut infer_count = 0u64;
    let response = harness.send_req_and_serve_infer(
        req(3, "media.admin.analyze", media_params(json!({"action":"rerun","target":"speakers","mediaId":media_id}), admin_rpc_ctx("rpc-diar-analyze")), None, Some("idem-diar-analyze"), None),
        |infer| {
            infer_count += 1;
            assert_eq!(infer.operation, HostInferOperation::Complete);
            assert_eq!(infer.parent_request_id, 3);
            assert_eq!(infer.input["task"], "media_diarization");
            assert_eq!(infer.input["schemaVersion"], 1);
            assert!(infer.input["hostPath"].as_str().is_some_and(|path| path.ends_with("tiny.mkv")));
            Ok(HostInferResult { output: json!({"analyzer": {"id": "rpc-fake-diarizer", "version": "1", "model": "fixture-diarization"}, "segments": [
                {"startMs": 0, "endMs": 1200, "speakerId": "a", "confidence": 0.8},
                {"startMs": 500, "endMs": 1500, "speakerId": "b"}
            ]}), usage: None })
        },
    );
    let result = match response { WireMessage::Done(done) => done.result, other => panic!("analyze speakers failed: {other:?}") };
    assert_eq!(result["ok"], true); assert_eq!(result["status"], "complete"); assert_eq!(result["task"]["kind"], "speaker_diarization"); assert_eq!(infer_count, 1);
    let read = harness.done(req(4, "media.read", media_params(json!({"mediaId": media_id, "modalities": ["speaker"], "limit": 10}), ctx(None, "rpc-diar-read")), None, Some("idem-diar-read"), None));
    let items = read["items"].as_array().unwrap();
    assert_eq!(items.len(), 2, "read={read}");
    assert!(items.iter().any(|item| item["kind"] == "speaker_turn" && item["speakerId"] == "SPEAKER_01"));
    assert!(items.iter().any(|item| item["kind"] == "speaker_turn" && item["speakerId"] == "SPEAKER_02"));
    // The diarization target alias reuses the completed run without another host complete call.
    let second = match harness.send_req_and_serve_infer(
        req(5, "media.admin.analyze", media_params(json!({"action":"rerun","target":"diarization","mediaId":media_id}), admin_rpc_ctx("rpc-diar-analyze-2")), None, Some("idem-diar-analyze-2"), None),
        |_infer| panic!("a warm completed diarization run must not invoke the host again"),
    ) { WireMessage::Done(done) => done.result, other => panic!("analyze diarization failed: {other:?}") };
    assert_eq!(second["status"], "complete");
    assert_eq!(second["message"], "reused completed speaker diarization");
    harness.close(); let _ = fs::remove_dir_all(&dir);
}

#[test]
fn real_worker_idempotent_analyze_retry_reuses_the_same_task_row() {
    let dir = temp_dir(); let db = dir.join("media.sqlite"); let source = dir.join("tiny.mkv"); fs::copy(fixture("tiny-2s.mkv"), &source).unwrap();
    let mut harness = Harness::spawn_with_capabilities(&db, &["status", "ping", "media", "credit", "artifacts", "cancel", "events", "host-infer", "host-infer.classify"]);
    let opened = harness.done(req(1, "media.open", media_params(json!({"source":{"kind":"local_path","locator":source.to_string_lossy()}}), ctx(Some(&source), "rpc-tags-retry-open")), None, Some("idem-tags-retry-open"), None));
    let media_id = opened["mediaId"].as_str().unwrap().to_string();
    let params = media_params(json!({"action":"rerun","target":"tags","mediaId":media_id}), admin_rpc_ctx("rpc-tags-retry"));
    let mut calls = 0u64;
    let first = harness.send_req_and_serve_infer(req(2, "media.admin.analyze", params.clone(), None, Some("idem-tags-retry"), None), |infer| {
        calls += 1;
        assert_eq!(infer.parent_request_id, 2);
        Err(dsh_copilot_contracts::error::DomainErrorInfo { code: DomainErrorCode::HostPortFailed, message: "host inference port failed".into(), retryable: true, details: None })
    });
    let fail = match first { WireMessage::Fail(fail) => fail, other => panic!("expected retryable fail: {other:?}") };
    assert!(fail.error.retryable, "HOST_PORT_FAILED is retryable so the supervisor may replay the same idempotency key");
    // The supervisor auto-retry re-sends the same host idempotency key under a new wire request id.
    let second = harness.send_req_and_serve_infer(req(3, "media.admin.analyze", params, None, Some("idem-tags-retry"), None), |infer| {
        calls += 1;
        assert_eq!(calls, 2);
        assert_eq!(infer.parent_request_id, 3, "the retry binds to its own wire request id");
        Ok(HostInferResult { output: tag_output_json(), usage: None })
    });
    let done = match second { WireMessage::Done(done) => done, other => panic!("expected retry success: {other:?}") };
    assert_eq!(done.result["status"], "complete");
    assert_eq!(calls, 2);
    let conn = rusqlite::Connection::open(&db).unwrap();
    let tasks: Vec<(String, String, String)> = {
        let mut stmt = conn.prepare("SELECT task_id, status, idempotency_key FROM media_tasks WHERE media_id=?1 ORDER BY created_at").unwrap();
        let mapped = stmt.query_map([&media_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap();
        mapped.map(Result::unwrap).collect()
    };
    assert_eq!(tasks.len(), 1, "retryable replay leaves exactly one task row (tasks={tasks:?})");
    assert_eq!(tasks[0].1, "complete");
    assert_eq!(tasks[0].2, "analyze:idem-tags-retry");
    assert_eq!(done.result["jobId"], tasks[0].0.as_str());
    let evidence: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1 AND kind IN ('sound_label','music_label')", [&media_id], |row| row.get(0)).unwrap();
    assert_eq!(evidence, 2);
    drop(conn);
    harness.close(); let _ = fs::remove_dir_all(&dir);
}
