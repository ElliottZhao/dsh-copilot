# Spec #67 Round 4（最终清零轮）独立 Spec 审查报告

- 审查角色：独立 Spec 审查子代理（fresh context；只读；未修改仓库）。
- 审查请求基线：main = integration = 755bc90，对比基线 e501f89。
- 审查快照：integration/spec-67-rust-core = af10bc7；main = origin/main = 49a7080（2026-12-25 03:41 +08 记录）。审查期间 lead 在合并 W1/W7 的收尾提交，755bc90 → af10bc7 新增提交：311e7f3（恢复 golden 断言）、49a7080（合并）、b372661、fa161d5（W1 文档）、af10bc7（合并 W1 文档/测试）。
- 范围：排除 packages/strategy/**、crates/dsh-copilot-strategy-worker/**、docs/adr/0016-strategy-lab-rust-duckdb.md、docs/architecture/strategy-lab.md，以及 AGENTS/README 的 Strategy Lab 段落。W5 的证据位于未合入的 worktree .agents/worktrees/r4-w5-real-dsh（r4-w5-real-dsh @ 75347e9），作为其交付自报阅读，不计入 main 已交付。
- 材料：docs/acceptance/spec-67-final-closure-plan.md、GitHub issues #103–#111（以及 #67/#79/#55 的当前状态、评论与依赖）、docs/acceptance/spec-67-final-acceptance.md、spec-67-round4-w1/w2/w3/w4/w6/w7/w8-quality.md、round3 code-review、W5 worktree 的 spec-67-round4-dsh-acceptance.md / spec-67-round4-w5.md / w5-evidence.json、perf 报告与 JSON、相关代码。
- 方法：要求逐条对账；对关键实现做代码抽查；在 af10bc7 实跑 contracts schema gate 与 Rust round4_golden；用 gh 查看当前 GitHub issue/依赖/CI 状态。未重跑全量 pnpm test / cargo test / build / verify:package / DSH clean-profile（这些仍需 lead 的最终证据）。

## 0. 统计

| 严重度 | 数量 | 说明 |
| --- | --- | --- |
| High | 7 | 阻断 DoD 的缺失项、未合并的必需修复、或核心“生产闭环”未接通 |
| Medium | 8 | 要求部分达成、行为偏离旧规格、ACL/覆盖缺口、证据过期 |
| Low | 2 | 授权细节与范围说明 |
| 合计 | 17 | |

结论：**以快照 af10bc7 计，Spec #67 Round 4 尚未达到 Definition of Done（8 条中仅部分有证据，多个 High 未关闭）。** 代码主体（W1 后期提交、W2、W3、W4、W6/W7 的大部分、W8 的质量债）确有实质交付，但尚不能按计划 §1 宣布“清零”。lead 已告知 W1/W5 正在修补下列部分 High/Medium；本报告对 af10bc7 已提交树判定，未提交修改不计入结果。

## 1. Findings

### High

#### R4-S-H01 — W5 未合入 main；main 上的 memory_* 工具在真实 DSH 中仍会整体注册失败／memory_search 输出校验失败
- 严重度：High。
- 要求来源：计划 §1 DoD 3“真实 DSH clean-profile（临时 DSH_HOME + 最新本地 tarball）跑通第 4 节 W5 的场景清单并保留原始输出/摘要；真实模型网关任务与真实 Whisper smoke 记录证据”；§3 W5 Done“clean-profile 输出证据归档到 docs/acceptance/spec-67-round4-dsh-acceptance.md ... 证据来自最终 main 源码”；issue #108 Done。
- 代码/证据位置：packages/memory/src/adapters/memory-tools.ts:175-211（memory_search output schema 无 recallEventId/worldPredictions）、:341（实际返回 recallEventId）、:927（memory_list_entities 输出使用 type: ['string','null']）；未合入分支 r4-w5-real-dsh 的 diff 只有该文件 + 新 schema 测试 + 验收脚本/文档（git diff --stat 755bc90..r4-w5-real-dsh）。W5 worktree 的 docs/acceptance/spec-67-round4-dsh-acceptance.md §2（第 30-37 行）记录了真实 DSH 中两个生产缺陷：DSH assertSupportedJsonSchema 对 type 数组抛 “type arrays are not supported”，memory 插件注册循环异常后回滚已注册工具，导致整个 memory_* 工具面消失；memory_search 因 value.recallEventId “is not a declared property (additionalProperties: false)” 被 DSH 拒绝。
- 证据：在 af10bc7 的 main 上上述两处代码仍原样存在（grep 确认 :927；schema 194-211 行无 recallEventId 字段）；W5 的修复版本与 root-cause 记录只在未合并 worktree 中。即 main 的 W5 交付缺失，且当前 main 在真实 DSH 上 memory tools 仍不可用。
- 建议：把 r4-w5-real-dsh（至少 memory-tools.ts 两处修复 + memory-tools-schema.test.mjs / memory-search-output-schema.test.mjs）合入；在最终 SHA 重新 pack 并跑 clean-profile，回填 spec-67-round4-dsh-acceptance.md 的 Final rerun；合并前不要让 W5 的“全部达成”被当作 main 状态。

#### R4-S-H02 — 最终 main 的 GitHub Actions ci 非绿；W7 的“最终 main CI”占位未回填
- 严重度：High。
- 要求来源：计划 §1 DoD 2“GitHub Actions 的 ci 在 main 上全绿（Windows 全量 + ubuntu/macos/windows Node 24 构建/smoke + Node 22.18/24/26 load smoke）；失败即修，不能以‘workflow 已配置’代替”；issue #110 Done“最终 main 的 CI run 全绿 URL + 跨平台/Node22.18 证据”。
- 证据位置：docs/acceptance/spec-67-round4-w7.md:134-136（最终 main CI 由 lead 回填，校验树差异仅为文档）、:152（CI_RUN_PLACEHOLDER）。GitHub 当前状态（2026-12-25 03:41 查看）：run 51652007546（head 49a7080，main ci，push）conclusion=failure，7/7 jobs 均未启动，注解均为 “The job was not started because recent account payments have failed or your spending limit needs to be increased ...”；同 SHA 另有 51652007414 同样 failure。755bc90 的 run 51648552351 为 cancelled；adf8ce9 的 51607355489 为 failure（cargo --offline 缺依赖）。唯一 7/7 success 是更早的 integration eae9348 上的 51616881912，非最终 main。
- 证据说明：失败原因是 GitHub 账户付款/额度限制，不是代码断言；但 DoD 2 明确要求 main 上实际全绿，不能以“已配置/之前绿”替代。W7 文档第 7 节仍空白。
- 建议：由 lead 解决 GitHub billing/spending limit（或记录用户书面 waiver，但计入未满足 DoD 2）；在最终同步的 main SHA 上重新触发并回填 URL/7 jobs 结果；更新 W7 §7。

#### R4-S-H03 — DoD 7 / W8 收尾完全未完成：验收 checkbox 仍 partial、无 Round4 最终验收报告/评论、#55 仍被 #67 阻塞、Round4 issues 全开且带活跃标签
- 严重度：High。
- 要求来源：计划 §1 DoD 7“验收文档 5 个 checkbox 全部改成‘达成’；#67/#79 有最终验收 comment；#55–#66 的阻塞关系正式更新（解除 #67 阻塞，不擅自关闭它们）；所有本轮 issue closed 且无残留 ready-for-agent 等活跃标签”；§3 W8 Done；issue #111 必须完成项。
- 证据位置：
  - docs/acceptance/spec-67-final-acceptance.md:16-20 的 5 个 checkbox 仍分别是“部分达成（CI 未实际运行）/未达成（…）/部分达成/部分达成/部分达成”；该文件最近改动仅 adf8ce9 加 closure-plan 链接；docs/acceptance/spec-67-round4-final-acceptance.md 不存在（ls 无此文件）。
  - gh（03:xx 查看）：#103 OPEN（无 label）、#104–#111 全部 OPEN 且带 ready-for-agent；#67、#79 为 CLOSED（自 2026-12-23），但最后评论是 round-3 进展（#67 2026-12-24T14:29Z） / 初版验收（#79），没有 Round4 最终验收 comment。
  - GraphQL：issue #55 blockedBy = [#67]（仍存在）；#55 body 仍“状态：ready-for-agent”；#56–#66 均 OPEN + ready-for-agent（不擅自关闭它们是对的，但 #55 阻塞关系未正式更新）。
  - docs/acceptance/spec-67-code-review-round-3.md:5,26-36 仍将 R3-S05、SPEC-R3-02、R3-S08/09/10、R3-S03 残余、J01–J06 列为 partial/deferred；没有 Round4 的逐项关闭/最终验收接受表（W8 计划第 95 行要求逐项关闭或列入接受项）。
  - docs/acceptance/spec-67-round4-w8-quality.md:6,99 明确把最终复核、checkbox、#67/#79 comment、#55、issues 标签收尾留给 lead；快照中这些均未发生。未找到最终双轴 review 的归档文档/最终 acceptance 报告（其中 Medium 接受项缺失）。
- 建议：在代码/CI 绿之后，由 lead 完成 W8：重写 5 个 checkbox 为达成并附真实证据；写 Round4 final acceptance 报告与 review 记录（含 Medium 接受项）；发 #67/#79 最终 comment；从 #55 的 blockedBy 移除 #67（用 issue-tracker 规定的方式）并更新 #55 body/相关标签；关闭 #104–#111、清 ready-for-agent；处理 #55–#66 的标签（不关票）。

#### R4-S-H04 — memory forget target=TaskData 是“假成功”：只删了旧规格约一半的表，静默吞 SQL 错，无测试与审计
- 严重度：High（隐私/数据删除正确性；在 af10bc7 的已提交树中）。
- 要求来源：计划 §3 W1 第 53 行“MediaRef 剩余边界、memory_forget_request/rollback 等 unsupported 面：按 C-01 原规格迁移（不得恢复旧 TS）”；issue #104 必须完成 3；计划 W1 Done“测试中越权/暂停仍拒绝；…取消/失败不写半成品”；此前 C5 明确把 forget/rollback 列为 unsupported 待迁。
- 代码位置：crates/dsh-copilot-memory-core/src/governance/transitions.rs:936-949（fn forget_task_data，表数组仅 12 张；if let Ok(removed) = tx.execute(...) 吞掉 SQL 错误；无 audit）。
- 证据：e67fd9c 旧 TS packages/memory/src/correct-forget-cascade.ts:227-241 的 TASK_AND_SESSION_TABLES + TASK_ONLY_TABLES 还包含 inference_costs、recall_events、memory_use、recall_attributions、reflection_episodes、decision_runs、goal_specs、memory_credit、counterfactual_runs、promotion_evidence、world_experiments、world_rules、world_predictions、verification_runs；另有 conflict_cases、memory_correction_proposals、clarification_gates、task_experience_provenance、memory_skill_sources。旧实现还写 memory_cascade_audits 的 task_delete 审计并重建派生。新实现只删 task_run_lineage、task_experiences、memory_task_states、memory_forget_requests、observations、eval_jobs、progress_states、step_assessments、trajectory_assessments、task_outcomes、strategy_assessments、evaluation_runs，然后返回 deleted=true。grep 全仓 crates/dsh-copilot-memory-core/tests 与 packages/memory/test 无 TaskData/forget_task_data 测试（round4_closure.rs 的 forget_request_lifecycle 测试也只测 Request/Resolve Forget，不测 TaskData）。
- 影响：用户请求删除 task 数据时，决策/信用/推广证据/世界预测/验证运行等敏感派生数据仍留在账本，API 却报告成功（与旧规格不符，且是安全/隐私面）。
- 建议：按 legacy 完整表集合恢复 cascade（含 task_experience 依赖、clarification_gates、冲突/修订提案）并写 cascade audit；对缺表/缺列做明确 schema 兼容而不是吞错；增加 TaskData forget 的 Rust + napi 测试（含“成功=不残留”与 foreign actor 拒绝）。备注：审查时 .agents/worktrees/r4-w1-memory-production 有未提交修改正在补全此 cascade（未计入 af10bc7 结论），需合入并验证。

#### R4-S-H05 — W1 的 autonomy window feeder 没有生产调用者，仍只有显式 API 与测试可达
- 严重度：High（W1 的核心目标“从只有显式 API 与测试可达变成真实生产闭环”未达成）。
- 要求来源：计划 §3 W1 目标第 48-52 行；“提供 host-driven autonomy window feeder（从真实 trials 汇总窗口，阈值/降级/harm freeze 生效）与 neverAsk 设置读取；promotion 自动评估可在真实流程触发”；issue #104 必须完成 1：提供 host-driven autonomy window feeder（真实 trials 汇总，阈值/harm freeze/配额生效）。
- 代码/证据：crates/dsh-copilot-memory-core/src/promotion/mod.rs:1226 feed_autonomy_window、:1960 只在 MemoryPromotionRequest::FeedAutonomyWindow 分支被调用；grep crates/dsh-copilot-memory-core/src 与 packages/memory/src 中没有其它调用者。TS packages/memory/src/adapters/napi-memory-module.ts:589-590 只是把 action 透传到 Rust；packages/memory/src/index.ts 的 1s/2s 调度只调用 runMemoryEvalJobsPass（index.ts:237），不调用 feed-autonomy-window/apply-autonomy-budget-window。实际调用只出现在 packages/memory/test/memory-round4-w1.test.mjs:42-49 与 memory-promotion.test.mjs:120。
- 影响：真实运行中 credit/verification/evaluation 会自动写 evidence/policy decision，但没有东西会喂 autonomy window 或自动应用预算；阈值/harm freeze/配额只在宿主显式调两个新 action 时才生效。W1 文档把“已交付”当成了“已闭环”，与计划目标不符。
- 建议：在真实生产路径（例如 eval-job 调度/后台 pass、credit settle 后或插件生命周期）调用 feed/apply；至少让 plugin 的一个周期性或事件驱动 pass 自动喂真实 credit trials；加 host-switch 测试证明确实自动冻结/消耗。

#### R4-S-H06 — W3 的 D4 真实 provider 验证缺失：tags/embedding/speakers/diarization 只经 fake HostInfer，W5 证据也没有补上
- 严重度：High（W3 Done 明确要求“不只是 fake”“无 fake 成功”）。
- 要求来源：计划 §3 W3 第 62-67 行（tags/embedding host.infer 真实 provider 路径（不只是 fake）；speakers/diarization 通过 host.infer 生产路径接通；…“如主机没有本地模型文件，必须明确采用 host.infer 生产路径为验收口径并在 W5 用真实 provider 验证；不能以‘未配置’放行‘已迁’声明”；Done“上述所有 target 真实跑通（真实 worker 进程 + 明确可用的 host 端口）；无 fake 成功”）；issue #106 必须完成第 1 条与 Done。
- 证据：docs/acceptance/spec-67-round4-w3.md:6,17-19,58-61 明确“D4 采用 lead 明确确认的验收口径：显式 host.infer 生产端口是 tags/embedding/speakers/diarization 的验收路径…真实 provider 验证归 W5”；其列出的测试（media_round4.rs、media_rpc.rs、host-infer.test.mjs）都是 fake HostInfer 端口。W5 worktree 的 docs/acceptance/spec-67-round4-dsh-acceptance.md §1（第 19-27 行）的“真实模型 provider”只覆盖 MemoryModels extract/embed/rerank/synthesize 与真实 Whisper；全文与 spec-67-round4-w5-evidence.json 的顶层键（schema/source/environment/cleanProfile/faults/hotReload/uninstall/memoryModels/whisperSmoke）均没有 host.infer、speakers、diarization 的真实 HTTP/端口调用记录。W3 依赖 W5 补齐的这个证明在快照中不存在（W5 分支已有未提交的 scripts/acceptance/r4-w5-media-host-infer.mjs，属审查时进行中的工作，未计结果）。
- 影响：按计划 W3 不能声称“全部落地”，因为没有任何证据证明生产 host.infer 端口能与真实 provider 对 tags/embedding/speakers/diarization 跑通；现有证据只能证明 Rust worker 侧逻辑 + fake 端口。
- 建议：在最终 main 上真正注入一个可用的 HostInfer（Magpie 或 host 提供器），跑 tags/embedding/speakers/diarization 四类 analyze，保存 run/task/evidence 摘要与命令；若协议/供应商无法支持某类，需在验收表明确写明并请 lead/用户裁定（不能以 fake 代替）。

#### R4-S-H07 — 最终树的全量本地验证没有绿证据；W1 文档自述 pnpm test 失败、全量 cargo 未完成，且 755bc90 上 golden 测试曾真实失败
- 严重度：High（DoD 1 未证实；这也是不能关闭 DoD 的前置条件）。
- 要求来源：计划 §1 DoD 1“main 上 pnpm typecheck、pnpm test、pnpm test:cargo、pnpm build、pnpm verify:package 全绿；Node 与 Electron Node 24 的真实 addon/worker smoke 通过”。
- 证据：docs/acceptance/spec-67-round4-w1.md:129-137（§10 最终实跑）：pnpm test 在 strategy 包构建 Rust worker 时因 D: 磁盘写满失败（os error 112）；pnpm test:cargo 因磁盘不足“未能在本机完成”；只跑了 typecheck、round4_closure、round4_golden、schema 等专项。W1 文档更早的 §7 仍为“待填”，最终 §10 的 pnpm test 行并非 exit 0。W6/W7 文档的绿色全量是在各自的旧 worktree/旧树（f9b9392 / 9c8ea7f 等）上跑出的，不是 af10bc7。另：我在 755bc90 上独立执行 cargo test --manifest-path crates/dsh-copilot-contracts/Cargo.toml --offline --test round4_golden，结果 FAILED：every golden sample must be asserted by a Rust contract type（缺 MemoryMaintainResult.background-tombstones 断言；W1 合入时丢失）；该失败直到 311e7f3 / 49a7080 才修复。修复后我在 af10bc7 重跑 round4_golden 2/2 PASS、schema.test.mjs 6/6 PASS。
- 影响：最后一次合并后的全量 test / cargo / build / verify:package / Node22.18+Electron24 smoke 没有最终树证据；并且就在本次审查会话中，最终树曾出现真实红测试。因此 DoD 1 不能按已达成记。
- 建议：lead 在最终 SHA 上完整复跑五条命令与 4 个 smoke，归档退出码/计数/日志（并确认 D: 空间），在 final acceptance 报告引用。若确为环境（磁盘/账单）问题，仍需最终成功结果或明确的外部 waiver。

### Medium

#### R4-S-M01 — decision 每任务调用预算把 Skipped（无模型调用）记录也计入，偏离旧 TS 语义并可能被永久耗尽
- 严重度：Medium。
- 要求来源：计划 §3 W1 第 52 行“decision cache/per-task budget/external-inference gate”；issue #104 第 2 条同项。旧实现（e67fd9c packages/memory/src/decision-store.ts:211-216）countTaskDecisionCalls 明确只统计 outcome IN ('success','failure','timeout','degraded')（不计 skipped/cache_hit）。
- 代码位置：crates/dsh-copilot-memory-core/src/decision/mod.rs:669（SELECT COUNT(*) FROM decision_runs WHERE task_id = ?1，无 outcome 过滤）；:673 tokens 同样不限 outcome；:651-689 gate；当 gate 拒绝时 engine.rs:1315-1320 走普通 Judge 写路径，并经 decision/mod.rs:1437（及 failure_result 的 :820-835 插入）写入 Skipped 行。
- 影响/证据：provider 不可用、decision 被禁用、外部推理关闭、预算被拒都会产生 Skipped 行；这些行占用 maxCallsPerTask，下次真实模型可用时预算已被耗尽；循环的失败重试还会继续增加。测试 decision_runtime_gate_caches_results_and_enforces_budget_and_external_inference_policy 未覆盖“先 Skipped 后 Success”的场景。审查时 W1 worktree 未提交修改已把该 SQL 改为 outcome IN (...)，需合入并加回归测试。

#### R4-S-M02 — eval-job 自动调度器永远不使用 LLM evaluator 模型端口；“自动 scheduler”和“显式模型端口”仍是两条不交叉的路径
- 严重度：Medium。
- 要求来源：计划 §3 W1“eval_jobs 的显式/自动 scheduler；LLM evaluator 经显式模型端口”；W1 目标“从只有显式 API 与测试可达变成真实生产闭环”；issue #104 第 2 条。
- 代码/证据：packages/memory/src/adapters/eval-scheduler.ts 的 runMemoryEvalJobsPass 调 module.evaluation({ action: 'run-eval-jobs', ...})；packages/memory/src/adapters/napi-memory-module.ts:785-790 只有在 input.action === 'evaluate-task' 且 models.evaluateCriteria 存在时才走 evaluationWithModels，因此 run-eval-jobs 永远走普通 evaluation。Rust crates/dsh-copilot-memory-core/src/evaluation/mod.rs:969 RunEvalJobs → jobs::run_jobs；jobs.rs:337 直接调用本地 evaluate_task(conn, input, …)，没有 CriterionObservation/host evaluator 回调。新增测试 explicit_evaluator_model_port_produces_criterion_observations 只覆盖显式 evaluation_with_models 路径。
- 影响：默认真实插件由 index.ts:237 自动跑的 eval jobs（turn_evaluation）只做确定性地本地评估；即使配置了 MemoryModels.evaluateCriteria，自动 scheduler 也不会使用它，LLM evaluator 仍是显式 API 才可达。
- 建议：让 scheduler/run-eval-jobs 在 claim 每个 job 时调用宿主模型端口（或把模型回调经 napi 传入 jobs runner），并加“scheduled job 使用模型标准观察”的测试；否则在验收中明确降级范围。

#### R4-S-M03 — 新 ops-export 的 ACL 过滤不全：pages/webhooks/webhooks-deliveries/metrics 未按 actor 过滤，且无管理员门；函数注释声称 ACL-filtered
- 严重度：Medium（ACL 数据暴露；policy 模块整体是否 host-trusted 存疑，见下）。
- 要求来源：既有团队 ACL/跨 scope 隔离（round 2/3 已建立的边界；计划 W1 Done “测试中越权/暂停仍拒绝”）；C-01 原规格中的旧 ops 导出应有角色/范围限制；issue #104 C-01 剩余面。
- 代码位置：crates/dsh-copilot-memory-core/src/policy/ops.rs:289-338 ops_export；:294-310 metrics 是全库 COUNT；:312-326 webhooks/webhook-deliveries 全表读取 url、creator 等；:328-336 pages 返回所有 scope 的 id/name/question。仅 viewer（:299-310）使用 actor_can_read。函数注释（:289-290）写明 “ACL-filtered per actor”。execute_policy（policy/mod.rs:12-48）与 engine.policy_with_token（engine.rs:1170-1189）没有 admin/owner 门。
- 证据/影响：round4_closure.rs:704-713 只以 owner ctx 调 ops 导出，未测试 foreign actor；所以 pages 的 question/name、所有 webhook url 与交付状态会对任何能调用 policy(OpsExport) 的 actor 可见。另说明：既有 audit_deletion/audit_policy（ops.rs:218-285）也忽略 ctx、全库读取，所以 policy 模块可能被约定为 host-trusted 管理面；但若是这样，ops_export 的 ACL-filtered 注释和 viewer 过滤就是误导，且新端点扩大了暴露面。
- 建议：要么像 viewer 一样对 pages/webhooks 加 actor/scope 过滤（metrics 至少只给 admin）；要么在 policy dispatch 统一加 admin 授权，并在注释/契约中写明；加 foreign actor 负向测试。

#### R4-S-M04 — 旧测试等价矩阵仍把 6 条 diarization 测试标为 NA（理由仍是“W3 未实现”）
- 严重度：Medium（W4 Done/H-05 的证据矩阵与实际不符）。
- 要求来源：计划 §3 W4“从 e67fd9c 导出…逐条 map 到新测试名或 N/A+理由”“Done：等价矩阵 100%”；issue #107 同项。
- 证据：docs/acceptance/spec-67-legacy-test-equivalence.md:197、203-207（编号 96–101）仍为 NA，理由写 “adf8ce9 契约树 … 仍为 MEDIA_NOT_IMPLEMENTED；W3 … 负责…；该分支合入后其新测试即本项等价测试”。W3 已合入且 media_round4.rs / media_rpc.rs 已包含 speakers/diarization 测试；W4 文档自己（spec-67-round4-w4.md:42、142）要求 W3 合入后把这 6 条更新为 W3 新测试名。文件头仍写 “MIGRATED 455 / NA 91”（:9）。
- 建议：把 6 行更新为 W3 的具体具名测试，重算统计（至少 NA 85 / MIGRATED 461 或实际审计数），复验引用仍存在。

#### R4-S-M05 — W6 的 after 性能基线采集于 Round4 起点 adf8ce9，不是最终树；DoD 5 的“与最终树同机对比”未完成
- 严重度：Medium。
- 要求来源：计划 §1 DoD 5“同机迁移前旧 TS 基线已实测并归档…与最终树同机对比并证明预算内”；§3 W6“与最终 main perf-baseline-round4-* 对照”；issue #109 必须完成 2。
- 证据：docs/acceptance/spec-67-perf-before-after.md:5（迁移后 commit adf8ce9）；:163 “after 数据采集于 adf8ce9… lead 将在 W1–W4 全部合并到最终 main 后…重采”；docs/acceptance/perf-comparison-round4.json 的 afterSourceCommit=adf8ce90244e190cde0c9380bd9d64789b03112b、generatedAt=2026-12-24T15:14:42.192Z；spec-67-round4-w6.md:99 同样承认待最终 tip 重采。当前最终树在 after 之后又合入了 W1/W2/W3（含 unconditional world selection、receipts/evidence writers、retention/maintenance、diarization 等）以及 W5 待合并修复，不能假定不改变被测量路径。
- 建议：在最终 SHA 重新跑 scripts/acceptance/bench-acceptance.mjs 与 compare-perf-round4.mjs，更新 after JSON/报告（旧 before 数据可保留）；若预算仍满足，再声明无回退。

#### R4-S-M06 — W5 验收文档的最终复跑缺失（“见文末 Final rerun”但文件没有该段，且证据早于最终合并）
- 严重度：Medium（该文档的 Done 明确要求证据来自最终 main 源码）。
- 要求来源：issue #108“从最终 main 重新 pack 四个 tarball…证据来自最终 main 源码”；计划 §3 W5 Done。
- 证据：.agents/worktrees/r4-w5-real-dsh/docs/acceptance/spec-67-round4-dsh-acceptance.md 共 92 行，§7（第 89-91 行）写“见文末 Final rerun 段落（合并 W1–W4 后…重新打包、重建、重跑 clean-profile 与 typecheck/test/test:cargo/build/verify 的记录）”，但文件在第 92 行结束，无 Final rerun；W5 分支 HEAD 75347e9 只合入到 755bc90 后又未合入 main。该文档 §1 的证据来自 W5 自身轮次（adf8ce9 起点的 worktree），不是最终 main。
- 建议：合入 W5 到最终 main 后按该段承诺重跑并追加原始结果；确认 5 个 tarball（含 strategy）与 clean-profile 的最终 SHA。

#### R4-S-M07 — decision runtime policy 只通过显式 set-runtime-policy 可达；没有 host config/启动 wiring，也没有 admin 授权
- 严重度：Medium。
- 要求来源：计划 §3 W1“decision cache/per-task budget/external-inference gate”；issue #104 第 2 条；此前 g2 遗留明确列 legacy decisionModelMaxCallsPerTask/MaxTokensPerTask、decision-disabled、external-inference-off 配置门控未迁（docs/acceptance/spec-67-followup-g2-memory-credit.md:96）。
- 证据/代码：crates/dsh-copilot-contracts/src/memory_decision.rs:513-524 DecisionRuntimePolicy::default 为 decision_disabled=false、cache_enabled=true、max_calls/tokens=None、external_inference_allowed=true；写入口仅 decision/mod.rs:1444-1450 SetRuntimePolicy（无 admin(ctx) 检查），读入口 GetRuntimePolicy。packages/memory/src/contracts.ts:87-118 的 MemoryConfig/ResolvedMemoryConfig 没有任何 decision/externalInference 字段；全仓 packages/memory/src 只有 napi 透传，没有 set-runtime-policy 调用；README/文档也未给出如何从配置启用。测试 decision_runtime_gate… 通过显式 set 设置 policy。
- 影响：默认行为不是从用户配置读取（externalInference=false 等旧语义无配置面）；若宿主不显式调用新 action，gate 相当于没有生效。任何能调 policy/decision 的 actor 还能改全局 policy（是否受 host 信任见 M03 说明）。
- 建议：从 MemoryConfig/RuntimeOptions 读取并写入初始 policy（或至少由 apply() 配置），为外部推理/预算/禁用提供生产配置与迁移说明；对 set-runtime-policy 加 admin/owner 授权与测试；文档写明默认值。

#### R4-S-M08 — DoD 8 未满足：仍有 3 个 r4 worktree/分支，main 与 integration 未同步
- 严重度：Medium（收尾条件）。
- 要求来源：计划 §1 DoD 8“工作区干净（仅允许未跟踪 .local/ 及用户/别处的已有文件），无临时 worktree/分支；main 与 origin/main 同步”；§4.5 合并后清理。
- 证据（03:41 快照）：git worktree list 有 5 个：主 checkout、r4-w1-memory-production、r4-w5-real-dsh、r4-w7-ci-platform、spec-37-self-recursive-memory（后者为允许保留的既有）。git branch 仍含 r4-w1/r4-w5/r4-w7。main=origin/main=49a7080；HEAD/integration=af10bc7（ahead 3，未 push）；W1 的最终文档/测试提交（fa161d5、b372661）与 golden 修复未到 main。
- 建议：完成合入与验证后同步 main/origin，把已合并分支/worktree 清理（保留 spec-37），最后再记录 DoD 8。

### Low

#### R4-S-L01 — verification 命令模板的隐式持久化绕过 register-commands 的 admin-only 门
- 严重度：Low（授权一致性/文档）。
- 要求/依据：verification/mod.rs:147-149 register_commands 明确 admin(ctx) 才可注册模板（“owner-console only”）；prepare_verification :514-522 在找不到已注册模板时直接 save_template(input.command)，没有 admin 检查（虽然其后会做 scope_writable 等授权）。任何被允许在该 scope 跑 verification 的非 admin 调用者首次使用一个新 commandId 时，其 argv/cwd/timeout 会被全局持久化；之后其它调用者相同 commandId 的 argv 会被忽略（:516 起以已注册模板为准）。
- 建议：把隐式保存限制为同一 admin 授权，或只读已注册模板；在文档写明首次注册语义并加越权测试。

#### R4-S-L02 — 范围边界：W7 文档 §8 等把 Strategy Lab 并行工作混入 Round4 分支
- 严重度：Low（仅边界说明，不作实质判定）。
- 证据：docs/acceptance/spec-67-round4-w7.md:138-152 记录 Strategy Lab 合入后的 Windows DuckDB 并发构建修复、packages/strategy/scripts/cargo-job-policy.mjs、test/strategy-build.test.mjs、root package.json 的 strategy 任务改动等；允许范围的 diff 还包含 docs/acceptance/strategy-lab.md、docs/research/financial-api-capability-research.md、test/strategy-build.test.mjs（AGENTS/README 的 Strategy Lab 段按要求排除）。按任务说明这些是另一并行工作，不计入本 Spec Review 的 scope creep/结论；但普通 Round4 验收文档不应把这些算作 #67 的交付证据。未发现本 Round4 允许范围内其它无要求的功能扩展。

## 2. 逐 WP 对账（W1–W8）

| WP | 状态 | 已核实/缺失 |
| --- | --- | --- |
| W1 (#104) | 部分达成（主体已交付，核心闭环仍有缺） | 已见：Rust 事务内 promotion evidence（verification/credit/evaluation）、autonomy feed API、neverAsk 配置、step assessments、eval scheduler 生成、memory_get/reflect/obs/page/skill receipts、forget/rollback/ops-export 新 action、LLM evaluator 显式端口测试。缺/错：H04（TaskData）、H05（feeder 无生产调用）、M01（budget 计数）、M02（scheduler 不用模型端口）、M03（ops ACL）、M07（runtime policy 无配置/wiring）、L01。W1 文档 §10 自述全量 test/cargo 未能在最终树跑完（H07）。 |
| W2 (#105) | 交付（文档自述 + 代码/测试抽查未见阻断） | world_round4.rs 5 条、JS world/task-lineage 新增测试存在；实验执行器、auto adjudication、@rN 别名/authority、prediction reflection、预测信用、session 去重、rerank budget、experience list/get/copy/transfer、team scope 捕获均有实现/测试。未独立运行该组测试；依赖全量绿证据（H07）。 |
| W3 (#106) | 部分达成（D4 真实 provider 证据缺；其余主体交付） | diarization/tags/embedding via host.infer complete（fake 端口测试）、能力协商、TTL/retention/分层缓存/缺帧恢复/维护、embedding 分批+缓存、analyze 幂等、tag identity/切换检测、parentRequestId 硬化、garbage-stdout flake 根因与 10s 预算均有代码/测试。缺 H06（真实 HostInfer provider 验证）。 |
| W4 (#107) | 部分达成（入口可过但矩阵有误；全量未证） | golden/v1.json 617 samples；我实跑 schema.test.mjs 6/6、round4_golden 2/2 通过；schema zero-uncovered 覆盖全部 src/*.ts 且有显式 runtime-only 豁免；旧媒体 legacy golden JSON、546 行矩阵及 289 个唯一新测试引用均存在/可找到。缺 M04（6 条 stale NA）；矩阵具体行为等价性只能抽查，不能代替全量验证。 |
| W5 (#108) | 未交付到 main（证据/修复仅在未合入 worktree）；证据本身也未最终复跑 | H01；M06；real HostInfer（H06）；W5 文档自述 clean-profile、真实 MemoryModels、Whisper、HMR/crash/cancel/timeout/uninstall 等已跑，但 HEAD 未合并，且文档承诺的 Final rerun 不存在。H-04 按计划默认裁定在 W5 文档中陈述，未在 main 侧独立验证。 |
| W6 (#109) | 部分达成 | before e67fd9c 实测/归档、after adf8ce9 实测、compare JSON 有；预算在 adf8ce9 数据下满足；修正了 media 差异解释。缺 M05（final tip after 未重采）。 |
| W7 (#110) | 部分达成 | CI workflow 有 cargo fetch/跨平台修复；Node22.18/Electron24 smoke 在旧树有证据；release-signing workflow + 本地自签验证已验证；生产证书缺按计划 §5 waiver 记录（不另计 finding）。缺 H02（最终 main CI 实际失败/被计费阻塞，W7 §7 空）；H07 全量最终树未证。 |
| W8 (#111) | 部分达成（质量债部分完成，收尾未完成） | F-06 tombstone 实现+契约/测试、F-10 私有表清理/例外记录、J01–J06 接受理由、cargo warning 接受理由已在 w8-quality 文档/代码中；但 H03（final acceptance、checkbox、comments、#55 依赖、issues/标签、round3 deferred 收尾）全部未完成；W8 文档自己明确留给 lead。 |

## 3. DoD 8 条逐项判定（快照）

1. 本地五命令 + Node/Electron addon/worker smoke 全绿：**未证实/曾红**（H07）。W1 文档 §10 自述 pnpm test 因磁盘失败、全量 cargo 未完成；755bc90 上 round4_golden 实际失败直到 311e7f3 修复；af10bc7 仅我独立验证 schema 6/6 与 round4_golden 2/2。缺最终 SHA 的 typecheck/test/test:cargo/build/verify 与 4 个 smoke 的完整记录。
2. main CI 全绿：**未达成**（H02）。最终 main 49a7080 的 ci run 51652007546 failure（7 jobs 均因 GitHub 账户付款/额度限制未启动）；755bc90 run cancelled；W7 §7 未回填。
3. 最终 main clean-profile W5 场景 + 真实模型/Whisper 证据：**未达成**（H01/M06/H06）。W5 文档与修复不在 main；且无真实 HostInfer provider；不存在 Final rerun。
4. 546 条等价矩阵 100% 处置 + 旧/新媒体/记忆 golden + 契约 golden 无未覆盖：**部分达成**。矩阵 546/546 有处置，但 6 条 diarization 仍错标 NA（M04）；golden 门在 af10bc7 实跑通过（617 samples），旧媒体 golden 对照文件存在；旧测试行为等价只能按矩阵自报（部分 MIGRATED 是粗粒度映射），无最终全量测试支持。
5. 旧 TS 基线同机实测归档 + 与最终树对比预算内：**部分达成**（M05）。旧基线已归档；after 是 adf8ce9，不是最终树；最终 tip 重采未做。
6. 最终双轴 review 无未关闭 High、Medium 修复或列入接受：**未完成**。本次 Spec review 是其中一轴；无 Round4 最终 acceptance/review 归档，未列 Medium 接受项（H03）；当前存在多个 High。
7. 5 checkbox 达成、#67/#79 最终 comment、#55–#66 阻塞更新、Round4 issues 全关无活跃标签：**未达成**（H03）。
8. 工作区干净/无临时 worktree 分支/main 同步：**未达成**（M08）。

## 4. 测试与验证覆盖（抽查）

- 独立实跑（af10bc7）：
  - node --test packages/contracts/test/schema.test.mjs → 6 passed / 0 failed（golden DTO exact fields、enumValues、zero-uncovered、action 覆盖、rich semantics）。
  - cargo test --manifest-path crates/dsh-copilot-contracts/Cargo.toml --offline --test round4_golden → 2 passed / 0 failed（617 samples；all enum variants）。
  - 在 755bc90 上同一 round4_golden 曾失败：left/right 列表不等（缺 MemoryMaintainResult.background-tombstones 等断言）；311e7f3/49a7080 后修复。这证明“最终树全绿”不能只凭早先自报。
- 新增测试存在性：round4_closure.rs 9 条，world_round4.rs 5 条，media_round4.rs 5 条、media_round4_embedding.rs 3 条、media_round4_retention.rs 4 条，memory-round4-w1.test.mjs 2 条；矩阵引用的 289 个唯一新测试名都能在对应文件找到。
- 但以下声称行为缺测试或测试不足：
  - TaskData forget（无任何测试；H04）。
  - decision skipped-run 预算（M01；修复需补回归）。
  - ops_export foreign actor/跨 scope 过滤（M03）。
  - 自动 eval scheduler 使用 LLM evaluator（M02；现有测试只测显式路径）。
  - autonomy feeder 的生产调用（H05；现有测试只直接调 API）。
  - 真实 HostInfer provider 的 tags/embedding/speakers/diarization（H06；现有测试 fake 端口）。
  - 最终 SHA 上全量 JS/cargo/build/verify/smoke（H07）；最终 SHA perf（M05）；最终 main clean-profile（H01/M06）。
- 已独立确认通过的那些门只说明契约 golden 与 schema zero-uncovered 在 af10bc7 可过；不等于 DoD 1/2 全绿。

## 5. 建议优先级（lead 行动顺序）

1. 合入 W5 的 memory-tools 两处生产 schema 修复与回归测试（H01），并完成 W1 的 TaskData/budget 修复（H04/M01）；在最终 SHA 重跑全量测试 + build + verify:package + Node22.18/Electron24 smoke（H07）。
2. 合入 W5 文档后补 Final rerun（M06），并在最终 main 执行真实 DSH clean-profile（H01）；补真实 HostInfer provider 验收（H06）；若 provider 受限，书面裁定并更新验收。
3. 给 autonomy feeder 接生产调度/事件（H05）；把 scheduler 接到 evaluator 模型端口（M02）；给 decision runtime policy 接配置/授权（M07/M03）。
4. 更新等价矩阵 6 行（M04）；在最终 SHA 重采 perf（M05）。
5. 解决 GitHub billing 并在最终 main 上取得 ci 7/7 绿；回填 W7 §7（H02）。
6. 完成 W8：最终 acceptance 报告/双轴 review 归档、5 checkbox 改达成、#67/#79 comment、#55 解除 #67 阻塞、关闭 #103–#111 并清 ready-for-agent、清理 r4 worktrees/分支与 main/origin 同步（H03/M08）。

## 6. 结论

按计划 §1 的停止规则，**本快照不满足 DoD，不能宣布 Spec #67 / Issue #79 已在 Round 4 清零**。主要阻断不是“修行为”一句话能解决的自报缺口，而是可复核的状态：W5 的修复和证据不在 main，main 的真实 DSH memory 工具面仍坏（H01）；最终 main CI 红（H02）；收尾文档/issues/标签/#67/#79 comment/#55 依赖未改（H03）；TaskData forget 仍会漏删并假成功（H04）；autonomy feeder 仍 API-only（H05）；真实 HostInfer provider 没有验收证据（H06）；最终树全量测试没有绿证据且刚出现过真实 golden 红（H07）。

正面结论：W1 的事务内 evidence/credit/evaluation 写入、step assessments、eval scheduler、neverAsk、receipts；W2 的 world/task-experience 项；W3 的 host.infer 分析器/TTL/parentRequestId/flake 修复；W4 的 zero-uncovered golden 门（af10bc7 实跑通过）和旧媒体 golden 对照；W6 的旧 TS 基线；W7 的签名/跨平台工作流；W8 的 tombstone/F-10 清理，均是实质交付，不应被此次未达 DoD 的结论抹去。审查时 lead 已派 W1/W5 修补 H04/M01/M03 类代码与真实 HostInfer 验证（未提交修改未计入 af10bc7 快照），需合入后由 lead 在最终 SHA 重跑全套并据实更新本报告的关闭状态。
