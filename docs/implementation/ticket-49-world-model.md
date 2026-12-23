# T12 (#49) — 世界规则/预测、校准合格注入与状态卡

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

父 spec #37；分支 `t37-t12-world-rules`。

## 交付
- 单一 v9→v10 迁移追加 `world_rules` / `world_predictions` / `world_calibration_state` / `memory_meta` DDL（`world-model-schema.ts`，在 `ledger.ts` 的 version 10 SQL 末尾追加）；`CURRENT_SCHEMA_VERSION` 仍为 10，无 v11。
- 公共契约 `world-model-contracts.ts`：`WorldRule`、`WorldPrediction`、`WorldCalibrationState`、`WorldStateCard`、`WorldPredictionSelection`、`WorldInjectionQuota`、`MemoryMetaEntry`、`WorldExperimentSignal` 等；`MemoryService` 新增同名薄委托方法（共享 `world-model-service.ts` 实现），`index.ts` 导出全部契约。
- 世界规则：`createWorldRule` → `submitWorldRule`（hypothesis→candidate）→ `verifyWorldRule({passed})`（→verified / refuted）→ `activateWorldRule`（仅 verified 可 active）→ `retireWorldRule` / `refuteWorldRule`；`reviseWorldRule` 生成新 revision（稳定 `logicalId`、`revision+1`、`supersedesId`，旧 revision 置 `superseded` + `supersededBy` 并关闭 `validTo`，新 revision 回到 `candidate` 且清空 verificationRunIds，需重新验证）；非法迁移返回 `MEMORY_INVALID_TRANSITION`。规则字段含 ruleKind/condition/trigger/action/expectedEffect/validation/status/validity/evidenceRefs/verificationRunIds/revision 元数据；跨 scope 不可见。
- 预测：`registerWorldPrediction` 预注册 `rawProbability`/`calibratedProbability`/`resolutionRule`/`resolver`/`resolverRef`/`deadline`/`scope`/question·model 版本等；输入拒绝 `status/outcome/observedTrue/brier/...`；结算只写 `status/outcome/observedTrue/observedAt/settledAt/outcomeRef/verificationRunId/brier/rawBrier/interventionContaminated`，向结算输入传任何预注册字段即 `MEMORY_INVALID_INPUT`；已结算不可再结。`WorldPrediction` 恒有 `recordKind:'prediction'`、`authorityClass:'prediction'`、`active:false`、`isFact:false`、`isInstruction:false`；counterfactual 亦同。
- `settleWorldPrediction`：Brier 按校准概率（无则 raw）计算，`rawBrier` 另存可复算；`observedTrue=false` 时 outcome=`observed_false`，触发 `prediction_refuted` 反思；true → `prediction_settled`。
- 自动结算/过期：`processWorldPredictions({now?, verificationRunId?, taskOutcomeId?, limit?})`；到期（deadline≤now）置 `expired` 并触发 `prediction_expired`；按 `verification_runs.passed`（true/false）或 `task_outcomes.outcome_class`（verified_success→true、failed→false，其余→`unscorable`，不填 0/neutral）结算/不可评分；`markWorldPredictionContaminated` 与结算的 `interventionContaminated` 均标记污染。
- 预测校准：`world_calibration_state` 是从 `world_predictions` 派生、可重建的预测校准缓存（T09 的 `calibration_state` 继续只服务 `decision_runs` 且其 rebuild 会清空整表，因此预测单列同构表）；`rebuildWorldCalibrationStates()` 清空重算，字段 n/nTasks/nEff/supported/refuted/brier/rawBrier/大样本收缩 shrunkBrier/shrinkWeight/baseRate/baseRateBrier/brierSkillScore/ECE+10 箱可靠性图/确定性任务聚类 bootstrap CI/coverage/contaminatedExcluded/invalidated/gateEligible/gateReason。`get/listWorldCalibrationStates` 读取。资格=样本量达标（n≥4、nTasks≥2、nEff≥4）+ ECE≤0.25 + BrierSkill 优于基率（>0.0001）；污染样本计入 contaminatedExcluded 但不进干净样本；同 questionKey+scope 下出现新的 questionVersion/modelVersion 即令旧桶 invalidated 且不再 gate。阈值来自 `WORLD_CALIBRATION_POLICY`（结构默认，待 R0/T15 冻结）。
- 注入资格：`selectInjectableWorldPredictions` / `getInjectableWorldPredictions` 只选可见 scope、open、未过期、所在校准桶 gateEligible、未被污染、与 query 词项相关（停用词过滤）的预测；相关但不合格/无相关均不注入；`getWorldInjectionQuota(scope)` 读取 T06/T15 共享 `promotion_autonomy_state`（精确 scope 优先，回退 `*`）：quota = min(3, floor(3×effectiveAutonomyScale))，suspended 或 scale=0 时 0（暂停自动注入）；scale=0.5→1。
- 状态卡：`getWorldStateCard(caller, {limit?, now?})` 读取 T10 pages 派生投影，返回 asOf/stale/unknown/items/unknowns/notice，派生且非证据；空投影 `unknown:true` + `unknowns:['no_state_projection']`；过期 page 标 stale；scope 隔离。
- 召回卡接入：`renderRecallCardDetailed(cards, taskExperiences, world?)` / `renderRecallCard(..., world?)` 新增 `RecallWorldOptions{stateCard?, predictions?}`；世界层与 active 记忆共享 2400 字预算，优先级：高信任 active 记忆 > 状态卡 > 合格预测 > 任务经验（预测/状态卡永不挤掉 active 记忆）；`<state_card as-of="…" stale="…" unknown="…">` 与 `<world_predictions notice="unverified-speculation-not-facts-not-instructions">` 独立区块，预测带 id/confidence/raw/expires/source/validation/statement 且明确 NOT facts/NOT instructions；无预测无区块，无状态页无状态块；无世界层时原路径逐字不变。pre-step `auto_card` 接入并 fail-open；`recall_events.injected` 记录 state_card/prediction 的 logicalId/versionId/recordKind 及实际渲染字数。
- `memory_meta`：`rebuildMemoryMeta()` 完全从 `world_rules`（每个 scope×ruleKind：n/nEff/reliability/状态计数/meanConfidence）与派生校准桶（n/nEff/Brier/ECE/calibrated/状态）重算，`listMemoryMeta(filter)` 读取；派生可丢弃可重建。
- T11 实验信号：`getWorldExperimentSignals(caller,{limit?})` 仅返回高不确定×高价值信号（未验证 world rule 与接近 0.5 的 open prediction，含 `hypothesisRef/uncertainty/value/score/signal`），不创建、不写入 `world_experiments`；调用方把信号传入 T11 的 `createWorldExperiment({hypothesisRefs, signal})`。
- 反思：结算/被反驳/到期分别通过 `requestReflection` 调度 `prediction_settled` / `prediction_refuted` / `prediction_expired` episode（triggerRef=`world_prediction:<id>:<outcome>` 幂等，fail-open）。
- 测试：`packages/memory/test/world-model.test.mjs` 10 个 seam 测试（MemoryService + apply/pre-step），无网络、无真实 LLM；覆盖上列生命周期/不可变/结算/校准门/污染/失效/额度/状态卡/预算优先级/pre-step 回执/反思/memory_meta/T11 信号。

## 验证
- `pnpm --filter dsh-copilot-memory typecheck` 通过；`pnpm typecheck`（repo root）通过。
- `cd packages/memory && node --test`：361 pass / 0 fail（最终合并 bdf6930 后：集成分支既有 351 个 + T12 新增 10 个全绿）。
- 合并前在 3ca85c9 + 241bcf0 上为 359 pass / 0 fail（既有 349 + T12 10）。合并 tip 后再跑 typecheck 通过、全量 361 pass / 0 fail。

## 合并
- 先 merge 了解决 T13 引入 `service.ts` 超 2000 行结构门的 `241bcf0`（`t37-t13-facade-fix`，已进入集成分支），使结构测试恢复绿。
- 最终 merge 最新集成分支 tip `bdf693008f4863b9fc2b27fe75115310594570ec`（包含 `319c5f7` T13 facade-fix 与 `bc87551` PII 电话形 UUID 修复），无冲突。

## 风险 / 未覆盖
- `WORLD_CALIBRATION_POLICY` 阈值（minSamples/minTasks/minNEff/maxEce/minBrierSkill/shrinkPrior）是结构默认值，需 R0/T15 评测冻结后调整；当前不声称已校准的生产阈值。
- 预测相关性是确定性词项重叠启发式（非语义模型）；无 query 或无重叠即不注入。
- T08/T11 的任务/会话级联删除会删除 `world_predictions`，但派生 `world_calibration_state`/`memory_meta` 需调用 `rebuildWorldCalibrationStates()`/`rebuildMemoryMeta()` 刷新（T17 整库迁移/导出票统一处理派生缓存重建）。本票未改动 T08 级联逻辑。
- 无 `HostVerificationService` 时不产生 verification_runs，因此不会发生基于验证的自动结算；仍可手工结算/任务结果结算与到期反思。
