# 工单 #24：本地声音/音乐标签与标签检索

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：已实现并通过公共契约/宿主工具接缝的确定性测试与阶段 0B 固定样本真机验收（2026-12-23；DSH 0.3.0-rc.4 / Node 26.14.0；真实 AST AudioSet q8 经 `@huggingface/transformers@4.3.2` 解析 `onnxruntime-node@1.30.0`）。
- 对应：GitHub #24；父规格 #16（dsh-copilot-media v1）。
- 工作分支：`ticket-24-sound-music-labels`（worktree：`.agents/worktrees/media-integration-v1/.agents/worktrees/ticket-24-sound-music-labels`）。
- 真机样本证据：[`ticket-24-sound-music-labels-evidence.json`](./ticket-24-sound-music-labels-evidence.json)（DML deviceId 1，28/28 checks）；[`ticket-24-sound-music-labels-cpu-evidence.json`](./ticket-24-sound-music-labels-cpu-evidence.json)（CPU 回退，28/28 checks）。脚本：[`packages/media/eval/ticket-24-sound-music-tags.mjs`](../../../packages/media/eval/ticket-24-sound-music-tags.mjs)。
- 没有新增工具/UI、没有写 memory 账本、没有 Python/conda、没有把 MUQ-JEV/MT3/MERT/MuQ 等重型模型列为默认。

## 验收对照

| 验收标准 | 实现 |
| --- | --- |
| 不可变标签证据带流/窗口/原始标签/置信度/分析器与模型版本/paramsHash；不宣称精确边界或校准概率 | 每条标签一条 `media_evidence` (`kind:'sound_label'|'music_label'`, `basis:'inferred'`, 窗口区间, `confidence` 分析器分数)；payload 保留 `rawLabel`、`taxonomy`、`rank`、`runtime`、`samplingPlanId`，并显式 `windowLevel:true` / `calibratedProbability:false` / `boundaryPrecision:'window_only'` / `preciseEventBoundary:false`；追加式 run/证据，旧行不可改。 |
| 标签覆盖以窗口/采样计划记录，缺口保持未知；overview/read 显示带时间与 evidence ID 的标签，区别于逐字转写 | 每个标签窗口先写 `sampling_plans`（无模型输出），成功才追加两条 `coverage_kind:'sampled'` 覆盖（`audio_event` 与 `music`）。`tagCoverage` 只含标签采样行；`tagAnalysis.uncovered` 给出缺口。`media_overview` 的 `semantic.soundLabels` / `semantic.music` 与 `media_read` 的标签行均带证据 ID、时间、分析器分数、`summary_or_inference`/`inferred`；工具 renderer 明确标注 “window-level automatic analyzer labels, NOT verbatim transcripts and NOT calibrated probabilities”。 |
| `media_search` 支持标签/模态过滤与有覆盖说明的排序结果；无命中仍保持覆盖未知措辞 | FTS 文档新增标签原始文本；`modalities:['audio_event'|'music']` 与精确 `label` 过滤已实现；标签命中带 modality/kind/textType/basis/provenance，`matchReason` 以 `analyzer label` 开头；覆盖按 `searchModalities` 取各模态分析窗口的交集并报告缺口；无命中仍以 `No hits in indexed scope.` 开头，覆盖不完整时标明 incomplete/unknown。`speaker`/`embedding`/`speakerId` 仍诚实 `MEDIA_NOT_IMPLEMENTED`。 |
| 模型/运行时不可用或标签失败时转写与词法检索仍工作并清楚降级；新版本重跑不覆盖旧证据 | `tagAnalyzer` 未配置时 `tagAnalysis.status:'not_configured'`、`degraded` 含 `tag-analyzer-unavailable`、`capabilities.soundMusicLabels:false`；分析器抛错只产生 `failed`/diagnosticCode，不阻止同一读取里的转写或其它模态，后续 `media_search(modalities:['speech'])` 正常。覆盖身份包含 analyzer id/version/model/paramsHash；版本变化/显式 `rerunTagAnalysis` 只追加新 run/证据/覆盖，旧 evidence 原样可读。 |
| 音乐领域契约预留作品/录音版本/媒体资产稳定 ID、来源与导出；自动标签只关联具体录音/片段，不成为作品属性，不写 memory | `MediaMusicWorkRecord` (`mwk_`)、`MediaMusicRecordingRecord` (`rec_`)、`MediaMusicAssetRecord` (`med_`)、`MediaMusicRecordingLinkRecord` (`rln_`)、`MediaMusicTimeFragmentRecord` (`frag_`) 与 `MediaMusicDomainExport` (`schemaVersion:1`)；公开 `registerMusicWork`/`registerMusicRecording`/`linkMusicRecordingToAsset`/`exportMusicDomain`。作品/录音来源只接受 user_declared/trusted_catalog/catalog_import；标签只在 `labelObservations` 引用 `fragmentId`/`evidenceId`/可选 `recordingId`，作品对象不含 labels/genres/moods/attributes。无 memory 依赖/写入。 |
| 不启用重型默认、不引入 Python；测试经公共契约与宿主工具接缝，使用假标签器+真实小媒体夹具，并有阶段 0 真机样本验收记录 | `test/tags.test.mjs`（公共 `MediaService` 契约）、`test/tags-adapter.test.mjs`（纯归一化/参数/托管发现）、`test/tags-host.test.mjs`（真实 `apply` 工具 seam + 真实 WAV 夹具 + 假标签器）；真机记录如上，真实固定样本 `docs/implementation/media/phase0b/fixture/master48k.wav` 经真实 AST 推理。 |

## 主要实现文件

- `packages/media/src/contracts.ts`：新增 `MediaTagAnalyzer`/`MediaTagAnalyzerInput`/`MediaTagAnalyzerResult`/`MediaTagLabel`、`MediaTagStatus`/`MediaTagRouteInfo`、`MediaSamplingPlan`、`MediaTagEstimate`、`MediaReadTagAnalysis`、`MediaTagRerunInput/Result`、标签配置字段，以及音乐领域 `MediaMusic*` DTO 与来源/导出契约；`MediaReadResult`/`MediaOverviewResult` 新增 `tagCoverage`/`tagAnalysis`，`MediaSemanticCatalog` 新增 `soundLabels/music` 总数与截断标记，`MediaServiceFeatures.tags`、`MediaRuntimeStatus.tag`、`capabilities.soundMusicLabels`。搜索 index builder 版本升到 `2`、scope/notice 更新。
- `packages/media/src/tags.ts`（新）：本地标签适配器。`createAstOnnxTagAnalyzer` / `createClapZeroShotTagAnalyzer` 使用 `@huggingface/transformers` 的 `pipeline`（AST `audio-classification` / CLAP `zero-shot-audio-classification`），`normalizeTagClassifierOutput` 保留原始标签、排序/截断并只做 [0,1] 截断而非概率校准；`tagLabelModality` 将 AudioSet 音乐类标签归到 `music`；`buildFfmpegTagWindowArgs` 用绝对 ffmpeg 路径 + argv 数组解码单个窗口；`createManagedTagAnalyzer` 仅在受控快照/运行时存在时启用，不自动下载。DirectML 自动尝试显式 `deviceId`（默认 1，可配 `DSH_MEDIA_TAG_DML_DEVICE_ID`），加载/推理失败回落 CPU；结果 `runtime` 如实记录 `dml:<id>` 或 `cpu`。
- `packages/media/src/service.ts`：同步有界的窗口标签管线（按 `tagWindowMs` 切窗口、确认门控/硬预算、硬件准入 for `resource:'gpu'`、单媒体串行队列、失败继续其它窗口）；`buildTagWindowArtifacts`、`runTagWindows`、`maybeAnalyzeTags`、公开 `listSamplingPlans`/`rerunTagAnalysis`；search 扩展标签索引/过滤/覆盖；overview/read 集成；音乐领域登记/链接/导出。标签分析不新增工具、不写 memory、不改写旧证据。
- `packages/media/src/store.ts`：schema `user_version` → **4**，新增 `media_music_works` / `media_music_recordings` / `media_music_recording_links` 迁移；`sampling_plans` 新增插入/查询（v1 已有表）；复用 `media_evidence` 不可变触发器。删除媒体时录音链接级联删除，显式作品/录音元数据保留。
- `packages/media/src/tools.ts`：`media_overview`/`media_read` 输出 schema 与 renderer 增加标签目录/覆盖/计划/分析状态；description/参数更新（`media_search` 接受 `audio_event`/`music` 模态与 `label` 过滤）；仍恰好五个工具、宿主 schema 子集内。
- `packages/media/src/index.ts`：导出标签适配器/常量/类型；`apply` 装配 `tagAnalyzer: injected.tagAnalyzer ?? createManagedTagAnalyzer(dataDir)`。
- `packages/media/test-support/harness.mjs`：新增 `makeTagAnalyzer` 假标签器。
- `packages/media/test/tags.test.mjs`（新，8 项）：窗口证据/payload 标记/采样计划/覆盖缺口、确认门控/多窗口预算、标签/模态/`label` 搜索与覆盖措辞、标签失败与未配置降级、版本升级与显式重跑不可变、overview 标签目录、音乐领域稳定 ID/来源/导出与重开持久化。
- `packages/media/test/tags-adapter.test.mjs`（新，3 项）：原始标签归一化与音乐标签映射、ffmpeg argv 窗口参数、托管发现/缺失快照不下载/版本与设备参数。
- `packages/media/test/tags-host.test.mjs`（新，1 项）：真实 `apply` 五工具 seam + 真实 WAV + 假标签器的 read/overview/search、renderer、覆盖警告、schema 校验。
- `packages/media/README.md`、根 `README.md`、`packages/media/locale/en.json`、`packages/media/locale/zh.json`、`packages/media/client.js`：更新进度、契约、配置、限制与能力文案。旧测试仅更新 schema 版本 `3→4`、features/capabilities 新增字段、index builder 版本 `1→2`，以及移除 `audio_event`/`label` 曾经预期未实现的旧断言。

## 关键契约细节

### 标签分析器与窗口

- `MediaTagAnalyzer.analyze({ path, mediaId, contentHash, streamIndex, stream, mediaDurationMs, window:{startMs,endMs}, timeoutMs, signal })` 返回 `labels: { label, confidence, modality?:'audio_event'|'music', taxonomy?, category?, rank? }[]`。标签器只接受 canonical 窗口并返回 `analyzed` 子区间（不能超过窗口）用于证据区间；默认等于窗口。
- 窗口由 `tagWindowMs`（默认 10240ms）按请求缺口切分；`tagMaxDurationMsPerRequest` 默认 600000、`tagMaxWindowsPerRequest` 默认 60 是硬预算；`tagAutoConfirmMs` 默认 15000，整片或更大窗口需要 `confirm:true`；`tagWindowTimeoutMs` 默认 120000；`tagMinFreeVramBytes` 默认 1 GiB（仅 `resource:'gpu'` 的注入分析器做硬件准入）。
- `media_read` 只有在 `modalities` 明确包含 `audio_event`/`music` 时调度标签分析（null 不自动跑标签器，保留原转写/读取行为）；`media_overview` 会把标签窗口纳入确认式分析。未配置/失败/取消/超时/预算都保留缺口，不产生覆盖。
- 标签覆盖只统计 `strategy` 以 `tag_window_sampled:` 开头的 sampled 行，避免与结构分析 `audio_activity` 的 `audio_event` 覆盖混淆。每次尝试先写 plan（`reason:'local_tag_window:<analyzer>@<version>:<model>'`，budget 描述窗口/时长/数量上限），成功后才写 evidence/coverage。

### 标签检索

- `searchableDocFromEvidence` 同时索引 `speech/transcript` 文本与标签原始文本（`payload.rawLabel ?? payload.label`）。
- 默认（无 `modalities`/`label`）搜索范围：始终包含 `speech`；若该媒体存在任何标签覆盖行或标签证据，再加入 `audio_event` 与 `music`。因此没有标签器的旧部署/测试行为保持，标签分析后默认查询也可命中标签并明确要求两类模态的覆盖都完整才算 complete。
- `label` 是精确标签名过滤，NFKC + 小写 + 下划线/连字符/空白归一；只匹配标签证据，并把范围限制在 `audio_event`/`music`；与只含 `speech` 的显式 modalities 组合 → `MEDIA_INVALID_INPUT`。
- 标签命中的 `excerpt` 是原始标签文本（仍受 200 字符上限并在超限时截断）；`textType:'summary_or_inference'`、`basis:'inferred'`；`matchReason` 前缀 `analyzer label `；`confidence` 是分析器分数。覆盖计算对 `searchModalities` 中每个模态分别取实际覆盖并集，再取交集作为“全部所搜模态都已覆盖”的保守 `covered`；`gaps` 为任一所搜模态未覆盖之处。

### 音乐领域

- 公开稳定 ID 前缀：`mwk_`（Music Work）、`rec_`（Recording）、`med_`（Media Asset，沿用 `mediaId`）、`rln_`（显式录音—媒体链接）、`frag_`（由 mediaId+streamId+区间确定性哈希得到的时间片段）。
- `registerMusicWork({title?, creators?, source})` / `registerMusicRecording({musicWorkId?, title?, performers?, source})` 只接受 `source.kind` 为 `user_declared`/`trusted_catalog`/`catalog_import`；`automatic_observation` 被 `MEDIA_INVALID_INPUT` 拒绝。`linkMusicRecordingToAsset` 可带 `streamId` 与 `[startMs,endMs)`。
- `exportMusicDomain({mediaId?})` 返回 `{schemaVersion:1, generatedAt, works, recordings, assets, links, fragments, labelObservations, notes}`。`labelObservations` 自动从不可变标签证据派生，每项含 `evidenceId/mediaId/recordingId/fragmentId/streamId/modality/kindOfLabel/label/rawLabel/confidence/basis/taxonomy/windowLevelOnly:true/calibratedProbability:false/analyzer/createdAt`；`works` 不含任何自动标签/曲风/情绪字段。导出不触碰 memory 账本。

## 自动测试（离线、确定性）

```sh
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json --noEmit
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
node --test packages/media/test/*.test.mjs
# 合并当前集成 tip（#22/#23/#25）后：tests 99 / pass 99 / fail 0（含 #24 tags 的 12 项，其中新增 lexical/hybrid/semantic 标签过滤测试）
```

测试只经 `MediaService` 公共契约或 `apply(ctx, config)` 工具注册 seam；使用真实临时 SQLite、生成的 WAV 夹具、确定性假标签器/假探针/假时钟/假 ID，不访问网络、不加载真实模型。`tags-host.test.mjs` 使用真实 `apply` 注册与真实小 WAV 文件。

## 阶段 0B 固定样本真机验收

命令（从 worktree 根运行；真实 GPU 需独占 `C:\Users\ellio\.dsh\media-spike\gpu.lock`，脚本用 mkdir 获取并在 finally 释放；未释放残留时 180s 超时失败）：

```sh
node packages/media/eval/ticket-24-sound-music-tags.mjs --report docs/implementation/media/ticket-24-sound-music-labels-evidence.json
node packages/media/eval/ticket-24-sound-music-tags.mjs --cpu --report docs/implementation/media/ticket-24-sound-music-labels-cpu-evidence.json
```

- 夹具：`docs/implementation/media/phase0b/fixture/master48k.wav`，10.24s、983,118 B、SHA-256 `bf74ceeed860a1a9a73c30ed00e19f1dff61718e12de868933ee769fe6ca3a6a`；合成 TTS 语音 + 440Hz 正弦 + 白噪 + 静音（不是人类音乐/质量基准）。
- 运行时/模型：`@huggingface/transformers@4.3.2`，解析 `onnxruntime-node@1.30.0`；AST `onnx-community/ast-finetuned-audioset-10-10-0.4593-ONNX/onnx/model_quantized.onnx`（q8，模型目录来自阶段 0B 受控 HF 缓存，不复制进仓库/不下载）；ffmpeg 9.0.1；Node 26.14.0，Windows x64。
- DML 记录（28/28 checks，`ok:true`，最终合并后重跑）：实际 `runtimeObserved:'dml:1'`；timings open 330ms / 首次标签读取（含模型加载+单窗推理）6791ms / 标签命中检索 10ms / 重跑追加 1152ms；进程 RSS 峰值 378.5 MiB。观察到的 top-5 标签（原始标签、modality、分析器分数）：Sine wave 0.4431、Speech 0.1944、Busy signal 0.1393、Dial tone 0.1278、White noise 0.0340（均 `audio_event`）。与阶段 0B raw 记录的标签集合/排序一致，分数数值有差异（HF 快照/处理器/解码路径差异，本记录以本次实跑为准，不作校准/质量阈值）。
- CPU 回退记录（28/28 checks，`ok:true`，最终合并后重跑）：实际 `runtimeObserved:'cpu'`；timings open 180ms / 首次标签读取 6700ms / 标签命中检索 35ms / 重跑 6890ms；RSS 峰值 425.1 MiB；标签：Sine wave 0.4787、Speech 0.1756、Busy signal 0.1420、Dial tone 0.1151、White noise 0.0304。
- 验收检查覆盖：fixture SHA/大小、运行时/ORT 版本、模型快照存在、受控 analyzer 配置、`media_open` 轻量（无标签证据/覆盖）、`media_read(modalities:['audio_event','music'], confirm:true)` 产出 `window=[0,10240)` 的窗口级标签证据（payload 标记、rawLabel、runtime、paramsHash、samplingPlanId、analyzer 版本/模型）、每窗一 plan 且不含模型输出、`audio_event`+`music` 两条 sampled 覆盖 full/无缺口、标签检索命中（同 evidenceId、inferred/summary_or_inference）、覆盖完整时无命中措辞、显式 `rerunTagAnalysis` 仅追加新 evidence/plan（旧 evidence 仍在，计数翻倍）、音乐领域 work/recording/link/export（标签只在 fragment observation，work 无自动属性）。
- 真机验收只经 `MediaService` + 真实 `createFfprobeProbe` + 真实 AST 单窗推理；不是干净 DSH GUI profile 验收（宿主工具接缝由离线 `tags-host.test.mjs` 与既有 #19–#26 真实验收脚本覆盖）。模型/运行时目录、fixture 绝对路径与临时 dataDir 不写入 JSON 报告。

## 限制与未做事项（诚实记录）

- **运行时/模型分发**：本票没有把 `@huggingface/transformers@4.3.2`/`onnxruntime-node@1.30.0` 及完整 HF 快照加入 `package.json` 依赖或自动下载；生产启用需要受控环境提供模块目录（`DSH_MEDIA_TAG_MODULE_PATH`）和完整缓存布局（`DSH_MEDIA_TAG_MODELS_DIR`），或注入自有 `MediaTagAnalyzer`。#26 清单目前只固定下载单个 onnx 文件，缺少 config/preprocessor/tokenizer，单独下载不足以运行真实适配器；这留给后续运行时/配置页供给工作，本票不伪造“已打包可运行”。缺任一条件时 `tagAnalyzer` 未配置、标签覆盖 unknown，语音与词法检索正常。
- **DirectML 设备选择**：`auto` 在 Windows 默认尝试显式 DML `deviceId:1`（阶段 0B 在本机核实是 RTX 4060 独显），可经 `DSH_MEDIA_TAG_DML_DEVICE_ID` 覆盖；没有自动枚举 DXGI 适配器名称来选独显，错误设备可能变慢/失败后才回落 CPU。`--cpu` 或 `DSH_MEDIA_TAG_DEVICE=cpu` 可显式走 CPU。DML/CPU 得分不是逐位一致（见两记录），不能在同一向量缓存混用（本票未实现 embedding 检索）。
- **调度与取消粒度**：标签分析是同步有界的人机调用路径（不写 job 表、不可后台轮询/续跑），按 per-media 队列串行；跨媒体并发或标签器/语音 GPU 并发没有跨分析器的全局 GPU 准入；真实适配器 `resource:'auto'` 不参与 `resource:'gpu'` 的 VRAM 预检，靠内部 CPU 回退保证可用性。硬超时/取消在解码和窗口之间有界检查，但单次原生推理不能中途抢占；超大 `confirm:true` 标签窗口集可能长时间占用调用（受 `tagMaxDurationMsPerRequest`/`tagMaxWindowsPerRequest` 上限约束）。
- **质量**：AST 是固定 10.24s clip-level 分类器，不是强监督事件检测；只验证固定合成样本上的标签合理性（speech/tone/noise/silence 可分辨），不验证真实音乐曲风/乐器/歌词/噪声鲁棒性/精确时间定位。分数是分析器输出（softmax/zero-shot score），未经校准，不应当作概率或作品属性。CLAP 仅提供显式可选零样本工厂，本记录未运行 CLAP；`MUQ-JEV`/`MT3`/`MERT`/`MuQ` 等未默认启用。
- **标签检索**：同转写 FTS 使用确定性词法分词/评分；合并 #25 后标签原始文本也在可选本地 embedding 索引文档内，`mode:'hybrid'|'semantic'` 可对标签做语义/混合排序（真实 embedding 适配器仍需受控运行时/模型快照，缺省显式降级 lexical）。结构化 `label`/模态过滤在 lexical 评分与 semantic 余弦之前应用，三种模式都只返回结构化子集；新增 `tags.test.mjs` 用假 embedding 适配器验证 `retrieval.lexicalCandidates`/`semanticCandidates`、标签命中 excerpt/modality/kind/textType/score，以及无命中覆盖措辞。`speakerId` 已由 #23 实现（只匹配 assigned/无冲突 transcript），`embedding` 模态过滤仍诚实 `MEDIA_NOT_IMPLEMENTED`。默认搜索范围只在已有标签覆盖/证据时加入标签模态；未分析过标签的媒体默认范围仍仅 speech（要查标签覆盖缺口请显式传 `audio_event`/`music` 或先用 `media_read` 请求标签）。
- **音乐领域**：只做契约/显式登记/导出与派生片段观察，不自动识别作品/录音版本、不做作品级消歧、不做自动链接；`deleteMedia` 级联删除录音—媒体链接与媒体派生证据，但显式已登记的作品/录音实体保留。没有 memory bridge 写入；`exportMusicDomain` 的 notes 只有说明文字，不包含任何账本写操作。
- **历史/合并**：已合并当前 `feat/dsh-copilot-media-v1` tip（`75637c7`，含 #22 media_inspect、#23 speakers/alignment、#25 semantic embedding）。冲突仅在共享的 contracts/store/service/tools/index/README/locale/client/tests：保留所有功能与测试；schema 统一为 v5（v3 = #22 inspect/采样计划扩展 + FTS；v4 = #24 音乐领域表 + #23 diarization jobs；v5 = #25 embedding 索引表）；`sampling_plans` 公共 DTO 统一承载 inspect 与标签行；features 为 `inspect:true, tags:<configured>, speakerDiarization:<configured>`，capabilities 同时含 `frameInspection`、`soundMusicLabels`、`semanticSearch`；标签/模态/说话人结构化过滤先于三种检索模式的评分/余弦排序（`tags.test.mjs` 假 embedding 适配器覆盖）。合并后 99/99 tests 通过，且两份真机标签记录重跑仍 28/28。测试基线中的 schema version/feature 列表/builder 版本断言随最终合并更新为 v5/builder 2。

## 结论

#24 的声音/音乐标签分析、采样计划覆盖、不可变标签证据、标签/模态检索、降级、音乐三层契约与真机固定样本验收已完成；真实重型运行时不在包内强装/默认下载，标签模型/运行时缺失是明确、可诊断、不影响转写与词法检索的降级状态。
