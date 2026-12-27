//! Durable media access grants (Spec #55 / #56).
//!
//! Current-turn `MediaInputGrant` inputs are only *provenance*: which source the live host
//! presented on this turn. `media_open` turns verified provenance into a durable, revocable,
//! expiring grant bound to the host-resolved principal + session lineage, the registered source,
//! the asset (media id + content hash) and a closed operation set. Every other model-facing read
//! or mutation validates a live grant at this data layer; a media id is never a capability.
//!
//! `MediaJobCapability` is the attenuated, job-scoped child of an interactive grant used by
//! background work (reconnaissance). It can never exceed its parent's operations or expiry.

use std::sync::atomic::{AtomicI64, Ordering};

use chrono::{DateTime, Utc};
use dsh_copilot_contracts::core::{CallPurpose, CallCtx, PrincipalKind, ScopeKind};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::media::{
    MediaAccessAdminAction, MediaAccessAdminRequest, MediaAccessAdminResult, MediaAccessGrantSummary,
    MediaCallCtx, MediaGrantOp, MediaGrantScope, MediaLineageOrigin,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

use super::{MediaCore, MediaError, MediaResult};

pub const DEFAULT_GRANT_TTL_MS: i64 = 24 * 60 * 60 * 1000;
pub const MAX_GRANT_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const MAX_GRANT_LIST: usize = 500;

/// Injectable wall clock for grant issuance/expiry. Production uses the system clock; tests use a
/// deterministic clock so expiry does not depend on sleeping.
pub trait MediaClock: Send + Sync {
    fn now_ms(&self) -> i64;
}

#[derive(Debug, Default)]
pub struct SystemMediaClock;

impl MediaClock for SystemMediaClock {
    fn now_ms(&self) -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.as_millis().min(i64::MAX as u128) as i64)
            .unwrap_or(0)
    }
}

/// A clock whose value can be advanced or set by a test.
#[derive(Debug, Default)]
pub struct ManualMediaClock {
    now_ms: AtomicI64,
}

impl ManualMediaClock {
    pub fn new(now_ms: i64) -> Self { Self { now_ms: AtomicI64::new(now_ms) } }
    pub fn set(&self, now_ms: i64) { self.now_ms.store(now_ms, Ordering::SeqCst); }
    pub fn advance(&self, delta_ms: i64) { self.now_ms.fetch_add(delta_ms, Ordering::SeqCst); }
}

impl MediaClock for ManualMediaClock {
    fn now_ms(&self) -> i64 { self.now_ms.load(Ordering::SeqCst) }
}

/// Owner binding copied from a live interactive grant into an attenuated job capability.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaJobOwner {
    pub principal_id: String,
    pub session_id: String,
    pub instance_id: String,
    pub origin: MediaLineageOrigin,
    pub parent_session_id: Option<String>,
}

/// Job-scoped attenuated capability: only the listed operations, bound to this job id, this owner
/// lineage and one media id, and never outliving the parent grant.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaJobCapability {
    pub grant_id: String,
    pub job_id: String,
    pub media_id: String,
    pub owner: MediaJobOwner,
    pub operations: Vec<MediaGrantOp>,
    pub expires_at_ms: i64,
}

#[derive(Debug, Clone)]
pub(super) struct GrantOwner {
    pub principal_id: String,
    pub principal_kind: String,
    pub session_id: String,
    pub instance_id: String,
    pub origin: MediaLineageOrigin,
    pub parent_session_id: Option<String>,
}

struct GrantRow {
    grant_id: String,
    scope: MediaGrantScope,
    principal_id: String,
    session_id: String,
    instance_id: String,
    origin: MediaLineageOrigin,
    media_id: String,
    source_id: String,
    content_hash: String,
    ops: Vec<MediaGrantOp>,
    issued_at_ms: i64,
    renewed_at_ms: i64,
    expires_at_ms: i64,
    revoked_at_ms: Option<i64>,
    job_id: Option<String>,
}

pub(super) fn unauthorized() -> MediaError {
    MediaError::new(DomainErrorCode::MediaSourceUnauthorized, "media access is not authorized for this caller and media")
}

fn bounded(value: &str, max: usize) -> bool {
    !value.trim().is_empty() && value.len() <= max
}

fn origin_str(origin: MediaLineageOrigin) -> &'static str {
    match origin { MediaLineageOrigin::Fresh => "fresh", MediaLineageOrigin::Fork => "fork", MediaLineageOrigin::Resume => "resume", MediaLineageOrigin::Subagent => "subagent" }
}

fn parse_origin(value: &str) -> MediaResult<MediaLineageOrigin> {
    match value {
        "fresh" => Ok(MediaLineageOrigin::Fresh),
        "fork" => Ok(MediaLineageOrigin::Fork),
        "resume" => Ok(MediaLineageOrigin::Resume),
        "subagent" => Ok(MediaLineageOrigin::Subagent),
        _ => Err(MediaError::storage()),
    }
}

fn scope_str(scope: MediaGrantScope) -> &'static str {
    match scope { MediaGrantScope::Interactive => "interactive", MediaGrantScope::Job => "job" }
}

fn parse_scope(value: &str) -> MediaResult<MediaGrantScope> {
    match value {
        "interactive" => Ok(MediaGrantScope::Interactive),
        "job" => Ok(MediaGrantScope::Job),
        _ => Err(MediaError::storage()),
    }
}

fn iso(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms).unwrap_or_else(Utc::now).to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn encode_ops(ops: &[MediaGrantOp]) -> MediaResult<String> {
    serde_json::to_string(ops).map_err(|_| MediaError::new(DomainErrorCode::MediaInternalError, "media grant operations could not be encoded"))
}

fn decode_ops(value: &str) -> MediaResult<Vec<MediaGrantOp>> {
    serde_json::from_str(value).map_err(|_| MediaError::storage())
}

fn all_interactive_ops() -> Vec<MediaGrantOp> {
    vec![MediaGrantOp::Overview, MediaGrantOp::Read, MediaGrantOp::Search, MediaGrantOp::Inspect]
}

fn dedup_ops(ops: &[MediaGrantOp]) -> Vec<MediaGrantOp> {
    let mut result = Vec::new();
    for op in [MediaGrantOp::Overview, MediaGrantOp::Read, MediaGrantOp::Search, MediaGrantOp::Inspect] {
        if ops.contains(&op) { result.push(op); }
    }
    result
}

/// Resolve the host-resolved caller binding. `MediaCallCtx.lineage` is the preferred, explicit
/// host-resolved live-session lineage; callers that do not carry it fall back to the actor's
/// `session` scope (the pre-lineage host contract) so a session-scoped identity is still required.
/// The lineage session must agree with the actor's session scope when both are present.
pub(super) fn resolve_owner(ctx: &MediaCallCtx) -> MediaResult<GrantOwner> {
    let principal_id = ctx.call.actor.principal.id.trim().to_string();
    if !bounded(&principal_id, 128) { return Err(unauthorized()); }
    let principal_kind = serde_json::to_value(ctx.call.actor.principal.kind).ok().and_then(|value| value.as_str().map(str::to_string)).unwrap_or_else(|| "agent".into());
    let actor_session = ctx.call.actor.scopes.iter().find(|scope| scope.kind == ScopeKind::Session).map(|scope| scope.id.clone());
    match &ctx.lineage {
        Some(lineage) => {
            if !bounded(&lineage.session_id, 128) || !bounded(&lineage.instance_id, 128) { return Err(unauthorized()); }
            if let Some(session) = &actor_session { if session != &lineage.session_id { return Err(unauthorized()); } }
            if let Some(parent) = &lineage.parent_session_id { if parent.len() > 128 { return Err(unauthorized()); } }
            Ok(GrantOwner {
                principal_id,
                principal_kind,
                session_id: lineage.session_id.clone(),
                instance_id: lineage.instance_id.clone(),
                origin: lineage.origin,
                parent_session_id: lineage.parent_session_id.clone(),
            })
        }
        None => {
            let session_id = actor_session.ok_or_else(unauthorized)?;
            if !bounded(&session_id, 128) { return Err(unauthorized()); }
            Ok(GrantOwner {
                principal_id,
                principal_kind,
                instance_id: session_id.clone(),
                session_id,
                origin: MediaLineageOrigin::Fresh,
                parent_session_id: None,
            })
        }
    }
}

fn owner_matches(row: &GrantRow, owner: &GrantOwner) -> bool {
    row.principal_id == owner.principal_id
        && row.session_id == owner.session_id
        && row.instance_id == owner.instance_id
        && row.origin == owner.origin
}

impl MediaCore {
    pub(super) fn grant_now_ms(&self) -> i64 {
        self.config.clock.as_ref().map(|clock| clock.now_ms()).unwrap_or_else(|| SystemMediaClock.now_ms())
    }

    pub(super) fn grant_ttl_ms(&self) -> i64 {
        self.config.grant_ttl_ms.clamp(1, MAX_GRANT_TTL_MS)
    }

    fn grant_row(&self, conn: &Connection, grant_id: &str) -> MediaResult<Option<GrantRow>> {
        conn.query_row(
            "SELECT grant_id, scope, principal_id, session_id, instance_id, lineage_origin, media_id, source_id, content_hash, ops_json, issued_at_ms, renewed_at_ms, expires_at_ms, revoked_at_ms, job_id FROM media_access_grants WHERE grant_id=?1",
            [grant_id],
            |row| Ok((
                row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?,
                row.get::<_, String>(4)?, row.get::<_, String>(5)?, row.get::<_, String>(6)?, row.get::<_, String>(7)?,
                row.get::<_, String>(8)?, row.get::<_, String>(9)?, row.get::<_, i64>(10)?, row.get::<_, i64>(11)?,
                row.get::<_, i64>(12)?, row.get::<_, Option<i64>>(13)?, row.get::<_, Option<String>>(14)?,
            )),
        ).optional().map_err(|_| MediaError::storage())?.map(|row| -> MediaResult<GrantRow> {
            Ok(GrantRow {
                grant_id: row.0, scope: parse_scope(&row.1)?, principal_id: row.2, session_id: row.3, instance_id: row.4,
                origin: parse_origin(&row.5)?, media_id: row.6, source_id: row.7, content_hash: row.8, ops: decode_ops(&row.9)?,
                issued_at_ms: row.10, renewed_at_ms: row.11, expires_at_ms: row.12, revoked_at_ms: row.13, job_id: row.14,
            })
        }).transpose()
    }

    /// Find the live interactive grant (if any) for this owner + media + operation. The grant's
    /// asset/content mapping must still agree with the stored asset (no source/hash impersonation).
    fn live_interactive_grant(&self, conn: &Connection, owner: &GrantOwner, media_id: &str, operation: MediaGrantOp) -> MediaResult<Option<String>> {
        let now = self.grant_now_ms();
        let candidates: Vec<(String, String, i64)> = {
            let mut stmt = conn.prepare(
                "SELECT g.grant_id, g.ops_json, g.expires_at_ms FROM media_access_grants g \
                 JOIN media_assets a ON a.media_id = g.media_id \
                 JOIN media_sources s ON s.source_id = g.source_id AND s.media_id = g.media_id \
                 WHERE g.scope='interactive' AND g.media_id=?1 AND g.principal_id=?2 \
                 AND g.session_id=?3 AND g.instance_id=?4 AND g.lineage_origin=?5 \
                 AND COALESCE(g.parent_session_id,'') = ?6 \
                 AND g.revoked_at_ms IS NULL AND g.expires_at_ms > ?7 \
                 AND g.content_hash = a.content_hash \
                 ORDER BY g.expires_at_ms DESC, g.grant_id ASC",
            ).map_err(|_| MediaError::storage())?;
            let rows = stmt.query_map(params![
                media_id, owner.principal_id, owner.session_id, owner.instance_id,
                origin_str(owner.origin), owner.parent_session_id.clone().unwrap_or_default(), now,
            ], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?))).map_err(|_| MediaError::storage())?;
            rows.filter_map(std::result::Result::ok).collect()
        };
        for (grant_id, ops_json, _expires) in candidates {
            if decode_ops(&ops_json)?.contains(&operation) { return Ok(Some(grant_id)); }
        }
        Ok(None)
    }

    /// Data-layer enforcement for every model-facing media read/mutation other than open.
    pub(super) fn authorize_media_operation(&self, ctx: &MediaCallCtx, media_id: &str, operation: MediaGrantOp) -> MediaResult<()> {
        let owner = resolve_owner(ctx)?;
        let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
        if self.live_interactive_grant(&conn, &owner, media_id, operation)?.is_some() { Ok(()) } else { Err(unauthorized()) }
    }

    /// Read or mutate under a job-scoped attenuated capability (internal seam for background work
    /// such as default reconnaissance; not exposed as a model tool).
    pub fn authorize_job_operation(&self, capability: &MediaJobCapability, media_id: &str, operation: MediaGrantOp) -> MediaResult<()> {
        if capability.media_id != media_id { return Err(unauthorized()); }
        self.authorize_job_capability(capability, operation)
    }

    /// Issue or renew the interactive grant for `owner` after verified provenance opened a source.
    /// Renewal keeps the same grant id when an unrevoked grant already exists for the same
    /// owner/media/source binding; expired or revoked grants are never revived.
    pub(super) fn upsert_interactive_grant(&self, conn: &Connection, owner: &GrantOwner, media_id: &str, source_id: &str, content_hash: &str) -> MediaResult<String> {
        let now = self.grant_now_ms();
        let expires = now.saturating_add(self.grant_ttl_ms());
        let ops_json = encode_ops(&all_interactive_ops())?;
        let existing: Option<String> = conn.query_row(
            "SELECT grant_id FROM media_access_grants WHERE scope='interactive' AND revoked_at_ms IS NULL \
             AND principal_id=?1 AND session_id=?2 AND instance_id=?3 AND lineage_origin=?4 \
             AND COALESCE(parent_session_id,'')=?5 AND media_id=?6 AND source_id=?7 ORDER BY issued_at_ms DESC LIMIT 1",
            params![owner.principal_id, owner.session_id, owner.instance_id, origin_str(owner.origin), owner.parent_session_id.clone().unwrap_or_default(), media_id, source_id],
            |row| row.get(0),
        ).optional().map_err(|_| MediaError::storage())?;
        if let Some(grant_id) = existing {
            conn.execute(
                "UPDATE media_access_grants SET renewed_at_ms=?1, expires_at_ms=?2, ops_json=?3, content_hash=?4 WHERE grant_id=?5",
                params![now, expires, ops_json, content_hash, grant_id],
            ).map_err(|_| MediaError::write_failed())?;
            return Ok(grant_id);
        }
        let grant_id = self.next_id("grt");
        conn.execute(
            "INSERT INTO media_access_grants(grant_id, scope, principal_id, principal_kind, session_id, instance_id, lineage_origin, parent_session_id, media_id, source_id, content_hash, ops_json, issued_at_ms, renewed_at_ms, expires_at_ms) \
             VALUES (?1,'interactive',?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?12,?13)",
            params![grant_id, owner.principal_id, owner.principal_kind, owner.session_id, owner.instance_id, origin_str(owner.origin), owner.parent_session_id, media_id, source_id, content_hash, ops_json, now, expires],
        ).map_err(|_| MediaError::write_failed())?;
        Ok(grant_id)
    }

    fn is_admin_call(ctx: &CallCtx) -> bool {
        matches!(ctx.purpose, CallPurpose::Admin | CallPurpose::Maintenance | CallPurpose::System)
            && (ctx.actor.roles.iter().any(|role| role == "media-admin")
                || matches!(ctx.actor.principal.kind, PrincipalKind::Host | PrincipalKind::OwnerConsole))
    }

    pub(super) fn require_admin(ctx: &CallCtx) -> MediaResult<()> {
        if Self::is_admin_call(ctx) { Ok(()) } else { Err(MediaError::new(DomainErrorCode::MediaSourceUnauthorized, "media grant administration requires the host-only media-admin role")) }
    }

    fn grant_summary(&self, conn: &Connection, grant_id: &str) -> MediaResult<Option<MediaAccessGrantSummary>> {
        let Some(row) = self.grant_row(conn, grant_id)? else { return Ok(None); };
        Ok(Some(MediaAccessGrantSummary {
            grant_id: row.grant_id,
            scope: row.scope,
            principal_id: row.principal_id,
            session_id: row.session_id,
            instance_id: row.instance_id,
            lineage_origin: row.origin,
            media_id: row.media_id,
            source_id: row.source_id,
            content_hash: row.content_hash,
            ops: row.ops,
            issued_at: iso(row.issued_at_ms),
            renewed_at: iso(row.renewed_at_ms),
            expires_at: iso(row.expires_at_ms),
            revoked_at: row.revoked_at_ms.map(iso),
            job_id: row.job_id,
        }))
    }

    /// Host-only `MediaAdministration.access`: explicit opt-in re-grant for a new session lineage,
    /// revocation, and path-free listing. The target lineage/principal is host-supplied; model
    /// arguments never reach this entry point.
    pub fn access_admin(&self, input: &MediaAccessAdminRequest, ctx: &CallCtx) -> MediaResult<MediaAccessAdminResult> {
        Self::require_admin(ctx)?;
        let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
        let now = self.grant_now_ms();
        match input.action {
            MediaAccessAdminAction::List => {
                let media = input.media_id.as_deref();
                let grant = input.grant_id.as_deref();
                let principal = input.principal_id.as_deref();
                let session = input.session_id.as_deref();
                let mut stmt = conn.prepare(
                    "SELECT grant_id FROM media_access_grants WHERE (?1 IS NULL OR media_id=?1) AND (?2 IS NULL OR grant_id=?2) AND (?3 IS NULL OR principal_id=?3) AND (?4 IS NULL OR session_id=?4) ORDER BY issued_at_ms DESC, grant_id ASC LIMIT ?5",
                ).map_err(|_| MediaError::storage())?;
                let ids: Vec<String> = stmt.query_map(params![media, grant, principal, session, MAX_GRANT_LIST as i64], |row| row.get(0)).map_err(|_| MediaError::storage())?.filter_map(std::result::Result::ok).collect();
                let mut grants = Vec::new();
                for id in ids { if let Some(summary) = self.grant_summary(&conn, &id)? { grants.push(summary); } }
                Ok(MediaAccessAdminResult { ok: true, grants: Some(grants), grant: None, revoked: None })
            }
            MediaAccessAdminAction::Grant => {
                let media_id = input.media_id.as_deref().ok_or_else(|| MediaError::invalid("mediaId is required to grant media access"))?;
                let principal_id = input.principal_id.as_deref().ok_or_else(|| MediaError::invalid("principalId is required to grant media access"))?;
                let session_id = input.session_id.as_deref().ok_or_else(|| MediaError::invalid("sessionId is required to grant media access"))?;
                let instance_id = input.instance_id.as_deref().ok_or_else(|| MediaError::invalid("instanceId is required to grant media access"))?;
                if !bounded(principal_id, 128) || !bounded(media_id, 128) { return Err(MediaError::invalid("grant mediaId/principalId must be bounded non-empty ids")); }
                if !bounded(session_id, 128) || !bounded(instance_id, 128) { return Err(MediaError::invalid("grant sessionId/instanceId must be bounded non-empty ids")); }
                if let Some(parent) = input.parent_session_id.as_deref() { if parent.len() > 128 { return Err(MediaError::invalid("grant parentSessionId is too long")); } }
                let asset = self.get_asset(&conn, media_id)?;
                let ops = match &input.ops { Some(ops) => { if ops.is_empty() { return Err(MediaError::invalid("grant ops must not be empty")); } dedup_ops(ops) }, None => all_interactive_ops() };
                if ops.is_empty() { return Err(MediaError::invalid("grant ops must not be empty")); }
                let ttl = input.ttl_ms.map(|value| value.min(MAX_GRANT_TTL_MS as u64) as i64).unwrap_or_else(|| self.grant_ttl_ms());
                if ttl <= 0 { return Err(MediaError::invalid("grant ttlMs must be positive")); }
                let source_id: String = if let Some(source_id) = input.source_id.as_deref() {
                    conn.query_row("SELECT source_id FROM media_sources WHERE source_id=?1 AND media_id=?2", params![source_id, media_id], |row| row.get(0)).optional().map_err(|_| MediaError::storage())?
                        .ok_or_else(MediaError::not_found)?
                } else {
                    conn.query_row("SELECT source_id FROM media_sources WHERE media_id=?1 AND availability='available' ORDER BY last_seen_at DESC, source_id DESC LIMIT 1", [media_id], |row| row.get(0)).optional().map_err(|_| MediaError::storage())?
                        .ok_or_else(MediaError::not_found)?
                };
                let origin = input.origin.unwrap_or(MediaLineageOrigin::Fresh);
                let owner = GrantOwner {
                    principal_id: principal_id.to_string(),
                    principal_kind: ctx.actor.principal.kind.to_string_lossy_kind(),
                    session_id: session_id.to_string(),
                    instance_id: instance_id.to_string(),
                    origin,
                    parent_session_id: input.parent_session_id.clone(),
                };
                let expires = now.saturating_add(ttl);
                let ops_json = encode_ops(&ops)?;
                let existing: Option<String> = conn.query_row(
                    "SELECT grant_id FROM media_access_grants WHERE scope='interactive' AND revoked_at_ms IS NULL AND principal_id=?1 AND session_id=?2 AND instance_id=?3 AND lineage_origin=?4 AND COALESCE(parent_session_id,'')=?5 AND media_id=?6 AND source_id=?7",
                    params![owner.principal_id, owner.session_id, owner.instance_id, origin_str(owner.origin), owner.parent_session_id.clone().unwrap_or_default(), media_id, source_id], |row| row.get(0),
                ).optional().map_err(|_| MediaError::storage())?;
                let grant_id = if let Some(grant_id) = existing {
                    conn.execute("UPDATE media_access_grants SET renewed_at_ms=?1, expires_at_ms=?2, ops_json=?3, content_hash=?4 WHERE grant_id=?5", params![now, expires, ops_json, asset.content_hash, grant_id]).map_err(|_| MediaError::write_failed())?;
                    grant_id
                } else {
                    let grant_id = self.next_id("grt");
                    conn.execute(
                        "INSERT INTO media_access_grants(grant_id, scope, principal_id, principal_kind, session_id, instance_id, lineage_origin, parent_session_id, media_id, source_id, content_hash, ops_json, issued_at_ms, renewed_at_ms, expires_at_ms) \
                         VALUES (?1,'interactive',?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?12,?13)",
                        params![grant_id, owner.principal_id, owner.principal_kind, owner.session_id, owner.instance_id, origin_str(owner.origin), owner.parent_session_id, media_id, source_id, asset.content_hash, ops_json, now, expires],
                    ).map_err(|_| MediaError::write_failed())?;
                    grant_id
                };
                Ok(MediaAccessAdminResult { ok: true, grants: None, grant: self.grant_summary(&conn, &grant_id)?, revoked: None })
            }
            MediaAccessAdminAction::Revoke => {
                let count = if let Some(grant_id) = input.grant_id.as_deref() {
                    if !bounded(grant_id, 128) { return Err(MediaError::invalid("grantId must be a bounded non-empty id")); }
                    conn.execute("UPDATE media_access_grants SET revoked_at_ms=?1 WHERE revoked_at_ms IS NULL AND (grant_id=?2 OR parent_grant_id=?2)", params![now, grant_id]).map_err(|_| MediaError::write_failed())? as u32
                } else if let Some(media_id) = input.media_id.as_deref() {
                    if !bounded(media_id, 128) { return Err(MediaError::invalid("mediaId must be a bounded non-empty id")); }
                    let principal = input.principal_id.as_deref();
                    let session = input.session_id.as_deref();
                    let instance = input.instance_id.as_deref();
                    conn.execute(
                        "UPDATE media_access_grants SET revoked_at_ms=?1 WHERE revoked_at_ms IS NULL AND media_id=?2 AND (?3 IS NULL OR principal_id=?3) AND (?4 IS NULL OR session_id=?4) AND (?5 IS NULL OR instance_id=?5)",
                        params![now, media_id, principal, session, instance],
                    ).map_err(|_| MediaError::write_failed())? as u32
                } else {
                    return Err(MediaError::invalid("revoke requires grantId or mediaId"));
                };
                Ok(MediaAccessAdminResult { ok: true, grants: None, grant: None, revoked: Some(count) })
            }
        }
    }

    /// Attenuate a live interactive grant into a job-scoped capability for background work such as
    /// default reconnaissance. Requested operations must be a non-empty subset of the parent
    /// grant's operations; the child expiry never exceeds the parent's.
    pub fn issue_job_capability(&self, ctx: &MediaCallCtx, media_id: &str, job_id: &str, operations: &[MediaGrantOp]) -> MediaResult<MediaJobCapability> {
        let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
        self.issue_job_capability_on(&conn, ctx, media_id, job_id, operations)
    }

    /// Issue a job-scoped capability inside an existing connection/transaction. This lets the
    /// recon admission transaction reserve quota, issue the attenuated grant and insert the
    /// queued job atomically; any failure rolls all three back.
    pub(super) fn issue_job_capability_on(&self, conn: &Connection, ctx: &MediaCallCtx, media_id: &str, job_id: &str, operations: &[MediaGrantOp]) -> MediaResult<MediaJobCapability> {
        let owner = resolve_owner(ctx)?;
        if !bounded(job_id, 128) { return Err(MediaError::invalid("jobId must be a bounded non-empty id")); }
        let operations = dedup_ops(operations);
        if operations.is_empty() { return Err(MediaError::invalid("job capability requires at least one operation")); }
        let now = self.grant_now_ms();
        // Locate the parent grant regardless of the narrow operation; validate it is live.
        let parent_id = self.live_interactive_grant(conn, &owner, media_id, MediaGrantOp::Overview)?
            .or(self.live_interactive_grant(conn, &owner, media_id, MediaGrantOp::Read)?)
            .or(self.live_interactive_grant(conn, &owner, media_id, MediaGrantOp::Search)?)
            .or(self.live_interactive_grant(conn, &owner, media_id, MediaGrantOp::Inspect)?)
            .ok_or_else(unauthorized)?;
        let parent = self.grant_row(conn, &parent_id)?.ok_or_else(unauthorized)?;
        if parent.revoked_at_ms.is_some() || parent.expires_at_ms <= now || parent.scope != MediaGrantScope::Interactive { return Err(unauthorized()); }
        for op in &operations { if !parent.ops.contains(op) { return Err(unauthorized()); } }
        let existing: Option<String> = conn.query_row("SELECT grant_id FROM media_access_grants WHERE scope='job' AND job_id=?1", [job_id], |row| row.get(0)).optional().map_err(|_| MediaError::storage())?;
        if existing.is_some() { return Err(MediaError::invalid("media job already has an access capability")); }
        let grant_id = self.next_id("jobgrt");
        let expires = parent.expires_at_ms.min(now.saturating_add(self.grant_ttl_ms()));
        if expires <= now { return Err(unauthorized()); }
        let ops_json = encode_ops(&operations)?;
        conn.execute(
            "INSERT INTO media_access_grants(grant_id, scope, principal_id, principal_kind, session_id, instance_id, lineage_origin, parent_session_id, media_id, source_id, content_hash, ops_json, issued_at_ms, renewed_at_ms, expires_at_ms, job_id, parent_grant_id) \
             VALUES (?1,'job',?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?12,?13,?14,?15)",
            params![grant_id, parent.principal_id, owner.principal_kind, parent.session_id, parent.instance_id, origin_str(parent.origin), owner.parent_session_id, parent.media_id, parent.source_id, parent.content_hash, ops_json, now, expires, job_id, parent_id],
        ).map_err(|_| MediaError::write_failed())?;
        Ok(MediaJobCapability {
            grant_id,
            job_id: job_id.to_string(),
            media_id: parent.media_id.clone(),
            owner: MediaJobOwner { principal_id: parent.principal_id.clone(), session_id: parent.session_id.clone(), instance_id: parent.instance_id.clone(), origin: parent.origin, parent_session_id: owner.parent_session_id },
            operations,
            expires_at_ms: expires,
        })
    }

    /// Internal data-layer check seam for a job-scoped attenuated capability. The persisted row is
    /// authoritative: the capability must match the row's job/owner/media binding, be live, and be
    /// derived from a still-live parent grant that also allows the operation.
    pub fn revoke_job_grant(&self, grant_id: &str) -> MediaResult<()> {
        let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
        let now = self.grant_now_ms();
        conn.execute(
            "UPDATE media_access_grants SET revoked_at_ms=?1 WHERE grant_id=?2 AND scope='job' AND revoked_at_ms IS NULL",
            params![now, grant_id],
        ).map_err(|_| MediaError::write_failed())?;
        Ok(())
    }

    /// Internal data-layer check seam for a job-scoped attenuated capability. The persisted row is
    /// authoritative: the capability must match the row's job/owner/media binding, be live, and be
    /// derived from a still-live parent grant that also allows the operation.
    pub fn authorize_job_capability(&self, capability: &MediaJobCapability, operation: MediaGrantOp) -> MediaResult<()> {
        if !capability.operations.contains(&operation) { return Err(unauthorized()); }
        let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
        let now = self.grant_now_ms();
        let row = self.grant_row(&conn, &capability.grant_id)?.ok_or_else(unauthorized)?;
        if row.scope != MediaGrantScope::Job { return Err(unauthorized()); }
        if row.revoked_at_ms.is_some() || row.expires_at_ms <= now { return Err(unauthorized()); }
        if row.job_id.as_deref() != Some(capability.job_id.as_str()) || row.media_id != capability.media_id { return Err(unauthorized()); }
        if row.principal_id != capability.owner.principal_id || row.session_id != capability.owner.session_id || row.instance_id != capability.owner.instance_id || row.origin != capability.owner.origin { return Err(unauthorized()); }
        if !row.ops.contains(&operation) { return Err(unauthorized()); }
        let parent_grant: Option<String> = conn.query_row("SELECT parent_grant_id FROM media_access_grants WHERE grant_id=?1", [&capability.grant_id], |row| row.get(0)).optional().map_err(|_| MediaError::storage())?.flatten();
        let parent_id = parent_grant.ok_or_else(unauthorized)?;
        let parent = self.grant_row(&conn, &parent_id)?.ok_or_else(unauthorized)?;
        if parent.scope != MediaGrantScope::Interactive || parent.revoked_at_ms.is_some() || parent.expires_at_ms <= now { return Err(unauthorized()); }
        if !parent.ops.contains(&operation) { return Err(unauthorized()); }
        // The source mapping must still agree with the asset.
        let mapped: Option<i64> = conn.query_row(
            "SELECT CASE WHEN a.content_hash = g.content_hash THEN 1 ELSE 0 END FROM media_access_grants g JOIN media_assets a ON a.media_id = g.media_id JOIN media_sources s ON s.source_id = g.source_id AND s.media_id = g.media_id WHERE g.grant_id=?1",
            [&capability.grant_id], |row| row.get(0),
        ).optional().map_err(|_| MediaError::storage())?;
        if mapped != Some(1) { return Err(unauthorized()); }
        Ok(())
    }
}

trait PrincipalKindLabel { fn to_string_lossy_kind(&self) -> String; }
impl PrincipalKindLabel for PrincipalKind {
    fn to_string_lossy_kind(&self) -> String {
        serde_json::to_value(self).ok().and_then(|value| value.as_str().map(str::to_string)).unwrap_or_else(|| "agent".into())
    }
}

#[allow(dead_code)]
fn _value_is_serde(value: &Value) -> bool { value.is_null() }
