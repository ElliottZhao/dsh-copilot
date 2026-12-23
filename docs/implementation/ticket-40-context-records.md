# 工单 #40（T03）— Context-rich MemoryRecord 与持久准入（版本化）

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 父 spec：#37《dsh-copilot-memory — 自递归记忆改进》
- 分支：`t37-t03-records`
- 日期：2026-12-22
- 状态：T03 验收内容已实现并测试；最终合并按集成线单一 v9→v10 migration 处理。

## 公开契约与接缝

- 类型：`ContextMemoryRecord`（对应 Spec 的版本化 `MemoryRecord`，保留旧 `MemoryRecord` 为 v1 commitment card）、只读 `MemoryUnitView`、`TaskState`、准入/修订/合并/审计结果类型，均由 `packages/memory/src/record-contracts.ts` 导出。
- `MemoryService` / `ctx.copilotMemory`：
  - `admitMemoryRecord(input, caller)`：context-rich 准入；可靠首次事实可直接入候选（不要求先观察到重复）；未知/混合类型只做未分类候选；进度语句只写 `TaskState`。
  - `reviseMemoryRecord(input, caller)`：同一 `logicalId` 追加不可变版本；`provenance.supersedes` 指向旧 `versionId`；`baseVersionId` 可做乐观并发检查；agent 不能更改/清除 `pinned`。
  - `mergeMemoryRecords(input, caller)`：至少两个同作用域来源；并集证据/适用条件与 `provenance.mergedFrom`；新旧来源版本始终可读；混合 kind 保持候选。
  - `getMemoryRecord` / `listMemoryRecords`：按 `logicalId`（默认最新）或不可变 `versionId` 读取；始终校验 host-resolved scope；`includeHistory` 返回全部版本。
  - `getMemoryUnitView` / `listMemoryUnitViews`：深冻结只读展示对象，派生 `kind`、标题、contextSummary、whyRememberedRef、lastOutcome 与 versionHistoryRefs；无写方法、无独立生命周期、不参与导出。
  - `listTaskStates`：进度状态的独立读取路径；不进长期账本、学习动态或导出。
  - `listMemoryRecordPrivacyAudit`：仅返回脱敏/阻断的内容无关审计字段。
  - `forgetMemoryRecord`：显式用户/宿主硬删除全部版本，写数值计数删除审计并重写插件自有导出/备份副本。
- 宿主接缝：`apply(ctx, config)` / `resolveMemoryConfig` 新增 `contentPolicy.secrets|pii: 'block'|'redact'`（默认均 `block`），经 `ctx.copilotMemory` 生效；未新增模型工具。

## 记录字段与版本链

- 字段：`logicalId/versionId/version/recordKind/memoryType/claim/scope/authorityClass/epistemicStatus/pinned/normativePriority/episodeRef/goalSpecRef/context/applicability/evidenceRefs/verificationRefs/outcomeRefs/evidenceTier/governance/validity/confidenceInterval/provenance/sensitivity/language/retentionPolicy/expiresAt/sourceEvidenceExpiresAt/contentHash/redactionState/recallEligible`。
- `context` 六项 `taskGoal/situation/trigger/beforeState/action/outcome` 全必填且非空；`evidenceRefs[]` 至少一条且必须引用同作用域现存 active 证据。
- `recordKind` 映射：`fact|decision|preference|constraint → commitment`，`procedure|rule|hypothesis → rule`，`prediction → prediction`；未知/混合或请求 kind 不匹配→`recordKind:null, evidenceTier:candidate` 且 `recallEligible:false`。
- `recallEligible = governance=active ∧ validity=current ∧ evidenceTier∈{provisional,established}`；展示投影 `MemoryUnitView` 独立于权威记录。`state/reflection/observation/page/profile` 永不混入 MemoryRecord。

## 持久准入、隐私与保留

- Durability：`explicitKeep ∨ (sourceTrust × expectedDecisionImpact × verifiability > τ)`（严格大于；τ 结构默认 `0.35`，可逐条覆盖；R0 后由配置冻结）。默认 sourceTrust 取自证据信任标签；host-verified 首次事实在无重复历史时可通过。低于阈值只返回丢弃评估、不写长期账本。
- Privacy：入域扫描 claim/context/applicability/evidence refs 等全部字符串内容。secret 与 PII（邮箱、手机号、身份证样式）按策略 `block` 或 `redact`；显式 `sensitivity:'secret'` 与引用 secret 证据始终阻断；`memory_record_privacy_audit` 只存字段路径/计数/策略版本，不存原值或匹配文本。
- TTL/保留：`candidate-14d`、`evidence-30d`、`session`、`indefinite` 均受 `expiresAt ≤ sourceEvidenceExpiresAt` 约束；源证据记录期与块 `validTo` 共同决定上限。`runRetention()` 追加清扫过期版本：清空 claim/context/applicability、标记 `validity/retentionStatus=expired`、保留 provenance/哈希元数据并使 `recallEligible=false`；TaskState 按自身任务 TTL 过期删除。`sensitivity/retention/expiresAt` 列覆盖 version 内容表与 task state 内容表。
- 删除/导出闭合：删除记录级联版本与关联隐私审计记录，写无内容计数审计；旧证据硬删除时级联清理引用它的 ContextMemoryRecord，信封删除在记录仍引用证据时以 `MEMORY_CONFLICT` 阻止；导出 v2 包含不可变全版本链、provenance 与脱敏状态，不导出 MemoryUnitView/TaskState/隐私审计；导入校验版本链连续性、provenance 引用、证据引用、context 完整性与秘密拦截，`formatVersion:1` 可升级导入，重复/悬空/畸形拒绝且整事务回滚。

## Schema（本地分支）

- 本地单 migration v10 (`records-schema.ts`)：`memory_records`、`memory_record_versions`、`memory_task_states`、`memory_record_privacy_audit`、`memory_record_deletion_audit` 及 scope/retention/索引。
- 与 T02 的 evaluation v10 合并时，集成分支最终保持**单一 v9→v10 migration**，由同一 v10 执行 `EVALUATION_SCHEMA_V10_SQL` 与 `RECORDS_SCHEMA_V10_SQL`，不产生 v11。

## 验证

- `pnpm --filter dsh-copilot-memory typecheck`
- `pnpm typecheck`
- `pnpm --filter dsh-copilot-memory test`（本分支 238 tests / 238 pass；含 `test/memory-records.test.mjs` 11 个 T03 验收测试）
- T03 测试仅走 `MemoryService` 公共方法、真实临时 SQLite、`ingestEnvelope` 公共证据路径与 `apply(ctx, config)` 宿主接缝，不读取私有表或私有函数。

