# 代码复核修复记录（Standards H1–H6 / Spec F1–F12）

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 日期：2026-12-22
- 工作树：`D:/workspace/项目/dsh-copilot-worktrees/review-fixes`，分支 `fix/code-review`；起点 `c2a2663`（已确认是 `HEAD` 祖先）。
- 输入：`implementation-notes/review-standards.md`、`review-spec.md`、`tickets.json`、`real-eval-gateway-notes.md`。
- 本记录只使用内容无关/安全证据；密钥只经子进程环境从 `.credentials.yaml` refs 加载，未写入仓库/日志/报告。

## 硬性 Standards 与 Spec 修复状态

| ID | 状态 | 修复与验证 |
| --- | --- | --- |
| H1 | FIXED | `MemoryService` 写入后仅调度 coalesced/cancelable 后台 embedding sync；`setEmbeddingProvider` 同步选空间、不 await 网络；pending 保留并由后续写/查/刷新重试。`external-embeddings.test.mjs` 新增挂起 fetch 的写入非阻塞与重启激活非阻塞测试，随后收敛 pending=0/fresh。 |
| H2 | FIXED | 自动召回预算超时后以 `localOnly` 再检索本地 FTS/graph + task experiences，不丢弃本地命中；hanging query embedding 的确定性测试现在断言返回 memory card（强化自原条件断言）。 |
| H3 | PARTIAL（final-fixes 缩小；见末节） | schema v7 新增 `capture_jobs` 持久幂等 job key；主抽取/任务经验在后台持久化 pending/active/completed/failed；启动时单次重放 ≤50 条可恢复 job（attempts<20；这些可含已持久 job，独立于 ≤20 的 Session 日志补扫），并对 `sessions.list()` 可见的 live/可列 Session 补扫缺失 turn；同一进程后续 live 抽取成功后 deferred 重试 failed/pending job。**未闭合**：`sessions.list()` 不枚举全部冷持久 Session，且 `session/event` 回调按规格不同步写 SQLite，所以 `turn/end` 已提交但后台 immediate 尚未持久化 job 的崩溃窗口仍可能丢失；`sessionQuery.readSession` 只能读取已由 job/列表指名的冷 Session。新增 H3 重启恢复测试与 R3 retry 测试；证据只见已持久 active job。 |
| H4 | FIXED | 删除 `${parentId}:turn:0` 伪造任务；无宿主 live task 时仍清理配对/召回状态但跳过任务经验；新增 `H4 local subagent…never fabricates` 测试。 |
| H5 / F7 | FIXED（先范围收窄；`followup-storage-hardening` 又实测恢复可选后备） | 原先 ADR-0002/设计共识/README 收窄为 `node:sqlite` 必需并撤回未实现后备；随后 `followup-storage-hardening` 实际安装并验证 `better-sqlite3@13.2.0`（optionalDependencies + 窄适配器），在 `node:sqlite` 无法加载时自动回退并通过 FTS5/vec0/删除/维护/跨驱动重开测试；两者都缺失仍明确 ledger-unavailable 降级。ADR-0002 决定 2 与各文档已同步更新，见下文与 `followup-storage-hardening.md`。 |
| H6 | FIXED | `MemoryStatusInfo`/`getStatus()` 移除 `ledgerFile`，状态/诊断不含路径；测试扫描状态序列化不含 ledgerDir。 |
| F1 | FIXED（真实运行 + 诚实限制） | 修复 `real-dsh.mjs` 多余 `headless` 参数、probe profile 初始化，新增通用 `--profile-patch/--credential-env/--model-provider/--model-id`；真实隔离 DSH/Magpie 两臂运行 memory 1/2、baseline 0/2、耗时差 -13810ms，报告 `ticket-15-real-dsh-report.json`；小样本/一个 memory 任务仍失败的限制已记录，未外推通用结论。 |
| F2 | FIXED（follow-up: meaningful artifact） | 生产 compaction 调度调用 `completeForConsolidation` 并把有界派生摘要持久化到 schema v8 `consolidation_artifacts`（generatorVersion + inputRefs；不含 raw evidence/prompt/secret；不是 active commitment）；无外部推理/无安全输入不调用模型，LLM 失败/输出含秘密或复制原始证据时落确定性本地摘要；任何承诺修订标 stale、下次 compaction 重建、硬删除清空；`listConsolidationArtifacts()`/`getStatus().consolidation.artifacts` 可观察。`draftMemorySkillFromTaskExperience` 调用 `completeForSkillDraft`，默认宿主路由/`agentDefaultModel` 兜底、显式专用路由覆盖，失败/无路由/不安全复制回退确定性本地草稿；测试覆盖默认/覆盖/回退/artifact 生命周期。 |
| F3 | FIXED（真实网络多轮合成探针） | 新增可重复 `eval/benchmark-real.mjs`（仅子进程 env key、合成探针）；3 轮 9 样本：embedding p50 144.60ms/p95 318.96ms，rerank p50143.69ms/p95 185.69ms，deep 外部估计 p95≈504.65ms；保留默认 800/3000ms，报告 `ticket-15-real-network-benchmark.json`。 |
| F4 | FIXED（真实 DSH 实测） | 新增 `eval/verify-visibility.mjs` 并对隔离真实 Web Host 运行：standard header/真实调用 memory_remember；ptc header 仅 run_code，真实 `tools.memory_search` 成功；chat header 仅 web_fetch/web_search；本地 standard subagent child header 含 memory 三工具且真实 memory_search 返回卡片。报告 `ticket-2-real-visibility-evidence.json`。 |
| F5 | PARTIAL（final-fixes 再收紧 runtime handle） | `MemoryService.getLedger` 已从运行期公共类移除；`MemoryLedger.database()` 也从运行期类移除，SQLite handle 只经非包导出的 `src/ledger-database.ts` WeakMap `getLedgerDatabase` 供内部模块使用；`test-support/db-faults.mjs` 的 `rawLedgerDatabase` 改走该内部 accessor，`eval/verify-dll-lifecycle.mjs` 同步更新。仍**未**全部修复：`MemoryService` 的 `@internal` 共享字段/hook（ledger/retrieval/clock/rerankProvider/backgroundLlmRuntime/currentTime/currentClock/record* 等）仍是运行期可达属性；`retrieval.test.mjs`/`hybrid-retrieval.test.mjs`/`external-embeddings.test.mjs` 仍有直接 UPDATE 状态/敏感级/有效期/内容的 mechanics-only 行为夹具，故不声称行为测试已全部收窄。 |
| F6 | FIXED（真实管线证据） | `MemoryError extends HarnessError`，并在 Host 进程复用 Host 已加载的 dsh-error 基类以解决第三方依赖副本 `instanceof` 问题；隔离真实 DSH `tools/result` observer 记录 `name: MemoryError / code: MEMORY_INVALID_INPUT`（证据 `ticket-7-host-error-evidence.json`；修复前为 null）。 |
| F8 | FIXED | `memory_remember` schema 增加可选 `evidenceRefs`（≤8，校验可见/非秘密/范围）并链接 supporting evidence；生产直接用户抽取用确定性 `controlledLowRiskPredicateForUserStatement` 映射受控谓词并请求策略门控自动 active（模型/NPM 推断/推测/敏感保持候选或 disputed）；回归测试覆盖证据引用与直接用户激活。 |
| F9 | PARTIAL（final-fixes 保持诚实） | 导出/导入增加任务经验与记忆技能（含来源、状态、审计；导入 active 技能重建派生 SKILL.md，校验重复/秘密；final-fixes 补齐 audit 每个 SQL 绑定字段与 skill scope/source/可选时间戳校验并测试无部分写入）；`summary`/`imported` 计数扩展；回归测试覆盖备份恢复。**未实现**的原始 #1 config 项：可配置默认作用域（`defaultScope`）仍缺失，`resolveScopeForKind` 的放置策略保持硬编码。 |
| F10 | FIXED | 移除无 caller 的公共 `listTaskExperiences/getTaskExperience/getTaskExperienceByActivation/searchTaskExperiences`；仅保留 caller-scoped 与 trusted owner-console 入口，测试/评测改用相应公开 API 并断言旧方法不存在。 |
| F11 | FIXED | schema v7 有序迁移创建 `memory_relations`（及索引），移除 graph-index 运行时 DDL；迁移测试/REAL 测试断言 schema 7 与表来源。 |
| F12 | FIXED | `apply()` 的 runtime refresh 只注册 provider 并调度后台 sync，不 await 首次全量重算；隐藏挂起测试断言激活 <500ms 且随后 pending 收敛。 |

## Judgement smells（J1–J11）

| ID | 处置 |
| --- | --- |
| J1 | FIXED（follow-up `followup-refactor-service`）：4.9k 行 `MemoryService` 拆为薄 facade（`service.ts` ~1.4k 行）+ 内聚协作模块（governance / commitment-records / retrieval / task-experience / skill / portability / retention / turn-ingest / scope / scope-authorization / service-utils / host seam）；公共方法与 Typert Remote wrappers 保留签名并逐项委托，`getLedger` 移除与 WeakMap bridge 保留，结构/回归测试见 `test/service-decomposition.test.mjs`。 |
| J2 | FIXED：共享 `allowsExternalScope/scopeKeysBlocked` 用于 embedding/rerank/background LLM，统一 undefined/空 keys 语义。 |
| J3 | FIXED（follow-up：`followup-refactor-external`）：新增内部 `external-request.ts`（凭据解析/校验、单次 POST 的 timeout/abort/concurrency slot、usage、retry/backoff/总预算与协议错误工厂）与 `external-runtime.ts`（串行 provider reconciliation、credential availability、dispose/idle）。embedding/rerank 只保留各自 payload 校验、错误码映射、retry 预算/队列超时差异开关与薄 runtime 适配；错误消息、错误码、metrics、retry 规则不变，密钥仍按操作解析且不缓存/不记录。新增 `external-runtime.test.mjs` 覆盖串行 refresh、凭据查找/setter 恢复、dispose、环境凭据、凭据错误码/skipped metrics、abort 语义。 |
| J4 | FIXED（follow-up `followup-refactor-lifecycle`）：`lifecycle.ts` 只保留 Host 监听接线/事件 intake；拆出 `recall.ts`（召回注入、卡片渲染、去重）、`capture-scheduler.ts`（抽取/整合调度、指标、去重、abort/取消与 whenIdle）、`subagent-coordinator.ts`（子代理配对、任务经验作业与恢复）、`capture-recovery.ts`（持久 job 重放与 Session 日志补扫）、`session-store.ts`（有界会话缓冲）。纯行为保持重构；H2/H3/H4/F2 行为与既有测试保持。 |
| J5 | FIXED：`HISTORICAL_MEMORY_STATUSES` + `isHistoricalStatus`，SQL 参数化并替换 JS OR 链。 |
| J6 | FIXED（follow-up `followup-refactor-service`）：新增 typed `ScopeKey`（`scopeKeyOf`/`scopeKeyOfRow`/`isScopeKey`，`scopeLabel` 返回 `ScopeKey`）与 `scope-authorization.ts` 的 `authorizeScopedCommitment`/`resolveAuthorizedScope`/`isRowInAuthorizedScope`；confirm/reject/retract/archive/correct 与 forget 的审计兜底路径统一走授权 helper，raw `type:id` 模板替换为 typed key，缺失/越权仍返回 `MEMORY_NOT_FOUND`。 |
| J7 | FIXED：retention 的候选/证据 SQL 移入 `MemoryLedger.expireCandidateRetention/listActiveEvidenceExcerpts/expireEvidenceExcerpt/listCommitmentsByEvidence`。 |
| J8 | FIXED（follow-up `followup-refactor-lifecycle`）：新增 `deadline.ts`（`createDeadlineRace`/`raceWithDeadline`/`raceBackgroundDeadline`/`createDeadlineSignal`）统一 timer + abort 监听 + Promise.race + 清理；`recall.ts`/`capture-scheduler.ts` 后台预算、`memory-retrieval-service.ts`（抽取自 `service.ts`）的 deep 检索重排、`background-llm.ts` 分块流共用该实现。错误码/消息显式保留：`memory background budget exceeded`、`memory background cancelled`、`rerank-timeout`、`rerank-aborted`、`deep-search-budget-exceeded`、`llm-timeout`、`llm-aborted`。新增 `test/lifecycle-refactor.test.mjs` 锁定 abort 竞态与融合回退语义。 |
| J9 | FIXED：rerank `twoStart` → `startedAt`。 |
| J10 | FIXED（final-fixes 补充）：删除未用 `refreshExternalInference` / `whenExternalInferenceSettled` 别名，测试用 embedding 命名入口；final-fixes 又删除零调用方的 `refreshExternalEmbeddings()`，仅保留 `@internal` 测试/宿主收敛辅助 `whenExternalEmbeddingsSettled()`（运行期仍可达，见 R6）。 |
| J11 | FIXED：共享 `QUESTION_START`、`stripAgentPrefix`，删除未用 `extractMessageText` 复制实现。 |
| locale/whitespace | FIXED：client `indexUnavailable` 重复 key 拆为状态短标签 `indexUnavailableShort` 与维护错误长消息；移除 eval formatter 行尾空白。 |

## 主要文件/文档

- 代码：`packages/memory/src/{contracts,ledger,filters,retrieval,service,lifecycle,policy,background-llm,external-embeddings,external-rerank,external-request,external-runtime,skill-review,portability,deletion,tools,capture,extraction,task-experience,internal-bridge,deadline,recall,capture-scheduler,subagent-coordinator,capture-recovery,session-store,scope,scope-authorization,service-utils,memory-service-host,commitment-records,memory-governance,memory-retrieval-service,memory-task-experience-service,memory-skill-service,memory-portability-service,memory-retention-service,memory-turn-ingest}.ts`、`packages/memory/client.js`、`packages/memory/package.json`、`packages/memory/tsconfig.json`。
- 测试/支撑：`packages/memory/test/review-fixes.test.mjs`、`packages/memory/test/external-runtime.test.mjs`、`packages/memory/test/lifecycle-refactor.test.mjs`、`packages/memory/test/service-decomposition.test.mjs`、更新既有测试、`test-support/db-faults.mjs`、eval scenarios/benchmark/report。
- 文档：ADR-0002/0005、design consensus、`README.md`、ticket-2/6/7/9/10/11/12/13/15 notes 与本记录；证据 JSON：`ticket-15-real-dsh-report.json`、`ticket-15-real-network-benchmark.json`、`ticket-2-real-visibility-evidence.json`、`ticket-7-host-error-evidence.json`。

## 已知限制/风险

- 真实 DSH 模型评测：本地 Magpie 网关/2 个固定编码任务/单次运行；memory 臂一个任务仍失败，不能把样本内 `net-benefit-positive` 外推为通用保证。
- 真实网络标定：3 轮 9 样本、固定合成探针、单网络/时段；只测延迟不测模型质量/限流长期波动。
- 维护性大重构：J1/J6 已由 `followup-refactor-service` 完成；J3 已由 `followup-refactor-external` 完成；J4/J8 已由 `followup-refactor-lifecycle` 完成；其它硬性/低成本项已修复。
- `node:sqlite` 仍是默认/主运行时；`better-sqlite3@13.2.0` 已由 `followup-storage-hardening` 重新实测并作为可选、自动后备（Node≥22 的平台原生可选依赖）；两者都不可用时明确 ledger-unavailable 降级。
- 剩余 mechanics-only 例外：`retention-deletion-export.test.mjs`/`conflict-temporality.test.mjs` 为可控时钟直接构造 `MemoryLedger`/`MemoryService`，其 raw DB setup/故障注入仍属 DB mechanics 测试；所有连接创建与 handle 获取已集中到 `test-support/db-faults.mjs`，`internal-bridge.ts` 不进入包公开导出。`eval/scenarios/deletion.mjs` 的 raw table 扫描是删除真值的内容无关验证（非单元测试、非公共运行时 handle），保留并显式标注。

## 合并后 follow-up（aff4f8d 之后）

- F2 深化：新增 schema v8 `consolidation_artifacts` 表、`MemoryConsolidationArtifact` 公共读取契约、状态计数、LLM 输出验证/确定性回退、修订 stale 化与删除级联清理；新增 artifact 生命周期测试。
- F5 深化：移除运行期 `MemoryService.getLedger`；将测试私有 handle 获取移到 `src/internal-bridge.ts`（WeakMap，非包公开导出），所有 raw SQLite handle/SQLite 构造保留在 `test-support/db-faults.mjs` 内并由测试显式导入。
- 文档修正：不再把未修改的 `index.ts` 列入变更文件。
- J3 深化（`followup-refactor-external`）：抽出共享 `external-request.ts` 与 `external-runtime.ts`，保持 embedding/rerank 协议 payload 校验、错误码、metrics 与 retry/timeout 语义；新增公开 seam 回归测试 `external-runtime.test.mjs`（串行 reconciliation、凭据/设值失败恢复、dispose、环境凭据、凭据错误码/skipped metrics、abort 取消与不重试）。

## 后续独立重构：followup-refactor-service（J1/J6）

- 分支/工作树：`followup-refactor-service`（worktree `.agents/worktrees/followup-refactor-service`），基于 `feat/dsh-copilot-memory-v1`；不推送、不合并集成分支。
- J1 FIXED：`packages/memory/src/service.ts` 从 4907 行降为约 1422 行，保留为状态/生命周期协调、status/capture-job、owner-console Remote 与公共契约委托 facade；拆出的内部协作模块为 `scope.ts`、`scope-authorization.ts`、`service-utils.ts`、`memory-service-host.ts`、`commitment-records.ts`、`memory-governance.ts`、`memory-retrieval-service.ts`、`memory-task-experience-service.ts`、`memory-skill-service.ts`、`memory-portability-service.ts`、`memory-retention-service.ts`、`memory-turn-ingest.ts`。88 个方法（60 个公共 facade wrapper + 28 个内部 helper）按原方法体机械迁移（`this`→`host`、模块内/跨模块调用改为传 `host` 的直接函数调用），公共方法签名与返回类型保持不变并委托给协作函数。
- J1 seam：新增 `memory-service-host.ts`（`MemoryServiceHost`）作为 facade 与协作模块的窄内部接缝；共享字段/状态在 `MemoryService` 上以 `@internal` 暴露，`stripInternal` 使其不出现在 `dist/service.d.ts`；`getLedger` 仍从运行期公共类彻底移除，`internal-bridge.ts` WeakMap bridge 未改，公共导出（`visibleScopesFor` 等）继续由 `service.ts` re-export。
- J6 FIXED：`scope.ts` 新增 `ScopeKey`（模板字面量类型 `${MemoryScopeType}:${string}`）与 `scopeKeyOf`/`scopeKeyOfRow`/`isScopeKey`，`contracts.ts` 的 `scopeLabel` 返回类型收紧为 `ScopeKey`；`service.ts` 与协作模块的 raw `type:id` 模板拼接全部替换为 typed key helper。新增 `scope-authorization.ts`：`resolveAuthorizedScope`、`isRowInAuthorizedScope`、`authorizeScopedCommitment`。`confirm`/`reject`/`retract`/`archive`/`correct` 统一走 `authorizeScopedCommitment`；`forget` 因保留 deletion-audit 兜底，复用 `resolveAuthorizedScope` + `isRowInAuthorizedScope`。所有错误码/错误消息/返回形状与原先一致（含 `forget` 非法 id 的无 `commitmentId` 形状与越权 `MEMORY_NOT_FOUND`）。
- 新增测试 `packages/memory/test/service-decomposition.test.mjs`：结构断言（facade 行数、协作模块文件存在、raw scope key 模板清零、公共方法仍在原型上且无 `getLedger`、WeakMap bridge 仍可解析私有 ledger）；`ScopeKey` 语义（含带冒号 id、非法 key 拒绝）；公共 API 回归（confirm/reject/retract/archive/correct/forget 对越权、错误 scope filter、非法 id 的 fail-closed 结果，以及授权成功路径与审计兜底）。
- 验证（合并集成分支 tip `cb4d758`，含 J3/J4/J8 后）：`pnpm typecheck`、`pnpm build`、`pnpm test`（138/138，既有测试 + J3/J4/J8 与本次新增结构/回归测试）均通过；`git diff --check` 干净。J8 共享 deadline helper 已接入抽取后的 `memory-retrieval-service.ts`（deep search 用 `createDeadlineSignal` / `raceWithDeadline`，`rerank-timeout` / `rerank-aborted` / `deep-search-budget-exceeded` 语义保留）。无推送、无合并到集成分支、未关闭 issue。
- 风险：抽取为机械移动，行为测试与公共契约保持一致；长期风险是协作模块当前通过 `MemoryServiceHost` 仍可访问共享状态，后续可进一步把时间/ID/ledger 访问收窄为显式依赖对象。`memory-governance.ts` 仍约 1067 行，是后续可按 review/adjudication 再拆的下一候选。

## Follow-up：J4/J8 生命周期重构（`followup-refactor-lifecycle`）

- 起点：`feat/dsh-copilot-memory-v1` @ `b1f564b`；已合并集成 tip `0f64ea2`（J3 `followup-refactor-external`）；独立 worktree `.agents/worktrees/followup-refactor-lifecycle`。
- 模块边界（纯抽取，不改公共契约）：
  - `src/lifecycle.ts`：仅保留 Host 监听注册/卸载、`session/event` intake 分类、`agent/pre-step` 转发与协作对象接线。
  - `src/recall.ts`：`renderRecallCard`、召回查询构造、去重状态、预算内检索 + 本地回退 + 注入（`createRecallInjector`）。
  - `src/capture-scheduler.ts`：后台 immediate 调度、`scheduled/started/settled` 指标、抽取去重与 abort 控制器、抽取/整合作业、`whenIdle`/dispose 取消（`createCaptureScheduler`）。
  - `src/subagent-coordinator.ts`：子代理 start/end 配对、子作用域 pre-step 注册、激活快照/边界、任务经验作业与恢复（`createSubagentCoordinator`）。
  - `src/capture-recovery.ts`：持久 capture job 重放与 Session 日志补扫（`createCaptureRecovery`）；当时文档写的“≤20”只适用于 Session 日志补扫；持久 job 重放上限为 50（final-fixes 已更正）。
  - `src/session-store.ts`：有界会话缓冲/活跃会话引用（`createSessionStore`），`caller.ts` 导出共享 `isSubagentSession`。
  - `src/deadline.ts`：统一超时/取消竞态（`createDeadlineRace`、`raceWithDeadline`、`raceBackgroundDeadline`、`createDeadlineSignal`）；`background-llm.ts` 改为可复用 gate，`service.ts` 的 `raceExternalCall`/deep-search deadline 与 lifecycle 后台预算共用实现；各调用点显式传入原错误消息/错误码工厂。
- 行为保持：H2 自动召回超时回退本地、H3 持久 job 恢复、H4 不伪造 `:turn:0`、F2 整合 artifact、后台指标与 `whenIdle`/dispose 语义均保持；未改 schema/公共导出。
- 回归测试：新增 `packages/memory/test/lifecycle-refactor.test.mjs`：deep rerank 中途 abort 返回原融合顺序且 `degraded` 含 `rerank-aborted`；`BackgroundLlmRuntime` 对进行中/预取消 signal 报 `llm-aborted`（非 `llm-timeout`）且中止宿主流。
- 验证（合并集成 tip `0f64ea2` 后）：`pnpm typecheck` exit 0、`pnpm build` exit 0、`pnpm test` 134/134 通过（含既有 127 项、J3 新增 5 项、本 follow-up 新增 2 项）；`git diff --check` 与 `git status` 干净。
- 风险：纯抽取但 `lifecycle` 状态分散到协作对象，后续修改需遵循各自接口；公开行为由既有测试 + 新增 2 项测试覆盖；未做 J1/J3/J6。

## Follow-up：consolidation 隐私与有界化加固（`followup-consolidation-hardening`）

- 分支/工作树：`followup-consolidation-hardening`（worktree `.agents/worktrees/followup-consolidation-hardening`），起点 `feat/dsh-copilot-memory-v1` @ `289bf51`；未推送、未合并集成分支、未关闭 issue。
- 有界保留（无新 schema 迁移，仍为 v8）：新增非敏感 volatile Config `consolidationArtifactRetention`（默认 8，解析夹取 1..100），`getStatus().retention.consolidationArtifactRetention` 可观察；`recordConsolidationArtifact` 在同一事务插入后按 `created_at DESC, rowid DESC` 保留每会话最近 N 条并执行全局硬上限 200 条，`runRetention()` 也应用同一裁剪（调低配置后无需等待下一次 compaction）。最新 fresh 派生摘要仍可由 `listConsolidationArtifacts()` 读取并在下一次 compaction 重建；硬删除仍清空全部派生 artifact。
- stale 精确化：`appendRevision` 改用 `markConsolidationArtifactsStaleForInput(row.id, 'inputs-changed', at)`，仅使 `input_refs_json` 中含该承诺 id 的 fresh artifact stale；无重叠 inputRefs 的其它会话或空引用 artifact 保持 fresh；同会话新 artifact 仍以 `superseded` 取代旧 fresh。
- 短摘录防复制：新增 `consolidation.ts` 的 `copiesRawExcerpt`（NFKC + 小写 + 标点/空白归一 + CJK 逐字分词）。归一化长度 ≥16 沿用归一化子串拒绝；8..15 的短摘录拒绝整 token 或连续多 token 短语复制；通用短词或分散 token 的合法改写不误伤。LLM 输出校验、确定性回退与 generatorVersion 契约不变。
- 删除真值扫描：`retention-deletion-export.test.mjs` 的 `rawApplicationTablesContaining` 改为从 `sqlite_master` 动态列出非 `sqlite_%` 表（自动包含 `consolidation_artifacts`）；测试预置含目标标记的派生摘要，验证硬删除后 `listConsolidationArtifacts()` 为空且原始应用表行均无残留。
- 清理：移除 J1 遗留的 4 处行尾空格（`commitment-records.ts:515`、`memory-governance.ts:515,574`、`memory-retrieval-service.ts:302`）；拆分本文件两处粘连 bullet。
- 测试：新增 `packages/memory/test/consolidation-hardening.test.mjs` 4 项（每会话有界保留且最新 fresh 可读/可重建；配置夹取与全表硬上限；跨会话 stale 精确范围；LLM 短摘录归一化复制拒绝与合法改写过测）；修改 `retention-deletion-export.test.mjs`、`review-fixes.test.mjs` 以覆盖派生表原始扫描与新的 scoped stale 语义。
- 验证：实现提交 `8b96389`；合并最新集成分支 tip `fe3c324` 后 `pnpm typecheck`、`pnpm build`、`pnpm test` **149/149** 通过（含本 follow-up 新增 4 项），`git diff --check` 干净。
- 风险：全局上限 200 为固定硬界限（配置仅控每会话条数）；裁剪后旧派生仅存元数据被移除，但可重建且不影响权威承诺；短摘录 8 字阈值以下不作为“有意义重叠”判定，属保守防泄露与避免误拒合法摘要之间的取舍。

## Follow-up：memory_get 输出契约与自动召回摘录预算（`followup-recall-get-fix`）

- 起点/集成：从 `feat/dsh-copilot-memory-v1` @ `cb4d758` 创建独立 worktree `.agents/worktrees/followup-recall-get-fix`；验证前合并最新集成 tip `289bf51`（含 J1/J6 服务拆分）。不推送、不合并到集成分支、不关闭 issue。
- `memory_get` 真实验证失败修复：先以 `@deepseek-ai/dsh-tools@0.3.0-rc.4`（与运行中的 DSH 同版本，新增为 `packages/memory` 的 devDependency）导出的真实 `validateJsonSchemaValue(tool.output.schema, value, 'value')` 复现 `'"value.card.evidenceId" is not a declared property (additionalProperties: false)'`（宿主 `ToolExecutionPipeline.createSuccessResult` 的同一条校验路径）。在 `packages/memory/src/tools.ts` 的 `memory_get` card 输出 schema 中声明并 required `evidenceId`，保留现有返回字段；其余已返回字段均在声明内。
- 输出契约系统回归：新增 `packages/memory/test/tool-output-schema.test.mjs`，同时执行宿主 `assertSupportedJsonSchema` 与 `validateJsonSchemaValue`，覆盖 `memory_get`（found 卡、null/数值评分、missing、task experience、disputed/adjudications）、`memory_search`（空结果、candidate、active、默认 deep 的 `reranked`/`degraded`、taskExperience）与 `memory_remember`（candidate、service 拒绝、跨作用域 conflict）全部实际输出分支；另注入未声明字段作负对照，证明校验器会拒绝而非恒真。
- 自动召回截断修复：`packages/memory/src/recall.ts` 不再对每个 excerpt 固定 `boundedText(..., 120)`。在总长 `2400` 内正常路径优先完整呈现已做边界/空白规范化的模型可见 `excerpt`；超预算时按排序优先给 active cards 分配，单个仅部分可容纳时保留头部与尾部（避免 `invalid duration` 等句末精确字面量消失），更低优先级 task experience 只在剩余预算内保留完整块，始终保留闭合标签。只读有界 `excerpt`，不新增 raw content/evidence/secret 字段。
- 召回回归：新增 `packages/memory/test/recall-card-budget.test.mjs`。直接读取 `eval/fixtures/real-tasks.json` 的 137/159 字符真实 seed，断言关键 literal `invalid pagination`/`invalid duration` 与完整 seed 内容均在卡片中；另经 `mountMemory` + 真实 `agent/pre-step` 确认两 seed 自动注入均保留各自 literal；24+ 长卡片断言总长 ≤2400、保留头尾字面量和闭合标签，且不泄漏合成 raw content/evidence excerpt。
- 验证（合并 `289bf51` 后）：`pnpm typecheck` exit 0、`pnpm build` exit 0、`pnpm test` **145/145** 通过（138 既有 + 7 新增）、`git diff --check` 通过；修复前真实校验器失败/修复后完整分支全部零 violation。

## Follow-up：host compatibility / recovery hardening（`followup-host-hardening`）

- 分支/工作树：`followup-host-hardening`（`.agents/worktrees/followup-host-hardening`），起点/验证前合并集成 tip `04af78b`；任务 `host-hardening`（tree `tree-bd54d5437d4f50cf`）。不推送、不合并到集成分支、不关闭 issue。
- 范围：只改 `packages/memory` 的依赖声明、错误基类、工具/服务输入校验、测试/README 与本记录/证据 JSON；未新增公共导出、未改公共方法签名、未改 schema/配置。

### 1. `MemoryError`/`HarnessError` identity：去掉安装路径启发式，改用 Host 官方 peer 接缝

- 依据：安装版 `@deepseek-ai/dsh@0.3.0-rc.4` 的 `docs/user/develop/basic/publish.md` §“A linked checkout keeps its own node_modules” 明确要求需要与宿主共享实例的 DSH 包同时声明在 `peerDependencies` 和 `devDependencies`：链接 checkout 的 runtime resolution 在该 manifest 的 peer 位置使用运行中 DSH 安装的副本，devDependency 副本只供类型检查与独立测试；`dsh-app-boot` 的 `profile-resolution/resolver.ts` `routeLinked`/`readPeerNames` 验证了这一路径。Host `dsh-tools` pipeline 的 `errorInfo()` 仍严格使用 `instanceof HarnessError`（从宿主 `@deepseek-ai/dsh-llm` 再导出）。
- 修复：`packages/memory/package.json` 将 `@deepseek-ai/dsh-error@0.3.0-rc.4` 从 `dependencies` 移到 `peerDependencies`，同时保留同版本 `devDependencies`；`pnpm-lock.yaml` 对应把 importer 条目从 dependencies 移到 devDependencies。`src/contracts.ts` 删除 `createRequire`/`process.argv` 正则寻找 `.asar`/`dsh/node_modules` 的 `runtimeHarnessErrorBase()`，改为直接 `import { HarnessError } from '@deepseek-ai/dsh-error'` 并让 `MemoryError extends HarnessError`。链接 Host 的 peer 映射让两边是同一个类对象；独立测试走本地 dev 副本。无运行时路径猜测、无 argv 依赖、无新增公共 API。
- 真实 Host 证据（`docs/implementation/followup-host-hardening-evidence.json`）：在全新隔离 `DSH_HOME` 的 Web profile 中以 `dsh plugin --profile probe add <worktree>` 链接本工作树，配置隔离 Magpie 路由；仅用于验证的外部 observer 插件监听真实 `tools/result`。模型按提示调用 `memory_search`（query 为单个空格），`turn/end.reason.kind=completed`，observer 记录 `{tool:"memory_search", isError:true, name:"MemoryError", code:"MEMORY_INVALID_INPUT"}`。这证明删除启发式后 Host 仍保留稳定 `info.code`（修复前该 observer 曾记录 `code:null`）。
- 契约测试（`test/host-compatibility.test.mjs`）：断言包 manifest 的 peer+dev 声明且不在 dependencies；独立加载时 `new MemoryError(...) instanceof HarnessError`、`name`/`code` 正确；先红后绿。

### 2. 真实 Host 崩溃/重启恢复证据（不再仅内存 fake）

- 真实端到端实测：全新隔离 Web profile（链接本工作树，真实 Magpie 模型路由），标准 session 提交一条含项目偏好的直接用户消息并完成 turn；在真实 `capture_jobs` 出现 `status=active, attempts=1`、`extraction_runs=0` 时对 Host 进程发 `SIGKILL`（未 dispose/close）。`turn/end` 已完成（turn 1，end seq 29，reason completed），真实 DSH 写入的 `sessions/.../<sessionId>/session.v4.jsonl.zstd` 文件存在且解压后包含该 completed `turn/end`（31,807 bytes）。
- 强制终止时 SQLite 账本保留：capture job 仍 `active/attempts=1`，无 extraction run；此前显式 `memory_remember` 已提交的总 evidence/commitments 为 1/1。第一次重启同一 profile：无需任何新 live `session/event`，启动恢复读取真实 Session 文件并完成同一 job（`completed/attempts=2`、`extraction_runs=1`、run `completed`、`evidence_count=1/candidate_count=1`），总 evidence/commitments 变为 2/2（恰好新增 1 份证据/候选，无重复）。第二次重启后 job/attempts、runs、evidence、commitments 与第一次重启完全一致。证据 JSON 记录阶段状态、job/run key 与 artifact 字节数/完成 seq；不记录记忆原文或凭据。
- 确定性进程级回归（`test/recovery-process.test.mjs`）：真实临时 `DSH_HOME` 中生成真实 DSH v4 格式的 zstd JSONL Session 文件（含 header、turn/start、直接 user/message、assistant/message、completed turn/end）与真实 SQLite 文件。子进程 A 通过 `mountMemory`/`apply` 触发该 completed turn，host LLM 替身挂起使 job 在 `active/attempts=1`、`extraction_runs=0`；父进程确认后 `SIGKILL` 子进程 A。子进程 B 无新事件、无 live LLM，经 `sessionQuery.readSession` 从磁盘 zstd 文件读取快照，`whenIdle()` 后恢复：公共 `listForReview` 至少 1 条包含 `PROCESS_RECOVERY_MARKER` 的候选，job `completed/attempts=2`、唯一 run `completed` 且 candidate/evidence 计数 >0。子进程 C 第二次重启：记录/证据/承诺/job/run 全部不变、本进程 `background.completed=0`。原始 SQLite 行仅作为崩溃 durability 的 mechanics-only 断言，并明确标注。
- 目标边界：真实 Host 证据依赖本机安装的 DSH Desktop、可用本地 Magpie 模型路由与隔离凭据，不适合放进默认 `pnpm test` 的通用 CI；默认套件保留确定性进程级测试。真实 Host 实测为单个 win32/DSH 0.3.0-rc.4 隔离 profile 的单次结果；未验证 registry 发布安装（非链接 checkout，pnpm 可能安装本地 peer 副本）、多 Host 并发或掉电级存储耐久。

### 3. malformed/edge 输入与公共错误边界

- 问题 1（稀疏数组绕过）：`Array.prototype.some` 会跳过稀疏数组空洞，导致 `memory_search` 的 `statuses`/`sensitivities`、`memory_remember.evidenceRefs`、`MemoryService.search` 的 `kinds/statuses/sensitivities/relations`、`listForReview.statuses` 与 `rememberCandidate.evidenceRefs` 接受 `new Array(1)` 等畸形输入（evidenceRefs 后续可能把 `undefined` 送入 ledger，或直接产生错误语义）。修复：这些验证改为 `Array.from(array).some(...)`，使空洞作为 `undefined` 被拒绝；工具层抛稳定 `MEMORY_INVALID_INPUT`，`rememberCandidate` 服务返回 `{accepted:false, code:"MEMORY_INVALID_INPUT"}`，不写入。
- 问题 2（错误边界非 total）：三个工具外层 catch 使用 `(error as {code?:string}).code` 与 `error instanceof MemoryError`；若服务/依赖抛出 `null`/`undefined`/敌意 getter/代理陷阱会再次抛 TypeError 逃出，非 MemoryError 的任意 `code`（如 `RAW_HOST_ERROR`）也会成为公共 `MemoryError.code`，破坏稳定码约定。修复：`tools.ts` 新增本地（非导出）`toolError(error, fallbackCode)`，所有 code/message/instanceof 读取在 try/catch 内；只允许公开 `MemoryErrorCode` 集合内的 code，只有同码的 `MemoryError` 才保留其消息，其他一律保留调用点原 fallback code 与通用 `"memory operation failed"`，绝不回显异常原文。`memory_search`/`memory_get`/`memory_remember` 及 scope 解析 catch 全部走该边界。
- 测试（`test/host-compatibility.test.mjs`）：稀疏过滤/证据数组在 tool 与 service 双层拒绝且无写入；对三个工具分别注入 `null`、`undefined`、数字、字符串、带未知 code 的普通对象、未知 code 的 MemoryError、抛异常的 `code` getter、已知稳定 code 的 MemoryError/普通 Error，断言始终是 `MemoryError instanceof HarnessError`、fallback/已知 code 正确、敌意消息不泄漏。先红后绿。

### 4. 验证与限制

- 合并最新集成 tip 后执行根 `pnpm typecheck`、`pnpm build`、`pnpm test`（见最终报告数字）：**153/153** 测试通过（149 既有 + `host-compatibility.test.mjs` 3 项 + `recovery-process.test.mjs` 1 项）；`git diff --check` 干净、工作树干净。真实 Host 实测证据另见 `followup-host-hardening-evidence.json`。
- 无新增公共内部：`toolError`/稳定码集合均为 `tools.ts` 模块本地；未导出新函数/类型，`MemoryError` 公共构造/类型不变，依赖元数据改为 peer+dev 是唯一打包契约变化。

## Follow-up：storage / WAL / 删除 / 规模硬化（`followup-storage-hardening`）

- 分支/工作树：`followup-storage-hardening`（worktree `.agents/worktrees/followup-storage-hardening`），起点 `feat/dsh-copilot-memory-v1` @ `04af78b`；实现提交 `6b80404`、文档提交 `e07694b`，合并 `ce3bf3a`（merge `c0b456b`）后再次合并最新 tip `aa6f1fb`（merge `529777e`）；任务 `storage-hardening`（tree `tree-bd54d5437d4f50cf`）。不推送、不合并集成分支、不关闭 issue。
- 详见 [followup-storage-hardening.md](followup-storage-hardening.md) 与 [storage-scale-benchmark-report.json](storage-scale-benchmark-report.json)。
- 物理删除/WAL：每条连接 `secure_delete=ON` + `wal_autocheckpoint=512`；`purgeCommitment` 提交后与 `runRetention` 后做有界 `wal_checkpoint(TRUNCATE)`（等待 cap 250 ms；pinning reader 时返回 `wal-checkpoint-busy`，删除仍成功）；显式 `MemoryService.runStorageMaintenance({compact:true})` 在事务外 VACUUM（失败/忙只记 warnings）。测试扫描插件自有 DB/WAL/SHM，目标 marker 删除后不存在、WAL 0、空页释放，关闭重开幸存者/索引正常；另有保留期摘录清除测试。OS 快照/备份/介质层残留、被 pin 的 WAL 延迟与崩溃窗口明确不在保证内。
- 多进程/锁：真实子进程测试锁等待成功、0 超时返回 `MEMORY_LEDGER_WRITE_FAILED` 且无部分行、重试成功；3 子进程各 25 条并发写全部落盘、`integrity_check=ok`、FTS/图重建后一致、冷重开一致。单写者/单 Host 部署模型不变；跨进程派生图仍惰性同步。
- DLL 生命周期：`eval/verify-dll-lifecycle.mjs` + 自动测试实测 `vec0.dll`（0.1.9，289,280 B）经生产 ledger 加载/关闭卸载；加载时原地覆盖 EBUSY、删除 EPERM、重命名允许但当前进程仍用旧映像；关闭后可覆盖并重开。升级前必须停止所有使用账本的 Host 进程；不实现运行中热升级。
- `better-sqlite3` 后备：新增 `src/sqlite-backend.ts` 窄适配器与 `optionalDependencies: better-sqlite3@13.2.0`；仅在 `node:sqlite` 模块不可用时回退，选定驱动后的权限/损坏/迁移错误不切换。测试用仅子进程 preload 屏蔽模块：fallback 下 FTS5/vec0、搜索/导出/删除、VACUUM、marker 清除、跨 `node:sqlite` 重开均通过；两者都屏蔽时插件仍加载并 `ledger-unavailable` 拒绝写入。本机初次安装时 D 盘空间不足导致 optional 被跳过，释放可重建缓存/改用有空间 store 后正常安装并加载；native/磁盘安装失败时可能降级，限制见 storage 文档。
- 规模/基准：`eval/benchmark-storage.mjs` 默认 2000 承诺/1024 维向量/6000 显式关系（10000 派生边）/24 查询；合并 tip 后实测：全量重建 3366.925 ms，导出 50.646 ms/7,934,962 B，导入 380.221 ms，冷重开 mount 9.765 ms，混合搜索 p95 49.535 ms，显式维护 190.723 ms（DB+WAL 33,045,064→22,908,928 B），maxRSS 362,172 KB；全部 correctness=true、networkAttempts=0、contentFree=true。计时为单机合成负载记录而非阈值。
- 验证（最终合并 `aa6f1fb` 后）：`pnpm typecheck` exit 0、`pnpm build` exit 0、`pnpm test` **163/163** 通过（含本 follow-up 9 项 + host hardening 5 项）；基准报告采集于其前置 `c0b456b`（`ce3bf3a` 已并入），`aa6f1fb` 仅改 portability 稀疏数组校验/证据/测试；`git diff --check`、工作树干净。

## Follow-up：portability sparse holes 与非链接 package-copy identity（`followup-host-hardening`，合并 `ce3bf3a` 后）

- 分支/工作树同上；先合并最新集成 tip `ce3bf3a4ee998373acbd3790eed953bcf2b0a97d`（fast-forward），继续只在本工作树修改。
- `portability.ts` 稀疏数组修复：`validateImportPayload` 中 `derivation.premiseIds` 与 task experience 的 `validatedFindings`/`failureModes`/`lessons` 改用 `Array.from(...).some(...)`，空洞按 `undefined` 拒绝；同一次审计还把导入校验/应用路径中会跳过空洞的 `forEach` 改为 `Array.from(...).forEach`（evidence、commitments、revisions、relations、taskExperiences、memorySkills 顶层数组及 `commitments[].evidenceLinks`），并拒绝 memory skill `audit` 中非对象/空洞元素。所有非法 payload 在写入前返回 `MEMORY_IMPORT_INVALID` 的结构化 `errors[{path,code}]`，不抛 TypeError、不部分导入。
- 测试（`packages/memory/test/host-compatibility.test.mjs` 的 sparse import 用例）：通过公共 `exportMemories()` 生成有效 payload（含 commitment、task experience、候选 memory skill），分别将 `premiseIds`、`validatedFindings`、`failureModes`、`lessons`、顶层 `commitments/evidence/taskExperiences/memorySkills`、`evidenceLinks`、`audit` 替换为 `new Array(1)` 稀疏数组；逐项断言 `ok:false`、`code:MEMORY_IMPORT_INVALID`、准确 path/error code，目标账本 commitments 与 task experiences 计数保持 0，随后导入未破坏的 payload 成功。修复前该用例在 `premiseIds` 处已红，修复后绿。
- 非链接 package-copy identity 实测（补强上一节 linked-checkout 证据）：在 C 盘全新隔离 `DSH_HOME` 初始化 web profile，使用 `pnpm pack` 生成 `dsh-copilot-memory-0.0.0.tgz`，通过真实 `dsh plugin --profile probe add <tgz>` 安装为 profile 的 `file:...tgz` 依赖（`profiles/probe/node_modules/dsh-copilot-memory` 是物理副本，不是 `link:`）；以验证专用 overlay 插入 `dsh-copilot-memory` 行并配置隔离 Magpie 路由。检查安装结果：该副本没有自己的 `node_modules`，pnpm 没有安装本地 `dsh-error` peer 副本；真实 Host `tools/result` observer 在模型调用 `memory_search`（query 为空格）后仍记录 `{name:"MemoryError", code:"MEMORY_INVALID_INPUT", isError:true}`，`turn/end.reason.kind=completed`。结论：对于非链接 tarball-installed package copy，peer+dev 声明同样让 DSH runtime resolution 使用 Host 安装副本并保留稳定错误 identity。证据已写入 `followup-host-hardening-evidence.json` 的 `nonLinkedPackageCopyIdentity`。
- 实际 npm registry 发布/安装仍不可行：本仓库两个包是 private `0.0.0`，root `dsh-copilot@0.0.0` 依赖未发布的 `dsh-copilot-memory@0.0.0`；直接 `dsh plugin add` root tarball 会因 registry 404 失败（已实测并记录）。因此本次验证的是插件包的 profile-local tarball copy（与 registry 安装同为非链接包副本布局），不是完整 root bundle 的 registry 分发链；该边界保留为未验证。
- 验证（host-hardening 分支自身合并 `ce3bf3a` 后）：`pnpm typecheck`、`pnpm build`、`pnpm test` 通过，**154/154** 测试通过（149 既有 + `host-compatibility.test.mjs` 4 项含新增 sparse import 用例 + `recovery-process.test.mjs` 1 项）；并入 storage 分支后总计 **163/163**（见上一节）。`git diff --check` 干净、工作树干净。未推送、未合并到集成分支、未关闭 issue。

## Follow-up：final residual fixes（`followup-final-fixes`，2026-12-22）

- 分支/工作树：`followup-final-fixes`（`.agents/worktrees/followup-final-fixes`），起点 `feat/dsh-copilot-memory-v1` @ `2e4f37f`；任务 `final-fixes`（tree-bd54d5437d4f50cf）。实现提交 `58aa4a07f5348c6dc422e78ba94d67f2cd573c2c`；验证前合并集成 tip `70038e3`（merge `1542c48`）。未推送、未合并到集成分支、未关闭 issue；未触碰原 checkout 的 `.agents/skills/**` 未提交改动。
- **R1（High）FIXED（删除竞态）**：
  - `VectorIndex.writeVectors/replaceSpaceVectors` 接受逐项 validator；只写当前仍 active 的空间。validator 在同一 SQLite 写事务内重新查询提交行、evidence 敏感级、`content_hash`、当前 provider 身份与 `allowsText` 策略；已删除/内容已变/越出策略的项跳过，全部跳过的批次不推进 space generation/updated_at。
  - `RetrievalIndex.syncPendingVectorsInternal/recomputeVectorsInternal` 在每个批次发送前重新读取并过滤待嵌入行（删除、hash 变化、新近 out-of-policy 不发往后批）；写事务内再验证一次。
  - `MemoryService.fenceRetrievalSync()` 递增硬删除 epoch 并 abort 当前后台 sync 控制器；`forget`/`forgetForOwnerConsole` 在 purge 前调用；aborted pass 结束后若仍有请求会重新开始，幸存 pending 由新 pass 处理。
  - consolidation：`scheduleConsolidation` 在读取输入前捕获 epoch 并传给 `recordConsolidationArtifact`；记录事务内若 epoch 已变、任一 inputRef 缺失、`updated_at` 不匹配、状态不在 active/candidate、或当前敏感级/内容已越出策略，则整条 artifact 不写入。硬删除事务在权威行移除后刷新派生图签名，删除后直接做 `verifyRetrievalConsistency()` 不再报 stale graph。
  - 回归（`packages/memory/test/followup-final-fixes.test.mjs`，公共 API + 标注的 mechanics-only 原始行断言）：挂起 embed 时 forget → 无 vector_entries/vec0/consistency residue 且信号被 abort；三行 batchSize=1 中途删除 → 已删文本不再发送且幸存两行收敛；中途撤销 scope policy → 后续批不发送且未提交的写被拒绝，恢复策略后可再同步；持有 consolidation LLM 时 forget → 无 fresh/stale artifact。
- **M1（Medium）FIXED**：`validateImportPayload` 对 `memorySkills[].audit[]` 逐字段校验（revision 正整数、version 非负安全整数、action 枚举、fromStatus nullable+枚举、toStatus 枚举、actor user/system、reason 非空有界字符串、at ISO 时间戳）；同时校验会进入 INSERT 的 skill scope/source/可选时间字段与 reason。固定返回 `MEMORY_IMPORT_INVALID` + 字段级 path/code。测试覆盖 `[{}]`、部分对象、每字段错误且断言 COMMIT 前无 commitment/taskExperience/skill/audit 部分写入，随后合法 payload 成功导入。
- **R2/F5 PARTIAL（不要声称全部修复）**：`MemoryLedger.database()` 已从运行期类移除，raw handle 只经非包导出的 `src/ledger-database.ts` WeakMap `getLedgerDatabase` 获取；内部模块、`test-support/db-faults.mjs`、`eval/verify-dll-lifecycle.mjs` 已切换。`MemoryService` 上的 `@internal` 共享字段/hook 仍是运行期可达普通属性（见 R6/L1）；三个行为测试文件仍有直接 UPDATE 状态/敏感级/有效期/内容的行为夹具，保留为 `mechanics-only` 例外，未宣称行为测试全部收窄。
- **R3/H3 PARTIAL（缩小，未闭合）**：新增同进程重试——后续 live 抽取成功后经 deferred recovery 重跑 pending/failed/active 且 attempts<20 的持久 job（单飞锁防止并发 recovery）；确定性测试先让第一次抽取失败，再完成下一 turn，断言旧 job `failed/attempts=1` 被重试为 `completed/attempts=2` 且两次候选均存在。启动仍重放 ≤50 条 recoverable job（attempts<20，含 pending/active/failed，独立于 Session 日志补扫的 ≤20 turn 上限）。**客观限制**：`session/event` 回调按规格只做内存入队、不同步写 SQLite，故 `turn/end` 已提交但后台 immediate 尚未持久化 job 的崩溃窗口不能靠同步 SQLite 写入关闭；宿主文档化的 `sessions.list()` 只保证 live Session，未提供枚举全部冷持久 Session 的公开接口，`sessionQuery.readSession` 只能读取已由 job/列表指名的冷 Session。README/工单文档已改为准确描述，不再声称“后续事件重试”或“启动恢复 ≤20”。
- **R4 NOT IMPLEMENTED**：`defaultScope` 配置字段未实现；`resolveScopeForKind` 仍按 kind/可用作用域硬编码放置。已在 F9 行与本记录明确标为原始 #1 Implementation Decision 的剩余缺口，不把它算作 F9 已修复。
- **R5（证据可追溯性）**：本轮未重跑真实 DSH/真实网络基线；正式 24-run 与 120 样本报告仍对应 `fe3c324`，最终构建 smoke/probe 对应 `b94bdb9`，报告 JSON 中的 productRevision 可追溯性限制保持原样。
- **R6/L1/L3/L4/L5/L6**：`tools.ts` 与 `skill-review.ts` 的 raw scope label 改用 `scopeLabel`，结构测试扩展检查这三类模板并纳入这两个文件；重复的 `captureErrorCode` 收进 `service-utils.ts`；删除零调用方的 `refreshExternalEmbeddings()`，保留仅测试/宿主 drain 用的 `whenExternalEmbeddingsSettled()` 并注明 `@internal`；根 README 的“缺凭据 blocked”改为真实隔离 DSH 样本结果及其单模型/小样本/非最终修订限制；包 README 修正运行期 internals 的过强表述。**未做**：MemoryService 的 `ledger/retrieval/clock/rerankProvider/backgroundLlmRuntime/currentTime/currentClock/record*/setBackgroundLlmRuntime` 等仍未做 `#private`/WeakMap 运行期隐藏，不能作为安全边界或“host internals fixed”宣称。
- **验证（合并 `70038e3` 后的工作树）**：根 `pnpm typecheck` exit 0；`pnpm build` exit 0；`pnpm test` **176/176** 通过（含本 follow-up 7 项新回归：4 R1 + 1 M1 + 1 R2 + 1 R3；既有 169 项保持通过）；`packages/memory eval/run.mjs --json` exit 0（7/7 场景、378 checks、networkAttempts=0、contentFree=true）；`eval/benchmark.mjs --json` exit 0（5 rounds/16 queries/160 dataset，预算内 fail-open 断言通过、networkAttempts=0）；`eval/benchmark-storage.mjs --json` exit 0（storage benchmark consistencyOk=true）；`git diff --check` 干净、工作树干净。未重跑真实 DSH/真实网络标定（无凭据且不在默认自动检查内）。
