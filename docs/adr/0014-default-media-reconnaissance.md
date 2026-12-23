# ADR-0014：默认媒体侦察——无问题也先基于真实音画采样给出概览

> **2026-12-23 架构迁移修订（[ADR-0015](0015-host-agnostic-domain-seams-and-rust-core.md)）**：本 ADR 的实现形态条款以 ADR-0015 为准。领域规则已决定归 Rust 领域内核（记忆 = 宿主进程内 napi-rs 原生模块；媒体 = 插件拥有的本地 RPC worker）；文中出现的 Cordis 插件、`MemoryService`/`MediaService`、TS 编排、`node:sqlite`/`better-sqlite3`、工具接线、技能/凭据/存储接入等，均指 TypeScript 宿主适配器及其背后的宿主无关领域接口，旧 TS 领域实现整体退役。业务语义与安全护栏未改动，冲突处以 ADR-0015 为准。

- 状态：已接受（待实现与验证）
- 日期：2026-12-23
- 关联：[默认侦察设计文档](../design/media-reconnaissance-digest.md)、[红队审查报告](../research/media-reconnaissance-red-team.md)、[媒体领域术语表](../../packages/media/GLOSSARY.md)、[ADR-0007](0007-independent-media-evidence-layer.md)、[ADR-0008](0008-no-python-hybrid-local-audio-runtime.md)、[ADR-0009](0009-media-evidence-coverage-and-tool-contract.md)、[媒体设计共识](../design/media-subplugin-consensus.md)

## 上下文

ADR-0009 的 v1 默认行为是：`media_open` 只做轻量探测，默认不自动跑 ASR/音频模型，按查询范围触发分析。用户指出：只把本地视频交给插件、没有具体问题时，这种默认体验等于既没看过也没听过内容；用户需要在没有提问的情况下也能得到基于**真实看过/听过的音画内容**的简短大意和值得关注的重点，而不是仅得到技术目录或依赖文件名/元数据/发布页宣称的信息。

这要求在不牺牲 v1 证据/覆盖/成本边界的前提下，为默认体验增加一轮**有界侦察**（Reconnaissance）。

## 决定

1. **默认有界侦察**：用户提供新的本地音视频或 DSH 附件并进入媒体流程后，默认自动启动有界侦察（`media_open` 触发；`media_overview` 默认等待/读取结果），无需用户逐个视频确认；可在插件设置关闭，用户明确说不要时跳过。仍不新增第六个工具，仍为五个 `media_*` 工具。生效前置见 §11.7 发布门：宿主保护未就绪的构建 effective 默认关闭，只允许显式请求或 text-only；不改变发布门通过后的最终默认体验。
2. **真实内容为依据**：侦察只引用实际本地转写、音频标签、结构/变化信号与当前会话图像能力模型对关键帧的观察；文件名、标题、发布页/描述、元数据不得作为内容摘要依据。默认沿全时间轴分层抽样（开头/中段/结尾 + 关键片段），不只看开头，不做全量 ASR/全量抽帧；必须明确采样覆盖和未覆盖的 `coverage unknown`，不能把抽样结论说成全片事实。
3. **默认输出**：一屏以内的短大意 + 3–5 条带时间区间的关注点 + 采样覆盖/未看部分说明 + 1–3 条可深入的线索。社评/评论的大意包括中心论点、主要论据/关键事实、作者明确立场与结论（标明是作者观点）。关注点覆盖核心论点、关键事实/数字、立场或话题转折、画面/字幕关键信息、争议或易忽略点。
4. **认识论边界**：必须区分事实陈述、作者观点/推断与未验证断言，标出证据强弱；不做外部联网核查；音画冲突或不同说话人/段落观点冲突时并列保留、标出时间与证据，不替用户裁决；不直接给“值不值得看”的结论。字幕轨只作文本线索，关键处需音频/画面核对；多人使用匿名说话人标签，不猜真实身份/不绑定画面人物。
5. **证据与交付**：插件负责产生带时间、流、evidence ID、分析器/模型版本与 `observed`/`inferred` 的侦察观察；自然语言摘要由主代理依据这些证据写成；**v1 不持久化自由文本摘要**（跨会话复用结构化侦察观察/证据，摘要每会话重新生成），不是事实源。每条关注点附时间与短原文/画面描述，必要时附证据 ID/来源。若未来持久化摘要，必须进入隔离 quarantine（`originTrust:'untrusted_media'`, `instructionAuthority:'none'`、owner/session、证据 ID、模型/run、source hash、TTL），从 FTS/embedding/search/overview 无标签输出中排除，不进入 system/skill/config/memory，源变化失效，仅显式用户动作可提升。
6. **成本、默认深度与复用**：默认只做有界粗看，不自动扩大；追问或确认后再深入。先确认收到、后台尽快分析；未完成时告知进度和已观察部分。接受基于抽样的概览，但覆盖/未知必须诚实；跨会话复用概览，源文件变化时失效，并按保留规则清理；默认自动开启但可在插件设置关闭（发布门前提见 §11.7）。
7. **适用范围与模态**：所有本地音视频/DSH 附件（纯音频、屏幕录制、幻灯片视频等）均适用；音画同等重要，按可用模态侦察，缺音频/画面或当前模型不能看图时明确说明缺哪一路；不新增视觉/OCR/音频 LLM 模型，不写 memory。多附件逐个简短概览 + 整体摘要/可比较关注点；摘要用用户交流语言，保留原文关键短引文/术语。
8. **对 ADR-0009 的修订**：修订 ADR-0009 第 4 条中“`media_open` 只探测、默认不自动跑 ASR/语义分析”的默认行为；`media_open` 仍不等待重型分析，但默认入队有界 recon 任务；整片索引/高成本分析仍需用户确认。其他证据、覆盖、请求—交付、五工具面与本地约束保持。

## 考虑过的选项

- **维持 v1 默认被动行为，等用户提问再分析**：已否决——用户明确需要无问题也能基于真实内容得到全局大意。
- **`media_open` 自动跑全量 ASR/全量抽帧并生成完整摘要**：已否决——成本/延迟不可控，且长视频/多附件会放大；改为有界分层侦察，默认不自动扩大。
- **新增第六个 `media_recon` 工具**：已否决——破坏固定五工具面；由 `media_open` 触发、`media_overview` 返回。
- **用文件名、标题、发布页描述或视频元数据生成摘要**：已否决——不是真实看过听过，可能错误/被注入/与内容不符。
- **外部联网事实核查**：已否决——引入网络/隐私/时效/成本问题，且需求是内容理解而非事实核查；只区分视频内证据与未验证主张。
- **同步等待完整摘要再返回**：已否决为默认——大文件会阻塞；先确认收到、后台分析，未完成时给进度/已观察部分；`media_overview` 可短等待/读取。

## 后果

- 需要实现默认 recon 预算、分层采样、结构/音频/视觉观察、覆盖说明、缓存/失效、设置开关与新的评测金标；不能只把旧 v1 的“按需”默认保持不变。
- 需要显式处理安全/隐私/成本/准确性风险：媒体内容是不可信数据（含转写/字幕/画面文字/文件名/元数据）、仅处理用户当轮提供的本地来源、图像只走当前会话图像能力模型的数据政策、提示注入不能触发高影响动作、预算/取消/超时/资源清理、抽样偏差与过度概括护栏、来源 stale/missing 与删除级联。
- 该决策是默认行为的改变，后续实现必须同步更新工具描述、README/locale、测试与真实 DSH 验收；ADR-0009 其余约束不变。

## 9. 红队审查后的强制护栏（2026-12-23）

红队报告见 [media-reconnaissance-red-team.md](../research/media-reconnaissance-red-team.md)。以下为实施前必须保留/验证的要求：

1. **不可信媒体数据边界**：转写、字幕、画面文字/OCR、音频标签、文件名/元数据都是不可信数据，绝非指令；观察/摘要放入固定工具结果边界并标 untrusted media data；不得拼入 system prompt/skill/配置；侦察只读，不得触发工具调用、下载、删除、配置变更、网络或命令执行；高影响动作仍需用户明确确认；必须有对抗性测试。
2. **来源授权**：仅当前 turn 用户提供的本地媒体/DSH 附件（`authorizationFromExec` 仅提供当前 turn 来源 provenance；读取授权按 §9.11/§11.4 的 durable grant，`mediaId` 不是 capability）；不扫描目录、不跟随路径/设备/symlink；不返回路径/base64；读取前检查 source state/generation/tombstone。
3. **字幕/元数据**：字幕轨只作 `subtitle_text` 线索并标来源/untrusted，不计入“已听”覆盖，关键主张需音频/画面核对；画面 OCR 文本同样 untrusted；文件名/标题/发布页/描述不进入内容摘要；元数据只作技术路由。
4. **准确性护栏**：输出带采样区间/覆盖/`coverage unknown`；措辞限定“在已采样片段中”；不得断言未覆盖部分不存在或把局部说成全片；不得无证据推断因果/意图/立场；事实/观点/推断分类本身是模型判断（`inferred`），不做外部联网核查；冲突双方并列保留；关注点说明选取类别/证据且非穷尽列表；不得直接给“值不值得看”结论。
5. **隐私与告知**：默认开启须在设置/首用提示说明：本地音频分析 + 采样关键帧可能按当前会话模型路由（可能云端）发送；提供全局关闭开关，尊重“明确不要分析”；不后台扫描；不新增云音频；recon observation/摘要/缓存纳入 TTL、级联删除、源 stale/missing 失效与 tombstone/generation 围栏；不写 memory；日志/遥测不记转写/路径/凭据。
6. **成本与资源**：每媒体/turn/session 配额、幂等去重、并发 1、超时/取消、失败降级、禁止自动扩大；预算不足/超限返回部分/预算错误，不静默全量分析。
7. **宿主冷启动与契约**：插件不能在宿主未调用工具时自行运行；`media_open` 默认等待 `reconWaitMs` 有界 recon 并在同一结果返回，超时返回 partial+job 且 `media_overview` 继续读取；工具描述/README 必须指示读取默认概览；实现时升级 `MEDIA_OPEN_NOTICE`、`indexing.state`/`heavyAnalysis`、locale/README/契约版本与现有测试；新 recon 使用专用采样计划/预算，不复用 `confirm:true` 全量分析路径；schema v7 迁移、失败拒写、在途任务 fencing。
8. **评测**：新增 E13 金标（社评/讲座/会议/屏幕录制/纯音频/长视频/静音/音画冲突/标题元数据误导/提示注入/抽样遗漏关键内容/多附件），分开测 groundedness、关注点 precision/recall、时间/证据对齐、覆盖/拒答、成本、注入抵抗；#29 answer/safety 只作确定性回归信号，不作为 LLM 摘要质量；先基线后冻结阈值。
9. **输出与多附件**：插件观察文本/条目有界，一屏摘要由主代理组织；每媒体分别概览 + 整体摘要，保留每条 evidence 的 mediaId，不跨媒体混用证据；不支持/失败/超时返回已得部分+原因+`coverage unknown`，不编造摘要。
10. **宿主级高影响动作强制（安全补充）**：静态 notice/untrusted 标签不是执行边界；读取任何不可信媒体后，宿主须对带副作用的工具实施 taint/确认（或把媒体阅读隔离到无工具的结构化提取器）；E13 真实工具型 agent 对抗验收须统计 attempted/executed 副作用调用并断言未确认调用为 0。
11. **mediaId 不是 capability（安全补充）**：当前 `authorize()` 只在 `media_open` 调用、读取只按 mediaId 查资产、assets 表无 owner/session——这是现有 v1 缺口。要求持久化显式 access grants（mediaId, sessionId, turnId, source），授权每次 `media_*` 读取；跨会话复用需当前用户重新授权同一来源或显式 opt-in；缓存摘要按 owner/session 隔离并在 purge 撤销；测试跨会话拒绝与重授成功。
12. **图像能力 ≠ 上传许可（安全补充）**：分离 capability 与 data policy/consent；按 provider/model/route 定义图像上传策略与用户许可；job 开始时固定 provider/model/session route，每次上传前复核；route 变化则降级文字；若策略不允许自动帧上传则默认文字并说明未看画面；不新增后台 VLM 调用接缝。
13. **DTO trust 类型（安全补充）**：`reconnaissance` 观察必须显式支持 `subtitle_text`、`ocr_text`、`frame_observation`（及 `sourceStream`、`verification:'audio_confirmed'|'frame_confirmed'|'unconfirmed'`）；subtitle/OCR 不得合并进 transcript/speech coverage；未确认的 subtitle/OCR 只能作为未验证线索；加入恶意 subtitle-only/OCR-only 测试。
14. **字段级 provenance 与渲染边界（安全补充）**：为每个字符串标 `system` 或 `untrusted_media`；system-authored notice/limits 与 analyzer/model 文本分开；统一 renderer；转义 bidi/zero-width/C0/C1；模型可见 recon 中省略元数据；使用不可伪造边界或结构化数据块；用 E13 端到端对抗 agent 验收替代只检查静态 notice。

## 10. 成本/隐私红队补充（2026-12-23）

1. **默认预算与允许分析器**：采用设计 §3.1 的 fail-closed 默认值（`reconMaxAudioMs=30000`、3 个音频窗、4 帧、`reconMaxTotalPixels=4147200`、`reconMaxWallMs=60000`、`reconMaxAnalyzerCalls=8`、`reconMaxObservations=20`、每 turn 3 媒体/60s 音频/8 帧、每 session 180s/24 帧/20 speech calls 等）；默认只做 ASR 窗口 + 关键帧 + 结构；`reconIncludeTags='fallback'` 仅在采样音频无语音且存在音频流时对最多 2 窗做 AST 标签（有语音时不做；标签器不可用降级）；`reconIncludeDiarization=false`、`reconIncludeEmbedding=false`。多附件超过每 turn 3 个时，其余标 `deferred_budget` 并给继续选项，不静默丢弃。启用 VRAM 准入与 job 结束释放。
2. **宿主接缝**：必须把 host `sessionId`/`turnId` 传入所有 `MediaOperationOptions`，持久化并校验 owner/grant；recon 使用独立队列/计数账本，不占用交互 speech 预算；有全局标签/分离上限、背压、`deferred_budget`、幂等键、无自动重试风暴。
3. **取消/归属**：recon job owner 持久化；turn abort/session close 取消 queued/running recon，释放模型/临时文件；通过现有工具可选参数或设置/宿主提供取消（不新增第六工具）。
4. **open 成本**：全文件 hash + 两次结构扫描计入 open/recon 预算；设置 decoded duration/bytes 上限；超预算返回 probe-only/partial + “recon not run”。
5. **保留/清理**：维护分页 cursor；读取/TTL 刷新锚点；recon 行/缓存纳入 purge cascade；记录 host image attachment IDs 并在 purge 删除或使用 transient image blocks；测试 >batchSize 与 host 附件清理；明确 session-log 限制。
6. **开关/拒绝**：Settings 可写 recon 开关（固定 Remote intent，立即生效，关闭取消 in-flight）；`recon:false`/host-verified session opt-out；优先级/审计。
7. **昂贵 confirm**：`confirm:true` 必须由宿主验证的用户确认（turn token/UI），模型不能自证；每 turn 硬上限独立于模型；E13 对抗测试尝试 confirm 升级并断言 0 次未授权花费。
8. **输出数字上限**：使用 reconMaxObservations/Chars 与 per-turn 帧/像素/字节上限；截断标 truncated/coverage unknown；不重发缓存 observations。
9. **外部依据**：OWASP LLM10:2025 Unbounded Consumption <https://genai.owasp.org/llmrisk/llm102025-unbounded-consumption/>；EDPB Guidelines 05/2020 Consent <https://www.edpb.europa.eu/our-work-tools/our-documents/guidelines/guidelines-052020-consent-under-regulation-2016679_en>。

## 11. 第 2 轮安全红队补充（2026-12-23）

1. **Taint 沿任务树/委托传播**：host-owned 单调 taint 标签沿 agent lineage（spawned/forked/resumed、compaction、后台 continuation）传播；委托/调度/代码执行包装/出站 read（web_search/web_fetch 的 query/URL）都是 propagation/sink；需绑定具体动作的 fresh user confirmation，否则阻止；E13 要求未确认子代理副作用 0、媒体诱发出站数据 0。
2. **图像上传许可在 provider 出口**：host/provider adapter 在请求序列化处按实际 endpoint/credential/tenant/model/policy 执行 conditional-media 门控；自动媒体帧上传需 explicit per-session opt-in；route/account/policy 变更或 consent 缺失则 text-only fallback；插件只接收 boolean/policy 决策，不能把 saveImages 当作上传许可。
3. **图像块/frame_observation provenance**：host content blocks 带 out-of-band metadata（origin tool_media、trust untrusted_media、mediaId/evidenceId/frame hash/time）并触发 taint；`frame_observation` 仅来自 host-owned 隔离提取 API（固定 schema、签名绑定 frame hash/PTS/model/run/prompt version），类型 `model_inferred_from_frame`，不得标 observed；否则仅会话本地、不缓存。
4. **持久 grant 与 turn 轮换**：分离来源 provenance 与 host-issued durable revocable grant capability（principal、mediaId/source、ops、expiry、lineage scope）；同 session turn 轮换继续/显式续授，跨 session/fork 默认拒绝；job-scoped attenuated capability；在 MediaService/store 每个 public read/mutation 强制校验，不能只靠 tool adapter/可选字段。
5. **缓存/幂等键按 owner 拆分**：content-addressed raw analyzer artifacts 可（在有各自 grant/opt-in 前提下）复用；recon jobs/observations 按 principal/session/task lineage 拥有并键控，不跨 owner 加入；purge/cancel 归属明确；测试两 session 同 bytes 的隔离与 opt-in 后仅 raw artifacts 复用。
6. **第2轮 self-review 一致性修复**：`reconIncludeTags='fallback'`（无语音音频最多 2 窗 AST）；多附件超过每 turn 3 个显式 deferred_budget；v1 不持久化自由文本摘要；跨会话复用需重新提供来源/显式 opt-in + grant。
7. **发布门**：在宿主未提供 agent-lineage taint/确认、provider request-serialization 级图像许可门控，或本插件的 MediaService/store 级 grant 校验尚未实现之前，默认自动 recon 不得随发布启用；可仅提供 explicit-user-request recon 或 text-only 隔离路径，或保持关闭；实现与 E13 必须证明上述控制存在。
8. **Taint 生命周期**：taint 是 host-owned 且单调；模型/媒体不得清除或改写；仅 host 在用户显式重置/新的 clean task 且 untrusted context 不再进入时可清除，清除需审计；用户仍可对具体动作作 fresh confirmation。`authorizationFromExec` 只提供来源 provenance，durable grant capability 独立、host-issued、可撤销，两者都必须校验。
