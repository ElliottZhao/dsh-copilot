use std::collections::BTreeMap;

use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::ports::{HostInferOperation, HostInferResult};
use dsh_copilot_media_worker::protocol::*;
use serde_json::{Value, json};

const GOLDEN: &str = include_str!("golden-v1.json");

fn error(code: DomainErrorCode, message: &str) -> DomainErrorInfo {
    DomainErrorInfo { code, message: message.into(), retryable: false, details: None }
}

fn message_for(name: &str) -> WireMessage {
    match name {
        "hello" => WireMessage::Hello(Hello {
            token: "golden-token".into(), protocol_min: 1, protocol_max: 1, schema_version: SCHEMA_VERSION,
            capabilities: vec!["status".into(), "ping".into()],
            required_capabilities: vec!["status".into(), "ping".into()],
            client: Some(ClientInfo { name: "dsh-copilot-test".into(), version: "0.0.0".into() }),
        }),
        "ready" => WireMessage::Ready(Ready {
            protocol_version: 1, schema_version: SCHEMA_VERSION,
            build: BuildInfo { name: "dsh-copilot-media-worker".into(), version: "0.0.0".into(), target: "x86_64-pc-windows-msvc".into() },
            capabilities: vec!["status".into(), "ping".into()], worker_pid: 4242,
        }),
        "req" => WireMessage::Req(Req { id: 7, method: "ping".into(),
            params: Some(json!({"echo": "hello", "delayMs": 0})),
            job_id: Some("job-golden-1".into()), deadline_ms: Some(1000),
            idempotency_key: Some("idem-golden-1".into()),
        }),
        "accepted" => WireMessage::Accepted(Accepted { id: 7, job_id: "job-golden-1".into() }),
        "event" => WireMessage::Event(Event { id: 7, job_id: "job-golden-1".into(), seq: 1, data: json!({"n": 2, "text": "golden-event"}) }),
        "credit" => WireMessage::Credit(Credit { job_id: "job-golden-1".into(), events: 8, bytes: 65536 }),
        "cancel" => WireMessage::Cancel(Cancel { id: Some(7), job_id: Some("job-golden-1".into()), reason: Some("user".into()) }),
        "pull" => WireMessage::Pull(Pull { id: 8, job_id: "job-golden-1".into(), artifact_id: "artifact-golden-1".into(), offset: 0, max_bytes: 1024, deadline_ms: None }),
        "blob" => WireMessage::Blob(Blob { id: 8, artifact_id: "artifact-golden-1".into(), offset: 0, total_bytes: 4, data: vec![0, 1, 2, 255], eof: true }),
        "done" => WireMessage::Done(Done { id: 7, job_id: Some("job-golden-1".into()), result: json!({"artifactId": "artifact-golden-1", "bytes": 4}) }),
        "fail" => WireMessage::Fail(Fail { id: Some(7), job_id: Some("job-golden-1".into()), error: error(DomainErrorCode::Cancelled, "request cancelled") }),
        "inferReq" => WireMessage::InferReq(InferReq {
            id: 9, parent_request_id: 7, operation: HostInferOperation::Classify,
            input: json!({"task":"media_tag","schemaVersion":1,"range":{"startMs":0,"endMs":1000}}),
            timeout_ms: Some(120000), deadline_ms: Some(60000),
            ctx: CallCtx {
                actor: Actor {
                    principal: Principal { id: "owner".into(), kind: PrincipalKind::Owner },
                    scopes: vec![ScopeRef { kind: ScopeKind::Session, id: "session-1".into() }],
                    is_subagent: false, agent_id: None, cwd: None, roles: vec!["media-admin".into()],
                },
                purpose: CallPurpose::Admin, request_id: "golden-infer-1".into(), deadline: None, signal: None,
            },
        }),
        "inferRes" => WireMessage::InferRes(InferRes { id: 9, result: HostInferResult { output: json!({"labels":[]}), usage: None } }),
        "inferFail" => WireMessage::InferFail(InferFail { id: 9, error: DomainErrorInfo { code: DomainErrorCode::HostPortFailed, message: "host inference port failed".into(), retryable: true, details: None } }),
        "inferCancel" => WireMessage::InferCancel(InferCancel { id: 9, reason: Some("cancelled".into()) }),
        other => panic!("unknown golden message {other}"),
    }
}

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes { out.push_str(&format!("{b:02x}")); }
    out
}

fn unhex(value: &str) -> Vec<u8> {
    (0..value.len()).step_by(2).map(|i| u8::from_str_radix(&value[i..i + 2], 16).unwrap()).collect()
}

#[test]
fn golden_frames_match_canonical_encoding_and_roundtrip() {
    let golden: Value = serde_json::from_str(GOLDEN).expect("golden JSON");
    assert_eq!(golden["protocolVersion"], PROTOCOL_VERSION);
    assert_eq!(golden["schemaVersion"], SCHEMA_VERSION);
    assert_eq!(golden["maxFrameBytes"], DEFAULT_MAX_FRAME_BYTES as u64);
    let frames = golden["frames"].as_array().expect("frames");
    assert_eq!(frames.len(), 15, "every message type is covered by a golden frame");
    let mut names = BTreeMap::new();
    for entry in frames {
        let name = entry["name"].as_str().unwrap();
        let flags = entry["flags"].as_u64().unwrap() as u8;
        let expected = entry["hex"].as_str().unwrap();
        names.insert(name.to_string(), flags);
        let message = message_for(name);
        assert_eq!(message.message_type(), name);
        assert_eq!(message_flags(&message), flags, "flag for {name}");
        let encoded = encode_message(&message, DEFAULT_MAX_FRAME_BYTES).expect("encodes");
        assert_eq!(hex(&encoded), expected, "golden bytes drifted for {name}");
        assert_eq!(u32::from_be_bytes(encoded[0..4].try_into().unwrap()) as usize, encoded.len() - 4);
        assert_eq!(encoded[4], flags);
        let raw = unhex(expected);
        let mut reader = raw.as_slice();
        let frame = read_frame(&mut reader, DEFAULT_MAX_FRAME_BYTES).expect("reads").expect("frame");
        assert!(reader.is_empty());
        assert_eq!(frame.flags, flags);
        let decoded = decode_cbor(&frame.payload).expect("decodes");
        assert_eq!(decoded, message, "decode(encode()) must equal for {name}");
        assert_eq!(encode_cbor(&decoded).unwrap(), frame.payload);
    }
    assert_eq!(names["event"], FLAG_DATA);
    assert_eq!(names["blob"], FLAG_DATA);
    for name in ["hello", "ready", "req", "accepted", "credit", "cancel", "pull", "done", "fail"] {
        assert_eq!(names[name], FLAG_CONTROL, "{name} is a control frame");
    }
    for name in ["inferReq", "inferRes", "inferFail", "inferCancel"] {
        assert_eq!(names[name], FLAG_CONTROL, "{name} is a control frame");
    }
}

#[test]
fn golden_hello_frame_has_the_documented_length_prefix_layout() {
    let golden: Value = serde_json::from_str(GOLDEN).unwrap();
    let hex_hello = golden["frames"][0]["hex"].as_str().unwrap();
    let bytes = unhex(hex_hello);
    let length = u32::from_be_bytes(bytes[0..4].try_into().unwrap()) as usize;
    assert_eq!(length, bytes.len() - 4);
    assert_eq!(bytes[4], FLAG_CONTROL);
    let payload = &bytes[5..];
    assert_eq!(payload[0] >> 5, 5, "CBOR top-level map");
    let decoded = decode_cbor(payload).unwrap();
    match decoded { WireMessage::Hello(hello) => { assert_eq!(hello.token, "golden-token"); assert_eq!(hello.protocol_min, 1); }, other => panic!("expected hello, got {other:?}") }
}

#[test]
fn max_frame_enforcement_applies_to_flags_plus_payload() {
    let message = WireMessage::Done(Done { id: 1, job_id: None, result: json!("x".repeat(100)) });
    let payload = encode_cbor(&message).unwrap();
    let exact = 1 + payload.len();
    assert!(encode_message(&message, exact).is_ok());
    assert!(matches!(encode_message(&message, exact - 1), Err(ProtocolError::FrameTooLarge { .. })));
}
