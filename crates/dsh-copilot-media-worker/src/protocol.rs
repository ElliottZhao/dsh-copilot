//! Wire protocol v1 for the media worker.
//!
//! Frame layout: 4-byte big-endian length, 1-byte flags, then CBOR payload.
//! `length` counts the flags byte plus the CBOR payload. The default limit is
//! 1 MiB for the whole post-length body (`1 + payload.len()`). Map keys are
//! canonicalised by sorting UTF-8 text keys so TS and Rust produce identical bytes.

use std::io::Read;

use ciborium::Value;
use dsh_copilot_contracts::core::CallCtx;
use dsh_copilot_contracts::error::DomainErrorInfo;
use dsh_copilot_contracts::ports::{HostInferOperation, HostInferResult};
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;

/// A request identifier. Ids are unique for one connection and never reused.
pub type ReqId = u32;
/// A worker-originated host inference request id. Ids are unique for one worker connection.
pub type InferId = u32;

pub const PROTOCOL_VERSION: u32 = 1;
pub const MIN_PROTOCOL_VERSION: u32 = 1;
pub const MAX_PROTOCOL_VERSION: u32 = 1;
pub const SCHEMA_VERSION: u32 = dsh_copilot_contracts::version::MEDIA_CONTRACT_VERSION;
pub const DEFAULT_MAX_FRAME_BYTES: usize = 1024 * 1024;
pub const FLAG_DATA: u8 = 0x00;
pub const FLAG_CONTROL: u8 = 0x01;
pub const KNOWN_FLAGS_MASK: u8 = FLAG_CONTROL;
pub const MAX_ARTIFACT_BYTES: u64 = 64 * 1024 * 1024;
pub const DEFAULT_PULL_MAX_BYTES: u32 = 256 * 1024;
pub const MAX_PULL_MAX_BYTES: u32 = 512 * 1024;
pub const MAX_ERROR_MESSAGE_CHARS: usize = 256;
pub const SUPPORTED_CAPABILITIES: [&str; 11] =
    ["status", "ping", "cancel", "credit", "events", "artifacts", "media", "host-infer", "host-infer.classify", "host-infer.embed", "host-infer.complete"];
pub const REQUIRED_CAPABILITIES: [&str; 2] = ["status", "ping"];
/// Method names defined by the versioned media worker method manifest (#75 slice).
pub const MEDIA_METHODS: [&str; 8] = [
    "media.open", "media.overview", "media.read", "media.inspect",
    "media.search", "media.search.index", "media.search.consistency", "media.search.embedding",
];
/// Administration methods (settings/model management) defined by the #77 slice.
pub const MEDIA_ADMIN_METHODS: [&str; 8] = ["media.admin.runtime", "media.admin.maintain", "media.admin.index", "media.admin.analyze", "media.admin.music", "media.admin.inspectDelivery", "media.admin.access", "media.admin.recon"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClientInfo {
    pub name: String,
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BuildInfo {
    pub name: String,
    pub version: String,
    pub target: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Hello {
    pub token: String,
    pub protocol_min: u32,
    pub protocol_max: u32,
    pub schema_version: u32,
    pub capabilities: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub required_capabilities: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client: Option<ClientInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Ready {
    pub protocol_version: u32,
    pub schema_version: u32,
    pub build: BuildInfo,
    pub capabilities: Vec<String>,
    pub worker_pid: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Req {
    pub id: ReqId,
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<JsonValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deadline_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Accepted {
    pub id: ReqId,
    pub job_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Event {
    pub id: ReqId,
    pub job_id: String,
    pub seq: u64,
    pub data: JsonValue,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Credit {
    pub job_id: String,
    #[serde(default)]
    pub events: u64,
    #[serde(default)]
    pub bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Cancel {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<ReqId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Pull {
    pub id: ReqId,
    pub job_id: String,
    pub artifact_id: String,
    pub offset: u64,
    pub max_bytes: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deadline_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Blob {
    pub id: ReqId,
    pub artifact_id: String,
    pub offset: u64,
    pub total_bytes: u64,
    #[serde(with = "serde_bytes")]
    pub data: Vec<u8>,
    pub eof: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Done {
    pub id: ReqId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    pub result: JsonValue,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Fail {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<ReqId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    pub error: DomainErrorInfo,
}

/// Worker -> host reverse inference request. `ctx` is the originating call context (its runtime
/// cancellation signal is never serialized) and `deadline_ms` is the remaining relative budget.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InferReq {
    pub id: InferId,
    /// The worker-issued request id (`Req::id`) of the request whose handler is waiting for this
    /// inference. The host binds identity from its own pending-request snapshot for this id and
    /// never from the untrusted `ctx` payload.
    pub parent_request_id: ReqId,
    pub operation: HostInferOperation,
    pub input: JsonValue,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deadline_ms: Option<u64>,
    pub ctx: CallCtx,
}

/// Host -> worker reverse inference success. Only the structured result crosses the wire; the host
/// resolves any provider credential locally and never sends it to the worker.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InferRes {
    pub id: InferId,
    pub result: HostInferResult,
}

/// Host -> worker reverse inference failure. Messages are bounded and content-free.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InferFail {
    pub id: InferId,
    pub error: DomainErrorInfo,
}

/// Worker -> host cancellation of an outstanding reverse inference request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InferCancel {
    pub id: InferId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum WireMessage {
    Hello(Hello),
    Ready(Ready),
    Req(Req),
    Accepted(Accepted),
    Event(Event),
    Credit(Credit),
    Cancel(Cancel),
    Pull(Pull),
    Blob(Blob),
    Done(Done),
    Fail(Fail),
    #[serde(rename = "inferReq")]
    InferReq(InferReq),
    #[serde(rename = "inferRes")]
    InferRes(InferRes),
    #[serde(rename = "inferFail")]
    InferFail(InferFail),
    #[serde(rename = "inferCancel")]
    InferCancel(InferCancel),
}

impl WireMessage {
    pub fn message_type(&self) -> &'static str {
        match self {
            WireMessage::Hello(_) => "hello",
            WireMessage::Ready(_) => "ready",
            WireMessage::Req(_) => "req",
            WireMessage::Accepted(_) => "accepted",
            WireMessage::Event(_) => "event",
            WireMessage::Credit(_) => "credit",
            WireMessage::Cancel(_) => "cancel",
            WireMessage::Pull(_) => "pull",
            WireMessage::Blob(_) => "blob",
            WireMessage::Done(_) => "done",
            WireMessage::Fail(_) => "fail",
            WireMessage::InferReq(_) => "inferReq",
            WireMessage::InferRes(_) => "inferRes",
            WireMessage::InferFail(_) => "inferFail",
            WireMessage::InferCancel(_) => "inferCancel",
        }
    }
}

/// Data frames are event and blob; every other message is control and is written first.
pub fn message_flags(message: &WireMessage) -> u8 {
    match message {
        WireMessage::Event(_) | WireMessage::Blob(_) => FLAG_DATA,
        _ => FLAG_CONTROL,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub flags: u8,
    pub payload: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProtocolError {
    FrameTooLarge { length: usize, max: usize },
    FrameTooSmall,
    UnknownFlags(u8),
    Encode(String),
    Decode(String),
    TrailingBytes,
}

impl ProtocolError {
    /// Stable, content-free category used by sanitized worker logs.
    pub fn category(&self) -> &'static str {
        match self {
            ProtocolError::FrameTooLarge { .. } => "frame_too_large",
            ProtocolError::FrameTooSmall => "frame_too_small",
            ProtocolError::UnknownFlags(_) => "unknown_flags",
            ProtocolError::Encode(_) => "encode_failed",
            ProtocolError::Decode(_) => "invalid_cbor",
            ProtocolError::TrailingBytes => "trailing_bytes",
        }
    }
}

impl std::fmt::Display for ProtocolError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ProtocolError::FrameTooLarge { length, max } => {
                write!(f, "frame too large ({length} > {max})")
            }
            ProtocolError::FrameTooSmall => write!(f, "frame length must include flags and payload"),
            ProtocolError::UnknownFlags(flags) => write!(f, "unknown frame flags: {flags}"),
            ProtocolError::Encode(_) => write!(f, "message could not be encoded as CBOR"),
            ProtocolError::Decode(_) => write!(f, "frame payload is not a valid protocol message"),
            ProtocolError::TrailingBytes => write!(f, "frame payload has trailing bytes"),
        }
    }
}

impl std::error::Error for ProtocolError {}

#[derive(Debug)]
pub enum FrameReadError {
    Io(std::io::Error),
    UnexpectedEof,
    Protocol(ProtocolError),
}

impl std::fmt::Display for FrameReadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            FrameReadError::Io(error) => write!(f, "io error: {error}"),
            FrameReadError::UnexpectedEof => write!(f, "unexpected end of stream inside a frame"),
            FrameReadError::Protocol(error) => std::fmt::Display::fmt(error, f),
        }
    }
}

impl std::error::Error for FrameReadError {}

impl From<std::io::Error> for FrameReadError {
    fn from(error: std::io::Error) -> Self {
        FrameReadError::Io(error)
    }
}

impl From<ProtocolError> for FrameReadError {
    fn from(error: ProtocolError) -> Self {
        FrameReadError::Protocol(error)
    }
}

fn read_header<R: Read>(reader: &mut R) -> Result<Option<[u8; 4]>, FrameReadError> {
    let mut header = [0u8; 4];
    let mut filled = 0usize;
    while filled < header.len() {
        match reader.read(&mut header[filled..]) {
            Ok(0) => {
                if filled == 0 {
                    return Ok(None);
                }
                return Err(FrameReadError::UnexpectedEof);
            }
            Ok(count) => filled += count,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(FrameReadError::Io(error)),
        }
    }
    Ok(Some(header))
}

/// Read one frame. A clean EOF before the length prefix returns `Ok(None)`.
pub fn read_frame<R: Read>(
    reader: &mut R,
    max_frame_bytes: usize,
) -> Result<Option<Frame>, FrameReadError> {
    let Some(header) = read_header(reader)? else {
        return Ok(None);
    };
    let length = u32::from_be_bytes(header) as usize;
    if length == 0 {
        return Err(ProtocolError::FrameTooSmall.into());
    }
    if length > max_frame_bytes {
        return Err(ProtocolError::FrameTooLarge { length, max: max_frame_bytes }.into());
    }
    let mut body = vec![0u8; length];
    let mut filled = 0usize;
    while filled < body.len() {
        match reader.read(&mut body[filled..]) {
            Ok(0) => return Err(FrameReadError::UnexpectedEof),
            Ok(count) => filled += count,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(FrameReadError::Io(error)),
        }
    }
    let flags = body[0];
    if flags & !KNOWN_FLAGS_MASK != 0 {
        return Err(ProtocolError::UnknownFlags(flags).into());
    }
    Ok(Some(Frame { flags, payload: body[1..].to_vec() }))
}

fn canonical_key_bytes(value: &Value) -> Vec<u8> {
    match value {
        Value::Text(text) => text.as_bytes().to_vec(),
        other => {
            let mut encoded = Vec::new();
            let _ = ciborium::into_writer(other, &mut encoded);
            encoded
        }
    }
}

fn canonicalize(value: Value) -> Value {
    match value {
        Value::Map(entries) => {
            let mut entries: Vec<(Value, Value)> = entries
                .into_iter()
                .map(|(key, entry)| (canonicalize(key), canonicalize(entry)))
                .collect();
            entries.sort_by(|left, right| {
                canonical_key_bytes(&left.0).cmp(&canonical_key_bytes(&right.0))
            });
            Value::Map(entries)
        }
        Value::Array(values) => {
            Value::Array(values.into_iter().map(canonicalize).collect())
        }
        Value::Tag(tag, inner) => Value::Tag(tag, Box::new(canonicalize(*inner))),
        other => other,
    }
}

/// Encode a message with canonical map ordering into raw CBOR bytes.
pub fn encode_cbor(message: &WireMessage) -> Result<Vec<u8>, ProtocolError> {
    let mut raw = Vec::new();
    ciborium::into_writer(message, &mut raw)
        .map_err(|error| ProtocolError::Encode(error.to_string()))?;
    let value: Value = ciborium::from_reader(raw.as_slice())
        .map_err(|error| ProtocolError::Encode(error.to_string()))?;
    let mut canonical = Vec::new();
    ciborium::into_writer(&canonicalize(value), &mut canonical)
        .map_err(|error| ProtocolError::Encode(error.to_string()))?;
    Ok(canonical)
}

/// Byte length of the canonical CBOR encoding of any serializable value.
pub fn canonical_cbor_len<T: Serialize + ?Sized>(value: &T) -> Result<usize, ProtocolError> {
    let mut raw = Vec::new();
    ciborium::into_writer(value, &mut raw)
        .map_err(|error| ProtocolError::Encode(error.to_string()))?;
    let value: Value = ciborium::from_reader(raw.as_slice())
        .map_err(|error| ProtocolError::Encode(error.to_string()))?;
    let mut canonical = Vec::new();
    ciborium::into_writer(&canonicalize(value), &mut canonical)
        .map_err(|error| ProtocolError::Encode(error.to_string()))?;
    Ok(canonical.len())
}

/// Compile-time worker identity reported in the ready handshake.
pub fn build_info() -> BuildInfo {
    BuildInfo {
        name: "dsh-copilot-media-worker".into(),
        version: env!("CARGO_PKG_VERSION").into(),
        target: format!("{}-{}", std::env::consts::ARCH, std::env::consts::OS),
    }
}

/// Decode a protocol message from CBOR payload bytes, rejecting unknown fields and trailing data.
pub fn decode_cbor(payload: &[u8]) -> Result<WireMessage, ProtocolError> {
    let mut slice = payload;
    let message: WireMessage = ciborium::from_reader(&mut slice)
        .map_err(|error| ProtocolError::Decode(error.to_string()))?;
    if !slice.is_empty() {
        return Err(ProtocolError::TrailingBytes);
    }
    Ok(message)
}

/// Build a complete frame: 4-byte BE length, flags byte, canonical CBOR payload.
pub fn encode_frame(
    message: &WireMessage,
    flags: u8,
    max_frame_bytes: usize,
) -> Result<Vec<u8>, ProtocolError> {
    if flags & !KNOWN_FLAGS_MASK != 0 {
        return Err(ProtocolError::UnknownFlags(flags));
    }
    let payload = encode_cbor(message)?;
    let length = 1 + payload.len();
    if length > max_frame_bytes {
        return Err(ProtocolError::FrameTooLarge { length, max: max_frame_bytes });
    }
    let mut frame = Vec::with_capacity(4 + length);
    frame.extend_from_slice(&(length as u32).to_be_bytes());
    frame.push(flags);
    frame.extend_from_slice(&payload);
    Ok(frame)
}

/// Encode a message choosing the protocol-defined control/data flag.
pub fn encode_message(message: &WireMessage, max_frame_bytes: usize) -> Result<Vec<u8>, ProtocolError> {
    encode_frame(message, message_flags(message), max_frame_bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_roundtrip_preserves_flags_and_payload() {
        let message = WireMessage::Req(Req {
            id: 3,
            method: "ping".into(),
            params: Some(serde_json::json!({"echo": "hi"})),
            job_id: None,
            deadline_ms: Some(500),
            idempotency_key: None,
        });
        let bytes = encode_message(&message, DEFAULT_MAX_FRAME_BYTES).expect("encodes");
        let mut reader = bytes.as_slice();
        let frame = read_frame(&mut reader, DEFAULT_MAX_FRAME_BYTES).expect("reads").expect("frame");
        assert_eq!(frame.flags, FLAG_CONTROL);
        assert!(reader.is_empty());
        assert_eq!(decode_cbor(&frame.payload).expect("decodes"), message);
    }

    #[test]
    fn a_zero_length_or_unknown_flag_frame_is_rejected() {
        let mut zero = [0u8; 4].as_slice();
        assert!(matches!(read_frame(&mut zero, 16), Err(FrameReadError::Protocol(ProtocolError::FrameTooSmall))));
        let bytes = [0, 0, 0, 2, 0x80, 0xa0];
        let mut reader = bytes.as_slice();
        assert!(matches!(read_frame(&mut reader, 16), Err(FrameReadError::Protocol(ProtocolError::UnknownFlags(0x80)))));
    }

    #[test]
    fn an_oversize_length_is_rejected_without_allocating_the_body() {
        let bytes = [0xff, 0xff, 0xff, 0xff];
        let mut reader = bytes.as_slice();
        assert!(matches!(read_frame(&mut reader, 16), Err(FrameReadError::Protocol(ProtocolError::FrameTooLarge { length: 4294967295, max: 16 }))));
    }

    #[test]
    fn trailing_bytes_and_garbage_are_rejected() {
        assert!(matches!(decode_cbor(&[0xff]), Err(ProtocolError::Decode(_))));
        let mut message = encode_cbor(&WireMessage::Hello(Hello {
            token: "t".into(), protocol_min: 1, protocol_max: 1, schema_version: 1,
            capabilities: vec![], required_capabilities: vec![], client: None,
        })).unwrap();
        message.push(0);
        assert!(matches!(decode_cbor(&message), Err(ProtocolError::TrailingBytes)));
    }

    #[test]
    fn encoding_is_deterministic_and_headers_are_big_endian() {
        let message = WireMessage::Done(Done { id: 1, job_id: None, result: serde_json::json!({"b": 2, "a": 1}) });
        let frame = encode_message(&message, DEFAULT_MAX_FRAME_BYTES).unwrap();
        assert_eq!(u32::from_be_bytes(frame[0..4].try_into().unwrap()) as usize, frame.len() - 4);
        assert_eq!(frame, encode_message(&message, DEFAULT_MAX_FRAME_BYTES).unwrap());
        let mut reader = frame.as_slice();
        let decoded = read_frame(&mut reader, DEFAULT_MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(decoded.payload, encode_cbor(&message).unwrap());
    }
}
