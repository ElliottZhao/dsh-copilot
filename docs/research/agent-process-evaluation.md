# Agent 执行过程、策略价值与记忆/上下文效用评价

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

> 检索日期 2026-12-22 ｜ 面向 dsh-copilot-memory ｜ 来源以 arXiv 原文、基准论文和公开代码说明为主。
>
> 标记约定：**[来源]** 表示论文/基准原文直接给出的定义、公式或结果；**[设计建议]** 表示为了 dsh-copilot-memory 落地而提出的接口、阈值或工程策略，不是论文结论。2026 年条目多为预印本，不能等同于独立复现结论。

## 0. 结论先行

1. 先分开三类问题：(a) 这一步是否更接近目标；(b) 一个策略/记忆的全局价值是多少；(c) 某条被召回的记忆是否因果性地帮助了结果。可执行测试是硬信号，PRM/LLM 裁判只是代理信号；被放进上下文（exposure）不等同于被使用（use），更不等同于因果效应。
2. 步骤方向要有符号。AgentBoard 的 progress rate 是历史最高匹配分，单调不减，能显示到达过哪里，但会掩盖回退。[设计建议] 另存未取 max 的 p_t 与有符号 Δ_t = p_{t+1} − p_t，显式区分 closer / farther / same / unknown。
3. 局部价值优先看 advantage / progress，而不是绝对 V 或 Q。同一 Q 可能混入前序状态本来就很有希望的部分；PAV 把它表述为采取一步后未来成功概率的变化。GAE 给出偏差—方差可控的多步 advantage 估计。
4. MemQ 给出了目前最接近记忆信用传播的可实现公式：在 provenance DAG 上用 (γλ)^d 衰减传播 per-memory TD error。但边记录的是 exposure-based provenance，不是已证明的使用或因果关系。
5. 归因要做三级证据梯：exposure → cited/entailed use → counterfactual causal effect。RAGAS、AttrScore、ALCE、RAGChecker 是有价值的忠实性/引用代理，但它们是 LLM 裁判或蕴含判定；只有消融/随机干预（必要时 Shapley）才能回答没有这条记忆结果会怎样。
6. 编码 agent 记忆评测必须跑可执行任务，并配对 memory-off。VibeMemBench 报告：四个现有记忆系统在十二个 solver–system 组合中有十一个未能超过匹配的 memory-off 基线；直接注入经过验证的经验在五个 held-out solver 的四个上提升 1.1–4.5 个百分点，并降低全部五个的步数。
7. 记忆可能没用、浪费或有害。EvoMemBench 发现长上下文基线仍很强、记忆在上下文受限或任务困难时更有用、可能伤害简单任务、且修订弱于保留；LongMemEval 也显示高召回不等于会用。必须记录 token/步数/延迟，并保留负结果。
8. 时间维度要测学习曲线、保持、遗忘和迁移。SWE-Bench-CL 提供 ACC、forgetting、forward transfer 等协议，但它是 proposed protocol；对 dsh-copilot，最重要的是按仓库、时间窗、难度分层，并按任务/仓库做聚类 bootstrap。

---

## 1. 评价对象与基本记号

设任务目标为 g，轨迹 τ = (s_0, a_0, s_1, a_1, …, s_T)。一个步骤级评价器至少要区分：

- **结果**：最终测试/目标状态是否通过？
- **正确性**：当前步骤的推理或动作是否错误？
- **进度**：相对于前一步，当前状态离目标更近、更远还是相同？
- **局部价值**：从当前状态选择该动作，相比基线策略，期望回报增加多少？
- **记忆作用**：若没有召回/注入某条记忆，结果、成本、步数会如何变化？

**[来源]** 这些不是同一个量：SWE-bench 只按最终补丁能否通过仓库测试判 resolved；AgentBoard 用子目标匹配衡量部分完成；ProcessBench 要求指出最早错误步骤；Rewarding Progress 把步骤奖励定义为未来成功概率的前后变化。[SWE-bench 2023](https://arxiv.org/abs/2310.06770)、[AgentBoard 2024](https://arxiv.org/abs/2401.13178)、[ProcessBench 2024](https://arxiv.org/abs/2412.06559)、[Rewarding Progress 2024](https://arxiv.org/abs/2410.08146)

### 1.1 步骤方向的可操作定义

**[设计建议]** 为每个任务定义或校准任务势函数 p: S → [0,1]，p(s)=1 表示目标已验证完成，p(s)=0 表示初始或完全未完成。则

\[
\Delta_t = p(s_{t+1}) - p(s_t),\qquad
\text{direction}_t =
\begin{cases}
\text{closer}, & \Delta_t > \tau,\\
\text{farther}, & \Delta_t < -\tau,\\
\text{same}, & |\Delta_t| \le \tau \text{ 且证据充分},\\
\text{unknown}, & \text{无可靠验证器或置信度不足}.
\end{cases}
\]

τ 是任务相关的等价阈值，例如测试通过率的半个最小可分辨单位，不是普适常数。若使用 LLM 裁判，τ 应通过人工标注校准；没有校准时输出 unknown 更诚实。

---

## 2. 步骤级进度评价

### 2.1 AgentBoard progress rate：部分完成、历史最高匹配

**[来源]** AgentBoard（2024）把进度率定义为当前轨迹已达到的最高目标匹配分，Eq. (2)：

\[
r_t =
\begin{cases}
r_t^{\text{match}} = \max_{0\le i\le t} f(s_i,g), & f(\cdot,g) \text{ 连续},\\[2mm]
r_t^{\text{subgoal}} = \max_{0\le i\le t}\left(\frac{1}{K}\sum_{k=1}^{K} f(s_i,g_k)\right), & \text{否则}.
\end{cases}
\]

其中 g 是目标，g_1,…,g_K 是人工定义并核验的子目标序列，f 是状态—目标匹配分数，初值 0，完成时达到 1。[AgentBoard 2024, §2.2](https://arxiv.org/abs/2401.13178)

关键解释：

- 这是 **best-so-far**，不是当前是否比上一步更近。取 max 后 r_t 永不下降；回退、循环、先正确后破坏会被隐藏。
- 子目标 f 通常是任务特定的离散匹配；K 个子目标的平均分不一定是完成数，除非 f 是 0/1 指示。
- 价值在于部分完成的可观测性：在成功率很低的任务上仍能区分 agent；不提供一般化的步骤价值或因果归因。
- **[设计建议]** 同时保存原始 p_t（用于 Δ_t 和回退检测）与 r_t（用于与 AgentBoard 类指标对齐）。不要把 r_t 的增量解释为当前步骤贡献。

### 2.2 PRM、自动过程监督：步骤正确不等于进度

**[来源]** Let's Verify Step by Step（2023）比较 outcome supervision 与 process supervision，使用人工逐步标注训练 PRM，并发布 PRM800K（约 80 万条步骤级人工标签）；其 process-supervised 模型在 MATH 的一个代表性子集上达到 78% 解题率。它衡量步骤正确性/过程监督质量，不是这一步把任务推进了多少。[Let's Verify Step by Step 2023](https://arxiv.org/abs/2305.20050)

**[来源]** Math-Shepherd（2023）用 Monte Carlo 补全自动构造过程监督：从某个中间步骤继续采样多条解，以补全中正确结果的比例（soft estimation）或是否存在正确补全（hard estimation）给该步骤打标签，再用于 verification 或 step-by-step PPO。它是 outcome-driven 的代理。[Math-Shepherd 2023](https://arxiv.org/abs/2312.08935)

**[来源]** AgentPRM（2025）把 Agent 的过程奖励做成 actor-critic 框架，用 Monte Carlo rollouts 计算 reward targets，并讨论 InversePRM、探索、process reward shaping、reward hacking。[AgentPRM 2025](https://arxiv.org/abs/2502.10325)

**[来源]** PRMBench（2025）评测 PRM 的细粒度错误检测，包含 6,216 个问题、83,456 条步骤级标签；报告 negative F1、F1 与 PRM-Score = w1·F1_neg + w2·F1，权重为区分不同模型而设计。这是对 PRM 的基准，不是对被测 agent 的过程奖励。[PRMBench 2025](https://arxiv.org/abs/2501.03124)

**[来源]** ProcessBench（2024）包含 3,400 个案例，要求模型找出最早出错步骤或判断全部正确；测的是错误定位能力，主要面向数学推理。[ProcessBench 2024](https://arxiv.org/abs/2412.06559)

### 2.3 方法表：步骤级评价

| 方法（年份） | 计算/度量 | 信号 | 成本 | 主要局限 |
|---|---|---|---|---|
| [AgentBoard](https://arxiv.org/abs/2401.13178)（2024） | r_t = max_{i≤t} f(s_i,g) 或平均子目标匹配的 max | 人工子目标/任务特定状态匹配；部分完成 | 标注成本高；每步计算低 | best-so-far 掩盖回退；任务定制；不是局部 advantage |
| [SWE-bench](https://arxiv.org/abs/2310.06770)（2023） | resolved：补丁执行测试是否通过 | 可执行测试；最终成功 | 环境/测试成本；信号稀疏 | 只看最终结果；测试覆盖与过拟合风险；不评价过程 |
| [τ-bench](https://arxiv.org/abs/2406.12045)（2024） | 对话结束后的数据库状态 vs 标注目标状态；pass^k | 确定性数据库/目标状态 | 需领域模拟器和重复试验 | 领域特定；pass^k 需多次独立试验；不是步骤归因 |
| [Let's Verify Step by Step](https://arxiv.org/abs/2305.20050)（2023） | PRM 逐步正确性；process vs outcome | 人工步骤标签（PRM800K） | 人工标注昂贵 | 步骤正确≠向目标前进；标签噪声；数学为主 |
| [Math-Shepherd](https://arxiv.org/abs/2312.08935)（2023） | 从步骤继续采样的正确补全比例/是否存在 | Monte Carlo 过程标签 | 需大量补全；训练 PRM | outcome 代理；高方差；可能 reward hacking |
| [PRMBench](https://arxiv.org/abs/2501.03124)（2025） | 步骤错误检测；F1_neg、F1、PRM-Score | 专家标注的细粒度 PRM 测试集 | 基准评测成本 | 评测 PRM 而非执行 agent；静态数据 |
| [ProcessBench](https://arxiv.org/abs/2412.06559)（2024） | 最早错误步骤定位/全对判定 | 人类专家错误位置 | 3,400 例；推理成本 | 数学为主；错误定位≠进度或因果价值 |
| [Rewarding Progress / PAV](https://arxiv.org/abs/2410.08146)（2024） | 用 prover 策略下的 V 变化度量步骤 progress/advantage | 学到的 process verifier | 训练 verifier + rollout | 依赖 prover；是估计不是真值；理论假设 |
| [AgentPRM](https://arxiv.org/abs/2502.10325)（2025） | Monte Carlo returns 作为过程奖励目标 | actor-critic、自动 rollout | 需大量交互；训练成本 | 方差、探索、reward hacking；任务覆盖有限 |
| [GiGPO](https://arxiv.org/abs/2505.10978)（2025） | episode 相对 advantage + anchor-state 分组微 advantage | 组内轨迹回报；无 critic | 无额外 rollout，但需多轨迹同任务 | 依赖重复/相同状态；分组设计敏感 |
| [Agent-as-a-Judge](https://arxiv.org/abs/2410.10934)（2024） | 用 agentic judge 检查整个轨迹和层级需求 | 55 个 DevAI 任务、365 条层级需求；人评对齐 90% vs LLM judge 70% | judge 需多步工具/阅读，token 成本高 | 裁判偏差、可被游戏；相关性不等于因果；预印本结果 |
| [AgentRewardBench](https://arxiv.org/abs/2504.08942)（2025） | 对 1,302 条 web agent 轨迹评 judge 的 precision/recall/F1 | 专家标签（成功、副作用、重复） | 标注 1,302 条；评测多个 judge | 只覆盖 web 轨迹；benchmark-specific；judge 排名不稳定 |
| [LLM-as-a-Judge / MT-Bench](https://arxiv.org/abs/2306.05685)（2023） | 成对偏好或 rubric 评分；GPT-4 与人类 >80% 一致 | 人类偏好 | 每次调用成本低 | position/verbosity/self-enhancement 偏差；有限推理能力 |
| [G-Eval](https://arxiv.org/abs/2303.16634)（2023） | CoT + form-filling + token 概率加权评分 | 参考无关的 NLG 质量 | API 成本；需设计 rubric | 与人类 Spearman 0.514（摘要任务）；模型依赖、偏好生成文本 |

### 2.4 进度与价值的连接：PAV

**[来源]** Rewarding Progress（2024）指出，有效的过程奖励不应是步骤看起来多好的绝对价值，而应度量 progress：采取该步骤前后，未来产生正确结果的概率变化；论文将其对应为 step-level advantage，并在一个与 base policy 不同的 prover 策略下测量。作者报告 PAV 相比 ORM 在 test-time search 上 >8% 更准、1.5–5× 更省算力，并在 online RL 中带来 5–6× 样本效率提升（均为论文自报结果）。[Rewarding Progress 2024](https://arxiv.org/abs/2410.08146)

令 V^μ(s_t)=P_μ(最终正确 | s_t) 为 prover 策略 μ 下的期望结果，则一步的 progress advantage 可写为

\[
A^{\mu}(s_t,a_t)=Q^{\mu}(s_t,a_t)-V^{\mu}(s_t)
\quad\text{；确定性状态转移下常写为}\quad
V^{\mu}(s_{t+1})-V^{\mu}(s_t).
\]

**[设计建议]** 若用 PRM 的 step correctness，只能作为 correctness 通道；若要用它估计 progress，必须先学习/校准 V 或直接使用 PAV 类 verifier，并注明 prover/模型版本。不要把 PRM logit 直接当成功概率。

### 2.5 不确定性与可靠性

- **[来源]** τ-bench 的 pass^k 衡量重复独立试验中 k 次全部成功的可靠性；论文报告强模型在零售域 pass^8 <25%，说明单次成功率掩盖不稳定性。[τ-bench 2024](https://arxiv.org/abs/2406.12045)
- **[来源]** Kadavath 等（2022）表明，在合适格式下，较大模型对多选题/判断题可以较校准，并可对候选答案给 P(True)；但在新任务上 P(IK) 的校准仍会变差。[Language Models (Mostly) Know What They Know 2022](https://arxiv.org/abs/2207.05221)
- **[来源]** Kuhn 等（2023）提出 semantic entropy：对同一问题采样多个答案，按语义等价聚类，计算语义类分布的熵，以处理不同措辞但同义的不确定性。[Semantic Uncertainty 2023](https://arxiv.org/abs/2302.09664)

校准公式（标准定义，用于评价裁判/PRM 的置信度）：

\[
\mathrm{ECE}=\sum_{b=1}^{B}\frac{|B_b|}{N}\left|\mathrm{acc}(B_b)-\mathrm{conf}(B_b)\right|,
\qquad
\mathrm{Brier}=\frac{1}{N}\sum_{i=1}^{N}(\hat p_i-y_i)^2.
\]

**[设计建议]** 对每个 judge/PRM 保存 confidence，并在人工标注 holdout 上计算 ECE/Brier、Spearman 或 Cohen's κ；未校准的 confidence 只能作为排序特征，不能作为阈值门控。置信度低时输出 unknown，不要把 0.51 当成 closer。

---

## 3. 局部策略价值 vs 全局策略价值

### 3.1 基本定义

令轨迹折扣回报为

\[
G_t=\sum_{k=t}^{T-1}\gamma^{k-t}r_k = r_t+\gamma G_{t+1},
\]

则

\[
V^\pi(s)=\mathbb E_\pi[G_t\mid s_t=s],\qquad
Q^\pi(s,a)=\mathbb E_\pi[G_t\mid s_t=s,a_t=a],\qquad
A^\pi(s,a)=Q^\pi(s,a)-V^\pi(s).
\]

- **全局策略价值**：J(π)=E_{τ∼p_π}[G_0]（或任务分布上的成功率、成本调整回报）。对记忆策略，应写成 E_{task, model, seed}[Y − λ·cost] 并声明任务分布。
- **局部步骤价值**：A(s_t,a_t) 是在同一状态下相对基线动作的优势。
- **Q 不能跨状态直接比较**：高 Q 可能只是前序状态已接近成功。PAV 论文用具体反例指出，按绝对 Q 做 beam search 会保留使未来成功概率下降的步骤，因为不同状态的 Q 不可直接比。[Rewarding Progress 2024, §3.1](https://arxiv.org/abs/2410.08146)

### 3.2 Monte Carlo、TD、GAE

**[来源]** GAE（2015）定义 TD 误差和指数加权优势：

\[
\delta_t = r_t+\gamma V(s_{t+1})-V(s_t),
\qquad
\hat A_t^{\mathrm{GAE}(\gamma,\lambda)}
=\sum_{l=0}^{T-t-1}(\gamma\lambda)^l\delta_{t+l}.
\]

λ=0 接近一步 TD（低方差、较大偏差）；λ=1 接近 Monte Carlo（无偏但高方差）。[High-Dimensional Continuous Control Using Generalized Advantage Estimation 2015](https://arxiv.org/abs/1506.02438)

**[设计建议]** 若没有可靠 value model，不要用 GAE 的 bootstrapped 项伪装成真实步骤价值；可先用 Monte Carlo 从步骤 s_t 继续采样 N 条轨迹，估计

\[
\hat Q^{\mathrm{MC}}(s_t,a_t)=\frac{1}{N}\sum_{j=1}^{N}G_t^{(j)},
\]

报告样本数、方差和置信区间。其成本是 N 次后续执行；在线逐步调用通常不可接受，只适合离线/抽样评测。

### 3.3 方法表：信用分配与策略价值

| 方法（年份） | 计算 | 信号 | 成本 | 局限 |
|---|---|---|---|---|
| Monte Carlo return | 从当前步骤继续采样完整轨迹，取 G_t 平均 | 最终/环境奖励 | N 条后续 rollout；方差大 | 信用延迟；稀疏奖励；成本高 |
| TD(0) / GAE（2015） | δ_t、指数加权 δ | 奖励 + 学到的 V | 需 value model；训练成本 | 依赖 V 质量；λ 的偏差—方差权衡 |
| PAV（2024） | 用 prover 的 V/Q 差作为 progress advantage | 学到的 process verifier | 训练 verifier；采样 | prover 依赖；非真值；理论/实验设置受限 |
| AgentPRM（2025） | MC return 作为过程奖励目标；actor-critic | rollout 奖励 | 大量交互；训练 | 方差、reward hacking、任务覆盖 |
| GiGPO（2025） | episode 组内相对优势 + 相同 anchor state 的微优势 | 同任务多轨迹回报 | 无额外 rollout，但需组采样/状态匹配 | 依赖重复状态；离散动作/状态假设；分组偏差 |
| MemQ（2026） | provenance DAG 上传播 per-memory TD error | 任务结果 R_j + 记忆 Q | 建 DAG、路径枚举；更新便宜 | 边是 exposure，不是 use/因果；结果奖励必须可靠；路径组合与混杂 |
| Counterfactual Shapley / Shapley credit（2021/2026） | 对联盟的边际贡献做 Shapley 平均 | 任务结果函数 v(S) | 精确 2^n；通常 MC 近似 | 组合交互、函数近似、随机性；在线成本不可接受 |

### 3.4 MemQ：把记忆依赖变成信用图

**[来源]** MemQ（2026 预印本）把记忆视为相互依赖的资产：新记忆 m_new,j 在任务 s_j 中创建时，记录被检索集合 A_j，形成 provenance DAG。对每个被检索的 m_i∈A_j，per-memory TD error 为

\[
\delta(m_i,j)=R_j+\gamma Q(m_{\mathrm{new},j})-Q(m_i),
\]

并沿 DAG 把误差传播到可达祖先：

\[
\Delta Q(m) \mathrel{+}= \alpha
\sum_{m_0\in A_j}\ \sum_{p\in\mathcal P_D(m_0\rightsquigarrow m)}
(\gamma\lambda)^{|p|}\,\delta(m_0,j),
\]

其中 P_D 是长度不超过 D 的不同反向 provenance 路径，长度为零的路径也计入；每条路径分别贡献，累计更新时按路径贡献次数归一化并 clip。原文报告在 held-out、final runtime、cumulative success 上分别相对各自最强平均基线提高 2.53、4.23、2.13 个百分点（作者自报，2026 预印本）。[MemQ 2026](https://arxiv.org/abs/2605.08374)

关键限制：

1. parents(m_new)=A_j 记录的是创建时检索过，即 exposure；不保证被读取、采用或影响决策。
2. R_j 若是最终成功率/测试结果，负向传播会把任务本来很难或模型随机失败的噪声归罪给记忆；需要多次 seed、同任务对照或因果校正。[设计建议]
3. DAG 可能有多条路径到同一祖先；原论文显式逐路径累加并归一化，不能无意重复计分。
4. D 和 (γλ) 的衰减决定传播距离；论文自己分析较大 γ 的收益依赖任务。
5. 适合离线/异步更新记忆 Q 值，不适合在每次工具调用前做高成本 Shapley/全路径计算。[设计建议]

### 3.5 Shapley / counterfactual 归因

**[来源]** Shapley 值对 n 个参与者（这里可为记忆、步骤、工具调用或上下文片段）定义为

\[
\phi_i(v)=\sum_{S\subseteq N\setminus\{i\}}
\frac{|S|!\,(n-|S|-1)!}{n!}
\left[v(S\cup\{i\})-v(S)\right],
\qquad \sum_{i=1}^{n}\phi_i(v)=v(N)-v(\varnothing).
\]

代价随 n 指数增长；多智能体 RL 的 Shapley Counterfactual Credits（2021）使用 Monte Carlo 近似降低样本复杂度。[Shapley Counterfactual Credits for Multi-Agent Reinforcement Learning 2021](https://arxiv.org/abs/2106.00285)

**[来源]** Counterfactual Shapley Credit Assignment（2026）把信用分配给真正的因果驱动因素，试图将 agent 的技能与环境的随机性（luck）分开，并给出 φ-value 的估计器与 φ-PPO；摘要声称在稀疏因果、高随机性、延迟奖励环境中有更好样本效率。[Counterfactual Shapley Credit Assignment 2026](https://arxiv.org/abs/2607.16999)

对记忆的直接形式化：令 C 为上下文，m 为某条记忆，Y 为任务结果（成功、测试通过数或成本调整回报）。单条记忆的配对因果效应为

\[
\Delta_m=\mathbb E\left[Y\mid do(C\cup\{m\})\right]
-\mathbb E\left[Y\mid do(C\setminus\{m\})\right].
\]

若一次实际运行只能观察一个分支，可用同一 task、model、seed、budget、仓库快照的配对试验估计 Δ_m；若要分配多条记忆的贡献，使用 Shapley 的 v(S)=E[Y|do(只注入 S)]。[设计建议] 对在线系统，默认只做抽样单条消融；Shapley 仅用于离线归因或少量高价值事件。

成本/可靠性排序（设计建议）：

- 直接 outcome 测试：最可信，但只在任务结束/可执行检查点可得。
- 配对消融：因果解释强，但每条记忆需额外一次完整运行；n 条记忆的全组合是 2^n。
- MemQ DAG：最便宜的事后信用传播，但只对 exposure 建模，不等于因果。
- GAE/PAV：适合有可靠 value/prover 的离线训练，不适合作为插件默认实时评分。
- LLM judge / PRM：最便宜、最灵活，但应作为排序或门控特征，不应单独作为晋升/删除记忆的硬证据。

---

## 4. 检索/记忆归因：支持、误导还是浪费上下文

### 4.1 三个层次必须分开

| 层次 | 问题 | 证据 | 不能推出 |
|---|---|---|---|
| Exposure（暴露） | 这条记忆是否被检索并注入上下文？ | recall 日志、rank、token 数、上下文位置 | 模型读了它；它有用 |
| Use（使用） | 输出是否引用/蕴含/依赖它？ | 引用、claim 级 entailment、裁判、自报 | 输出变化由它造成 |
| Causal effect（因果效应） | 去掉/随机改变它，结果是否改变？ | 配对消融、随机干预、Shapley | 对所有任务/模型/seed 都成立 |

**[来源]** LongMemEval 明确指出，即使 memory recall 完美，准确利用检索项仍非平凡；加入 Chain-of-Note 与结构化格式可提升 QA 准确率最多 10 个绝对点。[LongMemEval 2024, §5.5](https://arxiv.org/abs/2410.10813)

**[来源]** Lost in the Middle（2023）显示，仅改变相关信息在长上下文中的位置就会显著影响模型使用效果；上下文里有不等于模型稳定会用。[Lost in the Middle 2023](https://arxiv.org/abs/2307.03172)

### 4.2 方法表：检索、引用与上下文归因

| 方法（年份） | 实际度量 | 计算/信号 | 成本 | 主要局限 |
|---|---|---|---|---|
| [RAGAS](https://arxiv.org/abs/2309.15217)（2023） | faithfulness、answer relevance、context relevance | 参考无关的 LLM 评分；claim/answer/context 分解 | LLM 调用；便宜 | 裁判偏差；相关性/忠实性不是因果；版本与 prompt 敏感 |
| [ARES](https://arxiv.org/abs/2311.09476)（2023） | context relevance、answer faithfulness、answer relevance | 合成数据训练轻量 judge + PPI 少量人工标注 | 训练 judge + 少量标注 | 需领域数据；judge 误差；仍非因果 |
| [AttrScore](https://arxiv.org/abs/2305.06311)（2023） | 单个 reference 是否支持 answer：Attributable / Extrapolatory / Contradictory | 微调/提示 LLM 做三分类；F1 | 标注与推理成本 | 不评 relevance；单 reference；类别边界；只判断引用支持 |
| [ALCE](https://arxiv.org/abs/2305.14627)（2023） | citation recall、citation precision、正确性/流畅性 | 生成文本与引用；蕴含判定 | 评测基准；需生成引用 | 引用可后验合理化；不保证因果；检索/生成联合评测 |
| [RAGChecker](https://arxiv.org/abs/2408.08067)（2024） | claim 级 precision/recall、faithfulness、context utilization、noise sensitivity、hallucination | claim 抽取 + 蕴含检查 | 抽取/检查模型；基准 | 依赖 claim 分解/检查器；不是反事实；可能漏掉不可验证价值 |
| [ContextCite](https://arxiv.org/abs/2409.00729)（2024） | 上下文来源对生成的影响 | 对 context 做 ablation，学习线性 surrogate 预测 p_LM(R\|Ablate(C,v),Q) | 多次消融/生成；可摊销 | 线性近似假设；context 交互；只针对给定输出，不是完整 agent 结果 |
| [Self-RAG](https://arxiv.org/abs/2310.11511)（2023） | 是否需要检索、是否相关、是否支持、是否有用 | 训练模型输出 reflection tokens | 训练成本；推理 token | 自评可能错；reflection token 不是因果证据；需校准 |
| [Evaluating Verifiability](https://arxiv.org/abs/2304.09848)（2023） | 人类审计 citation recall/precision | 生成搜索引擎响应的引用支持 | 人工审计昂贵 | 观察性；引用支持≠任务成功；非 agent 场景 |

**RAGAS 的公式（来源定义）：** faithfulness = 被检索上下文支持的 claim 数 / 回答中的 claim 总数；answer relevance 用生成问题与原始问题的语义相似度估计；context relevance 用回答所需句子数 / 上下文句子数（原论文的参考无关设计）。[RAGAS 2023](https://arxiv.org/abs/2309.15217) 具体实现可能随版本更新，dsh-copilot 应记录所用 prompt、模型、版本和解析规则，不能把不同版本分数直接比较。

**RAGChecker 的 context utilization（来源公式）：**

\[
\mathrm{CU}=
\frac{\left|\{c_i^{gt}: c_i^{gt}\in \text{retrieved chunks}\ \text{and}\ c_i^{gt}\in m\}\right|}
{\left|\{c_i^{gt}: c_i^{gt}\in \text{retrieved chunks}\}\right|},
\]

即检索到的 ground-truth claims 中，有多少同时被 generator 输出覆盖。faithfulness 是输出 claims 中被 retrieved chunks 蕴含的比例；noise sensitivity 是错误 claims 中被相关/不相关上下文蕴含的比例。[RAGChecker 2024, §3.3.3](https://arxiv.org/abs/2408.08067)

**ALCE 的 citation recall/precision（来源定义）：** citation recall 衡量每个 statement 的 cited passages 合起来是否蕴含该 statement；citation precision 衡量每一条 citation 是否真的支持该 statement。ALCE 对 precision 的 irrelevant citation 有更细定义：该引用单独不支持且去掉它后其余引用仍能支持，则视为 irrelevant。[ALCE 2023](https://arxiv.org/abs/2305.14627)

**AttrScore 的边界：** 它明确说评的是 attribution 的可验证性，不是 answer relevance，也不是这段 reference 是否让模型更接近目标。[AttrScore 2023](https://arxiv.org/abs/2305.06311)

### 4.3 召回效用、浪费与有害记忆

**[设计建议]** 对每次 recall m（在步骤 t 注入）定义：

\[
\mathrm{RU}_m = \Delta Y_m - \lambda \Delta C_m,\qquad
\Delta Y_m = Y(do(\text{inject }m))-Y(do(\text{no }m)),
\quad
\Delta C_m = C_{\text{with }m}-C_{\text{without }m}.
\]

Y 可为任务成功、测试通过率或任务进度；C 可为 token、工具调用、步数或延迟的加权成本。λ 应由预算/产品策略预先声明，并在报告中同时给出原始 ΔY 与 ΔC，避免用 λ 把负结果隐藏。

- **supported（支持）**：在配对/随机干预下，去掉 m 使结果显著下降（或 ΔY 的 CI 下界 > 0），且有 use 证据（引用/蕴含/轨迹变化）。
- **misled（误导）**：去掉 m 后结果显著上升（CI 上界 < 0），或 m 导致错误事实/错误操作；即使模型自信引用也算。
- **wasted（浪费）**：m 被注入，但没有 use 证据，且因果效应 CI 跨 0；若 token 成本显著，应单独报告为上下文税。
- **unknown（未知）**：没有配对试验、样本不足或 CI 太宽；不要用未被引用直接断言没用。

**注意：** 记忆也可能因占用上下文/指令污染/过度依赖旧经验而负向作用；不能只用正向引用率评估。EvoMemBench 报告记忆可能伤害简单任务、且现有方法在修订上弱于保留；VibeMemBench 报告现有系统多数未能超过 memory-off；MemoryTax 甚至报告在某个 LoCoMo 设置下，记忆构建成本可超过整次 full-context rollout（但该研究只有一条对话、每格一次运行，不能过度泛化）。[EvoMemBench 2026](https://arxiv.org/abs/2605.18421)、[VibeMemBench 2026](https://arxiv.org/abs/2609.23570)、[MemoryTax 2026](https://arxiv.org/abs/2610.29823)

**反事实消融的实现要点（设计建议）：**

1. 保持 task、仓库 commit、模型、temperature、seed、工具权限、token/步数预算、系统提示一致；只改变记忆是否注入。
2. 对 token 预算做 matched-length irrelevant-memory control，区分信息效应与只是多了 token/干扰。VibeMemBench 设计了 irrelevant-memory control，说明这是必要对照。[VibeMemBench 2026](https://arxiv.org/abs/2609.23570)
3. 以任务/仓库为重采样单位，不要以 step 为独立样本；每个设置至少多次 seed，报告配对差异的置信区间。VibeMemBench 以 111 个 target 为单位做 10,000 次 bootstrap。[VibeMemBench 2026, §4.1](https://arxiv.org/abs/2609.23570)
4. 只在可执行验证器可用的任务上把 ΔY 当硬因果证据；LLM judge 的 Δ 只是 judge 认为的差异。
5. 多记忆交互时，单条消融可能低估或高估；用 Shapley/coalition 只在离线做，并报告联盟采样数与方差。

---

## 5. 记忆系统的时间维度与编码 agent 评测

### 5.1 代表基准

| 基准（年份） | 单位/数据 | 指标/能力 | 它实际说明什么 | 局限 |
|---|---|---|---|---|
| [LoCoMo](https://arxiv.org/abs/2402.17753)（2024） | 长时多会话对话；QA（single-hop、multi-hop、temporal、commonsense/world knowledge、adversarial）、事件图摘要、多模态对话生成 | QA 使用部分匹配 F1；并报告检索正确上下文 | 记忆召回与长程理解的基础能力 | 对话/聊天场景；不是可执行 coding 任务；答案与评分器可影响结果 |
| [LongMemEval](https://arxiv.org/abs/2410.10813)（2024） | 500 个问题嵌入可扩展的用户—助手聊天历史 | 五能力：信息抽取、多会话推理、时间推理、知识更新、拒答；QA 用 LLM judge（论文报告 >97% 人类一致）；Recall@k、NDCG@k | 长期记忆的召回、更新、拒答和利用 | QA 为主；judge 校准；聊天而非代码；不直接测执行结果 |
| [MemoryAgentBench](https://arxiv.org/abs/2507.05257)（2025） | 将长上下文数据转为增量多轮；记忆 agent | 四能力：accurate retrieval、test-time learning、long-range understanding、selective forgetting | 记忆不是单一检索更多；需测学习与遗忘 | 能力测试多来自已有数据集；不是 coding repo 的最终执行测试；选择性遗忘设计有限 |
| [EvoMemBench](https://arxiv.org/abs/2605.18421)（2026） | 两轴：in-episode vs cross-episode；knowledge vs execution；15 种记忆方法 | Acc、SR、Progress Score、平均步数、token 使用 | 长上下文仍是强基线；记忆在上下文不足/困难任务更有用；可能伤简单任务；修订弱于保留；不同执行域偏好不同记忆形式 | 新预印本（NeurIPS 2026 接收）；任务/域覆盖；不同方法实现与预算；不是仓库级 coding |
| [VibeMemBench](https://arxiv.org/abs/2609.23570)（2026） | 111 个 coding target，来自 90 个 SWE-rebench V2 仓库；3,634 条目标仓库历史轨迹；5 个 held-out solver；memory on/off 配对 | task resolution（执行测试）、paired Δ、solver tokens、steps；target-level bootstrap | 直接注入经参考设置验证有用的经验可改善部分 solver；但现有记忆系统在 12 个配对中 11 个未能超过 memory-off | 参考设置筛选/冻结经验可能偏向可迁移经验；只记 solver token，不记 memory-side token；预印本 |
| [SWE-Bench-CL](https://arxiv.org/abs/2507.00014)（2025） | 按时间顺序组织的 SWE-Bench Verified 任务序列；按仓库形成任务流；记忆开启/关闭协议 | 平均准确率、forgetting、forward/backward transfer、tool-use efficiency、Composite CL score、CL-Fβ | 将编码 agent 当作持续学习者，测经验积累与遗忘 | 论文是 proposed protocol/benchmark，不是已验证的广泛结论；任务排序/课程与仓库选择影响结果；需避免泄漏 |

### 5.2 VibeMemBench 的评测模板（最贴近编码 agent 记忆）

**[来源]** VibeMemBench 的核心协议：

- 对同一 target、同一 solver，在固定 agent、工具、沙箱和预算下，比较 memory-off 与 memory-on；target 仅在注入历史经验使参考设置下的可执行结果改善时才保留。
- 主指标 Resolved：target-seed 运行是否通过声明的测试 predicate；paired effect = p_on − p_off；区间以 target 为单位重采样 4 个 seeds，做 10,000 次 bootstrap。
- 同时记录 solver 的输入/输出 token 与步数；论文明确指出该协议不记录 memory-side token consumption。
- 结果：直接注入 frozen verified experience 在 5 个 held-out solver 的 4 个上提高 1.1–4.5 个百分点，并降低全部 5 个的步数；但四个现有记忆系统构造/检索经验的 12 个 solver–system 组合中，11 个未超过匹配的 memory-off 基线。

[VibeMemBench 2026, §3–§4](https://arxiv.org/abs/2609.23570)

**启示：** 需要分开报告 oracle/verified experience 的上界与 memory system 自己构造/检索经验的现实效果；两者差距是系统研究的主要空间。不要让评测只报召回率或记忆命中率。

### 5.3 EvoMemBench 与 SWE-Bench-CL 的时间/持续学习指标

**[来源]** EvoMemBench 的执行类指标：

\[
\mathrm{SR}=\frac1N\sum_{i=1}^N \mathrm{Success}(i),\qquad
\mathrm{PS}_i=\frac1{T_i}\sum_{t=1}^{T_i}\mathrm{Pass}(i,t),\qquad
\mathrm{PS}=\frac1N\sum_{i=1}^N \mathrm{PS}_i.
\]

其中 T_i 是任务 i 的 evaluated turns/execution checkpoints，Pass(i,t) 是第 t 个检查点是否通过；此外报告平均步数与 token 使用。[EvoMemBench 2026, Appendix A.2](https://arxiv.org/abs/2605.18421)

**[来源]** SWE-Bench-CL 以 a_{i,j}=经历任务 i 后在任务 j 上的成功率，定义了平均准确率、遗忘和 forward transfer：

\[
\mathrm{ACC}=\frac1N\sum_{j=1}^N a_{N,j},
\qquad
\mathrm{F}=\frac1{N-1}\sum_{j=1}^{N-1}\left(\max_{1\le k\le j} a_{k,j}-a_{N,j}\right),
\qquad
\mathrm{FT}=\frac1{N-1}\sum_{i=1}^{N-1}\left(a_{i,i+1}-\bar a_{0,i+1}\right).
\]

其中 ā_{0,j} 是任务 j 的 zero-shot 成功率；论文还报告 BWT、tool-use efficiency 与 CL-Fβ。注意这些是论文提出的评测协议；应把它们当作候选指标，而不是已验证的唯一正确指标。[SWE-Bench-CL 2025, §7](https://arxiv.org/abs/2507.00014)

### 5.4 常见陷阱

1. **把 recall 当 utility。** LongMemEval 显示 recall 好仍可能不会用；VibeMemBench 显示历史中存在有用经验与记忆系统能交付有巨大差距。[LongMemEval 2024](https://arxiv.org/abs/2410.10813)、[VibeMemBench 2026](https://arxiv.org/abs/2609.23570)
2. **没有 memory-off / 匹配预算对照。** 没有基线就无法归因；没有 matched irrelevant-memory 对照就无法排除 token/干扰效应。
3. **只报成功、不报成本。** VibeMemBench 明确不记录 memory-side tokens；MemoryTax 指出记忆构建成本可能高于整次 full-context；EvoMemBench 也记录 token/steps。应报告 cost-per-success、memory build/retrieval tokens、latency。
4. **长上下文是最强基线之一。** EvoMemBench 发现 long-context baselines 仍高度竞争；记忆并非无条件更好，且可能伤简单任务。
5. **记忆修订/过期。** EvoMemBench 发现现有方法在 revision 上弱于 retention；LongMemEval 将 knowledge updates 作为五能力之一。需要测试旧信息被更新后，agent 是否使用新版本。
6. **LLM judge 偏差与基准依赖。** AgentRewardBench 的 1,302 条 web 轨迹中，没有单一 LLM judge 在所有基准上最好；rule-based 也常低估成功。Agent-as-a-Judge 虽有较高人评对齐，但仍需独立校准。
7. **基准污染、测试过拟合、时间泄漏。** 若用目标仓库未来历史构造经验，或用 SWE-bench 的公开测试做记忆，容易把见过答案误当记忆泛化。应冻结任务/仓库/时间切分、留出仓库，并报告 seed 与多次独立运行。[设计建议] 结合 [SWE-Bench-CL 2025](https://arxiv.org/abs/2507.00014) 的时间流和 [VibeMemBench 2026](https://arxiv.org/abs/2609.23570) 的 held-out solver 设计。
8. **把项目记忆的警告历史当因果收益。** PROJECTMEM 的六个月自研究（27 个项目、3,228 个事件）报告 86/427 个有记录 fix 的 issue 曾先有失败尝试；作者明确说这些历史是候选警告，不是警告阻止了失败的证据。[PROJECTMEM 2026](https://arxiv.org/abs/2606.12329)

---

## 6. 主要来源

- 步骤/过程/价值：[AgentBoard 2024](https://arxiv.org/abs/2401.13178)、[SWE-bench 2023](https://arxiv.org/abs/2310.06770)、[τ-bench 2024](https://arxiv.org/abs/2406.12045)、[Let's Verify Step by Step 2023](https://arxiv.org/abs/2305.20050)、[Math-Shepherd 2023](https://arxiv.org/abs/2312.08935)、[PRMBench 2025](https://arxiv.org/abs/2501.03124)、[ProcessBench 2024](https://arxiv.org/abs/2412.06559)、[Rewarding Progress 2024](https://arxiv.org/abs/2410.08146)、[AgentPRM 2025](https://arxiv.org/abs/2502.10325)、[GiGPO 2025](https://arxiv.org/abs/2505.10978)、[GAE 2015](https://arxiv.org/abs/1506.02438)、[MemQ 2026](https://arxiv.org/abs/2605.08374)、[Shapley Counterfactual Credits 2021](https://arxiv.org/abs/2106.00285)、[Counterfactual Shapley Credit Assignment 2026](https://arxiv.org/abs/2607.16999)
- LLM 裁判/校准：[Agent-as-a-Judge 2024](https://arxiv.org/abs/2410.10934)、[AgentRewardBench 2025](https://arxiv.org/abs/2504.08942)、[Judging LLM-as-a-Judge 2023](https://arxiv.org/abs/2306.05685)、[G-Eval 2023](https://arxiv.org/abs/2303.16634)、[Language Models (Mostly) Know What They Know 2022](https://arxiv.org/abs/2207.05221)、[Semantic Uncertainty 2023](https://arxiv.org/abs/2302.09664)
- 检索/引用/归因：[RAGAS 2023](https://arxiv.org/abs/2309.15217)、[ARES 2023](https://arxiv.org/abs/2311.09476)、[AttrScore 2023](https://arxiv.org/abs/2305.06311)、[ALCE 2023](https://arxiv.org/abs/2305.14627)、[RAGChecker 2024](https://arxiv.org/abs/2408.08067)、[ContextCite 2024](https://arxiv.org/abs/2409.00729)、[Lost in the Middle 2023](https://arxiv.org/abs/2307.03172)、[Self-RAG 2023](https://arxiv.org/abs/2310.11511)、[Evaluating Verifiability 2023](https://arxiv.org/abs/2304.09848)
- 记忆基准与编码 agent：[LoCoMo 2024](https://arxiv.org/abs/2402.17753)、[LongMemEval 2024](https://arxiv.org/abs/2410.10813)、[MemoryAgentBench 2025](https://arxiv.org/abs/2507.05257)、[EvoMemBench 2026](https://arxiv.org/abs/2605.18421)、[VibeMemBench 2026](https://arxiv.org/abs/2609.23570)、[SWE-Bench-CL 2025](https://arxiv.org/abs/2507.00014)、[MemoryTax 2026](https://arxiv.org/abs/2610.29823)、[PROJECTMEM 2026](https://arxiv.org/abs/2606.12329)、[Mem0 2025](https://arxiv.org/abs/2504.19413)

> 2026 年条目均为 arXiv 预印本（部分仅有作者自评结果）；引用时保留年份/预印本性质，不要把预印本数字当行业定论。

---

## 7. 对 dsh-copilot-memory 可直接实现的评价接口

> **本节全部是 [设计建议]，不是论文规范。** 目标是把上面的方法变成可记录、可审计、可离线验证的最小数据面；不要求首版就运行 PRM/Shapley/强化学习。

### 7.1 逻辑记录

#### (1) RunOutcome：所有评分的锚点

~~~ts
interface RunOutcome {
  runId: string;
  taskId: string;
  repo: string;
  commit: string;
  split: "train" | "dev" | "heldout" | "stream";
  variant: "memory_off" | "memory_on" | "ablate" | "matched_irrelevant";
  seed: number;
  model: string;
  agentVersion: string;
  success: boolean;
  tests: Array<{ id: string; required: boolean; passedBefore: boolean; passedAfter: boolean; }>;
  progress: number;             // 0..1, 任务势函数/检查点
  tokens: { solverIn: number; solverOut: number; memoryBuild: number; memoryRead: number; };
  steps: number;
  wallMs: number;
  startedAt: string;
  evidenceRefs: string[];       // 日志、补丁、测试输出、截图/会话片段
}
~~~

**要求：** memory_off 与 memory_on 必须是同一 task/commit/model/seed/budget；ablate 只改变目标记忆。memoryBuild/memoryRead 不能省略（VibeMemBench 的公开协议不记录 memory-side token，这是设计时应补的缺口）。

#### (2) StepAssessment：每一步的方向与证据

~~~ts
type Direction = "closer" | "farther" | "same" | "unknown";
type Basis = "test" | "milestone" | "prm" | "judge" | "self_report" | "derived";

interface StepAssessment {
  id: string;
  runId: string;
  step: number;
  stateBeforeRef: string;      // 文件树/数据库/输出摘要的哈希
  stateAfterRef: string;
  goalRef: string;
  pBefore: number;             // 未取历史 max 的原始进度
  pAfter: number;
  delta: number;               // pAfter - pBefore
  direction: Direction;
  basis: Basis;
  confidence?: number;         // 0..1，必须经过校准才可用于门控
  uncertainty?: {
    method: "bootstrap" | "semantic_entropy" | "ensemble";
    value: number;
    alpha?: number;
  };
  signals: Array<{
    name: string;              // e.g. "tests", "PAV", "PRM", "rubric"
    value: number;
    verifier: string;
    verifierVersion: string;
    evidenceRefs: string[];
  }>;
  cost: { tokensIn: number; tokensOut: number; toolCalls: number; wallMs: number; };
  createdAt: string;
  notes?: string;
}
~~~

**默认算法：**

1. **先跑确定性验证器。** 若测试/类型检查/静态检查可执行：p_t = passedRequiredChecks / totalRequiredChecks；同时记录 regression = count(previousPassNowFail)。delta = p_after − p_before；若 regression > 0，直接判 farther（即使总通过率上升，也要在 notes 标出回归）。
2. **其次里程碑。** 将目标分解为 g_1…g_K；用任务特定检查器给 f(s_t,g_k)∈[0,1]；保存原始 p_t = (1/K)Σ f，另外保存 r_t = max_{i≤t} p_i 仅用于与 AgentBoard 对齐。
3. **PRM/PAV/LLM 只作辅助通道。** 对 basis="prm" 的结果，direction 必须标 unknown，除非另有从 PRM 校准的 progress 模型；PRM correctness 不能直接当 Δp。
4. **方向判定：** delta > τ → closer；delta < −τ → farther；|delta| ≤ τ 且 confidence 足够 → same；否则 unknown。τ、confidence 阈值按任务配置，并记录在评估报告中。
5. **冲突处理：** 确定性测试与 judge 冲突时，以测试为主，judge 作为 signals 保留，不平均成一个无来源的分数；不得把多个 basis 的分数直接相加，除非权重预先注册并做过校准。

#### (3) RecallAttribution：一条记忆从暴露到因果

~~~ts
interface RecallAttribution {
  id: string;
  runId: string;
  stepId: string;
  memoryId: string;
  memoryVersion: string;
  queryHash: string;
  rank: number;
  injectedTokens: number;
  placement: "system" | "user" | "tool_result" | "other";
  exposed: true;
  use: {
    cited: boolean;
    support: "entailed" | "contradicted" | "not_entailed" | "unknown";
    claimRefs: string[];
    judge?: { model: string; version: string; score: number; };
  };
  counterfactual?: {
    design: "paired_ablation" | "randomized" | "coalition";
    baselineRunId: string;
    interventionRunId: string;
    outcomeDelta: number;       // Y(with) - Y(without)
    costDelta: { tokens: number; steps: number; wallMs: number; };
    ci95: [number, number];
    seeds: number;
    budgetMatched: boolean;
  };
  effectLabel: "supported" | "misled" | "neutral" | "unknown";
  waste: boolean | "unknown";   // exposed 且无 use 证据且 neutral，仅作提示
  evidenceLevel: "exposed" | "used" | "causal";
  confounders: string[];
  notes?: string;
  createdAt: string;
}
~~~

**默认算法：**

1. **Exposure 在召回时自动记录。** 记录 memoryId、版本、rank、token 数、注入位置、queryHash；即使模型没读也要有记录。
2. **Use 只做代理。** 用 claim 级 entailment/引用匹配判断是否被使用；若模型不引用，可做小样本 judge，但必须标 evidenceLevel="used" 或 "exposed"，不能标 causal。
3. **Causal 抽样运行。** 对高价值/高风险 recall（例如会改变文件修改、命令、最终答案）以一定采样率执行 paired_ablation：同一状态、同 seed、同预算、仅移除 m；若预算敏感，再加 matched_irrelevant 分支。计算 ΔY 与 CI。
4. **标签：** ci95[0] > 0 → supported；ci95[1] < 0 → misled；CI 包含 0 且样本足够 → neutral；无 counterfactual/样本不足 → unknown。waste 只在 exposed、无 use、neutral 时为 true，并同时报告 token 成本。
5. **多记忆：** 单条消融默认；只有离线评估才对 coalition 采样并估计 Shapley，避免在线 2^n 运行。

#### (4) StrategyValue：局部信用与全局价值分开

~~~ts
interface StrategyValue {
  id: string;
  subject: { kind: "memory" | "retrieval_policy" | "prompt_strategy"; id: string; version: string; };
  scope: { repo?: string; taskType?: string; difficulty?: string; model: string; };
  estimator: "mc" | "td" | "gae" | "pav" | "gigpo" | "memq" | "shapley" | "paired_ablation";
  baseline: "memory_off" | "matched_irrelevant" | "previous_version";
  horizon?: { gamma: number; lambda?: number; depth?: number; };
  value: { estimate: number; se?: number; ci95?: [number, number]; n: number; };
  assumptions: string[];
  status: "experimental" | "validated" | "deprecated";
  updatedAt: string;
  expiresAt?: string;          // 过期/跨项目失效
}
~~~

**默认更新：**

- **全局：** J(s)=E_task[Y(τ_s)−λ·C(τ_s)] 相对 baseline 的配对差；按 repo/taskType/model 分层，报告 n 与 CI。没有配对或样本不足时 status="experimental"。
- **局部：** 若可从状态继续采样，G_t=Σγ^{k−t}r_k，Q^MC=mean(G_t)；有可靠 V 时可用 GAE 的 A_hat。没有可靠奖励/价值模型时，不把 LLM 分数写入 value.estimate。
- **MemQ 路径（可选，离线）：** 记录 ProvenanceEdge { parentMemoryId, childMemoryId, taskId, stepId, relation:"retrieved_during_creation", createdAt }；用原论文公式更新 Q；额外保存 edgeSemantics="exposure"，不把它标为因果。
- **因果路径（推荐用于晋升/删除）：** 用 paired_ablation 或随机化 inclusion 估计 Δ_m；必要时用 Shapley/coalition 离线分解。把 estimator="paired_ablation" 与 estimator="memq" 的结果分开，不混为同一可信度。
- **稳定规则（设计建议）：** 不维护一个跨任务、跨仓库、永不过期的单一记忆分。保存 (subject, scope, model, version, time) 维度的估计；过期重新采样；负结果保留用于审计。

#### (5) LearningCurvePoint：按时间而不是按一次跑分

~~~ts
interface LearningCurvePoint {
  round: number;
  taskIds: string[];
  tasksSeen: number;
  model: string;
  memoryPolicyVersion: string;
  successOn: number;
  successOff: number;
  deltaSuccess: number;
  meanProgress: number;
  tokensPerSuccess: number;    // solver + memory build + memory read
  stepsPerSuccess: number;
  memoryStoreSize: number;
  retrievalRate: number;
  retentionProbe: number;      // 重跑旧任务后的成功/进度
  ci95?: [number, number];
  notes?: string;
  createdAt: string;
}
~~~

**默认算法：**

1. 按仓库/时间顺序流式执行任务；每轮同时跑 memory-off 与 memory-on 配对，更新 successOn、successOff、deltaSuccess。
2. 每轮后抽取固定的旧任务 probe 重跑，估计 retention 与 forgetting；按 SWE-Bench-CL 的定义报告 ACC、F、FT（见 §5.3），并另报 U_t=successOn_t−successOff_t、cost-per-success 与 memory-side token。
3. 以任务/仓库为单位做 bootstrap；不要用 step 数作为独立样本。至少多次 seed；如果只运行一次，输出明确标 n=1，不报显著性。
4. **阶段门控（设计建议）：** (a) 确定性测试/回归先通过；(b) 配对 memory-on 的 CI 下界 > 0 且成本可接受；(c) 不损害 PASS_TO_PASS/回归测试；(d) 在 held-out repo/time window 上复现；(e) judge/PRM 与人工标注校准。未满足则保持 experimental，不要自动提升为长期记忆。
5. 记录负样本/无收益样本与 memory_off 结果；不要只保留成功轨迹。

### 7.2 最小实现顺序（设计建议）

1. **Phase 0（无模型/低成本）：** RunOutcome + StepAssessment（仅确定性测试/里程碑 + 回归检测）+ recall exposure 日志。先把方向、证据、成本记全。
2. **Phase 1（离线验证）：** 加 RecallAttribution.use（claim entailment/引用），并抽取 5–10% 高价值 recall 做 paired_ablation；加 LearningCurvePoint 与 memory-off 对照。
3. **Phase 2（可选信用）：** 离线建 provenance DAG，按 MemQ 公式更新 Q；用 GAE/PAV 只作为实验性 estimator；保留 edgeSemantics="exposure"。
4. **Phase 3（因果晋升）：** 对拟晋升为长期策略/规则/记忆的项目做随机化 inclusion 或 Shapley 离线归因；只有通过配对因果验证且成本可接受的条目进入 validated。

**一句话落地：** 把每次执行变成可执行结果 + 带符号步骤证据 + 召回暴露/使用/反事实三层记录 + 时间序列，再把 PRM、LLM judge、MemQ、Shapley 作为可插拔估计器；不要让任何一个估计器独占有用/无用的最终判定。
