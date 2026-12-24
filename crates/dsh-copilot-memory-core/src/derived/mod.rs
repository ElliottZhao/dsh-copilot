//! Derived memory domain: first-class reflection episodes, observations and mental-model pages.
//!
//! All SQL, scope checks and derived-value computation live here. The model-facing tools and the
//! napi adapter only translate arguments and render the versioned DTOs from the contracts crate.
pub mod observations;
pub mod pages;
pub mod reflection;

use crate::error::{self, error};
use crate::runtime::{CallRuntime, JobControl};
use crate::scopes;
use dsh_copilot_contracts::core::{Actor, CallCtx, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory_derived::{
    MemoryDerivedRequest, MemoryDerivedResult,
};
use regex::Regex;
use rusqlite::Connection;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

pub(crate) const MAX_STATEMENT_CHARS: usize = 2_000;
pub(crate) const MAX_QUOTE_CHARS: usize = 600;
pub(crate) const MAX_EVIDENCE_REFS: usize = 64;
pub(crate) const MAX_PAGE_NAME_CHARS: usize = 200;
pub(crate) const MAX_PAGE_QUESTION_CHARS: usize = 500;
pub(crate) const MAX_PAGE_FOLDER_CHARS: usize = 120;
pub(crate) const MAX_PAGE_CONTENT_CHARS: usize = 4_000;
pub(crate) const PAGE_STALE_AFTER_MS: i64 = 604_800_000;

pub(crate) fn invalid(message: &str) -> DomainErrorInfo {
    error::invalid(message)
}

pub(crate) fn parse_json<T: serde::de::DeserializeOwned + Default>(value: Option<&str>) -> T {
    match value {
        Some(text) if !text.is_empty() => serde_json::from_str(text).unwrap_or_default(),
        _ => T::default(),
    }
}

pub(crate) fn json_text<T: serde::Serialize>(value: &T) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "null".to_string())
}

pub(crate) fn read_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(
        err,
        DomainErrorCode::MemoryLedgerUnavailable,
        "memory ledger is unavailable",
    )
}

pub(crate) fn write_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(
        err,
        DomainErrorCode::MemoryLedgerWriteFailed,
        "memory ledger write failed",
    )
}

pub(crate) fn scope_kind_text(kind: ScopeKind) -> &'static str {
    scopes::scope_kind_str(kind)
}

pub(crate) fn scope_from_parts(kind: &str, id: &str) -> ScopeRef {
    ScopeRef { kind: scopes::parse_scope_kind(kind), id: id.to_string() }
}

pub(crate) fn scope_label(scope: &ScopeRef) -> String {
    format!("{}:{}", scope_kind_text(scope.kind), scope.id)
}

pub(crate) fn pair_label(kind: &str, id: &str) -> String {
    format!("{kind}:{id}")
}

/// Resolve the requested scope (or every actor scope) exactly like recall: narrowing never widens.
pub(crate) fn authorized_pairs(
    conn: &Connection,
    requested: Option<&ScopeRef>,
    actor: &Actor,
) -> Result<Vec<(String, String)>, DomainErrorInfo> {
    let scopes = requested.map(|scope| vec![scope.clone()]);
    scopes::resolve_recall_scopes(conn, scopes.as_deref(), actor)
}

pub(crate) fn actor_sees_scope(conn: &Connection, actor: &Actor, scope: &ScopeRef) -> bool {
    scopes::actor_can_read(conn, actor, scope)
}

pub(crate) fn primary_scope(pairs: &[(String, String)]) -> Result<ScopeRef, DomainErrorInfo> {
    for wanted in ["task", "session", "project", "user"] {
        if let Some((kind, id)) = pairs.iter().find(|(kind, _)| kind == wanted) {
            return Ok(scope_from_parts(kind, id));
        }
    }
    match pairs.first() {
        Some((kind, id)) => Ok(scope_from_parts(kind, id)),
        None => Err(error(
            DomainErrorCode::MemoryScopeUnavailable,
            "no memory scope is visible to this caller",
        )),
    }
}

pub(crate) fn like_tokens(query: &str) -> Vec<String> {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    let pattern = PATTERN.get_or_init(|| Regex::new(r"[a-z0-9_\u4e00-\u9fff]{2,}").expect("valid query token regex"));
    let lowered = query.to_lowercase();
    let mut out: Vec<String> = Vec::new();
    for matched in pattern.find_iter(&lowered) {
        let token = matched.as_str().to_string();
        if !out.contains(&token) {
            out.push(token);
        }
        if out.len() >= 16 {
            break;
        }
    }
    out
}

#[derive(Debug, Clone)]
pub(crate) struct EvidenceLite {
    pub id: String,
    pub scope_type: String,
    pub scope_id: String,
    pub excerpt: String,
    pub source_kind: String,
    pub source_session_id: Option<String>,
    pub source_message_id: Option<String>,
    pub source_ref: String,
    pub content_hash: String,
    pub recorded_at: String,
    pub occurred_at: Option<String>,
    pub retention_status: String,
    pub envelope_source_id: Option<String>,
    pub envelope_source_locator: Option<String>,
}

pub(crate) fn evidence_by_ids(
    conn: &Connection,
    ids: &[String],
) -> Result<HashMap<String, EvidenceLite>, DomainErrorInfo> {
    let mut unique: Vec<String> = Vec::new();
    for id in ids {
        if !id.is_empty() && !unique.contains(id) {
            unique.push(id.clone());
        }
    }
    let mut out: HashMap<String, EvidenceLite> = HashMap::new();
    for chunk in unique.chunks(64) {
        let placeholders = vec!["?"; chunk.len()].join(", ");
        let sql = format!(
            "SELECT e.id, e.scope_type, e.scope_id, e.excerpt, e.source_kind, e.source_session_id, e.source_message_id, e.source_ref, e.content_hash, e.recorded_at, e.occurred_at, e.retention_status, m.source_id, m.source_locator FROM evidence e LEFT JOIN memory_envelope_blocks b ON b.evidence_id = e.id LEFT JOIN memory_envelopes m ON m.id = b.envelope_id WHERE e.id IN ({placeholders})"
        );
        let mut statement = conn.prepare(&sql).map_err(|err| read_failure(&err))?;
        let params: Vec<&dyn rusqlite::ToSql> = chunk.iter().map(|id| id as &dyn rusqlite::ToSql).collect();
        let rows = statement
            .query_map(params.as_slice(), |row| {
                Ok(EvidenceLite {
                    id: row.get(0)?,
                    scope_type: row.get(1)?,
                    scope_id: row.get(2)?,
                    excerpt: row.get(3)?,
                    source_kind: row.get(4)?,
                    source_session_id: row.get(5)?,
                    source_message_id: row.get(6)?,
                    source_ref: row.get(7)?,
                    content_hash: row.get(8)?,
                    recorded_at: row.get(9)?,
                    occurred_at: row.get(10)?,
                    retention_status: row.get(11)?,
                    envelope_source_id: row.get(12)?,
                    envelope_source_locator: row.get(13)?,
                })
            })
            .map_err(|err| read_failure(&err))?;
        for row in rows {
            let entry = row.map_err(|err| read_failure(&err))?;
            out.insert(entry.id.clone(), entry);
        }
    }
    Ok(out)
}

fn evidence_source_key(row: &EvidenceLite) -> String {
    format!(
        "{}|{}|{}|{}|{}|{}|{}",
        row.source_kind,
        row.source_session_id.as_deref().unwrap_or(""),
        row.source_message_id.as_deref().unwrap_or(""),
        row.source_ref,
        row.content_hash,
        row.envelope_source_id.as_deref().unwrap_or(""),
        row.envelope_source_locator.as_deref().unwrap_or("")
    )
}

fn min_max_seen(rows: &[&EvidenceLite]) -> (Option<String>, Option<String>) {
    let mut seen: Vec<String> = Vec::new();
    for row in rows {
        if let Some(value) = row.occurred_at.as_ref().filter(|value| !value.is_empty()) {
            seen.push(value.clone());
        } else if !row.recorded_at.is_empty() {
            seen.push(row.recorded_at.clone());
        }
    }
    if seen.is_empty() {
        let recorded: Vec<String> = rows
            .iter()
            .map(|row| row.recorded_at.clone())
            .filter(|value| !value.is_empty())
            .collect();
        if recorded.is_empty() {
            return (None, None);
        }
        let mut sorted = recorded;
        sorted.sort();
        return (sorted.first().cloned(), sorted.last().cloned());
    }
    seen.sort();
    (seen.first().cloned(), seen.last().cloned())
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct ObservationStats {
    pub support_count_distinct: u32,
    pub contradiction_count: u32,
    pub independent_source_count: u32,
}

pub(crate) fn stats_for_evidence(
    evidence_ids: &[String],
    contradiction_ids: &[String],
    rows: &HashMap<String, EvidenceLite>,
) -> (ObservationStats, Option<String>, Option<String>) {
    let mut distinct: Vec<&EvidenceLite> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for id in evidence_ids {
        if let Some(row) = rows.get(id) {
            if seen.insert(row.id.clone()) {
                distinct.push(row);
            }
        }
    }
    let mut independent: HashSet<String> = HashSet::new();
    for row in &distinct {
        independent.insert(evidence_source_key(row));
    }
    let mut contradictions: HashSet<String> = HashSet::new();
    for id in contradiction_ids {
        if rows.contains_key(id) {
            contradictions.insert(id.clone());
        }
    }
    let (first, last) = min_max_seen(&distinct);
    (
        ObservationStats {
            support_count_distinct: distinct.len() as u32,
            contradiction_count: contradictions.len() as u32,
            independent_source_count: independent.len() as u32,
        },
        first,
        last,
    )
}

pub(crate) fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    if max_chars == 0 {
        return String::new();
    }
    let mut out: String = text.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Reader-pool entrypoint. Only the three read-only derived requests may reach it.
pub fn execute_derived_read(
    conn: &Connection,
    request: MemoryDerivedRequest,
    ctx: &CallCtx,
    runtime: &CallRuntime,
    control: &JobControl,
) -> Result<MemoryDerivedResult, DomainErrorInfo> {
    control.checkpoint()?;
    let outcome = match request {
        MemoryDerivedRequest::ListObservations { input } => {
            observations::execute_list_observations(conn, input, ctx, runtime, control)
                .map(|result| MemoryDerivedResult::Observations { result })?
        }
        MemoryDerivedRequest::GetObservation { input } => {
            observations::execute_get_observation(conn, input, ctx, control)
                .map(|result| MemoryDerivedResult::Observation { result })?
        }
        MemoryDerivedRequest::QueryPages { input } => {
            pages::execute_query_pages(conn, input, ctx, runtime, control)
                .map(|result| MemoryDerivedResult::Pages { result })?
        }
        other => {
            return Err(error(
                DomainErrorCode::Internal,
                &format!("derived write request {} reached the read pool", other.action_name()),
            ));
        }
    };
    Ok(outcome)
}

/// Writer entrypoint: reflection episodes, observation writes/rebuilds and page writes.
pub fn execute_derived(
    conn: &mut Connection,
    request: MemoryDerivedRequest,
    ctx: &CallCtx,
    runtime: &CallRuntime,
    control: &JobControl,
) -> Result<MemoryDerivedResult, DomainErrorInfo> {
    control.checkpoint()?;
    let outcome = match request {
        MemoryDerivedRequest::Reflect { input } => {
            reflection::execute_reflect(conn, input, ctx, runtime, control)
                .map(|result| MemoryDerivedResult::Reflect { result })?
        }
        MemoryDerivedRequest::RecordObservation { input } => {
            observations::execute_record_observation(conn, input, ctx, runtime, control)
                .map(|observation| MemoryDerivedResult::ObservationRecorded { observation })?
        }
        MemoryDerivedRequest::RebuildObservations { input } => {
            observations::execute_rebuild_observations(conn, input, ctx, runtime, control)
                .map(|report| MemoryDerivedResult::ObservationsRebuilt { report })?
        }
        MemoryDerivedRequest::CreatePage { input } => {
            pages::execute_create_page(conn, input, ctx, runtime, control)
                .map(|page| MemoryDerivedResult::Page { page })?
        }
        MemoryDerivedRequest::EditPage { input } => {
            pages::execute_edit_page(conn, input, ctx, runtime, control)
                .map(|page| MemoryDerivedResult::Page { page })?
        }
        other => {
            return Err(error(
                DomainErrorCode::Internal,
                &format!("derived read request {} reached the writer", other.action_name()),
            ));
        }
    };
    Ok(outcome)
}
