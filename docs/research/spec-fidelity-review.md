# Spec 保真性审查：`.spec-current.md` 对设计规范

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 日期：2026-12-22
- 审查对象：`.spec-current.md`（忽略末尾 145–146 行 shell prompt；仍保留正文 106 行 `NaN`）。
- 规范优先级按 ADR-0013 L15：ADR-0013 → 规范基线 → 评价设计（修订版）→ 完整能力设计（修订版）→ ADR-0012/V2 未冲突部分 → ADR-0011/目标设计未冲突部分；`GLOSSARY.md` 作术语校验。
- 仅新增本文件，未修改 spec、设计文档或代码。
- 严重度：**阻断**＝本身损坏或会系统性写错安全/统计合同；**高**＝设计中的强制条件在 spec 中不可执行或与高优先级条款冲突；**中**＝字段/验收/命名层次漏项；**低**＝文字可再收紧。

## 结论

正文覆盖了主干方向（零提问、不能把曝光当使用、区间进度、独立 trial、只离线因果、CAP 合同、结构默认），但**不能按现状直接作为 ready-for-agent 实现合同**：有一处正文损坏（`NaN`），另有若干会把实现带到错误方向的漏项/冲突，集中在 GoalSpec 进度、预测注入资格、后验晋升阈值、信用公式、冲突裁决表、ClarificationGate、反思报告、API/验收编号和记录 schema。下列 Top 10 应先修，再改状态。

## Top 10（按影响排序）

| # | 严重度/类别 | spec 位置 | 问题与规范证据 | 精确修法 |
|---|---|---|---|---|
| 1 | **阻断** / D | L106 | `Testing Decisions` 下只有一个字面量 `NaN`，整节损坏。 | 删除 `NaN`，恢复完整 Testing Decisions 第一节；若为原文导出残留，重新从源 issue 生成正文。 |
| 2 | **阻断** / B、C、E | L81 | 进度合同缺关键数学规则：未给判据必须 `c_i∈[l_i,u_i]⊆[0,1]`、未知 `[0,1]`，**不得删除或重归一化**；仅全测/预注册点估计才报点 P；`advanced⇔L>+ε`、`regressed⇔U<−ε`、`stalled` 还须 `[L,U]⊆[−ε,+ε]` 且 `coverage≥θ`；换 GoalSpec/权重/checker/judge 版本不得混算 ΔP，须新版重算并标 `methodChange:true`。设计证据：评价设计 L49–59、L79–96；ADR-0013 L17。 | 在 L81 后补上述公式/边界及“未知不填 0、不重归一化；跨版本不混算”；将 `ε_t` 写为 `max(ε_floor, z_(1−α_t)·SE_pair(ΔP_t))`，注明 `N=1` 无 SE→unknown、按顺序控制 α。 |
| 3 | **阻断** / B | L87–L91、L101 | 完全没有预测生命周期合同。设计仍有效（ADR-0012 L23、V2 L204–210）：预测生成须预注册 `rawProbability`/`calibratedProbability`/`resolutionRule`/resolver/deadline/scope，事后不可改；每个 outcome/verification 自动结算，写 `outcome/observed_true`（不得写 `confirmed`）与 Brier；**注入资格 = 校准合格（最小样本+ECE 上限+优于基率）**，过期/不合格/suspended 不注入；受预测影响的结果不作干净校准（盲化/holdout 或 unscorable）；预测永远是预测，不是 active 事实。 | 在 L89 后新增“预测/元记忆”段，逐字带入 ADR-0012 L23 的 gate 与 V2 L204–210 的结算/污染保护；同步在 L91 触发器中补“预测到期/结算”，不要只写“预测反驳”。 |
| 4 | **高** / B、C | L86、L92 | 后验与晋升/降级判定条件被压扁：写“Dirichlet/Beta 后验”，未规定四类 `Dir(α0+counts)`、`α0=(1,1,1,1)`，也未写 `memoryValue=E[P(supported)]`、`confidence=LCB_supported(95%)`、晋升须 `n_eff≥最小独立任务数` 且 `LCB_supported≥τ`、降级看 `P(misled_memory_defect)` 后验下界、`n=1` 不自动晋升；还漏 `n_eff=(Σd)^2/Σd^2` 与 trial 权重/独立性折扣。设计证据：评价设计 L208–210、L314–318；ADR-0013 L21。 | L86 改为“每个 memoryVersion 的四类 Dirichlet 后验……”，删掉含糊的 Beta 选项；L92 补充与 L86 相同的 `n_eff/LCB/τ` 判定和降级后验下界，并写“soft/judge-only outcome 只可 provisional 级弱更新，不得升级 established”。 |
| 5 | **高** / B、D | L26、L88、L99 | 两处信用口径不一致且公式不全。L26 写“只有确认过的使用+结果才产生 memory_credit”，但高优先级评价设计允许**无可观测 use 的 interventional supported**（L156–164、L311–317），也允许 applied/cited+verified_true+独立验证正向的 evidential supported；缺失“仅 exposure、仅 memory_get、neutral/unknown/costFlag 不给正负”。L88 漏 `credit=clip(y(o)·share·independence,−1,+1)`、`y(o)` 定义（主结果 +1/high-confidence memory-defect misled −1/其余 0）、`independence` 的 `(0,1]` 预注册独立性与去重，以及 `shared-credit` 标记。 | L26 删“确认过的使用”限定，改为“只有 supported（evidential/interventional）或高置信 memory-defect misled 且 cause∈{false,outdated,overgeneralized} 产生 memory_credit；其余 0”；L88 逐项补 L317 的 ①–④、`y(o)`、clip 与无锚点/无授权→0。 |
| 6 | **高** / B、D | L96、L90 | 只写了“冲突类型化裁决……写 ConflictCase”，**没有五类裁决顺序**，实现者极易退回线性总分；`ConflictCase` 虽被要求写入，却不在 L90 新表清单，也未给字段/唯一写入者。设计证据：评价设计 L297–307（规范/事实/程序/时间/价值五表）；能力设计 L147、L187；`ConflictCase` 字段在评价设计 L307。 | 将评价设计 L299–305 五表或“以评价设计 §6 五表为唯一裁决表，禁止全局线性排序”明确写入 L96；在 L90 加 `conflict_cases` 记录并列出 §307 字段（id/scope/type/claimRefs/evidenceRefs/authorityClasses/relation/outcome/policyVersion/resolution/residualRisk/experimentRef/createdAt），由 policy engine 唯一写。 |
| 7 | **高** / B、E | L96 | ClarificationGate 只有触发摘要，缺可执行合同：可问的是**当前用户明确规范偏好/指令或 host policy**冲突的高置信结论且无安全默认（spec 漏“指令”）；必须记录 `ClarificationGate`（id/taskTreeId/actionRef/actionReversibility/actionImpact/claimVersionRef/conflictRefs/triggerCode/questionText/anchorText/channel/askedAt/expiresAt/defaultAction/response/resolution/policyVersion，另 recipient/blocking/answerEffect/neverAskConfigRef）；`neverAsk` 是 owner/admin 持久化 Config、默认 true；每 taskTree（子代理共享、后台按根任务）≤1；`yes` 对规范偏好可确认，`no` 阻断并触发修订，`unknown/超时/关闭` 不确认且 `skip_irreversible`；无宿主 UI 不发裸问句。证据：评价设计 L282–295。 | 在 L96 补“只用于……明确指令/偏好或 host policy……无安全默认可走”，追加上述 ClarificationGate 字段/响应状态机/Config 规则，并写“事实类冲突永不进入”；在 L90 加 ClarificationGate/审计表（设计迁移清单也漏，应明确 hereby 纳入）。 |
| 8 | **高** / B、D | L91 | ReflectionReport 字段缺 V2/ADR-0012 仍有效的大量输出：`whatHappened`、`expectedVsActual`、`memoryEffect`、`claimCandidates/ruleCandidates/hypothesisCandidates/predictionCandidates`（各带 evidenceRefs/validation/scope/expiresAt）、`conflicts/supersedeSuggestions`、`openQuestions`；触发还漏“子代理本地结束、预测到期/结算、启动恢复、过期/stale”，只写预测反驳过窄。证据：ADR-0012 L19；V2 L99–109、L119–135、L139–142；评价设计 L258。 | L91 改为“ReflectionReport 必需字段=ADR-0012 L19 + V2 L123–128”；触发器逐项补全 aligned with 评价设计 L258；“预测反驳”改“预测到期/结算/被反驳”；明确反思只提案、schema/secret/scope/去重由确定性代码完成、候选必须引用原始 evidence/verification。 |
| 9 | **高** / B、D | L95、L111、L120、L131 | 合同/验收面不全：设计 L163 明确以这些名字为契约，不得另造同义工具，spec 全未列出 `memory_list_observations(scope?)`、`memory_get_observation(id)`、`memory_search({asOf,timeRange,entities})`、`memory_list_entities`、`listConflictCases(scope?)`、`runLearningLoopEval()`（仅离线）、`getLearningFeed()`、`getMemoryDetail()`、`getRecallReceipt(id)`、`applyMemoryControl({pause,scope,ttl,neverAsk})`、`memory_page(...)`、`ctx.copilotMemory.reflect()`、`MemoryDecisionModel.judge`。另 L95 写 `AC-<CAP>-N1..N5`，设计 L164 对 CAP-13/14 还要 `N6` UX/隐私；L95 的 P1 只提团队 ACL/多模态，漏 CAP-17 可携带/运维；L95“CAP-01..17 实现”又与 L131 多模态仅设计矛盾。 | L95 插入设计 L163 的完整 API 名称清单并写“签名为准，不得另创同义工具”；验收改 `AC-<CAP>-N1..N6`（CAP-13/14 含 N6）；补 CAP-17 及其 P1 边界；用一句明确 P1 是“实现”还是“仅设计”，并与 L131 对齐。 |
| 10 | **高** / B、D | L90 | 记录清单不是可运行 schema 清单：漏 `eval_jobs`（评价设计 L259 明确要求 job_key/kind/task_id/session_id/turn/priority/input_hash/payload/status/attempts/max_attempts/next_attempt_at/lease_until/budget_tokens/used_tokens/error_code，及每 kind 并发上限/退避/lease/预算；否则 L91 的“后台有界、幂等”无落点）；漏 `ConflictCase`/ClarificationGate；并漏关键字段：MemoryRecord 的 `episodeRef/goalSpecRef`、evidenceRefs 的 relation+independenceKey、confidenceInterval 的 low/high/n/method、provenance 的 actor/generatorVersion/policyVersion/createdAt/supersedes/mergedFrom；`counterfactual_runs` 的 targetMemoryVersion/checkpointRef/harnessVersion/policyConfigHash/seed/replicates/outcomeDiff/ci/writeFrozen；`task_outcomes.outcomeClass` 全枚举；`recall_events` 的 score/recordKind/renderedChars/budgetChars；`decision_runs` 的 stateHash/questionKey/type、raw 与 calibrated 分存。 | L90 增列 `eval_jobs`、`ConflictCase`、`ClarificationGate`（并纳入 export v2/删除/保留），其余字段以“按评价设计 L224–244、L250–259、L396 与能力设计 L34–50 为必填，本行省略不得视为可选”声明并补上行为关键字段；不要将所有新表都笼统压成“sensitivity/retention 三列”（见 M3）。 |

## 其余具体差异

### A. 新增/越出设计

- **A1（中）SystemOne“优先”无规范依据** — spec L94 写“优先 SiliconFlow SystemOne”。ADR-0013 L24、评价设计 L214 只说可插拔候选；调研 `decision-models-systemone.md` L67、L70、L80–82 明确 Kev-4b/SemIf 待评测选择、Hindsight/自托管/其他可替换。**修法**：删“优先”，改为“首版实现 SiliconFlow SystemOne 适配器；模型/端点由 R0 评测选择，不得写死；保留 Hindsight `hs-decide-1-flash` 式适配器/其他后端，接口仅为实验性”。

### B. 规范有、spec 漏或不可执行

- **B1（高）GoalSpec 防作弊/权威合同缺失** — L81 只写 `goalAuthority` 与 `无 criteria→unknown`，漏：`inferred:true` 恒标且不得单独驱动 misled/永久降级/自动 active；required checks 的测试/阈值/checker 在开始快照，agent 改测试/评价器产生 `tamper_flag` 并按原检查重评；记录 checkerVersion/权重/sourceRefs；agent 自提目标变更只是 proposed，不得改 active criteria；冲突目标按逐判据向量报告，不得强行平均（评价设计 L41–45、L226）。**修法**：L81 增加这些原句，并要求 `goal_specs` 落 checkerVersion/inferredFields/status/sourceRefs。
- **B2（中）进度派生量不完整** — L81 仅说“infoGain/horizon 有预注册定义”，漏 `progressRatio=(P_T−P_0)/(1−P_0)` 仅在 coverage 完整且 P0<1；`stalled` coverage=`min(coverage_{t−1},coverage_t)` 且需 `coverage≥θ`；infoGain 仅来自预注册假设集、无测度 unknown、高 IG 不单独发正信用；horizon 需预注册 k/事件时间模型，不能因后来成功把当时负 Δ 改判探索正（评价设计 L84–96）。**修法**：在 L81 逐项写入公式与禁止项。
- **B3（高）后验与晋升证据边界见 Top 4；另有**：`memory_credit` 是 posterior 唯一输入，soft/judge-only 只 provisional 级弱更新不得升 established（评价设计 L318）；`n=1` 不自动高价值**/晋升**（L209、L314）。**修法**：同步加入 L86/L92，不能只写“n=1 不显著”。
- **B4（中）autonomyScale 公式缺失** — L87 仅写“autonomyScale 缩放自动晋升/预测注入额度”，漏 `autonomyScale=clamp(min(1,(LCB−τLow)/(τHigh−τLow))·(1−harmRate)·freezeFactor,0,1)`，按 scope/来源最近独立 trial 窗口算，阈值/窗口 R0 冻结、连续低于门槛自动降档/暂停、全局 pause 兜底、`harmfulRecursionRate`/rollback/校准漂移。**修法**：把 ADR-0013 L26 与评价设计 L316 的公式/窗口原文补入 L87。
- **B5（中）技能 CAP-09 合同只被点名** — 缺 `trustTier: draft|provisional|established` 的状态语义（draft 不可见、provisional 仅影子、只 established 且独立验证/复用才 `modelInvocable:true`）、自动发布须走宿主 provider 写 `SKILL.md`、失效/降级/负信用→`suspend/revoke` + `control.invalidate()`、受控模板/受限语法、合并/容量上限、审计 `auto_published/auto_revoked/merged`（能力设计 L127、L153；ADR-0012 L24）。**修法**：在 L92 或 L95 后新增“CAP-09 技能状态机”小段。
- **B6（中）召回卡权威标注与回执字段缺失** — L93 只列 id@version/rank/region/tokens/queryHash/policyVersion；设计要求 `recall_events.injected` 含 logicalId/versionId/recordKind/rank/score/tokens/region、`renderedChars/budgetChars`，只记实际渲染（截断不算）、query 不存原文；`message source` 带 recallEventId；**召回卡须区分“不可信历史资料”与“当前 scope 生效规范承诺（带 authorityClass）”；不得把全部记忆都写成不可信数据**（评价设计 L232–234；能力设计 L151、L126）。**修法**：L93 补这些字段和标注原句，并要求查询输入仅落 hash。
- **B7（中）五视图验收合同缺项** — L97 仅列视图名，漏设计 L172–183 的强制内容：Learning feed 只显示持久记录白名单事件（admitted/tier_changed/superseded/merged/demoted/retired/user_corrected/forgotten），不显示候选状态；Card 最低字段 `title/claim, contextSummary, scope, applicability, evidenceTier, governanceStatus, validity, lastOutcome{label,method,confidence}, tokenCost, versionId, actions`；详情含 evidence→candidate→policy→revision 的 decision trace/use-credit/方法/冲突/version diff/什么会推翻它；回执须显示为何选中、哪些被读/引用/采用、结果与方法；**两次点击内回答“为什么记得、依据、适用范围、结果、版本”；两次交互内纠正/忘掉/暂停；视图映射实际记录而非独立字符串**；`MemoryExplanation` 必须由决策历史生成带 refs/版本，不能自由文本；回滚由 owner/admin 写 `rollback` revision（能力设计 L172–183、L205）。**修法**：L97 改为“按能力设计 §5 的必须展示/动作/禁止表与 Card 最低字段实现”，加验收号与两交互断言；L109/L120 增相应测试。
- **B8（中）评测/统计稳健性漏项** — 缺 evaluator failure/timeout/限流按 **ITT** 单列、报 missing rate 与敏感性分析，失败率过门槛则窗口结论 unknown/无效（评价设计 L237、L262、L269）；LLM judge 不得自证，需未改测试/外部验证或不同家族/人审子样本并报 κ/一致性（L268）；序数 proper score 还有 **interval coverage**，ECE 只诊断且须同报 proper score/可靠性图/分箱 n/聚类 CI（L266）；预注册主终点、MDE、样本/功效、最大重复、序贯 α 消耗、FDR/FWER（L269）；`evaluation_runs` status 全枚举、`calibration_state` 全键（含 generator/predicate）与 `decision_runs` raw/calibrated 分存。**修法**：L89 与 L91 后补上述条目，或明确“完整采用评价设计 §5/§3 字段与失败处理，不省略 ITT”。
- **B9（中）增长评测 Go 条件被概括得不足** — L100 漏 `withheld_or_abandoned_rate`；Go 不仅是“伤害/校准/retention 不退化”，还须 harmful_recall/rollback/**safety** 不恶化、Brier/**ECE** 不超、retention/**forward_transfer** 不退、非劣门 δ 预注册、至少一项改善的 **CI 下界>0**（不是 `CI>0`）；少提问≠成功，须与成功/伤害/覆盖联合判；matched_irrelevant 还需**同位置**并记录匹配方法与最大长度差；full_context 同预算；raw_evidence 直检原文；固定 probe 不进训练/调参、judge 盲化臂顺序并报 κ、阳性/阴性对照（评价设计 L343–356、L258）。**修法**：逐项补入 L100，并保留“所有指标按评价设计 L345–356 的唯一分母定义”。
- **B10（中）删除/隐私覆盖自相矛盾** — L73 与 L101 要求所有新表/派生视图覆盖删除/保留/导出；L122 却只列 `forget 级联至 attributions/credit/calibration/pages/observations`。设计还要求 delete task/session 清 progress/step/trajectory/reflection/counterfactual 与 evidence 摘要、源删→派生 stale、`sensitivity/retention` 保护含内容列、secret/PII ingestion block/redact+audit、审计只留数字（评价设计 L250–252、L396–397；能力设计 L159）。`recall_events`/`memory_use`/`ConflictCase`/`ClarificationGate`/`reflection_episodes` 也引用 memory/version，若保留为“数字审计”须定义最小去标识化字段。**修法**：L122 测试改为“按表逐项断言”；在 L90/L101 明列任务/会话删除与 memory forget 的范围，补 secret/PII 与“数字审计白名单”；要求删除零残留以白名单为限。
- **B11（低）验证失效/结果枚举不完整** — L98 有 Host 合同但未写 `workspaceFingerprint/commit/hostServiceVersion` 变化使 `verification_runs` 失效并级联 suspend/revoke 规则/技能（评价设计 L244、L370；V2 L158、L218）；L90/L101 未列 `task_outcomes.outcomeClass=verified_success|completed_unverified|failed|cancelled|corrected|timeout`，只写 `completed_unverified`（评价设计 L231；V2 L88）。**修法**：L92/L98 加“验证只绑定指纹/commit，指纹变化→失效/再验证/技能吊销”；L101 加 outcomeClass 全枚举。

### C. Harden / soften

- **C1（高）`Dirichlet/Beta` 二选一软化了规定** — 评价设计 L315 要求对每个 memoryVersion 的独立 trial 按四类建 **Dirichlet** 后验且为统一公式；spec L86 的“Dirichlet/Beta”允许按只有 S/M 的 Beta 实现，正是规范基线 L24 禁止的旧口径。**修法**：删 `/Beta`，逐字引入 L315 公式/signals。
- **C2（中）每表必有 sensitivity/retention 被硬化** — 设计只要求含原文/摘录的列或所有含内容列有 sensitivity 并受 retention 约束（评价设计 L250、L396），不是每张表都要两个物理列；相反每表须有 `scope_type/scope_id`（spec 只写 `scope`，未要求拆分）和 `task_id/created_at`。**修法**：L90 改为“每表 id、scope_type、scope_id、task_id、created_at、created_by 等统一不变量；含内容列标 sensitivity + retention；导出 v2 按 L396 白名单”。
- **C3（中）Go 安全/回滚/校准要求被压成“伤害/校准/retention 不退化”** — 见 B9；这是把可强制检查的 rollback/safety/Brier/ECE 硬门软化成泛词。**修法**：L100 写回设计 L343 的完整硬门。
- **C4（中）“用户明确低风险陈述是强证据”口径不清** — L92 未说明何谓受控低风险、证据档位；V2 L167 写“受控 low-risk→active；其他→provisional”，ADR-0013 L23 又要求事实以可复核证据为准、用户口述是 evidence 不是 oracle。**修法**：改为“用户明确规范偏好是权威；明确事实陈述是 evidence；仅受控 low-risk 直述可按证据阶梯（相应档位）更新，其余不自动提升”，不要笼统“强证据”。

### D. 事实、文字、内部矛盾

- **D1（阻断）L106 `NaN`** — 见 Top 1。
- **D2（高）信用口径冲突** — L26 与 L84/L88 及评价设计 L311–317 冲突，见 Top 5。另 L25 写“在线只允许硬验证/observational”，紧接“因果只用可识别干预”；设计 L181–190 明确硬验证只是 **evidential**、内容真≠因果，在线只能 evidential/observational，因果只能来自离线可识别干预。**修法**：L25/L85 改为“在线只产生硬验证（evidential）或 observational；因果仅来自离线可识别干预（paired ablation/随机化）；在线硬验证不得标 interventional”。
- **D3（高）schema 清单漏 `ConflictCase` 却要求写入** — L96 要写 ConflictCase、L90 清单无它，也无 `eval_jobs`/ClarificationGate；见 Top 6、Top 10。**修法**：把它们加入清单并给记录字段、唯一写入者、存储/导出/删除归属。
- **D4（高）CAP 编号/范围/P1 自相矛盾** — 见 Top 9（`N1..N5` vs `N1..N6`；漏 CAP-17；L95 全做 vs L131 多模态仅设计）。**修法**：统一 P0/P1 交付表：P0=CAP-01..14；P1=CAP-15/16/17 的实现/设计状态分别写清；CAP-13/14 验收含 N6；L131 不写“仅设计”除非 L95 同步标为后续。
- **D5（低）`前后台反事实`文字冲突** — L102“不做……自动执行前后台反事实”可被读成连离线 harness 也不做，与 L85/L100 的离线 counterfactual_runs 矛盾。**修法**：改为“不实现**在线**自动反事实重放/固定 seed API；离线 harness 的 paired ablation 仅在 R0/离线执行，且不作在线晋升/降级证据”。
- **D6（低）“CI>0”** — L100 应写“改善的 **95% CI 下界>0**”，否则不清楚是区间上界还是下界。**修法**：按评价设计 L343 原文替换。

### E. 含糊到会改变含义

- **E1（高）方法边界只有“只按能力边界使用”** — L83 对 MC/TD/GAE/PAV/MemQ/Shapley 只列名字，未写评价设计 L126–132 的禁止项：MC 不能声称实际动作因果；TD/GAE 需可靠 critic、截断终点须 bootstrap/censor；PAV 需 prover 策略 μ、γ=1 且 LLM logit 不得写成功概率/真值；MemQ 只是 provenance DAG 的排序先验、exposure 不得升格信用/降 active；Shapley 仅离线、单条边际≠真实因果、预注册联盟价值。**修法**：把 L126–132 表或一句“严格执行评价设计 §1.5 方法边界，禁止越权声称，未满足条件一律 unknown/null”写入 L83；不要把“按各自条件”留给实现者猜。
- **E2（中）“在线只允许硬验证/observational”与“因果只来自干预”区分不足** — 同 D2；建议显式写“硬验证=evidential，不是 causal”。
- **E3（中）五视图 Learning feed 的“有 context 的 MemoryRecord 变化”范围含糊** — L97 可读成候选状态变化也展示；设计 L182 只允许持久记录白名单事件，`rejected-by-mechanism` 仅聚合，TaskState 无 context 噪声不进学习日志（能力设计 L23、L61、L174–182）。**修法**：改为“只展示持久 MemoryRecord 的下列状态变化……；候选/TaskState/机制拒绝不入 feed；纠正/忘掉/暂停是控制面动作”。
- **E4（中）决策模型校准键写得太窄** — L94 只写“按模型/题型分开校准”，L89 才给出 model/generator/question/rubric/predicate/type/scope 七元组；设计 L216、L240、L267 要求完整键。另 L94 未写输出必须有 `abstain/unknown` 选项和置信、`externalInference`/offScopes 双门控、`inputHash` 缓存**仅成功结果**、`decision_runs` raw 与 calibrated 分开存、失败回退宿主 LLM 必须严格 schema 校验（非 structured output）。**修法**：L94 补“输出={probability|choice|score + abstain/confidence}，calibration key 按 L89 七元组；缓存仅成功；externalInference/offScopes；raw/calibrated 分存；严格 schema 校验”。
- **E5（低）所有 surface 的 receipt 输出层次** — L93 正确照设计说 search/get/reflect 的返回新增 recallEventId/versionId；L120 又要求 auto card/search/get/reflect/page/observation/skill 都“有 receipt 与 version”。建议明确“所有 surface 都写 receipt；所有渲染对象显示 versionId；工具返回字段仅 search/get/reflect 新增 recallEventId，card/message source 带 recallEventId”，避免页/observation/skill 被强加与设计不符的返回字段。

## 逐字段对照摘要（防止漏项）

| spec 行 | 已覆盖 | 仍缺/需修 |
|---|---|---|
| L79 MemoryRecord | logicalId/versionId/recordKind/evidenceTier/governance/validity/pinned/authorityClass 等 | `episodeRef/goalSpecRef`、context 子字段、applicability 子字段、evidenceRefs[{evidenceId,locator,relation,independenceKey}]、confidenceInterval{low,high,n,method}、provenance{actor,generatorVersion,policyVersion,createdAt,supersedes[],mergedFrom[]}；recordKind 映射与“未知/混合类型→候选”未写 |
| L80 版本/权限 | versionId 全引用、pinned、policy engine 唯一写、forget 仅用户/host | `MemoryExplanation` 决定历史、回滚 owner/admin、clarification facts 语义见上 |
| L81–82 Goal/步骤 | 区间公式主形、独立 regression、raw event、环形缓冲禁令 | 见 Top 2、B1、B2；步骤幂等键 `sha256(taskId|goalSpecId|turn|firstSeq|lastSeq|sourceHash|assessorVersion|rubricVersion)`、重评新 assessmentId 旧版保留（评价设计 L74） |
| L83–85 效用/归因/因果 | 三轴、区间差、离线因果、with/without 名称、costFlag | `costNorm=C/B_task`（不截 1、缺失 null/unknown）、G_t 只是 realized return 不是因果、potential shaping Φ 终态=0/仅未塑形 U、strategy_assessments 必带字段（L122）、方法边界表（E1）、`effectEvidence=associational` 只能与 unknown 同用、ITT/重放失败纳入（评价设计 L97、L103–122、L187–190） |
| L86–88 分母/后验/信用 | exposure/trial 区分、四类、cluster bootstrap、n=1、autonomyScale 名、优先分配与 use 权重 | Top 4、Top 5、B4；trial 独立性折扣与 n_eff、无 trial 只报先验、每 trial 是否至少一次 supported、`matching` assignment、`shared-credit`、禁止“仅曝光/仅 get 计正负”的检验覆盖 |
| L89 校准 | proper score 主形、ECE 诊断、隔离、版本失效、排除污染、LLM 不自证 | B8 + `ordinal interval coverage`、可靠性图/分箱 n/CI、κ、ITT/失败率、FDR/FWER/主终点/最大重复 |
| L90–91 schema/反思 | 26 表名单、generic 不变量、ReflectionReport 部分、fail-open/幂等/预算 | Top 6、Top 10、B1/B5/B6/B10/B11、E4；`eval_jobs`、ConflictCase/ClarificationGate；ReflectionReport 全字段、触发全枚举、候选引用 evidence/verification；eps 的 fields 见评价设计 §3 |
| L92–94 晋升/召回/决策 | ladder、单次 provisional、user-scope 不外推、全 surface receipt、read_expanded、cited/applied、decision_runs | B3、B5、B6、B11、E4、C4；`modelInvocable` 仅 established、draft/provisional 状态、skill 发布/吊销；decision model `abstain/unknown`/externalInference/inputHash 仅成功；系统默认模型由 R0 选择 |
| L95–99 能力/零提问/五视图/验证/成本 | CAP 名、neverAsk、每 tree≤1、超时不做不可逆、Host 合同、无 usage 不填 0 | Top 6/7/9、B5–B11、E3；CAP-02/03/04/05/06/09/14 的 API 与合同细节；五视图 Card/MemoryExplanation/2-click；host service cwd 限 scope、并发/结构化失败；inference_costs provider/created_at/solver-token unknown；任务 outcome 枚举 |
| L100–102 增长/迁移 | 七臂名、同 task/repo/commit/model/seed/budget、冻结隔离、≥3 窗口、R0 顺序、non-goal | B9、D5/D6、B8；`withheld_or_abandoned_rate`、safety/rollback/Brier/ECE、CI 下界、matched 同位置/匹配方法/最大差、full_context 同预算、probe 不进调参、judge κ、阳/阴对照；CAP17/P1 边界 |

## 建议的修复顺序

1. 先修 Top 1（删 NaN）；否则 issue 本身不可读、不可验收。
2. 再修 Top 2–7（进度数学、预测、后验/信用、冲突表、ClarificationGate）——这些决定安全与统计正确性，不能靠实现者自行猜。
3. 修 Top 8–10 与 B5–B11（反思、API/验收、schema/字段、技能/召回卡/UX/隐私/评测稳健性）。
4. 最后补 A1、C1–C4、D5–D6、E1–E5 的文字收紧，并把“按设计文档”改为可检查的明确不变量与验收断言。
