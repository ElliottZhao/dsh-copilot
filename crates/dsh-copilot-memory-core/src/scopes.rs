//! Scope vocabulary and authorization derived only from the host-supplied Actor/CallCtx.
use crate::error::{self, error, forbidden};
use crate::safety::contains_secret_like_text;
use dsh_copilot_contracts::core::{Actor, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::MemorySpaceRole;
use rusqlite::Connection;

pub fn scope_kind_str(kind: ScopeKind) -> &'static str {
    match kind {
        ScopeKind::User => "user",
        ScopeKind::Project => "project",
        ScopeKind::Session => "session",
        ScopeKind::Task => "task",
        ScopeKind::Team => "team",
        ScopeKind::Turn => "turn",
        ScopeKind::Workspace => "workspace",
    }
}

pub fn parse_scope_kind(value: &str) -> ScopeKind {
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

pub fn actor_authorizes(actor: &Actor, scope: &ScopeRef) -> bool {
    // The host-admin role is minted only by the authenticated Settings/owner-console adapter; it
    // administers every ledger scope. Model tool actors never carry this role.
    if actor.roles.iter().any(|role| role == "owner-console") {
        return true;
    }
    actor.scopes.iter().any(|candidate| candidate.kind == scope.kind && candidate.id == scope.id)
}

/// Live authorization: non-team scopes use the host-supplied Actor.scopes as before. Team scopes
/// are NEVER granted by Actor.scopes: only the trusted owner-console role or the current persisted
/// MemorySpace membership at the required role is authoritative. Membership is re-read from SQLite
/// on every call, so revocation takes effect immediately, and a host that puts a team scope in
/// Actor.scopes cannot bypass membership/role checks.
pub fn actor_authorizes_with(conn: &Connection, actor: &Actor, scope: &ScopeRef, minimum: MemorySpaceRole) -> bool {
    if actor.roles.iter().any(|role| role == "owner-console") {
        return true;
    }
    if scope.kind == ScopeKind::Team {
        return crate::policy::spaces::has_role(conn, actor, &scope.id, minimum).unwrap_or(false);
    }
    actor.scopes.iter().any(|candidate| candidate.kind == scope.kind && candidate.id == scope.id)
}

pub fn actor_can_read(conn: &Connection, actor: &Actor, scope: &ScopeRef) -> bool {
    actor_authorizes_with(conn, actor, scope, MemorySpaceRole::Reader)
}

pub fn actor_can_write(conn: &Connection, actor: &Actor, scope: &ScopeRef) -> bool {
    actor_authorizes_with(conn, actor, scope, MemorySpaceRole::Writer)
}

pub fn validate_scope(scope: &ScopeRef) -> Result<(), DomainErrorInfo> {
    if scope.id.trim().is_empty() || scope.id.chars().count() > 512 || scope.id.contains('\0') {
        return Err(error::invalid("scope id must be a non-empty bounded string"));
    }
    Ok(())
}

pub fn resolve_ingest_scope(conn: &Connection, scope: Option<&ScopeRef>, actor: &Actor) -> Result<ScopeRef, DomainErrorInfo> {
    if let Some(scope) = scope {
        validate_scope(scope)?;
        if !actor_can_write(conn, actor, scope) {
            return Err(forbidden("requested scope is not authorized"));
        }
        if contains_secret_like_text(&scope.id) {
            return Err(error(DomainErrorCode::MemoryContentBlocked, "the scope identity looks like a credential and is not stored"));
        }
        return Ok(scope.clone());
    }
    if let Some(scope) = actor.scopes.iter().find(|scope| scope.kind == ScopeKind::Task) {
        return Ok(scope.clone());
    }
    if let Some(scope) = actor.scopes.iter().find(|scope| scope.kind == ScopeKind::Session) {
        return Ok(scope.clone());
    }
    Err(error(DomainErrorCode::MemoryScopeUnavailable, "no task or session scope is available for this envelope"))
}

pub fn resolve_mutations_scope(conn: &Connection, scope: &ScopeRef, actor: &Actor) -> Result<ScopeRef, DomainErrorInfo> {
    validate_scope(scope)?;
    if !actor_can_write(conn, actor, scope) {
        return Err(forbidden("requested scope is not authorized"));
    }
    if contains_secret_like_text(&scope.id) {
        return Err(error(DomainErrorCode::MemoryContentBlocked, "the scope identity looks like a credential and is not stored"));
    }
    Ok(scope.clone())
}

/// Request scopes can only narrow Actor.scopes; every explicitly requested scope must be authorized.
pub fn resolve_recall_scopes(conn: &Connection, requested: Option<&[ScopeRef]>, actor: &Actor) -> Result<Vec<(String, String)>, DomainErrorInfo> {
    let mut out: Vec<(String, String)> = Vec::new();
    match requested {
        Some(scopes) => {
            if scopes.is_empty() {
                return Err(error::invalid("scopes must contain at least one authorized scope"));
            }
            for scope in scopes {
                validate_scope(scope)?;
                if !actor_can_read(conn, actor, scope) {
                    return Err(forbidden("requested scope is not authorized"));
                }
                let key = (scope_kind_str(scope.kind).to_string(), scope.id.clone());
                if !out.contains(&key) { out.push(key); }
            }
        }
        None => {
            for scope in &actor.scopes {
                validate_scope(scope)?;
                let key = (scope_kind_str(scope.kind).to_string(), scope.id.clone());
                if !out.contains(&key) { out.push(key); }
            }
            // Live team memberships also contribute visible team scopes to default reads.
            if let Ok(roles) = crate::policy::spaces::active_roles(conn, actor) {
                let mut team_ids: Vec<&String> = roles.keys().collect();
                team_ids.sort();
                for id in team_ids {
                    let key = ("team".to_string(), id.clone());
                    if !out.contains(&key) { out.push(key); }
                }
            }
            if out.is_empty() {
                return Err(forbidden("actor has no authorized scopes"));
            }
        }
    }
    Ok(out)
}
