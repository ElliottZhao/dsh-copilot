# 工单 #9 实现说明：外部向量与凭据（SiliconFlow embedding、凭据设置与本地回退）

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：已实现；离线契约/集成测试、类型检查与构建通过（2026-12-22）。
- 对应工单：GitHub #9；规格 #1。
- 分支/工作树：`ticket/9-external-embeddings` / `dsh-copilot-worktrees/ticket-9`。实现期间合并集成分支 tip `47c5a39`（#12）、`ccdcdd5`（#5/#12）、`b4b2bae`（#12 竞态修复）；合并无冲突。
- 新增/主要修改：`packages/memory/src/external-embeddings.ts`、`src/secrets.ts`、`src/contracts.ts`（Config schema 与 embedding 字段）、`src/index.ts`（Host 凭据/事件接线）、`src/service.ts`（热配置 getter、外部向量运行状态、proposeCommitment 写入后同步）、`src/retrieval.ts`（外部化 gate、批大小、请求前过滤）、`src/vector-index.ts`（secret 行排除、content_hash 新鲜度匹配）、`packages/memory/client.js`（只读“外部向量”状态区）、`test/external-embeddings.test.mjs`（新增 12 项离线契约/集成测试）、`packages/memory/README.md`。
- 依赖：新增运行时依赖 `@deepseek-ai/schemastery@3.20.1`（与宿主 DSH 0.3.0-rc.4 使用的版本一致），仅用于声明非敏感 Cordis Config schema 与 `.volatile()` 字段；不新增网络/HTTP 库，embedding 使用内置 `fetch`。

## 1. 凭据与页面

- 密钥只存在于宿主 credentials 的共享引用 `SILICONFLOW_API_KEY`；Config schema 与 `resolveMemoryConfig` 均没有 `apiKey` 之类的明文字段，未知配置字段不会被复制到服务状态或页面。
- `ExternalEmbeddingRuntime` 只通过宿主公开接缝 `ctx.get('credentials')` 使用 `describe(ref)` 判断可用性；`resolve(ref)` 由 `SiliconFlowEmbeddingProvider` 在**每一次 `embed()` 操作开始时**重新调用（每个 HTTP 批次共享该次操作内的一次 resolve，不跨操作保存）。没有 credentials 服务时按宿主接缝约定回退到启动环境变量。密钥只放在本次操作的局部变量和 `Authorization: Bearer ...` 请求头中；不写入数据库、不进日志、错误消息、status 或前端响应。
- `src/index.ts`：启动时 `await runtime.refresh()`（异步 apply 仅做 describe 检查；账本为空时不发起网络请求）；监听 `loader/volatile-update`（配置热更新）与宿主 `credentials/reference-updated`（页面替换/清除 key 后事件）并串行刷新 provider 注册；可选 credentials 服务稍后注入/卸载时也刷新。插件卸载/热重载时释放监听器和运行时引用。
- 凭据设置页沿用 #2 的原生 `remote.credentials.describe/set/unset`：显示已配置、来源、可写性，支持替换与显式清除，输入框不保留值，不回显明文；`client.js` 在收到 `credentials/reference-updated` 时刷新状态。
- 页面新增只读“外部向量（SiliconFlow）”区：模型/维度/端点/批大小/超时/重试/总开关/externalInference 开关/关闭范围，以及当前向量空间（模型、fresh/pending/stale）和最近错误；状态来自 `MemoryService.getStatus()` 的非敏感 `externalEmbedding` 与 `retrieval.vectors`。

## 2. 非敏感配置与热生效

`packages/memory/src/contracts.ts` 导出 `Config`（`Schema<MemoryConfig>`）供 Cordis 校验。新增字段与非敏感默认值：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `embeddingEnabled` | `true` | 有 key 时默认启用；false 完全本地。volatile |
| `embeddingModel` | `BAAI/bge-m3` | 模型 ID；切换触发全量重算。volatile |
| `embeddingDimension` | `1024` | 模型输出维度；切换触发全量重算。volatile |
| `embeddingEndpoint` | `https://api.siliconflow.cn` | http(s) base；规范化后追加 `/v1/embeddings`（已带 `/v1` 或完整路径不重复追加，去除 userinfo/query/hash）。volatile |
| `embeddingTimeoutMs` | `8000` | 单次请求超时（含读取 JSON），越界回退默认。volatile |
| `embeddingBatchSize` | `32` | 1..32；适配器与检索层都强制不超过 32。volatile |
| `embeddingMaxRetries` | `2` | 0..5；仅 408/429/5xx/超时/网络错误重试，指数退避。volatile |
| `externalInference` | `true` | 全局外部推理开关；false 时不注册 provider、不发任何外部请求。volatile |
| `externalInferenceOffScopes` | `[]` | 关闭外部推理的范围列表：`type`（如 `task`/`session`）或 `type:id`（如 `session:s1`、`project:<git-project-id>`），最多 200 项。volatile |

`resolveMemoryConfig` 会解包 Cordis volatile 引用（`.get()`），服务构造函数接收配置 getter，`MemoryService.config` 是每次访问重新解析的 getter；`EmbeddingRuntime` 的 `getConfig` 指向同一 getter。`Schema` 中除 embedding/外部推理字段外的既有字段保持普通（非 volatile）以不改变既有热重载语义；只有本工单字段使用 `.volatile()`。

热路径：
- 仅端点/超时/批大小/重试/关闭范围变化：`loader/volatile-update` → `runtime.refresh()` → 同一 provider 空间 `setEmbeddingProvider` → 增量 pending 同步；不 remount、不重复全量重算（测试断言 service 实例与 generation 不变）。下一次查询使用新端点/限额。
- `embeddingEnabled: false` / `externalInference: false`：runtime 清除 provider（`setEmbeddingProvider(undefined)`），检索只走本地 FTS/图；重新开启后恢复 provider（同空间无需全量重算时复用已有 fresh 向量）。
- 模型/维度/文本版本变化：`RetrievalIndex.setEmbeddingProvider` 在事务中 `markAllStale` + 激活新空间（新 generation）并全量重算；旧空间向量保持 `stale=1` 永不参与 KNN，搜索结果只来自当前空间；重算成功后卡片 `flags.stale=false`，失败时旧向量不混用且 FTS 命中卡片带 stale/错误。

## 3. 请求契约与最小外发

- `POST <endpoint>/v1/embeddings`，Header 仅 `Content-Type: application/json` 与 `Authorization: Bearer <per-operation resolved key>`；Body 严格为 `{ model, input: [句子片段...] }`（不发送 `encoding_format` 等可选字段）。
- 单批硬上限 32：适配器按配置的 `embeddingBatchSize`（1..32）切批；超过 32 项必然拆成多次请求（固定夹具：33 项 → 输入长度 `[32, 1]`）。检索层也按 `provider.batchSize` 分批，增量与全量一致。
- 文档向量只使用 `embeddingText(row) = row.content`（账本已按 `maxExcerptChars` 有界的承诺原文），不发送 `evidence.excerpt`/工具完整输出/账本列表/系统提示；查询向量只发送当前 query 文本。集成测试以超长工具输出证据夹具证明请求体不含 `evidence.excerpt`/sourceRef/其他记忆文本。
- 响应按 OpenAI/SiliconFlow 形状解析 `{data:[{index, embedding}]}`，按 `index` 排序、长度等于输入数；每个向量必须长度等于 `embeddingDimension` 且全部有限，否则判校验失败；不校验回显 model 字段（避免厂商别名差异），向量元数据一律记入本次配置的模型/维度/文本版本空间。

## 4. 外发边界（多层 gate）

1. **写入层（既有）**：`rememberCandidate`/`proposeCommitment`/纠正/技能等拒绝 `sensitivity=secret` 或 `containsSecretLikeText` 内容（`MEMORY_CONTENT_BLOCKED`），不写入账本。
2. **向量候选层（SQL）**：`vector-index.ts` 的 `pendingCommitments`/`allCommitments` join evidence，排除 commitment 或 evidence `sensitivity='secret'` 的行；secret 行不计入 pending/fresh、不参与全量重算。`search` 的 KNN 子查询额外要求 `m2.content_hash = c.content_hash`，内容变化后旧向量不会被误用。
3. **检索/外部化层**：`RetrievalIndex.embeddableRow` 再排除 `containsSecretLikeText(text)`、provider `allowsText`（命中关闭范围/全局关）失败的行；查询侧检查 `containsSecretLikeText(query)` 与 `provider.allowsQuery(scopeKeys, scopeType)`。关闭范围规则：请求 scope 集合中任一范围命中关闭项（`type:id` 或类型级 `type`）时，该次搜索不发 query embedding；owner console 无显式范围且存在关闭项时也保守跳过 query embedding。文档按各自承诺 scope 独立判断。
4. **适配器层（最后防线）**：`SiliconFlowEmbeddingProvider.embed` 在任何 fetch 前再次检查开关、secret 模式（整批阻断）以及 credential 有效性（缺失/为空/含换行或非可打印 ASCII 直接失败，不发起请求）。

测试覆盖：`sensitivity=secret` 行（夹具把证据标 secret 后加 key 激活全量重算）与凭据模式内容（夹具把一条正常行内容/hash 改成 `api_key = ...`）都不出现在任何请求 `input` 中，且重算后不生成向量；带凭据模式的查询文本也不发请求；关闭 scope 的写入/搜索（含类型级 `task` 与 `session:s-off`）零请求，同时 user scope 正常嵌入；全局 `externalInference: false` 零请求、零 resolve。

## 5. 失败、重试、pending 与回退

- 适配器错误统一为 `EmbeddingRequestError(code, retryable)`，message 只含固定安全文本 `SiliconFlow embedding failed (<code>)`，不含 key、文本、URL、响应体。映射：`embedding-http-<status>`（408/429/≥500 可重试；400/401/403/404/422 等不可重试）、`embedding-timeout`（AbortController + Promise.race 覆盖 fetch 与 body 解析）、`embedding-network-error`、`embedding-invalid-response`（JSON 语法错误、data 数量不符、index 缺失/重复/越界、向量维度或非有限值）、`embedding-no-credential`、`embedding-invalid-credential`、`embedding-credential-error`、`embedding-blocked-secret`、`embedding-disabled`。
- 仅可重试错误按 `embeddingMaxRetries` 重试，间隔 100ms/200ms/400ms…（上限 1s），测试通过注入 sleep/fetch 离线验证调用次数：429→成功 2 次；503 耗尽 maxRetries=2 → 3 次；401/400/422 → 1 次；5 种非法响应 → 各 1 次；超时/网络错误按配置重试。
- 检索路径：`RetrievalIndex.search` 对向量同步、query embedding 分别 try/catch 降级 `degraded` 标记；`syncEmbeddings` 吞掉异常只记录 `vectorError`（安全 message），FTS/图/融合继续返回。写入路径：`rememberCandidate`、`proposeCommitment`（以及既有 `ingestTurn`）在账本事务提交后 `await syncRetrievalAfterWrite()`，失败不影响 accepted/record，仅保留 pending。
- 写入失败后 pending：`vector_entries` 无对应 fresh 记录，`getRetrievalStatus().vectors.pending` 统计 eligible pending；下一步 search 的 `syncEmbeddings` 或显式 `recomputeVectors()`/`rebuildRetrievalIndex()` 重试；成功时在同一事务写入向量行与 `content_hash`、model、dimension、textVersion、generation，fresh/pending 计数、`listVectorMetadata()` 与状态一致（测试断言 contentHash = sha256(content)、pending=0、fresh=1、error=undefined）。
- 插件集成测试覆盖 401/400 不重试、503/超时/网络/非法响应时本地 FTS 仍命中且不抛错、maxRetries/config 热调整、最后切回成功并 `recomputeVectors()` 全部恢复（fresh=6、pending=0、元数据仅含 `{model,input}` 且不含 key）。

## 6. 公共契约/状态改动

- `MemoryConfig`/`ResolvedMemoryConfig`/`DEFAULT_MEMORY_CONFIG` 增加上述字段；`resolveMemoryConfig` 支持普通值或 volatile 引用。
- `MemoryEmbeddingProvider` 新增可选 `batchSize?`、`allowsText?(text, {scopeType?, scopeId?})`、`allowsQuery?(scopeKeys, scopeType)`；#8 的确定性 provider 不实现这些可选方法时不受影响。
- 新增 `MemoryExternalEmbeddingStatus`；`MemoryStatusInfo.externalEmbedding` 与 `MemoryService.getExternalEmbeddingStatus()` 暴露非敏感配置/范围信息。
- `MemoryService`：构造函数接受 `ResolvedMemoryConfig | (() => ResolvedMemoryConfig)`；新增 `setExternalEmbeddingRuntime`、`refreshExternalEmbeddings()`、`whenExternalEmbeddingsSettled()`（Host 事件接线与测试的确定性等待点）；`config` 改为 getter。
- 导出 `SiliconFlowEmbeddingProvider`、`EmbeddingRequestError`、`ExternalEmbeddingRuntime`、常量（默认模型/维度/端点/超时/重试/批上限、`SILICONFLOW_CREDENTIAL_REF`/`SILICONFLOW_PROVIDER_NAME`）、`containsSecretLikeText`、`Config`；`secrets.ts` 从 service.ts 抽出 `SECRET_PATTERNS`/`containsSecretLikeText` 供写入与检索共用（service 仍再导出原函数，旧 import 不变）。

## 7. 离线契约/集成测试

新增 `packages/memory/test/external-embeddings.test.mjs`（12 项，`node:test`，零真实网络）：全部用注入的 fake `fetch` 或临时 monkeypatch `globalThis.fetch`（每个测试 finally 恢复），临时 SQLite 经 `mountMemory` 真实加载 sqlite-vec/FTS；无任何自动测试访问 SiliconFlow。测试名与覆盖：
1. `SiliconFlow adapter sends the fixed /v1/embeddings contract with minimal body and maps response indices`：固定请求/响应夹具、乱序 index、Authorization/Content-Type、body 仅 model+input、key 不入 URL/body、key 轮换后下一次操作重新 resolve。
2. `SiliconFlow adapter defaults to BGE-M3 1024 dimensions and honors configurable endpoint and batch size`：默认值、端点 path、batchSize=2 的 5 项 → 3 批、33 项 → [32,1]。
3. `SiliconFlow adapter retries only 429, 5xx, timeout and network failures; 4xx and validation failures are final`：全部错误模式与错误消息不含 key/文本。
4. `SiliconFlow adapter never sends secret-like text, never calls fetch without a credential, and honors global switches`：secret 模式阻断、无 key/非法 header 不 fetch、禁用开关、空输入。
5. `host auto-enables BGE-M3 with a present key, resolves the ref per operation and sends only the minimal snippet`：真实插件挂载后自动启用、describe 检查不 resolve、每次 embed resolve、超长证据 excerpt 不发送、状态/结果无 key、轮换即时生效、无 key 本地 FTS 回退并可恢复。
6. `volatile config changes apply hot: a model switch fully recomputes and marks old vectors stale, other knobs and switches take effect without remount`：Loader volatile 引用写入 + `loader/volatile-update`；全量重算/旧空间 stale/新空间 fresh/顺序翻转证明不混用；端点/批大小/超时/重试热生效无 remount；禁用/启用切换。
7. `credential presence events activate and deactivate the embedding provider without caching or leaking the value`：无 key→有 key→清除的真实事件链路与状态。
8. `per-scope externalInference off blocks every external request for that scope while other scopes keep embeddings`：`session:s-off` 与类型级 `task`；关闭 scope 写入/搜索零请求，user 正常，owner console 保守跳过 query embedding。
9. `global externalInference false keeps every embedding local even with a configured key`。
10. `secret sensitivity and credential-shaped content are never stored or externalized, including queries`：写入阻断 + 夹具 secret/凭证模式行不进请求和向量 + 查询模式不外发。
11. `write-side 429 keeps retryable pending state and a later retry yields consistent vector metadata`：429 重试 3 次、pending=1、错误安全、之后搜索重试成功、contentHash/model/dim/version/generation 一致。
12. `401/400 are not retried while 5xx, timeout, network and invalid responses fail over to local FTS and stay retryable`：401/400 各 1 次；503/超时/网络/非法响应搜索仍返回 FTS；热调 maxRetries=0；最终 recompute 恢复 6 条 fresh、pending=0；所有请求体仅 model+input 且无 key。

命令结果（合并 tip `b4b2bae` 后）：`pnpm typecheck` 通过；`pnpm build` 通过；`pnpm test` → 78 tests / 78 pass / 0 fail（含新增 12 项）。

## 8. 验收映射

| 验收点 | 实现 | 测试/证据 |
| --- | --- | --- |
| 凭据经宿主引用按操作解析，不缓存/不入 Config/不进日志；页面显示已配置/来源/可写，可替换/清除，无明文响应 | `ExternalEmbeddingRuntime` + `SiliconFlowEmbeddingProvider.resolveCredential`；`client.js` credentials 区（remote.credentials） | 测试 1/5/7；真实页面证据见第 9 节 |
| 有 key 默认启用 BGE-M3；模型/端点/开关/超时/批大小/重试非敏感配置可调且热生效 | `Config` schema + volatile 字段 + `MemoryService.config` getter + runtime 事件 + provider getter | 测试 2/5/6；真实页面状态区见第 9 节 |
| 走 `/v1/embeddings`，单批 ≤32；只发必要片段，不发账本/系统提示/完整工具输出/凭据 | `external-embeddings.ts` 请求构造/切批；检索只传 `row.content`/query | 测试 1/2/5/12（excerpt 夹具、body 键断言） |
| `sensitivity=secret` 或凭证/令牌模式永不外发、不入库 | 既有写入阻断 + SQL secret 排除 + retrieval 过滤 + adapter 最后防线 | 测试 4/10；既有 secrets 测试 |
| 按作用域 `externalInference: off` 不发任何外部请求 | `externalInferenceOffScopes` + provider `allowsText/allowsQuery` + retrieval 文档/查询 gate | 测试 8/9 |
| 无 key、429、5xx、超时、网络/校验失败回退本地 FTS，不抛错阻塞召回 | adapter 安全错误/重试；retrieval try/catch + syncEmbeddings swallow；`vectorError` 仅存安全 message | 测试 3/5/11/12 |
| 写入侧失败保留 pending 可重试；鉴权/参数 4xx 不重试；成功向量与元数据一致 | `syncRetrievalAfterWrite`（rememberCandidate/proposeCommitment/ingestTurn）；`EmbeddingRequestError.retryable`；`vector_entries.content_hash`/space 元数据 | 测试 3/11/12；hybrid 既有元数据测试 |
| 切换 embedding 模型全量重算并标记旧向量过期，不混空间 | `RetrievalIndex.setEmbeddingProvider` 现有逻辑 + runtime refresh + provider getter；`vector-index` stale/space 过滤 + content_hash KNN 条件 | 测试 6；#8 既有模型切换测试 |
| 外部适配器固定请求/响应夹具与错误模式契约测试；最小化/秘密不出现；自动测试离线 | `test/external-embeddings.test.mjs`，注入 fetch/sleep 或临时替换全局 fetch，无真实网络 | 全部 12 项；无网络测试断言 fetch 调用数 |

## 9. 真实页面证据

隔离环境：`DSH_HOME=D:/workspace/项目/dsh-copilot-implementation-notes/impl-t9-dsh-home`，clean profile（`dsh-base` + `dsh-web-app` + `dsh-copilot`），通过 `pnpm install --offline` 将 `dsh-copilot` link 到本 worktree `ticket-9`；profile 的 `dsh-copilot-memory` config 为离线端点 `http://127.0.0.1:9`、timeout 300ms、retries 0、batch 8、`externalInferenceOffScopes: ['session:t9-off-scope']`。`DSH_HOME=... dsh --profile clean --dump-config` 确认组合后的行配置生效。

- 启动真实 Host：`unset SILICONFLOW_API_KEY; DSH_HOME=... dsh --profile clean --no-open --host 127.0.0.1 --port 0`（本次端口 50345），headless Chrome 打开登录 URL，Plugins → DeepSeek Harness 副驾驶（来源 `link:D:\workspace\项目\dsh-copilot-worktrees\ticket-9`）→ 副驾驶记忆。
- 页面真实显示：`账本就绪 · Schema 版本：4`、`生效记忆：0 · 候选：2 · 总计：2`；新增“外部向量（SiliconFlow）”区显示 `模型：BAAI/bge-m3（1024 维）`、`端点：http://127.0.0.1:9/v1/embeddings`、`批大小：8 · 超时：300 ms · 重试：0`、`关闭外部推理的范围：session:t9-off-scope`、用途说明、`当前向量空间：BAAI/bge-m3（1024 维）· 新鲜 0 · 待处理 2 · 过期 0`、`最近一次向量错误：SiliconFlow embedding failed (embedding-network-error)`（预置 2 条记忆在激活时向本机关闭端口发起嵌入失败，证明 FTS 回退/pending 可观察，且未访问真实 SiliconFlow）；凭据区显示 `已配置：是 · 来源：file · 可写：是`。截图：`impl-t9-real-page-embedding.png`。
- 通过页面输入框替换为假 key `T9_UI_REPLACED_KEY_4c8a1f` 并点击“保存密钥”：状态仍为 `已配置：是 · 来源：file · 可写：是`，页面提示 `凭据已保存。明文未被回显，也未写入插件配置。`；`document.body.innerText` 不含该 key；对 9 个被捕获的 `/api` 响应体检查均不含该 key。
- 通过页面点击“清除已保存密钥”：状态变为 `已配置：否 · 可写：是`，提示 `已清除保存的凭据。`；18 个被捕获响应体均不含 key；点击页面“刷新”后嵌入区 `data-embedding-active="none"`，显示 `当前没有激活的向量空间（无凭据或外部推理已关闭）。本地检索仍然可用。`，账本仍就绪。截图：`impl-t9-real-page-cleared.png`。
- 再通过页面设置假 key `T9_UI_RESTORED_KEY_9ab3d0` 保存并刷新：状态恢复 `已配置：是 · 来源：file · 可写：是`，嵌入区恢复 `BAAI/bge-m3（1024 维）· 新鲜 0 · 待处理 2 · 过期 0` 与离线网络错误；DOM 与响应体均不含 key。隔离 DSH_HOME 的 `.credentials.yaml` 的 `refs.SILICONFLOW_API_KEY` 确认为恢复用的假 key（不含被替换的 key）。截图：`impl-t9-real-page-restored.png`。
- 证据采集时宿主环境中的 `SILICONFLOW_API_KEY` 已 `unset`（否则清除文件层后会回显 `来源：env`，是凭证 provider 的正常 fallback 行为，不是明文泄露）；所有页面测试 key 均为明显的假值，嵌入端点为本机关闭端口，未向真实 SiliconFlow/外部网络发送任何内容。真实页面未出现 slot crash/报错；三张截图位于 implementation-notes 目录。

说明：此前第一次临时启动时宿主继承了环境变量 key，清除文件层后页面显示 `已配置：是 · 来源：env · 可写：是`（无明文）；为得到“清除后未配置”的证据，已在 `unset SILICONFLOW_API_KEY` 的干净环境中重新启动并完成上述最终验证（并确认所有嵌入请求仍只指向本机关闭端口）。

## 10. 风险与限制

- 外部检索仍受既有自动召回 800ms deadline 约束，但 `MemorySearchQuery` 没有传递 AbortSignal 给 provider：deadline 到期后 lifecycle 已返回本地结果，进行中的 embedding fetch 最多持续到 `embeddingTimeoutMs`（默认 8s）后自行 abort；不会阻塞召回但会多占用一次连接/请求。后续可把 signal 贯通到 search/provider（未在本工单改 lifecycle 以减少与 #12 的热点合并面）。
- 复核修复（2026-12-22）：`apply`/`setEmbeddingProvider` 只同步选择向量空间并调度后台 coalesced sync，不再等待首次全量重算或网络重试；写入工具提交账本后只调度后台 sync，pending 持久保留并在后续写入/检索/刷新重试，`whenExternalEmbeddingsSettled()` 可等待收敛。真实激活与挂起 embedding 的非阻塞测试见 `test/external-embeddings.test.mjs`。
- `externalInferenceOffScopes` 是对 profile 插件行的静态范围列表；尚未提供按会话/任务的动态 UI 控制（可写配置 + 热生效已实现）。owner console 在存在关闭项时保守跳过 query embedding（只影响语义查询，不影响 FTS/图）。
- 仅在命中 429/5xx 时按配置重试；不解析 `Retry-After` 响应头（统一指数退避）。
- `containsSecretLikeText` 为保守正则启发式（sk-/gh*_/PEM/Bearer/`api_key=`/`token:`/`password=` 等），可能误伤普通文本导致该条不外发/不存储；这是有意的安全默认值，仍不覆盖任意编码或未知凭据格式。
- 真实 SiliconFlow 1024 维质量、限流、网络延迟与页面真实凭据写入验证见第 9 节/风险；自动测试完全不访问真实 SiliconFlow。
- 合并注意：`service.ts` 新增了 `proposeCommitment` 写入后 `await syncRetrievalAfterWrite()` 与构造器/配置 getter 改动；`VectorIndex.pendingCommitments`/`allCommitments` 的 SQL 与 `search` 子查询加了 secret/content_hash 条件；后续合入 #10/#11/#14 时请保留这些条件以及 `externalEmbedding` 状态字段。
