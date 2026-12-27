//! Pure stratified sampling-plan helpers for the bounded reconnaissance deep module (Spec #55 / #58).
//!
//! Audio windows are placed inside disjoint equal time strata (start / middle / end) and never
//! leave their stratum, so windows never overlap or repeat a sample. Existing structural evidence
//! anchors a sample when possible (`audio_activity` sound intervals, then `shot_cut` scene cuts);
//! otherwise the stratum center is used. Frames are spread across equal timeline quantiles, using
//! the in-bin `shot_cut` nearest the bin center when one exists. Every numeric bound is hard and
//! can only be tightened by worker configuration. This module only selects times/dimensions; it
//! never opens media or invokes an analyzer.

use dsh_copilot_contracts::core::TimeRange;
use dsh_copilot_contracts::media::{
    MediaReconLimits, MediaReconQuotaLimits, MediaReconQuotaSession, MediaReconQuotaTurn, MediaReconSampled,
    MediaReconUsed, ReconAudioWindow,
};

pub(super) use super::budget::*;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct AudioStratumPlan {
    pub index: usize,
    pub count: usize,
    pub start_ms: u64,
    pub end_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct AudioWindowPlan {
    pub start_ms: u64,
    pub end_ms: u64,
    /// `audio_activity`, `shot_cut` or `center`.
    pub reason: String,
    pub stratum: usize,
    pub strata: usize,
    /// Existing structural anchor bounds inside the stratum; `None` for a center window.
    pub anchor_start_ms: Option<u64>,
    pub anchor_end_ms: Option<u64>,
}

impl AudioWindowPlan {
    pub fn duration_ms(&self) -> u64 { self.end_ms.saturating_sub(self.start_ms) }
    pub fn as_range(&self) -> TimeRange { TimeRange { start_ms: self.start_ms as i64, end_ms: self.end_ms as i64 } }
    pub fn to_contract(&self) -> ReconAudioWindow {
        ReconAudioWindow { start_ms: self.start_ms, end_ms: self.end_ms, reason: self.reason.clone() }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct FramePlan {
    pub at_ms: u64,
    /// Half-open one-shot extraction range `[at, min(at + 1s, range.end))`.
    pub range: TimeRange,
    pub target_width: u64,
    pub target_height: u64,
    pub quantile: usize,
    pub quantiles: usize,
    /// `shot_cut` (nearest in-bin scene cut) or `center`.
    pub reason: String,
    pub anchor_ms: Option<u64>,
}

impl FramePlan {
    pub fn pixels(&self) -> u64 { self.target_width.saturating_mul(self.target_height) }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ReconPlan {
    /// The clamped effective budget (never above the hard policy maxima).
    pub budget: ReconBudget,
    pub range_start_ms: u64,
    pub range_end_ms: u64,
    pub strata: Vec<AudioStratumPlan>,
    pub audio_windows: Vec<AudioWindowPlan>,
    pub frames: Vec<FramePlan>,
    /// An audio stream exists, but the audio budget/config admitted no window at all.
    pub audio_budget_hit: bool,
    /// A video stream exists, but the frame/pixel budget/config admitted no usable frame at all.
    pub frames_budget_hit: bool,
}

/// Build a full-timeline stratified plan inside the clamped hard budget.
pub(super) fn build_plan(
    range: TimeRange,
    sound_anchors: &[(u64, u64)],
    shot_cuts: &[u64],
    has_audio: bool,
    video_dimensions: Option<(u64, u64)>,
    configured: &ReconBudget,
) -> ReconPlan {
    let budget = configured.clamped();
    let range_start = range.start_ms.max(0) as u64;
    let range_end = range.end_ms.max(range.start_ms + 1) as u64;
    let total = range_end.saturating_sub(range_start).max(1);

    let mut strata: Vec<AudioStratumPlan> = Vec::new();
    let mut audio_windows: Vec<AudioWindowPlan> = Vec::new();
    let mut audio_budget_hit = false;
    if has_audio {
        let natural_strata = (total.min(3) as usize).max(1);
        if budget.max_audio_windows == 0 || budget.max_audio_ms == 0 {
            audio_budget_hit = true;
        } else {
            let strata_count = natural_strata.min(budget.max_audio_windows as usize).max(1);
            let per_stratum_cap = budget.max_audio_ms / strata_count as u64;
            if per_stratum_cap == 0 { audio_budget_hit = true; }
            if (budget.max_audio_windows as usize) < natural_strata { audio_budget_hit = true; }
            for index in 0..strata_count {
                let start = range_start + (total * index as u64) / strata_count as u64;
                let end = range_start + (total * (index as u64 + 1)) / strata_count as u64;
                strata.push(AudioStratumPlan { index, count: strata_count, start_ms: start, end_ms: end });
                if per_stratum_cap == 0 || end <= start { continue; }
                let stratum_len = end - start;
                let default_len = AUDIO_WINDOW_MS.min(stratum_len);
                let len = default_len.min(per_stratum_cap);
                if len == 0 { continue; }
                if len < default_len { audio_budget_hit = true; }
                let latest_start = end - len;
                let anchor = sound_anchors
                    .iter()
                    .copied()
                    .filter(|(anchor_start, anchor_end)| *anchor_end > start && *anchor_start < end && *anchor_end > *anchor_start)
                    .min_by_key(|(anchor_start, anchor_end)| (*anchor_start, *anchor_end));
                let mut chosen: Option<(u64, u64, &'static str, Option<u64>, Option<u64>)> = None;
                if let Some((anchor_start, anchor_end)) = anchor {
                    let window_start = anchor_start.clamp(start, latest_start);
                    if window_start < anchor_end && window_start + len > anchor_start {
                        chosen = Some((window_start, window_start + len, "audio_activity", Some(anchor_start.max(start)), Some(anchor_end.min(end))));
                    }
                }
                if chosen.is_none() {
                    if let Some(cut) = shot_cuts.iter().copied().filter(|cut| *cut >= start && *cut < end).min() {
                        let window_start = cut.saturating_sub(len / 2).clamp(start, latest_start);
                        chosen = Some((window_start, window_start + len, "shot_cut", Some(cut), Some(cut)));
                    }
                }
                let (window_start, window_end, reason, anchor_start_ms, anchor_end_ms) = chosen.unwrap_or_else(|| {
                    let window_start = start + (stratum_len - len) / 2;
                    (window_start, window_start + len, "center", None, None)
                });
                audio_windows.push(AudioWindowPlan {
                    start_ms: window_start, end_ms: window_end, reason: reason.to_string(), stratum: index,
                    strata: strata_count, anchor_start_ms, anchor_end_ms,
                });
            }
            if audio_windows.is_empty() { audio_budget_hit = true; }
        }
    }

    let mut frames: Vec<FramePlan> = Vec::new();
    let mut frames_budget_hit = false;
    if let Some((source_width, source_height)) = video_dimensions {
        if source_width == 0 || source_height == 0 {
            // A video stream without dimensions is not a budget failure; it just cannot be planned.
        } else {
            let default_desired = (MAX_FRAMES as usize).min(total as usize);
            let default_per_frame_cap = MAX_FRAME_PIXELS.min(MAX_TOTAL_PIXELS / default_desired.max(1) as u64);
            let (default_width, default_height) = if default_desired == 0 || default_per_frame_cap == 0 {
                (0, 0)
            } else {
                fit_frame_dimensions(source_width, source_height, default_per_frame_cap)
            };
            let desired = (budget.max_frames as usize).min(MAX_FRAMES as usize).min(total as usize);
            if desired == 0 {
                frames_budget_hit = true;
            } else {
                if desired < default_desired { frames_budget_hit = true; }
                // Each frame gets an equal share of the total pixel budget, capped per frame. The
                // dimensions are fitted to that share preserving aspect ratio and never upscaled.
                let per_frame_cap = budget.max_frame_pixels.min(budget.max_total_pixels / desired as u64);
                let (target_width, target_height) = if per_frame_cap == 0 { (0, 0) } else { fit_frame_dimensions(source_width, source_height, per_frame_cap) };
                if target_width == 0 || target_height == 0 {
                    frames_budget_hit = true;
                } else {
                    if target_width.saturating_mul(target_height) < default_width.saturating_mul(default_height) {
                        frames_budget_hit = true;
                    }
                    for index in 0..desired {
                        let bin_start = range_start + (total * index as u64) / desired as u64;
                        let bin_end = (range_start + (total * (index as u64 + 1)) / desired as u64).max(bin_start + 1).min(range_end);
                        let center = bin_start + (bin_end - bin_start) / 2;
                        let nearest_cut = shot_cuts.iter().copied().filter(|cut| *cut >= bin_start && *cut < bin_end).min_by_key(|cut| cut.abs_diff(center));
                        let (at_ms, reason, anchor_ms) = match nearest_cut {
                            Some(cut) => (cut, "shot_cut", Some(cut)),
                            None => (center, "center", None),
                        };
                        let at_ms = at_ms.clamp(range_start, range_end.saturating_sub(1));
                        let end_ms = (at_ms + FRAME_WINDOW_MS).min(range_end).max(at_ms + 1);
                        frames.push(FramePlan {
                            at_ms, range: TimeRange { start_ms: at_ms as i64, end_ms: end_ms as i64 }, target_width, target_height,
                            quantile: index, quantiles: desired, reason: reason.to_string(), anchor_ms,
                        });
                    }
                }
            }
        }
    }

    ReconPlan { budget, range_start_ms: range_start, range_end_ms: range_end, strata, audio_windows, frames, audio_budget_hit, frames_budget_hit }
}

/// Fit a frame inside `max_pixels` preserving the source aspect ratio and never upscaling beyond
/// the source dimensions. Returns `(0, 0)` when the cap is too small to keep both dimensions
/// positive, so the caller treats the frame as budget-blocked instead of distorting it.
pub(super) fn fit_frame_dimensions(width: u64, height: u64, max_pixels: u64) -> (u64, u64) {
    if width == 0 || height == 0 || max_pixels == 0 { return (0, 0); }
    if width.saturating_mul(height) <= max_pixels { return (width, height); }
    let scale = (max_pixels as f64 / (width as f64 * height as f64)).sqrt();
    let mut w = (width as f64 * scale).floor() as u64;
    let mut h = (height as f64 * scale).floor() as u64;
    if w == 0 || h == 0 { return (0, 0); }
    w = w.min(width);
    h = h.min(height);
    while w.saturating_mul(h) > max_pixels {
        if w >= h { w -= 1; } else { h -= 1; }
        if w == 0 || h == 0 { return (0, 0); }
    }
    (w, h)
}

/// Truncate by Unicode scalar value (never bytes) and report whether anything was dropped.
/// No ellipsis is appended: the value never exceeds `max_chars` characters.
pub(super) fn truncate_chars(value: &str, max_chars: usize) -> (String, bool) {
    let mut chars = value.chars();
    let taken: String = chars.by_ref().take(max_chars).collect();
    let truncated = chars.next().is_some();
    (taken, truncated)
}

/// Contract limits for the effective (already clamped) budget plus actual usage.
pub(super) fn limits(budget: &ReconBudget, used: MediaReconUsed) -> MediaReconLimits {
    MediaReconLimits {
        policy_version: POLICY_VERSION,
        max_audio_ms: budget.max_audio_ms,
        max_audio_windows: budget.max_audio_windows,
        max_frames: budget.max_frames,
        max_frame_pixels: budget.max_frame_pixels,
        max_total_pixels: budget.max_total_pixels,
        max_wall_ms: budget.max_wall_ms,
        max_analyzer_calls: budget.max_analyzer_calls,
        max_observations: budget.max_observations,
        max_observation_chars: budget.max_observation_chars,
        max_total_chars: budget.max_total_chars,
        max_tag_windows: budget.max_tag_windows,
        max_retries: budget.max_retries,
        quota: Some(MediaReconQuotaLimits {
            turn: MediaReconQuotaTurn {
                audio_ms: budget.max_audio_ms_per_turn,
                frames: budget.max_frames_per_turn,
                jobs: budget.max_jobs_per_turn,
                media: budget.max_media_per_turn,
            },
            session: MediaReconQuotaSession {
                audio_ms: budget.max_audio_ms_per_session,
                frames: budget.max_frames_per_session,
                speech_calls: budget.max_speech_calls_per_session,
                jobs: budget.max_jobs_per_session,
            },
        }),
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

    fn range(end_ms: i64) -> TimeRange { TimeRange { start_ms: 0, end_ms } }

    #[test]
    fn long_range_gets_three_non_overlapping_windows_inside_the_audio_budget() {
        let plan = build_plan(range(75_000), &[], &[], true, Some((1280, 720)), &ReconBudget::default());
        assert_eq!(plan.audio_windows.len(), 3);
        assert_eq!(plan.strata.len(), 3);
        let total: u64 = plan.audio_windows.iter().map(AudioWindowPlan::duration_ms).sum();
        assert!(total <= MAX_AUDIO_MS);
        assert_eq!(total, 24_000);
        for pair in plan.audio_windows.windows(2) {
            assert!(pair[0].end_ms <= pair[1].start_ms, "windows never overlap: {:?} {:?}", pair[0], pair[1]);
        }
        assert!(plan.audio_windows[0].start_ms < 25_000);
        assert!(plan.audio_windows[1].start_ms >= 25_000 && plan.audio_windows[1].end_ms <= 50_000);
        assert!(plan.audio_windows[2].start_ms >= 50_000);
        assert!(plan.audio_windows.iter().all(|window| window.reason == "center"));
        assert!(!plan.audio_budget_hit);
    }

    #[test]
    fn short_range_is_split_into_three_disjoint_windows_covering_both_ends() {
        let plan = build_plan(range(2_064), &[], &[], true, None, &ReconBudget::default());
        assert_eq!(plan.audio_windows.len(), 3);
        assert_eq!(plan.audio_windows[0].start_ms, 0);
        assert_eq!(plan.audio_windows[2].end_ms, 2_064);
        for window in &plan.audio_windows { assert!(window.duration_ms() > 0); }
        for pair in plan.audio_windows.windows(2) { assert!(pair[0].end_ms <= pair[1].start_ms); }
        assert_eq!(plan.audio_windows.iter().map(AudioWindowPlan::duration_ms).sum::<u64>(), 2_064);
    }

    #[test]
    fn structural_anchors_are_preferred_inside_their_stratum() {
        let plan = build_plan(range(60_000), &[(10_000, 15_000)], &[36_000], true, None, &ReconBudget::default());
        let first = &plan.audio_windows[0];
        assert_eq!(first.reason, "audio_activity");
        assert!(first.start_ms <= 10_000 && first.end_ms > 10_000);
        assert!(first.start_ms >= 0 && first.end_ms <= 20_000);
        let second = &plan.audio_windows[1];
        assert_eq!(second.reason, "shot_cut");
        assert!(second.start_ms <= 36_000 && second.end_ms > 36_000);
        assert!(second.start_ms >= 20_000 && second.end_ms <= 40_000);
        let third = &plan.audio_windows[2];
        assert_eq!(third.reason, "center");
        let outside = build_plan(range(60_000), &[(0, 1_000), (59_000, 60_000)], &[1_000, 59_000], true, None, &ReconBudget::default());
        for (index, window) in outside.audio_windows.iter().enumerate() {
            assert_eq!(window.stratum, index);
            assert!(window.start_ms >= outside.strata[index].start_ms && window.end_ms <= outside.strata[index].end_ms);
        }
        assert_eq!(outside.audio_windows[1].reason, "center");
    }

    #[test]
    fn frames_spread_over_quantiles_prefer_scene_cuts_and_fit_the_pixel_budget() {
        let plan = build_plan(range(60_000), &[], &[7_000, 23_000], true, Some((1920, 1080)), &ReconBudget::default());
        assert_eq!(plan.frames.len(), 4);
        let times: Vec<u64> = plan.frames.iter().map(|frame| frame.at_ms).collect();
        for pair in times.windows(2) { assert!(pair[0] < pair[1]); }
        assert!(times[0] < 15_000 && times[3] > 45_000);
        assert_eq!(plan.frames[0].at_ms, 7_000);
        assert_eq!(plan.frames[1].at_ms, 23_000);
        assert_eq!(plan.frames[0].reason, "shot_cut");
        let mut total = 0u64;
        for frame in &plan.frames {
            assert!(frame.pixels() > 0 && frame.pixels() <= MAX_FRAME_PIXELS);
            assert!(frame.target_width <= 1920 && frame.target_height <= 1080);
            let ratio = frame.target_width as f64 / frame.target_height as f64;
            assert!((ratio - 1920.0 / 1080.0).abs() < 0.02, "aspect ratio preserved: {}x{}", frame.target_width, frame.target_height);
            assert_eq!(frame.range.start_ms, frame.at_ms as i64);
            assert!(frame.range.end_ms > frame.range.start_ms);
            total += frame.pixels();
        }
        assert!(total <= MAX_TOTAL_PIXELS);
        let small = build_plan(range(2_000), &[], &[], false, Some((160, 120)), &ReconBudget::default());
        assert_eq!(small.frames.len(), 4);
        assert!(small.frames.iter().all(|frame| frame.target_width == 160 && frame.target_height == 120), "never upscaled");
    }

    #[test]
    fn configured_limits_only_tighten_and_degenerate_budgets_block_sampling() {
        let defaults = ReconBudget::default();
        let raised = ReconBudget { max_audio_ms: 999_999, max_audio_windows: 99, max_frames: 99, max_frame_pixels: u64::MAX, max_total_pixels: u64::MAX, max_wall_ms: u64::MAX, max_analyzer_calls: 99, max_observations: 99, max_observation_chars: 9999, max_total_chars: 99_999, max_tag_windows: 99, max_retries: 9, max_media_per_turn: 99, max_audio_ms_per_turn: 999_999, max_frames_per_turn: 99, max_jobs_per_turn: 99, max_audio_ms_per_session: 999_999, max_frames_per_session: 99, max_speech_calls_per_session: 99, max_jobs_per_session: 99 };
        assert_eq!(raised.clamped(), defaults);
        let lowered = ReconBudget { max_audio_ms: 6_000, max_frames: 2, max_total_pixels: 500_000, ..ReconBudget::default() };
        let plan = build_plan(range(75_000), &[], &[], true, Some((1280, 720)), &lowered);
        assert_eq!(plan.audio_windows.len(), 3);
        assert!(plan.audio_windows.iter().all(|window| window.duration_ms() <= 2_000));
        assert!(plan.audio_windows.iter().map(AudioWindowPlan::duration_ms).sum::<u64>() <= 6_000);
        assert_eq!(plan.frames.len(), 2);
        assert!(plan.frames.iter().all(|frame| frame.pixels() <= 250_000 && frame.pixels() <= MAX_FRAME_PIXELS));
        let zero = ReconBudget { max_audio_windows: 0, max_frames: 0, ..ReconBudget::default() };
        let blocked = build_plan(range(10_000), &[], &[], true, Some((160, 120)), &zero);
        assert!(blocked.audio_windows.is_empty() && blocked.audio_budget_hit);
        assert!(blocked.frames.is_empty() && blocked.frames_budget_hit);
        let one_pixel = ReconBudget { max_frame_pixels: 1, ..ReconBudget::default() };
        let degenerate = build_plan(range(10_000), &[], &[], false, Some((160, 120)), &one_pixel);
        assert!(degenerate.frames.is_empty() && degenerate.frames_budget_hit);
        let (w, h) = fit_frame_dimensions(1920, 1080, MAX_FRAME_PIXELS);
        assert!(w > 0 && h > 0 && w * h <= MAX_FRAME_PIXELS && w <= 1920 && h <= 1080);
        assert_eq!(fit_frame_dimensions(160, 120, 1), (0, 0));
    }

    #[test]
    fn text_truncation_is_unicode_scalar_safe_and_never_exceeds_the_character_cap() {
        let (text, truncated) = truncate_chars("你好世界", 2);
        assert_eq!(text, "你好");
        assert!(truncated);
        let (same, not_truncated) = truncate_chars("ab", 2);
        assert_eq!(same, "ab");
        assert!(!not_truncated);
        let (bounded, cut) = truncate_chars(&"x".repeat(500), MAX_OBSERVATION_CHARS as usize);
        assert_eq!(bounded.chars().count(), 400);
        assert!(cut);
    }
}
