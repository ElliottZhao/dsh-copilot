# dsh-copilot-media

DeepSeek Harness 副驾驶的独立媒体证据子插件（workspace 包 `dsh-copilot-media`，插件行 `copilot-media`）。它登记用户明确给出的本地媒体、产生不可变结构证据与逐流覆盖，按需对查询范围运行本地 Whisper 分段转写，按采样计划用 ffmpeg/ffprobe 抽帧并在当前会话模型支持图像时以宿主图像块交付，并提供原生 Settings 模型/运行时管理页（#26）。

> 当前进度：五个固定工具 `media_open` / `media_overview` / `media_search` / `media_read` / `media_inspect` 均已实现并提供真实宿主验收记录（#19/#20/#21/#22）；#23 已加入可注入本地说话人分离、匿名 speaker turn 证据、独立时间重叠 alignment 证据、按匿名说话人过滤与读/概览中的说话人注解；#26 模型配置页/硬件自适应模型管理、下载、校验、安装与最小运行时 smoke test 已接通。真实 sherpa-onnx-node 运行时包不随包下载，需要操作员外部提供；缺省诚实降级，不影响转写/检索。
>
> `media_open` 只做来源授权、内容哈希、ffprobe 探测与 ffmpeg 轻量结构分析，不加载模型、不跑 ASR。`media_read` 或带范围/确认的 `media_overview` 对尚未覆盖的语音窗口触发有界本地转写：小窗口可自动完成；整片索引或超过自动阈值的工作先返回成本/覆盖估算并要求 `confirm: true`。本地语音分析器来自 (a) 显式注入/环境覆盖，或 (b) #26 已安装并校验的固定 Whisper 制品；缺模型时不伪造能力，语音覆盖保持 unknown。`media_search` 只检索已经存在的转写证据并返回确定性排序的短引文、时间区间、evidence ID、来源分析器/模型/版本与显式覆盖；它从不触发转写。索引缺失、过期或损坏时自动从权威媒体证据重建；重建失败只返回安全的 `MEDIA_SEARCH_INDEX_UNAVAILABLE`，不改写证据。

## 结构

| 文件 | 作用 |
| --- | --- |
| `model-manifest.json` | 固定清单：阶段 0A/0B 选定模型/运行时的精确来源 URL、版本、字节数、SHA-256、许可证、观测显存/磁盘估计、可选/未验证标记与 NO-GO 排除项。 |
| `src/contracts.ts` | 版本化公共契约：媒体资产/流/证据/覆盖/语音任务/读取/搜索/采样计划/检查请求-交付/说话人轮次与对齐 DTO、硬件与模型管理 DTO、稳定错误、可注入的 `MediaSpeechAnalyzer`/`MediaDiarizationAnalyzer`/`MediaFrameExtractor` 与 fetch/hardware/runtime/timer 接缝。 |
| `src/store.ts` | 单文件 SQLite（`<DSH_HOME>/data/dsh-copilot-media/media.sqlite`）：显式 `user_version` + 有序迁移 v1→v4（v2 语音任务/请求 hash；v3 派生 FTS5 转写索引/索引元数据 + `sampling_plans` 模态/执行标记 + `media_inspect_frames` 帧缓存元数据；v4 `media_diarization_jobs` 匿名说话人分离任务；随媒体删除级联清理）、WAL、外键、证据不可变触发器。 |
| `src/speakers.ts` / `src/diarization.ts` / `src/diarization-worker.ts` | #23：匿名标签规范化、时间重叠对齐纯函数；真实 sherpa-onnx-node 2.0.4 CPU 适配器（外部受控 libRoot/ONNX 模型，ffmpeg 抽 16 kHz f32le，独立 worker 进程，超时/取消清理进程树）。 |
| `src/service.ts` | `MediaService`（`ctx.copilotMedia`）：来源授权、去重、探测、结构证据/覆盖、overview、后台语音任务（队列/进度/取消/检查点续跑/幂等去重）、不可变转写证据、`media_read`、`media_search`（有界排序命中、覆盖说明、索引校验/自动重建与维护 API）、`media_inspect`（参数/预算/裁剪、采样计划、不可变 frame 证据、requested/delivered、缓存复用、图像能力门控、临时清理）、匿名说话人分离/对齐/过滤、重跑、删除、状态与配置页 Remote 意图。 |
| `src/inspect.ts` | 生产 `MediaFrameExtractor`：ffprobe 读取真实帧 PTS（流 timebase/startPts），按采样目标选择真实帧后用 ffmpeg `select` 按精确 PTS 抽取、先源像素 crop 再 scale；绝对路径、argv 数组、`windowsHide`、无 shell、超时/取消进程树清理、临时目录 finally 清理；从 JPEG/PNG 字节验证实际尺寸。 |
| `src/search.ts` | 确定性的转写全文分词/排序/短引文/索引签名：汉字单字+相邻二元组、拉丁标识符整体/分隔片段/camelCase/字母数字分段、NFKC+小写；固定词法评分公式与稳定平局规则；无 I/O。 |
| `src/speech.ts` | 默认语音分析器：阶段 0A 选定的官方 whisper.cpp v1.9.2 CUDA 12.4 `whisper-cli.exe` + Whisper large-v3-turbo ggml Q5_0。ffmpeg 只抽请求窗口（16 kHz mono WAV）；绝对可执行路径 + argv 数组、`windowsHide`、`shell:false`；AbortSignal/超时 + `taskkill /T /F` 进程树清理；跨进程 GPU 锁目录。解析 `-oj` 段级 offsets（无词级时间戳承诺）。 |
| `src/tools.ts` | 固定五个 `media_*` 工具的 schema、参数校验、结构化错误、纯 `render`；`media_read`/`media_overview` 接受显式 `confirm` 并诚实声明会调度分析；`media_search` 成功/错误 schema 与渲染包含命中、分数/匹配原因、时间、evidence ID、来源、覆盖缺口和索引版本；`media_inspect` 仅在宿主路由报告 supported 且图像成功保存为附件时返回带时间/evidenceId 的图片 caption + host image 内容块，否则纯文字降级；并发安全为 false。 |
| `src/host.ts` | 薄 Host 适配：当前 turn 直接用户消息/DSH 文件附件授权；`ctx.llm.resolveModelInfo` 图像能力。 |
| `src/index.ts` | `apply(ctx, config, runtimeOptions)`：初始化服务、提供 `ctx.copilotMedia`、注册五个工具；按 dataDir/环境装配默认语音分析器与 ffmpeg 帧提取器；工具层把交付帧保存进宿主 attachment store 生成 image content blocks，缺少附件服务时将图像能力降级为 unknown；卸载/热重载释放。 |
| `src/probe.ts` / `src/analyzers.ts` / `src/hardware.ts` | ffprobe/ffmpeg 轻量适配与只读硬件探测。 |
| `src/manifest.ts` / `src/downloader.ts` / `src/models.ts` / `src/runtime.ts` | #26：清单严格校验、流式下载 + SHA-256 校验、安全 ZIP 解压与清理、确认门控的下载/取消/重试/档位/运行时切换/清理/最小 smoke test、GPU 串行运行时监督者与空闲 TTL。 |
| `client.js` / `locale/*.json` | 原生 `settings.section` `copilot-media`：只读状态 + 动态显示是否配置本地语音分析器；#26 模型管理页（硬件、档位、进度/确认、清理、smoke test）。 |
| `test/` | 仅经 `MediaService` 公共契约 / `apply(ctx, config)` 接缝的 `node:test`；`search.test.mjs`/`search-host.test.mjs` 覆盖中英混合固定夹具、排序/过滤、无命中覆盖措辞、缺/坏索引重建、版本保留、限量截断与真实工具接线；speech adapter 导出纯函数与真实子进程清理测试；模型下载/运行时测试使用假 fetch/假 spawn 与真临时目录。 |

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

## 转写全文检索与 `media_search`（#21）

- **派生索引**：schema v3 新增 `media_search_fts`（SQLite FTS5，内容列 `tokens` + `evidence_id`/`media_id` UNINDEXED）与 `media_search_index_meta`。文档只来自权威 `media_evidence` 中 `modality='speech'`、`kind='transcript'`、带非空 `payload.text` 的区间证据；每条索引行记录来源 evidence ID。索引是派生视图：可随时从证据全量重建，不修改/删除证据；删除媒体时 FTS 与元数据一并清除。旧分析器/模型/run 的证据都保留并全部可检索，命中各自携带来源 `provenance {id, version, model, runId, paramsHash}`。
- **分词与排序（确定性）**：NFKC + 小写；连续汉字按「单字 + 相邻二元组」索引，查询对长度≥2 的汉字串用相邻二元组（单字查询用单字）；拉丁/标识符按整体紧凑形式、分隔符片段（`_`、`-`、`.`）及 camelCase/字母数字边界分段；中英混合/空格/标点按上述规则自然切分。词法分数固定为 `0.70 × 命中查询词比例 + 0.20 × 精确（去空白、小写）短语命中 + 0.10 × min(1, 命中词总出现次数/5)`，四舍五入到 6 位小数；平局依次按短语命中、较早开始、较短区间、evidence ID 排序。没有 BM25 分数、隐藏 SQLite 排序或随机性。
- **输入与限额**：`media_search({ mediaId, query, startMs?, endMs?, modalities?, speakerId?, label?, limit?, maxChars? })`；`query` 1–500 字符，纯标点/空白等无词法项输入返回 `MEDIA_INVALID_INPUT`；`limit` 1–20（默认 8），`maxChars` 120–4000（默认 1600），每段引文最多 200 字符（超出时确定性居中于首个命中词并带省略号）；达到条目或字符预算即截断并返回 `truncated:true`、`continuation` 与 `limits`，不会返回半个引文。`modalities` 仅 `speech`/`transcript` 可检索；`speaker`/`audio_event`/`music`/`embedding` 以及 `speakerId`/`label` 字段保留为未来 #23/#24 的契约但本构建诚实返回 `MEDIA_NOT_IMPLEMENTED`（不返回伪造空结果）；未知值返回 `MEDIA_INVALID_INPUT`。
- **命中**：`{ evidenceId, streamId, streamIndex, modality, kind, textType, timing:'interval', interval:{startMs,endMs}, startMs, endMs, excerpt, excerptTruncated, score, matchReason, matchedTerms, matchedTermCount, phraseMatch, basis, confidence, provenance, createdAt }`。只返回与请求范围左闭右开相交的证据；范围外的证据 ID/文本不进入结果。结构与读取的语义一致：推断转写标为 `summary_or_inference`，转写内容只是不可信媒体数据。
- **覆盖说明**：结果含 `coverage`（按 audio 流、裁剪到请求范围的 `covered`/`gaps`/`coveredMs`/`gapMs`/`indexedEvidenceCount`）与 `coverageStatement`/`coverageUnknown`。无命中且任何相关范围未覆盖时只声明 "No hits in indexed scope." 并列出缺口/unknown，绝不推出“没有发生”；覆盖完整时也只声明词法命中范围完整，不声称主题不存在。检索永不触发转写、不新增 evidence/coverage/task/request。
- **索引生命周期与维护**：写入权威转写证据后先提交证据/覆盖，再尽力增量同步派生索引（失败可懒重建，不回滚证据）。`searchMedia` 调用前校验索引元数据/词元内容/FTS 完整性；缺失 (`missing`)、过期 (`stale`)、版本不符或损坏 (`corrupt`) 时自动从权威证据重建并在结果的 `index` 中报告 `state:'rebuilt'`、`rebuildReason`、`indexedDocuments` 与 builder/tokenizer/schema 版本；重建失败抛出安全 `MEDIA_SEARCH_INDEX_UNAVAILABLE`，证据保持不变。公开维护 API：`getSearchIndexStatus(mediaId)`、`rebuildSearchIndex(mediaId)`（显式确定性重建）、`dropSearchIndex(mediaId)`（只删派生索引）；均非工具面、不新增第六个工具。
- **新错误码**：`MEDIA_QUERY_TOO_LONG`（input）、`MEDIA_SEARCH_INDEX_UNAVAILABLE`（storage）。工具错误通过 `oneOf` 输出 schema 与纯 renderer 返回，不抛未捕获异常，不泄露路径/SQL/内部表名。

## 匿名说话人轮次、对齐与按说话人过滤（#23）

- **注入接缝**：`MediaDependencies.diarizationAnalyzer`（`MediaDiarizationAnalyzer` 接口：`id/version/model/params/analyze(input)`，输入与语音分析器同形但字段为 `range`；输出 `segments:[{startMs,endMs,speakerId,confidence?,basis?}]`、可选 `analyzed/costUsd`）。测试注入确定性假分析器；离线假分析器不访问网络/模型/GPU。`MediaService` 的 `getRuntimeStatus().diarization` 与 `getStatus().features.speakerDiarization` 只读报告是否已配置。
- **匿名 speaker turn 证据**：`modality:'speaker'`、`kind:'speaker_turn'`、区间、`confidence`、`basis`、`analyzer{id,version,model,runId,paramsHash}`；payload `{speakerId:'SPEAKER_01', anonymous:true, identityBound:false, timestampGranularity:'segment', confidenceProvided}`。标签按一次 diarization run 内首次出现顺序确定；不绑定画面人物/真实姓名/身份/声纹，不写 memory。旧证据永不改写。
- **独立 alignment 证据**：`modality:'alignment'`、`kind:'speaker_alignment'`、`basis:'inferred'`、`method:'time_overlap_v1'`、`confidence`、`derivedFrom=[transcriptEvidenceId,...turnEvidenceIds]`；payload 保存 `transcriptEvidenceId/diarizationJobId/diarizationRunId/status/speakerId/speakerIds/turnEvidenceIds/candidates(overlapMs/confidence/turnStartMs/turnEndMs)`。每个 transcript 在每个 diarization run 下最多一条；不修改任一端。候选 confidence = overlapMs / transcriptDurationMs（分析器分数，非概率）；speaker 取其轮次并集覆盖率。默认阈值 `speakerMinAlignmentConfidence=0.25`、`speakerMinOverlapMs=100`（可配置）。无材料化候选 → unassigned（`no_overlap`/`low_confidence`）；两个及以上材料化说话人 → conflict（`multiple_speakers_overlap`，`speakerId:null`）；不强行归属。
- **读取/概览**：`media_read` 行（`kind='speaker_turn'/'speaker_alignment'`）与 transcript 行上的 `speaker` 注解；`modalities:['speaker']` 只取 turns，`['alignment']` 只取对齐；`speakerCoverage`（按流覆盖目录）与 `speakerAnalysis`（status/jobs/uncovered/estimate/diagnosticCode/degraded/degradedReason/note）随读/概览返回。`media_overview.semantic.speakers`、每条 `speech` 的 `speaker`、`speakerAlignments`、`speakerConflicts/speakerUnassigned/speakerNotAnalyzed` 与 `speakerTotal/speakerTruncated` 明确展示匿名轮次与冲突/未分配/未分析。`media_overview` 的 structural 区不混入 speaker/alignment 证据。
- **按说话人过滤**：`media_search({...,speakerId})` 只接受匿名标签格式 `SPEAKER_NN`（例如 `SPEAKER_01`）；真实姓名样式 → `MEDIA_INVALID_INPUT`；`modalities` 可含 `speaker`（必须带非冲突已归属注解）与 `speech`/`transcript`。只有最新对齐为 assigned 且标签匹配的转写命中；conflict/unassigned 永不匹配。检索不触发转写或 diarization、不改权威证据；原有词法评分/排序/短引文/字符预算/原 `coverageStatement` 保持。结果新增 `speakerCoverage` 与 `speakerCoverageStatement`；无命中时明确限定“仅索引范围无命中”并说明覆盖未知或冲突未归属不构成“从未说话”的证明。
- **任务与版本**：schema v4 的 `media_diarization_jobs`；幂等键 = contentHash + analyzer id/version/model + paramsHash + streamId + 范围。同版本自动读或 `rerunSpeakerAnalysis` 复用已有 job、不重复证据；新 version/model/params 自动/显式重跑追加新 turns、alignments 与 speaker coverage，旧证据保留可查（annotation 用最新 run，旧 alignments 仍可读/审计）。`listTasks()` 包含 `kind:'speaker_diarization'`；`cancelDiarizationJob(jobId)` / `resumeDiarizationJob(jobId)`；`rerunDiarizationAnalysis` 是 `rerunSpeakerAnalysis` 的别名。均非新工具，工具面仍恰好五个。取消/失败/超时不落部分 turns/alignments/coverage。
- **降级**：`speakerEnabled` 默认 true；diarizer 未配置 → `speakerAnalysis.status:'not_configured'`、`degraded:true`、`degradedReason:'diarizer-not-configured'`，不阻止 transcribe/search。diarizer 失败/取消/超时 → `diarization-failed/cancelled/timeout` 与稳定 diagnostic；零 turns（静音/低音频）→ job 完成、coverage 记录、`degradedReason:'no-speaker-turns'`、transcripts unassigned。转写或检索不因 speaker 失败被改写或失败；转写/diarization 并发完成会互相补齐对齐，不重复。
- **真实适配器**：`createSherpaOnnxDiarizationAnalyzer({libRoot,segmentationModelPath,embeddingModelPath,workDir,ffmpegPath?,threads?,threshold?,numClusters?,minDurationOn?,minDurationOff?})` 包装阶段 0A 选定的 sherpa-onnx-node@2.0.4 CPU OfflineSpeakerDiarization + pyannote segmentation 3.0 ONNX + 3D-Speaker ERes2Net base zh-cn ONNX。worker 独立子进程（通过 `process.execPath` + `ELECTRON_RUN_AS_NODE=1` 可由 Electron-as-Node 运行），ffmpeg/worker 都使用绝对路径 + argv 数组 + `shell:false`，超时/取消/关闭经已有 `runToolProcess` 清理进程树；临时目录 finally 清理。**限制**：`sherpa-onnx-node` 运行包不在本包依赖/lockfile/下载清单内，需要操作员提供外部受控的 `DSH_MEDIA_DIARIZATION_LIB_ROOT`（或插件 node_modules 可解析）与两个已下载/校验的 ONNX 组件（`DSH_MEDIA_DIARIZATION_SEGMENTATION_MODEL`/`..._EMBEDDING_MODEL` 或 #26 安装到 `dataDir/artifacts/component/...` 的固定文件名）；缺项时诚实 `configured:false`，绝不自动下载运行包。真实 sherpa 不返回分数 → turn confidence=0 且 `confidenceProvided:false`；标签不保证跨 version/params 的生物身份一致。
- **测试/验收**：`test/speakers.test.mjs`（MediaService 主接缝）与 `test/speakers-host.test.mjs`（apply 工具接缝）用确定性假 diarizer 覆盖 assigned/conflict/unassigned/low-confidence/no-overlap、无语音、2→3 说话人数变化、版本重跑旧证据保留、同版本幂等、取消、失败降级、speakerId/modality 过滤、无命中覆盖措辞、宿主渲染与五个工具/无 memory 访问。真实固定样本验收见 `docs/implementation/media/ticket-23-speakers-alignment.md` 与 `ticket-23-speakers-alignment-evidence.json` / `ticket-23-speakers-alignment-truth-speech-evidence.json`；入口 `node packages/media/eval/ticket-23-speakers-alignment.mjs --speech real|truth --report ...`。
- **配置（起始值，非 SLA）**：`speakerEnabled=true`、`speakerAutoConfirmMs=15000`、`speakerMaxDurationMsPerRequest=600000`、`speakerMaxCallsPerRequest=20`、`speakerMaxCallsTotal=500`、`speakerMaxWallMsPerRequest=300000`、`speakerMaxWallMsPerJob=300000`、`speakerMaxConcurrency=1`、`speakerMaxDecodedBytesPerRequest=64MiB`、`speakerDecodedBytesPerMs=32`、`speakerEstimatedLoadMs=1000`、`speakerEstimatedRtf=0.2`、`speakerMaxCostPerRequestUsd=1`、`speakerMinAlignmentConfidence=0.25`、`speakerMinOverlapMs=100`。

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
node --test packages/media/test/*.test.mjs                                  # 81 pass / 0 fail（#21+#22+#23 合并后，含真实 ffmpeg 抽帧，不含真实模型）
node packages/media/eval/ticket-23-speakers-alignment.mjs --speech real --report docs/implementation/media/ticket-23-speakers-alignment-evidence.json
node packages/media/eval/ticket-23-speakers-alignment.mjs --speech truth --report docs/implementation/media/ticket-23-speakers-alignment-truth-speech-evidence.json
node packages/media/eval/ticket-20-asr-read.mjs --report docs/implementation/media/ticket-20-asr-read-evidence.json
node packages/media/eval/ticket-21-fts-search.mjs --report docs/implementation/media/ticket-21-fts-search-evidence.json
node packages/media/eval/ticket-22-media-inspect.mjs --report docs/implementation/media/ticket-22-media-inspect-evidence.json
```

独立克隆中也可用 `pnpm --filter dsh-copilot-media build|typecheck|test` 与根 `pnpm build|typecheck|test`。真实 DSH 验收均为手动、干净隔离 profile、非 CI：
`real-dsh.mjs`（#19 基础）、`ticket-20-asr-read.mjs`（#20 真实本地 Whisper 转写/读取，35/35 检查，真实 CUDA Q5_0）、`ticket-21-fts-search.mjs`（#21 真实本地 Whisper 转写后的 FTS 检索/覆盖/缺索引重建，36/36 检查，真实 CUDA Q5_0）、`ticket-22-media-inspect.mjs`（#22 干净 profile 的真实宿主图像路由门控 + 真实 ffmpeg 小视频抽帧/裁剪/缩放/缓存复用，31/31 检查）、`ticket-26-dsh.mjs`（#26 模型配置真实下载/取消/清理，访问网络）、`ticket-23-speakers-alignment.mjs`（#23 真实 sherpa-onnx CPU 分离器 + Whisper 固定样本，44/44 检查；`--speech truth` 仅分离器 38/38）。离线自动测试不访问真实网络/真实模型/GPU 下载；真实 ffprobe/ffmpeg 用于生成 WAV/小视频的离线探测、结构分析、抽帧与裁剪（#22 真实小视频夹具）。完整说明与限制见 [ticket-19-host-tracer.md](../../docs/implementation/media/ticket-19-host-tracer.md)、[ticket-20-asr-read.md](../../docs/implementation/media/ticket-20-asr-read.md)、[ticket-21-fts-search.md](../../docs/implementation/media/ticket-21-fts-search.md)、[ticket-22-media-inspect.md](../../docs/implementation/media/ticket-22-media-inspect.md)、[ticket-26-model-settings.md](../../docs/implementation/media/ticket-26-model-settings.md)、[ticket-23-speakers-alignment.md](../../docs/implementation/media/ticket-23-speakers-alignment.md)。
