# Spec #67 Round 4 W2 验收记录：世界模型、任务经验与记忆剩余语义（C3/C4）

- 日期：2026-12-25（Asia/Shanghai）。
- issue：#105（W2），跟踪 #103。
- 分支：`r4-w2-world-task`；worktree：`.agents/worktrees/r4-w2-world-task`；起点：`adf8ce9`（main / origin/main = integration 起点）。
- 合并：`git merge integration/spec-67-rust-core`（含 W1/W4/W7/W8 等合入，tip 366f7d9 一系；合并提交 `abc6da8`，冲突仅在 `recall.rs`（保留 integration 的 R3-S10 无条件 world 选路 + 本分支 `sessionId`）与 `packages/memory/src/contracts.ts`（同时保留 `captureTeamScopeId` 与 `neverAsk`））。
- 环境：Windows win32-x64 / Niubash；Node v26.14.0；pnpm 12.25.1；cargo/rustc 1.100.1；`CARGO_BUILD_JOBS=2`、`RUST_MIN_STACK=33554432`。
- 结论：issue #105 与计划 §3 W2 的所有条目已交付，Rust 集成测试 + JS host-switch/napi 测试覆盖；无 deferred/follow-up/partial；外部阻塞 = 0。

## 1. 逐项交付与证据

### 1.1 world experiment 执行器 / 验证运行证据回写
- 契约（Rust+TS）：`WorldExperimentRunInput { id, commands[] }`、`WorldExperimentRunResult { experiment, executed, reason, outcomeClass, runId, passed, verificationEvidence[] }`；TS `WorldExperimentRunResult` 的 `verificationEvidence` 为 `PromotionEvidenceResult[]`。
- Rust：`world::prepare_experiment_run / record_experiment_run`（`world/conflicts.rs`）+ `MemoryEngine::world_experiment_run`（与 `verification_run` 同构的两阶段写事务 + host 端口）；napi `MemoryCore.worldExperimentRun`；TS `NapiMemoryModule.worldExperimentRun`。
- 规则：只接受调用方提供且与实验 `allowedCommandId` 匹配的 host `HostVerificationCommandTemplate`；`cwd` 取模板或实验 scope 的 verification scope root，必须解析回同一实验 scope；`timeoutMs = min(template.timeoutMs, budget.maxDurationMs)`；预算先从持久 `runs_used >= maxRuns` 判定为 `experiment_budget_exhausted`（不调用端口、置 `budget_exhausted`）；`completed/failed/cancelled` 为 `experiment_already_terminal`；缺少 scope root 为 `verification_scope_root_missing`；缺少模板为 `MEMORY_INVALID_INPUT`。端口执行后单事务：`verification_runs` + `world_experiments(result_json/status/runs_used/verification_run_ids)` + 对 `hypothesisRefs` 中真实、同 scope、当前、可写 commitment 写 `promotion_evidence`（pass/failure；`independenceKey=world_experiment:<id>`、`coveragePath=world_experiment:<id>:<commandId>`、`sourceRef=<runId>`、`hardVerified=true`）；其余 hypothesis（如 conflict id）跳过。失败/超时 run 也按真实 outcome 记录（status=failed）。
- 测试：`crates/dsh-copilot-memory-core/tests/world_round4.rs::experiment_executor_runs_host_port_records_result_and_writes_hypothesis_evidence`（fake `VerificationCommands` 端口：pass 写证据、预算耗尽不再调端口、fail 写 failure 证据/状态 failed、无模板拒绝）；JS `packages/memory/test/memory-core-world.test.mjs::$worldExperimentRun…` 经真实 napi+addon 跑通端口回调、预算耗尽与不伪造证据。

### 1.2 autoAdjudicateNewRecord（新记录自动 temporal 裁决）
- Rust：`world::auto_adjudicate_new_record`（`world/conflicts.rs`）在 `govern confirm` 提交后调用（`governance/transitions.rs:confirm`，fail-open）。条件与原 TS 一致：新记录 active、fact、validity current（valid_to None）、evidence tier provisional/established；按本地确定性 claim key（NFKC/lowercase/空白归一化/去尾标点/:"="/→/-> / is/are/should be/must be/是/为/使用/采用/用，移植旧 `claimKeyForContent`）找同 scope 旧 active fact 同 key 不同 value；调用纯 `evaluate_conflict(Temporal)` → policy engine 写回（旧记录 `superseded`、valid_to 关闭在新观测时间、conflict_cases、commitment_revisions、policy_decisions）。无 host id 预算要求（自动 conflict id 由 pair 确定性 hash 派生，每候选 savepoint 回滚 fail-open）。对 confirm 在本事务内已先关闭的旧 validTo（等于 admission 时间）在 savepoint 内临时重开再交给 temporal 表决定。同 key 同 value、不同 key、非 fact 均不触发。
- 测试：`world_round4.rs::auto_adjudicate_new_record_alias_and_stored_authority_are_applied` 断言旧记录 Superseded、valid_to=新观测时间（非 confirm 时间）、temporal conflict case 与 `superseded_by_new_valid_observation` decision 落库；无关 key 保持 Active。

### 1.3 旧 versionId 别名 / authority
- Rust：冲突 claim 解析 `resolve_claim_ref`：先 exact commitment 逻辑 id；再接受不可变 revision 快照别名 `<logicalId>@r<N>`（要求 `commitment_revisions` 中该 revision 行真实存在；未知 revision 不解析、不写 decision）。claim 未提供/空白 `authorityClass` 时，从存储 commitment 的 `source_trust`/`user_confirmed` 派生（preference→user_preference；user*/user_confirmed→user_directive；host→host_policy；project→project_rule；procedural→procedural_advice；tool/observation/verified→user_world_statement；否则 model_inference），不再一律默认 model_inference。
- 测试：同上测试：`rec_auth_user@r2` 别名在 normative 裁决中命中 user_directive 并战胜 model_submitted candidate（winnerRef 保留该别名），loser superseded；未知 `@r99` 不解析且 decisions 为空。

### 1.4 prediction reflection 调度
- Rust：`world::conflicts? predictions::schedule_prediction_reflection`：`settle_prediction`（手动与自动结算共用）与 `process_predictions` 到期路径在终止转换后持久插入 `reflection_episodes`：`status=scheduled`、`mode=automatic`、`attempts=0`、`trigger_kind=prediction_settled|prediction_refuted|prediction_expired`、`trigger_ref=world_prediction:<id>:<outcome>`、`outcome_refs_json=[predictionId]`、确定性 id `reflect_pred_<hash>`（不消耗 host ids，`INSERT OR IGNORE` 幂等；UNIQUE(trigger_ref,generator_version)）。unscorable 不调度；结算不调用模型、不阻塞。
- 契约：`MemoryWorldResult.reflectionsScheduled?`、`WorldPredictionProcessReport.reflectionsScheduled? VA`（TS+Rust）返回本轮调度的 triggerRef(s)；`settle_prediction` 返回预测 + 该字段。后续 `derived reflect { triggerRef }` 复用该 scheduled episode（不会新建无关 episode）并更新为 completed。
- 测试：`world_round4.rs::prediction_reflection_is_scheduled_persistently_and_injection_dedup_survives_turns` 断言 schedule triggerRef、episode id `reflect_pred_` 复用、completed；JS 测试断言 `settled.reflectionsScheduled` 值。

### 1.5 预测信用下游（credit / attribution receipt）
- receipt 继续在 `RecallReceipt.injected` 记录预测（logicalId=versionId=predictionId、recordKind=world_prediction、region=world_injection、renderedChars）。
- `record_use` → `record_attribution` → `settle_outcome_credit` 接受 world prediction 作为版本引用：测试用 hard verification + VerifiedTrue + Cited 得 `creditEligible=true`，结算产生 `MemoryCreditRecord`（logicalId/versionId=predictionId、正 credit）。Rust `credit::settle_outcome_credit` 结算后为这些 credit 写 `world_prediction_credits(prediction_id, credit_id, outcome_ref, created_at)` 链接（aux-schema 幂等表），世界域可追溯预测信用。
- 测试：`world_round4.rs` 同测试 `used.useResult.recorded`、`attribution.creditEligible`、settlement credits 含 predictionId、`ListCredits{logicalId=predictionId}` 含 outcomeRef/polarity=1。

### 1.6 跨 turn 注入持久去重
- Schema：aux 表 `world_prediction_injections(session_id, prediction_id, scope_type, scope_id, injected_at, PRIMARY KEY(session_id,prediction_id))`（`store.rs::ensure_world_aux_schema`，v10 版本不重编号）。
- 契约：`MemoryRecallRequest.sessionId?`（TS+Rust）、`WorldPredictionSelectionOptions.sessionId?`。
- Rust：`select_injectable_scoped` 对带 sessionId 的请求读取已注入集合并排除（exclusion reason `already-injected-session`）；`recall` 选路把 request.sessionId 传入；实际写入的追踪：`RecallReceipt` 写事务（receipt.sessionId 或 request.sessionId 回填）与 request.sessionId-only 的 `WriteCommand::WorldInjectionMark` 原子记录“真正渲染出去的预测”（未选中/预算外的不标）；`mark_predictions_injected` 幂等 INSERT OR IGNORE。
- TS 宿主：`memory-lifecycle.ts onPreStep` 的 recall 请求携带 `sessionId: session.id`，receipt 仍保留既有 per-session/turn 防重与单卡去重。
- 测试：Rust 集成测试：首轮注入→同 session 第二轮无预测→别的 session 仍有→request.sessionId 过滤；JS `memory-core-world.test.mjs` 经 napi：sessionId 三连 + select-injectable 带 sessionId 排除 `already-injected-session`。

### 1.7 rerank + world 预算路径集成测试
- Rust 集成测试 `world_round4.rs::rerank_recall_rebudgets_world_predictions_with_the_original_budget`：`deep=true` + `runtime.rerank` + 真实 nil-embedding `MemoryModels`（rerank 返回顺序）→ `reranked=true` 且 `usedChars == 记忆 excerpts + 预测 chars`；把 `maxChars` 设成 `full-1`：预测缺失（不超预算）、`truncated=true`、degraded 含 `world-injection-budget-exhausted`。证明 `finalize_recall` 用原始 maxChars/maxTokens 重新打包记忆+预测，不绕过预算。
- 现有 W4 R3-S10（预算占满时仍报告 degraded）集成后也保留（integration 无条件选路）。

### 1.8 task experience：list / get / copy + transfer 导出/导入（scope 保留）
- 新契约（Rust+TS）：`MemoryGovernRequest` 新增 action `copy-task-experience`、`get-task-experience`、`list-task-experiences`；`TaskExperienceListFilter { scope?, status?, taskId?, limit?, offset? }`；`search-task-experiences` TS scope 加宽为 `'task'|'project'|'all'|'team'|\`team:${string}\``（与 Rust 既有语义对齐）；`MemoryImportSummary.taskExperiences: number`。
- Rust：`governance/tasks.rs::list_task_experiences`（确定性排序 recorded_at DESC,id ASC、limit 1..100 默认 20、offset、scope all/task/project/team/team:<id>、status/taskId 过滤、每行 `experience_readable` 实时 ACL；team-owned 行不会被旧 project_id/task_id 放宽进 task/project 过滤器——同时修正 search 同一边界）；`get_task_experience`（不可读保持 NOT_FOUND）；`copy_task_experience`（读源须 readable；目标 scope validate_scope + 实时 actor_can_write + secret-like scope id 拒绝 + 目标==源拒绝；新 id、新 run key `copy:<newId>`、保留 source 行/scope/status 不变、保留 provenance/evidence/findings/lessons、目标为 candidate、`promotion.copiedFrom`=源 id，aux 列 `copied_from`）。dispatch 在 governance/transitions。
- transfer：`transfer.rs::export_document` 导出 `taskExperiences`（scope 原样 `{type,id}` + fields + arrays + lineage + provenance + copiedFrom；secret-like 摘要/findings 排除并计数）；`summary.taskExperiences`；`import_data` 校验 scope/字段/secret-like，事务内 INSERT OR IGNORE（id 已存在跳过）保留 scope、status、provenance、copiedFrom；`summary.task_experiences`。旧 payload 无 `taskExperiences` 仍可导入（默认空）。
- 测试：`world_round4.rs::task_experience_list_get_copy_and_transfer_preserve_scope_and_acl`（team/project 列表 ACL、分页、get 隐藏、copy 保留源、reader 不能 copy、未授权团队拒绝、export 3 行 scope/provenance/copiedFrom、导入新库后字段与 scope 保留、重复导入幂等）；JS `memory-task-lineage.test.mjs::host auto-capture honours the configured team scope…`（napi list/get/copy/export/import round trip）。

### 1.9 host 自动捕获默认 team scope 规则
- 规则：自动捕获事件不含可信 team 上下文，默认永不自动推导/发布到 team（保持 project/task 归属）；仅当 owner 显式配置 `captureTeamScopeId`（`MemoryConfig`/`ResolvedMemoryConfig`/`Config` schema + resolveMemoryConfig，默认 undefined）时，`memory-lifecycle` 对 main-agent/subagent start/end 的原始事实传 `scope: { kind:'team', id: captureTeamScopeId }`；Rust 仍做实时 team 写 ACL（writer 以上），非成员配置 fail-open 不写入（不会编造记录/权限）。
- 实现：`packages/memory/src/contracts.ts`（config 字段 + resolve + schema）；`packages/memory/src/adapters/memory-lifecycle.ts::captureTeamScope`（main-agent turn/end、subagent start 的 raw facts、subagent end 的 record-task-run）。
- 测试：JS 新测试在 `mount({ captureTeamScopeId:'team-capture-js' })` + 真实 session/event 下捕获 main-agent turn，list team 出现 scope team 的记录。

### 1.10 真实 host 事件 main-agent / external / 深层祖先自动链路
- 既有 `memory-task-lineage.test.mjs::host lifecycle translation…` 继续通过（post-merge 复跑）：真实 Cordis `mount()` 的 session/event（main-agent 成功/中断、空摘要 fallback）、subagent/start+end（本地/外部、三层嵌套 depth/ancestors/rootTurn）、直接 napi 原始事实与幂等 replay。本轮新测试再把 team 配置规则接到同一真实事件链路。

### 1.11 文档 deferred 清零
- `docs/acceptance/spec-67-followup-g3-world-governance.md` §4 标题与内容已标注 Round 4 W2 清零并指向本文；§5 逐项对应（含 §4.6 契约 golden 已补、§4.7 真实宿主/跨平台归 W5/W7，#108/#110）。
- `docs/acceptance/spec-67-followup-g3-task-lineage.md` §5 标题与内容已标注 Round 4 W2 清零并指向本文（team 自动捕获规则、list/copy/transfer、真实 host 链路、golden 补齐；真实 DSH 验证归 W5）。
- 无 deferred/follow-up/partial 留在 W2 范围。

## 2. 契约变更清单（与 W4 golden/zero-uncovered 同步）
新增 TS/Rust DTO：`WorldExperimentRunResult`、`WorldExperimentRunInput`、`TaskExperienceListFilter`。
字段变更（TS+Rust）：`MemoryRecallRequest.sessionId?`；`WorldPredictionSelectionOptions.sessionId?`；`WorldPredictionProcessReport.reflectionsScheduled`；`MemoryWorldResult.reflectionsScheduled?`；`MemoryImportSummary.taskExperiences`。
请求 union 新增 action：`MemoryGovernRequest` 的 `copy-task-experience`、`get-task-experience`、`list-task-experiences`（均有 golden 样本与 Rust round4_golden 断言）。
golden/v1.json：补上述样本/字段、`MemoryGovernRequest.*` 三条 action 样本、嵌套样本（MemoryTransferResult.imported、MemoryTransferStreamResult.imported、MemoryWorldRequest.select-injectable.options、MemoryWorldResult.process）；enumValues 重复键修复（`MemoryMaintainAction` 加回 `background-tombstones`，与 TS/Rust 7 值一致）；`round4_golden.rs` 增加 3 个新 DTO sample 断言、3 条 govern action 断言、`MemoryMaintainAction::BackgroundTombstones` 与合并带入的 tombstone DTO 断言（`MemoryBackgroundJobTombstone`、`MemoryBackgroundTombstoneReport`、`MemoryMaintainResult.background-tombstones`）。
`packages/contracts/test/schema.test.mjs` 零覆盖审计 6/6 通过。

## 3. 实跑命令与计数（最终树，merge 后）

| 命令 | 结果 |
| --- | --- |
| `pnpm install --frozen-lockfile --offline --store-dir C:/Users/ellio/.dsh/pnpm-store/v11` | exit 0；26 packages reused 100%，lockfile 未改 |
| `pnpm typecheck` | exit 0（contracts build/typecheck、root tsc、memory/media typecheck） |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` | exit 0；JS **142 pass / 0 fail / 0 skipped**（contracts 16、architecture-boundaries + memory 48、media 62 等 node --test 汇总 ℹ tests 16/16/48/62，共 142 条 ✔ 且 0 ✖；包含新增 memory-core-world round4 与 memory-task-lineage team capture/list/copy/transfer 测试） |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` | exit 0；**45 个 test-result 块合计 217 passed / 0 failed / 0 ignored**（contracts 含 core 1、equivalence 10、round4_golden 2；memory-core 含新增 world_round4 5 条及 W1 round4_closure；media-worker） |
| `cargo test --manifest-path crates/dsh-copilot-contracts/Cargo.toml --offline --test round4_golden` | 2 passed / 0 failed（每个 golden sample 经对应 Rust 契约类型往返 + 每个 enumValues 对照） |
| `node --test packages/contracts/test/schema.test.mjs` | 6/6 项测试通过（DTO 字段、declarations zero-uncovered、enum、action 样本） |
| `node --test test/memory-task-lineage.test.mjs test/memory-core-world.test.mjs`（packages/memory） | 3 + 7 = 10 pass / 0 fail（新增 JS 轮次 2 条 + 既有全过） |
| `pnpm --filter dsh-copilot-memory build` | exit 0（TS 构建成功；release native addon 编译并复制 `native/dsh_copilot_memory_core.node`；sqlite-vec staged） |

定向迭代失败/修复（均在本轮内修复后全量复跑绿）：合并后 `round4_closure.rs` 3 处 W1 新测试的 `MemoryRecallRequest` 字面量补 `session_id: None`；`round4_golden.rs` 补合并带入的 `MemoryMaintainAction::BackgroundTombstones` 与 tombstone DTO 断言、补 W2 新 DTO/action 断言；`MemoryGovernRequest.copy-task-experience` 在 TS NAPI `runtimeForGovern` 补 1 个 `record` id（首次 JS 测试报 host runtime did not supply enough identifiers）；JS world 测试注册 verification scope root 后再跑 experiment。一次 `pnpm test:cargo` 曾遇 Windows 页面文件不足 `os error 1455`（并行其它 worktree 构建致内存压力，非代码失败），错峰重跑 exit 0，以上计数取自最终退出 0 的完整日志。

新增 Rust 集成测试文件：`crates/dsh-copilot-memory-core/tests/world_round4.rs`（5 条，全绿）：
1. experiment_executor_runs_host_port_records_result_and_writes_hypothesis_evidence
2. auto_adjudicate_new_record_alias_and_stored_authority_are_applied
3. prediction_reflection_is_scheduled_persistently_and_injection_dedup_survives_turns
4. task_experience_list_get_copy_and_transfer_preserve_scope_and_acl
5. rerank_recall_rebudgets_world_predictions_with_the_original_budget

新增/修改 JS 测试：`packages/memory/test/memory-core-world.test.mjs`（round4 worldExperimentRun + reflection + session dedup）+ `packages/memory/test/memory-task-lineage.test.mjs`（team capture + list/get/copy/transfer 经 napi）。

## 4. 外部阻塞 / 残留
- 外部阻塞：0（无证书/用户裁定/外部服务需求）。
- W2 范围 deferred/follow-up/partial：0。
- 明确非目标（计划 §5/其它 WP）：真实 DSH clean-profile/真实模型（W5/#108）、跨平台/Node22.18/Electron/CI 签名（W7/#110）、旧测试等价矩阵/golden 全量普查（W4/#107）、性能基线（W6/#109）。
