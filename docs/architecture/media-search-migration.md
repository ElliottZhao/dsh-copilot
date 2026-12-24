# 媒体检索与派生索引迁入 Rust worker（Issue #76，已由 #78 切换）

> **#79 最终验收修订（2026-12-24）**：本文件是分票实现记录；其中“未完成/未验收/旧实现仍保留”等表述以 [Spec #67 最终验收报告](../acceptance/spec-67-final-acceptance.md) 为准。win32-x64 的 Node 26.14 与 DSH Electron Node 24.22 加载、真实 DSH 0.3.0-rc.5 clean profile 最小全链路、打包内容校验与迁移后性能基线已实测；跨平台/代码签名、未迁入 Rust 的能力与旧 342 条测试的逐条等价迁移仍未完成。

- 状态：已切换并删除旧 TS `search.ts`/`MediaService.searchMedia` 与旧测试。生产 `media_search` 只经 `RustMediaModule.search` → `media.search` RPC。
- 位置：`crates/dsh-copilot-media-worker/src/media/search/`、`tests/media_search.rs`、`packages/media/src/tools.ts`、`packages/media/test/host-switch.test.mjs`。

## 能力

| 领域 | 行为 |
|---|---|
| 分词/评分 | 确定性 NFKC 小写、Han unigram+bigram、分隔符/camelCase/字母数字拆分；`0.7*覆盖率 + 0.2*短语 + 0.1*出现次数` 词法评分、UTF-16 界定的 200 字符摘录与稳定排序。 |
| 派生 FTS | `media_search_fts`/`media_search_index_meta`；区分 ready/missing/stale/corrupt，缺失/损坏/版本不匹配时从权威证据自动重建；权威证据只读。 |
| 过滤与覆盖 | range 半开、modality 归一、匿名 speaker 标签、精确 label 归一、speaker alignment 标注均在排序前生效；`coverage`/`coverageStatement`/`coverageUnknown` 保持“只在已索引范围无命中”语义。 |
| 可选 embedding/混合 | 宿主可经 `media.search.embedding` 写入带完整模型/维度/textVersion/dtype/provider/backend 身份的向量；hybrid 权重 0.65/0.35、minCosine 0.3；无 embedding 时显式降级 lexical 并报告 `embedding_not_configured`。 |
| 维护 | `media.search.index` status/rebuild/drop、`media.search.consistency` check/repair，隔离派生索引，不改写证据。 |
| RPC/适配器 | `RustMediaModule.search` 只翻译输入/ctx/deadline/signal，不写 SQL、不算分。 |

## 契约与测试

`MediaSearchRequest/Result/Hit` 及可选覆盖/索引/检索明细字段在 `packages/contracts/src/media.ts` 与 Rust `crates/dsh-copilot-contracts` 同步。真实 worker 测试覆盖排序/覆盖/过滤/重建/一致性修复/embedding 混合/降级；宿主 `host-switch.test.mjs` 验证 `media_search` 工具返回安全信封、no-hit 覆盖语义、query 过长错误和无 embedding 显式降级。

## 当前边界

- 补齐轮 3（#92）：宿主显式配置 `MediaRuntimeOptions.hostInfer = { port, target }` 并协商 `host-infer` 能力后，worker 经反向 `host.infer` 的 `embed` 操作生成 embedding 文档向量（`media.admin.index index:embedding action:rebuild`，全部向量/identity 校验后写入派生索引）与 `media.search` 的 hybrid/semantic 查询向量；无端口时 rebuild 返回 `ok:false` 且默认 hybrid 仍诚实降级 lexical（`embedding_not_configured`）。仓库仍**不内置**本地 CLAP/ONNX embedding provider，也不持有模型/凭据；宿主端口失败/非法输出不写半成品索引并返回诚实错误码。
- 旧 TS 的 eager 增量索引不再存在；Rust 按需重建并在结果中报告 rebuilt/reason。
- 仅搜索已有权威证据；转写/标签/embedding 分析器本身尚未迁移，因此当前真实数据主要来自结构证据/已存证据。
