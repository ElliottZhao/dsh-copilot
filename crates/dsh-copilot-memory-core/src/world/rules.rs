//! World rule lifecycle: hypothesis -> candidate -> verified -> active, refutation/retirement and
//! immutable revisions. All transitions and persistence happen here; no TypeScript rule exists.

use dsh_copilot_contracts::error::DomainErrorInfo;
use dsh_copilot_contracts::memory_world::*;
use rusqlite::{params, Connection, Row};

use super::*;

const POLICY_VERSION: &str = "memory-world-model-policy/v1";
const GENERATOR_VERSION: &str = "dsh-copilot-memory/world-model-1";
const RETENTION_POLICY: &str = "world-model";
const MAX_TEXT: usize = 4_000;
const MAX_FIELD: usize = 1_000;

pub(crate) enum CloseKind { Retire, Refute }

fn kind_str(kind: WorldRuleKind) -> &'static str {
    match kind { WorldRuleKind::Factual => "factual", WorldRuleKind::Procedural => "procedural" }
}
fn parse_kind(value: &str) -> WorldRuleKind {
    if value == "procedural" { WorldRuleKind::Procedural } else { WorldRuleKind::Factual }
}
fn status_str(status: WorldRuleStatus) -> &'static str {
    match status {
        WorldRuleStatus::Hypothesis => "hypothesis",
        WorldRuleStatus::Candidate => "candidate",
        WorldRuleStatus::Verified => "verified",
        WorldRuleStatus::Active => "active",
        WorldRuleStatus::Retired => "retired",
        WorldRuleStatus::Refuted => "refuted",
        WorldRuleStatus::Superseded => "superseded",
    }
}
fn parse_status(value: &str) -> WorldRuleStatus {
    match value {
        "candidate" => WorldRuleStatus::Candidate,
        "verified" => WorldRuleStatus::Verified,
        "active" => WorldRuleStatus::Active,
        "retired" => WorldRuleStatus::Retired,
        "refuted" => WorldRuleStatus::Refuted,
        "superseded" => WorldRuleStatus::Superseded,
        _ => WorldRuleStatus::Hypothesis,
    }
}

const SELECT: &str = "SELECT id, logical_id, revision, supersedes_id, superseded_by_id, scope_type, scope_id, task_id, rule_kind, content, condition_text, trigger_text, action_text, expected_effect, validation, status, confidence, valid_from, valid_to, expires_at, evidence_refs_json, verification_run_ids_json, reason, policy_version, generator_version, sensitivity, retention_policy, created_at, updated_at FROM world_rules";

pub(crate) fn row_to_rule(row: &Row<'_>) -> rusqlite::Result<WorldRule> {
    let scope_type: String = row.get("scope_type")?;
    let scope_id: String = row.get("scope_id")?;
    let status: String = row.get("status")?;
    let kind: String = row.get("rule_kind")?;
    let evidence: String = row.get("evidence_refs_json")?;
    let verification: String = row.get("verification_run_ids_json")?;
    Ok(WorldRule {
        id: row.get("id")?,
        logical_id: row.get("logical_id")?,
        revision: row.get::<_, i64>("revision")? as u32,
        supersedes_id: row.get("supersedes_id")?,
        superseded_by_id: row.get("superseded_by_id")?,
        scope: scope_from_row(&scope_type, &scope_id),
        task_id: row.get("task_id")?,
        rule_kind: parse_kind(&kind),
        content: row.get("content")?,
        condition: row.get("condition_text")?,
        trigger: row.get("trigger_text")?,
        action: row.get("action_text")?,
        expected_effect: row.get("expected_effect")?,
        validation: row.get("validation")?,
        status: parse_status(&status),
        confidence: row.get("confidence")?,
        valid_from: row.get("valid_from")?,
        valid_to: row.get("valid_to")?,
        expires_at: row.get("expires_at")?,
        evidence_refs: parse_string_list(&evidence),
        verification_run_ids: parse_string_list(&verification),
        reason: row.get("reason")?,
        record_kind: "rule".into(),
        authority_class: "world_rule".into(),
        policy_version: row.get("policy_version")?,
        generator_version: row.get("generator_version")?,
        sensitivity: row.get("sensitivity")?,
        retention_policy: row.get("retention_policy")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

fn load(conn: &Connection, id: &str) -> Result<Option<WorldRule>, DomainErrorInfo> {
    let mut stmt = conn.prepare(&format!("{SELECT} WHERE id = ?1")).map_err(db_failure)?;
    let mut rows = stmt.query(params![id]).map_err(db_failure)?;
    match rows.next().map_err(db_failure)? {
        Some(row) => Ok(Some(row_to_rule(row).map_err(db_failure)?)),
        None => Ok(None),
    }
}

fn require_visible(conn: &Connection, env: &WorldEnv<'_>, id: &str) -> Result<WorldRule, DomainErrorInfo> {
    if id.trim().is_empty() || id.chars().count() > 256 {
        return Err(not_found("world rule not found"));
    }
    match load(conn, id)? {
        Some(rule) if is_visible(conn, env.ctx, &rule.scope) => Ok(rule),
        _ => Err(not_found("world rule not found")),
    }
}

pub(crate) fn create_rule(conn: &Connection, env: &mut WorldEnv<'_>, input: &WorldRuleInput) -> Result<WorldRule, DomainErrorInfo> {
    let scope = resolve_write_scope(conn, input.scope.as_ref(), env.ctx)?;
    let content = required_text(&input.content, "content", MAX_TEXT)?;
    let kind = input.rule_kind.unwrap_or(WorldRuleKind::Factual);
    let confidence = match input.confidence { Some(value) => Some(unit_probability(value, "confidence")?), None => None };
    let valid_from = match input.valid_from.as_deref() { Some(value) => Some(normalize_iso(value, "validFrom")?), None => Some(env.now.to_string()) };
    let valid_to = optional_iso(input.valid_to.as_deref(), "validTo")?;
    let expires_at = optional_iso(input.expires_at.as_deref(), "expiresAt")?;
    let status = match input.status.unwrap_or(WorldRuleStatus::Hypothesis) {
        WorldRuleStatus::Hypothesis => WorldRuleStatus::Hypothesis,
        WorldRuleStatus::Candidate => WorldRuleStatus::Candidate,
        _ => return Err(invalid("a world rule can only be created as hypothesis or candidate")),
    };
    let evidence_refs = bounded_list(&input.evidence_refs, "evidenceRefs", 64, 512)?;
    let verification_run_ids = bounded_list(&input.verification_run_ids, "verificationRunIds", 64, 512)?;
    let task_id = match input.task_id.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => Some(value.chars().take(128).collect::<String>()),
        None => None,
    };
    let condition = optional_text(input.condition.as_deref(), "condition", MAX_FIELD)?;
    let trigger = optional_text(input.trigger.as_deref(), "trigger", MAX_FIELD)?;
    let action = optional_text(input.action.as_deref(), "action", MAX_FIELD)?;
    let expected_effect = optional_text(input.expected_effect.as_deref(), "expectedEffect", MAX_FIELD)?;
    let validation = optional_text(input.validation.as_deref(), "validation", MAX_FIELD)?;
    let reason = optional_text(input.reason.as_deref(), "reason", MAX_FIELD)?;
    let id = env.next_id()?;
    conn.execute(
        "INSERT INTO world_rules(id, logical_id, revision, supersedes_id, superseded_by_id, scope_type, scope_id, task_id, rule_kind, content, condition_text, trigger_text, action_text, expected_effect, validation, status, confidence, valid_from, valid_to, expires_at, evidence_refs_json, verification_run_ids_json, reason, policy_version, generator_version, sensitivity, retention_policy, created_at, updated_at)
         VALUES (?1, ?1, 1, NULL, NULL, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, 'normal', ?22, ?23, ?23)",
        params![id, scope_kind_str(scope.kind), scope.id, task_id, kind_str(kind), content, condition, trigger, action, expected_effect, validation, status_str(status), confidence, valid_from, valid_to, expires_at, encode_string_list(&evidence_refs), encode_string_list(&verification_run_ids), reason, POLICY_VERSION, GENERATOR_VERSION, RETENTION_POLICY, env.now],
    ).map_err(db_failure)?;
    require_visible(conn, env, &id)
}

pub(crate) fn all_unsuperseded_rules(conn: &Connection) -> Result<Vec<WorldRule>, DomainErrorInfo> {
    let mut stmt = conn.prepare(&format!("{SELECT} WHERE superseded_by_id IS NULL ORDER BY rowid ASC")).map_err(db_failure)?;
    let mut rows = stmt.query([]).map_err(db_failure)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(db_failure)? {
        out.push(row_to_rule(row).map_err(db_failure)?);
    }
    Ok(out)
}

pub(crate) fn get_rule(conn: &Connection, env: &WorldEnv<'_>, id: &str) -> Result<WorldRule, DomainErrorInfo> {
    require_visible(conn, env, id)
}

pub(crate) fn list_rules(conn: &Connection, env: &WorldEnv<'_>, filter: &WorldRuleListFilter) -> Result<Vec<WorldRule>, DomainErrorInfo> {
    let scope_filter = resolve_list_scope(conn, filter.scope.as_ref(), env.ctx)?;
    let limit = clamp_limit(filter.limit, 100, 500);
    let mut stmt = conn.prepare(&format!("{SELECT} ORDER BY rowid DESC")).map_err(db_failure)?;
    let mut rows = stmt.query([]).map_err(db_failure)?;
    let mut out: Vec<WorldRule> = Vec::new();
    let mut seen_logical: Vec<String> = Vec::new();
    while let Some(row) = rows.next().map_err(db_failure)? {
        let rule = row_to_rule(row).map_err(db_failure)?;
        if !is_visible(conn, env.ctx, &rule.scope) { continue; }
        if let Some(scope) = &scope_filter {
            if rule.scope.kind != scope.kind || rule.scope.id != scope.id { continue; }
        }
        if let Some(logical_id) = &filter.logical_id { if &rule.logical_id != logical_id { continue; } }
        if let Some(status) = filter.status { if rule.status != status { continue; } }
        if let Some(kind) = filter.rule_kind { if rule.rule_kind != kind { continue; } }
        if let Some(task_id) = &filter.task_id { if rule.task_id.as_deref() != Some(task_id.as_str()) { continue; } }
        if !filter.include_history {
            if seen_logical.iter().any(|entry| entry == &rule.logical_id) { continue; }
            seen_logical.push(rule.logical_id.clone());
        }
        out.push(rule);
        if out.len() >= limit { break; }
    }
    Ok(out)
}

pub(crate) fn submit_rule(conn: &Connection, env: &mut WorldEnv<'_>, id: &str) -> Result<WorldRule, DomainErrorInfo> {
    let rule = require_visible(conn, env, id)?;
    if rule.status == WorldRuleStatus::Candidate { return Ok(rule); }
    if rule.status != WorldRuleStatus::Hypothesis {
        return Err(invalid_transition("only a hypothesis can be submitted as a candidate"));
    }
    conn.execute("UPDATE world_rules SET status = 'candidate', updated_at = ?1 WHERE id = ?2", params![env.now, id]).map_err(db_failure)?;
    require_visible(conn, env, id)
}

pub(crate) fn verify_rule(conn: &Connection, env: &mut WorldEnv<'_>, id: &str, input: &WorldRuleVerificationInput) -> Result<WorldRule, DomainErrorInfo> {
    let rule = require_visible(conn, env, id)?;
    if matches!(rule.status, WorldRuleStatus::Retired | WorldRuleStatus::Superseded | WorldRuleStatus::Refuted) {
        return Err(invalid_transition("a terminal world rule revision cannot be re-verified"));
    }
    let run_ids = merge_unique(&rule.verification_run_ids, &bounded_list(&input.verification_run_ids, "verificationRunIds", 64, 512)?);
    let evidence = merge_unique(&rule.evidence_refs, &bounded_list(&input.evidence_refs, "evidenceRefs", 64, 512)?);
    if input.passed {
        if rule.validation.is_none() {
            return Err(invalid("a world rule needs a validation contract before it can be verified"));
        }
        if run_ids.is_empty() && evidence.is_empty() {
            return Err(invalid("verified world rules require verification runs or evidence"));
        }
    }
    let confidence = match input.confidence { Some(value) => Some(unit_probability(value, "confidence")?), None => rule.confidence };
    let status = if input.passed {
        if rule.status == WorldRuleStatus::Active { WorldRuleStatus::Active } else { WorldRuleStatus::Verified }
    } else { WorldRuleStatus::Refuted };
    let valid_to = if input.passed { rule.valid_to.clone() } else { rule.valid_to.clone().or_else(|| Some(env.now.to_string())) };
    let reason = optional_text(input.reason.as_deref(), "reason", MAX_FIELD)?;
    conn.execute(
        "UPDATE world_rules SET status = ?1, confidence = ?2, valid_to = ?3, evidence_refs_json = ?4, verification_run_ids_json = ?5, reason = COALESCE(?6, reason), updated_at = ?7 WHERE id = ?8",
        params![status_str(status), confidence, valid_to, encode_string_list(&evidence), encode_string_list(&run_ids), reason, env.now, id],
    ).map_err(db_failure)?;
    require_visible(conn, env, id)
}

pub(crate) fn activate_rule(conn: &Connection, env: &mut WorldEnv<'_>, id: &str) -> Result<WorldRule, DomainErrorInfo> {
    let rule = require_visible(conn, env, id)?;
    if rule.status != WorldRuleStatus::Verified {
        return Err(invalid_transition("only a verified world rule can be activated"));
    }
    conn.execute("UPDATE world_rules SET status = 'active', valid_to = NULL, updated_at = ?1 WHERE id = ?2", params![env.now, id]).map_err(db_failure)?;
    require_visible(conn, env, id)
}

pub(crate) fn close_rule(conn: &Connection, env: &mut WorldEnv<'_>, id: &str, input: &WorldRuleTransitionInput, kind: CloseKind) -> Result<WorldRule, DomainErrorInfo> {
    let rule = require_visible(conn, env, id)?;
    if matches!(rule.status, WorldRuleStatus::Retired | WorldRuleStatus::Refuted | WorldRuleStatus::Superseded) {
        return Err(invalid_transition("world rule is already terminal or superseded"));
    }
    let evidence = merge_unique(&rule.evidence_refs, &bounded_list(&input.evidence_refs, "evidenceRefs", 64, 512)?);
    let status = match kind { CloseKind::Retire => WorldRuleStatus::Retired, CloseKind::Refute => WorldRuleStatus::Refuted };
    let valid_to = rule.valid_to.clone().or_else(|| Some(env.now.to_string()));
    let reason = optional_text(input.reason.as_deref(), "reason", MAX_FIELD)?;
    conn.execute(
        "UPDATE world_rules SET status = ?1, valid_to = ?2, evidence_refs_json = ?3, reason = COALESCE(?4, reason), updated_at = ?5 WHERE id = ?6",
        params![status_str(status), valid_to, encode_string_list(&evidence), reason, env.now, id],
    ).map_err(db_failure)?;
    require_visible(conn, env, id)
}

pub(crate) fn revise_rule(conn: &Connection, env: &mut WorldEnv<'_>, id: &str, input: &WorldRuleRevisionInput) -> Result<WorldRule, DomainErrorInfo> {
    let rule = require_visible(conn, env, id)?;
    if matches!(rule.status, WorldRuleStatus::Retired | WorldRuleStatus::Refuted | WorldRuleStatus::Superseded) {
        return Err(invalid_transition("retired, refuted or superseded rules cannot be revised"));
    }
    let content = match &input.content { Some(value) => required_text(value, "content", MAX_TEXT)?, None => rule.content.clone() };
    let kind = input.rule_kind.unwrap_or(rule.rule_kind);
    let condition = match &input.condition { Some(value) => optional_text(Some(value), "condition", MAX_FIELD)?, None => rule.condition.clone() };
    let trigger = match &input.trigger { Some(value) => optional_text(Some(value), "trigger", MAX_FIELD)?, None => rule.trigger.clone() };
    let action = match &input.action { Some(value) => optional_text(Some(value), "action", MAX_FIELD)?, None => rule.action.clone() };
    let expected_effect = match &input.expected_effect { Some(value) => optional_text(Some(value), "expectedEffect", MAX_FIELD)?, None => rule.expected_effect.clone() };
    let validation = match &input.validation { Some(value) => optional_text(Some(value), "validation", MAX_FIELD)?, None => rule.validation.clone() };
    let confidence = match input.confidence { Some(value) => Some(unit_probability(value, "confidence")?), None => rule.confidence };
    let valid_from = match input.valid_from.as_deref() { Some(value) => Some(normalize_iso(value, "validFrom")?), None => Some(env.now.to_string()) };
    let valid_to = match input.valid_to.as_deref() { Some(value) => Some(normalize_iso(value, "validTo")?), None => None };
    let expires_at = match &input.expires_at { Some(value) => optional_iso(Some(value), "expiresAt")?, None => rule.expires_at.clone() };
    let evidence = match &input.evidence_refs { Some(list) => bounded_list(list, "evidenceRefs", 64, 512)?, None => rule.evidence_refs.clone() };
    let changed = content != rule.content || kind != rule.rule_kind || condition != rule.condition || trigger != rule.trigger
        || action != rule.action || expected_effect != rule.expected_effect || validation != rule.validation
        || confidence != rule.confidence || valid_to != rule.valid_to || expires_at != rule.expires_at || evidence != rule.evidence_refs;
    if !changed {
        return Err(invalid("a world rule revision must change at least one field"));
    }
    let new_id = env.next_id()?;
    let reason = optional_text(input.reason.as_deref(), "reason", MAX_FIELD)?;
    conn.execute(
        "UPDATE world_rules SET status = 'superseded', superseded_by_id = ?1, valid_to = COALESCE(valid_to, ?2), updated_at = ?2 WHERE id = ?3",
        params![new_id, env.now, id],
    ).map_err(db_failure)?;
    let revision = rule.revision + 1;
    conn.execute(
        "INSERT INTO world_rules(id, logical_id, revision, supersedes_id, superseded_by_id, scope_type, scope_id, task_id, rule_kind, content, condition_text, trigger_text, action_text, expected_effect, validation, status, confidence, valid_from, valid_to, expires_at, evidence_refs_json, verification_run_ids_json, reason, policy_version, generator_version, sensitivity, retention_policy, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 'candidate', ?15, ?16, ?17, ?18, ?19, '[]', ?20, ?21, ?22, ?23, ?24, ?25, ?25)",
        params![new_id, rule.logical_id, revision, id, scope_kind_str(rule.scope.kind), rule.scope.id, rule.task_id, kind_str(kind), content, condition, trigger, action, expected_effect, validation, confidence, valid_from, valid_to, expires_at, encode_string_list(&evidence), reason, POLICY_VERSION, GENERATOR_VERSION, rule.sensitivity, rule.retention_policy, env.now],
    ).map_err(db_failure)?;
    require_visible(conn, env, &new_id)
}
