# ADR-0002：用单一 SQLite 文件承载权威账本与多模索引

> **2026-12-23 架构迁移修订（[ADR-0015](0015-host-agnostic-domain-seams-and-rust-core.md)）**：本 ADR 的实现形态条款以 ADR-0015 为准。领域规则已决定归 Rust 领域内核（记忆 = 宿主进程内 napi-rs 原生模块；媒体 = 插件拥有的本地 RPC worker）；文中出现的 Cordis 插件、`MemoryService`/`MediaService`、TS 编排、`node:sqlite`/`better-sqlite3`、工具接线、技能/凭据/存储接入等，均指 TypeScript 宿主适配器及其背后的宿主无关领域接口，旧 TS 领域实现整体退役。业务语义与安全护栏未改动，冲突处以 ADR-0015 为准。

- 状态：已接受（Q33 原型门槛于 2026-12-22 通过；`node:sqlite` 为主运行时；`followup-storage-hardening` 重新实测可选 `better-sqlite3` 后备并更新决定 2）
- 日期：2026-12-22
- 关联：设计访谈 Q4、Q7、Q9、Q12、Q24、Q27、Q28、Q32、Q33。

## 上下文

记忆需要同时保存证据/承诺/修订、全文、向量和图关系；宿主的 `storageDomain` 只有 JSON 后端，没有多记录事务、二级索引或跨进程锁。单独的图数据库或向量库会增加安装体积、原生依赖、事务/删除不一致与部署复杂度。

已核实：DSH 0.3.0-rc.4 的本机 Electron 运行时为 Node 24.22.3，`node:sqlite` 可导入，FTS5 与递归 CTE 实测可用，`allowExtension` 入口存在；`sqlite-vec@0.1.9` 的 Windows 平台包仅约 0.29 MB（pre-v1）。候选对比表明目前没有已验证的成熟单库能同时覆盖原生图/Cypher、向量、全文、Windows 与离线；SQLite 单文件是当前最小风险、最贴近“减少分发部署复杂度”的方案。**Q33 原型已实际加载 `vec0.dll` 并通过同库多模验证，详见下文“原型验证结果”与 `packages/memory/prototype/sqlite-multimodal/`。**

## 决定

1. **同一 SQLite 文件是插件唯一权威长期记忆存储和索引域**：证据、承诺、修订、关系边、FTS5 全文索引、`vec0` 向量索引都放在同一文件；图关系用节点/边表 + 递归 CTE 查询，不引入独立图数据库/Cypher 引擎。
2. **主运行时与已验证后备**：默认且优先使用 `node:sqlite`（`allowExtension: true` 加载经过校验的 `sqlite-vec`），包声明仍要求 Node `>=22.18.0`、DSH `0.3.x` Electron 运行时；固定并校验依赖版本与扩展 ABI。`followup-storage-hardening` 复核时，原“正式撤回后备”的决定因测试环境发生变化而被重新评估：`better-sqlite3@13.2.0` 作为 `optionalDependencies` 安装、Node 26.14.0/win32-x64 实际加载 SQLite 3.54.1，通过窄同步适配器（`src/sqlite-backend.ts`）在 `node:sqlite` 模块无法加载/导出 `DatabaseSync` 时自动接管，并完成真实 FTS5/vec0/删除/维护与跨驱动重开测试。后备仍受 Node ≥22、平台原生预编译/编译可得性约束，不扩大旧 Node 主版本支持；一旦选定驱动，打开/迁移/权限/损坏/扩展错误直接传播，不在这些错误上切换引擎；两者都不可用时插件明确报告 `ledger-unavailable` 降级并拒绝写入。`node:sqlite` 仍是默认与推荐运行时；若未来 ABI/安装矩阵无法维持，可移除 optional dependency 并回退到“仅 `node:sqlite` + 不可用时降级”的行为。
3. 文件位置在 `DSH_HOME` 下的插件自有数据目录（由 `dsh-home-paths` 规范定位）；不使用 `ctx.storageDomain` 承载记忆事实。采用单写者/WAL、短事务、显式 schema 版本与迁移，不允许同一文件被多个 Host 进程并发写入。
4. 派生向量是**可丢弃视图**：必须记录 embedding 模型、维度与分块/版本；切换模型时全量重建，不混用不同模型的向量空间；删除/撤回随账本级联清理 vec0、FTS5 与边索引。
5. **原型门槛与已选运行时（Q33）**：
   - 在 DSH Electron/Node 24 与 Node 22.18/26 中实测 `node:sqlite` + `sqlite-vec@0.1.9` 加载 Windows `vec0.dll`，以及同库上的 WAL/事务、FTS5、`vec0` 写入/KNN、递归 CTE、删除/回滚。
   - 通过：SQLite 单文件成为唯一权威存储与多模索引，本 ADR 固化。
   - ~~`better-sqlite3` 后备不在 v1 交付范围~~（历史复核决定）；`followup-storage-hardening` 已按上述决定 2 将其作为可选、自动降级的后备实现并测试。
   - 若 `sqlite-vec` 在 Windows 不可用或性能不可接受：退回“SQLite 负责证据/承诺/FTS/图边 + 可重建的本地向量索引”的降级路径（仍无独立图数据库/外部服务），并把 LadybugDB 或其他引擎重新列为待评估方案，不静默破坏本决定。
6. 不使用 SQLCipher/整库加密，不做自动云备份；提供用户主动导出/本地备份与彻底删除，文件权限依赖 `DSH_HOME` 与 OS 账户边界（Q32）。
7. **删除后残留与 WAL 增长**：每条插件连接设置 `PRAGMA secure_delete=ON`、`wal_autocheckpoint=512` 页；硬删除与保留期清除提交后做有界 `wal_checkpoint(TRUNCATE)`（等待上限 250 ms，读者阻塞返回 `wal-checkpoint-busy` 而不回滚已提交删除）；显式 `runStorageMaintenance({compact:true})` 在事务外 VACUUM 可选回收文件空间。保证范围仅插件自有活动账本/索引/导出副本与 SQLite 文件字节，不覆盖 OS 快照/备份/介质层、内存或崩溃前副本；这些是 v1 的明确边界。
8. **Windows 原生扩展升级**：已加载的 `vec0.dll` 在进程内被 OS 锁定，原地覆盖/删除被阻止，重命名后当前进程仍使用旧映像；升级 `sqlite-vec`/原生依赖前必须停止所有打开该账本的 DSH Host 进程，关闭账本后 Node/SQLite 会卸载模块，下一次打开加载新文件。不提供运行中热替换 ABI 的保证。

## 原型验证结果（2026-12-22，Q33 门槛通过）

一次性原型：`packages/memory/prototype/sqlite-multimodal/PROTOTYPE-sqlite-multimodal.mjs`（完整说明与运行方式见同目录 `PROTOTYPE-README.md`；明确不是生产代码）。实际运行 7 项检查全部通过：

- **DSH Electron 44.11.5 / Node 24.22.3，SQLite 3.54.1，sqlite-vec 0.1.9**：通过；Windows x64 `vec0.dll`（289,280 B）实际加载成功。
- **官方 Node 22.18.0，SQLite 3.50.2，sqlite-vec 0.1.9**：通过（`node:sqlite` 提示 ExperimentalWarning，不影响本次验证）。
- **系统 Node 26.14.0，SQLite 3.54.1**：通过。
- 同一 SQLite 文件内：`PRAGMA journal_mode=wal` 生效；关系表 + FTS5 + `vec0` + 索引边表共存；提交后的数据经 close + reopen 并重新加载 sqlite-vec 后仍可查询；事务 ROLLBACK 同时撤销关系、FTS5、`vec0` 写入；删除承诺时同步清理 FTS5/`vec0` 行；递归 CTE 到达深度 3 的目标并以路径守卫阻止环。
- **实现注意**：`node:sqlite` 对 `vec0` rowid 的整数参数绑定必须使用 `BigInt`（`stmt.run(1n, vector)` 成功，`stmt.run(1, vector)` 报 `Only integers are allows for primary key values`）；该发现已写入原型。
- **后续实测（非本原型）**：真实网络 BGE/rerank 延迟、FTS5 中文分词与完整 Host/设置页由 #7–#15 记录；`followup-storage-hardening` 补充 2000 承诺/1024 维/6000 关系规模基准、真实子进程写锁与并发写、secure_delete+checkpoint 物理字节扫描、Windows DLL 加载/关闭/升级锁探针及 `better-sqlite3` 后备，详见 `docs/implementation/followup-storage-hardening.md`。仍未证明：数万级长时间 soak、多 Host 作为正式并发模型、版本间 DLL 热升级或旧维度表自动磁盘回收策略。

## 后果

- 正向：一个数据库文件、一个事务域、一处删除与重建；无独立数据库服务；FTS/向量/边关系可在同一事务中一致变化。
- 代价/风险：`sqlite-vec` 仍是 pre-v1；Windows `vec0.dll` 加载/关闭已验证，但升级前必须停止所有使用账本的 Host 进程（OS 文件锁，不能运行中原地替换）；`node:sqlite` 的 `vec0` rowid 参数需使用 `BigInt`；SQLite 只提供 SQL 递归遍历，不是通用图查询/图算法引擎；同步 API 的长查询可能阻塞事件循环，需要限制深度/k 或 Worker。`secure_delete` + checkpoint 保护插件活动文件字节，不保证 OS 快照/备份/介质层擦除；显式 VACUUM 是 O(DB) 维护操作；单写者架构仍不支持多个 Host 进程同时写同一账本。
- 延后/避免：v1 不硬依赖 LanceDB（平台包约 406 MB）、LadybugDB（pre-1.0，Windows 扩展离线可用性与 OpenSSL/安装脚本未闭环）、DuckDB（扩展离线/并发未核实）、SurrealDB（需独立 server）、CozoDB（不活跃）。仅当真实多跳图/Cypher 需求被量化证明且 SQLite 方案有瓶颈时，才考虑可选派生图引擎，且永远不替代账本权威。

## 验证/未决

- ✅ 2026-12-22：`sqlite-vec@0.1.9` 已在 DSH Electron/Node 24.22.3、Node 22.18.0、Node 26.14.0 实际加载 Windows `vec0.dll`；同库 FTS5/vec0/关系边/递归 CTE、WAL、回滚、删除、重开通过（7/7 检查，见原型）。
- ✅ 2026-12-22（`followup-storage-hardening`）：每条连接 `secure_delete=ON` + `wal_autocheckpoint=512` + 有界 checkpoint；删除/保留期摘录后扫描插件自有文件无标记；README/文档明确 OS 备份/快照/介质层残留不在保证；`vec0.dll` 加载→关闭卸载、加载中覆盖 EBUSY/删除 EPERM、关闭后可覆盖并重开；可选 `better-sqlite3@13.2.0` 在同环境安装/加载并通过自动后备、vec0、删除、维护、双缺失降级测试；2000 承诺/1024 维/6000 关系、全量重建、导出/导入、冷重开实测见 `docs/implementation/followup-storage-hardening.md` 与 `storage-scale-benchmark-report.json`。
- 仍需验证/限制：数万级长期规模与长时间 soak、多 Host 正式部署协议（仍单写者）、版本间 DLL ABI 热升级、旧 vec0 维度表磁盘回收策略、可选原生依赖在其它平台/ABI 的安装矩阵。FTS5 中文分词由 #7 起已有实现/测试。
