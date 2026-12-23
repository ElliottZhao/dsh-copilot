# 第一轮设计审计：过程评价的数学、归因与评测口径

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 日期：2026-12-22；角色：评测方法与数学校对（polish-r1-math）
- 范围：只审定义、公式、推理、度量和实验纪律；只新增本文件，不改设计文档、不写实现。
- 受审：[agent-process-evaluation-design.md](../design/agent-process-evaluation-design.md)（下称“评价设计”）、[memory-self-recursive-improvement.md](../design/memory-self-recursive-improvement.md)（“V2”）、[agent-process-evaluation.md](agent-process-evaluation.md)（“过程调研”）；旁证 ADR-0013、decision-models-systemone.md、GLOSSARY.md。

## 0. 总裁定

方向正确：分开 GoalSpec/进度 P/有符号 ΔP/效用/策略价值/召回归因；未知不当 0、曝光≠使用、未校准 LLM 分不得充当事实或价值。但按现稿还不能自洽计算，也不能支撑因果措辞。以下 7 个 P0 必须先修，每条给出可替换定义或文本。

1. **P/ΔP 有未知判据或必需检查回归时无唯一真值**：加权式未说明未知怎么进入；line 85 的“默认判 farther”与 ΔP 符号规则冲突。
2. **因果估计量错位**：do(use m) 不是把 m 放进/拿出 card；with/without 识别的是可得性/注入效应。evidenceLevel: exposed|used|causal 没有 evidential 位置。
3. **回报与塑形重复计分，且把单条 U(τ) 当全局价值**：中间用 γP(s_{t+1})−P(s_t)、终局又令 r_T=U，不等于规范回报；G_t 是样本回报，不是因果信用；U(τ)、V^π(s_0)、策略分布上的 J(π) 是三个量。
4. **wasted 把证据缺席当事实**：无 memory_get/引用≠未使用。misled/neutral 也有“结果差=记忆害的”“不显著=无效果”的跳跃。
5. **分母与 Beta 没有定义目标量**：按曝光事件计数会把同任务重复召回伪复制；Beta(α0+supportedWeighted, β0+misledWeighted) 忽略 neutral/wasted/unknown，估的是 P(S|S 或 M)，不是 P(S|exposure) 或 P(S|use)，且重复召回不独立。
6. **校准/统计不可执行**：Brier/ECE 未按输出类型定义；校准集、评测集、阈值选择、聚类、功效/多重比较、删失/缺失都缺硬规则。
7. **反事实可复现性被高估，抗游戏不够**：同 commit/seed/预算不保证重置仓库外状态、LLM 随机性与副作用；测试通过≠没改测试；少提问≠任务变好。

## 1. P0：必须先修

### P0-1 P、ΔP、回归与阈值：用区间，回归不改写方向

**位置**：评价设计 §1.2–1.3（:49-85）、§5（:260-266）、验收 :315-316；ADR-0013 :15-16。

**问题**
- 权重未规定 w_i≥0、W=Σw_i>0；:63 说未知不填 0、给区间，但 :56/:71 的 P/ΔP 是单点。例：两个等权判据，前态 (1,0) 得 P=0.5；后态第一项未知、第二项=1。未知当 0 得 ΔP=0；删未知重归一得 ΔP=+0.5；两者都编造方向。正确是后态 P∈[0.5,1]、ΔP∈[0,0.5]，ε>0 时只能 unknown。
- :85 说 required 检查回归“默认判 farther”，但 :71-75 方向完全由 ΔP、ε 决定；其他判据增益使 ΔP>ε 时标签互斥。一个量不能同时由加权差和未形式化的默认覆盖定义。
- ε=max(ε_floor,z·σ_measurement) 未说明 σ 是哪个统计量、z 取值、是否控制逐步查看、是否同一评估器版本；每步按名义 95% 判方向会膨胀假 closer/farther。
- progressRatio 在 P0=1 无定义；有未知时单点比值夸大精度；换 GoalSpec/检查器后直接比前后 P 会把“尺子变了”当进度。

**改正定义（替换 §1.2–1.3）**

固定 GoalSpec 版本 g、检查器/评估配置 v。判据 i∈I(g)，w_i≥0，W=Σw_i>0，R(g) 为 required。每状态给区间 [l_i(s),u_i(s)]⊆[0,1]：硬检查通过=1、失败=0、未执行/无证据=[0,1]；软评分为测量区间。未知不当 0，不把未知项删掉再重归一。

    P⁻(s)=Σ_i w_i l_i(s)/W，  P⁺(s)=Σ_i w_i u_i(s)/W
    coverage(s)=Σ_{有证据 i} w_i/W

仅全部判据已测（或预注册估计模型给出点估计）才报点 P，否则报区间+coverage。相邻状态同一 g、v、权重下：

    L_t=P⁻(s_t)−P⁺(s_{t−1})，U_t=P⁺(s_t)−P⁻(s_{t−1})
    ε_t=max(ε_floor, z_(1−α_t)·SE_pair(ΔP_t))
    advanced  ⇔ L_t>+ε_t
    regressed ⇔ U_t<−ε_t
    stalled   ⇔ [L_t,U_t]⊆[−ε_t,+ε_t] 且 coverage 达预注册下限
    其余 → unknown

- SE_pair 是同一测量配置下配对差标准误，含共享判据相关与 judge 方差，不是原始分数标准差；α_t 由 R0 预注册的序列检验/同时置信带决定；不能看结果再调 ε_floor 或 α。覆盖率低时即使区间落在等价带内，也须标 unknown 或另报“已测目标无变化、coverage=x”。
- **回归独立于方向**：requiredRegression_t={i∈R: pass_i(s_{t−1})=1 且 pass_i(s_t)=0}，记 regression 标志与 severity=minor|required|safety、逐项 refs。direction 永远只按上式；若要否决，用独立的 hardGatePassed=false 参与晋升/展示，不得改 ΔP 符号。建议把 :85 改为：“发生 requiredRegression 时保留真实 ΔP 方向并置 regression 标志；策略/晋升决策同时检查 direction 与 regression，不得用加权增益抵消硬约束回归。”
- 换目标、判据、权重、检查器或 judge 版本必须新建 GoalSpec/评价版本；要追踪换尺后的变化，须用同一新版重算前后两态并单列 methodChange=true，旧版保留；新旧版本不混算 ΔP。
- progressRatio 仅在 coverage 完整且 P0<1 时： (P_T−P0)/(1−P0)；有未知给区间并附 coverage 或 null；P0=1 返回不适用。ΔP 与最终收敛比是两种量。P 是描述性汇总，多目标/硬约束另报逐项向量与 veto，不作为唯一奖励或晋升门。

**可替换文本**

> 状态进度是同一 GoalSpec/检查器版本下的区间 [P⁻,P⁺] 与覆盖率，不是单一真值。方向按区间差与同时置信阈值：整段差区间在 +ε 之上才 advanced，在 −ε 之下才 regressed，整段落在 [−ε,+ε] 且覆盖达标才 stalled，否则 unknown。required 回归另记 regression 标志，不重写方向。

**顺手校正 AgentBoard**：:84 的 r_t=max f(s_i,g) 只适连续匹配；子目标版为 q_t=(1/K)Σ_k f(s_t,g_k)，r_t=max_{j≤t}q_j（过程调研 :53-72）。r_t 仅用于对齐，不替代原始 P/ΔP，不是即时步骤贡献。

### P0-2 因果估计量：可得性/注入效应 ≠ do(use)；evidenceLevel 拆分

**位置**：评价设计 :132-138、:153-154、:161-183、:219-223、:317-322；ADR-0013 :18-19；V2 :193-195。

**问题**
- :170 把 ATE(m) 写成 E[Y|do(use m)]−E[Y|do(not use m)]，但 :173 的配对干预是 card 包含 m vs 不含 m/替换占位/无关记忆。后者改变的是是否**提供/注入**，不是帮助模型是否使用；模型可在含 m 时不使用、不含 m 时靠参数成功；do(use m) 也不能直接对 LLM 施加。用 use 命名注入效应，会把 ITT 可得性效应冒充使用效应。
- :138 的 evidenceLevel: exposed|used|causal 与 :153 的 evidential、:179/:219 的 observational/judge 不在同一枚举：独立验证为真+使用链+成功没有 evidenceLevel 可填；used 不是证据等级，只是过程变量。
- :163-165 的 Layer 0（记忆让跑测试，后来通过且 ΔP>0）只证明内容真/动作在后，不证明没有该记忆就不会发生。真内容可能锚定/分心；假内容可因巧合伴随成功。内容真假与结果效应必须分开。

**改正定义**

对召回事件 e 中记忆 m、任务 i，令 Z_em∈{0,1} 为 m 是否放入固定槽位（注入/可得性），Y 为预注册结果：

    τ_inclusion(m)=E[Y|do(Z_m=1),其余上下文/预算固定]−E[Y|do(Z_m=0)]
    τ_matched(m)=E[Y|do(含 m 且等长)]−E[Y|do(等长占位/无关记忆)]
    τ_use(m)=仅在可操纵使用/工具变量且排除假设成立时的受控使用效应；默认不可识别，不报作因果

- with/without 重放默认估 τ_inclusion，可加等长占位再估 τ_matched；不叫“使用效应”。随机实验首选**按分配的 ITT**；非依从只能用 IV/LATE 并写 exclusion 等假设，不可识别时 unknown。
- 因果等级只能由识别 τ_inclusion（或受限 τ_use）的设计支持；无干预只可 evidential/associational，不写 cause。do(use) 公式若保留只放在“受控使用效应（默认不识别）”小节，不能作 with/without 标题。
- 拆字段：useEvidence=none_observed|read_expanded|cited|applied（附 refs/置信/方法）与 effectEvidence=none|associational|evidential|interventional；method=verifier|evidential_check|paired_ablation|cluster_randomized|observational|judge。evidenceLevel 停用或重命名，防一个枚举混装三种概念。
- 内容真值单列 contentTruth=verified_true|verified_false|contested|unverified；不决定 supported/misled。真假与效应可交叉：真但 neutral/misled（干扰）、假但未采用/unknown。

**可替换文本**

> with/without memory 卡重放识别记忆可得性（注入）效应，不是受控使用效应。supported/misled 的因果证据必须标明估计量、干预、对照和假设；只有关联、独立验证或时序使用链时标 evidential/associational，不标 causal。仅当可操纵使用并可隔离效应时报告使用效应。

### P0-3 U、return、局部优势、全局价值与 potential shaping：禁止重复计分

**位置**：评价设计 :87-124（尤其 :92-104、:117-124）、:239；过程调研 :105-117、:139-157、:192-248。

1. **U 的两个式子不能并列为“或”**：success−λcC−λhH 与 P_T−λcC−λhH 主结果不同，跨任务不可比。先预注册主结果 Y_T（默认二值可执行成功；P_T 为次级连续指标，或明确单独以 P_T 为唯一主结果并说明任务）。成本归一 C̃=C/B_task，B_task 先固定；超支不得悄悄截到 1。只有 λ、伤害量纲、可补偿性预先约定才报标量 U=Y_T−λcC̃−λhH；否则报 (Y,C,H)/Pareto。硬安全/不可逆伤害不得被“成功−λH”抵消，应保留硬约束/veto。
2. **G_t 是实现 return-to-go，不是因果信用**：选唯一分解，例如

    r_t^0=−λc c_t（t<T，若成本逐步计入；终局 U 已含总成本则此处 0）
    r_T^0=Y_T−λh H(τ)，  G_t^0=Σ_{k=t}^T γ^{k−t} r_k^0

若终局 U 已含全部成本，也可等价地 r_t=0(t<T)、r_T=U、G_t=γ^{T−t}U；两种只能选一种。G_t 是单轨迹样本回报，不是 E、advantage 或“这条记忆导致成功”。
3. **Potential shaping 原式不成立**：r_t=γP(s_{t+1})−P(s_t) 单独不是规范 shaping；再把 U 当 r_T，在 γ=1 时 return 变成 U+P_T−P(s_t)，把终局已含的 P_T 再加一遍。规范写法是

    r_t^shape=r_t^0+γΦ(s_{t+1})−Φ(s_t)，Φ(s_{T+1})=0（终局吸收态）

终步也含 shaping 项；取 Φ=P 时 G_t^shape=G_t^0−P(s_t)（P 固定、无未知/跨目标变化），只保持策略排序。故策略价值只看未塑形 U(τ)；ΔP 是诊断/过程量，不是默认 reward。不做策略优化时不要把 ΔP 塞进 return。
4. **全局策略价值不是一条轨迹 U，也不是校准**：J_t(π)=E_{i~D_eval,seed,model,env}[U(τ_i)|π,记忆快照 h_t] 是任务分布上的期望；V^π(s_0) 是给定初态的期望；U(τ) 是一个样本；成功概率校准是预测器性质，不是策略价值（:118 并列三者为层级错误）。报告任务分布、模型/预算、记忆快照、区间。单条成功不说明全局策略积极。
5. **局部优势要带 baseline/策略**：A^π(s,a)=Q^π(s,a)−V^π(s) 只在 π、状态表示（含记忆快照/模型/工具状态）、horizon 固定时有定义；Q 绝对值不可跨状态比（过程调研 :155-157）；在策略自己动作分布下 E_{a~π}A=0。无可靠 critic 时观测 ΔP 只是进度；从 s 继续蒙特卡洛只估该续写策略 Q，不是另一个记忆动作的反事实，不自动是因果信用。

**方法边界表（可放入 §1.4）**

| 方法 | 定义/条件 | 能声称 | 不能声称 |
|---|---|---|---|
| MC | Q^π(s,a)=E_π[G_t|s,a]，同策略续写 N 条取均值，报 N/方差/CI | 该续写策略预测回报 | 实际动作因果贡献；反事实动作（除非强制干预并重置） |
| TD/GAE | δ_t=r_t+γV(s_{t+1})−V(s_t)，A^GAE=Σ(γλ)^lδ_{t+l}；真终止 V(s_T)=0，预算截断要 bootstrap 并标 censor；λ<1 依赖 critic，λ=1 退化为 MC | 给定 V 的偏差-方差折中；训练/排序特征需校准 | 无可靠 critic 当事实；截断终点当吸收态；单个 δ 当因果 |
| PAV | 原论文用 prover 策略 μ 的 A^μ(s,a)=Q^μ(s,a)−V^μ(s)；仅**动态确定**且 γ=1 时 Q^μ(s,a)=V^μ(s_{t+1})，realized V^μ(s_{t+1})−V^μ(s_t) 才是带噪观测；随机转移须 E[V(s′)|s,a] | μ 评估下的期望进展（记 μ/版本） | 真值/因果；把 LLM logit 当成功概率；未校准 PAV 写入 value.estimate |
| MemQ | provenance DAG 上 per-memory Q 的 eligibility 传播，权重 (γλ)^d，逐路径累加+归一/clip；边是“创建/检索过”的曝光来源，R_j 须是任务结果 reward | 离线/后台 Q 学习启发式、排序先验 | 使用/因果；exposure Q 当信用降级 active；不归一/clip 的 DAG 信用 |
| Shapley | φ_i(v)=Σ_{S⊆N\{i}} |S|!(n−|S|−1)!/n!·[v(S∪{i})−v(S)]，Σφ_i=v(N)−v(∅)；v(S) 是预注册联盟干预结果，token 匹配/占位；精确指数，MC 报方差 | 给定 v/干预分布下的合作分摊，可离线多条记忆分摊 | 每条边际=真实因果；与单条 ATE 等同（交互会不同）；默认在线计算 |

**替换文本**：G_t 仅是实现 return-to-go；因果信用只能来自干预设计；ΔP 只作诊断/塑形势能，须按 r^0+γΦ(s′)−Φ(s) 加入并在终局归零，策略效用只用未塑形 U(τ)；U(τ)、J(π)、V^π(s_0)、校准值不得混写。

### P0-4 召回归因：wasted 不是效果标签；neutral 需等价证据

**位置**：评价设计 :132-138、:142-157、:167-183、:192-205、:317-321；GLOSSARY :44-47。

**问题**
- :144/:152 规则“曝光且没有使用证据→wasted”与同段“无法判断是否用过则 unknown”冲突。更根本：card 已进入 prompt，模型可不调 memory_get、不引用却使用其中信息；无 memory_get/引用只产生**未观察到使用**，不能证明未使用。把它叫 wasted 并据此降权，会系统性惩罚被静默内化的好记忆（Goodhart）。
- :148/:154 用 |effect|≤ε 判 neutral 是把“不显著”当“无效果”；样本不足 CI 很宽仍跨 0 时必须 unknown。:154 misled 需有可识别负效应；仅失败/仅验证否定不等于记忆害了任务。反过来，随机干预显示负效应时即使无显式 memory_get，也可能是上下文干扰/负迁移。
- :153 的 evidential 路径无独立字段，与 evidenceLevel 不一致；used 与 effect 被一个五类枚举混装。

**建议记录（替换 §2.1–2.2）**

    RecallAttribution {
      recallEventId, memoryId, memoryVersion, taskId, stepRef,
      exposure:{shown:true, slot, rank, tokens, queryHash, policyVersion},
      use:{level:none_observed|read_expanded|cited|applied, refs[], confidence, judge},
      contentTruth:verified_true|verified_false|contested|unverified,
      effect:{estimand:inclusion|matched|use|none,
              design:paired_ablation|randomized|observational|none,
              estimate, ci95, deltaMargin, mde, nTasks, nReplicates, resetOK, writeFrozen},
      effectLabel:supported|misled|neutral|unknown,
      effectEvidence:none|associational|evidential|interventional,
      costFlag:{exposedWithoutObservedUse:bool, tokens}
    }

δ 是预注册的最小实践效应，不是 P 的测量误差 ε。

| 观察 | effectLabel / 说明 |
|---|---|
| 未曝光 | 不建归因，不进分母 |
| 曝光但 use=none_observed，无强证据 | **unknown**；另记 costFlag=true 与 tokens。成本可计，不得声称未使用/无效果，暂不作负价值或降级依据 |
| 因果设计 CI 下界>+δ（预注册结果） | supported，interventional；不要求显式 memory_get（可静默有益） |
| 内容独立验证真 + applied/可核对使用链 + 独立验证正向步骤/结果（无干预） | supported，**evidential**（不是 causal） |
| 因果设计 CI 上界<−δ；或 contentTruth=verified_false 且 applied 被实质依赖并产生验证负向后果 | misled；前者 interventional，后者 evidential；仅失败+unknown use → unknown |
| 观察到使用 + 有足够功效的等价检验 CI 全落在 [−δ,+δ]（MDE 可排除 δ） | neutral；须报 δ、power/MDE、n；不是 p>0.05 |
| CI 跨 ±δ、样本不足、不能重置/识别 | unknown；不得当 neutral/supported/misled |

- 若保留五类名字，把 wasted 定义为**成本状态** wasted_observed=exposed∧no_observed_use，此时 effectLabel=unknown；不得混入 supported/misled/neutral 的效果分母解释成影响类别。UI 写“已占上下文、未见使用（效果未知）”。wasteTokens 仅实际渲染 token；“机会成本”只有在替换/随机化实验中测到再报。
- 无观测使用时，强因果负效应仍可标 misled（标明机制可能为干扰）；否则 unknown。neutral 必须等价检验；无功效信息只能 unknown。

**替换文本**：“wasted 只表示已花上下文成本且未观察到使用/引用，不表示未使用或有害；效果为 unknown。supported/misled 的因果等级来自可识别干预；无干预但真假、采用链、验证结果均独立可核时最高 evidential。neutral 须有足够等价证据，否则 unknown。”

### P0-5 分母、独立单位与后验：重复曝光不是独立成功

**位置**：评价设计 :194-205、:227-240；V2 :194-196、:236-240。

**问题**
- supportRate=supported/exposed 等未定义单位（一次注入？(task,memory)？独立结果？）。同一任务 10 次召回只对应一个任务结果，不能成为 10 个独立成功；按曝光计会让长任务/高频卡主导并让 CI 过窄。
- Beta(α0+supportedWeighted, β0+misledWeighted) 只在每次是独立 Bernoulli“S 或 M”时成立；它排除 neutral/unknown/wasted，目标量是 P(S|被视为 S 或 M)，不是 P(S|exposure) 或 P(S|use)。supportedWeighted 未定义；共享任务结果/版本重复违反 i.i.d.；无 S/M 时后验退化为先验却被当证据。
- contextEfficiency=supported/(exposed tokens) 混事件数与 token 数，受卡长度与 unknown 影响；不得作记忆好坏单一效率。三个 rate 分母相同但分类未覆盖 unknown/neutral，会被误读为概率分解。

**改正定义**

1. 曝光事件单位 e=(taskId,recallEventId,memoryId)（同一召回中重复渲染只一），用于描述率；CI 按 taskId 聚类（必要时 repo 两层）bootstrap，不按 step/事件当 i.i.d.。
2. 独立证据/信用单位 i=(taskId,memoryVersion,independenceKey)：同任务/同原始结果/同验证 run 只一个 trial；重复召回合并为“该 trial 是否至少一次 S”。价值/晋升后验以 trial 为单位，不以曝光次数。

    N_E=|E|
    supportRate_E=n_supported/N_E        // 分母含 neutral/misled/unknown
    misledRate_E=n_misled/N_E
    neutralRate_E=n_neutral/N_E
    unknownRate_E=n_unknown/N_E
    coverageEffect=(n_supported+n_misled+n_neutral)/N_E
    observedUseRate=n_use_observed/N_E
    wasteRate_E=n_costOnly/N_E           // 成本口径，不是效果
    wasteTokens=Σ_{e:costOnly} tokens_e
    supportedPer1kExposedTokens=1000·n_supported/Σ_{e∈E} tokens_e

条件率 P(supported|observed use) 另写分母 n_use_observed，unknown 留空；所有“未观察/未知”显式报告，不从分母删。分母 0 返回 null/NA，不是 0。

后验建议（任选并在 policyVersion 冻结）：
- 目标“新独立任务中该记忆被 supported 的概率”：每独立 trial s_i∈{0,1}（supported=1；其余进入分母，或对 unknown 用部分识别区间），Beta(α0+Σd_i s_i, β0+Σd_i(1−s_i))；d_i 是预注册独立性折扣（非事后 judge 置信度），报 n_eff=(Σd)^2/Σd²；无 trial 只报先验。用未加权 Beta 须 trial 等权且独立。
- 目标多分类 (S,M,N,U)：Dirichlet(α0+counts) 或分层多分类 logistic（任务/仓库随机效应）；分别报告 P(S)、P(S)/(P(S)+P(M))，不能把 unknown 悄悄丢出。
- 重复测量用任务/仓库 cluster bootstrap、Beta-binomial 或分层模型。晋升只用独立 trial 下界且要求最小独立任务数；不能 n=1 “100% supported”自动高价值；全 unknown 保持 provisional/不奖励，不当成功。

**替换 §2.4**：用 N_E、各分母、coverage/unknown、tokens、独立 trial 的 n_eff；删无目标的 supportedWeighted 与只含 S/M 的 Beta；contextEfficiency 改名 supportedPer1kExposedTokens 并注明不能单独决定价值。

### P0-6 校准、Brier/ECE、参照与防泄漏

**位置**：评价设计 :187-189、:258-266；过程调研 :125-133；V2 :202-208、:235、:240。

- **输出类型不同，评分规则不同**：二值（noul/成功预测）用 Brier=(1/N)Σ(p_i−y_i)^2，Brier Skill Score=1−Brier/Brier_base（基率用同一 heldout 集，不用训练基率）；多分类 choice 用多分类 Brier/log-loss 与逐类/top-label 校准，不套二分类 ECE；score 是序数，单点等级用 MAE/误差分布/区间覆盖（有分布时 Ordinal Brier/RPS），不把单点 score 硬叫 Brier/ECE。连续 progress 用 MAE/RMSE/CRPS 与区间覆盖；进度区间需相配的 proper score。ECE=Σ_b(n_b/N)|acc_b−conf_b| 只是分箱诊断，非 proper、依赖分箱；必须同报 Brier/log-loss 或对应 proper score、可靠性图、各箱 n、聚类 bootstrap CI，不以 ECE 单独作门。
- **校准与阈值数据分离**：按 task/repo/time 分组 fit/calibration/heldout；温度/Platt/等渗与模型选择只在 fit/calibration 做；最终报告在未参与任何调参的 heldout。按 {model,generator,questionVersion,rubricVersion,predicate/type,scope} 分别建 calibration_state；模型/题目/提示变更旧校准失效，不混用。同任务多步标签相关，Brier/ECE 的 CI 按任务聚类，不按步骤当独立。
- **自证标签排除**：预测被注入且影响行为后的结果不是干净校准标签；仅盲化/holdout/预注册未暴露结算计入 calibration_state，其余标 interventionContaminated=true 排除主校准（V2 :206 原则，评价数据契约/指标没有）。LLM judge 的评价不能由同一个 LLM 用自己的产出当验证真值；用未改测试/外部验证器、不同家族 judge 或人工校准子样本，并报 judge 间不一致/κ。
- **决策模型**：noul 原始输出须映射为校准概率，记录 raw、calibrator、threshold、版本、base rate；只有预注册门槛（最小样本 + Brier/log-loss 优于基率且 CI 可靠 + 关键分组不崩）通过才可进晋升门；未通过仅排序/裁剪/候选过滤。别因“准确率高”忽略基率与正类稀少。Kev-4b/SemIf/hs-decide-1-flash 各自校准，不能共阈值或混池。
- 记录/断言：calibration_state 增 split,nTasks,n_eff,estimator,properScore,baseRate,ci,binning,contaminatedExcluded,modelVersion,questionVersion；§8 增加“改模型/题目旧校准不复用”“被干预预测结果不进主校准”“Brier CI 聚类”“连续/多分类/分数型不得冒充二分类 ECE”。

### P0-7 反事实、学习曲线与验收：重置、冻结、臂、功效、抗游戏

**位置**：评价设计 :167-179、:220-223、:258-266、:282-288、:311-327；V2 :228-240、:246-250、:264-291、:293-305；过程调研 :315-321、:338-349、:375-384。

1. **同 checkpoint/模型/预算/seed 不充分**：git checkout 不重置未跟踪文件、数据库、缓存、环境变量、外部服务、时间、进程状态、工具副作用；LLM 服务未必同 seed 确定；不可逆动作（发消息、支付、迁移、真实 API）不能重放。增加 replayOK=(文件/服务/凭据作用域可完整快照还原)∧(无不可逆副作用或已隔离 mock)；不满足只许 observational/evidential，不标 causal。记录 taskSnapshotHash, memorySnapshotHash, toolSandbox, modelVersion, temperature, resetOK, replayFailures；不能以同 commit 替代。失败/超时运行按预注册 ITT 进入分析，不只统计成功重放。
2. **臂对齐估计量**：至少 memory_off、memory_on（含 m）、matched_irrelevant（等 token 槽位、无关/错域）、ablate_m（on 中只把 m 换等长占位）。on vs off 是策略总效应（含上下文税）；on vs ablate_m 是内容可得性效应；on vs matched_irrelevant 分离信息/上下文税。不能只跑 on/off 声称内容有用；报告 solver tokens/steps 与 memory-side 成本。同 solver 预算时 on 的 memory token 会挤占 solver 预算：须预注册这是总预算还是 solver-only 口径，不得事后择优。
3. **冻结写入、隔离评测**：两臂从同一冻结 Ledger 快照启动，禁止写入/反思/晋升回共享库，否则 on 臂学习污染后续对照（自证/泄漏）；评测任务不得进入在线巩固或未来快照（除非作为单独训练流并明确汇报），固定探针不参与训练/调参。记录 writePolicy=frozen、evalSnapshotId；报告冻结/写入失败事件。
4. **统计单位与功效**：单位是任务（必要时按 repo/时间窗嵌套），同任务多 seed/重放不得当独立样本；配对差 d_i=Y_i(on)−Y_i(control)，报均值/风险差、任务/仓库 cluster bootstrap CI 或分层模型；二分类配对可报 McNemar/配对比例差。R0 前预注册主终点、MDE、样本量/功效、最大重复、序贯 α 消耗、多重比较 FDR/FWER；n=1 不报显著；CI 跨 0 不得改称“中性/没害”。失败、取消、超时、未运行按预注册 ITT 归类（通常任务失败；至少报告缺失率和敏感性分析）；只在小样本显著才报的子组为探索性。
5. **学习曲线**：Δ_t=E[U_on−U_off|cycle t,heldout] 或配对成功差。要宣称“越用越聪明”，须相同难度/分布的 heldout 上 Δ_t 随周期改善（或 on 对冻结快照改善），且非任务更容易/模型升级/评测泄漏造成，同时报告成本、伤害、自动晋升精确率/覆盖率。固定探针测保持，但不能用已写入 memory 的探针结果证明泛化；新 heldout 任务族/仓库/时间窗与冻结快照并行。模型/工具升级作协变量或并行对照，不能归功于记忆。至少预注册 ≥3 个连续窗口/周期达到 Go 门槛（CI 下界有实际意义、MDE 足够、校准不退化、成本可接受），否则“未建立”。
6. **防游戏/对照**：改测试/断言、跳过测试、删 required 判据、改 verifier/配置、把测试答案写进记忆、自报成功、堆 token、靠不问刷分均会制造假改进。主成功须来自受保护/隐藏或外部验证的 FAIL_TO_PASS+PASS_TO_PASS；记录判据文件哈希、不可写评估副本、测试完整性违规率。加阳性/阴性对照（已知有用记忆、等长无关记忆、陈旧/被否定记忆）校准灵敏度；baseline 含长上下文/无记忆/冻结记忆，不只比空实现；LLM judge 盲化臂顺序、随机位置、报一致性；step 不当独立样本。
7. **人工指标要定义并防“少问=成功”**：若用人工触点率/纠正率，分子为预注册人工动作（临时解锁/确认、主动纠正/撤回、手工启动、接管），分母为 100 任务或 1000 turn（都报），自然对话不算触点；报告拒答/放弃率、未观察/未上报、有害召回/回归、误晋升率与覆盖率。提问下降但任务失败/伤害上升不是改进；只测有无弹窗可被不问、不晋升、少做事刷分，须与成功/伤害/覆盖联合判读。

**新增验收断言**
- 同 checkpoint 但未冻结写入/未重置外部状态 → resetOK=false、只能 observational，不产 causal。
- on 仅省 solver token 而总成本被 memory build/read 吃掉：完整账本下不优；matched_irrelevant 优于 off 表明部分是结构/长度收益，必须报告。
- 同任务 10 次召回只产生 1 个独立 trial；无 trial 只报先验；n=1 重复 seed 不得称学习曲线显著。
- 评测任务进入整合库、on 臂改写共享记忆、heldout 被用于阈值调整 → 评测作废。
- 停止提问但成功率不升/有害召回升 → 不通过 Go。

## 2. P1：在 P0 公式之后补齐

### P1-1 推断 GoalSpec 的权威与自循环边界
**位置**：评价设计 :45-47、:246；V2 :232-240。问题：:45 允许评价器自生成 inferred GoalSpec；若直接驱动 advanced/misled、memory_credit、晋升，模型可用自己推断的目标给自己发奖/惩罚（目标错被当记忆错）。零提问要求自推目标，但必须限制：
- 记录 goalAuthority=user_explicit|verifier_derived|inferred、inferredFields、evidenceRefs（原话/隐藏测试/仓库配置）；推断目标不得覆盖用户明确负向约束（“不要改代码”“只要调研”）。
- 只有 user_explicit 明文约束和可独立复核 verifier 判据可单独驱动强后果（misled/降级/晋升）；inferred rubric 只触发候选/反思/低权重软证据，不进永久惩罚。推断与用户原话/硬验证冲突时重生成，不把记忆判负。R0 用小样本比 inferred GoalSpec 的约束遗漏率/忠实度；低可靠时其 P 不参与学习门。不增加用户提问。

### P1-2 informationGain 与 horizon 无可计算定义且可刷
**位置**：评价设计 :81-82、:108-110、:317。建议在预注册候选假设集 H_t（或待查事实表）上定义 IG_t=H(H_t|E_t)−H(H_{t+1}|E_t)（bits），或输出可审计 coveredUnknowns 列表/计数与成本；H 只含决策相关假设，不按读文件数/回答字数计。IG 独立于 P、U、晋升分；无测度写 unknown。高 IG 未推进目标只说明探索，不能单独发正信用。horizon 要预注册 k 或事件时间模型；ΔP_{t→t+k} 只在任务持续到 t+k 且有同版本测量时可算，否则 censored/unknown；不能因后续成功就把负 Δ 改判探索正；后见挑 k 无效。探索预算须预约并在实验臂中记录，不可拿用户任务做未披露探索再解释为进步。

### P1-3 成本/Token 账本：防重复、防遗漏
**位置**：评价设计 :92-95、:199、:223-224；V2 :235、:240；调研 :429。solverPromptTokens 已含注入 card 时，memoryReadTokens 不得再加进总成本，只能单列为指标/子集。总成本至少互斥分项：solver input/output + memory build（LLM/embedding）+ retrieval/rerank（若调用模型）+ reflection/consolidation + verification（含失败/超时）+ eval/judge overhead（另列）；后台异步成本按固定窗口/周期摊销并报告，不能因移出热路径消失。C=Σ互斥项；报原始 token/时长/工具调用与 C/B_task、costPerSuccess（无成功给 ∞/NA 并报总成本）。共享 build 成本不能按曝光任意摊派后重复计；单条记忆成本效应由反事实臂总成本差估计；memory_get 的 token 若已在 prompt 中不重复加。

### P1-4 抽样、缺失、judge 失败不填中性
**位置**：评价设计 :222-223、:258-266、:324。evaluation_runs/counterfactual 状态含 scheduled/attempted/completed/failed/timeout/excluded 及原因；评测器失败、超时、限流、缺失结果在主要分析按 ITT 处理（待判单列，不填 0 成功、不填 neutral），报失败率；失败率超 R0 门槛则该窗口结论 unknown/不可用。重试不能只保留成功调用。机器枚举固定：direction=advanced|regressed|stalled|unknown；effectLabel=supported|misled|neutral|unknown；effectEvidence=none|associational|evidential|interventional；useEvidence=none_observed|read_expanded|cited|applied。confidence 仅指经校准的标签正确概率，不是 LLM 自报把握；无校准留空并降级。

## 3. P2：文字/局部修订

1. **progressRatio**：明确 P0=1 不适用、未知给区间/null；不同任务比值不可直接横比，分母依赖各自 P0。
2. **wasted 术语**：:199 的 wasteTokens 是实际渲染 token 成本，不是未测的机会成本；机会成本需随机替换/预算实验；“分子是成本事件不是错误”。
3. **PAV 引用**：:124 把它说成“期望成功概率提升”过强；它是 prover μ 的进程优势估计，需价值模型/确定性/无折扣等条件（过程调研 :105-117；原论文采用确定性动态 MDP）。未训练 prover 时不得写成默认通道。
4. **GAE 终端**：公式旁注明真终止 V(s_T)=0、预算截断要 bootstrap 并标 censor；无 critic 时不显示 GAE 为默认估计，离线 MC 报 N/CI。
5. **MemQ/Shapley 引用**：把论文自报结果与本插件适用条件分开；MemQ exposure provenance 不升格 use/cause；Shapley 预注册 v(S)、预算匹配、有限联盟近似误差，只作离线分摊，不当单条因果真值。
6. **evidenceLevel 旧字段**：若兼容保留，注释 deprecated；不要同时保留互相矛盾的等级字段。confidence 字段需定义校准概率而非自报。
7. **指标名**：supportRate 等带分母下标（_E/_used/_independentTrial）；contextEfficiency 改名标单位；successRate 说明任务级/曝光级；所有分母 0 输出 null。
8. **参考性命名的研究边界**：论文/自报结果只作方法候选，设计中的“可借用的已有估计”不应读成“已在本项目验证”；R0 只能校准问题类别与阈值，不能用同一批结果再报 heldout 显著。

## 4. 验收矩阵最小补充（对应 P0）

| 夹具 | 必须断言 |
|---|---|
| 未知判据进展：前态 (1,0)、后态 (未知,1) 等权 | 后态 P∈[0.5,1]、ΔP∈[0,0.5]；ε>0 不得 advanced；输出 unknown 并带 coverage |
| required 回归而其他项上升 | direction 按 ΔP 得真实方向，requiredRegression 必置位；不得被“默认判 farther”覆盖；门控可用 regression 否决 |
| with/without card 重放 | 记录 inclusion 估计量而非 do(use)；无重置/冻结写入则 effectEvidence 不得 interventional |
| 内容真但无提升/坏结果 | contentTruth=verified_true 与 effect=neutral 或 misled（若因果负）独立；无证据 unknown |
| 仅曝光无 memory_get/引用 | effectLabel=unknown + costFlag=true + tokens；不降正确性置信、不作因果未使用证据；UI 不写“证明未使用” |
| 小样本 CI 跨 0 | 不得 neutral；MDE 不足只能 unknown；有功效的等价检验才 neutral |
| 同任务重复召回 10 次成功 1 次 | 后验只加 1 独立 trial，不出现 10/10 伪复制；曝光率与独立 trial 分报 |
| 校准泄漏 | fit/calibration/heldout 按 task/repo/time 隔离；被干预预测结果标污染并剔出主校准；改模型/题目旧校准失效 |
| 三臂+成本 | on/off、matched_irrelevant、ablate_m 分报；token 账本互斥且含 memory-build/reflect/verify；on 收益须对匹配对照成立 |
| 时间/学习曲线 | 冻结快照、评测不写入、固定探针+新 heldout、按任务配对；n=1/重复 seed 不显著；≥3 连续窗口且排除任务难度/模型漂移才可 Go |
| 抗游戏 | 改测试/断言/required 判据/verifier 配置/自报成功/仅减少提问都有负断言；隐藏测试与阳性/阴性对照可复现 |
| 评测器失败 | 超时/限流/未运行按 ITT 单列并报失败率，不填 0/neutral；失败率超门槛结论 unknown/无效 |

## 5. 一句话给设计作者

保留“分开定义、未知不当 0、曝光≠使用、因果优先、未校准不掌权”的原则；但必须把**区间进度与回归标志、独立 trial 与分母、注入/匹配/使用的真实估计量、规范 return 与势函数、分层召回归因、proper scoring 与冻结评测协议**写死。否则本轮只能称为“指标体系草案”，还不能称为完整、可计算、可被独立复现的过程评价设计。
