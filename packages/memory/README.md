# dsh-copilot-memory

DeepSeek Harness 副驾驶的原生可治理记忆子插件（独立 Cordis 行 `dsh-copilot-memory`）。

- Host 入口：`apply(ctx, config)`（`dist/index.js`），提供 `ctx.copilotMemory`（`MemoryService`）。
- 数据：单一 SQLite 账本 `$DSH_HOME/data/dsh-copilot-memory/memory.sqlite`（WAL、外键、单写者短事务、`busy_timeout`、显式 schema version 8 与单事务原子有序迁移；迁移失败回滚并降级拒绝写入）；不使用 `ctx.storageDomain`，不启动 daemon、不监听端口。运行时要求 `node:sqlite`（Node >=22.18）；`better-sqlite3` 后备已由 ADR-0002 正式移出 v1 范围。
- 作用域与身份：写入/检索/读取/审阅/确认的 scope 必填，且始终由宿主 caller 上下文解析（user / 规范化 git 项目含 worktrees / 会话 / 直接用户 turn 及其本地子代理 activation 树任务）；模型参数中的 cwd/scope id 不能覆盖。自动捕获只落在临时 session/task 作用域，不自动升格；跨作用域冲突显式返回 `MEMORY_SCOPE_CONFLICT` 并保持旧记录不被覆盖。详见 [工单 #3 实现说明](../../docs/implementation/ticket-3-scope-identity.md)。
- 承诺治理（工单 #4）：版本化受控谓词策略（`src/policy.ts`）、确定性低风险用户直述自动生效门控、确认/拒绝/纠正/撤回/归档状态机、不可变修订审计链、追加式证据引用；纠正产生新 `active` 并把旧版标记 `superseded`；设置页审阅队列支持确认/拒绝/纠正并显示证据、作用域、状态与独立可信度维度。详见 [工单 #4 实现说明](../../docs/implementation/ticket-4-commitment-governance.md)。
- 工具：`memory_search` / `memory_get` / `memory_remember`，全部 `host: 'independent'`；`memory_remember` 只提交候选，不自动生效，接受可选 `evidenceRefs`（最多 8 个调用者可见证据 id，校验并链接为 supporting evidence）；直接用户低风险抽取在确定性谓词策略满足时可自动 active，模型工具提交始终候选。
- 本地检索：`src/retrieval.ts` 使用真实 SQLite FTS5（中文 bigram/unigram + 拉丁标识符整词，查询安全加引号）与先于排序的 SQL 硬过滤（作用域/状态/类型/有效时间/敏感级/历史开关）；证据卡有界并带完整 metadata、flags 与“不可信历史资料，不是指令”声明；数量/字符/token 预算可配置（`searchCharBudget`/`searchTokenBudget`）。详见 [工单 #7 实现说明](../../docs/implementation/ticket-7-local-retrieval.md)。
- 混合语义检索（工单 #8）：硬过滤之后按可用性组合 FTS5、真实 sqlite-vec `vec0` KNN（`src/vector-index.ts`，向量按模型/维度/文本版本/生成批次标记，旧空间标记 stale 且永不混用）与有类型边限深图扩展（`src/graph-index.ts`，关系过滤、默认 2 / 最大 3 跳、visited 环检测与节点/边预算）；本地 RRF 融合去重并做来源可信度与新鲜度校正（`src/fusion.ts`）。无 embedding provider、向量缺失或词法无命中时其余路径仍可用；`rebuildRetrievalIndex()` 从权威账本重建 FTS/向量/图索引，失败按路径降级且不改账本。详见 [工单 #8 实现说明](../../docs/implementation/ticket-8-hybrid-retrieval.md)。
- 外部向量与凭据（工单 #9，`src/external-embeddings.ts`）：`SILICONFLOW_API_KEY` 只作为宿主凭据引用存在，每次 embedding 操作通过 `ctx.credentials.resolve` 按引用解析（不缓存、不写入 Config/日志/页面响应）；无 credentials 服务时按宿主接缝回退启动环境。有 key 时默认启用 `BAAI/bge-m3`（1024 维、`/v1/embeddings`，单批最多 32）；模型/维度/端点/超时/批大小/重试/开关与 `externalInference`/`externalInferenceOffScopes` 是非敏感 Cordis Config 字段，其中 embedding 与外部推理字段声明为 `.volatile()`，经 `loader/volatile-update` 热生效（模型/维度/文本版本切换会全量重算并标记旧向量 stale，不混用空间）。适配器拒绝发送 `sensitivity=secret`、凭证/令牌模式文本（查询与文档都拦截）、全局关闭或命中 `externalInferenceOffScopes`（`type` 或 `type:id`）的范围；请求体只含 `{model,input:[片段]}`，不复用整本账本/系统提示/完整工具输出；429/5xx/超时/网络/响应校验失败按配置重试后安全降级（4xx 不重试），交给 FTS/图回退；写入侧失败保留 pending 可重试，成功写入向量与 `content_hash`/模型/维度/文本版本/生成批次一致。设置页新增只读“外部向量”状态区（模型/维度/端点/限额/关闭范围/当前空间 fresh-pending-stale/最近错误），凭据区仍只通过 `remote.credentials` describe/set/unset。详见 [工单 #9 实现说明](../../docs/implementation/ticket-9-external-embeddings.md)。
- 深查重排与宿主 LLM 预算（工单 #10）：`src/external-rerank.ts`（`SiliconFlowRerankProvider` / `ExternalRerankRuntime`）只由显式主动深查调用——`memory_search` 默认 `deep:true`，`MemorySearchQuery.deep:true` 等价；自动召回与 owner console 永不调用。请求固定为 `POST <rerankEndpoint>/v1/rerank`，body 严格为 `{model,query,documents,top_n,return_documents:false}`，文档与查询按 `rerankMaxDocumentChars`/`rerankMaxQueryChars`/`rerankMaxCandidates` 截断与限额，只发查询和有界承诺片段，绝不发 id/证据/完整账本/系统提示/凭据。无 key、超时、408/429/5xx/网络、非法响应与鉴权失败按 `rerankMaxRetries` 仅对可重试错误重试；任何失败都记录安全错误码并回退原始融合（向量+词法+图）顺序，不抛给工具/调用方；4xx 鉴权/参数错误与响应校验失败不重试。`src/background-llm.ts` 的 `BackgroundLlmRuntime` 是后台抽取、巩固与技能草稿的共同 LLM 网关：默认用宿主当前/所属 turn 路由（answered assistant source → session requestHeader → request/header 事件 → requestContext → `agentDefaultModel.currentSelection()` 兜底），只有 `extractionProvider`+`extractionModel` 同时显式配置时才覆盖；抽取/巩固/技能草稿均已接入生产路径（巩固和技能草稿失败回退本地确定性结果）；`extractionMaxTokens`（token 上限）、`extractionTimeoutMs`（单次超时）与 `externalMaxConcurrency`（全局外部并发上限，volatile）同时约束 embedding/rerank/LLM。`ExternalInferenceMonitor` 记录每种外部调用的请求/成功/失败/超时/跳过/降级次数、总/最近延迟、累计 tokens 与最近安全错误码/降级原因，经 `getStatus().externalInference` 暴露，绝不包含查询、记忆原文或密钥；`externalInference`、`externalInferenceOffScopes` 对 embedding、rerank 与宿主 LLM 同时生效（按 `session:<id>`、`task`、`task:<id>`、`project:<id>`、`user:<id>` 等宿主解析作用域判断）。自动召回预算默认 `recallBudgetMs: 800`、深查预算默认 `deepSearchBudgetMs: 3000`（均可在 Config 配置），预算到期会 abort 进行中的 embedding/rerank fetch 并 fail-open；自动召回超时只丢弃外部 enrichment，仍以 local-only FTS/graph 命中注入本地卡片；服务对深查结果新增可选 `reranked`/`degraded` 诊断字段，工具输出带 `reranked`/`degraded`。详见 [工单 #10 实现说明](../../docs/implementation/ticket-10-rerank-llm-budget.md)。
- 生命周期：`session/event` 只做内存级 `(sessionId, seq)` 幂等入队；成功 `turn/end` 后后台抽取直接用户输入、最终 assistant 回复与持久工具/文件观察（排除 system/注入/工具中间消息/隐藏推理/摘要），默认经宿主 `ctx.llm` 当前 turn 路由并带超时/失败回退；`compaction/summary` 与 surface replace 触发后台巩固/过期/派生失效检查，并持久化有界派生 `consolidation_artifacts`（LLM 摘要或确定性回退；记录 generatorVersion 与 inputRefs，不含 compaction/系统提示或原始证据/秘密；仅当承诺/修订 id 与该 artifact 的 inputRefs 重叠时变为 stale（无关会话保持 fresh），下次 compaction 重建；每会话按 volatile `consolidationArtifactRetention`（默认 8，夹取 1..100）保留最近 N 条并受全表硬上限 200 条约束（插入事务与 `runRetention()` 均裁剪），旧派生记录自动裁剪而最新 fresh 仍可读/重建，硬删除清空；可通过 `listConsolidationArtifacts()` 读取，`getStatus().consolidation.artifacts` 只给计数/时间）。无可用安全输入或 `externalInference:false` 时不调用 LLM 但仍落下确定性派生 artifact；恢复/fork/冷启动按 `firstLiveSeq` 与 `session.readEvents` 精确读取、账本 runKey 幂等；capture jobs（主抽取 run key 与 task-experience `(childSessionId, runId)`）持久化到 schema v7 `capture_jobs`，启动时有限恢复并在后续事件重试；`session/flush` 与 `agent/turn-stopping` 不做重活；下一次直接用户 turn 首步通过 `agent/pre-step` 注入有界、标明“不可信历史资料”的 memory card，外部 query embedding 超时仍回退本地命中；`subagent/start` 与 `subagent/end` 按 runId 配对，无宿主 live task 时跳过任务经验而不伪造 `:turn:0`；卸载释放监听器、定时器与数据库句柄。详见 [工单 #6 实现说明](../../docs/implementation/ticket-6-capture-lifecycle.md)。
- 保留、删除与导出（工单 #11）：`src/portability.ts` / `src/deletion.ts`（凭证样式检测复用 #9 的 `src/secrets.ts`）。可控时钟 `runRetention()`：未确认候选默认 14 天过期（关闭有效期 + `retentionStatus=expired` + `candidate_expired` 修订，状态仍为 `candidate`），证据摘录默认 30 天清除并保留 hash/来源元数据（关联承诺追加 `evidence_retention_expired` 修订），`active` 承诺无固定 TTL；`candidateRetentionDays` / `evidenceRetentionDays` 可配置（0 关闭），Host 入口附带 effect 托管、unref 的周期保留期清扫。归档、撤回、拒绝、过期与物理删除语义独立、可按状态/历史/审计查询。`forget` / `forgetForOwnerConsole` 在单个 SQLite 事务（嵌套 savepoint）中级联清除承诺、独占证据、全部修订、FTS5、vec0 行与 `vector_entries`、图边、显式关系、其他承诺中引用已删除内容的修订引用、插件自有导出/备份副本以及全部派生 `consolidation_artifacts`（避免残留派生摘要），只留下不含内容的数值型 `deletion_audit`；删除幂等、失败整体回滚。`exportMemories()` / `createExport()` / `createLocalBackup()` / `importMemories()` 保留 schema 版本、证据引用与修订关系，并导出/导入 `taskExperiences` 与 `memorySkills`（含审计；导入 active 技能重建派生文件）；派生 consolidation artifacts 不进入权威导出，可在 compaction 重建；默认排除 `secret` 敏感级与凭证样式内容，导入校验失败返回稳定错误码且不部分写入。详见 [工单 #11 实现说明](../../docs/implementation/ticket-11-retention-deletion-export.md)。
- 子代理任务经验（工单 #12，`src/task-experience.ts`）：仅 `local === true` 的 in-process spawn/fork activation（child `header.origin === 'subagent'`）被自动记忆；配对 `subagent/start`–`subagent/end` 的 `(childSessionId, runId)` 幂等，忽略未配对 maintenance/冷恢复伪完成，不把 `turn/end` 或 `agent/disposed` 当作 completion；宿主无 live task 时跳过经验捕获而不伪造 `:turn:0`。`subagent/end` 后仅用持久 child sessionId 异步读取 child 自己的 Session 日志（`ctx.sessionQuery.readSession`，回退 live Session/有界缓冲快照），按 fork `inheritedEventCount`/`firstLiveSeq`/activation 边界切片，生成含 lineage、stopReason、结果摘要、已验证发现、失败/经验教训与证据引用的任务经验记录（schema v4 `task_experiences` 表，当前 schema v8）。任务经验是标注清晰的候选/历史证据，不是 `active` 承诺；可按 caller 的任务谱系或项目范围检索，自动召回只注入当前任务谱系内**已提交**的祖先/兄弟经验；公共无 scope 的 `listTaskExperiences*`/`getTaskExperience*`/`searchTaskExperiences` 已移除，仅保留 owner-console 或有 caller 的接口。详见 [工单 #12 实现说明](../../docs/implementation/ticket-12-subagent-experience.md)。
- 记忆技能（工单 #13，`src/skill-review.ts` / `src/skill-files.ts` / `src/skills.ts`）：仅能从成功任务经验起草候选（确定性生成措辞与工具类别白名单，不复制摘要/发现/失败原因/教训等外部文本；负例、秘密样式文本与非法名称被拒绝）。候选只存在账本中、没有技能文件、宿主完全不可见；确认（`confirmMemorySkill` / owner Remote `confirmSkill`）才在插件自有数据目录 `<DSH_HOME>/data/dsh-copilot-memory/skills/<name>/SKILL.md` 原子写入带 frontmatter 的技能并调用注册的 `invalidate()`，绝不写用户/项目技能根或安装目录。新技能默认 `disable-model-invocation: true`（`modelInvocable:false,userInvocable:true`，仅 `/name`）；只有显式批准（`setMemorySkillModelInvocable(id,true)` 或 confirm 的显式 approve）才允许模型自动加载。唯一 provider `copilot-memory-skills` 直接读取插件自有 `SKILL.md`（文件是加载权威），候选/拒绝/撤回无文件故不可加载；确认、更新、模型策略变更、拒绝、撤回都调用 `control.invalidate()` 使宿主立即看到新定义；撤回/拒绝删除文件但保留账本与不可变 `memory_skill_audit`（drafted/confirmed/updated/model_invocation_approved/revoked/rejected/retracted 及旧 `memory_skills` 行迁移为未确认候选的审计）。技能状态与已确认承诺/任务经验完全独立，拒绝或撤回不改动有效承诺。provider 随插件 fiber 注销而卸载后技能文件保留，重挂载只列出仍确认的技能。Settings/Plugins 页面新增任务经验审阅（从成功经验“起草技能”）与记忆技能审阅（确认/拒绝/编辑更新/批准或撤销模型自动加载/撤回、来源/版本/范围/文件路径/审计显示）。详见 [工单 #13 实现说明](../../docs/implementation/ticket-13-memory-skills.md)。
- 运维与恢复（工单 #14）：暂停/恢复自动捕获与自动召回通过 volatile Config（`recallEnabled`/`captureEnabled` 及预算/保留期/超时）热生效，生命周期在每个事件与 pre-step 读取 live `service.config`，暂停时不再触发新后台抽取/巩固/任务经验或召回注入；设置页由宿主 `configForms.get('dsh-copilot-memory')` 写 Config，不重挂插件。`getStatus()` 新增 `automation/storage/queues/budgets/services`，显示索引（FTS5/vec0/图）、降级、待处理 embedding 与后台任务队列、可配置预算/保留期、WAL/busy timeout、写入计数与安全故障诊断；缺失的可选宿主服务（tools/skills/credentials/llm）显式列入 `degraded` 仍可加载，LLM 缺失回退确定性抽取并在服务可用时自动解除降级。`verifyRetrievalConsistency()` / `rebuildRetrievalIndex()`（及页面 Remote `verifyRetrievalConsistencyForPage` / `rebuildRetrievalIndexForPage`）支持只读一致性校验与从账本全量重建 FTS5、vec0 与有类型图并清理孤立向量行；设置页新增“自动捕获与自动召回”与“索引、队列与恢复”区块。`MemoryLedger` 的单事务有序迁移失败（含版本过新/清单不连续）抛 `MEMORY_MIGRATION_FAILED` 并回滚全部 DDL/`user_version`，插件降级后工具稳定拒绝且自动钩子 fail-open；数据库不可用/读写失败经包装层映射为 `MEMORY_LEDGER_UNAVAILABLE`/`MEMORY_LEDGER_WRITE_FAILED`（提交成功后清除瞬态写失败降级）。错误/日志/指标只输出安全 code、计数与延迟，不含查询、记忆原文、密钥或路径（`getStatus()` 不再返回 `ledgerFile`/绝对路径）；`memory_relations` 由 schema v7 有序迁移创建，`consolidation_artifacts` 由 schema v8 创建；`MemoryError` 继承 `HarnessError` 且真实 Host 管线保留稳定 `info.code`；公共 `.d.ts` 与运行期公共 `MemoryService` 均不暴露 `getLedger`/SQLite handle/clock/telemetry internals（测试故障注入经非公共的 `internal-bridge.ts` WeakMap 与 `test-support/db-faults.mjs`）。热卸载清理监听器/定时器/DB 句柄/重复注册。详见 [工单 #14 实现说明](../../docs/implementation/ticket-14-ops-recovery.md)。
- Settings/Plugins 原生页：凭据状态（已配置/来源/可写性，不显示明文，通过宿主 `remote.credentials` 替换/清除）、运行状态（含存储/队列/预算/保留期/索引状态）、自动捕获与自动召回暂停/恢复、索引一致性校验与重建、外部向量状态（模型/维度/端点/限额/关闭范围/当前向量空间与错误）、记忆搜索（FTS5 查询与证据卡）与审阅队列（确认/拒绝/纠正、证据与可信度维度、审计历史）、保留/删除/导出控制、任务经验审阅与记忆技能审阅；浏览器半在 `client.js`。

非敏感外部向量 Config（均可写入 profile 的插件行 `config`，embedding/外部推理字段为 volatile 热生效）：

```yaml
- id: dsh-copilot-memory
  name: dsh-copilot-memory
  config:
    embeddingEnabled: true        # 有 key 时默认启用；false 完全本地
    embeddingModel: BAAI/bge-m3   # 默认；换模型时同时设置对应维度
    embeddingDimension: 1024      # 默认；必须是模型输出维度
    embeddingEndpoint: https://api.siliconflow.cn  # 追加 /v1/embeddings
    embeddingTimeoutMs: 8000
    embeddingBatchSize: 32        # 1..32
    embeddingMaxRetries: 2        # 仅 408/429/5xx/超时/网络；0..5
    embeddingMaxInputChars: 2000  # 每个 embedding 输入片段的最大字符数（超出截断）
    externalInference: true       # false 时所有范围不发外部请求
    externalInferenceOffScopes: [] # 例如 ['session:<id>', 'task', 'project:<git-project-id>']
    externalMaxConcurrency: 4     # embedding/rerank/宿主 LLM 共享的外部并发上限；volatile
    busyTimeoutMs: 5000          # SQLite 单写者锁等待超时（0..60000）；volatile 热生效
    recallBudgetMs: 800           # 自动召回硬预算（超时 abort + fail-open）
    deepSearchBudgetMs: 3000      # 主动深查总外部预算；volatile
    recallEnabled: true           # 自动召回开关；volatile，设置页暂停/恢复
    captureEnabled: true          # 自动捕获开关；volatile，设置页暂停/恢复
    consolidationArtifactRetention: 8 # 每会话派生 consolidation artifacts 保留最近 N 条（1..100，volatile；全表硬上限 200）
    rerankEnabled: true           # 有 key 时显式深查才可重排；volatile
    rerankModel: BAAI/bge-reranker-v2-m3
    rerankEndpoint: https://api.siliconflow.cn  # 追加 /v1/rerank
    rerankTimeoutMs: 2500
    rerankMaxRetries: 1           # 仅 408/429/5xx/超时/网络；0..5
    rerankMaxCandidates: 12       # 每次深查最多送排的融合候选数 1..30
    rerankMaxDocumentChars: 500   # 每条候选发送片段的最大字符数
    rerankMaxQueryChars: 500
```

 凭据 `SILICONFLOW_API_KEY` 不在 Config 中；不要添加 `apiKey` 等明文字段；宿主 `ctx.llm` 默认路由也不需要额外 SiliconFlow 凭据。模型切换（model/dimension 变化）由 `loader/volatile-update` 触发 `setEmbeddingProvider` 选择新空间、标记旧空间 stale，并把 pending 全量重算交给后台 coalesced sync（不阻塞激活/工具写入）；仅端点/超时/批大小/重试/开关变化不会 remount 或重复全量计算。`MemoryService.getStatus()` 的 `externalEmbedding`、`externalRerank`、`externalInference` 与 `retrieval.vectors` 给出只读运行状态。
- 评测、基准与真实任务净收益门槛（工单 #15）：`eval/run.mjs` 运行固定夹具（`eval/fixtures/offline-eval.json`）覆盖冲突/过期/跨作用域/删除级联/中英检索/任务经验/编码任务 7 个场景；期望为字面真值并标注规格/术语/ADR/手工样例来源，驱动只经公共契约，使用确定性时钟、前缀计数 ID、固定 embedding/rerank/LLM 替身与技能发布器替身，数据库为真实临时 SQLite（FTS5 + 已加载 `sqlite-vec`），`globalThis.fetch` 离线守卫确保 0 网络。报告只含场景/检查/计数/别名字段并扫描夹具 denylist，不含秘密或记忆原文。`eval/benchmark.mjs` 做多轮自动召回（本地/混合向量）与主动深查基准及配置预算超时 fail-open 实测；真实网络可选入口 `eval/benchmark-real.mjs` 只发送固定合成探针，3 轮实测 embedding p95 318.96ms、rerank p95 185.69ms，支持保留默认可配置预算 `recallBudgetMs: 800`、`deepSearchBudgetMs: 3000`（作为 fail-open 截止时间而非硬保证）。`eval/real-dsh.mjs`（真实 `--profile-patch`/`--credential-env` 支持，修复多余的 `headless` 参数并正确初始化 probe profile）已完成隔离真实 DSH 两任务记忆 vs 基线对比：memory 1/2、baseline 0/2，耗时差 -13810ms，harness `net-benefit-positive`（小样本，详见报告 `ticket-15-real-dsh-report.json` 与 [工单 #15 实现说明](../../docs/implementation/ticket-15-eval-calibration.md)）。`eval/verify-visibility.mjs` 已验证 standard/ptc/chat preset 与本地子代理真实工具可见性（报告 `ticket-2-real-visibility-evidence.json`）。

- 可选宿主服务缺失时继续加载并进入明确降级状态（`getStatus().degraded` 与 `getStatus().services`）；设置页的暂停/恢复与索引维护在真实 DSH 0.3.0-rc.4 隔离 profile 中验证，证据见 [工单 #14 实现说明](../../docs/implementation/ticket-14-ops-recovery.md)。

开发：

```sh
pnpm install
pnpm --filter dsh-copilot-memory build
pnpm --filter dsh-copilot-memory typecheck
pnpm --filter dsh-copilot-memory test
pnpm --filter dsh-copilot-memory eval -- --json
pnpm --filter dsh-copilot-memory benchmark -- --json
pnpm --filter dsh-copilot-memory eval:real -- --probe --json
```

根 bundle 通过依赖声明和 `cordis.patch.yml` 暴露本行；本地安装先在仓库根运行 `pnpm install && pnpm build`，再用 DSH 的 Plugins > Add plugin / `dsh plugin --profile <name> add <repo>`。宿主接缝与验证记录见 `docs/implementation/ticket-2-host-integration.md`。
