# 代码复核修复记录（Standards H1–H6 / Spec F1–F12）

- 日期：2026-12-22
- 工作树：`D:/workspace/项目/dsh-copilot-worktrees/review-fixes`，分支 `fix/code-review`；起点 `c2a2663`（已确认是 `HEAD` 祖先）。
- 输入：`implementation-notes/review-standards.md`、`review-spec.md`、`tickets.json`、`real-eval-gateway-notes.md`。
- 本记录只使用内容无关/安全证据；密钥只经子进程环境从 `.credentials.yaml` refs 加载，未写入仓库/日志/报告。

## 硬性 Standards 与 Spec 修复状态

| ID | 状态 | 修复与验证 |
| --- | --- | --- |
| H1 | FIXED | `MemoryService` 写入后仅调度 coalesced/cancelable 后台 embedding sync；`setEmbeddingProvider` 同步选空间、不 await 网络；pending 保留并由后续写/查/刷新重试。`external-embeddings.test.mjs` 新增挂起 fetch 的写入非阻塞与重启激活非阻塞测试，随后收敛 pending=0/fresh。 |
| H2 | FIXED | 自动召回预算超时后以 `localOnly` 再检索本地 FTS/graph + task experiences，不丢弃本地命中；hanging query embedding 的确定性测试现在断言返回 memory card（强化自原条件断言）。 |
| H3 | FIXED | schema v7 新增 `capture_jobs` 持久幂等 job key；主抽取/任务经验在后台持久化 pending/active/completed/failed，启动时有限恢复（≤20）并从 live Session 日志按 `firstLiveSeq` 补扫缺失 turn；新增 `H3 durable capture job recovers…` 重启恢复测试与既有失败重试测试。 |
| H4 | FIXED | 删除 `${parentId}:turn:0` 伪造任务；无宿主 live task 时仍清理配对/召回状态但跳过任务经验；新增 `H4 local subagent…never fabricates` 测试。 |
| H5 / F7 | FIXED（范围收窄并写入 ADR） | ADR-0002、设计共识与 README 明确 `node:sqlite` 必需（Node≥22.18 包声明），正式撤回 `better-sqlite3` 后备承诺；不兼容运行时明确 ledger-unavailable 降级而非静默后备。 |
| H6 | FIXED | `MemoryStatusInfo`/`getStatus()` 移除 `ledgerFile`，状态/诊断不含路径；测试扫描状态序列化不含 ledgerDir。 |
| F1 | FIXED（真实运行 + 诚实限制） | 修复 `real-dsh.mjs` 多余 `headless` 参数、probe profile 初始化，新增通用 `--profile-patch/--credential-env/--model-provider/--model-id`；真实隔离 DSH/Magpie 两臂运行 memory 1/2、baseline 0/2、耗时差 -13810ms，报告 `ticket-15-real-dsh-report.json`；小样本/一个 memory 任务仍失败的限制已记录，未外推通用结论。 |
| F2 | FIXED（follow-up: meaningful artifact） | 生产 compaction 调度调用 `completeForConsolidation` 并把有界派生摘要持久化到 schema v8 `consolidation_artifacts`（generatorVersion + inputRefs；不含 raw evidence/prompt/secret；不是 active commitment）；无外部推理/无安全输入不调用模型，LLM 失败/输出含秘密或复制原始证据时落确定性本地摘要；任何承诺修订标 stale、下次 compaction 重建、硬删除清空；`listConsolidationArtifacts()`/`getStatus().consolidation.artifacts` 可观察。`draftMemorySkillFromTaskExperience` 调用 `completeForSkillDraft`，默认宿主路由/`agentDefaultModel` 兜底、显式专用路由覆盖，失败/无路由/不安全复制回退确定性本地草稿；测试覆盖默认/覆盖/回退/artifact 生命周期。 |
| F3 | FIXED（真实网络多轮合成探针） | 新增可重复 `eval/benchmark-real.mjs`（仅子进程 env key、合成探针）；3 轮 9 样本：embedding p50 144.60ms/p95 318.96ms，rerank p50143.69ms/p95 185.69ms，deep 外部估计 p95≈504.65ms；保留默认 800/3000ms，报告 `ticket-15-real-network-benchmark.json`。 |
| F4 | FIXED（真实 DSH 实测） | 新增 `eval/verify-visibility.mjs` 并对隔离真实 Web Host 运行：standard header/真实调用 memory_remember；ptc header 仅 run_code，真实 `tools.memory_search` 成功；chat header 仅 web_fetch/web_search；本地 standard subagent child header 含 memory 三工具且真实 memory_search 返回卡片。报告 `ticket-2-real-visibility-evidence.json`。 |
| F5 | FIXED（follow-up: runtime removal）+ 测试收窄 | `MemoryService.getLedger` 已从运行期公共类彻底移除；测试仅通过非公共 `src/internal-bridge.ts` 的 WeakMap bridge 可取私有 ledger 用于注入/关闭句柄。`stripInternal` 同时从 `.d.ts` 隐藏 `MemoryLedger.database()`；测试用 raw handle 统一经 `test-support/db-faults.mjs`（`serviceLedger`/`rawLedgerDatabase`/`openRawDb`）并显式标注 mechanics-only；行为断言继续走搜索/作用域/导出等公共契约。 |
| F6 | FIXED（真实管线证据） | `MemoryError extends HarnessError`，并在 Host 进程复用 Host 已加载的 dsh-error 基类以解决第三方依赖副本 `instanceof` 问题；隔离真实 DSH `tools/result` observer 记录 `name: MemoryError / code: MEMORY_INVALID_INPUT`（证据 `ticket-7-host-error-evidence.json`；修复前为 null）。 |
| F8 | FIXED | `memory_remember` schema 增加可选 `evidenceRefs`（≤8，校验可见/非秘密/范围）并链接 supporting evidence；生产直接用户抽取用确定性 `controlledLowRiskPredicateForUserStatement` 映射受控谓词并请求策略门控自动 active（模型/NPM 推断/推测/敏感保持候选或 disputed）；回归测试覆盖证据引用与直接用户激活。 |
| F9 | FIXED | 导出/导入增加任务经验与记忆技能（含来源、状态、审计；导入 active 技能重建派生 SKILL.md，校验重复/秘密）；`summary`/`imported` 计数扩展；回归测试覆盖备份恢复。 |
| F10 | FIXED | 移除无 caller 的公共 `listTaskExperiences/getTaskExperience/getTaskExperienceByActivation/searchTaskExperiences`；仅保留 caller-scoped 与 trusted owner-console 入口，测试/评测改用相应公开 API 并断言旧方法不存在。 |
| F11 | FIXED | schema v7 有序迁移创建 `memory_relations`（及索引），移除 graph-index 运行时 DDL；迁移测试/REAL 测试断言 schema 7 与表来源。 |
| F12 | FIXED | `apply()` 的 runtime refresh 只注册 provider 并调度后台 sync，不 await 首次全量重算；隐藏挂起测试断言激活 <500ms 且随后 pending 收敛。 |

## Judgement smells（J1–J11）

| ID | 处置 |
| --- | --- |
| J1 | FIXED（follow-up `followup-refactor-service`）：4.9k 行 `MemoryService` 拆为薄 facade（`service.ts` ~1.4k 行）+ 内聚协作模块（governance / commitment-records / retrieval / task-experience / skill / portability / retention / turn-ingest / scope / scope-authorization / service-utils / host seam）；公共方法与 Typert Remote wrappers 保留签名并逐项委托，`getLedger` 移除与 WeakMap bridge 保留，结构/回归测试见 `test/service-decomposition.test.mjs`。 |
| J2 | FIXED：共享 `allowsExternalScope/scopeKeysBlocked` 用于 embedding/rerank/background LLM，统一 undefined/空 keys 语义。 |
| J3 | FIXED（follow-up：`followup-refactor-external`）：新增内部 `external-request.ts`（凭据解析/校验、单次 POST 的 timeout/abort/concurrency slot、usage、retry/backoff/总预算与协议错误工厂）与 `external-runtime.ts`（串行 provider reconciliation、credential availability、dispose/idle）。embedding/rerank 只保留各自 payload 校验、错误码映射、retry 预算/队列超时差异开关与薄 runtime 适配；错误消息、错误码、metrics、retry 规则不变，密钥仍按操作解析且不缓存/不记录。新增 `external-runtime.test.mjs` 覆盖串行 refresh、凭据查找/setter 恢复、dispose、环境凭据、凭据错误码/skipped metrics、abort 语义。 |
| J4 | 部分/有意不做：lifecycle 拆分（recall/task coordinators）留作独立重构；H2/H3/H4/F2 行为已修复并有测试。 |
| J5 | FIXED：`HISTORICAL_MEMORY_STATUSES` + `isHistoricalStatus`，SQL 参数化并替换 JS OR 链。 |
| J6 | FIXED（follow-up `followup-refactor-service`）：新增 typed `ScopeKey`（`scopeKeyOf`/`scopeKeyOfRow`/`isScopeKey`，`scopeLabel` 返回 `ScopeKey`）与 `scope-authorization.ts` 的 `authorizeScopedCommitment`/`resolveAuthorizedScope`/`isRowInAuthorizedScope`；confirm/reject/retract/archive/correct 与 forget 的审计兜底路径统一走授权 helper，raw `type:id` 模板替换为 typed key，缺失/越权仍返回 `MEMORY_NOT_FOUND`。 |
| J7 | FIXED：retention 的候选/证据 SQL 移入 `MemoryLedger.expireCandidateRetention/listActiveEvidenceExcerpts/expireEvidenceExcerpt/listCommitmentsByEvidence`。 |
| J8 | 有意不做：超时 race 助手差异在错误码/消息/abort 语义，统一重构风险大于收益；H1/H2/F2 路径已有独立确定性超时测试。 |
| J9 | FIXED：rerank `twoStart` → `startedAt`。 |
| J10 | FIXED：删除未用 `refreshExternalInference` / `whenExternalInferenceSettled` 别名，测试用 embedding 命名入口。 |
| J11 | FIXED：共享 `QUESTION_START`、`stripAgentPrefix`，删除未用 `extractMessageText` 复制实现。 |
| locale/whitespace | FIXED：client `indexUnavailable` 重复 key 拆为状态短标签 `indexUnavailableShort` 与维护错误长消息；移除 eval formatter 行尾空白。 |

## 主要文件/文档

- 代码：`packages/memory/src/{contracts,ledger,filters,retrieval,service,lifecycle,policy,background-llm,external-embeddings,external-rerank,external-request,external-runtime,skill-review,portability,deletion,tools,capture,extraction,task-experience,internal-bridge,scope,scope-authorization,service-utils,memory-service-host,commitment-records,memory-governance,memory-retrieval-service,memory-task-experience-service,memory-skill-service,memory-portability-service,memory-retention-service,memory-turn-ingest}.ts`、`packages/memory/client.js`、`packages/memory/package.json`、`packages/memory/tsconfig.json`。
- 测试/支撑：`packages/memory/test/review-fixes.test.mjs`、`packages/memory/test/external-runtime.test.mjs`、`packages/memory/test/service-decomposition.test.mjs`、更新既有测试、`test-support/db-faults.mjs`、eval scenarios/benchmark/report。
- 文档：ADR-0002/0005、design consensus、`README.md`、ticket-2/6/7/9/10/11/12/13/15 notes 与本记录；证据 JSON：`ticket-15-real-dsh-report.json`、`ticket-15-real-network-benchmark.json`、`ticket-2-real-visibility-evidence.json`、`ticket-7-host-error-evidence.json`。

## 已知限制/风险

- 真实 DSH 模型评测：本地 Magpie 网关/2 个固定编码任务/单次运行；memory 臂一个任务仍失败，不能把样本内 `net-benefit-positive` 外推为通用保证。
- 真实网络标定：3 轮 9 样本、固定合成探针、单网络/时段；只测延迟不测模型质量/限流长期波动。
- 维护性大重构：J1/J6 已由 `followup-refactor-service` 完成；J3 已由 `followup-refactor-external` 完成；J4/J8 留待单独变更；其它硬性/低成本项已修复。
- `node:sqlite` 是正式运行时要求；`better-sqlite3` 后备已由 ADR 正式移出 v1，不兼容环境明确降级。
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
- 验证（合并最新集成分支 tip 后）：`pnpm --filter dsh-copilot-memory typecheck`、`pnpm test`（合并 J3 后 136/136）、根 `pnpm typecheck`、`pnpm test`、`pnpm build` 均通过；无推送、无合并到集成分支、未关闭 issue。
- 风险：抽取为机械移动，行为测试与公共契约保持一致；长期风险是协作模块当前通过 `MemoryServiceHost` 仍可访问共享状态，后续可进一步把时间/ID/ledger 访问收窄为显式依赖对象。`memory-governance.ts` 仍约 1067 行，是后续可按 review/adjudication 再拆的下一候选。