use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_media_worker::protocol::*;
use serde_json::json;

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes { out.push_str(&format!("{b:02x}")); }
    out
}

fn error(code: DomainErrorCode, message: &str) -> DomainErrorInfo {
    DomainErrorInfo { code, message: message.into(), retryable: false, details: None }
}

fn main() {
    let messages: Vec<(&str, WireMessage)> = vec![
        ("hello", WireMessage::Hello(Hello {
            token: "golden-token".into(), protocol_min: 1, protocol_max: 1, schema_version: SCHEMA_VERSION,
            capabilities: vec!["status".into(), "ping".into()],
            required_capabilities: vec!["status".into(), "ping".into()],
            client: Some(ClientInfo { name: "dsh-copilot-test".into(), version: "0.0.0".into() }),
        })),
        ("ready", WireMessage::Ready(Ready {
            protocol_version: 1, schema_version: SCHEMA_VERSION,
            build: BuildInfo { name: "dsh-copilot-media-worker".into(), version: "0.0.0".into(), target: "x86_64-pc-windows-msvc".into() },
            capabilities: vec!["status".into(), "ping".into()], worker_pid: 4242,
        })),
        ("req", WireMessage::Req(Req { id: 7, method: "ping".into(),
            params: Some(json!({"echo": "hello", "delayMs": 0})),
            job_id: Some("job-golden-1".into()), deadline_ms: Some(1000),
            idempotency_key: Some("idem-golden-1".into()),
        })),
        ("accepted", WireMessage::Accepted(Accepted { id: 7, job_id: "job-golden-1".into() })),
        ("event", WireMessage::Event(Event { id: 7, job_id: "job-golden-1".into(), seq: 1, data: json!({"n": 2, "text": "golden-event"}) })),
        ("credit", WireMessage::Credit(Credit { job_id: "job-golden-1".into(), events: 8, bytes: 65536 })),
        ("cancel", WireMessage::Cancel(Cancel { id: Some(7), job_id: Some("job-golden-1".into()), reason: Some("user".into()) })),
        ("pull", WireMessage::Pull(Pull { id: 8, job_id: "job-golden-1".into(), artifact_id: "artifact-golden-1".into(), offset: 0, max_bytes: 1024, deadline_ms: None })),
        ("blob", WireMessage::Blob(Blob { id: 8, artifact_id: "artifact-golden-1".into(), offset: 0, total_bytes: 4, data: vec![0, 1, 2, 255], eof: true })),
        ("done", WireMessage::Done(Done { id: 7, job_id: Some("job-golden-1".into()), result: json!({"artifactId": "artifact-golden-1", "bytes": 4}) })),
        ("fail", WireMessage::Fail(Fail { id: Some(7), job_id: Some("job-golden-1".into()), error: error(DomainErrorCode::Cancelled, "request cancelled") })),
    ];
    let mut frames = Vec::new();
    for (name, message) in &messages {
        let flags = message_flags(message);
        let frame = encode_frame(message, flags, DEFAULT_MAX_FRAME_BYTES).expect("encodes");
        frames.push(json!({"name": name, "flags": flags, "hex": hex(&frame)}));
    }
    let document = json!({
        "protocolVersion": PROTOCOL_VERSION,
        "schemaVersion": SCHEMA_VERSION,
        "maxFrameBytes": DEFAULT_MAX_FRAME_BYTES,
        "flags": {"control": FLAG_CONTROL, "data": FLAG_DATA},
        "frames": frames,
    });
    println!("{}", serde_json::to_string_pretty(&document).unwrap());
}
