# Spec #67 补齐轮 3（#89）验收记录：世界模型冲突治理写回、预测自动结算与校准注入 recall

- 日期：2026-12-24（Asia/Shanghai）。
- 基线：`integration/spec-67-rust-core` tip `e501f89`；分支 `g3-world-governance`；worktree `.agents/worktrees/g3-world-governance`。
- 实现提交：`fe305fd`；已合入 integration `d6434b6`（合并提交 `94c7f27`），并继续合入 integration 最新 tip `1441f8e`（合并提交 `d504dd4`）；后续修复 `fbed741`（TS 字段终止分号，适配 golden schema 解析）与 `ac47bee`（Rust equivalence 断言 import）；本验收记录随后文档提交。
- 环境：Windows win32-x64、Node v26.14.0、pnpm 12.25.1、cargo/rustc 1.100.1；`CARGO_BUILD_JOBS=2`、`RUST_MIN_STACK=33554432`。
- 结论：issue #89 三项（冲突治理写回、预测自动结算、校准注入 recall）已实现，并有 Rust 集成测试、真实 napi 往返测试与 host pre-step 测试。本文 §4 如实列出未迁清单，**不宣称 Spec #67 / C-01 fully accepted**，不关闭 issue。

## 1. 交付的真实能力

### 1.1 冲突治理写回（Rust 领域内核，单事务）

- `adjudicate-conflict` 在原有确定性五类裁决表之外，从持久 `commitments` 读取**调用者可见且与裁决 scope 相同**的 claim ref（commitment id）；隐藏/未知 ref 不解析、不泄漏、不产生决定；可见但跨 scope 直接 `MEMORY_SCOPE_INVALID`。claim 缺省的 `validFrom/validTo/assertedAt` 从存储记录补齐。
- 确定性 `winner`：仅在 `apply != false` 时，对映射到真实存储记录的败方（非 temporal 时 `validTo = now`；temporal 时使用 resolution 的 `closedValidTo.to`，体现“新有效观测关闭旧 validTo”，不是裁决时刻）执行 supersede：`commitments.status = superseded`、关闭 validity、追加带 `policy_engine` actor 的 `commitment_revisions` 审计；不删除旧版本，不自动确认/激活胜方。
- `disputed/tie/coexist`：对映射到的双方存储记录置 `disputed`（保留 validTo、不更改 user_confirmed），decision code 使用旧语义：`conflict_preference_tie_retained_both_marked_conflict` / `conflict_value_alternatives_retained` / `conflict_unresolved_disputed_coexist`。
- 每次实际状态变化同时写入持久 `policy_decisions` 行（`decision_kind = demotion`、`applied = 1`、`trigger_kind = conflict_adjudication`、`trigger_ref = conflict case id`、`logicalId/memoryVersionId/fromVersionId/toVersionId = r 的 commitment id`、from/to governance/validity、evidenceRefs、reason、scope），并通过 `decisions` 返回相同字段的 JSON。可用 `MemoryPolicyRequest::AuditPolicy` 读到。
- `learning` control pause（scope 精确命中或 scope-type 通配/global）会**延后**治理写回：仍记录 conflict case，但 `decisions = []`、目标记录不变、不写 policy_decisions；没有伪造决定。ACL：裁决 scope 需写权限，隐藏记录不解析，记录级 `actor_can_write` 二次校验。
- 未把 winner 改写成 active/confirmed（不绕过 confirm/治理）；只对 `candidate/active/disputed` 状态的记录施加该 demotion/dispute，目标已处于目标状态时不重复追加 revision/decision。`apply=false` 不写回、不建 experiment。

### 1.2 预测自动结算（Rust 领域内核，与写入方同事务）

- 写入 `verification_runs` 后（`verification::execute_verification_record` 的事务内）自动按 `verificationRunId` 匹配同 scope、visible、open 的预测：resolver 为 `verification/verification_run/host_verification/verification_pass` 或 `verification:<runId>`，且 `resolverRef` 为空或等于 run.id / contract_id / task_id。
  - run.passed = true → `ObservedTrue`；passed = false → `ObservedFalse`；沿用既有 settle 规则写 `observedTrue/brier/rawBrier/observedAt/settledAt/verificationRunId`（brier 用 calibratedProbability 缺省 rawProbability）。
  - run.passed = null（超时、取消、路径 disabled、无结论的 completed_unverified）→ `Unscorable`（`observedTrue/brier/rawBrier = null`），不谎报 true/false。
- 写入 `task_outcomes`（`evaluation::evaluate_task` 的事务内，含 eval-job 消费路径）后自动按 `taskOutcomeId` 匹配同 scope、visible、open 预测：resolver 为 `task_outcome/outcome/task_result` 或 `outcome:<outcomeId>`，且 `resolverRef` 为空或等于 outcome.id / task_id。
  - outcome_class `verified_success` → true；`failed` → false；其余（completed_unverified/cancelled/corrected/timeout）→ `Unscorable`。
- 自动路径尊重 `pause:prediction`（跳过并写入 skipped）；二次调用/重复触发幂等：已是终态的预测不再变化；每次发生结算后重建 derived calibration 与 memory_meta。
- 显式 `process-predictions` 现在接受并执行 `verificationRunId` / `taskOutcomeId` 两个选项（与原有到期扫描共存）；找不到来源时在 `skipped` 报 `verification_run_not_found` / `task_outcome_not_found`。手动 `settle-prediction` 与 `mark-prediction-contaminated` 的已有语义保留（污染样本不进入 clean calibration sample）。

### 1.3 校准注入 recall（Rust recall + 薄 TS host）

- `recall::execute_recall` 在原有记忆检索/打包之后，用同一 `CallCtx`、同一逻辑时钟（`asOf` 或 runtime clock）、recall 请求真正解析出的 scope 集合调用 `select_injectable_scoped`：继承 calibration gate（gateEligible）、冷门/有效 deadline、query 相关性、autonomy quota/suspended、`pause:prediction`、污染排除、visible/ACL 与 selection limit=3。recall 请求的 scope 收窄会同时限制候选预测（actor 可见但不在请求 scope 的预测不泄漏）。
- 普通 `recall` 与 `recallWithModels` 路径都得到注入结果；rerank 路径在 `finalize_recall` 中用原始 `maxChars` 重新同时打包记忆与预测（warm 候选路径只负责取候选，不绕过原始预算）。
- 预算共享：沿用 Rust 现有字符/token 预算（默认 `maxChars=2400`、`maxTokens`（默认 600）），先按既有规则打包普通记忆项，再从剩余预算打包预测行；`budget.usedChars/usedTokens` 同时计入记忆 excerpt 与预测 text；放不下的预测不注入，`truncated=true` 且 `degraded` 标记 `world-injection-budget-exhausted`。单次卡片中同一 prediction id 最多一次。
- Rust 负责渲染预测行（含 `prediction/open`、statement、id、raw/calibrated 概率、deadline、scope），通过新契约字段 `MemoryRecallResult.worldPredictions: WorldRecallPrediction[]` 返回；每项含 `predictionId/statement/rawProbability/calibratedProbability/deadline/scope/text/chars`。
- 传入 receipt context 时，Rust 的 `RecallReceipt.injected` 同时记录实际注入的预测项：`logicalId/versionId = predictionId`、`recordKind = world_prediction`、`region = world_injection`、`renderedChars = chars`，并正常返回 `recallEventId`。
- TS host 仅薄转发：`memory-lifecycle.onPreStep` 只把 `result.worldPredictions[].text` 追加到同一张 recall 卡（有记忆项或预测项才注入；同 session/turn 的既有去重保留），不实现 gate/预算/渲染。未授权、`pause:prediction` 为真的 scope、污染或未校准/不相关预测都不会出现在 `worldPredictions`。
- 契约双端 + golden：Rust `crates/dsh-copilot-contracts/src/memory.rs` 新增 `WorldRecallPrediction` 与 `MemoryRecallResult.world_predictions`；TS `packages/contracts/src/memory.ts` 同步；`memory-world.ts` 的 `WorldPredictionProcessOptions` 新增 `verificationRunId/taskOutcomeId`。`packages/contracts/golden/v1.json` 更新 `MemoryRecallResult` 样本并新增 `WorldPredictionProcessOptions` 样本；Rust `tests/equivalence.rs` 与 TS schema 测试均校验。

## 2. 改动文件

- Rust 契约：`crates/dsh-copilot-contracts/src/memory.rs`、`crates/dsh-copilot-contracts/src/memory_world.rs`、`crates/dsh-copilot-contracts/tests/equivalence.rs`。
- Rust 领域：`crates/dsh-copilot-memory-core/src/world/conflicts.rs`（claim 解析、治理写回、policy_decisions、learning pause、审计）、`world/mod.rs`（dispatch 与自动结算/recall wrapper）、`world/predictions.rs`（auto-settle、process options、unscorable、calibration/meta 重建）、`world/calibration.rs`（scope 限定的 select_injectable_scoped）、`recall.rs`（调用 select、共享预算、渲染、finalize、worldPredictions）、`verification/mod.rs`（run 写事务自动结算）、`evaluation/mod.rs`（task outcome 写事务自动结算）、`credit/mod.rs`（receipt 记录预测项）、`engine.rs`（recall/models 路径与 receipt 传递）。
- Rust 测试：新增 `crates/dsh-copilot-memory-core/tests/world_governance_round3.rs`（9 个集成测试）；`tests/world_entities_conflicts.rs` 仅适配 process options 的默认字段。
- TS 契约/宿主：`packages/contracts/src/memory.ts`、`packages/contracts/src/memory-world.ts`、`packages/contracts/golden/v1.json`、`packages/memory/src/adapters/memory-lifecycle.ts`。
- TS 测试：`packages/memory/test/memory-core-world.test.mjs` 新增 2 个测试（napi 往返 + host pre-step world 预测转发）。
- 验收记录：本文件。

## 3. 实跑命令与计数（合并最新 integration tip 后的最终树）

在 worktree 先后合并 `d6434b6` 得到 `94c7f27`（无冲突），再合并 integration 最新 tip `1441f8e` 得到 `d504dd4`（`equivalence.rs` 与 `engine.rs` 有冲突，已手工保留双方功能并复跑）；随后修复 `fbed741` / `ac47bee`。最终工作树（HEAD 含本文件提交后）实跑：

| 命令 | 结果 |
| --- | --- |
| `pnpm typecheck` | exit 0 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` | exit 0；JS **123 pass / 0 fail**（contracts 15、architecture-boundaries 11、memory 41、media 56；skipped 0、todo 0） |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` | exit 0；**41 个 test-result 块，192 passed / 0 failed / 0 ignored** |

补充（合并前在 `fe305fd` / e501f89 派生树上的定向证据；合入后续集成分支后最终数字见上表，其中 memory JS 从 38 增至 41、contracts JS 从 11 增至 15 是 integration 新合入的测试）：

- `cargo test ... --test world_governance_round3`：**9 passed / 0 failed**（冲突写回 4、预测自动结算与幂等 2、recall 注入/门控/共享预算 3）。
- `cargo test --manifest-path crates/dsh-copilot-contracts/Cargo.toml --offline`：unit 1 + equivalence 7 全部通过，包含新增 `WorldPredictionProcessOptions` golden 解码/重编码等价。
- `pnpm --filter dsh-copilot-memory test`：release native addon 构建成功（cargo release 2m27s），memory JS **38 pass / 0 fail**。
- 未把构建产物（`target/`、`packages/memory/native/*`、media worker 二进制）加入 git。

新增 Rust 测试覆盖：winner 写回 + policy_decisions + revision 审计；tie 双方 disputed 且不绕过 confirm；learning pause/隐藏 ref/foreign ACL 不写回且不伪造决定；temporal 用 `closedValidTo.to` 关闭旧窗口；verification pass/fail/timeout 自动结算且幂等与未找到来源诚实 skipped；task outcome 自动结算且非匹配 resolver 保持 open；recall 注入 + 2400 共享预算 + receipt 预测条目；scope/pause/contamination/relevance/calibration 门控 + 窄 scope 排除；预算不足时不超预算并 degraded 标记。新增 JS 测试覆盖：真实 addon 的 conflict 决定写回（superseded/validTo）、calibrated prediction 经 recall 返回 `worldPredictions`、新 process-predictions 字段经 napi 往返、host pre-step 将 Rust 渲染文本追加到 recall 卡且同 turn 不重复。

## 4. Round 3 时未达成 / 未验证 / 风险（Round 4 W2 已清零，见 spec-67-round4-w2.md §1/§4）

1. **C-01 仍未 fully accepted**：本票只交付 #89 的世界治理切片；旧 TS 的 `autoAdjudicateNewRecord`（新记忆准入时自动 temporal 裁决）、world experiment 执行/结果回写（仍仅 create/list/get）、实体抽取/索引（`extractEntityMentions`）等仍未迁；#55–#66 未触碰。
2. **冲突 claim 解析范围**：只按 commitment id 解析；旧 TS 的 memory versionId（历史快照 id）语义未迁（Rust commitments 没有独立 version id 表，revision 号不等于旧 version id）。Rust commitments 没有 `authority_class` 列，未从存储记录补 authority；调用方未给 authority 时仍按既有默认 `model_inference` 评估，不伪造存储字段。
3. **冲突写回范围**：只做 demotion/dispute（winner 使败方 superseded 并关闭 validTo，tie/disputed/coexist 置 disputed）；不做 winner 的自动 confirm/激活；非 `candidate/active/disputed` 记录不施加转换且不返回 decision；`apply=false` 不写回；重复裁决若目标已是目标状态不重复追加 revision/decision（避免重复审计，但不会返回“已满足”的 decision 记录）。learning pause 时 conflict case 仍落库、decisions 为空、目标不变；没有额外的“deferred reason”字段。
4. **预测自动结算触发面**：自动触发只在 Rust verification run 记录写入与 EvaluateTask task outcome 写入（含 eval job 消费）这两处事务内；没有旧 TS 的 `schedulePredictionReflection`（reflection 调度未迁）；未消费外部 verification 事件。task outcome 自动结算沿用旧语义要求预测 scope 等于 outcome scope（通常 task scope），project 级 open prediction 不会被 task-outcome 写入自动结算。`Settlement.via` 仍未落库；explicit process-predictions 不新增 actor 写权限模型之外的校验。
5. **recall 注入边界**：共享预算按既有字符/token 近似，记忆项先占用、预测只使用剩余预算；只能返回 Rust 已渲染的字段（未含 resolutionRule 等全部预测字段）。跨 turn 没有持久“已注入”抑制（与普通记忆一样每 turn 可再次注入），只保留 host 的 per-session/turn 去重与单卡片去重。credit/attribution 流程仅把预测写入 receipt 的 `injected` 观测项（`world_prediction/world_injection`），未扩展预测作为 version 引用参与 credit settlement/负信用等下游归属；`memory_search` 工具不渲染 `worldPredictions`（只有 recall 结果与 pre-step host 转发）。`recallWithModels` 的 rerank + world 预测 re-budget 路径仅有代码路径覆盖，未加专门集成测试（风险项）。
6. **契约/兼容**：只新增了本次需要的字段与样本；其他 world/recall 复杂 DTO 仍无完整 golden 覆盖。TS `WorldPredictionSelectionOptions.now` 字段仍未在 Rust 实现（既有差异）。未复活或双写任何旧 TS 领域实现；TS 只做薄转发。
7. **未做真实宿主/跨平台验收**：本轮未跑真实 DSH clean-profile / Electron、设置页 UI、崩溃/热重载/取消故障注入、Linux/macOS/Node 22.18、CI、签名；bootstrap CI 仍为 null（既有）。真实世界模型提供方/凭据未内置。


## 5. Round 4 W2 清零记录（#105，2026-12-25）

Round 4 W2（issue #105，worktree r4-w2-world-task）已逐项关闭 §4 中本域缺口，详见 `docs/acceptance/spec-67-round4-w2.md`：
1. §4.1：world experiment 执行器/验证运行证据回写已实现（host VerificationCommands 端口 + 单事务 verification run/experiment/evidence）；`autoAdjudicateNewRecord`（confirm 后自动 temporal 裁决）与旧 versionId 别名（`<logicalId>@rN`，revision 必须存在）/缺省 authority 从存储记录派生均已实现。实体抽取/索引（`extractEntityMentions`）不属于 #105 列出的 W2 条目（计划 §3 W2 不含）。
2. §4.2：claim ref 别名与 authority 已补齐；未知/跨 scope/hidden ref 仍不解析不写。
3. §4.3：保留的治理边界（winner 不自动 confirm/激活、apply=false 不写、重复裁决幂等、learning pause 延迟）为设计语义而非 deferred。
4. §4.4：`schedulePredictionReflection` 已迁为持久 reflection_episodes 调度（settled/refuted/expired，triggerRef 幂等、可被后续 reflect 复用），见 spec-67-round4-w2 §1.4；`Settlement.via` 非验收承诺字段（调用方提示），不影响 outcome/credit 路径。
5. §4.5：跨 turn 注入去重已持久化（world_prediction_injections + recall/sessionId）；预测信用下游已接通 attribution→credit→world_prediction_credits 并在 receipt 保留 world_prediction/world_injection 观测；rerank+world 预算路径已有集成测试。memory_search 工具不是自动注入面（仅 recall/pre-step 注入），属设计边界。
6. §4.6：W2 新增/修改 DTO/action/字段全部补 golden/v1.json 样本与 Rust `round4_golden.rs`/TS `schema.test.mjs` 断言（zero-uncovered 6/6 通过），见 spec-67-round4-w2 §2。
7. §4.7：真实宿主/跨平台验收归 W5/W7（#108/#110），不再作为 W2 遗留；W2 的 Rust+JS 测试与定向实跑归档于 spec-67-round4-w2。
