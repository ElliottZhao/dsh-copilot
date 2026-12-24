//! Worker-owned index administration: derived text/embedding index status, rebuild and drop, never authoritative evidence.

use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::media::{
    MediaIndexAdminAction as Action, MediaIndexAdminRequest, MediaIndexAdminResult, MediaIndexKind,
};
use dsh_copilot_contracts::ports::HostInferOperation;
use rusqlite::OptionalExtension;

use super::super::host_embedding::{request_host_embedding, MAX_EMBEDDING_DOCUMENTS_PER_REQUEST};
use super::super::search::expected_embedding_texts;
use super::super::{MediaCore, MediaError, MediaResult};

fn internal_admin_ctx() -> CallCtx {
    CallCtx {
        actor: Actor {
            principal: Principal { id: "media-worker".into(), kind: PrincipalKind::System },
            scopes: Vec::new(), is_subagent: false, agent_id: None, cwd: None, roles: Vec::new(),
        },
        purpose: CallPurpose::Admin,
        request_id: "media-index-internal".into(),
        deadline: None,
        signal: None,
    }
}

impl MediaCore {
    /// Domain entry for `MediaAdministration.index` without an explicit call context. Embedding
    /// rebuild still requires a configured host inference port; callers needing cancellation or a
    /// deadline use [`MediaCore::index_admin_with_ctx`].
    pub fn index_admin(&self, input: &MediaIndexAdminRequest) -> MediaResult<MediaIndexAdminResult> {
        self.index_admin_inner(input, &internal_admin_ctx())
    }

    /// Domain entry with the originating call context: cancellation/deadline flow into host
    /// embedding generation and no derived row is committed after cancellation.
    pub fn index_admin_with_ctx(&self, input: &MediaIndexAdminRequest, ctx: &CallCtx) -> MediaResult<MediaIndexAdminResult> {
        self.index_admin_inner(input, ctx)
    }

    fn index_admin_inner(&self, input: &MediaIndexAdminRequest, ctx: &CallCtx) -> MediaResult<MediaIndexAdminResult> {
        let make = |ok: bool, state: &str, rebuilt: bool, dropped: bool, message: Option<&str>| MediaIndexAdminResult {
            ok, media_id: input.media_id.clone(), index: input.index, action: input.action, state: state.into(), rebuilt, dropped,
            message: message.map(str::to_string),
        };
        match (input.index, input.action) {
            (MediaIndexKind::Search, Action::Status) => {
                let status = self.search_index_status(&input.media_id)?;
                Ok(make(true, &status.state, false, false, None))
            }
            (MediaIndexKind::Search, Action::Rebuild) => {
                let status = self.rebuild_search_index(&input.media_id)?;
                Ok(make(true, &status.state, true, false, None))
            }
            (MediaIndexKind::Search, Action::Drop) => {
                let dropped = self.drop_search_index(&input.media_id)?;
                Ok(make(true, if dropped { "missing" } else { "ready" }, false, dropped, None))
            }
            (MediaIndexKind::Embedding, Action::Status) => {
                let state = self.embedding_index_state(&input.media_id)?;
                Ok(make(true, &state, false, false, None))
            }
            (MediaIndexKind::Embedding, Action::Rebuild) => {
                if ctx.is_cancelled() { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled")); }
                let state_before = self.embedding_index_state(&input.media_id)?;
                let Some(port) = self.host_infer.clone().filter(|port| port.supports(HostInferOperation::Embed)) else {
                    // Without an explicit host inference port the rebuild is an explicit refusal, not fake success.
                    return Ok(make(false, &state_before, false, false, Some("embedding rebuild requires a configured host inference port")));
                };
                let (docs, content_hash) = {
                    let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
                    let asset = self.get_asset(&conn, &input.media_id)?;
                    (expected_embedding_texts(&conn, &input.media_id)?, asset.content_hash)
                };
                if docs.is_empty() {
                    return Ok(make(false, &state_before, false, false, Some("media has no embedding documents (no transcript or tag label evidence)")));
                }
                if docs.len() > MAX_EMBEDDING_DOCUMENTS_PER_REQUEST {
                    return Err(MediaError::new(DomainErrorCode::MediaBudgetExceeded, "too many embedding documents for one host inference request"));
                }
                let texts: Vec<String> = docs.iter().map(|(_, text)| text.clone()).collect();
                // The host inference call runs without holding the SQLite connection; cancellation is
                // observed by the transport and re-checked before any derived index write.
                let _ = &content_hash;
                let (model, vectors) = request_host_embedding(port.as_ref(), "media_embedding", Some(&input.media_id), &texts, ctx)?;
                if ctx.is_cancelled() { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled")); }
                let keyed: Vec<(String, Vec<f64>)> = docs.iter().zip(vectors.into_iter()).map(|((evidence_id, _), vector)| (evidence_id.clone(), vector)).collect();
                let info = self.put_embedding_vectors(&input.media_id, &model, &keyed)?;
                Ok(make(true, &info.state, true, false, None))
            }
            (MediaIndexKind::Embedding, Action::Drop) => {
                let dropped = self.drop_embedding_index(&input.media_id)?;
                Ok(make(true, if dropped { "missing" } else { "missing" }, false, dropped, None))
            }
        }
    }

    fn embedding_index_state(&self, media_id: &str) -> MediaResult<String> {
        let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
        self.get_asset(&conn, media_id)?;
        let meta: Option<i64> = conn.query_row("SELECT document_count FROM media_embedding_index_meta WHERE media_id=?1", [media_id], |row| row.get(0)).optional().map_err(|_| MediaError::storage())?;
        let vectors: i64 = conn.query_row("SELECT count(*) FROM media_embedding_vectors WHERE media_id=?1", [media_id], |row| row.get(0)).map_err(|_| MediaError::storage())?;
        let state = match meta {
            None if vectors > 0 => "stale",
            None => "missing",
            Some(document_count) if vectors == document_count => "ready",
            Some(_) => "stale",
        };
        Ok(state.to_string())
    }
}
