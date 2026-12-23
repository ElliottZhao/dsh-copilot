# 完整记忆能力设计（第 2 轮修订）：从可用体验到前沿合同

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：设计，第 2 轮修订（2026-12-22）
- 关联：[规范基线](memory-design-normative-baseline.md)、[过程评价设计（修订）](agent-process-evaluation-design.md)、[V2 设计](memory-self-recursive-improvement.md)、[ADR-0013](../adr/0013-process-evaluation-zero-question.md)
- 调研：[前沿记忆插件真实实现](../research/frontier-memory-plugins-implementation.md)、[决策模型 SystemOne](../research/decision-models-systemone.md)、[一手自递归记忆](../research/self-recursive-memory-sources.md)
- 第 1 轮审计：[完整性](../research/design-polish-round1-capability-gaps.md)、[数学](../research/design-polish-round1-eval-math.md)、[可行性](../research/design-polish-round1-feasibility.md)
- 术语：[GLOSSARY.md](../../GLOSSARY.md)

> 本稿已并入第 1 轮红队：规范收敛、MemoryRecord/View 分离、版本 id、ClarificationGate、五视图 UX、权威/权限矩阵、按类型冲突裁决、能力合同、修复 durability/派生计数/隐私/团队等。**冲突时以 ADR-0013 与规范基线为准；本文件是能力范围与合同的主稿。**

## 0. 这次修订改变了什么（先看）

- 上一稿把 `MemoryUnit` 同时当权威和派生，把 state/prediction/reflection/page 混成一类；本稿拆成 `MemoryRecord`（权威）、`MemoryUnitView`（展示）、`DerivedView`、`TaskState`、`ReflectionEpisode`。
- 上一稿有“待审阅/待确认”残留、user-scope 同意门和零提问冲突；本稿只认 **零提问**：没有候选审批队列；唯一极端问题有 `ClarificationGate` 契约。
- 上一稿只列能力名词；本稿改成 **Capability Contract**：每项必须有入口、权威/派生记录、权限、失败降级、验收、证据等级；未做到不得称“持平前沿”。
- 上一稿的“所有 P0 有入口+测试”与“多项尚未设计”冲突；本稿把未设计的单列，禁止验收中说完成。
- 上一稿的召回只记自动注入、无 version、wasted 语义冲突；本稿规范为所有召回面、`versionId`、`useEvidence`/`effectEvidence`/`contentTruth`、costFlag。

## 1. 用户体验与零提问（唯一的用户契约）

用户不写记忆、不审批候选、不回答“这条要不要记住”。正常任务完成后系统自动评估/反思/晋升/降级；用户看到的是 **学习日志/记忆详情/召回回执/控制面/质量运维** 五视图（§6）。

- 没有“待确认/拒绝”的候选队列；无上下文的进度语句（“XXX工作启动”）只进 TaskState，不进长期记忆/学习日志/质量单条列表（仅聚合丢弃数）。
- 冲突自行裁决（按类型，§7）。只有极端条件才可能显示 **一个断言卡 + 单句“这是真的吗？”**（`ClarificationGate`，§8）。
- 用户仍可自然语言纠正、撤回、忘掉、暂停、导出；这是控制，不是审批门槛。
- 任何“不想被打扰”的用户可用 `neverAsk`；**默认开启 `neverAsk=true`，默认完全零提问**，系统自动安全回退。
- **没有任何记忆晋升 / SKILL 发布 / 召回启用的人类审批门**；用户只保留规范表达、自然纠正、撤回、忘掉、暂停、导出等控制权（都不是晋升前提）。

## 2. 对象模型（权威/派生/状态分离，带版本）

### 2.1 MemoryRecord（权威、可修订、可回溯）

```text
MemoryRecord {
  logicalId, versionId,            // logicalId 跨版本稳定；versionId 不可变
  recordKind: commitment | rule | prediction,   // 按类型落 commitments / world_rules / world_predictions
  memoryType: fact | decision | preference | constraint | procedure | rule | hypothesis | prediction,
  claim, scope, authorityClass, epistemicStatus,
  pinned:boolean, normativePriority,
  episodeRef, goalSpecRef,
  context { taskGoal, situation, trigger, beforeState, action, outcome },
  applicability { conditions[], exceptions[], counterexamples[], validFrom, validTo },
  evidenceRefs[{evidenceId, locator, relation, independenceKey}], verificationRefs[], outcomeRefs[],
  evidenceTier: candidate | provisional | established,
  governance: active | disputed | superseded | retired | rejected,
  validity: current | expired | invalidated | stale,
  confidenceInterval {low, high, n, method},   // 非模型自报
  provenance { actor, generatorVersion, policyVersion, createdAt, supersedes[], mergedFrom[] },
  sensitivity, language, retentionPolicy
}
```

- `recallEligible = governance=active && validity=current && evidenceTier∈{provisional,established}`。禁止把成熟度与治理压成一个 `active(established)`。
- `recordKind` 映射：commitment = fact/decision/preference/constraint；rule = procedure/rule/hypothesis；prediction = prediction（落 world_predictions）。未知/混合类型→候选，不硬塞。
- **`pinned:true`（normativePriority）** 只能由用户明确规范表达或 host policy 置位；任何时候都不被任务成功率、记忆价值或自动降级/归档处理；只有用户/host 明确撤回。`epistemicStatus` 与 `authorityClass` 分开（§2.3）。
- 每条 **必须有 context**（何时、遇什么、做了什么、结果、依据、适用/例外）；无 context 的裸句不进入长期记忆。

### 2.2 不是 MemoryRecord 的东西

- `MemoryUnitView`：UI/卡片/解释的只读视图（logicalId, versionId, kind, title, claim, contextSummary, scope, applicability, evidenceTier, governance, validity, whyRememberedRef, lastOutcome, versionHistoryRefs）。不可被写、无自身生命周期。
- `TaskState`：当前目标/子目标/阻塞/下一步（随任务过期）；不可作为长期记忆，不进学习日志。
- `ReflectionEpisode`：反思审计，不是证据、不入 active 集合、不作为召回事实（仅作为派生说明）。
- `DerivedView`：observations、pages、profile、state projection —— `derived:true, sourceEvidenceIds[]`，可重建；不可 active、不可作为晋升的独立证据；其 supportCount 只能由原始 evidence id 去重计算且**仅展示**，不得进入信用/晋升。
- `Evidence` 与 `verification` 才是原始证据；`task_experiences` 是历史/候选证据（不是已验证结论）。

### 2.3 权威与权限（简表）

| 行为 | 用户 | 前台 Agent | 后台反思/评价 | 确定性 policy engine | Decision model / 维护 job |
|---|---|---|---|---|---|
| 提出候选/假设 | 可 | 可（带 evidence） | 仅候选 | 不提案 | 不提案 |
| 写 evidence/verification | 提供来源 | 仅经工具/宿主事件 | 不可伪造 | 记录 | 不可 |
| evidenceTier/governance 迁移 | 不点按钮 | 仅提议 | 仅提议 | **唯一执行者** | 不可 |
| 写 memory_credit | 不 | 仅报告 use | 仅提交候选归因 | **唯一写入者** | 不可 |
| 规范承诺（当前用户明确表达/纠正） | **权威** | 可转述/记录 | 不可覆盖 | 按规则应用 | 不可 |
| memory_correct / retract | 可 | 可提交（带证据） | 可提案 | 裁决写入 | 不可 |
| memory_forget（硬删除） | **仅用户/宿主** | **仅 memory_forget_request** | 不可 | 只在用户/宿主请求下执行 | 不可 |
| 页面/块编辑 | 可（生成 revision） | 可提交修订 | 可刷新派生 | 合并/发布 | 刷新不覆盖用户编辑 |
| 提问 | 可答 | 不可绕过宿主 UI | 不可 | 不 | 不可 |
| 配置/暂停 | owner/admin | 不可 | 不可 | 读取并执行 | 读取 |

`epistemicStatus`（多可信）与 `authorityClass`（是否有权指导行为：host_policy/user_directive/user_preference/project_rule/procedural_advice/untrusted_observation/prediction）分开。预测/网页/工具观察/模型推断无指令权；当前用户明确指令优先于历史承诺；用户明确规范偏好是**权威**，不是可被证据投票否决的弱证据（事实仍以可复核证据为准，用户口述只算 evidence）。**模型工具不能执行 hard forget。**

## 3. 捕获、durability 与生命周期

### 3.1 捕获与过滤（修正 M1）

- 输入来源：会话、Memory Envelope 产物、tool calls/results（含失败/中间）、subagent/end、verification、任务结果。所有候选都来自 Episode（goal/task/turn/steps）而不是一句话。
- `admit`：`explicitKeep ∨ (sourceTrust × expectedDecisionImpact × verifiability > τ)`。**不要求已观察到复用**；首次出现但来源可靠/可验证的项目事实可 provisional（带 TTL）；重复只提高置信/降低冷启动门槛，不是唯一入口。证据始终保留；被机制丢弃的噪声只进聚合统计，不进学习日志。
- `state`/任务进度（如“XXX 工作启动”）从不成为长期记忆或候选；无 context 的片段不进入 MemoryRecord。
- 证据：哈希/来源 locator/时间/scope/sourceTrust/sensitivity；评价器读取原始事件，不用候选抽取器过滤。

### 3.2 生命周期

```text
episode/events → derived TaskState + evidence
   → candidates (context-rich; durability filter) →  evaluation/verification/reflection
   → evidenceTier: candidate → provisional → established
   → governance: active | disputed | superseded | retired | rejected
   → recall (versioned receipt) → use → outcome → attribution → credit → next recall
```

- 无人工审批；policy engine 唯一迁移执行者；用户确认/纠正是可选强证据（规范偏好为权威）。
- 自动晋升证据阶梯（详见 V2 §5 / ADR-0012）：单次可执行验证最多 provisional；多独立路径/复用成功→established；独立跨源证据/使用成功可自动 provisional→established；模型反思单独仅 candidate。
- **规范值 pinned**：用户明确偏好/硬约束不被任务成功率/记忆价值降权或归档；效用/成功不能抵消。
- 自动降级/退役、合并、归档、探索预算、自主性预算（见 V2/评价设计）；负证据达阈值可降 active（可逆，审计）。

### 3.3 版本、证据与合规

- `logicalId` 稳定、`versionId` 不可变；recall/use/credit/attribution 全引用 versionId；旧信用归旧版。
- 只认原始 evidence/verification 计数；观测/页面/反思的计数仅展示。
- 新表都带 scope、sensitivity、retention；forget 级联 attributions/credit/calibration/pages/observations；export v2 导出脱敏元数据，派生视图可重建不导出。

## 4. Capability Contract（能力合同；未过合同不得声称持平）

图例：P0=无此即明显弱于前沿，必须实现后才可宣称“对齐”；P1=应补齐；证据等级 `verified` = 本轮官方源/代码核实，`README-only` = 只读官方 README，`unverified` = 未核实（不能作达标证据）。

| ID | P | 能力 | 可调用面/API | 权威 vs 派生 | 权限/失败/降级 | 验收（摘要） | 证据等级 |
|---|---|---|---|---|---|---|---|
| CAP-01 | P0 | 自动捕获 + 上下文记忆准入 | 生命周期钩子；`memory_remember` 仅候选 | `MemoryRecord`（新表） | 不自动任何用户确认；durability/secret/scope；失败 fail-open，候选不阻塞 | 进度语句不入库；有 context 的可靠事实可 provisional；无候选审批 | verified 现状缺口 |
| CAP-02 | P0 | 显式 reflect/深综合 | `memory_reflect(query, scope?, budget: low/mid/high, types?)`；`ctx.copilotMemory.reflect()` | 只读综合（派生），写 `reflection_episodes` 审计 | 读取需 scope；无 LLM 可用时降级 pages→recall→无；带 citations；不许写 active | 有引用/不确定性/预算/失败降级；不把摘要当证据 | README-only (Hindsight) |
| CAP-03 | P0 | 后台巩固 + observations | 后台 job / page refresh / 维护 | observations 派生 (evidence ids) | 事件驱动（turn/end、verify、冲突、空闲）；预算/幂等/退避；无宿主 idle 事件，用定时近似 | proof count 只能由原始 evidence 去重；不晋升/信用；可重建 | README-only (Hindsight) |
| CAP-04 | P0 | mental models / pages | `memory_page(name/query?)`、pages API/UI | `pages` 派生；`page_refresh` job | owner/scope；读取纯 DB 无 LLM；staleness/失效；Markdown 导出；编辑生成 revision 不覆盖 | 问题常驻答案；有 sources/asOf；不是事实权威 | README-only (Hindsight) |
| CAP-05 | P0 | 时间性 + 实体/别名 | 检索参数 asOf/timeRange/entities；实体 API | `entities/aliases/memory_entities` + temporal fields | 抽取仅候选、scope 内合并；冲突不覆盖；未核实→unknown | 时间问答/当前或历史；别名合并可逆；不跨 scope | README-only |
| CAP-06 | P0 | 自动冲突/失效 | 写路径/is-new；`world_experiments` | ConflictCase + revision | 按类型裁决，不线性排序；并存规则；无用户提问；可重放 | 旧事实关闭 validTo 保留历史；冲突不驱动高影响动作 | README-only (Graphiti) |
| CAP-07 | P0 | 模型可纠正/遗忘 | `memory_correct`/`memory_retract` 提案；`memory_forget_request`；hard forget 仅用户/宿主 | correction 审计 + revision | 模型不得 hard forget；带 evidence 经 policy engine；不可直接 overwrite | 模型 forget 被拒只留请求；纠正留审计；不覆盖直接 | verified 现状缺口 |
| CAP-08 | P0 | 召回 六面 + 回执 + 使用 | `memory_search/get/reflect/page/skill`；auto card | `recall_events` 所有 surface + `memory_use` | 只记实际渲染；usage missing→unknown；写入异步 fail-open | 六面都有 receipt；versionId；use 覆盖本 turn 任一 surface 实际渲染过的 id@version；无记忆不造信用 | 设计新建 |
| CAP-09 | P0 | 程序记忆/技能演化 | trustTier 状态机、`SKILL.md`、skill provider | program rule（账本）+ skill（文件） | 无用户确认自动发布（modelInvocable 仅 established）；工具/网页文本不得进指令；失效级联吊销；合并/上限 | 一次验证→provisional；多次独立/复用→established；— | README-only (MemOS) |
| CAP-10 | P0 | 过程评价/召回归因/信用 | 后台 evaluation job；API 查询 | 评价记录派生；memory_credit 权威 | 只能 policy engine 写 credit；unknown 不填 0；无因果不 causal | 评价设计 §8 验收全过；无自证；版本/分母 | 本轮设计 |
| CAP-11 | P0 | Decision model 层 | `MemoryDecisionModel.judge`；SystemOne `/v1/systemone` Kev-4b/SemIf | 判定日志 → calibration | 仅封闭题；未校准不做实际 gate；失败回退；Alpha 可禁用；输入脱敏 | 校准/abstain/模型版本/缓存/预算；不替代验证 | 官方文档（Alpha）核实 |
| CAP-12 | P0 | 增长评测 + 自主性预算 | R0 harness；自动降档 | eval 快照/calibration/memory_meta | memory_off/frozen/self/matched_irrelevant/ablate_m + full_context/raw_evidence；冻结写入；≥3 窗口 | 增长门/伤害/校准/retention 不退化；失败自动降档 | 本轮设计 |
| CAP-13 | P0 | 五视图 UX + 控制面 | 学习日志/详情/回执/控制/质量 | MemoryUnitView; actor log | 不显示无上下文噪声；无审批按钮；自然纠正、撤回、忘掉、暂停 | 两次点击内回答“为什么记得”；neverAsk/暂停/导出可用 | 本轮设计 |
| CAP-14 | P0 | 隐私/删除/保留/导出 | per scope policy; export v2 | 全部新表 sensitivity/retention | secret/PII 扫描、block/redact/audit；forget 级联；导出不泄露 | 删除零残留；导出→导入；旧导入版本拒/升级 | 部分现有 + 本轮设计 |
| CAP-15 | P1 | 团队共享 | ACL/共享 scope；owner grant | MemoryRecord scope + 共享 grant | 不破坏 caller scope；只读授权；来源归属；跨租户隔离 | 未授权不可见；共享可撤销 | 未核实(MemOS/Hindsight) |
| CAP-16 | P1 | 多模态/多语言 | 媒体 envelope 引用；媒体检索 | MediaEvidence（其他上下文）→ 证据 | 不复制大二进制；原语言/专名不翻译；权限继承 | 媒体证据可引用/删除；中英回归 | README-only (MemOS/LightMem) |
| CAP-17 | P1 | 可携带/运维 | Markdown pages；metrics；webhooks；CLI；Viewer | 派生/审计 | Markdown 导出单向为主；编辑产生 revision；指标不含内容 | 运维可见队列/校准/失败；可修复 | README-only |

### 4.1 关键合同细节（每个 P0 的最小明确设计）

**CAP-02 memory_reflect**：`input {query, scope, types?, budget: low|mid|high}` → `{synthesis, citations[{memoryId,versionId,evidenceId}], uncertainties[], suggestedReads[], budgetUsed}`。输出是 **派生视图**，写 `reflection_episodes`（queryHash, budget, citations, model/usage, status）；不得写 active、不得放未引用的论断、不得作为事实证据；总是带“不可信历史资料/可能过期”标注。失败降级链：pages → recall → 空；自动注入可配置低预算 reflect 但不默认每轮。`automatic` 与 `explicit` 两种入口区分。

**CAP-03 observations**：字段 `statement, evidenceIds[], quoteRefs[], supportCountDistinct (由原始 evidence 去重), contradictionCount, independentSourceCount, firstSeenAt, lastSeenAt, stale, scope, derived:true`；只能增信/削弱/扩展，不可覆盖原文；由多 evidence 聚合或 LLM 结构化提出，属于候选派生；重建不改变独立证据数；**不得进入晋升或 memory_credit 的证据计数**（仅展示与检索排序特征）。

**CAP-04 pages**：`page {id, name, question, scope, folder, content, citations[{memoryId,versionId}], version, asOf, stale, refreshedAt, generatedBy, editHistory[]}`。由 `page_refresh` 后台触发（证据变更/预测结算/用户编辑）；读取纯 DB 无 LLM；每 scope 页数/长度可配（初始最多约 5 个常驻摘要页，非硬承诺）；每条关键句有 citations 到原始记录；过期/来源被删→stale；用户编辑→新 revision（保留旧版，用户编辑优先于自动刷新）；导出 Markdown 单向；任何 page **不**可当 active 事实。

**CAP-05 entities/time**：实体抽取（canonical name, type, aliases, scope, evidenceRefs）；合并/拆分别名可逆、scope 隔离；不改写用户原语言；检索支持 `asOf`、`timeRange`、current/past/upcoming 意图；temporal 字段 validFrom/To 与 assertedAt/systemTime 区分；隐式冲突交 CAP-06。

**CAP-06 冲突**：每次判 `support | extends | contradicts | independent`（可 decision model + 规则）；按 evaluation §6 的类型表裁决。冲突写 `ConflictCase`；可验证的按证据/时间；不裁决的 provisional 共存并标冲突、不得驱动高影响动作、安排 world_experiments；旧事实 `validTo` 关闭但不删；所有 superseded/merged 可回溯。

**CAP-07 纠正/遗忘**：`memory_correct(id, content|kind|validity, evidenceRefs, reason)`、`memory_retract(id, evidenceRefs, reason)` 是提案（actor=agent，状态机裁决）；`memory_forget_request(id, reason)` 只提交；hard `memory_forget` 只在 owner/host 调用时执行并级联。每次写 revision/audit；不允许直接覆盖原文；用户自然纠正是 authority 高权。

**CAP-08 召回回执**：`memory_search`/`memory_get`/reflect 的返回必须新增 `recallEventId` 与每条的 `versionId`（可选字段的 schema 版本升级；旧客户端可忽略），所有 surface 都要写 receipt；覆盖 `auto_card / memory_search / memory_get / memory_reflect / page / observation / skill` 所有 surface；记录实际进入渲染的 id@version/rank/region/tokens（被预算截掉的不算）、queryHash、policyVersion、recallEventId；message source 带 recallEventId；`memory_use` 对同 turn 任一 surface 实际渲染过的 id@version（auto_card、memory_search、memory_get、memory_reflect、page、observation、skill，含首次得到）的后续 memory_get 记 read_expanded；cited/applied 需锚点，模型自报低权。**召回卡同时标注**：不可信历史资料 vs 当前 scope 生效的规范承诺（有 authorityClass 标明）；不混成“全是不可信数据”。

**CAP-09 技能**：`trustTier: draft | provisional | established`；draft 无文件/不可见；provisional 可作候选/影子；established 且通过独立验证/复用才 `modelInvocable:true`。自动发布只在 evidence gate 通过后写 `SKILL.md`（宿主 provider）、`control.invalidate`；失效（verification invalid/stale/负信用）→ suspend/revoke；同类合并；容量/长度上限；模板/受限语法；工具/网页自由文本不得变成指令；审计 `auto_published/auto_revoked/merged`。

**CAP-11 decision model**：详见 [决策模型笔记](../research/decision-models-systemone.md) + 评价设计 §2.5。只做封闭题；noul/choice/score + abstain；record/calibrate；未校准不 gate；Alpha fallback；字段：`state` 有界/脱敏，`questions` 键回填；成本 `inference_costs`；`inputHash` 缓存。

**CAP-12 growth evaluator**：见评价设计 §8 与 V2；不得只报“召回命中率”；成功/成本/人工触点/伤害/校准/retention 都报；Go 条件不能用 OR 放宽。

**CAP-14 privacy/deletion**：所有新表 scope + retention；secret/PII 入 ingestion 拦截/脱敏（可配置，block/redact + audit）；hard delete 只 owner/host；`memory_forget` 级联清 recall_attributions/memory_credit/calibration 样本/含该记忆的 pages/observations（标 stale）；delete task/session 清对应派生；export v2；import 保留 provenance/version 与拒绝畸形；审计只留数字。

### 4.2 可调用面名称与 P1 设计

- 补 API 名：CAP-03 `memory_list_observations(scope?)` / `memory_get_observation(id)`；CAP-05 `memory_search({asOf,timeRange,entities})` / `memory_list_entities`；CAP-06 `listConflictCases(scope?)`；CAP-12 `runLearningLoopEval()` 仅离线；CAP-13 `getLearningFeed()`, `getMemoryDetail()`, `getRecallReceipt(id)`, `applyMemoryControl({pause, scope, ttl, neverAsk})`。实现时以这些契约签名为准，不另创同义工具。
- **验收编号**：每个 CAP 的验收 = `AC-<CAP>-N1` 正常、`N2` 越权/scope 拒绝、`N3` 失败/超时/降级、`N4` stale/过期/删除、`N5` 版本/迁移/导出；另对 CAP-13/14 增 `N6` UX/隐私专项。验收记录必须链接 test run/evidence，未过不得标 verified。

**P1 团队共享（设计）**：`MemorySpace {id,type:personal|project|team,ownerId,name}`；`SpaceMember {spaceId,principalType:user|agent|role,principalId,role:owner|writer|reader,createdAt,revokedAt}`。仅 owner 可分享/授权；所有查询按调用者成员关系求交（不跨未授权空间搜索）；写入带 actor/space；撤销即时生效（每次查询重查）；跨空间复制产生新 logical record + originRef/来源，不静默改变 scope；任何跨空间复制仍需 owner/host 授权；成员变更加审计；离开/删除按 retention 处理。

**P1 多模态（设计）**：`MediaRef {mediaId,kind:image|audio|video|file,locator,contentHash,mime,language,timeRange,transcriptRef?}` 属于 evidence；**大二进制不进 memory SQLite**。媒体证据经 Memory Envelope 引用（原媒体属媒体上下文）；`memory_search` 返回引用并链接原媒体 locator；权限继承来源（无权者不可见）；删除 memory 只清引用/索引，不删原媒体；OCR/ASR 是派生文本，保留原语言与专名；跨 scope 不自动共享。多模态索引/查询在独立能力中实现，memory 只共享证据引用与检索接口。

## 5. 五视图 UX（可执行信息架构，取代“审阅队列”）

| 视图 | 必须展示 | 必须能做的动作 | 明确禁止 |
|---|---|---|---|
| 学习动态 Learning feed | 仅持久、带 context 的 MemoryRecord 状态变化：claim、scope、条件、证据档、最近结果、为什么存在 | 看详情、自然纠正、忘掉、暂停此 scope/type | 不显示无上下文噪声；不显示待确认/拒绝按钮 |
| 记忆详情 / 为什么记得 | 原话/文件/工具 locator、decision trace（证据→候选→policy→revision）、冲突、use/credit 与方法、version diff、适用/例外、什么会推翻它 | 纠正、撤回、看证据、回滚可逆版本 | 不把模型摘要当证据；不把好坏压成一个不透明分 |
| 召回回执 | 注入 id@version、位置/区域、tokens、为何选中、哪些被读/引用/采用、结果与归因方法 | 跳到详情；纠正；暂停该类注入 | 不把曝光/被读当 supported；不隐藏 unknown |
| 控制面 | 暂停学习/召回/预测注入的 scope 与期限；neverAsk；导出；删除；撤销 | 一键暂停/恢复、忘掉、撤回、回滚 | 不要求确认候选；不把“暂停学习”与“忘掉”混同 |
| 质量/运维（独立） | 丢弃聚合数、失败 job、队列延迟、校准、自动晋升精确率、回滚率 | 管理员修复/重试/看错误 | 不是用户审批队列；不列单条“待拍板”噪声 |

- Card 最低字段：`title/claim, contextSummary, scope, applicability, evidenceTier, governanceStatus, validity, lastOutcome{label,method,confidence}, tokenCost, versionId, actions`。
- `whyRemembered` 是 `MemoryExplanation` 视图（由决策历史生成），必须可追溯引用，不是自由文本。
- Learning feed 只记对持久记录的变化（admitted/tier_changed/superseded/merged/demoted/retired/user_corrected/forgotten）；`rejected-by-mechanism` 只进质量面板聚合。
- 验收：任一召回回执两次点击内回答“为什么记得、依据、适用范围、结果、版本”；用户两交互内纠正/忘掉/暂停；无任何批准/拒绝队列；视图映射实际记录（不是独立字符串）。

## 6. 冲突、权威与安全（与评价设计 §6–7 一致）

- 按类型裁决：规范/事实/程序/时间/价值（详见评价设计 §6）；不做线性全局排序；每次写 ConflictCase。
- `epistemicStatus` 与 `authorityClass` 正交；用户明确规范偏好是权威；模型/工具不能以统计证据覆盖；用户明确陈述 vs 可复核事实冲突→保留为用户陈述并验证/标冲突。
- 并存：不得同时当确定前提；召回显示冲突与各自适用范围；高影响动作被冲突前提驱动→阻断自动动作/转可逆。
- 工具/网页观察无指令权；技能是受信指令通道且 trustTier 限制；`memory_forget` 模型只能 request。

## 7. 前沿对照：怎样才算“不弱于前沿”

- 本轮调研已核实（README/官方文档/本地源）：Hindsight persist/recall/reflect + observations + mental models/pages + decision models；MemOS L1 trace→L2 policy→L3 world model→skills + local DSH plugin；Graphiti bi-temporal invalidation + provenance；Mem0 实体链接/多信号检索；Letta memory blocks/MemFS/sleep-time（B 级）等。
- **“对齐/超越”只适用于我们自己的 Capability Contract 已过验收**：CAP-01..14（P0）全部有可调用入口、记录、权限、失败/降级、UI、验收用例/运行证据。仅出现在 README 的竞品细节标 `README-only`，未核实 (`unverified`) 不能作为持平证据；本轮不做独立复现。
- 不能把以下写成已持平/已实现：尚未实现的 CRT/表、尚无的 API、尚未验证的阈值、尚未跑的 harness。
- Hindsight decision model “兼容”只写“预留同类适配器/延迟实现”，除非其公开 API 契约已核实；本轮仅核实其 README/blog 的用法与 SystemOne 接口。
- 已具备、必须保留（仅这些点不弱于前沿，不等于整体持平）：caller 强制 scope、不可变修订审计、状态机冲突裁决、级联删除/secure_delete、出域控制/预算/fail-open、任务经验仅本地子代理、技能默认受控。

## 8. 验收（诚实、可检查）

- 每个 CAP 有至少：正常路径、越权/scope 否定、失败/超时/缺失、过期/失效/删除、版本/迁移/导出测试；无验收记录不得计入完成。
- 验收通过后才允许把该项标 `verified`；本期完成时给 `capability → test-run → evidence` 映射，不以“文档写了”作完成。
- 尚未在 R0 标定的是**数值**，不是未设计：page 刷新阈值/预算、decision model 校准样本规模、memory value 权重、retention/forgetting 阈值、检索权重——需 R0 用实测数据冻结；在冻结前按 structural default（unknown/null/not gate）。团队 ACL 与多模态引用设计见 §4.2（不是留到 R0 的 schema 问题）。
- `MemoryExplanation`（为什么记得）由 `evidence→candidate→policy→revision→outcome` 决策历史生成，带 refs/时间/versions；不接受自由文本解释。可逆版本回滚由 owner/admin 通过控制面（记录 `rollback` revision）。
- DoD（愿景）：capability contracts pass；零提问/无审批队列；无自证（派生不作证据）；多臂 growth gate ≥3 窗口；人工触点/纠正/伤害/校准/retention 全部有定义且不退化；安全/删除/权限通过。

## 9. 结论与边界

- 此稿是完整设计，不是对“完成”的宣告；实现前的关键事实（schema v9 无新表、无 HostVerificationService、无重放、无 token 账本、仅 3 工具）已明确写入评价设计 §9。
- 第 1 轮红队审计文件不修改（保留证据）：[完整性](../research/design-polish-round1-capability-gaps.md)、[数学](../research/design-polish-round1-eval-math.md)、[可行性](../research/design-polish-round1-feasibility.md)。
- 本轮仍无代码改动；下一步若进入实现，先做 R0 评测/对抗夹具与 schema 迁移，按基线优先级。
