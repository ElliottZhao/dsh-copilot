//! Music domain administration: explicit Music Work / Recording / Media Asset identities and a versioned export. Automatic analyzer labels are fragment observations, never Work attributes.

use std::collections::{BTreeMap, HashSet};

use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::media::{MediaMusicAdminAction as Action, MediaMusicAdminRequest, MediaMusicAdminResult};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::super::{MediaCore, MediaError, MediaResult};

const MUSIC_DOMAIN_SCHEMA_VERSION: i64 = 1;
const MUSIC_SOURCE_KINDS: [&str; 3] = ["user_declared", "trusted_catalog", "catalog_import"];
const MUSIC_EXPORT_NOTES: [&str; 3] = [
    "Music Work, Recording and Media Asset are distinct stable identity layers. Recording links and work metadata are explicit declarations from user or trusted/catalog sources.",
    "Automatic sound/music labels are window-level analyzer observations attached only to concrete media fragments (and their explicitly linked recording). They are not attributes of a Music Work.",
    "This media-domain export is independent of long-term memory; v1 never writes the memory ledger and provides no memory bridge tool.",
];

fn payload_object<'a>(value: &'a Value, message: &'static str) -> MediaResult<&'a serde_json::Map<String, Value>> {
    value.as_object().ok_or_else(|| MediaError::invalid(message))
}

fn optional_text(object: &serde_json::Map<String, Value>, key: &str, max: usize) -> MediaResult<Option<String>> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) if text.chars().count() <= max => Ok(Some(text.clone())),
        Some(_) => Err(MediaError::invalid("music metadata text field is invalid or too long")),
    }
}

fn required_text(object: &serde_json::Map<String, Value>, key: &str, max: usize, message: &'static str) -> MediaResult<String> {
    match object.get(key) {
        Some(Value::String(text)) if !text.is_empty() && text.chars().count() <= max => Ok(text.clone()),
        _ => Err(MediaError::invalid(message)),
    }
}

fn text_list(object: &serde_json::Map<String, Value>, key: &str) -> MediaResult<Vec<String>> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) if items.len() <= 64 => {
            let mut values = Vec::with_capacity(items.len());
            for item in items {
                match item {
                    Value::String(text) if !text.is_empty() && text.chars().count() <= 256 => values.push(text.clone()),
                    _ => return Err(MediaError::invalid("music people metadata must contain up to 64 non-empty strings")),
                }
            }
            Ok(values)
        }
        Some(_) => Err(MediaError::invalid("music people metadata must contain up to 64 non-empty strings")),
    }
}

fn source_from_object(object: &serde_json::Map<String, Value>) -> MediaResult<Value> {
    let source = match object.get("source") {
        Some(Value::Object(source)) => source,
        _ => return Err(MediaError::invalid("source must be an object with a declared kind")),
    };
    let kind = match source.get("kind") {
        Some(Value::String(kind)) if MUSIC_SOURCE_KINDS.contains(&kind.as_str()) => kind.clone(),
        _ => return Err(MediaError::invalid("music identity source kind must be user_declared, trusted_catalog or catalog_import")),
    };
    let external_id = optional_text(source, "externalId", 256)?;
    let reference = optional_text(source, "reference", 1024)?;
    let note = optional_text(source, "note", 1024)?;
    Ok(json!({ "kind": kind, "externalId": external_id, "reference": reference, "note": note }))
}

fn source_from_stored(raw: &str) -> Value {
    let parsed = serde_json::from_str::<Value>(raw).ok();
    match parsed.as_ref().and_then(Value::as_object) {
        Some(object) => {
            let kind = object.get("kind").and_then(Value::as_str).unwrap_or("catalog_import");
            let text = |key: &str| object.get(key).and_then(Value::as_str).map(str::to_string);
            json!({ "kind": kind, "externalId": text("externalId"), "reference": text("reference"), "note": text("note") })
        }
        None => json!({ "kind": "catalog_import", "externalId": null, "reference": null, "note": null }),
    }
}

fn stored_string_list(raw: &str) -> Vec<String> {
    serde_json::from_str::<Value>(raw).ok().and_then(|value| value.as_array().cloned()).map(|items| items.into_iter().filter_map(|item| item.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

fn sha256_prefixed(text: &str, prefix: &str, take_hex: usize) -> String {
    let digest = Sha256::digest(text.as_bytes());
    let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("{prefix}_{}", &hex[..take_hex])
}

impl MediaCore {
    /// Handle the Music identity/admin actions. All metadata is explicit user/trusted-catalog input; analyzer labels never create or mutate these records.
    pub fn music_admin(&self, input: &MediaMusicAdminRequest) -> MediaResult<MediaMusicAdminResult> {
        let payload = input.payload.clone().unwrap_or_else(|| json!({}));
        let object = payload_object(&payload, "music admin payload must be an object")?;
        match input.action {
            Action::RegisterWork => self.register_music_work(object),
            Action::RegisterRecording => self.register_music_recording(object),
            Action::LinkRecording => self.link_music_recording(object),
            Action::ExportDomain => self.export_music_domain(object),
        }
    }

    fn register_music_work(&self, object: &serde_json::Map<String, Value>) -> MediaResult<MediaMusicAdminResult> {
        let title = optional_text(object, "title", 512)?;
        let creators = text_list(object, "creators")?;
        let source = source_from_object(object)?;
        let now = self.now();
        let id = self.next_id("mwk");
        let creators_json = serde_json::to_string(&creators).map_err(|_| MediaError::invalid("music creators could not be encoded"))?;
        let source_json = serde_json::to_string(&source).map_err(|_| MediaError::invalid("music source could not be encoded"))?;
        let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
        conn.execute("INSERT INTO media_music_works(music_work_id, title, creators_json, source_json, created_at) VALUES (?1,?2,?3,?4,?5)", params![id, title, creators_json, source_json, now]).map_err(|_| MediaError::write_failed())?;
        Ok(MediaMusicAdminResult { ok: true, record: Some(json!({ "schemaVersion": MUSIC_DOMAIN_SCHEMA_VERSION, "kind": "music_work", "musicWorkId": id, "title": title, "creators": creators, "source": source_from_stored(&source_json), "createdAt": now })), export: None })
    }

    fn register_music_recording(&self, object: &serde_json::Map<String, Value>) -> MediaResult<MediaMusicAdminResult> {
        let title = optional_text(object, "title", 512)?;
        let performers = text_list(object, "performers")?;
        let source = source_from_object(object)?;
        let music_work_id = match object.get("musicWorkId") {
            None | Some(Value::Null) => None,
            Some(Value::String(id)) if !id.is_empty() && id.chars().count() <= 128 => Some(id.clone()),
            Some(_) => return Err(MediaError::invalid("musicWorkId must be a bounded opaque id")),
        };
        let now = self.now();
        let id = self.next_id("rec");
        let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
        if let Some(work_id) = &music_work_id {
            let exists: Option<String> = conn.query_row("SELECT music_work_id FROM media_music_works WHERE music_work_id=?1", [work_id], |row| row.get(0)).optional().map_err(|_| MediaError::storage())?;
            if exists.is_none() { return Err(MediaError::new(DomainErrorCode::MediaNotFound, "music work was not found")); }
        }
        let performers_json = serde_json::to_string(&performers).map_err(|_| MediaError::invalid("music performers could not be encoded"))?;
        let source_json = serde_json::to_string(&source).map_err(|_| MediaError::invalid("music source could not be encoded"))?;
        conn.execute("INSERT INTO media_music_recordings(recording_id, music_work_id, title, performers_json, source_json, created_at) VALUES (?1,?2,?3,?4,?5,?6)", params![id, music_work_id, title, performers_json, source_json, now]).map_err(|_| MediaError::write_failed())?;
        Ok(MediaMusicAdminResult { ok: true, record: Some(json!({ "schemaVersion": MUSIC_DOMAIN_SCHEMA_VERSION, "kind": "recording", "recordingId": id, "musicWorkId": music_work_id, "title": title, "performers": performers, "source": source_from_stored(&source_json), "createdAt": now })), export: None })
    }

    fn link_music_recording(&self, object: &serde_json::Map<String, Value>) -> MediaResult<MediaMusicAdminResult> {
        let recording_id = required_text(object, "recordingId", 128, "recordingId must be a bounded opaque id")?;
        let media_id = required_text(object, "mediaId", 128, "mediaId must be a bounded opaque id")?;
        let source = source_from_object(object)?;
        let stream_id = match object.get("streamId") {
            None | Some(Value::Null) => None,
            Some(Value::String(id)) if !id.is_empty() && id.chars().count() <= 128 => Some(id.clone()),
            Some(_) => return Err(MediaError::invalid("streamId must be a bounded opaque id")),
        };
        let start = object.get("startMs");
        let end = object.get("endMs");
        let interval: Option<(i64, i64)> = match (start, end) {
            (None, None) => None,
            (Some(Value::Number(_)), Some(Value::Number(_))) => {
                let start_ms = start.and_then(Value::as_u64).ok_or_else(|| MediaError::invalid("startMs must be a non-negative integer"))?;
                let end_ms = end.and_then(Value::as_u64).ok_or_else(|| MediaError::invalid("endMs must be a non-negative integer"))?;
                Some((start_ms as i64, end_ms as i64))
            }
            _ => return Err(MediaError::invalid("provide both startMs and endMs for a recording time fragment, or neither")),
        };
        let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
        let recording_exists: Option<String> = conn.query_row("SELECT recording_id FROM media_music_recordings WHERE recording_id=?1", [&recording_id], |row| row.get(0)).optional().map_err(|_| MediaError::storage())?;
        if recording_exists.is_none() { return Err(MediaError::new(DomainErrorCode::MediaNotFound, "music recording was not found")); }
        let asset = self.get_asset(&conn, &media_id)?;
        if let Some(stream) = &stream_id {
            let exists: Option<String> = conn.query_row("SELECT stream_id FROM media_streams WHERE media_id=?1 AND stream_id=?2", params![&media_id, stream], |row| row.get(0)).optional().map_err(|_| MediaError::storage())?;
            if exists.is_none() { return Err(MediaError::invalid("streamId does not identify a stream of this media")); }
        }
        if let Some((start_ms, end_ms)) = interval {
            if start_ms < 0 || end_ms <= start_ms || end_ms > asset.duration_ms { return Err(MediaError::invalid("recording time fragment is outside the media duration")); }
        }
        let now = self.now();
        let id = self.next_id("rln");
        let source_json = serde_json::to_string(&source).map_err(|_| MediaError::invalid("music source could not be encoded"))?;
        conn.execute("INSERT INTO media_music_recording_links(link_id, recording_id, media_id, stream_id, start_ms, end_ms, source_json, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)", params![id, recording_id, media_id, stream_id, interval.map(|value| value.0), interval.map(|value| value.1), source_json, now]).map_err(|_| MediaError::write_failed())?;
        let interval_json = interval.map(|(start_ms, end_ms)| json!({ "startMs": start_ms, "endMs": end_ms }));
        Ok(MediaMusicAdminResult { ok: true, record: Some(json!({ "schemaVersion": MUSIC_DOMAIN_SCHEMA_VERSION, "kind": "recording_media_link", "linkId": id, "recordingId": recording_id, "mediaId": media_id, "streamId": stream_id, "interval": interval_json, "source": source_from_stored(&source_json), "createdAt": now })), export: None })
    }

    fn export_music_domain(&self, object: &serde_json::Map<String, Value>) -> MediaResult<MediaMusicAdminResult> {
        let media_filter = match object.get("mediaId") {
            None | Some(Value::Null) => None,
            Some(Value::String(id)) if !id.is_empty() && id.chars().count() <= 128 => Some(id.clone()),
            Some(_) => return Err(MediaError::invalid("mediaId must be a bounded opaque id")),
        };
        let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
        let assets_rows: Vec<(String, String, i64)> = match &media_filter {
            Some(media_id) => { let asset = self.get_asset(&conn, media_id)?; vec![(asset.media_id, asset.content_hash, asset.duration_ms)] }
            None => {
                let mut statement = conn.prepare("SELECT media_id, content_hash, duration_ms FROM media_assets ORDER BY media_id").map_err(|_| MediaError::storage())?;
                let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).map_err(|_| MediaError::storage())?;
                rows.filter_map(std::result::Result::ok).collect()
            }
        };
        let all_links: Vec<Value> = {
            let mut statement = conn.prepare("SELECT link_id, recording_id, media_id, stream_id, start_ms, end_ms, source_json, created_at FROM media_music_recording_links ORDER BY link_id").map_err(|_| MediaError::storage())?;
            let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, Option<String>>(3)?, row.get::<_, Option<i64>>(4)?, row.get::<_, Option<i64>>(5)?, row.get::<_, String>(6)?, row.get::<_, String>(7)?))).map_err(|_| MediaError::storage())?;
            rows.filter_map(std::result::Result::ok)
                .filter(|(_, _, media_id, _, _, _, _, _)| media_filter.as_ref().is_none_or(|wanted| wanted == media_id))
                .map(|(link_id, recording_id, media_id, stream_id, start_ms, end_ms, source_json, created_at)| {
                    let interval = match (start_ms, end_ms) { (Some(start), Some(end)) => json!({ "startMs": start, "endMs": end }), _ => Value::Null };
                    json!({ "schemaVersion": MUSIC_DOMAIN_SCHEMA_VERSION, "kind": "recording_media_link", "linkId": link_id, "recordingId": recording_id, "mediaId": media_id, "streamId": stream_id, "interval": interval, "source": source_from_stored(&source_json), "createdAt": created_at })
                })
                .collect()
        };
        let recording_ids_in_scope: HashSet<String> = all_links.iter().filter_map(|link| link.get("recordingId").and_then(Value::as_str).map(str::to_string)).collect();
        let all_recordings: Vec<(String, Value, Option<String>)> = {
            let mut statement = conn.prepare("SELECT recording_id, music_work_id, title, performers_json, source_json, created_at FROM media_music_recordings ORDER BY recording_id").map_err(|_| MediaError::storage())?;
            let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?, row.get::<_, Option<String>>(2)?, row.get::<_, String>(3)?, row.get::<_, String>(4)?, row.get::<_, String>(5)?))).map_err(|_| MediaError::storage())?;
            rows.filter_map(std::result::Result::ok)
                .filter(|(recording_id, _, _, _, _, _)| media_filter.is_none() || recording_ids_in_scope.contains(recording_id))
                .map(|(recording_id, music_work_id, title, performers_json, source_json, created_at)| {
                    let record = json!({ "schemaVersion": MUSIC_DOMAIN_SCHEMA_VERSION, "kind": "recording", "recordingId": recording_id, "musicWorkId": music_work_id, "title": title, "performers": stored_string_list(&performers_json), "source": source_from_stored(&source_json), "createdAt": created_at });
                    (recording_id, record, music_work_id)
                })
                .collect()
        };
        let work_ids_in_scope: HashSet<String> = all_recordings.iter().filter_map(|(_, _, work_id)| work_id.clone()).collect();
        let works: Vec<Value> = {
            let mut statement = conn.prepare("SELECT music_work_id, title, creators_json, source_json, created_at FROM media_music_works ORDER BY music_work_id").map_err(|_| MediaError::storage())?;
            let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?, row.get::<_, String>(4)?))).map_err(|_| MediaError::storage())?;
            rows.filter_map(std::result::Result::ok)
                .filter(|(music_work_id, _, _, _, _)| media_filter.is_none() || work_ids_in_scope.contains(music_work_id))
                .map(|(music_work_id, title, creators_json, source_json, created_at)| json!({ "schemaVersion": MUSIC_DOMAIN_SCHEMA_VERSION, "kind": "music_work", "musicWorkId": music_work_id, "title": title, "creators": stored_string_list(&creators_json), "source": source_from_stored(&source_json), "createdAt": created_at }))
                .collect()
        };
        let recordings: Vec<Value> = all_recordings.into_iter().map(|(_, record, _)| record).collect();
        let mut assets: Vec<Value> = Vec::new();
        let mut fragments: Vec<Value> = Vec::new();
        let mut label_observations: Vec<Value> = Vec::new();
        for (media_id, content_hash, duration_ms) in &assets_rows {
            let asset_links: Vec<&Value> = all_links.iter().filter(|link| link.get("mediaId").and_then(Value::as_str) == Some(media_id.as_str())).collect();
            let recording_ids_for_asset: Vec<String> = {
                let mut ids: HashSet<String> = HashSet::new();
                for link in &asset_links { if let Some(id) = link.get("recordingId").and_then(Value::as_str) { ids.insert(id.to_string()); } }
                let mut ids: Vec<String> = ids.into_iter().collect(); ids.sort(); ids
            };
            assets.push(json!({ "kind": "media_asset", "mediaId": media_id, "contentHash": content_hash, "durationMs": duration_ms, "recordingIds": recording_ids_for_asset }));
            let stream_indexes: BTreeMap<String, i64> = {
                let mut statement = conn.prepare("SELECT stream_id, stream_index FROM media_streams WHERE media_id=?1").map_err(|_| MediaError::storage())?;
                let rows = statement.query_map([media_id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))).map_err(|_| MediaError::storage())?;
                rows.filter_map(std::result::Result::ok).collect()
            };
            let mut fragments_in_asset: HashSet<String> = HashSet::new();
            let mut statement = conn.prepare("SELECT evidence_id, stream_id, modality, kind, start_ms, end_ms, payload_json, confidence, basis, analyzer_id, analyzer_version, analyzer_model, run_id, params_hash, created_at FROM media_evidence WHERE media_id=?1 AND kind IN ('sound_label','music_label') AND start_ms IS NOT NULL AND end_ms IS NOT NULL ORDER BY created_at, evidence_id").map_err(|_| MediaError::storage())?;
            let mut rows = statement.query([media_id]).map_err(|_| MediaError::storage())?;
            while let Some(row) = rows.next().map_err(|_| MediaError::storage())? {
                let evidence_id: String = row.get(0).map_err(|_| MediaError::storage())?;
                let stream_id: String = row.get(1).map_err(|_| MediaError::storage())?;
                let modality: String = row.get(2).map_err(|_| MediaError::storage())?;
                let kind: String = row.get(3).map_err(|_| MediaError::storage())?;
                let start_ms: Option<i64> = row.get(4).map_err(|_| MediaError::storage())?;
                let end_ms: Option<i64> = row.get(5).map_err(|_| MediaError::storage())?;
                let payload_json: String = row.get(6).map_err(|_| MediaError::storage())?;
                let confidence: f64 = row.get(7).map_err(|_| MediaError::storage())?;
                let basis: String = row.get(8).map_err(|_| MediaError::storage())?;
                let analyzer_id: String = row.get(9).map_err(|_| MediaError::storage())?;
                let analyzer_version: String = row.get(10).map_err(|_| MediaError::storage())?;
                let analyzer_model: Option<String> = row.get(11).map_err(|_| MediaError::storage())?;
                let run_id: String = row.get(12).map_err(|_| MediaError::storage())?;
                let params_hash: String = row.get(13).map_err(|_| MediaError::storage())?;
                let created_at: String = row.get(14).map_err(|_| MediaError::storage())?;
                let (Some(start_ms), Some(end_ms)) = (start_ms, end_ms) else { continue; };
                if end_ms <= start_ms { continue; }
                let payload = serde_json::from_str::<Value>(&payload_json).unwrap_or(Value::Null);
                let raw_label = payload.get("rawLabel").and_then(Value::as_str).or_else(|| payload.get("label").and_then(Value::as_str)).unwrap_or("");
                if raw_label.is_empty() { continue; }
                let interval_end = end_ms;
                let fragment_id = sha256_prefixed(&format!("{media_id}|{stream_id}|{start_ms}|{interval_end}"), "frag", 24);
                let matching_link = asset_links.iter().find(|link| {
                    let link_stream = link.get("streamId").and_then(Value::as_str);
                    let stream_matches = link_stream.is_none() || link_stream == Some(stream_id.as_str());
                    let interval_matches = match link.get("interval").and_then(Value::as_object) {
                        Some(interval) => {
                            let link_start = interval.get("startMs").and_then(Value::as_i64).unwrap_or(0);
                            let link_end = interval.get("endMs").and_then(Value::as_i64).unwrap_or(0);
                            link_start < interval_end && link_end > start_ms
                        }
                        None => true,
                    };
                    stream_matches && interval_matches
                });
                let recording_id = matching_link.and_then(|link| link.get("recordingId").and_then(Value::as_str).map(str::to_string));
                if fragments_in_asset.insert(fragment_id.clone()) {
                    fragments.push(json!({ "kind": "time_fragment", "fragmentId": fragment_id, "mediaId": media_id, "recordingId": recording_id, "streamId": stream_id, "streamIndex": stream_indexes.get(&stream_id).copied().unwrap_or(-1), "interval": { "startMs": start_ms, "endMs": interval_end } }));
                }
                let observation_modality = if modality == "music" { "music" } else { "audio_event" };
                let label_kind = if observation_modality == "music" { "music_label" } else { "sound_label" };
                let taxonomy = payload.get("taxonomy").and_then(Value::as_str).map(str::to_string);
                let observation_basis = if basis == "inferred" { "inferred" } else { "observed" };
                label_observations.push(json!({
                    "kind": "label_observation", "evidenceId": evidence_id, "mediaId": media_id, "recordingId": recording_id, "fragmentId": fragment_id,
                    "streamId": stream_id, "modality": observation_modality, "kindOfLabel": label_kind, "label": raw_label, "rawLabel": raw_label,
                    "confidence": confidence, "basis": observation_basis, "taxonomy": taxonomy,
                    "windowLevelOnly": true, "calibratedProbability": false,
                    "analyzer": { "id": analyzer_id, "version": analyzer_version, "model": analyzer_model, "runId": run_id, "paramsHash": params_hash },
                    "createdAt": created_at,
                }));
            }
        }
        let export = json!({
            "schemaVersion": MUSIC_DOMAIN_SCHEMA_VERSION,
            "generatedAt": self.now(),
            "works": works, "recordings": recordings, "assets": assets, "links": all_links,
            "fragments": fragments, "labelObservations": label_observations,
            "notes": MUSIC_EXPORT_NOTES,
        });
        Ok(MediaMusicAdminResult { ok: true, record: None, export: Some(export) })
    }
}
