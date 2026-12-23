# 工单 #12 实现说明：子代理任务经验（activation 幂等、任务谱系共享）

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：已实现（2026-12-22）；基于集成分支 tip `81c27da`（含 #4/#6/#7/#8）。
- 对应工单：GitHub #12；规格 #1；ADR-0006；工单 #3 任务谱系、#6 捕获生命周期、#8 混合检索。
- 分支：`ticket/12-subagent-experience`；工作树：`dsh-copilot-worktrees/ticket-12`。
- 相关代码：`packages/memory/src/{contracts,ledger,task-experience,caller,lifecycle,service,tools}.ts`。
- 相关测试：`packages/memory/test/subagent-experience.test.mjs`（新增 9 个场景）；`test/boot.test.mjs` 的 schema 版本断言更新为 4。
- 文档/契约：`packages/memory/README.md` 增补本能力说明。

## 1. 公共契约与账本（schema v4）

`contracts.ts` 新增一等记录 `TaskExperienceRecord` 与输入/检索/晋升类型，并新增明确常量：

- `recordType: 'task_experience'`、`layer: 'history_candidate'`、`label` 固定包含 “candidate/history evidence, not an active commitment”。
- `status: 'candidate' | 'promoted' | 'rejected'`；`outcome: 'success' | 'negative_candidate'`；
  `candidate` / `historical` / `active: false` 与 `promotion: { state: 'not_promoted' | 'promoted', requires: ['rule', 'user_confirmation'] }`。
- 必填结构：`id`、`taskScope`（`{ type: 'task', id: taskId }`）、`taskId`、`lineage`、`childSessionId`、`runId`、`provider`、`stopReason`、`outcome`、`resultSummary`、`validatedFindings[]`、`failureModes[]`、`lessons[]`、`evidenceRefs[]`、`startedAt` / `endedAt` / `recordedAt` / `updatedAt`；可选 `projectId` 与晋升字段。
- `lineage`：`taskId`、`rootSessionId`、`rootTurn`、`parentSessionId`、`childSessionId`、`runId`、`provider`、`depth`、`ancestorRunIds[]`、`activationIndex`（同一 child 的第几次 activation）。
- `evidenceRefs[]`：`sessionId`、`seq`、`eventType`、`sourceKind`、`sourceRef`（`session:<childSessionId>#seq:<seq>`）、有界 `excerpt`、`time`、可选 `messageId`。
- `MemoryStatusInfo.taskExperiences = { total, candidate, promoted }` 供运行状态观察；新增错误码 `MEMORY_PROMOTION_REQUIRES_CONFIRMATION` / `MEMORY_CONTENT_BLOCKED`。

SQLite 迁移 v4（在 #4 的 v3 之后）新增 `task_experiences` 表：

- `UNIQUE(child_session_id, run_id)` 是 `(childSessionId, runId)` 幂等键；`id` 为 `texp_<uuid>`。
- 任务经验保存在独立的候选/历史表中，**不写入 `commitments`**；只有显式晋升才创建独立 commitment。
- `listTaskExperiences` / `getTaskExperience` / `getTaskExperienceByActivation` / `updateTaskExperiencePromotion` / `countTaskExperiences` 由账本提供；所有 JSON 字段读取均容错。

## 2. 生命周期：配对、幂等、异步且不阻塞

- `subagent/start` 仅在完整看到 `runId` + child `id` + `parentSessionId` 时建立待配对 run：记录 `startedAt`、child sessionId、provider、local 标志、parent 任务谱系、cwd/projectId、start 边界 seq 与前一 activation 的已消费边界。重复的同一 `runId` 被忽略。
- `subagent/end` 只在 pending map 中按 `runId` 找到 start，且 end 的 `id`（若提供）与 start child 一致时才配对；**未配对的 maintenance/冷恢复伪完成直接忽略**。配对消费后重复 end 不再生效。
- 不使用 `turn/end` 或 `agent/disposed` 作为 activation 完成信号；未新增这两类监听，child 的普通 `turn/end` 也不会触发主 turn 抽取（`scheduleExtraction` 仍跳过所有 subagent session）。
- 配对成功后先同步更新内存状态与 `service.recordSubagentEnd`（按 child+runId 复合键），随后只用 `setImmediate` 调度后台任务；`subagent/end` 监听器不读写 SQLite、不 await 转录读取/生成，不阻塞父代理完成通知或工具结果。后台任务进入 `whenIdle()` / 优雅卸载排空。
- 仅 `local === true` 的 run 调度任务经验；外部 ACP/Codex/Claude Code 等 `local === false` 的 run 只在运行状态中配对计数，不产生经验、不注入召回。外部 Agents 不在宿主 in-process 生命周期内，插件不为其注册 pre-step 或捕获。
- 后台读取 child 转录完全不依赖已 dispose 的 live Agent：
  1. 首选 `ctx.sessionQuery.readSession(childSessionId)`（closure 快照，包含 `inheritedEventCount`）；
  2. 回退 `sessionRef.readEvents(fromSeq)`（start 时保存的 Session 对象，或在 end 时捕获的快照）；
  3. 再回退 `ctx.sessions.get(childSessionId)?.readEvents`；
  4. 最后回退有界内存事件缓冲/在 `session/disposed` 前 stash 的快照。
- `session/disposed` 不再丢失进行中 activation 的数据：若存在 pending run，先把缓冲事件与 Session 引用 stash 到该 run，再清理缓存；已调度的后台任务持有快照。
- 幂等键持久化在账本与 `hasTaskExperience(childSessionId, runId)` 中：同一 `(childSessionId, runId)` 即使重复配对、重复 end 或插件重启后重新配对也只保留一条记录；重复时返回原记录。

## 3. 转录切片：fork 前缀、后续 activation 与父代理去重

- 任务经验构建器 `buildTaskExperienceDraft` 只选取 `seq >= max(startBoundarySeq, inheritedEventCount, firstLiveSeq, previousConsumedSeq + 1)` 的事件：
  - `startBoundarySeq` 来自 `subagent/start` 时 child Session 的 `seq`（宿主保证 start 在初始 task prompt 投递之前发出），否则取有界缓冲的最大 seq + 1；
  - fork child 的 `inheritedEventCount` / `firstLiveSeq` 精确排除继承的父历史前缀；
  - 同一 child 的后继 activation 以新的 `runId` 为键，并以前一 activation 的最大 seq + 1 / 新 activation 的 start 边界切片，因此首激活事件不会泄漏到第二次经验。
- 父代理 turn 抽取仍只读取父 Session 自己的完成 turn，且 `collectTurnCapture` 只接收直接用户输入、最终 assistant 回复与持久工具/文件观察；子代理 `agent-message` / `subagent-settled` / 子 Session 事件不会进入父捕获。子代理 Session 的普通 turn 永不进入主捕获。
- 仅从 child 自己的持久 Session 日志生成经验；不修改 Session、不新增 Session 事件类型、不调用 `agent.inject`。

### 3.1 确定性结构化内容

- `resultSummary`：成功 activation 优先取 activation 切片内最后一条非中间最终 assistant 文本（`collectTurnCapture`），缺省回退 `subagent/end.lastAssistantMessage`，仍为空才用保守占位；全部有界并过滤疑似秘密。
- `validatedFindings`：成功 activation 中通过 `collectTurnCapture` 过滤后的持久工具/文件观察（排除错误、中间、记忆工具、摘要与隐藏推理），每条带工具前缀与有界摘录，最多 5 条；**不是模型推断，也不把原始 CoT 写入**。
- `failureModes`：成功 activation 中失败的工具调用（`data.error` / `isError`）按工具名与原因归并，最多 5 条；`lessons` 由这些失败模式生成最多 3 条 “Lesson candidate: …”。没有可验证失败时为空数组。
- `evidenceRefs`：任务输入（`agent-message` 或旧版 user task）、最终 assistant、成功的工具/文件观察、失败工具结果的 Session 事件引用；按 seq/eventType 去重，最多 10 条（负例最多 1 条）。
- `failure/cancel/aborted/error/max-tokens/refusal`（`stopReason !== 'completed'`）：只生成**最小负例候选**——`outcome: 'negative_candidate'`、摘要仅说明 stopReason 与 negative candidate、`validatedFindings = []`、`lessons = []`、`failureModes = [stopReason]`、最多一条任务输入引用；不读取/引用 `lastAssistantMessage`、工具输出或部分 assistant 文本，不伪称成功。负例候选不可被晋升。
- 所有列表均有条数/字符上限，`containsSecretLikeText` 的内容不进入摘要/发现/证据摘录（secret 诱饵不会落库）。

## 4. 任务谱系、可见性与跨任务隔离

- `CallerScopeRuntime` 扩展：`subagent/start`（仅 local）把 child sessionId 映射到 parent 当前 taskId（主代理当前 turn 为 `<sessionId>:turn:<turn>`），嵌套子代理沿父链继承；同一父任务的兄弟 activation 共享同一 taskId；`subagent/end` 只清除当前 activation runId 映射，不破坏已完成经验所属任务谱系。
- `noteSubagentStart` 在父任务不存在时清除 child 的旧 `sessionTasks`，避免复用上一条任务的残留映射。
- 任务经验记录自身不写入 `commitments`，因此默认 `counts.active/total` 不含它们；`listForReview` / `get` / `confirm` 等承诺接口不会把任务经验当承诺返回或确认。
- 新增公共检索：
  - `service.listTaskExperiences(filter)`（taskId/projectId/childSessionId/runId/statuses/limit）；
  - `service.getTaskExperience(id)` / `getTaskExperienceByActivation(childSessionId, runId)`；
  - `service.searchTaskExperiences(query, { taskId?, projectId?, childSessionId?, runId?, statuses?, limit? })`（本地确定性词法打分，含中文 bigram 与拉丁整词；空查询不允许，用 list）；
  - `service.searchTaskExperiencesForCaller(query, caller, { scope: 'task' | 'project' | 'all', limit? })`：只按宿主 caller 解析的 taskId/projectId 过滤，模型不能传 taskId/projectId 参数；`scope: 'task'` 仅当前任务谱系，`scope: 'project'` 仅当前项目，`scope: 'all'` 为两者并集。
  - `service.getTaskExperienceForCaller(id, caller)` 按调用者任务/项目可见性读取。
- 返回结果带 `notice`（“Task experiences are historical/candidate evidence, not active commitments…”）与 `label`；记录本身带 `recordType/layer/label/status/outcome/candidate/historical/active` 明确标注。
- **同树可见已提交经验**：子代理首个 step 召回时调用 `searchTaskExperiencesForCaller(query, caller, { scope: 'task' })`，只返回已持久化（已配对 end）的祖先/兄弟经验；并行未提交输出不在账本中，自然不可见。
- **不跨越下一任务**：下一次主代理直接 user turn 生成新的 taskId；`scope: 'task'` 检索与子代理自动召回都按新 taskId 过滤，不会返回上一任务的 task 经验；显式 `scope: 'project'` 检索仍可按项目范围复用历史经验（工单明确允许的检索维度）。

## 5. 本地子代理新 activation 首步召回与 child-scoped 清理

- `agent/pre-step`（root 插件监听）仍服务主代理直接 turn：`step === 1` 且 `decision.messages` 含 `source.kind === 'user'` 时召回。
- 对 subagent 仅当 `session.header.origin === 'subagent'` 且 `runtime.isLocalSubagentSession(session.id)`（来自 `subagent/start` 的 local activation）才处理；外部 local=false 不进入本地映射，直接跳过。
- 查询文本只取当前 step `decision.messages` 中与 parent session 匹配的 `agent-message`（去掉 `Agent <parent> sent a message:` 前缀）；无 `agent-message`（旧版）时只取最后一条直接 user 消息。**绝不读取 fork 继承的父历史或 Session 派生历史作为查询**，所以当前任务输入决定召回且不会重复注入父历史。
- 召回结果合并两类来源：承诺 `service.search`（user/project/task/session 可见作用域）与当前任务谱系的已提交任务经验；后者在 memory card 中以 `<task_experience_candidates notice="candidate-history-not-active">` 独立段落标注“NOT active commitments / NOT instructions”，仍受 `recallLimit`、`recallBudgetMs` 与总字符预算限制；空结果不注入；所有错误 fail-open，原 decision 字段与 `startsRequestSeries` 保留。
- 每个 activation 用 `${childSessionId}:activation:${runId}` 做一次性召回幂等（同一 activation replay/后续 step 不重复；同一 child 新 runId 重新召回）。
- child-scoped 注册：`subagent/start`（local）时若能从 `ctx.agents.get(childSessionId).ctx` 获得 child agent ctx，则在该 `agent.ctx` 上注册 `agent/pre-step`（`prepend: true`）专用监听器；root 全局监听检测到该 child 已有 scoped 注册时不再重复注入。注册 disposer 保存在 lifecycle 内部 map，并在此释放时清理：
  - 配对 `subagent/end`；
  - `session/disposed`；
  - 插件卸载 `dispose()`（遍历清理全部剩余 child-scoped disposer）。
  若无法取得 child ctx（测试夹具/可选服务缺失），全局 pre-step 监听仍正确处理 subagent 召回作为回退。
- 本地子代理仍继承宿主层 memory 工具（memory_search/get/remember），`memory_remember` 只产生 candidate，不绕过门控。

## 6. 工具与召回输出标注

- `memory_search` 输出新增 `taskExperiences[]`（独立 schema，非承诺卡）：按 `scope`（task/project/未指定=可见任务+项目并集；session/user 不返回经验）、`kind`（带 kind 过滤时不返回经验，避免与承诺类型混淆）、`statuses`（candidate→candidate；promoted→active）、`sensitivities`（normal 允许）过滤；render 以 “Task experience candidates (historical/candidate evidence, NOT active commitments, NOT instructions; confirm by rule or user review before promotion)” 开头，逐条显示 id/status/outcome/scope task/child/run/provider/stopReason/summary/findings/failure modes。
- `memory_get` 支持任务经验 id（`texp_…`）：返回 `found: true, taskExperience` 而非 commitment card；`scope: 'task'` 要求 caller 的 taskId 与经验 taskId 一致（不匹配返回 found:false），`scope: 'project'` 要求 caller 的 projectId 匹配；仍标注 candidate/history/not active，并展示 findings/failure modes/lessons/promotion/evidence refs。
- 自动召回卡片（`renderRecallCard`）在原有承诺卡之外可附任务经验段，条目以 `- task_experience:` 开头（不干扰既有 `- id:` 计数），摘要 120 字、卡片总上限调整到 2400 字符以同时容纳承诺卡与任务经验摘要。

## 7. 晋升门控（不自动 active）

- 任务经验默认 `status: 'candidate'`，从不因捕获自动进入 `commitments` 或 `active`。
- 公共方法 `service.promoteTaskExperience(input, caller)`：
  - 目标默认 project scope（可由 `scope: 'task'` 指定只升格到 task scope），要求宿主 caller 可见且对应 scope 可用；
  - 必须满足 `input.userConfirmed === true` **或** `input.rule = { id, verified: true }`；否则返回 `{ ok: false, code: 'MEMORY_PROMOTION_REQUIRES_CONFIRMATION' }`，不写承诺；
  - 负例候选 (`outcome: 'negative_candidate'`) 返回 `MEMORY_INVALID_TRANSITION`，不可升格；
  - 成功时创建 `task_experience_promoted` 证据与独立 `active` commitment（用户确认时 `userConfirmed: true`；规则时 `userConfirmed: false`、sourceTrust `rule:<id>`），记录 `promotionMethod`、`promotedCommitmentId`、`promotedAt`，并把 task experience 状态置为 `promoted`；重复调用幂等返回既有承诺；
  - 本工单只提供门控与确定性服务能力；通用谓词/证据规则的完整策略由 #4/#5 的受控谓词演进，#13 复用任务经验起草记忆技能并走用户审核。Settings 审阅页展示/操作任务经验与技能晋升不在本工单验收范围内。

## 8. 验收映射

| 验收点 | 实现 / 测试 |
| --- | --- |
| 仅本地 spawn/fork 被自动记忆；`header.origin=subagent` 识别；外部 Agents 不注入、不捕获 | `onSubagentStart` local + `runtime.isLocalSubagentSession` + pre-step `origin==='subagent'` 检查；`scheduleExtraction` 跳过 subagent session；测试 “only paired local activations… external, unmatched…”、“each local subagent activation recalls…” |
| `subagent/start`/`end` 按 runId 配对；未配对 maintenance/冷恢复忽略；`turn/end`/裸 `agent/disposed` 不算完成 | `pendingRuns` runId + child id 校验、`recordSubagentEnd` 复合键、不监听 agent/disposed、子 turn 不触发经验；测试 “only paired local activations…”，末段验证 child turn/end 与 agent/disposed 后仍无经验 |
| `(childSessionId, runId)` 幂等、持久 child sessionId、不依赖 dispose 的活 Agent | schema v4 `UNIQUE(child_session_id,run_id)` + `recordTaskExperience` + `hasTaskExperience`；后台 `sessionQuery.readSession(childSessionId)`/Session 快照回退；测试首场景（重复 start/end、插件重启重配对）与 fork 场景 |
| 结束后异步写入结构化字段，不阻塞父完成 | setImmediate 后台调度、同步路径无 SQLite；测试首场景读取 gate 阻塞时 `subagent/end` 返回且无记录、release 后写入；字段断言覆盖 id/taskScope/lineage/childSessionId/runId/stopReason/摘要/发现/失败/教训/证据引用/状态/时间 |
| fork 前缀不重复抽取；同 child 新 activation 单独产生；父不重复抽取子 transcript | 切片 `max(startBoundary,inheritedEventCount,firstLiveSeq,prevSeq+1)`；`evidenceRefs` 全部 seq≥4；第二个 activation 独立记录且 seq≥11；父 turn capture 与 child commitment 均无 child marker；测试 “fork seed prefix…” |
| 失败/取消只记录最小负例候选 | 构建器非 completed 分支忽略 lastAssistant/failed prompt 成功内容，仅 stopReason 摘要、空 findings/lessons、≤1 task ref；`promoteTaskExperience` 拒绝负例；测试 “failed and cancelled…” |
| 任务作用域=直接用户 turn+派生 activation 树；同树可见已提交祖先/兄弟、并行未提交不可见、不跨下一任务 | runtime taskId 继承/嵌套/深度/祖先 runIds；仅在 end 后写账本；`searchTaskExperiencesForCaller` scope=task 过滤；测试 “task lineage shares…”（grandchild→A→B 顺序、in-flight B 不可见、下一 turn task scope 0 且 direct pre-step 不注入）与 “each local subagent activation recalls…” |
| 任务经验是候选/历史证据，可按任务谱系/项目检索并明确标注，不进入 active 承诺 | 独立 `task_experiences` 表 + label/recordType/layer/notice；`searchTaskExperiences` / `ForCaller` / `listTaskExperiences`；工具 `memory_search.taskExperiences`、`memory_get.taskExperience`；测试 “task lineage shares…” 与 “memory tools expose task experiences…” |
| 本地子代理新 activation 首步按自身当前任务输入召回，不重复 fork 父历史；child-scoped 注册清理 | `runPreStep` subagent 分支仅取当前 `agent-message`/最后 user 消息；合并任务经验段；child agent.ctx 注册 + disposer map 清理（end/session disposed/unload）；测试 “each local subagent activation recalls…”（含 fork isSeeded 与 sibling 经验 card）与 “local child-scoped pre-step registrations…” |
| 任务经验需按规则或用户确认才能升格 | `promoteTaskExperience` 门控（userConfirmed/verified rule），默认不写承诺，负例拒绝，幂等；测试 “task experience promotion is gated…” |

## 9. 验证命令与结果

在合并最新集成分支 tip `81c27da`（含 #4/#6/#7/#8）后：

- `pnpm --filter dsh-copilot-memory test` → **56 tests / 56 pass**（原有 47 + 新增 9 个 subagent-experience 场景；boot schema 断言更新为 4）。
- `pnpm --filter dsh-copilot-memory typecheck` → pass。
- `pnpm typecheck`（根）→ 见最终验证记录；`pnpm build`（根）→ 见最终验证记录。
- 未访问真实网络、真实模型或宿主安装；全部通过公共 `apply(ctx)` / `ctx.copilotMemory` / 注册工具与临时 SQLite、假 SessionQuery/child ctx 夹具驱动。

## 10. 设计决定与已知风险

1. **确定性发现是保守启发式**：`validatedFindings` 仅来自成功的持久工具/文件观察（非错误、非中间、非记忆工具），可能漏掉纯文本推理结论，也可能把低价值命令输出当作发现；后续 #10 评测与谓词策略可替换。`lessons` 目前由失败工具模式生成 “Lesson candidate”，不是模型生成的通用教训。
2. **转录读取依赖宿主顺序/回退**：首选 `ctx.sessionQuery.readSession`；若宿主未提供 sessionQuery 且 child Session 已 dispose/读取失败，则回退到有界缓冲快照（每 session 800 事件）或 `session/disposed` 前 stash 的快照，极长 activation 若无冷读能力可能缺事件，但不会崩溃或阻塞。`startBoundarySeq` 依赖宿主在 initial task prompt 前发出 `subagent/start`（host-seams 与 0.3.0-rc.4 源码确认）；测试按该顺序模拟。
3. **父任务缺失时不再伪造 taskId（复核修复）**：若宿主在无活跃直接 turn 时发出 local `subagent/start`，运行时任务谱系为 `undefined`；本实现仍记录配对/清理与 child-scoped recall 状态，但不写任务经验，绝不合成 `<parentSessionId>:turn:0` 或把独立 activation 合并成同一任务。新增回归测试覆盖该路径。
4. **晋升规则校验是可信服务层门控**：`promoteTaskExperience` 接受 `rule: { id, verified: true }` 作为已验证规则信号，尚未接入 #4/#5 的谓词策略引擎自动判定；任何能调用 `MemoryService` 的可信代码仍可伪造 `verified`，模型工具不暴露此方法。完整规则评估与审批 UI 留给 #4/#5/#13。
5. **任务经验审阅 UI 未在本工单实现**：服务层提供列表/检索/晋升门控与 `getStatus()` 计数；Settings 页面的任务经验审阅与技能起草在 #13/@后续接入，#12 不改变现有承诺审阅 UI。
6. **`memory_search` 的新增 `taskExperiences` 是与 commitment `cards` 并列的独立字段**，不混入承诺类型/状态；有 `kind` 过滤时不会返回任务经验。自动召回只取当前 taskId 谱系经验（不自动取项目内其他任务的旧经验），显式 `scope: 'project'` 搜索或 `memory_search` 默认可见范围才按项目复用。
7. **负例只作最小候选**：不携带部分 success 内容，不可升格；若要提炼失败教训为 active 规则，应由后续 #4/#5 规则或 #13 技能审核路径处理。
8. **child-scoped 注册清理依赖可释放信号**：正常由配对 `subagent/end`、`session/disposed` 或插件卸载清理；若宿主既不发 end 也不 disposed 且不卸载（不预期），最坏持有到卸载；pending run 仅用于配对，未配对 end 不写账本。
