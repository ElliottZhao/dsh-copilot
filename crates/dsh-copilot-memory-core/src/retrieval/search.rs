//! FTS5 + optional vec0 + recursive-CTE graph retrieval with local RRF fusion.
use crate::error;
use crate::recall::{CommitmentRowData, commitment_from_row};
use crate::retrieval::filter::{HardFilterInput, HardFilterSql, build_hard_filter_sql};
use crate::retrieval::fusion::{FusionInput, FusionRank, GraphRank, fuse};
use crate::retrieval::vector::{EmbeddingSpace, VectorHit};
use crate::retrieval::{fts, graph, vector};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{MemoryKind, MemorySensitivity, MemoryStatus};
use rusqlite::types::Value;
use rusqlite::{Connection, OptionalExtension, params, params_from_iter};
use std::collections::{HashMap, HashSet};

const QUALIFIED_COMMITMENT_COLUMNS: &str = "c.id, c.kind, c.status, c.scope_type, c.scope_id, c.content, c.excerpt, c.evidence_id, c.source_trust, c.policy_version, c.user_confirmed, c.valid_from, c.valid_to, c.asserted_at, c.recorded_at, c.updated_at, c.sensitivity, c.predicate, c.policy_id, c.confidence, c.entrenchment, c.salience, c.retention_policy, c.derivation_json, c.supersedes_id, c.superseded_by_id, c.reason, c.generator_version, c.retention_status";
const COMMITMENT_COLUMN_COUNT: usize = 29;

#[derive(Debug, Clone)]
pub struct SearchInput {
    pub query: String,
    pub scope_keys: HashSet<(String, String)>,
    pub kinds: Option<HashSet<MemoryKind>>,
    pub statuses: Option<HashSet<MemoryStatus>>,
    pub sensitivities: Option<HashSet<MemorySensitivity>>,
    pub include_history: bool,
    pub now: String,
    pub limit: u32,
    pub graph_depth: u32,
    pub relations: Option<Vec<String>>,
    /// Requested embedding configuration. The space is only used when it matches the active metadata.
    pub embedding: Option<EmbeddingSpace>,
    /// Query embedding returned by the host MemoryModels port. Never serialized into the ledger.
    pub query_vector: Option<Vec<f64>>,
}

#[derive(Debug, Clone)]
pub struct SearchHit {
    pub row: CommitmentRowData,
}

#[derive(Debug, Clone)]
pub struct SearchOutcome {
    pub hits: Vec<SearchHit>,
    pub total: u32,
    pub stale_ids: HashSet<String>,
    pub degraded: Vec<String>,
}

#[derive(Debug, Clone)]
struct LexicalHit {
    row: CommitmentRowData,
    score: i64,
    bm25: f64,
}

fn filter_for(input: &SearchInput) -> HardFilterSql {
    build_hard_filter_sql(
        &HardFilterInput {
            scope_keys: Some(input.scope_keys.clone()),
            kinds: input.kinds.clone(),
            statuses: input.statuses.clone(),
            include_history: input.include_history,
            sensitivities: input.sensitivities.clone(),
            now: input.now.clone(),
        },
        "c",
        "e",
    )
}

fn db_error(err: rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(
        &err,
        DomainErrorCode::MemoryLedgerUnavailable,
        "memory retrieval failed",
    )
}

fn load_commitment(
    conn: &Connection,
    id: &str,
) -> Result<Option<CommitmentRowData>, DomainErrorInfo> {
    conn.query_row(
        &format!("SELECT {QUALIFIED_COMMITMENT_COLUMNS} FROM commitments c WHERE c.id = ?1"),
        params![id],
        commitment_from_row,
    )
    .optional()
    .map_err(db_error)
}

fn allowed_commitment_ids(
    conn: &Connection,
    filter: &HardFilterSql,
) -> Result<HashSet<String>, DomainErrorInfo> {
    if filter.empty {
        return Ok(HashSet::new());
    }
    let sql = format!(
        "SELECT c.id FROM commitments c LEFT JOIN evidence e ON e.id = c.evidence_id WHERE {}",
        filter.clauses.join(" AND ")
    );
    let mut statement = conn.prepare(&sql).map_err(db_error)?;
    let rows = statement
        .query_map(params_from_iter(filter.params.iter()), |row| {
            row.get::<_, String>(0)
        })
        .map_err(db_error)?;
    rows.collect::<rusqlite::Result<HashSet<_>>>()
        .map_err(db_error)
}

fn lexical_score(row: &CommitmentRowData, query: &str, tokens: &[String]) -> i64 {
    let haystack = format!("{}\n{}", row.content, row.excerpt).to_lowercase();
    let lower_query = query.trim().to_lowercase();
    let mut score: i64 = if haystack.contains(&lower_query) {
        100
    } else {
        0
    };
    for token in tokens {
        if fts::token_matches_haystack(token, &haystack) {
            score += 2;
        }
    }
    if row.status == "active" {
        score += 1;
    }
    score
}

fn fts_candidates(
    conn: &Connection,
    input: &SearchInput,
    filter: &HardFilterSql,
    pool: usize,
) -> Result<Option<Vec<LexicalHit>>, DomainErrorInfo> {
    let tokens = fts::query_tokens(&input.query);
    if tokens.is_empty() {
        return Ok(Some(Vec::new()));
    }
    if filter.empty {
        return Ok(Some(Vec::new()));
    }
    // A reader connection cannot repair the derived table; detect drift and let the caller fall back or rebuild.
    if fts::fts_count(conn).map_err(db_error)? != fts::commitment_count(conn).map_err(db_error)? {
        return Ok(None);
    }
    let where_sql = format!(
        "commitment_fts MATCH ? AND {}",
        filter.clauses.join(" AND ")
    );
    let sql = format!(
        "SELECT {QUALIFIED_COMMITMENT_COLUMNS}, bm25(commitment_fts) AS fts_rank FROM commitment_fts JOIN commitments c ON c.id = commitment_fts.commitment_id LEFT JOIN evidence e ON e.id = c.evidence_id WHERE {where_sql} ORDER BY fts_rank ASC, c.updated_at DESC, c.id ASC LIMIT ?"
    );
    let mut statement = match conn.prepare(&sql) {
        Ok(statement) => statement,
        Err(_) => return Ok(None),
    };
    let mut values: Vec<Value> = vec![Value::Text(fts::fts_match_expression(&tokens))];
    values.extend(filter.params.iter().cloned());
    values.push(Value::Integer(pool as i64));
    let mapped = match statement.query_map(params_from_iter(values.iter()), |row| {
        let row_data = commitment_from_row(row)?;
        let bm25: f64 = row.get(COMMITMENT_COLUMN_COUNT)?;
        Ok((row_data, bm25))
    }) {
        Ok(rows) => rows,
        Err(_) => return Ok(None),
    };
    let mut candidates: Vec<LexicalHit> = Vec::new();
    for row in mapped {
        let (row, bm25) = match row {
            Ok(value) => value,
            Err(_) => return Ok(None),
        };
        let score = lexical_score(&row, &input.query, &tokens);
        candidates.push(LexicalHit { row, score, bm25 });
    }
    candidates.sort_by(|left, right| {
        right
            .score
            .cmp(&left.score)
            .then_with(|| {
                left.bm25
                    .partial_cmp(&right.bm25)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| right.row.updated_at.cmp(&left.row.updated_at))
            .then_with(|| left.row.id.cmp(&right.row.id))
    });
    Ok(Some(candidates))
}

fn fallback_candidates(
    conn: &Connection,
    input: &SearchInput,
    filter: &HardFilterSql,
    pool: usize,
) -> Result<Vec<LexicalHit>, DomainErrorInfo> {
    if filter.empty {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT {QUALIFIED_COMMITMENT_COLUMNS} FROM commitments c LEFT JOIN evidence e ON e.id = c.evidence_id WHERE {}",
        filter.clauses.join(" AND ")
    );
    let mut statement = conn.prepare(&sql).map_err(db_error)?;
    let rows = statement
        .query_map(params_from_iter(filter.params.iter()), commitment_from_row)
        .map_err(db_error)?;
    let terms = fts::fallback_terms(&input.query);
    let tokens: Vec<String> = terms.clone();
    let mut candidates: Vec<LexicalHit> = Vec::new();
    for row in rows {
        let row = row.map_err(db_error)?;
        let score = lexical_score(&row, &input.query, &tokens);
        if score <= 0 {
            continue;
        }
        candidates.push(LexicalHit {
            row,
            score,
            bm25: 0.0,
        });
    }
    candidates.sort_by(|left, right| {
        right
            .score
            .cmp(&left.score)
            .then_with(|| right.row.updated_at.cmp(&left.row.updated_at))
            .then_with(|| left.row.id.cmp(&right.row.id))
    });
    candidates.truncate(pool);
    Ok(candidates)
}

/// Execute the full filtered retrieval pipeline. FTS fallback, vector and graph faults are explicit degradations.
pub fn search(conn: &Connection, input: &SearchInput) -> Result<SearchOutcome, DomainErrorInfo> {
    let filter = filter_for(input);
    if filter.empty {
        return Ok(SearchOutcome {
            hits: Vec::new(),
            total: 0,
            stale_ids: HashSet::new(),
            degraded: Vec::new(),
        });
    }
    let mut degraded: Vec<String> = Vec::new();
    let pool = ((input.limit as usize).saturating_mul(8)).max(50).min(200);
    let lexical = match fts_candidates(conn, input, &filter, pool)? {
        Some(hits) => hits,
        None => {
            let fallback = fallback_candidates(conn, input, &filter, pool)?;
            if !fallback.is_empty() {
                degraded.push("fts-fallback".to_string());
            }
            fallback
        }
    };
    let allowed_ids = allowed_commitment_ids(conn, &filter)?;
    let mut vector_hits: Vec<VectorHit> = Vec::new();
    let mut stale_ids: HashSet<String> = HashSet::new();
    if let (Some(space), Some(query_vector)) = (&input.embedding, &input.query_vector) {
        match vector::knn_search(conn, query_vector, space, &filter, pool as u32) {
            Ok(hits) => {
                vector_hits = hits
                    .into_iter()
                    .filter(|hit| allowed_ids.contains(&hit.commitment_id))
                    .collect()
            }
            Err(_) => degraded.push("vector-failed".to_string()),
        }
        if let Ok(stale) = vector::stale_only_commitment_ids(conn, space) {
            stale_ids = stale;
        }
    }
    let mut graph_hits: Vec<graph::GraphHit> = Vec::new();
    if input.graph_depth > 0
        && input
            .relations
            .as_ref()
            .is_none_or(|relations| !relations.is_empty())
    {
        let seeds: Vec<String> = lexical
            .iter()
            .take(50)
            .map(|hit| hit.row.id.clone())
            .chain(
                vector_hits
                    .iter()
                    .take(50)
                    .map(|hit| hit.commitment_id.clone()),
            )
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        if !seeds.is_empty() {
            match graph::expand(
                conn,
                &seeds,
                input.graph_depth,
                input.relations.as_deref(),
                &allowed_ids,
            ) {
                Ok(hits) => graph_hits = hits,
                Err(_) => degraded.push("graph-failed".to_string()),
            }
        }
    }
    let mut rows: HashMap<String, CommitmentRowData> = HashMap::new();
    let mut candidates: HashMap<String, FusionInput> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    let base_input = |row: &CommitmentRowData| FusionInput {
        id: row.id.clone(),
        source_trust: row.source_trust.clone(),
        user_confirmed: row.user_confirmed == 1,
        updated_at: row.updated_at.clone(),
        status: row.status.clone(),
        fts: None,
        vector: None,
        graph: None,
    };
    for (index, hit) in lexical.iter().enumerate() {
        rows.insert(hit.row.id.clone(), hit.row.clone());
        let mut entry = base_input(&hit.row);
        entry.fts = Some(FusionRank {
            rank: index as u32 + 1,
        });
        candidates.insert(hit.row.id.clone(), entry);
        order.push(hit.row.id.clone());
    }
    for (index, hit) in vector_hits.iter().enumerate() {
        if !allowed_ids.contains(&hit.commitment_id) {
            continue;
        }
        if !rows.contains_key(&hit.commitment_id) {
            if let Some(row) = load_commitment(conn, &hit.commitment_id)? {
                rows.insert(hit.commitment_id.clone(), row);
            } else {
                continue;
            }
        }
        if let Some(entry) = candidates.get_mut(&hit.commitment_id) {
            entry.vector = Some(FusionRank {
                rank: index as u32 + 1,
            });
        } else {
            let row = &rows[&hit.commitment_id];
            let mut entry = base_input(row);
            entry.vector = Some(FusionRank {
                rank: index as u32 + 1,
            });
            candidates.insert(hit.commitment_id.clone(), entry);
            order.push(hit.commitment_id.clone());
        }
    }
    for hit in &graph_hits {
        if !allowed_ids.contains(&hit.commitment_id) {
            continue;
        }
        if !rows.contains_key(&hit.commitment_id) {
            if let Some(row) = load_commitment(conn, &hit.commitment_id)? {
                rows.insert(hit.commitment_id.clone(), row);
            } else {
                continue;
            }
        }
        if let Some(entry) = candidates.get_mut(&hit.commitment_id) {
            if entry.graph.is_none() {
                entry.graph = Some(GraphRank {
                    rank: hit.rank,
                    depth: hit.depth,
                });
            }
        } else {
            let row = &rows[&hit.commitment_id];
            let mut entry = base_input(row);
            entry.graph = Some(GraphRank {
                rank: hit.rank,
                depth: hit.depth,
            });
            candidates.insert(hit.commitment_id.clone(), entry);
            order.push(hit.commitment_id.clone());
        }
    }
    let inputs: Vec<FusionInput> = order
        .iter()
        .filter_map(|id| candidates.get(id).cloned())
        .collect();
    let fused = fuse(inputs, &input.now);
    let hits: Vec<SearchHit> = fused
        .into_iter()
        .filter_map(|result| {
            let row = rows.get(&result.id)?.clone();
            let _ = (
                result.score,
                result.fts_rank,
                result.vector_rank,
                result.graph_depth,
                result.sources,
            );
            Some(SearchHit { row })
        })
        .collect();
    let total = hits.len() as u32;
    Ok(SearchOutcome {
        hits,
        total,
        stale_ids,
        degraded,
    })
}

/// Count/list helpers used by maintain verification.
pub fn fts_consistency(
    conn: &Connection,
) -> Result<(u64, u64, Vec<String>, Vec<String>, u64), DomainErrorInfo> {
    let expected_ids: HashSet<String> = {
        let mut statement = conn
            .prepare("SELECT id FROM commitments ORDER BY id ASC")
            .map_err(db_error)?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(db_error)?;
        rows.collect::<rusqlite::Result<HashSet<_>>>()
            .map_err(db_error)?
    };
    let grouped_sql = "SELECT commitment_id, COUNT(*) FROM commitment_fts GROUP BY commitment_id";
    let mut statement = conn.prepare(grouped_sql).map_err(db_error)?;
    let rows = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })
        .map_err(db_error)?;
    let mut counts: HashMap<String, i64> = HashMap::new();
    for row in rows {
        let (id, count) = row.map_err(db_error)?;
        counts.insert(id, count);
    }
    let mut missing: Vec<String> = expected_ids
        .iter()
        .filter(|id| !counts.contains_key(*id))
        .cloned()
        .collect();
    missing.sort();
    missing.truncate(50);
    let mut extra: Vec<String> = counts
        .keys()
        .filter(|id| !expected_ids.contains(*id))
        .cloned()
        .collect();
    extra.sort();
    extra.truncate(50);
    let mut duplicates = 0u64;
    let mut indexed = 0u64;
    for count in counts.values() {
        indexed += *count as u64;
        if *count > 1 {
            duplicates += 1;
        }
    }
    Ok((
        expected_ids.len() as u64,
        indexed,
        missing,
        extra,
        duplicates,
    ))
}

pub fn vector_row_counts(conn: &Connection) -> Result<(u64, u64, u64), DomainErrorInfo> {
    // Returns (entries, stale, hash/orphan mismatches). Detailed per-dimension vec0 comparison is done by the caller when available.
    let entries: i64 = conn
        .query_row("SELECT COUNT(*) FROM vector_entries", [], |row| row.get(0))
        .map_err(db_error)?;
    let stale: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM vector_entries WHERE stale = 1",
            [],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    let mismatches: i64 = conn.query_row("SELECT COUNT(*) FROM vector_entries v LEFT JOIN commitments c ON c.id = v.commitment_id WHERE c.id IS NULL OR v.content_hash <> c.content_hash", [], |row| row.get(0)).map_err(db_error)?;
    Ok((entries as u64, stale as u64, mismatches as u64))
}
