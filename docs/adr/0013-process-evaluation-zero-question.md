# ADR-0013：过程评价、召回归因、零提问与决策模型

> **2026-12-23 架构迁移修订（[ADR-0015](0015-host-agnostic-domain-seams-and-rust-core.md)）**：本 ADR 的实现形态条款以 ADR-0015 为准。领域规则已决定归 Rust 领域内核（记忆 = 宿主进程内 napi-rs 原生模块；媒体 = 插件拥有的本地 RPC worker）；文中出现的 Cordis 插件、`MemoryService`/`MediaService`、TS 编排、`node:sqlite`/`better-sqlite3`、工具接线、技能/凭据/存储接入等，均指 TypeScript 宿主适配器及其背后的宿主无关领域接口，旧 TS 领域实现整体退役。业务语义与安全护栏未改动，冲突处以 ADR-0015 为准。

- 状态：提议（第 2 轮修订，待确认）
- 日期：2026-12-22
- 关联：[过程评价设计（修订）](../design/agent-process-evaluation-design.md)、[完整能力设计（修订）](../design/memory-complete-capability-design.md)、[规范基线](../design/memory-design-normative-baseline.md)、[V2 设计](../design/memory-self-recursive-improvement.md)、[ADR-0012](0012-self-recursive-memory-loop.md)；调研：[过程评价](../research/agent-process-evaluation.md)、[前沿记忆插件实现](../research/frontier-memory-plugins-implementation.md)、[决策模型 SystemOne](../research/decision-models-systemone.md)；第 1 轮审计：[数学](../research/design-polish-round1-eval-math.md)、[完整性](../research/design-polish-round1-capability-gaps.md)、[可行性](../research/design-polish-round1-feasibility.md)；术语见 [GLOSSARY.md](../../GLOSSARY.md)。

## 上下文

用户要求完整设计 Agent 执行过程评价：每步离目标更近/更远/没动；策略局部/全局价值；召回是支撑/误导/浪费。并要求：尽可能不让人参与记忆晋升；取消无上下文的候选审批（例如“XXX 工作启动”）；默认零提问，只有极端时问一句“这是真的吗？”；能力不弱于前沿记忆插件；考虑 Hindsight decision model 与 SiliconFlow SystemOne（Kev-4b/SemIf）。**本轮仍只做调研与设计，不实现。**

第 1 轮独立红队发现初稿有重大缺口：旧文档条款冲突、MemoryUnit 混类且无版本、区间进度缺失/回归与方向冲突、with/without 被写成 do(use)、U/势函数重复计分、wasted 把未观测当未使用、分母把重复曝光当独立成功、校准/评测协议不足、零提问无契约、模型可调用 forget、冲突裁决只有线性口号、增长门可放行退化、大量能力只有名词、当前代码并不存在这些表/服务。本 ADR 是这些修订的规范决定。

## 决定

1. **规范唯一基线**：优先级统一为：**本 ADR → [规范基线](../design/memory-design-normative-baseline.md) → [评价设计（修订）](../design/agent-process-evaluation-design.md) → [完整能力设计（修订）](../design/memory-complete-capability-design.md) → ADR-0012/V2 未冲突且未被修订的部分 → ADR-0011/目标设计未冲突部分**；与更高优先级冲突的旧条款已被 Superseded，不得作为实现/验收依据。
2. **对象模型**：区分 `MemoryRecord`（权威、可修订：`logicalId` 跨版本稳定、`versionId` 不可变；含 claim/scope/context/applicability/evidence/verification/outcome/provenance/sensitivity）与 `MemoryUnitView`（UI/卡片/解释的只读视图）。`TaskState`（进度/目标/阻塞）只属任务状态投影；`ReflectionEpisode` 只属审计；`pages/observations/profile/state` 只属 **DerivedView**（`derived:true, sourceEvidenceIds[]`），不可 active、不能作为晋升的独立证据、不能计入支持数（计数只能由原始 evidence id 去重计算并仅展示）。成熟度与治理拆开：`evidenceTier: candidate|provisional|established`、`governance: active|disputed|superseded|retired|rejected`、`validity: current|expired|invalidated|stale`；召回资格 = governance active ∧ validity current ∧ evidenceTier∈{provisional,established}。**所有 recall/use/credit/attribution 引用 versionId**。
3. **目标与进度**：GoalSpec 版本化；`goalAuthority=user_explicit|verifier_derived|inferred`；推断标准恒标 `inferred:true`，只作软证据/候选反思，不得单独驱动强后果（misled/永久降级/自动 active）；用户改目标→新版本、旧版 replaced、不追溯；required 检查快照防改。进度是**区间**：`P⁻=Σw_i l_i/W, P⁺=Σw_i u_i/W, coverage=...`；未知不填 0；ΔP 用区间差 `L=P⁻_t−P⁺_{t−1}`, `U=P⁺_t−P⁻_{t−1}` 与 ε_t 判 advanced/regressed/stalled/unknown；**不取历史 max**（AgentBoard best-so-far 仅对齐）；**requiredRegression 是独立字段**，不改 ΔP 方向，门控可另行 veto；P 不唯一作奖励；`progressRatio` 需 coverage 完整且 P0<1。
4. **步骤与可行性**：无 step 事件；步骤由持久事件推导，记录 `(taskId, turn, stepOrdinal, firstSeq..lastSeq, closure, sourceHash)`，`closure∈{tool_result,assistant_final,turn_end}` 才入评估；replace/中断/缺边界→unknown。评价读取器必须独立于候选抽取器，读原始事件（含失败/中间 tool result）；不依赖 800 条环形缓冲。当前**没有** GoalSpec 服务，全部推断；**没有** HostVerificationService，不能主动执行验证；没有反事实重放 API。
5. **策略价值**：先预注册主结果 Y_T（默认二值可执行成功；P_T 是独立次级指标，不写“或”）；U 公式只在权重/伤害量纲预注册时使用；硬约束用 veto/lexicographic，不被成功−λH 抵消。return-to-go 只能选一种分解，`G_t` 是 realized return 不是因果；potential shaping 只能是 `r_t^0+γΦ(s_{t+1})−Φ(s_t)` 且 Φ 终局=0；策略价值只用未塑形 U。`U(τ)`（样本）、`J(π)`（任务分布策略值）、`V^π(s0)`（给定初态）、校准（预测器）四个量不得混。局部 advantage 只在 π/状态/horizon 固定下定义；无可靠 critic → unknown/null；MC/TD/GAE/PAV/MemQ/Shapley 只能按其条件声称（详见评价设计 §1.5）。
6. **召回归因**：`useEvidence`（none_observed/read_expanded/cited/applied）、`effectEvidence`（none/associational/evidential/interventional）、`contentTruth`（verified_true/false/contested/unverified）、`effectLabel`（supported/misled/neutral/unknown）分开。**wasted 只是 costFlag（曝光且未观察到使用→成本），effect 仍 unknown；不得据此降正确性。** 无 memory_get/引用不等于未使用。只有 CI 超过预注册 δ 的干预设计或独立 evidential 链可标 supported/misled；neutral 需功效足够的等价检验，否则 unknown。with/without card 是 τ_inclusion 不是 do(use)；τ_matched/τ_use 与假设分开。在线只能硬验证/observational；counterfactual 只由离线 harness 写入（resetOK/replayOK、不可逆不重放）。
7. **分母、信用与校准**：曝光事件单位 e 用于率（分母含 unknown/neutral，分母0→null）；独立 trial i=(taskId,memoryVersionId,independenceKey) 用于后验/晋升；重复召回合并为一次，n=1 不显著不自动高价值。`memory_credit` 只为 supported（或高置信 misled 且 cause∈{false,outdated,overgeneralized}）写入；misapplied/model_error/environment 是 usage_issue 不降记忆；share 按使用强度分摊。按输出类型用 proper score；fit/calibration/heldout 按 task/repo/time 隔离；模型/题目改版旧校准失效；被干预预测标签污染排除；ECE 只是诊断；判分/评测失败按 ITT 单列，不填 0/neutral。
8. **零提问与冲突**：禁止问“要不要记住/请确认/这个算记忆吗”，**取消候选审批队列**；默认自动学习，记忆展示为学习日志/记忆详情。唯一允许问句是绑定具体 claim/action 的断言卡 + 单句 **“这是真的吗？”**（`ClarificationGate` 记录）：只在不可逆高影响动作将被与用户当前明确规范陈述/偏好或 host policy 冲突的高置信结论驱动、无替代路径时（**事实类冲突不进入此门**；以可复核证据为准）；按 taskTree 去重每 tree ≤1；超时/不答=不确认→**不执行不可逆动作**；`neverAsk` 开关→无问题+安全回退；**默认 neverAsk=true（默认完全零提问）**。**任何记忆晋升、SKILL 发布、召回启用都不以人类批准为前置条件**；安全由自动验证/反事实/校准/临时档/自动降级负责。冲突按类型（规范/事实/程序/时间/价值）裁决并写 `ConflictCase`；不做线性“证据>验证>来源>时间>推断”；并存时不得同时当确定前提，召回显示冲突/适用范围，高影响动作被冲突前提驱动→阻断自动动作/可逆回退。
9. **权威模型与权限**：`epistemicStatus`（多可信，靠证据）与 `authorityClass`（是否能指导行为：host_policy/user_directive/user_preference/project_rule/procedural_advice/untrusted_observation/prediction）正交。用户明确规范偏好是**权威**，不是可被更多证据投票否决的弱证据；事实仍以可复核证据为准，用户口述是 evidence 不是 oracle。只有 policy engine 写 provisional/established 迁移与 memory_credit；agent/反思只提案。`memory_forget` 只允许用户/宿主；模型只有 `memory_forget_request`。`memory_correct/memory_retract` 是带证据的提案，由 policy engine 裁决写入。工具/网页/模型推断无指令权，不得进入 modelInvocable 技能；反思不是证据、不能自证。技能受信指令只能来自受信意图+已验证结果+受控模板/受限语法。
10. **决策模型层**：可插拔 `MemoryDecisionModel`（SiliconFlow SystemOne `/v1/systemone`，`Kev-4b`/`SemIf`，`noul/choice/score`；Hindsight `hs-decide-1-flash` 式接口）。只做答案空间封闭的小判断（durable_signal、is-new、重复/相关/prune/sufficiency/page_change/步骤或归因 hint 等）；不生成自由文本、不替代硬验证/因果。必须记录 model/questionVersion/rubricVersion/probability/threshold/abstain；**未校准输出不得实际裁剪召回/改晋升**（只能离线分析或显示建议）；按类型/模型校准；API Alpha/失败→确定性规则或宿主 LLM(纯文本 JSON+严格 schema，非 structured output)；`inputHash` 缓存、预算、offScope 门控；不外发完整账本/原文/secret。
11. **能力合同与前沿门槛**：完整能力以 [完整能力设计](../design/memory-complete-capability-design.md) 的 Capability Contract 表为准：每个能力必须给用户结果、可调用面、权威/派生记录、权限、失败降级、验收用例、证据等级。未给合同/未验收的不得称持平；前沿调研未核实细节不得作证据；P0/P1 只能有一个优先级；未设计项不得在验收中说已完成。
12. **增长评测与结构默认**：统一臂 memory_off / frozen_memory / self_recursive / matched_irrelevant / ablate_m + 强基线 full_context / raw_evidence；同 task/repo/commit/model/seed/budget；冻结写入、评测隔离、`resetOK`；按 task 配对/聚类 bootstrap；预注册 MDE/样本/序贯 α/FDR；Go 条件不能用“或成本下降”放行成功率退化；需 ≥3 连续窗口改善且安全/校准/retention 不退化；少提问≠成功，须与成功/伤害/覆盖联合。**结构性默认先定**：无证据→unknown；无验证→completed_unverified；无 token→unknown；未校准 decision model→不 gate；无 resetOK→不 causal；未见使用→unknown+成本；预算/失败不填 0/neutral；所有新表属于新建且要进 export v2/删除/保留；本设计不宣称已实现。
13. **修订 ADR-0012/0011**：ADR-0012 的 consent gate/候选审阅/旧模型口径按第 8–10 条与规范基线修订；ADR-0011 的偏好/约束确认、单次验证自动 active、自动 modelInvocable、召回仅 active 等不再作实现依据（Superseded）。其余与本文不冲突原则（scope、证据、时间、审计、删除、fail-open）继续有效。

## 后果

- 正向：不以人类注意力作为不可扩展的安全边界；评价可计算且能审计；因果措辞不再越权；不能自证的派生层被隔离；用户不再被无意义候选/确认问题打扰；能力合同可验收；决策模型能低成本承担封闭判断且可校准。
- 代价：评价/反事实/校准成本；需要新建大量表/服务合同；默认值更保守（unknown/未校准不 gate）；更多版本/状态字段；需要实施前写 R0 夹具。
- 不采用：线性总排序裁决、无区间进度、把 with/without 当 do(use)、用 U 当全局价值/因果、把曝光当未使用、把无显著当 neutral、把重复曝光当独立成功、把 LLM/PRM 分直接当价值、让模型调用 hard forget、未校准模型裁剪、把 SQLite 表说成已有、把未核实竞品当持平依据。

## 验证/未决

- 设计合同见 [过程评价设计](../design/agent-process-evaluation-design.md)、[完整能力设计](../design/memory-complete-capability-design.md)、[规范基线](../design/memory-design-normative-baseline.md)。
- 尚未实现；R0 需要先做四/六臂评测与对抗夹具；阈值、校准、成本待 R0 实测，未校准不得宣称。