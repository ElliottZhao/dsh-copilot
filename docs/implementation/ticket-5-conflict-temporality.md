# 工单 #5 实现说明：冲突与时效（权威更新、disputed 争议与历史读取）

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：已实现并完成真实 DSH 设置页验证（2026-12-22，DSH 0.3.0-rc.4）
- 对应工单：GitHub #5；规格 #1
- 分支：`ticket/5-conflict-temporality`；工作树：`dsh-copilot-worktrees/ticket-5`
- 相关代码：`packages/memory/src/{contracts,conflicts,service,ledger,lifecycle,retrieval,filters,tools}.ts`、`packages/memory/client.js`
- 相关测试：`packages/memory/test/conflict-temporality.test.mjs`（新增）；并更新 `test/lifecycle.test.mjs`、`test/client.test.mjs`、`test/subagent-experience.test.mjs` 的“自动召回只注入 active”夹具。

## 1. 公共契约变化

```ts
type ConflictSourceClass = 'authoritative_tool' | 'user_direct' | 'low_trust' | 'other';
type ConflictAdjudicationDecision = 'authoritative_update' | 'dispute' | 'clarification_requested' | 'user_correction' | 'user_resolved_dispute' | 'cross_scope_dispute';

interface MemoryConflictParty { commitmentId; role: 'existing' | 'incoming'; status; kind; sourceTrust; sourceClass; excerpt; validFrom?; validTo?; assertedAt; recordedAt }
interface MemoryConflictAdjudication {
  id; scope; predicate?; policyId; policyVersion; conflictPolicy; decision; reason;
  parties: MemoryConflictParty[]; decidedAt; actor; clarificationRequested; reviewRequested;
  question?; winnerId?; loserIds?
}
```

- `MemoryRecord` 新增 `conflictAdjudications?: MemoryConflictAdjudication[]`（在加载了 revisions 的读取中从不可变修订推导）与 `flags.notYetValid`；`actionable` 仅在 active、未过期且 validFrom 已到时为 true。
- `RememberResult` / `MemoryMutationResult` 新增 `adjudication?: MemoryConflictAdjudication`；`RememberResult.conflict.code` 可为 `MEMORY_SCOPE_CONFLICT`（跨作用域）或 `MEMORY_CONFLICT`（同作用域争议）。
- `CommitmentProposal` / `MemoryCorrectionInput` 支持可选 `assertedAt`（ISO）；`MemorySearchQuery` 与 `get(id, caller, { scope, includeHistory?, asOf? })` 支持可选 `asOf`（ISO，按该时刻评估有效期与记录/断言时间）。
- 新增服务方法：
  - `listConflictAdjudications(caller, { scope, commitmentId?, limit? })`：作用域内可见的冲突裁决。
  - `listConflictAdjudicationsForOwnerConsole(limit?)`：可信本地 owner 控制面。
  - `retractForOwnerConsole(id, reason?)` 与 Remote `retractMemory(id, reason)`：设置页撤回。
- `memory_get` 卡片可选返回 `adjudications`，渲染冲突裁决摘要；`memory_search` 渲染 flags 时包含 `notYetValid`。

## 2. 来源优先级与冲突裁决（`src/conflicts.ts` + `service.adjudicateWrite`）

| 来源类别 | 识别（`sourceTrust` / `origin`，大小写不敏感） |
|---|---|
| `authoritative_tool` | `tool_observation`、`file_observation`、`tool_result`、`authoritative_tool`、`authoritative_observation`、`verified_tool_observation` 等明确工具/文件观察值 |
| `user_direct` | `user_direct` / `user` |
| `low_trust` | `model_inference`、`model_inferred`、`model_submitted`、`assistant_final`、`low_trust` 等；空来源保守视为低可信 |
| `other` | 其它未知来源（同样不能触发自动更新） |

- **权威工具更新**：同作用域、同 kind 的现有 active 冲突；传入来源为 `authoritative_tool`，谓词策略为 `timeSemantics=state`、`cardinality=functional`、`conflictPolicy=authoritative-update`；敏感级 normal；有至少一条且全部为权威工具来源的证据；内容非问句/推测；现有冲突记录全部为 active 且均不是 authoritative_tool（同级权威工具之间不互相覆盖）。结果：新记录 `active`，旧记录保持 `active`、内容不变、`validTo` 关闭为 `new.validFrom ?? now`（且不早于旧 `validFrom`、不延长旧 `validTo`），不设置 supersede 链、不把旧事实写成 false。审计写入 `decisionCode=authoritative_update` 与裁决。
- **低可信/模型推断冲突**：不自动生效；新记录 `disputed`，旧 active 不受影响（不关闭 validTo）；裁决 `decision=dispute`、`reviewRequested=true`。
- **同优先级冲突**（同为 user_direct，或同为 authoritative_tool 等）：新记录 `disputed`，裁决 `decision=clarification_requested`、`clarificationRequested=true`、`reviewRequested=true`、带 `question` 澄清问题；禁止 latest-wins。
- **无冲突的权威工具观察**：满足上述受控谓词/证据/敏感级条件时可直接形成 `active`（`decisionCode=authoritative_observation`）。
- **用户明确纠正**（`correct`）：新 active、`supersedesId` 指向旧记录、旧记录状态 `superseded` 且 `supersededById` 指回新记录；不关闭旧 `validTo`；新旧修订 `decisionCode=user_correction`；裁决 `decision=user_correction`，包含策略、理由、双方、时间。与时间变化的 update 在状态、supersede 字段、审计 `decisionCode` 和裁决 decision 上均可区分。
- **用户在设置页/服务确认 disputed**：显式确认视为用户解决争议：新记录 active、user_confirmed；同作用域冲突 active 的 `validTo` 在确认时刻关闭（旧记录仍为 active、之后 expired），审计 `decisionCode=user_resolved_dispute`；跨作用域冲突仍按 #3 保持 disputed 并阻止激活。
- **跨作用域冲突**：保留 #3 行为；新记录 disputed，`conflict.code=MEMORY_SCOPE_CONFLICT`，同时记录裁决 `decision=cross_scope_dispute`。

### 裁决记录

每条裁决包含：`policyId`（受控谓词或 `memory.governance`）、`policyVersion`、`conflictPolicy`（所用谓词冲突政策；无策略时保守记录 dispute）、`reason`、`parties`（冲突双方/多方：id、角色、状态、kind、sourceTrust、sourceClass、excerpt、validFrom/validTo、assertedAt/recordedAt）、`decidedAt`、`actor`、`clarificationRequested`、`reviewRequested`、`question`、`winnerId`/`loserIds`。

裁决不新增 SQLite 表/迁移：它保存在不可变 `commitment_revisions.details_json` 的 `adjudication` 字段中，旧/新记录对应修订共享同一裁决 id；读取时由 `toRecord`/`listConflictAdjudications` 从修订推导，符合“审计不可变、索引可重建”。本工单采集真实页面证据时（合并 #8 后）schema 为 v3；最终合并 #12 后账本 schema 为 v4（由 #12 的迁移引入，本工单无 schema 变化）。

## 3. 时间语义与查询

- `validFrom` 默认记录时间；`validTo` 可显式给出，权威更新会关闭旧记录的有效期。
- `assertedAt`：优先显式输入；否则取主证据的 `occurredAt`；否则为记录时刻。`recordedAt` 为写入账本的时钟时刻；`recordedAt` 与旧记录 `assertedAt` 均不随更新/纠正改写。`updatedAt` 随状态/有效期变更更新。
- 普通 `search`（含 #8 的 FTS/向量/图融合硬过滤）与 `get` 默认排除 `superseded/retracted/archived/rejected`、`validTo <= now` 与 `validFrom > now`；`includeHistory=true` 可返回并带 `flags.historical`、`expired` 或 `notYetValid`。`get` 默认同样执行有效期与记录/断言时间过滤。
- `asOf` 时点查询：有效期按 asOf 评估；`recordedAt <= asOf` 且 `assertedAt <= asOf` 为所有查询（含历史查询）的硬条件，因此不能读到尚未记录/尚未断言的内容。`filters.ts` 的共享硬过滤 SQL 已加入这两个条件，FTS、向量、图与 fallback 路径统一生效。
- `validFrom` / `validTo` / `assertedAt` / `recordedAt` 均在 `MemoryRecord`、`memory_search` 卡片、`memory_get` 与 owner RPC 中可读；设置页审阅卡新增“有效期 / 断言时间”行。

## 4. 自动召回只注入可行动的 active

`agent/pre-step` 的承诺检索传入 `statuses: ['active']`、`includeHistory: false`，并再次过滤 `card.actionable && card.status === 'active'`。candidate、disputed、已撤回/归档/取代以及过期/尚未生效的记录不再被自动注入；#12 的任务经验仍作为明确标注的历史候选层单独渲染（不是 active 承诺）。现有 lifecycle/subagent 测试夹具已改为先确认（`confirm`）再断言召回。

## 5. 设置页审阅与真实页面证据

- `packages/memory/client.js`：审阅列表对每个 disputed/candidate/active 显示状态、有效期/断言时间、来源证据、可信度维度、策略/修订；从 `conflictAdjudications` 渲染“冲突裁决”块（decision、policy@version、conflictPolicy、reason、时间、双方 id/角色/状态/sourceClass/trust/摘录、澄清问题与审阅请求）。
- 候选/争议提供 确认 / 拒绝 / 纠正 / 撤回；active 提供 撤回。`retractMemory` 走可信 owner Remote；撤回后状态变为 `retracted`，默认读取排除，历史读取保留审计与冲突裁决。
- 真实 DSH 验证（隔离 `DSH_HOME=D:/workspace/项目/dsh-copilot-implementation-notes/impl-t5-dsh-home`，clean profile 通过 `pnpm install` 链接本 worktree；`dsh --profile clean --dump-config` 包含 `dsh-copilot-memory` 行；真实 Host `--no-open --host 127.0.0.1 --port 0` 本次端口 49828，headless Chrome/CDP 操作）：
  - 打开 Plugins → DeepSeek Harness 副驾驶 → 副驾驶记忆：页面显示 `账本就绪 · Schema 版本：3`、`生效记忆：3 · 候选：1 · 总计：6`。
  - 种子记录：active old pnpm（project，`project.package_manager@2`）、同优先级 disputed npm（clarification_requested）、低可信 model_inferred disputed yarn（dispute）、candidate 偏好、active working_language、已过期 active（validTo 2025-02-01）。
  - 页面真实显示 disputed 记录的“冲突裁决”：策略 `project.package_manager@2`、冲突政策 `authoritative-update`、理由 `same_priority_conflict_requires_clarification`、双方 id/角色/状态/来源类别/摘录、时间、澄清问题与“已请求审阅”；也显示 active/expired 记录的有效期与断言时间。截图：`impl-t5-disputed-review.png`。
  - 真实页面点击 disputed npm 的“撤回” → DOM `data-memory-status` 变为 `retracted`；Host RPC `listReviewQueue` 不再返回该记录，`getMemory` 返回 `status=retracted`、`flags.historical=true` 及 `conflict_clarification_requested → user_retracted` 修订。
  - 真实页面点击剩余 disputed yarn 的“确认” → DOM 变为 `active` 且 `用户已确认`；Host RPC 读回旧 pnpm：仍 `status=active`、内容不变、`validTo=2026-12-22T04:57:15.519Z`、`flags.expired=true`、`flags.historical=true`，修订 #2 `active→active`、`decisionCode=user_resolved_dispute`、reason `user_confirmed_replacement: confirmed via settings page`；yarn 记录为 active。截图：`impl-t5-resolved-review.png`。
  - 页面/HTTP 控制台无 `slot entry crashed` 错误（设置页交互均正常刷新列表）。
  - 该轮真实页面证据采集于合入 #8（tip `81c27da`）后的状态；随后合并 #12（tip `47c5a39`）并重跑全部 64 项测试通过。
  - 最终合并 tip `47c5a39` 后再次启动真实 Host（端口 62940）与 headless Chrome 复核：页面显示 `账本就绪 · Schema 版本：4`、`生效记忆：4 · 候选：1 · 总计：6`，记录状态 `active, active, retracted, active, active, candidate`，页面仍包含“冲突裁决”“请求澄清”“撤回”文本与按钮；截图 `impl-t5-final-tip-page.png`。

## 6. 测试与验收映射

`packages/memory/test/conflict-temporality.test.mjs` 使用真实临时 SQLite 与注入的可变时钟（`new MemoryService(ledger, resolveMemoryConfig({}), { clock })`），全部从公共契约观察：

| 验收点 | 测试覆盖 |
|---|---|
| 权威工具新观察关闭旧 current-state 有效期并新增 active；旧记录保留有效区间、不写成 false | `authoritative tool observation updates a current-state predicate…`（旧 status=active、validTo=T2、content 不变、无 supersede、历史/默认读取行为、审计与裁决） |
| 模型推断/低可信与 active 冲突进入 disputed，不自动生效 | `model inference or low-trust claims conflicting with an active commitment…`（propose 与 rememberCandidate 两种路径） |
| 同优先级冲突保持 disputed 并产生澄清/审阅请求，禁止最新总赢 | `same-priority direct-user conflicts…`、`two authoritative tool observations at the same priority…`（clarificationRequested/question/reviewRequested；旧记录不变） |
| 用户明确纠正 revision + supersede，与时间 update 可区分 | `explicit user correction creates a revision and supersede chain…`（状态/supersede/validTo/审计 decisionCode/裁决） |
| 正常检索/读取排除 superseded/retracted/archived 与非当前有效期；显式历史带标注 | `normal reads exclude superseded, retracted, archived and non-current validity…`（search/get 当前与历史、expired/notYetValid、asOf、recordedAt/assertedAt 边界） |
| 每个冲突裁决记录策略、理由、双方与时间 | 各冲突测试断言 `adjudication` 的 policyId/policyVersion/conflictPolicy/reason/parties/decidedAt，以及 `getAudit().details.adjudication`、`listConflictAdjudications`、`MemoryRecord.conflictAdjudications` |
| 争议态在审阅列表可见可处理，设置页可观测 | 服务 `listForReview`/`listReviewQueueForOwnerConsole`；`client.test.mjs` 新增 disputed 裁决渲染与撤回 RPC 测试；真实页面证据见上 |
| validFrom/validTo、assertedAt/recordedAt 公共契约可读并在查询生效 | 全部时间测试（字段、asOf、硬过滤）；`filters.ts` 加入 recorded/asserted 边界 |
| 可控时钟确定性测试 | 本文件所有场景使用手动时钟；生命周期召回用固定过期/未来窗口测试 |
| 自动 pre-step 召回只注入 actionable active | `automatic pre-step recall injects only current actionable active memories…`；更新 lifecycle 与 #12 subagent 召回夹具先确认 active |

最终回归：合并集成分支最新 tip `47c5a39`（含 #4/#6/#7/#8/#12）后，`pnpm typecheck`、`pnpm build`、`pnpm test` 全部通过（64 tests / 64 pass）。

## 7. 风险与边界

1. 冲突检测仍是本地确定性 claim-key + 受控谓词函数性判断，不是语义矛盾推理；自然语言隐含冲突可能漏报，显式不同谓词/不同键的冲突可能不触发。
2. 来源优先级依赖调用方给出的 `sourceTrust`/`origin` 字符串；低可信默认保守进入 disputed。只有受控 state/functional/authoritative-update 谓词 + 全权威工具证据 + normal 敏感级 + 非推测内容才自动 update；其它情况一律需审阅。
3. 同为 authoritative_tool 的两个冲突观察视为同优先级，保持 disputed 并请求澄清，不按最新时间覆盖；需要用户确认或纠正解决。
4. 裁决保存在不可变修订 details JSON 中（本工单不新增 schema；最终合并 tip 的 schema v4 来自 #12），`listConflictAdjudications` 通过扫描修订重建；账本很大时该列表是 O(revisions)，后续如需分页索引可在独立迁移中派生。
5. `asOf` 的 recordedAt/assertedAt 硬过滤意味着在事件发生前无法读取未来才记录的承诺；这是有意的时间点语义。
6. 本工单不做物理删除、保留期清理、导出导入；这些仍由后续工单处理。自动召回只过滤承诺层，不改变 #12 任务经验作为明确标注历史候选的注入设计。