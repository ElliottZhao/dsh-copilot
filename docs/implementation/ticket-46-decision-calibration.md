# T09 / ticket #46 — 可插拔 Decision Model 适配器、DecisionRun 与校准

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 父 spec：#37（自递归记忆改进）；能力合同：CAP-11（Decision model 层）
- 实现分支：`t37-t09-decision-calibration`
- schema：保持单一 v9→v10 迁移（`CURRENT_SCHEMA_VERSION = 10`）。`decision_runs`、`calibration_state` 的 DDL 位于 `src/decision-schema.ts` 并追加到 `ledger.ts` 的既有 version 10 SQL；未新增 v11，也未改动 T02/T03 的表与公共记录类型。

## 公共契约

- `MemoryDecisionModel.judge(request)`：可插拔闭集判断适配器；保留 Hindsight 或自托管等同类实现的可替换性。首版 `SiliconFlowDecisionModel` 调用 `POST <decisionModelEndpoint>/v1/systemone`，支持 `noul` / `choice` / `score`、`abstain`/`unknown`、多问题批量请求和严格响应校验。
- `MemoryService.judgeDecision(input)`（别名 `decide`）：经公共 `ctx.copilotMemory` 使用；只回答预定义答案空间，不生成自由文本、不替代硬验证/因果。
- `MemoryService.registerDecisionModel(provider)`：注册自定义 `MemoryDecisionModel`；配置 `decisionModelEnabled` / `decisionModelProvider` / `decisionModelModel` / `decisionModelEndpoint` / 超时与重试均为非敏感 volatile 配置。默认 `Kev-4b` 只是可替换默认值，不是规范偏好；`SemIf`、其他模型、端点或自定义适配器均由 R0/调用方选择。
- 公开读取/治理：`getDecisionRun`、`listDecisionRuns`、`recordDecisionOutcome`、`getCalibrationState`、`listCalibrationStates`、`rebuildCalibrationStates`、`getDecisionCalibrationPolicy`、`setDecisionCalibrationPolicy`、`getDecisionModelStatus`（亦在 `getStatus().decisionModel`）。
- `SiliconFlowDecisionModel`、`ExternalDecisionModelRuntime` 及全部 decision 类型/常量为包公共导出。

## 决策运行与门控

- `decision_runs` 记录：questionKey/type、model/provider、generator、questionVersion、rubricVersion、scope、task/session/turn/recallEventId/traceId、`stateHash`、`inputHash`、原始与校准预测分存（`raw` / `calibrated`，并保留顶层 probability/choice/score）、threshold、abstain、advisory decision、calibrationId、fallbackUsed/fallback、intendedUse、gateEligible/applied/applyReason、latency、usage 三 token、outcome/errorCode、observed label/split/cluster/independence 字段。
- 未校准（无 fit 校准器）、raw 行、样本不足（n<2 或未达显式策略最小样本）、策略未冻结（默认结构值 `structural-r0-not-frozen`，`frozen:false`）均不得 gate；即使显式策略门槛很低，单 trial（n<2）也不得 gate。
- 只有显式 `frozen:true` 策略、指定 split（默认 heldout）、足够的 n/nTasks/nEff、已校准模型输出、满足 proper-score 条件（必须给出 `maxProperScore` 或 `minBrierSkillScore`；ECE 仅可作附加诊断条件，单独 ECE 不能 gate）时，`intendedUse:'gate'` 才 `applied:true` 并产生 `effectiveDecision`；`analysis/display` 永远只给建议，`effectiveDecision:null`。
- 请求失败/超时/限流/无凭据/响应畸形/门控跳过绝不伪造概率/选择/分数：raw/calibrated 为 null，默认回退到 `abstain`（无模型判断）；调用方可选提供确定性规则闭合 fallback，会被单列且永不 gate。

## 外部门控、缓存、预算与成本

- 外部门控：`decisionModelEnabled`、`externalInference`、`externalInferenceOffScopes`（由 scope 推导 type/type:id，以及调用方 scopeKeys）、凭证存在性、secret-like state/指令/选项拦截、state 最大序列化字符数限制。失败/跳过不会发 fetch；决策 run 与 inference_costs 只保留 hash、计数与稳定错误码。
- 只有成功结果进入 inputHash 缓存：`decisionModelCacheMaxEntries=0` 关闭；查询只认成功 raw 行，最多保留最近 N 个不同成功 inputHash；缓存命中写独立 `cache_hit` run，不重复计费/令牌（保持 unknown/null），失效结果不缓存。inputHash 纳入适配器 id/provider、model、question key、instructions/criteria、question/rubric version 与 stateHash。
- 预算：`decisionModelMaxCallsPerTask`（默认 64，0 关闭）限制每任务真实模型调用（失败也计，跳过/缓存不计）；`decisionModelMaxTokensPerTask`（默认 0 关闭）按已知 totalTokens 限制。耗尽只 skip 并标注 `decision-budget-exhausted`，不伪造判断。
- 成本合同：所有外部调用写共享 `inference_costs`；decision 调用 purpose=`decision_model`，background LLM 沿用既有网关，embedding/rerank 适配器通过同一 cost sink 写入 purpose=`embedding`/`rerank`。无 usage 时 token 保持 null，已知 input/output 才求和，跳过/失败/超时独立 outcome 行，总成本按行互斥不重复；决策缓存命中不写成本行。

## 校准与正确评分

- `calibration_state` 为可重建派生表：分桶键包含 model、generator、predicate（questionKey）、type、scope、questionVersion、rubricVersion；按 split（fit/calibration/heldout）与 rawCalibrated（raw/calibrated）分行隔离；字段含 n/nTasks/nEff/independentTrials/abstainCount、estimator、properScore/value、baseRate、brier/BSS、log-loss/multiclassBrier、mae/rmse/crps、ordinalBrier、intervalCoverage、ECE、reliabilityBins（10 个等宽箱，含各箱 n/meanConfidence/observedRate）、聚类 bootstrap CI（按 clusterKey/task 聚类，确定性 200 次重采样的 95% 百分位区间）、contaminatedExcluded、invalidated/reason、window、gateEligible/reason。
- Proper score 按输出类型：二值 noul→Brier + BSS；多类 choice→log-loss + multiclass Brier；序数 score→Ordinal Brier + MAE + interval coverage；连续 score→CRPS + MAE + RMSE。ECE 仅二值/多类概率校准诊断并始终与 proper score、可靠性分箱、聚类 CI 同报。
- 独立 trial：按 taskId + independenceKey 去重（重复曝光/重复判断不增 n）；nEff=(Σd)²/Σd² 支持预注册独立性折扣 `independenceWeight`。被干预/污染标签（`interventionContaminated:true`）只计 `contaminatedExcluded`，不进入分数/后验。
- 校准器只用 fit split 且无污染标签拟合：noul 为带先验直方图+单调 PAV，choice 为逐类直方图后归一并重选，score 为最小二乘仿射（序数裁剪到等级区间）；校准预测单独存储，不覆盖 raw。模型/题型/生成器/版本/scope 不同桶不跨用；同桶出现更新的 question/rubric version 后旧版本校准行自动标 `invalidated`、`calibration-invalidated` 且不可 gate；重建结果一致。

## 验证（离线，零真实网络）

```sh
pnpm --filter dsh-copilot-memory build
pnpm --filter dsh-copilot-memory typecheck
node --test test/decision-calibration.test.mjs test/decision-calibration-metrics.test.mjs test/decision-inference-costs.test.mjs  # 在 packages/memory 下
pnpm test   # 全量 memory 套件
```

新增测试只通过 `apply(ctx, config)` 宿主接缝与 `MemoryService` 公共契约验证：`test/decision-calibration.test.mjs`（SystemOne noul/choice/score/adapter 批量/严格解析/abstain/超时/429 重试/无凭据/externalInference/offScopes/secret/size/预算/缓存边界/可配置模型端点/禁用/自定义 provider）、`test/decision-calibration-metrics.test.mjs`（proper scores、ECE 可靠性箱、聚类 CI、污染排除、fit/heldout 隔离、校准器、显式冻结策略 gate、模型/版本分桶与失效、单 trial）、`test/decision-inference-costs.test.mjs`（embedding/rerank 通过宿主 runtime 写共享 inference_costs 与失败/未知 token 行）。

## 剩余风险/边界

- R0 数值门槛尚未冻结：默认结构策略 `frozen:false` 恒不 gate；任何真实启用 gate 前必须先由 R0 评测冻结策略 id/最小样本/ECE/proper-score 门槛并持久化该策略。SystemOne 为官方 Alpha、免费/可能调整；尚未在真实网络跑校准/对比评测，测试全部使用确定性假响应。
- 当前校准器是确定性轻量估计器（直方图/仿射），用于打通记录、评分、隔离与门控；不是完整的 R0 温度/等渗/分位校准或跨仓库统计协议。生产真实结论仍需 heldout、盲化、多重比较与样本量流程。
- 每次 judge/outcome 触发派生 `calibration_state` 全量重建，适合当前规模；超大账本若要在线高频调用需增量/异步重建优化。
- 嵌入/重排成本行目前覆盖每次逻辑外部调用的 provider/model/tokens/latency/outcome，但不含任务/会话/召回上下文（既有工具调用面未向 provider 传递这些字段）；后台 LLM 成本沿用既有上下文参数。
- SystemOne choice/score 官方文档的字段细节有限，适配器对闭集字段做严格校验并接受多种已知形状；若官方 Alpha 协议变化需在独立适配器内更新，不影响门控/记录/校准契约。
