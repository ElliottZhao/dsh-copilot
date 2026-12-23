//! napi-rs bridge. All domain methods stay async; the payloads are the versioned JSON DTOs from the contracts crate.
use crate::engine::MemoryEngine;
use crate::error::{self, encode_native_error, error};
use crate::runtime::{CallRuntime, OpenOptions};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::background::{MemoryBackgroundRequest, MemoryOutboxRequest};
use dsh_copilot_contracts::portability::MemoryTransferStreamRequest;
use dsh_copilot_contracts::memory::{
    MemoryGovernRequest, MemoryIngestRequest, MemoryMaintainRequest, MemoryRecallRequest, MemoryRememberRequest,
    MemoryTransferRequest,
};
use napi_derive::napi;
use serde::de::DeserializeOwned;

#[napi]
#[allow(dead_code)]
pub fn native_probe() -> String {
    "dsh-copilot-memory-core".to_string()
}

fn to_napi(info: DomainErrorInfo) -> napi::Error {
    napi::Error::from_reason(encode_native_error(&info))
}

fn parse<T: DeserializeOwned>(json: &str, message: &str) -> napi::Result<T> {
    serde_json::from_str(json).map_err(|_| to_napi(error(DomainErrorCode::MemoryInvalidInput, message)))
}

fn parse_runtime(runtime_json: Option<String>) -> napi::Result<CallRuntime> {
    match runtime_json.as_deref() {
        Some(json) if !json.is_empty() => parse(json, "invalid memory host runtime"),
        _ => Ok(CallRuntime::default()),
    }
}

fn encode_result<T: serde::Serialize>(value: &T) -> napi::Result<String> {
    serde_json::to_string(value).map_err(|_| to_napi(error(DomainErrorCode::Internal, "memory core reply encoding failed")))
}

#[napi(js_name = "MemoryCore")]
pub struct JsMemoryCore {
    inner: MemoryEngine,
}

#[napi]
impl JsMemoryCore {
    /// Async factory: `const core = await MemoryCore.open(path, optionsJson)`.
    #[napi(factory)]
    pub async fn open(path: String, options_json: Option<String>) -> napi::Result<Self> {
        let options = match options_json.as_deref() {
            Some(json) if !json.is_empty() => parse::<OpenOptions>(json, "invalid memory core open options")?,
            _ => OpenOptions::default(),
        };
        let inner = MemoryEngine::open(path, options).await.map_err(to_napi)?;
        Ok(Self { inner })
    }

    #[napi]
    pub async fn close(&self) -> napi::Result<()> {
        self.inner.close().await.map_err(to_napi)
    }

    /// AbortSignal translation hook used by the TypeScript adapter. Safe to call before the worker observes it.
    #[napi]
    pub fn cancel(&self, token: u32) {
        self.inner.cancel(token);
    }

    #[napi]
    pub async fn ingest(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>) -> napi::Result<String> {
        let request: MemoryIngestRequest = parse(&request_json, "invalid memory ingest request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let result = self.inner.ingest_with_token(request, ctx, runtime, cancel_token).await.map_err(to_napi)?;
        encode_result(&result)
    }

    #[napi]
    pub async fn recall(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>) -> napi::Result<String> {
        let request: MemoryRecallRequest = parse(&request_json, "invalid memory recall request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let result = self.inner.recall_with_token(request, ctx, runtime, cancel_token).await.map_err(to_napi)?;
        encode_result(&result)
    }

    #[napi]
    pub async fn remember(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>) -> napi::Result<String> {
        let request: MemoryRememberRequest = parse(&request_json, "invalid memory remember request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let result = self.inner.remember_with_token(request, ctx, runtime, cancel_token).await.map_err(to_napi)?;
        encode_result(&result)
    }

    #[napi]
    pub async fn govern(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>) -> napi::Result<String> {
        let request: MemoryGovernRequest = parse(&request_json, "invalid memory govern request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let result = self.inner.govern_with_token(request, ctx, runtime, cancel_token).await.map_err(to_napi)?;
        encode_result(&result)
    }

    #[napi]
    pub async fn transfer(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>) -> napi::Result<String> {
        let request: MemoryTransferRequest = parse(&request_json, "invalid memory transfer request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let result = self.inner.transfer_with_token(request, ctx, runtime, cancel_token).await.map_err(to_napi)?;
        encode_result(&result)
    }

    #[napi]
    pub async fn maintain(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>) -> napi::Result<String> {
        let request: MemoryMaintainRequest = parse(&request_json, "invalid memory maintain request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let result = self.inner.maintain_with_token(request, ctx, runtime, cancel_token).await.map_err(to_napi)?;
        encode_result(&result)
    }

    #[napi]
    pub async fn transfer_stream(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>) -> napi::Result<String> {
        let request: MemoryTransferStreamRequest = parse(&request_json, "invalid memory transfer stream request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let result = self.inner.transfer_stream_with_token(request, ctx, runtime, cancel_token).await.map_err(to_napi)?;
        encode_result(&result)
    }

    #[napi]
    pub async fn background(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>) -> napi::Result<String> {
        let request: MemoryBackgroundRequest = parse(&request_json, "invalid memory background request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let result = self.inner.background_with_token(request, ctx, runtime, cancel_token).await.map_err(to_napi)?;
        encode_result(&result)
    }

    #[napi]
    pub async fn outbox(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>) -> napi::Result<String> {
        let request: MemoryOutboxRequest = parse(&request_json, "invalid memory outbox request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let result = self.inner.outbox_with_token(request, ctx, runtime, cancel_token).await.map_err(to_napi)?;
        encode_result(&result)
    }
}

#[allow(dead_code)]
fn _keep_error_helper_linked() -> DomainErrorInfo {
    error::invalid("unused")
}
