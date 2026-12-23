# 工单 #22 实现说明：media_inspect（帧采样、裁剪、图像能力门控与请求—交付）

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：已实现；合并 #21 集成 tip 后自动测试 75/75 通过；真实 DSH 干净 profile 验收 31/31 通过（2026-12-22，DSH 0.3.0-rc.4 / Electron 44 / Node 24.22.3；shell Node v26.14.0；ffmpeg/ffprobe 9.0.1）
- 对应：GitHub #22；父规格 #16（dsh-copilot-media v1）；阻塞 #20。
- 工作分支：`ticket-22-media-inspect`（worktree `.agents/worktrees/media-integration-v1/.agents/worktrees/ticket-22-media-inspect`）
- 真实验收证据：[`ticket-22-media-inspect-evidence.json`](./ticket-22-media-inspect-evidence.json)（31 checks，0 failures，`privacy.contentFree: true`）
- 自动测试：`node --test packages/media/test/*.test.mjs` → tests 75 / pass 75 / fail 0（含 8 项 `inspect.test.mjs` 主接缝测试、3 项 `inspect-host.test.mjs` 宿主接线测试与真实 ffmpeg 小视频夹具）。

## 完成范围

| 能力 | 状态 |
| --- | --- |
| `media_inspect` 参数校验：media_id、左闭右开 start/end、modalities（frames/audio，默认 frames）、fps、resolution/size、源像素 crop | 完成 |
| 稳定安全错误：非法/越界参数 `MEDIA_INVALID_INPUT`；超出帧数/单帧像素/总像素/时长/音频时长预算 `MEDIA_BUDGET_EXCEEDED`；不泄露路径/内容 | 完成 |
| 每次有效 inspect 持久化采样计划：window、fps、目标尺寸、crop、预算、reason、executed、paramsHash；仅缓存复用时引用原计划不新增 plan | 完成 |
| 实际帧证据：`visual/frame` point 证据（`at.ms`、真实流 `at.pts`、frameIndex、analyzer/runId/paramsHash、payload.samplingPlanId、artifact 元数据）；不可变、经公共 `getEvidence` 可读 | 完成 |
| 真实时间映射：ffprobe 读取实际帧 PTS；用保留的 stream timebase/startPts/originMs 映射到规范时间轴；VFR 不再用帧号/平均 FPS 推算；右开边界帧不交付 | 完成 |
| 真实 ffmpeg 抽取：ffprobe 帧清单 → 按采样目标选真实帧 → `select` 精确 PTS → 先 crop（源像素）再 scale → JPEG；从字节验证实际尺寸（JPEG/PNG）；绝对路径 + argv 数组 + `windowsHide` + `shell:false` | 完成 |
| 图像能力门控：仅宿主经 `ctx.llm.resolveModelInfo` 报告当前会话模型 inputModalities 含 image（supported）时 extract；unsupported/unknown 不解码、不返回图像/占位，只返回明确纯文字降级与 coverage unknown；不调用替代视觉/OCR 模型 | 完成 |
| 宿主图像内容块：工具层把交付帧经 `ctx.attachments.saveImages` 保存为宿主附件，canonical 值附 `hostImage` 引用，`render` 为每帧输出含规范时间+PTS+evidenceId 的 caption 文本块后紧跟 `{type:'image', attachment}`；域结果不含 base64/路径 | 完成 |
| requested vs delivered：区间、模态、FPS、实际尺寸/裁剪；`delivered.frames`/`delivered.audio`/`delivered.intervals` 只来自本次实际交付；缺失（missing）、截断、失败、图像能力降级、未配置分析器进 `missing` 并标 `coverageUnknown` | 完成 |
| 帧缓存持久化：`<dataDir>/cache/inspect/frames/<sha256(mediaId)>/<artifactId>.jpg|png` + SQLite `media_inspect_frames` 元数据；相同参数（含服务重开后）复用，`reused`/`reusedFromRequestId`/逐帧 `reused` 标注，不追加证据/覆盖；改参数从原媒体重抽并生成新 evidenceId | 完成 |
| 音频模态：只返回范围重叠的本地文字证据（speech transcript、audio_event 等标签文本），不返回原始音频/图像/二进制块；可为未覆盖窗口触发有界本地重听/重转写（范围上限与 speech 既有确认/预算/后台机制复用）；无本地分析器时 `audio_not_configured` 文字降级 | 完成 |
| 预算/超时/取消传播：宿主 AbortSignal/超时进入 extractor；超时/取消杀进程树并清理临时目录；`service.close()` 中止在途 inspect、等待清理、关闭 store、释放 adapter；删除媒体级联清理帧缓存文件，不动原媒体 | 完成 |
| `media_inspect` 工具 schema/render/结构化错误/并发声明（false）/README/locale 文案 | 完成 |
| 真实 DSH 干净 profile 验收：真实宿主模型路由门控、真实 ffmpeg 抽帧/裁剪/缩放、缓存复用、改参数新证据、采样计划、请求记录、audio 文本降级 | 完成（31/31） |
| `media_search` | 仍为结构化 `MEDIA_NOT_IMPLEMENTED`（留给 #21，不在本票范围） |

## 主要文件与契约

- `packages/media/src/inspect.ts`（新）：`createFfmpegFrameExtractor` 生产适配器；`planFrameTargets`、`parseFfprobeFrameFacts`、`selectInspectFrames`、`buildInspectFfmpegArgs`、`parseShowinfoPts`、`readImageDimensions` 纯函数；临时目录 `finally` 清理；超时/取消通过 `runToolProcess` 杀进程树。
- `packages/media/src/contracts.ts`：新增 inspect 配置（默认硬预算）、`MediaInspectRequested`/`MediaInspectDelivered`/`MediaInspectDeliveredFrame`/`MediaInspectAudioItem`/`MediaInspectMissing`/`MediaInspectResult`、`MediaSamplingPlan`、`MediaInspectRequestRecord`（`MediaRequestRecord` 联合读/检查记录）、`MediaFrameExtractor` 接缝；`MediaServiceFeatures.inspect = true`，`capabilities.frameInspection: boolean`。
- `packages/media/src/store.ts`：schema v3 迁移（`sampling_plans` 增 `modality`/`executed`/`request_id` 与索引；新增 `media_inspect_frames` 表）；`commitInspect` 单事务写入 plan/evidence/coverage/frame rows/request；`listSamplingPlans`/`listInspectFramesByKey`/`getInspectFrameByEvidence`/`findLatestRequest`。
- `packages/media/src/service.ts`：`inspectMedia` 主实现、`listSamplingPlans`、`getInspectFrameImage`（仅供薄工具层取宿主附件字节的公共接缝，不暴露路径）、`inspectFrameFromRow`/`samplingPlanDto`；`close()` 与 `deleteMedia()` 的缓存清理；请求记录解析兼容 read/inspect。
- `packages/media/src/tools.ts`：`INSPECT_SUCCESS_SCHEMA`、`renderInspect`（文本 + 逐帧 image 块；audio 仅文本）、`MediaToolHost.publishInspectImages` 接缝；`media_inspect` 不再 unimplemented，`isConcurrencySafe:false`。
- `packages/media/src/index.ts`：默认装配 `createFfmpegFrameExtractor()`；`publishInspectImages` 经 `ctx.attachments.saveImages` 写宿主附件；缺少附件服务时把图像能力降级为 unknown，避免声称交付图像。
- `packages/media/src/models.ts` / `client.js`：`frameInspection:true` 与能力文案；`MEDIA_MODEL_NOT_READY_MESSAGE` 更新。
- `packages/media/test-support/inspect-fixtures.mjs`（新）：确定性小 PNG 编码器与假帧抽取器；`harness.mjs` 的假 attachments 增加 `saveImages`。
- 测试：`test/inspect.test.mjs`（8 项）与 `test/inspect-host.test.mjs`（3 项）；既有测试更新 schema v3 / inspect 已实现 / capabilities。
- 真实验收脚本：`eval/ticket-22-media-inspect.mjs` + 验证-only `eval/support/t22-probe-plugin/`（不随产品打包）。

## 关键行为细节

- **帧规划**：`planFrameTargets(range, fps, maxFrames)` = `startMs + round(k*1000/fps)` 且 `< endMs`；计划目标数 `ceil(durationMs*fps/1000)` 必须先过 `inspectMaxFrames`、`inspectMaxFramePixels`、`inspectMaxTotalPixels`、`inspectMaxDurationMs`；超限在解码前拒绝并记录 failed/budget_exceeded 请求（`coverageUnknown:true`，delivered=null）。参数非法/越界不写记录。
- **默认抽帧预算**（可配置、非永久承诺）：`inspectDefaultFps=1`、`inspectMaxFrames=8`（配置上限 24）、`inspectMaxDurationMs=30000`、`inspectMaxFramePixels=2073600`、`inspectMaxTotalPixels=16588800`、`inspectMaxFrameBytes=2000000`、`inspectAudioMaxDurationMs=15000`、`inspectTimeoutMs=45000`、`MEDIA_INSPECT_MAX_FPS=30`。超过单帧字节/像素的抽取帧会被丢弃并写 missing，不写证据/覆盖。
- **裁剪/缩放的顺序与校验**：`crop` 是源像素矩形，必须 `x>=0,y>=0,width>=1,height>=1` 且 `x+width<=sourceWidth, y+height<=sourceHeight`；`resolution`（`WxH`）与 `size`（`Np`，高度 N、宽度按 crop 后宽高比取整）二选一，两者同时给出为 `MEDIA_INVALID_INPUT`。ffmpeg filter 先 `crop=w:h:x:y` 再 `scale=targetW:targetH`。
- **真实 PTS 与 VFR**：ffprobe `-show_frames` 的 `pts`（缺失时仅回退 `best_effort_timestamp`）经 `mapStreamPtsToCanonicalMs(stream, pts)` 映射；frame evidence 的 `at.ms` 与 `at.pts` 独立保留。ffmpeg `select='eq(pts\,N)+...'` 精确选已选帧，`showinfo` 的实际 pts 与选定 pts 必须命中；不会用 `k/fps` 或 frameIndex/平均 FPS 生成交付时间。右开边界外的帧与额外帧会被丢弃并记说明。
- **图像路由**：`MediaOperationOptions.imageCapability` 由薄工具层经 `host.resolveImageCapability` → `ctx.llm.resolveModelInfo(provider, model)` 的 `inputModalities` 解析（仅 `'image'` 且数组存在 = supported；数组缺失/抛错 = unknown；无 image = unsupported）。host adapter 在 `ctx.attachments.saveImages` 不可用时进一步返回 unknown。用户文本不参与判断。非 supported 时在 service 层即跳过 extractor，不产生任何帧 evidence/coverage。
- **只计实际交付**：只有通过 PTS/范围/尺寸/字节/像素校验并成功写入的帧才写 `visual/frame` 证据与 `sampled` coverage（每帧 `[atMs, atMs+1)`）。missing/truncated/失败/extraction 抛错时相应范围保持 coverage unknown（抛错则无新增证据/覆盖）；`audio` 的 delivered coverage 来自已有本地 speech/audio_event 覆盖且确实在结果返回的文本证据/覆盖目录；`audioTruncated`（固定 20 条 / 4000 字符上限）会追加 missing 并 coverage unknown。
- **缓存与身份**：帧缓存键 = 内容哈希 + streamId + 窗口 + fps + 目标宽高 + crop + extractor id/version + 预算相关限制 + schema 版本；evidenceId/artifactId/planId 每次实际抽取新生成；同一请求在 SQLite `media_requests` 以 normalized requested（含 imageCapability）哈希查找，缓存命中标 reused 且不追加证据/覆盖；plan 复用一并保留原 planId。音频复用走现有 speech 覆盖/幂等任务，不重复转写。
- **音频安全**：`media_inspect` audio 通过 `maybeAnalyzeSpeech`（`confirm:true`，但受 `inspectAudioMaxDurationMs` 硬上限）触发该范围未覆盖窗口的本地转写；不返回 raw audio/image 块；分析器未配置时返回 `status:'gap'`（仅有结构 label 时 `partial`）、`analysis.status:'not_configured'` 与 missing `audio_not_configured`；不接云端/不静默换模型。
- **清理**：每次抽取 mkdtemp 在 `dataDir/cache/inspect/tmp/run-*`，`finally` 递归删；`runToolProcess` 超时/取消用 `taskkill /T /F`（或 POSIX kill）清进程树；`close()` 中止并等待在途 inspect（5s 兜底）后关 store、删 tmp；`deleteMedia()` 同时删帧缓存目录（按 mediaId 的 SHA-256 分目录，无路径注入）。
- **不泄露**：域结果、采样计划、证据 payload、工具文本/render 与错误均不含原媒体路径；`getInspectFrameImage` 是 Host 内部字节读取接缝，返回类型/字节/宽高，不含文件名/路径；`hostImage` 仅宿主附件引用。

## 自动测试命令与结果（2026-12-22）

```sh
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json           # build OK
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json --noEmit # OK
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit                # root OK
node --test packages/media/test/*.test.mjs                                    # tests 75 / pass 75 / fail 0
node packages/media/eval/ticket-22-media-inspect.mjs --report docs/implementation/media/ticket-22-media-inspect-evidence.json # 31/31 PASS
```

新测试均为公共主接缝 `MediaService` 或 `apply(ctx, config)` 宿主接线；真实 ffmpeg 测试在临时目录用 ffmpeg 生成 1.6s `testsrc2` 320x180@10fps + sine AAC 小视频（无网络/无模型推理），验证真实抽取 2 帧、crop 后 scale 为 80x45、实际 PTS 映射、evidence payload/plan、缓存复用以及 1ms 超时后临时目录为空。另用假帧抽取器覆盖 VFR/非零 startPts 的 timebase 映射、局部失败、取消、unload、图像能力三态与音频降级。

## 真实 DSH 干净 profile 验收（2026-12-22）

命令：`node packages/media/eval/ticket-22-media-inspect.mjs --report docs/implementation/media/ticket-22-media-inspect-evidence.json`

- 隔离 home：`C:\Users\ellio\.dsh\media-acceptance\ticket-22-media-inspect`（仅允许该目录；结果 JSON 不含 home/路径/token，`privacy.contentFree: true`）。
- 夹具：脚本用 ffmpeg 9.0.1 在隔离目录生成确定性 1.6s `testsrc2` 320x180@10fps H.264 + 440Hz sine AAC 视频（73,675 bytes，sha256 `762a525c...d327f`）；没有下载模型/权重或调用模型推理（只通过真实 Host `ctx.llm.resolveModelInfo` 读取路由能力，不发起模型请求）。
- **真实宿主路由**：clean profile 的 live Session（agentPreset standard）经 probe 读取 `session.requestHeader()` → `{provider:'deepseek-official', model:'deepseek-flash'}`，真实 `ctx.llm.resolveModelInfo` 返回 `inputModalities:['text','image']` → capability `supported`（记录在 evidence JSON 的 `realHostRouting`）。
- 工具面：真实 `ctx.tools.getAll()` 恰好五个 media 工具，host 均 independent，仅 `media_search` 并发安全=true；`ctx.copilotMedia` ready=true、schemaVersion=3、features.inspect=true；Settings status capabilities.frameInspection=true；boot HTML 含 dsh-copilot-media 客户端模块。
- 真实 live Agent 工具调用（经 `ctx.tools.execute`）：`media_open` 真实小视频 → video+audio 流；**`media_inspect` frames `[300,1300)` fps=2、crop `(40,20,160,90)`、resolution `80x45` → result.imageCapability='supported'、imageDelivery='images'、2 帧 `atMs=[300,800]`、`pts=[3072,8192]`、真实 host `ImageBlock` 2 个（attachment 引用）且每个图片前 caption 含 evidenceId+atMs+pts；image block attachment 与 result frame.hostImage 一致；status ok、coverageUnknown=false、无路径泄漏。**
- 相同工具请求重复：reused=true、reusedFromRequestId 存在、2 帧逐帧 reused=true 且 evidenceId 相同、2 个 image blocks 仍返回（宿主附件引用）、无新解码/证据。
- 真实 ffmpeg 抽取（经公共 `MediaService.inspectMedia`，capability 显式 supported，仅绕过宿主路由本身用于独立抽取验证）：`[0,1200)` fps=1、crop 全幅、resolution `160x90` → 2 帧 JPEG `atMs=[0,1000]`、`pts=[0,10240]`、160x90；evidence/coverage 计数增加，未产生 speech task；重复同请求 reused=true 且计数不增；改参数 `endMs=600,fps=2` → reused=false、2 个新 evidenceId、计数增加。
- 采样计划 probe：3 个帧 plan（含 tool 的 80x45/fps2/`[300,1300)` 与 direct 的 160x90/fps1/`[0,1200)`）；plan 含 window/fps/width/height/crop/budget/reason/executed/paramsHash；请求记录含 requested+delivered 规范化、5 条 inspect 记录（delivered/reused 标注正确）。
- 音频 modality：`media_inspect` audio `[0,800)` → analysis.status='not_configured'、imageDelivery='not_requested'、0 帧、0 image blocks、content 全为 text、audio 仅本地文字证据（speech/audio_event/music label 文本）、missing `audio_not_configured`、coverageUnknown=true、render 说明无本地 speech 分析器且不返回原始音频；重复请求 reused=true、仍全文本。
- 清理：Host 停止后 inspect 临时目录条目 0、ffmpeg/ffprobe 进程数与运行前相同（0→0）、host 已退出；原始夹具保留在隔离目录供审阅。

## 已知限制与留给后续工单

- `media_search` 仍未实现（#21）；本票未添加第六个工具、未写 memory、未改系统提示。
- 每次 `media_inspect` frames 只采样第一个/default video stream；若存在其他 video stream，它们会写入 missing（`other_video_stream_not_inspected`）并使 coverageUnknown=true。视频没有已知宽高时不做抽帧（missing `no_stream`）。
- 多音频流时音频 plan 的 `streamId` 为 null（覆盖所有 audio 流），文字证据仍逐条带各自 streamId；音频重听复用现有 speech analyzer（仅本地 Whisper 路线），本票未新增声音标签/音乐分类模型；未配置时只返回已有结构 audio_activity label 文本并明确 speech 覆盖 unknown。
- `media_inspect` audio 以显式调用作为该有界范围的重听请求（`confirm:true` 传给既有 speech 规划），但硬上限 `inspectAudioMaxDurationMs=15000` 仍不可绕过；若取消/超时/预算失败按既有 speech 任务语义保留部分覆盖并返回 coverage unknown。超过 15s 的 audio inspect 需后续拆分窗口或显式更高配置。
- 缓存命中后 Host 工具层仍会把同一帧再次交给 `ctx.attachments.saveImages` 生成宿主 image refs（真实 DSH 附件存储按内容校验/去重；域层不再解码、不新增 evidence/coverage）。帧缓存持久元数据在 SQLite，图像字节在插件 cache 目录；`deleteMedia` 清理缓存目录，TTL/手动清理尚未扩展。
- `frameIndex` 在真实 ffprobe 窗口读取中为 null（未做全片帧计数；已保留真实 `pts` 与 canonical `atMs`）；`payload` 记录 samplingPlanId/artifactId/mediaType/width/height/byteLength/sha256/fps/crop。
- 真实验收覆盖了一个短确定性合成视频与 clean profile 默认 `deepseek-flash` 路由（inputModalities 含 image），不是长时/VFR/多说话人/真实会议基准；VFR/非零 startPts 语义由离线假抽取器测试与真实 PTS probe/showinfo 单测覆盖。真实模型回答质量不在本票范围（验收不调用模型推理）。
