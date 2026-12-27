//! Spec #55 / #64: user preference, host/session opt-out and immediate cancellation of
//! in-flight reconnaissance. These tests drive the real worker domain core with the real
//! ffmpeg frame extractor and deterministic injected `SpeechTranscriber` fakes.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use dsh_copilot_contracts::core::{Actor, CallPurpose, CallCtx, Principal, PrincipalKind, ScopeKind, ScopeRef, TimeRange};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::media::{
    MediaCallCtx, MediaImageCapability, MediaInputGrant, MediaInputKind, MediaOpenRequest, MediaOverviewRequest,
    MediaReconAdminAction, MediaReconAdminRequest, MediaReconReason, MediaReconStatus, MediaReconnaissance, MediaSourceRequest,
};
use dsh_copilot_media_worker::media::{
    MediaCore, MediaCoreConfig, MediaError, MediaResult, SpeechAnalyzerIdentity, SpeechTranscriber, TranscriptResult,
    TranscriptSegment, VramProbe,
};
use rusqlite::{Connection, OptionalExtension};

static NEXT: AtomicU64 = AtomicU64::new(1);

fn temp_dir(tag: &str) -> PathBuf {
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("dsh-media-recon-optout-{tag}-{}-{id}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("temp dir");
    dir
}

fn crate_fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join(name)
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

fn admin_ctx(request_id: &str) -> CallCtx {
    CallCtx {
        actor: Actor {
            principal: Principal { id: "dsh-copilot-media-host".into(), kind: PrincipalKind::Host },
            scopes: Vec::new(),
            is_subagent: false, agent_id: None, cwd: None, roles: vec!["media-admin".into()],
        },
        purpose: CallPurpose::Admin,
        request_id: request_id.into(),
        deadline: None,
        signal: None,
    }
}

fn admin_request(action: MediaReconAdminAction, enabled: Option<bool>) -> MediaReconAdminRequest {
    MediaReconAdminRequest { action, enabled, session_id: None, job_id: None, media_id: None }
}

fn open_request(source: &Path, recon: Option<bool>) -> MediaOpenRequest {
    MediaOpenRequest { recon, recon_opt_out: None, source: MediaSourceRequest::LocalPath { locator: source.to_string_lossy().into() } }
}

fn overview(media_id: &str, recon: Option<bool>) -> MediaOverviewRequest {
    MediaOverviewRequest { media_id: media_id.into(), range: None, level: None, limit: None, confirm: None, recon, recon_opt_out: None }
}

struct FixedVramProbe(pub u64);
impl VramProbe for FixedVramProbe {
    fn free_vram_bytes(&self) -> Option<u64> { Some(self.0) }
}

fn core_with_auto(db: &Path, speech: Option<Arc<dyn SpeechTranscriber>>, preference: bool, gate: bool, wait_ms: u64) -> MediaCore {
    let mut config = MediaCoreConfig::new(db);
    config.speech = speech;
    config.vram_probe = Some(Arc::new(FixedVramProbe(4 * 1024 * 1024 * 1024)));
    config.recon_enabled = preference;
    config.recon_gate_passed = gate;
    config.recon_wait_ms = wait_ms;
    MediaCore::open_with_config(config).expect("open media core with injected recon policy")
}

fn video_source(dir: &Path) -> PathBuf {
    let source = dir.join("tiny.mkv");
    fs::copy(crate_fixture("tiny-2s.mkv"), &source).unwrap();
    source
}

fn count_jobs(db: &Path) -> i64 {
    let conn = Connection::open(db).unwrap();
    conn.query_row("SELECT count(*) FROM media_recon_jobs", [], |row| row.get(0)).unwrap()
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

struct WorkingSpeech {
    calls: Arc<AtomicU64>,
}

impl SpeechTranscriber for WorkingSpeech {
    fn identity(&self) -> SpeechAnalyzerIdentity {
        SpeechAnalyzerIdentity { analyzer_id: "deterministic-test-asr".into(), analyzer_version: "1".into(), model: Some("fixture-asr".into()), language: Some("en".into()) }
    }
    fn transcribe(&self, _path: &Path, _stream_index: u32, range: TimeRange, _ctx: &MediaCallCtx) -> MediaResult<TranscriptResult> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let start = range.start_ms.max(0) as u64;
        let end = range.end_ms.max(0) as u64;
        let span = end.saturating_sub(start);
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

fn wait_job_terminal(db: &Path, job_id: &str) -> (String, i64, Option<String>, Option<String>) {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let conn = Connection::open(db).unwrap();
        let row: Option<(String, i64, Option<String>, Option<String>)> = conn.query_row(
            "SELECT status, cancel_requested, diagnostic_code, reason FROM media_recon_jobs WHERE job_id=?1",
            [job_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        ).optional().unwrap();
        if let Some((status, cancel_requested, diagnostic_code, reason)) = row {
            if !matches!(status.as_str(), "queued" | "running") { return (status, cancel_requested, diagnostic_code, reason); }
        }
        assert!(Instant::now() < deadline, "recon job did not reach a terminal state in time");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn insert_queued_job(db: &Path, job_id: &str, media_id: &str, duration_ms: u64, session_id: &str) {
    let conn = Connection::open(db).unwrap();
    conn.execute(
        "INSERT INTO media_recon_jobs(job_id, media_id, status, range_start_ms, range_end_ms, policy, created_at, updated_at, owner_principal_id, owner_session_id, owner_instance_id, origin) \
         VALUES (?1, ?2, 'queued', 0, ?3, 'default', 't', 't', 'other-owner', ?4, ?5, 'automatic')",
        rusqlite::params![job_id, media_id, duration_ms as i64, session_id, format!("{session_id}:live")],
    ).unwrap();
}

#[test]
fn preference_off_immediately_cancels_inflight_and_queued_recon_and_reenable_starts_a_fresh_job() {
    let dir = temp_dir("pref-off-cancel");
    let db = dir.join("media.sqlite");
    let source = video_source(&dir);
    let speech = Arc::new(BlockingSpeech::new());
    let core = Arc::new(core_with_auto(&db, Some(speech.clone()), true, true, 80));
    let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "pref-off-open")).unwrap();
    let job_id = opened.recon_job_id.clone().expect("automatic job id");
    assert_eq!(opened.reconnaissance.as_ref().map(|recon| recon.status), Some(MediaReconStatus::Running));
    assert!(speech.wait_entered(Duration::from_secs(5)), "background ASR is in flight");
    let media_id = opened.media_id.clone();
    let queued_id = "recon_queued_pref_off".to_string();
    insert_queued_job(&db, &queued_id, &media_id, opened.duration_ms, "other-session");
    let before = core.recon_admin(&admin_request(MediaReconAdminAction::Status, None), &admin_ctx("status-before")).unwrap();
    assert_eq!((before.preference, before.gate_passed, before.effective_enabled), (true, true, true));
    assert_eq!(before.reason, None);
    assert_eq!(before.active_jobs, 2);
    assert_eq!(before.queued_jobs, 1);
    assert!(before.cancelled_job_ids.is_empty());

    let off = core.recon_admin(&admin_request(MediaReconAdminAction::SetPreference, Some(false)), &admin_ctx("pref-off")).unwrap();
    assert!(off.ok);
    assert_eq!((off.preference, off.gate_passed, off.effective_enabled), (false, true, false));
    assert_eq!(off.reason, Some(MediaReconReason::Disabled));
    assert!(off.cancelled_job_ids.contains(&job_id), "in-flight job id is reported: {:?}", off.cancelled_job_ids);
    assert!(off.cancelled_job_ids.contains(&queued_id), "queued job id is reported: {:?}", off.cancelled_job_ids);

    // The blocked analyzer observes the job cancel signal and stops on its own; no force_release is needed.
    let (status, cancel_requested, diagnostic, _reason) = wait_job_terminal(&db, &job_id);
    assert_eq!(status, "unavailable");
    assert_eq!(cancel_requested, 1);
    assert_eq!(diagnostic.as_deref(), Some("MEDIA_CANCELLED"));
    assert_eq!(speech.calls.load(Ordering::SeqCst), 1, "no further ASR window or frame extraction starts after cancellation");
    {
        let conn = Connection::open(&db).unwrap();
        let (queued_status, queued_cancel): (String, i64) = conn.query_row(
            "SELECT status, cancel_requested FROM media_recon_jobs WHERE job_id=?1", [&queued_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).unwrap();
        assert_eq!(queued_status, "cancelled");
        assert_eq!(queued_cancel, 1);
        assert_eq!(conn.query_row("SELECT count(*) FROM media_recon_observations WHERE job_id=?1", [&job_id], |row| row.get::<_, i64>(0)).unwrap(), 0);
    }
    let after_off = core.recon_admin(&admin_request(MediaReconAdminAction::Status, None), &admin_ctx("status-off")).unwrap();
    assert_eq!(after_off.active_jobs, 0);

    // While the preference is off, automatic open/overview must create no job and run no analyzer.
    let skipped = core.overview(overview(&media_id, None), ctx_for(None, "pref-off-overview")).unwrap();
    assert!(skipped.reconnaissance.is_none());
    assert!(skipped.recon_job_id.is_none());
    assert!(skipped.notice.contains("disabled by the user preference"), "notice: {}", skipped.notice);
    let skipped_open = core.open_media(open_request(&source, None), ctx_for(Some(&source), "pref-off-open-again")).unwrap();
    assert!(skipped_open.reconnaissance.is_none());
    assert_eq!(speech.calls.load(Ordering::SeqCst), 1);
    assert_eq!(count_jobs(&db), 2);

    // Re-enabling allows a new automatic reconnaissance. The cancelled job is never resumed or reused.
    speech.force_release();
    let on = core.recon_admin(&admin_request(MediaReconAdminAction::SetPreference, Some(true)), &admin_ctx("pref-on")).unwrap();
    assert!(on.ok);
    assert_eq!((on.preference, on.gate_passed, on.effective_enabled, on.reason.clone()), (true, true, true, None));
    assert!(on.cancelled_job_ids.is_empty());
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut finished: Option<MediaReconnaissance> = None;
    let mut poll = 0u32;
    while Instant::now() < deadline {
        poll += 1;
        let fresh = core.overview(overview(&media_id, None), ctx_for(None, &format!("pref-on-overview-{poll}"))).unwrap();
        let recon = fresh.reconnaissance.expect("re-enabled automatic recon returns a fresh result");
        if recon.status != MediaReconStatus::Running { finished = Some(recon); break; }
        std::thread::sleep(Duration::from_millis(10));
    }
    let fresh_recon = finished.expect("re-enabled automatic recon completes");
    let fresh_id = fresh_recon.job_id.clone().expect("fresh job id");
    assert_ne!(fresh_id, job_id, "the previously cancelled job is not reused");
    assert_eq!(fresh_recon.status, MediaReconStatus::Complete, "reason={:?}", fresh_recon.reason);
    assert_eq!(count_jobs(&db), 3);
    let (old_status, old_cancel, _, _) = wait_job_terminal(&db, &job_id);
    assert_ne!(old_status, "complete", "the cancelled job stays terminal and is never invoked again");
    assert_eq!(old_cancel, 1);
    let old_observations: i64 = Connection::open(&db).unwrap().query_row("SELECT count(*) FROM media_recon_observations WHERE job_id=?1", [&job_id], |row| row.get(0)).unwrap();
    assert_eq!(old_observations, 0, "the cancelled job never gains observations after re-enable");
    assert!(fresh_recon.observations.iter().any(|o| o.kind == dsh_copilot_contracts::media::MediaReconObservationKind::Transcript));
    assert!(fresh_recon.observations.iter().any(|o| o.kind == dsh_copilot_contracts::media::MediaReconObservationKind::Frame));
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn preference_off_releases_the_cancelled_jobs_grant_and_temporary_work_state() {
    let dir = temp_dir("pref-off-artifacts");
    let db = dir.join("media.sqlite");
    let source = video_source(&dir);
    let speech = Arc::new(BlockingSpeech::new());
    let core = Arc::new(core_with_auto(&db, Some(speech.clone()), true, true, 80));
    let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "artifacts-open")).unwrap();
    let job_id = opened.recon_job_id.clone().unwrap();
    assert!(speech.wait_entered(Duration::from_secs(5)));
    let off = core.recon_admin(&admin_request(MediaReconAdminAction::SetPreference, Some(false)), &admin_ctx("artifacts-off")).unwrap();
    assert!(off.cancelled_job_ids.contains(&job_id));
    let _ = wait_job_terminal(&db, &job_id);
    // The job thread revokes its job-scoped grant and removes its in-memory cancel signal on exit.
    let deadline = Instant::now() + Duration::from_secs(10);
    let grant_id: Option<String> = Connection::open(&db).unwrap().query_row("SELECT grant_id FROM media_recon_jobs WHERE job_id=?1", [&job_id], |row| row.get(0)).unwrap();
    loop {
        let revoked = match &grant_id {
            Some(grant_id) => Connection::open(&db).unwrap().query_row::<Option<i64>, _, _>("SELECT revoked_at_ms FROM media_access_grants WHERE grant_id=?1", [grant_id], |row| row.get(0)).unwrap(),
            None => Some(0),
        };
        if revoked.is_some() { break; }
        assert!(Instant::now() < deadline, "the cancelled job's attenuated grant is revoked");
        std::thread::sleep(Duration::from_millis(10));
    }
    let artifacts_dir = dir.join("media-worker-artifacts");
    if artifacts_dir.is_dir() {
        let leftovers: Vec<String> = fs::read_dir(&artifacts_dir).unwrap().filter_map(|entry| entry.ok()).map(|entry| entry.file_name().to_string_lossy().to_string()).filter(|name| name.starts_with("tmp-")).collect();
        assert!(leftovers.is_empty(), "no temporary extraction directories remain: {leftovers:?}");
    }
    // Once the worker is idle the same stored preference can be applied again without a leftover job.
    let again = core.recon_admin(&admin_request(MediaReconAdminAction::Status, None), &admin_ctx("artifacts-status")).unwrap();
    assert_eq!(again.active_jobs, 0);
    assert_eq!(again.preference, false);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn admin_recon_status_reports_preference_gate_and_validates_arguments() {
    let dir = temp_dir("admin-status");
    let db = dir.join("media.sqlite");
    let source = video_source(&dir);
    let core = core_with_auto(&db, None, true, false, 500);
    let status = core.recon_admin(&admin_request(MediaReconAdminAction::Status, None), &admin_ctx("admin-status-1")).unwrap();
    assert!(status.ok);
    assert_eq!(status.preference, true);
    assert_eq!(status.gate_passed, false);
    assert_eq!(status.effective_enabled, false);
    assert_eq!(status.reason, Some(MediaReconReason::GateUnavailable));
    assert_eq!(status.active_jobs, 0);
    assert!(status.cancelled_job_ids.is_empty());
    let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "admin-status-open")).unwrap();
    assert!(opened.reconnaissance.is_none(), "gate off keeps automatic recon off even when the preference is true");
    assert!(opened.notice.contains("host publication gate has not passed"), "notice: {}", opened.notice);

    // Saving a preference can never force the effective default on while the gate has not passed.
    let on = core.recon_admin(&admin_request(MediaReconAdminAction::SetPreference, Some(true)), &admin_ctx("admin-status-on")).unwrap();
    assert_eq!((on.preference, on.gate_passed, on.effective_enabled, on.reason.clone()), (true, false, false, Some(MediaReconReason::GateUnavailable)));
    let skipped = core.overview(overview(&opened.media_id, None), ctx_for(None, "admin-status-over")).unwrap();
    assert!(skipped.reconnaissance.is_none());
    assert_eq!(count_jobs(&db), 0);

    // A model-facing caller cannot reach the administrator action.
    let unauthorized = core.recon_admin(&admin_request(MediaReconAdminAction::Status, None), &ctx_for(None, "not-admin").call).unwrap_err();
    assert_eq!(unauthorized.code, DomainErrorCode::MediaSourceUnauthorized);

    // Strict argument validation: missing, forbidden and extra combinations are rejected.
    let missing_enabled = core.recon_admin(&admin_request(MediaReconAdminAction::SetPreference, None), &admin_ctx("invalid-1")).unwrap_err();
    assert_eq!(missing_enabled.code, DomainErrorCode::MediaInvalidInput);
    let mut extra_enabled = admin_request(MediaReconAdminAction::Status, None);
    extra_enabled.enabled = Some(true);
    assert_eq!(core.recon_admin(&extra_enabled, &admin_ctx("invalid-2")).unwrap_err().code, DomainErrorCode::MediaInvalidInput);
    let mut extra_session = admin_request(MediaReconAdminAction::SetPreference, Some(false));
    extra_session.session_id = Some("session-1".into());
    assert_eq!(core.recon_admin(&extra_session, &admin_ctx("invalid-3")).unwrap_err().code, DomainErrorCode::MediaInvalidInput);
    let empty_cancel = admin_request(MediaReconAdminAction::Cancel, None);
    assert_eq!(core.recon_admin(&empty_cancel, &admin_ctx("invalid-4")).unwrap_err().code, DomainErrorCode::MediaInvalidInput);
    let mut cancel_with_enabled = admin_request(MediaReconAdminAction::Cancel, Some(false));
    cancel_with_enabled.session_id = Some("session-1".into());
    assert_eq!(core.recon_admin(&cancel_with_enabled, &admin_ctx("invalid-5")).unwrap_err().code, DomainErrorCode::MediaInvalidInput);

    // Serde rejects unknown fields and non-boolean values at the wire boundary.
    assert!(serde_json::from_value::<MediaReconAdminRequest>(serde_json::json!({"action":"set-preference","enabled":"false"})).is_err());
    assert!(serde_json::from_value::<MediaReconAdminRequest>(serde_json::json!({"action":"set-preference","enabled":false,"bogus":true})).is_err());
    assert!(serde_json::from_value::<MediaReconAdminRequest>(serde_json::json!({"action":"set-preference","enabled":true})).is_ok());
    assert!(serde_json::from_value::<MediaReconAdminRequest>(serde_json::json!({"action":"cancel","sessionId":"session-1"})).is_ok());
    assert!(serde_json::from_value::<MediaReconAdminRequest>(serde_json::json!({"action":"status"})).is_ok());
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn host_opt_out_wins_over_explicit_and_automatic_recon_without_changing_the_saved_preference() {
    let dir = temp_dir("host-optout");
    let db = dir.join("media.sqlite");
    let source = video_source(&dir);
    let calls = Arc::new(AtomicU64::new(0));
    let core = core_with_auto(&db, Some(Arc::new(WorkingSpeech { calls: calls.clone() })), true, true, 5_000);
    let mut opt_out_open = open_request(&source, Some(true));
    opt_out_open.recon_opt_out = Some(true);
    let opened = core.open_media(opt_out_open, ctx_for(Some(&source), "optout-open")).unwrap();
    assert!(opened.reconnaissance.is_none(), "host/session opt-out wins over explicit recon:true");
    assert!(opened.recon_job_id.is_none());
    assert_eq!(opened.indexing.state, "structure_only");
    assert!(opened.notice.contains("opted out"), "notice explains the opt-out: {}", opened.notice);
    assert_eq!(count_jobs(&db), 0);
    assert_eq!(calls.load(Ordering::SeqCst), 0, "opt-out must not create a job or invoke an analyzer");
    let mut opt_out_overview = overview(&opened.media_id, None);
    opt_out_overview.recon_opt_out = Some(true);
    let over = core.overview(opt_out_overview, ctx_for(None, "optout-overview")).unwrap();
    assert!(over.reconnaissance.is_none());
    assert!(over.recon_job_id.is_none());
    assert!(over.notice.contains("opted out"), "notice: {}", over.notice);
    assert_eq!(count_jobs(&db), 0);
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    // The opt-out applies to that call only: the saved user preference is not rewritten.
    let status = core.recon_admin(&admin_request(MediaReconAdminAction::Status, None), &admin_ctx("optout-status")).unwrap();
    assert_eq!(status.preference, true);
    assert_eq!(status.effective_enabled, true);
    let after = core.overview(overview(&opened.media_id, None), ctx_for(None, "optout-after")).unwrap();
    assert_eq!(after.reconnaissance.as_ref().map(|recon| recon.status), Some(MediaReconStatus::Complete));
    assert_eq!(count_jobs(&db), 1);
    assert!(calls.load(Ordering::SeqCst) > 0);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn admin_cancel_for_session_only_cancels_matching_active_jobs_and_is_idempotent() {
    let dir = temp_dir("admin-session-cancel");
    let db = dir.join("media.sqlite");
    let source = video_source(&dir);
    let speech = Arc::new(BlockingSpeech::new());
    let core = Arc::new(core_with_auto(&db, Some(speech.clone()), true, true, 80));
    let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "session-cancel-open")).unwrap();
    let job_id = opened.recon_job_id.clone().expect("automatic job id");
    assert!(speech.wait_entered(Duration::from_secs(5)));
    let other_id = "recon_other_session_queued".to_string();
    insert_queued_job(&db, &other_id, &opened.media_id, opened.duration_ms, "session-2");
    let mut cancel = admin_request(MediaReconAdminAction::Cancel, None);
    cancel.session_id = Some("session-1".into());
    let first = core.recon_admin(&cancel, &admin_ctx("session-cancel-1")).unwrap();
    assert!(first.ok);
    assert!(first.cancelled_job_ids.contains(&job_id), "matching session job is cancelled: {:?}", first.cancelled_job_ids);
    assert!(!first.cancelled_job_ids.contains(&other_id), "another session's job is untouched");
    let (status, cancel_requested, diagnostic, _reason) = wait_job_terminal(&db, &job_id);
    assert_eq!(status, "unavailable");
    assert_eq!(cancel_requested, 1);
    assert_eq!(diagnostic.as_deref(), Some("MEDIA_CANCELLED"));
    {
        let conn = Connection::open(&db).unwrap();
        let other_status: String = conn.query_row("SELECT status FROM media_recon_jobs WHERE job_id=?1", [&other_id], |row| row.get(0)).unwrap();
        assert_eq!(other_status, "queued");
    }
    let again = core.recon_admin(&cancel, &admin_ctx("session-cancel-2")).unwrap();
    assert!(again.cancelled_job_ids.is_empty(), "repeat cancel is idempotent");
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

/// #64 cancellation race: `cancel_recon_jobs` serializes with the automatic "find or create"
/// section through `recon_create`. A user toggling recon off must never be overtaken by an
/// automatic open/overview that had already entered `ensure_auto`: either that job existed before
/// the flip (and is cancelled) or the automatic call observes the new preference and creates no
/// job at all. A queued job without an in-process worker is still finalized as cancelled.
#[test]
fn preference_off_never_leaves_a_freshly_created_automatic_job_running() {
    let dir = temp_dir("pref-off-race");
    let db = dir.join("media.sqlite");
    let source = video_source(&dir);
    let calls = Arc::new(AtomicU64::new(0));
    let core = Arc::new(core_with_auto(&db, Some(Arc::new(WorkingSpeech { calls: calls.clone() })), true, true, 80));
    let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "race-open-1")).unwrap();
    let media_id = opened.media_id.clone();
    let blocked = wait_job_terminal(&db, opened.recon_job_id.as_deref().expect("first automatic job"));
    assert_eq!(blocked.0, "complete", "the first automatic job finished before the preference flip");
    let baseline_calls = calls.load(Ordering::SeqCst);
    // A second media opened with the per-call opt-out: it has no reusable reconnaissance job, so an
    // automatic overview of it would have to create a fresh one.
    let source_b = dir.join("second.mkv");
    fs::copy(crate_fixture("large-2s.mkv"), &source_b).unwrap();
    let second = core.open_media(open_request(&source_b, Some(false)), ctx_for(Some(&source_b), "race-open-2")).unwrap();
    assert!(second.reconnaissance.is_none());
    assert_eq!(count_jobs(&db), 1);
    let second_media = second.media_id.clone();

    // Deterministic race: hold the lock that serializes "find or create" decisions with
    // administration cancellation sweeps. The automatic overview is already past its
    // "automatic is effective" decision and blocks on that lock; the settings flip then records the
    // new preference and also waits for the same lock. Whichever waiter wins after release, the
    // automatic call must observe the new preference and create no job. Without the in-lock re-check
    // it would insert a fresh job after the sweep and keep analysing although the user turned
    // reconnaissance off.
    let create_lock = core.recon_create_lock();
    let guard = create_lock.lock().unwrap();
    let overview_core = core.clone();
    let overview_media = second_media.clone();
    let overview_thread = std::thread::spawn(move || {
        overview_core.overview(overview(&overview_media, None), ctx_for(None, "race-overview")).unwrap()
    });
    // Let the automatic overview choose the automatic path and block behind the held lock.
    std::thread::sleep(Duration::from_millis(250));
    let admin_core = core.clone();
    let flip_done = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let flip_flag = flip_done.clone();
    let admin_thread = std::thread::spawn(move || {
        let result = admin_core.recon_admin(&admin_request(MediaReconAdminAction::SetPreference, Some(false)), &admin_ctx("race-off")).unwrap();
        flip_flag.store(true, Ordering::SeqCst);
        result
    });
    // The cancellation sweep must wait for the lock: a flip that returned while an automatic
    // "find or create" is mid-flight could leave a brand-new running job behind.
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(flip_done.load(Ordering::SeqCst), false, "the cancellation sweep is serialized with automatic job creation");
    // `status` is read-only and never takes the lock: wait until the flip is recorded.
    let poll_until = Instant::now() + Duration::from_secs(10);
    loop {
        let state = core.recon_admin(&admin_request(MediaReconAdminAction::Status, None), &admin_ctx("race-status")).unwrap();
        if !state.preference { break; }
        assert!(Instant::now() < poll_until, "the preference flip is recorded while the sweep waits for the lock");
        std::thread::sleep(Duration::from_millis(2));
    }
    drop(guard);
    let off = admin_thread.join().expect("admin thread completes");
    assert_eq!(off.effective_enabled, false);
    let after = overview_thread.join().expect("overview thread completes");
    assert!(after.reconnaissance.is_none(), "an automatic call that lost the race with 'off' creates no job");
    assert!(after.recon_job_id.is_none());
    assert!(after.notice.contains("disabled by the user preference"), "notice: {}", after.notice);
    assert_eq!(calls.load(Ordering::SeqCst), baseline_calls, "no further analyzer runs after the preference flip");
    assert_eq!(count_jobs(&db), 1, "no job row is created by the losing automatic call");
    let orphans: i64 = Connection::open(&db).unwrap().query_row(
        "SELECT count(*) FROM media_recon_jobs WHERE status IN ('queued','running') AND cancel_requested=0", [], |row| row.get(0),
    ).unwrap();
    assert_eq!(orphans, 0, "no uncancelled active job remains after the flip");

    // The queued-without-worker path still finalizes honestly as cancelled.
    let queued_id = "recon_race_queued".to_string();
    insert_queued_job(&db, &queued_id, &media_id, 4_000, "session-race");
    let mut cancel = admin_request(MediaReconAdminAction::Cancel, None);
    cancel.session_id = Some("session-race".into());
    let cancel = core.recon_admin(&cancel, &admin_ctx("race-cancel")).unwrap();
    assert!(cancel.cancelled_job_ids.contains(&queued_id), "queued job cancelled: {:?}", cancel.cancelled_job_ids);
    let (status, cancel_requested, _, _) = wait_job_terminal(&db, &queued_id);
    assert_eq!((status.as_str(), cancel_requested), ("cancelled", 1));
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn explicit_request_remains_bounded_after_preference_off() {
    let dir = temp_dir("explicit-after-off");
    let db = dir.join("media.sqlite");
    let source = video_source(&dir);
    let calls = Arc::new(AtomicU64::new(0));
    let core = Arc::new(core_with_auto(&db, Some(Arc::new(WorkingSpeech { calls: calls.clone() })), true, true, 5_000));
    let off = core.recon_admin(&admin_request(MediaReconAdminAction::SetPreference, Some(false)), &admin_ctx("explicit-off")).unwrap();
    assert_eq!(off.effective_enabled, false);
    let opened = core.open_media(open_request(&source, None), ctx_for(Some(&source), "explicit-off-open")).unwrap();
    assert!(opened.reconnaissance.is_none(), "automatic recon stays off");
    assert!(opened.notice.contains("disabled by the user preference"));
    let explicit = core.overview(overview(&opened.media_id, Some(true)), ctx_for(None, "explicit-off-overview")).unwrap();
    let recon = explicit.reconnaissance.expect("explicit #57 request remains available when the preference is off");
    assert_eq!(recon.status, MediaReconStatus::Complete, "reason={:?}", recon.reason);
    assert!(calls.load(Ordering::SeqCst) > 0);
    assert_eq!(count_jobs(&db), 1);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}
