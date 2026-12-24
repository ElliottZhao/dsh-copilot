//! Memory skill proposals, versioned lifecycle, trust tiers, and the durable publication outbox.
//! The Rust core decides publish/withdraw intent; the host PublicationGate only executes receipts.
use crate::error::{self, error};
use crate::governance::store::{normalize_reason, parse_timestamp};
use crate::governance::tasks::load_experience_record;
use crate::runtime::{CallRuntime, JobControl};
use crate::safety::{bounded_text, contains_secret_like_text};
use crate::scopes::{actor_can_read, actor_can_write, parse_scope_kind, scope_kind_str};
use crate::timeutil;
use dsh_copilot_contracts::core::{CallCtx, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::MemoryGovernResult;
use dsh_copilot_contracts::memory_credit::SkillCascadeEntry;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};

const GENERATOR_VERSION: &str = "dsh-copilot-memory/skill-governance-1";

#[derive(Debug, Clone)]
struct SkillRow {
    id: String, name: String, description: String, content: String, status: String, version: u32,
    revision: u32, disable_model_invocation: i64, source_kind: String, source_task_experience_id: Option<String>,
    source_metadata_json: String, scope_type: String, scope_id: String, scope_label: String,
    file_path: Option<String>, created_at: String, updated_at: String, confirmed_at: Option<String>,
    rejected_at: Option<String>, retracted_at: Option<String>, reason: Option<String>,
}
#[derive(Debug, Clone)]
struct TrustRow {
    trust_tier: String, lifecycle: String, auto_published: i64, model_gate_verified: i64,
    suspended_at: Option<String>, suspended_reason: Option<String>, revoked_at: Option<String>, revoked_reason: Option<String>,
}
#[derive(Debug, Clone)]
struct VersionRow {
    version: u32, revision: u32, description: String, content: String, model_invocable: i64,
    trust_tier: String, lifecycle: String, reason: String, created_by: String,
    source_task_experience_id: Option<String>, created_at: String,
}

fn skill_columns() -> &'static str {
    "id, name, description, content, status, version, revision, disable_model_invocation, source_kind, source_task_experience_id, source_metadata_json, scope_type, scope_id, scope_label, file_path, created_at, updated_at, confirmed_at, rejected_at, retracted_at, reason"
}
fn skill_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SkillRow> {
    Ok(SkillRow {
        id: row.get(0)?, name: row.get(1)?, description: row.get(2)?, content: row.get(3)?, status: row.get(4)?,
        version: row.get::<_, i64>(5)?.max(0) as u32, revision: row.get::<_, i64>(6)?.max(0) as u32,
        disable_model_invocation: row.get(7)?, source_kind: row.get(8)?, source_task_experience_id: row.get(9)?,
        source_metadata_json: row.get(10)?, scope_type: row.get(11)?, scope_id: row.get(12)?, scope_label: row.get(13)?,
        file_path: row.get(14)?, created_at: row.get(15)?, updated_at: row.get(16)?, confirmed_at: row.get(17)?,
        rejected_at: row.get(18)?, retracted_at: row.get(19)?, reason: row.get(20)?,
    })
}
fn load_by_id(conn: &Connection, id: &str) -> Result<Option<SkillRow>, DomainErrorInfo> {
    conn.query_row(&format!("SELECT {} FROM memory_skill_records WHERE id = ?1", skill_columns()), [id], skill_from_row)
        .optional().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))
}
fn load_by_name(conn: &Connection, name: &str) -> Result<Option<SkillRow>, DomainErrorInfo> {
    conn.query_row(&format!("SELECT {} FROM memory_skill_records WHERE name = ?1", skill_columns()), [name], skill_from_row)
        .optional().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))
}
fn load_by_accessor(conn: &Connection, accessor: &str) -> Result<Option<SkillRow>, DomainErrorInfo> {
    if accessor.is_empty() || accessor.len() > 128 { return Ok(None); }
    Ok(load_by_id(conn, accessor)?.or(load_by_name(conn, accessor)?))
}
fn load_trust(conn: &Connection, row: &SkillRow) -> Result<TrustRow, DomainErrorInfo> {
    let found: Option<TrustRow> = conn.query_row(
        "SELECT trust_tier, lifecycle, auto_published, model_gate_verified, suspended_at, suspended_reason, revoked_at, revoked_reason FROM memory_skill_trust WHERE skill_id = ?1",
        [&row.id], |r| Ok(TrustRow { trust_tier: r.get(0)?, lifecycle: r.get(1)?, auto_published: r.get(2)?, model_gate_verified: r.get(3)?, suspended_at: r.get(4)?, suspended_reason: r.get(5)?, revoked_at: r.get(6)?, revoked_reason: r.get(7)? }),
    ).optional().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    Ok(found.unwrap_or_else(|| {
        let (tier, lifecycle) = match row.status.as_str() {
            "active" => ("provisional", "provisional"), "retracted" => ("draft", "revoked"), "rejected" => ("draft", "revoked"), _ => ("draft", "draft"),
        };
        TrustRow { trust_tier: tier.into(), lifecycle: lifecycle.into(), auto_published: 0, model_gate_verified: 0, suspended_at: None, suspended_reason: None, revoked_at: None, revoked_reason: None }
    }))
}

fn scope_of(row: &SkillRow) -> ScopeRef { ScopeRef { kind: parse_scope_kind(&row.scope_type), id: row.scope_id.clone() } }
fn visible(conn: &Connection, row: &SkillRow, ctx: &CallCtx) -> bool { actor_can_read(conn, &ctx.actor, &scope_of(row)) }
fn skill_or_hidden(conn: &Connection, id: &str, ctx: &CallCtx) -> Result<SkillRow, DomainErrorInfo> {
    let row = load_by_accessor(conn, id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "memory skill not found"))?;
    if !visible(conn, &row, ctx) { return Err(error(DomainErrorCode::MemoryNotFound, "memory skill not found")); }
    Ok(row)
}

fn skill_or_hidden_for_write(conn: &Connection, id: &str, ctx: &CallCtx) -> Result<SkillRow, DomainErrorInfo> {
    let row = load_by_accessor(conn, id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "memory skill not found"))?;
    if !actor_can_write(conn, &ctx.actor, &scope_of(&row)) { return Err(error(DomainErrorCode::MemoryNotFound, "memory skill not found")); }
    Ok(row)
}

fn audit_entries(conn: &Connection, skill_id: &str) -> Result<Vec<Value>, DomainErrorInfo> {
    let mut statement = conn.prepare("SELECT id, revision, version, action, from_status, to_status, actor, reason, at, snapshot_json FROM memory_skill_audit WHERE skill_id = ?1 ORDER BY id ASC")
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let rows = statement.query_map([skill_id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?, r.get::<_, String>(3)?, r.get::<_, Option<String>>(4)?, r.get::<_, String>(5)?, r.get::<_, String>(6)?, r.get::<_, String>(7)?, r.get::<_, String>(8)?, r.get::<_, String>(9)?)))
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let mut entries = Vec::new();
    for entry in rows {
        let (id, revision, version, action, from, to, actor, reason, at, snapshot) = entry.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
        entries.push(json!({ "id": id, "skillId": skill_id, "revision": revision, "version": version, "action": action, "fromStatus": from, "toStatus": to, "actor": actor, "reason": reason, "at": at, "snapshot": serde_json::from_str::<Value>(&snapshot).unwrap_or(Value::Null) }));
    }
    Ok(entries)
}

fn versions(conn: &Connection, skill_id: &str) -> Result<Vec<Value>, DomainErrorInfo> {
    let mut statement = conn.prepare("SELECT version, revision, description, content, model_invocable, trust_tier, lifecycle, reason, created_by, source_task_experience_id, created_at FROM memory_skill_versions WHERE skill_id = ?1 ORDER BY version ASC")
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let rows = statement.query_map([skill_id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, i64>(4)?, r.get::<_, String>(5)?, r.get::<_, String>(6)?, r.get::<_, String>(7)?, r.get::<_, String>(8)?, r.get::<_, Option<String>>(9)?, r.get::<_, String>(10)?)))
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let mut out = Vec::new();
    for entry in rows {
        let (version, revision, description, content, model, trust, lifecycle, reason, created_by, source, created_at) = entry.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
        out.push(json!({ "skillId": skill_id, "version": version, "revision": revision, "description": description, "content": content, "modelInvocable": model != 0, "trustTier": trust, "lifecycle": lifecycle, "reason": reason, "createdBy": created_by, "sourceTaskExperienceId": source, "createdAt": created_at }));
    }
    Ok(out)
}

fn skill_view(conn: &Connection, row: &SkillRow) -> Result<Value, DomainErrorInfo> {
    let trust = load_trust(conn, row)?;
    let mut value = json!({
        "id": row.id, "name": row.name, "description": row.description, "content": row.content,
        "status": row.status, "version": row.version, "revision": row.revision,
        "scope": { "kind": scope_kind_str(scope_of(row).kind), "id": row.scope_id },
        "source": { "kind": row.source_kind, "taskExperienceId": row.source_task_experience_id, "generatorVersion": GENERATOR_VERSION },
        "disableModelInvocation": row.disable_model_invocation != 0,
        "modelInvocable": row.disable_model_invocation == 0,
        "trustTier": trust.trust_tier, "lifecycle": trust.lifecycle,
        "autoPublished": trust.auto_published != 0, "modelGateVerified": trust.model_gate_verified != 0,
        "candidate": row.status == "candidate", "loadable": row.status == "active" && trust.lifecycle != "draft",
        "createdAt": row.created_at, "updatedAt": row.updated_at,
        "audit": audit_entries(conn, &row.id)?, "versionHistory": versions(conn, &row.id)?,
    });
    if let Some(value_time) = &row.confirmed_at { value["confirmedAt"] = json!(value_time); }
    if let Some(value_time) = &row.rejected_at { value["rejectedAt"] = json!(value_time); }
    if let Some(value_time) = &row.retracted_at { value["retractedAt"] = json!(value_time); }
    if let Some(reason) = &row.reason { value["reason"] = json!(reason); }
    if let Some(file_path) = &row.file_path { value["filePath"] = json!(file_path); }
    if let Some(value_time) = &trust.suspended_at { value["suspendedAt"] = json!(value_time); }
    if let Some(reason) = &trust.suspended_reason { value["suspendedReason"] = json!(reason); }
    if let Some(value_time) = &trust.revoked_at { value["revokedAt"] = json!(value_time); }
    if let Some(reason) = &trust.revoked_reason { value["revokedReason"] = json!(reason); }
    Ok(value)
}

fn result(data: Value) -> MemoryGovernResult {
    MemoryGovernResult { ok: true, record: None, records: None, deleted: None, code: None, reason: None, rev: None, audit: None, data: Some(data) }
}

fn ensure_outbox_schema(conn: &Connection) -> Result<(), DomainErrorInfo> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS memory_skill_outbox (id TEXT PRIMARY KEY, skill_id TEXT NOT NULL, skill_name TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL, publication_json TEXT NOT NULL, receipt_json TEXT, revision INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, published_at TEXT); CREATE INDEX IF NOT EXISTS idx_memory_skill_outbox_status ON memory_skill_outbox(status, created_at);")
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))
}

fn outbox_view_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let id: String = row.get(0)?; let skill_id: String = row.get(1)?; let skill_name: String = row.get(2)?;
    let action: String = row.get(3)?; let status: String = row.get(4)?; let publication_json: String = row.get(5)?;
    let receipt_json: Option<String> = row.get(6)?; let revision: i64 = row.get(7)?; let created_at: String = row.get(8)?;
    let updated_at: String = row.get(9)?; let published_at: Option<String> = row.get(10)?;
    let mut value = json!({
        "outboxId": id, "skillId": skill_id, "skillName": skill_name, "action": action, "status": status,
        "publication": serde_json::from_str::<Value>(&publication_json).unwrap_or(Value::Null),
        "revision": revision, "createdAt": created_at, "updatedAt": updated_at,
    });
    if let Some(receipt) = receipt_json.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()) { value["receipt"] = receipt; }
    if let Some(at) = published_at { value["publishedAt"] = json!(at); }
    Ok(value)
}

fn enqueue_outbox(conn: &Connection, row: &SkillRow, action: &str, now: &str) -> Result<Value, DomainErrorInfo> {
    ensure_outbox_schema(conn)?;
    let outbox_id = format!("obx_{}_{}_{}", row.id, row.revision, action);
    let publication = json!({
        "outboxId": outbox_id, "skillName": row.name, "description": row.description, "content": row.content,
        "scope": { "kind": scope_kind_str(scope_of(row).kind), "id": row.scope_id },
        "version": row.version.to_string(),
        // The host registers skills from this payload; carry the Rust-owned model invocation gate with it.
        "modelInvocable": row.disable_model_invocation == 0, "disableModelInvocation": row.disable_model_invocation != 0,
    });
    conn.execute(
        "INSERT OR IGNORE INTO memory_skill_outbox(id, skill_id, skill_name, action, status, publication_json, receipt_json, revision, created_at, updated_at, published_at) VALUES (?1, ?2, ?3, ?4, 'pending', ?5, NULL, ?6, ?7, ?7, NULL)",
        params![outbox_id, row.id, row.name, action, publication.to_string(), row.revision, now],
    ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    conn.query_row("SELECT id, skill_id, skill_name, action, status, publication_json, receipt_json, revision, created_at, updated_at, published_at FROM memory_skill_outbox WHERE id = ?1", [&outbox_id], outbox_view_from_row)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))
}

fn append_audit(conn: &Connection, row: &SkillRow, action: &str, from: Option<&str>, actor: &str, reason: &str, now: &str) -> Result<(), DomainErrorInfo> {
    let trust = load_trust(conn, row)?;
    let snapshot = json!({
        "name": row.name, "status": row.status, "version": row.version, "revision": row.revision,
        "description": row.description, "scope": { "kind": row.scope_type, "id": row.scope_id },
        "trustTier": trust.trust_tier, "lifecycle": trust.lifecycle,
    }).to_string();
    conn.execute(
        "INSERT INTO memory_skill_audit(skill_id, revision, version, action, from_status, to_status, actor, reason, at, snapshot_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![row.id, row.revision, row.version, action, from, row.status, actor, reason, now, snapshot],
    ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    Ok(())
}

fn upsert_trust(conn: &Connection, row: &SkillRow, tier: &str, lifecycle: &str, now: &str, revoked_at: Option<&str>, revoked_reason: Option<&str>) -> Result<(), DomainErrorInfo> {
    conn.execute(
        "INSERT INTO memory_skill_trust(skill_id, trust_tier, lifecycle, auto_published, class_key, model_gate_verified, suspended_at, suspended_reason, revoked_at, revoked_reason, retention_status, scope_type, scope_id, source_task_experience_id, source_verification_run_ids_json, created_at, updated_at) VALUES (?1, ?2, ?3, 0, '', 0, NULL, NULL, ?4, ?5, 'active', ?6, ?7, ?8, '[]', ?9, ?9) ON CONFLICT(skill_id) DO UPDATE SET trust_tier = excluded.trust_tier, lifecycle = excluded.lifecycle, revoked_at = COALESCE(excluded.revoked_at, memory_skill_trust.revoked_at), revoked_reason = COALESCE(excluded.revoked_reason, memory_skill_trust.revoked_reason), updated_at = excluded.updated_at",
        params![row.id, tier, lifecycle, revoked_at, revoked_reason, row.scope_type, row.scope_id, row.source_task_experience_id, now],
    ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    Ok(())
}

fn snapshot_version(conn: &Connection, row: &SkillRow, created_by: &str, now: &str, reason: &str) -> Result<(), DomainErrorInfo> {
    let trust = load_trust(conn, row)?;
    conn.execute(
        "INSERT OR IGNORE INTO memory_skill_versions(id, skill_id, version, revision, description, content, model_invocable, trust_tier, lifecycle, reason, created_by, source_task_experience_id, rule_logical_id, rule_version_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, NULL, NULL, ?13)",
        params![format!("skv_{}_{}", row.id, row.version), row.id, row.version, row.revision, row.description, row.content, if row.disable_model_invocation == 0 { 1 } else { 0 }, trust.trust_tier, trust.lifecycle, reason, created_by, row.source_task_experience_id, now],
    ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    Ok(())
}

fn validate_skill_fields(description: &str, content: &str) -> Result<(), DomainErrorInfo> {
    if description.is_empty() || description.chars().count() > 500 { return Err(error(DomainErrorCode::MemorySkillInvalid, "skill description must be 1..500 characters")); }
    if content.is_empty() || content.chars().count() > 20_000 { return Err(error(DomainErrorCode::MemorySkillInvalid, "skill content must be 1..20000 characters")); }
    if contains_secret_like_text(description) || contains_secret_like_text(content) { return Err(error(DomainErrorCode::MemoryContentBlocked, "skill content looks like a credential or secret and is not stored")); }
    Ok(())
}

fn safe_reason(value: Option<&str>, fallback: &str) -> Result<String, DomainErrorInfo> { normalize_reason(value.unwrap_or(""), fallback) }

fn draft_skill(conn: &mut Connection, task_experience_id: &str, name: Option<&str>, description: Option<&str>, content: Option<&str>, scope: Option<&str>, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let trimmed_id = task_experience_id.trim();
    if trimmed_id.is_empty() || trimmed_id.len() > 128 { return Err(error::invalid("taskExperienceId must be a non-empty bounded string")); }
    let experience = load_experience_record(conn, trimmed_id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "task experience not found"))?;
    if !experience.trusted || (experience.source_kind != "main_agent" && experience.source_kind != "local_subagent") {
        return Err(error(DomainErrorCode::MemorySkillInvalid, "only main-agent direct-user tasks and local subagents can seed a procedural skill"));
    }
    if experience.outcome != "success" { return Err(error(DomainErrorCode::MemoryInvalidTransition, "only a successful task experience can seed a procedural skill")); }
    let scope_type = match scope {
        Some("user") | Some("project") | Some("task") => scope.unwrap(),
        Some(value) if value.starts_with("team:") => value,
        Some(_) => return Err(error(DomainErrorCode::MemorySkillInvalid, "scope must be one of user, project, task or team:<spaceId>")),
        None => if experience.project_id.is_some() { "project" } else { "task" },
    };
    let target_scope = match scope_type {
        "user" => ScopeRef { kind: ScopeKind::User, id: "owner".into() },
        "project" => ScopeRef { kind: ScopeKind::Project, id: experience.project_id.clone().ok_or_else(|| error(DomainErrorCode::MemoryScopeUnavailable, "task experience has no project scope"))? },
        "task" => ScopeRef { kind: ScopeKind::Task, id: experience.task_id.clone() },
        value => ScopeRef { kind: ScopeKind::Team, id: value.trim_start_matches("team:").to_string() },
    };
    if !actor_can_write(conn, &ctx.actor, &target_scope) { return Err(error(DomainErrorCode::MemoryScopeUnavailable, "skill scope is unavailable to the caller")); }
    let suffix: String = experience.id.trim_start_matches("texp_").chars().filter(|ch| ch.is_ascii_alphanumeric()).take(8).collect::<String>().to_lowercase();
    let base_name = format!("task-{}-playbook", if suffix.is_empty() { "local" } else { &suffix });
    let requested_name = name.map(str::trim).filter(|value| !value.is_empty());
    let mut chosen_name = match requested_name {
        Some(value) => {
            let valid = value.len() <= 80 && !value.starts_with('-') && !value.ends_with('-') && !value.contains("--")
                && value.chars().all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-');
            if !valid { return Err(error(DomainErrorCode::MemorySkillInvalid, "skill name must be a bounded lowercase kebab-case name")); }
            if load_by_name(conn, value)?.is_some() { return Err(error(DomainErrorCode::MemorySkillInvalid, "memory skill name already exists")); }
            value.to_string()
        }
        None => {
            let mut candidate = base_name.clone();
            for index in 2..1000 {
                if load_by_name(conn, &candidate)?.is_none() { break; }
                candidate = format!("task-{}-playbook-{index}", if suffix.is_empty() { "local" } else { &suffix });
            }
            candidate
        }
    };
    if chosen_name.is_empty() { chosen_name = base_name; }
    let generated_description = format!("Task playbook distilled from a completed local subagent experience ({}).", experience.id);
    let mut generated_content = format!("# Task playbook\n\nSource experience: {}\n\n## Summary\n{}\n", experience.id, experience.result_summary);
    if !experience.validated_findings.is_empty() { generated_content.push_str("\n## Validated findings\n"); for item in &experience.validated_findings { generated_content.push_str(&format!("- {item}\n")); } }
    if !experience.lessons.is_empty() { generated_content.push_str("\n## Lessons\n"); for item in &experience.lessons { generated_content.push_str(&format!("- {item}\n")); } }
    if !experience.failure_modes.is_empty() { generated_content.push_str("\n## Failure modes\n"); for item in &experience.failure_modes { generated_content.push_str(&format!("- {item}\n")); } }
    let description_text = description.map(str::trim).filter(|value| !value.is_empty()).unwrap_or(&generated_description).to_string();
    let content_text = content.map(str::trim).filter(|value| !value.is_empty()).unwrap_or(&generated_content).to_string();
    let description_text = bounded_text(&description_text, 500);
    let content_text = if content_text.chars().count() > 20_000 { content_text.chars().take(20_000).collect() } else { content_text };
    validate_skill_fields(&description_text, &content_text)?;
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    let skill_id = runtime.clone().ids().next()?;
    let scope_type_text = scope_kind_str(target_scope.kind);
    let scope_label = format!("{}:{}", scope_type_text, target_scope.id);
    let metadata = json!({ "taskExperienceId": experience.id, "sourceKind": "task_experience", "generatorVersion": GENERATOR_VERSION }).to_string();
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    control.checkpoint()?;
    tx.execute(
        "INSERT INTO memory_skill_records(id, name, description, content, status, version, revision, disable_model_invocation, source_kind, source_task_experience_id, source_metadata_json, scope_type, scope_id, scope_label, file_path, created_at, updated_at, confirmed_at, rejected_at, retracted_at, reason) VALUES (?1, ?2, ?3, ?4, 'candidate', 0, 1, 1, 'task_experience', ?5, ?6, ?7, ?8, ?9, NULL, ?10, ?10, NULL, NULL, NULL, 'drafted')",
        params![skill_id, chosen_name, description_text, content_text, experience.id, metadata, scope_type_text, target_scope.id, scope_label, now],
    ).map_err(|err| { if err.to_string().contains("UNIQUE") { error(DomainErrorCode::MemorySkillInvalid, "memory skill name already exists") } else { error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed") } })?;
    let row = load_by_id(&tx, &skill_id)?.ok_or_else(|| error(DomainErrorCode::MemoryLedgerUnavailable, "memory skill draft was not persisted"))?;
    upsert_trust(&tx, &row, "draft", "draft", &now, None, None)?;
    tx.execute("INSERT OR IGNORE INTO memory_skill_sources(skill_id, task_experience_id, class_key, role, created_at) VALUES (?1, ?2, '', 'source', ?3)", params![skill_id, experience.id, now])
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    append_audit(&tx, &row, "drafted", None, "user", "drafted_from_task_experience", &now)?;
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let row = load_by_id(conn, &skill_id)?.ok_or_else(|| error(DomainErrorCode::MemoryLedgerUnavailable, "memory skill draft was not persisted"))?;
    Ok(result(json!({ "skill": skill_view(conn, &row)? })))
}

fn confirm_skill(conn: &mut Connection, id: &str, reason: Option<&str>, approve: Option<bool>, expected_rev: Option<u32>, ctx: &CallCtx, runtime: &CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let now = timeutil::format_iso(runtime.clock_now()?);
    let reason_text = safe_reason(reason, "confirmed_by_user")?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let row = skill_or_hidden_for_write(&tx, id, ctx)?;
    if expected_rev.is_some_and(|expected| expected != row.revision) { return Err(error(DomainErrorCode::Conflict, "memory skill revision conflict")); }
    if row.status == "active" {
        let data = json!({ "skill": skill_view(&tx, &row)? });
        tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        return Ok(result(data));
    }
    if row.status != "candidate" { return Err(error(DomainErrorCode::MemoryInvalidTransition, "only a candidate memory skill can be confirmed")); }
    validate_skill_fields(&row.description, &row.content)?;
    let disable = if approve == Some(true) { 0 } else { 1 };
    tx.execute("UPDATE memory_skill_records SET status = 'active', version = 1, revision = ?1, disable_model_invocation = ?2, updated_at = ?3, confirmed_at = ?3, rejected_at = NULL, retracted_at = NULL, reason = ?4 WHERE id = ?5", params![row.revision + 1, disable, now, reason_text, row.id])
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let mut next = load_by_id(&tx, &row.id)?.unwrap();
    upsert_trust(&tx, &next, "provisional", "provisional", &now, None, None)?;
    snapshot_version(&tx, &next, "user", &now, &reason_text)?;
    append_audit(&tx, &next, "confirmed", Some("candidate"), "user", &reason_text, &now)?;
    let publication = enqueue_outbox(&tx, &next, "upsert", &now)?;
    next.revision = row.revision + 1;
    let data = json!({ "skill": skill_view(&tx, &next)?, "publication": publication });
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    Ok(result(data))
}

fn update_skill(conn: &mut Connection, id: &str, description: Option<&str>, content: Option<&str>, reason: Option<&str>, expected_rev: Option<u32>, ctx: &CallCtx, runtime: &CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let now = timeutil::format_iso(runtime.clock_now()?);
    let reason_text = safe_reason(reason, "updated_by_user")?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let row = skill_or_hidden_for_write(&tx, id, ctx)?;
    if expected_rev.is_some_and(|expected| expected != row.revision) { return Err(error(DomainErrorCode::Conflict, "memory skill revision conflict")); }
    if row.status != "candidate" && row.status != "active" { return Err(error(DomainErrorCode::MemoryInvalidTransition, "only a candidate or active memory skill can be updated")); }
    let description_text = description.map(str::trim).unwrap_or(&row.description).to_string();
    let content_text = content.map(str::trim).unwrap_or(&row.content).to_string();
    if description_text == row.description && content_text == row.content {
        let data = json!({ "skill": skill_view(&tx, &row)? });
        tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        return Ok(result(data));
    }
    validate_skill_fields(&description_text, &content_text)?;
    let version = if row.status == "active" { row.version + 1 } else { 0 };
    tx.execute("UPDATE memory_skill_records SET description = ?1, content = ?2, version = ?3, revision = ?4, updated_at = ?5, reason = ?6 WHERE id = ?7", params![description_text, content_text, version, row.revision + 1, now, reason_text, row.id])
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let mut next = load_by_id(&tx, &row.id)?.unwrap();
    append_audit(&tx, &next, "updated", Some(&row.status), "user", &reason_text, &now)?;
    let mut publication = Value::Null;
    if row.status == "active" {
        snapshot_version(&tx, &next, "user", &now, &reason_text)?;
        publication = enqueue_outbox(&tx, &next, "upsert", &now)?;
    }
    let data = if publication.is_null() { json!({ "skill": skill_view(&tx, &next)? }) } else { json!({ "skill": skill_view(&tx, &next)?, "publication": publication }) };
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    Ok(result(data))
}

fn reject_skill(conn: &mut Connection, id: &str, reason: Option<&str>, expected_rev: Option<u32>, ctx: &CallCtx, runtime: &CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let now = timeutil::format_iso(runtime.clock_now()?);
    let reason_text = safe_reason(reason, "rejected_by_user")?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let row = skill_or_hidden_for_write(&tx, id, ctx)?;
    if expected_rev.is_some_and(|expected| expected != row.revision) { return Err(error(DomainErrorCode::Conflict, "memory skill revision conflict")); }
    if row.status == "rejected" {
        let data = json!({ "skill": skill_view(&tx, &row)? });
        tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        return Ok(result(data));
    }
    if row.status != "candidate" { return Err(error(DomainErrorCode::MemoryInvalidTransition, "only a candidate memory skill can be rejected; retract a published skill")); }
    tx.execute("UPDATE memory_skill_records SET status = 'rejected', revision = ?1, rejected_at = ?2, updated_at = ?2, reason = ?3 WHERE id = ?4", params![row.revision + 1, now, reason_text, row.id])
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let next = load_by_id(&tx, &row.id)?.unwrap();
    append_audit(&tx, &next, "rejected", Some("candidate"), "user", &reason_text, &now)?;
    let data = json!({ "skill": skill_view(&tx, &next)? });
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    Ok(result(data))
}

fn withdraw_skill(conn: &mut Connection, id: &str, reason: Option<&str>, expected_rev: Option<u32>, ctx: &CallCtx, runtime: &CallRuntime, control: &JobControl, revoked: bool) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let now = timeutil::format_iso(runtime.clock_now()?);
    let fallback = if revoked { "auto_revoked" } else { "retracted_by_user" };
    let reason_text = safe_reason(reason, fallback)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let row = skill_or_hidden_for_write(&tx, id, ctx)?;
    if expected_rev.is_some_and(|expected| expected != row.revision) { return Err(error(DomainErrorCode::Conflict, "memory skill revision conflict")); }
    if row.status == "retracted" {
        let data = json!({ "skill": skill_view(&tx, &row)? });
        tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        return Ok(result(data));
    }
    if revoked {
        if row.status != "active" && row.status != "candidate" { return Err(error(DomainErrorCode::MemoryInvalidTransition, "only an active or candidate memory skill can be revoked")); }
    } else if row.status != "active" { return Err(error(DomainErrorCode::MemoryInvalidTransition, "only an active memory skill can be retracted; reject a candidate")); }
    tx.execute("UPDATE memory_skill_records SET status = 'retracted', revision = ?1, disable_model_invocation = 1, file_path = NULL, retracted_at = ?2, updated_at = ?2, reason = ?3 WHERE id = ?4", params![row.revision + 1, now, reason_text, row.id])
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let next = load_by_id(&tx, &row.id)?.unwrap();
    upsert_trust(&tx, &next, "draft", "revoked", &now, Some(&now), Some(&reason_text))?;
    append_audit(&tx, &next, if revoked { "auto_revoked" } else { "retracted" }, Some(&row.status), if revoked { "system" } else { "user" }, &reason_text, &now)?;
    let mut data = json!({ "skill": skill_view(&tx, &next)? });
    if row.status == "active" { data["publication"] = enqueue_outbox(&tx, &next, "withdraw", &now)?; }
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    Ok(result(data))
}

fn set_model_invocable(conn: &mut Connection, id: &str, allowed: bool, reason: Option<&str>, expected_rev: Option<u32>, ctx: &CallCtx, runtime: &CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let now = timeutil::format_iso(runtime.clock_now()?);
    let reason_text = safe_reason(reason, if allowed { "model_invocation_approved_by_user" } else { "model_invocation_revoked_by_user" })?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let row = skill_or_hidden_for_write(&tx, id, ctx)?;
    if expected_rev.is_some_and(|expected| expected != row.revision) { return Err(error(DomainErrorCode::Conflict, "memory skill revision conflict")); }
    if row.status != "active" { return Err(error(DomainErrorCode::MemoryInvalidTransition, "only an active memory skill can change model invocation")); }
    let disable = if allowed { 0 } else { 1 };
    if row.disable_model_invocation == disable {
        let data = json!({ "skill": skill_view(&tx, &row)? });
        tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        return Ok(result(data));
    }
    tx.execute("UPDATE memory_skill_records SET disable_model_invocation = ?1, version = ?2, revision = ?3, updated_at = ?4, reason = ?5 WHERE id = ?6", params![disable, row.version + 1, row.revision + 1, now, reason_text, row.id])
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let next = load_by_id(&tx, &row.id)?.unwrap();
    snapshot_version(&tx, &next, "user", &now, &reason_text)?;
    append_audit(&tx, &next, if allowed { "model_invocation_approved" } else { "model_invocation_revoked" }, Some("active"), "user", &reason_text, &now)?;
    let publication = enqueue_outbox(&tx, &next, "upsert", &now)?;
    let data = json!({ "skill": skill_view(&tx, &next)?, "publication": publication });
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    Ok(result(data))
}

fn rollback_skill(conn: &mut Connection, id: &str, version: u32, reason: Option<&str>, expected_rev: Option<u32>, ctx: &CallCtx, runtime: &CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let now = timeutil::format_iso(runtime.clock_now()?);
    let fallback = format!("rolled_back_to_version_{version}");
    let reason_text = safe_reason(reason, &fallback)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let row = skill_or_hidden_for_write(&tx, id, ctx)?;
    if expected_rev.is_some_and(|expected| expected != row.revision) { return Err(error(DomainErrorCode::Conflict, "memory skill revision conflict")); }
    if row.status != "active" { return Err(error(DomainErrorCode::MemoryInvalidTransition, "only an active memory skill can be rolled back")); }
    let snapshot: Option<VersionRow> = tx.query_row("SELECT version, revision, description, content, model_invocable, trust_tier, lifecycle, reason, created_by, source_task_experience_id, created_at FROM memory_skill_versions WHERE skill_id = ?1 AND version = ?2", params![row.id, version], |r| Ok(VersionRow { version: r.get(0)?, revision: r.get(1)?, description: r.get(2)?, content: r.get(3)?, model_invocable: r.get(4)?, trust_tier: r.get(5)?, lifecycle: r.get(6)?, reason: r.get(7)?, created_by: r.get(8)?, source_task_experience_id: r.get(9)?, created_at: r.get(10)? })).optional()
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let Some(snapshot) = snapshot else { return Err(error(DomainErrorCode::MemoryNotFound, "memory skill version not found")); };
    if version >= row.version { return Err(error(DomainErrorCode::MemoryInvalidTransition, "rollback version must be older than the current version")); }
    validate_skill_fields(&snapshot.description, &snapshot.content)?;
    tx.execute("UPDATE memory_skill_records SET description = ?1, content = ?2, version = ?3, revision = ?4, disable_model_invocation = ?5, updated_at = ?6, reason = ?7 WHERE id = ?8", params![snapshot.description, snapshot.content, row.version + 1, row.revision + 1, if snapshot.model_invocable != 0 { 0 } else { 1 }, now, reason_text, row.id])
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let next = load_by_id(&tx, &row.id)?.unwrap();
    snapshot_version(&tx, &next, "user", &now, &reason_text)?;
    append_audit(&tx, &next, "rolled_back", Some("active"), "user", &reason_text, &now)?;
    let publication = enqueue_outbox(&tx, &next, "upsert", &now)?;
    let data = json!({ "skill": skill_view(&tx, &next)?, "publication": publication });
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    Ok(result(data))
}

fn list_skills(conn: &Connection, query: Option<&str>, status: Option<&str>, limit: Option<u32>, ctx: &CallCtx, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let limit = match limit { Some(value) if (1..=500).contains(&value) => value as usize, Some(_) => return Err(error::invalid("limit must be an integer from 1 to 500")), None => 100 };
    let status_filter = status.unwrap_or("").trim();
    let query_filter = query.unwrap_or("").trim().to_lowercase();
    let mut statement = conn.prepare(&format!("SELECT {} FROM memory_skill_records ORDER BY updated_at DESC, id ASC", skill_columns()))
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let rows = statement.query_map([], skill_from_row).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let mut matched: Vec<SkillRow> = Vec::new();
    let mut scanned = 0u32;
    for entry in rows {
        scanned += 1;
        if scanned % 64 == 0 { control.checkpoint()?; }
        let row = entry.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
        if !visible(conn, &row, ctx) { continue; }
        if !status_filter.is_empty() && row.status != status_filter { continue; }
        if !query_filter.is_empty() {
            let haystack = format!("{} {} {}", row.name, row.description, row.content).to_lowercase();
            if !haystack.contains(&query_filter) { continue; }
        }
        matched.push(row);
    }
    let total = matched.len();
    let mut items = Vec::new();
    for row in matched.into_iter().take(limit) { items.push(skill_view(conn, &row)?); }
    Ok(result(json!({ "items": items, "total": total })))
}

fn get_skill(conn: &Connection, accessor: &str, ctx: &CallCtx) -> Result<MemoryGovernResult, DomainErrorInfo> {
    let row = skill_or_hidden(conn, accessor, ctx)?;
    Ok(result(json!({ "skill": skill_view(conn, &row)? })))
}

fn list_outbox(conn: &Connection, status: Option<&str>, limit: Option<u32>, ctx: &CallCtx, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    ensure_outbox_schema(conn)?;
    let limit = match limit { Some(value) if (1..=500).contains(&value) => value as usize, Some(_) => return Err(error::invalid("limit must be an integer from 1 to 500")), None => 100 };
    let status_filter = status.unwrap_or("").trim();
    let mut statement = conn.prepare("SELECT o.id, o.skill_id, o.skill_name, o.action, o.status, o.publication_json, o.receipt_json, o.revision, o.created_at, o.updated_at, o.published_at FROM memory_skill_outbox o ORDER BY o.created_at ASC, o.id ASC")
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let rows = statement.query_map([], |r| Ok((r.get::<_, String>(1)?, outbox_view_from_row(r)?)))
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let mut all = Vec::new();
    for entry in rows {
        let (skill_id, value) = entry.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
        let Some(skill) = load_by_id(conn, &skill_id)? else { continue; };
        if !visible(conn, &skill, ctx) { continue; }
        if !status_filter.is_empty() && value["status"].as_str() != Some(status_filter) { continue; }
        all.push(value);
    }
    let total = all.len();
    let items: Vec<Value> = all.into_iter().take(limit).collect();
    Ok(result(json!({ "items": items, "total": total })))
}

fn acknowledge_outbox(conn: &mut Connection, outbox_id: &str, status: &str, receipt: Option<&Value>, ctx: &CallCtx, runtime: &CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    ensure_outbox_schema(conn)?;
    if status != "published" && status != "withdrawn" { return Err(error::invalid("outbox receipt status must be published or withdrawn")); }
    let now = timeutil::format_iso(runtime.clock_now()?);
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let found: Option<(String, String, String)> = tx.query_row("SELECT skill_id, action, status FROM memory_skill_outbox WHERE id = ?1", [outbox_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional()
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let Some((skill_id, action, current_status)) = found else { return Err(error(DomainErrorCode::MemoryNotFound, "memory publication is unavailable")); };
    let skill = load_by_id(&tx, &skill_id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "memory publication is unavailable"))?;
    if !actor_can_write(&tx, &ctx.actor, &scope_of(&skill)) { return Err(error(DomainErrorCode::MemoryNotFound, "memory publication is unavailable")); }
    if (action == "withdraw") != (status == "withdrawn") {
        return Err(error(DomainErrorCode::MemoryInvalidTransition, "publication receipt action does not match the outbox intent"));
    }
    if current_status != status {
        if current_status != "pending" { return Err(error(DomainErrorCode::MemoryInvalidTransition, "memory publication is already terminal")); }
        tx.execute("UPDATE memory_skill_outbox SET status = ?1, receipt_json = ?2, updated_at = ?3, published_at = ?3 WHERE id = ?4", params![status, receipt.map(|value| value.to_string()), now, outbox_id])
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    }
    let publication: Value = tx.query_row("SELECT id, skill_id, skill_name, action, status, publication_json, receipt_json, revision, created_at, updated_at, published_at FROM memory_skill_outbox WHERE id = ?1", [outbox_id], outbox_view_from_row)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    Ok(result(json!({ "publication": publication })))
}

pub(crate) fn execute_skill(conn: &mut Connection, action: &str, args: &Value, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    match action {
        "draft-skill" => draft_skill(conn, args["taskExperienceId"].as_str().unwrap_or(""), args.get("name").and_then(Value::as_str), args.get("description").and_then(Value::as_str), args.get("content").and_then(Value::as_str), args.get("scope").and_then(Value::as_str), ctx, runtime, control),
        "confirm-skill" => confirm_skill(conn, args["id"].as_str().unwrap_or(""), args.get("reason").and_then(Value::as_str), args.get("approveModelInvocation").and_then(Value::as_bool), args.get("expectedRev").and_then(Value::as_u64).map(|v| v as u32), ctx, &runtime, control),
        "update-skill" => update_skill(conn, args["id"].as_str().unwrap_or(""), args.get("description").and_then(Value::as_str), args.get("content").and_then(Value::as_str), args.get("reason").and_then(Value::as_str), args.get("expectedRev").and_then(Value::as_u64).map(|v| v as u32), ctx, &runtime, control),
        "reject-skill" => reject_skill(conn, args["id"].as_str().unwrap_or(""), args.get("reason").and_then(Value::as_str), args.get("expectedRev").and_then(Value::as_u64).map(|v| v as u32), ctx, &runtime, control),
        "retract-skill" => withdraw_skill(conn, args["id"].as_str().unwrap_or(""), args.get("reason").and_then(Value::as_str), args.get("expectedRev").and_then(Value::as_u64).map(|v| v as u32), ctx, &runtime, control, false),
        "revoke-skill" => withdraw_skill(conn, args["id"].as_str().unwrap_or(""), args.get("reason").and_then(Value::as_str), args.get("expectedRev").and_then(Value::as_u64).map(|v| v as u32), ctx, &runtime, control, true),
        "set-skill-model-invocable" => set_model_invocable(conn, args["id"].as_str().unwrap_or(""), args["allowed"].as_bool().unwrap_or(false), args.get("reason").and_then(Value::as_str), args.get("expectedRev").and_then(Value::as_u64).map(|v| v as u32), ctx, &runtime, control),
        "rollback-skill" => rollback_skill(conn, args["id"].as_str().unwrap_or(""), args["version"].as_u64().unwrap_or(0) as u32, args.get("reason").and_then(Value::as_str), args.get("expectedRev").and_then(Value::as_u64).map(|v| v as u32), ctx, &runtime, control),
        "list-skills" => list_skills(conn, args.get("query").and_then(Value::as_str), args.get("status").and_then(Value::as_str), args.get("limit").and_then(Value::as_u64).map(|v| v as u32), ctx, control),
        "get-skill" => get_skill(conn, args["idOrName"].as_str().unwrap_or(""), ctx),
        "list-skill-outbox" => list_outbox(conn, args.get("status").and_then(Value::as_str), args.get("limit").and_then(Value::as_u64).map(|v| v as u32), ctx, control),
        "acknowledge-skill-outbox" => acknowledge_outbox(conn, args["outboxId"].as_str().unwrap_or(""), args["status"].as_str().unwrap_or(""), args.get("receipt"), ctx, &runtime, control),
        _ => Err(error(DomainErrorCode::Internal, "memory skill action is unavailable")),
    }
}

/// Negative recall credit cascades to skills explicitly linked to the rule. The downgrade is
/// deterministic: trust lifecycle becomes suspended, model invocation is disabled, the skill
/// record returns to candidate when it was active, an audit row records the reason, and an active
/// publication is queued for withdrawal. Already suspended/revoked skills are left untouched.
pub(crate) fn cascade_negative_credit(
    conn: &Connection,
    logical_id: &str,
    credit_id: &str,
    outcome_ref: &str,
    now: &str,
) -> Result<Vec<SkillCascadeEntry>, DomainErrorInfo> {
    let reason = format!("negative_memory_credit:{credit_id}:{outcome_ref}");
    let reason = reason.chars().take(240).collect::<String>();
    let mut skill_ids: Vec<String> = Vec::new();
    {
        let mut statement = conn.prepare("SELECT skill_id FROM memory_skill_trust WHERE rule_logical_id = ?1 AND lifecycle NOT IN ('revoked','suspended') ORDER BY skill_id ASC")
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
        let rows = statement.query_map([logical_id], |row| row.get::<_, String>(0))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
        for row in rows {
            let id = row.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
            if !skill_ids.contains(&id) { skill_ids.push(id); }
        }
    }
    {
        let mut statement = conn.prepare("SELECT skill_id FROM verification_skill_dependencies WHERE logical_id = ?1 AND status = 'active' ORDER BY skill_id ASC")
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
        let rows = statement.query_map([logical_id], |row| row.get::<_, String>(0))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
        for row in rows {
            let id = row.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
            if !skill_ids.contains(&id) { skill_ids.push(id); }
        }
    }
    let mut entries = Vec::new();
    for skill_id in skill_ids {
        let Some(row) = load_by_id(conn, &skill_id)? else { continue; };
        let trust = load_trust(conn, &row)?;
        if trust.lifecycle == "revoked" || trust.lifecycle == "suspended" { continue; }
        let previous_lifecycle = trust.lifecycle.clone();
        conn.execute(
            "UPDATE memory_skill_trust SET trust_tier = 'draft', lifecycle = 'suspended', model_gate_verified = 0, suspended_at = ?1, suspended_reason = ?2, updated_at = ?1 WHERE skill_id = ?3",
            params![now, reason, row.id],
        ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        let next_status = if row.status == "active" { "candidate" } else { row.status.as_str() };
        conn.execute(
            "UPDATE memory_skill_records SET status = ?1, revision = ?2, disable_model_invocation = 1, file_path = NULL, updated_at = ?3, reason = ?4 WHERE id = ?5",
            params![next_status, row.revision + 1, now, reason, row.id],
        ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        conn.execute(
            "UPDATE verification_skill_dependencies SET status = 'suspended', suspended_at = ?1, suspension_reason = ?2, updated_at = ?1 WHERE logical_id = ?3 AND skill_id = ?4",
            params![now, reason, logical_id, row.id],
        ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        let mut next = load_by_id(conn, &row.id)?.unwrap_or(row.clone());
        next.status = next_status.to_string();
        next.revision = row.revision + 1;
        next.reason = Some(reason.clone());
        append_audit(conn, &next, "auto_suspended", Some(&row.status), "system", &reason, now)?;
        let outbox_action = if row.status == "active" {
            let publication = enqueue_outbox(conn, &next, "withdraw", now)?;
            let _ = publication;
            Some("withdraw".to_string())
        } else {
            None
        };
        entries.push(SkillCascadeEntry {
            skill_id: row.id,
            rule_logical_id: logical_id.to_string(),
            previous_lifecycle,
            lifecycle: "suspended".to_string(),
            reason: reason.clone(),
            outbox_action,
        });
    }
    Ok(entries)
}
/// Host-only skill recall surface. Searches the actor-visible skill records and records a real
/// Rust recall receipt with surface=skill, one injected item per returned skill version.
pub(crate) fn recall_skills(conn: &Connection, query: &str, scope: Option<&ScopeRef>, limit: Option<u32>, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let needle = query.trim().to_lowercase();
    let limit = limit.unwrap_or(20).clamp(1, 200) as usize;
    let mut statement = conn.prepare("SELECT id, name, description, content, status, version, scope_type, scope_id FROM memory_skill_records ORDER BY updated_at DESC, id ASC").map_err(|err| crate::evaluation::db_read(err))?;
    let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?, row.get::<_, String>(4)?, row.get::<_, i64>(5)?, row.get::<_, String>(6)?, row.get::<_, String>(7)?))).map_err(|err| crate::evaluation::db_read(err))?;
    let mut injected = Vec::new();
    let mut skills = Vec::new();
    let mut receipt_scope: Option<ScopeRef> = None;
    for row in rows {
        let (id, name, description, content, status, version, scope_type, scope_id) = row.map_err(|err| crate::evaluation::db_read(err))?;
        let skill_scope = ScopeRef { kind: parse_scope_kind(&scope_type), id: scope_id };
        if scope.is_some_and(|wanted| wanted != &skill_scope) { continue; }
        if !crate::scopes::actor_can_read(conn, &ctx.actor, &skill_scope) { continue; }
        if !(needle.is_empty() || name.to_lowercase().contains(&needle) || description.to_lowercase().contains(&needle) || content.to_lowercase().contains(&needle)) { continue; }
        if receipt_scope.is_none() { receipt_scope = Some(skill_scope.clone()); }
        injected.push(dsh_copilot_contracts::memory_credit::RecallInjectedItemInput {
            logical_id: id.clone(), version_id: format!("{id}@v{version}"), record_kind: Some("skill".into()), rank: Some((injected.len() + 1) as u32), score: None, tokens: None, region: Some("skill".into()), rendered_chars: Some(content.chars().count() as u32),
        });
        skills.push(serde_json::json!({"id": id, "name": name, "description": description, "status": status, "version": version, "scope": skill_scope}));
        if skills.len() >= limit { break; }
    }
    if skills.is_empty() {
        // No visible skill matched: nothing was exposed, so no receipt is fabricated.
        return Ok(MemoryGovernResult { ok: true, record: None, records: None, deleted: None, code: None, reason: None, rev: None, audit: None, data: Some(serde_json::json!({"recallEventId": null, "skills": []})) });
    }
    let receipt = crate::credit::record_receipt(conn, &dsh_copilot_contracts::memory_credit::RecallReceiptInput {
        surface: dsh_copilot_contracts::memory_credit::RecallSurface::Skill,
        task_id: None, session_id: None, turn: None, step: None,
        query: Some(query.to_string()), query_hash: None, policy_version: None,
        injected, rendered_chars: None, budget_chars: None, scope: receipt_scope,
    }, ctx, runtime, control)?;
    Ok(MemoryGovernResult { ok: true, record: None, records: None, deleted: None, code: None, reason: None, rev: None, audit: None, data: Some(serde_json::json!({"recallEventId": receipt.recall_event_id, "skills": skills})) })
}
