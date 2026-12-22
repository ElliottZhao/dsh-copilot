# dsh-copilot-media

DeepSeek Harness 副驾驶的独立媒体证据子插件（workspace 包 `dsh-copilot-media`，插件行 `copilot-media`）。它把“用户明确给出的本地媒体”登记为不透明媒体资产，用轻量结构分析产生不可变媒体证据，并报告逐流覆盖目录。

> 当前进度：工单 #19 tracer bullet。`media_open` / `media_overview` 已实现；`media_search` / `media_read` / `media_inspect` 已按固定五工具面注册，但只返回结构化的 `MEDIA_NOT_IMPLEMENTED` 结果（不检索、不读取、不抽帧、不产生覆盖）。`media_open` 只做来源授权、内容哈希、ffprobe 探测与 ffmpeg 轻量结构分析（silencedetect / scene change），不加载模型、不跑 ASR。

## 结构

| 文件 | 作用 |
| --- | --- |
| `src/contracts.ts` | 版本化契约：config、错误码、媒体资产/流/证据/覆盖/任务/硬件 DTO、可注入接缝与 `mapStreamPtsToCanonicalMs`。 |
| `src/store.ts` | 插件自有单文件 SQLite（`<DSH_HOME>/data/dsh-copilot-media/media.sqlite`）：显式 `PRAGMA user_version`、有序 `MEDIA_SCHEMA_MIGRATIONS` v1、WAL、外键、证据不可变触发器。 |
| `src/service.ts` | `MediaService`（`ctx.copilotMedia`）：来源授权、哈希去重、探测规范化、结构证据/覆盖、overview、重跑分析（追加）、删除、状态与只读 Settings 状态。 |
| `src/tools.ts` | 固定五个 `media_*` 工具的 schema、参数校验、结构化错误、纯 `render`；不含领域规则。 |
| `src/host.ts` | 薄 Host 适配：从当前 turn 的直接用户消息/DSH 文件附件生成授权；经 `ctx.llm.resolveModelInfo` 读取当前模型图像能力。 |
| `src/probe.ts` | ffprobe 绝对路径 + argv 数组适配与 `normalizeFfprobeJson`（保留 timebase/start PTS/fps/VFR）。 |
| `src/analyzers.ts` | 轻量结构分析器：`ffmpeg-silencedetect`（静音/声音区间）与 `ffmpeg-scene-detect`（镜头切点，点观测）。 |
| `src/hardware.ts` | 只读硬件探测：RAM、插件数据盘可用空间、可选 `nvidia-smi` GPU/显存/驱动；失败只降级为 null/状态，不伪造。 |
| `src/index.ts` | `apply(ctx, config)`：初始化服务、提供 `ctx.copilotMedia`、在 `ctx.inject(['tools'])` 里恰好注册五个工具；卸载/热重载释放全部注册与数据库句柄。 |
| `client.js` | 原生 `settings.section` 条目 `copilot-media`：只读、主题变量/locale、仅挂载 `copilotMedia/status` Remote；显示 GPU/显存/RAM/磁盘与模型未就绪。 |
| `test/` | 仅经 `MediaService` 公共契约与 `apply(ctx, config)` 两个接缝的确定性 `node:test` 测试。 |

## 公开契约速览

- `service.openMedia(input, authorization, options)`：input 只接受 `{ path }` 或 `{ attachmentId }` 之一；`authorization` 由 Host 从当前 turn 直接用户消息生成，绝不来自模型参数。仅授权路径/附件被接受；拒绝越权、`..`、设备路径、UNC/URI、symlink/junction、目录、空文件与超限文件。SHA-256 内容哈希去重、不复制原件、不返回路径/base64；重复打开直接返回同一 `mediaId` 且不重新探测/分析。
- `service.getMediaOverview({ mediaId, startMs?, endMs?, level?, limit? })`：按规范 `[0, durationMs)` 左闭右开毫秒时间轴分页显示结构证据（每条带时间、evidenceId、basis/confidence/analyzer 版本），逐流 `analyzed`/`sampled`/`gaps` 覆盖目录，`unanalyzedStreams` 与 `semantic: not_available`（不会把未分析说成不存在）。`limit` 默认 8、最大 20（可配置，绝对上限 50）。
- `rerunLightAnalysis(mediaId)`：对原媒体追加新 run 的证据/覆盖，不改写旧证据（分析器版本或参数改变时新旧都在）。
- `getEvidence(id)`、`deleteMedia(id)`、`listTasks()`、`getStatus()`、`getRuntimeStatus()` / Typert Remote `status()`。
- `searchMedia/readMedia/inspectMedia` 返回 `{ ok:false, status:'unimplemented', error:{ code:'MEDIA_NOT_IMPLEMENTED', ... }, coverageUnknown:true }`，不新增任何覆盖或证据。
- 语义：点观测用 `at: { ms, pts, frameIndex }`，区间观测用 `interval: { startMs, endMs }`，同一记录互斥；`mapStreamPtsToCanonicalMs = originMs + round((pts - startPts) * timeBase * 1000)`，从不用帧号除以平均 FPS。
- 依赖注入：`clock`、`ids`、`probe`、`analyzers`、`hardware`、`budget`，以及为后续工单预留但本票不调用的 `decoder` / `runtime` / `downloader`。`MediaService` 不暴露 Cordis、SQLite 或文件句柄。
- `MediaService.prototype` 带 Typert 源模式 marker，仅声明无参只读 `status`；客户端 `$mount` 只带同一 descriptor。

## 数据与边界

- 数据目录：`<DSH_HOME>/data/dsh-copilot-media/`（与 memory 的 `data/dsh-copilot-memory/` 独立）；SQLite 文件以 WAL 打开，只保存元数据/证据/覆盖，原媒体仍在用户原路径，不复制、删除媒体数据不删原件。
- schema v1 表：`media_assets`、`media_sources`、`media_streams`、`media_evidence`（UPDATE/DELETE 触发器保护不可变）、`media_analysis_runs`、`media_coverage`、`sampling_plans`、`media_requests`、`media_tasks`、`schema_meta`。版本高于支持或迁移失败 → `MEDIA_MIGRATION_FAILED` 并拒绝写入。
- 不写 memory 账本；不启动 daemon；不监听端口（只有 Host 现有 webServer 的 RPC 被 Settings 使用）。
- 默认限额见 `DEFAULT_MEDIA_CONFIG`（非永久承诺）：单来源 8 GiB、工具超时 120s、探测 15s、结构分析 60s、硬件探测 2s。

## 测试与验收

```sh
pnpm --filter dsh-copilot-media build
pnpm --filter dsh-copilot-media typecheck
pnpm --filter dsh-copilot-media test        # node:test，共 25 项
node packages/media/eval/real-dsh.mjs --report docs/implementation/media/ticket-19-host-tracer-evidence.json
```

自动测试只使用真实临时 SQLite、生成的小 WAV、假探针/分析器/时钟/ID；真实 ffprobe/ffmpeg 路径只验证生成 WAV 的离线探测与结构分析，不访问网络、模型或 GPU。完整实现说明、真实 DSH 干净 profile 验收与已知限制见 [`docs/implementation/media/ticket-19-host-tracer.md`](../../docs/implementation/media/ticket-19-host-tracer.md)。
