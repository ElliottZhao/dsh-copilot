# 记忆内核骨架：napi-rs `MemoryCore`（Issue #69）

> **#79 最终验收修订（2026-12-24）**：本文件是分票实现记录；其中“未完成/未验收/旧实现仍保留”等表述以 [Spec #67 最终验收报告](../acceptance/spec-67-final-acceptance.md) 为准。win32-x64 的 Node 26.14 与 DSH Electron Node 24.22 加载、真实 DSH 0.3.0-rc.5 clean profile 最小全链路、打包内容校验与迁移后性能基线已实测；跨平台/代码签名、未迁入 Rust 的能力与旧 342 条测试的逐条等价迁移仍未完成。

- 状态：已实现并完成 #73 宿主切换（默认 Cordis 插件走 napi-rs MemoryModule；旧 TypeScript 领域实现已删除）。未迁入 Rust 的领域能力与真实 DSH 验收缺口见 [memory-host-switch.md](memory-host-switch.md)。
- 日期：2026-12-23
- 上位决策：[ADR-0015](../adr/0015-host-agnostic-domain-seams-and-rust-core.md)、[#68 契约基线](domain-contracts.md)
- 范围：Rust napi-rs 原生模块、真实 SQLite 打开/迁移/完整性检查、`ingest → remember → recall` 垂直链路、TS `MemoryModule` napi 适配器与最小 Cordis 接线；不实现 #70–#72 的完整检索/治理/保留/可移植性规则。

## 1. 产物与结构

| 位置 | 职责 |
|---|---|
| `crates/dsh-copilot-memory-core` | Rust `MemoryCore` 内核与 napi-rs 导出。`src/migrations.rs` + `src/schema/` 显式 v1–v10 快照、合规列补丁、v10 完整性门；`src/engine.rs` 单写线程、有界读线程池、生命周期/取消/截止时间/锁；`src/ingest.rs`、`src/recall.rs`、`src/remember.rs` 用例；`src/napi_bridge.rs` napi-rs 类与 JSON 边界 |
| `packages/memory/src/adapters/napi-memory-module.ts` | `NapiMemoryModule implements MemoryModule`：加载 `.node`、显式 `Clock`/`Ids` 端口、`AbortSignal → cancel token`、`CallCtx.deadline` 透传、结构化 `DomainError` 解码；不含 SQL/SQLite/Cordis/`HarnessError`/schemastery |
| `packages/memory/src/core-plugin.ts`（包导出 `./core`） | 最小 Cordis 接线：`apply(ctx, config, runtimeOptions)` 打开 `MemoryCore`，`ctx.provide('copilotMemoryModule', module)`，`ctx.effect` 在卸载/热重载时 `close()`；`resolveMemoryCoreLedgerFile` 解析同一插件自有路径 |
| `packages/memory/scripts/build-native.mjs` | `cargo build --release` + 拷贝原生 addon 到 `packages/memory/native/dsh_copilot_memory_core.node`；按源文件 mtime 跳过最新产物，`--force`/`DSH_MEMORY_CORE_FORCE_NATIVE=1` 强制；`package.json#files` 包含 `native/*.node`，二进制不入库 |
| `packages/memory/test-support/fixtures/` | 旧 TS 快照生成的冻结数据库与黄金期望（见 §5）；旧生成脚本已随失效 import 删除，来源与刷新约束见同目录 `README.md`，测试不依赖旧 TS 代码 |
| `packages/memory/test/memory-core-*.test.mjs` | 经 `MemoryModule`/napi 适配器的真实 addon 契约测试与 Cordis 接线测试；`crates/dsh-copilot-memory-core/tests/engine.rs` 是 Rust 集成与黄金对照测试 |

`Node` 与 `Electron` 使用同一 Node-API 8 ABI addon；`build:memory-native` / `build:native` 可单独构建。当前本机验证路径为 `win32-x64`，其它平台由同一 cargo 源构建（产物文件名按平台在构建脚本中映射）。

## 2. Rust 内核

### 2.1 napi 接口

`require('.../dsh_copilot_memory_core.node')` 导出 `MemoryCore` 类与 `nativeProbe()`：

- `await MemoryCore.open(databasePath, optionsJson?)`：异步工厂，`optionsJson = { busyTimeoutMs?, readers? }`（默认 5000ms/2，`readers` 夹取 1..8）；失败抛带 `DSH_MEMORY_ERROR:` 前缀的结构化 `DomainErrorInfo` JSON。
- `await core.ingest(requestJson, ctxJson, runtimeJson?, cancelToken?)`、`recall(...)`、`remember(...)`：JSON 传输 `dsh-copilot-contracts` 中的 `MemoryIngestRequest`/`MemoryRecallRequest`/`MemoryRememberRequest`、`CallCtx`、结果 DTO；`signal` 运行时字段从不序列化。
- `await core.close()`：幂等；`core.cancel(token)`：同步把取消标记写入对应在途/预注册调用（可在 native 调用注册前到达，预取消集合防止丢失）。
- `govern`/`transfer`/`maintain` 已导出但固定返回 `UNSUPPORTED`（#72/#73 接入）；`ingest action:'turn'` 与 `remember action:'proposal'` 当前也返回 `UNSUPPORTED`，不伪造成功或自动激活。
- Rust 库类型 `MemoryEngine` 提供同一异步 API（不依赖 Node 的集成测试直接使用它）；napi 包装仅在边界做 JSON 序列化与错误编码。

### 2.2 所有权、SQLite 与迁移

- 内置 SQLite 由 `rusqlite` `bundled` 编译，启用 FTS5（打开时创建/删除 `temp.dsh_fts5_probe` 虚拟表验证）；不依赖 `node:sqlite`/`better-sqlite3`/外部扩展加载。#70 才加载 `sqlite-vec` 并拥有派生索引。
- 打开顺序：解析并创建父目录 → 进程内已打开路径登记 → 建/锁 `<database>.lock`（`fs2` 独占 advisory lock）→ 打开唯一写连接 → `PRAGMA journal_mode = WAL`（非 WAL 失败）、`synchronous = NORMAL`、`foreign_keys = ON`、`busy_timeout`、`secure_delete = ON`（检查返回 1）、`wal_autocheckpoint = 512` → `PRAGMA quick_check(1)` → 迁移/完整性门。同库第二个 `MemoryCore`（同进程或另一进程）或无法取得 SQLite 写锁均返回 `BUSY`（可重试）；`close`/进程退出释放锁。
- 迁移清单来自旧 TS 的同版本快照：`v1..v9`（`ledger.ts` `MIGRATIONS`）与单一 `v10`（`evaluation/records/recall-credit/decision/reflection/observations-pages/promotion-policy/verification/correct-forget/entities-conflicts/procedural-skills/world-model/views-control/team-acl/media-ref/ops` DDL，加 `legacy_record_bridge`）；v10 迁移内再幂等执行 `COMPLIANCE_COLUMN_DEFINITIONS`（106 列定义）与 `memory_record_versions(space_id, origin_ref)` / 索引。`PRAGMA user_version` 是权威；`schema_meta('schema_version')` 仅诊断同步。
- 迁移在一个 `BEGIN IMMEDIATE` 事务中按版本连续执行；SQL 失败、清单不连续、版本过新/未知、v10 缺表/索引/`sensitivity`/`retention_policy` 列、`quick_check` 非 `ok` 均 fail-closed 并 `ROLLBACK`：`MEMORY_MIGRATION_FAILED` 或 `MEMORY_LEDGER_UNAVAILABLE`（不可重试），不会留下半迁移对象或提升 `user_version`。已打开的旧 v9 账本原地升级，旧 v10 账本直接过同一个完整性门而不重跑 DDL。
- 错误从不拼接 SQLite 驱动文本（可能含路径/SQL/绑定内容）；只返回固定安全消息与封闭领域码。

### 2.3 并发、取消、截止时间与关闭

- 一个专用 OS 写线程（`dsh-memory-writer`）独占写连接，所有写命令由有界 `mpsc` 串行执行，每个写命令在独立短事务内完成。
- 默认 2 个（可配 1..8）专用 OS 读线程（`dsh-memory-reader`），各自持只读 + `PRAGMA query_only=ON` 连接；读请求不会排到写线程或 libuv 默认阻塞池后面。napi 异步方法通过 tokio 调度等待结果，JS 事件循环不被 SQLite 阻塞；`open`/`close` 的阻塞工作使用 tokio `spawn_blocking`。
- 取消：TS 适配器为每次调用分配单调 `cancelToken`，把 `AbortSignal` 的 `abort` 监听到 `core.cancel(token)` 并传入 native 调用；`cancel` 在注册前到达会写入预取消集合（测试可先 `cancel` 再调用）。检查点在命令开始、事务开始后/写入前、结果扫描每 64 行、提交前；取消返回 `CANCELLED`（不可重试）。事务已 `COMMIT` 后不再响应取消。
- 截止时间：`CallCtx.deadline` 是 ISO-8601 字符串，Rust 在相同检查点与系统 UTC 比较；到期返回 `DEADLINE_EXCEEDED`（按契约默认可重试）。宿主注入时钟用于业务时间戳（`runtime.now`），不用于截止时间的单调计时。
- 关闭：`close` 先把状态置为 Closing，拒绝新命令（`MEMORY_LEDGER_UNAVAILABLE`，不可重试，消息固定不含路径），等待所有已开始命令（`in_flight` 计数 + condvar）完成或回滚，再关闭通道、join 读写线程、释放文件锁与进程登记；并发/重复 `close` 幂等。已提交写入保持有效，未提交写入随事务回滚。GC 丢弃句柄时 `Core::drop` 也会 join 线程并释放锁。
- 线程循环与 napi 的 open/close 边界以 `catch_unwind` 捕获 panic 并映射为 `INTERNAL`/安全消息；napi 异步边界把 `DomainErrorInfo` 编码为固定前缀 JSON，TS 侧只接受封闭码与安全消息，无法解析时回退 `INTERNAL`，不携带原始异常文本。

### 2.4 已实现的领域语义（#69 最窄垂直链路）

`ingest envelope`：校验来源标签/ID/locator/hash/时间戳、敏感级 `normal|private`（`secret` 与疑似凭据内容返回 `MEMORY_CONTENT_BLOCKED` 且零写入）、块唯一 ordinal 与最多 1024 输入块；空白折叠归一、最多保留 32 个非空块、每块 500 字符/整封 16000 字符预算截断并设置 envelope/block `truncated`。默认来源信任与旧 TS 相同（`session_log` → `session_log`，其余外部来源 → `external_untrusted`）。未给 `scope` 时优先 `Actor.scopes` 里的 task，其次 session，否则 `MEMORY_SCOPE_UNAVAILABLE`；显式 scope 必须精确在 `Actor.scopes` 内（授权由宿主提供的 Actor 派生，不接受模型参数；缺失为 `FORBIDDEN`）。

显式快照键为 `(scope, sourceKind, sourceId, sourceLocator, sourceHash)`：同一 active 快照重复摄取返回 `reused:true`、同一 `envelopeId`/`evidenceIds`/`acceptedBlocks`，不新增任何行也不消耗宿主 ID；默认 `sourceHash = sha256(JSON(canonical blocks))`（字段顺序/空白归一与旧 TS `computeSourceHash` 对齐，冻结旧信封可被新内核识别复用）。新快照在同一来源下使旧 active 信封 `stale=1, stale_reason='newer_snapshot'` 并写入 `previous_envelope_id` 链；每个保留块写入一条 `evidence`（`source_ref=locator`、`content_hash=sha256(content)`）与一条 `memory_envelope_blocks`（复用该证据 ID）；信封、块、证据在同一 `BEGIN IMMEDIATE` 事务提交，取消/截止/失败整体回滚。

`remember candidate`（为打通完整垂直链路提供的最小写入）：只接受 `candidate`；`proposal`（含 `attemptAutoActivate`）返回 `UNSUPPORTED`，不存在任何 TS/Rust 自动激活捷径。校验内容（≤4000 字符、疑似凭据拦截）、`confidence∈[0,1]`、predicate、最多 8 个 `evidenceRefs`（必须存在于 Actor 可授权 scope 且非 secret）；有引用时链接到这些证据并以其一为 primary，无引用时创建 `manual_candidate` 证据。写 `commitments(status='candidate', source_trust='model_submitted', policy_version='memory-governance/v2', policy_id='memory.governance', generator_version='dsh-copilot-memory/governance-1')`、`commitment_evidence` 与首条 `commitment_revisions`，返回与 recall 相同的 `MemoryRecord` 读模型。

`recall`（#69 基本作用域召回，**不含** #70 的 FTS5/vec0/图/融合重排）：`scopes` 省略时取 `Actor.scopes` 全量；显式 `scopes` 必须非空且每一项都在 `Actor.scopes` 内，否则 `FORBIDDEN`/`MEMORY_INVALID_INPUT`。扫描 commitments（受作用域、`kinds`、`statuses`、`includeHistory` 与有效性、`asOf`、证据敏感级约束），沿用旧 TS 回退路径的确定性本地词法评分（整句小写子串 +100、按 `queryTerms` 分词每命中 +2、active +1；排序分数降序 → `updatedAt` 降序 → `id` 升序）。`MemoryRecord` 字段与 `flags`（candidate/disputed/stale/expired/notYetValid/historical/userConfirmed）、`actionable`、`evidenceIds`（primary 优先、`commitment_evidence` 关联顺序，缺失时回退主 `evidence_id`）与旧 TS 冻结结果一致；`sourceTrust`/`policyVersion`/时间均为持久化值。`pinned` 本切片恒为 false（旧 versioned record bridge 的 pin 迁移属后续票）。

`recall` 输出预算：默认 `limit=5`、`maxChars=2400`、派生 `maxTokens=floor(maxChars/4)=600`（与旧默认预算一致）；`maxChars < 20` 返回 `BUDGET_EXCEEDED`（不可重试）；可容纳时按旧 `boundedText` 截断摘录，无法容纳更多条目时停止并设置 `truncated:true`、`degraded:['budget-exhausted']`。`budget` 总是返回实际使用量；`deep:true` 当前不调用重排，返回 `reranked:false, degraded:[..., 'deep-unavailable']`；`notice` 为黄金契约的固定不可信历史提示。空/全空白 query、非法 `limit`/`asOf` 返回 `MEMORY_INVALID_INPUT`。

### 2.5 错误码映射（摘要）

| 场景 | 领域码 | 默认可重试 |
|---|---|---|
| 请求/上下文 JSON 或字段非法、空查询/非法过滤 | `MEMORY_INVALID_INPUT` | 否 |
| 空 principal | `UNAUTHENTICATED` | 否 |
| 请求 scope 越出 Actor.scopes / 空 Actor.scopes | `FORBIDDEN` | 否 |
| 无可用默认 task/session scope | `MEMORY_SCOPE_UNAVAILABLE` | 否 |
| 疑似凭据/secret 内容 | `MEMORY_CONTENT_BLOCKED` | 否 |
| 预算过小（`maxChars<20`） | `BUDGET_EXCEEDED` | 否 |
| 取消 | `CANCELLED` | 否 |
| 截止时间到期 | `DEADLINE_EXCEEDED` | 是（契约默认） |
| SQLite 写锁/打开锁竞争 | `BUSY` | 是 |
| 关闭后调用；损坏/不可读账本；缺 FTS5 | `MEMORY_LEDGER_UNAVAILABLE` | 否（读取/打开瞬态 SQLite 失败按契约默认映射） |
| 迁移失败/版本过新/缺对象/回滚 | `MEMORY_MIGRATION_FAILED` | 否 |
| 写事务失败 | `MEMORY_LEDGER_WRITE_FAILED` | 否 |
| 未实现用例（govern/transfer/maintain/turn/proposal/deep 重排） | `UNSUPPORTED`（deep 为降级标记） | 否 |
| 宿主未提供运行时时钟/ID 或不足 | `HOST_PORT_FAILED` | 是（契约默认） |
| 线程 panic/内部异常/未知 native 错误 | `INTERNAL` | 否 |

消息有界且只含固定安全文本，不包含绝对路径、数据库文件名、查询、记忆内容、SQLite 原始错误或凭据。TS 适配器把 `DomainErrorInfo` 还原为 `dsh-copilot-contracts` 的 `DomainError`（普通 Error 子类），供 #73 映射回既有 `MemoryError` 码。

## 3. TypeScript 适配器与 Cordis 接线

`NapiMemoryModule` 实现 `MemoryModule` 的六个用例方法：`ingest`/`remember`/`recall` 走真实 native；`govern`/`transfer`/`maintain` 也进入 native 并得到 `UNSUPPORTED` DomainError。适配器只做：

- 通过 `createRequire` 加载 `.node`（默认 `<package>/native/dsh_copilot_memory_core.node`，支持 `addonPath`）；校验 `nativeProbe()`；加载/形状失败为不可重试 `MEMORY_LEDGER_UNAVAILABLE`，不泄露路径。
- 显式 `Clock`/`Ids` 端口（默认 UTC 时钟 + `crypto.randomUUID()`）：`runtimeJson.now` 由 `Clock.now()` 提供；ID 由 `Ids.next(prefix)` 预分配批次——envelope 写 1 个 `envelope` + 最多 32 个 `evidence`；remember candidate 有 refs 时 1 个 `record`，无 refs 时 `evidence` 后 `record`。Rust 复用/失败路径不消耗未用 ID；这是对 `Ids` 端口的批量桥接，后续可变命令可沿用或改为异步回调端口。
- `CallCtx` 只序列化 `actor/purpose/requestId/deadline`，`signal` 保持运行时对象；`AbortSignal` 已中止或调用中 `abort` 都转成 `CANCELLED`。关闭后的调用在适配器立即拒绝，同时 Rust 也独立拒绝。
- 错误解码只接受封闭 `DomainErrorCode`、字符串消息与布尔 `retryable`；否则 `INTERNAL`。

`core-plugin.ts` 的 `apply(ctx, config = {}, runtimeOptions = {})`：`config` 可给 `databasePath`/`busyTimeoutMs`/`readers`；`runtimeOptions` 给 `clock`/`ids`/`addonPath`。打开成功后注册 native 句柄清理 effect 与 `ctx.provide('copilotMemoryModule', module)` effect；Cordis 卸载/热重载等待 `close()`，服务名移除，可立即在同一路径重新挂载。旧 `packages/memory/src/index.ts`、`MemoryService`、旧工具与旧测试未改动；根 bundle 不自动切换（#73 做）。

## 4. 验证命令与当前结果

以下命令均在 worktree 根执行；本机实际执行结果如下（不把静态计数当作运行结果）：

```sh
pnpm --filter dsh-copilot-contracts build
pnpm --filter dsh-copilot-memory build          # tsc + cargo release + 拷贝 native/*.node
pnpm --filter dsh-copilot-memory typecheck
node --test packages/memory/test/memory-core-contract.test.mjs packages/memory/test/memory-core-plugin.test.mjs
cargo test --manifest-path crates/dsh-copilot-memory-core/Cargo.toml --offline
node --test test/architecture-boundaries.test.mjs
pnpm test                                       # 旧 TS/契约/边界/新内存测试全量
pnpm typecheck
pnpm test:cargo                                 # contracts + memory-core Rust 测试
node packages/memory/scripts/smoke-native.mjs  # Node 真实 addon 冒烟
ELECTRON_RUN_AS_NODE=1 '/d/DeepSeek Harness/DeepSeek Harness.exe' packages/memory/scripts/smoke-native.mjs
```

本机执行观察：

- Rust `crates/dsh-copilot-memory-core` 集成测试 9/9 通过：新库打开/关闭、第二实例 BUSY、ingest→remember→recall（含幂等/作用域/预算/校验/预取消/过去截止时间/关闭）、外部 SQLite 写锁下的 BUSY 与 close 等待在途、8 路并发重复 ingest 串行化为单一信封、损坏/版本过新/v4 缺表回滚/v10 不完整门失败、冻结 v10 黄金 10 例、v9 原地迁移 + 原数据/黄金 10 例 + 旧信封快照复用。
- `node --test packages/memory/test/memory-core-contract.test.mjs packages/memory/test/memory-core-plugin.test.mjs`：6/6 通过。
- `pnpm test`：contracts 11 + 架构边界 6 + memory 428（含新 6 个 native 测试；旧记忆测试仍全绿）+ media 124 全通过。
- `pnpm typecheck` 全通过；Rust contracts 6 与 memory-core 9 测试通过。
- 真实 addon 加载：Node `v26.14.0`（NAPI 10）与 DSH Electron `44.11.5` 的内置 Node `24.22.3`（NAPI 10）执行 `smoke-native.mjs` 均输出 `ok:true` 并完成 ingest→remember→recall。Node 22.18 本机未单独安装/运行，未声称实测；napi-rs 使用 Node-API 8（在 Node 24/26 上可用），Electron Node 24 与 Node ≥22.18 的 CI 矩阵仍需 #73/发布阶段补跑。

## 5. 冻结旧账本与黄金对照

- `packages/memory/test-support/fixtures/legacy-v10.sqlite`：在集成分支 tip `a13c1c4` 的旧 TS 代码上用 `MemoryLedger` 写入确定性证据、承诺、session_log 信封并建 `MemoryService` 生成真实 FTS5 派生索引（90 个表含 v1–v10 + FTS 影子表）。
- `legacy-v9.sqlite`：同上文件的 v9 形态（删除 v10 对象/FTS 派生表、`user_version=9`、`schema_meta=9`），用于验证旧账本原地升级补全 v10 且不丢旧证据/承诺/信封。
- `legacy-recall.expected.json`：由旧 TS `MemoryService.search` 在固定时钟 `2026-12-23T11:00:00.000Z` 产生的 10 个查询结果，归一化为新 `MemoryRecallResult`/`MemoryRecord` 形状（含 evidenceIds、flags、budget）；并记录旧 session_log 信封的 canonical `sourceHash`/块，用于新内核 ingest 幂等复用断言。
- 测试先把冻结文件复制到临时目录再打开（绝不修改仓库内 fixture）；Rust 集成测试与 JS 契约测试都对照同一黄金 JSON。夹具生成脚本留作来源证明，不参与测试执行。

## 6. 已知边界与后续扩展点

- **#70 检索**：当前 `recall` 是旧回退路径的本地扫描/评分；`commitment_fts`（旧库 FTS5 表）与 `sqlite-vec` 扩展尚未加载到 Rust 内核；`deep` 尚无重排端口，只返回显式降级。扩展点：替换 `crates/dsh-copilot-memory-core/src/recall.rs` 的查询实现，复用同一有界读线程池、取消检查点、DTO/黄金对照；在 `open` 加载 pinned `sqlite-vec` 并校验版本；通过 napi 宿主端口接入 embedding/rerank 结果只读入账。
- **#71/#72 治理/保留/可移植性/维护/后台**：`govern`/`transfer`/`maintain` 现在显式 `UNSUPPORTED`；schema v10 表已完整迁移，后续把状态机、硬删除/保留审计、导出/导入、索引重建/VACUUM、outbox/后台队列与 LLM/技能端口回调接到写线程串行事务中；`remember proposal`/`turn` 的模型抽取只能作为候选输入，不能直接写 active。
- **#73 宿主切换（已完成，含缺口）**：默认 `packages/memory/src/index.ts` 打开唯一 napi `MemoryModule`，工具/pre-step/捕获/子代理任务经验/技能 outbox/设置 remote 均经新接口；`NapiMemoryAdministration` 在 `adapters/memory-admin.ts` 提供管理角色；旧 TS 领域文件、旧测试、旧 eval 与 SQLite 运行时依赖已删除。未迁入 Rust 的反思/世界模型/observations-pages/评测等能力、默认 MemoryModels 抽取编排、控制面与真实 DSH clean-profile 验收未完成，详见 [memory-host-switch.md](memory-host-switch.md)。
- **确定性时钟/ID**：当前通过每次调用的 `runtimeJson` 批传 时间戳 + 预分配 ID；`Clock.monotonicNowMs` 尚未用于截止时间，截止时间使用系统 UTC 比较；真实宿主可提供不同 `Clock`/`Ids` 实现。若后续命令需要动态数量 ID，应扩展显式端口而不是在 TS 里计算业务数量。
- **所有权边界**：`dsh-copilot-contracts` 仍无运行时依赖；新适配器不含 SQL/spawn/fetch，`architecture-boundaries.test.mjs` 扫描通过。原生 `.node` 与 `.lock` 不入库；构建 requires Rust toolchain/MSVC on Windows；napi-rs native panic/segfault 仍可能终止宿主（Rust 线程 panic 已捕获映射，但进程级段错误不可恢复）。旧侧 `better-sqlite3`/`sqlite-vec` 依赖仍在，待 #73 删除。
