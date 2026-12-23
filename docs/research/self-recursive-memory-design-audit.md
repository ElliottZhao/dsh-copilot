# 自我递归记忆目标设计审计

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 日期：2026-12-22
- 类型：fresh-context、对抗性、只针对目标设计的架构审计；只新增本文件，不改代码、ADR 或其他设计文档。
- 审计对象：[目标设计](../design/memory-world-value-model-target.md)、[ADR-0011](../adr/0011-explicit-world-and-value-models.md)、[设计共识](../design/memory-subplugin-consensus.md)、[memory README](../../packages/memory/README.md)，以及任务指定的现状源码。
- 判据（用户愿景）：最小化人在记忆晋升中的参与；以记忆为中心，反思是手段，召回是载体；自我递归改善；后来的工作更聪明；更少人工纠正、更少人工参与；“越用越聪明”。

## 0. 总裁定

**目标设计是一次“自主晋升口”的放开，不是自我递归记忆。** 它把可执行验证通过作为唯一的新自动 active 通道（[ADR:20](../adr/0011-explicit-world-and-value-models.md#L20)），把主代理任务经验接到自动技能（[ADR:21](../adr/0011-explicit-world-and-value-models.md#L21)），并加入预测注入与反馈评分；但在“记忆被召回 → 影响行动 → 行动有结果 → 据此更新记忆”的完整回路上，设计只写了两个端点：写入端多一个验证门，读取端多一个 memory_get 信号与预测区块。中间没有结果观测、因果归因、显式反思、置信更新和自动降级。它能让系统“积累更多、自动得更猛”，却既不能证明也不能实现“越用越聪明”。

| 愿景要素 | 目标设计已有的机制 | 关键缺口 | 判定 |
|---|---|---|---|
| 最小化人在晋升中的参与 | 验证通过自动 active；部分技能自动发布（[target:43-44](../design/memory-world-value-model-target.md#L43-L44)） | 普通承诺仍走候选/确认；冲突仍 disputed；偏好/约束仍确认；未验证技能仍等用户（[target:103](../design/memory-world-value-model-target.md#L103)、[target:115](../design/memory-world-value-model-target.md#L115)、[target:152](../design/memory-world-value-model-target.md#L152)） | 只覆盖“可执行测试成功”的窄类 |
| 以记忆为中心、反思是手段 | 巩固抽取增加了规则、预测、任务经验（[target:101](../design/memory-world-value-model-target.md#L101)） | 没有显式反思记录，没有“预期 vs 实际”和归因；抽取不等于反思 | 缺 |
| 召回是载体 | 每轮注入状态卡和至多 3 条预测；memory_get 反馈（[target:141-142](../design/memory-world-value-model-target.md#L141-L142)、[target:136](../design/memory-world-value-model-target.md#L136)） | 没有召回回执、使用记录和结果链接；召回是否有效不可归因 | 缺核心 |
| 自我递归改善 | 验证失效、预测 Brier、低分不删除 active（[target:114](../design/memory-world-value-model-target.md#L114)、[target:128](../design/memory-world-value-model-target.md#L128)、[target:136](../design/memory-world-value-model-target.md#L136)） | Brier 只记录不控制；反馈立即改分但没有信用分配；验证结果不回写规则置信；没有降级/合并/遗忘闭环 | 伪闭环风险 |
| 越用越聪明、可测量 | 离线夹具、真实样本、Brier/ECE/准确度/延迟/预算/净收益报告（[target:227-230](../design/memory-world-value-model-target.md#L227-L230)） | 全部是单快照机制验收，没有随记忆增长的功效曲线，也没有人工参与/纠正率指标 | 未定义、未验收 |

先区分三种“人”的角色，后面 A 节的“是否矛盾”按此判断：

- **同意门（consent gate）**：user-scope 偏好、约束、隐私、人格相关结论。它们要用户授权并不必然与愿景冲突，但不能被算作“已经实现了无人工闭环”。
- **判断门（judgment gate）**：候选质量、冲突裁决、是否晋升、是否复用。这一类若仍默认等人确认，就直接与“最小化人在记忆晋升中的参与”冲突，必须由校准后的结果证据或自动实验替代。
- **修复/发布门（repair/release gate）**：用户 retract/correct、上线前评测、全局暂停。它们不是逐条晋升门，但当前只有人工一侧，没有自动自我修复和自动降档；因此仍然把“纠错”外包给了人。

## A. 目标设计中剩余的人类触点

| # | 位置与机制 | 类型 | 是否与愿景矛盾、为什么 |
|---|---|---|---|
| A1 | 偏好/约束即使可执行验证通过也不自动生效，仍需用户确认（[target:43](../design/memory-world-value-model-target.md#L43)、[target:111](../design/memory-world-value-model-target.md#L111)、[ADR:17](../adr/0011-explicit-world-and-value-models.md#L17)） | 同意门 + 判断门 | 对 user-scope 价值是合理同意门；但设计没有区分 user-scope 与 project/task 作用域的操作偏好，等于把一大类可学习的规范记忆永久排除。并且“偏好/约束仍需用户确认”与 ADR 同一页的“既有低风险用户直述门控”冲突（[ADR:20](../adr/0011-explicit-world-and-value-models.md#L20)），也与现状冲突：`project.test_command` 是 constraint、`user.response_style` 是 preference，二者均可由低风险用户直述自动 active（[policy.ts:39-66](../../packages/memory/src/policy.ts#L39-L66)、[policy.ts:186-193](../../packages/memory/src/policy.ts#L186-L193)）。**直接矛盾，且规则自相矛盾。** |
| A2 | 普通承诺仍走“候选 → 用户确认”；只有验证路径和既有低风险直述门可自动 active（[target:103](../design/memory-world-value-model-target.md#L103)、[ADR:20](../adr/0011-explicit-world-and-value-models.md#L20)） | 判断门 | 绝大多数长期知识（决策理由、非测试可验证事实、教训、权衡）没有可执行验证，只能等用户；未确认候选默认 14 天过期（[consensus:56](../design/memory-subplugin-consensus.md#L56)、[README:15](../../packages/memory/README.md#L15)）。**直接矛盾**：人仍是默认晋升者。 |
| A3 | 同作用域/跨作用域冲突存为 disputed，无法裁决就等人（[target:115](../design/memory-world-value-model-target.md#L115)、[target:134](../design/memory-world-value-model-target.md#L134)、[ADR:22](../adr/0011-explicit-world-and-value-models.md#L22)） | 判断门 | 现状把同优先级冲突写为 `disputed` 且 `reviewRequested: true`（[commitment-records.ts:638-692](../../packages/memory/src/commitment-records.ts#L638-L692)），只有用户 confirm 才能成为 `user_resolved_dispute`（[memory-governance.ts:584-612](../../packages/memory/src/memory-governance.ts#L584-L612)）。自动 active 与自动技能越多，冲突会越多；系统在最有歧义处恰好停摆。**直接矛盾**。 |
| A4 | 未验证的草稿仍是候选、仅用户可调用；人工确认路径保留（[target:152](../design/memory-world-value-model-target.md#L152)、[ADR:21](../adr/0011-explicit-world-and-value-models.md#L21)） | 判断门 | 对没有可执行测试的成功任务（分析、设计、沟通、研究），系统永远不能自动形成可复用过程记忆；只能不断把草稿塞给用户。**直接矛盾**。 |
| A5 | 用户画像仅聚合“已确认”user-scope 偏好/约束/决策（[target:121](../design/memory-world-value-model-target.md#L121)、[target:135](../design/memory-world-value-model-target.md#L135)、[ADR:16](../adr/0011-explicit-world-and-value-models.md#L16)） | 同意门 | 隐私边界本身合理；但目标的“用户模型只来自确认”意味着它不会因少纠正而变准，且 task/project 作用域的临时偏好也无暂存位置。**部分矛盾**：可保留 user-scope 同意，但应允许作用域更窄、可逆的自动偏好。 |
| A6 | 记忆价值的高精度反馈来自用户确认/纠正，验证器成功/失败也是一个信号（[target:76](../design/memory-world-value-model-target.md#L76)、[target:136](../design/memory-world-value-model-target.md#L136)、[ADR:22](../adr/0011-explicit-world-and-value-models.md#L22)） | 判断门依赖 | 目标明确“沉默/仅被召回不算正反馈”，却没有“减少用户纠正”的目标或替代信号；系统进步仍以人的纠错为燃料。**部分矛盾**：不是晋升门，但学习闭环的标签仍主要是人工。 |
| A7 | 成功任务必须是“直接用户 turn 正常结束 + 至少一条验证通过”（[target:50](../design/memory-world-value-model-target.md#L50)、[target:148](../design/memory-world-value-model-target.md#L148)、[ADR:21](../adr/0011-explicit-world-and-value-models.md#L21)） | 隐藏的启动人门 | 没有直接用户 turn 的后台/定时/自动续跑任务永远不能产生自动技能与成功经验；这是“只有人发起的工作才配学习”的隐含限制。**部分矛盾**：与“更少人工参与”和自主学习冲突，但没有它则可能把无关活动当成功。应按可信发起者 + 结果证据，而不是只认直接用户 turn。 |
| A8 | 用户 retract/correct/archive 是主要纠错路径；自动 active 与自动发布必须可一键撤销（[target:116](../design/memory-world-value-model-target.md#L116)、[target:167](../design/memory-world-value-model-target.md#L167)） | 修复门 | 安全阀本身不矛盾；问题是**没有自动对应物**：错误规则只能靠人撤销，没有任何“被后续结果否定 → 自动降级/退役”的机制。因此“更少人工纠正”在出错时必然破功。 |
| A9 | 上线前先评测再默认开启；默认全开但每项独立开关 + 全局暂停（[ADR:23](../adr/0011-explicit-world-and-value-models.md#L23)、[target:165](../design/memory-world-value-model-target.md#L165)、[target:156](../design/memory-world-value-model-target.md#L156)） | 发布门 | 不是逐条晋升门，可以接受；但仍是“人设置、人评测、人关闭”。没有自动成长门槛、漂移检测触发自动降档或自动暂停。**不是直接矛盾，但把持续自主性留成了人的运维工作。** |
| A10 | 外部来源信封默认只是证据/候选，不自动 active 或生成技能；外部来源需显式 ingest 入口（[consensus:134](../design/memory-subplugin-consensus.md#L134)、[consensus:136](../design/memory-subplugin-consensus.md#L136)） | 同意/来源门 | 目标设计没有推翻这条继承约束。对安全合理，但意味着系统不能自行从网页、文件、媒体中把知识长成记忆；只能靠人投喂。**部分矛盾**，且这是目标设计未声明的范围上限。 |

**A 节结论**：目标设计把“可执行验证成功”这一个判断门外包给了测试，其余判断门、多数同意门以及全部修复门都还在人这边。若愿景是“最小化”而不是“取消”，这可以是分阶段的起点；但当前文档没有把它作为未完成项来度量，反而把“每项默认全开”说成已达标，这会掩盖“非可验证知识仍靠人”的结构性事实。

## B. 缺失的自我递归闭环要素

以下按题目列出的九项逐项审计。每项给“目标设计里有什么 → 真正缺什么 → 为何致命”。

### B1. 显式反思：有抽取，无反思

- **设计里**：巩固被扩展为“后台候选生成管线”，触发源包括成功 turn、验证完成、任务结束（[target:97](../design/memory-world-value-model-target.md#L97)）；阶段是收集输入、LLM 抽取类型化候选、校验去重、路由（[target:101-103](../design/memory-world-value-model-target.md#L101-L103)）。P4 也只列“候选抽取覆盖”。
- **缺什么**：没有 `reflection` 类型、没有反思触发、没有“我先预期什么 / 实际发生什么 / 差异何在 / 哪条记忆参与 / 下次改哪条”的显式记录。现有任务经验的 `validatedFindings` 只是取前 5 条工具观察（[task-experience.ts:201-211](../../packages/memory/src/task-experience.ts#L201-L211)），`lessons` 只是把错误工具结果包成 “Lesson candidate”（[task-experience.ts:213-214](../../packages/memory/src/task-experience.ts#L213-L214)）；它们不是反思。现有“巩固”只把合法 active/candidate 记录喂给 LLM 产出最多三条提醒，再存成 `consolidation_artifacts`（[capture-scheduler.ts:354-388](../../packages/memory/src/capture-scheduler.ts#L354-L388)），既不读结果也不回写账本。
- **为何致命**：没有反思，系统只能不断增加“像真的”的候选，无法从失败中区分“规则错、适用条件错、验证器错、执行失误”。失败不会变成学习，只会变成更多需人审的记录。

### B2. 召回使用 → 结果信用分配：完全没有

- **设计里**：只引入 `memory_feedback` 五类信号（用户确认/纠正、召回后对同一 id 的 `memory_get`、验证器成功/失败），并规定“这些信号立即进入排序与保留评分”（[target:76](../design/memory-world-value-model-target.md#L76)、[target:136](../design/memory-world-value-model-target.md#L136)）。
- **真正缺的**：
  1. **召回暴露记录**：哪些记忆、什么排名、以什么分数、在哪个 turn 的 memory card 中出现。现状没有持久记录：召回只有内存级 `recalledTurns` / `recalledActivations` 去重集合（[recall.ts:202-204](../../packages/memory/src/recall.ts#L202-L204)、[recall.ts:250-260](../../packages/memory/src/recall.ts#L250-L260)），注入消息的 source 只有 `{kind: copilot-memory, form: recall}`（[recall.ts:326-331](../../packages/memory/src/recall.ts#L326-L331)），没有 recall id 或 memory id 列表。
  2. **使用证据**：哪些被注入的记忆被读取、引用、实际用于工具参数或计划；`memory_get` 只是“再展开读一次”，不是“采用”；`memory_search`/`memory_get` 的实现只返回记录，没有写任何使用/反馈事件（[tools.ts:467-481](../../packages/memory/src/tools.ts#L467-L481)、[tools.ts:522-534](../../packages/memory/src/tools.ts#L522-L534)）。
  3. **结果链接与归因**：这个 turn 的验证成功/失败、任务成功/失败、后续是否被纠正，分别应归到哪条记忆？目标设计没有说验证器结果如何绑定到一个 `targetId`，也没有说多条注入时如何在它们之间分摊。
  4. **因果对照**：没有“注入 vs 不注入”“用 vs 不用”的 holdout、反事实或工具级锚点。`memory_get` 是模型自己可以调用的动作，既受相关性影响，也可能被记忆内容诱导，不能当效用。
- **为何致命**：没有暴露与结果的链接，记忆价值评分只能加在“被读到”上，而不是“帮到了”上；系统无法知道哪条记忆让后来的工作更聪明，更无法淘汰有害记忆。这是“自我递归”最核心的一环，目标设计为零。

### B3. 不依赖可执行验证的晋升：不存在

- **设计里**：自动 active 的唯一新通道是验证路径（[ADR:20](../adr/0011-explicit-world-and-value-models.md#L20)）；preference/constraint 不属于此通道（[target:111](../design/memory-world-value-model-target.md#L111)）；其余“普通承诺走既有候选/确认路径”（[target:103](../design/memory-world-value-model-target.md#L103)）。证据只有三种：用户直述、可执行测试、用户确认。
- **缺什么**：没有“多次独立结果证据/高校准置信 → 临时晋升”的通道，没有 `provisional`/置信分层，没有“后来被结果证实就升级，被否定就降级”，也没有非执行型验证（如独立工具观察交叉佐证、后续任务自然结果、预注册预测命中）的权重模型。
- **为何致命**：可执行验证只覆盖能被 test/build/lint/typecheck 判别的事实与程序规则，而且通常只验证任务而非规则本身（见 C1）。设计无法自动晋升：决策、权衡理由、负经验、架构约束、用户偏好、非代码事实——这些恰是长期记忆主体。留给系统的是“候选池 + 人工确认队列”，与“最小化人的参与”直接冲突。

### B4. 预测 → 校准 → 置信更新：只有分数，没有控制

- **设计里**：预测带概率/置信、期限、验证方式；到期结算，记录 Brier 与覆盖率“用于校准”（[target:128](../design/memory-world-value-model-target.md#L128)）；P4 只要求“Brier 统计”（[target:202](../design/memory-world-value-model-target.md#L202)）；ADR 同样只说“记录校准”（[ADR:19](../adr/0011-explicit-world-and-value-models.md#L19)）。
- **缺什么**：
  1. 没有区分 `rawProbability` 与 `calibratedProbability`，没有按生成器/来源/谓词/作用域/Brier 桶维护的校准状态，也没有最小样本数和有效区间。
  2. 校准**不影响**任何决策：不门槛化注入（仍是“最相关最多 3 条”，[target:141](../design/memory-world-value-model-target.md#L141)），不决定排序，不反馈到 `world_rules.confidence`，不触发降级/退役，不减少该生成器后续候选的权重。Brier 只是统计报表。
  3. 没有预注册的结算规则（谁在何时按什么证据判定命中/落空），也没有防自证预言（见 C3）；只在方便时结算会带来选择偏差。
  4. 现有 `confidence/entrenchment/salience` 只是被存储和读写：目标设计自己承认它们“只存不用”（[target:62](../design/memory-world-value-model-target.md#L62)）；`fusion.ts` 的评分只有 sourceTrust、freshness、status（[fusion.ts:29-96](../../packages/memory/src/fusion.ts#L29-L96)），完全不使用 confidence，也没有反馈因子。
- **为何致命**：如果预测错了不降低未来预测权重、规则错了不降低规则置信，“越用”只会让错误预测继续占每轮 3 条预算。校准不闭环，Brier 就只是装饰性指标。

### B5. 无需用户的冲突裁决：不存在，且与自动 active 直接相撞

- **设计里**：冲突“复用 adjudicateWrite，无法裁决则 disputed”（[target:115](../design/memory-world-value-model-target.md#L115)）；价值冲突“走 disputed，不做加权求和”（[target:134](../design/memory-world-value-model-target.md#L134)、[ADR:22](../adr/0011-explicit-world-and-value-models.md#L22)）。
- **缺什么**：没有告诉实现者什么叫“能裁决”。现有 `adjudicateWrite` 只在“incoming 是 authoritative_tool + 受控 policy 为 state/functional/authoritative-update + 证据全部 authoritative”时自动更新旧值（[commitment-records.ts:568-581](../../packages/memory/src/commitment-records.ts#L568-L581)、[commitment-records.ts:586-636](../../packages/memory/src/commitment-records.ts#L586-L636)）；同优先级其余情况一律 `disputed` + `reviewRequested`（[commitment-records.ts:638-692](../../packages/memory/src/commitment-records.ts#L638-L692)）。新验证路径的 source class、policy、优先级未定义，所以它产生的 active 规则一旦与现有 active 相撞，大概率直接落入等人区。
- **缺什么**（续）：没有时间/作用域优先级、没有“验证证据权重 > 未验证推断”的自动规则、没有可撤销的暂定共存、没有把冲突转成可区分实验的机制；`disputed` 在目标中没有终局自动出口。
- **为何致命**：自动能力会把更多规则变成 active，冲突频率随自主性上升；没有人时系统不能越冲突越准确，反而会冻结或保留矛盾双方（若都仍被检索，则模型收到互斥内容）。

### B6. 遗忘、合并与压缩：只写“去重”，没有生命周期

- **设计里**：只在抽取时做“按 claim key、内容哈希、向量/图相似度去重；冲突预检”（[target:102](../design/memory-world-value-model-target.md#L102)）；预测过期；规则状态枚举含 `retired | refuted | superseded`（[target:74](../design/memory-world-value-model-target.md#L74)、[target:127](../design/memory-world-value-model-target.md#L127)）；技能“同类经验去重，不重复发布”（[target:151](../design/memory-world-value-model-target.md#L151)）；同时“低分不删除 active 承诺”（[target:136](../design/memory-world-value-model-target.md#L136)、[target:259](../design/memory-world-value-model-target.md#L259)）。
- **缺什么**：没有触发 `retired/refuted/superseded` 的自动条件；没有把多条同义承诺合并为一条规范记录并保留全部证据的 `merge` 语义；没有 active 承诺的有效期/再验证（现状 active 无固定 TTL，[README:15](../../packages/memory/README.md#L15)、[consensus:56](../design/memory-subplugin-consensus.md#L56)）；没有“长期未被成功使用则降级/归档”的自动遗忘；没有把多条经验压缩成一条抽象规则并淘汰冗余经验的机制；技能以每条经验单独命名（现状每次追加后缀，[skill-review.ts:146-154](../../packages/memory/src/skill-review.ts#L146-L154)），目标没有合并同义技能方案。
- **为何致命**：没有遗忘与合并，记忆只增不减，低质/过期 active 永远有资格被召回和作为抽取输入；召回预算固定（memory card 2400 字符、至多 3 条预测），新优质记忆反而被挤掉。后续“更聪明”会被记忆污染抵消。

### B7. 元记忆：没有“关于记忆的记忆”

- **设计里**：世界状态项有 `asOf`、来源、置信或 unknown/stale（[target:77](../design/memory-world-value-model-target.md#L77)、[target:122](../design/memory-world-value-model-target.md#L122)）；这是对象层的不确定，不是元记忆。预测有 Brier，但没有按生成器/来源/规则类型的长期可靠性。
- **缺什么**：没有记录“我这类规则过去在哪个作用域、哪类任务上准不准”“这个 LLM 生成器/这个 embedding 召回/这条验证器是否靠谱”“我哪些状态字段长期 unknown、哪些问题总被召回却没有用”“我近期是否在犯更多错”。没有把可靠性反馈给抽取、晋升、召回与实验选择。
- **为何致命**：没有元记忆就不能选择性相信自己的不同来源；`sourceTrust` 全是静态字符串（[fusion.ts:29-41](../../packages/memory/src/fusion.ts#L29-L41)），无法从实际结果学习“这类来源在我这里只值 0.6”。元记忆也是 B9 度量“是否变聪明”的载体。

### B8. 主动实验：只有被动验证执行器

- **设计里**：P2 允许插件在候选需要验证时主动运行 test/build/lint 类命令（[target:112](../design/memory-world-value-model-target.md#L112)、[target:185-188](../design/memory-world-value-model-target.md#L185-L188)）；预测由巩固生成并等待“证据或验证结算”（[target:128](../design/memory-world-value-model-target.md#L128)）。
- **缺什么**：没有选择“哪条假设最值得测”“哪条实验最能区分两个规则”“预期在 H 与 ¬H 下分别观察到什么”的机制；没有实验记录、预算、止损、预注册；没有利用状态投影的 unknown 或预测不确定性来触发探索；没有主动运行一个能判别冲突规则的测试。
- **为何致命**：没有主动实验，冲突与假设只能等用户或等偶然事件；系统不会为了减少自己的不确定性而行动。验证执行器只是“候选人提交后的盖章机”，不是学习动力。

### B9. 智能增长度量：验收的是机制存在，不是系统变聪明

- **设计里**：P8 要求报告 Brier/ECE/准确度/延迟/预算/净收益（[target:227-230](../design/memory-world-value-model-target.md#L227-L230)）；评测矩阵 17 行全部断言某条路径是否工作（[target:232-252](../design/memory-world-value-model-target.md#L232-L252)）；离线/真实样本结论本来只限样本（README 明确 `generalNetBenefitEstablished` 恒为 false，只报告样本，[README:57](../../packages/memory/README.md#L57)）。
- **缺什么**：没有定义随“记忆年龄/使用次数/巩固轮次”变化的智力曲线；没有固定留出任务在记忆快照 t 与 t−1、无记忆对照下的重复重放；没有成功率的置信区间随时间变化；没有把人工纠正率、人工触点数、自动晋升误报率、有害召回率（后续被纠正/否定的召回占比）纳入成功标准；没有“若曲线不升则自动降档”的规则。目标设计中有“防自我强化/离线对照”（[target:216](../design/memory-world-value-model-target.md#L216)），但没有“增长”指标或它如何影响系统。
- **为何致命**：没有纵向度量，“越用越聪明”不可证伪，也无法区分“记住了更多”与“更会做事”。甚至自动反馈分数上涨、记忆条数上涨都可能掩盖任务成功率下降。

## C. 既有选择在“无人工门”下的张力与风险

结论先行：这些选择不是各自孤立的开关；它们首尾相接后，**验证器成为唯一外部裁判，而模型生成的内容通过技能取得指令权，预测与反馈又为错误提供正反馈**。只要验证器有系统性盲区，整个闭环就会把盲区当成真理并复利。

### C1. 自动 active：验证器是唯一“无人的裁判”，而它测的不是规则

- **验证粒度错位**：目标是任务成功 + 至少一条可执行验证通过（[target:50](../design/memory-world-value-model-target.md#L50)），但被自动 active 的是从任务中“归纳”的 `world_rules`，带 `condition/trigger/action/expectedEffect/validation method`（[target:74](../design/memory-world-value-model-target.md#L74)）。设计没有要求执行该规则自己的 `validation method`，也没有要求验证结果对该规则的成立有鉴别力。一次 bug 修复的测试通过，只能说明该 bug 的这个样例通过；把它抽象成“遇到 X 就做 Y”的规则，是一次归纳跳跃。测试没有测归纳是否正确。
- **两条命令不独立**：“命令文本不同即视为不同命令”（[target:113](../design/memory-world-value-model-target.md#L113)）。但 `pnpm test` 与 `pnpm run test`、`build`+`lint`、或同一测试的两种入口，可能覆盖同一路径；两个命令都可能根本没碰规则的预期效果。两条命令各成功一次是**更严的重复**，不是**独立的证据**。且“只有一条可用时该条成功即可”把最弱的项目放到最低门槛。
- **验证的作用域错位**：commit + 工作区指纹变化才失效（[target:114](../design/memory-world-value-model-target.md#L114)）只能发现代码状态变化。规则错误（归纳错、条件过宽）在同一个 commit 下永远不会被指纹触发重新验证；环境变化（依赖服务、配置、数据分布、用户目标）也不一定反映在工作区指纹。一条错误规则可以在“仓库不变”的情况下长期 active 并被反复当事实前提。
- **验证器的失败面被点名但没有变成设计约束**：ADR 已经承认“验证器只能证明它测到的东西”（[ADR:29](../adr/0011-explicit-world-and-value-models.md#L29)；[target:257](../design/memory-world-value-model-target.md#L257)），却仍把“两条命令成功”当作二值真理的充分条件，没有“一次验证只给 provisional 证据、后续独立结果累积”的分层。
- **验证器执行的是项目代码**：把命令限制在 test/build/lint 类别、cwd 与权限（[target:112](../design/memory-world-value-model-target.md#L112)）不等于安全执行：测试脚本本身就是任意代码，可能来自被污染的项目配置或依赖。无人工门后，自动验证扩大了被自动触发的代码执行面；这不是“非任意 shell”就能消除的。
- **无人工门下的放大器**：自动 active 的规则会被后续预测引用、被巩固抽成新规则/技能、被模型当事实前提（[target:17](../design/memory-world-value-model-target.md#L17)、[target:75](../design/memory-world-value-model-target.md#L75)）。错误一次晋升，会在多次后续任务里继续被“用来解释”新证据。

**建议**：把“验证通过”从**晋升许可**改为**证据权重**。单次任务验证最多到 `provisional` 层级；规则按其自身的 `validation method` 和后续被复用时产生的独立结果证据升级；超过校准阈值才进入高优先级召回/技能生成。具体字段见 D/E。

### C2. 自动技能 + modelInvocable：把不可信记忆提升为受信指令

- **通道信任级的突然跳变**：记忆卡被明确标为不可信历史资料、不是指令（[recall.ts:81-82](../../packages/memory/src/recall.ts#L81-L82)），预测也被标为未验证、不是指令（[target:143](../design/memory-world-value-model-target.md#L143)）。但自动发布的 `SKILL.md` 在宿主里是**技能指令**，且默认 `modelInvocable:true`（[target:149](../design/memory-world-value-model-target.md#L149)、[ADR:21](../adr/0011-explicit-world-and-value-models.md#L21)）。“数据不可信”与“技能是受信指令”之间的边界在目标设计中没有被承认为一个独立的安全等级。
- **来源可能含未可信文本**：自动技能由任务经验起草（[target:149](../design/memory-world-value-model-target.md#L149)）；任务经验从会话工具观察中抽 `validatedFindings`（[task-experience.ts:201-211](../../packages/memory/src/task-experience.ts#L201-L211)），而工具输出可以来自网页、仓库文件、外部命令，本身可能带提示注入。LLM 起草的技能若保留/转述这些内容，其“校验（无秘密/无逐字复制/长度）”（[target:149](../design/memory-world-value-model-target.md#L149)）只防泄露与复制，不防语义注入、错误步骤或过宽触发条件。摘要式改写还能绕过逐字检测。
- **一次成功就够，没有重复证据门槛**：目标只要求任务成功 + 至少一条验证通过就自动发布（[target:149](../design/memory-world-value-model-target.md#L149)、[target:221](../design/memory-world-value-model-target.md#L221)）。没有经过两个独立任务、两个项目或多次复用的稳定性要求。当前确定性模板还写着 “Review-gated procedure…” 与 “Review and confirm before publishing.”（[skill-review.ts:103-126](../../packages/memory/src/skill-review.ts#L103-L126)），与自动 active 语义不一致；若自动路径复用它，技能正文会自述为需审核的半成品。
- **失效级联没定义**：验证记录因指纹变化失效时，目标只说规则回到待验证（[target:114](../design/memory-world-value-model-target.md#L114)），没有说由该验证支撑的自动技能会怎样；[target:150](../design/memory-world-value-model-target.md#L150) 只写“撤回/更新要一致级联”，没有把“验证失效”列为触发。自动技能若留在宿主目录仍可被模型调用，就会使用过期/错误的程序记忆。
- **目录膨胀与错选**：每成功一次就想自动发一个技能；没有合并同义技能、上限、优先级或路由。宿主的技能目录/提示上下文会被大量近似技能污染，模型的选择负担和错选概率都会上升。现状命名已按经验 id 追加后缀生成新名字（[skill-review.ts:146-154](../../packages/memory/src/skill-review.ts#L146-L154)），不是合并。

**建议**：显式定义 `trustTier` 与来源门。技能只能由“受信来源（用户意图 + 可验证结果）”的受控模板/受限语法生成，不得把工具观察文本改写成自由指令；至少在多次独立验证成功/实际复用成功后才发布 `modelInvocable`，否则只进规则账本作为候选/临时规则。验证失效必须级联为技能 `suspended/revoked`，而非等待用户。

### C3. 预测自动注入：无校准门槛的自证预言

- **不按校准筛预测**：设计只按“相关”选最多 3 条，没有最低置信、最小样本、Brier 门槛或按生成器可靠性降权（[target:141-142](../design/memory-world-value-model-target.md#L141-L142)、[ADR:19](../adr/0011-explicit-world-and-value-models.md#L19)）。预测即使历史上系统性过度自信，只要相关仍可每轮占额度。
- **自证 / 自败预言污染标签**：预测被注入后会影响模型行为；行为改变结果后，结果又被用来给预测记 Brier。例如“测试会在 5 分钟内失败”的预测让模型提前放弃或改变执行方式，失败被记为命中。目标没有：预注册的结算规则、独立于模型的 resolver、注入 holdout/盲化、排除被干预结果的规则、或“模型是否受该预测影响”的记录。没有这些，Brier/ECE 会系统性高估预测能力。
- **“confirmed” 词义与事实混淆**：`world_predictions.status` 含 `confirmed`（[target:75](../design/memory-world-value-model-target.md#L75)），同时又说预测永不进入 active 事实集（[target:130](../design/memory-world-value-model-target.md#L130)）。下游查询、UI、状态投影和模型卡若按字符串状态渲染，“confirmed” 很容易被当事实；应使用 `observed_true` 之类不暗示权威的标签，并在类型/查询层永远隔离。
- **2400 字共享预算与优先级未定义**：设计说预测与现有 card 共享 2400 字、超出“按现有优先级裁剪”（[target:19](../adr/0011-explicit-world-and-value-models.md#L19)、[target:141](../design/memory-world-value-model-target.md#L141)），但现有 recall 只给 active 承诺优先、task experience 次之（[recall.ts:122-158](../../packages/memory/src/recall.ts#L122-L158)）；新预测块插在哪一级没写。结果可能是：预测挤掉 active 约束，或被全部裁掉却仍花费渲染/排序成本；也可能低质预测长期占满最多 3 条。
- **注入通道本身**：现有 recall 把 memory card 作为 `role: 'user'` 消息以 `copilot-memory` source 追加（[recall.ts:326-331](../../packages/memory/src/recall.ts#L326-L331)）。标签是软约束；预测由不可信记忆与模型生成，反复出现在用户角色消息里，可能被模型当作指令，尤其当它措辞祈使化时。目标设计只规定“明确标注未验证、不是指令”（[target:142-143](../design/memory-world-value-model-target.md#L142-L143)），未定义如何防止预测被写成祈使句、如何隔离来源、如何测试注入鲁棒性。

**建议**：预测注入资格 = 预先注册结算规则 + 校验过的校准状态（桶样本数下限 + ECE 上限 + 显著优于基率），不是“相关即可”；从注入预测到结算之间记录是否被采用/干预；对可被模型行为影响的预测排除出校准或使用盲化 holdout；预测区块优先级固定低于 active 高置信记录；永远与事实类型隔离，`confirmed` 改名。

### C4. 记忆价值反馈：没有归因的“立即打分”会训练出被读得多的记忆，而不是有用的记忆

- **模型可控的正信号**：`memory_get_after_recall` 是模型可自行发起的工具调用（[target:136](../design/memory-world-value-model-target.md#L136)、[tools.ts:522-534](../../packages/memory/src/tools.ts#L522-L534)）。一条写着“想确认请再次 memory_get 本 id”的记忆、或模型在不确定时批量展开所有 id 的行为，都能增加正分；这与帮助完成任务无关。
- **验证器信号无法归因到 id**：`memory_feedback.targetId` 要求每条反馈指向记忆（[target:76](../design/memory-world-value-model-target.md#L76)），但没有说明验证器通过是记到全部召回记忆、被 memory_get 的记忆、还是“被使用”的记忆。若记到全部注入项，就是随便发奖；若要选使用项，系统又没有 B2 的使用记录。
- **立即进入排序/保留 + 曝光偏差**：设计明确“这些信号立即进入排序与保留评分”（[target:136](../design/memory-world-value-model-target.md#L136)），没有曝光分母、延迟、探索或归一化。高排名 → 更多被看到/被展开 → 更高分 → 更高排名，形成 rich-get-richer；冷启动记忆永无信号。许多召回根本不会被展开，设计又说沉默不算正反馈，于是只有正反馈（被读）与人工纠错（少数负反馈），评分分布被模型访问行为支配。
- **低分不删除 active 与 active 无 TTL 的组合**：低分只影响排序，不删 active（[target:136](../design/memory-world-value-model-target.md#L136)、[target:259](../design/memory-world-value-model-target.md#L259)），同时 active 无固定 TTL（[README:15](../../packages/memory/README.md#L15)、[consensus:56](../design/memory-subplugin-consensus.md#L56)）。错误/过期的 active 只要还能词法命中，就能被再次召回、再次被读、再次拿正分；系统自身没有淘汰它的通路。
- **人工纠正仍被当主标签**：五类信号里 `user_confirmed`、`user_corrected` 需要用户参与（[target:76](../design/memory-world-value-model-target.md#L76)）。在“更少人工纠正”的目标下，高精度训练标签会越来越稀缺；设计没有用结果型信用来替代，反而把 `memory_get` 这种低质量代理放进来补缺口。

**建议**：把 `memory_get` 降为“展开阅读/检索深度”的弱信号，不单独进入效用或保留分；`memory_value` 只从“使用 + 结果”的信用事件学习，按曝光次数、任务/会话独立性归一化并带延迟与探索；验证结果只通过明确归因给相关 memory id 的 `memory_credit` 进入。负证据积累到高置信时允许自动降级/归档（可逆），不再由“低分永不删 active”堵死。

### C5. 默认全开 + 独立开关：缺少跨能力熔断与自主性预算

- 默认全开、每项 Config 开关、一个全局暂停（[target:49](../design/memory-world-value-model-target.md#L49)、[target:156](../design/memory-world-value-model-target.md#L156)、[ADR:23](../adr/0011-explicit-world-and-value-models.md#L23)）都是**人预先设置或事后拉闸**。没有系统根据自己的错误率/校准漂移自动降档的机制。
- 单看四件事都“有护栏”：自动 active 有验证；自动技能有成功门槛；预测有未验证标签；反馈只收明确信号。但组合起来可形成自我强化链：**过度泛化的规则验证通过 → active → 后续被当事实/预测引用 → 召回 → memory_get 加分 → 更多召回 → 模型据此起草并自动发布技能 → 技能作为指令让后续任务更容易重复同一路径 → 再次验证通过。** 每一步都能通过各自检查，整个链条却把一次错误归纳固化。
- 目标的风险节只给“逐项可关、可审计、可撤回、可在评测前 fail safe”（[target:256-259](../design/memory-world-value-model-target.md#L256-L259)），没有自动熔断（例如自动晋升连续误报、校准显著漂移、有害召回率上升时自动关闭某能力并回落到上一版）。

**建议**：增加“自主性预算/信任额度”：按校准精度和近期损失动态限制自动晋升、自动技能发布和预测注入量；指标越界自动降档/暂停并生成实验，不等人发现。全局 pause 仍是最后兜底，不是唯一防线。

### C6. 既有成功度量只证明“路径可用”，不能证明“无人工仍更优”

P8 的指标是快照式的（Brier/ECE/准确度/延迟/预算/净收益，[target:227-230](../design/memory-world-value-model-target.md#L227-L230)），并且 README 明确 `generalNetBenefitEstablished` 恒为 false，结论只限样本（[README:57](../../packages/memory/README.md#L57)）。这在“诚实报告”上是对的，但目标设计没有把“随时间/使用增长”纳入验收，也没有把人工触点数下降作为成功定义；因此任何自动率上升都可能被误报为成功。

## D. 建议的目标闭环：带召回回执和结果信用的反思记忆

不改四层世界模型、不改外部账本、不改不做参数训练/不做生成式模型的边界。最小改动是给现有“巩固→召回”增加**回执、反思、信用、校准、生命周期**五个连接件，并让它们决定下一轮注入与晋升。

### D.1 闭环总览

```text
  证据/结果/验证运行                                            meta-memory/增长台账
     │  预期 vs 实际、差异、归因候选                                  ▲│
     ▼                                                               ││
  显式反思 reflection ──► 候选规则/假设/预测/价值/技能                 ││
     │                       │                                        ││
     │                 预注册预测/实验（P2 验证器）                   ││
     ▼                       ▼                                        ││
  账本 + 置信/信任档 ◄── 结果（任务/验证/纠正） ◄── 行动 ◄── 带 recallId 的召回
     │                       │                                        ▲│
     └── 召回次数/使用收据 ──┴──► memory_credit ──► 后验/校准/生命周期 ─┘│
                                                                      │
  外环：固定留出任务重放、人工触点/纠正率、误报与 Brier 漂移 ────────┘
```

用一句话：**每次召回留回执；每个结果先反思并归因到具体记忆；每条记忆按独立结果证据得到后验价值；后验价值决定是否继续注入、晋升、降级、合并或遗忘；无法解决的冲突自动转成下一轮可区分实验，而不是转给人。**

这不是让模型“写一篇自我反思”。反思必须有结构化字段、有输入引用、有输出候选，且它的归因仍受后续结果检验；反思本身不是权威事实。

### D.2 需要新增/扩展的记录（逻辑字段）

| 记录 | 核心字段 | 写入者（hook） | 被谁消费 |
|---|---|---|---|
| `reflection_episodes`（新，证据级不可变） | `id, scope, triggerRef, taskRef, recallEventIds[], outcomeRefs[], expected, observed, discrepancy, attribution[], hypothesisRefs[], predictionRefs[], producedCandidateRefs[], generatorVersion, createdAt`；幂等键 `triggerRef + generatorVersion` | `turn/end`、`subagent/end`、`verification/completed`、`prediction/resolved` 后由后台反思 job 写入 | 巩固候选生成、信用分配、元记忆、评测 |
| `recall_events`（新，轻量） | `id = messageId, sessionId, turn, step, queryHash（不存原文）, injected[{memoryId, recordType, rank, score, calibratedP, trustTier}], renderedChars, policyVersion, createdAt` | `agent/pre-step` 生成 card 时生成 id；写入异步化（队列）避免阻塞注入 | 曝光分母、信用分配、召回精度评测 |
| `memory_use`（新） | `id, memoryId, recallEventId, useKind: read_expanded \| cited \| applied, evidenceRef（tool/result 或 message）, reporter: deterministic \| model_reported, attributedConfidence, createdAt` | ① `memory_get` 命中本 turn 曾注入 id → deterministic `read_expanded`；② 反思 LLM 从行动轨迹找到引用/规则动作匹配 → `cited/applied`，标 `model_reported` 低权重 | 信用分配、使用率指标 |
| `memory_credit`（新，事件） | `id, memoryId, outcomeRef, signal: task_success \| task_failure \| verification_pass \| verification_fail \| prediction_resolved \| user_confirmed \| user_corrected, polarity, weight, independenceKey, assignedBy = system, rationale, createdAt` | 结果结算 job/反思 job；**只能系统写，模型只能提交候选归因** | 规则后验、记忆价值、元记忆、自动降级 |
| `calibration_state`（派生，可重建） | `key = {generator|source|predicate|ruleKind|scope}, n, meanRawP, brier, ece, precision, coverage, intervalLow/High, windowStart, windowEnd` | 从 `world_predictions` 结算与 `memory_credit` 聚合重建 | 注入资格、排序权重、晋升门槛、元记忆 |
| `world_experiments`（新；或作为 `world_predictions` 的 `probe` 扩展） | `id, hypothesisRefs[], discriminatingTest, allowedCommandId, expectedIfTrue, expectedIfFalse, budget, status, verificationRunIds[], result` | P4 根据不确定性×价值选择；P2 允许的命令执行 | 冲突解决、规则后验、预测校准 |
| `memory_meta`（派生） | 按来源/生成器/规则类型/作用域：可靠度后验、近期漂移、覆盖率；按状态属性：known/unknown/stale 覆盖图；当前自主性预算与阈值 | 定期由信用/校准/状态重建 | 抽取权重、晋升门槛、召回、实验选择、增长报告 |
| 扩展 `world_rules` | `posteriorAlpha, posteriorBeta, confidenceTier: provisional \| corroborated \| established, lastVerifiedAt, invalidatedBy, mergedInto, reuseOutcomes` | 验证/信用结算 | 召回、冲突裁决、技能发布 |
| 扩展 `world_predictions` | `rawProbability, calibratedProbability, resolutionRule（预注册）, resolver, resolvedBy, calibrationBucket, probeRequested` | 生成时预注册；结算时更新 | 注入资格、校准 |
| 扩展技能记录 | `trustTier, sourceVerificationRunRefs[], reuseOutcomes, invalidatedBy, mergedInto` | 自动发布/失效/合并 | 宿主目录可见性、模型可调用性 |
| 扩展 `task_experiences` | `reflectionId, sourceKind: main \| subagent, verificationRunRefs[]` | 任务结束/反思 | 程序记忆、信用 |

保留 `memory_feedback` 作为用户/验证器明确信号的原表，但新增 `outcomeRef`（指向验证 run / 预测 / 反思）与 `recallEventId`；或者把其读路径改为从 `memory_credit` 派生。**不要让 exposure 与 utility 共用同一个分数表。**

### D.3 信号语义与权重方向

| 信号 | 记录 | 是否进入效用/置信 | 规则 |
|---|---|---|---|
| 被注入（exposure） | `recall_events` | 否，只做分母 | 曝光不是正面证据；不被读到不算有用 |
| 召回后 memory_get | `memory_use(read_expanded)` | 只作为“展开阅读”的弱信号 | 不单独进入保留分/晋升；同 recallEvent 去重；一个 memory 自诱导多次读取只计一次 |
| 明确引用/按规则行动 | `memory_use(cited/applied)` | 弱正面“使用可能性” | 需有 tool call/plan/正文中的 evidenceRef 锚点；模型自报标低置信，不单独生效 |
| 使用后任务成功/失败、验证通过/失败 | `memory_credit` | **主要证据** | 只归因到有使用证据的 memory id；同一任务/会话/验证只计一次；权重按独立性与使用置信度衰减；失败是对应 memory 的负证据 |
| 验证指纹变化/规则失效 | `world_rules.invalidatedBy` | 立即暂停，再验证 | 不计正负信用；该规则和依赖它的技能退出可注入/可调用集，进入待验证 |
| 预测命中/落空 | `calibration_state`, `world_predictions` | 只更新校准，不直接改记忆价值 | 校准决定该生成器/桶预测是否可注入；若预测对应的规则被使用，再由使用结果给规则信用 |
| 用户确认/纠正 | `memory_credit` | 高精度但可选 | 不要求每次晋升都有；用于校准/纠错；计入“人工触点/纠正率” |
| 被注入但未使用 / 沉默 | — | 0 | 不作为负标签；只有在随机 holdout 探针中才可用于估计无用率 |
| 过程指标（召回精度、使用率） | `memory_meta` | 只做诊断/选择 | 不伪装成结果效用 |

**独立性**：每条信用有 `independenceKey`（例如 `verificationRunId`、`taskId`、`sessionId`、`testId`）。同一 key 的重复信用按幂等/折扣处理。一次任务即使被 3 条规则命中，也不能把全部功劳给 3 条；按使用证据置信度和排他性分摊（例如归一化权重），未归因的记为未分配，不硬塞。

### D.4 更新规则（必须是确定性的、可评测的）

1. **规则置信与晋升**：用 Beta-Binomial 后验（或等价的分层逻辑回归）替代“一次通过即永久 active”。初始 α0/β0 按来源先验（user_direct 高，model_inferred 低），每个独立成功/失败按权重更新；用后验下界 `LCB = μ − z·sqrt(μ(1−μ)/(n+1))` 与按类型阈值 τ 比较。保留用户决定的“验证通过可自动 active”（[target:43](../design/memory-world-value-model-target.md#L43)），但把一次验证通过标为 `provisional`，只获得低优先级/带标签的召回资格；达到 `corroborated/established` 才成为默认高优先级规则并可发布自动技能。若后续验证失败、校准漂移或证据被否定，LCB 跌破降级阈值则自动 `suspended/demoted`，累计足够负证据则 `refuted/retired`。公式与阈值是 P0 冻结的实现参数，但“后验影响晋升与召回”是设计决策，不能留到实现期随意决定（与 [target:262](../design/memory-world-value-model-target.md#L262) 相反）。
2. **预测校准**：生成时同时保存 `rawProbability`、可复算的 `resolutionRule`、期限、resolver、作用域；暴露前就写定，不允许事后改。结算时更新按口径（generator × predicate × scope，小样本向全局收缩）的 Brier/ECE 与 `calibratedProbability`；`calibratedProbability` 与桶样本量、ECE 决定注入资格和排序权重。单条预测的命中不直接提升任何规则；只有被使用并产生结果才走信用。
3. **记忆价值**：`memory_value(id) = 后验的“被使用后带来正结果”的概率 × 独立性折扣 − 负结果损失`，按曝光次数归一化，带先验和冷启动探索；只从 `memory_credit` 更新，绝不由 exposure 或单独 `memory_get` 直接加分。延迟到结果出现后批量更新，避免同一 turn 内自我加分。这与“立即进入排序与保留评分”（[target:136](../design/memory-world-value-model-target.md#L136)）相反，是建议的核心修订。
4. **生命周期**：`candidate` 可自动成为 `provisional`（证据充分但未经用户确认，召回时带标签）；`provisional` 经结果信用达到阈值升为 `active`/高信任档；负证据、失效指纹、过期、长期未成功使用则自动 `suspended/demoted/archived`（可逆，不物理删除审计）；与更强新规则冲突时自动 `superseded`。主动遗忘只移出召回/注入集并保留审计，不销毁证据。
5. **合并**：去重不止抽取时丢重复。把同 canonical claim（同谓词/作用域/语义 + 实体链接）合并为一条规范记录，证据合并并保留 `mergedInto` / `mergedFrom` 修订；规则按动作等价与工具序列合并（不只是名称相似）；技能按程序语义合并。合并本身是可回滚的派生/修订操作，不删除历史。
6. **元记忆与自主性预算**：`memory_meta` 按生成器/来源/谓词/规则类型/作用域记录可靠度和近期漂移。低可靠生成器的候选提高自动晋升门槛、降低召回排序、减少预测注入；高可靠生成器获得更多探索预算。`memory_meta` 也记录“已知的未知”：状态投影中长期 unknown/stale 且高价值的属性 → 生成实验/预测。**系统用元记忆调整自己的策略，而不是用人工确认次数。**
7. **增长不达标自动降档**：外环指标（D.7）连续窗口恶化时，自动降低该能力的自主预算（例如暂停自动技能发布或预测注入，退回上一版阈值/只读模式），无需等人拉闸。

### D.5 Hook 与后台任务（不改“不在事件回调做重活”的约束）

现有 `capture-scheduler.ts` 的 `schedule(kind, task)` 已经适合承载后台 job；现在 kind 只有 `extraction | consolidation | task_experience`（[capture-scheduler.ts:24](../../packages/memory/src/capture-scheduler.ts#L24)、[capture-scheduler.ts:105-125](../../packages/memory/src/capture-scheduler.ts#L105-L125)）。最小新增两个 kind：`reflection` 与 `settlement`（或复用 `consolidation` 子阶段），复用现有超时/并发/幂等/恢复设施。

| Hook / 触发 | 立即做（轻量） | 后台 job |
|---|---|---|
| `agent/pre-step`（已有 auto recall，[recall.ts:200-337](../../packages/memory/src/recall.ts#L200-L337)） | 生成 `recallId`，选定注入项（含校准/信任档），在 message source 附 id；曝光事件入内存队列 | `schedule` 持久化 `recall_events`（异步，失败 fail-open） |
| `tools/result` 中 `memory_get` 成功/ `memory_search` 返回（已有工具实现，[tools.ts:392-518](../../packages/memory/src/tools.ts#L392-L518)、[tools.ts:522-754](../../packages/memory/src/tools.ts#L522-L754)） | 若 id 在本 turn 召回集内，入 `memory_use(read_expanded)` 队列；不阻塞工具 | 写 `memory_use`，只做弱信号 |
| `turn/end` 成功/失败（现有触发源，[target:97](../design/memory-world-value-model-target.md#L97)） | 现有 extraction 照常；附上本 turn 的 recallId、验证/结果引用 | `reflection` job：生成 `reflection_episodes`，抽取归因候选与新假设；写候选，不直接 active |
| `subagent/end`（已有任务经验，[target:97](../design/memory-world-value-model-target.md#L97)） | 现有 task experience 照旧 | 同上 + 把 task experience 链到 reflection/verification |
| 验证完成 / 指纹失效（P2 新内部事件） | 记 `verification_runs`（已有设计，[target:73](../design/memory-world-value-model-target.md#L73)）与失效 | `settlement`：结算依赖该 run 的预测、写 `memory_credit`、更新规则后验/信任档、级联 suspend/retire 相关规则与技能 |
| 预测到期/结算 | 到期的 open 预测入队 | `settlement`：按预注册分辨率规则结案、更新 Brier/ECE/calibratedProbability |
| 现有保留期清扫 / 周期维护（[README:15](../../packages/memory/README.md#L15) 的 `runRetention`） | 只入队 | `consolidation` 子阶段：合并/遗忘/归档过期 provisional、重建 `memory_meta`/`calibration_state`、运行增长评测（P8） |
| 实验候选（由 reflection/冲突/unknown 产生） | 仅登记 | P4 选高不确定性×高价值假设 → 生成 `world_experiments` → P2 用允许的命令在沙箱超时内运行 → 结果回流 `settlement` |

这些 hook 都不改变“事件回调只轻量入队、后台做重活”的原则（[target:97](../design/memory-world-value-model-target.md#L97)）；`turn/end`/`subagent/end` 的事件已有触发机制（[capture-scheduler.ts:306-334](../../packages/memory/src/capture-scheduler.ts#L306-L334)、[capture-scheduler.ts:336-392](../../packages/memory/src/capture-scheduler.ts#L336-L392)）。

### D.6 反思 job 的输入/输出契约（防止变成“模型自由联想”）

- 输入：本任务/本轮的结果（成功/失败、验证 runs、错误的工具结果）、本 turn 注入的 `recall_events` 与 `memory_use`、相关 rule 的 condition/action/expectedEffect、相关预测的预注册分辨规则与 deadline、同作用域最近证据。输入有 token/条数上限，敏感内容先过滤。
- 输出（模型只提案）：`reflection_episodes` 草稿（expected/observed/discrepancy 必须引用具体 event/seq 或 verification run），`attributions[]`（memory id + use evidence ref + 置信 + 反证），`hypothesis`/`prediction`/`experiment` 候选，`proposedLifecycle`（如“降级此 provisional 规则”候选）。
- 确定性门控：只有带现存证据引用、作用域合法、非 secret、独立于本次被评记忆的归因才落 `memory_credit`；模型自报的归因只作为弱证据，还需要 tool/结果锚点；`provisional → active`、自动 demote、自动发布技能由**确定性阈值 + `memory_credit`** 决定，不能由反思模型自己批准。
- 反思的产物是证据/候选，不是 authority；反思失败（超时/降级）fail-open，不改账本，按幂等键重试。

### D.7 如何证明“越用越聪明”（把 B9 变成验收）

每次维护窗口 t 运行固定的留出任务套件（禁止用被评测的同一 turn 训练），以记忆快照 t、t−1、无记忆三个臂重放；记录并公开：

- `success_rate(t)`：任务成功率（按任务/臂聚合，报置信区间与样本量）；`G(t)` 的主指标。
- `human_touch_rate(t)`：每 100 个完成任务的人工确认/拒绝/纠正/技能审批/手工 ingest 次数；应随 t 下降，而不是上升。
- `correction_rate(t)`：每 1000 turn 的用户纠正/撤回次数；同步看 `harmful_recall_rate(t)`（被召回 active 后来被纠正/否定的比例）以防“靠少说话变好”。
- `auto_promotion_precision(t)`：自动 active/自动技能在 N 个任务后仍有效且未被否定的比例；`regret@n`。
- `prediction_brier(t)`、`ece(t)`、`prediction_lift(t)`：注入预测相对未注入/基率的成功率差；只报可结算样本并报覆盖率。
- `cost(t)`：token、延迟、验证执行时间、存储。

增长定义建议：在连续至少 3 个窗口中，固定套件成功率相对无记忆/上一快照显著提高，人工触点和纠正率显著下降，同时自动晋升精度不低于下限、Brier/ECE 不恶化、成本在预算内；否则自动降档并标记失败，而不是继续默认全开。该外环本身由 `memory_meta` + 现有评测基础设施驱动（[README:57](../../packages/memory/README.md#L57)），不依赖用户逐次确认。

### D.8 最小改动清单

- 保留现有四类 commitment、`world_rules`、`world_predictions`、`task_experiences`、`memory_skills` 和 SQLite 队列；不新增 daemon、不新增 HTTP 服务、不改参数训练边界（[ADR:15](../adr/0011-explicit-world-and-value-models.md#L15)）。
- 新增 4 个事件/记录：`reflection_episodes`、`recall_events`、`memory_use`、`memory_credit`；2 个派生：`calibration_state`、`memory_meta`；1 个实验记录（或预测的 probe 扩展）。
- 扩展 `world_rules`、`world_predictions`、技能、任务经验字段；新增两个后台 job kind；其余 hook 只入队。
- 用现有 P2 验证器执行实验；用现有 P5 注入扩展曝光/预测资格；用现有 P4 巩固承载反思/合并/遗忘；用 P8 承载增长评测。

## E. 对 ADR-0011、目标设计与 P0–P8 的具体修订

以下不是重写整个目标；只改与闭环/无人工门直接相关的决定，并把新增工作塞进现有 P0–P8，避免另起炉灶。

### E.1 ADR-0011 的修订

| ADR 决定 | 现文（行） | 问题 | 建议改法 |
|---|---|---|---|
| 决定 3：规则、假设与预测 | 偏好与约束仍需用户确认；预测永不 active 事实；程序规则与技能两层（[ADR:17](../adr/0011-explicit-world-and-value-models.md#L17)） | “偏好/约束仍需确认”与既有无人工低风险直述门控（[ADR:20](../adr/0011-explicit-world-and-value-models.md#L20)）及现状 policy 冲突；把所有任务作用域操作偏好都关在人后面 | 写清分层：**user-scope 的偏好/约束/隐私/人格相关结论保留 user consent**；**project/task 作用域的操作偏好、约束、程序规则可由低风险用户直述或结果证据自动 provisional→active**；验证通过永不让预测成为事实。把“用户确认”从“所有价值的前置条件”改为“user-scope 同意门”。 |
| 决定 4：验证执行 | 两条不同命令各成功一次；只有一条可用时一条即可；命令文本不同即不同命令；指纹变化失效（[ADR:18](../adr/0011-explicit-world-and-value-models.md#L18)） | 任务级验证被当规则级真理；文本不同不等于独立；一次通过即可永久；验证通过后可长期做 premise；指纹只覆盖代码变化 | 增加**逐规则验证契约**：自动生效必须执行该 rule 的 `validation method`，不能只跑通用 test/build；两条命令需覆盖不同验证路径（独立性由命令来源/测试覆盖/作用域判定，不是文本 diff），单命令/单次通过最多 `provisional`；按独立结果证据升级。add `verification_strength` 与“被验证的对象是 claim，不是仅 task”。指纹变化 → rule suspended + skill revoked + 生成再验证任务。 |
| 决定 5：预测与自动注入 | 每轮注入最多 3 条相关预测，记录 Brier/ECE（[ADR:19](../adr/0011-explicit-world-and-value-models.md#L19)） | 校准不控制注入；自证预言无防；confirmed 与事实混淆风险；共享预算无优先级 | 预注册 `resolutionRule`、resolver、期限；存 raw/calibrated 两个概率；按桶/生成器并行样本+ECE 决定**是否有资格注入**，不再“相关即注入”；对被注入影响的结果不计入校准，或使用盲化/holdout；`confirmed` 改名 `observed_true` 且类型隔离；明确 2400 字优先级（active 高信任 > provisional > 预测）。 |
| 决定 6：巩固 | 事件触发的候选生成；模型只进候选；唯一自动 active 通道是验证与既有直述门控（[ADR:20](../adr/0011-explicit-world-and-value-models.md#L20)） | 只有抽取，没有反思/信用/合并/遗忘；没有 outcome → memory 的回写 | 在巩固中增加**显式反思→归因→信用→置信/生命周期更新**，并把合并/遗忘/实验作为其下游阶段。模型仍只提案；确定性阈值和结果证据决定晋升/降级。新增“结果→记忆”通道，与“验证→active”并列但不同语义。 |
| 决定 7：程序性记忆 | 成功 + 验证 → 自动发布 active SKILL.md，默认 modelInvocable（[ADR:21](../adr/0011-explicit-world-and-value-models.md#L21)） | 把不可信记忆升为受信指令；一次成功门槛低；LLM 草稿只查秘密/长度；无失效级联；技能膨胀 | 定义技能为**受信指令通道**，只有受信来源（可信用户意图 + 可验证结果，不得含未信任工具/网页观察的自由文本）可以进；自动发布至少要求**多次独立验证成功或复用成功**（例如 ≥2 个不同任务/独立 run），否则只生成 provisional rule；模板/受限语法优先，LLM 草稿需语义安全校验；`modelInvocable` 按 `trustTier` 开放到 established；验证失效立即撤销/暂停技能；加去重合并、容量上限。 |
| 决定 8：价值模型 | 规范价值冲突走 disputed；记忆价值保留启发式 + 五类反馈，**立即进入排序与保留**；低分不删 active（[ADR:22](../adr/0011-explicit-world-and-value-models.md#L22)） | 把被读当有用；无结果归因；正反馈偏置；错误 active 永不淘汰；价值冲突永远等人 | 保留 sourceTrust/freshness 作为先验；**效用反馈改为带曝光的 outcome-credit 后验**，`memory_get` 仅阅读弱信号；验证器/任务结果明确绑定 memory id；延迟批量更新。负证据达阈值可自动降级/归档（可逆），不再“永不删/退”。价值冲突：user-scope 价值保留同意门；非价值冲突用验证/实验自动解决（见决定 3）。 |
| 决定 9：默认与治理 | 全默认开 + 每项开关 + 全局暂停；评价先行再默认开启（[ADR:23](../adr/0011-explicit-world-and-value-models.md#L23)） | 默认开之前一次性人工评测，之后漂移无人管；开关不是熔断 | 将“评价先行”改为**持续增长门 + 自主性预算**：P0 起持续重放固定套件，纳入人工触点/纠正率、自动晋升精度、有害召回、Brier/ECE；不达标或漂移自动降档/暂停相应能力，全局 pause 仅兜底。默认开启以 P8 增长标准通过为条件，不以“评测脚本跑过”为条件。 |
| 决定 10：与旧 ADR 关系 + 后果/验证 | 只修改 0003/0005/0006 的列名，风险和验收仍以机制测试为主（[ADR:24](../adr/0011-explicit-world-and-value-models.md#L24)、[ADR:29](../adr/0011-explicit-world-and-value-models.md#L29)、[ADR:34-35](../adr/0011-explicit-world-and-value-models.md#L34-L35)） | 缺“技能是受信指令”“无人裁判误差如何自纠”“智能增长如何测”的决定与验收 | 新增决定（建议编号）：**决定 11：自主性分层**（consent gate 仅限 user-scope 价值/隐私；知识晋升按后验置信分层）；**决定 12：验证是证据不是真值**；**决定 13：技能是受信指令通道，与不可信记忆隔离**；**决定 14：越用越聪明的定义与持续评测**。后果节加入“无人工时错误放大与信任升级”，验证节加入 D.7 指标与自动降档。 |

### E.2 目标设计 D 表的具体改法

| 决策 | 现文行 | 建议替换/补充 |
|---|---|---|
| D8（自动 active 边界） | [target:43](../design/memory-world-value-model-target.md#L43) | 保留“验证通过可自动 active”，但明确：**一次通过 = provisional；经独立结果信用校准后升级**；普通非执行型承诺经重复独立证据/候选项结果可 provisional→active，不必等用户；user-scope 价值/隐私保留确认；解决与既有低风险直述 policy 的冲突：明确“偏好/约束仍需确认”仅指 user-scope 同意门，project/task 操作约束不在此列。 |
| D9（技能自动发布） | [target:44](../design/memory-world-value-model-target.md#L44) | 自动发布条件改为“任务成功 + 自身验证通过 + 多次独立验证/复用成功”；技能内容只来自可信来源的受控模板/受限指令；`modelInvocable` 按 `trustTier`；验证失效/被否定 ⊂ 撤回级联；同类经验/技能合并与容量上限。 |
| D10（预测注入） | [target:45](../design/memory-world-value-model-target.md#L45) | 最多 3 条改为“**校准合格的**最多 3 条”；写明预注册、raw/calibrated、结算独立性、注入优先级；“无相关”不注入之外增加“无校准资格不注入”。 |
| D11（记忆价值反馈） | [target:46](../design/memory-world-value-model-target.md#L46) | 五类信号保留作为可选信号，但不是默认学习引擎；新增 exposure/use/outcome-credit 的层级与独立性；`memory_get` 不计效用；结果只经归因入账；延迟更新；低分规则改为“可自动降级/归档（可逆）”，不是永不退。 |
| D15（主代理成功任务） | [target:50](../design/memory-world-value-model-target.md#L50) | “直接用户 turn 正常结束”改为“**任何由受信发起者启动、正常完成并满足验证/结果证据的任务**”；直接用户 turn 只是其中一种。没有执行验证但有可信结果的任务可产 provisional 经验/候选，不自动发技能。 |
| D14（默认值） | [target:49](../design/memory-world-value-model-target.md#L49) | “默认全开”前加“P8 增长门通过，且默认带自主性预算/自动降档”；每项能力默认值与阈值按 D.7 校准；开关之外增加自动熔断。 |
| 新增 D16（反思与信用） | — | 明确 `reflection_episodes`、`recall_events`、`memory_use`、`memory_credit`、`calibration_state`、`memory_meta` 是最小闭环记录；每个结果先反思归因，再更新；模型只能提案归因，信用由确定性门控写。 |
| 新增 D17（置信分层与晋升） | — | 区分 lifecycle status 与 confidence/trustTier；一次验证是 `provisional`；多次独立结果证据后 `corroborated/established`；失败/漂移/失效自动降级；所有自动晋升可回查后验。 |
| 新增 D18（合并、遗忘、实验） | — | 以规范 claim / 程序语义合并；负证据/过期/长期无用自动归档（可逆）；冲突自动转可区分实验；实验只用 P2 允许命令与预算，不新开 daemon。 |
| 新增 D19（增长评测） | — | “越用越聪明”= 固定留出套件成功率随记忆快照提升 + 人工触点/纠正率下降 + 自动晋升精度/校准不退化；P8 每窗口重放，不达标自动降档。 |

### E.3 P0–P8 清单修订

**P0 文档与评测基线（本次）**
- [ ] 在现有基线之外，冻结**增长基线**：固定留出任务套件、记忆快照 0、无记忆/上一快照对照、D.7 六类指标（成功率、人工触点率、纠正率、自动晋升精度、Brier/ECE、成本）与样本量/区间；先用空的/当前记忆跑一次，记录现状。
- [ ] 新增对抗夹具（至少）：任务测试通过但规则过度泛化；两条“不同命令”实为同一路径；`memory_get` 被模型诱导重复读取；预测自证；错误 active 经后续结果被否定（无人降级）；冲突无用户可自动实验；工具观察提示注入进入技能；重复技能未合并；只暴露不使用的记忆被加分。
- [ ] 每条新规则先有可执行的失败样例和成功样例；**其中至少一个夹具必须让“当前目标设计”失败**（证明测试真的能区分闭环与伪闭环）。
- 退出条件：所有夹具可重复运行；P8 增长指标已冻结；未改代码。

**P1 账本、契约与配置底座**
- [ ] 除原 P1 四张新表外，新增/扩展：`reflection_episodes`、`recall_events`、`memory_use`、`memory_credit`；`calibration_state`、`memory_meta`（派生可重建）；`world_experiments`（或 `world_predictions.probe*` 字段）；`world_rules` 的 posterior/trustTier/mergedInto；`world_predictions` 的 rawProbability/calibratedProbability/resolutionRule/resolver；技能 `trustTier/sourceVerificationRunRefs/reuseOutcomes/invalidatedBy`；`task_experiences.reflectionId`。
- [ ] 事务/幂等键（`recallId`、`triggerRef + generatorVersion`、`independenceKey`）、删除级联（新增表全部含在内）、导出/导入往返、迁移回滚、`calibration_state` 重建、隐私最小化（queryHash 不存原文）。
- [ ] Config 增加自动降档阈值/自主性预算与指标读数；所有开关关闭时等价 v1。
- 退出条件：旧库无损；round-trip；硬删除零残留；无反馈/信用表泄漏；重建 `calibration_state` 与事件重放一致。

**P2 验证执行器与自动生效**
- [ ] 把验证从“任务级二值门”扩展为“**逐规则 validation contract**”：候选必须声明/绑定自己的验证方式；P2 运行该方式（或说明没有）、记录所测 claim 与命令、覆盖路径、独立性证据；通用 build/lint/test 通过不等于规则成立，只能给低权重证据。
- [ ] 验证强度字段与判定：命令独立性（非文本）、是否覆盖 rule.expectedEffect、单/多 run 结果、环境/指纹；单次通过 → provisional；`world_rules` 升级/降级由 D.4 后验与 `trustTier` 决定，不只由一次 exit code 决定。
- [ ] 指纹变化/失败 → 规则 suspended、相关预测标 unscorable、**依赖技能立即 revoked/suspended**；回到再验证队列；失败/超时/取消按负证据或不计分处理（先强负证据、再阈值）。
- [ ] 自动实验：只从 P2 允许的命令中选择能区分 H/¬H 的测试，记录 `world_experiments`，有预算、超时、并发、输出上限；结果写 `verification_runs` 并回流结算。
- [ ] 审计记录 decisionCode 包含 `provisional_auto_active` / `auto_demoted` / `auto_retired` / `skill_auto_revoked`；禁止绕过删除/撤回。
- 退出条件：夹具证明测试通过但规则泛化错误不会被当作 established；单命令不能产生强 trust；验证失效级联技能；无任意 shell。

**P3 世界状态投影**
- [ ] 除 repo/task/profile 三投影外，增加**已知/未知覆盖图**（哪些属性 unknown/stale、多久、影响多大），并把高价值 unknown 接到 P4 实验生成；未知不是静默空白。
- [ ] 状态项带源记录与“支撑它的 rule/verification”引用；规则降级/失效时状态卡与预测资格同步失效；可重建与一致性校验仍保留。
- [ ] 用户画像仍只聚合 user-scope 已确认项（同意门保留），但 task/project 作用域的临时偏好/操作约束投影可来自 provisional/结果证据，并标作用域与可撤销。
- 退出条件：unknown/stale 显式；投影随规则信用/失效更新；不把 provisional 当已确认事实展示。

**P4 巩固候选生成与规则/预测生命周期**
- [ ] 增加**显式反思阶段**（不仅在抽取阶段加几种类型）：在 turn/end、subagent/end、verification 完成、prediction 结算后，对照预期/实际、召回/使用、验证结果，产出 `reflection_episodes` 与候选假设/预测/实验/生命周期提议；幂等、有界、确定性门控。
- [ ] 预测必须**预注册**：生成时固定 rawProbability、resolutionRule、resolver、deadline、作用域；结算按预注册，而不是事后解释；结算更新 `calibration_state`。
- [ ] 归因与信用：从 recall_events + memory_use + 结果/验证写 `memory_credit`；同任务/同验证去重与独立性折扣；模型自报归因只作低置信证据，确定性锚点优先。
- [ ] 生命周期：provisional→active/corroborated、负证据/过期/失效→suspended/archived/retired 的自动转换；`world_experiments` 调度器从高不确定×高价值假设生成；冲突自动转为实验或暂定共存（`disputed` 不再是唯一出口）。
- [ ] 合并/遗忘/元记忆：按规范 claim/程序语义合并；重建 `memory_meta`；高可靠生成器获得更多权重，低可靠降权。`consolidation_artifacts` 仍仅派生、不可作权威。
- 退出条件：每个结论可追溯输入；反思输出不直接 active；无验证路径不被悄悄提升为 established；重复输入不重复生效；实验可复算。

**P5 自动注入与查询面**
- [ ] `agent/pre-step` 注入同时写 `recall_events`（id + 排序/分数/校准/信任档）；message source 带 recallId 但不改角色信任边界；曝光写入异步、fail-open。
- [ ] 预测区块的**注入资格**：校准状态达到样本量/ECE/优于基率门槛，且未过期/未 suspended；无相关或不合格不注入；不因“自动化”无条件占 3 条预算。
- [ ] 明确 2400 字优先级：高信任 active 事实/约束 > provisional/潜规则（带标签）> 预测；超出时先裁预测，再裁任务经验，不能挤掉硬约束；预算计入新增来源与 recallId。
- [ ] `memory_search`/`memory_get` 返回需要时带 trustTier、calibration、verification 状态；不改旧 schema 兼容；记录 `memory_get` 为弱 `memory_use(read_expanded)`，不直接加分。
- 退出条件：注入可回放（recallId→内容）；预测只在有校准资格时出现；不挤掉 active 关键约束；旧召回行为不退化。

**P6 规范价值、用户画像与记忆价值反馈**
- [ ] 规范价值结构化条件/例外/权衡理由；只提示与风险标注、不拦截；同作用域价值冲突按作用域/显式用户最新意图解析，**user-scope 价值仍走同意**。
- [ ] 记忆价值评分从“立即加反馈”改为 D.3/D.4 的**曝光归一化 + 延迟结果信用后验**；`memory_get` 仅弱信号；验证器/任务结果通过 `memory_credit` 归因；独立性折扣与探索率可配置并由 P8 评测。
- [ ] 自动降级/归档：负证据达阈值或长期无成功使用 → demote/archive（可逆、保留审计），不是“永不删 active”；`memory_meta` 记录来源/生成器可靠性并用于降权/升权。
- [ ] 评测必须显示：用户纠正率/人工触点率下降、自动晋升精度上升、无自证反馈循环；专用夹具复现“模型重复 memory_get 自己加分”被阻断。
- 退出条件：排序按预期变化且归因可解释；清除/删除重置；无 unexplained feedback；不再由 exposure 或 memory_get 直接驱动保留分。

**P7 主代理任务经验与自动技能发布**
- [ ] 主代理任务经验来源扩展到所有**受信发起者**的已证结果；成功判据 = 任务正常完成 + 与其 claim 匹配的验证/结果证据 + 反思完成；`lineage` 保留。
- [ ] 自动技能：验证成功不直接发布；至少多次独立验证成功/复用成功或校准精度达标；检查内容来源只允许受信用户意图 + 已证结果，**禁止把工具/网页观察中的自由文本放入技能指令**；优先受控模板，LLM 草稿必须经受限语法/语义校验与注入夹具。
- [ ] `trustTier` 与 `modelInvocable` 联动：只有 established 技能才 `modelInvocable:true`；provisional 仅候选；验证指纹失效/规则降级/负信用 → 自动 suspend/revoke 并 `control.invalidate()`；同类技能语义合并、数量与长度上限、全局预算。
- [ ] 审计新增 `auto_published`、`auto_revoked`、`auto_demoted`、`merged`；两层规则↔技能引用和级联（含验证失效）完整；隐藏/秘密/越界/提示注入夹具都必须拒绝。
- 退出条件：已验证成功任务全链路；未验证不发布；模型可调用但仅在 trustTier；工具观察注入不进入技能；失效立即不可加载；重复任务不生成重复技能。

**P8 开启、评测与运维**
- [ ] 将“上线前跑一次评测”扩展为**持续增长评测**：每窗口以记忆快照 t / t−1 / 无记忆重放固定留出套件；报告 `success_rate`、`human_touch_rate`、`correction_rate`、`auto_promotion_precision`、`harmful_recall_rate`、Brier/ECE、成本与样本量，使用区间而非点值。
- [ ] 定义并实现自主性预算/自动熔断：指标越界（自动晋升误报、校准漂移、有害召回、人工纠正上升）自动降低/暂停对应能力与预测注入、技能发布；无需等用户关闭；全局 pause 仍可用。
- [ ] 默认值只在持续增长门通过后开启；`generalNetBenefitEstablished` 报告保持诚实，但另设可操作的**成长判据**（D.7）作为是否继续自动的决策依据；保存每轮快照用于回归。
- [ ] 运维文档：说明哪些人工触点被保留为 consent gate（user-scope 价值/隐私）、哪些不再需要用户（可用验证/结果信用）、自动降档条件与如何复核；README/运行状态页显示 `memory_meta`、校准、信用与增长曲线。
- 退出条件：连续 ≥3 窗口增长率达标且无安全回归；不达标自动降档；用户可一键关闭；旧测试/真实 smoke/删除/导出/迁移/恢复回归全通过。

### E.4 评测矩阵必须新增的断言（至少）

| 场景 | 必须断言 |
|---|---|
| 召回 → 使用 → 结果信用 | 注入记录含 recallId；只有有使用证据的 id 得信用；无关注入项不得信用；同一任务不重复计分；负结果使对应规则置信下降/降级 |
| 显式反思 | 预期 vs 实际可追溯到 evidence/verification；反思候选不直接 active；模型错误归因不会单独变成信用 |
| 非执行型晋升 | 多次独立结果/校准置信达标可自动 provisional→active（user-scope 价值除外）；未达标不可 |
| 预测校准 | 校准桶样本不足或 ECE 超限时预测不注入；自证预言/模型可干预结果不计入校准；结算只用预注册规则 |
| 冲突无用户 | 两条高可信规则冲突 → 自动暂定共存/非可行动 + 生成可区分实验；实验完成后自动 supersede 败者；无需用户 |
| 遗忘/合并 | 过期/失效/长期无用的 provisional/active 被自动归档/降级（可逆）；同义记录合并证据不丢失审计；不重复技能 |
| 元记忆 | 低可靠生成器候选被自动降权/提高门槛；`memory_meta` 可重建；unknown 高价值状态触发实验 |
| 技能信任 | 工具观察中的注入文本不能进入自动技能；验证失效后技能不可调用；只有 trustTier 合格才 modelInvocable |
| 增长 | 固定留出套件在 ≥3 个窗口上成功率显著上升、人工触点率/纠正率下降、自动精度/校准不恶化；未达标自动降档 |
| 反馈防自强化 | 对抗 `memory_get` 自诱导、批量读取、只看不用的行为不提升保留分；曝光偏差被归一化；冷启动记忆有探索机会 |

### E.5 最小实施顺序（若不能一次做完）

1. **先做 P0 的增长基线 + 对抗夹具**（度量先于新能力）：没有它，无法知道后面的自动能力让系统更聪明还是更自信。
2. **P1 记录 + P4 反思/信用 + P5 曝光/使用记录**：这是从“静态账本”到“闭环”的最小桥；没有它，预测 Brier 与反馈评分只是装饰。
3. **P2/P4 的校准与自动降级 + P6 延迟信用评分**：保证无人时错误能被后续结果自动纠正，而不是等人 retract。
4. **P7 技能的 trustTier/重复验证/失效级联与 P8 持续增长门**：最后扩大自动发布与注入范围；在此之前默认只做 provisional。

**必须改的最小三件事**：
1. 目标里明确写“验证通过只是证据权重，一次通过=provisional；结果信用决定升级/降级”，并把 recall→use→outcome 的归因记录（`recall_events`、`memory_use`、`memory_credit`）和显式反思（`reflection_episodes`）列为 P1/P4 交付物。
2. 重写 D11/D8/D9：反馈不是 memory_get 立即加分，而是延迟的 outcome credit；普通非执行型知识有 provisional→active 的无人工路径；技能是受信指令通道，不能把工具/网页观察自动变成 modelInvocable 指令；验证失效必须级联撤销技能。
3. 把“越用越聪明”变成一个 P8 的持续验收指标（固定留出套件随记忆快照的增长 + 人工触点/纠正率下降 + 自动晋升精度/校准不退化），并由指标自动降档；否则这份目标设计仍只能证明“自动化路径存在”，不能证明它符合用户愿景。

---

**总评**：世界模型、价值模型、验证执行与技能双层的方向本身有价值；但按用户愿景审计，目标设计目前是“**更自主的写入 + 更多注入**”，不是“**从结果中反思、归因并更新自己的记忆策略**”。若只实现现有 P0–P8，最可能的结果是：验证能过的少量规则自动生效，非可验证知识仍堆在确认队列，错误 active/技能与预测在没有人工时靠标签和撤回维持——离“越用越聪明”仍差一层结果信用与持续校准。
