# Spec #67 follow-up — g2-memory-credit（决策与召回信用迁入 Rust）

- 分支：`g2-memory-credit`；基线：`integration/spec-67-rust-core` @ `326b9dc`；worktree：`D:\workspace\项目\dsh-copilot\.agents\worktrees\g2-memory-credit`。
- 对应 issue：#83（C-01 决策 / 召回信用未迁移部分）。不改 #55–#66，不关闭 issue，不 push，不合并 integration。
- 结论：**C-01 的部分补齐**。决策模型端口/runs/outcome/成本/校准/门控与召回 receipt/use/attribution/credit/counterfactual 后验/技能级联均以真实 Rust 领域 + 持久化 + 契约 + napi + 薄 TS 转发交付，并有新回归/契约测试；**C-01 仍是 blocker**，下面 §5 精确列出未迁清单与风险。没有恢复旧 TS 领域、没有双写或生产回退开关、没有预置/伪造任何决策或信用数据。

## 1. 已交付的真实能力

### 1.1 决策（Rust `crates/dsh-copilot-memory-core/src/decision/`）

- **决策模型端口**：契约 `MemoryDecisionModel::judge` + napi 回调 `NapiDecisionModel` + TS `MemoryDecisionModel`；Rust 只接收规范化答案/usage/model/provider/latency，不持有凭据、不联网；TS adapter `decisionModel` 注入。没有模型 port 时 judge 落一条 honest `decision-provider-unavailable` skipped run（或使用调用者显式提供的 fallback），绝不伪造预测。
- **封闭题与归一化预测**：`noul`（概率）、`choice`（closed criteria 概率分布/选择）、`score`（ordinal/continuous，可选分布/区间）；state 规范化 JSON 哈希（只落哈希，不落 state）、大小上限、凭据样文本拒绝；criteria/instructions 严格校验；`abstain`/`unknown` 是一等值，`probability/choice/score` 保持 `null`，不会变 0；非法答案/类型不匹配/缺失答案落 `decision-invalid-response` failure run（无 fallback 时 `decision="abstain"`）。
- **decision runs / outcome / 成本**：走单写者，写入既有 `decision_runs`（raw/calibrated 分开、content-free state hash、input hash、usage、latency、gate/applied/applyReason、failure code、fallback）；每次 judge（成功/失败/跳过）写一条 `inference_costs(purpose='decision_model')`（cache hit 不产生成本，本实现未启用 cache）。outcome 校验按题型（noul bool/0/1；choice 必须在 closed label；score 数值；ordinal 必须整数 level index），更新 observed/split/cluster/independence/contamination，并重建 derived calibration；scope 可见性隔离（foreign actor 不能 list/get/record outcome）。
- **proper score / 校准 / 状态**（`decision/scoring.rs`、`decision/calibration.rs`）：
  - noul：Brier、log loss、base rate、Brier skill score、ECE/10 个 reliability bins；choice：multiclass Brier、log loss、BSS、ECE/reliability bins；ordinal score：ordinal Brier（cumulative）、MAE、interval coverage；continuous score：MAE、RMSE、interval coverage（CRPS 字段按旧 TS 点预测语义等于 MAE，非完整预测分布 CRPS）。
  - fit-only 校准器：`binary-histogram-beta2-pav`、`multiclass-histogram-beta2-pav`、`affine-least-squares`；只使用 fit split、未被污染、已观察 outcome 的行；按 task/cluster+independence key 去重；输出 `calibration_state` 的 n/nTasks/nEff/abstainCount/window/estimator/properScore/properScoreValue 等；新 question/rubric version 会把旧版 calibration state 标成 `invalidated`。
  - 显式冻结门控：`DecisionCalibrationPolicy` 持久化在既有 `memory_meta`（固定 id `decision_calibration_policy`）；默认 `structural-r0-not-frozen` 不门控。只有 frozen policy 且 calibrated state 满足 required split、样本数/任务数/nEff、proper score、BSS、ECE 条件才 `gateEligible`；只有 `intendedUse='gate'` 且 eligible 才 `applied=true` 并给 `effectiveDecision`；`analysis/display` 始终只是 advisory。
  - `GetRun/ListRuns/ListCalibration/GetCalibration/RebuildCalibration/GetPolicy/SetPolicy` 全部走真实表、按 Actor scope 过滤。

### 1.2 召回信用（Rust `crates/dsh-copilot-memory-core/src/credit/`）

- **真实 recall 产生 receipt**：`MemoryEngine::recall_with_token_and_receipt` / `recall_with_models_and_receipt`；只有真实 recall 成功后才写 `recall_events`，`injected_json` 来自真实返回 items（`logicalId=commitment id`，`versionId=<logicalId>@r<commitment_revisions 最新 revision>`，rank，recordKind，renderedChars/tokens），query 只存 SHA-256 hash，记录 renderedChars/budgetChars、surface、task/session/turn/step 与 scope；返回 `recallEventId`。真实 recall 失败不会写 receipt。
- **薄 TS 接线**：pre-step `auto_card`（memory-lifecycle）与 `memory_search` 工具真实传入 `receipt` 上下文；TS `NapiMemoryModule.recall` 剥掉 adapter-level `receipt` 字段，将 receipt context 通过单独参数传 napi。其他 surface（memory_get/memory_reflect/page/observation/skill）当前可通过 `record-receipt` 显式记录，但尚未自动接入。
- **use 只在真实暴露时记录**：`record-use` 要求 id@version 曾出现在真实 receipt；无 receipt 时按 task 或 session+turn slot 找同一轮真实暴露；cited/applied 必须有 anchorRef；logical/version 必须成对；reporter/confidence/selfReported 校验；同 receipt+item+kind+anchor 幂等返回 `MEMORY_USE_ALREADY_RECORDED`；未暴露返回 `recorded:false, code:'MEMORY_USE_NOT_EXPOSED'`；foreign scope 看不到 receipt/use。`record-receipt`（用于非 recall surface）同样要求 bounded injected items、scope 授权、query 仅 hash，不支持伪造 credit。
- **attribution 只在有证据轴时写入**：读取 receipt 必须存在且暴露该 id@version；接受 contentTruth/effect/verification/cause/outcomeRef/independence/soft/judgeOnly/counterfactualRunId；effect 资格化（online 不能声称 interventional、randomized/IV/paired-ablation/reset+replay/counterfactual 约束等）、独立 hard verification、soft/judge-only 只能 weak update；推导 use summary（strongest use、anchors、selfReportedOnly）、memoryDefect/usageIssue/creditEligible/highConfidence/costFlag；落 `recall_attributions`；list 按 scope 过滤。
- **counterfactual 后验结算**：`record-counterfactual-run` 强制 `writeFrozen=true`、校验所有 replay/reset/irreversible/CI/estimand/design 字段，真实写 `counterfactual_runs`（causal 仅当资格条件满足；onlineUse 固定 forbidden）；attribution 引用真实 run 时自动填 replay/snapshot/CI 字段并标记 offline。
- **memory credit**：`settle-outcome-credit` 仅在 hardVerifiedSuccess/verified_success 或高可信 memory-defect misled 时给信用；soft/judge-only 只返回 weakOnly、不写 credit；按 outcomeRef+context 幂等（已有 credit 行则返回 `idempotent:true`）；分配方法 `interventional-target`（单/多目标、可选 preregistered coalition shares、sharedCredit/confidenceReduction）、`interventional-coalition`、或 `use-anchors`（按 observed use 权重 0.2/0.5/1，model self-report ×0.5，按 version 取最强 anchor）；写 `memory_credit`；`list-credits` 按 scope 过滤。
- **Dirichlet 后验**：`get-memory-value-posterior` 使用 4 类 Dirichlet(1,1,1,1)、Beta 分位下界（log-gamma/不完全 Beta/二分）、task 与 independenceKey 分组、最小 independence discount、nEff、cost-only exposure 排除、hard/weak trials 分开、promotion/degradation/established eligible、默认阈值与 options 校验；返回真实 `trialsDetail`；含 scope 过滤；没有数据时 `priorOnly:true`，不伪造。
- **技能级联**：`link-skill-rule` 将真实 skill 链接到真实 rule（写既有 `memory_skill_trust.rule_logical_id/rule_version_id` 与 `verification_skill_dependencies`，校验 actor 对 skill/rule scope 的可见性）；负向信用（`signal='misled_memory_defect' && credit<0`）写入后级联到已链接 skill：trust lifecycle→`suspended`、tier→`draft`、model_gate_verified→0、suspended_at/reason 记录；`memory_skill_records` active→candidate、disable_model_invocation=1、revision+1、file_path=NULL、reason；写 `auto_suspended` 审计；曾 active 的 skill 排队 `withdraw` outbox；`settlement.skillCascade` 返回真实条目；重复结算幂等不会二次级联。已 suspended/revoked 的 skill 不再处理。
- **质量报表真实读取**：既有 `quality-ops` 的 calibration decision 计数来自真实 `calibration_state`；新增 `quality.decisions`（runs/withOutcome/gateEligible/applied）与 `quality.credit`（recallEvents/uses/attributions/credits/counterfactualRuns），全部来自真实写入后的表，空表时为 0。

## 2. 改动文件

Rust contracts（新增模块）：
- `crates/dsh-copilot-contracts/src/memory_decision.rs`（新增）
- `crates/dsh-copilot-contracts/src/memory_credit.rs`（新增）
- `crates/dsh-copilot-contracts/src/lib.rs`（导出）
- `crates/dsh-copilot-contracts/src/memory.rs`（`MemoryRecallResult.recallEventId`、`MemoryQualityOps.decisions/credit`）
- `crates/dsh-copilot-contracts/src/ports.rs`（IdPrefix 增加 decision/use/attr/credit/cf）

Rust memory core：
- `src/decision/mod.rs`、`src/decision/scoring.rs`、`src/decision/calibration.rs`（新增）
- `src/credit/mod.rs`、`src/credit/math.rs`（新增）
- `src/lib.rs`（导出新模块）
- `src/engine.rs`（WriteCommand/WriteReply：Decision/DecisionJudge/Credit/RecallReceipt；`decision`/`decision_with_models`/`credit`；recall receipt 版本）
- `src/recall.rs`（`recallEventId: None` 初始值）
- `src/napi_bridge.rs`（`decision`、`decision_with_models`、`credit`；`recall`/`recall_with_models` 额外 receipt 参数；`NapiDecisionModel`）
- `src/policy/ops.rs`（真实 decision/credit 质量计数）
- `src/governance/skills.rs`（`cascade_negative_credit`）

TypeScript contracts / thin adapters：
- `packages/contracts/src/memory-decision.ts`、`memory-credit.ts`（新增）
- `packages/contracts/src/memory.ts`（导出新模块、`MemoryRecallRequestWithReceipt`、`MemoryRecallResult.recallEventId`、quality 字段、`MemoryModule.recall` 接收 adapter-level receipt）
- `packages/contracts/src/ports.ts`（ID_PREFIXES）
- `packages/contracts/golden/v1.json`（仅将 `MemoryRecallResult.recallEventId` 记为 runtimeOnlyFields；未改 `MemoryRecallRequest` 样本）

- `packages/memory/src/adapters/napi-memory-module.ts`（实现 MemoryDecisionModule/MemoryCreditModule，`decisionModel` option，recall receipt 参数转发，runtime id 预分配）
- `packages/memory/src/adapters/memory-lifecycle.ts`（pre-step auto_card 真实 receipt）
- `packages/memory/src/adapters/memory-tools.ts`（memory_search 真实 receipt）

测试：
- `crates/dsh-copilot-memory-core/tests/decision.rs`（2 条）
- `crates/dsh-copilot-memory-core/tests/recall_credit.rs`（3 条）
- `packages/memory/test/memory-decision-credit.test.mjs`（1 条，真实 release napi addon 往返）

未改 Cargo.lock/pnpm-lock；未新增迁移文件（使用既有 v10 表）。

## 3. 实跑测试（在本 worktree）

环境：Windows win32-x64 / Niubash；Node 26.14.0；pnpm 12.25.1；Rust stable 1.100.1；`CARGO_BUILD_JOBS=2`，Rust 测试/构建 `RUST_MIN_STACK=33554432`。

| 命令 | 结果 |
| --- | --- |
| `pnpm install --frozen-lockfile --offline --store-dir C:/Users/ellio/.dsh/pnpm-store/v11` | exit 0；26 packages reused 100%，lockfile 未改 |
| `pnpm typecheck` | exit 0（contracts build/typecheck、root tsc、memory/media typecheck） |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 cargo test --manifest-path crates/dsh-copilot-memory-core/Cargo.toml --offline --test decision --test recall_credit` | exit 0；decision 2 passed / recall_credit 3 passed，0 failed |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm --filter dsh-copilot-memory build` | exit 0；release addon 构建成功（首次约 8m35s），TS dist 更新 |
| `node --test`（packages/memory，含新测试） | exit 0；30 tests，30 pass / 0 fail（新 memory-decision-credit 1 条通过） |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` | exit 0；合并后复跑：contracts 11、architecture 11、memory 32（含新增真实 napi 往返 1 条）、media 50，合计 104 tests 全部 pass / 0 fail |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` | exit 0；合并后复跑：34 个 test-result 块合计 **142 passed / 0 failed / 0 ignored**（contracts + memory-core（含新增 decision 2、recall_credit 3）+ media-worker；也包含 integration 新合入的 evaluation/verification 测试） |

新增测试实际断言覆盖（非占位）：
- 决策：judge 成功归一化/usage 推断/provider/decision/advisory/effective 分离；abstain 与 unknown 保持 null 而非 0；非法模型答案落 failure run；无 port 落 skipped provider-unavailable；fallback 规则；阈值/空 question/criteria 类型/secret state 拒绝；scope 隔离；fit-only calibrator 拟合、heldout 校准、proper score（Brier=0.1、BSS=0.6、ECE=0.3 等）、冻结 policy 门控 applied 仅 gate 使用、新 version invalidation、outcome 类型校验/foreign 拒绝；quality 真实计数。
- 召回信用：真实 recall 写 receipt 并返回 recallEventId；injected 的 id@revision 来自真实记录；无 receipt 不污染表；use 要求真实暴露、anchor 校验、幂等、未暴露拒绝、foreign 不可见；attribution 由 hard independent verification + applied use 得到 supported/evidential/creditEligible；无 use/verification 为 unknown + costFlag；soft/judge-only 为 weak；真实 settlement 写 credit、幂等、无 outcome 不写；posterior counts/alpha/trials；counterfactual run 资格（offline paired ablation CI>delta → interventional），settlement interventional-target；负向信用级联到已链接 skill（suspended/candidate/non-invocable/audit/withdraw outbox），重复结算不二次级联；posterior includeOffline 区分 hardest online trial。
- TS 往返：真实 napi addon 上的 receipt→view→use→attribution→settle→posterior；decisionModel port 经 host callback judge success/abstain/unknown；record outcome→list calibration→get/set policy；quality-ops 读到真实 decision/credit 计数。

## 4. 兼容性与边界

- 持久化只用既有 `schema/v10.sql` 已存在的表：`decision_runs`、`calibration_state`、`inference_costs`、`recall_events`、`memory_use`、`recall_attributions`、`memory_credit`、`counterfactual_runs`、`memory_meta`、`memory_skill_trust`、`memory_skill_records`、`memory_skill_audit`、`memory_skill_outbox`、`verification_skill_dependencies`；没有新迁移、没有改锁文件。
- 版本标识：receipt/credit 使用 `<commitmentId>@r<最新 commitment_revisions.revision>`，不是旧 TS `memory_record_versions.version_id`；未回填旧 version id，也没有对旧租户数据的等价性验证。
- Golden 只新增 `MemoryRecallResult.recallEventId` 为 runtimeOnlyFields（可选字段，Rust 序列化在 None 时 skips）；`MemoryRecallRequest` golden 字段完全不变，receipt context 只在 TS adapter 类型层 `MemoryRecallRequestWithReceipt`，Rust RecallRequest 未新增字段。
- 没有新工具面（模型 tools 不新增 judge/credit 工具）；只提供 host-only contracts + napi + TS module 接口。

## 5. 未迁移 / 未达成 / 风险清单（C-01 仍 partial）

1. **决策未迁**：决策 cache（`cache:true`/`cache_hit`）未实现；per-task decision calls/tokens 预算预检（legacy `decisionModelMaxCallsPerTask`/`MaxTokensPerTask`）、`decision-disabled`、`external-inference-off`、scope-blocked 配置门控未迁；`scopeKeys` 输入字段未用于外部推理 off-scope 判定（review round 2 起非空 `scopeKeys` 被显式以 `UNSUPPORTED` 拒绝，不再静默忽略；见 `spec-67-code-review-round-2.md`）。没有内置磁盘/模型 provider、凭据、HTTP/SiliconFlow 适配（Rust 只走显式端口）；没有把旧 TS 的 `ExternalDecisionModelRuntime` 迁入；没有真实供应商调用测试。
2. **校准未迁细节**：cluster-bootstrap CI 始终 `ci:null`；CRPS 仅点预测等于 MAE（无分布 CRPS）；没有旧 TS 的 calibration policy 全量配置/迁移/多策略；policy 只存单一全局 `memory_meta` 行，不按 scope/模型分策略、不版本化；没有 `cache_hit` 与 per-task 预算成本交互；没有旧全部 error code 语义（例如 secret/oversize 的 legacy tryFallbackNormalizedInput 落盘失败 run——本实现直接拒绝输入不落 run；记录的是更严格行为，属于可见语义差异）。
3. **决策 outcome/成本**：inference_costs 只写一行，未接评测/成本报表 UI、未清理/保留；没有手动/自动重算历史 cost；未迁移旧 TS 的评测/推理成本汇总入口。
4. **召回 receipt**：自动 receipt 只接 pre-step `auto_card` 与 `memory_search`；`memory_get`/`memory_reflect`/page/observation/skill 未自动产生 receipt（仅显式 `record-receipt`）；没有旧 TS 的所有 surface 自动埋点；receipt 只保存 hash，不回放原 query（符合旧语义，但不是查询日志）；没有 receipt 保留/清理策略。
5. **召回信用未迁**：旧 TS evidence 细节的逐字节等价未验证（method/rationale 文本、某些边缘 effect qualification、counterfactual coalition 语义按核心逻辑重实现，可能有可观察差异）；没有旧 TS `recall-credit-service` 的全部 list/filter 字段与 explanation 形状（本实现有 receipt view/items/uses/attributions/explanation，但裁剪了部分 legacy 输出细节）；没有历史 credit 数据迁移/回填。
6. **技能级联未迁全量**：只做显式 `link-skill-rule` 后的 negative credit → suspended/withdraw 级联；没有旧 TS `recordVerificationEvidence`、trust tier evidence math、verification dependency 自动建立/验证失效/revalidation、fingerprint/commit invalidation、host skill 文件自动发布/删除/control.invalidate 回调；cascade 不改 rule 的 governance/validity；没有证据验证 run 表写入（verification 整域仍未迁）。
7. **ACL 深度（review round 2 后已更新）**：decision/credit 的读写路径已改用连接感知的实时 team 成员 ACL（reader 读 / writer 写，撤销即时生效），Actor.scopes 中的 team scope 不再放行；见 `tests/review_round2.rs` 与 `spec-67-code-review-round-2.md`。仍无跨空间搜索/复制。
8. **C-01 其他未迁项保持原状**：评测（goal_specs/progress/states/trajectory、evaluateTask、eval_jobs 队列/租约/执行、strategy assessments）、推广政策（promotion evidence/policy decision 写入、autonomy state、clarify、legacy policy migration）、验证（validation contracts、verification runs/命令端口、revalidation）、控制面作为执行钩子拦截 recall/learning、MediaRef 自动注册全量等仍未迁（详见 `spec-67-followup-summary.md` §2.4）。#83 不覆盖它们，不能据此宣称 C-01 完成。
9. **验证缺口**：只有 win32-x64 Node 26 本机测试；未跑真实 DSH/Electron、设置页、真实模型供应商、性能基准、跨平台/Node 22.18、CI、代码签名/打包；golden/旧 342 条等价迁移（H-05）、H-06、H-07、L-01 等 blocker 不受本切片影响。
10. **维护性**：仍有既有 Rust dead-code/unused 警告；新增代码沿用该仓库单写者通道与既有表，无新 SQL 连接；未来若迁移 cache/预算/外部推理门控，需要把这些配置显式放入 host runtime/policy，而不是在 TS 写业务 SQL。

## 6. 最终合并与复跑结果

- 完成实现提交 `610da03`（feat(memory): migrate decision runs/calibration and recall credit to Rust (C-01 slice)）后，合并 `integration/spec-67-rust-core` 最新 tip `cc3e7f6`（Merge branch 'g2-memory-eval-verify' into integration/spec-67-rust-core）；合并提交 `5757b47`。
- 冲突解决均保留双方新增：`crates/dsh-copilot-contracts/src/ports.rs`（IdPrefix 双方全部保留）、`packages/contracts/src/ports.ts`（ID_PREFIXES 双方全部保留）、`crates/dsh-copilot-memory-core/src/engine.rs`（decision/credit 方法与 evaluation/verification 方法都保留）、`src/napi_bridge.rs`（decision/credit 方法与 evaluation/verification 方法都保留，NapiDecisionModel 与 NapiVerificationCommands 都保留）、`packages/contracts/src/memory.ts`（四条 export 都保留）、`packages/memory/src/adapters/napi-memory-module.ts`（NativeMethod/implements 合并双方接口）。
- 合并后重新 `pnpm install --frozen-lockfile --offline --store-dir C:/Users/ellio/.dsh/pnpm-store/v11`：exit 0（lockfile 由 integration 带入变更，本分支未手改锁文件）。
- 合并后 `pnpm typecheck`：exit 0。
- 合并后 `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test`：exit 0；contracts 11（8 条具名 + 3 个类型探针）、architecture 11、memory 32、media 50；合计 **104 tests，104 pass / 0 fail**。
- 合并后 `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo`：exit 0；34 个 test-result 块合计 **142 passed / 0 failed / 0 ignored**。
- 合并后保留的 integration 能力（evaluation/verification）测试同样全部通过；本分支未修改其实现。最终 HEAD 为本文档随后的小提交（父为 `5757b47`）；未 push、未合并回 integration、未关闭 issue、未修改标签。
