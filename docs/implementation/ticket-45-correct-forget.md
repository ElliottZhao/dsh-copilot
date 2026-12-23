# 工单 #45（T08）— 纠正/撤回/遗忘请求与权限级联

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 父 spec：#37《dsh-copilot-memory — 自递归记忆改进：过程评价、召回归因与零审批晋升》
- 分支：`t37-t08-correct-forget`（基于集成分支 `spec-37-self-recursive-memory` 的 757136f；已合并 T10 ec5fe3f 与 T07 c95f597）
- 日期：2026-12-23
- 状态：T08 验收内容已实现并测试；未 push，未关闭 issue/改标签。
- 迁移：沿用单一 v9→v10（`CURRENT_SCHEMA_VERSION=10`，未新增 v11）。T08 DDL 在独立模块 `correct-forget-schema.ts` 导出 `CORRECT_FORGET_SCHEMA_V10_SQL`，追加到 `ledger.ts` 现有 version 10 的 sql（与 T02/T03/T04/T05/T06/T07/T09/T10 的 DDL 并列）。

## 公开契约与接缝

- 类型/常量：`packages/memory/src/correct-forget-contracts.ts`，经包入口 `index.ts` 导出：`MEMORY_CORRECTION_POLICY_VERSION` / `MEMORY_CORRECTION_GENERATOR_VERSION` / `MEMORY_CORRECTION_NOTICE` / `MEMORY_FORGET_REQUEST_NOTICE`、`MEMORY_EXPORT_V2_WHITELIST`、`MEMORY_EXPORT_V2_DERIVED_EXCLUSIONS`，以及 `MemoryCorrectionProposal*`、`MemoryForgetRequest*`、`MemoryCascadeAudit*`、`MemoryRecordDeletionAudit*` 类型。
- `MemoryService` / `ctx.copilotMemory` 新增公共 API：
  - 提案：`memoryCorrect(input, caller)`、`memoryRetract(input, caller)`（actor=agent 提案）；`userCorrectMemoryRecord`、`userRetractMemoryRecord`、`hostCorrectMemoryRecord`、`hostRetractMemoryRecord`（显式用户/宿主高权路径）。
  - 读回（均按 caller 可见 scope 过滤，越权返回空/undefined）：`listMemoryCorrectionProposals(caller, filter?)`、`getMemoryCorrectionProposal(id, caller)`、`listMemoryForgetRequests(caller, filter?)`、`getMemoryForgetRequest(id, caller)`、`listMemoryCascadeAudits(caller, filter?)`、`listMemoryRecordDeletionAudits(caller, filter?)`。
  - 遗忘边界：`memoryForgetRequest(input, caller)`（只写 pending 请求）、`memoryForget(input, caller)`（模型硬删除尝试，恒被拒、只留请求）、`releaseMemoryForgetRequest(requestId, actor)`（owner/host/user 才可解除并执行级联）、`rejectMemoryForgetRequest(requestId, actor, reason?)`。
  - 任务/会话级联：`deleteTaskData(taskId, caller)`、`deleteSessionData(sessionId, caller)`。
  - 既有 `forgetMemoryRecord(ref, reason, caller, scope?)`：作为用户/宿主硬删除路径，现在执行全量 T08 级联并返回级联计数。
- 模型工具（`apply(ctx, config)` 工具接缝）：新增 `memory_correct`、`memory_retract`、`memory_forget_request` 与 `memory_forget`（后者的模型调用恒被拒并只留请求）；输出 JSON schema 由 `@deepseek-ai/dsh-tools` 校验。工具文案/渲染无确认/审批问句。
- 复用既有合同，未造重复表：`promotion_evidence`（T06）、`policy_decisions`（扩展 kind `correction`/`retraction`）、`recall_attributions`/`memory_credit`/`memory_use`/`decision_runs`/`calibration_state`（T04/T09）、`reflection_episodes`（T05）、`pages`/`observations`（T10）、`verification_*`（T07）、`ContextMemoryRecord`（T03）；未新增 v11、未重造 inference_costs / eval_jobs / credit/reflection/policy engine 的第二条写路径。

## 纠正/撤回提案（memory_correct / memory_retract）

- 输入：`memoryCorrect({ id, content?, claim?, kind?/memoryType?, validity?, evidenceRefs?, reason, scope? })`；`memoryRetract({ id, evidenceRefs?, reason, scope? })`。`id` 可为 logicalId 或 versionId；未知/越权统一返回 `MEMORY_NOT_FOUND`，不泄露 cross-scope 存在性。非法输入返回 `MEMORY_INVALID_INPUT`。
- agent 提案必须带至少一个同 scope 存在且未过期的 evidenceRef，否则 status=`rejected`，decisionCode：`correction_rejected_evidence_required` / `correction_rejected_evidence_invalid`，原文不变。无变化为 `correction_rejected_no_change`。
- pinned 或 authorityClass∈{user_preference,user_directive,host_policy} 的记录：agent 提案得 `correction_rejected_protected`，不改 tier/governance/validity/claim；user/host 路径可改（高权）。
- 裁决由确定性 policy engine 执行：通过时写新的不可变版本（`memory_record_versions` version+1、`latest_version_id` 更新、`provenance.actor='policy_engine'`、`generatorVersion` 为 correction 常量、`supersedes=[旧 versionId]`），原文版本从不被 UPDATE。版本写入复制上下文/证据/置信区间/敏感度/保留策略；retract 将新版本 `governance='retired'`、`validity='invalidated'`，`recallEligible=false`。
- 每次提案（包括拒绝）写 `memory_correction_proposals` 审计行（id、logical_id、base_version_id、request_kind、proposed_claim/memory_type/validity、evidence_refs、reason、requested_by、status、decision_code、decision_reason、result_version_id、scope、sensitivity、retention_policy、created_at、decided_at）并返回结果。同步写 `policy_decisions`（kind=correction|retraction，from/to version、tier、governance、validity、evidenceRefs、reason、pinnedProtected）。
- decisionCodes：`correction_applied` / `retraction_applied` / `correction_rejected_*` / `retraction_rejected_invalid`。
- 用户自然纠正：`userCorrectMemoryRecord` / `userRetractMemoryRecord` 以 requested_by='user' 走同一裁决，无需额外 evidence；不会因证据不足被拒，也不被 pinned 保护阻挡。工具层不做用户调用（用户/宿主经公共 MemoryService 或控制面调用）。

## 遗忘请求与权限边界

- `memoryForgetRequest({ id, reason })`：只在 `memory_forget_requests` 写 pending 行（同 logicalId 已有 pending 时复用，created=false）；不删除任何数据/不执行任何 cascade；未知/越权返回 `MEMORY_NOT_FOUND`。
- `memoryForget({ id, reason })`：面向模型的硬删除尝试恒返回 `{ ok:false, denied:true, code:'MEMORY_FORGET_REQUIRES_OWNER_OR_HOST' }`，并留下同一 pending request；工具 `memory_forget` 同样拒绝。没有任何模型工具会执行级联。
- `releaseMemoryForgetRequest(requestId, actor)`：仅 actor∈{owner,host,user} 可解除；agent 得 `MEMORY_FORGET_REQUIRES_OWNER_OR_HOST`；rejected 再释放得 `MEMORY_INVALID_TRANSITION`；pending→released 后执行 hard delete + 级联，request 记 releasedBy/releasedAt/resultCounts。
- `rejectMemoryForgetRequest` 将 pending→rejected（不删除）。
- 所有读回 API 按 caller 可见 scope 过滤（跨 scope proposal/request 不可见）。

## 遗忘级联（本票触及记录）

`forgetMemoryRecord` / owner release 的硬删除（同一 SQLite 事务）：
1. 删除该 logicalId 的全部 `memory_record_versions`、`memory_records` 与 `memory_record_privacy_audit`（record_ref）。
2. 级联删除（numeric counters）：`recall_attributions`、`memory_credit`、`memory_use`、`promotion_evidence`、`policy_decisions`、`memory_correction_proposals`、`counterfactual_runs`（target_memory_version∈versions）。
3. `decision_runs`：通过 `recall_events.injected_json` 找到含该 logicalId/versionId 的 receipt，删除其校准样本；`rebuildCalibrationStates` 从剩余 decision_runs 重建派生 calibration_state。
4. `pages`：citations 含该 logicalId/versionId 的页标 stale=1、stale_reason='source_deleted'（不生成/覆盖用户编辑内容）。
5. `observations`：evidenceIds 与版本 evidenceRefs 相交的观察标 stale=1、stale_reason='source_deleted'。
6. T07 host-verification 的 validation_contracts / verification_skill_dependencies / verification_revalidations / verification_audit_events（logical_id）与 target_refs 指向该 memory 的 verification_runs 一并清除。
7. 保留且不清除：其它 logicalId 的记录/归因/信用/页/观察/验证、原始 evidence、recall_events（只含 id/hash/计数的回执）、pending/released 的 forget request（审计）。不删 `commitments`/其他表。
8. 仅留无内容数字审计：`memory_record_deletion_audit.counts_json` 含 `{records, versions, ...非零级联计数}`；另有 `memory_cascade_audits`（仅数字 counts/errorCode/ids/time，无 claim/excerpt/reason）。既有 T03 测试期望的 `{records, versions}` 形状保持不变：计数为 0 的级联键不写入。
9. 失败可见：级联/删除抛错时事务回滚；`forgetMemoryRecord` 返回 `{ ok:false, code:'MEMORY_CASCADE_DELETE_FAILED', warnings:[code] }` 并写 `memory_cascade_audits.outcome='failed', error_code`（不假装完成）；重试成功才 deleted=true。

## delete task/session 级联

- `deleteTaskData(taskId, caller)` / `deleteSessionData(sessionId, caller)`：仅当 caller 可见相应 task/session scope 才执行，否则 `MEMORY_NOT_FOUND`（不泄露存在性）。只删评价/派生/任务临时数据，不删持久 `memory_records`/`commitments`/`evidence`。
- 删除计数（按表名，返回 counts + 写 `memory_cascade_audits` outcome='deleted'，auditKind 为 task_delete/session_delete）：progress_states、step_assessments、trajectory_assessments、strategy_assessments、task_outcomes、evaluation_runs、eval_jobs、inference_costs、recall_events、memory_use、recall_attributions、reflection_episodes、decision_runs、memory_task_states、goal_specs、memory_credit、counterfactual_runs、observations、promotion_evidence、task_experiences、verification_runs（以及 T12 未来出现时的 world_experiments/world_rules/world_predictions 表存在才删）。session 删除先按 session_id 删，并收集该 session 关联 task_id 再按 task_id 删 task-only 表（counterfactual_runs 等）。
- 清理后用公共读回验证：`getTaskEvaluation(taskId)` 的 trajectory/steps/progress/runs/evalJobs/goals 为空；`listReflectionEpisodes`/`listCounterfactualRuns`/`listDecisionRuns`/`listRecallReceipts`/`listMemoryUses`/`listRecallAttributions`/`listMemoryCredits`/`listObservations`/`listTaskStates` 无残留。
- 失败/部分失败：全部删除在一个 SQLite 事务；任一语句失败→整体回滚（数据仍在）并返回 `{ ok:false, code:'MEMORY_CASCADE_DELETE_FAILED', errorCode, warnings }`，另写 outcome='failed' 的数字审计；成功重试后 deleted=true。注入的 SQLite trigger 回归测试覆盖。

## sensitivity / retention / 导出 v2 白名单

- 三个新表均带 scope_type/scope_id/task_id/created_at，内容列带 sensitivity（默认 normal）与 retention_policy（默认 evidence-30d）。correction proposal 复制目标记录的 sensitivity/retentionPolicy；新版本沿用原记录 sensitivity/retentionPolicy（测试 private+indefinite 保留）。
- 导出 v2：不把派生视图/状态（pages、page_revisions、observations、calibration_state、memory_meta、taskStates、memoryUnitViews、memoryCorrectionProposals 等）写入 payload；`MEMORY_EXPORT_V2_WHITELIST` 列出唯一允许的顶层字段并在测试中逐 key 校验。已遗忘的 memoryRecords 从导出消失（既有 T03 rewrite 机制）；旧的不可变版本仍可作为历史导出（纠正场景）。
- 全量 CAP-14（PII/secret 入站、所有新表 TTL sweep、v2 导入新数组、v9→v10 整库迁移与旧导入拒绝）由 T17 统一验收；本票只覆盖纠正/遗忘路径触及记录及其回归。

## 权限/越权的其它约束

- 所有 mutation 需要 caller 身份；cross-scope target = `MEMORY_NOT_FOUND`；proposal/request/audit 列表读回按 caller 可见 scope 过滤。
- 用户/宿主的纠正、撤回、忘掉与（既有）暂停配置为高权：用户纠正无需 evidence 且不受 pinned 阻挡；config 暂停（`captureEnabled:false`/`recallEnabled:false`）仍由 `getStatus().automation` 报告 paused 且不删除任何记忆。五视图控制面的 `applyMemoryControl` 属于 T14，本票未实现。

## 验证

- `pnpm --filter dsh-copilot-memory typecheck` 通过
- `pnpm typecheck` 通过
- `pnpm --filter dsh-copilot-memory test`：332 tests / 332 pass（T08 新增 `test/correct-forget.test.mjs` 16 个测试；并更新 boot/ops-recovery/session-log-envelope/memory-envelope* 中既有工具清单断言以包含 4 个新的模型工具）。
- 全量测试曾出现一次 learning-loop eval 子进程瞬态 exit 134；隔离重跑与全量重跑均 9/9 与 332/332 通过（伪失败）。
- 新增测试仅经 `MemoryService` 公共 API / `apply(ctx, config)` mount 工具接缝与真实临时 SQLite；故障注入的 SQLite trigger 只用 test-support 的 confined `rawLedgerDatabase` 机械接缝（不断言私有表内容）。
- 期望值来自 spec 合同/独立手工样例：immutable revision（version+1/supersedes/actor）、decision codes、级联计数、stale 标记、audit counts、export whitelist。
