# 设计打磨 Round 3：Round 2 未决项的最终验证

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 日期：2026-12-22
- 角色：最终验证（polish-r3-final，只读）
- 范围：只核对指定 Round 2 未决项（N1–N8、C10、F4、F1、P0-4、P0-7、R2-03）在当前工作树是否闭合，以及最新修订是否引入新矛盾。只新增本文件；未修改任何设计文档、ADR、术语表或代码。
- 对照：[Round 2 完整性复审](design-polish-round2-gaps.md)、[Round 2 逐项验证](design-polish-round2-verification.md)；审阅对象为当前工作树的[基线](../design/memory-design-normative-baseline.md)、[ADR-0013](../adr/0013-process-evaluation-zero-question.md)、[评价设计](../design/agent-process-evaluation-design.md)、[能力设计](../design/memory-complete-capability-design.md)、[GLOSSARY](../../GLOSSARY.md) 及被引用的历史文档/调研。[^1]

## 0. 总裁定

**指定的 11 组 Round 2 未决项全部闭合；未发现新的 Critical/结构性阻塞矛盾。** 规范序唯一且自洽；C10 各指标已有公式/分母/窗口口径，matched_irrelevant 匹配与固定探针/对照已写；三轴、pinned、DecisionRun/calibration、HostVerificationService、迁移清单、ClarificationGate 事实分支均已落文。

余下 **4 处重要文字/公式边界残留**（A–D，均为局部改写，不改变主干）与若干 minor，列于 §2；建议在把状态改为“可进入实现”前至少先修 D（最高优先级 ADR 与评价设计对提问触发条件的字面冲突）与 A、B、C。

## 1. 逐项核对

| 项 | 判定 | 当前落点与证据 |
|---|---|---|
| N1/N2 规范优先级与历史文件自相矛盾 | 已闭合 | 基线 L7-12 的顺序（ADR-0013 → 评价 → 能力 → ADR-0012/V2 → ADR-0011/目标）与 ADR-0013 L15 的相对顺序一致；基线 L3 明言是评审基线、不表示已批准/已实现。V2 L3、ADR-0012 L3、ADR-0011 L3、目标设计 L3 全部改为“旧版文件：未被修订且不冲突的条款继续有效，冲突段已被 Superseded”；V2 L3 与 ADR-0011 L8 不再自称“非规范、不作依据”。小余项：ADR-0013 L3 仍写“提议（第 2 轮修订，待确认）”，与基线 L3 的生效口径措辞可对齐（非矛盾）。 |
| C10 指标公式 / matched_irrelevant / 固定探针 | 已闭合 | 评价 L341-352：human_touch_rate（每 100 任务）、correction_rate（每 1000 turn）、harmful_recall_rate、auto_promotion_precision@k、rollback_rate、negative_transfer_rate、retention/forgetting/forward_transfer、withheld_or_abandoned_rate、tamper_rate 均有分子/分母/窗口/预注册口径；L351 规定 matched_irrelevant 等 token/等长/等结构/同位置并记录匹配方法与 max length diff；L349/L352 规定固定 probe 不进训练/调参、judge 盲化与 κ、阳性/阴性对照；Go 条件见 L339。小余项：forward_transfer 仍以“早期表现提升（与同时间 frozen 对比）”表述，缺具体公式/分母；harmful_recall_rate 的“exposure/use 事件数”单位措辞可由“exposure 或 use 事件”明确。 |
| N3 GLOSSARY 旧口径 | 已闭合 | GLOSSARY L36 改为 evidenceTier=provisional 且须 governance=active、validity=current；L45 的召回判定已改为 supported/misled/neutral/unknown，删去 evidenceLevel；L48 明确 wasted 只是 costFlag；L51 新增 Pinned，L49/L50 新增 Decision Model/Learning Log，L44 区分局部 ΔP 与全局 U/V。全表仅在“costFlag”说明中提及 wasted，无旧枚举定义。小余项：L36 括注“需独立结果信用才能升级”窄于 ADR-0013 L16/CAP L102 的“多独立路径/复用成功→established”；新枚举词条（evidenceTier/governance/validity/authorityClass/epistemicStatus/effectLabel/DecisionRun/ConflictCase）未逐条入术语表；L30 仍保留“明确表达或确认”。 |
| N4 离线反事实被放宽为“非唯一在线证据” | 已闭合 | 评价 L186 标题、L190 “不得作为在线自动晋升或降级的证据（唯一证据也不行）”、L236 表约束、L236 字段（含 replayFailures/temperature/toolSandbox/taskSnapshotHash/memorySnapshotHash）统一；L332 验收一致。ADR-0013 L26 保持“只由离线 harness 写入”；决策调研 L74 已改为“未校准只能离线分析/界面建议，不得实际裁剪/过滤/晋升”。小余项：L188 要求 replayOK 记录 modelVersion，但 L236 的 counterfactual_runs 字段行未列 modelVersion（有 harnessVersion）。 |
| N5 因果型归因无 use 锚点 / 全 surface | 已闭合（主干） | 评价 L233 改为“本 turn 任一 surface 实际渲染过的 id@version（auto_card、memory_search/get、reflect、page、skill 等，含首次得到）”；L313 把 U_o 定义为“有 use 锚点 ∪ 被干预直接 targeting 的 memory versions”，给 u(m) 初始映射 0.2/0.5/1、targeted-only 的 share=1、多 coalition 未预注册时 1/n 平均 + 置信降低、无法归因→0。**重要残留**见 §2-A：independence(m,o) 仍无数值/估计定义；targeted-only 与已使用记忆并存或一次干预 targeting 多条时各得 share=1，同一 outcome 的 share 合计可 >1。另有下级文档措辞漂移见 §2-B。 |
| N6 DecisionRun / calibration_state schema | 已闭合 | 评价 L239 新增 `decision_runs`（questionKey/type、model、questionVersion、rubricVersion、probability/choice/score、threshold、abstain、decision、calibrationId、fallbackUsed、tokens、outcome/errorCode、raw 与 calibrated 分开）；L240 重写 `calibration_state`（key 含 model/generator/questionVersion/rubricVersion/predicate/type/scope，split、n/nTasks/nEff、estimator、properScore、baseRate、brier/ece、bins、ci、contaminatedExcluded、window，可重建）；L216/L267 校准隔离规则与 L215 未校准不 gate 一致；不再委托非规范 V2 字段。小余项：L239 缺 endpointVersion/policyVersion（scope/retention 由 L250 统一约束覆盖）；L216 的键写 `{model, questionVersion, rubricVersion, type, scope}`，漏了 L240/L267 的 generator。 |
| N7 CAP 验收 ID / API / P1 团队+多模态 / schema-vs-threshold | 已闭合 | 能力 L163 给出 `AC-<CAP>-N1..N6` 编号约定与“验收记录必须链接 test run/evidence”，L202 要求完成时给 capability→test-run→evidence 映射；§4.2 L162 补 API 名（memory_list_observations/get_observation、asOf/timeRange/entities、listConflictCases、runLearningLoopEval、getLearningFeed/getMemoryDetail/getRecallReceipt/applyMemoryControl）；L165 补团队 `MemorySpace/SpaceMember`（owner|writer|reader、撤销即时、复制需授权、审计）、L167 补多模态 `MediaRef`（大二进制不入 SQLite、权限继承、删除只清引用）；L203 明确 R0 只冻结数值阈值/权重，团队 ACL 与多模态引用是已给出的结构设计，不再称“留待 R0 冻结 schema”；L194/L196/L202 明确未过验收不得称持平/verified。**重要残留**见 §2-C（L197 仍保留“已持平或领先”旧句，CAP 表证据/验收状态仍单列混写）。 |
| N8 pinned / normativePriority 字段 | 已闭合 | 能力 L37-38 在 `MemoryRecord` 加入 `pinned:boolean, normativePriority`；L54 规定只能由用户明确规范表达或 host policy 置位、不被任务成功率/记忆价值/自动降级归档处理、仅用户/host 可撤回；L103 重申；GLOSSARY L51 定义一致。 |
| F4 HostVerificationService 合同 | 已闭合 | 评价 L360-366 给出 `HostVerificationService.run({commandId,cwd,timeoutMs,outputCap,signal}) -> {exitCode,startedAt,endedAt,output,outputHash,workspaceFingerprint,commit,hostServiceVersion}`，commandId 限宿主登记模板、cwd 限 scope、继承沙箱、超时/输出上限/失败结构化、无服务则不产生 verified_success、插件永不自 spawn；L358-359/L366 一致。 |
| F1 迁移清单 | 已闭合 | 评价 L381-394：明示现有仅 18 张基础表、下一迁移 v10、全部新表按组列名（目标/进度、结果/验证、召回/信用、反思/评价/成本、派生缓存、扩展现有）、给出依赖顺序、统一不变量（PK/scope/task/created_at/索引/memoryVersionId/sensitivity+retention）、forget 级联、导出 v2 白名单与旧 import 处理、初始 TTL。小余项：CAP-02 L119/L138 仍写 `reflect_runs`，与评价表/迁移清单的 `reflection_episodes` 命名不一致。 |
| P0-4 wasted/neutral/misled 与真值表 | 已闭合 | 评价 L138-164：三轴分离、wasted 仅 costFlag、无 memory_get≠未使用、neutral 需功效足够的等价检验（报 δ/power/MDE/n，否则 unknown）、misled 的 cause 区分 memory defect 与 usage_issue、associational 只与 effectLabel=unknown 连用（L97）、完整真值表（L156-164）；L234 `recall_attributions.effect` 已补 mde/power/usageCoverage；GLOSSARY L45-48 同步。小余项：L234 的 usageCoverage 未在正文定义缺失时如何置值。 |
| P0-7 反事实字段 / 抗游戏 / 自动降档 | 已闭合 | 评价 L236 `counterfactual_runs` 已含 resetOK、replayFailures、temperature、toolSandbox、taskSnapshotHash、memorySnapshotHash、outcomeDiff、ci、writeFrozen；L237 `evaluation_runs` 有 status 枚举且 L259 budget-skipped 一致；L341-352 固定探针、盲化、对照、tamper_rate；L312 autonomyScale 连续低于门槛自动降档/暂停、全局 pause 兜底。小余项同 N4 的 modelVersion 与 C10 的 forward_transfer 公式。 |
| R2-03 ClarificationGate 事实分支 | 评价侧已闭合；ADR 侧有重要残留 | 评价 L287 明确只用于规范/权限/意图归属冲突，事实类冲突不进入此门（以可复核证据为准，无法验证则不动作/可逆回退）；L288 补 recipient、blocking:true、answerEffect、neverAskConfigRef；L289 yes 仅对规范偏好构成确认、对事实只加陈述证据且事实冲突不触发；no 阻断并触发修订；unknown/超时/关闭不确认、不执行不可逆；L290 每 taskTree≤1、neverAsk 配置归属 owner/admin。**但 ADR-0013 L22 触发条件仍写“与独立验证或用户明确陈述冲突”，见 §2-D。** |

## 2. 残留问题（按重要性；均非结构性阻塞）

### 重要（建议在宣称“无矛盾、可进入实现”前修掉）

- **A. 信用分摊的边界仍不闭合** — 评价 L313。`independence(m,o)` 出现在公式中但没有取值域/估计者/默认；更实质的是：targeted-only 的 m 取 `share=1`，而其他 m 取 `u(m)/Σu(j)`，当一次干预 joint-target 多条无 use 记忆，或 targeted-only 记忆与已使用记忆同时属于同一 outcome 的 `U_o` 时，各记忆 share 之和 >1，与“分摊”及 R2-05 要求的“同 outcome 不重复分摊”不一致。修法一句话即可：targeted-only 集合内按 1/|T| 或预注册 Shapley 权重分摊，混合时先定义分母是否含 targeted-only；并给 `independence` 的取值（如 0..1 的预注册独立性折扣，缺失按最保守值）与默认。
- **B. 能力设计 CAP-08 仍用旧的“注入过”口径** — 能力 L125（表“use 只对本 turn 注入”）、L150（“`memory_use` 只对同 turn/调用注入过的 id 记 read_expanded”）、L151 与评价 L233（本 turn 任一 surface 实际渲染过的 id@version，含 memory_search/get/reflect/page/skill 首次得到）不一致。评价设计优先级更高，实现者应按评价设计；但该行是 CAP-08 的合同文本，应同步改写，否则仍可出现“搜索首次得到不算 use”的分叉。另：surface 枚举在两份文件中命名不统一（评价 L232 用 `memory_search/get/reflect/...`，能力 L150 用 `memory_search/memory_get/memory_reflect/...`）；CAP-02 L119/L138 仍写 `reflect_runs` 而记录表为 `reflection_episodes`。
- **C. 能力设计仍保留“已持平或领先”结论** — 能力 L197 仍写“已持平或领先并要求保留：caller 强制 scope、不可变修订审计、状态机冲突裁决、级联删除/secure_delete、出域控制/预算/fail-open、任务经验仅本地子代理、技能默认受控”，与同文档 L194（对齐/超越只适用于已过验收的 CAP）、L195、L202（无验收记录不得计入完成）及 §9 的“不是完成宣告”冲突；其中状态机冲突裁决等还是本轮设计、尚无验收记录。应改为“现有或已设计、待验收的保留项”。同组的 R2-09 另一要求也未做：§4 表 L114 图例仍把 `verified / README-only / unverified` 与“verified 现状缺口 / 本轮设计 / 官方文档本轮核实”混在同一“证据等级”列，CAP-11 L128 仍写“官方文档本轮核实”而未拆“请求形状已核实/noul 示例已核实/choice-score 未核实/Hindsight 未核实”，也没有单独的“我方验收状态（含 testRunId）”列。
- **D. ADR-0013 最高层文本与评价设计对提问触发条件字面冲突** — ADR-0013 L22 仍写触发条件为“与独立验证或用户明确陈述冲突的高置信结论驱动”，其中“独立验证”属事实冲突；评价 L287/L289 明确事实类冲突不进入此门。ADR 优先级最高，必须把 L22 改为“只限与用户当前明确的规范偏好/指令（或 host policy）冲突”，并删去“独立验证”，否则实现者读最高层规范仍会为事实冲突发问。

### Minor / 文字与命名

1. ADR-0013 L3 状态仍“提议（第 2 轮修订，待确认）”，与基线 L3“评审基线、不代表批准/已实现”可加一句状态对齐；基线/能力文档标题仍写“第 2 轮修订”。
2. 评价 L188 要求 replayOK 记录 `modelVersion`，L236 的 `counterfactual_runs` 字段行未列（有 harnessVersion/seed/replicates）。
3. 评价 L216 的校准键漏 `generator`，与 L240/L267 的键不一致；L239 `decision_runs` 可补 `endpointVersion`/`policyVersion`（scope/retention 由 L250 覆盖）。
4. GLOSSARY L36 括注“需独立结果信用才能升级”窄于 ADR-0013 L16/能力 L102 的“多独立路径/复用成功→established”；新枚举词条（evidenceTier/governance/validity/authorityClass/epistemicStatus/DecisionRun/ConflictCase）尚未逐条入表；L30 仍写“明确表达或确认”。
5. 评价 L349 `forward_transfer` 仍只有定性描述（新任务族早期表现 vs 同时间 frozen），无公式/分母；L345 `harmful_recall_rate` 的“exposure/use 事件数”单位可明确；L234 `usageCoverage` 缺缺失值语义。
6. 历史文档保留的旧口径已由基线 Superseded/优先级覆盖，但正文未逐段加注：目标设计 L49/L139 仍写“memory_get/验证器成功立即进入排序与保留”；V2 L197 仍写旧的“后验×独立性折扣−负损失、按曝光归一化”价值式；ADR-0012 L27 仍有“D12 的 user-scope 同意门保留”；决策调研 L52 的 attribution_hint 选项仍含 `wasted`。均低于 ADR-0013/评价设计，不构成新的规范矛盾，但建议加行内 Superseded 注记以免再被引用。
7. ADR-0012 L25 仍写“人工触点率/纠正率…”名词与旧三臂，已在基线 L22-23 标 Superseded；无需改。

## 3. 结论

Round 2 指定的 N1/N2、C10、N3、N4、N5、N6、N7、N8、F4、F1、P0-4、P0-7 与 R2-03 的评价侧均已实质闭合，没有发现新的公式/schema/权限/迁移层面的 Critical 或阻塞性自相矛盾；r3 结论为 **“可进入 R0/实现前收尾”**，唯一建议在状态升级前必须修的是 §2-D（ADR-0013 L22 一句话）与 §2-A/B/C 三处局部改写。

[^1]: 行号均指当前工作树：规范基线 45 行、ADR-0013 38 行、评价设计 394 行、能力设计 211 行、GLOSSARY 52 行、V2 323 行、ADR-0012 38 行、ADR-0011 40 行、目标设计 315 行、决策调研 82 行。本次为文档只读核对，未运行代码/测试，未验证任何实现主张。
