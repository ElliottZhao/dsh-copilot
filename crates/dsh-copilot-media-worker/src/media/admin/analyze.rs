//! Worker-owned analysis administration: real light structural re-analysis plus task state transitions. Targets whose inference adapters/executors are not configured are refused explicitly instead of pretending to queue work.

use std::path::PathBuf;

use dsh_copilot_contracts::core::CallCtx;
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::media::{
    MediaAnalysisAdminAction as Action, MediaAnalysisAdminRequest, MediaAnalysisAdminResult,
    MediaAnalysisTarget as Target, MediaCallCtx, MediaImageCapability, MediaTaskSummary,
};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

use super::super::types::{NewCoverage, NewEvidence};
use super::super::{hash_text, MediaCore, MediaError, MediaResult};

const LIGHT_TASK_KIND: &str = "light_analysis";

fn media_call_ctx(call: &CallCtx) -> MediaCallCtx {
    MediaCallCtx { call: call.clone(), turn_id: String::new(), inputs: Vec::new(), image_capability: MediaImageCapability::Unknown }
}

fn error_code_str(code: DomainErrorCode) -> String {
    serde_json::to_value(code).ok().and_then(|value| value.as_str().map(str::to_string)).unwrap_or_else(|| "MEDIA_ANALYSIS_FAILED".into())
}

fn task_summary(conn: &rusqlite::Connection, task_id: &str) -> MediaResult<Option<MediaTaskSummary>> {
    conn.query_row("SELECT task_id, kind, status, progress FROM media_tasks WHERE task_id=?1", [task_id], |row| Ok(MediaTaskSummary { job_id: row.get(0)?, kind: row.get(1)?, status: row.get(2)?, progress: Some(row.get(3)?) })).optional().map_err(|_| MediaError::storage())
}

impl MediaCore {
    /// MediaAdministration.analyze: rerun/cancel/resume with real task rows. Only the `light` structural analyzers are available in this worker slice.
    pub fn analyze_admin(&self, input: &MediaAnalysisAdminRequest, ctx: &CallCtx) -> MediaResult<MediaAnalysisAdminResult> {
        self.check_call(&media_call_ctx(ctx))?;
        match input.action {
            Action::Rerun => self.analysis_rerun(input, ctx),
            Action::Cancel => self.analysis_cancel(input),
            Action::Resume => self.analysis_resume(input, ctx),
        }
    }

    fn analysis_rerun(&self, input: &MediaAnalysisAdminRequest, ctx: &CallCtx) -> MediaResult<MediaAnalysisAdminResult> {
        let media_id = input.media_id.as_deref().ok_or_else(|| MediaError::invalid("mediaId is required for analyze rerun"))?;
        if input.target != Target::Light { return Err(MediaError::new(DomainErrorCode::MediaNotImplemented, "media analysis target is not configured in this worker")); }
        let task_id = self.next_id("tsk");
        self.run_light_task(media_id, ctx, &task_id, true)
    }

    fn analysis_cancel(&self, input: &MediaAnalysisAdminRequest) -> MediaResult<MediaAnalysisAdminResult> {
        let job_id = input.job_id.as_deref().ok_or_else(|| MediaError::invalid("jobId is required for analyze cancel"))?;
        let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
        let Some(task) = task_summary(&conn, job_id)? else { return Err(MediaError::new(DomainErrorCode::MediaNotFound, "analysis task was not found")); };
        let media_id: Option<String> = conn.query_row("SELECT media_id FROM media_tasks WHERE task_id=?1", [job_id], |row| row.get(0)).optional().map_err(|_| MediaError::storage())?.flatten();
        let terminal = matches!(task.status.as_str(), "complete" | "partial" | "failed" | "cancelled");
        if !terminal {
            conn.execute("UPDATE media_tasks SET status='cancelled', diagnostic_code='MEDIA_CANCELLED', updated_at=?1 WHERE task_id=?2", params![self.now(), job_id]).map_err(|_| MediaError::write_failed())?;
        }
        let task = task_summary(&conn, job_id)?.ok_or_else(|| MediaError::new(DomainErrorCode::MediaNotFound, "analysis task was not found"))?;
        Ok(MediaAnalysisAdminResult { ok: true, media_id, job_id: Some(job_id.to_string()), status: Some(task.status.clone()), task: Some(task), message: None })
    }

    fn analysis_resume(&self, input: &MediaAnalysisAdminRequest, ctx: &CallCtx) -> MediaResult<MediaAnalysisAdminResult> {
        let job_id = input.job_id.as_deref().ok_or_else(|| MediaError::invalid("jobId is required for analyze resume"))?;
        let (media_id, kind, status) = {
            let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
            let row: Option<(Option<String>, String, String)> = conn.query_row("SELECT media_id, kind, status FROM media_tasks WHERE task_id=?1", [job_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).optional().map_err(|_| MediaError::storage())?;
            match row { Some(value) => value, None => return Err(MediaError::new(DomainErrorCode::MediaNotFound, "analysis task was not found")), }
        };
        if kind != LIGHT_TASK_KIND { return Err(MediaError::new(DomainErrorCode::MediaNotImplemented, "resume requires an analysis executor for this target")); }
        let media_id = media_id.ok_or_else(|| MediaError::new(DomainErrorCode::MediaNotFound, "analysis task media was not found"))?;
        if status == "complete" {
            let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
            let task = task_summary(&conn, job_id)?.ok_or_else(|| MediaError::new(DomainErrorCode::MediaNotFound, "analysis task was not found"))?;
            return Ok(MediaAnalysisAdminResult { ok: true, media_id: Some(media_id), job_id: Some(job_id.to_string()), status: Some(task.status.clone()), task: Some(task), message: None });
        }
        self.run_light_task(&media_id, ctx, job_id, false)
    }

    fn run_light_task(&self, media_id: &str, call_ctx: &CallCtx, task_id: &str, create: bool) -> MediaResult<MediaAnalysisAdminResult> {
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
                conn.execute("INSERT INTO media_tasks(task_id, media_id, kind, status, spec_hash, idempotency_key, progress, diagnostic_code, created_at, updated_at) VALUES (?1,?2,?3,'analyzing',?4,?5,0,NULL,?6,?6)", params![task_id, media_id, LIGHT_TASK_KIND, hash_text(&format!("light_analysis:{media_id}")), format!("light_analysis:{task_id}"), now]).map_err(|_| MediaError::write_failed())?;
            } else {
                conn.execute("UPDATE media_tasks SET status='analyzing', progress=0, diagnostic_code=NULL, updated_at=?1 WHERE task_id=?2", params![now, task_id]).map_err(|_| MediaError::write_failed())?;
            }
        }
        let result = (|| -> MediaResult<MediaAnalysisAdminResult> {
            let locator = source_locator.ok_or_else(|| MediaError::new(DomainErrorCode::MediaSourceNotFile, "original media source is unavailable"))?;
            let path = PathBuf::from(locator);
            self.sidecar.probe(&path, &media_ctx)?;
            let mut evidence: Vec<NewEvidence> = Vec::new();
            let mut coverages: Vec<NewCoverage> = Vec::new();
            // run_id, analyzer_id, analyzer_version, status, evidence_count, error_code, params_hash
            let mut runs: Vec<(String, String, String, String, i64, Option<String>, String)> = Vec::new();
            let mut failures = 0u32;
            let now = self.now();
            for (stream_id, stream_index, kind) in &streams {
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
            {
                let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
                let tx = conn.unchecked_transaction().map_err(|_| MediaError::write_failed())?;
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
        if let Err(error) = &result {
            if let Ok(conn) = self.conn.lock() {
                let _ = conn.execute("UPDATE media_tasks SET status='failed', diagnostic_code=?1, updated_at=?2 WHERE task_id=?3", params![error_code_str(error.code), self.now(), task_id]);
            }
        }
        result
    }
}
