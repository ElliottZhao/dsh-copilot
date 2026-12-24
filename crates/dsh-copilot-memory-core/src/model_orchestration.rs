//! Domain-owned model orchestration helpers: budgeted source construction for extraction, strict
//! validation/deduplication of model proposals, and durable production enqueue for capture work.
//! Host adapters only implement the MemoryModels port; they never choose when models run or what
//! model output may become a ledger row.
use crate::error::{self, error};
use crate::safety::{bounded_text, contains_secret_like_text};
use dsh_copilot_contracts::core::{ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::ports::{ExtractedCandidate, MemoryExtractionRequest};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::collections::HashSet;

pub(crate) const MAX_EXTRACTED_CANDIDATES: usize = 8;
const MAX_MODEL_CANDIDATES: usize = 128;
const MAX_SOURCE_CHARS: usize = 16_000;
const MAX_CANDIDATE_CHARS: usize = 4_000;
const MAX_PREDICATE_CHARS: usize = 200;

#[derive(Debug, Clone)]
pub(crate) struct CaptureBlock { pub content: String, pub evidence_id: String }

#[derive(Debug, Clone)]
pub(crate) struct CaptureEnvelope {
    pub id: String,
    pub source_kind: String,
    pub source_id: String,
    pub scope: ScopeRef,
    pub stale: bool,
    pub retention_status: String,
    pub blocks: Vec<CaptureBlock>,
}

pub(crate) fn parse_capture_envelope(data: &Value) -> Result<CaptureEnvelope, DomainErrorInfo> {
    let envelope = data.get("envelope").ok_or_else(|| error(DomainErrorCode::MemoryLedgerUnavailable, "captured envelope is unavailable"))?;
    let id = envelope.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
    if id.is_empty() { return Err(error(DomainErrorCode::MemoryLedgerUnavailable, "captured envelope is unavailable")); }
    let source_kind = envelope.get("sourceKind").and_then(Value::as_str).unwrap_or_default().to_string();
    let source_id = envelope.get("sourceId").and_then(Value::as_str).unwrap_or_default().to_string();
    let scope_value = envelope.get("scope").cloned().unwrap_or(Value::Null);
    let scope: ScopeRef = serde_json::from_value(scope_value).map_err(|_| error(DomainErrorCode::MemoryLedgerUnavailable, "captured envelope scope is unavailable"))?;
    let mut blocks = Vec::new();
    if let Some(values) = envelope.get("blocks").and_then(Value::as_array) {
        for value in values {
            let Some(content) = value.get("content").and_then(Value::as_str) else { continue; };
            let Some(evidence_id) = value.get("evidenceId").and_then(Value::as_str) else { continue; };
            if content.trim().is_empty() { continue; }
            blocks.push(CaptureBlock { content: content.to_string(), evidence_id: evidence_id.to_string() });
        }
    }
    Ok(CaptureEnvelope {
        id, source_kind, source_id, scope,
        stale: envelope.get("stale").and_then(Value::as_bool).unwrap_or(false),
        retention_status: envelope.get("retentionStatus").and_then(Value::as_str).unwrap_or("active").to_string(),
        blocks,
    })
}

pub(crate) fn extraction_request(envelope: &CaptureEnvelope, existing: &[String]) -> MemoryExtractionRequest {
    let mut source = String::new();
    for (index, block) in envelope.blocks.iter().enumerate() {
        let line = format!("[{index}] {}\n", block.content.replace(['\r', '\0'], " "));
        let remaining = MAX_SOURCE_CHARS.saturating_sub(source.chars().count());
        if remaining == 0 { break; }
        let limit = line.chars().count().min(remaining);
        source.push_str(&line.chars().take(limit).collect::<String>());
    }
    MemoryExtractionRequest {
        source_text: bounded_text(source.trim(), MAX_SOURCE_CHARS),
        source_kind: envelope.source_kind.clone(),
        scopes: vec![envelope.scope.clone()],
        existing_candidates: if existing.is_empty() { None } else { Some(existing.iter().take(128).map(|value| bounded_text(value, 500)).collect()) },
        model: None,
    }
}

pub(crate) struct ValidatedExtraction { pub accepted: Vec<ExtractedCandidate>, pub rejected: u32 }

pub(crate) fn validate_extracted_candidates(candidates: &[ExtractedCandidate], existing: &[String], max_candidates: usize) -> ValidatedExtraction {
    let mut seen: HashSet<String> = existing.iter().map(|value| value.trim().to_lowercase()).collect();
    let mut accepted = Vec::new();
    let mut rejected = candidates.len().saturating_sub(MAX_MODEL_CANDIDATES) as u32;
    for candidate in candidates.iter().take(MAX_MODEL_CANDIDATES) {
        let content = candidate.content.trim();
        let normalized = content.to_lowercase();
        let valid = !content.is_empty()
            && content.chars().count() <= MAX_CANDIDATE_CHARS
            && !contains_secret_like_text(content)
            && candidate.predicate.as_deref().is_none_or(|value| value.trim().chars().count() <= MAX_PREDICATE_CHARS && !contains_secret_like_text(value))
            && candidate.confidence.is_none_or(|value| value.is_finite() && (0.0..=1.0).contains(&value))
            && !seen.contains(&normalized);
        if !valid || accepted.len() >= max_candidates {
            rejected += 1;
            continue;
        }
        seen.insert(normalized);
        let mut accepted_candidate = candidate.clone();
        accepted_candidate.content = content.to_string();
        accepted_candidate.predicate = accepted_candidate.predicate.and_then(|value| {
            let trimmed = value.trim(); if trimmed.is_empty() { None } else { Some(trimmed.to_string()) }
        });
        accepted_candidate.evidence_excerpt = accepted_candidate.evidence_excerpt.map(|value| bounded_text(&value, 240));
        accepted.push(accepted_candidate);
    }
    ValidatedExtraction { accepted, rejected }
}

/// Atomically stamp durable production work with the envelope insert. Capture is ready now; the
/// consolidation and reflection intents are durable pending work consumed by the Rust background
/// domain passes (see `background_jobs.rs`), never fabricated as completed results. Derived jobs get
/// one retry attempt so transient host-model failures can converge without a retry storm.
pub(crate) fn enqueue_capture_jobs(conn: &Connection, envelope: &CaptureEnvelope, now: &str) -> Result<(), DomainErrorInfo> {
    if envelope.source_kind != "session_log" { return Ok(()); }
    // Learning pause is enforced in the domain: no capture/consolidate/reflect work is queued.
    let now_ms = crate::timeutil::parse_iso(now).map(|at| at.timestamp_millis()).unwrap_or(0);
    let scope_key = (crate::scopes::scope_kind_str(envelope.scope.kind).to_string(), envelope.scope.id.clone());
    if crate::policy::control::is_paused_for_scopes(conn, "learning", &[scope_key], now_ms) {
        return Ok(());
    }
    let payload = json!({
        "envelopeId": envelope.id, "sourceKind": envelope.source_kind, "sourceId": envelope.source_id,
        "scope": envelope.scope, "blockCount": envelope.blocks.len()
    }).to_string();
    for (kind, key_prefix, max_attempts) in [("capture", "capture", 2i64), ("consolidate", "consolidate", 2), ("reflect", "reflect", 2)] {
        let id = format!("job_{}_{}", key_prefix, envelope.id);
        let key = format!("{}:{}", key_prefix, envelope.id);
        conn.execute(
            "INSERT OR IGNORE INTO memory_background_jobs(id, idempotency_key, kind, status, payload_json, attempts, max_attempts, available_at, created_at, updated_at) VALUES (?1, ?2, ?3, 'pending', ?4, 0, ?5, ?6, ?6, ?6)",
            params![id, key, kind, payload, max_attempts, now],
        ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory background work could not be queued"))?;
    }
    Ok(())
}
