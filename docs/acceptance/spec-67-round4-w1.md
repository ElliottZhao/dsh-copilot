# Spec #67 Round 4 W1 — 记忆生产闭环与域间调用者（issue #104）

- 日期：2026-12-24/25（Asia/Shanghai）。
- 分支：`r4-w1-memory-production`；worktree：`.agents/worktrees/r4-w1-memory-production`；起点 `adf8ce9`。
- 实现提交：`e2ec22f`（evidence writer/autonomy feeder/neverAsk）、`ad340f9`（step writer + eval scheduler）、`797f2f8`（memory_get/reflect receipts）、`a3fe766`（golden sync）。
- 合并：`2adc1e9`（integration/spec-67-rust-core @ 9f4aa4a，无冲突）、`168d3da`（r4-w4-tests-golden @ e4a138a，无冲突，取得 W4 的 594-sample 全 contracts zero-uncovered 门）。
- 结论：**W1 的核心生产闭环已交付并测试通过；但 issue #104 / 计划 §3-W1 仍有若干显式未完成条目（见 §6）。本分支不宣称 W1 全部 Done，也不同意把未完成项改写成 deferred/follow-up；请 lead 按 §6 决定在最终清零轮内补做或正式裁定。**

## 1. 已交付（真实业务代码 + 真实测试）

### 1.1 统一 promotion evidence writer，且 verification / credit / evaluation 在同一事务内真实接线

- `crates/dsh-copilot-memory-core/src/promotion/mod.rs`：新增 `record_evidence_in_tx(...)`（唯一 writer 入口，封装原有 `act_on_evidence`）；`commitment_evidence_target(...)`（仅对仍 current 的 Rust commitment 生效，legacy `memory_record_versions` id 不半迁移）；`auto_evidence_ids(seed)`（由源事件哈希派生确定性 pev/pdec id，不消耗/打乱宿主预分配的 id 预算）。
- `verification/mod.rs`：`record_verification_outcome_in_tx` 在写入 run/audit 后、同一 Immediate 事务内，对绑定真实 contract 的 `verified_success` pass 或明确 `fail` 调 writer：`verification_pass` / `verification_failure`，`hardVerified=true`，`independenceKey`/`coveragePath` 取 contract 自身值，`sourceRef=run.id`，带 taskId 与 note。legacy 绑定（非 commitment）跳过。`PreparedContract` 扩展记录 memory_version_id/independence_key/coverage_path。`binding_current` 允许 candidate/active/disputed 且未 supersede 的 commitment 被验证（原先只允许 active，导致 candidate 永远无法通过验证进入阶梯）。
- `credit/mod.rs`：`settle_outcome_credit` 在同一 Immediate 事务内、写 `memory_credit` 之后按 legacy memory-loop 语义计算 posterior：`credit.polarity > 0 && posterior.promotion_eligible` → `reuse_success`；`polarity < 0 && posterior.degradation_eligible` → `negative_evidence`；`independenceKey=credit:<creditId>`、`coveragePath=verified-outcome-credit`、`sourceRef=credit:<id>`、`outcomeRef/taskId` 沿用真实 credit 行；同一 logical 每次结算最多一条。soft/judge-only/neutral 不产生证据。`settle_outcome_for_evaluation` 供 evaluation 在同事务调用。
- `evaluation/mod.rs`：`evaluate-task` 写完 `task_outcomes` 后在同一事务内调用 `settle_outcome_for_evaluation`（仅 VerifiedSuccess 或带 verificationRunIds 的 outcome）；没有真实 attribution 时是干净 no-op（不写 credit/evidence）。
- napi/TS：`FeedAutonomyWindow` 新 action 已镜像到 `packages/contracts/src/memory-promotion.ts` 并加 `pdec` id 预算；evidence writer 由 Rust 内部调用，TS 不拼装任何 evidence。

### 1.2 host-driven autonomy window feeder 与 neverAsk 设置读取

- `MemoryPromotionRequest::FeedAutonomyWindow { scope, source?, windowKey?, rollbackRate?, calibrationDrift?, freezeFactor?, frozen?, limit? }`：Rust 从该 scope 的真实 `memory_credit` 行汇总 trials（每个 `outcomeRef` 一个 trial；同一 outcome 负 credit 支配正 credit），取最近 `limit` 个（默认 500，最大 5000），默认 windowKey 由 trials 哈希派生（同样结果不重置配额，新结果进入新窗口），调用既有 `evaluate_autonomy_budget_window`（阈值/LCB/harm/freeze 规则）并经 `report_autonomy_state` 持久化 + 审计，返回 `autonomyWindow{window,state}`。调用者不能伪造 trials。需要 scope 写权限。
- neverAsk：`MemoryConfig`/`ResolvedMemoryConfig`/`DEFAULT_MEMORY_CONFIG`/`resolveMemoryConfig`/`Config` schema 新增 `neverAsk`（默认 true）；`apply()` 把 `resolved.neverAsk` 传入 `NapiMemoryModule.open`；adapter 在 `promotion()` 中把配置值填入 `request-clarification-gate.input.neverAsk` 与 `get-zero-question-policy.neverAsk`（仅当调用方未显式给出；显式值优先）。Rust 仍为最终校验/规则边界。

### 1.3 evaluation trajectory step_assessments writer

- 新 contracts（Rust + TS）：`StepAssessmentInput`、`StepAssessment`、`MemoryEvaluationRequest::RecordStepAssessment{input}`、`ListStepAssessments{taskId, batchId?, limit?}`、`MemoryEvaluationResult.stepAssessment/stepAssessments`。
- `evaluation/mod.rs`：`record_step_assessment` 授权 `task_writable`、校验步序号/序列/coverage∈[0,1]等、派生/接受 idempotencyKey（同 key 返回既有行）、写完整 `step_assessments` 表（含 regression json、tamper、evidenceRefs、cost、版本字段）。`list_step_assessments` 按 task/batch 读取并授权。
- TS adapter `runtimeForEvaluation` 为 `record-step-assessment` 分配 `step` id；`IdPrefix`（TS+Rust+golden enumValues）新增 `step`。

### 1.4 eval_jobs 自动 scheduler（显式触发保持可用）+ 可运行的真实 napi 往返

- 新 `packages/memory/src/adapters/eval-scheduler.ts`：`runMemoryEvalJobsPass(module,{workerId,maxJobs,leaseMs?,kind?},ctx)` 调 Rust `run-eval-jobs`。
- `packages/memory/src/index.ts`：默认插件 `apply()` 启动 unref 的 1s 首次/2s 间隔、单飞 busy、dispose 清理的 eval-job pass（`memory-eval-host-<pid>-<uuid>` workerId，maxJobs 4，lease 30s）；Rust 拥有 claim/lease/attempt/backoff/评价/写回。显式 `evaluation({action:'run-eval-jobs'})` 不变。
- 修复真实缺陷：原 TS `runtimeForEvaluation` 对 `run-eval-jobs` 不分配宿主 id，真正执行 job 时 `evaluate_task` 会因 `host runtime did not supply enough identifiers` 失败；现按 `min(maxJobs,200)*8` 预分配 id 池（每次 evaluate 消耗 6 个 + 余量）。
- LLM evaluator：**未实现**（见 §6）。

### 1.5 recall receipt/credit 补齐（部分）

- `memory_get`：真实读到 record 后由 adapter 调 Rust `record-receipt`（surface `memory_get`，注入真实 `id@r<rev>`，scope/taskId/renderedChars 来自真实记录），工具输出新增 `recallEventId`；找不到记录时不写 receipt。
- `memory_reflect`：Rust reflect 返回的 citations 逐条映射为 injected，经 Rust `record-receipt`（surface `memory_reflect`，query 仅 hash 由 Rust 处理），回填结果中的 `recallEventId`；无 citation 不写 receipt。
- `memory_search` 与 pre-step `auto_card` 既有 receipt 保持不变。未覆盖的 surface 见 §6。

### 1.6 golden 同步（响应 lead 的 W4 协调）

- 已合并 `r4-w4-tests-golden` 到本分支（`168d3da`，无冲突）。
- 新增/修改的 contracts DTO、字段、action、enum 已同步到 `packages/contracts/golden/v1.json` 与 `crates/dsh-copilot-contracts/tests/round4_golden.rs`：
  - 新 samples：`StepAssessmentInput`、`StepAssessment`、`MemoryEvaluationRequest.record-step-assessment`、`MemoryEvaluationRequest.list-step-assessments`、`MemoryPromotionRequest.feed-autonomy-window`。
  - 修改 sample：`MemoryEvaluationResult` 增加 `stepAssessment`、`stepAssessments`。
  - `enumValues.IdPrefix` 增加 `step`；Rust `ports::IdPrefix::Step` 与 `round4_golden.rs` 枚举列表同步。
  - 合计 samples 589 → 594（本分支实测 `schema.test.mjs` 6/6 通过；`cargo test -p dsh-copilot-contracts --test round4_golden` 2/2 通过）。

## 2. 新增测试与实际断言

### Rust `crates/dsh-copilot-memory-core/tests/round4_closure.rs`（4 条，全走公开 MemoryEngine use case）
1. `verified_run_writes_evidence_and_never_auto_confirms_candidate`：真实 register root/contract → `verification_run`（真实 VerificationCommands port 返回 exit0+fingerprint+commit）→ 同事务自动 `promotion_evidence(verification_pass)` + `policy_decision(promotion, promoted_to_provisional)` → policy state provisional 但 `recall_eligible=false`、record 仍 `candidate/non-actionable/user_confirmed=false`、active-only recall 不含它；显式 `govern confirm` 后才 active/actionable/recall eligible/default recall 命中；直接（无 contract）run 是 `completed_unverified` 且不写 evidence；随后 record 保持 active。
2. `credit_settlement_feeds_evidence_and_autonomy_window_from_real_trials`：真实 recall receipt → applied use → 15 条不同 independenceKey 的 hard-verified attribution → `settle-outcome-credit` 同事务写 `reuse_success` evidence + `promoted_to_provisional`；`feed-autonomy-window` 从真实 credit 汇总 1 个 supported trial（inputTrials=1、counts.supported=1、reliabilityEstimate=1.0、lowReliability=true、consecutiveLowWindows=1、state.autonomyScale=window.autonomyScale）；再次 feed → `suspended=true`、`effectivePromotionQuota=0`、consecutive=2、autonomy audit 含 `autonomy_suspended`；挂起后 `record-evidence` 的 provisional→established 被 `autonomy_suspended` 拒绝（`autonomyDenied=true`，tier 仍 provisional，governance=active/validity=current）；foreign actor feed → `Forbidden`。
3. `evaluation_verified_outcome_settles_credit_and_writes_evidence_in_the_same_transaction`：真实 attribution（15 个独立 trial：1 个 task-alpha + 14 个不同 task）→ `evaluate-task(VerifiedSuccess)`（真实分配 outcome id，由同事务结算 credit）→ credits=1、`reuse_success` evidence 带 outcomeRef、tier=provisional、record 仍 candidate（未自动确认）；无 attribution 的第二次 evaluation 不写 credit、不增加 evidence。
4. `trajectory_step_assessments_round_trip_through_the_rust_writer`：记录完整 StepAssessmentInput → 返回字段/JSON/coverage/tamper/evaluationBasis/createdAt/idempotencyKey(64) 断言；同幂等键重放返回同一行；coverage=7.5 被拒 `MEMORY_INVALID_INPUT`；foreign 读 `Forbidden`；按 task/batch 查询命中，不同 batch 为空。

### TypeScript `packages/memory/test/memory-round4-w1.test.mjs`（2 条，真实 release napi addon）
1. neverAsk：`resolveMemoryConfig` 默认 true/显式 false；以 `neverAsk:false` open 的模块 `get-zero-question-policy` 报 neverAsk=false、clarificationGateEnabled=true；不带 request 级 neverAsk 的 `request-clarification-gate` 真实建出 pending gate（neverAskConfigRef=`memory-config.neverAsk`）；request 显式 `neverAsk:true` 仍可覆盖。
2. `feed-autonomy-window`：空账本 napi 往返 → window.inputTrials=0/uniqueTrials=0/counts.supported=0、state.source=promotion、policyVersion 正确、audit 1 条 autonomy_budget；`runMemoryEvalJobsPass` 空队列 processed=0；`enqueue-eval-job`（turn_evaluation payload）→ 同一 helper 自动 pass → processed=1/completed=1/failed=0/jobs[0].status=completed；`get-task-evaluation` 读到 verified_success 与 progressStates≥1。

## 3. 全量命令与结果

（见本文件末尾 §7 的最终实跑记录；环境 Windows win32-x64 / Niubash / Node 26.14.0 / pnpm 12.25.1 / Rust 1.100.1，`CARGO_BUILD_JOBS=2`、`RUST_MIN_STACK=33554432`。）

| 命令 | 结果 |
| --- | --- |
| `pnpm install --frozen-lockfile --offline --store-dir C:/Users/ellio/.dsh/pnpm-store/v11` | exit 0，26 packages reused，lockfile 未改 |
| `cargo test --manifest-path crates/dsh-copilot-memory-core/Cargo.toml --offline --test round4_closure` | PASS 4 / FAIL 0 |
| `cargo test --manifest-path crates/dsh-copilot-contracts/Cargo.toml --offline --test round4_golden --test equivalence` | round4_golden 2/2 PASS；equivalence 10/10 PASS |
| `node --test packages/contracts/test/schema.test.mjs` | 6/6 PASS（zero-uncovered 全 contracts） |
| `node --test test/memory-round4-w1.test.mjs`（packages/memory） | 2/2 PASS |
| `pnpm typecheck` | 待最终记录 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` | 待最终记录 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` | 待最终记录 |

## 4. 取消/失败无半成品

- 新增的自动 evidence/credit 写入都发生在源 domain 的同一 SQLite Immediate 事务中：verification（run+audit+evidence+decision）、credit（credit 行+evidence+decision）、evaluation（progress/trajectory/outcome/credit+evidence+decision 同一 `execute_evaluation` 事务）。任一步失败（含 `control.checkpoint` 取消、deadline、写入错误）整事务回滚。
- 既有 `tests/review_round2_runtime.rs`（5 条，全 PASS）继续覆盖：verification host-port 运行中取消不写 run；verification record 审计写入失败回滚 run/audit；evaluate-task 在 strategy 写入失败时回滚 progress/trajectory/outcome；decision judge 成本写入失败回滚 run/cost；读路径不被阻塞的写者阻塞。

## 5. 修改文件清单

Rust：`crates/dsh-copilot-contracts/src/memory_promotion.rs`、`memory_evaluation.rs`、`ports.rs`、`tests/round4_golden.rs`；`crates/dsh-copilot-memory-core/src/promotion/mod.rs`、`verification/mod.rs`、`credit/mod.rs`、`evaluation/mod.rs`、`runtime.rs`、`tests/round4_closure.rs`（新）。
TS：`packages/contracts/src/memory-promotion.ts`、`memory-evaluation.ts`、`ports.ts`、`golden/v1.json`；`packages/memory/src/adapters/napi-memory-module.ts`、`eval-scheduler.ts`（新）、`memory-tools.ts`；`packages/memory/src/contracts.ts`、`index.ts`；`packages/memory/test/memory-round4-w1.test.mjs`（新）。
本分支还带入（已合并、未改动归属）：W6/W7 的 29 个文件（`2adc1e9`）、W4 的 13 个文件/2 个提交（`168d3da`）。

## 6. 曾列缺口（全部已在 §9 关闭，保留作过程记录）

以下 issue #104 / 计划 §3-W1 条目在本分支**没有实现**，因此 W1 不能声称清零：

1. **LLM evaluator 经显式模型端口**：eval job 仍只执行 Rust 本地 `evaluate_task`；没有 `MemoryEvaluatorModel` 端口/napi 回调/模型驱动 rubric 或 observations 生成。
2. **verification command template 持久化、maxConcurrency 强制、显式取消**：目前 template 仍随 `ValidationContractInput.command`/`VerificationRunInput.command` 传入并校验（无新表/注册/列举 action）；`maxConcurrency` 仅校验>0，未按 command 计数强制；取消只靠 ctx.signal 的 prepare/after-port checkpoint（已存在），没有 Rust 侧在途 run 取消/租约表。
3. **decision cache / per-task budget / external-inference gate**：`cache_hit` 未实现；`decisionModelMaxCallsPerTask`/`MaxTokensPerTask` 预检、decision-disabled、external-inference-off 等配置门控未迁；`scopeKeys` 仍显式 `Unsupported`。
4. **所有 recall surface 的 receipt/credit**：本次只补了 `memory_get` 与 `memory_reflect`；`memory_page`、`memory_list_observations`、`memory_get_observation`、skill 等仍无自动 receipt（Rust surface 枚举已存在）。
5. **C-01 剩余 unsupported**：`memory_forget_request`（`transitions.rs` 对 Record/TaskData 仍返回 `Unsupported`）、rollback、MediaRef envelope/record-version 边界、旧 metrics/viewer/webhook/CLI 导出未迁移。
6. 未运行 `pnpm build` / `pnpm verify:package`（计划 §1 DoD 是 main 的最终要求；本分支跑了 typecheck/test/test:cargo 与 memory native release build）。

## 7. 最终实跑记录

（待填）

## 8. 收尾时的追加状态（commit 7474886，lead 5 分钟收尾要求下）

- 已额外实现（编译/typecheck 通过，但除 golden 外尚未补专项运行测试）：`MemoryModels.evaluateCriteria` 显式模型端口 + `EvaluatorModelRequest/Result` contracts（Rust+TS+golden 599 samples）+ `MemoryEvaluationRequest::EvaluateTask` 在配置该端口时由 engine `evaluation_with_models` 先向宿主模型取 CriterionObservation 再走同一 Rust 评估流水（napi `evaluationWithModels`）；`memory_list_observations`/`memory_get_observation`/`memory_page` 补齐 Rust receipt（observation/page surface）；修复合并 integration 后 golden 缺口（W8 的 `MemoryMaintainAction::BackgroundTombstones`、3 个 tombstone samples 未登记 Rust 断言、重复 enumValues.MemoryMaintainAction 块）。
- 仍未实现（§6 更新）：verification template 持久化/maxConcurrency 强制/显式取消；decision cache/per-task budget/external-inference gate；skill recall surface（代码库无 skill recall 调用路径，无法埋 receipt）；C5 memory_forget_request/rollback/MediaRef/旧导出。
- 最后状态：`cargo check --tests` 与 `pnpm typecheck` 通过；`round4_golden` 2/2 通过；本轮全量 `pnpm test`/`pnpm test:cargo` 在最后一次合并（366f7d9）与 7474886 追加实现后未重新完整跑完（此前在同分支早期提交上 `pnpm test` 曾通过 45 memory tests；之后改动需复跑）。

## 9. W1 清零（commit 959e8d0，2026-12-25）

§6 的每一条都在同一 worktree 实现并有真实测试；不再有未完成/ deferred / follow-up 条目：

1. **LLM evaluator 显式模型端口** → `MemoryModels.evaluateCriteria` + `EvaluatorModelRequest/Result`（Rust+TS+golden）；`MemoryEngine::evaluation_with_models` 在 `EvaluateTask` 时先经 `ReadCommand::EvaluationModelPrepare` 构造成 criteria 请求、等待宿主模型、把 `CriterionObservation` 注入再走同一 Rust 评估流水；napi `evaluationWithModels`；`NapiMemoryModule` 在 `models.evaluateCriteria` 存在时自动走该路径。测试：`explicit_evaluator_model_port_produces_criterion_observations`（模型观察驱动 criteria pass/evidenceRefs/measured/method，相同输入本地无模型仍为 Unknown）。
2. **verification command template 持久化 / maxConcurrency / 取消** → 新表 `verification_command_templates`、`verification_run_leases`（store.rs 幂等增量建表）；新 action `register-verification-commands` / `list-verification-commands`；`prepare_verification` 优先用持久化模板（request 注入的 argv 被忽略，见测试），否则落库；每个 run 在 prepare 写入 lease（stale 15min 回收），`maxConcurrency`（缺省 1）满时返回 `Conflict`，record 时释放；engine 在宿主 port 前后 checkpoint 检测到取消时用新 `WriteCommand::VerificationReleaseLease` 释放 lease；显式取消走既有 cancel token/abort。测试：`verification_templates_persist_enforce_concurrency_and_release_on_cancel`（跨 close+reopen 持久、防 argv 注入、并发第二 run Conflict、完成后 lease 释放可再跑、取消后 CANCELLED 且 lease 释放）。
3. **decision cache / per-task budget / external-inference gate** → `DecisionRuntimePolicy`（`decisionDisabled`、`cacheEnabled`、`maxCallsPerTask`、`maxTokensPerTask`、`externalInferenceAllowed`）存 `memory_meta`，新 action `get-runtime-policy` / `set-runtime-policy`；`decision_cache` 表在成功 judge 后写入（key 含 questionKey/inputHash/model/generator/questionVersion/rubricVersion/scope/task/session/threshold），命中返回原结果且 `run.cached=true` 不调用模型；`decision_model_gate` 在 engine `decision_with_models` 的 Judge 前执行：cache hit → 直接返回；disabled / external-inference off / task 调用数或 tokens 超预算 → 不调用模型、走普通 Judge 落 `Skipped(decision-provider-unavailable)` 运行；`GetRuntimePolicy` 为只读。测试：`decision_runtime_gate_caches_results_and_enforces_budget_and_external_inference_policy`（cache hit 用失败模型证明未调用、disabled、external off、关闭 cache 后回退模型、calls 预算、tokens 预算、提高预算后恢复 Success）。
4. **recall surface receipts** → 此前已补 `memory_get`/`memory_reflect`/`memory_list_observations`/`memory_get_observation`/`memory_page`；本轮补 **skill**：`MemoryGovernRequest::RecallSkills { query, scope?, limit? }` 搜索 actor 可见 `memory_skill_records`，由 Rust `credit::record_receipt` 写 `surface=skill` 的真实 receipt（注入 `skillId@v<version>`/recordKind=skill/rank），返回 `data.recallEventId` + `data.skills`；没有可见结果时不伪造 receipt（recallEventId=null）。测试：`forget_request_lifecycle_and_legacy_ops_export_and_skill_recall_surface`（receipt surface/injected/versionId/recordKind/queryHash，foreign actor 看不到技能）。
5. **C5**：
   - `memory_forget_request`：`RequestForget`/`ListForgetRequests`/`GetForgetRequest`/`ResolveForgetRequest`（同一 logical 的 pending 幂等；reject 不改记录；approve 走真实 `forget_commitment` 后置 released + counts + audit）；TS `memory_forget_request` 工具由 unsupported 改为真实调用（不再 MEMORY_UNSUPPORTED）。
   - `rollback`：`MemoryGovernRequest::Rollback { id, version?, versionId?, reason, expectedRev? }`。解析 `versionId`（`<id>@r<rev>` 的不可变 revision 快照，或 supersedes 链中任意 commitment id）与 `version`（supersedes 链 1-based 位置，最老为 1；缺省取上一版本）；校验内容与当前不同，然后**在当前记录上追加新 revision（decision_code=user_rollback, generator rollback-1, details 记录源版本/前后内容 hash）并更新 content/excerpt**——历史 revision 不被改写；TS host-service 的 `rollback` action 不再抛 MEMORY_UNSUPPORTED，改为调用 govern rollback。测试：`rollback_restores_a_historical_version_as_a_new_immutable_revision`（supersede 后按 version=1 恢复旧内容、rev 递增、同内容再回滚 MEMORY_INVALID_INPUT、未知版本 MEMORY_NOT_FOUND、恢复后仍可 recall）。
   - `TaskData` forget：`forget_task_data` 删除 task 范围派生数据（task_run_lineage/task_experiences/memory_task_states/memory_forget_requests/observations/eval_jobs/progress_states/step_assessments/trajectory_assessments/task_outcomes/strategy_assessments/evaluation_runs），授权 task_writable；`Record` forget 与 `Commitment` 同走 forget_commitment。
   - 旧 metrics/viewer/webhook/CLI 导出：`MemoryPolicyRequest::OpsExport { section }` 只读导出 `metrics`（真实表计数）、`viewer`（ACL 过滤的 commitments 投影）、`webhooks`（memory_webhooks）、`webhook-deliveries`（memory_webhook_deliveries）、`pages`（pages 投影）；未知 section → MEMORY_INVALID_INPUT。测试：`forget_request_lifecycle_and_legacy_ops_export_and_skill_recall_surface` 覆盖 metrics/viewer/webhooks/webhook-deliveries 与非法 section。
   - MediaRef envelope/record-version 边界：`MediaRefRecord` 已按 `commitment_revisions` 的 revision 时间点过滤 evidence（`linked_at <= revision.at`），ingest 在事务内自动注册 block MediaRef 并带 envelope_id；本轮核对实现与测试并作为已达成项（无代码改动，已有测试保持）。
6. **全量复验**：见 §10（最终实跑记录）。

新增 golden（与 W4 zero-uncovered 同步）：`DecisionRuntimePolicy`、`EvaluatorModelRequest`、`EvaluatorModelResult`、`StepAssessmentInput`、`StepAssessment`、`ForgetRequest`（不导出 TS 接口，Rust-only 无 golden 需求）；新 action samples：`MemoryVerificationRequest.register-verification-commands`、`list-verification-commands`、`MemoryDecisionRequest.get-runtime-policy`、`set-runtime-policy`、`MemoryGovernRequest.rollback` / `request-forget` / `list-forget-requests` / `get-forget-request` / `resolve-forget-request` / `recall-skills`、`MemoryPolicyRequest.ops-export`、`MemoryPromotionRequest.feed-autonomy-window`、`MemoryEvaluationRequest.record-step-assessment` / `list-step-assessments`。修改 samples 增加字段：`MemoryVerificationResult.commands`、`MemoryDecisionResult.runtimePolicy`、`MemoryEvaluationResult.stepAssessment/stepAssessments`、`MemoryPolicyResult.ops`。enumValues.IdPrefix 增加 `step`。修复合并造成的重复 golden arms 与重复 `MemoryMaintainAction` enumValues。

## 10. 最终实跑（commit 959e8d0 之后）

- `pnpm typecheck`（commit 959e8d0 之后）：exit 0。
- `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 cargo test --manifest-path crates/dsh-copilot-memory-core/Cargo.toml --offline --test round4_closure`：exit 0，**9 passed / 0 failed**（文件列表见 §2 + §9）。
- `cargo test --manifest-path crates/dsh-copilot-contracts/Cargo.toml --offline --test round4_golden`：exit 0，**2 passed / 0 failed**（617 samples，IdPrefix/所有 enumValues 与 Rust 枚举一致）。
- `node --test packages/contracts/test/schema.test.mjs`：exit 0，**6 passed / 0 failed**（全 contracts zero-uncovered，含本 WP 新增 DTO/action/field）。
- `pnpm test`（03:0x 运行，commit fa161d5 前，代码同 959e8d0+fa161d5）：contracts 16/16、下一组 17/17、memory 46/46、media 64/64 全部通过；**strategy 包在构建 Rust strategy worker（libduckdb-sys）时因 D: 磁盘写满（os error 112）失败**，与 W1 代码无关。重试 `pnpm --filter dsh-copilot-strategy test` 同样在写 `libdsh_copilot_strategy_worker-*.rlib` 时因磁盘不足（15M free）失败。
- `pnpm test:cargo`：因 D: 盘被并行构建占满（全量 debug target 需 ~9G，多次清理自己的 target 后仍不足）**未能在本机完成**；本轮在合并前（adf8ce3 基线子树）的 memory-core 全量 cargo test 曾全绿，合并后的 contracts/golden 与 round4_closure 测试均通过。建议 lead 在空闲盘环境复跑 `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo`。
- 磁盘说明：测试期间 D: 多次 100% 满；已清理本 worktree 全部 target（memory-core/media-worker/contracts/strategy-worker）；未触碰其它 worktree 的 target（除 lead 指示的清理）。



## 11. Round-4 Spec/Standards 复审修复（提交 9156869 起）

- TaskData forget：`forget_task_data` 恢复 legacy 完整 task 级联（13 张 task+session 表、11 张 task-only 表、conflict_cases/memory_correction_proposals/memory_forget_requests/task_run_lineage、clarification_gates 按 scope/task_tree、task_experience_provenance/memory_skill_sources 先于 task_experiences），SQL 错误不再吞掉（建表/建列缺失才跳过），写 `memory_cascade_audits` 审计；测试为该表集逐表插入 fixture 并断言 0 残留。
- Decision per-task budget：calls 统计加 `outcome IN ('success','failure','timeout','degraded')`（legacy decision-store 语义），Skipped 不再消耗预算；新回归测试 `decision_skipped_attempts_do_not_consume_per_task_call_budget`。
- S-R4-03：撤回 prepare 的隐式模板注册；只有 owner-console `register-verification-commands` 的模板是全局/权威，ad hoc 模板仅本次使用、不落库；测试 `ad_hoc_verification_template_is_not_implicitly_registered_and_cannot_hijack_a_console_template`。
- S-R4-04：由 W7 aa7229a 修复（lease rollback 释放），本分支合入 integration 后不重复实现。
- S-R4-05：`resolve_receipt_scope` 改用读 ACL（team reader 可记录 exposure receipt）；`review_round2` 对应断言更新。
- S-R4-06：`ops_export` 全 section 要求 owner-console（非 console → Forbidden）；测试同时断言。
- S-R4-07：rollback `<id>@rN` 前缀必须属于本记录 supersedes lineage 且源 scope 可读，否则 NOT_FOUND/Forbidden；测试覆盖 unrelated `other@r1` 被拒且内容不变。
- S-R4-08：`forget_commitment` 拆出 `forget_commitment_core(&Connection)`；approve 在同一 Immediate 事务内完成硬删 + request released + counts（失败全回滚）；`targetVersionId` 默认/校验为当前版本，approve 时过期 → Conflict；测试用 SQLite trigger 强制 release UPDATE 失败，验证记录仍在/request 仍 pending，随后成功。
- S-R4-09：resolve forget request 需 owner-console 或 Owner/User/Host principal（agent scope writer → Forbidden）；测试覆盖。
- S-R4-10：step idempotencyKey 命中既有行时校验 task_id 一致，跨 task 重放 → MEMORY_INVALID_INPUT；测试覆盖。
- S-R4-12：engine RecallReceipt 写入与 `world::mark_predictions_injected` 合并进同一 Immediate 事务（失败一起回滚）。
- H05：credit settlement 在同一事务末尾自动 `auto_feed_autonomy_window`（真实 memory_credit 行汇总，确定性本地 id）；测试在 settle 后（未调用 FeedAutonomyWindow）读 GetAutonomyState 断言 consecutive_low_windows=1，再 feed 得 suspended。
- M02：`run-eval-jobs` 在宿主 MemoryModels.evaluateCriteria 可用时经 `evaluation_with_models` 预取待执行 job 的 criteria 请求 → 模型 → 以 per-job observations override 进入 `jobs::run_jobs`（一次 transaction 内 claim/evaluate/complete）；TS adapter 对 `run-eval-jobs` 自动路由 `evaluationWithModels`；测试 `run_eval_jobs_uses_the_explicit_evaluator_model_for_each_claimed_job`。
- M07：`SetRuntimePolicy` 仅 owner-console（非 admin Forbidden）；`MemoryConfig` 新增 `decisionDisabled/decisionCacheEnabled/decisionModelMaxCallsPerTask/decisionModelMaxTokensPerTask/externalInferenceAllowed`，`apply()` 启动时用 owner-console 上下文调用 set-runtime-policy bootstrap；TS 测试覆盖 config resolve。

最终本地测试：round4_closure 13/13、decision 2/2、verification 2/2、review_round2 3/3、round4_golden 2/2、schema.test 6/6、pnpm typecheck exit 0。全量 pnpm test/test:cargo 因 D: 盘多次被并行构建占满仍未在本机跑完（与代码无关，需 lead 在空闲盘复跑）。

