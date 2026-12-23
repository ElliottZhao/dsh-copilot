# 媒体检索与派生索引迁入 Rust worker（Issue #76 切片）

- 状态：实现切片已落地（expand–contract）；旧 `MediaService` 与旧搜索测试保留，等 #78 切换删除。
- 位置：`crates/dsh-copilot-media-worker/src/media/search/`、`crates/dsh-copilot-media-worker/tests/media_search.rs`、`packages/media/test/media-search-contract.test.mjs`、`packages/media/test/golden/media-search-v1.json`。
- 依据：Issue #76、ADR-0015、`docs/architecture/media-worker-protocol.md`。

## 新增能力

| 领域 | Rust 位置与行为 |
|---|---|
| 分词/评分 | `search/text.rs`：确定性 NFKC 小写、Han unigram+bigram、分隔符/camelCase/字母数字拆分；`0.7*覆盖率 + 0.2*短语 + 0.1*出现次数` 词法评分、UTF-16 界定的 200 字符摘录、`compare_media_search_hits` 稳定排序、`media_search_docs_signature`。 |
| 派生 FTS 索引 | `search/index.rs`：`media_search_fts` + `media_search_index_meta`（沿用 v3 schema）；`inspect_search_index_state` 区分 ready/missing/stale/corrupt 并给出旧错误原因；缺失/损坏/版本不匹配自动重建；`media.search.index` 支持 status/rebuild/drop。证据只读（只读 `media_evidence`）。 |
| 过滤与覆盖 | `search/coverage.rs` + `search/mod.rs`：range 半开、modality 别名归一（transcript/speech→speech）、speaker 匿名标签（`SPEAKER_NN`）、精确 label（NFKC 归一）、speaker alignment 标注；全部在词法/语义排序前生效；`coverage`/`coverageStatement`/`coverageUnknown` 与 speaker coverage 不复用`coverage` 语义。 |
| 可选 embedding/混合 | `search/embedding.rs` + `search/mod.rs`：`embeddingKey` = 规范 JSON 的 sha256；向量按完整身份（模型/维度/textVersion/dtype/provider/backend）隔离，跨身份即 `embedding_index_unavailable` 降级；`media.search.embedding` 写入宿主提供的向量；hybrid 权重 0.65/0.35，minCosine 0.3，按旧公式融合；无 embedding 时显式 `embedding_not_configured` 降级到 lexical。 |
| 一致性 | `MediaCore::search_consistency_check/repair` + `media.search.consistency`：检查/修复缺失、损坏、版本不匹配与孤儿派生行；`rebuiltIndexes`/移除计数。 |
| RPC / TS 适配器 | `media.search`（幂等）+ `media.search.index`/`media.search.consistency`/`media.search.embedding`（需 idempotencyKey）；`RustMediaModule.search` 仅做 `this.#call('media.search', input, ctx)` 翻译，无 SQL/算法。共享方法黄金 `tests/media-methods-v1.json` 与 TS `methodPolicy` 同步。 |

## 契约扩展（#68 规则）

`MediaSearchResult` / `MediaSearchHit` 增补可选明细字段（coverage/index/retrieval/limits/requested/continuation/embeddingIndex 等）与
`MediaSearchCoverage*`、`MediaSearchIndexInfo`、`MediaSearchRetrieval`、`MediaEmbeddingModelInfo`、`MediaEmbeddingIndexInfo`、
`MediaSearchLimits`、`MediaSearchRequested`、`MediaSearchSpeakerAnnotation`；TS/Rust DTO 与 `packages/contracts/golden/v1.json` 同步更新，
`crates/dsh-copilot-contracts/tests/equivalence.rs` 与 TS schema 校验保持全绿。

## 真实测试

```bash
cargo test --manifest-path crates/dsh-copilot-media-worker/Cargo.toml --offline
pnpm --filter dsh-copilot-contracts test
pnpm --filter dsh-copilot-media test
node --test test/architecture-boundaries.test.mjs
```

Rust：`tests/media_search.rs`（词法排序/覆盖/过滤/索引缺失损坏版本不匹配重建/一致性修复/speaker+label/embedding 混合与降级）、
`tests/media_rpc.rs`（真实 worker 二进制走 `media.search`/`media.search.index`/`media.search.consistency`/`media.search.embedding`）。
TS：`media-search-contract.test.mjs` 用 `RustMediaModule.search` 经真实 worker 协议跑旧 TS 黄金（`golden/media-search-v1.json` 由旧
`search.ts` 生成并逐查询比对），并覆盖降级路径与损坏重建。

## 已知边界 / 后续票

- 分析器运行时（whisper/sherpa/ONNX/tag）归 #77；#76 只消费已有 `media_evidence`（transcript / sound_label / speaker_alignment）。
- 生产路径的查询 embedding 由 #77 的 host.infer 端口提供；#76 定义并测试了 `media.search.embedding` 与 `SearchEmbeddingQuery` 接缝。
- 旧 TS `MediaService.searchMedia` 与旧搜索测试在 #78 切换前保留（expand–contract），不得删除。
- 旧 TS 的 "eager 增量索引"（读写时同步）在 Rust 改为按需 rebuild；`append_evidence` 后下一次 search 会报告 rebuilt。
- 尚未迁移：inspect audio 模态、speech/tags/speakers/embedding 分析器、模型管理、默认侦察（#77/#55）。
