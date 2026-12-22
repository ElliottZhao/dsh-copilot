# dsh-copilot-media

DeepSeek Harness 副驾驶的独立媒体证据子插件（workspace 包 `dsh-copilot-media`，插件行 `copilot-media`）。它登记用户明确给出的本地媒体、产生不可变结构证据与逐流覆盖，按需对查询范围运行本地 Whisper 分段转写和窗口级声音/音乐标签分析，并提供原生 Settings 模型/运行时管理页（#26）。

> 当前进度：`media_open` / `media_overview` / `media_read` 已实现（#19/#20），`media_search` 已实现（#21：由媒体证据派生、可重建的 SQLite FTS5 转写全文索引与带覆盖说明的有界命中）；本地声音/音乐标签分析与标签检索、采样计划覆盖、音乐作品/录音版本/媒体资产契约已实现（#24）；`media_inspect` 仍按固定五工具面注册并只返回结构化 `MEDIA_NOT_IMPLEMENTED`（留给 #22）。模型配置页/硬件自适应模型管理已实现（#26），下载、校验、安装与最小运行时 smoke test 已接通。
>
> `media_open` 只做来源授权、内容哈希、ffprobe 探测与 ffmpeg 轻量结构分析，不加载模型、不跑 ASR/标签器。`media_read` 或带范围/确认的 `media_overview` 对尚未覆盖的语音窗口触发有界本地转写：小窗口可自动完成；整片索引或超过自动阈值的工作先返回成本/覆盖估算并要求 `confirm: true`。本地语音分析器来自 (a) 显式注入/环境覆盖，或 (b) #26 已安装并校验的固定 Whisper 制品；缺模型时不伪造能力，语音覆盖保持 unknown。声音/音乐标签只在 `media_read` 显式请求 `audio_event`/`music` 时对未覆盖窗口采样（`media_overview` 的确认分析也调度标签）；标签是窗口级、未校准的分析器推断，缺标签器/失败只降级标签覆盖，不影响转写与词法检索。`media_search` 检索已存在的转写与标签证据，支持模态与精确标签过滤，返回确定性排序的有界命中与覆盖说明；它从不触发转写或标签分析。索引缺失、过期或损坏时自动从权威媒体证据重建；重建失败只返回安全的 `MEDIA_SEARCH_INDEX_UNAVAILABLE`，不改写证据。

## 结构

| 文件 | 作用 |
| --- | --- |
| `model-manifest.json` | 固定清单：阶段 0A/0B 选定模型/运行时的精确来源 URL、版本、字节数、SHA-256、许可证、观测显存/磁盘估计、可选/未验证标记与 NO-GO 排除项。 |
| `src/contracts.ts` | 版本化公共契约：媒体资产/流/证据/覆盖/语音任务/读取 DTO、标签分析器/采样计划/标签覆盖 DTO、音乐作品/录音版本/媒体资产稳定标识与导出 DTO、硬件与模型管理 DTO、稳定错误、可注入的 `MediaSpeechAnalyzer` / `MediaTagAnalyzer` 与 fetch/hardware/runtime/timer 接缝。 |
| `src/store.ts` | 单文件 SQLite（`<DSH_HOME>/data/dsh-copilot-media/media.sqlite`）：显式 `user_version` + 有序迁移 v1→v4（v2 语音任务/请求复用；v3 派生 FTS5 索引与索引元数据；v4 音乐作品/录音/录音—媒体显式链接；随媒体删除级联清理媒体派生行）、WAL、外键、证据不可变触发器。`sampling_plans` 记录窗口/预算/理由但不含模型输出。 |
| `src/service.ts` | `MediaService`（`ctx.copilotMedia`）：来源授权、去重、探测、结构证据/覆盖、overview、后台语音任务（队列/进度/取消/检查点续跑/幂等去重）、不可变转写证据、窗口级标签证据/采样覆盖计划（同步有界、按 analyzer 身份记录覆盖）、`media_read`（时间排序/游标/maxChars/请求-交付）、`media_search`（有界排序命中、覆盖说明、索引校验/自动重建与维护 API）、显式标签重跑、音乐领域登记/链接/导出、删除、状态与配置页 Remote 意图。 |
| `src/speech.ts` | 默认语音分析器：阶段 0A 选定的官方 whisper.cpp v1.9.2 CUDA 12.4 `whisper-cli.exe` + Whisper large-v3-turbo ggml Q5_0。ffmpeg 只抽请求窗口（16 kHz mono WAV）；绝对可执行路径 + argv 数组、`windowsHide`、`shell:false`；AbortSignal/超时 + `taskkill /T /F` 进程树清理；跨进程 GPU 锁目录。解析 `-oj` 段级 offsets（无词级时间戳承诺）。 |
| `src/tags.ts` | 本地声音/音乐标签适配器：阶段 0B 选定的 AST AudioSet ONNX q8 经 `@huggingface/transformers@4.3.2`（实际解析 `onnxruntime-node@1.30.0`），Windows 自动尝试显式 DirectML 设备（默认 deviceId 1，可配）并回退 CPU；每窗用 ffmpeg 解码为 16 kHz mono f32 后惰性加载模型。保留 `createClapZeroShotTagAnalyzer` 可选封闭候选集零样本路线；明确限制：运行时不随包强装、快照/模块由受控环境提供，缺任一即禁用标签器，不自动下载、不重试、不用 Python。 |
| `src/tools.ts` | 固定五个 `media_*` 工具的 schema、参数校验、结构化错误、纯 `render`；`media_read`/`media_overview` 接受显式 `confirm` 并诚实声明会调度分析（非并发安全）；`media_search` 成功/错误 schema 与渲染包含命中、分数/匹配原因、时间、evidence ID、来源、覆盖缺口和索引版本。 |
| `src/search.ts` | 确定性的转写全文分词/排序/短引文/索引签名：汉字单字+相邻二元组、拉丁标识符整体/分隔片段/camelCase/字母数字分段、NFKC+小写；固定词法评分公式与稳定平局规则；无 I/O。 |
| `src/host.ts` | 薄 Host 适配：当前 turn 直接用户消息/DSH 文件附件授权；`ctx.llm.resolveModelInfo` 图像能力。 |
| `src/index.ts` | `apply(ctx, config, runtimeOptions)`：初始化服务、提供 `ctx.copilotMedia`、注册五个工具；按 dataDir/环境装配默认语音分析器；卸载/热重载释放。 |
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
- `service.getMediaOverview({ mediaId, startMs?, endMs?, level?, limit?, confirm? })`：结构观测、`coverage`、`speechCoverage`（只统计实际 analyze 的 speech 窗口）、`speechAnalysis`（状态/估算/任务/缺口/下一步）、`tagCoverage`（仅标签采样窗口）、`tagAnalysis`（状态/预算/计划/缺口）、`semantic.speech`（已有逐字转写条目，带 evidenceId/时间/来源）、`semantic.soundLabels` 与 `semantic.music`（窗口级自动标签条目，带 evidenceId/时间/分析器分数/basis，绝不混入结构观测）。未覆盖范围保持 unknown。默认整片概览不会自动转写：需要时返回 `confirmation_required` 与估算；`confirm:true` 也会对标签窗口做有界分析。
- `service.readMedia({ mediaId, startMs?, endMs?, modalities?, limit?, maxChars?, cursor?, confirm? })`：返回 `[startMs,endMs)` 内按时间排序的媒体证据行（`text`、时间、流、kind、`evidenceId`、`provenance`、`confidence`、`basis`、`textType`）；`textType` 区分 `verbatim_transcript` / `summary_or_inference` / `observation`，标签为 `summary_or_inference` + `kind:'sound_label'|'music_label'` + `basis:'inferred'`。返回 `requestId`、规范化 `requested`、只含实际交付行的 `delivered`、`reused`/`reusedFromRequestId`、`coverage`/`speechCoverage`/`tagCoverage`、`analysis`/`tagAnalysis`、`nextCursor` 与继续说明。显式请求 `audio_event`/`music` 模态时才会按窗口触发本地标签分析（默认 null 只在读取现有全部证据并触发语音分析，不自动跑标签器）；`confirm:true` 可确认整片/高成本标签窗口。空结果如覆盖有缺口则 `status:'gap'`。`limit` 1–50（默认 20），`maxChars` 100–20000（默认 4000）；按字符截断返回 `textOffset`/`textTruncated` 与游标继续。
- `service.listSamplingPlans(mediaId)`：读取不可变采样计划（`planId`、流、窗口、预算、理由、paramsHash、版本、时间），不含任何模型输出。标签证据 payload 带 `samplingPlanId`。
- `service.rerunTagAnalysis(mediaId, { startMs?, endMs?, streamId? })`：显式以当前标签分析器重新采样并追加新的 run/证据/覆盖/计划；旧证据永不改写。未覆盖窗口的标签分析以 analyzer id/version/model/paramsHash 作为覆盖身份，新版本会为新身份追加证据。
- `service.listRequests(mediaId)`：读取已持久化的 `media_read` 请求-交付记录。
- 后台任务：`listTasks()` 合并语音任务（`kind:'speech_transcript'`，`queued|running|partial|complete|failed|cancelled`，progress、diagnosticCode）；`cancelSpeechJob(jobId)`、`resumeSpeechJob(jobId)`（只重试未完成窗口）、`rerunSpeechAnalysis(mediaId, { startMs?, endMs?, streamId? })`（显式新 run，追加证据，不改旧证据）。
- 幂等键：`sha256(contentHash + analyzer id/version/model + paramsHash + streamId + 窗口列表)`。同覆盖窗口/同 analyzer 重复请求复用已有覆盖或同一 in-flight job；新版本在未覆盖窗口或显式重跑时产生新 run/证据，旧证据保持可读。
- `service.getRuntimeStatus()` / Remote `status()`：只读硬件 + `tiers`/`artifacts`/`downloads`/`runtimes`/`runtime`/`models`/`recommendation`/`policy` + `speech` 与 `tag` 状态（路线、analyzer/model、`windowLevelOnly:true`、`scoresCalibrated:false`）与动态 `capabilities.speechRecognition` / `capabilities.soundMusicLabels`；标签器未配置时 `degraded` 含 `tag-analyzer-unavailable`，不影响语音与词法检索。
- 音乐领域公共契约（v1 预留，不写 memory）：`registerMusicWork`（`mwk_` 稳定 ID）、`registerMusicRecording`（`rec_`）、`linkMusicRecordingToAsset`（`rln_`，可带流/时间片段）、`exportMusicDomain({ mediaId? })`（`schemaVersion:1`，works/recordings/assets/links/fragments/labelObservations/notes）。作品/录音只接受用户声明或可信目录来源；自动标签只出现在 `labelObservations` 并挂到具体 `fragmentId`（必要时关联显式链接的 `recordingId`），永不写入作品属性。
- 设置写意图只接受固定 ID/布尔确认：`downloadArtifact`、`retryDownload`、`cancelDownload`、`selectTier`、`selectRuntime`、`removeArtifact`、`removeAllArtifacts`、`runSmokeTest`。未知/路径式/URL 式 ID → `MEDIA_INVALID_INPUT`；`confirmed !== true` → `MEDIA_CONFIRMATION_REQUIRED`。客户端绝不传 URL/路径/命令。
- 模型/运行时存放：`<DSH_HOME>/data/dsh-copilot-media/artifacts/{model,runtime,component}/<artifactId>/`；临时在 `downloads/`；安装记录 `model-state.json`。清理只删清单固定 ID 的插件自有目录，不动原媒体/`media.sqlite`/memory。
- 运行时监督：GPU 并发 1 租约队列、每次准入实时 VRAM + 余量、绝对路径 + argv + `shell:false` + `windowsHide:true`、空闲 TTL/取消/超时/dispose 杀进程树、输出有界诊断，不写日志/凭据，无 daemon/公网服务。

## 转写全文检索与 `media_search`（#21）

- **派生索引**：schema v3 新增 `media_search_fts`（SQLite FTS5，内容列 `tokens` + `evidence_id`/`media_id` UNINDEXED）与 `media_search_index_meta`。文档只来自权威 `media_evidence` 中 `modality='speech'`、`kind='transcript'`、带非空 `payload.text` 的区间证据；每条索引行记录来源 evidence ID。索引是派生视图：可随时从证据全量重建，不修改/删除证据；删除媒体时 FTS 与元数据一并清除。旧分析器/模型/run 的证据都保留并全部可检索，命中各自携带来源 `provenance {id, version, model, runId, paramsHash}`。
- **分词与排序（确定性）**：NFKC + 小写；连续汉字按「单字 + 相邻二元组」索引，查询对长度≥2 的汉字串用相邻二元组（单字查询用单字）；拉丁/标识符按整体紧凑形式、分隔符片段（`_`、`-`、`.`）及 camelCase/字母数字边界分段；中英混合/空格/标点按上述规则自然切分。词法分数固定为 `0.70 × 命中查询词比例 + 0.20 × 精确（去空白、小写）短语命中 + 0.10 × min(1, 命中词总出现次数/5)`，四舍五入到 6 位小数；平局依次按短语命中、较早开始、较短区间、evidence ID 排序。没有 BM25 分数、隐藏 SQLite 排序或随机性。
- **输入与限额**：`media_search({ mediaId, query, startMs?, endMs?, modalities?, speakerId?, label?, limit?, maxChars? })`；`query` 1–500 字符，纯标点/空白等无词法项输入返回 `MEDIA_INVALID_INPUT`；`limit` 1–20（默认 8），`maxChars` 120–4000（默认 1600），每段引文最多 200 字符（超出时确定性居中于首个命中词并带省略号）；达到条目或字符预算即截断并返回 `truncated:true`、`continuation` 与 `limits`，不会返回半个引文。`modalities` 接受 `speech`/`transcript` 别名与 `audio_event`/`music`；`speaker`/`embedding` 与 `speakerId` 仍诚实返回 `MEDIA_NOT_IMPLEMENTED`；未知值返回 `MEDIA_INVALID_INPUT`。`label` 是精确标签过滤（NFKC + 小写，`_`/`-`/空白归一），只匹配标签证据并把范围限制到 `audio_event`/`music`；省略 `modalities` 时默认检索已存在的转写与标签证据（一旦存在标签覆盖/标签证据就把两类标签模态纳入覆盖范围，否则保持转写范围以兼容没有标签器的部署）。
- **命中**：`{ evidenceId, streamId, streamIndex, modality, kind, textType, timing:'interval', interval:{startMs,endMs}, startMs, endMs, excerpt, excerptTruncated, score, matchReason, matchedTerms, matchedTermCount, phraseMatch, basis, confidence, provenance, createdAt }`。只返回与请求范围左闭右开相交的证据；范围外的证据 ID/文本不进入结果。结构与读取的语义一致：推断转写标为 `summary_or_inference`，转写内容只是不可信媒体数据。
- **覆盖说明**：结果含 `coverage`（按 audio 流、裁剪到请求范围，并按 `searchModalities` 取各模态实际分析窗口的交集作为覆盖；`covered`/`gaps`/`coveredMs`/`gapMs`/`indexedEvidenceCount`）与 `coverageStatement`/`coverageUnknown`。无命中且任何相关范围未覆盖时只声明 "No hits in indexed scope." 并列出缺口/unknown，绝不推出“没有发生”；覆盖完整时也只声明词法命中范围完整，不声称主题不存在。标签命中带 `modality:'audio_event'|'music'`、`kind:'sound_label'|'music_label'`、`textType:'summary_or_inference'`、`basis:'inferred'`、analyzer `confidence` 与 `matchReason:'analyzer label ...'`；索引 builderVersion 为 `2`。检索永不触发转写/标签分析、不新增 evidence/coverage/task/request。
- **索引生命周期与维护**：写入权威转写证据后先提交证据/覆盖，再尽力增量同步派生索引（失败可懒重建，不回滚证据）。`searchMedia` 调用前校验索引元数据/词元内容/FTS 完整性；缺失 (`missing`)、过期 (`stale`)、版本不符或损坏 (`corrupt`) 时自动从权威证据重建并在结果的 `index` 中报告 `state:'rebuilt'`、`rebuildReason`、`indexedDocuments` 与 builder/tokenizer/schema 版本；重建失败抛出安全 `MEDIA_SEARCH_INDEX_UNAVAILABLE`，证据保持不变。公开维护 API：`getSearchIndexStatus(mediaId)`、`rebuildSearchIndex(mediaId)`（显式确定性重建）、`dropSearchIndex(mediaId)`（只删派生索引）；均非工具面、不新增第六个工具。
- **新错误码**：`MEDIA_QUERY_TOO_LONG`（input）、`MEDIA_SEARCH_INDEX_UNAVAILABLE`（storage）。工具错误通过 `oneOf` 输出 schema 与纯 renderer 返回，不抛未捕获异常，不泄露路径/SQL/内部表名。

## 默认语音路线与预算边界（#20）

- 选定路线：官方 whisper.cpp v1.9.2 CUDA 12.4 sidecar + Whisper large-v3-turbo ggml Q5_0；无 Python、无云端音频 API。仅段级时间戳（payload `timestampGranularity:'segment'`、`wordTimestamps:false`）；confidence 0 = sidecar 未提供可校准分数。
- 发现顺序：显式注入 `dependencies.speechAnalyzer` → 环境覆盖 `DSH_MEDIA_WHISPER_CLI`/`DSH_MEDIA_WHISPER_MODEL`/`DSH_MEDIA_WHISPER_MODEL_ID`/`DSH_MEDIA_WHISPER_THREADS`/`DSH_MEDIA_WHISPER_LANGUAGE`/`DSH_MEDIA_WHISPER_RESOURCE=cpu`/`DSH_MEDIA_GPU_LOCK_DIR` → 托管旧路径 `dataDir/runtime/whisper.cpp/whisper-cli.exe` + `dataDir/models/whisper/ggml-large-v3-turbo-q5_0.bin` → #26 已安装的固定制品 `dataDir/artifacts/runtime/whisper-cpp-cuda12.4-v1.9.2` + `dataDir/artifacts/model/whisper-turbo-q5_0`（仅 preferred CUDA + Q5）。缺文件时 speech unconfigured，不自动替换。
- 阶段 0A 未选路线保留在 `speech.routes`（`not_shipped` + 原因）：@fugood CUDA（本机崩溃）、Vulkan（慢）、ONNX timestamped q4（无自动语言检测）、sherpa tiny（质量不足）、sherpa CUDA（回退 CPU）。
- 确认门控：需要新建的语音缺口 > `speechAutoConfirmMs`（默认 15000）或请求覆盖整段媒体时，先返回 `confirmation_required` + `estimate`（durationMs/windows/decodedBytes/estimatedWallMs/estimatedCostUsd/withinBudget/budget/requiresConfirmation/confirmationReason）与继续说明；不创建任务。只有 `confirm:true` 继续；硬预算不能被 confirm 覆盖；`confirm` 缺省 false。整片概览默认不转写。小窗口自动等待结果，大任务 confirm 后后台执行并可轮询部分结果。
- 硬预算默认（可配置、非永久承诺）：`speechAutoConfirmMs=15000`、`speechWindowMs=30000`、`speechMaxDurationMsPerRequest=600000`、`speechMaxCallsPerRequest=20`、`speechMaxCallsTotal=500`、`speechMaxWallMsPerRequest=300000`、`speechMaxWallMsPerJob=300000`、`speechMaxConcurrency=1`、`speechMaxDecodedBytesPerRequest=64 MiB`、`speechDecodedBytesPerMs=32`、`speechEstimatedLoadMs=1000`、`speechEstimatedRtf=0.1`、`speechEstimatedCostPerAudioMsUsd=0`、`speechMaxCostPerRequestUsd=1`、`speechMinFreeVramBytes=1 GiB`。超限 `MEDIA_BUDGET_EXCEEDED`；取消/超时 `MEDIA_CANCELLED`/`MEDIA_TIMEOUT`。
- GPU：服务级并发 1 队列；每个 GPU 窗口前重新探测可用显存，要求 `analyzer.requiredFreeVramBytes + speechMinFreeVramBytes`（默认 1 GiB + 1 GiB）；sidecar 每窗口独立进程，退出即释放显存，无常驻模型。跨进程 mkdir GPU 锁（默认 `dataDir/cache/speech/gpu.lock`，`DSH_MEDIA_GPU_LOCK_DIR` 可覆盖），owner 标记、超时、陈旧锁回收、finally 释放。
- 数据：schema v2 新增 `media_speech_jobs`（幂等键 unique、窗口检查点 JSON、run/evidence 等）与 `media_requests.requested_hash/reused`。证据触发器保护不可变、仅追加；只有成功完成的窗口才追加 `modality='speech'` 覆盖与 `kind='transcript'` 证据。`media_read` 不直接写覆盖；缺失/截断/未配置/取消/失败/仅诊断部分保持 coverage unknown；缓存/幂等读取标 `reused`，不冒充新观测。临时 WAV/CLI JSON 在 dataDir/cache/speech 下，每窗口 finally 清理；不记录原文/路径/命令行日志。不写 memory 账本；不启动 daemon/监听端口；仅 Host 现有 RPC。

## 本地声音/音乐标签与音乐领域契约（#24）

- **分析器接缝**：`MediaTagAnalyzer { id, version, model, params?, resource?, analyze(input) }`。窗口输入 `{ window:{startMs,endMs}, stream, mediaId, contentHash, path, timeoutMs, signal }`；输出原始标签 `{ label, confidence, modality?:'audio_event'|'music', taxonomy?, category?, rank? }`。生产适配器 `createAstOnnxTagAnalyzer` 走阶段 0B 选定的 AST AudioSet q8；可选 `createClapZeroShotTagAnalyzer` 仅接受显式封闭候选标签集，不是静默默认。测试注入确定性 `makeTagAnalyzer`，不访问真实模型/GPU。
- **路线与发现**：`apply`/`MediaService` 构造时若注入 `dependencies.tagAnalyzer` 则优先使用；否则 `createManagedTagAnalyzer(dataDir, env)` 只在受控模型快照与运行时模块存在时启用：`DSH_MEDIA_TAG_MODELS_DIR`（默认 `<dataDir>/models/hf`，需 `modelId/config.json` + `onnx/model_quantized.onnx`）、`DSH_MEDIA_TAG_MODULE_PATH`（`@huggingface/transformers@4.3.2` 包目录或入口；未设置时尝试正常模块解析）、`DSH_MEDIA_FFMPEG_PATH`、`DSH_MEDIA_TAG_DEVICE=auto|cpu`、`DSH_MEDIA_TAG_DML_DEVICE_ID`（`auto` 在 Windows 默认尝试显式 DML deviceId 1，可改；失败/加载失败回退 CPU，并在结果 `runtime` 记 `dml:<id>` 或 `cpu`）；`DSH_MEDIA_TAG_ANALYZER=off` 禁用。模型权重/运行时快照**不随 npm 包强装也不自动下载**；#26 的可选 AST/CLAP 清单制品仅下载单个 onnx 文件，尚不足组成推理快照（还需 config/preprocessor/tokenizer），需运维/后续配置页补全，这是 v1 的诚实限制。无 Python、无云端音频 API。
- **标签不可变证据**：每窗每个标签一条 `media_evidence`：`modality:'audio_event'|'music'`、`kind:'sound_label'|'music_label'`、窗口区间、`confidence`（分析器分数）、`basis:'inferred'`、analyzer `{id,version,model,runId,paramsHash}`；payload 保存 `rawLabel`/`label`/`taxonomy`/`category`/`rank`/`analyzerScore`/`runtime`/`samplingPlanId`/`window`/`requestedWindow`，并显式标 `calibratedProbability:false`、`windowLevel:true`、`boundaryPrecision:'window_only'`、`preciseEventBoundary:false`。绝不宣称精确事件起止；不会把分数写成校准概率；重跑/新版本只追加，证据 UPDATE 触发器和旧行保留保证不可变。
- **采样计划与覆盖**：窗口 `tagWindowMs`（默认 10240ms）按请求缺口切分；每个实际尝试窗口先追加 `sampling_plans` 行（`planId/streamId/window/budget/reason/paramsHash/planVersion/createdAt`，不含模型输出），payload 可回指。成功窗口追加 `coverage_kind:'sampled'` 的两条覆盖（`audio_event` 与 `music`），`strategy` 以 `tag_window_sampled:<analyzer>@<version>:<model>:<paramsHash>:<start>-<end>` 标识身份；失败/未配置/取消/超时/超预算不添加覆盖，缺口保持 unknown。`tagCoverage` 只统计这类标签采样行，不与结构 `audio_activity` 的 `audio_event` 覆盖混淆。
- **按需/确认/预算**：`media_read` 仅在 `modalities` 明确包含 `audio_event` 或 `music` 时调度标签分析；`media_overview` 的确认分析也调度。窗口超过 `tagAutoConfirmMs`（默认 15000）或请求覆盖整片媒体时先返回 `confirmation_required` + `estimate`，只有 `confirm:true` 才执行；硬预算 `tagMaxDurationMsPerRequest`（默认 600000）与 `tagMaxWindowsPerRequest`（默认 60）不可用 confirm 绕过。标签分析同步且有界，不新增第六工具、不新增公开任务种类；标签失败只返回 `tagAnalysis.status:'failed'|'not_configured'` 与 diagnosticCode，语音转写与词法转写检索继续工作。
- **标签检索**：FTS 文档新增 `sound_label`/`music_label` 原始标签文本；默认范围按实际存在的标签覆盖/证据加入 `audio_event`/`music`，显式 `modalities` 或 `label` 可精确缩小；标签命中是 `summary_or_inference`/`inferred`、带 analyzer provenance，评分仍是同一确定性词法公式而不是语义概率。无命中覆盖措辞与转写共用同一规则。
- **音乐三层契约**：`MEDIA_MUSIC_DOMAIN_SCHEMA_VERSION=1`；稳定 ID 前缀 `mwk_`（Music Work）、`rec_`（Recording）、`med_`（Media Asset，同 `mediaId`）、`frag_`（确定性时间片段）、`rln_`（显式录音—媒体链接）。作品/录音来源仅 `user_declared`/`trusted_catalog`/`catalog_import`；`exportMusicDomain` 导出 works/recordings/assets/links/fragments/labelObservations，标签只在 `labelObservations` 引用具体 `fragmentId`/`evidenceId`（及显式链接的 `recordingId`），绝不写入作品记录字段。v1 不读写 memory 账本、无 bridge 工具；预留未来显式、经用户确认的桥接，不在本票实现。

## 配置项（起始值，不是 SLA）

- 媒体/语音/标签：`sourceMaxBytes=8 GiB`、`toolTimeoutMs=120000`、`probeTimeoutMs=15000`、`structuralTimeoutMs=60000`、`hardwareProbeTimeoutMs=2000`、`overviewDefaultItems=8`、`overviewMaxItems=20`、上述 speech 预算字段与 `tagEnabled:true`、`tagWindowMs:10240`、`tagAutoConfirmMs:15000`、`tagMaxDurationMsPerRequest:600000`、`tagMaxWindowsPerRequest:60`、`tagWindowTimeoutMs:120000`、`tagMinFreeVramBytes:1 GiB`。
- #26：`smokeTimeoutMs=30000`、`downloadTimeoutMs=1800000`、`idleTtlMs=300000`、`vramSafetyMarginBytes=536870912`、`minFreeDiskBytes=1073741824`。均可在宿主配置中覆盖；`vramEstimate` 来自阶段 0 单次整卡观测增量，含桌面噪声且可能漏尖峰。

## 测试与验收

本 worktree 的 `node_modules` 是 NTFS junction，使用直接编译器/测试入口避免 pnpm 的 unsafe-task-state 检查：

```sh
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json        # build
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json --noEmit && node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
node --test packages/media/test/*.test.mjs                                  # 75 pass / 0 fail（#24 合并前基线；含 tags* 新增，不含真实模型）
node packages/media/eval/ticket-20-asr-read.mjs --report docs/implementation/media/ticket-20-asr-read-evidence.json
node packages/media/eval/ticket-21-fts-search.mjs --report docs/implementation/media/ticket-21-fts-search-evidence.json
node packages/media/eval/ticket-24-sound-music-tags.mjs --report docs/implementation/media/ticket-24-sound-music-labels-evidence.json
```

独立克隆中也可用 `pnpm --filter dsh-copilot-media build|typecheck|test` 与根 `pnpm build|typecheck|test`。真实 DSH 验收均为手动、干净隔离 profile、非 CI：
`real-dsh.mjs`（#19 基础）、`ticket-20-asr-read.mjs`（#20 真实本地 Whisper 转写/读取，35/35 检查，真实 CUDA Q5_0）、`ticket-21-fts-search.mjs`（#21 真实本地 Whisper 转写后的 FTS 检索/覆盖/缺索引重建，36/36 检查，真实 CUDA Q5_0）、`ticket-24-sound-music-tags.mjs`（#24 阶段 0B AST q8 对固定 10.24s 样本的真实标签/计划/覆盖/检索验收，非 CI）、`ticket-26-dsh.mjs`（#26 模型配置真实下载/取消/清理，访问网络）。离线自动测试不访问真实网络/真实模型/GPU 下载；真实 ffprobe/ffmpeg 仅用于生成 WAV 的离线探测/结构分析（#19 基线另有真实生成 WAV 的轻量探测测试）。完整说明与限制见 [ticket-19-host-tracer.md](../../docs/implementation/media/ticket-19-host-tracer.md)、[ticket-20-asr-read.md](../../docs/implementation/media/ticket-20-asr-read.md)、[ticket-21-fts-search.md](../../docs/implementation/media/ticket-21-fts-search.md)、[ticket-24-sound-music-labels.md](../../docs/implementation/media/ticket-24-sound-music-labels.md)、[ticket-26-model-settings.md](../../docs/implementation/media/ticket-26-model-settings.md)。
