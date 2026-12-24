# Spec #67 follow-up — g-memory-policy (ACL / MediaRef / control plane / quality ops)

- 分支：`g-memory-policy`，基线 `integration/spec-67-rust-core` @ `47b2461`。
- 范围：C-01 的 **部分** 补齐——把团队空间 ACL、MediaRef 元数据、记忆控制面（pause/resume/neverAsk）、质量 ops 与删除/控制/策略审计搬到 Rust 领域核心并经 napi 暴露；TS 只保留 DTO 翻译与工具/设置页接线。
- 结论：上述范围内已真实落地并有 Rust + 真实 addon/Cordis 测试；**C-01 整体仍未完成**（评测/决策/信用/推广/验证引擎及其他 C-01 项见下文“未达成”）。没有恢复旧 TS 领域实现、没有双实现或回退开关。

## 1. 落地结构

Rust 领域核心（`crates/dsh-copilot-memory-core/src/policy/`，全部新文件）：

- `spaces.rs`：团队空间 `MemorySpace` 的创建/读取/列举；成员（`user` / `agent` / `role`）授予/撤销/列表；角色等级 `reader < writer < owner`；owner 行受保护不可撤销；重复授权复用同一成员行（`revoked_at` 清空、角色/时间更新）；每次动作写 `memory_space_audit`（content-free detail）；非成员统一 `MEMORY_SCOPE_UNAVAILABLE`，不泄露空间存在性；`owner-console` 作为宿主可信管理员对所有空间持有 owner。
- `media_refs.rs`：MediaRef 元数据（不含二进制）校验（mediaId/contentHash/mime/language/timeRange/transcriptRef；`data:` URI 与凭据样同 locator 以 `MEMORY_CONTENT_BLOCKED` 拒绝）；注册必须绑定到 `scope`、`evidenceId` 或 `envelopeId`，继承 evidence/envelope 的 scope 与 sensitivity 并与显式 scope 做一致性校验；写入 `media_refs`；列举/检索按调用者可见 scope + 实时团队成员关系过滤（reader+ 可读，writer+ 可注册），revoke 立即生效；检索匹配媒体元数据与关联 evidence 摘录。
- `control.rs`：持久控制面 `memory_controls`；`pause`/`resume`（`learning`/`recall`/`prediction`/`all` 别名）与 `never_ask`；可选 TTL（记入 `expires_at`，读取时按时间判断 active）；按 scope 或 global 存储；`memory_control_audit` 记录 before/after、角色、结果；角色只来自 Actor（`owner-console`/`owner`/`admin`/`user`），subagent/agent 被拒绝；返回的 state 只投影调用者可见 scope（全权角色见全部）。
- `ops.rs`：`quality-ops` 聚合（candidateCount/retained 来自真实 `commitments` 与 `commitment_revisions`；`memory_learning_aggregates`、`policy_decisions`、`memory_record_privacy_audit`、`eval_jobs`、`calibration_state`、`world_calibration_state`、`memory_control_audit` 的聚合；无 promotion 时 precision/rollbackRate 为 `null` 而非 0）；`audit-deletion` 读取 Rust `forget` 真正写入的 `deletion_audit`；`audit-policy` 逐列投影 `policy_decisions`（snake_case → camelCase，`evidence_refs_json` → `evidenceRefs`），不编造行。
- `mod.rs`：`MemoryPolicyRequest` 分发。全部策略请求走已串行化的 writer 通道（新 `WriteCommand::Policy` → `MemoryEngine::policy_with_token`），没有新增 SQLite 连接。

副作用集成：`governance/transitions.rs` 的 `scrub_derived` 在证据被遗忘时同时删除其 `media_refs` 行并把 `mediaRefs` 计入 derived counts（MediaRef 随所属证据删除，与原 TS 语义一致）。

契约（`packages/contracts/src/memory.ts` + `crates/dsh-copilot-contracts/src/memory.rs`，追加块）：

- 新 DTO/类型：`MemorySpace*`、`MemorySpaceAuditEntry`、`MemoryMediaRef*`、`MemoryControlStateView`、`PausedMemoryControl`、`MemoryQualityOps` 及子结构、`MemoryPolicyRequest`（带 `action` 判别）、`MemoryPolicyResult`、`MemoryPolicyModule.policy`。
- `packages/contracts/src/ports.ts` 的 `ID_PREFIXES` 追加 `space`/`member`/`mref`/`control`（宿主预分配 id 的稳定前缀）。
- 既有 `MemoryAdministration.manageControl/inspectAudit` 的形状不变，只是不再抛 `UNSUPPORTED`。

napi 暴露：`JsMemoryCore.policy(requestJson, ctxJson, runtimeJson, cancelToken) -> JSON`。TS 适配器 `NapiMemoryModule.policy()` 按 action 固定顺序预分配 id（space-create 3 个、space-grant 2 个、space-revoke/control-apply 1 个、media-ref-register 1 个），其余动作只传 now。

TS 薄适配器接线：

- `packages/memory/src/adapters/napi-memory-module.ts`：实现 `MemoryPolicyModule.policy`，转发到 addon（支持 AbortSignal/cancel/deadline，与现有用例一致）。
- `packages/memory/src/adapters/memory-admin.ts`：`manageControl`（get/apply/audit）走 Rust 策略请求并窄化为原 `MemoryControlAdminResult`；`inspectAudit` 新增 `deletion` / `policy` / `control` 三种 kind（`revision`/`skill` 原样保留）。
- `packages/memory/src/adapters/memory-host-service.ts`：`getQualityOpsForPage`（真实 Rust 报表；legacy 的 `pendingApprovals: 0` 为页面固定字段，Rust 无待审批存储）、`getMemoryControlStateForPage`（真实状态 + legacy `neverAskConfigRef` 常量）、`listMemoryControlAuditForPage`、`listDeletionAuditForPage`（真实 Rust 删除审计，scope 形状 `kind`→legacy `type` 翻译）、`applyMemoryControlForPage` 薄翻译（`pause`/`resume`/`neverAsk`/`delete`/`forget`/`retract`/`correct`/`export` → 控制面、admin.review 或 module.transfer；`rollback` 明确返回 `MEMORY_UNSUPPORTED`，TTL 支持透传为 `ttlMs`）。没有新的 TS 领域 SQL/状态机。
- 模型工具面未新增任何 policy 工具（策略角色仅宿主设置/管理侧使用）。

## 2. 测试与证据

- Rust 集成测试 `crates/dsh-copilot-memory-core/tests/policy.rs`（真实 `MemoryEngine` + 临时 SQLite，不经私有 helper）5 条：
  1. `control_plane_pause_resume_never_ask_and_audit`：初始状态、pause all、resume recall、no_change、never_ask 持久化、非法 kind 拒绝、subagent 拒绝、审计顺序/结果、scoped pause 与 state 投影。
  2. `team_space_acl_enforces_roles_and_keeps_audit_history`：创建/重名冲突/不能冒名 owner、授权 writer、成员 access、非成员不可见（access 报 unavailable、list 为空、get 为 none）、writer 不能授权、成员列表、owner 不可撤销、撤销即时生效、再授权复用同一行、审计动作与 target 字段。
  3. `media_refs_are_validated_scope_bound_and_searchable_through_team_acl`：继承 evidence 的 scope/transcriptRef/timeRange；data URI、凭据样 locator → `MEMORY_CONTENT_BLOCKED`；倒置 timeRange / 非法 hash → `MEMORY_INVALID_INPUT`；未授权 scope 拒绝；scope/kind 过滤、按媒体元数据与 evidence 文本检索、无命中；团队 reader 不能注册、writer 可注册且成员可读、revoke 后不可见。
  4. `quality_ops_read_the_real_ledger_and_deletion_audit_lists_forgets`：remember 后 candidate/retained 计数真实变化；空 promotions 的 precision/rollbackRate 为 null；forget（commitment）后 `audit-deletion` 出现一条对应 `commitmentId`/scope/outcome 的审计；`audit-policy` 空账本返回空而非编造；forget 后计数归零。
  5. `forgetting_an_envelope_removes_its_media_refs_with_the_evidence`：注册 MediaRef 到 envelope/evidence → forget envelope → derived counts `mediaRefs == 1`，再列举为 0（删除级联）。
- TS 测试 `packages/memory/test/memory-policy-switch.test.mjs` 2 条（真实编译的 napi addon + Cordis plugin 挂载）：
  1. `memory control plane, quality ops and deletion audit run over the real napi core`：经真实 `memory_remember` 工具产生记录 → `getQualityOpsForPage` 读到真实 retained 计数；legacy Settings 载荷 `{pause,scope:{type,id}}`/`{action:'resume',resume}`/`{neverAsk}` 写入并在读取中生效；`listMemoryControlAuditForPage` 3 条审计顺序/字段；非法 kind 报 `MEMORY_INVALID_INPUT`、`rollback` 报 `MEMORY_UNSUPPORTED`；`forgetMemory` 后 `listDeletionAuditForPage` 有对应条目且 quality retained 归零。
  2. `space ACL and MediaRef metadata use the host-only policy role over the native addon`：`module.policy` 经 napi 做 space-create（Rust 消费宿主预分配 `space_` id）、grant writer、access/list、media-ref-register（team scope、timeRange 回读）、按 scope+kind 列举、检索、revoke、members、audit 顺序；data URI 注册被 napi 解码为 `MEMORY_CONTENT_BLOCKED`。
- 既有 `packages/memory/test/memory-host-switch.test.mjs` 更新：删除/质量/控制/审计这批原本断言 `MEMORY_UNSUPPORTED`/null 的用例改为断言已迁入的 Rust 真实结果（空账本为空/0/false/null precision）；`direct.manageControl` 覆盖 get/apply/resume/audit；`inspectAudit` 覆盖 deletion/policy/control。

## 3. 未达成 / 仍属 C-01 blocker 的部分（诚实清单）

以下**未迁移**，仍不应宣称 C-01 完成：

- **评测**：`goal_specs`/`progress_states`/`step_assessments`/trajectory、`evaluateTask`、`eval_jobs` 队列/租约/执行、`inference_costs` 记录与汇总、strategy assessments。
- **决策**：`judgeDecision`/`decide`/`recordDecisionOutcome`、决策模型端口、`decision_runs`/`calibration_state` 重建与门控策略；本 slice 只把既有表纳入 quality 计数。
- **回收信用（recall credit）**：`recall_events`/`memory_use`/`recall_attributions`/`memory_credit`/`counterfactual_runs` 的记录、后验数学与结算、级联到技能。
- **推广政策**：promotion evidence 记录、policy decision 写入、autonomy state、legacy 政策迁移、冲突决策；本 slice 只读聚合 `policy_decisions` 并在 `audit-policy` 投影已有行（当前核心无写入者，因而是空）。
- **验证**：validation contracts、verification scope roots/skill dependencies/runs、宿主命令执行端口、失效与 revalidation、审计。
- **ACL 对全量记录面的强制**：本 slice 的团队空间 ACL 仅在 space 用例本身、MediaRef 注册/列举/检索以及控制面 state/audit 可见范围中生效；`commitments`/`seed`/`recall`/`govern`/`skills` 的 `actor_authorizes` 仍只按 `Actor.scopes` 判定，尚未接入“实时团队成员关系”自动扩展；也没有跨空间搜索/复制/遗忘记录等旧 TS 服务方法。控制面的 pause 也仅持久化/审计，尚未作为 recall/learning 执行钩子拦截检索或捕获。
- **MediaRef**：未在 `MemoryEnvelopeBlockInput` 上新增 `mediaRef` 字段并接入 ingest 事务内注册（本 slice 通过独立 `media-ref-register` 与 evidence/envelope/store scope 绑定）；旧 TS 的 `MemoryRefSearchHit.recordRefs`（记录反查）与按记录版本过滤未迁移；删除级联只覆盖 evidence 被 forget 的路径（MediaRef 随证据删除），未覆盖所有派生清理路径。
- **ops 其他**：`MemoryMetrics` / `MemoryViewer` / webhook 订阅/投递 / CLI 导出未迁移；`getMemoryMetrics` 类旧入口仍不可用。quality 的 privacy blocked/redacted、eval_jobs、calibration、promotion 聚合目前依赖未被本 slice 迁移写入方的表（结果为 0，除非其它迁移补上写入者）；不伪造非零值。
- **host 页面 legacy 行为差异**：`applyMemoryControlForPage` 的 `rollback` 返回 `MEMORY_UNSUPPORTED`（未迁回），`correct/delete/retract/export` 走现有 Rust govern/transfer；控制面 legacy 的其它别名/scopeType 形式未全部覆盖；`pendingApprovals` 为页面固定 0。
- 原有 blocker 不受影响：H-01/H-02/H-03 等及 342 条旧测试等价迁移（H-05）、跨平台（H-06）、性能基线（H-07）等仍未由本 slice 解决。

## 4. 验证命令（最终合并后在本 worktree 的实际结果）

- `CARGO_BUILD_JOBS=2 cargo test --manifest-path crates/dsh-copilot-memory-core/Cargo.toml --offline --test policy`：5 passed / 0 failed。
- 合并：先后两次 `git merge integration/spec-67-rust-core`：首次合入 `d1c297b`（g-media-infer，无冲突，合并提交 `b22e88f`）；随后集成前进到 `bd57dc8`（g-memory-models），再次合并并在 `engine.rs`/`napi_bridge.rs`/`napi-memory-module.ts` 解决追加冲突（两边新增都保留：`MemoryPolicy` 与 MemoryModels 的 `capture`/`extractCandidates`、`MemoryModelOrchestration`），合并提交 `584b174`。最终 HEAD 为本文件随后的小提交（其父为 `584b174`），集成 tip `bd57dc8` 已是 HEAD 祖先。
- 合并后 `CARGO_BUILD_JOBS=2 pnpm typecheck`：exit 0。
- 合并后 `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm --filter dsh-copilot-memory test`：构建 napi addon（release）+ **24 条** memory TS 测试全部 pass（policy-switch 2 条 + 其它包合入的 tests；0 fail）。
- 合并后 `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test`：exit 0；contracts 11、architecture 11、memory 24、media 40，合计 86 条全部 pass、0 fail。（第一次合并后重跑曾因并行 cargo 构建被中断在 memory build 阶段；释放构建竞争并重跑 addon 后，再完整重跑 `pnpm test` 通过。）
- 合并后 `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo`：exit 0；27 个 test-result 块合计 **118 passed / 0 failed**（含 memory-core 的 policy 5 条）。

