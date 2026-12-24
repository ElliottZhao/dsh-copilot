use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::Arc;
use std::time::{Duration, Instant};

use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::media::MediaCallCtx;
use serde_json::{json, Value};

use super::error::{MediaError, MediaResult};

#[derive(Debug, Clone)]
pub(super) struct ProbedStream {
    pub stream_index: u32,
    pub kind: String,
    pub codec: String,
    pub width: Option<u64>,
    pub height: Option<u64>,
    pub is_default: bool,
    pub time_base_raw: String,
    pub start_pts: Option<i64>,
    pub metadata: Value,
}

#[derive(Debug, Clone)]
pub(super) struct ProbeOutput {
    pub duration_ms: i64,
    pub container: Value,
    pub streams: Vec<ProbedStream>,
}

pub(super) struct ActivityInterval { pub start_ms: i64, pub end_ms: i64, pub state: String }
pub(super) struct AudioActivity { pub intervals: Vec<ActivityInterval> }

pub(super) struct Sidecar { ffprobe: Option<PathBuf>, ffmpeg: Option<PathBuf> }

impl Sidecar {
    pub fn new(ffprobe: Option<PathBuf>, ffmpeg: Option<PathBuf>) -> Self {
        Self { ffprobe: ffprobe.or_else(|| find_executable("ffprobe")), ffmpeg: ffmpeg.or_else(|| find_executable("ffmpeg")) }
    }
    pub fn ffmpeg(&self) -> Option<&Path> { self.ffmpeg.as_deref() }
    pub fn ffprobe(&self) -> Option<&Path> { self.ffprobe.as_deref() }

    pub fn probe(&self, path: &Path, ctx: &MediaCallCtx) -> MediaResult<ProbeOutput> {
        let executable = self.ffprobe.as_deref().ok_or_else(|| MediaError::new(DomainErrorCode::MediaUnavailable, "ffprobe is not available"))?;
        let output = run_sidecar(executable, &["-v".into(), "error".into(), "-print_format".into(), "json".into(), "-show_format".into(), "-show_streams".into(), path.as_os_str().to_owned()], ctx, Duration::from_secs(30), 8 * 1024 * 1024)?;
        let root: Value = serde_json::from_slice(&output.stdout).map_err(|_| MediaError::new(DomainErrorCode::MediaProbeFailed, "ffprobe returned malformed metadata"))?;
        normalize_probe(&root)
    }

    pub fn audio_activity(&self, path: &Path, stream_index: u32, duration_ms: i64, ctx: &MediaCallCtx) -> MediaResult<AudioActivity> {
        let executable = self.ffmpeg.as_deref().ok_or_else(|| MediaError::new(DomainErrorCode::MediaUnavailable, "ffmpeg is not available"))?;
        let args: Vec<std::ffi::OsString> = vec!["-hide_banner".into(), "-nostats".into(), "-nostdin".into(), "-v".into(), "info".into(), "-i".into(), path.as_os_str().to_owned(), "-map".into(), format!("0:{stream_index}").into(), "-vn".into(), "-af".into(), "silencedetect=noise=-35dB:d=0.350".into(), "-f".into(), "null".into(), "-".into()];
        let output = run_sidecar(executable, &args, ctx, Duration::from_secs(120), 16 * 1024 * 1024)?;
        let stderr = String::from_utf8_lossy(&output.stderr);
        Ok(audio_activity_from_stderr(&stderr, duration_ms))
    }

    pub fn extract_frames(&self, path: &Path, stream_index: u32, range: dsh_copilot_contracts::core::TimeRange, fps: f64, target_width: u64, target_height: u64, crop: Option<&dsh_copilot_contracts::media::MediaInspectCrop>, output_dir: &Path, planned_frames: usize, ctx: &MediaCallCtx) -> MediaResult<()> {
        let executable = self.ffmpeg.as_deref().ok_or_else(|| MediaError::new(DomainErrorCode::MediaUnavailable, "ffmpeg is not available"))?;
        let start_secs = range.start_ms as f64 / 1000.0;
        let duration_secs = (range.end_ms - range.start_ms) as f64 / 1000.0;
        let mut filters: Vec<String> = Vec::new();
        if let Some(crop) = crop { filters.push(format!("crop={}:{}:{}:{}", crop.width, crop.height, crop.x, crop.y)); }
        filters.push(format!("fps={fps}"));
        filters.push(format!("scale={target_width}:{target_height}:flags=bicubic"));
        let pattern = output_dir.join("frame_%05d.jpg");
        let args: Vec<std::ffi::OsString> = vec!["-hide_banner".into(), "-nostats".into(), "-nostdin".into(), "-v".into(), "error".into(), "-y".into(), "-ss".into(), format!("{start_secs:.3}").into(), "-t".into(), format!("{duration_secs:.3}").into(), "-i".into(), path.as_os_str().to_owned(), "-map".into(), format!("0:{stream_index}").into(), "-vf".into(), filters.join(",").into(), "-an".into(), "-frames:v".into(), planned_frames.to_string().into(), "-q:v".into(), "2".into(), "-f".into(), "image2".into(), pattern.as_os_str().to_owned()];
        run_sidecar(executable, &args, ctx, Duration::from_secs(90), 4 * 1024 * 1024)?;
        Ok(())
    }

    pub fn shot_cuts(&self, path: &Path, stream_index: u32, duration_ms: i64, ctx: &MediaCallCtx) -> MediaResult<Vec<i64>> {
        let executable = self.ffmpeg.as_deref().ok_or_else(|| MediaError::new(DomainErrorCode::MediaUnavailable, "ffmpeg is not available"))?;
        let args: Vec<std::ffi::OsString> = vec!["-hide_banner".into(), "-nostats".into(), "-nostdin".into(), "-v".into(), "info".into(), "-i".into(), path.as_os_str().to_owned(), "-map".into(), format!("0:{stream_index}").into(), "-an".into(), "-vf".into(), "select='gt(scene,0.3)',showinfo".into(), "-f".into(), "null".into(), "-".into()];
        let output = run_sidecar(executable, &args, ctx, Duration::from_secs(120), 16 * 1024 * 1024)?;
        let stderr = String::from_utf8_lossy(&output.stderr);
        let mut cuts: Vec<i64> = Vec::new();
        for line in stderr.lines() {
            if !line.contains("Parsed_showinfo") { continue; }
            let Some(index) = line.find("pts_time:") else { continue; };
            let Some(seconds) = line[index + "pts_time:".len()..].trim_start().split_whitespace().next().and_then(|value| value.parse::<f64>().ok()) else { continue; };
            if !seconds.is_finite() { continue; }
            let ms = (seconds * 1000.0).round() as i64;
            if ms >= 0 && ms < duration_ms { cuts.push(ms); }
        }
        cuts.sort(); cuts.dedup();
        Ok(cuts)
    }
}

pub(super) fn find_executable(name: &str) -> Option<PathBuf> {
    let env_path = std::env::var_os("PATH")?;
    let raw = env_path.to_string_lossy();
    let split = if cfg!(windows) { if raw.contains(';') { ';' } else { ':' } } else { ':' };
    let names = if cfg!(windows) && !name.to_ascii_lowercase().ends_with(".exe") { vec![format!("{name}.exe"), name.to_string()] } else { vec![name.to_string()] };
    for dir in raw.split(split) {
        let mut dir = dir.trim().to_string();
        if dir.starts_with('"') && dir.ends_with('"') && dir.len() >= 2 { dir = dir[1..dir.len()-1].to_string(); }
        if cfg!(windows) {
            let bytes = dir.as_bytes();
            if bytes.len() >= 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b'/' { dir = format!("{}:\\{}", (bytes[1] as char).to_ascii_uppercase(), dir[3..].replace('/', "\\")); }
        }
        if dir.is_empty() { continue; }
        for candidate_name in &names {
            let candidate = Path::new(&dir).join(candidate_name);
            if candidate.is_absolute() && candidate.is_file() { return Some(candidate); }
        }
    }
    None
}

struct CommandOutput { stdout: Vec<u8>, stderr: Vec<u8> }

fn run_sidecar(executable: &Path, args: &[std::ffi::OsString], ctx: &MediaCallCtx, timeout: Duration, max_output: usize) -> MediaResult<CommandOutput> {
    if ctx.call.is_cancelled() { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled")); }
    let mut command = Command::new(executable);
    command.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)] { use std::os::windows::process::CommandExt; command.creation_flags(0x0800_0000); }
    let mut child = command.spawn().map_err(|_| MediaError::new(DomainErrorCode::MediaUnavailable, "media sidecar is not available"))?;
    let stdout = child.stdout.take().ok_or_else(|| MediaError::new(DomainErrorCode::MediaInternalError, "media sidecar pipes were unavailable"))?;
    let stderr = child.stderr.take().ok_or_else(|| MediaError::new(DomainErrorCode::MediaInternalError, "media sidecar pipes were unavailable"))?;
    let (tx, rx) = mpsc::channel::<(u8, Vec<u8>)>();
    let overflow = Arc::new(AtomicBool::new(false));
    let tx_out = tx.clone();
    let overflow_out = overflow.clone();
    let stdout_thread = std::thread::spawn(move || { let bytes = read_bounded(stdout, max_output, &overflow_out); let _ = tx_out.send((0, bytes)); });
    let overflow_err = overflow.clone();
    let stderr_thread = std::thread::spawn(move || { let bytes = read_bounded(stderr, max_output, &overflow_err); let _ = tx.send((1, bytes)); });
    let started = Instant::now();
    let deadline = ctx.call.deadline.as_deref().and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok()).map(|value| value.with_timezone(&chrono::Utc));
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|_| MediaError::new(DomainErrorCode::MediaInternalError, "media sidecar status was unavailable"))? { break status; }
        if overflow.load(Ordering::SeqCst) { let _ = child.kill(); let _ = child.wait(); return Err(MediaError::new(DomainErrorCode::MediaInternalError, "media sidecar output exceeded the safety limit")); }
        if ctx.call.is_cancelled() { let _ = child.kill(); let _ = child.wait(); return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled")); }
        if started.elapsed() >= timeout || deadline.as_ref().is_some_and(|deadline| &chrono::Utc::now() >= deadline) { let _ = child.kill(); let _ = child.wait(); return Err(MediaError::new(DomainErrorCode::MediaTimeout, "media sidecar exceeded its time budget")); }
        std::thread::sleep(Duration::from_millis(10));
    };
    let _ = stdout_thread.join();
    let _ = stderr_thread.join();
    let mut stdout = Vec::new(); let mut stderr = Vec::new();
    while let Ok((channel, bytes)) = rx.try_recv() { if channel == 0 { stdout = bytes; } else { stderr = bytes; } }
    if overflow.load(Ordering::SeqCst) || stdout.len() > max_output || stderr.len() > max_output { return Err(MediaError::new(DomainErrorCode::MediaInternalError, "media sidecar output exceeded the safety limit")); }
    if !status.success() { return Err(MediaError::new(DomainErrorCode::MediaProbeFailed, "media sidecar could not process this media")); }
    Ok(CommandOutput { stdout, stderr })
}

/// Read a child pipe incrementally and never buffer more than `max_output` bytes. Setting `overflow`
/// tells the supervisor loop to kill the child instead of letting it block forever on a full pipe.
fn read_bounded<R: Read>(mut reader: R, max_output: usize, overflow: &AtomicBool) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(count) => {
                if bytes.len().saturating_add(count) > max_output { overflow.store(true, Ordering::SeqCst); break; }
                bytes.extend_from_slice(&chunk[..count]);
            }
        }
    }
    bytes
}

fn seconds_to_ms(value: Option<&Value>) -> Option<i64> {
    match value {
        Some(Value::String(text)) => text.trim().parse::<f64>().ok().map(|seconds| (seconds * 1000.0).round() as i64),
        Some(Value::Number(number)) => number.as_f64().map(|seconds| (seconds * 1000.0).round() as i64),
        _ => None,
    }
}
fn integer(value: Option<&Value>) -> Option<i64> {
    match value {
        Some(Value::Number(number)) => number.as_i64().or_else(|| number.as_f64().map(|number| number.round() as i64)),
        Some(Value::String(text)) => text.trim().parse::<i64>().ok().or_else(|| text.trim().parse::<f64>().ok().map(|number| number.round() as i64)),
        _ => None,
    }
}
fn ratio_text(text: &str) -> Option<f64> {
    let text = text.trim();
    let (a, b) = text.split_once('/')?;
    let a = a.parse::<f64>().ok()?; let b = b.parse::<f64>().ok()?;
    if b == 0.0 { return None; }
    Some(a / b)
}
fn text(value: Option<&Value>) -> Option<String> { value?.as_str().filter(|text| !text.is_empty()).map(str::to_string) }

pub(super) fn normalize_probe(root: &Value) -> MediaResult<ProbeOutput> {
    let format = root.get("format").and_then(Value::as_object).ok_or_else(|| MediaError::new(DomainErrorCode::MediaUnsupportedFormat, "file does not contain a recognizable media container"))?;
    let duration_ms = seconds_to_ms(format.get("duration")).ok_or_else(|| MediaError::new(DomainErrorCode::MediaUnsupportedFormat, "media has no usable duration"))?;
    if duration_ms <= 0 { return Err(MediaError::new(DomainErrorCode::MediaUnsupportedFormat, "media has no usable duration")); }
    let raw_streams = root.get("streams").and_then(Value::as_array).cloned().unwrap_or_default();
    if raw_streams.is_empty() { return Err(MediaError::new(DomainErrorCode::MediaUnsupportedFormat, "file contains no usable media streams")); }
    let mut streams = Vec::new();
    for stream in raw_streams.iter().filter_map(Value::as_object) {
        let Some(index) = integer(stream.get("index")).filter(|value| *value >= 0) else { continue; };
        let kind = match text(stream.get("codec_type")).as_deref() { Some("audio") => "audio", Some("video") => "video", Some("subtitle") => "subtitle", Some("data") => "data", Some("attachment") => "attachment", _ => "unknown" }.to_string();
        let codec = text(stream.get("codec_name")).unwrap_or_else(|| "unknown".into());
        let width = integer(stream.get("width")).filter(|value| *value > 0).map(|value| value as u64);
        let height = integer(stream.get("height")).filter(|value| *value > 0).map(|value| value as u64);
        let is_default = stream.get("disposition").and_then(|disposition| disposition.get("default")).and_then(Value::as_i64) == Some(1);
        let time_base_raw = text(stream.get("time_base")).unwrap_or_else(|| "1/1000".into());
        if !time_base_raw.contains('/') { return Err(MediaError::new(DomainErrorCode::MediaUnsupportedFormat, "media stream has an invalid timebase")); }
        let avg = text(stream.get("avg_frame_rate")); let nominal = text(stream.get("r_frame_rate"));
        let (vfr, vfr_reason) = match (avg.as_deref().and_then(ratio_text), nominal.as_deref().and_then(ratio_text)) {
            (Some(a), Some(b)) if a > 0.0 && b > 0.0 => { if (a - b).abs() > a.max(b) * 0.001 { (Some(true), Some("avg_frame_rate differs from r_frame_rate")) } else { (Some(false), Some("avg_frame_rate equals r_frame_rate")) } }
            _ => (None, None),
        };
        let metadata = json!({
            "streamIndex": index, "kind": kind, "codec": codec, "codecLongName": text(stream.get("codec_long_name")),
            "timeBaseRaw": time_base_raw, "timeBase": parse_time_base(&time_base_raw),
            "startPts": integer(stream.get("start_pts")), "startTimeMs": seconds_to_ms(stream.get("start_time")),
            "durationMs": seconds_to_ms(stream.get("duration")), "durationTicks": integer(stream.get("duration_ts")),
            "nbFrames": integer(stream.get("nb_frames")), "avgFrameRate": avg, "rFrameRate": nominal,
            "vfr": vfr, "vfrReason": vfr_reason, "width": width, "height": height,
            "sampleRate": integer(stream.get("sample_rate")), "channels": integer(stream.get("channels")), "isDefault": is_default,
        });
        streams.push(ProbedStream { stream_index: index as u32, kind, codec, width, height, is_default, time_base_raw, start_pts: integer(stream.get("start_pts")), metadata });
    }
    if streams.is_empty() { return Err(MediaError::new(DomainErrorCode::MediaUnsupportedFormat, "file contains no usable media streams")); }
    let container = json!({
        "formatName": text(format.get("format_name")).unwrap_or_else(|| "unknown".into()),
        "formatLongName": text(format.get("format_long_name")),
        "startMs": seconds_to_ms(format.get("start_time")).unwrap_or(0),
        "bitRate": integer(format.get("bit_rate")),
    });
    Ok(ProbeOutput { duration_ms, container, streams })
}

fn parse_time_base(raw: &str) -> Value {
    let parts: Vec<&str> = raw.split('/').collect();
    if parts.len() == 2 { if let (Ok(n), Ok(d)) = (parts[0].parse::<i64>(), parts[1].parse::<i64>()) { if d > 0 { return json!({"raw": raw, "numerator": n, "denominator": d}); } } }
    json!({"raw": raw, "numerator": 1, "denominator": 1000})
}

fn audio_activity_from_stderr(stderr: &str, duration_ms: i64) -> AudioActivity {
    let mut silence: Vec<(i64, i64)> = Vec::new();
    let mut pending: Option<f64> = None;
    for line in stderr.lines() {
        if let Some(index) = line.find("silence_start:") {
            let value = line[index + "silence_start:".len()..].trim_start().split_whitespace().next().unwrap_or("").parse::<f64>().ok();
            if value.is_some() { pending = value; }
        }
        if let Some(index) = line.find("silence_end:") {
            let end = line[index + "silence_end:".len()..].trim_start().split_whitespace().next().unwrap_or("").parse::<f64>().ok();
            if let (Some(start), Some(end)) = (pending.take(), end) {
                let start_ms = ((start * 1000.0).round() as i64).clamp(0, duration_ms);
                let end_ms = ((end * 1000.0).round() as i64).clamp(0, duration_ms);
                if end_ms > start_ms { silence.push((start_ms, end_ms)); }
            }
        }
    }
    if let Some(start) = pending { let start_ms = ((start * 1000.0).round() as i64).clamp(0, duration_ms); if duration_ms > start_ms { silence.push((start_ms, duration_ms)); } }
    silence.sort();
    let mut merged: Vec<(i64, i64)> = Vec::new();
    for (start, end) in silence { if let Some(last) = merged.last_mut() { if start <= last.1 { last.1 = last.1.max(end); continue; } } merged.push((start, end)); }
    let mut sound: Vec<(i64, i64)> = Vec::new(); let mut cursor = 0i64;
    for (start, end) in &merged { if *start > cursor { sound.push((cursor, *start)); } cursor = cursor.max(*end); }
    if cursor < duration_ms { sound.push((cursor, duration_ms)); }
    let mut intervals: Vec<ActivityInterval> = merged.into_iter().map(|(a, b)| ActivityInterval { start_ms: a, end_ms: b, state: "silence".into() }).chain(sound.into_iter().map(|(a, b)| ActivityInterval { start_ms: a, end_ms: b, state: "sound".into() })).collect();
    intervals.sort_by_key(|interval| (interval.start_ms, interval.end_ms));
    AudioActivity { intervals }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sidecar_reader_stops_at_the_output_limit_instead_of_buffering_unbounded_output() {
        let overflow = AtomicBool::new(false);
        let bytes = read_bounded(std::io::Cursor::new(vec![b'x'; 4096]), 1024, &overflow);
        assert!(bytes.len() <= 1024);
        assert!(overflow.load(Ordering::SeqCst));
        let overflow = AtomicBool::new(false);
        let bytes = read_bounded(std::io::Cursor::new(vec![b'y'; 512]), 1024, &overflow);
        assert_eq!(bytes.len(), 512);
        assert!(!overflow.load(Ordering::SeqCst));
    }
}
