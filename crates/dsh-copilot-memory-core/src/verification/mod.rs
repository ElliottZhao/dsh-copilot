//! Rust-owned verification domain: validation contracts bound to real memory claims, host
//! verification runs (executed only through the explicit VerificationCommands port), invalidation
//! cascade, revalidation writeback, skill dependencies and content-free audit events.
use crate::evaluation::{db_read, db_write, sha256_hex, task_authorized, task_writable};
use crate::error::{error, invalid};
use crate::runtime::{CallRuntime, IdBag};
use crate::scopes::{actor_can_read, actor_can_write, scope_kind_str, validate_scope};
use crate::timeutil;
use crate::world::scope_from_row;
use dsh_copilot_contracts::core::{CallCtx, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory_evaluation::TaskOutcomeClass;
use dsh_copilot_contracts::memory_promotion::{PromotionEvidenceInput, PromotionEvidenceKind};
use dsh_copilot_contracts::memory_verification::*;
use rusqlite::{params, Connection, OptionalExtension, Row};
use std::path::{Component, Path, PathBuf};

const DEFAULT_TIMEOUT_MS: u64 = 120_000;
const DEFAULT_OUTPUT_CAP: u64 = 20_000;
const MAX_OUTPUT_CAP: u64 = 200_000;

fn admin(ctx: &CallCtx) -> bool { ctx.actor.roles.iter().any(|role| role == "owner-console") }

// ---------------------------------------------------------------------------
// Path containment
// ---------------------------------------------------------------------------

fn lexical_normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => { out.pop(); }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn absolute_path(value: &str) -> Result<PathBuf, DomainErrorInfo> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 1024 || trimmed.contains('\0') { return Err(invalid("cwd must be a non-empty bounded path")); }
    let path = Path::new(trimmed);
    let absolute = if path.is_absolute() { path.to_path_buf() } else {
        std::env::current_dir().map_err(|_| error(DomainErrorCode::Internal, "working directory is unavailable"))?.join(path)
    };
    Ok(lexical_normalize(&absolute))
}

fn path_key(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('/', "\\");
    #[cfg(windows)] { raw.to_lowercase() }
    #[cfg(not(windows))] { raw }
}

fn is_within_root(candidate: &Path, root: &Path) -> bool {
    let candidate = path_key(candidate);
    let root = path_key(root).trim_end_matches('\\').to_string();
    candidate == root || candidate.starts_with(&(root.clone() + "\\"))
}

fn scope_root_for(conn: &Connection, scope: &ScopeRef) -> Result<Option<PathBuf>, DomainErrorInfo> {
    let root: Option<String> = conn.query_row(
        "SELECT root_dir FROM verification_scope_roots WHERE scope_type = ?1 AND scope_id = ?2",
        params![scope_kind_str(scope.kind), scope.id], |row| row.get(0),
    ).optional().map_err(db_read)?;
    Ok(root.map(PathBuf::from))
}

fn find_scope_for_cwd(conn: &Connection, cwd: &Path) -> Result<Option<ScopeRef>, DomainErrorInfo> {
    let mut statement = conn.prepare("SELECT scope_type, scope_id, root_dir FROM verification_scope_roots").map_err(db_read)?;
    let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?))).map_err(db_read)?;
    let mut best: Option<(usize, ScopeRef)> = None;
    for row in rows {
        let (scope_type, scope_id, root_dir) = row.map_err(db_read)?;
        let root = PathBuf::from(root_dir);
        if is_within_root(cwd, &root) {
            let length = path_key(&root).len();
            if best.as_ref().is_none_or(|(current, _)| length > *current) {
                best = Some((length, scope_from_row(&scope_type, &scope_id)));
            }
        }
    }
    Ok(best.map(|(_, scope)| scope))
}

// ---------------------------------------------------------------------------
// Command template validation
// ---------------------------------------------------------------------------

fn validate_template(template: &HostVerificationCommandTemplate) -> Result<String, DomainErrorInfo> {
    let command_id = template.command_id.trim();
    if command_id.is_empty() || command_id.chars().count() > 128 { return Err(invalid("verification commandId is required")); }
    let mut chars = command_id.chars();
    let first = chars.next().unwrap();
    if !first.is_ascii_alphanumeric() || !chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | ':' | '-')) {
        return Err(invalid("host verification commandId is a template name, not a shell string"));
    }
    if template.argv.is_empty() || template.argv.len() > 32 { return Err(invalid("host verification template argv must be a bounded non-empty string array")); }
    if template.argv.iter().any(|entry| entry.is_empty() || entry.chars().count() > 512 || entry.contains('\0')) {
        return Err(invalid("host verification template argv entries must be non-empty bounded strings"));
    }
    if template.timeout_ms == Some(0) { return Err(invalid("timeoutMs must be a positive integer")); }
    if let Some(cap) = template.output_cap {
        if cap == 0 || cap > MAX_OUTPUT_CAP { return Err(invalid("outputCap must be a positive bounded integer")); }
    }
    if template.max_concurrency == Some(0) { return Err(invalid("maxConcurrency must be a positive integer")); }
    if template.description.as_ref().is_some_and(|value| value.chars().count() > 500) { return Err(invalid("verification template description is too long")); }
    Ok(command_id.to_string())
}

fn template_kind_str(kind: VerificationCommandKind) -> &'static str {
    match kind { VerificationCommandKind::Test => "test", VerificationCommandKind::Build => "build", VerificationCommandKind::Lint => "lint", VerificationCommandKind::Typecheck => "typecheck" }
}
fn parse_template_kind(value: &str) -> VerificationCommandKind {
    match value { "build" => VerificationCommandKind::Build, "lint" => VerificationCommandKind::Lint, "typecheck" => VerificationCommandKind::Typecheck, _ => VerificationCommandKind::Test }
}
fn template_from_row(row: &Row<'_>) -> rusqlite::Result<HostVerificationCommandTemplate> {
    let kind: String = row.get("kind")?;
    Ok(HostVerificationCommandTemplate {
        command_id: row.get("command_id")?,
        kind: parse_template_kind(&kind),
        argv: serde_json::from_str(&row.get::<_, String>("argv_json")?).unwrap_or_default(),
        cwd: row.get("cwd")?,
        timeout_ms: row.get::<_, Option<i64>>("timeout_ms")?.map(|value| value.max(0) as u64),
        output_cap: row.get::<_, Option<i64>>("output_cap")?.map(|value| value.max(0) as u64),
        max_concurrency: row.get::<_, Option<i64>>("max_concurrency")?.map(|value| value.max(0) as u32),
        description: row.get("description")?,
    })
}
fn load_registered_template(conn: &Connection, command_id: &str) -> Result<Option<HostVerificationCommandTemplate>, DomainErrorInfo> {
    conn.query_row("SELECT * FROM verification_command_templates WHERE command_id = ?1", [command_id], template_from_row).optional().map_err(db_read)
}
fn save_template(conn: &Connection, template: &HostVerificationCommandTemplate, now: &str) -> Result<(), DomainErrorInfo> {
    validate_template(template)?;
    conn.execute(
        "INSERT INTO verification_command_templates(command_id, kind, argv_json, cwd, timeout_ms, output_cap, max_concurrency, description, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?9) ON CONFLICT(command_id) DO UPDATE SET kind = excluded.kind, argv_json = excluded.argv_json, cwd = excluded.cwd, timeout_ms = excluded.timeout_ms, output_cap = excluded.output_cap, max_concurrency = excluded.max_concurrency, description = excluded.description, updated_at = excluded.updated_at",
        params![template.command_id.trim(), template_kind_str(template.kind), serde_json::to_string(&template.argv).unwrap_or_else(|_| "[]".into()), template.cwd, template.timeout_ms.map(|value| value as i64), template.output_cap.map(|value| value as i64), template.max_concurrency.map(|value| value as i64), template.description, now],
    ).map_err(db_write)?;
    Ok(())
}
fn registered_templates(conn: &Connection) -> Result<Vec<HostVerificationCommandTemplate>, DomainErrorInfo> {
    let mut statement = conn.prepare("SELECT * FROM verification_command_templates ORDER BY command_id ASC").map_err(db_read)?;
    let rows = statement.query_map([], template_from_row).map_err(db_read)?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(db_read)
}
fn register_commands(conn: &Connection, templates: Vec<HostVerificationCommandTemplate>, ctx: &CallCtx, now: &str) -> Result<Vec<HostVerificationCommandTemplate>, DomainErrorInfo> {
    if !admin(ctx) { return Err(error(DomainErrorCode::Forbidden, "verification command templates are owner-console only")); }
    if templates.is_empty() || templates.len() > 64 { return Err(invalid("templates must contain 1 to 64 host verification command templates")); }
    for template in &templates { save_template(conn, template, now)?; }
    registered_templates(conn)
}
/// Remove one in-flight run lease (after the run was recorded, or after cancellation aborted it).
pub(crate) fn release_lease(conn: &Connection, lease_id: &str) -> Result<(), DomainErrorInfo> {
    conn.execute("DELETE FROM verification_run_leases WHERE lease_id = ?1", [lease_id]).map_err(db_write)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Claim binding: legacy memory_record_versions OR current Rust commitments
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct Binding {
    logical_id: String,
    claim: String,
    scope: ScopeRef,
    memory_version_id: String,
    latest_version_id: Option<String>,
    commitment_status: Option<String>,
    superseded_by_id: Option<String>,
}

fn resolve_binding(conn: &Connection, memory_version_id: &str) -> Result<Option<Binding>, DomainErrorInfo> {
    let record: Option<(String, String, String, String)> = conn.query_row(
        "SELECT logical_id, claim, scope_type, scope_id FROM memory_record_versions WHERE version_id = ?1",
        [memory_version_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    ).optional().map_err(db_read)?;
    if let Some((logical_id, claim, scope_type, scope_id)) = record {
        let latest: Option<String> = conn.query_row("SELECT latest_version_id FROM memory_records WHERE logical_id = ?1", [&logical_id], |row| row.get(0)).optional().map_err(db_read)?;
        return Ok(Some(Binding { logical_id, claim, scope: scope_from_row(&scope_type, &scope_id), memory_version_id: memory_version_id.to_string(), latest_version_id: latest, commitment_status: None, superseded_by_id: None }));
    }
    let commitment: Option<(String, String, String, String, String, Option<String>)> = conn.query_row(
        "SELECT id, content, scope_type, scope_id, status, superseded_by_id FROM commitments WHERE id = ?1",
        [memory_version_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)),
    ).optional().map_err(db_read)?;
    Ok(commitment.map(|(id, content, scope_type, scope_id, status, superseded_by_id)| Binding {
        logical_id: id, claim: content, scope: scope_from_row(&scope_type, &scope_id),
        memory_version_id: memory_version_id.to_string(), latest_version_id: None,
        commitment_status: Some(status), superseded_by_id,
    }))
}

fn binding_current(conn: &Connection, binding: &Binding) -> Result<bool, DomainErrorInfo> {
    if let Some(latest) = binding.latest_version_id.as_deref() { return Ok(latest == binding.memory_version_id); }
    if let Some(status) = binding.commitment_status.as_deref() {
        // A commitment is verifiable while it is a live candidate/active/disputed claim. Terminal
        // or superseded states are stale; evidence-ladder promotion is precisely what turns a
        // verification pass on an unconfirmed candidate into provisional evidence without ever
        // confirming it.
        return Ok(matches!(status, "candidate" | "active" | "disputed") && binding.superseded_by_id.is_none());
    }
    let _ = conn;
    Ok(false)
}

fn scope_for_logical(conn: &Connection, logical_id: &str) -> Result<Option<ScopeRef>, DomainErrorInfo> {
    let record: Option<(String, String)> = conn.query_row("SELECT scope_type, scope_id FROM memory_records WHERE logical_id = ?1", [logical_id], |row| Ok((row.get(0)?, row.get(1)?))).optional().map_err(db_read)?;
    if let Some((scope_type, scope_id)) = record { return Ok(Some(scope_from_row(&scope_type, &scope_id))); }
    let commitment: Option<(String, String)> = conn.query_row("SELECT scope_type, scope_id FROM commitments WHERE id = ?1", [logical_id], |row| Ok((row.get(0)?, row.get(1)?))).optional().map_err(db_read)?;
    Ok(commitment.map(|(scope_type, scope_id)| scope_from_row(&scope_type, &scope_id)))
}

fn scope_visible(conn: &Connection, scope: &ScopeRef, ctx: &CallCtx) -> bool {
    admin(ctx) || actor_can_read(conn, &ctx.actor, scope)
}

/// Write authorization: owner-console or the live team role writer+ / explicit non-team scope.
fn scope_writable(conn: &Connection, scope: &ScopeRef, ctx: &CallCtx) -> bool {
    admin(ctx) || actor_can_write(conn, &ctx.actor, scope)
}

fn contract_visible(conn: &Connection, contract: &ValidationContract, ctx: &CallCtx) -> bool {
    if admin(ctx) { return true; }
    match resolve_binding(conn, &contract.memory_version_id) {
        Ok(Some(binding)) => actor_can_read(conn, &ctx.actor, &binding.scope),
        _ => false,
    }
}

// ---------------------------------------------------------------------------
// Row mapping
// ---------------------------------------------------------------------------

fn contract_from_row(row: &Row<'_>) -> rusqlite::Result<ValidationContract> {
    let expected: String = row.get("expected_effect")?;
    let status: String = row.get("status")?;
    Ok(ValidationContract {
        id: row.get("id")?, logical_id: row.get("logical_id")?, memory_version_id: row.get("memory_version_id")?,
        claim: row.get("claim")?, expected_effect: parse_expected_effect(&expected), command_id: row.get("command_id")?,
        coverage_path: row.get("coverage_path")?, independence_key: row.get("independence_key")?, cwd: row.get("cwd")?,
        timeout_ms: row.get::<_, i64>("timeout_ms")?.max(0) as u64, output_cap: row.get::<_, i64>("output_cap")?.max(0) as u64,
        status: parse_contract_status(&status), suspended_at: row.get("suspended_at")?, suspension_reason: row.get("suspension_reason")?,
        revalidated_at: row.get("revalidated_at")?, created_at: row.get("created_at")?, updated_at: row.get("updated_at")?,
    })
}
fn parse_expected_effect(value: &str) -> ValidationExpectedEffect {
    if value == "fail_refutes_claim" { ValidationExpectedEffect::FailRefutesClaim } else { ValidationExpectedEffect::PassSupportsClaim }
}
fn expected_effect_str(value: ValidationExpectedEffect) -> &'static str {
    match value { ValidationExpectedEffect::PassSupportsClaim => "pass_supports_claim", ValidationExpectedEffect::FailRefutesClaim => "fail_refutes_claim" }
}
fn parse_contract_status(value: &str) -> ValidationContractStatus {
    match value { "suspended" => ValidationContractStatus::Suspended, "revoked" => ValidationContractStatus::Revoked, _ => ValidationContractStatus::Active }
}
fn run_from_row(row: &Row<'_>) -> rusqlite::Result<VerificationRun> {
    let outcome: String = row.get("outcome_class")?;
    let scope_type: String = row.get("scope_type")?;
    let scope_id: String = row.get("scope_id")?;
    let target_refs: String = row.get("target_refs_json")?;
    let argv: String = row.get("argv_json")?;
    let passed: Option<i64> = row.get("passed")?;
    let invalidated: i64 = row.get("invalidated")?;
    Ok(VerificationRun {
        id: row.get("id")?, task_id: row.get("task_id")?, scope: scope_from_row(&scope_type, &scope_id),
        contract_id: row.get("contract_id")?, target_refs: serde_json::from_str(&target_refs).unwrap_or_default(),
        command_id: row.get("command_id")?, argv: serde_json::from_str(&argv).unwrap_or_default(), cwd: row.get("cwd")?,
        exit_code: row.get("exit_code")?, passed: passed.map(|value| value == 1), outcome_class: parse_outcome_class(&outcome),
        started_at: row.get("started_at")?, ended_at: row.get("ended_at")?, duration_ms: row.get("duration_ms")?,
        output_hash: row.get("output_hash")?, excerpt: row.get("excerpt")?, output_truncated: row.get::<_, i64>("output_truncated")? != 0,
        output_chars: row.get("output_chars")?, workspace_fingerprint: row.get("workspace_fingerprint")?,
        commit: row.get("commit_sha")?, host_service_version: row.get("host_service_version")?,
        timeout_ms: row.get::<_, i64>("timeout_ms")?.max(0) as u64, output_cap: row.get::<_, i64>("output_cap")?.max(0) as u64,
        error_code: row.get("error_code")?, invalidated: invalidated != 0, invalidated_at: row.get("invalidated_at")?,
        invalidation_reason: row.get("invalidation_reason")?, created_at: row.get("created_at")?,
    })
}

pub(crate) fn parse_outcome_class(value: &str) -> TaskOutcomeClass {
    crate::evaluation::parse_outcome_class(value)
}
fn outcome_class_str(value: TaskOutcomeClass) -> &'static str { crate::evaluation::outcome_class_str(value) }

fn revalidation_from_row(row: &Row<'_>) -> rusqlite::Result<VerificationRevalidation> {
    let status: String = row.get("status")?;
    Ok(VerificationRevalidation {
        id: row.get("id")?, contract_id: row.get("contract_id")?, logical_id: row.get("logical_id")?, reason: row.get("reason")?,
        status: if status == "resolved" { VerificationRevalidationStatus::Resolved } else { VerificationRevalidationStatus::Pending },
        created_at: row.get("created_at")?, resolved_at: row.get("resolved_at")?, resolved_run_id: row.get("resolved_run_id")?,
    })
}

fn dependency_from_row(row: &Row<'_>) -> rusqlite::Result<VerificationSkillDependency> {
    let status: String = row.get("status")?;
    Ok(VerificationSkillDependency {
        id: row.get("id")?, logical_id: row.get("logical_id")?, memory_version_id: row.get("memory_version_id")?,
        skill_id: row.get("skill_id")?,
        status: if status == "suspended" { VerificationSkillDependencyStatus::Suspended } else { VerificationSkillDependencyStatus::Active },
        suspended_at: row.get("suspended_at")?, suspension_reason: row.get("suspension_reason")?,
        created_at: row.get("created_at")?, updated_at: row.get("updated_at")?,
    })
}

fn audit_from_row(row: &Row<'_>) -> rusqlite::Result<VerificationAuditEntry> {
    Ok(VerificationAuditEntry {
        id: row.get("id")?, kind: row.get("kind")?, contract_id: row.get("contract_id")?, run_id: row.get("run_id")?,
        logical_id: row.get("logical_id")?, skill_id: row.get("skill_id")?, detail: row.get("detail")?, created_at: row.get("created_at")?,
    })
}

fn load_contract(conn: &Connection, id: &str) -> Result<Option<ValidationContract>, DomainErrorInfo> {
    conn.query_row("SELECT * FROM validation_contracts WHERE id = ?1", [id], contract_from_row).optional().map_err(db_read)
}
fn load_run(conn: &Connection, id: &str) -> Result<Option<VerificationRun>, DomainErrorInfo> {
    conn.query_row("SELECT * FROM verification_runs WHERE id = ?1", [id], run_from_row).optional().map_err(db_read)
}

fn insert_audit(conn: &Connection, id: &str, kind: &str, contract_id: Option<&str>, run_id: Option<&str>, logical_id: Option<&str>, skill_id: Option<&str>, detail: &str, now: &str) -> Result<(), DomainErrorInfo> {
    conn.execute(
        "INSERT INTO verification_audit_events(id, kind, contract_id, run_id, logical_id, skill_id, detail, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
        params![id, kind, contract_id, run_id, logical_id, skill_id, detail, now],
    ).map_err(db_write)?;
    Ok(())
}

fn collapse_whitespace(value: &str) -> String { value.split_whitespace().collect::<Vec<_>>().join(" ") }

fn suspend_stale_contract(conn: &Connection, contract: &ValidationContract, now: &str, ids: &mut IdBag) -> Result<(), DomainErrorInfo> {
    if contract.status == ValidationContractStatus::Active {
        conn.execute("UPDATE validation_contracts SET status = 'suspended', suspended_at = ?1, suspension_reason = 'memory_version_changed', updated_at = ?1 WHERE id = ?2", params![now, contract.id]).map_err(db_write)?;
        let audit_id = ids.next()?;
        insert_audit(conn, &audit_id, "validation_contract_suspended", Some(&contract.id), None, Some(&contract.logical_id), None, "validation contract suspended: memory version changed after contract registration", now)?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Contracts / scope roots / dependencies
// ---------------------------------------------------------------------------

fn register_scope_root(conn: &Connection, input: VerificationScopeRootInput, ctx: &CallCtx, now: &str) -> Result<VerificationScopeRoot, DomainErrorInfo> {
    validate_scope(&input.scope)?;
    if !scope_writable(conn, &input.scope, ctx) { return Err(error(DomainErrorCode::Forbidden, "verification scope root is not authorized")); }
    let root = absolute_path(&input.root_dir)?;
    let root_string = root.to_string_lossy().to_string();
    conn.execute(
        "INSERT INTO verification_scope_roots(scope_type, scope_id, root_dir, created_at) VALUES (?1,?2,?3,?4) ON CONFLICT(scope_type, scope_id) DO UPDATE SET root_dir = excluded.root_dir, created_at = excluded.created_at",
        params![scope_kind_str(input.scope.kind), input.scope.id, root_string, now],
    ).map_err(db_write)?;
    Ok(VerificationScopeRoot { scope: input.scope, root_dir: root_string, created_at: now.to_string() })
}

fn list_scope_roots(conn: &Connection, ctx: &CallCtx) -> Result<Vec<VerificationScopeRoot>, DomainErrorInfo> {
    let mut statement = conn.prepare("SELECT scope_type, scope_id, root_dir, created_at FROM verification_scope_roots ORDER BY scope_type ASC, scope_id ASC").map_err(db_read)?;
    let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?))).map_err(db_read)?;
    let mut out = Vec::new();
    for row in rows {
        let (scope_type, scope_id, root_dir, created_at) = row.map_err(db_read)?;
        let scope = scope_from_row(&scope_type, &scope_id);
        if !scope_visible(conn, &scope, ctx) { continue; }
        out.push(VerificationScopeRoot { scope, root_dir, created_at });
    }
    Ok(out)
}

fn register_validation_contract(conn: &Connection, input: ValidationContractInput, ctx: &CallCtx, now: &str, ids: &mut IdBag) -> Result<ValidationContract, DomainErrorInfo> {
    let command_id = validate_template(&input.command)?;
    let declared_command = input.command_id.trim().to_string();
    if declared_command.is_empty() || declared_command != command_id { return Err(invalid("validation contract commandId must match the host-registered template")); }
    let memory_version_id = input.memory_version_id.trim().to_string();
    if memory_version_id.is_empty() || memory_version_id.chars().count() > 256 { return Err(invalid("memoryVersionId is required")); }
    let binding = resolve_binding(conn, &memory_version_id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "memory record version not found"))?;
    if !scope_writable(conn, &binding.scope, ctx) { return Err(error(DomainErrorCode::Forbidden, "validation contract scope is not authorized")); }
    let claim = input.claim.trim().to_string();
    if claim.is_empty() || claim.chars().count() > 2000 { return Err(invalid("claim must be a non-empty bounded string")); }
    let normalized_claim = collapse_whitespace(&claim);
    let record_claim = collapse_whitespace(&binding.claim);
    if !record_claim.contains(&normalized_claim) {
        return Err(invalid("a validation contract may only cover the record claim (narrower-or-equal), never a broader claim"));
    }
    let coverage_path = input.coverage_path.trim().to_string();
    if coverage_path.is_empty() || coverage_path.chars().count() > 512 { return Err(invalid("coveragePath must be a non-empty bounded string")); }
    let root = scope_root_for(conn, &binding.scope)?.ok_or_else(|| invalid("no verification scope root is registered for this record scope"))?;
    let raw_cwd = input.cwd.as_deref().map(str::trim).filter(|value| !value.is_empty())
        .or(input.command.cwd.as_deref().map(str::trim).filter(|value| !value.is_empty()))
        .map(str::to_string).unwrap_or_else(|| root.to_string_lossy().to_string());
    let cwd = absolute_path(&raw_cwd)?;
    if !is_within_root(&cwd, &root) { return Err(error(DomainErrorCode::Forbidden, "verification cwd must stay inside the scope root")); }
    let template_timeout = input.command.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS);
    let timeout_ms = match input.timeout_ms {
        Some(value) => { if value == 0 { return Err(invalid("timeoutMs must be a positive integer")); } value.min(template_timeout) }
        None => template_timeout,
    };
    let template_cap = input.command.output_cap.unwrap_or(DEFAULT_OUTPUT_CAP);
    let output_cap = match input.output_cap {
        Some(value) => { if value == 0 || value > MAX_OUTPUT_CAP { return Err(invalid("outputCap must be a positive bounded integer")); } value.min(template_cap) }
        None => template_cap,
    };
    let independence_key = match input.independence_key.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => { if value.chars().count() > 512 { return Err(invalid("independenceKey is too long")); } value.to_string() }
        None => format!("contract:{coverage_path}"),
    };
    let id = ids.next()?;
    let audit_id = ids.next()?;
    conn.execute(
        "INSERT INTO validation_contracts(id, logical_id, memory_version_id, claim, expected_effect, command_id, coverage_path, independence_key, cwd, timeout_ms, output_cap, status, suspended_at, suspension_reason, revalidated_at, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,'active',NULL,NULL,NULL,?12,?12)",
        params![id, binding.logical_id, binding.memory_version_id, claim, expected_effect_str(input.expected_effect), command_id, coverage_path, independence_key, cwd.to_string_lossy().to_string(), timeout_ms as i64, output_cap as i64, now],
    ).map_err(db_write)?;
    insert_audit(conn, &audit_id, "validation_contract_registered", Some(&id), None, Some(&binding.logical_id), None, &format!("validation contract registered for claim coverage {coverage_path}"), now)?;
    load_contract(conn, &id)?.ok_or_else(|| error(DomainErrorCode::Internal, "validation contract was not persisted"))
}

fn list_contracts(conn: &Connection, filter: &ValidationContractFilter, ctx: &CallCtx) -> Result<Vec<ValidationContract>, DomainErrorInfo> {
    let mut statement = conn.prepare("SELECT * FROM validation_contracts ORDER BY created_at ASC, rowid ASC").map_err(db_read)?;
    let rows = statement.query_map([], contract_from_row).map_err(db_read)?;
    let limit = filter.limit.unwrap_or(200).clamp(1, 1000) as usize;
    let mut out = Vec::new();
    for row in rows {
        let contract = row.map_err(db_read)?;
        if let Some(logical) = filter.logical_id.as_deref() { if contract.logical_id != logical { continue; } }
        if let Some(status) = filter.status { if contract.status != status { continue; } }
        if let Some(command) = filter.command_id.as_deref() { if contract.command_id != command { continue; } }
        if !contract_visible(conn, &contract, ctx) { continue; }
        out.push(contract);
        if out.len() >= limit { break; }
    }
    Ok(out)
}

fn link_skill_dependency(conn: &Connection, input: VerificationSkillDependencyInput, ctx: &CallCtx, now: &str, ids: &mut IdBag) -> Result<VerificationSkillDependency, DomainErrorInfo> {
    let memory_version_id = input.memory_version_id.trim().to_string();
    let skill_id = input.skill_id.trim().to_string();
    if skill_id.is_empty() || skill_id.chars().count() > 128 { return Err(invalid("skillId is required")); }
    let binding = resolve_binding(conn, &memory_version_id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "memory record version not found"))?;
    if !scope_writable(conn, &binding.scope, ctx) { return Err(error(DomainErrorCode::Forbidden, "skill dependency scope is not authorized")); }
    let existing: Option<VerificationSkillDependency> = conn.query_row(
        "SELECT * FROM verification_skill_dependencies WHERE logical_id = ?1 AND skill_id = ?2", params![binding.logical_id, skill_id], dependency_from_row,
    ).optional().map_err(db_read)?;
    if let Some(existing) = existing { return Ok(existing); }
    let id = ids.next()?;
    conn.execute(
        "INSERT INTO verification_skill_dependencies(id, logical_id, memory_version_id, skill_id, status, suspended_at, suspension_reason, created_at, updated_at) VALUES (?1,?2,?3,?4,'active',NULL,NULL,?5,?5)",
        params![id, binding.logical_id, binding.memory_version_id, skill_id, now],
    ).map_err(db_write)?;
    conn.query_row("SELECT * FROM verification_skill_dependencies WHERE id = ?1", [&id], dependency_from_row).map_err(db_read)
}

fn list_dependencies(conn: &Connection, filter: &VerificationSkillDependencyFilter, ctx: &CallCtx) -> Result<Vec<VerificationSkillDependency>, DomainErrorInfo> {
    let mut statement = conn.prepare("SELECT * FROM verification_skill_dependencies ORDER BY created_at ASC, rowid ASC").map_err(db_read)?;
    let rows = statement.query_map([], dependency_from_row).map_err(db_read)?;
    let limit = filter.limit.unwrap_or(200).clamp(1, 1000) as usize;
    let mut out = Vec::new();
    for row in rows {
        let dependency = row.map_err(db_read)?;
        if let Some(logical) = filter.logical_id.as_deref() { if dependency.logical_id != logical { continue; } }
        if let Some(skill) = filter.skill_id.as_deref() { if dependency.skill_id != skill { continue; } }
        if let Some(status) = filter.status { if dependency.status != status { continue; } }
        if !admin(ctx) {
            let scope = scope_for_logical(conn, &dependency.logical_id)?;
            if !scope.as_ref().is_some_and(|scope| actor_can_read(conn, &ctx.actor, scope)) { continue; }
        }
        out.push(dependency);
        if out.len() >= limit { break; }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Run preparation and result recording
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub(crate) struct PreparedContract {
    pub id: String,
    pub logical_id: String,
    pub memory_version_id: String,
    pub independence_key: String,
    pub coverage_path: String,
    pub expected_effect: ValidationExpectedEffect,
    pub status: ValidationContractStatus,
}

#[derive(Debug, Clone)]
pub(crate) struct PreparedVerification {
    pub lease_id: String,
    pub contract: Option<PreparedContract>,
    pub command_id: String,
    pub argv: Vec<String>,
    pub cwd: String,
    pub timeout_ms: u64,
    pub output_cap: u64,
    pub scope: ScopeRef,
    pub target_refs: Vec<String>,
    pub task_id: Option<String>,
}

impl PreparedVerification {
    pub fn host_request(&self) -> HostVerificationRunRequest {
        HostVerificationRunRequest {
            command_id: self.command_id.clone(), argv: self.argv.clone(), cwd: self.cwd.clone(),
            timeout_ms: self.timeout_ms, output_cap: self.output_cap,
        }
    }
}

pub(crate) enum VerificationOutcome {
    Disabled,
    HostResult(HostVerificationRunResult),
    HostError(DomainErrorInfo),
}

pub(crate) fn prepare_verification(conn: &Connection, input: VerificationRunInput, ctx: &CallCtx, now: &str, ids: &mut IdBag) -> Result<PreparedVerification, DomainErrorInfo> {
    let command_id = validate_template(&input.command)?;
    // Only templates registered by the owner-console gate are authoritative/global. An ad-hoc
    // request template is validated and used for THIS run only: it is never implicitly persisted,
    // so a scope writer cannot hijack another scope's later runs of the same commandId.
    let template = match load_registered_template(conn, &command_id)? {
        Some(registered) => registered,
        None => input.command.clone(),
    };
    let template_max_concurrency = template.max_concurrency.unwrap_or(1).max(1);
    let mut contract_snapshot: Option<PreparedContract> = None;
    let mut target_refs: Vec<String> = Vec::new();
    let mut scope: ScopeRef;
    let mut cwd: PathBuf;
    let mut timeout_ms: u64;
    let mut output_cap: u64;
    let template_timeout = template.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS);
    let template_cap = template.output_cap.unwrap_or(DEFAULT_OUTPUT_CAP);
    if let Some(contract_id) = input.contract_id.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        let contract = load_contract(conn, contract_id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "validation contract not found"))?;
        let binding = resolve_binding(conn, &contract.memory_version_id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "memory record version not found"))?;
        if !scope_writable(conn, &binding.scope, ctx) { return Err(error(DomainErrorCode::Forbidden, "validation contract scope is not authorized")); }
        if contract.status == ValidationContractStatus::Revoked { return Err(error(DomainErrorCode::MemoryInvalidTransition, "a revoked validation contract cannot run")); }
        if command_id != contract.command_id { return Err(invalid("verification command template does not match the validation contract commandId")); }
        if !binding_current(conn, &binding)? {
            suspend_stale_contract(conn, &contract, now, ids)?;
            return Err(error(DomainErrorCode::MemoryInvalidTransition, "validation contract is bound to a memory version that is no longer current"));
        }
        let root = scope_root_for(conn, &binding.scope)?.ok_or_else(|| invalid("no verification scope root is registered for this record scope"))?;
        let raw_cwd = input.cwd.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(str::to_string).unwrap_or_else(|| contract.cwd.clone());
        cwd = absolute_path(&raw_cwd)?;
        if !is_within_root(&cwd, &root) { return Err(error(DomainErrorCode::Forbidden, "verification cwd must stay inside the scope root")); }
        timeout_ms = match input.timeout_ms {
            Some(value) => { if value == 0 { return Err(invalid("timeoutMs must be a positive integer")); } value.min(contract.timeout_ms).min(template_timeout) }
            None => contract.timeout_ms.min(template_timeout),
        };
        output_cap = match input.output_cap {
            Some(value) => { if value == 0 || value > MAX_OUTPUT_CAP { return Err(invalid("outputCap must be a positive bounded integer")); } value.min(contract.output_cap).min(template_cap) }
            None => contract.output_cap.min(template_cap),
        };
        scope = binding.scope;
        target_refs.push(contract.memory_version_id.clone());
        contract_snapshot = Some(PreparedContract {
            id: contract.id.clone(), logical_id: contract.logical_id.clone(),
            memory_version_id: contract.memory_version_id.clone(),
            independence_key: contract.independence_key.clone(),
            coverage_path: contract.coverage_path.clone(),
            expected_effect: contract.expected_effect, status: contract.status,
        });
    } else {
        let raw_cwd = input.cwd.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(str::to_string)
            .or_else(|| template.cwd.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(str::to_string))
            .ok_or_else(|| invalid("cwd is required for a direct verification run"))?;
        cwd = absolute_path(&raw_cwd)?;
        scope = find_scope_for_cwd(conn, &cwd)?.ok_or_else(|| error(DomainErrorCode::Forbidden, "verification cwd must stay inside a registered scope root"))?;
        if !scope_writable(conn, &scope, ctx) { return Err(error(DomainErrorCode::Forbidden, "verification scope is not authorized")); }
        timeout_ms = match input.timeout_ms {
            Some(value) => { if value == 0 { return Err(invalid("timeoutMs must be a positive integer")); } value.min(template_timeout) }
            None => template_timeout,
        };
        output_cap = match input.output_cap {
            Some(value) => { if value == 0 || value > MAX_OUTPUT_CAP { return Err(invalid("outputCap must be a positive bounded integer")); } value.min(template_cap) }
            None => template_cap,
        };
    }
    let task_id = input.task_id.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(str::to_string);
    if let Some(task) = task_id.as_deref() {
        if !task_writable(conn, ctx, task) { return Err(error(DomainErrorCode::Forbidden, "verification taskId is not authorized")); }
    }
    // Concurrency lease: stale leases older than 15 minutes are reclaimed; a live lease count at
    // the template maxConcurrency rejects this run before any host command is invoked.
    let lease_now = timeutil::parse_iso(now).unwrap_or_else(chrono::Utc::now);
    let cutoff = timeutil::format_iso(lease_now - chrono::Duration::seconds(900));
    conn.execute("DELETE FROM verification_run_leases WHERE command_id = ?1 AND created_at < ?2", params![command_id, cutoff]).map_err(db_write)?;
    let in_flight: i64 = conn.query_row("SELECT COUNT(*) FROM verification_run_leases WHERE command_id = ?1", [&command_id], |row| row.get(0)).map_err(db_read)?;
    if in_flight >= template_max_concurrency as i64 {
        return Err(error(DomainErrorCode::Conflict, &format!("verification concurrency limit reached for command template {command_id}")));
    }
    let lease_id = format!("vlease_{}", &sha256_hex(&format!("{command_id}|{now}|{}|{}", ctx.request_id, ctx.actor.principal.id))[..32]);
    conn.execute("INSERT INTO verification_run_leases(lease_id, command_id, created_at) VALUES (?1, ?2, ?3) ON CONFLICT(lease_id) DO UPDATE SET created_at = excluded.created_at", params![lease_id, command_id, now]).map_err(db_write)?;
    Ok(PreparedVerification {
        lease_id, contract: contract_snapshot, command_id, argv: template.argv.clone(),
        cwd: cwd.to_string_lossy().to_string(), timeout_ms, output_cap, scope, target_refs, task_id,
    })
}

#[allow(clippy::too_many_arguments)]
fn insert_run_row(
    conn: &Connection, id: &str, prepared: &PreparedVerification, contract_id: Option<&str>, exit_code: Option<i64>, passed: Option<bool>,
    outcome_class: TaskOutcomeClass, started_at: Option<&str>, ended_at: Option<&str>, duration_ms: Option<i64>,
    output_hash: Option<&str>, excerpt: Option<&str>, output_truncated: bool, output_chars: Option<i64>,
    workspace_fingerprint: Option<&str>, commit: Option<&str>, host_service_version: Option<&str>, error_code: Option<&str>, now: &str,
) -> Result<VerificationRun, DomainErrorInfo> {
    conn.execute(
        "INSERT INTO verification_runs(id, task_id, scope_type, scope_id, contract_id, target_refs_json, command_id, argv_json, cwd, exit_code, passed, outcome_class, started_at, ended_at, duration_ms, output_hash, excerpt, output_truncated, output_chars, workspace_fingerprint, commit_sha, host_service_version, timeout_ms, output_cap, error_code, invalidated, invalidated_at, invalidation_reason, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24,?25,0,NULL,NULL,?26)",
        params![
            id, prepared.task_id, scope_kind_str(prepared.scope.kind), prepared.scope.id, contract_id,
            serde_json::to_string(&prepared.target_refs).unwrap_or_else(|_| "[]".into()), prepared.command_id,
            serde_json::to_string(&prepared.argv).unwrap_or_else(|_| "[]".into()), prepared.cwd, exit_code,
            passed.map(|value| if value { 1_i64 } else { 0_i64 }), outcome_class_str(outcome_class), started_at, ended_at,
            duration_ms, output_hash, excerpt, if output_truncated { 1_i64 } else { 0_i64 }, output_chars,
            workspace_fingerprint, commit, host_service_version, prepared.timeout_ms as i64, prepared.output_cap as i64,
            error_code, now,
        ],
    ).map_err(db_write)?;
    load_run(conn, id)?.ok_or_else(|| error(DomainErrorCode::Internal, "verification run was not persisted"))
}

fn code_string(code: DomainErrorCode) -> String {
    serde_json::to_value(code).ok().and_then(|value| value.as_str().map(str::to_string)).unwrap_or_else(|| "verification_host_error".into())
}

fn record_verification_outcome_inner(conn: &Connection, prepared: PreparedVerification, outcome: VerificationOutcome, now: &str, ids: &mut IdBag) -> Result<VerificationRunResult, DomainErrorInfo> {
    if let Some(snapshot) = prepared.contract.as_ref() {
        let contract = load_contract(conn, &snapshot.id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "validation contract not found"))?;
        let binding = resolve_binding(conn, &contract.memory_version_id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "memory record version not found"))?;
        if !binding_current(conn, &binding)? {
            suspend_stale_contract(conn, &contract, now, ids)?;
            return Err(error(DomainErrorCode::MemoryInvalidTransition, "validation contract is bound to a memory version that is no longer current"));
        }
    }
    let contract_id = prepared.contract.as_ref().map(|contract| contract.id.clone());
    let run_id = ids.next()?;
    let audit_id = ids.next()?;
    match outcome {
        VerificationOutcome::Disabled => {
            let run = insert_run_row(conn, &run_id, &prepared, contract_id.as_deref(), None, None, TaskOutcomeClass::CompletedUnverified, None, None, None, None, None, false, None, None, None, None, Some("verification_path_disabled"), now)?;
            insert_audit(conn, &audit_id, "verification_run_failed", contract_id.as_deref(), Some(&run_id), prepared.contract.as_ref().map(|c| c.logical_id.as_str()), None, "host verification failed: verification_path_disabled", now)?;
            Ok(VerificationRunResult { executed: false, verification_path_enabled: false, reason: Some("verification_path_disabled".into()), outcome_class: TaskOutcomeClass::CompletedUnverified, run: Some(run) })
        }
        VerificationOutcome::HostError(failure) => {
            let (outcome_class, error_code) = match failure.code {
                DomainErrorCode::Cancelled => (TaskOutcomeClass::Cancelled, "verification_cancelled".to_string()),
                DomainErrorCode::DeadlineExceeded => (TaskOutcomeClass::Timeout, "verification_timeout".to_string()),
                other => (TaskOutcomeClass::Failed, code_string(other)),
            };
            let run = insert_run_row(conn, &run_id, &prepared, contract_id.as_deref(), None, None, outcome_class, None, None, None, None, None, false, None, None, None, None, Some(&error_code), now)?;
            insert_audit(conn, &audit_id, "verification_run_failed", contract_id.as_deref(), Some(&run_id), prepared.contract.as_ref().map(|c| c.logical_id.as_str()), None, &format!("host verification failed: {error_code}"), now)?;
            Ok(VerificationRunResult { executed: true, verification_path_enabled: true, reason: Some(error_code), outcome_class, run: Some(run) })
        }
        VerificationOutcome::HostResult(result) => {
            let started_at = result.started_at.trim();
            let ended_at = result.ended_at.trim();
            let started = timeutil::parse_iso(started_at);
            let ended = timeutil::parse_iso(ended_at);
            let duration_ms = match (started, ended) { (Some(start), Some(end)) => Some((end - start).num_milliseconds().max(0)), _ => None };
            let output_chars = result.output.chars().count();
            let truncated = output_chars > prepared.output_cap as usize;
            let excerpt: String = result.output.chars().take(prepared.output_cap as usize).collect();
            let output_hash = result.output_hash.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(str::to_string).unwrap_or_else(|| sha256_hex(&result.output));
            let workspace_fingerprint = result.workspace_fingerprint.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(str::to_string);
            let commit = result.commit.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(str::to_string);
            let host_service_version = result.host_service_version.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(str::to_string);
            let passed = match result.exit_code { Some(0) => Some(true), Some(_) => Some(false), None => None };
            let bound = workspace_fingerprint.is_some() && commit.is_some();
            let supports_claim = prepared.contract.as_ref().is_some_and(|contract| contract.expected_effect == ValidationExpectedEffect::PassSupportsClaim);
            let verified = passed == Some(true) && supports_claim && bound;
            let outcome_class = match passed {
                Some(true) => if verified { TaskOutcomeClass::VerifiedSuccess } else { TaskOutcomeClass::CompletedUnverified },
                Some(false) => TaskOutcomeClass::Failed,
                None => TaskOutcomeClass::CompletedUnverified,
            };
            let started_value = if started.is_some() { Some(started_at) } else { None };
            let ended_value = if ended.is_some() { Some(ended_at) } else { None };
            let run = insert_run_row(
                conn, &run_id, &prepared, contract_id.as_deref(), result.exit_code, passed, outcome_class,
                started_value, ended_value, duration_ms, Some(&output_hash), Some(&excerpt), truncated,
                Some(output_chars as i64), workspace_fingerprint.as_deref(), commit.as_deref(), host_service_version.as_deref(), None, now,
            )?;
            insert_audit(conn, &audit_id, "verification_run_recorded", contract_id.as_deref(), Some(&run_id), prepared.contract.as_ref().map(|c| c.logical_id.as_str()), None, &format!("verification run outcome {}", outcome_class_str(outcome_class)), now)?;
            if let Some(snapshot) = prepared.contract.as_ref() {
                let passed_supports = (passed == Some(true) && outcome_class == TaskOutcomeClass::VerifiedSuccess) || passed == Some(false);
                if passed_supports {
                    if passed == Some(true) && snapshot.status == ValidationContractStatus::Suspended {
                        conn.execute("UPDATE validation_contracts SET status = 'active', suspended_at = NULL, suspension_reason = NULL, revalidated_at = ?1, updated_at = ?1 WHERE id = ?2", params![now, snapshot.id]).map_err(db_write)?;
                        conn.execute("UPDATE verification_revalidations SET status = 'resolved', resolved_at = ?1, resolved_run_id = ?2 WHERE contract_id = ?3 AND status = 'pending'", params![now, run_id, snapshot.id]).map_err(db_write)?;
                        let revalidated_audit = ids.next()?;
                        insert_audit(conn, &revalidated_audit, "validation_contract_revalidated", Some(&snapshot.id), Some(&run_id), Some(&snapshot.logical_id), None, "verification revalidated a suspended validation contract", now)?;
                    } else if passed == Some(true) {
                        conn.execute("UPDATE validation_contracts SET updated_at = ?1 WHERE id = ?2", params![now, snapshot.id]).map_err(db_write)?;
                    }
                }
            }
            Ok(VerificationRunResult { executed: true, verification_path_enabled: true, reason: None, outcome_class, run: Some(run) })
        }
    }
}

/// Record the run and, in the same transaction, auto-settle matching open predictions.
fn record_verification_outcome_in_tx(conn: &Connection, prepared: PreparedVerification, outcome: VerificationOutcome, now: &str, ids: &mut IdBag, ctx: &CallCtx) -> Result<VerificationRunResult, DomainErrorInfo> {
    release_lease(conn, &prepared.lease_id)?;
    let evidence_contract = prepared.contract.as_ref().map(|contract| (
        contract.memory_version_id.clone(), contract.independence_key.clone(), contract.coverage_path.clone(), contract.logical_id.clone(),
    ));
    let result = record_verification_outcome_inner(conn, prepared, outcome, now, ids)?;
    if let Some(run) = result.run.as_ref() {
        crate::world::auto_settle_verification_run(conn, ctx, now, ids, &run.id)?;
        // The hard verification outcome feeds the promotion evidence ladder inside the same
        // transaction. This mirrors the legacy verification-service contract: only a bound
        // verified_success pass or a definitive fail produces strong evidence, attributed to the
        // contract's own independence key and coverage path. Legacy `memory_record_versions`
        // bindings are not commitments and are skipped rather than half-migrated.
        if let Some((memory_version_id, independence_key, coverage_path, logical_id)) = evidence_contract {
            let passed = run.passed;
            let eligible = (passed == Some(true) && result.outcome_class == TaskOutcomeClass::VerifiedSuccess) || passed == Some(false);
            if eligible && crate::promotion::commitment_evidence_target(conn, &memory_version_id)? {
                let now_dt = timeutil::parse_iso(now).unwrap_or_else(chrono::Utc::now);
                let (kind, kind_tag) = if passed == Some(true) { (PromotionEvidenceKind::VerificationPass, "pass") } else { (PromotionEvidenceKind::VerificationFailure, "failure") };
                let mut auto_ids = crate::promotion::auto_evidence_ids(&format!("verification:{}:{}", run.id, kind_tag));
                crate::promotion::record_evidence_in_tx(conn, &mut auto_ids, PromotionEvidenceInput {
                    memory_version_id,
                    kind,
                    independence_key,
                    coverage_path: Some(coverage_path),
                    hard_verified: Some(true),
                    soft: None,
                    judge_only: None,
                    inferred_criteria: None,
                    source_ref: Some(run.id.clone()),
                    outcome_ref: None,
                    task_id: run.task_id.clone(),
                    note: Some(format!("host verification run {} corroborates {}", run.id, logical_id)),
                }, ctx, now_dt, now)?;
            }
        }
    }
    Ok(result)
}

// ---------------------------------------------------------------------------
// Invalidation
// ---------------------------------------------------------------------------

fn invalidate_runs(conn: &Connection, input: VerificationInvalidationInput, ctx: &CallCtx, now: &str, ids: &mut IdBag) -> Result<VerificationInvalidationReport, DomainErrorInfo> {
    let fingerprint = input.workspace_fingerprint.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(str::to_string);
    let commit = input.commit.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(str::to_string);
    if fingerprint.is_none() && commit.is_none() { return Err(invalid("a current workspaceFingerprint or commit is required to invalidate verifications")); }
    let task_id = input.task_id.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(str::to_string);
    if let Some(task) = task_id.as_deref() { if !task_writable(conn, ctx, task) { return Err(error(DomainErrorCode::Forbidden, "verification taskId is not authorized")); } }
    let reason_note = input.reason.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(|value| value.chars().take(500).collect::<String>());
    let mut statement = conn.prepare("SELECT * FROM verification_runs WHERE invalidated = 0 ORDER BY created_at ASC, rowid ASC").map_err(db_read)?;
    let rows: Vec<VerificationRun> = statement.query_map([], run_from_row).map_err(db_read)?.collect::<rusqlite::Result<Vec<_>>>().map_err(db_read)?;
    let mut invalidated_run_ids = Vec::new();
    let mut suspended_contract_ids = Vec::new();
    let mut suspended_skill_ids = Vec::new();
    let mut revalidation_ids = Vec::new();
    let mut audit_ids = Vec::new();
    let mut reason_codes: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    let mut contract_ids: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    for row in rows {
        if let Some(task) = task_id.as_deref() { if row.task_id.as_deref() != Some(task) { continue; } }
        if !scope_writable(conn, &row.scope, ctx) { continue; }
        let mut codes: Vec<String> = Vec::new();
        let fingerprint_unbound = row.workspace_fingerprint.as_deref().unwrap_or("").is_empty();
        let commit_unbound = row.commit.as_deref().unwrap_or("").is_empty();
        if fingerprint_unbound { codes.push("workspace_fingerprint_unbound".into()); }
        if commit_unbound { codes.push("commit_unbound".into()); }
        if let (Some(current), Some(row_fp)) = (fingerprint.as_deref(), row.workspace_fingerprint.as_deref()) {
            if !row_fp.is_empty() && row_fp != current { codes.push("workspace_fingerprint_changed".into()); }
        }
        if let (Some(current), Some(row_commit)) = (commit.as_deref(), row.commit.as_deref()) {
            if !row_commit.is_empty() && row_commit != current { codes.push("commit_changed".into()); }
        }
        if codes.is_empty() { continue; }
        for code in &codes { reason_codes.insert(code.clone()); }
        let invalidation_reason = codes.join(",") + reason_note.as_deref().map(|note| format!(":{note}")).as_deref().unwrap_or("");
        conn.execute("UPDATE verification_runs SET invalidated = 1, invalidated_at = ?1, invalidation_reason = ?2 WHERE id = ?3", params![now, invalidation_reason, row.id]).map_err(db_write)?;
        invalidated_run_ids.push(row.id.clone());
        let audit_id = ids.next()?;
        insert_audit(conn, &audit_id, "verification_run_invalidated", row.contract_id.as_deref(), Some(&row.id), None, None, &invalidation_reason, now)?;
        audit_ids.push(audit_id);
        if let Some(contract_id) = row.contract_id.clone() { contract_ids.insert(contract_id); }
    }
    for contract_id in contract_ids {
        let Some(contract) = load_contract(conn, &contract_id)? else { continue; };
        if contract.status == ValidationContractStatus::Active {
            conn.execute("UPDATE validation_contracts SET status = 'suspended', suspended_at = ?1, suspension_reason = 'verification_invalidated', updated_at = ?1 WHERE id = ?2", params![now, contract_id]).map_err(db_write)?;
            suspended_contract_ids.push(contract_id.clone());
            let audit_id = ids.next()?;
            insert_audit(conn, &audit_id, "validation_contract_suspended", Some(&contract_id), None, Some(&contract.logical_id), None, "validation contract suspended after verification invalidation", now)?;
            audit_ids.push(audit_id);
            let pending: Option<String> = conn.query_row("SELECT id FROM verification_revalidations WHERE contract_id = ?1 AND status = 'pending' LIMIT 1", [&contract_id], |row| row.get(0)).optional().map_err(db_read)?;
            if pending.is_none() {
                let revalidation_id = ids.next()?;
                conn.execute("INSERT INTO verification_revalidations(id, contract_id, logical_id, reason, status, created_at, resolved_at, resolved_run_id) VALUES (?1,?2,?3,'verification_invalidated','pending',?4,NULL,NULL)", params![revalidation_id, contract_id, contract.logical_id, now]).map_err(db_write)?;
                revalidation_ids.push(revalidation_id);
                let audit_id = ids.next()?;
                insert_audit(conn, &audit_id, "verification_revalidation_queued", Some(&contract_id), None, Some(&contract.logical_id), None, "revalidation queued after verification invalidation", now)?;
                audit_ids.push(audit_id);
            }
        }
        let mut deps_statement = conn.prepare("SELECT * FROM verification_skill_dependencies WHERE logical_id = ?1 AND status = 'active' ORDER BY created_at ASC, rowid ASC").map_err(db_read)?;
        let deps: Vec<VerificationSkillDependency> = deps_statement.query_map([&contract.logical_id], dependency_from_row).map_err(db_read)?.collect::<rusqlite::Result<Vec<_>>>().map_err(db_read)?;
        for dependency in deps {
            conn.execute("UPDATE verification_skill_dependencies SET status = 'suspended', suspended_at = ?1, suspension_reason = 'verification_invalidated', updated_at = ?1 WHERE id = ?2", params![now, dependency.id]).map_err(db_write)?;
            suspended_skill_ids.push(dependency.skill_id.clone());
            let audit_id = ids.next()?;
            insert_audit(conn, &audit_id, "verification_skill_dependency_suspended", Some(&contract_id), None, Some(&contract.logical_id), Some(&dependency.skill_id), "dependent skill suspended after verification invalidation", now)?;
            audit_ids.push(audit_id);
        }
    }
    Ok(VerificationInvalidationReport {
        invalidated_run_ids, suspended_contract_ids, suspended_skill_ids, revoked_skill_ids: Vec::new(),
        revalidation_ids, audit_ids, reason_codes: reason_codes.into_iter().collect(), invalidated_at: now.to_string(),
    })
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

fn list_runs(conn: &Connection, filter: &VerificationRunFilter, ctx: &CallCtx) -> Result<Vec<VerificationRun>, DomainErrorInfo> {
    let mut statement = conn.prepare("SELECT * FROM verification_runs ORDER BY created_at ASC, rowid ASC").map_err(db_read)?;
    let rows = statement.query_map([], run_from_row).map_err(db_read)?;
    let limit = filter.limit.unwrap_or(200).clamp(1, 1000) as usize;
    let mut out = Vec::new();
    for row in rows {
        let run = row.map_err(db_read)?;
        if let Some(task) = filter.task_id.as_deref() { if run.task_id.as_deref() != Some(task) { continue; } }
        if let Some(contract) = filter.contract_id.as_deref() { if run.contract_id.as_deref() != Some(contract) { continue; } }
        if let Some(command) = filter.command_id.as_deref() { if run.command_id != command { continue; } }
        if let Some(outcome) = filter.outcome_class { if run.outcome_class != outcome { continue; } }
        if let Some(invalidated) = filter.invalidated { if run.invalidated != invalidated { continue; } }
        if !scope_visible(conn, &run.scope, ctx) { continue; }
        out.push(run);
        if out.len() >= limit { break; }
    }
    Ok(out)
}

fn list_revalidations(conn: &Connection, filter: &VerificationRevalidationFilter, ctx: &CallCtx) -> Result<Vec<VerificationRevalidation>, DomainErrorInfo> {
    let mut statement = conn.prepare("SELECT * FROM verification_revalidations ORDER BY created_at ASC, rowid ASC").map_err(db_read)?;
    let rows = statement.query_map([], revalidation_from_row).map_err(db_read)?;
    let limit = filter.limit.unwrap_or(200).clamp(1, 1000) as usize;
    let mut out = Vec::new();
    for row in rows {
        let revalidation = row.map_err(db_read)?;
        if let Some(contract) = filter.contract_id.as_deref() { if revalidation.contract_id != contract { continue; } }
        if let Some(status) = filter.status { if revalidation.status != status { continue; } }
        if !admin(ctx) {
            let Some(contract) = load_contract(conn, &revalidation.contract_id)? else { continue; };
            if !contract_visible(conn, &contract, ctx) { continue; }
        }
        out.push(revalidation);
        if out.len() >= limit { break; }
    }
    Ok(out)
}

fn list_audit(conn: &Connection, filter: &VerificationAuditFilter, ctx: &CallCtx) -> Result<Vec<VerificationAuditEntry>, DomainErrorInfo> {
    let mut statement = conn.prepare("SELECT * FROM verification_audit_events ORDER BY created_at ASC, rowid ASC").map_err(db_read)?;
    let rows = statement.query_map([], audit_from_row).map_err(db_read)?;
    let limit = filter.limit.unwrap_or(500).clamp(1, 1000) as usize;
    let mut out = Vec::new();
    for row in rows {
        let entry = row.map_err(db_read)?;
        if let Some(kind) = filter.kind.as_deref() { if entry.kind != kind { continue; } }
        if let Some(contract) = filter.contract_id.as_deref() { if entry.contract_id.as_deref() != Some(contract) { continue; } }
        if let Some(run) = filter.run_id.as_deref() { if entry.run_id.as_deref() != Some(run) { continue; } }
        if let Some(logical) = filter.logical_id.as_deref() { if entry.logical_id.as_deref() != Some(logical) { continue; } }
        if !admin(ctx) {
            let mut visible = false;
            if let Some(contract_id) = entry.contract_id.as_deref() {
                if let Some(contract) = load_contract(conn, contract_id)? { visible = contract_visible(conn, &contract, ctx); }
            }
            if !visible {
                if let Some(run_id) = entry.run_id.as_deref() {
                    if let Some(run) = load_run(conn, run_id)? { visible = scope_visible(conn, &run.scope, ctx); }
                }
            }
            if !visible {
                if let Some(logical) = entry.logical_id.as_deref() {
                    if let Some(scope) = scope_for_logical(conn, logical)? { visible = scope_visible(conn, &scope, ctx); }
                }
            }
            if !visible { continue; }
        }
        out.push(entry);
        if out.len() >= limit { break; }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

pub(crate) fn is_read_only(request: &MemoryVerificationRequest) -> bool {
    matches!(
        request,
        MemoryVerificationRequest::ListScopeRoots
            | MemoryVerificationRequest::ListVerificationCommands
            | MemoryVerificationRequest::GetValidationContract { .. }
            | MemoryVerificationRequest::ListValidationContracts { .. }
            | MemoryVerificationRequest::GetVerificationRun { .. }
            | MemoryVerificationRequest::ListVerificationRuns { .. }
            | MemoryVerificationRequest::ListVerificationRevalidations { .. }
            | MemoryVerificationRequest::ListSkillDependencies { .. }
            | MemoryVerificationRequest::ListVerificationAudit { .. }
    )
}

/// Read-only verification use cases: executed on a reader connection without any write
/// transaction. The connection is opened read-only with query_only=ON.
pub(crate) fn execute_verification_read(
    conn: &Connection,
    request: MemoryVerificationRequest,
    ctx: &CallCtx,
    runtime: CallRuntime,
) -> Result<MemoryVerificationResult, DomainErrorInfo> {
    if !is_read_only(&request) {
        return Err(error(DomainErrorCode::Internal, "write verification request reached a read connection"));
    }
    dispatch_verification(conn, request, ctx, runtime)
}

/// Every write verification use case runs in one explicit IMMEDIATE transaction on the single
/// writer thread; a failure midway rolls back every row/audit written by the use case.
pub(crate) fn execute_verification(
    conn: &mut Connection,
    request: MemoryVerificationRequest,
    ctx: &CallCtx,
    runtime: CallRuntime,
) -> Result<MemoryVerificationResult, DomainErrorInfo> {
    if is_read_only(&request) {
        return dispatch_verification(conn, request, ctx, runtime);
    }
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(db_write)?;
    let result = dispatch_verification(&tx, request, ctx, runtime)?;
    tx.commit().map_err(db_write)?;
    Ok(result)
}

fn dispatch_verification(
    conn: &Connection,
    request: MemoryVerificationRequest,
    ctx: &CallCtx,
    runtime: CallRuntime,
) -> Result<MemoryVerificationResult, DomainErrorInfo> {
    let now = timeutil::format_iso(runtime.clock_now()?);
    let mut ids = runtime.ids();
    let mut out = MemoryVerificationResult::default();
    match request {
        MemoryVerificationRequest::RegisterScopeRoot { input } => out.scope_root = Some(register_scope_root(conn, input, ctx, &now)?),
        MemoryVerificationRequest::RegisterVerificationCommands { templates } => out.commands = Some(register_commands(conn, templates, ctx, &now)?),
        MemoryVerificationRequest::ListVerificationCommands => out.commands = Some(registered_templates(conn)?),
        MemoryVerificationRequest::ListScopeRoots => out.scope_roots = Some(list_scope_roots(conn, ctx)?),
        MemoryVerificationRequest::RegisterValidationContract { input } => out.contract = Some(register_validation_contract(conn, input, ctx, &now, &mut ids)?),
        MemoryVerificationRequest::GetValidationContract { id } => {
            let contract = load_contract(conn, &id)?.filter(|contract| contract_visible(conn, contract, ctx)).ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "validation contract is unavailable"))?;
            out.contract = Some(contract);
        }
        MemoryVerificationRequest::ListValidationContracts { filter } => out.contracts = Some(list_contracts(conn, &filter, ctx)?),
        MemoryVerificationRequest::GetVerificationRun { id } => {
            let run = load_run(conn, &id)?.filter(|run| scope_visible(conn, &run.scope, ctx)).ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "verification run is unavailable"))?;
            out.run = Some(run);
        }
        MemoryVerificationRequest::ListVerificationRuns { filter } => out.runs = Some(list_runs(conn, &filter, ctx)?),
        MemoryVerificationRequest::InvalidateVerificationRuns { input } => out.invalidation = Some(invalidate_runs(conn, input, ctx, &now, &mut ids)?),
        MemoryVerificationRequest::ListVerificationRevalidations { filter } => out.revalidations = Some(list_revalidations(conn, &filter, ctx)?),
        MemoryVerificationRequest::LinkSkillDependency { input } => out.dependency = Some(link_skill_dependency(conn, input, ctx, &now, &mut ids)?),
        MemoryVerificationRequest::ListSkillDependencies { filter } => out.dependencies = Some(list_dependencies(conn, &filter, ctx)?),
        MemoryVerificationRequest::ListVerificationAudit { filter } => out.audit = Some(list_audit(conn, &filter, ctx)?),
    }
    Ok(out)
}

/// Prepare one verification run in its own explicit IMMEDIATE transaction. A stale contract
/// suspension (UPDATE + audit) is deliberately committed even though prepare then returns
/// MEMORY_INVALID_TRANSITION; every other error rolls back.
pub(crate) fn execute_verification_prepare(
    conn: &mut Connection,
    input: VerificationRunInput,
    ctx: &CallCtx,
    now: &str,
    ids: &mut IdBag,
) -> Result<PreparedVerification, DomainErrorInfo> {
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(db_write)?;
    let outcome = prepare_verification(&tx, input, ctx, now, ids);
    match outcome {
        Ok(prepared) => { tx.commit().map_err(db_write)?; Ok(prepared) }
        Err(failure) => {
            // Only the deliberate stale-contract suspension is committed alongside its error;
            // every other failure rolls back by dropping the transaction.
            if failure.code == DomainErrorCode::MemoryInvalidTransition { let _ = tx.commit(); }
            Err(failure)
        }
    }
}

/// Record one verification run (run row + audit + contract/revalidation/skill writes) atomically.
pub(crate) fn execute_verification_record(
    conn: &mut Connection,
    prepared: PreparedVerification,
    outcome: VerificationOutcome,
    now: &str,
    ids: &mut IdBag,
    ctx: &CallCtx,
) -> Result<VerificationRunResult, DomainErrorInfo> {
    let lease_id = prepared.lease_id.clone();
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(db_write)?;
    let result = match record_verification_outcome_in_tx(&tx, prepared, outcome, now, ids, ctx) {
        Ok(result) => result,
        Err(error) => {
            // The transaction rolls back the in-transaction lease release as well; the lease was
            // acquired by prepare on the connection, so release it explicitly or a failed record
            // write would block the template until the stale-lease cutoff.
            drop(tx);
            let _ = release_lease(conn, &lease_id);
            return Err(error);
        }
    };
    if let Err(error) = tx.commit() {
        let _ = release_lease(conn, &lease_id);
        return Err(db_write(error));
    }
    Ok(result)
}

/// Record one verification outcome inside the caller's already-open transaction. Used by the
/// world experiment executor so the verification run, the experiment result and the hypothesis
/// promotion evidence commit or roll back together.
pub(crate) fn record_verification_outcome_within_tx(
    conn: &Connection,
    prepared: PreparedVerification,
    outcome: VerificationOutcome,
    now: &str,
    ids: &mut IdBag,
    ctx: &CallCtx,
) -> Result<VerificationRunResult, DomainErrorInfo> {
    record_verification_outcome_in_tx(conn, prepared, outcome, now, ids, ctx)
}
