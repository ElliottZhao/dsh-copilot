# 工单 #6 实现说明：捕获生命周期

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：已实现（2026-12-22）；基于集成分支 `feat/dsh-copilot-memory-v1` 的 #2/#3 代码。
- 对应工单：GitHub #6；规格 #1。
- 分支：`ticket/6-capture-lifecycle`；工作树：`dsh-copilot-worktrees/ticket-6`。
- 相关代码：`packages/memory/src/{capture,llm-extraction,consolidation,lifecycle,extraction,contracts,service,caller}.ts`。
- 相关测试：`packages/memory/test/capture-lifecycle.test.mjs`（新增 9 个场景）及既有 boot / lifecycle / memory-service / tools / client / skills / scope-identity 测试。

## 1. 事件入队与后台抽取

- `session/event` 回调只做同步内存操作：按 `(sessionId, seq)` 去重、有界环形缓冲（每 session 800 事件 / 2000 seq / 最多 64 个 session）、`turn/start`/`turn/end` 的任务谱系更新，以及 `setImmediate` 调度。**不在回调内读写 SQLite、调用 LLM/网络或 `session.append`**。
- 只有 `turn/end` 且 `reason.kind === 'completed'` 才调度后台抽取；失败、取消、`assistant/attempt`、`turn/end` 的其他 reason 都不产生候选。
- 后台任务优先通过 `session.readEvents(firstLiveSeq)` 读取精确的会话切片（`turn/start` 到 `turn/end`），仅在宿主未提供该方法或读取失败时回退到有界内存快照；按 `turn` 精确定位最后一段 `turn/start .. turn/end`。
- 幂等键：抽取运行使用 `runKey = \`${sessionId}:turn:${turn}\``（`extraction_runs` 主键）；证据使用 `(sessionId, seq, messageId)` 唯一来源约束。`extraction_runs` 的查询已移到后台任务内，不在 `session/event` 同步路径上。
- 重试与恢复（final-fixes 更新）：后台 immediate 开始执行时才在 `capture_jobs` 持久化幂等 job key（主抽取为 `extraction:${runKey}`，任务经验为 `task_experience:${child}:${run}`），再标记 active/completed/failed；成功仍写 `extraction_runs`。`session/event`/turn-end 回调仍只做内存入队，不同步写 SQLite。失败不写 run 行；同一进程内后续 live 抽取成功后经 deferred recovery 重试 pending/failed/active 且 attempts<20 的 job（单飞锁，按 attempts 有界）；宿主重启时单次重放 ≤50 条可恢复 job（含已持久 pending/active/failed），另扫描 `sessions.list()` 可见的 live/可列 Session 日志补漏未持久化 turn，日志补扫上限 ≤20 turns（按 `firstLiveSeq` 切片）。`sessionQuery.readSession` 可读取已由 job/列表指名的冷 Session。**未闭合边界**：`sessions.list()` 不枚举全部冷持久 Session；turn/end 已提交但 immediate 尚未持久化 job 之间的崩溃窗口在“不同步写 SQLite”的规格约束下不保证恢复。不使用插件外 daemon。
- 并发/取消：同一 run 在活动集合中时重复触发被合并；插件卸载会中止 AbortController 并等待所有待处理任务有界结束；`session/disposed` 只清缓存并让已调度的有界收尾用快照完成，不阻塞、不中止进行中的短任务。

## 2. 捕获范围（inclusion / exclusion）

| 材料 | 处理 | 证据 `sourceKind` / `sourceTrust` |
| --- | --- | --- |
| 直接用户输入 `user/message` 且 `source.kind === 'user'` | 捕获 | `user_statement` / `user_direct` |
| 成功完成 turn 的**最后一条** `assistant/message` 的 text 块 | 捕获（要求非中断、无 tool-call 块、非平凡且长度 >= 8） | `assistant_final_reply` / `assistant_final` |
| 有持久价值的 `tool/result`（非错误、非中间、工具名可判定） | 捕获 | `tool_result` / `tool_observation` |
| 文件/工作区观察类工具结果（read/list/grep/edit/write/patch 等） | 捕获为文件观察 | `file_observation` / `file_observation` |
| `system/message`、`developer/message` | 忽略 | — |
| 非直接用户 `user/message`（skill 注入、recall 卡片、`compact-checkpoint`、`agent-message`、runtime context 等） | 排除 | — |
| `assistant/attempt`、被中断/非 model 来源的 assistant 消息、reasoning 块与 `stream` 隐藏推理 | 排除 | — |
| 非最终 assistant 消息（带 tool-call 的中间 step） | 排除 | — |
| `tool/result` 的错误结果（`data.error` / `isError`）、`meta.intermediate` / `meta.final === false`、`todo`/`progress`/`plan` 等中间工具 | 排除 | — |
| 记忆工具自身结果（`memory_*`） | 排除，避免召回内容回灌为证据 | — |
| `compaction/summary` 摘要正文、`compaction-checkpoint` 用户消息、任何 `surfaceOp.op === 'replace'` 的事件 | 排除，只作为巩固信号 | — |

`tool/result` 的“持久价值”是工单 #6 的 tracer 启发式：工具名来自配对的 `tool/call`（或消息 source），排除记忆工具与中间工具后，名称匹配文件/工作区或命令/测试/git 类工具且文本非空、非平凡（>= 8 字符）才捕获；错误与带中间标记的结果一律排除。该启发式在 #4/#5/#11 的谓词策略落地后可替换。

## 3. 宿主 LLM 路由、超时与失败处理

- 默认通过 `ctx.llm.stream` 做后台抽取；`ctx.llm` 缺失、无路由或显式提供 `options.extractor` 时使用本地确定性抽取器。
- 路由优先级：显式专用配置 `extractionProvider` + `extractionModel`（都非空才生效）→ 当前 turn 最后一条 `assistant/message` 的 `source.provider/model`（回答路由）→ `session.requestHeader().config` → 最近的 `request/header` 事件 `header.config` → `session.requestContext()`。
- 调用参数：`provider`、`model`、单条 user 消息（只含允许捕获材料的编号条目，最多 10 条、每条 <=400 字符、总 prompt <=4000 字符）、`maxTokens`（`extractionMaxTokens`，默认 800）、`sessionId`、`signal`、`purpose: 'copilot-memory'`。不发送系统提示、完整工具输出、被排除材料或 secret 模式内容（发送前再次过滤）。
- 超时：`extractionTimeoutMs`（默认 15000ms，范围 50–120000）通过 `AbortController` 与 `withDeadline` 双重约束；超时/抛错/非法 JSON/空响应的流式调用会 abort，并回退到本地确定性抽取器，保证宿主 turn 与 `whenIdle` 不被外部模型故障拖垮。模型响应要求 JSON 数组 `{kind, content, sourceIndex}`，未知 kind/越界 sourceIndex/空内容被丢弃，非法响应整体回退。
- 新增非敏感 Config：`extractionTimeoutMs`、`extractionMaxTokens`、`extractionProvider`、`extractionModel`（专用路由覆盖的接缝，供后续工单使用）；无 API key 字段。

## 4. 压缩 / surface replace 只触发检查

- 监听 `session/event` 中的 `compaction/summary` 与任意 `surfaceOp.op === 'replace'`（含压缩检查点），只调度后台 `noteConsolidationCheck`；不调用/替换宿主 `ctx.compaction`，不写 Session，不把摘要正文作为证据。
- 每次检查递增 `getStatus().consolidation.checks` 与 `derivedInvalidations`，记录 `lastAt`，并扫描账本中已过 `valid_to` 的承诺数 `expiredObserved`（不修改记录）；为后续 #4/#5/#11 的巩固/过期/派生失效策略提供信号入口。
- 完整候选过期 TTL、stale 标记与派生索引重建属于后续工单；本工单保证信号存在、可观察且 fail-open。

## 5. 恢复 / fork / 冷启动

- `apply(ctx)` 不扫描或重放历史 `session/event`；冷启动后只对新的完成信号做后台精确读取。
- `firstLiveSeq`（若存在）用于排除 fork/恢复继承的种子前缀：切片起点早于 `firstLiveSeq` 的 turn 不捕获；新 turn 即使复用旧 turn 编号，也会取最后一段匹配的 live 切片。
- 重启后依靠持久 SQLite 账本：同一 `sessionId:turn:turn` 的 run 已存在时后台直接跳过，重复的 `turn/end`（新 seq）不会产生重复证据/候选。
- `session/disposed` 清理该 session 的缓冲、召回记录与完成缓存；已调度的任务持有有界快照并在超时内完成。插件卸载移除监听器、清定时器、abort 进行中的调用并等待 pending 收尾。

## 6. 验收点映射

| 验收点 | 实现 / 测试覆盖 |
| --- | --- |
| `session/event` 只做内存级 `(sessionId, seq)` 幂等入队 | `onSessionEvent` 的 seen 集合与有界缓冲；测试 “session/event enqueues idempotently…”、“duplicate triggers are idempotent…”；回调内无 DB/LLM/append |
| 成功 `turn/end` 才触发后台抽取；失败/取消/`assistant/attempt` 无候选 | `sliceCompletedTurn` 只接受 completed；测试 “failed, cancelled and attempt-only turns never produce candidates” |
| 捕获直接用户 / 最终 assistant / 持久工具与文件观察；排除 system/注入/中间/隐藏推理/摘要 | `capture.ts` 分类与 `extraction.ts` 阈值；测试 “capture includes direct user, final assistant and durable tool/file observations while excluding other material” |
| `compaction/summary` 与 surface replace 只触发巩固/过期/派生失效检查 | `consolidation.ts` + `service.noteConsolidationCheck`；测试 “compaction summaries and surface replacements trigger consolidation checks without becoming evidence” |
| `session/flush` / `agent/turn-stopping` 不做 LLM/网络/长任务，后台不阻塞 | 不注册这两个监听器；测试 “session/flush and agent/turn-stopping do no model or network work; background extraction never blocks” |
| 后台幂等可重试，重复 `(sessionId, seq)` / 同 turn 不重复 | `extraction_runs` runKey、证据来源唯一、completedRuns；测试 “duplicate triggers are idempotent and a failed background job retries on the next completed signal” |
| 默认用宿主 turn 路由，带超时/失败处理 | `resolveTurnRoute` + `HostLlmExtractor` + `extractionTimeoutMs` 回退；测试 “background extraction uses the host turn model route via ctx.llm with timeout and failure fallback”、“a dedicated extraction route overrides the turn route…” |
| `session/disposed` 有界清理；恢复/fork/冷启动精确读取且不重复 | `readEvents(firstLiveSeq)`、账本 run 跳过；复核新增 schema v7 `capture_jobs` 持久幂等 job key + 有限启动恢复/扫描补漏（持久化 run/activation 键）；测试 “H3 durable capture job recovers…” 验证重启恢复、既有 cold-start/disposed 测试保持通过 |
| 最小宿主夹具只经 `apply(ctx)` 观察；不写每轮系统提示/不新增 Session 事件类型 | 全部新增测试通过 `mountMemory` → `apply(ctx)`；测试中断言不调用 `session.append` / `systemPrompt.section`；实现无 Session append、无 systemPrompt 注册 |

## 7. 验证命令与结果

- `pnpm --filter dsh-copilot-memory test` → 合并 #7 前 27/27；合并最新集成 tip `55a61b0`（#7）后 33/33（含新增 9 个捕获生命周期场景与 #7 的 6 个检索场景）。
- `pnpm typecheck`（根）→ pass；`pnpm build`（根）→ pass；`pnpm test`（根）→ pass。
- 未访问真实网络或真实模型；测试使用确定性 fake `ctx.llm`、最小 `Context` 宿主夹具与临时 SQLite。

## 8. 设计决定与已知风险

1. **工具持久价值是启发式**：当前按工具名类别 + 文本长度 + 中间/错误/记忆工具排除判定，可能把部分瞬时命令输出误当持久观察，也可能漏掉命名非常规的工具；后续 #4/#5 的谓词/策略与 #10 的评测应替换或调优。
2. **最终 assistant 回复阈值保守**（>=8 字符、排除平凡确认、问句、tool-call step、中断消息）：避免把“好的，已记住。”等噪声变成候选；可能漏掉很短但有价值的结论。
3. **宿主 LLM 失败回退本地抽取器并记完成 run**：不会无限重试模型；模型故障后该 turn 以确定性捕获完成，后续同 turn 重复触发不会再调用模型。需要观察外部失败的完整指标/专用重试策略留给 #10/#11。
4. **巩固/过期检查当前只计数与扫描**：`consolidation` 状态字段是新增可观察面；真正的候选 TTL、stale 标记、派生索引失效在 #4/#5/#7/#11 实现，本工单不修改这些语义。
5. **内存快照有界**（800 事件）：极长 turn 在无 `readEvents` 的夹具里可能丢失 `turn/start`；真实宿主优先用 `session.readEvents(firstLiveSeq)`，避免依赖事件缓冲。
6. **子代理捕获不在本工单**：`header.origin === 'subagent'` / delegationDepth 的 session 目前不做 turn 捕获（#12 负责 task experience 与 activation 幂等）。
7. **并发分支**：新增 `capture.ts`、`llm-extraction.ts`、`consolidation.ts` 保持模块隔离；对 `service.ts` 只做增量字段/方法与 `ingestTurn` 的 `sourceKind` 扩展，`contracts.ts` 新增配置与抽取输入类型，便于 #4/#7 合并。已合并最新集成分支 tip `55a61b0`（#7 本地检索）：`ingestTurn` 经 `createCommitment` 自动写入 `RetrievalIndex`，新增的 assistant/tool/file 证据可被 FTS5 检索；README 冲突保留 #7 检索条目与 #6 生命周期条目，全部 33 项测试通过。
