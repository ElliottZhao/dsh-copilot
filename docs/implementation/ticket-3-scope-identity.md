# 工单 #3 实现说明：作用域与身份（user / project / task / session 严格隔离）

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：已实现（2026-12-22）；基于工单 #2 的宿主接入 tracer bullet。
- 对应工单：GitHub #3；规格 #1。
- 分支：`ticket/3-scope-identity`；工作树：`dsh-copilot-worktrees/ticket-3`。
- 相关代码：`packages/memory/src/{contracts,caller,service,ledger,tools,lifecycle,extraction,index}.ts`。
- 相关测试：`packages/memory/test/scope-identity.test.mjs`（新增）及既有 boot / lifecycle / memory-service / tools / client / skills 测试。

## 1. 公共契约变化

```ts
type MemoryScopeInput = MemoryScopeType | { type: MemoryScopeType; id?: string };
type MemoryScopeFilter = MemoryScopeInput | readonly MemoryScopeInput[];

interface RememberInput { content; kind; scope: MemoryScopeInput }            // scope 必填
interface MemorySearchQuery { query; scope: MemoryScopeFilter; ... }         // scope 必填
service.get(id, caller, { scope: MemoryScopeFilter, includeHistory? })       // scope 必填
service.listForReview({ scope: MemoryScopeFilter, limit?, statuses? }, caller)
service.confirm(id, reason, caller, scope: MemoryScopeFilter)
```

- **写入与读取的 scope 都是必填**：缺失、未知类型、空数组、显式 id 与宿主解析值不一致都产生稳定错误码；不会回退到“默认 user/project”。
- `scope` 可以是 `'user' | 'project' | 'session' | 'task'`，也可以是带 `id` 的对象。**具体 id 永远由宿主 caller 上下文解析**：对象中提供的 id 只用于校验，必须等于宿主解析值，否则 `MEMORY_SCOPE_INVALID`；模型无法凭字符串把作用域改成别人的项目、会话、任务或用户。
- 多作用域读取（数组）是“与调用者可见作用域的交集”：数组中当前宿主上下文不存在的类型会被跳过（例如没有 git 项目时跳过 `project`）；**单个**显式请求不存在的作用域返回 `MEMORY_SCOPE_UNAVAILABLE`，不会悄悄降级到 user。
- `MemoryRecord.evidence.scope` 暴露证据自身的必填作用域；证据表迁移到 schema v2 保存 `scope_type/scope_id`。

### 稳定错误码

| 错误码 | 触发条件 |
|---|---|
| `MEMORY_SCOPE_INVALID` | 缺少 scope、未知 scope 类型、空 scope 数组、scope id 与宿主解析值不一致、工具参数出现 `cwd/projectId/taskId/sessionId/userId/scopeId` 等身份覆盖字段 |
| `MEMORY_SCOPE_UNAVAILABLE` | 单个显式请求的作用域在当前宿主上下文不存在（无 git 项目时请求 project、无活动任务时请求 task 等） |
| `MEMORY_CONTEXT_UNAVAILABLE` | 工具/读取缺少 live Agent/Session 上下文，或取消 |
| `MEMORY_INVALID_INPUT` | 非法/缺失 kind、空 query、超长 id、非法 kinds/statuses、非法 limit |
| `MEMORY_SCOPE_CONFLICT` | 跨作用域冲突结果（`RememberResult.code` / `MemoryMutationResult.code` / `conflict.code`），不是静默覆盖 |
| `MEMORY_CONTENT_BLOCKED` | 疑似秘密/凭据内容被拒绝且不落库 |

错误消息只使用固定文案，不回显输入内容、scope id、cwd、kind 值或秘密原文；测试对含秘密内容的非法 kind/缺失字段做了 JSON 不含原文断言。

## 2. 宿主解析调用者身份（绝不信任模型自报）

`CallerScopeRuntime`（`src/caller.ts`）是工具与生命周期共享的唯一身份解析器：

- `userId = 'owner'`（DSH 单 owner 场景），`sessionId = session.id`。
- `cwd`：优先读取宿主可选 `workingDirectory.get(session)`（当前工作目录），缺失时回退 `session.header.cwd`；**不读取模型参数**。
- `projectId`：`resolveProjectId(cwd)`，见下一节。
- `taskId`：运行时任务谱系，见第 3 节。
- `isSubagent`：`header.origin === 'subagent'` 或 `delegationDepth > 0`。
- 工具 `memory_search` / `memory_get` / `memory_remember` 的参数只允许一个可选的 `scope` **类型枚举**作为收窄过滤器/选择器；schema 中不存在 `cwd`。execute 额外拒绝任何 `cwd/scopeId/scope_id/projectId/taskId/sessionId/userId/ownerId/host/agent` 字段以及含 `:` 的 scope 字符串（`MEMORY_SCOPE_INVALID`），并且不会把被拒绝的值写入任何记录。
- `memory_remember` 不传 scope 时的默认落点仍是既有宿主策略（preference/constraint → user；fact/decision → project 若存在，否则 session），仅用于**显式提交的候选**；自动捕获永远不使用该策略（见第 5 节）。

## 3. 项目身份：规范化 git common dir，worktree 共享

`resolveProjectId(cwd)` 从 cwd 向上查找 `.git`：

1. `.git` 是目录（主 checkout）→ 取该目录。
2. `.git` 是文件（linked worktree）→ 解析 `gitdir: ...`，再读其中的 `commondir`（例如 `../..`）得到主仓库的 common dir。
3. 对 common dir 做 `realpath`、统一 `/`、Windows 下转小写，再取 `sha256` 前 16 位 → `git-<16hex>`。

因此：

- 同一仓库的主 checkout、所有 linked worktrees、仓库任意子目录 cwd 得到同一个 `projectId`；
- 不同仓库得到不同 `projectId`；
- 更换 `workingDirectory`、worktree 路径或 Session 不改变项目身份；当前工作目录移动到另一个仓库时则解析为新项目；
- 不使用临时 Workspace UUID、单次 `SessionHeader.cwd` 或 worktree 路径作为键。测试用真实 `git init` + `git worktree add` 与 `workingDirectory` 替身验证。

## 4. 任务谱系（task scope）

- 一次**主代理直接用户 turn** 的任务 id 为 `${sessionId}:turn:${turn}`。
- `session/event` 的 `turn/start` 记录该会话当前 turn；`turn/end` 清理，使下一次独立用户 turn 成为新任务。`agent/pre-step` 也使用同一 `sessionId:turn` 任务 id。
- `subagent/start` 中 `local === true` 的本地 in-process 子代理按 `info.id`（child sessionId）与 `parentSessionId` 建立谱系映射：继承父任务 id；嵌套子代理沿父链继承；同一父任务下的兄弟 activation 共享同一 task scope。
- `local !== true` 的外部 ACP/Codex 等 run 不建立映射，不获得 task scope（也不自动获得其它记忆）。
- 不同 Session、不同 turn 的 task id 不同，互相不可见；task 记录不会因为换 Session 或换 turn 被召回。
- 运行期谱系在 `session/disposed` 与插件卸载时清理；持久化任务经验与跨重启恢复属于工单 #12/#6。

## 5. 作用域隔离矩阵与审阅

调用者可见作用域集合 `visibleScopesFor(caller)` 只包含：`user:<owner>`、当前 `project:<projectId>`（若可解析）、当前 `task:<taskId>`（若有活动任务/继承谱系）、当前 `session:<sessionId>`。任何记录只有在“作用域键属于可见集合 **且** 命中本次显式 scope 过滤器”时才可被搜索、按 id 读取、列出审阅或确认。

| 操作 | 服务方法 | 过滤执行点 |
|---|---|---|
| 写入候选 | `rememberCandidate` | 必填 scope；id 必须等于宿主解析值；不能写入外部作用域 |
| 检索 | `search` | 必填 scope；先按可见作用域与 scope 过滤器硬过滤，再评分/截断 |
| 按 id 读取 | `get` | 必填 scope；不可见或不在所请求 scope 时返回 `undefined`（不泄露存在性） |
| 审阅列表 | `listForReview` | 必填 scope；可选 statuses；只返回可见且命中的作用域 |
| 确认/状态转换 | `confirm` | 必填 caller + scope；越权/不匹配返回 `MEMORY_NOT_FOUND` |
| 自动召回 | `agent/pre-step` | 传 `visibleScopesFor(caller)`，只召回当前可见作用域 |

- **派生视图规则**：worktrees 共享同一 `project` id；本地子代理树共享同一 `task` id。除此之外没有跨项目、跨任务、跨 Session 的派生可见性。
- **Settings 本地 owner 控制面**：既有 Typert Remote `listMemories/confirmMemory` 保留给宿主 Settings 页面（可信本地 owner 控制面，不经模型工具暴露），内部走 `listForOwnerConsole/confirmForOwnerConsole`；模型/代理调用者只能走带 caller+scope 的服务方法。这样保留工单 #2 的真实设置页确认闭环，同时服务层读取/审阅契约仍强制作用域。
- `memory_remember` 仍只产生 `candidate`，不会自动 active。

## 6. 临时内容不自动升格

- 自动抽取器 `TracerDeterministicExtractor` 只产出 `session` 作用域草稿（会话生命周期内可见，使下一次直接 turn 仍可按工单 #2 tracer 闭环召回），不再根据 kind 自动写 project/user。
- `ingestTurn` 对任何自定义 extractor 传入的 `project`/`user` scopeType 都**强制夹回**临时作用域：有 taskId 用 `task`，否则用 `session`；不可能通过自动捕获创建 project/user 承诺。
- `confirm` 只改变同一记录的 status（candidate→active），不会复制/提升到更宽作用域；测试断言确认后 user/project 搜索仍为 0。
- 向 project/user 写入只能由宿主以显式 `scope` 调用的写入路径（例如用户明确提交的候选或未来工单的显式晋升）完成。

## 7. 跨作用域冲突（显式、不覆盖、可按状态/历史检索）

- 冲突探针 `claimKeyForContent` 在本地做确定性规范化（NFKC、小写、空白折叠、去尾部标点），从 `键: 值`、`键=值`、`键是值/键 is 值`、`X 使用 Y` 提取 `{key, value}`；无法结构化时 key=value=规范化全文（此时不会和不同内容误报冲突）。
- 当同一 `kind` 的另一个**可见**作用域中存在 `active` 或 `disputed` 记录，且 key 相同、value 不同，则视为跨作用域冲突。
- 新写入候选：不覆盖旧记录；新记录以 `disputed` 状态落库，`RememberResult` 返回 `accepted:true, code:'MEMORY_SCOPE_CONFLICT'` 与可解释的 `conflict: { code, reason, conflictingIds, conflictingScopes, resolution:'stored_as_disputed' }`。
- 确认时冲突：不激活；记录转为 `disputed` 并写修订审计 `cross_scope_conflict_on_confirm`，返回 `{ ok:false, code:'MEMORY_SCOPE_CONFLICT', conflict }`。
- 冲突双方都保留：旧记录内容/状态不变（测试验证），新记录可用 `search({ statuses:['disputed'], includeHistory:true, scope })`、`get`、`listForReview({ statuses:['disputed'] })` 按状态/历史检索。
- 只比较调用者可见的作用域，避免把别的项目/会话的存在性泄露给当前调用者；不可见作用域的冲突不参与判定。
- 冲突结果与状态转换在账本中保留（`disputed` + revision），未做静默覆盖或 last-write-wins。

## 8. 账本 schema v2 迁移

`CURRENT_SCHEMA_VERSION = 2`，新增有序迁移：

- `evidence` 增加 `scope_type TEXT NOT NULL DEFAULT 'session'`、`scope_id TEXT NOT NULL DEFAULT ''` 与索引 `idx_evidence_scope`；
- 旧 v1 行回填：优先取关联 commitment 的 scope；否则有 `source_session_id` 归入 session，再否则归入 `user:owner`；
- 所有新写入的 evidence 必须带解析后的 scope；`MemoryRecord.evidence.scope` 可观察。

## 9. 测试与验收映射

新增 `packages/memory/test/scope-identity.test.mjs` 全部从公共契约观察（`ctx.copilotMemory` 服务、注册工具、`ctx.emit('session/event' | 'subagent/start')`、`agent/pre-step`、真实临时 SQLite 与真实 git worktree）：

| 验收点 | 测试覆盖 |
|---|---|
| scope 必填 / 身份来自宿主 / 模型不能覆盖 | “MemoryService requires explicit host-resolved scope…”、“host working directory and live task lineage… model-supplied cwd/scope cannot override it” |
| 四类作用域写/检索/读取/审阅/确认一致隔离 | “user, project, task and session scopes are strictly isolated across write, search, get, review and confirm” |
| 同 git 项目 worktrees 共享；cwd/worktree/session 不改变身份 | “project identity is canonical across git worktrees, cwd and sessions” + workingDirectory 测试 |
| 不同项目/task/session 互相不可见 | 隔离矩阵测试、任务谱系测试（下一 turn 不可见、不同 session 不可见、external 不继承） |
| 临时 session/task 不自动升格 | “automatic capture stays temporary and never auto-promotes into project or user commitments” |
| 跨作用域冲突显式、不覆盖、按状态/历史检索 | “cross-scope conflicts are explicit, never overwrite, and stay searchable by status and history” |
| 非法/缺失 scope/kind 稳定错误码且不泄露敏感原文 | 缺失/非法 scope、伪造 id、不可用 scope、非法/缺失 kind + secret 内容断言 |
| 既有测试保持 | boot/lifecycle/memory-service/tools/client/skills 测试按新 scope 必填契约更新并继续通过 |

## 10. 设计决定与已知风险

1. **冲突检测是工单 #3 的确定性最小实现**：基于本地 claim key 探针，不是完整谓词策略；完整函数性/多值/时间/来源优先级冲突由工单 #4/#5 接管。自然语言语义冲突仍可能漏报/误报，需后续谓词策略与评测覆盖。
2. **任务谱系为运行时状态**：由 `session/event` 与 `subagent/start` 驱动；跨重启/恢复的持久任务经验与幂等沉淀留给 #12/#6。
3. **自动捕获默认 session 作用域**：保持同会话下一次直接 turn 可召回（工单 #2 tracer 闭环），同时绝不自动升格到 project/user；task 作用域用于显式任务谱系写入与后续任务经验。
4. **Settings 页面 Remote 是本地 owner 控制面**：保留工单 #2 的页面确认能力；模型工具与 `MemoryService` 带 caller/scope 的读取/审阅/确认契约严格隔离。后续 #4/#7 可把审阅页升级为按作用域过滤的完整工作台。
5. **项目身份按 git common dir**：同一仓库的 worktrees/子目录共享；同一 remote 的不同 clone 不共享（避免跨 fork/凭据边界意外共享）。若产品需要按 remote 合并，应另行决策。
6. **工作目录服务可选**：缺失 `workingDirectory` 时回退 `session.header.cwd` 并保持降级语义；宿主 `workingDirectory.get(session)` 优先，符合公开接缝。
7. **旧 v1 evidence 回填**：无法确定原作用域的旧证据按关联 commitment / source_session_id / user:owner 回填；不影响既有候选/承诺的可读性。

## 11. 验证命令与结果

- `pnpm --filter dsh-copilot-memory test` → 18 tests / 18 pass（含新增 7 个 scope-identity 场景）。
- `pnpm typecheck`（根）→ pass；`pnpm build`（根）→ pass；`pnpm test`（根）→ pass。
- 真实 git worktree 测试使用临时目录中的 `git init` / `git worktree add --detach`，不访问网络、不写宿主安装或其它工作树。
