# Memory 头部同类项目能力盘点与差距候选

- 研究票：#118（wayfinder 地图 #113）· 2026-12-25（Asia/Shanghai）
- 基线：main @ 3bbf0a0（worktree research/memory-landscape）
- 性质：只读扫描 + 公开一手资料；只新增本报告，不修改代码或既有文档。
- 全部外部来源的访问日期：**2026-12-25**。来源编号（[M0]、[L3] 等）见 §9。

## 0. 摘要

- 扫描 **N = 12 个产品**（10 家厂商）：Mem0 OSS、Mem0 Platform、Letta、Zep、Graphiti、Cognee、LangMem（LangChain）、Supermemory、MemOS、Memobase、ChatGPT Memory、Claude Memory。覆盖通用 agent 记忆层、时序知识图谱、个人用户画像、消费级个人记忆、以及带版本/审计/审阅的治理与可解释性方向。
- **表内最普遍的能力**：自动抽取/自动记忆写入（11/12）、作用域/命名空间（10/12）、本地或自托管（8/12）、混合检索（7/12）。**差异最大/较少见的能力**：外部连接器（2/12）、导入导出/可移植（2/12）、程序性记忆/技能/提示优化（3/12）、团队共享与权限（4/12）、多模态摄取（4/12）、评测/公开基准（4/12）。
- **DSH 当前状态**（本轮 15 项能力）：9 项已有、5 项部分、1 项无。已有：作用域、混合检索、图/实体记忆、时序与失效、修订历史/审计/来源、团队 ACL、本地/自托管、导入导出、程序性记忆/技能。部分：自动抽取、后台巩固、管理 UI、多模态、评测。无：外部连接器。
- **最重要的候选 GAP 事实**（不作取舍）：
  1. **默认开箱的自动记忆闭环缺失**：Rust 有 capture/consolidate/reflect 与 MemoryModels 端口，但默认 apply 不构造模型适配器；真实 DSH 默认走 local lexical/no-model，只落 envelope/evidence（§5 FG-01）。自动抽取在 11/12、后台巩固在 6/12 产品中有一手文档。
  2. **用户可见的记忆管理 UI 明显更弱**：38 个 settings remote 方法与真实 status() 已验证，但真实设置页 GUI 未在浏览器人工验收，client.js 仍是旧 UI，learning feed 与 recall receipts 仍抛 MEMORY_UNSUPPORTED（§5 FG-02）。可编辑记忆管理界面在 6/12 产品中有一手文档。
  3. **没有外部来源连接器 / MCP 互操作**：仅 DSH 会话事件与显式 memory 工具；Supermemory 与 ChatGPT 有连接器/已连接应用文档（2/12），另 3 家为部分；多模态/多格式摄取 4/12（§5 FG-03）。
  4. **缺少轻量终端用户反馈入口**（有用/不相关、推断审批）：Mem0 Platform feedback、Supermemory review、ChatGPT Relevant/Not relevant/Why this memory? 有文档（3/12）；DSH 只有 correct/retract/forget_request 与内部 credit/attribution。
- **质量 GAP 候选**：默认模型/嵌入适配的首用配置（与 FG-01 同根）；公开可复现的检索质量/长程基准；规模与长时程性能证据；接入面（SDK/REST/MCP）；外部文档与文档一致性；企业合规/发布签名；运营可观测性（§6）。
- **DSH 已有且多数竞品未见同等公开组合**：不可变修订 + 候选确认 + 验证/推广证据 + 自主性预算 + 结果信用/召回归因 + 世界模型（假设/预测/实验/校准）+ 任务经验/团队 ACL，另有本机性能基准与真实 DSH 故障注入验收（§7）。这些不作为功能 GAP 候选。

## 1. 范围、方法与计数规则

### 1.1 名单怎么选

- 目标不是穷举，而是取“头部 + 方向代表”：
  - 通用开源 agent 记忆层/框架：Mem0 OSS、Letta、Graphiti、Cognee、LangMem、MemOS、Supermemory（开源仓库 + 商业 API）、Memobase（用户画像方向代表）。
  - 商业托管记忆平台：Mem0 Platform、Zep（+ 开源 Graphiti）、Letta Cloud、Cognee 云等（表中的免费/付费差异未逐项核实）。
  - 消费级个人记忆/个人知识方向：ChatGPT Memory、Claude Memory（官方帮助中心）。
  - 记忆治理/可解释性方向：Cognee 版本化与来源链、Letta 的 Git 历史、Supermemory 的推理记忆审阅、ChatGPT Sources/“Why this memory?”、Claude 的 History 与审阅（散布在矩阵 C7/C8/FG-04 中）。
- 量化入选依据（GitHub API，2026-12-25）：Mem0 70,972 stars；Letta 25,823；Zep 5,058；Graphiti 33,912；Cognee 34,173；LangMem 1,831；Supermemory 32,318；MemOS 12,705；Memobase 2,985。ChatGPT/Claude 为消费产品无可比 stars，按用户面量级入选。
- LangMem 星数较低，但它是 LangGraph/LangChain 生态的原生长期记忆 SDK，作为“SDK/提示优化”方向代表保留。Memobase 星数较低且最后 push 为 2026-01-11（GitHub API），活跃度有限，作为“用户画像记忆”方向代表保留并标注局限。
- **N = 12 是产品数，不是厂商数**：Mem0 OSS 与 Mem0 Platform 同一厂商（后者是托管形态），Zep 与 Graphiti 同一厂商（Graphiti 是 Zep 开源内核）；因此普遍度计数会被这两对产品放大。读计数时应同时看这点。

### 1.2 证据规则与记号

- 只用一手来源：官方文档、官方 README/仓库、官方帮助中心、GitHub 官方 API 元数据。没有采用二手测评结论；厂商自报的 benchmark 分数只当“厂商自报”，未独立复现。
- 矩阵记号：
  - **✅ 具备**：官方一手文档明确描述了该用户可见能力（或在 ⚠️ 场景下按说明部分计入）。
  - **◐ 部分**：官方文档只覆盖该能力的一部分/有限形态，或需要额外条件。
  - **—**：本次核实的官方文档中**未见**该能力，不证明不存在。
  - **?**：抓取失败、需登录、或未核实的点（不计入普遍度）。
- **普遍度 = ✅ 项目数 / N**（分母 N=12）。◐ 与 ? 单独列出，不进 ✅ 计数。这是“文档可见性”计数，不是能力质量或实测排名。
- 所有外部来源访问日期均为 **2026-12-25**；体系内基线（DSH）来自 commit 3bbf0a0 的仓库文件，未运行构建/测试，只阅读代码、验收与架构文档。
- “我们的当前状态”：**已有** = 当前代码/最新验收有明确证据；**部分** = 有实现但有条件、默认关闭、或验收未覆盖用户路径；**无** = 仓库未检索到相关实现/接口。

## 2. 头部项目名单、入选理由与一句话定位

| # | 项目 | 形态 | 一句话定位 | 入选理由 | 一手来源 |
|---|---|---|---|---|---|
| 1 | **Mem0（OSS）** | 开源自托管 SDK | 开源、被广泛使用的 agent 记忆层库：add/search/update/delete/history，2026 新算法改为单次 ADD-only 抽取 + 语义/BM25/实体融合检索 | ~71k stars，开源记忆层事实标准之一；与 Platform 对照能看出商业版增量 | [M0][M1] |
| 2 | **Mem0 Platform** | 商业托管 API | 托管记忆层，OSS 没有的部分：常驻图记忆、遗忘曲线、时间推理、Dream 后台巩固、导出、反馈、摘要、Dashboard、组织/项目 | 商业形态完整，治理/运营面丰富；同一厂商第二个产品 | [M1][M2][M3][M4][M5][M6] |
| 3 | **Letta** | 开源 agent runtime + 云 | 前 MemGPT：始终在上下文里的可自编辑 memory blocks + 按需检索的 archival memory + Git-backed MemFS、Dreaming、共享记忆仓库 | ~26k stars；agent 自管理记忆的代表；最完整的分层/共享/审阅叙事 | [L0][L1][L2][L3][L4][L5][L6] |
| 4 | **Zep** | 商业上下文工程平台 | 以时序知识图谱（用户图/群组图）组装“记忆上下文”的 Graph RAG 平台：事实有效/失效时间、混合图检索、上下文块 | 商业公司代表；temporal KG 方向的头部 | [Z0][Z1][Z3][Z4] |
| 5 | **Graphiti** | 开源时序知识图谱框架 | Zep 的开源上下文图内核：实体/事实/Episode、双时态有效窗、自定义 ontology、增量更新与 provenance | ~34k stars；时序 KG 最常被引用的开源框架 | [Z2] |
| 6 | **Cognee** | 开源 AI 记忆平台 | 把文档/代码/对话变成自托管知识图谱与向量索引：remember/recall/improve/forget，含时序节点、ontology、版本与来源账本 | ~34k stars；图谱 + 版本化/审计/多租户方向代表 | [C0][C1][C2][C3] |
| 7 | **LangMem** | 开源 SDK（LangChain） | LangGraph 长期记忆 SDK：memory 工具、后台 memory manager、semantic/episodic/procedural 记忆类型、提示优化 | LangChain/LangGraph 生态入口；程序性记忆与提示优化方向的代表（stars 仅 1.8k，生态权重入选） | [LM0][LM1] |
| 8 | **Supermemory** | 开源仓库 + 商业 API/自托管 binary | 记忆与上下文引擎：memory graph（updates/extends/derives）、自动用户画像、多模态/多格式与连接器、MCP、审阅/遗忘、合规 | ~32k stars；从 API 到消费端 UX（审阅、Dashboard、合规）最全的代表 | [SM0][SM1][SM2][SM3][SM4][SM5][SM6] |
| 9 | **MemOS** | 开源 + 云 + 本地插件 | Memory OS：可检视/可编辑的图式记忆、MemCubes 多知识库、多模态、MemScheduler 异步、反馈修正、技能演化；官方有 **DeepSeek Harness 插件** | ~13k stars；与本仓库同宿主的直接竞品；OS 化路线代表 | [MO0] |
| 10 | **Memobase** | 开源自托管 + 云 | 用户画像驱动的长期记忆后端：topic/subtopic 结构化 profile、自定义槽位、buffer/flush、context API、多语言 prompt | ~3k stars，用户画像记忆细分方向代表；活跃度低为局限（最后 push 2026-01-11） | [MB0][MB1][MB2][MB3][G0] |
| 11 | **ChatGPT Memory（OpenAI）** | 商业消费产品 | 消费级个人记忆 UX 标杆：saved memories、reference chat history、memory summary、Sources、纠正/删除、临时会话不写入、workspace 控制 | 用户规模最大、用户可见控制面最成熟的个人记忆产品之一 | [O0] |
| 12 | **Claude Memory（Anthropic）** | 商业消费产品 | 消费级记忆 + 聊天搜索：自动保存主题、后台 review 合并/归档到 History、项目记忆、跨 Chat/Cowork、incognito、导入/导出 | 与 ChatGPT 对照；记忆审阅/历史/跨产品导入导出代表 | [CL0][CL1] |

## 3. 能力矩阵

### 3.1 矩阵（能力 × 项目）

列缩写：**M0o**=Mem0 OSS，**M0p**=Mem0 Platform，**Le**=Letta，**Ze**=Zep，**Gr**=Graphiti，**Co**=Cognee，**La**=LangMem，**Su**=Supermemory，**Mo**=MemOS，**Mb**=Memobase，**GP**=ChatGPT，**Cl**=Claude。

| # | 能力 | M0o | M0p | Le | Ze | Gr | Co | La | Su | Mo | Mb | GP | Cl |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| C1 | 对话/数据自动抽取写入长期记忆 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ? | ✅ | ✅ | ✅ |
| C2 | 作用域/命名空间（user/agent/session/project/tenant） | ✅ | ✅ | ✅ | ✅ | ? | ? | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| C3 | 混合检索（语义 + 关键词 + 图/重排） | ✅ | ✅ | ◐ | ✅ | ✅ | ✅ | ◐ | ✅ | ✅ | ? | ? | ◐ |
| C4 | 图/实体关系记忆（可查询知识图谱） | — | ✅ | — | ✅ | ✅ | ✅ | — | ✅ | ✅ | — | — | — |
| C5 | 时序有效性 / 事实失效（validity、invalidate/supersede） | — | ✅ | — | ✅ | ✅ | ✅ | — | ✅ | ? | — | — | ◐ |
| C6 | 后台巩固 / 反思 / 去重 | — | ✅ | ✅ | — | — | ✅ | ✅ | ✅ | ? | — | ◐ | ✅ |
| C7 | 用户可编辑的记忆管理界面（Dashboard/Settings/CLI） | — | ✅ | ✅ | ? | — | ? | — | ✅ | ✅ | ? | ✅ | ✅ |
| C8 | 修订历史 / 审计 / 来源可溯 | ✅ | ✅ | ✅ | ◐ | ✅ | ✅ | — | ◐ | ◐ | — | ◐ | ◐ |
| C9 | 团队/组织共享与权限（空间/角色/ACL） | — | ✅ | ✅ | ◐ | — | ? | — | ✅ | ✅ | — | ◐ | ◐ |
| C10 | 本地 / 自托管部署 | ✅ | — | ✅ | ◐ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | — | — |
| C11 | 多模态 / 多格式摄取（image/audio/video/docs） | ✅ | ✅ | ◐ | — | — | ◐ | — | ✅ | ✅ | — | ◐ | — |
| C12 | 记忆导入 / 导出 / 可移植 | — | ✅ | ◐ | ? | ? | ? | — | ? | ? | ? | — | ✅ |
| C13 | 评测工具 / 公开基准 | ◐ | ✅ | ✅ | ? | ◐ | ? | — | ✅ | ✅ | ? | — | — |
| C14 | 程序性记忆 / 技能 / 提示优化 | — | — | ✅ | — | — | — | ✅ | — | ✅ | — | — | — |
| C15 | 外部连接器 / 多源接入（邮箱、网盘、聊天记录等） | — | ◐ | ◐ | — | — | ◐ | — | ✅ | — | — | ✅ | — |

> 说明：C8 的 ✅ 口径包含“逐条记忆 history”或“来源与版本账本”等任意一种可追溯实现，因此不是同强度的审计；强度差异见 §4。C10 对 Zep 暂记 ◐：仓库为公开 Apache-2.0 项目，但端到端自托管范围未核实。C12 对 Letta 记 ◐（AgentFile 存在，未核实是否含完整记忆迁移）。C13 对 Letta 指官方 Evals 文档/套件存在，不是公开记忆准确率分数。

### 3.2 能力普遍度、我们当前状态与证据

| # | 能力 | ✅ 具备（计数 / N=12，列出项目） | DSH 当前 | DSH 证据 |
|---|---|---|---|---|
| C1 | 自动抽取写入 | **11/12**：Mem0 OSS、Mem0 Platform、Letta、Zep、Graphiti、Cognee、LangMem、Supermemory、Memobase、ChatGPT、Claude（MemOS ?） | **部分** | Rust 有 capture/抽取路径、MemoryModels.extractCandidates；默认 apply 不构造模型适配器，真实 DSH 默认只落 envelope/evidence（[B5][B11]） |
| C2 | 作用域/命名空间 | **10/12**：Mem0 OSS、Mem0 Platform、Letta、Zep、LangMem、Supermemory、MemOS、Memobase、ChatGPT、Claude（Graphiti、Cognee ?） | **已有** | user/project/session/task 作用域（[B2]）＋团队 MemorySpace |
| C3 | 混合检索 | **7/12**：Mem0 OSS、Mem0 Platform、Zep、Graphiti、Cognee、Supermemory、MemOS（Letta、LangMem、Claude ◐；ChatGPT/Memobase ?） | **已有** | SQLite FTS5 + sqlite-vec + 图 CTE + 融合（[B1][B3]）；向量/重排需 MemoryModels，默认 FTS+graph（[B4]） |
| C4 | 图/实体关系记忆 | **6/12**：Mem0 Platform、Zep、Graphiti、Cognee、Supermemory、MemOS | **已有** | 图 CTE、实体/别名/合并、世界模型规则与实体分域（[B1][B2]；工具 memory_list_entities [B6]） |
| C5 | 时序有效性/事实失效 | **5/12**：Mem0 Platform、Zep、Graphiti、Cognee、Supermemory（Claude ◐） | **已有** | validFrom/validTo、预测有效期与结算、temporal 冲突自动裁决（[B2][B10]） |
| C6 | 后台巩固/反思/去重 | **6/12**：Mem0 Platform、Letta、Cognee、LangMem、Supermemory、Claude（ChatGPT ◐） | **部分** | consolidate/reflect 后台队列与调度器在 Rust；默认无 MemoryModels 时不自动生成派生（[B9][B11]） |
| C7 | 用户可编辑管理 UI | **6/12**：Mem0 Platform、Letta、Supermemory、MemOS、ChatGPT、Claude（Zep/Cognee/Memobase ?） | **部分** | 38 个 settings remote 方法 + 真实 status() 调通；真实设置页 GUI 未自动化验证；learning feed、recall receipts 仍抛 MEMORY_UNSUPPORTED（[B5][B7][B11]） |
| C8 | 修订历史/审计/来源 | **5/12**：Mem0 OSS、Mem0 Platform、Letta、Graphiti、Cognee（Zep、Supermemory、MemOS、ChatGPT、Claude ◐） | **已有** | 不可变 commitment revisions、policy decisions、recall receipts/credit、删除审计（[B2][B8][B9]） |
| C9 | 团队共享与权限 | **4/12**：Mem0 Platform、Letta、Supermemory、MemOS（Zep、ChatGPT、Claude ◐；Cognee ?） | **已有** | team MemorySpace 实时 ACL reader<writer<owner、任务经验团队共享（[B16]） |
| C10 | 本地/自托管 | **8/12**：Mem0 OSS、Letta、Graphiti、Cognee、LangMem、Supermemory、MemOS、Memobase（Zep ◐） | **已有** | 进程内 Rust + SQLite 单文件，本地离线，不需外部服务（[B1][B3]） |
| C11 | 多模态/多格式摄取 | **4/12**：Mem0 OSS、Mem0 Platform、Supermemory、MemOS（Letta、Cognee、ChatGPT ◐） | **部分** | MediaRef 将记忆信封/修订关联到媒体证据并可级联（[B9]）；本轮检索到的记忆工具/摄取路径未见记忆本体的图像/音视频内容抽取 |
| C12 | 导入/导出/可移植 | **2/12**：Mem0 Platform、Claude（Letta ◐；其余多为 ? 或 —） | **已有** | transfer export/import/create-export/create-backup 等 host 方法（[B7]）、portability 测试（[B17]） |
| C13 | 评测/公开基准 | **4/12**：Mem0 Platform、Letta、Supermemory、MemOS（Mem0 OSS、Graphiti ◐；其余 ? 或 —） | **部分** | Rust evaluation/verification 域与 eval jobs（[B9]）；同机性能验收有；未检索到公开检索质量基准 |
| C14 | 程序性记忆/技能/提示优化 | **3/12**：Letta、LangMem、MemOS | **已有** | memory_skill_outbox → 宿主技能发布；程序规则（[B4][B2]） |
| C15 | 外部连接器/多源 | **2/12**：Supermemory、ChatGPT（Mem0 Platform、Letta、Cognee ◐） | **无** | 仅 DSH session/event 捕获 + 显式工具（[B4][B6]）；未检索到外部连接器或 MCP server |

## 4. 矩阵读数与我们的位置

- **普遍度高（≥8/12）**：C1 自动抽取 11、C2 作用域 10、C10 本地/自托管 8。前两者是基础能力，后者说明“本地/可自托管”在头部里并不罕见。
- **中等（5–7/12）**：C3 混合检索 7、C4 图/实体记忆 6、C6 后台巩固 6、C7 管理 UI 6、C5 时序失效 5、C8 历史/审计/来源 5。灰度记忆/时序图谱/后台巩固/用户 UI 都是被验证的细分方向，但未到“人人都有”。
- **较少（≤4/12）**：C9 团队共享 4、C11 多模态 4、C13 评测/基准 4、C14 程序性记忆/技能 3、C12 导入导出 2、C15 连接器 2。多为产品定位取舍，不是“头部共识”。
- **DSH 位置**：15 项里 9 已有（C2、C3、C4、C5、C8、C9、C10、C12、C14），5 部分（C1、C6、C7、C11、C13），1 无（C15）。
  - 比多数样本更深：治理与可解释性（不可变修订、政策决策、召回回执/结果信用、删除审计）、世界模型与时序、任务经验 + 团队 ACL、程序性技能发布。
  - 明显更弱：**默认开箱的自动抽取/巩固**、**真实用户可用的管理/审阅 UI**、**外部连接器与多模态摄取**、**终端用户反馈**、**公开质量评测与规模证据**。
  - 设计上不能直接对比的：DSH 的候选需确认/升格（候选不是行动依据）与多数竞品的自动写入是不同治理模型。本报告把它当“默认体验差异”，不当成缺陷结论。

## 5. 功能 GAP 候选（只列事实与候选，不做取舍）

> 每条给：普遍度（✅ 项目数 / N=12）→ DSH 当前与证据 → 竞品一手事实。来源编号见 §9；DSH 证据见 §9.2。

### FG-01 默认开箱的自动抽取 → 巩固 → 反思闭环缺失

- **普遍度**：自动抽取写入 **11/12**（Mem0 OSS、Mem0 Platform、Letta、Zep、Graphiti、Cognee、LangMem、Supermemory、Memobase、ChatGPT、Claude）；后台巩固/反思/去重 **6/12**（Mem0 Platform、Letta、Cognee、LangMem、Supermemory、Claude）。
- **竞品一手事实（示例）**：
  - Mem0 OSS：README 写 “Single-pass ADD-only extraction — one LLM call, no UPDATE/DELETE… Memories accumulate”；add/search 同时带 semantic、BM25、entity matching 融合；Platform 的 Dream 明确做 synthesis / supersede / merge（[M0][M1][M3]）。
  - Letta：官方文档说 agent 学到持久信息会更新记忆；Dreaming 用后台 subagent 复查近期对话、整合经验（[L3]）；archival memory 是可按需语义检索的向量库（[L1]）。
  - Supermemory：图记忆从 add 的内容自动抽取 “one input → many facts”，Dreaming 继续建图、解 updates、生成 derives（[SM1]）。
  - Cognee：remember 一次性完成 ingest/chunk/抽取实体/建图（[C0]）；.improve 在已有图上做增强（[C0]）。
- **DSH 当前（部分）**：Rust core 已有 capture 队列、MemoryModels.extractCandidates/embed/rerank/synthesize/evaluateCriteria 端口、consolidate/reflect 后台消费者与调度器（[B18][B9]），但**默认 apply(ctx, config) 不构造模型/嵌入适配器**；宿主未通过 runtimeOptions.models 注入时，默认运行是本地 lexical/no-model，捕获只落信封/证据，不自动生成候选或派生（[B11] §1 与第 78–79 行；[B5] 的 MemoryRuntimeOptions.models 为可选、[B5] L101–L104 只在 models 存在时给 embedding/rerank 默认值；[B4] L24）。
- **事实差异**：真实 DSH 默认 clean profile 已验收“turn 捕获 → envelope/evidence + pre-step recall 注入”，但真实 MemoryModels 的 extract/embed/rerank/synthesize 验收是**显式注入 host 端口**的脚本（[B11]）；默认体验下用户看不到“自动记住事实/自动整理”的结果。

### FG-02 面向终端用户的记忆管理 / 审阅 UI 与设置页可用性

- **普遍度**：用户可编辑的记忆管理界面 **6/12**（Mem0 Platform、Letta、Supermemory、MemOS、ChatGPT、Claude；Zep/Cognee/Memobase 未能核实）。
- **竞品一手事实（示例）**：
  - Letta web app 的 Memory view 可查看 memory graph、浏览并编辑 persona.md 等 MemFS 文件、审阅 Git commit history 与 diff、改 memory policy；CLI 有 /memory（[L3]）。
  - Supermemory 的 inferred-memory review 队列支持 Approve（清除 isInference）/Decline（isForgotten，退出检索）/Undo（回到未审阅）（[SM4]）。
  - MemOS 本地插件带 “full Memory Viewer dashboard”（[MO0]）。
  - ChatGPT：Settings → Personalization → Memory，Memory summary 可改可删，Saved memories 可搜索/排序/版本历史（视套餐/平台）；Sources 可查看并纠正/判相关（[O0]）。Claude：Settings 里 review/edit memory，后台把相关笔记链接、合并重复、把过时行放到 History 标题下（[CL0]）。
- **DSH 当前（部分）**：真实 DSH 进程内读到了 copilotMemory 的 38 个 direct remote 方法与真实 status()（ready=true, degraded=[]）（[B11]），但同一验收报告写明**真实设置页 GUI 没有自动化验证**（[B11] §6/第 91 行）；[B4] L26 记录 client.js 仍是旧 UI；当前 [B7] L365–L377 中 **getLearningFeed / getRecallReceipt / listRecallReceipts 仍抛 MEMORY_UNSUPPORTED**；memory-host-service.ts 还保留 legacyRecord 近似映射。仓库材料中没有图谱浏览、实体浏览器或审阅队列的完整用户路径验收证据。

### FG-03 外部连接器、多格式摄取与 MCP 互操作

- **普遍度**：外部连接器/多源 **2/12**（Supermemory、ChatGPT；Mem0 Platform、Letta、Cognee ◐）；多模态/多格式摄取 **4/12**（Mem0 OSS、Mem0 Platform、Supermemory、MemOS；Letta、Cognee、ChatGPT ◐）。
- **竞品一手事实（示例）**：
  - Supermemory：README 列出 Google Drive / Gmail / Notion / OneDrive / GitHub 等连接器；文档支持 text/URL/PDF/Office/Google Workspace/code/images/audio/video/JSON/CSV（[SM6][SM7]）；有 MCP server（[SM2]）。
  - ChatGPT：Memory 的来源可包括 past chats、saved memories、custom instructions、Library/Space 文件、已连接应用（如 Gmail）内容（[O0]）。
  - Cognee：把文档、代码、对话变成记忆并支持 Google Workspace Memory cookbook（[C0][C3]）；Mem0 Platform 有 Direct Import、Memory Export（[M4]）；Letta 有 MCP/client tools/channels（[L4]）。
  - MemOS 官方 README 专门写了 **Connect MemOS to DeepSeek Harness**：自动召回、后台捕获、混合检索、本地 Memory Viewer、本地 SQLite 插件（[MO0]）——与本插件同一宿主，具备直接可比的“连接器/插件形态”。
- **DSH 当前（无/仅显式）**：捕获入口是 DSH 的 session/event → 确定性 session_log envelope（[B4]）；长期记忆写入靠显式 memory_* 工具；媒体只能经 MediaRef 关联 dsh-copilot-media 的证据（[B9] §5）。没有外部邮箱/网盘/文档连接器，也没有对外 MCP server（本轮未在 memory 包与文档中找到）。

### FG-04 终端用户轻量反馈入口（有用/不相关、推断确认/撤销）

- **普遍度**：本次核实到 **3/12** 有明确的“对单条记忆给反馈/确认推断”的终端用户或调用方入口：Mem0 Platform feedback（POSITIVE / NEGATIVE / VERY_NEGATIVE，可带原因，可撤销；[M5]）、Supermemory inferred memory review（Approve / Decline / Undo；[SM4]）、ChatGPT Sources 的 more menu（Relevant、Not relevant、Why this memory?、Make a correction；[O0]）。
- **DSH 当前**：模型工具中有 memory_remember / memory_correct / memory_retract / memory_forget_request（[B6]）；管理员侧有 confirm/reject/correct/retract/forget 与 review queue（[B7]）；Rust 有 recall receipts、use/attribution、outcome credit（[B9]）。**但没有**文档化的“这条记忆有用/没用”“为什么记得”“确认/拒绝一条低置信推断”的轻量终端用户入口或 UI；反馈需通过改/撤回整条记录或内部 credit API 完成。

### FG-05 跨 AI 产品的记忆导入 / 导出 / 迁移格式

- **普遍度**：导入/导出/可移植 **2/12**（Mem0 Platform、Claude；Letta ◐；多个项目 ? 表示未核实）。
- **竞品一手事实**：Claude 官方帮助中心提供 memory import/export：从其他 AI 提供商导入、导出备份/迁移、给出推荐提示（[CL1]）；Mem0 Platform 的 Memory Export 可按 Pydantic schema 与 filters 生成结构化导出任务（[M4]）。
- **DSH 当前（已有内部导出/导入）**：host-service 有导出/导入/创建导出副本/创建本地备份/删除副本/读取副本等方法（[B7]），Rust 有 transfer/portability 测试（[B17]）。**差异**：这是 DSH 自己的 JSON 账本迁移，不是跨产品格式；未见从 Claude/ChatGPT/Mem0 导入或向它们迁移的流程。作为候选时注意我们并非“没有导出”，而是“没有跨产品可移植体验”。

## 6. 质量 GAP 候选（性能、可靠性、UX、平台覆盖、文档等）

> 这里的“GAP 候选”只是与头部一手事实对照后记录的差距，不代表建议做/不做。DSH 的强项（可靠性/测试/性能不回退等）单列在 §7，不列为 GAP。

### QG-01 默认模型 / 嵌入 / 重排适配的开箱配置体验

- **事实**：DSH 的 MemoryModels 是 host 注入端口；默认插件不接模型厂商，真实 DSH 默认只做 lexical/no-model；验收只在显式注入 runtimeOptions.models 的脚本里调通了真实 HTTP provider（[B5][B11]）。未配置时自动抽取/巩固/反思不产生派生。
- **对照**：Mem0 README 的 quickstart 以配置 LLM/embedder/vector store 或托管 API key 为常规路径；Mem0 Platform 的 BYOK/托管、Supermemory 的托管/自托管、Letta 的托管/自托管都把模型接入作为产品配置面（[M0][M1][SM3][L3]）。与 FG-01 同根，分开记录是因为它同时是首用配置/供应商适配的质量问题。

### QG-02 公开、可复现的检索质量与长程记忆评测

- **普遍度**：评测/公开基准 **4/12** 有官方文档（Mem0 Platform、Letta Evals、Supermemory、MemOS；Mem0 OSS 与 Graphiti 为 ◐）。Mem0 README 给出 LoCoMo/LongMemEval/BEAM 分数表（并注明是 managed platform 的数字、OSS 只是方向相近）；Supermemory 自报 LongMemEval/LoCoMo/ConvoMem 领先与 95% Recall@15；MemOS 自报 LoCoMo 88.83 / LongMemEval 89.20 等（[M0][SM0][SM6][MO0]）。**这些均为厂商自报，本报告未独立验证**。
- **DSH 当前（部分）**：仓库有 Rust evaluation/verification 域、eval_jobs、LLM criterion observations 等机制（[B9]），但外部可见的验收是测试/性能/真实链路报告，不是记忆检索准确率基准；README/最终验收中没有公开 LongMemEval/LoCoMo 等对外对比分数（本轮只读所及）。同机性能基准存在（见 QG-03），不能替代召回质量。

### QG-03 规模与长时程性能证据

- **DSH 当前（已有本机微基准）**：round4 同机基线对比 allAfterBudgetsMet=true、unexplainedRegressionCount=0；Node 26 auto recall p50/p95 = 2.734/3.964 ms，deep = 3.359/5.440 ms；Electron 24 auto = 2.725/3.040 ms，deep = 3.225/4.800 ms（[B8] §1 第 5 行）。这证明小规模验收脚本下延迟与不回退，不包含大库/长时间线/高并发的规模指标。
- **对照**：Mem0 README 报 BEAM 1M / 10M token 级评测与 6.7K/6.9K token 使用（厂商自报，[M0]）；Supermemory 自报 99.4% context reduction、~50ms profiles（[SM6]）；Zep 文档提供分页（page_size 默认/最大 50）（[Z1]）。DSH 缺少同类的公开规模/长时程证据（本轮未检索到），这是候选质量差异。

### QG-04 接入面 / 宿主与语言覆盖（Platform coverage）

- **DSH 当前**：仅是 DSH 插件：薄 TS 适配 + Rust napi 模块；本地验收以 win32-x64 为主，Node 22.18/24/26 与 DSH Electron 44.11.5 / Node 24.22.3 的加载 smoke 通过；三平台 CI 在 eae9348 曾 7/7 success，最终 CI 因 GitHub 计费由用户豁免（[B8][B12]）。没有对外的独立 REST 服务、Python SDK 或可在其他宿主复用的 MCP 接口（本轮未检索到）。
- **对照**：Mem0 有 Python/JS SDK + REST API（[M1]）；Zep 通过 SDK 或 MCP 连接（[Z4]）；Letta 有 Python/TS SDK 与 App Server（[L4][L6]）；Supermemory 有 SDK、REST、MCP（[SM2][SM6]）；Cognee 有 Python API/MCP（[C0]）；MemOS 有 Cloud API、自托管 REST、插件（[MO0]）。这是宿主锁定 vs 多语言/多客户端接入的差异。

### QG-05 外部文档、上手路径与仓库文档一致性

- **事实（外部可读性）**：相比竞争对手各自的 docs 站点（Mem0 docs、Letta docs、Zep help、Cognee docs、LangMem docs、Supermemory docs、Memobase docs、OpenAI/Claude help center），DSH 本轮只看到仓库 README（偏架构/验收，陈述诚实的内部未完成项）与 docs/acceptance、docs/architecture、docs/research；未检索到面向外部用户的文档站点/公开 API reference 入口。
- **事实（文档漂移）**：[B4] 的 packages/memory/README.md “诚实的未完成项”仍写世界模型、observations/pages、评测/决策/信用、推广政策、团队 ACL 等“已删除但未迁入 Rust”，并称“6 个工具名仍注册但显式返回 MEMORY_UNSUPPORTED”；而 round4 验收与当前源码显示这些域已迁入 Rust 并有测试（[B8] §1；[B9] §1、§9；[B10]），当前 memory-tools.ts 中 unsupportedTool() 只剩定义、没有工具使用它（[B6]）。该 README 的标题日期仍是 #79（2026-12-24），其中“默认插件未构造模型适配器”等仍成立的条目不在此列。这是文档与最新验收之间的一手不一致，属文档质量候选。
- 另：[B1] README 的“当前诚实边界”写的是“并非每条旧 TS 行为/管理面都逐项等价；剩余缺口见最新 followup 文档”，较保守；报告与验收文档的术语/编号密度高，新用户难以直接读懂。

### QG-06 企业采购 / 合规 / 分发准备

- **DSH 事实**：README 明确“当前没有代码签名配置（无证书/无签名流水线）”（[B1] L76）；round4 验收有真实 signtool 自签名验证、macOS notary 脚本自测，但生产证书仍是 waiver（[B8][B12]）。仓库未见 SOC 2 / HIPAA / GDPR / SSO 之类合规声明（本轮只读所及）。packages/memory/package.json 是 private:true（[B15] L4），README 的安装路径是本地目录/tarball（[B1] L69–L75）。
- **对照（已核实的一份）**：Supermemory 安全页写 SOC 2 Type II、GDPR、HIPAA BAA、AES-256 class 加密、命名空间硬隔离、管理员可删整个 namespace（[SM3]）；Mem0 Platform 有组织/项目成员角色、项目级事件 feed、app_id tenant 分隔（[M1]）。ChatGPT 说明 workspace 所有者/管理员可管 memory 设置与角色权限（[O0]）。这些是企业/工作区采用时会对照的事实差异。

### QG-07 运营可观测性与质量面板

- **DSH 当前**：真实 copilotMemory.status() 返回 10 个键（automation/budgets/counts/degraded/features/queues/ready/retrieval/schemaVersion/skills/storage），真实 remote-methods 38 个（[B11]）；Rust 有 counts/queue/tombstone/audit 等查询。**没有**独立 Dashboard/图形化质量面板/用量分析页面（设置页 GUI 未验证，见 FG-02）。
- **对照**：Mem0 Platform 有 Web dashboard 与项目级 events（[M1]）；Supermemory 文档有 “Analytics & monitoring” 导航（[SM0] 页面导航）；MemOS 本地 Memory Viewer（[MO0]）；ChatGPT/Claude 的 settings 提供记忆审阅入口（[O0][CL0]）。这是“可观测/可运营”与“只有状态方法”的差异。

## 7. 非 GAP：DSH 当前已有的强项（避免误编成缺口）

- **可信治理机制**：不可变 commitment revisions / memory 版本、候选确认、policy decisions、recall receipts、use/attribution、outcome credit、删除审计、promotion evidence、autonomy budget、clarification gates、验证命令与验证运行、world predictions/hypotheses/experiments/calibration、task lineage 与 team ACL、skill publication outbox（[B2][B8][B9][B10][B16]）。本样本里，C8 只有 5/12 被核实具备“历史/审计/来源”任意一层，C9 团队共享只有 4/12；DSH 同时具备多层且有测试。
- **工程验收强度**：round4 报告记录 159 JS / 257 cargo 测试通过（51 个 test-result 块）、546/546 旧测试有处置（461 MIGRATED / 85 NA / 0 GAP）、golden 617 samples；真实 DSH clean-profile 端到端（真实模型、Whisper、crash/cancel/timeout/abort/hot-reload/uninstall 故障注入）通过；同机旧 TS 基线对比无不回退（[B8] §1）。这是本样本中少见的、可核查的公开工程证据密度（竞品通常只公布功能文档与营销 benchmark）。
- **性能**：见 QG-03 的 p50/p95 数据；这是 DSH 自己验收脚本的实测，不代表大库/长时程（那正是 QG-03 的候选）。
- **本地优先**：进程内 Rust + SQLite（schema v10，WAL/短事务/有界读线程）；不需要外部服务；默认不联网、不持凭据（[B1][B3]）。
- **程序性记忆**：memory skills / procedural rules / skill 发布到宿主（C14 只有 3/12 核实具备）。
- **结论边界**：这些强项说明“差距不是全面落后”；但也不抵消 FG-01/02/03、QG-02/03/04/05 的事实。

## 8. 扫描局限

1. **时间与来源**：所有外部页面访问于 2026-12-25（Asia/Shanghai）。文档会变；厂商自报 benchmark 未独立复现；没有下载或运行竞品，没有登录商业控制台做实测。
2. **文档可见性 ≠ 真实能力**：矩阵按官方文档明确描述计数；— 是“没查到”，不代表功能不存在；? 是抓取失败/需登录/未核实，尤其 Zep/Cognee/Memobase 的 Dashboard、Cognee 多租户、MemOS 的自动抽取与时序等。部分页面抓取失败（Supermemory user-profiles 页面返回 EOF；Mem0 custom-categories 页面超时；Letta 某些页面返回 EOF），这些点没有被用来下结论。另：Letta 的 memory blocks / archival memory 页面在导航中属于其 V1 SDK（legacy）文档，故相关项按“官方文档仍有列出”记（C3 记 ◐）；当前产品主路径见 [L3] 的 MemFS / dreaming 与 [L4][L5]。
3. **厂商与产品重复计数**：Mem0 OSS/Platform、Zep/Graphiti 是两对同厂商产品，N=12 是产品数；普遍度不是市场份额，也不是独立厂商占比。
4. **入选是判断性的**：以 GitHub stars、生态位与方向代表性选样；未穷举所有头部（例如未纳入更多个人知识库、企业搜索/记忆产品），star 数只是快照；Memobase 活跃度低（最后 push 2026-01-11），LangMem stars 仅 1,831，两者是“方向代表”而非规模头部，已在 §2 标注。ChatGPT/Claude 的功能随 plan/region/platform/workspace 变化（[O0] 明确说 “features and controls can vary by plan, region, platform, and workspace settings”）。
5. **计数规则粗糙**：✅ 把“逐条记忆 history”和“完整版本账本”都计为 C8；把 “有官方 eval 文档”和“有公开准确率分数”都计为 C13。强度与质量不同，不能只看数字排名。◐/? 未计入，因此可核实文档少的产品可能被低估。
6. **DSH 基线**：只读仓库（commit 3bbf0a0）、未运行测试或构建；依赖 docs/acceptance 与源码阅读。仓库文档存在新旧不一致（见 QG-05），本报告以 round4/spec-67 后续验收与当前代码为准，不把 packages/memory/README.md 的 #79 旧清单当作现状。历史资料 docs/design、docs/implementation 与 docs/research 旧文未作为现状依据。
7. **未覆盖**：价格/套餐限额、许可证条款、数据驻留/法务合同、实际召回准确率、隐私影响评估、性能压测、无障碍、CJK 分词检索质量均未核实；不把营销页语言当作能力证明。

## 9. 来源（访问日期均为 2026-12-25）

### 9.1 外部一手来源

**Mem0**
- [M0] https://github.com/mem0ai/mem0 （README，New Memory Algorithm、features、OSS quickstart）
- [M1] https://docs.mem0.ai/platform/platform-vs-oss （Platform vs Open Source：OSS 能力、Platform-only 清单）
- [M2] https://docs.mem0.ai/platform/features/graph-memory （Graph Memory；Platform always-on；OSS 无 queryable graph）
- [M3] https://docs.mem0.ai/platform/features/dream （Dream：Synthesis/Supersede/Merge）
- [M4] https://docs.mem0.ai/platform/features/memory-export （Memory Export：schema + filters 导出任务）
- [M5] https://docs.mem0.ai/platform/features/feedback-mechanism （Feedback：POSITIVE/NEGATIVE/VERY_NEGATIVE）
- [M6] https://docs.mem0.ai/platform/features/advanced-retrieval （Advanced Retrieval / reranking）

**Letta**
- [L0] https://docs.letta.com/v1-sdk/memory/memory-blocks/ （V1 SDK/legacy；Memory blocks：always visible、agent-managed、shareable）
- [L1] https://docs.letta.com/v1-sdk/memory/archival-memory/ （V1 SDK/legacy；Archival memory：语义检索、tags、agent-immutable）
- [L2] https://docs.letta.com/v1-sdk/memory/shared-memory/ （Shared memory blocks：read-only 等）
- [L3] https://docs.letta.com/configuration/memory/ （Memory & dreaming：MemFS、/remember、/memory、web app memory view、git history、Dreaming、/sleeptime）
- [L4] https://docs.letta.com/agent-sdk/memory/ （Agent SDK memory）
- [L5] https://docs.letta.com/agent-sdk/repositories/ （shared memory repositories）
- [L6] https://github.com/letta-ai/letta （README：letta server local/self-hosted、letta-code 当前源码）
- [L7] https://docs.letta.com/v1-sdk/evals/ （Letta Evals 文档导航；评测套件）

**Zep / Graphiti**
- [Z0] https://help.getzep.com/v2/concepts （Key Concepts：temporal KG、fact invalidation、user/group graphs、custom entity types、memory context）
- [Z1] https://help.getzep.com/searching-the-graph （graph search：semantic+BM25、BFS、RRF、cross-encoder rerank、结果类型、分页）
- [Z2] https://github.com/getzep/graphiti （README：temporal context graphs、validity windows、episodes/provenance、custom types、hybrid retrieval）
- [Z3] https://help.getzep.com/v2/facts （Facts/Summaries：valid_at/invalid_at、edge/node 删除）
- [Z4] https://github.com/getzep/zep （README：SDK/MCP 连接、Apache-2.0、Graphiti 关系）

**Cognee**
- [C0] https://docs.cognee.ai/getting-started/introduction （Introduction：remember/recall/improve/forget、graph+vector、session memory）
- [C1] https://docs.cognee.ai/guides/temporal-knowledge-graph （Temporal KG：Timestamp nodes、before/after/between）
- [C2] https://docs.cognee.ai/core-concepts/further-concepts/memory-versioning （版本、current/superseded/conflicting、opt-in audit ledger、revision_history、verify_chain）
- [C3] https://github.com/topoteretes/cognee （README：self-hosted knowledge graph、ontology、文档/代码/对话）

**LangMem**
- [LM0] https://github.com/langchain-ai/langmem （README：memory tools、background memory manager、LangGraph store 原生集成）
- [LM1] https://langchain-ai.github.io/langmem/concepts/conceptual_guide/ （semantic/episodic/procedural、namespaces、prompt optimization 导航）

**Supermemory**
- [SM0] https://supermemory.ai/docs/overview/what-is-supermemory （What is Supermemory：memory、retrieval、profiles、memory graph、connectors、导航中的 Analytics & monitoring）
- [SM1] https://supermemory.ai/docs/concepts/graph-memory （关系 updates/extends/derives、Dreaming、自动遗忘、memory types）
- [SM2] https://supermemory.ai/docs/supermemory-mcp/mcp （MCP server、spaces、工具）
- [SM3] https://supermemory.ai/docs/overview/security （SOC 2 Type II/GDPR/HIPAA BAA、加密、namespace、自托管 binary）
- [SM4] https://supermemory.ai/docs/recall/memory-review （推断记忆审阅 Approve/Decline/Undo）
- [SM5] https://supermemory.ai/docs/recall/memory-operations （forget by ids / semantic forget matching）
- [SM6] https://github.com/supermemoryai/supermemory （README：benchmark claims、user profiles、hybrid search、connectors、auto extraction/forgetting）
- [SM7] https://supermemory.ai/docs/concepts/content-types （支持的内容类型：text/URL/PDF/Office/Google Workspace/images/audio/video/JSON/CSV）

**MemOS**
- [MO0] https://github.com/MemTensor/MemOS （README：Memory OS、graph inspectable/editable、multimodal、MemCubes、MemScheduler、feedback/correction、local plugin Memory Viewer、DSH 插件、自报 benchmark）

**Memobase**
- [MB0] https://docs.memobase.io/introduction （What is Memobase）
- [MB1] https://docs.memobase.io/features （automated profile building、custom memory slots、topic/subtopic、buffer、profile evolution）
- [MB2] https://docs.memobase.io/quickstart （User/insert/flush/context、self-host 与 cloud）
- [MB3] https://github.com/memodb-io/memobase （仓库；GitHub API 最后 push 2026-01-11）
- [G0] GitHub REST API repos 端点：https://api.github.com/repos/mem0ai/mem0 、https://api.github.com/repos/letta-ai/letta 、https://api.github.com/repos/getzep/zep 、https://api.github.com/repos/getzep/graphiti 、https://api.github.com/repos/topoteretes/cognee 、https://api.github.com/repos/langchain-ai/langmem 、https://api.github.com/repos/supermemoryai/supermemory 、https://api.github.com/repos/MemTensor/MemOS 、https://api.github.com/repos/memodb-io/memobase （stars/pushed_at，2026-12-25 读取）

**ChatGPT（OpenAI）**
- [O0] https://help.openai.com/en/articles/8590148-memory-in-chatgpt （Memory in ChatGPT：saved memories、reference chat history、memory summary、Sources、correct/delete、temporary chat、workspace controls）

**Claude（Anthropic）**
- [CL0] https://support.claude.com/en/articles/11817273-use-claude-s-chat-search-and-memory-to-build-on-previous-context （chat search、memory topics、background review、History、project memory、incognito、Settings review/edit）
- [CL1] https://support.claude.com/en/articles/12123587-import-and-export-your-memory-from-claude （Import/export memory）

### 9.2 仓库内基线证据（commit 3bbf0a0；相对路径按本文件位置）

- [B1] [README.md](../../../README.md)（架构表 L11–L16、环境 L38–L40、安装 L69–L75、代码签名 L76、当前诚实边界 L89–L94）
- [B2] [GLOSSARY.md](../../../GLOSSARY.md)（记忆信封、证据、承诺、候选、作用域、任务经验、世界模型、预测、召回事件、结果信用、程序规则、技能、知识）
- [B3] [docs/adr/0015-host-agnostic-domain-seams-and-rust-core.md](../../adr/0015-host-agnostic-domain-seams-and-rust-core.md)（Rust napi 领域内核、SQLite/FTS5/vec0/图 CTE、记忆端口与模型端口边界）
- [B4] [packages/memory/README.md](../../../packages/memory/README.md)（12 个工具名 L7、数据 schema v10 L9、诚实的未完成项 L19–L27；注意其 #79 时间戳旧于 round4 验收，见 QG-05）
- [B5] [packages/memory/src/index.ts](../../../packages/memory/src/index.ts)（MemoryRuntimeOptions.models 可选 L49–L60；apply L96–L116；只在 models 存在时默认 embedding/rerank L101–L104）
- [B6] [packages/memory/src/adapters/memory-tools.ts](../../../packages/memory/src/adapters/memory-tools.ts)（12 个 memory_* 工具及描述；L175–L1027）
- [B7] [packages/memory/src/adapters/memory-host-service.ts](../../../packages/memory/src/adapters/memory-host-service.ts)（settings remote 映射；getLearningFeed / getRecallReceipt / listRecallReceipts 仍抛 MEMORY_UNSUPPORTED 约 L365–L377；导出/导入/备份方法 L276–L297）
- [B8] [docs/acceptance/spec-67-round4-final-acceptance.md](../../acceptance/spec-67-round4-final-acceptance.md)（§1 第 13–17 行：测试、546/546 旧测试、性能； §3 外部 CI 状态）
- [B9] [docs/acceptance/spec-67-round4-w1.md](../../acceptance/spec-67-round4-w1.md)（promotion evidence、autonomy feeder、evaluation model、receipts、rollback、forget、ops export、skills recall）
- [B10] [docs/acceptance/spec-67-round4-w2.md](../../acceptance/spec-67-round4-w2.md)（world experiment、autoAdjudicateNewRecord、prediction reflection、prediction credit、跨 turn 注入去重、task experience、lineage）
- [B11] [docs/acceptance/spec-67-round4-dsh-acceptance.md](../../acceptance/spec-67-round4-dsh-acceptance.md)（真实 DSH clean-profile、真实模型 MemoryModels、默认 apply 无 models 的说明 L19/L28/L78–L79、settings GUI 未自动化 L7/L29/L91）
- [B12] [docs/acceptance/spec-67-round4-w7.md](../../acceptance/spec-67-round4-w7.md)（Node 22.18/24/26 与 Electron 24 smoke L22–L24；三平台 CI 历史 eae9348 7/7；生产签名 waiver）
- [B13] [docs/acceptance/spec-67-round4-w8-quality.md](../../acceptance/spec-67-round4-w8-quality.md)（tombstone、测试私有表清理、测试计数等）
- [B14] [docs/architecture/memory-host-switch.md](../../architecture/memory-host-switch.md)（#73 切换时点：结构、删除项、测试、未完成项；多数未完成项由 round4 关闭）
- [B15] [packages/memory/package.json](../../../packages/memory/package.json)（L4 "private": true）
- [B16] [docs/acceptance/spec-67-followup-round-3-summary.md](../../acceptance/spec-67-followup-round-3-summary.md)（#90 task experience 团队共享与 lineage 等；另见 followup-g2-acl-hooks）
- [B17] [crates/dsh-copilot-memory-core/tests/portability.rs](../../../crates/dsh-copilot-memory-core/tests/portability.rs)（transfer export/import/backup 的可重复测试）
- [B18] [docs/acceptance/spec-67-followup-round-2-summary.md](../../acceptance/spec-67-followup-round-2-summary.md)（#82 consolidate/reflect 后台消费者 + LLM 综合 + 队列保留；#81 团队 ACL 等）
