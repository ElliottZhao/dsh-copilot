# T11 (#48) — 实体/时间、五类冲突裁决与自动失效

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

父 spec #37；分支 `t37-t11-entities-conflicts`。

## 交付
- 单一 v9→v10 迁移追加 `entities` / `entity_aliases` / `memory_entities` / `entity_merge_events` / `conflict_cases` / `world_experiments` DDL（`entities-conflicts-schema.ts`），不改 `CURRENT_SCHEMA_VERSION = 10`。
- 实体：`extractEntityMentions` 确定性抽取（引号内专名、拉丁首字母专名串、带组织后缀的中文专名），原语言/原拼写保留、不翻译；`upsertEntity` 在 scope 内按 NFKC 小写去重规范名/别名；`mergeEntities` / `splitEntity` 可逆合并（`merged_into_entity_id` + `entity_merge_events` 审计，记忆链接不重写，检索沿 merge 链解析）；跨 scope 合并被拒。
- 实体索引：`admitMemoryRecord` 与 `rememberCandidate` / `proposeCommitment` 后 best-effort 抽取并写 `memory_entities`（失败不阻塞写入）；`listEntities` / `memoryListEntities` / `getEntity` / `listMemoryEntities` 及工具 `memory_list_entities`。
- 时间查询：`memory_search` 工具与 `MemoryService.search` 支持 `asOf`（任意时区 offset，归一化 UTC）、`timeRange{from,to}`、`intent`（current/past/upcoming）、`entities`（按实体/别名过滤，merge-aware）；`filters.ts` 的硬过滤 SQL 与 FTS 降级路径都覆盖；原语言/专名不改写。
- 五类冲突：`conflict-adjudication.ts` 纯函数表 `evaluateConflict`（normative/factual/procedural/temporal/value），每个维度写出可复算 `criteria`，无线性总分；`CONFLICT_POLICY_TABLE` 声明五类均 `linearScore:false`。并列偏好/同等优先级 → `tie` 保留双方并标 disputed；无法裁决 → `disputed` 双方并存、`blocksHighImpact:true`、不驱动高影响动作；规范类 allowed 顺序 host_policy > user_directive > user_preference > project_rule > provisional_hint，模型推断不可覆盖明确规范；事实类按覆盖 claim 的 primary evidence > 多独立原证据 > 单原证据 > 用户陈述 > 模型推断，再按 coverage/时效/独立性；程序类 verified+适用条件 > provisional、更具体条件优先、未受信观察排除；时间类新有效观察关闭旧 validTo，窗口重叠→disputed；价值类只看用户显式优先级，不以成功率投票、无优先级保留备选。
- `conflict_cases` 由 `promotion-policy-service.ts` 的 `recordConflictDecision` 唯一写入（`created_by='policy_engine'`），字段：id、scope、taskId、type、claimRefs、evidenceRefs、authorityClasses、relation、outcome、policyVersion、resolution、residualRisk、experimentRef、createdBy、createdAt。裁决结果以不可变 MemoryRecord 新版本 + `policy_decisions` revision 写入（loser → superseded/invalidated 且关闭 validTo；tie/disputed → 双方 governance=disputed；temporal → expired + validTo 收口）。
- 自动失效：`admitMemoryRecord` 成功后 best-effort 调用 `autoAdjudicateNewRecord`，同 scope 同 claim key 的新有效 fact 观察自动走 temporal 表关闭旧记录 validTo 并保留历史版本与 policy decision 审计。
- `world_experiments` 由本票创建：`createWorldExperiment` 只接受注册过的 `allowedCommandId` + budget（maxRuns/maxTokens/maxDurationMs），拒绝 command/argv/shell/result 等字段；`runWorldExperiment` 仅经 HostVerificationService 的命令模板运行，受 runs 预算与命令超时上限约束；结果经 `recordVerificationEvidence` 回流 verification/credit/promotion；预算耗尽返回 `experiment_budget_exhausted` 并置 `budget_exhausted`。
- API：`MemoryService.listConflictCases(scopeOrOptions?, caller?)`（scope 过滤与 caller 可见 scope 求交，无跨 scope 泄漏；`getConflictPolicyTable()`、`getConflictCase`）；`memory_list_entities` 工具。
- 删除/保留/导出：`purgeCommitment` / `forgetMemoryRecord` / `purgeMemoryRecordsForEvidence` 级联清理实体链接、孤儿实体/别名、相关 conflict cases 与 world experiments（`MemoryDeletionCounts` 新可选计数）；`runRetention` 过期记录时清理引用已过期版本的 conflict cases、失效实体链接与孤儿实体；`buildExportPayload` 输出 entities/entityAliases/memoryEntities/conflictCases/worldExperiments（脱敏元数据，summary 仅非零时带新计数），插件 export/backup copy 在删除时同步擦除。
- 测试：`packages/memory/test/entities-conflicts.test.mjs`（10 个），覆盖实体抽取/别名/可逆合并/scope 隔离/原语言、时间意图与时区、五类冲突表、tie 并列偏好、disputed 并存、自动 validTo 失效与审计、world experiments 命令/预算/结果回流、删除/导出/保留级联；既有工具清单/计数断言更新为新增 `memory_list_entities`。

## 验证
- `pnpm typecheck`（repo root）通过。
- `pnpm --filter dsh-copilot-memory typecheck` 通过。
- `pnpm test`（repo root，memory 全量，合并 T08 `cd928064` 后）：342 pass / 0 fail（含 10 个 T11 新测试）。

## 合并
- 已 merge 集成分支 tip `cd928064130b87b30b6918b8eaaf13dcc38f3d32`（T08 correct-forget）；冲突合并保留双方（工具清单同时含 `memory_list_entities` 与 T08 的 `memory_correct`/`memory_retract`/`memory_forget_request`/`memory_forget`，共 12 个工具；v10 迁移同时追加两份 DDL；record 遗忘同时保留 T08 级联计数与 T11 实体/冲突/实验清理）。
