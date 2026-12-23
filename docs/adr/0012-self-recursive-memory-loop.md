# ADR-0012：自递归记忆改进闭环（反思、召回信用与自动晋升）

> **2026-12-23 架构迁移修订（[ADR-0015](0015-host-agnostic-domain-seams-and-rust-core.md)）**：本 ADR 的实现形态条款以 ADR-0015 为准。领域规则已决定归 Rust 领域内核（记忆 = 宿主进程内 napi-rs 原生模块；媒体 = 插件拥有的本地 RPC worker）；文中出现的 Cordis 插件、`MemoryService`/`MediaService`、TS 编排、`node:sqlite`/`better-sqlite3`、工具接线、技能/凭据/存储接入等，均指 TypeScript 宿主适配器及其背后的宿主无关领域接口，旧 TS 领域实现整体退役。业务语义与安全护栏未改动，冲突处以 ADR-0015 为准。

> **旧版文件（2026-12-22 第2轮修订）：未被修订且不冲突的条款继续有效，但优先级低于修订版评价/能力设计**。与 [规范基线](<../design/memory-design-normative-baseline.md>)、ADR-0013、修订版评价/能力设计冲突的段冲突的段已被 **Superseded**；以规范基线列出的优先级为准。

- 状态：提议（审阅结论，待确认）
- 日期：2026-12-22
- 后续：零提问政策/过程评价/完整能力以 [ADR-0013](0013-process-evaluation-zero-question.md)、[过程评价设计](../design/agent-process-evaluation-design.md)、[完整能力设计](../design/memory-complete-capability-design.md) 为准（取代本文的逐条 user-scope 同意门与候选审阅假设）。
- 关联：[V2 设计](../design/memory-self-recursive-improvement.md)、[ADR-0011](0011-explicit-world-and-value-models.md)、[一手资料调研](../research/self-recursive-memory-sources.md)、[设计对抗审阅](../research/self-recursive-memory-design-audit.md)；术语见 [GLOSSARY.md](../../GLOSSARY.md)。

## 上下文

用户再次明确核心愿景：尽可能避免人类参与记忆晋升；以记忆为中心、以反思为手段、以召回为载体，实现自递归改进，让后续工作越来越智能，减少人类纠正与参与频率。

ADR-0011 及[目标设计](../design/memory-world-value-model-target.md)解决了显式世界模型、A+B 价值模型、验证执行与自动发布的若干问题。但审阅（外部一手资料 + 独立对抗审阅）发现：反思不是一等公民；偏好/约束仍默认要用户确认，无可执行验证的经验永远停在候选；召回没有记录哪条记忆被看到、被使用、结果如何，因而没有信用分配；预测没有结算→校准→置信的反馈；冲突/遗忘/元记忆缺位；评测只证明“有记忆 vs 无记忆”，不证明“第 N 轮比第 1 轮好”。**照上一版 P0–P8 原样实现不会达成愿景。**

## 决定

1. **以“越用越聪明”为本期第一验收目标**：形成 `Recall → 使用 → 结果 → Reflect → 候选更新/自动晋升/降级 → 下一次 Recall` 的闭环。project/task 作用域的事实、偏好、约束、规则、程序经验都必须有非人晋升路径；**user-scope 的偏好/约束/隐私/人格相关结论不由推断自动固化、也不逐条追问（ADR-0013 零提问政策）**。人类确认是可选的强证据，不是默认门槛。
2. **反思为一等后台任务**：新增 ReflectionEngine 与 `reflection_episodes`。触发包括任务成功、任务失败/验证失败、预测被反驳、冲突/过期、compaction/surface、空闲或周期；输入包括目标、动作、**本次召回与使用情况**、结果、验证与相关记忆；输出结构化 ReflectionReport（expected、observed、discrepancy、attribution[]、memoryEffect、stateDeltas、claim/rule/hypothesis/prediction candidates、confidenceUpdates、nextExperiments、noChangeReason）。反思只能引用原始 evidence 或 verification，**反思产物本身不能作为证据**；确定性校验后才进入候选。有预算、幂等、fail-open，不阻断前台。
3. **召回是载体，但曝光、使用与效用分开**：新增 `recall_events`（真正进入上下文的 id/顺序/区域/预算、queryHash 不存原文）、`memory_use`（`read_expanded` 是弱阅读信号；`cited`/`applied` 需正文或工具调用锚点；模型自报低权重）、`task_outcomes`（verified_success / completed_unverified / failed / cancelled / corrected 等）、`memory_credit`（结果信用，只能系统写）。**只有结果信用（使用证据 + 成功/失败结果）可更新记忆价值；`memory_get`/曝光/沉默/未反对都不单独加分**；信用延迟到结果出现后计算，`independenceKey` 去重、按使用证据分摊、未归因记 unknown。
4. **一次验证不是真理；自动晋升按证据阶梯**：新增 `promotionStage: candidate → provisional → active(established)`。验证必须是**逐规则 validation contract**（验证候选自己的 claim/expectedEffect，而不是只跑通用 test/build）；两条命令的独立性按覆盖路径判定，不按命令文本；**单次/单命令通过最多 provisional**，多独立验证或经复用成功才升 established。用户低风险直述、≥2 个独立原始 evidence 的重复佐证、有使用证据的成功结果可作为晋升证据；模型反思单独产出只能是 candidate。独立证据只认原始 evidence 与 verification，同一证据多次引用、派生摘要、反思自身不重复计数。阈值/权重由评测标定并在 policyVersion 中固定。
5. **自动冲突、降级与生命周期**：可验证的冲突以证据/时间为准；不可裁决的保留 disputed 或让 provisional 共存并标注，并生成 `world_experiments` 去区分，不默认停在“等用户澄清”。反例、验证失败、被纠正触发自动降级/关闭 validTo；**负证据达阈值或长期无成功使用可自动降级/归档 active（可逆、保留审计）**，不再“低分永不退”。按来源/生成器/作用域可靠度设**自主性预算**与自动熔断（连续误报/校准漂移 → 自动降档/暂停对应能力），全局 pause 只是最后兜底。支持合并/压缩/探索预算。
6. **预测 → 结算 → 校准 → 注入资格**：预测必须有预注册的 `resolutionRule`、resolver、期限与作用域，保存 `rawProbability` 与 `calibratedProbability`；结果自动结算并记 Brier/ECE（`calibration_state`，小样本向全局收缩）。**注入资格 = 校准合格**（最小样本 + ECE 上限 + 优于基率），不是“相关即可”；过期/不合格/suspended 不注入。受预测影响的结果不得作为干净校准证据（盲化/holdout 或标 unscorable）。`observed_true` 取代 `confirmed` 这类像事实的词；预测永远不是 active 事实。预测误差触发反思。`memory_meta` 记录生成器/来源/谓词/作用域的可靠度、校准、漂移与已知未知；低可靠降权/提高门槛。
7. **技能是受信指令通道**：自动技能按 `trustTier` 分级；内容只来自受信来源/受控模板与受限语法，**不得把工具/网页观察中的自由文本自动变成指令**。至少多次独立验证成功或实际复用成功才可 `modelInvocable:true`；单次成功最多 provisional 规则/技能。验证失效、规则降级、负信用 → 立即 suspend/revoke 并 `control.invalidate()`；同类技能/规则按程序语义合并、容量上限、版本可回滚。
8. **学习循环评测是本期的门**：三臂（无记忆 / 冻结记忆 / 自递归记忆）× 周期 × 留出任务族的 learning-loop harness；报告学习曲线斜率、成功率、时间/token、**人工触点率/纠正率**、自动晋升占比与精确率、Brier/ECE、负迁移、回滚率、有害召回率。阈值先冻结再评。未达增长门槛不得宣称达成愿景；保留既有固定夹具与真实 DSH 评测作回归。
9. **安全不变量不放宽**：secret/scope/删除边界、证据链、修订/审计、每项 Config 开关 + 全局 pause、预算、可回滚；`provisional` 在召回中带标签与依据；认证据不认自证；用户可随时纠正/删除，并可关闭自动能力。
10. **对 ADR-0011 的修订**：D7 的验证门保留但**单次/单命令只到 provisional**、逐规则验证、独立路径；D8 的“偏好/约束仍要确认”收窄为 **user-scope 敏感结论不自动推断、不逐条追问（零提问；见 ADR-0013）**；D9 的自动技能改为 **trustTier + 多次独立验证/复用 + 失效级联**；D10 改为 **校准合格才注入**；D11 改为 **exposure/use/credit 分离、延迟结果信用、负证据可降级/归档**；D12 的 user-scope 同意门保留，project/task 可 provisional；D15 的主代理成功改为**任何受信发起者完成并满足结果证据**（全部 outcomeClass 记录）；D14 加**增长门通过后才默认开 + 自主性预算**；D1–D6、D13 与安全原则继续有效。

## 后果

- 正向：从“有记忆”升级为可度量的自改进闭环；project/task 软知识可走非人晋升；召回与结果可归因；错误能自动降级；能证明学习曲线与人工介入下降。
- 代价：新增反思/使用/结果记录与后台 LLM 预算；验证/技能/自动晋升扩大犯错面，需要 provisional 层、trustTier、独立验证、信用归因、自动降级与评测。
- 不采用：把反思/摘要作为新证据、仅用模型自报置信、沉默/曝光/仅 memory_get 当正反馈、一次测试通过=规则成立、把工具/网页观察自动变成模型可调用指令、不问证据最新覆盖、把无验证软知识永远留给人工确认、无学习曲线评测就宣称越用越聪明。

## 验证/未决

- 见 [V2 设计](../design/memory-self-recursive-improvement.md) §9 Definition of Done 与 §10 分阶段清单；阈值需在 R0 用基线标定。
- ADR-0011 与旧 P0–P8 中不与本文冲突的部分继续有效；尚未实现任何代码。