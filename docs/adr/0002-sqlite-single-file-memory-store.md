# ADR-0002：用单一 SQLite 文件承载权威账本与多模索引

- 状态：已接受（Q33 原型门槛于 2026-12-22 通过；复核决定采用 `node:sqlite` 必需运行时，见下方 2026-12-22 裁决）
- 日期：2026-12-22
- 关联：设计访谈 Q4、Q7、Q9、Q12、Q24、Q27、Q28、Q32、Q33。

## 上下文

记忆需要同时保存证据/承诺/修订、全文、向量和图关系；宿主的 `storageDomain` 只有 JSON 后端，没有多记录事务、二级索引或跨进程锁。单独的图数据库或向量库会增加安装体积、原生依赖、事务/删除不一致与部署复杂度。

已核实：DSH 0.3.0-rc.4 的本机 Electron 运行时为 Node 24.22.3，`node:sqlite` 可导入，FTS5 与递归 CTE 实测可用，`allowExtension` 入口存在；`sqlite-vec@0.1.9` 的 Windows 平台包仅约 0.29 MB（pre-v1）。候选对比表明目前没有已验证的成熟单库能同时覆盖原生图/Cypher、向量、全文、Windows 与离线；SQLite 单文件是当前最小风险、最贴近“减少分发部署复杂度”的方案。**Q33 原型已实际加载 `vec0.dll` 并通过同库多模验证，详见下文“原型验证结果”与 `packages/memory/prototype/sqlite-multimodal/`。**

## 决定

1. **同一 SQLite 文件是插件唯一权威长期记忆存储和索引域**：证据、承诺、修订、关系边、FTS5 全文索引、`vec0` 向量索引都放在同一文件；图关系用节点/边表 + 递归 CTE 查询，不引入独立图数据库/Cypher 引擎。
2. 运行引擎固定使用 `node:sqlite`（`allowExtension: true` 加载经过校验的 `sqlite-vec`），要求包声明与宿主一致：Node `>=22.18.0`、DSH `0.3.x` Electron 运行时；固定并校验依赖版本与扩展 ABI。**不再承诺 `better-sqlite3` 运行时后备**：当前依赖树没有该原生模块，也未在其它 ABI 上验证；若运行时不提供 `node:sqlite`，插件必须明确报告 `ledger-unavailable`/降级并拒绝写入，而不是静默开关另一引擎。该范围由 2026-12-22 代码复核正式收窄（原 Q33 后备设想撤回）。
3. 文件位置在 `DSH_HOME` 下的插件自有数据目录（由 `dsh-home-paths` 规范定位）；不使用 `ctx.storageDomain` 承载记忆事实。采用单写者/WAL、短事务、显式 schema 版本与迁移，不允许同一文件被多个 Host 进程并发写入。
4. 派生向量是**可丢弃视图**：必须记录 embedding 模型、维度与分块/版本；切换模型时全量重建，不混用不同模型的向量空间；删除/撤回随账本级联清理 vec0、FTS5 与边索引。
5. **原型门槛与已选运行时（Q33）**：
   - 在 DSH Electron/Node 24 与 Node 22.18/26 中实测 `node:sqlite` + `sqlite-vec@0.1.9` 加载 Windows `vec0.dll`，以及同库上的 WAL/事务、FTS5、`vec0` 写入/KNN、递归 CTE、删除/回滚。
   - 通过：SQLite 单文件成为唯一权威存储与多模索引，本 ADR 固化。
   - `better-sqlite3` 后备不在 v1 交付范围；它需要额外原生编译/ABI 矩阵，且当前没有实现或测试。需要该后备时另立 ADR、引入并验证依赖，再扩大兼容范围。
   - 若 `sqlite-vec` 在 Windows 不可用或性能不可接受：退回“SQLite 负责证据/承诺/FTS/图边 + 可重建的本地向量索引”的降级路径（仍无独立图数据库/外部服务），并把 LadybugDB 或其他引擎重新列为待评估方案，不静默破坏本决定。
6. 不使用 SQLCipher/整库加密，不做自动云备份；提供用户主动导出/本地备份与彻底删除，文件权限依赖 `DSH_HOME` 与 OS 账户边界（Q32）。

## 原型验证结果（2026-12-22，Q33 门槛通过）

一次性原型：`packages/memory/prototype/sqlite-multimodal/PROTOTYPE-sqlite-multimodal.mjs`（完整说明与运行方式见同目录 `PROTOTYPE-README.md`；明确不是生产代码）。实际运行 7 项检查全部通过：

- **DSH Electron 44.11.5 / Node 24.22.3，SQLite 3.54.1，sqlite-vec 0.1.9**：通过；Windows x64 `vec0.dll`（289,280 B）实际加载成功。
- **官方 Node 22.18.0，SQLite 3.50.2，sqlite-vec 0.1.9**：通过（`node:sqlite` 提示 ExperimentalWarning，不影响本次验证）。
- **系统 Node 26.14.0，SQLite 3.54.1**：通过。
- 同一 SQLite 文件内：`PRAGMA journal_mode=wal` 生效；关系表 + FTS5 + `vec0` + 索引边表共存；提交后的数据经 close + reopen 并重新加载 sqlite-vec 后仍可查询；事务 ROLLBACK 同时撤销关系、FTS5、`vec0` 写入；删除承诺时同步清理 FTS5/`vec0` 行；递归 CTE 到达深度 3 的目标并以路径守卫阻止环。
- **实现注意**：`node:sqlite` 对 `vec0` rowid 的整数参数绑定必须使用 `BigInt`（`stmt.run(1n, vector)` 成功，`stmt.run(1, vector)` 报 `Only integers are allows for primary key values`）；该发现已写入原型。
- **尚未证明**：真实 1024 维 BGE 向量、召回质量、规模/延迟/WAL checkpoint/磁盘占用、多进程并发写、Windows DLL 热重载/升级文件锁、FTS5 中文分词、完整 DSH 插件安装/设置页/技能 provider；`vec0` 的事务行为仅在本小样本验证。`better-sqlite3` 后备已在本复核中明确移出 v1 范围，不再作为未完成门槛。

## 后果

- 正向：一个数据库文件、一个事务域、一处删除与重建；无独立数据库服务；FTS/向量/边关系可在同一事务中一致变化。
- 代价/风险：`sqlite-vec` 仍是 pre-v1；`vec0.dll` 在 Windows 上的加载已验证通过，但多进程文件锁、热重载/升级行为仍需后续验证；`node:sqlite` 的 `vec0` rowid 参数需使用 `BigInt`；SQLite 只提供 SQL 递归遍历，不是通用图查询/图算法引擎；同步 API 的长查询可能阻塞事件循环，需要限制深度/k 或 Worker。
- 延后/避免：v1 不硬依赖 LanceDB（平台包约 406 MB）、LadybugDB（pre-1.0，Windows 扩展离线可用性与 OpenSSL/安装脚本未闭环）、DuckDB（扩展离线/并发未核实）、SurrealDB（需独立 server）、CozoDB（不活跃）。仅当真实多跳图/Cypher 需求被量化证明且 SQLite 方案有瓶颈时，才考虑可选派生图引擎，且永远不替代账本权威。

## 验证/未决

- ✅ 2026-12-22：`sqlite-vec@0.1.9` 已在 DSH Electron/Node 24.22.3、Node 22.18.0、Node 26.14.0 实际加载 Windows `vec0.dll`；同库 FTS5/vec0/关系边/递归 CTE、WAL、回滚、删除、重开通过（7/7 检查，见原型）。
- 仍需验证：Windows DLL 热重载/升级文件锁；更大事务、保存点与崩溃恢复；真实规模向量/图查询延迟、内存、WAL checkpoint、磁盘占用与删除后残留；FTS5 中文分词方案。`node:sqlite` 必需运行时的决定见决定 2（`better-sqlite3` 后备已正式收窄出范围）。
