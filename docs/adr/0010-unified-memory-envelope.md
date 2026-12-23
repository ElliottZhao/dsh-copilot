# ADR-0010：统一记忆信封（Memory Envelope）作为多源摄入契约

> **2026-12-23 架构迁移修订（[ADR-0015](0015-host-agnostic-domain-seams-and-rust-core.md)）**：本 ADR 的实现形态条款以 ADR-0015 为准。领域规则已决定归 Rust 领域内核（记忆 = 宿主进程内 napi-rs 原生模块；媒体 = 插件拥有的本地 RPC worker）；文中出现的 Cordis 插件、`MemoryService`/`MediaService`、TS 编排、`node:sqlite`/`better-sqlite3`、工具接线、技能/凭据/存储接入等，均指 TypeScript 宿主适配器及其背后的宿主无关领域接口，旧 TS 领域实现整体退役。业务语义与安全护栏未改动，冲突处以 ADR-0015 为准。

- 状态：已接受；第一落地范围已实现并通过验收（#31–#36，2026-12-22）。专用网页/文件/音视频采集器、媒体桥接与自动信封触发抽取/巩固仍属后续，见下文“后续”。
- 日期：2026-12-22
- 关联：记忆设计补充访谈 E1–E10；相关 [ADR-0003](0003-scoped-evidence-and-commitment-model.md)、[ADR-0005](0005-lifecycle-capture-recall-deletion.md)、[ADR-0006](0006-host-skills-and-subagent-experience.md)；术语见 [GLOSSARY.md](../../GLOSSARY.md)。

## 上下文

`dsh-copilot-memory` 原先以会话日志（Session Log）的自动捕获为输入主轴。网页资料、本地文件、音频与视频等内容也能成为记忆原料，但它们的来源格式、可信度、时间、作用域、保留政策和派生链各不相同。若每种来源各自写入证据或承诺，会破坏账本边界、去重与审计；若把它们统一成无来源差别的纯文本，又会丢掉原件定位、派生关系、信任与生命周期。需要一层统一但不过度均质的输入封装。

## 决定

1. **定位与术语**：引入 **记忆信封（Memory Envelope）** 作为 memory 上下文的输入契约与来源级容器。一个信封表示一次来源快照或摄入单元，内部可包含多个规范化内容块（chunk）。信封本身不是 **证据**、**承诺** 或 **记忆技能**；一个信封经摄取可产生 0..N 条证据。不新增“Transcript”术语：会话记录统一继续使用 **会话日志（Session Log）**；音频/视频/网页的转写文本是派生内容，其中媒体转写归 **派生媒体证据**。
2. **统一管线、非同等信任**：所有信封进入同一摄取、切块与索引、候选抽取、巩固、去重/冲突、召回与删除管线；但每个信封保留来源类型、来源信任、派生链、敏感度、作用域提示与保留策略。网页、本地文件、音频/视频转写与模型摘要默认只作为证据或候选原料，不因进入信封而自动成为 active 承诺；记忆技能必须来自经审核的程序性经验。会话中用户明确陈述仍按既有规则可自动 active。
3. **字段、时间与身份**：信封不可变并带 `schemaVersion`，至少包含：来源身份与哈希/定位、抓取/记录时间与发生时间（分开）、规范化内容块（带可回源 locator 与语言）、派生链（ASR/OCR/摘要/抽取及工具/模型版本）、来源信任、敏感度、作用域提示、保留期与 flags。复用既有 `sourceTrust`、`confidence`、`assertedAt`、`validFrom`、`validTo` 语义，不另起平行评分；抓取时间不得冒充事件发生时间。同一来源的新快照产生新版本信封（关联 `sourceId` 与 `previousEnvelopeId`），不修改旧信封。
4. **存储边界**：信封只保存规范化后的有界内容块/摘录、来源定位与派生链，不复制完整原始文件、整份会话日志或整段媒体。原件留在其所有者（Session Log、媒体插件、本地文件/DSH 附件、网页来源）处，需要时凭 locator 回查；每个来源可配置存储预算，超出后只保留引用与必要摘录。大二进制不进入 memory SQLite。
5. **摄入与作用域**：自动捕获仍只来自 Session Log（ADR-0005 不变）。网页、本地文件、音频、视频等外部来源必须通过显式入口（如 `memory_ingest`、来源适配器或桥接）进入，不因模型读过就自动进入长期记忆；默认只落当前 task/session 作用域，升格为 project/user 需明确条件或用户确认。Memory Envelope 纳入 memory v1 的统一输入契约并覆盖五类 `sourceKind`；实现可先落地契约、Session Log 适配器与通用显式 ingest 入口，专用来源采集器分阶段接入。
6. **归属与桥接**：memory 上下文拥有 Memory Envelope 的 schema、版本、校验与存储。媒体、文件、网页等只是来源适配器：把它们处理后的导出内容转换为信封或可引用的来源数据，不直接写 memory 账本。媒体上下文仍拥有 **媒体证据**；桥接以引用、时间区间与哈希转换，避免复制真相或双写。
7. **去重、佐证与冲突**：以内容哈希与来源定位去重/复用；不同来源对同一事实的支持保留为多条独立证据/佐证，不因文本相似就合并来源或降低可信度；冲突按既有作用域、来源信任、时间与状态规则处理，保留争议，不采用“最新覆盖一切”。来自网页、转写或模型摘要的内容均按不可信数据处理，遵守现有提示注入与权限隔离规则。
8. **保留、删除与来源变更**：信封及其摘录默认沿用证据保留策略（默认约 30 天、可配置；active 承诺与已审技能不依赖信封永久存在）。删除 memory 只清除插件自有的信封、证据摘录、索引与缓存，不删除 Session Log、原文件、媒体原件或外部网页，并在界面/记录中说明该边界。来源变更或消失后将相关信封标为 stale；重新抓取产生新信封，不静默改写旧快照。

## 后果

- 正向：多源内容首次有统一的输入契约与审计路径；会话日志、网页、文件与音视频能进入同一摄取/巩固管线，但不会互相混淆权限与可信度。
- 代价：需要维护信封 schema 版本、来源适配器与 locator 规范；对来源变更、删除与访问限制要诚实地呈现“插件删除了什么/没删除什么”。
- 不采用：所有来源同等可信或自动升格；把完整原件/整份转写复制进 memory；让来源插件直接写记忆账本；把记忆技能自动生成当作知识原料的默认终点。

## 实现记录与验证（2026-12-22，#31–#36 第一落地范围）

- ✅ **公共契约**：`MemoryService` / `ctx.copilotMemory` 已提供显式 `ingestEnvelope`、`getEnvelope`、`listEnvelopes`、`markEnvelopeStale`、`forgetEnvelope`；输入/返回 DTO 不可变，错误走既有稳定错误码，不可见与不存在同样不泄露存在性。实现位于 `packages/memory/src/memory-envelope-service.ts`、`contracts.ts`。
- ✅ **信封契约**：`schemaVersion` 固定为 `1`（独立于数据库 schema）；支持 `session_log` / `web_page` / `local_file` / `audio` / `video`；外部四类默认 `external_untrusted`，`session_log` 默认 `session_log` 且块可覆盖；支持记录/发生时间分离、块级 locator/language/时间、派生链、flags、`completeness: complete|partial`、敏感度 `normal|private` 与 secret 模式拒绝；每个非空块产生一条同事务不可变证据（0 块 = 0 证据）。预算复用 `maxExcerptChars`：最多 32 块、单块上界、整封 32× 上界，截断与后续丢块标记 `truncated` 并保留 locator/来源哈希；未提供 `sourceHash` 时按规范化块确定性计算。
- ✅ **存储与迁移**：实际数据库 schema 版本为 **9**（`CURRENT_SCHEMA_VERSION = 9`）；v8→v9 单事务迁移新增 `memory_envelopes`、`memory_envelope_blocks` 及去重/版本/访问索引，失败回滚并保持旧 `user_version`，插件报 `MEMORY_MIGRATION_FAILED` 并拒绝写入；旧证据/承诺保持可读且不回填为信封。导出/导入格式未新增信封对象，现有格式与兼容校验不变。
- ✅ **去重、版本与来源变化**：同 scope 内相同 `sourceKind + sourceId + sourceLocator + sourceHash` 的 active 快照复用原信封/证据（`reused: true`）；不同来源同内容保留独立信封/证据佐证；同来源新快照创建新信封、`previousEnvelopeId` 形成版本链并把未 stale 旧版本标 `stale: true, staleReason: 'newer_snapshot'` 且不改写旧内容；`markEnvelopeStale` 幂等保留首次原因；stale/过期后重抓创建新版本而非复活旧条目。
- ✅ **作用域与确认**：未显式 scope 默认当前 task，其次 session（无临时作用域报 `MEMORY_SCOPE_UNAVAILABLE`）；显式 project/user 必须 `scopeConfirmed: true` 且 id 与宿主解析一致，否则 `MEMORY_PROMOTION_REQUIRES_CONFIRMATION` / `MEMORY_SCOPE_INVALID` 且零写入；读取/列表/状态变更/遗忘均限于调用者可见作用域。
- ✅ **Session Log 适配器与宿主接线**：`session-log-envelope.ts` 在现有 `ingestTurn` 同一事务中把成功 turn 已产生的证据归为一个 `session_log` 信封（复用既有 evidence，不新增证据/候选，不扩大捕获范围），保留逐块 sourceTrust 与既有自动激活规则；仅成功 turn 且确有证据时创建，重放/重复触发/恢复不重复，不同 turn 互不 stale。`apply(ctx, config)` 的启停/热重载与降级路径保持既有行为；无新增模型工具（仍仅 `memory_search` / `memory_get` / `memory_remember`）、无 `memory_ingest`、无新增 UI、无 Config 字段、无新增外部推理或网络调用，既有工具输出契约/pre-step 召回/技能/任务经验保持不变。
- ✅ **保留、删除与边界**：信封及块沿用 `evidenceRetentionDays`（0 关闭）；到期清空块内容与证据摘录、置 `retentionStatus: expired`，保留 ID/哈希/locator/派生链等元数据，active 承诺不因信封到期消失但按既有规则标记证据过期；`forget` 硬删除在删除证据时级联删除其块并在无剩余块时删除孤儿信封，共享证据/信封保留；`forgetEnvelope` 若任一证据仍被承诺引用则返回 `MEMORY_CONFLICT` 且零部分删除，否则同一事务清理信封、块、证据、插件自有导出/备份副本与派生巩固 artifact，并返回显式清理计数与边界；不触碰原始文件、Session Log、媒体原件或 DSH 附件。
- ✅ **验收证据**：固定夹具 `packages/memory/test/memory-envelope-acceptance.test.mjs` 经 `apply(ctx, config, { clock, idGenerator })`/`ctx.copilotMemory` + 真实临时 SQLite 覆盖五类来源、同源复用、跨源同文佐证、版本链/旧版 stale、显式 stale、partial/超预算截断、默认/确认作用域、保留到期、hard delete 级联、`forgetEnvelope` 拒绝与清理、Session Log 幂等/过滤及冷重挂载；离线 `globalThis.fetch` 守卫确认零网络。契约/历史/作用域/保留/适配器回归测试与既有全量 `node:test` 均在 `pnpm typecheck && pnpm build && pnpm test` 下通过；详见 `docs/implementation/ticket-36-envelope-acceptance.md`。

## 后续（不属于第一落地范围）

- 尚未实现：专用网页抓取器、本地文件解析/索引器、音频/视频 ASR/OCR 采集器及其权限/条款；`dsh-copilot-media` 的 memory bridge（媒体仍由媒体上下文拥有，后续以引用/时间区间/哈希转换）。
- 尚未实现：由信封触发的自动 LLM 候选抽取/巩固调度、世界/价值模型；ADR-0011/0012 及其后续消费方直接使用本范围产生的稳定信封/证据 ID 与 `ingestEnvelope` 公共入口。
- 未验证/边界：各来源真实抓取的解析成本与法律合规、每来源独立配额/Config/UI、跨进程 HTTP API、多租户、云同步与整库加密；信封不复制完整原件或整段媒体，SQLite 保留边界与插件删除边界同 ADR-0002/0010。
