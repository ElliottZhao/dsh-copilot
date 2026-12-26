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
    MediaReconObservationKind, MediaReconProvenance, MediaReconReason, MediaReconSourceStream, MediaReconStatus,
    MediaReconVerification, MediaSourceRequest, ReconCancelRequest, ReconCancelStatus, ReconEnsureRequest, ReconPolicy,
    ReconSnapshotRequest,
};
use dsh_copilot_media_worker::media::{
    ArtifactBytes, HostInferCall, HostInferPort, MediaCore, MediaCoreConfig, MediaError, MediaResult, ReconBudget,
    SpeechAnalyzerIdentity, SpeechTranscriber, TranscriptResult, TranscriptSegment, VramProbe,
};
use rusqlite::Connection;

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
    MediaOpenRequest { recon, source: MediaSourceRequest::LocalPath { locator: source.to_string_lossy().into() } }
}

fn overview(media_id: &str, recon: Option<bool>) -> MediaOverviewRequest {
    MediaOverviewRequest { media_id: media_id.into(), range: None, level: None, limit: None, confirm: None, recon }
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
    assert_eq!(reused.observations.len(), recon.observations.len());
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
    assert_eq!(recon.reason, Some(MediaReconReason::Partial));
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
    assert_eq!(core.schema_version().unwrap(), 10);
    let conn = Connection::open(&db).unwrap();
    assert_eq!(conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0)).unwrap(), 10);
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
