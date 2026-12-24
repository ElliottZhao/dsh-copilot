//! Host-provided text embedding supply for the derived media embedding index and query side.
//! The host port decides model identity/provider/credentials; the worker validates every vector and
//! identity field before any derived index write. No host port means no embedding call at all.

use dsh_copilot_contracts::core::CallCtx;
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::media::MediaEmbeddingModelInfo;
use dsh_copilot_contracts::ports::HostInferOperation;
use serde::Deserialize;
use serde_json::{json, Value};

use super::host_infer::{HostInferCall, HostInferPort};
use super::search::embedding::media_embedding_identity_key;
use super::{MediaError, MediaResult};

/// Hard cap on documents sent in one embedding inference request.
pub const MAX_EMBEDDING_DOCUMENTS_PER_REQUEST: usize = 512;
/// Hard cap on one declared embedding dimension.
pub const MAX_EMBEDDING_DIMENSION: u32 = 8192;
const EMBED_TIMEOUT_MS: u64 = 120_000;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HostEmbeddingOutput {
    model: MediaEmbeddingModelInfo,
    vectors: Vec<Vec<f64>>,
}

fn invalid_output() -> MediaError {
    MediaError::new(DomainErrorCode::MediaAnalysisFailed, "host inference returned an invalid embedding result")
}

fn bounded_identity_text(value: &str, max_chars: usize) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty() && trimmed.chars().count() <= max_chars && !trimmed.chars().any(char::is_control)
}

/// Validate the host embedding output against the exact input text count. The identity key must be
/// self-consistent, every vector must match the declared dimension and contain only finite values.
pub fn validate_host_embedding_output(output: &Value, expected_texts: usize) -> MediaResult<(MediaEmbeddingModelInfo, Vec<Vec<f64>>)> {
    let parsed: HostEmbeddingOutput = serde_json::from_value(output.clone()).map_err(|_| invalid_output())?;
    let model = parsed.model;
    if !bounded_identity_text(&model.id, 128) || !bounded_identity_text(&model.version, 64)
        || !bounded_identity_text(&model.model, 128) || !bounded_identity_text(&model.model_version, 128)
        || !bounded_identity_text(&model.text_version, 128) || !bounded_identity_text(&model.dtype, 32)
        || !bounded_identity_text(&model.provider, 128) || !bounded_identity_text(&model.backend, 128) {
        return Err(invalid_output());
    }
    if let Some(sha) = &model.model_sha256 {
        if sha.len() != 64 || !sha.chars().all(|ch| ch.is_ascii_hexdigit()) { return Err(invalid_output()); }
    }
    if model.dimension == 0 || model.dimension > MAX_EMBEDDING_DIMENSION || model.batch_size == 0 || model.batch_size > 4096 {
        return Err(invalid_output());
    }
    if model.embedding_key != media_embedding_identity_key(&model) { return Err(invalid_output()); }
    if parsed.vectors.len() != expected_texts || expected_texts > MAX_EMBEDDING_DOCUMENTS_PER_REQUEST { return Err(invalid_output()); }
    for vector in &parsed.vectors {
        if vector.len() != model.dimension as usize || vector.iter().any(|value| !value.is_finite()) { return Err(invalid_output()); }
    }
    Ok((model, parsed.vectors))
}

/// Ask the host inference port to embed the texts in order. The host returns the embedding identity it
/// used and exactly one vector per text; nothing is persisted by this function.
pub fn request_host_embedding(port: &dyn HostInferPort, task: &str, media_id: Option<&str>, texts: &[String], ctx: &CallCtx) -> MediaResult<(MediaEmbeddingModelInfo, Vec<Vec<f64>>)> {
    if texts.is_empty() || texts.len() > MAX_EMBEDDING_DOCUMENTS_PER_REQUEST { return Err(MediaError::new(DomainErrorCode::MediaBudgetExceeded, "embedding batch size is outside the configured budget")); }
    let input = json!({ "task": task, "schemaVersion": 1, "mediaId": media_id, "texts": texts });
    let output = port.infer(HostInferCall { operation: HostInferOperation::Embed, input, timeout_ms: Some(EMBED_TIMEOUT_MS) }, ctx)?;
    validate_host_embedding_output(&output, texts.len())
}

/// Split embedding texts into ordered host-inference batches that respect both the document-count
/// cap (512) and the request byte budget (256 KiB serialized JSON). A single text that alone
/// exceeds the byte budget is an explicit MEDIA_BUDGET_EXCEEDED error, never silently truncated.
pub fn embedding_batches(task: &str, media_id: Option<&str>, texts: &[String]) -> MediaResult<Vec<Vec<String>>> {
    if texts.is_empty() { return Err(MediaError::new(DomainErrorCode::MediaBudgetExceeded, "embedding batch size is outside the configured budget")); }
    let mut batches: Vec<Vec<String>> = Vec::new();
    let mut current: Vec<String> = Vec::new();
    for text in texts {
        let mut candidate = current.clone();
        candidate.push(text.clone());
        let size = serde_json::to_vec(&json!({ "task": task, "schemaVersion": 1, "mediaId": media_id, "texts": candidate })).map(|bytes| bytes.len()).unwrap_or(usize::MAX);
        let fits = size <= super::host_infer::MAX_HOST_INFER_REQUEST_BYTES && candidate.len() <= MAX_EMBEDDING_DOCUMENTS_PER_REQUEST;
        if fits { current = candidate; continue; }
        if current.is_empty() { return Err(MediaError::new(DomainErrorCode::MediaBudgetExceeded, "one embedding document exceeds the host inference request byte budget")); }
        batches.push(std::mem::take(&mut current));
        let single_size = serde_json::to_vec(&json!({ "task": task, "schemaVersion": 1, "mediaId": media_id, "texts": [text] })).map(|bytes| bytes.len()).unwrap_or(usize::MAX);
        if single_size > super::host_infer::MAX_HOST_INFER_REQUEST_BYTES { return Err(MediaError::new(DomainErrorCode::MediaBudgetExceeded, "one embedding document exceeds the host inference request byte budget")); }
        current.push(text.clone());
    }
    if !current.is_empty() { batches.push(current); }
    Ok(batches)
}

/// Embed every text through ordered bounded host-inference batches. The batch boundaries are
/// deterministic (greedy in input order); every batch must report the exact same embedding model
/// identity, otherwise the whole result is rejected as MEDIA_ANALYSIS_FAILED and nothing is written.
pub fn request_host_embedding_batched(port: &dyn HostInferPort, task: &str, media_id: Option<&str>, texts: &[String], ctx: &CallCtx) -> MediaResult<(MediaEmbeddingModelInfo, Vec<Vec<f64>>)> {
    let batches = embedding_batches(task, media_id, texts)?;
    let mut combined: Option<MediaEmbeddingModelInfo> = None;
    let mut vectors: Vec<Vec<f64>> = Vec::with_capacity(texts.len());
    for batch in batches {
        if ctx.is_cancelled() { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled")); }
        let (model, mut batch_vectors) = request_host_embedding(port, task, media_id, &batch, ctx)?;
        match &combined {
            None => combined = Some(model),
            Some(first) if first.embedding_key != model.embedding_key || first.dimension != model.dimension => {
                return Err(MediaError::new(DomainErrorCode::MediaAnalysisFailed, "host inference returned inconsistent embedding identities across batches"));
            }
            Some(_) => {}
        }
        vectors.append(&mut batch_vectors);
    }
    let model = combined.ok_or_else(|| MediaError::new(DomainErrorCode::MediaAnalysisFailed, "host inference returned no embedding result"))?;
    if vectors.len() != texts.len() { return Err(MediaError::new(DomainErrorCode::MediaAnalysisFailed, "host inference returned an invalid embedding result")); }
    Ok((model, vectors))
}
