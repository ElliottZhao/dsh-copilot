# 工单 #54（T17）— CAP-14 隐私、保留、导出 v2/导入与 v9→v10 整库迁移

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 父 spec：#37《dsh-copilot-memory — 自递归记忆改进》
- 分支：`t37-t17-compliance`（基于集成分支 tip 7e49a3e；已合并 T14 tip f9932e2）
- 状态：CAP-14 实现并通过全量测试；未 push，未关闭 issue。
- 迁移：沿用唯一 v9→v10（`CURRENT_SCHEMA_VERSION=10`），未新增 v11。新增 DDL 独立模块 `compliance-schema.ts`，以结构化列定义在 v10 迁移内幂等应用；T14 的 `views-control-schema.ts` 一并并入同一 v10 体。

## 公共契约与接缝

- 内容合规：`compliance.ts` 在 `MemoryLedger` 的唯一数据库写边界检查所有 v10 表 INSERT/UPDATE 的绑定字符串；按 `host.config.contentPolicy`（`secrets`/`pii` = block|redact）执行；复用 `record-privacy.ts` 的扫描与 UUID 标识符误报修复。审计写入既有 `memory_record_privacy_audit`（新增 `target_table` 列），事件只含表名、字段路径、分类与计数，绝不含原值；`listMemoryRecordPrivacyAudit` 按 caller scope 过滤。
- 调用路径：`MemoryService` 构造时向 ledger 注入实时 contentPolicy、clock 与 id 工厂；blocked 写事务回滚后补写审计，使拒绝仍可观察。`apply(ctx, config)` 的配置热更新自然生效。
- 新表接入：`V10_COMPLIANCE_GUARD_TABLES` 覆盖全部 v10 新表（含 T14 `memory_controls`/`memory_control_audit`/`memory_learning_aggregates`）。
- per-table retention：`compliance-schema.ts` 给每张 v10 表补齐 `sensitivity` + `retention_policy`；`compliance-retention.ts` 由 `runRetention` 调用，按策略（evidence-30d/candidate-14d/session/world-model 等）与 source evidence/record version 存活期清扫。observations/pages 标 stale 并清空内容；其余派生/评价行删除。审查/派生计数在 `MemoryRetentionReport.expiredDerivedByTable`/`staleDerivedByTable`。清扫后重建 `calibration_state`/`world_calibration_state`/`memory_meta`。
- forget(memoryId)：`forgetMemoryRecord` 级联经 `cascadeMemoryForget` 新增 world_predictions/world_rules 删除，删除后重建校准与 memory_meta；legacy `forget`/`forgetForOwnerConsole`/`forgetEnvelope` 也标记/清除 observations/pages、删除相关 world 行并重建派生。
- delete task/session：`cascadeTaskOrSessionDelete` 覆盖 T14 前既有全部 task/session/derived 表，另清 `conflict_cases`/`memory_correction_proposals`/`memory_forget_requests`/`clarification_gates`、task experience provenance 与 memory_skill_sources；删除后重建 calibration/memory_meta/world_calibration_state。
- 导出 v2：`MEMORY_EXPORT_V2_WHITELIST` 与实际导出对齐（含 T11 entities/aliases/links/conflicts/experiments），`MEMORY_EXPORT_V2_DERIVED_EXCLUSIONS` 列明可重建派生；导出对所有数组做 secret+PII 过滤（跳过 id/hash 系统标识符避免误报），memoryRecords 保留 provenance/version 历史。
- 导入：拒绝非白名单顶层键与派生键；校验 T11 附加数组结构与引用；校验 memoryRecords provenance（supersedes/mergedFrom 必须指向存在 version）、连续版本链、secret/PII 拒绝；formatVersion 1 升级为 2，未知版本拒绝。导入恢复 T11 附加数组（原 id 与 provenance/version）。
- v9→v10：迁移仍在单一事务，新增迁移提交前完整性 gate（所有 v10 表/索引存在且每表有 sensitivity+retention_policy）；失败抛 `MEMORY_MIGRATION_FAILED` 并整体回滚，旧 `user_version=9` 与 v9 数据完整保留。

## 测试

- `packages/memory/test/compliance-t17.test.mjs`（6 个测试）覆盖：block/redact + 审计（含跨 scope 负例、全 v10 表 raw secret 扫描）；per-table sensitivity/retention 列矩阵与 TTL≤source、派生 stale/清空、校准/meta 刷新；forget 级联 world 与 derived；task delete 级联与数字审计；导出白名单/派生不导出/round-trip/旧格式升级/畸形 provenance 拒绝；v9→v10 全表/索引/合规列迁移、旧数据无损、失败回滚。
- `pnpm --filter dsh-copilot-memory typecheck` 通过；`pnpm typecheck` 通过。
- 合并 T14（f9932e2）后 `pnpm --filter dsh-copilot-memory test`：**377 tests / 377 pass**（原 361 + T14 的新增 + 本票 6），无跳过。
- 并保留既有 UUID/PII 误报修复测试与 T01–T14 行为。

## 风险/未做

- 内容 guard 为安全覆盖所有 v10 写入；部分服务在 redact 模式下返回的即时对象可能仍是调用方输入（数据库与后续公共读回为脱敏值），因未逐服务重映射返回值。
- 生命周期敏感的派生状态（如 promotion_autonomy_state、memory_controls、T14 聚合）由各自状态机负责；TTL 清扫跳过它们以免破坏控制面语义。
- 导出不含 world_rules/world_predictions 等世界模型表（不在 v2 白名单）；它们属于可再派生/可重建内容。
