//! Pure sampling-plan helpers for the bounded reconnaissance deep module (Spec #55 / #57).
//!
//! #57 only ships the explicit minimal sampler: one audio window of at most eight seconds near
//! the range center (anchored to an existing sound-activity interval when available) and one
//! frame. The `MediaReconLimits` defaults already describe the versioned policy bounds that
//! later tickets (#58) implement; no hidden analyzer call or automatic expansion happens here.

use dsh_copilot_contracts::core::TimeRange;
use dsh_copilot_contracts::media::{MediaReconLimits, MediaReconSampled, MediaReconUsed, ReconAudioWindow};

pub const POLICY_VERSION: u32 = 1;
pub const MAX_AUDIO_MS: u64 = 30_000;
pub const MAX_AUDIO_WINDOWS: u32 = 3;
pub const MAX_FRAMES: u32 = 4;
pub const MAX_FRAME_PIXELS: u64 = 1_036_800;
pub const MAX_TOTAL_PIXELS: u64 = 4_147_200;
pub const MAX_WALL_MS: u64 = 60_000;
pub const MAX_ANALYZER_CALLS: u32 = 8;
pub const MAX_OBSERVATION_CHARS: u32 = 400;
pub const MAX_OBSERVATIONS: u32 = 20;
pub const MAX_TOTAL_CHARS: u32 = 4000;
pub const MAX_TAG_WINDOWS: u32 = 2;

/// Minimal explicit sampler (#57): at most one window and one frame. Never expanded implicitly.
pub const MINIMAL_AUDIO_WINDOW_MS: u64 = 8_000;
/// The single-frame extractor uses the same one-second inspect window shape as `media_inspect`.
pub const FRAME_WINDOW_MS: u64 = 1_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct AudioWindowPlan {
    pub start_ms: u64,
    pub end_ms: u64,
    pub reason: String,
}

impl AudioWindowPlan {
    pub fn duration_ms(&self) -> u64 { self.end_ms.saturating_sub(self.start_ms) }
    pub fn as_range(&self) -> TimeRange { TimeRange { start_ms: self.start_ms as i64, end_ms: self.end_ms as i64 } }
    pub fn to_contract(&self) -> ReconAudioWindow {
        ReconAudioWindow { start_ms: self.start_ms, end_ms: self.end_ms, reason: self.reason.clone() }
    }
    pub fn midpoint_ms(&self) -> u64 { self.start_ms + self.duration_ms() / 2 }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct FramePlan {
    pub at_ms: u64,
    /// Half-open one-shot extraction range (`[at, min(at + 1s, range.end))`).
    pub range: TimeRange,
    pub target_width: u64,
    pub target_height: u64,
}

impl FramePlan {
    pub fn pixels(&self) -> u64 { self.target_width.saturating_mul(self.target_height) }
}

/// Choose one bounded audio window inside `range`. The center of the range is the unanchored
/// default; existing `audio_activity` "sound" intervals are preferred when they can contain a
/// window without leaving the requested range. Start is clamped so the window never exceeds
/// either the range or the eight-second minimal budget.
pub(super) fn select_audio_window(range: TimeRange, sound_anchors: &[(u64, u64)]) -> AudioWindowPlan {
    let range_start = range.start_ms.max(0) as u64;
    let range_end = range.end_ms.max(range.start_ms + 1) as u64;
    let total = range_end.saturating_sub(range_start).max(1);
    let len = total.min(MINIMAL_AUDIO_WINDOW_MS).max(1);
    let latest_start = range_end.saturating_sub(len).max(range_start);
    let center_start = (range_start + (total - len) / 2).clamp(range_start, latest_start);
    let center_mid = center_start + len / 2;
    let mut start = center_start;
    let mut reason = "center".to_string();
    let mut best: Option<(u64, u64)> = None;
    for (anchor_start, anchor_end) in sound_anchors {
        let a_start = (*anchor_start).max(range_start);
        let a_end = (*anchor_end).min(range_end);
        if a_end <= a_start { continue; }
        // Anchor at the activity interval start when it fits; otherwise clamp to range end.
        let candidate = a_start.clamp(range_start, latest_start);
        let candidate_end = candidate + len;
        // Only anchor if the chosen window still overlaps the sound interval.
        if candidate_end <= a_start || candidate >= a_end { continue; }
        let a_mid = a_start + (a_end - a_start) / 2;
        let distance = center_mid.abs_diff(a_mid);
        if best.is_none_or(|(best_distance, _)| distance < best_distance) {
            best = Some((distance, candidate));
        }
    }
    if let Some((_, anchor_candidate)) = best {
        start = anchor_candidate;
        reason = "audio_activity".into();
    }
    AudioWindowPlan { start_ms: start, end_ms: start + len, reason }
}

/// One frame at the audio window midpoint, or at the range midpoint when there is no audio.
pub(super) fn select_frame(range: TimeRange, audio_window: Option<&AudioWindowPlan>) -> FramePlan {
    let range_start = range.start_ms.max(0) as u64;
    let range_end = range.end_ms.max(range.start_ms + 1) as u64;
    let at = match audio_window {
        Some(window) => window.midpoint_ms(),
        None => range_start + (range_end - range_start) / 2,
    };
    let at = at.clamp(range_start, range_end.saturating_sub(1));
    let end = (at + FRAME_WINDOW_MS).min(range_end).max(at + 1);
    FramePlan { at_ms: at, range: TimeRange { start_ms: at as i64, end_ms: end as i64 }, target_width: 0, target_height: 0 }
}

/// Fit a frame inside the per-frame pixel budget while preserving aspect ratio and never
/// upscaling beyond the source dimensions.
pub(super) fn fit_frame_dimensions(width: u64, height: u64) -> (u64, u64) {
    if width == 0 || height == 0 { return (0, 0); }
    if width.saturating_mul(height) <= MAX_FRAME_PIXELS { return (width, height); }
    let scale = (MAX_FRAME_PIXELS as f64 / (width as f64 * height as f64)).sqrt();
    let mut w = ((width as f64 * scale).floor() as u64).max(1).min(width);
    let mut h = ((height as f64 * scale).floor() as u64).max(1).min(height);
    while w.saturating_mul(h) > MAX_FRAME_PIXELS {
        if w >= h { w -= 1; } else { h -= 1; }
    }
    (w.max(1), h.max(1))
}

/// Truncate by Unicode scalar value (never bytes) and report whether anything was dropped.
/// No ellipsis is appended: the value never exceeds `max_chars` characters.
pub(super) fn truncate_chars(value: &str, max_chars: usize) -> (String, bool) {
    let mut chars = value.chars();
    let taken: String = chars.by_ref().take(max_chars).collect();
    let truncated = chars.next().is_some();
    (taken, truncated)
}

pub(super) fn limits(used: MediaReconUsed) -> MediaReconLimits {
    MediaReconLimits {
        policy_version: POLICY_VERSION,
        max_audio_ms: MAX_AUDIO_MS,
        max_audio_windows: MAX_AUDIO_WINDOWS,
        max_frames: MAX_FRAMES,
        max_frame_pixels: MAX_FRAME_PIXELS,
        max_total_pixels: MAX_TOTAL_PIXELS,
        max_wall_ms: MAX_WALL_MS,
        max_analyzer_calls: MAX_ANALYZER_CALLS,
        max_observation_chars: MAX_OBSERVATION_CHARS,
        max_observations: MAX_OBSERVATIONS,
        max_total_chars: MAX_TOTAL_CHARS,
        max_tag_windows: MAX_TAG_WINDOWS,
        used,
    }
}

pub(super) fn empty_used() -> MediaReconUsed {
    MediaReconUsed { audio_ms: 0, audio_windows: 0, frames: 0, total_pixels: 0, wall_ms: 0, analyzer_calls: 0, observations: 0, chars: 0 }
}

pub(super) fn sampled(audio_windows: Vec<ReconAudioWindow>, frame_times_ms: Vec<u64>, total_duration_ms: u64) -> MediaReconSampled {
    let sampled_audio_ms = audio_windows.iter().map(|window| window.end_ms.saturating_sub(window.start_ms)).sum();
    MediaReconSampled { audio_windows, frame_times_ms, sampled_audio_ms, total_duration_ms }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn minimal_window_is_bounded_at_eight_seconds_and_stays_near_the_center() {
        let range = TimeRange { start_ms: 0, end_ms: 60_000 };
        let window = select_audio_window(range, &[]);
        assert_eq!(window.start_ms, 26_000);
        assert_eq!(window.end_ms, 34_000);
        assert_eq!(window.reason, "center");
        assert!(window.duration_ms() <= MINIMAL_AUDIO_WINDOW_MS);
        let frame = select_frame(range, Some(&window));
        assert_eq!(frame.at_ms, 30_000);
        assert_eq!(frame.range, TimeRange { start_ms: 30_000, end_ms: 31_000 });
    }

    #[test]
    fn short_range_is_fully_covered_by_one_window_and_activity_anchors_are_preferred() {
        let short = TimeRange { start_ms: 0, end_ms: 2_000 };
        let window = select_audio_window(short, &[]);
        assert_eq!((window.start_ms, window.end_ms), (0, 2_000));
        let long = TimeRange { start_ms: 0, end_ms: 60_000 };
        let anchored = select_audio_window(long, &[(10_000, 15_000)]);
        assert_eq!(anchored.reason, "audio_activity");
        assert!(anchored.start_ms <= 10_000 && anchored.start_ms + anchored.duration_ms() > 10_000, "window overlaps the activity anchor");
        assert!(anchored.end_ms <= 34_000, "anchoring only shifts the center window within its local region");
        assert!(anchored.end_ms - anchored.start_ms <= 8_000);
        let clamped = select_audio_window(TimeRange { start_ms: 100, end_ms: 500 }, &[]);
        assert_eq!((clamped.start_ms, clamped.end_ms), (100, 500), "small ranges stay inside their bounds");
    }

    #[test]
    fn frame_dimensions_fit_the_pixel_budget_without_upscaling_and_text_truncation_is_unicode_scalar_safe() {
        assert_eq!(fit_frame_dimensions(160, 120), (160, 120));
        let (w, h) = fit_frame_dimensions(1920, 1080);
        assert!(w * h <= MAX_FRAME_PIXELS && w <= 1920 && h <= 1080 && w > 0 && h > 0);
        let (text, truncated) = truncate_chars("你好世界", 2);
        assert_eq!(text, "你好");
        assert!(truncated);
        let (same, not_truncated) = truncate_chars("ab", 2);
        assert_eq!(same, "ab");
        assert!(!not_truncated);
        let (bounded, _) = truncate_chars(&"x".repeat(500), MAX_OBSERVATION_CHARS as usize);
        assert_eq!(bounded.chars().count(), 400);
    }
}