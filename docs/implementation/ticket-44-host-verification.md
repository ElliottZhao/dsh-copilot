# 工单 #44（T07）— HostVerificationService 与逐规则验证生命周期

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 父 spec：#37《dsh-copilot-memory — 自递归记忆改进：过程评价、召回归因与零审批晋升》
- 分支：`t37-t07-host-verification`（基于集成分支 `spec-37-self-recursive-memory`，base 757136f）
- 日期：2026-12-23
- 状态：T07 验收内容已实现并测试；未 push，未关闭 issue/改标签。
- 迁移：沿用单一 v9→v10（`CURRENT_SCHEMA_VERSION=10`，未新增 v11）；T07 DDL 在独立模块 `verification-schema.ts` 导出 `VERIFICATION_SCHEMA_V10_SQL`，追加到 `ledger.ts` 现有 version 10 的 sql（与 T02/T03/T04/T05/T06/T09 的 DDL 并列）。

## 公开契约与宿主接缝

- 类型/常量：`packages/memory/src/verification-contracts.ts`，经包入口 `index.ts` 导出。
- 宿主 `HostVerificationService` 合同（`apply(ctx, config)` 的可选 `hostVerification` 服务；也提供 `MemoryService.setHostVerificationService`）：
  - `run({ commandId, cwd, timeoutMs, outputCap, signal }) → { exitCode, startedAt, endedAt, output, outputHash, workspaceFingerprint, commit, hostServiceVersion }`
  - 可选 `commands`（同步）或 `listCommands()` 提供宿主登记的 `HostVerificationCommandTemplate`（`commandId`、`kind∈test|build|lint|typecheck`、`argv`、`timeoutMs`、`outputCap`、`maxConcurrency`、`cwd?`）。
  - 无服务：`getHostVerificationStatus().verificationPathEnabled=false`，`runVerification` 只写 `outcome_class=completed_unverified` 的 `verification_runs` 行（`error_code=verification_path_disabled`），不产生 `verified_success`、不调用 host、插件没有任何 child_process/spawn 调用路径。
- `MemoryService` 公共 API（`ctx.copilotMemory`）新增：
  - `setHostVerificationService(service|undefined)` / `getHostVerificationStatus()`
  - `registerHostVerificationCommands(templates)` / `listHostVerificationCommands()`
  - `registerVerificationScopeRoot({scope, rootDir})` / `listVerificationScopeRoots()`（cwd 限 scope 的根）
  - `registerValidationContract(input)` / `getValidationContract(id)` / `listValidationContracts(filter?)`
  - `async runVerification({contractId?, commandId?, cwd?, timeoutMs?, outputCap?, taskId?, outcomeRef?, signal?}) → VerificationRunResult`
  - `listVerificationRuns(filter?)` / `getVerificationRun(id)`
  - `async invalidateVerificationRuns({workspaceFingerprint?, commit?, taskId?, reason?}) → VerificationInvalidationReport`
  - `listVerificationRevalidations(filter?)` / `linkVerificationSkillDependency({memoryVersionId, skillId})` / `listVerificationSkillDependencies(filter?)` / `listVerificationAudit(filter?)`
- 复用的现有合同：`recordVerificationEvidence`（T06 verification-evidence seam）、`promotion_evidence`/`policy_decisions` 证据阶梯、T03 `ContextMemoryRecord`、T02 `task_outcomes.outcomeClass` 枚举、T04 `memory_credit`（未另造）、`memory_skill_records`（`disable_model_invocation` revoke 路径）。没有循环依赖（verification → promotion-policy → record；promotion 不 import verification）。

## 逐规则 validation contract 与验证运行

- `ValidationContractInput`：`memoryVersionId`（解析到 logicalId 与当前版本）、`claim`（只能是记录 claim 的等值/更窄子串，不能更宽 → `MEMORY_VALIDATION_CLAIM_MISMATCH`）、`expectedEffect∈{pass_supports_claim, fail_refutes_claim}`、`commandId`（必须来自宿主登记模板，否则 `MEMORY_VERIFICATION_COMMAND_NOT_ALLOWED`）、`coveragePath`（独立性单位，按覆盖路径而非命令文本）、`cwd?`、`timeoutMs?`、`outputCap?`、`independenceKey?`。
- 独立性：两次 `verification_pass` 的 `coveragePath` 相同（即使用不同 command 文本/别名）只算 1 条；不同 `coveragePath` 才到 `established`（T06 计数）。`independenceKey` 由 contract 给出（缺省 `contract:<coveragePath>`），不用命令文本。
- `runVerification` 的边界：
  - `commandId` 必须命中宿主登记模板（模板 kind 仅 test/build/lint/typecheck，argv 是宿主的数组，不接受任何 `argv`/`command` 字符串；请求里的多余 argv/command 被忽略）。
  - `cwd` 必须在 `verification_scope_roots` 的 scope 根内（`resolve`+`relative`，拒绝 `..` 越界）→ `MEMORY_VERIFICATION_CWD_OUT_OF_SCOPE`。
  - `timeoutMs` 会 clamp 到模板/合同上限（默认 120000），`outputCap` 会 clamp 到模板上限（默认 20000，最大 200000）。
  - 并发：按 commandId 的模板 `maxConcurrency`（默认 1）计数 in-flight run，超限抛 `MEMORY_VERIFICATION_CONCURRENCY_LIMIT`，host 不会被调用第二次。
  - host 抛错 → `outcome_class=failed` + errorCode（`MEMORY_VERIFICATION_TIMEOUT`/`TimeoutError`/超时 → `timeout`，aborted → `cancelled`）；host 错误不当作对 claim 的负证据（不写 promotion evidence）。
  - exitCode===0 且有 contract → `verified_success`；exitCode!==0 → `failed`；未绑 contract 的 exit 0 只记 `completed_unverified`（不能拿通用 build/lint 当 claim 的验证）。
- `verification_runs` 字段：`id, taskId, scope, contractId, targetRefs[], commandId, argv[], cwd, exitCode, passed, outcomeClass, startedAt, endedAt, durationMs, outputHash, excerpt, outputTruncated, outputChars, workspaceFingerprint, commit, hostServiceVersion, timeoutMs, outputCap, errorCode, invalidated, invalidatedAt, invalidationReason, createdAt`。`excerpt` 只存 `outputCap` 截断串，`outputChars` 存全量长度，`outputHash` 来自 host。
- 验证结果回 T06 seam：`passed→recordVerificationEvidence(kind:'verification_pass', hardVerified:true, coveragePath: contract.coveragePath, independenceKey, sourceRef=run.id)`；`exitCode!==0` → `verification_failure`；单次 hard pass 最多 candidate→provisional，两条独立 coveragePath 或 reuse_success 才 provisional→established（T06 阶梯原样复用）。

## 指纹/commit 失效级联（`invalidateVerificationRuns`）

- 语义：传入当前 `workspaceFingerprint` 和/或 `commit`；任何未失效 `verification_runs` 中与当前值不同的被置 `invalidated=1`，`invalidatedAt`/`invalidationReason`（`workspace_fingerprint_changed` / `commit_changed`）写入并可经 `listVerificationRuns` 读回。
- 级联：受影响 run 的 `validation_contracts.status` → `suspended`（`suspensionReason=verification_invalidated`）；`verification_skill_dependencies` 中依赖该 logicalId 的技能 → `suspended`，并尝试调用 existing `setMemorySkillModelInvocable(skill,false)` 撤销 modelInvocation（成功记 `revokedSkillIds`）；每个被 suspend 的 contract 入 `verification_revalidations`（pending，可 `listVerificationRevalidations`）；全过程写 `verification_audit_events`（`listVerificationAudit`：`verification_run_invalidated` / `validation_contract_suspended` / `verification_skill_dependency_suspended` / `verification_skill_model_invocation_revoked` / `verification_revalidation_queued` …）。
- 可重新验证：suspended contract 仍可 `runVerification({contractId})`；成功 → contract 回 `active`、`revalidatedAt`、pending 队列行转 `resolved` + `resolvedRunId`。失败不解除 suspend。

## T06/T03/T02 兼容性

- 未删改任何既有表/类型/行为；`CURRENT_SCHEMA_VERSION` 仍 10；`SCHEMA_MIGRATIONS` 仍单一 v10 条目；新增 DDL 全 `IF NOT EXISTS` 可重放。
- 未新增 degraded 原因（避免破坏既有 `getStatus().degraded === ['missing-service:llm']` 断言）；无 host 服务通过 `getHostVerificationStatus().verificationPathEnabled` 观测。

## 验证

- `pnpm --filter dsh-copilot-memory typecheck` 通过
- `pnpm typecheck` 通过
- `pnpm --filter dsh-copilot-memory build` 通过
- `node --test packages/memory/test/host-verification.test.mjs`：6/6 通过（T07 新增验收测试）
- `node --test`（memory 全量）：304 tests / 304 pass
- 新增测试只经 `MemoryService` 公共方法和 `apply(ctx, config)` mount seam（真实临时 SQLite/FTS5/vec0），不读私有表/私有函数；期望来自 spec 的 HostVerificationService 合同/枚举。
