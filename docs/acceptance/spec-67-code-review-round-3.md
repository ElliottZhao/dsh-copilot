# Spec #67 补齐轮 3 — code review round 3 处置记录（review-fixes）

- 分支：`g3-review-fixes`；worktree：`.agents/worktrees/g3-review-fixes`；基线：`integration/spec-67-rust-core` @ `1fd8390`。
- 提交：`2a874d3`（实现修复）、`f81c667`（测试与 host-infer 绑定补充），本文件随后提交。未 push、未合 integration、未关 issue/改标签。
- 结论：**可合并的修复轮，但不是全绿**。两份 review 的 High 项与 specified Medium 项已处理；`R3-S05` golden/enum 覆盖为 **partial/deferred**，`SPEC-R3-02` 生产可达性为 **deferred**，低优先级 `SPEC-R3-08/09/10` 与 smell `J01–J06` 未处理。C-01 仍不能关闭。

## 1. 逐项处置

### 已修复（fixed）

| ID | 处置与证据 | 验证 |
| --- | --- | --- |
| **R3-S01 / SPEC-R3-04** conflict 动态 decision id | Rust 不再从固定 host ID 预算临时多取：decision id 由 conflict case id 确定性派生 `pdec_conflict:<conflictId>:<claimIndex>`（`crates/dsh-copilot-memory-core/src/world/conflicts.rs:656`）；conflict case id 仍来自 host Ids。TS 无需按 claim 数量预算。 | Rust `world_governance_round3.rs:98,150` 的单/双 decision 断言；JS `memory-core-world.test.mjs:332` 真实 napi tie + experiment + 2 decisions 写回、typed `list-decisions` 往返通过。 |
| **R3-S02 / SPEC-R3-04** legacy migration >32 | Rust 逐行派生 `pdec_legacy:<commitmentId>`（`promotion/mod.rs:1523`），`migrate_legacy_policy_state` 不再接收/消耗 IdBag（`:1484`）；TS 从 `runtimeForPromotion` 删除 32 个 pdec 预分配（`packages/memory/src/adapters/napi-memory-module.ts` 的 promotion 分支）。 | Rust `tests/promotion.rs:654` 40 行迁移无 host ids 通过；JS `memory-promotion.test.mjs:197` 经真实 napi 34 行 scanned/migrated/audits=34、唯一 decision ids、二次 already=34。 |
| **R3-S03** host-infer 不信任 worker ctx | supervisor 在发出请求前从**宿主请求 params** 快照 CallCtx（`supervisor.ts:83,884`）；`handleInferRequest` 仅按 requestId 绑定到未完成 host 请求的快照，忽略帧里的 actor/purpose/deadline，取快照身份并换新 AbortSignal（`:553` 起）；找不到 host 快照则 `FORBIDDEN` fail-closed，不调用端口。 | JS `packages/media/test/host-infer.test.mjs:308`（篡改 actor/purpose 仍用真实 host actor 调用端口）、`:327`（未知 requestId 不到达端口）；fake worker 新增 `host-infer-tamper`/`host-infer-unknown` 模式（`packages/media/fixtures/fake-media-worker.mjs`）。 |
| **SPEC-R3-01** 未确认 candidate 不得自动 active | promotion 只有 evidence tier 前进；commitment 若 `user_confirmed=0 && status=candidate`，`to_status` 保持 `candidate`（`promotion/mod.rs:687-699`），不写 active、保持非 actionable；只有显式 `govern confirm` 设置 `user_confirmed=1/status=active`。status 已达 active 的记录保持 active。 | Rust `tests/promotion.rs` ladder 先断言 candidate/non-actionable/`recallEligible=false`，再 `govern confirm` 后断言 active/actionable；JS `memory-promotion.test.mjs` 同步断言。autonomy/gate 测试按新语义更新。 |
| **SPEC-R3-05** 冲突 policy_decisions 合法枚举 | 写入/返回 `policy_decisions` 前把 commitment status 映射为契约 `MemoryGovernance`（candidate/active→active，disputed→disputed，superseded/archived/retired→retired）与 `MemoryValidity`（superseded/retracted/archived/rejected/retired/expired→invalidated，否则 current）（`world/conflicts.rs:587-598,627-628` 及 JSON/SQL 参数）；响应 JSON 与 DB 同值。 | `world_governance_round3.rs:98` winner + `:150` tie 断言合法 governance/validity，并通过 `MemoryPromotionRequest::ListDecisions` typed 读回 `Retired/Invalidated`、`Disputed/Active`；JS tie 测试也断言字段。 |
| **SPEC-R3-06** 非 team task-experience 重放 ACL | replay 分支对所有已有行（team 与非 team）执行 `experience_writable`（`governance/tasks.rs:235`）：team live membership；非 team owner scope 或 legacy task/project visibility；不匹配 `FORBIDDEN`。 | 新增 `tests/task_lineage.rs:531`：proj-beta actor 知道 childSessionId+runId 重放 `record-task-run` 与直接 `record-task-experience` 均 `FORBIDDEN`；owner/same-project actor 仍幂等成功。既有 team 测试通过。 |
| **SPEC-R3-07** 澄清门生命周期 | promotion 阻塞查询只认 `pending/unconfirmed` 且 `expires_at > now` 的活门（`promotion/mod.rs:626`）；`pending` 过期先落 expired；`confirmed` 显式 yes 释放，`expired/closed/blocked` 为终态不再阻塞且不再占用 task-tree one-gate 预算（`request_clarification_gate` 计数 `:1281`，仅 confirmed 或未过期 pending/unconfirmed 计数），可重新 request 新门。 | Rust `tests/promotion.rs:618` 新回归：blocked 后照常晋升并可重开；unconfirmed 在窗口内仍拒、过期后不再阻塞但永不视为同意；既有 lifecycle 测试更新通过。 |
| **SPEC-R3-03** autonomy window unknown 统计 | `unknown_trials = counts.unknown`、`unknown_rate = unknown/total`（`promotion/mod.rs:963,997-998`），total 为窗口内 unique 数。 | `tests/promotion.rs` window 测试新增 supported×2 + unknown×1 的 mixed 窗口（unknown=1, rate=0.25），并把 102 行窗口被截断的前 2 行设为 Unknown，断言截断后 unknown=0。 |
| **R3-S04** TaskExperienceRecord.scope 可选 | Rust `pub scope: Option<ScopeRef>` + `#[serde(default, skip_serializing_if="Option::is_none")]`（`crates/dsh-copilot-contracts/src/memory.rs:512` 附近）；TS `readonly scope?: ScopeRef`（`packages/contracts/src/memory.ts:327`）；生产仍写 `Some(owner_scope)`。属于 §8 允许的可选结果字段，不单独 bump。 | `task_lineage.rs` scope 断言改为 `Option`；typecheck 与 cargo 全量通过。 |
| **R3-S06** v1 wire 重命名 | 按 §8 对破坏性重命名做版本 bump：`MEMORY_CONTRACT_VERSION = 2`（Rust `version.rs:4`，TS `versions.ts:3`），golden `versions.memory=2`（`packages/contracts/golden/v1.json:3`），`packages/contracts/test/memory.test.mjs` 断言 2。保留 review 修复后的规范键 `replayOK/resetOK`、`type`，TS `RecallCredibleInterval` 不再声明输出上的 `level?`（输入仍用 `RecallCredibleIntervalInput`）。 | core/contracts/manifest/equivalence/typecheck 测试通过；属 v2 破坏性窗口，旧 v1 严格消费方需按版本协商拒绝或迁移。 |
| **R3-S07** worker 自造 System actor | 删除 `internal_admin_ctx` 与公开无 ctx 的 `index_admin`；唯一公开入口为 `index_admin_with_ctx(input, &CallCtx)`（`crates/dsh-copilot-media-worker/src/media/admin/index.rs:19`）。测试改为构造真实测试 CallCtx 并传入。同时删除无用 `content_hash` 读取。 | media-worker 全量测试通过（含 `host_infer_embedding.rs`、`media_admin_domain.rs` 更新）。 |
| **R3-M01** warning 清理（本 diff 直接引入项） | 删除 `task_runs.rs` unused `ScopeKind`、`tasks.rs` 未用 recall import、`conflicts.rs` unused `COMMITMENT_COLUMNS`、`media/admin/index.rs` `let _ = &content_hash` 死读取。 | `cargo check --tests` 通过；仓库既有警告仍有，未宣称 warning-free。 |

### Partial / Deferred（明确未做完）

| ID | 状态 | 原因与下一步 |
| --- | --- | --- |
| **R3-S05** golden/enumValues 覆盖 | **partial / deferred** | 未新增 promotion request/result、`AutonomyBudgetWindowResult`、`ClarificationGate`、Task* / `TaskRunOrigin` / `TaskRunPhase` 的 golden 样本与 enumValues；`schema.test.mjs` 的 zero-uncovered 仍只覆盖 round-3 的四个旧域文件。原因：本轮时间用于 High/Medium 行为修复与回归，未扩 golden 面。下一步：按 §8 为新增 action/result/input 与 Task* 补样本+enumValues+Rust `assert_sample`，把 `memory-promotion.ts` 与 Task* 加入 TS schema 全量覆盖/action 覆盖门；`analyze` 第三参里函数字段单列 runtime-only 豁免。 |
| **SPEC-R3-02** promotion 生产不可达 | **deferred** | 仍未在 verification/credit/evaluation 的真实写入路径自动记录 `promotion_evidence`、自动供给 autonomy window 或接 neverAsk 设置；只有测试/宿主显式调用 `module.promotion`。原因：需要跨 verification/credit/evaluation 事务与 promotion 证据/预算/门槛的耦合设计，风险较大，未在本轮临时接线。下一步：在 Rust `execute_verification_*` / 信用写入同一 Immediate 事务中为成功/失败证据调用 promotion evidence writer（或事件 outbox），并提供宿主窗口 feeder 与设置读取；增加「真实 verify/credit → promotion evidence → 晋升」的端到端测试并更新 g3-promotion 验收。 |
| **SPEC-R3-08** analyze 第三参 richer variant 双端等价 | **deferred（Low）** | 仍只有 TS-only `MediaAnalysisProgress` 样本，无 Rust 同类型与 equivalence 断言；函数字段 `onProgress` 仍为 runtime-only。下一步：把可序列化 options/progress 放共享 contracts 并加 golden/equivalence；函数字段 documented 豁免。 |
| **SPEC-R3-09** `fromVersionId/toVersionId` 往返语义 | **deferred（Low）** | 仍是审计展示 `<commitmentId>@rN`，record-evidence 仍只接受 commitment id；未改 API。下一步：至少在契约文档标注非可回灌 version id，或让输入接受 `@rN` 并校验 revision 存在。 |
| **SPEC-R3-10** budget 恰好占满时世界预测缺 degraded | **deferred（Low）** | 未改 recall 预算耗尽时的 receipt/degraded 标记。下一步：即使记忆项占满预算也走选择判定并置 truncated/degraded，加预算刚好占满测试。 |
| **R3-S03 残余** | **partial hardening** | 仍按 `requestId` 在未完成 host 请求快照中绑定；被完全攻破的 worker 若把一个并发中 host 请求的 requestId 当作另一个请求来用，supervisor 无法区分。彻底修复需在 `inferReq` 帧增加父请求 id（Rust worker 协议、TS protocol golden、supervisor pending 绑定同步）。当前已阻断任意 actor/purpose 伪造与未知/非 issued 上下文。 |
| **R3-J01–J06 smell** | **未处理** | 不阻塞，按 lead 指示可不动：promotion 单文件过大、冲突写回手写 SQL/JSON、NewDecision 重复、预测结算重复 rebuild、media 测试读私有表、碰撞风险等。 |

## 2. 实际验证（本 worktree）

环境：Windows win32-x64 / Niubash；Node 26.14.0；pnpm 12.25.1；`CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432`。

| 命令 | 结果 |
| --- | --- |
| `pnpm install --frozen-lockfile --offline --store-dir C:/Users/ellio/.dsh/pnpm-store/v11` | exit 0；26 packages reused 100%，lockfile 未改 |
| `pnpm typecheck` | exit 0（contracts build/typecheck + root tsc + memory/media typecheck） |
| `pnpm test` | exit 0；contracts **15**、architecture-boundaries **11**、memory **43**、media **62** → **131 passed / 0 failed** |
| `pnpm test:cargo` | exit 0；**42 个 test-result 块合计 204 passed / 0 failed / 0 ignored**（基线 201，新增/扩展后 204） |

新增/更新的关键测试：Rust `tests/promotion.rs`（ladder confirm 语义、unknown 统计、gate blocked/expired/unconfirmed 生命周期、40 行 legacy 迁移无 ID 预算）、`tests/world_governance_round3.rs`（单/双 decision 派生 id + 合法 enum + typed ListDecisions 往返）、`tests/task_lineage.rs`（非 team 重放 ACL）；JS `memory-promotion.test.mjs`（confirm 前置、unknown trial、34 行 napi 迁移）、`memory-core-world.test.mjs`（真实 napi tie+experiment 2 decision）、`host-infer.test.mjs`（篡改 ctx 不影响身份、未知 ctx fail-closed）。

## 3. 已知风险 / 迁移注意

- `MEMORY_CONTRACT_VERSION=2` 会触发版本不匹配的严格旧消费方拒绝；这是 §8 对重命名的政策要求。`golden/v1.json` 文件名仍是 v1，但 `versions.memory=2`。
- conflict decision id 从 host 预分配改为确定性 `pdec_conflict:<conflictId>:<claimIndex>`；legacy migration decision id 为 `pdec_legacy:<commitmentId>`。若外部有按旧随机 id 关联的日志/索引需迁移或按 triggerRef/logicalId 查询。
- 未确认 candidate 的 evidence tier 可以升到 provisional/established，但 commitment 仍为 `candidate`，`recallEligible=false`，显式 `govern confirm` 后才 active/actionable；legacy migration 扫描会把这类仍 candidate 的记录一并审计（不再假设 evidence 晋升会把 status 改成 active）。
- `TaskExperienceRecord.scope` 在 Rust 输出仍总有值，仅类型/wire 允许缺省；旧的 v1 样本可反序列化。
- media admin 公开无 ctx 的 `index_admin` 已删除；仓内测试全部迁移到 `index_admin_with_ctx`。
- 源 checkout 未被修改：中途误触的 `crates/dsh-copilot-memory-core/src/world/conflicts.rs` 已 revert，源 checkout tracked status 干净（仅既有未跟踪项）。
