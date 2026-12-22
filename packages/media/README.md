# dsh-copilot-media

DeepSeek Harness 副驾驶的独立媒体证据子插件（workspace 包 `dsh-copilot-media`，插件行 `copilot-media`）。它登记用户明确给出的本地媒体、产生不可变结构证据与逐流覆盖，按需对查询范围运行本地 Whisper 分段转写、窗口级声音/音乐标签分析、匿名说话人分离/对齐，并按采样计划用 ffmpeg/ffprobe 抽帧（仅当前会话模型支持图像时以宿主图像块交付）。同时提供固定五个 Host-only `media_*` 工具与一个原生 Settings 模型/运行时管理页（#26）。

> 当前进度：固定五个工具 `media_open` / `media_overview` / `media_search` / `media_read` / `media_inspect` 全部已实现并提供真实宿主验收记录（#19/#20/#21/#22）。#23 加入可注入本地说话人分离、匿名 speaker turn 证据、独立时间重叠 alignment 证据、说话人过滤与读/概览中的说话人注解；#24 加入 AST q8 窗口级声音/音乐标签、采样计划/标签覆盖、标签模态与精确标签过滤、音乐作品/录音版本/媒体资产稳定契约；#25 加入可选本地 CLAP q8 向量索引与 `lexical`/`hybrid`/`semantic` 排序及显式词法降级；#26 模型配置页/硬件自适应模型管理、下载、校验、安装与最小运行时 smoke test 已接通。真实 sherpa-onnx-node 运行时包、标签运行时/模型快照与 CLAP 运行时/完整模型 repo 不随包强装下载，需要操作员受控提供；缺省诚实降级，不影响转写与词法检索。
>
> `media_open` 只做来源授权、内容哈希、ffprobe 探测与 ffmpeg 轻量结构分析，不加载模型、不跑 ASR/标签器。`media_read` 或带范围/确认的 `media_overview` 对尚未覆盖的语音窗口触发有界本地转写；小窗口可自动完成，整片索引或超过自动阈值的工作先返回成本/覆盖估算并要求 `confirm: true`。声音/音乐标签只在 `media_read` 显式请求 `audio_event`/`music` 时对未覆盖窗口采样（`media_overview` 的确认分析也调度标签）；标签是窗口级、未校准的分析器推断，缺标签器/失败只降级标签覆盖。`media_search` 检索已存在的转写与标签证据（可选本地语义/混合排序），支持模态、匿名说话人、精确标签过滤与覆盖说明，从不触发转写/标签/分离；滤镜在排序前应用。索引缺失、过期或损坏时从权威媒体证据重建；重建失败只返回安全的 `MEDIA_SEARCH_INDEX_UNAVAILABLE`，不改写证据。`media_inspect` 按请求区间/模态抽帧、裁剪/缩放并记录 requested/delivered 与采样计划，缓存复用标明 reused；仅当前会话模型路由支持图像且宿主保存为附件时返回图像块，否则明确纯文字降级。

## 结构

| 文件 | 作用 |
| --- | --- |
| `model-manifest.json` | 固定清单：阶段 0A/0B 选定模型/运行时的精确来源 URL、版本、字节数、SHA-256、许可证、观测显存/磁盘估计、可选/未验证标记与 NO-GO 排除项。 |
| `src/contracts.ts` | 版本化公共契约：媒体资产/流/证据/覆盖/语音任务/标签/说话人轮次与对齐/抽帧请求—交付/检索与 embedding/采样计划 DTO；音乐作品/录音版本/媒体资产稳定标识与导出 DTO；硬件与模型管理 DTO、稳定错误、可注入的 `MediaSpeechAnalyzer` / `MediaTagAnalyzer` / `MediaDiarizationAnalyzer` / `MediaEmbeddingAdapter` / `MediaFrameExtractor` 与 fetch/hardware/runtime/timer 接缝。 |
| `src/store.ts` | 单文件 SQLite（`<DSH_HOME>/data/dsh-copilot-media/media.sqlite`）：显式 `user_version` + 有序迁移 v1→v5（v2 语音任务/请求 hash；v3 FTS5 索引/索引元数据 + `sampling_plans` 模态/执行标记 + `media_inspect_frames` 帧缓存元数据；v4 音乐作品/录音/链接 + `media_diarization_jobs`；v5 `media_embedding_index_meta`/`media_embedding_vectors` 派生向量索引；随媒体删除级联清理媒体派生行）、WAL、外键、证据不可变触发器。`sampling_plans` 记录窗口/预算/理由/执行标记但不含模型输出。 |
| `src/service.ts` | `MediaService`（`ctx.copilotMedia`）：来源授权、去重、探测、结构证据/覆盖、overview、后台语音与说话人任务（队列/进度/取消/检查点续跑/幂等去重）、不可变转写/说话人/标签/抽帧证据、`media_read`、`media_search`（词法确定性评分 + 可选本地语义/混合排序、FTS/向量索引校验/自动重建与维护 API、显式词法降级、按说话人/标签过滤）、`media_inspect`、标签采样/覆盖计划与显式重跑、音乐领域登记/链接/导出、删除、状态与配置页 Remote 意图。 |
| `src/speech.ts` | 默认语音分析器：阶段 0A 选定的官方 whisper.cpp v1.9.2 CUDA 12.4 `whisper-cli.exe` + Whisper large-v3-turbo ggml Q5_0；ffmpeg 抽请求窗口（16 kHz mono WAV），绝对路径 + argv 数组、`windowsHide`、`shell:false`、AbortSignal/超时 + `taskkill /T /F` 进程树清理、跨进程 GPU 锁目录；解析 `-oj` 段级 offsets（无词级时间戳承诺）。 |
| `src/tags.ts` | 本地声音/音乐标签适配器：阶段 0B 选定 AST AudioSet ONNX q8 经 `@huggingface/transformers@4.3.2`（解析 `onnxruntime-node@1.30.0`），Windows 自动尝试显式 DirectML 设备（默认 deviceId 1，可配）并回退 CPU；每窗 ffmpeg 解码 16 kHz mono f32 后惰性加载模型。保留 `createClapZeroShotTagAnalyzer` 可选封闭候选集零样本路线。运行时不随包强装、快照/模块由受控环境提供，缺任一即禁用标签器，不自动下载、不用 Python。 |
| `src/diarization.ts` / `src/diarization-worker.ts` / `src/speakers.ts` | #23：匿名标签规范化、时间重叠对齐纯函数；真实 sherpa-onnx-node 2.0.4 CPU 适配器（外部受控 libRoot/ONNX 模型，ffmpeg 抽 16 kHz f32le，独立 worker 进程，超时/取消清理进程树）。 |
| `src/inspect.ts` | 生产 `MediaFrameExtractor`：ffprobe 读取真实帧 PTS（流 timebase/startPts），按采样目标选真实帧后用 ffmpeg `select` 按精确 PTS 抽取、先源像素 crop 再 scale；绝对路径、argv 数组、`windowsHide`、无 shell、超时/取消进程树清理、临时目录 finally 清理；从 JPEG/PNG 字节验证实际尺寸。 |
| `src/search.ts` | 确定性转写/标签全文分词/排序/短引文/索引签名：汉字单字+相邻二元组、拉丁标识符整体/分隔片段/camelCase/字母数字分段、NFKC+小写；固定词法评分与稳定平局规则；无 I/O。 |
| `src/embedding.ts` | #25：可选本地 CLAP combined q8 文本/音频 embedding 适配器（惰性加载、后端独立缓存键，不混用不同模型/精度/后端向量）与文本提取/余弦/标识规范化纯函数。 |
| `src/tools.ts` | 固定五个 `media_*` 工具的 schema、参数校验、结构化错误、纯 `render`；`media_overview`/`media_read` 显示匿名说话人注解/轮次/对齐、窗口级标签与 tagCoverage/tagAnalysis；`media_search` 支持 `mode` 与标签/模态/说话人过滤并渲染 lexical/semantic 分数、覆盖、索引与降级；`media_inspect` 仅在宿主路由报告 supported 且图像成功保存为附件时返回带时间/evidenceId 的 caption + host image 内容块，否则纯文字降级。 |
| `src/host.ts` / `src/index.ts` | 薄 Host 适配：当前 turn 直接用户消息/DSH 文件附件授权、`ctx.llm.resolveModelInfo` 图像能力；`apply(ctx, config, runtimeOptions)` 初始化服务、提供 `ctx.copilotMedia`、注册五个工具，按 dataDir/环境装配语音、受控标签、embedding、说话人与 ffmpeg 帧提取器；卸载/热重载释放。 |
| `src/probe.ts` / `src/analyzers.ts` / `src/hardware.ts` / `src/manifest.ts` / `src/downloader.ts` / `src/models.ts` / `src/runtime.ts` | ffprobe/ffmpeg 轻量适配、只读硬件探测、#26 清单严格校验、流式下载 + SHA-256、安全 ZIP 解压/清理、确认门控的下载/取消/重试/档位/运行时切换/清理/最小 smoke test、GPU 串行运行时监督者与空闲 TTL。 |
| `client.js` / `locale/*.json` | 原生 `settings.section` `copilot-media`：只读状态 + 动态显示是否配置本地语音/标签/embedding 分析器与抽帧能力；#26 模型管理页（硬件、档位、进度/确认、清理、smoke test）；沿用宿主主题与 locale，无媒体内容/路径/凭据。 |
| `test/` | 仅经 `MediaService` 公共契约 / `apply(ctx, config)` 接缝的 `node:test`；`search*`/`embedding*`/`speech*`/`speakers*`/`inspect*`/`tags*` 覆盖固定夹具、排序/过滤、无命中覆盖措辞、缺/坏索引重建、版本保留、限量截断、真实工具接线与真实 ffmpeg 小视频/子进程清理。 |
| `eval/` | 手动非 CI 真实验收脚本：`real-dsh.mjs`(#19)、`ticket-20-asr-read.mjs`、`ticket-21-fts-search.mjs`、`ticket-22-media-inspect.mjs`、`ticket-23-speakers-alignment.mjs`、`ticket-24-sound-music-tags.mjs`、`ticket-25-embedding.mjs`、`ticket-26-dsh.mjs`；证据 JSON 在 `docs/implementation/media/`。 |

## 公开契约速览

- `openMedia(input, authorization, options)`：只接受 `{ path }` / `{ attachmentId }`，授权来自 Host 当前 turn 的直接用户消息/附件；拒绝越权、`..`、设备路径、UNC/URI、symlink/junction、目录、空文件与超限文件。SHA-256 去重、不复制原件、不返回路径/base64；重复打开返回同一 `mediaId`，不重新探测/分析、不触发语音/标签/分离/embedding。
- `getMediaOverview({ mediaId, startMs?, endMs?, level?, limit?, confirm? })`：结构观测、`coverage`、`speechCoverage`/`speechAnalysis`、`speakerCoverage`/`speakerAnalysis`、`tagCoverage`/`tagAnalysis`、`semantic`（speech、speakers、speakerAlignments、soundLabels、music，均带 evidenceId/时间/来源/置信）。未覆盖范围保持 unknown；默认整片概览不自动转写/分离/标签，`confirm:true` 可确认高成本分析。
- `readMedia({ mediaId, startMs?, endMs?, modalities?, limit?, maxChars?, cursor?, confirm? })`：按时间返回 `[startMs,endMs)` 媒体证据行（时间、流、kind、`evidenceId`、`provenance`、`confidence`、`basis`、`textType`、工作文本偏移）；`limit` 1–50，`maxChars` 100–20000；返回 `requested`/`delivered`、`nextCursor`、`coverage`/`speechCoverage`/`speakerCoverage`/`tagCoverage`、`analysis`/`speakerAnalysis`/`tagAnalysis`。标签为 `summary_or_inference` + `kind:'sound_label'|'music_label'` + `basis:'inferred'`；显式请求 `audio_event`/`music` 才触发标签窗口；`speaker`/`alignment` 显式请求会触发说话人处理并保持失败仅降级归因。
- `listSamplingPlans(mediaId)`：读取采样计划（inspect 与标签共享统一 `MediaSamplingPlan`：流、modality、窗口、fps/尺寸/裁剪、budget、reason、paramsHash、planVersion、executed、createdAt），不含模型输出。
- 后台任务：`listTasks()` 合并语音任务、说话人分离任务与既有任务摘要；`cancelSpeechJob`/`resumeSpeechJob`/`rerunSpeechAnalysis`（语音）、`cancelDiarizationJob`/`resumeDiarizationJob`/`rerunSpeakerAnalysis`（说话人）等显式维护接口。
- `getRuntimeStatus()` / Remote `status()`：只读硬件 + `tiers`/`artifacts`/`downloads`/`runtimes`/`runtime`/`models`/`recommendation`/`policy` + `speech`/`tag`/`diarization` 状态、`capabilities.speechRecognition`/`soundMusicLabels`/`semanticSearch`/`frameInspection`。标签器未配置 `degraded` 含 `tag-analyzer-unavailable`，不影响语音与词法检索。
- 音乐领域公共契约（v1 预留，不写 memory）：`registerMusicWork`（`mwk_`）、`registerMusicRecording`（`rec_`）、`linkMusicRecordingToAsset`（`rln_`，可带流/时间片段）、`exportMusicDomain({ mediaId? })`（`schemaVersion:1`，works/recordings/assets/links/fragments/labelObservations/notes）。自动标签只出现在 `labelObservations` 并挂到具体 `fragmentId`（必要时关联显式链接 `recordingId`），永不写入作品属性。
- 设置写意图只接受固定 ID/布尔确认：`downloadArtifact`、`retryDownload`、`cancelDownload`、`selectTier`、`selectRuntime`、`removeArtifact`、`removeAllArtifacts`、`runSmokeTest`。未知/路径式/URL 式 ID → `MEDIA_INVALID_INPUT`；`confirmed !== true` → `MEDIA_CONFIRMATION_REQUIRED`。客户端绝不传 URL/路径/命令。模型/运行时仅存 `<DSH_HOME>/data/dsh-copilot-media/`，清理只删清单固定 ID 的插件自有目录，不动原媒体/`media.sqlite`/memory。

## 检索（#21 + #25 + #24）

- **派生索引**：schema v3 的 FTS5 索引（`media_search_fts`/`media_search_index_meta`，builderVersion `2`）覆盖 `speech/transcript` 与 `sound_label`/`music_label` 原始标签文本；schema v5 的可选向量索引（`media_embedding_index_meta`/`media_embedding_vectors`）覆盖带文本的区间证据（转写与标签文本），按模型/dtype/后端/文本版本独立键，可重建，旧模型向量不混用。
- **输入**：`media_search({ mediaId, query, startMs?, endMs?, modalities?, speakerId?, label?, mode?, limit?, maxChars? })`。`mode` 为 `lexical`/`hybrid`/`semantic`（默认 hybrid，缺失/禁用 embedding 适配器时显式降级并返回 `retrieval.effectiveMode:'lexical'`、`degraded:true`、`degradedReasons`）；`limit` 1–20，`maxChars` 120–4000。`modalities` 支持 `speech`/`transcript`、`speaker`（需已分配且无冲突的匿名对齐）、`audio_event`、`music`；`embedding` 过滤仍诚实 `MEDIA_NOT_IMPLEMENTED`。
- **结构化过滤先于排序**：时间范围、模态、精确 `label`（NFKC/小写/下划线-连字符-空白归一）与匿名 `speakerId` 都在任何 lexical 评分或 semantic 余弦之前应用；`label` 只匹配标签证据并将范围限制到 `audio_event`/`music`。因此 lexical、hybrid、semantic 三种模式都返回相同标签/说话人结构化子集；hybrid/semantic 仅在该子集内做向量相似度融合/排序，标签命中带 modality/kind/textType/basis/provenance/confidence、`semanticScore` 与 `matchReason`。
- **评分**：词法分数固定为 `0.70 × 命中查询词比例 + 0.20 × 精确短语命中 + 0.10 × min(1, 命中词总出现次数/5)`（6 位小数），平局按短语命中、较早开始、较短区间、evidence ID；hybrid 为 `(1-weight)*lexical + weight*normalized_cosine`（默认 weight 0.35，minCosine 0.3，均非质量承诺）；semantic 按归一化余弦。默认无 `modalities` 时检索 speech，且仅当该媒体已有标签覆盖/标签证据时把 `audio_event`/`music` 纳入；显式模态或 `label` 总是按所请求范围报告标签覆盖缺口。
- **命中与覆盖**：命中含 evidenceId、流、`interval`、excerpt（≤200 字符）、`textType`、`basis`、confidence、provenance、`lexicalScore`/`semanticScore`/`semanticCosine`、speaker annotation（转写）等；结果含 `requested`、`coverage`（按所搜模态实际分析窗口交集计算 covered/gaps）、`coverageStatement`/`coverageUnknown`、`index`、`retrieval`/`embeddingIndex`。无命中且范围未覆盖时固定声明 "No hits in indexed scope." + incomplete/unknown，绝不推出“没有发生”；覆盖完整时只说明词法/语义结果范围完整，不证明主题不存在。检索永不触发转写、标签或 embedding 构建以外的分析，不修改权威证据。
- **索引生命周期**：权威证据/覆盖提交后尽力增量同步派生索引，失败可懒重建；缺失/过期/版本/模型变化/损坏自动从权威证据重建并报告 `state`/`rebuildReason`；重建失败安全 `MEDIA_SEARCH_INDEX_UNAVAILABLE`，权威证据不变。公开维护 API：`getSearchIndexStatus`/`rebuildSearchIndex`/`dropSearchIndex` 与 embedding 索引对应状态/重建/丢弃接口。

## 本地声音/音乐标签与音乐领域契约（#24）

- **分析器接缝**：`MediaTagAnalyzer { id, version, model, params?, resource?, analyze(input) }` 输入 canonical 窗口 `{ window:{startMs,endMs}, stream, ... }`，输出原始标签 `{ label, confidence, modality?:'audio_event'|'music', taxonomy?, category?, rank? }`；测试注入确定性 `makeTagAnalyzer`，不访问真实模型/GPU。
- **路线与发现**：注入 `dependencies.tagAnalyzer` 优先；否则 `createManagedTagAnalyzer(dataDir, env)` 仅在受控模型快照与运行时模块存在时启用：`DSH_MEDIA_TAG_MODELS_DIR`（默认 `<dataDir>/models/hf`，需 `config.json`+`onnx/model_quantized.onnx`）、`DSH_MEDIA_TAG_MODULE_PATH`（`@huggingface/transformers@4.3.2` 包目录/入口）、`DSH_MEDIA_TAG_DEVICE=auto|cpu`、`DSH_MEDIA_TAG_DML_DEVICE_ID`（Windows auto 尝试显式 deviceId 1，并回退 CPU，payload `runtime` 记 `dml:<id>` 或 `cpu`）、`DSH_MEDIA_TAG_ANALYZER=off`。模型权重/快照**不随 npm 包强装也不自动下载**；#26 的可选 AST/CLAP 清单制品只下载单 onnx 文件，不足组成推理快照；需运维/后续配置页补全。无 Python、无云端音频 API。
- **不可变窗口证据**：每窗每个标签一条 `media_evidence` (`kind:'sound_label'|'music_label'`, `basis:'inferred'`, 窗口区间, 分析器 `confidence`)；payload 保存 `rawLabel/label/taxonomy/category/rank/analyzerScore/runtime/samplingPlanId/window/requestedWindow`，并显式 `calibratedProbability:false`、`windowLevel:true`、`boundaryPrecision:'window_only'`、`preciseEventBoundary:false`。绝不宣称精确事件起止/校准概率；重跑或新 analyzer/version/model/paramsHash 只追加新 run/证据，旧证据通过触发器不可变。
- **采样计划与覆盖**：`tagWindowMs`（默认 10240）按缺口切分；每次尝试先写 `sampling_plans` 行（无模型输出），成功才追加两条 `coverage_kind:'sampled'` 覆盖（`audio_event`+`music`，strategy 含 analyzer/version/model/paramsHash 身份），缺口保持 unknown；`tagCoverage` 只统计标签采样行，不与结构 `audio_activity` 混淆。`tagEnabled/tagAutoConfirmMs/tagMaxDurationMsPerRequest/tagMaxWindowsPerRequest/tagWindowTimeoutMs/tagMinFreeVramBytes` 控制确认与硬预算。标签失败/未配置只降级标签覆盖，语音转写与词法检索继续工作。
- **音乐三层契约**：`MEDIA_MUSIC_DOMAIN_SCHEMA_VERSION=1`；稳定 ID 前缀 `mwk_`、`rec_`、`med_`（同 `mediaId`）、`frag_`（确定性时间片段）、`rln_`（显式录音—媒体链接）。作品/录音来源只接受 `user_declared`/`trusted_catalog`/`catalog_import`；导出 `works/recordings/assets/links/fragments/labelObservations`，标签只在 `labelObservations` 引用具体 `fragmentId`/`evidenceId`/可选 `recordingId`，作品记录无自动标签/曲风/情绪字段。v1 不读写 memory 账本、无 bridge 工具。

## 其他已接入能力（详见各 ticket 文档）

- **语音 #20**：默认 whisper.cpp CUDA sidecar + Whisper large-v3-turbo ggml Q5_0；段级时间戳；`media_read`/`media_overview` 按需有界转写，整片/高成本 `confirm:true`；后台语音任务、取消/续跑、硬预算与 GPU 串行准入；缺模型诚实 unconfigured。
- **抽帧 #22**：`media_inspect` 默认 frames/fps1，支持 resolution/size/crop（源像素，先裁后缩）、时间/帧数/像素/字节/超时硬预算、真实 PTS 映射、不可变 frame 证据与 sampled 覆盖、requested/delivered/缓存复用（跨重开）、图像能力门控与纯文字降级；音频 inspect 只返回本地文字证据，不返回二进制/云端 API。
- **匿名说话人 #23**：可注入 `MediaDiarizationAnalyzer`，匿名标签 `SPEAKER_NN` 仅按 run 内首现确定；独立时间重叠 alignment 证据；冲突/未分配/低置信保持显式、绝不归因；支持 `speakerId`/`speaker`/`alignment` 过滤与读取注解；真实 sherpa-onnx-node 运行时/模型由外部受控提供，缺失/失败只降级说话人归因。
- **语义检索 #25**：可选 `MediaEmbeddingAdapter`（真实本地 CLAP combined q8 适配器惰性加载，外部 module/model 快照受控），索引仅由权威证据文本重建；`lexical`/`hybrid`/`semantic` 模式与显式 degraded lexical fallback；embedding 索引维护 API，向量空间隔离与旧模型不混用。模型/运行时同样不随包强装下载。
- **模型管理 #26**：三档 `light` / `balanced` / `high-quality` 来自阶段 0 证据（非 SLA）；固定 URL/SHA-256/许可证/体积；确认门控下载、进度/取消/重试、安全 ZIP、切换、清理、smoke test；GPU 监督串行/实时 VRAM 余量/空闲 TTL/进程树清理；原媒体/memory 不被清理触碰。精确清单在 [`model-manifest.json`](model-manifest.json)。

## 配置项（起始值，不是 SLA）

- 媒体/语音/抽帧/标签：`sourceMaxBytes=8 GiB`、`toolTimeoutMs=120000`、`probeTimeoutMs=15000`、`structuralTimeoutMs=60000`、`hardwareProbeTimeoutMs=2000`、`overviewDefaultItems=8`、`overviewMaxItems=20`、上述 speech 预算字段、`inspectDefaultFps=1`、`inspectMaxFrames=8`、`inspectMaxDurationMs=30000`、`inspectMaxFramePixels=2073600`、`inspectMaxTotalPixels=16588800`、`inspectMaxFrameBytes=2000000`、`inspectAudioMaxDurationMs=15000`、`inspectTimeoutMs=45000`，以及 `tagEnabled:true`、`tagWindowMs:10240`、`tagAutoConfirmMs:15000`、`tagMaxDurationMsPerRequest:600000`、`tagMaxWindowsPerRequest:60`、`tagWindowTimeoutMs:120000`、`tagMinFreeVramBytes:1 GiB`。
- 说话人/embedding：#23 speaker 预算（`speakerEnabled`、`speakerAutoConfirmMs`、`speakerWindowMs` 等见契约）与 #25 `embeddingEnabled:true`、`embeddingSemanticWeight:0.35`、`embeddingMinCosine:0.3`、`embeddingMaxDocsPerSearch:500`、`embeddingBatchSize:4`、`embeddingSearchTimeoutMs:60000`。
- #26：`smokeTimeoutMs=30000`、`downloadTimeoutMs=1800000`、`idleTtlMs=300000`、`vramSafetyMarginBytes=536870912`、`minFreeDiskBytes=1073741824`。均可在宿主配置中覆盖；显存/体积估计来自阶段 0 单次观测，不是性能承诺。

## 测试与验收

本 worktree 的 `node_modules` 是 NTFS junction，使用直接编译器/测试入口避免 pnpm 的 unsafe-task-state 检查：

```sh
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json        # build
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json --noEmit && node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
node --test packages/media/test/*.test.mjs                                  # 99 pass / 0 fail（#24 合并 #22/#23/#25 后；含 tags/embedding/speakers/inspect/speech 与真实 ffmpeg 小夹具，不含真实模型推理）
node packages/media/eval/ticket-20-asr-read.mjs --report docs/implementation/media/ticket-20-asr-read-evidence.json
node packages/media/eval/ticket-21-fts-search.mjs --report docs/implementation/media/ticket-21-fts-search-evidence.json
node packages/media/eval/ticket-22-media-inspect.mjs --report docs/implementation/media/ticket-22-media-inspect-evidence.json
node packages/media/eval/ticket-24-sound-music-tags.mjs --report docs/implementation/media/ticket-24-sound-music-labels-evidence.json
node packages/media/eval/ticket-25-embedding.mjs --report docs/implementation/media/ticket-25-semantic-embedding-evidence.json
```

独立克隆中也可用 `pnpm --filter dsh-copilot-media build|typecheck|test` 与根 `pnpm build|typecheck|test`。真实 DSH/真机验收均为手动、干净隔离 profile 或固定样本、非 CI：`real-dsh.mjs`（#19 基础）、`ticket-20-asr-read.mjs`（#20 真实 CUDA Whisper Q5_0，35/35）、`ticket-21-fts-search.mjs`（#21 真实转写后 FTS/覆盖/重建，36/36）、`ticket-22-media-inspect.mjs`（#22 真宿主图像能力门控 + 真实 ffmpeg 小视频抽帧/裁剪/缓存，31/31）、`ticket-24-sound-music-tags.mjs`（#24 阶段 0B AST q8 固定 10.24s 样本真实标签/计划/覆盖/检索；DML 与 CPU 各 28/28，最近真机值见 evidence JSON）、`ticket-25-embedding.mjs`（#25 真实 embedding/混合语义检索验收，见对应 evidence JSON）、`ticket-26-dsh.mjs`（#26 模型配置真实下载/取消/清理，访问网络）。离线自动测试不访问真实网络/真实模型/GPU 下载；真实 ffprobe/ffmpeg 用于生成 WAV/小视频的离线探测、结构分析、抽帧、裁剪与标签窗口解码。完整说明与限制见 [ticket-19-host-tracer.md](../../docs/implementation/media/ticket-19-host-tracer.md)、[ticket-20-asr-read.md](../../docs/implementation/media/ticket-20-asr-read.md)、[ticket-21-fts-search.md](../../docs/implementation/media/ticket-21-fts-search.md)、[ticket-22-media-inspect.md](../../docs/implementation/media/ticket-22-media-inspect.md)、[ticket-23-speakers-alignment.md](../../docs/implementation/media/ticket-23-speakers-alignment.md)、[ticket-24-sound-music-labels.md](../../docs/implementation/media/ticket-24-sound-music-labels.md)、[ticket-25-semantic-embedding.md](../../docs/implementation/media/ticket-25-semantic-embedding.md)、[ticket-26-model-settings.md](../../docs/implementation/media/ticket-26-model-settings.md)。
