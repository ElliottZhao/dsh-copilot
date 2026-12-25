# DSH 宿主与相邻插件能力边界盘点（dsh-copilot 生态地图）

- 研究票：[#121「相邻 DSH 插件与宿主能力边界盘点」](https://github.com/ElliottZhao/dsh-copilot/issues/121)（wayfinder 地图 #113）
- 分支：`research/dsh-ecosystem`（基于 main 3bbf0a0）
- 调查日期：2026-12-25（Asia/Shanghai；本文所有来源的访问日期均为 2026-12-25，不再逐条重复）
- 方法：一手来源核查——本机 DSH 安装（`D:/DeepSeek Harness`，desktop runtime 0.3.0-rc.5，只读）、DSH 官方文档站（deepseek-harness.github.io）与官方产品页、官方插件目录（随宿主分发的 official-plugins 目录）、社区 awesome 清单与各插件仓库 README。未安装、未运行任何第三方插件；结论只基于可公开核实的描述与文档。星数为 awesome 清单/仓库页面快照，仅作流行度参考。

## 1. 结论摘要

1. **宿主（DSH 0.3.0-rc.5）不提供任何长期记忆、媒体理解或金融投域能力**。宿主的 389 个内部包里没有记忆域、没有转写/媒体分析域、没有行情/回测域；官方文档把第三方记忆系统明确定位为「通过 MCP 客户端自行接入」（[记忆 MCP 指南](https://deepseek-harness.github.io/deepseek-harness/guide/mcp-memory)），附件子系统明确声明「audio and video have no dedicated handling」（[dsh-attachment README](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/attachment/attachment)，本机安装内同文）。
2. **宿主已提供、dsh-copilot 不应重复造的**：会话持久化与查询（含实验性 session-search）、上下文压缩（compaction）、附件存储与图片校验、技能注册表（skills）与 `skill` 工具、凭据服务（credentials）、定时任务（schedule）、后台任务（jobs）、子代理、终端、插件市场索引机制（plugin market / Discover）、Web 搜索、Office 渲染/转换（office-kit + document 工具）、语音输入（实验性 STT，云端或本地 SenseVoice）与朗读（TTS）。
3. **生态（社区插件）已大量覆盖的**：通用跨会话长期记忆（awesome-dsh-plugin Memory 类目 1613 个插件，[来源](https://github.com/billLiao/awesome-dsh-plugin)）、A 股/多市场行情与回测（dsh-trading、stock-analysis-plugin、dsh-hhxg-market、hanai-investment-dsh 等）、语音输入/听写（多个）。这些**不应算作 dsh-copilot 的生态空白型 GAP**——但与 dsh-copilot 的差异化定位（证据/承诺/治理、Rust 内核、因果回测、记忆联动）不冲突，是竞品而非空白。
4. **仍属差异区的候选 GAP**（事实层面）：证据链/承诺治理型记忆（生态内最接近的是 dsh-industry-research 的 sourceRef 证据登记，但它是研究领域包不是通用记忆）、本地媒体文件的因果回溯/覆盖语义/来源授权（vidlens 面向在线视频下载抽样、soundtry 面向音乐，均与 dsh-copilot-media 的本地证据语义不同）、策略-记忆世界模型联动（无直接对等）。
5. **可对接的互补/集成点**：宿主 credentials（Strategy Lab 已用）、`attachments.saveImages`（Media 已用）、skills 注册表与 outbox（Memory 已用）、session 事件（Memory 捕获已用）、MCP 客户端互操作、插件市场索引分发、与 dsh-mnemon 式技能回测、MemOS/Hologres 等外部记忆服务的互操作边界。

## 2. dsh-copilot 三个上下文的既有边界（基线）

来源：仓库 [README.md](../../../README.md)、[ADR-0015](../../adr/0015-host-agnostic-domain-seams-and-rust-core.md)、三个子插件 README（[memory](../../../packages/memory/README.md)、[media](../../../packages/media/README.md)、[strategy](../../../packages/strategy/README.md)）。

| 上下文 | 领域实现 | 宿主适配器职责（既有集成面） |
| --- | --- | --- |
| Memory | Rust napi-rs `MemoryCore`，独占 SQLite/FTS5/vec0/图 CTE；证据/承诺/候选治理/检索/保留 | Cordis 生命周期、12 个工具名、`session/event` 摄入、`agent/pre-step` 召回注入、`subagent/start|end` 任务经验、设置 remote、技能发布 outbox |
| Media | Rust stdio worker，独占媒体 SQLite（schema v7）、ffprobe/ffmpeg、检索/采样/覆盖 | 五工具 schema/render、当前 turn 来源授权、图像能力/`attachments.saveImages` 回写、`OutboundPolicy` 出站许可、worker 监督 |
| Strategy | Rust worker，Hithink REST 直取、DuckDB、因果回测/策略 DSL/版本迭代 | 九工具、固定 worker 监督、记忆 public API bridge、`ctx.credentials` 逐次解析 HITHINK_FINANCE_API_KEY |

未完成项（诚实基线，来自各 README「诚实未完成」节）：Memory 的反思 episode、世界模型、observations/pages、实体/冲突、评测/召回信用等旧能力已删除未迁入 Rust；`MemoryModels` 端口存在但默认无 embedding/rerank/LLM 适配器；Media 的图像出站策略默认 fail-closed；Strategy 无样本外验证。

## 3. DSH 宿主原生能力盘点

证据基础：本机 `D:/DeepSeek Harness/resources/app.asar/dsh/package.json`（desktop-runtime 0.3.0-rc.5，389 个 `@deepseek-ai/*` 依赖，2026-12-23 构建，只读核查）+ 各包 README（本机 asar 内）+ [官方文档站参考目录](https://deepseek-harness.github.io/deepseek-harness/reference/)。宿主 API 处于技术预览（官方 README：「未来将出现破坏兼容性的变更」，[来源](https://github.com/deepseek-ai/deepseek-harness)）。

### 3.1 与 Memory 相关

| 能力 | 提供方 | 状态 | 与 dsh-copilot 的关系 |
| --- | --- | --- | --- |
| 会话持久化/查询（durable session log、精确读、关系 trace、全文检索后端） | `dsh-session-query` + `dsh-session-query-sqlite`（宿主） | 稳定（随宿主） | **不相关**（会话基础设施，非长期记忆；Memory 的 turn 捕获建立在 session 事件之上） |
| 跨会话历史搜索工具（`session_search`） | `dsh-experimental-session-search` bundle | 实验、默认关闭 | **重叠（低度）**：同 workspace 早前会话的检索问答；不是结构化记忆账本。Memory pre-step 召回与其互补而非重复 |
| 上下文压缩 | `dsh-compaction-basic` 等 | 稳定 | **不相关**（token 压力下的会话内摘要；不是跨会话记忆） |
| 长期记忆 | **无** | — | **GAP（宿主侧空白）**：官方文档仅提供 MCP 客户端接第三方记忆（见 §4） |
| 技能注册表/目录合并/`skill` 工具 | `dsh-skill` + `dsh-skill-filesystem` + `dsh-tool-skill` + `dsh-upstream-skills` | 稳定 | **可集成（已用）**：Memory 的技能发布 outbox 即对接此注册表 |
| 定时提醒/自动化任务 | `dsh-schedule` + `schedule_*` 工具 | 稳定 | **可集成**：宿主持久的任务投递面；dsh-copilot 未用 |

### 3.2 与 Media 相关

| 能力 | 提供方 | 状态 | 与 dsh-copilot 的关系 |
| --- | --- | --- | --- |
| 附件存储（图片校验归一化；其他文件字节保存、按需只读路径） | `dsh-attachment` / `dsh-attachment-local` | 稳定 | **可集成（已用）**：`attachments.saveImages` 是 Media 帧回写通道；README 明确「audio and video have no dedicated handling」 |
| 消息内媒体引用（media id 稳定寻址，如 `#12.1`） | 工具目录中的 read_image/文件引用 | 稳定 | **不相关**（消息附件寻址，非媒体理解） |
| 语音识别（听写输入） | `dsh-experimental-speech-to-text` + SenseVoice 本地 provider + DeepSeek 云端 | 实验、默认关闭 | **不重叠**：面向用户语音输入，不做媒体文件转写/检索/覆盖 |
| 语音合成（朗读回复） | `dsh-read-aloud` + `dsh-text-to-speech-deepseek` | 实验、默认关闭 | **不相关**（输出侧 TTS） |
| 媒体文件转写/分析/索引 | **无** | — | **GAP（宿主侧空白）** |
| Office 渲染/转换/重算 | `dsh-office-kit` + `document_*` 工具 | 随平台 | **不相关**（文档处理，非音视频） |

### 3.3 与 Strategy/金融投研相关

**宿主与官方 bundle 中没有任何行情、回测、投研类能力**（389 个内部包中无匹配；官方插件目录见 §3.5）。宿主可复用的只有通用基础设施：credentials（Strategy Lab 已用于 HITHINK_FINANCE_API_KEY）、DuckDB/数据库无宿主服务（自带）、jobs/schedule（可作调度面）。

### 3.4 宿主通用基础设施（dsh-copilot 的集成面）

credentials 服务（用户级凭据存储、掩码预览、ambient env fallback）、MCP 客户端（`mcp__<server>__<tool>` 工具暴露、stdio/HTTP、崩溃自动重连）、插件管理器与市场索引（format 1 JSON、Discover 标签页、`plugin_market` 只读工具）、worktree 工具（实验）、终端、后台 jobs、子代理/子代理 fork、权限预设与沙箱、computer-use、web 搜索/抓取。来源：[官方参考目录](https://deepseek-harness.github.io/deepseek-harness/reference/) 与本机包清单。

### 3.5 官方可选 bundle 与连接器（随宿主分发，目录快照）

Forge（变更请求/worktree）、Timeline、持久终端、会话标题、会话自动恢复、开发者工具（inspector）、**语音输入**、**朗读**、自动授权评审、思维翻译、徽章技能、Ralph 循环、LiveShare、**会话搜索**、**自定义插件索引**、连接器壳、Office 只读预览；官方连接器：飞书、企业微信、钉钉、腾讯会议、Notion、腾讯文档、Linear。来源：本机宿主 official-plugins 目录（访问日期 2026-12-25）。**其中没有记忆、媒体理解或金融类条目**——语音输入/朗读只覆盖输入输出侧语音。

## 4. 官方记忆 MCP 集成参考

官方文档 [「连接第三方记忆 MCP 服务」](https://deepseek-harness.github.io/deepseek-harness/guide/mcp-memory) 提供**默认关闭**的三份参考 overlay：Memorix（1.3.0）、MCP Reference Memory（@modelcontextprotocol/server-memory 2026.7.4，本地知识图谱、子串搜索、无 embedding/遗忘）、Engram（v1.20.0）。文档明确：DSH 只负责启动/连接、发现并以 `mcp__<server>__<tool>` 暴露工具，不负责下载服务器、初始化数据库、模型/embedding 选择或数据迁移；「交付组合不包含任何记忆服务器」。**含义**：通用长期记忆在 DSH 官方定位是「第三方自行接入」，宿主不打算自己做——dsh-copilot-memory 与此定位不冲突，且 dsh-copilot 未提供 MCP 服务端形态（社区如 dsh-memgas 同时发 npm 插件 + MCP 包，是一个可对接的互补形态）。

## 5. 社区相邻插件盘点

生态规模快照（2026-12-25）：[awesome-dsh-plugin](https://github.com/billLiao/awesome-dsh-plugin) 从 GitHub topic `dsh-plugin` 收录 **41459** 个插件，其中 Memory 类目 **1613**、Tools & Capabilities **10029**、Workflow & Automation **3168**；[dsh-market](https://dshmarket.com/) 目录自称收录 **17375** 个社区插件并提供 format-1 索引（`https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json`）。另见官方 [社区插件 topic](https://github.com/topics/dsh-plugin)。

### 5.1 记忆类（简表）

| 名称 | 定位 | 关键能力 | 来源 | 访问 |
| --- | --- | --- | --- | --- |
| MemTensor/MemOS ⭐12700 | 自进化记忆 OS（多框架，声明支持 DSH） | 超持久记忆、混合检索、跨任务技能复用 | [GitHub](https://github.com/MemTensor/MemOS) | 2026-12-25 |
| omdsh-dev/dsh-mnemon ⭐1328 | 可组合视图式上下文 | 分层记忆策略、Memory Spaces 图、技能回测与进化、8 个第三方存储 Provider、本地优先 | [GitHub](https://github.com/omdsh-dev/dsh-mnemon) | 2026-12-25 |
| csyangwen/dsh-memory-evolve ⭐1035 | 跨会话记忆 + 后台自我进化 | 五轨记忆、git 分支感知、跨设备记忆同步、多会话编排 | [GitHub](https://github.com/csyangwen/dsh-memory-evolve) | 2026-12-25 |
| Yuuyuko-uu/dsh-fish-memory ⭐576 | 会淡忘的长期记忆 | 每条带时间、遗忘曲线 | [GitHub](https://github.com/Yuuyuko-uu/dsh-fish-memory) | 2026-12-25 |
| Phant0Meow/dsh-meow-memory ⭐436 | 七层跨会话记忆 | soul/user/project/fact/lesson/topic/rules 七层 SQLite、BM25、按窗口 dream 整理、压缩后重注入 | [GitHub](https://github.com/Phant0Meow/dsh-meow-memory) | 2026-12-25 |
| adoresever/graph-memory ⭐685 | 知识图谱记忆 | 会话抽取三元组、图上下文引擎 | [GitHub](https://github.com/adoresever/graph-memory) | 2026-12-25 |
| slow-stack/mneme ⭐281 | 「会做梦的」长期记忆 | 本机可读文件、会话间巩固、DSH 插件或 MCP 双形态 | [GitHub](https://github.com/slow-stack/mneme) | 2026-12-25 |
| quqxui/dsh-memgas | 四通道检索融合 | FTS5+向量+粒度+图 PageRank，RRF 融合、逐通道降级、每项目 SQLite、ICLR 2026 MemGAS 方法 | [GitHub](https://github.com/quqxui/dsh-memgas) | 2026-12-25 |
| yuqiangcn/dsh-plugin-long-term-memory | 自进化记忆（DSH/OpenCode 双宿主） | 工具观测→本能提炼、LanceDB 对话持久化、auto-evolved.md 规则进化 | [GitHub](https://github.com/yuqiangcn/dsh-plugin-long-term-memory) | 2026-12-25 |
| ZSeven-W/dsh-noema ⭐151 | 可检视持久记忆 | Markdown 文件存储、9 个 agent 工具导入、设置页管理 | [GitHub](https://github.com/ZSeven-W/dsh-noema) | 2026-12-25 |
| 阿里云 Hologres 记忆服务接入 | 云端记忆服务集成 | DSH 加载插件后调用 `search_memory` 工具 | [阿里云文档](https://help.aliyun.com/en/hologres/user-guide/integrate-hologres-long-memory-service-with-deepseek-harness) | 2026-12-25 |

**与 dsh-copilot-memory 的关系**：通用「跨会话记住偏好/事实」是**重叠**（生态已有 1613 个，多个万星级/千星级方案）——不应算生态空白型 GAP。但证据/承诺/候选治理、任务经验、世界模型联动、Rust napi-rs 内核 + 作用域收窄护栏这一组合**未见直接对等**；生态内最接近「证据链」语义的是 dsh-industry-research 的 sourceRef 登记（研究领域包，非通用记忆）。memgas 的多通道 RRF 融合、mnemon 的技能回测、meow 的压缩后重注入是可借鉴/对接的互补能力。

### 5.2 媒体类（简表）

| 名称 | 定位 | 关键能力 | 来源 | 访问 |
| --- | --- | --- | --- | --- |
| cctv2333/dsh-vidlens | 在线视频「少下载」理解 | 18–21 个工具：meta/plan/window/sheet/frames/scan/OCR/soundscape（527 类声音事件）、缓存意识、本地视频支持；需 Python vidlens | [GitHub](https://github.com/cctv2333/dsh-vidlens) | 2026-12-25 |
| CixiSVesper/dsh-soundtry ⭐25 | 本地音乐/音频理解 | faster-whisper 转写、UVR MDX-Net 人声分离、节奏/旋律/和弦/结构，自管 venv；Windows x64 | [GitHub](https://github.com/CixiSVesper/dsh-soundtry) | 2026-12-25 |
| Harm0ny-AI/Video2Agent ⭐21 | 本地优先视频检索与帧验证理解 | 跨 YouTube/B 站/抖音/本地录像、省 token | [GitHub](https://github.com/Harm0ny-AI/Video2Agent) | 2026-12-25 |
| tonyd2wild/DeepSeek-Harness-Dictation | 本地听写 | faster-whisper 本地转写输入 | [GitHub](https://github.com/tonyd2wild/DeepSeek-Harness-Dictation) | 2026-12-25 |
| WizisCool/dsh-ears ⭐29 | 语音输入 | 本地 GPU Whisper / ASR API + 润色 | [GitHub](https://github.com/WizisCool/dsh-ears) | 2026-12-25 |
| PensiveFei/dsh-voice-scribe ⭐38 | 语音输入 | 本地 SenseVoice 离线 | [GitHub](https://github.com/PensiveFei/dsh-voice-scribe) | 2026-12-25 |
| 439436269-ctrl/dsh-media-preview | 音视频预览（条目级信息，未逐项核实） | — | [awesome tools 类目](https://github.com/billLiao/awesome-dsh-plugin/blob/main/categories/tools-capabilities.md) | 2026-12-25 |
| 生成/创作类（dsh-media-desk、imagegen-video、video-storyboard 等） | 媒体**生成**而非理解 | 提示词生图/生视频/分镜 | 同上类目 | 2026-12-25 |

**与 dsh-copilot-media 的关系**：语音**输入**（听写）与媒体**生成**是**不相关**方向。本地转写/声音事件/OCR 与 Media 的转写/标签能力**部分重叠**（vidlens 的 soundscape/OCR、soundtry 的音乐理解）；但 vidlens 主打在线视频按需下载，soundtry 主打音乐，均无 Media 的本地证据账本、覆盖 unknown 语义、当前 turn 来源授权、出站许可门控——这部分仍是差异区。宿主侧无任何媒体理解能力（§3.2）。

### 5.3 策略/金融投研类（简表）

| 名称 | 定位 | 关键能力 | 来源 | 访问 |
| --- | --- | --- | --- | --- |
| zhu1090093659/dsh-trading | agent 原生交易终端/多 agent 量化平台 | 六市场（含 A 股：MiniQMT/银河/Eastmoney/腾讯/HiThink/Tushare/AkShare）、`strategy_backtest` 六范式、选股器、指标创作、知识图谱、持仓账本、零信任实盘门 | [GitHub](https://github.com/zhu1090093659/dsh-trading) | 2026-12-25 |
| pengpengyi92/dsh-quant ⭐74 | 插件化 Quant OS | 59 工具、6 域（data/alpha/ML/risk/execution/ecosystem）、PDAT→PET 管线、TS 零运行时依赖、等长 null 对齐 | [GitHub](https://github.com/pengpengyi92/dsh-quant) | 2026-12-25 |
| Weaxs/stock-analysis-plugin ⭐123 | 多市场股票研究工具包 | 73 工具 + 26 skills，A/HK/US/JP/KR/TW，筛选/回测/估值反推/财报排雷，dsh 侧栏仪表盘，Python | [GitHub](https://github.com/Weaxs/stock-analysis-plugin) | 2026-12-25 |
| Niceck/dsh-hhxg-market | A 股量化数据桥 | 14 只读工具接 hhxg.top MCP（情绪/题材/两融/条件选股/连板预测等），需 Max 会员 Token | [GitHub](https://github.com/Niceck/dsh-hhxg-market) | 2026-12-25 |
| hancao97/hanai-investment-dsh ⭐130 | 本地优先 A 股研究工作台 | 市场全景、自选估值、大师方法论 Skill、council_vote 会商门、不可变报告快照 | [GitHub](https://github.com/hancao97/hanai-investment-dsh) | 2026-12-25 |
| PerryLink/dsh-industry-research ⭐232 | 行业/公司研究领域包 | 5 工具 + 双语方法论技能、sourceRef 证据登记（每个值绑定来源）、缺口显式槽位、版本账本 | [GitHub](https://github.com/PerryLink/dsh-industry-research) | 2026-12-25 |
| maddogfinance/dsh-trading ⭐17 | 交易研究工作台 | 类型化行情接缝、确定性指标、交互式 K 线卡 | [GitHub](https://github.com/maddogfinance/dsh-trading) | 2026-12-25 |
| KCNyu/clawock ⭐28 | 投资决策工作流 | 多空辩论 agent、Python 记账与风控、可插拔量化策略 | [GitHub](https://github.com/KCNyu/clawock) | 2026-12-25 |
| myc0576/SmartMoney-Cub ⭐26 | 只读交易日志/复盘 | Jev 类型化判断、可复现金融基准 | [GitHub](https://github.com/myc0576/SmartMoney-Cub) | 2026-12-25 |
| dennisyang1986/polymarket-proxy ⭐144 | Polymarket 本地台面 | 充值地址、组合、雷达、站不可用时的交易 | [GitHub](https://github.com/dennisyang1986/polymarket-proxy) | 2026-12-25 |
| jamesxxx-ai/ashare-agent ⭐7 | A 股分析工作台 | AKShare 数据、晨报、复盘三技能 | [GitHub](https://github.com/jamesxxx-ai/ashare-agent) | 2026-12-25 |
| haiting202-web/jiufeng-invest | 金融工作台插件集 | 7 工作流、101 skills、21 个零 Key A 股数据工具 | [GitHub](https://github.com/haiting202-web/jiufeng-invest) | 2026-12-25 |

**与 dsh-copilot-strategy 的关系**：A 股日线获取、指标计算、声明式回测、筛选是**重叠**（至少 6 个活跃插件提供，dsh-trading 覆盖面远超本插件）——「A 股数据 + 回测」本身不应算生态空白型 GAP。Strategy Lab 的差异点：因果无前视回测的明确约定与诊断、不可变策略版本 + 父子迭代、DuckDB 独占、与记忆世界模型的 hypothesis/backtest_observation 闭环、Rust worker。生态内 dsh-industry-research 的「每个值绑定 sourceRef、缺口显式」与 hanai 的「回到证据」在精神上最接近，但都不是记忆-回测闭环。

### 5.4 其他可能重合

- **技能市场/管理**（dsh-skill-hub、skill-market 等）：与 Memory 的技能发布 outbox 有分发面的间接关系——**可集成**（借助宿主 skills 注册表与插件市场索引）。
- **会话搜索类**：见 §3.1，宿主已有实验 bundle。
- **知识库/RAG 通用包**（Awesome-AI-Pedia 等）：内容集合，**不相关**。

## 6. 能力 × 提供方对照总表

图例：🟢 重叠（宿主或相邻插件已提供）；🟡 可集成（互补接口面）；⚪ 不相关；🔴 差异区（宿主与相邻插件均未以同形态提供，即候选 GAP）。

| 能力 | 宿主 | 官方 bundle/连接器 | 社区相邻插件 | 判定 |
| --- | --- | --- | --- | --- |
| 通用跨会话长期记忆（偏好/事实注入） | 无（仅 MCP 接入面） | 无 | 1613 个（MemOS、mnemon、memory-evolve、meow、noema、memgas…） | 🟢 重叠 |
| 证据/承诺/治理型记忆 + 任务经验 | 无 | 无 | 无直接对等（最接近：industry-research 的 sourceRef、mnemon 的引用式回答） | 🔴 差异区 |
| 嵌入/rerank/LLM 记忆模型编排 | 无（llm 服务有） | 无 | memgas 本地 embedding（自述未对真实权重验证）、MemOS 等 | 🟢 部分重叠 |
| 会话历史搜索 | session-query（稳定）+ session-search bundle（实验） | session-search | 多个 | 🟢 重叠（宿主已有） |
| 上下文压缩 | compaction（稳定） | — | — | 🟢 重叠（宿主已有） |
| 附件存储/图片校验 | attachment（稳定） | — | — | 🟢 重叠（宿主已有；Media 已集成） |
| 本地媒体文件转写/标签/检索/覆盖 | 无 | 无 | vidlens（在线视频为主）、soundtry（音乐）、Video2Agent | 🟡 部分重叠 + 🔴 差异区（本地证据/授权/覆盖语义） |
| 媒体帧出站许可门控 | 无 | 无 | 未见 | 🔴 差异区 |
| 语音输入（听写） | speech-to-text 实验基础 | voice-input bundle | ears、voice-scribe、Dictation 等 | 🟢 重叠（且与 Media 定位不相关） |
| 朗读（TTS） | read-aloud | read-aloud bundle | — | 🟢 重叠（不相关方向） |
| A 股行情获取 | 无 | 无 | dsh-trading、stock-analysis、hhxg、jiufeng 等 | 🟢 重叠 |
| 声明式策略回测 | 无 | 无 | dsh-trading（六范式）、stock-analysis（YAML 回测）、dsh-quant | 🟢 重叠 |
| 因果无前视回测 + 诊断 + 不可变版本迭代 | 无 | 无 | dsh-quant 自述「no look-ahead」契约；未见版本化父子迭代同款 | 🔴 差异区（部分） |
| 策略-记忆世界模型联动 | 无 | 无 | 未见直接对等 | 🔴 差异区 |
| 凭据存储 | credentials（稳定） | — | — | 🟢 重叠（宿主已有；Strategy Lab 已集成） |
| 定时任务/后台任务 | schedule/jobs（稳定） | — | — | 🟢 重叠（宿主已有） |
| 技能注册与发布 | skills 族（稳定） | badge-skill | skill-hub 等市场 | 🟢 重叠（宿主已有；Memory outbox 已集成） |
| 插件分发/发现 | plugin-manager + market index（稳定） | custom plugin indexes | dsh-market、awesome 清单 | 🟢 重叠（宿主已有） |
| Office/文档处理 | office-kit + document 工具 | Office 预览 | — | 🟢 重叠（宿主已有；不相关方向） |

## 7. 候选 GAP 判定（事实与含义，不做取舍）

按「普遍程度」给出生态佐证数字：

1. **宿主侧记忆空白是官方定位而非疏漏**：官方文档明示交付组合不含记忆服务器、只给 MCP 参考配置（3 份默认关闭）。含义：dsh-copilot-memory 不与宿主竞争，竞品全部在社区侧（Memory 类目 1613/41459 插件，dsh-market 目录 17375）。其中「自动注入 + 召回」已高度普及（meow 的首轮注入+关键词命中、mnemon 的分层策略、memgas 的 RRF 融合均为成型实现）——**通用记忆注入不是 GAP**；dsh-copilot 的差异在治理语义（证据/承诺/作用域/审计），此语义在生态内仅在领域特定包（industry-research 的 sourceRef，⭐232）出现。
2. **宿主侧媒体理解空白明确**：attachment README 明文「audio and video have no dedicated handling」；官方实验 STT 只覆盖听写输入。含义：Media 的转写/检索/覆盖在宿主内无重叠；社区重叠集中在在线视频（vidlens）与音乐（soundtry）两个窄面，本地媒体证据账本 + 当前 turn 授权 + 出站 fail-closed 许可未见同款。
3. **A 股/回测是红海**：至少 6 个活跃社区插件提供 A 股数据与回测（dsh-trading 覆盖六市场 23 连接器；stock-analysis 73 工具/26 skills；hhxg 14 工具需 Max 会员；hanai、dsh-quant、jiufeng-invest）。含义：「能取 A 股日线、能回测」不是 GAP；Strategy Lab 的候选差异点是因果回测约定 + 不可变版本迭代 + 记忆闭环（hypothesis → backtest_observation → 世界规则），其中 dsh-quant 亦自述 no-look-ahead 契约，回测纪律本身在生态内已有先例。
4. **可对接的集成点（现状为事实陈述）**：宿主 credentials/attachments/skills/session 事件四个面 dsh-copilot 已在用；未用的宿主面有 schedule/jobs（定时重取/维护任务）、MCP 服务端形态（对齐 memgas/mneme 的双形态分发）、插件市场 format-1 索引（dsh-market 的 jsDelivr 索引是现成分发通道）。外部集成面：MemOS/Hologres 记忆服务（云侧）、dsh-mnemon 式技能回测（技能质量验证）、vidlens 的按需下载策略（媒体 token 经济）。

## 8. 扫描局限与未验证项

- 所有社区插件仅核验 README/目录描述，**未安装、未运行**；能力描述以项目自述为准，功能真实性未验证。
- 星数/下载数取自 awesome 清单与仓库页面 2026-12-25 快照；dsh-quant 的 npm 下载量、vidlens 的星数未单独核实。
- 本机 DSH 安装为 desktop runtime 0.3.0-rc.5（2026-12-23 构建）；Web/npm 形态（`npx @deepseek-ai/dsh web`）的 bundle 组合可能与桌面端不同，本文以桌面端实证 + 官方文档为准。
- 不可达/未验证：maddogfinance/dsh-trading 的 raw README 拉取超时（已用 GitHub 页面标题与描述替代核验）；dshmarket.com 的 media 分类页返回为空（其分类计数未采信）；官方 deepseek-harness 仓库 master 分支 README 仅取 zh 版；dsh-market/dsh-market 仓库 README 仅核验标题与描述。以上均如实标注，未据其下结论。
- awesome-dsh-plugin 为第三方维护清单（收录 41459，含 weakly-related 2260），收录标准非官方，数字仅作规模参考。

## 附：主要一手来源

- dsh-copilot 仓库：README、ADR-0015、三个子插件 README（分支 research/dsh-ecosystem 快照）
- 本机 DSH 安装：`D:/DeepSeek Harness/resources/app.asar/dsh/package.json`（0.3.0-rc.5）及各内部包 README（只读核查，2026-12-25）
- 官方：[产品页](https://www.deepseek.com/zh/harness/)、[仓库](https://github.com/deepseek-ai/deepseek-harness)、[文档站](https://deepseek-harness.github.io/deepseek-harness/)（quickstart / reference / mcp-memory / plugin-market / tool-catalog）
- 社区：[awesome-dsh-plugin](https://github.com/billLiao/awesome-dsh-plugin)（各类目清单）、[dsh-market](https://dshmarket.com/)、[GitHub topic dsh-plugin](https://github.com/topics/dsh-plugin)、各插件仓库 README（链接见 §5 各表）
