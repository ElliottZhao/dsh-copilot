use serde::{Deserialize, Serialize};

pub const CORE_CONTRACT_VERSION: u32 = 1;
pub const MEMORY_CONTRACT_VERSION: u32 = 1;
pub const MEDIA_CONTRACT_VERSION: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContractVersions {
    pub core: u32,
    pub memory: u32,
    pub media: u32,
}

pub const fn current_versions() -> ContractVersions {
    ContractVersions {
        core: CORE_CONTRACT_VERSION,
        memory: MEMORY_CONTRACT_VERSION,
        media: MEDIA_CONTRACT_VERSION,
    }
}
