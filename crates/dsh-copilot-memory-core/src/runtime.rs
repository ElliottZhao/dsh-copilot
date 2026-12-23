//! Host runtime inputs crossing the napi boundary and shared job controls.
use crate::error::{self, error};
use crate::timeutil;
use chrono::{DateTime, Utc};
use dsh_copilot_contracts::error::DomainErrorCode;
use serde::Deserialize;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenOptions {
    #[serde(default)]
    pub busy_timeout_ms: Option<u64>,
    #[serde(default)]
    pub readers: Option<u32>,
}

impl OpenOptions {
    pub fn normalized(&self) -> (u64, usize) {
        let busy = self.busy_timeout_ms.unwrap_or(5_000).min(120_000);
        let readers = self.readers.unwrap_or(2).clamp(1, 8) as usize;
        (busy, readers)
    }
}

/// Runtime-only host port values for one call: deterministic clock and pre-allocated opaque ids.
#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CallRuntime {
    #[serde(default)]
    pub now: Option<String>,
    #[serde(default)]
    pub ids: Option<Vec<String>>,
}

impl CallRuntime {
    pub fn clock_now(&self) -> Result<DateTime<Utc>, dsh_copilot_contracts::error::DomainErrorInfo> {
        match self.now.as_deref() {
            Some(value) => timeutil::parse_iso(value)
                .ok_or_else(|| error(DomainErrorCode::HostPortFailed, "host runtime supplied an invalid clock value")),
            None => Ok(Utc::now()),
        }
    }

    pub fn ids(self) -> IdBag {
        IdBag { values: self.ids.unwrap_or_default(), index: 0 }
    }
}

pub struct IdBag {
    values: Vec<String>,
    index: usize,
}

impl IdBag {
    pub fn next(&mut self) -> Result<String, dsh_copilot_contracts::error::DomainErrorInfo> {
        let Some(value) = self.values.get(self.index).cloned() else {
            return Err(error(DomainErrorCode::HostPortFailed, "host runtime did not supply enough identifiers"));
        };
        self.index += 1;
        if value.trim().is_empty() || value.len() > 256 || value.contains('\0') {
            return Err(error(DomainErrorCode::HostPortFailed, "host runtime supplied an invalid identifier"));
        }
        Ok(value)
    }
}

/// Cancellation/deadline checks shared by worker threads. Once COMMIT starts, no check is made.
#[derive(Clone)]
pub struct JobControl {
    pub cancel: Arc<AtomicBool>,
    pub deadline_at: Option<DateTime<Utc>>,
}

impl JobControl {
    pub fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Acquire)
    }

    pub fn checkpoint(&self) -> Result<(), dsh_copilot_contracts::error::DomainErrorInfo> {
        if self.cancelled() {
            return Err(error::non_retryable(error(DomainErrorCode::Cancelled, "memory operation was cancelled")));
        }
        if let Some(deadline) = self.deadline_at {
            if Utc::now() >= deadline {
                return Err(error(DomainErrorCode::DeadlineExceeded, "memory operation deadline exceeded"));
            }
        }
        Ok(())
    }
}

pub fn deadline_from_ctx(ctx: &dsh_copilot_contracts::core::CallCtx) -> Result<Option<DateTime<Utc>>, dsh_copilot_contracts::error::DomainErrorInfo> {
    match ctx.deadline.as_deref() {
        Some(value) => timeutil::parse_iso(value)
            .map(Some)
            .ok_or_else(|| error::invalid("deadline must be an ISO timestamp")),
        None => Ok(None),
    }
}
