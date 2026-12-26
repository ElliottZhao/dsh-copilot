//! Reconnaissance hard budgets and resource admission (Spec #55 / #58).
//!
//! Every numeric bound lives in the Rust worker. Caller/test configuration may only tighten a
//! bound; the ticket defaults are the absolute maxima. No automatic retry, model download or
//! cloud call is ever started by this module.

use std::path::PathBuf;

pub const POLICY_VERSION: u32 = 1;
pub const MAX_AUDIO_MS: u64 = 30_000;
pub const MAX_AUDIO_WINDOWS: u32 = 3;
pub const MAX_FRAMES: u32 = 4;
pub const MAX_FRAME_PIXELS: u64 = 1_036_800;
pub const MAX_TOTAL_PIXELS: u64 = 4_147_200;
pub const MAX_WALL_MS: u64 = 60_000;
pub const MAX_ANALYZER_CALLS: u32 = 8;
pub const MAX_OBSERVATIONS: u32 = 20;
pub const MAX_OBSERVATION_CHARS: u32 = 400;
pub const MAX_TOTAL_CHARS: u32 = 4_000;
pub const MAX_TAG_WINDOWS: u32 = 2;
/// `reconMaxRetries=0`: a failed or incomplete reconnaissance never retries automatically.
pub const MAX_RETRIES: u32 = 0;
/// Version of the per-owner turn/session quota policy below.
pub const QUOTA_POLICY_VERSION: u32 = 1;
/// Per-turn hard ceilings (Spec #55 / #60). Defaults may only be tightened.
pub const MAX_MEDIA_PER_TURN: u32 = 3;
pub const MAX_AUDIO_MS_PER_TURN: u64 = 60_000;
pub const MAX_FRAMES_PER_TURN: u32 = 8;
/// One accepted job per media by default; refresh attempts share this per-turn ceiling.
pub const MAX_JOBS_PER_TURN: u32 = 3;
/// Per-owner (principal) hard ceilings persisted in the worker ledger.
pub const MAX_AUDIO_MS_PER_SESSION: u64 = 180_000;
pub const MAX_FRAMES_PER_SESSION: u32 = 24;
pub const MAX_SPEECH_CALLS_PER_SESSION: u32 = 20;
pub const MAX_JOBS_PER_SESSION: u32 = 10;
/// Dedicated reconnaissance queue concurrency. Interactive speech reads never share this slot.
pub const GLOBAL_CONCURRENCY: u32 = 1;

/// Longest single audio window selected by the stratified planner (3 × 8s = 24s ≤ 30s).
pub const AUDIO_WINDOW_MS: u64 = 8_000;
/// A frame is extracted from a one-second point window, like `media_inspect`.
pub const FRAME_WINDOW_MS: u64 = 1_000;

/// Effective reconnaissance budget for one worker. `Default` is the versioned policy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReconBudget {
    pub max_audio_ms: u64,
    pub max_audio_windows: u32,
    pub max_frames: u32,
    pub max_frame_pixels: u64,
    pub max_total_pixels: u64,
    pub max_wall_ms: u64,
    pub max_analyzer_calls: u32,
    pub max_observations: u32,
    pub max_observation_chars: u32,
    pub max_total_chars: u32,
    pub max_tag_windows: u32,
    pub max_retries: u32,
    pub max_media_per_turn: u32,
    pub max_audio_ms_per_turn: u64,
    pub max_frames_per_turn: u32,
    pub max_jobs_per_turn: u32,
    pub max_audio_ms_per_session: u64,
    pub max_frames_per_session: u32,
    pub max_speech_calls_per_session: u32,
    pub max_jobs_per_session: u32,
}

impl Default for ReconBudget {
    fn default() -> Self {
        Self {
            max_audio_ms: MAX_AUDIO_MS,
            max_audio_windows: MAX_AUDIO_WINDOWS,
            max_frames: MAX_FRAMES,
            max_frame_pixels: MAX_FRAME_PIXELS,
            max_total_pixels: MAX_TOTAL_PIXELS,
            max_wall_ms: MAX_WALL_MS,
            max_analyzer_calls: MAX_ANALYZER_CALLS,
            max_observations: MAX_OBSERVATIONS,
            max_observation_chars: MAX_OBSERVATION_CHARS,
            max_total_chars: MAX_TOTAL_CHARS,
            max_tag_windows: MAX_TAG_WINDOWS,
            max_retries: MAX_RETRIES,
            max_media_per_turn: MAX_MEDIA_PER_TURN,
            max_audio_ms_per_turn: MAX_AUDIO_MS_PER_TURN,
            max_frames_per_turn: MAX_FRAMES_PER_TURN,
            max_jobs_per_turn: MAX_JOBS_PER_TURN,
            max_audio_ms_per_session: MAX_AUDIO_MS_PER_SESSION,
            max_frames_per_session: MAX_FRAMES_PER_SESSION,
            max_speech_calls_per_session: MAX_SPEECH_CALLS_PER_SESSION,
            max_jobs_per_session: MAX_JOBS_PER_SESSION,
        }
    }
}

impl ReconBudget {
    /// Clamp a configured budget to the hard policy maxima. This can only tighten limits.
    pub fn clamped(&self) -> Self {
        Self {
            max_audio_ms: self.max_audio_ms.min(MAX_AUDIO_MS),
            max_audio_windows: self.max_audio_windows.min(MAX_AUDIO_WINDOWS),
            max_frames: self.max_frames.min(MAX_FRAMES),
            max_frame_pixels: self.max_frame_pixels.min(MAX_FRAME_PIXELS),
            max_total_pixels: self.max_total_pixels.min(MAX_TOTAL_PIXELS),
            max_wall_ms: self.max_wall_ms.min(MAX_WALL_MS),
            max_analyzer_calls: self.max_analyzer_calls.min(MAX_ANALYZER_CALLS),
            max_observations: self.max_observations.min(MAX_OBSERVATIONS),
            max_observation_chars: self.max_observation_chars.min(MAX_OBSERVATION_CHARS),
            max_total_chars: self.max_total_chars.min(MAX_TOTAL_CHARS),
            max_tag_windows: self.max_tag_windows.min(MAX_TAG_WINDOWS),
            max_retries: self.max_retries.min(MAX_RETRIES),
            max_media_per_turn: self.max_media_per_turn.min(MAX_MEDIA_PER_TURN),
            max_audio_ms_per_turn: self.max_audio_ms_per_turn.min(MAX_AUDIO_MS_PER_TURN),
            max_frames_per_turn: self.max_frames_per_turn.min(MAX_FRAMES_PER_TURN),
            max_jobs_per_turn: self.max_jobs_per_turn.min(MAX_JOBS_PER_TURN),
            max_audio_ms_per_session: self.max_audio_ms_per_session.min(MAX_AUDIO_MS_PER_SESSION),
            max_frames_per_session: self.max_frames_per_session.min(MAX_FRAMES_PER_SESSION),
            max_speech_calls_per_session: self.max_speech_calls_per_session.min(MAX_SPEECH_CALLS_PER_SESSION),
            max_jobs_per_session: self.max_jobs_per_session.min(MAX_JOBS_PER_SESSION),
        }
    }
}

/// Durable reservation for one queued reconnaissance job. `jobs`/`media` are charged for the
/// accepted attempt; audio/frames/speech calls are released down to actual use on settlement.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ReconScopeReservation {
    pub scope_kind: String,
    pub scope_id: String,
    pub media_id: String,
    pub audio_ms: u64,
    pub frames: u64,
    pub speech_calls: u64,
    pub jobs: u64,
    pub media: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ReconReservation {
    pub turn: ReconScopeReservation,
    pub session: ReconScopeReservation,
}

/// Synchronous live free-VRAM source for analyzer admission. The production implementation uses
/// the same `SystemHardwareProbe` + `max_free_vram` reading as the worker's runtime supervisor.
pub trait VramProbe: Send + Sync {
    fn free_vram_bytes(&self) -> Option<u64>;
}

/// Production probe backed by `runtime::hardware::SystemHardwareProbe`.
pub struct SystemVramProbe {
    probe: crate::runtime::hardware::SystemHardwareProbe,
    data_dir: PathBuf,
    timeout_ms: u64,
}

impl SystemVramProbe {
    pub fn new(data_dir: impl Into<PathBuf>, timeout_ms: u64) -> Self {
        Self {
            probe: crate::runtime::hardware::SystemHardwareProbe::default(),
            data_dir: data_dir.into(),
            timeout_ms: timeout_ms.max(50),
        }
    }
}

impl VramProbe for SystemVramProbe {
    fn free_vram_bytes(&self) -> Option<u64> {
        use crate::runtime::hardware::{max_free_vram, HardwareProbe};
        self.probe.probe(&self.data_dir, self.timeout_ms).as_ref().and_then(max_free_vram)
    }
}

/// The existing admission formula: analyzer.requiredFreeVramBytes + config.speechMinFreeVramBytes.
/// There is intentionally no separate recon VRAM cap. Unknown/missing probes are treated as
/// insufficient by the caller.
pub fn vram_required(analyzer_required_free_vram_bytes: u64, speech_min_free_vram_bytes: u64) -> u64 {
    analyzer_required_free_vram_bytes.saturating_add(speech_min_free_vram_bytes)
}
