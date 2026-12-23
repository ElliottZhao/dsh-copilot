# dsh-copilot-memory

DeepSeek Harness 副驾驶的记忆子插件（Cordis 行 `dsh-copilot-memory`）。Issue #73 之后，记忆领域由进程内 **Rust napi-rs `MemoryCore`** 唯一实现并独占 SQLite/FTS5/vec0；TypeScript 只保留宿主适配器。

> **#79 最终验收（2026-12-24）**：win32-x64 release addon 在 Node 26.14.0 与 DSH Electron 44.11.5 / Node 24.22.3 下真实加载并完成 open/ingest/remember/recall；真实 DSH 0.3.0-rc.5 clean profile 实测了 turn 捕获（envelope + evidence 落库）、pre-step 召回注入与 `copilotMemory.status()`。完整证据、逐条达成/未达成与性能基线见 [Spec #67 最终验收报告](../../docs/acceptance/spec-67-final-acceptance.md)。

- **默认入口**：`src/index.ts` 的 `apply(ctx, config, runtimeOptions)` 打开唯一 `NapiMemoryModule`（`ctx.copilotMemoryModule`），注册 12 个工具名、生命周期、技能发布 outbox drain、保留期定时器与设置 remote 服务 `ctx.copilotMemory`。没有旧实现、没有回退开关。
- **领域接口**：`dsh-copilot-contracts/memory` 的 `MemoryModule`（ingest/recall/remember/govern/transfer/maintain）与 `MemoryAdministration`（status/query/review/manageSkills/manageControl/inspectAudit）。napi 适配器为 `src/adapters/napi-memory-module.ts` 与 `src/adapters/memory-admin.ts`。
- **数据**：插件自有账本 `$DSH_HOME/data/dsh-copilot-memory/memory.sqlite`（schema v10，WAL、短事务、有界读线程、取消/截止时间）。旧 v9/v10 账本原地升级由 Rust 迁移清单与冻结黄金测试覆盖；TS 不打开 SQLite，不导入 `node:sqlite`/`better-sqlite3`。`sqlite-vec@0.1.9` 仅作为构建期依赖由 `scripts/build-native.mjs` 暂存 `native/sqlite-vec/vec0` 给 Rust 加载。
- **宿主适配器**：
  - `adapters/host-context.ts`：从 live Agent/Session 派生 `Actor`/`CallCtx`（user/session/project/task 作用域、git common-dir 项目 id、子代理谱系）；工具 `scope` 只能收窄。
  - `adapters/memory-tools.ts`：参数校验 + `MemoryModule` 调用 + 渲染；`DomainError` 映射回 `MemoryError`（保留 v1 `MEMORY_*` 码并增加 `MEMORY_UNSUPPORTED` 等）。
  - `adapters/memory-lifecycle.ts`：`session/event` → 确定性 `session_log` envelope 摄入；`agent/pre-step` → 有界 recall 注入（同 turn 一次）；`subagent/start|end` → `govern record-task-experience`。
  - `adapters/memory-host-service.ts`：设置页 remote 方法名 → `MemoryAdministration/MemoryModule` 的转换层。
- **构建**：`pnpm --filter dsh-copilot-memory build`（tsc + cargo release 构建 addon 到 `native/dsh_copilot_memory_core.node`）。Windows 需要 Rust/MSVC；内存压力大时设置 `CARGO_BUILD_JOBS=2`，release 栈溢出时 `RUST_MIN_STACK=33554432`。
- **打包**：`native/` 不再有嵌套 `.gitignore`（它会令 pnpm/npm packlist 丢弃 `package.json#files` 明确列出的 addon 与 sqlite-vec）；构建产物只在根 `.gitignore` 忽略。`pnpm verify:package` 实际打包并断言 `native/dsh_copilot_memory_core.node` 与 `native/sqlite-vec/vec0.*` 在 tarball 内。
- **测试**：`pnpm --filter dsh-copilot-memory test` 运行真实 addon 的 core 契约测试（冻结旧账本迁移/召回黄金、governance/skill outbox、retention/transfer/background、retrieval/models 端口）与 `test/memory-host-switch.test.mjs` 宿主接线测试。旧 TS 领域实现的 400+ 条私有测试已随旧实现删除，未迁移为等价数量。

## 诚实的未完成项

完整清单见 [docs/architecture/memory-host-switch.md](../../docs/architecture/memory-host-switch.md)。摘要：

- 反思 episode、世界模型、observations/pages、实体/冲突、评测/决策/召回信用、推广政策/验证、团队 ACL/MediaRef/ops/控制面等旧 TS 领域**已删除但未迁入 Rust**；对应 6 个工具名仍注册但显式返回 `MEMORY_UNSUPPORTED`，设置页旧视图返回空/不支持。
- `MemoryModels` 端口存在但默认插件未构造 embedding/rerank/LLM 宿主适配器，也没有自动抽取/巩固/反思编排；默认只做本地 FTS+graph 检索，捕获只落信封/证据。
- `MemoryAdministration.manageControl`、deletion/policy/control 审计、`manageSkills forget`、forget target `record`/`task-data` 仍不支持；待处理 forget 请求无存储。
- 设置页 `client.js` 仍是旧 UI、未在真实 DSH 设置页人工验收（#79 只在真实 DSH 运行时调用了 `copilotMemory.status()`/remote 服务）；工具输出采用新 DTO 形状，并非 v1 逐字段等价。
- 真实 DSH clean profile 的最小链路已由 #79 实测（见报告）；真实设置页 UI、热重载/崩溃恢复/旧 UI 行为仍未验收。

## 开发命令

```sh
pnpm --filter dsh-copilot-contracts build
pnpm --filter dsh-copilot-memory build
pnpm --filter dsh-copilot-memory typecheck
pnpm --filter dsh-copilot-memory test
CARGO_BUILD_JOBS=2 pnpm test:cargo
```
