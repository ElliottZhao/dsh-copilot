# 目标设计：显式世界模型、价值模型与验证驱动的巩固内化

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

> **旧版文件（2026-12-22 第2轮修订）：未被修订且不冲突的条款继续有效，但优先级低于修订版评价/能力设计**。与 [规范基线](<memory-design-normative-baseline.md>)、ADR-0013、修订版评价/能力设计冲突的段冲突的段已被 **Superseded**；以规范基线列出的优先级为准。

- 状态：已接受（设计，待实现）；2026-12-22
- 后续修订（2026-12-22）：[V2 设计](memory-self-recursive-improvement.md) 与 [ADR-0012](../adr/0012-self-recursive-memory-loop.md) 按“越用越聪明”愿景修订了本文多个决定（见 V2 §8）；本文未冲突部分继续有效。
- 决策记录：[ADR-0011](../adr/0011-explicit-world-and-value-models.md)
- 术语：[GLOSSARY.md](../../GLOSSARY.md)
- 现状依据：[packages/memory/README.md](../../packages/memory/README.md)
- 前置：统一记忆信封（[ADR-0010](../adr/0010-unified-memory-envelope.md)）在本目标启动时已实现并可用。本设计只消费它产生的输入，不重做采集/桥接。

本文记录 grill-with-docs 四轮访谈的全部用户决定、直接采用的最佳实践，以及从当前 `dsh-copilot-memory` 到目标态的缺口与分阶段实施清单。**只写设计，未改代码。**

## 1. 目标全景

```text
证据（含记忆信封产物、会话/工具观察、验证运行）
  │ 后台巩固：有界、幂等、LLM/确定性候选抽取（模型只提案）
  ▼
候选：事实 · 决定 · 偏好/约束 · 规则/假设 · 预测/反事实 · 任务经验
  │ 路由：用户确认 / 既有门控 / 可执行验证 / 冲突裁决
  ▼
权威账本：commitments + world_rules + world_predictions + task_experiences + verification_runs
  │ 派生（可重建、带 as-of、可 stale）
  ├─ 世界状态投影：仓库状态 / 当前任务状态 / 用户画像（仅已确认 user-scope 聚合）
  ├─ FTS5 + vec0 + 图 + 记忆价值反馈分
  └─ memory card 自动注入（active 承诺 + 状态卡 + top 3 预测 + 任务经验）
  └─ 记忆技能 SKILL.md（成功 + 验证通过 → 自动发布，默认 modelInvocable）
```

四层**显式工作世界模型**：①静态世界事实；②动态世界状态投影；③可复用规则/假设；④预测/反事实。两类**价值模型**分开：A 规范价值（偏好、约束、权衡、决策先例）；B 记忆价值（保留/检索评分）。不做 C（RL/奖励模型）、D（价值对齐）、生成式世界模型或参数级内化。

## 2. 用户已定决策

来源是 2026-12-22 的四轮 grill（完整问答见附录 A）。下表是最终口径；“推荐项”仅表示我当时的建议，不是最终答案。

| # | 决定 | 用户选择 |
|---|---|---|
| D1 | 世界模型边界 | 四层全做（①静态事实 ②状态投影 ③规则/假设 ④预测/反事实）；不做生成式世界模型 |
| D2 | 价值模型含义 | A 规范价值 + B 记忆价值，分开建模；不做 C/D |
| D3 | 内化介质 | 外部记忆（账本 + 召回 + 宿主技能）；不做参数训练 |
| D4 | 数据来源 | 统一记忆信封是已实现的前置能力，本目标直接消费 |
| D5 | 程序性经验来源 | 主代理成功任务也生成；不止本地子代理 |
| D6 | 验证执行者 | 允许插件主动选择并运行验证命令；接受安全底线（限 test/build/lint/typecheck 及等价脚本、项目 cwd、继承权限/沙箱、超时/并发/输出上限、不是任意 shell） |
| D7 | 验证通过标准 | 两条不同验证命令各成功一次；只有一条可用时该条成功即可；绑定 commit + 工作区指纹，指纹变化即失效 |
| D8 | 自动 active 边界 | 可执行验证通过的事实规则 + 从成功任务归纳的程序规则；偏好/约束仍需用户确认；预测/反事实不因验证而成为 active 事实 |
| D9 | 技能自动发布 | 任务成功 + ≥1 可执行验证通过 → 自动发布 SKILL.md，默认 `modelInvocable:true`；程序规则与技能是两层 |
| D10 | 预测注入 | 每轮自动注入最多 3 条相关预测，独立区块、标未验证、带来源与期限、共享 2400 字 memory card 预算；无则不注入 |
| D11 | 记忆价值反馈 | 立即采集指定信号并计入排序/保留：用户确认/纠正、召回后对 id 的 memory_get、验证器成功/失败；沉默/仅被召回不算正反馈；低分不删 active |
| D12 | 状态投影范围 | 仓库状态 + 当前任务状态 + 用户画像（仅已确认 user-scope 偏好/约束/决策聚合，不推断人格/敏感特质） |
| D13 | 规范价值的作用方式 | 只注入提示/风险标注，不拦截工具调用 |
| D14 | 自动能力默认值 | 默认全开，但每项有独立 Config 开关 + 全局暂停 |
| D15 | 主代理成功任务 | 直接用户 turn 正常结束 + 至少一条可执行验证通过 |

## 3. 现状 → 目标：缺口

| 能力 | 现状 | 目标 | 主要工作 |
|---|---|---|---|
| 巩固 | 只由 `compaction/summary` 或 surface replace 触发；只产 `consolidation_artifacts` 派生摘要，不进入承诺与召回（[capture-scheduler.ts](../../packages/memory/src/capture-scheduler.ts#L336-L392)） | 后台持续候选生成：状态增量、事实、偏好/约束、规则/假设、预测/反事实、任务经验 | 扩展触发源、候选抽取、去重/冲突、证据链接、幂等与预算（P4） |
| 世界状态 | 无状态投影；只有带 `valid_from/valid_to` 的承诺与 `asOf` 查询 | 仓库/任务/用户画像三类派生投影，带 as-of、来源、不确定、stale | 投影记录、构建/失效/重建、状态卡（P3、P5） |
| 规则/假设 | 无结构化表示；`task.prediction` 只是谓词表占位（[policy.ts](../../packages/memory/src/policy.ts#L109-L122)） | 条件/触发 → 动作/预期效果 → 验证方式 → 状态 | `world_rules` 类型与生命周期（P1、P4） |
| 预测/反事实 | 无 | 自动生成候选、结算/过期、Brier 校准、每轮 top 3 标注注入 | schema、结算、校准、注入（P4、P5） |
| 验证执行 | 只能用会话里已有的工具结果，无验证器 | 插件主动运行验证命令；两条不同命令或唯一命令成功；指纹失效 | 验证器、`verification_runs`、失效与自动生效（P2） |
| 自动 active | 仅低风险用户直述门控与权威工具更新 | 可执行验证通过的事实/程序规则也可自动 active | 扩展 gate、冲突裁决、审计/回滚（P2） |
| 规范价值 | `preference/constraint/decision` 已是承诺；`confidence/entrenchment/salience` 只存不用 | 同 + 条件/例外/权衡理由；用户画像聚合；提示标注 | 结构化字段、profile、标注（P3、P6） |
| 记忆价值 | 固定 `sourceTrust × freshness × status` 启发式（[fusion.ts](../../packages/memory/src/fusion.ts#L24-L96)）；无使用反馈 | 反馈信号立即进入排序与保留 | 反馈事件、清除、防自强化、评测（P6） |
| 程序化记忆 | 仅本地子代理 activation 自动产生 [task_experiences](../../packages/memory/src/contracts.ts#L629-L664)；技能需人工确认、默认仅 `/name`（[skill-review.ts](../../packages/memory/src/skill-review.ts#L318-L360)） | 主代理成功任务也生成；验证后自动发布模型可调用技能；程序规则承诺同时自动 active | 主代理经验、自动发布、双层、审计（P7） |
| 自动召回 | 仅 active 承诺 + 任务经验历史层（[recall.ts](../../packages/memory/src/recall.ts#L200-L337)）；无预测 | 增加状态卡 + top 3 预测区块，标签/预算/期限 | pre-step 扩展、共享预算、按需工具/页面（P5） |
| 用户画像 | 无 | 仅已确认 user-scope 规范承诺的派生聚合 | profile builder，不作为承诺来源（P3） |
| 记忆信封 | 仅设计（ADR-0010），本目标假定已完成 | 作为所有来源的统一输入 | 不在本次范围，直接消费 |

## 4. 目标记录模型（逻辑）

### 4.1 新增记录

- **`verification_runs`**：`id`、scope、目标记录 refs、命令文本与 argv、cwd、commit、workspace fingerprint、exitCode、passed、startedAt/endedAt、duration、输出摘要与有界 excerpt、失效状态/原因/时间、生成的 evidence 引用。是**证据**，可被 `memory_get` 与审计读取。
- **`world_rules`**：`id`、scope、`ruleKind: factual | procedural`、content、**condition/trigger**、**action**、**expectedEffect**、**validation method**、status（`hypothesis | candidate | verified | active | retired | refuted | superseded`）、confidence、validFrom/validTo、expiresAt、evidenceRefs、verificationRunIds、修订元数据。假设 = 验证前的 rule 状态。
- **`world_predictions`**：`id`、scope、`mode: prediction | counterfactual`、statement（含反事实 antecedent）、引用 state/rule/hypothesis、概率/置信、期限、验证方式、`status: open | confirmed | refuted | expired | unscorable`、resolvedAt、outcome、Brier 分。预测永不进入 active 事实集。
- **`memory_feedback`**：`id`、targetId、signal（仅 `user_confirmed | user_corrected | memory_get_after_recall | verifier_pass | verifier_fail`）、session/turn ref、at、weight。本地保存、可清除。
- **`world_state_*`（派生）**：state item / snapshot 记录，字段含 subject、attribute、value、scope、asOf、validity、置信/unknown、evidenceRefs、stale。它是**派生视图**，可丢弃、可重建，不是权威。

### 4.2 对现有记录的扩展（向后兼容）

- `commitments` 继续承载 `fact / decision / preference / constraint`；为规范价值加可选的结构化条件、例外、权衡理由字段（不新建价值类型，不做加权总分）。
- `task_experiences` 增加主代理来源（`subjectKind: main | subagent`）及 direct user turn / verification 引用；旧的子代理行保持可读。
- `memory_skill_records` / `memory_skill_audit` 增加 `auto_published` 审计动作、验证 run 引用与 `modelInvocable` 来源；新字段版本化。
- 统一 `memory_relations` / 图 / FTS5 / vec0 只索引需要检索的记录；派生索引均可 `rebuildRetrievalIndex()` 重建。

### 4.3 共享不变量

- 所有新记录共享：宿主解析的 scope、evidenceRefs、sourceTrust、valid time、derivation、修订/审计、敏感度（secret 不存）、删除级联、导出/导入版本。
- 状态投影、用户画像、记忆价值分、记忆卡都是**派生视图**；与账本冲突时以账本/可验证来源为准。
- 模型输出只能是候选；`predicate` 仍只由确定性策略给出，模型不能自选 predicate 或验证器结论。
- 删除一个记录要清除它的新类型行、验证引用、预测、反馈、派生卡片缓存；保留最小无内容审计（沿用现有 deletion_audit）。

## 5. 管线设计

### 5.1 巩固：从摘要到候选生成

**触发**：成功 `turn/end`、Memory Envelope 摄入、验证完成、任务结束（`subagent/end` 或主代理成功）、现有的 `compaction/summary` 与 surface replace、启动恢复按幂等键补扫。仍不在 `session/event` 回调、`session/flush` 或 `agent/turn-stopping` 做重活。

**阶段**：
1. 收集同作用域输入：自上次 cursor 以来的 evidence、状态增量、验证结果、任务经验、相关现有记录；数量与 token 有界。
2. 通过宿主 LLM（默认 turn 路由）与确定性回退抽取类型化候选：静态事实、决定、偏好/约束、规则/假设、预测/反事实、任务经验。
3. 校验 schema/敏感度/来源/作用域；按 claim key、内容哈希、向量/图相似度去重；做冲突预检。
4. 路由：普通承诺走既有候选/确认路径；规则/假设写 `world_rules` 为 candidate；预测写 `world_predictions` 为 open；状态增量更新投影输入；符合验证条件的进入 5.2。
5. 单事务写 evidence + 记录 + 修订/审计；每步有 `derivation`（premises、generatorVersion）；幂等键 + 输入快照哈希。
6. 调度验证、索引同步、状态投影失效/重建；`consolidation_artifacts` 保留为派生摘要，保留现有 staleness 语义。

**预算与失败**：所有后台 LLM/命令有超时、并发、token/条数上限；读取路径 fail-open；写入门控 fail-closed；同一输入不重复生效。

### 5.2 验证与自动生效

1. **可验证目标**：可执行验证的事实规则、从成功任务归纳的程序规则；`preference`/`constraint` 不属于此通道。
2. **命令发现与边界**：从项目配置或已观察到的验证脚本中识别 test/build/lint/typecheck 及等价脚本；只允许这些类别的命令；cwd 限当前项目；继承宿主当前权限/沙箱；有超时、并发、输出上限；不接受任意 shell 字符串。
3. **通过标准**：有两条不同验证命令可用时，两条各自成功一次；只有一条可用时，它成功一次即可；没有可执行验证命令则不能自动生效。命令文本不同即视为不同命令。
4. **绑定与失效**：每次运行记录 commit + 工作区指纹；指纹或 commit 变化后验证失效，线性关闭原 active 记录的当前有效窗（validTo），回到待验证/候选状态；历史保留。
5. **记录与审计**：每次运行写 `verification_runs` 与 evidence；自动 active 写 revision（actor/decisionCode/policyVersion）、验证 run 引用与 generatorVersion；冲突复用 `adjudicateWrite`，无法裁决则 `disputed`。
6. **回滚**：用户 `retract` / `archive` / `correct` 仍可用；自动 active 与自动发布必须可一键撤销，并按依赖让派生视图失效。

### 5.3 世界状态投影

- **来源**：承诺/证据、验证运行、状态增量、任务经验、用户确认的规范价值。不是 LLM 自由发挥的摘要。
- **仓库状态**：branch、HEAD、依赖、构建/测试/lint 状态等；**当前任务状态**：目标、子目标、阻塞、下一步、未决问题；**用户画像**：仅已确认 user-scope 的偏好/约束/决策聚合。
- 每项带 `asOf`、来源、置信或无值状态；记录未知与 stale，不虚填。变化输入通过 `inputRefs` 失效或标 stale，可全量重建。
- 自动注入与工具查询共用同一个投影；投影派生自账本，可在重建后与账本一致（一致性校验）。

### 5.4 规则、假设、预测与反事实

- 生命周期：`hypothesis → candidate → verified/active → retired/refuted/superseded`（规则）；`open → confirmed/refuted/expired/unscorable`（预测）。
- 预测带概率/置信、验证方式、期限；到期可被证据或验证结算；记录 Brier（按桶/总体）与覆盖率用于校准。
- 反事实是带 antecedent 的预测型记录，不是事实，也不作为已发生事件的证据。
- 预测/反事实自动生成仅进入候选状态；永不进入 active 事实集合。

### 5.5 价值模型与记忆价值

- **规范价值**：沿用 `preference` / `constraint` / `decision` 承诺，补条件、例外、权衡理由；冲突走 disputed；不能加权抵消硬约束；只注入提示与风险标注，**不拦截**工具调用。
- **用户画像**：仅已确认 user-scope 偏好/约束/决策的派生聚合，不是新的承诺来源，不推断人格/敏感特质。
- **记忆价值**：保留现有 sourceTrust/freshness/status 启发式；新增 feedback 因子进入融合排序与候选/证据保留评分。只采纳明确信号：用户确认/纠正、召回后对同一 id 的 `memory_get`、验证器成功/失败。沉默、未反对、仅被召回都不加分。反馈立即生效，本地保存、可清除；低分不删除 active 承诺。

### 5.6 自动召回与记忆卡

- 触发沿用 `agent/pre-step` 首步、直接用户 turn 与本地子代理新 activation。
- memory card 组成（总长仍 ≤ 2400 字符，超出按现有优先级裁剪）：`<memory_card notice="untrusted-historical-reference">` + 现有 active 承诺卡 + 状态卡 + `<prediction_candidates notice="unverified-speculation-not-facts">` 最多 3 条 + 任务经验候选块。
- 预测区块每条带 statement、confidence、expiresAt、source、validation；没有相关预测就不注入。
- 预测绝不被标成 active/fact/instruction；状态卡的 unknown/stale 必须显式。
- tool 面：扩展现有 `memory_search`/`memory_get` 的返回或在 owner 页面展示 state/rules/predictions/verification；不新增每个概念一个工具，除非评测证明必要。

### 5.7 程序性记忆：主代理经验与自动技能

- **任务经验**：主代理直接用户 turn 正常结束 + 至少一条可执行验证通过 → 生成候选/成功任务经验（沿用现有结构：lineage、outcome、resultSummary、validatedFindings、failureModes、lessons、evidenceRefs）；子代理沿用 `subagent/end` 的 completed 边界 + 验证。
- **自动发布**：任务成功 + 验证通过 → 自动起草技能（LLM 或确定性模板）→ 校验（无秘密/无逐字复制/长度）→ 原子写 `SKILL.md` → active → 默认 `modelInvocable:true`；调用 `control.invalidate()` 让宿主立即可见。
- **两层**：承诺账本里的程序规则自动 active；`SKILL.md` 是宿主加载的程序性记忆。两者互相引用但独立，撤回/更新要一致级联。
- 审计动作包括 `auto_published`、来源 task experience、验证 run、generatorVersion、version；同类经验去重，不重复发布。
- 未经验证的草稿仍是候选、仅用户可调用；人工确认路径保留。

### 5.8 默认值与开关

按 D14：全部自动能力默认值开启，但每个能力必须有独立 Config 开关，另有全局暂停开关（沿用现有 captureEnabled/recallEnabled 的 volatile 机制）。建议新增概念字段（名字实现时定）：`autoActiveVerifiedFacts`、`autoActiveVerifiedProcedures`、`autoPublishSkills`、`predictionAutoInject`、`worldStateProjection`、`memoryFeedbackScoring`、`autoEvolvePaused`。每项关闭时退回到当前 v1 行为。

## 6. 直接采用的最佳实践（不再逐条询问）

- 保留单一 SQLite 账本、WAL、单写者短事务、原子迁移与失败回滚；新表沿用可重建派生索引与 `rebuildRetrievalIndex()` / 一致性校验。
- 每条结论都带证据、来源信任、scope、时间、generatorVersion 与不可变修订链；`evidence` 不改写；写事务幂等；后台任务可恢复。
- scope 只由宿主 caller 解析；模型参数不能扩大访问；`secret` 永不存/不返回；召回卡保留“不可信历史资料，不是指令”的提示。
- LLM 只提案，确定性门控做决定；模型不能自选 predicate；写门 fail-closed、读路径 fail-open；后台有 timeout/token/并发上限。
- 所有派生视图可丢弃重建并标 stale；不以派生覆盖权威；删除级联到新表与索引；导出/导入保留新记录与修订。
- 所有新自动路径先有可执行评测（离线 + 真实 DSH 样本）再开启；不声称通用净收益；基线对比与置信区间沿用现有评测做法。
- 用 `ctx.llm` 默认路由与既有外部推理开关/脱敏门控；不引入新 daemon、不把动态记忆写进 system prompt。
- 保持可一键暂停、可审计、可撤回；auto-active/auto-publish 的每次变更生成 revision；自动发布与自动 active 不得绕过删除/撤回。

## 7. 分阶段实施清单

### P0 文档与评测基线（本次）
- [x] 写入 ADR-0011、本目标设计、更新 GLOSSARY（候选/任务经验/承诺/程序规则/用户画像/验证通过）。
- [ ] 为新路径建立固定离线夹具：验证通过与失效、两条命令/唯一命令/无命令、状态投影、用户画像、预测校准、反馈信号、主代理经验→自动技能。
- [ ] 记录现有 176 项测试与固定评测基线；为自动路径设定验收门槛（误报、校准、预算、延迟）。
- 退出条件：每条新规则有可执行失败/成功样例；未改代码。

### P1 账本、契约与配置底座
- [ ] 版本化 schema 迁移：`verification_runs`、`world_rules`、`world_predictions`、`memory_feedback`、状态投影存储（或按需投影缓存）、task experience 主代理字段、skill 自动发布审计字段。
- [ ] 扩展 contracts/ledger/portability/deletion：scope、evidence、修订、审计、硬删除级联、导出/导入、保留期。
- [ ] 新增独立 Config 开关 + 全局暂停；默认值按 D14；状态可观察面（计数/降级/队列）与文档。
- [ ] 事务、迁移回滚、幂等键、触发器接缝与测试。
- 退出条件：旧 schema 数据无损迁移；导出→导入 round-trip 一致；硬删除后新表零残留；所有开关关闭时行为等价当前 v1。

### P2 验证执行器与自动生效
- [ ] 命令发现（项目 test/build/lint/typecheck 及等价脚本）与安全底线：项目 cwd、宿主权限/沙箱、超时、并发、输出上限、拒绝任意 shell。
- [ ] 运行验证、记录 `verification_runs`、尺寸/输出摘要、commit + 工作区指纹、失效与重新验证。
- [ ] 两不同命令各成功 / 唯一命令成功 / 无命令 → 不得自动生效；失败保持候选；冲突走 `adjudicateWrite`，无法裁决 → disputed。
- [ ] 自动 active 只对事实型/程序规则且验证通过；写 evidence + revision + 审计；可回滚。
- 退出条件：通过测试夹具；指纹变化失效；no-verification 不自动 active；验证命令不越界；每条自动 active 有可回查验证记录。

### P3 世界状态投影
- [ ] 构建 repo/task/user profile 三类投影：字段、asOf、来源、unknown/stale、有效期。
- [ ] 投影输入 refs 失效与全量重建；与账本一致性校验；冲突以证据为准。
- [ ] 用户画像仅聚合已确认 user-scope 偏好/约束/决策；不接人格/敏感推断。
- [ ] 页面/工具读取入口与状态卡数据结构。
- 退出条件：投影可重建；失效正确；画像不含候选/推断字段；as-of 查询正确。

### P4 巩固候选生成与规则/预测生命周期
- [ ] 触发源扩展：成功 turn/end、envelope 摄入、验证完成、任务结束、compaction/surface；恢复幂等补扫。
- [ ] 候选抽取覆盖：状态增量、事实、偏好/约束、规则/假设、预测/反事实、任务经验；有界提示词；确定性回退。
- [ ] 去重/冲突（claim key、哈希、向量/图）；evidence 引用；写事务；`consolidation_artifacts` 派生不权威。
- [ ] `world_rules` / `world_predictions` 生命周期与修订；预测结算/过期与 Brier 统计。
- 退出条件：所有候选可审阅；无验证路径不会自动 active；重复输入不重复生效；每个结论可追溯输入。

### P5 自动注入与查询面
- [ ] pre-step memory card 新增状态卡与预测区块：最多 3 条相关预测、独立标签、置信/期限/来源、共享 2400 字预算；无则不注入。
- [ ] 预测永远不标 active/fact/instruction；状态卡标明 as-of/unknown/stale。
- [ ] 工具/owner 页面可查 world state、rules、predictions、verification；`memory_search/get` 兼容性。
- [ ] fail-open、去重、每 turn 只注入一次。
- 退出条件：预算内注入；无相关预测无区块；旧召回卡行为不退化。

### P6 规范价值、用户画像与记忆价值反馈
- [ ] 规范价值结构化条件/例外/权衡理由；价值只提示与标风险，不拦截工具。
- [ ] 采集仅五类反馈事件（见 D11）；本地保存、可清除；沉默/仅被召回不算正反馈。
- [ ] 反馈因子接入融合排序与保留评分；立即生效；低分不删 active 承诺。
- [ ] 防止自我强化/循环：审计、衰减、离线对照；用户画像只读派生。
- 退出条件：评测中排序按预期变化；清除重置；无 unexplained feedback；不触发删除。

### P7 主代理任务经验与自动技能发布
- [ ] 主代理任务经验生成：成功判据 = direct user turn 正常结束 + ≥1 可执行验证通过；lineage/证据/验证 run。
- [ ] 自动发布：成功 + 验证 → draft（LLM/确定性）→ 校验 → 原子写 SKILL.md → active → modelInvocable:true → invalidate；审计/版本/去重/撤回。
- [ ] 两层联动：`world_rules` 的程序规则 active + 技能发布；互相引用；撤回级联。
- [ ] 未验证草稿仍候选、用户 only；人工路径保留。
- 退出条件：已验证成功任务全链路通过；未验证不发布；模型可调用；隐藏/秘密/越界内容被拒。

### P8 开启、评测与运维
- [ ] 全部开关默认按 D14 定义；上线前跑评测门槛；真实 DSH 样本与离线夹具；报告 Brier/ECE/准确度/延迟/预算/净收益边界。
- [ ] 回归：既有测试、真实 smoke、删除/导出/迁移/恢复；安全与提示注入用例；kill switch 演练。
- [ ] 更新 README / 运行状态页 / 审计展示 / 用户文档；提供回滚与默认值变更记录。
- 退出条件：所有门槛达标；`generalNetBenefitEstablished` 仍按样本如实报告；用户可一键关闭。

## 8. 评测矩阵（至少）

| 场景 | 必须断言 |
|---|---|
| 两条不同验证命令均成功 | 自动 active（事实/程序规则），写 verification_runs，链接 evidence |
| 只有一条验证命令成功 | 可自动 active（D7 后段） |
| 一条失败/超时/取消 | 不自动 active；保持候选；记录失败 |
| 无验证命令 | 不自动 active |
| commit/工作区指纹变化 | 原验证失效；相关 active 关闭有效窗或转待验证 |
| 验证命令超出类别/cwd 越界 | 拒绝运行，不产生自动 active |
| 可执行验证通过但类型是 preference/constraint | 仍需用户确认 |
| 预测被验证命中/落空/过期 | 状态转移正确；Brier/ECE 统计可复算；从不成为 active 事实 |
| 每轮预测注入 | ≤3 条、相关、带标签/置信/期限/来源、共享 2400 字预算；无相关不注入 |
| 状态投影 | repo/task 字段与可验证来源一致；stale/as-of 正确；可全量重建 |
| 用户画像 | 只含已确认 user-scope 偏好/约束/决策；不含推断人格/敏感特质 |
| 反馈 | 仅五类信号；沉默/仅召回不加分；低分不删 active；清除生效 |
| 主代理成功 + 验证 | 生成任务经验 → 自动发布 modelInvocable SKILL.md；审计/版本/回退正确 |
| 主代理成功但未验证/未成功 | 只留候选经验，不自动发布 |
| 子代理成功 + 验证 | 与主代理同一门槛 |
| 全局暂停或单项开关关闭 | 回到当前 v1 行为，无自动生效 |
| 删除/导出/导入/迁移 | 新记录级联清除；round-trip 保持；旧数据兼容 |

## 9. 风险与实现注意

- 最大风险是“自动 active + 自动模型可调用技能 + 每轮预测注入 + 反馈打分”的叠加；必须逐项可关、可审计、可撤回、可在评测前 fail safe。
- 验证器只证明它测到的内容；验证失败/歧义/无命令一律不进自动路径，保持候选。
- 预测注入必须保留“未验证”标签与来源；不得被模型当成指令；无相关预测不注入。
- 反馈可能放大噪声：只采纳明确信号，不让沉默/未反对/仅召回成为正反馈；低分不删除 active。
- 用户画像必须由已确认的 user-scope 承诺派生，不能从行为推断人格或敏感特质。
- 与旧 ADR 的冲突在 ADR-0011 第 10 条显式列出；本目标完成前，现有行为（包括旧默认）保持。
- 仍属实现期决策（不需要用户裁决）：具体表名/字段名、命令发现算法、反馈权重公式、Brier 桶划分、同分排序、渲染样式——以评测与既有约定择优。

## 附录 A：四轮 grill 问答记录

### 第 1 轮：边界与关键分叉

| 问题 | 用户回答 |
|---|---|
| 世界模型边界 | ①+②+③+④ 全都要 |
| 价值模型含义 | A+B，分开建模；不做 C/D |
| 内化介质 | 外部记忆；不做参数训练 |
| 数据来源范围 | 统一记忆信封是这次目标之前的目标，启动时已实现 |
| 程序记忆来源 | 主代理也生成，并且验证后自动发布技能 |
| 验证执行者 | 允许插件按已记录/已批准的命令主动运行验证 |
| 新内容自治 | 可执行验证通过的 factual rule 可自动 active |
| 价值如何生效 | 先只注入提示/风险标注，不拦截 |

### 第 2 轮：验证、发布与投影边界

| 问题 | 用户回答 |
|---|---|
| 自动 active 边界 | 也包含从成功任务归纳的程序规则 |
| 验证通过标准 | 必须连续两次独立成功 |
| 验证命令范围 | 允许插件自选任意验证性命令 |
| 技能自动发布门槛 | 任务成功结束 + 至少一项可执行验证通过 |
| 自动技能调用权限 | 自动发布即可让模型自动调用 |
| 记忆价值反馈 | 立即采集并计入排序/保留打分 |
| 状态投影范围 | 仓库状态 + 当前任务状态 + 用户画像 |
| 预测生命周期 | 自动生成并每轮自动注入上下文 |

### 第 3 轮：把高风险选择落到边界

| 问题 | 用户回答 |
|---|---|
| 两次独立成功 | 两次须是不同验证命令各成功一次 |
| 验证命令安全底线 | 接受（仅 test/build/lint/typecheck 及等价、当前项目 cwd、宿主权限/沙箱、超时并发输出上限、非任意 shell） |
| 用户画像边界 | 仅已确认 user-scope 偏好/约束/决策的聚合 |
| 预测注入形态 | 最多 3 条相关；独立区块；标未验证；共享 2400 字预算；无则不注入 |
| 反馈信号与护栏 | 按推荐信号与护栏：五类明确信号；沉默/仅召回不算；低分不删 active；本地可清除 |
| 程序规则与技能关系 | 两层：承诺账本里的程序规则自动 active，同时自动发布 SKILL.md 并模型可调用 |

### 第 4 轮：收尾边界与交付

| 问题 | 用户回答 |
|---|---|
| 只有一条验证命令时 | 凑不到两条也自动 active（即一条成功即可） |
| 主代理成功任务 | 直接用户 turn 正常结束 + 至少一条可执行验证通过 |
| 自动能力默认值 | 默认全开，但每项独立 Config 开关 + 全局暂停 |
| 下一步交付 | 写 ADR/设计文档 + 分阶段实施清单，暂不改代码 |

改判说明：第 2 轮先答“必须连续两次独立成功”，第 3 轮细化为“两次须是不同验证命令各成功一次”，第 4 轮补充“凑不到两条也自动 active”。最终口径以 D7 为准：有两条不同命令则都要成功；只有一条则一条成功即可；指无验证命令时不自动生效。