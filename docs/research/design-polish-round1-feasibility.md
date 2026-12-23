# 设计打磨第 1 轮：实现可行性审计（Agent 过程评价 / 自递归记忆）

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 角色：实现可行性审计（polish-r1-feasible）
- 日期：2026-12-22
- 范围：只读调研，不写实现代码；不修改设计文档。本文是审计报告，仅给出可落地的修订文本/公式/记录建议与证据。
- 审计对象：docs/design/agent-process-evaluation-design.md（下称「评价设计」）、memory-complete-capability-design.md（「能力设计」）、memory-self-recursive-improvement.md（「V2」）、memory-world-value-model-target.md（「目标设计」）、ADR-0011/0012/0013。
- 代码依据：`packages/memory/src/`（schema v9；下文 `src/xxx.ts:行` 均指 `packages/memory/src/xxx.ts`）、`packages/memory/eval/`、`src/index.ts`。宿主 DSH 本体不在本仓库中，只能按插件实际调用的 Host 合同与离线夹具判断。

## 0. 结论摘要（按严重度）

设计的方向与评价口径（exposure/use/effect、无自证、零提问）是对的，但**当前文档把大量「尚不存在」的机制写成了「沿用/承接/已有」**，并在三处依赖插件拿不到的能力（逐 step 边界、主动验证执行、反事实重放）。若照文档直接进入实现，R1 就会撞上数据契约空缺，R2–R4 无法验收。

| # | 严重度 | 发现 | 证据 | 必须的设计修订 |
|---|---|---|---|---|
| F1 | 严重 | V2/评价设计反复说「承接旧 P2–P5 / 上一版有验证、预测、状态投影」；实际仓库中 `verification_runs`、`world_rules`、`world_predictions`、`task_outcomes`、`recall_events`、`memory_use`、`memory_credit`、`memory_meta`、`calibration_state`、`reflection_episodes` **一个都没有**（schema v9 的 9 次迁移里均无，src 中 grep 为 0） | `ledger.ts:9,38-409`；grep `world_predictions|task_outcomes|recall_events|memory_credit` → 0 | 把 V2 §10 R1–R7 与评价设计 §3 的每张表标为「新建」；删除「承接/沿用旧 P2–P5」表述；给新表数、索引、迁移版本与依赖顺序，不以「已有验证/预测」估算工作量 |
| F2 | 严重 | 评价设计 §1.3 把步骤定义为「同一 `turn + step` 的事件组」，但 DSH 事件合同里没有 step 开始/结束事件；`step` 只出现在部分事件的 `data` 上（夹具），且 session 日志允许 `surfaceOp=replace` 改写历史。插件现有抽取只在 `turn/end` 且 `reason.kind==='completed'`、非子代理时调度 | `capture.ts:83-116,73-80,169-192`；`lifecycle.ts:121-129`；`capture-scheduler.ts:306-308`；`eval/scenarios/common.mjs:66-104` | step 改为**由有序事件推导**并带 `firstSeq..lastSeq + sourceHash`；状态 `closed/open/unknown`；被 replace/中断/缺 assistant 边界的 step 输出 `unknown` 不入分母；只在 turn 收尾后的后台批处理里评估；见 §2.1 替换文本 |
| F3 | 严重 | 设计要求「没有目标判据就输出 unknown」，同时又说 `turn/start` 建立 GoalSpec。但插件没有任何目标服务/GoalSpec 来源；`agent/pre-step` payload 仅有 `agent, messages, turn, step, signal`。可用硬判据只有工具结果里的测试/构建输出，而现有抽取器**显式丢弃失败工具结果**（`error != null` 或 `isError` 即跳过），中间工具结果也丢 | `recall.ts:18-24`；`capture.ts:126-137,196-204`；`task-experience.ts:120` | 明确 GoalSpec 只能从 `user/message`/agent-message 推断并恒标 `inferred:true`（有宿主 goal API 前不标 active 硬判据）；评价采集必须**独立于候选抽取器**，读原始 turn 事件（含失败/中间 tool/result），不能复用 `collectTurnCapture().toolObservations` |
| F4 | 严重 | ADR-0011 #4 的「插件主动运行验证命令，并继承宿主权限/沙箱」在插件 API 上无法成立：插件只注入 `tools/skills/credentials/llm`，`workingDirectory/sessionQuery/agents` 为可选取值；src 无 `child_process/spawn/execFile`；也没有命令执行或沙箱服务。自行 spawn 会脱离宿主权限边界，经宿主 agent 执行又无法在后台 job 内拿到退出码与工作区指纹 | `index.ts:286-343,238,248`；`caller.ts:95-107`；src grep `child_process|spawn(` → 无 | 新增 Host 合同 `VerificationService.run({commandId, cwd, timeoutMs, outputCap, signal}) -> {exitCode, startedAt, endedAt, output, workspaceFingerprint, commit}`；插件只提交受控命令 ID（test/build/lint/typecheck），不拼 shell；无此服务时验证路径=未启用，评价全部 `unknown`，不得降级为自行执行。指纹需要 Host 提供（git 只用于读 `.git` 指针） |
| F5 | 严重 | 成本/token 全链缺失：`BackgroundLlmRuntime` 虽从流事件读 `usage`，但只进内存 monitor 计数，不落账本；session 事件是否带 usage 插件不解析；真实 DSH 评测只记 `durationMs`，无 token；solver 侧 token 无来源。评价设计的 `U`、`costNorm`、`evaluated cost`、`memory-side token` 都算不出来 | `background-llm.ts:252-278`；`external-inference.ts:141-178`；`eval/lib/real-dsh.mjs:6,63-71`；`contracts.ts:1146-1169` | 新增持久化 `inference_costs`（每次后台 LLM/embedding/rerank/决策模型调用：purpose、model、inputTokens、outputTokens、latencyMs、outcome、traceId；不存内容）；solver token 由宿主在 `assistant/message` usage 或会话统计中提供，无则 `cost:unknown`（不得记 0）；`U(τ)` 的成本项必须允许缺省区间。见 §2.5 |
| F6 | 严重 | 现有 outcome 语义会直接污染信用：`task_experiences.outcome='success'` 只等于子代理 `stopReason==='completed'`（不是任务验证成功）；主代理**失败/取消的 turn 根本不触发任何捕获**；没有 verification 结果可查 | `task-experience.ts:167,181-193,229-237`；`lifecycle.ts:124-129`；`capture-scheduler.ts:306-308`；`subagent-coordinator.ts:409-414` | 把 `completed` 映射为 `completed_unverified`；`verified_success` 仅在存在可复核验证（硬判据或 HostVerificationService）时成立；为所有 `turn/end`（含 failed/cancelled/aborted）与 `subagent/end` 建 outcome 记账（失败也反思，V2 自己也要求）；只有 local 子代理，远端 `local:false` 必须记 `outcome:unknown/coverage gap` |
| F7 | 严重 | 零提问与现有实现多处直接冲突：同优先级冲突写 `clarification_requested` 与 `question` 并渲染给用户；`memory_remember` 工具说明与返回值明确叫用户去 Settings 审核确认；确认迁移 `applyConfirm` 只接受 candidate/disputed 且硬编码 actor='user'/userConfirmed=true，没有 provisional→active 的系统路径 | `commitment-records.ts:640-694`；`tools.ts:669-670,763,819,893-894`；`memory-governance.ts:503-513,615-618` | 零提问是状态机改动，不是 UI 开关：新增 `provisional`；`clarification_requested/question` 改内部审计字段且不输出；重写 3 个工具描述与全部渲染文案；新增 `systemEvidenceConfirm` 路径（actor='system'、写 decisionCode/policyVersion）；同步删改现有测试对 `clarification`/「Ask the user to review」的断言 |
| F8 | 严重 | 在线反事实/配对重放不可实现：插件只有只读 `sessionQuery.readSession`、`session.readEvents`；没有 fork/resume/rewind/启动 solver 的 API，也不能指定 seed；真实 DSH 评测是外部进程（独立 harness）。另外内存会话缓冲只有 800 事件/64 会话，不能假设日志永远可从插件侧回放 | `caller.ts:8-27`；`subagent-coordinator.ts:192-216`；`session-store.ts:11-13`；`eval/real-dsh.mjs` | 评价设计 §2.3 Layer 1「同 checkpoint 重放」只能由离线 eval runner 产出 `counterfactual_runs`，并明确**不进入在线晋升的自动证据**；在线归因最高到 observational/独立验证（Layer 3/0）；不写「随机留出默认在线做」；见 §2.3 替换文本 |
| F9 | 严重 | 决策模型层零基础且宿主 LLM 能力受限：SiliconFlow 凭据只接在 embedding/rerank；`BackgroundLlmRuntime` 仅支持 `role:'user'` 文本消息、纯文本流输出，无 tool/JSON schema/structured output；配置无 reflection/decision-model 项 | `external-request.ts:14`；`background-llm.ts:14-25,175-185`；`contracts.ts:1403-1476,1517-1554` | 新增独立 `MemoryDecisionModel` 适配器（凭据 `SILICONFLOW_API_KEY`、externalInference/offScopes 门控、超时、并发、inputHash 缓存、usage 落账）；对 SystemOne Alpha 做可禁用/可替换；ReflectionReport 用文本 JSON + 严格 schema 校验 + 失败回退，不假设结构化输出；见 §2.4 |
| F10 | 严重 | 新记录未进入导出/删除/保留：导出 format v1 只有 commitments/evidence/revisions/relations/taskExperiences/memorySkills；`purgeCommitment` 只按 commitment/evidence 清表；retention 只清 candidate/evidence/artifacts | `contracts.ts:1182-1183,1309-1323`；`portability.ts:124-140`；`deletion.ts:64-154`；`memory-retention-service.ts:38-104` | 每张新表加 `scope_type/scope_id` + 被引用 id 索引；删除按 `memoryId` 级联清 recall_attributions/memory_credit/校准样本/pages/observations；按 taskId 清 progress/step 时先确认无其它未完成依赖；导出升 `formatVersion:2` 并在 contracts 写明**评价派生表是否导出**（建议仅导出原始归因与信用，校准/元记忆可重建不导出）；PII：进度/步骤摘要含任务与工具输出，必须带 sensitivity 与 retention，学习日志默认只展示有界摘要 |
| F11 | 高 | 调度能力被高估：现有只有 `setImmediate` 即启任务 + `capture_jobs` 恢复（无并发上限/令牌桶/退避字段），唯一周期任务是 retention（60s 后、每 6h）。配置无反思/评价/judge/决策模型预算与开关 | `capture-scheduler.ts:105-136,287-304`；`index.ts:212-229`；`ledger.ts:319-333`；`contracts.ts:1403-1476` | 新增 job 表字段（kind、idempotencyKey、attempts、nextAttemptAt、budgetTokens/used、status、leaseUntil）与单例调度器（并发≤N、每任务/每小时 token 上限、指数退避、pause 开关）；明确「空闲」仅能由插件自己的定时器/宿主事件近似，不存在宿主 idle 事件 |
| F12 | 高 | 召回/使用埋点的接入点有限：自动召回仅 `step===1`、仅 `status==='active'` 且 `actionable`；不返回 recallId，注入消息 id 随机；`memory_search/get` 输出 schema `additionalProperties:false`；工具调用 `arguments` 在 `tool/call.data` 可读（夹具证明）但现有代码未解析；远端/非本地子代理不召回不建经验 | `recall.ts:218,323-331`；`tools.ts:68-93,391-405,536-627`；`capture.ts:143-151`；`eval/scenarios/common.mjs:73,85`；`subagent-coordinator.ts:310,414`；`caller.ts:150-162` | 在 pre-step 注入时生成本地 `recallEventId` 并写入 `recall_events`（记录实际渲染进卡片的 id/rank/chars/budget，而非候选集）；给 `memory_card` 与 `memory_search` 输出加 `recallEventId`（schema 与版本同步）；抽 `provisional` 入召回过滤并标注；每 N 轮/compaction 后注入需扩 pre-step 分支（现有只处理 step 1）；使用检测只对「本 turn 已注入集合」记 `read_expanded`；cited/applied 仅作弱证据 |
| F13 | 高 | 评测门不可用：现有 real-DSH harness 只有 `baseline/memory` 两臂，按 `hiddenTestPassed` 与 `durationMs` 汇总，构造时用 `confirm` 人工确认种子记忆；没有 frozen/self-recursive/matched_irrelevant 臂、没有周期、没有 token/成本、没有修正/人工触点统计 | `eval/lib/real-dsh.mjs:6,51-120`；`eval/real-dsh.mjs:102-114` | 先重做 R0 harness：四臂（off/frozen/self/matched_irrelevant，至少三臂+浪费对照）、按 task/repo 聚类 bootstrap、任务周期快照、solver+memory 双侧 token、人工触点计数（仅真实交互，不含内部确认）；否则 §8 的 DoD 与「学习曲线为正」无法测量 |

> 注：F1–F12 都改变工作量和验收口径，不需要再问用户；属于设计文档必须更正的事实性前提。

## 1. 设计记录 → 仓库实际数据映射

| 设计需要的输入/记录 | 仓库实际可得 | 位置 | 缺口/修正 |
|---|---|---|---|
| 目标规范 GoalSpec（statement/criteria/constraints） | 直接用户消息文本；pre-step 的 `messages`、`turn`、`step` 与子代理的 agent-message | `recall.ts:18-24,161-176`；`capture.ts:153-167` | 无目标服务。只能由请求文本推断，`inferred:true`、`criteria` 仅软判据；禁止伪称用户原话 |
| 状态 S_t 与逐 step ΔP | 只有完整 turn 事件流（`turn/start..turn/end`）；中间有 `assistant/message`、`tool/call`、`tool/result`；工具失败的 `error`/`isError` 在 capture 被丢弃；step 只在 `data.step` 出现（夹具），无 step 边界事件 | `capture.ts:83-116,140-230`；`eval/scenarios/common.mjs:66-104` | 采集 channel 必须读原始事件（不走候选抽取过滤）；step 由事件顺序推导、缺边界记 unknown；不能假设存在 `step/start|end` |
| 验证结果 verification_runs | 无 | grep 0；`ledger.ts` 9 次迁移无表 | 新表 + 新 Host 合同（F4）；无验证=unknown，不是 failed |
| 轨迹终局/效用 U(τ) | 仅子代理 `stopReason`（completed 被当作 success）与 `lastAssistantMessage`；主代理 turn 仅 `completed` 被处理 | `task-experience.ts:167-193`；`lifecycle.ts:124-129` | `task_outcomes` 新建；completed→`completed_unverified`；失败/取消也要记账；无 verification 不得写 `verified_success` |
| 策略预测/价值/校准 | 无（`policy.ts` 的 `task.prediction` 只是谓词占位，无预测记录/结算器） | `policy.ts:110-122`；grep `world_predictions` 0 | world_predictions/experiments/calibration_state 全新；校准需先有预注册+自动结算，当前无结算器 |
| 召回曝光 recall_events | 无；pre-step 本地检索只取 active 卡与任务经验，结果不落盘 | `recall.ts:271-331` | 新建；每次注入记录实际渲染 id/顺序/字符数/budget/recallEventId；`queryHash` 只存哈希 |
| 使用 memory_use | 无；`tool/call.data.name/arguments` 在会话事件中可得，但只有 tests/fixtures 读取 arguments | `eval/scenarios/common.mjs:73,85`；`capture.ts:143-151` | 新建；解析 memory_get 参数 id 可行；必须与「本 turn 已注入」集合相交才记 read_expanded；cited/applied 仅弱证据 |
| 结果信用 memory_credit | 无；`memory_feedback` 也不存在 | grep 0 | 新建；系统写入；按 outcomeRef+independenceKey 幂等；只有结果信用改价值 |
| 反思 reflection_episodes | 无；现有 `consolidation_artifacts` 只是 compaction 摘要派生视图，不是反思 | `capture-scheduler.ts:336-392`；`ledger.ts:339-351` | 新建反思引擎+表；反思输出只提案，不能作为证据 |
| 校准 calibration_state / 元记忆 memory_meta | 无；检索里 calibration 只是 sourceTrust×freshness 启发式命名 | `fusion.ts:24-96` | 派生可重建；按 scope/生成器/模型/版本分桶；样本不足不展示/不驱动晋升 |
| observations / pages / entities | 无（仅 `memory_relations` 手工图与 graph-edges） | `ledger.ts:308-318`；`graph-index.ts:35-45` | 全新表；能力设计 §4 中把它们写成目标可以，但不能称为现有支撑 |
| 计数器/指标 | `ExternalInferenceMonitor` 内存计数（requests/tokens/latency，按 embedding/rerank/llm），`getStatus()`；无 Prometheus/webhook/CLI | `external-inference.ts:113-266`；`contracts.ts:1002-1063` | 指标有内存版；落盘成本、webhook 生命周期、修复 CLI 均需新建 |
| 学习曲线评测数据 | 离线夹具 + real-DSH 两臂（baseline/memory），只聚 `hiddenTestPassed` 与 `durationMs`，样本被显式标注不外推 | `eval/lib/real-dsh.mjs:6,47-120` | 需要三/四臂、周期、token、修正率；现有 `Wilson` 区间与「descriptive only / not-established」结论应保留 |

补充事实：
- 插件注册工具仅 3 个：`memory_search`、`memory_get`、`memory_remember`（`tools.ts:391,521,761,904`）。`memory_correct/retract/forget`、`memory_reflect` 在代码中不存在；后者在能力设计 §4.1 被列为 P0「新增」。
- `memory_remember` 仍以「提交给用户审核」为语义（`tools.ts:763,819,893-894`），与零提问政策正面冲突。
- 子代理：只有 `local:true` 的本地子代理产生 task experience，远端/非本地不产生；嵌套谱系依赖 `subagent/start` 配对，孤儿 end 直接 return、不伪造 taskId（`subagent-coordinator.ts:302-318,397-414`）。评价覆盖范围必须有同样声明。
- 任务标识由宿主解析为 `${sessionId}:turn:${turn}`（`caller.ts:199-201,254`），子代理继承父任务 taskId；评价记录 key 必须沿用此 taskId，不能由模型传。
- 事件缓冲：会话事件只存在内存环形缓冲（800 条/64 会话，`session-store.ts:11-13`）；后台任务与评价依赖 `session.readEvents` / `sessionQuery.readSession`，它们在宿主不可用时会退化为本地短快照（`capture-scheduler.ts:168-194`；`subagent-coordinator.ts:192-225`）。评价记录必须自持其证据摘要与 hash，不能把「可重放」当作前提。

## 2. 必须做的修订（可直接替换文档的文本/公式/记录）

### 2.1 步骤边界（替换评价设计 §1.3 首段）

现文：
> 对步骤 `t`（DSH 中同一 `turn + step` 的事件组：assistant/message、tool/call、tool/result 等）

替换为：
> 在 DSH 会话事件合同尚无 step 开始/结束事件前，步骤 `t` 是**从一次 turn 的已持久事件中推导**的评估单元：key 为 `(sessionId, taskId, turn, stepOrdinal, sourceHash)`，其中 `stepOrdinal` 优先取事件的 `data.step`，缺失时按 `assistant/message`（带 tool-call 的中间回复）与紧随的 `tool/call`/`tool/result` 聚合为顺序组。每个单元记录 `firstSeq..lastSeq`、`closedAtSeq`、`closure: tool_result | assistant_final | turn_end | interrupted | unknown`。仅 `closure` 为前三者且被后续持久事件封闭的单元进入评估；会话事件被 `surfaceOp=replace` 改写、turn 非 completed、或仅有孤立 step 字段的单元一律 `closure: unknown` 且不进入分母。**不得**依赖不存在的 `step/start`、`step/end` 事件。

同时把 §3 `step_assessments` 的幂等键改为：

```text
assessmentKey = sha256(taskId | goalSpecId | turn | fromSeq | toSeq | sourceHash | assessorVersion | rubricVersion)
step_assessments: add firstSeq, lastSeq, closure, sourceHash, evidenceCoverage (observed/expected), derivesFromAssessmentId (重评时)
```

`progress_states` 增加 `observedAtSeq`, `coverage`；无硬判据时 `progress=null, interval=[low,high]`，不得填 0。

### 2.2 采集 channel 与失败结果

现设计隐含复用 `collectTurnCapture`。它不能用于评价：`capture.ts:196-204` 跳过所有 `data.error`/`message.isError` 的 tool/result，`capture.ts:126-137` 跳过 intermediate，`capture.ts:169-192` 只取最后一个 assistant 文本。建议在评价设计 §1.2/§4 增加一句：

> 评价输入由独立读取器从原始 `SessionEventLike[]` 构建（包含失败、超时、中间工具结果与所有 assistant 文本块），不得复用候选抽取器的 `collectTurnCapture` 过滤逻辑；评价读取器只做长度/secret/scope 脱敏，不按「是否像记忆」过滤。

### 2.3 反事实重放（替换评价设计 §2.3 Layer 1 / §3 counterfactual_runs 说明）

替换为：
> **在线路径不执行反事实重放。** 插件可用的宿主能力只有只读会话读取（`session.readEvents`/`sessionQuery.readSession`）与工具调用事件观察，没有 fork、resume、rewind、固定 seed 或启动新 solver 的 API；会话缓冲是有界的且历史事件可能被 replace。因此 `counterfactual_runs` 只允许由**离线评测 harness**（独立 DSH 进程或确定性夹具）写入，字段包含 harnessVersion、policyConfigHash、seed、replicates、CI；其结论只用于 R0/R7 校准与模型/阈值选择，**不得作为在线自动晋升或自动降级的唯一证据**。在线归因的最高层级为 Layer 0（后续工具结果直接验证）与 Layer 3（observational，置信封顶），引用缺失一律 `unknown`。

并同步修改 §4 调度表「空闲/维护窗口 → counterfactual 重放」为「离线 harness；在线维护窗口仅做校准聚合与过期清理」。

### 2.4 决策模型与结构化输出

在评价设计 §2.5 与能力设计 §4.1「决策模型层」补充：

```text
MemoryDecisionModel.judge(request: {kind:'noul'|'choice'|'score', model:'Kev-4b'|'SemIf', state, questions, budgetMs, scopeKeys, inputHash})
  -> {answers, usage:{inputTokens,outputTokens,totalTokens}, model, latencyMs, requestId}
```

- 凭据复用 `SILICONFLOW_API_KEY`；默认受 `externalInference` 与 `externalInferenceOffScopes` 约束；每次调用写 `inference_costs`（含 skipped/failed/timeout 的 outcome，不含内容）。
- `inputHash` 缓存键包含 stateHash+questions+model+promptVersion；仅缓存成功结果；Alpha API 不可用时禁用该层并回退确定性规则。
- 宿主 LLM（`ctx.llm.stream`）当前只收 `role:'user'` 的 text 块，返回文本流（`background-llm.ts:14-25,175-185`）；ReflectionReport/裁决必须用「提示要求仅输出 JSON → 解析 → 严格 schema 校验 → 失败降级」，不能用不存在的 structured-output 参数；`maxTokens` 不能超过 `extractionMaxTokens`（默认 800，`background-llm.ts:196-198`），所以反思/裁决必须有独立可配置上限，否则长报告会被截断。

### 2.5 成本与效用记录

新增表/记录：

```text
inference_costs(id, purpose: 'extraction'|'consolidation'|'skill_draft'|'reflection'|'step_judge'|'attribution_judge'|'decision', model, routeProvider, inputTokens nullable, outputTokens nullable, totalTokens nullable, latencyMs, outcome, errorCode, taskId, turn, recallEventId?, createdAt)
```

- 现有 `BackgroundLlmRuntime.complete` 已拿到 `usage.totalTokens` 与 `latencyMs`（`background-llm.ts:250-278`），落账只需把它从只进内存 monitor 改为同时写入 `inference_costs`（增加可选 hook/回调即可）。
- solver 侧 token：需要宿主事件提供 usage（当前插件未读取 `assistant/message` 的 usage；不能假设存在）；缺失时 `cost=solverTokens:unknown`，在 `RunOutcome` 中记 `tokensMissing:true`，不算作 0。
- `U(τ)` 的成本项用区间/缺省：`U = P_T − λ_c·costNorm − λ_h·harm`，`costNorm` 仅当 solver+memory 两侧 token 均可得时计算；否则只报 `progress` 与 `cost:unknown`，不得假装成本为 0。

成本量级（用于排期，不是报价）：每条完成 turn 已有一次抽取（`capture-scheduler.ts:196-278`），加一条反思（每任务 1 次）与 n 步 judge（每步 1 次，仅无硬判据时）。20 步任务约 +21 次后台调用，按现有 15s/800 token 上限估计远高于当前每 turn 1 次抽取。建议在评价设计 §4 加入硬预算：

> 每任务评价+反思后台 token 预算默认 ≤ 该任务 solver 侧输出 token 的 20%（solver token 未知时用步数上限：≤ 5 次 LLM judge/任务，其余仅规则/硬判据）；超预算时降级为确定性规则并记 `budgetExhausted:true`；决策模型调用单独上限（如每任务 ≤ 64 次）。阈值在 R0 冻结。

### 2.6 记录与不变量增补（可直接贴入评价设计 §3）

- 所有新表：`id`、`scope_type/scope_id`、`task_id`、`created_at`；含原文或摘录的列（`statement`, `criteriaJson`, `summary`, `evidenceRefs[].excerpt`）标 `sensitivity` 并受 retention 约束；`queryHash`、`inputHash` 只存哈希，不存原 query。
- `recall_events` 增加 `recallEventId, sessionId, taskId, turn, step, mode(auto/tool), queryHash, scopeKey, policyVersion, renderedChars, budgetChars, exposure[]`（exposure 只记实际渲染的 id/type/rank/chars；无卡片则不写事件或写 `injected:[]` 并注明 reason）。
- `step_assessments` 增 `sourceHash, closure, assessorVersion, evidenceCoverage`；`evidenceRefs` 必须能解析到 `(sessionId, seq)` 或 `verificationRunId`，缺失不得评估。
- `counterfactual_runs` 增 `harnessVersion, artifactRef`（离线产物）；`evaluation_runs` 增 `inputHash, promptVersion, model, usage{...}, outcome, errorCode`。
- 幂等：`recall_events` 键 `(sessionId, taskId, turn, step, mode, queryHash, policyVersion)`；`memory_credit` 键 `(outcomeRef, memoryId, independenceKey)`；`reflection_episodes` 键 `(triggerNamespace, triggerSeq, generatorVersion, inputHash)`；`progress_states` 键 `(taskId, atSeq, assessorVersion)`。
- 删除：`forget(memoryId)` 必须同时清 `recall_attributions`、`memory_credit`、`calibration_state` 中该记忆样本贡献、含该记忆的 `pages/observations`（并置 stale）；`forgetTask/forgetSession` 清 `progress_states/step_assessments/trajectory_assessments/reflection_episodes/counterfactual_runs` 并清对应 evidence 摘要；保留删除审计只含数字。
- 导出：`MEMORY_EXPORT_FORMAT_VERSION` 升 2；是否导出评价表需在 contracts 明确（建议：导出 `recall_events/attributions/task_outcomes/credit/reflection_episodes` 的脱敏元数据；`calibration_state/memory_meta/pages` 为派生不导出；import 时重建派生）。

### 2.7 零提问与自动晋升的状态机改造点（给实现阶段的清单）

1. `contracts.ts:36-45` 状态枚举增加 `provisional`（建议加入 `MEMORY_STATUSES` 并在自动召回过 filter、卡片渲染、冲突检测、统计中处理）。
2. `commitment-records.ts:640-694`：去掉「same-priority → clarification_requested」的用户路径，改为确定性降级：同优先级冲突 → 新记录 `provisional` 或双方 `disputed`，写 `adjudication(decision:'coexisting_provisional')`，不生成 `question`；只有未来接入的验证/新证据才改变。
3. `tools.ts`：`memory_remember` 描述改为「提交候选/可复用记忆片段；系统自动评估，不需要用户确认」；删除 `clarification:` 渲染与「Ask the user to review it in Settings」文案；渲染显示 `provisional（暂定生效，依据…）`。
4. `memory-governance.ts:503-653`：新增系统迁移 `applyEvidencePromotion`（candidate→provisional→active；disputed→provisional），`applyConfirm` 的 `actor:'user', userConfirmed=true` 只留给真实用户确认；自动路径写 `actor:'system'`、`decisionCode`、`policyVersion`、evidence/验证引用。
5. `policy.ts`：`PredicatePolicy.autoActivation` 目前只有 `explicit-low-risk-user-direct|never`（`contracts.ts:70`）。需新增 `evidence-tier`（或策略版本 v3），否则 project/task 软知识没有非人路径（V2 §5.3 的要求与现有枚举矛盾）。
6. 现有测试/夹具断言了 `clarification`、确认前为 candidate、promotion requires user_confirmation（如 `eval/scenarios/task-experience.mjs:97-98`），R0 必须一并更新，不能只在文档里宣布政策改变。

### 2.8 调度器最小合同（替换 V2 §4.4 / 评价设计 §4 调度原则中「沿用现有 schedule」）

现有 `capture_jobs` 仅支持 jobKey/kind/session/turn/endSeq/attempts/status/payload（`ledger.ts:319-333`），调度为 `setImmediate` 即启、无并发限制与退避（`capture-scheduler.ts:105-136`）。新后台任务需至少：

```text
eval_jobs(job_key PK, kind, task_id, session_id, turn, priority, input_hash, payload_json, status, attempts, max_attempts, next_attempt_at, lease_until, budget_tokens, used_tokens, error_code, created_at, updated_at)
```

- 每 kind 独立并发上限（默认 1–2）、指数退避、lease 过期回收（否则进程崩溃会卡死）；
- 预算不足 → 不调用 LLM，直接写 `evaluation_runs.status='budget-skipped'`，不把缺失当负分；
- 触发源在本仓库实际可用：`session/event`、`agent/pre-step`、`subagent/start`、`subagent/end`、`session/disposed`、`loader/volatile-update`、`credentials/reference-updated`（`lifecycle.ts:153-163`；`index.ts:262-265`）以及插件自有 `setInterval`。**没有**宿主 idle 事件；「空闲窗口」只能由「距最近事件 ≥ N 分钟」的定时器近似，设计应写明。

### 2.9 评测 harness 修订（V2 R0 / 评价设计 §8）

现有「两臂 + hiddenTestPassed + durationMs」不足。R0 必须至少：

- 臂：`memory_off`、`memory_frozen`（冻结自递归/反思/信用更新，只做召回）、`memory_self`（全闭环）、`matched_irrelevant`（对照污染与预算）；同一 task/commit/model/seed/budget。
- 维度：周期（第 1…N 轮同一任务族）、task/repo 聚类 bootstrap、solver tokens（in/out）、memory tokens（build/read，来自 `inference_costs`）、墙钟延迟、人工触发/纠正次数、重复错误、Brier/ECE、隐藏测试通过、回滚率。
- 无 usage 时不得报 token 收益；失败/超时/未评分样本单独列覆盖率（不静默丢弃）。

## 3. 验收测试补充（实现前先写成夹具）

| 测试 | 必须断言 | 针对发现 |
|---|---|---|
| 失败工具结果进入评价 | 含 `error`/`isError` 的 tool/result 仍被评价读取器看到；候选抽取仍按旧规则跳过 | F3/§2.2 |
| 步骤闭合与 replace | 标准 turn 推导出 n 个 closed step；active/unknown 被标 unknown 且不入分母；被 `surfaceOp=replace` 改写的 step 标 unknown/重评新版本 | F2 |
| 目标推断标注 | 无宿主 goal 时 GoalSpec.inferred=true 且有 user/message seq 引用；无 criteria → verdict unknown，不是 stalled | F3 |
| 无验证器 | HostVerificationService 不存在时所有 `verified_success` 不可产生；`completed` 只能写 `completed_unverified`；不调用任何子进程 | F4,F6 |
| 无 usage | 后台流无 usage 时 `inference_costs.totalTokens=null` 且不写入 0；U 成本标 unknown | F5 |
| 删除级联 | 删除记忆后 recall_attributions/memory_credit/pages/observations 中该 id 零残留；按 task 删除后评价行零残留；导出 v2 round-trip 一致 | F10 |
| 零提问输出静态检查 | 所有工具输出、状态文案、冲突渲染不含「Ask the user to review/请确认/待审批/clarification」；仅允许的「这是真的吗？」有触发条件与每任务 ≤1 次计数 | F7 |
| 召回埋点 | 自动召回写 recall_events 且 exposure 与实际卡片一致（含被预算截掉的项不写）；同 turn 重复 pre-step 不重复写；provisional 可进卡并带标签 | F12 |
| 使用检测 | 只对本次 turn 注入过的 id 记 read_expanded；读未注入 id 记 unknown，不得加信用；同 call 重复事件幂等 | F12 |
| 决策模型降级 | 超时/限流/凭据缺失/offScope → 记失败且回退规则；不外发完整账本/原文；inputHash 命中不重复计费 | F9 |
| 调度预算 | 连续 N 次 LLM 超时后触发退避/熔断；预算耗尽只写 skipped；进程重启后 lease 回收继续 | F11 |
| 评测聚合 | 三/四臂、周期快照、无 token 时不出成本结论；任务簇 bootstrap 的 n=1 不出显著性 | F13 |

## 4. 次要发现（不阻塞，但应在实现前写清）

- `recall.ts:327` 随机 `message.id`；建议在注入时同时产生 `recallEventId` 并在卡片开头附可回执标记（如 `notice` 属性或首行 id），否则后续 `cited` 锚定需依赖脆弱文本匹配。
- 自动召回走 `deep:false`（`recall.ts:283-285`），不加 rerank；但 `memory_search` 默认 `deep=true`（`tools.ts:405,467`），两条路径的成本/token 归因需分开记，不能把工具检索的 rerank 成本混入自动召回。
- `memory_get` 现有渲染会输出 `clarification: adjudication.question`（`tools.ts:669-670`）；即便只隐藏文案，旧数据里的 question 字段仍会被导出与展示，需要迁移或渲染过滤。
- `task-experience.ts` 的 `validatedFindings` 只是从 tool 输出摘文本，并非已验证事实；设计里的 `evidenceLevel`/`validated` 命名应避免让人误以为已经过验证。
- `research/decision-models-systemone.md` 已自述 SystemOne 为 Alpha 且 `choice/score` 返回结构「以官方文档为准」；适配器需要「未知响应形状 → 拒绝/回退」的严格解析，不应假定 `noul` 之外的字段。
- `target-design D7` 与 V2/ADR-0012 的通过标准不一致（唯一命令一次成功即可 active vs 单次最多 provisional）；评价设计需以 ADR-0012/0013 的「单次/单命令→provisional，多独立验证/复用→active」为准并在 D7 标注被修订。
- 导出/导入目前 `memorySkills` 等字段为 v1 严格 schema（`contracts.ts:1309-1323`；`portability.ts:414-600`）；新增评价表若进入导出需同步更新 schema 校验与版本拒绝逻辑，避免旧导入器静默丢字段。

## 5. 给 R 计划的修订建议（最小依赖顺序）

1. **R0（先做，避免空转）**：重做四臂 harness；把 `completed→completed_unverified` 改名并补失败 turn/subagent 的 outcome 记账；冻结 token 缺失时的指标规则与预算上限。
2. **R1 基础设施**：schema v10 迁移（新表 + scope 索引 + deletion/export/retention 全覆盖）；新增 `inference_costs`；HostVerificationService 合同提案（没有它不排 P2 验证）。
3. **R2 埋点**：recall_events + recallEventId 回执；tool/call arguments 解析 memory_get → memory_use；原始事件评价读取器（含失败结果、step 推导）。
4. **R3 状态机与零提问**：provisional 状态、system 晋升/降级路径、去 clarification_*、工具文案、策略枚举 `evidence-tier`。
5. **R4 过程评价**：先硬判据/规则（无 LLM），再加 judge 与校准；反事实只放离线 harness。
6. **R5 反思/巩固/pages/observations**：独立 job 调度器、预算与熔断、决策模型适配器按需接入。

以上均不需要再向用户提问；是文档前提与实现边界的更正。