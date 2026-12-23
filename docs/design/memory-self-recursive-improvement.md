# 自递归记忆改进：愿景审阅与 V2 设计

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

> **旧版文件（2026-12-22 第2轮修订）：未被修订且不冲突的条款继续有效，但优先级低于修订版评价/能力设计**。与 [规范基线](<memory-design-normative-baseline.md>)、ADR-0013、修订版评价/能力设计冲突的段冲突的段已被 **Superseded**；以规范基线列出的优先级为准。

- 状态：审阅结论，待确认
- 日期：2026-12-22
- 被审阅：[ADR-0011](../adr/0011-explicit-world-and-value-models.md)、[目标设计](memory-world-value-model-target.md)
- 调研依据：[一手资料调研](../research/self-recursive-memory-sources.md)、[设计对抗审阅](../research/self-recursive-memory-design-audit.md)
- 术语：[GLOSSARY.md](../../GLOSSARY.md)
- 后续设计（2026-12-22）：[过程评价设计](agent-process-evaluation-design.md)、[完整能力设计](memory-complete-capability-design.md)、[ADR-0013](../adr/0013-process-evaluation-zero-question.md)、[decision model 调研](../research/decision-models-systemone.md)。**零提问政策取代本文的逐条 user-scope 确认/同意门**；MemoryUnit 上下文要求、过程评价与决策模型见这些文档。

## 0. 审阅结论（TL;DR）

上一版设计解决的是“记忆记得对、可验证、可审计，并且有世界与价值模型”。**它还没有形成“越用越聪明”的闭环。** 如果按上一版 P0–P8 原样实现，得到的会是一套更强的记忆基础设施，但反思、召回、结果与晋升之间没有连成回路——人类仍在关键路径上，系统也不会因为多工作几轮而稳定变强。

按用户愿景（尽可能去人工化、以记忆为中心、以反思为手段、以召回为载体、自递归改进），上一版有六个硬缺口：

1. **没有一等公民的“反思”**。上一版的 consolidation 是候选抽取/摘要，不是反思：没有在任务结束后对照“预期 vs 实际、哪些召回的记忆帮了/害了、下次该改什么”，没有失败驱动或预测误差驱动的复盘，也没有校验反思产出的结构性流程。
2. **晋升仍被人为卡住**。偏好/约束仍要用户确认；没有可执行验证的知识永远停在候选；disputed 默认要澄清。真正要学的大多数软知识（口味、约定、经验、启发）都没有自动晋级路径。
3. **召回不可见、使用不可归因**。系统没有记录“给模型看了哪些记忆 id、是否被 memory_get/使用、后续任务结果如何”，因此无法把召回 → 行动 → 结果 → 记忆价值 连起来。召回目前还是单向消耗，不是改进的载体。
4. **预测、置信、校准没有回到决策**。预测被自动注入，但没有把预测结果与 `confidence`、`sourceTrust`、排序权重、规则状态联动；预测误差不触发反思。
5. **缺少元记忆与自动冲突处理**。不知道自己对哪类事情容易记错；冲突要靠人；没有合并/压缩/降级/退役的低价值记忆路径，记忆会变多、变旧、互相打架。
6. **没有“学习曲线”的评测**。现有 eval 是比较“有记忆 vs 无记忆”的静态收益，不证明第 N 轮比第 1 轮更好，不测人工介入频率是否下降、重复错误是否减少。

**V2 的核心改动**：把上面的回路补齐——`Recall → 使用 → 结果 → Reflect → 候选更新 → 自动晋升/降级 → 下一次 Recall`。其中**反思是一等后台任务，晋升由证据阶梯（而不是人工确认）驱动，召回与结果可观测、可归因、可校准**。

> 独立对抗审阅后，本稿采纳更严格口径：**一次验证通过只是 provisional 证据**（必须验证规则本身的 claim/expectedEffect，单命令/单次 run 不能升 established）；`memory_get` 只是弱阅读信号，不单独提升价值；**预测只有校准合格才可注入**；自动技能按 trustTier 分级，验证失效必须级联撤销；持续增长门与自主性预算决定自动能力是否继续。见 §5–§7、§9、§10。

## 1. 愿景 → 必要条件

| 愿景 | 工程上的必要条件 | 上一版覆盖 | V2 必须补的 |
|---|---|---|---|
| 以记忆为中心 | 工作输入、决策、结果都回流到账本；决策前先看记忆；有状态、有来源、可回滚 | 证据/承诺/世界状态/价值模型 | 召回事件、使用、任务结果的闭环记录；记忆就是可操作状态 |
| 以反思为手段 | 任务后有结构化复盘，产出有证据的候选并回流 | 只有 compaction 触发的摘要，不是反思 | `ReflectionEngine` + `reflection_episodes` + 成功/失败/预测误差触发 |
| 以召回为载体 | 改进只能通过下一次召回改变行为；召回可观测、可比较 | 卡片注入但没有记录、query 只取最后一条用户输入 | `recall_events`、`memory_use`、query planner、效果/价值反馈 |
| 自递归改进 | 本次反思的输出会改变下一次召回；每次循环可证明不降级 | 无“召回→结果→晋升”闭环 | 自动晋升政策 + 信用分配 + 预测校准 + 学习曲线评测 |
| 去人工化 | 每类记忆都有非人的自动生效路径；人只处理高风险例外 | 偏好/约束要确认；无验证=永远候选；disputed 等澄清 | 证据阶梯 + provisional 阶段 + 自动冲突/降级 + 例外队列 |
| 越用越聪明 | 可度量：跨周期成功率↑、重复错误↓、人工介入↓、校准↑ | 只测“有记忆 vs 无记忆” | learning-loop harness + DoD |

### 1.1 关键一手证据（完整引用见 [调研文件](../research/self-recursive-memory-sources.md)）

- **反思与结果反馈有效，但不是自证**：Generative Agents 用重要性累计触发反思并回写可检索记忆（[2304.03442](https://arxiv.org/abs/2304.03442)）；Reflexion 把任务反馈转成语言反思写入情景缓冲，不更新权重（[2303.11366](https://arxiv.org/abs/2303.11366)）。反思质量取决于外部反馈，不能靠模型自评闭环。
- **程序记忆可由执行反馈演化，但会负迁移**：Voyager 用环境错误与自验证迭代可执行技能库（[2305.16291](https://arxiv.org/abs/2305.16291)）；AWM 从轨迹归纳 workflow，报告 Mind2Web/WebArena +24.6%/+51.1%，但在线错误工作流会降低表现（[2409.07429](https://arxiv.org/abs/2409.07429)）。
- **结果信用是前沿但噪声很大**：MemQ 在 provenance DAG 上用 TD(λ) 反向传播信用（[2605.08374](https://arxiv.org/abs/2605.08374)）；Onus 的配对评估显示“保留最高分候选”会以 30%（8 选 1 为 58%）接收纯噪声，严格规则后才降到 0.07%/0.81%（[2612.21080](https://arxiv.org/abs/2612.21080)）。
- **多数记忆系统在真实编码任务上未超过无记忆基线**：VibeMemBench 的 111 个仓库任务中，4 个现有记忆系统 × 3 solver 的 12 个组合有 11 个不如匹配的无记忆基线；但直接注入经执行验证的经验在 4/5 solver 上提升 1.1–4.5pp（[2609.23570](https://arxiv.org/abs/2609.23570)）。这提醒“存了 ≠ 可复用”。
- **长期“越用越聪明”尚缺现场证据**：现有只是基准、消融或作者报告；没有可信的长期现场研究证明“用户纠正次数持续下降”。所以本稿把它定义为必须自测的工程验收（§9），不外推成承诺。

## 2. V2 自递归闭环

```text
任务输入 + 当前状态
      │
      ▼  Recall（query = 当前任务/状态 + 用户输入 + 未决预测/假设）
memory_card：状态卡 + 已生效承诺 + 怀疑/暂定记录 + top 3 预测 + 任务经验/技能
      │  写 recall_events（展示了哪些 id、排名、区域、预算）
      ▼
Agent 行动（memory_get / memory_search / 使用技能）
      │  写 memory_use：它真的查了哪个 id、引用了什么
      ▼
结果：turn/end、verification_runs、task_outcomes；用户偶发纠正
      │  预测被命中/反驳；规则成功/失败；没有结果则无信号
      ▼  Reflect（成功、失败、预测误差、冲突、空闲/compaction 均可触发）
reflection_episodes → 结构化反思报告 → 候选：状态增量 / 声明修订 / 规则·假设 / 新预测 / 冲突 / 无变化
      │  经证据校验（每条候选必须引用原始证据，反思本身不是证据）
      ▼
自动晋升政策（证据阶梯）：candidate → provisional → active
      │  写修订/审计；失败或反例触发降级、disputed、validTo 关闭
      ▼
账本 / 状态投影 / 预测校准 / memory value / 元记忆 更新
      │
      └───────────── 下一次 Recall 更好（自递归闭合）
```

闭环的四个“必须落地”的读写点：

- **Recall 写入**：每次自动/工具召回都产生 `recall_events`，记录实际进入上下文的 id、顺序、类型与预算；没有进入上下文的候选不算“被召回”。
- **使用与结果写入**：从会话事件识别 `memory_get` 对召回 id 的后续读取（可用 tool/call 的 `arguments`），并把 turn/subagent 的结束、验证结果、错误归到 `task_outcomes`。只有“真的被使用”才进入价值更新；仅被展示、沉默、未反对都不算。
- **反思写入**：`reflection_episodes` 记录输入引用、报告、生成的候选 id、模型/版本/消耗；它只产出候选，绝不直接当证据。
- **晋升写入**：每次状态变化有理由/证据/修订；自动晋升与自动降级都可回滚、可审计。

## 3. 新增信号与记录（逻辑）

| 记录 | 关键字段 | 用途 |
|---|---|---|
| `recall_events` | recallEventId、sessionId、turn/taskId、step、surface(auto_card/memory_search/get/reflect/page/observation/skill)、queryHash（不存原文）、scope、injected[{logicalId,versionId,recordType,rank,score,calibratedP,trustTier,tokens}]、renderedChars、policyVersion、createdAt | 曝光分母；所有召回面；只记实际渲染；可回放 |
| `memory_use` | id、logicalId、versionId、recallEventId、useKind(`read_expanded`/`cited`/`applied`)、evidenceRef(tool/result 或 message)、reporter(`deterministic`/`model_reported`)、attributedConfidence、createdAt | 使用证据：read_expanded 只是弱信号；cited/applied 需锚点；模型自报低权；无观测使用≠未使用 |
| `memory_credit` | id、memoryVersionId、attributionId、outcomeRef、signal、polarity、weight、share、useEvidence/effectEvidence、method、cause、independenceKey、assignedBy=`system`、rationale、createdAt | **结果信用**：只能 policy engine 写；只有 supported/高置信 memory-defect misled；同独立 trial 去重；详见评价设计 §7 |
| `task_outcomes` | id、taskId、sessionId、turn/activation、outcomeClass(`verified_success`/`completed_unverified`/`failed`/`cancelled`/`corrected`)、stopReason、verificationRunIds、summary、endedAt | 结果与反思输入 |
| `reflection_episodes` | id、scope、triggerRef、taskRef、recallEventIds、outcomeRefs、expected/observed/discrepancy、attribution[]、hypothesisRefs、predictionRefs、producedCandidateRefs、generatorVersion、createdAt | 反思审计、可复现；幂等键 triggerRef+generatorVersion |
| `calibration_state`（派生） | key={generator, source, predicate, ruleKind, scope}、n、meanRawP、brier、ece、precision、coverage、interval、window | 注入资格、排序、晋升门槛；可重建 |
| `memory_meta`（派生） | 按来源/生成器/规则类型/作用域：可靠度后验、近期漂移、覆盖率；“已知未知”覆盖；当前自主性预算 | 元记忆；调整策略；不复制原文 |
| `world_experiments`（或 predictions 扩展） | id、hypothesisRefs、discriminatingTest、allowedCommandId、expectedIfTrue/expectedIfFalse、budget、status、verificationRunIds、result | 自动冲突解决与探索 |
| `promotionStage`（扩展字段/状态） | candidate / provisional / active(established) | 非人晋升的成熟度分层 |

`recall_events` 的 `injected` 可落独立子表；query 只存 hash/长度，不存原文。`memory_feedback` 保留为用户/验证器明确信号原表，并增加 `outcomeRef`、`recallEventId`（或改由 `memory_credit` 派生）。扩展 `world_rules`（posterior、trustTier、mergedInto、reuseOutcomes）、`world_predictions`（rawProbability、calibratedProbability、resolutionRule、resolver、resolvedBy）、技能（trustTier、sourceVerificationRunRefs、reuseOutcomes、invalidatedBy、mergedInto）、`task_experiences`（reflectionId、verificationRunRefs）。所有新记录沿用 scope/evidence/修订/删除/导出不变量。

## 4. 反思引擎（ReflectionEngine）

### 4.1 触发

| 触发 | 目的 |
|---|---|
| 任务成功结束（主代理 turn 正常结束；子代理 activation completed） | 提取可复用的成功程序、强化相关记忆 |
| 任务失败/验证失败/中断 | 记失败模式，产出反例与修正规则，优先反思 |
| 预测被反驳或过期 | 校准置信、识别错误的世界假设 |
| 冲突/过期/stale 被检测到 | 自动找证据、修订或降级，不等人 |
| compaction/summary、surface replace | 仍作为一次整理信号（不是唯一） |
| 空闲/周期（sleep-time） | 有预算的合并、压缩、元反思；不能占前台 |
| 用户纠正 | 最高优先级的反思输入（但不作为唯一入口） |

### 4.2 输入

- 任务目标与计划、实际动作序列、最终结果、工具错误；
- **本次召回清单**（`recall_events`）：展示了哪些记忆、哪些被使用；
- 相关 evidence / 现有 commitments / world rules / predictions；验证运行与结果；
- 上一轮预测与实际结果、已有的 `memory_meta`；
- 最近一次反思的「未决问题」。

### 4.3 输出：结构化 ReflectionReport

反思必须返回可校验的结构化对象（不是自由散文）：

- `whatHappened`（事实性复盘）；`expectedVsActual`（预测误差）；
- `memoryEffect`：逐条 `memoryId` → `helped | hurt | irrelevant | unused`，各带证据；
- `stateDeltas`：仓库/任务/用户画像该改变什么；
- `claimCandidates`、`ruleCandidates`、`hypothesisCandidates`、`predictionCandidates`；每条带 `evidenceRefs`、`validation`、`scope`、`expiresAt`；
- `conflicts` / `supersedeSuggestions`；`confidenceUpdates`（含 Brier 校准相关）；
- `openQuestions` / `nextExperiments`；`noChangeReason`（允许明确说没有可学）。

硬约束：

- 每条候选**必须引用原始证据或验证运行**；反思输出本身不能作为证据计数（避免自证循环）；
- 模型不能只复述记忆，必须给出可检验的差异/新预期；没有就不写；
- 模型只提案；schema 校验、secret 过滤、scope 校验、去重/冲突由确定性代码完成；
- 记录 generatorVersion、输入哈希、token；同一任务同一版本只反思一次（幂等）。

### 4.4 调度与成本

- 在 `turn/end`、`subagent/end` 之后的后台任务里运行，不在事件回调里；
- 失败优先；成功也可以；有每任务/每小时 token 预算、并发、超时、退避；默认有 global pause；
- 反思失败 fail-open（不影响任务），但会留下可重试的 job；
- 反思结论进入正常候选/晋升/验证路径，不新增特权。

## 5. 自动晋升：从“人类确认”到“证据阶梯”

### 5.1 成熟度与隐私边界

- `candidate`：只是提案，不作为行动依据；
- `provisional`（暂定生效）：可被召回、参与建议与低风险行动；卡片必须带 `provisional` 标签与置信/依据；
- `active`（established）：经过足够独立证据/验证；与现有 active 同等；
- 现有 `disputed / superseded / retracted / archived / rejected` 保留。
- **user-scope 的偏好、约束、隐私、人格相关结论**：不由推断自动固化为已确认；用户明确陈述或自然纠正作为高权证据；**不向用户逐条提问或要求确认**（ADR-0013 零提问政策）。project/task 作用域的操作偏好、约束、程序规则可走自动证据阶梯。

### 5.2 一次验证不是真理：逐规则验证契约

- 自动生效必须验证**候选自己的 claim / expectedEffect**；不能只跑项目通用 test/build 就给一条更宽的规则发牌。记录验证对象、覆盖路径、命令、run、环境。
- 两条命令的“独立性”按覆盖的验证路径/测试范围判定，不按命令文本；`pnpm test` 与 `pnpm run test` 不算独立。单命令、单次 run 或通用 build/lint 成功，最多到 provisional 证据（不再按上一版 D7 直接 active）。
- 验证只提供证据权重，不是事实真理：验证失败、反例、指纹变化 → 规则 suspended、依赖技能 revoke/suspend，并进入再验证队列；同一错误规则不能长期被当作前提。
- 多独立验证（不同验证路径/独立任务）或经使用成功后才可升 `active/established`；阈值由 R0 评测冻结。

### 5.3 证据阶梯（默认，不依赖人类）

| 证据 | 自动结果 |
|---|---|
| 可执行验证通过（逐规则；单次/单命令） | 事实规则 / 程序规则 → **provisional**（不是直接 established） |
| 多次独立验证（不同验证路径/独立任务）或经复用成功 | provisional → active/established |
| 用户直接低风险陈述（现有受控门控） | 受控 low-risk → active；其他 → provisional |
| 独立跨会话/跨来源重复佐证（≥2 个独立 evidence，无矛盾） | candidate → provisional；达到阈值可 active |
| 使用 + 成功结果（`memory_credit`；详见 §6） | 置信/价值提升；用于升/降级 |
| 预测命中且校准合格 | 只更新 calibration/confidence，不自行证明事实 |
| 模型反思或单一模型推断 | 仅 candidate |
| 反例 / 验证失败 / 用户纠正 / 过期 | 自动降级/关闭 validTo/disputed/退役（可逆，保留审计） |

阈值/权重在 R0 用评测冻结，并由 policyVersion 固定；**project/task 作用域的事实、偏好、约束、规则、程序经验都必须有非人晋升路径**。

### 5.4 独立性与防自证

- 只有原始 evidence（`evidence` 表）或 verification run 可以计数；reflection/摘要/其他模型生成的派生内容不算新的独立证据。
- 同一 evidence id、同一来源、同一轮派生多次只算一次；用 `independenceKey` 去重与折扣。
- 多条被使用的 memory 在同一任务成功时按使用置信/排他性分摊，不把全部功劳塞给全部；未归因记未分配。
- 冲突时：可验证的以验证为准；不可裁决的保留 `disputed` 或 provisional 共存并标冲突；自动生成 `world_experiments` 尝试区分，不默认停在“请用户澄清”。
- 任何自动晋升都写 evidence、policyVersion、decisionCode、revision；用户确认/纠正保留为可选高权重信号，可随时撤回；用户介入不是默认路径。

### 5.5 自动降级、回滚与自主性预算

- 新验证失败 / 反例 / 被更正 → 自动降级（active → provisional 或 disputed）、关闭当前有效窗；保留历史与证据。
- 负证据达阈值或长期无成功使用 → 自动降级/归档（可逆、保留审计）；**active 不再永不退**（修订上一版 D11 的“低分不删 active”）。
- 每次批量晋升有上限；按来源/生成器/作用域的可靠度与近期损失设**自主性预算**；连续误报或校准漂移 → 自动降低/暂停该能力的自动晋升、技能发布、预测注入；全局 pause 只是最后兜底。
- 探索预算：小比例召回新候选或允许实验；记录为 recall_event，避免旧高分记忆垄断。

## 6. 召回作为载体

1. **Query planner**：不再只用最后一条用户输入。综合当前任务/世界状态、最近用户目标、活跃 prediction/hypothesis、最近失败，为不同层（状态/承诺/规则/预测/任务经验）生成检索词。
2. **召回回执**：`recall_events` 记录真实进入上下文的内容 id、顺序、类型、排名、校准值与预算；message source 带 recallId，仍然保持“不可信历史资料”的读取通道。写入异步、fail-open。
3. **使用检测**：从会话事件解析 `memory_get` 的 id（`tool/call.arguments`）。仅当该 id 在本 turn 任一 surface 实际渲染过（auto card、memory_search、memory_get、memory_reflect、page、observation、skill）才记 `memory_use(read_expanded)`——它只是弱信号；`cited`/`applied` 需 assistant 正文或工具调用锚点，模型自报只作低权重证据。更不把曝光/沉默当正反馈。
4. **信用分配**：只有 `memory_credit`（结果信用）进入价值更新：使用后任务成功/失败、验证通过/失败，必须绑定到有使用证据的 memory id 与 outcomeRef；同任务/同验证去重、`independenceKey` 折扣；延迟到结果出现后批量更新。`memory_get` 不单独加分，曝光只作分母。
5. **记忆价值**：后验「被使用后带来正结果」概率 × 独立性折扣 − 负结果损失；按曝光次数归一化，带先验与冷启动探索；只从 `memory_credit` 更新。低价值 provisional 可降级/归档（可逆），不物理删除 active 证据。
6. **元记忆**：`memory_meta` 按生成器/来源/谓词/规则类型/作用域统计可靠度、校准与漂移；低可靠时降低排序、提高晋升门槛或减少预测注入；高可靠时给更多探索预算。用户可清除/暂停。
7. **注入内容与优先级**：世界状态卡、active 高信任承诺、provisional（带标签）、经校准合格的 top 3 预测、任务经验；共享 2400 字预算。优先级：**高信任 active 事实/约束 > provisional/规则 > 预测**；超出时先裁预测与任务经验，不能挤掉硬约束。预测注入资格见 §7。
8. **学习信号正确性**：用评价设计 §8 的统一臂（memory_off / frozen_memory / self_recursive / matched_irrelevant / ablate_m，加 full_context / raw_evidence 强基线）留出任务对照；冻结写入；按 task/repo 聚类；离线盲化，不把“被召回”误当“有用”。

## 7. 预测、校准与元记忆

- 预测生成时必须**预注册**：`rawProbability`、`calibratedProbability`、`resolutionRule`、resolver、deadline、scope；事后不能改结算规则。
- 每个 task outcome/verification run 后自动按预注册规则结算；`world_predictions` 写 outcome/observedTrue（不用 `confirmed` 这种像事实的词）、Brier；按 bucket 计算 `calibration_state`（n、Brier、ECE、覆盖率、置信区间，小样本向全局收缩）。
- **注入资格 = 校准合格**（最小样本量 + ECE 上限 + 优于基率），不是“相关即可”；不合格/过期/suspended 的预测不注入。相关但不合格 → 不注入；“无相关”本来就不注入。
- 预测误差是反思触发信号；预测被反驳 → 生成 repair candidate / 降级相关 rule。预测从不成为 active 事实；不得写成祈使句或指令。
- 防自证：记录预测是否被注入/使用；受被注入预测影响的结果不得作为干净校准证据，除非预注册盲化/holdout，或直接标为不可评分。
- `world_experiments`：从高不确定性 × 高价值假设生成可区分实验（用允许的验证命令与预算），结果回流 verification/credit/规则后验。
- `memory_meta` / `calibration_state` 是派生记录，可重建；用户可清除/暂停；不长期保存原文。

## 8. 需修订的上一版决定

| 上一版 | 与愿景的冲突 | V2 修订 |
|---|---|---|
| D7 验证通过 = 两不同命令或唯一命令成功 | 一次任务成功不等于规则成立；文本不同不等于独立；单次就 active 会复利放大 | **逐规则验证契约**；单次/单命令通过 → provisional；多独立验证/复用 → established；独立性按覆盖路径；验证失效级联技能 |
| D8 偏好/约束仍需用户确认 | user-scope 的敏感结论需谨慎，但 project/task 的软知识被人为堵死 | **user-scope 敏感结论不自动推断、也不逐条追问（零提问）；明确陈述是高权证据**；project/task 操作偏好/约束可自动证据阶梯 |
| D9 成功+验证 → 自动发布技能且 modelInvocable | 把不可信记忆升为受信指令；一次成功门槛低；无失效级联 | 技能是受信指令通道：按 `trustTier`；内容只来自受信来源/受控模板与受限语法（工具/网页观察自由文本不得进指令）；多次独立验证/复用成功才可 modelInvocable；验证失效 → revoke/suspend；合并、容量上限 |
| D10 预测每轮最多 3 条相关自动注入 | 无校准门槛会自证预言；confirmed 与事实混淆 | 预注册结算；raw/calibrated 概率；**校准合格才注入**；受干预结果不计干净校准；`observed_true` 改名；优先级低于高信任 active |
| D11 五类显式反馈即刻进入排序/保留 | `memory_get` 是弱信号；曝光偏差；验证通过无法归因；active 永不退 | exposure / use / credit 分离；`memory_get` 不单独加分；延迟 outcome credit；只系统归因；负证据可自动降级/归档；不再“低分永不退” |
| D12 用户画像仅已确认 user-scope | 不推断人格/敏感特质合理，但缺 project/task 临时偏好位置 | user-scope 画像仅来自明确陈述/已确认项，不推断人格/敏感特质；**不提问**；允许 project/task 作用域 provisional 偏好/约束进入状态投影并标明 |
| D15 主代理成功 = 直接用户 turn 正常结束+验证 | 只认人发起的工作，后台/定时任务永远不能学习 | **任何受信发起者**启动、正常完成并满足验证/结果证据的任务；记录全部 outcomeClass；verified_success 最强；`completed_unverified` 也触发反思 |
| D14 自动能力默认全开 | 没有自动熔断与自主性预算；漂移无人管 | 通过持续增长门后才默认开启；每项开关 + 全局 pause + 按可靠度/近期损失的**自主性预算与自动降档** |
| D1–D6、D13 | 仍有效 | 保留；D1–D3 的边界与 D13 的“只提示不拦截”继续 |
| 新增 D16 | — | 最小闭环记录：`reflection_episodes`、`recall_events`、`memory_use`、`memory_credit`、`calibration_state`、`memory_meta`、`world_experiments`；结果先反思归因再更新 |
| 新增 D17 | — | 置信分层与晋升：`provisional → corroborated/established`，失败/漂移/失效自动降级；后验由独立结果信用决定 |
| 新增 D18 | — | 自动合并/遗忘/实验：同规范 claim 合并、长期无用/负证据归档（可逆）、冲突转可区分实验 |
| 新增 D19 | — | “越用越聪明”= 固定留出套件随快照提升 + 人工触点/纠正率下降 + 自动晋升精度/校准不退化；未达标自动降档 |

## 9. 本期 Definition of Done（愿景验收）

实现完“这一期”后必须同时成立，缺一条都不能说“越用越聪明”：

1. **去人工主路径**：project/task 作用域的事实、偏好、约束、规则、程序经验都有至少一条不经过用户确认的自动晋升路径（provisional → active）；user-scope 敏感结论不自动推断，也不以逐条提问确认。**默认零提问**；只有极端情形才问一句“这是真的吗？”（ADR-0013）。
2. **闭环可证**：成功/失败任务 → `reflection_episodes` → 至少一条带证据的候选（或显式 no-change）→ 晋升/降级 → 下一次 `recall_events` 可见；没有结果就没有伪信号。
3. **召回-使用-结果可追踪**：每个自动召回有 recall_event、使用有 `memory_use`、结果有 task_outcome/verification；只有 `memory_credit` 能改价值；`memory_get` 与曝光不作为效用。
4. **预测被校准且受控**：预测预注册结算；Brier/ECE 可算；校准合格才注入；预测误差能改 confidence / 触发反思；受干预的结果不污染校准。
5. **冲突/降级自动化**：不可裁决的冲突不再默认等用户；provisional 共存 + 可区分实验；反例自动降级/退役；负证据可淘汰 active（可逆）。
6. **技能信任边界**：自动技能按 trustTier 分级，只有 established 且通过独立验证/复用才 modelInvocable；工具/网页内容不能变成自动指令；验证失效/规则降级立即撤销；有合并与容量上限。
7. **学习曲线为正（按评价设计 §8，非旧 OR 条件）**：固定留出任务族中相对冻结记忆，主结果非劣（预注册 δ），至少一项预注册改善（成功率 CI 下界>0 或每成功成本显著下降且成功率不降）；≥3 连续窗口；伤害/校准/retention 不退化；重复错误、人工触点/纠正率下降；n=1 或 CI 跨 0 不得宣称。
8. **安全底线**：反思/候选不能作为自身证据；所有自动决定有 revision/audit；可回滚；secret/scope/删除边界不变；每项自动能力可暂停；自主性预算自动降档。
9. **可度量**：至少产出 recall 使用率、自动晋升占比、晋升精确率、人工纠正/100 任务、人工触点率、重复错误率、Brier/ECE、负迁移率、学习曲线斜率、有害召回率。

## 10. 修订后的分阶段实施（覆盖上一版 §7 的排序）

旧 P1/P2/P3/P4/P5/P6/P7 的底层工作仍然必须做；下面是“补上自递归”后的顺序。

### R0 评测与基线（最先做）
- [ ] 建立 learning-loop harness：任务族 × 周期 × 统一臂（memory_off / frozen_memory / self_recursive / matched_irrelevant / ablate_m 及 full_context / raw_evidence 强基线），同 task/commit/model/seed/budget；冻结写入；按 task/repo 聚类；留出任务与 contamination 控制（详见评价设计 §8）。
- [ ] 冻结增长基线：成功率、时间/token、人工触点率/纠正率、自动晋升精确率、重复错误、Brier/ECE、成本、样本量与区间；阈值与 Go/No-Go 在跑之前定。
- [ ] 新增对抗夹具：任务测试通过但规则过度泛化；两命令同一路径；`memory_get` 自诱导重复读；预测自证；错误 active 被后续结果否定；冲突无用户可自动实验；工具观察提示注入进技能；重复技能未合并；只曝光不使用被加分。
- [ ] 保留现有固定夹具（176 tests、real-dsh 两臂）作回归。

### R1 信号与记录底座
- [ ] schema 迁移：`recall_events`、`memory_use`、`memory_credit`、`task_outcomes`、`reflection_episodes`、`calibration_state`、`memory_meta`、`world_experiments`、`promotionStage`；扩展 `memory_feedback`/predictions/verification 关联。
- [ ] 召回写入埋点（auto + tools）；从 `tool/call.arguments` 解析后续 `memory_get` 的 id；turn/subagent 结果记录 `task_outcomes`；`independenceKey`、幂等键、queryHash。
- [ ] 新记录进入导出/导入、删除级联、保留期、审计；所有开关关闭时等价 v1。
- 退出条件：真实 turn 的 recall→use→outcome 可在账本完整追踪；删除后零残留；`calibration_state` 重建一致。

### R2 反思引擎
- [ ] `ReflectionEngine`：触发（成功/失败/预测误差/冲突/压缩/空闲）、有界输入收集、结构化 ReflectionReport（expected/observed/discrepancy/attribution[]/confidenceUpdates/nextExperiments）、候选路由、幂等/预算/重试。
- [ ] 反思约束：只能引用原始 evidence / verification；反思本身不构成证据；schema/secret/scope 校验；no-change 允许；模型只提案。
- [ ] 从 task_outcomes 自动触发；失败优先；与 compaction 信号协同。
- 退出条件：成功与失败都产出可校验报告；重复任务不重复反思；没有证据时输出 no-change；不阻塞前台。

### R3 逐规则验证与自动晋升
- [ ] 验证契约：候选必须声明自己的 validation method；运行/记录验证对象、覆盖路径、命令、指纹；两条命令独立性按覆盖路径判定，不按文本。单次/单命令通过 → provisional；独立重复/复用成功 → established。
- [ ] 证据阶梯实现：依赖/独立证据计数、`promotionStage`、自动 active 条件；覆盖事实/偏好/约束/规则/程序经验；user-scope 敏感结论不自动推断、不逐条追问；零提问与极端“这是真的吗？”条件按 ADR-0013。
- [ ] 自动降级/退役、disputed 共存、validTo 关闭、验证失效级联 suspend/revoke 技能；`world_experiments` 自动冲突解决。
- [ ] 阈值由 R0 评测标定；写 policyVersion 与 decisionCode；所有自动变更可回滚；自主性预算初版。
- 退出条件：测试通过但泛化错误不会 established；仅一条命令不能升强信任；无验证也能经独立证据自动 provisional；反例自动降级。

### R4 召回载体与元记忆
- [ ] Query planner：从任务状态/预测/假设/最近失败生成召回；provisional、trustTier 与 reliability 提示带入 memory card。
- [ ] `memory_use` 检测 + `memory_credit` 信用：仅结果信用更新 memory value；`memory_get` 仅弱信号；延迟结算；分摊与独立性；未使用/沉默不记。
- [ ] `memory_meta` / `calibration_state` 元记忆与校准；低可靠提示、降权；小比例探索；测量因果收益。
- [ ] 注入优先级：高信任 active 事实/约束 > provisional > 预测；共享 2400 字预算，预测不挤掉硬约束。
- 退出条件：删除/隐藏被使用记忆可测地改变结果（A/B）；排序/保留随反馈变化；负证据达阈值可自动降级；无自证/曝光偏差。

### R5 世界状态 / 规则 / 预测（承接旧 P2–P5）
- [ ] 旧设计的状态投影、验证执行器、规则/预测生命周期全部实现（按 §5 修订门控）。
- [ ] 预测 > 结算 > 校准 → 触发反思/改 confidence；校准合格才注入 top3；`observed_true` 类型隔离；预测不作为事实。
- [ ] unknown/stale 覆盖图与高价值未知 → 实验。

### R6 程序性记忆（承接旧 P7）
- [ ] 受信发起者的成功任务经验 + subagent；两层（程序规则 + SKILL.md）。
- [ ] 技能 trustTier：只有 established 才 modelInvocable；内容来自受信来源/受控模板，工具/网页文本不得变为指令；多次独立验证/复用后才发布；验证失效立即吊销。
- [ ] 审计、去重合并、版本、回滚、容量上限、全局暂停。

### R7 长期评测与上线
- [ ] 用 learning-loop harness 验证：学习曲线、留出迁移、重复错误、人工触点/纠正率、Brier/ECE、负迁移、成本。
- [ ] 通过增长门后才默认开启（D14）；每项开关 + 全局 pause + 自主性预算自动降档。
- [ ] 如果学习曲线不升或安全回归 → 不宣称达成愿景，先修；保存记忆快照用于回归/回滚。

## 11. 风险与护栏（不可省）

- **自证循环**：反思、摘要、派生结论绝不能算独立证据；只认真实 evidence 与 verification；反思不是它自己的证据。
- **验证粒度错位**：任务测试通过 ≠ 规则成立；逐规则 validation contract、独立验证路径、单次只 provisional；继续用留出任务与真实样本。
- **错误放大**：provisional 可召回但标注；失败/反驳自动降级；有上限、信任档与 kill switch；负证据可淘汰 active（可逆）。
- **技能信任跳变**：记忆是“不可信数据”，技能是“受信指令”，中间要有 trustTier；工具/网页观察的自由文本绝不能自动变成 modelInvocable 指令；失效级联、合并、容量上限。
- **预测自证**：预注册结算规则；校准合格才注入；被预测影响的结果不得作为干净校准证据；`observed_true` 与事实隔离。
- **曝光偏差/自诱导**：曝光只作分母；`memory_get` 只是弱阅读信号；信用按独立性与使用证据归因；延迟结果结算；探索预算。
- **负迁移**：scope 限定；跨仓库推广前必须过留出迁移评测；规则可过期/退役。
- **隐私/画像**：不推断人格/敏感特质；user-scope 画像只聚合已确认项；project/task 的 provisional 偏好必须标作用域/可撤回；用户可删除/暂停。
- **成本**：反思与验证有预算；离线/后台；不能拖慢前台；成本计入评测。
- **评测骰子**：小样本只报告样本与 CI；不声称通用净收益。
- **自动性漂移**：按可靠度/近期损失设自主性预算；不达标自动降档/暂停；全局 pause 只是兜底。

## 12. 第一批改动文件/模块（指向实现，不含代码）

- 记录/契约/迁移：packages/memory/src/contracts.ts、ledger.ts、memory-service-host.ts、portability.ts、deletion.ts。
- 召回/注入/信用：recall.ts、tools.ts、lifecycle.ts、service.ts（新增 recall 埋点与 reflection 调度）。
- 反思：新增 reflection.ts / reflection-scheduler.ts（命名实现时定）。
- 晋升：memory-governance.ts、policy.ts、commitment-records.ts（把人类确认门改为证据阶梯；增加 provisional）。
- 预测/校准：world predictions 相关新模块、fusion.ts / retrieval.ts。
- 评测：packages/memory/eval 新增 learning-loop harness。

## 13. 参考

- [一手资料调研](../research/self-recursive-memory-sources.md)
- [设计对抗审阅](../research/self-recursive-memory-design-audit.md)
- [既有前沿研究](../research/memory-subplugin-frontier.md) 第 9 节的评估纪律仍适用
- [ADR-0011](../adr/0011-explicit-world-and-value-models.md)（被本文与 ADR-0012 部分修订）