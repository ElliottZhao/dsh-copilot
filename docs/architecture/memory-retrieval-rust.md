# 记忆检索与派生索引 Rust 内核（Issue #71）

> **#79 最终验收修订（2026-12-24）**：本文件是分票实现记录；其中“未完成/未验收/旧实现仍保留”等表述以 [Spec #67 最终验收报告](../acceptance/spec-67-final-acceptance.md) 为准。win32-x64 的 Node 26.14 与 DSH Electron Node 24.22 加载、真实 DSH 0.3.0-rc.5 clean profile 最小全链路、打包内容校验与迁移后性能基线已实测；跨平台/代码签名、未迁入 Rust 的能力与旧 342 条测试的逐条等价迁移仍未完成。

- 状态：已实现（expand–contract；旧 TypeScript 实现保留到 #73 切换删除，#70/#72 继续扩展治理/保留）
- 日期：2026-12-24
- 上位决策：[ADR-0015](../adr/0015-host-agnostic-domain-seams-and-rust-core.md)、[Spec #67](domain-contracts.md)
- 范围：FTS5、可选 sqlite-vec KNN、递归 CTE 图扩展、RRF 融合、MemoryModels 端口重排、派生索引重建/校验、硬删除级联。

## 1. 结构

| 位置 | 职责 |
|---|---|
| `crates/dsh-copilot-memory-core/src/retrieval/fts.rs` | 旧 TS tokenizer 等价实现（NFKC、lowercase、拉丁完整 token、Han bigram/unigram、diacritics tokenizer）、FTS5 schema、重建与增量写入。 |
| `src/retrieval/filter.rs` | 共享硬过滤 SQL：作用域、kind/status、有效性历史、as-of、秘密敏感级（commitment 与 evidence 均不得为 secret）。 |
| `src/retrieval/vector.rs` | `vector_spaces/vector_entries` 元数据、固定 `sqlite-vec 0.1.9` 扩展加载与 `vec_version()` 校验、待嵌入集合、带账本复核的批量写入/重建、真实 vec0 KNN、孤儿 vec0 行清理。 |
| `src/retrieval/graph.rs` | 由 commitments/relations 派生的 typed-edge 索引、`about` claim 派生（与旧 hash 一致）、`WITH RECURSIVE reach` 递归 CTE 可达性与旧 BFS 稳定顺序/深度/关系过滤/预算。 |
| `src/retrieval/fusion.rs` | RRF_K=60，FTS/vector 权重 1、graph 0.9；source trust、freshness、status 校准与全部平局规则。 |
| `src/retrieval/search.rs` | 完整检索管线：FTS5 → 失败时确定性 fallback → 可选向量 → 图 → 融合；输出 `total`、stale 标记与退化标签。 |
| `src/engine.rs` | 既有单写线程 + 有界读线程不变；新增模型阶段编排：读线程准备 → 宿主 `MemoryModels.embed/rerank` → 写线程校验写入 → 读线程最终分页。 |
| `src/governance/write.rs` | 合并后的 #70 治理写入口：`insert_commitment` 同事务调用 FTS 行更新与 graph sync，覆盖 candidate/proposal/correction/supersession/task promotion 新承诺。 |
| `src/napi_bridge.rs` | `recallWithModels` / `maintainWithModels` 接收异步 JS callback（只传模型请求/结果），`govern forget` 路由到级联。 |
| `packages/memory/src/adapters/napi-memory-module.ts` | 仅翻译 `MemoryModels` 端口、embedding/rerank 配置、`AbortSignal`；不含检索 SQL/评分算法。支持 `models`、`embedding`、`rerank`、`sqliteVecPath`。 |
| `packages/memory/scripts/build-native.mjs` | cargo 构建后从 lockfile 锁定的 npm `sqlite-vec` 资产复制到 `native/sqlite-vec/vec0.{dll,so,dylib}`；强制包版本 `0.1.9`；`package.json#files` 随包分发。 |

根 Cargo workspace 未建立；只扩展了 `dsh-copilot-memory-core/Cargo.toml` 与它自己的 `Cargo.lock`（新增 `unicode-normalization` 及 `load_extension`/`tokio` time+macros features）。未改 `packages/contracts` 的 DTO（检索调优/模型元数据走 runtime-only JSON）。

## 2. 检索语义

- FTS 索引/查询 token 与旧 TS 源码一致：Han run 索引 bigram 后 unigram，查询单字用 unigram、多字用 bigram；Latin 标识符完整包装为 FTS phrase，OR 连接；`bm25(commitment_fts)` 升序参与词法候选排序。
- 旧词法评分保留：整句小写子串 +100、每个查询 token 命中 +2、active +1；排序 score 降序 → bm25 升序 → updatedAt 降序 → id 升序；候选池 `min(200,max(50,limit*8))`。
- FTS 表不可用或行数漂移时，读连接不写库，使用旧确定性 substring fallback，并在有回退命中时输出 `fts-fallback`。
- 融合去重后 `total` 为融合候选数（预算截断前的集合）；Rank 依次由 FTS 候选顺序、KNN 距离/id、图扩张 rank 提供。分数相同时按直接 rank、graph depth、updatedAt、id。
- 支持过滤：scopes（只能收窄 Actor.scopes）、kinds、statuses、includeHistory、limit、maxChars、asOf；运行时额外支持 graphDepth/relations（不改变公共 DTO）。
- 数据硬约束：commitment 或 evidence sensitivity 为 secret 均被排除；向量写入前再次检查账本 hash/敏感级/凭据形态；外部查询文本疑似凭据时不请求 query embedding 并输出 `external-inference-off`。

## 3. 模型端口与降级

`MemoryModels` 仍由 TypeScript 实现（含凭据解析）；Rust 决定何时调用、校验并消费结果：

- `embed`: 期望模型名等于配置、每批向量数等于文本数、每个向量维度等于 space.dimension、全部有限值。待嵌入/查询向量经校验后才进入 vec0。
- `rerank`: 验证 order 非空、长度不超过候选数、索引在范围内且不重复；有效结果按返回顺序重排候选并把其余原序追加；无效结果输出 `rerank-invalid-result` 并保持融合顺序。
- 写入验证在 Rust 的单写事务内重新读取 authoritative 行，删除/改内容/策略撤销后旧模型结果不会写回（与旧 TS validator 语义一致）。
- 向量空间元数据 `(model, dimension, text_version, generation)` 持久化；重建时模型空间切换先把旧向量标 stale 再激活新空间；读检索遇到配置与 active space 不匹配只降级，不混用空间。

| 降级标签 | 触发 |
|---|---|
| `fts-fallback` | FTS 不可用/计数漂移，使用本地 substring 候选且非空 |
| `embedding-space-mismatch` | 配置 space 与 active space 不同，跳过向量路径 |
| `embedding-model-mismatch` / `embedding-dimension-mismatch` | 宿主返回的模型/向量维度与配置不符，跳过向量路径 |
| `vector-failed` | 宿主 embedding 失败/超时、写入失败或 vec0 查询失败；保留词法/图结果 |
| `external-inference-off` | 查询疑似凭据，不请求外部 query embedding |
| `graph-failed` | 图查询失败，FTS/向量仍可用 |
| `rerank-no-candidates` / `rerank-invalid-result` / `rerank-failed` | 深查重排无可用候选、非法排序或宿主失败；保持原融合顺序 |
| `deep-search-timeout` | 重排调用超过 `rerank.timeoutMs` 或深查预算 |
| `deep-unavailable` | `deep:true` 但未提供重排模型配置/端口（原有行为） |
| `budget-exhausted` | 最终卡片字符/token 预算截断 |

## 4. 预算、取消与线程

- 自动召回默认软预算 800ms，deep 为 3000ms；`CallCtx.deadline` 可更早，取两者较小值。SQLite 扫描全部在有界 reader 线程上，写/派生嵌入在 writer 线程短事务中；Node 事件循环只等待异步 Promise。
- `AbortSignal` → `MemoryCore.cancel(token)` → Rust `AtomicBool`；模型等待每 10ms 检查取消，取消后不再等待挂起的 JS Promise，返回 `CANCELLED`。
- 模型阶段耗尽是显式降级：自动召回在软预算后仍为最终本地读取保留最多 100ms 的 small grace（不得超过调用方 hard deadline），因此慢 query embedding 不会丢弃本地 FTS/graph 命中；若 hard deadline 已到则返回 `DEADLINE_EXCEEDED`。
- 重排受 `min(剩余深查预算, rerank.timeoutMs)` 限制；预算内失败降级返回原序，不阻塞扫描。
- 未提供 `MemoryModels` 时 `recall` 仍走纯本地 FTS+graph 路径，保持既有行为。

## 5. 索引生命周期与维护

- open（writer）执行迁移后：`initialize_derived` 创建 FTS/vector 元数据/graph schema，按计数重建漂移 FTS、按 signature 同步 graph。每个连接（writer + reader）独立加载已校验版本的可选 sqlite-vec；无扩展/版本不符时只在向量路径降级。
- `remember candidate` 在同一写事务内写 commitments 后更新该行 FTS 行并同步 graph signature/edges；旧 TS 实现与旧测试不受影响。
- `maintain rebuild-index`：writer 短事务重建 FTS5 与 graph（丢弃并重建派生表，动不了 authoritative 表），携带 embedding 配置+模型时再嵌入全部可嵌入 commitments 并 `replaceSpaceVectors`（清孤儿 vec0/旧条目）；嵌入失败只把 index.ok 置 false 并保留 FTS/graph 修复。
- `maintain verify-index`：在 reader 连接只读比较 FTS 缺失/多余/重复、graph 缺失/多余边与 signature、vector metadata hash/孤儿、以及加载扩展时的 vec0 行数差异。`MemoryIndexReport` 的 expected/indexed/missing 映射 FTS 统计，ok 综合三路。
- 与已合并的 #70/#72 治理/保留实现协作：完整 `govern forget` 级联继续由 `govern.rs` 执行；writer 在成功写用例（govern/transfer/transfer stream/maintain）后调用 `prune_orphans` + `sync_fts_if_needed` + `sync_graph_if_needed`，删除/纠错/导入后无孤儿 FTS/vec0 元数据、graph signature 与边集恢复一致。`maintenance.rs` 的 rebuild/verify 已接入 `retrieval::rebuild_derived`/`verify_derived`，保留 #72 的 `memory_maintenance_index` 检查。

## 6. 黄金对照与契约测试

- 既有 `legacy-v10.sqlite` / `legacy-v9.sqlite` 与 `legacy-recall.expected.json` 10 例仍通过（`tests/engine.rs` 9 个旧测试全绿）。
- 新增 `test-support/fixtures/retrieval-corpus-v10.sqlite` 与 `retrieval-golden.expected.json`：由旧 TS `MemoryService.search` 固定生成，覆盖同分同时间按 id 平局、中文长/短/混合查询、默认图深度邻居、limit 截断与 total；`tests/retrieval.rs` 从冻结文件复制运行并要求逐字段相等。旧生成脚本（`generate-retrieval-golden.mjs`）因 import 已删除模块而移除，冻结数据来源与刷新约束见 `test-support/fixtures/README.md`，测试不运行旧 TS。
- Rust 新增 8 个检索测试：真实 FTS5 中文混合、真实 sqlite-vec 0.1.9 加载+vec0 表/行数+KNN、图递归 CTE 深度/关系/实体桥接、深查重排成功/非法/超时、verify 漂移+rebuild 修复、forget 三路级联、预算/取消。
- TS `packages/memory/test/memory-core-retrieval.test.mjs` 5 个真实 addon 测试：MemoryModels 异步 callback 的向量 KNN/模型维度/space 不匹配、深查重排、800ms 慢端口降级（返回本地词法结果）、forget 级联后 verify/rebuild、AbortSignal 取消挂起模型调用。
- 旧 TS/旧测试仍全绿，生产未加回退开关；旧检索算法未删除，待 #73 一次切换。

## 7. 已运行验证

```sh
cargo test --manifest-path crates/dsh-copilot-memory-core/Cargo.toml --offline
# engine 9 + retrieval 8 + merged governance 5 + governance/retention 4 + portability 4 + background 2 + transfer_stream 3 + skills 1 + task_experience 1 全部通过

node --test packages/memory/test/memory-core-contract.test.mjs packages/memory/test/memory-core-plugin.test.mjs packages/memory/test/memory-core-retrieval.test.mjs
# 旧 6 + 新 5 全部通过（真实 Node 26.14 addon + sqlite-vec DLL）

pnpm --filter dsh-copilot-memory test
# build（release addon + 固定 vec 资产）后 memory 437/437 通过（旧 TS 检索/混合检索/embedding + 新治理/保留/流转测试）

pnpm typecheck
# contracts + memory + media + root 全通过

pnpm test
# contracts + architecture boundaries + memory 437 + media 全部通过
```

## 8. 已知边界/后续扩展

- 未修改 `MemoryModule` 公共 DTO；graphDepth/relations、embedding/rerank 配置通过 `CallRuntime` runtime-only JSON（TS 适配器 options）传入，模型仍只能经 `MemoryModels` 端口。
- 重排候选上限内部夹取到 20（与 recall `limit` 上限一致）；旧 TS 配置可到 30，如需完全覆盖 #73 可放宽内部 warm read 上限。
- `maintain` 的全部动作与完整 `govern` 已由合并入本分支的 #70/#72 实现提供；本票的 model-aware `maintain_with_models` 与索引 rebuild/verify 已接入其事务与 `memory_maintenance_index` 语义。
- 派生索引在 open 时同步修复，若需要不阻塞 open 的后台修复可在 #72 调度层调整；读连接遇到漂移走 FTS fallback，图索引漂移需 rebuild/verify。
- sqlite-vec 资产来自 npm `sqlite-vec@0.1.9` 可选平台包；构建脚本在 win32-x64 实测加载 `vec0.dll` 并通过 `vec_version()` 校验，其它平台需 CI 原生矩阵验证。
- `forget envelope`/软保留的完整审计与外键级联由合并后的 #72 实现；writer 后同步负责保证检索派生索引与最终账本一致。
- 旧 TS 检索实现/SQL 仍保留（#73 切换时删除）；新增 TS 适配器没有检索算法或检索 SQL。
