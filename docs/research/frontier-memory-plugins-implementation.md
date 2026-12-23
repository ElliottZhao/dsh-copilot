# 前沿记忆插件/系统「真实实现」调研：能力清单与 dsh-copilot-memory 差距

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

> 日期：2026-12-22 ｜ 面向 `dsh-copilot-memory` ｜ 方法：拉取官方 GitHub 仓库 README（raw.githubusercontent.com，默认分支）并逐项提取；检查本机安装的 Hindsight coding-agent 0.9.1 源文件；对照本仓库 `packages/memory/README.md` 的当前实现。

## 0. 证据口径（先读这一段）

- **A 级（本轮已直接读源/官方 README）**：文中有「README 核实」标记。包括各仓库的存在性/默认分支/最近推送时间（GitHub API）、以下 README 全文逐项摘录：Hindsight、MemOS、Letta、Mem0、Graphiti、A-MEM、MemoryOS、LightMem、basic-memory；以及本机 `C:/Users/ellio/.hindsight/coding-agents`（v0.9.1）的 `package.json`、`plugin.json`、`skill/hindsight-coding-agent/SKILL.md`、`skill/hindsight-coding-agent-setup/SKILL.md`；以及本仓库 `packages/memory/README.md`、`packages/memory/src/tools.ts`、`src/service.ts` 的方法清单。
- **B 级（前序本仓库调研已引官方文档，本轮未重读）**：如 Letta MemFS / boosting / skills / dreaming 的具体行为，Graphiti 内部 prompt/模型细节。沿用 `docs/research/memory-subplugin-frontier.md` 与 `docs/research/self-recursive-memory-sources.md` 中的官方链接，但**不把细节当作本轮直接核实**。
- **C 级（未核实）**：README 没有写、仅凭一般印象的细节。本文用「未核实」标注，**不可当作能力承诺**。
- 厂商 benchmark 数字是厂商自评，且 Mem0 README 自己声明其 2026-04 数字包含托管平台的专有优化、开源 SDK 不保证相同——不纳入能力矩阵。

## 1. 十条最重要的事实（Top 10）

1. **Hindsight 已不是「retain/recall」两件套，而是 retain / recall / reflect 三操作 + 后台 observations + mental models/pages。** README 核实：retain 用 LLM 抽取事实、时间、实体、关系并规范化；recall 并行做 semantic / keyword(BM25) / graph(entity+temporal+causal) / temporal 四路检索，RRF + cross-encoder 重排后按 token 预算裁剪；reflect 是更深的多记忆综合；observations 是后台从多条证据巩固出的「去重信念」，每条保留 exact quotes 与 proof count，新证据只强化/削弱/扩展而非静默覆盖；mental model 是「对某个问题的常驻答案」，定义一次问题后由后台重写，读取是纯 DB 读、无 LLM 调用；pages 是带 folder、可搜索、可投影为 Markdown 的 mental models。来源：Hindsight README `Core Concepts`。
2. **Hindsight 的记忆类型是 world / experience / observation / mental model 四层**，并处于 bank 隔离中；bank 有 background context 与 disposition traits（skepticism/literalism/empathy），写操作带 context、timestamp、metadata。来源：Hindsight README `Memory Types`、`Memory Banks`、`Retain`。
3. **本机 Hindsight coding-agent 0.9.1 是「零命令、自动」的产品化实现**：按 repo 自动分 bank（worktree 共用主 repo bank）；首次打开从近期 commit + 只读 codebase survey 自动 seed；每次 session start 后台补新 commit/对话并保持 5 个 page 新鲜；默认 session 第一轮自动注入一次 low-budget reflect，失败按 pages→recall 降级；session 结束自动写回 transcript。来源：`~/.hindsight/coding-agents/skill/hindsight-coding-agent/SKILL.md` 与 setup skill 配置表（`autoInject`、`autoInjectEveryTurns`、`reflectTimeoutMs`、`injectTimeoutMs`、`pageSearchLimit`、`recallTags` 等）。
4. **Hindsight 把「记忆的判断」产品化为 decision models**：`hs-decide-1-flash`（0.8B，判断事实是否新、哪些记忆相关、是否该改 page）让 recall/consolidation/reflect/pages 少调大模型；另配 `hs-rerank-1`、`hs-embed-1`。这提示记忆系统需要**结构化裁决输出**而非自由文本。来源：Hindsight README `Decision Models`。
5. **Hindsight 的生产面**：PostgreSQL+pgvector（或 Oracle 23ai）、层级配置、Prometheus 监控（LLM 调用/token/延迟）、webhooks（retain/consolidation/refresh 生命周期）、admin CLI（迁移/修复 bank/stuck operations）、tenant/auth/storage 扩展点、Memory Defense（每 bank 可选，扫描 retain 中 secret/PII 并按策略 redact 或 block）。来源：Hindsight README `Running in Production` 与 `Memory Banks`。
6. **MemOS 的官方 DSH 插件是真实存在的本地优先实现**：`apps/memos-local-plugin`（npm `@memtensor/memos-local-plugin`），README 核实「hybrid retrieval (FTS5 + vector), smart dedup, tiered skill evolution (L1 traces / L2 policies / L3 world model), multi-agent collaboration, local-first SQLite storage」，另有 Memory Viewer；云插件 `@memtensor/memos-cloud-dsh-plugin` 在每个用户请求首步前 recall、成功后写回，fail-open。完整 MemOS 服务另有统一 add/retrieve/edit/delete API、多模态（text/image/tool traces/personas）、Memory Cube、MemScheduler 异步摄取、自然语言 feedback/correction。来源：MemOS README。
7. **Letta 已换仓：`letta-ai/letta` 的 README 指向 `letta-ai/letta-code` 为当前源码**（含 agent harness、TUI、App Server、runtime），旧 V1 API server 在 `archive` 分支。当前 Letta 文档仍讲 memory blocks / archival / conversation memory、sleep-time agents、MemFS 等（B 级，来自前序调研）；不要只盯旧仓库源码。
8. **Mem0 在 2026-04 改成单遍 ADD-only**：一次 LLM 调用、不再 UPDATE/DELETE，记忆只累积；实体抽取/嵌入/跨记忆链接并加入检索打分；semantic+BM25+entity 多信号并行融合；时间感知检索；agent 自己确认的动作事实变成一等公民。README 明确新 benchmark 分数包含托管平台专有优化。来源：Mem0 README `New Memory Algorithm (April 2026)`。
9. **Graphiti 的核心不是「知识图谱」，而是带有效期与来源的 temporal context graph**：实体/关系事实带 validity windows；信息变更时旧事实 invalidate 而非 delete（可查 what's true now 或 at any point in time）；episodes 是原始输入、是每条派生事实的 provenance；显式 bi-temporal；混合 semantic+keyword+graph traversal 检索；可接 Neo4j/FalkorDB/Neptune/Relate。Zep 是商业企业版，Graphiti 是开源框架。来源：Graphiti README。
10. **其余系统的定位清楚区分**：A-MEM（NeurIPS 2025 研究项目）用 ChromaDB + Zettelkasten 笔记与「新记忆触发旧笔记演化」；MemoryOS（EMNLP 2025 Oral，已 PyPI + ChromaDB + MCP + Playground）是 short/mid/long-term + user profile 的分层系统；LightMem（ICLR 2026，MCP server）是带 PreCompressor/TopicSegmenter/MemoryManager 与 offline update queue 的轻量管线；basic-memory 是 Markdown 文件 + MCP 的双向知识库。来源：各 README。

## 2. 逐系统核实卡

### 2.1 Hindsight（hindsightai/hindsight）

- 官方：`https://github.com/hindsightai/hindsight`（`vectorize-io/hindsight` 重定向到此；MIT；README 于 2026-12-22 抓取）。文档 `https://hindsight.ai/oss`，API reference `https://hindsight.ai/oss/api-reference`，论文 arXiv:2512.12818。
- 存储/架构（README 核实）：生产 PostgreSQL + pgvector 或 Oracle AI Database 23ai；entities + relationships + time series，含 sparse/dense 向量；记忆在 bank 内，跨 bank 严格不泄漏。
- 类型（README 核实）：world facts、experiences、observations（巩固后带证据的信念）、mental models。
- 摄取与巩固（README 核实）：retain 由 LLM 抽 fact/time/entity/relation 后 normalize；后台把相关事实巩固为 observations（去重、证据引用+精确引文、proof count、refined not overwritten）；mental models/pages 后台重写。
- 检索（README 核实）：recall 四路并行（semantic、BM25、graph、temporal）→ RRF → cross-encoder rerank → token budget；reflect 用于需要「想一下」的综合；MCP 暴露 retain/recall/reflect。
- 更新/冲突（README 核实）：observations 随新证据 strengthen/weaken/extend，非覆盖；是否提供显式硬删除 API 本轮未核实（文档应有）。
- 多用户/多 agent（README 核实）：bank 隔离，per-tenant/per-bank 配置，metadata 可过滤；tenancy 扩展点。
- 技能/程序记忆：README 主文未把 skills 列为一等类型；coding-agent 自动写 page/initiative，是否自动生成技能未核实。
- 可观测（README 核实）：Prometheus indicators（LLM calls/tokens/latency）、webhooks、admin CLI、Memory Defense。
- 产品化：云托管 + 自托管 + Python/Node/Go/CLI/REST + MCP + 大量编码代理集成（含 DeepSeek Harness 的 coding-agents 包，本机安装 v0.9.1）。

### 2.2 MemOS（MemTensor/MemOS）

- 官方：`https://github.com/MemTensor/MemOS`；文档 `https://memos-docs.openmem.net`；本地插件 `apps/memos-local-plugin`；DSH 适配 `apps/memos-local-plugin/adapters/deepseek-harness/README.md`。
- 架构/存储（README 核实）：自托管服务需 Neo4j + Qdrant；本地插件 100% on-device、SQLite + FTS5 + vector；多 Memory Cube 做隔离/共享/组合；MemScheduler 异步摄取。
- 类型（README 核实）：统一 Memory API 覆盖 text、images、tool traces、personas；本地插件分层为 L1 traces / L2 policies / L3 world model，另有 crystallized skills。
- 摄取/巩固（README 核实）：MemScheduler 异步；本地插件 smart dedup、任务摘要、分层技能演化、feedback-driven retrieval；DSH 插件自动 per-turn recall/save、fail-open。
- 更新/冲突（README 核实）：统一 API 支持 add/retrieve/edit/delete；Memory Feedback & Correction 允许自然语言纠正/补充/替换。是否有版本历史与自动冲突检测未核实。
- 多用户/多 agent（README 核实）：Memory Cube 隔离与组合；local plugin 宣称 multi-agent collaboration。
- 可观测（README 核实）：Memory Viewer dashboard；其他指标未核实。
- 产品化：Apache-2.0、PyPI/npm、云 API、本地/云 DSH 插件、Viewer。**是目前与 dsh-copilot 最直接的同赛道竞品。**

### 2.3 Letta / MemGPT（letta-ai/letta → letta-ai/letta-code）

- 官方：`https://github.com/letta-ai/letta`（README 核实：当前源码在 `https://github.com/letta-ai/letta-code`，旧 V1 API server 在 `archive` 分支）；文档 `https://docs.letta.com`。
- 前序调研（B 级，官方文档）：核心是可编辑 memory blocks（常驻上下文）+ archival/recall memory + 工具调用的分页式上下文；Letta Code 引入 MemFS（git 版本化 Markdown 文件系统，根常驻、子目录按需读、默认不做语义搜索）；独立 skills；后台 dreaming/ sleep-time agents（native Windows 默认关闭，Cloud 默认）。
- 本轮 README 核实：Letta 定位 stateful agents，当前产品为 npm `@letta-ai/letta-code`（CLI/TUI、`letta server` App Server、channels、Agent SDK、Cloud）。
- 未核实：服务端存储引擎细节、sleep-time 的触发/调度参数、记忆冲突策略。
- 产品化：成熟商业 + 开源 SDK，但架构路线与 dsh-copilot 的「证据治理账本」不同——其强项是上下文工程与 agent 自编辑记忆，弱项（未核实是否补上）是结构化审计/冲突。

### 2.4 Mem0（mem0ai/mem0）

- 官方：`https://github.com/mem0ai/mem0`；文档 `https://docs.mem0.ai`；评测框架 `https://github.com/mem0ai/memory-benchmarks`。
- 架构/存储（README 未展开）：OSS SDK + 自托管 server + Cloud；一般认知为 vector store 可插拔，但本轮 README 未核实，标 C。
- 摄取/更新（README 核实）：2026-04 起 single-pass ADD-only（一次 LLM 调用，无 UPDATE/DELETE），记忆累积不覆盖；agent 生成/确认的事实一等公民；实体链接用于检索 boosting；多信号检索（semantic + BM25 + entity）；temporal reasoning 按问题类型排到正确日期的实例。
- 记忆类型：README 未列 world/experience/procedural 分类；历史 API 的 add/search/get_all/update/delete 仍存在与否未核实（新算法不再 update/delete）。
- 巩固/反思：无独立 reflect 或 pages 概念（README 未提）；旧版「抽取→与旧记忆比较→ADD/UPDATE/DELETE/NOOP」已被新算法取代。
- 产品化：OSS + Cloud + 自托管；基准数字自评且含专有优化（README 自述）。

### 2.5 Zep / Graphiti（getzep/graphiti，getzep/zep）

- 官方：`https://github.com/getzep/graphiti`、`https://github.com/getzep/zep`（README 核实：Zep 仓库定位 examples/integrations & more）；论文 arXiv:2501.13956。
- 架构/存储（README 核实）：Graphiti 是 Python 开源框架，自带 temporal context graph；存储后端 Neo4j 5.26 / FalkorDB / Amazon Neptune（+OpenSearch）/ Relate（嵌入式）；Zep 是商业 context layer，底层 Konig graph engine，无需第三方图库。
- 类型（README 核实）：entities、relationships/facts（带 temporal validity windows 的边）、episodes（原始输入、provenance）、communities（有 community summaries——见 README 对比 GraphRAG 表）。
- 摄取/更新（README 核实）：episode 实时摄取、自动抽取实体/关系、自动 invalidation（矛盾时旧事实失效而非删除）、显式 bi-temporal（validity + system time）、保留完整历史、可查时点真相。
- 检索（README 核实）：hybrid semantic + keyword + graph traversal。
- 冲突：自动 fact invalidation、contradiction handling 与 temporal history preserved（README 明确）。
- 产品化：Graphiti 开源框架 + Zep 企业产品；README 提醒 Graphiti 需自运维图库且非 Zep 同款。

### 2.6 A-MEM（agiresearch/A-mem）

- 官方：`https://github.com/agiresearch/A-mem`；复现实验仓库 `https://github.com/WujiangXu/AgenticMemory`。
- README 核实：动态记忆组织（Zettelkasten 原则）；ChromaDB 做索引与链接；新记忆生成带结构化属性的 comprehensive note；建立语义链接；**连续 memory evolution/refinement**——新记忆会触发旧笔记更新；对外是 `agentic_memory.memory_system.AgenticMemorySystem` 的 `add_note`/`read`/search 等 Python API。
- 未核实/README 未提：硬删除、冲突裁决、用户/agent 隔离、多模态、可观测性、生产部署。按研究原型看（NeurIPS 2025）。

### 2.7 MemoryOS（BAI-LAB/MemoryOS）

- 官方：`https://github.com/BAI-LAB/MemoryOS`；论文 arXiv:2506.06326；文档 `https://bai-lab.github.io/MemoryOS/docs`；平台 https://baijia.online/memoryos/ 。
- README 核实：EMNLP 2025 Oral；short-term / mid-term / long-term persona memory；自动化 user profile 与 knowledge update；层级存储 + 动态更新 + 检索 + 生成；可插拔 storage/update/retrieval；PyPI 包 + MemoryOS-MCP server（可作为工具接入 agent 客户端）+ ChromaDB + Docker + Playground；支持 BGE-M3/Qwen3 等 embedding；有 similarity_threshold 参数。
- 未核实：冲突处理、删除、审计、具体 heat/eviction 公式（README 提到参数但未读算法源码）。
- 产品化：研究开源 + MCP + Playground，偏个人化/对话记忆；不是编码 agent 专用。

### 2.8 LightMem（zjunlp/LightMem）

- 官方：`https://github.com/zjunlp/LightMem`；ICLR 2026。
- README 核实：轻量模块化框架，模块含 PreCompressor（`llmlingua-2`/`entropy_compress`）、TopicSegmenter、MemoryManager（openai/deepseek/ollama/vllm/transformers）、TextEmbedder/MMEmbedder、Retriever（Qdrant/FAISS/BM25）；config 有 `"update": "offline"`；提供 `lightmem.construct_update_queue_all_entries()` + `lightmem.offline_update_all_entries(score_threshold=0.8)`、`lightmem.summarize()`、`lightmem.retrieve`、MCP server；支持多模态 embedder；日志可配置。
- 记忆类型：README 未明确列 episodic/semantic；未核实三层 sensory/short/long-term 细节（论文口径，B/C 级）。
- 定位：研究框架 + MCP，不是托管产品。**「offline update」是显式的后台巩固入口，值得借鉴其「更新队列 + 阈值」形状。**

### 2.9 basic-memory（basicmachines-co/basic-memory）

- 官方：`https://github.com/basicmachines-co/basic-memory`。
- README 核实：本地知识存放在 **Markdown 文件**，人和 AI 都读写同一批文件，sync 保持同步；observations + wikilinks 形成 knowledge graph；可选 semantic search；MCP-native（Claude/Codex/Cursor/Obsidian 等）；Cloud/Teams 版提供实时协作、跨设备同步、scoped API keys、无限 notes/projects；本地路径靠 Git/Syncthing 手动同步；无 lock-in（纯 Markdown 可导出）。
- 未核实：底层 SQLite 索引、具体工具名、冲突合并策略。
- 定位：产品化的「可读文件记忆库」，强项是 human-in-the-loop、可携带、双写双向；弱项是缺少自动巩固/反思与冲突治理（README 未提）。

## 3. 能力矩阵（官方 README/本地源核实）

图例：● = 本轮在官方 README 或本地源码中明确看到该能力；◐ = 部分具备 / 仅在 README 间接提到 / 前序调研官方文档提到但本轮未重读；○ = README 未提且未核实；— = 不适用或非其定位。**「○」表示「未核实」，不等于「一定没有」。**

| 能力 | Hindsight | MemOS | Letta | Mem0 | Graphiti/Zep | A-MEM | MemoryOS | LightMem | basic-memory | dsh-copilot-memory（现状） |
|---|---|---|---|---|---|---|---|---|---|---|
| 显式写入 API | ● retain | ● add/edit/delete | ● blocks/archival（B） | ● add | ● add_episode | ● add_note | ● MCP/PyPI | ● add/offline update | ● write notes | ● memory_remember（仅候选） |
| 检索/召回 API | ● recall 多路 | ● retrieve | ● recall/archival（B） | ● search | ● hybrid search | ● search | ● MCP | ● retrieve | ● search | ● memory_search（FTS+vec+graph+rerank） |
| 深度综合/reflect API | ● reflect | ○ 未提 | ◐ sleep-time/agent 推理（B） | ○ | ○ | ○ | ○ | ○ | ○ | ○（仅 compaction 摘要 artifact） |
| 自动捕获/零命令接入 | ● coding-agent 自动 seed/写回 | ● DSH/云插件按 turn | ● agent loop | ◐ 集成层 | ● episode 摄取（需调用） | ○ 手动 add_note | ◐ MCP | ◐ 手动管线 | ◐ 手动/agent 写文件 | ● turn/end 后台抽取 |
| 后台/异步巩固 | ● observations、pages 后台刷新 | ● MemScheduler、L1→L2→L3 | ● sleep-time/dreaming（B） | ◐ 单遍提取 | ◐ 每 episode 增量更新 | ◐ 每次 add 时演化 | ● profile/knowledge 更新 | ● offline_update 队列 | ○（仅文件同步） | ◐ 仅 compaction 触发 consolidation_artifacts |
| 常驻画像/mental model/pages | ● mental models、pages | ● L2 policies/L3 world model/skills | ● memory blocks、MemFS（B） | ◐ 仅记忆条目 | ◐ entity/community 摘要 | ○ | ● long-term persona | ◐ 摘要 | ● Markdown 笔记/项目 | ◐ 仅每个会话的派生 artifact（无主题寻址） |
| 类型化时序图 + 有效期 | ● entities/relations/time series、temporal 过滤 | ◐ 服务图结构（Neo4j） | ○ 非图 | ◐ entity linking | ● bi-temporal、validity windows | ◐ 链接但无有效期 | ○ | ○ | ◐ wikilink 图 | ◐ 手工 memory_relations + 承诺 valid_from/to |
| 冲突/失效保留历史 | ● 证据加权 refine/invalidate | ◐ edit/correction/feedback | ◐ 未核实 | ◐ 新算法只追加、不显式失效 | ● 旧事实 invalidate 不删 | ◐ 改写旧笔记 | ○ | ◐ 未核实 | ◐ 文件/git | ● 承诺状态机、修订、裁决、superseded |
| 删除/隐私 | ● Memory Defense（redact/block）；删除 API 未核实 | ● delete API | ◐ | ◐（新算法去 UPDATE/DELETE） | ◐ invalidate≠purge | ○ | ○ | ○ | ● 删 Markdown 文件 | ● 级联 forget + secure_delete + 保留期 + 导出 |
| 多用户/多 agent/隔离 | ● bank、tenant、metadata 过滤 | ● Memory Cube、multi-agent | ● agent/cloud 多租户（B） | ● user/agent/run scope（C） | ● group_id（C） | ○ | ◐ 个人 user profile | ○ | ● projects、生成 API key（Cloud） | ● scope：user/project/session/task |
| 程序性记忆/技能 | ○ 未作为一等类型 | ● L1 trace→L2 policy→L3 world→skills | ● skills/MemFS（B） | ○ | ○ | ○ | ○ | ○ | ◐ 文档即技能 | ◐ 需人工确认的 memory skill 草稿 |
| 多模态 | ◐ 未核实（文本为主） | ● text/image/tool traces/personas | ◐ 未核实 | ◐ 未核实 | ◐ 未核实 | ○ | ○ | ● MM embedder（多模态） | ○ | ◐ 媒体由独立子插件承担 |
| 可观测/运维 | ● Prometheus、webhooks、admin CLI | ● Memory Viewer | ◐ | ◐ 平台 Dashboard | ◐ | ○ | ◐ Playground | ◐ logging | ◐ | ● getStatus、审计、评测脚本；无 metrics/webhooks |
| 产品化程度 | ● 云+自托管+SDK+MCP+编码代理 | ● 云+自托管+本地插件+Viewer | ● 商业+CLI+Cloud | ● 商业+OSS | ● Zep商业+Graphiti OSS | ○ 研究 | ◐ 开源+MCP+Playground | ◐ 研究+MCP | ● 本地+Cloud/Teams | — 本仓库内部插件 |

## 4. 横向模式：前沿已达成共识的「完整能力」清单

1. **写读思三条显式操作**：retain/write、recall/search、reflect/synthesize。只有前两条是 2024 年代际；前沿（Hindsight）把第三条做成显式 API + MCP tool。
2. **摄取时抽取，不只存原文**：LLM 抽 entities/relations/time/facts，normalize 成 canonical（Hindsight）；Mem0 实体链接；Graphiti 实体/事实抽取。
3. **分层记忆**：原始证据（episodes/experiences/traces）→ 巩固信念（observations/policies）→ 常驻视图（mental models/pages/world model/skills）。派生层可重建，不能反过来覆盖原始证据。
4. **后台异步巩固 + 触发**：Hindsight observations/pages 后台、MemOS MemScheduler、LightMem offline update queue、Letta sleep-time/dreaming、（本仓库仅 compaction 时）。
5. **时间性是一等公民**：时间戳带在写入上；recall 有时间过滤；事实有 validity window；冲突时旧事实失效但保留历史（Graphiti、Hindsight）。
6. **多信号检索融合**：semantic + lexical(BM25/FTS5) + entity/graph + temporal，再 RRF/rerank/token budget（Hindsight、Mem0、Graphiti、本仓库）。
7. **常驻视图无需查询时调用**：mental models/pages 读取是纯 DB 读，由后台重写（Hindsight）；memory blocks 常驻上下文（Letta）。
8. **隔离单元**：bank（Hindsight）、Memory Cube（MemOS）、group_id（Graphiti）、scope（本仓库）。
9. **结构化裁决而非自由文本**：Hindsight decision model（is-new、relevance、page-change）；Mem0 的 ADD-only 是对「旧式 ADD/UPDATE/DELETE 易错」的产品回应。
10. **运营面**：指标（tokens/latency/LLM calls）、webhook 生命周期事件、管理 CLI 修复 stuck jobs、Viewer/Playground。
11. **安全与隐私**：Memory Defense 入库扫描 secret/PII 并 redact/block；删除请求与「失效」语义分开。
12. **可携带性**：pages 可投影成 Markdown（Hindsight）；basic-memory 直接以 Markdown 文件为真源。
13. **技能/程序记忆分层**：trace → policy → world model → skill（MemOS）；Letta skills。
14. **多模态融合**：MemOS 原生 text/image/tool traces/personas；LightMem 多模态 embedder。

## 5. gap list for `dsh-copilot-memory`

现状依据：`packages/memory/README.md`（schema v8）、`src/tools.ts`（仅 `memory_search`/`memory_get`/`memory_remember`）、`src/service.ts` 方法清单。当前已具备：SQLite 单一账本、WAL/secure_delete、FTS5 + sqlite-vec + 有类型图 + RRF、外部 embedding/rerank、后台 LLM 抽取、compaction 时的派生 consolidation artifacts、子代理任务经验、需人工确认的 memory skills、作用域由 caller 解析、承诺状态机/冲突裁决/修订审计、保留期与级联删除、导出/导入、状态与评测。**以下按「对标前沿值得补齐」排序。**

### P0 — 不做就明显弱于前沿

1. **独立 Reflect / 深综合 API + tool（最大缺口）**。现状：只有 search/get；`consolidation_artifacts` 仅在 compaction 时生成，不是可调用的综合。建议：新增只读 `memory_reflect(query, scope, budget)` / `copilotMemory.reflect()`，在检索到的证据+承诺上做结构化综合，**输出必须带来源 id 和「不可信历史资料」标注**，不回写 active；Hindsight 把它做成显式 tool 且分 low/mid/high 预算；coding-agent 在首轮自动 low-budget reflect 并 pages→recall 降级。
2. **常驻视图：mental models / pages / 主题化 profile**。现状：无「对一个问题的常驻答案」；artifact 按 session 存且只是 compaction 摘要。建议：新增 `page`/`mental_model` 实体（name、question、scope、content、generatedFrom ids、generatorVersion、refreshedAt、stale），后台按证据变化刷新；读取纯 DB 无 LLM；可投影为 Markdown。对标 Hindsight pages、Letta memory blocks/MemFS、MemoryOS persona、Mem0 仅条目级的缺口。
3. **后台巩固从「仅 compaction」升级为独立调度**。现状：consolidation 只在 `compaction/summary` 与 surface replace 时检查，属于被动副产品。建议：按事件（turn/end、subagent/end、冲突、验证结果）、累积（N 条未处理证据）与维护（过期/失败重试/索引重建）触发；预算、幂等键、失败重试、可关闭；空闲/定时 sleep-time 巩固（对标 Hindsight observations/pages、MemOS MemScheduler、LightMem offline queue、Letta sleep-time）。
4. **Observations 层：证据加权、去重、proof count、refine-not-overwrite**。现状：承诺有独立可信度维度和修订审计；缺「多条观察自动合并成 belief，并保留 exact quote + 支持者计数，新证据增强/削弱/扩展」。建议：在 evidence 与 claim 之间加可重建的 observation 聚合（以证据 id 集合为内容），不要把聚合结果当权威事实。
5. **模型可调用的纠正/遗忘闭环**。现状：`memory_remember` 只提交候选；confirm/reject/correct/retract 只有 owner console/服务方法，模型无 tool 可提交纠正。前沿（Hindsight coding skill 明确要求 agent 发现错记忆时调用 ingest 写 `Correction:` 文档；MemOS 有 feedback/correction 与 edit/delete）都把「发现错了就修」做成 agent 可执行动作。建议：增加 `memory_correct` / `memory_retract` / `memory_forget` 工具，模型提交只进候选/争议队列，低风险可由用户策略自动生效；保持 scope 隔离与审计。
6. **自动冲突/失效检测（写入时的「is-new」判断）**。现状：有 `conflicts.ts`、adjudication 与 `superseded`，但新证据到来时自动判断「这与哪些现有承诺冲突、是否使旧承诺过期」的机制未在 README 证实为自动、默认开启。对标：Graphiti 新 episode 自动 invalidate 旧事实；Hindsight observations 随证据 refine。建议：对新候选执行结构化冲突判定（schema 约束），产出「不冲突/更新/矛盾」三态，更新只走可撤销状态迁移；不确定进 disputed。
7. **实体抽取与实体链接的一等支持**。现状：图是有类型边、`relate()` 显式建立；无自动实体/别名提取与 entity-centric recall。对标：Hindsight retain 抽 entity/relation 并 normalize；Mem0 实体链接做 retrieval boosting。建议：从证据后台抽 entities/aliases/relations，配去重与 scope 约束，检索加 entity 通道并可在结果中解释。
8. **召回参数与注入策略对标 Hindsight recall**。现状：`memory_search` 只有 query/kind/scope/history/limit/deep；自动注入只有下一次用户 turn 的 pre-step、800ms 预算。Hindsight：types、budget、max_tokens、include(entities)、temporal 过滤、四路融合；coding-agent autoInject 可选 reflect/pages/recall/none、失败降级、首 prompt + 每 N turns、compaction 后视作新 session 再注入。建议：扩查询契约（类型、时间窗、来源、是否含实体/历史、budget）；增加可配置注入模式与降级链；评测每个模式的 token 成本与任务增益。

### P1 — 值得补齐以接近/超越前沿

9. **时间感知检索与时间问答**：现状有 valid_from/valid_to 的 SQL 过滤与时间戳，但没有「current state / past event / upcoming plan」查询分类与时间排序（Mem0 temporal reasoning、Hindsight temporal 通道、Graphiti）。加 query-time time intent 与 timeline 视图。
10. **结构化裁决（decision model）**：为新/旧、相关性、是否改 page 建立 schema 约束的小判定（可本地小模型或宿主 LLM + 确定性校验），减少自由文本抽取失败与 LLM 调用；对应 Hindsight hs-decide-1-flash。
11. **证据到记忆价值的信用链与可观测召回回执**：记录 retrieved ids → 是否被引用/使用 → 后续验证/任务结果；没有可归因结果时记 unknown。对标 Hindsight coding skill「credit visibly, never credit memory that didn't contribute」、本仓库 self-recursive 设计审计 B2。这是「越用越聪明」的前提，也是当前最大评测缺口之一。
12. **技能/程序记忆的完整生命周期**：现状只从「成功任务经验」确定性起草、须人工 confirm、默认不可模型自动加载。前沿 MemOS L1 trace→L2 policy→L3 world model→crystallized skills、Letta skills。建议：保留人类门作为默认；增加证据门（独立验证/后续复用成功）的自动晋升候选与自动降级、版本与回滚；技能可声明适用条件/反例/验证方式。
13. **常驻第二层 profile/world model**：把重复出现的观察汇总成结构化 profile（偏好、约束、惯例）与项目世界状态（架构、规范、进行中的计划），显式版本化；对标 Hindsight pages / MemOS L3 / MemoryOS persona / ADR-0011 目标。
14. **多 agent / 团队共享记忆**：现状任务经验仅覆盖本地子代理谱系与项目范围；前沿 MemOS multi-agent collaboration、Memory Cube；Hindsight 按 tenant/bank 共享。可加团队/项目共享 scope 与只读共享、来源归属，不破坏现有 caller 强制 scope。
15. **可携带、人可读的投影**：pages/mental models 投影为 Markdown，可导入导出；basic-memory 直接把 Markdown 当共享真源。现状 JSON/SQLite 备份导出，人不方便读。建议：单向投影先做（账本→Markdown），避免双写冲突；可选 git 版本。
16. **运营面**：Prometheus 风格指标（LLM 调用/token/延迟/失败/降级/巩固队列）、生命周期 webhook（retain/consolidation/refresh）、管理 CLI（迁移、修复 stuck job、重建 bank）。现状 getStatus + monitor 有计数，但无导出端点/webhooks/CLI。
17. **Viewer/图浏览/冲突与页面编辑 UI**：现状 Settings 有搜索、审阅、状态；对标 MemOS Memory Viewer / Hindsight pages / Playground。加 pages 与图查看、冲突裁决队列的可视化。
18. **入库时的 PII/secret 防御策略**：现状已有凭据样式检测（用于外发与删除），Hindsight 有 per-bank Memory Defense（45 模式，redact 或 block 并可审计）。建议：可配置 per-scope 的 ingest 扫描/redact/block 策略与审计，独立于「删除」。
19. **多语言保真**：Hindsight 保留输入语言与实体原文（张伟不转写）；现状 FTS 支持中文 bigram 但抽取后实体/摘要是否保留原语言未核实。加评测断言（中英混合、专名不翻译）。
20. **多模态记忆融合**：MemOS text/image/tool traces/personas 统一检索；LightMem 多模态 embedder。dsh-copilot 已有独立 media 子插件，但记忆卡仍文本。评估是否需要把媒体证据摘要/OCR 接入同一 claim 检索。

### P2 — 需要但可以后做 / 谨慎借鉴

21. **更强的时间图/社区摘要**（Graphiti communities）：当前有类型图与限深扩展，可加社区级摘要与多跳时序扩展；先证明检索收益。
22. **决策/排序小模型自托管**（HS 的三个小模型）：成本与部署复杂度高，先用宿主 LLM 的结构化输出验证收益。
23. **自然语言编辑 API**（MemOS feedback）：用户说「其实不是这样，是…」→候选修订；必须走现有治理状态机，不能直接覆盖 active。
24. **Cloud/同步与自动更新**（Hindsight coding-agent 的 autoUpdate、sync 状态、usage stats）：本地优先可暂不做，但要有明确的兼容/导出路径。
25. **反思写回与自动实验**：本仓库 self-recursive 设计审计已指出风险（自证、漂移、Goodhart）。任何自动晋升都必须有独立验证与回滚，不照搬厂商「自动学习」口号。

### 已经持平或领先、不要退步的项

- 作用域强制由宿主 caller 解析、不信任模型提供的 scope：强于多数开源实现。
- 不可变修订 + 修订审计 + 独立可信度维度 + 冲突裁决记录 + 删除级联/secure_delete/WAL 截断：对 Graphiti「invalidate 不删」是必要的隐私补齐。
- 外部向量/rerank/LLM 的出域控制（凭据引用、敏感级拦截、offScope、预算、fail-open）+ 审计导入校验：前沿产品未必开源可见。
- 任务经验只注入已提交的祖先/兄弟经验、技能默认不自动模型加载：安全默认优于 MemOS 的自动技能演化，补齐时应保留为默认。

## 6. 不该照搬 / 需谨慎

- **Mem0 的 ADD-only 是对 UPDATE 错误率的规避，不等于解决冲突**；需要能表示「旧事实失效但历史保留」。dsh-copilot 的 superseded 模型更可审计，不要退回只追加。
- **A-MEM 的直接改写旧笔记会产生不可追溯漂移**（本仓库已有审计结论）；如做记忆演化，只改派生层并保留原文。
- **自动 reflect → 自动 active** 风险大；Hindsight 的 reflect 是查询时产物，pages 是后台派生且可重建。dsh-copilot 应让自动巩固只产生候选/派生视图，active 承诺仍需证据门或用户确认。
- **LightMem/厂商 benchmark** 的结果依赖检索器/预算/judge，已有调研指出 raw-turn 强基线；以任务净收益（VibeMemBench 式可执行测试）为准。
- **Graphiti 的「不删除」不满足遗忘/隐私请求**；dsh-copilot 的 forget 必须同时清图索引与派生页。
- Hindsight 的 decision model、embedding 模型为自研小模型；dsh-copilot 需保留模型可替换与无外部依赖的降级路径（现有设计已如此）。

## 7. 来源清单（本轮直接访问）

- GitHub API 元数据（2026-12-22）：hindsightai/hindsight（size 888845 KB，pushed 2026-12-22T12:19Z，MIT README；vectorize-io/hindsight 301 重定向）；MemTensor/MemOS（pushed 2026-12-22T12:26Z）；letta-ai/letta（README 指向 letta-ai/letta-code）；mem0ai/mem0；getzep/graphiti；getzep/zep；agiresearch/A-mem；BAI-LAB/MemoryOS；zjunlp/LightMem；basicmachines-co/basic-memory。
- README 原文（raw.githubusercontent.com，main 分支，已落盘到临时目录仅供比对）：
  - Hindsight: https://github.com/hindsightai/hindsight/blob/main/README.md （`Core Concepts`、`Memory Types`、`The Three Operations`、`Observations`、`Mental Models & Pages`、`Decision Models`、`Memory Banks`、`Running in Production`）
  - MemOS: https://github.com/MemTensor/MemOS/blob/main/README.md （`Key Features`、`MemOS Plugin`、`memos-local-plugin`）
  - Letta: https://github.com/letta-ai/letta/blob/main/README.md （当前源码在 letta-ai/letta-code；letta-code README）
  - Mem0: https://github.com/mem0ai/mem0/blob/main/README.md （`New Memory Algorithm (April 2026)`）
  - Graphiti: https://github.com/getzep/graphiti/blob/main/README.md （`What is a Context Graph?`、`Why Graphiti?`、`Graphiti vs. GraphRAG`、`Graphiti vs Zep`）
  - A-MEM: https://github.com/agiresearch/A-mem/blob/main/README.md
  - MemoryOS: https://github.com/BAI-LAB/MemoryOS/blob/main/README.md
  - LightMem: https://github.com/zjunlp/LightMem/blob/main/README.md
  - basic-memory: https://github.com/basicmachines-co/basic-memory/blob/main/README.md
- 本机 Hindsight coding-agent（v0.9.1）：`C:/Users/ellio/.hindsight/coding-agents/package.json`、`plugin.json`、`skill/hindsight-coding-agent/SKILL.md`、`skill/hindsight-coding-agent-setup/SKILL.md`（配置项 `autoInject`、`autoInjectEveryTurns`、`reflectTimeoutMs`、`reflectToolTimeoutMs`、`injectTimeoutMs`、`pageSearchLimit`、`reflectBudget`、`recallOptions`、`retainTags`/`recallTags`、`optInOnly`/`optInPaths`、`daemonSettings` 等）。
- 本仓库当前实现：`packages/memory/README.md`、`packages/memory/src/tools.ts`、`packages/memory/src/service.ts`；前序调研 `docs/research/memory-subplugin-frontier.md`、`docs/research/self-recursive-memory-sources.md`、`docs/research/self-recursive-memory-design-audit.md`。

## 8. 尚未核实 / 后续补证（明确留给后续）

- Hindsight 的删除 API、显式无效化（invalidation）调用路径、reflect 是否持久化、observations 的调度触发与并发策略；本轮只核实 README 与本地 coding-agent 的外围文档，未读其 `hindsight-api` 源码/OpenAPI（克隆过大，本轮未完成）。
- MemOS 本地插件源码中 L1→L2→L3 晋升与 skill 生成的具体触发/阈值；多 agent 共享的权限模型；是否保存修订历史。
- Letta 当前 `letta-code` 的 memory blocks / sleep-time / MemFS 实现细节（本轮只核实仓库迁移与当前定位）。
- Mem0 开源 SDK 的存储后端、作用域参数、是否保留 delete/update API；Graphiti 的冲突判定 prompt、社区摘要、并发与成本；A-MEM 的删除/冲突能力；MemoryOS 与 LightMem 的具体算法和隔离能力；basic-memory 的索引与冲突合并。
- 所有系统均未做本地运行验证或 benchmark 复现；本文只评估「实现中存在什么能力」，不背书效果。
