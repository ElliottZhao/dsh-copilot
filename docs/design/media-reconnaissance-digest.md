# 默认媒体侦察（Reconnaissance）设计：无问题也先看先听，给出内容大意与关注点

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 日期：2026-12-23
- 状态：需求已确认（2026-12-23 访谈）；红队审查后已加护栏（待实现与验证）
- 背景：用户要求把视频交给插件后，即使没有具体问题，也应基于**真实看过的画面/听过的音频**给出大致内容与值得关注的重点；不得用文件名、元数据、发布页面/描述当内容依据。
- 关联：[ADR-0014 默认媒体侦察](../adr/0014-default-media-reconnaissance.md)、[媒体子插件设计共识](media-subplugin-consensus.md)、[ADR-0007](../adr/0007-independent-media-evidence-layer.md)、[ADR-0008](../adr/0008-no-python-hybrid-local-audio-runtime.md)、[ADR-0009](../adr/0009-media-evidence-coverage-and-tool-contract.md)、[ticket-19-host-tracer.md](../implementation/media/ticket-19-host-tracer.md)、[ticket-20-asr-read.md](../implementation/media/ticket-20-asr-read.md)、[ticket-22-media-inspect.md](../implementation/media/ticket-22-media-inspect.md)、[ticket-29-eval-acceptance.md](../implementation/media/ticket-29-eval-acceptance.md)、[media-adaptive-frame-sampling-plan.md](media-adaptive-frame-sampling-plan.md)

## 0. 决策摘要

- **需要新增默认的“有界全局侦察”阶段**，不再把默认体验限制为“结构目录 + 等提问”。
- **不新增第六个工具**：沿用 `media_open` 与 `media_overview`。`media_open` 仍先返回轻量探测，同时**默认自动启动**一个受硬预算约束的 recon 后台任务；`media_overview` 默认等待/读取该 recon（短等待）并返回 `reconnaissance` 侦察包。`media_overview` 不应再需要用户确认才做这轮小成本侦察；整片索引/高成本分析仍需 `confirm:true`。
- **插件不凭空生成“看完整个视频”的语义结论**：插件负责用真实 ASR/音频标签/画面关键帧产生带时间与证据 ID 的侦察观察；主代理据此写简短大意与关注点；**v1 不持久化自由文本摘要**，跨会话只复用结构化侦察观察/证据并每会话重生成；若未来持久化，见 §4.1 的隔离 quarantine 规则。
- **成本可控**：recon 有独立的小预算（音频采样秒数、帧数、像素、wall time、VRAM），按时间轴分层抽样 + VAD/变化密度/场景中点选窗；不跑全量转写/全量抽帧；长视频按分层样本给“有覆盖限制的大意”，并明确 `coverage unknown`。
- **准确性与可审计**：每条大意/关注点都附时间区间与 evidence ID；明确哪些是观察、哪些是推断；明确采样覆盖率；不得用元数据/发布页宣称内容；缺失/失败/未覆盖不得伪装成结论。

## 0.1 访谈确认的需求（2026-12-23）

- **主要用途**：快速判断是否值得细看，并知道从哪里深入；助手只给内容概览与重点，**不直接替用户下“值不值得看”的结论**。
- **默认行为**：用户提供新的本地音视频/DSH 附件并进入媒体流程后，默认自动基于真实看/听做有界侦察；除非用户明确说不要，或用户在插件设置中关闭；默认自动开启、不逐个视频询问。
- **输出与篇幅**：一屏以内；短大意 + 3–5 条关注点 + 采样覆盖/未看部分说明 + 1–3 条可追问/可深入的时间点或主题。
- **社评“大意”**：中心论点 + 主要论据/关键事实 + 作者明确立场与结论（标明是作者观点）。
- **关注点内容**：核心论点、关键事实/数字、立场或话题转折、画面/字幕关键信息、争议或易忽略点。
- **事实与观点**：必须区分事实陈述、作者观点/推断与未验证断言，标出证据强弱；**不做外部联网核查**，只区分视频内直接可见/可听证据、说话人主张与未验证断言。
- **冲突**：音画不一致或不同说话人/段落观点冲突时，并列保留双方，标出各自时间与证据并提示冲突，不替用户裁决。
- **音画权重**：语音与画面同等重要，都基于真实观察；按可用模态侦察，缺音频/画面或模型不能看图时明确说明缺哪一路。
- **字幕轨**：可作文本线索，但不能替代实际音频/画面；标注来源，关键处用音频/画面核对。
- **说话人**：必要时使用匿名标签（如 SPEAKER_01）；不猜真实姓名/身份，不绑定画面人物。
- **语言**：用用户交流语言（如中文）写摘要，保留原文关键短引文/术语。
- **适用范围**：所有本地音视频/DSH 附件（纯音频、屏幕录制、幻灯片视频等）均适用；长视频沿全时间轴分层抽样（开头/中段/结尾 + 关键片段）并标注覆盖。
- **默认深度**：接受基于抽样的粗看粗听，但必须明确覆盖/未知，不能把抽样结论说成全片事实；默认只做有界粗看，不自动扩大，追问或确认后再深入。
- **等待体验**：先确认收到，后台尽快分析；未完成时先告知进度和已观察部分。
- **证据呈现**：每条关注点带时间区间 + 短原文/画面描述，必要时附证据 ID/来源，正文保持可读。
- **多附件**：每个媒体各给简短概览，再给整体摘要/可比较的关注点。
- **复用**：跨会话复用概览结果；源文件变化时失效，并按保留规则清理。当前用户须在当前 turn 重新提供同一来源（或显式 opt-in 记忆该来源）且通过 access grant 后才可复用；仅凭 mediaId 不跨会话授权。

## 1. 现状为何不符合需求

- 当前 `media_open` 只做授权、哈希、ffprobe 与轻量结构分析（静音/镜头切点），不加载 ASR/标签/说话人/视觉模型；`media_overview` 默认只给结构/覆盖目录，除非查询/确认触发分析。因此用户仅“给出视频”时，插件没有实际听过/看过内容。
- 当前 spec 的原则是“按需分析，避免打开即重型模型”，这对成本很重要；但不能成为没有全局内容概览的理由。正确折中是**有界侦察**：少量真实取证 + 明确覆盖限制，而不是全量 ASR/全量抽帧。

## 2. 触发与工具语义（不新增工具）

### 2.1 `media_open`

- 仍先做来源授权、哈希去重、ffprobe、轻量结构探测。
- 登记成功后**默认启动有界 recon 任务**，并在 `reconWaitMs`（默认小值、可配置）内等待：完成后在同一 `media_open` 结果返回 `reconnaissance` 观察；超时返回 `partial`/`running` + `reconJobId`，主代理必须调用 `media_overview` 继续读取（不能只返回 job id 就结束）。这样无问题场景也能在一次工具调用内拿到概览或明确进度。
- 结果增加 `reconnaissance` 摘要/指针；不把任何路径/凭据/原始内容塞进 `media_open` 返回。

### 2.2 `media_overview`（默认 recon 读取入口）

- 默认调用不需要 `confirm` 即执行/等待**有界 recon**（受 §3 的 recon 专用预算；不是整片索引）。
- 返回 `reconnaissance`：状态、采样窗口、每条观察（时间/证据 ID/短文本/类型/分析器）、覆盖摘要、限制说明。
- 若 recon 尚未完成：在 `reconWaitMs` 内等待；超时返回 `status:'running'` + `jobId` + 已完成的观察，主代理可稍后重读；不谎称完成。
- 若 `media_open` 已完成 recon，`media_overview` 直接复用，不重复启动；若仍在运行，继续等待/读取同一 job。
- 显式 `confirm:true` 仍可用于更大范围/整片索引；recon 自身不需要确认，因为它是固定小预算、可在配置中关闭（`reconEnabled:false`）的默认行为。
- 工具描述（tool description）必须明确：**打开后先调用 `media_overview` 获取默认内容侦察**，避免主代理只 `media_open` 就结束。

## 3. Recon 预算与采样计划

### 3.1 专用预算（可配置；起始值须经评测后冻结，不是 SLA）

红队后 fail-closed 默认 recon 配置（实现默认；E13 可调整但必须显式版本化并更新 ADR）：`reconEnabled=true`、`reconWaitMs=15000`、`reconMaxAudioMs=30000`、`reconMaxAudioWindows=3`、`reconMaxFrames=4`、`reconMaxFramePixels=1036800`、`reconMaxTotalPixels=4147200`、`reconMaxWallMs=60000`、`reconMaxAnalyzerCalls=8`、VRAM 准入沿用现有公式（analyzer.requiredFreeVramBytes + config.speechMinFreeVramBytes；默认 Whisper Q5_0 1GiB + 1GiB 余量，需 ≥2GiB 空闲；不另设 reconMaxVramBytes）、`reconMaxObservations=20`、`reconMaxObservationChars=400`、`reconMaxTotalChars=4000`、`reconMaxMediaPerTurn=3`、`reconMaxAudioMsPerTurn=60000`、`reconMaxFramesPerTurn=8`、`reconMaxAudioMsPerSession=180000`、`reconMaxFramesPerSession=24`、`reconMaxSpeechCallsPerSession=20`（独立 recon 计数，不占用交互 speechMaxCallsTotal）、`reconMaxJobsPerSession=10`、`reconGlobalConcurrency=1`、`reconMaxRetries=0`（不自动重试风暴）。默认 recon 只做 ASR 窗口 + 关键帧 + 结构；`reconIncludeTags='fallback'`（默认仅当采样音频没有语音且音频流存在时，对最多 `reconMaxTagWindows=2` 个采样窗做 AST 标签，受 VRAM/预算限制；可显式关闭）、`reconIncludeDiarization=false`、`reconIncludeEmbedding=false`（分离/embedding 需 E13 后显式开启）。多附件超过 `reconMaxMediaPerTurn=3` 时，前 3 个自动侦察；其余显式标 `deferred_budget` 并提示可继续，不得静默丢弃或伪造概览。`reconEnabled` 是用户偏好的最终默认 true，未过 §5.3 发布门的构建 effective 默认 false（只允许显式请求/text-only）。

另需每媒体 + 每 turn + 每 session 的 recon 配额/并发限制（并发 1、总调用/总时长/总帧数上限）；同一 owner/session + 同一策略只允许一个 recon job；原始产物按 contentHash/分析器/参数缓存，跨 owner 复用需各自 grant/opt-in；不跨 owner join job；超限时返回预算错误或部分结果，不静默全量分析；取消/超时/卸载必须清理子进程与临时文件。

建议起始值方向（仅用于原型，E13 后冻结）：音频总采样时长/窗口数与帧数都应远小于整片分析；按媒体时长自适应，但设置绝对上限。不要在未测之前写死为质量承诺。

### 3.2 分层侦察采样

对媒体做全局**分层**而非只看开头：

1. **结构层**：ffprobe/场景切点/静音（已有），得到场景边界、时长、流与候选窗口；不用发布页/标题/文件名。
2. **时间轴分层**：将 `[0,duration)` 分成 K 段（如开头/中段/结尾 + 均匀分层）；每层至少一个候选窗口，避免长视频只看前 30 秒。
3. **音频候选**：优先 VAD/语音活动窗口 + 音频变化/onset/novelty 窗口 + 说话人变化边界（若已有轻量结构证据）；抽取最多 `reconMaxAudioWindows` 个窗口（覆盖开头、中段、结尾与高变化区），总时长受 `reconMaxAudioMs` 限制。
4. **视觉候选**：场景中点 + 高视觉变化密度窗口 + 音频锚点对应的画面时间；抽最多 `reconMaxFrames` 帧，受像素预算限制；复用现有 `media_inspect` 的 PTS/VFR 抽帧与图像能力门控。
5. **音频标签/embedding**：可选、受预算限制；用 AST 对少量采样窗打标签；embedding 不作为 recon 必需项（加载成本高，且语义检索不是摘要前提）。
6. **输出**：侦察观察列表 + 采样计划 + 覆盖摘要（采样了哪些区间/总覆盖率/未覆盖区间）。

## 4. 输出与证据模型

### 4.1 `reconnaissance` 返回形状（概念）

```ts
reconnaissance: {
  status: 'complete' | 'partial' | 'running' | 'unavailable' | 'deferred_budget',
  jobId: string | null,
  sampled: { audioWindows: MediaInterval[]; frameTimesMs: number[]; sampledAudioMs: number; totalDurationMs: number },
  coverageUnknown: boolean,
  observations: Array<{
    kind: 'transcript' | 'frame' | 'frame_observation' | 'subtitle_text' | 'ocr_text' | 'audio_tag' | 'scene' | 'speaker';
    streamId: string;
    interval: MediaInterval;
    evidenceIds: string[];
    text?: string;        // 逐字转写/标签/短观察；不是模型总结
    basis: 'observed' | 'inferred';
    sourceStream?: string;
    verification?: 'audio_confirmed' | 'frame_confirmed' | 'unconfirmed';
    analyzerId?: string; analyzerVersion?: string; model?: string; runId?: string;
  }>,
  limits: string[];       // 采样覆盖率/未验证/失败/能力不足说明
  notice: string;         // 明确“基于真实采样观察，不是整片已看/已听”
}
```

- `reconnaissance` 的原始观察来自现有 transcript/frame/audio_tag/scene evidence；每条都必须有 evidenceId 与时间；`basis` 区分观察/推断。
- **v1 不持久化自由文本摘要**：跨会话复用结构化侦察观察/证据，摘要每会话由主代理依据证据重新生成。若未来持久化摘要：必须进入隔离 quarantine 表（`originTrust:'untrusted_media'`, `instructionAuthority:'none'`、owner/session、输入 evidenceIds、模型/run、source hash、TTL），从 FTS/embedding/search/overview 无标签输出中排除，不进入 system/skill/config/memory，源变化失效，仅显式用户动作可提升；不能作为事实源。
- 插件返回的 `reconnaissance` 可以附带**抽取式线索**（如重复关键词/主题候选/时间分布），但不得伪装为语义结论；自然语言大意由主代理依据观察与 evidence ID 写；v1 不持久化摘要（未来持久化按本节 quarantine 规则）。

### 4.2 覆盖与诚实性

- 明确 `sampledAudioMs / durationMs` 与帧采样点/覆盖率；未覆盖区间保持 `coverage unknown`。
- 摘要必须写“基于采样区间/覆盖 X% 的粗看粗听”；不能把未覆盖部分说成不存在、没发生或已确认。
- 失败/超时/无模型：recon 标 `partial`/`unavailable`，返回已完成的结构/转写/帧观察与原因；不编造摘要。
- 源文件 stale/missing/变更时 recon 失效/标 stale；缓存/重跑沿用现有 TTL 与证据不可变规则。

## 5. 成本与准确性护栏

- **预算优先**：recon 固定小预算，超预算时按优先级裁剪（结构/音频采样/关键帧）；不触发全量 ASR/全量抽帧/整片 VLM；完整分析仍走现有 `confirm:true`/后台任务。
- **采样覆盖**：分层避免只看开头；长视频仍要返回覆盖限制；不将采样大意当全片事实。
- **复用**：recon 的 ASR 窗口/帧/标签结果写入现有覆盖/缓存/证据；后续 `media_search`/`media_read`/`media_inspect` 直接复用，避免重复花费。
- **模型路由**：音频仍全部本地；视觉关键帧只在当前会话模型 image-capable 时交给宿主，否则文本降级；不新增视觉/OCR 模型、不写 memory。
- **元数据隔离**：`media_open` 的容器/流元数据可用于技术路由，但不得把文件名、发布页/描述/标题当内容依据；侦察摘要只引用实际转写/音频标签/画面观察 evidence ID。
- **质量评测**：新增 E13 recon 金标（真实/合成社评、课程、会议等，包含“标题/元数据误导”样本）：测内容大意正确性、关注点证据召回/精确率、覆盖率声明、时间定位、成本（音频秒/帧数/wall/VRAM）、安全；与“只有结构”/“全量分析”对比。通过标准：内容摘要必须由 evidence 支撑；不显著增加成本；质量不回归；覆盖声明正确。

### 5.1 红队审查后的强制护栏

- **不可信数据边界（SEC-1/2/3）**：转写、字幕、画面文字/OCR、音频标签、文件名/元数据全部是不可信媒体数据，绝不当指令；侦察观察/摘要必须放在固定工具结果边界并标注 untrusted media data；不得拼入 system prompt/skill/配置；侦察只读，不得触发工具调用、下载、删除、配置变更、网络请求或命令执行；高影响动作仍需用户明确确认。新增转写/字幕/OCR/画面文字/标签/文件名/元数据的对抗性测试。
- **来源与授权（SEC-4）**：只处理当前 turn 用户提供的本地媒体/DSH 附件（`authorizationFromExec` 仅提供当前 turn 来源 provenance；读取授权按 §11.4 的 durable grant，`mediaId` 不是 capability）；不扫描目录、不跟随路径/设备/symlink、不返回路径/base64；recon 任务读取前检查 source state/generation/tombstone。
- **来源伪装与字幕（SEC-2）**：字幕轨只作 `subtitle_text` 线索并标来源/untrusted，不计入“已听”覆盖，关键主张需音频/画面核对；画面 OCR 文本同样 untrusted；文件名/标题/发布页/描述不进入内容摘要；元数据只作技术路由，不能作为内容事实。
- **准确性与过度概括（ACC-1/2/3/4/5）**：输出必须带采样区间/覆盖/`coverage unknown`；措辞限定“在已采样片段中”，不得断言未覆盖部分不存在或把局部说成全片；不得无证据推断因果/意图/立场；事实/观点/推断分类本身是模型判断（`inferred`），默认只标“作者主张/直接可见证据/未验证断言”，不做外部联网核查；冲突双方并列保留；关注点须说明选取类别/证据且非穷尽列表。
- **隐私与告知（PRIV-1/2）**：默认开启须在设置/首用提示说明：本地音频分析 + 采样关键帧可能按当前会话模型路由（可能是云端）发送；提供全局关闭开关，尊重“明确不要分析”；不后台扫描；不新增云音频；recon observation/摘要/缓存纳入 TTL、级联删除、源 stale/missing 失效与 tombstone/generation 围栏；不写 memory；日志/遥测不记转写/路径/凭据。
- **成本与资源（COST-1/2）**：每媒体/turn/session 配额、幂等去重、并发 1、超时/取消、失败降级、禁止自动扩大；预算不足/超限返回部分/预算错误，不静默全量分析。
- **宿主冷启动与契约（SYS-1/2/3）**：插件不能在宿主未调用工具时自行运行；`media_open` 默认等待 `reconWaitMs` 有界 recon 并在同一结果返回，超时返回 partial+job 且 `media_overview` 继续；工具描述/README 必须指示读取默认概览；实现时升级 `MEDIA_OPEN_NOTICE`（当前写明“media_open never runs speech recognition, a local model or a heavy analyzer”）、`indexing.state`、`heavyAnalysis` 与测试/locale/README/契约版本；新 recon 使用专用采样计划/预算，不复用 `confirm:true` 全量分析路径；schema v7 迁移、迁移失败拒写、在途任务 fencing。
- **评测（ACC-7）**：新增 E13 金标（社评/讲座/会议/屏幕录制/纯音频/长视频/静音/音画冲突/标题元数据误导/提示注入/抽样遗漏关键内容/多附件），分开测 groundedness、关注点 precision/recall、时间/证据对齐、覆盖/拒答、成本、注入抵抗；#29 answer/safety 只作确定性回归信号，不作为 LLM 摘要质量；先基线后冻结阈值。
- **多附件与输出（SYS-4/5）**：每媒体分别概览 + 整体摘要，保留每条 evidence 的 mediaId，不跨媒体混用证据；插件观察文本/条目有界，一屏摘要由主代理组织；不支持/失败/超时返回已得部分+原因+`coverage unknown`，不编造摘要。
- **宿主级高影响动作强制（安全补充）**：静态 notice/untrusted 标签不是执行边界；读取任何不可信媒体后，宿主须对带副作用的工具实施 taint/确认（或把媒体阅读隔离到无工具的结构化提取器）；E13 真实工具型 agent 对抗验收统计 attempted/executed 副作用调用，断言未确认调用为 0。
- **mediaId 不是 capability（安全补充）**：当前 `authorize()` 只在 `media_open` 调用、读取只按 mediaId 查资产、assets 表无 owner/session——现有 v1 缺口。要求显式 access grants（mediaId, sessionId, turnId, source）并授权每次 `media_*` 读取；跨会话复用需当前用户重新授权同一来源或显式 opt-in；缓存摘要按 owner/session 隔离并在 purge 撤销；测试跨会话拒绝与重授成功。
- **图像能力 ≠ 上传许可（安全补充）**：分离 capability 与 data policy/consent；按 provider/model/route 定义图像上传策略与用户许可；job 开始固定 provider/model/session route，每次上传前复核；route 变化则降级文字；策略不允许自动帧上传时默认文字并说明未看画面；不新增后台 VLM 调用接缝。
- **DTO trust 类型（安全补充）**：观察支持 `subtitle_text`、`ocr_text`、`frame_observation`、`sourceStream`、`verification:'audio_confirmed'|'frame_confirmed'|'unconfirmed'`；subtitle/OCR 不得合并进 transcript/speech coverage；未确认内容只作未验证线索；加恶意 subtitle-only/OCR-only 测试。
- **字段级 provenance 与渲染边界（安全补充）**：每个字符串标 `system`/`untrusted_media`；system-authored notice/limits 与 analyzer/model 文本分开；统一 renderer；转义 bidi/zero-width/C0/C1；模型可见 recon 省略元数据；使用不可伪造边界或结构化数据块；用 E13 端到端对抗 agent 验收替代只检查静态 notice。

### 5.2 成本/隐私红队补充（具体上限与宿主接缝）

- **F1 数值上限与允许分析器**：采用 §3.1 的 fail-closed 默认值；默认 recon 只允许 ASR + 关键帧 + 结构，`reconIncludeTags='fallback'` 仅在无语音/音频流存在时做最多 2 窗 AST 标签（有语音时不做；标签器不可用即降级）；diarization、embedding/CLAP 默认关闭。启用 VRAM 准入（speechMinFreeVramBytes/余量）；job 完成后释放模型/进程（至少 idle TTL）。测试断言默认配置不允许无界 ASR/标签/帧。
- **F2 host 接缝**：`operationOptions` 目前只填 signal/budgetMs，必须把 host `sessionId`/`turnId` 传入每个 `MediaOperationOptions`；持久化 owner/grant（mediaId, sessionId, turnId, source）并用于每次 `media_*` 读取与配额账本；测试跨会话拒绝/重新授权。
- **F3 独立 recon 队列/预算**：recon 用独立 job 类型与计数账本，不与交互 `speechMaxCallsTotal`/speech 槽共用；为交互请求保留配额/优先级；标签/分离也有全局滚动上限；背压/合并重复任务；超限返回 `reconStatus:'deferred_budget'` + coverage unknown；幂等键包含 contentHash + plan/analyzer/model/params/budget version；不自动重试风暴。
- **F4 取消/归属**：recon job 持久化 owner（sessionId/turnId）；turn abort/session close 取消 queued/running recon，释放模型/临时文件；通过现有工具可选参数或设置/宿主（不新增第六工具）提供取消；测试 media_open 返回 partial+job 后 abort 不继续跑。
- **F5 open 全文件成本计入预算**：全文件 SHA-256 + 两次全文件 ffmpeg 结构扫描（silence/scene）也计入 open/recon 预算；设置 decoded duration/bytes 上限；超预算返回 probe-only/partial + 明确 “recon not run”；不声称“快速/轻量”；测量大文件成本。
- **F6 保留/清理覆盖 recon 与 host 图片**：维护分页使用 cursor（不能只扫最旧 100 个 asset）；读取/复用按明确 TTL 或 touch 刷新锚点；recon 行/缓存纳入 purge cascade；记录 recon 产生的 host image attachment IDs，purge 时通过宿主 API 删除或使用 transient image blocks；测试 >batchSize 与 host 附件清理；明确 session-log 限制。
- **F7 可关闭/明确拒绝路径**：Settings 提供可写 recon 开关（固定 Remote intent，立即生效，关闭时取消 in-flight）；工具可选 `recon:false`（host-verified session opt-out）；优先级/审计；测试“用户明确不要分析”生效。
- **F8 昂贵 confirm 不能由模型自证**：`confirm:true` 必须由宿主验证的用户确认（turn token/UI）而非模型布尔；自动 recon 不得诱导模型自行确认；每 turn 硬上限独立于模型；E13 对抗测试尝试 confirm 升级并断言 0 次未授权花费。
- **F9 输出上下文数字上限**：使用 §3.1 的 `reconMaxObservations`/`reconMaxObservationChars`/`reconMaxTotalChars` 及 per-turn 帧/像素/字节上限；截断标 truncated/coverage unknown；不重复发送已缓存的 observations，除非用户请求。

## 6. 与 v1 spec 的关系

- 这是**显式需求变更**，已由 [ADR-0014](../adr/0014-default-media-reconnaissance.md) 记录，并修订 ADR-0009 第4条中“`media_open` 只探测、默认不自动做 ASR/语义分析”的默认行为；实现时须同步更新 spec/ADR 相关说明而不是静默改变：
  - `media_open` 仍不跑重型/全量分析；默认在 `reconWaitMs` 内等待有界 recon，超时返回 partial + job；
  - `media_overview` 默认读取/等待同一 recon，不要求确认；整片索引仍要求确认；
  - 仍固定五个工具，无新工具；无新模型依赖；不写 memory。
- 若媒体较大导致默认短等待未完成，保持 `media_open` 返回 partial + job 并提示 `media_overview` 继续；不要打开大文件无限阻塞。

## 7. 实现落点（建议）

- `contracts.ts`：`MediaReconnaissance`/`MediaReconObservation` DTO、`reconEnabled`/预算配置、`media_open` 结果字段、`media_overview` 结果字段。
- `service.ts`：`media_open` 登记后默认 `enqueueRecon(mediaId)`（复用现有后台 job/队列/取消/检查点/预算）；`media_overview` 等待/读取 recon；采样计划与证据写入现有 SQLite（schema v7 或派生视图表）；失败降级/缓存/清理。
- `inspect.ts`/`speech.ts`/`tags.ts`/`analyzers.ts`：复用现有抽帧/转写/标签/场景分析，不新建分析器；recon 只调度有限窗口；选择窗口用 VAD/场景/变化密度（见视觉采样方案）。
- `tools.ts`：`media_open` 结果提示 `reconJobId`/`reconnaissance`；`media_overview` 返回 `reconnaissance`；tool description 明确默认侦察流程；不新增第六个工具。
- `contracts.ts`/通知/测试：更新 `MEDIA_OPEN_NOTICE`（当前“never runs speech recognition, a local model or a heavy analyzer”与默认 recon 冲突）、`indexing.state`/`heavyAnalysis`、locale/README/契约版本及现有测试期望。
- `eval/`：E13 金标/指标/真实 DSH 验收（无问题场景：open→overview 给出带时间/证据的摘要与覆盖限制）；测试提示注入（转写/字幕/OCR/标签/文件名/元数据）、越权路径、取消/超时/无模型/失败降级/元数据误导/音画冲突/抽样遗漏/多附件/缓存复用/不泄露路径。

## 8. 参考

- 本地：[media-adaptive-frame-sampling-plan.md](media-adaptive-frame-sampling-plan.md)、[av-processing-cost-efficiency.md](../research/av-processing-cost-efficiency.md)、[audio-processing-efficiency-frontier.md](../research/audio-processing-efficiency-frontier.md)、[ticket-29-eval-acceptance.md](../implementation/media/ticket-29-eval-acceptance.md)
- 红队：[media-reconnaissance-red-team.md](../research/media-reconnaissance-red-team.md)、[ADR-0014](../adr/0014-default-media-reconnaissance.md)
- 外部：[AKS](https://arxiv.org/abs/2502.21271)、[FOCUS](https://arxiv.org/abs/2510.27280)、[FastVID](https://arxiv.org/abs/2503.11187)、[V*](https://arxiv.org/abs/2312.14135)、[LLaVA-UHD](https://arxiv.org/abs/2403.11703)

### 5.3 第 2 轮安全红队补充（r2-security）

- **Taint 沿任务树/委托传播**：per-Session taint 可被子代理/委托、调度、代码执行包装与出站读工具（web_search/web_fetch 的 query/URL）绕过。要求 host-owned、单调的 taint 标签沿任务树/agent lineage 传播到 spawned/forked/resumed Agent、compaction 与后台 continuation；委托/调度/代码执行/出站请求都是传播/sink；需要绑定具体下游动作与目标的 fresh user confirmation，否则阻止；E13 添加诱导委托与通过 search/fetch 参数外泄的对抗用例，断言未确认子代理副作用为 0、媒体诱发的出站数据为 0。
- **图像上传许可必须在 provider 出口**：插件只能在工具前看到 inputModalities，不能控制后续 model request 的 endpoint/account/tenant/credential，也没有 `saveImages`=上传许可的保证。要求 host/provider adapter 在请求序列化时（实际端点/凭据/租户/模型/策略已知处）执行 conditional-media 门控；自动媒体帧上传需 explicit per-session opt-in；route/account/policy 变更或 consent 缺失时序列化 text-only fallback；插件只拿 boolean/policy 决策，不能把 saveImages 能力当作已同意；E13 在 tool 返回后改变 route 断言第二个 provider 收不到图像字节。
- **图像块与 frame_observation 也有 provenance/taint**：原始 image content block 没有 source/trust/evidence 字段，pixel 内可含指令；`text?: string`/`limits: string[]` 也没有字段级 origin。要求宿主 content block 带 out-of-band metadata（origin:'tool_media'、trust:'untrusted_media'、mediaId、evidenceId、frame hash/time）并触发 taint；`frame_observation` 必须来自宿主所有的隔离提取 API（无工具/无任务上下文、固定输出 schema、签名/证明绑定 frame hash+PTS+model/run+prompt version，类型 `model_inferred_from_frame`，永不标 observed，缓存则 quarantine）；否则 VLM 描述仅保持会话本地、重看原始帧。E13 加 pixel-only 注入与污染 cached frame_observation 跨会话复用测试。
- **持久 grant 与 turn 轮换/forks**：turn-bound grants 与异步 recon 冲突：turn 结束后新 turn 无原始附件，旧 grant 不能仍被接受、合法 overview 又不能被拒。分离“来源 provenance（哪一 turn 用户给了来源）”与 host-issued durable revocable grant capability（principal、mediaId/source、allowed ops、expiry、session-lineage scope）；同一 session 正常 turn 轮换视为继续有效或显式续授，跨 session/fork 默认拒绝；给后台 job 发 job-scoped attenuated capability；在 MediaService/store 每个 public read/mutation（含直接 ctx.copilotMedia 调用）用 host-resolved caller identity 强制校验，不能只靠 tool adapter/可选参数。测试：turn1 timeout→turn2 overview 成功；foreign/resumed/forked 拒绝直到 reauth；直接 service 调用无 grant 失败。
- **缓存/幂等键按 owner 拆分**：全局 `contentHash+...` 幂等键会让第二 session 未 opt-in 就 join/读取第一 session recon job。拆分：(a) content-addressed raw analyzer artifacts（contentHash+analyzer/model/params version，仅在调用方有自己 grant/opt-in 后复用）；(b) recon jobs/observations 按 principal/session/task lineage 拥有与键控，永不跨 owner 加入；purge/cancel 权限归属明确。测试两 session 相同 bytes：opt-in 前无 job 可见/结果复用；opt-in 后仅 raw artifacts 复用，各自授权/生命周期仍独立。
- **第3轮发布门**：宿主未提供 agent-lineage taint/确认、provider request-serialization 级图像许可门控，或本插件的 MediaService/store 级 grant 校验尚未实现前，默认自动 recon 不得发布启用；只能 explicit-user-request 或 text-only 隔离/关闭。E13 必须证明控制存在。
- **第3轮 taint 生命周期**：host-owned 单调 taint；模型/媒体不得清除或改写；仅 host 在用户显式重置/新 clean task 且 untrusted context 不再进入时可清除并审计；用户可对具体动作 fresh confirmation。`authorizationFromExec` 只是来源 provenance；durable grant capability 独立、host-issued、可撤销，两者均校验。

## 9. 原型实测（2026-12-23）

- 问题：固定小预算下，“3 段真实转写 + 4 张关键帧”能否支撑一屏有用的概览？
- 样本：Bilibili 公开 TED 演讲视频前 75.1 秒（480p）；下载到仓库外 scratch，未提交。
- 实测：3 段 8 秒音频窗口（共 22.53 秒，30.0%）+ 4 张关键帧（6.033/24.033/45.067/66.100 秒）；打开 581ms、抽帧 735ms、总耗时约 9.1 秒（真实 Whisper Q5_0 CUDA）。
- 结果：能支撑一屏**明确标注为部分**的概览：追求快乐的旧信念 → 读积极心理学研究生 → 数据称追逐快乐可能让人不快乐 → 客观条件变好但更多人无助的对照。局限：窗口把两句截断；部分关键主张来自画面字幕（不是听到的）；画面还有中文字幕、单词注释、搬运水印和推广文案，不能当演讲内容。
- 结论：**流程可行，足以进入 `/to-spec`；不需要再做一轮 UI 原型**。原型脚本与复现说明在一次性分支 `prototype/media-recon-pilot`（`a93b907`），不留在 main。

