use dsh_copilot_contracts::core::{
    Actor, ArtifactRef, CallCtx, Principal, ScopeRef, TimeRange,
};
use dsh_copilot_contracts::error::{DomainErrorInfo, default_retryable};
use dsh_copilot_contracts::manifest::contract_manifest;
use dsh_copilot_contracts::memory::*;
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
