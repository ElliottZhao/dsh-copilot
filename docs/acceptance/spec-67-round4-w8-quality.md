# Spec #67 Round 4 — W8 质量债清零（r4-w8-quality）

- 日期：2026-12-25（Asia/Shanghai）。
- 分支：`r4-w8-quality`；worktree：`.agents/worktrees/r4-w8-quality`；起点 `adf8ce9`。
- 提交：`158ec1c`（F-06 + F-10 主体）、`e7cb888`（F-10 收尾 + 文档）、`d73c2cc`（merge `integration/spec-67-rust-core`，当时 tip `9f4aa4a`）。
- 范围：只做 W8 可独立完成部分（F-06、F-10、可低风险的警告/清理、文档）。最终双轴 review、最终验收报告、#67/#79/#55 收尾由 lead 在 W1–W7 全部合并后完成，本文件不宣称这些事项已完成。

## 1. F-06：终态 background 队列的持久 tombstone（已实现，非 deferred）

产品决策：**保留持久、可查询的审计**，而不是“无需审计”。终态队列行仍按 #82 的 7 天 TTL 物理删除（payload/result 等业务内容按保留策略清除），但删除前在同一事务写入仅元数据的 tombstone。

- 表：`memory_background_job_tombstones(job_id PK, kind, status, created_at, completed_at, purged_at, purge_reason, attempts, last_error_code)` + `(purged_at DESC, job_id ASC)` 索引；在 `store.rs` 的 `CREATE TABLE IF NOT EXISTS` 启动批次幂等安装，不改变 `user_version=10`。
- 写入：`background_jobs.rs::purge_expired_terminal_jobs` 先 SELECT 过期终态行，逐行 `INSERT OR IGNORE` tombstone（`purge_reason='terminal-ttl-expired'`），再执行原来的 DELETE；全部在 `execute_background_retention` 的同一个 `BEGIN IMMEDIATE` 事务中，任一步失败整体回滚。tombstone 故意不保存 payload_json、result_json、last_error_message、idempotency_key 或任何业务文本。
- 摘要：`MemoryBackgroundRetentionSummary.tombstonesRecorded` 报告本次实际写入的 tombstone 数（重放/无过期行为 0）；`expiredTerminalRemoved` 保持为本次物理删除数。
- 查询：新增维护动作 `background-tombstones`（TS/Rust enum + golden enumValues）。`MemoryMaintainResult.tombstones: MemoryBackgroundTombstoneReport { total, tombstones }`；`total` 是全量保留数，列表按 `purged_at DESC, job_id ASC` 有界（默认 200、上限 500）。该动作走 **reader 连接**（`ReadCommand::BackgroundTombstones`），不占写线程。
- tombstone 自身不跟随 TTL 删除：它是队列保留清理的持久审计面。
- 契约：Rust `MemoryBackgroundJobTombstone` / `MemoryBackgroundTombstoneReport` + `MemoryMaintainAction::BackgroundTombstones` + 新摘要字段；TS `MemoryBackgroundJobTombstone` / `MemoryBackgroundTombstoneReport` + `MEMORY_MAINTAIN_ACTIONS` 新增值；`packages/contracts/golden/v1.json` 新增两个 DTO 样本、`MemoryMaintainResult.background-tombstones` 动作样本、enumValues 与既有 summary/result 样本补齐；`equivalence.rs` 与 `schema.test.mjs` 断言。
- 测试（TDD 红→绿）：
  - Rust `crates/dsh-copilot-memory-core/tests/background_jobs.rs::purged_terminal_background_jobs_leave_contentless_queryable_tombstones`：先写红（10 个编译错误），实现后通过。覆盖：TTL 前不写 tombstone；完成后/失败后/取消后越过 TTL 共 3 行被物理删除且写 3 条 tombstone；字段（kind/status/timestamps/purgeReason/attempts/lastErrorCode）；JSON 中无 payload/result/error/session 秘密；重跑幂等（tombstonesRecorded=0、total 仍 3）；队列不再可见被删行。
  - JS `packages/memory/test/memory-core-retention.test.mjs` 新增 napi 往返测试：真实完成 capture job → TTL 前 0 条 → 越过 7 天后 1 条、`purgeReason`/`purgedAt`、无 payload/result/session 文本、重放不再增加。

## 2. F-10：测试私有表直查清理

原则：行为/读断言改走公共接口；只保留只能发生在存储层的例外（schema/migration/catalog、trigger/锁故障注入、旧账本夹具注入、无公共投影的 media worker 内部状态断言）。生产 TS 仍不打开 SQLite。

### 2.1 JS 测试（已清零 node:sqlite 导入）

| 文件 | 处置 |
| --- | --- |
| `packages/memory/test/memory-core-retention.test.mjs` | 删除 `DatabaseSync` 与 `SELECT ... FROM deletion_audit`；改走 `NapiMemoryAdministration.inspectAudit({kind:'deletion'})`（public `policy audit-deletion` 适配）断言 outcome=deleted 且不含被删内容。新增 F-06 napi tombstone 测试。 |
| `packages/memory/test/memory-derived.test.mjs` | 删除 `DatabaseSync` 与 reflection_episodes/commitments/observations/pages/page_revisions 查询；改走 `module.transfer({action:'export'})`（commitment 数）、重放 citations、`listObservations({scope,includeStale:true})`、`queryPages({scope,markdown:true})` 的 `total/editHistory`。 |
| `packages/memory/test/memory-core-retrieval.test.mjs` | 删除 `DatabaseSync` 与 sqlite_master/vector_entries/commitment_fts/graph_edges 查询；改走 `maintain verify-index` 的公共 `index` 报告（expected/indexed/missing）+ 既有真实 recall 行为（语义探针命中、错误模型降级）。 |
| `packages/memory/test/memory-core-world.test.mjs` | 复查：只有 `databasePath` 配置，没有直查 SQL，无需改。 |
| `packages/memory/test/memory-core-contract.test.mjs` | 保留 `DatabaseSync` 仅为 `BEGIN IMMEDIATE` 锁故障注入（busy 场景），属于存储层例外；无表读。 |

### 2.2 Rust memory 测试

| 文件 | 改走公共接口 | 保留的存储层例外（原因） |
| --- | --- | --- |
| `tests/derived.rs` | reflection 后计数改为 `govern Review(status=Active)`；reflection 不新增 commitment。 | 模拟旧账本丢 evidence 的 `UPDATE observations`、缺 citation 的 `UPDATE pages`（legacy corruption 故障注入，只能直接改派生输入）。 |
| `tests/governance.rs` | `deletion_audit.counts_json` → `policy AuditDeletion` 公开投影，断言带 `counts` 且不复制被删正文（id 可含 `canary` 不当作内容）。 | `CREATE TRIGGER fail_audit` 回滚故障注入。 |
| `tests/governance_retention.rs` | 修订计数 → `govern Get.audit.len()`；过期 record flags / GetEnvelope retentionStatus+cleared blocks / `policy QualityOps` → 公共投影。 | pre-Rust `memory_record_versions` / `memory_task_states` 两表无公共读投影（TTL 清理断言保留）；旧账本种子 INSERT；`DELETE FROM memory_maintenance_index` 故障注入。 |
| `tests/portability.rs` | 行数 parity → 公共 `transfer Export` 的 commitments/evidence/revisions 数组对比。 | 旧 secret 行种子 INSERT（模拟迁移前敏感数据以验证导出/备份擦除）。 |
| `tests/task_lineage.rs` | 删除重开后的 PRAGMA/sqlite_master 断言，改由公共 SearchTaskExperiences 的重开幂等/scope 回填/显式 scope 权威断言覆盖。 | 模拟 pre-#90 账本 `DROP COLUMN/DROP TABLE` 夹具注入。 |
| `tests/transfer_stream.rs` | 删除 staging 表计数与 cancelled session 计数；改为 close/reopen 后公共 `ImportStatus` 返回 MEMORY_NOT_FOUND（失败/中止/取消不留下持久 staging）。 | 无。 |
| `tests/engine.rs` | 取消/失败 ingest 无半成品 → 重开公共 Export 为空；旧 fixture 信封/证据复用 → `govern GetEnvelope` blocks + Export evidence；v9 迁移后 commitments 数 → 公共 Export；并发重复 ingest 一封信封/证据 → GetEnvelope blocks + Export evidence。 | `PRAGMA user_version/journal_mode/sqlite_compileoption_used/sqlite_master/pragma_table_info/schema_meta` 物理 schema 断言；`BEGIN IMMEDIATE` 锁；`PRAGMA user_version=11/4/10` 迁移失败注入。 |
| `tests/review_round2_runtime.rs` | 原有公共读断言已覆盖事务回滚结果。 | `CREATE TRIGGER` 注入持久化失败 + `BEGIN IMMEDIATE` 阻塞 writer（真正的存储层故障注入）。 |

### 2.3 Media worker 测试

| 文件 | 处置 |
| --- | --- |
| `crates/dsh-copilot-media-worker/tests/media_domain.rs` | 帧 inspect 测试删除 evidence/sampling_plans/media_requests 直查：改由公共 inspect 的 reused/artifact id/错误码与失败后再次 inspect 仍复用同一批 artifact 断言；音频转写测试删除 evidence/media_analysis_runs 计数：改由公开 read 只返回一条 transcript + 再次 inspect reused 同一 evidence id。保留 migration/legacy schema 查询与 legacy 行种子（存储层例外）。 |
| `media_admin_domain.rs`、`media_rpc.rs`、`media_search.rs`、`media_maintenance.rs`、`host_infer_embedding.rs` | **接受为存储层测试例外**：这些测试验证 MediaCore 内部状态机/索引一致性，而 `media_tasks.diagnostic_code`、`media_coverage`、`media_analysis_runs`、`media_embedding_index_meta/vectors`、`media_search_fts/index_meta` 以及 `media_recon_jobs/snapshots` 没有对应公共读投影；部分（media_search）本身就是篡改 FTS/meta 后验证修复、`media_maintenance` 注入 recon 行。将其改走公共接口需要扩大 media 契约（W3 领域面），不属于本轮低风险质量债。已确认这些 SQL 只在 `tests/` 内，生产 TS 无 SQLite。 |

### 2.4 复查结论

- 新增/修改的测试断言全部走公共接口，除上述明确的存储层例外。
- 保留的例外已在 `docs/architecture/domain-contracts.md` F-10 条目更新说明。

## 3. Review smells（J01–J06）与 warnings

W8 独立部分没有对 W1–W3 正在修改的领域文件做大重构，避免冲突与行为回归；按 lead 约定以下 judgement-call smell 作为**接受的非阻断项**记录（不改行为）：

- **J01 promotion 单文件过大**：`promotion/mod.rs` 仍是单一领域模块（W1 正在改该文件）；拆分子模块纯机械但冲突风险高，且已有 golden/行为测试与明确函数分段，接受。
- **J02 conflict 写回手写 SQL/JSON**：W2 领域核心；已有合法 enum 映射修复、round3 行为测试与 golden 覆盖，重写 writer 属风险重构，接受。
- **J03 NewDecision 重复**：promotion 与 conflicts 各自构造 policy decision；两者输入形状/事务语义不同，抽取共享底层 writer 会触碰 W1/W2 热点，接受。
- **J04 prediction settlement 重复 rebuild**：均为 `changed` 时调用同一 `rebuild_calibration/meta`，未改 W2 文件；行为由 auto-settlement 测试覆盖，接受。
- **J05 media 测试读私有表**：见 §2.3；无公共投影的内部状态机断言接受为存储层例外。
- **J06 碰撞风险**：现有 golden 与 deterministic id 测试覆盖当前唯一性约束，本轮无新证据要求行为改动；接受（若后续有实际碰撞证据再按 bug 处理）。

本轮实际完成的低风险清理/提取：

- F-06 将“清理过期行”从 `execute_background_retention` 提取为 `purge_expired_terminal_jobs`（同一事务、先写 tombstone 再删），并抽出只读 `read_background_tombstones`；共享的事务边界使审计与删除不可分割。
- 删除 `src/background.rs` 两个从未使用的 `status_str`/`outbox_status_str`。
- 清理本轮引入的测试 warnings（`derived.rs` 未用 path、`governance_retention.rs` 未用 Result），并存在 `#[allow]` 之外的真实删除。

**Cargo warnings（接受理由）**：`cargo check --tests` 在 memory-core 仍报告既有 35 个 lib 类 warning（unused imports 位于 W1 正在改的 `credit/evaluation/verification`、dead-code 字段/helpers 属旧路径未用；contracts 0 warning；media-worker 的计数在磁盘满前未能可靠重测，本轮未引入新 warning）。W8 新增代码零 warning。未清理的 imports/dead helpers 为避免与 W1–W3 文件冲突及纯死代码删除风险而接受，行为与测试不受影响；这不是“warning-free”声明。

## 4. 实跑验证（合并 integration 后，最终 W8 树）

环境：Windows win32-x64 / Niubash，Node 26.14.0，pnpm 12.25.1，cargo 1.100.1；`CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432`。

| 命令 | 结果 |
| --- | --- |
| `pnpm typecheck` | **exit 0** |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` | **exit 0**；contracts **15**、architecture-boundaries **16**、memory **44**、media **62** → 合计 **137 passed / 0 failed** |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` | **exit 0**；**42 个 test-result 块，205 passed / 0 failed / 0 ignored**（基线 204，新增 1 条 tombstone 集成测试） |
| 单项（开发中）`cargo test ... --test background_jobs purged_terminal_background_jobs` | 1 passed |
| 单项 `pnpm --filter dsh-copilot-contracts test` | 15 passed / 0 failed |
| 单项 `node --test packages/memory/test/memory-core-retention.test.mjs memory-derived.test.mjs memory-core-retrieval.test.mjs` | 11 passed / 0 failed（含新增 tombstone napi 测试） |
| 单项 `cargo test ... --test media_domain` | 8 passed / 0 failed |

注：全量 cargo 通过后，工作区磁盘被并行 worktree 的 target 占满（D: 0 bytes free）；W8 删除了**自己 worktree** 的 debug target（约 9.9GB 派生文件）以便 lead 继续集成，未改源码/提交。之后未再声称新的构建结果；上表是删除前最终树的实跑输出。

## 5. 交付边界

- 本票交付 F-06 实现+契约+测试、F-10 明确清理/例外记录、低风险 smell 处理/接受理由、warnings 说明、文档。
- 仍由 lead 在所有 WP 合入后完成：最终双轴 review（e501f89→最终 tip）、`spec-67-final-acceptance.md` 5 checkbox 与最终验收报告、#67/#79 acceptance comment、#55 阻塞解除、Round4 issue/标签收尾。本分支不再新增 `deferred`。
