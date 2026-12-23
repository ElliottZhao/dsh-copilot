# 默认媒体侦察（Reconnaissance）设计：无问题也先看先听，给出内容大意与关注点

- 日期：2026-12-23
- 状态：需求已确认（2026-12-23 访谈）；设计待实现与验证
- 背景：用户要求把视频交给插件后，即使没有具体问题，也应基于**真实看过的画面/听过的音频**给出大致内容与值得关注的重点；不得用文件名、元数据、发布页面/描述当内容依据。
- 关联：[ADR-0014 默认媒体侦察](../adr/0014-default-media-reconnaissance.md)、[媒体子插件设计共识](media-subplugin-consensus.md)、[ADR-0007](../adr/0007-independent-media-evidence-layer.md)、[ADR-0008](../adr/0008-no-python-hybrid-local-audio-runtime.md)、[ADR-0009](../adr/0009-media-evidence-coverage-and-tool-contract.md)、[ticket-19-host-tracer.md](../implementation/media/ticket-19-host-tracer.md)、[ticket-20-asr-read.md](../implementation/media/ticket-20-asr-read.md)、[ticket-22-media-inspect.md](../implementation/media/ticket-22-media-inspect.md)、[ticket-29-eval-acceptance.md](../implementation/media/ticket-29-eval-acceptance.md)、[media-adaptive-frame-sampling-plan.md](media-adaptive-frame-sampling-plan.md)

## 0. 决策摘要

- **需要新增默认的“有界全局侦察”阶段**，不再把默认体验限制为“结构目录 + 等提问”。
- **不新增第六个工具**：沿用 `media_open` 与 `media_overview`。`media_open` 仍先返回轻量探测，同时**默认自动启动**一个受硬预算约束的 recon 后台任务；`media_overview` 默认等待/读取该 recon（短等待）并返回 `reconnaissance` 侦察包。`media_overview` 不应再需要用户确认才做这轮小成本侦察；整片索引/高成本分析仍需 `confirm:true`。
- **插件不凭空生成“看完整个视频”的语义结论**：插件负责用真实 ASR/音频标签/画面关键帧产生带时间与证据 ID 的侦察观察；主代理据此写简短大意与关注点；若插件持久化摘要，必须作为 `basis:'inferred'` 的派生观察，并引用全部证据 ID。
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
- **复用**：跨会话复用概览结果；源文件变化时失效，并按保留规则清理。

## 1. 现状为何不符合需求

- 当前 `media_open` 只做授权、哈希、ffprobe 与轻量结构分析（静音/镜头切点），不加载 ASR/标签/说话人/视觉模型；`media_overview` 默认只给结构/覆盖目录，除非查询/确认触发分析。因此用户仅“给出视频”时，插件没有实际听过/看过内容。
- 当前 spec 的原则是“按需分析，避免打开即重型模型”，这对成本很重要；但不能成为没有全局内容概览的理由。正确折中是**有界侦察**：少量真实取证 + 明确覆盖限制，而不是全量 ASR/全量抽帧。

## 2. 触发与工具语义（不新增工具）

### 2.1 `media_open`

- 保持快速返回：来源授权、哈希去重、ffprobe、轻量结构探测。
- 登记成功后**默认自动入队 recon 任务**（返回 `reconJobId`/`reconStatus:'queued'`）；不阻塞 `media_open` 返回。若媒体很短且预算内，可等待 `reconWaitMs`（默认小值、可配置）后返回已完成状态。
- 结果增加 `reconnaissance` 摘要/指针；不把任何路径/凭据/原始内容塞进 `media_open` 返回。

### 2.2 `media_overview`（默认 recon 读取入口）

- 默认调用不需要 `confirm` 即执行/等待**有界 recon**（受 §3 的 recon 专用预算；不是整片索引）。
- 返回 `reconnaissance`：状态、采样窗口、每条观察（时间/证据 ID/短文本/类型/分析器）、覆盖摘要、限制说明。
- 若 recon 尚未完成：在 `reconWaitMs` 内等待；超时返回 `status:'running'` + `jobId` + 已完成的观察，主代理可稍后重读；不谎称完成。
- 显式 `confirm:true` 仍可用于更大范围/整片索引；recon 自身不需要确认，因为它是固定小预算、可在配置中关闭（`reconEnabled:false`）的默认行为。
- 工具描述（tool description）必须明确：**打开后先调用 `media_overview` 获取默认内容侦察**，避免主代理只 `media_open` 就结束。

## 3. Recon 预算与采样计划

### 3.1 专用预算（可配置；起始值须经评测后冻结，不是 SLA）

新增 recon 配置（建议名）：`reconEnabled`（默认 true）、`reconWaitMs`、`reconMaxAudioMs`、`reconMaxAudioWindows`、`reconMaxFrames`、`reconMaxTotalPixels`、`reconMaxWallMs`、`reconMaxCalls`、`reconMaxVramBytes`、`reconMaxScenePoints`。所有值受现有硬上限约束。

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
  status: 'complete' | 'partial' | 'running' | 'unavailable',
  jobId: string | null,
  sampled: { audioWindows: MediaInterval[]; frameTimesMs: number[]; sampledAudioMs: number; totalDurationMs: number },
  coverageUnknown: boolean,
  observations: Array<{
    kind: 'transcript' | 'frame' | 'audio_tag' | 'scene' | 'speaker';
    streamId: string;
    interval: MediaInterval;
    evidenceIds: string[];
    text?: string;        // 逐字转写/标签/短观察；不是模型总结
    basis: 'observed' | 'inferred';
    analyzerId?: string; analyzerVersion?: string; model?: string; runId?: string;
  }>,
  limits: string[];       // 采样覆盖率/未验证/失败/能力不足说明
  notice: string;         // 明确“基于真实采样观察，不是整片已看/已听”
}
```

- `reconnaissance` 的原始观察来自现有 transcript/frame/audio_tag/scene evidence；每条都必须有 evidenceId 与时间；`basis` 区分观察/推断。
- 若后续把主代理的短摘要持久化：单独存为 `recon_summary`/`visual_observation` 的 `basis:'inferred'` 派生记录，含模型/版本/runId、输入 evidenceIds、生成时间；可被新观察补充但不覆盖旧证据；不能作为唯一事实源。
- 插件返回的 `reconnaissance` 可以附带**抽取式线索**（如重复关键词/主题候选/时间分布），但不得伪装为语义结论；自然语言大意由主代理依据观察与 evidence ID 写，或在评测后作为 inferred 派生记录保存。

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

## 6. 与 v1 spec 的关系

- 这是**显式需求变更**：v1 原设计强调 `media_open` 只轻量、默认不自动做 ASR/语义分析；本补丁要求默认有界侦察。实施前应更新对应 spec/ADR 决策记录，而不是静默改变：
  - `media_open` 仍不跑重型分析；默认入队一个有界 recon 后台任务；
  - `media_overview` 默认读取/等待 recon，不要求确认；整片索引仍要求确认；
  - 仍固定五个工具，无新工具；无新模型依赖；不写 memory。
- 若需要“单次 `media_open` 返回前就完成摘要”的产品体验，可将 `reconWaitMs` 调大或让 `media_open` 等待有界 recon；默认建议保持快速返回 + `media_overview` 读取，避免打开大文件被卡住。

## 7. 实现落点（建议）

- `contracts.ts`：`MediaReconnaissance`/`MediaReconObservation` DTO、`reconEnabled`/预算配置、`media_open` 结果字段、`media_overview` 结果字段。
- `service.ts`：`media_open` 登记后默认 `enqueueRecon(mediaId)`（复用现有后台 job/队列/取消/检查点/预算）；`media_overview` 等待/读取 recon；采样计划与证据写入现有 SQLite（schema v7 或派生视图表）；失败降级/缓存/清理。
- `inspect.ts`/`speech.ts`/`tags.ts`/`analyzers.ts`：复用现有抽帧/转写/标签/场景分析，不新建分析器；recon 只调度有限窗口；选择窗口用 VAD/场景/变化密度（见视觉采样方案）。
- `tools.ts`：`media_open` 结果提示 `reconJobId`；`media_overview` 返回 `reconnaissance`；tool description 明确默认侦察流程；不新增第六个工具。
- `eval/`：E13 金标/指标/真实 DSH 验收（无问题场景：open→overview 给出带时间/证据的摘要与覆盖限制）；测试取消/超时/无模型/元数据误导/缓存复用/不泄露路径。

## 8. 参考

- 本地：[media-adaptive-frame-sampling-plan.md](media-adaptive-frame-sampling-plan.md)、[av-processing-cost-efficiency.md](../research/av-processing-cost-efficiency.md)、[audio-processing-efficiency-frontier.md](../research/audio-processing-efficiency-frontier.md)、[ticket-29-eval-acceptance.md](../implementation/media/ticket-29-eval-acceptance.md)
- 外部：[AKS](https://arxiv.org/abs/2502.21271)、[FOCUS](https://arxiv.org/abs/2510.27280)、[FastVID](https://arxiv.org/abs/2503.11187)、[V*](https://arxiv.org/abs/2312.14135)、[LLaVA-UHD](https://arxiv.org/abs/2403.11703)
