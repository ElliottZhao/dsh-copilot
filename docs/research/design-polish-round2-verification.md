# 设计打磨第 2 轮验证：C1–C10 / P0-1..P0-7 / F1–F13 逐项核对

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 日期：2026-12-22
- 角色：第 2 轮独立验证（polish-r2-verify），只读审阅；本文件是本轮唯一新增文件，未修改任何设计文档、ADR、代码或第 1 轮审计。
- 审阅对象（当前工作树）：[规范基线](../design/memory-design-normative-baseline.md)、[ADR-0013](../adr/0013-process-evaluation-zero-question.md)、[评价设计（修订）](../design/agent-process-evaluation-design.md)、[完整能力设计（修订）](../design/memory-complete-capability-design.md)、[V2 设计](../design/memory-self-recursive-improvement.md)、[ADR-0012](../adr/0012-self-recursive-memory-loop.md)、[ADR-0011](../adr/0011-explicit-world-and-value-models.md)、[目标设计](../design/memory-world-value-model-target.md)、[GLOSSARY](../../GLOSSARY.md)。
- 对照输入：[第 1 轮完整性审计](design-polish-round1-capability-gaps.md)（C1–C10）、[第 1 轮数学审计](design-polish-round1-eval-math.md)（P0-1..P0-7）、[第 1 轮可行性审计](design-polish-round1-feasibility.md)（F1–F13）。
- 判定口径：`已解决` = 合同/公式/字段级要求已落在当前规范性文本中，可直接实现与验收（可余非阻塞文字小项）；`部分解决` = 方向与主干已改，但仍有会导致实现分叉或验收放水的缺口；`未解决` = 仍按旧口径或完全缺失。**数值阈值留给 R0 不算缺口；公式、字段、枚举、权限、默认行为和验收口径缺失才算缺口。** 行号均指当前工作树。

## 0. 总判断

第二轮修订是实质性的：区间进度与独立回归、inclusion 估计量、规范 return/shaping、正交归因轴、独立 trial、校准/防泄漏、零提问契约、权限矩阵、类型化冲突、五视图与能力合同都已写入，不是只加了名词。第 1 轮数学 P0 的主干（P0-1/2/3/5）已经成立，C3/C8/C9 也已基本闭合。

但**仍不能签收为“完整、可实现、无矛盾”的设计**。剩余问题集中在三类：

1. **规范性文件互相否定**：规范基线仍把 ADR-0012/V2/ADR-0011/目标设计的“未被修订部分”列为规范（优先级 4/5），而这些文件现在开头都自称“**非规范历史文件……只作历史轨迹，不作实现/验收依据**”；且 ADR-0013 第 1 条与基线的优先级顺序互不相同。见 §3 的 N1/N2。
2. **增长门仍不可计算**：统一臂、非劣门、≥3 窗口已写，但 `human_touch_rate`、`correction_rate`、`harmful_recall_rate`、`rollback_rate`、`auto_promotion_precision`、`negative_transfer_rate`、`retention/forward-transfer` 在规范性文本中没有公式、分母或窗口；`matched_irrelevant` 的等 token/等长/结构匹配也未规定。见 C10 / P0-7 / F13。
3. **关键记录仍未获得规范性 schema**：`DecisionRun`/`decision_runs` 不存在，`calibration_state` 仍写“见 V2/能力设计”，而 V2 已被自身声明为非规范历史且其字段（key 无 model/questionVersion、无 split/contamination）与第 2 轮规则冲突。见 P0-6/F9/C5。
4. **信用链仍有口径漏洞**：仅有因果干预证据、没有 `use` 锚点的 supported/misled，其分摊公式的分母 `U_o` 为空；`memory_use` 仍要求“本 turn 注入过”，对只经 `memory_search`/`reflect`/`page` 得到的记忆是否可获得信用没有明确。见 C6/F12。
5. **能力合同仍不完整**：P1 的团队 ACL、多模态索引只有一行名词；§8 承认“仍未完全设计”并要求“R0 用实测数据冻结”，与 §9 “此稿是完整设计”冲突；没有逐 CAP 的验收用例 ID。见 C7/F1。

### 0.1 计数

| 组别 | 已解决 | 部分解决 | 未解决 | 部分解决项 |
|---|---|---|---|---|
| C1–C10 | 5 | 5 | 0 | C1, C5, C6, C7, C10 |
| P0-1..P0-7 | 4 | 3 | 0 | P0-4, P0-6, P0-7 |
| F1–F13 | 6 | 7 | 0 | F1, F4, F8, F9, F10, F12, F13 |

没有一项可以判为“完全未解决”；但“部分解决”中有若干是**关键路径上的阻塞项**（N1/N2/C10/C6/P0-6/C7），在这些项闭合前不应把状态从“设计修补中”改为“可进入实现”。

## 1. Critical 发现 C1–C10 验证

| 发现 | 当前落点（当前工作树行号） | 判定 | 剩余缺口 |
|---|---|---|---|
| **C1 规范未收敛 / 零提问 / user-scope 同意门** | 基线 L3、L6–L12、L14–L32；ADR-0013 决定 1/8/13（L15、L22、L27）；能力设计 L14、L23、L98；评价设计 §6（L264–L295）；GLOSSARY L12、L14、L30、L36 | 部分解决 | 零提问、无候选队列、user-scope 不再推断敏感画像是清楚的，旧条款也列了 Superseded 表。**但**：(a) 基线 L10–L11 仍把 ADR-0012/V2 与 ADR-0011/目标设计的未修订部分纳入规范，而 V2 L3、ADR-0012 L3、ADR-0011 L3、目标设计 L3 都新增了“非规范历史文件……不作实现/验收依据”（N1）；(b) ADR-0013 L15 的优先级链与基线 L7–L11 不同（N2）；(c) GLOSSARY L36 仍写 provisional “不是 active”，与 ADR-0013 L16 的 `governance=active ∧ evidenceTier=provisional` 冲突；(d) 相关 ADR 仍是“提议/待确认”，基线却称“从本文件生效起”，需要一句明确的状态说明（设计可以生效，但实现前必须接受）。 |
| **C2 MemoryUnit 混类与无版本身份** | 能力设计 §2.1–2.3（L33–L77）、§3.3（L105）；ADR-0013 决定 2（L16）；基线 L26、L39；评价设计 L229–L233、L245 | 已解决（余次要） | 已拆为 `MemoryRecord` / `MemoryUnitView` / `DerivedView` / `TaskState` / `ReflectionEpisode`，`logicalId` 稳定、`versionId` 不可变，`recall_events`/`memory_use`/`recall_attributions`/`memory_credit` 都带版本；`recallEligible` 三轴清楚。次要残留：`MemoryRecord.recordKind` 只有 `commitment / rule / prediction` 三值，而 `memoryType` 含 `fact / decision / preference / constraint / procedure / rule / hypothesis / prediction`（L35–L36），到三张账本的映射未逐值写出；GLOSSARY L39 仍以“记忆单元（Memory Unit）”定义长期对象（易与 MemoryRecord 混）。 |
| **C3 极端提问的指代/渠道/超时/沉默** | 评价设计 §6（L268–L283）；ADR-0013 决定 8（L22）；基线 L36；能力设计 L24–L26 | 已解决 | `ClarificationGate` 字段、触发条件（不可逆高影响 + 与独立验证或用户明确陈述冲突 + 无可逆替代）、断言卡、单句“这是真的吗？”、无宿主 UI 不得裸问、超时/沉默/关闭不执行不可逆、每 taskTree≤1（含子代理共享）、neverAsk、审计导出都已给出。次要：neverAsk 的配置归属与持久化期限没有落表/配置项；回答 `yes` 后事实类动作能否执行未写明（按“不替代当前验证”推得仍不能，但需要一句显式句）。 |
| **C4 内省 UX / 控制面 / learning log** | 能力设计 §5（L157–L170）；CAP-02/03/04（L135–L139）、CAP-13（L127）；评价设计 L309–L329 | 已解决（余次要） | 五视图的“必须展示 / 必须能做 / 明确禁止”、Card 最低字段、`whyRemembered` 为决策历史生成的 `MemoryExplanation`、learning feed 事件白名单、关闭机制丢弃只进聚合、两次点击/两交互验收均已写到。次要：`MemoryExplanation` 只有名字，无字段/所有者/生成规则；回滚“可逆版本”的权限与实现机制未定义；GLOSSARY L49 仍称 learning log 为“只读视图”，与表格“自然纠正/忘掉/暂停”动作需一句解释（视图只读、动作走控制面）；验收项没有测试 ID。 |
| **C5 过程评价公式/标签冲突** | 评价设计 §1.2–1.4（L49–L94）、§1.5（L96–L131）、§2.1–2.2（L135–L161）、§2.4（L190–L207）、§5（L256–L262）；ADR-0013 决定 6/7（L20–L21） | 部分解决 | 区间 P/coverage、区间 ΔP+ε、独立 requiredRegression、progressRatio 边界、信息增益、horizon、return/shaping、use/effect/contentTruth 正交、成本标志、等价检验、独立 trial、proper score 均已写，主干成立。剩余：(a) **GLOSSARY L44 仍把 `wasted` 列为归因 effectLabel 并要求记录 `evidenceLevel`**，直接否掉评价设计 L135–L174；(b) `effectEvidence` 有 `associational`（L139），但真值表 L153–L161 没有任何一行产出 associational 标签，属于未使用枚举，应写明“仅 effectLabel=unknown 时使用”；(c) `neutral` 必须报 MDE/power/n（L148），但 `recall_attributions.effect` 字段只有 `{estimand,design,estimate,ci,delta,n,replayOK}`（L231），没有 mde/power；(d) `stalled` 的 `coverage ≥ θ` 未说明取前态、后态还是两者最小值；(e) 软评分区间下“有证据”的判据定义仍含糊。 |
| **C6 召回→使用→结果→信用缺版本、缺面、缺分摊** | 评价设计 §3（L229–L233）、§2.4（L192–L207）、§7（L299–L305）；CAP-08（L122、L147）；能力设计 §3.3（L105） | 部分解决 | 已补六面 receipt、versionId、share 公式、`independenceKey`。剩余三个实质缺口：(a) `memory_use` 仍写“只有对**本 turn 注入过**的 id 的 `memory_get` 才 read_expanded”（L230；CAP-08 L147 同），**未覆盖只经 `memory_search`/`reflect`/`page`/`skill` 首次得到、此前未自动注入的记忆**——正是第 1 轮 C6 点的漏面；应改为“本 turn 任一 surface 实际渲染过的 id@version”；(b) 因果干预可标 supported/misled 即使 `useEvidence=none_observed`（L149、L157–L159），但 share 公式的 `U_o` 只含“有使用锚点的 versions”（L303），此时分母为空；文中“无法分摊→shared-credit，置信降低，不每项全给”不是公式，未给默认分摊/不给信用的确定性规则；(c) `y=+1` 仅“验证成功”（L303），而 L299 说 `supported（evidential/interventional）` 给正面信用——正当干预效应但无验证器结果时是否给信用需说明；(d) `cited/applied` 的锚点规范仍停留在“需锚点”，未定义可机检范围；`share` 中的 `independence(m,o)` 除 key 外无取值规则。 |
| **C7 “完整能力/前沿持平”无合同，§8 与 §9 冲突** | 能力设计 §4（L109–L155）、§7（L179–L185）、§8（L187–L192）、§9（L194–L197）；基线 L27、L30；评价设计 L219、L330–L340 | 部分解决 | 已从“P0 全部有入口+测试”改为 17 条 Capability Contract（ID/优先级/入口/权威-派生/权限-失败/验收摘要/证据等级），并明确未验收不得称持平，P0/P1 分开。剩余：(a) 没有逐 CAP 的验收用例 ID（§8 只列测试类别，§4 只给验收摘要），无法做 `CAP → test-run → evidence` 映射；(b) 多个 P0 的“可调用面”仍是名词不是契约：CAP-03 只写“后台 job / page refresh / 维护”，CAP-05 “实体 API”未命名，CAP-06 `world_experiments` 无接口，CAP-12 R0 harness，CAP-13 五视图无 API；(c) **CAP-15–17（P1）只有名称**：团队共享无 `MemorySpace`/成员角色/读写矩阵，多模态无 MediaRef/索引/权限/删除 schema，CAP-17 只有“Markdown 导出单向为主”；(d) §8 L191 把“team 授权细粒度模型、多模态索引 schema”与阈值并列，称“需 R0 用实测数据冻结”——**schema/ACL 不是测量值，不能由 R0 冻结**；这与 §9 L196 “此稿是完整设计”直接冲突。要么补设计，要么明确写“本期不做、不作持平声明”。 |
| **C8 指令权威边界 / 模型可 hard forget** | 能力设计 §2.3（L62–L77）、§6（L172–L177）；评价设计 §7（L299–L305）；ADR-0013 决定 9（L23）；基线 L38；GLOSSARY L11–L14 | 已解决（余次要） | `epistemicStatus` 与 `authorityClass` 正交、当前用户规范偏好为权威而非可投票否决、工具/网页/模型推断无指令权、policy engine 唯一执行状态迁移与信用、`memory_forget` 仅用户/宿主而模型只能 `memory_forget_request`、`memory_correct/retract` 为提案、技能仅受信意图+验证+受控模板、召回卡区分“不可信历史资料”与“当前 scope 生效规范承诺”——都已写到。次要残留：GLOSSARY L30 用户画像定义仍含“（或已确认）”，L36 的 provisional “不是 active”与新双轴模型冲突；`pinned` 没有字段（见 §3 N8）；`policy engine` 与评价设计 L304 的 `promotionPolicy` 名称不统一。 |
| **C9 冲突自解仍是线性排序** | 评价设计 §6（L285–L295）；能力设计 §6（L172–L177）；ADR-0013 决定 8（L22）；基线 L38 | 已解决（余次要） | 规范/事实/程序/时间/价值五类裁决表、同权冲突保留并列、并存时不得同时当确定前提、召回显示冲突与适用范围、高影响动作阻断或转可逆、每次写 `ConflictCase`（含 id/scope/type/claimRefs/evidenceRefs/authorityClasses/relation/outcome/policyVersion/resolution/residualRisk/experimentRef/createdAt）均已给出，不再用线性排序。次要：同一权威事实冲突的“覆盖度/时效/独立性”仍是定性比较（安全默认 disputed 可接受）；`ConflictCase` 的写入者只由“policy engine 唯一执行者”间接推出；`pinned`/`normativePriority` 不在 `MemoryRecord` 字段里（只有 L100 的文字承诺），规范值不被降权缺字段级可执行性。 |
| **C10 “越用越聪明”的臂、指标、门槛、反例不足** | 评价设计 §8（L307–L329，统一臂 L328）；ADR-0013 决定 12（L26）；评价设计 §2.4（L192–L207）、§5（L256–L262）；基线 L22–L23 | 部分解决 | 已统一为 `memory_off` / `frozen_memory` / `self_recursive` / `matched_irrelevant` / `ablate_m` + `full_context` / `raw_evidence`；Go 条件为非劣门 δ + 至少一项预注册改善且 CI 下界>0 + 至少 3 连续窗口 + 伤害/校准/retention 不退化；冻结写入、任务配对/聚类 bootstrap、MDE/power、序贯 α/FDR、失败 ITT、n=1 不显著均写到。剩余：(a) **指标只有名字没有公式/分母/窗口**：`human_touch_rate`、`correction_rate`、`harmful_recall_rate`、`rollback_rate`、`auto_promotion_precision@k`、`negative_transfer_rate`、`retention/forward-transfer`、withheld/abandoned 在规范性文件里全部无定义（全文检索仅见 Gate 句）；(b) `matched_irrelevant` 未写必须等 token/等长/结构匹配并记录匹配方法；(c) 抗游戏只到 `tamper_flag` 与 required 快照，缺固定探针、judge 顺序盲化、阳性/阴性对照、测试完整性违规率；(d) 未指定 Go 失败后的自动降档具体规则。 |

## 2. 数学 P0 与可行性 F 验证

### 2.1 P0-1..P0-7

| 发现 | 当前落点（当前工作树行号） | 判定 | 剩余缺口 |
|---|---|---|---|
| **P0-1 P/ΔP/回归/阈值** | 评价设计 §1.2–1.4（L49–L94）；ADR-0013 决定 3（L17）；GLOSSARY L40–L42 | 已解决 | 权重 `w_i≥0, W>0`、未知 `[0,1]`、不重归一、`P⁻/P⁺/coverage`、`L/U` 区间差、`ε_t=max(ε_floor, z·SE_pair)`、α 预注册、advanced/regressed/stalled/unknown、requiredRegression 独立且不改方向、progressRatio 仅 coverage 完整且 P0<1、换尺同新版重算、不取历史 max、信息增益/horizon 都已写。次要：`stalled` 的 coverage 是前态/后态/最小值未显式；软测区间“有证据”的判定未定义；`ε_floor`/`θ` 数值留 R0 属允许。 |
| **P0-2 因果估计量错位 / evidenceLevel 拆分** | 评价设计 §2.1–2.3（L135–L174、L176–L188）；§3 归因表（L231）；ADR-0013 决定 6（L20）；基线 L25 | 已解决（余次要） | τ_inclusion / τ_matched / τ_use 分开，with/without=inclusion 不是 do(use)，随机实验按 ITT、IV/LATE 条件、在线只有硬验证/observational、离线 harness resetOK/replayOK、git commit ≠ 重置、不可逆动作不重放、`evidenceLevel` deprecated 已写。次要：`associational` 无标签映射（见 C5）；`recall_attributions.effect` 缺 MDE/power 字段；GLOSSARY L44 仍要求旧 evidenceLevel。 |
| **P0-3 U / return / 局部优势 / 全局价值 / shaping 重复计分** | 评价设计 §1.5（L96–L131）；`strategy_assessments` 字段（L227）；ADR-0013 决定 5（L19） | 已解决 | 主结果先预注册二值 `Y_T`、`P_T` 是独立次级指标；`U` 仅在 λ/伤害量纲/可补偿性预注册时作标量，否则报向量/Pareto；硬安全用 veto；return-to-go 只选一种分解；`G_t` 是 realized return 非因果；shaping 只能是 `r^0+γΦ(s_{t+1})−Φ(s_t)` 且 Φ 终局=0；U（样本）/J（分布）/V（初态）/校准分开；无可靠 critic → unknown；MC/TD/GAE/PAV/MemQ/Shapley 的能声称/不能声称给到边界；`strategy_assessments` 含 estimator/baseline/horizon/n/se/ci/identifiability/status。无数值缺口。 |
| **P0-4 wasted / neutral / misled / 真值表** | 评价设计 §2.1–2.2（L135–L161）、§2.4（L190–L207）；ADR-0013 决定 6–7（L20–L21）；GLOSSARY L45–L47 | 部分解决 | 规则层面已修：`wasted` 不再是 effectLabel，仅是 `costFlag`（已占 token、未观察到使用、effect 仍 unknown）；无 memory_get/引用≠未使用；neutral 需功效足够的等价检验；misled 需可识别负效应或“已验证为假+实质采用+验证负向”，`cause` 区分记忆缺陷与 usage_issue；judge 只作 hint；独立 trial。剩余：**GLOSSARY L44 的 `wasted`/`evidenceLevel` 旧定义仍在**；`associational` 无对应输出；中性所需 MDE/power/n 不在 `recall_attributions.effect` schema；`usageCoverage` 缺失时 none_observed 如何标未知（costFlag 可仍 true，但不能当未使用）已说明但缺字段。 |
| **P0-5 分母 / 独立单位 / 后验** | 评价设计 §2.4（L190–L207）、§8（L319）；ADR-0013 决定 7（L21） | 已解决 | 曝光事件单位 `e=(taskId, recallEventId, memoryId, versionId)`、N_E、含 unknown/neutral 的分母、分母 0→null、条件率另列分母、独立 trial `(taskId,memoryVersionId,independenceKey)`、重复召回合并、Beta/Dirichlet/分层、`n_eff`、无 trial 只报先验、n=1 不显著不自动高价值、按 task/repo 聚类 bootstrap 都已写；并明确禁止只含 S/M 的 Beta。次要：Beta 与 Dirichlet/分层的默认选择未在 policyVersion 固定句中写明；Beta 下 unknown/neutral 是记 0 还是部分识别区间未显式（Dirichlet 路径可覆盖）。 |
| **P0-6 校准 / Brier-ECE / 参照 / 防泄漏** | 评价设计 §2.5（L209–L215）、§5（L256–L262）、§3 记录表（L234–L236）；ADR-0013 决定 7/10（L21、L24）；基线 L40 | 部分解决 | 规则层已写：按输出类型选 proper score、ECE 仅诊断且须同报 proper score/可靠性图/箱 n/聚类 CI、fit/calibration/heldout 按 task/repo/time 隔离、按 `{model,generator,questionVersion,rubricVersion,predicate/type,scope}` 校准、模型/题目改版旧校准失效、`interventionContaminated` 排除、LLM judge 不得自证、未校准 decision model 不 gate、Alpha/超时回退、`inputHash` 缓存、预算、offScope、成本落账。**剩余是记录层**：评价设计 §3 没有 `decision_runs`/`DecisionRun` 表，`evaluation_runs` 字段（L234）只有 kind/inputHash/promptVersion/rubricVersion/model/usage/outcome/errorCode，**放不下** ADR-0013 L24 要求的 probability/threshold/abstain/decision/calibrationId/fallbackUsed；`calibration_state` 仍写“见 V2/能力设计”（L236），而 V2 已非规范，其 L90 的 key/字段没有 modelVersion/questionVersion/rubricVersion/split/n_tasks/n_eff/estimator/properScore/baseRate/ci/binning/contaminatedExcluded，且 key 语义与 L259 冲突；`interventionContaminated`、`split` 未落到任何表字段。另：BSS 的基率须取同 heldout 集未明写。 |
| **P0-7 反事实 / 学习曲线 / 验收 / 抗游戏** | 评价设计 §2.3（L176–L188）、§4（L248–L254）、§5（L256–L262）、§8（L307–L329）；ADR-0013 决定 12（L26） | 部分解决 | 已写：resetOK=（文件/服务/凭据可完整还原 ∧ 无不可逆副作用或已隔离 mock）、replayOK 记录项、失败/超时 ITT、不可逆动作不重放、离线 harness、冻结写入、评测任务不入在线巩固、统一多臂+强基线、按任务配对/聚类 bootstrap、预注册 MDE/样本/功效/最大重复/序贯 α/FDR、n=1 不显著、≥3 连续窗口、排除任务难度/模型漂移、评测器失败不填 0/neutral。剩余：(a) C10 所列人工触点/伤害/回滚/晋升精确率/保留/迁移指标无定义，Go 门仍不可计算；(b) `matched_irrelevant` 的等 token/等长/结构匹配与匹配方法记录未写；(c) 缺固定探针、judge 盲化、阳性/阴性对照、测试完整性违规率；(d) §2.3 要求记录 `replayFailures`、`temperature`、`toolSandbox`，但 `counterfactual_runs` 表（L233）没有这些字段；(e) “不得作为在线 active/降级**唯一**证据”（L187、L233）与“不进入在线自动晋升的自动证据”（L183）字面冲突（N4）。 |

### 2.2 F1–F13

| 发现 | 当前落点（当前工作树行号） | 判定 | 剩余缺口 |
|---|---|---|---|
| **F1 把不存在的表/服务写成“沿用/已有”** | 评价设计 L219、L330–L340；能力设计 L196；基线 L30；ADR-0013 决定 13（L27）；V2 L3、L280、L285 | 部分解决 | 事实性前提已更正：评价设计 §3 开头明确“全是目标设计的新记录，schema v9 没有……从零建表”，§9 列出所有不存在项；基线把旧“已有”假设列入 Superseded。剩余：(a) 没有给出“新表总数 / 每表索引 / 迁移版本号 / 建表依赖顺序”，无法据此排 R1 迁移（v10 等全无）；(b) V2 §10 仍保留“R5 世界状态/规则/预测（承接旧 P2–P5）”“R6（承接旧 P7）”标题与旧测试数，而 V2 现在自称非规范——哪些 R 项还有效不明（N1）；(c) `calibration_state`/`reflection_episodes`/`memory_meta`/`world_experiments` 等仍落到非规范 V2。 |
| **F2 step 边界 / replace** | 评价设计 §1.3（L61–L74）；ADR-0013 决定 4（L18） | 已解决 | 不再假设 step 事件：`(sessionId, taskId, turn, stepOrdinal, sourceHash)`、`firstSeq..lastSeq`、closure ∈ tool_result/assistant_final/turn_end、replace/中断/孤立 step→unknown 不入分母、幂等键、独立评价读取器、不依赖 800 条环形缓冲、turn 收尾后台批处理都已写。次要：`turn_end` closure 与“turn 非 completed 不入评估”的关系可加一句。 |
| **F3 GoalSpec 来源与失败工具结果** | 评价设计 §1.1（L41–L42）、§1.3（L72）；ADR-0013 决定 4（L18） | 已解决 | 无 GoalSpec 服务时所有目标推断并标 `inferred:true`，只有 user_explicit 明文约束/可独立复核 verifier 判据可驱动硬结果，无 criteria→unknown；评价读取器必须读原始事件，含失败/超时/isError 的 tool/result、中间结果、所有 assistant 文本块，不复用 `collectTurnCapture` 过滤。已闭合。 |
| **F4 插件不能主动验证（无 Host 服务、无 spawn）** | 评价设计 L332–L333；基线 L29、L41；ADR-0013 决定 4（L18）；能力设计 L196 | 部分解决 | 已诚实写“当前没有 HostVerificationService；不得自起子进程绕过沙箱；无此服务验证路径未启用、不产生 verified_success”。剩余：第 1 轮要求的**HostVerificationService 合同本身**（`run({commandId,cwd,timeoutMs,outputCap,signal}) → {exitCode,startedAt,endedAt,output,workspaceFingerprint,commit}`、允许命令白名单、权限继承、失败语义）在修订稿中完全没有定义，全文仅出现服务名；实现阶段没有可请求/对接的接口。这是“可实现设计”的缺口，不是数值阈值。 |
| **F5 成本/token 全链缺失** | 评价设计 §3 `inference_costs`（L235）、§4（L253）、§9（L339）；ADR-0013 决定 12（L26） | 已解决 | `inference_costs` 字段、后台 LLM/embedding/rerank/decision 落账、无 usage→unknown 不填 0、solver token 缺失→unknown、分项互斥（不重复计已含在 solver prompt 的 card）、成本预算、budget-skipped 不填负分均已写。次要：solver usage 的宿主来源未指定（只说“若有”）；`inference_costs` 缺 `recallEventId`/`traceId` 以便单条归因；成本总量区间未定义。 |
| **F6 outcome 语义污染信用** | 评价设计 §3 `task_outcomes`（L228）、§9（L334）；能力设计 §2.2（L60） | 已解决 | `completed`→`completed_unverified`、`verified_success` 仅在有可复核验证时成立、所有 turn/end（含失败/取消/超时）与 local 子代理都要记账、远端/非本地不自动产生经验、`task_experiences` 是历史/候选而非已验证结论——都已写。无数值缺口。 |
| **F7 零提问与现有实现/状态机冲突** | 评价设计 §9（L336）；ADR-0013 决定 8（L22）；能力设计 L98；基线 L36、L38 | 已解决（设计层） | 明确零提问要改状态机：新增 provisional、system 证据晋升路径、去掉 clarification 问题输出与旧渲染、修改三工具描述、更新现有测试断言；无候选审批队列。次要：如何迁移旧 `candidate/disputed` 数据与旧 `clarification` 字段只在 F7 第 2 轮清单里一句“重渲染”，实现前需补数据迁移案例（非本轮设计阻塞）。 |
| **F8 在线反事实不可实现** | 评价设计 §2.3（L176–L188）、§3（L233）、§9（L332）；ADR-0013 决定 6（L20） | 部分解决 | 已写“在线没有 fork/resume/rewind/seed API；不得设计成在线重放”；`counterfactual_runs` 只由离线 eval harness 写入，resetOK/replayOK、不可逆不重放、ITT 均在。剩余：口径不一致——L183 写“**不进入在线自动晋升的自动证据**”，而 L187/L233 写“不得作为在线 active/降级的**唯一**证据”，后者允许它作为非唯一在线证据，与 F8 的原修正相反；应统一为“离线结果不得进入在线晋升/降级的自动证据，只用于校准/阈值/离线报告”（N4）。`replayFailures` 等字段缺失同 P0-7。 |
| **F9 decision model 零基础 / 宿主 LLM 受限** | 评价设计 §2.5（L209–L215）；CAP-11（L125、L151）；基线 L41；ADR-0013 决定 10（L24） | 部分解决 | 已写可插拔 `MemoryDecisionModel`、SystemOne `/v1/systemone` Kev-4b/SemIf 与 Hindsight 式接口、仅封闭题、abstain、按型/模型校准、未校准不实际 gate、Alpha/失败→确定性规则或宿主 LLM（纯文本 JSON+严格 schema）、inputHash 缓存只存成功、offScope、预算（例 ≤64 次/任务）、`inference_costs`。剩余：没有 `MemoryDecisionModel.judge` 的请求/响应 schema（入参/答案空间/usage/超时/并发/maxTokens），也没有 `decision_runs` 记录表；CAP-11 仍把细节指向旧决策调研笔记；未校准与“作显示建议”的落库字段未定义。 |
| **F10 新记录不在导出/删除/保留内** | 评价设计 L244、L325、L338；能力设计 CAP-14（L128、L155）；ADR-0013 决定 12（L26） | 部分解决 | 已写：所有新表带 scope/sensitivity/retention；hard delete 仅 owner/host；forget 级联清 recall_attributions/memory_credit/calibration 样本/pages/observations 并标 stale；task/session 删除清对应派生；export v2 导出脱敏元数据、派生可重建不导出、旧导入版本拒绝；审计只留数字。剩余：没有逐表删除/保留矩阵——`inference_costs`、`evaluation_runs`、`goal_specs`、`step_assessments`、`trajectory_assessments`、`counterfactual_runs`、`calibration_state`、`memory_meta`、`probe` 等各自删除什么/保留什么/多久没有说明；从 calibration 聚合中移除某记忆样本贡献如何重算；import round-trip 对版本/冲突/证据的处理只在一句“保留 provenance/version 与拒绝畸形”；导入是否会把旧记录当新独立证据未写。 |
| **F11 调度能力被高估** | 评价设计 §4（L250–L254） | 已解决 | `eval_jobs` 字段（job_key/kind/task_id/session_id/turn/priority/input_hash/payload/status/attempts/max_attempts/next_attempt_at/lease_until/budget_tokens/used_tokens/error_code）、每 kind 并发上限、指数退避、lease 回收、预算耗尽写 budget-skipped、不填负分、触发源含全部 outcome/verification/compaction/维护/启动恢复、无宿主 idle 事件（插件定时器近似）、LLM judge≤5/任务、后台≤solver 输出 token 20%、decision≤64/任务 都已写。无数值缺口。 |
| **F12 召回/使用埋点接入点有限** | 评价设计 §3（L229–L230）、§2.1；CAP-08（L122、L147）；基线 L41 | 部分解决 | 已写六面 receipt（auto_card/memory_search/get/reflect/page/observation/skill）、实际渲染 id@version/rank/region/tokens（预算截掉不写）、queryHash、policyVersion、`message source` 带 recallEventId、使用检测只对本 turn 的 id、cited/applied 需锚点、模型自报低权。剩余：(a) “只对本 turn 注入过的 id”仍未把工具面搜索新得的记忆纳入（见 C6）；(b) 工具返回（`memory_search/get` 结果）如何把 `recallEventId` 带出、旧工具 output schema 的 `additionalProperties:false` 如何升级，未写；(c) `memory_get` 参数解析的 id 与 `versionId` 绑定规则、同调用重复事件幂等键未在修订稿重申；(d) 自动召回扩到每 N 轮/compaction 后（原只在 step=1）未写。 |
| **F13 评测门/harness 不可用** | 评价设计 §8（L328）；§2.4；§5；§9 | 部分解决 | 已从两臂扩为五臂 + full_context/raw_evidence，写入冻结/隔离、任务配对聚类 bootstrap、≥3 窗口、solver+memory 双侧 token、成本、失败/缺失报告、非劣门与 CI。剩余：人类触点/纠正/伤害/回滚/自动晋升精确率/重复错误/负迁移/保留迁移等指标仍无定义与分母（C10）；`matched_irrelevant` 匹配方法未规定；固定探针与对照缺失；harness 本体实现属 R0 预期，但验收口径必须先冻结才可写测试。 |

## 3. 新引入的矛盾与仍未闭合的关键项

### N1（Critical）规范文件的规范性自相矛盾

- [规范基线](../design/memory-design-normative-baseline.md#L6-L12) 的唯一规范顺序把“ADR-0012 与 V2 设计中未被 1–3 修订的部分”列为第 4 档、把“ADR-0011 与原目标设计中未被以上修订的其余原则”列为第 5 档；[ADR-0013](../adr/0013-process-evaluation-zero-question.md#L27) 也写“其余与本文不冲突原则继续有效”。
- 同时 [V2](../design/memory-self-recursive-improvement.md#L3)、[ADR-0012](../adr/0012-self-recursive-memory-loop.md#L3)、[ADR-0011](../adr/0011-explicit-world-and-value-models.md#L3)、[目标设计](../design/memory-world-value-model-target.md#L3) 的页首都写着“**非规范历史文件……只作历史轨迹，不作实现/验收依据**”；ADR-0011 L8 甚至又说“本文未冲突部分继续有效”，与 L3 自相矛盾。
- 后果不是文字问题：规范性文件多处把关键合同委托给这些“非规范”文件——能力设计 L58–L59、L100 引用 V2 §5 证据阶梯；评价设计 L236 把 `reflection_episodes/calibration_state/memory_meta` 的字段交给“见 V2/能力设计”；ADR-0013 L27 仍把 ADR-0011 其余原则当规范。实现者无法判断 V2 §5 的证据阶梯、trustTier、`memory_credit` 信号枚举、`calibration_state` 字段、ADR-0011 的 scope/证据/时间/审计/删除/fail-open 原则是否可依据。
- 修法（二选一，且必须统一）：(A) 把这四个文件的页首改成“历史说明，但未被第 2 轮修订的部分仍按基线第 4/5 档有效”，并列出未被修订条款清单；(B) 把仍需要的规范内容（证据阶梯、trustTier、scope/证据/时间/审计/删除/fail-open、calibration_state 等）上移进基线/评价设计/能力设计/ADR-0013，历史文件全部只读。

### N2（Critical）两条“唯一优先级”不一致

- [基线 L7–L11](../design/memory-design-normative-baseline.md#L7-L11)：ADR-0013 → 评价设计 → 完整能力设计 → ADR-0012/V2 → ADR-0011/目标设计。
- [ADR-0013 L15](../adr/0013-process-evaluation-zero-question.md#L15)：本 ADR → 规范基线 → ADR-0012 → ADR-0011 未修订部分 → **修订后的评价/能力设计**。
- 两处都自称唯一顺序，但评价/能力设计的位置相反。一旦发生冲突（例如 V2 旧三臂/旧 OR 条件 vs 评价设计统一臂），按 ADR-0013 的链条 ADR-0012 会压过评价设计；按基线则评价设计压过 ADR-0012。虽然多数条款已被 ADR-0013 的实质决定覆盖，但“未被以上修订”的判定本身依赖顺序，必须先统一（建议以高优先级 ADR-0013 为准，把基线 L7–L11 改成与 ADR-0013 L15 同一顺序并删掉“唯一”重复声明）。

### N3（Major）GLOSSARY 仍是旧口径，直接推翻新合同

- [GLOSSARY L44](../../GLOSSARY.md#L44)：“对一次召回的记忆判定 supported / misled / **wasted** / neutral / unknown，记录 **evidenceLevel**、method、confidence 与反事实引用。”——与评价设计 L135–L174（wasted 仅 costFlag、evidenceLevel deprecated、三轴/四标签）正相反，而 GLOSSARY 是对用户与实现的术语规范来源。
- [GLOSSARY L36](../../GLOSSARY.md#L36)：provisional “不是 active/已证实”——与 ADR-0013 L16 的 `recallEligible = governance=active ∧ evidenceTier∈{provisional,established}` 及能力设计 L51 冲突；provisional 是成熟度轴，active 是治理轴。
- [GLOSSARY L30](../../GLOSSARY.md#L30)：“用户画像仅由用户明确表达（**或已确认**）”——“已确认”是旧审批口径残留，而 L30 的易混点又写“没有逐条确认问题”。
- [GLOSSARY L49](../../GLOSSARY.md#L49) 称 learning log 是“只读视图”，能力设计 L161 给其“自然纠正、忘掉、暂停”动作；需说明“视图只读、动作路由控制面”。L39 仍用“记忆单元（Memory Unit）”而未映射到 MemoryRecord；L43 把“全局 U/V”混写（U 是单轨迹样本，不是全局）。
- 基线 L28 只列了旧版 GLOSSARY 三处已被修订，第 2 轮新增的 L36/L44 等并未处理；这是本轮验证中最容易立即修掉、但目前必然导致实现/用户口径分叉的缺陷。

### N4（Major）离线反事实的在线用途口径收紧后又放宽

- 评价设计 L183 标题句：“离线 harness（仅离线，**不进入在线自动晋升的自动证据**）”；L332、ADR-0013 L20 也说在线不能做反事实。
- 但 L187：“不得作为在线 active/降级**唯一**证据”；L233 表：“**不用于在线唯一证据**”。这留下了“作为非唯一在线证据即可参与晋升/降级”的合法解释，与 F8 的修正（离线结论只用于 R0/R7 校准与阈值）相反。建议统一写成“离线 counterfactual 不进入在线自动 active/降级证据链（仅用于校准、阈值、离线报告）”。

### N5（Major）因果型当归因没有使用锚点时，信用分摊无定义

- 评价设计 L149 允许 `misled interventional` 即使 `useEvidence=none_observed`；L157–L159 允许 `supported` 在“因果设计成立且无显式 use”时成立。
- 但 L303 的 `share(m)` 定义在 `U_o = 有使用锚点的 memory versions` 上；无使用锚点时集合为空、分母为 0，“无法分摊→shared-credit，置信降低，不每项全给”没有可计算规则（均分？按曝光？按独立性？不给 credit？）。这会导致同一类 supported/misled 事件在不同实现里一半给信用一半不给，直接破坏“零自服务证据/可复算信用”的验收。需要补一条确定性默认（例如：interventional-only 归因若没有 use 锚点，不进 `memory_credit`，只更新归因记录与上下文成本；或预注册空锚点时的均分/独立性规则）。

### N6（Major）DecisionRun / calibration_state schema 缺失

- ADR-0013 L24 要求记录 model/questionVersion/rubricVersion/probability/threshold/abstain；评价设计 §2.5 复述了同样要求，但 §3 的记录表没有任何 `decision_runs`/`DecisionRun`，`evaluation_runs`（L234）也没有这些字段。
- ADR-0013 L24 的“未校准→不实际裁剪/改晋升”“按类型/模型校准”“校准样本”需要落表；`calibration_state` 只在 L236 写“见 V2/能力设计”，V2 已是非规范历史文件且 L90 的字段是旧稿（key 无 model/questionVersion/rubricVersion、无 split/properScore/contaminatedExcluded/n_eff/baseRate/ci）。
- P0-6 和 F9 的规则因此只能算“有政策、无记录合同”。应把 `DecisionRun` 与 `CalibrationState` 作为评价设计 §3 的正式记录行（带 split、n_tasks、n_eff、estimator、properScore、baseRate、ci、binning、contaminatedExcluded、modelVersion、questionVersion、rubricVersion、阈值、calibrationId），并删除对 V2 字段的委托。

### N7（Major）能力 §8 的“仍未完全设计”与 §9 “此稿是完整设计”冲突，且 P1 无合同

- 能力设计 §8 L191 自己列出仍未完全设计/待补齐：具体 page 选择/刷新阈值与预算、**team 授权细粒度模型**、**多模态索引 schema**、decision model 校准样本规模与阈值、memory value 权重公式、长期 retention/forgetting 具体阈值；§9 L196 却称“此稿是完整设计”。阈值/权重可以用 R0 实测冻结（且已给 structural default），但 team ACL 的成员/角色/读写/撤销模型与多模态 MediaRef/索引/权限/删除 schema 是结构设计，不能“用实测数据冻结”。
- CAP-15（团队共享）、CAP-16（多模态）、CAP-17（可携带/运维）仍只有一行名词+证据等级；若它们不属于本期，需明确写“out of scope，不作持平声明”，而不是仍留在 “Capability Contract” 表中并计入 §7 的“完整能力”。
- 同时 §4 有 17 个 CAP 但没有任何 CAP→验收用例 ID；§8 说“每个 CAP 至少……测试”却没有给可追踪 ID。第 1 轮 C7 要求的“逐项 acceptance ID”未落实。

### N8（Major）`pinned` / `normativePriority` 仍没有字段

能力设计 L100 写“**规范值 pinned**：用户明确偏好/硬约束不被任务成功率/记忆价值降权或归档”，基线 L21 也提“normative pinned”；但 `MemoryRecord`（L33–L48）没有 `pinned` 或 `normativePriority` 字段，也没有在召回预算裁剪/晋升降级规则中按字段排除的门控。V2 §6.5 的 memory value 公式仍在非规范历史文件里。M6 的“规范承诺不被 utility 投票掉”目前只是口号，不可验收。建议加 `normativePriority`/`pinned` 字段和“仅同 authority 非 pinned 才可被 value 调序/降级”的不变量。

### N9（Minor）枚举、引用与命名漂移

1. `GoalSpec.status` 枚举为 `active|replaced`（评价设计 L38），但 L43 说 agent 自提目标变更只是 `proposed`——枚举缺 `proposed`。
2. recall surface 命名两套：评价设计 L229 `auto_card/memory_search/get/reflect/page/observation/skill` 与 CAP-08 L122 `auto_card / memory_search / memory_get / memory_reflect / page / observation / skill`；需统一为一个枚举。
3. 能力设计 L24 引用 “（按类型，§7）”（§7 是前沿对照，冲突在 §6）、“（ClarificationGate，§8）”（§8 是验收，gate 在评价设计 §6）；是坏链接。
4. 评价设计 L251 写 `evaluation_runs.status='budget-skipped'`，但 L234 的 `evaluation_runs` 只有 `outcome/errorCode` 无 `status`；建议统一字段。
5. 信用写入者名称：ADR-0013/能力设计为 `policy engine`，评价设计 L304 为 `promotionPolicy`；宜统一。
6. ADR-0013 状态“提议（第 2 轮修订，**待确认**）”、V2 “待确认”、能力/评价“第 2 轮修订”；基线 L3 说“从本文件生效起”。请明确“待确认”指 ADR 流程状态、不是等待用户逐候选确认，并统一生效口径，避免与零提问/最大自主混淆。

## 4. 结论与修复优先级

**结论：不能签收为无矛盾、完整可实现的最终设计；仍有 Critical 残留。** 第 2 轮已实打实修复了第 1 轮多数数学/权限/零提问缺陷，但新增的规范性文件页首声明与基线、ADR-0013 的优先级条文互相冲突，且增长门 / 决策记录 / 信用分摊 / P1 能力合同尚未闭合，属于“可进入下一轮修订”，不是“可进入实现”。

建议的修复顺序（都在设计层，不需问用户）：

1. **N1+N2**：先定规范权威与唯一优先级。四个历史文件要么保留“未修订部分有效”并给清单，要么全部降为纯历史；同时把基线优先级改成与 ADR-0013 第 1 条完全一致。
2. **C10/P0-7/F13**：把 Go 门用到的每个指标写成公式+分母+窗口+聚合单位；规定 `matched_irrelevant` 等 token/等长/结构匹配和记录方法；补固定探针、judge 盲化、阳性/阴性对照、tamper/test-integrity 指标与失败自动降档规则。
3. **C6/F12/N5**：把 `memory_use` 的适用面改为“本 turn 任一 surface 实际渲染过的 id@version”；为无使用锚点的 interventional 归因写确定性信用规则；明确 `y` 与 supported/misled 的对应、`share` 的 `u(m)` / `independence(m,o)` 取值；补 tool-result 的 recallEventId 与旧 schema 升级。
4. **P0-6/F9/C5/N6**：在评价设计 §3 增加 `decision_runs` 与新版 `calibration_state` schema（含 split、model/rubric/questionVersion、contamination、properScore、CI、abstain/threshold/calibrationId）；删掉对非规范 V2 字段的委托；给 `recall_attributions.effect` 补 mde/power；给 associational 一个明确映射。
5. **C7/F1/N7**：给每个 CAP 一个验收用例 ID；P0 逐项写请求/响应/失败/权限/入口；P1 团队 ACL/多模态要么补（可实现的）合同，要么明确 out of scope 并取消“完整/持平”暗示；把 §8 的“需 R0 冻结”限定为数值阈值/权重，结构 schema 必须现在设计。
6. **N3/N8/N9**：更新 GLOSSARY L30/L36/L39/L43/L44/L49；MemoryRecord 加 `pinned`/`normativePriority` 与不变量；修枚举与坏引用。

以上任何一项修完后，建议再做一轮“只核对条款/枚举/字段一致性”的机械检查（grep 旧词 `wasted/evidenceLevel/active(established)/已确认/沿用` 等），再谈进入实现。

*审计边界：本次只读文档、未运行代码/测试、未修改除本文件外的任何内容；数值阈值是否合理留给 R0 实测。*
