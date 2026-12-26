//! Rust-owned media search: deterministic lexical scoring over a rebuildable derived FTS index,
//! tag/speaker/label/modality filters applied before ranking, coverage semantics and optional hybrid
//! embedding retrieval. Search never modifies authoritative media evidence.
//!
//! This module owns the behaviour of the legacy TypeScript `MediaService.searchMedia` plus the
//! derived search index maintenance now migrated to the worker.

pub mod coverage;
pub mod embedding;
pub mod index;
pub mod text;

use std::collections::{BTreeMap, HashMap};

use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::media::*;
use dsh_copilot_contracts::ports::HostInferOperation;
use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;

use crate::media::error::{MediaError, MediaResult};
use crate::media::types::CoverageRow;
use crate::media::MediaCore;
use coverage::{build_search_coverage, build_speaker_search_coverage};
use embedding::{media_embedding_cosine, media_embedding_identity_key, media_embedding_input_hash, media_embedding_text_from_payload, round6};
use index::{expected_search_docs, inspect_search_index_state, is_tag_coverage_row, is_tag_label_row, rebuild_search_index_now, search_fts_candidates, SearchDoc, SearchEvidenceRow, SearchIndexState, MEDIA_SEARCH_INDEX_ID, MEDIA_SEARCH_INDEX_SCHEMA_VERSION, MEDIA_SEARCH_INDEX_VERSION, MEDIA_SEARCH_NOTICE, MEDIA_SEARCH_TOKENIZER_ID, MEDIA_SEARCH_TOKENIZER_VERSION};
use text::{compare_media_search_hits, prepare_media_search_query, score_media_search_text};

pub const MEDIA_SEARCH_DEFAULT_ITEMS: u32 = 8;
pub const MEDIA_SEARCH_MAX_ITEMS: u32 = 20;
pub const MEDIA_SEARCH_DEFAULT_MAX_CHARS: u32 = 1600;
pub const MEDIA_SEARCH_MIN_MAX_CHARS: u32 = 120;
pub const MEDIA_SEARCH_MAX_MAX_CHARS: u32 = 4000;
pub const MEDIA_SEARCH_EXCERPT_MAX_CHARS: u32 = 200;

/// Host-supplied embedding query: the query vector for a declared embedding identity.
/// The worker never calls a model: it only compares the vector against the stored derived index.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchEmbeddingQuery {
    pub model: MediaEmbeddingModelInfo,
    pub query_vector: Vec<f64>,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PutEmbeddingVectorsInput {
    pub media_id: String,
    pub model: MediaEmbeddingModelInfo,
    pub vectors: Vec<EmbeddingVectorInput>,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EmbeddingVectorInput {
    pub evidence_id: String,
    pub vector: Vec<f64>,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchConsistencyRequest {
    pub action: String,
}

fn normalize_tag_label_key(label: &str) -> String {
    let lowered: String = { use unicode_normalization::UnicodeNormalization; label.nfkc().collect::<String>().to_lowercase() };
    let replaced: String = lowered.chars().map(|ch| if ch == '_' || ch == '-' { ' ' } else { ch }).collect();
    replaced.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn is_anonymous_speaker_label(value: &str) -> bool {
    value.starts_with("SPEAKER_") && value.len() >= 10 && value["SPEAKER_".len()..].chars().all(|ch| ch.is_ascii_digit())
}

fn not_analyzed_annotation() -> MediaSearchSpeakerAnnotation {
    MediaSearchSpeakerAnnotation { status: "not_analyzed".into(), speaker_id: None, speaker_ids: vec![], method: None, confidence: None, reason: Some("no_alignment_evidence".into()) }
}

fn strings_from(value: Option<&Value>) -> Vec<String> {
    value.and_then(Value::as_array).map(|items| items.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default()
}

/// Latest speaker alignment annotation per transcript (newer diarization job wins; old evidence stays).
fn latest_speaker_annotations(conn: &Connection, media_id: &str) -> HashMap<String, MediaSearchSpeakerAnnotation> {
    let mut result: HashMap<String, MediaSearchSpeakerAnnotation> = HashMap::new();
    let mut job_rank: HashMap<String, i64> = HashMap::new();
    if let Ok(mut stmt) = conn.prepare("SELECT job_id FROM media_diarization_jobs WHERE media_id=?1") {
        if let Ok(rows) = stmt.query_map([media_id], |row| row.get::<_, String>(0)) {
            for (position, job_id) in rows.filter_map(std::result::Result::ok).enumerate() { job_rank.entry(job_id).or_insert(position as i64); }
        }
    }
    let mut stmt = match conn.prepare("SELECT evidence_id, payload_json FROM media_evidence WHERE media_id=?1 AND kind='speaker_alignment' AND modality='alignment' ORDER BY rowid") { Ok(stmt) => stmt, Err(_) => return result };
    let rows: Vec<(String, String)> = stmt.query_map([media_id], |row| Ok((row.get(0)?, row.get(1)?))).map(|iter| iter.filter_map(std::result::Result::ok).collect()).unwrap_or_default();
    let mut best: HashMap<String, (i64, i64, MediaSearchSpeakerAnnotation)> = HashMap::new();
    let mut order = 0i64;
    for (_evidence_id, payload_json) in rows {
        let payload: Value = serde_json::from_str(&payload_json).unwrap_or(Value::Null);
        let Some(transcript_id) = payload.get("transcriptEvidenceId").and_then(Value::as_str).map(str::to_string) else { continue; };
        let job_id = payload.get("diarizationJobId").and_then(Value::as_str).unwrap_or("");
        let rank = job_rank.get(job_id).copied().unwrap_or(i64::MAX);
        let status = match payload.get("status").and_then(Value::as_str) { Some("assigned") => "assigned", Some("conflict") => "conflict", _ => "unassigned" };
        let speaker_id = if status == "assigned" { payload.get("speakerId").and_then(Value::as_str).map(str::to_string) } else { None };
        let annotation = MediaSearchSpeakerAnnotation {
            status: status.into(), speaker_id,
            speaker_ids: strings_from(payload.get("speakerIds")),
            method: payload.get("method").and_then(Value::as_str).map(str::to_string),
            confidence: payload.get("confidence").and_then(Value::as_f64),
            reason: payload.get("reason").and_then(Value::as_str).map(str::to_string),
        };
        order += 1;
        let replace = match best.get(&transcript_id) { None => true, Some((best_rank, best_order, _)) => rank < *best_rank || (rank == *best_rank && order > *best_order) };
        if replace { best.insert(transcript_id, (rank, order, annotation)); }
    }
    for (transcript_id, (_, _, annotation)) in best { result.insert(transcript_id, annotation); }
    result
}

struct EmbeddingExpectedDoc { evidence_id: String, text: String, input_hash: String }

fn embedding_doc_from_evidence(row: &SearchEvidenceRow) -> Option<EmbeddingExpectedDoc> {
    if row.timing_kind != "interval" || row.start_ms.is_none() || row.end_ms.is_none() { return None; }
    if row.end_ms.unwrap_or(0) <= row.start_ms.unwrap_or(0) { return None; }
    if row.modality != "speech" && row.modality != "audio_event" && row.modality != "music" { return None; }
    let payload: Value = serde_json::from_str(&row.payload_json).ok()?;
    let text = media_embedding_text_from_payload(&payload)?;
    if text.trim().is_empty() { return None; }
    Some(EmbeddingExpectedDoc { evidence_id: row.evidence_id.clone(), input_hash: media_embedding_input_hash(&text), text })
}

fn bounded_semantic_excerpt(text: &str) -> (String, bool) {
    let max = MEDIA_SEARCH_EXCERPT_MAX_CHARS as usize;
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.len() <= max { return (text.to_string(), false); }
    let mut end = max - 1;
    let last = units[end - 1];
    if (0xD800..=0xDBFF).contains(&last) && end > 1 { end -= 1; }
    let mut excerpt = String::from_utf16_lossy(&units[..end]);
    excerpt.push('…');
    (excerpt, true)
}

struct EmbeddingInspection {
    state: String,
    vectors: HashMap<String, Vec<f64>>,
    indexed_documents: u32,
    built_at: Option<String>,
    batch_size: Option<u32>,
    model: Option<MediaEmbeddingModelInfo>,
}

fn inspect_embedding_index(conn: &Connection, media_id: &str, expected: &[EmbeddingExpectedDoc], identity: &MediaEmbeddingModelInfo) -> EmbeddingInspection {
    let empty = |state: &str| EmbeddingInspection { state: state.to_string(), vectors: HashMap::new(), indexed_documents: 0, built_at: None, batch_size: None, model: None };
    let meta: Option<(String, String, i64, String, String, i64, i64, String, String)> = conn.query_row(
        "SELECT index_id, index_version, schema_version, embedding_key, model_json, dimension, document_count, signature, built_at FROM media_embedding_index_meta WHERE media_id=?1",
        [media_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?, row.get(7)?, row.get(8)?))).ok();
    let Some((index_id, index_version, schema_version, embedding_key, model_json, dimension, document_count, signature, built_at)) = meta else { return empty("missing"); };
    if index_id != embedding::MEDIA_EMBEDDING_INDEX_ID || index_version != embedding::MEDIA_EMBEDDING_INDEX_VERSION || schema_version != embedding::MEDIA_EMBEDDING_INDEX_SCHEMA_VERSION { return empty("version_mismatch"); }
    if embedding_key != identity.embedding_key || dimension != identity.dimension as i64 { return empty("model_changed"); }
    let stored_model: Option<MediaEmbeddingModelInfo> = serde_json::from_str(&model_json).ok();
    let mut vectors: HashMap<String, Vec<f64>> = HashMap::new();
    let mut entries: Vec<(String, String, String)> = Vec::new();
    let mut stmt = match conn.prepare("SELECT evidence_id, embedding_key, input_hash, dimension, vector_json FROM media_embedding_vectors WHERE media_id=?1 ORDER BY evidence_id, embedding_key") { Ok(stmt) => stmt, Err(_) => return empty("corrupt") };
    let rows = stmt.query_map([media_id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, i64>(3)?, row.get::<_, String>(4)?))).map(|iter| iter.filter_map(std::result::Result::ok).collect::<Vec<_>>()).unwrap_or_default();
    let expected_map: HashMap<&str, &EmbeddingExpectedDoc> = expected.iter().map(|doc| (doc.evidence_id.as_str(), doc)).collect();
    if rows.len() != expected.len() || document_count != expected.len() as i64 { return empty("stale"); }
    for (evidence_id, key, input_hash, vector_dimension, vector_json) in rows {
        if key != identity.embedding_key || vector_dimension != identity.dimension as i64 { return empty("model_changed"); }
        let Some(doc) = expected_map.get(evidence_id.as_str()) else { return empty("stale"); };
        if input_hash != doc.input_hash { return empty("corrupt"); }
        let Ok(vector) = serde_json::from_str::<Vec<f64>>(&vector_json) else { return empty("corrupt"); };
        if vector.len() != identity.dimension as usize || vector.iter().any(|value| !value.is_finite()) { return empty("corrupt"); }
        entries.push((evidence_id.clone(), input_hash.clone(), vector_json.clone()));
        vectors.insert(evidence_id, vector);
    }
    if media_embedding_signature_of(&entries) != signature { return empty("stale"); }
    EmbeddingInspection { state: "ready".into(), vectors, indexed_documents: expected.len() as u32, built_at: Some(built_at), batch_size: stored_model.as_ref().map(|model| model.batch_size), model: stored_model }
}

fn media_embedding_signature_of(entries: &[(String, String, String)]) -> String {
    use sha2::{Digest, Sha256};
    let mut sorted = entries.to_vec();
    sorted.sort_by(|a, b| a.0.cmp(&b.0));
    let mut hash = Sha256::new();
    for (evidence_id, input_hash, vector_json) in &sorted {
        hash.update(evidence_id.as_bytes()); hash.update([0u8]);
        hash.update(input_hash.as_bytes()); hash.update([0u8]);
        let digest = Sha256::digest(vector_json.as_bytes());
        let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        hash.update(hex.as_bytes()); hash.update(b"\n");
    }
    let digest = hash.finalize();
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

impl MediaCore {
    /// Search the media evidence for one asset. Lexical only when no embedding query is supplied.
    pub fn search(&self, input: MediaSearchRequest, ctx: MediaCallCtx) -> MediaResult<MediaSearchResult> {
        self.search_with_embedding(input, ctx, None)
    }

    /// Search with an optional host-supplied embedding query for hybrid/semantic ranking.
    pub fn search_with_embedding(&self, input: MediaSearchRequest, ctx: MediaCallCtx, query_embedding: Option<&SearchEmbeddingQuery>) -> MediaResult<MediaSearchResult> {
        self.check_call(&ctx)?;
        if input.media_id.is_empty() || input.media_id.len() > 128 { return Err(MediaError::invalid("mediaId must be a bounded non-empty string")); }
        self.authorize_media_operation(&ctx, &input.media_id, MediaGrantOp::Search)?;
        if input.query.is_empty() { return Err(MediaError::invalid("query must be a non-empty string")); }
        if input.query.len() > 500 { return Err(MediaError::query_too_long()); }
        let query_info = prepare_media_search_query(&input.query);
        if query_info.terms.is_empty() { return Err(MediaError::invalid("query contains no searchable terms")); }
        let requested_mode = input.mode.unwrap_or(MediaSearchMode::Hybrid);

        // Validate and normalize modality filters (transcript/speech -> speech, speaker requires alignment).
        let mut require_speaker = false;
        let mut parsed_modalities: Option<Vec<String>> = None;
        if let Some(modalities) = &input.modalities {
            if modalities.is_empty() || modalities.len() > 8 { return Err(MediaError::invalid("modalities must be a non-empty array of at most 8 search modality names")); }
            let mut normalized: Vec<String> = Vec::new();
            for raw in modalities {
                match raw.as_str() {
                    "speaker" => { require_speaker = true; if !normalized.iter().any(|m| m == "speaker") { normalized.push("speaker".into()); } }
                    "transcript" | "speech" => { if !normalized.iter().any(|m| m == "speech") { normalized.push("speech".into()); } }
                    "audio_event" | "music" => { if !normalized.iter().any(|m| m == raw) { normalized.push(raw.clone()); } }
                    "embedding" => { return Err(MediaError::new(DomainErrorCode::MediaNotImplemented, "search modality filter is not available in this build because no embedding text index is configured; no search was performed")); }
                    _ => { return Err(MediaError::invalid("modalities contains an unknown search modality")); }
                }
            }
            parsed_modalities = Some(normalized);
        }
        if let Some(speaker_id) = &input.speaker_id {
            if speaker_id.is_empty() || speaker_id.len() > 128 { return Err(MediaError::invalid("speakerId must be a non-empty string of at most 128 characters")); }
            if !is_anonymous_speaker_label(speaker_id) { return Err(MediaError::invalid("speakerId must be an anonymous label like SPEAKER_01, never a real name or identity")); }
            require_speaker = true;
        }
        let mut label_filter: Option<String> = None;
        if let Some(label) = &input.label {
            if label.is_empty() || label.len() > 128 { return Err(MediaError::invalid("label must be a non-empty string of at most 128 characters")); }
            let normalized = normalize_tag_label_key(label);
            if normalized.is_empty() { return Err(MediaError::invalid("label contains no searchable characters")); }
            label_filter = Some(normalized);
        }
        if label_filter.is_some() && parsed_modalities.is_some() && !parsed_modalities.as_ref().is_some_and(|mods| mods.iter().any(|m| m == "audio_event" || m == "music")) {
            return Err(MediaError::invalid("label filtering applies only to sound/music label evidence; include audio_event or music, or omit modalities"));
        }
        let limit = input.limit.unwrap_or(MEDIA_SEARCH_DEFAULT_ITEMS);
        if limit < 1 || limit > MEDIA_SEARCH_MAX_ITEMS { return Err(MediaError::invalid("limit must be an integer from 1 to 20")); }
        let max_chars = input.max_chars.unwrap_or(MEDIA_SEARCH_DEFAULT_MAX_CHARS);
        if max_chars < MEDIA_SEARCH_MIN_MAX_CHARS || max_chars > MEDIA_SEARCH_MAX_MAX_CHARS { return Err(MediaError::invalid("maxChars is out of range")); }

        let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
        let asset = self.get_asset(&conn, &input.media_id)?;
        let range = crate::media::resolve_range(input.range, asset.duration_ms)?;
        self.refresh_source_state(&conn, &asset.media_id)?;
        let streams = self.load_streams(&conn, &asset.media_id)?;
        let coverage_rows: Vec<CoverageRow> = self.coverage_rows(&conn, &asset.media_id)?;
        let all_evidence = index::load_search_evidence(&conn, &asset.media_id)?;

        let mut search_modalities: Vec<String>;
        if let Some(modalities) = &parsed_modalities {
            let mut scope: Vec<String> = Vec::new();
            if modalities.iter().any(|m| m == "speech" || m == "speaker") { scope.push("speech".into()); }
            for modality in modalities { if (modality == "audio_event" || modality == "music") && !scope.contains(modality) { scope.push(modality.clone()); } }
            if label_filter.is_some() {
                let tag_scope: Vec<String> = scope.iter().filter(|m| *m == "audio_event" || *m == "music").cloned().collect();
                if tag_scope.is_empty() { return Err(MediaError::invalid("label filtering applies only to sound/music label evidence; include audio_event or music, or omit modalities")); }
                search_modalities = tag_scope;
            } else { search_modalities = scope; }
        } else if label_filter.is_some() {
            search_modalities = vec!["audio_event".into(), "music".into()];
        } else {
            let mut default_scope = vec!["speech".to_string()];
            let has_tag = coverage_rows.iter().any(is_tag_coverage_row) || all_evidence.iter().any(is_tag_label_row);
            if has_tag { default_scope.push("audio_event".into()); default_scope.push("music".into()); }
            search_modalities = default_scope;
        }
        if require_speaker && label_filter.is_none() { search_modalities = vec!["speech".into()]; }

        // Expected docs + derived FTS index (rebuildable, never touches authoritative evidence).
        let expected: Vec<SearchDoc> = expected_search_docs(&conn, &asset.media_id)?;
        let inspection = inspect_search_index_state(&conn, &asset.media_id, &expected);
        let mut index_info: MediaSearchIndexInfo;
        if inspection.state == SearchIndexState::Ready && inspection.meta.is_some() {
            index_info = search_index_info("ready", false, None, expected.len() as u32, inspection.meta.as_ref().map(|meta| meta.built_at.clone()));
        } else {
            let reason = match inspection.state {
                SearchIndexState::Missing => "missing".to_string(),
                SearchIndexState::Stale => if inspection.reason.as_deref() == Some("index-version-mismatch") { "version_mismatch".to_string() } else { "stale".to_string() },
                _ => "corrupt".to_string(),
            };
            let built_at = self.now();
            if rebuild_search_index_now(&conn, &asset.media_id, &expected, &built_at).is_err() { return Err(MediaError::search_index_unavailable()); }
            index_info = search_index_info("rebuilt", true, Some(reason), expected.len() as u32, Some(built_at));
        }
        let mut candidate_ids = match search_fts_candidates(&conn, &asset.media_id, &query_info.fts_expression) {
            Ok(ids) => ids,
            Err(_) => {
                let built_at = self.now();
                if rebuild_search_index_now(&conn, &asset.media_id, &expected, &built_at).is_err() { return Err(MediaError::search_index_unavailable()); }
                index_info = search_index_info("rebuilt", true, Some("corrupt".into()), expected.len() as u32, Some(built_at));
                match search_fts_candidates(&conn, &asset.media_id, &query_info.fts_expression) { Ok(ids) => ids, Err(_) => return Err(MediaError::search_index_unavailable()) }
            }
        };
        candidate_ids.retain(|id| !id.is_empty());

        let searchable_by_id: HashMap<&str, &SearchDoc> = expected.iter().map(|doc| (doc.evidence_id.as_str(), doc)).collect();
        let evidence_by_id: HashMap<&str, &SearchEvidenceRow> = all_evidence.iter().map(|row| (row.evidence_id.as_str(), row)).collect();
        let streams_by_id: HashMap<&str, &crate::media::types::StoredStream> = streams.iter().map(|stream| (stream.stream_id.as_str(), stream)).collect();
        let speaker_annotations = latest_speaker_annotations(&conn, &asset.media_id);
        let annotation_for = |evidence_id: &str| speaker_annotations.get(evidence_id).cloned().unwrap_or_else(not_analyzed_annotation);

        let in_structured_scope = |row: &SearchEvidenceRow| -> bool {
            if row.timing_kind != "interval" { return false; }
            let (Some(start), Some(end)) = (row.start_ms, row.end_ms) else { return false; };
            if !(start < range.end_ms && end > range.start_ms) { return false; }
            let is_label = is_tag_label_row(row);
            let is_transcript = row.modality == "speech" && row.kind == "transcript";
            if !is_label && !is_transcript { return false; }
            if is_label {
                if !search_modalities.iter().any(|m| m == &row.modality) { return false; }
                if require_speaker { return false; }
                if let Some(label_filter) = &label_filter {
                    let payload: Value = serde_json::from_str(&row.payload_json).unwrap_or(Value::Null);
                    let raw_label = payload.get("rawLabel").and_then(Value::as_str).or_else(|| payload.get("label").and_then(Value::as_str)).unwrap_or("");
                    if normalize_tag_label_key(raw_label) != *label_filter { return false; }
                }
                return true;
            }
            if !search_modalities.iter().any(|m| m == "speech") { return false; }
            if require_speaker {
                let annotation = annotation_for(&row.evidence_id);
                if annotation.status != "assigned" { return false; }
                if let Some(speaker_id) = &input.speaker_id { if annotation.speaker_id.as_deref() != Some(speaker_id.as_str()) { return false; } }
            }
            true
        };

        let mut lexical_hits: Vec<MediaSearchHit> = Vec::new();
        for evidence_id in &candidate_ids {
            let Some(doc) = searchable_by_id.get(evidence_id.as_str()) else { continue; };
            let Some(row) = evidence_by_id.get(evidence_id.as_str()) else { continue; };
            if !in_structured_scope(row) { continue; }
            let Some(stream) = streams_by_id.get(row.stream_id.as_str()) else { continue; };
            let (Some(row_start), Some(row_end)) = (row.start_ms, row.end_ms) else { continue; };
            let Some(scored) = score_media_search_text(&doc.text, &query_info) else { continue; };
            if scored.matched_term_count == 0 { continue; }
            let is_label = is_tag_label_row(row);
            let annotation = annotation_for(&row.evidence_id);
            let label = if is_label {
                let payload: Value = serde_json::from_str(&row.payload_json).unwrap_or(Value::Null);
                payload.get("rawLabel").and_then(Value::as_str).or_else(|| payload.get("label").and_then(Value::as_str)).map(str::to_string)
            } else { None };
            lexical_hits.push(MediaSearchHit {
                evidence_id: row.evidence_id.clone(),
                modality: row.modality.clone(),
                stream_id: Some(row.stream_id.clone()),
                start_ms: row_start as u64,
                end_ms: row_end as u64,
                text: scored.excerpt.clone(),
                score: scored.score,
                speaker_id: annotation.speaker_id.clone(),
                label,
                kind: Some(row.kind.clone()),
                stream_index: Some(stream.stream_index),
                excerpt_truncated: Some(scored.excerpt_truncated),
                match_reason: Some(if is_label { format!("analyzer label {}", scored.match_reason) } else { scored.match_reason.clone() }),
                matched_terms: Some(scored.matched_terms.clone()),
                matched_term_count: Some(scored.matched_term_count as u32),
                phrase_match: Some(scored.phrase_match),
                lexical_score: Some(scored.score),
                semantic_score: None,
                semantic_cosine: None,
                basis: Some(row.basis.clone()),
                confidence: Some(row.confidence),
                created_at: Some(row.created_at.clone()),
                speaker: Some(annotation),
            });
        }
        let lexical_candidates = lexical_hits.len() as u32;

        // Optional semantic stage (host supplies the query embedding + identity; no model call here).
        let mut effective_mode = requested_mode;
        let mut degraded_reasons: Vec<String> = Vec::new();
        let mut embedding_identity: Option<MediaEmbeddingModelInfo> = None;
        let mut embedding_index_info: Option<MediaEmbeddingIndexInfo> = None;
        let mut semantic_vectors: Option<HashMap<String, Vec<f64>>> = None;
        let mut query_vector: Option<Vec<f64>> = None;
        let mut semantic_candidates = 0u32;

        if requested_mode != MediaSearchMode::Lexical {
            match query_embedding {
                None => { effective_mode = MediaSearchMode::Lexical; degraded_reasons.push("embedding_not_configured".into()); }
                Some(query) => {
                    let identity = &query.model;
                    let computed_key = media_embedding_identity_key(identity);
                    if identity.embedding_key != computed_key {
                        effective_mode = MediaSearchMode::Lexical; degraded_reasons.push("embedding_invalid_output".into());
                    } else if query.query_vector.len() != identity.dimension as usize || query.query_vector.iter().any(|value| !value.is_finite()) {
                        effective_mode = MediaSearchMode::Lexical; degraded_reasons.push("embedding_invalid_output".into());
                    } else {
                        let expected_docs: Vec<EmbeddingExpectedDoc> = all_evidence.iter().filter_map(embedding_doc_from_evidence).collect();
                        let inspection = inspect_embedding_index(&conn, &asset.media_id, &expected_docs, identity);
                        if inspection.state == "ready" {
                            embedding_identity = Some(identity.clone());
                            embedding_index_info = Some(MediaEmbeddingIndexInfo {
                                index_id: embedding::MEDIA_EMBEDDING_INDEX_ID.into(), index_version: embedding::MEDIA_EMBEDDING_INDEX_VERSION.into(), schema_version: embedding::MEDIA_EMBEDDING_INDEX_SCHEMA_VERSION as u32,
                                embedding_key: identity.embedding_key.clone(), state: "ready".into(), rebuilt: false, rebuild_reason: None,
                                expected_documents: expected_docs.len() as u32, indexed_documents: inspection.indexed_documents, embedded_now: 0, reused_documents: inspection.indexed_documents,
                                batch_size: inspection.batch_size, built_at: inspection.built_at.clone(), model: inspection.model.clone(),
                            });
                            semantic_vectors = Some(inspection.vectors);
                            query_vector = Some(query.query_vector.clone());
                        } else {
                            effective_mode = MediaSearchMode::Lexical;
                            degraded_reasons.push("embedding_index_unavailable".into());
                            embedding_identity = Some(identity.clone());
                            embedding_index_info = Some(MediaEmbeddingIndexInfo {
                                index_id: embedding::MEDIA_EMBEDDING_INDEX_ID.into(), index_version: embedding::MEDIA_EMBEDDING_INDEX_VERSION.into(), schema_version: embedding::MEDIA_EMBEDDING_INDEX_SCHEMA_VERSION as u32,
                                embedding_key: identity.embedding_key.clone(), state: "unavailable".into(), rebuilt: false,
                                rebuild_reason: Some(inspection.state.clone()), expected_documents: expected_docs.len() as u32, indexed_documents: inspection.indexed_documents,
                                embedded_now: 0, reused_documents: 0, batch_size: inspection.batch_size, built_at: inspection.built_at.clone(), model: inspection.model.clone(),
                            });
                        }
                    }
                }
            }
        }

        let semantic_active = effective_mode != MediaSearchMode::Lexical && semantic_vectors.is_some() && query_vector.is_some() && degraded_reasons.is_empty();
        let mut scored: Vec<MediaSearchHit>;
        if semantic_active {
            let min_cosine = embedding::MEDIA_SEARCH_MIN_COSINE;
            let semantic_weight = embedding::MEDIA_SEARCH_SEMANTIC_WEIGHT;
            let lexical_weight = 1.0 - semantic_weight;
            let mut semantic_scored: HashMap<String, (f64, f64)> = HashMap::new();
            for row in all_evidence.iter() {
                let Some(doc) = embedding_doc_from_evidence(row) else { continue; };
                if !in_structured_scope(row) { continue; }
                let Some(vector) = semantic_vectors.as_ref().unwrap().get(&doc.evidence_id) else { continue; };
                let cosine = media_embedding_cosine(query_vector.as_ref().unwrap(), vector);
                if !cosine.is_finite() || cosine < min_cosine { continue; }
                let normalized = ((cosine + 1.0) / 2.0).clamp(0.0, 1.0);
                semantic_scored.insert(doc.evidence_id.clone(), (cosine, normalized));
            }
            semantic_candidates = semantic_scored.len() as u32;
            let mut merged: BTreeMap<String, MediaSearchHit> = BTreeMap::new();
            if effective_mode == MediaSearchMode::Hybrid {
                for hit in &lexical_hits { merged.insert(hit.evidence_id.clone(), hit.clone()); }
            }
            for (evidence_id, (cosine, normalized)) in &semantic_scored {
                let Some(row) = evidence_by_id.get(evidence_id.as_str()) else { continue; };
                let Some(stream) = streams_by_id.get(row.stream_id.as_str()) else { continue; };
                let (Some(start), Some(end)) = (row.start_ms, row.end_ms) else { continue; };
                let annotation = annotation_for(&row.evidence_id);
                let lexical = lexical_hits.iter().find(|hit| hit.evidence_id == *evidence_id);
                let Some(doc) = embedding_doc_from_evidence(row) else { continue; };
                let (base_excerpt, base_truncated) = bounded_semantic_excerpt(&doc.text);
                let semantic_score = round6(*normalized);
                let semantic_cosine = round6(*cosine);
                let (score, match_reason) = if effective_mode == MediaSearchMode::Semantic {
                    let mut reason = format!("semantic similarity; cosine {:.6} (threshold {})", semantic_cosine, min_cosine);
                    if let Some(lex) = lexical { reason.push_str(&format!("; also lexical {}", lex.match_reason.clone().unwrap_or_default())); }
                    (semantic_score, reason)
                } else if let Some(lex) = lexical {
                    (round6(lexical_weight * lex.score + semantic_weight * normalized), format!("hybrid; lexical {}; semantic cosine {:.6}", lex.match_reason.clone().unwrap_or_default(), semantic_cosine))
                } else {
                    (round6(semantic_weight * normalized), format!("hybrid semantic only; cosine {:.6} (no lexical term match)", semantic_cosine))
                };
                let base = lexical.cloned().unwrap_or(MediaSearchHit {
                    evidence_id: row.evidence_id.clone(), modality: row.modality.clone(), stream_id: Some(row.stream_id.clone()), start_ms: start as u64, end_ms: end as u64,
                    text: base_excerpt.clone(), score: 0.0, speaker_id: annotation.speaker_id.clone(), label: None, kind: Some(row.kind.clone()), stream_index: Some(stream.stream_index),
                    excerpt_truncated: Some(base_truncated), match_reason: Some("semantic similarity".into()), matched_terms: Some(vec![]), matched_term_count: Some(0), phrase_match: Some(false),
                    lexical_score: None, semantic_score: None, semantic_cosine: None, basis: Some(row.basis.clone()), confidence: Some(row.confidence), created_at: Some(row.created_at.clone()), speaker: Some(annotation.clone()),
                });
                merged.insert(evidence_id.clone(), MediaSearchHit { score, match_reason: Some(match_reason), text: excerpt_for_lexical(&base, lexical), matched_terms: lexical.and_then(|l| l.matched_terms.clone()).or(Some(vec![])), matched_term_count: lexical.and_then(|l| l.matched_term_count).or(Some(0)), phrase_match: lexical.and_then(|l| l.phrase_match).or(Some(false)), lexical_score: lexical.map(|l| l.score), semantic_score: Some(semantic_score), semantic_cosine: Some(semantic_cosine), speaker: Some(annotation), ..base });
            }
            if effective_mode == MediaSearchMode::Hybrid {
                for hit in &lexical_hits {
                    if semantic_scored.contains_key(&hit.evidence_id) { continue; }
                    let mut adjusted = hit.clone();
                    adjusted.score = round6(lexical_weight * hit.score);
                    adjusted.match_reason = Some(format!("hybrid; lexical {}; semantic below threshold or no vector contribution", hit.match_reason.clone().unwrap_or_default()));
                    adjusted.lexical_score = Some(hit.score);
                    adjusted.semantic_score = None;
                    adjusted.semantic_cosine = None;
                    merged.insert(hit.evidence_id.clone(), adjusted);
                }
            }
            scored = merged.into_values().collect();
            scored.sort_by(compare_media_search_hits);
        } else {
            scored = lexical_hits.clone();
            scored.sort_by(compare_media_search_hits);
        }

        let total = scored.len() as u32;
        let mut hits: Vec<MediaSearchHit> = Vec::new();
        let mut used_chars: u32 = 0;
        for hit in &scored {
            if hits.len() as u32 >= limit { break; }
            let remaining = max_chars.saturating_sub(used_chars);
            if remaining == 0 { break; }
            let excerpt_len = hit.text.encode_utf16().count() as u32;
            if excerpt_len > remaining { break; }
            if excerpt_len == 0 { break; }
            hits.push(hit.clone());
            used_chars += excerpt_len;
        }
        let truncated = (hits.len() as u32) < total;
        let searchable_in_range: Vec<&SearchEvidenceRow> = all_evidence.iter().filter(|row| search_modalities.iter().any(|m| m == &row.modality)
            && row.start_ms.is_some() && row.end_ms.is_some() && row.start_ms.unwrap() < range.end_ms && row.end_ms.unwrap() > range.start_ms).collect();
        let coverage = build_search_coverage(&streams, &coverage_rows, &search_modalities, range, &searchable_in_range);
        let speaker_coverage = if require_speaker {
            let speaker_rows: Vec<CoverageRow> = coverage_rows.iter().filter(|row| row.modality == "speaker").cloned().collect();
            Some(build_speaker_search_coverage(&streams, &speaker_rows, range, &all_evidence))
        } else { None };
        let mut speaker_coverage_statement: Option<String> = None;
        if let Some(sc) = &speaker_coverage {
            speaker_coverage_statement = Some(if !hits.is_empty() {
                if sc.complete { "Returned hits have a non-conflicting anonymous speaker alignment; speaker coverage of the requested range is complete. Unassigned or conflicting transcripts are never attributed.".into() }
                else { "Returned hits have a non-conflicting anonymous speaker alignment; speaker coverage of the requested range is incomplete, so uncovered ranges cannot be attributed.".into() }
            } else if sc.complete {
                "No hits for this anonymous-speaker filter in indexed scope. Speaker coverage is complete, but unassigned or conflicting transcripts remain unattributed by design; this is not proof that the speaker never spoke.".into()
            } else {
                "No hits for this anonymous-speaker filter in indexed scope. Speaker coverage of the requested range is incomplete: unassigned, conflicting or uncovered ranges remain unknown and were not attributed.".into()
            });
        };
        let has_audio = streams.iter().any(|stream| stream.kind == "audio");
        let ranking_label = match effective_mode { MediaSearchMode::Hybrid => "lexical+semantic", MediaSearchMode::Semantic => "semantic", MediaSearchMode::Lexical => "lexical" };
        let speech_only_scope = search_modalities.len() == 1 && search_modalities[0] == "speech";
        let scope_word = if speech_only_scope { "speech analysis".to_string() } else { format!("the searched modalities ({})", search_modalities.join(", ")) };
        let item_word = if speech_only_scope { "indexed transcript item(s)" } else { "indexed item(s) (transcript and/or analyzer labels)" };
        let coverage_statement: String;
        if hits.is_empty() {
            if !has_audio { coverage_statement = "No hits in indexed scope. This media has no audio stream with coverage in the searched modalities to search; no claim is made about other modalities.".into(); }
            else if !coverage.complete { coverage_statement = "No hits in indexed scope. Coverage of the requested range is incomplete: uncovered ranges remain unknown; this is not evidence that nothing occurred.".into(); }
            else if effective_mode == MediaSearchMode::Lexical && speech_only_scope { coverage_statement = "No hits in indexed scope. Coverage of the requested range is complete for speech analysis; this is only a lexical result over indexed transcript text, not proof that a topic was never mentioned.".into(); }
            else if effective_mode == MediaSearchMode::Lexical { coverage_statement = format!("No hits in indexed scope. Coverage of the requested range is complete for {scope_word}; this is only a lexical result over indexed transcript and label text, not proof that a topic, sound or music was absent."); }
            else { coverage_statement = format!("No hits in indexed scope. Coverage of the requested range is complete for {scope_word}; this is only a {ranking_label} result over indexed evidence, not proof that a topic was never mentioned."); }
        } else if !coverage.complete {
            coverage_statement = if effective_mode == MediaSearchMode::Lexical {
                format!("Returned {} of {} matching {}. Coverage of the requested range is incomplete; uncovered ranges remain unknown.", hits.len(), total, item_word)
            } else {
                format!("Returned {} of {} matching indexed evidence item(s) using {} ranking. Coverage of the requested range is incomplete; uncovered ranges remain unknown.", hits.len(), total, ranking_label)
            };
        } else {
            coverage_statement = if effective_mode == MediaSearchMode::Lexical {
                format!("Returned {} of {} matching {}. Coverage of the requested range is complete for {}.", hits.len(), total, item_word, scope_word)
            } else {
                format!("Returned {} of {} matching indexed evidence item(s) using {} ranking. Coverage of the requested range is complete for {}.", hits.len(), total, ranking_label, scope_word)
            };
        }
        let weights = if semantic_active { Some(if effective_mode == MediaSearchMode::Semantic { MediaSearchWeights { lexical: 0.0, semantic: 1.0 } } else { MediaSearchWeights { lexical: 1.0 - embedding::MEDIA_SEARCH_SEMANTIC_WEIGHT, semantic: embedding::MEDIA_SEARCH_SEMANTIC_WEIGHT } }) } else { None };
        let degraded = !degraded_reasons.is_empty();
        let retrieval = MediaSearchRetrieval {
            requested_mode, effective_mode, degraded, degraded_reasons: degraded_reasons.clone(),
            query_embedded: query_vector.is_some() && semantic_active,
            lexical_candidates, semantic_candidates: if semantic_active { semantic_candidates } else { 0 },
            merged_candidates: scored.len() as u32, weights, min_cosine: if semantic_active { Some(embedding::MEDIA_SEARCH_MIN_COSINE) } else { None },
            embedding: embedding_identity.clone(), embedding_index: embedding_index_info.clone(),
            note: if degraded { format!("Semantic ranking was unavailable ({}); existing lexical search was retained and this result is lexical-only.", degraded_reasons.join(", ")) }
                else if requested_mode == MediaSearchMode::Lexical { "Lexical ranking requested; the embedding index was not consulted.".into() }
                else { "Local semantic similarity was combined with lexical matches using the recorded weights and threshold; no query or evidence text left the machine.".into() },
        };
        let requested = MediaSearchRequested { media_id: input.media_id.clone(), query: input.query.clone(), range, modalities: parsed_modalities.clone(), speaker_id: input.speaker_id.clone(), label: input.label.clone(), limit, max_chars, mode: requested_mode };
        let continuation = if truncated { Some(format!("Result is bounded to {} of {} matching hit(s). Narrow startMs/endMs or raise limit/maxChars to see more; hits are ranked by score, not by time.", hits.len(), total)) } else { None };
        let coverage_unknown = !coverage.complete || speaker_coverage.as_ref().is_some_and(|sc| !sc.complete);
        let returned = hits.len() as u32;
        let result = MediaSearchResult {
            media_id: asset.media_id.clone(),
            status: if hits.is_empty() { MediaSearchStatus::NoHits } else { MediaSearchStatus::Ok },
            hits, total, returned, truncated, effective_mode, degraded: degraded_reasons, notice: MEDIA_SEARCH_NOTICE.into(),
            duration_ms: Some(asset.duration_ms as u64), range: Some(range), continuation,
            limits: Some(MediaSearchLimits { items: limit, default_items: MEDIA_SEARCH_DEFAULT_ITEMS, max_items: MEDIA_SEARCH_MAX_ITEMS, max_chars, used_chars, excerpt_max_chars: MEDIA_SEARCH_EXCERPT_MAX_CHARS }),
            requested: Some(requested), coverage: Some(coverage.clone()), coverage_statement: Some(coverage_statement), coverage_unknown: Some(coverage_unknown),
            speaker_coverage, speaker_coverage_statement, index: Some(index_info), retrieval: Some(retrieval), embedding_index: embedding_index_info,
        };
        self.check_call(&ctx)?;
        Ok(result)
    }
}

fn excerpt_for_lexical(base: &MediaSearchHit, lexical: Option<&MediaSearchHit>) -> String {
    match lexical { Some(hit) => hit.text.clone(), None => base.text.clone() }
}

fn search_index_info(state: &str, rebuilt: bool, rebuild_reason: Option<String>, indexed_documents: u32, built_at: Option<String>) -> MediaSearchIndexInfo {
    MediaSearchIndexInfo {
        builder_id: MEDIA_SEARCH_INDEX_ID.into(), builder_version: MEDIA_SEARCH_INDEX_VERSION.into(), schema_version: MEDIA_SEARCH_INDEX_SCHEMA_VERSION as u32,
        tokenizer_id: MEDIA_SEARCH_TOKENIZER_ID.into(), tokenizer_version: MEDIA_SEARCH_TOKENIZER_VERSION.into(), model: None,
        state: state.into(), rebuilt, rebuild_reason, indexed_documents, built_at,
    }
}


#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchIndexStatus {
    pub media_id: String,
    pub state: String,
    pub ready: bool,
    pub rebuild_required: bool,
    pub rebuilt: bool,
    pub expected_documents: u32,
    pub indexed_documents: u32,
    pub indexed_evidence_ids: Vec<String>,
    pub builder_id: String,
    pub builder_version: String,
    pub schema_version: u32,
    pub tokenizer_id: String,
    pub tokenizer_version: String,
    pub model: Option<String>,
    pub built_at: Option<String>,
    pub reason: Option<String>,
}

pub fn search_index_status_for(conn: &Connection, media_id: &str) -> MediaResult<SearchIndexStatus> {
    let expected = expected_search_docs(conn, media_id)?;
    let inspection = inspect_search_index_state(conn, media_id, &expected);
    Ok(SearchIndexStatus {
        media_id: media_id.to_string(), state: inspection.state.as_str().to_string(), ready: inspection.state == SearchIndexState::Ready,
        rebuild_required: inspection.state != SearchIndexState::Ready, rebuilt: false,
        expected_documents: expected.len() as u32, indexed_documents: inspection.stored_docs.len() as u32,
        indexed_evidence_ids: inspection.stored_docs.iter().map(|doc| doc.evidence_id.clone()).collect(),
        builder_id: MEDIA_SEARCH_INDEX_ID.into(), builder_version: MEDIA_SEARCH_INDEX_VERSION.into(), schema_version: MEDIA_SEARCH_INDEX_SCHEMA_VERSION as u32,
        tokenizer_id: MEDIA_SEARCH_TOKENIZER_ID.into(), tokenizer_version: MEDIA_SEARCH_TOKENIZER_VERSION.into(), model: None,
        built_at: inspection.meta.as_ref().map(|meta| meta.built_at.clone()), reason: inspection.reason.clone(),
    })
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchConsistencyReport {
    pub ok: bool,
    pub healthy: bool,
    pub assets_checked: u32,
    pub search_checked: u32,
    pub search_ready: u32,
    pub search_rebuild_required: u32,
    pub issues: Vec<String>,
    pub rebuilt_indexes: Vec<String>,
    pub removed_orphan_rows: u32,
}

fn all_asset_ids(conn: &Connection) -> MediaResult<Vec<String>> {
    let mut stmt = conn.prepare("SELECT media_id FROM media_assets ORDER BY media_id").map_err(|_| MediaError::storage())?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0)).map_err(|_| MediaError::storage())?;
    Ok(rows.filter_map(std::result::Result::ok).collect())
}

fn orphan_search_media_ids(conn: &Connection) -> Vec<String> {
    let mut known: std::collections::HashSet<String> = std::collections::HashSet::new();
    if let Ok(mut stmt) = conn.prepare("SELECT media_id FROM media_assets") {
        if let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(0)) { for id in rows.filter_map(std::result::Result::ok) { known.insert(id); } }
    }
    let mut ids: Vec<String> = Vec::new();
    for sql in ["SELECT DISTINCT media_id FROM media_search_fts", "SELECT media_id FROM media_search_index_meta"] {
        if let Ok(mut stmt) = conn.prepare(sql) {
            if let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(0)) {
                for id in rows.filter_map(std::result::Result::ok) { if !known.contains(&id) && !ids.contains(&id) { ids.push(id); } }
            }
        }
    }
    ids
}

impl MediaCore {
    pub fn search_index_status(&self, media_id: &str) -> MediaResult<SearchIndexStatus> {
        let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
        self.get_asset(&conn, media_id)?;
        search_index_status_for(&conn, media_id)
    }

    pub fn rebuild_search_index(&self, media_id: &str) -> MediaResult<SearchIndexStatus> {
        let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
        self.get_asset(&conn, media_id)?;
        let expected = expected_search_docs(&conn, media_id)?;
        let built_at = self.now();
        rebuild_search_index_now(&conn, media_id, &expected, &built_at)?;
        let mut status = search_index_status_for(&conn, media_id)?;
        status.rebuilt = true;
        Ok(status)
    }

    pub fn drop_search_index(&self, media_id: &str) -> MediaResult<bool> {
        let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
        self.get_asset(&conn, media_id)?;
        index::drop_search_index_now(&conn, media_id)
    }

    /// Read-only consistency report for derived search indexes (authoritative evidence is never touched).
    pub fn search_consistency_check(&self) -> MediaResult<SearchConsistencyReport> {
        let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
        let assets = all_asset_ids(&conn)?;
        let mut issues: Vec<String> = Vec::new();
        let mut checked = 0u32; let mut ready = 0u32; let mut rebuild_required = 0u32;
        for asset_id in &assets {
            let expected = expected_search_docs(&conn, asset_id)?;
            let inspection = inspect_search_index_state(&conn, asset_id, &expected);
            checked += 1;
            if inspection.state == SearchIndexState::Ready || expected.is_empty() { ready += 1; }
            else { rebuild_required += 1; issues.push(format!("search_index_{}", inspection.state.as_str())); }
        }
        if !orphan_search_media_ids(&conn).is_empty() { issues.push("orphan_search_index_rows".into()); }
        Ok(SearchConsistencyReport { ok: true, healthy: issues.is_empty(), assets_checked: assets.len() as u32, search_checked: checked, search_ready: ready, search_rebuild_required: rebuild_required, issues, rebuilt_indexes: vec![], removed_orphan_rows: 0 })
    }

    /// Repair derived search indexes from authoritative evidence; drop orphan derived rows.
    pub fn search_consistency_repair(&self) -> MediaResult<SearchConsistencyReport> {
        let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
        let assets = all_asset_ids(&conn)?;
        let mut rebuilt: Vec<String> = Vec::new();
        let mut removed = 0u32;
        for orphan in orphan_search_media_ids(&conn) {
            removed += conn.execute("DELETE FROM media_search_fts WHERE media_id=?1", [&orphan]).map(|n| n as u32).unwrap_or(0);
            removed += conn.execute("DELETE FROM media_search_index_meta WHERE media_id=?1", [&orphan]).map(|n| n as u32).unwrap_or(0);
        }
        for asset_id in &assets {
            let expected = expected_search_docs(&conn, asset_id)?;
            let inspection = inspect_search_index_state(&conn, asset_id, &expected);
            if inspection.state != SearchIndexState::Ready && !expected.is_empty() {
                let built_at = self.now();
                if rebuild_search_index_now(&conn, asset_id, &expected, &built_at).is_ok() { rebuilt.push(asset_id.clone()); }
            }
        }
        let report = self.search_consistency_check_locked(&conn, &assets)?;
        Ok(SearchConsistencyReport { rebuilt_indexes: rebuilt, removed_orphan_rows: removed, ..report })
    }

    fn search_consistency_check_locked(&self, conn: &Connection, assets: &[String]) -> MediaResult<SearchConsistencyReport> {
        let mut issues: Vec<String> = Vec::new();
        let mut checked = 0u32; let mut ready = 0u32; let mut rebuild_required = 0u32;
        for asset_id in assets {
            let expected = expected_search_docs(conn, asset_id)?;
            let inspection = inspect_search_index_state(conn, asset_id, &expected);
            checked += 1;
            if inspection.state == SearchIndexState::Ready || expected.is_empty() { ready += 1; }
            else { rebuild_required += 1; issues.push(format!("search_index_{}", inspection.state.as_str())); }
        }
        if !orphan_search_media_ids(conn).is_empty() { issues.push("orphan_search_index_rows".into()); }
        Ok(SearchConsistencyReport { ok: true, healthy: issues.is_empty(), assets_checked: assets.len() as u32, search_checked: checked, search_ready: ready, search_rebuild_required: rebuild_required, issues, rebuilt_indexes: vec![], removed_orphan_rows: 0 })
    }
}

impl MediaCore {
    /// Store host-provided text embeddings for the expected embedding documents of one asset.
    /// Vectors are strictly keyed by the full embedding identity: a different model, dimension,
    /// text version, dtype, provider or backend is a different (never mixed) vector space.
    pub fn put_embedding_vectors(&self, media_id: &str, model: &MediaEmbeddingModelInfo, vectors: &[(String, Vec<f64>)]) -> MediaResult<MediaEmbeddingIndexInfo> {
        let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
        self.get_asset(&conn, media_id)?;
        if model.dimension == 0 { return Err(MediaError::invalid("embedding model dimension must be positive")); }
        if model.embedding_key != media_embedding_identity_key(model) { return Err(MediaError::invalid("embedding identity key does not match the declared model identity")); }
        let all_evidence = index::load_search_evidence(&conn, media_id)?;
        let expected: Vec<EmbeddingExpectedDoc> = all_evidence.iter().filter_map(embedding_doc_from_evidence).collect();
        let mut provided: HashMap<&str, &Vec<f64>> = HashMap::new();
        for (evidence_id, vector) in vectors { provided.insert(evidence_id.as_str(), vector); }
        if provided.len() != expected.len() { return Err(MediaError::invalid("embedding vectors must cover exactly the expected embedding documents")); }
        let mut entries: Vec<(String, String, String)> = Vec::new();
        let mut rows: Vec<(String, String, String, String)> = Vec::new();
        for doc in &expected {
            let Some(vector) = provided.get(doc.evidence_id.as_str()) else { return Err(MediaError::invalid("embedding vectors must cover exactly the expected embedding documents")); };
            if vector.len() != model.dimension as usize || vector.iter().any(|value| !value.is_finite()) { return Err(MediaError::invalid("embedding vector does not match the declared dimension")); }
            let vector_json = serde_json::to_string(vector).map_err(|_| MediaError::invalid("embedding vector could not be encoded"))?;
            entries.push((doc.evidence_id.clone(), doc.input_hash.clone(), vector_json.clone()));
            rows.push((doc.evidence_id.clone(), doc.input_hash.clone(), vector_json, doc.text.clone()));
        }
        let signature = media_embedding_signature_of(&entries);
        let built_at = self.now();
        let model_json = serde_json::to_string(model).map_err(|_| MediaError::invalid("embedding model identity could not be encoded"))?;
        let tx = conn.unchecked_transaction().map_err(|_| MediaError::write_failed())?;
        tx.execute("DELETE FROM media_embedding_vectors WHERE media_id=?1", [media_id]).map_err(|_| MediaError::write_failed())?;
        tx.execute("DELETE FROM media_embedding_index_meta WHERE media_id=?1", [media_id]).map_err(|_| MediaError::write_failed())?;
        for (evidence_id, input_hash, vector_json, _) in &rows {
            tx.execute("INSERT INTO media_embedding_vectors(media_id, evidence_id, embedding_key, input_kind, input_hash, text_version, dimension, batch_size, vector_json, created_at) VALUES (?1,?2,?3,'text',?4,?5,?6,?7,?8,?9)",
                rusqlite::params![media_id, evidence_id, model.embedding_key, input_hash, model.text_version, model.dimension as i64, model.batch_size as i64, vector_json, built_at]).map_err(|_| MediaError::write_failed())?;
        }
        tx.execute("INSERT INTO media_embedding_index_meta(media_id, index_id, index_version, schema_version, embedding_key, model_json, dimension, text_version, dtype, provider, backend, batch_size, document_count, signature, built_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)",
            rusqlite::params![media_id, embedding::MEDIA_EMBEDDING_INDEX_ID, embedding::MEDIA_EMBEDDING_INDEX_VERSION, embedding::MEDIA_EMBEDDING_INDEX_SCHEMA_VERSION, model.embedding_key, model_json, model.dimension as i64, model.text_version, model.dtype, model.provider, model.backend, model.batch_size as i64, expected.len() as i64, signature, built_at]).map_err(|_| MediaError::write_failed())?;
        tx.commit().map_err(|_| MediaError::write_failed())?;
        Ok(MediaEmbeddingIndexInfo { index_id: embedding::MEDIA_EMBEDDING_INDEX_ID.into(), index_version: embedding::MEDIA_EMBEDDING_INDEX_VERSION.into(), schema_version: embedding::MEDIA_EMBEDDING_INDEX_SCHEMA_VERSION as u32, embedding_key: model.embedding_key.clone(), state: "ready".into(), rebuilt: true, rebuild_reason: None, expected_documents: expected.len() as u32, indexed_documents: expected.len() as u32, embedded_now: expected.len() as u32, reused_documents: 0, batch_size: Some(model.batch_size), built_at: Some(built_at), model: Some(model.clone()) })
    }

    pub fn drop_embedding_index(&self, media_id: &str) -> MediaResult<bool> {
        let conn = self.conn.lock().map_err(|_| MediaError::storage())?;
        self.get_asset(&conn, media_id)?;
        let vectors = conn.execute("DELETE FROM media_embedding_vectors WHERE media_id=?1", [media_id]).map_err(|_| MediaError::storage())?;
        let meta = conn.execute("DELETE FROM media_embedding_index_meta WHERE media_id=?1", [media_id]).map_err(|_| MediaError::storage())?;
        Ok(vectors > 0 || meta > 0)
    }
}

/// Sorted (evidence_id, text) embedding documents for one asset. The embedding index is derived
/// and never touches authoritative evidence.
pub(crate) fn expected_embedding_texts(conn: &Connection, media_id: &str) -> MediaResult<Vec<(String, String)>> {
    let rows = index::load_search_evidence(conn, media_id)?;
    let mut docs: Vec<(String, String)> = rows.iter().filter_map(|row| embedding_doc_from_evidence(row).map(|doc| (doc.evidence_id, doc.text))).collect();
    docs.sort_by(|left, right| left.0.cmp(&right.0));
    Ok(docs)
}

impl MediaCore {
    /// Hybrid/semantic search with a host-generated query embedding when an explicit host inference
    /// port is configured. No port leaves the existing lexical degradation unchanged; a configured
    /// port that fails or returns an invalid embedding fails explicitly instead of pretending success.
    pub fn search_with_host_embedding(&self, input: MediaSearchRequest, ctx: MediaCallCtx) -> MediaResult<MediaSearchResult> {
        self.check_call(&ctx)?;
        self.authorize_media_operation(&ctx, &input.media_id, MediaGrantOp::Search)?;
        let requested_mode = input.mode.unwrap_or(MediaSearchMode::Hybrid);
        if requested_mode == MediaSearchMode::Lexical { return self.search_with_embedding(input, ctx, None); }
        let Some(port) = self.host_infer.clone().filter(|port| port.supports(HostInferOperation::Embed)) else { return self.search_with_embedding(input, ctx, None); };
        if input.query.is_empty() || input.query.len() > 500 { return self.search_with_embedding(input, ctx, None); }
        // Query embedding cache: keyed by the media's current embedding index identity + query text,
        // so rebuilding the index under a different model identity invalidates it naturally.
        let index_key: Option<String> = { let conn = self.conn.lock().map_err(|_| MediaError::storage())?; conn.query_row("SELECT embedding_key FROM media_embedding_index_meta WHERE media_id=?1", [&input.media_id], |row| row.get(0)).optional().map_err(|_| MediaError::storage())? };
        let cache_key = format!("{}\u{0}{}\u{0}{}", input.media_id, index_key.unwrap_or_default(), input.query);
        if let Some(entry) = self.query_embedding_cache.lock().map_err(|_| MediaError::storage())?.get(&cache_key) {
            let embedding = SearchEmbeddingQuery { model: entry.model, query_vector: entry.vector };
            return self.search_with_embedding(input, ctx, Some(&embedding));
        }
        let texts = vec![input.query.clone()];
        let (model, mut vectors) = crate::media::host_embedding::request_host_embedding(port.as_ref(), "media_query_embedding", Some(&input.media_id), &texts, &ctx.call)?;
        let Some(query_vector) = vectors.pop() else { return Err(MediaError::new(DomainErrorCode::MediaAnalysisFailed, "host embedding returned no query vector")); };
        self.query_embedding_cache.lock().map_err(|_| MediaError::storage())?.insert(cache_key, crate::media::QueryEmbeddingCacheEntry { model: model.clone(), vector: query_vector.clone() });
        let embedding = SearchEmbeddingQuery { model, query_vector };
        self.search_with_embedding(input, ctx, Some(&embedding))
    }
}
