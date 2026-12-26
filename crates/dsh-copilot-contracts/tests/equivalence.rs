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
    let _: dsh_copilot_contracts::memory::MemoryBackgroundJobTombstone = assert_sample("MemoryBackgroundJobTombstone");
    let _: dsh_copilot_contracts::memory::MemoryBackgroundTombstoneReport = assert_sample("MemoryBackgroundTombstoneReport");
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
    let _: MediaReconRuntimeState = assert_sample("MediaReconRuntimeState");
    let _: MediaReconAdminRequest = assert_sample("MediaReconAdminRequest");
    let _: MediaReconAdminResult = assert_sample("MediaReconAdminResult");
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
    use dsh_copilot_contracts::memory_world::WorldPredictionProcessOptions;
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
    let _: WorldPredictionProcessOptions = assert_sample("WorldPredictionProcessOptions");
}

#[test]
fn rust_round3_domain_dto_samples_match_golden() {
    let _: dsh_copilot_contracts::memory_decision::DecisionTokenUsage = assert_sample("DecisionTokenUsage");
    let _: dsh_copilot_contracts::memory_decision::DecisionInterval = assert_sample("DecisionInterval");
    let _: dsh_copilot_contracts::memory_decision::DecisionPrediction = assert_sample("DecisionPrediction");
    let _: dsh_copilot_contracts::memory_decision::DecisionQuestionSpec = assert_sample("DecisionQuestionSpec");
    let _: dsh_copilot_contracts::memory_decision::DecisionModelRequest = assert_sample("DecisionModelRequest");
    let _: dsh_copilot_contracts::memory_decision::DecisionModelResult = assert_sample("DecisionModelResult");
    let _: dsh_copilot_contracts::memory_decision::DecisionFallbackAnswer = assert_sample("DecisionFallbackAnswer");
    let _: dsh_copilot_contracts::memory_decision::DecisionInput = assert_sample("DecisionInput");
    let _: dsh_copilot_contracts::memory_decision::DecisionRun = assert_sample("DecisionRun");
    let _: dsh_copilot_contracts::memory_decision::DecisionResult = assert_sample("DecisionResult");
    let _: dsh_copilot_contracts::memory_decision::DecisionOutcomeInput = assert_sample("DecisionOutcomeInput");
    let _: dsh_copilot_contracts::memory_decision::DecisionReliabilityBin = assert_sample("DecisionReliabilityBin");
    let _: dsh_copilot_contracts::memory_decision::DecisionClusterCI = assert_sample("DecisionClusterCI");
    let _: dsh_copilot_contracts::memory_decision::DecisionCalibrationPolicy = assert_sample("DecisionCalibrationPolicy");
    let _: dsh_copilot_contracts::memory_decision::DecisionRunFilter = assert_sample("DecisionRunFilter");
    let _: dsh_copilot_contracts::memory_decision::CalibrationStateFilter = assert_sample("CalibrationStateFilter");
    let _: dsh_copilot_contracts::memory_decision::DecisionCalibrationState = assert_sample("DecisionCalibrationState");
    let _: dsh_copilot_contracts::memory_decision::MemoryDecisionRequest = assert_sample("MemoryDecisionRequest.judge");
    let _: dsh_copilot_contracts::memory_decision::MemoryDecisionRequest = assert_sample("MemoryDecisionRequest.get-run");
    let _: dsh_copilot_contracts::memory_decision::MemoryDecisionRequest = assert_sample("MemoryDecisionRequest.list-runs");
    let _: dsh_copilot_contracts::memory_decision::MemoryDecisionRequest = assert_sample("MemoryDecisionRequest.record-outcome");
    let _: dsh_copilot_contracts::memory_decision::MemoryDecisionRequest = assert_sample("MemoryDecisionRequest.list-calibration");
    let _: dsh_copilot_contracts::memory_decision::MemoryDecisionRequest = assert_sample("MemoryDecisionRequest.get-calibration");
    let _: dsh_copilot_contracts::memory_decision::MemoryDecisionRequest = assert_sample("MemoryDecisionRequest.rebuild-calibration");
    let _: dsh_copilot_contracts::memory_decision::MemoryDecisionRequest = assert_sample("MemoryDecisionRequest.get-policy");
    let _: dsh_copilot_contracts::memory_decision::MemoryDecisionRequest = assert_sample("MemoryDecisionRequest.set-policy");
    let _: dsh_copilot_contracts::memory_decision::MemoryDecisionResult = assert_sample("MemoryDecisionResult");
    let _: dsh_copilot_contracts::memory_credit::RecallInjectedItemInput = assert_sample("RecallInjectedItemInput");
    let _: dsh_copilot_contracts::memory_credit::RecallInjectedItem = assert_sample("RecallInjectedItem");
    let _: dsh_copilot_contracts::memory_credit::RecallReceiptContext = assert_sample("RecallReceiptContext");
    let _: dsh_copilot_contracts::memory_credit::RecallReceiptInput = assert_sample("RecallReceiptInput");
    let _: dsh_copilot_contracts::memory_credit::RecallReceipt = assert_sample("RecallReceipt");
    let _: dsh_copilot_contracts::memory_credit::RecallReceiptFilter = assert_sample("RecallReceiptFilter");
    let _: dsh_copilot_contracts::memory_credit::RecallReceiptOutcomeSummary = assert_sample("RecallReceiptOutcomeSummary");
    let _: dsh_copilot_contracts::memory_credit::RecallReceiptItemView = assert_sample("RecallReceiptItemView");
    let _: dsh_copilot_contracts::memory_credit::RecallReceiptExplanation = assert_sample("RecallReceiptExplanation");
    let _: dsh_copilot_contracts::memory_credit::RecallReceiptView = assert_sample("RecallReceiptView");
    let _: dsh_copilot_contracts::memory_credit::MemoryUseInput = assert_sample("MemoryUseInput");
    let _: dsh_copilot_contracts::memory_credit::MemoryUseRecord = assert_sample("MemoryUseRecord");
    let _: dsh_copilot_contracts::memory_credit::MemoryUseResult = assert_sample("MemoryUseResult");
    let _: dsh_copilot_contracts::memory_credit::MemoryUseFilter = assert_sample("MemoryUseFilter");
    let _: dsh_copilot_contracts::memory_credit::RecallCredibleInterval = assert_sample("RecallCredibleInterval");
    let _: dsh_copilot_contracts::memory_credit::RecallCredibleIntervalInput = assert_sample("RecallCredibleIntervalInput.pair");
    let _: dsh_copilot_contracts::memory_credit::RecallCredibleIntervalInput = assert_sample("RecallCredibleIntervalInput.object");
    let _: dsh_copilot_contracts::memory_credit::RecallEffectInput = assert_sample("RecallEffectInput");
    let _: dsh_copilot_contracts::memory_credit::RecallEffectEvidence = assert_sample("RecallEffectEvidence");
    let _: dsh_copilot_contracts::memory_credit::RecallVerificationInput = assert_sample("RecallVerificationInput");
    let _: dsh_copilot_contracts::memory_credit::RecallAttributionInput = assert_sample("RecallAttributionInput");
    let _: dsh_copilot_contracts::memory_credit::RecallUseSummary = assert_sample("RecallUseSummary");
    let _: dsh_copilot_contracts::memory_credit::RecallCostFlag = assert_sample("RecallCostFlag");
    let _: dsh_copilot_contracts::memory_credit::RecallAttribution = assert_sample("RecallAttribution");
    let _: dsh_copilot_contracts::memory_credit::RecallAttributionFilter = assert_sample("RecallAttributionFilter");
    let _: dsh_copilot_contracts::memory_credit::RecallCreditSettlementInput = assert_sample("RecallCreditSettlementInput");
    let _: dsh_copilot_contracts::memory_credit::MemoryCreditRecord = assert_sample("MemoryCreditRecord");
    let _: dsh_copilot_contracts::memory_credit::MemoryCreditSkipped = assert_sample("MemoryCreditSkipped");
    let _: dsh_copilot_contracts::memory_credit::SkillCascadeEntry = assert_sample("SkillCascadeEntry");
    let _: dsh_copilot_contracts::memory_credit::MemoryCreditSettlement = assert_sample("MemoryCreditSettlement");
    let _: dsh_copilot_contracts::memory_credit::MemoryCreditFilter = assert_sample("MemoryCreditFilter");
    let _: dsh_copilot_contracts::memory_credit::MemoryTrialCounts = assert_sample("MemoryTrialCounts");
    let _: dsh_copilot_contracts::memory_credit::MemoryValuePosteriorOptions = assert_sample("MemoryValuePosteriorOptions");
    let _: dsh_copilot_contracts::memory_credit::MemoryTrialDetail = assert_sample("MemoryTrialDetail");
    let _: dsh_copilot_contracts::memory_credit::MemoryValuePosteriorThresholds = assert_sample("MemoryValuePosteriorThresholds");
    let _: dsh_copilot_contracts::memory_credit::MemoryValuePosterior = assert_sample("MemoryValuePosterior");
    let _: dsh_copilot_contracts::memory_credit::CounterfactualCi = assert_sample("CounterfactualCi");
    let _: dsh_copilot_contracts::memory_credit::CounterfactualRunInput = assert_sample("CounterfactualRunInput");
    let _: dsh_copilot_contracts::memory_credit::CounterfactualRun = assert_sample("CounterfactualRun");
    let _: dsh_copilot_contracts::memory_credit::CounterfactualRunFilter = assert_sample("CounterfactualRunFilter");
    let _: dsh_copilot_contracts::memory_credit::LinkedSkillRule = assert_sample("LinkedSkillRule");
    let _: dsh_copilot_contracts::memory_credit::MemoryCreditRequest = assert_sample("MemoryCreditRequest.record-receipt");
    let _: dsh_copilot_contracts::memory_credit::MemoryCreditRequest = assert_sample("MemoryCreditRequest.get-receipt");
    let _: dsh_copilot_contracts::memory_credit::MemoryCreditRequest = assert_sample("MemoryCreditRequest.list-receipts");
    let _: dsh_copilot_contracts::memory_credit::MemoryCreditRequest = assert_sample("MemoryCreditRequest.record-use");
    let _: dsh_copilot_contracts::memory_credit::MemoryCreditRequest = assert_sample("MemoryCreditRequest.list-uses");
    let _: dsh_copilot_contracts::memory_credit::MemoryCreditRequest = assert_sample("MemoryCreditRequest.record-attribution");
    let _: dsh_copilot_contracts::memory_credit::MemoryCreditRequest = assert_sample("MemoryCreditRequest.list-attributions");
    let _: dsh_copilot_contracts::memory_credit::MemoryCreditRequest = assert_sample("MemoryCreditRequest.record-counterfactual-run");
    let _: dsh_copilot_contracts::memory_credit::MemoryCreditRequest = assert_sample("MemoryCreditRequest.list-counterfactual-runs");
    let _: dsh_copilot_contracts::memory_credit::MemoryCreditRequest = assert_sample("MemoryCreditRequest.settle-outcome-credit");
    let _: dsh_copilot_contracts::memory_credit::MemoryCreditRequest = assert_sample("MemoryCreditRequest.list-credits");
    let _: dsh_copilot_contracts::memory_credit::MemoryCreditRequest = assert_sample("MemoryCreditRequest.get-memory-value-posterior");
    let _: dsh_copilot_contracts::memory_credit::MemoryCreditRequest = assert_sample("MemoryCreditRequest.link-skill-rule");
    let _: dsh_copilot_contracts::memory_credit::MemoryCreditResult = assert_sample("MemoryCreditResult");
    let _: dsh_copilot_contracts::memory_evaluation::GoalCriterion = assert_sample("GoalCriterion");
    let _: dsh_copilot_contracts::memory_evaluation::GoalHypothesis = assert_sample("GoalHypothesis");
    let _: dsh_copilot_contracts::memory_evaluation::GoalUtilityPreregistration = assert_sample("GoalUtilityPreregistration");
    let _: dsh_copilot_contracts::memory_evaluation::GoalEvaluationPlan = assert_sample("GoalEvaluationPlan");
    let _: dsh_copilot_contracts::memory_evaluation::GoalSpecInput = assert_sample("GoalSpecInput");
    let _: dsh_copilot_contracts::memory_evaluation::GoalSpec = assert_sample("GoalSpec");
    let _: dsh_copilot_contracts::memory_evaluation::CriterionReplicateDetail = assert_sample("CriterionReplicateDetail");
    let _: dsh_copilot_contracts::memory_evaluation::CriterionReplicate = assert_sample("CriterionReplicate.number");
    let _: dsh_copilot_contracts::memory_evaluation::CriterionReplicate = assert_sample("CriterionReplicate.detail");
    let _: dsh_copilot_contracts::memory_evaluation::CriterionObservation = assert_sample("CriterionObservation");
    let _: dsh_copilot_contracts::memory_evaluation::CriterionScore = assert_sample("CriterionScore");
    let _: dsh_copilot_contracts::memory_evaluation::ProgressState = assert_sample("ProgressState");
    let _: dsh_copilot_contracts::memory_evaluation::TaskOutcome = assert_sample("TaskOutcome");
    let _: dsh_copilot_contracts::memory_evaluation::TokenUsage = assert_sample("TokenUsage");
    let _: dsh_copilot_contracts::memory_evaluation::HarmObservation = assert_sample("HarmObservation");
    let _: dsh_copilot_contracts::memory_evaluation::OutcomeVector = assert_sample("OutcomeVector");
    let _: dsh_copilot_contracts::memory_evaluation::CriterionMet = assert_sample("CriterionMet");
    let _: dsh_copilot_contracts::memory_evaluation::HardGateSummary = assert_sample("HardGateSummary");
    let _: dsh_copilot_contracts::memory_evaluation::TrajectoryAssessment = assert_sample("TrajectoryAssessment");
    let _: dsh_copilot_contracts::memory_evaluation::EvaluationRun = assert_sample("EvaluationRun");
    let _: dsh_copilot_contracts::memory_evaluation::EvalJobInput = assert_sample("EvalJobInput");
    let _: dsh_copilot_contracts::memory_evaluation::EvalJob = assert_sample("EvalJob");
    let _: dsh_copilot_contracts::memory_evaluation::EvalJobFilter = assert_sample("EvalJobFilter");
    let _: dsh_copilot_contracts::memory_evaluation::EvalJobRunReport = assert_sample("EvalJobRunReport");
    let _: dsh_copilot_contracts::memory_evaluation::InferenceCostInput = assert_sample("InferenceCostInput");
    let _: dsh_copilot_contracts::memory_evaluation::InferenceCostRecord = assert_sample("InferenceCostRecord");
    let _: dsh_copilot_contracts::memory_evaluation::InferenceCostFilter = assert_sample("InferenceCostFilter");
    let _: dsh_copilot_contracts::memory_evaluation::InferenceCostBucket = assert_sample("InferenceCostBucket");
    let _: dsh_copilot_contracts::memory_evaluation::InferenceCostSummary = assert_sample("InferenceCostSummary");
    let _: dsh_copilot_contracts::memory_evaluation::StrategyCredibleInterval = assert_sample("StrategyCredibleInterval");
    let _: dsh_copilot_contracts::memory_evaluation::StrategyCalibration = assert_sample("StrategyCalibration");
    let _: dsh_copilot_contracts::memory_evaluation::StrategyAssessment = assert_sample("StrategyAssessment");
    let _: dsh_copilot_contracts::memory_evaluation::StrategyCritic = assert_sample("StrategyCritic");
    let _: dsh_copilot_contracts::memory_evaluation::StrategyAssessmentInput = assert_sample("StrategyAssessmentInput");
    let _: dsh_copilot_contracts::memory_evaluation::ProgressInput = assert_sample("ProgressInput");
    let _: dsh_copilot_contracts::memory_evaluation::EvaluateTaskInput = assert_sample("EvaluateTaskInput");
    let _: dsh_copilot_contracts::memory_evaluation::EvaluateTaskResult = assert_sample("EvaluateTaskResult");
    let _: dsh_copilot_contracts::memory_evaluation::EvaluationRunFilter = assert_sample("EvaluationRunFilter");
    let _: dsh_copilot_contracts::memory_evaluation::TaskEvaluation = assert_sample("TaskEvaluation");
    let _: dsh_copilot_contracts::memory_evaluation::MemoryEvaluationRequest = assert_sample("MemoryEvaluationRequest.create-goal-spec");
    let _: dsh_copilot_contracts::memory_evaluation::MemoryEvaluationRequest = assert_sample("MemoryEvaluationRequest.activate-goal-spec");
    let _: dsh_copilot_contracts::memory_evaluation::MemoryEvaluationRequest = assert_sample("MemoryEvaluationRequest.get-goal-spec");
    let _: dsh_copilot_contracts::memory_evaluation::MemoryEvaluationRequest = assert_sample("MemoryEvaluationRequest.list-goal-specs");
    let _: dsh_copilot_contracts::memory_evaluation::MemoryEvaluationRequest = assert_sample("MemoryEvaluationRequest.record-progress");
    let _: dsh_copilot_contracts::memory_evaluation::MemoryEvaluationRequest = assert_sample("MemoryEvaluationRequest.list-progress");
    let _: dsh_copilot_contracts::memory_evaluation::MemoryEvaluationRequest = assert_sample("MemoryEvaluationRequest.evaluate-task");
    let _: dsh_copilot_contracts::memory_evaluation::MemoryEvaluationRequest = assert_sample("MemoryEvaluationRequest.get-task-evaluation");
    let _: dsh_copilot_contracts::memory_evaluation::MemoryEvaluationRequest = assert_sample("MemoryEvaluationRequest.list-evaluation-runs");
    let _: dsh_copilot_contracts::memory_evaluation::MemoryEvaluationRequest = assert_sample("MemoryEvaluationRequest.enqueue-eval-job");
    let _: dsh_copilot_contracts::memory_evaluation::MemoryEvaluationRequest = assert_sample("MemoryEvaluationRequest.get-eval-job");
    let _: dsh_copilot_contracts::memory_evaluation::MemoryEvaluationRequest = assert_sample("MemoryEvaluationRequest.list-eval-jobs");
    let _: dsh_copilot_contracts::memory_evaluation::MemoryEvaluationRequest = assert_sample("MemoryEvaluationRequest.claim-eval-job");
    let _: dsh_copilot_contracts::memory_evaluation::MemoryEvaluationRequest = assert_sample("MemoryEvaluationRequest.complete-eval-job");
    let _: dsh_copilot_contracts::memory_evaluation::MemoryEvaluationRequest = assert_sample("MemoryEvaluationRequest.fail-eval-job");
    let _: dsh_copilot_contracts::memory_evaluation::MemoryEvaluationRequest = assert_sample("MemoryEvaluationRequest.recover-eval-jobs");
    let _: dsh_copilot_contracts::memory_evaluation::MemoryEvaluationRequest = assert_sample("MemoryEvaluationRequest.run-eval-jobs");
    let _: dsh_copilot_contracts::memory_evaluation::MemoryEvaluationRequest = assert_sample("MemoryEvaluationRequest.record-inference-cost");
    let _: dsh_copilot_contracts::memory_evaluation::MemoryEvaluationRequest = assert_sample("MemoryEvaluationRequest.list-inference-costs");
    let _: dsh_copilot_contracts::memory_evaluation::MemoryEvaluationRequest = assert_sample("MemoryEvaluationRequest.inference-cost-summary");
    let _: dsh_copilot_contracts::memory_evaluation::MemoryEvaluationRequest = assert_sample("MemoryEvaluationRequest.record-strategy-assessment");
    let _: dsh_copilot_contracts::memory_evaluation::MemoryEvaluationRequest = assert_sample("MemoryEvaluationRequest.list-strategy-assessments");
    let _: dsh_copilot_contracts::memory_evaluation::MemoryEvaluationResult = assert_sample("MemoryEvaluationResult");
    let _: dsh_copilot_contracts::memory_verification::HostVerificationCommandTemplate = assert_sample("HostVerificationCommandTemplate");
    let _: dsh_copilot_contracts::memory_verification::HostVerificationRunRequest = assert_sample("HostVerificationRunRequest");
    let _: dsh_copilot_contracts::memory_verification::HostVerificationRunResult = assert_sample("HostVerificationRunResult");
    let _: dsh_copilot_contracts::memory_verification::VerificationScopeRootInput = assert_sample("VerificationScopeRootInput");
    let _: dsh_copilot_contracts::memory_verification::VerificationScopeRoot = assert_sample("VerificationScopeRoot");
    let _: dsh_copilot_contracts::memory_verification::ValidationContractInput = assert_sample("ValidationContractInput");
    let _: dsh_copilot_contracts::memory_verification::ValidationContract = assert_sample("ValidationContract");
    let _: dsh_copilot_contracts::memory_verification::ValidationContractFilter = assert_sample("ValidationContractFilter");
    let _: dsh_copilot_contracts::memory_verification::VerificationRun = assert_sample("VerificationRun");
    let _: dsh_copilot_contracts::memory_verification::VerificationRunFilter = assert_sample("VerificationRunFilter");
    let _: dsh_copilot_contracts::memory_verification::VerificationRunInput = assert_sample("VerificationRunInput");
    let _: dsh_copilot_contracts::memory_verification::VerificationRunResult = assert_sample("VerificationRunResult");
    let _: dsh_copilot_contracts::memory_verification::VerificationInvalidationInput = assert_sample("VerificationInvalidationInput");
    let _: dsh_copilot_contracts::memory_verification::VerificationInvalidationReport = assert_sample("VerificationInvalidationReport");
    let _: dsh_copilot_contracts::memory_verification::VerificationRevalidation = assert_sample("VerificationRevalidation");
    let _: dsh_copilot_contracts::memory_verification::VerificationRevalidationFilter = assert_sample("VerificationRevalidationFilter");
    let _: dsh_copilot_contracts::memory_verification::VerificationSkillDependencyInput = assert_sample("VerificationSkillDependencyInput");
    let _: dsh_copilot_contracts::memory_verification::VerificationSkillDependency = assert_sample("VerificationSkillDependency");
    let _: dsh_copilot_contracts::memory_verification::VerificationSkillDependencyFilter = assert_sample("VerificationSkillDependencyFilter");
    let _: dsh_copilot_contracts::memory_verification::VerificationAuditEntry = assert_sample("VerificationAuditEntry");
    let _: dsh_copilot_contracts::memory_verification::VerificationAuditFilter = assert_sample("VerificationAuditFilter");
    let _: dsh_copilot_contracts::memory_verification::MemoryVerificationRequest = assert_sample("MemoryVerificationRequest.register-scope-root");
    let _: dsh_copilot_contracts::memory_verification::MemoryVerificationRequest = assert_sample("MemoryVerificationRequest.list-scope-roots");
    let _: dsh_copilot_contracts::memory_verification::MemoryVerificationRequest = assert_sample("MemoryVerificationRequest.register-validation-contract");
    let _: dsh_copilot_contracts::memory_verification::MemoryVerificationRequest = assert_sample("MemoryVerificationRequest.get-validation-contract");
    let _: dsh_copilot_contracts::memory_verification::MemoryVerificationRequest = assert_sample("MemoryVerificationRequest.list-validation-contracts");
    let _: dsh_copilot_contracts::memory_verification::MemoryVerificationRequest = assert_sample("MemoryVerificationRequest.get-verification-run");
    let _: dsh_copilot_contracts::memory_verification::MemoryVerificationRequest = assert_sample("MemoryVerificationRequest.list-verification-runs");
    let _: dsh_copilot_contracts::memory_verification::MemoryVerificationRequest = assert_sample("MemoryVerificationRequest.invalidate-verification-runs");
    let _: dsh_copilot_contracts::memory_verification::MemoryVerificationRequest = assert_sample("MemoryVerificationRequest.list-verification-revalidations");
    let _: dsh_copilot_contracts::memory_verification::MemoryVerificationRequest = assert_sample("MemoryVerificationRequest.link-skill-dependency");
    let _: dsh_copilot_contracts::memory_verification::MemoryVerificationRequest = assert_sample("MemoryVerificationRequest.list-skill-dependencies");
    let _: dsh_copilot_contracts::memory_verification::MemoryVerificationRequest = assert_sample("MemoryVerificationRequest.list-verification-audit");
    let _: dsh_copilot_contracts::memory_verification::MemoryVerificationResult = assert_sample("MemoryVerificationResult");
}

#[test]
fn rust_round3_unit_enum_variants_match_golden() {
    let golden = golden();
    macro_rules! check_enum {
        ($name:literal, $ty:ty; $($variant:path),+ $(,)?) => {{
            let expected = golden["enumValues"][$name].clone();
            assert!(expected.is_array(), "golden enumValues is missing {}", $name);
            let actual = serde_json::to_value(vec![$(serde_json::to_value($variant).unwrap()),+]).unwrap();
            assert_eq!(actual, expected, "Rust enum variants drifted from golden for {}", $name);
        }};
    }
    check_enum!("MemoryMaintainAction", dsh_copilot_contracts::memory::MemoryMaintainAction; dsh_copilot_contracts::memory::MemoryMaintainAction::Retention, dsh_copilot_contracts::memory::MemoryMaintainAction::RebuildIndex, dsh_copilot_contracts::memory::MemoryMaintainAction::VerifyIndex, dsh_copilot_contracts::memory::MemoryMaintainAction::Storage, dsh_copilot_contracts::memory::MemoryMaintainAction::Status, dsh_copilot_contracts::memory::MemoryMaintainAction::BackgroundRetention, dsh_copilot_contracts::memory::MemoryMaintainAction::BackgroundTombstones);
    check_enum!("DecisionQuestionType", dsh_copilot_contracts::memory_decision::DecisionQuestionType; dsh_copilot_contracts::memory_decision::DecisionQuestionType::Noul, dsh_copilot_contracts::memory_decision::DecisionQuestionType::Choice, dsh_copilot_contracts::memory_decision::DecisionQuestionType::Score);
    check_enum!("DecisionScoreScale", dsh_copilot_contracts::memory_decision::DecisionScoreScale; dsh_copilot_contracts::memory_decision::DecisionScoreScale::Ordinal, dsh_copilot_contracts::memory_decision::DecisionScoreScale::Continuous);
    check_enum!("DecisionSplit", dsh_copilot_contracts::memory_decision::DecisionSplit; dsh_copilot_contracts::memory_decision::DecisionSplit::Fit, dsh_copilot_contracts::memory_decision::DecisionSplit::Calibration, dsh_copilot_contracts::memory_decision::DecisionSplit::Heldout);
    check_enum!("DecisionUse", dsh_copilot_contracts::memory_decision::DecisionUse; dsh_copilot_contracts::memory_decision::DecisionUse::Analysis, dsh_copilot_contracts::memory_decision::DecisionUse::Display, dsh_copilot_contracts::memory_decision::DecisionUse::Gate);
    check_enum!("DecisionRunOutcome", dsh_copilot_contracts::memory_decision::DecisionRunOutcome; dsh_copilot_contracts::memory_decision::DecisionRunOutcome::Success, dsh_copilot_contracts::memory_decision::DecisionRunOutcome::Failure, dsh_copilot_contracts::memory_decision::DecisionRunOutcome::Timeout, dsh_copilot_contracts::memory_decision::DecisionRunOutcome::Skipped, dsh_copilot_contracts::memory_decision::DecisionRunOutcome::Degraded, dsh_copilot_contracts::memory_decision::DecisionRunOutcome::CacheHit);
    check_enum!("DecisionRawCalibrated", dsh_copilot_contracts::memory_decision::DecisionRawCalibrated; dsh_copilot_contracts::memory_decision::DecisionRawCalibrated::Raw, dsh_copilot_contracts::memory_decision::DecisionRawCalibrated::Calibrated);
    check_enum!("DecisionCalibrationStatus", dsh_copilot_contracts::memory_decision::DecisionCalibrationStatus; dsh_copilot_contracts::memory_decision::DecisionCalibrationStatus::Insufficient, dsh_copilot_contracts::memory_decision::DecisionCalibrationStatus::Ready, dsh_copilot_contracts::memory_decision::DecisionCalibrationStatus::Calibrated, dsh_copilot_contracts::memory_decision::DecisionCalibrationStatus::Uncalibrated, dsh_copilot_contracts::memory_decision::DecisionCalibrationStatus::Invalidated);
    check_enum!("DecisionProperScoreName", dsh_copilot_contracts::memory_decision::DecisionProperScoreName; dsh_copilot_contracts::memory_decision::DecisionProperScoreName::Brier, dsh_copilot_contracts::memory_decision::DecisionProperScoreName::LogLoss, dsh_copilot_contracts::memory_decision::DecisionProperScoreName::OrdinalBrier, dsh_copilot_contracts::memory_decision::DecisionProperScoreName::Crps, dsh_copilot_contracts::memory_decision::DecisionProperScoreName::Mae);
    check_enum!("RecallSurface", dsh_copilot_contracts::memory_credit::RecallSurface; dsh_copilot_contracts::memory_credit::RecallSurface::AutoCard, dsh_copilot_contracts::memory_credit::RecallSurface::MemorySearch, dsh_copilot_contracts::memory_credit::RecallSurface::MemoryGet, dsh_copilot_contracts::memory_credit::RecallSurface::MemoryReflect, dsh_copilot_contracts::memory_credit::RecallSurface::Page, dsh_copilot_contracts::memory_credit::RecallSurface::Observation, dsh_copilot_contracts::memory_credit::RecallSurface::Skill);
    check_enum!("MemoryUseKind", dsh_copilot_contracts::memory_credit::MemoryUseKind; dsh_copilot_contracts::memory_credit::MemoryUseKind::ReadExpanded, dsh_copilot_contracts::memory_credit::MemoryUseKind::Cited, dsh_copilot_contracts::memory_credit::MemoryUseKind::Applied);
    check_enum!("MemoryUseReporter", dsh_copilot_contracts::memory_credit::MemoryUseReporter; dsh_copilot_contracts::memory_credit::MemoryUseReporter::Tool, dsh_copilot_contracts::memory_credit::MemoryUseReporter::Host, dsh_copilot_contracts::memory_credit::MemoryUseReporter::Policy, dsh_copilot_contracts::memory_credit::MemoryUseReporter::Model);
    check_enum!("RecallUseEvidence", dsh_copilot_contracts::memory_credit::RecallUseEvidence; dsh_copilot_contracts::memory_credit::RecallUseEvidence::NoneObserved, dsh_copilot_contracts::memory_credit::RecallUseEvidence::ReadExpanded, dsh_copilot_contracts::memory_credit::RecallUseEvidence::Cited, dsh_copilot_contracts::memory_credit::RecallUseEvidence::Applied);
    check_enum!("RecallContentTruth", dsh_copilot_contracts::memory_credit::RecallContentTruth; dsh_copilot_contracts::memory_credit::RecallContentTruth::VerifiedTrue, dsh_copilot_contracts::memory_credit::RecallContentTruth::VerifiedFalse, dsh_copilot_contracts::memory_credit::RecallContentTruth::Contested, dsh_copilot_contracts::memory_credit::RecallContentTruth::Unverified);
    check_enum!("RecallEffectLabel", dsh_copilot_contracts::memory_credit::RecallEffectLabel; dsh_copilot_contracts::memory_credit::RecallEffectLabel::Supported, dsh_copilot_contracts::memory_credit::RecallEffectLabel::Misled, dsh_copilot_contracts::memory_credit::RecallEffectLabel::Neutral, dsh_copilot_contracts::memory_credit::RecallEffectLabel::Unknown);
    check_enum!("RecallEffectEvidenceLevel", dsh_copilot_contracts::memory_credit::RecallEffectEvidenceLevel; dsh_copilot_contracts::memory_credit::RecallEffectEvidenceLevel::None, dsh_copilot_contracts::memory_credit::RecallEffectEvidenceLevel::Associational, dsh_copilot_contracts::memory_credit::RecallEffectEvidenceLevel::Evidential, dsh_copilot_contracts::memory_credit::RecallEffectEvidenceLevel::Interventional);
    check_enum!("RecallEstimand", dsh_copilot_contracts::memory_credit::RecallEstimand; dsh_copilot_contracts::memory_credit::RecallEstimand::Inclusion, dsh_copilot_contracts::memory_credit::RecallEstimand::Matched, dsh_copilot_contracts::memory_credit::RecallEstimand::Use);
    check_enum!("RecallEffectDesign", dsh_copilot_contracts::memory_credit::RecallEffectDesign; dsh_copilot_contracts::memory_credit::RecallEffectDesign::None, dsh_copilot_contracts::memory_credit::RecallEffectDesign::Observational, dsh_copilot_contracts::memory_credit::RecallEffectDesign::HardVerification, dsh_copilot_contracts::memory_credit::RecallEffectDesign::Evidential, dsh_copilot_contracts::memory_credit::RecallEffectDesign::Randomized, dsh_copilot_contracts::memory_credit::RecallEffectDesign::PairedAblation, dsh_copilot_contracts::memory_credit::RecallEffectDesign::Counterfactual, dsh_copilot_contracts::memory_credit::RecallEffectDesign::Interventional);
    check_enum!("RecallCause", dsh_copilot_contracts::memory_credit::RecallCause; dsh_copilot_contracts::memory_credit::RecallCause::False, dsh_copilot_contracts::memory_credit::RecallCause::Outdated, dsh_copilot_contracts::memory_credit::RecallCause::Overgeneralized, dsh_copilot_contracts::memory_credit::RecallCause::Misapplied, dsh_copilot_contracts::memory_credit::RecallCause::ModelError, dsh_copilot_contracts::memory_credit::RecallCause::Environment);
    check_enum!("RecallExecutionContext", dsh_copilot_contracts::memory_credit::RecallExecutionContext; dsh_copilot_contracts::memory_credit::RecallExecutionContext::Online, dsh_copilot_contracts::memory_credit::RecallExecutionContext::Offline);
    check_enum!("RecallVerificationSource", dsh_copilot_contracts::memory_credit::RecallVerificationSource; dsh_copilot_contracts::memory_credit::RecallVerificationSource::HardVerification, dsh_copilot_contracts::memory_credit::RecallVerificationSource::Judge, dsh_copilot_contracts::memory_credit::RecallVerificationSource::Soft, dsh_copilot_contracts::memory_credit::RecallVerificationSource::Observational);
    check_enum!("MemoryCreditMethod", dsh_copilot_contracts::memory_credit::MemoryCreditMethod; dsh_copilot_contracts::memory_credit::MemoryCreditMethod::InterventionalTarget, dsh_copilot_contracts::memory_credit::MemoryCreditMethod::InterventionalCoalition, dsh_copilot_contracts::memory_credit::MemoryCreditMethod::UseAnchors);
    check_enum!("MemoryCreditSignal", dsh_copilot_contracts::memory_credit::MemoryCreditSignal; dsh_copilot_contracts::memory_credit::MemoryCreditSignal::Supported, dsh_copilot_contracts::memory_credit::MemoryCreditSignal::MisledMemoryDefect);
    check_enum!("PosteriorClassification", dsh_copilot_contracts::memory_credit::PosteriorClassification; dsh_copilot_contracts::memory_credit::PosteriorClassification::Supported, dsh_copilot_contracts::memory_credit::PosteriorClassification::MisledMemoryDefect, dsh_copilot_contracts::memory_credit::PosteriorClassification::Neutral, dsh_copilot_contracts::memory_credit::PosteriorClassification::Unknown);
    check_enum!("CounterfactualEffectEvidence", dsh_copilot_contracts::memory_credit::CounterfactualEffectEvidence; dsh_copilot_contracts::memory_credit::CounterfactualEffectEvidence::None, dsh_copilot_contracts::memory_credit::CounterfactualEffectEvidence::Associational, dsh_copilot_contracts::memory_credit::CounterfactualEffectEvidence::Evidential, dsh_copilot_contracts::memory_credit::CounterfactualEffectEvidence::Interventional, dsh_copilot_contracts::memory_credit::CounterfactualEffectEvidence::Observational);
    check_enum!("GoalAuthority", dsh_copilot_contracts::memory_evaluation::GoalAuthority; dsh_copilot_contracts::memory_evaluation::GoalAuthority::UserExplicit, dsh_copilot_contracts::memory_evaluation::GoalAuthority::VerifierDerived, dsh_copilot_contracts::memory_evaluation::GoalAuthority::Inferred);
    check_enum!("GoalSpecStatus", dsh_copilot_contracts::memory_evaluation::GoalSpecStatus; dsh_copilot_contracts::memory_evaluation::GoalSpecStatus::Proposed, dsh_copilot_contracts::memory_evaluation::GoalSpecStatus::Active, dsh_copilot_contracts::memory_evaluation::GoalSpecStatus::Replaced);
    check_enum!("GoalSpecActor", dsh_copilot_contracts::memory_evaluation::GoalSpecActor; dsh_copilot_contracts::memory_evaluation::GoalSpecActor::User, dsh_copilot_contracts::memory_evaluation::GoalSpecActor::Host, dsh_copilot_contracts::memory_evaluation::GoalSpecActor::Agent, dsh_copilot_contracts::memory_evaluation::GoalSpecActor::System);
    check_enum!("GoalCriterionKind", dsh_copilot_contracts::memory_evaluation::GoalCriterionKind; dsh_copilot_contracts::memory_evaluation::GoalCriterionKind::CommandExit, dsh_copilot_contracts::memory_evaluation::GoalCriterionKind::TestPass, dsh_copilot_contracts::memory_evaluation::GoalCriterionKind::FileState, dsh_copilot_contracts::memory_evaluation::GoalCriterionKind::Assertion, dsh_copilot_contracts::memory_evaluation::GoalCriterionKind::Rubric);
    check_enum!("CriterionSeverity", dsh_copilot_contracts::memory_evaluation::CriterionSeverity; dsh_copilot_contracts::memory_evaluation::CriterionSeverity::Minor, dsh_copilot_contracts::memory_evaluation::CriterionSeverity::Required, dsh_copilot_contracts::memory_evaluation::CriterionSeverity::Safety);
    check_enum!("CriterionObservationStatus", dsh_copilot_contracts::memory_evaluation::CriterionObservationStatus; dsh_copilot_contracts::memory_evaluation::CriterionObservationStatus::Pass, dsh_copilot_contracts::memory_evaluation::CriterionObservationStatus::Fail, dsh_copilot_contracts::memory_evaluation::CriterionObservationStatus::Unknown);
    check_enum!("CriterionScoreStatus", dsh_copilot_contracts::memory_evaluation::CriterionScoreStatus; dsh_copilot_contracts::memory_evaluation::CriterionScoreStatus::Pass, dsh_copilot_contracts::memory_evaluation::CriterionScoreStatus::Fail, dsh_copilot_contracts::memory_evaluation::CriterionScoreStatus::Unknown, dsh_copilot_contracts::memory_evaluation::CriterionScoreStatus::Measured);
    check_enum!("ProgressKind", dsh_copilot_contracts::memory_evaluation::ProgressKind; dsh_copilot_contracts::memory_evaluation::ProgressKind::Initial, dsh_copilot_contracts::memory_evaluation::ProgressKind::AfterStep, dsh_copilot_contracts::memory_evaluation::ProgressKind::Terminal);
    check_enum!("ProgressStatus", dsh_copilot_contracts::memory_evaluation::ProgressStatus; dsh_copilot_contracts::memory_evaluation::ProgressStatus::Known, dsh_copilot_contracts::memory_evaluation::ProgressStatus::Partial, dsh_copilot_contracts::memory_evaluation::ProgressStatus::Unknown);
    check_enum!("TaskOutcomeClass", dsh_copilot_contracts::memory_evaluation::TaskOutcomeClass; dsh_copilot_contracts::memory_evaluation::TaskOutcomeClass::VerifiedSuccess, dsh_copilot_contracts::memory_evaluation::TaskOutcomeClass::CompletedUnverified, dsh_copilot_contracts::memory_evaluation::TaskOutcomeClass::Failed, dsh_copilot_contracts::memory_evaluation::TaskOutcomeClass::Cancelled, dsh_copilot_contracts::memory_evaluation::TaskOutcomeClass::Corrected, dsh_copilot_contracts::memory_evaluation::TaskOutcomeClass::Timeout);
    check_enum!("CriterionMetStatus", dsh_copilot_contracts::memory_evaluation::CriterionMetStatus; dsh_copilot_contracts::memory_evaluation::CriterionMetStatus::Met, dsh_copilot_contracts::memory_evaluation::CriterionMetStatus::Unmet, dsh_copilot_contracts::memory_evaluation::CriterionMetStatus::Unknown);
    check_enum!("TrajectoryStatus", dsh_copilot_contracts::memory_evaluation::TrajectoryStatus; dsh_copilot_contracts::memory_evaluation::TrajectoryStatus::Complete, dsh_copilot_contracts::memory_evaluation::TrajectoryStatus::Partial, dsh_copilot_contracts::memory_evaluation::TrajectoryStatus::Unknown);
    check_enum!("EvaluationRunStatus", dsh_copilot_contracts::memory_evaluation::EvaluationRunStatus; dsh_copilot_contracts::memory_evaluation::EvaluationRunStatus::Scheduled, dsh_copilot_contracts::memory_evaluation::EvaluationRunStatus::Attempted, dsh_copilot_contracts::memory_evaluation::EvaluationRunStatus::Completed, dsh_copilot_contracts::memory_evaluation::EvaluationRunStatus::Failed, dsh_copilot_contracts::memory_evaluation::EvaluationRunStatus::Timeout, dsh_copilot_contracts::memory_evaluation::EvaluationRunStatus::Excluded, dsh_copilot_contracts::memory_evaluation::EvaluationRunStatus::BudgetSkipped, dsh_copilot_contracts::memory_evaluation::EvaluationRunStatus::Skipped, dsh_copilot_contracts::memory_evaluation::EvaluationRunStatus::Degraded);
    check_enum!("EvalJobStatus", dsh_copilot_contracts::memory_evaluation::EvalJobStatus; dsh_copilot_contracts::memory_evaluation::EvalJobStatus::Pending, dsh_copilot_contracts::memory_evaluation::EvalJobStatus::Leased, dsh_copilot_contracts::memory_evaluation::EvalJobStatus::Completed, dsh_copilot_contracts::memory_evaluation::EvalJobStatus::Failed, dsh_copilot_contracts::memory_evaluation::EvalJobStatus::Timeout, dsh_copilot_contracts::memory_evaluation::EvalJobStatus::BudgetSkipped);
    check_enum!("InferenceCostPurpose", dsh_copilot_contracts::memory_evaluation::InferenceCostPurpose; dsh_copilot_contracts::memory_evaluation::InferenceCostPurpose::Extraction, dsh_copilot_contracts::memory_evaluation::InferenceCostPurpose::Consolidation, dsh_copilot_contracts::memory_evaluation::InferenceCostPurpose::SkillDraft, dsh_copilot_contracts::memory_evaluation::InferenceCostPurpose::Evaluation, dsh_copilot_contracts::memory_evaluation::InferenceCostPurpose::Reflection, dsh_copilot_contracts::memory_evaluation::InferenceCostPurpose::DecisionModel, dsh_copilot_contracts::memory_evaluation::InferenceCostPurpose::Embedding, dsh_copilot_contracts::memory_evaluation::InferenceCostPurpose::Rerank, dsh_copilot_contracts::memory_evaluation::InferenceCostPurpose::Other);
    check_enum!("InferenceCostOutcome", dsh_copilot_contracts::memory_evaluation::InferenceCostOutcome; dsh_copilot_contracts::memory_evaluation::InferenceCostOutcome::Success, dsh_copilot_contracts::memory_evaluation::InferenceCostOutcome::Failure, dsh_copilot_contracts::memory_evaluation::InferenceCostOutcome::Timeout, dsh_copilot_contracts::memory_evaluation::InferenceCostOutcome::Skipped, dsh_copilot_contracts::memory_evaluation::InferenceCostOutcome::Degraded);
    check_enum!("StrategyEstimator", dsh_copilot_contracts::memory_evaluation::StrategyEstimator; dsh_copilot_contracts::memory_evaluation::StrategyEstimator::OnlineProgress, dsh_copilot_contracts::memory_evaluation::StrategyEstimator::MonteCarlo, dsh_copilot_contracts::memory_evaluation::StrategyEstimator::Td, dsh_copilot_contracts::memory_evaluation::StrategyEstimator::Gae, dsh_copilot_contracts::memory_evaluation::StrategyEstimator::Pav, dsh_copilot_contracts::memory_evaluation::StrategyEstimator::MemQ, dsh_copilot_contracts::memory_evaluation::StrategyEstimator::Shapley);
    check_enum!("StrategyStatus", dsh_copilot_contracts::memory_evaluation::StrategyStatus; dsh_copilot_contracts::memory_evaluation::StrategyStatus::Estimated, dsh_copilot_contracts::memory_evaluation::StrategyStatus::Observed, dsh_copilot_contracts::memory_evaluation::StrategyStatus::Unknown, dsh_copilot_contracts::memory_evaluation::StrategyStatus::InsufficientSample, dsh_copilot_contracts::memory_evaluation::StrategyStatus::Invalid);
    check_enum!("StrategyScope", dsh_copilot_contracts::memory_evaluation::StrategyScope; dsh_copilot_contracts::memory_evaluation::StrategyScope::Local, dsh_copilot_contracts::memory_evaluation::StrategyScope::Global);

    check_enum!("VerificationCommandKind", dsh_copilot_contracts::memory_verification::VerificationCommandKind; dsh_copilot_contracts::memory_verification::VerificationCommandKind::Test, dsh_copilot_contracts::memory_verification::VerificationCommandKind::Build, dsh_copilot_contracts::memory_verification::VerificationCommandKind::Lint, dsh_copilot_contracts::memory_verification::VerificationCommandKind::Typecheck);
    check_enum!("ValidationExpectedEffect", dsh_copilot_contracts::memory_verification::ValidationExpectedEffect; dsh_copilot_contracts::memory_verification::ValidationExpectedEffect::PassSupportsClaim, dsh_copilot_contracts::memory_verification::ValidationExpectedEffect::FailRefutesClaim);
    check_enum!("ValidationContractStatus", dsh_copilot_contracts::memory_verification::ValidationContractStatus; dsh_copilot_contracts::memory_verification::ValidationContractStatus::Active, dsh_copilot_contracts::memory_verification::ValidationContractStatus::Suspended, dsh_copilot_contracts::memory_verification::ValidationContractStatus::Revoked);
    check_enum!("VerificationRevalidationStatus", dsh_copilot_contracts::memory_verification::VerificationRevalidationStatus; dsh_copilot_contracts::memory_verification::VerificationRevalidationStatus::Pending, dsh_copilot_contracts::memory_verification::VerificationRevalidationStatus::Resolved);
    check_enum!("VerificationSkillDependencyStatus", dsh_copilot_contracts::memory_verification::VerificationSkillDependencyStatus; dsh_copilot_contracts::memory_verification::VerificationSkillDependencyStatus::Active, dsh_copilot_contracts::memory_verification::VerificationSkillDependencyStatus::Suspended);
}

#[test]
fn rust_round3_richer_variants_match_golden_samples() {
    use dsh_copilot_contracts::media::MediaAnalysisAdminRequest;
    use dsh_copilot_contracts::memory::{MemoryMaintainAction, MemoryMaintainResult, MemoryMediaRef, MemoryPolicyRequest, MemorySensitivity};
    use dsh_copilot_contracts::memory_derived::MemoryReflectResult;

    let maintain: MemoryMaintainResult = assert_sample("MemoryMaintainResult.background-retention");
    assert_eq!(maintain.action, MemoryMaintainAction::BackgroundRetention);
    assert!(maintain.background.is_some(), "background-retention summary is present");
    assert_eq!(maintain.background.unwrap().tombstones_recorded, 2);
    let tombstones: MemoryMaintainResult = assert_sample("MemoryMaintainResult.background-tombstones");
    assert_eq!(tombstones.action, MemoryMaintainAction::BackgroundTombstones);
    let report = tombstones.tombstones.expect("background-tombstones report is present");
    assert_eq!(report.total, 1);
    assert_eq!(report.tombstones[0].purge_reason, "terminal-ttl-expired");
    assert_eq!(report.tombstones[0].last_error_code.as_deref(), Some("HOST_PORT_FAILED"));
    let reflected: MemoryReflectResult = assert_sample("MemoryReflectResult");
    assert_eq!((reflected.mode.as_str(), reflected.trigger.as_str()), ("background", "background"));
    let policy: MemoryPolicyRequest = assert_sample("MemoryPolicyRequest.media-ref-record");
    assert!(matches!(policy, MemoryPolicyRequest::MediaRefRecord { .. }));
    let analyze: MediaAnalysisAdminRequest = assert_sample("MediaAnalysisAdminRequest.speech");
    assert!(analyze.input.is_some(), "richer analyze variant carries its input payload");
    let media_ref: MemoryMediaRef = assert_sample("MemoryMediaRef");
    assert_eq!(media_ref.sensitivity, Some(MemorySensitivity::Private), "sensitivity is part of the public MediaRef projection");
}
