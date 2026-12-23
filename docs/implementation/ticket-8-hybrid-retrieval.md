# 工单 #8 实现说明：混合语义检索（vec0 向量、限深图扩展与本地融合）

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：已实现；单测/类型检查/构建通过（2026-12-22）。
- 对应工单：GitHub #8；规格 #1。
- 分支/工作树：`ticket/8-hybrid-retrieval` / `dsh-copilot-worktrees/ticket-8`。实现过程中已合并集成分支 tip `7217583`（含 #2/#3/#4/#6/#7），并解决了 `service.ts` 的合并冲突。
- 主要新增文件：`packages/memory/src/vector-index.ts`、`graph-index.ts`、`fusion.ts`、`filters.ts`、`packages/memory/test/hybrid-retrieval.test.mjs`。
- 依赖：`packages/memory/package.json` / `pnpm-lock.yaml` 新增 `sqlite-vec@0.1.9`（Windows x64 平台包由 optionalDependencies 提供 `vec0.dll`）。

## 1. 模块边界与最小改动

- `retrieval.ts` 仍是检索编排入口：保留原有 FTS5 分词/索引函数与 `estimateTokens`，`search()` 改为 async，依次获取词法、向量、图三路候选并交给本地融合。三路各自 try/catch，任一路初始化或查询失败不会阻断其余路径。
- `vector-index.ts`：sqlite-vec 加载、按维度创建的 `vec0` 虚表、向量元数据表与 KNN/硬过滤 SQL。`VectorIndex` 构造失败（缺扩展/ABI 不匹配）只使向量路径降级，FTS/图仍可用，并在 `degraded` 标记 `vec-unavailable`。
- `graph-index.ts`：有类型边表与显式关系表、从账本重建、BFS 限深扩展（不是通用图引擎）。
- `fusion.ts`：纯函数 RRF 融合、去重、来源/新鲜度/状态校正、确定性 tie-break。
- `filters.ts`：抽取原 FTS 的硬过滤 SQL 生成器，FTS、vec0 子查询与 allowed-id 集合三处共用同一套 WHERE 条件，保证“硬过滤先于任何排序”。
- `ledger.ts` 仅一行：`new DatabaseSync(file, { allowExtension: true })`，使派生向量扩展可加载；**不新增 schema migration**（schema version 保持 #4 的 v3）。向量/图/FTS 均为派生索引表，沿用 #7 的约定在模块构造时以 `CREATE TABLE/INDEX IF NOT EXISTS` 幂等建立，可随时重建。
- `contracts.ts`：新增 `MemoryEmbeddingProvider`、`MemoryEmbeddingSpace`、`MemoryVectorEntry`、`MemoryRetrievalStatus`、`MemoryRelation`/`MemoryRelationInput`、`RetrievalRebuildReport`；`MemorySearchQuery`/`MemoryOwnerSearchQuery` 增加可选 `relations`、`graphDepth`；`MemoryStatusInfo` 增加 `retrieval`。
- `service.ts`：`search`/`searchForOwnerConsole` 改为 `await retrieval.search(...)` 并传递新参数与 `staleIds`；新增 `setEmbeddingProvider`、`recomputeVectors`、`getRetrievalStatus`、`listVectorMetadata`、`relate`、`listRelations`，`rebuildRetrievalIndex()` 返回分路径报告；`rememberCandidate`/`ingestTurn` 在账本事务提交后触发 pending 向量同步（失败只记录待处理，不影响已提交写）。
- `index.ts`：导出 `EMBEDDING_TEXT_VERSION`、`MAX_GRAPH_DEPTH`。`packages/memory/README.md` 增加本工单说明。

## 2. 硬过滤先于三路候选

`buildHardFilterSql()` 生成与 #7 相同的条件下推到每条路径：

- 作用域（`scopeKeys` 精确 `scope_type:scope_id` 集合；owner 控制台可 `scopeType` 或不过滤）；
- 类型 `kinds`、状态 `statuses`；
- 默认排除 `superseded/retracted/archived/rejected` 并应用 `valid_from <= now < valid_to`（`includeHistory: true` 才放开）；
- 证据敏感级始终 `<> 'secret'`，显式 `sensitivities` 只能再收窄。

`RetrievalIndex.search()` 先算出通过硬过滤的 `allowedIds` 集合：

- FTS5 查询的 WHERE 使用同一组条件；
- vec0 KNN 用 `v.embedding MATCH ? AND v.k = ? AND v.rowid IN (SELECT ... JOIN commitments ... LEFT JOIN evidence ... WHERE <硬过滤>)` 的 `rowid IN` 预过滤，先限定候选集再 KNN，避免跨作用域/秘密/过期向量进入 top-k（sqlite-vec 0.1.9 实测支持该子查询预过滤）；
- 图扩展期间，未在 `allowedIds` 中的承诺节点既不返回也不穿越；实体节点按作用域化 id 区分（claim 实体 id 含 `scope_type:scope_id`）；最后按 `allowedIds` 再过滤一次。

## 3. vec0 向量索引

- 真实加载 `sqlite-vec@0.1.9` 的 `vec0.dll`（`createRequire(import.meta.url)` 懒解析，加载失败只降级）；按维度创建 `commitment_vec_<dimension>`：`CREATE VIRTUAL TABLE IF NOT EXISTS ... USING vec0(embedding float[dim])`。
- `vector_spaces(model, dimension, text_version, generation, active, updated_at)`：记录已存在的向量空间与当前唯一 active 空间；`vector_entries(rowid INTEGER PRIMARY KEY AUTOINCREMENT, commitment_id, model, dimension, text_version, generation, stale, content_hash, ...)`：每个向量行的元数据。`vec0` 的 rowid 与本表 rowid 相同，查询时按元数据 join 回稳定 `commitment_id`。
- **BigInt 约束**：`node:sqlite` 对 vec0 整数 rowid 参数必须是 BigInt；插入/删除均显式 `BigInt(rowid)` 绑定。测试中除了真实走服务写入/搜索，还用临时 vec0 表断言 number rowid 抛错而 BigInt 成功。
- 向量文本：`embeddingText(row) = row.content`；文本版本常量 `EMBEDDING_TEXT_VERSION = 'commitment.content.v1'`。full recompute 的整批向量共享一个 `generation = gen_<uuid>`（生成批次），增量 pending 同步的批次各自生成新 generation。
- **KNN 查询**只使用当前 provider 的 `model + dimension + textVersion` 空间且 `stale = 0`：`SELECT v.rowid, v.distance, m.commitment_id ... ORDER BY v.distance ASC, m.commitment_id ASC`。不同模型的相同维度向量共存在同一个 `vec0` 表里，但被元数据与硬过滤子查询排除，不会混用。
- **切换模型**（`setEmbeddingProvider` 检测到 model/dimension/textVersion 任一变化）：事务内把全部旧 `vector_entries` 标记 `stale=1`，写入新 space 行并设 `active=1`（旧 space `active=0`），随后按新空间全量重算；新维度创建新的 vec0 表，旧维度表保留但永不参与查询。相同空间再次设置 provider 只做 pending 增量同步。
- **失败/待处理**：embedding 调用抛错、返回数量不符或维度/非有限值校验失败时，设置 `vectorError` 并保留 `pending`（`vector_entries` 中缺失/旧 content_hash 的承诺），不回滚/不改写账本；搜索继续走 FTS/图。`recomputeVectors()`/`rebuildRetrievalIndex()` 可重试，同空间重试时全部成功后才在一个事务里 `replaceSpaceVectors()` 替换。
- **stale 标注**：`staleOnlyCommitmentIds(activeSpace)` 找出只有 stale 向量、没有当前空间 fresh 向量的承诺；这些承诺在搜索结果卡上 `flags.stale = true`（与 #7 的证据 `retention_status !== 'active'` 取并集）。模型切换后若新空间重算失败，旧向量不再命中但 FTS 命中的卡片会标 `stale`；修复 provider 后 stale 标记消失。
- `listVectorMetadata()` 通过公共契约暴露 `{commitmentId, model, dimension, textVersion, generation, stale, contentHash}`。`getRetrievalStatus()` 返回 FTS/向量/图可用性、active space、fresh/stale/pending 计数与最后错误。

## 4. 有类型边的限深图扩展

- 图索引为派生表 `graph_edges(src_id, relation, dst_id, weight, origin)` + `graph_meta(signature)`；显式关系记录在账本拥有的 `memory_relations(id, from_id, relation, to_id, weight, created_at)`（以幂等 DDL 建立，避免与 #4 的 schema v3 迁移冲突）。`memory_relations` 属于账本侧关系元数据，物理删除承诺时必须一并清除（见第 8 节下游提示）。
- 派生边（每次 `rebuild()` 从账本重建，签名变化时自动重建）：
  - `supersedes`（新承诺 → 被取代承诺，来自 `supersedes_id`）；
  - `superseded_by`（旧承诺 → 新承诺，来自 `superseded_by_id`）；
  - `supported_by`（承诺 → `evidence:<id>`）；
  - `about`（承诺 → 同作用域 claim-key 实体 `claim:<scope_type>:<scope_id>:<sha256(key)[:16]>`，由注入的 `claimKeyForContent` 提取；与 #4/#5 冲突键语义共享）。
- 显式边通过公共契约 `service.relate({ fromId, relation, toId, weight? }, caller)` 写入：端点可以是当前 caller 可见的承诺 id 或 `entity:...` 实体节点 id；关系标签限制为小写标识符；两端不可见/不存在返回 `MEMORY_NOT_FOUND`；weight 0..10。`listRelations(caller)` 只列出端点可见的关系（实体节点视为结构元数据）。
- 遍历：`graphIndex.expand(seedIds, { maxDepth, relations, allowedIds })`，种子是 FTS（或降级词法回退）与向量候选的前 50 个。默认 `graphDepth = 2`，`0` 关闭，最大 `3`（`MAX_GRAPH_DEPTH`）；`relations` 为空数组时完全禁止穿越；指定时 SQL 只取 `relation IN (...)` 的边。
- 边按无向邻接扩展（同一条有类型边可从任一端到达另一端），关系标签始终保留。BFS 使用 `visited` 集合做环检测，每个节点最多取 128 条边，总预算 `MAX_GRAPH_EDGES=1024`、`MAX_GRAPH_NODES=256`、`MAX_GRAPH_RESULTS=100`；不会因环或稠密图爆炸。40 节点环在深度 3 下只返回 7 个结果。
- 图候选只有承诺节点进入结果；实体节点只作为中转。扩展出的承诺同样必须通过 `allowedIds`（硬过滤）；跨作用域边可存储但绝不会造成跨作用域泄漏。

## 5. 本地融合：RRF、去重、来源与新鲜度校正

`fusion.ts` 对每条唯一承诺（以承诺 id 去重后合并多路信号）计算：

- `rrf = 1/(60+ftsRank) + 1/(60+vectorRank) + 0.9/(60+graphRank)`（`RRF_K=60`，`FTS_WEIGHT=1`，`VECTOR_WEIGHT=1`，`GRAPH_WEIGHT=0.9`；graphRank 为 BFS 发现序号，按深度优先顺序稳定）。
- 乘性校正：`sourceTrustFactor`（`user_direct`/`user_statement`/`tool_result`/`file_observation`/`authoritative`/`verified` = 1.12；含 `model`/`inferred`/`external` = 0.9；其余 1.0；`user_confirmed` 再 ×1.04）× `freshnessFactor`（`0.5 + 0.5*exp(-ageDays/60)`，以注入时钟的 `updated_at` 计算，最新为 1.0、永不低到 0.5 以下）× `statusFactor`（active 1.04、candidate 1.0、disputed 0.98、历史状态 0.92）。
- 排序：score 降序 → 直接命中排名（FTS/向量最小 rank）升序 → 图深度升序 → `updated_at` 降序 → id 升序，完全确定。
- 同一条承诺被 FTS+向量+图多路命中只出现一次且 RRF 分数叠加（测试中同时命中 FTS 与向量的记录排在单路命中之前；图-only 关联节点也进入结果）；FTS-only 与 vector-only 候选在 top-k 窗口之外仍可经 RRF 进入结果。
- 证据卡标志：`candidate`/`disputed`/`expired`/`historical`/`userConfirmed` 沿用 #7/#4 的 `toRecord` 计算；`stale` = 向量 stale-only ∪ 证据 retention 非 active。

## 6. 公共契约与可选 embedding 接缝（供 #9 使用）

`MemoryService` 新增/扩展的公共方法：

- `setEmbeddingProvider(provider | undefined): Promise<MemoryRetrievalStatus>`：配置/清除确定性的 `MemoryEmbeddingProvider { model, dimension, textVersion?, embed(texts) }`。无效 provider 抛 `MEMORY_INVALID_INPUT`（不回显内容）。ticket #9 的 SiliconFlow 适配器只需实现该接口并在启动/配置热更新时调用本方法。
- `recomputeVectors(): Promise<MemoryRetrievalStatus>`：按当前 provider 全量重算。
- `getRetrievalStatus(): MemoryRetrievalStatus`（同时出现在 `getStatus().retrieval`）与 `listVectorMetadata()`。
- `relate(input, caller)` / `listRelations(caller)`：固定图关系与观察入口。
- `rebuildRetrievalIndex(): Promise<RetrievalRebuildReport>`：`{ fts:{ok,indexed,error?}, graph:{ok,edges,error?}, vectors:{ok,indexed,skipped,error?}, ledgerIntact }`。原返回 void 的调用方仍然兼容（等待 Promise 即可）。
- `search` / `searchForOwnerConsole` 新增可选 `graphDepth`（整数 0..3）与 `relations`（最多 32 个小写关系标签）；非法值抛 `MEMORY_INVALID_INPUT`，消息固定不回显输入。未传时默认 depth 2、全部关系。`memory_search` 工具 schema 保持不变（继承默认值与全部关系），高级关系过滤经服务公共契约使用，避免与 #4 的 tools schema 冲突。

写入侧：`rememberCandidate`/`ingestTurn` 提交账本事务后 `await retrieval.syncEmbeddings()`；`search` 开始前也会做一次 pending 同步。当前 provider 调用是同步等待的确定性接缝；#9 接入真实网络/超时/批大小/重试时应按预算包装 provider（或在预算外改为后台任务），语义仍是失败保留 pending。

## 7. 重建与失败隔离

`RetrievalIndex.rebuild()`：

1. 记录账本快照：`commitments` 数量/内容长度总和/最大 updated_at、`evidence` 数量、`commitment_revisions` 数量、`memory_relations` 数量。
2. FTS：强制重新 `CREATE VIRTUAL TABLE IF NOT EXISTS`（可恢复被 DROP/损坏的表），事务内清空并从 `commitments` 重灌 token；失败记录 `fts.ok=false`，搜索自动回退线性词法扫描（仍可作为图种子）。
3. 图：在单个 `BEGIN IMMEDIATE` 事务内清空并重灌所有派生边；插入失败触发回滚时旧派生边保留。
4. 向量：若已配置 provider 且向量扩展可用，先校验/激活空间，再分批重新嵌入全部承诺；**先完成所有 embedding 调用再在单事务 `replaceSpaceVectors()` 写回**，所以 embedding 失败不会留下半替换的当前空间向量（旧 fresh 向量仍可用，或切换场景下旧空间保持 stale）。未配置 provider 时报告 `vectors.skipped=true`（诚实说明无 provider 无法从文本重建向量）。
5. 重新取账本快照并比较 `ledgerIntact`；重建代码只写派生表，不写 `commitments`/`evidence`/`commitment_revisions`/`memory_relations`。

测试覆盖：直接 DROP FTS 表、清空 `graph_edges`、DROP 当前维度 vec0 表并清空 `vector_entries` 后 `rebuildRetrievalIndex()` 全路径恢复且账本快照一致；注入抛错的 embedding provider + 阻断 `graph_edges` 插入的临时 SQLite trigger 时，报告分别标记 vectors/graph 失败、FTS 成功、`ledgerIntact=true`、账本快照不变、旧图边因事务回滚仍可用；移除故障后再次重建全部恢复。

## 8. 下游工单提示（#9 / #11 / #14）

- #9：实现 `MemoryEmbeddingProvider`（SiliconFlow `/v1/embeddings`，单批最多 32，1024 维 BGE-M3 默认文本版本保持 `commitment.content.v1` 或显式传新版本触发重算）。无 key/关闭/失败时调用 `setEmbeddingProvider(undefined)` 或让 `embed` 失败即可自动回退 FTS/图；敏感级 `secret` 与凭证模式永不入账，本模块不会为它们生成向量。向量元数据/空间切换/过期已由本模块处理。
- #11：物理删除除删除承诺/FTS/vec0 图边外，还必须删除：`vector_entries`（及其 vec0 行，可调用 `RetrievalIndex.removeCommitment(id)`，它会清 FTS、`vector_entries`+vec0 行、incident `memory_relations` 与 `graph_edges`）、`vector_spaces` 中不再存在的空间（可选）、`graph_meta`（可按需重建）。`memory_relations` 以普通表创建（无外键，因为实体端点不是承诺），删除端点承诺时必须显式清理 incident 行。
- #14：可直接使用 `getRetrievalStatus()`/`getStatus().retrieval` 与 `rebuildRetrievalIndex()` 报告；降级状态包含 `vec-unavailable`、`fts-unavailable`。

## 9. 验收映射

命令：`pnpm --filter dsh-copilot-memory test`（47/47 通过）、根 `pnpm typecheck`、根 `pnpm build` 均通过。

| 验收点 | 覆盖测试（`test/hybrid-retrieval.test.mjs` 除非注明） |
| --- | --- |
| 硬过滤后组合 FTS5/vec0 KNN/限深图；任一路缺失其余可用 | `vec0 KNN uses fixed synthetic vectors...`（无 provider→无结果；仅向量命中）、`bounded graph expansion...`（FTS+图+实体）、`local fusion dedupes...`（FTS+向量+图同查询，含 55 条 filler 使 top-k 窗口真实截断）、`missing retrieval paths stay independent...`（无 provider、query embedding 抛错、FTS 表损坏回退词法仍可作图种子） |
| 固定合成向量排序、稳定 id、BigInt rowid | `vec0 KNN uses fixed synthetic vectors...`（固定 3 维向量期望严格顺序、增量写入后新 id 与新 rowid 对应、真实 `commitment_vec_3`/`vector_entries` 行、number rowid 抛错而 BigInt 成功） |
| 只走有类型边、关系过滤、2–3 跳预算、环检测、不爆炸不越界 | `bounded graph expansion...`（depth 0/1/2/3、relations 过滤、空 relations 禁用、环 f→b、跨作用域排除、实体节点中转、非法 depth/relation 报错、无可见权限端点/关系隐藏）、`graph expansion stays bounded on a dense cycle...`（40 节点环 depth 3 只 7 条） |
| 本地融合、去重、来源/新鲜度校正、candidate/disputed/stale 标注 | `local fusion dedupes...`（多路 RRF 排序、去重、user_direct > model_submitted、400 天旧记录被新记录反超、candidate/disputed flags）、`model switch with a failing embedder...`（stale flags） |
| 向量按模型/维度/文本版本/生成批次标记；过滤其他空间 | `vec0 KNN...`（metadata 字段与同批 generation）、`switching embedding model...`（同维度换模型旧向量被排除且 stale；不同维度新 vec0 表；generation 变化） |
| 切换模型全量重算并标记 stale，可恢复 | `switching embedding model...`（model-a→model-b→model-c dim4→`recomputeVectors()`）、`model switch with a failing embedder...`（切换至失败 provider：旧向量不参与、FTS 仍可用且卡片 stale；同模型恢复后待处理完成、stale 消失） |
| 派生 FTS/向量/图索引可从权威账本重建；失败不损坏账本 | `rebuild restores FTS, vector and graph indexes...`（DROP/清空三路派生索引后全量恢复、账本计数/证据/修订一致；embedding 抛错 + trigger 阻断图插入时 `ledgerIntact=true`、旧图边回滚保留、恢复后重建成功） |
| 公共契约观察测试 | 所有上述测试均经 `mountMemory` 的 `service` 公共方法（`rememberCandidate`、`search`、`searchForOwnerConsole`、`reject`、`confirm`、`ingestTurn`、`relate`、`setEmbeddingProvider`、`recomputeVectors`、`rebuildRetrievalIndex`、`listVectorMetadata`、`getRetrievalStatus`、`getStatus`）；仅用临时 SQLite 连接做夹具损坏、账本快照对比与真实 vec0/FTS 表存在性/BigInt 机制断言；不导入私有模块、不依赖内部表验证排序/融合核心行为 |

## 10. 风险与限制

- **sqlite-vec pre-v1 与平台扩展**：仍在 Windows x64 `vec0.dll` 上验证；真实 1024 维 BGE-M3 与大规模性能未在本工单验证（#9/#14/#15）。换维度时旧 vec0 表保留占用磁盘直至后续清理。
- **vector KNN 候选窗口**：当前 `k = min(pool, 硬过滤后候选数)`，pool 上限 200；极大规模下可能截断相关向量，属已知 v1 权衡。所有候选仍需硬过滤，无泄漏。
- **线性允许集与全量图重建**：每次检索计算 `allowedIds`，图签名变化时重建全量边；v1 规模可接受，规模扩大后可改为增量维护/缓存（#14/#15）。
- **图语义为轻量关系扩展**：无向遍历 + 关系过滤 + 深度预算；不做实体消歧/推理/PageRank，实体 id 由确定性 claim key 哈希与显式 `entity:` 输入决定。`memory_relations` 为普通表、无外键（实体端点非承诺），物理删除必须显式清理（见第 8 节）。
- **写入侧 embedding 同步**：目前 `rememberCandidate`/`ingestTurn` await pending 同步；真实 SiliconFlow 适配器（#9）必须加超时/预算/重试，避免网络阻塞写入或召回（失败会保持 pending，不影响已提交账本）。
- **stale 语义**：本工单中 `flags.stale` 除原有证据 retention 外，表示“当前 embedding 空间缺少 fresh 向量但存在旧空间 stale 向量”；未配置 provider 时不会因此标 stale。
- **融合参数**（RRF k=60、权重 1/1/0.9、trust 1.12/0.9、freshness 60 天衰减、status 1.04/0.98/0.92）为确定性初始值，#15 评测后可调参；测试固定期望基于这些常数与固定向量/时间戳。
- **合并提示**：`service.ts` / `contracts.ts` / `ledger.ts` 也被 #4/#6 修改；本分支已合并 `7217583` 并在 `service.ts` 手工合并了双方新增方法。合并后续 tip 时请保留：新检索 async/await 调用方式、`toRecord` 的 `extraStale` 参数、`buildSearchResult` 的 `staleIds` 参数、`validateGraphSearchOptions` 校验，以及 #4 的治理方法。