# ADR-0015：宿主无关领域模块与 Rust 领域内核（记忆 napi-rs、媒体本地 RPC worker）

- 状态：已接受（2026-12-23，架构基线；迁移实现见架构迁移 SPEC）
- 日期：2026-12-23
- 关联：修订 ADR-0001–ADR-0014 中与本架构冲突的实现条款；Spec #55 的默认媒体侦察以本架构为前提。

## 上下文

当前 `dsh-copilot-memory` 与 `dsh-copilot-media` 的领域逻辑是宿主进程内的 TypeScript：`contracts.ts` 直接依赖 `@deepseek-ai/dsh-error` 与 `schemastery`，生命周期、工具渲染与领域规则互相渗透，`MediaService` 单文件约 6,374 行、`MemoryService` 约 1,519 行外加多个协作模块；同步 SQLite 调用压在宿主事件循环上；领域测试大多只能穿过 Cordis/工具接线。两个上下文都无法作为独立模块运行或替换实现。

并行设计评审（候选 1 的四份接口设计、候选 4 的媒体模块拆分、候选 2 的记忆 napi-rs 边界、候选 3 的媒体 worker 协议、Spec #55 的新架构重设计）确认：宿主耦合部分必须留在 TypeScript 薄适配器里；宿主无关的领域核心应整体迁入 Rust，并按上下文选择不同的适配器：记忆用进程内 napi-rs 原生模块，媒体用插件拥有的进程外本地 RPC worker。用户决定一次性完整迁移到该架构，不分期、不折中；Spec #55 尚未实施，因此可直接在新架构上重新设计。

## 决定

1. **两个上下文独立，领域核心全部是 Rust**：`dsh-copilot-memory` 与 `dsh-copilot-media` 各自拥有一个宿主无关的领域模块接口；迁移完成后不再存在任何 TypeScript 领域规则实现（无业务 SQL、无 spawn、无 fetch、无模型下载、无领域状态机）。TypeScript 只保留宿主适配器：Cordis 生命周期、事件/子代理接线、工具 schema 与 render、设置 remote-methods、会话来源/身份解析、图像能力与许可、附件回写、宿主 LLM/凭据/技能、错误码映射。
2. **宿主无关的深模块接口**：用用例级命名方法（不是单一万能 `execute(cmd)` 命令联合）；`Actor`/`CallCtx`（principal、scope、purpose、requestId、signal、deadline）只能由宿主适配器从已认证执行上下文生成，模型参数与 `mediaId` 不是凭据；领域错误是宿主无关的稳定 `DomainError` 码，由适配器映射到 `MemoryError`/`MediaError`（仍 extends 宿主 `HarnessError`）；领域 DTO 不导入 Cordis、`HarnessError`、Schema 或 remote-methods；跨接缝依赖用显式端口（会话事件源、宿主推理/凭据、出站策略/发布门、图像附件回写、媒体分析器、存储工厂）；常用工具面与管理/设置入口分开。
3. **记忆核心 = 进程内 napi-rs 原生模块**：Rust `MemoryCore` 独占记忆账本 SQLite 文件（单写者/WAL、短事务、显式迁移），拥有记忆信封、证据、承诺、候选治理、冲突、检索（FTS5 + sqlite-vec + 递归 CTE 图 + 融合）、保留/删除、可移植性、任务经验等全部领域规则；长查询/写命令走串行执行者与有界读线程，不阻塞宿主事件循环；只导出粗粒度异步域命令，不暴露 SQL/连接/行游标。宿主 LLM、embedding/rerank、凭据与技能发布由 TypeScript 端口按操作提供，结果只能经 `propose` 等命令进入领域治理；Rust 不持有凭据、不联网。`node:sqlite`/`better-sqlite3` 不再作为记忆存储运行时。
4. **媒体核心 = 插件拥有的 Rust 本地 RPC worker**：插件生命周期 spawn 固定二进制子进程（懒启动、热重载先 drain、退出即清理；不是常驻 daemon，不监听 TCP/HTTP 端口）；stdio（或 Windows 命名管道）上以长度前缀分帧（4 字节长度 + 1 字节标志 + CBOR）通信，`hello→ready` 握手 + 一次性 token + 协议/schema 版本交集，失败即拒绝。消息含 `req/accepted/event/credit/cancel/done/fail` 与产物 `blob` 拉取；事件/字节背压用信用窗口，取消/截止时间双时钟执行。worker 独占媒体 SQLite 文件（含 v7 侦察表）、媒体证据/覆盖/采样/对齐/索引检索、ffmpeg/ffprobe、whisper.cpp、sherpa-onnx、ONNX、模型下载校验、GPU 运行时监督与清理；宿主只监督 worker，worker 监督全部后代进程。外部推理与凭据经反向 `host.infer` 请求由 TypeScript 端口执行；图像大块以产物拉取、校验后由宿主 `attachments.saveImages` 回写。崩溃后未决请求以明确错误失败、不静默重放，下次启动回收租约与半成品。
5. **迁移即完整切换，无双重实现**：架构迁移工作作为新的 SPEC（阻塞 Spec #55）。实现各领域用例时可以采用 expand–contract 保持主题分支可集成，但最终交付必须删除旧 TypeScript 领域实现，禁止长期双实现、双写或生产开关回退到旧实现；没有“先只迁一部分”的中间验收态。Spec #55 的所有子票按新架构改写，并以此迁移 SPEC 为前置阻塞项。
6. **ADR 适配**：ADR-0001–ADR-0014 中所有与以上决定冲突的实现形态条款（例如 TypeScript 负责编排、`node:sqlite` 主运行时、v1 不自建 N-API、媒体独立子插件仅 TS、`MediaService` 为公共接缝、迁移前不引入进程等）均以本 ADR 为准并已加迁移修订条款；业务语义、证据/覆盖/承诺/作用域/治理/边界与安全护栏等未被本 ADR 明确修改的决定继续有效。
7. **验证**：宿主无关接口契约测试（Rust + TS 双端 DTO 等价）、媒体 worker 协议一致性/故障注入测试（背压、取消、崩溃、重启、版本不匹配）、记忆黄金对照（旧 TS 实现产出的冻结数据库与语料，迁移前后结果集合/排序/平局/迁移/错误码一致）、真实 DSH 与 Electron 夹层适配加载验收；342 条既有测试（memory 218、media 124）必须迁移为接口/协议级契约测试而非保留对旧私有实现的依赖。

## 实现基线（Issue #68）

宿主无关接口、DTO、端口、版本化黄金校验与架构边界的落地约定见 [domain-contracts.md](../architecture/domain-contracts.md)。旧 `MemoryService`/`MediaService` 公共方法到新用例、管理角色或宿主适配器职责的完整映射见 [service-method-mapping.md](../architecture/service-method-mapping.md)。这两份文档固定后续票的命名与归属；后续实现不得通过新增 `execute(cmd)` 总入口或把 `Reconnaissance` 暴露为第六个工具绕过它们。

## 最终验收状态（Issue #79，2026-12-24）

- 旧 TypeScript 领域实现、旧测试与一次性 `node:sqlite` 原型已删除；`test/architecture-boundaries.test.mjs` 与 CI 继续强制边界、依赖与无生产回退开关；实际 tarball 校验由 `pnpm verify:package` 执行。
- win32-x64 实测：Node 26.14.0 与 DSH Electron 44.11.5 / Node 24.22.3 加载真实 napi addon（open/ingest/remember/recall）并驱动真实 Rust worker（status/ping）；真实 DSH 0.3.0-rc.5 clean profile 中完成记忆捕获 + pre-step 召回注入、五个媒体工具与 `copilotMedia.status()` 最小链路。
- **未达成/未验证**：旧 342 条测试没有逐条等价迁移；旧记忆/媒体能力子集仍未迁入 Rust（见 `memory-host-switch.md`、`media-host-switch.md`）；macOS/Linux/Node 22.18 没有在本机运行，CI 矩阵仅配置未执行；没有任何代码签名；真实设置页 UI、热重载/崩溃恢复/取消的真实宿主级故障注入未验收。逐条证据与未达成项见 [Spec #67 最终验收报告](../acceptance/spec-67-final-acceptance.md)。

## 后果

- 正向：两个领域模块可被工具、pre-step、后台捕获、子代理、设置页与独立评测/CLI 共同驱动；宿主耦合不再泄漏进领域；记忆检索不再阻塞宿主事件循环；媒体重任务/原生崩溃与宿主隔离，worker 独占存储与模型运行时；Rust 内核可按上下文独立测试与演进。
- 代价：引入 Rust 工具链、napi-rs 与 worker 二进制跨平台构建/签名/打包；协议版本与错误映射成为长期契约；迁移期需同时维护两套测试直至切换；媒体 RPC 增加序列化与 spool 成本；napi-rs 原生崩溃/段错误仍可能带走宿主进程。
- 不作妥协：迁移完成前 Spec #55 不得实施；不存在“只在 TS 里先做一版”的路径。
