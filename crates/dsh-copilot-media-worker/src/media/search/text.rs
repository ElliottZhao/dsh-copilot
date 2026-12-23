//! Deterministic lexical search tokenizer, scorer, excerpting and index signatures.
//! Ported from the legacy TypeScript implementation (packages/media/src/search.ts) without
//! locale dependence or I/O: the same text yields the same tokens and scores.

use sha2::{Digest, Sha256};
use unicode_general_category::{get_general_category, GeneralCategory};
use unicode_normalization::UnicodeNormalization;
use unicode_script::{Script, UnicodeScript};

pub const MEDIA_SEARCH_EXCERPT_MAX_CHARS: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenizeMode {
    Document,
    Query,
}

fn is_han(ch: char) -> bool {
    ch.script() == Script::Han
}
fn is_letter(ch: char) -> bool {
    matches!(
        get_general_category(ch),
        GeneralCategory::UppercaseLetter
            | GeneralCategory::LowercaseLetter
            | GeneralCategory::TitlecaseLetter
            | GeneralCategory::ModifierLetter
            | GeneralCategory::OtherLetter
    )
}
fn is_digit(ch: char) -> bool {
    matches!(get_general_category(ch), GeneralCategory::DecimalNumber)
}
fn is_word(ch: char) -> bool {
    is_letter(ch) || is_digit(ch)
}
fn is_upper(ch: char) -> bool {
    matches!(get_general_category(ch), GeneralCategory::UppercaseLetter)
}
fn is_lower(ch: char) -> bool {
    matches!(get_general_category(ch), GeneralCategory::LowercaseLetter)
}

fn split_camel_and_digits(piece: &str) -> Vec<String> {
    let chars: Vec<char> = piece.chars().collect();
    let mut segments: Vec<String> = Vec::new();
    let mut current = String::new();
    for index in 0..chars.len() {
        let ch = chars[index];
        if current.is_empty() {
            current.push(ch);
            continue;
        }
        let prev = current.chars().last().expect("non-empty current");
        let next = chars.get(index + 1).copied();
        let boundary = (is_upper(ch) && (is_lower(prev) || is_digit(prev)))
            || (is_upper(prev) && is_upper(ch) && next.is_some_and(is_lower))
            || (is_digit(ch) && is_letter(prev))
            || (is_letter(ch) && is_digit(prev));
        if boundary {
            segments.push(std::mem::take(&mut current));
            current.push(ch);
        } else {
            current.push(ch);
        }
    }
    if !current.is_empty() {
        segments.push(current);
    }
    segments
}

fn push_unique(out: &mut Vec<String>, token: &str) {
    if !token.is_empty() && !out.iter().any(|existing| existing == token) {
        out.push(token.to_string());
    }
}

/// Deterministic tokenization used for both documents and queries.
pub fn tokenize_media_search_text(text: &str, mode: TokenizeMode) -> Vec<String> {
    let normalized: String = text.nfkc().collect();
    let chars: Vec<char> = normalized.chars().collect();
    let mut tokens: Vec<String> = Vec::new();
    let mut index = 0usize;
    while index < chars.len() {
        let ch = chars[index];
        if is_han(ch) {
            let mut run = String::new();
            while index < chars.len() && is_han(chars[index]) {
                run.push(chars[index]);
                index += 1;
            }
            let run_chars: Vec<char> = run.chars().collect();
            let mut run_tokens: Vec<String> = Vec::new();
            if mode == TokenizeMode::Document || run_chars.len() == 1 {
                for item in &run_chars {
                    push_unique(&mut run_tokens, &item.to_string());
                }
            }
            if run_chars.len() >= 2 {
                for i in 0..run_chars.len() - 1 {
                    let bigram = format!("{}{}", run_chars[i], run_chars[i + 1]);
                    push_unique(&mut run_tokens, &bigram);
                }
            }
            tokens.extend(run_tokens);
            continue;
        }
        if is_word(ch) {
            let mut chunk = String::new();
            while index < chars.len() {
                let current = chars[index];
                if is_word(current) {
                    chunk.push(current);
                    index += 1;
                    continue;
                }
                if matches!(current, '_' | '-' | '.')
                    && !chunk.is_empty()
                    && index + 1 < chars.len()
                    && is_word(chars[index + 1])
                {
                    chunk.push(current);
                    index += 1;
                    continue;
                }
                break;
            }
            let mut chunk_tokens: Vec<String> = Vec::new();
            let pieces: Vec<&str> = chunk
                .split(|c: char| matches!(c, '_' | '-' | '.'))
                .filter(|piece| !piece.is_empty())
                .collect();
            let joined: String = pieces.iter().map(|piece| piece.to_lowercase()).collect();
            push_unique(&mut chunk_tokens, &joined);
            for piece in &pieces {
                push_unique(&mut chunk_tokens, &piece.to_lowercase());
                for segment in split_camel_and_digits(piece) {
                    push_unique(&mut chunk_tokens, &segment.to_lowercase());
                }
            }
            tokens.extend(chunk_tokens);
            continue;
        }
        index += 1;
    }
    if mode == TokenizeMode::Query {
        let mut unique: Vec<String> = Vec::new();
        for token in &tokens {
            push_unique(&mut unique, token);
        }
        return unique;
    }
    tokens
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaSearchQueryInfo {
    pub raw: String,
    pub phrase: String,
    pub terms: Vec<String>,
    pub fts_expression: String,
}

fn normalized_for_phrase(text: &str) -> String {
    let lowered: String = text.nfkc().collect::<String>().to_lowercase();
    lowered.split_whitespace().collect::<String>()
}

pub fn prepare_media_search_query(raw: &str) -> MediaSearchQueryInfo {
    let terms = tokenize_media_search_text(raw, TokenizeMode::Query);
    let fts_expression = terms
        .iter()
        .map(|term| format!("\"{}\"", term.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" OR ");
    MediaSearchQueryInfo { raw: raw.to_string(), phrase: normalized_for_phrase(raw), terms, fts_expression }
}

pub fn search_index_tokens(text: &str) -> String {
    tokenize_media_search_text(text, TokenizeMode::Document).join(" ")
}

fn find_units(hay: &[u16], needle: &[u16]) -> Option<usize> {
    if needle.is_empty() || needle.len() > hay.len() {
        return None;
    }
    (0..=hay.len() - needle.len()).find(|&start| hay[start..start + needle.len()] == *needle)
}

fn is_low_surrogate(code: u16) -> bool {
    (0xDC00..=0xDFFF).contains(&code)
}

/// A bounded deterministic excerpt centered on the first matched term/phrase in the evidence text.
/// Uses UTF-16 code units exactly like the legacy TypeScript implementation.
pub fn build_media_search_excerpt(text: &str, normalized_text: &str, terms: &[String], phrase: &str) -> (String, bool) {
    let max = MEDIA_SEARCH_EXCERPT_MAX_CHARS;
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.len() <= max {
        return (text.to_string(), false);
    }
    let normalized_units: Vec<u16> = normalized_text.encode_utf16().collect();
    let mut anchor: i64 = -1;
    if normalized_units.len() == units.len() {
        if !phrase.is_empty() {
            let phrase_units: Vec<u16> = phrase.encode_utf16().collect();
            if let Some(found) = find_units(&normalized_units, &phrase_units) {
                anchor = found as i64;
            }
        }
        if anchor < 0 {
            for term in terms {
                let term_units: Vec<u16> = term.encode_utf16().collect();
                if let Some(found) = find_units(&normalized_units, &term_units) {
                    if anchor < 0 || (found as i64) < anchor {
                        anchor = found as i64;
                    }
                }
            }
        }
    }
    if anchor < 0 {
        anchor = 0;
    }
    let window_size = max - 2;
    let mut start = (anchor - 40).max(0) as usize;
    let mut end = units.len().min(start + window_size);
    if end - start < window_size {
        start = end.saturating_sub(window_size);
    }
    if start > 0 && is_low_surrogate(units[start]) {
        start -= 1;
    }
    if end < units.len() && end >= 2 && is_low_surrogate(units[end]) {
        end -= 1;
    }
    if end <= start {
        end = units.len().min(start + window_size);
    }
    let prefix = if start > 0 { "…" } else { "" };
    let suffix = if end < units.len() { "…" } else { "" };
    let excerpt = format!("{prefix}{}{suffix}", String::from_utf16_lossy(&units[start..end]));
    let mut excerpt_units: Vec<u16> = excerpt.encode_utf16().collect();
    if excerpt_units.len() > max {
        excerpt_units.truncate(max);
        return (String::from_utf16_lossy(&excerpt_units), true);
    }
    (excerpt, true)
}

#[derive(Debug, Clone, PartialEq)]
pub struct MediaSearchScore {
    pub score: f64,
    pub match_reason: String,
    pub matched_terms: Vec<String>,
    pub matched_term_count: usize,
    pub phrase_match: bool,
    pub occurrences: usize,
    pub excerpt: String,
    pub excerpt_truncated: bool,
}

const MATCHED_TERMS_OUTPUT_LIMIT: usize = 8;

fn round6(value: f64) -> f64 {
    (value * 1_000_000.0).round() / 1_000_000.0
}

/// Deterministic lexical score in [0,1]:
///   0.70 * (matched query terms / all query terms)
/// + 0.20 * (exact normalized phrase present)
/// + 0.10 * min(1, total matched-term occurrences / 5)
pub fn score_media_search_text(text: &str, query: &MediaSearchQueryInfo) -> Option<MediaSearchScore> {
    if query.terms.is_empty() {
        return None;
    }
    let doc_tokens = tokenize_media_search_text(text, TokenizeMode::Document);
    let mut counts: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for token in doc_tokens {
        *counts.entry(token).or_insert(0) += 1;
    }
    let mut matched: Vec<String> = Vec::new();
    let mut occurrences = 0usize;
    for term in &query.terms {
        let count = counts.get(term).copied().unwrap_or(0);
        if count > 0 {
            matched.push(term.clone());
            occurrences += count;
        }
    }
    if matched.is_empty() {
        return None;
    }
    let normalized_text: String = text.nfkc().collect::<String>().to_lowercase();
    let phrase_match = !query.phrase.is_empty()
        && normalized_text.split_whitespace().collect::<String>().contains(&query.phrase);
    let coverage = matched.len() as f64 / query.terms.len() as f64;
    let score = round6(0.7 * coverage + 0.2 * if phrase_match { 1.0 } else { 0.0 } + 0.1 * (occurrences as f64 / 5.0).min(1.0));
    let match_reason = format!(
        "{}; matched {}/{} query term(s)",
        if phrase_match { "exact phrase match" } else { "term match" },
        matched.len(),
        query.terms.len()
    );
    let (excerpt, excerpt_truncated) = build_media_search_excerpt(text, &normalized_text, &matched, &query.phrase);
    Some(MediaSearchScore {
        score,
        match_reason,
        matched_terms: matched.iter().take(MATCHED_TERMS_OUTPUT_LIMIT).cloned().collect(),
        matched_term_count: matched.len(),
        phrase_match,
        occurrences,
        excerpt,
        excerpt_truncated,
    })
}

/// Higher score first, then phrase match, earlier start, shorter interval and finally evidence id.
pub fn compare_media_search_hits(a: &dsh_copilot_contracts::media::MediaSearchHit, b: &dsh_copilot_contracts::media::MediaSearchHit) -> std::cmp::Ordering {
    b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal)
        .then_with(|| b.phrase_match.unwrap_or(false).cmp(&a.phrase_match.unwrap_or(false)))
        .then_with(|| a.start_ms.cmp(&b.start_ms))
        .then_with(|| a.end_ms.cmp(&b.end_ms))
        .then_with(|| a.evidence_id.cmp(&b.evidence_id))
}

/// Stable signature of the complete expected document set for one media asset.
pub fn media_search_docs_signature(docs: &[(String, String)]) -> String {
    let mut sorted: Vec<&(String, String)> = docs.iter().collect();
    sorted.sort_by(|a, b| a.0.cmp(&b.0));
    let mut hash = Sha256::new();
    for (evidence_id, tokens) in sorted {
        hash.update(evidence_id.as_bytes());
        hash.update([0u8]);
        let digest = Sha256::digest(tokens.as_bytes());
        let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        hash.update(hex.as_bytes());
        hash.update(b"\n");
    }
    let digest = hash.finalize();
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokenizes_chinese_latin_identifiers_and_components_like_the_legacy_implementation() {
        assert_eq!(tokenize_media_search_text("全文检索", TokenizeMode::Query), vec!["全文", "文检", "检索"]);
        assert_eq!(tokenize_media_search_text("P99Metrics", TokenizeMode::Query), vec!["p99metrics", "p", "99", "metrics"]);
        assert_eq!(tokenize_media_search_text("DSH_HOME", TokenizeMode::Query), vec!["dshhome", "dsh", "home"]);
        assert_eq!(tokenize_media_search_text("media_search", TokenizeMode::Query), vec!["mediasearch", "media", "search"]);
        assert_eq!(tokenize_media_search_text("MediaSearch", TokenizeMode::Query), vec!["mediasearch", "media", "search"]);
        // documents keep han unigrams and overlapping bigrams; queries only bigrams
        let doc = tokenize_media_search_text("全文", TokenizeMode::Document);
        assert_eq!(doc, vec!["全", "文", "全文"]);
        assert_eq!(tokenize_media_search_text("全文", TokenizeMode::Query), vec!["全文"]);
    }

    #[test]
    fn scores_and_excerpts_follow_the_documented_formula() {
        let query = prepare_media_search_query("全文检索");
        assert_eq!(query.terms, vec!["全文", "文检", "检索"]);
        let text = "我们讨论项目 Apollo 的全文检索方案，使用 Whisper 转写会议录音。";
        let scored = score_media_search_text(text, &query).expect("match");
        assert_eq!(scored.score, 0.96);
        assert!(scored.phrase_match);
        assert_eq!(scored.matched_term_count, 3);
        assert_eq!(scored.match_reason, "exact phrase match; matched 3/3 query term(s)");
        assert!(scored.excerpt.contains("全文检索"));
        assert!(!scored.excerpt_truncated);

        let q2 = prepare_media_search_query("Apollo");
        let s2 = score_media_search_text("project_apollo_21 and gpt-4o", &q2).unwrap();
        assert_eq!(s2.score, 0.92);
        assert_eq!(score_media_search_text("zzz zzz", &query), None);
    }

    #[test]
    fn excerpt_is_bounded_and_deterministic() {
        let text = "lead ".repeat(18) + "needle target token " + &"filler ".repeat(35) + "needle second occurrence";
        let query = prepare_media_search_query("needle");
        let scored = score_media_search_text(&text, &query).unwrap();
        assert!(scored.excerpt_truncated);
        assert!(scored.excerpt.chars().count() <= MEDIA_SEARCH_EXCERPT_MAX_CHARS);
        assert!(scored.excerpt.contains("needle"));
        let scored2 = score_media_search_text(&text, &query).unwrap();
        assert_eq!(scored.excerpt, scored2.excerpt);
    }
}
