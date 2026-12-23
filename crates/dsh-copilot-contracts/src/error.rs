use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum DomainErrorCode {
    InvalidInput,
    Unauthenticated,
    Forbidden,
    NotFound,
    Conflict,
    InvalidTransition,
    Unavailable,
    Cancelled,
    DeadlineExceeded,
    Busy,
    BudgetExceeded,
    ConfirmationRequired,
    PersistenceUnavailable,
    PersistenceWriteFailed,
    MigrationFailed,
    HostPortFailed,
    WorkerCrashed,
    ProtocolMismatch,
    Unsupported,
    Internal,
    MemoryInvalidInput,
    MemoryContextUnavailable,
    MemoryNotFound,
    MemoryLedgerUnavailable,
    MemoryLedgerWriteFailed,
    MemoryMigrationFailed,
    MemoryInvalidTransition,
    MemoryScopeInvalid,
    MemoryScopeUnavailable,
    MemoryScopeConflict,
    MemorySkillInvalid,
    MemorySkillIoFailed,
    MemoryPromotionRequiresConfirmation,
    MemoryPolicyEngineOnly,
    MemoryContentBlocked,
    MediaInvalidInput,
    MediaNotFound,
    MediaSourceUnauthorized,
    MediaSourceUnsafePath,
    MediaSourceNotFile,
    MediaSourceTooLarge,
    MediaSourceEmpty,
    MediaUnsupportedFormat,
    MediaProbeFailed,
    MediaAnalysisFailed,
    MediaStoreUnavailable,
    MediaMigrationFailed,
    MediaWriteFailed,
    MediaCancelled,
    MediaTimeout,
    MediaBudgetExceeded,
    MediaBusy,
    MediaConfirmationRequired,
    MediaInsufficientVram,
    MediaInsufficientDisk,
    MediaHashMismatch,
    MediaDownloadFailed,
    MediaExtractFailed,
    MediaNotInstalled,
    MediaRuntimeFailed,
    MediaSmokeFailed,
    MediaCleanupRefused,
    MediaNotImplemented,
    MediaQueryTooLong,
    MediaSearchIndexUnavailable,
    MediaUnavailable,
    MediaInternalError,
}

pub const CORE_DOMAIN_ERROR_CODES: [DomainErrorCode; 20] = [
    DomainErrorCode::InvalidInput, DomainErrorCode::Unauthenticated, DomainErrorCode::Forbidden,
    DomainErrorCode::NotFound, DomainErrorCode::Conflict, DomainErrorCode::InvalidTransition,
    DomainErrorCode::Unavailable, DomainErrorCode::Cancelled, DomainErrorCode::DeadlineExceeded,
    DomainErrorCode::Busy, DomainErrorCode::BudgetExceeded, DomainErrorCode::ConfirmationRequired,
    DomainErrorCode::PersistenceUnavailable, DomainErrorCode::PersistenceWriteFailed,
    DomainErrorCode::MigrationFailed, DomainErrorCode::HostPortFailed, DomainErrorCode::WorkerCrashed,
    DomainErrorCode::ProtocolMismatch, DomainErrorCode::Unsupported, DomainErrorCode::Internal,
];

pub const MEMORY_DOMAIN_ERROR_CODES: [DomainErrorCode; 15] = [
    DomainErrorCode::MemoryInvalidInput, DomainErrorCode::MemoryContextUnavailable,
    DomainErrorCode::MemoryNotFound, DomainErrorCode::MemoryLedgerUnavailable,
    DomainErrorCode::MemoryLedgerWriteFailed, DomainErrorCode::MemoryMigrationFailed,
    DomainErrorCode::MemoryInvalidTransition, DomainErrorCode::MemoryScopeInvalid,
    DomainErrorCode::MemoryScopeUnavailable, DomainErrorCode::MemoryScopeConflict,
    DomainErrorCode::MemorySkillInvalid, DomainErrorCode::MemorySkillIoFailed,
    DomainErrorCode::MemoryPromotionRequiresConfirmation, DomainErrorCode::MemoryPolicyEngineOnly,
    DomainErrorCode::MemoryContentBlocked,
];

pub const MEDIA_DOMAIN_ERROR_CODES: [DomainErrorCode; 32] = [
    DomainErrorCode::MediaInvalidInput, DomainErrorCode::MediaNotFound,
    DomainErrorCode::MediaSourceUnauthorized, DomainErrorCode::MediaSourceUnsafePath,
    DomainErrorCode::MediaSourceNotFile, DomainErrorCode::MediaSourceTooLarge,
    DomainErrorCode::MediaSourceEmpty, DomainErrorCode::MediaUnsupportedFormat,
    DomainErrorCode::MediaProbeFailed, DomainErrorCode::MediaAnalysisFailed,
    DomainErrorCode::MediaStoreUnavailable, DomainErrorCode::MediaMigrationFailed,
    DomainErrorCode::MediaWriteFailed, DomainErrorCode::MediaCancelled,
    DomainErrorCode::MediaTimeout, DomainErrorCode::MediaBudgetExceeded,
    DomainErrorCode::MediaBusy, DomainErrorCode::MediaConfirmationRequired,
    DomainErrorCode::MediaInsufficientVram, DomainErrorCode::MediaInsufficientDisk,
    DomainErrorCode::MediaHashMismatch, DomainErrorCode::MediaDownloadFailed,
    DomainErrorCode::MediaExtractFailed, DomainErrorCode::MediaNotInstalled,
    DomainErrorCode::MediaRuntimeFailed, DomainErrorCode::MediaSmokeFailed,
    DomainErrorCode::MediaCleanupRefused, DomainErrorCode::MediaNotImplemented,
    DomainErrorCode::MediaQueryTooLong, DomainErrorCode::MediaSearchIndexUnavailable,
    DomainErrorCode::MediaUnavailable, DomainErrorCode::MediaInternalError,
];

pub const RETRYABLE_DOMAIN_ERROR_CODES: [DomainErrorCode; 10] = [
    DomainErrorCode::Unavailable, DomainErrorCode::DeadlineExceeded, DomainErrorCode::Busy,
    DomainErrorCode::PersistenceUnavailable, DomainErrorCode::HostPortFailed,
    DomainErrorCode::MemoryLedgerUnavailable, DomainErrorCode::MediaTimeout,
    DomainErrorCode::MediaBusy, DomainErrorCode::MediaStoreUnavailable,
    DomainErrorCode::MediaDownloadFailed,
];

pub const fn default_retryable(code: DomainErrorCode) -> bool {
    matches!(
        code,
        DomainErrorCode::Unavailable
            | DomainErrorCode::DeadlineExceeded
            | DomainErrorCode::Busy
            | DomainErrorCode::PersistenceUnavailable
            | DomainErrorCode::HostPortFailed
            | DomainErrorCode::MemoryLedgerUnavailable
            | DomainErrorCode::MediaTimeout
            | DomainErrorCode::MediaBusy
            | DomainErrorCode::MediaStoreUnavailable
            | DomainErrorCode::MediaDownloadFailed
    )
}

/// Host-independent domain error envelope. Messages are bounded, content-free diagnostics.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DomainErrorInfo {
    pub code: DomainErrorCode,
    pub message: String,
    pub retryable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<BTreeMap<String, serde_json::Value>>,
}
