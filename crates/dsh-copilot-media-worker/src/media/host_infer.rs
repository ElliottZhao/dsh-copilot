//! Explicit host inference seam for worker-owned media analyzers.
//!
//! The worker never holds credentials and never performs network calls: it prepares bounded,
//! deterministic analyzer input and delegates the model operation to the host-provided port.
//! The waveform transport implementation lives in the worker server; domain code only sees this
//! synchronous port so deterministic test ports can be injected directly (like speech).

use dsh_copilot_contracts::core::CallCtx;
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::ports::HostInferOperation;
use serde_json::Value;

use super::error::{MediaError, MediaResult};

/// Bounded worker-side budget for one host inference request payload (UTF-8 JSON bytes).
pub const MAX_HOST_INFER_REQUEST_BYTES: usize = 256 * 1024;
/// Bounded worker-side budget for one host inference result payload (UTF-8 JSON bytes).
pub const MAX_HOST_INFER_RESPONSE_BYTES: usize = 256 * 1024;
/// Default relative budget for one reverse inference call when the analyzer does not set one.
pub const DEFAULT_HOST_INFER_TIMEOUT_MS: u64 = 120_000;
/// Upper bound accepted for an analyzer-provided inference timeout.
pub const MAX_HOST_INFER_TIMEOUT_MS: u64 = 600_000;

/// One domain request to the host inference port. The host chooses provider/credentials and fills
/// the `HostInferRequest.target`; the worker only names the operation and bounded JSON input.
#[derive(Debug, Clone)]
pub struct HostInferCall {
    pub operation: HostInferOperation,
    pub input: Value,
    pub timeout_ms: Option<u64>,
}

/// Synchronous host inference seam used by worker analyzers. Implementations must observe `ctx`
/// cancellation/deadline and return stable domain error codes without leaking host content.
pub trait HostInferPort: Send + Sync {
    fn infer(&self, call: HostInferCall, ctx: &CallCtx) -> MediaResult<Value>;
    /// Whether this port is actually available for the current worker session. Deterministic test
    /// ports are available by default; the stdio transport reports the negotiated capability.
    fn is_available(&self) -> bool { true }
    /// Whether this port is configured to serve the given host inference operation.
    fn supports(&self, operation: HostInferOperation) -> bool { let _ = operation; self.is_available() }
    /// `analyzer.requiredFreeVramBytes` for the host-delegated analyzer behind this operation.
    /// The speech safety margin (`config.speechMinFreeVramBytes`) is added by the caller.
    fn required_free_vram_bytes(&self, operation: HostInferOperation) -> u64 { let _ = operation; 0 }
}

/// Map a host inference failure code into a stable media-domain failure with a fixed message.
/// Host diagnostics are never forwarded as content.
pub fn host_infer_error(code: DomainErrorCode) -> MediaError {
    match code {
        DomainErrorCode::Cancelled | DomainErrorCode::MediaCancelled => MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled"),
        DomainErrorCode::DeadlineExceeded | DomainErrorCode::MediaTimeout => MediaError::new(DomainErrorCode::MediaTimeout, "host inference exceeded its deadline"),
        DomainErrorCode::Unsupported | DomainErrorCode::MediaNotImplemented => MediaError::new(DomainErrorCode::MediaNotImplemented, "the host inference port does not implement this operation"),
        DomainErrorCode::MediaInvalidInput => MediaError::invalid("host inference input was rejected"),
        DomainErrorCode::MediaAnalysisFailed => MediaError::new(DomainErrorCode::MediaAnalysisFailed, "host inference returned an invalid analyzer result"),
        DomainErrorCode::MediaNotInstalled => MediaError::new(DomainErrorCode::MediaNotInstalled, "host inference port is not configured"),
        DomainErrorCode::MediaBudgetExceeded => MediaError::new(DomainErrorCode::MediaBudgetExceeded, "host inference exceeded its configured size or time budget"),
        DomainErrorCode::MediaBusy => MediaError::new(DomainErrorCode::MediaBusy, "host inference is busy"),
        DomainErrorCode::MediaWriteFailed => MediaError::write_failed(),
        DomainErrorCode::MediaStoreUnavailable => MediaError::storage(),
        other if is_media_error_code(other) => MediaError::new(other, "host inference failed"),
        _ => MediaError::new(DomainErrorCode::HostPortFailed, "host inference failed"),
    }
}

fn is_media_error_code(code: DomainErrorCode) -> bool {
    matches!(code, DomainErrorCode::MediaInvalidInput | DomainErrorCode::MediaNotFound | DomainErrorCode::MediaSourceUnauthorized | DomainErrorCode::MediaSourceUnsafePath | DomainErrorCode::MediaSourceNotFile | DomainErrorCode::MediaSourceTooLarge | DomainErrorCode::MediaSourceEmpty | DomainErrorCode::MediaUnsupportedFormat | DomainErrorCode::MediaProbeFailed | DomainErrorCode::MediaAnalysisFailed | DomainErrorCode::MediaStoreUnavailable | DomainErrorCode::MediaMigrationFailed | DomainErrorCode::MediaWriteFailed | DomainErrorCode::MediaCancelled | DomainErrorCode::MediaTimeout | DomainErrorCode::MediaBudgetExceeded | DomainErrorCode::MediaBusy | DomainErrorCode::MediaConfirmationRequired | DomainErrorCode::MediaInsufficientVram | DomainErrorCode::MediaInsufficientDisk | DomainErrorCode::MediaHashMismatch | DomainErrorCode::MediaDownloadFailed | DomainErrorCode::MediaExtractFailed | DomainErrorCode::MediaNotInstalled | DomainErrorCode::MediaRuntimeFailed | DomainErrorCode::MediaSmokeFailed | DomainErrorCode::MediaCleanupRefused | DomainErrorCode::MediaNotImplemented | DomainErrorCode::MediaQueryTooLong | DomainErrorCode::MediaSearchIndexUnavailable | DomainErrorCode::MediaUnavailable | DomainErrorCode::MediaInternalError)
}
