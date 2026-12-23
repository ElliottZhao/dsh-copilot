# 工单 #43（T06）— 零审批晋升/降级：provisional、政策引擎、pinned、neverAsk

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 父 spec：#37《dsh-copilot-memory — 自递归记忆改进：过程评价、召回归因与零审批晋升》
- 分支：`t37-t06-policy`（基于集成分支 `spec-37-self-recursive-memory`，base 7db32ad）
- 日期：2026-12-23
- 状态：T06 验收内容已实现并测试；未 push，未关闭 issue/改标签。
- 迁移：沿用单一 v9→v10（`CURRENT_SCHEMA_VERSION=10`，未新增 v11）；T06 DDL 在独立模块 `promotion-policy-schema.ts` 导出 `PROMOTION_POLICY_SCHEMA_V10_SQL`，追加到 `ledger.ts` 现有 version 10 的 sql（与 T02/T03/T04/T05/T09 的 DDL 并列）。

## 公开契约与接缝

- 类型/常量：`packages/memory/src/promotion-policy-contracts.ts`，经包入口 `index.ts` 导出。
- 纯函数：`computeAutonomyScale`（按 Spec 公式 clamp）；`clarificationGateAllowsIrreversibleAction`（只有 confirmed yes 才放行不可逆动作）。
- `MemoryService` / `ctx.copilotMemory` 公共 API：
  - 证据阶梯：`recordVerificationEvidence(input)` / `listPolicyEvidence(filter?)` / `listPolicyDecisions(filter?)` / `getPolicyState(versionId)`。
  - 自主性预算（T15 共享输入）：`reportAutonomyState(input)` / `getAutonomyState(scope)`。
  - 零提问与唯一可选 ClarificationGate：`getZeroQuestionPolicy()` / `requestClarificationGate(input)` / `respondClarificationGate(id, response)` / `expireClarificationGates()` / `closeClarificationGate(id)` / `getClarificationGate(id)` / `listClarificationGates(filter?)`。
  - 旧数据迁移：`migrateLegacyPolicyState()` / `listLegacyPolicyAudits(filter?)`。
- 配置：`MemoryConfig.neverAsk`（owner/admin 持久化 Config，默认 true）加入 `contracts.ts` 的 MemoryConfig、ResolvedMemoryConfig、DEFAULT_MEMORY_CONFIG、resolveMemoryConfig、Config schema（volatile）。默认完全零提问；只有 owner/admin 主动置 `neverAsk=false` 才启用唯一可选 ClarificationGate，无独立默认开关。
- T07 verification-evidence seam：`VerificationEvidenceInput`（memoryVersionId, kind, independenceKey, coveragePath?, hardVerified?, soft?, judgeOnly?, inferredCriteria?, sourceRef?, outcomeRef?, taskId?, note?）。T06 只定义这一可注入假 evidence 接缝并测试；真实 HostVerificationService/verification_runs 归 T07。
- 其余合同复用：`ContextMemoryRecord.evidenceTier/governance/validity/recallEligible`（T03）、`settleOutcomeCredit` 的 `memory_credit`（T04）、`inference_costs`（T02）未另造重复表/类型。

## 证据阶梯与正交状态（T06）

- `evidenceTier ∈ candidate|provisional|established`、`governance ∈ active|disputed|superseded|retired|rejected`、`validity ∈ current|expired|invalidated|stale` 三者正交；`recallEligible = governance=active ∧ validity=current ∧ evidenceTier∈{provisional,established}`（T03 record store 派生，未改语义）。
- `promotion_evidence`：每次验证证据一行（kind、independenceKey、coveragePath、hardVerified/soft/judgeOnly/inferredCriteria、scope、createdAt；dedupe_key 幂等）。
- 证据阶梯（结构默认阈值，R0 可冻结）：
  - 单次 hard verification pass（逐规则、hardVerified）最多 candidate→provisional；单命令/单次 run 不升 established。
  - 两个不同 coveragePath 的独立验证通过（不按命令文本，同一 coveragePath 的不用命令名只算一条）→ provisional→established。
  - 复用成功（reuse_success）→ provisional→established；独立跨源证据（independent_evidence）2 条→provisional、3 条→established。
  - 负证据（verification_failure/counterexample/negative_evidence/user_correction）：established→provisional；provisional 一次→validity=invalidated；负证据计数达 2→governance=retired + validity=invalidated（可逆、历史版本、审计保留）。
  - 候选并不需要任何用户点击/确认；promotion 产生新的不可变 memory_record_versions 版本（versionId 变，旧版仍可读并保持旧 tier），`provenance.actor='policy_engine'`、`policyVersion='memory-promotion-policy/v1'`、`supersedes=[旧 versionId]`。

## policy engine 唯一写者 / 审计

- 所有 evidenceTier/governance/validity 迁移都只经 `recordVerificationEvidence`（policy engine）产生 `policy_decisions` 审计行：id、kind、decisionCode、applied、policyVersion、decidedBy='policy_engine'、from/to versionId、from/to tier/governance/validity、triggerKind、triggerRef、evidenceRefs、reason、pinnedProtected、autonomyScale、scope、createdAt。
- 普通 `reviseMemoryRecord` 若改 evidenceTier/governance/validity 且 actor 不是 `policy_engine`，返回 `MEMORY_POLICY_ENGINE_ONLY` 拒绝（不写新版本）；正常内容修订/合并保留 tier 并仍可用。agent/reflection 只能提案（T05 的 reflect 只读也不写 tier）。
- `memory_credit` 仍只由 T04 的 policy-engine 方法 `settleOutcomeCredit` 写入；T06 不新增第二条写路径。
- 未通过任何新工具暴露 policy engine：只经 MemoryService 公共 seam。

## pinned 权威

- pinned 记录（user_preference/user_directive/host_policy 等显式规范权威）遇到负证据：decisionCode=`pinned_protected`, applied=false，evidenceTier/governance/validity 全不变、recallEligible 仍 true（`pinnedProtected:true`）。
- 只有 user/host 的显式动作可改/清 pinned（沿用 T03 的 `MEMORY_PIN_REQUIRES_AUTHORITY`）；agent 改 pinned 失败。

## 零提问 / ClarificationGate（唯一可选）

- 无候选审批队列、无确认按钮/“要不要记住”问题；默认 `neverAsk=true` → `requestClarificationGate` 直接 `never_enabled`(never_ask_enabled) 抑制、questionShown=false、safe_fallback；工具文案与 render 去掉 “ask the user to review / Settings” 的确认句，冲突渲染也不再渲染 question。
- 仅当 `neverAsk=false` 且同时满足：冲突类别属于 normative/permission/intent_attribution（factual 永不进此门 → `factual_conflict_never_asks`；procedural 等 `conflict_type_not_eligible`）、actionReversibility=irreversible、actionImpact=high、highConfidence=true、noSafeDefault=true、conflictingAuthority 为显式规范权威（user_explicit* / host_policy）、channel 有宿主 UI（无→`no_host_ui`，不裸问）、每 taskTree 已问次数<1。其余情况逐条 reason 并写审计行；可逆路径→`reversible_allowed` 不阻塞。
- gate 全字段：id, taskTreeId, actionRef, actionReversibility, actionImpact, claimVersionRef, conflictRefs[], triggerCode, questionText='这是真的吗？', anchorText, channel, askedAt, expiresAt, defaultAction='skip_irreversible', response{kind:yes/no/unknown/no_answer, textRef, answeredAt}, resolution, policyVersion='memory-clarification-gate/v1', recipient, blocking=true, answerEffect, neverAskConfigRef='memory-config.neverAsk', scope, createdAt, updatedAt。
- 状态机：pending；yes→resolution 'confirmed'（唯一允许不可逆动作），no→'blocked'（阻止并触发修订），unknown/no_answer→'unconfirmed'（不确认→安全回退），超时→expireClarificationGates()→'expired'，关闭→'closed'。超时/关闭/不答都不执行不可逆动作；`clarificationGateAllowsIrreversibleAction` 仅 confirmed yes 为 true。已决 gate 再 respond 幂等不改。
- 每 taskTree 共享计数 ≤1（子代理共享同一 taskTreeId）；`listClarificationGates/listPolicyDecisions` 可读回，policy_decisions 也记录抑制尝试（kind='clarification_gate'）供审计/导出。

## autonomyScale 额度（T15 共享输入）

- `computeAutonomyScale({reliabilityLcb, harmRate, freezeFactor, tauLow, tauHigh}) = clamp(min(1,(LCB−tauLow)/(tauHigh−tauLow))·(1−harmRate)·freezeFactor,0,1)`（纯函数，导出）。
- 共享输入：`reportAutonomyState({scope, autonomyScale, reliabilityLcb?, harmRate?, freezeFactor?, reliabilityThreshold?, windowKey?})` / `getAutonomyState(scope)`；默认 autonomyScale=1、基础晋升额度 DEFAULT_AUTONOMY_BASE_PROMOTION_QUOTA=4；`effectivePromotionQuota=floor(4×effectiveAutonomyScale)`。
- 只限制自动 provisional→established（不限制 candidate→provisional、不限制证据读取）。scale=0 → quota 0，任何自动晋升得 `autonomy_quota_denied`（applied=false，tier 不变）；scale=0.5 → quota 2，第 3 次得 denied（降额）。每次成功晋升消耗 quota（promotionsUsed），新 windowKey 重置。
- 连续低可靠：reportAutonomyState 的 reliabilityLcb < threshold（默认 0.4）连续 2 窗→suspended=true、effectiveAutonomyScale=0/额度 0；attempt 得 `autonomy_suspended`；reliabilityLcb 高于阈值→consecutiveLow=0、suspended=false 恢复。

## soft / judge-only / inferred criteria 界限

- soft=true / judgeOnly=true（judge-only outcome）→ 只写 `weak_update_only`，applied=false，weakUpdateOnly=true；不升 established、不降级不 veto（硬负证据路径不给 judge-only）。
- inferredCriteria=true → `inferred_criteria_not_hard_gate`，applied=false；inferred criteria 永不 hard gate。T02 的 GoalSpec.hardGateEligible 也保持 inferred=false 的既有界（未改）。

## 旧 candidate/disputed 数据迁移（不丢审计）

- `migrateLegacyPolicyState()` 幂等扫描 legacy `commitments` 中 status∈{candidate,disputed} 的行，写 `memory_policy_legacy_audits`（id,commitmentId,legacyStatus,mappedEvidenceTier,mappedGovernance,mappedValidity,requiresUserConfirmation=false,auditRevisionCount,policyVersion,migratedAt）：candidate+有证据→provisional（无证据→candidate），disputed→provisional+governance=disputed；同时写 policy_decisions kind='legacy_migration'。不删除/不改写 legacy commitment 与 commitment_revisions；`service.getAudit()` 前后逐条一致（不丢审计）；legacy 状态/确认/纠正/撤回/忘掉/暂停等现有 actions 仍有效；重复调用 migrated=0、alreadyMigrated>0。

## 验证

- `pnpm --filter dsh-copilot-memory typecheck` 通过
- `pnpm typecheck` 通过
- `pnpm --filter dsh-copilot-memory build` 通过
- `pnpm --filter dsh-copilot-memory test`（node --test）全量 298 tests / 298 pass，其中新增 `test/promotion-policy.test.mjs` 14 个 T06 验收测试。
- 新增测试只经 `MemoryService` 公共方法与 `apply(ctx,config)` mount seam（真实临时 SQLite/FTS5/vec0）；不读私有表/私有函数。期望值来自 spec 公式/手工契约。
