# 记忆宿主适配器切换（Issue #73）

> **#79 最终验收修订（2026-12-24）**：本文件是分票实现记录；其中“未完成/未验收/旧实现仍保留”等表述以 [Spec #67 最终验收报告](../acceptance/spec-67-final-acceptance.md) 为准。win32-x64 的 Node 26.14 与 DSH Electron Node 24.22 加载、真实 DSH 0.3.0-rc.5 clean profile 最小全链路、打包内容校验与迁移后性能基线已实测；跨平台/代码签名、未迁入 Rust 的能力与旧 342 条测试的逐条等价迁移仍未完成。

- 状态：生产默认路径已切换到 napi-rs `MemoryModule`/`MemoryAdministration`；旧 TypeScript 领域实现与 SQLite 运行时依赖已删除。**部分既有领域能力未迁入 Rust，按诚实降级处理，见 §4。**
- 日期：2026-12-24
- 分支：`t73-memory-host-switch`（从 `integration/spec-67-rust-core` `56f9ce9` 切出）
- 上位决策：[ADR-0015](../adr/0015-host-agnostic-domain-seams-and-rust-core.md)

## 1. 切换后的结构

| 位置 | 职责 |
|---|---|
| `packages/memory/src/index.ts` | 默认 Cordis 插件。`apply` 打开唯一 `NapiMemoryModule`，注册工具、生命周期、技能发布 outbox drain、保留期定时器与设置 remote 服务；没有回退开关 |
| `packages/memory/src/core-plugin.ts` | 既有最小 `./core` 导出（`copilotMemoryModule`）保持不变 |
| `packages/memory/src/contracts.ts` | 仅宿主 `MemoryError`/`MemoryErrorCode`（保留 v1 码并把 `DomainError` 映射回 `MEMORY_*` 码）、`MemoryConfig`/`Config` 与提示常量 |
| `adapters/napi-memory-module.ts` | `MemoryModule` 的 napi-rs 适配器（Clock/Ids/CallCtx/AbortSignal/错误解码） |
| `adapters/memory-admin.ts` | `NapiMemoryAdministration`：`status/query/review/manageSkills/manageControl/inspectAudit` 映射到 `maintain/govern` 用例 |
| `adapters/host-context.ts` | 仅从宿主实时 session/agent 派生 `Actor`/`CallCtx`、工作目录/git 项目 id、任务谱系；`scope` 工具参数只能收窄 |
| `adapters/memory-tools.ts` | 12 个工具名的参数校验、CallCtx 生成、`MemoryModule`/`MemoryDerivedModule` 调用与输出渲染（其中 2 个显式 `MEMORY_UNSUPPORTED`，见 §4；反思与 observations/pages 已接 Rust derived 领域，见 [spec-67-followup-memory-derived.md](../acceptance/spec-67-followup-memory-derived.md)） |
| `adapters/memory-lifecycle.ts` | `session/event` 捕获、`agent/pre-step` 召回注入、`subagent/start|end` 任务经验；全部 fail-open |
| `adapters/memory-host-service.ts` | 设置页 `copilotMemory` 对象：保留旧 remote 方法名，纯转换到 `MemoryAdministration/MemoryModule`；旧视图不支持时返回空/显式 unsupported |
| `adapters/background-host.ts` | 原有的 `PublicationGate` 与后台队列 host 执行器（保留） |

### 生产路径

- **工具**：`memory_search` → `recall`；`memory_get` → `govern get`；`memory_remember` → `remember proposal`；`memory_correct` → `govern correct`；`memory_retract` → `govern retract`；`memory_forget` 是宿主授权拒绝（模型工具不携带 owner-console 角色，绝不删除）。`memory_reflect` → `derived reflect`（确定性本地综合，无模型端口时显式 `llm-runtime-unavailable`）；`memory_list_observations` → `derived list-observations`；`memory_get_observation` → `derived get-observation`；`memory_page` → `derived query-pages`（均为 Rust derived 领域）。`memory_list_entities`、`memory_forget_request` 仍按旧名称注册，但每次调用抛 `MemoryError('MEMORY_UNSUPPORTED')`（不伪造成功）。
- **pre-step 召回**：读取当前用户消息作为 query，调用 `recall({statuses:['active'], includeHistory:false, deep:false, limit})`，带 `recallBudgetMs` 的 `AbortSignal` 与 `deadline`；同 session+turn 只注入一次；渲染内容以 `MEMORY_NOTICE` 开头并标明 `source.kind='copilot-memory'`。
- **捕获**：`turn/end completed` 时把该 turn 的直接用户消息与最终 assistant 文本（不复制工具中间消息/含 tool-call 的消息）转换为确定性 `session_log` envelope，调用 `MemoryModule.ingest({action:'envelope'})`。**没有 TS LLM 抽取/巩固/反思编排**：捕获只落证据与信封，不自动生成承诺候选。
- **任务经验与 lineage（#90）**：`subagent/start` 只把宿主观察到的原始事实（taskId/childSessionId/runId/parentRunId/provider/local）以 `record-task-run phase:'started'` 交给 Rust，Rust 在 `task_run_lineage` 推导并保存 root session/turn、parent/depth/ancestors/activationIndex，不生成完成记录；`subagent/end` 与主代理 `turn/end` 以 `phase:'ended'` 交回原始 stopReason/最终摘要等，由 Rust 统一推导 outcome、空摘要 fallback 与谱系并写历史候选（`local:true` 为本机子代理，`local:false` 为不可信 `external_agent`，主代理为 `main_agent`）。路径/run 来源缺失时 Rust 诚实拒绝，不伪造 run。TS 仅做事件与原始文本翻译。
- **团队共享任务经验（#90）**：`task_experiences` 增加由 Rust 决定的 `scope_type/scope_id` 归属（旧 v10 行幂等回填为 project 或 task 并保留旧 task/project OR 可见性）；写入可显式携带 `scope`，团队范围要求实时 writer。`search-task-experiences`（`task`/`project`/`team`/`team:<id>`/`all`）与 `promote-task-experience` 使用连接感知实时成员 ACL（reader<writer<owner；撤销即时生效；owner-console 全权）；promote 目标 scope 默认取经验自身归属，显式只接受 task/project/team；已提升行的重放也要求实时写权限。
- **技能发布**：skill confirm/update/withdraw 由 Rust 写入 `memory_skill_outbox`；宿主的 drain（管理员动作触发 + 15s unref 定时器）读取 pending outbox，调用 `createSkillPublicationGate`（`ctx.skills.registerProvider`）执行 upsert/withdraw，再把 receipt 经 `acknowledge-skill-outbox` 交回 Rust 校验。
- **设置页 remote-methods**：`copilotMemory` 仍暴露旧 38 个方法名（Typert direct 描述符），映射到 `MemoryAdministration`/`MemoryModule`；`client.js` 未改。
- **Rust 小改动**：`actor_authorizes`（`crates/dsh-copilot-memory-core/src/scopes.rs`）允许宿主注入的 `owner-console` 角色管理任意 scope；任务经验搜索允许该角色使用通配 query `*` 做管理员列表。模型工具 Actor 永不携带该角色。

## 2. 删除项

- `packages/memory/src` 中旧 TS 领域/存储/服务文件全部删除（`ledger.ts`、`retrieval.ts`、`recall.ts`、`memory-record-service.ts`、`memory-governance.ts`、`service.ts`、`tools.ts`、`lifecycle.ts`、`observations-pages-*`、`reflection-*`、`world-model-*`、`evaluation-*`、`decision-*`、`recall-credit-*`、`promotion-policy-*`、`verification-*`、`team-acl-*`、`media-ref-*`、`ops-*`、`views-control-*`、`external-embedding/rerank` 等），约 130 个文件；保留 7 个源文件 + 7 个 adapter（含既有 `napi-memory-module.ts`/`background-host.ts`）。
- 旧 `packages/memory/test` 中针对旧私有实现的全部测试与 test-support 助手、旧 `packages/memory/eval`、`cli.mjs` 删除；冻结 fixture 保留。
- `packages/memory/package.json`：删除 `optionalDependencies.better-sqlite3`；`sqlite-vec` 从运行 `dependencies` 移到 `devDependencies`（仅 `scripts/build-native.mjs` 暂存 `vec0` 给 Rust 内核使用，TS 源无导入）；lockfile 同步移除 `better-sqlite3`/`node-addon-api`。
- 根与 memory 的 package scripts 中失效的 eval/benchmark/verify:dll 命令删除。

## 3. 测试

- 保留并继续通过：`memory-core-contract`（真实 addon、冻结 v9/v10 旧账本原地迁移与黄金召回）、`memory-core-governance-contract`、`memory-core-retention`、`memory-core-retrieval`、`memory-core-plugin`。
- 新增 `packages/memory/test/memory-host-switch.test.mjs`：默认 Cordis 插件的模块/工具/技能 provider 挂载与卸载；工具→`MemoryModule` 往返与 `MemoryError` 域码；pre-step 注入与同 turn 去重；session 捕获信封与 subagent 任务经验；skill confirm → outbox → 宿主 provider 发布；`MemoryAdministration.status/query/manageControl`。
- `test/architecture-boundaries.test.mjs`：适配器 SQL/spawn/fetch 禁令保持；映射测试保留 `MediaService`，`MemoryService` 只保留历史映射并要求源文件不存在；新增断言旧 TS 领域文件不存在、包不声明 SQLite 驱动、TS 源不导入驱动。
- **未迁移**：原 437 条旧记忆测试未逐条重写；随旧实现删除。当前记忆包实际用例数为 21（15 条 core 契约 + 6 条宿主切换）。不能在验收中说“218 条契约测试已在新接缝全绿”。

## 4. 未完成项与风险（诚实清单）

1. **未迁入 Rust 的领域（已从 TS 删除，当前不可用）**：世界模型规则/预测/校准、实体与冲突治理、评测/决策模型/召回信用、推广政策/自主预算/澄清门、宿主验证、团队 ACL、MediaRef、ops/webhooks/五视图/控制面；模型辅助反思/自动巩固后台与 page refresh 调度仍未迁入。它们的工具中的 `memory_list_entities`、`memory_forget_request` 显式 `MEMORY_UNSUPPORTED`，设置页对应旧视图返回空/不可用或 unsupported。**2026-12-24 跟进**：显式反思 episode 与 observations/pages 读写/重建已迁入 Rust derived 领域（见 [spec-67-followup-memory-derived.md](../acceptance/spec-67-followup-memory-derived.md)），不再是 unsupported。
2. **`MemoryModels` 自动抽取编排未接默认宿主**：`NapiMemoryModule` 仍支持传入 `models/embedding/rerank`（#71 的端口与测试保留），但插件 `apply` 没有默认构造 SiliconFlow embedding/rerank/LLM 客户端，也没有把 turn 文本送 `extract_candidates`。因此默认运行是本地 FTS+graph 检索，没有自动候选抽取、自动巩固或自动反思；捕获只会产生 envelope/evidence。
3. **`MemoryAdministration` 的部分动作**：`manageControl`（控制面）、`inspectAudit` 的 deletion/policy/control 类、`manageSkills forget` 返回 `UNSUPPORTED`；Rust 的 forget target `record`/`task-data` 仍 `UNSUPPORTED`（沿用 #70/#72 已知缺口）。`memory_forget_request` 无待处理请求存储；`memory_forget` 始终由宿主拒绝。
4. **设置页**：`client.js` 仍是旧 UI；服务端 remote 方法名保持兼容，但旧页面的 learning feed、recall receipts、quality/control、memory detail 版本视图等无对应新领域数据（返回空/简化适配），未在真实 DSH Settings 页面人工验收。旧记录字段由 `legacyRecord` 做显示用近似映射，不是 v1 完整形状。
5. **工具输出兼容**：`memory_search/get/remember/correct/retract` 现在返回 `dsh-copilot-contracts/memory` 的 `MemoryRecord` 形状（`memory_search` 为 `items`，无 `recallEventId/taskExperiences/cards` 等旧字段）；不是 v1 输出逐字段兼容。错误码通过 `memoryErrorFromDomain` 映射到 `MEMORY_*`（新增 `MEMORY_UNSUPPORTED` 等稳定码）。
6. **技能 outbox schema**：`memory_skill_outbox` 仍为按需建表，未提升 schema 版本、未纳入导出保留（#70 遗留）；generic `memory_outbox` 后台队列仍存在，但删除 TS 编排后没有生产任务入队（捕获/巩固不排队）。
7. **真实 DSH clean-profile 验收未执行**：本票只在 Node 26.14 临时目录里通过 Cordis `Context` 挂载验证；未打包/安装到真实 DSH Electron Node 24 profile 跑捕获/召回/技能/设置。原生 addon 本机仅重建 win32-x64（release）。
8. **历史文档**：`docs/implementation/*.md` 与旧 README 段落描述已删除模块，保留为历史迁移输入；以本文与 `memory-core-skeleton.md` 顶部修订为准。`service-method-mapping.*` 中 MemoryService 映射是历史记录，不再指向存在文件。
