//! Bounded typed-edge graph index derived from the ledger, plus recursive-CTE reachability.
use crate::safety::hash_text;
use regex::Regex;
use rusqlite::types::Value;
use rusqlite::{Connection, OptionalExtension, params, params_from_iter};
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use unicode_normalization::UnicodeNormalization;

pub const DEFAULT_GRAPH_DEPTH: u32 = 2;
pub const MAX_GRAPH_DEPTH: u32 = 3;
pub const MAX_GRAPH_NODES: usize = 256;
pub const MAX_GRAPH_EDGES: usize = 1024;
pub const MAX_GRAPH_RESULTS: usize = 100;
const MAX_EDGES_PER_NODE: usize = 128;

pub const GRAPH_SCHEMA_SQL: &str = "
  CREATE TABLE IF NOT EXISTS graph_edges (
    src_id TEXT NOT NULL, relation TEXT NOT NULL, dst_id TEXT NOT NULL,
    weight REAL NOT NULL DEFAULT 1.0, origin TEXT NOT NULL DEFAULT 'derived',
    PRIMARY KEY (src_id, relation, dst_id)
  );
  CREATE INDEX IF NOT EXISTS idx_graph_edges_src ON graph_edges(src_id, relation);
  CREATE INDEX IF NOT EXISTS idx_graph_edges_dst ON graph_edges(dst_id, relation);
  CREATE TABLE IF NOT EXISTS graph_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
";

#[derive(Debug, Clone, PartialEq)]
pub struct Edge {
    pub src_id: String,
    pub relation: String,
    pub dst_id: String,
    pub weight: f64,
    pub origin: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GraphHit {
    pub commitment_id: String,
    pub depth: u32,
    pub rank: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GraphConsistency {
    pub expected_edges: usize,
    pub indexed_edges: usize,
    pub missing_edges: usize,
    pub extra_edges: usize,
    pub signature_ok: bool,
}

fn normalized_claim_text(content: &str) -> String {
    let normalized: String = content.nfkc().collect::<String>().to_lowercase();
    let collapsed = normalized.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed
        .trim_end_matches(|ch| {
            matches!(
                ch,
                '。' | '.' | '!' | '！' | '?' | '？' | ';' | '；' | ',' | '，'
            )
        })
        .to_string()
}

/// Injectable-string probe shared with legacy conflict detection; its key feeds the derived `about` edge.
pub fn claim_key_for_content(content: &str) -> Option<(String, String)> {
    let normalized = normalized_claim_text(content);
    if normalized.is_empty() {
        return None;
    }
    for delimiter in [":", "=", "→", "->"] {
        if let Some(index) = normalized.find(delimiter) {
            if normalized[..index].chars().count() >= 2 {
                let key = normalized[..index].trim().to_string();
                let value = normalized[index + delimiter.len()..].trim().to_string();
                if key.chars().count() >= 2 && !value.is_empty() {
                    return Some((key, value));
                }
            }
        }
    }
    for copula in [" is ", " are ", " should be ", " must be ", "是", "为"] {
        if let Some(index) = normalized.find(copula) {
            if normalized[..index].chars().count() >= 2 {
                let key = normalized[..index].trim().to_string();
                let value = normalized[index + copula.len()..].trim().to_string();
                if key.chars().count() >= 2 && !value.is_empty() {
                    return Some((key, value));
                }
            }
        }
    }
    static USE_PATTERN: OnceLock<Regex> = OnceLock::new();
    let use_pattern = USE_PATTERN.get_or_init(|| {
        Regex::new(r"^(.{2,80}?)\s*(?:使用|采用|用)\s+(.+)$").expect("valid claim use pattern")
    });
    if let Some(captures) = use_pattern.captures(&normalized) {
        let key = captures
            .get(1)
            .map(|m| m.as_str().trim())
            .unwrap_or("")
            .to_string();
        let value = captures
            .get(2)
            .map(|m| m.as_str().trim())
            .unwrap_or("")
            .to_string();
        if key.chars().count() >= 2 && !value.is_empty() {
            return Some((key, value));
        }
    }
    Some((normalized.clone(), normalized))
}

fn entity_id(scope_type: &str, scope_id: &str, key: &str) -> String {
    let digest = hash_text(key);
    format!("claim:{scope_type}:{scope_id}:{}", &digest[..16])
}

fn edge_key(src: &str, relation: &str, dst: &str) -> String {
    format!("{src}\u{0}{relation}\u{0}{dst}")
}

pub fn ensure_graph(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(GRAPH_SCHEMA_SQL)
}

/// Exact JSON shape stored by legacy GraphIndex; key order is part of the stored metadata.
pub fn ledger_signature(conn: &Connection) -> rusqlite::Result<String> {
    let (commitments, updated_at, content_hash, supersedes, superseded_by, evidence, relations, relation_at): (i64, String, String, i64, i64, i64, i64, String) = conn.query_row(
        "SELECT (SELECT COUNT(*) FROM commitments), (SELECT COALESCE(MAX(updated_at), '') FROM commitments), (SELECT COALESCE(MAX(content_hash), '') FROM commitments), (SELECT COUNT(*) FROM commitments WHERE supersedes_id IS NOT NULL), (SELECT COUNT(*) FROM commitments WHERE superseded_by_id IS NOT NULL), (SELECT COUNT(*) FROM commitments WHERE evidence_id IS NOT NULL), (SELECT COUNT(*) FROM memory_relations), (SELECT COALESCE(MAX(created_at), '') FROM memory_relations)",
        [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?, row.get(7)?)),
    )?;
    let json_string =
        |value: &str| serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string());
    Ok(format!(
        "{{\"commitments\":{commitments},\"updated_at\":{},\"content_hash\":{},\"supersedes\":{supersedes},\"superseded_by\":{superseded_by},\"evidence\":{evidence},\"relations\":{relations},\"relation_at\":{}}}",
        json_string(&updated_at),
        json_string(&content_hash),
        json_string(&relation_at),
    ))
}

pub fn stored_signature(conn: &Connection) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        "SELECT value FROM graph_meta WHERE key = 'signature'",
        [],
        |row| row.get(0),
    )
    .optional()
}

pub fn expected_edges(conn: &Connection) -> rusqlite::Result<Vec<Edge>> {
    let mut edges: Vec<Edge> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    let mut add = |src: String, relation: &str, dst: String, weight: f64, origin: &str| {
        let key = edge_key(&src, relation, &dst);
        let edge = Edge {
            src_id: src,
            relation: relation.to_string(),
            dst_id: dst,
            weight,
            origin: origin.to_string(),
        };
        if let Some(position) = index.get(&key) {
            edges[*position] = edge;
        } else {
            index.insert(key, edges.len());
            edges.push(edge);
        }
    };
    {
        let mut statement = conn.prepare("SELECT id, content, scope_type, scope_id, supersedes_id, superseded_by_id, evidence_id FROM commitments ORDER BY id ASC")?;
        let rows = statement.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, Option<String>>(6)?,
            ))
        })?;
        for row in rows {
            let (id, content, scope_type, scope_id, supersedes_id, superseded_by_id, evidence_id) =
                row?;
            if let Some(target) = supersedes_id {
                add(id.clone(), "supersedes", target, 1.0, "derived");
            }
            if let Some(target) = superseded_by_id {
                add(id.clone(), "superseded_by", target, 1.0, "derived");
            }
            if let Some(evidence_id) = evidence_id {
                add(
                    id.clone(),
                    "supported_by",
                    format!("evidence:{evidence_id}"),
                    1.0,
                    "derived",
                );
            }
            if let Some((key, _value)) = claim_key_for_content(&content) {
                if !key.is_empty() {
                    add(
                        id,
                        "about",
                        entity_id(&scope_type, &scope_id, &key),
                        1.0,
                        "derived",
                    );
                }
            }
        }
    }
    let mut relations = conn
        .prepare("SELECT from_id, relation, to_id, weight FROM memory_relations ORDER BY id ASC")?;
    let relation_rows = relations.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, f64>(3)?,
        ))
    })?;
    for row in relation_rows {
        let (from, relation, to, weight) = row?;
        add(from, &relation, to, weight, "explicit");
    }
    Ok(edges)
}

/// Rebuild all derived edges from authoritative commitments/relations. Caller owns the transaction.
pub fn rebuild_graph(conn: &Connection) -> rusqlite::Result<usize> {
    ensure_graph(conn)?;
    conn.execute("DELETE FROM graph_edges", [])?;
    let edges = expected_edges(conn)?;
    {
        let mut insert = conn.prepare("INSERT INTO graph_edges(src_id, relation, dst_id, weight, origin) VALUES (?1, ?2, ?3, ?4, ?5)")?;
        for edge in &edges {
            insert.execute(params![
                edge.src_id,
                edge.relation,
                edge.dst_id,
                edge.weight,
                edge.origin
            ])?;
        }
    }
    let signature = ledger_signature(conn)?;
    conn.execute("INSERT INTO graph_meta(key, value) VALUES ('signature', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value", params![signature])?;
    Ok(edges.len())
}

/// Rebuild only when the ledger signature changed (used after a commitment write inside the writer).
pub fn sync_graph_if_needed(conn: &Connection) -> rusqlite::Result<bool> {
    ensure_graph(conn)?;
    if stored_signature(conn)?.as_deref() != Some(ledger_signature(conn)?.as_str()) {
        rebuild_graph(conn)?;
        Ok(true)
    } else {
        Ok(false)
    }
}

pub fn consistency(conn: &Connection) -> rusqlite::Result<GraphConsistency> {
    ensure_graph(conn)?;
    let expected = expected_edges(conn)?;
    let expected_keys: HashSet<String> = expected
        .iter()
        .map(|edge| edge_key(&edge.src_id, &edge.relation, &edge.dst_id))
        .collect();
    let mut actual_keys: HashSet<String> = HashSet::new();
    let mut actual_count = 0usize;
    {
        let mut statement = conn.prepare("SELECT src_id, relation, dst_id FROM graph_edges")?;
        let rows = statement.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        for row in rows {
            let (src, relation, dst) = row?;
            actual_count += 1;
            actual_keys.insert(edge_key(&src, &relation, &dst));
        }
    }
    let missing_edges = expected_keys
        .iter()
        .filter(|key| !actual_keys.contains(*key))
        .count();
    let extra_edges = actual_keys
        .iter()
        .filter(|key| !expected_keys.contains(*key))
        .count();
    let signature_ok = stored_signature(conn)?.as_deref() == Some(ledger_signature(conn)?.as_str());
    Ok(GraphConsistency {
        expected_edges: expected.len(),
        indexed_edges: actual_count,
        missing_edges,
        extra_edges,
        signature_ok,
    })
}

pub fn edge_count(conn: &Connection) -> rusqlite::Result<usize> {
    conn.query_row("SELECT COUNT(*) FROM graph_edges", [], |row| {
        row.get::<_, i64>(0)
    })
    .map(|value| value as usize)
}

pub fn purge_nodes(conn: &Connection, node_ids: &[String]) -> rusqlite::Result<()> {
    for node in node_ids {
        conn.execute(
            "DELETE FROM graph_edges WHERE src_id = ?1 OR dst_id = ?1",
            params![node],
        )?;
        conn.execute(
            "DELETE FROM memory_relations WHERE from_id = ?1 OR to_id = ?1",
            params![node],
        )?;
    }
    if !node_ids.is_empty() {
        conn.execute("DELETE FROM graph_meta WHERE key = 'signature'", [])?;
    }
    Ok(())
}

/// Remove derived edges and authoritative relation metadata incident to a hard-deleted commitment.
pub fn purge_commitment(
    conn: &Connection,
    commitment_id: &str,
    evidence_ids: &[String],
) -> rusqlite::Result<()> {
    let mut nodes = vec![commitment_id.to_string()];
    nodes.extend(evidence_ids.iter().map(|id| format!("evidence:{id}")));
    purge_nodes(conn, &nodes)
}

pub fn purge_evidence(conn: &Connection, evidence_ids: &[String]) -> rusqlite::Result<()> {
    let nodes: Vec<String> = evidence_ids
        .iter()
        .map(|id| format!("evidence:{id}"))
        .collect();
    purge_nodes(conn, &nodes)
}

/// Recursive CTE reachability (depth-bounded, cycle-safe via UNION on node/depth) followed by
/// legacy-compatible discovery ordering and budgets. The CTE is authoritative for the reachable
/// node/depth set; adjacency queries only reproduce the legacy stable rank order.
pub fn expand(
    conn: &Connection,
    seeds: &[String],
    max_depth: u32,
    relations: Option<&[String]>,
    allowed_ids: &HashSet<String>,
) -> rusqlite::Result<Vec<GraphHit>> {
    if max_depth < 1 || relations.is_some_and(|values| values.is_empty()) {
        return Ok(Vec::new());
    }
    let mut ordered_seeds: Vec<String> = Vec::new();
    for seed in seeds {
        if !seed.is_empty() && !ordered_seeds.contains(seed) {
            ordered_seeds.push(seed.clone());
        }
    }
    if ordered_seeds.is_empty() {
        return Ok(Vec::new());
    }
    let seeds_json = serde_json::to_string(&ordered_seeds).unwrap_or_else(|_| "[]".to_string());
    let allowed_json = serde_json::to_string(&allowed_ids.iter().collect::<Vec<_>>())
        .unwrap_or_else(|_| "[]".to_string());
    let mut cte_sql = String::from(
        "WITH RECURSIVE reach(node, depth) AS (SELECT value, 0 FROM json_each(?) UNION SELECT CASE WHEN e.src_id = reach.node THEN e.dst_id ELSE e.src_id END, reach.depth + 1 FROM reach JOIN graph_edges e ON e.src_id = reach.node OR e.dst_id = reach.node WHERE reach.depth < ?",
    );
    let mut params: Vec<Value> = vec![Value::Text(seeds_json), Value::Integer(max_depth as i64)];
    if let Some(relations) = relations {
        cte_sql.push_str(&format!(
            " AND e.relation IN ({})",
            vec!["?"; relations.len()].join(", ")
        ));
        params.extend(relations.iter().cloned().map(Value::Text));
    }
    cte_sql.push_str(" AND (CASE WHEN e.src_id = reach.node THEN e.dst_id ELSE e.src_id END NOT LIKE 'mem_%' OR CASE WHEN e.src_id = reach.node THEN e.dst_id ELSE e.src_id END IN (SELECT value FROM json_each(?))) ) SELECT node, MIN(depth) FROM reach GROUP BY node");
    params.push(Value::Text(allowed_json));
    let mut statement = conn.prepare(&cte_sql)?;
    let reachable: HashMap<String, u32> = statement
        .query_map(params_from_iter(params), |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? as u32))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?
        .into_iter()
        .collect();

    let mut adjacency_sql = String::from(
        "SELECT src_id, relation, dst_id FROM graph_edges WHERE (src_id = ? OR dst_id = ?)",
    );
    if relations.is_some() {
        adjacency_sql.push_str(&format!(
            " AND relation IN ({})",
            vec!["?"; relations.map(|r| r.len()).unwrap_or(0)].join(", ")
        ));
    }
    adjacency_sql.push_str(" ORDER BY relation ASC, src_id ASC, dst_id ASC LIMIT ?");
    let mut adjacency = conn.prepare(&adjacency_sql)?;
    let mut visited: HashSet<String> = ordered_seeds.iter().cloned().collect();
    let mut frontier: Vec<String> = ordered_seeds;
    let mut results: Vec<GraphHit> = Vec::new();
    let mut edge_budget: i64 = MAX_GRAPH_EDGES as i64;
    let mut rank: u32 = 0;
    for depth in 1..=max_depth {
        if frontier.is_empty() {
            break;
        }
        let mut next: Vec<String> = Vec::new();
        for node in &frontier {
            if edge_budget <= 0
                || visited.len() > MAX_GRAPH_NODES
                || results.len() >= MAX_GRAPH_RESULTS
            {
                break;
            }
            let mut query_params: Vec<Value> =
                vec![Value::Text(node.clone()), Value::Text(node.clone())];
            if let Some(relations) = relations {
                query_params.extend(relations.iter().cloned().map(Value::Text));
            }
            query_params.push(Value::Integer(MAX_EDGES_PER_NODE as i64));
            let rows: Vec<(String, String, String)> = adjacency
                .query_map(params_from_iter(query_params), |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            for (src_id, _relation, dst_id) in rows {
                edge_budget -= 1;
                if edge_budget <= 0 {
                    break;
                }
                let other = if src_id == *node { dst_id } else { src_id };
                if visited.contains(&other) {
                    continue;
                }
                if reachable.get(&other).copied() != Some(depth) {
                    continue;
                }
                visited.insert(other.clone());
                if visited.len() > MAX_GRAPH_NODES {
                    break;
                }
                if allowed_ids.contains(&other) {
                    if results.len() < MAX_GRAPH_RESULTS {
                        rank += 1;
                        results.push(GraphHit {
                            commitment_id: other.clone(),
                            depth,
                            rank,
                        });
                    }
                    next.push(other);
                } else if !other.starts_with("mem_") {
                    next.push(other);
                }
            }
        }
        frontier = next;
    }
    Ok(results)
}
