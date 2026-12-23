# 工单 #14 实现说明：运维与恢复（暂停开关、运行状态、索引重建与故障降级）

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：已实现并完成真实 DSH 页面验证（2026-12-22，DSH 0.3.0-rc.4）。
- 对应工单：GitHub #14；规格 #1；依赖 #9、#10、#11、#13；ADR-0001/0002。
- 分支：`ticket/14-ops-recovery`；工作树：`D:/workspace/项目/dsh-copilot-worktrees/ticket-14`。
- 起始 tip：`f8550ce`（已确认是 ticket 分支祖先）；收尾前合并并核对集成分支 tip `f8550ce`（本地与远端一致，已为当前分支祖先）。
- 相关代码：`packages/memory/src/{contracts,ledger,diagnostics,service,lifecycle,retrieval,vector-index,graph-index,index}.ts`、`packages/memory/client.js`。
- 相关测试：新增 `packages/memory/test/ops-recovery.test.mjs`（8 个公共契约场景）；更新 `test/boot.test.mjs`（可选 LLM 降级状态）与 `test/client.test.mjs`（新 Remote descriptor + 设置页交互）；其余既有测试全部保留并回归通过。

## 1. 公共契约与配置

### 1.1 热 Config（非敏感、可经宿主 ConfigForms 热更新）

`recallEnabled`、`captureEnabled`、`recallLimit`、`recallBudgetMs`、`extractionTimeoutMs`、`extractionMaxTokens`、`extractionProvider`、`extractionModel`、`searchLimit`、`maxExcerptChars`、`searchCharBudget`、`searchTokenBudget`、`candidateRetentionDays`、`evidenceRetentionDays`、`busyTimeoutMs` 与既有 embedding/rerank/external-inference 配置均为 Schemastery `.volatile()`。`resolveMemoryConfig()` 每次操作解开最新 volatile 引用；生命周期流程不再使用 attach 时冻结的 `config` 值，而是在每个事件、pre-step 与后台任务边界读取 `service.config`。新增 `busyTimeoutMs` 默认 5000（0..60000），热更新时同步应用到账本的 SQLite `PRAGMA busy_timeout`。

### 1.2 状态（`MemoryService.getStatus()`，全部无原文/密钥）

保留所有既有字段，并新增：

- `automation: { captureEnabled, recallEnabled, capturePaused, recallPaused }`。
- `storage: { ready, closed, journalMode, wal, busyTimeoutMs, schemaVersion, supportedSchemaVersion, writesCommitted, writesFailed, lastWriteAt, failureCode, failureDiagnostic }`。
- `queues: { backgroundPending, backgroundCompleted, backgroundFailed, backgroundQueued, backgroundActive, extractionQueued, extractionActive, taskExperiencePending, consolidationPending, embeddingsPending }`；embedding 待处理来自派生向量队列。
- `budgets`：召回/深查/抽取/搜索/保留期/并发/embedding/rerank/busy timeout 等全部可配置预算的当前值。
- `services: { tools, skills, credentials, llm }`：可选宿主服务可用性；缺失时 `degraded` 含 `missing-service:<name>` 且插件仍加载。LLM 缺失时后台抽取使用确定性本地提取器，并在 `degraded` 中明确标记 `missing-service:llm`。带凭据等宿主服务稍后可用时通过 `ctx.inject` 解除对应降级标记。
- `retrieval.fts/vectors/graph` 继续显示索引可用性、计数、pending/stale/当前向量空间与安全错误码；所有错误/状态文本只包含稳定 code 或计数，不含查询、记忆正文、凭据或文件路径。

### 1.3 维护 API（`MemoryService` 与 owner-console Remote）

- `rebuildRetrievalIndex(): Promise<RetrievalRebuildReport>`：从权威账本重建派生 FTS5、vec0 与有类型图。FTS 重建先删除并重建派生虚表；图索引在表缺失/加载失败时可重新建表；向量索引在 provider 激活时重新加载 sqlite-vec、重算当前空间、清除孤立 vec0 行与元数据；provider 未配置时跳过向量并保留原有向量。报告逐路 ok/error 与 `ledgerIntact`，失败不回滚/破坏账本。
- `verifyRetrievalConsistency(): Promise<RetrievalConsistencyReport>`：只读对比权威账本与派生索引，返回 `ok/checkedAt/issues/ledgerIntact` 及 FTS（期望/已索引/缺失/多余/重复）、vectors（可用性/当前空间/provider/期望/fresh/stale/pending/哈希不匹配/孤立元数据/vec0 行数不匹配）、graph（期望/已索引/缺失/多余/签名是否匹配）。不改写任何表；账本快照前后一致才报告 `ledgerIntact`。
- 页面用 Remote 包装：`rebuildRetrievalIndexForPage()`、`verifyRetrievalConsistencyForPage()`；已在 `REMOTE_DESCRIPTOR`、client descriptors 与 `client.test.mjs` 严格标量 codec 断言中登记。
- 导出：`CURRENT_SCHEMA_VERSION`、`SCHEMA_MIGRATIONS`（有序 `{version,name}` 清单）、`DEFAULT_BUSY_TIMEOUT_MS`、`MemoryLedger`，以及 `RetrievalConsistencyReport` 等类型。

### 1.4 新增稳定错误码

- `MEMORY_LEDGER_WRITE_FAILED`：账本写入失败或写锁等待超时。写失败会回滚当前事务；提交成功后清除瞬态写失败降级状态，但 `writesFailed` 计数保留。
- `MEMORY_MIGRATION_FAILED`：迁移失败、版本过新或迁移清单不连续；诊断只给出目标版本与安全 SQLite/内部 code。

## 2. 运行机制

### 2.1 暂停/恢复

- 设置页新增“自动捕获与自动召回”区块：按钮通过宿主 `configForms.get('dsh-copilot-memory')` 的 `set(field, value)` 写 volatile Config，经宿主 ConfigForm/ConfigEditor 持久化并触发热更新，不重挂插件。页面状态与按钮文案来自 `status.automation/features`。
- 暂停自动捕获后：新 `turn/end` 不安排后台抽取，新 `compaction/summary`/surface replace 不安排巩固检查，新 `subagent/end` 不安排任务经验沉淀；已在运行的后台任务在写入前再次检查 live Config，暂停时放弃提交。暂停自动召回后：新直接用户 turn 首步不注入 memory card；若召回过程中被暂停，也不追加卡片。既有记忆仍可用显式工具访问；已在进行的索引重建/一致性校验不受影响。
- 幂等后台任务与队列计数：抽取、任务经验、巩固分别以 `(sessionId,turn)`、`(childSessionId,runId)`、事件信号去重；生命周期准确上报 queued/started/settled，暂停或卸载取消未开始的 `setImmediate` 并清理计数。

### 2.2 账本、事务与故障

- `MemoryLedger` 显式迁移清单按版本连续校验（当前 6 个迁移，`CURRENT_SCHEMA_VERSION=6`）；所有待执行迁移在单个 `BEGIN IMMEDIATE ... COMMIT` 事务内按序执行，中途失败整批回滚 DDL 与 `PRAGMA user_version`，不改写旧数据；`schema_meta.schema_version` 在提交前同步更新（仅诊断，`user_version` 权威）。失败构造关闭句柄并抛 `MEMORY_MIGRATION_FAILED`（带失败版本与安全 code）；插件入口捕获后仍加载为降级状态，工具稳定返回 `MEMORY_MIGRATION_FAILED`，自动召回/捕获 fail-open，绝不继续写入旧库。
- WAL、`synchronous=NORMAL`、外键开启、`busy_timeout` 可配置（默认 5000）。单写者使用同步短事务 `BEGIN IMMEDIATE`（嵌套用 savepoint）；所有写路径在异步外部调用之外提交，不跨 `await` 持有事务。写锁超时/失败映射为 `MEMORY_LEDGER_WRITE_FAILED`，读失败/关闭/不可用映射为 `MEMORY_LEDGER_UNAVAILABLE`，工具保持结构化错误码且消息不回显输入/存储异常原文。
- 句柄包装对 `prepare/exec/statement run/get/all` 统一翻译错误并记录无内容计数/状态；`close()` 幂等，关闭后的读写返回稳定错误。后台抽取/任务经验写入在 DB 关闭或写失败时被捕获、计入 failed，不影响会话事件回调或宿主流程。
- 崩溃/重开：WAL 已提交账本与提取幂等键在强制退出（不 close/dispose）后重开可读、可重建派生索引；并发写入（同进程多服务实例）与独立进程写锁等待由测试覆盖。
- `followup-storage-hardening` 补充：每条连接 `secure_delete=ON`、`wal_autocheckpoint=512`，硬删除/保留期清扫后有界 `wal_checkpoint(TRUNCATE)`（250 ms 等待上限）与显式 `runStorageMaintenance({compact:true})`；状态 `storage` 增加 `backend/secureDelete/walAutocheckpointPages/checkpoint*`。真实子进程锁等待/0 超时/3 进程并发与 Windows `vec0.dll` 升级锁、可选 `better-sqlite3` 后备证据见 [followup-storage-hardening.md](followup-storage-hardening.md)；单 Host/单写者约束不变，物理擦除不覆盖 OS 快照/备份/介质层。

### 2.3 热卸载

- 所有监听器、继承的子代理 scoped listener、`setImmediate`、召回/抽取定时器与外部运行时 disposer 均由 effect/生命周期持有并在卸载清理；保留期周期定时器 unref 且卸载清除；账本最后关闭并 detach。测试用全局 timer 跟踪断言卸载后无新增存活 timer/interval、DB prepare 抛稳定错误、工具/skills provider 计数归零，并在同一宿主 Context 重挂后只注册一次、单次事件只产生一次捕获。

### 2.4 设置页新增区块

`client.js` 在运行状态区块内增加存储/队列/预算/保留期只读状态；新增：

1. **自动捕获与自动召回**（`data-memory-automation`）：状态行、暂停/恢复捕获与召回按钮、结果/失败提示（ConfigForms 不可用时明确提示）。
2. **索引、队列与恢复**（`data-memory-ops`）：FTS/vec0/图状态、一致性校验与重建按钮、校验/重建报告（逐路结果、issues、ledgerIntact、缺失/多余/哈希/孤儿/行不匹配计数）。所有操作按钮点击后显示进行中文案并刷新状态。
3. 原有凭据、外部向量/重排/推理、搜索、审阅、任务经验、技能、保留/删除/导出区块保持不变。

## 3. 验收映射

| 验收点 | 实现 / 测试 |
| --- | --- |
| 设置页暂停/恢复自动捕获与自动召回，含 Config 热更新；暂停时新事件/步骤不触发后台工作 | `recallEnabled/captureEnabled` volatile + `lifecycle.ts` 全量读取 `service.config`；页面按钮经 `configForms`；`ops-recovery` 热更新测试验证不重挂、暂停无召回/无抽取、恢复后生效；`client.test` 验证真实配置表单调用与状态刷新 |
| 设置页显示索引/降级/待处理 embedding/任务队列与可配置预算/保留期 | `getStatus().retrieval/storage/queues/budgets/services/automation/degraded`；测试断言全部字段、内容零泄露；真实页面截图显示 FTS/vec0/图、存储 WAL/busy timeout、队列、预算、保留期 |
| 设置页手动触发派生索引重建与一致性校验；FTS5/vec0/图可从账本重建并可用 | `verifyRetrievalConsistency` / `rebuildRetrievalIndex` 及页面 Remote；测试破坏三路派生索引后校验报漂移、重建后校验通过且 FTS/向量/图检索都命中；真实页面点击“重建索引”“一致性校验”显示成功报告 |
| 显式 schema 版本与有序迁移；失败拒绝写入并给出可诊断错误，不破坏旧数据 | `SCHEMA_MIGRATIONS` 连续清单、单事务迁移、`MEMORY_MIGRATION_FAILED`；测试构造 v5 缺少旧技能表导致 v6 失败：回滚版本号与部分 DDL、旧表行保留、插件降级、工具拒绝 `MEMORY_MIGRATION_FAILED`、自动钩子 fail-open |
| 单写者队列、WAL、busy timeout、短事务、幂等后台任务；崩溃/重开恢复、不重复、不丢提交 | `BEGIN IMMEDIATE` + savepoint + 包装错误映射；测试并发双实例 40 写、配置 busy timeout 锁定等待失败并重试成功、关闭重开、子进程强制退出后重开搜索/索引恢复；既有幂等抽取/任务经验测试继续通过 |
| DB 不可用/写失败稳定错误码，自动召回/捕获 fail-open | 包装层稳定 code；测试触发器阻止写入、关闭句柄、以目录占位导致账本初始化失败三种场景：工具抛 `MEMORY_LEDGER_WRITE_FAILED`/`MEMORY_LEDGER_UNAVAILABLE`/`MEMORY_MIGRATION_FAILED`，pre-step 不注入、捕获不抛错不产生写入 |
| 缺可选宿主服务明确降级，插件仍加载 | `missing-service:{tools,skills,credentials,llm}` 与 `services` 状态；LLM 缺失 deterministic fallback；`boot.test` 验证加载成功、工具/技能注册和降级标记；`ctx.inject` 服务出现/消失时更新标记 |
| 日志/错误/指标无查询/记忆原文/密钥 | `diagnostics.ts` 仅输出安全 code；账本/检索/向量/图错误字符串改为安全 code 或通用文案；index 日志仅输出 code；测试断言状态/工具错误/日志不含内容标记、密钥或路径；既有 external 测试断言无 key/内容 |
| 热卸载无残留监听器/定时器/DB 句柄/重复注册 | effect/inject disposer + unref timer；timer 跟踪测试断言卸载后无新增 timer/interval、DB 关闭错误稳定、工具/skill 归零；重挂一次注册、单事件单捕获；既有 boot/hot reload/lifecycle 测试保留 |
| 公共契约测试：并发写入、关闭重开、迁移失败、索引重建/一致性 | `packages/memory/test/ops-recovery.test.mjs` 8 个场景 + `client.test.mjs` 新增页面场景；所有测试只经 `apply`/公共 service/工具/页面/RPC 观察 |

## 4. 真实 DSH 页面验证记录（0.3.0-rc.4，隔离环境）

环境：`D:/workspace/项目/dsh-copilot-implementation-notes/impl-t14-dsh-home`，`dsh --profile clean --from-default-profile web` 后用 `dsh plugin --profile clean add <ticket-14 worktree>` 安装；真实 Host `--no-open --host 127.0.0.1 --port 0`；headless Chrome（CDP 端口 9456）通过隔离 profile 的真实页面操作。预置账本含 1 条已确认 active 承诺与 1 条候选（`impl-t14-seed.mjs` / `impl-t14-seed.json`），真实宿主加载后 `copilotMemory/status` 为 `ready=true, schemaVersion=6, degraded=[], services={tools,skills,credentials,llm 均 true}`。

1. **真实页面打开**：Plugins → DeepSeek Harness 副驾驶 → 副驾驶记忆。页面显示运行状态：`账本就绪 · Schema 版本：6`、`生效记忆：1 · 候选：1 · 总计：2`、技能提供方 `copilot-memory-skills`、保留期、账本 `就绪 · 日志模式 wal · busy timeout 5000 ms · 已提交写入 ... · 失败写入 0`、队列与预算/并发限制；索引区块显示 `FTS5 可用 · 已索引 2 · vec0 可用 · 新鲜 2 / 待处理 0 / 过期 0 · 图可用 · 4 条边`。
2. **真实页面暂停/恢复（Config 热更新）**：点击“暂停自动捕获”与“暂停自动召回”，页面状态行变为 `自动捕获：已暂停 · 自动召回：已暂停`，提示“自动化设置已保存并实时生效。”；通过真实 Host RPC `copilotMemory/status` 读回 `features.recallEnabled=false, captureEnabled=false, automation.capturePaused=true, recallPaused=true`，同时 `ready=true`、插件实例未重挂、账本计数不变。再点击“恢复自动捕获/恢复自动召回”，页面与 RPC 恢复 true；profile `cordis.patch.yml` 保留 `captureEnabled: true, recallEnabled: true` 的 Config 写入。证据脚本 `impl-t14-rpc-status.mjs`。
3. **真实页面一致性校验**：点击“一致性校验”，页面报告 `kind=verify, consistent=true`：`一致性：成功 · 问题：- · 账本完整：yes`，FTS 2/2、向量新鲜 2/待处理 0/哈希不匹配 0/孤儿 0/行不匹配 0、图 4/4；RPC 状态内容检查 `contentFree=true`（不含种子记忆正文）。
4. **重启与重建**：停止首轮 Host，使用 `unset SILICONFLOW_API_KEY` 启动隔离 Host（端口 63677）避免任何外部调用；重新打开同一 profile 记忆页，暂停/恢复状态按 Config 持久化显示为开启。点击“重建索引”得到 `重建：FTS 成功（2）· 图 成功（4）· 向量 skipped（0）· 账本完整：yes` 与“已从账本重建派生索引。”；随后点击“一致性校验”仍为 `成功 · 问题：- · 账本完整：yes`、FTS 2/2、图 4/4、向量新鲜 2。最终截图：`impl-t14-real-page-final.png`（真实 DSH Settings/Plugins 页面）。
5. **说明/风险**：首次 Host 启动时宿主环境存在 `SILICONFLOW_API_KEY`，默认启用外部向量，后台对两条种子内容发出 1 次 embedding 请求（37 tokens，外部调用统计可见）；该请求未包含凭据、账本全量或系统提示。后续验证均使用 `unset SILICONFLOW_API_KEY`，未再发出外部请求；所有隔离凭据/账本仅位于 implementation-notes 隔离 home，不进入仓库/主 checkout。向量重建在无 provider 时按设计 skipped，单元测试用固定合成向量覆盖完整 vec0 重建与校验。

## 5. 测试与构建结果

在 ticket-14 分支（合入/核对集成分支 tip `f8550ce`）上执行：

- 根 `pnpm typecheck` → pass（根与 `packages/memory` 严格 TypeScript 检查）。
- 根 `pnpm build` → pass（根 facade + memory 子包）。
- 根 `pnpm test` / `pnpm --filter dsh-copilot-memory test` → **111 tests / 111 pass**（原 103 保留 + `ops-recovery.test.mjs` 8 个新场景 + `client.test.mjs` 新页面场景；原有全部 106 个测试在加入可选服务降级预期后保持通过）。
- 定向测试：`node --test packages/memory/test/ops-recovery.test.mjs` → 8/8 pass；`node --test packages/memory/test/client.test.mjs` → 7/7 pass；`boot.test.mjs` 2/2 pass。
- 真实页面证据文件：`impl-t14-real-page.png`、`impl-t14-real-page-final.png`、`impl-t14-host.log`、`impl-t14-host-final.log`、`impl-t14-seed.json`（均位于 implementation-notes，不进入仓库）。

## 6. 设计决定、取舍与已知风险

1. **单线程同步写事务即单写者队列**：每个写操作在 `BEGIN IMMEDIATE` 短事务中同步完成，嵌套 savepoint；没有跨 `await` 的未提交事务。`busy_timeout` 控制跨连接/跨进程写锁等待。该设计符合 ADR-0002 “单 Host/单写者”，不支持多个 Host 进程同时写同一 `DSH_HOME`；若未来需要跨进程长队列，应引入显式持久任务表/worker，而不是扩大事务范围。
2. **schema 演进（复核更新）**：本工单实现时保持 `CURRENT_SCHEMA_VERSION=6`；之后复核新增 v7 `capture_jobs`（持久无重复 capture jobs）与 v8 `consolidation_artifacts`（有界派生 consolidation artifacts），当前 `CURRENT_SCHEMA_VERSION=8`（无追加迁移）；派生 artifact 按 volatile `consolidationArtifactRetention`（默认 8，1..100）每会话保留最近 N 条并受全表 200 条硬上限约束，由插入事务与 `runRetention()` 裁剪。已提交的 `extraction_runs` / `task_experiences` 提供跨重启幂等键，capture jobs 由启动恢复与后续 live 抽取成功后的 deferred 重试兜底（attempts<20；启动重放 ≤50 job、Session 日志补扫 ≤20 turns），但预持久化崩溃窗口与冷 Session 枚举缺口仍未闭合（见 ticket-6 与 review-fixes 末节）；WAL 保证已提交账本在崩溃后恢复；未完成的在途后台任务不保证跨进程重启自动重放。
3. **一致性校验严格只读**：发现 FTS/向量/图漂移时只报告 issues，不自动修复；用户显式点击重建后恢复。存在待处理 embedding 或 provider 空间不匹配时校验会标为不一致，直到重试/重算成功。
4. **向量重建与 provider**：provider 未配置时重建跳过向量；provider 激活时重新计算并清理孤立 vec0 行，模型/维度/文本版本切换仍沿用 #8/#9 的 stale 标记规则。
5. **可选 LLM 降级可见化**：LLM 缺失现在明确列入 `degraded`（`missing-service:llm`）；后台抽取仍使用本地确定性提取器。该行为按 #14 “缺少可选宿主服务（凭据/LLM/技能等）时进入明确降级状态”更新了 boot 测试预期，其余既有降级标记与 fallback 行为不变。
6. **真实外部请求**：首次真实页面启动时环境注入的 SiliconFlow key 使默认配置自动发送了一次种子 embedding 请求（见 §4.5）；已记录为验证风险，后续无 key 重启/重建不再外发。真实外部 rerank/LLM 未在本次页面验证中主动触发。
7. **UI 仅经 ConfigForms 写实时字段**：暂停/恢复没有新增自定义写接口；真实页面已验证 ConfigForms 热更新与持久化。若宿主未来变更 ConfigForms 注入名/行 id，页面会明确显示配置表单不可用并保留只读状态与索引维护操作（索引维护仍用 owner-console Remote）。
