//! Mental-model pages: validated versioned edits, citation checks, live staleness and Markdown export.
use super::{
    actor_sees_scope, authorized_pairs, invalid, json_text, like_tokens, parse_json, read_failure,
    scope_from_parts, scope_label, truncate_chars, write_failure, MAX_PAGE_CONTENT_CHARS,
    MAX_PAGE_FOLDER_CHARS, MAX_PAGE_NAME_CHARS, MAX_PAGE_QUESTION_CHARS, PAGE_STALE_AFTER_MS,
};
use crate::runtime::{CallRuntime, JobControl};
use crate::timeutil;
use crate::safety::bounded_text;
use dsh_copilot_contracts::core::{CallCtx, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory_derived::{
    MemoryPage, MemoryPageCitation, MemoryPageCreateInput, MemoryPageEditRequest, MemoryPageQueryRequest,
    MemoryPageQueryResult, MemoryPageRevision, PAGE_GENERATOR_VERSION, PAGE_NOTICE, PAGE_POLICY_VERSION,
};
use rusqlite::{params, Connection, OptionalExtension, Row};

const PAGE_COLUMNS: &str = "id, scope_type, scope_id, name, question, folder, content, citations_json, version, as_of, stale, stale_reason, refreshed_at, generated_by, user_edited, derived, generator_version, policy_version, sensitivity, retention_policy, created_at, updated_at";
const MARKDOWN_HEAD: &str = "# Memory pages (derived mental models)\n\n> Derived views only; not active facts. 这是派生视图，不是事实权威。";

#[derive(Debug, Clone)]
struct PageRow {
    id: String,
    scope_type: String,
    scope_id: String,
    name: String,
    question: Option<String>,
    folder: Option<String>,
    content: String,
    citations_json: String,
    version: i64,
    as_of: Option<String>,
    stale: i64,
    stale_reason: Option<String>,
    refreshed_at: Option<String>,
    generated_by: String,
    user_edited: i64,
    generator_version: String,
    policy_version: String,
    sensitivity: String,
    retention_policy: String,
    created_at: String,
    updated_at: String,
}

fn row_to_page(row: &Row<'_>) -> rusqlite::Result<PageRow> {
    Ok(PageRow {
        id: row.get(0)?,
        scope_type: row.get(1)?,
        scope_id: row.get(2)?,
        name: row.get(3)?,
        question: row.get(4)?,
        folder: row.get(5)?,
        content: row.get(6)?,
        citations_json: row.get(7)?,
        version: row.get(8)?,
        as_of: row.get(9)?,
        stale: row.get(10)?,
        stale_reason: row.get(11)?,
        refreshed_at: row.get(12)?,
        generated_by: row.get(13)?,
        user_edited: row.get(14)?,
        generator_version: row.get(16)?,
        policy_version: row.get(17)?,
        sensitivity: row.get(18)?,
        retention_policy: row.get(19)?,
        created_at: row.get(20)?,
        updated_at: row.get(21)?,
    })
}

fn get_page_row(conn: &Connection, id: &str) -> Result<Option<PageRow>, DomainErrorInfo> {
    let sql = format!("SELECT {PAGE_COLUMNS} FROM pages WHERE id = ?1");
    let mut statement = conn.prepare(&sql).map_err(|err| read_failure(&err))?;
    statement
        .query_row([id], row_to_page)
        .optional()
        .map_err(|err| read_failure(&err))
}

fn page_row_by_name(
    conn: &Connection,
    scope_type: &str,
    scope_id: &str,
    name: &str,
) -> Result<Option<PageRow>, DomainErrorInfo> {
    let sql = format!("SELECT {PAGE_COLUMNS} FROM pages WHERE scope_type = ?1 AND scope_id = ?2 AND name = ?3");
    let mut statement = conn.prepare(&sql).map_err(|err| read_failure(&err))?;
    statement
        .query_row(params![scope_type, scope_id, name], row_to_page)
        .optional()
        .map_err(|err| read_failure(&err))
}

fn revisions_for(conn: &Connection, page_id: &str) -> Result<Vec<MemoryPageRevision>, DomainErrorInfo> {
    let mut statement = conn
        .prepare("SELECT revision, content, citations_json, source, edited_by, note, created_at FROM page_revisions WHERE page_id = ?1 ORDER BY revision ASC")
        .map_err(|err| read_failure(&err))?;
    let mapped = statement
        .query_map([page_id], |row| {
            let citations_json: String = row.get(2)?;
            let source: String = row.get(3)?;
            let edited_by: Option<String> = row.get(4)?;
            Ok(MemoryPageRevision {
                revision: row.get::<_, i64>(0)?.max(0) as u32,
                content: row.get(1)?,
                citations: parse_json(Some(&citations_json)),
                source: if source == "user" { "user".to_string() } else { "generated".to_string() },
                edited_by: edited_by.unwrap_or_else(|| "system".to_string()),
                edited_at: row.get(6)?,
                note: row.get(5)?,
            })
        })
        .map_err(|err| read_failure(&err))?;
    let mut out = Vec::new();
    for value in mapped {
        out.push(value.map_err(|err| read_failure(&err))?);
    }
    Ok(out)
}

fn page_record(conn: &Connection, row: &PageRow) -> Result<MemoryPage, DomainErrorInfo> {
    let citations: Vec<MemoryPageCitation> = parse_json(Some(&row.citations_json));
    let edit_history = revisions_for(conn, &row.id)?;
    Ok(MemoryPage {
        id: row.id.clone(),
        name: row.name.clone(),
        question: row.question.clone(),
        scope: scope_from_parts(&row.scope_type, &row.scope_id),
        folder: row.folder.clone(),
        content: row.content.clone(),
        citations,
        version: row.version.max(0) as u32,
        as_of: row.as_of.clone(),
        stale: row.stale != 0,
        stale_reason: row.stale_reason.clone(),
        refreshed_at: row.refreshed_at.clone(),
        generated_by: row.generated_by.clone(),
        user_edited: row.user_edited != 0,
        edit_history,
        derived: true,
        generator_version: row.generator_version.clone(),
        policy_version: row.policy_version.clone(),
        sensitivity: row.sensitivity.clone(),
        retention_policy: row.retention_policy.clone(),
        created_at: row.created_at.clone(),
        updated_at: row.updated_at.clone(),
    })
}

fn citation_exists(conn: &Connection, citation: &MemoryPageCitation) -> Result<bool, DomainErrorInfo> {
    let mut statement = conn
        .prepare("SELECT 1 FROM memory_record_versions WHERE logical_id = ?1 AND version_id = ?2")
        .map_err(|err| read_failure(&err))?;
    if statement
        .query_row(params![citation.memory_id, citation.version_id], |_| Ok(()))
        .optional()
        .map_err(|err| read_failure(&err))?
        .is_some()
    {
        return Ok(true);
    }
    let mut commitment = conn
        .prepare("SELECT 1 FROM commitments WHERE id = ?1")
        .map_err(|err| read_failure(&err))?;
    let found = commitment
        .query_row([&citation.memory_id], |_| Ok(()))
        .optional()
        .map_err(|err| read_failure(&err))?
        .is_some();
    Ok(found && citation.version_id == citation.memory_id)
}

fn normalize_citations(
    raw: Option<Vec<MemoryPageCitation>>,
    conn: &Connection,
) -> Result<Vec<MemoryPageCitation>, DomainErrorInfo> {
    let Some(input) = raw else {
        return Ok(Vec::new());
    };
    if input.len() > 64 {
        return Err(invalid("too many citations"));
    }
    let mut out: Vec<MemoryPageCitation> = Vec::new();
    for citation in input {
        let memory_id = citation.memory_id.trim().to_string();
        let version_id = citation.version_id.trim().to_string();
        if memory_id.is_empty() || version_id.is_empty() {
            return Err(invalid("citation requires memoryId and versionId"));
        }
        let normalized = MemoryPageCitation { memory_id, version_id };
        if !citation_exists(conn, &normalized)? {
            return Err(invalid("page citation must reference an existing memory version"));
        }
        if !out.iter().any(|existing| existing.memory_id == normalized.memory_id && existing.version_id == normalized.version_id) {
            out.push(normalized);
        }
    }
    Ok(out)
}

fn is_expired(now: chrono::DateTime<chrono::Utc>, as_of: Option<&str>) -> bool {
    let Some(as_of) = as_of else { return false };
    let Some(at) = timeutil::parse_iso(as_of) else { return false };
    PAGE_STALE_AFTER_MS > 0 && (now - at).num_milliseconds() > PAGE_STALE_AFTER_MS
}

fn live_page(
    conn: &Connection,
    row: &PageRow,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<MemoryPage, DomainErrorInfo> {
    let mut page = page_record(conn, row)?;
    if page.stale {
        return Ok(page);
    }
    if is_expired(now, page.as_of.as_deref()) {
        page.stale = true;
        page.stale_reason = page.stale_reason.or_else(|| Some("expired".to_string()));
        return Ok(page);
    }
    for citation in &page.citations {
        if !citation_exists(conn, citation)? {
            page.stale = true;
            page.stale_reason = page.stale_reason.or_else(|| Some("source_missing".to_string()));
            break;
        }
    }
    Ok(page)
}

pub(crate) fn page_markdown(page: &MemoryPage) -> String {
    let mut lines: Vec<String> = Vec::new();
    lines.push(format!("## {}", page.name));
    if let Some(question) = &page.question {
        lines.push(format!("_Question: {question}_"));
    }
    lines.push(String::new());
    lines.push(if page.content.is_empty() { "_(no content yet)_".to_string() } else { page.content.clone() });
    if !page.citations.is_empty() {
        lines.push(String::new());
        let citations: Vec<String> = page
            .citations
            .iter()
            .map(|citation| format!("[{}@{}]", citation.memory_id, citation.version_id))
            .collect();
        lines.push(format!("Citations: {}", citations.join(" ")));
    }
    lines.push(String::new());
    let stale_suffix = match &page.stale_reason {
        Some(reason) => format!(" ({reason})"),
        None => String::new(),
    };
    lines.push(format!(
        "_version {}; asOf {}; stale {}{}_",
        page.version,
        page.as_of.as_deref().unwrap_or("unknown"),
        page.stale,
        stale_suffix
    ));
    lines.join("\n")
}

fn markdown_for(pages: &[MemoryPage]) -> String {
    let mut parts: Vec<String> = vec![MARKDOWN_HEAD.to_string(), String::new()];
    for page in pages {
        parts.push(page_markdown(page));
        parts.push(String::new());
    }
    parts.join("\n")
}

fn empty_query_result() -> MemoryPageQueryResult {
    MemoryPageQueryResult {
        notice: PAGE_NOTICE.to_string(),
        derived: true,
        active: false,
        evidence: false,
        total: 0,
        pages: Vec::new(),
        markdown: markdown_for(&[]),
        recall_event_id: None,
    }
}

pub(crate) fn execute_query_pages(
    conn: &Connection,
    input: MemoryPageQueryRequest,
    ctx: &CallCtx,
    runtime: &CallRuntime,
    control: &JobControl,
) -> Result<MemoryPageQueryResult, DomainErrorInfo> {
    control.checkpoint()?;
    let now = runtime.clock_now()?;
    if let Some(name) = &input.name {
        if name.trim().is_empty() || name.chars().count() > MAX_PAGE_NAME_CHARS {
            return Err(invalid("name must be a non-empty bounded string"));
        }
    }
    if let Some(query) = &input.query {
        if query.trim().is_empty() || query.chars().count() > 500 {
            return Err(invalid("query must be a non-empty bounded string"));
        }
    }
    if let Some(folder) = &input.folder {
        if folder.trim().is_empty() || folder.chars().count() > MAX_PAGE_FOLDER_CHARS {
            return Err(invalid("folder must be a non-empty bounded string"));
        }
    }
    let limit = input.limit.unwrap_or(20).clamp(1, 100) as usize;
    let pairs = authorized_pairs(conn, input.scope.as_ref(), &ctx.actor)?;
    if pairs.is_empty() {
        return Ok(empty_query_result());
    }
    let (where_sql, mut params_vec) = super::observations::scope_where("scope_type", "scope_id", &pairs);
    if let Some(folder) = &input.folder {
        params_vec.push(folder.clone());
        let folder_param = format!("?{}", params_vec.len());
        let sql = format!(
            "SELECT {PAGE_COLUMNS} FROM pages WHERE {where_sql} AND folder = {folder_param} ORDER BY updated_at DESC, rowid DESC LIMIT 1000"
        );
        return query_pages_with_sql(conn, &sql, &params_vec, &input, now, limit, control);
    }
    let sql = format!("SELECT {PAGE_COLUMNS} FROM pages WHERE {where_sql} ORDER BY updated_at DESC, rowid DESC LIMIT 1000");
    query_pages_with_sql(conn, &sql, &params_vec, &input, now, limit, control)
}

fn query_pages_with_sql(
    conn: &Connection,
    sql: &str,
    params_vec: &[String],
    input: &MemoryPageQueryRequest,
    now: chrono::DateTime<chrono::Utc>,
    limit: usize,
    control: &JobControl,
) -> Result<MemoryPageQueryResult, DomainErrorInfo> {
    let mut statement = conn.prepare(sql).map_err(|err| read_failure(&err))?;
    let params: Vec<&dyn rusqlite::ToSql> = params_vec.iter().map(|value| value as &dyn rusqlite::ToSql).collect();
    let rows = statement
        .query_map(params.as_slice(), row_to_page)
        .map_err(|err| read_failure(&err))?;
    let tokens = like_tokens(input.query.as_deref().unwrap_or(""));
    let name_filter = input.name.as_deref().map(|name| name.trim().to_lowercase());
    let mut matched: Vec<MemoryPage> = Vec::new();
    for row in rows {
        control.checkpoint()?;
        let row = row.map_err(|err| read_failure(&err))?;
        let page = live_page(conn, &row, now)?;
        if let Some(filter) = &name_filter {
            if !filter.is_empty() && !page.name.to_lowercase().contains(filter) && page.id != *filter {
                continue;
            }
        }
        if !tokens.is_empty() {
            let hay = format!(
                "{}\n{}\n{}",
                page.name,
                page.question.as_deref().unwrap_or(""),
                page.content
            )
            .to_lowercase();
            if !tokens.iter().any(|token| hay.contains(token)) {
                continue;
            }
        }
        matched.push(page);
    }
    let total = matched.len() as u32;
    matched.truncate(limit);
    let markdown = markdown_for(&matched);
    Ok(MemoryPageQueryResult {
        notice: PAGE_NOTICE.to_string(),
        derived: true,
        active: false,
        evidence: false,
        total,
        pages: matched,
        markdown,
        recall_event_id: None,
    })
}

fn default_page_scope(actor: &dsh_copilot_contracts::core::Actor) -> Result<ScopeRef, DomainErrorInfo> {
    actor
        .scopes
        .iter()
        .find(|scope| scope.kind == ScopeKind::User)
        .cloned()
        .ok_or_else(|| crate::error::error(DomainErrorCode::MemoryScopeUnavailable, "no user scope is available for pages"))
}

pub(crate) fn execute_create_page(
    conn: &mut Connection,
    input: MemoryPageCreateInput,
    ctx: &CallCtx,
    runtime: &CallRuntime,
    control: &JobControl,
) -> Result<MemoryPage, DomainErrorInfo> {
    control.checkpoint()?;
    let name = input.name.trim().to_string();
    if name.is_empty() || name.chars().count() > MAX_PAGE_NAME_CHARS {
        return Err(invalid("page name must be a non-empty bounded string"));
    }
    let question = input.question.map(|value| bounded_text(&value, MAX_PAGE_QUESTION_CHARS));
    let folder = input
        .folder
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| bounded_text(value, MAX_PAGE_FOLDER_CHARS));
    let content = input.content.unwrap_or_default();
    if content.chars().count() > MAX_PAGE_CONTENT_CHARS {
        return Err(invalid("page content exceeds the configured maximum"));
    }
    let citations = normalize_citations(input.citations, conn)?;
    let scope = match input.scope {
        Some(requested) => crate::scopes::resolve_mutations_scope(conn, &requested, &ctx.actor)?,
        None => default_page_scope(&ctx.actor)?,
    };
    let now = timeutil::format_iso(runtime.clock_now()?);
    let generated_by = input
        .generated_by
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| bounded_text(value, 80))
        .unwrap_or_else(|| "manual".to_string());
    let source = if generated_by == "user" { "user" } else { "generated" };
    let mut ids = runtime.clone().ids();
    let page_id = ids.next()?;
    let revision_id = ids.next()?;
    let scope_type = super::scope_kind_text(scope.kind).to_string();
    let scope_id = scope.id.clone();
    if page_row_by_name(conn, &scope_type, &scope_id, &name)?.is_some() {
        return Err(invalid("a page with this name already exists in this scope"));
    }
    let citations_json = json_text(&citations);
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|err| write_failure(&err))?;
    tx.execute(
        "INSERT INTO pages(id, scope_type, scope_id, name, question, folder, content, citations_json, version, as_of, stale, stale_reason, refreshed_at, generated_by, user_edited, derived, generator_version, policy_version, sensitivity, retention_policy, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9, 0, NULL, ?9, ?10, ?11, 1, ?12, ?13, 'normal', 'evidence-30d', ?9, ?9)",
        params![
            page_id,
            scope_type,
            scope_id,
            name,
            question,
            folder,
            content,
            citations_json,
            now,
            generated_by,
            if source == "user" { 1i64 } else { 0i64 },
            PAGE_GENERATOR_VERSION,
            PAGE_POLICY_VERSION
        ],
    )
    .map_err(|err| write_failure(&err))?;
    let edited_by = if source == "user" { ctx.actor.principal.id.clone() } else { generated_by.clone() };
    tx.execute(
        "INSERT INTO page_revisions(id, page_id, revision, content, citations_json, source, edited_by, note, created_at) VALUES (?1, ?2, 1, ?3, ?4, ?5, ?6, NULL, ?7)",
        params![revision_id, page_id, content, citations_json, source, edited_by, now],
    )
    .map_err(|err| write_failure(&err))?;
    tx.commit().map_err(|err| write_failure(&err))?;
    let row = get_page_row(conn, &page_id)?.ok_or_else(|| invalid("page write did not persist"))?;
    page_record(conn, &row)
}

pub(crate) fn execute_edit_page(
    conn: &mut Connection,
    input: MemoryPageEditRequest,
    ctx: &CallCtx,
    runtime: &CallRuntime,
    control: &JobControl,
) -> Result<MemoryPage, DomainErrorInfo> {
    control.checkpoint()?;
    let page_id = input.page_id.trim();
    if page_id.is_empty() {
        return Err(invalid("pageId must be a non-empty bounded string"));
    }
    if input.content.trim().is_empty() {
        return Err(invalid("page edit content must be a non-empty string"));
    }
    if input.content.chars().count() > MAX_PAGE_CONTENT_CHARS {
        return Err(invalid("page content exceeds the configured maximum"));
    }
    let Some(row) = get_page_row(conn, page_id)? else {
        return Err(crate::error::error(DomainErrorCode::MemoryNotFound, "page not found"));
    };
    let scope = scope_from_parts(&row.scope_type, &row.scope_id);
    if !actor_sees_scope(conn, &ctx.actor, &scope) {
        return Err(crate::error::error(DomainErrorCode::MemoryNotFound, "page not found"));
    }
    let citations = match input.citations {
        Some(raw) => normalize_citations(Some(raw), conn)?,
        None => parse_json(Some(&row.citations_json)),
    };
    let now = timeutil::format_iso(runtime.clock_now()?);
    let revision = row.version.max(0) as u32 + 1;
    let revision_id = runtime.clone().ids().next()?;
    let edited_by = input
        .edited_by
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| bounded_text(value, 64))
        .unwrap_or_else(|| truncate_chars(&ctx.actor.principal.id, 64));
    let note = input
        .note
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| bounded_text(value, 300));
    let citations_json = json_text(&citations);
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|err| write_failure(&err))?;
    tx.execute(
        "INSERT INTO page_revisions(id, page_id, revision, content, citations_json, source, edited_by, note, created_at) VALUES (?1, ?2, ?3, ?4, ?5, 'user', ?6, ?7, ?8)",
        params![revision_id, page_id, revision as i64, input.content, citations_json, edited_by, note, now],
    )
    .map_err(|err| write_failure(&err))?;
    tx.execute(
        "UPDATE pages SET content = ?1, citations_json = ?2, version = ?3, as_of = ?4, stale = 0, stale_reason = NULL, refreshed_at = ?4, generated_by = 'user', user_edited = 1, updated_at = ?4 WHERE id = ?5",
        params![input.content, citations_json, revision as i64, now, page_id],
    )
    .map_err(|err| write_failure(&err))?;
    tx.commit().map_err(|err| write_failure(&err))?;
    let updated = get_page_row(conn, page_id)?.ok_or_else(|| invalid("page write did not persist"))?;
    page_record(conn, &updated)
}

/// Page citations considered as an optional additional reflection source. The caller must still
/// resolve each citation to real evidence before it may enter a reflection citation list.
pub(crate) struct ReflectPageHit {
    pub scope: String,
    pub content: String,
    pub citations: Vec<MemoryPageCitation>,
}

pub(crate) fn reflect_page_hits(
    conn: &Connection,
    query: &str,
    pairs: &[(String, String)],
    control: &JobControl,
) -> Result<Vec<ReflectPageHit>, DomainErrorInfo> {
    let tokens = like_tokens(query);
    if tokens.is_empty() || pairs.is_empty() {
        return Ok(Vec::new());
    }
    let (where_sql, params_vec) = super::observations::scope_where("scope_type", "scope_id", pairs);
    let sql = format!("SELECT {PAGE_COLUMNS} FROM pages WHERE {where_sql} ORDER BY updated_at DESC, rowid DESC LIMIT 200");
    let mut statement = conn.prepare(&sql).map_err(|err| read_failure(&err))?;
    let params: Vec<&dyn rusqlite::ToSql> = params_vec.iter().map(|value| value as &dyn rusqlite::ToSql).collect();
    let rows = statement
        .query_map(params.as_slice(), row_to_page)
        .map_err(|err| read_failure(&err))?;
    let mut out: Vec<ReflectPageHit> = Vec::new();
    for row in rows {
        control.checkpoint()?;
        let row = row.map_err(|err| read_failure(&err))?;
        let page = page_record(conn, &row)?;
        let hay = format!(
            "{}\n{}\n{}",
            page.name,
            page.question.as_deref().unwrap_or(""),
            page.content
        )
        .to_lowercase();
        if !tokens.iter().any(|token| hay.contains(token)) {
            continue;
        }
        out.push(ReflectPageHit {
            scope: scope_label(&page.scope),
            content: page.content.clone(),
            citations: page.citations.clone(),
        });
        if out.len() >= 3 {
            break;
        }
    }
    Ok(out)
}
