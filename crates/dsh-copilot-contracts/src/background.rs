//! Durable background job queue and skill-publication outbox. Host side effects (LLM, skill registration)
//! are executed only through TypeScript ports and are recorded back here through validated receipts.
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::DomainErrorCode;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemoryBackgroundJobKind {
    Capture,
    Consolidate,
    Reflect,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemoryBackgroundJobStatus {
    Pending,
    Leased,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryBackgroundJob {
    pub id: String,
    pub idempotency_key: String,
    pub kind: MemoryBackgroundJobKind,
    pub status: MemoryBackgroundJobStatus,
    pub payload: Value,
    pub attempts: u32,
    pub max_attempts: u32,
    pub available_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease_owner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease_expires_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error_code: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum MemoryBackgroundRequest {
    Enqueue {
        idempotency_key: String,
        kind: MemoryBackgroundJobKind,
        payload: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_attempts: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        available_at: Option<String>,
    },
    Claim {
        worker_id: String,
        lease_ms: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kinds: Option<Vec<MemoryBackgroundJobKind>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    Heartbeat { id: String, worker_id: String, lease_token: String, lease_ms: u32 },
    Complete { id: String, worker_id: String, lease_token: String, result: Value },
    Fail {
        id: String,
        worker_id: String,
        lease_token: String,
        error_code: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error_message: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        retryable: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        retry_after_ms: Option<u64>,
    },
    Cancel {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    Recover,
    Get { id: String },
    List {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        statuses: Option<Vec<MemoryBackgroundJobStatus>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kind: Option<MemoryBackgroundJobKind>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryBackgroundResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job: Option<MemoryBackgroundJob>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jobs: Option<Vec<MemoryBackgroundJob>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovered: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<DomainErrorCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemoryOutboxStatus {
    Pending,
    Leased,
    Delivered,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MemoryOutboxKind {
    SkillPublication,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryOutboxEntry {
    pub id: String,
    pub idempotency_key: String,
    pub kind: MemoryOutboxKind,
    pub payload: Value,
    pub status: MemoryOutboxStatus,
    pub attempts: u32,
    pub max_attempts: u32,
    pub available_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease_owner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease_expires_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub receipt: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error_code: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivered_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum MemoryOutboxRequest {
    Enqueue {
        idempotency_key: String,
        kind: MemoryOutboxKind,
        payload: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_attempts: Option<u32>,
    },
    Claim {
        worker_id: String,
        lease_ms: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    Ack { id: String, worker_id: String, lease_token: String, receipt: Value },
    Fail {
        id: String,
        worker_id: String,
        lease_token: String,
        error_code: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error_message: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        retryable: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        retry_after_ms: Option<u64>,
    },
    Get { id: String },
    List {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        statuses: Option<Vec<MemoryOutboxStatus>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    Recover,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryOutboxResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<MemoryOutboxEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entries: Option<Vec<MemoryOutboxEntry>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovered: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<DomainErrorCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}
