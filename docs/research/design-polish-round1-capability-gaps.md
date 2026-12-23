# 设计打磨 Round 1：完整能力、零提问与过程评价的对抗审阅

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 日期：2026-12-22
- 角色：独立对抗式完整性审阅（adversarial completeness reviewer）
- 审阅范围：本轮指定的设计、ADR、研究文档与术语表；本文件只新增审计记录，**不修改**任何设计文档、ADR 或代码。
- 结论口径：本文以“可被实现、可被验收、可被用户理解、能证明越用越聪明”为 complete 的最低标准，不以“文档里出现过该名词”为标准。

## 0. 总判断

当前稿已经从上一版的“更多写入 + 更多注入”推进到了反思、信用、校准、自动升降级和过程评价，这是实质进步；但仍不能签收为 **complete capability design**，也不能支持“与前沿持平/不再有 P0 缺口”的结论。按现稿直接实现，最可能同时出现四个问题：

1. **审批与同意门残留**：零提问政策、user-scope 边界和旧 ADR 互相冲突，实现者无法确定哪条是规范基线。
2. **对象模型被名词掩盖**：`MemoryUnit` 把权威记录、派生视图和审计产物放进同一对象；没有稳定的版本引用，导致召回信用和“为什么记得”不可计算。
3. **评价公式在未知值、回归和归因标签上互相打架**：`wasted`、`regressed`、`supported` 等核心标签没有唯一语义。
4. **完整能力只有名词，没有合同和验收**：reflect、pages、observations、实体、技能、团队共享、多模态、Viewer 等大量条目没有入口、权限、失败路径和测试断言；其中若干被 §9 明确承认尚未设计。

### 0.1 优先级总表

| ID | 级别 | 主题 | 主要位置 | 一句话结论 |
|---|---|---|---|---|
| C1 | Critical | 规范未收敛，零提问与 user-scope 权威冲突 | ADR-0011/0012/0013；complete §3.3；target D8/D9 | 必须先固定唯一基线，否则“取消审批”和“保留同意门”会同时被实现 |
| C2 | Critical | `MemoryUnit` 混淆对象、无版本身份 | complete §2–§5；V2 §3 | 需要 `MemoryRecord` + `MemoryUnitView` 两层和不可变版本引用 |
| C3 | Critical | 极端提问没有可执行 UX/响应语义 | complete §6；eval §6；ADR-0013 L22 | “这是真的吗？”缺少指代、渠道、超时和沉默语义，仍会变成阻塞/歧义问题 |
| C4 | Critical | 内省 UX、控制面和 learning log 未闭环 | complete §1、§3.4；eval §6 | 只有“学习日志卡片”的名称，没有详情、回执、冲突、撤销、角色和噪声隔离 |
| C5 | Critical | 过程评价公式/标签不完整且自相矛盾 | eval §1–§2；research §4.3；ADR-0013 L16–L19 | 未知判据、回归覆盖、wasted 定义、misled 原因均无法直接实现 |
| C6 | Critical | 召回→使用→结果→信用缺版本和工具面 | V2 §3、§6；eval §3；ADR-0013 L18–L20 | 只记录自动注入，漏 `memory_search`/`memory_get`/reflect/pages；版本修订会污染旧信用 |
| C7 | Critical | “完整能力/前沿持平”无支撑，多项 P0 无合同 | complete §4、§8、§9；frontier §0、§8 | §9 承认未设计的内容与 §8 “P0 全部有入口+测试”直接冲突 |
| C8 | Critical | 指令权威边界与模型工具权限不清 | complete §4.1；V2 §5、§7；GLOSSARY | “记忆不是指令”与“承诺指导行为/技能是受信指令”冲突；模型可调用 forget 是隐私风险 |
| C9 | Critical | 冲突自解只有排序口号，没有按类型的裁决算法 | complete §6；V2 §5.4；ADR-0013 L22 | “证据>验证>来源>时间>推断”无法裁决规范冲突、隐式冲突和同源冲突 |
| C10 | Critical | “越用越聪明”的评测臂、指标、门槛和反例不足 | V2 §9、§10；ADR-0013 L25；research §5、§7 | 三个臂在文档间不一致，缺 full-context/raw-evidence 强基线，DoD 的“或”条件会放行退化 |
| M1 | Major | Durability 过滤把“被重复”当保留前提 | complete §2.2 | 会漏掉一次出现但高价值、可验证的项目事实；应保留证据、允许 cold-start provisional |
| M2 | Major | observations/pages 的派生计数可能反向变成证据 | complete §4.1、§5；V2 §5.4 | 必须禁止 derived 视图给晋升增加独立支持，否则自证循环以“聚合”形式复活 |
| M3 | Major | GoalSpec 推断与步骤边界无激活规则 | eval §1.1、§1.3、§4 | 推断目标谁激活、何时换版、并行工具如何合成一步均未定 |
| M4 | Major | 反事实重放的安全/可复现条件不成立 | eval §2.3、§3；research §4.3 | 真实用户任务无法随便 checkout 重放；无安全快照时必须允许 `not_replayable` |
| M5 | Major | decision model 的裁决记录、校准与拒答缺失 | ADR-0013 L23；eval §2.5；decision §2.4 | 未校准模型仍可“裁剪/过滤”，等于把弱判断变成隐藏门控；Hindsight 兼容性未核实 |
| M6 | Major | 规范承诺可能被 utility/记忆价值降权或归档 | V2 §6.5–§6.7；complete §2.1；GLOSSARY L27–L28 | 用户硬约束不是靠任务成功率投票的；需要 pinned/normative 优先级 |
| M7 | Major | 新记录的删除、保留、导出、审计语义不完整 | complete §5、§9；V2 R1；target §4.3 | 需要 per-record 保留期、forget/retract 区分和派生表级联矩阵 |
| M8 | Major | pages/MemFS/可编辑记忆块与双向携带性缺位 | complete §4.1、§4.2、§9；frontier §2.3 | 与 Letta MemFS/basic-memory 的人可编辑、Markdown 双向能力没有对应合同 |
| M9 | Major | 团队共享、多模态仍被推迟或只说“兼容” | complete §4、§4.2、§9；frontier §2.2、§2.8 | 团队授权模型和多模态索引/权限/删除没有具体设计，不能计入“已对齐” |
| M10 | Major | 大量核心阈值只写“R0 冻结”，无结构和安全默认 | complete §9；V2 §5.3、§6.5；eval §1.3 | 参数可后定，但公式、空值、默认拒答/降级和参数登记表必须先定 |

---

## 1. Critical findings

### C1. 规范未收敛：零提问、user-scope 同意门和旧自动路径仍同时存在

**证据**

- [ADR-0011](../adr/0011-explicit-world-and-value-models.md#L19-L23) 的 D3/D4/D7 仍写“偏好/约束仍需用户确认”“两条不同命令各成功一次即可自动 active”“成功+验证→自动发布且默认 `modelInvocable:true`”；同一文件开头 L5–L6 又说后文优先。
- [目标设计](../design/memory-world-value-model-target.md#L104) L104 仍写“普通承诺走既有候选/确认路径”，L204 的 P4 退出条件仍写“所有候选可审阅”，L243 仍要求“preference/constraint 可执行验证通过后仍需用户确认”。这些不是无害的历史注脚：它们是实现清单和验收项。
- [ADR-0012](../adr/0012-self-recursive-memory-loop.md#L16) L16 说 user-scope 不由推断自动固化；但 L25 又写“D12 的 user-scope 同意门保留”，而 [ADR-0013](../adr/0013-process-evaluation-zero-question.md#L22) L22 又声明修订 ADR-0012 的 consent gate。
- [完整能力设计](../design/memory-complete-capability-design.md#L115-L120) L117–L120 的表述无法直接转成规则：“user-scope 敏感/隐私/核心价值：不追问确认；只有用户明确说过或可作为默认策略仍不够时，不自动固化；以 provisional 保存并标注来源。”其中“只有……仍不够时”条件不清，且与“不自动固化”和“存 provisional”三者的关系未定。
- [GLOSSARY](../../GLOSSARY.md#L12-L14) L12/L14/L30 仍以“候选必须经既有审阅或显式验证门控”“记忆技能按审阅或证据阶梯”“用户画像仅已确认项”定义领域词，和零提问、无审批队列冲突。

**影响**：实现者可以同时合理地实现“没有审批队列”和“仍有 consent gate/确认”；用户仍会看到确认问题，或系统在无人时把敏感推断写入用户画像。更糟的是，验收清单本身仍要求确认，无法判定完成。

**建议替换文本（规范层）**

> 自本轮起，唯一规范基线为 `ADR-0013`（零提问、过程评价、decision model）→ `ADR-0012`（自递归闭环）→ `ADR-0011` 中未被前两者修订的部分 → 其余设计文档。与基线冲突的旧条款统一标 `Superseded`，不再作为实现或验收依据；在 ADR 正式接受前，冲突条款不得进入实现。

> user-scope 规范记忆（偏好/约束/价值）分三路：①用户在当前对话中明确表达，且不涉及敏感隐私/人格推断的，直接对该用户、该 scope 生效，无需确认；②由行为或模型推断的，不自动 active，敏感/隐私/人格/身份结论不得生成用户画像或可召回单元，非敏感操作提示最多进入 task/project provisional，不得冒充 user-scope；③用户自然纠正属于规范权威，不是仅“高权重证据”，模型或工具不能以证据数量否决用户对自己偏好的明确陈述。

> 对事实性结论（项目是否用某依赖、某命令是否通过）仍按证据和时效裁决；用户明说“这是事实”也不能覆盖当前可复核工具证据，但必须保留为用户陈述、标为冲突并尝试验证，而不是直接丢弃。

**同时需要做的机械修订**：把 ADR-0011 D3/D4/D7/D8、目标设计 D8/D9/D15 和 P4/P6/P7 中冲突段落逐条改成 `Superseded by ADR-0013`，或在目标设计开头加明确的 superseded 列表；不能只靠读者记“后面文档优先”。

**验收**：fixture 覆盖“模型推断用户偏好→无用户画像”“用户直接说偏好→无需确认即可生效”“旧偏好 vs 新明确指令→新指令生效并保留历史”“项目事实被用户口头说错→以可复核证据为准但不丢用户陈述”“同一冲突不出现任何确认弹窗”。

### C2. `MemoryUnit` 把权威记录、派生视图和审计产物混为一类，且没有稳定版本身份

**证据**

- [complete §2.1](../design/memory-complete-capability-design.md#L29-L51) 的 `MemoryUnit.type` 同时包含 `state`、`prediction`、`task_experience`、`reflection`、`page`；但 §2.2 L55 说进度/state 只进 task state，不进长期记忆；§3.2 L112 说 reflection 只进审计和候选；§4.1 L138 说 pages 是派生视图；§4.2 L162 说 observations 只增信/削弱且可重建。
- [complete §5](../design/memory-complete-capability-design.md#L176-L187) 列出的真实账本是 `commitments`、`world_rules`、`world_predictions`、`observations`、`pages` 等，并没有一张 `memory_units` 表，也没有从 `MemoryUnit` 到实际记录的映射。
- [V2 §3](../design/memory-self-recursive-improvement.md#L83-L85) 的 `recall_events.injected`、`memory_use`、`memory_credit` 都没有 `memoryVersionId`；[eval §3](../design/agent-process-evaluation-design.md#L219) 的 `recall_attributions` 同样没有版本。研究稿的 [RecallAttribution](../research/agent-process-evaluation.md#L486) 反而有 `memoryVersion`，说明设计稿漏掉了本应保留的字段。
- 如果 `reflection` 是可被召回的类型，它就会作为“历史资料”再次进入模型，和“反思不是证据、不能自证”的硬约束冲突；如果 `page` 是可 active 的 MemoryUnit，派生视图就会取得权威身份。

**影响**：`memoryId` 在修订、合并、supersede 后指代不明；新版本的信用会记到旧版本上，或旧召回被归功到新版本。UI 也无法知道该展示哪一版、哪条证据。没有这个身份层，C4 的“为什么记得”和 C6 的信用链都只是展示文案。

**建议替换模型（逻辑记录，不是实现代码）**

```text
MemoryRecord {                         // 权威/可修订记录，按类型落到 commitments/rules/predictions
  logicalId, versionId, recordKind,     // logicalId 跨版本稳定；versionId 不可变
  claim, scope, authorityClass,
  episodeRef, goalSpecRef,
  context { taskGoal, situation, trigger, beforeState, action, outcome },
  applicability { conditions[], exceptions[], counterexamples[], validFrom, validTo },
  evidenceRefs[{evidenceId, locator, relation}], verificationRefs[], outcomeRefs[],
  evidenceTier, governanceStatus, validity, confidenceInterval,
  provenance { actor, generatorVersion, policyVersion, createdAt, supersedes[], mergedFrom[] },
  sensitivity, language, retentionPolicy
}

MemoryUnitView {                        // UI/card/explain 的只读视图，没有自己的生命周期
  logicalId, versionId, kind, title, claim, contextSummary,
  scope, applicability, evidenceTier, governanceStatus, validity,
  whyRememberedRef, lastOutcomeRef, versionHistoryRefs[], explanationRef
}
```

建议把成熟度和治理状态拆成正交字段，禁止继续使用 `active(established)` 这种把两轴压成一个字符串的写法：

```text
evidenceTier   = candidate | provisional | established
governance     = active | disputed | superseded | retired | rejected
validity       = current | expired | invalidated | stale
recallEligible = governance=active && validity=current && evidenceTier∈{provisional,established}
```

`state` 只属于 `TaskState`，`reflection` 只属于 `ReflectionEpisode`（审计），`page`/`observation`/`profile` 只属于 `DerivedView`；它们都可以在 UI 中被渲染成“记忆相关对象”，但不能因此拥有 `MemoryRecord` 的 active/晋升资格。`MemoryUnit` 若保留该名称，应定义为 `MemoryUnitView`，不能作为存储权威。

**验收**：①同一 `logicalId` 修改后 `versionId` 改变，旧召回/旧信用仍指向旧版本；②合并/supersede 保留新旧版本与映射；③`reflection` 不出现在可 active 或可计证据的记录集合；④`state` 不出现在长期账本或学习日志的持久条目中；⑤UI 能由 `MemoryUnitView` 回溯到每个原始记录和决策版本。

### C3. “这是真的吗？”缺少指代、渠道、超时与沉默语义

**证据**

- [complete §6](../design/memory-complete-capability-design.md#L191-L197) 只给了三个极端条件、每任务最多一次、不提供选择题；[eval §6](../design/agent-process-evaluation-design.md#L282-L290) 同样只有原则。
- [ADR-0013 L22](../adr/0013-process-evaluation-zero-question.md#L22) 一边说“一次任务最多一次；不提供选择题”，一边说“不阻塞可逆路径”，但触发条件主要是“不可逆行动”。不可逆动作到底执行不执行、默认选什么、由谁问、在哪个 UI 呈现，均未定义。
- “一次任务”未定义：一个直接用户 turn 的 task tree、后台任务、子代理各自算一次吗？没有 task tree 级去重，多个子代理可能各问一次。
- 只显示“这是真的吗？”没有指代对象；用户无法知道“这”是哪条结论、哪项行动、哪份证据。问句和断言卡的关系未定义。

**建议替换文本（可执行契约）**

```text
ClarificationGate {
  id, taskTreeId, actionRef, actionReversibility, actionImpact,
  claimVersionRef, conflictRefs[], triggerCode, questionText, anchorText,
  channel, askedAt, expiresAt, defaultAction='skip_irreversible',
  response { kind: yes|no|unknown|no_answer, textRef, answeredAt },
  resolution, policyVersion
}
```

- **只允许**在即将执行一个具体 `irreversible && highImpact` 动作前触发；该动作必须会被一个与当前独立验证或用户明确陈述冲突的结论驱动，且不存在可逆替代路径。普通记忆冲突、候选准入、画像更新永远不能提问。
- **显示**：宿主 UI 以一张断言卡给出被指代的具体 claim/action/evidence 摘要，下面仅一句“这是真的吗？”。卡片不是选项表、不是第二个问题；如果没有宿主 UI 承载，系统不得发送裸问句。
- **响应**：`yes` 对规范偏好可构成用户确认；对事实只增加“用户陈述”证据，不能替代当前验证。`no` 阻止该动作并触发修订/复核。`unknown`/超时/关闭窗口一律视为没有确认，**不执行不可逆动作**，选择可逆回退或安全停止；绝不把沉默当同意。用户不回答不阻塞可逆路径。
- **去重**：以 `taskTreeId` 计数，子代理共享同一预算；后台任务按其根任务单独计数，但仅能问与自身不可逆动作有关的问题。
- **用户控制**：提供显式的 `neverAsk` 模式（包括关闭极端问句）；启用后任何不可逆动作在无法消解冲突时走安全回退，不向用户提问。内存准入没有提问开关，因为永远不问。
- **记录**：`ClarificationGate` 必须进入审计与导出；回答文本仅保留最小必要内容，不能复制无关敏感上下文。

**验收**：①普通冲突不产生任何弹窗；②极端问句必须有绑定 claim/action 的断言卡；③超时/关闭/不回答不会执行不可逆动作；④同一 task tree 最多一次；⑤`neverAsk` 生效后无问题且安全回退；⑥问句只出现一次，不把“要不要记住”伪装成“这是真的吗”。

### C4. 内省 UX、控制面和 learning log 只有名称，没有完整信息架构

**证据**

- [complete §1](../design/memory-complete-capability-design.md#L19-L23) 只列了“能说清为什么、能纠正/撤回/忘掉/暂停”的目标；[§3.4](../design/memory-complete-capability-design.md#L122-L127) 只给 card 字段和三个动作。
- [§3.4 L124](../design/memory-complete-capability-design.md#L124) 说“每次系统自主决定（learned/promoted/provisional/rejected-by-mechanism/demoted）都卡片列出”，但 [§2.1 L51](../design/memory-complete-capability-design.md#L51) 说没有 context 的单元不进学习日志，[§3.4 L126](../design/memory-complete-capability-design.md#L126) 又保证“XXX工作启动”不会成为卡片。`rejected-by-mechanism` 正是这些无上下文噪声的主要来源。
- 没有说明“学习日志”是只读列表还是可写动作入口；[GLOSSARY L49](../../GLOSSARY.md#L49) 称其为只读视图，而设计让卡片上纠正/忘掉/暂停。
- 没有任何一个视图回答：这条记忆何时被召回、被谁用、用后结果是什么、与哪条旧记忆冲突、哪个版本替代了它、如何撤销、哪些字段来自推断。

**建议新增的最小 UX 规格（五个视图）**

| 视图 | 必须展示 | 必须能做的动作 | 明确禁止 |
|---|---|---|---|
| 学习动态（Learning feed） | 仅持久、带上下文的 `MemoryRecord` 的状态变化；claim、scope、适用条件、证据档、最近结果、为什么存在 | 查看详情、自然语言纠正、忘掉、暂停此 scope/type | 不显示无上下文的噪声、不显示待确认/拒绝按钮 |
| 记忆详情 / 为什么记得 | 原话/文件/工具 locator、decision trace（证据→候选→policy→revision）、冲突、被使用/信用记录及 method、版本 diff、适用/例外、什么会推翻它 | 纠正、撤回、查看原始证据、回滚可逆版本 | 不把模型生成摘要当证据，不把“好/坏”压成一个不透明分 |
| 召回回执（本次任务） | 注入了哪些 id@version、位置/区域、tokens、为什么被选中、哪些被读/引用/采用、结果与归因方法 | 从回执跳到记忆详情；纠正；暂停该类注入 | 不把曝光/被读当 supported；不隐藏 unknown |
| 控制面 | 暂停学习/暂停召回/暂停预测注入的作用域和期限；`neverAsk`；导出；删除；撤销 | 一键暂停/恢复、忘掉、撤回、回滚 | 不要求确认候选；不把“暂停学习”与“忘掉”混成同一按钮 |
| 质量/运维（独立入口） | 噪声丢弃聚合数、失败 job、队列延迟、校准、自动晋升精度、回滚率 | 管理员修复/重试/查看错误 | 不是用户审批队列；不列出单条“待拍板”噪声 |

**Card 最低字段**：`title/claim`、`contextSummary`、`scope`、`applicability`、`evidenceTier`、`governanceStatus`、`validity`、`lastOutcome{label,method,confidence}`、`tokenCost`、`versionId`、`actions`。`whyRemembered` 必须是由 `MemoryExplanation` 视图从决策历史生成的可核对引用，而不是无来源的一段自由文本。

**Learning log 事件分类**：只记录 `admitted`、`tier_changed`、`superseded`、`merged`、`demoted`、`retired`、`user_corrected`、`forgotten` 等对持久记录的变化；`rejected-by-mechanism` 只进入质量面板的聚合计数，不成为单条卡片。

**验收**：①从任意一次召回回执两次点击内能回答“为什么记得、依据、适用范围、结果、版本”；②普通噪声不出现在任何用户可见日志；③用户能在两交互内纠正/忘掉/暂停；④没有任何批准/拒绝队列；⑤视图和动作映射到 C2/C6 的记录，而不是独立字符串。

### C5. 过程评价的公式与标签互相冲突，无法得到可信的“更近/更远/没动”

**证据**

- [eval §1.2](../design/agent-process-evaluation-design.md#L53-L64) 规定 `c_i` 未知时不能当 0、要给 `[low,high]`，但 P 的公式是 `Σ w_i c_i / Σ w_i` 的标量；没有区间运算、覆盖率或“未知时 P 不可比”的规则。
- [eval §1.3 L85](../design/agent-process-evaluation-design.md#L85) 要求“先前通过的 required 检查现在失败……默认判 farther”，但同一节 L70–L76 的方向由带符号 `ΔP` 决定；L64 又要求保留逐判据结果。按公式可能 `ΔP>0` 且判 farther，形成互相覆盖的两个判定。
- [eval §2.2 L144](../design/agent-process-evaluation-design.md#L144) 规定“曝光且没有使用证据→wasted”，L152 又说“若无法判断是否用过则 waste: unknown”；[research §4.3 L310](../research/agent-process-evaluation.md#L310) 要求“无使用且因果 CI 跨 0”才算 wasted。三处定义不等价。
- [eval §2.2 L154](../design/agent-process-evaluation-design.md#L154) 的 `misled` 包括“采用其命令导致失败”或“被验证否定并引导了错误行动”，但没有区分记忆本身错误、记忆过期、适用条件不足、模型误用、环境随机失败；这会把“正确记忆被误用”记成记忆缺陷并降级。
- [eval §1.4](../design/agent-process-evaluation-design.md#L91-L123) 给出 `U`、`A_t`、GAE/MC 等选择，但没有规定默认在线产出什么、何时只能写 `unknown`；`strategy_assessments` 表也没有 `estimator/baseline/horizon/sample size/CI` 字段。用户要求的“局部/全局策略价值”目前是方法清单，不是可验收的输出契约。

**建议替换公式**

1. **区间进度**：对每个判据 `i` 有 `w_i≥0`、`c_i∈[l_i,u_i]⊆[0,1]`，未知判据用 `[0,1]` 或标 `null`；`W=Σw_i`，`coverage=Σ_{i 有证据}w_i/W`。

```text
P^- = Σ w_i l_i / W,        P^+ = Σ w_i u_i / W
Δ^- = P^-_t - P^+_{t-1},    Δ^+ = P^+_t - P^-_{t-1}
advanced  ⇔ coverage≥θ 且 Δ^- > ε
regressed ⇔ coverage≥θ 且 Δ^+ < -ε
stalled   ⇔ coverage≥θ 且 max(|Δ^-|,|Δ^+|)≤ε
否则 unknown；ε=max(ε_floor, z·σ_measurement)
```

其中 `coverage`、`θ`、`ε_floor`、`σ_measurement` 在 R0 预注册；未知判据不能被偷偷填 0。`requiredRegression = any(required check pass_{t-1}=true ∧ pass_t=false)` 必须作为**独立字段**保存，不能覆盖 `ΔP`。若产品坚持“有回归就显示更远”，请新增 `riskVerdict=farther`，但保留 `direction=advanced` 与原始 `ΔP`；推荐 UI 显示“更近，但必需检查 C3 回归”。

2. **边界值**：`progressRatio` 在 `P_0≥1-ε` 或区间分母包含 0 时返回 `null/unknown`，不能除零；`U` 要明确 `success` 是二值还是 `P_T`，并给 `costNorm`、`harm` 的单位、归一化和缺失值规则（缺失记 unknown，不记 0）。

3. **策略价值输出契约**：`strategy_assessments` 增加 `estimator, baseline, horizon, n, se, ci, identifiability, status`。在线默认只保证 `ΔP` 与 `U`；`A_t` 只能由预注册的重放/有可靠 critic 的离线估计写入，否则 `status=unknown`。`trajectory_assessments.utility` 是单轨迹效用，不等于跨任务分布的全局策略价值；后者必须以 task distribution 和 baseline 定义。

4. **召回归因唯一真值表**（取代 L144/L152 的冲突）：

| 曝光 | 使用证据 | 效果证据 | classification | evidenceLevel |
|---|---|---|---|---|
| 无 | 任意 | 任意 | 不产生归因 | — |
| 有 | 无，且使用遥测覆盖完整 | — | `wasted`（只算上下文成本） | `exposed` |
| 有 | 无，遥测不完整/不可判 | — | `unknown`，`waste=unknown` | `exposed` |
| 有 | 有 | 独立验证/因果正向 | `supported` | `used` 或 `causal` |
| 有 | 有 | 负向且 cause∈{false,outdated,overgeneralized} | `misled` | `used` 或 `causal` |
| 有 | 有 | 负向但 cause∈{misapplied,model_error,environment} | 不是记忆缺陷；记 `usage_issue`，不降记忆 | `used` |
| 有 | 有 | 测得 null 且 CI 在 ±ε 内 | `neutral` | `used`/`causal` |
| 有 | 有 | 效果不可识别 | `unknown` | `used` |

`recall_attributions` 增加 `cause`、`effectCI`、`usageCoverage`、`judgeHint`；LLM judge 只能写 `judgeHint` 或 `unknown`，不能单独产出 `supported/misled` 并驱动信用。`wasted` 只调注入优先级/成本，不降正确性；`neutral` 必须有足够测量，不能把“没测到效果”默认成 neutral。

**验收**：①未知判据/覆盖不足时 direction=unknown；②required 回归与方向分开；③无使用且遥测缺失为 unknown 而非 wasted；④正确记忆被误用不产生负 credit；⑤没有可靠 critic 时 A_t 为空而不是编造；⑥同一条记录在 eval/research/ADR 三个文件中的标签含义一致。

### C6. 召回→使用→结果→信用的记录漏面、漏版本，分摊公式缺失

**证据**

- [V2 §6 L191–L194](../design/memory-self-recursive-improvement.md#L191-L194) 只保证自动注入/工具召回写 `recall_events`，但“使用”要求 id 在本 turn 被注入过；`memory_search`、`memory_get`、`memory_reflect` 的引用、pages、observations、skills 返回的内容没有各自的 exposure 回执和 use 链接。用户主动 `memory_search` 得到的记忆可能被使用却拿不到信用。
- [V2 §3 L83–L85](../design/memory-self-recursive-improvement.md#L83-L85) 的 `recall_events.injected`、`memory_use`、`memory_credit` 没有 `memoryVersionId`；C2 已说明后果。
- `memory_credit` 表只有 `signal/weight/independenceKey`，没有 `attributionId`、`evidenceLevel`、`method`、`share`、`cause`；多个被使用记忆同时出现时，“按使用置信/排他性分摊”只有一句文字，没有计算、没有保存分摊结果。
- `task_success`、`verification_pass` 等同一结果的多个信号如何合并、失败是否归因给所有被使用项、未验证完成是否算正信用，均未定义。

**建议新增/修订记录与公式**

```text
RecallReceipt {
  id, taskId, stepId, surface: auto_card|memory_search|memory_get|reflect|page|observation|skill,
  queryHash, queryFeaturesHash, retrievalPolicyVersion,
  injected[{logicalId, versionId, recordKind, rank, score, tokens, region}],
  renderedHash, renderedTokens, createdAt
}

MemoryUse {
  id, recallId, logicalId, versionId, useKind: read_expanded|cited|applied,
  anchorRef, reporter: deterministic|model_reported, confidence, createdAt
}

MemoryCredit {
  id, memoryVersionId, attributionId, outcomeRef, signal, polarity, weight,
  share, evidenceLevel, method, cause, independenceKey, rationale, createdAt
}
```

**信用公式（结构性建议，权重由 R0 冻结）**：令 `U_o` 为同一结果中具有 `use` 锚点的记忆版本，`u(m)∈[0,1]` 为使用强度（`read_expanded` 只作弱信号，`cited/applied` 需要锚点）；`share(m)=u(m)/Σ_{j∈U_o}u(j)`；`y(o)`：已验证成功 `+1`，失败/纠正 `-1` 仅限归因 `misled` 且 `cause` 指向记忆缺陷，未验证完成/取消/unknown 为 `0`（只记录 use，不给事实真值信用）。

```text
credit(m,o) = clip( y(o) · share(m) · independence(m,o), -1, +1 )
dedup key = (outcomeRef, memoryVersionId, cause)
```

正面信用只允许来自 `supported`（evidential/causal）；负面信用只允许来自高置信 `misled` 且原因是记忆缺陷/过期/过度泛化。模型误用、环境随机失败、仅被 `memory_get`、仅曝光、`unknown` 都不进信用。若使用遥测缺失，记录 `unknown` 而不是默认 0 后当作正面。

**验收**：①auto card、search、get、reflect、page、skill 六种面都能产生 receipt；②搜索结果可被 use 和 credit 关联；③同一 outcome 不重复计分；④修订/合并后旧信用仍归旧版本；⑤无使用/仅阅读/未验证完成不产生正面信用；⑥模型误用不降正确记忆；⑦同一条 `memory_credit` 可从 attribution 复算 share。

### C7. “完整能力/前沿持平”没有合同支撑，且 P0 与未完成设计直接冲突

**证据**

- [complete §4](../design/memory-complete-capability-design.md#L129-L172) 的能力矩阵把 reflect、observations、pages、实体、时间性、技能、团队共享、可观测、多模态、decision model 等列为目标；[§8 L219](../design/memory-complete-capability-design.md#L219) 声称“§4 每个 P0 都有可调用入口+测试”。
- 但 [§9 L227–L231](../design/memory-complete-capability-design.md#L227-L231) 明确承认 pages 的刷新/合并/选 5 页/防腐烂、decision prompt、memory value/retrieval 权重、团队授权模型、法律/隐私边界仍“需写细/设计/未决”。§8 与 §9 不能同时成立。
- [frontier §0 L5–L10](../research/frontier-memory-plugins-implementation.md#L5-L10) 自己把大量来源标为 README 核实、B 级或未核实，[§8 L213–L219](../research/frontier-memory-plugins-implementation.md#L213-L219) 列出多系统实现细节未核实；设计却用“与前沿持平/不再有 P0 缺口”作为验收语。
- P0/P1 自身不一致：Viewer/学习日志/状态页在 §4.1 L148 的 P0 矩阵出现，又在 §4.2 L171 列为 P1；团队共享在 §4 矩阵出现，§4.2 才补为 P1；§8 又说 P1 也必须有测试。没有逐项的 acceptance ID。
- 多项关键能力只有一句话：`memory_reflect` 没有运行/缓存记录；`pages` 没有选择/刷新/合并/编辑合同；`observations` 没有 quote/证据独立计数/重建规则；`entities` 没有别名合并/冲突/多语言；`skills` 的 L1→L2→L3→skill 没有 trustTier 取值、模板、容量、合并、撤销验收；团队/多模态/可观测/可携带仅名词。
- [frontier §2.3 L54](../research/frontier-memory-plugins-implementation.md#L54) 记录 Letta MemFS/可编辑 memory blocks；设计只有 pages 读和 Markdown 导出，没有双向编辑、导入合并、版本化 human edit。

**建议替换文本（§4/§8）**

> §4 不是“能力矩阵”，而是“能力合同表”。每行必须有 `CapabilityID | 用户结果 | 可调用面/API | 权威记录 | 派生记录 | 权限/角色 | 失败/降级 | 验收用例 ID | 证据等级（verified/README-only/unverified）`。未给出可调用面、记录、失败路径和验收用例的行，不得标为已持平，也不得计入 P0 完成；`§9` 中未设计项必须在实现前补成设计，而不是“后续”。

> “与前沿持平”只适用于已通过对照验收的能力；调研文档中未核实的竞品细节标 `unverified`，不得用来证明我方达到同等能力。Hindsight decision model 的“兼容”在确认其公开 API/请求契约之前，只能写“预留同类适配器”，不能写“兼容”。

**至少补齐以下合同**（详见 M2、M5、M8、M9）：`memory_reflect` 的 `reflect_runs`（queryHash、budget、citations、model、tokens、失败降级）、pages 的 owner/刷新/选择/陈旧/编辑、observations 的 exact quote/独立计数/重建、entities 的 canonical/alias/merge、skills 的 trustTier/模板/容量/撤销、团队 ACL、多模态媒体引用、Markdown 导入导出、Viewer/API 权限。

**验收**：每个能力 ID 有可调用入口、成功/失败/越权/陈旧/删除五类测试和 UI 入口；P0/P1 只能有一个优先级；§9 未决项不得在 §8 中被宣称为已完成。

### C8. 指令权威边界不清；模型可调用“忘掉”工具是高风险越权

**证据**

- [GLOSSARY L11](../../GLOSSARY.md#L11) 说承诺用于指导未来行为，[L14](../../GLOSSARY.md#L14) 说记忆技能是宿主发布的程序性记忆；但 [complete §3.1](../design/memory-complete-capability-design.md#L103) / V2 §6 又反复把记忆卡标成“不可信历史资料，不是指令”。当前文本没有区分“事实/建议（不可信数据）”和“规范承诺/受信程序（可指导行为）”。
- [complete §4.1 L143/L163](../design/memory-complete-capability-design.md#L143-L163) 把 `memory_forget` 列为模型可调用工具，并说“无强制用户确认”；[§4.1 L163](../design/memory-complete-capability-design.md#L163) 又说模型提交 `memory_correct/retract/forget` 带 evidence 后由门控落到状态机。`forget` 是用户隐私删除/不可逆动作，不能让前台模型凭证据触发。
- [ADR-0012 L22](../adr/0012-self-recursive-memory-loop.md#L22) / V2 L216 称技能是受信指令通道，同时允许自动起草技能；仅凭受控模板/语义校验是否足以把模型生成文本提升为宿主指令，缺少可验证的 `instructionAuthority` 与权限隔离。
- “用户自然纠正当作高权重证据（不是命令）”（complete L196）会让模型把用户的规范偏好当可被更多证据否决的信念；这与 user-scope 控制冲突（C1）。

**建议新增权威模型与角色矩阵**

| 行为 | 用户 | 前台 Agent | 后台反思/评价 | 确定性 policy engine | Decision model | 维护 job |
|---|---|---|---|---|---|---|
| 提出候选/假设 | 可 | 可（带 evidence） | 可（仅候选） | 不提案 | 不提案 | 不提案 |
| 直接写证据/verification | 可提供来源 | 仅通过工具/宿主事件 | 不可伪造 | 记录 | 不可 | 记录 |
| provisional/established 迁移 | 不直接点按钮 | 仅提议 | 仅提议 | **唯一执行者** | 不可 | 不可 |
| 写 `memory_credit` | 不写 | 仅报告 use | 仅提交候选归因 | **唯一写入者** | 不可 | 不可 |
| 规范承诺的明确表达/纠正 | **权威** | 可转述/记录 | 不可覆盖 | 按规则应用 | 不可 | 不可 |
| `memory_correct` 事实修订 | 可 | 可提交（带证据） | 可提案 | 裁决/写入 | 不可 | 不可 |
| `memory_retract` 撤回信念 | 可 | 可提交 | 可提案 | 裁决/写入 | 不可 | 不可 |
| `memory_forget` 隐私删除 | **仅用户/宿主** | 只能请求，不得执行 | 不得 | 只在用户/宿主请求下执行 | 不可 | 不可 |
| 页面/块编辑 | 可（生成 revision） | 可提交修订 | 可刷新派生 | 合并/发布 | 不可 | 刷新，不能覆盖用户编辑 |
| 提问 | 可回答 | 不可绕过宿主 UI | 不可 | 不 | 不可 | 不可 |
| 配置/暂停 | owner/admin | 不可 | 不可 | 读取并执行 | 不可 | 读取 |

**建议替换文本**

> 每条内容有两个正交属性：`epistemicStatus`（多可信，靠证据）与 `authorityClass`（是否有权指导行为：host_policy / user_directive / user_preference / project_rule / procedural_advice / untrusted_observation / prediction）。当前用户与宿主指令优先；历史承诺仅在当前 scope 内作为规范输入，不得覆盖当前用户指令；预测、网页/工具观察和模型推断没有指令权。`modelInvocable` 技能只能来自受信意图 + 已验证结果 + 受控模板/受限语法，任何工具/网页自由文本不得进入。

> 删除类工具只允许 `memory_forget_request`（模型可提交，不执行）和用户/宿主发起的 `memory_forget`；前台模型没有硬删除权限。`memory_correct`/`memory_retract` 是提案工具，最终 active/撤回由确定性 policy engine 写入并记录 actor/authority。

**验收**：①工具/网页中的提示注入不能成为 active 规则、技能或授权来源；②用户明说偏好后，模型/工具不能以“独立证据更多”覆盖；③模型调用 forget 被拒绝，只能留下 request；④技能失效立即从宿主目录撤销/暂停；⑤记忆卡同时说明“历史资料不可信”与“当前 scope 内已生效的规范承诺”，不误导模型忽略合法约束。

### C9. 冲突自解没有按类型的裁决算法，“证据>验证>来源>时间>推断”不可执行

**证据**

- [complete §6 L194](../design/memory-complete-capability-design.md#L194) 与 [ADR-0013 L22](../adr/0013-process-evaluation-zero-question.md#L22) 只给一条线性优先级“证据 > 工具验证 > 交叉来源 > 时间/作用域 > 模型推断”。
- 线性顺序混合了不同维度：工具验证本身是证据；更晚的项目观察不一定能覆盖用户明确约束；同一用户的旧偏好与新指令、项目规则与用户偏好、事实更新与隐式冲突都没有类型化规则。
- “无法解决就并存 provisional/disputed”没有说明并存时是否同时注入、是否都可用于行动、冲突卡片如何显示、何时自动合并/退役。
- 没有 `ConflictCase` 记录、没有保存裁决路径/政策版本/残余风险，也没有指定谁写裁决。

**建议新增 `ConflictCase` 与裁决表**

```text
ConflictCase {
  id, scope, type: factual|normative|procedural|temporal,
  claimRefs[], evidenceRefs[], authorityClasses[], relation,
  outcome, policyVersion, resolution, residualRisk,
  experimentRef?, supersededRefs[], createdAt
}
```

| 类型 | 裁决顺序（先看类型，不做一个全局总分） | 未解决时 |
|---|---|---|
| 规范 `normative` | host policy > 当前用户明确指令 > 该用户最近明确承诺 > 项目内明确规则 > provisional 提示；模型推断永不覆盖明确规范 | 若同一权威仍冲突：最近明确指令胜出并保留历史；若只是并列偏好，保留两者并标冲突，不做加权求和；不向用户问“记住哪条” |
| 事实 `factual` | 当前、覆盖 claim 的 primary evidence（文件/工具/验证）> 多个独立原始证据 > 单个原始证据 > 用户对世界的陈述 > 模型推断；证据按 coverage/时效/独立性比较，测试只证明其覆盖的 claim | 无法判 → 两边标 `disputed`/provisional，均不得驱动高影响动作；安排可用验证/实验，不阻塞可逆任务 |
| 程序 `procedural` | 有适用条件且经过验证的规则 > provisional；更窄且更具体的适用条件优先；未受信观察不可进入 | 并存 provisional，禁止自动发布 modelInvocable 技能；生成可区分实验 |
| 时间 `temporal` | 同一 subject/attribute/scope 的新有效观察关闭旧 `validTo`；历史保留；回溯更正同时保留 `validFrom/To` 与 `assertedAt/systemTime` | 时间窗重叠 → 标 disputed，不选一个当唯一当前事实 |
| 价值权衡 | 只按用户明确优先级/显式决策；不能用任务成功率投票；无优先级时保留备选 | 可逆默认；只有不可逆伤害才进入极端澄清门（C3） |

**“并存”也要有行为规则**：两条冲突记录不得同时被当作确定前提；召回卡必须显示冲突及各自适用范围；高影响动作被任一冲突前提驱动时先降级为可逆路径/阻断自动动作。无用户参与不等于系统可以假装矛盾不存在。

**验收**：①用户明确偏好 vs 项目规则 → 用户 scope 规则优先；②新旧项目事实 → 新有效观察关闭旧 validTo，旧记录可查；③模型推断 vs 用户明确指令 → 用户赢且无需提问；④同权威冲突 → 不弹出选择问题，不注入为唯一事实；⑤每次裁决有 `ConflictCase` 和 policyVersion 可回放。

### C10. “越用越聪明”的评测臂、指标和 Go 条件不足以证明增长

**证据**

- [V2 §9 L230–L240](../design/memory-self-recursive-improvement.md#L228-L240) 定义 DoD，但 L238 的“成功率随周期上升**或**时间/token 下降”可被“成功率下降但 token 变少”通过；没有非劣界、伤害率、弃答/停止使用等反指标。
- [V2 §10 R0](../design/memory-self-recursive-improvement.md#L247-L250) 说三臂“无记忆/冻结/自递归”；[ADR-0013 L25](../adr/0013-process-evaluation-zero-question.md#L25) 说三臂“memory_off/memory_on/matched_irrelevant”；目标设计又是 memory on/off 两臂。臂定义未统一。
- [research §5.1–§5.2](../research/agent-process-evaluation.md#L325-L345) 明确长上下文/全上下文基线很强、现有记忆系统常不如 memory-off，建议同时与 full-context、raw-evidence、冻结记忆和匹配无关记忆比较；当前 DoD 没有 full-context/raw-evidence 臂。
- `human_touch_rate`、`correction_rate`、`harmful_recall_rate`、`auto_promotion_precision` 只在 DoD 出现，没有分母、时间窗、算不算正常用户任务、是否含极端问题、如何区分“用户不再纠正因为放弃了”的定义。
- 没有要求 retention/forgetting/forward transfer 指标；research §5.3/§7.1 已给出 SWE-Bench-CL 的候选定义；当前只测“周期成功率”无法区分记住与遗忘。

**建议替换文本/最小 gate**

1. **统一臂**：`memory_off`、`frozen_memory`、`self_recursive`、`matched_irrelevant`（等 token/长度/结构）；另加 `full_context`（同预算）与 `raw_evidence`（直接检索原文）作为强基线。成长比较至少同时跑 `self_recursive` vs `frozen_memory` vs `memory_off`；`matched_irrelevant` 与 full_context 用于排除“只是多了 token/上下文”的解释。
2. **指标定义**：`human_touch_rate = 每 100 个任务中用户主动纠正/撤回/忘掉/暂停/手工编辑/回答极端问句的次数`（正常任务输入不计；分母和窗口固定；同时报告原始次数）；`correction_rate = 每 1000 turns`；`harmful_recall_rate = 被判 misled 且 cause=memory defect 的 exposure/use 数 ÷ 有结果的 exposure/use 数`；`auto_promotion_precision@k = 晋升后 k 个相关任务仍有效且未被回滚的比例`；另报 `rollback_rate`、`negative_transfer_rate`、`withheld_or_abandoned_rate`。
3. **Go 条件**：预先冻结非劣界 `δ`；要求成功率相对 frozen/memory_off 的配对差 CI 下界 ≥ `-δ`，且以下至少一项改善并预注册：成功率 CI 下界 > 0、或每成功成本显著下降；同时 harmful_recall_rate、rollback_rate、严重安全回归不得恶化，Brier/ECE 不超限，retention/forward transfer 不得显著下降。若只看成本下降而成功率下降，不得宣称变聪明。
4. **统计**：以 task/repo 为重采样单位，按时间窗/任务族分层；报告 n、配对 CI、seed、power；n=1 不报显著性。所有指标先冻结后评测，失败自动降档。
5. **基线诚实性**：结果中同时报告 memory-side tokens、latency、存储、失败样本；不得只报记忆命中/召回率。

**验收**：`learning-loop` 测试必须能复现“full-context 强基线不被小记忆系统超过”的反例；Go gate 不通过时系统不得把 `growthGate` 标为 passed，且自动降档；所有 DoD 指标有唯一公式和分母。

---

## 2. Major findings

### M1. Durability 过滤把“被重复”当成记忆价值前提，冷启动事实会被丢掉

[complete §2.2 L53–L58](../design/memory-complete-capability-design.md#L53-L58) 规定“四条都无→只留 task state”，其中包含“至少一个 reuse 信号（跨会话/跨任务/重复出现）”。这会让一条首次出现但来源可靠、可验证、会长期影响决策的项目事实（例如依赖版本、构建约束、已确认架构决策）没有资格成为候选；相反，“用户明确说记住”单独就能通过，而“可被独立验证”又让瞬时但可验证的观察通过，规则内部并不自洽。

**建议替换**：把 durability 定义为预测的未来决策影响，不是要求已经观察到复用：`admit = explicitKeep ∨ (sourceTrust × expectedDecisionImpact × verifiability > τ)`；首次出现、来源可靠且可验证的事实可直接 `candidate/provisional` 并带 TTL，等待使用证据升级；重复出现只提高置信/降低冷启动门槛，不是唯一入口。证据始终保留；被拒绝的记忆候选只进入聚合丢弃统计，不进入学习日志。验收夹具：只出现一次的项目依赖事实应进入 provisional；进度语句不进入；无来源模型臆测不进入。

### M2. observations/pages 的派生计数可能以“聚合”形式复活自证循环

[complete §4.1 L137/L162](../design/memory-complete-capability-design.md#L137-L162) 让 observations 记录 `proof count`、`independentSourceCount`、`supportCount`；[V2 §5.4 L176](../design/memory-self-recursive-improvement.md#L176) 又说只有原始 evidence/verification 才能计数。两者没有明确“观察的计数只展示、不进入晋升”的规则。若 `observations` 支持计数可被 promotion 读取，就会形成 evidence→observation→再当证据的循环；pages/reflect 的摘要同样不能成为事实来源。

**建议**：所有 `DerivedView` 标 `derived=true`、`sourceEvidenceIds[]`；其 `supportCount` 只能由去重后的原始 evidence id 计算，且只能展示；晋升/信用只能读取原始 evidence/verification；重建不得改变独立证据数。`memory_reflect` 输出始终带 citations 到原始记录、标 `readOnly`/`derived`，不得写入 active。验收：同一原始证据通过 observation/page/reflect 多路径出现仍只计一次；删除原始证据后派生计数与页面同步失效。

### M3. GoalSpec 推断、激活、换版和步骤边界没有规则

[eval §1.1 L44–L47](../design/agent-process-evaluation-design.md#L44-L47) 说评价器生成候选 GoalSpec、标 `inferred` 与不确定；但记录 `status: proposed→active` 谁有权把 proposed 变 active 没写。若推断目标直接用于信用/晋升，错误目标会把正确步骤判成 regressed。L46 的“目标改变时新建 version”也没有检测机制；并行 tool call、assistant message、subagent 产物如何归并成一个 `turn+step` 未定义。

**建议**：`GoalSpec` 增加 `authority (user|host|inferred)`、`confidence`、`activationPolicyVersion`；仅直接来自用户请求且可引用原文的判据可自动 active，推断目标默认 `provisional` 且只用于展示/探索，不驱动 `memory_credit`，直到用户自然澄清或独立目标证据；目标变化由 `goal_change` 事件（新用户消息/显式新约束/验证目标改变）触发，保留旧版并按旧版评价旧步骤。`Step` 用 `stepId` 绑定 `beforeStateRef/afterStateRef` 和事件集合；并行工具若没有唯一状态，则分别评价并允许 `unknown`，不得合成一个确定 ΔP。验收：推断目标错误时不产生负信用；并行/子代理步骤可回溯。

### M4. 反事实重放的“同 checkpoint/同会话/同预算”在真实任务中往往不可得

[eval §2.3 L167–L181](../design/agent-process-evaluation-design.md#L167-L181) 要求 git checkout 到改动前、恢复相同会话上下文、同模型/预算/种子；[research §4.3 L315–L321](../research/agent-process-evaluation.md#L315-L321) 也建议只在可执行验证器可用时做硬因果。真实任务有未跟踪文件、外部网络/数据库、副作用工具、用户中断、子代理状态，且“git checkout”可能重放破坏性操作。设计没有安全快照/不可重放判定。

**建议**：新增 `ReplayPlan { workspaceSnapshotId, sessionSnapshotId, externalStateRef, sideEffectPolicy, allowedTaskTypes, costBudget }`；`counterfactual_runs.status` 增加 `not_replayable`/`blocked_by_safety`；真实用户仓库只允许在隔离沙箱/可恢复快照中重放；有外部副作用、不可逆动作或无法复现时默认 `unknown`，不得为了归因重放用户环境。`matched_irrelevant` 必须等 token、结构、长度，且记录匹配方法。验收：无安全快照的高风险任务拒绝重放并仍可标 observational/unknown；重放不会执行真实外部副作用。

### M5. Decision model 缺少裁决记录、校准与拒答，且“未校准可过滤”等于隐藏门控

[ADR-0013 L23](../adr/0013-process-evaluation-zero-question.md#L23)、[eval §2.5 L185–L190](../design/agent-process-evaluation-design.md#L185-L190) 与 [decision 调研 §2.4](../research/decision-models-systemone.md#L72-L77) 说未校准只能排序/裁剪；但 `durable_signal` 可过滤候选、`is-new` 可决定去重/冲突、`page_change` 可决定是否改写页面，这些都不是纯排序。缺少：`decision_runs` 记录、每个问题的 `unknown/abstain` 答案、分类型校准、校准样本来源、冷启动默认、模型/版本/阈值绑定和回退记录。

另：Hindsight `hs-decide-1-flash` 调研只确认了开放权重与相似请求风格（[decision 调研 L10–L17](../research/decision-models-systemone.md#L10-L17)），没有确认一个第三方可用的请求契约；“兼容 Hindsight 式接口”目前是未核实承诺。SystemOne API 标注 Alpha（同文 L21），设计应把“无该服务”当作常态而不是边缘失败。

**建议**：新增 `DecisionRun { id, kind, model, endpointVersion, questionVersion, rubricVersion, stateHash, rawAnswer, abstain, calibrationId, threshold, decision, fallbackUsed, cost, createdAt }`。未校准时 `decision` 只能进入展示/候选排序，不得删除证据、合并版本、改页面或影响 active/信用；`is_new/durable_signal` 的拒绝必须可回放并保留候选审计，不能物理丢；所有 choice/score 支持显式 `unknown`；校准按 `(questionVersion, model, scope)` 独立，模型切换不混用。Hindsight 适配器标 `experimental`，只有拿到公开 API 契约与验收才升为承诺。验收：未校准过滤不减少可回溯候选；`unknown` 不被强制选边；无 API/超时/限流有同一回退且记录。

### M6. 规范承诺必须从 utility/记忆价值中隔离，否则用户约束会被“学习”掉

[V2 §6.5–§6.7 L195–L197](../design/memory-self-recursive-improvement.md#L195-L197) 用通用 memory value 做召回/保留，同时说不能挤掉硬约束；[complete §2.1 L47](../design/memory-complete-capability-design.md#L47) 的 `utility` 对所有 MemoryUnit 通用。规范偏好/约束不是靠任务成功与否验证的信念，也不应因为长期没被使用或任务失败而被降权/归档；[GLOSSARY L27–L28](../../GLOSSARY.md#L27-L28) 已区分规范价值与记忆价值，但设计没有把该区分落实到字段。

**建议**：增加 `normativePriority`（`host_policy|user_explicit|project_explicit|advisory`）与 `pinned: boolean`；`memory_value` 只影响同 authority、非 pinned 的排序/探索，不得降低 pinned 的召回优先级、不得因低使用/负任务结果归档；规范承诺只由用户明确撤回/更新、其 scope/过期或宿主策略改变而失效。事实/规则可由证据降级；程序建议可被负迁移降级。验收：任务失败不会自动删用户明确偏好；active 硬约束在预算裁剪中永不被预测/经验挤出；utility 低但 pinned 的约束仍可召回。

### M7. 新记录的隐私/保留/删除/导出语义没有闭合

[complete §5 L187](../design/memory-complete-capability-design.md#L187) 与 [V2 R1 L255](../design/memory-self-recursive-improvement.md#L255) 只写“删除级联、导出/导入、保留期”的原则；新增了 episodes、reflections、recall/use/credit、observations、pages、entities、calibration、decision runs 等，但没有逐表说明：硬删除/忘掉/撤回分别删什么、哪些审计保留无内容 tombstone、保留多久、导出是否含用户原话/工具输出、导入如何处理现有冲突。用户要“忘掉”时，从派生页/索引/信用/回执中残留旧内容会违反隐私预期。

**建议**：新增 `RetentionClass` 和删除矩阵：`forget`（用户/宿主请求）→ 清原文、证据、派生 views、索引、cache、相关回执中的内容，仅保留不可反推的 `deletion_audit`（id/时间/原因）；`retract`（不再相信）→ 保留历史证据/审计，关闭有效窗，撤下注入；`archive` → 可逆移出召回；`rejected candidate` → 无上下文则只留聚合计数。所有新表都列入级联与导出/导入 round-trip；跨用户/团队共享时按原 scope 和授权裁剪。验收：删除后 SQLite/FTS/vec/页面/导出全无内容残留；撤回仍可审计；导入不把旧记录当新独立证据。

### M8. Pages/MemFS/可编辑记忆块与双向携带性缺位

[complete §4.1 L160](../design/memory-complete-capability-design.md#L160) 只定 pages 的字段和“读取纯 DB”；[§9 L227](../design/memory-complete-capability-design.md#L227) 承认刷新/选择/防腐烂未设计；[frontier §2.3 L54](../research/frontier-memory-plugins-implementation.md#L54) 明确 Letta MemFS 是可编辑、git 版本化 Markdown 文件系统，basic-memory 是人与 AI 共享文件（[frontier L101–L103](../research/frontier-memory-plugins-implementation.md#L101-L103)）。设计只做单向 Markdown 导出，没有 human edit、导入合并、冲突/版本/回滚，也没有“用户改了页面后如何变成可审计修订”的合同。

**建议**：明确 pages 是派生视图，用户编辑必须写 `page_edit`/revision，生成 candidate 或经 policy 的 active 更新，不能直接覆盖证据；导入 Markdown 走同一冲突/scope/secret 门控并保留 provenance；提供乐观并发、diff、撤销、陈旧重建；如不做双向编辑，应删去“可携带/对齐 MemFS”的完成性声明，并把该能力列为明确边界。验收：用户编辑→证据/版本可追溯→重建不会悄悄覆盖；导入与现有 active 冲突有可解释结果；导出→导入 round-trip 不丢 provenance。

### M9. 团队共享与多模态仍不是完整设计

[complete §4 L147](../design/memory-complete-capability-design.md#L147) 说多 agent/团队共享是目标；[§4.2 L171](../design/memory-complete-capability-design.md#L171) 把它放 P1；[§9 L230](../design/memory-complete-capability-design.md#L230) 说授权模型“保持 host scope；设计接口，不在此处越权决定”。[frontier §2.2 L43–L49](../research/frontier-memory-plugins-implementation.md#L43-L49) 记录 MemOS Memory Cube/多 agent；多模态在 complete L152 只有“媒体 envelope 证据进入同一检索（文本优先）；架构兼容”。这不足以称为完整能力：没有共享空间/成员/角色/只读/撤销/成员退出后的记忆可见性，没有媒体引用、OCR/字幕/图像证据的检索与删除合同。

**建议**：若本期要做“完整”，至少给 `MemorySpace {spaceId, ownerScope, members/roles, readScopes, writeScopes, sharingPolicy}` 和每个 scope 的读写矩阵；共享记忆默认带来源归属和脱敏，成员退出/删除按原 scope 重算；若不做，明确写“本期不做，因此不作持平声明”，不要留在 P1 里充当已设计。多模态给 `MediaRef`、派生文本/OCR/caption 的 provenance、检索模式、权限和删除验收；否则把“架构兼容”改成 `out of scope`。

### M10. 核心参数“R0 冻结”不能替代结构与安全默认

[complete §9 L227–L230](../design/memory-complete-capability-design.md#L227-L230)、[V2 §5.3 L172](../design/memory-self-recursive-improvement.md#L172)、[eval §1.3 L76–L79](../design/agent-process-evaluation-design.md#L76-L79) 把阈值、权重、公式大量留到 R0。阈值可后定，但当前稿没有统一列出参数、没有默认保守值、没有空值/拒答行为：例如 `ε` 未定且未知判据无方向规则；memory value 公式无 `n`/先验/成本；决策模型阈值无 `unknown`；晋升权重无最低证据数。实现者只能各写一套，评测也无法复现。

**建议**：新增 `ParameterSpec { name, appliesTo, formula, default/safeFallback, minSample, calibratedAt, owner, freezeCommit }`；每个参数在未校准时使用“不注入/不晋升/unknown/可逆默认”，而不是偷偷用 0.5；所有公式（C5/C6/M6）引用同一参数名；R0 只冻结数值，不决定结构。验收：关闭所有自动能力时等价 v1；校准数据缺失时安全回退可测；任何硬编码阈值可被检索到并溯源。

---

## 3. Minor findings（术语、文档一致性与低风险遗漏）

1. **术语表未更新**：[GLOSSARY L12](../../GLOSSARY.md#L12) 仍说候选只有通过既有审阅或显式验证门控才可升格；L14 的记忆技能、L30 的用户画像、L49 的 learning log 与零提问/可写动作设计不完全一致。需要加 `user_asserted`、`evidenceTier`、`governance`、`authorityClass`、`normativePriority`，并把 `active(established)`/`confirmed` 标为旧词。
2. **状态词三套**：`advanced/regressed/stalled/unknown`（GLOSSARY/eval）、`closer/farther/same/unknown`（research、decision）、`active(established)/provisional/verified`（V2/target）并存。建议记录只存一套规范 enum，UI 提供同义词映射；不要在不同表里混用。
3. **旧状态 `confirmed`**：[target §4.1 L76](../design/memory-world-value-model-target.md#L76) 仍写 `world_predictions.status: open|confirmed|refuted|...`，而 [ADR-0012 L21](../adr/0012-self-recursive-memory-loop.md#L21) 要求改用 `observed_true`。旧文档的 `confirmed` 会污染类型和 UI；应全量标 superseded。
4. **公式边界**：`progressRatio=(P_T-P_0)/(1-P_0)` 在 P_0=1 时除零；`U` 同时用 `success` 和 `P_T` 两种口径、`harm` 无定义；`costNorm` 未定义预算归一。补边界/缺失值规则即可。
5. **文档小错**：[eval §2.5](../design/agent-process-evaluation-design.md#L185-L190) 排在 §2.4 之前；`complete §4.1 L148` 把 Viewer/状态页列 P0，§4.2 L171 又列 P1；§10 L236 的“后者与本篇”指代不清；§4.1 L135 的 reflect 无对应运行记录/表。修订时一并清理。
6. **缺少显式的 `neverAsk` 控制**：虽然 policy 说默认不问，但没有用户可见的“永不再问/即使极端也不问”开关；对“最好一句都别问”的用户这是必要控制面。已在 C3 给出记录/验收。
7. **unsupported claim 标记不足**：`frontier` 中很多竞品细节标为 B/C 或未核实，但 complete §4 以无证据等级的表格展示为已对齐；建议给每个竞品行标 `verified/README-only/unverified`，并在结论中避免“已持平”。

---

## 4. 跨文档冲突清单（建议下轮直接标 Superseded 的项）

| 旧位置 | 旧要求 | 新口径 | 建议动作 |
|---|---|---|---|
| ADR-0011 D3/D4（L19–L20） | 偏好/约束仍需用户确认；两条命令即可自动 active | ADR-0012/0013 的零提问、单次最多 provisional、逐规则验证 | 标 Superseded，引用新条款 |
| ADR-0011 D7（L23） | 成功+验证→自动发布 `modelInvocable:true` | V2 trustTier；多次独立验证/复用后才可 modelInvocable | 标 Superseded |
| ADR-0011 D8（L24） | 五类反馈立即进入排序/保留；低分不删 active | V2 延迟结果信用；可自动降级/归档 | 标 Superseded |
| ADR-0011 D10（L21） | 相关预测最多 3 条自动注入 | ADR-0012 校准合格才注入；受干预结果不计干净校准 | 标 Superseded |
| ADR-0012 L25 | user-scope 同意门保留 | ADR-0013 L22 修订 consent gate | 标 Superseded |
| target D8/D9/D15（L43–L50） | 旧确认/一次验证/直接用户 turn 成功边界 | ADR-0012 D15、ADR-0013 | 标 Superseded，更新验收 |
| target P4 L204 | 所有候选可审阅 | 无审批队列 | 删/改验收 |
| target §8 L243 | preference/constraint 验证后仍需确认 | user-scope 明确陈述/证据阶梯；无确认问题 | 改验收 |
| complete §3.3 L117–L120 | user-scope 条件混乱、provisional 保存 | C1 三路规则 | 替换段落 |
| complete §3.4 L124 | rejected-by-mechanism 也列卡片 | 无上下文噪声不进日志 | 改事件分类 |
| complete §4.1/§4.2 | Viewer/团队等 P0/P1 混列 | 每项唯一优先级 + acceptance ID | 重排 |
| eval §1.3 L85 | 回归“默认判 farther” | 与带符号 ΔP 冲突 | 改为独立 requiredRegression |
| eval §2.2 L144/L152 | wasted 两套定义 | C5 唯一真值表 | 替换 |
| eval §2.5 vs §2.4 | 小节顺序错 | — | 调整编号 |

---

## 5. 建议新增的验收编号（最少集）

| ID | 场景 | 必须断言 |
|---|---|---|
| AC-01 | 零提问/审批 | 普通候选、冲突、画像更新不产生确认问题或审批队列；无上下文噪声不出现在学习日志 |
| AC-02 | 极端提问 | 仅在绑定不可逆动作时出现一次；有 claim/action 指代；超时/沉默默认不执行不可逆动作；`neverAsk` 生效 |
| AC-03 | 规范权威 | 用户明确偏好无需确认生效；模型推断不生成 user-scope 敏感画像；模型/工具不能以更多证据否决明确偏好 |
| AC-04 | 版本身份 | recall/use/credit 均指向 `versionId`；修订/合并后旧信用不污染新版本；旧版本可查 |
| AC-05 | 未知进度 | 无判据/覆盖不足时 direction=unknown；不把未知当 0；required 回归与 ΔP 分开 |
| AC-06 | 归因真值表 | 无使用且遥测缺失为 unknown；仅曝光/仅 get 不 supported；正确记忆被误用不 misled；judge 不单独定 supported/misled |
| AC-07 | 信用分摊 | 多记忆同一结果按 share 分摊、不重复；未验证完成不给事实正信用；失败只按记忆缺陷归因 |
| AC-08 | 冲突自解 | 规范/事实/程序/时间四类各按 C9 表；无用户不阻塞可逆任务；高影响冲突不被任一单方驱动 |
| AC-09 | 技能安全 | 工具/网页注入不能进入 active 规则/技能；失效立即 suspend/revoke；用户编辑页面走 revision |
| AC-10 | 派生不增证 | observation/page/reflect 多路径引用同一原始 evidence 仍只计一次；删除原始 evidence 后派生失效 |
| AC-11 | 隐私删除 | forget 清内容/派生/索引/回执；retract 保留审计；导出导入不丢 provenance；团队/多模态按 scope 清理 |
| AC-12 | 能力合同 | 每个能力 ID 有 API/记录/权限/失败/UI/测试；无证据等级未核实不得称持平 |
| AC-13 | 反事实安全 | 无安全快照/有外部副作用时 `not_replayable`；不在用户真实环境重放破坏性操作 |
| AC-14 | 增长 gate | 多臂（含 full_context/raw_evidence/matched_irrelevant）、预注册指标与 CI；成功率/成本/伤害/校准/保留/迁移 gate 通过才宣称；失败自动降档 |

---

## 6. 结论

当前设计的方向是对的：把记忆从“静态条目”推进到带上下文、可修订、可归因、可评价、可自动升降级的对象；把人类从逐条判断中移走；把 recall 作为改进的载体。但它还不是一个完整的能力设计：**规范层冲突未收敛、对象/版本身份缺失、零提问缺少可执行 UX、过程评价定义不唯一、召回信用漏面、前沿能力缺少合同与验收、指令权威与隐私删除边界不清、增长 gate 过弱。** 在这些问题解决前，最多只能说“形成了自递归记忆的设计方向”，不能说“完成完整能力设计”或“已对齐前沿”。

建议下一轮按 C1→C3→C2→C6→C5→C8→C9→C7→C4→C10 的顺序收敛规范文本：先固定唯一基线和对象模型，再补评价/信用/权限公式，最后把能力矩阵改为可执行合同与验收矩阵。
