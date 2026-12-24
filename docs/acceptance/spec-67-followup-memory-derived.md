# Spec #67 跟进：反思 episode 与 observations/pages 部分迁入 Rust（C-01 部分）

- 日期：2026-12-24（Asia/Shanghai）
- 分支：`g-memory-reflection`（worktree `.agents/worktrees/g-memory-reflection`，基线 `integration/spec-67-rust-core` tip `47b2461`）
- 对应审查项：C-01 **仅部分补强**；H-03（默认 MemoryModels 抽取/embedding/rerank/后台编排）不在本范围。
- 结论：`memory_reflect`、`memory_list_observations`、`memory_get_observation`、`memory_page` 四个模型工具已从固定 `MEMORY_UNSUPPORTED` 改为真实 Rust 领域实现 + napi 适配；C-01 仍不能标记为已修复（其余记忆领域、自动反思/巩固后台、模型辅助综合仍未迁入）。

## 1. 范围与结构

| 位置 | 内容 |
|---|---|
| `packages/contracts/src/memory-derived.ts` | TS 侧 derived 契约：reflection/observation/page DTO、notice/版本常量、`MemoryDerivedModule`、`derived` 线协议请求/回复类型；新增子路径导出 `dsh-copilot-contracts/memory-derived` |
| `crates/dsh-copilot-contracts/src/memory_derived.rs` | 语言中立的同构 Rust DTO 与 `MemoryDerivedRequest` / `MemoryDerivedResult` |
| `crates/dsh-copilot-memory-core/src/derived/mod.rs` | 作用域收窄（只收窄、不扩权）、evidence 统计（非重复 evidence 数、独立来源、first/last seen、按 envelope 源区分独立来源）、读写分流入口 |
| `crates/dsh-copilot-memory-core/src/derived/reflection.rs` | 显式反思：Rust recall 检索 active 承诺 + 可选 page 引用 → 有界带引用 synthesis；low/mid/high 预算（2/4/8 条、480/1000/2400 字符）、limit/types 过滤；持久化 `reflection_episodes`（`trigger_ref`+`generator_version` 幂等、completed 命中缓存）；只写派生 episode，不写 evidence/active 承诺；无模型端口时诚实降级为 `llm-runtime-unavailable` 的确定性本地综合，不伪造 LLM 结果 |
| `crates/dsh-copilot-memory-core/src/derived/observations.rs` | 仅接受真实 raw evidence 的 observation 写入与校验（statement/evidence/quote 精确子串/contradiction/scope）；同 scope 同 statement 合并 evidence 与 quoteRefs；读取时按现存 evidence 重算展示统计并标记 `evidence_missing`；`rebuild` 修复统计/stale，`derive:true` 从重复 content_hash 的 evidence 派生聚合 observation |
| `crates/dsh-copilot-memory-core/src/derived/pages.rs` | page 创建/编辑（版本递增 + page_revisions 历史）、citation 必须指向现存 memory version、scope 授权；按 name/query/folder/scope/limit 查询并导出 Markdown；读取时实时判定 `expired` / `source_missing` 且不回写 |
| `crates/dsh-copilot-memory-core/src/engine.rs`、`napi_bridge.rs` | 最小追加：一个 `derived` 入口按请求是否只读分流到有界读池 / 串行写工作者；沿用 `validate_ctx`、取消 token、deadline 与错误编码 |
| `packages/memory/src/adapters/napi-memory-module.ts` | 实现 `MemoryDerivedModule`：host clock + id 分配（reflect/obs/page/pagerev），翻译 napi 回复；无 TS 领域规则 |
| `packages/memory/src/adapters/memory-tools.ts` | 四个工具改为真实参数校验/调用/渲染；`memory_list_entities` 与 `memory_forget_request` 仍显式 unsupported |
| `packages/contracts/src/ports.ts` | `ID_PREFIXES` 追加 `reflect`、`obs`、`page`、`pagerev` |

没有恢复任何旧 TS 领域实现、双实现或运行时回退开关；所有 SQL/领域判定只在 Rust。

## 2. 新增能力（真实行为）

1. **memory_reflect**：给定 query（必须使用宿主派生的 Actor 作用域，可显式收窄但不可扩权）在可见 scope 内检索 active 承诺，输出带 memoryId/versionId/evidenceId 引用的 synthesis、uncertainties、suggestedReads、budgetUsed 与 degraded 原因；同一触发键重放返回已持久化 episode。低预算示例：最多 2 条引用，synthesis 含派生字符预算，`usedChars` 等于实际字符数。
2. **memory_list_observations / memory_get_observation**：从 Rust 读池读取真实 observations 表；evidence 缺失时 live stale；`includeStale=false` 过滤；跨 scope 不可见（未授权 scope 过滤报错、按 id 读取不授权时 `found:false`）。
3. **memory_page**：读取 Rust 写入的 pages，返回 version/citations/editHistory/derived 标记与 Markdown；过期或引用 memory 版本缺失时实时 stale；跨 scope 不可见。
4. **内部/设置宿主可用的派生写接口**（经 `NapiMemoryModule` 的 `recordObservation`、`rebuildObservations`、`createPage`、`editPage`）：为上述读工具与后续巩固/设置能力提供真实 Rust 写入/重建接缝；本票未把它们注册为模型工具，也未接生产后台自动入队。

## 3. 测试与证据

- Rust 集成测试 `crates/dsh-copilot-memory-core/tests/derived.rs`（3 条，真实打开 SQLite + `MemoryEngine`）：
  - 反思：低预算上限/字符预算/引用真实 evidence/只读不新增 active/重放幂等/显式 limit/未知类型诚实降级/未授权 scope 拒绝/跨会话隔离/episode 行数；
  - observations：raw evidence 校验、quote 子串校验、statement 合并、独立来源计数、live stale、rebuild 修复、derive 聚合、scope 隔离；
  - pages：citations 校验、重复名拒绝、创建/编辑版本与历史、查询与 Markdown、过期与 source_missing live stale、scope 隔离。
- TS Cordis host-switch 测试 `packages/memory/test/memory-derived.test.mjs`（2 条，真实 napi addon + 默认插件）：
  - `memory_reflect` 通过工具从 `memory_remember`+confirm 的 active 承诺生成真实引用/episode，重放幂等并由 `node:sqlite` 只读检查落库行数；
  - `memory_list_observations`、`memory_get_observation`、`memory_page` 通过真实工具读取由 `Mounted.module` 的 Rust 派生写接口写入的 observation/page，覆盖编辑后 version=2、跨会话隔离、拒绝非法输入。
- 既有 `packages/memory/test/memory-host-switch.test.mjs` 的固定 `MEMORY_UNSUPPORTED` 断言改为仍不支持的 `memory_list_entities`（工具注册数量仍为 12）。
- 实际运行命令与结果见下节“最终复跑记录”。

## 4. 诚实剩余（仍未达成）

- **C-01 整体未修复**：world model、entities/conflicts、evaluation/decision/recall credit、promotion policy/autonomy/clarify、team ACL、MediaRef、ops/control plane、legacy views 等仍未迁入 Rust；`memory_list_entities`、`memory_forget_request` 仍 `MEMORY_UNSUPPORTED`；设置页未接入这些新读能力。
- **模型辅助反思未接**：本票的 `memory_reflect` 是旧实现无 LLM runtime 时的确定性本地综合等价路径；没有调用 host LLM 生成综合，也没有把反思/巩固入 background queue 或 concurrency/租约调度（属于 H-03 范围）。结果会显式带 `llm-runtime-unavailable` 与 `budgetUsed.outcome='skipped'`（无引用时为 `degraded`）。
- **page refresh / consolidation job**：未迁移 `requestPageRefresh`、consolidation job 队列与 page 自动刷新；`editPage` 只写版本，不调度刷新任务。
- **recall receipt / recall credit**：`recallEventId` 目前为 `null`；Rust 核心尚未实现旧 recall receipt 记账链路。
- **page 配置**：page 内容上限（4000 字符）与过期阈值（7 天）按旧默认常量内置于 Rust，未从宿主配置透传；旧配置项 `pageMaxContentChars`/`pageStaleAfterMs` 的定制值不会生效。
- **历史数据兼容**：页面 citations 兼容 `memory_record_versions` 与 `commitments`（versionId==memoryId）两种判定，但当前 Rust 写入的承诺没有填 `memory_record_versions`；只有当宿主/旧账本存在该表行时才能按 logical/version 引用。
- **未做真实 DSH packaging/Electron 重验**：只在 worktree 内 Node 26 与真实 addon/Cordis host-switch 层运行；未重跑真实 DSH profile 或跨平台。

## 5. 最终复跑记录

环境：Windows win32-x64，Niubash；Node `v26.14.0`（以实际命令输出为准）；pnpm 12.25.1；cargo/rustc 1.100.1；`CARGO_BUILD_JOBS=2`，`RUST_MIN_STACK=33554432`。

| 命令 | 结果 |
| --- | --- |
| `pnpm install --frozen-lockfile --offline --store-dir C:\Users\ellio\.dsh\pnpm-store\v11` | 通过；lockfile 未改 |
| `pnpm typecheck` | exit 0 |
| `pnpm test`（合并后） | exit 0；contracts 11、architecture 11、memory 24（既有 21 + 集成分支新增 1 + 本票 `memory-derived.test.mjs` 2）、media 40，全部 pass/0 fail |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo`（合并后） | exit 0；27 个 test-result，总计 **116 passed / 0 failed**（包含本票 `tests/derived.rs` 3 条；合并前本分支 26 个 test-result / 110 passed，集成分支带来其他补齐测试） |
| `cargo test --manifest-path crates/dsh-copilot-memory-core/Cargo.toml --offline --test derived` | 3 passed / 0 failed |
| `git merge integration/spec-67-rust-core` | 集成 tip 由 `47b2461` 前进至 `bd57dc8`；自动合并 memory-core/contracts/media 改动，仅 `packages/memory/src/adapters/napi-memory-module.ts` 一处冲突（`NativeMethod`/class implements），保留 derived 与 integration 的 `extractCandidates`/`capture`/`MemoryModelOrchestration` 后合并；冲突解决后上述 typecheck/test/test:cargo 均复跑 exit 0 |

说明：中途一次媒体 worker 并行构建出现 rustc 崩溃（`STATUS_STACK_BUFFER_OVERRUN`），以 `CARGO_BUILD_JOBS=1 RUST_MIN_STACK=33554432` 单独重试构建成功后，上述最终全量复跑均 exit 0；这是构建期瞬时失败，不是测试失败。未运行真实 DSH clean-profile/Electron 或跨平台矩阵；这些仍属未验证项。

说明：合并后在 worktree 内重新构建 release addon（`cargo build --release`，6m04s）再复跑；上表“合并后”两行为最终结果。
