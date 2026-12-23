//! Local reciprocal-rank fusion with dedupe, source-trust and freshness calibration.
use crate::timeutil;
use dsh_copilot_contracts::memory::MemoryStatus;

pub const RRF_K: f64 = 60.0;
pub const FTS_WEIGHT: f64 = 1.0;
pub const VECTOR_WEIGHT: f64 = 1.0;
pub const GRAPH_WEIGHT: f64 = 0.9;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RetrievalSource {
    Fts,
    Vector,
    Graph,
}

#[derive(Debug, Clone)]
pub struct FusionInput {
    pub id: String,
    pub source_trust: String,
    pub user_confirmed: bool,
    pub updated_at: String,
    pub status: String,
    pub fts: Option<FusionRank>,
    pub vector: Option<FusionRank>,
    pub graph: Option<GraphRank>,
}

#[derive(Debug, Clone, Copy)]
pub struct FusionRank {
    pub rank: u32,
}
#[derive(Debug, Clone, Copy)]
pub struct GraphRank {
    pub rank: u32,
    pub depth: u32,
}

#[derive(Debug, Clone)]
pub struct FusionResult {
    pub id: String,
    pub score: f64,
    pub updated_at: String,
    pub fts_rank: Option<u32>,
    pub vector_rank: Option<u32>,
    pub graph_depth: Option<u32>,
    pub sources: Vec<RetrievalSource>,
}

pub fn source_trust_factor(source_trust: &str, user_confirmed: bool) -> f64 {
    let normalized = source_trust.to_lowercase();
    let mut factor = 1.0;
    if matches!(
        normalized.as_str(),
        "user_direct" | "user_statement" | "tool_result" | "file_observation"
    ) || normalized.contains("authoritative")
        || normalized.contains("verified")
    {
        factor = 1.12;
    } else if normalized.contains("model")
        || normalized.contains("inferred")
        || normalized.contains("external")
    {
        factor = 0.9;
    }
    if user_confirmed {
        factor *= 1.04;
    }
    factor
}

pub fn freshness_factor(updated_at: &str, now: &str) -> f64 {
    let (Some(updated), Some(current)) =
        (timeutil::parse_iso(updated_at), timeutil::parse_iso(now))
    else {
        return 0.75;
    };
    let age_ms = (current - updated).num_milliseconds().max(0) as f64;
    let age_days = age_ms / 86_400_000.0;
    0.5 + 0.5 * (-age_days / 60.0).exp()
}

pub fn status_factor(status: &str) -> f64 {
    match status {
        "active" => 1.04,
        "candidate" => 1.0,
        "disputed" => 0.98,
        _ => 0.92,
    }
}

pub fn status_text(status: MemoryStatus) -> &'static str {
    match status {
        MemoryStatus::Candidate => "candidate",
        MemoryStatus::Active => "active",
        MemoryStatus::Disputed => "disputed",
        MemoryStatus::Superseded => "superseded",
        MemoryStatus::Retracted => "retracted",
        MemoryStatus::Archived => "archived",
        MemoryStatus::Rejected => "rejected",
    }
}

pub fn fuse(mut inputs: Vec<FusionInput>, now: &str) -> Vec<FusionResult> {
    let mut results: Vec<FusionResult> = Vec::new();
    for candidate in inputs.drain(..) {
        let mut sources: Vec<RetrievalSource> = Vec::new();
        let mut rrf = 0.0;
        if let Some(fts) = candidate.fts {
            sources.push(RetrievalSource::Fts);
            rrf += FTS_WEIGHT / (RRF_K + fts.rank as f64);
        }
        if let Some(vector) = candidate.vector {
            sources.push(RetrievalSource::Vector);
            rrf += VECTOR_WEIGHT / (RRF_K + vector.rank as f64);
        }
        if let Some(graph) = candidate.graph {
            sources.push(RetrievalSource::Graph);
            rrf += GRAPH_WEIGHT / (RRF_K + graph.rank as f64);
        }
        if sources.is_empty() {
            continue;
        }
        let calibration = source_trust_factor(&candidate.source_trust, candidate.user_confirmed)
            * freshness_factor(&candidate.updated_at, now)
            * status_factor(&candidate.status);
        results.push(FusionResult {
            id: candidate.id,
            score: rrf * calibration,
            updated_at: candidate.updated_at,
            fts_rank: candidate.fts.map(|rank| rank.rank),
            vector_rank: candidate.vector.map(|rank| rank.rank),
            graph_depth: candidate.graph.map(|rank| rank.depth),
            sources,
        });
    }
    results.sort_by(|left, right| {
        right
            .score
            .partial_cmp(&left.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| direct_rank(left).cmp(&direct_rank(right)))
            .then_with(|| {
                left.graph_depth
                    .unwrap_or(u32::MAX)
                    .cmp(&right.graph_depth.unwrap_or(u32::MAX))
            })
            .then_with(|| right.updated_at.cmp(&left.updated_at))
            .then_with(|| left.id.cmp(&right.id))
    });
    results
}

fn direct_rank(result: &FusionResult) -> u32 {
    result
        .fts_rank
        .unwrap_or(u32::MAX)
        .min(result.vector_rank.unwrap_or(u32::MAX))
}
