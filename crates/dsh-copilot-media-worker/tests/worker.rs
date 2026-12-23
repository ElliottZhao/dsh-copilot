use std::io::{BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_media_worker::protocol::*;
use serde_json::json;
use sha2::{Digest, Sha256};

const TOKEN: &str = "0123456789abcdef0123456789abcdef";

enum StreamItem {
    Frame(Frame),
    Eof,
    Error(String),
}

struct Harness {
    child: Child,
    stdin: Option<ChildStdin>,
    frames: Receiver<StreamItem>,
}

impl Harness {
    fn spawn(token: &str, test_hooks: bool) -> Self {
        let mut command = Command::new(env!("CARGO_BIN_EXE_dsh-copilot-media-worker"));
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("DSH_MEDIA_WORKER_TOKEN", token)
            .env("DSH_MEDIA_WORKER_TEST_HOOKS", if test_hooks { "1" } else { "0" });
        let mut child = command.spawn().expect("spawn worker");
        let stdin = child.stdin.take().expect("stdin");
        let stdout = child.stdout.take().expect("stdout");
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            loop {
                match read_frame(&mut reader, DEFAULT_MAX_FRAME_BYTES) {
                    Ok(Some(frame)) => {
                        if tx.send(StreamItem::Frame(frame)).is_err() { break; }
                    }
                    Ok(None) => { let _ = tx.send(StreamItem::Eof); break; }
                    Err(error) => { let _ = tx.send(StreamItem::Error(error.to_string())); break; }
                }
            }
        });
        Harness { child, stdin: Some(stdin), frames: rx }
    }

    fn send(&mut self, message: &WireMessage) {
        let bytes = encode_message(message, DEFAULT_MAX_FRAME_BYTES).expect("encode message");
        self.write_raw(&bytes);
    }

    fn write_raw(&mut self, bytes: &[u8]) {
        let stdin = self.stdin.as_mut().expect("stdin open");
        stdin.write_all(bytes).expect("write stdin");
        stdin.flush().expect("flush stdin");
    }

    fn try_frame(&self, timeout_ms: u64) -> Option<Frame> {
        match self.frames.recv_timeout(Duration::from_millis(timeout_ms)) {
            Ok(StreamItem::Frame(frame)) => Some(frame),
            Ok(StreamItem::Eof) => None,
            Ok(StreamItem::Error(error)) => panic!("worker stream error: {error}"),
            Err(RecvTimeoutError::Timeout) => None,
            Err(RecvTimeoutError::Disconnected) => None,
        }
    }

    fn expect_frame(&self, timeout_ms: u64) -> Frame {
        self.try_frame(timeout_ms).expect("timed out waiting for worker frame")
    }

    fn expect_message(&self, timeout_ms: u64) -> WireMessage {
        let frame = self.expect_frame(timeout_ms);
        decode_cbor(&frame.payload).expect("decode worker message")
    }

    fn expect_closed(&mut self, timeout_ms: u64) -> (Option<i32>, String) {
        drop(self.stdin.take());
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        let status = loop {
            if let Some(status) = self.child.try_wait().expect("try_wait") { break status; }
            if Instant::now() >= deadline { let _ = self.child.kill(); panic!("worker did not exit in time"); }
            thread::sleep(Duration::from_millis(10));
        };
        let mut stderr = String::new();
        if let Some(mut pipe) = self.child.stderr.take() { let _ = pipe.read_to_string(&mut stderr); }
        (status.code(), stderr)
    }

    fn pid(&self) -> u32 { self.child.id() }
}

fn hello(token: &str, protocol_min: u32, protocol_max: u32, schema_version: u32, capabilities: Vec<&str>, required: Vec<&str>) -> WireMessage {
    WireMessage::Hello(Hello {
        token: token.into(), protocol_min, protocol_max, schema_version,
        capabilities: capabilities.into_iter().map(str::to_string).collect(),
        required_capabilities: required.into_iter().map(str::to_string).collect(),
        client: Some(ClientInfo { name: "rust-worker-test".into(), version: "0.0.0".into() }),
    })
}

fn all_capabilities() -> Vec<&'static str> { SUPPORTED_CAPABILITIES.to_vec() }

fn start_worker() -> (Harness, Ready) {
    let mut harness = Harness::spawn(TOKEN, false);
    harness.send(&hello(TOKEN, 1, 1, SCHEMA_VERSION, all_capabilities(), vec!["status", "ping"]));
    match harness.expect_message(5000) {
        WireMessage::Ready(ready) => {
            assert_eq!(ready.protocol_version, PROTOCOL_VERSION);
            assert_eq!(ready.schema_version, SCHEMA_VERSION);
            assert_eq!(ready.worker_pid, harness.pid());
            assert!(ready.capabilities.contains(&"status".to_string()));
            (harness, ready)
        }
        other => panic!("expected ready, got {other:?}"),
    }
}

fn req(id: ReqId, method: &str) -> Req {
    Req { id, method: method.into(), params: None, job_id: None, deadline_ms: None, idempotency_key: None }
}

fn send_req(harness: &mut Harness, request: Req) { harness.send(&WireMessage::Req(request)); }

fn credit(harness: &mut Harness, job_id: &str, events: u64, bytes: u64) {
    harness.send(&WireMessage::Credit(Credit { job_id: job_id.into(), events, bytes }));
}

fn expect_fail(harness: &Harness, timeout_ms: u64) -> Fail {
    match harness.expect_message(timeout_ms) {
        WireMessage::Fail(fail) => fail,
        other => panic!("expected fail, got {other:?}"),
    }
}

#[test]
fn handshake_status_and_ping_roundtrip_with_sanitized_stderr() {
    let (mut harness, ready) = start_worker();
    assert_eq!(ready.build.name, "dsh-copilot-media-worker");
    send_req(&mut harness, req(1, "status"));
    let status = match harness.expect_message(5000) {
        WireMessage::Done(done) => done.result,
        other => panic!("expected status done, got {other:?}"),
    };
    assert_eq!(status["worker"], "dsh-copilot-media-worker");
    assert_eq!(status["protocolVersion"], PROTOCOL_VERSION);
    assert_eq!(status["schemaVersion"], SCHEMA_VERSION);
    assert_eq!(status["workerPid"], harness.pid());

    let mut ping = req(2, "ping");
    ping.params = Some(json!({"echo": {"text": "hello", "secret": "C:\\private\\video.mp4 SECRET_TRANSCRIPT"}, "delayMs": 0}));
    send_req(&mut harness, ping);
    let pong = match harness.expect_message(5000) {
        WireMessage::Done(done) => done.result,
        other => panic!("expected ping done, got {other:?}"),
    };
    assert_eq!(pong["pong"], true);
    assert_eq!(pong["echo"]["text"], "hello");

    let (code, stderr) = harness.expect_closed(5000);
    assert_eq!(code, Some(0));
    assert!(stderr.contains("event=ready"), "stderr should contain worker lifecycle logs: {stderr}");
    assert!(!stderr.contains(TOKEN), "token must never be logged");
    assert!(!stderr.contains("SECRET_TRANSCRIPT"), "params/transcript must never be logged");
    assert!(!stderr.contains("private"), "paths must never be logged");
    assert!(stderr.lines().all(|line| line.starts_with("dsh-media-worker event=")), "unexpected stderr line: {stderr}");
}

#[test]
fn handshake_rejects_wrong_token_versions_schema_and_capabilities_fail_closed() {
    let cases: Vec<(WireMessage, DomainErrorCode)> = vec![
        (hello("wrong-token", 1, 1, SCHEMA_VERSION, all_capabilities(), vec!["status", "ping"]), DomainErrorCode::Unauthenticated),
        (hello(TOKEN, 2, 3, SCHEMA_VERSION, all_capabilities(), vec!["status", "ping"]), DomainErrorCode::ProtocolMismatch),
        (hello(TOKEN, 1, 1, SCHEMA_VERSION + 1, all_capabilities(), vec!["status", "ping"]), DomainErrorCode::ProtocolMismatch),
        (hello(TOKEN, 1, 1, SCHEMA_VERSION, all_capabilities(), vec!["status", "ping", "not-a-capability"]), DomainErrorCode::ProtocolMismatch),
        (hello(TOKEN, 1, 1, SCHEMA_VERSION, vec!["status"], vec!["status", "ping"]), DomainErrorCode::ProtocolMismatch),
        (hello(TOKEN, 5, 2, SCHEMA_VERSION, all_capabilities(), vec!["status", "ping"]), DomainErrorCode::ProtocolMismatch),
    ];
    for (message, expected_code) in cases {
        let mut harness = Harness::spawn(TOKEN, false);
        harness.send(&message);
        let fail = expect_fail(&harness, 5000);
        assert_eq!(fail.error.code, expected_code, "unexpected handshake error for {message:?}");
        assert!(fail.id.is_none() && fail.job_id.is_none());
        assert!(!fail.error.message.contains(TOKEN));
        assert!(!fail.error.message.contains("C:\\"));
        let (code, stderr) = harness.expect_closed(5000);
        assert_eq!(code, Some(2));
        assert!(stderr.contains("event=handshake_rejected"));
    }
}

#[test]
fn malformed_oversize_and_unknown_type_frames_fail_closed_with_invalid_input() {
    let bad_frames: Vec<Vec<u8>> = vec![
        vec![0, 0, 0, 0],
        vec![0, 0, 0, 2, 0x80, 0xa0],
        vec![0xff, 0xff, 0xff, 0xff],
        encode_raw(FLAG_CONTROL, &[0xff]),
        encode_raw(FLAG_DATA, &encode_cbor(&WireMessage::Done(Done { id: 1, job_id: None, result: json!(null) })).unwrap()),
    ];
    for raw in bad_frames {
        let (mut harness, _) = start_worker();
        harness.write_raw(&raw);
        let fail = expect_fail(&harness, 5000);
        assert_eq!(fail.error.code, DomainErrorCode::InvalidInput, "raw frame {raw:?}");
        assert!(fail.id.is_none());
        let (code, stderr) = harness.expect_closed(5000);
        assert_eq!(code, Some(2));
        assert!(stderr.contains("event=frame_rejected"));
    }

    // A syntactically valid CBOR frame with an unknown message type is also a fatal protocol error.
    let mut harness = Harness::spawn(TOKEN, false);
    let mut unknown = Vec::new();
    ciborium::into_writer(&json!({"type": "unknown-kind"}), &mut unknown).unwrap();
    harness.send(&hello(TOKEN, 1, 1, SCHEMA_VERSION, all_capabilities(), vec!["status", "ping"]));
    assert!(matches!(harness.expect_message(5000), WireMessage::Ready(_)));
    harness.write_raw(&encode_raw(FLAG_CONTROL, &unknown));
    let fail = expect_fail(&harness, 5000);
    assert_eq!(fail.error.code, DomainErrorCode::InvalidInput);
    let (code, _) = harness.expect_closed(5000);
    assert_eq!(code, Some(2));
}

fn encode_raw(flags: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(5 + payload.len());
    out.extend_from_slice(&((1 + payload.len()) as u32).to_be_bytes());
    out.push(flags);
    out.extend_from_slice(payload);
    out
}

#[test]
fn unknown_method_has_stable_error_and_connection_stays_healthy() {
    let (mut harness, _) = start_worker();
    send_req(&mut harness, req(9, "does.not.exist"));
    let fail = expect_fail(&harness, 5000);
    assert_eq!(fail.error.code, DomainErrorCode::Unsupported);
    assert_eq!(fail.id, Some(9));
    assert_eq!(fail.error.retryable, false);
    send_req(&mut harness, req(10, "ping"));
    match harness.expect_message(5000) {
        WireMessage::Done(done) => { assert_eq!(done.id, 10); assert_eq!(done.result["pong"], true); }
        other => panic!("expected done after unknown method, got {other:?}"),
    }
    let (code, _) = harness.expect_closed(5000);
    assert_eq!(code, Some(0));
}

#[test]
fn stream_events_respect_event_and_byte_credit_windows_and_emit_done_once() {
    let (mut harness, _) = start_worker();
    let mut request = req(2, "stream");
    request.job_id = Some("job-credit".into());
    request.params = Some(json!({"events": 3, "eventBytes": 16}));
    send_req(&mut harness, request);
    credit(&mut harness, "job-credit", 1, 1_000_000);
    match harness.expect_message(5000) { WireMessage::Accepted(accepted) => { assert_eq!(accepted.id, 2); assert_eq!(accepted.job_id, "job-credit"); }, other => panic!("expected accepted, got {other:?}") }
    match harness.expect_message(5000) { WireMessage::Event(event) => { assert_eq!(event.seq, 1); assert_eq!(event.job_id, "job-credit"); }, other => panic!("expected event 1, got {other:?}") }
    assert!(harness.try_frame(180).is_none(), "no second event may be produced without event credit");
    credit(&mut harness, "job-credit", 1, 1_000_000);
    match harness.expect_message(5000) { WireMessage::Event(event) => assert_eq!(event.seq, 2), other => panic!("expected event 2, got {other:?}") }
    assert!(harness.try_frame(150).is_none());
    credit(&mut harness, "job-credit", 1, 1_000_000);
    match harness.expect_message(5000) { WireMessage::Event(event) => assert_eq!(event.seq, 3), other => panic!("expected event 3, got {other:?}") }
    match harness.expect_message(5000) { WireMessage::Done(done) => { assert_eq!(done.id, 2); assert_eq!(done.job_id.as_deref(), Some("job-credit")); assert_eq!(done.result, json!({})); }, other => panic!("expected done, got {other:?}") }
    assert!(harness.try_frame(200).is_none(), "job must have exactly one terminal frame");
    let (code, _) = harness.expect_closed(5000);
    assert_eq!(code, Some(0));

    // Byte credit below the event payload cost also blocks the producer.
    let (mut harness, _) = start_worker();
    let mut request = req(3, "stream");
    request.job_id = Some("job-bytes".into());
    request.params = Some(json!({"events": 1, "eventBytes": 32}));
    send_req(&mut harness, request);
    credit(&mut harness, "job-bytes", 10, 4);
    match harness.expect_message(5000) { WireMessage::Accepted(_) => {}, other => panic!("expected accepted, got {other:?}") }
    assert!(harness.try_frame(180).is_none(), "byte credit must block an event that does not fit");
    credit(&mut harness, "job-bytes", 0, 100_000);
    match harness.expect_message(5000) { WireMessage::Event(event) => assert_eq!(event.seq, 1), other => panic!("expected event after byte credit, got {other:?}") }
    match harness.expect_message(5000) { WireMessage::Done(done) => assert_eq!(done.id, 3), other => panic!("expected done, got {other:?}") }
    let (code, _) = harness.expect_closed(5000);
    assert_eq!(code, Some(0));
}

#[test]
fn cancel_and_worker_clock_deadline_each_produce_one_terminal_frame() {
    let (mut harness, _) = start_worker();
    let mut slow = req(1, "ping");
    slow.params = Some(json!({"delayMs": 5000}));
    send_req(&mut harness, slow);
    thread::sleep(Duration::from_millis(30));
    harness.send(&WireMessage::Cancel(Cancel { id: Some(1), job_id: None, reason: Some("user".into()) }));
    let fail = expect_fail(&harness, 2000);
    assert_eq!(fail.id, Some(1));
    assert_eq!(fail.error.code, DomainErrorCode::Cancelled);
    assert_eq!(fail.error.retryable, false);
    assert!(harness.try_frame(150).is_none(), "cancel must not emit a second terminal frame");

    let mut quick = req(2, "ping");
    quick.params = Some(json!({"delayMs": 5}));
    send_req(&mut harness, quick);
    match harness.expect_message(2000) { WireMessage::Done(done) => assert_eq!(done.id, 2), other => panic!("expected done, got {other:?}") }

    let mut timed = req(3, "ping");
    timed.params = Some(json!({"delayMs": 5000}));
    timed.deadline_ms = Some(80);
    let started = Instant::now();
    send_req(&mut harness, timed);
    let fail = expect_fail(&harness, 2000);
    assert_eq!(fail.id, Some(3));
    assert_eq!(fail.error.code, DomainErrorCode::DeadlineExceeded);
    assert!(started.elapsed() >= Duration::from_millis(40));
    assert!(started.elapsed() < Duration::from_millis(2000));

    let mut job = req(4, "stream");
    job.job_id = Some("job-cancel".into());
    job.params = Some(json!({"events": 5}));
    send_req(&mut harness, job);
    credit(&mut harness, "job-cancel", 1, 100_000);
    assert!(matches!(harness.expect_message(5000), WireMessage::Accepted(_)));
    assert!(matches!(harness.expect_message(5000), WireMessage::Event(_)));
    harness.send(&WireMessage::Cancel(Cancel { id: None, job_id: Some("job-cancel".into()), reason: None }));
    let fail = expect_fail(&harness, 2000);
    assert_eq!(fail.id, Some(4));
    assert_eq!(fail.job_id.as_deref(), Some("job-cancel"));
    assert_eq!(fail.error.code, DomainErrorCode::Cancelled);
    assert!(harness.try_frame(200).is_none(), "cancelled job must have one terminal frame");

    let (code, _) = harness.expect_closed(5000);
    assert_eq!(code, Some(0));
}

#[test]
fn artifacts_pull_in_chunks_respect_byte_credit_and_verify_hash() {
    let (mut harness, _) = start_worker();
    let mut request = req(2, "stream");
    request.job_id = Some("job-art".into());
    request.params = Some(json!({"events": 0, "artifactBytes": 1000, "artifactSeed": 7}));
    send_req(&mut harness, request);
    credit(&mut harness, "job-art", 0, 400);
    match harness.expect_message(5000) { WireMessage::Accepted(accepted) => assert_eq!(accepted.job_id, "job-art"), other => panic!("expected accepted, got {other:?}") }
    let artifact = match harness.expect_message(5000) {
        WireMessage::Done(done) => { assert_eq!(done.id, 2); done.result["artifact"].clone() }
        other => panic!("expected done with artifact, got {other:?}"),
    };
    let artifact_id = artifact["artifactId"].as_str().unwrap().to_string();
    let sha256 = artifact["sha256"].as_str().unwrap().to_string();
    assert_eq!(artifact["bytes"], 1000);
    assert_eq!(artifact["mediaType"], "application/octet-stream");
    assert_eq!(sha256.len(), 64);

    let mut assembled = Vec::new();
    let first = pull(&mut harness, 3, "job-art", &artifact_id, 0, 300);
    assert_eq!(first.fields(3, "job-art", &artifact_id, 0, 1000, 300, false), (0, 300, false));
    assembled.extend_from_slice(&first.data);
    let second = pull(&mut harness, 4, "job-art", &artifact_id, 300, 300);
    assert_eq!(second.data.len(), 100, "only the remaining byte credit is granted");
    assert!(!second.eof);
    assembled.extend_from_slice(&second.data);

    let mut waiting = req(5, "pull");
    waiting.job_id = Some("job-art".into());
    waiting.params = None;
    harness.send(&WireMessage::Pull(Pull { id: 5, job_id: "job-art".into(), artifact_id: artifact_id.clone(), offset: 400, max_bytes: 300, deadline_ms: None }));
    assert!(harness.try_frame(180).is_none(), "a pull without byte credit must wait");
    credit(&mut harness, "job-art", 0, 700);
    match harness.expect_message(5000) { WireMessage::Blob(blob) => { assert_eq!(blob.id, 5); assert_eq!(blob.offset, 400); assert_eq!(blob.data.len(), 300); assert!(!blob.eof); assembled.extend_from_slice(&blob.data); }, other => panic!("expected blob 5, got {other:?}") }
    let fourth = pull(&mut harness, 6, "job-art", &artifact_id, 700, 300);
    assert_eq!(fourth.data.len(), 300); assert!(fourth.eof); assembled.extend_from_slice(&fourth.data);
    let last = pull(&mut harness, 7, "job-art", &artifact_id, 1000, 300);
    assert_eq!(last.data.len(), 0); assert!(last.eof);
    assert_eq!(assembled.len(), 1000);
    let digest = Sha256::digest(&assembled);
    let digest_hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    assert_eq!(digest_hex, sha256, "pulled bytes must match the artifact hash");

    harness.send(&WireMessage::Pull(Pull { id: 8, job_id: "job-art".into(), artifact_id: "missing".into(), offset: 0, max_bytes: 10, deadline_ms: None }));
    let fail = expect_fail(&harness, 5000);
    assert_eq!(fail.id, Some(8));
    assert_eq!(fail.error.code, DomainErrorCode::NotFound);

    let (code, _) = harness.expect_closed(5000);
    assert_eq!(code, Some(0));
}

fn pull(harness: &mut Harness, id: ReqId, job_id: &str, artifact_id: &str, offset: u64, max_bytes: u32) -> Blob {
    harness.send(&WireMessage::Pull(Pull { id, job_id: job_id.into(), artifact_id: artifact_id.into(), offset, max_bytes, deadline_ms: None }));
    match harness.expect_message(5000) {
        WireMessage::Blob(blob) => { assert_eq!(blob.id, id); assert_eq!(blob.artifact_id, artifact_id); assert_eq!(blob.offset, offset); blob }
        other => panic!("expected blob for pull {id}, got {other:?}"),
    }
}

trait BlobFields { fn fields(&self, id: ReqId, job_id: &str, artifact_id: &str, offset: u64, total: u64, len: usize, eof: bool) -> (u64, usize, bool); }
impl BlobFields for Blob {
    fn fields(&self, id: ReqId, _job_id: &str, artifact_id: &str, _offset: u64, total: u64, len: usize, eof: bool) -> (u64, usize, bool) {
        assert_eq!(self.id, id); assert_eq!(self.artifact_id, artifact_id); assert_eq!(self.total_bytes, total);
        assert_eq!(self.data.len(), len); assert_eq!(self.eof, eof);
        (self.offset, self.data.len(), self.eof)
    }
}

#[test]
fn side_effecting_methods_require_an_idempotency_key_and_deduplicate_retries() {
    let mut harness = Harness::spawn(TOKEN, true);
    harness.send(&hello(TOKEN, 1, 1, SCHEMA_VERSION, all_capabilities(), vec!["status", "ping"]));
    assert!(matches!(harness.expect_message(5000), WireMessage::Ready(_)));
    let mut no_key = req(1, "test.effect");
    no_key.params = Some(json!({}));
    send_req(&mut harness, no_key);
    let fail = expect_fail(&harness, 5000);
    assert_eq!(fail.id, Some(1));
    assert_eq!(fail.error.code, DomainErrorCode::InvalidInput);

    let mut effect = req(2, "test.effect");
    effect.idempotency_key = Some("idem-1".into());
    effect.params = Some(json!({"failRetryableOnce": true}));
    send_req(&mut harness, effect.clone());
    let fail = expect_fail(&harness, 5000);
    assert_eq!(fail.id, Some(2));
    assert_eq!(fail.error.code, DomainErrorCode::Busy);
    assert_eq!(fail.error.retryable, true);

    effect.id = 3;
    send_req(&mut harness, effect.clone());
    let first = match harness.expect_message(5000) { WireMessage::Done(done) => done.result, other => panic!("expected done, got {other:?}") };
    assert_eq!(first["counter"], 1);
    assert_eq!(first["deduplicated"], true);

    effect.id = 4;
    send_req(&mut harness, effect);
    let replay = match harness.expect_message(5000) { WireMessage::Done(done) => done.result, other => panic!("expected done, got {other:?}") };
    assert_eq!(replay["counter"], 1);
    assert_eq!(replay["deduplicated"], true);

    let mut other = req(5, "test.effect");
    other.idempotency_key = Some("idem-2".into());
    other.params = Some(json!({}));
    send_req(&mut harness, other);
    let second = match harness.expect_message(5000) { WireMessage::Done(done) => done.result, other => panic!("expected done, got {other:?}") };
    assert_eq!(second["counter"], 2);
    assert_eq!(second["deduplicated"], false);

    let (code, _) = harness.expect_closed(5000);
    assert_eq!(code, Some(0));
}

#[test]
fn test_hook_methods_are_unavailable_without_the_test_flag() {
    let (mut harness, _) = start_worker();
    send_req(&mut harness, req(1, "test.spawnDescendant"));
    let fail = expect_fail(&harness, 5000);
    assert_eq!(fail.error.code, DomainErrorCode::Unsupported);
    let (code, _) = harness.expect_closed(5000);
    assert_eq!(code, Some(0));
}

#[test]
fn worker_pid_is_not_confused_with_inode_and_status_counts_jobs() {
    let (mut harness, _) = start_worker();
    let mut job = req(2, "stream");
    job.job_id = Some("job-count".into());
    job.params = Some(json!({"events": 0}));
    send_req(&mut harness, job);
    credit(&mut harness, "job-count", 0, 0);
    assert!(matches!(harness.expect_message(5000), WireMessage::Accepted(_)));
    assert!(matches!(harness.expect_message(5000), WireMessage::Done(_)));
    send_req(&mut harness, req(3, "status"));
    let status = match harness.expect_message(5000) { WireMessage::Done(done) => done.result, other => panic!("expected status, got {other:?}") };
    assert_eq!(status["completedJobs"], 1);
    assert_eq!(status["activeJobs"], 0);
    let (code, _) = harness.expect_closed(5000);
    assert_eq!(code, Some(0));
}
