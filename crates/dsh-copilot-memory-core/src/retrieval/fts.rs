//! Derived FTS5 index: legacy token normalization, token queries, rebuild and repair helpers.
use rusqlite::{Connection, params};
use unicode_normalization::UnicodeNormalization;

pub const FTS_TABLE_NAME: &str = "commitment_fts";
/// Must match the legacy TS `FTS_SCHEMA_SQL` exactly enough for existing ledgers to reuse it.
pub const FTS_SCHEMA_SQL: &str = "CREATE VIRTUAL TABLE IF NOT EXISTS commitment_fts USING fts5(commitment_id UNINDEXED, tokens, tokenize = 'unicode61 remove_diacritics 2')";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RunKind {
    Han,
    Word,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TextRun {
    kind: RunKind,
    value: String,
}

/// `\p{Script=Han}` is wider than the CJK unified range; keep all common Han blocks.
pub fn is_han(ch: char) -> bool {
    matches!(ch as u32, 0x2E80..=0x2EFF | 0x2F00..=0x2FDF | 0x3005 | 0x3007 | 0x3021..=0x3029 | 0x3038..=0x303B | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0x20000..=0x2FA1F)
}

fn is_word_char(ch: char) -> bool {
    !is_han(ch) && (ch.is_alphanumeric() || ch == '_' || ch == '-')
}

fn text_runs(text: &str) -> Vec<TextRun> {
    let normalized: String = text.nfkc().collect::<String>().to_lowercase();
    let mut runs: Vec<TextRun> = Vec::new();
    let mut kind: Option<RunKind> = None;
    let mut buffer = String::new();
    let flush = |runs: &mut Vec<TextRun>, buffer: &mut String, kind: &mut Option<RunKind>| {
        if !buffer.is_empty() {
            if let Some(kind) = *kind {
                runs.push(TextRun {
                    kind,
                    value: std::mem::take(buffer),
                });
            }
        }
        buffer.clear();
        *kind = None;
    };
    for ch in normalized.chars() {
        let next = if is_han(ch) {
            Some(RunKind::Han)
        } else if is_word_char(ch) {
            Some(RunKind::Word)
        } else {
            None
        };
        if next.is_none() {
            flush(&mut runs, &mut buffer, &mut kind);
            continue;
        }
        if next != kind {
            flush(&mut runs, &mut buffer, &mut kind);
            kind = next;
        }
        buffer.push(ch);
    }
    flush(&mut runs, &mut buffer, &mut kind);
    runs
}

/// Token stream written to FTS5. Han runs contribute adjacent bigrams first, then unigrams.
pub fn index_tokens(text: &str) -> String {
    let mut tokens: Vec<String> = Vec::new();
    for run in text_runs(text) {
        if run.kind == RunKind::Han {
            let chars: Vec<char> = run.value.chars().collect();
            for pair in chars.windows(2) {
                tokens.push(pair.iter().collect());
            }
            for ch in chars {
                tokens.push(ch.to_string());
            }
        } else {
            tokens.push(run.value);
        }
    }
    tokens.join(" ")
}

/// Query tokens mirror the index: Han bigrams (or a unigram for a one-character run), whole Latin identifiers.
pub fn query_tokens(query: &str) -> Vec<String> {
    let mut tokens: Vec<String> = Vec::new();
    let mut add = |token: String| {
        if !token.is_empty()
            && token.chars().any(|ch| ch.is_alphanumeric())
            && !tokens.contains(&token)
        {
            tokens.push(token);
        }
    };
    for run in text_runs(query) {
        if run.kind == RunKind::Han {
            let chars: Vec<char> = run.value.chars().collect();
            if chars.len() == 1 {
                add(chars[0].to_string());
            } else {
                for pair in chars.windows(2) {
                    add(pair.iter().collect());
                }
            }
        } else {
            add(run.value);
        }
    }
    tokens
}

/// Escape each normalized token as an FTS phrase and OR the alternatives.
pub fn fts_match_expression(tokens: &[String]) -> String {
    tokens
        .iter()
        .map(|token| format!("\"{}\"", token.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" OR ")
}

pub fn token_matches_haystack(token: &str, haystack: &str) -> bool {
    if haystack.contains(token) {
        return true;
    }
    if token.chars().any(is_han) {
        return false;
    }
    let parts: Vec<&str> = token
        .split(|ch: char| !ch.is_alphanumeric())
        .filter(|part| !part.is_empty())
        .collect();
    parts.len() > 1 && parts.iter().all(|part| haystack.contains(part))
}

/// Conservative token estimate used by recall budgets: Han = 1, every other character = 1/4.
pub fn estimate_tokens(text: &str) -> u32 {
    let mut units = 0.0f64;
    for ch in text.chars() {
        units += if is_han(ch) { 1.0 } else { 0.25 };
    }
    (units.ceil() as u32).max(1)
}

/// Legacy deterministic substring fallback vocabulary.
pub fn fallback_terms(query: &str) -> Vec<String> {
    let lower = query.to_lowercase();
    let words: Vec<String> = lower
        .split(|ch: char| !(ch.is_alphanumeric() || ch == '_' || ch == '-'))
        .filter(|word| !word.is_empty())
        .map(str::to_string)
        .collect();
    let mut terms: Vec<String> = Vec::new();
    for word in &words {
        if !terms.contains(word) {
            terms.push(word.clone());
        }
    }
    for word in &words {
        let chars: Vec<char> = word.chars().collect();
        if chars.len() > 2 && chars.iter().all(|ch| is_han(*ch)) {
            for pair in chars.windows(2) {
                let term: String = pair.iter().collect();
                if !terms.contains(&term) {
                    terms.push(term);
                }
            }
        }
    }
    terms
}

pub fn lower_text(text: &str) -> String {
    text.to_lowercase()
}

pub fn ensure_fts(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(FTS_SCHEMA_SQL)
}

pub fn fts_count(conn: &Connection) -> rusqlite::Result<i64> {
    conn.query_row("SELECT COUNT(*) FROM commitment_fts", [], |row| row.get(0))
}

pub fn commitment_count(conn: &Connection) -> rusqlite::Result<i64> {
    conn.query_row("SELECT COUNT(*) FROM commitments", [], |row| row.get(0))
}

/// Rebuild from authoritative commitments on a writable connection. The caller owns the transaction.
pub fn rebuild_fts(conn: &Connection) -> rusqlite::Result<usize> {
    conn.execute("DELETE FROM commitment_fts", [])?;
    let mut select =
        conn.prepare("SELECT id, content, excerpt FROM commitments ORDER BY id ASC")?;
    let rows: Vec<(String, String, String)> = select
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut insert =
        conn.prepare("INSERT INTO commitment_fts(commitment_id, tokens) VALUES (?1, ?2)")?;
    let mut indexed = 0usize;
    for (id, content, excerpt) in rows {
        insert.execute(params![id, index_tokens(&format!("{content}\n{excerpt}"))])?;
        indexed += 1;
    }
    Ok(indexed)
}

/// Resync when the derived FTS row count drifted from the ledger; returns whether a rebuild ran.
pub fn sync_fts_if_needed(conn: &Connection) -> rusqlite::Result<bool> {
    ensure_fts(conn)?;
    if commitment_count(conn)? != fts_count(conn)? {
        rebuild_fts(conn)?;
        Ok(true)
    } else {
        Ok(false)
    }
}

/// Incrementally replace one commitment's FTS row (used inside the ledger write transaction).
pub fn index_commitment(
    conn: &Connection,
    id: &str,
    content: &str,
    excerpt: &str,
) -> rusqlite::Result<()> {
    ensure_fts(conn)?;
    conn.execute(
        "DELETE FROM commitment_fts WHERE commitment_id = ?1",
        params![id],
    )?;
    conn.execute(
        "INSERT INTO commitment_fts(commitment_id, tokens) VALUES (?1, ?2)",
        params![id, index_tokens(&format!("{content}\n{excerpt}"))],
    )?;
    Ok(())
}

pub fn remove_commitment(conn: &Connection, id: &str) -> rusqlite::Result<()> {
    ensure_fts(conn)?;
    conn.execute(
        "DELETE FROM commitment_fts WHERE commitment_id = ?1",
        params![id],
    )?;
    Ok(())
}
