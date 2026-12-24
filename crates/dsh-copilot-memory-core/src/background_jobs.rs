//! Rust-owned background job domain passes (consolidate / reflect), bounded model synthesis
//! validation, idempotent derived persistence and the durable queue retention policy.
//!
//! Hosts only claim/fail/complete durable jobs and supply the explicit MemoryModels port. They
//! never author synthesis text, budgets, retention decisions or derived ledger rows.

use crate::error::{self, error};
use crate::model_orchestration::CaptureEnvelope;
use crate::runtime::{CallRuntime, JobControl};
use crate::safety::{bounded_text, contains_secret_like_text, hash_text};
use crate::timeutil;
use chrono::{DateTime, Duration, Utc};
use dsh_copilot_contracts::background::{
    MemoryBackgroundJob, MemoryBackgroundJobKind, MemoryBackgroundJobStatus,
    MemoryBackgroundRunRequest, MemoryConsolidateResult, MemoryConsolidationInputRef,
};
use dsh_copilot_contracts::core::{CallCtx, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{
    MemoryBackgroundJobTombstone, MemoryBackgroundRetentionSummary, MemoryBackgroundTombstoneReport,
    MemoryRecord, MemoryStatus,
};
use dsh_copilot_contracts::memory_derived::{
    MemoryReflectResult, MemoryReflectionBudget, MemoryReflectionBudgetUsage, MemoryReflectionCitation,
    MemoryReflectionOutcome, MemoryReflectionStatus, REFLECTION_GENERATOR_VERSION, REFLECTION_NOTICE,
    REFLECTION_POLICY_VERSION,
};
use dsh_copilot_contracts::ports::MemorySynthesisRequest;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use unicode_normalization::UnicodeNormalization;

pub const BACKGROUND_TERMINAL_TTL_DAYS: i64 = 7;
pub const BACKGROUND_MAX_PENDING_PER_KIND: u32 = 32;
pub const CONSOLIDATION_MAX_RECORDS: usize = 8;
pub const CONSOLIDATION_MAX_CHARS: u32 = 1_200;
pub const BACKGROUND_REFLECT_MAX_RECORDS: usize = 4;
pub const BACKGROUND_REFLECT_MAX_CHARS: u32 = 1_000;
pub const CONSOLIDATION_GENERATOR_VERSION: &str = "dsh-copilot-memory/consolidation-1";
const MAX_SYNTHESIS_INPUT_CHARS: usize = 8_000;

fn read_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed")
}
fn write_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed")
}
fn conflict(message: &str) -> DomainErrorInfo { error(DomainErrorCode::Conflict, message) }

#[derive(Debug, Clone)]
pub(crate) struct BackgroundRecord {
    pub memory_id: String,
    pub version_id: String,
    pub evidence_id: String,
    pub kind: String,
    pub status: String,
    pub scope: String,
    pub excerpt: String,
    pub updated_at: String,
}

fn status_text(status: MemoryStatus) -> &'static str {
    match status {
        MemoryStatus::Active => "active",
        MemoryStatus::Candidate => "candidate",
        MemoryStatus::Disputed => "disputed",
        MemoryStatus::Superseded => "superseded",
        MemoryStatus::Retracted => "retracted",
        MemoryStatus::Archived => "archived",
        MemoryStatus::Rejected => "rejected",
    }
}

/// Validate that the host still holds the exact Rust-owned lease for the requested job kind.
pub(crate) fn validate_run_lease(
    job: &MemoryBackgroundJob,
    request: &MemoryBackgroundRunRequest,
    expected_kind: MemoryBackgroundJobKind,
    now_dt: DateTime<Utc>,
) -> Result<(), DomainErrorInfo> {
    if job.kind != expected_kind {
        return Err(error(DomainErrorCode::MemoryInvalidInput, "background job kind does not match this use case"));
    }
    if job.status != MemoryBackgroundJobStatus::Leased {
        return Err(conflict("background job is not leased"));
    }
    if job.lease_owner.as_deref() != Some(request.worker_id.as_str())
        || job.lease_token.as_deref() != Some(request.lease_token.as_str())
    {
        return Err(conflict("background job lease is not held by this worker"));
    }
    let Some(expires) = job.lease_expires_at.as_deref().and_then(timeutil::parse_iso) else {
        return Err(conflict("background job lease has no expiry"));
    };
    if expires <= now_dt {
        return Err(conflict("background job lease has expired"));
    }
    Ok(())
}

pub(crate) fn payload_envelope_id(job: &MemoryBackgroundJob) -> Result<String, DomainErrorInfo> {
    let value = job.payload.get("envelopeId").and_then(Value::as_str).map(str::trim).unwrap_or("");
    if value.is_empty() || value.chars().count() > 128 {
        return Err(error(DomainErrorCode::MemoryInvalidInput, "background job payload has no envelopeId"));
    }
    Ok(value.to_string())
}

pub(crate) fn envelope_query(envelope: &CaptureEnvelope) -> String {
    let mut text = String::new();
    for block in &envelope.blocks {
        let cleaned = block.content.replace(['\r', '\0'], " ");
        let trimmed = cleaned.trim();
        if trimmed.is_empty() { continue; }
        if !text.is_empty() { text.push(' '); }
        text.push_str(trimmed);
        if text.chars().count() >= 500 { break; }
    }
    bounded_text(&text, 500)
}

pub(crate) fn collect_records(
    items: Vec<MemoryRecord>,
    records: &mut Vec<BackgroundRecord>,
    degraded: &mut Vec<String>,
    max_records: usize,
) {
    for item in items {
        if records.len() >= max_records { break; }
        let Some(evidence_id) = item.evidence_ids.iter().find(|id| !id.trim().is_empty()).cloned() else {
            if !degraded.iter().any(|reason| reason == "citation-missing-evidence") {
                degraded.push("citation-missing-evidence".to_string());
            }
            continue;
        };
        if records.iter().any(|record| record.memory_id == item.id) { continue; }
        records.push(BackgroundRecord {
            memory_id: item.id.clone(),
            version_id: item.id.clone(),
            evidence_id,
            kind: crate::recall::kind_text(item.kind).to_string(),
            status: status_text(item.status).to_string(),
            scope: crate::derived::scope_label(&item.scope),
            excerpt: bounded_text(&item.excerpt, 600),
            updated_at: item.updated_at.clone(),
        });
    }
}

fn source_line(record: &BackgroundRecord) -> String {
    format!(
        "- [{}@{}] {} (evidence {}; scope {})",
        record.memory_id, record.version_id, record.excerpt, record.evidence_id, record.scope
    )
}

/// Deterministic local synthesis: a cited listing bounded by the same character budget as model text.
pub(crate) fn local_synthesis(records: &[BackgroundRecord], max_chars: u32) -> String {
    let max_chars = max_chars as usize;
    let mut lines: Vec<String> = Vec::new();
    let mut used = 0usize;
    for record in records {
        let header = format!("- [{}@{}] ", record.memory_id, record.version_id);
        let suffix = format!(" (evidence {}; scope {})", record.evidence_id, record.scope);
        let separator = if lines.is_empty() { 0 } else { 1 };
        let fixed = header.chars().count() + suffix.chars().count() + separator;
        if used + fixed + 16 > max_chars { break; }
        let body_limit = max_chars.saturating_sub(used + fixed).max(1);
        let body = bounded_text(&record.excerpt, body_limit);
        let line = format!("{header}{body}{suffix}");
        used += separator + line.chars().count();
        lines.push(line);
    }
    lines.join("\n")
}

pub(crate) fn synthesis_request(
    operation: &str,
    records: &[BackgroundRecord],
    scope: &ScopeRef,
    max_chars: u32,
) -> MemorySynthesisRequest {
    let mut source = String::new();
    for record in records {
        let line = format!("{}\n", source_line(record).replace(['\r', '\0'], " "));
        let remaining = MAX_SYNTHESIS_INPUT_CHARS.saturating_sub(source.chars().count());
        if remaining == 0 { break; }
        let take = line.chars().count().min(remaining);
        source.extend(line.chars().take(take));
    }
    MemorySynthesisRequest {
        operation: operation.to_string(),
        source_text: source.trim().to_string(),
        max_chars,
        scopes: vec![scope.clone()],
        citations: records.iter().map(|record| format!("{}@{}", record.memory_id, record.version_id)).collect(),
    }
}

fn normalize_copy(text: &str) -> String {
    let mut out = String::new();
    let mut last_space = true;
    for ch in text.nfkc().flat_map(|c| c.to_lowercase()) {
        if ch.is_alphanumeric() {
            out.push(ch);
            last_space = false;
        } else if !last_space {
            out.push(' ');
            last_space = true;
        }
    }
    out.trim().to_string()
}

fn copies_raw_excerpt(candidate: &str, records: &[BackgroundRecord]) -> bool {
    let normalized = normalize_copy(candidate);
    if normalized.is_empty() { return false; }
    for record in records {
        let excerpt = normalize_copy(&record.excerpt);
        let length = excerpt.chars().count();
        if length < 8 { continue; }
        if length >= 16 {
            if normalized.contains(&excerpt) { return true; }
        } else if normalized == excerpt {
            return true;
        }
    }
    false
}

/// Strictly validate model synthesis text before any derived row is written. Rejections are
/// retryable host-port failures; callers must not persist partial output.
pub(crate) fn validate_synthesis_text(
    text: &str,
    records: &[BackgroundRecord],
    max_chars: u32,
) -> Result<String, DomainErrorInfo> {
    let trimmed = text.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > max_chars as usize
        || contains_secret_like_text(trimmed)
        || copies_raw_excerpt(trimmed, records)
    {
        return Err(error(DomainErrorCode::HostPortFailed, "memory synthesis output was rejected"));
    }
    Ok(trimmed.to_string())
}

pub(crate) struct ConsolidateCommitInput {
    pub request: MemoryBackgroundRunRequest,
    pub envelope_id: String,
    pub session_id: String,
    pub citations: Vec<MemoryReflectionCitation>,
    pub input_refs: Vec<MemoryConsolidationInputRef>,
    pub summary: String,
    pub degraded: Vec<String>,
    pub llm_calls: u32,
    pub model: Option<String>,
    pub provider: Option<String>,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub total_tokens: Option<u64>,
}

fn artifact_id_for_job(job_id: &str) -> String {
    format!("cons_{}", hash_text(&format!("consolidate:{}", job_id)).chars().take(24).collect::<String>())
}

fn episode_id_for_job(job_id: &str) -> String {
    format!("reflect_{}", hash_text(&format!("background:{}", job_id)).chars().take(24).collect::<String>())
}

/// Metadata of the first committed artifact. Replays must report this stored metadata, never the
/// parameters of the replay call (which may carry a different model/budget/degradation).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConsolidateArtifactMeta {
    citations: Vec<MemoryReflectionCitation>,
    degraded: Vec<String>,
    llm_calls: u32,
    model: Option<String>,
    provider: Option<String>,
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    total_tokens: Option<u64>,
}

/// Learning pause is re-checked at the commit boundary: a job that was leased before the pause
/// still must not write new derived learning rows while the scope (or global learning control) is
/// paused. It stays leased so the host can retry after resume or let the lease expire.
fn learning_paused(conn: &Connection, fetched: &MemoryBackgroundJob, now_dt: DateTime<Utc>) -> Result<bool, DomainErrorInfo> {
    let keys = crate::background::payload_scope_keys(&fetched.payload);
    Ok(crate::policy::control::is_paused_for_scopes(conn, "learning", &keys, now_dt.timestamp_millis()))
}

fn reject_if_learning_paused(conn: &Connection, fetched: &MemoryBackgroundJob, now_dt: DateTime<Utc>) -> Result<(), DomainErrorInfo> {
    if learning_paused(conn, fetched, now_dt)? {
        return Err(error(DomainErrorCode::MemoryInvalidTransition, "learning is paused for this scope; no learning artifact was committed"));
    }
    Ok(())
}

pub(crate) fn commit_consolidate(
    conn: &mut Connection,
    input: ConsolidateCommitInput,
    _ctx: &CallCtx,
    runtime: &CallRuntime,
    control: &JobControl,
) -> Result<MemoryConsolidateResult, DomainErrorInfo> {
    control.checkpoint()?;
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    let fetched = crate::background::load_job_for_domain(conn, &input.request.job_id)?
        .ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "durable work item was not found"))?;
    validate_run_lease(&fetched, &input.request, MemoryBackgroundJobKind::Consolidate, now_dt)?;

    let artifact_id = artifact_id_for_job(&fetched.id);
    let existing: Option<(String, String, String, String)> = conn
        .query_row(
            "SELECT summary, status, input_refs_json, created_at FROM consolidation_artifacts WHERE id = ?1",
            [&artifact_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(|err| read_failure(&err))?;
    if let Some((summary, status, refs_json, created_at)) = existing {
        let input_refs: Vec<MemoryConsolidationInputRef> = serde_json::from_str(&refs_json).unwrap_or_default();
        let stored_meta: Option<ConsolidateArtifactMeta> = conn
            .query_row("SELECT meta_json FROM consolidation_artifact_meta WHERE artifact_id = ?1", [&artifact_id], |row| row.get::<_, String>(0))
            .optional()
            .map_err(|err| read_failure(&err))?
            .and_then(|raw| serde_json::from_str(&raw).ok());
        // Artifacts written before metadata persistence existed fall back to the replay input.
        let meta = stored_meta.unwrap_or(ConsolidateArtifactMeta {
            citations: input.citations, degraded: input.degraded, llm_calls: input.llm_calls,
            model: input.model, provider: input.provider, input_tokens: input.input_tokens,
            output_tokens: input.output_tokens, total_tokens: input.total_tokens,
        });
        return Ok(MemoryConsolidateResult {
            ok: true, job_id: fetched.id, envelope_id: input.envelope_id, artifact_id: Some(artifact_id),
            session_id: input.session_id, status, summary, citations: meta.citations, input_refs,
            degraded: meta.degraded, derived: true, evidence: false, active: false, created: false,
            llm_calls: meta.llm_calls, model: meta.model, provider: meta.provider,
            input_tokens: meta.input_tokens, output_tokens: meta.output_tokens, total_tokens: meta.total_tokens,
            created_at,
        });
    }
    reject_if_learning_paused(conn, &fetched, now_dt)?;
    if input.summary.trim().is_empty() {
        return Ok(MemoryConsolidateResult {
            ok: true, job_id: fetched.id, envelope_id: input.envelope_id, artifact_id: None,
            session_id: input.session_id, status: "none".to_string(), summary: String::new(),
            citations: input.citations, input_refs: input.input_refs, degraded: input.degraded,
            derived: true, evidence: false, active: false, created: false, llm_calls: input.llm_calls,
            model: input.model, provider: input.provider, input_tokens: input.input_tokens,
            output_tokens: input.output_tokens, total_tokens: input.total_tokens, created_at: now,
        });
    }
    let summary = bounded_text(input.summary.trim(), CONSOLIDATION_MAX_CHARS as usize);
    let refs_json = serde_json::to_string(&input.input_refs).unwrap_or_else(|_| "[]".to_string());
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
    control.checkpoint()?;
    tx.execute(
        "UPDATE consolidation_artifacts SET status = 'stale', stale_reason = 'superseded', updated_at = ?2 WHERE session_id = ?1 AND status = 'fresh'",
        params![input.session_id, now],
    ).map_err(|err| write_failure(&err))?;
    tx.execute(
        "INSERT INTO consolidation_artifacts(id, session_id, status, summary, generator_version, input_refs_json, stale_reason, created_at, updated_at) VALUES (?1, ?2, 'fresh', ?3, ?4, ?5, NULL, ?6, ?6)",
        params![artifact_id, input.session_id, summary, CONSOLIDATION_GENERATOR_VERSION, refs_json, now],
    ).map_err(|err| write_failure(&err))?;
    let meta = ConsolidateArtifactMeta {
        citations: input.citations.clone(), degraded: input.degraded.clone(), llm_calls: input.llm_calls,
        model: input.model.clone(), provider: input.provider.clone(), input_tokens: input.input_tokens,
        output_tokens: input.output_tokens, total_tokens: input.total_tokens,
    };
    let meta_json = serde_json::to_string(&meta).map_err(|_| error(DomainErrorCode::MemoryLedgerWriteFailed, "consolidation metadata is not serializable"))?;
    tx.execute(
        "INSERT INTO consolidation_artifact_meta(artifact_id, meta_json, created_at) VALUES (?1, ?2, ?3) ON CONFLICT(artifact_id) DO NOTHING",
        params![artifact_id, meta_json, now],
    ).map_err(|err| write_failure(&err))?;
    control.checkpoint()?;
    tx.commit().map_err(|err| write_failure(&err))?;
    Ok(MemoryConsolidateResult {
        ok: true, job_id: fetched.id, envelope_id: input.envelope_id, artifact_id: Some(artifact_id),
        session_id: input.session_id, status: "fresh".to_string(), summary, citations: input.citations,
        input_refs: input.input_refs, degraded: input.degraded, derived: true, evidence: false, active: false,
        created: true, llm_calls: input.llm_calls, model: input.model, provider: input.provider,
        input_tokens: input.input_tokens, output_tokens: input.output_tokens, total_tokens: input.total_tokens,
        created_at: now,
    })
}

pub(crate) struct ReflectCommitInput {
    pub request: MemoryBackgroundRunRequest,
    pub scope: ScopeRef,
    pub query: String,
    pub citations: Vec<MemoryReflectionCitation>,
    pub synthesis: String,
    pub degraded: Vec<String>,
    pub llm_calls: u32,
    pub model: Option<String>,
    pub provider: Option<String>,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub total_tokens: Option<u64>,
}

fn usage_json(input: &ReflectCommitInput) -> String {
    json!({
        "inputTokens": input.input_tokens,
        "outputTokens": input.output_tokens,
        "totalTokens": input.total_tokens,
        "model": input.model,
        "provider": input.provider,
    }).to_string()
}

pub(crate) fn commit_reflect(
    conn: &mut Connection,
    input: ReflectCommitInput,
    _ctx: &CallCtx,
    runtime: &CallRuntime,
    control: &JobControl,
) -> Result<MemoryReflectResult, DomainErrorInfo> {
    control.checkpoint()?;
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    let fetched = crate::background::load_job_for_domain(conn, &input.request.job_id)?
        .ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "durable work item was not found"))?;
    validate_run_lease(&fetched, &input.request, MemoryBackgroundJobKind::Reflect, now_dt)?;

    let trigger_ref = format!("background:{}", fetched.id);
    if let Some(row) = crate::derived::reflection::episode_by_trigger(conn, &trigger_ref, REFLECTION_GENERATOR_VERSION)? {
        if row.status == "completed" {
            return Ok(crate::derived::reflection::result_from_episode(&row));
        }
    }
    reject_if_learning_paused(conn, &fetched, now_dt)?;

    let episode_id = episode_id_for_job(&fetched.id);
    let query_hash = hash_text(&input.query);
    let citations = input.citations.clone();
    let synthesis = bounded_text(input.synthesis.trim(), BACKGROUND_REFLECT_MAX_CHARS as usize);
    let tokens = if synthesis.is_empty() { None } else { Some(crate::retrieval::fts::estimate_tokens(&synthesis)) };
    let outcome = if citations.is_empty() {
        MemoryReflectionOutcome::Degraded
    } else if input.llm_calls > 0 {
        MemoryReflectionOutcome::Success
    } else {
        MemoryReflectionOutcome::Skipped
    };
    let budget_used = MemoryReflectionBudgetUsage {
        level: MemoryReflectionBudget::Mid,
        budget_tokens: None,
        tokens,
        input_tokens: input.input_tokens.map(|value| value.min(u32::MAX as u64) as u32),
        output_tokens: input.output_tokens.map(|value| value.min(u32::MAX as u64) as u32),
        total_tokens: input.total_tokens.map(|value| value.min(u32::MAX as u64) as u32),
        used_chars: synthesis.chars().count() as u32,
        max_chars: BACKGROUND_REFLECT_MAX_CHARS,
        max_memories: BACKGROUND_REFLECT_MAX_RECORDS as u32,
        memories_considered: citations.len() as u32,
        llm_calls: input.llm_calls,
        exhausted: citations.len() >= BACKGROUND_REFLECT_MAX_RECORDS,
        outcome,
    };
    let mut uncertainties: Vec<String> = vec![
        "Memory records may be incomplete, outdated, or limited to the caller scope; verify against current sources.".to_string(),
    ];
    if citations.is_empty() {
        uncertainties.push("No cited memory was found in the visible scope within the reflection budget.".to_string());
    } else if input.llm_calls > 0 {
        uncertainties.push("Model synthesis is derived from untrusted historical material; verify cited sources before relying on it.".to_string());
    } else {
        uncertainties.push("Deterministic local recall fallback used; no model synthesis was available.".to_string());
    }
    let suggested_reads: Vec<String> = citations.iter().map(|citation| citation.memory_id.clone()).collect();
    let source_refs: Vec<String> = citations.iter().map(|citation| format!("{}@{}", citation.memory_id, citation.version_id)).collect();
    let scope_type = crate::derived::scope_kind_text(input.scope.kind).to_string();
    let scope_id = input.scope.id.clone();
    let citations_json = serde_json::to_string(&citations).unwrap_or_else(|_| "[]".to_string());
    let degraded_json = serde_json::to_string(&input.degraded).unwrap_or_else(|_| "[]".to_string());
    let uncertainties_json = serde_json::to_string(&uncertainties).unwrap_or_else(|_| "[]".to_string());
    let suggested_reads_json = serde_json::to_string(&suggested_reads).unwrap_or_else(|_| "[]".to_string());
    let budget_used_json = serde_json::to_string(&budget_used).unwrap_or_else(|_| "{}".to_string());
    let source_refs_json = serde_json::to_string(&source_refs).unwrap_or_else(|_| "[]".to_string());
    let usage = usage_json(&input);

    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
    control.checkpoint()?;
    tx.execute(
        "INSERT INTO reflection_episodes(id, scope_type, scope_id, trigger_kind, trigger_ref, mode, query_hash, generator_version, policy_version, status, attempts, max_attempts, budget_level, budget_used_json, degraded_json, input_hash, source_refs_json, citations_json, uncertainties_json, suggested_reads_json, synthesis, model, provider, usage_json, job_id, sensitivity, retention_policy, created_at, updated_at, completed_at) VALUES (?1, ?2, ?3, 'background', ?4, 'background', ?5, ?6, ?7, 'completed', 1, 1, 'mid', ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, 'normal', 'evidence-30d', ?20, ?20, ?20)",
        params![
            episode_id, scope_type, scope_id, trigger_ref, query_hash, REFLECTION_GENERATOR_VERSION,
            REFLECTION_POLICY_VERSION, budget_used_json, degraded_json, query_hash, source_refs_json,
            citations_json, uncertainties_json, suggested_reads_json, synthesis, input.model, input.provider,
            usage, fetched.id, now,
        ],
    ).map_err(|err| write_failure(&err))?;
    control.checkpoint()?;
    tx.commit().map_err(|err| write_failure(&err))?;

    Ok(MemoryReflectResult {
        mode: "background".to_string(),
        trigger: "background".to_string(),
        derived: true,
        evidence: false,
        active: false,
        notice: REFLECTION_NOTICE.to_string(),
        status: MemoryReflectionStatus::Completed,
        episode_id,
        scope: input.scope,
        query_hash,
        synthesis,
        citations,
        uncertainties,
        suggested_reads,
        budget_used,
        degraded: input.degraded,
        recall_event_id: None,
        no_change_reason: None,
        created_at: now,
    })
}

/// Rust-owned retention policy for the durable background queue.
pub(crate) fn execute_background_retention(
    conn: &mut Connection,
    now_dt: DateTime<Utc>,
    control: &JobControl,
) -> Result<MemoryBackgroundRetentionSummary, DomainErrorInfo> {
    let now = timeutil::format_iso(now_dt);
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
    control.checkpoint()?;
    let recovered_leases = crate::background::recover_jobs(&tx, now_dt, &now)?;
    let cutoff = timeutil::format_iso(now_dt - Duration::days(BACKGROUND_TERMINAL_TTL_DAYS));
    // Terminal rows older than the TTL are physically deleted, but first leave a content-free
    // tombstone in the SAME transaction. The queue row may contain host payload/result text that
    // must be erased; the tombstone only carries identity, lifecycle and timing metadata.
    let mut tombstones_recorded = 0u32;
    let expired_terminal_removed = purge_expired_terminal_jobs(&tx, &cutoff, &now, control, &mut tombstones_recorded)?;

    let mut excess_pending_cancelled = 0u32;
    for kind in ["consolidate", "reflect"] {
        let ids: Vec<String> = {
            let mut statement = tx.prepare(
                "SELECT id FROM memory_background_jobs WHERE status = 'pending' AND kind = ?1 ORDER BY created_at ASC, id ASC",
            ).map_err(|err| read_failure(&err))?;
            let mapped = statement.query_map([kind], |row| row.get::<_, String>(0)).map_err(|err| read_failure(&err))?;
            let mut out = Vec::new();
            for entry in mapped { out.push(entry.map_err(|err| read_failure(&err))?); }
            out
        };
        let cap = BACKGROUND_MAX_PENDING_PER_KIND as usize;
        if ids.len() > cap {
            let reason = format!("pending {kind} backlog exceeded the per-kind cap of {cap}");
            for id in &ids[..ids.len() - cap] {
                control.checkpoint()?;
                let changed = tx.execute(
                    "UPDATE memory_background_jobs SET status = 'cancelled', lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, last_error_code = 'retention-cap-exceeded', last_error_message = ?2, completed_at = ?3, updated_at = ?3 WHERE id = ?1 AND status = 'pending'",
                    params![id, reason, now],
                ).map_err(|err| write_failure(&err))?;
                excess_pending_cancelled += changed as u32;
            }
        }
    }

    // Pending capture work is never capped or silently dropped while its envelope is still active.
    // Once the envelope is gone or expired, the capture intent is explicitly cancelled instead.
    let mut orphaned_capture_cancelled = 0u32;
    let capture_rows: Vec<(String, String)> = {
        let mut statement = tx.prepare("SELECT id, payload_json FROM memory_background_jobs WHERE status = 'pending' AND kind = 'capture' ORDER BY created_at ASC, id ASC").map_err(|err| read_failure(&err))?;
        let mapped = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?))).map_err(|err| read_failure(&err))?;
        let mut out = Vec::new();
        for entry in mapped { out.push(entry.map_err(|err| read_failure(&err))?); }
        out
    };
    for (id, payload_json) in capture_rows {
        control.checkpoint()?;
        let envelope_id = serde_json::from_str::<Value>(&payload_json).ok()
            .and_then(|value| value.get("envelopeId").and_then(Value::as_str).map(str::to_string));
        let Some(envelope_id) = envelope_id else { continue; };
        let retention: Option<String> = tx.query_row(
            "SELECT retention_status FROM memory_envelopes WHERE id = ?1",
            [&envelope_id],
            |row| row.get(0),
        ).optional().map_err(|err| read_failure(&err))?;
        let reason = match retention.as_deref() {
            Some("active") => continue,
            None => "envelope-missing",
            Some(_) => "envelope-inactive",
        };
        let changed = tx.execute(
            "UPDATE memory_background_jobs SET status = 'cancelled', lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, last_error_code = ?2, last_error_message = 'capture envelope is no longer active', completed_at = ?3, updated_at = ?3 WHERE id = ?1 AND status = 'pending'",
            params![id, reason, now],
        ).map_err(|err| write_failure(&err))?;
        orphaned_capture_cancelled += changed as u32;
    }

    let pending_remaining: i64 = tx.query_row("SELECT COUNT(*) FROM memory_background_jobs WHERE status = 'pending'", [], |row| row.get(0)).map_err(|err| read_failure(&err))?;
    let capture_pending_remaining: i64 = tx.query_row("SELECT COUNT(*) FROM memory_background_jobs WHERE status = 'pending' AND kind = 'capture'", [], |row| row.get(0)).map_err(|err| read_failure(&err))?;
    control.checkpoint()?;
    tx.commit().map_err(|err| write_failure(&err))?;
    Ok(MemoryBackgroundRetentionSummary {
        ran_at: now,
        terminal_ttl_days: BACKGROUND_TERMINAL_TTL_DAYS as u32,
        max_pending_per_kind: BACKGROUND_MAX_PENDING_PER_KIND,
        expired_terminal_removed,
        tombstones_recorded,
        excess_pending_cancelled,
        orphaned_capture_cancelled,
        recovered_leases,
        pending_remaining: pending_remaining.max(0) as u32,
        capture_pending_remaining: capture_pending_remaining.max(0) as u32,
    })
}

/// Delete terminal queue rows older than the cutoff while recording each one as a content-free
/// tombstone. Both writes share the caller's transaction so a purge can never lose its audit row
/// or leave an audit row for a row that was not deleted.
fn purge_expired_terminal_jobs(
    tx: &rusqlite::Transaction<'_>,
    cutoff: &str,
    now: &str,
    control: &JobControl,
    tombstones_recorded: &mut u32,
) -> Result<u32, DomainErrorInfo> {
    let expired: Vec<(String, String, String, String, String, i64, Option<String>)> = {
        let mut statement = tx.prepare(
            "SELECT id, kind, status, created_at, COALESCE(completed_at, updated_at), attempts, last_error_code FROM memory_background_jobs WHERE status IN ('completed', 'failed', 'cancelled') AND COALESCE(completed_at, updated_at) <= ?1 ORDER BY id ASC",
        ).map_err(|err| read_failure(&err))?;
        let mapped = statement.query_map([cutoff], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?))
        }).map_err(|err| read_failure(&err))?;
        let mut out = Vec::new();
        for entry in mapped { out.push(entry.map_err(|err| read_failure(&err))?); }
        out
    };
    for (job_id, kind, status, created_at, completed_at, attempts, last_error_code) in &expired {
        control.checkpoint()?;
        let inserted = tx.execute(
            "INSERT OR IGNORE INTO memory_background_job_tombstones(job_id, kind, status, created_at, completed_at, purged_at, purge_reason, attempts, last_error_code) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'terminal-ttl-expired', ?7, ?8)",
            params![job_id, kind, status, created_at, completed_at, now, attempts, last_error_code],
        ).map_err(|err| write_failure(&err))?;
        *tombstones_recorded += inserted as u32;
    }
    let removed = tx.execute(
        "DELETE FROM memory_background_jobs WHERE status IN ('completed', 'failed', 'cancelled') AND COALESCE(completed_at, updated_at) <= ?1",
        params![cutoff],
    ).map_err(|err| write_failure(&err))?;
    Ok(removed as u32)
}

/// Read the durable, content-free tombstones left behind by terminal queue purges.
/// The report is bounded (default 200, max 500) and the total is the full retained tombstone count.
pub(crate) fn read_background_tombstones(
    conn: &Connection,
    limit: Option<u32>,
) -> Result<MemoryBackgroundTombstoneReport, DomainErrorInfo> {
    let bounded = limit.map(|value| value.clamp(1, 500)).unwrap_or(200) as i64;
    let total: i64 = conn.query_row("SELECT COUNT(*) FROM memory_background_job_tombstones", [], |row| row.get(0)).map_err(|err| read_failure(&err))?;
    let mut statement = conn.prepare(
        "SELECT job_id, kind, status, created_at, completed_at, purged_at, purge_reason, attempts, last_error_code FROM memory_background_job_tombstones ORDER BY purged_at DESC, job_id ASC LIMIT ?1",
    ).map_err(|err| read_failure(&err))?;
    let rows = statement.query_map([bounded], |row| {
        Ok(MemoryBackgroundJobTombstone {
            job_id: row.get(0)?,
            kind: row.get(1)?,
            status: row.get(2)?,
            created_at: row.get(3)?,
            completed_at: row.get(4)?,
            purged_at: row.get(5)?,
            purge_reason: row.get(6)?,
            attempts: row.get::<_, i64>(7)?.max(0) as u32,
            last_error_code: row.get(8)?,
        })
    }).map_err(|err| read_failure(&err))?;
    let mut tombstones = Vec::new();
    for entry in rows { tombstones.push(entry.map_err(|err| read_failure(&err))?); }
    Ok(MemoryBackgroundTombstoneReport { total: total.max(0) as u32, tombstones })
}
