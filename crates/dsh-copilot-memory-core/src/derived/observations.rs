//! Derived observations: validated ingestion over raw evidence only, live statistics and stale repair.
use super::{
    actor_sees_scope, authorized_pairs, evidence_by_ids, invalid, json_text, parse_json, read_failure,
    scope_from_parts, stats_for_evidence, truncate_chars, write_failure, EvidenceLite,
    MAX_EVIDENCE_REFS, MAX_QUOTE_CHARS, MAX_STATEMENT_CHARS,
};
use crate::runtime::{CallRuntime, JobControl};
use crate::safety::{bounded_text, contains_secret_like_text, hash_text};
use dsh_copilot_contracts::core::{CallCtx, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory_derived::{
    MemoryObservation, MemoryObservationGetResult, MemoryObservationIdRequest, MemoryObservationInput,
    MemoryObservationListRequest, MemoryObservationListResult, MemoryObservationQuoteRef,
    MemoryObservationRebuildReport, MemoryObservationRebuildRequest, OBSERVATION_GENERATOR_VERSION,
    OBSERVATION_NOTICE, OBSERVATION_POLICY_VERSION,
};
use rusqlite::{params, Connection, OptionalExtension, Row};

const OBSERVATION_COLUMNS: &str = "id, scope_type, scope_id, task_id, statement, statement_hash, evidence_ids_json, contradiction_evidence_ids_json, quote_refs_json, support_count_distinct, contradiction_count, independent_source_count, first_seen_at, last_seen_at, stale, stale_reason, derived, generator_version, policy_version, sensitivity, retention_policy, created_at, updated_at";

#[derive(Debug, Clone)]
struct ObservationRow {
    id: String,
    scope_type: String,
    scope_id: String,
    task_id: Option<String>,
    statement: String,
    statement_hash: String,
    evidence_ids_json: String,
    contradiction_evidence_ids_json: String,
    quote_refs_json: String,
    support_count_distinct: i64,
    contradiction_count: i64,
    independent_source_count: i64,
    first_seen_at: Option<String>,
    last_seen_at: Option<String>,
    stale: i64,
    stale_reason: Option<String>,
    generator_version: String,
    policy_version: String,
    sensitivity: String,
    retention_policy: String,
    created_at: String,
    updated_at: String,
}

fn row_to_observation(row: &Row<'_>) -> rusqlite::Result<ObservationRow> {
    Ok(ObservationRow {
        id: row.get(0)?,
        scope_type: row.get(1)?,
        scope_id: row.get(2)?,
        task_id: row.get(3)?,
        statement: row.get(4)?,
        statement_hash: row.get(5)?,
        evidence_ids_json: row.get(6)?,
        contradiction_evidence_ids_json: row.get(7)?,
        quote_refs_json: row.get(8)?,
        support_count_distinct: row.get(9)?,
        contradiction_count: row.get(10)?,
        independent_source_count: row.get(11)?,
        first_seen_at: row.get(12)?,
        last_seen_at: row.get(13)?,
        stale: row.get(14)?,
        stale_reason: row.get(15)?,
        generator_version: row.get(17)?,
        policy_version: row.get(18)?,
        sensitivity: row.get(19)?,
        retention_policy: row.get(20)?,
        created_at: row.get(21)?,
        updated_at: row.get(22)?,
    })
}

fn get_row(conn: &Connection, id: &str) -> Result<Option<ObservationRow>, DomainErrorInfo> {
    let sql = format!("SELECT {OBSERVATION_COLUMNS} FROM observations WHERE id = ?1");
    let mut statement = conn.prepare(&sql).map_err(|err| read_failure(&err))?;
    statement
        .query_row([id], row_to_observation)
        .optional()
        .map_err(|err| read_failure(&err))
}

fn by_statement(
    conn: &Connection,
    scope_type: &str,
    scope_id: &str,
    statement_hash: &str,
) -> Result<Option<ObservationRow>, DomainErrorInfo> {
    let sql = format!(
        "SELECT {OBSERVATION_COLUMNS} FROM observations WHERE scope_type = ?1 AND scope_id = ?2 AND statement_hash = ?3"
    );
    let mut statement = conn.prepare(&sql).map_err(|err| read_failure(&err))?;
    statement
        .query_row(params![scope_type, scope_id, statement_hash], row_to_observation)
        .optional()
        .map_err(|err| read_failure(&err))
}

fn record_from_row(row: &ObservationRow) -> MemoryObservation {
    let evidence_ids: Vec<String> = parse_json(Some(&row.evidence_ids_json));
    let contradiction_ids: Vec<String> = parse_json(Some(&row.contradiction_evidence_ids_json));
    let quote_refs: Vec<MemoryObservationQuoteRef> = parse_json(Some(&row.quote_refs_json));
    MemoryObservation {
        id: row.id.clone(),
        scope: scope_from_parts(&row.scope_type, &row.scope_id),
        task_id: row.task_id.clone(),
        statement: row.statement.clone(),
        evidence_ids,
        contradiction_evidence_ids: contradiction_ids,
        quote_refs,
        support_count_distinct: row.support_count_distinct.max(0) as u32,
        contradiction_count: row.contradiction_count.max(0) as u32,
        independent_source_count: row.independent_source_count.max(0) as u32,
        first_seen_at: row.first_seen_at.clone(),
        last_seen_at: row.last_seen_at.clone(),
        stale: row.stale != 0,
        stale_reason: row.stale_reason.clone(),
        derived: true,
        generator_version: row.generator_version.clone(),
        policy_version: row.policy_version.clone(),
        sensitivity: row.sensitivity.clone(),
        retention_policy: row.retention_policy.clone(),
        created_at: row.created_at.clone(),
        updated_at: row.updated_at.clone(),
    }
}

/// Recompute display statistics from the raw evidence rows that still exist. Derived values never
/// become evidence, credit or promotion input: a missing support row makes the observation stale.
fn live_observation(conn: &Connection, row: &ObservationRow) -> Result<MemoryObservation, DomainErrorInfo> {
    let mut record = record_from_row(row);
    let mut all_ids: Vec<String> = record.evidence_ids.clone();
    all_ids.extend(record.contradiction_evidence_ids.clone());
    let rows = evidence_by_ids(conn, &all_ids)?;
    let missing = record.evidence_ids.is_empty()
        || record.evidence_ids.iter().any(|id| !rows.contains_key(id));
    let (stats, first, last) = stats_for_evidence(&record.evidence_ids, &record.contradiction_evidence_ids, &rows);
    record.support_count_distinct = stats.support_count_distinct;
    record.contradiction_count = stats.contradiction_count;
    record.independent_source_count = stats.independent_source_count;
    record.first_seen_at = first;
    record.last_seen_at = last;
    if missing {
        record.stale = true;
        if record.stale_reason.is_none() {
            record.stale_reason = Some("evidence_missing".to_string());
        }
    }
    Ok(record)
}

pub(crate) fn execute_list_observations(
    conn: &Connection,
    input: MemoryObservationListRequest,
    ctx: &CallCtx,
    runtime: &CallRuntime,
    control: &JobControl,
) -> Result<MemoryObservationListResult, DomainErrorInfo> {
    control.checkpoint()?;
    let _ = runtime.clock_now()?;
    let pairs = authorized_pairs(conn, input.scope.as_ref(), &ctx.actor)?;
    let include_stale = input.include_stale.unwrap_or(true);
    let limit = input.limit.unwrap_or(100).clamp(1, 500) as usize;
    if pairs.is_empty() {
        return Ok(empty_list());
    }
    let (where_sql, params_vec) = scope_where("scope_type", "scope_id", &pairs);
    let sql = format!(
        "SELECT {OBSERVATION_COLUMNS} FROM observations WHERE {where_sql} ORDER BY updated_at DESC, rowid DESC LIMIT 1000"
    );
    let mut statement = conn.prepare(&sql).map_err(|err| read_failure(&err))?;
    let params: Vec<&dyn rusqlite::ToSql> = params_vec.iter().map(|value| value as &dyn rusqlite::ToSql).collect();
    let rows = statement
        .query_map(params.as_slice(), row_to_observation)
        .map_err(|err| read_failure(&err))?;
    let mut observations: Vec<MemoryObservation> = Vec::new();
    for row in rows {
        control.checkpoint()?;
        let row = row.map_err(|err| read_failure(&err))?;
        let live = live_observation(conn, &row)?;
        if !include_stale && live.stale {
            continue;
        }
        observations.push(live);
        if observations.len() >= limit {
            break;
        }
    }
    let total = observations.len() as u32;
    Ok(MemoryObservationListResult {
        notice: OBSERVATION_NOTICE.to_string(),
        derived: true,
        active: false,
        evidence: false,
        total,
        observations,
        recall_event_id: None,
    })
}

fn empty_list() -> MemoryObservationListResult {
    MemoryObservationListResult {
        notice: OBSERVATION_NOTICE.to_string(),
        derived: true,
        active: false,
        evidence: false,
        total: 0,
        observations: Vec::new(),
        recall_event_id: None,
    }
}

pub(crate) fn scope_where(kind_col: &str, id_col: &str, pairs: &[(String, String)]) -> (String, Vec<String>) {
    let mut clauses: Vec<String> = Vec::new();
    let mut params: Vec<String> = Vec::new();
    for (kind, id) in pairs {
        clauses.push(format!("({kind_col} = ? AND {id_col} = ?)"));
        params.push(kind.clone());
        params.push(id.clone());
    }
    (format!("({})", clauses.join(" OR ")), params)
}

pub(crate) fn execute_get_observation(
    conn: &Connection,
    input: MemoryObservationIdRequest,
    ctx: &CallCtx,
    control: &JobControl,
) -> Result<MemoryObservationGetResult, DomainErrorInfo> {
    control.checkpoint()?;
    let id = input.id.trim();
    if id.is_empty() || id.chars().count() > 200 {
        return Err(invalid("id must be a non-empty bounded string"));
    }
    let not_found = |found: bool, observation: Option<MemoryObservation>| MemoryObservationGetResult {
        notice: OBSERVATION_NOTICE.to_string(),
        derived: true,
        active: false,
        evidence: false,
        found,
        observation,
        recall_event_id: None,
    };
    let Some(row) = get_row(conn, id)? else {
        return Ok(not_found(false, None));
    };
    let record = record_from_row(&row);
    if !actor_sees_scope(conn, &ctx.actor, &record.scope) {
        return Ok(not_found(false, None));
    }
    let live = live_observation(conn, &row)?;
    Ok(not_found(true, Some(live)))
}

fn unique_ids(raw: &[String], label: &str) -> Result<Vec<String>, DomainErrorInfo> {
    let mut out: Vec<String> = Vec::new();
    for value in raw {
        let trimmed = value.trim();
        if trimmed.is_empty() || trimmed.chars().count() > 256 {
            return Err(invalid(&format!("{label} must be bounded non-empty strings")));
        }
        if !out.iter().any(|existing| existing == trimmed) {
            out.push(trimmed.to_string());
        }
        if out.len() > MAX_EVIDENCE_REFS {
            return Err(invalid(&format!("{label} must contain at most 64 ids")));
        }
    }
    Ok(out)
}

fn merge_unique(left: &[String], right: &[String]) -> Vec<String> {
    let mut out = left.to_vec();
    for value in right {
        if !out.contains(value) {
            out.push(value.clone());
        }
    }
    out
}

fn merge_quotes(left: &[MemoryObservationQuoteRef], right: &[MemoryObservationQuoteRef]) -> Vec<MemoryObservationQuoteRef> {
    let mut out = left.to_vec();
    for entry in right {
        if !out.iter().any(|existing| existing.evidence_id == entry.evidence_id && existing.quote == entry.quote) {
            out.push(entry.clone());
        }
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn write_observation(
    conn: &Connection,
    statement: &str,
    evidence_ids: &[String],
    contradiction_ids: &[String],
    quote_refs: &[MemoryObservationQuoteRef],
    scope: &ScopeRef,
    task_id: Option<String>,
    now: &str,
    allocate_id: &mut dyn FnMut() -> Result<String, DomainErrorInfo>,
) -> Result<MemoryObservation, DomainErrorInfo> {
    let statement = statement.trim();
    if statement.is_empty() || statement.chars().count() > MAX_STATEMENT_CHARS {
        return Err(invalid("observation statement must be a non-empty bounded string"));
    }
    if evidence_ids.is_empty() || evidence_ids.len() > MAX_EVIDENCE_REFS {
        return Err(invalid("observation requires 1..64 raw evidence ids"));
    }
    let statement_hash = hash_text(statement);
    let scope_type = super::scope_kind_text(scope.kind).to_string();
    let scope_id = scope.id.clone();
    let existing = by_statement(conn, &scope_type, &scope_id, &statement_hash)?;
    if let Some(previous) = existing {
        let previous_record = record_from_row(&previous);
        let merged_evidence = merge_unique(&previous_record.evidence_ids, evidence_ids);
        let merged_contradictions = merge_unique(&previous_record.contradiction_evidence_ids, contradiction_ids);
        let merged_quotes = merge_quotes(&previous_record.quote_refs, quote_refs);
        let mut lookup_ids = merged_evidence.clone();
        lookup_ids.extend(merged_contradictions.clone());
        let rows = evidence_by_ids(conn, &lookup_ids)?;
        let (stats, first, last) = stats_for_evidence(&merged_evidence, &merged_contradictions, &rows);
        let merged_task = task_id.or(previous.task_id.clone());
        conn.execute(
            "UPDATE observations SET statement = ?1, evidence_ids_json = ?2, contradiction_evidence_ids_json = ?3, quote_refs_json = ?4, support_count_distinct = ?5, contradiction_count = ?6, independent_source_count = ?7, first_seen_at = ?8, last_seen_at = ?9, stale = 0, stale_reason = NULL, updated_at = ?10, task_id = ?11 WHERE id = ?12",
            params![
                statement,
                json_text(&merged_evidence),
                json_text(&merged_contradictions),
                json_text(&merged_quotes),
                stats.support_count_distinct as i64,
                stats.contradiction_count as i64,
                stats.independent_source_count as i64,
                first,
                last,
                now,
                merged_task,
                previous.id
            ],
        )
        .map_err(|err| write_failure(&err))?;
        let updated = get_row(conn, &previous.id)?.ok_or_else(|| invalid("observation write did not persist"))?;
        return live_observation(conn, &updated);
    }
    let id = allocate_id()?;
    let mut lookup_ids = evidence_ids.to_vec();
    lookup_ids.extend(contradiction_ids.to_vec());
    let rows = evidence_by_ids(conn, &lookup_ids)?;
    let (stats, first, last) = stats_for_evidence(evidence_ids, contradiction_ids, &rows);
    conn.execute(
        "INSERT INTO observations(id, scope_type, scope_id, task_id, statement, statement_hash, evidence_ids_json, contradiction_evidence_ids_json, quote_refs_json, support_count_distinct, contradiction_count, independent_source_count, first_seen_at, last_seen_at, stale, stale_reason, derived, generator_version, policy_version, sensitivity, retention_policy, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 0, NULL, 1, ?15, ?16, 'normal', 'evidence-30d', ?17, ?17)",
        params![
            id,
            scope_type,
            scope_id,
            task_id,
            statement,
            statement_hash,
            json_text(&evidence_ids.to_vec()),
            json_text(&contradiction_ids.to_vec()),
            json_text(&quote_refs.to_vec()),
            stats.support_count_distinct as i64,
            stats.contradiction_count as i64,
            stats.independent_source_count as i64,
            first,
            last,
            OBSERVATION_GENERATOR_VERSION,
            OBSERVATION_POLICY_VERSION,
            now
        ],
    )
    .map_err(|err| write_failure(&err))?;
    let inserted = get_row(conn, &id)?.ok_or_else(|| invalid("observation write did not persist"))?;
    live_observation(conn, &inserted)
}

pub(crate) fn execute_record_observation(
    conn: &mut Connection,
    input: MemoryObservationInput,
    ctx: &CallCtx,
    runtime: &CallRuntime,
    control: &JobControl,
) -> Result<MemoryObservation, DomainErrorInfo> {
    control.checkpoint()?;
    let now = crate::timeutil::format_iso(runtime.clock_now()?);
    let statement = input.statement.trim();
    if statement.is_empty() || statement.chars().count() > MAX_STATEMENT_CHARS {
        return Err(invalid("observation statement must be a non-empty bounded string"));
    }
    let evidence_ids = unique_ids(&input.evidence_ids, "observation evidence ids")?;
    if evidence_ids.is_empty() {
        return Err(invalid("observation requires 1..64 raw evidence ids"));
    }
    let mut rows = evidence_by_ids(conn, &evidence_ids)?;
    if evidence_ids.iter().any(|id| !rows.contains_key(id)) {
        return Err(invalid("observation evidence must reference existing raw evidence only (derived views are not evidence)"));
    }
    let raw_contradictions: Vec<String> = input.contradiction_evidence_ids.unwrap_or_default();
    let mut contradiction_ids: Vec<String> = Vec::new();
    for value in &raw_contradictions {
        let trimmed = value.trim();
        if trimmed.is_empty() || trimmed.chars().count() > 256 {
            continue;
        }
        if !contradiction_ids.iter().any(|existing| existing == trimmed) {
            contradiction_ids.push(trimmed.to_string());
        }
        if contradiction_ids.len() >= MAX_EVIDENCE_REFS {
            break;
        }
    }
    let extra_rows = evidence_by_ids(conn, &contradiction_ids)?;
    for id in &contradiction_ids {
        if !rows.contains_key(id) {
            match extra_rows.get(id) {
                Some(row) => { rows.insert(id.clone(), row.clone()); }
                None => return Err(invalid("contradiction evidence must reference existing raw evidence")),
            }
        }
    }
    let scope: ScopeRef = match input.scope {
        Some(requested) => {
            let validated = cropped_scope(conn, requested, ctx)?;
            validated
        }
        None => {
            let first = &evidence_ids[0];
            let row = rows.get(first).ok_or_else(|| invalid("observation evidence must reference existing raw evidence only (derived views are not evidence)"))?;
            let scope = scope_from_parts(&row.scope_type, &row.scope_id);
            if !actor_sees_scope(conn, &ctx.actor, &scope) {
                return Err(crate::error::error(
                    DomainErrorCode::MemoryScopeUnavailable,
                    "observation evidence is outside the visible scope",
                ));
            }
            scope
        }
    };
    let quote_inputs = input.quote_refs.unwrap_or_default();
    if quote_inputs.len() > MAX_EVIDENCE_REFS {
        return Err(invalid("too many quoteRefs"));
    }
    let mut quote_refs: Vec<MemoryObservationQuoteRef> = Vec::new();
    for quote in quote_inputs {
        let evidence_id = quote.evidence_id.trim();
        if evidence_id.is_empty() || !evidence_ids.iter().any(|id| id == evidence_id) {
            return Err(invalid("quote ref evidenceId must be one of the observation evidence ids"));
        }
        if quote.quote.trim().is_empty() || quote.quote.chars().count() > MAX_QUOTE_CHARS {
            return Err(invalid("quote must be a non-empty bounded string"));
        }
        let evidence: &EvidenceLite = rows
            .get(evidence_id)
            .ok_or_else(|| invalid("quote ref evidenceId must be one of the observation evidence ids"))?;
        if !evidence.excerpt.contains(&quote.quote) {
            return Err(invalid("quote must be an exact substring of the raw evidence excerpt"));
        }
        let locator = quote
            .locator
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| bounded_text(value, 300));
        if quote_refs.iter().any(|existing| existing.evidence_id == evidence_id && existing.quote == quote.quote) {
            continue;
        }
        quote_refs.push(MemoryObservationQuoteRef {
            evidence_id: evidence_id.to_string(),
            quote: quote.quote,
            locator,
        });
    }
    let mut ids = runtime.clone().ids();
    let mut allocate = || ids.next();
    let task_id = input.task_id.and_then(|value| {
        let trimmed = value.trim();
        (!trimmed.is_empty()).then(|| truncate_chars(trimmed, 200))
    });
    write_observation(
        conn,
        statement,
        &evidence_ids,
        &contradiction_ids,
        &quote_refs,
        &scope,
        task_id,
        &now,
        &mut allocate,
    )
}

/// Mutation scopes require authorization and reject credential-shaped scope identities.
fn cropped_scope(conn: &Connection, scope: ScopeRef, ctx: &CallCtx) -> Result<ScopeRef, DomainErrorInfo> {
    let scope = crate::scopes::resolve_mutations_scope(conn, &scope, &ctx.actor)?;
    Ok(scope)
}

pub(crate) fn execute_rebuild_observations(
    conn: &mut Connection,
    input: MemoryObservationRebuildRequest,
    ctx: &CallCtx,
    runtime: &CallRuntime,
    control: &JobControl,
) -> Result<MemoryObservationRebuildReport, DomainErrorInfo> {
    control.checkpoint()?;
    let pairs = authorized_pairs(conn, input.scope.as_ref(), &ctx.actor)?;
    let derive = input.derive.unwrap_or(false);
    let rebuild_now = crate::timeutil::format_iso(runtime.clock_now()?);
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|err| write_failure(&err))?;
    let mut scanned = 0u32;
    let mut updated = 0u32;
    let mut unchanged = 0u32;
    let mut stale = 0u32;
    let mut derived = 0u32;
    if !pairs.is_empty() {
        let (where_sql, params_vec) = scope_where("scope_type", "scope_id", &pairs);
        let sql = format!(
            "SELECT {OBSERVATION_COLUMNS} FROM observations WHERE {where_sql} ORDER BY updated_at DESC, rowid DESC LIMIT 2000"
        );
        let rows: Vec<ObservationRow> = {
            let mut statement = tx.prepare(&sql).map_err(|err| read_failure(&err))?;
            let params: Vec<&dyn rusqlite::ToSql> = params_vec.iter().map(|value| value as &dyn rusqlite::ToSql).collect();
            let mapped = statement
                .query_map(params.as_slice(), row_to_observation)
                .map_err(|err| read_failure(&err))?;
            let mut out = Vec::new();
            for row in mapped {
                out.push(row.map_err(|err| read_failure(&err))?);
            }
            out
        };
        for row in &rows {
            control.checkpoint()?;
            scanned += 1;
            let previous = record_from_row(row);
            let mut lookup_ids = previous.evidence_ids.clone();
            lookup_ids.extend(previous.contradiction_evidence_ids.clone());
            let evidence = evidence_by_ids(&tx, &lookup_ids)?;
            let (stats, first, last) = stats_for_evidence(&previous.evidence_ids, &previous.contradiction_evidence_ids, &evidence);
            let missing = previous.evidence_ids.iter().any(|id| !evidence.contains_key(id));
            let next_stale = missing || previous.evidence_ids.is_empty();
            let next_reason = if next_stale {
                Some(if missing { "evidence_missing" } else { "no_evidence" }.to_string())
            } else {
                None
            };
            let changed = stats.support_count_distinct != previous.support_count_distinct
                || stats.contradiction_count != previous.contradiction_count
                || stats.independent_source_count != previous.independent_source_count
                || first != previous.first_seen_at
                || last != previous.last_seen_at
                || next_stale != previous.stale
                || next_reason != previous.stale_reason;
            if changed {
                tx.execute(
                    "UPDATE observations SET support_count_distinct = ?1, contradiction_count = ?2, independent_source_count = ?3, first_seen_at = ?4, last_seen_at = ?5, stale = ?6, stale_reason = ?7 WHERE id = ?8",
                    params![
                        stats.support_count_distinct as i64,
                        stats.contradiction_count as i64,
                        stats.independent_source_count as i64,
                        first,
                        last,
                        if next_stale { 1 } else { 0 },
                        next_reason,
                        row.id
                    ],
                )
                .map_err(|err| write_failure(&err))?;
                updated += 1;
            } else {
                unchanged += 1;
            }
            if next_stale {
                stale += 1;
            }
        }
        if derive {
            for (scope_type, scope_id) in &pairs {
                control.checkpoint()?;
                let now = rebuild_now.clone();
                let groups: Vec<String> = {
                    let mut statement = tx
                        .prepare("SELECT content_hash FROM evidence WHERE scope_type = ?1 AND scope_id = ?2 AND retention_status = 'active' AND length(excerpt) > 0 GROUP BY content_hash HAVING COUNT(*) >= 2 LIMIT 32")
                        .map_err(|err| read_failure(&err))?;
                    let mapped = statement
                        .query_map(params![scope_type, scope_id], |row| row.get::<_, String>(0))
                        .map_err(|err| read_failure(&err))?;
                    let mut out = Vec::new();
                    for value in mapped {
                        out.push(value.map_err(|err| read_failure(&err))?);
                    }
                    out
                };
                for content_hash in groups {
                    control.checkpoint()?;
                    let excerpts: Vec<(String, String)> = {
                        let mut statement = tx
                            .prepare("SELECT id, excerpt FROM evidence WHERE scope_type = ?1 AND scope_id = ?2 AND content_hash = ?3 AND retention_status = 'active' ORDER BY id ASC LIMIT 64")
                            .map_err(|err| read_failure(&err))?;
                        let mapped = statement
                            .query_map(params![scope_type, scope_id, content_hash], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
                            .map_err(|err| read_failure(&err))?;
                        let mut out = Vec::new();
                        for value in mapped {
                            out.push(value.map_err(|err| read_failure(&err))?);
                        }
                        out
                    };
                    if excerpts.len() < 2 {
                        continue;
                    }
                    let statement_text = bounded_text(&excerpts[0].1, MAX_STATEMENT_CHARS);
                    if statement_text.is_empty() || contains_secret_like_text(&statement_text) {
                        continue;
                    }
                    let quote = bounded_text(&statement_text, MAX_QUOTE_CHARS);
                    let evidence_ids: Vec<String> = excerpts.iter().map(|(id, _)| id.clone()).collect();
                    let quotes: Vec<MemoryObservationQuoteRef> = evidence_ids
                        .iter()
                        .map(|id| MemoryObservationQuoteRef { evidence_id: id.clone(), quote: quote.clone(), locator: None })
                        .collect();
                    let scope = scope_from_parts(scope_type, scope_id);
                    let statement_hash = hash_text(&statement_text);
                    let derived_id = format!(
                        "obs_{}",
                        &hash_text(&format!("{}:{}:{}", scope_type, scope_id, statement_hash))[..24]
                    );
                    let mut allocate = || Ok(derived_id.clone());
                    write_observation(
                        &tx,
                        &statement_text,
                        &evidence_ids,
                        &[],
                        &quotes,
                        &scope,
                        None,
                        &now,
                        &mut allocate,
                    )?;
                    derived += 1;
                }
            }
        }
    }
    control.checkpoint()?;
    tx.commit().map_err(|err| write_failure(&err))?;
    Ok(MemoryObservationRebuildReport { scanned, updated, unchanged, stale, derived })
}
