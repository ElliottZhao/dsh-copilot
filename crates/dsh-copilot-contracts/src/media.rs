//! Host-agnostic media use cases, administration, internal reconnaissance, and wire DTOs.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::core::{ArtifactRef, CallCtx, TimeRange};
use crate::error::DomainErrorInfo;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaSearchMode {
    Lexical,
    Hybrid,
    Semantic,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaInspectModality {
    Frames,
    Audio,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaImageCapability {
    Supported,
    Unsupported,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaInputKind {
    LocalPath,
    DshAttachment,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaInputGrant {
    pub kind: MediaInputKind,
    pub locator: String,
    pub host_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub declared_bytes: Option<u64>,
}

/// Host-resolved live session lineage. Constructed only by the host adapter from live Session/agent
/// state; a fork or resume gets a new opaque instance id. Never taken from tool arguments.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaCallLineage {
    pub session_id: String,
    pub instance_id: String,
    pub origin: MediaLineageOrigin,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaLineageOrigin {
    Fresh,
    Fork,
    Resume,
    Subagent,
}

/// Host-issued media call context; grants are only from current-turn user-provided inputs.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaCallCtx {
    #[serde(flatten)]
    pub call: CallCtx,
    pub turn_id: String,
    pub inputs: Vec<MediaInputGrant>,
    pub image_capability: MediaImageCapability,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lineage: Option<MediaCallLineage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum MediaSourceRequest {
    LocalPath { locator: String },
    DshAttachment { attachment_id: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaOpenRequest {
    pub source: MediaSourceRequest,
    /// Explicit bounded reconnaissance request (Spec #55 / #57). Omitted or false keeps the
    /// structural-only behavior; this is not an alias of any confirmation flag.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recon: Option<bool>,
    /// Host-attested per-call opt-out (Spec #64): comes only from the host's own user/session
    /// preference seam, never from model tool arguments. It skips both automatic and explicit
    /// reconnaissance for this call and is stronger than the saved user preference.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recon_opt_out: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaIndexingState {
    pub state: String,
    pub heavy_analysis: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaTaskSummary {
    pub job_id: String,
    pub kind: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaCoverageSummary {
    pub audio_ms: u64,
    pub speech_ms: u64,
    pub tag_ms: u64,
    pub speaker_ms: u64,
    pub video_ms: u64,
    pub coverage_unknown: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaOpenStatus {
    Opened,
    Existing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaSourceKind {
    LocalPath,
    DshAttachment,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaOpenResult {
    pub media_id: String,
    pub status: MediaOpenStatus,
    pub content_hash: String,
    pub size_bytes: u64,
    pub duration_ms: u64,
    pub deduplicated: bool,
    pub source_kind: MediaSourceKind,
    pub indexing: MediaIndexingState,
    pub coverage_unknown: bool,
    pub notice: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reconnaissance: Option<MediaReconnaissance>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recon_job_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaOverviewRequest {
    pub media_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub range: Option<TimeRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<MediaOverviewLevel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirm: Option<bool>,
    /// Explicit bounded reconnaissance request. Omitted or false does not run reconnaissance;
    /// never an alias of `confirm`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recon: Option<bool>,
    /// Host-attested per-call opt-out (Spec #64). Skips both automatic and explicit reconnaissance.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recon_opt_out: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaOverviewLevel {
    Brief,
    Standard,
    Detailed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaAnalysisPresence {
    NotAnalyzed,
    Available,
    Partial,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaOverviewResult {
    pub media_id: String,
    pub duration_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub range: Option<TimeRange>,
    pub coverage: MediaCoverageSummary,
    pub semantic_status: MediaAnalysisPresence,
    pub structural_status: MediaAnalysisPresence,
    pub tasks: Vec<MediaTaskSummary>,
    pub next: Vec<String>,
    pub notice: String,
    /// Present only when reconnaissance was explicitly requested and produced structured data.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reconnaissance: Option<MediaReconnaissance>,
    /// Durable job id for the reconnaissance that produced (or is producing) this result.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recon_job_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaSearchRequest {
    pub media_id: String,
    pub query: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub range: Option<TimeRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modalities: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaker_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_chars: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<MediaSearchMode>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaSearchHit {
    pub evidence_id: String,
    pub modality: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream_id: Option<String>,
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
    pub score: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaker_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream_index: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub excerpt_truncated: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub match_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matched_terms: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matched_term_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phrase_match: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lexical_score: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub semantic_score: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub semantic_cosine: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub basis: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaker: Option<MediaSearchSpeakerAnnotation>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaSearchStatus {
    Ok,
    NoHits,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaSearchResult {
    pub media_id: String,
    pub status: MediaSearchStatus,
    pub hits: Vec<MediaSearchHit>,
    pub total: u32,
    pub returned: u32,
    pub truncated: bool,
    pub effective_mode: MediaSearchMode,
    pub degraded: Vec<String>,
    pub notice: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub range: Option<TimeRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limits: Option<MediaSearchLimits>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested: Option<MediaSearchRequested>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coverage: Option<MediaSearchCoverage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coverage_statement: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coverage_unknown: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaker_coverage: Option<MediaSearchCoverage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaker_coverage_statement: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<MediaSearchIndexInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retrieval: Option<MediaSearchRetrieval>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embedding_index: Option<MediaEmbeddingIndexInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaSearchCoverageGap {
    pub stream_id: String,
    pub stream_index: u32,
    pub start_ms: u64,
    pub end_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaSearchCoverageStream {
    pub stream_id: String,
    pub stream_index: u32,
    pub stream_kind: String,
    pub codec: String,
    pub status: String,
    pub covered: Vec<TimeRange>,
    pub gaps: Vec<TimeRange>,
    pub covered_ms: u64,
    pub gap_ms: u64,
    pub indexed_evidence_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaSearchCoverage {
    pub range: TimeRange,
    pub modalities: Vec<String>,
    pub status: String,
    pub complete: bool,
    pub covered_ms: u64,
    pub gap_ms: u64,
    pub gaps: Vec<MediaSearchCoverageGap>,
    pub streams: Vec<MediaSearchCoverageStream>,
    pub index_scope: String,
    pub note: String,
    pub coverage_unknown: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaSearchIndexInfo {
    pub builder_id: String,
    pub builder_version: String,
    pub schema_version: u32,
    pub tokenizer_id: String,
    pub tokenizer_version: String,
    pub model: Option<String>,
    pub state: String,
    pub rebuilt: bool,
    pub rebuild_reason: Option<String>,
    pub indexed_documents: u32,
    pub built_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaSearchWeights {
    pub lexical: f64,
    pub semantic: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaEmbeddingModelInfo {
    pub id: String,
    pub version: String,
    pub model: String,
    pub model_version: String,
    pub model_sha256: Option<String>,
    pub dimension: u32,
    pub text_version: String,
    pub dtype: String,
    pub provider: String,
    pub backend: String,
    pub batch_size: u32,
    pub embedding_key: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaEmbeddingIndexInfo {
    pub index_id: String,
    pub index_version: String,
    pub schema_version: u32,
    pub embedding_key: String,
    pub state: String,
    pub rebuilt: bool,
    pub rebuild_reason: Option<String>,
    pub expected_documents: u32,
    pub indexed_documents: u32,
    pub embedded_now: u32,
    pub reused_documents: u32,
    pub batch_size: Option<u32>,
    pub built_at: Option<String>,
    pub model: Option<MediaEmbeddingModelInfo>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaSearchRetrieval {
    pub requested_mode: MediaSearchMode,
    pub effective_mode: MediaSearchMode,
    pub degraded: bool,
    pub degraded_reasons: Vec<String>,
    pub query_embedded: bool,
    pub lexical_candidates: u32,
    pub semantic_candidates: u32,
    pub merged_candidates: u32,
    pub weights: Option<MediaSearchWeights>,
    pub min_cosine: Option<f64>,
    pub embedding: Option<MediaEmbeddingModelInfo>,
    pub embedding_index: Option<MediaEmbeddingIndexInfo>,
    pub note: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaSearchLimits {
    pub items: u32,
    pub default_items: u32,
    pub max_items: u32,
    pub max_chars: u32,
    pub used_chars: u32,
    pub excerpt_max_chars: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaSearchRequested {
    pub media_id: String,
    pub query: String,
    pub range: TimeRange,
    pub modalities: Option<Vec<String>>,
    pub speaker_id: Option<String>,
    pub label: Option<String>,
    pub limit: u32,
    pub max_chars: u32,
    pub mode: MediaSearchMode,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaSearchSpeakerAnnotation {
    pub status: String,
    pub speaker_id: Option<String>,
    pub speaker_ids: Vec<String>,
    pub method: Option<String>,
    pub confidence: Option<f64>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaReadRequest {
    pub media_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub range: Option<TimeRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modalities: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_chars: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirm: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaReadItem {
    pub evidence_id: String,
    pub modality: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream_id: Option<String>,
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaker_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaReadStatus {
    Ok,
    Gap,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaReadResult {
    pub media_id: String,
    pub status: MediaReadStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub range: Option<TimeRange>,
    pub items: Vec<MediaReadItem>,
    pub total: u32,
    pub returned: u32,
    pub truncated: bool,
    pub next_cursor: Option<String>,
    pub coverage: MediaCoverageSummary,
    pub notice: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaInspectCrop {
    pub x: i64,
    pub y: i64,
    pub width: u64,
    pub height: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaInspectRequest {
    pub media_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub range: Option<TimeRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modalities: Option<Vec<MediaInspectModality>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fps: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crop: Option<MediaInspectCrop>,
    /// Host-owned two-phase delivery: when true the worker records the request as pending coverage until the host confirms or rejects what it attached.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub defer_delivery: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaInspectFrame {
    pub index: u32,
    pub at_ms: u64,
    pub width: u64,
    pub height: u64,
    pub artifact: ArtifactRef,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaInspectAudioSegment {
    pub evidence_id: String,
    pub stream_index: u32,
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaInspectAudio {
    pub stream_index: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    pub segments: Vec<MediaInspectAudioSegment>,
    pub analyzer_id: String,
    pub analyzer_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub reused: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaInspectStatus {
    Ok,
    Partial,
    Gap,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaImageDelivery {
    Images,
    TextDegraded,
    NotRequested,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaInspectResult {
    pub media_id: String,
    pub status: MediaInspectStatus,
    pub range: TimeRange,
    pub frames: Vec<MediaInspectFrame>,
    pub missing: Vec<String>,
    pub image_delivery: MediaImageDelivery,
    pub reused: bool,
    pub notice: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio: Option<MediaInspectAudio>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MediaRuntimeAdminAction {
    Status,
    Download,
    RetryDownload,
    CancelDownload,
    SelectTier,
    SelectRuntime,
    RemoveArtifact,
    RemoveAllArtifacts,
    SmokeTest,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaRuntimeStatus {
    pub generated_at: String,
    pub ready: bool,
    pub degraded: Vec<String>,
    pub selected_tier: String,
    pub selected_runtime: String,
    pub installed_artifacts: Vec<String>,
    pub speech_available: bool,
    pub tag_available: bool,
    pub semantic_search_available: bool,
    pub notice: String,
    /// Optional worker-produced presentation detail for host Settings; domain callers never require it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<Value>,
    /// Live reconnaissance preference/effective state (Spec #64). Filled by the worker when the
    /// status comes from `media.admin.runtime`; omitted by older/standalone constructions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recon: Option<MediaReconRuntimeState>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MediaReconAdminAction {
    Status,
    SetPreference,
    Cancel,
}

/// Host-only reconnaissance administration request (Spec #64). Never a model-facing tool.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaReconAdminRequest {
    pub action: MediaReconAdminAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_id: Option<String>,
}

/// Worker-owned live reconnaissance state: saved user preference, host publication gate and the
/// resulting effective default. `reason` explains why the effective default is off.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaReconRuntimeState {
    pub preference: bool,
    pub gate_passed: bool,
    pub effective_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<MediaReconReason>,
    pub active_jobs: u32,
    pub queued_jobs: u32,
}

/// Result of a host-only reconnaissance administration action.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaReconAdminResult {
    pub ok: bool,
    pub preference: bool,
    pub gate_passed: bool,
    pub effective_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<MediaReconReason>,
    pub active_jobs: u32,
    pub queued_jobs: u32,
    pub cancelled_job_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaRuntimeAdminRequest {
    pub action: MediaRuntimeAdminAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirmed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tier_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaIndexKind {
    Search,
    Embedding,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaIndexAdminAction {
    Status,
    Rebuild,
    Drop,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaIndexAdminRequest {
    pub media_id: String,
    pub index: MediaIndexKind,
    pub action: MediaIndexAdminAction,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaIndexAdminResult {
    pub ok: bool,
    pub media_id: String,
    pub index: MediaIndexKind,
    pub action: MediaIndexAdminAction,
    pub state: String,
    pub rebuilt: bool,
    pub dropped: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaAnalysisAdminAction {
    Rerun,
    Cancel,
    Resume,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaAnalysisTarget {
    Light,
    Speakers,
    Tags,
    Speech,
    Diarization,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaAnalysisAdminRequest {
    pub action: MediaAnalysisAdminAction,
    pub target: MediaAnalysisTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaAnalysisAdminResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<MediaTaskSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Shared worker-to-host progress payload for a running analysis task (emitted as a credited
/// worker job event when the host supplies a job id). The TypeScript callback type mirrors it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaAnalysisProgress {
    pub task_id: String,
    pub kind: String,
    pub status: String,
    pub progress: f64,
    pub stage: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MediaMaintenanceAdminAction {
    RunMaintenance,
    MaintenanceStatus,
    Purge,
    Delete,
    RefreshSource,
    RefreshSources,
    ConsistencyCheck,
    ConsistencyRepair,
    ListTasks,
    ListCleanupAudit,
    MigrationStatus,
    SourceState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaMaintenanceAdminRequest {
    pub action: MediaMaintenanceAdminAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dry_run: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaMaintenanceAdminResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tasks: Option<Vec<MediaTaskSummary>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audit: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report: Option<Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MediaMusicAdminAction {
    RegisterWork,
    RegisterRecording,
    LinkRecording,
    ExportDomain,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaMusicAdminRequest {
    pub action: MediaMusicAdminAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaMusicAdminResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub export: Option<Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaInspectDeliveryAction {
    Confirm,
    Reject,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaInspectDeliveryAdminRequest {
    pub action: MediaInspectDeliveryAction,
    pub request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivered: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaInspectDeliveryAdminResult {
    pub ok: bool,
    pub request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<crate::error::DomainErrorCode>,
}

/// Operations a durable media access grant can authorize (Spec #55 / #56).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaGrantOp {
    Overview,
    Read,
    Search,
    Inspect,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaGrantScope {
    Interactive,
    Job,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaAccessAdminAction {
    List,
    Grant,
    Revoke,
}

/// Host-only access-grant administration. Not a model tool: `grant` is the explicit opt-in plus
/// re-grant path for a new session lineage; `revoke` invalidates a live grant; `list` projects
/// path-free grant metadata.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaAccessAdminRequest {
    pub action: MediaAccessAdminAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grant_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub principal_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<MediaLineageOrigin>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ops: Option<Vec<MediaGrantOp>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_ms: Option<u64>,
}

/// Opaque, path-free projection of one durable access grant (interactive or job-scoped).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaAccessGrantSummary {
    pub grant_id: String,
    pub scope: MediaGrantScope,
    pub principal_id: String,
    pub session_id: String,
    pub instance_id: String,
    pub lineage_origin: MediaLineageOrigin,
    pub media_id: String,
    pub source_id: String,
    pub content_hash: String,
    pub ops: Vec<MediaGrantOp>,
    pub issued_at: String,
    pub renewed_at: String,
    pub expires_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaAccessAdminResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grants: Option<Vec<MediaAccessGrantSummary>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grant: Option<MediaAccessGrantSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked: Option<u32>,
}

/// Field-level provenance for every displayable recon string: system-authored text (notice) or
/// untrusted media-derived text (transcripts, labels and future OCR/subtitle clues).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaReconProvenance {
    System,
    UntrustedMedia,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaReconStatus {
    Queued,
    Complete,
    Partial,
    Running,
    Unavailable,
    DeferredBudget,
}

/// All eight observation kinds are reserved now so later tickets only add behavior.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaReconObservationKind {
    Transcript,
    Frame,
    FrameObservation,
    SubtitleText,
    OcrText,
    AudioTag,
    Scene,
    Speaker,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaReconBasis {
    Observed,
    Inferred,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaReconVerification {
    AudioConfirmed,
    FrameConfirmed,
    Unconfirmed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaReconSourceStream {
    Audio,
    Video,
    Subtitle,
    Metadata,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaReconReason {
    ExplicitRequest,
    Automatic,
    GateUnavailable,
    Disabled,
    OptedOut,
    TextOnly,
    NoAudio,
    NoVideo,
    AnalyzerUnavailable,
    ImageNotPermitted,
    VramInsufficient,
    TurnQuota,
    SessionQuota,
    BudgetExhausted,
    Cancelled,
    Timeout,
    SourceStale,
    AnalysisFailed,
    WorkerRestart,
    Partial,
}

/// Displayable recon text with explicit provenance. Free-text summaries are intentionally absent:
/// the main agent writes any overview from these structured observations.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaReconText {
    pub value: String,
    pub provenance: MediaReconProvenance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaReconObservation {
    pub observation_id: String,
    pub kind: MediaReconObservationKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<MediaReconText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<MediaReconText>,
    pub evidence_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_id: Option<String>,
    pub basis: MediaReconBasis,
    pub analyzer: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    pub source_stream: MediaReconSourceStream,
    pub verification: MediaReconVerification,
}

impl MediaReconObservation {
    /// Coverage modality this observation kind may ever contribute to. `subtitle_text` and
    /// `ocr_text` are separate text clues (never transcripts) and map to `subtitle` / `ocr`,
    /// never `speech`. Inferred labels/scene/speaker descriptions do not create coverage here.
    pub fn coverage_modality(&self) -> Option<&'static str> {
        match self.kind {
            MediaReconObservationKind::Transcript => Some("speech"),
            MediaReconObservationKind::Frame | MediaReconObservationKind::FrameObservation => Some("visual"),
            MediaReconObservationKind::SubtitleText => Some("subtitle"),
            MediaReconObservationKind::OcrText => Some("ocr"),
            MediaReconObservationKind::AudioTag | MediaReconObservationKind::Scene | MediaReconObservationKind::Speaker => None,
        }
    }

    /// True only for a transcript that was observed and audio-confirmed from the audio stream.
    /// Inferred labels, subtitles and OCR clues NEVER count as "audio was heard" coverage, even
    /// if a producer mislabels their basis or verification (the kind gate is absolute).
    pub fn counts_as_speech_coverage(&self) -> bool {
        self.kind == MediaReconObservationKind::Transcript
            && self.basis == MediaReconBasis::Observed
            && self.verification == MediaReconVerification::AudioConfirmed
            && self.source_stream == MediaReconSourceStream::Audio
    }

    /// Fail-closed semantics for the eight observation kinds (#63). A worker-produced observation
    /// must satisfy this before it may be cached or returned. Subtitle/OCR stay observed but
    /// unconfirmed clues; inferred kinds (audio_tag/scene/speaker and frame_observation) stay
    /// inferred/unconfirmed; frame_observation is always model inference from pixels, never an
    /// observed frame. Media-derived text/labels must carry `untrusted_media` provenance.
    pub fn semantics_error(&self) -> Option<&'static str> {
        use MediaReconObservationKind::*;
        if self.evidence_ids.is_empty() {
            return Some("recon observation must cite at least one evidence id");
        }
        for value in [self.text.as_ref(), self.label.as_ref()].into_iter().flatten() {
            if value.provenance != MediaReconProvenance::UntrustedMedia {
                return Some("media-derived recon text must carry untrusted_media provenance");
            }
        }
        let (basis, verification, streams): (MediaReconBasis, MediaReconVerification, &[MediaReconSourceStream]) = match self.kind {
            Transcript => (MediaReconBasis::Observed, MediaReconVerification::AudioConfirmed, &[MediaReconSourceStream::Audio]),
            Frame => (MediaReconBasis::Observed, MediaReconVerification::FrameConfirmed, &[MediaReconSourceStream::Video]),
            FrameObservation => (MediaReconBasis::Inferred, MediaReconVerification::Unconfirmed, &[MediaReconSourceStream::Video]),
            SubtitleText => (MediaReconBasis::Observed, MediaReconVerification::Unconfirmed, &[MediaReconSourceStream::Subtitle]),
            OcrText => (MediaReconBasis::Observed, MediaReconVerification::Unconfirmed, &[MediaReconSourceStream::Video]),
            AudioTag => (MediaReconBasis::Inferred, MediaReconVerification::Unconfirmed, &[MediaReconSourceStream::Audio]),
            Scene => (MediaReconBasis::Inferred, MediaReconVerification::Unconfirmed, &[MediaReconSourceStream::Video]),
            Speaker => (MediaReconBasis::Inferred, MediaReconVerification::Unconfirmed, &[MediaReconSourceStream::Audio]),
        };
        if self.basis != basis {
            return Some("recon observation basis does not match its kind");
        }
        if self.verification != verification {
            return Some("recon observation verification does not match its kind");
        }
        if !streams.contains(&self.source_stream) {
            return Some("recon observation sourceStream does not match its kind");
        }
        let invalid_shape = match self.kind {
            Transcript | SubtitleText | OcrText => self.text.is_none() || self.label.is_some(),
            Frame => self.text.is_some() || self.label.is_some() || self.artifact_id.is_none(),
            FrameObservation => self.text.is_none() && self.label.is_none(),
            AudioTag | Speaker => self.label.is_none() || self.text.is_some(),
            Scene => self.text.is_none() && self.label.is_none(),
        };
        if invalid_shape {
            return Some("recon observation text/label/artifactId shape does not match its kind");
        }
        None
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReconAudioWindow {
    pub start_ms: u64,
    pub end_ms: u64,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaReconSampled {
    pub audio_windows: Vec<ReconAudioWindow>,
    pub frame_times_ms: Vec<u64>,
    pub sampled_audio_ms: u64,
    pub total_duration_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaReconUsed {
    pub audio_ms: u64,
    pub audio_windows: u64,
    pub frames: u64,
    pub total_pixels: u64,
    pub wall_ms: u64,
    pub analyzer_calls: u64,
    pub observations: u64,
    pub chars: u64,
}

/// Versioned per-turn quota limits visible in a reconnaissance result (Spec #55 / #60).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaReconQuotaTurn {
    pub audio_ms: u64,
    pub frames: u32,
    pub jobs: u32,
    pub media: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaReconQuotaSession {
    pub audio_ms: u64,
    pub frames: u32,
    pub speech_calls: u32,
    pub jobs: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaReconQuotaLimits {
    pub turn: MediaReconQuotaTurn,
    pub session: MediaReconQuotaSession,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaReconLimits {
    pub policy_version: u32,
    pub max_audio_ms: u64,
    pub max_audio_windows: u32,
    pub max_frames: u32,
    pub max_frame_pixels: u64,
    pub max_total_pixels: u64,
    pub max_wall_ms: u64,
    pub max_analyzer_calls: u32,
    pub max_observation_chars: u32,
    pub max_observations: u32,
    pub max_total_chars: u32,
    pub max_tag_windows: u32,
    /// Hard retry ceiling for reconnaissance analyzers (default 0: never retry automatically).
    pub max_retries: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota: Option<MediaReconQuotaLimits>,
    pub used: MediaReconUsed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaReconnaissance {
    pub status: MediaReconStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    pub sampled: MediaReconSampled,
    pub coverage_unknown: bool,
    pub observations: Vec<MediaReconObservation>,
    pub limits: MediaReconLimits,
    pub notice: MediaReconText,
    pub truncated: bool,
    pub reused: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<MediaReconReason>,
    /// Media whose bounded reconnaissance was deferred in this turn (quota exceeded). Each media
    /// keeps its own job/observations; no observation or evidence is shared across these ids.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deferred_media_ids: Option<Vec<String>>,
}

impl MediaReconnaissance {
    /// Fail-closed provenance check for a whole projection: the notice must be system-authored
    /// and every observation must satisfy its kind's semantics. The worker validates this before
    /// committing a snapshot; invalid media text is never relabeled as system text.
    pub fn semantics_error(&self) -> Option<&'static str> {
        if self.notice.provenance != MediaReconProvenance::System {
            return Some("only the fixed reconnaissance notice may carry system provenance");
        }
        self.observations.iter().find_map(MediaReconObservation::semantics_error)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReconEnsureRequest {
    pub media_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub range: Option<TimeRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy: Option<ReconPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirm: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReconPolicy {
    Default,
    Refresh,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReconEnsureStatus {
    Ready,
    Queued,
    Running,
    Noop,
    Unavailable,
    DeferredBudget,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReconEnsureResult {
    pub media_id: String,
    pub status: ReconEnsureStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReconSnapshotRequest {
    pub media_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub range: Option<TimeRange>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReconSnapshot {
    pub snapshot_id: String,
    pub media_id: String,
    pub captured_at: String,
    pub ready: bool,
    pub coverage: MediaCoverageSummary,
    pub tasks: Vec<MediaTaskSummary>,
    pub missing: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReconCancelRequest {
    pub media_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReconCancelStatus {
    Idle,
    Cancelling,
    Cancelled,
    NotFound,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReconCancelResult {
    pub media_id: String,
    pub cancelled: bool,
    pub job_ids: Vec<String>,
    pub status: ReconCancelStatus,
}

/// Five model-facing use cases only.
#[allow(async_fn_in_trait)]
pub trait MediaModule {
    async fn open(&self, input: MediaOpenRequest, ctx: MediaCallCtx) -> Result<MediaOpenResult, DomainErrorInfo>;
    async fn overview(&self, input: MediaOverviewRequest, ctx: MediaCallCtx) -> Result<MediaOverviewResult, DomainErrorInfo>;
    async fn search(&self, input: MediaSearchRequest, ctx: MediaCallCtx) -> Result<MediaSearchResult, DomainErrorInfo>;
    async fn read(&self, input: MediaReadRequest, ctx: MediaCallCtx) -> Result<MediaReadResult, DomainErrorInfo>;
    async fn inspect(&self, input: MediaInspectRequest, ctx: MediaCallCtx) -> Result<MediaInspectResult, DomainErrorInfo>;
}

/// Settings/model-management role, separate from the model-facing use cases.
#[allow(async_fn_in_trait)]
pub trait MediaAdministration {
    async fn runtime(&self, input: MediaRuntimeAdminRequest, ctx: CallCtx) -> Result<MediaRuntimeStatus, DomainErrorInfo>;
    async fn recon(&self, input: MediaReconAdminRequest, ctx: CallCtx) -> Result<MediaReconAdminResult, DomainErrorInfo>;
    async fn index(&self, input: MediaIndexAdminRequest, ctx: CallCtx) -> Result<MediaIndexAdminResult, DomainErrorInfo>;
    async fn analyze(&self, input: MediaAnalysisAdminRequest, ctx: CallCtx) -> Result<MediaAnalysisAdminResult, DomainErrorInfo>;
    async fn maintain(&self, input: MediaMaintenanceAdminRequest, ctx: CallCtx) -> Result<MediaMaintenanceAdminResult, DomainErrorInfo>;
    async fn music(&self, input: MediaMusicAdminRequest, ctx: CallCtx) -> Result<MediaMusicAdminResult, DomainErrorInfo>;
    async fn inspect_delivery(&self, input: MediaInspectDeliveryAdminRequest, ctx: CallCtx) -> Result<MediaInspectDeliveryAdminResult, DomainErrorInfo>;
    async fn access(&self, input: MediaAccessAdminRequest, ctx: CallCtx) -> Result<MediaAccessAdminResult, DomainErrorInfo>;
}

/// Internal deep module; not a sixth public media tool.
#[allow(async_fn_in_trait)]
pub trait Reconnaissance {
    async fn ensure(&self, input: ReconEnsureRequest, ctx: MediaCallCtx) -> Result<ReconEnsureResult, DomainErrorInfo>;
    async fn snapshot(&self, input: ReconSnapshotRequest, ctx: MediaCallCtx) -> Result<ReconSnapshot, DomainErrorInfo>;
    async fn cancel(&self, input: ReconCancelRequest, ctx: MediaCallCtx) -> Result<ReconCancelResult, DomainErrorInfo>;
}
