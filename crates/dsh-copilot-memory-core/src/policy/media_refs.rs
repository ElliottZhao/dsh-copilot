//! MediaRef metadata: validated, metadata-only pointers attached to memory evidence/envelopes.
//! Original media bytes never enter the ledger; visibility follows the owning scope and active team ACL.
use crate::error::{self, error, forbidden};
use crate::policy::spaces;
use crate::runtime::CallRuntime;
use crate::safety::contains_secret_like_text;
use crate::scopes::{self, scope_kind_str};
use dsh_copilot_contracts::core::{CallCtx, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{
    MemoryMediaRef, MemoryMediaRefInput, MemoryMediaRefKind, MemoryMediaRefSearchHit, MemoryMediaTimeRange,
    MemoryPolicyResult, MemorySensitivity, MemorySpaceRole,
};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::HashSet;

struct Validated {
    media_id: String,
    kind_str: &'static str,
    locator: String,
    content_hash: String,
    mime: String,
    language: String,
    time_range: Option<MemoryMediaTimeRange>,
    transcript_ref: Option<String>,
}

fn kind_str(kind: MemoryMediaRefKind) -> &'static str {
    match kind {
        MemoryMediaRefKind::Image => "image",
        MemoryMediaRefKind::Audio => "audio",
        MemoryMediaRefKind::Video => "video",
        MemoryMediaRefKind::File => "file",
    }
}

fn parse_sensitivity(value: &str) -> MemorySensitivity {
    match value {
        "private" => MemorySensitivity::Private,
        "secret" => MemorySensitivity::Secret,
        _ => MemorySensitivity::Normal,
    }
}

fn parse_kind(value: &str) -> MemoryMediaRefKind {
    match value {
        "audio" => MemoryMediaRefKind::Audio,
        "video" => MemoryMediaRefKind::Video,
        "file" => MemoryMediaRefKind::File,
        _ => MemoryMediaRefKind::Image,
    }
}

fn is_alnum_start(value: &str) -> bool {
    value.chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
}

fn valid_identifier(value: &str, allowed: &[char], min_len: usize, max_len: usize) -> bool {
    value.len() >= min_len && value.len() <= max_len && is_alnum_start(value) && value.chars().all(|c| c.is_ascii_alphanumeric() || allowed.contains(&c))
}

fn valid_id(value: &str) -> bool {
    valid_identifier(value, &['_', '.', ':'], 1, 128)
}

fn valid_hash(value: &str) -> bool {
    valid_identifier(value, &[':', '_', '-'], 16, 128)
}

fn valid_mime(value: &str) -> bool {
    if value.is_empty() || value.len() > 128 {
        return false;
    }
    let mut parts = value.split('/');
    let Some(major) = parts.next() else { return false; };
    let Some(minor) = parts.next() else { return false; };
    if parts.next().is_some() {
        return false;
    }
    let subtype_ok = |part: &str| {
        !part.is_empty()
            && part.chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
            && part.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '+' | '_' | '-'))
    };
    subtype_ok(major) && subtype_ok(minor)
}

fn valid_language(value: &str) -> bool {
    value.len() <= 32 && is_alnum_start(value) && value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
}

fn validate(input: MemoryMediaRefInput) -> Result<Validated, DomainErrorInfo> {
    if !valid_id(&input.media_id) {
        return Err(error::invalid("mediaId must be a bounded safe identifier"));
    }
    let kind = input.kind;
    let locator = input.locator.trim().to_string();
    if locator.is_empty() || locator.len() > 1024 || locator.chars().any(|c| c.is_control()) {
        return Err(error::invalid("locator must be a bounded non-empty reference"));
    }
    if locator.to_ascii_lowercase().starts_with("data:") {
        return Err(error(DomainErrorCode::MemoryContentBlocked, "inline data URIs are not accepted; a MediaRef is a pointer to the original media"));
    }
    if contains_secret_like_text(&locator) {
        return Err(error(DomainErrorCode::MemoryContentBlocked, "locator looks like a credential and is not stored"));
    }
    if !valid_hash(&input.content_hash) {
        return Err(error::invalid("contentHash must be a bounded hash token"));
    }
    if !valid_mime(&input.mime) {
        return Err(error::invalid("mime must be a bounded media type"));
    }
    if !valid_language(&input.language) {
        return Err(error::invalid("language must be a short bounded language tag (use und when unknown)"));
    }
    if let Some(range) = &input.time_range {
        if let Some(start) = range.start_ms {
            if !start.is_finite() || start < 0.0 {
                return Err(error::invalid("timeRange must contain finite non-negative startMs/endMs with endMs >= startMs"));
            }
        }
        if let Some(end) = range.end_ms {
            if !end.is_finite() || end < 0.0 {
                return Err(error::invalid("timeRange must contain finite non-negative startMs/endMs with endMs >= startMs"));
            }
        }
        if let (Some(start), Some(end)) = (range.start_ms, range.end_ms) {
            if end < start {
                return Err(error::invalid("timeRange must contain finite non-negative startMs/endMs with endMs >= startMs"));
            }
        }
    }
    if let Some(reference) = &input.transcript_ref {
        if reference.is_empty() || reference.len() > 256 || contains_secret_like_text(reference) {
            return Err(error::invalid("transcriptRef must be a bounded reference when supplied"));
        }
    }
    Ok(Validated {
        media_id: input.media_id,
        kind_str: kind_str(kind),
        locator,
        content_hash: input.content_hash,
        mime: input.mime,
        language: input.language,
        time_range: input.time_range,
        transcript_ref: input.transcript_ref,
    })
}

fn read_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerWriteFailed, "media reference read failed")
}

fn write_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerWriteFailed, "media reference write failed")
}

/// Authorization for a scope: explicit Actor scope (as the existing scope layer requires), or live
/// team-space membership at the required role. Team membership is re-read from SQLite every call.
fn authorize_scope(conn: &Connection, scope: &ScopeRef, actor: &dsh_copilot_contracts::core::Actor, minimum: MemorySpaceRole) -> Result<(), DomainErrorInfo> {
    scopes::validate_scope(scope)?;
    // Shared live helper: team scopes require current membership/role, never Actor.scopes.
    if scopes::actor_authorizes_with(conn, actor, scope, minimum) {
        return Ok(());
    }
    Err(forbidden("requested scope is not authorized"))
}

fn can_read_scope(_conn: &Connection, scope: &ScopeRef, actor: &dsh_copilot_contracts::core::Actor, roles: &std::collections::HashMap<String, MemorySpaceRole>) -> bool {
    if actor.roles.iter().any(|role| role == "owner-console") {
        return true;
    }
    if scope.kind == ScopeKind::Team {
        return roles.contains_key(&scope.id);
    }
    scopes::actor_authorizes(actor, scope)
}

fn time_range_to_json(range: &Option<MemoryMediaTimeRange>) -> Option<String> {
    range.as_ref().and_then(|value| serde_json::to_string(value).ok())
}

#[allow(clippy::too_many_arguments)]
fn ref_from_row(
    media_id: String,
    kind: String,
    locator: String,
    content_hash: String,
    mime: String,
    language: String,
    time_range_json: Option<String>,
    transcript_ref: Option<String>,
    evidence_id: Option<String>,
    envelope_id: Option<String>,
    scope_type: String,
    scope_id: String,
    sensitivity: String,
) -> MemoryMediaRef {
    let time_range: Option<MemoryMediaTimeRange> = time_range_json
        .as_deref()
        .and_then(|raw| serde_json::from_str(raw).ok());
    MemoryMediaRef {
        media_id,
        kind: parse_kind(&kind),
        locator,
        content_hash,
        mime,
        language,
        time_range,
        transcript_ref,
        evidence_id,
        envelope_id,
        scope: Some(ScopeRef { kind: scope_kind_str_to_kind(&scope_type), id: scope_id }),
        sensitivity: Some(parse_sensitivity(&sensitivity)),
    }
}

fn scope_kind_str_to_kind(value: &str) -> ScopeKind {
    match value {
        "project" => ScopeKind::Project,
        "session" => ScopeKind::Session,
        "task" => ScopeKind::Task,
        "team" => ScopeKind::Team,
        "turn" => ScopeKind::Turn,
        "workspace" => ScopeKind::Workspace,
        _ => ScopeKind::User,
    }
}

#[derive(Clone)]
struct StoredRef {
    media_id: String,
    kind: String,
    locator: String,
    content_hash: String,
    mime: String,
    language: String,
    time_range_json: Option<String>,
    transcript_ref: Option<String>,
    evidence_id: Option<String>,
    envelope_id: Option<String>,
    scope_type: String,
    scope_id: String,
    sensitivity: String,
}

impl StoredRef {
    fn into_ref(self) -> MemoryMediaRef {
        ref_from_row(
            self.media_id,
            self.kind,
            self.locator,
            self.content_hash,
            self.mime,
            self.language,
            self.time_range_json,
            self.transcript_ref,
            self.evidence_id,
            self.envelope_id,
            self.scope_type,
            self.scope_id,
            self.sensitivity,
        )
    }
}

fn stored_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<StoredRef> {
    Ok(StoredRef {
        media_id: row.get(0)?,
        kind: row.get(1)?,
        locator: row.get(2)?,
        content_hash: row.get(3)?,
        mime: row.get(4)?,
        language: row.get(5)?,
        time_range_json: row.get(6)?,
        transcript_ref: row.get(7)?,
        evidence_id: row.get(8)?,
        envelope_id: row.get(9)?,
        scope_type: row.get(10)?,
        scope_id: row.get(11)?,
        sensitivity: row.get(12)?,
    })
}

const SELECT_COLUMNS: &str = "media_id, kind, locator, content_hash, mime, language, time_range_json, transcript_ref, evidence_id, envelope_id, scope_type, scope_id, sensitivity";

fn resolve_target_scope(conn: &Connection, evidence_id: Option<&str>, envelope_id: Option<&str>) -> Result<Option<(ScopeRef, String)>, DomainErrorInfo> {
    if let Some(id) = evidence_id {
        let row: Option<(String, String, String)> = conn
            .query_row("SELECT scope_type, scope_id, sensitivity FROM evidence WHERE id = ?1", params![id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .optional()
            .map_err(|err| read_failure(&err))?;
        let Some((scope_type, scope_id, sensitivity)) = row else {
            return Err(error(DomainErrorCode::MemoryNotFound, "evidence for the media reference was not found"));
        };
        return Ok(Some((ScopeRef { kind: scope_kind_str_to_kind(&scope_type), id: scope_id }, sensitivity)));
    }
    if let Some(id) = envelope_id {
        let row: Option<(String, String, String)> = conn
            .query_row("SELECT scope_type, scope_id, sensitivity FROM memory_envelopes WHERE id = ?1", params![id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .optional()
            .map_err(|err| read_failure(&err))?;
        let Some((scope_type, scope_id, sensitivity)) = row else {
            return Err(error(DomainErrorCode::MemoryNotFound, "envelope for the media reference was not found"));
        };
        return Ok(Some((ScopeRef { kind: scope_kind_str_to_kind(&scope_type), id: scope_id }, sensitivity)));
    }
    Ok(None)
}

pub(crate) fn register(
    conn: &mut Connection,
    input: MemoryMediaRefInput,
    explicit_scope: Option<&ScopeRef>,
    evidence_id: Option<&str>,
    envelope_id: Option<&str>,
    ctx: &CallCtx,
    runtime: CallRuntime,
) -> Result<MemoryPolicyResult, DomainErrorInfo> {
    let now_dt = runtime.clock_now()?;
    let now = crate::timeutil::format_iso(now_dt);
    let mut ids = runtime.ids();
    let ref_id = ids.next()?;
    let validated = validate(input)?;
    if explicit_scope.is_none() && evidence_id.is_none() && envelope_id.is_none() {
        return Err(error::invalid("a scope, evidenceId or envelopeId is required to register a media reference"));
    }
    let mut sensitivity = "normal".to_string();
    let target_scopes = resolve_target_scope(conn, evidence_id, envelope_id)?;
    // A supplied explicit scope and a referenced row must agree; otherwise the reference would
    // silently inherit a visibility that the caller did not choose.
    let mut resolved_scope: Option<ScopeRef> = explicit_scope.cloned();
    if let Some((target_scope, target_sensitivity)) = &target_scopes {
        if let Some(scope) = &resolved_scope {
            if scope.kind != target_scope.kind || scope.id != target_scope.id {
                return Err(error::invalid("scope does not match the referenced evidence/envelope scope"));
            }
        } else {
            resolved_scope = Some(target_scope.clone());
        }
        sensitivity = target_sensitivity.clone();
    }
    let scope = resolved_scope.ok_or_else(|| error::invalid("a scope is required"))?;
    authorize_scope(conn, &scope, &ctx.actor, MemorySpaceRole::Writer)?;
    if sensitivity == "secret" {
        return Err(error(DomainErrorCode::MemoryContentBlocked, "secret evidence does not accept media references"));
    }
    insert_row(conn, &ref_id, &validated, evidence_id, envelope_id, &scope, &sensitivity, &now)?;
    let stored = conn
        .query_row(
            &format!("SELECT {SELECT_COLUMNS} FROM media_refs WHERE id = ?1"),
            params![ref_id],
            stored_from_row,
        )
        .optional()
        .map_err(|err| read_failure(&err))?
        .ok_or_else(|| error(DomainErrorCode::MemoryLedgerWriteFailed, "media reference was not persisted"))?;
    let media_ref = stored.into_ref();
    Ok(MemoryPolicyResult { media_ref: Some(media_ref), ..MemoryPolicyResult::ok() })
}

#[allow(clippy::too_many_arguments)]
fn insert_row(
    conn: &Connection,
    ref_id: &str,
    validated: &Validated,
    evidence_id: Option<&str>,
    envelope_id: Option<&str>,
    scope: &ScopeRef,
    sensitivity: &str,
    now: &str,
) -> Result<(), DomainErrorInfo> {
    let transcript_ref = validated.transcript_ref.clone().or_else(|| evidence_id.map(str::to_string));
    conn.execute(
        "INSERT INTO media_refs(id, media_id, evidence_id, envelope_id, kind, locator, content_hash, mime, language, time_range_json, transcript_ref, scope_type, scope_id, created_at, updated_at, sensitivity, retention_policy) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14, ?15, 'evidence-30d')",
        params![
            ref_id, validated.media_id, evidence_id, envelope_id, validated.kind_str, validated.locator,
            validated.content_hash, validated.mime, validated.language, time_range_to_json(&validated.time_range),
            transcript_ref, scope_kind_str(scope.kind), scope.id, now,
            if sensitivity == "private" { "private" } else { "normal" }
        ],
    )
    .map_err(|err| write_failure(&err))?;
    Ok(())
}

/// Validate a MediaRef carried by an envelope block before any ingest writes begin.
pub(crate) fn validate_ingest_media_ref(input: &MemoryMediaRefInput) -> Result<(), DomainErrorInfo> {
    validate(input.clone()).map(|_| ())
}

/// Register a block MediaRef inside the caller's ingest transaction, inheriting envelope scope/sensitivity.
#[allow(clippy::too_many_arguments)]
pub(crate) fn insert_ingest_media_ref(
    conn: &Connection,
    ref_id: &str,
    input: &MemoryMediaRefInput,
    evidence_id: &str,
    envelope_id: &str,
    scope: &ScopeRef,
    sensitivity: &str,
    now: &str,
) -> Result<(), DomainErrorInfo> {
    if sensitivity == "secret" {
        return Err(error(DomainErrorCode::MemoryContentBlocked, "secret evidence does not accept media references"));
    }
    let validated = validate(input.clone())?;
    insert_row(conn, ref_id, &validated, Some(evidence_id), Some(envelope_id), scope, sensitivity, now)
}

fn scope_filter_keys(conn: &Connection, scopes: Option<&[ScopeRef]>, ctx: &CallCtx) -> Result<Option<HashSet<(String, String)>>, DomainErrorInfo> {
    let Some(requested) = scopes else { return Ok(None); };
    if requested.is_empty() {
        return Err(error::invalid("scopes must contain at least one authorized scope"));
    }
    let mut keys = HashSet::new();
    for scope in requested {
        authorize_scope(conn, scope, &ctx.actor, MemorySpaceRole::Reader)?;
        keys.insert((scope_kind_str(scope.kind).to_string(), scope.id.clone()));
    }
    Ok(Some(keys))
}

fn visible_refs(
    conn: &Connection,
    scopes: Option<&[ScopeRef]>,
    kind: Option<MemoryMediaRefKind>,
    ctx: &CallCtx,
) -> Result<Vec<StoredRef>, DomainErrorInfo> {
    let requested_keys = scope_filter_keys(conn, scopes, ctx)?;
    let roles = spaces::active_roles(conn, &ctx.actor)?;
    let mut statement = conn
        .prepare(&format!("SELECT {SELECT_COLUMNS} FROM media_refs ORDER BY created_at DESC, id ASC"))
        .map_err(|err| read_failure(&err))?;
    let rows = statement
        .query_map([], stored_from_row)
        .map_err(|err| read_failure(&err))?;
    let mut out = Vec::new();
    for row in rows {
        let stored = row.map_err(|err| read_failure(&err))?;
        let scope = ScopeRef { kind: scope_kind_str_to_kind(&stored.scope_type), id: stored.scope_id.clone() };
        if !can_read_scope(conn, &scope, &ctx.actor, &roles) {
            continue;
        }
        if let Some(keys) = &requested_keys {
            if !keys.contains(&(stored.scope_type.clone(), stored.scope_id.clone())) {
                continue;
            }
        }
        if let Some(kind) = kind {
            if stored.kind != kind_str(kind) {
                continue;
            }
        }
        out.push(stored);
    }
    Ok(out)
}

pub(crate) fn list(
    conn: &mut Connection,
    scopes_filter: Option<&[ScopeRef]>,
    kind: Option<MemoryMediaRefKind>,
    limit: Option<u32>,
    ctx: &CallCtx,
) -> Result<MemoryPolicyResult, DomainErrorInfo> {
    let rows = visible_refs(conn, scopes_filter, kind, ctx)?;
    let total = rows.len() as u32;
    let bounded = limit.map(|value| value.clamp(1, 1000)).unwrap_or(1000) as usize;
    let truncated = rows.len() > bounded;
    let media_refs: Vec<MemoryMediaRef> = rows.into_iter().take(bounded).map(StoredRef::into_ref).collect();
    Ok(MemoryPolicyResult { media_refs: Some(media_refs), total: Some(total), truncated: Some(truncated), ..MemoryPolicyResult::ok() })
}

/// Reverse lookup: MediaRefs attached to evidence referenced by a memory record (optionally a
/// specific revision). Hidden/unknown records and versions share MEMORY_NOT_FOUND.
pub(crate) fn list_for_record(
    conn: &mut Connection,
    record_id: &str,
    record_version: Option<u32>,
    kind: Option<MemoryMediaRefKind>,
    limit: Option<u32>,
    ctx: &CallCtx,
) -> Result<MemoryPolicyResult, DomainErrorInfo> {
    if record_id.trim().is_empty() || record_id.len() > 128 {
        return Err(error(DomainErrorCode::MemoryNotFound, "memory record is unavailable"));
    }
    let found: Option<(String, String)> = conn
        .query_row("SELECT scope_type, scope_id FROM commitments WHERE id = ?1", [record_id], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()
        .map_err(|err| read_failure(&err))?;
    let Some((scope_type, scope_id)) = found else {
        return Err(error(DomainErrorCode::MemoryNotFound, "memory record is unavailable"));
    };
    let scope = ScopeRef { kind: scope_kind_str_to_kind(&scope_type), id: scope_id };
    let roles = spaces::active_roles(conn, &ctx.actor)?;
    if !can_read_scope(conn, &scope, &ctx.actor, &roles) {
        return Err(error(DomainErrorCode::MemoryNotFound, "memory record is unavailable"));
    }
    let mut evidence_ids: Vec<String> = Vec::new();
    let revision_at: Option<String> = match record_version {
        Some(version) => {
            let at: Option<String> = conn
                .query_row("SELECT at FROM commitment_revisions WHERE commitment_id = ?1 AND revision = ?2", params![record_id, version], |row| row.get(0))
                .optional()
                .map_err(|err| read_failure(&err))?;
            let Some(at) = at else {
                return Err(error(DomainErrorCode::MemoryNotFound, "memory record version is unavailable"));
            };
            Some(at)
        }
        None => None,
    };
    if let Some(at) = &revision_at {
        let mut statement = conn
            .prepare("SELECT evidence_id FROM commitment_evidence WHERE commitment_id = ?1 AND linked_at <= ?2 ORDER BY evidence_id ASC")
            .map_err(|err| read_failure(&err))?;
        let rows = statement.query_map(params![record_id, at], |row| row.get::<_, String>(0)).map_err(|err| read_failure(&err))?;
        for row in rows {
            let id = row.map_err(|err| read_failure(&err))?;
            if !evidence_ids.contains(&id) { evidence_ids.push(id); }
        }
    } else {
        let mut statement = conn
            .prepare("SELECT evidence_id FROM commitment_evidence WHERE commitment_id = ?1 ORDER BY evidence_id ASC")
            .map_err(|err| read_failure(&err))?;
        let rows = statement.query_map([record_id], |row| row.get::<_, String>(0)).map_err(|err| read_failure(&err))?;
        for row in rows {
            let id = row.map_err(|err| read_failure(&err))?;
            if !evidence_ids.contains(&id) { evidence_ids.push(id); }
        }
    }
    let primary: Option<String> = conn
        .query_row("SELECT evidence_id FROM commitments WHERE id = ?1", [record_id], |row| row.get(0))
        .optional()
        .map_err(|err| read_failure(&err))?
        .flatten();
    if let Some(primary) = primary {
        if !evidence_ids.contains(&primary) { evidence_ids.push(primary); }
    }
    let rows = visible_refs(conn, None, kind, ctx)?;
    let filtered: Vec<StoredRef> = rows
        .into_iter()
        .filter(|row| row.evidence_id.as_deref().is_some_and(|id| evidence_ids.iter().any(|entry| entry == id)))
        .collect();
    let total = filtered.len() as u32;
    let bounded = limit.map(|value| value.clamp(1, 1000)).unwrap_or(1000) as usize;
    let truncated = filtered.len() > bounded;
    let media_refs: Vec<MemoryMediaRef> = filtered.into_iter().take(bounded).map(StoredRef::into_ref).collect();
    Ok(MemoryPolicyResult { media_refs: Some(media_refs), total: Some(total), truncated: Some(truncated), ..MemoryPolicyResult::ok() })
}

fn search_tokens(query: &str) -> Vec<String> {
    let lowered = query.to_lowercase();
    let mut tokens: Vec<String> = Vec::new();
    let mut current = String::new();
    let flush = |current: &mut String, tokens: &mut Vec<String>| {
        if current.chars().count() >= 2 && !tokens.iter().any(|token| token == current) {
            tokens.push(current.clone());
        }
        current.clear();
    };
    for ch in lowered.chars() {
        let keep = ch.is_ascii_alphanumeric() || ch == '_' || ('\u{4e00}'..='\u{9fff}').contains(&ch);
        if keep {
            current.push(ch);
        } else {
            flush(&mut current, &mut tokens);
        }
    }
    flush(&mut current, &mut tokens);
    tokens.truncate(16);
    tokens
}

pub(crate) fn search(
    conn: &mut Connection,
    query: &str,
    scopes_filter: Option<&[ScopeRef]>,
    kind: Option<MemoryMediaRefKind>,
    limit: Option<u32>,
    ctx: &CallCtx,
) -> Result<MemoryPolicyResult, DomainErrorInfo> {
    let rows = visible_refs(conn, scopes_filter, kind, ctx)?;
    let tokens = search_tokens(query);
    let bounded = limit.map(|value| value.clamp(1, 100)).unwrap_or(20) as usize;
    let mut hits: Vec<MemoryMediaRefSearchHit> = Vec::new();
    for stored in rows {
        let mut hay = format!(
            "{}\n{}\n{}\n{}\n{}\n{}",
            stored.media_id,
            stored.kind,
            stored.mime,
            stored.language,
            stored.locator,
            stored.transcript_ref.clone().unwrap_or_default()
        )
        .to_lowercase();
        if let Some(evidence_id) = &stored.evidence_id {
            let excerpt: Option<String> = conn
                .query_row("SELECT excerpt FROM evidence WHERE id = ?1", params![evidence_id], |row| row.get(0))
                .optional()
                .map_err(|err| read_failure(&err))?;
            if let Some(excerpt) = excerpt {
                hay.push('\n');
                hay.push_str(&excerpt.to_lowercase());
            }
        }
        if !tokens.is_empty() && !tokens.iter().any(|token| hay.contains(token)) {
            continue;
        }
        let evidence_id = stored.evidence_id.clone();
        let envelope_id = stored.envelope_id.clone();
        let record_refs = match &evidence_id {
            Some(id) => record_refs_for_evidence(conn, id, ctx)?,
            None => Vec::new(),
        };
        hits.push(MemoryMediaRefSearchHit { media_ref: stored.into_ref(), evidence_id, envelope_id, record_refs });
    }
    let total = hits.len() as u32;
    let truncated = hits.len() > bounded;
    hits.truncate(bounded);
    Ok(MemoryPolicyResult { hits: Some(hits), total: Some(total), truncated: Some(truncated), ..MemoryPolicyResult::ok() })
}

fn record_refs_for_evidence(conn: &Connection, evidence_id: &str, ctx: &CallCtx) -> Result<Vec<String>, DomainErrorInfo> {
    let mut statement = conn
        .prepare("SELECT DISTINCT c.id, c.scope_type, c.scope_id FROM commitments c WHERE c.status = 'active' AND c.retention_status = 'active' AND (c.evidence_id = ?1 OR c.id IN (SELECT commitment_id FROM commitment_evidence WHERE evidence_id = ?1)) ORDER BY c.id ASC")
        .map_err(|err| read_failure(&err))?;
    let rows = statement
        .query_map([evidence_id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)))
        .map_err(|err| read_failure(&err))?;
    let roles = spaces::active_roles(conn, &ctx.actor)?;
    let mut out: Vec<String> = Vec::new();
    for row in rows {
        let (id, scope_type, scope_id) = row.map_err(|err| read_failure(&err))?;
        let scope = ScopeRef { kind: scope_kind_str_to_kind(&scope_type), id: scope_id };
        if can_read_scope(conn, &scope, &ctx.actor, &roles) && !out.contains(&id) { out.push(id); }
    }
    Ok(out)
}
