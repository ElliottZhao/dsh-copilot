//! First-class reflection episodes: bounded, cited and deterministic synthesis over Rust recall.
//!
//! The explicit model tool never writes active memory or evidence. It records only a derived
//! reflection episode keyed by (trigger_ref, generator_version), so replaying the same question is
//! idempotent and returns the persisted episode. Model-assisted synthesis stays on the host model
//! port and is reported as degraded when unavailable, exactly like the pre-migration fallback.
use super::{
    authorized_pairs, invalid, json_text, parse_json, primary_scope, read_failure, scope_label,
    write_failure,
};
use crate::runtime::{CallRuntime, JobControl};
use crate::safety::{bounded_text, hash_text};
use crate::scopes::validate_scope;
use dsh_copilot_contracts::core::{CallCtx, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{
    MemoryKind, MemoryRecallRequest, MemoryStatus,
};
use dsh_copilot_contracts::memory_derived::{
    MemoryReflectRequest, MemoryReflectResult, MemoryReflectionBudget, MemoryReflectionBudgetUsage,
    MemoryReflectionCitation, MemoryReflectionOutcome, MemoryReflectionStatus,
    REFLECTION_GENERATOR_VERSION, REFLECTION_NOTICE, REFLECTION_POLICY_VERSION,
};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::HashSet;

#[derive(Debug, Clone)]
struct Retrieved {
    memory_id: String,
    version_id: String,
    evidence_id: String,
    kind: String,
    status: String,
    scope: String,
    excerpt: String,
}

struct Synthesis {
    text: String,
    citations: Vec<MemoryReflectionCitation>,
    exhausted: bool,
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

fn budget_limits(level: MemoryReflectionBudget) -> (u32, u32) {
    match level {
        MemoryReflectionBudget::Low => (2, 480),
        MemoryReflectionBudget::Mid => (4, 1_000),
        MemoryReflectionBudget::High => (8, 2_400),
    }
}

fn budget_text(level: MemoryReflectionBudget) -> &'static str {
    match level {
        MemoryReflectionBudget::Low => "low",
        MemoryReflectionBudget::Mid => "mid",
        MemoryReflectionBudget::High => "high",
    }
}

fn parse_budget(value: &str) -> MemoryReflectionBudget {
    match value {
        "mid" => MemoryReflectionBudget::Mid,
        "high" => MemoryReflectionBudget::High,
        _ => MemoryReflectionBudget::Low,
    }
}

fn parse_status(value: &str) -> MemoryReflectionStatus {
    match value {
        "scheduled" => MemoryReflectionStatus::Scheduled,
        "running" => MemoryReflectionStatus::Running,
        "failed" => MemoryReflectionStatus::Failed,
        "timeout" => MemoryReflectionStatus::Timeout,
        "skipped" => MemoryReflectionStatus::Skipped,
        _ => MemoryReflectionStatus::Completed,
    }
}

fn default_budget_usage(level: MemoryReflectionBudget) -> MemoryReflectionBudgetUsage {
    MemoryReflectionBudgetUsage {
        level,
        budget_tokens: None,
        tokens: None,
        input_tokens: None,
        output_tokens: None,
        total_tokens: None,
        used_chars: 0,
        max_chars: 0,
        max_memories: 0,
        memories_considered: 0,
        llm_calls: 0,
        exhausted: false,
        outcome: MemoryReflectionOutcome::Degraded,
    }
}

pub(crate) struct EpisodeRow {
    id: String,
    scope_type: String,
    scope_id: String,
    trigger_kind: String,
    mode: String,
    query_hash: Option<String>,
    pub(crate) status: String,
    budget_level: String,
    budget_used_json: Option<String>,
    degraded_json: String,
    citations_json: String,
    uncertainties_json: String,
    suggested_reads_json: String,
    synthesis: Option<String>,
    created_at: String,
}

pub(crate) fn episode_by_trigger(
    conn: &Connection,
    trigger_ref: &str,
    generator_version: &str,
) -> Result<Option<EpisodeRow>, DomainErrorInfo> {
    let mut statement = conn
        .prepare(
            "SELECT id, scope_type, scope_id, trigger_kind, mode, query_hash, status, budget_level, budget_used_json, degraded_json, citations_json, uncertainties_json, suggested_reads_json, synthesis, created_at FROM reflection_episodes WHERE trigger_ref = ?1 AND generator_version = ?2",
        )
        .map_err(|err| read_failure(&err))?;
    statement
        .query_row(params![trigger_ref, generator_version], |row| {
            Ok(EpisodeRow {
                id: row.get(0)?,
                scope_type: row.get(1)?,
                scope_id: row.get(2)?,
                trigger_kind: row.get(3)?,
                mode: row.get(4)?,
                query_hash: row.get(5)?,
                status: row.get(6)?,
                budget_level: row.get(7)?,
                budget_used_json: row.get(8)?,
                degraded_json: row.get(9)?,
                citations_json: row.get(10)?,
                uncertainties_json: row.get(11)?,
                suggested_reads_json: row.get(12)?,
                synthesis: row.get(13)?,
                created_at: row.get(14)?,
            })
        })
        .optional()
        .map_err(|err| read_failure(&err))
}

pub(crate) fn result_from_episode(row: &EpisodeRow) -> MemoryReflectResult {
    let level = parse_budget(&row.budget_level);
    let citations: Vec<MemoryReflectionCitation> = parse_json(Some(&row.citations_json));
    let degraded: Vec<String> = parse_json(Some(&row.degraded_json));
    let uncertainties: Vec<String> = parse_json(Some(&row.uncertainties_json));
    let suggested_reads: Vec<String> = parse_json(Some(&row.suggested_reads_json));
    let budget_used: Option<MemoryReflectionBudgetUsage> = parse_json(row.budget_used_json.as_deref());
    MemoryReflectResult {
        mode: if row.mode.is_empty() { "explicit".to_string() } else { row.mode.clone() },
        trigger: if row.trigger_kind.is_empty() { "explicit".to_string() } else { row.trigger_kind.clone() },
        derived: true,
        evidence: false,
        active: false,
        notice: REFLECTION_NOTICE.to_string(),
        status: parse_status(&row.status),
        episode_id: row.id.clone(),
        scope: super::scope_from_parts(&row.scope_type, &row.scope_id),
        query_hash: row.query_hash.clone().unwrap_or_default(),
        synthesis: row.synthesis.clone().unwrap_or_default(),
        citations,
        uncertainties,
        suggested_reads,
        budget_used: budget_used.unwrap_or_else(|| default_budget_usage(level)),
        degraded,
        recall_event_id: None,
        no_change_reason: None,
        created_at: row.created_at.clone(),
    }
}

fn evidence_id_for_citation(
    conn: &Connection,
    memory_id: &str,
    version_id: &str,
) -> Result<Option<String>, DomainErrorInfo> {
    let mut statement = conn
        .prepare("SELECT evidence_refs_json FROM memory_record_versions WHERE logical_id = ?1 AND version_id = ?2")
        .map_err(|err| read_failure(&err))?;
    let reference: Option<String> = statement
        .query_row(params![memory_id, version_id], |row| row.get(0))
        .optional()
        .map_err(|err| read_failure(&err))?;
    if let Some(text) = reference {
        if let Ok(serde_json::Value::Array(entries)) = serde_json::from_str::<serde_json::Value>(&text) {
            for entry in entries {
                if let Some(value) = entry.get("evidenceId").and_then(|value| value.as_str()) {
                    if !value.trim().is_empty() {
                        return Ok(Some(value.to_string()));
                    }
                }
            }
        }
    }
    let mut commitment = conn
        .prepare("SELECT evidence_id FROM commitments WHERE id = ?1")
        .map_err(|err| read_failure(&err))?;
    let evidence: Option<String> = commitment
        .query_row([memory_id], |row| row.get(0))
        .optional()
        .map_err(|err| read_failure(&err))?;
    Ok(evidence.filter(|value| !value.trim().is_empty()))
}

fn build_synthesis(records: &[Retrieved], max_chars: u32, max_memories: u32) -> Synthesis {
    let max_chars = max_chars as usize;
    let mut citations: Vec<MemoryReflectionCitation> = Vec::new();
    let mut lines: Vec<String> = Vec::new();
    let mut used = 0usize;
    let mut exhausted = false;
    for record in records.iter().take(max_memories as usize) {
        let header = format!("- [{}@{}] ", record.memory_id, record.version_id);
        let suffix = format!(" (evidence {}; scope {})", record.evidence_id, record.scope);
        let header_len = header.chars().count();
        let suffix_len = suffix.chars().count();
        let body_chars = record.excerpt.chars().count();
        let minimum_body = 24usize.min(body_chars);
        let separator = if lines.is_empty() { 0usize } else { 1usize };
        let needed = header_len + suffix_len + minimum_body + separator;
        if used + needed > max_chars {
            exhausted = true;
            break;
        }
        let remaining = max_chars - used - separator;
        let body_limit = remaining.saturating_sub(header_len + suffix_len).max(1);
        let body = bounded_text(&record.excerpt, body_limit);
        let line = format!("{header}{body}{suffix}");
        if !lines.is_empty() {
            used += 1;
        }
        used += line.chars().count();
        lines.push(line);
        citations.push(MemoryReflectionCitation {
            memory_id: record.memory_id.clone(),
            version_id: record.version_id.clone(),
            evidence_id: record.evidence_id.clone(),
            kind: Some(record.kind.clone()),
            status: Some(record.status.clone()),
            scope: Some(record.scope.clone()),
        });
    }
    if citations.len() < records.len() && records.len() > citations.len() {
        exhausted = true;
    }
    Synthesis { text: lines.join("\n"), citations, exhausted }
}

fn dedupe(values: &mut Vec<String>) {
    let mut seen: HashSet<String> = HashSet::new();
    values.retain(|value| seen.insert(value.clone()));
}

pub(crate) fn execute_reflect(
    conn: &mut Connection,
    input: MemoryReflectRequest,
    ctx: &CallCtx,
    runtime: &CallRuntime,
    control: &JobControl,
) -> Result<MemoryReflectResult, DomainErrorInfo> {
    control.checkpoint()?;
    let query = input.query.as_str();
    if query.trim().is_empty() || query.chars().count() > 500 {
        return Err(invalid("query must be a non-empty string of at most 500 characters"));
    }
    let budget = input.budget.unwrap_or(MemoryReflectionBudget::Low);
    let (limit_memories, max_chars) = budget_limits(budget);
    let max_memories = match input.limit {
        Some(value) => value.clamp(1, limit_memories),
        None => limit_memories,
    };
    let allowed_kinds: Option<Vec<MemoryKind>> = match &input.types {
        Some(types) => {
            if types.len() > 16 {
                return Err(invalid("types must be an array of at most 16 type names"));
            }
            let mut known: Vec<MemoryKind> = Vec::new();
            for name in types {
                if name.is_empty() || name.chars().count() > 64 {
                    return Err(invalid("types must contain bounded type names"));
                }
                let parsed = match name.as_str() {
                    "fact" => Some(MemoryKind::Fact),
                    "decision" => Some(MemoryKind::Decision),
                    "preference" => Some(MemoryKind::Preference),
                    "constraint" => Some(MemoryKind::Constraint),
                    _ => None,
                };
                if let Some(kind) = parsed {
                    if !known.contains(&kind) {
                        known.push(kind);
                    }
                }
            }
            Some(known)
        }
        None => None,
    };
    let (pairs, primary) = match input.scope.as_ref() {
        Some(requested) => {
            validate_scope(requested)?;
            let pairs = authorized_pairs(conn, Some(requested), &ctx.actor)?;
            (pairs, requested.clone())
        }
        None => {
            let pairs = authorized_pairs(conn, None, &ctx.actor)?;
            let primary = primary_scope(&pairs)?;
            (pairs, primary)
        }
    };
    let now_dt = runtime.clock_now()?;
    let now = crate::timeutil::format_iso(now_dt);
    let query_hash = hash_text(query);
    let trigger_ref = match input.trigger_ref.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => bounded_text(value, 200),
        None => {
            // The actor agent identity separates concurrent sessions while keeping replay per caller stable.
            let caller_key = ctx
                .actor
                .agent_id
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .unwrap_or(ctx.actor.principal.id.as_str());
            format!(
                "explicit:{}:{}:{}:{}",
                super::scope_kind_text(primary.kind),
                primary.id,
                caller_key,
                query_hash
            )
        }
    };
    let generator = REFLECTION_GENERATOR_VERSION;
    let existing = episode_by_trigger(conn, &trigger_ref, generator)?;
    if let Some(existing_row) = existing.as_ref() {
        if existing_row.status == "completed" {
            return Ok(result_from_episode(existing_row));
        }
    }
    let mut id_bag = runtime.clone().ids();
    let new_id = if existing.is_none() { Some(id_bag.next()?) } else { None };
    let recall_scope_refs: Vec<ScopeRef> = pairs
        .iter()
        .map(|(kind, id)| super::scope_from_parts(kind, id))
        .collect();
    let mut degraded: Vec<String> = vec!["pages-unavailable".to_string()];
    let mut records: Vec<Retrieved> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let empty_kinds = allowed_kinds.as_ref().is_some_and(|kinds| kinds.is_empty());
    if !empty_kinds {
        let recall_limit = (max_memories.saturating_mul(2)).clamp(1, 20);
        let request = MemoryRecallRequest {
            query: query.to_string(),
            scopes: Some(recall_scope_refs),
            kinds: allowed_kinds.clone(),
            statuses: Some(vec![MemoryStatus::Active]),
            include_history: Some(false),
            limit: Some(recall_limit),
            max_chars: Some(100_000),
            deep: Some(false),
            as_of: Some(now.clone()),
        session_id: None,
    };
        match crate::recall::execute_recall(conn, request, ctx, runtime, control, None) {
            Ok(result) => {
                for item in result.items {
                    if records.len() >= max_memories as usize {
                        break;
                    }
                    let evidence_id = match item.evidence_ids.iter().find(|id| !id.trim().is_empty()) {
                        Some(value) => value.clone(),
                        None => {
                            degraded.push("citation-missing-evidence".to_string());
                            continue;
                        }
                    };
                    let key = format!("{}@{}", item.id, item.id);
                    if !seen.insert(key) {
                        continue;
                    }
                    records.push(Retrieved {
                        memory_id: item.id.clone(),
                        version_id: item.id.clone(),
                        evidence_id,
                        kind: crate::recall::kind_text(item.kind).to_string(),
                        status: status_text(item.status).to_string(),
                        scope: scope_label(&item.scope),
                        excerpt: item.excerpt.clone(),
                    });
                }
            }
            Err(err) => {
                if matches!(err.code, DomainErrorCode::Cancelled | DomainErrorCode::DeadlineExceeded) {
                    return Err(err);
                }
                degraded.push("recall-failed".to_string());
            }
        }
    }
    if records.len() < max_memories as usize {
        match super::pages::reflect_page_hits(conn, query, &pairs, control) {
            Ok(hits) => {
                let mut used_page = false;
                for hit in hits {
                    for citation in &hit.citations {
                        if records.len() >= max_memories as usize {
                            break;
                        }
                        let key = format!("{}@{}", citation.memory_id, citation.version_id);
                        if seen.contains(&key) {
                            continue;
                        }
                        match evidence_id_for_citation(conn, &citation.memory_id, &citation.version_id)? {
                            Some(evidence_id) => {
                                seen.insert(key);
                                records.push(Retrieved {
                                    memory_id: citation.memory_id.clone(),
                                    version_id: citation.version_id.clone(),
                                    evidence_id,
                                    kind: "page".to_string(),
                                    status: "derived".to_string(),
                                    scope: hit.scope.clone(),
                                    excerpt: bounded_text(&hit.content, 600),
                                });
                                used_page = true;
                            }
                            None => continue,
                        }
                    }
                    if records.len() >= max_memories as usize {
                        break;
                    }
                }
                if used_page {
                    degraded.retain(|reason| reason != "pages-unavailable");
                    degraded.push("pages-provided".to_string());
                }
            }
            Err(err) => {
                if matches!(err.code, DomainErrorCode::Cancelled | DomainErrorCode::DeadlineExceeded) {
                    return Err(err);
                }
            }
        }
    }
    if records.is_empty() {
        degraded.push("empty-fallback".to_string());
    }
    let synthesis = build_synthesis(&records, max_chars, max_memories);
    let mut synthesis_text = synthesis.text;
    let citations = synthesis.citations;
    let mut uncertainties: Vec<String> = vec![
        "Memory records may be incomplete, outdated, or limited to the caller scope; verify against current sources.".to_string(),
    ];
    let mut suggested_reads: Vec<String> = citations.iter().map(|citation| citation.memory_id.clone()).collect();
    if records.is_empty() {
        degraded.push("no-context-llm-skipped".to_string());
    } else {
        degraded.push("llm-runtime-unavailable".to_string());
    }
    let mut outcome = MemoryReflectionOutcome::Skipped;
    if citations.is_empty() {
        synthesis_text.clear();
        uncertainties.push("No cited memory was found in the visible scope within the reflection budget.".to_string());
    } else {
        uncertainties.push("Deterministic local recall fallback used; no model synthesis was available.".to_string());
    }
    if citations.is_empty() {
        outcome = MemoryReflectionOutcome::Degraded;
        suggested_reads.clear();
    }
    dedupe(&mut degraded);
    let tokens = if synthesis_text.is_empty() {
        None
    } else {
        Some(crate::retrieval::fts::estimate_tokens(&synthesis_text))
    };
    let budget_used = MemoryReflectionBudgetUsage {
        level: budget,
        budget_tokens: None,
        tokens,
        input_tokens: None,
        output_tokens: None,
        total_tokens: None,
        used_chars: synthesis_text.chars().count() as u32,
        max_chars,
        max_memories,
        memories_considered: records.len() as u32,
        llm_calls: 0,
        exhausted: synthesis.exhausted,
        outcome,
    };
    let source_refs: Vec<String> = citations
        .iter()
        .map(|citation| format!("{}@{}", citation.memory_id, citation.version_id))
        .collect();
    let degraded_json = json_text(&degraded);
    let citations_json = json_text(&citations);
    let uncertainties_json = json_text(&uncertainties);
    let suggested_reads_json = json_text(&suggested_reads);
    let budget_used_json = json_text(&budget_used);
    let source_refs_json = json_text(&source_refs);
    let result = MemoryReflectResult {
        mode: "explicit".to_string(),
        trigger: "explicit".to_string(),
        derived: true,
        evidence: false,
        active: false,
        notice: REFLECTION_NOTICE.to_string(),
        status: MemoryReflectionStatus::Completed,
        episode_id: existing.as_ref().map(|row| row.id.clone()).or_else(|| new_id.clone()).unwrap_or_default(),
        scope: primary.clone(),
        query_hash: query_hash.clone(),
        synthesis: synthesis_text.clone(),
        citations: citations.clone(),
        uncertainties: uncertainties.clone(),
        suggested_reads: suggested_reads.clone(),
        budget_used: budget_used.clone(),
        degraded: degraded.clone(),
        recall_event_id: None,
        no_change_reason: None,
        created_at: existing.as_ref().map(|row| row.created_at.clone()).unwrap_or_else(|| now.clone()),
    };
    let scope_type = super::scope_kind_text(primary.kind).to_string();
    let scope_id = primary.id.clone();
    if let Some(row) = existing.as_ref() {
        conn.execute(
            "UPDATE reflection_episodes SET status = 'completed', attempts = 1, max_attempts = 1, next_attempt_at = NULL, error_code = NULL, budget_level = ?2, budget_used_json = ?3, degraded_json = ?4, input_hash = ?5, source_refs_json = ?6, citations_json = ?7, uncertainties_json = ?8, suggested_reads_json = ?9, synthesis = ?10, model = NULL, provider = NULL, usage_json = '{}', updated_at = ?11, completed_at = ?11 WHERE id = ?1",
            params![
                row.id,
                budget_text(budget),
                budget_used_json,
                degraded_json,
                query_hash,
                source_refs_json,
                citations_json,
                uncertainties_json,
                suggested_reads_json,
                synthesis_text,
                now
            ],
        )
        .map_err(|err| write_failure(&err))?;
    } else {
        let id = new_id.unwrap_or_default();
        conn.execute(
            "INSERT INTO reflection_episodes(id, scope_type, scope_id, trigger_kind, trigger_ref, mode, query_hash, generator_version, policy_version, status, attempts, max_attempts, budget_level, budget_used_json, degraded_json, input_hash, source_refs_json, citations_json, uncertainties_json, suggested_reads_json, synthesis, model, provider, usage_json, sensitivity, retention_policy, created_at, updated_at, completed_at) VALUES (?1, ?2, ?3, 'explicit', ?4, 'explicit', ?5, ?6, ?7, 'completed', 1, 1, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, NULL, NULL, '{}', 'normal', 'evidence-30d', ?17, ?17, ?17)",
            params![
                id,
                scope_type,
                scope_id,
                trigger_ref,
                query_hash,
                generator,
                REFLECTION_POLICY_VERSION,
                budget_text(budget),
                budget_used_json,
                degraded_json,
                query_hash,
                source_refs_json,
                citations_json,
                uncertainties_json,
                suggested_reads_json,
                synthesis_text,
                now
            ],
        )
        .map_err(|err| write_failure(&err))?;
    }
    Ok(result)
}
