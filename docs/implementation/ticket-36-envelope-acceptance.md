# 工单 #36：Memory Envelope 端到端验收与文档收尾

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 日期：2026-12-22
- 仓库分支：`ticket-36-acceptance-closeout`（基于 `spec-30-memory-envelope` 的 `bac191b`，包含 #31–#35；提交前已合入 integration 最新 tip `8ba3702`，其仅新增后续 ADR/设计/研究文档）
- 范围：Spec #30 / ADR-0010 第一落地范围的验收、文档收尾；不新增模型工具、UI、Config 字段或外部推理/网络调用。

## 1. 已落地的实现范围

- **公共契约**：`ctx.copilotMemory` / `MemoryService` 提供 `ingestEnvelope(input, caller)`、`getEnvelope(id, caller)`、`listEnvelopes(caller, options)`、`markEnvelopeStale(id, reason, caller)`、`forgetEnvelope(id, caller)`；返回不可变 DTO，不可见与不存在同样不泄露存在性。
- **信封 schema**：输入 `schemaVersion: 1`；五类 `sourceKind`（`session_log`、`web_page`、`local_file`、`audio`、`video`）；外部四类默认 `external_untrusted`，`session_log` 默认 `session_log` 并支持块级覆盖；分离 `recordedAt` / `occurredAt`，支持 `validFrom` / `validTo`、块级 locator/language/时间/信任、0..16 步派生链、0..16 个安全 flags、`completeness: complete|partial`、`sensitivity: normal|private`；secret 声明与 secret 模式内容被拒绝且零写入。
- **有界存储**：最多 32 个规范化块；单块与整封预算复用 `maxExcerptChars`；超限截断并标记 `truncated`，保留 locator 与来源哈希；未提供 `sourceHash` 时按规范化块确定性计算；空白块跳过，0 块产生 0 条证据。
- **存储与迁移**：实际数据库 schema 版本为 **9**（`CURRENT_SCHEMA_VERSION = 9`）。v8→v9 单事务迁移新增 `memory_envelopes` 与 `memory_envelope_blocks` 表及索引；失败回滚并保持旧 `user_version`，降级返回 `MEMORY_MIGRATION_FAILED`；旧证据/承诺保持可读且不回填信封。导出/导入格式未新增信封对象。
- **生命周期**：同 scope 内相同快照复用（`reused: true`）；跨源同内容保留独立佐证；同来源新快照形成 `previousEnvelopeId` 版本链并令旧版 `staleReason: newer_snapshot`；显式 `markEnvelopeStale` 幂等保留首次原因；stale/过期后重抓创建新版本。保留期复用 `evidenceRetentionDays`（默认 30 天，0 关闭），到期清空块内容与证据摘录、置 `expired` 并保留元数据与哈希。承诺 hard delete 级联清理不再被引用的块与孤儿信封；`forgetEnvelope` 在有承诺引用时返回 `MEMORY_CONFLICT` 且零部分删除，否则单事务清理信封/块/证据/插件自有导出副本并返回清理计数与边界。不触碰原始文件、Session Log、媒体原件或 DSH 附件。
- **Session Log 适配器**：`src/session-log-envelope.ts` 在既有 `ingestTurn` 同事务内为成功 turn 已产生的证据生成且仅生成一个 `session_log` 信封；复用既有 evidence，不新增证据/候选，保留逐块 `sourceTrust` 与既有自动激活规则；重放/恢复/重复触发幂等，不同 turn 互不 stale；失败/取消/隐藏推理/插件注入/中间消息/压缩摘要不产生信封。

## 2. 固定验收夹具

新增 `packages/memory/test/memory-envelope-acceptance.test.mjs`：固定夹具 + 注入确定性时钟与 ID + 真实临时 SQLite，经 `apply(ctx, config, { clock, idGenerator })` 暴露的 `ctx.copilotMemory` 公共契约驱动；不查询私有表，不访问真实网络或模型（`globalThis.fetch` 离线守卫断言 0 次尝试）。

| 验收项 | 夹具覆盖 |
|---|---|
| 五类 `sourceKind` | 固定五源各自 ingest，默认信任映射、块/证据双向关联、内容哈希与不可变 DTO |
| 同源同快照复用 | 推进时钟后重复 ingest 返回 `reused: true`、相同信封/证据 ID 与原 `recordedAt` |
| 跨源同内容佐证 | 网页与本地文件同文不同信封/证据，互不覆盖或 stale |
| 同源新快照版本链与旧版 stale | 同 `sourceId` 改内容生成新版本并 stale 旧版；恢复旧内容仍创建第三版，不复活旧版 |
| 显式 stale | `markEnvelopeStale` 首次生效、再次调用幂等保留首次原因、不可见调用者返回 `MEMORY_NOT_FOUND`；stale 后重抓新版本 |
| partial / 超预算截断 | `completeness: partial` + flags；34 块输入压为 32 块，超长块截断并保留 locator/语言/来源哈希 |
| 默认 scope 与 project/user 确认 | task→session 默认；project/user 未确认被拒且零写入；确认后使用宿主解析 id；跨 project/user 不可见 |
| 保留到期 | 29 天保留内容、30 天到期清空块与证据摘录但保留元数据/哈希；active 承诺保留；重新抓取生成新版本 |
| 承诺 hard delete 级联 | 删除共享信封一条证据的承诺只清对应块、信封保留；删除最后引用后孤儿信封清除 |
| `forgetEnvelope` 阻止与清理 | 两证据仍被承诺引用时拒绝且无部分删除（含导出副本不变）；无引用时清理信封/块/证据/导出副本，原始文件不变，重复遗忘与缺失同结果 |
| Session Log 适配器幂等与过滤 | 固定事件序列覆盖成功/失败/取消/纯排除 turn；重复事件与公开 `ingestTurn` 重放不重复；不同 turn 独立；冷重挂载后仍幂等；隐藏推理、系统/插件注入、中间消息与压缩摘要标记不泄漏；无新模型工具 |

## 3. 验证结果

- `pnpm typecheck`：通过（根包与 `dsh-copilot-memory`）。
- `pnpm build`：通过（根包与 `dsh-copilot-memory` 重新生成 `dist`）。
- `pnpm test`：通过，**217 tests / 217 pass / 0 fail**（新增 4 条固定验收测试 + 既有 213 条记忆 v1 测试）。
- `node --test packages/memory/test/memory-envelope-acceptance.test.mjs`：4 tests / 4 pass。
- 既有相关回归测试均通过：`memory-envelope.test.mjs`、`memory-envelope-history.test.mjs`、`memory-envelope-scope.test.mjs`、`memory-envelope-retention.test.mjs`、`session-log-envelope.test.mjs`，以及捕获生命周期、工具输出 schema、召回/预步骤、技能、任务经验、冲突、保留删除导出、宿主兼容与恢复测试。

## 4. 未变行为与边界核对

- 未改动 `packages/memory/src/tools.ts`、`packages/memory/client.js`、`locale/*`、`external-*.ts`、`retrieval.ts` 与 Config 字段/默认值；根入口未新增依赖或网络调用。
- 模型可见工具仍仅 `memory_search` / `memory_get` / `memory_remember`，无 `memory_ingest`；`memory_search`/`memory_get`/`memory_remember` 的输入输出 schema 与行为测试全部通过；pre-step 自动召回、`turn/end` 后台捕获、`subagent/end` 任务经验与技能 provider 测试全部通过。
- 信封仅经显式 `ingestEnvelope`（来源适配器/未来桥接）或既有 Session Log 自动捕获进入；外部来源证据不会自动成为 active 承诺，也不是记忆技能或任务经验。
- 本票未修改媒体子插件代码、GLOSSARY.md、设计补充文档或任何 media spec/issues；source checkout 中他人未提交文档未触碰。

## 5. 仍属后续 / 限制

- 未实现专用网页抓取器、本地文件解析/索引器、音频/视频 ASR/OCR 采集器等来源适配器，也未实现 `dsh-copilot-media` 的 memory bridge。后续适配器应直接调用 `ingestEnvelope`，不得写 SQLite 或私有模块。
- 未实现自动信封触发候选抽取/巩固调度、世界/价值模型或状态投影；ADR-0011/0012 后续消费者可使用稳定信封/证据 ID、来源元数据与派生链消费本范围产物。
- 未新增每来源独立配额/Config/UI、信封触发的模型工具或搜索界面、导出格式中的信封对象、跨进程 HTTP API、多租户、云同步或整库加密。
- 各来源真实抓取的解析成本、权限与法律条款、媒体桥接时的引用一致性仍未验证，不在本票验收声明内。
- `forgetEnvelope` 重复调用与不存在/不可见 ID 一样返回 `MEMORY_NOT_FOUND`（不泄露存在性）；首次成功已做完整清理并返回审计计数与边界。
