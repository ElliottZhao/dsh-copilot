# T13 (#50) — 程序记忆：主代理/子代理任务经验与 SKILL trustTier

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

父 spec：#37。分支：`t37-t13-procedural-skills`。迁移：沿用单一 v9→v10（`CURRENT_SCHEMA_VERSION=10`，未新增 v11）；T13 DDL 在 `procedural-skills-schema.ts` 导出 `PROCEDURAL_SKILLS_SCHEMA_V10_SQL`，追加到 `ledger.ts` 现有 version 10 sql。

## 交付模块

- `procedural-skills-contracts.ts`：`MemorySkillTrustTier`(draft|provisional|established)、`MemorySkillLifecycle`(draft|provisional|established|suspended|revoked)、`MemorySkillAutomationState`、`AutomatedMemorySkillDraftInput/Result`、`MemorySkillReuseInput`、`MemorySkillMergeInput`、`MemorySkillVersion`、`MemorySkillDeletionAuditEntry`、`TaskExperienceProvenance`、容量常量 `DEFAULT_MAX_PROCEDURAL_SKILLS_PER_SCOPE=8`、`MAX_PROCEDURAL_SKILL_CONTENT_CHARS=6000`。
- `procedural-skills-schema.ts`：`task_experience_provenance`、`memory_skill_trust`、`memory_skill_sources`、`memory_skill_versions`、`memory_skill_deletion_audit`（全部 `CREATE ... IF NOT EXISTS`）。
- `procedural-skills-store.ts`：持久化与只读映射（trust 行、sources、版本、provenance、source 推断）。
- `procedural-skills-service.ts`：trustTier 状态机、受控模板起草/发布、reuse、merge、rollback、撤销、失效级联、删除/保留、导出恢复。
- `task-experience.ts`：新增 `buildMainAgentTaskExperienceDraft` / `mainAgentRunId`：仅“直接用户 turn 正常结束 + 至少一条 host `verified_success` run”的主代理任务成为 `main_agent` 受信经验；`intent` 仅取直接用户文本（bounded/secret-checked）。
- `lifecycle.ts`：主代理 `turn/end completed`（非 subagent、captureEnabled）且该 task 有 `verified_success` verification run 时，异步记录主代理任务经验（scheduler.defer，fail-open）。已有本地子代理路径保持不变；external/non-local 不产生。

## 公开 API（MemoryService / ctx.copilotMemory）

- `draftAutomatedMemorySkill({taskExperienceId, name?, scope?, intent?, verificationRunIds?})`：受信成功经验 → 程序规则（ContextMemoryRecord, recordKind=rule, memoryType=procedure）+ 受控模板技能（draft tier，无文件）；同 class（intent 或工具类别指纹）合并；每个 scope 上限 8（超限抛 `MEMORY_SKILL_CAPACITY_LIMIT`）；同 taskExperience 重复调用幂等。
- `recordMemorySkillReuse({skillId, succeeded, outcomeRef?, taskId?, note?})`：走 T06 policy engine `reuse_success` / `counterexample` 证据接缝；成功 → 复用门；失败 → 负证据降级/吊销级联。
- `mergeMemorySkills({targetSkillId, sourceSkillIds, reason?})`：同类合并，source 置 retracted + mergedInto，双侧写 `merged` 审计。
- `listMemorySkillVersions(skillId, limit?)` / `rollbackMemorySkill(idOrName, version, reason?)`：不可变版本 + 回滚（新版本号，恢复旧内容，写 `rolled_back` 审计）。
- `revokeMemorySkill(idOrName, reason?)`：用户/宿主自然纠正，立即撤模型调用并删 SKILL.md。
- `listMemorySkillsForCaller(caller, limit?)`、`getProceduralRuleForSkill(idOrName)`、`listProceduralRules(caller, limit?)`：两层互链（skill ↔ rule logicalId/versionId）与 scope 过滤。
- `forgetMemorySkill(idOrName, reason, caller)` + `listMemorySkillDeletionAudit(limit?)`：硬遗忘清空内容、删文件、保留内容无关删除审计。
- 任务经验记录扩展：`TaskExperienceRecord.trusted/sourceKind/outcomeClass/verificationRunIds/intent`；`recordTaskExperience` 接受 `sourceKind/outcomeClass/verificationRunIds/intent`；无显式 sourceKind 时由 provider 推断（spawn/fork → local_subagent，acp/external/remote/codex/claude/mcp → external_agent，其余 → untrusted）。

## trustTier 状态机（policy engine 为唯一 tier 写者）

- 经验草稿 → 程序规则 candidate + skill lifecycle `draft`（status candidate，无 SKILL.md，host provider 不可见）；`auto_drafted` 审计。
- 单条 host 验证（或 recordVerificationEvidence 单 coveragePath pass）→ 规则 provisional → skill `provisional`（仍 candidate、无文件、`modelInvocable=false`）；`trust_tier_changed` 审计。
- 另一条独立 coveragePath pass（按 coveragePath 独立，不按命令文本）或 reuse_success → 规则 established → `syncMemorySkillsForRule` 自动发布：写 <plugin data>/skills/<name>/SKILL.md（frontmatter 带 trustTier/lifecycle/ruleLogicalId）、ledger 置 active、version+1、`auto_published` 审计、调用宿主 `control.invalidate()`（`host.invalidateSkills`）。无需用户 confirm。
- `modelInvocable`（`derivedTrust`）仅 `trustTier=established && lifecycle=established && modelGateVerified && disable_model_invocation=0`；draft/provisional 永不 modelInvocable。手工用户审核路径保持既有语义与测试。
- 规则负证据/验证失败导致降级 → 移除 SKILL.md、disable、status candidate/retracted，`auto_revoked` 审计（`suspended`/`revoked`）。
- 负信用：`service.settleOutcomeCredit` 包裹后 `cascadeNegativeCreditToProceduralSkills` 对 `signal=misled_memory_defect && credit<0` 且已链接技能的规则通过 `recordVerificationEvidence(kind='negative_evidence')` 走 policy engine，再 sync 级联。
- T07 验证失效：`invalidateVerificationRuns` 对依赖 `verification_skill_dependencies` 的 skill 调用 `suspendMemorySkillForVerificationInvalidation` → file 删除、`auto_revoked` 审计、dependency suspended、verification audit 仍写 `verification_skill_model_invocation_revoked`（T07 既有测试保持通过）。
- 硬删规则记录（`forgetMemoryRecord`）→ 动态调用 `revokeMemorySkillsForDeletedRule` 级联吊销；删证据/记录已有 T03/T11 路径保留。
- 保留：`runRetention` 末尾 `expireProceduralSkills(host, ranAt, candidateRetentionDays)`：旧 draft/provisional（created_at 超期）或 rule 不再 recallEligible 的 established → 吊销/暂停 + `auto_revoked`，报告新增可选 `expiredMemorySkillCount`。

## 受控内容边界

- 自动技能内容只由 `composeAutoSkillContent` 的受控模板 + 有限语法生成：scope token、class key（intent hash 或 tool 指纹）、white-listed tool 名称（`^[A-Za-z][A-Za-z0-9_.-]{0,39}$`）、coveragePath/token 清洗、rule/texp ID；**不复制** task summary/findings/failureModes/lessons/工具文本/网页文本/证据 excerpt 原文。
- 规则 claim/context 为固定模板文案，不含自由文本；intent 仅用于 class key hash 与 provenance（bounded、secret 检查）。
- `composeAutoSkillDescription` 模板化、≤500；content ≤ `MAX_PROCEDURAL_SKILL_CONTENT_CHARS`；`containsSecretLikeText` 校验。
- 自动发布只走插件自身技能目录 + 宿主 skill provider（`createMemorySkillProvider` 从同一目录读 SKILL.md），写后调用注册的 `control.invalidate()`；不写用户/project skills root，不自己调用宿主 API。

## 导出/导入/依赖复用

- 复用既有表/类型：T03 `ContextMemoryRecord` 作为程序规则层；T06 `promotion_evidence`/`policy_decisions` 为 tier 唯一写路径；T07 `verification_runs`/`validation_contracts`/`verification_skill_dependencies`（自动发布时绑定 rule logicalId→skillId）；T04 `memory_credit`；T02 `eval_jobs`/`inference_costs` 未新增。
- 导出 v2 保持 T08 的顶层键白名单不变：版本历史内嵌在 `memorySkills[].versionHistory`（不新增顶层键），task experience 新增 trusted/sourceKind/outcomeClass/verificationRunIds 字段；`memorySkills[].automation/trustTier/lifecycle` 随记录导出；导入时恢复 provenance、trust 行、sources、versions 及 active SKILL.md；审计动作白名单扩展。

## 测试

- 新增 `packages/memory/test/procedural-skills.test.mjs`（7 个）只经 MemoryService 公共方法与 `apply(ctx, config)` mount seam（真实临时 SQLite/FTS5/vec0 + fake HostVerificationService + fake skill provider）：主代理 verified 任务经验→技能起草；external 拒绝；单次验证仅 provisional、两次独立 coveragePath 自动发布 established + modelInvocable + invalidate；reuse 成功/失败与负证据 suspend/revoke；版本回滚；验证失效级联；同 class 合并/容量上限/scope；删除/保留/导出导入/审计；工具文本不进指令。
- 验证：`pnpm --filter dsh-copilot-memory typecheck`、`pnpm typecheck`、`pnpm --filter dsh-copilot-memory build`、`cd packages/memory && node --test`（合并最新集成分支后全量 323+/323 pass）。
