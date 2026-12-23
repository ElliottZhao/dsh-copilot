# 工单 #11 实现说明：保留、删除与导出（遗忘可信，证据有期）

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：已实现；单测/类型检查/构建与真实 DSH 页面实测通过（2026-12-22）。
- 对应工单：GitHub #11；规格 #1。
- 分支/工作树：`ticket/11-retention-deletion-export` / `dsh-copilot-worktrees/ticket-11`（基线 `ccdcdd5`；收尾合并集成分支 tip `b4b2bae`（#12 竞态修复）后又合并 `c8a24cf`（#9 外部向量与凭据），冲突已解决并回归；未改动集成分支）。
- 主要新增/修改文件：`packages/memory/src/retention` 逻辑位于 `service.ts`（`runRetention`）、`portability.ts`、`deletion.ts`（凭证检测复用 #9 `secrets.ts`）、`ledger.ts`（schema v5）、`retrieval.ts` / `vector-index.ts` / `graph-index.ts`（事务内 purge 接缝）、`index.ts`（周期清扫 effect）、`contracts.ts`、`client.js`；测试 `test/retention-deletion-export.test.mjs`、`test/client.test.mjs`、`test/boot.test.mjs`、`test/commitment-governance.test.mjs`。
- 兼容性：保留 #2–#8/#12 的公共方法与 `MemoryService` / `ctx.copilotMemory` 接缝；schema 从 v4 升至 v5（仅新增 `deletion_audit` 与 `export_copies` 两张表）。未改动 `MemoryLedger.removeCommitment` 等既有调用方的语义；`MemoryLedger.transaction` 在嵌套调用时改用 savepoint，使一次物理删除可以覆盖账本与派生索引。

## 1. 保留期（可控时钟）

- `MemoryConfig` / `ResolvedMemoryConfig` 新增 `candidateRetentionDays`（默认 14）与 `evidenceRetentionDays`（默认 30），均可配置；`0` 表示关闭对应策略。两个字段同时登记进 #9 的 Cordis `Config` schema 并标记 `.volatile()`（热更新；`MemoryService.config` 每次读取新值），`getStatus().retention` 暴露当前取值。
- `MemoryService.runRetention()` 用注入时钟计算：
  - **未确认候选**：`status === 'candidate'` 且 `user_confirmed = 0` 且 `retention_status !== 'expired'`，`recorded_at + candidateRetentionDays <= now` 时关闭 `valid_to`（取到期时刻与既有 `valid_to` 的较早者），`retention_status='expired'`，追加 `candidate → candidate`、`decisionCode='candidate_expired'` 的不可变修订。状态仍是 `candidate`（不是 rejected/retracted/archived/删除），默认查询/读取不可见，`includeHistory: true` 可查询并带 `flags.expired`。
  - **证据摘录**：`evidence.retention_status='active'` 且 excerpt 非空，`recorded_at + evidenceRetentionDays <= now` 时把 `excerpt` 置空（`content_hash`、`source_ref`、时间等元数据保留）、`retention_status='expired'`，并给关联承诺追加 `decisionCode='evidence_retention_expired'` 的修订。证据引用上可直接观察到 `retentionStatus: 'expired'` 且 `excerpt: ''`，关联承诺 `flags.stale=true`。
  - **active 承诺**：不参与候选 TTL；400 天后仍 `active` / `actionable` / `flags.expired=false`。显式 `validTo` 的既有时间语义不变。
- 幂等：重复清扫不会二次过期或重复追加修订。
- Host 入口 `apply(ctx)` 用 `ctx.effect` 托管一个 unref 的周期性清扫（启动后 60 秒首次，之后每 6 小时），热卸载/重载时清理计时器；确定性行为仍由可控时钟的 `runRetention()` 验证，后续 #14 可在其运维调度中复用。
- Settings 页的“立即执行保留期清理”通过 Remote `runRetentionForPage` 触发并显示结果。

## 2. 语义独立的治理操作

| 操作 | 入口 | 可观察语义 |
| --- | --- | --- |
| 拒绝 | `reject` / `rejectForOwnerConsole` | `status='rejected'`，仅候选/争议可拒绝，修订 `decisionCode='user_rejected'` |
| 撤回 | `retract` / `retractForOwnerConsole` | `status='retracted'`，修订 `user_retracted`，历史默认不可见，`includeHistory` 可查 |
| 归档 | `archive` | `status='archived'`，修订 `user_archived`，保留历史可读 |
| 过期 | `runRetention()`（候选 TTL）/ 证据摘录到期 | 状态不变（候选仍 `candidate`），`retentionStatus='expired'`、`flags.expired`、`candidate_expired` / `evidence_retention_expired` 修订；证据摘录清空、hash 保留 |
| 物理删除（遗忘） | `forget` / `forgetForOwnerConsole` / Remote `forgetMemory` | 账本与索引中消失，仅留 `deletion_audit` 数值审计；幂等 |

`get` / `search` / `getEvidence` / `getAudit` / `listMemories` / owner console 搜索都只读取账本当前状态，因此删除后立即不可见；`includeHistory` 仍可查询 archived/retracted/rejected/expired 的历史，但查不到已物理删除的承诺。

## 3. 彻底删除事务级联

`MemoryService.forget(id, reason, caller, scope)`（按宿主解析的 scope 限制，越权与不存在统一返回 `MEMORY_NOT_FOUND`）与 `forgetForOwnerConsole(id, reason?)` 共用 `deletion.ts::purgeCommitment`，在一个 `ledger.transaction`（BEGIN IMMEDIATE；嵌套索引操作使用 savepoint）内完成：

1. 计算与该承诺直接关联的证据（`commitments.evidence_id` + `commitment_evidence`）；仅当没有其他存活承诺引用时才删除该证据行（共享证据保留，避免破坏其他记忆）。
2. 清除其他承诺的悬空 `supersedes_id` / `superseded_by_id` 引用、`derivation_json.premiseIds` 中指向已删除承诺/证据的引用；删除其他承诺修订中嵌入被删内容的快照/裁决细节（防止冲突裁决正文残留）。
3. FTS5：`DELETE FROM commitment_fts WHERE commitment_id = ?`。
4. vec0：读取 `vector_entries` 的 rowid（BigInt 绑定）删除对应维度 `commitment_vec_<dim>` 行，并删除全部 `vector_entries` 元数据；扩展不可用时仍清元数据并报告 warning。同时删除空向量空间不做强求（空间元数据只有模型名，无内容）。
5. 图：删除 incident `graph_edges`、`memory_relations`，以及被删证据对应的 `evidence:<id>` 边；清除 `graph_meta.signature` 迫使下次检索从剩余承诺重建；`graph_edges` 同步修正了 `addRelation` 前先 `syncIfNeeded()`，避免新写承诺缺派生边。
6. 删除 `commitment_evidence`（该承诺的链接）、`commitment_revisions`（全部修订快照与详情）、`commitments` 行，以及第 1 步确定的独占证据行；`task_experiences.promoted_commitment_id` 悬空引用置空。
7. 遍历 `export_copies`（导出与本地备份副本）：解析内容，使用 `rewriteExportPayloadForDeletion` 移除目标承诺、修订、独占证据、相关关系/证据链接/派生引用，并删除其他修订中引用被删内容的快照；重写 `payload_json`、`summary`、`sha256`、`size`；损坏/无法改写的副本直接删除。
8. 写一条最小删除审计：`id`（`del_<uuid>`）、`commitment_id`、`scope_type/scope_id`、`actor`（`owner`/`user`）、固定 `reason_code`（`owner_console_hard_delete`/`scoped_hard_delete`）、`outcome='deleted'`、`deleted_at`、数值-only `counts_json`（承诺/证据/修订/links/FTS/向量行/向量元数据/图边/关系/重写副本等计数）。**不保存 reason 自由文本、内容、excerpt、来源文本或证据 id**。

删除结果 `MemoryDeletionResult` 返回 `{ ok, deleted, alreadyDeleted, commitmentId, counts, audit, warnings }`。重复删除按 `deletion_audit.commitment_id` 唯一键幂等返回 `{ ok: true, deleted: false, alreadyDeleted: true }`，不追加审计、不再改副本；从未存在的 id 返回 `MEMORY_NOT_FOUND`。失败（测试中用临时 trigger 强制 deletion_audit 插入失败）整体回滚：承诺、证据、修订、FTS 检索、导出副本与审计都保持原样，可重试。

最小审计查询：`listDeletionAudit(limit)` / `getDeletionAudit(commitmentId)`（owner console 与 Remote `listDeletionAuditForPage`）。

## 4. 导出 / 导入 / 本地备份

- `exportMemories(): Promise<MemoryExportPayload>`：纯导出（不落盘），格式 `format='dsh-copilot-memory-export'`、`formatVersion=1`、`schemaVersion=当前账本 schema（v5）`、`includesSecrets: false`，包含 `commitments`（含 scope、validity、derivation、evidenceLinks、supersedes/supersededBy 等）、`evidence`、`revisions`（保留修订号、from/to、reason/actor、policy/decisionCode、snapshot/details 对象）与 `relations`，并带 `summary`。
  - **默认不含秘密**：排除 `sensitivity='secret'` 与任一字面量命中 `containsSecretLikeText`（sk-/gh*/幂等构造函数密钥、Bearer、private key、凭证赋值等）的承诺/证据；排除被 secret 证据引用的承诺并清理悬空引用；修订快照/详情中的凭证样式内容也触发整条排除。summary 记录 `excludedSecretSensitivity` / `excludedSecretLikeContent`。
- `createExport()`：生成同样 payload 并作为插件自有副本写入 `export_copies(kind='export')`；`createLocalBackup()` 写 `kind='backup'` 的本地备份副本（与导出同格式，含 schema 版本、sha256、size、summary）。两者均由 `listExportCopies()` / `getExportCopy(id)` 列出/读取，`deleteExportCopy(id)` 删除。`importMemories(payload)` 可直接导入备份副本的 `payload` 完成恢复。
- `importMemories(payload: unknown)`：校验 + 全量事务导入（`PRAGMA defer_foreign_keys=ON` 处理 supersedes 链前向引用）。成功返回 `{ ok: true, code: 'MEMORY_IMPORT_OK', imported, schemaVersion, sourceSchemaVersion }`。导入后立即 `retrieval.syncIfNeeded()`（FTS/图重建或同步）并在有 provider 时同步 pending 向量；索引可检索、修订/证据引用/关系保留。导入到新账本后再次导出，`commitments/evidence/revisions/relations/summary/schemaVersion` 与原始导出一致（结构化往返）。
  - **校验失败返回错误且不部分写入**：返回 `{ ok: false, code, errors: [{ path, code, message }] }`，`code` 为 `MEMORY_IMPORT_INVALID` 或 `MEMORY_IMPORT_VERSION_UNSUPPORTED`。校验覆盖：format/formatVersion、schemaVersion（必须为正整数且不高于当前 schema）、`includesSecrets === false`、数组边界、字段类型/枚举/时间戳、id 重复与已存在冲突、证据引用悬空（evidenceId/evidenceLinks）、supersedes/supersededBy 悬空、修订 commitmentId 悬空或重复修订号、关系端点悬空、secret 敏感级或凭证样式内容一律拒绝。错误路径只含字段位置，不回显内容。
- Remote：`exportMemoriesForPage`（无参，返回 payload）、`importMemoriesForPage(json: string)`、`listExportCopiesForPage`、`getExportCopyForPage(id)`、`createExportForPage`、`createLocalBackupForPage`、`deleteExportCopyForPage(id)` 等均在 `service.ts` 的 Typert Remote 标记中登记，与 `client.js` 的 DESCRIPTORS 一致。

## 5. 原生设置/管理页

`packages/memory/client.js` 新增（中英双语）：
- 每条记录新增“遗忘 / Forget”入口；点击后出现明确的二次确认块（`data-memory-forget-confirm`），其中包含“彻底删除 / Permanently delete”按钮（`data-memory-hard-delete-confirm`）与警示文案，确认后调用 Remote `forgetMemory`，成功后刷新列表/状态/审计/副本。
- “保留、删除与导出”区：保留天数状态、宿主 Session 日志范围声明（`data-memory-host-log-notice`）、“立即执行保留期清理”、“导出记忆”（创建副本并触发浏览器 JSON 下载）、“创建本地备份”、导入 JSON 文本域与按钮、导出/备份副本列表（每条带下载/删除副本按钮）、最小删除审计列表。
- 宿主日志声明中英文均明确：**“DSH 宿主 Session 日志（原始会话记录）与宿主遥测不在本插件删除能力内，不会被修改。”**，确认警示也重复说明。
- 新增 descripter 与 locale key 已有 `client.test.mjs` 的本地沙箱渲染测试覆盖：遗忘→二次确认→调用 `forgetMemory`、导出/本地备份、删除副本、运行保留清理、导入 JSON、审计条目、范围声明与保留天数渲染。

## 6. 验证记录

### 6.1 自动测试

- `pnpm --filter dsh-copilot-memory test`：合并 `c8a24cf`（#9 外部向量/凭据，含 #12 竞态修复）并解决冲突后 **86/86 通过**（含新增 `test/retention-deletion-export.test.mjs` 7 项与 `test/client.test.mjs` 新增 1 项；原有测试与 #9 新增 `test/external-embeddings.test.mjs` 测试全部通过，2 处 boot schema 断言更新为 5）。
- `pnpm --filter dsh-copilot-memory typecheck` / 根 `pnpm typecheck` 通过；`pnpm --filter dsh-copilot-memory build` / 根 `pnpm build` 通过。
- 新测试覆盖（均经 `ctx.copilotMemory` / `MemoryService` 与真实临时 SQLite + FTS5/sqlite-vec 公共契约，不访问真实网络/LLM）：
  1. 可控时钟：14 天候选过期边界、30 天证据摘录清除、`active` 400 天仍可用、重复清扫幂等、`candidateRetentionDays/evidenceRetentionDays` 配置生效与 status 呈现。
  2. 物理删除级联：合成向量 provider 下删除后词法/向量/图搜索与 get/getEvidence/getAudit/listMemories 立即不可见；`vector_entries`/`listVectorMetadata` 无目标；FTS/向量/图状态计数下降；导出+备份副本被重写且不含删除内容/id/证据 id；最小审计仅数值计数；重复删除幂等不重复审计；普通表行扫描无残留标记。
  3. 删除权限与事务：不可见调用者无法删除；trigger 注入失败后所有账本/索引/副本/审计回滚，撤销故障后重试成功。
  4. 导出/导入往返：schema 版本、多个证据引用、supersedes/修订链、关系、FTS/图可用性均保留；重新导出组件级 deepEqual；重复导入、悬空证据/修订引用、重复修订号、secret 内容、错误格式/JSON 返回错误且不部分写入；`importMemoriesJson` 成功路径。
  5. 不含秘密：直接写入 legacy secret 行与凭证样式行后，`exportMemories()` 与 `createExport()` payload 均不含这些内容/行，summary 计入排除数。
  6. 本地备份/副本：create/list/get/delete、sha256/size/schema 字段、备份 payload 导入新库恢复。
  7. 重开/WAL：关闭并新开 SQLite 后 FTS/图/vec0 与读取仍可查询；删除后重建索引不复活内容；再次重开后删除仍不可见、审计与重写副本持久。

### 6.2 真实 DSH 页面（DSH 0.3.0-rc.4，隔离 DSH_HOME/profile）

- 使用隔离目录 `D:/workspace/项目/dsh-copilot-implementation-notes/impl-t11-dsh-home`：`dsh --profile clean11 --from-default-profile web --dump-config` 初始化 web 模板，再 `dsh plugin --profile clean11 add <ticket-11 worktree>`；`dsh --profile clean11 --no-open --host 127.0.0.1 --port 0` 启动真实 Host（entry URL 见 `impl-t11-host.log`，不写入仓库；证据脚本留在 implementation-notes 目录）。
- 预置 3 条记忆（1 active、2 candidate，含一条“页面验证 forget target memory”）。headless Chrome 经入口 URL 打开真实页面 → 账号菜单 → 设置 → **副驾驶记忆**：页面显示 **Schema 版本：5**、`保留期：未确认候选 14 天 · 证据摘录 30 天 · active 承诺没有固定 TTL`、完整的中英文范围声明与“立即执行保留期清理 / 导出记忆 / 创建本地备份 / 导入 JSON”入口。
- 在真实页面点击目标记录的“遗忘”→ 出现二次确认，确认块文本包含 **“彻底删除会移除…DSH 宿主 Session 日志与宿主遥测不会被本插件修改或删除。”**；点击“彻底删除”后页面提示 **“已从插件账本、索引与插件副本中彻底删除该记忆。”**，目标卡片消失，最小删除审计出现 `2026-12-22T05:24:47.739Z · mem_7c065b6e-3cdf-4bf7-b3a3-f350dd62a1c3 · owner · deleted`。
- 真实页面点击“导出记忆”→ `已创建导出副本：exp_7ad6bc5a-eb8e-4013-805e-a8c22e364c19`（schema 5，5539 字节），副本列表显示 export 项；点击“创建本地备份”→ `bkp_f061fc3a-43b8-462b-883f-811b0c103e5e`；点击“立即执行保留期清理”→ `保留期清理完成：0 条候选过期，清除 0 条证据摘录。`。
- 通过真实 Host RPC（cookie 鉴权）读回：`status` schemaVersion=5、counts `{active:1,candidate:1,total:2}`、retention 14/30、degraded=[]；`listMemories` 不含目标；`getMemory(targetId)` undefined；`searchMemories` 查询目标内容 0 命中；`listDeletionAuditForPage` 1 条且序列化不含原文、不含 `ev_` 证据 id；两份导出/备份副本的 schemaVersion=5 且 payload 不含被删内容、目标 id 与证据 id。
- 截图证据：`impl-t11-real-page-data-controls.png`（保留、删除与导出区、范围声明、保留天数、按钮与清理结果）与 `impl-t11-page-main.png`（真实 Host 主页面）保存在 implementation-notes 目录（未提交到仓库）。辅助脚本：`impl-t11-seed.mjs`、`impl-t11-rpc.mjs`、`impl-t11-rpc-verify.mjs`。

## 7. 验收映射

| 验收点 | 实现 / 验证 |
| --- | --- |
| 可控时钟验证 30 天证据摘录 / 14 天未确认候选 / active 无固定 TTL；天数可配置 | `runRetention()` + `MemoryConfig.candidateRetentionDays/evidenceRetentionDays`；`retention: 14d...`、`retention days are configurable...` 测试；真实页面/`status.retention` 显示 14/30 |
| 归档/撤回/过期/拒绝/物理删除语义独立、可观察查询 | `archive`/`retract`/`reject` 既有状态机；`runRetention()` 过期语义（`flags.expired`、`retentionStatus='expired'`、修订 `candidate_expired`/`evidence_retention_expired`）；`forget*` 物理删除 + 审计；测试与真实页面 |
| 彻底删除事务级联证据/承诺/修订/FTS5/vec0/图边/派生缓存/导出副本，仅留最小审计 | `deletion.ts` 单事务 + 嵌套 savepoint + `RetrievalIndex.purgeCommitment`；测试 `hard delete cascades...`、`hard delete is scoped, rolls back...`、`rawApplicationRowsContain` 无残留、导出/备份重写；真实页面/RPC |
| 删除后词法/向量/图/读取立即不可见；幂等；宿主范围 UI 说明 | 测试与真实页面 RPC；`alreadyDeleted`；`hostLogNotice`/`memoryHardDeleteWarning` 中英文；真实页面确认块与范围声明截图 |
| 导出/导入保留 schema 版本、证据引用、修订关系；校验失败报错；默认不含秘密 | `portability.ts` + `exportMemories`/`importMemories`/`importMemoriesJson`；往返/校验/secret 测试；真实页面导出/备份 RPC schema 5 无被删内容 |
| 本地备份能力；导出副本彻底删除时清除 | `createLocalBackup`/`listExportCopies`/`getExportCopy`/`deleteExportCopy`/`importMemories(backup.payload)`；级联重写测试与真实页面副本操作 |
| 重开/WAL 后仍可查询；索引可重建 | `reopened WAL ledger...` 测试：关闭重开 FTS/图/vec0/读取可用，删除后 `rebuildRetrievalIndex()` 不复活，三次重开持久；既有 #8 重建测试保持通过 |
| 设置页遗忘/彻底删除/导出入口并在真实 DSH 页面验证 | `client.js` 新增区与二次确认；真实 DSH 0.3.0-rc.4 页面（见 6.2）完成遗忘→彻底删除、导出、备份、保留清理并 RPC 读回 |
| 设置页明确说明宿主 Session 日志不在插件删除能力内 | `hostLogNotice`（en/zh）、确认警示、README/impl 文档；真实页面截图与确认文本 |

## 8. 风险与限制

- **保留期清扫时机**：确定性策略在 `runRetention()`；Host 入口加了 60 秒首扫 + 6 小时周期 unref 计时器，因此长驻会话中到期最多延迟一个周期才落库；#14 可将它接入可配置的运维调度/暂停开关。
- **事务与 vec0 降级**：vec0 扩展加载失败时无法删除 vec0 物理行，会删除 `vector_entries` 元数据并返回 warning（不可再被查询，但需重建/升级后清理磁盘残留）；正常加载路径已覆盖。
- **共享证据**：仅删除不再被任何存活承诺引用的证据；其他承诺仍引用的证据会保留（这是避免破坏其他记忆的语义选择）。
- **副本**：导出/备份副本存放在插件账本 `export_copies` 表（纯内容 JSON，不含删除审计）；若副本 JSON 损坏无法重写则整条删除。复核修复（2026-12-22）：导出/导入现同时包含 `taskExperiences` 与 `memorySkills`（含技能审计），导入校验重复 ID/名称、非法字段和秘密；active 导入技能会重建插件数据目录下的派生 SKILL.md，仍不包含秘密、不替代宿主会话日志备份。派生 `consolidation_artifacts` 不进权威导出（可重建/非证据），任何硬删除会清空它们；导出格式仍由 schema version 记录当前 v8。复核补充（follow-up consolidation-hardening）：派生 artifact 有界保留（每会话 `consolidationArtifactRetention` 默认 8，全表上限 200，插入同事务裁剪、`runRetention()` 也应用），修订 stale 仅作用于 inputRefs 重叠的 fresh artifact；原始应用表删除扫描改为从 `sqlite_master` 动态派生并覆盖 `consolidation_artifacts`，测试预置含目标标记的派生摘要验证硬删除清空。
- **导入合并**：当前导入仅支持向不含相同 id 的账本合并；重复 id 作为校验错误返回，不做覆盖/替换；schema 旧于当前可接受（结构仍需满足当前校验），新于当前直接拒绝。
- **真实页面**：本工单真实页面验证使用隔离 DSH_HOME/profile 与 headless Chrome；未验证真实网络 embedding/rerank（#9/#10 范围）。
- **与 #9 合并结果**：`contracts.ts` 的冲突均为 additive（保留 retention 与 embedding/external-inference 配置字段，并在 #9 的 `Config` schema 增加两个 volatile retention 字段）；`service.ts` 合并双方导入块，凭证检测统一复用 #9 的 `secrets.ts`（删除本分支临时的 `sensitive.ts` 重复实现），`MemoryService(ledger, readConfig)` 的配置 getter 使 retention 天数可随 volatile config 热更新；`index.ts` 保留我们的 effect 托管周期清扫计时器并同时保留 #9 的 `ExternalEmbeddingRuntime` 接线；`client.js` 的 #9 embedding 区与 #11 数据治理区均保留（client DESCRIPTORS/locale key 测试通过）。后续合并仍应保留本报告的公共方法、Remote 标记、client DESCRIPTORS/locale key 与 `RetrievalIndex.purgeCommitment` 调用。

## 9. final-fixes 补充（2026-12-22）

- 以下均由 `followup-final-fixes` 实现提交 `58aa4a0` 修复并回归：硬删除前 fence 进行中的后台向量同步；向量批次发送前与写事务内按当前提交行/证据敏感级/content_hash/当前 provider 策略逐项复核，已删/变更/越出新策略的项不写入、不发给后批；`recordConsolidationArtifact` 以 deletion epoch 与 inputRefs 现行存在/updated_at/状态/敏感级复核，过期 consolidation 不落 fresh artifact；硬删除事务内刷新派生图签名，删除后直接一致性校验不再误报 stale graph。测试见 `test/followup-final-fixes.test.mjs` 的 4 个 R1 用例。
- 导入校验补齐 `memorySkills[].audit[]` 每个 SQL 绑定字段（revision/version/action/fromStatus/toStatus/actor/reason/at）及 skill scope/source/可选时间戳字段；`[{}]` 等畸形对象返回 `MEMORY_IMPORT_INVALID` 字段级错误且无部分写入。
- `MemoryLedger.database()` 运行期移除，内部模块经 `ledger-database.ts` WeakMap；但这不改变运行期 `MemoryService` 仍可访问 `@internal` 共享字段的残余风险，详见 `review-fixes.md` 末节。
