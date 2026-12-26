//! Worker-owned local speech inference adapter.
//!
//! The only production implementation shells out to the operator-installed, pinned whisper.cpp
//! CLI and model. No request field can provide a path or command: configuration is read once from
//! the worker environment owned by the host supervisor.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use dsh_copilot_contracts::core::TimeRange;
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::media::MediaCallCtx;
use serde_json::Value;

use super::error::{MediaError, MediaResult};
use super::sidecar::find_executable;

static NEXT_WORK_DIR: AtomicU64 = AtomicU64::new(1);

/// GPU headroom held by the bundled Whisper large-v3-turbo Q5_0 analyzer
/// (`analyzer.requiredFreeVramBytes`). It is added to `config.speechMinFreeVramBytes`
/// before any reconnaissance speech window is admitted; there is no separate recon VRAM cap.
pub const DEFAULT_SPEECH_REQUIRED_FREE_VRAM_BYTES: u64 = 1024 * 1024 * 1024;

/// Public analyzer identity recorded on evidence. It never contains a filesystem path or credential.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpeechAnalyzerIdentity {
    pub analyzer_id: String,
    pub analyzer_version: String,
    pub model: Option<String>,
    pub language: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranscriptSegment {
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranscriptResult {
    pub segments: Vec<TranscriptSegment>,
    pub language: Option<String>,
}

/// Speech recognition dependency of the media core. Production is [`WhisperCppTranscriber`];
/// deterministic adapters are allowed at contract-test seams, as with clocks and model ports.
pub trait SpeechTranscriber: Send + Sync {
    fn identity(&self) -> SpeechAnalyzerIdentity;
    fn transcribe(&self, path: &Path, stream_index: u32, range: TimeRange, ctx: &MediaCallCtx) -> MediaResult<TranscriptResult>;
    /// `analyzer.requiredFreeVramBytes`: GPU memory the analyzer itself needs before a call.
    /// Defaults to the pinned GPU Whisper route; CPU/custom adapters may override it with zero.
    fn required_free_vram_bytes(&self) -> u64 { DEFAULT_SPEECH_REQUIRED_FREE_VRAM_BYTES }
}

/// Real whisper.cpp CLI adapter. Configuration: DSH_MEDIA_WHISPER_CLI and DSH_MEDIA_WHISPER_MODEL
/// (or the same paths resolved from installed pinned runtime artifacts). Optional: _LANGUAGE,
/// _THREADS, _RESOURCE (cpu|gpu), _MODEL_ID. Only host environment controls these values.
pub struct WhisperCppTranscriber {
    executable: PathBuf,
    model_path: PathBuf,
    ffmpeg: Option<PathBuf>,
    work_root: PathBuf,
    model_id: String,
    language: String,
    threads: u32,
    use_cpu: bool,
    runtime_id: String,
}

impl WhisperCppTranscriber {
    pub fn from_env(data_dir: &Path, ffmpeg: Option<PathBuf>) -> Option<Self> {
        let executable = non_empty_env("DSH_MEDIA_WHISPER_CLI")?;
        let model_path = non_empty_env("DSH_MEDIA_WHISPER_MODEL")?;
        let model_id = non_empty_env("DSH_MEDIA_WHISPER_MODEL_ID").unwrap_or_else(|| "whisper-large-v3-turbo-q5_0".into());
        let runtime_id = non_empty_env("DSH_MEDIA_INFERENCE_RUNTIME").unwrap_or_else(|| "whisper-cpp".into());
        Self::new(data_dir, PathBuf::from(executable), PathBuf::from(model_path), ffmpeg, model_id, runtime_id)
    }

    /// Build from explicit host-owned paths. Missing/non-file paths leave speech unconfigured.
    pub fn new(data_dir: &Path, executable: PathBuf, model_path: PathBuf, ffmpeg: Option<PathBuf>, model_id: String, runtime_id: String) -> Option<Self> {
        if !executable.is_absolute() || !model_path.is_absolute() || !executable.is_file() || !model_path.is_file() { return None; }
        if model_id.is_empty() || model_id.len() > 128 || runtime_id.is_empty() || runtime_id.len() > 128 { return None; }
        let language = non_empty_env("DSH_MEDIA_WHISPER_LANGUAGE").unwrap_or_else(|| "auto".into());
        let language = if language.len() <= 32 { language } else { "auto".into() };
        let threads = non_empty_env("DSH_MEDIA_WHISPER_THREADS").and_then(|value| value.parse::<u32>().ok()).map(|value| value.clamp(1, 32)).unwrap_or(4);
        let use_cpu = non_empty_env("DSH_MEDIA_WHISPER_RESOURCE").is_some_and(|value| value.eq_ignore_ascii_case("cpu"));
        let ffmpeg = ffmpeg.filter(|candidate| candidate.is_absolute() && candidate.is_file()).or_else(|| find_executable("ffmpeg"));
        Some(Self { executable, model_path, ffmpeg, work_root: data_dir.join("cache").join("speech"), model_id, language, threads, use_cpu, runtime_id })
    }

    fn check_call(ctx: &MediaCallCtx) -> MediaResult<()> {
        if ctx.call.is_cancelled() { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled")); }
        if let Some(deadline) = ctx.call.deadline.as_deref() {
            if let Ok(at) = DateTime::parse_from_rfc3339(deadline) {
                if Utc::now() >= at.with_timezone(&Utc) { return Err(MediaError::new(DomainErrorCode::MediaTimeout, "media operation exceeded its deadline")); }
            }
        }
        Ok(())
    }

    fn run_process(&self, executable: &Path, args: &[std::ffi::OsString], ctx: &MediaCallCtx, timeout: Duration, max_output: usize, with_runtime_path: bool) -> MediaResult<ProcessOutput> {
        Self::check_call(ctx)?;
        let mut command = Command::new(executable);
        command.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        if with_runtime_path {
            if let Some(parent) = executable.parent() {
                let existing = std::env::var_os("PATH").unwrap_or_default();
                let paths = std::iter::once(parent.to_path_buf()).chain(std::env::split_paths(&existing));
                if let Ok(joined) = std::env::join_paths(paths) { command.env("PATH", joined); }
            }
        }
        #[cfg(windows)] { use std::os::windows::process::CommandExt; command.creation_flags(0x0800_0000); }
        let mut child = command.spawn().map_err(|_| MediaError::new(DomainErrorCode::MediaAnalysisFailed, "speech helper could not be started"))?;
        let stdout = child.stdout.take().ok_or_else(|| MediaError::new(DomainErrorCode::MediaInternalError, "speech helper pipes were unavailable"))?;
        let stderr = child.stderr.take().ok_or_else(|| MediaError::new(DomainErrorCode::MediaInternalError, "speech helper pipes were unavailable"))?;
        let (tx, rx) = mpsc::channel::<(u8, Vec<u8>)>();
        let overflow = Arc::new(AtomicBool::new(false));
        let tx_out = tx.clone(); let overflow_out = overflow.clone();
        let stdout_thread = std::thread::spawn(move || { let bytes = read_bounded(stdout, max_output, &overflow_out); let _ = tx_out.send((0, bytes)); });
        let overflow_err = overflow.clone();
        let stderr_thread = std::thread::spawn(move || { let bytes = read_bounded(stderr, max_output, &overflow_err); let _ = tx.send((1, bytes)); });
        let started = Instant::now();
        let deadline = ctx.call.deadline.as_deref().and_then(|value| DateTime::parse_from_rfc3339(value).ok()).map(|value| value.with_timezone(&Utc));
        let status = loop {
            if let Some(status) = child.try_wait().map_err(|_| MediaError::new(DomainErrorCode::MediaInternalError, "speech helper status was unavailable"))? { break status; }
            if overflow.load(Ordering::SeqCst) { let _ = child.kill(); let _ = child.wait(); return Err(MediaError::new(DomainErrorCode::MediaAnalysisFailed, "speech helper output exceeded the safety limit")); }
            if ctx.call.is_cancelled() { let _ = child.kill(); let _ = child.wait(); return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled")); }
            if started.elapsed() >= timeout || deadline.as_ref().is_some_and(|deadline| &Utc::now() >= deadline) { let _ = child.kill(); let _ = child.wait(); return Err(MediaError::new(DomainErrorCode::MediaTimeout, "speech helper exceeded its time budget")); }
            std::thread::sleep(Duration::from_millis(10));
        };
        let _ = stdout_thread.join(); let _ = stderr_thread.join();
        let mut stdout = Vec::new(); let mut stderr = Vec::new();
        while let Ok((channel, bytes)) = rx.try_recv() { if channel == 0 { stdout = bytes; } else { stderr = bytes; } }
        if overflow.load(Ordering::SeqCst) || stdout.len() > max_output || stderr.len() > max_output { return Err(MediaError::new(DomainErrorCode::MediaAnalysisFailed, "speech helper output exceeded the safety limit")); }
        if !status.success() { return Err(MediaError::new(DomainErrorCode::MediaAnalysisFailed, "speech helper could not process this media")); }
        Ok(ProcessOutput { stdout, stderr })
    }

    fn transcribe_inner(&self, path: &Path, stream_index: u32, range: TimeRange, ctx: &MediaCallCtx) -> MediaResult<TranscriptResult> {
        Self::check_call(ctx)?;
        let ffmpeg = self.ffmpeg.as_deref().ok_or_else(|| MediaError::new(DomainErrorCode::MediaUnavailable, "ffmpeg is not available for local speech extraction"))?;
        std::fs::create_dir_all(&self.work_root).map_err(|_| MediaError::new(DomainErrorCode::MediaAnalysisFailed, "speech work directory is unavailable"))?;
        let sequence = NEXT_WORK_DIR.fetch_add(1, Ordering::Relaxed);
        let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|value| value.as_nanos()).unwrap_or(0);
        let tmp_dir = self.work_root.join(format!("window-{}-{sequence}-{nonce}", std::process::id()));
        std::fs::create_dir(&tmp_dir).map_err(|_| MediaError::new(DomainErrorCode::MediaAnalysisFailed, "speech temporary directory is unavailable"))?;
        let result = (|| -> MediaResult<TranscriptResult> {
            let wav_path = tmp_dir.join("window.wav");
            let output_base = tmp_dir.join("whisper");
            let start_secs = range.start_ms as f64 / 1000.0;
            let duration_secs = (range.end_ms.saturating_sub(range.start_ms).max(1)) as f64 / 1000.0;
            let ffmpeg_args: Vec<std::ffi::OsString> = vec![
                "-hide_banner".into(), "-nostats".into(), "-nostdin".into(), "-v".into(), "error".into(), "-y".into(),
                "-ss".into(), format!("{start_secs:.3}").into(), "-t".into(), format!("{duration_secs:.3}").into(),
                "-i".into(), path.as_os_str().to_owned(), "-map".into(), format!("0:{stream_index}").into(), "-vn".into(),
                "-ac".into(), "1".into(), "-ar".into(), "16000".into(), "-c:a".into(), ["pcm", "s16le"].join("_").into(), wav_path.as_os_str().to_owned(),
            ];
            self.run_process(ffmpeg, &ffmpeg_args, ctx, Duration::from_secs(120), 64 * 1024, false)?;
            Self::check_call(ctx)?;
            let mut args: Vec<std::ffi::OsString> = vec![
                "-m".into(), self.model_path.as_os_str().to_owned(), "-f".into(), wav_path.as_os_str().to_owned(),
                "-l".into(), self.language.clone().into(), "-t".into(), self.threads.to_string().into(),
                "-oj".into(), "-of".into(), output_base.as_os_str().to_owned(),
            ];
            if self.use_cpu { args.push("--no-gpu".into()); }
            self.run_process(&self.executable, &args, ctx, Duration::from_secs(300), 1024 * 1024, true)?;
            Self::check_call(ctx)?;
            let json_path = output_base.with_extension("json");
            let metadata = std::fs::metadata(&json_path).map_err(|_| MediaError::new(DomainErrorCode::MediaAnalysisFailed, "speech helper produced no result file"))?;
            if metadata.len() == 0 || metadata.len() > 8 * 1024 * 1024 { return Err(MediaError::new(DomainErrorCode::MediaAnalysisFailed, "speech helper result is missing or too large")); }
            let raw = std::fs::read_to_string(&json_path).map_err(|_| MediaError::new(DomainErrorCode::MediaAnalysisFailed, "speech helper result could not be read"))?;
            let (segments, language) = parse_whisper_json(&raw, range)?;
            Ok(TranscriptResult { segments, language })
        })();
        let _ = std::fs::remove_dir_all(&tmp_dir);
        result
    }
}

impl SpeechTranscriber for WhisperCppTranscriber {
    fn identity(&self) -> SpeechAnalyzerIdentity {
        SpeechAnalyzerIdentity {
            analyzer_id: if self.runtime_id == "whisper-cpp" { "whisper-cpp".into() } else { format!("whisper-cpp:{}", self.runtime_id) },
            analyzer_version: "1".into(),
            model: Some(self.model_id.clone()),
            language: Some(self.language.clone()),
        }
    }

    fn transcribe(&self, path: &Path, stream_index: u32, range: TimeRange, ctx: &MediaCallCtx) -> MediaResult<TranscriptResult> {
        self.transcribe_inner(path, stream_index, range, ctx)
    }

    fn required_free_vram_bytes(&self) -> u64 { if self.use_cpu { 0 } else { DEFAULT_SPEECH_REQUIRED_FREE_VRAM_BYTES } }
}

fn non_empty_env(name: &str) -> Option<String> { std::env::var(name).ok().map(|value| value.trim().to_string()).filter(|value| !value.is_empty()) }

struct ProcessOutput { stdout: Vec<u8>, stderr: Vec<u8> }

fn read_bounded<R: Read>(mut reader: R, max_output: usize, overflow: &AtomicBool) -> Vec<u8> {
    let mut bytes = Vec::new(); let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(count) => { if bytes.len().saturating_add(count) > max_output { overflow.store(true, Ordering::SeqCst); break; } bytes.extend_from_slice(&chunk[..count]); }
        }
    }
    bytes
}

fn parse_clock_timestamp(raw: &str) -> Option<i64> {
    let parts: Vec<&str> = raw.trim().split(':').collect();
    if parts.len() != 3 { return None; }
    let hours = parts[0].parse::<i64>().ok()?;
    let minutes = parts[1].parse::<i64>().ok()?;
    let seconds = parts[2].replace(',', ".").parse::<f64>().ok()?;
    if hours < 0 || minutes < 0 || !(0.0..60.0).contains(&seconds) { return None; }
    Some((hours * 60 + minutes) * 60 * 1000 + (seconds * 1000.0).round() as i64)
}

/// Parse whisper.cpp `-oj` output. Window-relative offsets are mapped to canonical media milliseconds.
pub fn parse_whisper_json(raw: &str, range: TimeRange) -> MediaResult<(Vec<TranscriptSegment>, Option<String>)> {
    let document: Value = serde_json::from_str(raw).map_err(|_| MediaError::new(DomainErrorCode::MediaAnalysisFailed, "local speech helper returned malformed JSON"))?;
    let root = document.as_object().ok_or_else(|| MediaError::new(DomainErrorCode::MediaAnalysisFailed, "local speech helper returned an unexpected result"))?;
    let transcription = root.get("transcription").and_then(Value::as_array).ok_or_else(|| MediaError::new(DomainErrorCode::MediaAnalysisFailed, "local speech helper returned no transcription array"))?;
    if transcription.len() > 5000 { return Err(MediaError::new(DomainErrorCode::MediaAnalysisFailed, "local speech helper returned too many segments")); }
    let mut segments = Vec::new();
    for entry in transcription {
        let item = entry.as_object().ok_or_else(|| MediaError::new(DomainErrorCode::MediaAnalysisFailed, "local speech helper returned a malformed segment"))?;
        let offsets = item.get("offsets").and_then(Value::as_object);
        let mut from = offsets.and_then(|values| values.get("from")).and_then(Value::as_f64).filter(|value| value.is_finite()).map(|value| value.round() as i64);
        let mut to = offsets.and_then(|values| values.get("to")).and_then(Value::as_f64).filter(|value| value.is_finite()).map(|value| value.round() as i64);
        if from.is_none() || to.is_none() {
            let stamps = item.get("timestamps").and_then(Value::as_object);
            if from.is_none() { from = stamps.and_then(|values| values.get("from")).and_then(Value::as_str).and_then(parse_clock_timestamp); }
            if to.is_none() { to = stamps.and_then(|values| values.get("to")).and_then(Value::as_str).and_then(parse_clock_timestamp); }
        }
        let (Some(from), Some(to)) = (from, to) else { continue; };
        let text = item.get("text").and_then(Value::as_str).unwrap_or("").trim().to_string();
        if text.is_empty() { continue; }
        if text.chars().count() > 8000 { return Err(MediaError::new(DomainErrorCode::MediaAnalysisFailed, "local speech helper returned an overlong segment")); }
        let start_ms = (range.start_ms as i64 + from.max(0)).clamp(range.start_ms as i64, range.end_ms as i64) as u64;
        let end_ms = (range.start_ms as i64 + to.max(0)).clamp(range.start_ms as i64, range.end_ms as i64) as u64;
        if end_ms <= start_ms { continue; }
        segments.push(TranscriptSegment { start_ms, end_ms, text });
    }
    segments.sort_by(|left, right| left.start_ms.cmp(&right.start_ms).then_with(|| left.end_ms.cmp(&right.end_ms)));
    let language = root.get("result").and_then(Value::as_object).and_then(|result| result.get("language")).and_then(Value::as_str).filter(|value| !value.is_empty()).map(|value| value.chars().take(32).collect::<String>());
    Ok((segments, language))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whisper_json_is_clamped_to_the_requested_window_and_ignores_empty_text() {
        let raw = serde_json::json!({
            "transcription": [
                { "offsets": { "from": 250, "to": 1250 }, "text": "  hello world  " },
                { "offsets": { "from": 9000, "to": 12000 }, "text": "outside window" },
                { "offsets": { "from": 100, "to": 300 }, "text": "   " },
                { "timestamps": { "from": "00:00:01,500", "to": "00:00:02,000" }, "text": "timestamp form" }
            ],
            "result": { "language": "en" }
        }).to_string();
        let range = TimeRange { start_ms: 1000, end_ms: 3000 };
        let (segments, language) = parse_whisper_json(&raw, range).unwrap();
        assert_eq!(language.as_deref(), Some("en"));
        assert_eq!(segments, vec![
            TranscriptSegment { start_ms: 1250, end_ms: 2250, text: "hello world".into() },
            TranscriptSegment { start_ms: 2500, end_ms: 3000, text: "timestamp form".into() },
        ]);
    }

    #[test]
    fn malformed_or_oversized_whisper_json_is_a_stable_analysis_failure() {
        let range = TimeRange { start_ms: 0, end_ms: 2000 };
        assert_eq!(parse_whisper_json("not json", range).unwrap_err().code, DomainErrorCode::MediaAnalysisFailed);
        assert_eq!(parse_whisper_json("{\"transcription\":null}", range).unwrap_err().code, DomainErrorCode::MediaAnalysisFailed);
        let entries: Vec<Value> = (0..5001).map(|_| serde_json::json!({"offsets":{"from":0,"to":1},"text":"x"})).collect();
        let raw = serde_json::json!({"transcription":entries}).to_string();
        assert_eq!(parse_whisper_json(&raw, range).unwrap_err().code, DomainErrorCode::MediaAnalysisFailed);
    }
}
