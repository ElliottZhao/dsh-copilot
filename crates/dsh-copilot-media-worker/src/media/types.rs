use dsh_copilot_contracts::core::ArtifactRef;
use dsh_copilot_contracts::media::{MediaInspectResult, MediaSourceKind};
use serde_json::Value;

pub(super) struct AuthorizedSource {
    pub path: std::path::PathBuf,
    pub kind: MediaSourceKind,
    pub locator: String,
    pub attachment_id: Option<String>,
    pub display_name: Option<String>,
    pub size_bytes: u64,
    pub mtime_ms: Option<i64>,
}
impl AuthorizedSource {
    pub fn kind_str(&self) -> &'static str { match self.kind { MediaSourceKind::LocalPath => "local_path", MediaSourceKind::DshAttachment => "dsh_attachment" } }
}

#[derive(Clone)]
pub(super) struct AssetRow {
    pub media_id: String,
    pub content_hash: String,
    pub size_bytes: u64,
    pub duration_ms: i64,
    pub availability: String,
    pub availability_reason: Option<String>,
    pub updated_at: String,
}
pub(super) struct SourceCheck {
    pub source_id: String,
    pub locator: String,
    pub size_bytes: i64,
    pub mtime_ms: Option<i64>,
    pub availability: String,
}
#[derive(Clone)]
pub(super) struct StoredStream {
    pub stream_id: String,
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
pub(super) struct NewEvidence {
    pub evidence_id: String,
    pub media_id: String,
    pub stream_id: String,
    pub modality: String,
    pub kind: String,
    pub timing_kind: String,
    pub at_ms: Option<i64>,
    pub at_pts: Option<i64>,
    pub at_frame_index: Option<i64>,
    pub start_ms: Option<i64>,
    pub end_ms: Option<i64>,
    pub tolerance_ms: Option<i64>,
    pub payload: Value,
    pub confidence: f64,
    pub basis: String,
    pub analyzer_id: String,
    pub analyzer_version: String,
    pub analyzer_model: Option<String>,
    pub run_id: String,
    pub params_hash: String,
    pub created_at: String,
}
pub(super) struct NewCoverage {
    pub coverage_id: String,
    pub media_id: String,
    pub stream_id: String,
    pub coverage_kind: String,
    pub modality: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub strategy: String,
    pub analyzer_id: String,
    pub analyzer_version: String,
    pub evidence_ids: Vec<String>,
    pub updated_at: String,
}
pub(super) struct EvidenceRow {
    pub evidence_id: String,
    pub stream_id: String,
    pub modality: String,
    pub kind: String,
    pub timing_kind: String,
    pub at_ms: Option<i64>,
    pub start_ms: Option<i64>,
    pub end_ms: Option<i64>,
    pub payload_json: String,
}
#[derive(Clone)]
pub(super) struct CoverageRow {
    pub stream_id: String,
    pub modality: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub strategy: String,
}

pub enum EvidenceTiming { Point { at_ms: u64 }, Interval { start_ms: u64, end_ms: u64 } }

/// Analyzer-facing append request. Evidence has no edit or delete counterpart.
pub struct AppendEvidence {
    pub media_id: String,
    pub stream_id: String,
    pub modality: String,
    pub kind: String,
    pub timing: EvidenceTiming,
    pub text: Option<String>,
    pub payload: Value,
    pub confidence: f64,
    pub basis: String,
    pub analyzer_id: String,
    pub analyzer_version: String,
    pub analyzer_model: Option<String>,
    pub run_id: String,
    pub params_hash: String,
}

#[derive(Debug)]
pub struct ArtifactBytes {
    pub reference: ArtifactRef,
    pub bytes: Vec<u8>,
}

#[derive(Debug)]
pub struct InspectOutcome {
    pub result: MediaInspectResult,
    pub artifacts: Vec<ArtifactBytes>,
}
