//! Resumable chunked transfer sessions. Staging lives in the ledger; import commits in one transaction.
use crate::error::{self, error};
use crate::runtime::{CallRuntime, JobControl};
use crate::store;
use crate::timeutil;
use crate::transfer::{self, export_document, import_data, LEGACY_EXPORT_FORMAT, TRANSFER_FORMAT, TRANSFER_FORMAT_VERSION};
use dsh_copilot_contracts::core::CallCtx;
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{MemoryImportSummary, MemoryTransferDocument};
use dsh_copilot_contracts::portability::{MemoryTransferEntry, MemoryTransferStreamRequest, MemoryTransferStreamResult};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Map, Value, json};
use std::collections::HashSet;

const MAX_SESSION_CHARS: usize = 256;
const MAX_CHUNK_BYTES: u32 = 1_048_576;
const MAX_CHUNK_ENTRIES: usize = 1_000;
const MAX_STAGED_ENTRIES: usize = 10_000;

fn read_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed")
}
fn write_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed")
}

fn valid_session_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= MAX_SESSION_CHARS && !id.contains('\0') && id.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '.' | ':'))
}

fn stream_error(code: DomainErrorCode, reason: &str) -> MemoryTransferStreamResult {
    MemoryTransferStreamResult { ok: false, session_id: None, state: None, entries: None, next_cursor: None, done: None, accepted: None, total_staged: None, imported: None, code: Some(code), reason: Some(reason.to_string()) }
}

struct SessionRow {
    kind: String,
    state: String,
    meta_json: String,
    result_json: Option<String>,
}

fn load_session(conn: &Connection, id: &str) -> Result<Option<SessionRow>, DomainErrorInfo> {
    conn.query_row("SELECT kind, state, meta_json, result_json FROM memory_transfer_sessions WHERE id = ?1", [id], |row| Ok(SessionRow { kind: row.get(0)?, state: row.get(1)?, meta_json: row.get(2)?, result_json: row.get(3)? }))
        .optional()
        .map_err(|err| read_failure(&err))
}

fn chunk_count(conn: &Connection, session_id: &str) -> Result<u32, DomainErrorInfo> {
    conn.query_row("SELECT COALESCE(SUM(json_array_length(payload)), 0) FROM memory_transfer_chunks WHERE session_id = ?1", [session_id], |row| row.get::<_, i64>(0))
        .map(|value| value.max(0) as u32)
        .map_err(|err| read_failure(&err))
}

fn parse_imported(result_json: Option<&str>) -> Option<MemoryImportSummary> {
    result_json.and_then(|raw| serde_json::from_str::<MemoryImportSummary>(raw).ok())
}

pub(crate) fn execute_transfer_stream(conn: &mut Connection, request: MemoryTransferStreamRequest, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryTransferStreamResult, DomainErrorInfo> {
    transfer::require_non_agent(ctx)?;
    control.checkpoint()?;
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    match request {
        MemoryTransferStreamRequest::BeginExport { session_id } => begin_export(conn, &session_id, &now, control),
        MemoryTransferStreamRequest::ExportChunk { session_id, cursor, max_bytes } => export_chunk(conn, &session_id, cursor, max_bytes, control),
        MemoryTransferStreamRequest::AbortExport { session_id } => abort_session(conn, &session_id, "export", &now),
        MemoryTransferStreamRequest::BeginImport { session_id, format, format_version, exported_at, includes_secrets } => begin_import(conn, &session_id, &format, format_version, &exported_at, includes_secrets.unwrap_or(false), &now),
        MemoryTransferStreamRequest::ImportChunk { session_id, sequence, entries } => import_chunk(conn, &session_id, sequence, entries, &now, control),
        MemoryTransferStreamRequest::CommitImport { session_id } => commit_import(conn, &session_id, &now, control),
        MemoryTransferStreamRequest::AbortImport { session_id } => abort_import(conn, &session_id, &now),
        MemoryTransferStreamRequest::ImportStatus { session_id } => import_status(conn, &session_id),
    }
}

fn begin_export(conn: &mut Connection, session_id: &str, now: &str, control: &JobControl) -> Result<MemoryTransferStreamResult, DomainErrorInfo> {
    if !valid_session_id(session_id) { return Err(error::invalid("sessionId must be a non-empty bounded identifier")); }
    if let Some(session) = load_session(conn, session_id)? {
        if session.kind != "export" { return Err(error(DomainErrorCode::Conflict, "a transfer session already exists with another kind")); }
        if session.state == "aborted" { return Err(error(DomainErrorCode::MemoryNotFound, "transfer session is no longer available")); }
        let total: i64 = conn.query_row("SELECT COUNT(*) FROM memory_transfer_chunks WHERE session_id = ?1", [session_id], |row| row.get(0)).map_err(|err| read_failure(&err))?;
        return Ok(MemoryTransferStreamResult { ok: true, session_id: Some(session_id.to_string()), state: Some(session.state), entries: None, next_cursor: Some(0), done: Some(false), accepted: None, total_staged: Some(total.max(0) as u32), imported: None, code: None, reason: None });
    }
    let document = export_document(conn, now)?;
    let meta = json!({ "format": document.format, "formatVersion": document.format_version, "exportedAt": document.exported_at, "includesSecrets": false });
    let Some(data) = document.data.as_object() else { return Err(error(DomainErrorCode::Internal, "memory export encoding failed")); };
    let mut entries: Vec<MemoryTransferEntry> = Vec::new();
    for (collection, value) in data {
        if let Some(rows) = value.as_array() {
            for row in rows { entries.push(MemoryTransferEntry { collection: collection.clone(), value: row.clone() }); }
        }
    }
    let total = entries.len();
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
    control.checkpoint()?;
    tx.execute("INSERT INTO memory_transfer_sessions(id, kind, state, meta_json, created_at, updated_at) VALUES (?1, 'export', 'open', ?2, ?3, ?3)", params![session_id, meta.to_string(), now]).map_err(|err| write_failure(&err))?;
    {
        let mut statement = tx.prepare("INSERT INTO memory_transfer_chunks(session_id, ordinal, payload) VALUES (?1, ?2, ?3)").map_err(|err| write_failure(&err))?;
        for (ordinal, entry) in entries.iter().enumerate() {
            if ordinal % 64 == 0 { control.checkpoint()?; }
            let payload = serde_json::to_string(entry).map_err(|_| error(DomainErrorCode::Internal, "memory export encoding failed"))?;
            statement.execute(params![session_id, ordinal as i64, payload]).map_err(|err| write_failure(&err))?;
        }
    }
    control.checkpoint()?;
    tx.commit().map_err(|err| write_failure(&err))?;
    Ok(MemoryTransferStreamResult { ok: true, session_id: Some(session_id.to_string()), state: Some("open".to_string()), entries: None, next_cursor: Some(0), done: Some(total == 0), accepted: None, total_staged: Some(total as u32), imported: None, code: None, reason: None })
}

fn export_chunk(conn: &mut Connection, session_id: &str, cursor: u32, max_bytes: u32, control: &JobControl) -> Result<MemoryTransferStreamResult, DomainErrorInfo> {
    if !valid_session_id(session_id) { return Err(error::invalid("sessionId must be a non-empty bounded identifier")); }
    if max_bytes == 0 || max_bytes > MAX_CHUNK_BYTES { return Err(error::invalid("maxBytes must be between 1 and 1048576")); }
    let session = load_session(conn, session_id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "transfer session was not found"))?;
    if session.kind != "export" { return Err(error(DomainErrorCode::Conflict, "transfer session kind does not match the requested action")); }
    if session.state == "aborted" { return Err(error(DomainErrorCode::MemoryNotFound, "transfer session is no longer available")); }
    let mut statement = conn.prepare("SELECT ordinal, payload FROM memory_transfer_chunks WHERE session_id = ?1 AND ordinal >= ?2 ORDER BY ordinal ASC LIMIT 1000").map_err(|err| read_failure(&err))?;
    let rows = statement.query_map(params![session_id, cursor as i64], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))).map_err(|err| read_failure(&err))?;
    let mut entries: Vec<MemoryTransferEntry> = Vec::new();
    let mut next_cursor = cursor;
    let mut used = 0usize;
    let mut exhausted = true;
    for entry in rows {
        let (ordinal, payload) = entry.map_err(|err| read_failure(&err))?;
        if ordinal < cursor as i64 { continue; }
        if !entries.is_empty() && used + payload.len() > max_bytes as usize { exhausted = false; break; }
        let parsed: MemoryTransferEntry = serde_json::from_str(&payload).map_err(|_| error(DomainErrorCode::MemoryLedgerUnavailable, "memory transfer staging is unreadable"))?;
        entries.push(parsed);
        next_cursor = ordinal as u32 + 1;
        used += payload.len();
        control.checkpoint()?;
    }
    if exhausted && entries.is_empty() {
        // No rows at or after the cursor: the stream is complete at this cursor.
        return Ok(MemoryTransferStreamResult { ok: true, session_id: Some(session_id.to_string()), state: Some(session.state), entries: Some(entries), next_cursor: Some(cursor), done: Some(true), accepted: Some(0), total_staged: None, imported: None, code: None, reason: None });
    }
    let remaining: i64 = conn.query_row("SELECT COUNT(*) FROM memory_transfer_chunks WHERE session_id = ?1 AND ordinal >= ?2", params![session_id, next_cursor as i64], |row| row.get(0)).map_err(|err| read_failure(&err))?;
    let done = remaining == 0;
    if done {
        let _ = conn.execute("UPDATE memory_transfer_sessions SET state = 'done', updated_at = ?2 WHERE id = ?1 AND state = 'open'", params![session_id, timeutil::now_iso()]);
    }
    Ok(MemoryTransferStreamResult { ok: true, session_id: Some(session_id.to_string()), state: Some(if done { "done".to_string() } else { session.state }), entries: Some(entries.clone()), next_cursor: Some(next_cursor), done: Some(done), accepted: Some(entries.len() as u32), total_staged: None, imported: None, code: None, reason: None })
}

fn abort_session(conn: &mut Connection, session_id: &str, kind: &str, now: &str) -> Result<MemoryTransferStreamResult, DomainErrorInfo> {
    if !valid_session_id(session_id) { return Err(error::invalid("sessionId must be a non-empty bounded identifier")); }
    let session = load_session(conn, session_id)?;
    let Some(session) = session else {
        return Ok(MemoryTransferStreamResult { ok: true, session_id: Some(session_id.to_string()), state: Some("aborted".to_string()), entries: None, next_cursor: None, done: Some(true), accepted: None, total_staged: None, imported: None, code: None, reason: None });
    };
    if session.kind != kind { return Err(error(DomainErrorCode::Conflict, "transfer session kind does not match the requested action")); }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
    tx.execute("DELETE FROM memory_transfer_chunks WHERE session_id = ?1", [session_id]).map_err(|err| write_failure(&err))?;
    tx.execute("DELETE FROM memory_transfer_sessions WHERE id = ?1", [session_id]).map_err(|err| write_failure(&err))?;
    tx.commit().map_err(|err| write_failure(&err))?;
    let _ = now;
    Ok(MemoryTransferStreamResult { ok: true, session_id: Some(session_id.to_string()), state: Some("aborted".to_string()), entries: None, next_cursor: None, done: Some(true), accepted: None, total_staged: None, imported: None, code: None, reason: None })
}

#[allow(clippy::too_many_arguments)]
fn begin_import(conn: &mut Connection, session_id: &str, format: &str, format_version: u32, exported_at: &str, includes_secrets: bool, now: &str) -> Result<MemoryTransferStreamResult, DomainErrorInfo> {
    if !valid_session_id(session_id) { return Err(error::invalid("sessionId must be a non-empty bounded identifier")); }
    if format != TRANSFER_FORMAT && format != LEGACY_EXPORT_FORMAT { return Err(error::invalid("unsupported memory transfer format")); }
    if format_version == 0 || format_version > 2 { return Err(error(DomainErrorCode::Unsupported, "unsupported memory transfer format version")); }
    if includes_secrets { return Err(error::invalid("imports containing secrets are rejected")); }
    if exported_at.is_empty() || exported_at.len() > 128 { return Err(error::invalid("exportedAt must be a bounded timestamp")); }
    let meta = json!({ "format": format, "formatVersion": format_version, "exportedAt": exported_at, "includesSecrets": false });
    if let Some(session) = load_session(conn, session_id)? {
        if session.kind != "import" { return Err(error(DomainErrorCode::Conflict, "a transfer session already exists with another kind")); }
        let existing: Value = serde_json::from_str(&session.meta_json).unwrap_or(Value::Null);
        if existing != meta { return Err(error(DomainErrorCode::Conflict, "import session metadata does not match the staged session")); }
        let imported = parse_imported(session.result_json.as_deref()).or_else(|| session.result_json.as_deref().and_then(|raw| serde_json::from_str::<Value>(raw).ok().and_then(|value| serde_json::from_value(value.get("imported")?.clone()).ok())));
        let total = if session.state == "committed" { 0 } else { chunk_count(conn, session_id)? };
        return Ok(MemoryTransferStreamResult { ok: true, session_id: Some(session_id.to_string()), state: Some(session.state), entries: None, next_cursor: None, done: None, accepted: None, total_staged: Some(total), imported, code: None, reason: None });
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
    tx.execute("INSERT INTO memory_transfer_sessions(id, kind, state, meta_json, created_at, updated_at) VALUES (?1, 'import', 'staging', ?2, ?3, ?3)", params![session_id, meta.to_string(), now]).map_err(|err| write_failure(&err))?;
    tx.commit().map_err(|err| write_failure(&err))?;
    Ok(MemoryTransferStreamResult { ok: true, session_id: Some(session_id.to_string()), state: Some("staging".to_string()), entries: None, next_cursor: None, done: None, accepted: Some(0), total_staged: Some(0), imported: None, code: None, reason: None })
}

fn import_chunk(conn: &mut Connection, session_id: &str, sequence: u32, entries: Vec<MemoryTransferEntry>, now: &str, control: &JobControl) -> Result<MemoryTransferStreamResult, DomainErrorInfo> {
    if !valid_session_id(session_id) { return Err(error::invalid("sessionId must be a non-empty bounded identifier")); }
    if entries.len() > MAX_CHUNK_ENTRIES { return Err(error::invalid("import chunk has too many entries")); }
    let session = load_session(conn, session_id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "transfer session was not found"))?;
    if session.kind != "import" { return Err(error(DomainErrorCode::Conflict, "transfer session kind does not match the requested action")); }
    if session.state == "committed" {
        let imported = parse_imported(session.result_json.as_deref());
        return Ok(MemoryTransferStreamResult { ok: true, session_id: Some(session_id.to_string()), state: Some("committed".to_string()), entries: None, next_cursor: None, done: Some(true), accepted: Some(0), total_staged: Some(0), imported, code: None, reason: None });
    }
    if session.state != "staging" { return Err(error::invalid("import session is not accepting chunks")); }
    let allowed: HashSet<&str> = ["commitments", "evidence", "revisions", "relations", "taskExperiences", "memorySkills"].into_iter().collect();
    for entry in &entries {
        if !allowed.contains(entry.collection.as_str()) { return Err(error::invalid("import chunk has an unknown collection")); }
        if !entry.value.is_object() { return Err(error::invalid("import chunk entries must be objects")); }
    }
    let payload = serde_json::to_string(&entries).map_err(|_| error(DomainErrorCode::MemoryInvalidInput, "import chunk cannot be encoded"))?;
    if payload.len() > MAX_CHUNK_BYTES as usize * 4 { return Err(error::invalid("import chunk is too large")); }
    let existing: Option<String> = conn.query_row("SELECT payload FROM memory_transfer_chunks WHERE session_id = ?1 AND ordinal = ?2", params![session_id, sequence as i64], |row| row.get(0)).optional().map_err(|err| read_failure(&err))?;
    if let Some(existing) = existing {
        if existing != payload { return Err(error(DomainErrorCode::Conflict, "import chunk sequence already contains different content")); }
        let total = chunk_count(conn, session_id)?;
        return Ok(MemoryTransferStreamResult { ok: true, session_id: Some(session_id.to_string()), state: Some("staging".to_string()), entries: None, next_cursor: Some(sequence + 1), done: Some(false), accepted: Some(entries.len() as u32), total_staged: Some(total), imported: None, code: None, reason: None });
    }
    let total = chunk_count(conn, session_id)? as usize;
    if total + entries.len() > MAX_STAGED_ENTRIES { return Err(error::invalid("import has too many staged entries")); }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
    control.checkpoint()?;
    tx.execute("INSERT INTO memory_transfer_chunks(session_id, ordinal, payload) VALUES (?1, ?2, ?3)", params![session_id, sequence as i64, payload]).map_err(|err| write_failure(&err))?;
    tx.execute("UPDATE memory_transfer_sessions SET updated_at = ?2 WHERE id = ?1", params![session_id, now]).map_err(|err| write_failure(&err))?;
    control.checkpoint()?;
    tx.commit().map_err(|err| write_failure(&err))?;
    Ok(MemoryTransferStreamResult { ok: true, session_id: Some(session_id.to_string()), state: Some("staging".to_string()), entries: None, next_cursor: Some(sequence + 1), done: Some(false), accepted: Some(entries.len() as u32), total_staged: Some((total + entries.len()) as u32), imported: None, code: None, reason: None })
}

fn commit_import(conn: &mut Connection, session_id: &str, now: &str, control: &JobControl) -> Result<MemoryTransferStreamResult, DomainErrorInfo> {
    if !valid_session_id(session_id) { return Err(error::invalid("sessionId must be a non-empty bounded identifier")); }
    let session = load_session(conn, session_id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "transfer session was not found"))?;
    if session.kind != "import" { return Err(error(DomainErrorCode::Conflict, "transfer session kind does not match the requested action")); }
    if session.state == "committed" {
        let imported = parse_imported(session.result_json.as_deref());
        return Ok(MemoryTransferStreamResult { ok: true, session_id: Some(session_id.to_string()), state: Some("committed".to_string()), entries: None, next_cursor: None, done: Some(true), accepted: None, total_staged: Some(0), imported, code: None, reason: None });
    }
    if session.state != "staging" { return Err(error::invalid("import session is not ready to commit")); }
    let meta: Value = serde_json::from_str(&session.meta_json).map_err(|_| error(DomainErrorCode::MemoryLedgerUnavailable, "memory transfer staging is unreadable"))?;
    let format = meta.get("format").and_then(Value::as_str).unwrap_or(TRANSFER_FORMAT).to_string();
    let format_version = meta.get("formatVersion").and_then(Value::as_u64).unwrap_or(TRANSFER_FORMAT_VERSION as u64) as u32;
    let exported_at = meta.get("exportedAt").and_then(Value::as_str).unwrap_or(now).to_string();
    let mut data: Map<String, Value> = Map::new();
    for collection in ["commitments", "evidence", "revisions", "relations", "taskExperiences", "memorySkills"] { data.insert(collection.to_string(), Value::Array(Vec::new())); }
    let mut staged_entries = 0u32;
    {
        let mut statement = conn.prepare("SELECT payload FROM memory_transfer_chunks WHERE session_id = ?1 ORDER BY ordinal ASC").map_err(|err| read_failure(&err))?;
        let rows = statement.query_map([session_id], |row| row.get::<_, String>(0)).map_err(|err| read_failure(&err))?;
        for entry in rows {
            let payload = entry.map_err(|err| read_failure(&err))?;
            let parsed: Vec<MemoryTransferEntry> = serde_json::from_str(&payload).map_err(|_| error(DomainErrorCode::MemoryInvalidInput, "import chunk is unreadable"))?;
            for item in parsed {
                staged_entries += 1;
                if let Some(Value::Array(values)) = data.get_mut(&item.collection) { values.push(item.value); }
            }
            control.checkpoint()?;
        }
    }
    let export_meta = json!({ "schemaVersion": 10 });
    data.insert("schemaVersion".to_string(), export_meta["schemaVersion"].clone());
    let document = MemoryTransferDocument { format, format_version, exported_at, includes_secrets: false, data: Value::Object(data) };
    let outcome = import_data(conn, &document.data, control);
    match outcome {
        Ok(summary) => {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
            tx.execute("UPDATE memory_transfer_sessions SET state = 'committed', result_json = ?2, updated_at = ?3 WHERE id = ?1", params![session_id, serde_json::to_string(&summary).unwrap_or_else(|_| "{}".to_string()), now]).map_err(|err| write_failure(&err))?;
            tx.execute("DELETE FROM memory_transfer_chunks WHERE session_id = ?1", [session_id]).map_err(|err| write_failure(&err))?;
            tx.commit().map_err(|err| write_failure(&err))?;
            Ok(MemoryTransferStreamResult { ok: true, session_id: Some(session_id.to_string()), state: Some("committed".to_string()), entries: None, next_cursor: None, done: Some(true), accepted: Some(staged_entries), total_staged: Some(staged_entries), imported: Some(summary), code: None, reason: None })
        }
        Err(failure) => {
            if failure.code != DomainErrorCode::Cancelled {
                // A rejected import must leave no half-committed session or staged payload behind.
                let _ = conn.execute("DELETE FROM memory_transfer_chunks WHERE session_id = ?1", [session_id]);
                let _ = conn.execute("DELETE FROM memory_transfer_sessions WHERE id = ?1", [session_id]);
            }
            Err(failure)
        }
    }
}

fn abort_import(conn: &mut Connection, session_id: &str, now: &str) -> Result<MemoryTransferStreamResult, DomainErrorInfo> {
    if !valid_session_id(session_id) { return Err(error::invalid("sessionId must be a non-empty bounded identifier")); }
    let session = load_session(conn, session_id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "transfer session was not found"))?;
    if session.kind != "import" { return Err(error(DomainErrorCode::Conflict, "transfer session kind does not match the requested action")); }
    if session.state == "committed" { return Err(error(DomainErrorCode::MemoryInvalidTransition, "a committed import cannot be aborted")); }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
    tx.execute("DELETE FROM memory_transfer_chunks WHERE session_id = ?1", [session_id]).map_err(|err| write_failure(&err))?;
    tx.execute("DELETE FROM memory_transfer_sessions WHERE id = ?1", [session_id]).map_err(|err| write_failure(&err))?;
    tx.commit().map_err(|err| write_failure(&err))?;
    let _ = now;
    Ok(MemoryTransferStreamResult { ok: true, session_id: Some(session_id.to_string()), state: Some("aborted".to_string()), entries: None, next_cursor: None, done: Some(true), accepted: None, total_staged: Some(0), imported: None, code: None, reason: None })
}

fn import_status(conn: &Connection, session_id: &str) -> Result<MemoryTransferStreamResult, DomainErrorInfo> {
    if !valid_session_id(session_id) { return Err(error::invalid("sessionId must be a non-empty bounded identifier")); }
    let session = load_session(conn, session_id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "transfer session was not found"))?;
    let imported = parse_imported(session.result_json.as_deref());
    let total = if session.state == "committed" { 0 } else { chunk_count(conn, session_id)? };
    Ok(MemoryTransferStreamResult { ok: true, session_id: Some(session_id.to_string()), state: Some(session.state), entries: None, next_cursor: None, done: Some(false), accepted: None, total_staged: Some(total), imported, code: None, reason: None })
}

#[allow(dead_code)]
fn _keep_imports(_: &Connection) { let _ = store::unsupported; let _ = stream_error; }
