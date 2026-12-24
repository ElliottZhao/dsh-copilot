//! Worker-owned index administration: derived text/embedding index status, rebuild and drop, never authoritative evidence.

use dsh_copilot_contracts::media::{
    MediaIndexAdminAction as Action, MediaIndexAdminRequest, MediaIndexAdminResult, MediaIndexKind,
};
use rusqlite::OptionalExtension;

use super::super::{MediaCore, MediaError, MediaResult};

impl MediaCore {
    /// Domain entry for `MediaAdministration.index`; also reused by the legacy `media.search.index` RPC method.
    pub fn index_admin(&self, input: &MediaIndexAdminRequest) -> MediaResult<MediaIndexAdminResult> {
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
                // Embedding vectors arrive through the host embedding port; without one the rebuild is an explicit refusal, not fake success.
                let state = self.embedding_index_state(&input.media_id)?;
                Ok(make(false, &state, false, false, Some("embedding rebuild requires a configured local embedding adapter")))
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
