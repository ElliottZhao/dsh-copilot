use serde::{Deserialize, Serialize};

use crate::error::{
    CORE_DOMAIN_ERROR_CODES, DomainErrorCode, MEDIA_DOMAIN_ERROR_CODES, MEMORY_DOMAIN_ERROR_CODES,
    RETRYABLE_DOMAIN_ERROR_CODES,
};
use crate::version::{ContractVersions, current_versions};

pub const CONTRACT_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContractVersionsDto {
    pub core: u32,
    pub memory: u32,
    pub media: u32,
}

impl From<ContractVersions> for ContractVersionsDto {
    fn from(value: ContractVersions) -> Self {
        Self { core: value.core, memory: value.memory, media: value.media }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ContractMethods {
    #[serde(rename = "MemoryModule")]
    pub memory_module: Vec<String>,
    #[serde(rename = "MediaModule")]
    pub media_module: Vec<String>,
    #[serde(rename = "MemoryAdministration")]
    pub memory_administration: Vec<String>,
    #[serde(rename = "MediaAdministration")]
    pub media_administration: Vec<String>,
    #[serde(rename = "Reconnaissance")]
    pub reconnaissance: Vec<String>,
    #[serde(rename = "MemoryDecisionModule")]
    pub memory_decision_module: Vec<String>,
    #[serde(rename = "MemoryCreditModule")]
    pub memory_credit_module: Vec<String>,
    #[serde(rename = "MemoryEvaluationModule")]
    pub memory_evaluation_module: Vec<String>,
    #[serde(rename = "MemoryVerificationModule")]
    pub memory_verification_module: Vec<String>,
    #[serde(rename = "MemoryPromotionModule")]
    pub memory_promotion_module: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContractErrorCodes {
    pub core: Vec<DomainErrorCode>,
    pub memory: Vec<DomainErrorCode>,
    pub media: Vec<DomainErrorCode>,
    pub retryable_by_default: Vec<DomainErrorCode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContractManifest {
    pub schema_version: u32,
    pub versions: ContractVersionsDto,
    pub methods: ContractMethods,
    pub error_codes: ContractErrorCodes,
}

fn names(values: &[&str]) -> Vec<String> {
    values.iter().map(|value| (*value).to_owned()).collect()
}

/// Canonical camelCase method names. Typed traits use idiomatic snake_case Rust methods.
pub const MEMORY_USE_CASES: [&str; 6] = ["ingest", "recall", "remember", "govern", "transfer", "maintain"];
pub const MEMORY_ADMINISTRATION_METHODS: [&str; 6] =
    ["status", "query", "review", "manageSkills", "manageControl", "inspectAudit"];
pub const MEDIA_USE_CASES: [&str; 5] = ["open", "overview", "search", "read", "inspect"];
pub const MEDIA_ADMINISTRATION_METHODS: [&str; 8] =
    ["runtime", "index", "analyze", "maintain", "music", "inspectDelivery", "access", "recon"];
pub const RECONNAISSANCE_METHODS: [&str; 3] = ["ensure", "snapshot", "cancel"];

pub fn contract_manifest() -> ContractManifest {
    ContractManifest {
        schema_version: CONTRACT_SCHEMA_VERSION,
        versions: current_versions().into(),
        methods: ContractMethods {
            memory_module: names(&MEMORY_USE_CASES),
            media_module: names(&MEDIA_USE_CASES),
            memory_administration: names(&MEMORY_ADMINISTRATION_METHODS),
            media_administration: names(&MEDIA_ADMINISTRATION_METHODS),
            reconnaissance: names(&RECONNAISSANCE_METHODS),
            memory_decision_module: names(&["decision"]),
            memory_credit_module: names(&["credit"]),
            memory_evaluation_module: names(&["evaluation"]),
            memory_verification_module: names(&["verification", "verificationRun"]),
            memory_promotion_module: names(&["promotion"]),
        },
        error_codes: ContractErrorCodes {
            core: CORE_DOMAIN_ERROR_CODES.to_vec(),
            memory: MEMORY_DOMAIN_ERROR_CODES.to_vec(),
            media: MEDIA_DOMAIN_ERROR_CODES.to_vec(),
            retryable_by_default: RETRYABLE_DOMAIN_ERROR_CODES.to_vec(),
        },
    }
}
