# Spec #67 Round 4 — 真实旧 v10 ledger 迁移修复（post-acceptance hotfix）

- 日期：2026-12-25（Asia/Shanghai）。
- 触发：用户报告 DSH 加载插件后 memory 工具报 `MEMORY_LEDGER_UNAVAILABLE` / `memory core native ledger is unavailable`。

## 诊断

- 实际用户 ledger `C:/Users/ellio/.dsh/data/dsh-copilot-memory/memory.sqlite` 的 `PRAGMA user_version = 10`，但由早期版本创建：它缺少后来追加到同一 v10 schema 的表（例如 `recall_events`、`memory_use`、`promotion_evidence`、`policy_decisions` 等）及 compliance columns。
- `MemoryEngine::open` → `migrate()` 在 `version == CURRENT_SCHEMA_VERSION` 时直接 `verify_v10_gate`；gate 返回 `MEMORY_MIGRATION_FAILED`，被 `packages/memory/src/index.ts` 包装为 `MEMORY_LEDGER_UNAVAILABLE: memory core native ledger is unavailable`。此前 clean-profile 验收只打开新建 ledger；旧 v9 fixture 迁移正常，但没有覆盖“旧 v10 同版本结构演进”。

## 修复

- `crates/dsh-copilot-memory-core/src/migrations.rs`：新增 `verify_or_reconcile_v10`。若正常 v10 gate 已通过直接返回；若未通过且存在基表 `commitments`，在单个 `BEGIN IMMEDIATE` 事务内重新执行幂等的 V10 DDL（全部 `CREATE ... IF NOT EXISTS`）、`apply_compliance_columns`、`apply_team_acl_columns`，再 `verify_v10_gate` 并提交；空/无关数据库仍按原逻辑返回 `MemoryMigrationFailed`。schema version 保持 10（同版本补全，而不是改 user_version 谎称新版本）。
- 新回归测试 `crates/dsh-copilot-memory-core/tests/engine.rs::older_v10_ledger_missing_later_v10_objects_is_reconciled_in_place`：创建当前 ledger → drop `recall_events` 模拟旧 v10 → reopen 自动补全 table/columns 并保持 user_version=10。
- `packages/memory/native/dsh_copilot_memory_core.node` 在真实运行中的 DSH 释放旧文件句柄后更新为修复后的 addon；`packages/memory/dist` 与 contracts dist 也重新编译。

## 验证

- 新回归测试 `older_v10_ledger_missing_later_v10_objects_is_reconciled_in_place`：passed。
- 全量 `cargo test --manifest-path crates/dsh-copilot-memory-core/Cargo.toml --offline`：**129 passed / 0 failed / 0 ignored**（2026-12-25）。
- 真实用户 ledger 的临时副本：修复前 new addon 打开失败 `MEMORY_MIGRATION_FAILED memory ledger migration validation failed`；修复后临时副本 `OPEN_OK`。随后 DSH 重载，实际会话的 memory 工具已可调用（`memory_search` / `memory_list_observations` 返回正常结构，不再报 ledger unavailable）。
- 说明：此修复是 Round 4 验收后的真实旧数据兼容性 hotfix；未改变主要验收证据或 clean-profile 之前的结论，且补齐了该边界测试。