//! Policy/administration domain core (Spec #67 C-01 follow-up): team-space ACL (spaces), MediaRef
//! metadata, the memory control plane, quality operations and content-free audits. Every rule is
//! evaluated here over the Rust-owned SQLite ledger; TypeScript adapters only translate DTOs.
pub(crate) mod control;
pub(crate) mod media_refs;
pub(crate) mod ops;
pub(crate) mod spaces;

use crate::runtime::{CallRuntime, JobControl};
use dsh_copilot_contracts::core::CallCtx;
use dsh_copilot_contracts::error::DomainErrorInfo;
use dsh_copilot_contracts::memory::{MemoryPolicyRequest, MemoryPolicyResult};
use rusqlite::Connection;

pub(crate) fn execute_policy(
    conn: &mut Connection,
    request: MemoryPolicyRequest,
    ctx: &CallCtx,
    runtime: CallRuntime,
    control: &JobControl,
) -> Result<MemoryPolicyResult, DomainErrorInfo> {
    control.checkpoint()?;
    let result = match request {
        MemoryPolicyRequest::SpaceCreate { input } => spaces::create_space(conn, input, ctx, runtime)?,
        MemoryPolicyRequest::SpaceGet { space_id } => spaces::get_space(conn, &space_id, ctx)?,
        MemoryPolicyRequest::SpaceList => spaces::list_spaces(conn, ctx)?,
        MemoryPolicyRequest::SpaceGrant { space_id, input } => spaces::grant_member(conn, &space_id, input, ctx, runtime)?,
        MemoryPolicyRequest::SpaceRevoke { space_id, target } => spaces::revoke_member(conn, &space_id, target, ctx, runtime)?,
        MemoryPolicyRequest::SpaceListMembers { space_id } => spaces::list_members(conn, &space_id, ctx)?,
        MemoryPolicyRequest::SpaceListAudit { space_id } => spaces::list_audit(conn, &space_id, ctx)?,
        MemoryPolicyRequest::SpaceAccess { space_id } => spaces::access(conn, &space_id, ctx)?,
        MemoryPolicyRequest::MediaRefRegister { input, scope, evidence_id, envelope_id } => {
            media_refs::register(conn, input, scope.as_ref(), evidence_id.as_deref(), envelope_id.as_deref(), ctx, runtime)?
        }
        MemoryPolicyRequest::MediaRefList { scopes, kind, limit } => media_refs::list(conn, scopes.as_deref(), kind, limit, ctx)?,
        MemoryPolicyRequest::MediaRefSearch { query, scopes, kind, limit } => media_refs::search(conn, &query, scopes.as_deref(), kind, limit, ctx)?,
        MemoryPolicyRequest::MediaRefRecord { record_id, record_version, kind, limit } => media_refs::list_for_record(conn, &record_id, record_version, kind, limit, ctx)?,
        MemoryPolicyRequest::ControlState { scope } => control::state(conn, scope.as_ref(), ctx, runtime)?,
        MemoryPolicyRequest::ControlApply { kind, paused, scope, ttl_ms } => control::apply(conn, &kind, paused, scope.as_ref(), ttl_ms, ctx, runtime)?,
        MemoryPolicyRequest::ControlAudit { limit } => control::list_audit(conn, limit, ctx, runtime)?,
        MemoryPolicyRequest::QualityOps => ops::quality_ops(conn, ctx, runtime)?,
        MemoryPolicyRequest::AuditDeletion { limit } => ops::audit_deletion(conn, limit, ctx, runtime)?,
        MemoryPolicyRequest::AuditPolicy { limit } => ops::audit_policy(conn, limit, ctx, runtime)?,
        MemoryPolicyRequest::OpsExport { section } => ops::ops_export(conn, &section, ctx)?,
    };
    control.checkpoint()?;
    Ok(result)
}
