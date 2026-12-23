# Ticket 保真性审查：Spec #37 ↔ Tickets #38–#53

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 日期：2026-12-22
- 范围：只读审查 `.ticket-review/spec-37.md` 与 `ticket-38`…`ticket-53` 的正文、验收、blockedBy，并以规范基线、ADR-0013、评价设计、完整能力设计、ADR-0012/V2 与原始需求交叉核对。
- 结论：**不能按现稿直接开工。** 16 票已覆盖“自动准入→召回→使用→归因→信用→反思→晋升→验证→技能→五视图→增长”的主干，但仍有 **6 个高影响缺口**、若干强制验收遗漏与 **4 条缺失 blocker 边**。
- 优先级口径：规范来源优先级按 [规范基线](../design/memory-design-normative-baseline.md#L5-L12)。旧文档中与 ADR-0013 冲突的候选审批、确认门、低分不删 active、无验证自动 active 等均不作依据。

## 0. 总判定

### 0.1 与原始需求的一致性

总体方向一致：票面均以“默认零提问/无候选审批队列、自动证据阶梯、显式反思只是提案、policy engine 唯一写迁移与信用、人类只保留规范表达/删除/控制”为基线；没有发现给记忆晋升、技能发布或召回启用重新加人工审批的票。世界/规则/预测、状态投影、Decision Model、程序记忆、五视图与多臂增长门也都有对应票。

但以下四点削弱了原需求，必须在票面而不是在实现者的口头理解中补齐：

1. **“越用越聪明”不能只看公式。** T15 只把 autonomyScale 放进评测/报告，未把它接到 T06 的晋升额度与 T12 的预测注入额度；实际系统可能仍按固定自主性运行。
2. **“过程评价”只剩进度/方向。** U(τ)、J(π)、V^π、局部 advantage A 与 `strategy_assessments` 没有任何票承担，过程评价会退化成进度标签。
3. **“启发式辅助而非裁决”不能只靠提醒。** T04/T02 未把 with/without inclusion、τ_matched、τ_use 与离线 replayOK 写成可验收字段；因果措辞容易再次回到 do(use)。
4. **“完整可上线”的 CAP-14 未闭环。** 删除级联写了，但入域 PII/secret、TTL、导出/导入、v9→v10 整库迁移没有完整归属或验收。

### 0.2 Spec 覆盖结论

**不是每条强制要求都已被至少一张票以可执行验收覆盖。** 已覆盖的主干与无主项如下。

| Spec 要求域 | 主责票 | 覆盖判定 |
|---|---|---|
| 零审批/默认 neverAsk/极端 ClarificationGate/规范权威 | T06 #43、T14 #51 | 基本覆盖；需澄清 gate 开关来源与 soft/judge-only 上限 |
| GoalSpec、区间进度、步骤、轨迹评价 | T02 #39 | **部分**：缺权威/版本/防篡改与完整数学验收 |
| U/J/V/A、策略价值、估计量边界 | — | **无主** |
| 所有 surface 回执、使用、三轴归因、独立 trial、信用 | T04 #41 | 基本覆盖；Beta 措辞与因果/回执字段需修 |
| 反思/显式 reflect/后台巩固 | T05 #42、T10 #47 | 基本覆盖 |
| 证据阶梯、降级、pinned、技能 | T06 #43、T07 #44、T13 #50 | 基本覆盖；有接口顺序和单次验证措辞问题 |
| Verification 合同与失效级联 | T07 #44 | 内容覆盖；下游依赖边缺失 |
| 纠正/遗忘/删除/保留/隐私/导出/迁移 | T08 #45、T03 #40 | **部分**：缺 PII/secret、TTL、导入、整库迁移 |
| Decision Model、DecisionRun、校准 | T09 #46 | 部分验收缺失；成本账本只见于本票 |
| 时间/实体/ConflictCase/world_experiments | T11 #48 | 基本覆盖；规范冲突并列偏好分支缺失，缺 T07 依赖 |
| 世界规则/预测/校准注入/状态卡/memory_meta | T12 #49 | 基本覆盖；需接运行时 autonomyScale |
| 五视图/控制面/两次点击 | T14 #51 | 基本覆盖；缺 T08 依赖与规范 API 名 |
| 多臂 growth/统计/Go 门 | T01 #38、T15 #52 | 基本覆盖；缺运行时联动与部分 blocker |
| P1 团队/多模态/运维 | T16 #53 | 内容覆盖；“P0 完成后”的依赖不成立 |

**合计 7 组无主或只被弱覆盖的强制项：** ① 策略价值全层；② GoalSpec 生命周期/防篡改；③ 因果估计量与离线反事实账本；④ CAP-14 入域隐私/TTL/导入/整库迁移；⑤ 全调用链 `inference_costs`；⑥ autonomyScale 的运行时生效；⑦ CAP 验收编号与 test-run→evidence 映射。

## 1. 高风险问题（应先改票）

### H1 — T15 的自主性预算没有真正约束晋升与注入（A/C/D）

- 证据：[spec-37](../../.ticket-review/spec-37.md#L90) 明确 `autonomyScale` 用来缩放自动晋升/预测注入额度；[评价设计](../design/agent-process-evaluation-design.md#L316) 同义。
- [ticket-52](../../.ticket-review/ticket-52.md#L7) 的正文只把 autonomyScale 放进“成长门与评测”，[验收 L13](../../.ticket-review/ticket-52.md#L13) 只要求“公式与阈值、滑动窗口进评测、自动降档/暂停”。[ticket-43](../../.ticket-review/ticket-43.md#L7-L14) 与 [ticket-49](../../.ticket-review/ticket-49.md#L7-L14) 都没有接收这个乘子。
- 后果：T15 可以全绿，但 T06 仍可无限量自动晋升、T12 仍只按校准资格注入；“连续低可靠自动降额”只是报表数字。
- **改票：T06 #43、T12 #49、T15 #52。** T15 产出按 scope/来源的 `autonomyScale` 与 threshold-downshift 状态；T06 用它限制自动 provisional→established 的速率/额度，T12 用它限制预测注入额度，并各有拒绝/降额验收。另补 `harmRate`、rollback/校准漂移、freezeFactor 的来源与 τHigh>τLow。

### H2 — T02 缺失整层策略价值 U/J/V/A（A/D，覆盖空洞）

- ADR-0013 第 5 条与[评价设计 §1.5](../design/agent-process-evaluation-design.md#L99-L134) 把 U、J、V、A、MC/TD/GAE/PAV/MemQ/Shapley 能力边界列为不可舍弃；`strategy_assessments` 是强制新表（[评价设计 §3](../design/agent-process-evaluation-design.md#L230)）。
- [ticket-39](../../.ticket-review/ticket-39.md#L7-L15) 只有 GoalSpec、progress_states、step_assessments、trajectory_assessment 与 outcomeClass；全文没有 U(τ)、J(π)、V^π、advantage、strategy_assessments 或 critic 条件，T01/T15 也没有。
- 后果：所谓“局部/全局策略价值”无接口、无表、无验收；T15 的 Go 门也无法消费正确分层的价值量。
- **改票：T02 #39（主责）。** 增加 trajectory U 的预注册标量/向量规则、`strategy_assessments` 必填字段、无可靠 critic→unknown/null、因果/非因果和 MC/TD/GAE/PAV/MemQ/Shapley 的条件验收。

### H3 — T02 把推断 GoalSpec 当普通评价输入，缺少权威、版本与防篡改（A/B/D）

- [spec-37](../../.ticket-review/spec-37.md#L82) 与 [ADR-0013 第 3 条](../adr/0013-process-evaluation-zero-question.md#L17) 要求 `goalAuthority=user_explicit|verifier_derived|inferred`；inferred 只作软证据/候选反思，不能单独驱动强后果；只有 user_explicit 明确约束或可独立复核 verifier 才可单独驱动硬结果。还要求 GoalSpec 版本化、旧版 replaced 不追溯、required 检查开始快照、改测试/评价器标 `tamper_flag`。
- [ticket-39](../../.ticket-review/ticket-39.md#L7) 写的是“推导 GoalSpec（inferred）”，[L11-L12](../../.ticket-review/ticket-39.md#L11-L12) 只验返回字段，并允许 requiredRegression “门控否决”。既没有 user_explicit/verifier_derived 的创建路径，也没有版本替换、原始检查快照、防篡改与重评验收。
- 风险：实现者只落 inferred，又用它否决晋升，直接撞“inferred 不单独驱动强后果”；或用户改目标后追溯重罚旧步骤。
- **改票：T02 #39。** 增加权威来源分流、user_explicit/verifier 可单独硬门而 inferred 不可、版本 replaced 不追溯、tamper 快照与重评保留旧 assessment；并补“无 criteria”而不只是“无 GoalSpec”。

### H4 — T04 的验收允许被禁止的 Beta 降级，且独立 trial 公式未锁死（A/F）

- [评价设计 §2.4](../design/agent-process-evaluation-design.md#L208-L209) 禁止只用 S/M 的 Beta；[评价设计 §7](../design/agent-process-evaluation-design.md#L315) 与 [spec-37](../../.ticket-review/spec-37.md#L90) 要求每个 memoryVersion 对 supported / misled_memory_defect / neutral / unknown 四类做 `Dirichlet(α0+(counts))`、`memoryValue=E[P(supported)]`、`confidence=LCB_supported`（95% 下分位）、`n_eff`、晋升双门槛。
- [ticket-41 正文 L7](../../.ticket-review/ticket-41.md#L7) 写了四类 Dirichlet，但 [验收 L12](../../.ticket-review/ticket-41.md#L12) 又写成“Dirichlet/Beta 后验值、LCB、n_eff … 可复算”。这会让只做二项 Beta 的实现合法过验，正是设计禁止的降级。
- **改票：T04 #41。** 删除含糊的“Dirichlet/Beta”，固定四类 Dirichlet、α0=(1,1,1,1)、记忆价值/置信/晋升与降级阈值分别验收；若要保留 Beta，只能明确它不是四类后验的替代。

### H5 — 因果契约只写了“不准乱叫”，没写如何计算与哪些字段才可叫 causal（A/D）

- [spec-37](../../.ticket-review/spec-37.md#L88) 强制 τ_inclusion / τ_matched / τ_use 分开，默认报告 inclusion，**with/without 是 inclusion 不是 do(use)**；`counterfactual_runs` 必带 resetOK/replayOK、快照、harness/model/seed、replayFailures、ITT、不重放不可逆动作；在线 hard verification 只能是 `evidential`，不能写 interventional。
- [ticket-41](../../.ticket-review/ticket-41.md#L7) 只泛称“离线/在线因果边界”；[验收 L15](../../.ticket-review/ticket-41.md#L15) 只验“在线不 interventional，counterfactual 仅离线且不用于在线”。[ticket-38](../../.ticket-review/ticket-38.md#L7-L15) 只有评测臂与指标，没有 resetOK/replayOK/配对消融的重放验收。
- 后果：缺少可识别性仍可能写 interventional；oracle 把 with/without card 继续叫 do(use)；或无可恢复快照也产出因果估计。
- **改票：T04 #41（主责）、T01 #38（harness 写 counterfactual_runs 时）。** 增加三种 estimand、ITT/非依从、resetOK/replayOK 等字段与负例：无 reset/不可逆动作/失败重放只能 observational/evidential；在线硬验证不得标 interventional。

### H6 — CAP-14 隐私、保留、导出/导入与 v9→v10 迁移没有完整票主（A/D，覆盖空洞）

- [spec-37](../../.ticket-review/spec-37.md#L106)、[能力设计 §4.1 CAP-14](../design/memory-complete-capability-design.md#L159) 和 [评价设计 §11](../design/agent-process-evaluation-design.md#L385-L397) 要求：secret/PII 入域 block/redact/audit；TTL 不得晚于 source evidence；forget 与 deleteTask 级联；导出 v2 白名单、派生不导、导入校验 provenance/version、拒绝或升级旧导入；全部新表 v10 迁移且旧 v9 不损。
- [ticket-45](../../.ticket-review/ticket-45.md#L7-L14) 覆盖纠正/遗忘/删除/导出白名单，[ticket-40](../../.ticket-review/ticket-40.md#L14) 仅要求 sensitivity/retention 适用；没有任何票要求 PII/secret 扫描与阻断、TTL 到期执行、导入 round-trip/拒绝、旧 v9→v10 整库升级与非损回归。
- 后果：P0 CAP-14 可以“删除级联通过”但入域秘密已进库、评价数据比源证据活得久、导出不能安全恢复。
- **改票：T08 #45（补隐私/TTL/export-import），T03 #40（新记录入域过滤/保留），T01 #38 或单独迁移票（全量 v9→v10 兼容性）。** 如 T08 容量过大，应拆出 CAP-14 专票而不是继续塞在“纠正/遗忘”票。

## 2. 中风险问题

### M1 — `inference_costs` 不是全局成本账本（A/D）

- [spec-37](../../.ticket-review/spec-37.md#L104) 要求所有后台/工具/评价/Decision Model 调用写 `inference_costs`，无 usage→unknown，总成本分项互斥。
- 只有 [ticket-46](../../.ticket-review/ticket-46.md#L7) 明说 Decision Model 调用记该表；T02 的 eval_jobs 只有 budget_tokens/used_tokens，T05 的 reflect/反思只有预算，T15 只报 token/cost 指标；没人验收评价、反思、embedding/rerank 的记账和互斥。
- **改票：T02 #39、T05 #42、T09 #46、T15 #52。** 统一一笔写入合同（用途、provider/model、input/output/total nullable、latency、outcome/error、task/turn/recall/trace）；验收无 usage 不填 0、solver 已含 card 不重复计、失败/跳过单列。

### M2 — satisfied-by-text 的 blocker 图有缺边，P1 可越过未完成 P0 开工（E）

以下为从 JSON `blockedBy.nodes` 读出的直接边与实际依赖的比较：

| 票 | 文案实际依赖 | 当前 blockedBy | 问题 |
|---|---|---|---|
| T11 #48 | 世界实验运行命令并经 HostVerificationService，结果回流 verification/credit | #47 T10、#43 T06 | **缺 #44 T07**；没有验证服务/`verification_runs` 无法实现“运行并回流验证” |
| T14 #51 | 控制面纠正/忘掉/暂停/回滚并接真实 API | #49 T12、#43 T06、#50 T13 | **缺 #45 T08**；正常纠正/遗忘/删除请求的 API 与级联不在上游闭包 |
| T15 #52 | measure human_touch/correction/rollback、UI/控制面与自动降档落地 | #49、#50、#39、#41、#43 | **缺 #45 T08 与 #51 T14**；可在 UI/纠正路径未实现时宣称 growth 通过 |
| T16 #53 | 自述“P0 完成后”的 P1 | 仅 #51 T14 | T14 的闭包含 T07，但 **不含 #45 T08 与 #52 T15**；CAP-14 与 CAP-12 未完成也能开 P1，与“P0 完成后”矛盾 |

另外两处不是简单加边，而是需先定义接口/顺序：

- **T06 #43 ↔ T07 #44：** T06 的验收要求“一次/多次独立验证→正确 provisional/established 迁移”，但验证实现归 T07，且 T07 现被 T06 blocked。请二选一：在 T06 定义并测试可注入的 verification-evidence seam（真服务留 T07），或把真实验证驱动的状态迁移验收移到 T07，避免循环依赖或伪造完成。
- **T10 #47 与 T12 #49：** T10 要验“预测结算触发 page refresh”，但世界预测归 T12 且 T12 经 T11 依赖 T10。应只要求 T10 接住已定义的 `prediction_settled` 事件/写入 refresh job，真实端到端验收放 T12，或在 T10 文案降为契约夹具，避免把未来功能写成现票 AC。
- **全局外部前置：** spec 把统一记忆信封（另票）列为输入前置；本 16 票的 blockedBy 没有任何信封票。如果该外部票仍未完成，应补到 T03/T16（至少所有消费 envelope 的票）的阻塞边中；若已完成，请在发布时写明编号/状态。

### M3 — T11 把“同权威冲突”写成一律按最近指令，漏了并列偏好分支（B/F）

- [评价设计 §6 表](../design/agent-process-evaluation-design.md#L301)：规范冲突的未解决规则是“同一权威仍冲突→最近明确指令胜出并保留历史；**并列偏好保留两者并标冲突**；不问用户”。
- [ticket-48 L7](../../.ticket-review/ticket-48.md#L7) 只写“同权威冲突按最近明确指令保留历史”，[L12-L13](../../.ticket-review/ticket-48.md#L12-L13) 又宣称五类表全部可复算。该口径会把两条同等有效的偏好错判为较新者胜出，不是原设计。
- **改票：T11 #48。** 明确区分“明确指令可覆盖旧承诺”与“并列偏好必须并存/标冲突”，加夹具；并指定 experiment 生成是 T11 执行、T12 只提供不确定×价值信号，避免两票重复建 `world_experiments`。

### M4 — T02 的范围验收不足以锁住强制进度数学（A/D）

[ticket-39 L7-L13](../../.ticket-review/ticket-39.md#L7-L13) 只验了一个区间样例与 unknown/required，以下均未写进验收：

- `ε=max(ε_floor,z·SE_pair)`、SE_pair 需同 assessor/rubric 复评或 bootstrap、N=1 无 SE→unknown、序贯 α 控制；
- stalled 必须 coverage≥θ 且 coverage 取前后两态最小值；仅 coverage 不足就必须 unknown；
- 只有全测/预注册点估计才报点 P；coverage 完整且 P0<1 才报 `progressRatio`；
- `infoGain` 只能在预注册假设集 H 上、高 IG 不单独发正信用；horizon k 预注册、不得事后把负 Δ 改判探索正；
- 换 GoalSpec/权重/checker/rubric/judge 不得混算 ΔP，只能 `methodChange:true` 同版重算。

**改票：T02 #39。** 把这些列为可执行测试/字段，不只引用“按 Spec 强制数学”。

### M5 — T03 的 MemoryRecord 字段清单缺可追溯键（A/B/D）

[ticket-40 L7](../../.ticket-review/ticket-40.md#L7) 枚举了多数字段，但没有 `episodeRef`、`goalSpecRef`、`normativePriority` 的保存/验收；这些是 [能力设计 §2.1](../design/memory-complete-capability-design.md#L33-L55) 和 spec 对象模型的必填溯源/规范字段。没有它们，T14 “为什么记得”无法沿 decision trace 回到 episode/goal，pinned 的规范优先级也缺少落点。**改票：T03 #40**（补字段、版本分拆/旧引用解析、null/unknown 语义）。

### M6 — T09 的 Decision Model 校准验收不完整，且 raw/calibrated 之外的统计门未锁住（A/D）

[ticket-46 L7,L11-L15](../../.ticket-review/ticket-46.md#L7) 方向正确（未校准不 gate、分桶、proper score/ECE 诊断、被干预排除），但验收只写“分桶/隔离/失效规则测试通过”，未要求：

- 按输出类型选 proper score（二值 Brier/BSS、多类 Brier/log-loss、序数 MAE/Ordinal Brier/覆盖、连续 MAE/RMSE/CRPS）；
- ECE 只能是诊断，同时报可靠性图、各箱 n、task/repo 聚类 CI，不能单独作门；
- calibration_state 的 n/nTasks/nEff、fit/calibration/heldout 隔离、模型/题目/生成器/rubric/type/scope 分桶与样本不足不 gate；
- `decision_runs` 的 stateHash、inputHash 成功缓存、fallbackUsed、error/outcome 与 raw/calibrated 双存；资格门槛必须在 R0 冻结数值前保持 not gate。

**改票：T09 #46。** 将上述落成验收与夹具，并把同票的 inference_costs 写入抽成 M1 的共用合同。

### M7 — 规范 API 名与 CAP 验收映射缺失（A/D）

- [spec-37](../../.ticket-review/spec-37.md#L99) 要求每个 CAP 有 `AC-<CAP>-N1..N5`（CAP-13/14 另 N6），且验收记录给 capability→test-run→evidence；16 票的 AC 全是普通 checkbox，没有一张声明 CAP 编号/证据映射。
- 规范名 `memory_list_entities`、`listConflictCases`、`getLearningFeed/getMemoryDetail/getRecallReceipt/applyMemoryControl`、`runLearningLoopEval` 在 [能力设计 §4.2](../design/memory-complete-capability-design.md#L163) 给出，但 T11/T14/T15/T01 的票面只写泛称（如“公共读取 API”）。T10 写了 observation/page API、T04 写了 receipt 可读回，较好。
- **改票：T11 #48、T14 #51、T15 #52、T01 #38；所有票发布时加 AC-CAP 映射。** 能力合同不以未命名别名验收；若确需新增 `getTaskEvaluation` 等，应说明它是公共契约扩展并保留规范名。

### M8 — 三处会改变行为边界的措辞需澄清（A/F）

1. **[T13 #50 L14](../../.ticket-review/ticket-50.md#L14)**：“验证/复用成功才 established+modelInvocable”可被读成一次验证即可同时升级并调用，和单次验证最多 provisional、独立验证/复用后才是 established 冲突。改为“单次最多 provisional；**多次独立验证/复用成功**→established；established **且**通过独立验证/复用 gate 才 modelInvocable”。
2. **[T06 #43 L7/L13](../../.ticket-review/ticket-43.md#L7)**：“ClarificationGate 可选、默认关闭”与 `neverAsk` 关系不清，可能暗示第二个默认开/关开关。应写死：默认 `neverAsk=true` 无任何问题；仅 owner/admin 主动置 `neverAsk=false` 才启用该极端 gate，无独立默认打开的开关；每 taskTree 共享计数、可逆路径不阻塞、无 UI 不裸问。
3. **[T06 #43](../../.ticket-review/ticket-43.md#L11-L12) 与 [T41 #41](../../.ticket-review/ticket-41.md#L13)**：票面仅泛说 soft/judge-only 只 provisional 弱更新，未明确“不得 believe/晋升为 established”。把“judge-only outcome 不得提升 established，不得作硬 veto/硬成功；inferred criteria 不可 hard gate”写入 T06/T04 验收。

## 3. 逐票审查结论（覆盖 16 张全部）

| 票 | 结论 | 必须处理 / 保留理由 |
|---|---|---|
| **T01 #38** | 小修 | Harness 七臂、聚类、ITT、对抗夹具、不写在线都对齐；补离线 counterfactual 重放字段/resetOK 验收（H5）、全局成本/CAP 映射或单独迁移归属。 |
| **T02 #39** | **必修** | H2 策略价值整层缺失；H3 GoalSpec 权威/版本/篡改；M4 强制数学验收；M1 成本账本；接口名/AC 映射。 |
| **T03 #40** | 小修 | durability 与 recordKind 方向正确；补 episodeRef/goalSpecRef/normativePriority 等字段（M5）、统一上下文入域与保留/PII（H6）；阈值只有 R0 可冻结。 |
| **T04 #41** | **必修** | 三轴/信用/分母方向大体正确；H4 “Dirichlet/Beta”必须改；H5 τ 与反事实契约缺失；补回执 renderedChars/budgetChars/policyVersion/step/surface 等字段验收与每次 run 的版本。 |
| **T05 #42** | 通过 | ReflectionReport 字段、触发、只读 citations/uncertainty/budget、降级链、自证隔离和对 memory_reflect 的“不可信历史”标注均与能力设计 §4.1 CAP-02/03 相符；仅随 M1 补成本记账。 |
| **T06 #43** | 中修 | 零审批/provisional/pinned/policy engine 方向正确；H1 接 autonomyScale；M8 gate 开关与 soft 上限；与 T07 的验证接口/顺序先定；不要求新的人工审批。 |
| **T07 #44** | 基本通过 | Host 合同、无服务不 spawn/不伪 verified、单次 provisional、失效级联均对齐；只处理与 T06 的验证证据 seam 和下游缺边，不改其安全边界。 |
| **T08 #45** | **必修** | 更正/遗忘/级联删除写得清楚；H6 缺 PII/secret、TTL、export/import v2；规范还存在 `memory_forget` 仅用户/host 与模型 request 的边界，票面正确。 |
| **T09 #46** | 中修 | 可插拔/封闭判断/未校准不 gate/外部推理门控正确；M6 校准验收不足；M1 `inference_costs` 不应仅此票；模型/端点不写死作为 R0 可替换项可保留。 |
| **T10 #47** | 通过（有接口注意） | observations/pages 仅派生、原始 evidence 去重只展示、纯 DB 读取、用户编辑优先与后台 job 不阻塞均对齐；预测结算触发的跨票顺序按 M2 明确，避免提前假验。 |
| **T11 #48** | 中修 | 五类冲突/不回线性总分/时间保留/实验预算方向对；M3 同权威并列偏好分支遗漏；缺 #44 依赖、规范 API 名与实验归属。 |
| **T12 #49** | 小修 | 预测预注册/结算/Brier/ECE/校准资格/污染排除/top3、2400 字优先级/状态卡/memory_meta 均来自未废止 V2，不是超范围要求；补 H1 注入额度、与 T11 共享实验合同、成本。 |
| **T13 #50** | 小修 | 主代理/本地子代理、trustTier、draft/provisional 不可调用、宿主 provider+invalidate、自动吊销与合并方向正确；M8 单次 vs 多次验证的验收措辞必须改实。 |
| **T14 #51** | 小修 | 五视图白名单、两次点击、MemoryExplanation 取历史不取自由文本、候选噪声只聚合均对齐；补 #45 blocker、规范 API 名与 CAP13/14 N6 证据。 |
| **T15 #52** | **必修** | Growth 臂/Go 不做 OR 放宽/≥3 窗口/统计/自动降档都重要；H1 未接运行时权限额度，M2 依赖缺 #45/#51，M1 缺成本账本；“不达门不得标通过或宣称越用越聪明”的标注正确保留。 |
| **T16 #53** | 修改 blocker | P1 团队 ACL/撤销/跨空间复制 originRef、MediaRef 权限继承/不复制大二进制、Markdown/metrics/webhooks/CLI/Viewer 与 unknown 约束均有覆盖；必须先等所有 P0（含 #45、#52）完成，而不是只等 #51。 |

## 4. 建议的最小修票顺序

1. **先修主责验收：** T02 #39、T04 #41、T15 #52、T08 #45；不改这四张，开工后会产生无法由后续票补救的错误数据模型/指标语义。
2. **同步修接口与范围：** T01 #38（因果 harness/成本/迁移相关）、T06 #43（运行时自主性、gate 与验证 seam）、T12 #49（注入额度）、T07 #44（验证证据接缝）、T04（如拆接口则在 T07 落迁移验收）。
3. **再修图：** T11 #48 加 #44；T14 #51 加 #45；T15 #52 加 #45、#51；T16 #53 加 #45、#52（以及 T15 已含链式依赖）。对外部统一信封前置补边或标明已完成编号。
4. **文字/契约卫生：** T11 并列偏好、T13 多次验证、T10/T12 实验/事件归属、T09 校准字段、规范 API 名与全部票 AC-CAP 映射。

## 5. 只读声明

本次没有修改任何 ticket、设计文档、spec 或源代码；只新增本审查文档。以上 blocker 观察来自 `.ticket-review/ticket-*.json` 的 `blockedBy.nodes`，不把 GitHub 当前远程状态当作已核实。
