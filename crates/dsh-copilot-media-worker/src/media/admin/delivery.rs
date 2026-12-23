//! Two-phase media_inspect delivery finalization: the host confirms what it attached or rejects with a stable error code.

use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::media::{MediaInspectDeliveryAction as Action, MediaInspectDeliveryAdminRequest, MediaInspectDeliveryAdminResult};
use rusqlite::{params, OptionalExtension};
use serde_json::Value;

use super::super::{MediaCore, MediaError, MediaResult};

pub(super) fn bounded_request_id(request_id: &str) -> MediaResult<()> {
    if request_id.is_empty() || request_id.chars().count() > 128 { return Err(MediaError::invalid("requestId must be a non-empty bounded opaque id")); }
    Ok(())
}

impl MediaCore {
    /// Finalize a deferred media_inspect request. Confirm stores the delivered summary and status derived from its coverage; reject never claims delivered data.
    pub fn inspect_delivery_admin(&self, input: &MediaInspectDeliveryAdminRequest) -> MediaResult<MediaInspectDeliveryAdminResult> {
        bounded_request_id(&input.request_id)?;
        let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
        let tool: Option<String> = conn.query_row("SELECT tool FROM media_requests WHERE request_id=?1", [&input.request_id], |row| row.get(0)).optional().map_err(|_| MediaError::storage())?;
        if tool.as_deref() != Some("media_inspect") {
            return match input.action {
                Action::Confirm => Err(MediaError::new(DomainErrorCode::MediaNotFound, "inspect request was not found")),
                // Rejection is idempotent for an already absent request (e.g. a failed call that never recorded one).
                Action::Reject => Ok(MediaInspectDeliveryAdminResult { ok: true, request_id: input.request_id.clone(), code: None }),
            };
        }
        match input.action {
            Action::Confirm => {
                let delivered = input.delivered.as_ref().ok_or_else(|| MediaError::invalid("delivered summary is required to confirm inspect delivery"))?;
                let object = delivered.as_object().ok_or_else(|| MediaError::invalid("delivered summary must be an object"))?;
                let coverage_unknown = object.get("coverageUnknown").and_then(Value::as_bool).ok_or_else(|| MediaError::invalid("delivered.coverageUnknown must be a boolean"))?;
                let modalities = object.get("modalities").and_then(Value::as_array).map_or(0, Vec::len);
                let status = if coverage_unknown { if modalities > 0 { "partial" } else { "gap" } } else { "delivered" };
                conn.execute("UPDATE media_requests SET status=?1, delivered_json=?2, coverage_unknown=?3, error_code=NULL WHERE request_id=?4 AND tool='media_inspect'", params![status, delivered.to_string(), coverage_unknown as i64, input.request_id]).map_err(|_| MediaError::write_failed())?;
                Ok(MediaInspectDeliveryAdminResult { ok: true, request_id: input.request_id.clone(), code: None })
            }
            Action::Reject => {
                let error_code = match input.error_code.as_deref() {
                    Some(code) if !code.is_empty() && code.chars().count() <= 128 => code,
                    _ => return Err(MediaError::invalid("errorCode is required to reject inspect delivery")),
                };
                let status = match error_code {
                    "MEDIA_CANCELLED" => "cancelled",
                    "MEDIA_TIMEOUT" => "timeout",
                    "MEDIA_BUDGET_EXCEEDED" => "budget_exceeded",
                    _ => "failed",
                };
                conn.execute("UPDATE media_requests SET status=?1, delivered_json=NULL, coverage_unknown=1, error_code=?2 WHERE request_id=?3 AND tool='media_inspect'", params![status, error_code, input.request_id]).map_err(|_| MediaError::write_failed())?;
                let code = serde_json::from_value::<DomainErrorCode>(Value::String(error_code.to_string())).ok();
                Ok(MediaInspectDeliveryAdminResult { ok: true, request_id: input.request_id.clone(), code })
            }
        }
    }
}
