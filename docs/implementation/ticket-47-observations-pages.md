# T10 (#47) — Observations、pages/mental models 与后台巩固调度

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

父 spec #37；分支 `t37-t10-observations-pages`。

## 交付
- 单一 v9→v10 迁移追加 `observations` / `pages` / `page_revisions` DDL（`observations-pages-schema.ts`），不改 `CURRENT_SCHEMA_VERSION = 10`。
- Observations 派生层：`recordObservation` / `listObservations` / `getObservation` / `rebuildObservations`；`supportCountDistinct` 只由原始 evidence id 去重、`contradictionCount`、`independentSourceCount`、`firstSeenAt` / `lastSeenAt`、`stale`、`derived:true`；quote 必须是原始 excerpt 的精确子串；derived 不可作 evidence、不进入 promotion/credit。
- Pages：`createPage` / `editPage` / `listPages` / `getPage` / `queryPages` / `exportPagesMarkdown` / `exportPageMarkdown`；citations[{memoryId,versionId}]、version 与 page_revisions editHistory、asOf/refreshedAt、stale、generatedBy、userEdited；user edit 生成新 revision 并优先于自动刷新；asOf 过期或来源缺失/删除→stale；读取纯 DB 无 LLM。
- 工具：`memory_list_observations`、`memory_get_observation`、`memory_page`（scope 由 host context 解析，输出 conforms schema；page / observation surface 写 recall receipt）。
- 后台巩固：复用 `eval_jobs`，`observation_refresh` / `page_refresh` / `derived_maintenance` 三种 kind 全程经 `runEvalJobs` 的状态机（幂等 jobKey、lease、指数退避、budget-skipped、重试、恢复）。触发：session event（turn/end / reflection triggers）、证据变更（ingestEnvelope）、用户编辑、prediction_settled 合约夹具、cumulative、idle timer 近似、周期 maintenance、startup recovery。
- page refresh LLM 路径经 `BackgroundLlmRuntime.completeForConsolidation`，所有 LLM 调用写 `inference_costs`（无 usage→null；skipped/failure 单列）；无模型时确定性 recall fallback 并记 skipped。
- T05 memory_reflect 的 `pages-unavailable` 降级链已由 `MemoryService.searchPagesForReflect` 提供 pages provider 接上（命中时移除该标记并给 citations）；无 page 时保留原行为。
- T12 的 `prediction_settled` 合约夹具：`test-support/prediction-settled-fixture.mjs`；`MemoryService.onPredictionSettled` 只入队 `page_refresh`，不实现世界预测/实验。

## 验证
- `pnpm typecheck`（repo root）通过。
- `pnpm test`（repo root，memory 全量）310 pass / 0 fail（合并 T06 后）。
- 新测试：`packages/memory/test/observations-pages.test.mjs`（12 个）。
