//! napi-rs bridge. All domain methods stay async; the payloads are the versioned JSON DTOs from the contracts crate.
use crate::engine::MemoryEngine;
use crate::error::{encode_native_error, error};
use crate::runtime::{CallRuntime, OpenOptions};
use dsh_copilot_contracts::core::CallCtx;
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::background::{MemoryBackgroundRequest, MemoryBackgroundRunRequest, MemoryOutboxRequest};
use dsh_copilot_contracts::memory::{
    MemoryCaptureRequest, MemoryGovernRequest, MemoryIngestRequest, MemoryMaintainRequest, MemoryPolicyRequest,
    MemoryRecallRequest, MemoryRememberRequest, MemoryTransferRequest,
};
use dsh_copilot_contracts::memory_derived::MemoryDerivedRequest;
use dsh_copilot_contracts::memory_credit::{MemoryCreditRequest, RecallReceiptContext};
use dsh_copilot_contracts::memory_promotion::MemoryPromotionRequest;
use dsh_copilot_contracts::memory_decision::{DecisionModelRequest, DecisionModelResult, MemoryDecisionModel, MemoryDecisionRequest};
use dsh_copilot_contracts::memory_evaluation::{EvaluatorModelRequest, EvaluatorModelResult, MemoryEvaluationRequest};
use dsh_copilot_contracts::memory_verification::{HostVerificationRunRequest, HostVerificationRunResult, MemoryVerificationRequest, VerificationRunInput};
use dsh_copilot_contracts::memory_world::MemoryWorldRequest;
use dsh_copilot_contracts::portability::MemoryTransferStreamRequest;
use dsh_copilot_contracts::ports::{
    EmbedRequest, EmbedResult, MemoryExtractionRequest, MemoryExtractionResult, MemoryModels,
    MemorySynthesisRequest, MemorySynthesisResult, RerankRequest, RerankResult, VerificationCommands,
};
use napi::bindgen_prelude::Promise;
use napi::threadsafe_function::ThreadsafeFunction;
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
    serde_json::from_str(json)
        .map_err(|_| to_napi(error(DomainErrorCode::MemoryInvalidInput, message)))
}

fn parse_runtime(runtime_json: Option<String>) -> napi::Result<CallRuntime> {
    match runtime_json.as_deref() {
        Some(json) if !json.is_empty() => parse(json, "invalid memory host runtime"),
        _ => Ok(CallRuntime::default()),
    }
}

fn encode_result<T: serde::Serialize>(value: &T) -> napi::Result<String> {
    serde_json::to_string(value).map_err(|_| {
        to_napi(error(
            DomainErrorCode::Internal,
            "memory core reply encoding failed",
        ))
    })
}

type ModelsCallback = ThreadsafeFunction<String, Promise<String>, String, napi::Status, false>;

/// Bridge from the MemoryModels port to one asynchronous JS callback. Only model results cross back;
/// validated vectors/order are consumed by the Rust engine, never persisted as governance decisions.
struct NapiModels {
    callback: ModelsCallback,
}

impl NapiModels {
    async fn invoke(
        &self,
        operation: &str,
        request: &impl serde::Serialize,
    ) -> Result<String, DomainErrorInfo> {
        let payload = serde_json::to_string(
            &serde_json::json!({ "operation": operation, "request": request }),
        )
        .map_err(|_| {
            error(
                DomainErrorCode::HostPortFailed,
                "memory model request encoding failed",
            )
        })?;
        let promise = self.callback.call_async_catch(payload).await.map_err(|_| {
            error(
                DomainErrorCode::HostPortFailed,
                "memory model callback is unavailable",
            )
        })?;
        promise.await.map_err(|_| {
            error(
                DomainErrorCode::HostPortFailed,
                "memory model callback failed",
            )
        })
    }
}

impl MemoryModels for NapiModels {
    async fn extract_candidates(
        &self,
        request: MemoryExtractionRequest,
        _ctx: CallCtx,
    ) -> Result<MemoryExtractionResult, DomainErrorInfo> {
        let json = self.invoke("extract", &request).await?;
        serde_json::from_str(&json).map_err(|_| {
            error(
                DomainErrorCode::HostPortFailed,
                "memory model returned an invalid extraction result",
            )
        })
    }
    async fn embed(
        &self,
        request: EmbedRequest,
        _ctx: CallCtx,
    ) -> Result<EmbedResult, DomainErrorInfo> {
        let json = self.invoke("embed", &request).await?;
        serde_json::from_str(&json).map_err(|_| {
            error(
                DomainErrorCode::HostPortFailed,
                "memory model returned an invalid embedding",
            )
        })
    }
    async fn rerank(
        &self,
        request: RerankRequest,
        _ctx: CallCtx,
    ) -> Result<RerankResult, DomainErrorInfo> {
        let json = self.invoke("rerank", &request).await?;
        serde_json::from_str(&json).map_err(|_| {
            error(
                DomainErrorCode::HostPortFailed,
                "memory model returned an invalid rerank order",
            )
        })
    }
    async fn synthesize(
        &self,
        request: MemorySynthesisRequest,
        _ctx: CallCtx,
    ) -> Result<MemorySynthesisResult, DomainErrorInfo> {
        let json = self.invoke("synthesize", &request).await?;
        serde_json::from_str(&json).map_err(|_| {
            error(
                DomainErrorCode::HostPortFailed,
                "memory model returned an invalid synthesis result",
            )
        })
    }
    async fn evaluate_criteria(
        &self,
        request: EvaluatorModelRequest,
        _ctx: CallCtx,
    ) -> Result<EvaluatorModelResult, DomainErrorInfo> {
        let json = self.invoke("evaluate-criteria", &request).await?;
        serde_json::from_str(&json).map_err(|_| {
            error(
                DomainErrorCode::HostPortFailed,
                "memory model returned an invalid evaluator result",
            )
        })
    }
}

/// Bridge from the MemoryDecisionModel port to the same host callback channel. Rust still owns
/// input normalization, answer validation, persistence and gating; the host only returns a model
/// result and never writes to the ledger.
struct NapiDecisionModel {
    callback: ModelsCallback,
}

impl MemoryDecisionModel for NapiDecisionModel {
    async fn judge(&self, request: DecisionModelRequest, _ctx: CallCtx) -> Result<DecisionModelResult, DomainErrorInfo> {
        let payload = serde_json::to_string(&serde_json::json!({ "operation": "judge", "request": request }))
            .map_err(|_| error(DomainErrorCode::HostPortFailed, "memory decision request encoding failed"))?;
        let promise = self.callback.call_async_catch(payload).await.map_err(|_| {
            error(DomainErrorCode::HostPortFailed, "memory decision callback is unavailable")
        })?;
        let json = promise.await.map_err(|_| {
            error(DomainErrorCode::HostPortFailed, "memory decision callback failed")
        })?;
        serde_json::from_str(&json).map_err(|_| {
            error(DomainErrorCode::HostPortFailed, "memory decision model returned an invalid result")
        })
    }
}

/// Host command port bridge: one asynchronous JS callback executes an argv template and returns
/// the observed result. Rust still owns validation, classification and persistence.
struct NapiVerificationCommands {
    callback: ModelsCallback,
}

impl VerificationCommands for NapiVerificationCommands {
    async fn run(&self, request: HostVerificationRunRequest, _ctx: CallCtx) -> Result<HostVerificationRunResult, DomainErrorInfo> {
        let payload = serde_json::to_string(&request).map_err(|_| {
            error(DomainErrorCode::HostPortFailed, "verification command request encoding failed")
        })?;
        let promise = self.callback.call_async_catch(payload).await.map_err(|_| {
            error(DomainErrorCode::HostPortFailed, "verification command callback is unavailable")
        })?;
        let json = promise.await.map_err(|_| {
            error(DomainErrorCode::HostPortFailed, "verification command callback failed")
        })?;
        serde_json::from_str(&json).map_err(|_| {
            error(DomainErrorCode::HostPortFailed, "verification command returned an invalid result")
        })
    }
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
            Some(json) if !json.is_empty() => {
                parse::<OpenOptions>(json, "invalid memory core open options")?
            }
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
    pub async fn ingest(
        &self,
        request_json: String,
        ctx_json: String,
        runtime_json: Option<String>,
        cancel_token: Option<u32>,
    ) -> napi::Result<String> {
        let request: MemoryIngestRequest = parse(&request_json, "invalid memory ingest request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let result = self
            .inner
            .ingest_with_token(request, ctx, runtime, cancel_token)
            .await
            .map_err(to_napi)?;
        encode_result(&result)
    }

    /// One typed entrypoint for reflection episodes, observations and mental-model pages.
    #[napi]
    pub async fn derived(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>) -> napi::Result<String> {
        let request: MemoryDerivedRequest = parse(&request_json, "invalid memory derived request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let result = self.inner.derived_with_token(request, ctx, runtime, cancel_token).await.map_err(to_napi)?;
        encode_result(&result)
    }

    #[napi]
    pub async fn recall(
        &self,
        request_json: String,
        ctx_json: String,
        runtime_json: Option<String>,
        cancel_token: Option<u32>,
        receipt_json: Option<String>,
    ) -> napi::Result<String> {
        let request: MemoryRecallRequest = parse(&request_json, "invalid memory recall request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let receipt: Option<RecallReceiptContext> = match receipt_json.as_deref() {
            Some(json) if !json.is_empty() => Some(parse(json, "invalid memory recall receipt context")?),
            _ => None,
        };
        let result = self
            .inner
            .recall_with_token_and_receipt(request, receipt, ctx, runtime, cancel_token)
            .await
            .map_err(to_napi)?;
        encode_result(&result)
    }

    #[napi]
    pub async fn recall_with_models(
        &self,
        request_json: String,
        ctx_json: String,
        runtime_json: Option<String>,
        cancel_token: Option<u32>,
        models: ModelsCallback,
        receipt_json: Option<String>,
    ) -> napi::Result<String> {
        let request: MemoryRecallRequest = parse(&request_json, "invalid memory recall request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let receipt: Option<RecallReceiptContext> = match receipt_json.as_deref() {
            Some(json) if !json.is_empty() => Some(parse(json, "invalid memory recall receipt context")?),
            _ => None,
        };
        let port = NapiModels { callback: models };
        let result = self
            .inner
            .recall_with_models_and_receipt(request, receipt, ctx, runtime, cancel_token, &port)
            .await
            .map_err(to_napi)?;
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

    /// Low-level MemoryModels extraction proxy. Governance/capture decisions stay in Rust use cases.
    #[napi]
    pub async fn extract_candidates(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>, models: ModelsCallback) -> napi::Result<String> {
        let request: MemoryExtractionRequest = parse(&request_json, "invalid memory extraction request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let port = NapiModels { callback: models };
        let result = self.inner.extract_candidates_with_models(request, ctx, runtime, cancel_token, &port).await.map_err(to_napi)?;
        encode_result(&result)
    }

    /// One model-orchestrated capture: Rust reads the envelope, calls extraction, validates and
    /// persists only candidates through governance. The host callback only implements MemoryModels.
    #[napi]
    pub async fn capture(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>, models: ModelsCallback) -> napi::Result<String> {
        let request: MemoryCaptureRequest = parse(&request_json, "invalid memory capture request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let port = NapiModels { callback: models };
        let result = self.inner.capture_with_models(request, ctx, runtime, cancel_token, &port).await.map_err(to_napi)?;
        encode_result(&result)
    }

    #[napi]
    pub async fn consolidate_background(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>) -> napi::Result<String> {
        let request: MemoryBackgroundRunRequest = parse(&request_json, "invalid memory background run request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let result = self.inner.consolidate_background_local(request, ctx, runtime, cancel_token).await.map_err(to_napi)?;
        encode_result(&result)
    }

    #[napi]
    pub async fn consolidate_background_with_models(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>, models: ModelsCallback) -> napi::Result<String> {
        let request: MemoryBackgroundRunRequest = parse(&request_json, "invalid memory background run request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let port = NapiModels { callback: models };
        let result = self.inner.consolidate_background_with_models(request, ctx, runtime, cancel_token, &port).await.map_err(to_napi)?;
        encode_result(&result)
    }

    #[napi]
    pub async fn reflect_background(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>) -> napi::Result<String> {
        let request: MemoryBackgroundRunRequest = parse(&request_json, "invalid memory background run request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let result = self.inner.reflect_background_local(request, ctx, runtime, cancel_token).await.map_err(to_napi)?;
        encode_result(&result)
    }

    #[napi]
    pub async fn reflect_background_with_models(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>, models: ModelsCallback) -> napi::Result<String> {
        let request: MemoryBackgroundRunRequest = parse(&request_json, "invalid memory background run request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let port = NapiModels { callback: models };
        let result = self.inner.reflect_background_with_models(request, ctx, runtime, cancel_token, &port).await.map_err(to_napi)?;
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
    pub async fn maintain_with_models(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>, models: ModelsCallback) -> napi::Result<String> {
        let request: MemoryMaintainRequest = parse(&request_json, "invalid memory maintain request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let port = NapiModels { callback: models };
        let result = self.inner.maintain_with_models(request, ctx, runtime, cancel_token, &port).await.map_err(to_napi)?;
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
    #[napi]
    pub async fn policy(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>) -> napi::Result<String> {
        let request: MemoryPolicyRequest = parse(&request_json, "invalid memory policy request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let result = self.inner.policy_with_token(request, ctx, runtime, cancel_token).await.map_err(to_napi)?;
        encode_result(&result)
    }

    #[napi]
    pub async fn decision(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>) -> napi::Result<String> {
        let request: MemoryDecisionRequest = parse(&request_json, "invalid memory decision request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let result = self.inner.decision_with_token(request, ctx, runtime, cancel_token).await.map_err(to_napi)?;
        encode_result(&result)
    }

    #[napi]
    pub async fn decision_with_models(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>, models: ModelsCallback) -> napi::Result<String> {
        let request: MemoryDecisionRequest = parse(&request_json, "invalid memory decision request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let port = NapiDecisionModel { callback: models };
        let result = self.inner.decision_with_models(request, ctx, runtime, cancel_token, &port).await.map_err(to_napi)?;
        encode_result(&result)
    }

    #[napi]
    pub async fn credit(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>) -> napi::Result<String> {
        let request: MemoryCreditRequest = parse(&request_json, "invalid memory credit request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let result = self.inner.credit_with_token(request, ctx, runtime, cancel_token).await.map_err(to_napi)?;
        encode_result(&result)
    }

    #[napi]
    pub async fn promotion(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>) -> napi::Result<String> {
        let request: MemoryPromotionRequest = parse(&request_json, "invalid memory promotion request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let result = self.inner.promotion_with_token(request, ctx, runtime, cancel_token).await.map_err(to_napi)?;
        encode_result(&result)
    }

    #[napi]
    pub async fn world(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>) -> napi::Result<String> {
        let request: MemoryWorldRequest = parse(&request_json, "invalid memory world request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let result = self.inner.world_with_token(request, ctx, runtime, cancel_token).await.map_err(to_napi)?;
        encode_result(&result)
    }

    #[napi]
    pub async fn evaluation(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>) -> napi::Result<String> {
        let request: MemoryEvaluationRequest = parse(&request_json, "invalid memory evaluation request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let result = self.inner.evaluation_with_token(request, ctx, runtime, cancel_token).await.map_err(to_napi)?;
        encode_result(&result)
    }

    #[napi]
    pub async fn evaluation_with_models(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>, models: ModelsCallback) -> napi::Result<String> {
        let request: MemoryEvaluationRequest = parse(&request_json, "invalid memory evaluation request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let port = NapiModels { callback: models };
        let result = self.inner.evaluation_with_models(request, ctx, runtime, cancel_token, &port).await.map_err(to_napi)?;
        encode_result(&result)
    }

    #[napi]
    pub async fn verification(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>) -> napi::Result<String> {
        let request: MemoryVerificationRequest = parse(&request_json, "invalid memory verification request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let result = self.inner.verification_with_token(request, ctx, runtime, cancel_token).await.map_err(to_napi)?;
        encode_result(&result)
    }

    /// Host-port verification run: the callback only executes the argv template and returns facts.
    #[napi]
    pub async fn verification_run(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>, commands: ModelsCallback) -> napi::Result<String> {
        let request: VerificationRunInput = parse(&request_json, "invalid memory verification run request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let port = NapiVerificationCommands { callback: commands };
        let result = self.inner.verification_run(request, ctx, runtime, cancel_token, Some(&port)).await.map_err(to_napi)?;
        encode_result(&result)
    }

    /// World experiment run: the callback executes only the host-registered argv template of the
    /// experiment's allowedCommandId; Rust owns budget/state/evidence writeback.
    #[napi]
    pub async fn world_experiment_run(&self, request_json: String, ctx_json: String, runtime_json: Option<String>, cancel_token: Option<u32>, commands: ModelsCallback) -> napi::Result<String> {
        let request: dsh_copilot_contracts::memory_world::WorldExperimentRunInput = parse(&request_json, "invalid memory world experiment run request")?;
        let ctx = parse(&ctx_json, "invalid memory call context")?;
        let runtime = parse_runtime(runtime_json)?;
        let port = NapiVerificationCommands { callback: commands };
        let result = self.inner.world_experiment_run(request, ctx, runtime, cancel_token, Some(&port)).await.map_err(to_napi)?;
        encode_result(&result)
    }
}
