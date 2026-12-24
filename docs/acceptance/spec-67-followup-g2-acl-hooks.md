# Spec #67 补齐轮 2 — g2-acl-hooks（C-01：团队 ACL 执行接线 / 控制面执行钩子 / MediaRef ingest 生命周期）

- 分支：`g2-acl-hooks`，基线 `integration/spec-67-rust-core` @ `326b9dc`。
- worktree：`D:/workspace/项目/dsh-copilot/.agents/worktrees/g2-acl-hooks`。
- 代码合并提交（合并集成 tip `cc3e7f6` 后）：`a3b83215a9bbceff1b4bb2cfd82a5ee1149c368e`；其父为 `05f594f`（实现提交）与 `cc3e7f6`（integration/spec-67-rust-core）。其后仅提交兼容性测试字面量修复（`tests/verification.rs` 的 `media_ref: None`）与本文件最终计数，不改生产领域逻辑；分支最终 HEAD 以 `git rev-parse g2-acl-hooks` 为准。
- 结论：**本轮交付的三个切片均在 Rust 领域层真实落地，并有 Rust 集成测试与真实 napi addon 的 JS 契约测试；C-01 仍有本轮未覆盖的遗留，不能宣称 C-01 完成。**

## 1. 已交付能力

### 1.1 团队 ACL 实时执行接线（Rust 领域层）

- `scopes.rs` 新增 `actor_authorizes_with` / `actor_can_read` / `actor_can_write`。宿主提供的 `Actor.scopes` 仍是权威输入（非 team scope 语义不变）；对 `team` scope 还在每次调用时查询持久化的 `memory_spaces` + `memory_space_members`（`policy::spaces::has_role`，忽略已撤销行）；`owner-console` 仍是可信全权管理角色；空间 `owner_id` 对应主体为 owner。成员角色按 `reader < writer < owner` 判定：读路径要求 reader+，写路径要求 writer+。
- 调用接线：
  - ingest / recall / derived（reflection、observations、pages）：`resolve_ingest_scope(conn, ...)`、`resolve_recall_scopes(conn, ...)` 与 `authorized_pairs(conn, ...)` 都需要连接；默认可见 scope 对实时团队成员额外包含可见 team scope（撤销后立即消失）。
  - governance：`review`/`get`/`envelope` 读路径使用 `actor_can_read`；`confirm`/`reject`/`retract`/`archive`/`correct`/`supersede`/`forget` 使用 `load_writable_record`（writer+，未授权仍为 `MEMORY_NOT_FOUND`）；write `remember`/task promote/derived mutations 使用 `resolve_mutations_scope(conn, ...)`（writer+）。
  - world：entities / rules / predictions / conflicts / calibration 的 `resolve_write_scope` 要求 writer+，`is_visible` 要求 reader+；`resolve_list_scope` 的显式过滤仍返回 `FORBIDDEN`。
  - skills：`visible` 走 reader+；确认/修改/拒绝/撤回/模型调用/回滚/outbox ack 写路径要求 writer+；`DraftSkill.scope` 支持新增的 `team:<spaceId>` 形式（否则无法真正在 team scope 内创建并被 ACL 检验），未授权仍按既有 `MEMORY_NOT_FOUND`/`MEMORY_SCOPE_UNAVAILABLE` 语义。
  - control state/apply/audit 的 scope 可见性也接实时 team 角色（`visible_scope_keys(conn, actor)`）。
- 错误码语义保持不变并已测试：显式请求未授权 scope 的 recall/review/list filter 为 `FORBIDDEN`；隐藏记录/envelope/skill/record version 为 `MEMORY_NOT_FOUND`；撤销后成员默认召回不再包含该 team scope。

### 1.2 控制面成为 Rust 执行钩子

- `policy/control.rs` 新增持久控制面执行帮助函数：`is_paused_for_scopes(conn, kind, scope_keys, now_ms)`（global + 精确 scope + scope 类型通配，读取 `memory_controls.value_json/expires_at`，按 runtime 时钟判断 TTL 到期）和 `never_ask_active(conn, now_ms)`。
- **learning**：`model_orchestration::enqueue_capture_jobs` 在入队 capture/consolidate/reflect 前检查 learning pause（scope 或 global），暂停时 **不入队**；`background::Enqueue` 对学习类任务返回 `MEMORY_INVALID_TRANSITION`；`background::Claim` 跳过暂停 scope 的学习任务（保留 pending，恢复后可 claim）；`capture_with_models` 在暂停时返回 `degraded:["learning-paused"]`、空 candidates/records，不调用提取模型、不产生学习写入。
- **recall**：`execute_recall` 在 scope 授权后、检索前检查 recall pause；暂停时返回 `items:[]`、`total:0`、`truncated:false`、`budget.usedChars/usedTokens:0`、`degraded:["recall-paused"]`，不搜索、不泄漏记录内容。`recall_with_models` 新增 `ReadCommand::RecallPause` 在 embedding/rerank 模型端口调用前，以相同诚实降级空结果短路。
- **prediction**：`register_prediction` 与 `settle_prediction` 在暂停 scope/global 时返回 `MEMORY_INVALID_TRANSITION`（不预测、不结算）；`process_predictions` 跳过暂停 scope 的预测；`select_injectable` 通过既有的 quota/suspended 路径在暂停时返回空注入与 `quota:0`。TTL 到期后恢复注册/结算。
- **never_ask**：`governance::write::adjudicate_write` 读取持久 never_ask，在 same-priority 冲突时不再请求 clarification：`clarificationRequested=false`、记录保持 `disputed`、reason 为 `same_priority_conflict_disputed_without_asking`、decision code 为 `conflict_disputed`；不再生成 clarification request。TTL 到期由同一 `row_active` 生效。
- resume 删除对应 pause 行；TTL 到期无需清道夫，下一次执行点查询即失效。

### 1.3 MediaRef ingest 自动注册、记录反查与级联清理

- 契约（Rust + TS）：`MemoryEnvelopeBlockInput` 增加可选 `mediaRef`（即旧 TS 语义中的 block 携带 MediaRef）；`MemoryMediaRefSearchHit` 增加可选 `recordRefs`；`MemoryPolicyRequest` 增加 `media-ref-record`（`MediaRefRecord { recordId, recordVersion?, kind?, limit? }`）。`MemoryEnvelopeBlockInput`/`MemoryEnvelopeInput` 因含浮点 timeRange 从 `Eq` 降为 `PartialEq`（序列化形状不变）。
- `ingest`：规范化 envelope 后、事务开始前用既有 `policy::media_refs::validate` 校验每个 block 的 MediaRef（data URI / 凭据样 locator 仍 `MEMORY_CONTENT_BLOCKED`，非法 hash/range `MEMORY_INVALID_INPUT`）；在同一 `Immediate` ingest 事务内、写入 envelope/evidence/block 之后插入 `media_refs` 行，继承 envelope 的 scope 与 sensitivity（private 保持 private；secret envelope 仍整体拒绝），`transcriptRef` 缺省回退 evidence id；任一失败整个事务回滚（不残留 envelope/evidence/media_ref）。
- TS adapter 只做宿主 id 预分配：`NapiMemoryModule.runtimeForIngest` 在 evidence id 之后为带 `mediaRef` 的 block 追加 `mref` 前缀 id；无领域规则。
- 反查：`MediaRefRecord` 按 `recordId`（可选 `recordVersion`）查询该记录当前/指定 revision 关联 evidence 的 MediaRef；记录与版本不可见或不存在统一 `MEMORY_NOT_FOUND`；`MediaRefSearch` 命中携带可见 active 记录的 `recordRefs`。实现为 `policy::media_refs::list_for_record` / `record_refs_for_evidence`。
- 级联：`scrub_derived` 按被删除 evidence 与被完全删除 envelope 删除 MediaRef；`forget_commitment` 收集完全删除的 envelope 传入；`forget_envelope` 传 envelope id；`retention` 到期 evidence/envelope 时删除其 MediaRef；`correct`/`supersede` 保留历史 prior evidence（设计上不删除证据），因此这些路径不会制造待清理 MediaRef，保留的证据仍可被记录版本反查。

## 2. 改动文件

- Rust contracts：`crates/dsh-copilot-contracts/src/memory.rs`。
- Rust memory core：`src/scopes.rs`、`src/ingest.rs`、`src/recall.rs`、`src/engine.rs`、`src/model_orchestration.rs`、`src/background.rs`、`src/retention.rs`、`src/governance/{write,store,transitions,envelopes,skills,tasks}.rs`、`src/derived/{mod,observations,pages,reflection}.rs`、`src/world/{mod,predictions,calibration,conflicts,entities,rules}.rs`、`src/policy/{mod,control,media_refs}.rs`。
- Rust tests：新增 `crates/dsh-copilot-memory-core/tests/acl_hooks.rs`；其它既有 Rust 测试仅补 `media_ref: None` 字段字面量（`derived.rs`、`engine.rs`、`governance.rs`、`governance_retention.rs`、`model_orchestration.rs`、`policy.rs`、`portability.rs`、`transfer_stream.rs`；合并集成 tip 后还包括 `verification.rs`）。
- TS contracts/适配与测试：`packages/contracts/src/memory.ts`、`packages/memory/src/adapters/napi-memory-module.ts`、新增 `packages/memory/test/memory-acl-hooks.test.mjs`。
- 文档：本文件。

## 3. 实际测试与计数

- `pnpm install --frozen-lockfile --offline --store-dir C:/Users/ellio/.dsh/pnpm-store/v11`：exit 0，26 个包 100% 复用，lockfile 未改。
- `pnpm typecheck`：exit 0（contracts build/typecheck、root tsc、memory/media typecheck 全部通过）。
- `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm --filter dsh-copilot-memory test`：exit 0，Node 测试 **30 pass / 0 fail**（含本轮新增 `memory-acl-hooks.test.mjs` 1 条与既有 29 条）。
- `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 cargo test --manifest-path crates/dsh-copilot-memory-core/Cargo.toml --offline --test acl_hooks`：**4 passed / 0 failed**（ACL 读写/govern、world/derived/skill、控制面暂停恢复 TTL/never_ask、MediaRef ingest/反查/级联/原子性）。
- 首次合并前 `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test`：exit 0；contracts 11、architecture 11、memory 30、media 41，Node 条目合计 **93 pass / 0 fail**（先修复了新增 TS 接口对应的 golden DTO 样本 `MemoryEnvelopeBlockInput.mediaRef`）。
- **合并 `integration/spec-67-rust-core` @ `cc3e7f6`（g2-memory-eval-verify、g2-media-operator-policy 已合入）后复跑** `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test`：exit 0；contracts 11、architecture 11、memory 32、media 50，Node 条目合计 **104 pass / 0 fail**；合并后 `pnpm typecheck` exit 0。
- **合并前** `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo`：exit 0；汇总 test-result 共 **134 passed / 0 failed / 0 ignored**（31 个 test-result 块，含空 lib/doc harness；contracts 6、memory-core 58（含新增 acl_hooks 4）、media-worker 70）。
- **合并 `integration/spec-67-rust-core` @ `cc3e7f6` 后复跑** `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo`：exit 0；33 个 test-result 块合计 **141 passed / 0 failed / 0 ignored**（含集成新增 evaluation 5、verification 2 等）。首次合并后编译发现集成新增的 `tests/verification.rs` 字面量缺少新字段 `media_ref`，补 `media_ref: None` 后通过（不改生产领域逻辑）。
- 注：本机共享环境内存紧张，release 原生构建在本轮 `CARGO_BUILD_JOBS=2` 下触发 `rustc-LLVM ERROR: out of memory`（另有 `cargo check` 触发过 `STATUS_STACK_BUFFER_OVERRUN`）；改为单 job 的 release 构建也很慢并被中止。因此 JS 测试实际使用 `cargo build` debug profile 生成的真实 napi addon（复制到被 `.gitignore` 忽略的 `packages/memory/native/dsh_copilot_memory_core.node`，并暂存 sqlite-vec），这是同一份 Rust 源码的真实编译产物，仅优化 profile 不同；未提交任何 native 构建产物。标准 release 构建仍需在内存充足环境或 CI 重跑确认。

## 4. 仍未达成 / 风险（C-01 仍为 partial）

- 本轮只覆盖 issue #81 的三个切片；C-01 的评测、决策、召回信用、推广政策、验证引擎、跨空间搜索/复制/遗忘等仍未迁移（见既有 `spec-67-followup-summary.md`）。
- 团队 ACL 已接到列出路径；**task experience 的 `search_task_experiences` / `promote_task_experience` 仍只看 `Actor.scopes`**，team 语义未覆盖；`transfer`/portability 与维护（运维级）路径也未做 team 成员语义扩展。task experience 的 team 共享不是本轮交付。
- 团队 skill 支持通过 `DraftSkill.scope = "team:<spaceId>"` 创建；这是字符串扩展，未新增 TS 工具参数类型；旧 `user`/`project`/`task` 语义与错误码保持。
- `never_ask` 当前只在 write adjudication 抑制 `clarification_requested`；旧 TS clarification gate / 提问 UI 未迁，因此不存在独立的 clarification 执行器；`never_ask` 不阻止显式 `remember` 或 derived 写入。
- learning pause 拦截自动 capture/consolidate/reflect 的入队/claim/带模型 capture；**不阻止显式 `memory_remember`、显式 derived 写入或用户主动治理写入**，这符合旧语义（暂停自动学习，不冻结用户显式操作），但如产品要求冻结所有学习型写入需进一步定义。
- recall pause 的默认（无 scopes）路径若任意可见 scope 被暂停会把整个默认召回降级为空（保守、不泄漏），精确多 scope 混合暂停的按 scope 部分返回未实现。
- `MediaRefRecord` 的 `recordVersion` 用 revision 的 `at` 时间窗（`commitment_evidence.linked_at <= revision.at`）近似版本 evidence 集合；旧账本没有逐版本 evidence 快照，极晚追加的 supporting evidence 可能不在旧 revision 结果内。
- MediaRef ingest 仅支持 block-level `mediaRef`（与旧 TS 语义一致），不支持 envelope-level 数组；envelope 幂等复用的再 ingest 不回填/不重新注册 MediaRef。级联覆盖 evidence/envelope 的 forget 与 retention 过期；`correct`/`supersede` 保留历史 evidence 因此不删除其 MediaRef。
- 仍存在既有 Rust dead-code/unused 警告；未做跨平台、macOS/Linux、Node 22.18 或 Electron 宿主级重验；未做真实 DSH 设置页/模型端口策略验证。

## 5. 文档交付说明

本文件如实记录本轮工作树实际执行结果；原 `docs/acceptance/spec-67-followup-summary.md` 的其它未达成项不受本轮影响。