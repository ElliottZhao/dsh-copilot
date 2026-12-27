//! Spec #55 / #57: deterministic public-behavior tests for explicit minimal reconnaissance.
//! These run the real worker domain core with the real ffmpeg frame extractor and an injected
//! deterministic `SpeechTranscriber` (no local whisper.cpp CLI/model is installed here).

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use dsh_copilot_contracts::core::{Actor, CallPurpose, CallCtx, CancelSignal, Principal, PrincipalKind, ScopeKind, ScopeRef, TimeRange};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::ports::HostInferOperation;
use dsh_copilot_contracts::media::{
    MediaCallCtx, MediaImageCapability, MediaInputGrant, MediaInputKind, MediaInspectModality,
    MediaInspectRequest, MediaOpenRequest, MediaOverviewRequest, MediaReadRequest, MediaReconBasis,
    MediaReconAdminAction, MediaReconAdminRequest, MediaReconObservationKind, MediaReconProvenance, MediaReconReason, MediaReconSourceStream, MediaReconStatus,
    MediaReconnaissance,
    MediaReconVerification, MediaSourceRequest, ReconCancelRequest, ReconCancelStatus, ReconEnsureRequest, ReconPolicy,
    ReconSnapshotRequest,
};
use dsh_copilot_media_worker::media::{
    ArtifactBytes, HostInferCall, HostInferPort, MediaCore, MediaCoreConfig, MediaError, MediaResult, ReconBudget,
    SpeechAnalyzerIdentity, SpeechTranscriber, TranscriptResult, TranscriptSegment, VramProbe,
};
use rusqlite::{params, Connection};

static NEXT: AtomicU64 = AtomicU64::new(1);

fn temp_dir(tag: &str) -> PathBuf {
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("dsh-media-recon-{tag}-{}-{id}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("temp dir");
    dir
}

fn crate_fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join(name)
}

fn gold_fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().parent().unwrap()
        .join("docs").join("implementation").join("media").join("gold").join("fixtures").join(name)
}

fn ctx_for(host_path: Option<&Path>, request_id: &str) -> MediaCallCtx {
    let locator = host_path.map(|path| path.to_string_lossy().to_string()).unwrap_or_default();
    let inputs = host_path.map(|_| vec![MediaInputGrant {
        kind: MediaInputKind::LocalPath,
        locator: locator.clone(),
        host_path: locator.clone(),
        attachment_id: None,
        display_name: Some("fixture".into()),
        declared_bytes: None,
    }]).unwrap_or_default();
    MediaCallCtx {
        call: CallCtx {
            actor: Actor {
                principal: Principal { id: "owner".into(), kind: PrincipalKind::Owner },
                scopes: vec![ScopeRef { kind: ScopeKind::Session, id: "session-1".into() }],
                is_subagent: false, agent_id: None, cwd: None, roles: vec!["media-user".into()],
            },
            purpose: CallPurpose::Tool,
            request_id: request_id.into(),
            deadline: None,
            signal: None,
        },
        turn_id: "turn-1".into(),
        inputs,
        image_capability: MediaImageCapability::Supported,
        lineage: None,
    }
}

fn foreign_ctx(request_id: &str) -> MediaCallCtx {
    let mut ctx = ctx_for(None, request_id);
    ctx.call.actor.principal.id = "intruder".into();
    ctx.call.actor.scopes = vec![ScopeRef { kind: ScopeKind::Session, id: "session-2".into() }];
    ctx
}

fn open_request(source: &Path, recon: Option<bool>) -> MediaOpenRequest { 
    MediaOpenRequest { recon_opt_out: None,  recon, source: MediaSourceRequest::LocalPath { locator: source.to_string_lossy().into() } }
}

fn overview(media_id: &str, recon: Option<bool>) -> MediaOverviewRequest { 
    MediaOverviewRequest { recon_opt_out: None,  media_id: media_id.into(), range: None, level: None, limit: None, confirm: None, recon }
}

fn scalar(conn: &Connection, sql: &str, media_id: &str) -> i64 {
    conn.query_row(sql, [media_id], |row| row.get(0)).unwrap()
}

fn count_jobs(db: &Path) -> i64 {
    let conn = Connection::open(db).unwrap();
    conn.query_row("SELECT count(*) FROM media_recon_jobs", [], |row| row.get(0)).unwrap()
}

struct WorkingSpeech {
    calls: Arc<AtomicU64>,
    ranges: Arc<Mutex<Vec<TimeRange>>>,
}

impl WorkingSpeech {
    fn new() -> (Self, Arc<AtomicU64>, Arc<Mutex<Vec<TimeRange>>>) {
        let calls = Arc::new(AtomicU64::new(0));
        let ranges = Arc::new(Mutex::new(Vec::new()));
        (Self { calls: calls.clone(), ranges: ranges.clone() }, calls, ranges)
    }
}

impl SpeechTranscriber for WorkingSpeech {
    fn identity(&self) -> SpeechAnalyzerIdentity {
        SpeechAnalyzerIdentity {
            analyzer_id: "deterministic-test-asr".into(),
            analyzer_version: "1".into(),
            model: Some("fixture-asr".into()),
            language: Some("en".into()),
        }
    }
    fn transcribe(&self, _path: &Path, _stream_index: u32, range: TimeRange, _ctx: &MediaCallCtx) -> MediaResult<TranscriptResult> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.ranges.lock().unwrap().push(range);
        let start = range.start_ms.max(0) as u64;
        let end = range.end_ms.max(0) as u64;
        if end <= start {
            return Ok(TranscriptResult { segments: Vec::new(), language: Some("en".into()) });
        }
        let span = end - start;
        let mid = start + span / 2;
        Ok(TranscriptResult {
            language: Some("en".into()),
            segments: vec![
                TranscriptSegment { start_ms: start + span / 10, end_ms: mid, text: "Bounded recon transcript alpha.".into() },
                TranscriptSegment { start_ms: mid, end_ms: end - span / 10, text: "Second half bounded speech.".into() },
            ],
        })
    }
}

struct EmptySpeech {
    calls: Arc<AtomicU64>,
}
impl SpeechTranscriber for EmptySpeech {
    fn identity(&self) -> SpeechAnalyzerIdentity {
        SpeechAnalyzerIdentity { analyzer_id: "deterministic-test-asr".into(), analyzer_version: "1".into(), model: Some("fixture-asr".into()), language: Some("en".into()) }
    }
    fn transcribe(&self, _path: &Path, _stream_index: u32, _range: TimeRange, _ctx: &MediaCallCtx) -> MediaResult<TranscriptResult> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(TranscriptResult { language: Some("en".into()), segments: Vec::new() })
    }
}

struct FailingSpeech {
    calls: Arc<AtomicU64>,
}
impl SpeechTranscriber for FailingSpeech {
    fn identity(&self) -> SpeechAnalyzerIdentity {
        SpeechAnalyzerIdentity { analyzer_id: "failing-test-asr".into(), analyzer_version: "1".into(), model: Some("fixture-asr".into()), language: None }
    }
    fn transcribe(&self, _path: &Path, _stream_index: u32, _range: TimeRange, _ctx: &MediaCallCtx) -> MediaResult<TranscriptResult> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Err(MediaError::new(DomainErrorCode::MediaAnalysisFailed, "test speech analyzer failed"))
    }
}

struct BlockingSpeech {
    calls: AtomicU64,
    entered: (Mutex<bool>, Condvar),
    release: (Mutex<bool>, Condvar),
}
impl BlockingSpeech {
    fn new() -> Self {
        Self {
            calls: AtomicU64::new(0),
            entered: (Mutex::new(false), Condvar::new()),
            release: (Mutex::new(false), Condvar::new()),
        }
    }
    fn wait_entered(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut flag = self.entered.0.lock().unwrap();
        while !*flag {
            let Some(left) = deadline.checked_duration_since(Instant::now()) else { return false; };
            let (guard, _) = self.entered.1.wait_timeout(flag, left).unwrap();
            flag = guard;
        }
        true
    }
    fn force_release(&self) {
        *self.release.0.lock().unwrap() = true;
        self.release.1.notify_all();
    }
}
impl SpeechTranscriber for BlockingSpeech {
    fn identity(&self) -> SpeechAnalyzerIdentity {
        SpeechAnalyzerIdentity { analyzer_id: "blocking-test-asr".into(), analyzer_version: "1".into(), model: Some("fixture-asr".into()), language: Some("en".into()) }
    }
    fn transcribe(&self, _path: &Path, _stream_index: u32, range: TimeRange, ctx: &MediaCallCtx) -> MediaResult<TranscriptResult> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        {
            let mut flag = self.entered.0.lock().unwrap();
            *flag = true;
            self.entered.1.notify_all();
        }
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            if ctx.call.is_cancelled() {
                return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled"));
            }
            let flag = self.release.0.lock().unwrap();
            if *flag { break; }
            if Instant::now() >= deadline { break; }
            let _ = self.release.1.wait_timeout(flag, Duration::from_millis(10)).unwrap();
        }
        Ok(TranscriptResult { language: Some("en".into()), segments: vec![TranscriptSegment { start_ms: range.start_ms.max(0) as u64, end_ms: range.end_ms.max(0) as u64, text: "unblocked transcript".into() }] })
    }
}

pub(crate) struct FixedVramProbe(pub Option<u64>);
impl VramProbe for FixedVramProbe {
    fn free_vram_bytes(&self) -> Option<u64> { self.0 }
}

fn core_with_speech(db: &Path, speech: Arc<dyn SpeechTranscriber>) -> MediaCore {
    let mut config = MediaCoreConfig::new(db);
    config.speech = Some(speech);
    // Deterministic admission reading (4 GiB) so the test does not depend on the real GPU probe.
    config.vram_probe = Some(Arc::new(FixedVramProbe(Some(4 * 1024 * 1024 * 1024))));
    MediaCore::open_with_config(config).expect("open media core with injected speech")
}

fn test_video_source(dir: &Path) -> PathBuf {
    let source = dir.join("tiny.mkv");
    fs::copy(crate_fixture("tiny-2s.mkv"), &source).unwrap();
    source
}

#[test]
fn explicit_recon_overview_returns_real_transcript_and_frame_observations_and_reuses_evidence() {
    let dir = temp_dir("happy");
    let db = dir.join("media.sqlite");
    let source = test_video_source(&dir);
    let (speech, calls, ranges) = WorkingSpeech::new();
    let core = core_with_speech(&db, Arc::new(speech));
    let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "recon-open")).unwrap();
    let media_id = opened.media_id.clone();
    assert!(opened.reconnaissance.is_none(), "default open must not recon");
    let before_audio = fs::read(&source).unwrap();

    // Default overview (omitted or false) never creates a recon job, never calls ASR and never
    // treats `confirm` as an alias for `recon`.
    for (index, recon) in [None, Some(false)].into_iter().enumerate() {
        let default = core.overview(overview(&media_id, recon), ctx_for(None, &format!("recon-default-{index}"))).unwrap();
        assert!(default.reconnaissance.is_none());
        assert!(default.recon_job_id.is_none());
    }
    let mut confirmed = overview(&media_id, None);
    confirmed.confirm = Some(true);
    let by_confirm = core.overview(confirmed, ctx_for(None, "recon-confirm-not-alias")).unwrap();
    assert!(by_confirm.reconnaissance.is_none(), "confirm:true alone must not start reconnaissance");
    assert_eq!(count_jobs(&db), 0, "default/confirm-only overview creates no recon job");
    assert_eq!(calls.load(Ordering::SeqCst), 0, "default overview must not run speech analysis");
    let conn = Connection::open(&db).unwrap();
    assert_eq!(scalar(&conn, "SELECT count(*) FROM sampling_plans WHERE media_id=?1 AND policy='recon'", &media_id), 0);
    assert_eq!(scalar(&conn, "SELECT count(*) FROM media_evidence WHERE media_id=?1 AND modality='speech' AND kind='transcript'", &media_id), 0);
    drop(conn);

    // Explicit recon:true: three stratified bounded windows, four real ffmpeg keyframes, real injected-ASR transcripts.
    let result = core.overview(overview(&media_id, Some(true)), ctx_for(None, "recon-overview-explicit")).unwrap();
    let recon = result.reconnaissance.clone().expect("explicit recon must return reconnaissance");
    assert_eq!(result.recon_job_id.as_deref(), Some(recon.job_id.as_deref().unwrap()));
    assert_eq!(recon.status, MediaReconStatus::Complete, "reason={:?} obs={:?}", recon.reason, recon.observations);
    assert!(recon.coverage_unknown, "sampled window and frame leave everything else coverage unknown");
    assert_eq!(recon.sampled.audio_windows.len(), 3);
    for window in &recon.sampled.audio_windows {
        assert!(window.end_ms > window.start_ms);
        assert!(window.end_ms - window.start_ms <= 8_000, "each audio window stays within the eight-second window target");
    }
    for pair in recon.sampled.audio_windows.windows(2) {
        assert!(pair[0].end_ms <= pair[1].start_ms, "stratified windows never overlap or repeat: {:?} {:?}", pair[0], pair[1]);
    }
    assert_eq!(recon.sampled.audio_windows[0].start_ms, 0);
    assert_eq!(recon.sampled.audio_windows[2].end_ms, opened.duration_ms);
    assert_eq!(recon.sampled.sampled_audio_ms, opened.duration_ms);
    assert_eq!(recon.sampled.frame_times_ms.len(), 4, "up to four keyframes spread along the timeline");
    let frame_at = recon.sampled.frame_times_ms[0];
    assert!(frame_at > 0 && frame_at < opened.duration_ms);
    assert!(recon.sampled.frame_times_ms.windows(2).all(|pair| pair[0] < pair[1]), "frame times are distinct and ordered");
    assert_eq!(calls.load(Ordering::SeqCst), 3, "one speech call per stratified audio window");
    let requested = ranges.lock().unwrap().clone();
    assert_eq!(requested.len(), 3);
    for (requested, window) in requested.iter().zip(recon.sampled.audio_windows.iter()) {
        assert_eq!((requested.start_ms as u64, requested.end_ms as u64), (window.start_ms, window.end_ms));
    }

    let transcripts: Vec<_> = recon.observations.iter().filter(|observation| observation.kind == MediaReconObservationKind::Transcript).collect();
    let frames: Vec<_> = recon.observations.iter().filter(|observation| observation.kind == MediaReconObservationKind::Frame).collect();
    assert_eq!(transcripts.len(), 6, "two real transcript segments per window become six observations");
    assert_eq!(frames.len(), 4, "four real ffmpeg frames become four observations");
    let conn = Connection::open(&db).unwrap();
    let audio_stream_id: String = conn.query_row("SELECT stream_id FROM media_streams WHERE media_id=?1 AND kind='audio'", [&media_id], |row| row.get(0)).unwrap();
    let video_stream_id: String = conn.query_row("SELECT stream_id FROM media_streams WHERE media_id=?1 AND kind='video'", [&media_id], |row| row.get(0)).unwrap();
    for observation in &transcripts {
        assert!(observation.start_ms.is_some() && observation.end_ms.is_some());
        assert!(observation.start_ms.unwrap() < observation.end_ms.unwrap());
        assert!(recon.sampled.audio_windows.iter().any(|window| observation.start_ms.unwrap() >= window.start_ms && observation.end_ms.unwrap() <= window.end_ms), "transcript segment stays inside one sampled window");
        assert_eq!(observation.stream_id.as_deref(), Some(audio_stream_id.as_str()));
        assert_eq!(observation.evidence_ids.len(), 1);
        let text = observation.text.as_ref().expect("transcript text");
        assert_eq!(text.provenance, MediaReconProvenance::UntrustedMedia);
        assert!(text.value.contains("bounded") || text.value.contains("Bounded"));
        assert_eq!(observation.basis, MediaReconBasis::Observed);
        assert_eq!(observation.analyzer, "deterministic-test-asr");
        assert_eq!(observation.model.as_deref(), Some("fixture-asr"));
        assert_eq!(observation.version, "1");
        assert_eq!(observation.source_stream, MediaReconSourceStream::Audio);
        assert_eq!(observation.verification, MediaReconVerification::AudioConfirmed);
        let (evidence_id, modality, kind, payload): (String, String, String, String) = conn.query_row(
            "SELECT evidence_id, modality, kind, payload_json FROM media_evidence WHERE evidence_id=?1", [&observation.evidence_ids[0]],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        ).unwrap();
        assert_eq!((evidence_id.as_str(), modality.as_str(), kind.as_str()), (observation.evidence_ids[0].as_str(), "speech", "transcript"));
        assert!(payload.contains(&text.value), "transcript evidence is the same immutable record");
    }
    for (index, frame) in frames.iter().enumerate() {
        assert_eq!(frame.at_ms, Some(recon.sampled.frame_times_ms[index]));
        assert_eq!(frame.stream_id.as_deref(), Some(video_stream_id.as_str()));
        assert_eq!(frame.evidence_ids.len(), 1);
        assert!(frame.artifact_id.is_some());
        assert_eq!(frame.basis, MediaReconBasis::Observed);
        assert_eq!(frame.analyzer, "ffmpeg-frame-extractor");
        assert_eq!(frame.version, "1");
        assert_eq!(frame.source_stream, MediaReconSourceStream::Video);
        assert_eq!(frame.verification, MediaReconVerification::FrameConfirmed);
        let (frame_ev, frame_modality, frame_kind): (String, String, String) = conn.query_row(
            "SELECT evidence_id, modality, kind FROM media_evidence WHERE evidence_id=?1", [&frame.evidence_ids[0]],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).unwrap();
        assert_eq!((frame_ev.as_str(), frame_modality.as_str(), frame_kind.as_str()), (frame.evidence_ids[0].as_str(), "visual", "frame"));
    }
    let frame = &frames[0];
    let artifact_id = frame.artifact_id.clone().expect("frame observation carries its worker artifact id");
    assert_eq!(recon.notice.provenance, MediaReconProvenance::System);
    assert_eq!(recon.limits.policy_version, 1);
    assert_eq!(recon.limits.used.observations, 10);
    assert_eq!(recon.limits.used.frames, 4);
    assert_eq!(recon.limits.used.audio_windows, 3);
    assert_eq!(recon.limits.used.audio_ms, opened.duration_ms);
    assert_eq!(recon.limits.used.analyzer_calls, 3);
    assert_eq!(recon.limits.max_retries, 0);
    assert!(recon.limits.used.total_pixels <= recon.limits.max_total_pixels);
    assert_eq!(recon.truncated, false);

    // Durable job / snapshot / observations / sampling plans / coverage.
    let job_id = recon.job_id.clone().unwrap();
    let (status, stored_owner, stored_origin): (String, String, String) = conn.query_row(
        "SELECT status, owner_principal_id, origin FROM media_recon_jobs WHERE job_id=?1", [&job_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    ).unwrap();
    assert_eq!((status.as_str(), stored_owner.as_str(), stored_origin.as_str()), ("complete", "owner", "explicit"));
    assert_eq!(scalar(&conn, "SELECT count(*) FROM media_recon_observations WHERE job_id=?1", &job_id) as usize, recon.observations.len());
    assert_eq!(scalar(&conn, "SELECT count(*) FROM media_recon_snapshots WHERE job_id=?1 AND reconnaissance_json IS NOT NULL", &job_id), 1);
    assert_eq!(scalar(&conn, "SELECT count(*) FROM sampling_plans WHERE media_id=?1 AND policy='recon' AND executed=1", &media_id), 7, "three audio windows plus four frames");
    assert_eq!(scalar(&conn, "SELECT count(*) FROM media_coverage WHERE media_id=?1 AND modality='speech'", &media_id), 3);
    assert_eq!(scalar(&conn, "SELECT count(*) FROM media_coverage WHERE media_id=?1 AND modality='visual' AND coverage_kind='sampled'", &media_id), 4);
    let mut speech_statement = conn.prepare("SELECT start_ms, end_ms FROM media_coverage WHERE media_id=?1 AND modality='speech' ORDER BY start_ms, end_ms").unwrap();
    let speech_spans: Vec<(u64, u64)> = speech_statement.query_map([&media_id], |row| Ok((row.get::<_, i64>(0)? as u64, row.get::<_, i64>(1)? as u64))).unwrap().map(Result::unwrap).collect();
    let expected_windows: Vec<(u64, u64)> = recon.sampled.audio_windows.iter().map(|window| (window.start_ms, window.end_ms)).collect();
    assert_eq!(speech_spans, expected_windows, "only the sampled windows are speech coverage");
    let mut visual_statement = conn.prepare("SELECT start_ms, end_ms FROM media_coverage WHERE media_id=?1 AND modality='visual' AND coverage_kind='sampled' ORDER BY start_ms, end_ms").unwrap();
    let visual_spans: Vec<(u64, u64)> = visual_statement.query_map([&media_id], |row| Ok((row.get::<_, i64>(0)? as u64, row.get::<_, i64>(1)? as u64))).unwrap().map(Result::unwrap).collect();
    let expected_visual: Vec<(u64, u64)> = recon.sampled.frame_times_ms.iter().map(|at| (*at, (*at + 1).min(opened.duration_ms))).collect();
    assert_eq!(visual_spans, expected_visual, "only sampled frame points are sampled visual coverage");
    drop(speech_statement);
    drop(visual_statement);
    let plan_json: String = conn.query_row("SELECT plan_json FROM media_recon_jobs WHERE job_id=?1", [&job_id], |row| row.get(0)).unwrap();
    let plan_json: serde_json::Value = serde_json::from_str(&plan_json).unwrap();
    assert_eq!(plan_json["strata"].as_array().map(Vec::len), Some(3), "the persisted plan records three disjoint strata");
    assert_eq!(plan_json["audio"]["windows"].as_array().map(Vec::len), Some(3));
    assert_eq!(plan_json["frames"]["items"].as_array().map(Vec::len), Some(4));
    assert_eq!(plan_json["budget"]["maxRetries"], 0);
    assert!(plan_json["audio"]["windows"][0].get("reason").is_some());
    // No free-text summary column or table is introduced by recon storage.
    for table in ["media_recon_jobs", "media_recon_snapshots", "media_recon_observations"] {
        let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})")).unwrap();
        let columns: Vec<String> = stmt.query_map([], |row| row.get::<_, String>(1)).unwrap().filter_map(std::result::Result::ok).collect();
        assert!(columns.iter().all(|column| !column.to_ascii_lowercase().contains("summary")), "{table} must not persist free-text summaries: {columns:?}");
    }
    let summary_tables: i64 = conn.query_row("SELECT count(*) FROM sqlite_master WHERE type='table' AND lower(name) LIKE '%summary%'", [], |row| row.get(0)).unwrap();
    assert_eq!(summary_tables, 0);
    // Observations and evidence are immutable while the media exists.
    assert!(conn.execute("UPDATE media_recon_observations SET text='tampered' WHERE job_id=?1", [&job_id]).is_err());
    assert!(conn.execute("DELETE FROM media_recon_observations WHERE job_id=?1", [&job_id]).is_err());
    drop(conn);

    // The same evidence is readable through media_read and searchable.
    let read = core.read(MediaReadRequest { media_id: media_id.clone(), range: Some(TimeRange { start_ms: 0, end_ms: opened.duration_ms as i64 }), modalities: Some(vec!["speech".into()]), limit: Some(50), max_chars: Some(20000), cursor: None, confirm: None }, ctx_for(None, "recon-read-speech")).unwrap();
    let expected_transcript_ids: Vec<String> = transcripts.iter().flat_map(|o| o.evidence_ids.clone()).collect();
    for observation in &transcripts {
        let expected_text = observation.text.as_ref().unwrap().value.as_str();
        for id in &observation.evidence_ids {
            assert!(read.items.iter().any(|item| &item.evidence_id == id && item.text == expected_text), "transcript evidence {id} must be readable");
        }
    }
    assert_eq!(expected_transcript_ids.len(), 6);
    let read_visual = core.read(MediaReadRequest { media_id: media_id.clone(), range: None, modalities: Some(vec!["visual".into()]), limit: Some(50), max_chars: Some(20000), cursor: None, confirm: None }, ctx_for(None, "recon-read-visual")).unwrap();
    assert!(read_visual.items.iter().any(|item| item.evidence_id == frame.evidence_ids[0] && item.kind.as_deref() == Some("frame")));
    // The frame is also reusable by the existing inspect cache with the exact same request shape.
    let inspect = core.inspect(MediaInspectRequest {
        media_id: media_id.clone(),
        range: Some(TimeRange { start_ms: frame_at as i64, end_ms: (frame_at + 1000).min(opened.duration_ms) as i64 }),
        modalities: Some(vec![MediaInspectModality::Frames]),
        fps: Some(1.0), resolution: Some("160x120".into()), size: None, crop: None, defer_delivery: None,
    }, ctx_for(None, "recon-inspect-reuse")).unwrap();
    assert!(inspect.result.reused, "recon frame artifact is reused by inspect");
    assert_eq!(inspect.result.frames.len(), 1);
    assert_eq!(inspect.result.frames[0].artifact.artifact_id, artifact_id);
    assert_eq!(inspect.artifacts.len(), 1);
    let ArtifactBytes { reference, bytes } = &inspect.artifacts[0];
    assert_eq!(reference.artifact_id, artifact_id);
    assert!(bytes.starts_with(&[0xff, 0xd8]) && bytes.len() > 100, "real jpeg artifact bytes");
    assert_eq!(reference.bytes as usize, bytes.len());
    assert_eq!(reference.sha256, { use sha2::{Digest, Sha256}; Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect::<String>() });

    // Repeat explicit overview reuses the owner's completed recon instead of paying twice.
    let repeated = core.overview(overview(&media_id, Some(true)), ctx_for(None, "recon-overview-repeat")).unwrap();
    let reused = repeated.reconnaissance.expect("stored recon projection");
    assert_eq!(repeated.recon_job_id.as_deref(), Some(job_id.as_str()));
    assert!(reused.reused, "repeat returns the stored projection flagged reused");
    assert_eq!(reused.job_id.as_deref(), Some(job_id.as_str()));
    assert!(reused.observations.is_empty(), "already delivered observations are not repeated in a reused result");
    assert!(reused.notice.value.contains("already delivered"));
    assert!(reused.notice.value.contains("media_read") && reused.notice.value.contains("media_search") && reused.notice.value.contains("media_inspect"));
    assert_eq!(calls.load(Ordering::SeqCst), 3, "repeat explicit overview must not run speech again");
    assert_eq!(count_jobs(&db), 1);
    // Refresh policy creates a fresh explicit job (no default expansion; same stratified plan).
    let refreshed = core.recon().ensure(ReconEnsureRequest { media_id: media_id.clone(), range: None, policy: Some(ReconPolicy::Refresh), confirm: None }, &ctx_for(None, "recon-refresh")).unwrap();
    assert!(refreshed.reconnaissance.reused, "refresh reuses cached raw evidence under a fresh job");
    assert_ne!(refreshed.job_id, job_id);
    assert_eq!(refreshed.reconnaissance.sampled.audio_windows.len(), 3);
    assert_eq!(refreshed.reconnaissance.sampled.frame_times_ms.len(), 4);
    assert_eq!(count_jobs(&db), 2, "refresh adds one explicit job only");
    // Snapshot seam exposes this owner's projection only.
    let snapshot = core.recon().snapshot(ReconSnapshotRequest { media_id: media_id.clone(), range: None }, &ctx_for(None, "recon-snapshot")).unwrap();
    assert!(snapshot.snapshot.ready);
    assert!(snapshot.reconnaissance.is_some());
    let foreign_snapshot = core.recon().snapshot(ReconSnapshotRequest { media_id: media_id.clone(), range: None }, &foreign_ctx("recon-snapshot-foreign")).unwrap_err();
    assert_eq!(foreign_snapshot.code, DomainErrorCode::MediaSourceUnauthorized, "recon projections are owner/grant scoped");

    // No raw paths or base64 in the public result or persisted projection.
    let serialized = serde_json::to_string(&result).unwrap();
    assert!(!serialized.contains(source.to_string_lossy().as_ref()), "no raw source path");
    assert!(!serialized.contains("base64"));
    assert_eq!(fs::read(&source).unwrap(), before_audio, "original media must never be modified");
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn wall_budget_stops_further_work_without_retrying_or_unbounded_analysis() {
    let dir = temp_dir("wall-budget");
    let db = dir.join("media.sqlite");
    let source = test_video_source(&dir);
    let calls = Arc::new(AtomicU64::new(0));
    let speech: Arc<dyn SpeechTranscriber> = Arc::new(SlowSpeech { calls: calls.clone(), delay: Duration::from_millis(150) });
    let budget = ReconBudget { max_wall_ms: 100, ..ReconBudget::default() };
    let core = core_with_budget(&db, Some(speech), None, budget, 4 * GIB);
    let (media_id, _duration, recon) = open_and_recon(&core, &source, "wall-budget");
    assert_eq!(recon.status, MediaReconStatus::Partial);
    assert_eq!(recon.reason, Some(MediaReconReason::BudgetExhausted));
    assert_eq!(recon.limits.max_wall_ms, 100);
    assert!(recon.limits.used.wall_ms >= 100, "wall usage reflects the real elapsed time");
    assert_eq!(calls.load(Ordering::SeqCst), 1, "the first slow window finishes, then no other work starts");
    assert_eq!(recon.limits.used.analyzer_calls, 1);
    assert_eq!(recon.sampled.audio_windows.len(), 1);
    assert_eq!(recon.limits.used.audio_windows, 1);
    assert!(recon.sampled.frame_times_ms.is_empty(), "the wall deadline is checked before frame extraction too");
    assert_eq!(recon.limits.used.frames, 0);
    assert!(!recon.observations.is_empty());
    assert!(recon.observations.iter().all(|observation| observation.kind == MediaReconObservationKind::Transcript));
    assert!(recon.coverage_unknown);
    assert_system_notice_mentions(&recon, "budget_exhausted");
    assert_eq!(count_jobs(&db), 1);
    let repeated = core.overview(overview(&media_id, Some(true)), ctx_for(None, "wall-budget-repeat")).unwrap().reconnaissance.unwrap();
    assert!(repeated.reused);
    assert_eq!(repeated.status, MediaReconStatus::Partial);
    assert_eq!(calls.load(Ordering::SeqCst), 1, "reusing the terminal partial result never retries analysis");
    assert_eq!(count_jobs(&db), 1);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn analyzer_call_budget_stops_remaining_windows_and_keeps_completed_evidence() {
    let dir = temp_dir("analyzer-call-budget");
    let db = dir.join("media.sqlite");
    let source = test_video_source(&dir);
    let (speech, calls, _ranges) = WorkingSpeech::new();
    let speech: Arc<dyn SpeechTranscriber> = Arc::new(speech);
    let budget = ReconBudget { max_analyzer_calls: 1, ..ReconBudget::default() };
    let core = core_with_budget(&db, Some(speech), None, budget, 4 * GIB);
    let (media_id, _duration, recon) = open_and_recon(&core, &source, "analyzer-call-budget");
    assert_eq!(recon.status, MediaReconStatus::Partial);
    assert_eq!(recon.reason, Some(MediaReconReason::BudgetExhausted));
    assert_eq!(recon.limits.max_analyzer_calls, 1);
    assert_eq!(recon.limits.used.analyzer_calls, 1);
    assert_eq!(calls.load(Ordering::SeqCst), 1, "only the first of three sampled windows calls ASR");
    assert_eq!(recon.sampled.audio_windows.len(), 1);
    assert_eq!(recon.limits.used.audio_windows, 1);
    assert_eq!(recon.sampled.audio_windows[0].start_ms, 0, "the admitted window is the first stratum");
    assert_eq!(recon.sampled.frame_times_ms.len(), 4, "frames stay inside their own bounded work and are delivered");
    assert_eq!(recon.limits.used.frames, 4);
    assert_eq!(recon.observations.iter().filter(|o| o.kind == MediaReconObservationKind::Transcript).count(), 2);
    assert_eq!(recon.observations.iter().filter(|o| o.kind == MediaReconObservationKind::Frame).count(), 4);
    let conn = Connection::open(&db).unwrap();
    assert_eq!(scalar(&conn, "SELECT count(*) FROM media_evidence WHERE media_id=?1 AND kind='transcript'", &media_id), 2);
    assert_eq!(scalar(&conn, "SELECT count(*) FROM media_inspect_frames WHERE media_id=?1", &media_id), 4);
    let (status, reason): (String, Option<String>) = conn.query_row("SELECT status, reason FROM media_recon_jobs WHERE job_id=?1", [recon.job_id.as_deref().unwrap()], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
    assert_eq!((status.as_str(), reason.as_deref()), ("partial", Some("budget_exhausted")));
    let plan: serde_json::Value = serde_json::from_str(&conn.query_row("SELECT plan_json FROM media_recon_jobs WHERE job_id=?1", [recon.job_id.as_deref().unwrap()], |row| row.get::<_, String>(0)).unwrap()).unwrap();
    assert_eq!(plan["audio"]["windows"].as_array().unwrap().len(), 3, "the plan records what was requested; sampled records only what was delivered");
    assert_eq!(plan["frames"]["items"].as_array().unwrap().len(), 4);
    drop(conn);
    assert_system_notice_mentions(&recon, "budget_exhausted");
    assert!(recon.coverage_unknown);
    let repeated = core.overview(overview(&media_id, Some(true)), ctx_for(None, "analyzer-call-budget-repeat")).unwrap().reconnaissance.unwrap();
    assert!(repeated.reused);
    assert_eq!(repeated.sampled.audio_windows.len(), 1);
    assert_eq!(calls.load(Ordering::SeqCst), 1, "the terminal partial result is never retried or expanded");
    assert_eq!(count_jobs(&db), 1);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn observation_and_character_caps_truncate_delivered_observations_but_keep_evidence() {
    // ---- maxObservations ----
    {
        let dir = temp_dir("obs-budget");
        let db = dir.join("media.sqlite");
        let source = test_video_source(&dir);
        let (speech, calls, _) = WorkingSpeech::new();
        let speech: Arc<dyn SpeechTranscriber> = Arc::new(speech);
        let budget = ReconBudget { max_observations: 3, ..ReconBudget::default() };
        let core = core_with_budget(&db, Some(speech), None, budget, 4 * GIB);
        let (media_id, _duration, recon) = open_and_recon(&core, &source, "obs-budget");
        assert_eq!(recon.status, MediaReconStatus::Partial);
        assert_eq!(recon.reason, Some(MediaReconReason::BudgetExhausted));
        assert_eq!(recon.limits.max_observations, 3);
        assert_eq!(recon.observations.len(), 3);
        assert_eq!(recon.limits.used.observations, 3);
        assert!(recon.truncated, "dropping observations at the cap must be marked as truncated");
        assert!(recon.observations.iter().all(|o| o.kind == MediaReconObservationKind::Transcript));
        let sum: usize = recon.observations.iter().filter_map(|o| o.text.as_ref()).map(|t| t.value.chars().count()).sum();
        assert_eq!(recon.limits.used.chars, sum as u64);
        assert_eq!(recon.limits.used.frames, 4, "frames were extracted within budget before output caps were applied");
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        assert_eq!(recon.limits.max_observation_chars, 400);
        assert_eq!(recon.limits.max_total_chars, 4_000);
        let conn = Connection::open(&db).unwrap();
        assert_eq!(scalar(&conn, "SELECT count(*) FROM media_evidence WHERE media_id=?1 AND kind='transcript'", &media_id), 6, "completed transcript evidence is preserved");
        assert_eq!(scalar(&conn, "SELECT count(*) FROM media_evidence WHERE media_id=?1 AND kind='frame'", &media_id), 4, "completed frame evidence is preserved");
        assert_eq!(scalar(&conn, "SELECT count(*) FROM media_recon_observations WHERE job_id=?1", recon.job_id.as_deref().unwrap()), 3);
        drop(conn);
        assert_system_notice_mentions(&recon, "budget_exhausted");
        assert!(recon.notice.value.to_lowercase().contains("truncated"));
        assert!(recon.coverage_unknown);
        drop(core);
        let _ = fs::remove_dir_all(&dir);
    }
    // ---- maxObservationChars ----
    {
        let dir = temp_dir("obs-char-budget");
        let db = dir.join("media.sqlite");
        let source = test_video_source(&dir);
        let (speech, _calls, _) = WorkingSpeech::new();
        let speech: Arc<dyn SpeechTranscriber> = Arc::new(speech);
        let budget = ReconBudget { max_observation_chars: 12, ..ReconBudget::default() };
        let core = core_with_budget(&db, Some(speech), None, budget, 4 * GIB);
        let (media_id, _duration, recon) = open_and_recon(&core, &source, "obs-char-budget");
        assert_eq!(recon.status, MediaReconStatus::Partial);
        assert_eq!(recon.reason, Some(MediaReconReason::BudgetExhausted));
        assert_eq!(recon.limits.max_observation_chars, 12);
        assert!(recon.truncated);
        let transcripts: Vec<_> = recon.observations.iter().filter(|o| o.kind == MediaReconObservationKind::Transcript).collect();
        assert_eq!(transcripts.len(), 6);
        for transcript in &transcripts {
            let text = transcript.text.as_ref().expect("transcript text");
            assert_eq!(text.value.chars().count(), 12, "each overlong observation is truncated to the per-observation cap");
            assert_eq!(text.truncated, Some(true));
            assert_eq!(text.provenance, MediaReconProvenance::UntrustedMedia);
        }
        let total_chars = recon.limits.used.chars;
        assert_eq!(total_chars, 72);
        assert!(total_chars <= recon.limits.max_total_chars as u64);
        assert_eq!(recon.limits.used.observations as usize, recon.observations.len());
        assert_eq!(recon.limits.used.frames, 4);
        let conn = Connection::open(&db).unwrap();
        assert_eq!(scalar(&conn, "SELECT count(*) FROM media_evidence WHERE media_id=?1 AND kind='transcript'", &media_id), 6);
        assert_eq!(scalar(&conn, "SELECT count(*) FROM media_evidence WHERE media_id=?1 AND kind='frame'", &media_id), 4);
        drop(conn);
        assert_system_notice_mentions(&recon, "budget_exhausted");
        assert!(recon.coverage_unknown);
        drop(core);
        let _ = fs::remove_dir_all(&dir);
    }
    // ---- maxTotalChars ----
    {
        let dir = temp_dir("total-char-budget");
        let db = dir.join("media.sqlite");
        let source = test_video_source(&dir);
        let (speech, _calls, _) = WorkingSpeech::new();
        let speech: Arc<dyn SpeechTranscriber> = Arc::new(speech);
        let budget = ReconBudget { max_total_chars: 20, ..ReconBudget::default() };
        let core = core_with_budget(&db, Some(speech), None, budget, 4 * GIB);
        let (media_id, _duration, recon) = open_and_recon(&core, &source, "total-char-budget");
        assert_eq!(recon.status, MediaReconStatus::Partial);
        assert_eq!(recon.reason, Some(MediaReconReason::BudgetExhausted));
        assert_eq!(recon.limits.max_total_chars, 20);
        assert!(recon.truncated);
        assert_eq!(recon.limits.used.chars, 20);
        let transcript_count = recon.observations.iter().filter(|o| o.kind == MediaReconObservationKind::Transcript).count();
        assert_eq!(transcript_count, 1, "once the total character cap is spent no further text observation is emitted");
        let text = recon.observations.iter().find_map(|o| o.text.as_ref()).expect("one partial transcript");
        assert_eq!(text.value.chars().count(), 20);
        assert_eq!(text.truncated, Some(true));
        let total: usize = recon.observations.iter().filter_map(|o| o.text.as_ref()).map(|t| t.value.chars().count()).sum();
        assert_eq!(total, 20);
        assert_eq!(recon.limits.used.chars, total as u64);
        assert_eq!(recon.limits.used.frames, 4, "non-text frame evidence is still delivered within the observation count cap");
        assert_eq!(recon.observations.iter().filter(|o| o.kind == MediaReconObservationKind::Frame).count(), 4);
        let conn = Connection::open(&db).unwrap();
        assert_eq!(scalar(&conn, "SELECT count(*) FROM media_evidence WHERE media_id=?1 AND kind='transcript'", &media_id), 6);
        drop(conn);
        assert_system_notice_mentions(&recon, "budget_exhausted");
        assert!(recon.coverage_unknown);
        drop(core);
        let _ = fs::remove_dir_all(&dir);
    }
}

#[test]
fn zero_audio_budget_with_no_deliverable_observations_is_terminal_deferred_budget() {
    let dir = temp_dir("deferred-budget");
    let db = dir.join("media.sqlite");
    let source = dir.join("lecture.wav");
    fs::copy(gold_fixture("lecture-english-events-10s.wav"), &source).unwrap();
    let (speech, calls, _ranges) = WorkingSpeech::new();
    let speech: Arc<dyn SpeechTranscriber> = Arc::new(speech);
    let budget = ReconBudget { max_audio_windows: 0, ..ReconBudget::default() };
    let core = core_with_budget(&db, Some(speech), None, budget, 4 * GIB);
    let (media_id, _duration, recon) = open_and_recon(&core, &source, "deferred-budget");
    assert_eq!(recon.status, MediaReconStatus::DeferredBudget);
    assert_eq!(recon.reason, Some(MediaReconReason::BudgetExhausted));
    assert_eq!(recon.limits.max_audio_windows, 0);
    assert!(recon.observations.is_empty(), "no observation is fabricated when the budget admits no sample");
    assert!(recon.sampled.audio_windows.is_empty());
    assert!(recon.sampled.frame_times_ms.is_empty());
    assert_eq!(recon.limits.used.audio_windows, 0);
    assert_eq!(recon.limits.used.audio_ms, 0);
    assert_eq!(recon.limits.used.frames, 0);
    assert_eq!(recon.limits.used.analyzer_calls, 0);
    assert_eq!(recon.limits.used.observations, 0);
    assert_eq!(calls.load(Ordering::SeqCst), 0, "zero windows means no ASR call and no tag fallback");
    assert!(recon.coverage_unknown);
    assert_system_notice_mentions(&recon, "budget_exhausted");
    let conn = Connection::open(&db).unwrap();
    let (status, reason, attempts): (String, Option<String>, i64) = conn.query_row("SELECT status, reason, attempts FROM media_recon_jobs WHERE job_id=?1", [recon.job_id.as_deref().unwrap()], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap();
    assert_eq!((status.as_str(), reason.as_deref(), attempts), ("deferred_budget", Some("budget_exhausted"), 1));
    assert_eq!(scalar(&conn, "SELECT count(*) FROM media_recon_observations WHERE job_id=?1", recon.job_id.as_deref().unwrap()), 0);
    assert_eq!(scalar(&conn, "SELECT count(*) FROM sampling_plans WHERE media_id=?1 AND policy='recon'", &media_id), 0);
    drop(conn);
    let repeated = core.overview(overview(&media_id, Some(true)), ctx_for(None, "deferred-budget-repeat")).unwrap().reconnaissance.unwrap();
    assert!(repeated.reused);
    assert_eq!(repeated.status, MediaReconStatus::DeferredBudget);
    assert_eq!(repeated.reason, Some(MediaReconReason::BudgetExhausted));
    assert_eq!(calls.load(Ordering::SeqCst), 0, "a deferred_budget result is terminal and not automatically retried");
    assert_eq!(count_jobs(&db), 1);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn vram_admission_requires_analyzer_requirement_plus_margin_and_degrades_honestly() {
    // ---- one byte below analyzer.requiredFreeVramBytes (1GiB) + speechMinFreeVramBytes (1GiB) ----
    {
        let dir = temp_dir("vram-low");
        let db = dir.join("media.sqlite");
        let source = test_video_source(&dir);
        let (speech, calls, _) = WorkingSpeech::new();
        let speech: Arc<dyn SpeechTranscriber> = Arc::new(speech);
        let core = core_with_budget(&db, Some(speech), None, ReconBudget::default(), 2 * GIB - 1);
        let (media_id, _duration, recon) = open_and_recon(&core, &source, "vram-low");
        assert_eq!(recon.status, MediaReconStatus::Partial);
        assert_eq!(recon.reason, Some(MediaReconReason::VramInsufficient));
        assert_eq!(calls.load(Ordering::SeqCst), 0, "insufficient VRAM must prevent the speech analyzer call");
        assert_eq!(recon.limits.used.analyzer_calls, 0);
        assert!(recon.sampled.audio_windows.is_empty());
        assert_eq!(recon.limits.used.audio_windows, 0);
        assert!(recon.observations.iter().all(|o| o.kind == MediaReconObservationKind::Frame), "only real ffmpeg frames survive; no fabricated transcript or tag");
        assert_eq!(recon.observations.len(), 4);
        assert_eq!(recon.limits.used.frames, 4);
        assert!(recon.coverage_unknown);
        assert_system_notice_mentions(&recon, "vram_insufficient");
        let conn = Connection::open(&db).unwrap();
        assert_eq!(scalar(&conn, "SELECT count(*) FROM media_evidence WHERE media_id=?1 AND modality='speech'", &media_id), 0);
        let (status, reason): (String, Option<String>) = conn.query_row("SELECT status, reason FROM media_recon_jobs WHERE job_id=?1", [recon.job_id.as_deref().unwrap()], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
        assert_eq!((status.as_str(), reason.as_deref()), ("partial", Some("vram_insufficient")));
        drop(conn);
        drop(core);
        let _ = fs::remove_dir_all(&dir);
    }
    // ---- exactly 1GiB analyzer requirement + 1GiB margin admits the GPU speech windows ----
    {
        let dir = temp_dir("vram-exact");
        let db = dir.join("media.sqlite");
        let source = test_video_source(&dir);
        let (speech, calls, _) = WorkingSpeech::new();
        let speech: Arc<dyn SpeechTranscriber> = Arc::new(speech);
        let core = core_with_budget(&db, Some(speech), None, ReconBudget::default(), 2 * GIB);
        let (_media_id, _duration, recon) = open_and_recon(&core, &source, "vram-exact");
        assert_eq!(recon.status, MediaReconStatus::Complete, "reason={:?}", recon.reason);
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        assert_eq!(recon.limits.used.analyzer_calls, 3);
        assert_eq!(recon.sampled.audio_windows.len(), 3);
        assert_eq!(recon.observations.iter().filter(|o| o.kind == MediaReconObservationKind::Transcript).count(), 6);
        drop(core);
        let _ = fs::remove_dir_all(&dir);
    }
    // ---- unknown probe reading fails closed exactly like insufficient VRAM ----
    {
        let dir = temp_dir("vram-unknown");
        let db = dir.join("media.sqlite");
        let source = test_video_source(&dir);
        let (speech, calls, _) = WorkingSpeech::new();
        let speech: Arc<dyn SpeechTranscriber> = Arc::new(speech);
        let core = core_with_limits(&db, Some(speech), None, ReconBudget::default(), None, 30_000);
        let (_media_id, _duration, recon) = open_and_recon(&core, &source, "vram-unknown");
        assert_eq!(recon.status, MediaReconStatus::Partial);
        assert_eq!(recon.reason, Some(MediaReconReason::VramInsufficient));
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert_eq!(recon.limits.used.analyzer_calls, 0);
        assert_eq!(recon.observations.len(), 4);
        assert!(recon.observations.iter().all(|o| o.kind == MediaReconObservationKind::Frame));
        assert_system_notice_mentions(&recon, "vram_insufficient");
        drop(core);
        let _ = fs::remove_dir_all(&dir);
    }
}

// ---------------------------------------------------------------------------
// #58 public-behavior tests: stratified sampling, hard budgets, VRAM admission
// and speechless audio-tag fallback. All media/analyzers are deterministic and
// any synthetic media is generated at test time under the system temp dir.
// ---------------------------------------------------------------------------

const GIB: u64 = 1024 * 1024 * 1024;

fn core_with_limits(
    db: &Path,
    speech: Option<Arc<dyn SpeechTranscriber>>,
    host_infer: Option<Arc<dyn HostInferPort>>,
    budget: ReconBudget,
    vram_probe: Option<Arc<dyn VramProbe>>,
    inspect_max_duration_ms: u64,
) -> MediaCore {
    let mut config = MediaCoreConfig::new(db);
    config.speech = speech;
    config.host_infer = host_infer;
    config.recon_budget = budget;
    config.vram_probe = vram_probe;
    config.speech_min_free_vram_bytes = GIB;
    config.inspect_max_duration_ms = inspect_max_duration_ms;
    MediaCore::open_with_config(config).expect("open media core with injected ports and budgets")
}

fn core_with_budget(
    db: &Path,
    speech: Option<Arc<dyn SpeechTranscriber>>,
    host_infer: Option<Arc<dyn HostInferPort>>,
    budget: ReconBudget,
    vram: u64,
) -> MediaCore {
    core_with_limits(db, speech, host_infer, budget, Some(Arc::new(FixedVramProbe(Some(vram)))), 30_000)
}

fn open_and_recon(core: &MediaCore, source: &Path, tag: &str) -> (String, u64, MediaReconnaissance) {
    let opened = core.open_media(open_request(source, None), ctx_for(Some(source), &format!("{tag}-open"))).unwrap();
    let result = core.overview(overview(&opened.media_id, Some(true)), ctx_for(None, &format!("{tag}-recon"))).unwrap();
    (opened.media_id, opened.duration_ms, result.reconnaissance.expect("explicit recon must return reconnaissance"))
}

fn ffmpeg_to(output: &Path, args: &[&str]) {
    let status = std::process::Command::new("ffmpeg")
        .args(["-hide_banner", "-loglevel", "error", "-y"])
        .args(args)
        .arg(output)
        .status()
        .expect("ffmpeg is required to synthesize test media");
    assert!(status.success(), "ffmpeg could synthesize {}", output.display());
}

fn assert_system_notice_mentions(recon: &MediaReconnaissance, needle: &str) {
    assert_eq!(recon.notice.provenance, MediaReconProvenance::System, "recon notice is always system-authored");
    assert!(
        recon.notice.value.contains(needle),
        "system notice should mention {needle:?}; actual notice: {}",
        recon.notice.value
    );
}

fn assert_default_recon_limits(limits: &dsh_copilot_contracts::media::MediaReconLimits) {
    assert_eq!(limits.policy_version, 1);
    assert_eq!(limits.max_audio_ms, 30_000);
    assert_eq!(limits.max_audio_windows, 3);
    assert_eq!(limits.max_frames, 4);
    assert_eq!(limits.max_frame_pixels, 1_036_800);
    assert_eq!(limits.max_total_pixels, 4_147_200);
    assert_eq!(limits.max_wall_ms, 60_000);
    assert_eq!(limits.max_analyzer_calls, 8);
    assert_eq!(limits.max_observations, 20);
    assert_eq!(limits.max_observation_chars, 400);
    assert_eq!(limits.max_total_chars, 4_000);
    assert_eq!(limits.max_tag_windows, 2);
    assert_eq!(limits.max_retries, 0);
}

struct SlowSpeech {
    calls: Arc<AtomicU64>,
    delay: Duration,
}

impl SpeechTranscriber for SlowSpeech {
    fn identity(&self) -> SpeechAnalyzerIdentity {
        SpeechAnalyzerIdentity { analyzer_id: "deterministic-test-asr".into(), analyzer_version: "1".into(), model: Some("fixture-asr".into()), language: Some("en".into()) }
    }
    fn transcribe(&self, _path: &Path, _stream_index: u32, range: TimeRange, _ctx: &MediaCallCtx) -> MediaResult<TranscriptResult> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        std::thread::sleep(self.delay);
        let start = range.start_ms.max(0) as u64;
        let end = range.end_ms.max(0) as u64;
        if end <= start {
            return Ok(TranscriptResult { segments: Vec::new(), language: Some("en".into()) });
        }
        let span = end - start;
        let mid = start + span / 2;
        Ok(TranscriptResult {
            language: Some("en".into()),
            segments: vec![
                TranscriptSegment { start_ms: start + span / 10, end_ms: mid, text: "Slow bounded transcript alpha.".into() },
                TranscriptSegment { start_ms: mid, end_ms: end - span / 10, text: "Slow second half bounded speech.".into() },
            ],
        })
    }
}

/// Returns one text segment for the first sampled window and empty results for the rest.
struct FirstWindowSpeech {
    calls: Arc<AtomicU64>,
}

impl SpeechTranscriber for FirstWindowSpeech {
    fn identity(&self) -> SpeechAnalyzerIdentity {
        SpeechAnalyzerIdentity { analyzer_id: "first-window-test-asr".into(), analyzer_version: "1".into(), model: Some("fixture-asr".into()), language: Some("en".into()) }
    }
    fn transcribe(&self, _path: &Path, _stream_index: u32, range: TimeRange, _ctx: &MediaCallCtx) -> MediaResult<TranscriptResult> {
        let index = self.calls.fetch_add(1, Ordering::SeqCst);
        if index == 0 {
            let start = range.start_ms.max(0) as u64;
            let end = range.end_ms.max(0) as u64;
            Ok(TranscriptResult {
                language: Some("en".into()),
                segments: vec![TranscriptSegment { start_ms: start, end_ms: end, text: "Only the first sampled window has speech.".into() }],
            })
        } else {
            Ok(TranscriptResult { language: Some("en".into()), segments: Vec::new() })
        }
    }
}

/// Deterministic replacement for the host `classify` tag analyzer. It returns two inferred
/// labels for the requested window and records every operation so tests can prove that
/// reconnaissance never invokes embedding/diarization/CLAP operations.
struct TaggingHostInfer {
    calls: Arc<AtomicU64>,
    ranges: Arc<Mutex<Vec<TimeRange>>>,
    operations: Arc<Mutex<Vec<HostInferOperation>>>,
    required_vram: u64,
}

impl TaggingHostInfer {
    fn new(required_vram: u64) -> (Self, Arc<AtomicU64>, Arc<Mutex<Vec<TimeRange>>>, Arc<Mutex<Vec<HostInferOperation>>>) {
        let calls = Arc::new(AtomicU64::new(0));
        let ranges = Arc::new(Mutex::new(Vec::new()));
        let operations = Arc::new(Mutex::new(Vec::new()));
        (Self { calls: calls.clone(), ranges: ranges.clone(), operations: operations.clone(), required_vram }, calls, ranges, operations)
    }
}

impl HostInferPort for TaggingHostInfer {
    fn infer(&self, call: HostInferCall, _ctx: &CallCtx) -> MediaResult<serde_json::Value> {
        assert!(matches!(call.operation, HostInferOperation::Classify), "recon tag fallback may only call classify");
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.operations.lock().unwrap().push(call.operation);
        assert_eq!(call.input.get("task").and_then(serde_json::Value::as_str), Some("media_tag"));
        let range: TimeRange = serde_json::from_value(call.input.get("range").cloned().expect("tag range")).expect("tag range shape");
        self.ranges.lock().unwrap().push(range);
        let mid = range.start_ms + (range.end_ms - range.start_ms) / 2;
        Ok(serde_json::json!({
            "analyzer": { "id": "deterministic-test-tag", "version": "1", "model": "fixture-tag" },
            "labels": [
                { "label": "Music", "score": 0.92, "startMs": mid, "endMs": range.end_ms },
                { "label": "Dog barking", "score": 0.77, "startMs": range.start_ms, "endMs": mid }
            ]
        }))
    }
    fn supports(&self, operation: HostInferOperation) -> bool { matches!(operation, HostInferOperation::Classify) }
    fn required_free_vram_bytes(&self, operation: HostInferOperation) -> u64 {
        if matches!(operation, HostInferOperation::Classify) { self.required_vram } else { 0 }
    }
}

#[test]
fn long_75s_timeline_is_sampled_in_three_non_overlapping_windows_with_four_spread_frames() {
    let dir = temp_dir("long75");
    let db = dir.join("media.sqlite");
    let source = dir.join("long-75s.mkv");
    ffmpeg_to(&source, &[
        "-f", "lavfi", "-i", "testsrc=duration=75:size=160x120:rate=2",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=22050:duration=75",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-shortest",
    ]);
    let (speech, calls, _ranges) = WorkingSpeech::new();
    let speech: Arc<dyn SpeechTranscriber> = Arc::new(speech);
    let core = core_with_budget(&db, Some(speech), None, ReconBudget::default(), 4 * GIB);
    let (media_id, duration_ms, recon) = open_and_recon(&core, &source, "long75");
    assert!(duration_ms >= 74_000, "source is a real ~75s sample, got {duration_ms}ms");
    assert_eq!(recon.status, MediaReconStatus::Complete, "reason={:?} notice={}", recon.reason, recon.notice.value);
    assert_eq!(recon.reason, None);
    assert!(!recon.truncated);
    assert!(recon.coverage_unknown, "everything outside sampled windows/frames stays coverage unknown");
    assert_default_recon_limits(&recon.limits);

    let windows = &recon.sampled.audio_windows;
    assert_eq!(windows.len(), 3, "one window per start/middle/end stratum");
    assert!(windows.len() <= recon.limits.max_audio_windows as usize);
    assert!(windows.iter().all(|w| w.end_ms > w.start_ms && w.end_ms - w.start_ms <= 8_000));
    let total_audio: u64 = windows.iter().map(|w| w.end_ms - w.start_ms).sum();
    assert!(total_audio <= 30_000);
    assert_eq!(recon.sampled.sampled_audio_ms, total_audio);
    assert_eq!(recon.limits.used.audio_ms, total_audio);
    assert_eq!(recon.limits.used.audio_windows, 3);
    for pair in windows.windows(2) {
        assert!(pair[0].end_ms <= pair[1].start_ms, "windows never overlap or repeat");
    }
    assert!(windows.iter().all(|w| w.end_ms <= duration_ms));
    assert!(windows[0].start_ms < duration_ms / 3, "the first window opens the timeline");
    assert!(windows.last().unwrap().end_ms > duration_ms * 2 / 3, "the last window reaches the end third");
    assert!(windows.iter().any(|w| w.start_ms < duration_ms * 2 / 3 && w.end_ms > duration_ms / 3), "a window covers the middle third");
    assert!(windows.iter().all(|w| ["audio_activity", "shot_cut", "center"].contains(&w.reason.as_str())));

    let times = &recon.sampled.frame_times_ms;
    assert_eq!(times.len(), 4);
    assert!(times.len() <= recon.limits.max_frames as usize);
    assert!(times.windows(2).all(|pair| pair[0] < pair[1]), "frame times are unique and ordered: {times:?}");
    assert!(times.iter().all(|at| *at < duration_ms));
    let bin_ms = duration_ms as f64 / 4.0;
    for (index, at) in times.iter().enumerate() {
        let lo = (index as f64 * bin_ms).floor() as u64;
        let hi = (((index + 1) as f64 * bin_ms).ceil() as u64).min(duration_ms);
        assert!(*at >= lo && *at < hi, "frame {at} belongs to quantile {index} [{lo},{hi})");
    }
    assert!(times[0] < duration_ms / 3 && times[3] > duration_ms * 2 / 3, "frames are spread along the whole timeline");
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    assert_eq!(recon.limits.used.frames, 4);
    assert_eq!(recon.limits.used.analyzer_calls, 3);

    let conn = Connection::open(&db).unwrap();
    let dims: Vec<(u64, u64)> = {
        let mut stmt = conn.prepare("SELECT width, height FROM media_inspect_frames WHERE media_id=?1 ORDER BY at_ms").unwrap();
        stmt.query_map([&media_id], |row| Ok((row.get::<_, i64>(0)? as u64, row.get::<_, i64>(1)? as u64)))
            .unwrap().map(Result::unwrap).collect()
    };
    assert_eq!(dims.len(), 4);
    let mut sum_pixels = 0u64;
    for (width, height) in &dims {
        let pixels = width.saturating_mul(*height);
        assert!(pixels > 0 && pixels <= recon.limits.max_frame_pixels);
        assert!(*width <= 160 && *height <= 120, "frames are never upscaled past the source");
        sum_pixels += pixels;
    }
    assert_eq!(sum_pixels, recon.limits.used.total_pixels);
    assert!(sum_pixels <= recon.limits.max_total_pixels);
    let job_id = recon.job_id.as_deref().unwrap();
    let plan_json: String = conn.query_row("SELECT plan_json FROM media_recon_jobs WHERE job_id=?1", [job_id], |row| row.get(0)).unwrap();
    let plan: serde_json::Value = serde_json::from_str(&plan_json).unwrap();
    assert_eq!(plan["strata"].as_array().unwrap().len(), 3);
    assert_eq!(plan["audio"]["windows"].as_array().unwrap().len(), 3);
    assert_eq!(plan["frames"]["items"].as_array().unwrap().len(), 4);
    assert_eq!(plan["budget"]["maxAudioMs"], 30_000);
    assert_eq!(plan["budget"]["maxRetries"], 0);
    for (index, item) in plan["frames"]["items"].as_array().unwrap().iter().enumerate() {
        assert_eq!(item["quantile"], index);
        assert!(item["targetPixels"].as_u64().unwrap() <= 1_036_800);
        assert!(item["reason"].is_string());
        assert!(item["anchorMs"].is_null() || item["anchorMs"].is_u64());
    }
    for item in plan["audio"]["windows"].as_array().unwrap() {
        assert!(item["stratum"].is_u64());
        assert!(item["reason"].is_string());
        assert!(item.get("anchor").is_some());
    }
    drop(conn);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn high_resolution_keyframes_are_downscaled_to_pixel_budgets_without_upscaling() {
    let dir = temp_dir("highres");
    let db = dir.join("media.sqlite");
    let source = dir.join("highres-2s.mkv");
    ffmpeg_to(&source, &[
        "-f", "lavfi", "-i", "testsrc=duration=2:size=1920x1080:rate=10",
        "-an", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    ]);
    let speech: Arc<dyn SpeechTranscriber> = Arc::new(WorkingSpeech::new().0);
    let core = core_with_budget(&db, Some(speech), None, ReconBudget::default(), 4 * GIB);
    let (media_id, duration_ms, recon) = open_and_recon(&core, &source, "highres");
    assert_eq!(recon.status, MediaReconStatus::Partial);
    assert_eq!(recon.reason, Some(MediaReconReason::NoAudio));
    assert!(recon.sampled.audio_windows.is_empty());
    assert_eq!(recon.sampled.frame_times_ms.len(), 4);
    assert_eq!(recon.limits.used.frames, 4);
    let conn = Connection::open(&db).unwrap();
    let frames: Vec<(u64, u64, u64)> = {
        let mut stmt = conn.prepare("SELECT width, height, at_ms FROM media_inspect_frames WHERE media_id=?1 ORDER BY at_ms").unwrap();
        stmt.query_map([&media_id], |row| Ok((row.get::<_, i64>(0)? as u64, row.get::<_, i64>(1)? as u64, row.get::<_, i64>(2)? as u64)))
            .unwrap().map(Result::unwrap).collect()
    };
    assert_eq!(frames.len(), 4);
    let mut total_pixels = 0u64;
    for (width, height, at_ms) in &frames {
        let pixels = width.saturating_mul(*height);
        assert!(*width > 0 && *height > 0);
        assert!(*width < 1920 && *height < 1080, "source is 1920x1080 and frames must be scaled down");
        assert!(pixels <= recon.limits.max_frame_pixels, "frame at {at_ms}ms has {pixels} pixels");
        let ratio = *width as f64 / *height as f64;
        assert!((ratio - 1920.0 / 1080.0).abs() < 0.01, "aspect ratio preserved: {width}x{height}");
        assert!(*at_ms < duration_ms);
        total_pixels += pixels;
    }
    assert_eq!(total_pixels, recon.limits.used.total_pixels);
    assert!(total_pixels <= recon.limits.max_total_pixels);
    assert!(total_pixels < 4 * 1920 * 1080, "four unscaled source frames would exceed the total pixel budget");
    assert_eq!(recon.sampled.frame_times_ms.len(), 4);
    drop(conn);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn tightened_audio_window_and_duration_budgets_return_partial_budget_exhausted() {
    // ---- maxAudioWindows=2 (default policy would sample 3 strata) ----
    {
        let dir = temp_dir("audio-window-budget");
        let db = dir.join("media.sqlite");
        let source = test_video_source(&dir);
        let (speech, calls, _) = WorkingSpeech::new();
        let speech: Arc<dyn SpeechTranscriber> = Arc::new(speech);
        let budget = ReconBudget { max_audio_windows: 2, ..ReconBudget::default() };
        let core = core_with_budget(&db, Some(speech), None, budget, 4 * GIB);
        let (media_id, _duration, recon) = open_and_recon(&core, &source, "audio-win-budget");
        assert_eq!(recon.status, MediaReconStatus::Partial);
        assert_eq!(recon.reason, Some(MediaReconReason::BudgetExhausted));
        assert_eq!(recon.limits.max_audio_windows, 2);
        assert_eq!(recon.sampled.audio_windows.len(), 2);
        assert_eq!(recon.limits.used.audio_windows, 2);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert_eq!(recon.limits.used.analyzer_calls, 2);
        for pair in recon.sampled.audio_windows.windows(2) {
            assert!(pair[0].end_ms <= pair[1].start_ms);
        }
        assert_eq!(recon.sampled.frame_times_ms.len(), 4);
        assert_eq!(recon.limits.used.frames, 4);
        assert!(recon.observations.iter().any(|o| o.kind == MediaReconObservationKind::Transcript));
        assert!(recon.observations.iter().any(|o| o.kind == MediaReconObservationKind::Frame));
        assert!(recon.coverage_unknown);
        assert_system_notice_mentions(&recon, "budget_exhausted");
        let conn = Connection::open(&db).unwrap();
        let (status, reason): (String, Option<String>) = conn.query_row("SELECT status, reason FROM media_recon_jobs WHERE job_id=?1", [recon.job_id.as_deref().unwrap()], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
        assert_eq!((status.as_str(), reason.as_deref()), ("partial", Some("budget_exhausted")));
        let plan_json: String = conn.query_row("SELECT plan_json FROM media_recon_jobs WHERE job_id=?1", [recon.job_id.as_deref().unwrap()], |row| row.get(0)).unwrap();
        let plan: serde_json::Value = serde_json::from_str(&plan_json).unwrap();
        assert_eq!(plan["audio"]["budgetBlocked"], true);
        assert_eq!(plan["audio"]["windows"].as_array().unwrap().len(), 2);
        drop(conn);
        // The terminal partial result is reused; it never auto-retries or expands the budget.
        let repeated = core.overview(overview(&media_id, Some(true)), ctx_for(None, "audio-win-budget-repeat")).unwrap().reconnaissance.unwrap();
        assert!(repeated.reused);
        assert_eq!(repeated.status, MediaReconStatus::Partial);
        assert_eq!(repeated.reason, Some(MediaReconReason::BudgetExhausted));
        assert_eq!(repeated.sampled.audio_windows.len(), 2);
        assert_eq!(calls.load(Ordering::SeqCst), 2, "reusing the terminal partial result makes no new ASR call");
        assert_eq!(count_jobs(&db), 1);
        drop(core);
        let _ = fs::remove_dir_all(&dir);
    }
    // ---- maxAudioMs=1000 on a ~2s clip: three shortened strata, total <= 1000ms ----
    {
        let dir = temp_dir("audio-ms-budget");
        let db = dir.join("media.sqlite");
        let source = test_video_source(&dir);
        let (speech, calls, _) = WorkingSpeech::new();
        let speech: Arc<dyn SpeechTranscriber> = Arc::new(speech);
        let budget = ReconBudget { max_audio_ms: 1_000, ..ReconBudget::default() };
        let core = core_with_budget(&db, Some(speech), None, budget, 4 * GIB);
        let (_media_id, duration_ms, recon) = open_and_recon(&core, &source, "audio-ms-budget");
        assert_eq!(recon.status, MediaReconStatus::Partial);
        assert_eq!(recon.reason, Some(MediaReconReason::BudgetExhausted));
        assert_eq!(recon.limits.max_audio_ms, 1_000);
        assert_eq!(recon.sampled.audio_windows.len(), 3);
        let total: u64 = recon.sampled.audio_windows.iter().map(|w| w.end_ms - w.start_ms).sum();
        assert!(total > 0 && total <= 1_000, "total sampled audio {total}ms must stay within maxAudioMs");
        assert_eq!(recon.sampled.sampled_audio_ms, total);
        assert_eq!(recon.limits.used.audio_ms, total);
        assert!(total < duration_ms, "the tightened audio budget shortened the sampled audio");
        assert!(recon.sampled.audio_windows.iter().all(|w| w.end_ms - w.start_ms <= 8_000));
        for pair in recon.sampled.audio_windows.windows(2) {
            assert!(pair[0].end_ms <= pair[1].start_ms, "shortened strata remain non-overlapping");
        }
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        assert_eq!(recon.sampled.frame_times_ms.len(), 4);
        assert!(recon.observations.iter().any(|o| o.kind == MediaReconObservationKind::Transcript));
        assert!(recon.coverage_unknown);
        assert_system_notice_mentions(&recon, "budget_exhausted");
        let conn = Connection::open(&db).unwrap();
        let (status, reason): (String, Option<String>) = conn.query_row("SELECT status, reason FROM media_recon_jobs WHERE job_id=?1", [recon.job_id.as_deref().unwrap()], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
        assert_eq!((status.as_str(), reason.as_deref()), ("partial", Some("budget_exhausted")));
        let plan_json: String = conn.query_row("SELECT plan_json FROM media_recon_jobs WHERE job_id=?1", [recon.job_id.as_deref().unwrap()], |row| row.get(0)).unwrap();
        let plan: serde_json::Value = serde_json::from_str(&plan_json).unwrap();
        assert_eq!(plan["budget"]["maxAudioMs"], 1_000);
        assert_eq!(plan["audio"]["windows"].as_array().unwrap().len(), 3);
        drop(conn);
        drop(core);
        let _ = fs::remove_dir_all(&dir);
    }
}

#[test]
fn tightened_frame_count_frame_pixel_and_total_pixel_budgets_return_partial_budget_exhausted() {
    // ---- maxFrames=2 ----
    {
        let dir = temp_dir("frame-count-budget");
        let db = dir.join("media.sqlite");
        let source = test_video_source(&dir);
        let (speech, calls, _) = WorkingSpeech::new();
        let speech: Arc<dyn SpeechTranscriber> = Arc::new(speech);
        let budget = ReconBudget { max_frames: 2, ..ReconBudget::default() };
        let core = core_with_budget(&db, Some(speech), None, budget, 4 * GIB);
        let (media_id, _duration, recon) = open_and_recon(&core, &source, "frame-count-budget");
        assert_eq!(recon.status, MediaReconStatus::Partial);
        assert_eq!(recon.reason, Some(MediaReconReason::BudgetExhausted));
        assert_eq!(recon.limits.max_frames, 2);
        assert_eq!(recon.sampled.frame_times_ms.len(), 2);
        assert!(recon.sampled.frame_times_ms.windows(2).all(|pair| pair[0] < pair[1]));
        assert_eq!(recon.limits.used.frames, 2);
        assert_eq!(recon.limits.used.analyzer_calls, 3);
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        assert_eq!(recon.sampled.audio_windows.len(), 3);
        assert_eq!(recon.observations.iter().filter(|o| o.kind == MediaReconObservationKind::Frame).count(), 2);
        assert!(recon.observations.iter().any(|o| o.kind == MediaReconObservationKind::Transcript));
        assert_eq!(scalar(&Connection::open(&db).unwrap(), "SELECT count(*) FROM media_inspect_frames WHERE media_id=?1", &media_id) as usize, 2);
        assert_system_notice_mentions(&recon, "budget_exhausted");
        assert!(recon.coverage_unknown);
        drop(core);
        let _ = fs::remove_dir_all(&dir);
    }
    // ---- maxFramePixels=1000: four frames, each <= 1000 pixels and scaled from 160x120 ----
    {
        let dir = temp_dir("frame-pixel-budget");
        let db = dir.join("media.sqlite");
        let source = test_video_source(&dir);
        let (speech, calls, _) = WorkingSpeech::new();
        let speech: Arc<dyn SpeechTranscriber> = Arc::new(speech);
        let budget = ReconBudget { max_frame_pixels: 1_000, ..ReconBudget::default() };
        let core = core_with_budget(&db, Some(speech), None, budget, 4 * GIB);
        let (media_id, _duration, recon) = open_and_recon(&core, &source, "frame-pixel-budget");
        assert_eq!(recon.status, MediaReconStatus::Partial);
        assert_eq!(recon.reason, Some(MediaReconReason::BudgetExhausted));
        assert_eq!(recon.limits.max_frame_pixels, 1_000);
        assert_eq!(recon.sampled.frame_times_ms.len(), 4);
        assert_eq!(recon.limits.used.frames, 4);
        assert_eq!(calls.load(Ordering::SeqCst), 3, "frame pixel limits never drop already-allowed audio sampling");
        let conn = Connection::open(&db).unwrap();
        let dims: Vec<(u64, u64)> = {
            let mut stmt = conn.prepare("SELECT width, height FROM media_inspect_frames WHERE media_id=?1 ORDER BY at_ms").unwrap();
            stmt.query_map([&media_id], |row| Ok((row.get::<_, i64>(0)? as u64, row.get::<_, i64>(1)? as u64)))
                .unwrap().map(Result::unwrap).collect()
        };
        assert_eq!(dims.len(), 4);
        let mut total = 0u64;
        for (width, height) in &dims {
            let pixels = width.saturating_mul(*height);
            assert!(pixels > 0 && pixels <= 1_000, "frame {width}x{height} must fit maxFramePixels=1000");
            assert!(*width <= 160 && *height <= 120);
            total += pixels;
        }
        assert_eq!(total, recon.limits.used.total_pixels);
        assert_eq!(total, recon.limits.used.frames * dims[0].0 * dims[0].1);
        let plan_json: String = conn.query_row("SELECT plan_json FROM media_recon_jobs WHERE job_id=?1", [recon.job_id.as_deref().unwrap()], |row| row.get(0)).unwrap();
        let plan: serde_json::Value = serde_json::from_str(&plan_json).unwrap();
        assert_eq!(plan["budget"]["maxFramePixels"], 1_000);
        assert!(plan["frames"]["items"].as_array().unwrap().iter().all(|item| item["targetPixels"].as_u64().unwrap() <= 1_000));
        drop(conn);
        assert_system_notice_mentions(&recon, "budget_exhausted");
        drop(core);
        let _ = fs::remove_dir_all(&dir);
    }
    // ---- maxTotalPixels=40000: frames are fitted into the equal per-frame share ----
    {
        let dir = temp_dir("total-pixel-budget");
        let db = dir.join("media.sqlite");
        let source = test_video_source(&dir);
        let (speech, calls, _) = WorkingSpeech::new();
        let speech: Arc<dyn SpeechTranscriber> = Arc::new(speech);
        let budget = ReconBudget { max_total_pixels: 40_000, ..ReconBudget::default() };
        let core = core_with_budget(&db, Some(speech), None, budget, 4 * GIB);
        let (media_id, _duration, recon) = open_and_recon(&core, &source, "total-pixel-budget");
        assert_eq!(recon.status, MediaReconStatus::Partial);
        assert_eq!(recon.reason, Some(MediaReconReason::BudgetExhausted));
        assert_eq!(recon.limits.max_total_pixels, 40_000);
        assert_eq!(recon.sampled.frame_times_ms.len(), 4);
        assert_eq!(recon.limits.used.frames, 4);
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        let conn = Connection::open(&db).unwrap();
        let dims: Vec<(u64, u64)> = {
            let mut stmt = conn.prepare("SELECT width, height FROM media_inspect_frames WHERE media_id=?1 ORDER BY at_ms").unwrap();
            stmt.query_map([&media_id], |row| Ok((row.get::<_, i64>(0)? as u64, row.get::<_, i64>(1)? as u64)))
                .unwrap().map(Result::unwrap).collect()
        };
        assert_eq!(dims.len(), 4);
        let mut total = 0u64;
        for (width, height) in &dims {
            let pixels = width.saturating_mul(*height);
            assert!(pixels > 0 && pixels <= 10_000, "each equal-share frame fits 40000/4");
            assert!(pixels <= recon.limits.max_frame_pixels);
            assert!(*width <= 160 && *height <= 120);
            total += pixels;
        }
        assert_eq!(total, recon.limits.used.total_pixels);
        assert!(total <= 40_000);
        assert!(total < 4 * 160 * 120, "the default 160x120 frames would exceed the tightened total budget");
        drop(conn);
        assert_system_notice_mentions(&recon, "budget_exhausted");
        drop(core);
        let _ = fs::remove_dir_all(&dir);
    }
    // ---- maxFramePixels=1 is degenerate for 160x120: no frames, partial with audio retained ----
    {
        let dir = temp_dir("degenerate-frame-budget");
        let db = dir.join("media.sqlite");
        let source = test_video_source(&dir);
        let (speech, calls, _) = WorkingSpeech::new();
        let speech: Arc<dyn SpeechTranscriber> = Arc::new(speech);
        let budget = ReconBudget { max_frame_pixels: 1, ..ReconBudget::default() };
        let core = core_with_budget(&db, Some(speech), None, budget, 4 * GIB);
        let (media_id, _duration, recon) = open_and_recon(&core, &source, "degenerate-frame-budget");
        assert_eq!(recon.status, MediaReconStatus::Partial);
        assert_eq!(recon.reason, Some(MediaReconReason::BudgetExhausted));
        assert!(recon.sampled.frame_times_ms.is_empty());
        assert_eq!(recon.limits.used.frames, 0);
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        assert_eq!(recon.sampled.audio_windows.len(), 3);
        assert!(recon.observations.iter().all(|o| o.kind == MediaReconObservationKind::Transcript), "no degenerate frame observation is fabricated");
        assert_eq!(scalar(&Connection::open(&db).unwrap(), "SELECT count(*) FROM media_inspect_frames WHERE media_id=?1", &media_id), 0);
        assert_system_notice_mentions(&recon, "budget_exhausted");
        drop(core);
        let _ = fs::remove_dir_all(&dir);
    }
}

#[test]
fn recon_never_fabricates_when_audio_is_missing_silent_unanalyzed_or_speech_fails() {
    // (1) audio-only source: transcript exists, no video frame is invented.
    let dir = temp_dir("no-video");
    let db = dir.join("media.sqlite");
    let source = dir.join("lecture.wav");
    fs::copy(gold_fixture("lecture-english-events-10s.wav"), &source).unwrap();
    let (speech, calls, _ranges) = WorkingSpeech::new();
    let core = core_with_speech(&db, Arc::new(speech));
    let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "no-video-open")).unwrap();
    let overview_result = core.overview(overview(&opened.media_id, Some(true)), ctx_for(None, "no-video-recon")).unwrap();
    let recon = overview_result.reconnaissance.unwrap();
    assert_eq!(recon.status, MediaReconStatus::Partial);
    assert_eq!(recon.reason, Some(MediaReconReason::NoVideo));
    assert!(recon.coverage_unknown);
    assert!(recon.sampled.frame_times_ms.is_empty());
    assert_eq!(recon.sampled.audio_windows.len(), 3, "the whole range is split into three strata");
    assert!(recon.sampled.audio_windows.iter().all(|w| w.end_ms - w.start_ms <= 8_000));
    assert_eq!(recon.sampled.audio_windows[0].start_ms, 0);
    assert_eq!(recon.sampled.audio_windows[2].end_ms, opened.duration_ms);
    for pair in recon.sampled.audio_windows.windows(2) {
        assert!(pair[0].end_ms <= pair[1].start_ms, "no overlapping or repeated audio windows");
    }
    assert_eq!(recon.sampled.sampled_audio_ms, opened.duration_ms);
    assert!(recon.observations.iter().all(|o| o.kind == MediaReconObservationKind::Transcript), "no frame observation without a video stream");
    assert!(recon.observations.iter().all(|o| o.artifact_id.is_none()));
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    drop(core);
    let _ = fs::remove_dir_all(&dir);

    // (2) video-only source: a real frame exists, no transcript is fabricated and ASR is never called.
    let dir = temp_dir("no-audio");
    let db = dir.join("media.sqlite");
    let source = dir.join("video-only.mkv");
    let status = std::process::Command::new("ffmpeg")
        .args(["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=duration=2:size=160x120:rate=10", "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p"])
        .arg(&source).status().expect("ffmpeg is required to synthesize a video-only fixture");
    assert!(status.success(), "ffmpeg creates the video-only fixture");
    let (speech, calls, _) = WorkingSpeech::new();
    let core = core_with_speech(&db, Arc::new(speech));
    let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "no-audio-open")).unwrap();
    let recon = core.overview(overview(&opened.media_id, Some(true)), ctx_for(None, "no-audio-recon")).unwrap().reconnaissance.unwrap();
    assert_eq!(recon.status, MediaReconStatus::Partial);
    assert_eq!(recon.reason, Some(MediaReconReason::NoAudio));
    assert_eq!(calls.load(Ordering::SeqCst), 0, "no audio stream means no speech call");
    assert!(recon.sampled.audio_windows.is_empty());
    assert_eq!(recon.sampled.frame_times_ms.len(), 4);
    let kinds: Vec<_> = recon.observations.iter().map(|o| o.kind).collect();
    assert_eq!(kinds, vec![MediaReconObservationKind::Frame; 4]);
    assert!(recon.observations[0].text.is_none() && recon.observations[0].label.is_none(), "a frame observation is evidence metadata, not invented caption text");
    assert!(recon.observations[0].artifact_id.is_some() && !recon.observations[0].evidence_ids.is_empty());
    drop(core);
    let _ = fs::remove_dir_all(&dir);

    // (3) silence: speech ran but returned no segments; only the real frame is reported.
    let dir = temp_dir("silent");
    let db = dir.join("media.sqlite");
    let source = test_video_source(&dir);
    let calls = Arc::new(AtomicU64::new(0));
    let core = core_with_speech(&db, Arc::new(EmptySpeech { calls: calls.clone() }));
    let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "silent-open")).unwrap();
    let recon = core.overview(overview(&opened.media_id, Some(true)), ctx_for(None, "silent-recon")).unwrap().reconnaissance.unwrap();
    assert_eq!(recon.status, MediaReconStatus::Partial, "no transcript means not complete");
    assert_eq!(recon.reason, Some(MediaReconReason::AnalyzerUnavailable), "empty speech with no host tag classifier degrades honestly");
    assert_eq!(calls.load(Ordering::SeqCst), 3, "all three stratified windows are attempted");
    assert!(recon.observations.iter().all(|o| o.kind != MediaReconObservationKind::Transcript), "empty speech yields no transcript observation");
    assert_eq!(recon.observations.len(), 4, "only the four real keyframes are reported");
    assert!(recon.coverage_unknown);
    let conn = Connection::open(&db).unwrap();
    assert_eq!(scalar(&conn, "SELECT count(*) FROM media_evidence WHERE media_id=?1 AND modality='speech'", &opened.media_id), 0, "no speech evidence is written for empty ASR output");
    drop(conn); drop(core);
    let _ = fs::remove_dir_all(&dir);

    // (4) speech analyzer failure: real frame stays, no transcript, honest analysis_failed reason.
    let dir = temp_dir("speech-fail");
    let db = dir.join("media.sqlite");
    let source = test_video_source(&dir);
    let calls = Arc::new(AtomicU64::new(0));
    let core = core_with_speech(&db, Arc::new(FailingSpeech { calls: calls.clone() }));
    let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "speech-fail-open")).unwrap();
    let recon = core.overview(overview(&opened.media_id, Some(true)), ctx_for(None, "speech-fail-recon")).unwrap().reconnaissance.unwrap();
    assert_eq!(recon.status, MediaReconStatus::Partial);
    assert_eq!(recon.reason, Some(MediaReconReason::AnalysisFailed));
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(recon.observations.len(), 4);
    assert!(recon.observations.iter().all(|o| o.kind == MediaReconObservationKind::Frame));
    assert!(recon.observations.iter().all(|o| o.kind != MediaReconObservationKind::Transcript));
    let serialized = serde_json::to_string(&recon).unwrap();
    assert!(!serialized.contains("test speech analyzer failed"), "fixed content-free errors only");
    assert!(!serialized.contains(source.to_string_lossy().as_ref()));
    drop(core);
    let _ = fs::remove_dir_all(&dir);

    // (5) unconfigured analyzer on an audio-only asset: unavailable with no observations.
    let dir = temp_dir("unavailable");
    let db = dir.join("media.sqlite");
    let source = dir.join("tone.wav");
    fs::copy(gold_fixture("tone-2s.wav"), &source).unwrap();
    let mut config = MediaCoreConfig::new(&db);
    config.speech = None;
    let core = MediaCore::open_with_config(config).unwrap();
    let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "unavailable-open")).unwrap();
    let recon = core.overview(overview(&opened.media_id, Some(true)), ctx_for(None, "unavailable-recon")).unwrap().reconnaissance.unwrap();
    assert_eq!(recon.status, MediaReconStatus::Unavailable);
    assert_eq!(recon.reason, Some(MediaReconReason::AnalyzerUnavailable));
    assert!(recon.observations.is_empty(), "no fabricated observation when nothing could be observed");
    assert!(recon.coverage_unknown);
    let conn = Connection::open(&db).unwrap();
    assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_observations", [], |row| row.get::<_, i64>(0)).unwrap(), 0);
    assert_eq!(scalar(&conn, "SELECT count(*) FROM media_recon_jobs WHERE media_id=?1 AND status='unavailable'", &opened.media_id), 1);
    drop(conn); drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn explicit_open_recon_attaches_the_same_bounded_result_and_unconfigured_never_runs() {
    let dir = temp_dir("open-recon");
    let db = dir.join("media.sqlite");
    let source = test_video_source(&dir);
    let (speech, calls, _) = WorkingSpeech::new();
    let core = core_with_speech(&db, Arc::new(speech));
    let result = core.open_media(open_request(&source, Some(true)), ctx_for(Some(&source), "open-recon-explicit")).unwrap();
    let recon = result.reconnaissance.as_ref().expect("explicit open recon returns reconnaissance");
    assert_eq!(recon.status, MediaReconStatus::Complete, "reason={:?}", recon.reason);
    assert_eq!(result.recon_job_id.as_deref(), Some(recon.job_id.as_deref().unwrap()));
    assert_eq!(recon.sampled.audio_windows.len(), 3);
    assert_eq!(recon.sampled.frame_times_ms.len(), 4);
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    assert!(recon.observations.iter().any(|o| o.kind == MediaReconObservationKind::Frame));
    assert!(recon.observations.iter().any(|o| o.kind == MediaReconObservationKind::Transcript));
    assert_eq!(count_jobs(&db), 1);
    // Re-open the same source (deduplicated existing asset) without recon must not add recon state.
    let reopened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "open-recon-default")).unwrap();
    assert_eq!(reopened.media_id, result.media_id);
    assert!(reopened.reconnaissance.is_none());
    assert!(reopened.recon_job_id.is_none());
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    assert_eq!(count_jobs(&db), 1);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn recon_requires_the_live_owner_grant_and_cancel_stops_an_inflight_window_without_evidence() {
    let dir = temp_dir("auth-cancel");
    let db = dir.join("media.sqlite");
    let source = test_video_source(&dir);
    let speech = Arc::new(BlockingSpeech::new());
    let core = Arc::new(core_with_speech(&db, speech.clone()));
    let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "cancel-open")).unwrap();
    let media_id = opened.media_id.clone();
    // A different principal/session has no live interactive grant: denied before any job exists.
    let denied = core.overview(overview(&media_id, Some(true)), foreign_ctx("recon-foreign")).unwrap_err();
    assert_eq!(denied.code, DomainErrorCode::MediaSourceUnauthorized);
    assert_eq!(count_jobs(&db), 0, "unauthorized recon must not create a job");

    // Start the explicit recon in a thread; cancel through the Recon seam while ASR is in flight.
    let worker_core = core.clone();
    let worker_media = media_id.clone();
    let handle = std::thread::spawn(move || {
        worker_core.overview(overview(&worker_media, Some(true)), ctx_for(None, "recon-cancel-run"))
    });
    assert!(speech.wait_entered(Duration::from_secs(10)), "speech analysis starts");
    let cancel = core.recon().cancel(ReconCancelRequest { media_id: media_id.clone(), job_id: None, reason: Some("test cancel".into()) }, &ctx_for(None, "recon-cancel-call")).unwrap();
    assert!(cancel.cancelled);
    assert_eq!(cancel.job_ids.len(), 1);
    assert_eq!(cancel.status, ReconCancelStatus::Cancelled);
    speech.force_release();
    let result = handle.join().expect("recon thread completes").expect("cancel is a structured terminal outcome");
    let recon = result.reconnaissance.expect("reconnaissance after cancellation");
    assert_eq!(recon.status, MediaReconStatus::Unavailable, "no observations were committed after cancel");
    assert_eq!(recon.reason, Some(MediaReconReason::Cancelled));
    assert!(recon.observations.is_empty(), "cancelled analysis must not fabricate observations");
    assert!(recon.sampled.audio_windows.is_empty(), "cancel during the window leaves no executed sample");
    assert!(recon.coverage_unknown);
    let conn = Connection::open(&db).unwrap();
    let (status, cancel_requested, diagnostic): (String, i64, Option<String>) = conn.query_row(
        "SELECT status, cancel_requested, diagnostic_code FROM media_recon_jobs WHERE job_id=?1", [&cancel.job_ids[0]],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    ).unwrap();
    assert_eq!(status, "unavailable");
    assert_eq!(cancel_requested, 1);
    assert_eq!(diagnostic.as_deref(), Some("MEDIA_CANCELLED"));
    assert_eq!(scalar(&conn, "SELECT count(*) FROM media_recon_observations WHERE job_id=?1", &cancel.job_ids[0]), 0);
    assert_eq!(scalar(&conn, "SELECT count(*) FROM media_evidence WHERE media_id=?1 AND modality='speech'", &media_id), 0);
    drop(conn);
    // Only this owner's media id is needed; an unrelated owner cannot cancel or see it.
    let foreign = core.recon().cancel(ReconCancelRequest { media_id: media_id.clone(), job_id: None, reason: None }, &foreign_ctx("recon-cancel-foreign")).unwrap_err();
    assert_eq!(foreign.code, DomainErrorCode::MediaSourceUnauthorized);
    // A pre-cancelled RPC ctx fails fast with the stable cancellation code and leaves no active job.
    let mut cancelled_ctx = ctx_for(None, "recon-pre-cancelled");
    let signal = CancelSignal::new();
    signal.cancel();
    cancelled_ctx.call.signal = Some(signal);
    let pre = core.overview(overview(&media_id, Some(true)), cancelled_ctx).unwrap_err();
    assert_eq!(pre.code, DomainErrorCode::MediaCancelled);
    // No temporary extraction work directory is left behind.
    let artifacts_dir = dir.join("media-worker-artifacts");
    if artifacts_dir.is_dir() {
        let leftovers: Vec<String> = fs::read_dir(&artifacts_dir).unwrap().filter_map(|entry| entry.ok()).map(|entry| entry.file_name().to_string_lossy().to_string()).filter(|name| name.starts_with("tmp-")).collect();
        assert!(leftovers.is_empty(), "temporary files are cleaned up: {leftovers:?}");
    }
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

fn build_v9_db(db: &Path, sabotage: bool) {
    let conn = Connection::open(db).unwrap();
    for sql in [
        include_str!("../src/media/sql/v1.sql"), include_str!("../src/media/sql/v2.sql"), include_str!("../src/media/sql/v3.sql"),
        include_str!("../src/media/sql/v4.sql"), include_str!("../src/media/sql/v5.sql"), include_str!("../src/media/sql/v6.sql"),
        include_str!("../src/media/sql/v7.sql"), include_str!("../src/media/sql/v8.sql"), include_str!("../src/media/sql/v9.sql"),
    ] { conn.execute_batch(sql).unwrap(); }
    conn.pragma_update(None, "user_version", 9).unwrap();
    conn.execute("INSERT INTO media_assets(media_id,content_hash,size_bytes,duration_ms,container_json,probe_backend,index_state,created_at,updated_at,availability,availability_checked_at) VALUES ('med_v9','hashv9',10,2000,'{}','legacy','structure_only','t','t','available','t')", []).unwrap();
    conn.execute("INSERT INTO media_streams(stream_id,media_id,stream_index,kind,codec,metadata_json) VALUES ('str_v9','med_v9',0,'audio','pcm_s16le','{\"streamId\":\"str_v9\",\"streamIndex\":0,\"kind\":\"audio\"}')", []).unwrap();
    conn.execute("INSERT INTO media_evidence(evidence_id,media_id,stream_id,modality,kind,timing_kind,start_ms,end_ms,payload_json,confidence,basis,analyzer_id,analyzer_version,run_id,params_hash,created_at) VALUES ('evd_v9','med_v9','str_v9','speech','transcript','interval',0,1500,'{\"text\":\"legacy v9 transcript\"}',0.9,'observed','legacy-analyzer','1','run_v9','hash','2026-01-01T00:00:00.000Z')", []).unwrap();
    conn.execute("INSERT INTO media_recon_jobs(job_id,media_id,status,range_start_ms,range_end_ms,policy,policy_version,created_at,updated_at) VALUES ('recon_legacy','med_v9','complete',0,2000,'default',1,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')", []).unwrap();
    conn.execute("INSERT INTO media_recon_snapshots(snapshot_id,media_id,range_start_ms,range_end_ms,coverage_json,missing_json,captured_at) VALUES ('rsnap_legacy','med_v9',0,2000,'{\"audioMs\":0,\"speechMs\":0,\"tagMs\":0,\"speakerMs\":0,\"videoMs\":0,\"coverageUnknown\":true}','[]','2026-01-01T00:00:00.000Z')", []).unwrap();
    if sabotage {
        // A conflicting view with the new observations table name makes v10 fail after earlier statements.
        conn.execute_batch("CREATE VIEW media_recon_observations(view_only) AS SELECT 1 AS view_only").unwrap();
    }
    drop(conn);
}

#[test]
fn v9_to_v10_is_additive_and_a_failed_migration_rolls_back_and_refuses_writes() {
    let dir = temp_dir("v10-ok");
    let db = dir.join("media.sqlite");
    build_v9_db(&db, false);
    let core = MediaCore::open(&db).expect("v9 upgrades to v10");
    assert_eq!(core.schema_version().unwrap(), 11);
    let conn = Connection::open(&db).unwrap();
    assert_eq!(conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0)).unwrap(), 11);
    // Old evidence, coverage and reserved recon rows are preserved.
    assert_eq!(conn.query_row("SELECT count(*) FROM media_evidence WHERE evidence_id='evd_v9' AND payload_json LIKE '%legacy v9 transcript%'", [], |row| row.get::<_, i64>(0)).unwrap(), 1);
    let legacy: (String, String, String, Option<String>, i64) = conn.query_row(
        "SELECT status, owner_principal_id, origin, owner_session_id, snapshot_revision FROM media_recon_jobs WHERE job_id='recon_legacy'",
        [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
    ).unwrap();
    assert_eq!((legacy.0.as_str(), legacy.1.as_str(), legacy.2.as_str()), ("complete", "legacy", "explicit"));
    assert!(legacy.3.is_none());
    assert_eq!(conn.query_row("SELECT status, revision, job_id FROM media_recon_snapshots WHERE snapshot_id='rsnap_legacy'", [], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?, row.get::<_, Option<String>>(2)?))).unwrap(), ("complete".into(), 1, None));
    // New additive tables/columns exist; the old snapshot row remains readable.
    for table in ["media_recon_observations"] {
        assert_eq!(conn.query_row("SELECT count(*) FROM sqlite_master WHERE type='table' AND name=?1", [table], |row| row.get::<_, i64>(0)).unwrap(), 1);
    }
    let columns = |table: &str| -> Vec<String> {
        let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})")).unwrap();
        stmt.query_map([], |row| row.get::<_, String>(1)).unwrap().filter_map(std::result::Result::ok).collect()
    };
    for column in ["owner_principal_id", "owner_session_id", "owner_instance_id", "origin", "plan_json", "sampled_json", "used_json", "grant_id", "idempotency_key", "snapshot_revision"] {
        assert!(columns("media_recon_jobs").iter().any(|name| name == column), "missing additive job column {column}");
    }
    for column in ["job_id", "status", "sampled_json", "limits_json", "reconnaissance_json", "revision"] {
        assert!(columns("media_recon_snapshots").iter().any(|name| name == column), "missing additive snapshot column {column}");
    }
    // Trigger-protected observation table rejects update/delete while media exists.
    drop(conn); drop(core);

    let dir = temp_dir("v10-fail");
    let db = dir.join("media.sqlite");
    build_v9_db(&db, true);
    let error = MediaCore::open(&db).err().expect("conflicting v10 object must fail migration");
    assert_eq!(error.code, DomainErrorCode::MediaMigrationFailed);
    let conn = Connection::open(&db).unwrap();
    assert_eq!(conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0)).unwrap(), 9, "failed v10 migration rolls back atomically");
    assert_eq!(conn.query_row("SELECT count(*) FROM media_evidence WHERE evidence_id='evd_v9'", [], |row| row.get::<_, i64>(0)).unwrap(), 1, "old evidence is preserved on failure");
    assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_jobs WHERE job_id='recon_legacy'", [], |row| row.get::<_, i64>(0)).unwrap(), 1, "old recon job row is preserved on failure");
    let columns: Vec<String> = { let mut stmt = conn.prepare("PRAGMA table_info(media_recon_jobs)").unwrap(); stmt.query_map([], |row| row.get::<_, String>(1)).unwrap().filter_map(std::result::Result::ok).collect() };
    assert!(!columns.iter().any(|name| name == "owner_principal_id"), "no partial v10 columns survive a failed migration");
    assert_eq!(conn.query_row("SELECT type FROM sqlite_master WHERE name='media_recon_observations'", [], |row| row.get::<_, String>(0)).unwrap(), "view");
    drop(conn);
    assert!(MediaCore::open(&db).is_err(), "a failed store refuses further opens/writes");
    assert!(MediaCore::open(&db).is_err(), "the failed migration remains refused on retry");
    let conn = Connection::open(&db).unwrap();
    assert_eq!(conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0)).unwrap(), 9);
    drop(conn);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn speechless_audio_uses_at_most_two_host_classify_windows_and_tags_never_count_as_speech() {
    let dir = temp_dir("tag-fallback");
    let db = dir.join("media.sqlite");
    let source = test_video_source(&dir);
    let asr = Arc::new(AtomicU64::new(0));
    let speech: Arc<dyn SpeechTranscriber> = Arc::new(EmptySpeech { calls: asr.clone() });
    let (tagger, tag_calls, tag_ranges, operations) = TaggingHostInfer::new(0);
    let host_infer: Arc<dyn HostInferPort> = Arc::new(tagger);
    let core = core_with_budget(&db, Some(speech), Some(host_infer), ReconBudget::default(), 4 * GIB);
    let (media_id, _duration, recon) = open_and_recon(&core, &source, "tag-fallback");
    assert_eq!(recon.status, MediaReconStatus::Partial);
    assert_eq!(recon.reason, Some(MediaReconReason::Partial));
    assert_eq!(recon.sampled.audio_windows.len(), 3, "all three strata were sampled by ASR");
    assert_eq!(asr.load(Ordering::SeqCst), 3, "empty ASR results covered every sampled window");
    assert_eq!(tag_calls.load(Ordering::SeqCst), 2, "tag fallback is limited to at most two windows");
    assert_eq!(operations.lock().unwrap().len(), 2, "only host classify ran; no embedding/diarization/CLAP");
    assert!(operations.lock().unwrap().iter().all(|operation| *operation == HostInferOperation::Classify));
    let ranges = tag_ranges.lock().unwrap().clone();
    assert_eq!(ranges.len(), 2);
    for (index, range) in ranges.iter().enumerate() {
        let window = &recon.sampled.audio_windows[index];
        assert_eq!((range.start_ms as u64, range.end_ms as u64), (window.start_ms, window.end_ms), "tag windows reuse the earliest sampled windows");
    }
    let tags: Vec<_> = recon.observations.iter().filter(|o| o.kind == MediaReconObservationKind::AudioTag).collect();
    assert_eq!(tags.len(), 4, "two inferred labels per tag window");
    for tag in &tags {
        assert_eq!(tag.basis, MediaReconBasis::Inferred, "sound tags are inferred, not directly observed speech");
        assert_eq!(tag.verification, MediaReconVerification::Unconfirmed);
        assert_eq!(tag.source_stream, MediaReconSourceStream::Audio);
        assert!(tag.text.is_none());
        let label = tag.label.as_ref().expect("tag label");
        assert_eq!(label.provenance, MediaReconProvenance::UntrustedMedia);
        assert!(matches!(label.value.as_str(), "Music" | "Dog barking"));
        assert_eq!(tag.evidence_ids.len(), 1);
        assert_eq!(tag.analyzer, "deterministic-test-tag");
        assert_eq!(tag.model.as_deref(), Some("fixture-tag"));
        assert_eq!(tag.version, "1");
        let start = tag.start_ms.expect("tag start"); let end = tag.end_ms.expect("tag end");
        assert!(end > start);
        assert!(recon.sampled.audio_windows.iter().take(2).any(|w| start >= w.start_ms && end <= w.end_ms), "tag lies within one sampled window");
    }
    assert_eq!(recon.observations.iter().filter(|o| o.kind == MediaReconObservationKind::Frame).count(), 4);
    assert!(recon.observations.iter().all(|o| o.kind != MediaReconObservationKind::Transcript), "empty speech never fabricates a transcript");
    assert_eq!(recon.limits.used.analyzer_calls, 5, "3 ASR calls + at most 2 classify calls");
    assert_eq!(recon.limits.used.audio_windows, 3);
    assert_eq!(recon.limits.used.frames, 4);
    let chars: u64 = recon.observations.iter().filter_map(|o| o.label.as_ref()).map(|t| t.value.chars().count() as u64).sum();
    assert_eq!(recon.limits.used.chars, chars);
    assert_eq!(recon.limits.used.observations, recon.observations.len() as u64);
    assert!(!recon.truncated);
    assert!(recon.coverage_unknown);

    let conn = Connection::open(&db).unwrap();
    let tag_ids: Vec<String> = tags.iter().flat_map(|tag| tag.evidence_ids.clone()).collect();
    assert_eq!(tag_ids.len(), 4);
    for id in &tag_ids {
        let (modality, kind, basis): (String, String, String) = conn.query_row(
            "SELECT modality, kind, basis FROM media_evidence WHERE evidence_id=?1", [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).unwrap();
        assert_ne!(modality, "speech", "tag evidence is never speech modality");
        assert!(kind == "sound_label" || kind == "music_label");
        assert_eq!(basis, "inferred");
    }
    let speech_coverage: Vec<String> = {
        let mut stmt = conn.prepare("SELECT evidence_ids_json FROM media_coverage WHERE media_id=?1 AND modality='speech'").unwrap();
        stmt.query_map([&media_id], |row| row.get::<_, String>(0)).unwrap().map(Result::unwrap).collect()
    };
    assert_eq!(speech_coverage.len(), 3, "only the three ASR windows are speech coverage");
    for raw in &speech_coverage {
        let ids: Vec<String> = serde_json::from_str(raw).unwrap();
        assert!(ids.iter().all(|id| !tag_ids.contains(id)), "tag evidence must never count as speech coverage");
    }
    let tag_rows: Vec<(String, String, String)> = {
        let mut stmt = conn.prepare("SELECT modality, strategy, evidence_ids_json FROM media_coverage WHERE media_id=?1 AND modality IN ('audio_event','music') AND strategy LIKE 'tag_window_sampled:%'").unwrap();
        stmt.query_map([&media_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap().map(Result::unwrap).collect()
    };
    assert_eq!(tag_rows.len(), 4, "tag coverage is stored separately for both tag modalities and each tag window");
    let mut covered_tag_ids = Vec::new();
    for (modality, strategy, raw) in &tag_rows {
        assert!(strategy.starts_with("tag_window_sampled:host-infer-classifier@"));
        assert!(modality == "audio_event" || modality == "music");
        let ids: Vec<String> = serde_json::from_str(raw).unwrap();
        covered_tag_ids.extend(ids);
    }
    covered_tag_ids.sort();
    let mut expected_ids = tag_ids.clone();
    expected_ids.sort();
    assert_eq!(covered_tag_ids, expected_ids, "all tag evidence is in tag coverage only");
    assert_eq!(scalar(&conn, "SELECT count(*) FROM sampling_plans WHERE media_id=?1 AND policy='recon' AND modality='tags'", &media_id), 2);
    assert_eq!(scalar(&conn, "SELECT count(*) FROM media_recon_observations WHERE job_id=?1", recon.job_id.as_deref().unwrap()) as usize, recon.observations.len());
    drop(conn);

    let default_overview = core.overview(overview(&media_id, None), ctx_for(None, "tag-fallback-default-overview")).unwrap();
    assert!(default_overview.reconnaissance.is_none(), "default overview remains off even after explicit recon");
    assert_eq!(default_overview.coverage.speech_ms, recon.sampled.sampled_audio_ms, "tag fallback does not change speech coverage");
    assert!(default_overview.coverage.tag_ms > 0, "tag coverage is visible as tag time, separate from speech");
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn any_speech_text_suppresses_the_audio_tag_fallback_entirely() {
    // All sampled windows contain speech.
    {
        let dir = temp_dir("tag-suppressed-all");
        let db = dir.join("media.sqlite");
        let source = test_video_source(&dir);
        let (speech, speech_calls, _) = WorkingSpeech::new();
        let speech: Arc<dyn SpeechTranscriber> = Arc::new(speech);
        let (tagger, tag_calls, tag_ranges, operations) = TaggingHostInfer::new(0);
        let host_infer: Arc<dyn HostInferPort> = Arc::new(tagger);
        let core = core_with_budget(&db, Some(speech), Some(host_infer), ReconBudget::default(), 4 * GIB);
        let (_media_id, _duration, recon) = open_and_recon(&core, &source, "tag-suppressed-all");
        assert_eq!(recon.status, MediaReconStatus::Complete, "reason={:?}", recon.reason);
        assert_eq!(speech_calls.load(Ordering::SeqCst), 3);
        assert_eq!(tag_calls.load(Ordering::SeqCst), 0, "speech present means no tag classify call");
        assert!(tag_ranges.lock().unwrap().is_empty());
        assert!(operations.lock().unwrap().is_empty());
        assert!(recon.observations.iter().all(|o| o.kind != MediaReconObservationKind::AudioTag));
        assert_eq!(recon.limits.used.analyzer_calls, 3);
        drop(core);
        let _ = fs::remove_dir_all(&dir);
    }
    // Speech text in only one sampled window still suppresses tags for all windows.
    {
        let dir = temp_dir("tag-suppressed-mixed");
        let db = dir.join("media.sqlite");
        let source = test_video_source(&dir);
        let speech_calls = Arc::new(AtomicU64::new(0));
        let speech: Arc<dyn SpeechTranscriber> = Arc::new(FirstWindowSpeech { calls: speech_calls.clone() });
        let (tagger, tag_calls, tag_ranges, operations) = TaggingHostInfer::new(0);
        let host_infer: Arc<dyn HostInferPort> = Arc::new(tagger);
        let core = core_with_budget(&db, Some(speech), Some(host_infer), ReconBudget::default(), 4 * GIB);
        let (_media_id, _duration, recon) = open_and_recon(&core, &source, "tag-suppressed-mixed");
        assert_eq!(recon.status, MediaReconStatus::Complete, "reason={:?}", recon.reason);
        assert_eq!(speech_calls.load(Ordering::SeqCst), 3, "all sampled windows still received ASR attempts");
        assert_eq!(tag_calls.load(Ordering::SeqCst), 0, "a single speech text prevents tag fallback");
        assert!(tag_ranges.lock().unwrap().is_empty());
        assert!(operations.lock().unwrap().is_empty());
        assert!(recon.observations.iter().all(|o| o.kind != MediaReconObservationKind::AudioTag));
        assert_eq!(recon.observations.iter().filter(|o| o.kind == MediaReconObservationKind::Transcript).count(), 1);
        assert_eq!(recon.limits.used.analyzer_calls, 3);
        drop(core);
        let _ = fs::remove_dir_all(&dir);
    }
}

#[test]
fn audio_tag_fallback_degrades_honestly_when_tagger_unavailable_or_vram_insufficient_or_no_video() {
    // No host classifier configured: no tag evidence/observations, specific reason and system notice.
    {
        let dir = temp_dir("tag-unavailable");
        let db = dir.join("media.sqlite");
        let source = test_video_source(&dir);
        let speech_calls = Arc::new(AtomicU64::new(0));
        let speech: Arc<dyn SpeechTranscriber> = Arc::new(EmptySpeech { calls: speech_calls.clone() });
        let core = core_with_budget(&db, Some(speech), None, ReconBudget::default(), 4 * GIB);
        let (media_id, _duration, recon) = open_and_recon(&core, &source, "tag-unavailable");
        assert_eq!(recon.status, MediaReconStatus::Partial);
        assert_eq!(recon.reason, Some(MediaReconReason::AnalyzerUnavailable), "missing tag classifier is reported honestly");
        assert_eq!(speech_calls.load(Ordering::SeqCst), 3);
        assert!(recon.observations.iter().all(|o| o.kind != MediaReconObservationKind::AudioTag));
        assert_eq!(recon.observations.iter().filter(|o| o.kind == MediaReconObservationKind::Frame).count(), 4);
        assert_eq!(recon.limits.used.analyzer_calls, 3, "only ASR ran");
        assert_system_notice_mentions(&recon, "analyzer_unavailable");
        assert_eq!(recon.notice.provenance, MediaReconProvenance::System);
        let conn = Connection::open(&db).unwrap();
        assert_eq!(scalar(&conn, "SELECT count(*) FROM media_coverage WHERE media_id=?1 AND modality IN ('audio_event','music') AND strategy LIKE 'tag_window_sampled:%'", &media_id), 0);
        assert_eq!(scalar(&conn, "SELECT count(*) FROM media_evidence WHERE media_id=?1 AND kind IN ('sound_label','music_label')", &media_id), 0);
        drop(conn);
        drop(core);
        let _ = fs::remove_dir_all(&dir);
    }
    // Speech is admitted, but the tag analyzer's required VRAM + margin exceeds live free VRAM.
    {
        let dir = temp_dir("tag-vram-low");
        let db = dir.join("media.sqlite");
        let source = test_video_source(&dir);
        let speech_calls = Arc::new(AtomicU64::new(0));
        let speech: Arc<dyn SpeechTranscriber> = Arc::new(EmptySpeech { calls: speech_calls.clone() });
        let (tagger, tag_calls, tag_ranges, operations) = TaggingHostInfer::new(4 * GIB);
        let host_infer: Arc<dyn HostInferPort> = Arc::new(tagger);
        let core = core_with_budget(&db, Some(speech), Some(host_infer), ReconBudget::default(), 4 * GIB);
        let (_media_id, _duration, recon) = open_and_recon(&core, &source, "tag-vram-low");
        assert_eq!(recon.status, MediaReconStatus::Partial);
        assert_eq!(recon.reason, Some(MediaReconReason::VramInsufficient), "tag VRAM gate uses analyzer.requiredFreeVramBytes + speechMinFreeVramBytes");
        assert_eq!(speech_calls.load(Ordering::SeqCst), 3, "speech analyzer admission (1GiB + 1GiB) succeeded within 4GiB");
        assert_eq!(tag_calls.load(Ordering::SeqCst), 0, "insufficient tag VRAM must not call the classifier");
        assert!(tag_ranges.lock().unwrap().is_empty());
        assert!(operations.lock().unwrap().is_empty());
        assert!(recon.observations.iter().all(|o| o.kind != MediaReconObservationKind::AudioTag));
        assert_eq!(recon.observations.iter().filter(|o| o.kind == MediaReconObservationKind::Frame).count(), 4);
        assert_eq!(recon.limits.used.analyzer_calls, 3);
        assert_system_notice_mentions(&recon, "vram_insufficient");
        assert_eq!(recon.notice.provenance, MediaReconProvenance::System);
        drop(core);
        let _ = fs::remove_dir_all(&dir);
    }
    // Audio-only silent media: tags still describe audio (never fabricated frames), and no Frame observation exists.
    {
        let dir = temp_dir("tag-audio-only");
        let db = dir.join("media.sqlite");
        let source = dir.join("lecture.wav");
        fs::copy(gold_fixture("lecture-english-events-10s.wav"), &source).unwrap();
        let speech_calls = Arc::new(AtomicU64::new(0));
        let speech: Arc<dyn SpeechTranscriber> = Arc::new(EmptySpeech { calls: speech_calls.clone() });
        let (tagger, tag_calls, _ranges, _operations) = TaggingHostInfer::new(0);
        let host_infer: Arc<dyn HostInferPort> = Arc::new(tagger);
        let core = core_with_budget(&db, Some(speech), Some(host_infer), ReconBudget::default(), 4 * GIB);
        let (media_id, _duration, recon) = open_and_recon(&core, &source, "tag-audio-only");
        assert_eq!(recon.status, MediaReconStatus::Partial);
        assert_eq!(recon.reason, Some(MediaReconReason::NoVideo), "missing frame stream is reported, tags are audio-only");
        assert!(recon.sampled.frame_times_ms.is_empty(), "no frame time is fabricated for an audio-only source");
        assert_eq!(recon.limits.used.frames, 0);
        assert!(recon.observations.iter().all(|o| o.kind == MediaReconObservationKind::AudioTag), "audio-only source has tags but no fabricated Frame observation");
        assert_eq!(recon.observations.len(), 4);
        assert_eq!(tag_calls.load(Ordering::SeqCst), 2, "at most two of the three sampled windows are tagged");
        assert_eq!(speech_calls.load(Ordering::SeqCst), 3);
        assert_eq!(recon.limits.used.analyzer_calls, 5);
        assert!(recon.coverage_unknown);
        let conn = Connection::open(&db).unwrap();
        assert_eq!(scalar(&conn, "SELECT count(*) FROM media_inspect_frames WHERE media_id=?1", &media_id), 0);
        drop(conn);
        drop(core);
        let _ = fs::remove_dir_all(&dir);
    }
}

#[test]
fn tag_window_budget_bounds_classify_calls_and_marks_budget_exhausted() {
    // maxTagWindows=1 on a silent 3-window source.
    {
        let dir = temp_dir("tag-window-budget");
        let db = dir.join("media.sqlite");
        let source = test_video_source(&dir);
        let speech_calls = Arc::new(AtomicU64::new(0));
        let speech: Arc<dyn SpeechTranscriber> = Arc::new(EmptySpeech { calls: speech_calls.clone() });
        let (tagger, tag_calls, tag_ranges, _operations) = TaggingHostInfer::new(0);
        let host_infer: Arc<dyn HostInferPort> = Arc::new(tagger);
        let budget = ReconBudget { max_tag_windows: 1, ..ReconBudget::default() };
        let core = core_with_budget(&db, Some(speech), Some(host_infer), budget, 4 * GIB);
        let (media_id, _duration, recon) = open_and_recon(&core, &source, "tag-window-budget");
        assert_eq!(recon.status, MediaReconStatus::Partial);
        assert_eq!(recon.reason, Some(MediaReconReason::BudgetExhausted));
        assert_eq!(recon.limits.max_tag_windows, 1);
        assert_eq!(tag_calls.load(Ordering::SeqCst), 1, "only one of the bounded tag windows is classified");
        let ranges = tag_ranges.lock().unwrap().clone();
        assert_eq!(ranges.len(), 1);
        assert_eq!((ranges[0].start_ms as u64, ranges[0].end_ms as u64), (recon.sampled.audio_windows[0].start_ms, recon.sampled.audio_windows[0].end_ms));
        let tag_observations: Vec<_> = recon.observations.iter().filter(|o| o.kind == MediaReconObservationKind::AudioTag).collect();
        assert_eq!(tag_observations.len(), 2);
        assert!(tag_observations.iter().all(|o| o.evidence_ids.len() == 1));
        assert_eq!(recon.observations.iter().filter(|o| o.kind == MediaReconObservationKind::Frame).count(), 4);
        assert_eq!(recon.limits.used.analyzer_calls, 4, "3 ASR calls + 1 classify call");
        assert_system_notice_mentions(&recon, "budget_exhausted");
        assert!(recon.coverage_unknown);
        let conn = Connection::open(&db).unwrap();
        assert_eq!(scalar(&conn, "SELECT count(*) FROM sampling_plans WHERE media_id=?1 AND policy='recon' AND modality='tags'", &media_id), 1);
        drop(conn);
        let repeated = core.overview(overview(&media_id, Some(true)), ctx_for(None, "tag-window-budget-repeat")).unwrap().reconnaissance.unwrap();
        assert!(repeated.reused);
        assert_eq!(repeated.status, MediaReconStatus::Partial);
        assert_eq!(tag_calls.load(Ordering::SeqCst), 1, "reusing the terminal partial result does not auto-retry classify");
        assert_eq!(count_jobs(&db), 1);
        drop(core);
        let _ = fs::remove_dir_all(&dir);
    }
    // maxTagWindows=0: fallback is skipped honestly and no classifier call happens.
    {
        let dir = temp_dir("tag-window-zero");
        let db = dir.join("media.sqlite");
        let source = test_video_source(&dir);
        let speech_calls = Arc::new(AtomicU64::new(0));
        let speech: Arc<dyn SpeechTranscriber> = Arc::new(EmptySpeech { calls: speech_calls.clone() });
        let (tagger, tag_calls, tag_ranges, _operations) = TaggingHostInfer::new(0);
        let host_infer: Arc<dyn HostInferPort> = Arc::new(tagger);
        let budget = ReconBudget { max_tag_windows: 0, ..ReconBudget::default() };
        let core = core_with_budget(&db, Some(speech), Some(host_infer), budget, 4 * GIB);
        let (_media_id, _duration, recon) = open_and_recon(&core, &source, "tag-window-zero");
        assert_eq!(recon.status, MediaReconStatus::Partial);
        assert_eq!(recon.reason, Some(MediaReconReason::BudgetExhausted));
        assert_eq!(recon.limits.max_tag_windows, 0);
        assert_eq!(tag_calls.load(Ordering::SeqCst), 0);
        assert!(tag_ranges.lock().unwrap().is_empty());
        assert!(recon.observations.iter().all(|o| o.kind != MediaReconObservationKind::AudioTag));
        assert_eq!(recon.observations.iter().filter(|o| o.kind == MediaReconObservationKind::Frame).count(), 4);
        assert_eq!(recon.limits.used.analyzer_calls, 3);
        assert_system_notice_mentions(&recon, "budget_exhausted");
        assert_eq!(speech_calls.load(Ordering::SeqCst), 3);
        drop(core);
        let _ = fs::remove_dir_all(&dir);
    }
}

#[test]
fn inspect_rejects_ranges_over_30_seconds_and_recon_frame_extraction_shares_the_limit() {
    // ---- real 31s audio fixture: >30s rejected, exactly 30s accepted ----
    let dir = temp_dir("inspect-30s");
    let db = dir.join("media.sqlite");
    let source = dir.join("audio-31s.wav");
    ffmpeg_to(&source, &[
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=8000:duration=31",
        "-c:a", "pcm_s16le",
    ]);
    let mut config = MediaCoreConfig::new(&db);
    config.speech = None;
    config.inspect_max_duration_ms = 30_000;
    config.speech_min_free_vram_bytes = GIB;
    config.vram_probe = Some(Arc::new(FixedVramProbe(Some(4 * GIB))));
    let core = MediaCore::open_with_config(config).unwrap();
    let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "inspect-30s-open")).unwrap();
    assert!(opened.duration_ms > 30_000, "fixture must be longer than the 30-second inspect limit");
    let media_id = opened.media_id.clone();
    let request = |end_ms: i64| MediaInspectRequest {
        media_id: media_id.clone(),
        range: Some(TimeRange { start_ms: 0, end_ms }),
        modalities: Some(vec![MediaInspectModality::Audio]),
        fps: None, resolution: None, size: None, crop: None, defer_delivery: None,
    };
    let over = core.inspect(request(30_001), ctx_for(None, "inspect-over-30s")).unwrap_err();
    assert_eq!(over.code, DomainErrorCode::MediaBudgetExceeded, "worker inspect itself enforces the 30s range limit");
    let boundary = core.inspect(request(30_000), ctx_for(None, "inspect-at-30s")).expect("exactly 30s remains allowed");
    assert!(boundary.result.missing.iter().any(|missing| missing == "audio_not_configured"), "boundary request reaches analysis (no speech configured) instead of the budget error");
    assert!(boundary.result.audio.is_none(), "no audio transcript is fabricated by the boundary request");
    drop(core);
    let _ = fs::remove_dir_all(&dir);

    // ---- recon frame extraction goes through the same configured inspect range check ----
    let dir = temp_dir("inspect-shared-limit");
    let db = dir.join("media.sqlite");
    let source = test_video_source(&dir);
    let (speech, speech_calls, _ranges) = WorkingSpeech::new();
    let speech: Arc<dyn SpeechTranscriber> = Arc::new(speech);
    let core = core_with_limits(
        &db, Some(speech), None, ReconBudget::default(), Some(Arc::new(FixedVramProbe(Some(4 * GIB)))), 500,
    );
    let (_media_id, _duration, recon) = open_and_recon(&core, &source, "inspect-shared-limit");
    assert_eq!(recon.status, MediaReconStatus::Partial);
    assert_eq!(recon.reason, Some(MediaReconReason::BudgetExhausted));
    assert!(recon.sampled.frame_times_ms.is_empty(), "1000ms frame windows cannot bypass a 500ms inspect range cap");
    assert_eq!(recon.limits.used.frames, 0);
    assert_eq!(recon.sampled.audio_windows.len(), 3, "audio sampling completed before the frame budget check");
    assert_eq!(speech_calls.load(Ordering::SeqCst), 3);
    assert_eq!(recon.limits.used.analyzer_calls, 3);
    assert!(recon.observations.iter().all(|o| o.kind == MediaReconObservationKind::Transcript));
    assert_system_notice_mentions(&recon, "budget_exhausted");
    assert!(recon.coverage_unknown);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// #59 public-behavior tests: automatic open/overview reconnaissance is only
// effective when the user preference AND the host publication gate are both
// true. Omitted recon then starts/reuses one background job and waits at most
// recon_wait_ms; explicit recon:true remains available (#57); recon:false and
// a failed gate keep the structural-only behavior.
// ---------------------------------------------------------------------------

fn core_with_auto_recon(
    db: &Path,
    speech: Option<Arc<dyn SpeechTranscriber>>,
    recon_enabled: bool,
    recon_gate_passed: bool,
    recon_wait_ms: u64,
) -> MediaCore {
    let mut config = MediaCoreConfig::new(db);
    config.speech = speech;
    config.vram_probe = Some(Arc::new(FixedVramProbe(Some(4 * GIB))));
    config.recon_enabled = recon_enabled;
    config.recon_gate_passed = recon_gate_passed;
    config.recon_wait_ms = recon_wait_ms;
    MediaCore::open_with_config(config).expect("open media core with injected recon policy")
}

#[test]
fn automatic_recon_requires_preference_and_host_gate_and_keeps_structural_behavior_when_off() {
    // (1) Default build: preference true, host publication gate false. Omitted recon on
    // open/overview must create no job and run no ASR; the notice says why.
    let dir = temp_dir("auto-gate-off");
    let db = dir.join("media.sqlite");
    let source = test_video_source(&dir);
    let (speech, calls, _ranges) = WorkingSpeech::new();
    let core = core_with_auto_recon(&db, Some(Arc::new(speech)), true, false, 30_000);
    let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "gate-off-open")).unwrap();
    assert!(opened.reconnaissance.is_none(), "gate not passed: no default reconnaissance result");
    assert!(opened.recon_job_id.is_none());
    assert_eq!(opened.indexing.state, "structure_only");
    assert!(!opened.indexing.heavy_analysis);
    assert!(opened.notice.contains("host publication gate has not passed"), "truthful gate notice: {}", opened.notice);
    assert!(!opened.notice.contains("never transcribes") && !opened.notice.contains("never runs speech"));
    let media_id = opened.media_id.clone();
    let over = core.overview(overview(&media_id, None), ctx_for(None, "gate-off-overview")).unwrap();
    assert!(over.reconnaissance.is_none());
    assert!(over.recon_job_id.is_none());
    assert!(over.notice.contains("host publication gate has not passed"), "truthful overview notice: {}", over.notice);
    let mut confirm_only = overview(&media_id, None);
    confirm_only.confirm = Some(true);
    let by_confirm = core.overview(confirm_only, ctx_for(None, "gate-off-confirm-only")).unwrap();
    assert!(by_confirm.reconnaissance.is_none(), "confirm:true is not an automatic-recon or confirmation bypass");
    assert_eq!(count_jobs(&db), 0, "gate off creates no recon job");
    assert_eq!(calls.load(Ordering::SeqCst), 0, "gate off runs no ASR");
    let conn = Connection::open(&db).unwrap();
    assert_eq!(scalar(&conn, "SELECT count(*) FROM media_evidence WHERE media_id=?1 AND modality='speech'", &media_id), 0);
    assert_eq!(scalar(&conn, "SELECT count(*) FROM sampling_plans WHERE media_id=?1 AND policy='recon'", &media_id), 0);
    drop(conn);
    drop(core);
    let _ = fs::remove_dir_all(&dir);

    // (2) Gate true but the user preference is false: still no automatic job.
    let dir = temp_dir("auto-pref-off");
    let db = dir.join("media.sqlite");
    let source = test_video_source(&dir);
    let (speech, calls, _ranges) = WorkingSpeech::new();
    let core = core_with_auto_recon(&db, Some(Arc::new(speech)), false, true, 5_000);
    let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "pref-off-open")).unwrap();
    assert!(opened.reconnaissance.is_none());
    assert!(opened.notice.contains("disabled by the user preference"), "truthful preference notice: {}", opened.notice);
    let over = core.overview(overview(&opened.media_id, None), ctx_for(None, "pref-off-overview")).unwrap();
    assert!(over.reconnaissance.is_none());
    assert_eq!(count_jobs(&db), 0);
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn explicit_recon_true_remains_available_when_the_automatic_gate_is_off() {
    let dir = temp_dir("explicit-when-gated");
    let db = dir.join("media.sqlite");
    let source = test_video_source(&dir);
    let (speech, calls, _ranges) = WorkingSpeech::new();
    let core = core_with_auto_recon(&db, Some(Arc::new(speech)), true, false, 30_000);
    let opened = core.open_media(open_request(&source, Some(true)), ctx_for(Some(&source), "gated-explicit-open")).unwrap();
    let recon = opened.reconnaissance.as_ref().expect("explicit recon:true still runs with the gate off");
    assert_eq!(recon.status, MediaReconStatus::Complete, "reason={:?}", recon.reason);
    assert_eq!(opened.recon_job_id.as_deref(), Some(recon.job_id.as_deref().unwrap()));
    assert_eq!(opened.indexing.state, "structure_and_recon");
    assert!(!opened.indexing.heavy_analysis, "bounded recon is not full/heavy analysis");
    assert!(opened.notice.contains("Bounded reconnaissance ran"), "notice reports the real explicit recon: {}", opened.notice);
    assert_eq!(count_jobs(&db), 1);
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn automatic_recon_runs_on_open_and_overview_and_reuses_the_same_persistent_job() {
    let dir = temp_dir("auto-complete");
    let db = dir.join("media.sqlite");
    let source = test_video_source(&dir);
    let (speech, calls, _ranges) = WorkingSpeech::new();
    let core = core_with_auto_recon(&db, Some(Arc::new(speech)), true, true, 30_000);
    let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "auto-open")).unwrap();
    let recon = opened.reconnaissance.clone().expect("effective automatic recon returns reconnaissance");
    assert_eq!(recon.status, MediaReconStatus::Complete, "reason={:?}", recon.reason);
    let job_id = recon.job_id.clone().expect("recon carries a durable job id");
    assert_eq!(opened.recon_job_id.as_deref(), Some(job_id.as_str()));
    assert_eq!(opened.indexing.state, "structure_and_recon");
    assert!(!opened.indexing.heavy_analysis, "bounded recon never claims heavy/full analysis");
    assert!(opened.notice.contains("Bounded reconnaissance ran"), "open notice: {}", opened.notice);
    assert!(!opened.notice.contains("never transcribes") && !opened.notice.contains("never runs speech"));
    assert!(recon.observations.iter().any(|o| o.kind == MediaReconObservationKind::Transcript));
    assert!(recon.observations.iter().any(|o| o.kind == MediaReconObservationKind::Frame));
    assert!(recon.coverage_unknown, "bounded sampling leaves the rest unknown");
    let observation_count = recon.observations.len();
    assert!(observation_count > 0);
    assert_eq!(count_jobs(&db), 1);
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    let media_id = opened.media_id.clone();

    // Default overview (no explicit recon flag) waits for and reads the same persisted job.
    let over = core.overview(overview(&media_id, None), ctx_for(None, "auto-overview")).unwrap();
    let over_recon = over.reconnaissance.clone().expect("effective automatic overview returns recon");
    assert_eq!(over.recon_job_id.as_deref(), Some(job_id.as_str()));
    assert_eq!(over_recon.job_id.as_deref(), Some(job_id.as_str()));
    assert_eq!(over_recon.status, MediaReconStatus::Complete);
    assert!(over_recon.reused, "the completed job is reused, not re-run");
    assert!(over.notice.contains("Bounded reconnaissance status"), "overview notice: {}", over.notice);
    assert_eq!(calls.load(Ordering::SeqCst), 3, "overview must not repeat ASR");
    assert_eq!(count_jobs(&db), 1);

    // Repeated open reuses the same job and never multiplies jobs or observations.
    let reopened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "auto-open-repeat")).unwrap();
    assert_eq!(reopened.media_id, media_id);
    assert_eq!(reopened.recon_job_id.as_deref(), Some(job_id.as_str()));
    assert!(reopened.reconnaissance.as_ref().is_some_and(|recon| recon.reused));
    assert_eq!(reopened.indexing.state, "structure_and_recon");
    assert_eq!(count_jobs(&db), 1);
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    let conn = Connection::open(&db).unwrap();
    assert_eq!(scalar(&conn, "SELECT count(*) FROM media_recon_observations WHERE job_id=?1", &job_id) as usize, observation_count);
    assert_eq!(scalar(&conn, "SELECT count(*) FROM media_recon_snapshots WHERE job_id=?1", &job_id), 1);
    drop(conn);

    // No free-text summary is persisted or returned.
    let encoded = serde_json::to_value(&recon).unwrap();
    assert!(encoded.get("summary").is_none(), "reconnaissance is structured observations only");
    assert!(!serde_json::to_string(&opened).unwrap().contains("\"summary\""));

    // recon:false opts out for one call even when the effective policy is on.
    let skipped_open = core.open_media(open_request(&source, Some(false)), ctx_for(Some(&source), "auto-open-recon-false")).unwrap();
    assert!(skipped_open.reconnaissance.is_none());
    assert!(skipped_open.recon_job_id.is_none());
    assert_eq!(skipped_open.indexing.state, "structure_only");
    assert!(skipped_open.notice.contains("recon:false"), "notice explains the per-call skip: {}", skipped_open.notice);
    let skipped_over = core.overview(overview(&media_id, Some(false)), ctx_for(None, "auto-overview-recon-false")).unwrap();
    assert!(skipped_over.reconnaissance.is_none());
    assert!(skipped_over.recon_job_id.is_none());
    assert!(skipped_over.notice.contains("recon:false"));
    assert_eq!(count_jobs(&db), 1);
    assert_eq!(calls.load(Ordering::SeqCst), 3, "recon:false must run no ASR");
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn automatic_open_wait_is_bounded_and_overview_finishes_the_same_background_job() {
    let dir = temp_dir("auto-bounded");
    let db = dir.join("media.sqlite");
    let source = test_video_source(&dir);
    let speech = Arc::new(BlockingSpeech::new());
    let core = Arc::new(core_with_auto_recon(&db, Some(speech.clone()), true, true, 80));
    let started = Instant::now();
    let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "auto-block-open")).unwrap();
    let elapsed = started.elapsed();
    assert!(elapsed >= Duration::from_millis(60), "open actually waits for the bounded recon window: {elapsed:?}");
    assert!(elapsed < Duration::from_secs(5), "open must return at reconWaitMs, not wait for the blocked analyzer: {elapsed:?}");
    let running = opened.reconnaissance.clone().expect("timed-out open returns a running reconnaissance");
    assert_eq!(running.status, MediaReconStatus::Running);
    assert_eq!(opened.recon_job_id.as_deref(), Some(running.job_id.as_deref().unwrap()));
    assert_eq!(opened.indexing.state, "recon_pending");
    assert!(!opened.indexing.heavy_analysis);
    assert!(running.observations.is_empty(), "no observation is claimed before the job commits any");
    assert!(running.coverage_unknown);
    assert!(opened.notice.contains("still running"), "open notice directs to media_overview: {}", opened.notice);
    assert!(speech.wait_entered(Duration::from_secs(5)), "background ASR is actually in flight");
    assert_eq!(count_jobs(&db), 1);
    let job_id = opened.recon_job_id.clone().unwrap();
    let media_id = opened.media_id.clone();

    // A default overview while blocked is also bounded and attaches to the same running job.
    let overview_started = Instant::now();
    let waiting = core.overview(overview(&media_id, None), ctx_for(None, "auto-block-overview")).unwrap();
    assert!(overview_started.elapsed() < Duration::from_secs(5), "overview wait is bounded by reconWaitMs too");
    assert_eq!(waiting.recon_job_id.as_deref(), Some(job_id.as_str()));
    assert_eq!(waiting.reconnaissance.as_ref().unwrap().status, MediaReconStatus::Running);
    assert!(waiting.notice.contains("still running"));
    assert_eq!(count_jobs(&db), 1, "overview attaches to the running job instead of creating another");

    // Release the analyzer: the same background job finishes, and overview reads it to completion.
    speech.force_release();
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut finished: Option<(MediaReconnaissance, Option<String>)> = None;
    let mut poll = 0u32;
    while Instant::now() < deadline {
        poll += 1;
        let result = core.overview(overview(&media_id, None), ctx_for(None, &format!("auto-block-final-{poll}"))).unwrap();
        let recon = result.reconnaissance.expect("overview after release returns reconnaissance");
        if recon.status != MediaReconStatus::Running {
            finished = Some((recon, result.recon_job_id));
            break;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
    let (done, done_job) = finished.expect("the background job reaches a terminal state after release");
    assert_eq!(done_job.as_deref(), Some(job_id.as_str()), "the completed job is the same durable job");
    assert_eq!(done.job_id.as_deref(), Some(job_id.as_str()));
    assert_eq!(done.status, MediaReconStatus::Complete, "reason={:?}", done.reason);
    assert!(done.observations.iter().any(|o| o.kind == MediaReconObservationKind::Transcript));
    assert!(done.observations.iter().any(|o| o.kind == MediaReconObservationKind::Frame));
    assert!(done.coverage_unknown);
    assert_eq!(speech.calls.load(Ordering::SeqCst), 3, "one bounded speech call per sampled window, no retries");
    assert_eq!(count_jobs(&db), 1, "background completion and overview polling never create a duplicate job");
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn concurrent_automatic_opens_share_one_job_and_one_bounded_recon_pass() {
    let dir = temp_dir("auto-concurrent");
    let db = dir.join("media.sqlite");
    let source = test_video_source(&dir);
    let calls = Arc::new(AtomicU64::new(0));
    let speech = Arc::new(SlowSpeech { calls: calls.clone(), delay: Duration::from_millis(60) });
    let core = Arc::new(core_with_auto_recon(&db, Some(speech), true, true, 30_000));
    let handles: Vec<_> = ["concurrent-open-a", "concurrent-open-b", "concurrent-open-c"].into_iter().map(|tag| {
        let core = core.clone();
        let source = source.clone();
        std::thread::spawn(move || core.open_media(open_request(&source, None), ctx_for(Some(&source), tag)))
    }).collect();
    let results: Vec<_> = handles.into_iter().map(|handle| handle.join().expect("open thread completes")).collect();
    let mut job_id: Option<String> = None;
    for result in results {
        let opened = result.expect("concurrent automatic open succeeds");
        let recon = opened.reconnaissance.as_ref().expect("each concurrent open gets the automatic recon projection");
        assert_eq!(recon.status, MediaReconStatus::Complete, "reason={:?}", recon.reason);
        assert!(opened.indexing.state == "structure_and_recon" || opened.indexing.state == "recon_pending");
        let id = opened.recon_job_id.expect("concurrent open returns job id");
        if let Some(existing) = &job_id { assert_eq!(existing, &id, "concurrent opens must attach to one job"); } else { job_id = Some(id); }
    }
    assert_eq!(count_jobs(&db), 1, "concurrent open calls create exactly one persistent job");
    assert_eq!(calls.load(Ordering::SeqCst), 3, "only one bounded recon pass (three windows) runs");
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn automatic_recon_reports_missing_or_failing_analyzers_honestly() {
    // (1) No local speech analyzer configured: real frames remain, no transcript is fabricated.
    let dir = temp_dir("auto-no-model");
    let db = dir.join("media.sqlite");
    let source = test_video_source(&dir);
    let core = core_with_auto_recon(&db, None, true, true, 30_000);
    let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "auto-no-model-open")).unwrap();
    let recon = opened.reconnaissance.as_ref().expect("automatic recon reports the missing analyzer");
    assert_eq!(recon.status, MediaReconStatus::Partial);
    assert_eq!(recon.reason, Some(MediaReconReason::AnalyzerUnavailable));
    assert!(recon.observations.iter().all(|o| o.kind == MediaReconObservationKind::Frame), "no transcript may be fabricated without an analyzer");
    assert!(recon.observations.iter().any(|o| o.kind == MediaReconObservationKind::Frame));
    assert!(recon.coverage_unknown);
    assert_eq!(opened.indexing.state, "structure_and_recon");
    assert_eq!(count_jobs(&db), 1);
    drop(core);
    let _ = fs::remove_dir_all(&dir);

    // (2) Analyzer fails: the background job still finishes with truthful partial/failed state, never a fabricated transcript.
    let dir = temp_dir("auto-failing");
    let db = dir.join("media.sqlite");
    let source = test_video_source(&dir);
    let calls = Arc::new(AtomicU64::new(0));
    let core = core_with_auto_recon(&db, Some(Arc::new(FailingSpeech { calls: calls.clone() })), true, true, 30_000);
    let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "auto-failing-open")).unwrap();
    let recon = opened.reconnaissance.as_ref().expect("automatic recon reports the failed analyzer");
    assert_eq!(recon.status, MediaReconStatus::Partial);
    assert_eq!(recon.reason, Some(MediaReconReason::AnalysisFailed));
    assert!(recon.observations.iter().any(|o| o.kind == MediaReconObservationKind::Frame));
    assert!(recon.observations.iter().all(|o| o.kind != MediaReconObservationKind::Transcript));
    assert!(recon.coverage_unknown);
    assert_eq!(calls.load(Ordering::SeqCst), 1, "the failing analyzer is not retried automatically");
    let serialized = serde_json::to_string(&opened).unwrap();
    assert!(!serialized.contains("test speech analyzer failed"), "errors stay content-free");
    assert!(!serialized.contains(source.to_string_lossy().as_ref()), "results never echo the source path");
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn explicit_open_recon_wait_is_also_bounded_by_recon_wait_ms_and_overview_finishes_the_same_job() {
    let dir = temp_dir("explicit-bounded");
    let db = dir.join("media.sqlite");
    let source = test_video_source(&dir);
    let speech = Arc::new(BlockingSpeech::new());
    let core = Arc::new(core_with_auto_recon(&db, Some(speech.clone()), true, true, 80));
    let started = Instant::now();
    let opened = core.open_media(open_request(&source, Some(true)), ctx_for(Some(&source), "explicit-block-open")).unwrap();
    let elapsed = started.elapsed();
    assert!(elapsed >= Duration::from_millis(50), "explicit open waits for its bounded recon window: {elapsed:?}");
    assert!(elapsed < Duration::from_secs(5), "explicit open must return at reconWaitMs instead of waiting for the blocked analyzer: {elapsed:?}");
    let running = opened.reconnaissance.clone().expect("timed-out explicit open returns running reconnaissance");
    assert_eq!(running.status, MediaReconStatus::Running);
    let job_id = opened.recon_job_id.clone().expect("running explicit open returns a job id");
    assert_eq!(running.job_id.as_deref(), Some(job_id.as_str()));
    assert_eq!(opened.indexing.state, "recon_pending");
    assert!(running.observations.is_empty());
    assert!(running.coverage_unknown);
    assert!(opened.notice.contains("still running"));
    assert!(speech.wait_entered(Duration::from_secs(5)), "the background ASR job is still running");
    assert_eq!(count_jobs(&db), 1);
    let media_id = opened.media_id.clone();

    // The blocked explicit recon can be finished by the default overview (same job, no duplicate).
    let waiting = core.overview(overview(&media_id, None), ctx_for(None, "explicit-block-overview")).unwrap();
    assert_eq!(waiting.recon_job_id.as_deref(), Some(job_id.as_str()));
    assert_eq!(waiting.reconnaissance.as_ref().unwrap().status, MediaReconStatus::Running);
    assert_eq!(count_jobs(&db), 1);
    speech.force_release();
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut finished: Option<MediaReconnaissance> = None;
    let mut poll = 0u32;
    while Instant::now() < deadline {
        poll += 1;
        let result = core.overview(overview(&media_id, None), ctx_for(None, &format!("explicit-block-final-{poll}"))).unwrap();
        let recon = result.reconnaissance.expect("overview returns reconnaissance for the explicit job");
        if recon.status != MediaReconStatus::Running {
            assert_eq!(result.recon_job_id.as_deref(), Some(job_id.as_str()));
            assert_eq!(recon.job_id.as_deref(), Some(job_id.as_str()));
            finished = Some(recon);
            break;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
    let done = finished.expect("the explicit background job completes after release");
    assert_eq!(done.status, MediaReconStatus::Complete, "reason={:?}", done.reason);
    assert!(done.observations.iter().any(|o| o.kind == MediaReconObservationKind::Transcript));
    assert!(done.observations.iter().any(|o| o.kind == MediaReconObservationKind::Frame));
    assert_eq!(count_jobs(&db), 1);
    assert_eq!(speech.calls.load(Ordering::SeqCst), 3);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// #60 public-behavior tests: a dedicated recon queue (global concurrency 1),
// persistent turn/session quota ledger, deferred_budget, idempotent reuse,
// raw-artifact-only cross-session reuse, cancellation while queued, and
// interactive speech independence.
// ---------------------------------------------------------------------------

fn queue_core(
    db: &Path,
    speech: Option<Arc<dyn SpeechTranscriber>>,
    budget: ReconBudget,
    automatic: bool,
    wait_ms: u64,
) -> MediaCore {
    let mut config = MediaCoreConfig::new(db);
    config.speech = speech;
    config.vram_probe = Some(Arc::new(FixedVramProbe(Some(4 * GIB))));
    config.recon_budget = budget;
    config.recon_enabled = automatic;
    config.recon_gate_passed = automatic;
    config.recon_wait_ms = wait_ms;
    MediaCore::open_with_config(config).expect("open media core with queue quota test configuration")
}

fn identity_ctx(principal: &str, session: &str, turn: &str, host_path: Option<&Path>, request_id: &str) -> MediaCallCtx {
    let mut ctx = ctx_for(host_path, request_id);
    ctx.call.actor.principal.id = principal.to_string();
    ctx.call.actor.scopes = vec![ScopeRef { kind: ScopeKind::Session, id: session.to_string() }];
    ctx.turn_id = turn.to_string();
    ctx.lineage = None;
    ctx
}

fn tone_wav(dir: &Path, name: &str, frequency: u32) -> PathBuf {
    let source = dir.join(name);
    let input = format!("sine=frequency={frequency}:sample_rate=8000:duration=2");
    ffmpeg_to(&source, &["-f", "lavfi", "-i", &input, "-c:a", "pcm_s16le"]);
    source
}

fn wait_job_terminal(db: &Path, job_id: &str) -> String {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let conn = Connection::open(db).unwrap();
        let status: String = conn.query_row("SELECT status FROM media_recon_jobs WHERE job_id=?1", [job_id], |row| row.get(0)).unwrap();
        if !matches!(status.as_str(), "queued" | "running") { return status; }
        assert!(Instant::now() < deadline, "job {job_id} did not reach a terminal status");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn ledger_totals(db: &Path, scope_kind: &str) -> (i64, i64, i64, i64) {
    let conn = Connection::open(db).unwrap();
    conn.query_row(
        "SELECT COALESCE(SUM(audio_ms),0), COALESCE(SUM(frames),0), COALESCE(SUM(speech_calls),0), COALESCE(SUM(jobs),0) FROM media_recon_ledger WHERE scope_kind=?1",
        [scope_kind],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    ).unwrap()
}

/// A deterministic speech adapter that blocks only reconnaissance calls. Interactive
/// `media_inspect` speech runs through the same adapter without entering the recon slot.
struct SlotProbeSpeech {
    release: (Mutex<bool>, Condvar),
    entered: (Mutex<bool>, Condvar),
    recon_calls: AtomicU64,
    interactive_calls: AtomicU64,
    active_recon: AtomicU64,
    max_active_recon: AtomicU64,
}

impl SlotProbeSpeech {
    fn new() -> Self {
        Self {
            release: (Mutex::new(false), Condvar::new()),
            entered: (Mutex::new(false), Condvar::new()),
            recon_calls: AtomicU64::new(0),
            interactive_calls: AtomicU64::new(0),
            active_recon: AtomicU64::new(0),
            max_active_recon: AtomicU64::new(0),
        }
    }
    fn wait_entered(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut flag = self.entered.0.lock().unwrap();
        while !*flag {
            let Some(left) = deadline.checked_duration_since(Instant::now()) else { return false; };
            let (guard, _) = self.entered.1.wait_timeout(flag, left).unwrap();
            flag = guard;
        }
        true
    }
    fn force_release(&self) {
        *self.release.0.lock().unwrap() = true;
        self.release.1.notify_all();
    }
}

impl SpeechTranscriber for SlotProbeSpeech {
    fn identity(&self) -> SpeechAnalyzerIdentity {
        SpeechAnalyzerIdentity { analyzer_id: "slot-probe-asr".into(), analyzer_version: "1".into(), model: Some("slot-fixture".into()), language: Some("en".into()) }
    }
    fn transcribe(&self, _path: &Path, _stream_index: u32, range: TimeRange, ctx: &MediaCallCtx) -> MediaResult<TranscriptResult> {
        if ctx.call.request_id.starts_with("recon_") {
            let active = self.active_recon.fetch_add(1, Ordering::SeqCst) + 1;
            self.max_active_recon.fetch_max(active, Ordering::SeqCst);
            self.recon_calls.fetch_add(1, Ordering::SeqCst);
            *self.entered.0.lock().unwrap() = true;
            self.entered.1.notify_all();
            let deadline = Instant::now() + Duration::from_secs(15);
            loop {
                if ctx.call.is_cancelled() {
                    self.active_recon.fetch_sub(1, Ordering::SeqCst);
                    return Err(MediaError::new(DomainErrorCode::MediaCancelled, "slot probe cancelled"));
                }
                let released = self.release.0.lock().unwrap();
                if *released || Instant::now() >= deadline { break; }
                let _ = self.release.1.wait_timeout(released, Duration::from_millis(10)).unwrap();
            }
            self.active_recon.fetch_sub(1, Ordering::SeqCst);
        } else {
            self.interactive_calls.fetch_add(1, Ordering::SeqCst);
        }
        let start = range.start_ms.max(0) as u64;
        let end = range.end_ms.max(0) as u64;
        let mid = start + end.saturating_sub(start) / 2;
        Ok(TranscriptResult {
            language: Some("en".into()),
            segments: vec![
                TranscriptSegment { start_ms: start, end_ms: mid.max(start + 1), text: "Slot probe first bounded transcript.".into() },
                TranscriptSegment { start_ms: mid.max(start + 1), end_ms: end.max(mid + 2), text: "Slot probe second bounded transcript.".into() },
            ],
        })
    }
}

#[test]
fn default_quota_policy_is_versioned_and_the_ledger_settles_to_actual_usage() {
    let defaults = ReconBudget::default();
    assert_eq!(defaults.max_media_per_turn, 3);
    assert_eq!(defaults.max_audio_ms_per_turn, 60_000);
    assert_eq!(defaults.max_frames_per_turn, 8);
    assert_eq!(defaults.max_audio_ms_per_session, 180_000);
    assert_eq!(defaults.max_frames_per_session, 24);
    assert_eq!(defaults.max_speech_calls_per_session, 20);
    assert_eq!(defaults.max_jobs_per_session, 10);
    assert_eq!(defaults.max_retries, 0);

    let dir = temp_dir("quota-default");
    let db = dir.join("media.sqlite");
    let source = test_video_source(&dir);
    let (speech, calls, _ranges) = WorkingSpeech::new();
    let core = queue_core(&db, Some(Arc::new(speech)), defaults, true, 30_000);
    let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "quota-default-open")).unwrap();
    let recon = opened.reconnaissance.expect("default automatic recon");
    assert_eq!(recon.status, MediaReconStatus::Complete, "reason={:?}", recon.reason);
    let quota = recon.limits.quota.expect("quota policy is reported with the limits");
    assert_eq!((quota.turn.media, quota.turn.audio_ms, quota.turn.frames), (3, 60_000, 8));
    assert_eq!((quota.session.audio_ms, quota.session.frames, quota.session.speech_calls, quota.session.jobs), (180_000, 24, 20, 10));
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    drop(core);
    // Audio and frame work settle to actual usage; jobs and media stay charged per accepted job.
    assert_eq!(ledger_totals(&db, "turn"), (opened.duration_ms as i64, 4, 3, 1));
    assert_eq!(ledger_totals(&db, "session"), (opened.duration_ms as i64, 4, 3, 1));
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn multi_attachment_turn_recon_runs_the_first_three_and_defers_the_fourth_with_continue_notice_and_per_media_evidence() {
    let dir = temp_dir("multi-attachment");
    let db = dir.join("media.sqlite");
    let (speech, calls, _ranges) = WorkingSpeech::new();
    let core = queue_core(&db, Some(Arc::new(speech)), ReconBudget::default(), true, 30_000);
    let mut jobs = Vec::new();
    let mut evidence_by_job = Vec::new();
    let mut deferred_media = None;
    for index in 0..4u32 {
        if index == 3 {
            let dir2 = temp_dir("multi-attachment-fourth");
            let source3 = tone_wav(&dir2, "fourth.wav", 777);
            let opened = core.open_media(open_request(&source3, None), ctx_for(Some(&source3), "multi-open-3")).unwrap();
            let recon = opened.reconnaissance.expect("fourth automatic recon result is explicit deferred_budget");
            assert_eq!(recon.status, MediaReconStatus::DeferredBudget);
            assert_eq!(recon.reason, Some(MediaReconReason::TurnQuota));
            assert!(recon.coverage_unknown);
            assert!(recon.observations.is_empty(), "a deferred attachment is never silently analyzed");
            assert!(recon.sampled.audio_windows.is_empty() && recon.sampled.frame_times_ms.is_empty());
            assert_eq!(opened.indexing.state, "structure_only");
            assert_eq!(recon.deferred_media_ids, Some(vec![opened.media_id.clone()]));
            let notice = recon.notice.value.to_ascii_lowercase();
            assert!(notice.contains("deferred") && notice.contains("quota") && notice.contains("continue"), "notice gives a truthful quota and continuation option: {}", recon.notice.value);
            assert_eq!(recon.notice.provenance, MediaReconProvenance::System);
            assert_eq!(opened.recon_job_id.as_deref(), recon.job_id.as_deref());
            let conn = Connection::open(&db).unwrap();
            let (status, reason, attempts): (String, Option<String>, i64) = conn.query_row(
                "SELECT status, reason, attempts FROM media_recon_jobs WHERE job_id=?1", [recon.job_id.as_deref().unwrap()],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            ).unwrap();
            assert_eq!((status.as_str(), reason.as_deref(), attempts), ("deferred_budget", Some("turn_quota"), 0));
            assert_eq!(scalar(&conn, "SELECT count(*) FROM media_recon_observations WHERE job_id=?1", recon.job_id.as_deref().unwrap()), 0);
            assert_eq!(scalar(&conn, "SELECT count(*) FROM sampling_plans WHERE media_id=?1 AND policy='recon'", &opened.media_id), 0);
            assert_eq!(scalar(&conn, "SELECT count(*) FROM media_evidence WHERE media_id=?1 AND modality='speech'", &opened.media_id), 0);
            deferred_media = Some(opened.media_id.clone());
            jobs.push(opened.recon_job_id.clone().unwrap());
            evidence_by_job.push(Vec::<String>::new());
            let _ = fs::remove_dir_all(&dir2);
            break;
        }
        let source = tone_wav(&dir, &format!("tone-{index}.wav"), 350 + index * 110);
        let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), &format!("multi-open-{index}"))).unwrap();
        let recon = opened.reconnaissance.expect("first three automatic recon results");
        assert_ne!(recon.status, MediaReconStatus::DeferredBudget, "attachment {} should have an admitted recon", index);
        assert_eq!(recon.reason, Some(MediaReconReason::NoVideo));
        assert!(recon.coverage_unknown);
        assert!(!recon.observations.is_empty());
        let job_id = opened.recon_job_id.clone().unwrap();
        let conn = Connection::open(&db).unwrap();
        let mut ids = Vec::new();
        for observation in &recon.observations {
            assert_eq!(observation.kind, MediaReconObservationKind::Transcript);
            for evidence_id in &observation.evidence_ids {
                let belongs: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE evidence_id=?1 AND media_id=?2", params![evidence_id, opened.media_id], |row| row.get(0)).unwrap();
                assert_eq!(belongs, 1, "every observation evidence id must belong to exactly its own media");
                ids.push(evidence_id.clone());
            }
        }
        let belongs_to_job: i64 = conn.query_row("SELECT count(*) FROM media_recon_observations WHERE job_id=?1 AND media_id=?2", params![job_id, opened.media_id], |row| row.get(0)).unwrap();
        assert_eq!(belongs_to_job as usize, recon.observations.len());
        assert_eq!(scalar(&conn, "SELECT count(*) FROM media_recon_snapshots WHERE job_id=?1", &job_id), 1);
        jobs.push(job_id);
        evidence_by_job.push(ids);
    }
    assert_eq!(jobs.len(), 4);
    assert_eq!(deferred_media.is_some(), true);
    for left in 0..3 {
        for right in (left + 1)..3 {
            assert_ne!(jobs[left], jobs[right], "each accepted attachment has its own durable job");
            assert!(evidence_by_job[left].iter().all(|id| !evidence_by_job[right].contains(id)), "evidence is never cross-attributed between attachments");
        }
    }
    assert_eq!(count_jobs(&db), 4, "three accepted jobs plus one terminal deferred row (for idempotency)");
    assert_eq!(calls.load(Ordering::SeqCst), 9, "three admitted jobs run three speech windows each; the deferred fourth makes no call");
    let conn = Connection::open(&db).unwrap();
    assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_jobs WHERE status='deferred_budget'", [], |row| row.get::<_, i64>(0)).unwrap(), 1);
    assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_ledger WHERE scope_kind='turn'", [], |row| row.get::<_, i64>(0)).unwrap(), 3);
    drop(conn);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn tightened_turn_and_session_quotas_return_terminal_deferred_budget_without_analysis() {
    for (tag, mode, expected_reason) in [
        ("turn-audio", "turn-audio", MediaReconReason::TurnQuota),
        ("turn-frames", "turn-frames", MediaReconReason::TurnQuota),
        ("session-audio", "session-audio", MediaReconReason::SessionQuota),
        ("session-frames", "session-frames", MediaReconReason::SessionQuota),
        ("session-speech-calls", "session-speech-calls", MediaReconReason::SessionQuota),
    ] {
        let dir = temp_dir(tag);
        let db = dir.join("media.sqlite");
        let source = match mode {
            "turn-audio" | "session-audio" | "session-speech-calls" => tone_wav(&dir, "tone.wav", 440),
            _ => test_video_source(&dir),
        };
        let mut budget = ReconBudget::default();
        match mode {
            "turn-audio" => budget.max_audio_ms_per_turn = 1_000,
            "turn-frames" => budget.max_frames_per_turn = 1,
            "session-audio" => budget.max_audio_ms_per_session = 1_000,
            "session-frames" => budget.max_frames_per_session = 1,
            "session-speech-calls" => budget.max_speech_calls_per_session = 2,
            _ => unreachable!(),
        }
        let (speech, calls, _ranges) = WorkingSpeech::new();
        let core = queue_core(&db, Some(Arc::new(speech)), budget, true, 30_000);
        let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), &format!("{tag}-open"))).unwrap();
        let recon = opened.reconnaissance.expect("quota admission answers with a reconnaissance");
        assert_eq!(recon.status, MediaReconStatus::DeferredBudget, "{tag}: {:?}", recon.reason);
        assert_eq!(recon.reason, Some(expected_reason), "{tag}");
        assert!(recon.coverage_unknown, "{tag}: nothing is covered");
        assert!(recon.observations.is_empty(), "{tag}");
        assert!(recon.sampled.audio_windows.is_empty() && recon.sampled.frame_times_ms.is_empty(), "{tag}");
        assert_eq!(recon.deferred_media_ids, Some(vec![opened.media_id.clone()]), "{tag}");
        assert_eq!(recon.notice.provenance, MediaReconProvenance::System);
        assert!(recon.notice.value.to_ascii_lowercase().contains("deferred"), "{tag}: {}", recon.notice.value);
        assert_eq!(calls.load(Ordering::SeqCst), 0, "{tag}: no analyzer may run for a quota-deferred job");
        let job_id = opened.recon_job_id.clone().expect("deferred result carries its durable job id");
        assert_eq!(recon.job_id.as_deref(), Some(job_id.as_str()));
        let conn = Connection::open(&db).unwrap();
        let (status, reason, attempts): (String, Option<String>, i64) = conn.query_row(
            "SELECT status, reason, attempts FROM media_recon_jobs WHERE job_id=?1", [&job_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).unwrap();
        assert_eq!((status.as_str(), attempts), ("deferred_budget", 0), "{tag}");
        assert_eq!(reason.as_deref(), Some(match expected_reason { MediaReconReason::TurnQuota => "turn_quota", _ => "session_quota" }), "{tag}");
        assert_eq!(scalar(&conn, "SELECT count(*) FROM media_recon_observations WHERE job_id=?1", &job_id), 0, "{tag}");
        assert_eq!(scalar(&conn, "SELECT count(*) FROM sampling_plans WHERE media_id=?1 AND policy='recon'", &opened.media_id), 0, "{tag}");
        assert_eq!(scalar(&conn, "SELECT count(*) FROM media_evidence WHERE media_id=?1 AND modality IN ('speech','visual')", &opened.media_id), 0, "{tag}");
        let ledger_rows: i64 = conn.query_row("SELECT count(*) FROM media_recon_ledger", [], |row| row.get(0)).unwrap();
        assert_eq!(ledger_rows, 0, "{tag}: a deferred admission must not charge the ledger");
        drop(conn);
        // A later open/overview must reuse the same terminal deferred result and never retry silently.
        let repeated = core.overview(overview(&opened.media_id, Some(true)), ctx_for(None, &format!("{tag}-repeat"))).unwrap();
        let recon = repeated.reconnaissance.unwrap();
        assert_eq!(repeated.recon_job_id.as_deref(), Some(job_id.as_str()), "{tag}");
        assert!(recon.reused, "{tag}");
        assert_eq!(recon.status, MediaReconStatus::DeferredBudget, "{tag}");
        assert_eq!(calls.load(Ordering::SeqCst), 0, "{tag}");
        assert_eq!(count_jobs(&db), 1, "{tag}");
        drop(core);
        let _ = fs::remove_dir_all(&dir);
    }
}

#[test]
fn session_jobs_quota_survives_worker_restart_and_a_new_session_cannot_bypass_it() {
    let dir = temp_dir("session-jobs");
    let db = dir.join("media.sqlite");
    let source = test_video_source(&dir);
    let budget = ReconBudget { max_jobs_per_session: 1, ..ReconBudget::default() };
    {
        let (speech, calls, _ranges) = WorkingSpeech::new();
        let core = queue_core(&db, Some(Arc::new(speech)), budget.clone(), true, 30_000);
        let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "jobs-first-open")).unwrap();
        assert_eq!(opened.reconnaissance.expect("first job").status, MediaReconStatus::Complete);
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        assert_eq!(ledger_totals(&db, "session"), (opened.duration_ms as i64, 4, 3, 1));
    }
    // Reopen the same worker store: completed jobs keep their ledger, counters are not reset.
    let second = dir.join("other-tone.wav");
    let input = "sine=frequency=660:sample_rate=8000:duration=2";
    ffmpeg_to(&second, &["-f", "lavfi", "-i", input, "-c:a", "pcm_s16le"]);
    let (speech, calls, _ranges) = WorkingSpeech::new();
    let core = queue_core(&db, Some(Arc::new(speech)), budget, true, 30_000);
    let other_ctx = identity_ctx("owner", "session-2", "turn-2", Some(&second), "jobs-second-open");
    let opened = core.open_media(open_request(&second, None), other_ctx).unwrap();
    let recon = opened.reconnaissance.expect("session quota result");
    assert_eq!(recon.status, MediaReconStatus::DeferredBudget);
    assert_eq!(recon.reason, Some(MediaReconReason::SessionQuota));
    assert!(recon.coverage_unknown && recon.observations.is_empty());
    assert_eq!(calls.load(Ordering::SeqCst), 0, "the second session cannot bypass the persistent session ledger");
    let job_id = opened.recon_job_id.unwrap();
    let conn = Connection::open(&db).unwrap();
    let (status, attempts): (String, i64) = conn.query_row("SELECT status, attempts FROM media_recon_jobs WHERE job_id=?1", [&job_id], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
    assert_eq!((status.as_str(), attempts), ("deferred_budget", 0));
    let owners: Vec<(String, String)> = conn.prepare("SELECT owner_session_id, status FROM media_recon_jobs ORDER BY created_at, job_id").unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?))).unwrap().filter_map(std::result::Result::ok).collect();
    assert_eq!(owners.len(), 2);
    assert!(owners.iter().any(|(session, status)| session == "session-1" && status == "complete"));
    assert!(owners.iter().any(|(session, status)| session == "session-2" && status == "deferred_budget"));
    assert_eq!(ledger_totals(&db, "session").3, 1, "a deferred admission does not consume another job");
    drop(conn);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn repeated_open_overview_is_idempotent_and_does_not_charge_quota_twice() {
    let dir = temp_dir("quota-idempotent");
    let db = dir.join("media.sqlite");
    let source = test_video_source(&dir);
    let budget = ReconBudget { max_media_per_turn: 1, max_jobs_per_session: 1, ..ReconBudget::default() };
    let (speech, calls, _ranges) = WorkingSpeech::new();
    let core = queue_core(&db, Some(Arc::new(speech)), budget, true, 30_000);
    let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "idem-open-1")).unwrap();
    let first = opened.reconnaissance.expect("first automatic recon");
    assert_eq!(first.status, MediaReconStatus::Complete);
    let job_id = opened.recon_job_id.clone().unwrap();
    let observations = first.observations.len();
    let reopened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "idem-open-2")).unwrap();
    let second = reopened.reconnaissance.expect("repeat returns the same recon");
    assert_eq!(reopened.recon_job_id.as_deref(), Some(job_id.as_str()));
    assert_eq!(second.status, MediaReconStatus::Complete);
    assert!(second.reused);
    let over = core.overview(overview(&opened.media_id, None), ctx_for(None, "idem-overview")).unwrap();
    let third = over.reconnaissance.expect("overview returns the same recon");
    assert_eq!(over.recon_job_id.as_deref(), Some(job_id.as_str()));
    assert_eq!(third.status, MediaReconStatus::Complete);
    assert!(third.reused);
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    assert_eq!(count_jobs(&db), 1);
    let conn = Connection::open(&db).unwrap();
    assert_eq!(scalar(&conn, "SELECT count(*) FROM media_recon_observations WHERE job_id=?1", &job_id) as usize, observations);
    assert_eq!(scalar(&conn, "SELECT count(*) FROM media_recon_snapshots WHERE job_id=?1", &job_id), 1);
    drop(conn);
    assert_eq!(ledger_totals(&db, "turn"), (opened.duration_ms as i64, 4, 3, 1));
    assert_eq!(ledger_totals(&db, "session"), (opened.duration_ms as i64, 4, 3, 1));
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn failed_automatic_recon_is_attempted_once_and_never_requeued() {
    let dir = temp_dir("quota-no-retry");
    let db = dir.join("media.sqlite");
    let source = test_video_source(&dir);
    let calls = Arc::new(AtomicU64::new(0));
    let core = queue_core(&db, Some(Arc::new(FailingSpeech { calls: calls.clone() })), ReconBudget::default(), true, 30_000);
    let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "no-retry-open")).unwrap();
    let recon = opened.reconnaissance.expect("failing analyzer still returns a structured result");
    assert_eq!(recon.status, MediaReconStatus::Partial);
    assert_eq!(recon.reason, Some(MediaReconReason::AnalysisFailed));
    let job_id = opened.recon_job_id.clone().unwrap();
    std::thread::sleep(Duration::from_millis(120));
    assert_eq!(calls.load(Ordering::SeqCst), 1, "the queue must never auto-retry a failed analyzer");
    let conn = Connection::open(&db).unwrap();
    let (status, attempts): (String, i64) = conn.query_row("SELECT status, attempts FROM media_recon_jobs WHERE job_id=?1", [&job_id], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
    assert_eq!((status.as_str(), attempts), ("partial", 1));
    assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_jobs WHERE status IN ('queued','running')", [], |row| row.get::<_, i64>(0)).unwrap(), 0);
    drop(conn);
    let again = core.overview(overview(&opened.media_id, None), ctx_for(None, "no-retry-overview")).unwrap();
    assert_eq!(again.recon_job_id.as_deref(), Some(job_id.as_str()));
    assert!(again.reconnaissance.unwrap().reused);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(count_jobs(&db), 1);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn two_owner_sessions_share_only_raw_artifacts_and_never_jobs_observations_or_grants() {
    let dir = temp_dir("quota-cross-session");
    let db = dir.join("media.sqlite");
    let source = test_video_source(&dir);
    let (speech, calls, _ranges) = WorkingSpeech::new();
    let core = queue_core(&db, Some(Arc::new(speech)), ReconBudget::default(), false, 30_000);
    let opened = core.open_media(open_request(&source, Some(true)), ctx_for(Some(&source), "cross-session-one-open")).unwrap();
    let media_id = opened.media_id.clone();
    let first = opened.reconnaissance.expect("session one explicit recon");
    assert_eq!(first.status, MediaReconStatus::Complete);
    let job_one = opened.recon_job_id.clone().unwrap();
    let observations_one: Vec<String> = first.observations.iter().map(|o| o.observation_id.clone()).collect();
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    let conn = Connection::open(&db).unwrap();
    let evidence_before = scalar(&conn, "SELECT count(*) FROM media_evidence WHERE media_id=?1", &media_id);
    let observations_before = scalar(&conn, "SELECT count(*) FROM media_recon_observations WHERE job_id=?1", &job_one) as usize;
    assert_eq!(observations_before, observations_one.len());
    let snapshot_one = core.recon().snapshot(ReconSnapshotRequest { media_id: media_id.clone(), range: None }, &ctx_for(None, "cross-snapshot-one")).unwrap().snapshot.snapshot_id;
    drop(conn);

    let second_turn = identity_ctx("owner", "session-2", "turn-2", None, "cross-session-two-denied");
    let denied = core.overview(overview(&media_id, Some(true)), second_turn).unwrap_err();
    assert_eq!(denied.code, DomainErrorCode::MediaSourceUnauthorized);
    let denied_snapshot = core.recon().snapshot(ReconSnapshotRequest { media_id: media_id.clone(), range: None }, &identity_ctx("owner", "session-2", "turn-2", None, "cross-snapshot-denied")).unwrap_err();
    assert_eq!(denied_snapshot.code, DomainErrorCode::MediaSourceUnauthorized);
    let denied_cancel = core.recon().cancel(ReconCancelRequest { media_id: media_id.clone(), job_id: Some(job_one.clone()), reason: None }, &identity_ctx("owner", "session-2", "turn-2", None, "cross-cancel-denied")).unwrap_err();
    assert_eq!(denied_cancel.code, DomainErrorCode::MediaSourceUnauthorized);
    assert_eq!(count_jobs(&db), 1, "denied reads/grants create no job");
    assert_eq!(calls.load(Ordering::SeqCst), 3);

    // Session two independently provides the source, receives its own grant, and only then
    // triggers its own owner-scoped job. Raw speech/frame caches are reused without new ASR.
    let grant_ctx = identity_ctx("owner", "session-2", "turn-2", Some(&source), "cross-session-two-open");
    let reopened = core.open_media(open_request(&source, Some(false)), grant_ctx).unwrap();
    assert_eq!(reopened.media_id, media_id);
    assert!(reopened.deduplicated);
    assert!(reopened.reconnaissance.is_none());
    let second = core.overview(overview(&media_id, Some(true)), identity_ctx("owner", "session-2", "turn-2", None, "cross-session-two-recon")).unwrap();
    let second_recon = second.reconnaissance.expect("session two own recon");
    assert_eq!(second_recon.status, MediaReconStatus::Complete);
    let job_two = second.recon_job_id.expect("session two has its own durable job");
    assert_ne!(job_one, job_two);
    assert!(second_recon.reused, "raw artifacts are reused after the second grant");
    assert_eq!(calls.load(Ordering::SeqCst), 3, "cross-session raw cache reuse never calls ASR again");
    assert!(!second_recon.observations.is_empty());
    assert!(second_recon.observations.iter().all(|o| !observations_one.contains(&o.observation_id)), "observation rows are fresh and owner-scoped");
    let conn = Connection::open(&db).unwrap();
    assert_eq!(scalar(&conn, "SELECT count(*) FROM media_evidence WHERE media_id=?1", &media_id), evidence_before, "only raw evidence/frame artifacts were reused; no new raw evidence was needed");
    assert_eq!(scalar(&conn, "SELECT count(*) FROM media_recon_observations WHERE job_id=?1", &job_one) as usize, observations_one.len(), "the first owner's observations are unchanged");
    assert_eq!(scalar(&conn, "SELECT count(*) FROM media_recon_observations WHERE job_id=?1", &job_two) as usize, second_recon.observations.len());
    assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_observations WHERE job_id=?1 AND media_id<>?2", params![job_one, media_id], |row| row.get::<_, i64>(0)).unwrap(), 0);
    assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_observations WHERE job_id=?1 AND media_id<>?2", params![job_two, media_id], |row| row.get::<_, i64>(0)).unwrap(), 0);
    let owners: Vec<(String, String)> = conn.prepare("SELECT job_id, owner_session_id FROM media_recon_jobs ORDER BY job_id").unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?))).unwrap().filter_map(std::result::Result::ok).collect();
    assert!(owners.contains(&(job_one.clone(), "session-1".into())));
    assert!(owners.contains(&(job_two.clone(), "session-2".into())));
    drop(conn);
    let snapshot_two = core.recon().snapshot(ReconSnapshotRequest { media_id: media_id.clone(), range: None }, &identity_ctx("owner", "session-2", "turn-2", None, "cross-snapshot-two")).unwrap();
    assert_ne!(snapshot_two.snapshot.snapshot_id, snapshot_one);
    assert_eq!(snapshot_two.reconnaissance.unwrap().job_id.as_deref(), Some(job_two.as_str()));
    let snapshot_one_again = core.recon().snapshot(ReconSnapshotRequest { media_id, range: None }, &ctx_for(None, "cross-snapshot-one-again")).unwrap();
    assert_eq!(snapshot_one_again.snapshot.snapshot_id, snapshot_one);
    assert_eq!(snapshot_one_again.reconnaissance.unwrap().job_id.as_deref(), Some(job_one.as_str()));
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn recon_queue_is_global_concurrency_one_while_explicit_inspect_speech_is_not_blocked_or_charged() {
    let dir = temp_dir("quota-queue-serial");
    let db = dir.join("media.sqlite");
    let first_source = test_video_source(&dir);
    let second_source = tone_wav(&dir, "second.wav", 520);
    let speech = Arc::new(SlotProbeSpeech::new());
    let core = Arc::new(queue_core(&db, Some(speech.clone()), ReconBudget::default(), true, 10));
    let started = Instant::now();
    let first = core.open_media(open_request(&first_source, None), ctx_for(Some(&first_source), "queue-open-one")).unwrap();
    assert!(started.elapsed() < Duration::from_secs(5));
    assert_eq!(first.reconnaissance.as_ref().unwrap().status, MediaReconStatus::Running);
    let job_one = first.recon_job_id.clone().unwrap();
    assert!(speech.wait_entered(Duration::from_secs(5)), "job one is actually running in the dedicated recon slot");
    let second = core.open_media(open_request(&second_source, None), ctx_for(Some(&second_source), "queue-open-two")).unwrap();
    let second_recon = second.reconnaissance.clone().unwrap();
    assert_eq!(second_recon.status, MediaReconStatus::Running, "a queued job is projected as running to the model");
    assert!(second_recon.coverage_unknown && second_recon.observations.is_empty());
    let job_two = second.recon_job_id.clone().unwrap();
    assert_ne!(job_one, job_two);
    let conn = Connection::open(&db).unwrap();
    let status = |job: &str| -> String { conn.query_row("SELECT status FROM media_recon_jobs WHERE job_id=?1", [job], |row| row.get(0)).unwrap() };
    assert_eq!(status(&job_one), "running");
    assert_eq!(status(&job_two), "queued", "the second job is durably queued, not running concurrently");
    assert_eq!(speech.recon_calls.load(Ordering::SeqCst), 1, "only one recon job may call speech");
    std::thread::sleep(Duration::from_millis(80));
    assert_eq!(speech.recon_calls.load(Ordering::SeqCst), 1, "the queued job stays blocked behind the one recon slot");

    // Explicit user speech inspect is a separate interactive slot/budget: it must finish while
    // the recon job is still blocked in its own analyzer call.
    let inspect = core.inspect(MediaInspectRequest {
        media_id: first.media_id.clone(),
        range: Some(TimeRange { start_ms: 0, end_ms: 1000 }),
        modalities: Some(vec![MediaInspectModality::Audio]),
        fps: None, resolution: None, size: None, crop: None, defer_delivery: None,
    }, ctx_for(None, "interactive-inspect-slot")).unwrap();
    assert!(inspect.result.audio.is_some(), "explicit media_inspect speech completed while recon is blocked");
    assert_eq!(speech.interactive_calls.load(Ordering::SeqCst), 1);
    assert_eq!(speech.recon_calls.load(Ordering::SeqCst), 1, "explicit speech did not consume the recon slot or trigger another recon call");
    drop(conn);

    speech.force_release();
    let outcomes = vec![wait_job_terminal(&db, &job_one), wait_job_terminal(&db, &job_two)];
    assert!(outcomes.iter().all(|status| matches!(status.as_str(), "complete" | "partial")), "outcomes={outcomes:?}");
    assert_eq!(speech.max_active_recon.load(Ordering::SeqCst), 1, "global recon concurrency must be exactly one");
    assert_eq!(speech.recon_calls.load(Ordering::SeqCst), 6, "each admitted job runs its own 3 bounded windows, one after the other");
    assert_eq!(speech.interactive_calls.load(Ordering::SeqCst), 1, "interactive inspect was not counted in recon speech calls");
    let conn = Connection::open(&db).unwrap();
    let row_speech_calls: i64 = conn.query_row("SELECT SUM(speech_calls) FROM media_recon_ledger WHERE scope_kind='session'", [], |row| row.get(0)).unwrap();
    assert_eq!(row_speech_calls, 6, "the recon ledger counts only the 6 recon speech calls, never the explicit inspect call");
    drop(conn);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn cancelling_a_queued_recon_job_prevents_its_analysis_releases_its_reservation_and_allows_explicit_continuation() {
    let dir = temp_dir("quota-cancel-queued");
    let db = dir.join("media.sqlite");
    let first_source = test_video_source(&dir);
    let second_source = tone_wav(&dir, "second.wav", 620);
    let speech = Arc::new(SlotProbeSpeech::new());
    let core = Arc::new(queue_core(&db, Some(speech.clone()), ReconBudget::default(), true, 10));
    let first = core.open_media(open_request(&first_source, None), ctx_for(Some(&first_source), "cancel-open-one")).unwrap();
    let job_one = first.recon_job_id.clone().unwrap();
    assert!(speech.wait_entered(Duration::from_secs(5)));
    let second = core.open_media(open_request(&second_source, None), ctx_for(Some(&second_source), "cancel-open-two")).unwrap();
    let job_two = second.recon_job_id.clone().unwrap();
    assert_ne!(job_one, job_two);
    {
        let conn = Connection::open(&db).unwrap();
        let status: String = conn.query_row("SELECT status FROM media_recon_jobs WHERE job_id=?1", [&job_two], |row| row.get(0)).unwrap();
        assert_eq!(status, "queued");
    }
    let cancelled = core.recon().cancel(ReconCancelRequest { media_id: second.media_id.clone(), job_id: Some(job_two.clone()), reason: Some("user cancelled queued recon".into()) }, &ctx_for(None, "cancel-queued-call")).unwrap();
    assert!(cancelled.cancelled);
    assert_eq!(cancelled.job_ids, vec![job_two.clone()]);
    assert_eq!(cancelled.status, ReconCancelStatus::Cancelled);
    {
        let conn = Connection::open(&db).unwrap();
        let (status, cancel_requested, attempts): (String, i64, i64) = conn.query_row("SELECT status, cancel_requested, attempts FROM media_recon_jobs WHERE job_id=?1", [&job_two], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap();
        assert_eq!((status.as_str(), cancel_requested, attempts), ("cancelled", 1, 0), "a queued cancel is terminal without claiming a run attempt");
        assert_eq!(scalar(&conn, "SELECT count(*) FROM media_recon_observations WHERE job_id=?1", &job_two), 0);
        assert_eq!(scalar(&conn, "SELECT count(*) FROM media_recon_snapshots WHERE job_id=?1", &job_two), 0);
    }
    let second_cancel = core.recon().cancel(ReconCancelRequest { media_id: second.media_id.clone(), job_id: Some(job_two.clone()), reason: None }, &ctx_for(None, "cancel-queued-again")).unwrap();
    assert!(!second_cancel.cancelled, "cancel is idempotent for an already-terminal queued job");
    {
        let conn = Connection::open(&db).unwrap();
        let grant_id: Option<String> = conn.query_row("SELECT grant_id FROM media_recon_jobs WHERE job_id=?1", [&job_two], |row| row.get(0)).unwrap();
        let grant_id = grant_id.expect("the queued job received a job-scoped capability");
        let revoked: Option<i64> = conn.query_row("SELECT revoked_at_ms FROM media_access_grants WHERE grant_id=?1", [&grant_id], |row| row.get(0)).unwrap();
        assert!(revoked.is_some(), "cancelling a queued job revokes its attenuated capability even though the scheduler never runs its normal cleanup");
    }

    speech.force_release();
    assert_eq!(wait_job_terminal(&db, &job_one), "complete");
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(speech.recon_calls.load(Ordering::SeqCst), 3, "the cancelled queued job never started its analyzer windows");
    let conn = Connection::open(&db).unwrap();
    assert_eq!(scalar(&conn, "SELECT count(*) FROM media_recon_observations WHERE job_id=?1", &job_two), 0);
    assert_eq!(scalar(&conn, "SELECT count(*) FROM media_evidence WHERE media_id=?1 AND modality='speech'", &second.media_id), 0);
    drop(conn);
    let expected = (first.duration_ms as i64, 4, 3, 2);
    assert_eq!(ledger_totals(&db, "turn"), expected, "a cancelled queued job releases audio/frames/speech reservation but remains an accepted job count");
    assert_eq!(ledger_totals(&db, "session"), expected);

    // Explicit continuation after the turn/queue is free creates a new job (never reuses cancelled)
    // and is subject to the same persistent session ledger.
    let continued = core.overview(overview(&second.media_id, Some(true)), ctx_for(None, "cancel-continue-explicit")).unwrap();
    let job_three = continued.recon_job_id.clone().expect("continued job id");
    let mut recon = continued.reconnaissance.expect("explicit continuation result");
    assert_ne!(job_three, job_two);
    // This core uses a deliberately tiny reconWaitMs so the earlier opens return `running`.
    // A continuation admitted behind the queue may therefore return its bounded `running`
    // projection too; wait for that same job and read its terminal projection rather than
    // assuming it finished inside the 10ms wait.
    if matches!(recon.status, MediaReconStatus::Running | MediaReconStatus::Queued) {
        assert_eq!(wait_job_terminal(&db, &job_three), "partial");
        let finished = core.overview(overview(&second.media_id, Some(true)), ctx_for(None, "cancel-continue-explicit-finish")).unwrap();
        assert_eq!(finished.recon_job_id.as_deref(), Some(job_three.as_str()), "the explicit continuation reuses its own job");
        recon = finished.reconnaissance.expect("explicit continuation result after completion");
    }
    assert_eq!(recon.status, MediaReconStatus::Partial, "reason={:?}", recon.reason);
    assert!(recon.observations.iter().any(|o| o.kind == MediaReconObservationKind::Transcript));
    assert_eq!(wait_job_terminal(&db, &job_three), "partial");
    assert_eq!(speech.recon_calls.load(Ordering::SeqCst), 6, "the explicit continuation runs the audio job once; the cancelled attempt never runs");
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}
