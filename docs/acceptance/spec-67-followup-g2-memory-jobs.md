# Spec #67 补齐轮 2 — 记忆 consolidate/reflect 后台消费者、宿主模型综合与 pending 队列保留清理（H-03 / C-01 部分）

- 日期：2026-12-24（Asia/Shanghai）
- 分支：`g2-memory-jobs`；worktree `.agents/worktrees/g2-memory-jobs`；从 `integration/spec-67-rust-core` tip `326b9dc` 切出
- 对应 issue：#82（验收契约）；H-03（后台消费/模型编排，仍 partial）与 C-01（自动巩固/反思 + 模型辅助综合，仍 partial）
- 结论：**`consolidate`/`reflect` 已由默认插件的有界调度器真实消费并有 Rust 领域实现、Rust 模型综合端口、失败重试与 pending 队列保留/清理策略；产出仅为派生 artifact / 派生 reflection episode，绝不自动确认 active 记忆。** 仍未内置任何模型厂商/凭据/HTTP、未跑真实 DSH 模型链路、未逐条迁移旧测试；#67/#79 仍不能关闭。

## 1. 已交付的真实能力

| 能力 | 实现位置 | 说明 |
| --- | --- | --- |
| consolidate 后台领域用例 | `crates/dsh-copilot-memory-core/src/background_jobs.rs`、`engine.rs`（`consolidate_background` / `consolidate_background_with_models`） | 读取被租约持有的 durable job → 校验 job kind/status/worker/leaseToken/lease 未过期 → 读取 envelope → 仅检索 envelope scope 内 active 记忆（≤8 条）→ 可选宿主模型综合（≤1200 字符）→ 写 `consolidation_artifacts` 派生行（`fresh`，旧 fresh 标 `stale/superseded`）。`derived:true, evidence:false, active:false`，不写 commitments/evidence。 |
| reflect 后台领域用例 | 同上（`reflect_background` / `reflect_background_with_models`） | 同一 lease fencing 与 envelope scope 限制；只检索 active 承诺（≤4 条）→ 可选模型综合（≤1000 字符）→ 持久 `reflection_episodes`（`mode='background'`、`trigger_kind='background'`、`job_id` 关联）。`derived:true, evidence:false, active:false`。 |
| lease/心跳/完成/失败重试 | `packages/memory/src/adapters/background-host.ts`、Rust queue 未改语义 | 既有 Rust durable jobs 负责 claim/lease/attempts/backoff/Recover/Cancel/Complete/Fail；executor 在运行 handler 期间按 leaseMs/3 心跳续租（unref timer）。每次领域执行都重新校验 lease 仍被当前 worker/token 持有且未过期；过期/伪造返回 `CONFLICT`。 |
| 幂等 | `background_jobs.rs` | artifact id = `cons_<sha(jobId)[:24]>`；episode id = `reflect_<sha(jobId)[:24]>` 且 `(trigger_ref='background:<jobId>', generator_version)` 唯一。重复执行/租约恢复后重跑返回同一 artifact/episode（`created:false`），不新增重复产物。 |
| 有界 | `background_jobs.rs` + `engine.rs` | consolidate：8 条记录 / 1200 字符 / 模型输入 ≤8000 字符；reflect：4 条 / 1000 字符（mid 预算）；模型调用软上限 15s 且受 ctx.deadline 约束；单次调度 claim ≤4 个 job；模型输出 trim 后严格校验（非空、≤maxChars、无 secret-like、不得逐字复制引用摘录）。 |
| 显式模型综合端口 | `crates/dsh-copilot-contracts/src/ports.rs`、`napi_bridge.rs`、`packages/contracts/src/ports.ts`、`napi-memory-module.ts` | 在既有 `MemoryModels` 上新增可选 `synthesize(MemorySynthesisRequest, CallCtx) → MemorySynthesisResult`（Rust trait 带默认 `Unsupported` 实现，TS interface 为可选方法）；napi `ModelsCallback` 新增 `operation:'synthesize'`；请求只含 `operation/sourceText/maxChars/scopes/citations`，结果只含文本/模型信息/usage。 |
| 模型失败/超时/非法输出 | `engine.rs`、`background_jobs.rs` | 综合请求在持久化前完成；失败/超时/非法输出返回可重试的 `HOST_PORT_FAILED`（取消/硬 deadline 保留对应错误码），**不写任何 episode/artifact 半成品**；TS pass 通过既有 `fail` 记录 `lastErrorCode/lastErrorMessage` 并按 Rust 队列 backoff 重试（ingest 入队的 consolidate/reflect `max_attempts` 从 1 提升为 2，收敛后 `completed` 或 `failed`）。 |
| 无模型端口诚实降级 | `engine.rs`、`background_jobs.rs` | 宿主没有 `MemoryModels`（或没有 `synthesize` 能力）时：不调用模型、不伪造 LLM 输出；Rust 产出确定性本地引用列表（同字符预算）并显式 `degraded:['llm-runtime-unavailable']`、`llmCalls=0`、`budgetUsed.outcome='skipped'`；无可见 active 上下文时 `no-context-llm-skipped` + 不写伪 artifact。 |
| 默认插件调度器始终消费 | `packages/memory/src/adapters/model-background.ts`、`index.ts` | `runMemoryBackgroundJobsPass`：有 `MemoryModels` 时 claim `capture/consolidate/reflect`；无端口时只 claim `consolidate/reflect`，**capture 保持 pending 不被 claim/丢弃**。默认插件无条件启动（250ms 首次、每 1s、unref、单飞 busy 标志、dispose 清理）；每次 pass 有界（leaseMs 60s、maxJobs 4）。 |
| pending 队列保留/清理 | `crates/dsh-copilot-memory-core/src/background_jobs.rs`（`execute_background_retention`）、`maintenance.rs`、`engine.rs` | 新增 `MemoryMaintainAction::BackgroundRetention`（wire：`background-retention`），结果在 `MemoryMaintainResult.background: MemoryBackgroundRetentionSummary`。策略全部在 Rust：终态行（completed/failed/cancelled）TTL 7 天后删除；pending consolidate/reflect 每 kind 上限 32，超出时把最旧的多余 pending 显式置 `cancelled`（`last_error_code='retention-cap-exceeded'`，仍可 List 观察，TTL 后才删除）；**pending capture 永不按 cap 取消/删除**；只有当其 envelope 缺失或 retention 非 active 时才显式 `cancelled`（`envelope-missing`/`envelope-inactive`）；先复用既有 `recover_jobs` 回收过期租约并计数。每次 sweep 返回 `expiredTerminalRemoved/excessPendingCancelled/orphanedCaptureCancelled/recoveredLeases/pendingRemaining/capturePendingRemaining` 与策略常量。 |
| 可观测/可清理接线 | `index.ts`、`memory-host-service.ts` | 默认插件 6h 定期 sweep 同时调用 `retention` 与 `background-retention`；管理面 `runRetentionForPage()` 除既有字段外追加 `backgroundRetention` 摘要；`background list/cancel/recover/get` 既有接口可查看/手动干预（`maintain({action:'background-retention'})` 可手动触发）。 |
| 契约对齐 | `packages/contracts/golden/v1.json`、`crates/dsh-copilot-contracts/tests/equivalence.rs`、`packages/contracts/src/*` | 新增 DTO 加入 golden samples 与 Rust/TS 等价断言；`MemoryReflectResult.mode/trigger` TS 类型扩为 `'explicit' | 'background'`。 |

### 关键语义

- 后台任务从生产 ingest 的既有 payload（`envelopeId`）读取上下文；payload 缺 `envelopeId` → `MEMORY_INVALID_INPUT`（非重试失败，不伪成功）。
- 作用域：仅 envelope 自身 scope 内 active 记录参与；ctx actor 必须被授权（owner-console 由宿主受信角色授予所有 scope）。
- 模型只返回文本；citations 始终来自 Rust recall 的真实 memoryId/versionId/evidenceId；模型不能新增/改变引用。
- 后台综合本身不产生 candidate/active；只写派生行。`memory_reflect` 显式工具行为与既有测试保持不变（仍为 `mode/trigger='explicit'`）。

## 2. 改动文件

Rust contracts / memory core：
- `crates/dsh-copilot-contracts/src/ports.rs`：`MemorySynthesisRequest/Result`、`MemoryModels::synthesize` 默认实现
- `crates/dsh-copilot-contracts/src/background.rs`：`MemoryBackgroundRunRequest`、`MemoryConsolidationInputRef`、`MemoryConsolidateResult`
- `crates/dsh-copilot-contracts/src/memory.rs`：`MemoryMaintainAction::BackgroundRetention`、`MemoryBackgroundRetentionSummary`、`MemoryMaintainResult.background`
- `crates/dsh-copilot-contracts/tests/equivalence.rs`：新增 golden DTO 断言
- `crates/dsh-copilot-memory-core/src/background_jobs.rs`（新增）：lease 校验、上下文收集、综合请求/校验、consolidate/reflect commit、背景队列 retention
- `crates/dsh-copilot-memory-core/src/engine.rs`：`WriteCommand::BackgroundConsolidateCommit/BackgroundReflectCommit` + 4 个公开用例（local / with_models）
- `crates/dsh-copilot-memory-core/src/napi_bridge.rs`：`NapiModels::synthesize`、4 个 napi 方法（`consolidateBackground[WithModels]` / `reflectBackground[WithModels]`）
- `crates/dsh-copilot-memory-core/src/background.rs`：暴露 `recover_jobs` / `load_job_for_domain` 给领域模块
- `crates/dsh-copilot-memory-core/src/derived/reflection.rs`：把 `EpisodeRow`/`episode_by_trigger`/`result_from_episode` 暴露为 pub(crate) 供后台 commit 复用
- `crates/dsh-copilot-memory-core/src/maintenance.rs`、`lib.rs`、`model_orchestration.rs`（max_attempts 2）
- `crates/dsh-copilot-memory-core/tests/background_jobs.rs`（新增，4 条 Rust 集成测试）

TypeScript：
- `packages/contracts/src/ports.ts`、`background.ts`、`memory.ts`、`memory-derived.ts`、`golden/v1.json`
- `packages/memory/src/adapters/napi-memory-module.ts`：native 声明、`synthesize` 路由、`consolidateBackground`/`reflectBackground`（有 `synthesize` 才带模型回调，否则走 local）
- `packages/memory/src/adapters/model-background.ts`：新增 `runMemoryBackgroundJobsPass`（保留旧 `runMemoryModelCapturePass` 导出）
- `packages/memory/src/adapters/background-host.ts`：handler 执行期间心跳续租
- `packages/memory/src/index.ts`、`core-plugin.ts`：默认调度器接线/导出；retention sweep 调用 background-retention
- `packages/memory/src/adapters/memory-host-service.ts`：`runRetentionForPage` 追加背景队列保留摘要
- `packages/memory/test/memory-background-jobs.test.mjs`（新增，3 条 JS 宿主接线测试）
- `packages/memory/test/memory-model-orchestration.test.mjs`：旧断言（consolidate/reflect 永远 pending）更新为真实完成（该旧断言描述的是未实现时的限制）

文档：本文件。

## 3. 实跑测试证据（本分支提交前，全部在 g2-memory-jobs worktree）

环境：Windows win32-x64，Niubash；Node v26.14.0；pnpm 12.25.1；cargo/rustc 1.100.1；`CARGO_BUILD_JOBS=2`；`RUST_MIN_STACK=33554432`。

| 命令 | 结果 |
| --- | --- |
| `pnpm install --frozen-lockfile --offline --store-dir C:/Users/ellio/.dsh/pnpm-store/v11` | exit 0；+26 全部复用（100% reused），lockfile 未改。 |
| `pnpm typecheck` | exit 0（contracts build/typecheck、root tsc、memory/media typecheck）。 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 cargo test --manifest-path crates/dsh-copilot-memory-core/Cargo.toml --offline --test background_jobs` | exit 0；**4 passed / 0 failed**（leased consolidate/reflect 不自动确认 + 幂等；模型综合成功/失败/非法输出/重试收敛无半成品；重复 claim + lease 过期 Recover 收敛为单 artifact；队列 cap/TTL/capture 保护）。 |
| `cd packages/memory && node --test test/memory-background-jobs.test.mjs` | exit 0；**3 passed / 0 failed**（无模型本地降级 + capture 保持 pending；宿主 synthesize 有界 + 首次失败重试后收敛 + 仅 candidate；background-retention cap + capture 保护 + 并发 claim 互斥）。 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` | exit 0；Node 合计 **95 条目全部 pass / 0 fail**：contracts 11（8 条具名 + 3 个类型探针）、architecture 11、memory **32**（含新增 3 条）、media 41。 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` | exit 0；**31 个 test-result 块，合计 134 passed / 0 failed / 0 ignored**：contracts 6、memory-core **58**（含新增 `background_jobs` 4 条；原 54）、media-worker 70。 |
| `node packages/memory/scripts/build-native.mjs`（release，源码更新后） | exit 0；`dsh_copilot_memory_core.node` 重建（首次 release 首次构建约 7m17s；后续增量 3m27s），sqlite-vec 0.1.9 staged。 |

> 说明：首次 release 构建期间出现过 Windows 临时页文件不足（rustc os error 1455）与一次 build-native 在 run_code 进程超时后未完成输出；以单独重跑/后台方式重试后成功，最终所有测试均为最后一次实际运行结果。未修改锁文件，未恢复旧 TS 领域实现/回退开关。

## 4. 最终集成合并记录

- 实现提交：`f663150`（feat(memory): consume consolidate/reflect jobs with host synthesis and queue retention）。
- 随后 `git merge integration/spec-67-rust-core`：集成 tip 已从基线 `326b9dc` 前进到 **`cc3e7f6`**（Merge branch 'g2-memory-eval-verify' into integration/spec-67-rust-core，含 g2-memory-eval-verify 的 evaluation/verification 与 g2-media-operator-policy）。
- 冲突仅在 3 个文件且均为两侧新增内容：`crates/dsh-copilot-memory-core/src/engine.rs`（imports、WriteCommand/WriteReply 变体、writer_loop 分支）、`crates/dsh-copilot-memory-core/src/napi_bridge.rs`（ports imports）、`packages/memory/src/adapters/napi-memory-module.ts`（NativeMethod 联合）。按“保留两侧能力”解决：我的 background jobs 方法与集成分支的 evaluation/verification 方法并存；未删除任何一侧功能。`pnpm-lock.yaml` 由集成合并带入（本票实现本身未改锁文件）。
- 合并后（同一 worktree）复跑：
  - `pnpm typecheck` → exit 0。
  - `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm --filter dsh-copilot-memory build` → exit 0；release addon 重建（4m30s），sqlite-vec staged。
  - `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` → exit 0；Node 合计 **106 条目全部 pass / 0 fail**：contracts 11、architecture 11、memory **34**（含本票 3 条 + 集成 evaluation/verification 1 条口径变化）、media 50。
  - `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` → exit 0；**33 个 test-result 块，合计 141 passed / 0 failed / 0 ignored**：contracts 6、memory-core **65**（含本票 `background_jobs` 4 条与集成分支新增 evaluation/verification 测试）、media-worker 70。
- 合并提交：`fbc8621`（Merge branch 'integration/spec-67-rust-core' into g2-memory-jobs）。
- 随后集成 tip 又前进到 **`5de0afa`**（Merge branch 'g2-acl-hooks'）：再次执行 `git merge integration/spec-67-rust-core`，无冲突自动合并（merge commit `766af37`）。该合并给 `MemoryEnvelopeBlockInput` 新增了 `media_ref` 字段；本票 `tests/background_jobs.rs` 的 envelope helper 补齐 `media_ref: None` 后复跑：
  - `pnpm typecheck` → exit 0；`CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm --filter dsh-copilot-memory build` → exit 0（release addon 5m12s）。
  - `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` → exit 0；Node 合计 **107 条目全部 pass / 0 fail**：contracts 11、architecture 11、memory **35**、media 50。
  - `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` → exit 0；**34 个 test-result 块，合计 145 passed / 0 failed / 0 ignored**：contracts 6、memory-core **69**（含本票 `background_jobs` 4 条与集成分支 acl-hooks/evaluation/verification 测试）、media-worker 70。
- 最终提交：测试修复（`media_ref: None`）+ 本节记录为分支 HEAD 上的一个小提交（哈希见最终报告）；lead 的集成点 `da82089` 若早于该提交，合入时需带上该修复（否则集成里的 memory-core cargo 测试会因新字段编译失败）。

## 5. 仍未达成 / 风险（不夸大）

- **仍无内置模型厂商/凭据/HTTP**：按 ADR-0015，`synthesize` 只是宿主显式端口；没有真实 DSH 模型链路、真实 provider 或网络调用测试（测试全部用宿主 port 替身）。未验证真实 DSH clean-profile/Electron 环境；仅本机 Node 26 win32-x64。
- **C-01 仍有大量未迁**：page refresh、observation 自动派生/合并到后台、评测/决策/召回信用/推广/验证/ACL 执行接线、world 自动写回等均不在本票范围；`memory_forget_request`/rollback 等仍显式 unsupported（见前序 follow-up 文档）。
- **consolidate 语义是派生摘要 artifact**：只写 `consolidation_artifacts`（摘要 + 输入引用），不生成页面刷新、不写新 candidate/active；模型综合只产生摘要文本，不产生结构化候选。reflect 后台也不写 candidate/active，仅派生 episode。若后续需要后台产生候选提案，需要单独设计治理路径（现有 `remember` candidate 治理可复用，但本票未做）。
- **模型失败重试次数有限**：生产 ingest 的 consolidate/reflect `max_attempts=2`（一次重试）；更持久失败最终 `failed` 且 `lastErrorCode=HOST_PORT_FAILED`。手动 Enqueue 的 maxAttempts 由调用方决定（既有队列语义）。
- **无模型时 pending capture 会累积**：设计上绝不 cap/丢弃仍活跃 envelope 的 pending capture；只报 `capturePendingRemaining` 计数，需宿主提供模型端口或 operator 手动 cancel。envelope 过期/缺失后由 background-retention 显式取消（reason 可观测）。
- **终态 job 行 TTL 到期会被删除**（7 天）：这是运营队列状态清理，不涉及 commitments/evidence/audit 表；删除后 List 不再看到这些 job 行（仅保留最后一次 summary 计数，不保留逐行历史）。
- **心跳只在 host 调度层**：TS pass 运行 handler 期间按 leaseMs/3 心跳；如果 handler 自身阻塞事件循环（不应发生，模型调用是异步的）则心跳无法发送。
- **未新增真实 DSH 数据迁移/性能基准**；旧 342 条测试未逐条等价迁移（H-05 仍未修复）；跨平台/Node 22.18/Electron/签名等（H-06/H-07）未验。
- **契约新增字段**：`MemoryReflectResult.mode/trigger` TS 联合类型扩为 `'explicit' | 'background'`；`MemoryMaintainAction` 新增 `'background-retention'`；golden DTO 版本仍为 v1 新增 samples（未 bump version）。其他消费者若穷举 mode 或 maintain action 需同步。
