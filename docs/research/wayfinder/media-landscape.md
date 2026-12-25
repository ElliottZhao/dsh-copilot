# Media 头部同类项目/产品能力盘点与差距候选

- 研究票：#119（wayfinder 地图 #113）
- 日期 / 全部来源访问日期：2026-12-25（Asia/Shanghai）
- 分支：research/media-landscape（基于 main 3bbf0a0，独立 worktree）
- 范围：dsh-copilot-media 的“用户可见功能与质量属性”对照 13 个头部同类项目/产品。只陈述事实与候选，不做“做 / 暂缓 / 不做”的取舍。
- 口径：仓库现状以 2026-12-25 的 main 3bbf0a0 + 最新验收文档（docs/acceptance/，尤其是 Round 4）为准；docs/research、docs/design、docs/implementation 的迁移前材料只作历史线索，不作现状。竞品事实只用官方文档 / README / 产品页面，并逐条链接。所有链接访问日期均为 2026-12-25。

## 0. 结论速读

- 我们真正的强项是**证据账本 + 覆盖声明 + 安全边界**：每个观测定位到流与时间区间、带 evidence id 与 provenance；未分析的区间明确 coverage unknown；标签标 window-level 且 confidenceCalibrated=false；不可信媒体文本统一转义；图像出站默认 fail-closed；来源只用当轮用户提供的本地路径/DSH 附件。这些在本次扫描的 13 个产品文档中很少被同等明确地声明（只能说明“文档未强调”，不能反推产品内部没有）。
- 对照 13 个产品（N=13，只数官方文档明示“具备”的项目），我们**没有**且不在途的普遍性最高候选 GAP 是：实时/流式转写与会议内录（9/13）、跨媒体库检索/知识管理（7/13）、字幕编辑/导出 SRT/VTT（6/13）、URL/在线媒体/云存储导入（5/13）、翻译/双语字幕（5/13）、带时间码的回看/时间线 UI（5/13）、完整的跨模态语义检索（5/13，我们仅有文本通道）、片段裁剪/导出（4/13）、词级时间戳/强制对齐（4/13）。
- 已由 #55–#66 在途覆盖、因此**不算新候选**的：默认侦察概览与结构化观察（#55/#57/#58/#59/#63）、ocr_text/subtitle_text 观察类型（#63）、分层采样/预算/关键帧（#58）、读取授权归位（#56）、队列/配额/取消（#60/#61）、清理保留（#62）、设置开关（#64）、宿主发布门（#65）、E13 验收（#66）。仓库 main 上**没有**这些实现：只有 packages/contracts 的 Reconnaissance 接口骨架与 worker v7 schema 的预留表。
- 最明显的**质量**候选：开箱可用性（无随包模型；tags/embedding/speakers/diarization 只有宿主显式注入 hostInfer 端口时才可用，默认 MEDIA_NOT_INSTALLED / 降级 lexical）；内置推理只有 Whisper（无内置 ONNX/sherpa/CLAP/GPU-VRAM 监督适配器）；说话人/标签走 host.infer 的 LLM “complete/classify” 而非本地声学模型（验收记录自认“非声学听音”）；性能证据只有同机 tiny-2s 微基准；无内置 UI 时间线；README 的“已知能力缺口”把已落地的 Whisper / host.infer 能力写成“尚不可用”（文档漂移）；生产签名证书缺位。

## 1. 头部项目名单与入选理由（13 个）

名单按“方向代表性 + 官方一手资料可得性”选取，**不是市场份额排名**。混合开源 / 商业、本地优先 / 云端 API。

| 代号 | 项目 | 一句话定位 | 方向 / 入选理由 | 一手入口（访问 2026-12-25） |
|---|---|---|---|---|
| WX | WhisperX | 带词级时间戳、强制对齐与说话人分离的开源 Whisper 推理管线 | 本地转写 / 对齐；对齐与 diarization 的代表 OSS 实现 | https://github.com/m-bain/whisperx |
| BZ | Buzz | 离线桌面转写 / 翻译应用（GUI + CLI + 插件） | 本地优先桌面转写 / 字幕导出 / 实时麦克风 | https://github.com/chidiwilliams/buzz |
| MW | MacWhisper | 商业 macOS 本地转写与 AI 编辑应用 | 商业桌面、本地模型、会议/App 音频、摘要/翻译 | https://www.macwhisper.com/ |
| SE | Subtitle Edit | 开源跨平台字幕编辑器（波形/视频预览/音频转文字/OCR/翻译） | 字幕与硬字幕工作流、时间同步的头部工具 | https://subtitleedit.github.io/subtitleedit/overview.html |
| OT | Otter.ai | 云端 AI 会议记录 / 转写与协作平台 | 会议转写、说话人、摘要/行动项、可回放 | https://otter.ai/ ; https://otter.ai/features |
| GR | Granola | 本地采集音频、云端转写与 AI 增强的会议记事本 | 本地优先采集 / 会议知识管理 | https://www.granola.ai/ ; https://docs.granola.ai/help-center/taking-notes/transcription |
| DS | Descript | 以文本为核心的音视频编辑与转写平台 | 转写→编辑/字幕/剪辑，搜索与视觉检索 | https://www.descript.com/features |
| DG | Deepgram | 商业语音识别 API（流式/预录、diarization、摘要） | 云端 STT API 的能力基线 | https://developers.deepgram.com/docs/stt-streaming-feature-overview |
| TL | TwelveLabs | 视频理解云平台（Marengo 嵌入 / Pegasus 生成 / 搜索） | 音视频跨模态理解与检索 API | https://docs.twelvelabs.io/docs/guides/search |
| GV | Google Cloud Video Intelligence API | 云端视频标注：镜头、标签、语音、文字、物体等 | 云端视频结构 / 镜头切分 / OCR 基线 | https://docs.cloud.google.com/video-intelligence/docs/features |
| VD | VideoDB | 面向 Agent 的视频数据基础设施（索引/搜索/剪片段/直播） | 视频原生检索 / 片段化 / 实时 | https://docs.videodb.io/ |
| SP | Screenpipe | 本地持续录制屏幕与音频、可搜索的“工作记忆” | 本地优先持续采集、OCR、转写、Agent 接口 | https://github.com/screenpipe/screenpipe |
| IM | Immich | 自托管照片/视频库，CLIP 语义搜索与人脸识别 | 媒体知识管理与跨库语义检索 | https://docs.immich.app/features/searching/ |

## 2. 基线：dsh-copilot-media 当前是什么（main 3bbf0a0，2026-12-25）

### 2.1 当前已落地能力（源码 + 最新验收）

| 方面 | 当前状态 | 仓库证据 |
|---|---|---|
| 工具面 | 固定五个 Host-only 工具：media_open / media_overview / media_search / media_read / media_inspect；无第六个工具 | [tools.ts](../../../packages/media/src/tools.ts)（L413–734）；[packages/media/README.md](../../../packages/media/README.md) |
| 来源与授权 | 只接受**当前 turn** 用户直接给出的本地路径或 DSH 附件；worker 以 host-issued inputs 校验并返回 MEDIA_SOURCE_UNAUTHORIZED。读/检索/抽帧目前只按 mediaId 访问，跨会话读取边界依赖在途 #56 | [tools.ts](../../../packages/media/src/tools.ts) media_open；[media/mod.rs](../../../crates/dsh-copilot-media-worker/src/media/mod.rs) L256–263 |
| 轻结构分析 | ffprobe/ffmpeg light：silencedetect、scene cuts；证据/覆盖落库、任务生命周期与恢复/取消 | [round4-w3](../../acceptance/spec-67-round4-w3.md)；[media-admin.md](../../acceptance/spec-67-followup-media-admin.md) |
| 本地转写 | worker 内 Whisper.cpp 适配器：ffmpeg 提 16k mono → whisper-cli；不可变 transcript 证据 + coverage + analysis run；同参数 inspect audio / admin analyze 共享 completed-run 缓存；超时/取消/预算；由 DSH_MEDIA_WHISPER_CLI/MODEL 环境或已选 pinned runtime 解析。**无随包模型** | [g-media-infer](../../acceptance/spec-67-followup-g-media-infer.md)；[g2-media-speech-admin](../../acceptance/spec-67-followup-g2-media-speech-admin.md)；[round4-w5](../../acceptance/spec-67-round4-dsh-acceptance.md) 真实 Whisper smoke |
| 检索 | 时间区间、modality、匿名 speakerId、label 过滤；level = lexical / hybrid / semantic；transcript + sound/music label 的 FTS5；可选 embedding 需要宿主 host.infer 的 embed 操作；无 visual/OCR/声学 embedding 索引；hybrid 默认 minCosine 0.3 等；命中上限 20、maxChars ≤4000 | [tools.ts](../../../packages/media/src/tools.ts) media_search；[media-search index scope](../../../crates/dsh-copilot-media-worker/src/media/search/index.rs) L15；[g3-host-infer](../../acceptance/spec-67-followup-g3-media-host-infer.md) |
| 抽帧 / 音频 inspect | frames 默认、audio 显式；fps≤30、单次最多 24 帧、像素/字节上限；crop/resolution/size；帧只经入站校验后作为 host image block 交付；默认 outbound fail-closed（operator 显式 opt-in 的 consent/license 策略才允许） | [tools.ts](../../../packages/media/src/tools.ts) media_inspect；[media/mod.rs](../../../crates/dsh-copilot-media-worker/src/media/mod.rs) L55–59；[packages/media/README.md](../../../packages/media/README.md) |
| 分析器 / 管理角色 | MediaAdministration：analyze（light / speech / tags / speakers / diarization）、index（search/embedding）、music（work/recording/link/export）、inspectDelivery、maintenance、runtime。tags 走 host.infer classify；speakers/diarization 走 host.infer complete（匿名 SPEAKER_NN + 对齐证据）；embedding rebuild / 查询 embedding 走 host.infer embed；**这些 host 操作默认未配置** | [round4-w3](../../acceptance/spec-67-round4-w3.md) §1.1–1.2；[g3-host-infer](../../acceptance/spec-67-followup-g3-media-host-infer.md) §1.3–1.4；[index.ts](../../../packages/media/src/index.ts) MediaRuntimeOptions.hostInfer（仅当宿主注入） |
| 运行时 / 模型 | pinned manifest、下载、校验、解压、硬件探测、tier、smoke、超时/取消；TTL 默认 30 天、hourly maintenance、batch 100；per-asset 帧缓存；consistency-check/repair；帧丢失重抽；幂等键；阶段进度事件（仅调用方带 jobId/onProgress 时） | [round4-w3](../../acceptance/spec-67-round4-w3.md) §1.3–1.6；[g2-media-speech-admin](../../acceptance/spec-67-followup-g2-media-speech-admin.md) §1.2–1.3 |
| 安全 / 信任 | 派生媒体文本一律 untrusted；renderer 对换行/控制字符转义；不返回原路径/base64；文件名/元数据不作内容；图像出站 fail-closed + operator opt-in 白名单；日志 content-free | [packages/media/README.md](../../../packages/media/README.md)；[g3-host-infer](../../acceptance/spec-67-followup-g3-media-host-infer.md) |
| 默认体验 | media_open 只做轻量探测：**不跑 ASR/重模型**；没有默认侦察；overview 返回结构/覆盖/任务，不给内容大意 | [tools.ts](../../../packages/media/src/tools.ts) media_open 描述；[ADR-0014](../../adr/0014-default-media-reconnaissance.md)（已接受、待实现） |
| 平台 / 打包 | 三平台 CI（ubuntu/macos/windows Node 24 build+load smoke、Node 22.18/24/26 load smoke）在较早 integration 树曾 7/7 全绿；最终 main CI 因 GitHub billing 阻塞后由用户明确放弃（waiver）；本机验证主要在 win32-x64；无生产签名证书（external waiver）；真实设置页 GUI 人工验收未做 | [round4-w7](../../acceptance/spec-67-round4-w7.md)；[round4-dsh-acceptance](../../acceptance/spec-67-round4-dsh-acceptance.md)；[final-acceptance](../../acceptance/spec-67-round4-final-acceptance.md) |

**文档漂移事实**：[packages/media/README.md](../../../packages/media/README.md) 的“已知能力缺口”仍写“whisper.cpp / sherpa-onnx / ONNX 标签/embedding 真实推理适配器尚未迁入”“speech/tags/speaker/embedding 分析仍不可用”“真实 DSH clean-profile 图像链路未复验”，与 Round 4 的 [round4-w3](../../acceptance/spec-67-round4-w3.md) / [round4-dsh-acceptance](../../acceptance/spec-67-round4-dsh-acceptance.md)（Whisper 真模型 smoke 成功、host.infer 真 provider 验收、真实 DSH 5 工具）不一致。[media-host-switch.md](../../architecture/media-host-switch.md) 也仍写 speakers/diarization MEDIA_NOT_IMPLEMENTED。本文以最新验收 + 源码为准，并把这种漂移列为质量候选。

### 2.2 在途：#55–#66（OPEN，全部 ready-for-agent，未合入 main）

2026-12-25 用 gh issue view 读标题与正文；全部 OPEN。源码侧 `grep recon` 只在 contracts 的 Reconnaissance 接口骨架（ensure/snapshot/cancel）与 v7 SQL 的预留表（media_recon_jobs / media_recon_snapshots，注释“reserved default-reconnaissance tables … #75 owns storage only”）中出现；worker server 与 TS 工具没有 recon 字段/开关/行为。

| Issue | 标题 | 在途承诺（一句话） |
|---|---|---|
| #55 | Spec: dsh-copilot-media — 默认媒体侦察 | 默认有界粗看粗听 → 一屏概览；定义观察类型、预算、安全、评测全集 |
| #56 | 读取授权归位：mediaId 不再当通行证 | 所有读/变更在 worker 数据层校验 host-resolved Actor + live grant；同 session 轮换可读，跨 session/fork 拒绝 |
| #57 | 最小侦察链路：显式请求，听 1 窗 + 看 1 帧 | recon:true 的 additive DTO / 状态 / 持久化；真实转写 + 帧 → reconnaissance |
| #58 | 分层采样与预算：3 窗 + 4 帧 + 量化上限/无语音回退 | 全时间轴分层：≤3 音频窗 ≤30s、≤4 帧、wall/字符等预算；无语音 AST 标签回退 |
| #59 | 打开即侦察：media_open 默认启动、短暂等待、media_overview 继续 | 新来源 open 自动启动（受 #65 发布门约束）；overview 复用同一 job |
| #60 | 独立侦察队列与配额 | 专用队列/计数账本，不占用户 speech 预算；每 turn/session 配额；幂等；多附件前 3 自动 |
| #61 | 可取消 + 打开成本护栏 | abort/close 取消 queued/running；全文件 hash/结构扫描计预算；decoded 上限 |
| #62 | 清理与保留：TTL、游标、host 图片副本 | 分页游标、recon 行/缓存/帧级联、host 图像附件按 ID 清理、来源变化失效 |
| #63 | 结果可审计：字幕/OCR 分开、画面来源、转义与输出上限 | 新 observation kinds（frame_observation、subtitle_text、ocr_text）、sourceStream、verification；字段级 provenance；统一转义与输出上限 |
| #64 | 设置开关与 opt-out | 可写 recon 开关立即生效并取消在途；单次 recon:false；host/session opt-out；优先级 |
| #65 | 宿主发布门：没有宿主保护就不默认开启 | taint/确认传播、provider 出口许可、数据层 grant 校验缺失时 effective reconEnabled=false |
| #66 | E13 金标与真实 DSH 验收 | 多场景金标 + 分开指标（groundedness、关注点 P/R、时间对齐、覆盖/拒答、成本、注入抵抗） |

这些能力在本文矩阵与候选清单中一律标为“在途 #55–#66”，**不算新候选**。

## 3. 能力矩阵（项目 × 能力，N=13）

图例：✓ = 官方文档/README 明示具备且可用（含云端服务）；◐ = 有条件 / 受限 / 仅部分；— = 本次查阅的官方文档未提到（**不代表不存在**）。最后一列“具备”只统计 ✓，◐ 单列；分母恒为 13。

| 能力 | WX | BZ | MW | SE | OT | GR | DS | DG | TL | GV | VD | SP | IM | 具备 ✓（N=13） | dsh-copilot-media 当前 |
|---|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|---|---|
| C1 本地/离线转写（不依赖厂商云） | ✓ | ✓ | ✓ | ✓ | — | — | — | ◐ | — | — | — | ✓ | — | WX,BZ,MW,SE,SP = 5/13；◐ DG | 已有（whisper.cpp；需模型/运行时，未随包） |
| C2 词级时间戳/强制对齐 | ✓ | ✓ | — | — | — | — | — | ✓ | — | — | ✓ | — | — | WX,BZ,DG,VD = 4/13 | 无（段级） |
| C3 说话人分离 / speaker labels | ✓ | ✓ | ✓ | — | ✓ | ✓ | ✓ | ✓ | — | — | — | ✓ | — | WX,BZ,MW,OT,GR,DS,DG,SP = 8/13 | 部分（host.infer complete；默认未配置） |
| C4 实时/流式转写，或会议/屏幕内录 | — | ✓ | ✓ | — | ✓ | ✓ | ✓ | ✓ | — | ✓ | ✓ | ✓ | — | BZ,MW,OT,GR,DS,DG,GV,VD,SP = 9/13 | 无 |
| C5 本地已录音频/视频文件导入 | ✓ | ✓ | ✓ | ✓ | ✓ | — | ✓ | ✓ | ✓ | ✓ | ✓ | — | ✓ | WX,BZ,MW,SE,OT,DS,DG,TL,GV,VD,IM = 11/13 | 已有 |
| C6 URL / 在线视频 / 云存储导入 | — | ✓ | ✓ | — | ◐ | — | — | — | ✓ | ✓ | ✓ | — | — | BZ,MW,TL,GV,VD = 5/13；◐ OT | 无（仅当前 turn 本地路径/DSH 附件） |
| C7 字幕编辑/导出 SRT、VTT | ✓ | ✓ | ✓ | ✓ | ✓ | — | ✓ | — | — | — | — | — | — | WX,BZ,MW,SE,OT,DS = 6/13 | 无 |
| C8 翻译/双语字幕 | — | ✓ | ✓ | ✓ | — | — | ✓ | — | — | — | ✓ | — | — | BZ,MW,SE,DS,VD = 5/13 | 无 |
| C9 画面 OCR/屏幕文字/硬字幕提取 | — | — | — | ✓ | — | — | — | — | ✓ | ✓ | — | ✓ | ✓ | SE,TL,GV,SP,IM = 5/13 | 无（**在途 #63**：ocr_text/subtitle_text 观察类型） |
| C10 镜头/场景分段、关键帧采样 | — | — | — | — | — | — | — | — | ✓ | ✓ | ✓ | — | — | TL,GV,VD = 3/13 | 部分（light scene cuts）+ **在途 #58** 分层采样 |
| C11 跨模态语义检索（文本/图像→时刻） | — | — | — | — | — | — | ✓ | — | ✓ | — | ✓ | ✓ | ✓ | DS,TL,VD,SP,IM = 5/13 | 部分（仅文本 FTS / 可选嵌入；需 host.infer） |
| C12 生成式摘要/问答/行动项 | — | ◐ | ✓ | — | ✓ | ✓ | ✓ | ✓ | ✓ | — | ✓ | — | — | MW,OT,GR,DS,DG,TL,VD = 7/13；◐ BZ | 无内置；默认侦察概览**在途 #57–#59/#63** |
| C13 带时间码的回看/时间线 UI | — | ✓ | — | ✓ | ✓ | — | ✓ | — | — | — | ✓ | ◐ | — | BZ,SE,OT,DS,VD = 5/13；◐ SP | 无 |
| C14 片段裁剪/导出 clips | — | — | — | ✓ | — | — | ✓ | — | ✓ | — | ✓ | — | — | SE,DS,TL,VD = 4/13 | 无 |
| C15 跨媒体库检索/知识管理 | — | — | — | — | ✓ | ✓ | ✓ | — | ✓ | — | ✓ | ✓ | ✓ | OT,GR,DS,TL,VD,SP,IM = 7/13 | 无（media_search 必须带 mediaId） |
| C16 音乐/声音事件等非语音声学理解 | — | — | — | — | — | — | — | — | ✓ | — | ✓ | — | — | TL,VD = 2/13 | 部分（host.infer classify；默认未配置） |
| C17 Agent 原生接口（API/SDK/MCP/CLI） | ◐ | ◐ | — | ◐ | ◐ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | GR,DS,DG,TL,GV,VD,SP,IM = 8/13；◐ WX,BZ,SE,OT | 已有（5 个 Host-only 工具 + worker RPC；无 MCP） |
| C18 本地模型/运行时管理与硬件加速 | ◐ | ✓ | ✓ | ◐ | — | — | — | — | — | — | — | — | ✓ | BZ,MW,IM = 3/13；◐ WX,SE | 已有（pinned manifest/档位/smoke；无内置 ONNX/sherpa；模型不随包） |

### 3.1 逐能力证据（普遍程度 + 我们状态）

> 下列链接全部为 2026-12-25 访问的官方页面；详情句子为短引。

**C1 本地/离线转写 — ✓ 5/13：WX,BZ,MW,SE,SP（DG ◐ 自托管）**；我们：已有（whisper.cpp，需模型/运行时）。
- WX https://github.com/m-bain/whisperx — faster-whisper 本地后端、CUDA/CPU 用法。
- BZ https://github.com/chidiwilliams/buzz — “Transcribe and translate audio offline on your computer”。
- MW https://www.macwhisper.com/ — “Process sensitive content locally without data ever leaving your Mac”。
- SE https://subtitleedit.github.io/subtitleedit/overview.html — Speech to Text 使用 Whisper、Qwen3 ASR、Crisp ASR 等本地/云端引擎；离线开源应用。
- SP https://github.com/screenpipe/screenpipe — “Local capture and search work offline after setup”。
- DG https://developers.deepgram.com/docs/stt-streaming-feature-overview — 文档导航含 Self-Hosted deployments（非桌面离线）。

**C2 词级时间戳/强制对齐 — ✓ 4/13：WX,BZ,DG,VD**；我们：无（whisper.cpp JSON offsets 是段级）。
- WX README — “Accurate word-level timestamps using wav2vec2 alignment”。
- BZ CLI 文档 https://chidiwilliams.github.io/buzz/docs/cli — “-w, --word-timestamps Generate word-level timestamps.”
- DG https://developers.deepgram.com/docs/diarization — “assigns a speaker to each word in the transcript.”
- VD https://raw.githubusercontent.com/video-db/videodb-python/main/README.md — “Segmenter.word - Word-level timestamps”。

**C3 说话人分离 / speaker labels — ✓ 8/13：WX,BZ,MW,OT,GR,DS,DG,SP**；我们：部分（host.infer complete，默认未配置）。
- WX — pyannote-audio diarization / speaker ID labels。
- BZ — “Speaker identification in transcribed media”。
- MW — “Speaker recognition”。
- OT https://otter.ai/features — “Speaker identification / Speaker name identification”。
- GR https://docs.granola.ai/help-center/taking-notes/speaker-attribution — speaker tags 使用 Meet/Zoom/Teams 显示名；不可用时 Me/Them，AI 也会从上下文推断；有明确限制（共享设备、重叠语音）。
- DS https://help.descript.com/script-editing/speaker-detection — 自动检测 distinct voices，最长 10 小时。
- DG https://developers.deepgram.com/docs/diarization — Diarize 为每个词分配 speaker。
- SP README — 捕获 “transcription, speakers”。

**C4 实时/流式转写，或会议/屏幕内录 — ✓ 9/13：BZ,MW,OT,GR,DS,DG,GV,VD,SP**；我们：无（仅已录制文件）。
- BZ — “Live realtime audio transcription from microphone”。
- MW — 后台转写 Zoom/Teams/Webex/Skype/Discord 通话；实时听写。
- OT https://otter.ai/ — “real-time transcription … automated summaries … action items”。
- GR https://docs.granola.ai/help-center/taking-notes/transcription — 实时采集麦克风与系统音频；**仅实时会议，不支持导入预录音频**。
- DS https://www.descript.com/features — 录屏、录自己、Rooms 远程录制。
- DG — 流式 STT feature overview。
- GV https://docs.cloud.google.com/video-intelligence/docs/features — Stream live video / live label detection 等。
- VD https://docs.videodb.io/ — files、live streams、cameras、screens；实时告警示例。
- SP — “Continuously record computer work locally”。

**C5 本地已录音视频/文件导入 — ✓ 11/13：WX,BZ,MW,SE,OT,DS,DG,TL,GV,VD,IM**；我们：已有。
- WX 用法 path/to/audio.wav；BZ “Transcribe audio and video files”；MW “Transcribe any file. Just drag and drop.”；SE “Open a video file”；OT features “Import pre-recorded audio/video files”；DS features 导入现有素材；DG pre-recorded audio 文档；TL “Upload and index your videos before you search them”；GV features 视频标注输入；VD “Upload or stream video”；IM 库内 photos and videos。
- 没有：GR（明确不支持导入预录文件）、SP（本次文档未见文件导入）。

**C6 URL / 在线视频 / 云存储导入 — ✓ 5/13：BZ,MW,TL,GV,VD（OT ◐）**；我们：无（只接受当前 turn 的本地路径/DSH 附件）。
- BZ “Youtube links”；MW “Transcribe YouTube videos”；TL search guide “Public video URLs up to 4 GB”；GV REST annotate 文档 “only Cloud Storage URIs are supported”；VD “works on files, live streams, cameras and screens”；OT features “Sync from Zoom and Dropbox”（◐ 非通用 URL）。
- 参考：https://docs.cloud.google.com/video-intelligence/docs/reference/rest/v1/videos/annotate

**C7 字幕编辑/导出 SRT、VTT — ✓ 6/13：WX,BZ,MW,SE,OT,DS**；我们：无。
- WX README 的 .srt 输出与 word timing 可视化；BZ “Export transcripts to TXT, SRT, and VTT”；MW “Export transcriptions as subtitles, documents, or structured text files”；SE 核心字幕编辑器；OT features “Export audio, text, and captions”；DS Captions。

**C8 翻译/双语字幕 — ✓ 5/13：BZ,MW,SE,DS,VD**；我们：无。
- BZ README “transcribes and translates audio offline”；MW “Translation / +100 languages”；SE “Translate subtitles automatically”；DS features “Translate video”；VD README “Translate transcript”。

**C9 画面 OCR / 屏幕文字 / 硬字幕 — ✓ 5/13：SE,TL,GV,SP,IM**；我们：无（**在途 #63** 的 ocr_text/subtitle_text 观察类型，仅作为 recon 线索类型；不是 OCR 索引/编辑器）。
- SE https://subtitleedit.github.io/subtitleedit/features/video-ocr.html — “OCR Burned-in Subtitle (Video OCR)”。
- TL https://docs.twelvelabs.io/docs/guides/analyze-videos-and-images — 处理 visuals、sounds、spoken words、on-screen text。
- GV features — Text detection / OCR（https://docs.cloud.google.com/video-intelligence/docs/text-detection）。
- SP README — “captures full accessibility tree, OCR as fallback”。
- IM searching — OCR：Text in images。

**C10 镜头/场景分段、关键帧采样 — ✓ 3/13：TL,GV,VD**；我们：部分（light 有 scene cut / silence）；**在途 #58** 会加分层采样 3 窗 4 帧与结构/静音/VAD/场景锚点。
- TL analyze — “Segment videos: extract structured, timestamped segments … by defining custom segment types and fields”。
- GV features — Shot change detection（另 object tracking、label detection 等）。
- VD README — scene extraction / SceneCollection；scene index。

**C11 跨模态语义检索 — ✓ 5/13：DS,TL,VD,SP,IM**；我们：部分（文本 FTS + 可选 host.infer embed；无 visual/OCR/声学 embedding；media_search 需 mediaId）。
- DS help https://help.descript.com/add-and-manage-media/search-your-drive — “Search matches file names, transcript content, and (for Enterprise plans) what's visually on screen”；click transcript result 跳到精确时刻。
- TL search — text / image / composed queries；可限定 visual、audio、transcription；or/and；返回 start–end 片段。
- VD docs home — “indexes frames and audio to support semantic retrieval”。
- SP README — “search with ai - find anything using natural language”。
- IM searching — Contextual CLIP search（VectorChord）。
- （DG 的 Search 是关键词型音频搜索，不计；OT 的 search 是 keyword 型，不计。）

**C12 生成式摘要/问答/行动项 — ✓ 7/13：MW,OT,GR,DS,DG,TL,VD（BZ ◐ 插件 AI summary）**；我们：无内置；默认侦察概览**在途 #57–#59/#63**（主代理据证据写概览）。行动项/章节/开放问答不在 #55–#66 文本内。
- MW “Summarize / Chat / Custom prompts”；OT home — summaries、insights、action items；GR home — “Notes, action items, and follow-ups”、AI-enhanced notes、Granola Chat；DS features — Show notes、Underlord；DG https://developers.deepgram.com/docs/summarization — summarize=v2 返回短摘要（>50 词）；TL analyze — summarisation、chaptering、open-ended text generation；VD home — “agents can generate summaries or clips”；BZ plugins — AI summary generation（◐）。

**C13 带时间码的回看/时间线 UI — ✓ 5/13：BZ,SE,OT,DS,VD（SP ◐）**；我们：无（无播放器/时间线/审阅台；#55 明确不新增）。
- BZ “Advanced Transcription Viewer with search, playback controls, and speed adjustment”；SE overview — Video Player + Waveform/spectrogram；OT features — “Playback control … synced audio and text, and playback speed control”；DS features — 文本式编辑（文本与音频对齐）；VD home — “playable evidence” / clip streaming；SP README — review captures（◐）。

**C14 片段裁剪/导出 clips — ✓ 4/13：SE,DS,TL,VD**；我们：无。
- SE overview — Cut Video；DS — 编辑/剪辑/导出；TL analyze — “Highlight creation … short, engaging video clips”；VD — “clip it and remember it” / stream clips。

**C15 跨媒体库检索/知识管理 — ✓ 7/13：OT,GR,DS,TL,VD,SP,IM**；我们：无（media_search 必须带 mediaId；无跨媒体列表/检索）。
- OT features — Search notes by keyword, speaker, date；Library/Folders；GR home — meeting memory / Chat / folders；DS help search drive — 跨整个 drive 的 projects/transcripts/visual matches；TL search — 单 index 内跨视频搜索（不能在多个 index 间）；VD home — collections / “search across hours of meetings”；SP README — 全捕获历史；IM — 全库 CLIP + metadata。

**C16 音乐/声音事件等非语音声学理解 — ✓ 2/13：TL,VD**；我们：部分（host.infer classify → window-level sound_label/music_label，默认未配置；非本地模型）。
- TL search — 可指定 audio 模态；Marengo 分析 visual/audio/text；VD home — 索引 frames and audio。
- 我们的 host.infer categorize：见 [g3-host-infer](../../acceptance/spec-67-followup-g3-media-host-infer.md) §1.3；confidenceCalibrated:false、basis:inferred、窗口级。

**C17 Agent 原生接口 — ✓ 8/13：GR,DS,DG,TL,GV,VD,SP,IM（WX,BZ,SE,OT ◐ CLI/公开 API 未核实）**；我们：已有（5 个 Host-only 工具 + worker RPC；无 MCP）。
- GR home — MCP connector；DS features — “API + MCP”；DG API；TL API/SDK；GV API；VD MCP/SDK；SP README — MCP、REST API、SDK、CLI、pipes；IM API。
- WX/BZ/SE 为 CLI（◐）；OT Public API 仅搜到官方帮助页摘要（文章页 403，未全文核实，标 ◐）。

**C18 本地模型/运行时管理与硬件加速 — ✓ 3/13：BZ,MW,IM（WX,SE ◐）**；我们：已有（pinned manifest、下载校验、档位、硬件探测、smoke；无内置 ONNX/sherpa/CLAP/GPU 监督；模型不随包）。
- BZ README — CUDA / Apple Silicon / Vulkan 多后端、Model preferences；MW home — local/cloud models、100+ languages；IM https://docs.immich.app/features/ml-hardware-acceleration — hardware-accelerated ML + model settings；WX README — CUDA toolkit 安装，模型/设备选择（◐）；SE — 多引擎选择（◐）。

## 4. 功能 GAP 候选（按普遍程度排序；已排除在途覆盖）

口径：以下每条都是“dsh-copilot-media 当前没有（或明显更弱）、且不在 #55–#66 明文覆盖内”的候选。数字为 N=13 中官方文档明示具备的项目数。

| 排名 | 候选 | 具备（✓/13） | 我们的状态 | 一手证据（具备方） |
|---|---|---|---|---|
| 1 | **实时/流式转写、会议或屏幕内录** | 9/13 | 无；只处理已存在的文件 | 见 C4：BZ live mic、OT real-time、GR 采集设备/系统音频、DS 录屏/Rooms、DG streaming、GV stream live、VD live streams、SP 持续录屏、MW 会议录音 |
| 2 | **跨媒体库的检索与知识管理**（跨文件/跨项目，非单 mediaId） | 7/13 | 无；media_search 必须带 mediaId，无 list/search-all | C15：OT、GR、DS、TL、VD、SP、IM |
| 3 | **字幕编辑与 SRT/VTT 导出** | 6/13 | 无（transcript 只作为证据读；只有 music domain export） | C7：WX、BZ、MW、SE、OT、DS |
| 4 | **URL / 在线视频 / 云存储导入** | 5/13（+OT◐） | 无；只接受当前 turn 本地路径/DSH 附件 | C6：BZ YouTube、MW YouTube、TL public URL、GV Cloud Storage URI、VD upload/stream |
| 5 | **翻译 / 双语字幕** | 5/13 | 无（Whisper 只定语言不翻译） | C8：BZ、MW、SE、DS、VD |
| 6 | **带时间码的回看 / 时间线 / 播放器 UI** | 5/13（+SP◐） | 无（只能返回帧图像块 / 文本证据；#55 明确不新增播放器、时间线、审阅工作台） | C13：BZ viewer、SE player+waveform、OT synced playback、DS 文本式编辑、VD 可播放片段 |
| 7 | **完整的跨模态语义检索**（画面 / 声音 / 时刻，而非仅文本） | 5/13 | 部分：transcript + label 文本 FTS、可选 embed（host.infer）hybrid；无 visual/OCR/声学 embedding、无图像查询；索引范围见 search/index.rs“no visual or OCR index exists in this build” | C11：DS 视觉匹配（Enterprise）、TL、VD、SP、IM |
| 8 | **片段裁剪 / clip 导出** | 4/13 | 无（仅 media_inspect 帧产物） | C14：SE、DS、TL、VD |
| 9 | **词级时间戳 / 强制对齐** | 4/13 | 无；whisper.cpp 适配器按段 offsets 映射时间（g-media-infer §1） | C2：WX、BZ、DG、VD |

补充（都属于 C12 的未覆盖子形态，普遍程度只按本次文档明示计，不另作排名）：**结构化章节/分段**（TL chaptering/segment videos 等；1/13 明示）；**行动项/跟进抽取**（OT、GR 明示；2/13）。默认侦察概览（#57–#59/#63）已覆盖“摘要/关注点”，不算新候选；上面两种子形态不在 #55–#66 的正文里。

### 4.1 我们已有但明显更弱（不是“无”，按“部分/依赖宿主”记录）

| 候选（已有但不是默认可用或质量弱） | 具备 ✓/13 | 我们当前的真实短板（证据） |
|---|---:|---|
| 说话人分离 / speaker labels | 8/13 | 只有 host.infer complete 路径（匿名 SPEAKER_NN + 对齐证据）；**默认未配置** → MEDIA_NOT_INSTALLED；无本地声学 diarization（W5 验收用 Magpie chat 模型“complete”产出时间片，验收文档自注“非声学听音”）。对照 WX（pyannote）、BZ（msdd/sortformer）、SP 本地 speakers |
| 非语音声学 / 音乐标签 | 2/13 | 仅 host.infer classify 的窗口级标签（confidenceCalibrated=false，basis inferred）；默认未配置；无内置 CLAP/ONNX/音频 embedding |
| 本地 / 离线转写（C1） | 5/13 | 已实现 Whisper.cpp 且真模型 smoke 过，但**无随包模型**：只有环境变量或已安装 pinned runtime 才 speechAvailable；对比 BZ/MW/SE 把模型选择/下载放在产品里 |
| 本地模型 / 硬件加速 | 3/13 | pinned manifest/download/硬件探测/档位/smoke 已有；但无内置 ONNX/sherpa/GPU/VRAM 监督适配器（W3 的 D4 口径：以 host.infer 为验收路径）；无随包模型；最新验收未见真实模型下载网络 E2E |
| 关键词/跨文本检索的完整度 | 5/13 语义 | 检索限定单 mediaId、无 speaker 全文索引、无 visual/OCR embedding；hybrid 需宿主 hostInfer embed 端口，未配置时 lexical 降级；embedding 索引一个请求 ≤512 docs / 256KiB 分批（Round 4 已分批） |

## 5. 质量 GAP 候选（性能 / 可靠性 / UX / 平台 / 文档）

均为候选，不做取舍排序之外的建议。

1. **开箱可用性弱于头部本地/云端产品**：无随包模型；Whisper 需 DSH_MEDIA_WHISPER_CLI/MODEL 或已选 pinned runtime（真实 Whisper smoke 是本机手工脚本，不在默认 pnpm test）；tags/embedding/speakers/diarization 只有宿主在 apply 时显式注入 `MediaRuntimeOptions.hostInfer` 才存在（MediaWorkerSupervisor 仅当配置 hostInfer 才声明 capability），仓库内唯一接线示例是验收脚本 scripts/acceptance/r4-w5-media-host-infer.mjs；默认 → MEDIA_NOT_INSTALLED / embedding rebuild ok:false / lexical 降级。证据：[index.ts](../../../packages/media/src/index.ts) MediaRuntimeOptions.hostInfer、[g3-host-infer](../../acceptance/spec-67-followup-g3-media-host-infer.md) §1.2–1.4、[g-media-infer](../../acceptance/spec-67-followup-g-media-infer.md)、[round4-w3](../../acceptance/spec-67-round4-w3.md) §4。
2. **内置推理只覆盖 Whisper，缺本地声学/标签/向量模型**：无内置 ONNX/sherpa-onnx/CLAP/GPU-VRAM 适配器；speaker diarization 是 host.infer “complete”，W5 验收记录明确 Magpie 只有 chat/embedding/rerank，classify/diarization 用 chat model 生成标签/时间片（“非声学听音”）。对照 WX（pyannote）、BZ（本地 msdd/sortformer）、SE（Whisper/Qwen3 ASR/Crisp）的本地可换模型。证据：round4-w3 §4、round4-dsh-acceptance 的“真实 host.infer provider”行。
3. **时间精度 / 置信信息**：只有段级偏移，无词级对齐（对照 C2 的 4/13）；标签 confidence 明确 `confidenceCalibrated:false`，没有校准置信度/准确率估计；W5 承认标签/发言时间片由 chat model 生成。可靠性/准确性候选（不是“做不做”判断）。
4. **性能证据的覆盖窄**：同机迁移前后媒体基线只有 tiny-2s.mkv（31,315 B）上的 warm 微基准；cold open 含 worker spawn（Node 26 663.161ms / Electron 301.256ms，旧实现为进程内 TS 175.1/223.385ms，非同工作量）；没有长视频、整片 ASR、批量、并发或跨平台性能基线；媒体操作无公开延迟预算。证据：[spec-67-perf-before-after.md](../../acceptance/spec-67-perf-before-after.md)（媒体节）、[round4-w6](../../acceptance/spec-67-round4-w6.md)。
5. **UX 面窄**：只有 5 个模型工具 + 原生 Settings；无媒体库浏览/播放器/时间线；无字幕导出/编辑；无随包欢迎流程。下载进度事件没有；admin analyze 的阶段进度只在调用方传 jobId/onProgress 时发，Settings 当前未接 onProgress UI；README 承认下载进度/重试状态机等旧 UI 行为未全部等价。证据：[packages/media/README.md](../../../packages/media/README.md) 已知缺口；[g2-media-speech-admin](../../acceptance/spec-67-followup-g2-media-speech-admin.md) §1.3。
6. **工具富输出回退 / 契约回归**：Rust 投影尚未恢复旧 TS 的 streams/container/probe/analysis 目录、overview structural items/streams/semantic 列表、read 完整 provenance/speaker annotation、inspect requested/delivered/planIds/audio 详情。属 UX/契约质量候选。证据：[packages/media/README.md](../../../packages/media/README.md) 已知能力缺口“工具输出兼容性”；[media-admin acceptance](../../acceptance/spec-67-followup-media-admin.md) §5。
7. **文档漂移**：packages/media/README.md “推理适配器尚未迁入 … speech/tags/speaker/embedding 分析仍不可用”与 Round 4 验收（Whisper 真模型、host.infer tags/embedding/speakers/diarization 真 provider）矛盾；架构文档 media-host-switch.md 仍写 speakers/diarization MEDIA_NOT_IMPLEMENTED；README 仍写“真实设置页 UI、真实模型下载网络 E2E、跨平台与代码签名未验证”，而 W7 记录了较早 integration CI 7/7 全绿、三平台构建/冒烟及可执行的签名 workflow（无生产证书；最终 main CI 被用户豁免）。文档可信度候选。证据：上述 README 第 79–85 行、media-host-switch §39 附近、round4-w3 §1.1–1.2、round4-w7。
8. **平台与发布**：本机验证仍集中 win32-x64；较早 integration 的三平台 CI 覆盖 Node 24 build+load smoke 与 Node 22.18/24/26 load smoke，但最终 main 的 CI 校验已被用户明确放弃（waiver，GitHub Billing）；未在 macOS/Linux 本机跑完整真实模型/真实 DSH 全链路；无生产代码签名证书（GitHub secrets 缺，按 external waiver 记录）；真实设置页 GUI 人工验收未做（W5 用替代证据）。证据：[round4-w7](../../acceptance/spec-67-round4-w7.md)、[round4-dsh-acceptance](../../acceptance/spec-67-round4-dsh-acceptance.md)。
9. **模型下载网络 E2E 未在最新验收出现**：pinned manifest/download/retry 的代码与测试存在，但 Round 4 验收没有“真实下载网络 E2E”记录；README 仍称未验证（见 7）。证据：[packages/media/README.md](../../../packages/media/README.md) 第 85 行。
10. **隐私/租户边界（不是劣势，而是需要准确描述）**：当宿主注入 hostInfer 时，host 端口收到的 input 包含 hostPath locator 和证据文本，由宿主实现决定是否外发；W5 真 provider 走本机 Magpie gateway，classify/diarization 是 chat 模型。这个边界对用户可见（哪些内容会到外部模型）应明确。证据：[g3-host-infer](../../acceptance/spec-67-followup-g3-media-host-infer.md) §1.3（hostPath 是宿主授予本地 locator，宿主实现不得把证据文本发送给远程或写日志）；[round4-dsh-acceptance](../../acceptance/spec-67-round4-dsh-acceptance.md)（真 provider 验收）。

## 6. 在途覆盖对照（不得重复计为新候选）

| 在途能力 | 覆盖 issue | main 当前状态 |
|---|---|---|
| 默认自动侦察（open 即启动、overview 继续） | #55 #57 #58 #59 #60 #61 #64 #65 | 无；media_open 描述仍写 “No speech recognition or heavy model is run.” |
| 一屏概览 / 关注点 / 结构化观察 | #55 #57 #59 #63 | 无 Reconnaissance 工具字段；契约仅有 Reconnaissance 接口骨架 |
| 帧/字幕/OCR 观察类型与区分（ocr_text/subtitle_text） | #63 | 无；read 的 modalities 接受 'ocr' 但无产生器；search index scope 写明无 OCR/visual 索引 |
| 分层采样（3 窗 4 帧、结构/静音/VAD/场景锚点）与预算 | #58 | 无；light 分析有 scene cut / silence 证据，非 recon |
| 全读/写授权（Actor + live grant） | #56 | 仅 media_open 用当前 turn inputs 校验（mod.rs L256–263） |
| 独立队列、配额、幂等、多附件 deferred | #60 | 无 |
| 取消、超时、打开成本护栏 | #61 | 现有 inspect/admin 级取消/timeout 存在；recon 级无 |
| TTL/游标/host 图像副本级联 | #62 | 现有资产 TTL 30d + hourly maintenance + per-asset cache（Round 4 W3）；recon 行清理无（表为空占位） |
| 设置开关 / 单次 recon:false / opt-out | #64 | 无 recon 设置 |
| 宿主发布门（taint/确认、provider 图像许可、grant 校验） | #65 | 无；现有图像出站 opt-in operator policy 是独立能力（不是发布门） |
| E13 金标与真实 DSH 验收 | #66 | 无 |

## 7. 我们的非对称能力（记录用，未做普遍程度统计）

以下能力我们有明确文档/验收，但在 13 个产品的公开文档中**未发现同等明确声明**；未做逐产品核实，因此不给出“别人没有”的绝对结论，只说明不是本次发现的主要 GAP。

- **证据账本 + 覆盖声明**：每个观测定位于流与时间区间、带 evidence id、analyzer/model/version、basis；未分析区间显式 coverage unknown；空结果语义区分“没有命中”与“没有索引/未覆盖”；标签是 window-level 未校准分数。证据：[packages/media/GLOSSARY.md](../../../packages/media/GLOSSARY.md)、[round4-w3](../../acceptance/spec-67-round4-w3.md)、[tools.ts](../../../packages/media/src/tools.ts) 输出 schema/notice。
- **数据边界**：当前 turn 来源授权；不可信媒体文本不进入指令，统一转义；图像出站默认 fail-closed，operator 显式 consent/license 白名单才放行并审计；worker 不返回原路径/base64；不写 memory。证据：[packages/media/README.md](../../../packages/media/README.md)、[operator outbound policy 验收](../../acceptance/spec-67-followup-g2-media-operator-policy.md)。
- **本地 Python-free Rust worker**：一个插件拥有的 stdio worker 独占 SQLite（schema v8）、ffmpeg/ffprobe 与 Whisper；无 daemon、无 TCP；进程崩溃在途请求明确失败、懒启动新 generation；比很多云端产品本地优先（但 host.infer 外调由宿主决定）。证据：[ADR-0015](../../adr/0015-host-agnostic-domain-seams-and-rust-core.md)、[round4-dsh-acceptance](../../acceptance/spec-67-round4-dsh-acceptance.md)。
- **运行时可靠性细节**：不可变证据、completed-run 缓存身份（含模型的 hash）、幂等键、短事务、取消优先提交保护、TTL、帧丢失重抽、consistency check/repair；这些在本次扫描中只有部分产品文档提到“缓存/重试”。证据：[round4-w3](../../acceptance/spec-67-round4-w3.md)、[g2-media-speech-admin](../../acceptance/spec-67-followup-g2-media-speech-admin.md)。

## 8. 扫描局限

1. **名单不是系统性市场普查**：13 个项目按“本地转写/字幕、会议知识管理、云端 STT API、视频理解/检索、媒体库、持续本地采集”方向代表性与一手资料可得性选择；不含市场份额/用户量/营收依据。未扫描：中文产品（通义听悟、飞书妙记、腾讯会议 AI、剪映等）、Notta、Sonix、Happy Scribe、Rev、AssemblyAI、Fireflies、Fathom、tl;dv、NotebookLM、Gemini 原生视频、Rewind 等；因此“普遍程度 = 这 13 个样本中具备的计数”，不外推到全行业。
2. **只读官方一手资料**：README、官方文档、产品页；未登录、未试用、未跑竞品、未做 WER/DER/延迟实测；厂商自述只作功能事实，不作质量排名。
3. **符号语义**：✓ 只表示本次查阅的一手文档明确写出该能力；◐ 表示有条件/受限/间接（如自托管、CLI、Enterprise）；— 表示未在一手文档核到，**不等于没有**。分母恒 N=13；◐ 不计入 ✓ 计数。
4. **抓取失败 / 替代**：otter.ai/features 首次 EOF，重试成功；Otter 帮助中心的 Public API 页面 403，只用搜索摘要，故 OT C17 记 ◐；TwelveLabs docs/guides/generate 404，改用 docs/guides/analyze-videos-and-images 与 Pegasus 文档；Gemini 官方视频理解页在本环境重定向为无文本页，故未纳入名单；Google Video Intelligence 页面有 2026-09-14 起 deprecated、2027-09-14 关停的公告（记录为产品生命周期事实，不参与能力计数）。
5. **日期**：所有网页访问日期 2026-12-25（Asia/Shanghai）；产品变化快，转载/引用时请复查。
6. **仓库基线限制**：只读 main 3bbf0a0 的文档、源码与验收记录，未实际运行 pnpm test / 真实媒体；以最新验收文档（2026-12-25 Round 4）为现状依据；#55–#66 只读了 OPEN 的 issue 标题与正文，未见实现分支；in-flight 表来自 issue 描述而非已实现能力。README 与最新验收不一致处以最新验收/代码为准，并在质量候选单列。
7. **本次未能核实**：真实 DSH 设置页 UI、真实模型下载网络 E2E、生产签名、macOS/Linux 本机完整链路（沿用仓库最新验收的“未验证/豁免”记录）；个别竞品的非公开/付费功能、账户内行为不在扫描范围。

## 9. 来源索引（全部访问 2026-12-25）

- WhisperX — https://github.com/m-bain/whisperx ；README raw https://raw.githubusercontent.com/m-bain/whisperX/main/README.md
- Buzz — https://github.com/chidiwilliams/buzz ；CLI https://chidiwilliams.github.io/buzz/docs/cli
- MacWhisper — https://www.macwhisper.com/
- Subtitle Edit — https://subtitleedit.github.io/subtitleedit/overview.html ；Video OCR https://subtitleedit.github.io/subtitleedit/features/video-ocr.html ；SPT https://subtitleedit.github.io/subtitleedit/features/speech-to-text.html
- Otter.ai — https://otter.ai/ ；https://otter.ai/features
- Granola — https://www.granola.ai/ ；https://www.granola.ai/blog/local-first-ai-notetaker-vs-cloud ；https://docs.granola.ai/help-center/taking-notes/transcription ；https://docs.granola.ai/help-center/taking-notes/speaker-attribution
- Descript — https://www.descript.com/features ；https://help.descript.com/script-editing/speaker-detection ；https://help.descript.com/add-and-manage-media/search-your-drive
- Deepgram — https://developers.deepgram.com/docs/stt-streaming-feature-overview ；https://developers.deepgram.com/docs/diarization ；https://developers.deepgram.com/docs/summarization
- TwelveLabs — https://docs.twelvelabs.io/docs/guides/search ；https://docs.twelvelabs.io/docs/guides/analyze-videos-and-images ；https://docs.twelvelabs.io/docs/concepts/models/marengo ；https://docs.twelvelabs.io/docs/concepts/models/pegasus ；https://docs.twelvelabs.io/docs/guides/create-embeddings
- Google Cloud Video Intelligence — https://docs.cloud.google.com/video-intelligence/docs/features ；https://docs.cloud.google.com/video-intelligence/docs/reference/rest/v1/videos/annotate
- VideoDB — https://docs.videodb.io/ ；https://raw.githubusercontent.com/video-db/videodb-python/main/README.md
- Screenpipe — https://github.com/screenpipe/screenpipe
- Immich — https://docs.immich.app/features/searching/ ；https://docs.immich.app/features/facial-recognition ；https://docs.immich.app/features/ml-hardware-acceleration

仓库内部基线：[README.md](../../../README.md)、[GLOSSARY-MAP.md](../../../GLOSSARY-MAP.md)、[packages/media/GLOSSARY.md](../../../packages/media/GLOSSARY.md)、[ADR-0015](../../adr/0015-host-agnostic-domain-seams-and-rust-core.md)、[ADR-0014](../../adr/0014-default-media-reconnaissance.md)、[packages/media/README.md](../../../packages/media/README.md)、[packages/media/src/tools.ts](../../../packages/media/src/tools.ts)、[crates/dsh-copilot-media-worker](../../../crates/dsh-copilot-media-worker/)、[round4-w3](../../acceptance/spec-67-round4-w3.md)、[round4-w7](../../acceptance/spec-67-round4-w7.md)、[round4-dsh-acceptance](../../acceptance/spec-67-round4-dsh-acceptance.md)、[g-media-infer](../../acceptance/spec-67-followup-g-media-infer.md)、[g2-media-speech-admin](../../acceptance/spec-67-followup-g2-media-speech-admin.md)、[g3-host-infer](../../acceptance/spec-67-followup-g3-media-host-infer.md)、[media-admin](../../acceptance/spec-67-followup-media-admin.md)、[perf-before-after](../../acceptance/spec-67-perf-before-after.md)。