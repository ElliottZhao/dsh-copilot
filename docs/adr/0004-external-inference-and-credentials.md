# ADR-0004：外部推理、凭据与延迟预算

> **2026-12-23 架构迁移修订（[ADR-0015](0015-host-agnostic-domain-seams-and-rust-core.md)）**：本 ADR 的实现形态条款以 ADR-0015 为准。领域规则已决定归 Rust 领域内核（记忆 = 宿主进程内 napi-rs 原生模块；媒体 = 插件拥有的本地 RPC worker）；文中出现的 Cordis 插件、`MemoryService`/`MediaService`、TS 编排、`node:sqlite`/`better-sqlite3`、工具接线、技能/凭据/存储接入等，均指 TypeScript 宿主适配器及其背后的宿主无关领域接口，旧 TS 领域实现整体退役。业务语义与安全护栏未改动，冲突处以 ADR-0015 为准。

- 状态：已接受（待实现）
- 日期：2026-12-22
- 关联：设计访谈 Q6、Q9–Q11、Q13、Q23、Q25、Q32。

## 上下文

用户允许调用宿主的 LLM 请求能力，并允许使用 SiliconFlow 的免费 `BAAI/bge` 系列做 embedding/rerank；现有 `SILICONFLOW_API_KEY` 已配置。SiliconFlow 调用会把查询/记忆文本发给第三方，免费模型当前定价与额度可能变化且需要账号资格；宿主 LLM 后台调用也会消耗模型额度。因此外部能力必须显式、可观察、可关闭、可降级，不能成为记忆核心的硬依赖。

## 决定

1. **默认使用宿主 LLM**：后台候选抽取、巩固/摘要、记忆技能草稿等由宿主 `ctx.llm` 服务按当前/所属 turn 的路由调用；只有用户显式配置专用 `memory` 模型/路由时才切换到该配置。每次调用有 token、超时、并发上限和总开关。
2. **SiliconFlow 默认模型与启用**：当 `SILICONFLOW_API_KEY` 可用时，默认启用 `BAAI/bge-m3`（embedding，1024 维，8192 tokens）和 `BAAI/bge-reranker-v2-m3`（rerank，8192 tokens）；端点、模型、开关、超时、重试与批量可配置。BGE embedding 以 SiliconFlow `/v1/embeddings` 原生协议调用（单批最多 32 项），rerank 以其 `/v1/rerank` 原生协议调用，不假设 rerank 兼容 OpenAI SDK。
3. **凭据**：通过 `credentialRef('SILICONFLOW_API_KEY')` 读取共享 refs 中的密钥，每次请求按操作解析，不缓存到日志/配置；设置页通过 `remote.credentials.describe/set/unset` 显示/替换/清除；**不把明文 key 写入 Config，也不用 `role('secret')` 冒充凭据存储**。如需隔离，未来可加可选的专用 `apiKeyRef`，默认仍用共享引用。
4. **外发数据边界**：只发送当次任务所需的最小片段（embedding 文本/查询、rerank 的查询+候选文本），不发送整本账本、系统提示词、凭据或工具输出全量；`sensitivity=secret` 或命中凭证/令牌模式的内容永不发往第三方、仅本地检索且不生成远端向量；作用域可设 `externalInference: off`；设置页明确展示 provider、模型与用途；插件日志不记录秘密或完整外发文本。
5. **失败/降级**：无凭据、网络失败、429/5xx、超时或模型不可用时，自动退化到 SQLite FTS5/关键词、原始证据/图片段与原有排序；写入侧的 embedding 失败保留待处理状态，不阻塞捕获与用户操作；rerank 失败回退向量/词法排序；绝不拖住工具调用、turn 或 `session/flush`。
6. **召回调用边界**：`agent/pre-step` 自动召回默认只做本地账本/索引检索；若 query embedding 能在预算内返回则加入向量融合，否则立即回退本地检索；**自动召回不调用 rerank**，rerank 仅用于 `memory_search` 等主动深查/用户触发检索。
7. **延迟预算**：以可配置的暂定默认值启动（自动召回总预算约 800ms，主动深查约 3s），但这是性能调参目标而非架构不变量；按 Q23 在实现后经多轮基准（本地、不同网络、embedding/rerank 延迟、缓存命中、数据规模）标定再确定最终默认值。
8. **向量与模型切换**：embedding 模型 ID、维度、分块与索引版本随向量记录；切换模型需全量重算并标记旧向量过期；不混合不同模型的向量空间。

## 后果

- 正向：有宿主 LLM 就能工作，有 SiliconFlow key 就自动获得语义检索/重排，外部故障不破坏核心记忆；数据外发可见、可关、可最小化。
- 代价/风险：SiliconFlow 免费政策、限流和可用性不由插件保证；将文本发往第三方需接受其隐私/合规边界；后台抽取消耗宿主模型额度；必须防止秘密进入外发内容。
- 不采用：默认关闭全部外部能力导致功能残缺；或把用户原始记忆全量默认发往第三方；或在插件 Config/日志中保存明文密钥。

## 实现后标定记录（工单 #15，2026-12-22）

- 离线多轮基准（5 轮 × 16 查询、160 条临时 SQLite 记忆、1024 维合成向量/固定本地 embedding 与 rerank 替身）：自动召回 p95 为 23–65ms，主动深查 p95 为 60ms；预算超时实测 120ms 自动召回/150ms 深查均按期限 fail-open 返回且不抛给调用方。
- 结论：继续以 `recallBudgetMs: 800`、`deepSearchBudgetMs: 3000` 作为**可配置的暂定 fail-open 截止时间**，不写成硬保证；离线数据未包含真实 SiliconFlow 网络 RTT/推理质量，不能据此降低默认值，最终值仍待真实网络/硬件多轮数据。详见 `docs/implementation/ticket-15-eval-calibration.md`。
