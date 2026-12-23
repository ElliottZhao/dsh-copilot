# 工单 #4 实现说明：承诺治理（候选门控、确认/拒绝/纠正与修订链）

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：已实现并完成真实 DSH 页面验证（2026-12-22，DSH 0.3.0-rc.4）
- 对应工单：GitHub #4；规格 #1
- 分支：`ticket/4-commitment-governance`；工作树：`dsh-copilot-worktrees/ticket-4`
- 相关代码：`packages/memory/src/{contracts,policy,ledger,service,tools,index}.ts`、`packages/memory/client.js`
- 相关测试：`packages/memory/test/commitment-governance.test.mjs`（新增）及既有 boot / lifecycle / memory-service / scope-identity / tools / client / skills 测试。

## 1. 公共契约变化

```ts
interface CommitmentProposal extends RememberInput {
  predicate?; policyVersion?; origin?; sourceTrust?; sensitivity?;
  evidence?: CommitmentEvidenceInput | CommitmentEvidenceInput[];
  derivation?; confidence?; entrenchment?; salience?;
  validFrom?; validTo?; reason?; attemptAutoActivate?;
}
service.proposeCommitment(input, caller): Promise<RememberResult>
service.reject(id, reason, caller, scope): Promise<MemoryMutationResult>
service.correct(id, { content, reason, ... }, caller, scope): Promise<MemoryMutationResult>
service.retract(id, reason, caller, scope): Promise<MemoryMutationResult>
service.archive(id, reason, caller, scope): Promise<MemoryMutationResult>
service.getAudit(id, caller, { scope, includeChain? }): Promise<MemoryAuditEntry[] | undefined>
service.getEvidence(evidenceId, caller, { scope }): Promise<MemoryEvidenceRef | undefined>
service.listPredicatePolicies(): PredicatePolicy[]
service.listPredicatePolicyVersions(predicate): PredicatePolicy[]
service.getPredicatePolicy(predicate, version?): PredicatePolicy | undefined
```

- `MemoryRecord` 新增：`predicate`、`policyId`、`sensitivity`、`retentionStatus`、`retentionPolicy`、`derivation`、`evidenceRefs`、`actionable`。`actionable` 仅在未过期且 `status === 'active'` 时为 `true`；候选/争议/历史状态永远不是正常行动依据。
- `MemoryEvidenceRef` 新增：`contentHash`、`sensitivity`、`retentionStatus`，并继续暴露 `sourceKind/sourceRef/sourceTrust/occurredAt/recordedAt/excerpt/scope`。
- `MemoryRevision` 新增：`policyId`、`decisionCode`、`details`；原有 `reason/actor/policyVersion/generatorVersion/at` 继续保留。
- `RememberResult.activation` 返回自动生效裁决（`outcome/activated/code/reasons/predicate/policyVersion`）；`MemoryMutationResult.previousRecord` 返回被纠正前的旧记录。
- `memory_remember` 工具契约不变：永远只产生候选，不能自动生效。

## 2. 承诺状态模型（7 状态）

| 状态 | 含义 | 是否正常读取/可行动 | 进入方式 |
|---|---|---|---|
| `candidate` | 尚未确认的主张 | 否（可见但 `actionable=false`，卡片明确标记 candidate） | 抽取/提议默认；自动生效被阻断；确认冲突降级 |
| `active` | 已确认或低风险用户直述自动生效的当前承诺 | **是**（`actionable=true`） | confirm、correct 产生的新版、通过门控的自动生效 |
| `disputed` | 与其它可见作用域 active 冲突，等待澄清 | 否 | 跨作用域冲突写入/确认；争议不会静默覆盖 |
| `superseded` | 被新版纠正取代 | 否（仅历史读取） | `correct` 将旧版标记 superseded 并写 `supersededById` |
| `retracted` | 用户撤回信任 | 否（仅历史读取） | `retract` |
| `archived` | 归档、不再当前 | 否（仅历史读取） | `archive` |
| `rejected` | 用户拒绝候选/争议 | 否（仅历史读取） | `reject` |

- 正常 `search`/`get` 不返回 `superseded/retracted/archived/rejected`；`includeHistory: true` 可读取并带 `flags.historical`。
- `confirm` 幂等；`reject` 仅允许 candidate/disputed；`correct` 允许 candidate/active/disputed；`retract` 允许 candidate/active/disputed；`archive` 允许除 rejected 外的当前/历史状态。非法转换返回 `MEMORY_INVALID_TRANSITION`。
- 所有状态转换写入不可变 `commitment_revisions`（单调 revision 序号、from/to、reason、actor、policyVersion、generatorVersion、at、policyId、decisionCode、details）。不提供修改或删除审计的 API。

## 3. 版本化受控谓词策略（`src/policy.ts`）

每个受控谓词声明并暴露：函数性/多值（`cardinality`）、时间语义（`timeSemantics`）、冲突政策（`conflictPolicy`）、保留政策（`retentionPolicy`）、是否允许模型推断（`allowInference`）、敏感级（`sensitivity`）、适用类型（`applicableKinds`）、自动生效资格（`autoActivation`/`lowRisk`）。

| 谓词 | 版本 | 函数性 | 时间语义 | 冲突政策 | 保留政策 | 允许推断 | 敏感级 | 适用类型 | 自动生效 |
|---|---|---|---|---|---|---|---|---|---|
| `project.package_manager` | v1 / v2（当前） | functional | state | authoritative-update | indefinite | false | normal | fact | v1 never；v2 explicit-low-risk-user-direct |
| `project.test_command` | v1 | functional | state | user-correction | indefinite | false | normal | constraint | explicit-low-risk-user-direct |
| `user.response_style` | v1 | multi | state | user-correction | indefinite | false | normal | preference | explicit-low-risk-user-direct |
| `user.working_language` | v1 | functional | state | authoritative-update | indefinite | false | normal | fact, preference | explicit-low-risk-user-direct |
| `project.architecture_decision` | v1 | multi | interval | dispute | indefinite | true | normal | decision | never |
| `user.inferred_preference` | v1 | multi | state | dispute | candidate-14d | true | private | preference | never |
| `task.prediction` | v1 | multi | event | dispute | candidate-14d | true | normal | fact | never |
| `user.contact_email` | v1 | functional | state | dispute | indefinite | false | private | fact | never |

- 记录与每条审计保存所用 `policyVersion`（谓词策略版本或默认 `memory-governance/v2`）与 `policyId`；无受控谓词记录标记 `memory.uncontrolled` / 默认治理策略。
- 策略注册表只读、带历史版本：`listPredicatePolicyVersions('project.package_manager')` 同时返回 v1/v2；`getPredicatePolicy(predicate, version?)` 可取旧版做裁决测试。
- 说明：本工单记录并暴露冲突/时间/保留政策；按谓词执行权威更新/时间区间/争议裁决由后续工单 #5 完成。当前跨作用域冲突检测保留 #3 的确定性探针，不静默覆盖。

## 4. 自动生效门控

`proposeCommitment` 默认产生候选；只有显式 `attemptAutoActivate: true` 才尝试自动生效，且必须**同时**满足：

1. 提供受控谓词且策略存在；记录所用策略版本（可指定 `policyVersion` 固定旧版）。
2. 策略 `autoActivation === 'explicit-low-risk-user-direct'` 且 `lowRisk === true`，且 `kind` 在 `applicableKinds` 内。
3. 来源为直接用户：`origin === 'user_direct'` 且 `sourceTrust === 'user_direct'`；模型推断/低可信来源被拒绝。
4. 至少一条关联证据（`evidence` 可新插入或引用已有同作用域 evidence），且证据可信度来自直接用户；缺证据拒绝。
5. 结论/证据敏感级均为 `normal`，策略敏感级为 `normal`；`private`/`secret` 不自动生效（`secret` 内容/敏感级直接拒绝落库）。
6. 内容不是问句、预测或推测性表述（确定性中英文模式，如 可能/预测/也许/maybe/probably）。

不满足时仍以 `candidate` 落库并在返回的 `activation` 中给出可解释原因；审计 revision 记录 `decisionCode: auto_activation_blocked` 与 `auto_activation_blocked:<codes>` 理由。稳定原因码：`predicate_required`、`unknown_predicate`、`policy_version_unknown`、`kind_not_allowed`、`policy_disallows_auto_activation`、`model_inference`、`inference_not_allowed`、`low_trust_source`、`missing_evidence`、`low_trust_evidence`、`sensitive_content`、`speculative_content`、`cross_scope_conflict`。

- `ingestTurn` 的自定义抽取草稿可带 `predicate/origin/sensitivity/attemptAutoActivate` 走同一门控；既有 `TracerDeterministicExtractor` 草稿不带谓词、不请求自动生效，继续产生 candidate，保持 #3 “自动捕获不自动升格”的约束。
- `rememberCandidate` / `memory_remember` 始终 candidate；只有显式 `confirm` 或 `correct` 才能让用户提交的候选生效。
- 自动生效记录 `userConfirmed=false`、`actionable=true`；`flags` 仍明确区分“用户确认”与“自动生效”。

## 5. 确认 / 拒绝 / 纠正 / 审计 / 证据

- `confirm`：candidate/disputed → active（跨作用域冲突仍阻止并降级 disputed）；`decisionCode: user_confirmed`。
- `reject`：candidate/disputed → rejected；`decisionCode: user_rejected`；幂等；active 等非法转换被拒绝。
- `correct`：
  - 新建一条同作用域、同 kind/predicate、`active`、`userConfirmed=true` 的记录；`supersedesId` 指向旧记录；新 evidence 为追加行（`user_correction`），并保留旧 evidence 链接（`commitment_evidence` relation=`prior`）。
  - 旧记录不物理改写内容/证据，只将 status 改为 `superseded`、写 `supersededById`，并追加一条 `candidate/active → superseded` 审计（reason `corrected_by_user: <理由>`）。
  - 新旧记录都可通过 `get(..., includeHistory:true)` 读取；`getAudit(id, caller, { scope, includeChain:true })` 沿 `supersedesId`/`supersededById` 返回完整审计链。
- `getAudit` 返回 `MemoryAuditEntry[]`（含 commitmentId、revision、from/to、reason、actor、policyVersion、generatorVersion、at、policyId、decisionCode、details）。
- 证据追加式不可变：没有更新/改写证据的服务 API；confirm/reject/correct/retract/archive 都不修改既有 evidence 行；`getEvidence` 可读 `occurredAt/recordedAt/sourceTrust/sensitivity/retentionStatus/contentHash/excerpt/scope`。测试比较纠正前后旧证据对象完全相等。

## 6. 账本 schema v3 迁移

`CURRENT_SCHEMA_VERSION = 3`，在 v2 基础上追加：

- `commitments` 新增 `predicate`、`policy_id`、`sensitivity`、`retention_status`、`retention_policy`、`derivation_json`；
- `commitment_revisions` 新增 `policy_id`、`decision_code`、`details_json`；
- 新增 `commitment_evidence(commitment_id, evidence_id, relation, linked_at)` 关联表，回填既有 `commitments.evidence_id` 为 `primary` 关联，并建 evidence 索引。

旧 v1/v2 账本按有序 migration 升级；既有记录读取时缺省字段有安全默认值（`sensitivity=normal`、`retention_status=active`、治理策略版本）。

## 7. 原生设置页审阅队列与可信 RPC

- Settings/Plugins 页（`packages/memory/client.js`）现在显示：来源证据（sourceKind/sourceRef/摘录/发生与捕获时间/证据可信度/敏感级/保留状态）、作用域、状态、`sourceTrust`、`confidence`、`entrenchment`、`salience`、谓词与策略版本、生成器版本、审计历史。
- 候选/争议记录提供 **确认 / 拒绝 / 纠正** 操作；纠正打开内联编辑区（新内容 + 理由），提交后页面立即显示新 active 与旧 superseded；操作成功/失败有状态提示。
- 可信本地 owner RPC（Typert Remote 标记 + client `$mount` 严格 codec）：`status`、`listMemories`、`listReviewQueue`、`getMemory`、`confirmMemory`、`rejectMemory`、`correctMemory`；`listReviewQueueForOwnerConsole` 仅返回 candidate/disputed，并带 revisions；`getMemoryForOwnerConsole` 带修订链。模型调用者仍只能走带 caller+scope 的服务方法。
- 现有 `remote.credentials` 凭据管理逻辑保持不变。

## 8. 测试与验收映射

`packages/memory/test/commitment-governance.test.mjs` 从公共契约（`ctx.copilotMemory` 服务、真实临时 SQLite）验证：

| 验收点 | 测试覆盖 |
|---|---|
| 7 状态覆盖且仅 active 可行动 | `all seven commitment statuses are represented and only active is actionable`；`reject and confirm…`；`correct…` |
| 版本化谓词策略字段齐全、记录保存策略版本 | `predicate policies are versioned…` 断言全部字段、v1/v2、记录 policyVersion/审计 |
| 低风险用户直述才可自动 active；推断/敏感/预测/缺证据/低可信被阻断并可解释 | `predicate policies are versioned…`；`turn ingestion keeps default drafts as candidates…` |
| confirm/reject 预期状态、不可变审计与历史 | `reject and confirm produce audited state transitions…`；`trusted review service and RPC methods…` |
| correct 新 active + 旧 superseded + 修订链/理由/来源证据/不物理改写 | `correct creates a new active record, supersedes the old one…` |
| 审计可经 MemoryService 读取含理由/策略版本/时间/生成器版本 | `reject and confirm…`；`correct…`（`getAudit(includeChain)`） |
| 证据追加式不可变、字段可读 | `correct…`（`getEvidence` 前后 deepEqual；occurred/recorded/sourceTrust/sensitivity/retentionStatus/contentHash） |
| 审阅 RPC/服务访问与 descriptor | `trusted review service and RPC methods…`；`client.test.mjs` 描述符/语言键断言 |
| 设置页操作真实可见 | 见下节真实 DSH 页面实测 |

## 9. 真实 DSH 页面验证证据

- 隔离 `DSH_HOME`：`D:/workspace/项目/dsh-copilot-implementation-notes/impl-t4-dsh-home`；干净 `clean` profile 由 web 模板初始化后安装 ticket-4 worktree 根 bundle；`--dump-config` 出现 `dsh-copilot-memory` 行；`--no-open --host 127.0.0.1 --port 0` 启动真实 Host（本次 58737）。
- 通过隔离 headless Chrome（CDP）打开原生 Plugins 页 → `DeepSeek Harness 副驾驶` → `副驾驶记忆`：页面显示 `账本就绪 · Schema 版本：3`；种子后显示 4 条记忆，逐条显示来源证据、作用域、状态、四个可信度维度、谓词/策略版本、审计历史与 确认/拒绝/纠正 按钮。
- 页面点击 **确认** `这个仓库的包管理器是 pnpm。` → 页面状态变为 `active`（`actionable=true`，revision `user_confirmed`）。
- 页面点击 **拒绝** `回答先给结论，再给证据。` → 页面状态变为 `rejected`（revision `user_rejected`）。
- 页面点击 **纠正** `测试命令：pnpm test` → 编辑区输入 `测试命令：pnpm run test` 与理由 → 页面出现新 `active` 记录（`supersedesId` 指向旧 id，user_confirmed）与旧 `superseded` 记录（`supersededById` 指向新 id，保留旧证据）。
- 真实 Host RPC 读回：`status` → `schemaVersion:3, counts:{active:3,candidate:0,total:5}, degraded:[]`；`listReviewQueue` 返回 0 条；`getMemory(oldId)` 显示 revision #1 candidate、#2 `user_correction`（reason `corrected_by_user: settings page correction test`、policyVersion、generatorVersion、at、details）。截图：`impl-t4-review-queue.png`（implementation-notes 目录）。
- 自动化测试：合并前 `pnpm --filter dsh-copilot-memory test` → 24 tests / 24 pass；合入集成分支最新 tip `c575f23`（含 #7 本地检索、#6 捕获生命周期）后 `pnpm test` → 39 tests / 39 pass，根 `pnpm build`、`pnpm typecheck` 通过。
- 合并兼容：保留 #7 的 `searchMemories` RPC/搜索 UI、FTS5 检索与证据卡 schema，并同时保留 #4 的 `listReviewQueue/getMemory/confirmMemory/rejectMemory/correctMemory` 与审阅 UI；`tools.ts` 证据卡同时包含 #7 的 assertedAt/validFrom/validTo/evidenceId 与 #4 的 actionable/predicate/policyVersion/retentionStatus；#7 检索过滤与 #4 状态转换（rejected/superseded/retracted/archived 历史过滤）通过回归测试。
- 合并后重新构建并启动同一 clean profile 的真实 Host（端口 58728）：页面显示 Schema 3、`搜索记忆`（FTS5 查询 `pnpm` 返回 2 张证据卡）与 `记忆审阅队列`（5 条记录，含 active/superseded/rejected），证据/作用域/可信度维度/审计历史仍可见；合并后截图 `impl-t4-review-queue-merged.png`。

## 10. 已知风险与边界

1. 本工单只实现确定性门控与审阅状态机；谓词级冲突裁决/时间区间/保留期清理/物理删除仍由 #5/#14 等后续工单完成。当前 `conflictPolicy/timeSemantics/retentionPolicy` 已被声明、记录并随策略版本可审计，但尚未全部执行。
2. 自动生效只覆盖 `user_direct` 直述 + 受控低风险谓词；自然语言判断采用确定性关键词/问句模式，可能漏判语义推断（例如隐晦猜测），保守地落为候选。
3. 自动生效记录 `userConfirmed=false`；设置页审阅队列仍会显示候选，只有 `actionable` 与状态区分可作为行动依据。
4. 设置页使用 `listMemories` 展示全部记录（含 active/superseded/rejected）以便操作结果可见；`listReviewQueue` RPC 单独提供仅 candidate/disputed 的队列。
5. 已合并集成分支 `c575f23`（含 #7/#6）并完成全量回归；后续集成若继续前进，需再次合并并回归。
