use dsh_copilot_contracts::core::{
    Actor, ArtifactRef, CallCtx, Principal, ScopeRef, TimeRange,
};
use dsh_copilot_contracts::background::*;
use dsh_copilot_contracts::error::{DomainErrorInfo, default_retryable};
use dsh_copilot_contracts::manifest::contract_manifest;
use dsh_copilot_contracts::media::*;
use dsh_copilot_contracts::memory::*;
use dsh_copilot_contracts::ports::*;
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;

const GOLDEN: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../packages/contracts/golden/v1.json"
));

fn golden() -> Value {
    serde_json::from_str(GOLDEN).expect("golden contract is valid JSON")
}

fn assert_sample<T: Serialize + DeserializeOwned>(name: &str) -> T {
    let sample = golden()["samples"][name].clone();
    assert!(!sample.is_null(), "golden sample {name} is missing");
    let typed: T = serde_json::from_value(sample.clone())
        .unwrap_or_else(|error| panic!("Rust DTO {name} cannot decode golden sample: {error}"));
    let encoded = serde_json::to_value(&typed).expect("DTO serializes");
    assert_eq!(encoded, sample, "Rust DTO fields drifted from golden for {name}");
    typed
}

#[test]
fn rust_manifest_matches_language_neutral_golden() {
    let golden = golden();
    let actual = serde_json::to_value(contract_manifest()).expect("manifest serializes");
    let expected = serde_json::json!({
        "schemaVersion": golden["schemaVersion"],
        "versions": golden["versions"],
        "methods": golden["methods"],
        "errorCodes": golden["errorCodes"],
    });
    assert_eq!(actual, expected);
}

#[test]
fn rust_core_dtos_match_golden_samples() {
    let _: Principal = assert_sample("Principal");
    let _: ScopeRef = assert_sample("ScopeRef");
    let _: Actor = assert_sample("Actor");
    let ctx: CallCtx = assert_sample("CallCtx");
    assert!(!ctx.is_cancelled());
    let signal = dsh_copilot_contracts::core::CancelSignal::new();
    let clone = signal.clone();
    signal.cancel();
    assert!(clone.is_cancelled());
    let _: DomainErrorInfo = assert_sample("DomainErrorInfo");
    let _: TimeRange = assert_sample("TimeRange");
    let _: ArtifactRef = assert_sample("ArtifactRef");
}

#[test]
fn rust_memory_dtos_match_golden_samples() {
    let _: MemoryEnvelopeBlockInput = assert_sample("MemoryEnvelopeBlockInput");
    let _: MemoryEnvelopeInput = assert_sample("MemoryEnvelopeInput");
    let _: MemoryIngestResult = assert_sample("MemoryIngestResult");
    let _: MemoryRecordFlags = assert_sample("MemoryRecordFlags");
    let _: MemoryRecord = assert_sample("MemoryRecord");
    let _: MemoryRecallRequest = assert_sample("MemoryRecallRequest");
    let _: MemoryRecallBudget = assert_sample("MemoryRecallBudget");
    let _: MemoryRecallResult = assert_sample("MemoryRecallResult");
    let _: RememberInput = assert_sample("RememberInput");
    let _: MemoryRememberResult = assert_sample("MemoryRememberResult");
    let _: MemoryGovernResult = assert_sample("MemoryGovernResult");
    let _: MemoryTransferDocument = assert_sample("MemoryTransferDocument");
    let _: MemoryTransferCopy = assert_sample("MemoryTransferCopy");
    let _: MemoryImportSummary = assert_sample("MemoryImportSummary");
    let _: MemoryTransferResult = assert_sample("MemoryTransferResult");
    let _: MemoryMaintainRequest = assert_sample("MemoryMaintainRequest");
    let _: MemoryModuleStatus = assert_sample("MemoryModuleStatus");
    let _: MemoryRetentionSummary = assert_sample("MemoryRetentionSummary");
    let _: MemoryBackgroundRetentionSummary = assert_sample("MemoryBackgroundRetentionSummary");
    let _: MemoryConsolidationInputRef = assert_sample("MemoryConsolidationInputRef");
    let _: MemoryConsolidateResult = assert_sample("MemoryConsolidateResult");
    let _: MemoryBackgroundRunRequest = assert_sample("MemoryBackgroundRunRequest");
    let _: MemoryStorageMaintenanceSummary = assert_sample("MemoryStorageMaintenanceSummary");
    let _: MemoryIndexReport = assert_sample("MemoryIndexReport");
    let _: MemoryMaintainResult = assert_sample("MemoryMaintainResult");
    let _: MemoryAdminQueryRequest = assert_sample("MemoryAdminQueryRequest");
    let _: MemoryAdminQueryResult = assert_sample("MemoryAdminQueryResult");
    let _: MemoryAdminReviewRequest = assert_sample("MemoryAdminReviewRequest");
    let _: MemorySkillAdminRequest = assert_sample("MemorySkillAdminRequest");
    let _: MemorySkillSummary = assert_sample("MemorySkillSummary");
    let _: MemorySkillAdminResult = assert_sample("MemorySkillAdminResult");
    let _: MemoryControlState = assert_sample("MemoryControlState");
    let _: MemoryControlAdminRequest = assert_sample("MemoryControlAdminRequest");
    let _: MemoryControlAdminResult = assert_sample("MemoryControlAdminResult");
    let _: MemoryAuditAdminRequest = assert_sample("MemoryAuditAdminRequest");
    let _: MemoryAuditAdminResult = assert_sample("MemoryAuditAdminResult");
}

#[test]
fn rust_media_admin_and_reconnaissance_dtos_match_golden_samples() {
    let _: MediaInputGrant = assert_sample("MediaInputGrant");
    let _: MediaCallCtx = assert_sample("MediaCallCtx");
    let _: MediaOpenRequest = assert_sample("MediaOpenRequest");
    let _: MediaIndexingState = assert_sample("MediaIndexingState");
    let _: MediaOpenResult = assert_sample("MediaOpenResult");
    let _: MediaCoverageSummary = assert_sample("MediaCoverageSummary");
    let _: MediaTaskSummary = assert_sample("MediaTaskSummary");
    let _: MediaOverviewRequest = assert_sample("MediaOverviewRequest");
    let _: MediaOverviewResult = assert_sample("MediaOverviewResult");
    let _: MediaSearchRequest = assert_sample("MediaSearchRequest");
    let _: MediaSearchHit = assert_sample("MediaSearchHit");
    let _: MediaSearchResult = assert_sample("MediaSearchResult");
    let _: MediaReadRequest = assert_sample("MediaReadRequest");
    let _: MediaReadItem = assert_sample("MediaReadItem");
    let _: MediaReadResult = assert_sample("MediaReadResult");
    let _: MediaInspectCrop = assert_sample("MediaInspectCrop");
    let _: MediaInspectRequest = assert_sample("MediaInspectRequest");
    let _: MediaInspectFrame = assert_sample("MediaInspectFrame");
    let _: MediaInspectAudioSegment = assert_sample("MediaInspectAudioSegment");
    let _: MediaInspectAudio = assert_sample("MediaInspectAudio");
    let _: MediaInspectResult = assert_sample("MediaInspectResult");
    let _: MediaRuntimeStatus = assert_sample("MediaRuntimeStatus");
    let _: MediaRuntimeAdminRequest = assert_sample("MediaRuntimeAdminRequest");
    let _: MediaIndexAdminRequest = assert_sample("MediaIndexAdminRequest");
    let _: MediaIndexAdminResult = assert_sample("MediaIndexAdminResult");
    let _: MediaAnalysisAdminRequest = assert_sample("MediaAnalysisAdminRequest");
    let _: MediaAnalysisAdminResult = assert_sample("MediaAnalysisAdminResult");
    let _: MediaMaintenanceAdminRequest = assert_sample("MediaMaintenanceAdminRequest");
    let _: MediaMaintenanceAdminResult = assert_sample("MediaMaintenanceAdminResult");
    let _: MediaMusicAdminRequest = assert_sample("MediaMusicAdminRequest");
    let _: MediaMusicAdminResult = assert_sample("MediaMusicAdminResult");
    let _: MediaInspectDeliveryAdminRequest = assert_sample("MediaInspectDeliveryAdminRequest");
    let _: MediaInspectDeliveryAdminResult = assert_sample("MediaInspectDeliveryAdminResult");
    let _: ReconEnsureRequest = assert_sample("ReconEnsureRequest");
    let _: ReconEnsureResult = assert_sample("ReconEnsureResult");
    let _: ReconSnapshotRequest = assert_sample("ReconSnapshotRequest");
    let _: ReconSnapshot = assert_sample("ReconSnapshot");
    let _: ReconCancelRequest = assert_sample("ReconCancelRequest");
    let _: ReconCancelResult = assert_sample("ReconCancelResult");
}

#[test]
fn rust_port_dtos_match_golden_samples() {
    let _: SessionReadRequest = assert_sample("SessionReadRequest");
    let _: SessionEvent = assert_sample("SessionEvent");
    let _: SessionEventsPage = assert_sample("SessionEventsPage");
    let _: MediaInputsResolveRequest = assert_sample("MediaInputsResolveRequest");
    let _: StoreRequest = assert_sample("StoreRequest");
    let _: StoreDescriptor = assert_sample("StoreDescriptor");
    let _: ModelTarget = assert_sample("ModelTarget");
    let _: HostInferRequest = assert_sample("HostInferRequest");
    let _: HostInferUsage = assert_sample("HostInferUsage");
    let _: HostInferResult = assert_sample("HostInferResult");
    let _: MemoryExtractionRequest = assert_sample("MemoryExtractionRequest");
    let _: ExtractedCandidate = assert_sample("ExtractedCandidate");
    let _: MemoryExtractionResult = assert_sample("MemoryExtractionResult");
    let _: MemorySynthesisRequest = assert_sample("MemorySynthesisRequest");
    let _: MemorySynthesisResult = assert_sample("MemorySynthesisResult");
    let _: EmbedRequest = assert_sample("EmbedRequest");
    let _: EmbedResult = assert_sample("EmbedResult");
    let _: RerankRequest = assert_sample("RerankRequest");
    let _: RerankResult = assert_sample("RerankResult");
    let _: OutboundCheckRequest = assert_sample("OutboundCheckRequest");
    let _: OutboundDecision = assert_sample("OutboundDecision");
    let _: SkillPublication = assert_sample("SkillPublication");
    let _: PublicationRequest = assert_sample("PublicationRequest");
    let _: PublicationReceipt = assert_sample("PublicationReceipt");
    let _: ImageAttachment = assert_sample("ImageAttachment");
    let _: SaveImagesRequest = assert_sample("SaveImagesRequest");
    let _: SavedAttachment = assert_sample("SavedAttachment");
    let _: MediaProbeRequest = assert_sample("MediaProbeRequest");
    let _: MediaProbeSummary = assert_sample("MediaProbeSummary");
    let _: MediaFrameTarget = assert_sample("MediaFrameTarget");
    let _: MediaFrameExtractRequest = assert_sample("MediaFrameExtractRequest");
    let _: MediaFrameArtifact = assert_sample("MediaFrameArtifact");
    let _: MediaRangeAnalyzeRequest = assert_sample("MediaRangeAnalyzeRequest");
    let _: MediaTranscriptSegment = assert_sample("MediaTranscriptSegment");
    let _: MediaTagObservation = assert_sample("MediaTagObservation");
    let _: MediaSpeakerTurn = assert_sample("MediaSpeakerTurn");
}

#[test]
fn rust_default_retryability_agrees_with_golden() {
    let golden = golden();
    let retryable: Vec<&str> = golden["errorCodes"]["retryableByDefault"]
        .as_array()
        .unwrap()
        .iter()
        .map(|value| value.as_str().unwrap())
        .collect();
    for group in ["core", "memory", "media"] {
        for code in golden["errorCodes"][group].as_array().unwrap() {
            let code = code.as_str().unwrap();
            let parsed: dsh_copilot_contracts::error::DomainErrorCode =
                serde_json::from_value(Value::String(code.to_owned())).expect("known error code");
            assert_eq!(
                default_retryable(parsed),
                retryable.contains(&code),
                "retryability drifted for {code}"
            );
        }
    }
}
#[test]
fn rust_round2_domain_dtos_match_golden_samples() {
    use dsh_copilot_contracts::memory_credit::{MemoryUseResult};
    use dsh_copilot_contracts::memory_decision::DecisionCalibrationPolicy;
    use dsh_copilot_contracts::memory_evaluation::{EvalJobInput, EvalJobRunReport};
    use dsh_copilot_contracts::memory_verification::{VerificationAuditEntry, VerificationScopeRoot, VerificationSkillDependencyInput};
    let _: DecisionCalibrationPolicy = assert_sample("DecisionCalibrationPolicy");
    let _: MemoryUseResult = assert_sample("MemoryUseResult");
    let _: EvalJobInput = assert_sample("EvalJobInput");
    let _: EvalJobRunReport = assert_sample("EvalJobRunReport");
    let _: VerificationScopeRoot = assert_sample("VerificationScopeRoot");
    let _: VerificationAuditEntry = assert_sample("VerificationAuditEntry");
    let _: VerificationSkillDependencyInput = assert_sample("VerificationSkillDependencyInput");
    use dsh_copilot_contracts::memory_promotion::{AutonomyState, PolicyDecision, PolicyState, PromotionEvidenceRecord};
    let _: PolicyState = assert_sample("PolicyState");
    let _: AutonomyState = assert_sample("AutonomyState");
    let _: PolicyDecision = assert_sample("PolicyDecision");
    let _: PromotionEvidenceRecord = assert_sample("PromotionEvidenceRecord");
}
