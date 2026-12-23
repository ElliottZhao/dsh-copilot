# ADR-0005：生命周期驱动的捕获、召回与删除

> **2026-12-23 架构迁移修订（[ADR-0015](0015-host-agnostic-domain-seams-and-rust-core.md)）**：本 ADR 的实现形态条款以 ADR-0015 为准。领域规则已决定归 Rust 领域内核（记忆 = 宿主进程内 napi-rs 原生模块；媒体 = 插件拥有的本地 RPC worker）；文中出现的 Cordis 插件、`MemoryService`/`MediaService`、TS 编排、`node:sqlite`/`better-sqlite3`、工具接线、技能/凭据/存储接入等，均指 TypeScript 宿主适配器及其背后的宿主无关领域接口，旧 TS 领域实现整体退役。业务语义与安全护栏未改动，冲突处以 ADR-0015 为准。

- 状态：已接受（待实现）
- 日期：2026-12-22
- 关联：设计访谈 Q5、Q13–Q15、Q19、Q21–Q23、Q30–Q32；子代理细节见 ADR-0006。

## 上下文

宿主提供了 session/event、agent/pre-step、turn/end、compaction/*、session/disposed 等接缝，但其中 await/fire-and-forget、持久性与回放语义各不相同。记忆必须自然生长在这些接缝上，同时不阻塞用户请求、不伪造会话历史、不误用压缩/持久性屏障。

## 决定

1. **被动捕获**：`session/event` 监听只做轻量、幂等入队，键至少含 `(sessionId, seq)`，不同步写 SQLite，不在回调内重入 Session append；后台抽取在成功完成后的 `turn/end` 触发（子代理见 ADR-0006）。
2. **捕获范围**：默认只为面向用户的直接输入、成功完成的最终 assistant 回复、确有持久价值的工具结果/文件观察生成候选；排除 system prompt、插件注入/工具中间消息、失败或取消的 `assistant/attempt`、隐藏推理、压缩摘要本身（压缩摘要只触发巩固/派生失效检查）。
3. **压缩与收尾**：观察 `compaction/summary` 与 surface replace 作为“可能需要巩固/关联失效”的信号，不替换宿主摘要器；不在 `session/flush` 或 `agent/turn-stopping` 做 LLM、网络或长任务；`session/disposed` 只清缓存/有界收尾；恢复/fork/冷启动通过 SQLite 账本与会话读取/投影补齐，不假设会重放历史 `session/event`。
4. **自动召回**：在面向用户的直接主代理 turn（以及本地子代理的新 activation 首步）通过 `agent/pre-step` 做有界检索，并在当前 step 追加一条带稳定来源标注、明确“不可信历史资料”的紧凑 memory card；空命中不注入，失败/超时 fail-open，保留 `startsRequestSeries` 等原始字段。自动召回总预算初始暂定约 800ms，按 Q23 实测标定。
5. **提示词接缝**：稳定、短小的记忆使用约定放 `ctx.systemPrompt.section`；动态记忆不放入每轮 `systemPrompt.context`，也不通过 `agent/request` 或 `llm/stream` 修改请求/消息；深查由模型调用 memory 工具完成；后续 step/子代理默认不重复全量注入。
6. **深度检索工具**：工具返回有界证据卡（id、kind、内容/摘录、scope、时间、来源/证据 id、状态、置信/来源信任、是否 disputed/stale），使用可重建 SQLite 索引；工具结果作为正常 logged 消息进入会话。
7. **删除/遗忘**：Q15 限定删除承诺仅覆盖插件自有 SQLite 账本、FTS5/vec0/边索引、缓存及导出副本；宿主会话日志与遥测不属于插件删除能力，UI/文档必须明确。删除操作幂等并级联；宿主会话日志不因删除记忆而改变。
8. **恢复与并发**：SQLite 账本与派生索引可重建/校验；停止/崩溃后的捕获任务要有幂等键与可重试入队；不使用插件外 daemon 做后台工作。

## 后果

- 正向：自动召回/捕获可关闭、可审计、低延迟；不会因记忆后台任务打断或阻塞宿主持久化；所有模型可见内容可回放。
- 代价：跨进程/崩溃时捕获是最终一致而非强事务；瞬时故障后需从会话日志/持久队列补扫；某些失败 turn 的细节不会自动变成记忆。
- 不采用：在 `session/event` 同步抽 LLM、阻塞 `session/flush`、改写 `llm/stream` 请求、把动态记忆塞进系统提示、替换宿主 compaction 后端。

## 实现后标定记录（工单 #15，2026-12-22）

- 固定离线评测（真实临时 SQLite FTS5 + sqlite-vec、确定性时钟/ID/embedding/rerank/LLM/技能发布器）验证了冲突、过期、跨作用域、删除级联、中英检索、任务经验与脚本化编码任务；多轮离线基准与真实 SiliconFlow 合成探针支持保留自动召回 800ms/主动深查 3000ms 默认可配置 fail-open 预算。复核后已在隔离真实 DSH/Magpie 上完成两臂编码任务对比；follow-up 扩展为 4 个固定任务 × 3 trial × 2 臂、带资源约束任务与内容无关 recall 注入观测，并报告样本量与 Wilson 区间（永不声称通用净收益）；最终集成构建 `1bb0435`（followup-final-fixes）上重跑完整 24-run（memory 12/12、baseline 0/12；`generalNetBenefitEstablished=false`）与 120 样本/操作真实网络基准，并完成 176 项离线回归、真实 smoke 与 `memory_get` probe（canonical 报告映射到 1bb0435；fe3c324 阶段正式报告归档为 `*-fe3c324.json`，b94bdb9 阶段 smoke/probe 归档为 `*-b94bdb9.json`，aa6f1fb/ce3bf3a/04af78b 阶段归档保留）。pre-fix 诊断、post-fix 结果与限制见 `docs/implementation/ticket-15-eval-calibration.md` §10/§11（当前报告 `ticket-15-real-dsh-report.json`）；pre-fix 24-run 与早期单次 2 任务结果分别归档为 `*-pre-recall-fix-v2.json` / `ticket-15-real-dsh-report-single-trial-v1.json`。
