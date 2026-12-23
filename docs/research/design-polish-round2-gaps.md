# 设计打磨 Round 2：修订后的完整性、可实施性与规范一致性复审

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 日期：2026-12-22
- 角色：独立红队 · 完整性与设计质量复审（fresh eyes；polish-r2-gaps）
- 范围：仅审阅修订后的设计、ADR、规范基线与术语表；只新增本审计文件，不修改任何设计文档、ADR、术语表或代码。
- 审阅对象：[规范基线](../design/memory-design-normative-baseline.md)（下称「基线」）、[ADR-0013](../adr/0013-process-evaluation-zero-question.md)（「ADR-13」）、[过程评价设计](../design/agent-process-evaluation-design.md)（「评价设计」）、[完整能力设计](../design/memory-complete-capability-design.md)（「能力设计」）、[V2 自递归设计](../design/memory-self-recursive-improvement.md)（「V2」）、[ADR-0012](../adr/0012-self-recursive-memory-loop.md)、[GLOSSARY](../../GLOSSARY.md)，并与 Round 1 三份审计（[完整性](../research/design-polish-round1-capability-gaps.md)、[数学](../research/design-polish-round1-eval-math.md)、[可行性](../research/design-polish-round1-feasibility.md)）交叉核对。
- 代码抽查：`packages/memory/src/`（schema v9，`ledger.ts:9`）与工具注册（`tools.ts`），仅用于核对文档对现状的陈述，不作为本轮修改对象。

## 0. 总裁定

**第 1 轮的大部分核心修订确实已落入正文**：对象拆成 `MemoryRecord` / `MemoryUnitView` / `DerivedView` / `TaskState` / `ReflectionEpisode`；进度改为区间与独立 `requiredRegression`；`wasted` 降为 `costFlag`；曝光/使用/效果/内容真值拆轴；inclusion/matched/use 估计量区分；return/shaping 修正；独立 trial 与 proper score/隔离校准；统一评测臂与非劣 Go 门；`ClarificationGate` 与按类型冲突裁决；权限矩阵；CAP-01..17 合同表。Round 1 的 C1–C10 中，**方向和大部分条文已修**。

**但按本轮标准——「完整、可实施、可验收、无自相矛盾」——仍不能签收为 complete/implementable design，也不是只剩文字润色。** 仍有 4 项 Critical 与 6 项 High 的结构性缺口：规范层级本身互相冲突；三轴状态机没有闭合；记忆价值/置信更新/信用分摊的核心公式缺失或与触发条件冲突；决策模型没有持久裁决记录且研究稿与规范对「未校准能否裁剪」相反；增长门的指标没有定义；一批被合同引用的记录不在数据模型与删除/导出范围内；P0 能力自己承认仍有未设计项，同时 §7 又宣称已持平。

### 0.1 优先级总表

| ID | 级别 | 主题 | 主要位置 | 一句话结论 |
|---|---|---|---|---|
| R2-01 | Critical | 规范优先级自相矛盾；ADR-13 仍是「待确认」，V2/ADR-0012 既被列为规范又被声明非规范 | ADR-13 L3/L15/L27/L37；基线 L7-L12/L32；V2 L3；ADR-0012 L3 | 实现者无法确定发生冲突时听谁的；必须先收敛为一个无环、自洽的规范序 |
| R2-02 | Critical | `evidenceTier`/`governance`/`validity` 三轴没有状态转移表；`provisional` 与 `active` 旧口径残留；缺 `pinned`/`epistemicStatus` 字段与类型→表映射 | ADR-13 L16；能力 L33-L51/L88-L101；V2 L146-L172；GLOSSARY L36；基线 L21 | 召回资格所需的状态组合、初始值与升降级路径不可实现 |
| R2-03 | High | `ClarificationGate` 在「与独立验证冲突」分支无解；无接收者/超时/阻挡语义；无对应记录表 | 评价 L279-L283/L289-L295；评价 §3 无该记录 | 极端问句可能问了也无法改变决定，且无法落账、删除或导出 |
| R2-04 | Critical | 记忆价值公式、置信/后验更新、自主性预算没有定义；目标设计、V2 与能力设计口径不一致 | 能力 L191；V2 L197；目标设计 L139；基线 L10/L21 | 排序、保留、探索、`pinned` 保护与预算都无法计算和验收 |
| R2-05 | High | `memory_credit` 分摊公式与「无显式使用的因果 supported/misled」互斥；`u(m)`、`independence`、高置信阈值、share 分母规则缺失；仍使用已废弃 `evidenceLevel` | 评价 L146/L149/L157-L159/L232/L303 | 最关键的正/负信用在合法路径上算不出，或算错归属 |
| R2-06 | High | 决策模型无 `DecisionRun` 持久记录/校准来源；研究稿仍允许「未校准只用于裁剪/过滤」，与规范相反；CAP-11 证据等级过高 | 评价 L212-L215、§3；决策调研 L29/L74；能力 L125/L151 | 无法校准/回放/失效；未校准门控的承诺在实现文档中仍被抵消 |
| R2-07 | High | 增长/DoD 指标只有名字，没有分子/分母/窗口/归因规则 | 评价 L328；能力 L192；V2 L242；V2 L240 仍保留旧「或」条件 | Go/No-Go 无法由 harness 唯一计算，做题者可自行选有利口径 |
| R2-08 | High | 逻辑数据模型不闭合：合同引用的多张表/规则没有 schema 条目；删除、保留、导出、重建依赖不完整 | 评价 L221-L246/L332-L338；能力 L115-L131/L145-L155；V2 L83-L95 | 无法建迁移、无法证明「删除零残留」与导出 round-trip |
| R2-09 | High | P0 自己承认有未设计项，§7 仍称「已持平或领先」；CAP 表的证据等级与验收状态混写；P1 仍只有名词 | 能力 L111/L115-L131/L182-L185/L191 | 违背「合同/验收先行」，仍是不可验收的完成声明 |
| R2-10 | High | GoalSpec 混合权威/变更触发未定义；推断目标仍产出可进入闭环的方向；步骤推导边界与并行工具不确定 | 评价 L41-L45/L63-L72/L92-L94 | 目标/步骤可被推断器自己的错误惩罚正确行为 |
| R2-11 | High | 进度与统计仍缺：覆盖率门只约束 stalled；`SE_pair` 无估计协议；`U`/`costNorm`/伤害 `H` 缺默认；`outcomeClass` 枚举只在非规范 V2 | 评价 L81-L85/L98-L110/L228；V2 L88 | 评价方向、成本效用与结果归类不可唯一计算 |
| R2-12 | Medium | 参数只有「R0 冻结」，没有登记表、默认值与未校准时行为；judge 预算两处口径不同 | 评价 L212/L252/L339；能力 L191；V2 L172 | R0 未跑前无法实现；R0 未冻结前无法验门（循环） |
| R2-13 | Medium | 自动决定（晋升/降级/校准失效/预算调整）的写入者、记录表与回滚点未完整落到组件和表 | 能力 L64-L75/L100-L101；评价 L304；V2 L188 | policy engine「唯一写入者」只有口号，没有审计/回放记录 |
| R2-14 | Minor/Medium | 术语与残留旧词：GLOSSARY 的召回归因仍列 `wasted`/`evidenceLevel`；缺新术语；旧文档仍含旧状态名 | GLOSSARY L36/L42/L44；评价 L174/L232 | 文档间仍可各说各话 |

### 0.2 Round 1 已关闭、不再重复报告的事项（供交叉核对）

1. 唯一规范意图与 Superseded 表已建立（但层级本身仍冲突，见 R2-01）。
2. `MemoryRecord`/`MemoryUnitView`/`DerivedView`/`TaskState`/`ReflectionEpisode` 已分离，所有召回/使用/信用引用 `versionId`（但三轴状态机未闭合，见 R2-02）。
3. 区间进度、独立 `requiredRegression`、覆盖率/stalled、`progressRatio` 边界、`informationGain` 不可单独发信用已写入（但覆盖率与方差协议仍有洞，见 R2-11）。
4. `wasted→costFlag`、三轴分离、中性需等价检验、inclusion/matched/use 区分、离线才可反事实、独立 trial、proper score/校准隔离、统一臂与非劣 Go 门已写入（但指标与分摊仍不闭合，见 R2-05/R2-07）。
5. 零提问、`neverAsk`、权限矩阵、按类型冲突表、`ConflictCase` 文本、`ClarificationGate` 文本、五视图、CAP 合同表已出现（但闸门逻辑、记录与若干合同仍未闭合，见 R2-03/R2-08/R2-09）。
6. 文档已明确当前 schema v9 没有新表、没有 HostVerificationService、没有反事实 API、只有 3 个工具；本轮抽查与之一致（§5）。

---

## 1. Critical findings

### R2-01｜规范优先级自相矛盾，且「有效的规范」与「历史轨迹」标签互相打架

**证据**

- ADR-13 L15 写：`ADR-0013 → 规范基线 → ADR-0012 → ADR-0011 → 修订后的评价/能力设计`；但基线 L7-L11 写：`ADR-0013 → 过程评价设计 → 完整能力设计 → ADR-0012/V2 → ADR-0011/目标设计`。两份最高优先级文件给出**不同的第 3–5 位**。例如 V2 与评价设计、能力设计冲突时，按 ADR-13 是 V2 优先，按基线是评价/能力优先。
- 基线 L10 把「ADR-0012 与 V2 中未被修订的部分」列为规范第 4 位；ADR-13 L27 也说 ADR-0012 其余原则继续有效。但 [V2 L3](../design/memory-self-recursive-improvement.md#L3) 写「非规范历史文件……只作历史轨迹，不作实现/验收依据」，ADR-0012 L3 同。若它们真非规范，则 V2 里**唯一详细描述**的反思报告字段（§4.3）、技能 `trustTier` 分级、晋升证据阶梯等都没有规范落点；若它们对未修订部分继续规范，则两处「不作依据」的头部声明必须删改。
- ADR-13 L3 状态仍是「提议（第 2 轮修订，待确认）」，L37 又说「尚未实现；R0 需要先做……」，而 L15 写「在 ADR 正式接受前不得实现冲突条款」。谁是接受者、何谓正式接受、未接受前哪些条款可开工，均没有定义；零提问又禁止把批准抛给用户。结果要么无人能合法启动实现，要么实现者忽略「正式接受」条件。
- 基线 L11 仍把旧 [目标设计](../design/memory-world-value-model-target.md) 列为第 5 位规范；该文件 L139 仍写旧记忆价值启发式 `sourceTrust × freshness × status + 明确反馈`，与 V2 §6.5 的结果信用更新、能力 L191「memory value 权重公式未设计」三方并立。基线 Superseded 表只覆盖 D8–D12 等「对应段」，没有逐段标注的旧目标文档仍会被实现者引用。

**为什么阻塞**：实现与验收遇到任何跨文档冲突，必须能机械地得出唯一条款。现在连读取哪份优先级表都不唯一，前面所有公式的「规范」地位都不稳。

**必须的修订**

1. 写**一份**优先级表，其他文件只链接它，不重复排序。建议：决策记录（ADR-13，状态改为「已作为设计基线生效，取代……；实现批准另列」）→ 基线（仅冲突规则）→ 评价设计 → 能力设计 → V2 中逐条标为仍生效的条款；ADR-0012/0011/目标设计全部移出规范序，只作历史。
2. 对 V2/ADR-0012 二选一：若继续规范，删除「非规范历史文件」头部并逐段标 `Superseded by`；若只作历史，把仍被引用的反思报告字段、trustTier、晋升阈值结构、记录字段搬入评价/能力设计，其他文件不得再把它们当规范依据。
3. 给 ADR-13 一个明确状态与生效范围；若要保留「待确认」，必须说明设计阶段可开工到哪一步、谁可在不询问用户的情况下接受，以及不能把「提议」当验收依据。
4. 把旧目标设计整篇移出规范序，或在每段以注释标 Superseded；不要仅靠「对应段」口头覆盖。

**验收**：脚本检查所有规范文件中的优先级引用只来自基线；构造 3 个跨文件冲突夹具（V2 vs 评价、ADR-0012 vs 基线、目标设计 vs V2）均得到唯一答案；不存在「非规范」文件同时被列为依据。

### R2-02｜三轴状态机只给了字段，没有给合法组合、初值、转移与展示语义

**证据**

- ADR-13 L16 与能力 L42-L51 定义 `evidenceTier∈{candidate,provisional,established}`、`governance∈{active,disputed,superseded,retired,rejected}`、`validity∈{current,expired,invalidated,stale}`，并规定 `recallEligible = active ∧ current ∧ tier∈{provisional,established}`。
- 但 V2 L146-L172 仍写「`provisional` 可被召回；单次验证→provisional；多次独立/复用→active/established」，把成熟度与治理压回旧梯子；[GLOSSARY L36](../../GLOSSARY.md#L36) 还写暂定生效「不是 active/已证实」，与「provisional 必须处于 governance=active 才能被召回」直接相反。基线 Superseded 表只删了 V2「低分不删 active / 永不退」，**没有标掉这套 active(established)/provisional 梯子**。
- 没有定义：`candidate` 的 `governance` 是 `active` 还是别的？系统生成 provisional 时是否自动写 `governance=active`？`active` 与 `tier=established` 何时解耦（如 provisional 能否 active）？降级是改 tier、改 validity、改 governance，还是三者组合？pinned 规范值在降级/退役时的豁免如何由字段表达？
- 能力 L42 的 `MemoryRecord` 字段表没有 `pinned`/`normativePriority`，也没有 `epistemicStatus`；但 L100 要求「规范值 pinned」不被降权/归档，L77/ADR-13 L23 要求 `epistemicStatus` 与 `authorityClass` 正交。无字段承载则规则无法落地。
- 能力 L35 `recordKind` 只有 `commitment|rule|prediction`，而 L36 `memoryType` 有 `fact|decision|preference|constraint|procedure|rule|hypothesis|prediction` 8 类；哪类事实进 `commitments`、哪类进 `world_rules`、哪些根本不应成为 `MemoryRecord`、`hypothesis` 与 `prediction` 如何区分，没有映射表。

**必须的修订**

- 新增「状态机与合法三元组」表，逐项列出允许组合、初值、触发事件、写入者、记录的 `decisionCode`/`policyVersion`、召回资格、UI 标签与降级/恢复路径。至少区分：`candidate(governance=active? evidenceTier=candidate)`、`provisional-active`、`established-active`、`disputed`、`stale`、`retired`。
- 明确 `pinned`/`normativePriority`/`epistemicStatus` 进入 `MemoryRecord`；pinned 的豁免只限用户/宿主明确规范，不豁免安全删除与 scope/secret。
- 给 `memoryType → recordKind/表 → 权威/派生` 的映射与反例（如用户画像/进度/反思不是 MemoryRecord）。
- 统一 GLOSSARY 的「暂定生效」：记录层面是 `governance=active, evidenceTier=provisional`；UI 文案可叫「暂定生效」，但不得再写「不是 active」。

**验收夹具**：①单次验证通过生成 `tier=provisional, governance=active` 且可召回、带标签；②第二次独立路径后 `tier=established`；③反例到来时验证只发生一次合法转移且旧 `versionId` 信用不迁移；④pinned 规范低使用率不被归档；⑤模型推断不生成 user-scope 敏感记录；⑥同一 `logicalId` 的所有历史组合可回放。

### R2-04｜记忆价值/置信更新/自主性预算没有可计算公式，文档互相矛盾

**证据**

- 能力 L191 自己把「memory value 权重公式」列为仍未设计、需 R0 冻结的前置；但 L100 要求 pinned 不受记忆价值影响，基线 L21 说「低分只影响排序」，评价 L304 让 `promotionPolicy` 用证据与信用晋升。没有公式，这些规则都无法计算。
- 三方口径不同：目标设计 L139 仍保留旧启发式 `sourceTrust × freshness × status` 并叠加强反馈；V2 L197 写「后验『被使用后带来正结果』概率 × 独立性折扣 − 负结果损失；按曝光次数归一化，带先验与冷启动探索」；评价设计只定义 `memory_credit` 事件与分摊，没有把它汇总成 value 的公式，也没有把 value 与 `confidenceInterval`、`evidenceTier`、`memory_meta` 可靠度、`autonomy budget` 连接。
- 没有任何自动更新置信/后验的算法：正面/负面 credit 到来后 `confidenceInterval` 如何变？n 如何累计？多类（supported/misled/neutral/unknown）如何进后验？近期漂移如何衰减？自主性预算的额度、消耗、熔断与恢复规则是什么？
- 目标设计仍被基线列为第 5 位，Evaluation §9 没有把旧启发式明确 deprecated。

**必须的修订**

- 给唯一、版本化的记忆价值定义（至少写出输入、先验、去重单位、归一化、冷启动、未知处理、pinned 例外、更新与回滚）；区分「检索排序用的 value」「证据置信」「晋升后验」「自主性预算」四个量，禁止互相替代。
- 写出 credit → 置信/证据档/后验的更新规则（即使权重留到 R0，也要给函数结构与缺省安全行为）。
- 写出 autonomy budget 的最小状态机：按 `{source/generator, scope, type}` 的额度、消耗事件、连续误报/校准漂移的熔断阈值（可为空/保守默认）、降档与恢复路径、全局 pause 的最后兜底顺序。
- 旧目标设计的记忆价值段标 Superseded 或删除引用。

**验收**：给定一组 credit 事件与版本，能从原始事件复算 value/置信/预算；pinned 永不被 value 归档；冷启动新记忆有探索配额且不因 n=1 高价值；未校准模型输出不影响 value。

---

## 2. High findings

### R2-03｜`ClarificationGate` 的事实分支无解，且缺记录、接收者与时间语义

**证据**

- 评价 L279 触发条件包含「不可逆高影响动作会被一个与**独立验证或用户明确陈述冲突**的高置信结论驱动，且没有可逆替代」。L281 又规定 `yes` 对事实只增加「用户陈述」证据，**不替代当前验证**。若冲突对象是已完成的独立验证，用户答「是」并不能消除冲突，动作仍不应执行；系统为何要问、问了得到什么、在什么条件下 `yes` 能放行动作，均未定义。
- `高置信`、`高影响`、`不可逆`、`没有可逆替代` 都没有分类或阈值；能力 L64-L75 只说 policy engine/宿主 UI 可读，没有指定谁判定触发、谁选择回退动作。
- 缺少接收者：共享/团队 scope、后台任务、不同 owner 的动作应问哪个用户？`neverAsk` 是用户级还是 scope 级？多用户冲突时谁有权答？
- 没有给超时数值、问句是否阻塞任务、超时前任务能否继续可逆分支、重复/关闭窗口如何计次；`ClarificationGate` 未出现在评价 §3 的记录表，也没有 `scope/sensitivity/retention/export` 与 `anchorText` 脱敏规则。`response.textRef` 可能包含原文，却未进入删除矩阵。
- 回答 `no` 阻止动作并触发修订，但「修订什么记录、由谁写、是否生成 ConflictCase/新版本」未定义。

**必须的修订**：按冲突类型给出触发/回答效果/行动结果三元表；建议事实类冲突不问用户（走验证或安全停止），只有规范/价值类且缺少可逆路径时才可能问；明确例外与原因。补 `ClarificationGate` 表、接收者/作用域、超时值、阻塞语义、触发/关闭的审计、脱敏与删除；定义 `highImpact`/`irreversible` 动作分类来源。

**验收**：①已独立验证的事实冲突不产生问句；②规范偏好冲突若问，`yes` 才可构成确认，`no/无答` 均不执行不可逆动作；③无接收者/无宿主 UI 时安全回退；④同 tree 第二次触发被拒绝且记录 reason；⑤删除后 `anchorText`/回答原文无残留。

### R2-05｜信用分摊公式与合法触发条件互斥，若干变量未定义

**证据**

- 评价 L303 定义：`U_o` 为同一 outcome 中「有使用锚点」的记忆版本；`share(m)=u(m)/Σu(j)`；`credit=clip(y(o)·share(m)·independence(m,o),−1,+1)`。
- 但评价 L146 说 supported 的因果路径「不要求显式 memory_get（可静默有益）」，L157-L159 允许无显式使用的上下文干扰被标 misled/causal；L149 也允许无 use 的 interventional 归因。此时 `U_o=∅`，`share` 无定义，最关键的因果信用无法按公式分配。若把这些情形排除出 `U_o`，又与 §7 总则「supported 给正面 credit、misled 给负面 credit」矛盾。
- `u(m)` 仅说 `∈[0,1]`，没有从 `read_expanded|cited|applied` 到数值的映射；`independence(m,o)` 的取值范围、估计者与如何折扣未定义；`share` 既有 `weight` 又有 `share` 字段，乘积关系未说明；「高置信 misled」阈值未定义；`cause` 的判定者与最小证据未定义。
- 评价 §3 的 `memory_credit` 行仍写 `evidenceLevel(use/effect)`，L174 已宣布 `evidenceLevel` deprecated；记录字段会诱导旧枚举复活。L303 没有说明 `y(o)=+1` 是否仅限 `verified_success`，与 evidential supported 可能并存。
- 跨结果的 share 归因没有定义：同一 outcome 有多个被引用的记忆、且其中部分已经是 previous credit 时，是否重复分摊未定。

**必须的修订**：规定 `u(m)` 的离散到数值映射（或直接改用序数权重表并版本化）；定义 `independence` 的取值/估计与上限；补零分母、未分配信用（unallocated）与多结果去重规则；对 interventional 无显式使用情形给出基于实验臂的分配方法（例如单条臂差/Shapley 预注册），或明确「离线因果只用于阈值/校准，不写 `memory_credit`」，并同步修改 §2.2/§7 的措辞；`memory_credit` 去掉 `evidenceLevel`，改为 `useEvidence`/`effectEvidence`。

**验收夹具**：静默有益被 interventional supported；两条记忆一读一引用成功后按版本化权重分摊；`U_o` 为空时走定义好的 unallocated 分支；正确记忆被误用不给负 credit；同 outcome 重复结算幂等。

### R2-06｜决策模型仍无持久裁决记录与校准生命周期；研究稿与规范相反；证据等级过强

**证据**

- 评价 L212-L215 要求记录 `model/questionVersion/rubricVersion/probability/threshold/abstain`、失败回退与缓存，但 §3 记录表（L221-L236）没有任何 `DecisionRun`/`decision_runs` 或等价表；`evaluation_runs` 只覆盖 LLM 评测，不含每次小判断的答案、阈值、原始概率与 abstain。`calibration_state` 是派生表，没有原始 `DecisionRun` 就不可重建，也无法在模型/题目改版后证明旧校准失效。
- [决策模型调研 L74](../research/decision-models-systemone.md#L74) 仍写「未校准前只允许用于**排序/裁剪/候选过滤**」；评价 L212 与 ADR-13 L24 则规定未校准「不得实际裁掉召回或改晋升」，仅可离线分析/显示建议。研究稿虽被基线列为非规范，但能力 L151 又把 CAP-11 的细节直接指向该文；实现者会照研究稿做隐藏门控。
- 同一调研 L29 明确说 `choice/score` 的具体返回字段「以官方文档为准」，只展示了 `noul` 的返回；能力 L125 CAP-11 却把证据等级写成「官方文档本轮核实」，容易被读成三种题型/适配器契约全部核实。
- Hindsight `hs-decide-1-flash` 仅确认同为 SystemOne 请求风格与可切换模型名的博客说法，没有取得独立请求/响应契约（调研 L10-L17），评价 L211 的「Hindsight 式接口」应只作实验性适配器。

**必须的修订**：新增 `DecisionRun` 记录（id、kind、model、endpointVersion、question/rubric/state/policyVersion、答案、原始值、校准概率、阈值、abstain、fallbackUsed、cost、createdAt，及 scope/retention/export）；补校准状态的输入来源与失效/重建流程；明确 `fallbackUsed=host_llm` 的校准键与禁止用于 gate 的条件；把研究稿 L74 标 Superseded 或改写为与评价 L212 一致；CAP-11 证据等级拆成「请求形状官方核实 / 仅 noul 响应示例核实 / choice-score 未核实 / Hindsight 未核实」。

**验收**：任一决策可回放 `DecisionRun` 与 `policyVersion`；未校准模型对召回集合零影响；模型/题目升级后旧校准记录保留但状态失效；无 API/超时/限流/未知响应形状只回退且入账。

### R2-07｜学习曲线的指标没有定义，Go/No-Go 仍无法唯一计算

**证据**

- 评价 L328 的 Go 条件引用「主结果非劣门 δ、至少一项预注册改善 CI 下界>0、harmful_recall/rollback/safety 不恶化、Brier/ECE 不超、retention/forward-transfer 不退、少提问不单独算成功」，但全文没有给出这些指标的分子/分母/时间窗/单位。
- 能力 L192 与 V2 L242 只列「人工触点率、纠正率、自动晋升精确率、回滚率、有害召回率、负迁移率、学习曲线斜率」。检索三份修订正文，`human_touch_rate`、`correction_rate`、`harmful_recall_rate`、`auto_promotion_precision`、`rollback_rate` 均未定义。Round 1 C10 给出过的分母/窗口建议没有进入规范正文。
- 未定义：正常用户输入与「纠正/接管」如何区分、手工编辑是否计触点、回答极端问句是否计触点；失败/取消任务计入成功率还是单列；每任务多轮/多子代理如何计一次人工触点；自动晋升精确率在 k 个任务后观察、k 由谁定；回滚率的分母是自动变更数还是总变更数；retention 测的是旧记忆可召回还是行为保持；forward-transfer 如何与普通成功率分开。
- V2 §9 L240 仍保留「成功率 CI 下界>0 **或** 每成功成本显著下降且成功率不降」的 OR 口径。虽然基线 Superseded 表说它已被拆分，但它仍被 ADR-0012 L37 引为 DoD；实现者可能引用旧段。

**必须的修订**：在评价 §8 增加「指标字典」表：每个指标的 ID、定义式、分子、分母、单位（任务/turn/100 任务）、观察窗、缺失/取消处理、聚类层级、baseline、Go 阈值来源、是否为主指标；同时明确 `auto_promotion_precision@k` 的 k 与观察规则、回滚/负迁移/retention 的操作定义；V2 L240 标 Superseded 并指向唯一的 Go 条件。

**验收**：harness 无需额外解释即可输出每个 Go 条件所需全部字段；同一运行两套实现得到相同分类；仅成本下降或仅少提问不触发通过；失败/缺失率超门槛时输出 unknown 而非 pass。

### R2-08｜逻辑数据模型不闭合；删除/保留/导出/重建没有逐表矩阵

**证据**

- 评价 §3 的表只列了 `goal_specs`、`progress_states`、`step_assessments`、`trajectory_assessments`、`strategy_assessments`、`task_outcomes`、`recall_events`、`memory_use`、`recall_attributions`、`memory_credit`、`counterfactual_runs`、`evaluation_runs`、`inference_costs`，并笼统写「`reflection_episodes`、`calibration_state`、`memory_meta` 见 V2/能力设计」。
- 但正文其他合同明确要求写入/引用的以下对象**没有自己的表、主键、scope/sensitivity/retention 或写入者**：`ConflictCase`（评价 L295）、`ClarificationGate`（L271-L276）、`DecisionRun`（R2-06）、`world_experiments`（能力 CAP-06 L143、V2 L92）、`world_predictions` 的完整字段、`verification_runs`、`pages`、`observations`、`entities/aliases`、`reflect_runs`、promotion/revision/audit 决定。能力 L137/L139/L141 只给了 pages/observations/entities 的局部字段，没有统一 schema 索引与版本迁移。
- 删除规则（评价 L244）仅写 forget 清 `recall_attributions/memory_credit/calibration 样本/含它的 pages/observations`。但以下同样含该记忆标识/引用或可反推的内容未列入：`recall_events.injected`（含 logicalId/versionId/rank）、`memory_use`（含 logicalId/versionId/anchorRef）、`reflection_episodes`（候选与归因引用）、`step_assessments`/`trajectory_assessments` 的 `evidenceRefs`、`ConflictCase`、`ClarificationGate`、`pages` 的 citations 之外的 HTML/缓存、FTS/vec 索引与缓存、`memory_meta` 统计。若这些要保留为「数字审计」，必须说明可保留的最小字段与去标识化方式，否则与能力 L128/L155/L190「删除零残留」冲突。
- 没有逐表 `retention` 时长、`sensitivity` 等级、导出包含/不包含字段、导入时冲突/版本/独立证据计数规则。评价 L244 只说导出 v2 覆盖脱敏元数据、派生不导出；能力 L128/L155 只给原则。`calibration_state`/`memory_meta` 声称可重建，但没有列出重建所需的原始输入表与字段（尤其决策模型的原始输出、污染标记、split 分配）。
- 评价 §3.0 L242 的「所有新表」范围并未枚举；V2 L85-L95 的字段与评价 §3 字段多处不同（如 `memory_credit.signal` 含 `user_confirmed`，评价已改为 supported/misled 归因；`recall_events` 字段名和版本引用不同）。

**必须的修订**：在规范文件里放一份唯一的「逻辑记录目录」（每表：用途、PK/幂等键、FK/版本、scope、sensitivity、retention、写入者、是否派生、导出/导入、删除/匿名化动作），并让 V2 §3 的旧字段表标 Superseded；补删除矩阵（forget/retract/archive/delete task/delete session/user erasure）与导出 v2 字段白名单；列 derived 表的输入依赖与重建算法。

**验收**：任一合同引用的记录都能在目录中找到；每个新表至少有一个越权/删除/过期/导出导入测试；forget 后对 SQLite/FTS/向量/缓存/回执/导出做零内容残留检查；重建 `calibration_state` 与原始 `DecisionRun`/预测结算一致。

### R2-09｜P0 仍有未设计项，却仍出现「已持平或领先」；CAP 证据等级与验收状态混写

**证据**

- 能力 L191 自认仍未完全设计：具体 page 选择/刷新阈值与预算（CAP-04，P0）、team 授权细粒度模型（CAP-15）、多模态索引 schema（CAP-16）、decision model 校准样本规模与阈值（CAP-11）、memory value 权重公式（CAP-01/08/12 基础）、长期 retention/forgetting 阈值（CAP-14）。按 L182「CAP-01..14（P0）全部有……验收用例/运行证据」才算对齐，目前至少 CAP-04/11/14 以及依赖 value 公式的召回/晋升合同不可能过验收。
- 同一节 L185 又写「**已持平或领先并要求保留**：caller 强制 scope、不可变修订审计、状态机冲突裁决、级联删除/secure_delete、出域控制/预算/fail-open、任务经验仅本地子代理、技能默认受控」。这与 L182/L189「无验收记录不得计入完成、不以文档写了作完成」以及 Round 1 C7 的结论冲突；这些是现有能力/设计意图，不是对照前沿并通过测试的运行证据。
- CAP 表图例（L111）规定证据等级为 `verified / README-only / unverified`，但实际列值混入「verified 现状缺口」「设计新建」「本轮设计」「官方文档本轮核实」「部分现有 + 本轮设计」「未核实(MemOS/Hindsight)」等，既不是同一维度，也混入了「竞品证据」与「我方状态」。CAP-11 把只核实了请求形状与 noul 示例的 SystemOne 写成「官方文档本轮核实」；CAP-16 引用别的上下文的 MediaEvidence，但没有媒体表、解析/索引、权限与删除合同；CAP-15 只有一行「ACL/共享 scope；owner grant」，没有成员/角色/退出/撤销；CAP-17 只列名词，没有导出/指标/webhook/CLI/Viewer 的接口与权限合同。
- 评价设计 §9 说「本设计不掩盖它是从零建」，这点是好的；问题在能力设计 §7 的完成口径与 §4 表的证据等级。

**必须的修订**：把 CAP 表拆成 `竞品证据等级（verified/README-only/unverified）` 与 `我方验收状态（未实现/已实现未验收/验收通过，附 testRunId）` 两列；删除或改写 L185 为「现有/已设计但待验收的保留项」，去掉「已持平或领先」结论；补 CAP-15/16/17 的详细合同，或明确写「本期 out of scope，不列入完成声明」；对 CAP-04/11/14 先补齐被 L191 承认未设计的参数/选择/权限/保留规则再谈 P0 完整。

**验收**：任一 CAP 行若没有 test-run 映射，不得标「通过/持平/保留已验证」；采访式检查不能找到「未设计项」与「已持平」同文档共存。

### R2-10｜GoalSpec 的混合权威、变更检测与步骤边界仍不能唯一实现

**证据**

- 评价 L37-L43 给 `GoalSpec.goalAuthority: user_explicit|verifier_derived|inferred` 与 `inferredFields[]`，但一个 GoalSpec 同时包含用户明文约束与评价器推断判据时，`goalAuthority` 只能填一个值；L41 说「用户原文最权威」，L42 说「只有 user_explicit 明文约束和可独立复核 verifier 判据可单独驱动硬结果」，但没有定义按判据分别记录权威、混合目标如何计算 P、推断判据能否进入 `step_assessments.direction`。
- L43「用户改主意或发现目标错→新 GoalSpec version；旧版 replaced，旧 step 仍按旧版评」没有说明由哪个事件/启发式检测改主意、由谁写新版本、在同 turn 内新旧目标如何按 seq 切分；也没有说明错误推断目标是否会产生负信用/降级。L41 只说「不得单独驱动强后果」，但 `step_assessments.direction`/`regressed` 仍可能进入反思和策略评估，边界不清。
- L66-L72 的步骤推导「优先 data.step；缺失时把带 tool-call 的 assistant/message 与紧随 tool/call/tool/result 聚合」在以下情形未定义：一条 assistant 消息并行多个 tool_call、多个 tool/result 交错到达、无 tool_call 的 assistant 文本、仅工具调用无最终 assistant、子代理事件混入父 session、`data.step` 跳号或重复、replace 边界落在 step 中间。仅说「closure=unknown 不入分母」不能告诉实现者如何确定 firstSeq/lastSeq 与 ordinal。

**必须的修订**：把权威改为逐判据或规定混合目标的数据结构，并定义推断判据的唯一可用范围（仅展示/反思候选，不进 credit/晋升门，或仅在有额外独立证据时）；定义目标变更检测器、事件与版本切换的 seq 规则，旧步骤按原版保留；给出步骤推导的确定性伪代码/状态机与上述边界夹具。

**验收**：混合权威 GoalSpec 的方向/信用行为符合预设；目标中途变更不重罚旧步骤；并行/交错/空/子代理事件得到唯一 `stepOrdinal/firstSeq/lastSeq/closure`；推断目标错误不产生负 credit 或永久降级。

### R2-11｜评价公式仍缺覆盖率门、方差估计与结果枚举/成本默认

**证据**

- 评价 L81-L85：`advanced ⇔ L_t>+ε_t`，`regressed ⇔ U_t<−ε_t`，只有 `stalled` 额外要求 `coverage ≥ θ`。于是覆盖很低但区间下界仍大于 ε 时也可报 advanced/regressed；而 `coverage` 是状态的，`ΔP` 的覆盖率门究竟用 `min(coverage_{t-1}, coverage_t)` 还是联合区间未定义。
- `SE_pair(ΔP_t)` 在 L81 出现，但没有估计协议：软评分的 judge 评分方差来自重复评分、不同 judge 还是模型后验？多少次重复？硬判据的测量误差是什么？未知判据的区间宽度与测量标准误如何区分？α_t 的序列/同时带方法写「预注册」但未给默认族（Bonferroni/Holm/互斥束）与最小样本。
- L98-L110：`U(τ)=Y_T−λc·costNorm−λh·harm` 仅当权重、伤害量纲、可补偿性预先约定才报；否则应报 `(Y_T,C,H)` 向量/Pareto。但没有规定未约定时 `trajectory_assessments.utility` 存 null 还是多少，`harm` 的候选来源（安全/不可逆/用户纠正/回归）与尺度，`costNorm` 在 solver token 缺失时的区间/unknown 表示；`costPerSuccess` 在零成功时的输出未定义。
- `task_outcomes.outcomeClass` 的规范枚举只在非规范 V2 L88 出现（`verified_success/completed_unverified/failed/cancelled/corrected`），评价 L228 只写字段名；`corrected` 是替代结果还是追加事件、与已完成任务的时间关系、`cancelled` 是否进 success 分母均未定。

**必须的修订**：给 `coverage` 门的统一定义并约束所有方向标签；写方差估计/重复评分/区间构造协议（可把具体样本数留给 R0，但结构固定）；给未约定权重时的默认 null/unknown 语义、`H` 的候选分类与 `costPerSuccess` 边界；在评价设计里列 `outcomeClass` 与 `stopReason` 映射表，含失败/超时/取消/中断/用户纠正。

**验收**：低覆盖率夹具不得输出高级别 advanced/regressed；未知判据例 [[0.5,1] 区间] 得 unknown；token 缺失时 utility/cost 字段为 unknown/null 且不填 0；所有终局类型映射到唯一 outcomeClass 并进入或排除 ITT 分母有明文。

---

## 3. Medium / 文档级 findings

### R2-12｜参数只有「R0 冻结」，无登记表与默认安全行为；judge 预算两处口径不同

- Round 1 M10 建议的 `ParameterSpec { name, appliesTo, formula, default, minSample, calibratedAt, owner, freezeCommit }` 没有进入任何修订文件。现在阈值/权重散落且多处仅写「R0 冻结」：`ε_floor`、`α_t`、`coverage θ`、非劣界 `δ`、MDE/样本量、ECE 上限、最小 trial 数、校准最小样本、page 刷新/选择阈值、retention 时长、自主性预算初始额度。
- 已给的默认只有少数：2400 字卡预算（V2 L199）、20% 后台 token（评价 L252）、≤5 次 LLM judge、≤64 次 decision model 调用/任务（评价 L339）、pages 初始约 5 个（能力 L139）。缺的是其余参数、统一名字与未校准时禁止晋升/注入/分派的兜底规则。
- 预算规则本身两处口径不一致：评价 L252 写「无硬判据才 judge，每任务 ≤5 次 LLM judge」；L339 写「无 solver token 时每任务 ≤5 次 LLM judge」。二者是叠加、替代还是笔误？有硬判据但 solver token 缺失时能否 judge，未说明。
- R0 的循环：要用 harness 测阈值，但 harness 要求方向/归因/晋升先用这些阈值输出标签与决策；若不定义「未校准=unknown/不 gate/只记录」的默认，R0 无法形成可评数据。

**修订**：建立唯一参数登记表（名、用途、公式、结构默认、运行默认、最小样本、失效条件、负责人、冻结 commit）；把所有「R0 冻结」改为对表项的引用；明确预算叠加规则与超预算时输出 `budget-skipped/unknown` 的行为。

### R2-13｜自动决定只有「policy engine 唯一写入」原则，缺可回放的决定记录与责任落点

- 能力 L64-L75 的权限矩阵与评价 L304 说 `promotionPolicy`/policy engine 是唯一写入者，但没有任何记录表描述一次自动决定（晋升、降级、退役、合并、校准失效、预算降档、页面刷新、冲突裁决）的输入、policyVersion、decisionCode、证据引用、前后状态、回滚命令与写入 actor。`ConflictCase`、`ClarificationGate` 也缺记录定义（见 R2-08）。
- 谁负责重算 `memory_meta`/`calibration_state`？谁负责触发复核/适配新模型？文档只说「后台 job/维护」，没有把 job 种类、触发事件、幂等键、失败重试与写者统一到一张表。用户恢复/撤回时由谁执行级联？也未写。

**修订**：至少给 `PolicyDecision`/`Revision`（或明确复用现有 `commitment_revisions` + 统一 audit 表）的字段与幂等键；把每个自动决定映射到唯一组件、唯一表、唯一 policyVersion、可回滚路径；写清派生视图重建的 job 与触发。

### R2-14｜术语表与遗留旧词未清理

- [GLOSSARY L44](../../GLOSSARY.md#L44) 的「召回归因」仍定义判定为 `supported / misled / wasted / neutral / unknown` 并记录 `evidenceLevel`；修订规范已把 `wasted` 改为 `costFlag` 描述、`evidenceLevel` deprecated。L36「暂定生效」与三轴模型的 `governance=active` 冲突（见 R2-02）。L42 `ΔP` 只提「测量误差带」，未提覆盖率。
- 术语表缺少新规范词条：`evidenceTier`、`governance`、`validity`、`authorityClass`、`epistemicStatus`、`pinned`/规范优先级、`effectLabel`、`costFlag`、`DecisionRun`、`ConflictCase`、`ClarificationGate`、`memory value` 与「证据置信/晋升后验」的区分。
- V2 §3 的 `memory_credit.signal` 仍含 `user_confirmed/user_corrected` 旧事件名，与评价设计的新归因字段不一致；若 V2 保留为规范，这些字段必须同步；若仅历史，应删除其字段表引用以免复制。

### R2-15｜决策/状态字段的命名一致性小项

- 评价 §3 `recall_attributions` 有 `costFlag{tokens}`，而 §2.1 公式给 `costFlag` 是布尔、`tokens` 是独立数值；落地时应拆字段并明确 `costOnlyRate` 的 `n_costOnly = effectLabel=unknown ∧ costFlag` 还是所有 costFlag，避免把 interventional misled 且无显式 use 的样本算成纯成本。
- 评价 §3 `memory_credit` 使用 `memoryVersionId`，`recall_attributions`/`recall_events.injected` 使用 `versionId`；同一概念多个列名会让导出/删除 join 出错，建议统一。
- 能力 L116（CAP-02 合同）写「写 `reflect_runs` 审计」，而 V2 L89 与评价 L236 使用 `reflection_episodes`；需确认二者是同一张表还是两张表（当前两处名字不同、字段不同）。评价 L232 的 `memory_credit` 同时带 `weight` 与 `share`，而 L303 公式只输出 `credit=…·share`；需统一 `weight` 的语义或删除冗余字段。

---

## 4. 跨文档冲突速查表（本轮新增、尚未被 Superseded 表覆盖）

| # | 位置 A | 说法 A | 位置 B | 说法 B | 需要的裁决 |
|---|---|---|---|---|---|
| 1 | ADR-13 L15 | ADR-0012 优先于评价/能力设计 | 基线 L7-L11 | 评价/能力设计优先于 ADR-0012/V2 | 统一优先级表 |
| 2 | 基线 L10 / ADR-13 L27 | ADR-0012/V2 未修订部分继续有效 | V2 L3 / ADR-0012 L3 | 非规范历史，不作实现/验收依据 | 二选一并清理另一处 |
| 3 | ADR-13 L16 / 能力 L51 | provisional 可被召回必须 governance=active | V2 L149/L165 / GLOSSARY L36 | provisional 不是 active，active(established) 是升级后状态 | 换三轴语汇并改写旧梯子 |
| 4 | ADR-13 L3/L15 | ADR 仍是提议且正式接受前不得实现冲突条款 | 评价/能力多处「先做 R0/R1」 | 已按生效规范排期 | 明确设计生效状态与实现启动条件 |
| 5 | 能力 L100 / 基线 L21 | pinned 规范低分不被降权/归档 | 目标设计 L139 / 能力 L191 | 记忆价值公式未定；旧启发式仍作依据 | 给字段与公式，旧段标 Superseded |
| 6 | 评价 L212 / ADR-13 L24 | 未校准决策模型不得实际裁剪召回/改晋升 | 决策调研 L74 | 未校准前只允许用于排序/裁剪/候选过滤 | 调研标 Superseded |
| 7 | 评价 L281 | 事实问句回答 yes 只增加用户陈述证据，不替代验证 | 评价 L279 | 触发条件含与独立验证冲突的结论 | 重写事实冲突分支，不触发或走安全回退 |
| 8 | 评价 L303 / L157-L159 / L146 | 信用按有使用锚点的 `U_o` 分摊 | 合法 supported/misled 可不要求 use 锚点 | `U_o` 为空时公式无定义 | 补无使用锚点的分摊/不写 credit 规则 |
| 9 | 能力 L182 / L189 | 无验收不得称持平/完成 | 能力 L185 | 已持平或领先并要求保留 | 改为待验收保留项 |
| 10 | 评价 L252 | 无硬判据才 judge，≤5 次/任务 | 评价 L339 | 无 solver token 时 ≤5 次 judge | 统一预算组合规则 |
| 11 | 能力 L191 | memory value 权重公式未设计 | 目标设计 L139 / V2 L197 | 两套不同价值公式存在 | 给唯一公式或明确两者均不生效 |
| 12 | V2 L88 / 评价 L228 | outcomeClass 在 V2 有枚举，评价只列字段 | 评价 §3 | 没有规范定义枚举与终局映射 | 把枚举与映射写入评价设计 |
| 13 | 能力 CAP-02 L116 vs 评价 §3 | reflect 审计记为 `reflect_runs` / `reflection_episodes` | 两处字段不一致 | 无法建表 | 统一记录名与字段 |
| 14 | 评价 L174 | `evidenceLevel` deprecated | 评价 L232 | `memory_credit` 行仍用 `evidenceLevel(use/effect)` | 删除旧字段名 |
| 15 | 能力 L111 | 证据等级三值 verified/README-only/unverified | 能力 L115-L131 | 出现多种非枚举状态值且混入我方状态 | 拆竞品证据与验收状态两列 |

---

## 5. 与当前仓库的核对（本轮只读抽查）

- `packages/memory/src/ledger.ts:9` 仍为 `CURRENT_SCHEMA_VERSION = 9`；初始建表为 18 张（`schema_meta`、`evidence`、`commitments`、`commitment_revisions`、`extraction_runs`、`memory_skills`、`commitment_evidence`、`task_experiences`、`deletion_audit`、`export_copies`、`memory_skill_records`、`memory_skill_audit`、`memory_relations`、`capture_jobs`、`consolidation_artifacts`、`memory_envelopes`、`memory_envelope_blocks` 及迁移辅助表）。
- `recall_events | memory_credit | reflection_episodes | calibration_state | task_outcomes | ConflictCase | world_experiments | ClarificationGate | decision_runs | inference_costs` 在 `packages/memory` 下 grep 命中为 0，确认评价 L219/L332-L338 关于「全部新建」的陈述属实。
- `tools.ts:392/522/762` 只有 `memory_search`、`memory_get`、`memory_remember` 三个工具；`memory_remember` 仍输出「Ask the user to review it in Settings」类文案（`tools.ts:893-894`），`commitment-records.ts:644/692` 仍会写 `clarification_requested`/`conflict_clarification_requested`。与评价 L336「零提问需要改状态机、重渲染、修改测试断言」一致。
- 结论：**文档对仓库缺口的自述基本诚实**；剩余问题不在「文档是否承认没实现」，而在设计合同本身尚未闭合（R2-01 至 R2-15）以及能力设计 §7 仍残留「已持平/领先」口径（R2-09）。本轮没有改动代码，也没有验证任何实现主张。

---

## 6. 建议的下一轮收敛顺序（只列设计修订，不含实现）

1. **先定规范法**：按 R2-01 统一唯一优先级、ADR-13 生效状态、V2/ADR-0012 身份、旧目标设计退场；这是其他所有修订能否成为「规范」的前提。
2. **再闭合状态机**（R2-02）：三轴合法组合/转移表 + `pinned/epistemicStatus/recordKind` 映射；同步 GLOSSARY 的 provisional/active 语义。
3. **补三个计算核心**（R2-04/R2-05/R2-11）：memory value/置信/预算公式；credit share 与无 use 锚点分支；覆盖率门/方差/成本/outcome 枚举与参数登记表。必须先于任何能力验收。
4. **补两个控制面合约**（R2-03/R2-06）：ClarificationGate 事实分支与记录；DecisionRun 与校准生命周期、研究稿冲突清理。
5. **补数据与验收底座**（R2-08/R2-07/R2-13）：统一记录目录、删除/保留/导出矩阵、指标字典、PolicyDecision/audit 映射。
6. **最后统一能力口径**（R2-09）：CAP 表拆竞品证据与我方验收状态；删除已持平表述；未设计的 P0 参数/页面/P1 要么补合同，要么明确 out of scope。

### 本轮最小验收断言（供下一稿自查）

| 断言 | 对应 |
|---|---|
| 任一跨文件冲突可由唯一优先级表机械裁决；不存在同时声明「非规范」又被引作依据的文件 | R2-01 |
| 单次验证通过产生合法 `provisional-active` 可召回；无 `active(established)` 混用；pinned 不被 value 归档 | R2-02 |
| 已独立验证的事实与结论冲突时不产生问句；规范冲突问句的回答效果与超时行为唯一；Gate 可导出/删除 | R2-03 |
| 给定原始 credit/outcome 事件可复算 value、置信、预算；冷启动/未知/n=1 不自动高价值 | R2-04 |
| 静默有益（无显式 use）的 interventional supported 有定义好的信用/不写信用分支；多条使用按版本化权重分摊且幂等 | R2-05 |
| 未校准决策模型对召回/晋升零影响；任一决策可回放 `DecisionRun` 与版本；旧校准失效可查 | R2-06 |
| harness 对每个 Go 条件输出唯一指标值；只有成本下降或只有少提问不通过 | R2-07 |
| 每张合同引用的表都在记录目录中；forget/retract/export/import 逐表有矩阵并通过零残留检查 | R2-08 |
| 无 test-run 映射的 CAP 不得标为通过/持平；P0 未设计项不得与「已持平」共存 | R2-09 |
| 混合权威 GoalSpec 与错误推断不产生负信用；并行/交错/中断步骤得到确定 closure | R2-10/R2-11 |
| 所有阈值引用参数表；未校准时走安全默认（unknown/不注入/不晋升/不裁剪） | R2-12 |

---

## 7. 结论与给 lead 的 Top 清单

**不是「只剩小改进」。** 第 1 轮提出的核心方向已落地，但本轮复审仍发现 4 个 Critical、若干个 High：这些问题会让实现者在规范选择、状态流转、信用分摊、决策模型门控和评测门处各自做出互相矛盾的实现，无法验收「完整、可实施」。

**Top remaining（按建议修复顺序）**：

1. **R2-01**：规范优先级表两份互相矛盾；ADR-13 仍是「待确认；接受前不得实现」；V2/ADR-0012 既规范又自称非规范；旧目标设计仍以第 5 位规范存在。
2. **R2-02**：`evidenceTier/governance/validity` 三轴无转移表，`provisional`/`active(established)` 旧口径与 `pinned`、`epistemicStatus`、`recordKind` 映射缺失；GLOSSARY L36 与召回资格直接冲突。
3. **R2-04**：记忆价值/置信更新/自主性预算没有公式，能力设计 L191 自认未设计，而旧目标/V2 仍有两套不完整公式。
4. **R2-05**：信用分摊只覆盖「有 use 锚点」情形，与允许无显式 use 的因果 supported/misled 冲突；`u(m)`、`independence`、高置信阈值、分母、`evidenceLevel` 残留都未定义。
5. **R2-06**：决策模型无 `DecisionRun` 持久记录/校准生命周期；调研 L74 仍允许未校准「裁剪/过滤」；CAP-11 证据等级超过已核实范围。
6. **R2-07**：增长/DoD 指标只有名字没有分子/分母/窗口，Go 门不可执行；V2 L240 仍保留旧 OR 条件。
7. **R2-08/R2-13**：`ConflictCase`、`ClarificationGate`、`DecisionRun`、`world_experiments`、pages/observations/entities、policy 决定等无完整 schema/删除/导出/重建合同。
8. **R2-09**：P0 自己承认未设计（pages 选择/刷新、decision 校准阈值、memory value、retention），却仍有「已持平或领先并要求保留」表述，CAP 证据等级与验收状态混写。
9. **R2-03**：`ClarificationGate` 与独立验证冲突的事实分支无解，缺接收者/超时/阻挡语义与记录表。
10. **R2-10/R2-11/R2-12**：GoalSpec 混合权威与变更检测、步骤边界、覆盖率门/方差/成本/outcome 枚举、参数登记表与 judge 预算口径仍需补齐。

在上述问题关闭前，本文只能给出「方向正确、部分合同已成形，但仍未达到完整可实施设计」的结论；不应以本轮文档作为实现完成的验收依据，也不应宣称对任何前沿已持平。
