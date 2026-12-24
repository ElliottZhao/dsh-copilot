//! Contract-level retrieval tests: real FTS5, pinned sqlite-vec, graph CTE, fusion, rerank and index maintenance.
use dsh_copilot_contracts::core::{
    Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef,
};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{
    MemoryKind, MemoryMaintainAction, MemoryMaintainRequest, MemoryRecallRequest,
    MemoryRememberRequest, RememberInput,
};
use dsh_copilot_contracts::ports::{
    EmbedRequest, EmbedResult, MemoryExtractionRequest, MemoryExtractionResult, MemoryModels,
    RerankRequest, RerankResult,
};
use dsh_copilot_memory_core::retrieval::fts;
use dsh_copilot_memory_core::retrieval::vector::PINNED_SQLITE_VEC_VERSION;
use dsh_copilot_memory_core::runtime::{EmbeddingRuntimeConfig, RerankRuntimeConfig};
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};
use std::collections::HashMap;
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

fn temp_dir(label: &str) -> PathBuf {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "dsh-memory-retrieval-{label}-{}-{nonce}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn vec_path() -> Option<String> {
    if let Ok(path) = std::env::var("DSH_MEMORY_SQLITE_VEC_PATH") {
        if std::path::Path::new(&path).exists() {
            return Some(path);
        }
    }
    let candidate = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("packages")
        .join("memory")
        .join("native")
        .join("sqlite-vec")
        .join("vec0.dll");
    if candidate.exists() {
        return Some(candidate.to_string_lossy().to_string());
    }
    None
}

fn actor() -> Actor {
    Actor {
        principal: Principal {
            id: "owner".to_string(),
            kind: PrincipalKind::Owner,
        },
        scopes: vec![
            ScopeRef {
                kind: ScopeKind::User,
                id: "owner".to_string(),
            },
            ScopeRef {
                kind: ScopeKind::Project,
                id: "proj-alpha".to_string(),
            },
            ScopeRef {
                kind: ScopeKind::Session,
                id: "sess-alpha".to_string(),
            },
        ],
        is_subagent: false,
        agent_id: None,
        cwd: None,
        roles: vec!["owner".to_string()],
    }
}
fn ctx() -> CallCtx {
    CallCtx {
        actor: actor(),
        purpose: CallPurpose::Tool,
        request_id: "req".to_string(),
        deadline: None,
        signal: None,
    }
}
fn runtime(now: &str, ids: &[&str]) -> CallRuntime {
    CallRuntime {
        now: Some(now.to_string()),
        ids: Some(ids.iter().map(|value| value.to_string()).collect()),
        ..Default::default()
    }
}
fn recall_req(query: &str) -> MemoryRecallRequest {
    MemoryRecallRequest {
        query: query.to_string(),
        scopes: Some(vec![ScopeRef {
            kind: ScopeKind::Project,
            id: "proj-alpha".to_string(),
        }]),
        kinds: None,
        statuses: None,
        include_history: None,
        limit: None,
        max_chars: None,
        deep: None,
        as_of: None,
        session_id: None,
    }
}

async fn candidate(engine: &MemoryEngine, content: &str, evidence_id: &str, id: &str, now: &str) {
    let result = engine
        .remember(
            MemoryRememberRequest::Candidate {
                input: RememberInput {
                    content: content.to_string(),
                    kind: MemoryKind::Fact,
                    scope: ScopeRef {
                        kind: ScopeKind::Project,
                        id: "proj-alpha".to_string(),
                    },
                    evidence_refs: None,
                    predicate: None,
                    confidence: Some(0.8),
                },
            },
            ctx(),
            runtime(now, &[evidence_id, id]),
        )
        .await
        .unwrap();
    assert!(result.accepted);
}

struct FakeModels {
    model: String,
    table: HashMap<String, Vec<f64>>,
    rerank_order: Option<Vec<u32>>,
    embed_delay: Duration,
    rerank_delay: Duration,
}
impl FakeModels {
    fn new(model: &str, table: &[(&str, Vec<f64>)]) -> Self {
        Self {
            model: model.to_string(),
            table: table
                .iter()
                .map(|(key, value)| (key.to_string(), value.clone()))
                .collect(),
            rerank_order: None,
            embed_delay: Duration::ZERO,
            rerank_delay: Duration::ZERO,
        }
    }
    fn with_rerank(mut self, order: &[u32]) -> Self {
        self.rerank_order = Some(order.to_vec());
        self
    }
}
impl MemoryModels for FakeModels {
    async fn extract_candidates(
        &self,
        _request: MemoryExtractionRequest,
        _ctx: CallCtx,
    ) -> Result<MemoryExtractionResult, DomainErrorInfo> {
        Err(DomainErrorInfo {
            code: DomainErrorCode::Unsupported,
            message: "not used".to_string(),
            retryable: false,
            details: None,
        })
    }
    async fn embed(
        &self,
        request: EmbedRequest,
        _ctx: CallCtx,
    ) -> Result<EmbedResult, DomainErrorInfo> {
        if !self.embed_delay.is_zero() {
            tokio::time::sleep(self.embed_delay).await;
        }
        let vectors = request
            .texts
            .iter()
            .map(|text| {
                self.table
                    .get(text)
                    .cloned()
                    .unwrap_or_else(|| vec![0.0, 0.0, 0.0])
            })
            .collect();
        Ok(EmbedResult {
            vectors,
            model: self.model.clone(),
        })
    }
    async fn rerank(
        &self,
        request: RerankRequest,
        _ctx: CallCtx,
    ) -> Result<RerankResult, DomainErrorInfo> {
        if !self.rerank_delay.is_zero() {
            tokio::time::sleep(self.rerank_delay).await;
        }
        let order = self
            .rerank_order
            .clone()
            .unwrap_or_else(|| (0..request.documents.len() as u32).collect());
        Ok(RerankResult {
            order,
            scores: None,
        })
    }
}

#[test]
fn tokenizer_keeps_latin_identifiers_and_han_bigrams_in_legacy_order() {
    assert_eq!(fts::index_tokens("The media worker."), "the media worker");
    assert_eq!(fts::index_tokens("记忆检索"), "记忆 忆检 检索 记 忆 检 索");
    assert_eq!(
        fts::query_tokens("Rust记忆检索"),
        vec!["rust", "记忆", "忆检", "检索"]
    );
    assert_eq!(fts::query_tokens("记忆"), vec!["记忆"]);
    assert_eq!(fts::query_tokens("记"), vec!["记"]);
    assert_eq!(
        fts::fts_match_expression(&["a\"b".to_string(), "c".to_string()]),
        "\"a\"\"b\" OR \"c\""
    );
    assert!(fts::token_matches_haystack(
        "rust-domain",
        "the rust domain core"
    ));
    assert!(!fts::token_matches_haystack("记忆", "记 忆"));
    assert_eq!(fts::estimate_tokens("记忆a"), 3);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_fts5_retrieval_matches_chinese_short_long_mixed_and_hard_filters() {
    let dir = temp_dir("fts");
    let path = dir.join("memory.sqlite");
    let engine = MemoryEngine::open(&path, OpenOptions::default())
        .await
        .unwrap();
    candidate(
        &engine,
        "记忆检索 uses Rust domain cores with postgresql-connection pooling",
        "ev1",
        "mem1",
        "2026-12-23T10:00:00.000Z",
    )
    .await;
    candidate(
        &engine,
        "记忆检索 should stay bounded",
        "ev2",
        "mem2",
        "2026-12-23T10:00:01.000Z",
    )
    .await;
    let rt = runtime("2026-12-23T11:00:00.000Z", &[]);
    for query in [
        "记忆检索",
        "记忆",
        "记",
        "Rust domain cores",
        "postgresql-connection",
    ] {
        let result = engine
            .recall(recall_req(query), ctx(), rt.clone())
            .await
            .unwrap();
        assert!(
            !result.items.is_empty(),
            "query {query} must match with real FTS5"
        );
        assert!(
            result.degraded.as_deref().unwrap_or(&[]).is_empty(),
            "query {query} must not fall back: {:?}",
            result.degraded
        );
    }
    let mut filtered = recall_req("记忆检索");
    filtered.kinds = Some(vec![MemoryKind::Decision]);
    assert_eq!(
        engine
            .recall(filtered, ctx(), rt.clone())
            .await
            .unwrap()
            .total,
        0
    );
    let mut history = recall_req("记忆检索");
    history.limit = Some(1);
    let limited = engine.recall(history, ctx(), rt).await.unwrap();
    assert_eq!(limited.total, 2);
    assert_eq!(limited.items.len(), 1);
    assert!(limited.truncated);
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn recursive_cte_graph_expansion_matches_bounded_depth_relation_and_entity_bridging() {
    let dir = temp_dir("graph");
    let path = dir.join("memory.sqlite");
    let engine = MemoryEngine::open(&path, OpenOptions::default())
        .await
        .unwrap();
    candidate(
        &engine,
        "graphroot anchor alpha",
        "ev-a",
        "mem_a",
        "2026-12-23T10:00:00.000Z",
    )
    .await;
    candidate(
        &engine,
        "graph node beta",
        "ev-b",
        "mem_b",
        "2026-12-23T10:00:01.000Z",
    )
    .await;
    candidate(
        &engine,
        "graph node gamma",
        "ev-c",
        "mem_c",
        "2026-12-23T10:00:02.000Z",
    )
    .await;
    candidate(
        &engine,
        "graph node delta",
        "ev-d",
        "mem_d",
        "2026-12-23T10:00:03.000Z",
    )
    .await;
    candidate(
        &engine,
        "graph node epsilon",
        "ev-e",
        "mem_e",
        "2026-12-23T10:00:04.000Z",
    )
    .await;
    candidate(
        &engine,
        "graph node foreign",
        "ev-f",
        "mem_f",
        "2026-12-23T10:00:05.000Z",
    )
    .await;
    candidate(
        &engine,
        "topicmark alpha",
        "ev-g",
        "mem_g",
        "2026-12-23T10:00:06.000Z",
    )
    .await;
    candidate(
        &engine,
        "topich beta",
        "ev-h",
        "mem_h",
        "2026-12-23T10:00:07.000Z",
    )
    .await;
    engine.close().await.unwrap();
    {
        let conn = rusqlite::Connection::open(&path).unwrap();
        let insert = |from: &str, relation: &str, to: &str| {
            conn.execute("INSERT INTO memory_relations(id, from_id, relation, to_id, weight, created_at) VALUES (?1, ?2, ?3, ?4, 1.0, '2026-12-23T10:10:00.000Z')", rusqlite::params![format!("rel_{from}_{relation}_{to}"), from, relation, to]).unwrap();
        };
        insert("mem_a", "references", "mem_b");
        insert("mem_b", "depends_on", "mem_c");
        insert("mem_c", "references", "mem_d");
        insert("mem_b", "mentions", "mem_e");
        insert("mem_e", "depends_on", "mem_f");
        insert("mem_f", "depends_on", "mem_b");
        insert("mem_g", "about", "entity:topic");
        insert("mem_h", "about", "entity:topic");
    }
    let engine = MemoryEngine::open(&path, OpenOptions::default())
        .await
        .unwrap();
    let base_rt = runtime("2026-12-23T11:00:00.000Z", &[]);
    let ids = |depth: u32, relations: Option<Vec<&str>>| {
        let mut rt = base_rt.clone();
        rt.graph_depth = Some(depth);
        rt.relations = relations.map(|values| values.into_iter().map(str::to_string).collect());
        rt
    };
    let query_ids = |mut result: dsh_copilot_contracts::memory::MemoryRecallResult| {
        let mut ids: Vec<String> = result.items.drain(..).map(|item| item.id).collect();
        ids.sort();
        ids
    };
    let req = || {
        let mut r = recall_req("graphroot");
        r.limit = Some(20);
        r
    };
    assert_eq!(
        query_ids(engine.recall(req(), ctx(), ids(0, None)).await.unwrap()),
        vec!["mem_a"]
    );
    assert_eq!(
        query_ids(engine.recall(req(), ctx(), ids(1, None)).await.unwrap()),
        vec!["mem_a", "mem_b"]
    );
    let depth2 = query_ids(engine.recall(req(), ctx(), ids(2, None)).await.unwrap());
    assert_eq!(depth2, vec!["mem_a", "mem_b", "mem_c", "mem_e", "mem_f"]);
    let filtered = query_ids(
        engine
            .recall(req(), ctx(), ids(3, Some(vec!["references"])))
            .await
            .unwrap(),
    );
    assert_eq!(filtered, vec!["mem_a", "mem_b"]);
    let mut topic = recall_req("topicmark");
    topic.limit = Some(20);
    assert_eq!(
        query_ids(
            engine
                .recall(topic.clone(), ctx(), ids(2, None))
                .await
                .unwrap()
        ),
        vec!["mem_g", "mem_h"]
    );
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_sqlite_vec_knn_fuses_with_fts_and_mismatched_spaces_degrade() {
    let Some(vec_extension) = vec_path() else {
        eprintln!("sqlite-vec native asset not staged; build packages/memory first");
        return;
    };
    let dir = temp_dir("vec");
    let path = dir.join("memory.sqlite");
    let options = OpenOptions {
        sqlite_vec_path: Some(vec_extension.clone()),
        ..Default::default()
    };
    let engine = MemoryEngine::open(&path, options.clone()).await.unwrap();
    assert_eq!(
        engine
            .sqlite_vec_version()
            .map(|value| value.trim_start_matches('v')),
        Some(PINNED_SQLITE_VEC_VERSION)
    );
    candidate(
        &engine,
        "alpha vector kernel",
        "ev-a",
        "mem_a",
        "2026-12-23T10:00:00.000Z",
    )
    .await;
    candidate(
        &engine,
        "beta vector kernel",
        "ev-b",
        "mem_b",
        "2026-12-23T10:00:01.000Z",
    )
    .await;
    candidate(
        &engine,
        "unrelated lexical text",
        "ev-c",
        "mem_c",
        "2026-12-23T10:00:02.000Z",
    )
    .await;
    let models = FakeModels::new(
        "fixed-embed-v1",
        &[
            ("alpha vector kernel", vec![1.0, 0.0, 0.0]),
            ("beta vector kernel", vec![0.8, 0.6, 0.0]),
            ("unrelated lexical text", vec![0.0, 0.0, 1.0]),
            ("semantic-only-probe", vec![1.0, 0.0, 0.0]),
        ],
    );
    let mut rt = runtime("2026-12-23T11:00:00.000Z", &[]);
    rt.embedding = Some(EmbeddingRuntimeConfig {
        model: "fixed-embed-v1".to_string(),
        dimension: 3,
        text_version: None,
    });
    let mut request = recall_req("semantic-only-probe");
    request.limit = Some(2);
    let result = engine
        .recall_with_models(request, ctx(), rt.clone(), None, &models)
        .await
        .unwrap();
    assert_eq!(
        result
            .items
            .iter()
            .map(|item| item.id.as_str())
            .collect::<Vec<_>>(),
        vec!["mem_a", "mem_b"]
    );
    assert!(
        result.degraded.as_deref().unwrap_or(&[]).is_empty(),
        "{:?}",
        result.degraded
    );
    let mut mismatched = rt.clone();
    mismatched.embedding = Some(EmbeddingRuntimeConfig {
        model: "other-model".to_string(),
        dimension: 3,
        text_version: None,
    });
    let mut req = recall_req("alpha vector kernel");
    req.limit = Some(5);
    let degraded = engine
        .recall_with_models(req.clone(), ctx(), mismatched, None, &models)
        .await
        .unwrap();
    assert!(
        degraded
            .degraded
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .any(|entry| entry == "embedding-space-mismatch"),
        "{:?}",
        degraded.degraded
    );
    assert!(
        degraded.items.iter().any(|item| item.id == "mem_a"),
        "lexical results survive vector degradation"
    );
    let mut wrong_dim = rt;
    wrong_dim.embedding = Some(EmbeddingRuntimeConfig {
        model: "fixed-embed-v1".to_string(),
        dimension: 2,
        text_version: None,
    });
    let degraded = engine
        .recall_with_models(req, ctx(), wrong_dim, None, &models)
        .await
        .unwrap();
    assert!(
        degraded
            .degraded
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .any(|entry| entry == "embedding-space-mismatch")
    );
    engine.close().await.unwrap();
    let conn = rusqlite::Connection::open(&path).unwrap();
    {
        let _guard = unsafe { rusqlite::LoadExtensionGuard::new(&conn).unwrap() };
        unsafe {
            conn.load_extension(&vec_extension, None::<&str>).unwrap();
        }
        let _guard = _guard;
    }
    let vec_tables: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND sql LIKE '%USING vec0%'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(vec_tables >= 1, "real vec0 virtual table must exist");
    let vectors: i64 = conn
        .query_row("SELECT COUNT(*) FROM commitment_vec_3", [], |row| {
            row.get(0)
        })
        .unwrap();
    let entries: i64 = conn
        .query_row("SELECT COUNT(*) FROM vector_entries", [], |row| row.get(0))
        .unwrap();
    assert_eq!(vectors, 3);
    assert_eq!(entries, 3);
    drop(conn);
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn deep_rerank_reorders_valid_results_and_degrades_invalid_or_timed_out_results() {
    let dir = temp_dir("rerank");
    let path = dir.join("memory.sqlite");
    let engine = MemoryEngine::open(&path, OpenOptions::default())
        .await
        .unwrap();
    candidate(
        &engine,
        "rerankmark alpha",
        "ev-a",
        "mem_a",
        "2026-12-23T10:00:00.000Z",
    )
    .await;
    candidate(
        &engine,
        "rerankmark beta",
        "ev-b",
        "mem_b",
        "2026-12-23T10:00:01.000Z",
    )
    .await;
    let mut rt = runtime("2026-12-23T11:00:00.000Z", &[]);
    rt.rerank = Some(RerankRuntimeConfig {
        model: None,
        max_candidates: Some(12),
        max_document_chars: Some(500),
        timeout_ms: None,
    });
    let mut req = recall_req("rerankmark");
    req.deep = Some(true);
    req.limit = Some(2);
    let base = engine.recall(req.clone(), ctx(), rt.clone()).await.unwrap();
    let base_ids: Vec<String> = base.items.iter().map(|item| item.id.clone()).collect();
    let models = FakeModels::new("unused", &[]).with_rerank(&[1, 0]);
    let result = engine
        .recall_with_models(req.clone(), ctx(), rt.clone(), None, &models)
        .await
        .unwrap();
    assert!(result.reranked.unwrap_or(false));
    assert_eq!(
        result
            .items
            .iter()
            .map(|item| item.id.clone())
            .collect::<Vec<_>>(),
        vec![base_ids[1].clone(), base_ids[0].clone()]
    );
    assert!(
        !result
            .degraded
            .as_deref()
            .unwrap_or(&[])
            .contains(&"deep-unavailable".to_string())
    );
    let invalid = FakeModels::new("unused", &[]).with_rerank(&[9]);
    let result = engine
        .recall_with_models(req.clone(), ctx(), rt.clone(), None, &invalid)
        .await
        .unwrap();
    assert_eq!(result.reranked, Some(false));
    assert!(
        result
            .degraded
            .as_deref()
            .unwrap_or(&[])
            .contains(&"rerank-invalid-result".to_string())
    );
    let mut timed_rt = rt;
    timed_rt.rerank.as_mut().unwrap().timeout_ms = Some(20);
    let mut slow = FakeModels::new("unused", &[]);
    slow.rerank_delay = Duration::from_millis(150);
    let started = Instant::now();
    let result = engine
        .recall_with_models(req, ctx(), timed_rt, None, &slow)
        .await
        .unwrap();
    assert_eq!(result.reranked, Some(false));
    assert!(
        result
            .degraded
            .as_deref()
            .unwrap_or(&[])
            .contains(&"deep-search-timeout".to_string()),
        "{:?}",
        result.degraded
    );
    assert!(
        started.elapsed() < Duration::from_millis(900),
        "rerank timeout must degrade within the budget"
    );
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn verify_detects_drifted_derived_indexes_and_rebuild_repairs_them_in_place() {
    let dir = temp_dir("maintain");
    let path = dir.join("memory.sqlite");
    let engine = MemoryEngine::open(&path, OpenOptions::default())
        .await
        .unwrap();
    candidate(
        &engine,
        "maintainmark alpha",
        "ev-a",
        "mem_a",
        "2026-12-23T10:00:00.000Z",
    )
    .await;
    candidate(
        &engine,
        "maintainmark beta",
        "ev-b",
        "mem_b",
        "2026-12-23T10:00:01.000Z",
    )
    .await;
    let rt = runtime("2026-12-23T11:00:00.000Z", &[]);
    let verify = engine
        .maintain(
            MemoryMaintainRequest {
                action: MemoryMaintainAction::VerifyIndex,
                compact: None,
            },
            ctx(),
            rt.clone(),
        )
        .await
        .unwrap();
    assert_eq!(verify.ok, true);
    assert_eq!(verify.index.as_ref().unwrap().missing, 0);
    assert_eq!(verify.index.as_ref().unwrap().expected, 2);
    {
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute(
            "DELETE FROM commitment_fts WHERE commitment_id = 'mem_a'",
            [],
        )
        .unwrap();
        conn.execute("INSERT INTO graph_edges(src_id, relation, dst_id, weight, origin) VALUES ('ghost', 'bogus', 'target', 1.0, 'derived')", []).unwrap();
    }
    let drifted = engine
        .maintain(
            MemoryMaintainRequest {
                action: MemoryMaintainAction::VerifyIndex,
                compact: None,
            },
            ctx(),
            rt.clone(),
        )
        .await
        .unwrap();
    assert_eq!(drifted.ok, false);
    assert!(drifted.index.as_ref().unwrap().missing >= 1);
    let rebuilt = engine
        .maintain(
            MemoryMaintainRequest {
                action: MemoryMaintainAction::RebuildIndex,
                compact: None,
            },
            ctx(),
            rt.clone(),
        )
        .await
        .unwrap();
    assert_eq!(rebuilt.ok, true);
    assert_eq!(rebuilt.index.as_ref().unwrap().repaired, true);
    let verified = engine
        .maintain(
            MemoryMaintainRequest {
                action: MemoryMaintainAction::VerifyIndex,
                compact: None,
            },
            ctx(),
            rt.clone(),
        )
        .await
        .unwrap();
    assert_eq!(verified.ok, true);
    let recalled = engine
        .recall(recall_req("maintainmark"), ctx(), rt)
        .await
        .unwrap();
    assert_eq!(recalled.total, 2);
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn forget_cascades_fts_vec0_graph_and_verify_then_rebuild_remain_consistent() {
    let Some(vec_extension) = vec_path() else {
        eprintln!("sqlite-vec native asset not staged; build packages/memory first");
        return;
    };
    let dir = temp_dir("forget");
    let path = dir.join("memory.sqlite");
    let engine = MemoryEngine::open(
        &path,
        OpenOptions {
            sqlite_vec_path: Some(vec_extension.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    candidate(
        &engine,
        "forgetmark alpha",
        "ev-a",
        "mem_a",
        "2026-12-23T10:00:00.000Z",
    )
    .await;
    candidate(
        &engine,
        "forgetmark beta",
        "ev-b",
        "mem_b",
        "2026-12-23T10:00:01.000Z",
    )
    .await;
    let models = FakeModels::new(
        "fixed-embed-v1",
        &[
            ("forgetmark alpha", vec![1.0, 0.0, 0.0]),
            ("forgetmark beta", vec![0.0, 1.0, 0.0]),
            ("forgetmark", vec![1.0, 0.0, 0.0]),
        ],
    );
    let mut rt = runtime("2026-12-23T11:00:00.000Z", &[]);
    rt.embedding = Some(EmbeddingRuntimeConfig {
        model: "fixed-embed-v1".to_string(),
        dimension: 3,
        text_version: None,
    });
    let populated = engine
        .recall_with_models(recall_req("forgetmark"), ctx(), rt.clone(), None, &models)
        .await
        .unwrap();
    assert_eq!(populated.total, 2);
    let forgotten = engine
        .govern(
            dsh_copilot_contracts::memory::MemoryGovernRequest::Forget {
                id: "mem_a".to_string(),
                reason: "ticket-71-cascade".to_string(),
                target: None,
                expected_rev: None,
            },
            ctx(),
            runtime("2026-12-23T11:00:00.000Z", &["audit_1"]),
        )
        .await
        .unwrap();
    assert_eq!(forgotten.deleted, Some(true));
    let after = engine
        .recall_with_models(recall_req("forgetmark"), ctx(), rt.clone(), None, &models)
        .await
        .unwrap();
    assert_eq!(after.total, 1);
    assert_eq!(after.items[0].id, "mem_b");
    let local = engine
        .recall(recall_req("alpha"), ctx(), rt.clone())
        .await
        .unwrap();
    assert_eq!(
        local.total, 0,
        "deleted evidence must no longer be FTS-searchable"
    );
    let verified = engine
        .maintain(
            MemoryMaintainRequest {
                action: MemoryMaintainAction::VerifyIndex,
                compact: None,
            },
            ctx(),
            rt.clone(),
        )
        .await
        .unwrap();
    assert_eq!(
        verified.ok, true,
        "deletion cascade leaves a consistent derived index"
    );
    let rebuilt = engine
        .maintain(
            MemoryMaintainRequest {
                action: MemoryMaintainAction::RebuildIndex,
                compact: None,
            },
            ctx(),
            rt.clone(),
        )
        .await
        .unwrap();
    assert_eq!(rebuilt.ok, true);
    let verified = engine
        .maintain(
            MemoryMaintainRequest {
                action: MemoryMaintainAction::VerifyIndex,
                compact: None,
            },
            ctx(),
            rt.clone(),
        )
        .await
        .unwrap();
    assert_eq!(verified.ok, true);
    let after_again = engine
        .recall_with_models(recall_req("forgetmark"), ctx(), rt, None, &models)
        .await
        .unwrap();
    assert_eq!(after_again.total, 1);
    engine.close().await.unwrap();
    let conn = rusqlite::Connection::open(&path).unwrap();
    let fts: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM commitment_fts WHERE commitment_id = 'mem_a'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let meta: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM vector_entries WHERE commitment_id = 'mem_a'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let graph: i64 = conn.query_row("SELECT COUNT(*) FROM graph_edges WHERE src_id = 'mem_a' OR dst_id = 'mem_a' OR dst_id = 'evidence:ev-a'", [], |row| row.get(0)).unwrap();
    assert_eq!((fts, meta, graph), (0, 0, 0));
    {
        let _guard = unsafe { rusqlite::LoadExtensionGuard::new(&conn).unwrap() };
        unsafe {
            conn.load_extension(&vec_extension, None::<&str>).unwrap();
        }
    }
    let vec_rows: i64 = conn
        .query_row("SELECT COUNT(*) FROM commitment_vec_3", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(
        vec_rows, 1,
        "deleted commitment's vec0 row must be purged too"
    );
    drop(conn);
    std::fs::remove_dir_all(&dir).ok();
}

#[derive(serde::Deserialize)]
struct RetrievalGolden {
    clock: String,
    actor: Actor,
    cases: Vec<RetrievalGoldenCase>,
}
#[derive(serde::Deserialize)]
struct RetrievalGoldenCase {
    name: String,
    request: MemoryRecallRequest,
    expected: dsh_copilot_contracts::memory::MemoryRecallResult,
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn frozen_retrieval_corpus_matches_legacy_ts_collection_order_ties_graph_and_chinese() {
    let fixture_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("packages")
        .join("memory")
        .join("test-support")
        .join("fixtures");
    let golden: RetrievalGolden = serde_json::from_str(
        &std::fs::read_to_string(fixture_dir.join("retrieval-golden.expected.json")).unwrap(),
    )
    .unwrap();
    let dir = temp_dir("golden-retrieval");
    let path = dir.join("memory.sqlite");
    std::fs::copy(fixture_dir.join("retrieval-corpus-v10.sqlite"), &path).unwrap();
    let engine = MemoryEngine::open(&path, OpenOptions::default())
        .await
        .unwrap();
    for case in &golden.cases {
        let context = CallCtx {
            actor: golden.actor.clone(),
            purpose: CallPurpose::Tool,
            request_id: format!("golden-{}", case.name),
            deadline: None,
            signal: None,
        };
        let rt = CallRuntime {
            now: Some(golden.clock.clone()),
            ids: Some(Vec::new()),
            ..Default::default()
        };
        let actual = engine
            .recall(case.request.clone(), context, rt)
            .await
            .unwrap();
        assert_eq!(
            actual, case.expected,
            "legacy retrieval golden mismatch for {}",
            case.name
        );
    }
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}
