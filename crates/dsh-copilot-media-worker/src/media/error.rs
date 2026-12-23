use std::fmt;

use dsh_copilot_contracts::error::{default_retryable, DomainErrorCode, DomainErrorInfo};

pub type MediaResult<T> = Result<T, MediaError>;

/// Stable, content-free media domain failure. Messages never include paths, media text, or credentials.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaError {
    pub code: DomainErrorCode,
    pub message: &'static str,
}

impl MediaError {
    pub const fn new(code: DomainErrorCode, message: &'static str) -> Self { Self { code, message } }
    pub const fn storage() -> Self { Self::new(DomainErrorCode::MediaStoreUnavailable, "media store is unavailable") }
    pub const fn write_failed() -> Self { Self::new(DomainErrorCode::MediaWriteFailed, "media store write failed") }
    pub const fn invalid(message: &'static str) -> Self { Self::new(DomainErrorCode::MediaInvalidInput, message) }
    pub const fn not_found() -> Self { Self::new(DomainErrorCode::MediaNotFound, "media asset was not found") }
    pub const fn search_index_unavailable() -> Self { Self::new(DomainErrorCode::MediaSearchIndexUnavailable, "the derived search index is unavailable and could not be rebuilt; authoritative media evidence is unchanged") }
    pub const fn query_too_long() -> Self { Self::new(DomainErrorCode::MediaQueryTooLong, "query exceeds the 500-character search limit") }
    pub fn to_domain_error(&self) -> DomainErrorInfo {
        DomainErrorInfo { code: self.code, message: self.message.to_string(), retryable: default_retryable(self.code), details: None }
    }
}

impl fmt::Display for MediaError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { f.write_str(self.message) }
}
impl std::error::Error for MediaError {}
