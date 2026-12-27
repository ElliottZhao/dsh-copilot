//! Spec #55 / #57: explicit reconnaissance through the real worker binary over the stdio protocol.
//!
//! The local machine has no whisper.cpp CLI/model configured, so the transcript path in this
//! target honestly reports `analyzer_unavailable`; the real ffmpeg frame extraction, SQLite state,
//! cached artifact pull and default-off behavior are exercised against the real worker process.
//! Deterministic transcript+frame behavior with an injected `SpeechTranscriber` lives in
//! `tests/media_recon.rs`.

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
use sha2::{Digest, Sha256};

static NEXT: AtomicU64 = AtomicU64::new(1);
const TOKEN: &str = "{{TOKEN_recon_rpc}}";

struct Harness { child: Child, stdin: ChildStdin, frames: Receiver<Frame> }

impl Harness {
    fn spawn(db: &Path) -> Self {
        Self::spawn_with_env(db, &[])
    }
    fn spawn_with_env(db: &Path, env: &[(&str, &str)]) -> Self {
        let mut command = Command::new(env!("CARGO_BIN_EXE_dsh-copilot-media-worker"));
        command
            .env("DSH_MEDIA_WORKER_TOKEN", TOKEN)
            .env("DSH_MEDIA_WORKER_TEST_HOOKS", "0")
            .env("DSH_MEDIA_DB_PATH", db)
            .env_remove("DSH_MEDIA_WHISPER_CLI")
            .env_remove("DSH_MEDIA_WHISPER_MODEL")
            .env_remove("DSH_MEDIA_RECON_ENABLED")
            .env_remove("DSH_MEDIA_RECON_GATE_PASSED")
            .env_remove("DSH_MEDIA_RECON_WAIT_MS")
            .env_remove("DSH_MEDIA_RECON_MAX_MEDIA_PER_TURN")
            .env_remove("DSH_MEDIA_RECON_MAX_AUDIO_MS_PER_TURN")
            .env_remove("DSH_MEDIA_RECON_MAX_FRAMES_PER_TURN")
            .env_remove("DSH_MEDIA_RECON_MAX_JOBS_PER_TURN")
            .env_remove("DSH_MEDIA_RECON_MAX_AUDIO_MS_PER_SESSION")
            .env_remove("DSH_MEDIA_RECON_MAX_FRAMES_PER_SESSION")
            .env_remove("DSH_MEDIA_RECON_MAX_SPEECH_CALLS_PER_SESSION")
            .env_remove("DSH_MEDIA_RECON_MAX_JOBS_PER_SESSION");
        for (key, value) in env { command.env(key, value); }
        let mut child = command
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())
            .spawn().expect("spawn worker");
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            while let Ok(Some(frame)) = read_frame(&mut reader, DEFAULT_MAX_FRAME_BYTES) {
                if tx.send(frame).is_err() { break; }
            }
        });
        let mut harness = Self { child, stdin, frames: rx };
        harness.send(&WireMessage::Hello(Hello {
            token: TOKEN.into(), protocol_min: 1, protocol_max: 1, schema_version: SCHEMA_VERSION,
            capabilities: ["status", "ping", "media", "credit", "artifacts", "cancel", "events"].iter().map(|value| value.to_string()).collect(),
            required_capabilities: vec!["status".into(), "ping".into()], client: None,
        }));
        match harness.message() {
            WireMessage::Ready(ready) => assert!(ready.capabilities.contains(&"media".to_string())),
            other => panic!("expected ready: {other:?}"),
        }
        harness
    }
    fn send(&mut self, message: &WireMessage) {
        let bytes = encode_message(message, DEFAULT_MAX_FRAME_BYTES).unwrap();
        self.stdin.write_all(&bytes).unwrap();
        self.stdin.flush().unwrap();
    }
    fn message(&self) -> WireMessage {
        let frame = self.frames.recv_timeout(Duration::from_secs(20)).expect("worker frame");
        decode_cbor(&frame.payload).expect("decode")
    }
    fn request(&mut self, req: Req) -> WireMessage {
        self.send(&WireMessage::Req(req));
        loop {
            match self.message() {
                WireMessage::Event(_) => continue,
                m @ (WireMessage::Done(_) | WireMessage::Fail(_)) => return m,
                other => panic!("unexpected response: {other:?}"),
            }
        }
    }
    fn done(&mut self, req: Req) -> Value {
        match self.request(req) {
            WireMessage::Done(done) => done.result,
            other => panic!("expected done: {other:?}"),
        }
    }
    fn fail(&mut self, req: Req) -> dsh_copilot_contracts::error::DomainErrorInfo {
        match self.request(req) {
            WireMessage::Fail(fail) => fail.error,
            other => panic!("expected fail: {other:?}"),
        }
    }
    fn close(mut self) {
        drop(self.stdin);
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            if self.child.try_wait().unwrap().is_some() { break; }
            if std::time::Instant::now() > deadline { let _ = self.child.kill(); panic!("worker did not exit"); }
            thread::sleep(Duration::from_millis(10));
        }
    }
}

fn temp_dir() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("dsh-media-recon-rpc-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join(name)
}

fn ctx(path: Option<&Path>, request_id: &str) -> Value {
    ctx_for_principal("owner", "session-1", path, request_id)
}

fn ctx_for_principal(principal: &str, session: &str, path: Option<&Path>, request_id: &str) -> Value {
    let inputs = match path {
        Some(path) => {
            let value = path.to_string_lossy().to_string();
            vec![json!({"kind":"local_path","locator":value,"hostPath":value,"displayName":"fixture"})]
        }
        None => vec![],
    };
    json!({
        "actor": { "principal": { "id": principal, "kind": "owner" }, "scopes": [{"kind":"session","id":session}], "isSubagent": false, "roles": ["media-user"] },
        "purpose": "tool", "requestId": request_id, "turnId": "turn-1", "inputs": inputs, "imageCapability": "supported"
    })
}

fn req(id: ReqId, method: &str, params: Value, job_id: Option<&str>, idempotency_key: Option<&str>) -> Req {
    Req { id, method: method.into(), params: Some(params), job_id: job_id.map(str::to_string), deadline_ms: None, idempotency_key: idempotency_key.map(str::to_string) }
}

fn media_params(input: Value, ctx: Value) -> Value { json!({ "input": input, "ctx": ctx }) }

#[test]
fn real_worker_explicit_recon_overview_extracts_a_real_frame_and_defaults_never_start_recon() {
    let dir = temp_dir();
    let db = dir.join("media.sqlite");
    let source = dir.join("tiny.mkv");
    fs::copy(fixture("tiny-2s.mkv"), &source).unwrap();
    let mut harness = Harness::spawn(&db);

    // Default open and overview (omitted recon, recon:false, confirm:true) create no recon state.
    let opened = harness.done(req(1, "media.open", media_params(json!({"source":{"kind":"local_path","locator":source.to_string_lossy()}}), ctx(Some(&source), "rpc-recon-open-1")), None, Some("idem-recon-open-1")));
    let media_id = opened["mediaId"].as_str().unwrap().to_string();
    assert!(opened.get("reconnaissance").is_none());
    assert!(opened.get("reconJobId").is_none());
    for (index, body) in [json!({"mediaId": media_id}), json!({"mediaId": media_id, "recon": false}), json!({"mediaId": media_id, "confirm": true})].into_iter().enumerate() {
        let result = harness.done(req(2 + index as u32, "media.overview", media_params(body, ctx(None, &format!("rpc-recon-default-{index}"))), None, None));
        assert!(result.get("reconnaissance").is_none(), "default overview must not return reconnaissance");
        assert!(result.get("reconJobId").is_none());
    }
    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_jobs", [], |row| row.get::<_, i64>(0)).unwrap(), 0, "default/confirm-only overview never starts a recon job");
        assert_eq!(conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1 AND modality='speech'", [&media_id], |row| row.get::<_, i64>(0)).unwrap(), 0);
        assert_eq!(conn.query_row("SELECT count(*) FROM sampling_plans WHERE media_id=?1 AND policy='recon'", [&media_id], |row| row.get::<_, i64>(0)).unwrap(), 0);
    }

    // Explicit recon:true without a whisper CLI/model: honest partial with real ffmpeg keyframes
    // spread across the whole timeline (up to four within the hard pixel budget).
    let overview_request_id = "rpc-recon-overview-explicit";
    let overview = harness.done(req(10, "media.overview", media_params(json!({"mediaId": media_id, "recon": true}), ctx(None, overview_request_id)), None, None));
    let recon = overview.get("reconnaissance").expect("explicit recon overview returns reconnaissance");
    assert_eq!(recon["status"], "partial");
    assert_eq!(recon["reason"], "analyzer_unavailable");
    assert_eq!(recon["coverageUnknown"], true);
    assert_eq!(recon["reused"], false);
    assert_eq!(recon["notice"]["provenance"], "system");
    let job_id = recon["jobId"].as_str().unwrap().to_string();
    assert_eq!(overview["reconJobId"], job_id);
    let sampled = &recon["sampled"];
    let windows = sampled["audioWindows"].as_array().unwrap();
    assert!(windows.is_empty(), "no audio window is reported as sampled when the speech analyzer is unconfigured");
    assert_eq!(sampled["sampledAudioMs"], 0);
    let frame_times = sampled["frameTimesMs"].as_array().unwrap();
    assert_eq!(frame_times.len(), 4);
    assert!(frame_times.windows(2).all(|pair| pair[0].as_u64().unwrap() < pair[1].as_u64().unwrap()));
    let frame_at = frame_times[0].as_u64().unwrap();
    let observations = recon["observations"].as_array().unwrap();
    assert_eq!(observations.len(), 4, "no transcript is fabricated when speech analysis is unconfigured");
    let frame = &observations[0];
    assert_eq!(frame["kind"], "frame");
    assert_eq!(frame["atMs"].as_u64().unwrap(), frame_at);
    assert_eq!(frame["basis"], "observed");
    assert_eq!(frame["verification"], "frame_confirmed");
    assert_eq!(frame["sourceStream"], "video");
    assert_eq!(frame["analyzer"], "ffmpeg-frame-extractor");
    assert!(frame["streamId"].is_string());
    let evidence_id = frame["evidenceIds"][0].as_str().unwrap().to_string();
    let artifact_id = frame["artifactId"].as_str().unwrap().to_string();
    // No raw path or base64 in the returned result.
    let serialized = serde_json::to_string(&overview).unwrap();
    assert!(!serialized.contains(source.to_string_lossy().as_ref()));
    assert!(!serialized.contains("base64"));

    // Durable job / snapshot / observation rows with the explicit owner binding.
    let (expected_sha, expected_bytes) = {
        let conn = rusqlite::Connection::open(&db).unwrap();
        let (status, reason, origin, owner): (String, String, String, String) = conn.query_row(
            "SELECT status, reason, origin, owner_principal_id FROM media_recon_jobs WHERE job_id=?1", [&job_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        ).unwrap();
        assert_eq!((status.as_str(), reason.as_str(), origin.as_str(), owner.as_str()), ("partial", "analyzer_unavailable", "explicit", "owner"));
        assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_observations WHERE job_id=?1", [&job_id], |row| row.get::<_, i64>(0)).unwrap(), 4);
        assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_snapshots WHERE job_id=?1 AND reconnaissance_json IS NOT NULL", [&job_id], |row| row.get::<_, i64>(0)).unwrap(), 1);
        assert_eq!(conn.query_row("SELECT count(*) FROM media_evidence WHERE evidence_id=?1 AND modality='visual' AND kind='frame'", [&evidence_id], |row| row.get::<_, i64>(0)).unwrap(), 1);
        assert_eq!(conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1 AND modality='speech'", [&media_id], |row| row.get::<_, i64>(0)).unwrap(), 0);
        assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_observations WHERE media_id=?1 AND kind='frame_observation'", [opened["mediaId"].as_str().unwrap()], |row| row.get::<_, i64>(0)).unwrap(), 0, "no host isolated frame extractor exists: frame_observation must never be produced or cached");
        assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_snapshots WHERE job_id=?1 AND reconnaissance_json LIKE '%frame_observation%'", [&job_id], |row| row.get::<_, i64>(0)).unwrap(), 0);
        let (sha, length): (String, i64) = conn.query_row("SELECT sha256, byte_length FROM media_inspect_frames WHERE artifact_id=?1 AND media_id=?2", rusqlite::params![artifact_id, media_id], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
        (sha, length as u64)
    };

    // Pull the same recon frame artifact under the host request id that asked for the overview.
    harness.send(&WireMessage::Credit(Credit { job_id: overview_request_id.into(), events: 0, bytes: 1_000_000 }));
    harness.send(&WireMessage::Pull(Pull { id: 100, job_id: overview_request_id.into(), artifact_id: artifact_id.clone(), offset: 0, max_bytes: 512 * 1024, deadline_ms: None }));
    let bytes = match harness.message() {
        WireMessage::Blob(blob) => {
            assert_eq!(blob.offset, 0);
            assert_eq!(blob.total_bytes, expected_bytes);
            assert_eq!(blob.data.len() as u64, expected_bytes);
            assert!(blob.eof);
            blob.data
        }
        other => panic!("expected blob: {other:?}"),
    };
    let hex: String = Sha256::digest(&bytes).iter().map(|byte| format!("{byte:02x}")).collect();
    assert_eq!(hex, expected_sha);
    assert!(bytes.starts_with(&[0xff, 0xd8]), "pulled artifact is a real JPEG frame");

    // media_read returns the same frame evidence id; media.inspect reuses the cached artefact.
    let read = harness.done(req(11, "media.read", media_params(json!({"mediaId": media_id, "modalities": ["visual"]}), ctx(None, "rpc-recon-read")), None, Some("idem-recon-read")));
    assert!(read["items"].as_array().unwrap().iter().any(|item| item["evidenceId"] == evidence_id.as_str() && item["modality"] == "visual"));
    let inspect = harness.done(req(12, "media.inspect", media_params(json!({"mediaId": media_id, "range": {"startMs": frame_at, "endMs": (frame_at + 1000).min(opened["durationMs"].as_u64().unwrap())}, "fps": 1, "resolution": "160x120", "modalities": ["frames"]}), ctx(None, "rpc-recon-inspect-reuse")), None, Some("idem-recon-inspect-reuse")));
    assert_eq!(inspect["reused"], true, "the recon frame is a reusable inspect cache entry");
    assert_eq!(inspect["frames"][0]["artifact"]["artifactId"], artifact_id.as_str());

    // Repeating explicit recon overview reuses the same job; foreign callers are denied and create no job.
    let repeated = harness.done(req(13, "media.overview", media_params(json!({"mediaId": media_id, "recon": true}), ctx(None, "rpc-recon-overview-repeat")), None, None));
    assert_eq!(repeated["reconJobId"], job_id.as_str());
    assert_eq!(repeated["reconnaissance"]["reused"], true);
    assert_eq!(repeated["reconnaissance"]["observations"].as_array().map(Vec::len), Some(0), "already delivered observations must not be repeated over the real worker RPC");
    let repeated_notice = repeated["reconnaissance"]["notice"]["value"].as_str().unwrap();
    assert!(repeated_notice.contains("already delivered"), "reused notice must explain the omitted observations: {repeated_notice}");
    for hint in ["media_read", "media_search", "media_inspect"] {
        assert!(repeated_notice.contains(hint), "reused notice must explain continuation ({hint}): {repeated_notice}");
    }
    let denied = harness.fail(req(14, "media.overview", media_params(json!({"mediaId": media_id, "recon": true}), ctx_for_principal("intruder", "session-2", None, "rpc-recon-foreign")), None, None));
    assert_eq!(denied.code, DomainErrorCode::MediaSourceUnauthorized);
    assert!(!denied.message.contains(source.to_string_lossy().as_ref()));
    // Explicit recon on open of the same owned asset reuses that completed job too.
    let reopened = harness.done(req(15, "media.open", media_params(json!({"source":{"kind":"local_path","locator":source.to_string_lossy()}, "recon": true}), ctx(Some(&source), "rpc-recon-open-explicit")), None, Some("idem-recon-open-explicit")));
    assert_eq!(reopened["deduplicated"], true);
    assert_eq!(reopened["reconJobId"], job_id.as_str());
    assert_eq!(reopened["reconnaissance"]["reused"], true);
    assert_eq!(reopened["reconnaissance"]["observations"].as_array().map(Vec::len), Some(0));
    // Default overview still returns no reconstruction after an explicit job exists.
    let default_again = harness.done(req(16, "media.overview", media_params(json!({"mediaId": media_id}), ctx(None, "rpc-recon-default-again")), None, None));
    assert!(default_again.get("reconnaissance").is_none());
    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_jobs", [], |row| row.get::<_, i64>(0)).unwrap(), 1, "repeat explicit/default calls must not multiply recon jobs");
        assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_observations", [], |row| row.get::<_, i64>(0)).unwrap(), 4);
    }
    harness.close();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn real_worker_recon_requires_an_idempotency_key_for_open_and_validates_input() {
    let dir = temp_dir();
    let db = dir.join("media.sqlite");
    let source = dir.join("tiny.mkv");
    fs::copy(fixture("tiny-2s.mkv"), &source).unwrap();
    let mut harness = Harness::spawn(&db);
    let opened = harness.done(req(1, "media.open", media_params(json!({"source":{"kind":"local_path","locator":source.to_string_lossy()}}), ctx(Some(&source), "rpc-recon2-open")), None, Some("idem-recon2-open")));
    let media_id = opened["mediaId"].as_str().unwrap();
    // A non-boolean recon is rejected by the strict additive contract instead of being coerced.
    let invalid = harness.fail(req(2, "media.overview", media_params(json!({"mediaId": media_id, "recon": "yes"}), ctx(None, "rpc-recon2-invalid")), None, None));
    assert_eq!(invalid.code, DomainErrorCode::MediaInvalidInput);
    // Unknown fields remain rejected.
    let unknown = harness.fail(req(3, "media.overview", media_params(json!({"mediaId": media_id, "recon": true, "summary": "free text"}), ctx(None, "rpc-recon2-unknown")), None, None));
    assert_eq!(unknown.code, DomainErrorCode::MediaInvalidInput);
    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_jobs", [], |row| row.get::<_, i64>(0)).unwrap(), 0, "invalid recon input must not start anything");
    }
    // media.open without idempotencyKey remains rejected, independent of recon.
    let missing_key = harness.fail(req(4, "media.open", media_params(json!({"source":{"kind":"local_path","locator":source.to_string_lossy()}, "recon": true}), ctx(Some(&source), "rpc-recon2-open-nokey")), None, None));
    assert_eq!(missing_key.code, DomainErrorCode::MediaInvalidInput);
    harness.close();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn real_worker_rejects_inspect_ranges_longer_than_thirty_seconds() {
    let dir = temp_dir();
    let db = dir.join("media.sqlite");
    let source = dir.join("long-31s.wav");
    let status = std::process::Command::new("ffmpeg")
        .args(["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i"])
        .arg("sine=frequency=440:sample_rate=8000:duration=31")
        .args(["-c:a", "pcm_s16le"])
        .arg(&source)
        .status()
        .expect("ffmpeg is required to synthesize the 31s fixture");
    assert!(status.success(), "ffmpeg could synthesize the 31s fixture");
    let mut harness = Harness::spawn(&db);
    let opened = harness.done(req(1, "media.open", media_params(json!({"source":{"kind":"local_path","locator":source.to_string_lossy()}}), ctx(Some(&source), "rpc-30s-open")), None, Some("idem-30s-open")));
    let media_id = opened["mediaId"].as_str().unwrap().to_string();
    assert!(opened["durationMs"].as_u64().unwrap() > 30_000);
    // 30.001s is inside the media duration but over the worker's hard single-range inspect limit.
    let over = harness.fail(
        req(2, "media.inspect", media_params(json!({"mediaId": media_id, "range": {"startMs": 0, "endMs": 30001}, "modalities": ["frames"]}), ctx(None, "rpc-30s-over")),
        None, Some("idem-30s-over")),
    );
    assert_eq!(over.code, DomainErrorCode::MediaBudgetExceeded, "the worker RPC rejects inspect ranges over 30s");
    assert!(!over.message.contains(source.to_string_lossy().as_ref()));
    // Exactly 30s remains accepted by the same worker endpoint.
    let boundary = harness.done(
        req(3, "media.inspect", media_params(json!({"mediaId": media_id, "range": {"startMs": 0, "endMs": 30000}, "modalities": ["audio"]}), ctx(None, "rpc-30s-boundary")),
        None, Some("idem-30s-boundary")),
    );
    assert!(boundary["missing"].as_array().unwrap().iter().any(|value| value == "audio_not_configured"), "the exact 30s boundary request reaches analysis (no speech CLI configured) instead of the range budget error");
    assert!(boundary.get("audio").is_none() || boundary["audio"].is_null(), "no transcript is fabricated at the boundary");
    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_jobs", [], |row| row.get::<_, i64>(0)).unwrap(), 0, "inspecting never starts reconnaissance");
    }
    harness.close();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn real_worker_gate_enabled_open_auto_triggers_and_reuses_one_job_through_overview() {
    let dir = temp_dir();
    let db = dir.join("media.sqlite");
    let source = dir.join("tiny.mkv");
    fs::copy(fixture("tiny-2s.mkv"), &source).unwrap();
    // Host-only env inputs: preference on, publication gate passed, bounded wait. No local
    // whisper CLI/model is configured, so the real ffmpeg frames must still arrive honestly
    // with analyzer_unavailable and no fabricated transcript.
    let mut harness = Harness::spawn_with_env(&db, &[
        ("DSH_MEDIA_RECON_ENABLED", "1"),
        ("DSH_MEDIA_RECON_GATE_PASSED", "1"),
        ("DSH_MEDIA_RECON_WAIT_MS", "5000"),
    ]);
    let source_json = source.to_string_lossy().to_string();
    let opened = harness.done(req(1, "media.open", media_params(json!({"source":{"kind":"local_path","locator":source_json}}), ctx(Some(&source), "rpc-auto-open-1")), None, Some("idem-auto-open-1")));
    let media_id = opened["mediaId"].as_str().unwrap().to_string();
    let job_id = opened["reconJobId"].as_str().expect("gate-enabled open auto-triggers recon and returns job id").to_string();
    assert_eq!(opened["indexing"]["state"], "structure_and_recon");
    assert_eq!(opened["indexing"]["heavyAnalysis"], false, "bounded recon is never reported as full/heavy analysis");
    let notice = opened["notice"].as_str().unwrap();
    assert!(notice.contains("Bounded reconnaissance ran"), "notice must truthfully reflect actual recon run: {notice}");
    assert!(!notice.contains("never transcribes") && !notice.contains("never runs speech"));
    let recon = opened.get("reconnaissance").expect("open returns reconnaissance");
    assert_eq!(recon["jobId"], job_id.as_str());
    assert_eq!(recon["status"], "partial");
    assert_eq!(recon["reason"], "analyzer_unavailable");
    assert_eq!(recon["coverageUnknown"], true);
    assert_eq!(recon["notice"]["provenance"], "system");
    let observations = recon["observations"].as_array().unwrap();
    assert!(observations.iter().any(|observation| observation["kind"] == "frame"), "real ffmpeg frames are returned");
    assert!(observations.iter().all(|observation| observation["kind"] != "transcript"), "without a speech analyzer no transcript may be fabricated");
    assert!(opened.get("summary").is_none());
    let serialized = serde_json::to_string(&opened).unwrap();
    assert!(!serialized.contains(&source_json), "no raw source path in the auto recon result");

    // Default overview reads the same completed job without any explicit recon flag.
    let overview = harness.done(req(2, "media.overview", media_params(json!({"mediaId": media_id}), ctx(None, "rpc-auto-overview-1")), None, None));
    assert_eq!(overview["reconJobId"], job_id.as_str());
    assert_eq!(overview["reconnaissance"]["jobId"], job_id.as_str());
    assert_eq!(overview["reconnaissance"]["status"], "partial");
    assert_eq!(overview["reconnaissance"]["reused"], true);
    assert_eq!(overview["reconnaissance"]["reason"], "analyzer_unavailable");
    assert!(overview["notice"].as_str().unwrap().contains("Bounded reconnaissance status"));

    // Repeating open (same source, deduplicated) reuses that durable job; no second job or analysis.
    let repeated = harness.done(req(3, "media.open", media_params(json!({"source":{"kind":"local_path","locator":source_json}}), ctx(Some(&source), "rpc-auto-open-2")), None, Some("idem-auto-open-2")));
    assert_eq!(repeated["deduplicated"], true);
    assert_eq!(repeated["reconJobId"], job_id.as_str());
    assert_eq!(repeated["reconnaissance"]["reused"], true);
    // recon:false explicitly opts out for this call even though the effective policy is on.
    let skipped = harness.done(req(4, "media.overview", media_params(json!({"mediaId": media_id, "recon": false}), ctx(None, "rpc-auto-overview-skip")), None, None));
    assert!(skipped.get("reconnaissance").is_none());
    assert!(skipped.get("reconJobId").is_none());
    assert!(skipped["notice"].as_str().unwrap().contains("recon:false"));
    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_jobs", [], |row| row.get::<_, i64>(0)).unwrap(), 1, "auto open + default overview + repeat open share exactly one job");
        assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_jobs WHERE origin='automatic'", [], |row| row.get::<_, i64>(0)).unwrap(), 1);
        assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_observations WHERE job_id=?1", [&job_id], |row| row.get::<_, i64>(0)).unwrap(), observations.len() as i64);
        assert_eq!(conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1 AND modality='speech'", [&media_id], |row| row.get::<_, i64>(0)).unwrap(), 0);
    }
    harness.close();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn real_worker_preference_off_disables_automatic_recon_even_when_gate_passed() {
    let dir = temp_dir();
    let db = dir.join("media.sqlite");
    let source = dir.join("tiny.mkv");
    fs::copy(fixture("tiny-2s.mkv"), &source).unwrap();
    let mut harness = Harness::spawn_with_env(&db, &[
        ("DSH_MEDIA_RECON_ENABLED", "0"),
        ("DSH_MEDIA_RECON_GATE_PASSED", "1"),
        ("DSH_MEDIA_RECON_WAIT_MS", "5000"),
    ]);
    let source_json = source.to_string_lossy().to_string();
    let opened = harness.done(req(1, "media.open", media_params(json!({"source":{"kind":"local_path","locator":source_json}}), ctx(Some(&source), "rpc-pref-off-open")), None, Some("idem-pref-off-open")));
    assert!(opened.get("reconnaissance").is_none());
    assert!(opened.get("reconJobId").is_none());
    assert_eq!(opened["indexing"]["state"], "structure_only");
    assert_eq!(opened["indexing"]["heavyAnalysis"], false);
    assert!(opened["notice"].as_str().unwrap().contains("disabled by the user preference"), "notice: {}", opened["notice"]);
    let overview = harness.done(req(2, "media.overview", media_params(json!({"mediaId": opened["mediaId"]}), ctx(None, "rpc-pref-off-overview")), None, None));
    assert!(overview.get("reconnaissance").is_none());
    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_jobs", [], |row| row.get::<_, i64>(0)).unwrap(), 0, "preference off creates no automatic recon job");
        assert_eq!(conn.query_row("SELECT count(*) FROM media_evidence WHERE modality='speech'", [], |row| row.get::<_, i64>(0)).unwrap(), 0);
        assert_eq!(conn.query_row("SELECT count(*) FROM sampling_plans WHERE policy='recon'", [], |row| row.get::<_, i64>(0)).unwrap(), 0);
    }
    harness.close();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn real_worker_turn_quota_defers_the_next_media_reuses_deferred_and_continues_in_a_new_turn() {
    let dir = temp_dir();
    let db = dir.join("media.sqlite");
    let first = dir.join("first.mkv");
    let second = dir.join("second.mkv");
    fs::copy(fixture("tiny-2s.mkv"), &first).unwrap();
    fs::copy(fixture("large-2s.mkv"), &second).unwrap();
    let mut harness = Harness::spawn_with_env(&db, &[
        ("DSH_MEDIA_RECON_ENABLED", "1"),
        ("DSH_MEDIA_RECON_GATE_PASSED", "1"),
        ("DSH_MEDIA_RECON_WAIT_MS", "5000"),
        ("DSH_MEDIA_RECON_MAX_MEDIA_PER_TURN", "1"),
    ]);
    let first_json = first.to_string_lossy().to_string();
    let second_json = second.to_string_lossy().to_string();
    let opened_first = harness.done(req(
        1,
        "media.open",
        media_params(json!({"source": {"kind": "local_path", "locator": first_json}}), ctx(Some(&first), "rpc-quota-open-1")),
        None,
        Some("idem-quota-open-1"),
    ));
    let first_media = opened_first["mediaId"].as_str().unwrap().to_string();
    let first_job = opened_first["reconJobId"].as_str().expect("first automatic recon has a durable job id").to_string();
    assert_eq!(opened_first["reconnaissance"]["status"], "partial", "real frames were extracted without a speech analyzer");
    assert_eq!(opened_first["reconnaissance"]["status"], "partial");
    assert_eq!(opened_first["reconnaissance"]["coverageUnknown"], true);

    // The second distinct attachment in the same turn exceeds the tightened per-turn media cap.
    let opened_second = harness.done(req(
        2,
        "media.open",
        media_params(json!({"source": {"kind": "local_path", "locator": second_json}}), ctx(Some(&second), "rpc-quota-open-2")),
        None,
        Some("idem-quota-open-2"),
    ));
    let second_media = opened_second["mediaId"].as_str().unwrap().to_string();
    let deferred_job = opened_second["reconJobId"].as_str().expect("deferred result carries its persistent job id").to_string();
    assert_ne!(first_job, deferred_job);
    assert_ne!(first_media, second_media);
    assert_eq!(opened_second["reconnaissance"]["status"], "deferred_budget");
    assert_eq!(opened_second["reconnaissance"]["reason"], "turn_quota");
    assert_eq!(opened_second["reconnaissance"]["coverageUnknown"], true);
    assert_eq!(opened_second["reconnaissance"]["observations"].as_array().unwrap().len(), 0);
    assert_eq!(opened_second["indexing"]["state"], "structure_only");
    assert_eq!(opened_second["reconnaissance"]["notice"]["provenance"], "system");
    let deferred_notice = opened_second["reconnaissance"]["notice"]["value"].as_str().unwrap().to_lowercase();
    assert!(deferred_notice.contains("deferred") && deferred_notice.contains("quota") && deferred_notice.contains("continue"), "notice: {deferred_notice}");
    assert!(!serde_json::to_string(&opened_second).unwrap().contains(&second_json));

    // Same-turn repeated open reuses the same deferred job rather than creating or retrying one.
    let repeated_second = harness.done(req(
        3,
        "media.open",
        media_params(json!({"source": {"kind": "local_path", "locator": second_json}}), ctx(Some(&second), "rpc-quota-open-2-repeat")),
        None,
        Some("idem-quota-open-2-repeat"),
    ));
    assert_eq!(repeated_second["reconJobId"], deferred_job.as_str());
    assert_eq!(repeated_second["reconnaissance"]["status"], "deferred_budget");
    assert_eq!(repeated_second["reconnaissance"]["reused"], true);

    // The first accepted media still reuses its own completed job and is not charged twice.
    let first_again = harness.done(req(
        4,
        "media.overview",
        media_params(json!({"mediaId": first_media}), ctx(None, "rpc-quota-overview-1")),
        None,
        None,
    ));
    assert_eq!(first_again["reconJobId"], first_job.as_str());
    assert_eq!(first_again["reconnaissance"]["status"], "partial");
    assert_eq!(first_again["reconnaissance"]["reused"], true);

    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_jobs", [], |row| row.get::<_, i64>(0)).unwrap(), 2);
        let (status, attempts): (String, i64) = conn.query_row(
            "SELECT status, attempts FROM media_recon_jobs WHERE job_id=?1", [&deferred_job],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).unwrap();
        assert_eq!((status.as_str(), attempts), ("deferred_budget", 0));
        assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_observations WHERE job_id=?1", [&deferred_job], |row| row.get::<_, i64>(0)).unwrap(), 0);
        assert_eq!(conn.query_row("SELECT count(*) FROM sampling_plans WHERE media_id=?1 AND policy='recon'", [&second_media], |row| row.get::<_, i64>(0)).unwrap(), 0);
        assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_ledger WHERE scope_kind='turn' AND media_id<>''", [], |row| row.get::<_, i64>(0)).unwrap(), 1);
        assert_eq!(conn.query_row("SELECT SUM(jobs) FROM media_recon_ledger WHERE scope_kind='session'", [], |row| row.get::<_, i64>(0)).unwrap(), 1);
    }

    // A later turn resets only the turn quota; the durable deferred row is not retried
    // automatically, while this explicit new default-policy trigger is admitted as a new job.
    let mut next_turn = ctx(None, "rpc-quota-overview-2-next-turn");
    next_turn["turnId"] = json!("turn-2");
    let continued = harness.done(req(
        5,
        "media.overview",
        media_params(json!({"mediaId": second_media}), next_turn),
        None,
        None,
    ));
    let continued_job = continued["reconJobId"].as_str().expect("new turn creates its own job");
    assert_ne!(continued_job, deferred_job.as_str());
    assert_eq!(continued["reconnaissance"]["status"], "partial", "real frames were extracted for the continued media");
    assert_eq!(continued["reconnaissance"]["coverageUnknown"], true);
    assert!(continued["reconnaissance"]["observations"].as_array().unwrap().iter().any(|observation| observation["kind"] == "frame"));
    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_jobs", [], |row| row.get::<_, i64>(0)).unwrap(), 3);
        let (status, attempts): (String, i64) = conn.query_row(
            "SELECT status, attempts FROM media_recon_jobs WHERE job_id=?1", [&deferred_job],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).unwrap();
        assert_eq!((status.as_str(), attempts), ("deferred_budget", 0), "the deferred row stays terminal");
    }
    harness.close();
    let _ = fs::remove_dir_all(&dir);
}
