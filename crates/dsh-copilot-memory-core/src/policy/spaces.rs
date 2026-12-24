//! Team-space ACL: explicit shared scopes, membership (reader/writer/owner), revocation and audit.
//! Membership is re-read from SQLite on every call; nothing is cached on the Actor.
use crate::error::{self, error, forbidden};
use crate::runtime::CallRuntime;
use dsh_copilot_contracts::core::{Actor, CallCtx};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{
    MemoryPolicyResult, MemorySpace, MemorySpaceAccess, MemorySpaceAuditEntry, MemorySpaceCreateInput,
    MemorySpaceMember, MemorySpaceMemberGrantInput, MemorySpaceMemberTarget, MemorySpacePrincipalType,
    MemorySpaceRole, MemorySpaceType,
};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::HashMap;

/// A principal id is a bounded, safe identifier (no whitespace, no path separators, no controls).
fn valid_principal_id(value: &str) -> bool {
    let mut chars = value.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphanumeric() => {}
        _ => return false,
    }
    value.len() <= 128
        && value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '@' | '-'))
}

fn valid_space_id(value: &str) -> bool {
    let mut chars = value.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphanumeric() => {}
        _ => return false,
    }
    value.len() <= 128
        && value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'))
}

fn valid_space_name(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 200 || trimmed.chars().any(|c| c.is_control()) {
        return None;
    }
    Some(trimmed.to_string())
}

fn principal_matches(kind: MemorySpacePrincipalType, principal_id: &str, actor: &Actor) -> bool {
    match kind {
        MemorySpacePrincipalType::User => actor.principal.id == principal_id,
        MemorySpacePrincipalType::Agent => actor.agent_id.as_deref() == Some(principal_id),
        MemorySpacePrincipalType::Role => actor.roles.iter().any(|role| role == principal_id),
    }
}

fn is_owner_console(actor: &Actor) -> bool {
    actor.roles.iter().any(|role| role == "owner-console")
}

fn role_rank(role: MemorySpaceRole) -> u8 {
    match role {
        MemorySpaceRole::Reader => 1,
        MemorySpaceRole::Writer => 2,
        MemorySpaceRole::Owner => 3,
    }
}

struct SpaceRow {
    id: String,
    space_type: String,
    owner_id: String,
    name: String,
    created_at: String,
    updated_at: String,
}

fn parse_space_type(value: &str) -> MemorySpaceType {
    match value {
        "personal" => MemorySpaceType::Personal,
        "project" => MemorySpaceType::Project,
        _ => MemorySpaceType::Team,
    }
}

fn space_type_str(value: MemorySpaceType) -> &'static str {
    match value {
        MemorySpaceType::Personal => "personal",
        MemorySpaceType::Project => "project",
        MemorySpaceType::Team => "team",
    }
}

fn role_from_str(value: &str) -> MemorySpaceRole {
    match value {
        "owner" => MemorySpaceRole::Owner,
        "writer" => MemorySpaceRole::Writer,
        _ => MemorySpaceRole::Reader,
    }
}

fn role_str(value: MemorySpaceRole) -> &'static str {
    match value {
        MemorySpaceRole::Reader => "reader",
        MemorySpaceRole::Writer => "writer",
        MemorySpaceRole::Owner => "owner",
    }
}

fn principal_type_str(value: MemorySpacePrincipalType) -> &'static str {
    match value {
        MemorySpacePrincipalType::User => "user",
        MemorySpacePrincipalType::Agent => "agent",
        MemorySpacePrincipalType::Role => "role",
    }
}

fn principal_type_from_str(value: &str) -> MemorySpacePrincipalType {
    match value {
        "agent" => MemorySpacePrincipalType::Agent,
        "role" => MemorySpacePrincipalType::Role,
        _ => MemorySpacePrincipalType::User,
    }
}

fn space_from_row(row: SpaceRow) -> MemorySpace {
    MemorySpace {
        id: row.id,
        space_type: parse_space_type(&row.space_type),
        owner_id: row.owner_id,
        name: row.name,
        created_at: row.created_at,
        updated_at: row.updated_at,
    }
}

fn read_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerWriteFailed, "memory space read failed")
}

fn write_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerWriteFailed, "memory space write failed")
}

fn load_space(conn: &Connection, space_id: &str) -> Result<Option<SpaceRow>, DomainErrorInfo> {
    conn.query_row(
        "SELECT id, space_type, owner_id, name, created_at, updated_at FROM memory_spaces WHERE id = ?1",
        params![space_id],
        |row| {
            Ok(SpaceRow {
                id: row.get(0)?,
                space_type: row.get(1)?,
                owner_id: row.get(2)?,
                name: row.get(3)?,
                created_at: row.get(4)?,
                updated_at: row.get(5)?,
            })
        },
    )
    .optional()
    .map_err(|err| read_failure(&err))
}

/// All active roles for this actor (spaceId -> highest role). Owner-consoles administer every space.
pub(crate) fn active_roles(conn: &Connection, actor: &Actor) -> Result<HashMap<String, MemorySpaceRole>, DomainErrorInfo> {
    let mut roles: HashMap<String, MemorySpaceRole> = HashMap::new();
    if is_owner_console(actor) {
        let mut statement = conn
            .prepare("SELECT id FROM memory_spaces")
            .map_err(|err| read_failure(&err))?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|err| read_failure(&err))?;
        for row in rows {
            let id = row.map_err(|err| read_failure(&err))?;
            roles.insert(id, MemorySpaceRole::Owner);
        }
        return Ok(roles);
    }
    {
        let mut statement = conn
            .prepare("SELECT id FROM memory_spaces WHERE owner_id = ?1")
            .map_err(|err| read_failure(&err))?;
        let rows = statement
            .query_map(params![actor.principal.id], |row| row.get::<_, String>(0))
            .map_err(|err| read_failure(&err))?;
        for row in rows {
            let id = row.map_err(|err| read_failure(&err))?;
            roles.insert(id, MemorySpaceRole::Owner);
        }
    }
    let mut statement = conn
        .prepare("SELECT space_id, principal_type, principal_id, role FROM memory_space_members WHERE revoked_at IS NULL")
        .map_err(|err| read_failure(&err))?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })
        .map_err(|err| read_failure(&err))?;
    for row in rows {
        let (space_id, principal_type, principal_id, role) = row.map_err(|err| read_failure(&err))?;
        if !principal_matches(principal_type_from_str(&principal_type), &principal_id, actor) {
            continue;
        }
        let candidate = role_from_str(&role);
        let replace = match roles.get(&space_id) {
            Some(existing) => role_rank(candidate) > role_rank(*existing),
            None => true,
        };
        if replace {
            roles.insert(space_id, candidate);
        }
    }
    Ok(roles)
}

/// Public helper for other policy use cases: does this actor hold at least `minimum` in the space?
pub(crate) fn has_role(conn: &Connection, actor: &Actor, space_id: &str, minimum: MemorySpaceRole) -> Result<bool, DomainErrorInfo> {
    let roles = active_roles(conn, actor)?;
    Ok(roles.get(space_id).is_some_and(|role| role_rank(*role) >= role_rank(minimum)))
}

fn require_role(conn: &Connection, actor: &Actor, space_id: &str, minimum: MemorySpaceRole) -> Result<SpaceRow, DomainErrorInfo> {
    if !valid_space_id(space_id) {
        return Err(error(DomainErrorCode::MemoryScopeUnavailable, "memory space is unavailable"));
    }
    let Some(row) = load_space(conn, space_id)? else {
        // Do not leak existence: an unknown space and an unauthorized one are indistinguishable.
        return Err(error(DomainErrorCode::MemoryScopeUnavailable, "memory space is unavailable"));
    };
    if !has_role(conn, actor, space_id, minimum)? {
        return Err(forbidden("requested space is not authorized"));
    }
    Ok(row)
}

fn insert_audit(
    conn: &Connection,
    id: &str,
    space_id: &str,
    actor: &str,
    action: &str,
    detail: &serde_json::Value,
    target: Option<&(MemorySpacePrincipalType, String)>,
    now: &str,
) -> Result<(), DomainErrorInfo> {
    let (target_type, target_id): (Option<String>, Option<String>) = match target {
        Some((kind, id)) => (Some(principal_type_str(*kind).to_string()), Some(id.clone())),
        None => (None, None),
    };
    let detail_json = serde_json::to_string(detail).unwrap_or_else(|_| "{}".to_string());
    conn.execute(
        "INSERT INTO memory_space_audit(id, space_id, actor, action, target_principal_type, target_principal_id, detail_json, created_at, sensitivity, retention_policy) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'normal', 'indefinite')",
        params![id, space_id, actor, action, target_type, target_id, detail_json, now],
    )
    .map_err(|err| write_failure(&err))?;
    Ok(())
}

pub(crate) fn create_space(conn: &mut Connection, input: MemorySpaceCreateInput, ctx: &CallCtx, runtime: CallRuntime) -> Result<MemoryPolicyResult, DomainErrorInfo> {
    let now_dt = runtime.clock_now()?;
    let now = crate::timeutil::format_iso(now_dt);
    let mut ids = runtime.ids();
    let generated_id = ids.next()?;
    let member_id = ids.next()?;
    let audit_id = ids.next()?;
    let name = valid_space_name(&input.name)
        .ok_or_else(|| error::invalid("space name must be a non-empty bounded string"))?;
    let space_type = input.r#type.unwrap_or(MemorySpaceType::Team);
    let actor_id = ctx.actor.principal.id.clone();
    if let Some(owner_id) = input.owner_id.as_deref() {
        if owner_id != actor_id && !is_owner_console(&ctx.actor) {
            return Err(forbidden("only the owner can create or share a space"));
        }
        if !valid_principal_id(owner_id) {
            return Err(error::invalid("space ownerId must be a bounded safe identifier"));
        }
    }
    let owner_id = input.owner_id.unwrap_or_else(|| actor_id.clone());
    let space_id = input.id.unwrap_or(generated_id);
    if !valid_space_id(&space_id) {
        return Err(error::invalid("space id must be a bounded safe identifier"));
    }
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory space write failed"))?;
    let exists: Option<String> = tx
        .query_row("SELECT id FROM memory_spaces WHERE id = ?1", params![space_id], |row| row.get(0))
        .optional()
        .map_err(|err| read_failure(&err))?;
    if exists.is_some() {
        return Err(error(DomainErrorCode::MemoryScopeConflict, "memory space already exists"));
    }
    tx.execute(
        "INSERT INTO memory_spaces(id, space_type, owner_id, name, created_at, updated_at, sensitivity, retention_policy) VALUES (?1, ?2, ?3, ?4, ?5, ?5, 'normal', 'state')",
        params![space_id, space_type_str(space_type), owner_id, name, now],
    )
    .map_err(|err| write_failure(&err))?;
    tx.execute(
        "INSERT INTO memory_space_members(id, space_id, principal_type, principal_id, role, created_at, revoked_at, granted_by, updated_at, sensitivity, retention_policy) VALUES (?1, ?2, 'user', ?3, 'owner', ?4, NULL, ?3, ?4, 'normal', 'state')",
        params![member_id, space_id, owner_id, now],
    )
    .map_err(|err| write_failure(&err))?;
    let detail = serde_json::json!({"type": space_type_str(space_type), "name": name});
    insert_audit(&tx, &audit_id, &space_id, &actor_id, "space_created", &detail, None, &now)?;
    tx.commit()
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory space write failed"))?;
    let space = load_space(conn, &space_id)?.map(space_from_row);
    Ok(MemoryPolicyResult { space, ..MemoryPolicyResult::ok() })
}

pub(crate) fn get_space(conn: &mut Connection, space_id: &str, ctx: &CallCtx) -> Result<MemoryPolicyResult, DomainErrorInfo> {
    if !valid_space_id(space_id) {
        return Ok(MemoryPolicyResult { ok: true, ..MemoryPolicyResult::default() });
    }
    let roles = active_roles(conn, &ctx.actor)?;
    if !roles.contains_key(space_id) {
        return Ok(MemoryPolicyResult { ok: true, ..MemoryPolicyResult::default() });
    }
    let space = load_space(conn, space_id)?.map(space_from_row);
    Ok(MemoryPolicyResult { space, ..MemoryPolicyResult::ok() })
}

pub(crate) fn list_spaces(conn: &mut Connection, ctx: &CallCtx) -> Result<MemoryPolicyResult, DomainErrorInfo> {
    let roles = active_roles(conn, &ctx.actor)?;
    let mut statement = conn
        .prepare("SELECT id, space_type, owner_id, name, created_at, updated_at FROM memory_spaces ORDER BY created_at ASC, id ASC")
        .map_err(|err| read_failure(&err))?;
    let rows = statement
        .query_map([], |row| {
            Ok(SpaceRow {
                id: row.get(0)?,
                space_type: row.get(1)?,
                owner_id: row.get(2)?,
                name: row.get(3)?,
                created_at: row.get(4)?,
                updated_at: row.get(5)?,
            })
        })
        .map_err(|err| read_failure(&err))?;
    let mut spaces = Vec::new();
    for row in rows {
        let row = row.map_err(|err| read_failure(&err))?;
        if roles.contains_key(&row.id) {
            spaces.push(space_from_row(row));
        }
    }
    Ok(MemoryPolicyResult { spaces: Some(spaces), ..MemoryPolicyResult::ok() })
}

fn member_from_row(space_id: String, principal_type: String, principal_id: String, role: String, created_at: String, revoked_at: Option<String>) -> MemorySpaceMember {
    MemorySpaceMember {
        space_id,
        principal_type: principal_type_from_str(&principal_type),
        principal_id,
        role: role_from_str(&role),
        created_at,
        revoked_at,
    }
}

pub(crate) fn grant_member(
    conn: &mut Connection,
    space_id: &str,
    input: MemorySpaceMemberGrantInput,
    ctx: &CallCtx,
    runtime: CallRuntime,
) -> Result<MemoryPolicyResult, DomainErrorInfo> {
    let now_dt = runtime.clock_now()?;
    let now = crate::timeutil::format_iso(now_dt);
    let mut ids = runtime.ids();
    let member_id = ids.next()?;
    let audit_id = ids.next()?;
    let space = require_role(conn, &ctx.actor, space_id, MemorySpaceRole::Owner)?;
    let _ = &space;
    if !valid_principal_id(&input.principal_id) {
        return Err(error::invalid("principalId must be a bounded safe identifier"));
    }
    let actor_id = ctx.actor.principal.id.clone();
    let target = (input.principal_type, input.principal_id.clone());
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory space write failed"))?;
    let existing: Option<String> = tx
        .query_row(
            "SELECT id FROM memory_space_members WHERE space_id = ?1 AND principal_type = ?2 AND principal_id = ?3",
            params![space_id, principal_type_str(input.principal_type), input.principal_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|err| read_failure(&err))?;
    match existing {
        Some(existing_id) => {
            tx.execute(
                "UPDATE memory_space_members SET role = ?1, revoked_at = NULL, created_at = ?2, granted_by = ?3, updated_at = ?2 WHERE id = ?4",
                params![role_str(input.role), now, actor_id, existing_id],
            )
            .map_err(|err| write_failure(&err))?;
        }
        None => {
            tx.execute(
                "INSERT INTO memory_space_members(id, space_id, principal_type, principal_id, role, created_at, revoked_at, granted_by, updated_at, sensitivity, retention_policy) VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, ?6, 'normal', 'state')",
                params![member_id, space_id, principal_type_str(input.principal_type), input.principal_id, role_str(input.role), now, actor_id],
            )
            .map_err(|err| write_failure(&err))?;
        }
    }
    insert_audit(&tx, &audit_id, space_id, &actor_id, "member_granted", &serde_json::json!({"role": role_str(input.role)}), Some(&target), &now)?;
    tx.commit()
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory space write failed"))?;
    let member = conn
        .query_row(
            "SELECT space_id, principal_type, principal_id, role, created_at, revoked_at FROM memory_space_members WHERE space_id = ?1 AND principal_type = ?2 AND principal_id = ?3",
            params![space_id, principal_type_str(input.principal_type), input.principal_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, Option<String>>(5)?,
                ))
            },
        )
        .optional()
        .map_err(|err| read_failure(&err))?
        .map(|(space_id, principal_type, principal_id, role, created_at, revoked_at)| {
            member_from_row(space_id, principal_type, principal_id, role, created_at, revoked_at)
        });
    Ok(MemoryPolicyResult { member, ..MemoryPolicyResult::ok() })
}

pub(crate) fn revoke_member(
    conn: &mut Connection,
    space_id: &str,
    target: MemorySpaceMemberTarget,
    ctx: &CallCtx,
    runtime: CallRuntime,
) -> Result<MemoryPolicyResult, DomainErrorInfo> {
    let now_dt = runtime.clock_now()?;
    let now = crate::timeutil::format_iso(now_dt);
    let mut ids = runtime.ids();
    let audit_id = ids.next()?;
    let space = require_role(conn, &ctx.actor, space_id, MemorySpaceRole::Owner)?;
    if !valid_principal_id(&target.principal_id) {
        return Err(error::invalid("principalId must be a bounded safe identifier"));
    }
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory space write failed"))?;
    let existing: Option<(String, Option<String>)> = tx
        .query_row(
            "SELECT id, revoked_at FROM memory_space_members WHERE space_id = ?1 AND principal_type = ?2 AND principal_id = ?3",
            params![space_id, principal_type_str(target.principal_type), target.principal_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|err| read_failure(&err))?;
    let Some((existing_id, revoked_at)) = existing else {
        return Err(error(DomainErrorCode::MemoryNotFound, "active space member not found"));
    };
    if revoked_at.is_some() {
        return Err(error(DomainErrorCode::MemoryNotFound, "active space member not found"));
    }
    if target.principal_type == MemorySpacePrincipalType::User && target.principal_id == space.owner_id {
        return Err(error(DomainErrorCode::MemoryScopeConflict, "the space owner cannot be revoked; transfer ownership explicitly"));
    }
    let actor_id = ctx.actor.principal.id.clone();
    tx.execute(
        "UPDATE memory_space_members SET revoked_at = ?1, updated_at = ?1 WHERE id = ?2",
        params![now, existing_id],
    )
    .map_err(|err| write_failure(&err))?;
    let audit_target = (target.principal_type, target.principal_id.clone());
    insert_audit(&tx, &audit_id, space_id, &actor_id, "member_revoked", &serde_json::json!({}), Some(&audit_target), &now)?;
    tx.commit()
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory space write failed"))?;
    let member = conn
        .query_row(
            "SELECT space_id, principal_type, principal_id, role, created_at, revoked_at FROM memory_space_members WHERE id = ?1",
            params![existing_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, Option<String>>(5)?,
                ))
            },
        )
        .optional()
        .map_err(|err| read_failure(&err))?
        .map(|(space_id, principal_type, principal_id, role, created_at, revoked_at)| {
            member_from_row(space_id, principal_type, principal_id, role, created_at, revoked_at)
        });
    Ok(MemoryPolicyResult { member, ..MemoryPolicyResult::ok() })
}

pub(crate) fn list_members(conn: &mut Connection, space_id: &str, ctx: &CallCtx) -> Result<MemoryPolicyResult, DomainErrorInfo> {
    if !valid_space_id(space_id) || !has_role(conn, &ctx.actor, space_id, MemorySpaceRole::Reader)? {
        return Err(error(DomainErrorCode::MemoryScopeUnavailable, "memory space is unavailable"));
    }
    let mut statement = conn
        .prepare("SELECT space_id, principal_type, principal_id, role, created_at, revoked_at FROM memory_space_members WHERE space_id = ?1 ORDER BY created_at ASC, id ASC")
        .map_err(|err| read_failure(&err))?;
    let rows = statement
        .query_map(params![space_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<String>>(5)?,
            ))
        })
        .map_err(|err| read_failure(&err))?;
    let mut members = Vec::new();
    for row in rows {
        let (space_id, principal_type, principal_id, role, created_at, revoked_at) = row.map_err(|err| read_failure(&err))?;
        members.push(member_from_row(space_id, principal_type, principal_id, role, created_at, revoked_at));
    }
    Ok(MemoryPolicyResult { members: Some(members), ..MemoryPolicyResult::ok() })
}

pub(crate) fn list_audit(conn: &mut Connection, space_id: &str, ctx: &CallCtx) -> Result<MemoryPolicyResult, DomainErrorInfo> {
    if !valid_space_id(space_id) || !has_role(conn, &ctx.actor, space_id, MemorySpaceRole::Reader)? {
        return Err(error(DomainErrorCode::MemoryScopeUnavailable, "memory space is unavailable"));
    }
    let mut statement = conn
        .prepare("SELECT id, space_id, actor, action, target_principal_type, target_principal_id, detail_json, created_at FROM memory_space_audit WHERE space_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT 500")
        .map_err(|err| read_failure(&err))?;
    let rows = statement
        .query_map(params![space_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, String>(7)?,
            ))
        })
        .map_err(|err| read_failure(&err))?;
    let mut entries: Vec<MemorySpaceAuditEntry> = Vec::new();
    for row in rows {
        let (id, space_id, actor, action, target_principal_type, target_principal_id, detail_json, created_at) =
            row.map_err(|err| read_failure(&err))?;
        let detail: serde_json::Value = serde_json::from_str(&detail_json).unwrap_or(serde_json::json!({}));
        entries.push(MemorySpaceAuditEntry {
            id,
            space_id,
            actor,
            action,
            target_principal_type,
            target_principal_id,
            detail,
            created_at,
        });
    }
    let audit = entries
        .into_iter()
        .map(|entry| serde_json::to_value(entry).unwrap_or(serde_json::Value::Null))
        .collect();
    Ok(MemoryPolicyResult { audit: Some(audit), ..MemoryPolicyResult::ok() })
}

pub(crate) fn access(conn: &mut Connection, space_id: &str, ctx: &CallCtx) -> Result<MemoryPolicyResult, DomainErrorInfo> {
    if !valid_space_id(space_id) {
        return Err(error(DomainErrorCode::MemoryScopeUnavailable, "memory space is unavailable"));
    }
    let roles = active_roles(conn, &ctx.actor)?;
    let Some(role) = roles.get(space_id).copied() else {
        return Err(error(DomainErrorCode::MemoryScopeUnavailable, "memory space is unavailable"));
    };
    let space = load_space(conn, space_id)?
        .ok_or_else(|| error(DomainErrorCode::MemoryScopeUnavailable, "memory space is unavailable"))?;
    let access = MemorySpaceAccess { space: space_from_row(space), role };
    Ok(MemoryPolicyResult { access: Some(access), ..MemoryPolicyResult::ok() })
}
