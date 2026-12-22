# dsh-copilot-media

DeepSeek Harness 副驾驶的独立媒体证据子插件（workspace 包 `dsh-copilot-media`，插件行 `copilot-media`）。它把“用户明确给出的本地媒体”登记为不透明媒体资产，用轻量结构分析产生不可变媒体证据，按需对查询范围运行本地 Whisper 分段转写，并分别报告逐流覆盖、请求与交付。

> 当前进度：截至工单 #20。`media_open` / `media_overview` / `media_read` 已实现；`media_search` / `media_inspect` 仍按固定五工具面注册并只返回结构化 `MEDIA_NOT_IMPLEMENTED`（留给后续工单）。
>
> `media_open` 只做来源授权、内容哈希、ffprobe 探测与 ffmpeg 轻量结构分析，不加载模型、不跑 ASR。`media_read` 或带范围/确认的 `media_overview` 对尚未覆盖的语音窗口触发有界本地转写：小窗口可自动完成；整片索引或超过自动阈值的工作先返回成本/覆盖估算并要求 `confirm: true`（用户显式确认后才可传）。

## 结构

| 文件 | 作用 |
| --- | --- |
| `src/contracts.ts` | 版本化契约：config、错误码、媒体资产/流/证据/覆盖/任务/硬件 DTO、可注入的 `MediaSpeechAnalyzer` 分析器接缝及 `mapStreamPtsToCanonicalMs`。 |
| `src/store.ts` | 插件自有单文件 SQLite（`<DSH_HOME>/data/dsh-copilot-media/media.sqlite`）：`PRAGMA user_version` + 有序迁移 v1→v2（`media_speech_jobs`、请求 `requested_hash`/`reused`）、WAL、外键、证据不可变触发器。 |
| `src/service.ts` | `MediaService`（`ctx.copilotMedia`）：来源授权、哈希去重、探测规范化、结构证据/覆盖、overview、后台语音任务（队列/进度/取消/检查点续跑/幂等去重）、不可变转写证据、`media_read`（时间排序/游标/maxChars/请求-交付记录）、重跑、删除、状态。 |
| `src/speech.ts` | 默认语音分析器：阶段 0A 选定的官方 whisper.cpp v1.9.2 CUDA 12.4 `whisper-cli.exe` + Whisper large-v3-turbo ggml Q5_0。ffmpeg 只抽取请求窗口（16 kHz mono WAV），进程以绝对路径 + argv 数组、`windowsHide`、`shell:false` 启动；超时/取消用 `AbortSignal` + Windows `taskkill /T /F` 进程树清理；带跨进程 GPU 锁目录。解析 `-oj` 的段级 offsets（仅 segment 时间戳，不承诺词级）。 |
| `src/tools.ts` | 固定五个 `media_*` 工具的 schema、参数校验、结构化错误、纯 `render`；`media_read` / `media_overview` 接受显式 `confirm` 并如实声明会调度分析（非并发安全）。 |
| `src/host.ts` | 薄 Host 适配：从当前 turn 的直接用户消息/DSH 文件附件生成授权；经 `ctx.llm.resolveModelInfo` 读取当前模型图像能力。 |
| `src/index.ts` | `apply(ctx, config, runtimeOptions)`：初始化服务、提供 `ctx.copilotMedia`、注册五个工具；按 `dataDir`/环境装配默认语音分析器；卸载/热重载释放注册与数据库句柄。 |
| `src/probe.ts` / `src/analyzers.ts` / `src/hardware.ts` | ffprobe/ffmpeg 轻量适配与只读硬件探测。 |
| `client.js` / `locale/*.json` | 原生 `settings.section` `copilot-media`：只读状态，动态显示是否配置了本地语音分析器；只挂载无参 `copilotMedia/status` Remote。 |
| `test/` | 仅经 `MediaService` 公共契约 / `apply(ctx, config)` 接缝的 `node:test`；另有 speech adapter 的导出纯函数与真实子进程清理测试。 |

## 公开契约速览

- `service.openMedia(input, authorization, options)`：只接受 `{ path }` / `{ attachmentId }`；授权来自 Host 当前 turn 的直接用户消息/附件；拒绝越权、`..`、设备路径、UNC/URI、symlink/junction、目录、空文件与超限文件。SHA-256 去重、不复制原件、不返回路径/base64；重复打开返回同一 `mediaId`，不重新探测/分析、不触发语音。
- `service.getMediaOverview({ mediaId, startMs?, endMs?, level?, limit?, confirm? })`：结构观测、`coverage`、`speechCoverage`（只统计实际 analyze 的 speech 窗口）、`speechAnalysis`（状态/估算/任务/缺口/下一步）、`semantic.speech`（已有逐字转写条目，带 evidenceId/时间/来源）；未覆盖范围保持 unknown。默认整片概览不会自动转写：需要时返回 `confirmation_required` 与估算。
- `service.readMedia({ mediaId, startMs?, endMs?, modalities?, limit?, maxChars?, cursor?, confirm? })`：返回指定 `[startMs,endMs)` 内按时间排序的媒体证据行（`text`、时间、流、kind、`evidenceId`、`provenance`、`confidence`、`basis`、`textType`）；`textType` 区分 `verbatim_transcript` / `summary_or_inference` / `observation`。返回本轮 `requestId`、规范化 `requested`、只含实际交付行的 `delivered`、`reused`/`reusedFromRequestId`、`coverage`/`speechCoverage`、`analysis`（状态/估算/任务/缺口）、`nextCursor` 与继续说明。空结果如覆盖有缺口则 `status:'gap'`，不表述为“没有发生”。`limit` 1–50（默认 20），`maxChars` 100–20000（默认 4000）；`maxChars` 按字符截断行并返回 `textOffset`/`textTruncated` 与游标继续。
- `service.listRequests(mediaId)`：读取已持久化的 `media_read` 请求-交付记录（requested 范围/模态/limit/maxChars/cursor/confirm；delivered parts/chars/truncated/nextCursor/coverageUnknown；status、errorCode、reused）。
- 后台任务：`listTasks()` 合并语音任务（`kind:'speech_transcript'`，状态 `queued|running|partial|complete|failed|cancelled`，progress、diagnosticCode）；`cancelSpeechJob(jobId)`、`resumeSpeechJob(jobId)`（只重试未完成窗口，已完成窗口不重复调用）、`rerunSpeechAnalysis(mediaId, { startMs?, endMs?, streamId? })`（显式重跑，始终追加新 run 的证据，不改旧证据）。
- 幂等键：`sha256(contentHash + analyzer id/version/model + paramsHash + streamId + 窗口列表)`。同覆盖窗口/同 analyzer 的重复请求复用已有覆盖或同一 in-flight job，不重复建模；新版本仅在未覆盖窗口或显式重跑时产生新 run/证据，旧证据保持可读。
- 语音预算（可配置，非永久数值承诺）：`speechAutoConfirmMs=15000`（超过需 confirm）、`speechWindowMs=30000`、`speechMaxDurationMsPerRequest=600000`、`speechMaxCallsPerRequest=20`、`speechMaxCallsTotal=500`、`speechMaxWallMsPerRequest=300000`、`speechMaxWallMsPerJob=300000`、`speechMaxConcurrency=1`、`speechMaxDecodedBytesPerRequest=64 MiB`、成本估算/上限与 GPU 余量（`speechMinFreeVramBytes`）等。超硬预算返回稳定 `MEDIA_BUDGET_EXCEEDED`；取消/超时为 `MEDIA_CANCELLED`/`MEDIA_TIMEOUT`。
- 仅 `MediaService` 公共契约；不暴露 Cordis/SQLite/文件句柄。Typert Remote 仍只声明无参 `status`。

## 默认语音路线与依赖边界

- 选定路线：官方 whisper.cpp **v1.9.2** Windows x64 CUDA 12.4 sidecar（`whisper-cli.exe` + 同目录 DLL）配 **Whisper large-v3-turbo ggml Q5_0**。不是 Python，不调用云端音频 API。仅使用段级时间戳；证据 payload 明确 `timestampGranularity:'segment'`、`wordTimestamps:false`，置信度 0 表示 sidecar 未提供可校准分数。
- 托管默认路径（插件 dataDir 下）：`runtime/whisper.cpp/whisper-cli.exe` 与 `models/whisper/ggml-large-v3-turbo-q5_0.bin`；文件缺失时不伪造能力（speech unconfigured，coverage 保持 unknown）。可用环境变量覆盖（供受控安装/验收）：`DSH_MEDIA_WHISPER_CLI`、`DSH_MEDIA_WHISPER_MODEL`、`DSH_MEDIA_WHISPER_MODEL_ID`、`DSH_MEDIA_WHISPER_THREADS`、`DSH_MEDIA_WHISPER_LANGUAGE`、`DSH_MEDIA_WHISPER_RESOURCE=cpu`、`DSH_MEDIA_GPU_LOCK_DIR`。
- 阶段 0A 未选路线保留在 runtime status 的 `speech.routes`（`not_shipped` + 原因），不会静默替换：@fugood CUDA（本机崩溃）、Vulkan（慢）、ONNX timestamped q4（无自动语言检测）、sherpa tiny（质量不足）、sherpa CUDA（回退 CPU）。
- GPU：服务级并发 1 队列；每个 GPU 窗口前重新探测可用显存，要求 `analyzer.requiredFreeVramBytes + speechMinFreeVramBytes`（默认 1 GiB + 1 GiB）；sidecar 每窗口独立进程，正常退出后即释放显存，无常驻模型。跨进程用 `gpuLockDir` 的 mkdir 独占锁（默认 dataDir/cache/speech/gpu.lock，可被 `DSH_MEDIA_GPU_LOCK_DIR` 覆盖），所有者令牌、超时与陈旧锁回收，finally 释放。
- 数据目录：`<DSH_HOME>/data/dsh-copilot-media/`（独立于 memory）；临时抽取 WAV/CLI JSON 写在 dataDir 的 cache/speech 下，每个窗口 finally 清理；不记录原文、路径或完整命令行日志。

## 数据与边界

- schema v2 在 v1 基础上新增 `media_speech_jobs`（幂等键 unique、窗口检查点 JSON、run/evidence 等）并在 `media_requests` 增加 `requested_hash`、`reused`。证据仍由触发器保护不可变、仅追加；只有成功完成的窗口才追加 `modality='speech'` 的覆盖与 `kind='transcript'` 证据。
- 请求交付：`media_read` 不直接写覆盖；只有分析器实际成功交付的窗口才新增 speech coverage。缺失/截断/未配置/取消/失败/只有诊断说明的部分保持 coverage unknown；缓存/幂等读取标 `reused=true`、`reusedFromRequestId`，不冒充新观测。
- 不写 memory 账本；不启动 daemon/监听端口；仅 Host 现有 RPC；五个工具之外无新增。
- 保留：删除媒体会级联删证据/覆盖/任务/请求（不删原文件）。TTL/模型下载/管理 UI 与 visual/OCR 仍留给后续工单。

## 测试与验收

```sh
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json        # build
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json --noEmit && node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
node --test packages/media/test/*.test.mjs                                  # 35 pass / 0 fail（不含真实模型）
node packages/media/eval/ticket-20-asr-read.mjs --report docs/implementation/media/ticket-20-asr-read-evidence.json
```

标准 clone 可用 `pnpm --filter dsh-copilot-media build|typecheck|test` 与根 `pnpm build|typecheck|test`。真实干净 profile 验收结果（35/35 检查，真实 whisper.cpp CUDA + Q5_0，本地 GPU）见 [`docs/implementation/media/ticket-20-asr-read.md`](../../docs/implementation/media/ticket-20-asr-read.md) 与 [evidence JSON](../../docs/implementation/media/ticket-20-asr-read-evidence.json)。
