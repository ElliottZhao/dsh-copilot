# 工单 #41（T04）— 召回回执 → 使用 → 归因 → 信用 → 记忆价值后验

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 父 spec：#37《dsh-copilot-memory — 自递归记忆改进：过程评价、召回归因与零审批晋升》
- 分支：`t37-t04-recall-credit`（基于集成分支 `spec-37-self-recursive-memory`）
- 日期：2026-12-23
- 状态：T04 验收内容已实现并测试；未 push，未关闭 issue/改标签。
- 迁移：沿用单一 v9→v10（`CURRENT_SCHEMA_VERSION=10`），未新增版本。T04 DDL 在独立模块 `recall-credit-schema.ts` 导出常量 `RECALL_CREDIT_SCHEMA_V10_SQL`，追加到 `ledger.ts` 现有 version 10 的 sql（与 T02 evaluation、T03 records 的 DDL 并列）。

## 公开契约与接缝

- 类型/常量：`packages/memory/src/recall-credit-contracts.ts`，经包入口 `index.ts` 导出。
- 纯数学：`recall-credit-math.ts`（归因判定、等价检验、Dirichlet 后验/独立 trial、信用分摊、Beta 分位）；入口同时导出 `classifyRecallAttribution`、`qualifyRecallEffect`、`computeMemoryValuePosterior`、`dirichletPosteriorSummary`、`betaQuantile`、`allocateMemoryCredit`、`computeUseWeight` 等公共纯函数。
- `MemoryService` / `ctx.copilotMemory` 公共 API：
  - `recordRecallReceipt(input)` / `getRecallReceipt(id)` / `listRecallReceipts(filter?)`
  - `recordMemoryUse(input)` / `listMemoryUses(filter?)`
  - `recordRecallAttribution(input)` / `listRecallAttributions(filter?)`
  - `settleOutcomeCredit(input)` / `listMemoryCredits(filter?)`
  - `getMemoryValuePosterior(memoryVersionId, options?)`
  - `recordCounterfactualRun(input)` / `listCounterfactualRuns(filter?)`
- 宿主接缝：`apply(ctx, config)` 不需要新增配置；工具侧通过 `memory_search` / `memory_get` 的严 schema 输出与自动召回 `agent/pre-step` 注入消息的 `source.recallEventId` 对接；新 surface（reflect/page/observation/skill）由后续票直接调用 `recordRecallReceipt({surface, ...})` 即可满足同一回执合同。
- 未新增模型工具；未复用/重建 `inference_costs` 或 `recordInferenceCost` 合同（沿用 T02 的既有账本，无重复表）。

## 召回回执（recall_events）

- 表字段：`id, task_id, session_id, turn, step, surface, query_hash, policy_version, injected_json, rendered_chars, budget_chars, scope_type, scope_id, created_at`；索引 task/session/scope。
- `RECALL_SURFACES = auto_card | memory_search | memory_get | memory_reflect | page | observation | skill`；`injected` 每项含 `logicalId, versionId, recordKind, rank, score, tokens, region, renderedChars`。
- 只记实际渲染项：自动召回卡片按 2400 字符预算裁剪，被截掉/未渲染的卡片不进 `injected`；`memory_search` 只记预算内实际返回的 cards 与 taskExperiences；`memory_get` 只记实际命中的 card 或 taskExperience（miss 记空回执）。
- query 只存 SHA-256 `queryHash`，不存原文；也没有任何回执原文列。`policyVersion` 默认 `memory-recall-policy/v1`，可显式覆盖。
- 自动召回：`message.source = {kind:'copilot-memory', form:'recall', recallEventId}`；回执写入失败时召回仍 fail-open 注入（此时无 `recallEventId`）。
- `memory_search` 输出新增 top-level `recallEventId`，cards/taskExperiences 每项新增 `logicalId/versionId`（旧提交式记忆 `versionId=id`；T03 context record 使用真实不可变 `versionId`）；`memory_get` 输出新增 top-level `recallEventId` 与 `card.logicalId/versionId`。已通过 DSH 真实输出 schema 校验器。
- `getRecallReceipt(id)` 返回回执 + 派生视图：每项 `readExpanded/cited/applied/observedUse/uses/lastOutcome`，top-level `uses/attributions`，以及 `explanation{whySelected, versionRefs, read, cited, applied, outcomes}`；`whySelected` 含 surface、policyVersion、logicalId/versionId、rank/score/region/queryHash，`lastOutcome` 含 outcomeRef/effectLabel/effectEvidence/contentTruth/cause/method/confidence/costFlag。

## 使用（memory_use）

- 表字段：`id, recall_event_id, logical_id, version_id, task_id, session_id, turn, step, use_kind, anchor_ref, reporter, confidence, self_reported, scope_type, scope_id, created_at`。
- 只接受本 turn 任一 surface 实际渲染过的 id@version；同 task/同 session+turn 匹配。未曝光、错 version 或另一 turn 返回 `{recorded:false, code:'MEMORY_USE_NOT_EXPOSED'}` 且不写行。
- `read_expanded` 弱信号：`memory_get` 在写本次 get 回执前先尝试记录；只有该 id@version 此前已在本 turn 被任一 surface（auto_card/memory_search/memory_get/memory_reflect/page/observation/skill）渲染过才记。重复 get 幂等不重复写。
- `cited` / `applied` 必须有非空 `anchorRef`，否则 `MEMORY_INVALID_INPUT`；model 自报记 `selfReported=true`，默认 confidence 0.5（tool/host/policy 默认 1）。
- 信用 u(m) 初值：`read_expanded=0.2, cited=0.5, applied=1`；`selfReportedOnly` 的版本按 `MODEL_SELF_REPORT_WEIGHT=0.5` 折扣（公开 `MEMORY_USE_WEIGHTS` / `computeUseWeight`）。

## 归因（recall_attributions）

- 输入：`recallEventId`（必须指向该回执中实际渲染的 id@version）、`contentTruth`、`effect`、`verification`、`cause`、`independence[Key]`、`outcomeRef/outcomeClass`、`executionContext`、`soft/judgeOnly`、可选 `counterfactualRunId`。
- 三轴分离：`useEvidence ∈ none_observed | read_expanded | cited | applied`（从本 turn memory_use 聚合）；`contentTruth ∈ verified_true | verified_false | contested | unverified`；`effectEvidence ∈ none | associational | evidential | interventional`；输出 `effectLabel ∈ supported | misled | neutral | unknown` 与 `cause ∈ false | outdated | overgeneralized | misapplied | model_error | environment`。
- exposure-only：`effectLabel=unknown`、`effectEvidence=none`、`costFlag={costFlag:true, tokens, exposed:true, observedUse:false}`；`effectLabel` 不因成本变差，归因不写负信用，后验也不把纯成本 unknown 当作降价值/降置信的 trial（`costFlag` 只表示已渲染 token 成本）。
- evidential supported/misled 需要独立 hard verification + `applied|cited` 使用链（verified_true+passed → supported；verified_false+failed → misled default cause `false`）；单次/非独立 verification 不是 evidential，仅记低置信 unknown（不自动升 established）。
- misled 且 cause∈{false,outdated,overgeneralized} → `memoryDefect=true`、`creditEligible=true`；cause∈{misapplied,model_error,environment} → `usageIssue=true`、`memoryDefect=false`、`creditEligible=false`，只记 usage_issue，不降记忆/不给信用，后验归 unknown。
- neutral 只在有观察使用且等价检验功效充分时成立：`δ>0`、CI 全在 ±δ、`power≥0.8`、`n>0`、`mde≤δ`（若提供）；underpowered 或缺 n/δ 为 unknown。evidential equivalence 才可 neutral；`design=observational` 一律 associational + unknown。
- soft/judge-only：`soft=true`/`judgeOnly=true`/verification source `judge|soft` → `weakUpdate=true`、`effectLabel=unknown`、`effectEvidence=none`、`creditEligible=false`、`softSignal` 仅保存弱提示；不进入硬 Dirichlet counts，不支持硬成功/硬 veto/晋升 established。
- `effect.evidenceLevel` 旧字段未引入/不使用；输出只含三轴与 `costFlag`。

## 因果边界

- 在线（默认 `executionContext=online`）永不产生 `interventional`；即使输入声称 randomized/hard verification，hard chain 也只能落 `evidential`，其他降为 `associational + unknown`。
- 离线干预（`executionContext=offline`）才可能 `interventional`：随机化需 `randomized!==false && identified!==false`；paired_ablation/counterfactual 还需 `resetOK===true && replayOK===true && replayFailures===0`；`estimand=use` 仅在有 instrument + `exclusionRestriction===true` 时识别为 IV/LATE；`itt===false` 且无 IV 不识别；首选 ITT。
- estimand 字段分开保留：`inclusion`（默认，with/without card，`targetInterpretation='τ_inclusion: with/without card inclusion (not do(use))'`）、`matched`、`use`（默认不可识别，不报因果）；绝不把 with/without 叫 `do(use)`。
- `counterfactual_runs` 表保存：`target_memory_version, task_id, checkpoint_ref, harness_version, policy_config_hash, model_version, seed, replicates, reset_ok, replay_ok, replay_failures, temperature, tool_sandbox, task_snapshot_hash, memory_snapshot_hash, outcome_diff, ci_json, write_frozen, estimand, design, effect_evidence, causal, online_use, irreversible_actions, replay_attempted, snapshot_restored, status, scope_type, scope_id, created_at`。
- `recordCounterfactualRun` 强制 `writeFrozen=true`，`onlineUse` 恒为 `forbidden`；只有 resetOK+replayOK+replayFailures=0+irreversibleActions=0 且 causal design 才 `causal=true` 并允许 `interventional`；reset 失败/不可逆动作/失败重放只能 `observational`（或显式 `evidential`），不可逆动作 `replayAttempted=false`、`replayOK=false`；失败重放按 ITT 保留 `outcomeDiff`/ci。
- 引用 `counterfactualRunId` 的归因被强制为 offline；offline 归因默认被 `getMemoryValuePosterior` 与 online `settleOutcomeCredit` 排除，不可作为在线晋升/降级证据；只有显式 `includeOffline:true`（离线分析）才纳入后验。

## 独立 trial 与四类 Dirichlet 后验

- 独立 trial 以 `(memoryVersionId, taskId, independenceKey)` 合并：同 task 的重复曝光/多回执只算 1 个 trial；同 `independenceKey`（如共享 verification）跨 task 也只算 1 个；同 trial 内任一次 supported 即 trial=supported，其次 misled memory defect、neutral、unknown。
- 四类计数 `{supported, misled_memory_defect, neutral, unknown}`，α0=(1,1,1,1)，`Dir(α0+counts)`；`memoryValue=E[P(supported)]=α_s/Σα`；`confidence=LCB_supported` 为 95% 中心可信区间下界（lower 2.5% quantile，与 R0 夹具 0.0676 一致，而非仅 S/M 的 Beta 替代）；`misledLowerBound` 为 `P(misled_memory_defect)` 的 95% 下界。
- `n_eff=(Σd)^2/Σd²`，`d∈(0,1]` 为预注册独立性折扣（归因 `independence`，默认 1；同一 trial 取最小 d）；无 trial 时只报先验（memoryValue=0.25，confidence≈0.00840376）。
- 门槛（结构性默认，待 R0 冻结）：`minIndependentTrialsForPromotion=3`、`promotionConfidenceThreshold=0.6`、`degradationMisledLowerBound=0.2`、`lowerQuantile=0.025`；可由 options 覆盖并回显 `thresholds`。晋升需 trial>0 ∧ n_eff≥最小独立任务数 ∧ confidence≥τ；降级需 misled 后验下界≥阈值。n=1/先验不自动晋升/显著；soft-only 为 `weakUpdateOnly`、`establishedEligible=false`。
- 未知/neutral 保留在计数与分母；纯 exposure costFlag 的 unknown 不进入 Dirichlet trial 计数（避免以成本降低置信），但归因仍记录并可供指标分母使用。

## 信用（memory_credit）

- 仅 `supported`（evidential/interventional）或高置信 `misled` 且 `cause∈memory defect` 可产生 `memory_credit`；`unknown/neutral/costFlag/仅 exposure/usage issue/weak` 不给正负信用。只有 policy-engine 服务方法 `settleOutcomeCredit` 写该表（无模型工具暴露）。
- 同一 outcome 的信用分摊：
  1. 有合格 `interventional` 归因时，令 `T_o` 为其 targeting versions，只在 T 内分摊并排除同 outcome 的 use anchors；|T|=1 share=1；|T|>1 且预注册 coalition 份额有效则使用（归一至 sum=1），否则均分 + `sharedCredit=true`、`confidenceReduction=0.8`（用于置信说明；信用数值仍按公式）。
  2. 否则在带 observed use 锚点的支持/负向归因间按 `u(m)∈{read_expanded .2,cited .5,applied 1}`（model 自报 ×0.5）比例分摊，同版本取最大 u，重复 key 首次计入。
  3. `independence∈(0,1]` 预注册折扣，`credit=clip(y(o)·share·independence, −1, +1)`；同 outcome 总 share=1（仅存在信用行时）；无 T 且无 use anchor / 无合格归因 → 0，不写行。
- `y(o)=+1` 仅预注册硬成功（`outcomeClass=verified_success` 或 `hardVerifiedSuccess=true`）；`-1` 仅高置信 memory-defect misled；其余 0。soft/judge-only 显式 settlement 返回 `weakOnly=true, y=0`、不写 credit。outcome 成功但仅 neutral/unknown/usage-issue/weak 时返回 y=0、credits=[]。
- 同一 outcomeRef+context 结算幂等（返回既有 credits 与 `idempotent:true`）；旧版本信用继续以 `memoryVersionId` 指向旧不可变版本。

## 验证

- `pnpm --filter dsh-copilot-memory typecheck`
- `pnpm typecheck`
- `pnpm --filter dsh-copilot-memory test`（含新增 `test/recall-credit.test.mjs` 8 个 T04 验收测试；全量 259 tests / 259 pass）
- 新增测试仅经 `MemoryService` 公共方法/返回契约、工具 `execute` 与 DSH schema 校验器、`apply(ctx, config)` 宿主接缝与真实临时 SQLite；不读私有表或私有函数；期望数值采用独立来源（R0 夹具 0.0676、现有 eval Beta 分位算例、公式手算）。
