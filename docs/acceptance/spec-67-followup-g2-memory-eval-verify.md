# Spec #67 补齐轮 2：评测与验证迁入 Rust（C-01，g2-memory-eval-verify）

- 日期：2026-12-24（Asia/Shanghai）
- 对应 issue：#84（Part of Spec #67 补齐轮 2，审查项 C-01 的评测/验证部分）
- 工作树：`D:\workspace\项目\dsh-copilot\.agents\worktrees\g2-memory-eval-verify`
- 分支：`g2-memory-eval-verify`，基线 `integration/spec-67-rust-core` tip `326b9dc`
- 最终集成合并：在实现提交 `0689a3f` 后合并最新 `integration/spec-67-rust-core` tip `78e2dc1`（g2-media-operator-policy），merge commit `2a93493`；其后复跑见 §6。
- 结论：**交付的是真实、已测试的完整切面，不是 C-01 的全部。** 评测的 goal specs / 区间进度 / 轨迹评分与积分门控 / eval jobs 队列与内嵌执行 / inference_costs / 7 种 strategy estimator 数学，以及验证的 scope roots / validation contracts / 显式命令端口的 verification runs / invalidation / revalidation / skill dependency / audit 已落到 Rust 领域与真实 SQLite 表，并经 napi 与薄 TS 适配往返。旧 TypeScript 领域没有恢复、没有双写、没有生产 fallback 开关。原始 session 事件切片/step 派生、自动调度器、promotion evidence 写回等仍未迁移，逐条见 §5。

## 1. 已交付的真实能力

### 1.1 评测（Rust `crates/dsh-copilot-memory-core/src/evaluation/`）

- **goal specs**：`create-goal-spec` / `activate-goal-spec` / `get-goal-spec` / `list-goal-specs`。版本号单调递增、新 active 版本把同任务旧 active 标为 replaced 并写 `supersedes_id`、replaced 不能重新激活、agent 提交的 active 目标降为 proposed 且 agent principal 不能直接激活、`hardGateEligible` 由 authority/inferred/inferredFields 推导、criteria 校验（id 唯一、权重有限非负、总权重 > 0）、checkerVersion 缺省由 criteria 快照 SHA-256 派生。数据写入既有 `goal_specs` 表。
- **进度状态（progress_states）**：`record-progress` / `list-progress`。Rust 计算 criterion interval（pass=1、fail=0、unknown=0..1、score/low/high 归一化）、加权 pLow/pHigh/coverage/point/status、CriterionScore 与 evidenceRefs；未知不变成 0。真实写入 `progress_states`。
- **evaluateTask**：`evaluate-task` 在同一逻辑里计算 criteriaMet、progressRatio（preregistered initialObservations 或上一进度状态为基线）、硬门控（required 全通过 / 任一失败 / 未知）、utility（`Y_T - lambdaCost*costNorm - lambdaHarm*H`，仅在补偿性、harmUnit、token、harm 都已知时；不可逆 harm 置 safetyVeto 且 utility null）、trajectory 状态与来源 hash；事务写入 `progress_states`、`trajectory_assessments`、`task_outcomes`、`strategy_assessments`、`evaluation_runs`。同任务/目标/观测/结果/版本重复调用按 idempotencyKey 返回同一 batch，`force` 生成新 key。输出含 trajectory/outcome/strategy/evaluationRun。
- **验证与任务结果的真实接线**：`evaluate-task` 查询本任务 `invalidated=0 && passed=1 && outcome_class='verified_success' && contract_id IS NOT NULL && workspace_fingerprint/commit 非空` 的 verification runs；`completed_unverified` 会升级为 `verified_success` 并把 run ids 写入 `task_outcomes.verification_run_ids_json`。
- **eval_jobs**：`enqueue-eval-job`（jobKey 幂等；缺省 key 由 kind/task/session/turn/payload hash 组成；payload hash、maxAttempts 1..10、priority 限制、budgetTokens）、`get-eval-job`、`list-eval-jobs`、`claim-eval-job`（按 priority 高到低、created_at 先到先得；只领 pending/leased/timeout 且到期/可重试；live lease 不会被二次领取；attempts 用尽时转 failed/EVAL_ATTEMPTS_EXHAUSTED）、`complete-eval-job`（幂等）、`fail-eval-job`（可重试则 pending + nextAttemptAt 退避，达到 maxAttempts 则 failed）、`recover-eval-jobs`（lease 过期的 leased 行：未耗尽回 pending，已耗尽转 failed）、`run-eval-jobs`（Rust 内循环 claim → budget 检查 → 反序列化持久 payload → 调用同一 Rust evaluateTask → 成功 complete、失败按次数重试/终态；预算不足 `budget-skipped/EVAL_BUDGET_EXHAUSTED`，非 `turn_evaluation` kind `EVAL_JOB_KIND_UNSUPPORTED`，坏 payload `EVAL_JOB_PAYLOAD_INVALID`）。真实写入 `eval_jobs` / `evaluation_runs`。
- **inference_costs**：`record-inference-cost`（幂等 id 由 host Ids 供给；totalTokens 缺省由 input+output 派生；负 token/延迟规范为 null；latency 取整；按 task/session/user 归属 scope；带 jobId 且 totalTokens>0 时递增 `eval_jobs.used_tokens`）、`list-inference-costs`（purpose/outcome/task/session/job/trace 过滤）、`inference-cost-summary`（按 purpose 与 outcome 的互斥桶、known/unknown token rows、fail/skip/timeout/degraded 计数，语义对齐旧 TS summarizeInferenceCosts）。只聚合真实写入行。
- **strategy_assessments**：`record-strategy-assessment` / `list-strategy-assessments`。7 种 estimator 的数学都在 Rust：`online-progress`（observed/unknown）、`MC`（样本方差、SE、正态 CI）、`TD`、`GAE`（可靠 critic、reward/value 长度、gamma/lambda、真实终值 V=0、truncated 必须 bootstrap 且 censored）、`PAV`（deterministic critic、gamma=1、差值）、`MemQ`（深度衰减归一化权重与 qValues，仅 ranking prior，credit/promotion 不可用）、`Shapley`（预注册离线 coalition、精确阶乘权重、efficiencyGap）；`causalClaim` 恒 false。真实写入 `strategy_assessments`。

### 1.2 验证（Rust `crates/dsh-copilot-memory-core/src/verification/`）

- **scope roots**：`register-scope-root`（按 scope upsert；scope 需调用者授权；规范化绝对路径）、`list-scope-roots`（仅可见 scope）。cwd 必须位于注册 root 内（路径词法归一 + Windows 大小写/分隔符处理）。
- **validation contracts**：`register-validation-contract` / `get-validation-contract` / `list-validation-contracts`。绑定对象先查既有 `memory_record_versions`，若不存在再解析当前 Rust 账本的 `commitments` 行（因此新 Rust 写入的真实承诺也可被合同覆盖）；claim 归一空白后必须**被原 claim 包含**（可更窄，不能更广）；scope root 缺失/cwd 越界/命令模板不匹配/commandId 非法或 argv 越界/超时或输出上限超界均拒绝；`independenceKey` 缺省 `contract:<coveragePath>`；写入 `validation_contracts` 与 audit。模板必须由调用方显式给出（Rust 校验形态，不接受原始 shell 字符串）。
- **verification runs（显式宿主端口）**：`VerificationCommands` trait 定义唯一执行端口；`MemoryEngine::verification_run(..., port: Option<&P>)` 两阶段：Rust 预检（contract 状态/最新版本、command 模板匹配、scope root/cwd、timeout/outputCap 取合同与模板较小值、task 授权）→ 宿主端口执行 argv → Rust 校验结果、分类并持久化。`verification-runs` 写入完整列（argv、cwd、exitCode、passed、outcomeClass、started/ended/duration、outputHash、excerpt、truncated、outputChars、fingerprint、commit、hostServiceVersion、timeout/outputCap、errorCode）。分类规则：`verified_success` 只当 passed 且有 `pass_supports_claim` 合同且 workspaceFingerprint 与 commit 都绑定；无绑定的通过是 `completed_unverified`；失败 `failed`；无端口时记录 `completed_unverified` + `verification_path_disabled` 且 `executed:false`；端口抛错/返回错误会记录 failed（Cancelled→cancelled，DeadlineExceeded→timeout）；`output` 超 outputCap 截断并置 outputTruncated，outputHash 缺省由 Rust SHA-256 计算；duration 由起止时间推导。stale contract 在预检/记录阶段 suspend 并返回 `MEMORY_INVALID_TRANSITION`。写入 `verification_runs` + audit。
- **invalidation 级联**：`invalidate-verification-runs`（至少提供当前 workspaceFingerprint 或 commit）。对未 invalidated 的 run，未绑定 fingerprint/commit 或 fingerprint/commit 变化即 invalidated，写 reason codes 与 reason 文本；audit；active 合同 suspend 并排队 `verification_revalidations`（同合同已有 pending 不重复建）；关联 active `verification_skill_dependencies` suspend 并 audit。返回真实 ids 清单。
- **revalidation 回写**：在 suspended 合同上成功的 run 会把合同恢复 active、清空 suspension、写 `revalidated_at`，把该合同所有 pending revalidation 置 resolved 并写 `resolved_run_id`；audit `validation_contract_revalidated`。
- **skill dependencies / audit**：`link-skill-dependency`（按 logicalId+skillId 幂等）、`list-skill-dependencies`、`list-verification-audit`（kind/contract/run/logical 过滤、按 scope/绑定可见性收敛）。

### 1.3 contracts / napi / 薄 TS

- `crates/dsh-copilot-contracts/src/memory_evaluation.rs` / `memory_verification.rs`：版本化 DTO、请求/结果枚举、`VerificationCommands` 端口（放在 `ports.rs`）。
- napi：`MemoryEvaluationRequest` → `evaluation`；`MemoryVerificationRequest` → `verification`；`verificationRun` 通过 `ThreadsafeFunction` 把宿主命令调用转成异步 Promise。napi 回调只承载命令结果，不直接写库。
- TS contracts：`packages/contracts/src/memory-evaluation.ts`、`memory-verification.ts`（从 `memory.ts` 再导出，`package.json` 加子路径导出），`ID_PREFIXES` 新增 goal/prog/evalbatch/traj/outcome/strat/evalrun/evaljob/cost/vcon/vaud/vdep/vrun/vreval。
- `NapiMemoryModule` 新增 `evaluation`、`verification`、`verificationRun`，并按 Rust 固定顺序分配 host ids（evaluate-task 6 个、contract 2 个、run 10 个、invalidation 64 个池等），仅做 DTO 翻译和端口转发；没有业务 SQL、没有进程 spawn。

## 2. 改动文件

新增：
- `crates/dsh-copilot-contracts/src/memory_evaluation.rs`
- `crates/dsh-copilot-contracts/src/memory_verification.rs`
- `crates/dsh-copilot-memory-core/src/evaluation/{mod.rs,math.rs,jobs.rs,costs.rs,strategy.rs}`
- `crates/dsh-copilot-memory-core/src/verification/mod.rs`
- `crates/dsh-copilot-memory-core/tests/evaluation.rs`
- `crates/dsh-copilot-memory-core/tests/verification.rs`
- `packages/contracts/src/memory-evaluation.ts`
- `packages/contracts/src/memory-verification.ts`
- `packages/memory/test/memory-eval-verify.test.mjs`
- 本文件

修改：
- `crates/dsh-copilot-contracts/src/lib.rs`、`src/ports.rs`（模块导出、VerificationCommands、IdPrefix 扩展）
- `crates/dsh-copilot-memory-core/src/lib.rs`、`src/engine.rs`（新写命令与 engine 方法）、`src/napi_bridge.rs`（三个 napi 方法 + 端口桥）
- `packages/contracts/package.json`、`packages/contracts/src/memory.ts`、`packages/contracts/src/ports.ts`
- `packages/memory/src/adapters/napi-memory-module.ts`

未修改：锁文件、schema 迁移文件/manifest、`.local/`、源 checkout、其他 worktree、issue labels/状态。未 push。

## 3. 测试（实际执行）

环境：Windows win32-x64、Niubash；Node v26.14.0；pnpm 12.25.1；cargo/rustc 1.100.1；`CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432`。全部在 g2-memory-eval-verify worktree。

| 命令 | 结果 |
| --- | --- |
| `pnpm install --frozen-lockfile --offline --store-dir C:/Users/ellio/.dsh/pnpm-store/v11` | exit 0；26 个包全部离线复用，锁文件未变 |
| `pnpm typecheck` | exit 0；contracts build/typecheck、root、memory、media 全部通过 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` | exit 0；contracts 11、architecture 11、memory 31、media 41 个 Node 测试条目全部 pass / 0 fail（共 94 条，JSON 报告 `tests/pass/fail` 四段分别为 11/11、11/11、31/31、41/41） |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` | exit 0；contracts 6、memory-core 61、media-worker 70，合计 **137 passed / 0 failed / 0 ignored** |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm --filter dsh-copilot-memory build` | exit 0；TS 构建 + napi release addon；产出 `packages/memory/native/dsh_copilot_memory_core.node`（一次 release 编译过程中 regex-syntax 出现瞬时异常，原样重试后完整成功） |
| `node --test packages/memory/test/memory-eval-verify.test.mjs` | exit 0；2 passed / 0 failed（真实 napi addon + 薄 TS 适配往返） |

### 3.1 合并最新 integration tip 后的复验（最终数字）

- `git merge integration/spec-67-rust-core`（tip `78e2dc1`）无冲突，merge commit `2a93493`（父提交 `0689a3f` + `78e2dc1`）。
- `pnpm install --frozen-lockfile --offline --store-dir C:/Users/ellio/.dsh/pnpm-store/v11`：exit 0；lockfile 未变。
- `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm typecheck`：exit 0。
- `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test`：exit 0；contracts 11、architecture 11、memory 31、media **50**（合入 g2-media-operator-policy 新增用例），合计 **103 pass / 0 fail**。
- `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo`：exit 0；**137 passed / 0 failed / 0 ignored**。

新增测试覆盖：
- Rust `tests/evaluation.rs` 5 条：goal spec 版本/替换/agent 权限/scope 隔离与校验；区间进度数学、evaluateTask 的 ratio/utility/hardGate/幂等/持久化/审批 scope；eval jobs 幂等、租约、退避失败、次数耗尽、过期回收、run 执行、budget skip、unsupported kind；inference_costs 派生/聚合/互斥桶/job usedTokens；MC/TD/online-progress 数学与跨 scope 拒绝。
- Rust `tests/verification.rs` 2 条：scope roots/contract 绑定真实 commitment claim、broader claim 拒绝、缺失记录、cwd 越界、命令不匹配、跨 scope 隐藏；host port 成功/失败/超时/未绑定/无端口、outcome 升级与 verificationRunIds 接线、invalidation 级联（run/contract/revalidation/skill dependency/audit）、revalidation 回写。
- JS `memory-eval-verify.test.mjs` 2 条：真实 addon 的 evaluation 全链路往返（goal/progress/evaluate/jobs/cost/strategy/错误码）与 verification 全链路往返（真实承诺、contract、port 执行、invalidation、revalidation、端口异常传播、audit）。

## 4. 设计/边界说明

- 存储复用既有 v10 `goal_specs / progress_states / step_assessments / trajectory_assessments / task_outcomes / strategy_assessments / evaluation_runs / eval_jobs / inference_costs / verification_* / validation_contracts` 表，未改 schema 或 manifest，迁移兼容。
- 所有评分/聚合/状态机在 Rust；TS 只做序列化、ids/clock 供给与端口回调。
- 平台真实值不伪造：没有观测的 criterion 是 unknown；没有 preregistration 或未知 token/harm 的 utility 为 null；未绑定 fingerprint/commit 的通过是 `completed_unverified`；没有写过的表返回空/0；`revokedSkillIds` 为空因为未改 skill 记录。
- 作用域：评测按任务 scope 或 `<sessionId>:turn:<n>` 的 session scope 授权（owner-console 可跨）；验证按绑定记录/承诺的 scope 授权。授权不通过时：列表过滤、get 返回 MEMORY_NOT_FOUND、写操作返回 FORBIDDEN。

## 5. 仍未迁移 / C-01 残留（不可写成完全修复）

**评测**
1. 原始 session 事件切片、canonical source hash、`deriveSteps`、token/harm 从事件提取、tamper 检测、inferred goal spec 自动从首条用户消息创建：**未迁**。`evaluate-task` 接受宿主显式提供的 `observations` / outcome / tokens / harm，不在 Rust 内读取 session 事件。
2. `step_assessments` 仍无写入者：不计算 step 的 delta/direction/epsilon/pairedReplicateSe/sequential alpha/informationGain/required regression 明细；trajectory 的 `steps=0 / validSteps=0`。这些字段在既有表/schema 中保留但本切面无值。
3. 无模型型 evaluator（LLM judge、prompt/rubric provider/model 调用、延迟/用量自动采集、fallback/degraded 评估运行）；`evaluation_runs` 只记录本地 turn_evaluation 完成行。`enqueueTurnEvaluation` 自动入队/后台调度器未接，`run-eval-jobs` 需显式调用。
4. `run-eval-jobs` 只执行持久 payload 以 `turn_evaluation` 形态写好的 `EvaluateTaskInput`；不支持 reflection/consolidation job 执行、执行超时、取消或 job 级并发控制（review round 2 已实现 worker lease owner+token fencing：complete/fail 必须携带 claim 返回的 leaseToken，过期被夺约的旧 worker 以 CONFLICT 被拒、任务幂等重放按 owner+token 校验；见 `spec-67-code-review-round-2.md`）。
5. 成本不会从模型/embedding/rerank 调用自动记录；需要宿主显式 `record-inference-cost`。summary 先在 Rust 读取至多 5000 行再聚合（未做 SQL 级全表聚合）。
6. strategy 的 calibration/连续策略自动评估、预测与真实 outcome 的自动对照未接；evaluate-task 只写一条本地 online-progress 观察。

**验证**
7. command templates 不持久化在本轮表里：每次 register/run 由调用方显式传入模板，Rust 校验；宿主侧命令注册表/状态展示/默认并发限制（maxConcurrency 只校验不执行全局并发门）未迁。
8. host port 的失败只保留稳定错误码（napi 回调拒绝→HOST_PORT_FAILED；Cancelled/DeadlineExceeded→cancelled/timeout）；端口级超时/取消信号传递、原始宿主错误码透传未迁；`verification_run` 未接 abort token。
9. 通过/失败 run 不写 promotion evidence/policy decisions，不改写 memory record 的验证引用/版本；stale 合同只 suspend，不自动修复；对 suspended 合同失败不会生成新 revalidation。
10. `revokedSkillIds` 恒空：未撤销依赖 skill 的模型调用权限（只 suspend `verification_skill_dependencies` 行并 audit）。
11. world predictions 的 `verificationRunId/taskOutcomeId` **自动结算未接**；本轮只实现评价结果对 task_outcomes 的 upgrade 与 verificationRunIds 写入（与旧 evaluateTask 的接线一致）。
12. 旧 TS 验证服务/评测服务的全部宿主入口、设置页/管理面板/工具 schema、quality 报表中的 promotion 字段（没有 promotion 数据仍为 null/0）未接。

**共同**
13. H-05（旧 342 条测试逐条等价迁移）、H-06（跨平台/签名/真实 DSH CI）、H-07（真实 DSH 模型链路/性能）等不在本票内，未验证；C-01 仍为部分修复，不能据此关闭 #67/#79。
