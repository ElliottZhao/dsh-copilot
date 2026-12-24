//! Portable export/import and plugin-owned export/backup copies. Secrets never leave the ledger.
use crate::error::{self, error, forbidden};
use crate::runtime::{CallRuntime, JobControl};
use crate::safety::{contains_secret_like_text, hash_text};
use crate::timeutil;
use dsh_copilot_contracts::core::{CallCtx, PrincipalKind};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{
    MemoryImportSummary, MemoryTransferCopy, MemoryTransferCopyKind, MemoryTransferDocument,
    MemoryTransferRequest, MemoryTransferResult,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Map, Value, json};
use std::collections::HashSet;

pub const TRANSFER_FORMAT: &str = "dsh-copilot-memory-transfer";
pub const LEGACY_EXPORT_FORMAT: &str = "dsh-copilot-memory-export";
pub const TRANSFER_FORMAT_VERSION: u32 = 1;
const MAX_IMPORT_ROWS: usize = 10_000;

fn read_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed")
}
fn write_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed")
}

pub(crate) fn require_non_agent(ctx: &CallCtx) -> Result<(), DomainErrorInfo> {
    if ctx.actor.principal.kind == PrincipalKind::Agent {
        return Err(forbidden("memory administration requires a host or user actor"));
    }
    Ok(())
}

fn row_value(row: &rusqlite::Row<'_>, columns: &[&str]) -> rusqlite::Result<Value> {
    let mut map = Map::new();
    for (index, column) in columns.iter().enumerate() {
        let value = row.get_ref(index)?;
        let converted = match value {
            rusqlite::types::ValueRef::Null => Value::Null,
            rusqlite::types::ValueRef::Integer(number) => json!(number),
            rusqlite::types::ValueRef::Real(number) => json!(number),
            rusqlite::types::ValueRef::Text(bytes) => Value::String(String::from_utf8_lossy(bytes).to_string()),
            rusqlite::types::ValueRef::Blob(bytes) => Value::String(hex::encode(bytes)),
        };
        map.insert((*column).to_string(), converted);
    }
    Ok(Value::Object(map))
}

fn secret_evidence(conn: &Connection) -> Result<(HashSet<String>, i64, i64), DomainErrorInfo> {
    let mut excluded = HashSet::new();
    let mut sensitivity_count = 0i64;
    let mut secret_like_count = 0i64;
    let mut statement = conn.prepare("SELECT id, sensitivity, excerpt, source_ref FROM evidence ORDER BY id ASC").map_err(|err| read_failure(&err))?;
    let mapped = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?))).map_err(|err| read_failure(&err))?;
    for entry in mapped {
        let (id, sensitivity, excerpt, source_ref) = entry.map_err(|err| read_failure(&err))?;
        if sensitivity == "secret" {
            excluded.insert(id);
            sensitivity_count += 1;
        } else if contains_secret_like_text(&excerpt) || contains_secret_like_text(&source_ref) {
            excluded.insert(id);
            secret_like_count += 1;
        }
    }
    Ok((excluded, sensitivity_count, secret_like_count))
}

pub fn export_document(conn: &Connection, exported_at: &str) -> Result<MemoryTransferDocument, DomainErrorInfo> {
    let (secret_ids, mut excluded_sensitivity, mut excluded_like) = secret_evidence(conn)?;
    let schema_version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0)).map_err(|err| read_failure(&err))?;

    let mut evidence = Vec::new();
    {
        let mut statement = conn.prepare("SELECT id, scope_type, scope_id, source_kind, source_session_id, source_event_seq, source_message_id, source_ref, excerpt, content_hash, occurred_at, recorded_at, source_trust, sensitivity, retention_status, created_at FROM evidence ORDER BY id ASC").map_err(|err| read_failure(&err))?;
        let rows = statement.query_map([], |row| row_value(row, &["id", "scopeType", "scopeId", "sourceKind", "sourceSessionId", "sourceEventSeq", "sourceMessageId", "sourceRef", "excerpt", "contentHash", "occurredAt", "recordedAt", "sourceTrust", "sensitivity", "retentionStatus", "createdAt"])).map_err(|err| read_failure(&err))?;
        for entry in rows {
            let raw = entry.map_err(|err| read_failure(&err))?;
            let Some(object) = raw.as_object() else { continue; };
            let id = object.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
            if secret_ids.contains(&id) { continue; }
            let mut map = Map::new();
            map.insert("id".to_string(), json!(id));
            map.insert("scope".to_string(), json!({ "type": object.get("scopeType"), "id": object.get("scopeId") }));
            for (from, to) in [("sourceKind", "sourceKind"), ("sourceSessionId", "sourceSessionId"), ("sourceEventSeq", "sourceEventSeq"), ("sourceMessageId", "sourceMessageId"), ("sourceRef", "sourceRef"), ("excerpt", "excerpt"), ("contentHash", "contentHash"), ("occurredAt", "occurredAt"), ("recordedAt", "recordedAt"), ("sourceTrust", "sourceTrust"), ("sensitivity", "sensitivity"), ("retentionStatus", "retentionStatus"), ("createdAt", "createdAt")] {
                if let Some(value) = object.get(from) {
                    if !value.is_null() { map.insert(to.to_string(), value.clone()); }
                }
            }
            evidence.push(Value::Object(map));
        }
    }

    let mut commitments = Vec::new();
    let mut included_commitments: HashSet<String> = HashSet::new();
    let mut links_by_commitment: std::collections::HashMap<String, Vec<Value>> = std::collections::HashMap::new();
    {
        let mut statement = conn.prepare("SELECT commitment_id, evidence_id, relation, linked_at FROM commitment_evidence ORDER BY commitment_id ASC, linked_at ASC, evidence_id ASC").map_err(|err| read_failure(&err))?;
        let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?))).map_err(|err| read_failure(&err))?;
        for entry in rows {
            let (commitment_id, evidence_id, relation, linked_at) = entry.map_err(|err| read_failure(&err))?;
            if secret_ids.contains(&evidence_id) { continue; }
            links_by_commitment.entry(commitment_id).or_default().push(json!({ "evidenceId": evidence_id, "relation": relation, "linkedAt": linked_at }));
        }
    }
    {
        let mut statement = conn.prepare("SELECT id, kind, status, scope_type, scope_id, content, excerpt, content_hash, evidence_id, source_trust, policy_version, generator_version, confidence, entrenchment, salience, user_confirmed, valid_from, valid_to, asserted_at, recorded_at, updated_at, supersedes_id, superseded_by_id, reason, predicate, policy_id, sensitivity, retention_status, retention_policy, derivation_json FROM commitments ORDER BY id ASC").map_err(|err| read_failure(&err))?;
        let rows = statement.query_map([], |row| row_value(row, &["id", "kind", "status", "scopeType", "scopeId", "content", "excerpt", "contentHash", "evidenceId", "sourceTrust", "policyVersion", "generatorVersion", "confidence", "entrenchment", "salience", "userConfirmed", "validFrom", "validTo", "assertedAt", "recordedAt", "updatedAt", "supersedesId", "supersededById", "reason", "predicate", "policyId", "sensitivity", "retentionStatus", "retentionPolicy", "derivationJson"])).map_err(|err| read_failure(&err))?;
        for entry in rows {
            let raw = entry.map_err(|err| read_failure(&err))?;
            let Some(object) = raw.as_object() else { continue; };
            let id = object.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
            let sensitivity = object.get("sensitivity").and_then(Value::as_str).unwrap_or("normal");
            let links = links_by_commitment.get(&id).cloned().unwrap_or_default();
            let linked_secret = links.iter().any(|link| link.get("evidenceId").and_then(Value::as_str).map(|value| secret_ids.contains(value)).unwrap_or(false));
            let content = object.get("content").and_then(Value::as_str).unwrap_or_default();
            let excerpt = object.get("excerpt").and_then(Value::as_str).unwrap_or_default();
            let reason = object.get("reason").and_then(Value::as_str).unwrap_or_default();
            let primary = object.get("evidenceId").and_then(Value::as_str);
            if sensitivity == "secret" || linked_secret || primary.map(|value| secret_ids.contains(value)).unwrap_or(false) {
                excluded_sensitivity += 1;
                continue;
            }
            if contains_secret_like_text(content) || contains_secret_like_text(excerpt) || contains_secret_like_text(reason) {
                excluded_like += 1;
                continue;
            }
            let mut map = Map::new();
            map.insert("id".to_string(), json!(id.clone()));
            map.insert("kind".to_string(), object.get("kind").cloned().unwrap_or(Value::Null));
            map.insert("status".to_string(), object.get("status").cloned().unwrap_or(Value::Null));
            map.insert("scope".to_string(), json!({ "type": object.get("scopeType"), "id": object.get("scopeId") }));
            for key in ["content", "excerpt", "contentHash", "evidenceId", "sourceTrust", "policyVersion", "generatorVersion", "confidence", "entrenchment", "salience", "userConfirmed", "validFrom", "validTo", "assertedAt", "recordedAt", "updatedAt", "supersedesId", "supersededById", "reason", "predicate", "policyId", "sensitivity", "retentionStatus", "retentionPolicy"] {
                if let Some(value) = object.get(key) {
                    if !value.is_null() { map.insert(key.to_string(), value.clone()); }
                }
            }
            if let Some(derivation) = object.get("derivationJson").and_then(Value::as_str) {
                if let Ok(parsed) = serde_json::from_str::<Value>(derivation) { map.insert("derivation".to_string(), parsed); }
            }
            map.insert("evidenceLinks".to_string(), Value::Array(links));
            included_commitments.insert(id);
            commitments.push(Value::Object(map));
        }
    }

    let mut revisions = Vec::new();
    {
        let mut statement = conn.prepare("SELECT commitment_id, revision, from_status, to_status, reason, actor, policy_version, generator_version, at, snapshot_json, policy_id, decision_code, details_json FROM commitment_revisions ORDER BY commitment_id ASC, revision ASC").map_err(|err| read_failure(&err))?;
        let rows = statement.query_map([], |row| row_value(row, &["commitmentId", "revision", "fromStatus", "toStatus", "reason", "actor", "policyVersion", "generatorVersion", "at", "snapshotJson", "policyId", "decisionCode", "detailsJson"])).map_err(|err| read_failure(&err))?;
        for entry in rows {
            let raw = entry.map_err(|err| read_failure(&err))?;
            let Some(object) = raw.as_object() else { continue; };
            let commitment_id = object.get("commitmentId").and_then(Value::as_str).unwrap_or_default().to_string();
            if !included_commitments.contains(&commitment_id) { continue; }
            let reason = object.get("reason").and_then(Value::as_str).unwrap_or_default();
            if contains_secret_like_text(reason) || contains_secret_like_text(object.get("snapshotJson").and_then(Value::as_str).unwrap_or_default()) || contains_secret_like_text(object.get("detailsJson").and_then(Value::as_str).unwrap_or_default()) { excluded_like += 1; continue; }
            let mut map = Map::new();
            map.insert("commitmentId".to_string(), json!(commitment_id));
            for key in ["revision", "fromStatus", "toStatus", "reason", "actor", "policyVersion", "generatorVersion", "at", "policyId", "decisionCode"] {
                if let Some(value) = object.get(key) { if !value.is_null() { map.insert(key.to_string(), value.clone()); } }
            }
            if let Some(snapshot) = object.get("snapshotJson").and_then(Value::as_str) { if let Ok(parsed) = serde_json::from_str::<Value>(snapshot) { map.insert("snapshot".to_string(), parsed); } }
            if let Some(details) = object.get("detailsJson").and_then(Value::as_str) { if let Ok(parsed) = serde_json::from_str::<Value>(details) { map.insert("details".to_string(), parsed); } }
            revisions.push(Value::Object(map));
        }
    }

    let mut relations = Vec::new();
    {
        let mut statement = conn.prepare("SELECT id, from_id, relation, to_id, weight, created_at FROM memory_relations ORDER BY created_at ASC, id ASC").map_err(|err| read_failure(&err))?;
        let rows = statement.query_map([], |row| row_value(row, &["id", "fromId", "relation", "toId", "weight", "createdAt"])).map_err(|err| read_failure(&err))?;
        for entry in rows {
            let raw = entry.map_err(|err| read_failure(&err))?;
            let Some(object) = raw.as_object() else { continue; };
            let from = object.get("fromId").and_then(Value::as_str).unwrap_or_default();
            let to = object.get("toId").and_then(Value::as_str).unwrap_or_default();
            let ok_from = from.starts_with("entity:") || included_commitments.contains(from) || from.strip_prefix("evidence:").map(|id| !secret_ids.contains(id)).unwrap_or(false);
            let ok_to = to.starts_with("entity:") || included_commitments.contains(to) || to.strip_prefix("evidence:").map(|id| !secret_ids.contains(id)).unwrap_or(false);
            if !ok_from || !ok_to { continue; }
            relations.push(raw);
        }
    }
    let _ = schema_version;
    // Task experiences: export with the Rust-owned sharing scope preserved and with provenance;
    // rows whose summary/findings look secret-like are excluded like other memory content.
    let mut task_experiences = Vec::new();
    {
        let mut statement = conn.prepare("SELECT id, status, task_id, project_id, child_session_id, run_id, provider, parent_session_id, root_session_id, root_turn, depth, stop_reason, outcome, result_summary, validated_findings_json, failure_modes_json, lessons_json, evidence_refs_json, lineage_json, promotion_method, promoted_commitment_id, promoted_at, started_at, ended_at, recorded_at, updated_at, scope_type, scope_id, copied_from FROM task_experiences ORDER BY id ASC").map_err(|err| read_failure(&err))?;
        let rows = statement.query_map([], |row| row_value(row, &["id", "status", "taskId", "projectId", "childSessionId", "runId", "provider", "parentSessionId", "rootSessionId", "rootTurn", "depth", "stopReason", "outcome", "resultSummary", "validatedFindingsJson", "failureModesJson", "lessonsJson", "evidenceRefsJson", "lineageJson", "promotionMethod", "promotedCommitmentId", "promotedAt", "startedAt", "endedAt", "recordedAt", "updatedAt", "scopeType", "scopeId", "copiedFrom"])).map_err(|err| read_failure(&err))?;
        for entry in rows {
            let raw = entry.map_err(|err| read_failure(&err))?;
            let Some(object) = raw.as_object() else { continue; };
            let text = |key: &str| object.get(key).and_then(Value::as_str).unwrap_or_default().to_string();
            let summary_text = text("resultSummary");
            let findings_text = text("validatedFindingsJson");
            let failure_text = text("failureModesJson");
            let lessons_text = text("lessonsJson");
            if contains_secret_like_text(&summary_text) || contains_secret_like_text(&findings_text) || contains_secret_like_text(&failure_text) || contains_secret_like_text(&lessons_text) { excluded_like += 1; continue; }
            let id = text("id");
            let provenance: Option<(String, i64, String, String, String)> = conn.query_row(
                "SELECT source_kind, trusted, intent, outcome_class, verification_run_ids_json FROM task_experience_provenance WHERE task_experience_id = ?1",
                [&id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            ).optional().map_err(|err| read_failure(&err))?;
            let mut map = Map::new();
            map.insert("id".into(), json!(id));
            map.insert("scope".into(), json!({ "type": object.get("scopeType"), "id": object.get("scopeId") }));
            for key in ["status", "taskId", "projectId", "childSessionId", "runId", "provider", "parentSessionId", "rootSessionId", "rootTurn", "depth", "stopReason", "outcome", "resultSummary", "promotionMethod", "promotedCommitmentId", "promotedAt", "startedAt", "endedAt", "recordedAt", "updatedAt", "copiedFrom"] {
                if let Some(value) = object.get(key) { if !value.is_null() { map.insert(key.to_string(), value.clone()); } }
            }
            for (from, to) in [("validatedFindingsJson", "validatedFindings"), ("failureModesJson", "failureModes"), ("lessonsJson", "lessons"), ("evidenceRefsJson", "evidenceRefs"), ("lineageJson", "lineage")] {
                if let Some(text_value) = object.get(from).and_then(Value::as_str) {
                    if let Ok(parsed) = serde_json::from_str::<Value>(text_value) { map.insert(to.to_string(), parsed); }
                }
            }
            if let Some((source_kind, trusted, intent, outcome_class, verification_run_ids_json)) = provenance {
                let verification_run_ids: Value = serde_json::from_str(&verification_run_ids_json).unwrap_or_else(|_| json!([]));
                map.insert("provenance".into(), json!({ "sourceKind": source_kind, "trusted": trusted != 0, "intent": intent, "outcomeClass": outcome_class, "verificationRunIds": verification_run_ids }));
            }
            task_experiences.push(Value::Object(map));
        }
    }

    let summary = json!({
        "commitments": commitments.len(), "evidence": evidence.len(), "revisions": revisions.len(),
        "relations": relations.len(), "taskExperiences": task_experiences.len(), "memorySkills": 0,
        "excludedSecretSensitivity": excluded_sensitivity, "excludedSecretLikeContent": excluded_like,
    });
    let data = json!({
        "schemaVersion": schema_version,
        "commitments": commitments, "evidence": evidence, "revisions": revisions, "relations": relations,
        "taskExperiences": task_experiences, "memorySkills": [], "summary": summary,
    });
    Ok(MemoryTransferDocument { format: TRANSFER_FORMAT.to_string(), format_version: TRANSFER_FORMAT_VERSION, exported_at: exported_at.to_string(), includes_secrets: false, data })
}

fn get_str<'a>(object: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    object.get(key).and_then(Value::as_str)
}

fn required_str<'a>(object: &'a Map<String, Value>, key: &str, max: usize) -> Result<&'a str, DomainErrorInfo> {
    let value = get_str(object, key).ok_or_else(|| error::invalid("import payload is invalid"))?;
    if value.is_empty() || value.chars().count() > max || value.contains('\0') {
        return Err(error::invalid("import payload is invalid"));
    }
    Ok(value)
}

fn optional_str(object: &Map<String, Value>, key: &str, max: usize) -> Result<Option<String>, DomainErrorInfo> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => {
            if value.chars().count() > max || value.contains('\0') { return Err(error::invalid("import payload is invalid")); }
            Ok(Some(value.clone()))
        }
        _ => Err(error::invalid("import payload is invalid")),
    }
}

fn parse_scope_value(value: Option<&Value>) -> Result<(String, String), DomainErrorInfo> {
    let object = value.and_then(Value::as_object).ok_or_else(|| error::invalid("import payload is invalid"))?;
    let kind = object.get("type").or_else(|| object.get("kind")).and_then(Value::as_str).ok_or_else(|| error::invalid("import payload is invalid"))?;
    let id = object.get("id").and_then(Value::as_str).ok_or_else(|| error::invalid("import payload is invalid"))?;
    let kind = match kind { "user" | "project" | "session" | "task" | "team" | "turn" | "workspace" => kind, _ => return Err(error::invalid("import payload is invalid")), };
    if id.is_empty() || id.chars().count() > 512 || id.contains('\0') { return Err(error::invalid("import payload is invalid")); }
    Ok((kind.to_string(), id.to_string()))
}

fn required_bool(object: &Map<String, Value>, key: &str, default: bool) -> bool {
    match object.get(key) {
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(value)) => value.as_i64().unwrap_or(0) != 0,
        _ => default,
    }
}

fn rejected_secret(object: &Map<String, Value>, fields: &[&str]) -> bool {
    for field in fields {
        if let Some(value) = object.get(*field).and_then(Value::as_str) {
            if contains_secret_like_text(value) { return true; }
        }
    }
    if let Some(snapshot) = object.get("snapshot") { if contains_secret_like_text(&snapshot.to_string()) { return true; } }
    if let Some(details) = object.get("details") { if contains_secret_like_text(&details.to_string()) { return true; } }
    false
}

pub fn import_data(conn: &mut Connection, data: &Value, control: &JobControl) -> Result<MemoryImportSummary, DomainErrorInfo> {
    let object = data.as_object().ok_or_else(|| error::invalid("import payload is invalid"))?;
    // Allow a wrapped legacy payload (full export object stored as data).
    let object = if object.get("format").and_then(Value::as_str).is_some() && object.get("data").and_then(Value::as_object).is_some() {
        object.get("data").and_then(Value::as_object).unwrap()
    } else { object };
    let array = |key: &str| -> Result<&Vec<Value>, DomainErrorInfo> {
        match object.get(key) {
            None | Some(Value::Null) => Err(error::invalid("import payload is invalid")),
            Some(Value::Array(rows)) => Ok(rows),
            _ => Err(error::invalid("import payload is invalid")),
        }
    };
    let empty: Vec<Value> = Vec::new();
    let commitments = object.get("commitments").and_then(Value::as_array).unwrap_or(&empty);
    let evidence = object.get("evidence").and_then(Value::as_array).unwrap_or(&empty);
    let revisions = object.get("revisions").and_then(Value::as_array).unwrap_or(&empty);
    let relations = object.get("relations").and_then(Value::as_array).unwrap_or(&empty);
    let task_experiences = object.get("taskExperiences").and_then(Value::as_array).unwrap_or(&empty);
    let _ = array;
    let total_rows = commitments.len() + evidence.len() + revisions.len() + relations.len() + task_experiences.len();
    if total_rows > MAX_IMPORT_ROWS { return Err(error::invalid("import payload has too many rows")); }

    // Validate the complete payload before touching any row so failures are all-or-nothing.
    for row in evidence {
        let row = row.as_object().ok_or_else(|| error::invalid("import payload is invalid"))?;
        required_str(row, "id", 256)?;
        parse_scope_value(row.get("scope"))?;
        for key in ["sourceKind", "sourceRef", "excerpt", "contentHash", "recordedAt", "sourceTrust"] { required_str(row, key, 4096)?; }
        let sensitivity = get_str(row, "sensitivity").unwrap_or("normal");
        if sensitivity == "secret" || rejected_secret(row, &["excerpt", "sourceRef"]) { return Err(error(DomainErrorCode::MemoryContentBlocked, "import payload contains secret material")); }
    }
    for row in commitments {
        let row = row.as_object().ok_or_else(|| error::invalid("import payload is invalid"))?;
        required_str(row, "id", 256)?;
        required_str(row, "content", 4_000)?;
        required_str(row, "excerpt", 4_000)?;
        required_str(row, "contentHash", 256)?;
        parse_scope_value(row.get("scope"))?;
        let kind = get_str(row, "kind").ok_or_else(|| error::invalid("import payload is invalid"))?;
        if !["fact", "decision", "preference", "constraint"].contains(&kind) { return Err(error::invalid("import payload is invalid")); }
        let status = get_str(row, "status").ok_or_else(|| error::invalid("import payload is invalid"))?;
        if !["candidate", "active", "disputed", "superseded", "retracted", "archived", "rejected"].contains(&status) { return Err(error::invalid("import payload is invalid")); }
        let sensitivity = get_str(row, "sensitivity").unwrap_or("normal");
        if sensitivity == "secret" || rejected_secret(row, &["content", "excerpt", "reason"]) { return Err(error(DomainErrorCode::MemoryContentBlocked, "import payload contains secret material")); }
        if let Some(links) = row.get("evidenceLinks") {
            let links = links.as_array().ok_or_else(|| error::invalid("import payload is invalid"))?;
            for link in links {
                let link = link.as_object().ok_or_else(|| error::invalid("import payload is invalid"))?;
                required_str(link, "evidenceId", 256)?;
            }
        }
    }
    for row in revisions {
        let row = row.as_object().ok_or_else(|| error::invalid("import payload is invalid"))?;
        required_str(row, "commitmentId", 256)?;
        required_str(row, "toStatus", 64)?;
        required_str(row, "reason", 4096)?;
        required_str(row, "actor", 256)?;
        if rejected_secret(row, &["reason"]) { return Err(error(DomainErrorCode::MemoryContentBlocked, "import payload contains secret material")); }
    }
    for row in relations {
        let row = row.as_object().ok_or_else(|| error::invalid("import payload is invalid"))?;
        required_str(row, "id", 256)?;
        required_str(row, "fromId", 512)?;
        required_str(row, "toId", 512)?;
        required_str(row, "relation", 256)?;
    }
    for row in task_experiences {
        let row = row.as_object().ok_or_else(|| error::invalid("import payload is invalid"))?;
        required_str(row, "id", 256)?;
        parse_scope_value(row.get("scope"))?;
        let task_id = required_str(row, "taskId", 512)?;
        required_str(row, "childSessionId", 512)?;
        required_str(row, "runId", 512)?;
        required_str(row, "provider", 200)?;
        required_str(row, "stopReason", 256)?;
        required_str(row, "outcome", 64)?;
        let summary_text = required_str(row, "resultSummary", 4_096)?;
        if contains_secret_like_text(summary_text) || rejected_secret(row, &["intent"]) { return Err(error(DomainErrorCode::MemoryContentBlocked, "import payload contains secret material")); }
        for key in ["validatedFindings", "failureModes", "lessons"] {
            if let Some(values) = row.get(key).and_then(Value::as_array) {
                for value in values { if contains_secret_like_text(value.to_string().as_str()) { return Err(error(DomainErrorCode::MemoryContentBlocked, "import payload contains secret material")); } }
            }
        }
        let status = get_str(row, "status").unwrap_or("candidate");
        if !["candidate", "promoted", "rejected"].contains(&status) { return Err(error::invalid("import payload is invalid")); }
        if row.get("lineage").is_some_and(|value| !value.is_object()) { return Err(error::invalid("import payload is invalid")); }
        let recorded_at = required_str(row, "recordedAt", 128)?;
        let started_at = get_str(row, "startedAt").unwrap_or(recorded_at);
        let ended_at = get_str(row, "endedAt").unwrap_or(recorded_at);
        let updated_at = get_str(row, "updatedAt").unwrap_or(recorded_at);
        let _ = task_id;
    }

    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
    tx.execute_batch("PRAGMA defer_foreign_keys = ON").map_err(|err| write_failure(&err))?;
    let mut summary = MemoryImportSummary { commitments: 0, evidence: 0, revisions: 0, memory_records: 0, skills: 0, task_experiences: 0 };
    let mut inserted_evidence: HashSet<String> = HashSet::new();
    let mut inserted_commitments: HashSet<String> = HashSet::new();
    let mut processed = 0usize;

    for row in evidence {
        processed += 1;
        if processed % 64 == 0 { control.checkpoint()?; }
        let row = row.as_object().unwrap();
        let id = required_str(row, "id", 256)?;
        if inserted_evidence.contains(id) { continue; }
        let exists: i64 = tx.query_row("SELECT COUNT(*) FROM evidence WHERE id = ?1", [id], |r| r.get(0)).map_err(|err| read_failure(&err))?;
        if exists > 0 { inserted_evidence.insert(id.to_string()); continue; }
        let (scope_type, scope_id) = parse_scope_value(row.get("scope"))?;
        let source_kind = get_str(row, "sourceKind").unwrap_or("imported");
        let source_ref = required_str(row, "sourceRef", 4096)?;
        let excerpt = required_str(row, "excerpt", 4096)?;
        let content_hash = required_str(row, "contentHash", 256)?;
        let recorded_at = required_str(row, "recordedAt", 128)?;
        let source_trust = get_str(row, "sourceTrust").unwrap_or("imported");
        let sensitivity = get_str(row, "sensitivity").unwrap_or("normal");
        let retention_status = get_str(row, "retentionStatus").unwrap_or("active");
        let created_at = get_str(row, "createdAt").unwrap_or(recorded_at);
        let changed = tx.execute(
            "INSERT INTO evidence(id, scope_type, scope_id, source_kind, source_session_id, source_event_seq, source_message_id, source_ref, excerpt, content_hash, occurred_at, recorded_at, source_trust, sensitivity, retention_status, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
            params![id, scope_type, scope_id, source_kind,
                optional_str(row, "sourceSessionId", 256)?, row.get("sourceEventSeq").and_then(Value::as_i64), optional_str(row, "sourceMessageId", 256)?,
                source_ref, excerpt, content_hash, optional_str(row, "occurredAt", 128)?, recorded_at, source_trust, sensitivity, retention_status, created_at],
        ).map_err(|err| write_failure(&err))?;
        if changed > 0 { summary.evidence += 1; inserted_evidence.insert(id.to_string()); }
    }

    for row in commitments {
        processed += 1;
        if processed % 64 == 0 { control.checkpoint()?; }
        let row = row.as_object().unwrap();
        let id = required_str(row, "id", 256)?;
        if inserted_commitments.contains(id) { continue; }
        let exists: i64 = tx.query_row("SELECT COUNT(*) FROM commitments WHERE id = ?1", [id], |r| r.get(0)).map_err(|err| read_failure(&err))?;
        if exists > 0 { inserted_commitments.insert(id.to_string()); continue; }
        let (scope_type, scope_id) = parse_scope_value(row.get("scope"))?;
        let kind = get_str(row, "kind").unwrap_or("fact");
        let status = get_str(row, "status").unwrap_or("candidate");
        let content = required_str(row, "content", 4_000)?;
        let excerpt = required_str(row, "excerpt", 4_000)?;
        let content_hash = required_str(row, "contentHash", 256)?;
        let evidence_id = optional_str(row, "evidenceId", 256)?.filter(|value| {
            tx.query_row("SELECT COUNT(*) FROM evidence WHERE id = ?1", [value], |r| r.get::<_, i64>(0)).unwrap_or(0) > 0
        });
        let source_trust = get_str(row, "sourceTrust").unwrap_or("imported");
        let policy_version = get_str(row, "policyVersion").unwrap_or("imported");
        let generator_version = get_str(row, "generatorVersion").unwrap_or("imported");
        let asserted_at = get_str(row, "assertedAt").unwrap_or("1970-01-01T00:00:00.000Z");
        let recorded_at = get_str(row, "recordedAt").unwrap_or(asserted_at);
        let updated_at = get_str(row, "updatedAt").unwrap_or(recorded_at);
        let sensitivity = get_str(row, "sensitivity").unwrap_or("normal");
        let retention_status = get_str(row, "retentionStatus").unwrap_or("active");
        let supersedes = optional_str(row, "supersedesId", 256)?.filter(|value| tx.query_row("SELECT COUNT(*) FROM commitments WHERE id = ?1", [value], |r| r.get::<_, i64>(0)).unwrap_or(0) > 0);
        let superseded_by = optional_str(row, "supersededById", 256)?.filter(|value| tx.query_row("SELECT COUNT(*) FROM commitments WHERE id = ?1", [value], |r| r.get::<_, i64>(0)).unwrap_or(0) > 0);
        let derivation_json = row.get("derivation").map(Value::to_string);
        let changed = tx.execute(
            "INSERT INTO commitments(id, kind, status, scope_type, scope_id, content, excerpt, content_hash, evidence_id, source_trust, policy_version, generator_version, confidence, entrenchment, salience, user_confirmed, valid_from, valid_to, asserted_at, recorded_at, updated_at, supersedes_id, superseded_by_id, reason, predicate, policy_id, sensitivity, retention_status, retention_policy, derivation_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30)",
            params![id, kind, status, scope_type, scope_id, content, excerpt, content_hash, evidence_id, source_trust, policy_version, generator_version,
                row.get("confidence").and_then(Value::as_f64), row.get("entrenchment").and_then(Value::as_f64), row.get("salience").and_then(Value::as_f64),
                if required_bool(row, "userConfirmed", false) { 1 } else { 0 }, optional_str(row, "validFrom", 128)?, optional_str(row, "validTo", 128)?,
                asserted_at, recorded_at, updated_at, supersedes, superseded_by, optional_str(row, "reason", 4096)?, optional_str(row, "predicate", 512)?, optional_str(row, "policyId", 256)?,
                sensitivity, retention_status, optional_str(row, "retentionPolicy", 128)?, derivation_json],
        ).map_err(|err| write_failure(&err))?;
        if changed > 0 {
            summary.commitments += 1;
            inserted_commitments.insert(id.to_string());
            if let Some(links) = row.get("evidenceLinks").and_then(Value::as_array) {
                for link in links {
                    let Some(link) = link.as_object() else { continue; };
                    let Some(evidence) = get_str(link, "evidenceId") else { continue; };
                    let relation = get_str(link, "relation").unwrap_or("supporting");
                    let linked_at = get_str(link, "linkedAt").unwrap_or(updated_at);
                    let exists: i64 = tx.query_row("SELECT COUNT(*) FROM evidence WHERE id = ?1", [evidence], |r| r.get(0)).map_err(|err| read_failure(&err))?;
                    if exists == 0 { continue; }
                    tx.execute("INSERT OR IGNORE INTO commitment_evidence(commitment_id, evidence_id, relation, linked_at) VALUES (?1, ?2, ?3, ?4)", params![id, evidence, relation, linked_at]).map_err(|err| write_failure(&err))?;
                }
            }
        }
    }

    for row in revisions {
        processed += 1;
        if processed % 64 == 0 { control.checkpoint()?; }
        let row = row.as_object().unwrap();
        let commitment_id = required_str(row, "commitmentId", 256)?;
        let exists: i64 = tx.query_row("SELECT COUNT(*) FROM commitments WHERE id = ?1", [commitment_id], |r| r.get(0)).map_err(|err| read_failure(&err))?;
        if exists == 0 { continue; }
        let revision = row.get("revision").and_then(Value::as_i64).ok_or_else(|| error::invalid("import payload is invalid"))?;
        let to_status = required_str(row, "toStatus", 64)?;
        let reason = required_str(row, "reason", 4096)?;
        let actor = required_str(row, "actor", 256)?;
        let policy_version = get_str(row, "policyVersion").unwrap_or("imported");
        let generator_version = get_str(row, "generatorVersion").unwrap_or("imported");
        let at = get_str(row, "at").unwrap_or("1970-01-01T00:00:00.000Z");
        let snapshot_json = row.get("snapshot").map(Value::to_string).unwrap_or_else(|| "{}".to_string());
        let details_json = row.get("details").map(Value::to_string);
        let changed = tx.execute(
            "INSERT OR IGNORE INTO commitment_revisions(commitment_id, revision, from_status, to_status, reason, actor, policy_version, generator_version, at, snapshot_json, policy_id, decision_code, details_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            params![commitment_id, revision, optional_str(row, "fromStatus", 64)?, to_status, reason, actor, policy_version, generator_version, at, snapshot_json, optional_str(row, "policyId", 256)?, optional_str(row, "decisionCode", 128)?, details_json],
        ).map_err(|err| write_failure(&err))?;
        if changed > 0 { summary.revisions += 1; }
    }

    for row in relations {
        processed += 1;
        if processed % 64 == 0 { control.checkpoint()?; }
        let row = row.as_object().unwrap();
        let id = required_str(row, "id", 256)?;
        let from_id = required_str(row, "fromId", 512)?;
        let to_id = required_str(row, "toId", 512)?;
        let relation = required_str(row, "relation", 256)?;
        let weight = row.get("weight").and_then(Value::as_f64).unwrap_or(1.0);
        let created_at = get_str(row, "createdAt").unwrap_or("1970-01-01T00:00:00.000Z");
        let changed = tx.execute("INSERT OR IGNORE INTO memory_relations(id, from_id, relation, to_id, weight, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)", params![id, from_id, relation, to_id, weight, created_at]).map_err(|err| write_failure(&err))?;
        let _ = changed;
    }

    // Derived maintenance index and consolidation artifacts are rebuilt; they never carry authoritative state.

    // Task experiences: scope is preserved verbatim and provenance is restored beside the row.
    for row in task_experiences {
        processed += 1;
        if processed % 64 == 0 { control.checkpoint()?; }
        let row = row.as_object().unwrap();
        let id = required_str(row, "id", 256)?;
        let exists: i64 = tx.query_row("SELECT COUNT(*) FROM task_experiences WHERE id = ?1", [id], |r| r.get(0)).map_err(|err| read_failure(&err))?;
        if exists > 0 { continue; }
        let (scope_type, scope_id) = parse_scope_value(row.get("scope"))?;
        let task_id = required_str(row, "taskId", 512)?;
        let child_session_id = required_str(row, "childSessionId", 512)?;
        let run_id = required_str(row, "runId", 512)?;
        let provider = required_str(row, "provider", 200)?;
        let stop_reason = required_str(row, "stopReason", 256)?;
        let outcome = required_str(row, "outcome", 64)?;
        let result_summary = required_str(row, "resultSummary", 4_096)?;
        let recorded_at = required_str(row, "recordedAt", 128)?;
        let started_at = get_str(row, "startedAt").unwrap_or(recorded_at);
        let ended_at = get_str(row, "endedAt").unwrap_or(recorded_at);
        let updated_at = get_str(row, "updatedAt").unwrap_or(recorded_at);
        let status = get_str(row, "status").unwrap_or("candidate");
        let parent_session_id = optional_str(row, "parentSessionId", 512)?.unwrap_or_default();
        let root_session_id = optional_str(row, "rootSessionId", 512)?.unwrap_or_else(|| task_id.to_string());
        let root_turn = row.get("rootTurn").and_then(Value::as_i64).unwrap_or(0);
        let depth = row.get("depth").and_then(Value::as_i64).unwrap_or(1);
        let json_column = |key: &str, default: &str| row.get(key).map(Value::to_string).unwrap_or_else(|| default.to_string());
        let validated_json = json_column("validatedFindings", "[]");
        let failure_json = json_column("failureModes", "[]");
        let lessons_json = json_column("lessons", "[]");
        let evidence_json = json_column("evidenceRefs", "[]");
        let lineage_json = json_column("lineage", "{}");
        let promoted_commitment_id = optional_str(row, "promotedCommitmentId", 256)?.filter(|value| {
            tx.query_row("SELECT COUNT(*) FROM commitments WHERE id = ?1", [value], |r| r.get::<_, i64>(0)).unwrap_or(0) > 0
        });
        let promoted_at = if promoted_commitment_id.is_some() { optional_str(row, "promotedAt", 128)? } else { None };
        let changed = tx.execute(
            "INSERT INTO task_experiences(id, record_type, layer, status, task_id, project_id, child_session_id, run_id, provider, parent_session_id, root_session_id, root_turn, depth, stop_reason, outcome, result_summary, validated_findings_json, failure_modes_json, lessons_json, evidence_refs_json, lineage_json, promotion_method, promoted_commitment_id, promoted_at, started_at, ended_at, recorded_at, updated_at, scope_type, scope_id, copied_from) VALUES (?1, 'task_experience', 'history_candidate', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29)",
            params![id, status, task_id, optional_str(row, "projectId", 256)?, child_session_id, run_id, provider, parent_session_id, root_session_id, root_turn, depth,
                stop_reason, outcome, result_summary, validated_json, failure_json, lessons_json, evidence_json, lineage_json,
                optional_str(row, "promotionMethod", 256)?, promoted_commitment_id, promoted_at, started_at, ended_at, recorded_at, updated_at,
                scope_type, scope_id, optional_str(row, "copiedFrom", 128)?],
        ).map_err(|err| write_failure(&err))?;
        if changed == 0 { continue; }
        summary.task_experiences += 1;
        if let Some(provenance) = row.get("provenance").and_then(Value::as_object) {
            let source_kind = get_str(provenance, "sourceKind").unwrap_or("local_subagent");
            let trusted = required_bool(provenance, "trusted", source_kind == "main_agent" || source_kind == "local_subagent");
            let intent = optional_str(provenance, "intent", 512)?.unwrap_or_default();
            let outcome_class = get_str(provenance, "outcomeClass").unwrap_or("completed_unverified");
            let verification_run_ids_json = provenance.get("verificationRunIds").map(Value::to_string).unwrap_or_else(|| "[]".to_string());
            tx.execute(
                "INSERT OR REPLACE INTO task_experience_provenance(task_experience_id, source_kind, trusted, intent, outcome_class, verification_run_ids_json, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
                params![id, source_kind, if trusted { 1 } else { 0 }, intent, outcome_class, verification_run_ids_json, recorded_at],
            ).map_err(|err| write_failure(&err))?;
        }
    }

    tx.execute("DELETE FROM memory_maintenance_index", []).map_err(|err| write_failure(&err))?;
    tx.execute("INSERT INTO memory_maintenance_index(commitment_id, content_hash, indexed_at) SELECT id, content_hash, ?1 FROM commitments ORDER BY id ASC", [timeutil::now_iso()]).map_err(|err| write_failure(&err))?;
    let _ = tx.execute("DELETE FROM consolidation_artifacts", []);
    control.checkpoint()?;
    tx.commit().map_err(|err| write_failure(&err))?;
    Ok(summary)
}

fn document_data(document: &MemoryTransferDocument) -> Result<&Value, DomainErrorInfo> {
    if document.includes_secrets { return Err(error::invalid("imports containing secrets are rejected")); }
    if document.format != TRANSFER_FORMAT && document.format != LEGACY_EXPORT_FORMAT {
        return Err(error::invalid("unsupported memory transfer format"));
    }
    if document.format_version == 0 || document.format_version > 2 {
        return Err(error(DomainErrorCode::Unsupported, "unsupported memory transfer format version"));
    }
    if document.format == LEGACY_EXPORT_FORMAT {
        // Legacy payloads were passed with their full object in data by thin wrappers; validate as object.
        if !document.data.is_object() { return Err(error::invalid("import payload is invalid")); }
    }
    Ok(&document.data)
}

pub(crate) fn execute_transfer(conn: &mut Connection, request: MemoryTransferRequest, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryTransferResult, DomainErrorInfo> {
    require_non_agent(ctx)?;
    control.checkpoint()?;
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    match request {
        MemoryTransferRequest::Export => {
            let document = export_document(conn, &now)?;
            Ok(MemoryTransferResult { ok: true, document: Some(document), copy: None, copies: None, imported: None, deleted: None, code: None, reason: None })
        }
        MemoryTransferRequest::Import { document } => {
            let data = document_data(&document)?;
            let imported = import_data(conn, data, control)?;
            Ok(MemoryTransferResult { ok: true, document: None, copy: None, copies: None, imported: Some(imported), deleted: None, code: None, reason: None })
        }
        MemoryTransferRequest::CreateExport => create_copy(conn, MemoryTransferCopyKind::Export, &now, runtime, ctx, control),
        MemoryTransferRequest::CreateBackup => create_copy(conn, MemoryTransferCopyKind::Backup, &now, runtime, ctx, control),
        MemoryTransferRequest::ListCopies => {
            let copies = list_copies(conn)?;
            Ok(MemoryTransferResult { ok: true, document: None, copy: None, copies: Some(copies), imported: None, deleted: None, code: None, reason: None })
        }
        MemoryTransferRequest::GetCopy { id } => {
            if id.is_empty() || id.len() > 256 { return Err(error::invalid("copy id must be a non-empty bounded string")); }
            let row: Option<(String, String, i64, String, String, i64, String)> = conn.query_row("SELECT id, kind, schema_version, created_at, sha256, size, payload_json FROM export_copies WHERE id = ?1", [&id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?))).optional().map_err(|err| read_failure(&err))?;
            let Some((id, kind, schema_version, created_at, sha256, size, payload_json)) = row else { return Err(error(DomainErrorCode::MemoryNotFound, "memory copy was not found")); };
            let document = decode_copy_document(&payload_json, &created_at)?;
            let copy = MemoryTransferCopy { id, kind: parse_copy_kind(&kind), created_at, schema_version: schema_version.max(0) as u32, sha256, size: size.max(0) as u64 };
            Ok(MemoryTransferResult { ok: true, document: Some(document), copy: Some(copy), copies: None, imported: None, deleted: None, code: None, reason: None })
        }
        MemoryTransferRequest::DeleteCopy { id } => {
            if id.is_empty() || id.len() > 256 { return Err(error::invalid("copy id must be a non-empty bounded string")); }
            let deleted = conn.execute("DELETE FROM export_copies WHERE id = ?1", [&id]).map_err(|err| write_failure(&err))? > 0;
            Ok(MemoryTransferResult { ok: true, document: None, copy: None, copies: None, imported: None, deleted: Some(deleted), code: None, reason: None })
        }
    }
}

fn parse_copy_kind(kind: &str) -> MemoryTransferCopyKind {
    if kind == "backup" { MemoryTransferCopyKind::Backup } else { MemoryTransferCopyKind::Export }
}

fn decode_copy_document(payload_json: &str, created_at: &str) -> Result<MemoryTransferDocument, DomainErrorInfo> {
    let payload: Value = serde_json::from_str(payload_json).map_err(|_| error(DomainErrorCode::MemoryLedgerUnavailable, "memory copy is unreadable"))?;
    let object = payload.as_object().ok_or_else(|| error(DomainErrorCode::MemoryLedgerUnavailable, "memory copy is unreadable"))?;
    if object.get("format").and_then(Value::as_str) == Some(TRANSFER_FORMAT) && object.get("data").is_some() {
        let parsed: MemoryTransferDocument = serde_json::from_value(payload.clone()).map_err(|_| error(DomainErrorCode::MemoryLedgerUnavailable, "memory copy is unreadable"))?;
        return Ok(parsed);
    }
    let exported_at = object.get("exportedAt").and_then(Value::as_str).unwrap_or(created_at).to_string();
    Ok(MemoryTransferDocument { format: TRANSFER_FORMAT.to_string(), format_version: TRANSFER_FORMAT_VERSION, exported_at, includes_secrets: false, data: payload })
}

fn create_copy(conn: &mut Connection, kind: MemoryTransferCopyKind, now: &str, runtime: CallRuntime, ctx: &CallCtx, control: &JobControl) -> Result<MemoryTransferResult, DomainErrorInfo> {
    let _ = ctx;
    let id = runtime.ids().next()?;
    control.checkpoint()?;
    let document = export_document(conn, now)?;
    let payload = serde_json::to_string(&document).map_err(|_| error(DomainErrorCode::Internal, "memory export encoding failed"))?;
    let sha256 = hash_text(&payload);
    let size = payload.len() as i64;
    let schema_version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0)).map_err(|err| read_failure(&err))?;
    let summary = document.data.get("summary").cloned().unwrap_or_else(|| json!({}));
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
    tx.execute(
        "INSERT INTO export_copies(id, kind, schema_version, created_at, sha256, size, summary_json, payload_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![id, if kind == MemoryTransferCopyKind::Backup { "backup" } else { "export" }, schema_version, now, sha256, size, summary.to_string(), payload],
    ).map_err(|err| write_failure(&err))?;
    control.checkpoint()?;
    tx.commit().map_err(|err| write_failure(&err))?;
    let copy = MemoryTransferCopy { id, kind, created_at: now.to_string(), schema_version: schema_version.max(0) as u32, sha256, size: size.max(0) as u64 };
    Ok(MemoryTransferResult { ok: true, document: None, copy: Some(copy), copies: None, imported: None, deleted: None, code: None, reason: None })
}

fn list_copies(conn: &Connection) -> Result<Vec<MemoryTransferCopy>, DomainErrorInfo> {
    let mut statement = conn.prepare("SELECT id, kind, schema_version, created_at, sha256, size FROM export_copies ORDER BY created_at DESC, id ASC").map_err(|err| read_failure(&err))?;
    let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?, row.get::<_, String>(3)?, row.get::<_, String>(4)?, row.get::<_, i64>(5)?))).map_err(|err| read_failure(&err))?;
    let mut copies = Vec::new();
    for entry in rows {
        let (id, kind, schema_version, created_at, sha256, size) = entry.map_err(|err| read_failure(&err))?;
        copies.push(MemoryTransferCopy { id, kind: parse_copy_kind(&kind), created_at, schema_version: schema_version.max(0) as u32, sha256, size: size.max(0) as u64 });
    }
    Ok(copies)
}
