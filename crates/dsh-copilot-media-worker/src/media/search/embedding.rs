//! Optional derived embedding index helpers: identity key, cosine, text derivation and input hash.
//! Model/version/dimension spaces are never mixed: vectors are keyed by their full embedding identity.

use dsh_copilot_contracts::media::MediaEmbeddingModelInfo;
use serde_json::Value;
use sha2::{Digest, Sha256};

pub const MEDIA_EMBEDDING_INDEX_ID: &str = "media-embedding-index";
pub const MEDIA_EMBEDDING_INDEX_VERSION: &str = "1";
pub const MEDIA_EMBEDDING_INDEX_SCHEMA_VERSION: i64 = 1;
pub const MEDIA_SEARCH_MIN_COSINE: f64 = 0.3;
pub const MEDIA_SEARCH_SEMANTIC_WEIGHT: f64 = 0.35;

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// sha256 over a canonical JSON object of the embedding identity (sorted keys, no batchSize/embeddingKey).
pub fn media_embedding_identity_key(info: &MediaEmbeddingModelInfo) -> String {
    let mut map = std::collections::BTreeMap::new();
    map.insert("id", Value::String(info.id.clone()));
    map.insert("version", Value::String(info.version.clone()));
    map.insert("model", Value::String(info.model.clone()));
    map.insert("modelVersion", Value::String(info.model_version.clone()));
    map.insert("modelSha256", match &info.model_sha256 { Some(value) => Value::String(value.clone()), None => Value::Null });
    map.insert("dimension", Value::Number(info.dimension.into()));
    map.insert("textVersion", Value::String(info.text_version.clone()));
    map.insert("dtype", Value::String(info.dtype.clone()));
    map.insert("provider", Value::String(info.provider.clone()));
    map.insert("backend", Value::String(info.backend.clone()));
    let canonical = serde_json::to_string(&map).unwrap_or_default();
    sha256_hex(canonical.as_bytes())
}

/// Raw cosine similarity in [-1,1]; a zero-norm vector yields 0 (no semantic evidence).
pub fn media_embedding_cosine(a: &[f64], b: &[f64]) -> f64 {
    if a.len() != b.len() || a.is_empty() { return 0.0; }
    let mut dot = 0.0f64; let mut na = 0.0f64; let mut nb = 0.0f64;
    for index in 0..a.len() { let av = a[index]; let bv = b[index]; dot += av * bv; na += av * av; nb += bv * bv; }
    if !(na > 0.0) || !(nb > 0.0) { return 0.0; }
    dot / (na * nb).sqrt()
}

pub fn round6(value: f64) -> f64 { (value * 1_000_000.0).round() / 1_000_000.0 }

pub fn media_embedding_input_hash(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"text\0");
    hasher.update(text.as_bytes());
    let digest = hasher.finalize();
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn trimmed(value: Option<&Value>) -> String {
    value.and_then(Value::as_str).map(|text| text.trim().to_string()).unwrap_or_default()
}

/// Derive the authoritative-evidence text that the semantic index embeds (transcript text, labels, caption...).
pub fn media_embedding_text_from_payload(payload: &Value) -> Option<String> {
    let text = trimmed(payload.get("text"));
    let mut label = trimmed(payload.get("label"));
    if label.is_empty() {
        if let Some(values) = payload.get("labels").and_then(Value::as_array) {
            let mut labels: Vec<String> = Vec::new();
            for item in values {
                if let Some(text) = item.as_str() { if !text.trim().is_empty() { labels.push(text.trim().to_string()); } }
                else if item.is_object() {
                    let nested = item.get("label").or_else(|| item.get("name")).and_then(Value::as_str).map(str::trim).unwrap_or("");
                    if !nested.is_empty() { labels.push(nested.to_string()); }
                }
            }
            label = labels.join(", ");
        }
    }
    if label.is_empty() {
        for key in ["caption", "description", "summary"] {
            let value = trimmed(payload.get(key));
            if !value.is_empty() { label = value; break; }
        }
    }
    let joined = if !label.is_empty() && !text.is_empty() { format!("{label}: {text}") }
        else if !text.is_empty() { text } else if !label.is_empty() { label } else { return None; };
    Some(joined.chars().take(8000).collect())
}
