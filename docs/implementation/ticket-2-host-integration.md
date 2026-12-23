# 工单 #2 实现说明：dsh-copilot-memory 宿主接入 tracer bullet

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：已实现并完成干净的 DSH profile 实测（2026-12-22，DSH 0.3.0-rc.4）
- 对应工单：GitHub #2；规格 #1
- 包：`packages/memory`（包名 `dsh-copilot-memory`）
- 根包：`dsh-copilot` 通过 `dependencies["dsh-copilot-memory"] = "workspace:*"` 与 `cordis.patch.yml` 暴露独立插件行；`src/index.ts` 仍是空 facade，不承载记忆实现。

## 交付结构

| 面 | 位置 | 说明 |
| --- | --- | --- |
| Host 插件入口 | `packages/memory/src/index.ts` | `apply(ctx, config)`；可选宿主服务通过 `ctx.inject([...])` 在服务实际可用时挂接，缺失时进入降级状态。 |
| 公共契约 | `packages/memory/src/contracts.ts`、`src/service.ts` | `ctx.copilotMemory`（`MemoryService`）：`rememberCandidate` / `search` / `get` / `listForReview` / `confirm` / 技能存储 / 状态 / `whenIdle` / 子代理配对。 |
| 账本 | `packages/memory/src/ledger.ts` | 单一 SQLite 文件 `$DSH_HOME/data/dsh-copilot-memory/memory.sqlite`，`PRAGMA user_version` + 有序 migration 入口 + `schema_meta`，WAL，外键开启。 |
| 抽取 | `packages/memory/src/extraction.ts` | 本工单的可替换 `MemoryExtractor` 接缝；tracer 使用确定性抽取，只读取成功 turn 的直接用户 `user/message`（`source.kind === 'user'`），排除注入、工具结果、系统提示、失败/取消 turn 与秘密模式。后续工单可在同一接缝接入宿主 LLM。 |
| 生命周期 | `packages/memory/src/lifecycle.ts` | `session/event` 仅做同步内存级按 `(sessionId, seq)` 幂等入队；仅 `turn/end` + `reason.kind === 'completed'` 调度后台任务（`setImmediate`），不写库、不阻塞 turn 收尾；`agent/pre-step` 在直接用户 turn 的首个 step 追加一次有界 `<memory_card>`；`subagent/start` 与 `subagent/end` 按 `runId` 配对；`session/disposed` 清缓存；卸载清理监听器、定时器、探针与数据库句柄。 |
| 工具 | `packages/memory/src/tools.ts` | `memory_search`、`memory_get`、`memory_remember` 均为 `host: 'independent'`；只读的两个 `isConcurrencySafe() === true`，写入工具为 `false`；参数 schema 有界且不含 scope/cwd；调用者作用域只从 `exec.agent` 的 Session 上下文解析。 |
| 技能提供方 | `packages/memory/src/skills.ts` | 唯一 provider `copilot-memory-skills`；默认 `modelInvocable: false, userInvocable: true`（未审核技能只可用户显式调用）；写入/删除技能后调用 `control.invalidate()`；随 fiber 卸载注销。 |
| 原生页面 | `packages/memory/client.js` | `settings.section` 条目 `copilot-memory`（Settings 导航可见；Plugins 页由 `dsh-copilot-memory` 行认领）；显示运行状态、账本 schema、技能提供方、SiliconFlow 凭据是否配置/来源/可写性，提供替换/清除；记忆列表可确认候选。 |
| 浏览器到宿主操作 | `src/service.ts` 的 Typert Remote 标记 + `client.js` 的 `ctx.remote.$mount` | 宿主通过 Gateway 的 SRC 标记发现 `copilotMemory/status`、`listMemories`、`confirmMemory`；客户端用同源 `$mount` 手写严格输入 codec 的 descriptor。该路径不依赖构建期 Typert generator。 |

## 数据与契约

- 文件位置由与 `dsh-home-paths` 一致的优先级解析：`DSH_HOME`（非空）否则 `~/.dsh`；不读取/写入 `ctx.storageDomain`，不启动 daemon 或 HTTP 监听。
- 账本表：`evidence`（追加式，按来源事件唯一）、`commitments`（kind / status / scope / evidence / 信任维度 / 有效期）、`commitment_revisions`（不可变修订与快照）、`extraction_runs`（turn 幂等键）、`memory_skills`。
- 候选在 `confirm` 前保持 `candidate`；确认写入 `active` + `user_confirmed` 与修订审计（reason/actor/时间/策略与生成器版本）。证据从不被结论改写。
- Secret 类内容（sk-/gh*/Bearer/private key/凭证赋值 等）写入被拒绝且不落库；日志与状态不包含原文或凭据明文。配置 `MemoryConfig` 只含非敏感行为开关与上限，没有 API key 字段。
- 默认路径常量：`data/dsh-copilot-memory/memory.sqlite`。

## 宿主接缝实测记录（DSH 0.3.0-rc.4）

1. **干净 profile 安装/启停/卸载**
   - 在测试自有 `DSH_HOME` 中用 `dsh --profile clean --from-default-profile web` 初始化 profile；`dsh plugin --profile clean add <worktree>` 安装根 bundle；`dsh --profile clean --dump-config` 解析出 `id: dsh-copilot` 与独立 `id: dsh-copilot-memory` 两行。
   - boot 真实 Host（`dsh --profile clean --no-open --host 127.0.0.1 --port 0`，OS 分配端口）成功；插件状态 `ready=true, degraded=[], schemaVersion=1, toolsRegistered=true, skillsProviderRegistered=true, provider=copilot-memory-skills`。
   - 第二个测试 profile：通过 profile 层 patch 将 `dsh-copilot-memory` 行 `disabled: true` 后根行保持启用；`dsh plugin --profile clean2 remove dsh-copilot` 后依赖与 bundle 选择被移除、行不再存在（仅留用户层对已无行的 override warning，是 profile 用户 patch 所有）。
2. **真实页面**：干净 Host 的启动 HTML `__DSH_BOOT__.entries` 包含 `dsh-copilot-memory` 客户端模块及其 inject 顺序；`plugins/??dsh-copilot-memory/client.js&rev=...` 返回 200（26KB 手写 browser half）。Lead 用隔离 headless Chrome 验证 Plugins 页出现根 bundle 与独立“副驾驶记忆”组件，打开原生设置页显示 schema 1、技能提供方、凭据已配置（env，可写）且不回显明文；页面确认候选后由我通过真实 Host RPC 读回 `active/userConfirmed=true`，账本修订审计为 `candidate -> active` reason `confirmed via settings page` actor `user`。
3. **真实 Host RPC**：`POST /api/copilotMemory/status`、`/api/copilotMemory/listMemories`、`/api/credentials/describe` 在干净 profile 上返回成功；说明 SRC 发现与手写客户端 descriptor 可用。Typert generator 不在 Desktop 运行时分发，因此本包不走生成物路径；这是需要记录的宿主约束。
4. **真实 AgentLoop（官方 `@deepseek-ai/dsh-agent-loop-testkit@0.3.0-rc.4` + `@deepseek-ai/dsh-llm` 假 adapter）**：
   - 真实 native tool registry 对 root Agent 可见三个 memory 工具；`host` 与 `isConcurrencySafe` 与契约一致；通过 `ctx.tools.execute` 的真实 tool pipeline 执行 `memory_search` 返回候选卡（canonical value + 模型可见文案）。
   - 真实 turn：直接用户陈述 -> 成功 `turn/end` 后后台抽取 1 条候选（`session:loop-agent#seq:5`）；下一次直接 turn 的 `agent/pre-step` 将 `<memory_card>` 写入真实 Session `user/message`（source `copilot-memory`, form `recall`），假 adapter 的下一次请求实际收到该卡；确认后读回 active 与两条修订。
   - preset 可见性（2026-12-22 真实 DSH 实测，替代原源码推断）：隔离 Web profile 经真实模型调用与 `request/header.tools` 记录验证——`standard` 暴露 `memory_search`/`memory_get`/`memory_remember`，真实调用 `memory_remember` 成功保存候选；`ptc` header 只有 `run_code`，真实 run_code 中 `tools.memory_search` 成功返回证据卡；`chat` header 仅 `web_fetch`/`web_search`（memory 工具隐藏）；本地 standard `subagent` 的 child header 暴露三者且真实 child `memory_search` 成功返回卡片。可重复脚本 `packages/memory/eval/verify-visibility.mjs` 与报告 `docs/implementation/ticket-2-real-visibility-evidence.json`。
5. **单测/集成断言**：`packages/memory` 下 `pnpm test` 11 项 node:test 全部通过（boot/降级/卸载释放/热重载重复注册防护、服务契约、secret 拒绝、工具 schema 与错误、技能 provider invalidate、pre-step 单次召回+保留 startsRequestSeries、session/event 幂等+成功 turn 后台抽取+失败 turn 排除、subagent 配对、client descriptor 契约）。根 `pnpm build`/`pnpm typecheck` 通过。

## 明确留待后续工单

- 中文 FTS5 检索、向量/图索引、rerank 与 embedding 凭据运行时解析（#7-#10）。
- 完整候选门控/谓词策略/冲突时效/纠正状态机（#4/#5）：本工单只实现 tracer 所需的 candidate -> active 确认与最小审计字段。
- 全量捕获生命周期（失败排除细化、compaction 巩固信号、恢复补扫、宿主 LLM 抽取路由）（#6）；本工单的确定性抽取隐藏在 `MemoryExtractor` 接缝后。
- 技能草稿生成/审核 UI 与子代理任务经验（#12/#13）；本工单只提供 provider 与 `upsertMemorySkill/removeMemorySkill` 基础原语。
- 完整设置页工作台（搜索、拒绝/纠正、暂停、删除、导出）（#7/#11/#14）；本工单页面覆盖 tracer 所需的凭据状态/替换/清除与候选确认。
- 真实浏览器深浅色视觉细节由 Lead 的隔离 headless Chrome 验证记录；本工单未记录任何 token 到文档或提交。
