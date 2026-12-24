//! Memory control plane: durable owner/admin pause directives (learning/recall/prediction),
//! never-ask preference, effective-state projection and content-free control audit.
use crate::error::{self, forbidden};
use crate::runtime::CallRuntime;
use crate::scopes::{self, scope_kind_str};
use dsh_copilot_contracts::core::{Actor, CallCtx, PrincipalKind, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{MemoryControlStateView, MemoryPolicyResult, PausedMemoryControl};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub(crate) const PAUSE_KINDS: [&str; 3] = ["learning", "recall", "prediction"];
pub(crate) const CONTROL_POLICY_VERSION: &str = "memory-control-policy/v1";

fn read_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerWriteFailed, "memory control read failed")
}

fn write_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerWriteFailed, "memory control write failed")
}

/// Host-context-derived control role. Model/client-supplied role strings are never consulted.
fn control_role(actor: &Actor) -> &'static str {
    if actor.is_subagent || actor.principal.kind == PrincipalKind::Agent {
        return "agent";
    }
    if actor.roles.iter().any(|role| role == "owner-console" || role == "owner")
        || actor.principal.kind == PrincipalKind::Owner
    {
        return "owner";
    }
    if actor.roles.iter().any(|role| role == "admin") {
        return "admin";
    }
    if actor.roles.iter().any(|role| role == "user") {
        return "user";
    }
    "user"
}

fn role_allowed(role: &str) -> bool {
    matches!(role, "owner" | "admin" | "user")
}

fn has_full_control(role: &str) -> bool {
    matches!(role, "owner" | "admin")
}

fn normalize_kind(raw: &str) -> Option<Vec<&'static str>> {
    let key = raw.trim().to_lowercase();
    let key = key.trim_start_matches("pause:").trim_start_matches("pause.").trim_start_matches("pause-").trim_start_matches("pause_");
    match key {
        "all" | "*" | "everything" => Some(PAUSE_KINDS.to_vec()),
        "learn" | "learning" | "capture" | "captureenabled" => Some(vec!["learning"]),
        "recall" | "recallenabled" | "inject" => Some(vec!["recall"]),
        "prediction" | "predictions" | "prediction_injection" | "prediction-injection" => Some(vec!["prediction"]),
        _ => None,
    }
}

fn is_global(scope_type: &str, scope_id: &str) -> bool {
    scope_type == "global" || (scope_type == "user" && scope_id == "*")
}

fn row_active(expires_at: Option<&str>, now_ms: i64) -> bool {
    match expires_at {
        None => true,
        Some(value) => crate::timeutil::parse_iso(value).map(|at| at.timestamp_millis() > now_ms).unwrap_or(false),
    }
}

fn value_bool(value_json: &str) -> bool {
    serde_json::from_str::<Value>(value_json).ok().and_then(|value| value.as_bool()).unwrap_or(false)
}

/// Rust execution hook: is the given pause kind active for any of these scope keys (or global)?
/// An expired row is inactive without needing a sweeper; resume deletes the row.
pub(crate) fn is_paused_for_scopes(conn: &Connection, kind: &str, scope_keys: &[(String, String)], now_ms: i64) -> bool {
    let key = format!("pause:{kind}");
    let mut candidates: Vec<(String, String)> = vec![("global".to_string(), "*".to_string())];
    for (scope_type, scope_id) in scope_keys {
        candidates.push((scope_type.clone(), scope_id.clone()));
        candidates.push((scope_type.clone(), "*".to_string()));
    }
    for (scope_type, scope_id) in candidates {
        let found: Result<(String, Option<String>), _> = conn.query_row(
            "SELECT value_json, expires_at FROM memory_controls WHERE scope_type = ?1 AND scope_id = ?2 AND control_key = ?3",
            params![scope_type, scope_id, key],
            |row| Ok((row.get(0)?, row.get(1)?)),
        );
        if let Ok((value, expires_at)) = found {
            if row_active(expires_at.as_deref(), now_ms) && value_bool(&value) {
                return true;
            }
        }
    }
    false
}

/// The durable never-ask preference is an execution hook for clarification-producing decisions.
pub(crate) fn never_ask_active(conn: &Connection, now_ms: i64) -> bool {
    let found: Result<(String, Option<String>), _> = conn.query_row(
        "SELECT value_json, expires_at FROM memory_controls WHERE scope_type = 'global' AND scope_id = '*' AND control_key = 'never_ask'",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    );
    found.is_ok_and(|(value, expires_at)| row_active(expires_at.as_deref(), now_ms) && value_bool(&value))
}

struct ControlRow {
    scope_type: String,
    scope_id: String,
    control_key: String,
    value_json: String,
    expires_at: Option<String>,
    updated_at: String,
    updated_by: String,
}

fn load_control_rows(conn: &Connection) -> Result<Vec<ControlRow>, DomainErrorInfo> {
    let mut statement = conn
        .prepare("SELECT scope_type, scope_id, control_key, value_json, expires_at, updated_at, updated_by FROM memory_controls ORDER BY scope_type ASC, scope_id ASC, control_key ASC")
        .map_err(|err| read_failure(&err))?;
    let rows = statement
        .query_map([], |row| {
            Ok(ControlRow {
                scope_type: row.get(0)?,
                scope_id: row.get(1)?,
                control_key: row.get(2)?,
                value_json: row.get(3)?,
                expires_at: row.get(4)?,
                updated_at: row.get(5)?,
                updated_by: row.get(6)?,
            })
        })
        .map_err(|err| read_failure(&err))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|err| read_failure(&err))?);
    }
    Ok(out)
}

/// Which control rows belong in a projected state: global rows always, the explicitly requested
/// scope only, or (without a request) every scope visible to the caller. Full-control callers see all.
fn row_visible(row: &ControlRow, requested: Option<&ScopeRef>, visible: Option<&std::collections::HashSet<(String, String)>>) -> bool {
    if is_global(&row.scope_type, &row.scope_id) {
        return true;
    }
    match requested {
        Some(scope) => row.scope_type == scope_kind_str(scope.kind) && row.scope_id == scope.id,
        None => match visible {
            None => true,
            Some(keys) => keys.contains(&(row.scope_type.clone(), row.scope_id.clone())),
        },
    }
}

fn visible_scope_keys(conn: &Connection, actor: &Actor) -> std::collections::HashSet<(String, String)> {
    let mut keys: std::collections::HashSet<(String, String)> = actor.scopes.iter().map(|scope| (scope_kind_str(scope.kind).to_string(), scope.id.clone())).collect();
    if let Ok(roles) = crate::policy::spaces::active_roles(conn, actor) {
        for id in roles.keys() {
            keys.insert(("team".to_string(), id.clone()));
        }
    }
    keys
}

pub(crate) fn compute_state(
    conn: &Connection,
    scope: Option<&ScopeRef>,
    visible: Option<&std::collections::HashSet<(String, String)>>,
    now_ms: i64,
    now: &str,
) -> Result<MemoryControlStateView, DomainErrorInfo> {
    let rows = load_control_rows(conn)?;
    let mut paused: BTreeMap<String, bool> = BTreeMap::new();
    for kind in PAUSE_KINDS {
        paused.insert(kind.to_string(), false);
    }
    let mut pause_items: Vec<PausedMemoryControl> = Vec::new();
    let mut never_ask = false;
    for row in rows.iter().filter(|row| row_visible(row, scope, visible)) {
        if row.control_key == "never_ask" {
            if is_global(&row.scope_type, &row.scope_id) && row_active(row.expires_at.as_deref(), now_ms) {
                never_ask = value_bool(&row.value_json);
            }
            continue;
        }
        let Some(kind) = row.control_key.strip_prefix("pause:") else { continue; };
        if !PAUSE_KINDS.contains(&kind) {
            continue;
        }
        let active = row_active(row.expires_at.as_deref(), now_ms) && value_bool(&row.value_json);
        if active {
            paused.insert(kind.to_string(), true);
        }
        pause_items.push(PausedMemoryControl {
            kind: kind.to_string(),
            paused: active,
            expires_at: row.expires_at.clone(),
            updated_at: Some(row.updated_at.clone()),
            updated_by: Some(row.updated_by.clone()),
        });
    }
    let paused_kinds = PAUSE_KINDS
        .iter()
        .filter(|kind| paused.get(**kind).copied().unwrap_or(false))
        .map(|kind| (*kind).to_string())
        .collect();
    Ok(MemoryControlStateView {
        generated_at: now.to_string(),
        policy_version: CONTROL_POLICY_VERSION.to_string(),
        never_ask,
        paused,
        pause_items,
        paused_kinds,
    })
}

pub(crate) fn state(conn: &mut Connection, scope: Option<&ScopeRef>, ctx: &CallCtx, runtime: CallRuntime) -> Result<MemoryPolicyResult, DomainErrorInfo> {
    let now_dt = runtime.clock_now()?;
    let now = crate::timeutil::format_iso(now_dt);
    if let Some(scope) = scope {
        scopes::validate_scope(scope)?;
        if !scopes::actor_can_read(conn, &ctx.actor, scope) {
            return Err(forbidden("caller cannot read controls for this scope"));
        }
    }
    let role = control_role(&ctx.actor);
    let visible = if has_full_control(role) { None } else { Some(visible_scope_keys(conn, &ctx.actor)) };
    let view = compute_state(conn, scope, visible.as_ref(), now_dt.timestamp_millis(), &now)?;
    Ok(MemoryPolicyResult { state: Some(view), ..MemoryPolicyResult::ok() })
}

fn write_audit(
    conn: &Connection,
    id: &str,
    action: &str,
    scope: Option<&ScopeRef>,
    target_ref: Option<&str>,
    actor: &str,
    actor_role: &str,
    outcome: &str,
    error_code: Option<&str>,
    before: &Value,
    after: &Value,
    now: &str,
) -> Result<Value, DomainErrorInfo> {
    let (scope_type, scope_id): (Option<String>, Option<String>) = match scope {
        Some(scope) => (Some(scope_kind_str(scope.kind).to_string()), Some(scope.id.clone())),
        None => (Some("global".to_string()), Some("*".to_string())),
    };
    let before_json = serde_json::to_string(before).unwrap_or_else(|_| "null".to_string());
    let after_json = serde_json::to_string(after).unwrap_or_else(|_| "null".to_string());
    conn.execute(
        "INSERT INTO memory_control_audit(id, action, scope_type, scope_id, target_ref, actor, actor_role, outcome, error_code, before_json, after_json, policy_version, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        params![id, action, scope_type, scope_id, target_ref, actor, actor_role, outcome, error_code, before_json, after_json, CONTROL_POLICY_VERSION, now],
    )
    .map_err(|err| write_failure(&err))?;
    Ok(json!({
        "id": id,
        "action": action,
        "scope": scope.map(|scope| json!({"kind": scope_kind_str(scope.kind), "id": scope.id})),
        "targetRef": target_ref,
        "actor": actor,
        "actorRole": actor_role,
        "outcome": outcome,
        "errorCode": error_code,
        "before": before,
        "after": after,
        "policyVersion": CONTROL_POLICY_VERSION,
        "createdAt": now,
    }))
}

pub(crate) fn apply(
    conn: &mut Connection,
    kind: &str,
    paused: bool,
    scope: Option<&ScopeRef>,
    ttl_ms: Option<u64>,
    ctx: &CallCtx,
    runtime: CallRuntime,
) -> Result<MemoryPolicyResult, DomainErrorInfo> {
    let now_dt = runtime.clock_now()?;
    let now = crate::timeutil::format_iso(now_dt);
    let now_ms = now_dt.timestamp_millis();
    let expires_at: Option<String> = ttl_ms.map(|ttl| {
        crate::timeutil::format_iso(now_dt + chrono::Duration::milliseconds(ttl.min(31_536_000_000) as i64))
    });
    let mut ids = runtime.ids();
    let audit_id = ids.next()?;
    let role = control_role(&ctx.actor);
    let actor = ctx.actor.principal.id.clone();
    if !role_allowed(&role) {
        return Err(forbidden("only owner/admin may apply memory control"));
    }
    let kind_key = kind.trim().to_lowercase().replace([' ', '-'], "_");
    if matches!(kind_key.as_str(), "never_ask" | "neverask") {
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory control write failed"))?;
        let before: Option<String> = tx
            .query_row("SELECT value_json FROM memory_controls WHERE scope_type = 'global' AND scope_id = '*' AND control_key = 'never_ask'", [], |row| row.get(0))
            .optional()
            .map_err(|err| read_failure(&err))?;
        let before_value = before.as_deref().map(value_bool);
        let stored = if paused { "true" } else { "false" };
        tx.execute(
            "INSERT INTO memory_controls(scope_type, scope_id, control_key, value_json, expires_at, updated_at, updated_by, policy_version) VALUES ('global', '*', 'never_ask', ?1, ?2, ?3, ?4, ?5) ON CONFLICT(scope_type, scope_id, control_key) DO UPDATE SET value_json = excluded.value_json, expires_at = excluded.expires_at, updated_at = excluded.updated_at, updated_by = excluded.updated_by, policy_version = excluded.policy_version",
            params![stored, expires_at, now, actor, CONTROL_POLICY_VERSION],
        )
        .map_err(|err| write_failure(&err))?;
        let audit = write_audit(
            &tx,
            &audit_id,
            "never_ask",
            scope,
            None,
            &actor,
            role,
            "applied",
            None,
            &json!({"key": "never_ask", "before": before_value}),
            &json!({"key": "never_ask", "after": paused}),
            &now,
        )?;
        tx.commit()
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory control write failed"))?;
        let visible = if has_full_control(role) { None } else { Some(visible_scope_keys(conn, &ctx.actor)) };
        let view = compute_state(conn, scope, visible.as_ref(), now_ms, &now)?;
        return Ok(MemoryPolicyResult {
            state: Some(view),
            changed: Some(true),
            audit: Some(vec![audit]),
            ..MemoryPolicyResult::ok()
        });
    }
    let Some(kinds) = normalize_kind(kind) else {
        return Err(error::invalid("pause kind must be learning, recall, prediction or all"));
    };
    if let Some(scope) = scope {
        scopes::validate_scope(scope)?;
        if !has_full_control(role) && !scopes::actor_can_write(conn, &ctx.actor, scope) {
            return Err(forbidden("caller cannot control this scope"));
        }
    }
    let scope_type = scope.map(|scope| scope_kind_str(scope.kind)).unwrap_or("global");
    let scope_id = scope.map(|scope| scope.id.as_str()).unwrap_or("*");
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory control write failed"))?;
    let mut changes: Vec<Value> = Vec::new();
    for kind in &kinds {
        let key = format!("pause:{kind}");
        let before: Option<(String, Option<String>)> = tx
            .query_row(
                "SELECT value_json, expires_at FROM memory_controls WHERE scope_type = ?1 AND scope_id = ?2 AND control_key = ?3",
                params![scope_type, scope_id, key],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|err| read_failure(&err))?;
        let before_active = before
            .as_ref()
            .map(|(value, expires)| row_active(expires.as_deref(), now_ms) && value_bool(value))
            .unwrap_or(false);
        if paused {
            tx.execute(
                "INSERT INTO memory_controls(scope_type, scope_id, control_key, value_json, expires_at, updated_at, updated_by, policy_version) VALUES (?1, ?2, ?3, 'true', ?4, ?5, ?6, ?7) ON CONFLICT(scope_type, scope_id, control_key) DO UPDATE SET value_json = excluded.value_json, expires_at = excluded.expires_at, updated_at = excluded.updated_at, updated_by = excluded.updated_by, policy_version = excluded.policy_version",
                params![scope_type, scope_id, key, expires_at, now, actor, CONTROL_POLICY_VERSION],
            )
            .map_err(|err| write_failure(&err))?;
            changes.push(json!({"key": key, "before": before_active, "after": true}));
        } else {
            let existed = before.is_some();
            if existed {
                tx.execute(
                    "DELETE FROM memory_controls WHERE scope_type = ?1 AND scope_id = ?2 AND control_key = ?3",
                    params![scope_type, scope_id, key],
                )
                .map_err(|err| write_failure(&err))?;
                changes.push(json!({"key": key, "before": before_active, "after": false}));
            }
        }
    }
    let changed = !changes.is_empty();
    let outcome = if changed { "applied" } else { "no_change" };
    let audit = write_audit(
        &tx,
        &audit_id,
        if paused { "pause" } else { "resume" },
        scope,
        None,
        &actor,
        role,
        outcome,
        None,
        &json!({"changes": changes.iter().map(|change| json!({"key": change["key"], "before": change["before"]})).collect::<Vec<_>>()}),
        &json!({"changes": changes}),
        &now,
    )?;
    tx.commit()
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory control write failed"))?;
    let visible = if has_full_control(role) { None } else { Some(visible_scope_keys(conn, &ctx.actor)) };
    let view = compute_state(conn, scope, visible.as_ref(), now_ms, &now)?;
    Ok(MemoryPolicyResult {
        state: Some(view),
        changed: Some(changed),
        audit: Some(vec![audit]),
        ..MemoryPolicyResult::ok()
    })
}

pub(crate) fn list_audit(conn: &mut Connection, limit: Option<u32>, ctx: &CallCtx, runtime: CallRuntime) -> Result<MemoryPolicyResult, DomainErrorInfo> {
    let now_dt = runtime.clock_now()?;
    let now = crate::timeutil::format_iso(now_dt);
    let role = control_role(&ctx.actor);
    let bounded = limit.map(|value| value.clamp(1, 1000)).unwrap_or(200) as usize;
    let mut statement = conn
        .prepare("SELECT id, action, scope_type, scope_id, target_ref, actor, actor_role, outcome, error_code, before_json, after_json, policy_version, created_at FROM memory_control_audit ORDER BY created_at DESC, rowid DESC LIMIT 1000")
        .map_err(|err| read_failure(&err))?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, String>(7)?,
                row.get::<_, Option<String>>(8)?,
                row.get::<_, String>(9)?,
                row.get::<_, String>(10)?,
                row.get::<_, String>(11)?,
                row.get::<_, String>(12)?,
            ))
        })
        .map_err(|err| read_failure(&err))?;
    let mut out: Vec<Value> = Vec::new();
    for row in rows {
        let (id, action, scope_type, scope_id, target_ref, actor, actor_role, outcome, error_code, before_json, after_json, policy_version, created_at) =
            row.map_err(|err| read_failure(&err))?;
        let scope_view: Option<(String, String)> = match (scope_type.as_deref(), scope_id.as_deref()) {
            (Some(kind), Some(id)) if !is_global(kind, id) => Some((kind.to_string(), id.to_string())),
            _ => None,
        };
        if let Some((kind, id)) = &scope_view {
            if !has_full_control(role) {
                let visible = visible_scope_keys(conn, &ctx.actor).contains(&(kind.clone(), id.clone()));
                if !visible {
                    continue;
                }
            }
        }
        let before: Value = serde_json::from_str(&before_json).unwrap_or(Value::Null);
        let after: Value = serde_json::from_str(&after_json).unwrap_or(Value::Null);
        out.push(json!({
            "id": id,
            "action": action,
            "scope": scope_view.map(|(kind, id)| json!({"kind": kind, "id": id})),
            "targetRef": target_ref,
            "actor": actor,
            "actorRole": actor_role,
            "outcome": outcome,
            "errorCode": error_code,
            "before": before,
            "after": after,
            "policyVersion": policy_version,
            "createdAt": created_at,
        }));
        if out.len() >= bounded {
            break;
        }
    }
    let _ = now;
    Ok(MemoryPolicyResult { audit: Some(out), ..MemoryPolicyResult::ok() })
}
