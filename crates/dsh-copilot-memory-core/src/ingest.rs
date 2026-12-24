//! Envelope ingest: validation, snapshot idempotency, evidence/envelope persistence and canonical hashing.
use crate::error::{self, error};
use crate::runtime::{CallRuntime, JobControl};
use crate::safety::{bounded_text, contains_secret_like_text, hash_text, normalize_whitespace};
use crate::scopes::{resolve_ingest_scope, scope_kind_str};
use crate::timeutil;
use dsh_copilot_contracts::core::CallCtx;
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{MemoryEnvelopeBlockInput, MemoryEnvelopeInput, MemoryIngestRequest, MemoryIngestResult, MemoryMediaRefInput, MemorySensitivity};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Serialize;
use std::collections::HashSet;

const MAX_BLOCK_CHARS: usize = 500;
const MAX_ENVELOPE_BLOCKS: usize = 32;
const MAX_INPUT_BLOCKS: usize = 1024;
const MAX_SOURCE_ID_CHARS: usize = 256;
const MAX_SOURCE_LOCATOR_CHARS: usize = 1024;
const MAX_LOCATOR_CHARS: usize = 1024;
const MAX_SOURCE_HASH_CHARS: usize = 256;
const ENVELOPE_SCHEMA_VERSION: i64 = 1;

#[derive(Debug, Clone)]
struct NormalizedBlock {
    content: String,
    locator: String,
    occurred_at: Option<String>,
    source_trust: String,
    media_ref: Option<MemoryMediaRefInput>,
}

#[derive(Debug, Clone)]
struct RetainedBlock {
    ordinal: u32,
    content: String,
    locator: String,
    occurred_at: Option<String>,
    source_trust: String,
    truncated: bool,
    media_ref: Option<MemoryMediaRefInput>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CanonicalBlock<'a> {
    content: &'a str,
    locator: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    occurred_at: Option<&'a str>,
}

fn compute_source_hash(blocks: &[NormalizedBlock]) -> String {
    let canonical: Vec<CanonicalBlock<'_>> = blocks.iter().map(|block| CanonicalBlock {
        content: &block.content,
        locator: &block.locator,
        occurred_at: block.occurred_at.as_deref(),
    }).collect();
    hash_text(&serde_json::to_string(&canonical).expect("canonical blocks serialize"))
}

fn safe_label(value: &str, max_chars: usize) -> bool {
    !value.is_empty() && value.chars().count() <= max_chars && value.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | ':' | '-'))
}

fn default_trust(source_kind: &str) -> &'static str {
    if source_kind == "session_log" { "session_log" } else { "external_untrusted" }
}

fn normalized_timestamp(value: &str, field: &str) -> Result<String, DomainErrorInfo> {
    timeutil::canonical_iso(value.trim()).ok_or_else(|| error::invalid(&format!("{field} must be an ISO timestamp")))
}

fn validate_envelope(envelope: &MemoryEnvelopeInput) -> Result<(), DomainErrorInfo> {
    if !safe_label(envelope.source_kind.trim(), 64) || contains_secret_like_text(&envelope.source_kind) {
        return Err(if contains_secret_like_text(&envelope.source_kind) {
            error(DomainErrorCode::MemoryContentBlocked, "an envelope source field looks like a credential and is not stored")
        } else {
            error::invalid("sourceKind must be a non-empty bounded label")
        });
    }
    let source_id = envelope.source_id.trim();
    if source_id.is_empty() || source_id.chars().count() > MAX_SOURCE_ID_CHARS {
        return Err(error::invalid("sourceId must be a non-empty bounded string"));
    }
    let source_locator = envelope.source_locator.trim();
    if source_locator.is_empty() || source_locator.chars().count() > MAX_SOURCE_LOCATOR_CHARS {
        return Err(error::invalid("sourceLocator must be a non-empty bounded string"));
    }
    if contains_secret_like_text(source_id) || contains_secret_like_text(source_locator) {
        return Err(error(DomainErrorCode::MemoryContentBlocked, "an envelope source field looks like a credential and is not stored"));
    }
    if let Some(source_hash) = &envelope.source_hash {
        if source_hash.trim().is_empty() || source_hash.chars().count() > MAX_SOURCE_HASH_CHARS {
            return Err(error::invalid("sourceHash must be a non-empty bounded string"));
        }
        if contains_secret_like_text(source_hash) {
            return Err(error(DomainErrorCode::MemoryContentBlocked, "the sourceHash field looks like a credential and is not stored"));
        }
    }
    if envelope.sensitivity == Some(MemorySensitivity::Secret) {
        return Err(error(DomainErrorCode::MemoryContentBlocked, "secret envelope content is not stored"));
    }
    if let Some(source_trust) = envelope.source_trust.as_deref() {
        let value = source_trust.trim();
        if !safe_label(value, 64) {
            return Err(error::invalid("sourceTrust must be a non-empty bounded label"));
        }
        if contains_secret_like_text(value) {
            return Err(error(DomainErrorCode::MemoryContentBlocked, "an envelope source field looks like a credential and is not stored"));
        }
    }
    if envelope.blocks.is_empty() {
        return Err(error::invalid("envelope must contain at least one block"));
    }
    if envelope.blocks.len() > MAX_INPUT_BLOCKS {
        return Err(error::invalid("envelope has too many blocks"));
    }
    Ok(())
}

fn normalize_blocks(envelope: &MemoryEnvelopeInput) -> Result<(Vec<NormalizedBlock>, String), DomainErrorInfo> {
    let source_locator = envelope.source_locator.trim().to_string();
    let source_kind = envelope.source_kind.trim();
    let trust = envelope.source_trust.as_deref().map(str::trim).unwrap_or_else(|| default_trust(source_kind)).to_string();
    let mut ordered: Vec<&MemoryEnvelopeBlockInput> = envelope.blocks.iter().collect();
    let mut ordinals = HashSet::new();
    for block in &ordered {
        if !ordinals.insert(block.ordinal) {
            return Err(error::invalid("block ordinals must be unique"));
        }
    }
    ordered.sort_by_key(|block| block.ordinal);
    let mut normalized = Vec::new();
    for block in ordered {
        if contains_secret_like_text(&block.content) {
            return Err(error(DomainErrorCode::MemoryContentBlocked, "chunk content looks like a credential or secret and is not stored"));
        }
        let content = normalize_whitespace(&block.content);
        if content.is_empty() { continue; }
        let locator = match &block.locator {
            Some(locator) => {
                if locator.trim().is_empty() || locator.chars().count() > MAX_LOCATOR_CHARS {
                    return Err(error::invalid("a chunk locator must be a non-empty bounded string when supplied"));
                }
                if contains_secret_like_text(locator) {
                    return Err(error(DomainErrorCode::MemoryContentBlocked, "a chunk locator looks like a credential and is not stored"));
                }
                locator.clone()
            }
            None => format!("{}#{}", source_locator, normalized.len()),
        };
        let occurred_at = match &block.occurred_at {
            Some(value) => Some(normalized_timestamp(value, "occurredAt")?),
            None => None,
        };
        normalized.push(NormalizedBlock { content, locator, occurred_at, source_trust: trust.clone(), media_ref: block.media_ref.clone() });
    }
    if normalized.is_empty() {
        return Err(error::invalid("envelope must contain at least one non-empty block"));
    }
    let source_hash = match &envelope.source_hash {
        Some(value) => value.clone(),
        None => compute_source_hash(&normalized),
    };
    Ok((normalized, source_hash))
}

fn envelope_evidence_ids(conn: &Connection, envelope_id: &str) -> Result<Vec<String>, DomainErrorInfo> {
    let mut statement = conn
        .prepare("SELECT evidence_id FROM memory_envelope_blocks WHERE envelope_id = ?1 ORDER BY ordinal ASC")
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory envelope could not be read"))?;
    let rows = statement
        .query_map([envelope_id], |row| row.get::<_, String>(0))
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory envelope could not be read"))?;
    let mut ids = Vec::new();
    for row in rows {
        ids.push(row.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory envelope could not be read"))?);
    }
    Ok(ids)
}

pub(crate) fn execute_ingest(conn: &mut Connection, request: MemoryIngestRequest, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryIngestResult, DomainErrorInfo> {
    match request {
        MemoryIngestRequest::Envelope { envelope } => ingest_envelope(conn, &envelope, ctx, runtime, control),
    }
}

fn ingest_envelope(conn: &mut Connection, envelope: &MemoryEnvelopeInput, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryIngestResult, DomainErrorInfo> {
    control.checkpoint()?;
    validate_envelope(envelope)?;
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    let recorded_at = match &envelope.recorded_at {
        Some(value) => normalized_timestamp(value, "recordedAt")?,
        None => now.clone(),
    };
    let occurred_at = match &envelope.occurred_at {
        Some(value) => Some(normalized_timestamp(value, "occurredAt")?),
        None => None,
    };
    let sensitivity = match envelope.sensitivity.unwrap_or(MemorySensitivity::Normal) {
        MemorySensitivity::Normal => "normal",
        MemorySensitivity::Private => "private",
        MemorySensitivity::Secret => return Err(error(DomainErrorCode::MemoryContentBlocked, "secret envelope content is not stored")),
    };
    let scope = resolve_ingest_scope(conn, envelope.scope.as_ref(), &ctx.actor)?;
    let scope_type = scope_kind_str(scope.kind);
    let scope_id = scope.id.as_str();
    let source_id = envelope.source_id.trim();
    let source_locator = envelope.source_locator.trim();
    let source_kind = envelope.source_kind.trim();
    let (normalized, source_hash) = normalize_blocks(envelope)?;
    // Validate every block MediaRef before the transaction starts; the actual registration is
    // part of the same ingest transaction below, so a failure leaves no envelope/evidence behind.
    for block in &normalized {
        if let Some(media_ref) = &block.media_ref {
            crate::policy::media_refs::validate_ingest_media_ref(media_ref)?;
        }
    }

    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let existing: Option<String> = tx
        .query_row(
            "SELECT id FROM memory_envelopes WHERE scope_type = ?1 AND scope_id = ?2 AND source_kind = ?3 AND source_id = ?4 AND source_locator = ?5 AND source_hash = ?6 AND stale = 0 AND retention_status = 'active' ORDER BY created_at DESC, rowid DESC LIMIT 1",
            params![scope_type, scope_id, source_kind, source_id, source_locator, source_hash],
            |row| row.get(0),
        )
        .optional()
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    if let Some(envelope_id) = existing {
        let evidence_ids = envelope_evidence_ids(&tx, &envelope_id)?;
        let accepted = evidence_ids.len() as u32;
        tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        return Ok(MemoryIngestResult { ok: true, envelope_id: Some(envelope_id), evidence_ids, reused: true, accepted_blocks: accepted });
    }
    control.checkpoint()?;

    let mut remaining_budget = MAX_BLOCK_CHARS * MAX_ENVELOPE_BLOCKS as usize;
    let mut any_truncated = normalized.len() > MAX_ENVELOPE_BLOCKS;
    let mut retained: Vec<RetainedBlock> = Vec::new();
    for block in normalized.iter().take(MAX_ENVELOPE_BLOCKS) {
        let budget = MAX_BLOCK_CHARS.min(remaining_budget);
        if budget == 0 { any_truncated = true; break; }
        let was_truncated = block.content.chars().count() > budget;
        let content = if was_truncated { bounded_text(&block.content, budget) } else { block.content.clone() };
        if was_truncated { any_truncated = true; }
        remaining_budget = remaining_budget.saturating_sub(content.chars().count());
        retained.push(RetainedBlock { ordinal: retained.len() as u32, content, locator: block.locator.clone(), occurred_at: block.occurred_at.clone(), source_trust: block.source_trust.clone(), truncated: was_truncated, media_ref: block.media_ref.clone() });
    }

    let mut ids = runtime.ids();
    let envelope_id = ids.next()?;
    let mut evidence_ids = Vec::with_capacity(retained.len());
    let mut block_ids = Vec::with_capacity(retained.len());
    for block in &retained {
        let evidence_id = ids.next()?;
        evidence_ids.push(evidence_id);
        block_ids.push(format!("{}:block:{}", envelope_id, block.ordinal));
    }
    let mut media_ref_ids: Vec<Option<String>> = Vec::with_capacity(retained.len());
    for block in &retained {
        media_ref_ids.push(if block.media_ref.is_some() { Some(ids.next()?) } else { None });
    }

    let previous_id: Option<String> = tx
        .query_row(
            "SELECT id FROM memory_envelopes WHERE scope_type = ?1 AND scope_id = ?2 AND source_kind = ?3 AND source_id = ?4 ORDER BY created_at DESC, rowid DESC LIMIT 1",
            params![scope_type, scope_id, source_kind, source_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    tx.execute(
        "UPDATE memory_envelopes SET stale = 1, stale_reason = 'newer_snapshot', updated_at = ?1 WHERE scope_type = ?2 AND scope_id = ?3 AND source_kind = ?4 AND source_id = ?5 AND stale = 0",
        params![now, scope_type, scope_id, source_kind, source_id],
    )
    .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;

    let source_trust = envelope.source_trust.as_deref().map(str::trim).unwrap_or_else(|| default_trust(source_kind));
    for (index, block) in retained.iter().enumerate() {
        let content_hash = hash_text(&block.content);
        let evidence_occurred_at = block.occurred_at.clone().or_else(|| occurred_at.clone());
        tx.execute(
            "INSERT INTO evidence(id, scope_type, scope_id, source_kind, source_session_id, source_event_seq, source_message_id, source_ref, excerpt, content_hash, occurred_at, recorded_at, source_trust, sensitivity, retention_status, created_at) VALUES (?1, ?2, ?3, ?4, NULL, NULL, NULL, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'active', ?12)",
            params![evidence_ids[index], scope_type, scope_id, source_kind, block.locator, block.content, content_hash, evidence_occurred_at, recorded_at, block.source_trust, sensitivity, now],
        )
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    }
    tx.execute(
        "INSERT INTO memory_envelopes(id, schema_version, source_kind, source_id, source_locator, source_hash, previous_envelope_id, recorded_at, occurred_at, valid_from, valid_to, source_trust, sensitivity, scope_type, scope_id, retention_status, stale, stale_reason, completeness, flags_json, derivation_json, truncated, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, NULL, NULL, ?10, ?11, ?12, ?13, 'active', 0, NULL, 'complete', '[]', '[]', ?14, ?15, ?15)",
        params![envelope_id, ENVELOPE_SCHEMA_VERSION, source_kind, source_id, source_locator, source_hash, previous_id, recorded_at, occurred_at, source_trust, sensitivity, scope_type, scope_id, if any_truncated { 1 } else { 0 }, now],
    )
    .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    for (index, block) in retained.iter().enumerate() {
        tx.execute(
            "INSERT INTO memory_envelope_blocks(id, envelope_id, ordinal, content, content_hash, locator, language, occurred_at, valid_from, valid_to, source_trust, truncated, retention_status, evidence_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, NULL, NULL, ?8, ?9, 'active', ?10, ?11)",
            params![block_ids[index], envelope_id, block.ordinal, block.content, hash_text(&block.content), block.locator, block.occurred_at, block.source_trust, if block.truncated { 1 } else { 0 }, evidence_ids[index], now],
        )
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    }
    for (index, block) in retained.iter().enumerate() {
        if let (Some(media_ref), Some(ref_id)) = (&block.media_ref, &media_ref_ids[index]) {
            crate::policy::media_refs::insert_ingest_media_ref(&tx, ref_id, media_ref, &evidence_ids[index], &envelope_id, &scope, sensitivity, &now)?;
        }
    }
    let queued_envelope = crate::model_orchestration::CaptureEnvelope {
        id: envelope_id.clone(), source_kind: source_kind.to_string(), source_id: source_id.to_string(),
        scope: scope.clone(), stale: false, retention_status: "active".to_string(),
        blocks: retained.iter().zip(evidence_ids.iter()).map(|(block, evidence_id)| crate::model_orchestration::CaptureBlock {
            content: block.content.clone(), evidence_id: evidence_id.clone(),
        }).collect(),
    };
    crate::model_orchestration::enqueue_capture_jobs(&tx, &queued_envelope, &now)?;
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    Ok(MemoryIngestResult { ok: true, envelope_id: Some(envelope_id), evidence_ids, reused: false, accepted_blocks: retained.len() as u32 })
}
