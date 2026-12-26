//! Real worker process RPC contract tests for #77 media administration (runtime + maintain).

use std::fs;
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::Duration;

use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_media_worker::protocol::*;
use serde_json::{json, Value};

static NEXT: AtomicU64 = AtomicU64::new(1);
const TOKEN: &str = "0123456789abcdef0123456789abcdef";

struct Harness { child: Child, stdin: ChildStdin, frames: Receiver<Frame> }
impl Harness {
    fn spawn(db: &Path, manifest: &Path) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_dsh-copilot-media-worker"))
            .env("DSH_MEDIA_WORKER_TOKEN", TOKEN).env("DSH_MEDIA_WORKER_TEST_HOOKS", "0").env("DSH_MEDIA_DB_PATH", db)
            .env("DSH_MEDIA_MODEL_MANIFEST", manifest)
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

fn temp_dir() -> PathBuf { let dir = std::env::temp_dir().join(format!("dsh-media-runtime-rpc-test-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed))); let _ = fs::remove_dir_all(&dir); fs::create_dir_all(&dir).unwrap(); dir }

fn manifest_path() -> PathBuf { Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/media/model-manifest.json") }

fn admin_ctx() -> Value { json!({ "actor": { "principal": { "id": "owner", "kind": "owner" }, "scopes": [{"kind":"session","id":"session-1"}], "isSubagent": false, "roles": ["media-admin"] }, "purpose": "admin", "requestId": "admin-req-1" }) }

fn req(id: ReqId, method: &str, action: &str, extra: Value, idempotency_key: Option<&str>) -> Req {
    let mut input = json!({"action": action});
    if let Some(map) = extra.as_object() { for (key, value) in map { input[key] = value.clone(); } }
    Req { id, method: method.into(), params: Some(json!({"input": input, "ctx": admin_ctx()})), job_id: None, deadline_ms: None, idempotency_key: idempotency_key.map(str::to_string) }
}

#[test]
fn media_admin_runtime_status_and_tier_switching_roundtrip_through_the_real_worker() {
    let dir = temp_dir(); let db = dir.join("media.sqlite");
    let mut harness = Harness::spawn(&db, &manifest_path());
    let status = harness.done(req(1, "media.admin.runtime", "status", json!({}), Some("idem-admin-status-1")));
    assert_eq!(status["selectedTier"], "light");
    assert_eq!(status["selectedRuntime"], "whisper-cpp-cuda12.4");
    assert!(status["ready"].as_bool().unwrap());
    assert!(status["installedArtifacts"].as_array().unwrap().is_empty());
    assert!(!status["speechAvailable"].as_bool().unwrap());
    assert!(status.get("generatedAt").is_some());
    assert!(!status.to_string().contains(dir.to_string_lossy().as_ref()));

    let switched = harness.done(req(2, "media.admin.runtime", "select-tier", json!({"tierId": "balanced"}), Some("idem-admin-tier-2")));
    assert_eq!(switched["selectedTier"], "balanced");
    let rejected = harness.fail(req(3, "media.admin.runtime", "select-tier", json!({"tierId": "not-in-manifest"}), Some("idem-admin-tier-3")));
    assert_eq!(rejected.code, DomainErrorCode::MediaInvalidInput);
    let unconfirmed = harness.fail(req(4, "media.admin.runtime", "download", json!({"artifactId": "whisper-turbo-q5_0"}), Some("idem-admin-download-4")));
    assert_eq!(unconfirmed.code, DomainErrorCode::MediaConfirmationRequired);
    let bad_artifact = harness.fail(req(5, "media.admin.runtime", "download", json!({"artifactId": "not-a-pinned-artifact", "confirmed": true}), Some("idem-admin-download-5")));
    assert_eq!(bad_artifact.code, DomainErrorCode::MediaInvalidInput);

    let missing_key = harness.fail(req(6, "media.admin.runtime", "status", json!({}), None));
    assert_eq!(missing_key.code, DomainErrorCode::MediaInvalidInput);

    let maintain = harness.done(req(7, "media.admin.maintain", "migration-status", json!({}), Some("idem-admin-maintain-7")));
    assert_eq!(maintain["ok"], true);
    assert_eq!(maintain["report"]["schemaVersion"], 10);
    let maintenance = harness.done(req(8, "media.admin.maintain", "run-maintenance", json!({}), Some("idem-admin-maintain-8")));
    assert_eq!(maintenance["status"], "completed");
    let audit = harness.done(req(9, "media.admin.maintain", "list-cleanup-audit", json!({}), Some("idem-admin-maintain-9")));
    assert!(audit["audit"].as_array().unwrap().iter().any(|entry| entry["trigger"] == "maintenance"));

    let unknown = harness.fail(req(10, "media.admin.nope", "status", json!({}), Some("idem-admin-unknown-10")));
    assert_eq!(unknown.code, DomainErrorCode::Unsupported);
    let pong = harness.done(Req { id: 11, method: "ping".into(), params: Some(json!({"echo": "still-healthy"})), job_id: None, deadline_ms: None, idempotency_key: None });
    assert_eq!(pong["echo"], "still-healthy");
    harness.close();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn media_admin_method_golden_matches_the_protocol_constant_and_policy() {
    let golden: Value = serde_json::from_str(include_str!("media-admin-methods-v1.json")).unwrap();
    assert_eq!(golden["protocolVersion"], PROTOCOL_VERSION);
    assert_eq!(golden["schemaVersion"], SCHEMA_VERSION);
    assert_eq!(golden["mediaContractVersion"], dsh_copilot_contracts::version::MEDIA_CONTRACT_VERSION);
    let methods = golden["methods"].as_array().unwrap();
    let names: Vec<&str> = methods.iter().map(|entry| entry["name"].as_str().unwrap()).collect();
    assert_eq!(names, MEDIA_ADMIN_METHODS.to_vec());
    for method in methods {
        assert_eq!(method["idempotent"].as_bool().unwrap(), false);
        assert_eq!(method["requiresIdempotencyKey"].as_bool().unwrap(), true);
    }
}

#[test]
fn media_admin_maintain_requires_a_media_store_and_never_leaks_paths() {
    let dir = temp_dir(); let db = dir.join("media.sqlite");
    let mut harness = Harness::spawn(&db, &manifest_path());
    let result = harness.done(req(1, "media.admin.maintain", "consistency-check", json!({}), Some("idem-admin-check-1")));
    assert_eq!(result["ok"], true);
    assert_eq!(result["report"]["integrity"], "ok");
    let text = result.to_string();
    assert!(!text.contains(dir.to_string_lossy().as_ref()));
    harness.close(); let _ = fs::remove_dir_all(&dir);
}
