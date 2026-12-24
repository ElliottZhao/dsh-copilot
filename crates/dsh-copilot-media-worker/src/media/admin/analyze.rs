//! Worker-owned analysis administration: real light structural re-analysis, real speech
//! transcription through the configured worker-owned speech adapter, and task state transitions.
//! Targets whose inference adapters/executors are not configured are refused explicitly instead of
//! pretending to queue work.

use std::path::PathBuf;

use dsh_copilot_contracts::core::{CallCtx, CancelSignal, TimeRange};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::media::{
    MediaAnalysisAdminAction as Action, MediaAnalysisAdminRequest, MediaAnalysisAdminResult,
    MediaAnalysisTarget as Target, MediaCallCtx, MediaImageCapability, MediaTaskSummary,
};
use dsh_copilot_contracts::ports::HostInferOperation;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use super::super::types::{NewCoverage, NewEvidence, StoredStream};
use super::super::{hash_text, HostInferCall, MediaCore, MediaError, MediaResult};
use super::tags::{validate_tag_output, TagAnalyzerIdentity};

const LIGHT_TASK_KIND: &str = "light_analysis";
const SPEECH_TASK_KIND: &str = "speech_analysis";
const TAG_TASK_KIND: &str = "tag_analysis";
const TAG_INFER_TIMEOUT_MS: u64 = 120_000;

/// Honest stage progress emitted over the existing worker job event channel when the host supplied
/// a jobId with its request. It reports only real stage boundaries, not fabricated model progress.
#[derive(Debug, Clone, PartialEq)]
pub struct AnalysisProgress {
    pub task_id: String,
    pub kind: &'static str,
    pub status: &'static str,
    pub progress: f64,
    pub stage: &'static str,
}

struct ActiveAnalysisGuard<'a> {
    core: &'a MediaCore,
    task_id: String,
}

impl Drop for ActiveAnalysisGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = self.core.active_analyses.lock() { active.remove(&self.task_id); }
    }
}

fn media_call_ctx(call: &CallCtx) -> MediaCallCtx {
    MediaCallCtx { call: call.clone(), turn_id: String::new(), inputs: Vec::new(), image_capability: MediaImageCapability::Unknown }
}

fn error_code_str(code: DomainErrorCode) -> String {
    serde_json::to_value(code).ok().and_then(|value| value.as_str().map(str::to_string)).unwrap_or_else(|| "MEDIA_ANALYSIS_FAILED".into())
}

fn task_summary(conn: &Connection, task_id: &str) -> MediaResult<Option<MediaTaskSummary>> {
    conn.query_row("SELECT task_id, kind, status, progress FROM media_tasks WHERE task_id=?1", [task_id], |row| Ok(MediaTaskSummary { job_id: row.get(0)?, kind: row.get(1)?, status: row.get(2)?, progress: Some(row.get(3)?) })).optional().map_err(|_| MediaError::storage())
}

fn terminal_status(status: &str) -> bool { matches!(status, "complete" | "partial" | "failed" | "cancelled") }

fn task_kind_for(target: Target) -> Option<&'static str> {
    match target { Target::Light => Some(LIGHT_TASK_KIND), Target::Speech => Some(SPEECH_TASK_KIND), Target::Tags => Some(TAG_TASK_KIND), _ => None }
}

fn result_from_task(media_id: &str, task: MediaTaskSummary) -> MediaAnalysisAdminResult {
    MediaAnalysisAdminResult { ok: true, media_id: Some(media_id.to_string()), job_id: Some(task.job_id.clone()), status: Some(task.status.clone()), task: Some(task), message: None }
}

fn report(progress: Option<&dyn Fn(AnalysisProgress)>, task_id: &str, kind: &'static str, status: &'static str, value: f64, stage: &'static str) {
    if let Some(callback) = progress {
        callback(AnalysisProgress { task_id: task_id.to_string(), kind, status, progress: value, stage });
    }
}

fn select_audio_stream(streams: &[StoredStream]) -> Option<StoredStream> {
    streams.iter().filter(|stream| stream.kind == "audio").find(|stream| stream.is_default).or_else(|| streams.iter().find(|stream| stream.kind == "audio")).cloned()
}

fn insert_queued_task(conn: &Connection, task_id: &str, media_id: &str, kind: &str, spec_hash: &str, idempotency_key: &str, now: &str) -> MediaResult<()> {
    conn.execute("INSERT INTO media_tasks(task_id, media_id, kind, status, spec_hash, idempotency_key, progress, diagnostic_code, created_at, updated_at) VALUES (?1,?2,?3,'queued',?4,?5,0,NULL,?6,?6)", params![task_id, media_id, kind, spec_hash, idempotency_key, now]).map_err(|_| MediaError::write_failed())?;
    Ok(())
}

/// Move a failed/cancelled/stale task row back to queued for resume. A completed task is a no-op.
fn reset_task_for_retry(conn: &Connection, task_id: &str, now: &str) -> MediaResult<bool> {
    let changed = conn.execute("UPDATE media_tasks SET status='queued', progress=0, diagnostic_code=NULL, updated_at=?1 WHERE task_id=?2 AND status <> 'complete'", params![now, task_id]).map_err(|_| MediaError::write_failed())?;
    Ok(changed > 0)
}

fn begin_task_running(conn: &Connection, task_id: &str, now: &str) -> MediaResult<bool> {
    let changed = conn.execute("UPDATE media_tasks SET status='analyzing', progress=0.05, diagnostic_code=NULL, updated_at=?1 WHERE task_id=?2 AND status='queued'", params![now, task_id]).map_err(|_| MediaError::write_failed())?;
    Ok(changed > 0)
}

fn task_is_cancelled(conn: &Connection, task_id: &str) -> MediaResult<bool> {
    let status: Option<String> = conn.query_row("SELECT status FROM media_tasks WHERE task_id=?1", [task_id], |row| row.get(0)).optional().map_err(|_| MediaError::storage())?;
    Ok(status.as_deref() == Some("cancelled"))
}

fn mark_task_failed(conn: &Connection, task_id: &str, error: &MediaError, now: &str) -> MediaResult<()> {
    let (status, code) = if error.code == DomainErrorCode::MediaCancelled { ("cancelled", "MEDIA_CANCELLED".to_string()) } else { ("failed", error_code_str(error.code)) };
    conn.execute("UPDATE media_tasks SET status=?1, diagnostic_code=?2, updated_at=?3 WHERE task_id=?4 AND status NOT IN ('complete','partial','failed','cancelled')", params![status, code, now, task_id]).map_err(|_| MediaError::write_failed())?;
    Ok(())
}

/// Optional analysis range supplied through the admin action's opaque input: `{ range: { startMs, endMs } }`.
fn analysis_range(input: Option<&Value>, duration_ms: i64) -> MediaResult<TimeRange> {
    let Some(value) = input.and_then(|input| input.get("range")).filter(|value| !value.is_null()) else {
        return Ok(TimeRange { start_ms: 0, end_ms: duration_ms });
    };
    let range: TimeRange = serde_json::from_value(value.clone()).map_err(|_| MediaError::invalid("analysis range must be { startMs, endMs }"))?;
    if range.start_ms < 0 || range.end_ms <= range.start_ms || range.end_ms > duration_ms {
        return Err(MediaError::invalid("analysis range must be a half-open interval inside the media duration"));
    }
    Ok(range)
}

impl MediaCore {
    /// MediaAdministration.analyze: rerun/cancel/resume with real task rows. Light structural
    /// analyzers and the configured speech adapter are real executors; other targets stay explicit.
    pub fn analyze_admin(&self, input: &MediaAnalysisAdminRequest, ctx: &CallCtx) -> MediaResult<MediaAnalysisAdminResult> {
        self.analyze_admin_with_progress(input, ctx, None)
    }

    /// Same use case with an optional stage-progress sink (used by the worker server when the host
    /// supplied a jobId and event credit). The sink is called synchronously on the request thread.
    pub fn analyze_admin_with_progress(&self, input: &MediaAnalysisAdminRequest, ctx: &CallCtx, progress: Option<&dyn Fn(AnalysisProgress)>) -> MediaResult<MediaAnalysisAdminResult> {
        self.check_call(&media_call_ctx(ctx))?;
        match input.action {
            Action::Rerun => self.analysis_rerun(input, ctx, progress),
            Action::Cancel => self.analysis_cancel(input),
            Action::Resume => self.analysis_resume(input, ctx, progress),
        }
    }

    fn analysis_rerun(&self, input: &MediaAnalysisAdminRequest, ctx: &CallCtx, progress: Option<&dyn Fn(AnalysisProgress)>) -> MediaResult<MediaAnalysisAdminResult> {
        let media_id = input.media_id.as_deref().ok_or_else(|| MediaError::invalid("mediaId is required for analyze rerun"))?;
        let task_id = self.next_id("tsk");
        match input.target {
            Target::Light => self.run_light_task(media_id, ctx, &task_id, true, progress),
            Target::Speech => self.run_speech_task(media_id, ctx, &task_id, true, input.input.as_ref(), progress),
            Target::Tags => self.run_tag_task(media_id, ctx, &task_id, true, input.input.as_ref(), progress),
            _ => Err(MediaError::new(DomainErrorCode::MediaNotImplemented, "media analysis target is not configured in this worker")),
        }
    }

    fn analysis_cancel(&self, input: &MediaAnalysisAdminRequest) -> MediaResult<MediaAnalysisAdminResult> {
        let job_id = input.job_id.as_deref().ok_or_else(|| MediaError::invalid("jobId is required for analyze cancel"))?;
        let (task, media_id, was_terminal) = {
            let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
            let Some(task) = task_summary(&conn, job_id)? else { return Err(MediaError::new(DomainErrorCode::MediaNotFound, "analysis task was not found")); };
            let media_id: Option<String> = conn.query_row("SELECT media_id FROM media_tasks WHERE task_id=?1", [job_id], |row| row.get(0)).optional().map_err(|_| MediaError::storage())?.flatten();
            let was_terminal = terminal_status(&task.status);
            if !was_terminal {
                conn.execute("UPDATE media_tasks SET status='cancelled', diagnostic_code='MEDIA_CANCELLED', updated_at=?1 WHERE task_id=?2 AND status NOT IN ('complete','partial','failed','cancelled')", params![self.now(), job_id]).map_err(|_| MediaError::write_failed())?;
            }
            let task = task_summary(&conn, job_id)?.ok_or_else(|| MediaError::new(DomainErrorCode::MediaNotFound, "analysis task was not found"))?;
            (task, media_id, was_terminal)
        };
        if !was_terminal {
            if let Ok(active) = self.active_analyses.lock() {
                if let Some(signal) = active.get(job_id) { signal.cancel(); }
            }
        }
        Ok(MediaAnalysisAdminResult { ok: true, media_id, job_id: Some(job_id.to_string()), status: Some(task.status.clone()), task: Some(task), message: None })
    }

    fn analysis_resume(&self, input: &MediaAnalysisAdminRequest, ctx: &CallCtx, progress: Option<&dyn Fn(AnalysisProgress)>) -> MediaResult<MediaAnalysisAdminResult> {
        let job_id = input.job_id.as_deref().ok_or_else(|| MediaError::invalid("jobId is required for analyze resume"))?;
        let (media_id, kind, status) = {
            let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
            let row: Option<(Option<String>, String, String)> = conn.query_row("SELECT media_id, kind, status FROM media_tasks WHERE task_id=?1", [job_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).optional().map_err(|_| MediaError::storage())?;
            match row { Some(value) => value, None => return Err(MediaError::new(DomainErrorCode::MediaNotFound, "analysis task was not found")), }
        };
        let expected_kind = task_kind_for(input.target).ok_or_else(|| MediaError::new(DomainErrorCode::MediaNotImplemented, "resume requires an analysis executor for this target"))?;
        if kind != expected_kind { return Err(MediaError::new(DomainErrorCode::MediaNotImplemented, "resume requires an analysis executor for this target")); }
        let media_id = media_id.ok_or_else(|| MediaError::new(DomainErrorCode::MediaNotFound, "analysis task media was not found"))?;
        if status == "complete" {
            let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
            let task = task_summary(&conn, job_id)?.ok_or_else(|| MediaError::new(DomainErrorCode::MediaNotFound, "analysis task was not found"))?;
            return Ok(result_from_task(&media_id, task));
        }
        {
            let active = self.active_analyses.lock().map_err(|_| MediaError::storage())?;
            if active.contains_key(job_id) { return Err(MediaError::new(DomainErrorCode::MediaBusy, "analysis task is already running")); }
        }
        match input.target {
            Target::Light => self.run_light_task(&media_id, ctx, job_id, false, progress),
            Target::Speech => self.run_speech_task(&media_id, ctx, job_id, false, input.input.as_ref(), progress),
            Target::Tags => self.run_tag_task(&media_id, ctx, job_id, false, input.input.as_ref(), progress),
            _ => Err(MediaError::new(DomainErrorCode::MediaNotImplemented, "resume requires an analysis executor for this target")),
        }
    }

    fn update_task_progress(&self, task_id: &str, value: f64) {
        if let Ok(conn) = self.conn.lock() {
            let _ = conn.execute("UPDATE media_tasks SET progress=?1, updated_at=?2 WHERE task_id=?3 AND status='analyzing'", params![value, self.now(), task_id]);
        }
    }

    fn run_light_task(&self, media_id: &str, call_ctx: &CallCtx, task_id: &str, create: bool, progress: Option<&dyn Fn(AnalysisProgress)>) -> MediaResult<MediaAnalysisAdminResult> {
        let media_ctx = media_call_ctx(call_ctx);
        self.check_call(&media_ctx)?;
        let now = self.now();
        let (duration_ms, streams, source_locator) = {
            let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
            let asset = self.get_asset(&conn, media_id)?;
            let locator: Option<String> = conn.query_row("SELECT locator FROM media_sources WHERE media_id=?1 AND availability='available' ORDER BY last_seen_at DESC LIMIT 1", [media_id], |row| row.get(0)).optional().map_err(|_| MediaError::storage())?;
            let mut statement = conn.prepare("SELECT stream_id, stream_index, kind FROM media_streams WHERE media_id=?1 ORDER BY stream_index").map_err(|_| MediaError::storage())?;
            let rows = statement.query_map([media_id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?, row.get::<_, String>(2)?))).map_err(|_| MediaError::storage())?;
            let streams: Vec<(String, i64, String)> = rows.filter_map(std::result::Result::ok).collect();
            (asset.duration_ms, streams, locator)
        };
        {
            let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
            if create {
                insert_queued_task(&conn, task_id, media_id, LIGHT_TASK_KIND, &hash_text(&format!("light_analysis:{media_id}")), &format!("light_analysis:{task_id}"), &now)?;
            } else if !reset_task_for_retry(&conn, task_id, &now)? {
                let task = task_summary(&conn, task_id)?.ok_or_else(|| MediaError::new(DomainErrorCode::MediaNotFound, "analysis task was not found"))?;
                return Ok(result_from_task(media_id, task));
            }
        }
        let own = CancelSignal::new();
        self.active_analyses.lock().map_err(|_| MediaError::storage())?.insert(task_id.to_string(), own.clone());
        let _guard = ActiveAnalysisGuard { core: self, task_id: task_id.to_string() };
        let mut task_call = call_ctx.clone();
        task_call.signal = Some(match call_ctx.signal.as_ref() { Some(parent) => CancelSignal::any_of([parent.clone(), own.clone()]), None => own.clone() });
        let media_ctx = media_call_ctx(&task_call);
        {
            let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
            if !begin_task_running(&conn, task_id, &self.now())? {
                if task_is_cancelled(&conn, task_id)? { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled")); }
                let task = task_summary(&conn, task_id)?.ok_or_else(|| MediaError::new(DomainErrorCode::MediaNotFound, "analysis task was not found"))?;
                return Ok(result_from_task(media_id, task));
            }
        }
        report(progress, task_id, LIGHT_TASK_KIND, "analyzing", 0.05, "analyzing");
        let result = (|| -> MediaResult<MediaAnalysisAdminResult> {
            let locator = source_locator.ok_or_else(|| MediaError::new(DomainErrorCode::MediaSourceNotFile, "original media source is unavailable"))?;
            let path = PathBuf::from(locator);
            self.sidecar.probe(&path, &media_ctx)?;
            self.check_call(&media_ctx)?;
            self.update_task_progress(task_id, 0.2);
            report(progress, task_id, LIGHT_TASK_KIND, "analyzing", 0.2, "probe");
            let mut evidence: Vec<NewEvidence> = Vec::new();
            let mut coverages: Vec<NewCoverage> = Vec::new();
            // run_id, analyzer_id, analyzer_version, status, evidence_count, error_code, params_hash
            let mut runs: Vec<(String, String, String, String, i64, Option<String>, String)> = Vec::new();
            let mut failures = 0u32;
            let now = self.now();
            for (stream_id, stream_index, kind) in &streams {
                self.check_call(&media_ctx)?;
                if kind == "audio" {
                    let run_id = self.next_id("run");
                    let params_hash = hash_text(&format!("ffmpeg-silencedetect:1:{stream_index}"));
                    match self.sidecar.audio_activity(&path, *stream_index as u32, duration_ms, &media_ctx) {
                        Ok(activity) => {
                            let mut ids: Vec<String> = Vec::new();
                            for interval in activity.intervals {
                                let evidence_id = self.next_id("evd");
                                ids.push(evidence_id.clone());
                                evidence.push(NewEvidence { evidence_id, media_id: media_id.to_string(), stream_id: stream_id.clone(), modality: "audio_event".into(), kind: "audio_activity".into(), timing_kind: "interval".into(), at_ms: None, at_pts: None, at_frame_index: None, start_ms: Some(interval.start_ms), end_ms: Some(interval.end_ms), tolerance_ms: None, payload: json!({"state": interval.state, "detector": "energy_threshold", "noiseThresholdDb": -35, "minSilenceMs": 350}), confidence: 1.0, basis: "observed".into(), analyzer_id: "ffmpeg-silencedetect".into(), analyzer_version: "1".into(), analyzer_model: None, run_id: run_id.clone(), params_hash: params_hash.clone(), created_at: now.clone() });
                            }
                            runs.push((run_id, "ffmpeg-silencedetect".into(), "1".into(), "complete".into(), ids.len() as i64, None, params_hash.clone()));
                            coverages.push(NewCoverage { coverage_id: self.next_id("cov"), media_id: media_id.to_string(), stream_id: stream_id.clone(), coverage_kind: "analyzed".into(), modality: "audio_event".into(), start_ms: 0, end_ms: duration_ms, strategy: "energy_threshold:silencedetect:noise=-35dB:minSilenceMs=350".into(), analyzer_id: "ffmpeg-silencedetect".into(), analyzer_version: "1".into(), evidence_ids: ids, updated_at: now.clone() });
                        }
                        Err(error) if matches!(error.code, DomainErrorCode::MediaCancelled | DomainErrorCode::MediaTimeout) => return Err(error),
                        Err(error) => {
                            failures += 1;
                            runs.push((run_id, "ffmpeg-silencedetect".into(), "1".into(), "failed".into(), 0, Some(error_code_str(error.code)), params_hash.clone()));
                        }
                    }
                } else if kind == "video" {
                    let run_id = self.next_id("run");
                    let params_hash = hash_text(&format!("ffmpeg-scene-detect:1:{stream_index}"));
                    match self.sidecar.shot_cuts(&path, *stream_index as u32, duration_ms, &media_ctx) {
                        Ok(cuts) => {
                            let mut ids: Vec<String> = Vec::new();
                            for at_ms in cuts {
                                let evidence_id = self.next_id("evd");
                                ids.push(evidence_id.clone());
                                evidence.push(NewEvidence { evidence_id, media_id: media_id.to_string(), stream_id: stream_id.clone(), modality: "visual".into(), kind: "shot_cut".into(), timing_kind: "point".into(), at_ms: Some(at_ms), at_pts: None, at_frame_index: None, start_ms: None, end_ms: None, tolerance_ms: None, payload: json!({"detector": "scene_change", "threshold": 0.3, "ptsTimeMs": at_ms}), confidence: 1.0, basis: "observed".into(), analyzer_id: "ffmpeg-scene-detect".into(), analyzer_version: "1".into(), analyzer_model: None, run_id: run_id.clone(), params_hash: params_hash.clone(), created_at: now.clone() });
                            }
                            runs.push((run_id, "ffmpeg-scene-detect".into(), "1".into(), "complete".into(), ids.len() as i64, None, params_hash.clone()));
                            coverages.push(NewCoverage { coverage_id: self.next_id("cov"), media_id: media_id.to_string(), stream_id: stream_id.clone(), coverage_kind: "analyzed".into(), modality: "visual".into(), start_ms: 0, end_ms: duration_ms, strategy: "scene_change:gt(scene,0.3)".into(), analyzer_id: "ffmpeg-scene-detect".into(), analyzer_version: "1".into(), evidence_ids: ids, updated_at: now.clone() });
                        }
                        Err(error) if matches!(error.code, DomainErrorCode::MediaCancelled | DomainErrorCode::MediaTimeout) => return Err(error),
                        Err(error) => {
                            failures += 1;
                            runs.push((run_id, "ffmpeg-scene-detect".into(), "1".into(), "failed".into(), 0, Some(error_code_str(error.code)), params_hash.clone()));
                        }
                    }
                }
            }
            let status = if failures == 0 { "complete" } else { "partial" };
            self.check_call(&media_ctx)?;
            {
                let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
                let tx = conn.unchecked_transaction().map_err(|_| MediaError::write_failed())?;
                // Cancel wins over a concurrent commit: the cancel action records the terminal
                // status first, so a commit that acquires the connection afterwards must abort.
                if task_is_cancelled(&tx, task_id)? { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled")); }
                for item in &evidence { self.insert_evidence_tx(&tx, item)?; }
                for item in &coverages { self.insert_coverage_tx(&tx, item)?; }
                for (run_id, analyzer_id, analyzer_version, run_status, evidence_count, error_code, params_hash) in &runs {
                    tx.execute("INSERT INTO media_analysis_runs(run_id, media_id, analyzer_id, analyzer_version, tier, status, evidence_count, error_code, params_hash, created_at) VALUES (?1,?2,?3,?4,'light',?5,?6,?7,?8,?9)", params![run_id, media_id, analyzer_id, analyzer_version, run_status, evidence_count, error_code, params_hash, now]).map_err(|_| MediaError::write_failed())?;
                }
                tx.execute("UPDATE media_tasks SET status=?1, progress=1, diagnostic_code=NULL, updated_at=?2 WHERE task_id=?3", params![status, self.now(), task_id]).map_err(|_| MediaError::write_failed())?;
                tx.commit().map_err(|_| MediaError::write_failed())?;
            }
            let task = MediaTaskSummary { job_id: task_id.to_string(), kind: LIGHT_TASK_KIND.into(), status: status.into(), progress: Some(1.0) };
            Ok(MediaAnalysisAdminResult { ok: true, media_id: Some(media_id.to_string()), job_id: Some(task_id.to_string()), status: Some(status.into()), task: Some(task), message: None })
        })();
        match &result {
            Ok(value) => { let status = if value.status.as_deref() == Some("partial") { "partial" } else { "complete" }; report(progress, task_id, LIGHT_TASK_KIND, status, 1.0, "complete"); }
            Err(error) => {
                if let Ok(conn) = self.conn.lock() {
                    let _ = mark_task_failed(&conn, task_id, error, &self.now());
                    if let Ok(Some(task)) = task_summary(&conn, task_id) {
                        let status = if task.status == "cancelled" { "cancelled" } else { "failed" };
                        report(progress, task_id, LIGHT_TASK_KIND, status, task.progress.unwrap_or(0.05), "terminal");
                    }
                }
            }
        }
        result
    }

    fn finish_speech_task(&self, media_id: &str, task_id: &str, message: Option<&'static str>, progress: Option<&dyn Fn(AnalysisProgress)>) -> MediaResult<MediaAnalysisAdminResult> {
        let task = {
            let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
            conn.execute("UPDATE media_tasks SET status='complete', progress=1, diagnostic_code=NULL, updated_at=?1 WHERE task_id=?2 AND status='analyzing'", params![self.now(), task_id]).map_err(|_| MediaError::write_failed())?;
            task_summary(&conn, task_id)?.ok_or_else(|| MediaError::new(DomainErrorCode::MediaNotFound, "analysis task was not found"))?
        };
        if task.status == "cancelled" { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled")); }
        report(progress, task_id, SPEECH_TASK_KIND, "complete", 1.0, "complete");
        Ok(MediaAnalysisAdminResult { ok: true, media_id: Some(media_id.to_string()), job_id: Some(task_id.to_string()), status: Some(task.status.clone()), task: Some(task), message: message.map(str::to_string) })
    }

    fn run_speech_task(&self, media_id: &str, call_ctx: &CallCtx, task_id: &str, create: bool, input: Option<&Value>, progress: Option<&dyn Fn(AnalysisProgress)>) -> MediaResult<MediaAnalysisAdminResult> {
        let media_ctx = media_call_ctx(call_ctx);
        self.check_call(&media_ctx)?;
        let now = self.now();
        let duration_ms = {
            let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
            self.get_asset(&conn, media_id)?.duration_ms
        };
        let range = analysis_range(input, duration_ms)?;
        let spec_hash = hash_text(&json!({ "kind": SPEECH_TASK_KIND, "mediaId": media_id, "range": range }).to_string());
        {
            let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
            if create {
                insert_queued_task(&conn, task_id, media_id, SPEECH_TASK_KIND, &spec_hash, &format!("speech_analysis:{task_id}"), &now)?;
            } else if !reset_task_for_retry(&conn, task_id, &now)? {
                let task = task_summary(&conn, task_id)?.ok_or_else(|| MediaError::new(DomainErrorCode::MediaNotFound, "analysis task was not found"))?;
                return Ok(result_from_task(media_id, task));
            }
        }
        let own = CancelSignal::new();
        self.active_analyses.lock().map_err(|_| MediaError::storage())?.insert(task_id.to_string(), own.clone());
        let _guard = ActiveAnalysisGuard { core: self, task_id: task_id.to_string() };
        let mut task_call = call_ctx.clone();
        task_call.signal = Some(match call_ctx.signal.as_ref() { Some(parent) => CancelSignal::any_of([parent.clone(), own.clone()]), None => own.clone() });
        let media_ctx = media_call_ctx(&task_call);
        {
            let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
            if !begin_task_running(&conn, task_id, &self.now())? {
                if task_is_cancelled(&conn, task_id)? { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled")); }
                let task = task_summary(&conn, task_id)?.ok_or_else(|| MediaError::new(DomainErrorCode::MediaNotFound, "analysis task was not found"))?;
                return Ok(result_from_task(media_id, task));
            }
        }
        report(progress, task_id, SPEECH_TASK_KIND, "analyzing", 0.05, "analyzing");
        let result = (|| -> MediaResult<MediaAnalysisAdminResult> {
            let (asset, stream, source) = {
                let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
                let asset = self.get_asset(&conn, media_id)?;
                let streams = self.load_streams(&conn, media_id)?;
                let Some(stream) = select_audio_stream(&streams) else { return Err(MediaError::new(DomainErrorCode::MediaUnavailable, "media has no audio stream to analyze")); };
                let source: Option<String> = conn.query_row("SELECT locator FROM media_sources WHERE media_id=?1 AND availability='available' ORDER BY last_seen_at DESC LIMIT 1", [media_id], |row| row.get(0)).optional().map_err(|_| MediaError::storage())?;
                let Some(source) = source else { return Err(MediaError::new(DomainErrorCode::MediaSourceNotFile, "original media source is unavailable")); };
                (asset, stream, source)
            };
            let speech = self.speech.clone().ok_or_else(|| MediaError::new(DomainErrorCode::MediaNotInstalled, "local speech analyzer is not configured or installed"))?;
            let identity = speech.identity();
            let cache_params = json!({
                "schemaVersion": 1, "mediaId": asset.media_id, "contentHash": asset.content_hash, "streamId": stream.stream_id, "range": range,
                "analyzerId": identity.analyzer_id, "analyzerVersion": identity.analyzer_version, "model": identity.model, "language": identity.language
            });
            let params_hash = hash_text(&cache_params.to_string());
            let run_id = format!("run_{}", &params_hash[..32]);
            {
                let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
                if self.completed_speech_audio(&conn, &asset, &stream, &identity, &run_id)?.is_some() {
                    drop(conn);
                    return self.finish_speech_task(media_id, task_id, Some("reused completed speech analysis"), progress);
                }
            }
            self.check_call(&media_ctx)?;
            let transcript = speech.transcribe(std::path::Path::new(&source), stream.stream_index, range, &media_ctx)?;
            self.check_call(&media_ctx)?;
            self.update_task_progress(task_id, 0.9);
            report(progress, task_id, SPEECH_TASK_KIND, "analyzing", 0.9, "commit");
            let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
            if self.completed_speech_audio(&conn, &asset, &stream, &identity, &run_id)?.is_some() {
                drop(conn);
                return self.finish_speech_task(media_id, task_id, Some("reused completed speech analysis"), progress);
            }
            let tx = conn.unchecked_transaction().map_err(|_| MediaError::write_failed())?;
            if task_is_cancelled(&tx, task_id)? { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled")); }
            self.commit_speech_transcript(&tx, &asset, &stream, range, &identity, &params_hash, &run_id, &transcript)?;
            tx.execute("UPDATE media_tasks SET status='complete', progress=1, diagnostic_code=NULL, updated_at=?1 WHERE task_id=?2 AND status='analyzing'", params![self.now(), task_id]).map_err(|_| MediaError::write_failed())?;
            tx.commit().map_err(|_| MediaError::write_failed())?;
            Ok(MediaAnalysisAdminResult { ok: true, media_id: Some(media_id.to_string()), job_id: Some(task_id.to_string()), status: Some("complete".into()), task: Some(MediaTaskSummary { job_id: task_id.to_string(), kind: SPEECH_TASK_KIND.into(), status: "complete".into(), progress: Some(1.0) }), message: None })
        })();
        match &result {
            Ok(_) => { report(progress, task_id, SPEECH_TASK_KIND, "complete", 1.0, "complete"); }
            Err(error) => {
                if let Ok(conn) = self.conn.lock() {
                    let _ = mark_task_failed(&conn, task_id, error, &self.now());
                    if let Ok(Some(task)) = task_summary(&conn, task_id) {
                        let status = if task.status == "cancelled" { "cancelled" } else { "failed" };
                        report(progress, task_id, SPEECH_TASK_KIND, status, task.progress.unwrap_or(0.05), "terminal");
                    }
                }
            }
        }
        result
    }

    fn finish_tag_task(&self, media_id: &str, task_id: &str, message: Option<&'static str>, progress: Option<&dyn Fn(AnalysisProgress)>) -> MediaResult<MediaAnalysisAdminResult> {
        let task = {
            let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
            conn.execute("UPDATE media_tasks SET status='complete', progress=1, diagnostic_code=NULL, updated_at=?1 WHERE task_id=?2 AND status='analyzing'", params![self.now(), task_id]).map_err(|_| MediaError::write_failed())?;
            task_summary(&conn, task_id)?.ok_or_else(|| MediaError::new(DomainErrorCode::MediaNotFound, "analysis task was not found"))?
        };
        if task.status == "cancelled" { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled")); }
        report(progress, task_id, TAG_TASK_KIND, "complete", 1.0, "complete");
        Ok(MediaAnalysisAdminResult { ok: true, media_id: Some(media_id.to_string()), job_id: Some(task_id.to_string()), status: Some(task.status.clone()), task: Some(task), message: message.map(str::to_string) })
    }

    /// Real tag target: prepares bounded input, delegates the classifier to the explicit host
    /// inference port, validates its identity/labels, and commits immutable evidence/coverage/run.
    /// No host port means an explicit failure, never fabricated labels. A completed identical run
    /// (same media content, stream, range and host analyzer identity) is reused without re-running
    /// the port; the host analyzer identity is expected to stay stable for one worker session.
    fn run_tag_task(&self, media_id: &str, call_ctx: &CallCtx, task_id: &str, create: bool, input: Option<&Value>, progress: Option<&dyn Fn(AnalysisProgress)>) -> MediaResult<MediaAnalysisAdminResult> {
        let media_ctx = media_call_ctx(call_ctx);
        self.check_call(&media_ctx)?;
        let now = self.now();
        let duration_ms = {
            let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
            self.get_asset(&conn, media_id)?.duration_ms
        };
        let range = analysis_range(input, duration_ms)?;
        let spec_hash = hash_text(&json!({ "kind": TAG_TASK_KIND, "mediaId": media_id, "range": range }).to_string());
        {
            let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
            if create {
                insert_queued_task(&conn, task_id, media_id, TAG_TASK_KIND, &spec_hash, &format!("tag_analysis:{task_id}"), &now)?;
            } else if !reset_task_for_retry(&conn, task_id, &now)? {
                let task = task_summary(&conn, task_id)?.ok_or_else(|| MediaError::new(DomainErrorCode::MediaNotFound, "analysis task was not found"))?;
                return Ok(result_from_task(media_id, task));
            }
        }
        let own = CancelSignal::new();
        self.active_analyses.lock().map_err(|_| MediaError::storage())?.insert(task_id.to_string(), own.clone());
        let _guard = ActiveAnalysisGuard { core: self, task_id: task_id.to_string() };
        let mut task_call = call_ctx.clone();
        task_call.signal = Some(match call_ctx.signal.as_ref() { Some(parent) => CancelSignal::any_of([parent.clone(), own.clone()]), None => own.clone() });
        let media_ctx = media_call_ctx(&task_call);
        {
            let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
            if !begin_task_running(&conn, task_id, &self.now())? {
                if task_is_cancelled(&conn, task_id)? { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled")); }
                let task = task_summary(&conn, task_id)?.ok_or_else(|| MediaError::new(DomainErrorCode::MediaNotFound, "analysis task was not found"))?;
                return Ok(result_from_task(media_id, task));
            }
        }
        report(progress, task_id, TAG_TASK_KIND, "analyzing", 0.05, "analyzing");
        let result = (|| -> MediaResult<MediaAnalysisAdminResult> {
            let (asset, stream, source) = {
                let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
                let asset = self.get_asset(&conn, media_id)?;
                let streams = self.load_streams(&conn, media_id)?;
                let Some(stream) = select_audio_stream(&streams) else { return Err(MediaError::new(DomainErrorCode::MediaUnavailable, "media has no audio stream to analyze")); };
                let source: Option<String> = conn.query_row("SELECT locator FROM media_sources WHERE media_id=?1 AND availability='available' ORDER BY last_seen_at DESC LIMIT 1", [media_id], |row| row.get(0)).optional().map_err(|_| MediaError::storage())?;
                let Some(source) = source else { return Err(MediaError::new(DomainErrorCode::MediaSourceNotFile, "original media source is unavailable")); };
                (asset, stream, source)
            };
            // Warm reuse: the analyzer identity observed from this host port earlier in the session
            // yields the same cache key before paying for another inference.
            let known = self.host_tag_identity.lock().map_err(|_| MediaError::storage())?.clone();
            if let Some(identity) = known {
                let (_, run_id) = tag_cache_keys(&asset.media_id, &asset.content_hash, &stream.stream_id, range, &identity);
                let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
                if completed_tag_run(&conn, media_id, &run_id)? {
                    drop(conn);
                    return self.finish_tag_task(media_id, task_id, Some("reused completed tag analysis"), progress);
                }
            }
            let port = self.host_infer.clone().filter(|port| port.supports(HostInferOperation::Classify)).ok_or_else(|| MediaError::new(DomainErrorCode::MediaNotInstalled, "host inference port is not configured for tag analysis"))?;
            self.check_call(&media_ctx)?;
            let infer_input = json!({
                "task": "media_tag", "schemaVersion": 1,
                "mediaId": asset.media_id, "contentHash": asset.content_hash,
                "hostPath": source, "streamIndex": stream.stream_index, "range": range,
            });
            let output = port.infer(HostInferCall { operation: HostInferOperation::Classify, input: infer_input, timeout_ms: Some(TAG_INFER_TIMEOUT_MS) }, &task_call)?;
            self.check_call(&media_ctx)?;
            let (identity, observations) = validate_tag_output(&output, range)?;
            {
                let mut memo = self.host_tag_identity.lock().map_err(|_| MediaError::storage())?;
                if memo.is_none() { *memo = Some(identity.clone()); }
            }
            let (params_hash, run_id) = tag_cache_keys(&asset.media_id, &asset.content_hash, &stream.stream_id, range, &identity);
            {
                let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
                if completed_tag_run(&conn, media_id, &run_id)? {
                    drop(conn);
                    return self.finish_tag_task(media_id, task_id, Some("reused completed tag analysis"), progress);
                }
            }
            self.check_call(&media_ctx)?;
            self.update_task_progress(task_id, 0.9);
            report(progress, task_id, TAG_TASK_KIND, "analyzing", 0.9, "commit");
            let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
            if completed_tag_run(&conn, media_id, &run_id)? {
                drop(conn);
                return self.finish_tag_task(media_id, task_id, Some("reused completed tag analysis"), progress);
            }
            let tx = conn.unchecked_transaction().map_err(|_| MediaError::write_failed())?;
            if task_is_cancelled(&tx, task_id)? { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled")); }
            let commit_now = self.now();
            let mut modality_ids: std::collections::BTreeMap<&'static str, Vec<String>> = std::collections::BTreeMap::new();
            for observation in &observations {
                let evidence_id = self.next_id("evd");
                let payload = json!({
                    "rawLabel": observation.label, "label": observation.label, "score": observation.score,
                    "confidenceCalibrated": false,
                    "analyzer": { "id": identity.id, "version": identity.version, "model": identity.model },
                    "window": { "startMs": range.start_ms, "endMs": range.end_ms },
                });
                let evidence = NewEvidence {
                    evidence_id: evidence_id.clone(), media_id: asset.media_id.clone(), stream_id: stream.stream_id.clone(),
                    modality: observation.modality.to_string(), kind: observation.kind.to_string(), timing_kind: "interval".into(),
                    at_ms: None, at_pts: None, at_frame_index: None, start_ms: Some(observation.start_ms), end_ms: Some(observation.end_ms),
                    tolerance_ms: None, payload, confidence: observation.score, basis: "inferred".into(),
                    analyzer_id: identity.id.clone(), analyzer_version: identity.version.clone(), analyzer_model: Some(identity.model.clone()),
                    run_id: run_id.clone(), params_hash: params_hash.clone(), created_at: commit_now.clone(),
                };
                self.insert_evidence_tx(&tx, &evidence)?;
                modality_ids.entry(observation.modality).or_default().push(evidence_id);
            }
            let strategy = format!("tag_window_sampled:host-infer-classifier@{}:model={}", identity.version, identity.model);
            for modality in ["audio_event", "music"] {
                let ids = modality_ids.get(modality).cloned().unwrap_or_default();
                let coverage = NewCoverage {
                    coverage_id: self.next_id("cov"), media_id: asset.media_id.clone(), stream_id: stream.stream_id.clone(),
                    coverage_kind: "sampled".into(), modality: modality.to_string(), start_ms: range.start_ms, end_ms: range.end_ms,
                    strategy: strategy.clone(), analyzer_id: identity.id.clone(), analyzer_version: identity.version.clone(),
                    evidence_ids: ids, updated_at: commit_now.clone(),
                };
                self.insert_coverage_tx(&tx, &coverage)?;
            }
            tx.execute("INSERT INTO media_analysis_runs(run_id,media_id,analyzer_id,analyzer_version,tier,status,evidence_count,error_code,params_hash,created_at) VALUES (?1,?2,?3,?4,'balanced','completed',?5,NULL,?6,?7)", params![run_id, asset.media_id, identity.id, identity.version, observations.len() as i64, params_hash, commit_now]).map_err(|_| MediaError::write_failed())?;
            tx.execute("UPDATE media_tasks SET status='complete', progress=1, diagnostic_code=NULL, updated_at=?1 WHERE task_id=?2 AND status='analyzing'", params![self.now(), task_id]).map_err(|_| MediaError::write_failed())?;
            tx.commit().map_err(|_| MediaError::write_failed())?;
            Ok(MediaAnalysisAdminResult { ok: true, media_id: Some(media_id.to_string()), job_id: Some(task_id.to_string()), status: Some("complete".into()), task: Some(MediaTaskSummary { job_id: task_id.to_string(), kind: TAG_TASK_KIND.into(), status: "complete".into(), progress: Some(1.0) }), message: None })
        })();
        match &result {
            Ok(_) => { report(progress, task_id, TAG_TASK_KIND, "complete", 1.0, "complete"); }
            Err(error) => {
                if let Ok(conn) = self.conn.lock() {
                    let _ = mark_task_failed(&conn, task_id, error, &self.now());
                    if let Ok(Some(task)) = task_summary(&conn, task_id) {
                        let status = if task.status == "cancelled" { "cancelled" } else { "failed" };
                        report(progress, task_id, TAG_TASK_KIND, status, task.progress.unwrap_or(0.05), "terminal");
                    }
                }
            }
        }
        result
    }
}

const TAG_CACHE_SCHEMA_VERSION: u32 = 1;

fn tag_cache_keys(media_id: &str, content_hash: &str, stream_id: &str, range: TimeRange, identity: &TagAnalyzerIdentity) -> (String, String) {
    let cache_params = json!({
        "schemaVersion": TAG_CACHE_SCHEMA_VERSION, "kind": TAG_TASK_KIND, "mediaId": media_id, "contentHash": content_hash,
        "streamId": stream_id, "range": range,
        "analyzerId": identity.id, "analyzerVersion": identity.version, "model": identity.model,
    });
    let params_hash = hash_text(&cache_params.to_string());
    let run_id = format!("run_{}", &params_hash[..32]);
    (params_hash, run_id)
}

fn completed_tag_run(conn: &Connection, media_id: &str, run_id: &str) -> MediaResult<bool> {
    let status: Option<String> = conn.query_row("SELECT status FROM media_analysis_runs WHERE run_id=?1 AND media_id=?2", params![run_id, media_id], |row| row.get(0)).optional().map_err(|_| MediaError::storage())?;
    Ok(status.as_deref() == Some("completed"))
}
