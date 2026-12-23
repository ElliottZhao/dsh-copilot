//! Content hashing, bounded text and secret-shape guards shared by memory writes.
use regex::Regex;
use sha2::{Digest, Sha256};
use std::sync::OnceLock;

pub fn hash_text(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    hex::encode(digest)
}

/// Collapse all whitespace runs to one space and trim, mirroring the legacy envelope normalizer.
pub fn normalize_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Normalize and bound text; truncation uses the legacy ellipsis shape (max_chars includes the ellipsis).
pub fn bounded_text(text: &str, max_chars: usize) -> String {
    let normalized = normalize_whitespace(text);
    if normalized.chars().count() <= max_chars {
        return normalized;
    }
    if max_chars == 0 {
        return String::new();
    }
    let mut out: String = normalized.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

fn secret_patterns() -> &'static Vec<Regex> {
    static PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        [
            r"\bsk-[A-Za-z0-9_-]{12,}",
            r"\bgh[pousr]_[A-Za-z0-9]{16,}",
            r"-----BEGIN [A-Z ]*PRIVATE KEY-----",
            r"(?i)\bBearer\s+[A-Za-z0-9._~+/-]{12,}",
            r"(?i)(?:\b(?:api[_-]?key|secret|token|password|passwd)\b\s*[:=]\s*)\S{6,}",
        ]
        .iter()
        .map(|pattern| Regex::new(pattern).expect("valid secret pattern"))
        .collect()
    })
}

pub fn contains_secret_like_text(text: &str) -> bool {
    secret_patterns().iter().any(|pattern| pattern.is_match(text))
}

/// Access stored evidence sensitivity/retention for record mapping.
pub struct EvidenceMeta {
    pub id: String,
    pub sensitivity: String,
    pub retention_status: String,
}
