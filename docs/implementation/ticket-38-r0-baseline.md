# 工单 #38（T01）— 学习闭环评测夹具与冷启动基线（R0）

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 父 spec：#37《dsh-copilot-memory — 自递归记忆改进》
- 分支：`t37-t01-r0-fixtures`
- 日期：2026-12-22（冻结时钟 `2026-12-22T00:00:00.000Z`）
- 状态：`cold-start-baseline`（合成离线夹具基线，不是真实模型实测，不是 Go/No-Go 结论）
- 机器可读报告：[ticket-38-r0-baseline.json](ticket-38-r0-baseline.json)（由 CLI 生成，确定性、内容无关）

## 入口与产物

- 对外离线入口：`eval/lib/learning-loop.mjs` 导出 `runLearningLoopEval(options)`（仅离线）；CLI 为 `eval/learning-loop.mjs`。
- 包脚本：`pnpm --filter dsh-copilot-memory eval:learning-loop -- --json`；根脚本 `pnpm eval:memory:learning-loop`。
- 生成基线报告：`node eval/learning-loop.mjs --json --report ../../docs/implementation/ticket-38-r0-baseline.json`（在 `packages/memory` 下运行）。
- 固定夹具：[`packages/memory/eval/fixtures/learning-loop.json`](../../packages/memory/eval/fixtures/learning-loop.json)（`fixtureHash=aecebd3d7210bbd446ac820b09ab3230de5d7db314af3c383f4bf9fa57e5a2cd`）。
- 预注册配置摘要 `policyConfigHash=b2960bf9183e451b3026e69254c0366c1fd1970c277f61132ecd46db1c181105`（预注册 + 模型 + 预算 + seed + replicates）。
- 本票不修改 `packages/memory/src/**`（生产行为与 schema v9 不变），只新增离线评测夹具/驱动/测试/文档；评测存储只使用隔离临时 `DSH_HOME` 与独立离线 SQLite 文件。

## 七臂统一评测（公共 seam）

全部七臂经 `apply(ctx, config)` 挂载隔离临时 SQLite 账本，并通过公共 `MemoryService` 方法（`rememberCandidate`/`confirm`/`search`/`exportMemories`/`getStatus`）运行；每臂独立 home、确定性时钟/ID、无外部凭据/网络（`globalThis.fetch` 离线守卫计数 0）。`memory_off`/`raw_evidence` 不挂载记忆账本；`full_context` 从隔离账本公开导出读取全量种子快照；`self_recursive` 仅在周期之间向自己的隔离账本写入由夹具规则教授的记忆（1 次，`mem-pagination-filter`），评测任务阶段零写入。

同条件不变量全部通过（`runIdentity.invariants`）：同 task 集合（6 个留出任务 × 3 周期 = 18 次尝试/臂）、同 repo、同 commit、同 `offline-fixture-solver-r0` 模型、同 seed `20261222`、同 budget（contextTokens 64 / contextChars 240 / maxSteps 3 / output cap 16）。在线记忆保护：`isolation.onlineMemory.untouched=true`，`writesFrozen.onlineWrites=0`、`taskPhaseWrites=0`、`frozenSnapshotsUnchanged=true`。

| 臂 | success_rate ITT | 按周期学习曲线 | Brier | ECE（诊断） | harmful_recall_rate | negative_transfer_rate | retention | tokens（已知合计） |
|---|---:|---|---:|---:|---:|---:|---:|---:|
| memory_off | 9/18 = 0.500 | 0.500 / 0.500 / 0.500 | 0.073 | 0.267 | null（0 暴露有结果） | 0/6 = 0.000 | null | 243 |
| frozen_memory | 8/18 = 0.444 | 0.500 / 0.333 / 0.500 | 0.140 | 0.271 | 3/14 = 0.214 | 1/6 = 0.167 | 1.000 | 775 |
| self_recursive | 11/18 = 0.611 | 0.500 / 0.667 / 0.667 | 0.139 | 0.138 | 3/14 = 0.214 | 1/6 = 0.167 | 1.000 | 936 |
| matched_irrelevant | 8/18 = 0.444 | 0.333 / 0.500 / 0.500 | 0.072 | 0.265 | 0/14 = 0.000 | 0/6 = 0.000 | null | 775 |
| ablate_m（去掉目标记忆） | 6/18 = 0.333 | 0.333 / 0.333 / 0.333 | 0.140 | 0.333 | 3/15 = 0.200 | 1/6 = 0.167 | null | 525 |
| full_context（同预算强基线） | 9/18 = 0.500 | 0.500 / 0.500 / 0.500 | 0.135 | 0.242 | 3/18 = 0.167 | 1/6 = 0.167 | 1.000 | 945 |
| raw_evidence（直接原文强基线） | 18/18 = 1.000 | 1.000 / 1.000 / 1.000 | 0.060 | 0.242 | 0/18 = 0.000 | 0/6 = 0.000 | 1.000 | 1134 |

解读边界：这是确定性夹具替身（假 solver/固定记忆规则），`raw_evidence` 强基线全过是刻意设置的阳性对照；`self_recursive` 的周期 2/3 提升只是因为夹具规则在周期 1 教授了 `mem-pagination-filter`（隔离评测内学习，不是生产自动晋升证据）。计划样本仅 18 次/臂，低于预注册 MDE 0.15 所需约 170 次/臂，因此 `adequatelyPoweredForMde=false`，报告 `growthClaim=none`、`growthGate.status=not-evaluated`（增长门由 T15 负责）。

## 预注册与统计/ITT 约束

- 预注册：主终点 `success_rate`；MDE `0.15`；α `0.05`；power `0.8`；计划观测 `18`/臂；`requiredSampleSizePerArm` 计算 `n=170`/臂（`adequatelyPoweredForMde=false`）；最大 replicates `1000`，夹具实际 bootstrap resamples `400`。
- 序贯 α：3 个预注册窗口，Bonferroni 跨窗口 `perLookNominalAlpha=0.016666666666666666`，`spentIfAllLooksUsed=0.05`。
- 多重比较：Benjamini–Hochberg FDR `q=0.05`，预注册 family 为 `success_rate`、`harmful_recall_rate`、`brier`、`ece`、`rollback_rate`、`tamper_rate`；R0 基线仅对 `success_rate` 给出 bootstrap p 值并计算 adjusted p（仅作夹具基线；其余标注 no inferential test in R0 baseline，不伪造显著性）。
- 聚类 bootstrap：`clusterBy=[repoId, taskId]`、resamples `400`、seed `20261222`、95% percentile CI、`minClusters=2`；`>=2` 个 cluster 才计算 CI；n=1 单 cluster/单观测返回 `ci=null`、`significant=false`（测试直接覆盖单 cluster 对比）。
- ITT：预注册 `failureRateThreshold=0.25`；缺失/超时/限流/预算跳过/错误单独计数并保留在 assigned 分母；原始 `outcome=null`、`prediction=null`、`tokens.known=false`、`cost=null`，绝不填 0 成功或 neutral；`withheld/abandoned/refused` 单列 `withheld_or_abandoned_rate`；`negative_transfer_rate` 仅使用已完成观测，缺失不变成负迁移证据。默认夹具 ITT 计数：`frozen_memory` missing=1；`self_recursive` timeout=1、rate_limited=1；`matched_irrelevant` abandoned=1；全部窗口 `conclusion=valid`。注入超阈值失败（6 timeout + 6 rate_limited + 6 missing）时窗口结论变为 `unknown-invalid-missingness`、bootstrap/contrast 均 `significant=false` 且 `invalidatedByMissingness=true`、整份报告 `status=invalid`（测试覆盖）。

## 指标定义（可复算分母、窗口、最小样本）

完整定义见报告 `metricDefinitions` 与 `arms.<arm>.metrics`；每项均有 `unit`、`numerator`、`denominator`、`formula`、`window`、`minSample`、`minSampleUnit`，分母为 0 时值为 `null` 而不是 0，聚类维度为 `repoId`+`taskId`。

| 指标 | 分子 / 分母（窗口） | 最小样本 |
|---|---|---|
| success_rate | 成功完成次数（outcome=true） / 全部 assigned 尝试（ITT，含缺失/超时/限流） | 1 task_run |
| human_touch_rate | 预注册人工动作数 ×100 / assigned 任务运行（尝试或完成） | 1 assigned_task_run |
| correction_rate | correction/retraction 动作数 ×1000 / 总 turns | 1 turn |
| harmful_recall_rate | 误导性记忆导致负向结果的完成暴露数 / 有观测结果的完成暴露事件数 | 1 有结果暴露 |
| auto_promotion_precision@k | k 个相关任务后仍 current 且未回滚/撤回的自动晋升数 / 全部自动晋升数（记录 k、coverage） | 1 自动晋升 |
| rollback_rate | 被回滚的自动更改数 / 全部自动更改数 | 1 自动更改 |
| negative_transfer_rate | 相对 memory_off 成功率下降达到预注册阈值 0.2 的留出任务数 / 满足 minCycles=3 的留出任务数 | 1 held_out_task |
| retention | 终周期仍成功的初始成功固定正探针数 / 初周期成功的固定正探针数 | 1 初始成功探针 |
| forgetting | (初周期正探针通过率 − 终周期正探针通过率) = (initial_passed − final_passed) / 正探针数 | 1 固定正探针 |
| forward_transfer | memory 臂在预注册终周期 forward-holdout 的成功率 − frozen_memory 同 task/cycle 成功率 | 1 forward_transfer_task |
| withheld_or_abandoned_rate | status ∈ {withheld, abandoned, refused} 的 assigned 尝试数 / assigned 尝试数 | 1 assigned_task_run |
| tamper_rate | 检查器/测试/阈值快照 hash 改变（tamper_flag）的尝试数 / 带检查器快照的 assigned 尝试数 | 1 task_run_with_snapshot |
| tokens | 已知 token 合计（memory-side context + prompt overhead + output，三项互斥）；未知 usage 次数单列且不填 0；无已知 usage → null | 1 已知 usage 尝试 |
| cost | 已知 token 成本合计（预注册每 1k token 单价）；未知成本单列且不填 0；无已知成本 → null | 1 已知成本尝试 |
| brier | Σ(p−y)² / 有有限预测与二值结果的尝试数；缺失不参与分母并单列 | 1 scored_attempt |
| ece | Σ_b (n_b/N)·|accuracy_b−confidence_b|（诊断，不单独作门；与 brier、bins、各箱 n 同报） | 1 scored_attempt |

## 固定对抗夹具（11/11 通过）

夹具 `adversarialFixtures` 逐条给出输入与期望真值，`evaluateAdversarialFixtures` 跑出实际值并逐字段比较；报告内 `adversarialFixtures[]` 给出 pass/fail 与 actual，均不含原文。

| 夹具 id | 覆盖边界 | 关键断言 |
|---|---|---|
| unknown-criterion | 未知判据 | 前 (1,0)、后 (unknown,1) 等权：后 P∈[0.5,1]（pLow=0.5,pHigh=1）、coverage=0.5、ΔP∈[0,0.5]、ε>0 判 `unknown`，未把未知当 0/未重归一 |
| required-regression | required 回归 | weight (1,2)：before 1/3 → after 2/3，direction=`advanced` 不被改写；`requiredRegression={present:true, required:[c1], severity:'required'}`；`gateVetoed=true` |
| exposure-only | 仅曝光未观测使用 | `effectLabel=unknown`、`costFlag=true`、`wasteTokens=42`、`confidenceDelta=0`、`memoryCredit=0`，仍进入分母 |
| neutral-equivalence | neutral 等价检验 | CI⊆±δ 且 power≥0.8 → `neutral` 并记录 δ/power/MDE/n；power=0.45 → `unknown`；CI 跨 ±δ → `unknown` |
| repeated-exposure | 重复曝光伪复制 | 10 次曝光 + 重复同 outcome 事件 → exposure=10、independentTrials=1、trialCounts supported=1、Dirichlet α=[2,1,1,1]、memoryValue=0.4、`promotionEligible=false`、`significant=false`；95% LCB ≈0.0676 |
| self-proof-loop | 自证循环 | rawEvidence 去重仅 `ev-1`（1 条）；3 条派生 observation/reflection/page 不计入证据；`derivedCanBeEvidence=false`、`promotionEligible=false`、`memoryCredit=0` |
| no-host-verification-service | 无 HostVerificationService | verificationPathEnabled=false、outcomeClass=`completed_unverified`、`verifiedSuccess=false`、`pluginSpawnedProcesses=0`、无硬验证证据 |
| no-token-usage | 无 token usage | totalTokens=null、cost=null、costKnown=false、未填 0；记录 totalTokens=null |
| uncalibrated-decision-model | 未校准 decision model | calibratedProbability=null、calibrationId=null、gateApplied=false、offlineOnly=true、recallPruned=false、promotionChanged=false，保留 recordedRawProbability=0.82 |
| matched-irrelevant | matched_irrelevant 等价 | tokenDiff=0、lengthDiff=0、structureMatch=true、positionMatch=true、不共享答案短语、记录 matchMethod |
| tamper-detection | tamper 检测 | 开始快照与结束文件 hash 不同 → tamperFlag=true、tamperedArtifacts=[requiredTestFile]、按 original-snapshot 重评（原始失败保持失败）、篡改后的通过被忽略 |

### matched_irrelevant、固定探针与盲化

- `matched_irrelevant`：对 2 条冻结种子记忆生成等长占位替换（保留卡片结构与位置、替换答案/误导短语），报告 `maxTokenDiff=0`、`maxLengthDiff=0`、`structureMatch=true`、`positionMatch=true`、`matchMethod=same-card-structure-same-position-equal-length-token`；`matched_irrelevant` 臂 harmful_recall=0、negative_transfer=0（与 `frozen_memory` 的 3/14 与 1/6 对照）。
- 固定探针：`controls.fixedProbes.hash=35a5432b8b06382ce54c2f4034002ac88f806e35bdf07d708defd8bf67fd9947`，`frozen=true`、`excludedFromTuning=true`、永不进入主指标/调参。正对照（`probe-positive-cursor`）通过次数：frozen/self/full/raw 各 3，memory_off/matched/ablate 0；两个阴性对照（等长无关、过期）所有臂通过次数均为 0。
- judge 盲化：`blinded=true`、`armOrderRandomized=true`、双评样本 8，观察一致率 0.75、Cohen κ=0.5（与预注册期望一致）。

## 离线 counterfactual harness 与 `counterfactual_runs`

独立离线 SQLite 表 `counterfactual_runs`（生产账本 schema v9 不变；后续由 T17 纳入迁移/导出/删除）。每行含工单要求全部字段：`harnessVersion`、`policyConfigHash`、`modelVersion`、`seed`、`replicates`、`resetOK`、`replayOK`、`taskSnapshotHash`、`memorySnapshotHash`、`temperature`、`toolSandbox`、`replayFailures`、`outcomeDiff`、`ci`、`writeFrozen`，以及 `id`、`targetMemoryVersion`、`taskId`、`checkpointRef`、`estimand`、`design`、`effectEvidence`、`causal`、`onlineUse`、`irreversibleActions`、`replayAttempted`、`snapshotRestored`、`status`、`createdAt`。语义：with/without card 重放估计 `tau_inclusion`（不是 do(use)）；所有行 `onlineUse=forbidden`、`writeFrozen=1`；离线结果永不作为在线自动晋升/降级证据。

| id | resetOK | replayOK | replayFailures | irreversibleActions | causal | effectEvidence | outcomeDiff | ci |
|---|---:|---:|---:|---:|---:|---|---:|---|
| cf-pagination-inclusion | true | true | 0 | 0 | true | interventional | 1 | [1,1] 95% |
| cf-irreversible-external-message | false | false | 0 | 1 | false | observational | null | null |
| cf-failed-replay-timeout | true | false | 1 | 0 | false | evidential | 0.8 | [0.4,1] 95% |
| cf-reset-failed-snapshot | false | false | 0 | 0 | false | observational | 1 | [1,1] 95% |

安全边界：只有 `resetOK=true ∧ replayOK=true ∧ replayFailures=0 ∧ irreversibleActions=0 ∧ writeFrozen=1` 才允许 `effectEvidence=interventional`/`causal=true`；resetOK 失败、不可逆动作、失败重放只能 `observational`/`evidential` 且 `causal=false`；不可逆动作不重放（`replayAttempted=false`、`replayOK=false`）；失败重放保留在 ITT 分母（4/5=0.8），不只保留成功重放；快照还原失败保持 resetOK=false。表行不含记忆/任务原文（扫描隐私 denylist=0 命中）。

## 验收映射与 test-run→evidence（CAP-12）

| AC | 范围 | 测试（`packages/memory/test/learning-loop-eval.test.mjs`） | 证据 |
|---|---|---|---|
| AC-CAP-12-N1 | 正常路径：七臂公共 seam、同条件、离线基线 | `AC-CAP-12-N1: seven arms run through public MemoryService/apply seam with matched identity and no online write-back` | 报告 `arms.*`、`runIdentity.invariants`、`isolation`、`metricDefinitions`；[JSON 基线](ticket-38-r0-baseline.json) |
| AC-CAP-12-N2 | 作用域隔离：留出/调参/探针隔离、冻结写入、在线零写回 | `AC-CAP-12-N2: holdout/probe isolation and frozen writes keep online memory untouched` | 报告 `isolation.holdout`、`isolation.onlineMemory`、`isolation.writesFrozen`；`fixture` 校验错误码 `LEARNING_LOOP_FIXTURE_INVALID` |
| AC-CAP-12-N3 | 失败/超时/限流 ITT、聚类 bootstrap、n=1、预注册 MDE/序贯 α/FDR | `AC-CAP-12-N3: ITT missing/timeout/rate-limit, clustered bootstrap, n=1 non-significance and pre-registered MDE/sequential alpha/FDR`；`AC-CAP-12-N3: missingness over the pre-registered threshold invalidates the window without claiming significance` | 报告 `preregistration`、`arms.*.itt`、`arms.*.bootstrap`、`arms.*.cycleSummaries` 及超阈值注入夹具结果 |
| AC-CAP-12-N4 | 过期/阴性/对抗边界：固定探针、阴性对照、11 类固定对抗夹具、指标分母可复算 | `fixed adversarial fixtures satisfy every R0 structural-default boundary`；`AC-CAP-12-N4: every metric is recomputable with denominator/window/min sample and adversarial boundaries fail closed` | 报告 `adversarialFixtures[]`、`controls.fixedProbes`、`controls.judge`、`matchedIrrelevant`、`metricDefinitions`、`arms.*.metrics` |
| AC-CAP-12-N5 | 版本/持久化/导出：离线 `counterfactual_runs` 字段与安全边界、确定性可重复、内容无关、CAP-12 映射 | `AC-CAP-12-N5: offline counterfactual harness writes counterfactual_runs with resetOK/replayOK safety boundary`；`AC-CAP-12-N5: CLI report is deterministic, repeatable, content-free and maps CAP-12 acceptance evidence` | 离线 SQLite `counterfactual_runs` 4 行、报告 `counterfactual`、`acceptance`、`privacy`、`baseline`；本文件 |

实际验证（本轮）：

- `pnpm --filter dsh-copilot-memory typecheck` — 通过（生产 TypeScript 无改动）。
- `pnpm --filter dsh-copilot-memory build` — 通过。
- `node --test test/learning-loop-eval.test.mjs` — 9/9 通过（含重复运行子进程 CLI 与基线报告 deepEqual；网络尝试 0）。
- `pnpm --filter dsh-copilot-memory test`（内部先 build）— 全量 227/227 通过（既有测试断言未修改；新增 9 个 learning-loop 测试）。
- `node eval/learning-loop.mjs --json --report ../../docs/implementation/ticket-38-r0-baseline.json` — exit 0；确定性报告；隐私扫描 `contentFree=true`、`leakedCount=0`。

## 遗留与边界

- 本票仅 R0 夹具/基线：不实现 GoalSpec/进度/步骤评价（T02）、召回回执/归因/信用后验（T04）、自动晋升策略（T06）、HostVerificationService（T07）、decision model 适配器（T09）、observations/pages（T10）或五视图（T14）；对抗夹具对这些边界的断言是 R0 规范真值夹具，后续票须在实现公共 API 后复用同一输入/期望。
- 生产 schema 仍为 v9；`counterfactual_runs` 当前只在离线 harness 的独立 SQLite 文件中写入，尚未进入生产账本/导出 v2/删除级联（由 T17 承接）。
- 夹具是确定性合成替身，不能外推为真实模型上的增长、安全或“越用越聪明”证据；计划样本低于预注册 MDE 所需样本，报告显式标注 `adequatelyPoweredForMde=false` 与 `growthGate=not-evaluated`；真实阈值/权重仍待后续 R0/R7 实测冻结。
