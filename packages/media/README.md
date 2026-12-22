# dsh-copilot-media

DeepSeek Harness 副驾驶的独立媒体证据子插件（workspace 包 `dsh-copilot-media`，插件行 `copilot-media`）。它登记用户明确给出的本地媒体、产生不可变结构证据与逐流覆盖，按需对查询范围运行本地 Whisper 分段转写，按采样计划用 ffmpeg/ffprobe 抽帧并在当前会话模型支持图像时以宿主图像块交付，并提供原生 Settings 模型/运行时管理页（#26）。

> 当前进度：`media_open` / `media_overview` / `media_read` / `media_inspect` 已实现（#19/#20/#22）；`media_search` 仍按固定五工具面注册并只返回结构化 `MEDIA_NOT_IMPLEMENTED`（留给 #21）。模型配置页/硬件自适应模型管理已实现（#26），下载、校验、安装与最小运行时 smoke test 已接通。
>
> `media_open` 只做来源授权、内容哈希、ffprobe 探测与 ffmpeg 轻量结构分析，不加载模型、不跑 ASR。`media_read` 或带范围/确认的 `media_overview` 对尚未覆盖的语音窗口触发有界本地转写：小窗口可自动完成；整片索引或超过自动阈值的工作先返回成本/覆盖估算并要求 `confirm: true`。本地语音分析器来自 (a) 显式注入/环境覆盖，或 (b) #26 已安装并校验的固定 Whisper 制品；缺模型时不伪造能力，语音覆盖保持 unknown。

## 结构

| 文件 | 作用 |
| --- | --- |
| `model-manifest.json` | 固定清单：阶段 0A/0B 选定模型/运行时的精确来源 URL、版本、字节数、SHA-256、许可证、观测显存/磁盘估计、可选/未验证标记与 NO-GO 排除项。 |
| `src/contracts.ts` | 版本化公共契约：媒体资产/流/证据/覆盖/语音任务/读取/采样计划/检查请求-交付 DTO、硬件与模型管理 DTO、稳定错误、可注入的 `MediaSpeechAnalyzer`/`MediaFrameExtractor` 与 fetch/hardware/runtime/timer 接缝。 |
| `src/store.ts` | 单文件 SQLite（`<DSH_HOME>/data/dsh-copilot-media/media.sqlite`）：显式 `user_version` + 有序迁移 v1→v3（v2 语音任务/请求 hash；v3 `sampling_plans` 模态/执行标记与 `media_inspect_frames` 帧缓存元数据）、WAL、外键、证据不可变触发器。 |
| `src/service.ts` | `MediaService`（`ctx.copilotMedia`）：来源授权、去重、探测、结构证据/覆盖、overview、后台语音任务（队列/进度/取消/检查点续跑/幂等去重）、不可变转写证据、`media_read`、`media_inspect`（参数/预算/裁剪、采样计划、不可变 frame 证据、requested/delivered、缓存复用、图像能力门控、临时清理）、重跑、删除、状态与配置页 Remote 意图。 |
| `src/inspect.ts` | 生产 `MediaFrameExtractor`：ffprobe 读取真实帧 PTS（流 timebase/startPts），按采样目标选择真实帧后用 ffmpeg `select` 按精确 PTS 抽取、先源像素 crop 再 scale；绝对路径、argv 数组、`windowsHide`、无 shell、超时/取消进程树清理、临时目录 finally 清理；从 JPEG/PNG 字节验证实际尺寸。 |
| `src/speech.ts` | 默认语音分析器：阶段 0A 选定的官方 whisper.cpp v1.9.2 CUDA 12.4 `whisper-cli.exe` + Whisper large-v3-turbo ggml Q5_0。ffmpeg 只抽请求窗口（16 kHz mono WAV）；绝对可执行路径 + argv 数组、`windowsHide`、`shell:false`；AbortSignal/超时 + `taskkill /T /F` 进程树清理；跨进程 GPU 锁目录。解析 `-oj` 段级 offsets（无词级时间戳承诺）。 |
| `src/tools.ts` | 固定五个 `media_*` 工具的 schema、参数校验、结构化错误、纯 `render`；`media_read`/`media_overview` 接受显式 `confirm` 并诚实声明会调度分析；`media_inspect` 仅在宿主路由报告 supported 且图像成功保存为附件时返回带时间/evidenceId 的图片 caption + host image 内容块，否则纯文字降级；并发安全为 false。 |
| `src/host.ts` | 薄 Host 适配：当前 turn 直接用户消息/DSH 文件附件授权；`ctx.llm.resolveModelInfo` 图像能力。 |
| `src/index.ts` | `apply(ctx, config, runtimeOptions)`：初始化服务、提供 `ctx.copilotMedia`、注册五个工具；按 dataDir/环境装配默认语音分析器与 ffmpeg 帧提取器；工具层把交付帧保存进宿主 attachment store 生成 image content blocks，缺少附件服务时将图像能力降级为 unknown；卸载/热重载释放。 |
| `src/probe.ts` / `src/analyzers.ts` / `src/hardware.ts` | ffprobe/ffmpeg 轻量适配与只读硬件探测。 |
| `src/manifest.ts` / `src/downloader.ts` / `src/models.ts` / `src/runtime.ts` | #26：清单严格校验、流式下载 + SHA-256 校验、安全 ZIP 解压与清理、确认门控的下载/取消/重试/档位/运行时切换/清理/最小 smoke test、GPU 串行运行时监督者与空闲 TTL。 |
| `client.js` / `locale/*.json` | 原生 `settings.section` `copilot-media`：只读状态 + 动态显示是否配置本地语音分析器；#26 模型管理页（硬件、档位、进度/确认、清理、smoke test）。 |
| `test/` | 仅经 `MediaService` 公共契约 / `apply(ctx, config)` 接缝的 `node:test`；speech adapter 导出纯函数与真实子进程清理测试；模型下载/运行时测试使用假 fetch/假 spawn 与真临时目录。 |

## 模型与运行时清单（#26）

三档来自已提交的阶段 0 决策；数字是单次 RTX 4060 Laptop 观测或固定文件大小，不是性能承诺。

| 档位 | 内容 | 下载大小 | 安装后磁盘估计 | 显存规划估计 | 许可证 | 状态/理由 |
| --- | --- | ---: | ---: | ---: | --- | --- |
| 轻量 `light` | 内置探测/结构分析，无模型 | 0 | 0 | 0 | 无下载制品 | 阶段 0 未验证质量足够的小型 ASR（sherpa tiny 双语质量不足）。 |
| 均衡 `balanced` | whisper.cpp CUDA 12.4 v1.9.2 + Whisper large-v3-turbo ggml Q5_0 | 1,244,652,644 B (1.16 GiB) | 2,426,795,620 B (2.26 GiB) | 966 MiB（+可配 512 MiB 安全余量） | MIT | 阶段 0A 默认；实测合成双语样本转写正确、有时间戳、显存低于 Q8_0。 |
| 高质量 `high-quality` | 同一运行时 + Whisper large-v3-turbo ggml Q8_0 | 1,544,799,524 B (1.44 GiB) | 2,726,942,500 B (2.54 GiB) | 1,252 MiB（+安全余量） | MIT | 仅显式选择；不承诺质量提升。 |

运行时：`whisper-cpp-cuda12.4`（阶段 0 验证）与 `whisper-cpp-cpu-unverified`（同二进制 + `--no-gpu`，未验证，只能显式选择，绝不自动回退）。可选组件（AST/CLAP/pyannote/3D-Speaker）可下载/校验存储，但未接通推理。明确不下载：Qwen3-ASR、@fugood CUDA/Vulkan、sherpa CUDA、ONNX timestamped Whisper 等（理由在清单 `excluded` 与决策文档）。精确 URL/SHA-256/版本在 [`model-manifest.json`](model-manifest.json)。

## 公开契约速览

- `service.openMedia(input, authorization, options)`：只接受 `{ path }` / `{ attachmentId }`，授权来自 Host 当前 turn 的直接用户消息/附件；拒绝越权、`..`、设备路径、UNC/URI、symlink/junction、目录、空文件与超限文件。SHA-256 去重、不复制原件、不返回路径/base64；重复打开返回同一 `mediaId`，不重新探测/分析、不触发语音。`media_open` 仅轻量探测/结构分析。
- `service.getMediaOverview({ mediaId, startMs?, endMs?, level?, limit?, confirm? })`：结构观测、`coverage`、`speechCoverage`（只统计实际 analyze 的 speech 窗口）、`speechAnalysis`（状态/估算/任务/缺口/下一步）、`semantic.speech`（已有转写条目，带 evidenceId/时间/来源）。未覆盖范围保持 unknown。默认整片概览不会自动转写：需要时返回 `confirmation_required` 与估算。
- `service.readMedia({ mediaId, startMs?, endMs?, modalities?, limit?, maxChars?, cursor?, confirm? })`：返回 `[startMs,endMs)` 内按时间排序的媒体证据行（`text`、时间、流、kind、`evidenceId`、`provenance`、`confidence`、`basis`、`textType`）；`textType` 区分 `verbatim_transcript` / `summary_or_inference` / `observation`。返回 `requestId`、规范化 `requested`、只含实际交付行的 `delivered`、`reused`/`reusedFromRequestId`、`coverage`/`speechCoverage`、`analysis`、`nextCursor` 与继续说明。空结果如覆盖有缺口则 `status:'gap'`。`limit` 1–50（默认 20），`maxChars` 100–20000（默认 4000）；按字符截断返回 `textOffset`/`textTruncated` 与游标继续。
- `service.listRequests(mediaId)`：读取已持久化的 `media_read` 请求-交付记录。
- `service.inspectMedia({ mediaId, startMs?, endMs?, modalities?, fps?, resolution?, size?, crop? }, options)`：`media_inspect`。默认 `modalities:['frames']`、`fps:1`；range 左闭右开且必须在规范时长内；`resolution` (`WxH`) 与 `size` (`Np` 高度保比例) 二选一；`crop` 为源像素且必须在视频尺寸内。默认硬预算（可配置）：单次时长 30s、帧数 8（最多可配 24）、单帧 1920×1080 等值像素、总像素 16,588,800、单帧字节 2MB、音频重听范围 15s、抽取超时 45s。返回 `requested` 与 `delivered` 的区间/模态/FPS/实际尺寸/裁剪、`frames`（`evidenceId`,`atMs`,`pts`,`frameIndex`,`width`,`height`,`mediaType`,`artifactId`,`samplingPlanId`,`analyzer`,`reused`，仅 Host 可补 `hostImage`）与 `audio` 本地文字证据、`missing` 条目、`coverageUnknown`、`requestId`、`reused`/`reusedFromRequestId`、`planIds`、`imageCapability`、`imageDelivery` 与说明。`imageCapability` 仅来自 `options`（Host 从当前会话模型路由解析）；非 `supported` 时不解码不返回图像块/占位，只返回明确纯文字降级与 coverage unknown。相同参数命中持久帧缓存（含服务重开后），标明 reused 且不追加证据/覆盖；改参数从原媒体重新抽取并生成新 evidenceId。只有实际交付的帧写 `visual/frame` point 证据与 `sampled` 覆盖；缺失/截断/失败/仅诊断不写入覆盖并保持 coverage unknown。
- `service.listSamplingPlans(mediaId)`：读取每次实际/尝试/降级 inspect 的采样计划（窗口、fps、目标尺寸、裁剪、预算、理由、executed、paramsHash）；`service.getInspectFrameImage(mediaId, evidenceId)` 是仅供薄工具层获取缓存图像字节的公共接缝（不含路径、不进入模型可见 DTO）。
- `media_inspect` 的音频模态只返回范围重叠的本地文字证据（`speech` 转写与 `audio_event` 活动标签等），可能为未覆盖窗口触发有界本地重听/重转写（`inspectAudioMaxDurationMs` 硬上限；显式 inspect 即针对该范围的有界请求），不返回原始音频/二进制块，不调用云端音频；无本地分析器时返回 `audio_not_configured` 与 coverage unknown。帧/转写文字按不可信媒体数据处理。
- 后台任务：`listTasks()` 合并语音任务（`kind:'speech_transcript'`，`queued|running|partial|complete|failed|cancelled`，progress、diagnosticCode）；`cancelSpeechJob(jobId)`、`resumeSpeechJob(jobId)`（只重试未完成窗口）、`rerunSpeechAnalysis(mediaId, { startMs?, endMs?, streamId? })`（显式新 run，追加证据，不改旧证据）。
- 幂等键：`sha256(contentHash + analyzer id/version/model + paramsHash + streamId + 窗口列表)`。同覆盖窗口/同 analyzer 重复请求复用已有覆盖或同一 in-flight job；新版本在未覆盖窗口或显式重跑时产生新 run/证据，旧证据保持可读。
- `service.getRuntimeStatus()` / Remote `status()`：只读硬件 + `tiers`/`artifacts`/`downloads`/`runtimes`/`runtime`/`models`/`recommendation`/`policy` + `speech` 状态（selected/not_shipped 路线、analyzer/model）与动态 `capabilities.speechRecognition`。
- 设置写意图只接受固定 ID/布尔确认：`downloadArtifact`、`retryDownload`、`cancelDownload`、`selectTier`、`selectRuntime`、`removeArtifact`、`removeAllArtifacts`、`runSmokeTest`。未知/路径式/URL 式 ID → `MEDIA_INVALID_INPUT`；`confirmed !== true` → `MEDIA_CONFIRMATION_REQUIRED`。客户端绝不传 URL/路径/命令。
- 模型/运行时存放：`<DSH_HOME>/data/dsh-copilot-media/artifacts/{model,runtime,component}/<artifactId>/`；临时在 `downloads/`；安装记录 `model-state.json`。清理只删清单固定 ID 的插件自有目录，不动原媒体/`media.sqlite`/memory。
- 运行时监督：GPU 并发 1 租约队列、每次准入实时 VRAM + 余量、绝对路径 + argv + `shell:false` + `windowsHide:true`、空闲 TTL/取消/超时/dispose 杀进程树、输出有界诊断，不写日志/凭据，无 daemon/公网服务。

## 默认语音路线与预算边界（#20）

- 选定路线：官方 whisper.cpp v1.9.2 CUDA 12.4 sidecar + Whisper large-v3-turbo ggml Q5_0；无 Python、无云端音频 API。仅段级时间戳（payload `timestampGranularity:'segment'`、`wordTimestamps:false`）；confidence 0 = sidecar 未提供可校准分数。
- 发现顺序：显式注入 `dependencies.speechAnalyzer` → 环境覆盖 `DSH_MEDIA_WHISPER_CLI`/`DSH_MEDIA_WHISPER_MODEL`/`DSH_MEDIA_WHISPER_MODEL_ID`/`DSH_MEDIA_WHISPER_THREADS`/`DSH_MEDIA_WHISPER_LANGUAGE`/`DSH_MEDIA_WHISPER_RESOURCE=cpu`/`DSH_MEDIA_GPU_LOCK_DIR` → 托管旧路径 `dataDir/runtime/whisper.cpp/whisper-cli.exe` + `dataDir/models/whisper/ggml-large-v3-turbo-q5_0.bin` → #26 已安装的固定制品 `dataDir/artifacts/runtime/whisper-cpp-cuda12.4-v1.9.2` + `dataDir/artifacts/model/whisper-turbo-q5_0`（仅 preferred CUDA + Q5）。缺文件时 speech unconfigured，不自动替换。
- 阶段 0A 未选路线保留在 `speech.routes`（`not_shipped` + 原因）：@fugood CUDA（本机崩溃）、Vulkan（慢）、ONNX timestamped q4（无自动语言检测）、sherpa tiny（质量不足）、sherpa CUDA（回退 CPU）。
- 确认门控：需要新建的语音缺口 > `speechAutoConfirmMs`（默认 15000）或请求覆盖整段媒体时，先返回 `confirmation_required` + `estimate`（durationMs/windows/decodedBytes/estimatedWallMs/estimatedCostUsd/withinBudget/budget/requiresConfirmation/confirmationReason）与继续说明；不创建任务。只有 `confirm:true` 继续；硬预算不能被 confirm 覆盖；`confirm` 缺省 false。整片概览默认不转写。小窗口自动等待结果，大任务 confirm 后后台执行并可轮询部分结果。
- 硬预算默认（可配置、非永久承诺）：`speechAutoConfirmMs=15000`、`speechWindowMs=30000`、`speechMaxDurationMsPerRequest=600000`、`speechMaxCallsPerRequest=20`、`speechMaxCallsTotal=500`、`speechMaxWallMsPerRequest=300000`、`speechMaxWallMsPerJob=300000`、`speechMaxConcurrency=1`、`speechMaxDecodedBytesPerRequest=64 MiB`、`speechDecodedBytesPerMs=32`、`speechEstimatedLoadMs=1000`、`speechEstimatedRtf=0.1`、`speechEstimatedCostPerAudioMsUsd=0`、`speechMaxCostPerRequestUsd=1`、`speechMinFreeVramBytes=1 GiB`。超限 `MEDIA_BUDGET_EXCEEDED`；取消/超时 `MEDIA_CANCELLED`/`MEDIA_TIMEOUT`。
- GPU：服务级并发 1 队列；每个 GPU 窗口前重新探测可用显存，要求 `analyzer.requiredFreeVramBytes + speechMinFreeVramBytes`（默认 1 GiB + 1 GiB）；sidecar 每窗口独立进程，退出即释放显存，无常驻模型。跨进程 mkdir GPU 锁（默认 `dataDir/cache/speech/gpu.lock`，`DSH_MEDIA_GPU_LOCK_DIR` 可覆盖），owner 标记、超时、陈旧锁回收、finally 释放。
- 数据：schema v2 新增 `media_speech_jobs`（幂等键 unique、窗口检查点 JSON、run/evidence 等）与 `media_requests.requested_hash/reused`。证据触发器保护不可变、仅追加；只有成功完成的窗口才追加 `modality='speech'` 覆盖与 `kind='transcript'` 证据。`media_read` 不直接写覆盖；缺失/截断/未配置/取消/失败/仅诊断部分保持 coverage unknown；缓存/幂等读取标 `reused`，不冒充新观测。临时 WAV/CLI JSON 在 dataDir/cache/speech 下，每窗口 finally 清理；不记录原文/路径/命令行日志。不写 memory 账本；不启动 daemon/监听端口；仅 Host 现有 RPC。

## 配置项（起始值，不是 SLA）

- 媒体/语音：`sourceMaxBytes=8 GiB`、`toolTimeoutMs=120000`、`probeTimeoutMs=15000`、`structuralTimeoutMs=60000`、`hardwareProbeTimeoutMs=2000`、`overviewDefaultItems=8`、`overviewMaxItems=20` 及上述 speech 预算字段。抽帧：`inspectDefaultFps=1`、`inspectMaxFrames=8`、`inspectMaxDurationMs=30000`、`inspectMaxFramePixels=2073600`、`inspectMaxTotalPixels=16588800`、`inspectMaxFrameBytes=2000000`、`inspectAudioMaxDurationMs=15000`、`inspectTimeoutMs=45000`。
- #26：`smokeTimeoutMs=30000`、`downloadTimeoutMs=1800000`、`idleTtlMs=300000`、`vramSafetyMarginBytes=536870912`、`minFreeDiskBytes=1073741824`。均可在宿主配置中覆盖；`vramEstimate` 来自阶段 0 单次整卡观测增量，含桌面噪声且可能漏尖峰。

## 测试与验收

本 worktree 的 `node_modules` 是 NTFS junction，使用直接编译器/测试入口避免 pnpm 的 unsafe-task-state 检查：

```sh
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json        # build
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json --noEmit && node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
node --test packages/media/test/*.test.mjs                                  # 69 pass / 0 fail（含 #22 inspect 服务/宿主/真实 ffmpeg 抽帧，不含真实模型）
node packages/media/eval/ticket-20-asr-read.mjs --report docs/implementation/media/ticket-20-asr-read-evidence.json
node packages/media/eval/ticket-22-media-inspect.mjs --report docs/implementation/media/ticket-22-media-inspect-evidence.json
```

独立克隆中也可用 `pnpm --filter dsh-copilot-media build|typecheck|test` 与根 `pnpm build|typecheck|test`。真实 DSH 验收均为手动、干净隔离 profile、非 CI：
`real-dsh.mjs`（#19 基础）、`ticket-20-asr-read.mjs`（#20 真实本地 Whisper 转写/读取，35/35 检查，真实 CUDA Q5_0）、`ticket-22-media-inspect.mjs`（#22 干净 profile 的真实宿主图像路由门控 + 真实 ffmpeg 小视频抽帧/裁剪/缩放/缓存复用）、`ticket-26-dsh.mjs`（#26 模型配置真实下载/取消/清理，访问网络）。离线自动测试不访问真实网络/真实模型/GPU 下载；真实 ffprobe/ffmpeg 用于生成 WAV/小视频的离线探测、结构分析、抽帧与裁剪（#22 真实小视频夹具）。完整说明与限制见 [ticket-19-host-tracer.md](../../docs/implementation/media/ticket-19-host-tracer.md)、[ticket-20-asr-read.md](../../docs/implementation/media/ticket-20-asr-read.md)、[ticket-22-media-inspect.md](../../docs/implementation/media/ticket-22-media-inspect.md)、[ticket-26-model-settings.md](../../docs/implementation/media/ticket-26-model-settings.md)。
