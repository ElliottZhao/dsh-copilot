# Follow-up：存储、WAL、物理删除、规模压力与 SQLite 运行时加固

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 分支/工作树：`followup-storage-hardening` / `.agents/worktrees/followup-storage-hardening`。
- 起点：`feat/dsh-copilot-memory-v1` @ `04af78b`；实现提交 `6b80404`、文档提交 `e07694b`；收尾先合并 `ce3bf3a`（merge `c0b456b`），随后再次合并已推进的最新 tip `aa6f1fb`（merge `529777e`）。
- 范围：工单 #15 §7 第 3–6 项（规模、并发、WAL/物理擦除、Windows `sqlite-vec` DLL 锁、`better-sqlite3` 后备再评估）。不改 schema（仍为 v8），不改默认 `recallBudgetMs`/`deepSearchBudgetMs`，不推送、不合并集成分支、不关闭 issue。

## 1. 结论摘要

| 项目 | 结果 |
| --- | --- |
| 硬删除/保留期清除残留 | 每条连接启用 `PRAGMA secure_delete=ON`；硬删除提交后执行有界 `wal_checkpoint(TRUNCATE)`；保留期清扫后同样 checkpoint；`runStorageMaintenance({compact:true})` 可在事务外显式 `VACUUM` 回收空页。测试扫描插件自有目录全部文件，删除标记在 DB/WAL/SHM 中均不存在，关闭重开仍可读且索引一致。 |
| WAL 增长 | `PRAGMA wal_autocheckpoint = 512` 页（约 2 MiB 阈值）；300 次普通写入期间 WAL 高水位实测约 2.2 MB，不再无界累积。大批量单事务（全量重建）可暂时把 WAL 文件高水位推到 9.59 MB；显式维护后截断为 0。 |
| 多进程/锁竞争 | 真实子进程测试：pinning reader 下硬删除在约 250 ms 有界等待后成功并返回 `wal-checkpoint-busy`；`busy_timeout` 等待写锁成功；0 超时写者得到干净 `MEMORY_LEDGER_WRITE_FAILED` 且无部分行；3 个子进程各写 25 行全部落盘，`integrity_check=ok`，冷重开一致。 |
| Windows `vec0.dll` 生命周期 | 真实生产路径加载后在进程模块列表可见，`ledger.close()` 后卸载；加载期间原地覆盖返回 `EBUSY`、删除返回 `EPERM`，允许重命名但进程继续使用旧映像；关闭后可覆盖并重开加载 `v0.1.9`。 |
| `better-sqlite3` 后备 | 在本环境（Node v26.14.0 / win32-x64）`better-sqlite3@13.2.0` 可安装并加载 SQLite 3.54.1；已实现窄适配器与 `optionalDependencies`，真实子进程屏蔽 `node:sqlite` 时自动切换并完成 FTS5/vec0/删除/维护/跨驱动重开；两类驱动都缺失时明确降级。 |
| 规模基准 | 2000 条承诺、1024 维真实 `vec0` 向量、6000 条显式关系（10000 条派生边）、全量重建、导出/导入、冷重开全部正确；具体耗时/内存/文件大小见 §3。 |

## 2. 实现

### 2.1 secure_delete、WAL 与维护 API

- `MemoryLedger` 打开连接后在迁移前设置：`journal_mode=WAL`、`synchronous=NORMAL`、`foreign_keys=ON`、`busy_timeout`、`secure_delete=ON`（并读回确认）、`wal_autocheckpoint=512`。每条插件连接都设置，不依赖 SQLite 编译默认值。
- `MemoryLedger.checkpoint(mode='TRUNCATE')`：使用 `PRAGMA wal_checkpoint(TRUNCATE)`；为不把长等待强加给删除/保留期路径，checkpoint 期间临时把本连接 `busy_timeout` 夹到 `min(busyTimeoutMs, 250)`，结束后恢复配置值。返回 `{ok,busy,logFrames,checkpointedFrames,errorCode?}`，忙或失败不抛到已提交写入。
- 硬删除 `purgeCommitment`：原有单事务级联不变；提交后调用 checkpoint。成功无警告；读者阻塞时删除仍成功，结果 `warnings` 含 `wal-checkpoint-busy`（失败 `wal-checkpoint-failed`），状态记录 `checkpointBusyCount/lastCheckpointBusy`。
- `runRetention()`：过期摘要在事务内清除，事务后同样 checkpoint，使被清除的摘录旧 WAL 帧不再留在插件文件里；测试用“仅证据摘录含标记、承诺正文不含标记”验证。
- 新公开方法 `MemoryService.runStorageMaintenance({compact?:boolean})`：
  - 默认只做有界 checkpoint（`TRUNCATE`）。
  - `compact:true` 时先 checkpoint，再在无活动事务时同步 `VACUUM`，最后再 checkpoint；`VACUUM` 失败/忙映射为 `vacuum-failed`/`vacuum-busy` 警告，不破坏权威账本。
  - 返回 `MemoryStorageMaintenanceReport`：是否 compacted/busy、checkpoint 帧数、DB/WAL 前后字节、freelist 页前后、warnings、durationMs。
- `getStatus().storage` 新增：`backend`（`node:sqlite | better-sqlite3 | unavailable`）、`secureDelete`、`walAutocheckpointPages`、`checkpointCount`、`checkpointBusyCount`、`lastCheckpointAt`、`lastCheckpointBusy`；原有字段与状态不含路径/内容。
- 取舍：不在每次删除后自动 `VACUUM`（成本 O(数据库大小)，会占额外磁盘/临时空间并需要写锁）；自动路径只做有界 checkpoint，整库压缩由显式维护调用。

### 2.2 `better-sqlite3` 可选后备

- 新增 `packages/memory/src/sqlite-backend.ts`：最小同步适配面 `exec / prepare().run/get/all / close / loadExtension`。`node:sqlite` 仍为默认；仅当其模块无法加载/导出 `DatabaseSync` 时尝试 `require('better-sqlite3')`。
- 一旦选定驱动，打开/初始化/迁移失败原样传播，不在损坏、权限或锁错误上静默换引擎。两者都不可用时抛稳定 `sqlite-backend-unavailable`，插件仍加载但 `degraded` 含 `ledger-unavailable`、`storage.backend='unavailable'`、`failureCode='MEMORY_LEDGER_UNAVAILABLE'`，写入拒绝。
- `packages/memory/package.json` 新增 `optionalDependencies: { "better-sqlite3": "13.2.0" }`，并更新 `pnpm-lock.yaml`。`engines.node` 仍为 `>=22.18.0`（DSH/项目的运行时下限）；`better-sqlite3@13.2.0` 自身声明 Node >=22。该后备覆盖 Node 22+ 构建中缺少/禁用 `node:sqlite` 的情况，不宣称扩大旧 Node 主版本支持。
- 验证方式：`test-support/sqlite-backend-preload.cjs` 仅在测试子进程用 `DSH_MEMORY_TEST_DISABLE_SQLITE` 拦截模块加载（不改真实文件/安装包），`storage-fallback-worker.mjs` 挂真实插件。
- 本环境安装记录：首次添加时 D 盘仅余约 2.5 MB，D store 写入报 os error 112（`optionalDependencies` 当时被跳过）；清理可重建缓存/改用 C 盘隔离 store 验证 13.2.0 可安装并加载 SQLite `3.54.1` 后，释放空间并执行正常 locked install，最终工作树按 lockfile 下载 11.62 MB tarball 并正常链接 `better-sqlite3@13.2.0`。这同时说明：磁盘/native 安装失败时 optional dependency 可能缺失，无 `node:sqlite` 的运行时将只能降级。
- 真实后备测试结果：子进程 `backend='better-sqlite3'`、`secureDelete=true`、FTS5/vec0 可用、2 条向量 fresh、搜索/导出/硬删除均成功；删除后插件目录 marker 扫描为空、WAL=0；VACUUM `compacted=true, freelist=0, warnings=[]`；主进程换回 `node:sqlite` 冷重开同一账本，幸存者可搜、删除内容不可见、一致性通过。屏蔽两者时插件仍加载并降级，写入返回 `MEMORY_LEDGER_UNAVAILABLE`。
- 说明：复核阶段曾因未实现/未验证而撤回后备承诺（ADR-0002 原裁决）；本次按任务要求重新实际安装/接入/测试后更新 ADR。

### 2.3 sqlite-vec Windows DLL 生命周期

- 可重复脚本：`packages/memory/eval/verify-dll-lifecycle.mjs`（`pnpm --filter dsh-copilot-memory verify:dll` 先构建再运行，支持 `--json`）。测试 `sqlite-vec loads through the production ledger...` 每次回归。
- 实测（Windows x64，Node v26.14.0，`sqlite-vec@0.1.9`，`vec0.dll` 289,280 B）：
  - 真实 `MemoryLedger`+`RetrievalIndex` 加载成功，`vec_version()='v0.1.9'`，`process.report().sharedObjects` 列出 DLL；`ledger.close()` 后列表为空。
  - 对临时 DLL 副本加载后：原地覆盖 `EBUSY`、删除 `EPERM`；重命名允许且已加载连接仍返回 `v0.1.9`，随后恢复文件名正常。
  - 关闭数据库后：进程不再列出该 DLL；原地覆盖成功；新连接重新加载成功并返回 `v0.1.9`。
- 不可避免的 OS 影响：Windows 加载的 DLL 映像被锁定，任何仍打开含 vec0 账本的 DSH 进程都会阻止包管理器原地升级/重装/删除 `sqlite-vec` 原生包。升级前必须停止所有使用该插件账本的 Host 进程，再升级并启动；不能在 DB 打开时原地替换 DLL 期望热重载。重命名虽可能成功，但当前进程仍映射旧映像，不是安全的运行中热升级机制。
- 未验证：不同版本 ABI 之间真实升级、同一进程多份不同路径/版本 DLL 同时加载；脚本不对已安装 `node_modules` 文件做破坏性改名。

### 2.4 测试与并发 worker

- 新增 `packages/memory/test/storage-hardening.test.mjs`（9 项）：物理擦除+压缩/重开、后备/双缺失降级、保留期摘录清除、WAL 增长上界、pinning reader 忙处理、多进程锁等待/0 超时/重试、3 子进程并发写+冷重开、DLL 生命周期、存储基准 CLI 输出与隐私。
- 并发 worker：`test-support/storage-concurrency-worker.mjs` 通过 stdin 屏障同时启动，独立挂载插件写同一 SQLite 文件，返回每个进程的 committed/ids/errors；父进程用 `PRAGMA integrity_check`、逐 id 读取、逐唯一 token FTS 查询、一致性校验核对。

### 2.5 规模基准脚本

- 新增 `packages/memory/eval/benchmark-storage.mjs`；根 `pnpm bench:memory:storage -- ...` 或 `packages/memory` `pnpm benchmark:storage -- ...`。
- 默认：`--commitments 2000 --dimension 1024 --relations 6000 --queries 24 --warmup 4`；可调 `--json --report <path>`。
- 流程：逐条 `rememberCandidate`→`confirm`→`relate` 显式图→固定 provider 初始向量同步→全量 `rebuildRetrievalIndex()`→4 预热+24 查询（本地词法/混合向量）→`exportMemories()`→显式维护压缩→关闭→新 home `importMemories()`→一致性→冷重开并设置同空间 provider→一致性。向量/模型为本地确定性 JS 计算，全程离线守卫且离线断言 `networkAttempts=0`；报告只含数值/固定标签/稳定码，`privacy.contentFree=true`。
- 基线无回归依据：所有既有测试保持通过，合并最新 tip 后总计 163/163（含本 follow-up 9 项）；基准/计时只做记录，不作为 CI 硬阈值（CLI 仅以正确性/离线/内容无关 gate 退出码）。

## 3. 实测规模结果（win32-x64，Node v26.14.0；在 `c0b456b` 上采集，随后合并 `aa6f1fb` 并重跑全部测试）

完整 JSON 报告：`docs/implementation/storage-scale-benchmark-report.json`。主机在两次运行间有负载差异；以下为合并 `ce3bf3a` 后的最终一次报告。后续 `aa6f1fb` 只改 portability 稀疏数组校验/证据/测试，不改存储、基准或报告采点；合并后全套测试与离线评测已重新通过。

| 阶段/指标 | 实测 |
| --- | --- |
| 数据集 | 2000 承诺（全部确认 active）、2000 证据、4000 修订、6000 显式关系、10000 派生图边、2000 条 1024 维向量；4 预热+24 计时查询 |
| 写入种子 | 2000 次 `rememberCandidate` 总计 18,708.758 ms，mean 9.352 ms / p95 19.679 ms；2000 次 `confirm` 总计 34,139.282 ms，mean 17.068 ms / p95 25.402 ms |
| 稠密图 | 6000 次 `relate` 总计 28,236.382 ms；派生图边 10000 |
| 向量初始同步 | 2000 条/63 批，2,379.685 ms，fresh=2000/pending=0/stale=0 |
| 全量索引重建 | 3,366.925 ms（126 批）；FTS 2000、图 10000、向量 2000、`ledgerIntact=true` |
| 查询延迟（24 样本） | 本地词法：mean 39.958 / p50 38.97 / p95 49.034 ms；混合向量：mean 39.887 / p50 38.943 / p95 49.535 ms（均含真实 FTS/图/vec0 与 JS 合成 query 向量；不代表真实网络） |
| 导出 | `exportMemories` 50.646 ms；JSON 7,934,962 B（2000 承诺/2000 证据/4000 修订/6000 关系） |
| 显式维护压缩 | 190.723 ms，`compacted=true,busy=false,warnings=[]`；DB+WAL 33,045,064 → 22,908,928 B（DB 23,457,792→22,908,928；WAL 9,587,272→0；freelist 3→0） |
| 导入到全新 home | 380.221 ms；承诺/证据/修订/关系=2000/2000/4000/6000，FTS=2000、图边=10000、一致性通过；容量 DB 13,737,984 B + WAL 9,418,352 B |
| 冷重开 | mount 9.765 ms；首次本地搜索 16.985 ms；设置同空间 provider 25.571 ms；首次混合搜索 36.281 ms；一致性 50.311 ms；active=2000、FTS=2000、向量 fresh=2000、图 10000，最终 DB 22,908,928 B / WAL 0 |
| 进程内存 | 启动 RSS 67,887,104 B；种子后 151,322,624 B；重建后 247,476,224 B；查询后 285,687,808 B；导入后 312,684,544 B；冷重开后 313,212,928 B；`process.resourceUsage().maxRSS=362,172 KB`（含 Phase 间未强制 GC 和多挂载峰值，不是泄漏证明） |
| 隐私/离线 | `networkAttempts=0`、`privacy.contentFree=true`、correctness 全 true |

### 3.1 WAL 高水位与维护证据

- 300 次小写入（`wal_autocheckpoint=512`）期间 WAL 最大 2,195,992 B；测试断言不超过 `(512+256)*4096` 字节，之后维护截断为 0。
- 大账本种子后 WAL 2,245,432 B；向量同步后一次 WAL 0（自动 checkpoint 重置）；全量重建作为单个大事务写入较多页面，WAL 高水位 9,587,272 B，显式维护后 WAL 0。说明：自动阈值约束的是累计帧数，不是单个巨型事务的峰值文件大小；若需要立即回收，调用 `runStorageMaintenance()` 或正常关闭最后一个连接。
- 合并后 `pnpm typecheck`、`pnpm build`、`pnpm test` 结果见 §5。

## 4. 多进程/锁竞争证据

- 锁等待：父进程对同一账本 `BEGIN IMMEDIATE`，子进程以 `busyTimeoutMs=2500` 写 1 条；释放后子进程 committed=1、errors=[]。
- 0 超时：父进程持锁时，`busyTimeoutMs=0` 子进程返回 `errors=['MEMORY_LEDGER_WRITE_FAILED']`、committed=0、ids=[]；父进程计数未增加，无部分行；释放后重试成功且重建/一致性通过。
- 并发写：3 个子进程（alpha/beta/gamma）各写 25 条，使用 10s `busy_timeout`，屏障同时开始；全部 committed=25、errors=[]、无重复 id（总计 75 条）；父进程逐 id 可读、逐唯一 token FTS 可搜、显式重建后 FTS 索引 75 且一致性通过；关闭后 raw `integrity_check=ok`、冷重开计数 75、一致性通过。
- 观察到的边界：每个子进程独立的 `GraphIndex` 是惰性派生视图；跨进程写入后原进程的一致性校验会先报告 graph 缺失/签名漂移，直到 search/rebuild/重开触发 `syncIfNeeded`。测试在核对一致状态前显式调用 `rebuildRetrievalIndex()`，不把“派生图实时跨进程同步”当成已有保证。

## 5. 验证命令与结果（合并最新 tip `aa6f1fb` 后）

```sh
pnpm typecheck          # exit 0
pnpm build              # exit 0
pnpm test               # 163 tests / 163 pass / 0 fail（含本 follow-up 9 项 + host hardening 5 项）
node --test packages/memory/test/storage-hardening.test.mjs   # 9/9 pass
node packages/memory/eval/verify-dll-lifecycle.mjs --json     # exit 0, ok=true
node packages/memory/eval/benchmark-storage.mjs --json --report docs/implementation/storage-scale-benchmark-report.json  # exit 0, correctness.ok=true
pnpm --filter dsh-copilot-memory eval -- --json                 # 既有离线评测保持 7/7 场景
```

## 6. 客观限制与未覆盖风险

1. **物理擦除边界**：保证只覆盖插件自有数据目录内当前 SQLite 数据库、WAL 与 SHM 的活动文件字节（`secure_delete` + checkpoint）。OS 快照/卷影复制/还原点、系统备份、文件系统日志/未分配空间、SSD 磨损均衡/Wear leveling 副本、swap/hibernation、内存转储、崩溃转储、外部备份或用户复制的旧导出、以及其它进程持有的旧文件副本不在保证内；全盘加密/安全擦除不在 v1 范围。
2. **Checkpoint 忙与崩溃窗口**：存在 pinning reader 时硬删除成功但 WAL 旧帧可暂时保留（已断言并返回 warning），直到读者释放且后续 checkpoint/关闭；进程在提交后、checkpoint 前崩溃的窄窗口也可能让旧 WAL 帧留存到恢复后的后续回收。没有后台守护进程强制擦除；`secure_delete` 只保证 SQLite 删改页面时清零，不替代 OS 级介质擦除。
3. **VACUUM 成本**：`compact:true` 是显式 O(DB 大小) 操作，需要额外临时空间/写锁；只受 250 ms 忙等待约束而非时间上界，大库上可能耗时明显；自动硬删除/保留期只 checkpoint 不压缩。若长期运行需要定期压缩，应由操作者/后续任务在维护窗口调用，当前不自动周期 VACUUM。
4. **多进程不是正式部署模型**：ADR-0002 仍是单 Host/单写者；本次测试证明 WAL+busy_timeout 下“协作式、不相交行的并发写”可串行化且不丢数据，但不代表多 Host 同时长期运行受支持。跨进程派生图惰性同步、向量空间切换、后台 capture 任务、迁移竞争、崩溃时写队列压力均未做产品级协调/保证；0 超时时写者必须自行重试。
5. **规模样本有限**：最大实测 2000 承诺/2000×1024 维向量/6000 显式关系（10000 派生边）/24 查询，单机单次运行；未覆盖数万级承诺、超大导出/备份副本、线性 `asOf` 最坏路径、低内存、并发查询线程、多轮长时间 soak 或真正 BGE 网络延迟。计时含本地 JS 合成向量计算，不同机器/负载会波动；内存含多阶段挂载与未强制 GC 峰值，只作量级记录。
6. **DLL 生命周期**：见 §2.3；只验证当前 0.1.9 Windows x64 on Node 26.14.0。未验证版本间 ABI 升级、旧维度 vec0 表磁盘回收策略变化、POSIX 语义或同一进程多版本共存。`better-sqlite3` 原生二进制同样受原生加载/平台 ABI 约束，但本次未单独测其升级锁。
7. **后备限制**：`better-sqlite3` 是 optional native dependency；目标平台无可用预编译/编译工具链时可能安装跳过。若 `node:sqlite` 存在但自身打开/扩展加载失败，代码不会回退（有意的 fail-closed）；若两者都缺失则插件只能降级不可写。Node 版本下限仍为 >=22.18；未在 Node 20/24 Electron 完整宿主、Linux/macOS 或其它架构实测后备。
8. **安全/隐私报告**：基准和生命周期报告内容无关/无路径，仅覆盖合成固定数据；不影响宿主日志、备份或操作者自行保存的 stdout/report。

## final-fixes 补充（2026-12-22）

- `followup-final-fixes` 在硬删除路径上补了并发 fence：`forget`/`forgetForOwnerConsole` 在 purge 前 abort 进行中的向量同步，向量批次与写事务逐项复核当前行/policy；删除后若后台 embedding 或 consolidation 迟到完成，不会写回已删内容的向量或派生 artifact。详见 `review-fixes.md` 的 R1 状态与 `test/followup-final-fixes.test.mjs`。
