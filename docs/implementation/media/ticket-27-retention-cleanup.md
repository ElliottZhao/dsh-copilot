# 工单 #27：媒体保留与级联清理（TTL、来源失效、迁移与重建）

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：已实现；离线公共契约测试 107/107 通过（其中新增 `retention.test.mjs` 8 项）；干净 DSH profile 真实验收 18/18 通过。
- 对应：GitHub #27（父规格 #16 dsh-copilot-media）
- 分支：`ticket-27-retention-cleanup`；工作树：`.agents/worktrees/media-integration-v1/.agents/worktrees/ticket-27-retention-cleanup`。
- 真实验收证据：[ticket-27-retention-cleanup-evidence.json](./ticket-27-retention-cleanup-evidence.json)（由 `packages/media/eval/ticket-27-retention-cleanup.mjs` 生成，content-free 检查通过）。

## 1. 交付结果

| 验收面 | 实现 |
| --- | --- |
| 可配置 TTL + 按资产清理/维护，非第六工具 | `MediaConfig.retentionTtlMs`（默认 30 天，0 关）、`maintenanceIntervalMs`（默认 1 小时，0 关调度）、`maintenanceBatchSize`（默认 100）。`MediaService` 新增 `getMaintenanceStatus` / `runMaintenance({dryRun?})` / `startMaintenance` / `stopMaintenance` / `purgeMedia` / `deleteMedia`（保持 `Promise<boolean>`）/ `listCleanupAudit`。五个 `media_*` 工具数量与 schema 不变（host-wiring 测试仍断言恰好五个）。 |
| 清理调度随插件生命周期 | 构造函数按配置启动调度；`apply(ctx, config)` 在生命周期 effect 中显式 `startMaintenance()`，dispose/停止时 `stopMaintenance()` + `close()` 清除 timer（unref）。`getMaintenanceStatus().scheduler` 暴露 configured/active/startedAt/stoppedAt/nextRunAt/ticks。 |
| 幂等事务级联 | `purgeMedia(mediaId)` 单事务删除 media_evidence、media_coverage、sampling_plans、media_requests、media_tasks、speech/diarization jobs、inspect frames 元数据、FTS/embedding 派生行、music links 与 asset，并物理删除 `cache/inspect/frames/<sha256(mediaId)>` 下真实帧缓存文件；只留 `media_cleanup_audit` 最小无内容审计 + `media_tombstones`。重复调用 `alreadyDeleted:true, existed:false` 且不新增审计。`removed` 返回逐类计数、`cache` 返回 removedFiles/removedBytes/failedFiles。 |
| 删除边界与可观察/可诊断 | 结果 `boundary` 四字段恒 false（originalMedia / dshAttachments / sessionLogs / memory），`notice` 明说边界；测试断言原文件存在且大小/哈希不变。`getMaintenanceStatus().activeCleanups` 显示进行中；`lastCleanup`、`lastRun`（含 failed[]、diagnosticCode）、`listCleanupAudit` 显示完成/失败；文件清理失败 → `status:'partial'` + `diagnosticCode:'MEDIA_WRITE_FAILED'`。 |
| 与在途派生任务隔离 | `media_tombstones.generation` + 内存 generation + store 事务内 `assertLiveMedia` 栅栏：所有证据/覆盖/请求/采样/job/帧/索引写入在事务内重新检查资产存活，否则 `MEDIA_NOT_FOUND` 回滚；`purgeMedia` abort 该媒体在途 speech/diarization/inspect controller；inspect 在 extraction await 后、commit 前再次做 generation 检查。确定性测试覆盖 delete-vs-inflight speech 与 inspect 竞态，晚到结果不能写回 evidence/coverage/索引/缓存。 |
| 来源失效 | `getSourceState` / `refreshSourceState` / `refreshSourceStates({mediaId?})`；对比原文件存在性、mtime/size、内容哈希与可注入 `MediaAttachmentAvailabilityProbe`（DSH 附件过期）→ 来源/资产标 `stale`/`missing`、原因码 `source_missing`/`source_replaced`/`attachment_expired`/`source_unreadable`。旧 evidence 通过 `getEvidence` 仍可读（historicalEvidenceRetained:true），但 overview/search/read/inspect 先刷新来源状态并以 `MEDIA_SOURCE_NOT_FILE` 拒绝将旧覆盖当当前观测。结果新增 `sourceState`，`MediaCoverageCatalog.current/staleReason` 明示。同内容新路径只加 source reference（恢复 available）；新内容产生新 mediaId/新证据，旧资产保持 stale，旧证据不改写；同 locator 新内容打开时旧资产来源立即标 `source_replaced`。 |
| 显式有序迁移与失败策略 | `CURRENT_MEDIA_SCHEMA_VERSION=6`，`MEDIA_SCHEMA_MIGRATIONS` 顺序连续（v6 `media-retention-cleanup-v6`：cleanup audit、tombstones、availability 列、mtime）。迁移单事务、失败回滚 → `MEDIA_MIGRATION_FAILED`，服务 `degraded:['store-migration-failed']`，后续读写全部拒绝；`getMigrationStatus()` 返回 state/failedMigration{version,name,message}/pendingMigrations/writeBlocked；`getStatus().migration` 同值。 |
| 索引重建与一致性修复 | `checkConsistency({mediaId?})` 只读：SQLite integrity/foreign_key、FTS/embedding 派生索引状态（复用既有 inspection）、孤儿索引行、frame 缓存缺失/孤儿文件、source 可用性；`repairConsistency({mediaId?})` 从权威 media_evidence 重建 FTS（与已配置 embedding）索引、清孤儿索引行/缓存目录/缓存文件，返回 actions/rebuilt*/remainingIssues 与最终 report。逐资产 `rebuildSearchIndex`/`rebuildEmbeddingIndex`/`dropSearchIndex`/`dropEmbeddingIndex` 保持。 |

## 2. 关键文件

| 文件 | 说明 |
| --- | --- |
| `packages/media/src/contracts.ts` | 新 DTO：`MediaSourceState`/`MediaSourceRefreshReport`、`MediaCleanupResult`/`MediaCleanupRemovedCounts`/`MediaCleanupBoundary`/`MediaCleanupCacheReport`/`MediaCleanupAuditRecord`、`MediaMaintenanceStatus`/`MediaMaintenanceRunSummary`、`MediaMigrationDiagnostic`、`MediaConsistencyReport`/`MediaConsistencyRepairResult`，配置 `retentionTtlMs`/`maintenanceIntervalMs`/`maintenanceBatchSize`，`MediaAttachmentAvailabilityProbe` 依赖接缝；结果新增 `sourceState`、`coverage.current/staleReason`；`MediaReadAnalysisStatus` 增 `source_unavailable`。 |
| `packages/media/src/store.ts` | schema v6 迁移（`media_cleanup_audit`、`media_tombstones`、availability/mtime 列）；`deleteMedia(mediaId, audit)` 事务级联 + tombstone + audit；`listCleanupAudit`/`finalizeCleanupAudit`；来源 availability 更新 helper；`assertLiveMedia`/`assertLiveSpeechJob`/`assertLiveDiarizationJob` 写栅栏；`pragmaIntegrityCheck`/`pragmaForeignKeyViolations`/`listDerivedIndexMediaIds`/`purgeOrphanIndexRows` 等一致性 helper；`MediaStore` 构造器新增 `onMigrationFailure` 诊断回调。 |
| `packages/media/src/service.ts` | `purgeMedia`（幂等、边界、cache 删除计数、activeCleanups）、`deleteMedia` 走 purge；`getMaintenanceStatus`/`runMaintenance`/`startMaintenance`/`stopMaintenance` 调度；`getSourceState`/`refreshSourceState(s)`/`evaluateSourceState`；`checkConsistency`/`repairConsistency`；`getMigrationStatus`；overview/search/read/inspect 的 `ensureCurrentSourceOrThrow` 与结果 `sourceState`；`inspectMedia` 的 generation 检查；close 清理调度。 |
| `packages/media/src/index.ts` | 导出新 notices；apply 生命周期 effect：startMaintenance、dispose 时 stopMaintenance + close。 |
| `packages/media/test/retention.test.mjs` | 新增 8 项公共接缝测试：TTL 受控时钟、幂等级联清真实缓存文件/审计 content-free/重启持久、in-flight speech+inspect 竞态栅栏、来源 missing/replaced/attachment expired 与重开、迁移失败拒绝写与恢复、一致性检查/修复（search/embedding/orphan）、调度生命周期、进行中可观察。 |
| `packages/media/eval/ticket-27-retention-cleanup.mjs`、`eval/support/t19-probe-plugin/index.mjs` | 真实验收脚本；验证-only probe 新增 `retention` op（不随产品打包）。 |
| `packages/media/README.md` | 新增 #27 章节、配置项、测试计数更新。 |

## 3. 验收命令与结果

```sh
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json          # build 通过
node --test packages/media/test/*.test.mjs                                 # 107 tests / 107 pass / 0 fail
node packages/media/eval/ticket-27-retention-cleanup.mjs                   # real DSH acceptance: PASSED checks=18 failures=
```

真实 DSH 干净 profile 验收（2026-12-22，隔离 `~/.dsh/media-acceptance/ticket-27-retention-cleanup`）18/18：clean profile 初始化/安装根 bundle/验证-only probe/真实 Host 启动；`getStatus().schemaVersion===6`、migration ready、retention 配置值；scheduler 随 apply 激活、ttl 默认 30 天；`media_open` 通过真实 service 契约打开固定 WAV；真实 ffprobe/ffmpeg 结构分析后 `checkConsistency().healthy===true`；`purgeMedia` 级联（removedEvidence 20、coverage 1、assets 1）且 boundary 全 false；原文件 SHA 不变、memory sentinel 存在；audit 1 条 content-free；二次 purge 幂等；counts 归零；purge 后 consistency healthy；`runMaintenance` 完成；已删资产 `MEDIA_NOT_FOUND`；host 干净停止。

## 4. 限制

- TTL 过期用可控时钟（`dependencies.clock`）在 `retention.test.mjs` 中确定性验证；真实 DSH 验收不等待 30 天 TTL。
- 真实 DSH 验收不运行语音/标签/embedding/GPU 模型（structural 分析真实 ffprobe/ffmpeg）；in-flight race fence 与 embedding 索引修复由离线确定性测试覆盖。
- 部分文件清理失败路径只通过实现约定与字段（`status:'partial'`、`cache.failedFiles`、`diagnosticCode`）设计，未在 CI 中注入 OS 删除失败。
- 一致性检查中 frame 文件缺失标记为 repairable:false（无法从证据重建原始帧字节）；派生 FTS/embedding 索引与孤儿缓存可重建/清除。