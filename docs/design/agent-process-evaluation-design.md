# Agent 执行过程评价与召回归因：完整设计（修订版）

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：设计，第 2 轮修订（2026-12-22）
- 关联：[V2 自递归记忆设计](memory-self-recursive-improvement.md)、[完整能力设计](memory-complete-capability-design.md)、[ADR-0013](../adr/0013-process-evaluation-zero-question.md)
- 调研：[过程评价一手调研](../research/agent-process-evaluation.md)、[前沿记忆插件真实实现](../research/frontier-memory-plugins-implementation.md)、[决策模型 SystemOne](../research/decision-models-systemone.md)
- 审计：[Round 1 数学审计](../research/design-polish-round1-eval-math.md)、[Round 1 完整性审计](../research/design-polish-round1-capability-gaps.md)、[Round 1 可行性审计](../research/design-polish-round1-feasibility.md)
- 术语：[GLOSSARY.md](../../GLOSSARY.md)

> 本稿已并入首轮红队修订：区间进度与独立回归、修正因果估计量、规范 return/shaping、把 wasted 降为成本标志、修正分母与独立 trial、校准/防泄漏、重定义反事实和评测协议。**与旧版/旧 ADR 冲突处，以本稿和 ADR-0013 为准。**

## 0. 要回答的问题与设计结论

1. 这一步离目标是更近、更远、还是没动？
2. 一个动作/策略在局部或整体上是否有积极或消极意义？
3. 一条召回的**记忆**是支撑了任务、误导了任务，还是只花了上下文成本？

硬规则：

- **分开定义**：GoalSpec → 区间进度 P± → 区间 ΔP → 独立 regression 标志 → 轨迹效用 U → 全局策略值 J/V → 局部优势 A → 召回 use/effect → credit。不得压成一个不透明分数。
- **未知不当 0、不当负**：没有证据的判据 use `l=0,u=1`，不删除或重归一；只报区间+coverage；覆盖不足→`unknown`。
- **回归不改写方向**：`requiredRegression` 是独立字段；方向只由区间 ΔP 与阈值决定；门控可同时看 regression。
- **因果**：with/without memory card 识别的是**注入可得性效应**，不是 do(use)。因果证据只来自可识别干预（离线配对重放/随机化）；在线只有硬结果验证/observational，不能宣称因果。
- **召回**：`useEvidence`、`effectEvidence`、`contentTruth` 三个正交轴；`wasted` 只是成本标志，不是效果标签。无 memory_get/引用 ≠ 未使用；无足够功效不能叫 neutral。
- **独立 trial**：同一任务对同一 memory 的多次曝光不是独立成功。曝光事件只用于率；后验用 `(taskId, memoryVersionId, independenceKey)` 独立 trial；CI 按 task/repo 聚类。
- **校准**：按输出类型选 proper score；分 fit/calibration/heldout；模型或题目改版旧校准失效；被干预的预测标签排除；ECE 只是诊断，不能单独作门。
- **零提问**：评价/晋升不得向用户问“要不要记住”。唯一的极端提问必须是绑定具体 claim/action 的断言卡 + 一句“这是真的吗？”，有 `ClarificationGate` 契约。
- **当前代码可行性**：没有 GoalSpec 服务、没有 HostVerificationService、没有反事实重放 API、没有新表、没有成本账本。设计必须如实标注“新建/未知”，不能写“沿用”。

## 1. 形式化定义

### 1.1 GoalSpec（目标规范）

```text
GoalSpec { id, taskId, taskTreeId, scope, version, statement,
  criteria: [{ id, weight, kind: command_exit|test_pass|file_state|assertion|rubric,
              check, expected, required }],
  constraints[], sourceRefs[], goalAuthority: user_explicit | verifier_derived | inferred,
  inferredFields[], createdAt, status: proposed|active|replaced }
```

- **来源与权威**：用户请求中的成功条件/约束最权威；评价器从原文推断的检查表恒标 `inferred:true`，只作软证据/候选反思，不得单独驱动强后果（misled、永久降级、自动 active）。只有 `user_explicit` 明文约束和可独立复核的 verifier 判据可以单独驱动硬结果。
- 当前宿主没有 goal 服务、`agent/pre-step` 只有 messages/turn/step：**所有** GoalSpec 初始都为 `inferred:true`，除非请求里有可直接截取的用户原文。无 criteria → 进度 `unknown`，不是 stalled。
- **目标变更**：用户改主意或发现目标错→新 GoalSpec version；旧版 `replaced`，旧 step 仍按旧版评；不追溯用新目标重罚。agent 自提目标变更只是 proposed，不得改 active criteria。
- **防作弊**：required criteria 的测试/阈值/检查器在开始快照；被评 agent 改测试/评价器 → `tamper_flag`，按原始检查重评；优先隐藏/外部验证。checkerVersion、权重与 sourceRefs 记录。
- **相互冲突的目标**按逐判据向量报告，不强行平均；硬约束进入 lexicographic gate（§1.5），不参与加权折中。

### 1.2 状态与区间进度 P

对固定 GoalSpec g、检查器版本 v：权重 `w_i ≥ 0`，`W=Σw_i>0`；每个状态给每判据 `c_i∈[l_i,u_i]⊆[0,1]`：通过=1，失败=0，未执行/无证据=`[0,1]`（并标 unknown），软评分给测量区间。**未知不能当 0、也不能删掉后重归一。**

```text
P⁻(s) = Σ_i w_i·l_i(s) / W
P⁺(s) = Σ_i w_i·u_i(s) / W
coverage(s) = Σ_{i 有证据} w_i / W
```

- 只有全部判据已测（或预注册估计器给点估计）才报点 P；否则只报 `[P⁻,P⁺]` + coverage。
- `P` 是描述性汇总，不是唯一奖励；硬约束另报 veto；多目标保留逐项向量。
- 换 GoalSpec/权重/检查器/judge 版本时不得混算 ΔP；需要比较就同新版重算前后两态并标 `methodChange:true`。

### 1.3 步骤：从事件推导，不假设 step 事件

DSH 没有 `step/start`、`step/end` 事件；`data.step` 只出现在部分事件上（且会话可被 `surfaceOp=replace` 改写）。评价单元是从一次 turn 的**持久有序事件**推导的：

```text
step = (sessionId, taskId, turn, stepOrdinal, sourceHash)
stepOrdinal: 优先 data.step；缺失时把「带 tool-call 的 assistant/message + 紧随 tool/call/tool/result」聚合为顺序组
记录 firstSeq..lastSeq、closure: tool_result | assistant_final | turn_end | interrupted | unknown
只有 closure∈{tool_result,assistant_final,turn_end} 的 closed 单元进入评估；被 replace 改写、turn 非 completed、孤立的 step 字段 → closure=unknown，不入分母
```

- **评价读取器独立于候选抽取器**：必须读原始 `SessionEventLike[]`，含失败/超时/`isError` 的 tool/result、中间结果、所有 assistant 文本块；不得复用 `collectTurnCapture` 的「像记忆才取」过滤（它跳过失败工具结果/中间项）。只做长度/secret/scope 脱敏。
- 评估在 turn 收尾后的后台批次里运行；不依赖 800 事件的环形缓冲，必须从 `session.readEvents`/`sessionQuery.readSession` 读取或使用自己落账的摘要/哈希。
- 幂等键：`sha256(taskId | goalSpecId | turn | firstSeq | lastSeq | sourceHash | assessorVersion | rubricVersion)`。重评产生新 `assessmentId`，旧版保留。

### 1.4 一步的方向：区间 ΔP + 独立回归

```text
L_t = P⁻(s_t) − P⁺(s_{t−1})
U_t = P⁺(s_t) − P⁻(s_{t−1})
ε_t = max(ε_floor, z_(1−α_t)·SE_pair(ΔP_t))    // 配对差标准误；α_t 预注册（多重比较/同时带）
advanced  ⇔ L_t > +ε_t
regressed ⇔ U_t < −ε_t
stalled   ⇔ [L_t,U_t] ⊆ [−ε_t,+ε_t] 且 coverage ≥ θ
否则 unknown（包括 coverage 不足）
```

- `ΔP` 永远按上式；**不取历史 max**（AgentBoard 的 `r_t=max_{i≤t}p_i` 只作对齐；它是 best-so-far，会掩盖回退）。可另存 r_t。
- **`requiredRegression_t = {i∈required: pass_i(s_{t−1})=1 且 pass_i(s_t)=0}` 是独立字段**（含 severity=minor|required|safety 与 refs）。它不改写 direction；策略/晋升门控可因 regression 否决，不能被加权增益抵消。
- `progressRatio = (P_T−P_0)/(1−P_0)` 仅在 coverage 完整且 P0<1；否则 null/区间+coverage；P0=1 不适用。
- **stalled≠无用**：另存 `informationGain`：在预注册假设集 H 上 `IG=H(H_t|E_t)−H(H_{t+1}|E_t)`，或可审计 coveredUnknowns 列表。无测度/无假设→unknown。高 IG 不单独发正信用。
- **探索/horizon**：`ΔP_{t→t+k}` 需预注册 k/事件时间模型、同版测量，否则 censored/unknown。不能因后来的成功把当时负 Δ 改判为探索正。
- **展示带依据**：例如“更近（ΔP∈[0.15,0.25]，coverage .9）：必需测试失败 3→1；但 required C3 回归”。不是给一个无来源的 0.63。
- **保持度量噪声**：ε 的 SE_pair 含共享判据相关/judge 方差；按顺序看每一步要控制重复 α（不能每步名义 95% 累积假阳性）。
- `stalled` 的 coverage 取 `min(coverage_{t−1}, coverage_t)`（两边都要测到）；软判据区间必须由预注册校准的 judge 测量给出，未校准不得造区间。
- **SE_pair 估计协议**：同一 assessor/rubric 版本下对同一对状态做重复测量或 bootstrap（judge 复评 N 次，report N）；配对差标准误含判据/状态共享相关；N=1 无 SE→该 ΔP 只能 unknown。阈值 ε_floor 与 α 序列规则在 R0 预注册（writer 写进 policyVersion 的 param registry）。
- `effectEvidence=associational` 只能与 `effectLabel=unknown` 同用；不能产出 supported/misled 信用。

### 1.5 轨迹效用 U、全局策略价值与局部优势

**先预注册主结果 Y_T**——默认二值可执行成功（hard verifier）；`P_T` 是独立的次级连续指标，不能与二值公式写成“或”。

```text
costNorm = C / B_task（B_task 固定；超支不截到 1；缺失→null/unknown）
只有在 λc, λh, 伤害量纲与可补偿性预先约定时才报标量：U(τ) = Y_T − λc·costNorm − λh·harm
否则报告 (Y_T, C, H) 向量 / Pareto；硬安全/不可逆伤害用 veto，不得被成功−λH 抵消
```

**return-to-go（单一分解，禁止重复计分）**：
```text
取方案 A：r_t^0 = 0 (t<T)，r_T^0 = U(τ)，G_t^0 = Σ_{k=t..T} γ^{k−t} r_k = γ^{T−t}U
或方案 B：逐步成本 r_t^0 = −λc c_t (t<T)，r_T^0 = Y_T − λh H；U 已含总成本时不再另计
G_t 是单轨迹 realized return，不是因果信用，不是 E/advantage
```

**Potential shaping 只能按规范式**：`r_t^shape = r_t^0 + γΦ(s_{t+1}) − Φ(s_t)`，`Φ(s_{T+1})=0`（终局吸收态；终步也含 shaping）。若 `Φ=P`：`G_t^shape = G_t^0 − P(s_t)`（P 固定、无未知/跨目标变化），只保持策略排序，**策略价值只用未塑形 U(τ)**。不要把 ΔP 直接塞进 return，也别在 r_T 再重复 U。

**三层量不要混**：`U(τ)` 一个样本；`J(π)=E_{task~D_eval, seed, model, env}[U(τ)|π, memory snapshot]` 是分布上的全局策略值；`V^π(s_0)` 是给定初态的期望；**校准是预测器性质，不是策略价值**。报告 D_eval、模型/预算、记忆快照、区间。

**局部优势**：`A^π(s,a)=Q^π(s,a)−V^π(s)` 只在 π、状态（含记忆快照/模型/工具状态）、horizon 固定时有定义；Q 绝对值不能跨状态比。无可靠 critic → A=`unknown/null`，只能报观测 ΔP，不能编造优势。

`strategy_assessments` 必带：`estimator`、`baseline`、`horizon`、`n`、`se`、`ci`、`identifiability`、`status`。在线默认只有 ΔP 与 U；A 只由预注册重放/可靠 critic 写入；无估计器→unknown，不写数值。

**方法边界（严禁越权声称）**：

| 方法 | 能声称 | 不能声称 |
|---|---|---|
| MC | 同策略续写 Q 的预测回报（报 N/方差/CI） | 实际动作的因果贡献；反事实动作 |
| TD/GAE | 给定 V 的偏差-方差折中（真终止 V(s_T)=0；预算截断要 bootstrap 并标 censor） | 无可靠 critic 当事实；截断终点当吸收态；单个 δ 当因果 |
| PAV | 需 prover 策略 μ 的值函数；动态确定、γ=1 时近似 `V^μ(s_{t+1})−V^μ(s_t)` | 真值/因果；未校准 LLM logit 当成功概率写入 value |
| MemQ | provenance DAG 上的 Q 启发式排序先验（边是 exposure-based provenance；权重按 (γλ)^d 归一/clip；R_j 须为结果 reward） | 使用/因果；exposure 升格信用降 active；不归一直接信用 |
| Shapley | 预注册联盟价值 v(S) 的合作分摊（离线；预算匹配/占位；MC 报方差） | 单条边际=真实因果；与单条 ATE 等同；默认在线 |

**共识：** `G_t` 只是 realized return；因果信用只来自干预设计；ΔP 是诊断/塑形势能；U/J/V/校准不得混写。

## 2. 召回归因：曝光、使用、效果分开

### 2.1 三个正交轴 + 成本标志（取代旧 evidenceLevel 五类混装）

```text
useEvidence ∈ none_observed | read_expanded | cited | applied   （各带 refs/置信/方法）
effectEvidence ∈ none | associational | evidential | interventional
contentTruth ∈ verified_true | verified_false | contested | unverified
effectLabel ∈ supported | misled | neutral | unknown
costFlag: exposed && useEvidence=none_observed → true；只计已渲染 tokens
```

- `useEvidence` 是过程变量，不是证据等级；`effectEvidence` 才是强度；`contentTruth` 与 effect 独立。
- 无 `memory_get`/引用 **不等于未使用**（模型可能静默使用）。所以 **costFlag 只表示“已花上下文成本且未观察到使用”，effectLabel 仍是 unknown**；不得据此降价值/降置信/叫 harmful。
- `wasted` 不再用作 effectLabel；需要的话它是 `costFlag` 的描述。`wasteTokens` 只计实际渲染 tokens；“机会成本”只有随机替换/预算实验测到才报。
- **neutral 必须有足够功效的等价检验**（CI 全落在 ±δ，δ 预注册，报 MDE/power/n），不能因为 p>0.05 就叫 neutral；否则 unknown。
- `misled` 因果负效应可标 interventional（即使无显式 use，也可能是上下文干扰）；`evidential` 只来自内容验证+采用链+验证后果。`cause` 区分 `false|outdated|overgeneralized`（记忆缺陷才负 credit）与 `misapplied|model_error|environment`（usage_issue，不降记忆）。

### 2.2 归因判定表（唯一真值表）

| 曝光 | 使用证据 | 效果证据 | 结果 |
|---|---|---|---|
| 无 | 任意 | 任意 | 不建归因，不进分母 |
| 有 | none_observed 且无强证据 | — | effectLabel=unknown + costFlag=true + tokens（不能说未使用） |
| 有 | 任意（只要因果设计成立） | 因果 CI 下界 > +δ | supported，effectEvidence=interventional |
| 有 | applied/cited + 可核对链 | 内容 verified_true + 独立验证正向 | supported，evidential（不是 causal） |
| 有 | applied/cited 或强因果 | 因果 CI 上界 < −δ；或 content verified_false 且应用导致验证负向 | misled；前者 interventional，后者 evidential；仅失败+unknown use→unknown |
| 有 | 有使用 | 功效足够的等价检验 CI ⊆[−δ,+δ] | neutral（报 δ/power/MDE/n） |
| 有 | 有使用 | CI 跨 ±δ、样本不足、不能识别 | unknown，不得当 neutral |

**测算量区分（默认报告 inclusion；不要叫 use 因果）**：

```text
τ_inclusion(m) = E[Y | do(Z_m=1), 其余上下文/预算固定] − E[Y | do(Z_m=0)]   // card 里给不给 m
τ_matched(m)   = E[Y | do(含 m 且等长)] − E[Y | do(等长占位/无关记忆)]
τ_use(m)       = 仅在可操纵使用/工具变量且排除假设成立时；默认不可识别，不报
```

- 随机实验首选 **ITT**；非依从只能 IV/LATE 并写排除假设。
- with/without card 重放 = inclusion，不是 do(use)。
- 不是干预的研究只能 `evidential`/`associational`，不得写 causal。
- `evidenceLevel` 旧字段 deprecated，不再用。

### 2.3 证据层级与可行性（在线 vs 离线）

**在线可达**：
1. 硬验证：后续工具结果/实际文件/测试直接证明该内容真假（evidential；内容真≠有因果作用）。
2. 可观测归因：有 use 记录与 outcome；只能 observational，置信封顶。
3. 记录 use 与后果，等后续证据；无法识别 → unknown。

**离线 harness（仅离线，不进入在线自动晋升的自动证据）**：
- paired ablation：同初始状态/模型/种子/预算，一条只改 `Z_m`；必须 `resetOK` = 文件/服务/凭据作用域可完整快照还原 ∧ 无不可逆副作用或已隔离 mock。否则只 observational/evidential。
- `replayOK` 需记录 taskSnapshotHash/memorySnapshotHash/toolSandbox/modelVersion/temperature/resetOK/replayFailures；**git commit 不等于重置状态**。不可逆动作（发消息、支付、迁移、真实 API）不重放。
- 失败/超时按 ITT 预注册进入分析；不能只保留成功重放。
- `counterfactual_runs` 只由离线 eval harness 写入；结论用于 R0/R7 校准/阈值，**不得作为在线自动晋升或降级的证据（唯一证据也不行）**。在线只允许 Layer 0 硬验证与 Layer 3 observational（置信封顶）。
- 在线没有 fork/resume/rewind/seed API；不得设计成在线重放。

### 2.4 分母、独立 trial 与后验

```text
曝光事件单位 e=(taskId, recallEventId, memoryId, versionId)（同次渲染多次只一）
N_E = |E|
supportRate_E = n_supported / N_E ; misledRate_E = n_misled/N_E; neutralRate_E=...; unknownRate_E=...
coverageEffect = (n_supported+n_misled+n_neutral)/N_E
observedUseRate = n_use_observed/N_E
costOnlyRate_E = n_costOnly/N_E  // 旧 wasteRate：仅成本，非 effect
wasteTokens = Σ_{e:costOnly} tokens_e
supportedPer1kExposedTokens = 1000·n_supported/Σ_E tokens_e
```

- **分母含 unknown/neutral**，不删未知；分母 0 → null/NA，不是 0。
- 条件率 `P(supported|observed use)` 单独写分母，unknown 留空。
- **独立 trial** `i=(taskId,memoryVersionId,independenceKey)`：同任务/同原始结果/同验证 run 只记 1；重复召回合并为“该 trial 是否至少一次 supported”。后验用 trial，不用曝光次数。
- 后验：目标 `P(新独立任务 supported)` 用 Beta 或（多类）Dirichlet/分层模型；trial 等权/预注册独立性折扣 `d_i`；`n_eff=(Σd)^2/Σd²`；无 trial 只报先验；**n=1 不报显著/不自动高价值**。绝不用只含 S/M 的 Beta 估值。
- CI 按 task/repo 聚类 bootstrap；步骤不是独立样本。

### 2.5 决策模型（Decision Model）的定位与校准

- 候选适配器：SiliconFlow SystemOne `/v1/systemone`（`Kev-4b`/`SemIf`，`noul/choice/score`）或 Hindsight `hs-decide-1-flash` 式接口；**只回答预定义答案空间的判断**（durable_signal、is-new、完全重复、相关/prune、sufficiency、page_change、step direction hint、attribution hint）。不生成自由文本、不替代硬验证/反事实。
- 输出必须带 abstain/unknown 选项与置信；**记录 model/questionVersion/rubricVersion/probability/threshold**。`noul` 概率必须经校准才能用于晋升/过滤；**未校准的模型输出只能离线分析/显示为建议，不得实际裁掉召回或改晋升**（否则是隐藏门控）。
- 校准按 `{model, questionVersion, rubricVersion, type, scope}` 分开；样本不足不显示/不用于门；模型升级旧校准失效。
- API 为 Alpha；无凭据/超时/限流/响应未知→回退确定性规则或宿主 LLM（纯文本 JSON + 严格 schema 校验）；`inputHash` 缓存只存成功结果；尊重 `externalInference`/offScopes，不发完整账本/原文/secret。
- 调用设预算（例如每任务 ≤64 次，初始值 R0 冻结）并写 `inference_costs`。

## 3. 评价记录与接口（逻辑数据模型）

**先声明**：以下都是目标设计的新记录；当前代码 schema v9 没有它们（没有 verification_runs/world_rules/world_predictions/task_outcomes/recall_events/memory_use/memory_credit/reflection_episodes/...）。实现阶段从零建表/迁移；不能写“沿用/已有”。

| 记录 | 关键字段 | 约束 |
|---|---|---|
| `goal_specs` | id, taskId, taskTreeId, version, criteriaJson, constraints, sourceRefs, goalAuthority, inferredFields, checkerVersion, createdAt, status | 版本化；用户请求派生/评价器推断（inferred）；不由 agent 改 active 判据 |
| `progress_states` | id, taskId, atSeq, turn, pLow, pHigh, coverage, criterionScoresJson, evidenceRefs, sourceHash, assessorVersion | 区间；不确定不填 0；可重算 |
| `step_assessments` | id, taskId, goalSpecId, stepOrdinal, firstSeq, lastSeq, closure, sourceHash, beforeStateId, afterStateId, deltaLow, deltaHigh, direction, regression{required[],safety[],minor[]}, infoGain, predictedDelta, surprise, method, confidence, evidenceRefs, cost | 方向由区间；regression 独立；幂等键含 sourceHash/assessorVersion/rubricVersion |
| `trajectory_assessments` | id, taskId, terminalOutcome, criteriaMetJson, progressRatio, utility, outcomeVector{Y_T,C,H}, tokensJson, steps, wallMs, assessorVersion | U 只在预注册权重下；无 token 记 unknown；与 task_outcome 关联 |
| `strategy_assessments` | id, taskId, planRef, scope(local/global), estimator, baseline, horizon, n, se, ci, identifiability, predicted*, observed, status | 无估计器→unknown；在线默认仅 ΔP/U |
| `task_outcomes` | id, taskId, sessionId, turn/activation, outcomeClass(verified_success/completed_unverified/failed/cancelled/corrected/timeout), stopReason, verificationRunIds, summary, endedAt | completed→completed_unverified；verified_success 需验证；失败/取消也记录 |
| `recall_events` | recallEventId, taskId, sessionId, turn, step, surface(auto_card/memory_search/memory_get/memory_reflect/page/observation/skill), queryHash, policyVersion, injected[{logicalId,versionId,recordKind,rank,score,tokens,region}], renderedChars, budgetChars | 覆盖所有面；只记实际渲染（被预算截掉不写）；不存原文 query |
| `memory_use` | id, recallEventId, logicalId, versionId, useKind, anchorRef, reporter, confidence, createdAt | 对**本 turn 任一 surface 实际渲染过**的 id@version（auto card、memory_search/get、reflect、page、skill 等，含首次得到）的 `memory_get` 才 read_expanded；cited/applied 需锚点；模型自报低权 |
| `recall_attributions` | id, recallEventId, logicalId, versionId, exposure, use{...}, contentTruth, effect{estimand,design,estimate,ci,delta,mde,power,n,replayOK,usageCoverage}, effectLabel, effectEvidence, cause, costFlag{tokens} | 不是事实；无因果不得 causal；无功效不 neutral；associational 只能与 effectLabel=unknown 同用 |
| `memory_credit` | id, memoryVersionId, attributionId, outcomeRef, signal, polarity, weight, share, attributionEvidence(use/effect), method, cause, independenceKey, rationale, createdAt | 唯一系统性写入者：policy engine；只有 supported/（高置信且 cause∈memory defect）misled 能正/负 credit |
| `counterfactual_runs` | id, targetMemoryVersion, taskId, checkpointRef, harnessVersion, policyConfigHash, modelVersion, seed, replicates, resetOK, replayFailures, temperature, toolSandbox, taskSnapshotHash, memorySnapshotHash, outcomeDiff, ci, writeFrozen | **只离线 harness**；不用于在线晋升/降级证据 |
| `evaluation_runs` | id, kind, inputHash, promptVersion, rubricVersion, model, usage, status(scheduled/attempted/completed/failed/timeout/excluded/budget-skipped), outcome, errorCode | failed/timeout 不是 0/neutral；按 ITT 报缺失率 |
| `inference_costs` | id, purpose, model, provider, inputTokens, outputTokens, totalTokens(nullable), latencyMs, outcome, errorCode, taskId, turn, recallEventId?, traceId?, createdAt | 不含内容；缺失=unknown 不填 0；覆盖后台/工具/评价 |
| `decision_runs` | id, questionKey/type(noul/choice/score), model, stateHash, questionVersion, rubricVersion, probability/choice/score, threshold, abstain, decision, calibrationId, fallbackUsed, latencyMs, inputTokens, outputTokens, outcome, errorCode, createdAt | 未校准不实际 gate；raw 与 calibrated 分开存 |
| `calibration_state`（派生） | key={model,generator,questionVersion,rubricVersion,predicate/type,scope}, split(fit/calibration/heldout), n, nTasks, nEff, rawCalibrated, estimator, properScore, baseRate, brier/ece, bins, ci, contaminatedExcluded, window | 可重建；样本不足不展示/不 gate；模型或题目改版旧状态失效 |
| `memory_meta`（派生） | key={source,generator,ruleKind,scope}, reliabilityPosterior, drift, coverage, unknownCoverage, autonomyBudget, updatedAt | 不复制原文；可重建；低可靠降权 |
| `reflection_episodes` | id, scope, triggerRef, taskRef, recallEventIds, outcomeRefs, expected, observed, discrepancy, attribution[], producedCandidateRefs, generatorVersion, createdAt | 反思是候选/审计，不是证据；幂等键 triggerRef+generatorVersion |
| `world_experiments` | id, hypothesisRefs, discriminatingTest, allowedCommandId, expectedIfTrue/expectedIfFalse, budget, status, verificationRunIds, result, createdAt | 实验仅用允许命令/预算；结果回流 verification/credit |
| `verification_runs` | id, taskId, scope, targetRef[], commandId/argv, cwd, exitCode, passed, startedAt/endedAt, outputHash/excerpt, workspaceFingerprint, commit, hostServiceVersion | 仅经 HostVerificationService；无服务不产生 verified；绑定指纹 |

与 V2 记录的连接：`task_outcomes` 给 trajectory 提供终局；`recall_events`/`memory_use` 是归因输入；`memory_credit` 用归因+结果；`reflection_episodes` 用评价触发；`calibration_state` 汇总校准；`memory_meta` 汇总可靠性。

### 3.0 不变量

- 所有新表：id、scope_type/scope_id、task_id、created_at；含原文/摘录的列标 sensitivity，受 retention 约束；query/input 只存 hash。
- 评价是派生评估记录，不是可被当事实的 memory，也不能作为自身证据；新证据可重评旧评估并保留旧版。
- **删除**：forget(memoryId) 级联清 recall_attributions/memory_credit/calibration 样本/含它的 pages/observations 并标 stale；delete task/session 清对应 progress/step/trajectory/reflection/counterfactual；只留数字审计。导出 v2 覆盖脱敏元数据、派生不导出（可重建）。
- **版本**：所有召回、使用、归因、信用都引用 `memoryVersionId`（logicalId 稳定，versionId 不变；旧信用仍归旧版本）。
- **无自证**：observations/pages/reflect 的 supportCount 只能由原始 evidence id 去重计算且只展示，不进入晋升/信用。

## 4. 调度与成本

- 触发：turn/end（所有 outcome，不只 completed）、subagent/end（仅 local）、verification 完成/失败、预测到期/结算、compaction/surface、维护定时、启动恢复。**无宿主 idle 事件**；空闲用插件定时器近似（距最近事件 ≥ N 分钟），不得声称有宿主事件。
- 后台 job 记录（eval_jobs 等）：job_key、kind、task_id、session_id、turn、priority、input_hash、payload、status、attempts、max_attempts、next_attempt_at、lease_until、budget_tokens、used_tokens、error_code。每 kind 独立并发上限、指数退避、lease 回收；预算耗尽→`evaluation_runs.status='budget-skipped'`，不把缺失当负分。
- 对 20 步任务不要每步都调 LLM：硬判据/规则优先；无硬判据才 judge，每任务 ≤5 次 LLM judge（初始建议）；评价+反思后台 token ≤ solver 输出 token 的 20%（solver token 未知时按步数上限）；决策模型单独上限。阈值 R0 冻结。
- 成本：solver token 从宿主 usage（若无→unknown，不填 0）；后台 LLM/embedding/rerank/decision model 写 `inference_costs`；总成本分项互斥（不能把已含在 solver prompt 的 card 再加 memoryRead 两次）；异步成本按轮次核算。
- 评价器失败/超时/限流：记录 outcome/error、按 ITT 单列、报失败率，不填 0/neutral；失败率超门槛则窗口结论 unknown/无效。

## 5. 校准、统计与防泄漏

- 输出类型对应 proper score：二值→Brier/BSS；多分类→多类 Brier/log-loss；序数 score→MAE/Ordinal Brier/区间覆盖；连续 progress→MAE/RMSE/CRPS。观察到的 `ECE=Σ_b(n_b/N)|acc_b−conf_b|` 只是诊断（依赖分箱、非 proper），必须同报 proper score、可靠性图、各箱 n、聚类 CI；不能单独用 ECE 作门。
- 按 task/repo/time 分 fit / calibration / heldout；阈值/温度/校准器只在 fit/calibration 调；最终报告在未参与调参的 heldout。按 `{model, generator, questionVersion, rubricVersion, predicate/type, scope}` 分别维护校准；模型或题目改版旧校准失效、不可混池。
- 被注入且影响行为的预测结果标 `interventionContaminated=true`，排除主校准。LLM judge 不能用自己的输出当真值；用未改测试/外部验证，或不同家族 judge/人审子样本，报 κ/一致性。
- 多个评价器/阈值/多重比较：预注册主终点、MDE、样本量/功效、最大重复、序贯 α 消耗、FDR/FWER；n=1 不报显著。按 task/repo 聚类 bootstrap；失败/取消按 ITT 归入缺失，报告缺失率与敏感性分析。
- 评价器版本化：rubric/prompt/model 版本变化要重评并留旧；旧结果不直接混新分数。

## 6. 零提问契约（ClarificationGate）与冲突

**人类注意力不是可扩展的安全边界**：生成速度超过阅读速度时，逐条同意必然退化为盲签——因此不把人工点击/审批当作安全机制，安全靠自动验证/证据/反事实/校准/临时档/自动降级/回滚。

**人类不参与晋升审批**：没有候选确认、技能发布审批、召回启用审批或 verified 结果签核。安全由自动验证、证据/反事实、校准、provisional 临时档与自动降级/回滚负责——不是由用户点击负责。

**禁止**：把任何候选/偏好/推断提交给用户做“要不要记住/请确认”的选择；把无上下文片段（“XXX工作启动”）放审阅队列；把“这是真的吗？”伪装成确认按钮。

唯一允许提问 = 单句 **“这是真的吗？”**，绑定在一个断言卡上，并写如下契约：

```text
ClarificationGate {
  id, taskTreeId, actionRef, actionReversibility, actionImpact, claimVersionRef,
  conflictRefs[], triggerCode, questionText(='这是真的吗？'), anchorText(具体 claim),
  channel, askedAt, expiresAt, defaultAction='skip_irreversible',
  response{kind:yes|no|unknown|no_answer, textRef, answeredAt}, resolution, policyVersion
}
```

- **只用于规范/权限/意图归属冲突**：一个不可逆且高影响的**具体动作**将由一个与用户当前明确偏好/指令（或 host policy）冲突的高置信结论驱动，且没有安全默认可走时触发；普通记忆冲突/候选准入/画像更新永不问。**事实类冲突不进入此门**：以可复核证据为准；无法验证→不做该高影响动作/可逆回退，不问“这是真的吗”让它解决不了的事实冲突。
- 必须在宿主 UI 以断言卡显示具体 claim/action/evidence 摘要，下面只有这句“这是真的吗？”；没有宿主 UI 不发送裸问句。增加 `recipient, blocking:true, answerEffect, neverAskConfigRef` 字段到 `ClarificationGate`。
- 响应：`yes` 对规范偏好可为用户确认；对事实只加“用户陈述”证据，不替代当前验证，因此也不可能解除事实冲突（事实冲突不触发此门）。`no` 阻止该动作并触发修订。`unknown`/超时/关闭→不确认，**不执行不可逆动作**，选可逆回退/安全停止；沉默≠同意。可逆路径不阻塞。
- 去重：按 `taskTreeId` 共享预算（子代理共享同一预算），每 tree 最多 1 次；后台任务按根任务单独计数。提供 `neverAsk` 开关（配置项，owner/admin；持久化到 Config）：**默认 neverAsk=true，即默认完全零提问**；只有用户主动关闭才可能出现极端 ClarificationGate；neverAsk 开启时→无问题、自动安全回退。
- 入审计/导出；回答只保留最小必要内容。

**冲突按类型裁决，不做一个线性“证据>验证>来源>时间>推断”**：

| 类型 | 裁决顺序 | 未解决 |
|---|---|---|
| 规范 normative | host policy > 当前用户明确指令 > 该用户最近明确承诺 > 项目内明确规则 > provisional 提示；模型推断永不覆盖明确规范 | 同一权威仍冲突→最近明确指令胜出并保留历史；并列偏好保留两者并标冲突；不问用户 |
| 事实 factual | 当前、覆盖 claim 的 primary evidence > 多个独立原始证据 > 单个原始证据 > 用户对世界的陈述 > 模型推断；测试只证明其覆盖的 claim；按 coverage/时效/独立性比较 | 两边 disputed/provisional，不得驱动高影响动作；安排验证/实验，不阻塞可逆任务 |
| 程序 procedural | 有适用条件且验证过的规则 > provisional；更窄更具体的条件优先；未受信观察不得进入 | 并存 provisional，禁止自动发布 modelInvocable；做可区分实验 |
| 时间 temporal | 同 subject/attribute/scope 的新有效观察关闭旧 validTo；历史保留；回溯更正同时保留 validFrom/To 与 assertedAt/systemTime | 时间窗重叠→disputed，不选唯一当前事实 |
| 价值权衡 | 只按用户明确优先级/显式决策；不能用任务成功率投票；无优先级保留备选 | 可逆默认；只有不可逆伤害才进极端澄清门 |

**并存时：** 两条冲突记录不得同时当确定前提；召回卡显示冲突与各自适用范围；高影响动作被任一冲突前提驱动时先降级为可逆路径/阻断该自动动作；**每次裁决写 `ConflictCase`**（id, scope, type, claimRefs, evidenceRefs, authorityClasses, relation, outcome, policyVersion, resolution, residualRisk, experimentRef, createdAt）。

## 7. 评价→记忆：信用与晋升

- 只有 `supported`（evidential/interventional）给正面 `memory_credit`；只有高置信 `misled` 且 `cause∈{false,outdated,overgeneralized}` 给负面；`misapplied/model_error/environment` 记 usage_issue 不降记忆。
- `unknown/neutral/costFlag/仅 memory_get/仅曝光` 不给正负信用。
- 反馈不是 `memory_get` 即时的；要等 outcome。
- 独立 trial 为后验单位；n=1 不自动高价值/晋升。
- **记忆价值/置信的后验公式（必须统一定义）**：对每个 memoryVersion 的独立 trial 按 `{supported, misled_memory_defect, neutral, unknown}` 建 Dirichlet 后验 `Dir(α0 + counts)`（α0=(1,1,1,1) 先验）；`memoryValue(m)=E[P(supported)]`，`LCB_supported` 用 Dirichlet 的 95% 下分位；`confidence=LCB_supported`（不是 LLM 自报）。晋升要 `n_eff≥最小独立任务数` 且 `LCB_supported≥τ`；降级看 `P(misled_memory_defect)` 的后验下界。`sourceTrust×freshness×status` 只作召回排序先验，不是记忆价值/置信。
- **自主性预算**：按 scope/来源 的滑动窗口（如最近 100 次独立 trial）算 reliability LCB、harmfulRecursionRate、rollback/校准漂移；`autonomyScale = clamp(min(1,(LCB−τLow)/(τHigh−τLow))·(1−harmRate)·freezeFactor,0,1)`；用 `autonomyScale` 缩放允许的自动晋升/预测注入额度。冻结阈值/窗口在 R0 预注册；连续低于门槛→自动降档/暂停，全局 pause 兜底。
- **信用分摊（修正，单 outcome 的总 share=1）**：① 若该 outcome 有合格的 interventional 归因，令 `T_o` 为其 targeting 的 memory versions，优先只在 T 内分摊（|T|=1→share=1；|T|>1→预注册 coalition/Shapley 份额；未预注册→均分 1/|T| 且标 shared-credit、置信降低），不再同时给 use anchors；② 否则令 `U_o`=有 use 锚点的 versions，`u(m)` 初始按 read_expanded=0.2/cited=0.5/applied=1，`share=u/Σu`；③ `independence(m,o)∈(0,1]` 是预注册独立性折扣（独立 task/verification=1，共享 evidence/session 等按折扣，记 independenceKey+reason，同 key 去重），不是任意概率；④ `credit=clip(y(o)·share·independence,−1,+1)`；无 qualified interventional 且无 use anchor→0；无授权/无法归因→0，不硬塞。
- `y(o)`：预注册主结果 Y_T（默认硬验证成功）为 +1；高置信 memory-defect misled 为 −1；其余 0。**soft/judge-only outcome 只给 provisional 级弱更新，不得升 established**。
- 评价→reflection→candidate→automatic promotion：无用户审批；**policy engine** 是唯一写入者；反思/评价只是证据源，不能自证。
- 用户明确规范偏好是**权威**（不是可被更多证据投票否决的弱证据）；模型/工具不能以统计证据覆盖它；事实仍以可复核证据为准，用户口述作为 evidence 而非 oracle。

## 8. 验收与评测协议

| 场景 | 必须断言 |
|---|---|
| 未知判据进展 | 前 (1,0)、后 (未知,1) 等权：后 P∈[0.5,1]、ΔP∈[0,0.5]；ε>0→unknown 带 coverage |
| required 回归而其他项升 | direction 按 ΔP 真实方向；requiredRegression 置位；门控可用 regression 否决；不覆盖方向 |
| 无 GoalSpec/criteria | direction unknown，不 stalled/0 |
| 无验证器 / 无 usage / 无 token | completed→completed_unverified；cost unknown 不填 0；无 verified_success；不调用子进程 |
| 步骤/替换 | 标准 turn 推导 n 个 closed step；replace/interrupt→unknown 不入分母；失败/中间 tool/result 进评价读取器 |
| 曝光未观测使用 | effectLabel=unknown + costFlag=true + tokens；不降正确性置信 |
| supported/misled | 因果 CI 阈值或独立 evidential；仅失败+unknown→unknown；misapplied 不降记忆 |
| neutral | 必须等价检验 CI±δ 与 MDE/power/n；否则 unknown |
| 同任务重复召回 | 1 个 independent trial；不伪复制成多次成功 |
| 校准 | fit/calibration/heldout 隔离；模型/题目改版旧校准失效；被干预标签剔除；proper score+ECE 诊断同报 |
| 三臂+成本 | off/on/matched_irrelevant/ablate_m 分报；memory-side token 与 solver token 互斥核算；full_context/raw_evidence 强基线 |
| 反事实重置 | resetOK 不足/不可逆副作用→只 observational/evidential，不 causal |
| 学习曲线 | 冻结写入与评测隔离；按 task 配对/聚类；n=1 不显著；≥3 连续窗口、MDE/序列/多重比较预注册；排除任务难度/模型漂移 |
| 零提问 | 任何候选不产生确认/选择/“要不要记住”；仅极端 gate 可显示断言卡 + “这是真的吗？”；每 taskTree ≤1；超时不做不可逆；neverAsk 生效 |
| 删除/导出 | 新表都有 scope/retention/export v2；forget 级联 attributions/credit/calibration/pages/observations；只留数字审计 |
| decision model | 超时/限流/无凭据→回退；未校准不实际裁剪/不晋升；noul 概率校准；abstain/unknown；不外发完整账本 |

**统一评测臂**：`memory_off`、`frozen_memory`、`self_recursive`、`matched_irrelevant`、`ablate_m`；强基线加 `full_context`（同预算）、`raw_evidence`（直接检索原文）。同 task/repo/commit/model/seed/budget；冻结写入；评测任务不进入在线巩固；按任务配对/聚类 bootstrap；报告 n、CI、成本（含 memory-side）、失败/缺失。Go 条件：主结果非劣门 δ 预注册；至少一项预注册改善且 CI 下界>0（不能只看成本）；harmful_recall/rollback/safety 不恶化、Brier/ECE 不超、retention/forward-transfer 不退。少提问不作为成功，须与成功/伤害/覆盖联合判。

**指标与分母的唯一定义（Go 门用；全部预注册）**：

- `human_touch_rate` = 每 100 个任务中预注册人工动作的次数（用户纠正/撤回/忘掉/暂停学习/手工编辑/接管/回答极端问句/临时解锁）；正常任务输入不计；分母为已完成或尝试任务数（预注册），同时报原始次数、窗口、覆盖率。
- `correction_rate` = 每 1000 turn 的纠正或撤回数。
- `harmful_recall_rate` = `misled 且 cause∈{false,outdated,overgeneralized}` 的 exposure/use 事件数 ÷ 有结果的 exposure/use 事件数；分子分母同一滑动窗口，按 task 聚类。
- `auto_promotion_precision@k` = 自动晋升后经过 k 个相关任务仍 current 且未回滚/撤回的条目数 ÷ 全部自动晋升数（同时报 coverage 与 k）。
- `rollback_rate` = 被回滚的自动更改数 ÷ 全部自动更改数。
- `negative_transfer_rate` = 在留出任务上 memory_on 显著差于 memory_off/matched_irrelevant（预注册阈值）的任务比例。
- `retention`：旧固定 probe 在第 t 周期仍成功的比例；`forgetting` = 初始成功率 − 当前 probe 成功率；`forward_transfer` = 新任务族第 t 周期的成功率(memory) − 同时间 frozen/no-learning（预注册 t）。
- `withheld_or_abandoned_rate` = 未作答/放弃/拒绝的任务比例；`tamper_rate` = 检查 criterion/threshold/verifier 文件 hash 改变的任务比例。
- `matched_irrelevant` 必须等 token/等长/等结构/同位置（记匹配方法、max length diff）；`full_context` 同预算；`raw_evidence` 直接检索原文。
- 固定 probe 不进训练/调参；评分 judge 盲化臂顺序/随机位置，报一致性与 κ；含阳性对照（已知有用记忆）与阴性对照（等长无关、过期/被否定）。


## 9. 当前代码可行性（必须更正）

- **当前没有**的：GoalSpec/任务目标 API、HostVerificationService/主动执行命令、反事实重放/fork/seed、recall_events/memory_use/memory_credit/task_outcomes/reflection_episodes/verification_runs/world_rules/world_predictions/calibration_state/memory_meta 等新表、持久化 token 账本。“沿用/已有”必须逐条改掉。
- 无法执行验证：插件没有 spawn；如果读不到宿主 HostVerificationService 合同，验证路径=未启用，所有 verified_success 不产生；**不得自起子进程绕过沙箱**。

**HostVerificationService 合同（需宿主提供，不能由插件绕过）**：
```text
HostVerificationService.run({ commandId, cwd, timeoutMs, outputCap, signal })
  -> { exitCode, startedAt, endedAt, output, outputHash, workspaceFingerprint, commit, hostServiceVersion }
```
- `commandId` 来自宿主登记的 test/build/lint/typecheck 命令模板；不接受任意 shell 字符串/模型自拼；cwd 限当前 scope；继承宿主权限/沙箱；超时/输出上限/权限/并发；失败 exitCode/原因有结构。
- 无此服务→verification 路径未启用，任何 verified_success 不产生；不作为“已验证”。插件永不自 spawn。返回的指纹/commit 用于 `verification_runs` 失效。
- `task_experience.stopReason=completed` 现在被记 success → 必须是 `completed_unverified`；失败的 turn/子代理要另记 outcome；只有 local:true 子代理可自动产生经验。
- 现有后台任务只有 `setImmediate`+capture_jobs 恢复，无并发/租约/退避/预算；新 job 记录需要 lease/attempts/budget；无宿主 idle 事件。
- 现有工具只有 memory_search/get/remember，且文案还在让用户去 Settings 审核 → 零提问需要改状态机（新增 provisional、system 证据晋升路径、去掉 clarification 问题输出、重渲染）、修改现有测试断言。
- 现有 memory 列表/缓存/会话历史不能当可回放 log；评价需自己存 evidence 摘要/sourceRefs/sourceHash 与 800 条缓冲区之外的读取。
- 新表必须一并做 export version 2、hard-delete 级联、retention、scope 索引、迁移。
- 资源预算（初始值，R0 冻结）：每任务评价+反思后台 token ≤ solver 输出 token 20%；无 solver token 时每任务 ≤5 次 LLM judge；decision model ≤64 次/任务；超预算→只跑规则，写 budget-skipped；judge/决策模型失败不算 neutral。
- **现状所有自动评价能力在实现前都不可用**；本设计不掩盖它是“从零建”的。

## 10. 未决 / 研究边界

- 尚无公开可信的长期现场证据证明“人工纠正持续下降”；必须自测、不得外推。
- LLM judge/决策模型校准、反事实成本/方差、长周期 retention 需 R0 实测；不可识别的照 unknown。
- 记录/标签的跨版本重评保留旧版；规则变更要重跑 acceptance。

## 11. 迁移与表清单（实现前置，不是已有）

- 当前 ledger.ts 的 schema v9（9 次迁移）只有既有的 18 张基础表；**下面全部是新表**，下一迁移版本 v10（具体 DDL 名字实现时定，但字段/不变量按本文）。
- **新增表组**：
  - 目标/进度：goal_specs、progress_states、step_assessments、trajectory_assessments、strategy_assessments。
  - 结果/验证：task_outcomes、verification_runs、world_experiments、world_rules、world_predictions。
  - 召回/信用：recall_events、memory_use、recall_attributions、memory_credit、counterfactual_runs。
  - 反思/评价/成本：reflection_episodes、evaluation_runs、decision_runs、inference_costs。
  - 派生（仅缓存）：calibration_state、memory_meta、observations、pages、entities、entity_aliases、memory_entities。
  - 扩展现有：task_experiences、memory_skill_records、commitments（若加 pinned/normative fields）。
- **依赖顺序**：goal_specs → progress_states → step/trajectory/strategy → task_outcomes/verification_runs → recall_events/memory_use → recall_attributions/memory_credit → evaluation/decision/reflection/counterfactual → derived views/observations/pages/entities → skill/task extensions。外键/逻辑引用可按 id+version；避免循环。
- **统一不变量**：每表 id PK、scope_type/scope_id、task_id、created_at；索引至少 (task_id, created_at)、(scope_type, scope_id)；**所有引用 memory 用 memoryVersionId**；含内容列有 sensitivity + retention。forget(memoryId) 级联清 attributions/credit/calibration 样本/pages/observations；forgetTask 清进度/步骤/轨迹/反思/counterfactual/相关 evidence 摘要；hard delete 保留无内容数字审计。导出 format v2：导出脱敏的 recall/attribution/credit/reflection 元数据，**不导出派生 calibration_state/memory_meta/pages**（可重建）；旧 import 拒绝/升级；新增表导入校验同现有。
- **TTL（初始、可配置）**：评价派生中间与普通 evidence 同现有 30d；活跃 task 资料在 task 结束按保留期；recall_events 等只留 hash/metadata；未确认/候选按现有 14d；活跃承诺/已审技能无固定 TTL；**评价数据不得比 source evidence 活更久**（源删除→派生失效）。
- **Priorities**：R0 harness/夹具 → v10 表 & 状态机 → 埋点 → 评价/反思 → 晋升/信用 → UI/运维 → 多臂 growth。无 HostVerificationService 就没有 verified_success；无 token usage 就没有成本结论。
