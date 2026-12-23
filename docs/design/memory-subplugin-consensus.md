# dsh-copilot-memory 设计共识与共享理解

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 日期：2026-12-22
- 状态：访谈前沿已清空；设计决策已锁定（含 2026-12-22 记忆信封补充），尚未进入实现。
- 后续目标（2026-12-22 grill）：[世界模型与价值模型目标设计](memory-world-value-model-target.md)、[ADR-0011](../adr/0011-explicit-world-and-value-models.md)；与本文件冲突处以后者为准。自递归审阅见 [V2 设计](memory-self-recursive-improvement.md) / [ADR-0012](../adr/0012-self-recursive-memory-loop.md)。
- 背景：[记忆子插件前沿研究](../research/memory-subplugin-frontier.md)
- 术语：[GLOSSARY.md](../../GLOSSARY.md)
- ADR 索引：[0001](../adr/0001-native-in-process-memory.md)、[0002](../adr/0002-sqlite-single-file-memory-store.md)、[0003](../adr/0003-scoped-evidence-and-commitment-model.md)、[0004](../adr/0004-external-inference-and-credentials.md)、[0005](../adr/0005-lifecycle-capture-recall-deletion.md)、[0006](../adr/0006-host-skills-and-subagent-experience.md)、[0010](../adr/0010-unified-memory-envelope.md)

## 1. 结论

是的，可以基于研究结论设计一个**目标态能力不弱于现今前沿、但更原生地长在 DSH 接缝里**的记忆子插件：它不启动独立服务，也不把宿主已有的持久化、生命周期、提示词、工具、技能和凭据系统重造一遍。核心差异不是“又一个向量库”，而是：

1. 证据—承诺分离、可审计可修订的长期记忆账本；
2. 同一 SQLite 文件内的账本、FTS5、`vec0` 向量与图边多模索引；
3. 宿主原生生命周期驱动的捕获、召回、子代理经验与技能晋升；
4. 外部 LLM/embedding/rerank 为可关闭、可观测、可降级的增强，而非事实来源。

这不是对性能或效果的先验保证；`sqlite-vec` 实载与预算标定等仍需实现后的验证门槛。

## 2. 已锁定决策

### 2.1 目标、范围与原生程度（Q1–Q5）

- 目标态能力面与 MemOS 官方 DSH 本地插件、Hindsight 对齐，参考 Letta/Zep；以自建可执行评测与真实任务净收益验收，不追厂商榜单分数。
- 单 owner、单 Host（同一 DSH_HOME）；多 workspace/多 agent 在显式授权下共享。首个验证域为编码/项目协作与跨项目工作偏好；数据模型领域无关。多租户、跨设备同步、生活多模态后置。
- 原生四条判据：进程内无 daemon/无默认 HTTP；长期状态由插件自有、宿主数据目录内的存储承载；捕获/召回/巩固由宿主生命周期驱动；管理与设置复用 DSH 原生 Settings/Plugins 页面。只依赖公开/文档化接缝，不 monkeypatch、不改宿主源码；兼容目标 `0.3.x`（当前 `0.3.0-rc.4`）。
- 会话日志是“发生过/模型实际看过什么”的权威；插件自有 SQLite 账本是长期记忆的权威；索引/摘要/画像/世界状态快照都是可重建派生视图；记忆进入模型必须走带 source 的正式日志通道，不新增第三方 Session 事件类型。
- 自动记录候选证据；按需自动召回（硬 deadline、fail-open、空命中不注入）；只有明确低风险事实/用户指令可自动 active；模型推断/敏感结论保持候选；用户可暂停、查看依据、纠正、撤销与真正删除插件自有数据。

### 2.2 外部推理、凭据与数据流（Q6、Q9–Q11、Q25）

- 默认复用宿主 LLM；仅当显式配置专用记忆模型/路由时才切换。模型调用有 token/超时/并发上限且可关闭。
- 当共享凭据 `SILICONFLOW_API_KEY` 可用时默认启用 `BAAI/bge-m3` embedding（1024 维、8192 tokens）与 `BAAI/bge-reranker-v2-m3` rerank；模型、端点、开关、超时可配置；embedding 单批最多 32 项；rerank 按 SiliconFlow `/v1/rerank` 原生协议调用。
- 现有 key 属于 `.credentials.yaml` 的 `refs` 空间：Host 用 `credentialRef('SILICONFLOW_API_KEY')`，页面通过 `remote.credentials.describe/set/unset` 操作，每次按操作解析；Config 仅存非敏感设置；`role('secret')` 不当作凭据存储。未来如需隔离可加可选专用 `apiKeyRef`，默认仍用共享引用。
- 只发送最小必要片段；`sensitivity=secret` 或凭证/令牌模式永不外发；作用域可设 `externalInference: off`；设置页展示 provider/model/用途；插件日志不记录秘密或完整外发文本。
- 无 key、限流、网络/超时失败或不支持的模型/扩展时退化到本地 FTS5/关键词/原排序；写入侧 embedding 可延迟重试；不阻塞工具、turn 或 `session/flush`。

### 2.3 嵌入式存储（Q24、Q27、Q28、Q33）

- 采用**单一 SQLite 文件**同时保存证据、承诺、修订、关系边、FTS5 全文索引、`vec0` 向量索引；不在 v1 引入独立图数据库或向量服务。SQLite 的“图”是节点/边表 + 递归 CTE 遍历，不是原生 Cypher 图引擎。
- 该 SQLite 文件是插件唯一权威长期记忆存储（取代早先 `ctx.storageDomain` 承载账本的方案）；位置在 `DSH_HOME` 下由 `dsh-home-paths` 规范定位的插件数据目录；宿主 Session log 仍是会话事实权威；`storageDomain` 不承载记忆事实。
- 运行时以 `node:sqlite` 为主（本机 DSH Electron/Node 24.22.3 可用，`allowExtension` 入口与 FTS5/递归 CTE 已实测；包要求 Node >=22.18.0）；`sqlite-vec@0.1.9` 约 0.29 MB（Windows）。2026-12-22 原复核曾撤回未实现的后备承诺；`followup-storage-hardening` 重新安装并实测 `better-sqlite3@13.2.0` 后，以 `optionalDependencies` + 窄适配器恢复为“`node:sqlite` 模块无法加载时自动后备”，打开/迁移错误不切换；两者都缺失时仍明确 `ledger-unavailable` 降级并拒绝写入（ADR-0002 决定 2）。单写者/WAL，限制查询深度/k；切换 embedding 模型需全量重建并标记旧向量过期。每条连接启用 `secure_delete=ON` + 512 页 WAL 自动 checkpoint；硬删除/保留期清除后有界 checkpoint，显式维护可 VACUUM；仅保证插件活动文件字节，不含 OS 快照/备份/介质层。
- **原型门槛（Q33）**：在 DSH 实际运行时及 Node 22.18/26 验证 `node:sqlite` + `sqlite-vec` 加载 Windows `vec0.dll`，并在同一库完成 WAL/事务、FTS5、`vec0` 写入/KNN、递归 CTE、删除/回滚。通过后固化；`better-sqlite3` 后备由后续存储加固重新验证并作为可选后端（见 ADR-0002 决定 2）；若 `sqlite-vec` 在 Windows 无法加载或性能不可接受，则退回“SQLite 负责证据/承诺/FTS/图边 + 可重建本地向量索引”的降级路径，并重新评估 LadybugDB 等方案。
- **原型结果（2026-12-22，已通过）**：一次性原型在 DSH Electron 44.11.5 / Node 24.22.3、官方 Node 22.18.0、系统 Node 26.14.0 三个运行时均 7/7 检查通过；实际加载 Windows `vec0.dll`，同一文件的 WAL、关系+FTS5+vec0 写入/回滚、级联删除、close+reopen、递归 CTE（含路径守卫）均按预期工作。发现 `node:sqlite` 对 `vec0` rowid 参数必须使用 `BigInt`。原型脚本与说明已在 #79 最终清理时删除（一次性 throwaway，不再保留在仓库）；真实 1024 维 BGE 与中文分词由后续工单覆盖，2000 条/1024 维规模、三进程协作写、Windows DLL 加载/关闭/升级锁与删除残留由 [存储加固记录](../implementation/followup-storage-hardening.md) 覆盖；多 Host 正式并发模型/IPC、数万级 soak、版本间热升级仍未验证。
- 当前最小风险结论有证据边界：没有已验证成熟、全离线、Windows 原生的单一多模库；LanceDB、LadybugDB、DuckDB、SurrealDB、CozoDB 的取舍与未核实项见前沿报告与 ADR-0002。

### 2.4 生命周期、召回、捕获、保留与删除（Q13–Q15、Q21–Q23）

- **自动召回**：面向用户的直接主代理 turn（以及本地子代理新 activation）在首个 step 经 `agent/pre-step` 进行有界检索；追加一条带稳定来源、标为不可信历史资料的紧凑 memory card；硬 deadline、空命中不注入、失败 fail-open、保留 `startsRequestSeries` 等字段。后续 step/子代理默认不重复全量注入；深查用 memory 工具。
- 动态记忆不进 `systemPrompt.context` 或每轮系统提示；`systemPrompt.section` 仅放稳定、简短的使用约定；不通过 `agent/request`、`llm/stream` 改消息/请求。
- 自动召回默认总预算暂定约 **800ms**（可配置），但按 Q23 不把该数值当定论；实现后做多轮基准（本地/含 embedding/缓存/规模/网络）确定最终值。自动路径默认不调 rerank；rerank 仅用于主动深查（暂定约 3s，可调）。
- **捕获**：`session/event` 仅按 `(sessionId, seq)` 幂等入队，不同步回写；在成功完成的 `turn/end` 后后台抽取/巩固；排除 system prompt、插件注入/工具中间消息、失败/取消的 `assistant/attempt`、隐藏推理、压缩摘要本身；compaction 摘要只是巩固/派生失效信号，不替换宿主摘要器；不在 `session/flush` 或 `agent/turn-stopping` 做重任务；`session/disposed` 只清缓存/有界收尾；恢复/fork 通过持久账本、会话读取或投影补齐。
- **对象**：v1 一等记忆对象为证据 + 承诺（fact、decision、preference、constraint）；程序性经验先为候选经验/记忆技能；世界状态是派生视图；转移假设/预测只能候选。
- **冲突/修订**：用户明确纠正可直接新 active 并 supersede；同作用域可验证权威工具新观察可自动 update 当前状态；推断/低可信与 active 冲突只能 disputed；同优先级冲突保留争议，不按最新总赢；AGM 仅作规范/测试参照，不声称合规。
- **保留**：插件最小摘录默认 30 天、候选 14 天未确认过期、active 无固定 TTL；派生索引可随时重建、不长期备份；Secret/敏感信息按最小化规则。
- **删除**：只承诺清除插件自有账本、FTS5/vec0/边索引、缓存与插件副本；DSH 宿主 Session 日志/遥测不在删除能力内并在 UI 明示。撤回、过期、归档、物理删除语义分开且级联。
- **静态保护与备份（Q32）**：v1 不引入 SQLCipher/整库加密、不自动云备份；库文件位于 `DSH_HOME` 下按宿主权限规范保护的插件目录；提供主动导出/本地备份和彻底删除。

### 2.5 作用域与身份（Q20、Q30）

- **用户作用域**：跨项目共享稳定偏好/约束。
- **项目作用域**：同一规范化 git 项目（包括其 worktrees）共享；不使用临时 Workspace UUID/单次 cwd 作为长期键；项目内临时目录/worktree 细节作为更窄上下文。
- **任务作用域**：一次主代理直接用户 turn 及其派生的子代理 activation 树；同树共享已提交经验，并行中的未提交输出不可见；不自动跨到下一独立用户任务。
- **会话作用域**：绑定单个 Session 的临时作用域。临时信息不自动升格为项目承诺。

### 2.6 设置/管理页、程序性记忆与子代理（Q8、Q16–Q17、Q26、Q29–Q31）

- **原生页**：v1 提供 Settings/Plugins slot 页（Client 半 + 宿主 slots，不启动独立 HTTP Viewer）：SiliconFlow 密钥存在/替换/清除、embedding/rerank 开关与模型、暂停捕获/召回、记忆搜索/审阅候选/确认拒绝/纠正/遗忘/导出；页面只拿凭据存在状态，不拿明文。
- **记忆技能**：技能文件在插件自有可写数据目录；插件以独立唯一名称 `ctx.skills.registerProvider` 提供给宿主 `ctx.skills`，晋升/更新/删除后 `control.invalidate()`，随 fiber 卸载；不写安装目录、`~/.dsh/skills` 或项目 `.agents/skills`；由宿主 `skill` 工具与 `/name` 消费。新晋升默认 `disable-model-invocation: true`，用户审核后才能模型自动加载；不放秘密/未核实外部文本。
- **子代理范围**：仅本地 in-process `spawn`/`fork` 子代理；外部 ACP/Codex/Claude Code 等 Agents 不是子代理、不纳入自动记忆。
- **子代理召回**：每次新 activation/新任务的首个 step 自动按自身当前任务输入召回；不重复注入 fork 继承父历史；可用 memory 工具；child-specific 注册挂在 `agent.ctx`（父 `agent.ctx` 的注册不会继承）。
- **子代理经验**：配对 `subagent/start`–`subagent/end` 的 `runId` + child `sessionId` 为幂等键；`subagent/end` 后异步从 child 自身日志生成任务经验（不阻塞父通知、不重复抽取 fork seed、不靠裸 `turn/end`/`agent/disposed`）。
- **两层经验**：任务经验记录自动写入（历史/候选，可在任务谱系与项目范围检索，不是 active 承诺）；可复用承诺/技能按 ADR-0003/Q19 与 ADR-0006/Q17 门控升格；子代理可 `memory_search/get` 和提交候选 `memory_remember`，但不能绕过门控直接 active 或发布技能。

## 3. 架构总览

```text
宿主生命周期                       记忆插件（进程内 Cordis）                      数据
session/event（提交后） ────────► 轻量幂等入队                                │
turn/end（成功）或 subagent/end ──► 后台抽取/巩固 ──► 候选/任务经验 ──► 状态机 ──► SQLite（权威账本 + FTS5 + vec0 + 边表）
agent/pre-step（主/子代理首步）──► 有界召回 ◄── 混合检索（FTS/向量/图边） ◄──┘
                                     │
                                     ├─► 带来源的 memory card / 工具结果（logged）
                                     ├─► 原生设置/记忆页（Client slots）
                                     ├─► 宿主 SkillProvider（记忆技能）
                                     ├─► 宿主 LLM（默认） / SiliconFlow（key 可用时，可降级）
                                     └─► 宿主 Session 日志（原样权威；不写入未知事件）
```

## 4. 验证门槛与尚未验证事实

1. **P0 SQLite 原型门槛（2026-12-22 已通过机械验证）**：DSH Electron 44.11.5 / Node 24.22.3、Node 22.18.0、Node 26.14.0 上均成功加载 `sqlite-vec@0.1.9` 的 Windows `vec0.dll`；同库 WAL、关系/FTS5/vec0 事务与回滚、删除、重开、递归 CTE 均通过 7/7 检查。`node:sqlite` + `vec0` rowid 参数需 `BigInt`；`better-sqlite3@13.2.0` 后备已由 `followup-storage-hardening` 实测实现（ADR-0002 决定 2）。后续已补：Windows DLL 加载/关闭/原地升级锁定、secure_delete+有界 checkpoint 的插件活动文件字节擦除、2000 承诺/1024 维/6000 关系规模与三进程协作写；仍限单写者、数万级 soak/多 Host 正式协议与版本间热升级未验证。证据见原型目录与 [存储加固记录](../implementation/followup-storage-hardening.md)。
2. **P0 DSH 接入实测**：子包 build、bundle patch 解析、工具可见性（含子代理与 chat preset 限制）、`agent/pre-step` 注入、`session/event`/`subagent/end` 事件、设置页与 `remote.credentials` 写入、`ctx.skills.registerProvider` 热更新。此前事实均为本机 0.3.0-rc.4 安装包文档/源码静态核实或只读探测。
3. **P1 外部推理**：SiliconFlow 免费模型/账号资格/限流与延迟实测；后台调用预算与降级；嵌入维度/模型切换迁移；外发内容脱敏测试。
4. **P1 评测**：以 raw-turn、FTS5-only、last-write-wins 等强基线对比；非法/过期/冲突/跨作用域/投毒/删除；编码任务用可执行测试验证；价值侧用用户金标而非只靠自动 judge。
5. **P1 预算标定**：Q23 的 800ms/3s 只是暂定值，多轮基准后再定；记录 p50/p95 延迟、token、入库/索引成本、召回准确与用户纠正率。

## 5. 明确后置/非目标

- 多租户、跨设备同步、共享 memory bank、多模态/生活助理记忆（首版后置）。
- 外部 Agents（ACP/Codex/Claude Code 等）的自动记忆注入/捕获。
- 独立图数据库（LadybugDB 等）进入 v1 硬依赖；LanceDB 大依赖；DuckDB/SurrealDB/CozoDB 替换当前 SQLite 路线。
- OWL 2 DL 推理机/全 SAT 求解器/AGM 形式合规声明；生成式世界模型、RL/RLHF 奖励模型训练、参数级记忆/微调。
- SQLCipher 整库加密、自动云备份、独立 HTTP Viewer/daemon 服务。

## 6. 下一步

Q33 的 SQLite 单库多模原型已于 2026-12-22 通过机械验证（原型脚本已在 #79 删除；结论见 [ADR-0002](../adr/0002-sqlite-single-file-memory-store.md)）。下一步先做 **DSH Plugin Manager 干净安装/工具可见性/技能 provider/凭据设置页** 的最小原生骨架验证，然后按 P0 实现“证据账本 + 承诺候选/审阅 + 混合检索 + 删除闭环 + 原生设置页”的最小记忆闭环；真实 1024 维 BGE、中文分词、并发/锁与 Q23 预算标定在对应 P1/P0 原型中验证。

实现时需同时纳入统一记忆信封输入契约（[ADR-0010](../adr/0010-unified-memory-envelope.md)）：先落地 Memory Envelope schema/校验、Session Log 适配器与显式 ingest 入口，其他来源采集器分阶段接入；本设计补充尚未实现，也未下载任何模型或运行推理。

## 7. 问答追踪

| 访谈问题 | 主题 | 落点 |
|---|---|---|
| Q1–Q5 | 目标、范围、原生判据、权威账本、自动性与用户主权 | ADR-0001、ADR-0003、ADR-0005 |
| Q6、Q9–Q11、Q25 | 外部推理、SiliconFlow 模型、外发边界、凭据引用、默认模型路由 | ADR-0004 |
| Q7、Q24、Q27–Q28、Q33 | 嵌入式存储、SQLite 单文件、原型门槛与回退 | ADR-0002 |
| Q8、Q17 | 宿主技能加载、记忆技能晋升与信任 | ADR-0006 |
| Q12 | 派生索引与权威账本边界 | ADR-0002、ADR-0003 |
| Q13–Q15、Q21–Q23 | 自动召回、捕获、保留、删除、延迟预算 | ADR-0005、ADR-0004 |
| Q16 | 原生设置/管理页 | ADR-0001、ADR-0004 |
| Q18–Q20 | 对象范围、自动修订策略、作用域身份 | ADR-0003 |
| Q26、Q29–Q31 | 子代理召回、任务经验、记忆技能、外部代理边界 | ADR-0006 |
| Q32 | 静态保护与备份 | ADR-0003 |

## 8. 补充决策：统一记忆信封（E1–E10，2026-12-22 续）

记忆输入从“仅会话事件自动捕获”扩展为统一的来源摄取契约，详见 [ADR-0010](../adr/0010-unified-memory-envelope.md)。

- **术语**：新增 **记忆信封（Memory Envelope）** 并写入 [GLOSSARY.md](../../GLOSSARY.md)；不新增 Transcript 术语，会话记录继续使用 **会话日志（Session Log）**，音视频转写归 **派生媒体证据**。
- **职责**：信封 = 来源级、不可变、带 `schemaVersion` 的输入容器（内含规范化 chunk 与可回源 locator）；不是证据、承诺或技能；经摄取可产生 0..N 条 **证据**。
- **统一与差异**：所有信封进入同一摄取、索引、抽取、巩固、去重、冲突、召回与删除管线；但来源类型、来源信任、派生链、敏感度、作用域与保留策略不统一。外部来源默认只作证据/候选，不自动 active 或生成技能；会话中用户明确陈述按既有规则。
- **内容边界**：只保存有界规范化块/摘录、来源 locator 与派生链；不复制完整原始文件、整份会话日志或整段媒体；大二进制不进入 memory SQLite；原件留在来源所有者处，凭 locator 回查。
- **摄入与作用域**：自动捕获仍仅来自 Session Log；网页、本地文件、音频、视频需显式入口（`memory_ingest`/来源适配器/桥接），默认落当前 task/session，升格 project/user 需明确条件或用户确认。信封契约纳入 memory v1 并覆盖五类 `sourceKind`，专用来源采集器分阶段实现。
- **归属与桥接**：memory 拥有信封 schema、版本、校验与存储；媒体、文件、网页仅是来源适配器。媒体上下文仍拥有媒体证据，桥接以引用、时间区间与哈希转换，避免复制真相或双写。
- **去重与佐证**：内容哈希 + 来源定位用于去重/复用；不同来源对同一事实的支持保留为多条独立证据/佐证，不因文本相似合并来源或降低可信度；冲突保留争议并沿用既有作用域/信任/时间规则；外部内容按不可信数据防范提示注入。
- **保留与删除**：信封/摘录沿用证据保留策略（默认约 30 天可配置；active 承诺/已审技能不依赖信封永久存在）；删除 memory 只清除插件自有信封、证据摘录、索引与缓存，不删除 Session Log、原文件、媒体原件或外部网页，界面/记录需说明边界；来源变更后将信封标 stale，重新抓取产生新版本，不改写旧快照。
