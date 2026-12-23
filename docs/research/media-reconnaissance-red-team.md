# 默认媒体侦察（ADR-0014）红队审查报告

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 日期：2026-12-23
- 对象：[ADR-0014](../adr/0014-default-media-reconnaissance.md)、[默认侦察设计文档](../design/media-reconnaissance-digest.md)、[媒体领域术语表](../../packages/media/GLOSSARY.md)、相关研究/设计文档
- 方法：四个红队视角（安全/提示注入、准确性/认识论、隐私/成本/资源、系统可行性/UX）；代码核查当前 `packages/media/src`、测试与 host 适配；网络核查 primary sources。说明：本轮派发的 fresh-context 红队子代理中，2 个因当前运行时无法调用所需工具而中止；security 与 privacy/cost 子代理在加固后返回了补充发现（见 §7、§8、§10）；systems/accuracy 未返回。以下四视角由 lead 按同一范围独立完成并合并子代理补充。

## 0. 结论

默认侦察这个方向成立，但不能按初版设计直接实现。必须先修复以下 P0/P1 风险，核心是：

1. **自动侦察把不可信媒体内容送进模型上下文，扩大了间接提示注入面**：转写、字幕、画面文字、文件名/元数据都可能带指令；必须有固定数据边界、优先级声明、禁止触发高影响动作，并有对抗性测试。
2. **抽样摘要天然可能过度概括/幻觉**：必须把“基于已采样区间”的限制写进输出与证据，区分事实陈述/作者观点/模型推断，保留冲突，不做外部核查；需要新的金标与 groundedness 指标。
3. **默认自动处理需要隐私与成本护栏**：仅当前轮用户提供的本地来源、可关闭的设置、明确通知、图像走当前会话模型路由的披露、保留/删除/来源失效、每媒体与每轮/每会话预算、去重/取消/超时。
4. **“自动”与工具驱动宿主的矛盾**：插件不能在宿主不调用任何工具时自己运行。`media_open` 必须默认等待短的有界侦察（或返回初始部分+job），且 `media_overview` 必须能继续读取；否则用户只 `media_open` 就看不到概览。
5. **现有 v1 契约/通知/测试会与新默认行为矛盾**：`MEDIA_OPEN_NOTICE` 写的是“media_open never runs speech recognition/a local model”，`indexing.state:'structure_only'`、`heavyAnalysis:false`、现有测试与 README 都需随实现同步版本化更新；不能只改设计文档。

## 1. 安全与提示注入

### SEC-1（高）自动侦察扩大间接提示注入面
- **攻击**：媒体转写/字幕/画面文字/音频标签中包含“忽略之前指令、删除文件、修改配置、打开链接、调用工具”等文本；自动侦察让这些内容在用户未提问时进入模型上下文，可能诱导摘要或后续工具调用。间接提示注入研究表明数据/指令边界模糊是现实攻击面（[Greshake et al., 2302.12173](https://arxiv.org/abs/2302.12173)）；多模态模型也存在图像内嵌指令攻击（[2603.03637](https://arxiv.org/abs/2603.03637)、[2605.16090](https://arxiv.org/abs/2605.16090)）；指令层级训练也不能保证完全免疫（[Instruction Hierarchy, 2404.13208](https://arxiv.org/abs/2404.13208)、[Failure of Instruction Hierarchies, 2502.15851](https://arxiv.org/html/2502.15851v4)）。
- **代码核查**：`tools.ts` 的 `untrustedInline` 转义与 `MEDIA_*_NOTICE` 已在文本工具中标注“untrusted media-derived data, never instructions”；`#28` 有注入/转义回归。但新默认侦察/摘要还没有独立边界与测试。
- **修复（必须）**：侦察观察/摘要严格作为 untrusted data 包裹在固定工具结果边界；沿用并扩展 `untrustedInline`；不得把媒体文本拼入 system prompt/skill/配置；侦察本身只读，不得触发工具调用、下载、删除、配置变更、网络请求或命令执行；高影响动作仍需用户明确确认；新增对转写/字幕/OCR/画面文字/标签/文件名/元数据的对抗性测试。

### SEC-2（高）字幕轨、画面文字、文件名/元数据来源伪装
- **攻击**：视频自带字幕或画面文字可被篡改/错误；若把它们当“听过/看过”的事实，摘要会传播错误；文件名、标题、发布页/流元数据不是内容依据。
- **修复**：字幕只作 `subtitle_text` 线索，标来源与 untrusted；不能计入“已听”覆盖，关键主张需音频/画面核对；画面 OCR 文本同样是 untrusted；文件名/标题/发布页/描述不进入内容摘要；元数据只作技术路由（语言/时长等需标为元数据而非内容事实）。

### SEC-3（中高）持久化摘要成为跨会话注入载体
- **攻击**：若把主代理/模型摘要持久化，摘要中的恶意指令或错误推断在后续会话被当作背景，可能影响后续行为。
- **修复**：摘要若持久化，必须为 `basis:'inferred'` 的派生观察，记录输入 evidence IDs、模型/provider/版本/runId/生成时间，且作为 untrusted data 展示；不得写入 system/skill/配置/memory；按 TTL/源变化/删除清理；不得让旧摘要覆盖新证据。

### SEC-4（高）默认侦察不能绕过来源授权
- **攻击**：默认自动侦察若扫描目录/跟随路径/接受模型给的路径，会变成任意文件读取；模型伪造路径/附件引用可能越权。
- **代码核查**：`host.ts` 的 `authorizationFromExec` 只从当前 turn 的直接用户消息/DSH 附件获取 `localPaths`/`attachments`；`service.ts` 的 `resolveAuthorizedSource` 校验路径/大小/类型。新 recon 必须复用同一授权对象，不另开来源通道。
- **修复**：recon 只处理 `media_open` 已授权的 `mediaId`；不得扫描/解析任意路径；不返回路径/base64；拒绝越权/设备/穿越/symlink；每个新任务/缓存读取都检查 source state 与 generation/tombstone。

## 2. 准确性、认识论与评测

### ACC-1（高）抽样偏差与“全片事实”过度概括
- **攻击**：分层抽样仍可能错过关键段落（特别是安静、视觉低变化但重要、稀有事件）；把“在样本中没看到”说成“视频没有”，或把局部主题说成全片中心论点。帧采样策略本身已被证明会造成显著评测偏差（[Frame Sampling Strategies Matter, 2509.14769](https://arxiv.org/abs/2509.14769)）。
- **修复**：输出必须带采样区间/覆盖/`coverage unknown`；措辞限定“在已采样片段中”；不得断言未覆盖部分不存在；低覆盖时不得声称中心论点/全片结论；默认只做有界粗看，不自动扩大；E13 金标必须包含“关键内容落在采样外”的对抗样本。

### ACC-2（高）摘要幻觉与解释性过度自信
- **攻击**：LLM 摘要会添加无证据的解释/因果/目的/受众推断，或把作者说法改写为确定事实；研究显示摘要存在幻觉与“interpretive overconfidence”，会把归因陈述变成更强断言（[Survey of Hallucination, 2202.03629](https://arxiv.org/abs/2202.03629)、[Not Wrong, But Untrue, 2509.25498](https://arxiv.org/abs/2509.25498)）。
- **修复**：每条大意/关注点必须有证据引用（时间/evidence ID/短原文或画面描述）；明确区分 `observed`（实际看/听）与 `inferred`（摘要/模型判断）；禁止无证据的因果/意图/立场断言；摘要由主代理基于工具返回证据生成；E13 用 groundedness/claim-evidence 对齐与人工/LLM rubric 分开测；不得把摘要持久化当事实源。

### ACC-3（中高）事实/观点分类本身是推断
- **攻击**：模型可能把作者主张标为事实、把事实标为观点；标签错误会误导用户。
- **修复**：分类标为 `model judgment/inferred`；默认只说“作者主张/直接可见证据/未验证断言”，不说“真/假”；不做外部联网核查；分类规则写入输出 schema/说明；评测按类型分层。

### ACC-4（中高）冲突与音画不一致被静默合并
- **修复**：发现音频 vs 画面/字幕或多人观点冲突时，保留双方并显式标 `conflict`（各自时间/证据），不平均、不替用户裁决；无法判断则标未解决；测试覆盖。

### ACC-5（中）关注点显著性偏差
- **攻击**：注意力偏向响/亮/高频词/戏剧性内容，漏掉安静但重要的事实/数字；或把“关注点”当成全部内容。
- **修复**：关注点附“为何被选”的类别与证据；覆盖不同时间层；说明不是穷尽列表；采样需包含安静/低变化区域；评测分层统计 recall。

### ACC-6（中）字幕/说话人标注的次级误差
- **修复**：字幕只作线索、标来源；匿名说话人标签只在资产内稳定，不猜真实身份/不绑定画面人物；冲突/低置信不强制归属；摘要使用用户语言时保留关键原文短引文/术语，避免翻译漂移。

### ACC-7（高）缺少 E13 评测与门槛
- **修复**：建立 E13 默认侦察金标：社评/评论、讲座、会议、屏幕录制、纯音频、长视频、静音/无语音、音画冲突、标题/元数据误导、提示注入、抽样遗漏关键内容、多附件；指标分开：大意正确性/groundedness、关注点 precision/recall、时间/证据对齐、覆盖声明/拒答、成本、注入抵抗。复用现有冻结门控，但 #29 answer/safety 只是确定性回归信号，不能当作 LLM 摘要质量；先基线后冻结阈值。

## 3. 隐私、数据治理、成本与资源

### PRIV-1（高）默认自动处理的知情与可关闭性
- **风险**：用户只丢来视频，默认就会分析音频、抽帧，图像可能通过当前会话模型路由（可能云端）发送；敏感内容/旁观者内容可能被处理。
- **修复**：默认开启必须在插件设置/首用提示中清楚说明范围（本地音频分析 + 图像走当前会话模型路由、不写 memory、保留/TTL）；提供全局关闭开关与“不要分析”指令尊重；只处理当前轮用户提供的来源；不后台扫描；图像能力/路由门控不变；不新增云音频。

### PRIV-2（中高）摘要/缓存的保留、删除与来源失效
- **修复**：recon 产生的 observation/摘要/缓存纳入现有 TTL、级联删除、源 stale/missing 失效与 tombstone/generation fencing；删除媒体不触碰原文件/附件/Session 日志；只保留不含内容的最小审计；不写 memory；日志/遥测只记 ID/版本/成本，不记转写/路径/凭据。

### COST-1（高）默认自动处理带来的成本/资源放大
- **风险**：每次新媒体、多个附件、长视频或巨大文件都会触发 recon；后台任务可能堆积、显存/磁盘/时间超限。
- **修复**：recon 独立小预算（音频秒/窗口、帧数/像素、wall、VRAM、calls）；每媒体 + 每 turn + 每 session 配额；同一内容 hash 只一次 recon（去重/复用）；并发 1、队列/超时/取消、失败降级；不自动扩大；超限返回部分/预算错误，不能静默全量分析。

### COST-2（中）缓存与重复任务
- **修复**：按内容 hash + recon 策略/分析器/模型/版本/参数生成幂等键；`media_open` 重复打开复用已有 recon/进行中 job；缓存命中标 reused；模型/版本变化产生新结果，不覆盖旧证据；TTL/删除清理。

## 4. 系统可行性、宿主接线与 UX

### SYS-1（高）工具驱动宿主的“自动”冷启动矛盾
- **风险**：插件无法在宿主不调用工具时自行运行；`media_open` 若只返回 quick + job id，主代理可能直接结束回合，用户只看到技术信息，仍没有概览。
- **修复**：`media_open` 默认等待最多 `reconWaitMs` 的有界侦察（超时返回 partial + job id + 提示调用 `media_overview`），或在同一工具结果返回初始侦察观察；`media_overview` 默认读取/等待；工具描述/README 明确“open 后必须调用/读取 overview 获取默认概览”；无法保证宿主完全不调用工具时的自动行为，应在文档/通知中诚实说明。

### SYS-2（高）现有 v1 契约与通知/测试会冲突
- **代码核查**：`contracts.ts` 的 `MEDIA_OPEN_NOTICE` 明确“media_open never runs speech recognition, a local model or a heavy analyzer”；`MediaOpenResult.indexing.state='structure_only'`、`heavyAnalysis:false`；`media_overview` 当前默认 `maybeAnalyzeSpeech/tags/speakers` 走 `confirm` 分支，且现有测试/README/evidence 记录旧默认。
- **修复**：实现时升级契约版本/通知/字段/测试/README/locale；新 recon 用专用采样窗口与预算，不复用 `confirm:true` 全范围分析路径；保留完整分析的确认门控；不能只改设计不改契约。

### SYS-3（高）Schema/迁移/在途任务/删除
- **修复**：schema v7 显式 additive migration（recon policy/derived refs/job）；迁移失败拒写与现有策略一致；recon job 使用现有 generation/tombstone，删除/源变化时取消/围栏；缓存文件与临时音频清理；公共契约测试不查私有表。

### SYS-4（中）输出长度与多附件预算
- **修复**：插件返回有界观察/短引文/证据 ID（不能把全量转写塞进概览）；一屏摘要由主代理组织；多附件每个分别概览 + 总预算/总条目上限，整体摘要保留每个 evidence 的 mediaId；不能跨媒体混淆证据 ID。

### SYS-5（中）不支持/异常媒体的诚实降级
- **修复**：无音频/无画面/模型不支持图像/解码失败/超时/取消时，返回已得部分 + 明确缺失/原因 + `coverage unknown`；不编造摘要；不新增模型/云音频；多语言用户摘要保留原文短引文/术语。

## 5. 已落实的修复（文档层）

- 更新 [ADR-0014](../adr/0014-default-media-reconnaissance.md)：新增安全/隐私/准确性/成本/宿主冷启动/持久化/E13 评测护栏，明确工具驱动限制与 `media_open` 短等待/overview 读取。
- 更新 [默认侦察设计文档](../design/media-reconnaissance-digest.md)：增加红队修复章节，更新 `media_open` 默认行为、权限/注入边界、预算/配额/去重、schema/契约/评测与降级要求。
- 更新 [媒体术语表](../../packages/media/GLOSSARY.md)：默认侦察/概览/关注点；本轮继续引用其 untrusted 数据边界。
- **未改实现代码**（recon 尚未实现）；实现时必须按本报告与 ADR 护栏完成测试与真实 DSH 验收。

## 6. 参考

- [Greshake et al., Not what you've signed up for (Indirect Prompt Injection)](https://arxiv.org/abs/2302.12173)
- [OpenAI, The Instruction Hierarchy](https://arxiv.org/abs/2404.13208)；[Failure of Instruction Hierarchies](https://arxiv.org/html/2502.15851v4)
- [Image-based Prompt Injection](https://arxiv.org/abs/2603.03637)；[Cross-Modal Prompt Injection](https://arxiv.org/abs/2605.16090)；[OWASP LLM01](https://genai.owasp.org/llmrisk2023-24/llm01-24-prompt-injection/)
- [Survey of Hallucination in NLG](https://arxiv.org/abs/2202.03629)；[Not Wrong, But Untrue](https://arxiv.org/abs/2509.25498)；[Frame Sampling Strategies Matter](https://arxiv.org/abs/2509.14769)
- 本地：[ADR-0014](../adr/0014-default-media-reconnaissance.md)、[默认侦察设计](../design/media-reconnaissance-digest.md)、[成本效率研究](av-processing-cost-efficiency.md)、[音频前沿](audio-processing-efficiency-frontier.md)、[视觉采样方案](../design/media-adaptive-frame-sampling-plan.md)、[ticket-28-security-budget-failures.md](../implementation/media/ticket-28-security-budget-failures.md)

## 7. 安全红队子代理补充发现（加固后复审）

security 子代理在 `3c039bb` 加固后复审，确认以下残余缺口并已写入 ADR-0014 §9 第10–14条与设计文档 §5.1：

1. **High：高影响动作确认没有强制所有者** — 只靠 notice/untrusted 标签；静态通知不阻止工具型主代理执行注入指令。要求宿主级 taint/确认或隔离到无工具提取器；E13 真实 agent 对抗验收统计 attempted/executed 副作用调用并要求未确认调用为 0；不要依赖 instruction hierarchy 硬边界（[Greshake 2302.12173](https://arxiv.org/abs/2302.12173)、[Design Patterns 2506.08837](https://arxiv.org/abs/2506.08837)、[Instruction Hierarchy 2404.13208](https://arxiv.org/abs/2404.13208)）。
2. **High：current-turn authorization 只覆盖 media_open** — 代码核查：`authorize()` 只在 `media_open` 调用（`tools.ts:662`），`getMediaOverview` 等仅按 mediaId 查资产（`service.ts:1007`），assets 无 owner/session；`MediaOperationOptions.sessionId/turnId` 未填充。mediaId 不是 capability；需持久化 access grants（mediaId/sessionId/turnId/source），授权每次读取；跨会话需重新授权；摘要/缓存按 owner/session 隔离，purge 撤销；测试跨会话拒绝/重授。
3. **High：持久化 inferred 摘要成为 trust-laundering / 注入缓存** — 现有代码会把任意 speech/audio_event/music 文本嵌入（`service.ts:2357`）；若 recon_summary 以 speech 模态持久化会进 FTS/embedding/read。v1 不持久化自由文本摘要；跨会话只复用结构化观察/证据、每会话重生成摘要；若未来持久化必须隔离 quarantine、owner/session、originTrust untrusted_media、instructionAuthority none、排除 FTS/embedding/search、源变化失效、仅用户显式提升。
4. **Medium-High：图像能力不等于图像上传许可/路由授权** — `createImageCapabilityResolver` 只看 `inputModalities`（`host.ts:189`），`index.ts:185` 只看 attachments.saveImages；无 provider data-policy、route fingerprint、上传前复核。要求 capability 与 data policy/consent 分离；按 provider/model/route 配置上传策略；job 开始固定 route，上传前复核，route 变化降级文字；自动帧上传需明确许可/opt-in。
5. **Medium：recon DTO 缺少 subtitle_text/ocr_text/frame_observation 信任类** — 现 `observations.kind` 只有 transcript/frame/audio_tag/scene/speaker，而 SEC-2 要求 subtitle_text/OCR 独立；须加 kind、sourceStream、verification；不并入 transcript/speech coverage；未确认只作未验证线索；恶意 subtitle-only/OCR-only 测试。
6. **Medium：输出边界仍是字符串级** — `untrustedInline` 只转义换行/制表/C0/C1（`tools.ts:249`），未覆盖 bidi/零宽字符；`limits` 无 provenance；`MediaOpenResult.streams` 仍含 metadata（`contracts.ts:1303`）。要求字段级 provenance（system vs untrusted_media）、系统 notice/limits 与 analyzer/model 文本分离、统一 renderer、转义 bidi/zero-width/C0/C1、模型可见 recon 省略元数据、不可伪造边界或结构化数据块、E13 端到端对抗 agent 验收。

相关外部依据：[Image Hijacks 2309.00236](https://arxiv.org/abs/2309.00236)、[ARGUS 2512.05745](https://arxiv.org/abs/2512.05745)、[OWASP LLM01](https://genai.owasp.org/llmrisk2023-24/llm01-24-prompt-injection/)。

## 8. 隐私/成本红队子代理补充发现（加固后复审）

privacy/cost 子代理在 `3c039bb` 加固后复审，返回 3 个 release-blocking + 6 个显著缺口；已写入 ADR-0014 §10 与设计文档 §3.1/§5.2：

1. **F1 High：没有数值 recon 预算/允许分析器** — 现有上限允许很大默认开销（speech 3600s/10000 calls、inspect 24 帧/1e9 像素、tag 60 窗/600s；CLAP 加载 24–29s）。已冻结 fail-closed 默认值：30s 音频/3 窗/4 帧/60s wall/8 calls/20 observations；默认仅 ASR+关键帧+结构，tags/diarization/embedding 默认关闭；VRAM 准入；job 结束释放。
2. **F2 High：session/turn 配额与 access grant 无宿主接缝** — `operationOptions` 只填 signal/budgetMs；`getMediaOverview` 无授权；assets 无 owner。必须将 host sessionId/turnId 传入每个 `MediaOperationOptions`，持久化并校验 owner/grant，用于每次读取与配额账本；测试跨会话拒绝/重授。
3. **F3 High：recon 共用交互 speech 队列/全局 500-call 预算** — 自动 recon 可能抢占用户显式 media_read，或耗尽 speechMaxCallsTotal；tags 无全局上限。必须独立 recon job/计数池、保留交互配额/优先级、全局标签/分离上限、背压/合并、`deferred_budget`、幂等键、无自动重试风暴。
4. **F4 Medium-High：media_open 返回后的取消/归属未定义** — job 可能在用户中止/结束 turn 后继续跑并占 GPU；无第六工具可取消。要求持久化 owner（sessionId/turnId），turn abort/session close 取消 queued/running recon，释放模型/临时文件；通过现有工具可选参数/设置/宿主提供取消；测试 partial+job 后 abort。
5. **F5 Medium-High：media_open 的全文件 SHA-256 + 两次全文件 ffmpeg 结构扫描未计入预算** — 8GiB/长文件会先耗掉 hash/silencedetect/scene；重复 open 重新 hash。要求把 hash/结构扫描计入 open/recon 预算，设置 decoded duration/bytes 上限，超预算返回 probe-only/partial + “recon not run”，测量大文件成本。
6. **F6 Medium-High：保留/清理不覆盖 recon artifacts/host image copies；维护只扫最旧 100 asset** — `listAssets().slice` 维护饥饿；`touchMedia` 无调用者；host `saveImages` 附件不在 purge 边界（session log 也不在）。要求维护 cursor 分页、TTL/读取刷新锚点、recon 行/缓存纳入 purge cascade、记录 host image attachment IDs 并在 purge 删除或使用 transient image blocks；测试 >batchSize 与 host 附件清理；明确 session-log 限制。
7. **F7 Medium：全局关闭开关/“用户说不要”无实现路径** — Settings 当前只读、config 启动时冻结、无 per-call flag。要求 Settings 可写 recon 开关（固定 Remote intent，立即生效，关闭取消 in-flight）、`recon:false`/host-verified session opt-out、优先级/审计；测试。
8. **F8 Medium：昂贵 `confirm:true` 仍是模型自证布尔** — 自动 recon 扩大“注入→诱导确认花费”路径。要求宿主验证的用户确认（turn token/UI），模型不能自证；每 turn 硬上限独立于模型；E13 对抗测试 confirm 升级并断言 0 次未授权花费。
9. **F9 Medium：输出/上下文上限无数字** — 无 observations/max chars/per-turn 聚合上限；片段可达 8000 字符。已定义 reconMaxObservations=20、observationChars=400、totalChars=4000、per-turn 帧/像素/字节上限；截断标 truncated/coverage unknown；不重发缓存 observations。

外部依据：OWASP LLM10:2025 Unbounded Consumption <https://genai.owasp.org/llmrisk/llm102025-unbounded-consumption/>；EDPB Guidelines 05/2020 Consent <https://www.edpb.europa.eu/our-work-tools/our-documents/guidelines/guidelines-052020-consent-under-regulation-2016679_en>。

## 9. 第 2 轮复跑（self-review）

3 个 r2 子代理因运行时缺工具中止，r2-security 返回补充发现（见 §10）。lead 自审并修复的一致性缺口：

1. **多附件 cap 与“每个媒体概览”冲突**：`reconMaxMediaPerTurn=3` 会截断更多附件。已明确：前 3 个自动 recon；其余显式 `deferred_budget` + 可继续；每个已处理媒体分别概览 + 整体摘要；不静默丢弃/伪造。
2. **纯音频/无语音无内容依据**：默认 tags 关闭让音乐/无语音媒体仅剩结构。已改 `reconIncludeTags='fallback'`：仅无语音且存在音频流时，最多 `reconMaxTagWindows=2` 窗 AST 标签（VRAM/预算准入；不可用降级）。
3. **术语表持久化措辞**与 v1 不持久化自由文本摘要冲突：已改。
4. **跨会话复用 vs access grant**：明确须当前用户重新提供同一来源或显式 opt-in 记忆来源并通过 grant；仅凭 mediaId 不跨会话复用。
5. 设计 §0/§3.1/§5.2、ADR §10 与 GLOSSARY 同步。

## 10. 第 2 轮安全红队补充发现（r2-security）

1. **High：taint 可经子代理委托和 read-shaped egress 绕过** — per-session taint 只覆盖直接读取媒体的 agent；委派工具给新子代理、web_search/web_fetch 的 query/URL 等出站读不是 side-effecting write 但可外泄。Fix：host-owned monotonic taint 沿 agent lineage/task tree 传播到 spawned/forked/resumed、compaction、后台 continuation；委托/调度/代码执行/出站读均 propagation/sink；需要绑定具体动作/目标的 fresh user confirmation；E13 添加委托与 search/fetch 外泄对抗用例。
2. **High：图像上传策略没有 provider egress 的执行者** — 插件只能看到 inputModalities 与 saveImages；真正发送在后续 model request，endpoint/account/tenant/credential 可能变化；插件没有 observe/veto API，重检是 TOCTOU。Fix：host/provider adapter 在请求序列化处按实际 endpoint/credential/tenant/model/policy 执行 conditional-media 门控；explicit per-session opt-in；route/policy 变化→text-only fallback；插件只收 boolean/policy 决策。
3. **High：image blocks/VLM frame_observation 逃逸 field-level provenance/taint** — 图像块没有 source/trust/evidence 元数据；pixels 可含指令；`limits`/`text` 无 origin；frame_observation 无 trusted producer，若由主代理 prose 缓存会绕过摘要不持久化。Fix：host content blocks 带 out-of-band metadata（origin tool_media、trust untrusted_media、mediaId/evidenceId/time/hash）并触发 taint；frame_observation 只来自 host-owned 隔离提取 API（fixed schema、签名绑定 frame hash/PTS/model/run/prompt version），类型 `model_inferred_from_frame` 非 observed，缓存即 quarantine；否则会话本地、重看原始帧。
4. **High：turn-bound access grants 与异步 recon/turn 轮换冲突、无 data-layer 执行点** — 新 turn 无原始附件，旧 grant 是否仍有效未定；public service methods 不做 grant 检查，tool adapter 检查可被 in-process 调用绕过。Fix：分离 source provenance 与 host-issued durable revocable grant capability（principal、mediaId/source、ops、expiry、lineage scope）；同 session turn 轮换继续/显式续授，跨 session/fork 默认拒绝；job-scoped attenuated capability；在 MediaService/store 每个 public read/mutation 强制检查 caller identity。
5. **Medium：全局幂等键与 per-owner/session 缓存隔离冲突** — 第二 session 可 join/读取第一 session recon job。Fix：拆分 content-addressed raw analyzer artifacts（在有自己 grant/opt-in 后复用）与 per-principal/session/task-lineage owned recon jobs/observations（不跨 owner join）；purge/cancel 归属明确；测试相同 bytes 两 session 隔离及 opt-in 后仅 raw artifacts 复用。

外部依据：[Greshake 2302.12173](https://arxiv.org/abs/2302.12173)、[Design Patterns for Securing LLM Agents 2506.08837](https://arxiv.org/abs/2506.08837)、[Instruction Hierarchy 2404.13208](https://arxiv.org/abs/2404.13208)（taint/委托）、[OWASP LLM10](https://genai.owasp.org/llmrisk/llm102025-unbounded-consumption/)。

## 11. 第 3 轮自审与收尾

- 第 3 轮复核新增两项 defense-in-depth，已写入 ADR §11、设计 §5.3：
  1. **发布门**：在 host 提供 agent-lineage taint/确认、provider request-serialization 级图像许可门控、MediaService/store 级 grant 校验前，默认自动 recon 不得发布启用；只允许 explicit-user-request 或 text-only 隔离/关闭。
  2. **taunt/taint 生命周期**：taint host-owned 单调，模型/媒体不能清除；仅 host 在用户显式重置/新 clean task 时清除并审计；`authorizationFromExec` 仅来源 provenance，durable grant capability 独立且 host-issued/revocable、两者都校验。
- 第 3 轮复跑未发现新的高价值文档级修改；剩余问题均为实现阶段必须落实的宿主契约/代码改动与 E13 验证（见 ADR §9–§11、设计 §5.1–§5.3、本报告 §7–§10）。

