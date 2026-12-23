//! Chunked, resumable export/import sessions. Each session is identified by a host-supplied opaque id.
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::DomainErrorCode;
use crate::memory::MemoryImportSummary;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryTransferEntry {
    pub collection: String,
    pub value: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum MemoryTransferStreamRequest {
    BeginExport { session_id: String },
    ExportChunk { session_id: String, cursor: u32, max_bytes: u32 },
    AbortExport { session_id: String },
    BeginImport {
        session_id: String,
        format: String,
        format_version: u32,
        exported_at: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        includes_secrets: Option<bool>,
    },
    ImportChunk { session_id: String, sequence: u32, entries: Vec<MemoryTransferEntry> },
    CommitImport { session_id: String },
    AbortImport { session_id: String },
    ImportStatus { session_id: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryTransferStreamResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entries: Option<Vec<MemoryTransferEntry>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub done: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accepted: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_staged: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub imported: Option<MemoryImportSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<DomainErrorCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}
