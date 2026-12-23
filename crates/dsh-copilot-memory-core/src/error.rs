//! Closed domain-error mapping for the native boundary. Messages never include paths, SQL or memory content.
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo, default_retryable};

/// Prefix used by the napi bridge so the TypeScript adapter can rebuild a structured DomainError.
pub const NATIVE_ERROR_PREFIX: &str = "DSH_MEMORY_ERROR:";

pub fn error(code: DomainErrorCode, message: &str) -> DomainErrorInfo {
    DomainErrorInfo {
        code,
        message: message.to_string(),
        retryable: default_retryable(code),
        details: None,
    }
}

pub fn non_retryable(mut info: DomainErrorInfo) -> DomainErrorInfo {
    info.retryable = false;
    info
}

pub fn closed() -> DomainErrorInfo {
    non_retryable(error(DomainErrorCode::MemoryLedgerUnavailable, "memory core is closed"))
}

pub fn invalid(message: &str) -> DomainErrorInfo {
    error(DomainErrorCode::MemoryInvalidInput, message)
}

pub fn forbidden(message: &str) -> DomainErrorInfo {
    error(DomainErrorCode::Forbidden, message)
}

pub fn busy() -> DomainErrorInfo {
    error(DomainErrorCode::Busy, "memory ledger is busy")
}

pub fn ledger_unavailable(message: &str) -> DomainErrorInfo {
    non_retryable(error(DomainErrorCode::MemoryLedgerUnavailable, message))
}

pub fn migration_failed(message: &str) -> DomainErrorInfo {
    non_retryable(error(DomainErrorCode::MemoryMigrationFailed, message))
}

/// Map SQLite failures without ever copying driver text (which can contain file paths or bound SQL values).
pub fn sqlite_failure(err: &rusqlite::Error, fallback: DomainErrorCode, message: &str) -> DomainErrorInfo {
    use rusqlite::ErrorCode;
    match err.sqlite_error_code() {
        Some(ErrorCode::DatabaseBusy) | Some(ErrorCode::DatabaseLocked) => busy(),
        Some(ErrorCode::DatabaseCorrupt) | Some(ErrorCode::NotADatabase) => {
            ledger_unavailable("memory ledger integrity check failed")
        }
        _ => error(fallback, message),
    }
}

pub fn encode_native_error(info: &DomainErrorInfo) -> String {
    format!("{}{}", NATIVE_ERROR_PREFIX, serde_json::to_string(info).unwrap_or_else(|_| "{\"code\":\"INTERNAL\",\"message\":\"memory core operation failed\",\"retryable\":false}".to_string()))
}
