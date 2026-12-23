# 工单 #10 实现说明：深查重排、宿主 LLM 预算与外部推理降级

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：已实现；离线契约/集成测试、类型检查与构建通过（2026-12-22）。
- 对应工单：GitHub #10；规格 #1。
- 分支/工作树：`ticket/10-rerank-llm-budget` / `dsh-copilot-worktrees/ticket-10`。实现开始时先合入当时集成分支 tip `9af3392`（#11/#9）；收尾前按 lead 通知合并最新集成分支 tip `21b0c5b`（含 #13 记忆技能），仅 `src/service.ts` 构造器冲突（同时保留 `externalInferenceMonitor` 初始化与 #13 `skillsDir` 初始化），无其它冲突；合并后全量回归通过。
- 主要新增/修改：`src/external-rerank.ts`（SiliconFlow `/v1/rerank` 适配器与运行时）、`src/external-inference.ts`（外部调用 gate、共享并发闸门与内容无关观测计数器）、`src/background-llm.ts`（宿主 `ctx.llm` 后台路由/预算/限额/指标网关）、`src/external-embeddings.ts`（共享 monitor、并发/超时/abort、`embeddingMaxInputChars`）、`src/service.ts`（仅显式 deep 重排、预算与 deadline abort、状态/指标）、`src/retrieval.ts`（signal 传递）、`src/llm-extraction.ts` + `src/lifecycle.ts`（抽取改走 BackgroundLlmRuntime、召回 deadline abort、按作用域 gate）、`src/tools.ts`（`memory_search` deep 与诊断字段）、`src/index.ts`（rerank/embedding runtime 与事件热刷新）、`client.js`（只读“深查重排”与“外部调用、成本与降级观测”区）、`test/rerank-llm-budget.test.mjs`（新增 10 项离线测试）、`packages/memory/README.md`。

## 1. 显式深查与 rerank 契约

- 自动召回 `agent/pre-step` 调用的 `service.search` 始终不设 `deep`；`memory_search` 工具的显式调用默认 `deep: true`，也可由调用方 `deep: false` 关闭；`service.search({...deep: true})` 是同一主动深查路径。owner console 搜索（设置页）与非 deep 搜索永不调用 rerank。
- `SiliconFlowRerankProvider.rerank(query, candidates, { topN })` 固定 `POST <rerankEndpoint>/v1/rerank`（`rerankRequestUrl` 只接受 base 或 `/v1`，不假设 OpenAI SDK），Header 仅 `Content-Type: application/json` 与 `Authorization: Bearer <本次解析的 key>`；Body 严格 5 个键：`{ model, query, documents, top_n, return_documents: false }`。`top_n` 显式等于 `min(limit, candidates.length)` 且总是数字；`documents` 仅包含每条承诺的内容片段（不包含 id、证据、sourceRef、完整账本或系统提示）。
- 候选/查询边界：`rerankMaxCandidates`（默认 12，1..30）、`rerankMaxDocumentChars`（默认 500）、`rerankMaxQueryChars`（默认 500）；超长片段在发送前截断，id/标签未知字段不出去。`sensitivity=secret`、凭证/令牌模式文本（`containsSecretLikeText`，查询与候选双侧）、不可见/关闭作用域候选一律不进入请求。
- 响应校验：要求 `results` 为 1..top_n 项、索引为 `0..documents.length-1` 的唯一整数、分数为有限数（`relevance_score`，兼容 `score`），按分数降序稳定重排并映射回原承诺 id；否则 `RerankRequestError('rerank-invalid-response', false)` 并回退。
- 重排只作用于融合后的有界候选池（FTS/vec0/图），在结果数量预算内重排后仍经过原有 `searchCharBudget`/`searchTokenBudget` 截断。

## 2. 失败分类、重试与回退

| 失败 | 行为 |
| --- | --- |
| 无 key / 空 key | 不发起请求；runtime 不注册 provider；深查记录 `rerank-unavailable`，回退融合顺序 |
| 非法 key（空/换行/非可打印 ASCII） | `rerank-invalid-credential`，不发请求，不重试 |
| 401/403/400/422 等 | `rerank-http-<status>`，不重试（`retryable=false`） |
| 408/429/5xx/网络错误 | 按 `rerankMaxRetries`（默认 1，0..5）指数退避重试；仅 `rerank-timeout` 在总预算内可重试；耗尽后回退 |
| 单次超时 | `rerankTimeoutMs`（默认 2500）计；受 `deepSearchBudgetMs`（默认 3000）总 deadline 约束时取剩余预算 |
| 非法响应/JSON 解析失败 | `rerank-invalid-response`，不重试，回退融合顺序 |
| secret/关闭作用域 | `rerank-blocked-secret` / `rerank-scope-blocked` / `rerank-disabled`，不发请求 |

- 适配器错误统一为 `RerankRequestError(code, retryable)`，message 仅为固定安全文本 `SiliconFlow rerank failed (<code>)`，不含 key、查询、候选文本、URL 或响应体。
- 任何错误在 `MemoryService.rerankForDeepSearch` 被捕获：返回原始 `outcome.hits`（向量+词法+图的融合排序）、`reranked: false` 与安全 `degraded` 原因；`memory_search` 不抛出，turn/工具调用不被阻塞。

## 3. 预算与 abort

- `recallBudgetMs` 默认 800（可配置）；`deepSearchBudgetMs` 默认 3000（可配置，volatile 热生效）。
- 深查：`createExternalDeadline(query.signal, deepSearchBudgetMs)` 同时约束 query embedding 与 rerank；`retrieval.search` 把 signal 传入 embedding 调用；rerank 调用受 `raceExternalCall(..., deadlineAt - now, signal)` 与 provider 自身 `rerankTimeoutMs` 双重限制。deadline 到期会 abort `AbortController`，`finally` 主动 abort 收尾，挂起 fetch 在预算内被取消；随后返回原始融合结果。
- 自动召回：`runPreStep` 用独立 `AbortController`，`recallBudgetMs` 定时 abort 并传入 `service.search`；`withDeadline` 仍保留原有 fail-open 行为（超时返回原始 decision），但挂起的 query embedding fetch 现在会被 abort，不再在后台拖到 `embeddingTimeoutMs`（默认 8s）。
- `MemorySearchQuery` 新增可选 `signal`（工具传 `exec.signal`）；`MemoryEmbeddingProvider.embed` 新增可选 `{signal}` 参数（忽略该参数的旧 provider 仍兼容）。

## 4. 后台 LLM 路由、开关与限额

- 新模块 `BackgroundLlmRuntime` 是后台抽取、巩固与技能草稿的统一 LLM 网关：
  - 路由优先级：显式专用记忆路由（同时在 Config 配置 `extractionProvider` 与 `extractionModel`）→ 当前/所属 turn 已回答 assistant 消息来源的 provider/model → `session.requestHeader()` → 最新 `request/header` 事件 → `session.requestContext()`。仅配置一半时不会形成路由，继续使用宿主 turn 路由。
  - 无 `ctx.llm` 服务时降级为 deterministic 抽取；无路由时同样回退；`BackgroundLlmError.code` 为稳定安全码（`llm-unavailable`/`llm-no-route`/`llm-external-inference-off`/`llm-blocked-secret`/`llm-timeout`/`llm-failed`/`llm-invalid-response` 等），message 不含 prompt、记忆文本或 key。
  - 每次调用把 `provider/model/messages/maxTokens/signal/sessionId/purpose:'copilot-memory'` 传给宿主 `ctx.llm.stream`；`maxTokens` 被配置 `extractionMaxTokens`（默认 800）夹取，单次预算被 `extractionTimeoutMs`（默认 15000）夹取；`extraction`/`consolidation`/`skill_draft` 三种 operation 共用该网关，`completeForConsolidation` / `completeForSkillDraft` 为显式入口（#13 可直接复用）。
  - Prompt 侧继续只发送每轮有界的直接用户输入、最终 assistant 回复与持久工具/文件观察；`BackgroundLlmRuntime` 另对消息文本做 `containsSecretLikeText` 拦截。
  - `MemoryExtractionInput` 新增可选 `scopeKeys` / `maxTokens`；lifecycle 抽取时注入 `session:<sessionId>`、`task:<taskId>`、`project:<projectId>`、`user:<userId>`（宿主解析 caller）。
- 外部推理关闭按作用域同时作用于三类调用：`externalInference: false` 或 `externalInferenceOffScopes` 命中相关 scope（`type` 或 `type:id`）时，embedding 文档/查询、rerank、后台宿主 LLM 都不发请求；后台抽取在被阻止时仍用 deterministic 抽取保留本地捕获。

## 5. 超时、token/并发上限与开关

- 全局 `externalMaxConcurrency`（默认 4，1..32，volatile）由 `ExternalInferenceMonitor` 的共享信号量强制执行，embedding/rerank/宿主 LLM 共享；排队支持 `AbortSignal` 与超时，排队不泄漏。
- 单次上限：embedding `embeddingTimeoutMs`/`embeddingBatchSize`(≤32)/`embeddingMaxInputChars`(默认 2000，截断)；rerank `rerankTimeoutMs`/`rerankMaxRetries`/`rerankMaxCandidates`/`rerankMaxDocumentChars`/`rerankMaxQueryChars`；LLM `extractionTimeoutMs`/`extractionMaxTokens`。
- 开关：`embeddingEnabled`、`rerankEnabled`、`externalInference`、`externalInferenceOffScopes`、`extractionProvider`/`extractionModel`，均为非敏感 Config；外部相关字段声明 `.volatile()`，经 `loader/volatile-update` 热刷新 provider 注册（不 remount）。
- 可观测 `ExternalInferenceMonitor`（`MemoryService.externalInferenceMonitor`）：按 operation 记录 `requests/successes/failures/timeouts/skipped/degraded/active/totalLatencyMs/lastLatencyMs/totalTokens/lastErrorCode/lastDegradedReason/lastAt`，以及全局 `maxConcurrency/active/queued`；`getStatus().externalInference` 与 `getStatus().externalRerank` 暴露，全部仅数字/安全错误码，不含查询、记忆原文、响应体或密钥。embedding/rerank 从响应 `usage` 读取 tokens；宿主 LLM 从流式 `usage` chunk/`finish` 的 usage 读取 tokens（input/output/total）。

## 6. 配置与公共契约

新增非敏感 Config/ResolvedMemoryConfig 字段（默认值）：`embeddingMaxInputChars: 2000`、`deepSearchBudgetMs: 3000`、`externalMaxConcurrency: 4`、`rerankEnabled: true`、`rerankModel: 'BAAI/bge-reranker-v2-m3'`、`rerankEndpoint: 'https://api.siliconflow.cn'`、`rerankTimeoutMs: 2500`、`rerankMaxRetries: 1`、`rerankMaxCandidates: 12`、`rerankMaxDocumentChars: 500`、`rerankMaxQueryChars: 500`。`recallBudgetMs` 保持默认 800。

- `MemorySearchQuery` 新增 `deep?: boolean`、`signal?: AbortSignal`；`MemorySearchResult` 深查时带可选 `reranked?: boolean`、`degraded?: readonly string[]`；`memory_search` 参数新增 `deep`（默认 true），输出新增可选 `reranked`/`degraded`。
- 新公共类型/导出：`MemoryRerankProvider` / `MemoryRerankCandidate` / `MemoryRerankOptions` / `MemoryRerankResult`、`MemoryExternalRerankStatus`、`ExternalInferenceKind/Outcome/Event/OperationStats/Status`、`ExternalInferenceMonitor`、`ExternalRerankRuntime`、`SiliconFlowRerankProvider`、`RerankRequestError`、`BackgroundLlmRuntime` / `BackgroundLlmError` / `BackgroundLlmRequest` 等；`MemoryService.setRerankProvider`、`setBackgroundLlmRuntime`/`getBackgroundLlmRuntime`、`getExternalRerankStatus`、`getExternalInferenceStatus`、`recordExternalInference`、`whenExternalInferenceSettled`。
- 兼容 #9：`SiliconFlowEmbeddingProvider` 保留原构造依赖并新增可选 `monitor`/`options.signal`；原测试中的 fake provider 不实现新可选方法/参数仍可工作；`ExternalEmbeddingRuntimeDependencies` 新增可选 `monitor`。

## 7. 离线测试与结果

新增 `packages/memory/test/rerank-llm-budget.test.mjs`（10 项，`node:test` + `node:assert/strict`，零真实网络；全部使用固定请求/响应夹具、注入 fetch/sleep 或临时替换全局 fetch，临时 SQLite 真实加载 FTS5/vec0）：
1. `SiliconFlow rerank adapter sends the fixed /v1/rerank contract...`：固定 body/top_n/return_documents:false/minimal body/Authorization/key 轮换；`usage.total_tokens` 进入指标。
2. `SiliconFlow rerank adapter retries only 429, 5xx, timeout and network failures...`：429→重试成功；5xx 耗尽；400/401/403/422 只 1 次；7 种非法响应均 1 次且 `rerank-invalid-response`；超时/网络错误有界重试；错误 message 不含 key/查询/候选。
3. `...bounds payload text/count and blocks secrets, missing credentials and off scopes before fetch`：query/doc 截断、候选数上限、top_n 上限；secret/no-key/bad-header/disabled/off-scope 零 fetch；`allowsQuery/allowsText` gate。
4. `deep memory_search reranks via /v1/rerank only on the explicit deep path...`：真实插件 + 工具：自动 recall、owner console、`deep:false` 与无 deep 搜索均零 rerank；`memory_search`/`service.search deep:true` 固定夹具按分数重排指定 id；body 只含五个键且无 id/ref/secret；状态指标 tokens/latency 可读且不含敏感内容。
5. `rerank 429/5xx/timeout/invalid/auth failures and missing credentials fall back...`：插件集成中每种失败都返回完全相同的融合顺序、`reranked:false`、安全 degraded 码；状态 failures/timeouts/degraded/lastErrorCode 可观测且无泄漏；fixture 恢复后成功；无 key 回退。
6. `deep-search budget bounds a hanging rerank and automatic recall budget aborts hanging query embeddings`：120ms 深查预算挂起 rerank 快速回退且 fetch 被 abort；80ms 召回预算挂起 query embedding 时仍回退本地 FTS/graph 并注入本地匹配的 memory card（保留 `startsRequestSeries`、fetch 被 abort、无 rerank）；默认值为 800/3000ms；恢复后注入带来源的 memory card。
7. `externalInference off per scope blocks rerank and embedding while allowed scopes still use both`：`session:s-off` 与类型级 `task` 的写入/深查零请求，FTS 仍命中，记录 `external-inference-off`；`user` scope 正常 embedding+rerank，请求内容不含被关闭 scope 的文本。
8. `background LLM runtime defaults to the host turn route...`：consolidation 与 skill draft 默认 answered turn/session header 路由；无覆盖率；显式 `extractionProvider/Model` 覆盖；token 上限夹取；按 scope/全局 off 与 secret 拦截零 `ctx.llm`；超时/失败安全；tokens/latency/errors 指标；`externalMaxConcurrency:1` 下第二个调用排队、active 最终归零。
9. `per-scope external inference off suppresses lifecycle ctx.llm requests...`：真实插件生命周期：关闭 scope 的 turn/end 不调用 `ctx.llm` 仍本地 deterministic 捕获；允许 scope 只调用一次且路由来自 `requestHeader`，指标计数器/`skipped` 正确；全局 `externalInference:false` 下 embedding/rerank/LLM 都零请求且 ledger 仍本地捕获。
10. `rerank switch, endpoint and deep-search budget are volatile hot config without remount`：`loader/volatile-update` 热关/开 rerank、切换 endpoint 并更新深查预算（120ms），不 remount，请求 URL 更新，热预算约束挂起重排。

命令结果（合并最终 tip `21b0c5b` 后）：`pnpm typecheck`（根 + memory）通过；`pnpm build` 通过；`pnpm test` 共 **102 tests / 102 pass / 0 fail**（含 #9 external-embeddings、#11 retention/deletion/export、#13 memory-skills、client 与新增 10 项）。真实 DSH 页面验证见下节。

## 8. 验收映射

| 验收点 | 实现 | 测试/证据 |
| --- | --- | --- |
| 仅主动深查调用 rerank；自动召回绝不触发 | `MemoryService.search` 判 `query.deep===true`；`memory_search` 默认 deep:true；pre-step recall 显式 `deep:false`；owner console/无 deep 不调用 | 测试 4/6；真实页外部调用计数 |
| `/v1/rerank` 显式 `top_n`、`return_documents:false`，不假设 OpenAI SDK | `external-rerank.ts` 固定 URL/body；`rerankRequestUrl`；`validateRerankPayload`；显式 `topN` | 测试 1/3/4（逐键断言 body） |
| 无 key、超时、429/5xx、非法响应回退向量/词法，不抛给调用方 | `RerankRequestError` 分类/重试；service catch 返回原始 `outcome.hits`；`memory_search` 正常返回 | 测试 2/5/6；adapter + 插件双层 |
| 后台抽取、巩固、技能草稿默认宿主当前/所属 turn 路由；仅显式专用路由覆盖；无额外凭据可工作 | `BackgroundLlmRuntime` + `resolveTurnRoute`；lifecycle 抽取接入；`completeForConsolidation`/`completeForSkillDraft`；`HostLlmExtractor` 委托 | 测试 8/9；既有 `capture-lifecycle` 路由/超时/回退测试亦通过 |
| 每次外部调用有超时、token/并发上限与开关；成本/延迟/失败/降级可观测且无敏感日志 | `ExternalInferenceMonitor` 指标 + `externalMaxConcurrency` gate；`embeddingTimeoutMs/MaxInputChars`、`rerankTimeoutMs/Max*`、`extractionTimeoutMs/MaxTokens`；rerankEnabled/embeddingEnabled/externalInference；安全错误码 | 测试 2/3/5/6/8/9/10；`getStatus().externalInference`、`externalRerank` |
| 主动深查约 3s、自动召回约 800ms 可配置；超时 fail-open | 默认 `deepSearchBudgetMs:3000`、`recallBudgetMs:800`；`createExternalDeadline`/`raceExternalCall`/`recallController` abort + 原始结果回退 | 测试 6/10；`resolveMemoryConfig` 默认断言；`abortedSignal` 断言；耗时断言 |
| 外部失败不阻塞 flush/turn-stopping/工具/turn；自动召回保持响应 | 所有外部调用在后台或因果链 try/catch 内；`session/event` 不调用外部；工具 search catch 回退；`agent/pre-step` 保持原 decision fail-open；recall abort | 测试 6；既有 capture-lifecycle/flush 测试；真实页 |
| 固定夹具覆盖 429、5xx、超时、非法响应、鉴权失败；最小外发且无 secret；完全离线 | `rerank-llm-budget.test.mjs` 固定 fetch fixtures/sleep；`containsSecretLikeText`/scope gate；无真实 SiliconFlow 调用 | 测试 1/2/3/5/8/9；全测试使用临时 SQLite/fake fetch |
| 作用域关闭外部推理时 embedding、rerank、外部 LLM 都不发出 | `ExternalInferenceMonitor` 共享 gate 前置；embedding `allowsText/allowsQuery`；rerank `allowsQuery/allowsText`；BackgroundLlmRuntime `allowsScope` + lifecycle scopeKeys；runtime 注册也受开关/凭据约束 | 测试 7/8/9；#9 既有 off-scope 测试继续通过 |

## 9. 真实页面与工具证据

- 隔离环境：`DSH_HOME=D:/workspace/项目/dsh-copilot-implementation-notes/impl-t10-dsh-home`，clean profile 的 `dsh-copilot` 链接到本 worktree `ticket-10`；配置指向本机关闭端口（`embeddingEndpoint=http://127.0.0.1:9`、`rerankEndpoint=http://127.0.0.1:9`、`embeddingTimeoutMs=300`、`rerankTimeoutMs=300`、`deepSearchBudgetMs=1200`、`externalMaxConcurrency=2`），启动时使用明显的假页环境 key `T10_UI_FAKE_PAGE_KEY`，未触发任何真实 SiliconFlow/外部网络请求。
- 真实 DSH 0.3.0-rc.4 页面（headless Chrome + CDP）：Plugins 打开“DeepSeek Harness 副驾驶”，来源显示 `link:D:\workspace\项目\dsh-copilot-worktrees\ticket-10`，组件 2 个运行中；进入“副驾驶记忆”页显示：
  - 状态：`账本就绪 · Schema 版本：5`，`生效记忆：0 · 候选：3 · 总计：3`；
  - 新增“深查重排（SiliconFlow）”区：`模型：BAAI/bge-reranker-v2-m3`、`端点：http://127.0.0.1:9/v1/rerank`、`候选数：12 · 文档字符：500 · 查询字符：500 · 超时：300 ms · 重试：0`、`深查预算：1200 ms · 外部调用并发上限：2 · 进行中 0 · 排队 0` 与明确说明“只有显式主动深查才会调用重排，自动召回绝不会调用”；
  - 新增“外部调用、成本与降级观测”区：`外部向量：2 次请求 / 0 成功 / 2 失败 / 0 超时 / 0 跳过 / 0 降级 · 0 tokens · 最近 1 ms`、`重排：0 次请求 / ...`、`宿主 LLM：0 次请求 / ...`、`最近外部错误：embedding-network-error`；凭据状态 `已配置：是 · 来源：env · 可写：是`。
- 合并最终 tip `21b0c5b` 后（commit `52f6cce`）重新构建并在同一隔离 profile 再次打开真实页面：`深查重排（SiliconFlow）` 区与“外部调用、成本与降级观测”仍正常渲染（`重排：0 次请求 / ...`、`宿主 LLM：0 次请求 / ...`），同时 #13 的“记忆技能审阅”区也正常加载；DOM 文本未包含 `T10_UI_FAKE_PAGE_KEY` 明文。证据文件：最终截图 `impl-t10-real-page-rerank-final.png`、最终页面文本 `impl-t10-real-page-final.txt`（以及首次截图 `impl-t10-real-page-rerank.png` / `impl-t10-real-page.txt`），位于 implementation-notes 根目录。
- 工具 seam：测试 4/5/6/7 通过真实插件注册的 `memory_search` 工具（`deep` 默认 true / `deep:false` / `signal`）验证排序、回退与诊断字段；辅助直接调用 `service.search(deep:true)` 与 `service.searchForOwnerConsole` 验证非深查不触发 rerank。

## 10. 风险与限制

- 真实 SiliconFlow 1024 维质量/限流/延迟未在离线测试中访问；默认 `rerankTimeoutMs=2500`、`rerankMaxRetries=1` 是暂定值，`deepSearchBudgetMs=3000`/`recallBudgetMs=800` 仍应按 #15 多轮基准标定。
- 深查重排把有界候选片段发给第三方；若部署要求零外发，应设 `externalInference:false` 或把 `session`/`task` 等 scope 加入 `externalInferenceOffScopes`（页面/配置已展示）。
- 复核修复（2026-12-22 + follow-up）：`BackgroundLlmRuntime.completeForConsolidation` 与 `completeForSkillDraft` 已接入真实生产路径：compaction 调度后台巩固调用宿主 `ctx.llm`（默认 `agentDefaultModel`/所属 turn 路由，显式 `extractionProvider`+`extractionModel` 才覆盖），并把有界派生摘要（generatorVersion + inputRefs，schema v8 `consolidation_artifacts`，非证据/非 active commitment、无 raw prompt/evidence/secret）持久化；无安全输入/外部推理关闭不调用模型，LLM 失败或输出含秘密/复制原始证据（含归一化短摘录/短语复制）时回退确定性本地 derivation，仅 inputRefs 与该承诺/修订重叠的 artifact 会 stale（无关会话保持 fresh）、每会话保留最近 `consolidationArtifactRetention` 条（默认 8）且全表上限 200 条、硬删除清空、下次 compaction 重建。`draftMemorySkillFromTaskExperience` 调用宿主 LLM 生成受限 JSON 草稿，解析/校验失败回退确定性本地草稿。新增 `test/review-fixes.test.mjs` 验证默认路由、专用路由覆盖、无 LLM/失败回退、artifact 生命周期与内容不含密钥。
- `embeddingMaxInputChars` 截断会改变超长文本的向量语义（一致性优先、边界可控）；向量仍由 `maxExcerptChars` 有界的承诺内容生成。
- 并发信号量是单 Host 进程内共享（与单写者/单 Host 假设一致），不跨进程协调；`externalMaxConcurrency` 降低时不会取消已获得槽位的调用。
- 宿主 LLM route 解析只消费公开/文档化字段（assistant message source、session.requestHeader/requestContext、request/header 事件）；宿主变更这些字段时需按 #2 接缝说明复核。
- 与 #13 的集成：已合并 `21b0c5b`；`service.setBackgroundLlmRuntime`/`getBackgroundLlmRuntime` 是共享入口；复核后 #13 的 `draftMemorySkillFromTaskExperience` 已走 `completeForSkillDraft`（失败/不安全文本回退确定性本地生成）并保持 scope gate。本分支未修改 #13 原始工作树。
