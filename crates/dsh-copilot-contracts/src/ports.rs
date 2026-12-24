//! Explicit host ports and their wire DTOs. Secrets never cross these interfaces.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::core::{ArtifactRef, CallCtx, ScopeRef, TimeRange};
use crate::error::{DomainErrorCode, DomainErrorInfo};
use crate::media::MediaInputGrant;
use crate::memory::MemoryKind;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HostInferOperation {
    Complete,
    Embed,
    Rerank,
    Classify,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutboundPurpose {
    DisplayInline,
    DisplayAttachment,
    Publish,
    Persist,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StoreKind {
    MemoryLedger,
    MediaLibrary,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum IdPrefix {
    Request,
    Recall,
    Envelope,
    Evidence,
    Commitment,
    Record,
    Media,
    Job,
    Artifact,
    Audit,
    Skill,
    Attachment,
    Snapshot,
    Space,
    Member,
    Mref,
    Control,
    Reflect,
    Obs,
    Page,
    Pagerev,
    Wrule,
    Wpred,
    Ent,
    Eal,
    Emg,
    Wexp,
    Wconf,
    Decision,
    Use,
    Attr,
    Credit,
    Cf,
    Goal,
    Prog,
    EvalBatch,
    Traj,
    Outcome,
    Strat,
    EvalRun,
    EvalJob,
    Cost,
    Step,
    VCon,
    VAud,
    VDep,
    VRun,
    VReval,
    Pev,
    Pdec,
    Cgate,
}

pub trait Clock {
    fn now(&self) -> String;
    fn monotonic_now_ms(&self) -> u64;
}

pub trait Ids {
    fn next(&self, prefix: IdPrefix) -> String;
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StoreRequest {
    pub kind: StoreKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StoreLockMode {
    Exclusive,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StoreDescriptor {
    pub kind: StoreKind,
    pub data_dir: String,
    pub database_path: String,
    pub schema_version: u32,
    pub lock_mode: StoreLockMode,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionReadRequest {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_seq_exclusive: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionEvent {
    pub session_id: String,
    pub seq: u64,
    pub kind: String,
    pub occurred_at: String,
    pub payload: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionEventsPage {
    pub events: Vec<SessionEvent>,
    pub next_seq: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaInputsResolveRequest {
    pub turn_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locator: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelTarget {
    pub provider: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_ref: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostInferRequest {
    pub operation: HostInferOperation,
    pub target: ModelTarget,
    pub input: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostInferUsage {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostInferResult {
    pub output: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<HostInferUsage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryExtractionRequest {
    pub source_text: String,
    pub source_kind: String,
    pub scopes: Vec<ScopeRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub existing_candidates: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<ModelTarget>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExtractedCandidate {
    pub content: String,
    pub kind: MemoryKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub predicate: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence_excerpt: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryExtractionResult {
    pub candidates: Vec<ExtractedCandidate>,
}

/// Bounded host-model synthesis over cited memory excerpts. The host only produces text; the
/// domain decides the budget, validates the output and decides whether it may be persisted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemorySynthesisRequest {
    pub operation: String,
    pub source_text: String,
    pub max_chars: u32,
    pub scopes: Vec<ScopeRef>,
    pub citations: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemorySynthesisResult {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EmbedRequest {
    pub texts: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<ModelTarget>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EmbedResult {
    pub vectors: Vec<Vec<f64>>,
    pub model: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RerankRequest {
    pub query: String,
    pub documents: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<ModelTarget>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RerankResult {
    pub order: Vec<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scores: Option<Vec<f64>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OutboundCheckRequest {
    pub kind: OutboundKind,
    pub principal_id: String,
    pub purpose: OutboundPurpose,
    pub source_kind: OutboundSourceKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_type: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OutboundKind {
    Image,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutboundSourceKind {
    LocalPath,
    DshAttachment,
    DerivedArtifact,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OutboundDecision {
    pub allowed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<DomainErrorCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SkillPublication {
    pub outbox_id: String,
    pub skill_name: String,
    pub description: String,
    pub content: String,
    pub scope: ScopeRef,
    pub version: String,
    /// Rust-owned model invocation gate; the host must project this value, never infer it.
    #[serde(default)]
    pub model_invocable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PublicationRequest {
    pub kind: PublicationKind,
    pub action: PublicationAction,
    pub publication: SkillPublication,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PublicationKind {
    MemorySkill,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PublicationAction {
    Upsert,
    Withdraw,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PublicationReceipt {
    pub publication_id: String,
    pub status: PublicationStatus,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PublicationStatus {
    Published,
    Withdrawn,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImageAttachment {
    pub artifact: ArtifactRef,
    pub width: u32,
    pub height: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveImagesRequest {
    pub request_id: String,
    pub images: Vec<ImageAttachment>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SavedAttachment {
    pub attachment_id: String,
    pub artifact_id: String,
    pub media_type: String,
    pub width: u32,
    pub height: u32,
    pub bytes: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaProbeRequest {
    pub host_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_hash: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaProbeSummary {
    pub duration_ms: u64,
    pub container: String,
    pub stream_count: u32,
    pub audio_streams: u32,
    pub video_streams: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaFrameTarget {
    pub at_ms: u64,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaFrameExtractRequest {
    pub host_path: String,
    pub targets: Vec<MediaFrameTarget>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaFrameArtifact {
    pub at_ms: u64,
    pub width: u32,
    pub height: u32,
    pub artifact: ArtifactRef,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaRangeAnalyzeRequest {
    pub host_path: String,
    pub stream_index: u32,
    pub range: TimeRange,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaTranscriptSegment {
    pub stream_index: u32,
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaTagObservation {
    pub start_ms: u64,
    pub end_ms: u64,
    pub label: String,
    pub score: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaSpeakerTurn {
    pub start_ms: u64,
    pub end_ms: u64,
    pub speaker_id: String,
}

#[allow(async_fn_in_trait)]
pub trait StoreFactory {
    async fn resolve(&self, request: StoreRequest, ctx: CallCtx) -> Result<StoreDescriptor, DomainErrorInfo>;
}

#[allow(async_fn_in_trait)]
pub trait SessionEvents {
    async fn read(&self, request: SessionReadRequest, ctx: CallCtx) -> Result<SessionEventsPage, DomainErrorInfo>;
}

#[allow(async_fn_in_trait)]
pub trait MediaInputs {
    async fn resolve(&self, request: MediaInputsResolveRequest, ctx: CallCtx) -> Option<MediaInputGrant>;
}

#[allow(async_fn_in_trait)]
pub trait HostInfer {
    async fn infer(&self, request: HostInferRequest, ctx: CallCtx) -> Result<HostInferResult, DomainErrorInfo>;
}

#[allow(async_fn_in_trait)]
pub trait MemoryModels {
    async fn extract_candidates(&self, request: MemoryExtractionRequest, ctx: CallCtx) -> Result<MemoryExtractionResult, DomainErrorInfo>;
    async fn embed(&self, request: EmbedRequest, ctx: CallCtx) -> Result<EmbedResult, DomainErrorInfo>;
    async fn rerank(&self, request: RerankRequest, ctx: CallCtx) -> Result<RerankResult, DomainErrorInfo>;
    /// Optional bounded synthesis over already-cited memory excerpts. Ports that do not implement
    /// it keep this default error; the domain then degrades honestly to deterministic local text.
    async fn synthesize(&self, request: MemorySynthesisRequest, ctx: CallCtx) -> Result<MemorySynthesisResult, DomainErrorInfo> {
        let _ = (request, ctx);
        Err(DomainErrorInfo {
            code: DomainErrorCode::Unsupported,
            message: "memory synthesis is not supported by this model port".to_string(),
            retryable: false,
            details: None,
        })
    }
    /// Optional structured evaluator: return criterion observations for a goal's criteria. The
    /// default keeps local evaluations honest; hosts opt in explicitly with a model port.
    async fn evaluate_criteria(
        &self,
        request: crate::memory_evaluation::EvaluatorModelRequest,
        ctx: CallCtx,
    ) -> Result<crate::memory_evaluation::EvaluatorModelResult, DomainErrorInfo> {
        let _ = (request, ctx);
        Err(DomainErrorInfo {
            code: DomainErrorCode::Unsupported,
            message: "evaluation model is not supported by this model port".to_string(),
            retryable: false,
            details: None,
        })
    }
}

#[allow(async_fn_in_trait)]
pub trait OutboundPolicy {
    async fn check(&self, request: OutboundCheckRequest, ctx: CallCtx) -> Result<OutboundDecision, DomainErrorInfo>;
}

#[allow(async_fn_in_trait)]
pub trait PublicationGate {
    async fn publish(&self, request: PublicationRequest, ctx: CallCtx) -> Result<PublicationReceipt, DomainErrorInfo>;
}

#[allow(async_fn_in_trait)]
pub trait AttachmentSink {
    async fn save_images(&self, request: SaveImagesRequest, ctx: CallCtx) -> Result<Vec<SavedAttachment>, DomainErrorInfo>;
}

/// Explicit host command port for verification runs. Rust validates the template and decides the
/// lifecycle; the host adapter only executes argv and reports observed process facts.
#[allow(async_fn_in_trait)]
pub trait VerificationCommands {
    async fn run(
        &self,
        request: crate::memory_verification::HostVerificationRunRequest,
        ctx: CallCtx,
    ) -> Result<crate::memory_verification::HostVerificationRunResult, DomainErrorInfo>;
}

#[allow(async_fn_in_trait)]
pub trait MediaAnalyzers {
    async fn probe(&self, request: MediaProbeRequest, ctx: CallCtx) -> Result<MediaProbeSummary, DomainErrorInfo>;
    async fn extract_frames(&self, request: MediaFrameExtractRequest, ctx: CallCtx) -> Result<Vec<MediaFrameArtifact>, DomainErrorInfo>;
    async fn transcribe(&self, request: MediaRangeAnalyzeRequest, ctx: CallCtx) -> Result<Vec<MediaTranscriptSegment>, DomainErrorInfo>;
    async fn tag(&self, request: MediaRangeAnalyzeRequest, ctx: CallCtx) -> Result<Vec<MediaTagObservation>, DomainErrorInfo>;
    async fn diarize(&self, request: MediaRangeAnalyzeRequest, ctx: CallCtx) -> Result<Vec<MediaSpeakerTurn>, DomainErrorInfo>;
    async fn embed_audio(&self, request: MediaRangeAnalyzeRequest, ctx: CallCtx) -> Result<Vec<f64>, DomainErrorInfo>;
}
