# Spec #67 follow-up — g3-task-lineage（团队共享任务经验 + main-agent/外部任务 lineage 归位）

- 分支：`g3-task-lineage`；基线：`integration/spec-67-rust-core` @ `e501f89`；worktree：`D:\workspace\项目\dsh-copilot\.agents\worktrees\g3-task-lineage`。
- 对应 issue：#90（C-01 / M-01）。不改 #55–#66，不关闭 issue，不改标签，不 push，不合并 integration。
- 结论：**C-01 / M-01 的补齐切片**。task experience 的 `scope_type/scope_id` 归属、旧 v10 幂等回填、连接感知团队 ACL（reader<writer<owner，撤销即时生效，owner-console 全权）、Rust 决定 promote 目标/权限；以及 main-agent、external、深层 subagent ancestry 的 Rust 推导（含 start 原始事实登记、空摘要 fallback、失败候选、幂等与诚实拒绝）均已交付并有 Rust 集成 + JS host-switch 测试。**C-01 / M-01 仍不能据此宣称 fully accepted**；§5 精确列出本切片未覆盖项。未恢复旧 TS 领域实现、无双写、无生产回退开关、未预置/伪造任何 run 或数据。

## 1. 已交付的真实能力

### 1.1 团队共享任务经验（Rust `governance/tasks.rs` + aux schema）

- **归属列**：`task_experiences` 由 aux-schema 幂等补 `scope_type TEXT` / `scope_id TEXT` 与 `(scope_type, scope_id)` 索引（`store.rs::ensure_task_lineage_schema`，在每次 open 的 `ensure_aux_schema` 调用；不重排 v10 迁移版本）。旧 v10 行走同一条幂等回填：有 `project_id` 回填为 `project:<projectId>`，否则 `task:<taskId>`；不改动既有 id/摘要/证据/lineage/提升状态。
- **Rust 所有归属**：`TaskExperienceInput.scope?` 可显式指定；未指定时 Rust 默认 `project`（有 projectId）否则 `task`。显式 `scope` 必须通过实时写 ACL（team 只认当前 `MemorySpaceRole::Writer` 以上成员，Actor.scopes 里的 team 条目永远不放行），owner-console 例外。`TaskExperienceRecord.scope` 把 Rust 归属 scope 返回给宿主。
- **读/写判定**：team 归属行只按实时成员读/写（`actor_can_read` reader 起、`actor_can_write` writer 起；每次从 SQLite 重读 membership，撤销立即生效）。非 team 归属行继续兼容旧 task/project OR 可见性，但只当 owner 仍是 Rust 隐式默认 scope 时；显式非 team scope 为权威归属，不再被旧 project_id/task_id 放宽。
- **search**：`search-task-experiences` 的 `scope` 支持 `task` / `project` / `all` / `team` / `team:<spaceId>`；每条候选均过连接感知可见性判断。team-only reader 无需持 task/project 也能在 `team` / `all` 看到团队经验；`team:<other>` 不泄漏。owner-console 保留通配 query `*` 管理员列表。记录阶段幂等重放也要过写权限：team 归属行不会把旧记录回给已撤销/非成员，显式 scope 不一致返回 `MEMORY_INVALID_INPUT`。
- **promote**：先判可读（不可读保持 `MEMORY_NOT_FOUND` 不泄漏），再要求实时写权限（可见但无写权限返回 `FORBIDDEN`；已提升行重放同样要求写权限）。目标 scope 由 Rust 决定：缺省取经验自身归属；显式只接受 `task` / `project` / `team`（仅 team 归属）/ `team:<spaceId>`，目标还需通过 `resolve_mutations_scope` 实时写校验。团队经验提升的 commitment/evidence 写入团队 scope；无法提升到任意 actor 的 project 或伪造 team。
- **旧行兼容**：`tests/task_lineage.rs` 模拟 pre-#90 v10 ledger（卸掉新列/新表后重开），验证幂等 ALTER/回填、旧 project/task 可见性、数据保留与再次重开；另验证显式不同 owner scope 不被旧 projectId 放宽。旧 ledger 无需重编号 schema。

### 1.2 main-agent / 外部任务 / 深层祖先 lineage（Rust `governance/task_runs.rs`）

- **契约（TS/Rust 双端）**：`TaskRunInput` 新增可选原始事实 `origin?`（`main_agent|local_subagent|external_agent`）、`phase?`（`started|ended`，缺省 ended）、`parentRunId?`、`rootSessionId?`、`rootTurn?`、`scope?`、`verificationRunIds?`、`intent?`；`TaskRunOrigin`/`TaskRunPhase` 为新增枚举；`TaskExperiencePromotionInput.scope` 加宽为 `project|task|team|team:<spaceId>`。TS 类型与 Rust serde DTO 同步。
- **start 原始事实登记**：`record-task-run { phase:'started' }` 只写新 aux 表 `task_run_lineage`（不生成 `task_experiences` 完成行、不伪造 run）；Rust 验证 taskId/childSessionId/runId/provider（external 必须有观测 provider），由 `parentRunId` 解析已登记父 run 或已完成父经验：`depth = parent.depth + 1`、`ancestorRunIds = parent.ancestors + [parent.runId]`、root session/turn 继承、`activationIndex` 同 child 会话递增。同一 (childSessionId, runId) start 重放幂等返回 `registered:false`。未知 `parentRunId` 以 `UNSUPPORTED` 拒绝，不扁平化为 depth 1、不写任何完成行。
- **end 推导**：`phase` 缺省/ended 时，若存在匹配 start 行则以 Rust 登记的 lineage/identity/provider/scope/startedAt 为准（taskId/parentSessionId/origin/scope 与 start 不一致会拒绝）；无 start 的旧直接调用保持兼容，按 taskId (`<rootSession>:turn:<turn>`) 或显式 root 原始事实/父链路推导。根无法确定（如 main-agent 既无 `:turn:` 形式也无 root 原始事实）返回 `MEMORY_INVALID_INPUT`，不创建 run。
- **outcome/摘要由 Rust 决定**：沿用封闭成功词表（`completed/success/...` 精确匹配，子串不成功）；非成功/未知/失败 stopReason 落 `negative_candidate` 并把 stopReason 放入 `failureModes`。空摘要 fallback 由 Rust 按 origin 生成（`subagent run ended: ...` / `main-agent run ended: ...` / `external task run ended: ...`）。main-agent 带 host 观测 `verificationRunIds` 且成功时 `outcomeClass=verified_success`，否则成功为 `completed_unverified`。main-agent 由 Rust 生成稳定 runId `main:<childSessionId>:turn:<turn>`（调用方也可显式 runId）；host 只传原始 turn/stopReason/最终文本/直接用户意图。
- **外部任务**：`local:false` 且 origin `external_agent`（或省略 origin 时的旧推导）落不可信 `external_agent`（`trusted=false`），可由显式原始事实（taskId/rootSessionId/rootTurn/parentSessionId/...）调用 `record-task-run`；缺观测 provider 的 external start/end 以 `MEMORY_INVALID_INPUT` 拒绝。缺 runId 的 local/external end 也拒绝，不发明 run。
- **幂等**：同 (childSessionId, runId) 的 end 重放返回 `inserted:false` 与首次记录，不覆盖摘要/lineage。

### 1.3 薄 TS 宿主适配（`packages/memory/src/adapters/memory-lifecycle.ts`）

- `subagent/start`：所有 subagent（含 `local:false` 外部）若宿主有可观测 taskId，则把 taskId/parentSessionId/childSessionId/runId/parentRunId/provider/local/startedAt 以 `phase:'started'` 交 Rust 登记；`parentRunId` 只由 live `runs` map 中同 childSession 的激活观察得出，taskId 继承父会话/父 run；没有 taskId 就不登记，不编造任务。
- `subagent/end`：等对应 start 完成后再发送 raw end 事实；`local:true`→local_subagent，`local:false`→external_agent；不再只限 local 子代理。TS 仍只做事件字段翻译与最终 assistant 文本提取，不做 outcome/lineage 分类。
- 主代理 `turn/end`（非 subagent 会话、存在 direct `user/message` 来源时）：发送 main-agent 原始事实（taskId=`<session>:turn:<turn>`、runId 空由 Rust 生成、provider `main-agent`、origin `main_agent`、stopReason=`reason.kind`、最终 assistant 文本/直接用户意图、可选 project scope）。没有直接用户消息的 turn 诚实跳过；不伪造用户/run。
- `napi-memory-module.ts`：`record-task-run phase:'started'` 不再预分配未消费的 task-record id；其余仅类型透传。

## 2. 改动文件

Rust contracts / memory core：
- `crates/dsh-copilot-contracts/src/memory.rs`（TaskExperienceInput.scope、TaskExperienceRecord.scope、TaskRunOrigin/TaskRunPhase、TaskRunInput 新增原始事实字段、promotion scope 语义说明）
- `crates/dsh-copilot-memory-core/src/store.rs`（`ensure_task_lineage_schema`：幂等 scope 列 ALTER + 旧行回填 + 索引 + `task_run_lineage` aux 表）
- `crates/dsh-copilot-memory-core/src/governance/tasks.rs`（scope 归属/回填读取、team live ACL、search scope filters、promote 目标/权限由 Rust 决定、幂等重放 ACL）
- `crates/dsh-copilot-memory-core/src/governance/task_runs.rs`（origin/phase、start 登记、deep ancestor 推导、main-agent runId、外部/主代理/失败/空摘要、诚实拒绝、幂等）
- `crates/dsh-copilot-memory-core/tests/task_lineage.rs`（新增 4 条 Rust 集成测试）
- `crates/dsh-copilot-memory-core/tests/{task_experience,skills,recall_credit,acl_hooks,model_orchestration}.rs`（既有 struct literal 补新字段/测试，不改断言语义）

TypeScript contracts / thin adapters / tests：
- `packages/contracts/src/memory.ts`（镜像 DTO 新增字段/枚举/联合）
- `packages/memory/src/adapters/memory-lifecycle.ts`（main-agent turn/end、全 subagent start/end 原始事实翻译）
- `packages/memory/src/adapters/napi-memory-module.ts`（start 不预分配 record id）
- `packages/memory/test/memory-task-lineage.test.mjs`（新增 2 条 JS 测试：napi team ACL/revoke/promote；真实 Cordis plugin host-switch main-agent/外部/深层祖先/幂等）
- `packages/memory/test/memory-host-switch.test.mjs`（既有 session capture 测试适配 main-agent 行并存，仍断言 subagent run-1 记录）

文档：
- `docs/architecture/memory-host-switch.md`（更新任务经验/lineage 生产路径）
- `docs/architecture/domain-contracts.md`（§8 追加 #90 additive 契约与 H-1 golden 仍归 #91 的说明）
- `docs/acceptance/spec-67-followup-g3-task-lineage.md`（本文件）

未改 Cargo.lock/pnpm-lock，无新增依赖。

## 3. 实跑测试（在本 worktree）

环境：Windows win32-x64 / Niubash；Node 26.14.0；pnpm 12.25.1；Rust stable 1.100.1；`CARGO_BUILD_JOBS=2`、`RUST_MIN_STACK=33554432`。以下为**合并前本分支最终树（7146f4a）**实跑结果；合并 integration 后复跑见 §6：

| 命令 | 结果 |
| --- | --- |
| `pnpm install --frozen-lockfile --offline --store-dir C:/Users/ellio/.dsh/pnpm-store/v11` | exit 0；26 packages reused 100%，lockfile 未改 |
| `pnpm typecheck` | exit 0（contracts build/typecheck、root tsc、memory/media typecheck） |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` | exit 0；Node 条目 **111 pass / 0 fail**：contracts 11（8 条具名 + 3 个类型探针）、architecture-boundaries 11、memory 38（含新增真实 napi/host-switch 2 条）、media 51 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` | exit 0；**39 个 test-result 块合计 174 passed / 0 failed / 0 ignored**（contracts + memory-core 含新增 task_lineage 4 + media-worker；首次运行时 media-worker 曾报一次 `reqwest required to be available in rlib format` 编译错误，单独重跑 media-worker 与完整重跑 `pnpm test:cargo` 均通过，未修改 media-worker 源码） |

定向验证（实现过程中真实运行）：
- `cargo test --manifest-path crates/dsh-copilot-memory-core/Cargo.toml --offline --test task_lineage`：4 passed / 0 failed（team ACL/旧库回填/显式 scope 权威、main-agent/external、deep ancestors、幂等/拒绝）。
- 受影响既有 Rust 目标 `task_experience`(1)、`model_orchestration`(3)、`acl_hooks`(4)、`skills`(2)、`recall_credit`(3)、`governance`(5) 全部通过。
- JS 定向 `node --test test/memory-task-lineage.test.mjs test/memory-host-switch.test.mjs`：8 tests / 8 pass / 0 fail（新 2 条 + 既有 6 条）。

新增测试覆盖摘要（非占位）：
- Rust `task_lineage`：live team writer 写入 team-scope 经验（Actor 无 team scope）；reader 经 team/all/team:id 可见、task filter 不能放宽 ACL；伪造 Actor.scopes team 条目不可读写；reader 记录/promote 被拒；writer promote 使用 Rust 团队归属 scope 且 reader 不能重放；撤销 writer 后 search 立即为空、promote `MEMORY_NOT_FOUND`，reader 仍可见；owner-console 全量；旧 v10 库重开幂等回填 + legacy task/project OR + 数据保留；显式非默认 project scope 不被旧 projectId 放宽；main-agent 成功/失败/verified/空摘要/runId 推导/root 缺失拒绝/显式 root；external untrusted、provider/run 缺失拒绝；三层嵌套 C→B→A 先结束子 run 得 depth/ancestors/root/activationIndex；未知父 run 拒绝且无完成行。
- JS `memory-task-lineage`：真实 napi addon（release）上 team writer/reader/revoke 搜索与提升、伪造 team scope 拒绝、幂等 replay；真实 Cordis plugin mount 上 `session/event` main-agent 完成/中断、deep subagent ancestry、external subagent、重复 end 不重复、直接 napi `record-task-run` 重放幂等。

## 4. 兼容性与边界

- **Schema**：不 bump `CURRENT_SCHEMA_VERSION`（仍 10）；新列/表/索引全部 aux-schema 幂等创建；旧 v10 行 scope 回填为 project/task，未改内容。
- **旧行可见性**：非 team 且 owner 等于隐式默认 scope 的行继续 task/project OR（兼容旧行为）；team 行只按实时成员；显式非 team scope 只按显式 scope。
- **契约**：新增可选字段向后兼容现有 JSON（Rust `#[serde(default)]`）；`TaskExperienceRecord.scope` 是新增输出字段；TS 类型同步。Task* DTO golden/equivalence 未在本票补齐（#91）。
- **无回退**：TS 无业务 SQL/分类/回退开关；旧 TS 实现保持删除状态。

## 5. Round 3 时未覆盖清单（Round 4 W2 已清零，见 spec-67-round4-w2.md §1/§4）

1. **团队共享需显式 scope**：host 自动捕获的 main-agent/subagent run 默认归属 project 或 task，不从事件推导 team 归属（事件没有可信 team 上下文）；要把一次宿主 run 共享到团队，调用方需在 `record-task-experience` / `record-task-run` 显式传 team scope（writer 以上）。没有自动把所有本地任务经验发布到团队。
2. **task experience 无独立 list/copy/transfer 语义**：设置页 review 仍用 owner-console `search *`；`transfer`/portability 仍不导出/导入 task_experiences（既有缺口，未改）；没有跨团队复制/迁移。
3. **lineage registry 仅覆盖经 `record-task-run` 观察的 run**：这不追溯历史已存在的 task_experiences 的进一步祖先（旧行 lineage 原样保留）；不持久化每个 tool/message 证据，start 只存 lineage 原始事实。
4. **main-agent 覆盖范围**：只记录非 subagent 会话且有 direct user 消息的 `turn/end`；无 direct user 的系统/自动 turn 跳过。lifecycle 未接 verification 域，不会自动产生 `verificationRunIds`，因此自动捕获 main-agent 成功一般为 `completed_unverified`；`verified_success` 仅在显式原始事实带 verificationRunIds 时测得，真实 DSH 干净 profile 未在本票重跑。
5. **外部任务**：只来自 `local:false` 的 subagent 事件或显式 `record-task-run` 原始事实；不发现/轮询任意外部运行器，无外部 agent 协议适配。external 缺 provider/runId 被拒是更严格语义。
6. **golden/H-1**：TaskRunInput/TaskExperienceInput/TaskExperienceRecord/TaskExperiencePromotionInput 等未加入 golden 样本或双端 equivalence（#91 范围）；本票只保证 TS/Rust serde 与 typecheck。
7. **其它未变 blocker**：C-01 其它项（推广政策/自主预算/澄清门/legacy policy 迁移、world 冲突治理、预测自动结算、校准注入、重新抽取等）与 M-01 之外的 H-01..H-07/L-01 状态不变；不能据本票宣称 Spec #67 fully accepted。
8. **验证缺口**：仅 win32-x64 Node 26 本机 + 既有 release addon/worker 构建测试；未跑真实 DSH clean-profile、Electron Node 24、跨平台/Node 22.18、CI、签名/打包；性能无新基线。

## 6. 合并与复跑

- 实现提交：`7146f4a feat(memory): team-shared task experiences and Rust-owned task lineage (#90)`（父 `e501f89`）。
- 合并 `integration/spec-67-rust-core` 最新 tip `d6434b6`（`Merge branch 'g3-host-auth-repro' into integration/spec-67-rust-core`，含 #93 的 media host path 归一化、测试与验收文档）；`git merge` 无冲突，合并提交 **`0b9cc35`**（`Merge branch 'integration/spec-67-rust-core' into g3-task-lineage`）。本分支未 push、未合并回 integration、未关闭 issue/改标签。
- 合并后复跑（同一 worktree，最终 `0b9cc35` 树）：
  - `pnpm typecheck`：exit 0。
  - `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test`：exit 0；Node 条目 **116 pass / 0 fail**：contracts 11、architecture-boundaries 11、memory 38、media 56（合入 #93 后 media 由 51 增至 56；新增 5 条均通过）。
  - `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo`：exit 0；**39 个 test-result 块合计 174 passed / 0 failed / 0 ignored**（合并只带 TS media/文档变更，Rust 结果与合并前一致）。
- 验收文档随后的小提交仅改本文件；不改源码/测试。最终 HEAD 为该文档提交（父 `0b9cc35`）。


## 7. Round 4 W2 清零记录（#105，2026-12-25）

Round 4 W2（issue #105，worktree r4-w2-world-task）已关闭 §5 的本域缺口，详见 `docs/acceptance/spec-67-round4-w2.md`：
1. 团队共享/自动捕获规则：自动捕获默认不推导 team（事件无可信 team 上下文），仅 owner 显式配置 `captureTeamScopeId` 时 main-agent/subagent 原始事实带 team scope，Rust 实时团队 writer ACL 仍强制；见 spec-67-round4-w2 §1.9 + JS 测试。
2. task experience 独立 list/get/copy 与 transfer：`list-task-experiences`（实时 ACL、team/project/task 过滤、分页、team-owned 行不被旧 project_id 放宽）、`get-task-experience`、`copy-task-experience`（读源+目标写 ACL、源不变、新 id/run key、copiedFrom、candidate）；`transfer` export/import 已包含 taskExperiences（scope/provenance/lineage/copiedFrom 保留、秘密内容排除、幂等导入）；见 §1.8 + Rust/JS 测试。
3. lineage registry 仍只覆盖 record-task-run 观察的 run；旧行 lineage 原样保留——继承性设计边界，不是 deferred。
4. main-agent 覆盖范围保留（仅非 subagent 且有 direct user 的 turn/end；verified_success 由显式 verificationRunIds 触发）——语义边界；真实 DSH 归 W5。
5. 外部任务仅 local:false subagent 或显式原始事实，不轮询外部运行器——设计边界。
6. golden/H-1：W2 新增/修改的 task/world DTO/action/字段已补 golden 与 Rust/TS 断言，zero-uncovered 通过；见 spec-67-round4-w2 §2。
7. 其它 blocker 状态不变（由各自 WP 处理）；W2 范围无残留。
8. 验证缺口：真实 DSH clean-profile、Electron Node 24、跨平台/Node22.18、CI、签名归 W5/W7；W2 的 Rust 集成 + JS 真实 Cordis/napi 测试见 spec-67-round4-w2 §3。
