# Spec #67 follow-up — g3-promotion（推广政策、自主预算与澄清门迁入 Rust）

- 分支：`g3-promotion`；基线：`integration/spec-67-rust-core` @ `e501f89`；worktree：`.agents/worktrees/g3-promotion`。
- 对应 issue：#88（C-01 补齐轮 3 的推广政策/自主预算/澄清门）。不关闭 issue，不 push，不合并 integration。
- 结论：**C-01 的部分补齐**。推广证据与阶梯、PolicyDecision 审计、自主预算状态与窗口、澄清门生命周期与自动推广强制点、legacy 审计迁移，均以真实 Rust 领域 + 持久化 + 契约 + napi + 薄 TS 转发交付，并有 Rust 集成测试与真实 napi 往返测试。**C-01 仍是 blocker**；§5 精确列出未迁清单与风险。没有恢复旧 TS 领域、没有双写、没有生产回退开关、没有预置或伪造任何证据/决策/预算数据。

> **Round-3 review-fixes 注记（更新于 `g3-review-fixes`）**：本文若干行为描述已被后续修复取代——evidence tier 晋升不再把未确认 `candidate` 自动写成 `active/actionable`（必须显式 `govern confirm`）；autonomy window 的 unknown 计数改为真实统计；legacy migration 不再预分配 32 个 pdec（Rust 按行确定性派生）；clarification gate 只由有效窗口内的 pending/unconfirmed 阻断，expired/closed/blocked 为终态且可重开，`task_tree_limit` 只计仍占用预算的活门/confirmed 门；`MEMORY_CONTRACT_VERSION` bump 为 2。`SPEC-R3-02`（真实 verify/credit/evaluation → promotion evidence 的生产接线）与 `R3-S05`（golden/enum 覆盖）仍 deferred。逐项证据与命令结果见 `docs/acceptance/spec-67-code-review-round-3.md`。

## 1. 已交付的真实能力

### 1.1 推广证据、阶梯与 PolicyDecision（`crates/dsh-copilot-memory-core/src/promotion/mod.rs`）

- **契约**（`crates/dsh-copilot-contracts/src/memory_promotion.rs` + `packages/contracts/src/memory-promotion.ts`）：`PromotionEvidenceKind`（verification_pass / verification_failure / counterexample / reuse_success / independent_evidence / negative_evidence / user_correction / legacy_activation）、`PromotionEvidenceRecord`、`PolicyDecision`、`PolicyDecisionKind`、`PolicyState`、`MemoryEvidenceTier`/`MemoryGovernance`/`MemoryValidity`、过滤器与结果 DTO、`MemoryPromotionRequest` action 联合（17 个 action）与 `MemoryPromotionResult`。新增 host-only 角色 `MemoryPromotionModule { promotion }`（manifest TS/Rust/golden 同步；不是模型工具）。
- **证据校验**：`record-evidence` 要求 `memoryVersionId` 指向真实且可见/可写的 commitment，`independenceKey` 非空有界（512），可选 refs 有界、空串归一为 null；拒绝 superseded 版本（`MEMORY_INVALID_TRANSITION`）；missing 记录 `MEMORY_NOT_FOUND`；跨 scope 写入 `FORBIDDEN`。
- **独立性与去重**：dedupe key = hash(logicalId|kind|independenceKey|coveragePath|sourceRef|outcomeRef|taskId)；命中已存在行返回 `duplicate:true`、原证据、原 decision（无原 decision 时落一条 no_change 审计），不新增证据行。
- **分层规则按旧 TS 语义**（`promotion-policy-service.ts` @ e67fd9c）：
  - 只有 `soft=false && judgeOnly=false && inferredCriteria=false` 的证据计入强证据计数；`soft`/`judgeOnly` 一律 `weak_update`（applied=false，不升级、不否决）；`inferredCriteria` 落 `inferred_criteria_not_hard_gate`，永不硬门。
  - `verification_pass`：candidate→provisional（≥1 个 coveragePath）；provisional→established（≥2 个不同 coveragePath）。
  - `independent_evidence`：candidate→provisional（≥2 个不同 independenceKey）；provisional→established（≥3 个 independenceKey 且已有 ≥2 验证路径或 ≥1 reuse success）。
  - `reuse_success`：candidate→provisional / provisional→established（≥1 个 independenceKey）。
  - `legacy_activation`：candidate→provisional（显式携带，不算独立验证，不足以 established）。
  - 负证据（verification_failure / counterexample / negative_evidence / user_correction）：established→provisional 降级；provisional 且不同 independenceKey 的负证据 ≥1 → `invalidated_by_negative_evidence`（validity=invalidated）；≥2 → `retired_by_negative_evidence`（governance=retired, validity=invalidated）。
  - **promotion 只允许在 `governance=active && validity=current` 下发生**（disputed/retired/invalidated/历史上不自动晋升）；其他情况落 no_change 审计。
  - 无满足条件时落 `no_change`（applied=false）审计；先前 pinned+负证据的 `pinned_protected` 分支沿用旧语义（见 §5：Rust 当前没有 pinned 写入者，因此该分支不可触发）。
- **策略状态持久化**：新辅助表 `promotion_policy_state`（`commitment_id` PK、`revision`、`evidence_tier`、`governance`、`validity`、`pinned`、`policy_version`、`updated_at`；由 `store.rs::ensure_promotion_schema` 幂等创建，v10 版本号不重编）。每次 applied 转换在同一 Immediate 事务中：追加不可变 `commitment_revisions` 行（`policy_id`=decision id、`decision_code`、`details_json` 含 evidenceTier/governance/validity）→ 必要时更新 `commitments.status` 与 `updated_at` → upsert state row → 写 `policy_decisions`。所有 PolicyDecision 的 `decided_by='policy_engine'`、`policy_version='memory-promotion-policy/v1'`、`from/to version = <commitmentId>@r<rev>`、带 scope 与 evidenceRefs。
- **状态真实影响 recall**：candidate→active 后可被默认 recall；invalidated→`retracted`、retired→`archived`（`MemoryRecord` 不再 actionable，默认 recall 排除）。集成测试实际断言了 retired 记录从默认 recall 消失。
- **强制点（都写审计、都不改阶梯状态）**：learning 控制面暂停（`policy::control::is_paused_for_scopes('learning', …)`）→ `denied / learning_paused`；未解除的澄清门 → `denied / clarification_gate_pending` 或 `clarification_gate_<resolution>`；自主预算 suspended → `denied / autonomy_suspended`；窗口配额耗尽 → `denied / autonomy_quota_denied`（后两者 `autonomyDenied=true`，`autonomyScale` 记录 effective 值）。
- **legacy**：`promotion_evidence` / `policy_decisions` / `memory_policy_legacy_audits` 沿用 v10 既有表，TS 时代写入的同表行可经 `list-evidence` / `list-decisions` 直接读取（列/值域一致；未知枚举值不 panic）。`legacy_activation` 证据 kind 被继续接受。`migrate-legacy-policy-state`（要求 `owner-console` 角色）：按旧语义扫描 `commitments.status IN ('candidate','disputed')`，写幂等审计行 `legacy_audit:<id>`（revision count、映射规则 disputed→provisional/disputed、candidate+evidence→provisional/active、candidate 无 evidence→candidate/active）、写 `legacy_migration` decision（`legacy_<status>_migrated`），**不改写 commitment 状态或 revision 历史**；重复调用返回 `alreadyMigrated`。`list-legacy-policy-audits` 可按 legacyStatus 过滤（同样 console-only）。

### 1.2 自主预算 / 状态（`promotion_autonomy_state`，旧 R0 冻结规则）

- `report-autonomy-state`：范围/来源校验（source 空或 >80 字符归一为 `*`；scope 需 actor 可写）；`autonomyScale` 必须为 [0,1] 有限数。连续低可靠窗口计数（阈值默认 reliabilityThreshold=0.4，limit=2）、`reliabilityLcb >= threshold` 重置计数并解除 suspended；`effectiveHarm = input.harmRate ?? existing.harmRate` 超过阈值（默认 0.05）立即 suspended；upsert `promotion_autonomy_state`；`windowKey` 变化时 `promotions_used` 清零；每步写 `autonomy_budget` decision（`autonomy_scale_reported` / `autonomy_downgraded` / `autonomy_suspended` / `autonomy_harm_rate_paused` / `autonomy_recovered`），`triggerRef = JSON [source, windowKey|'no-window']`、`autonomyScale=effective`；返回读回的 `AutonomyState`。`effectivePromotionQuota = floor(4 * effectiveAutonomyScale)`（suspended 时 effective=0）。
- `get-autonomy-state`：给定 source 走精确行→`*` 回退；不给 source 时在同 scope 所有行里取按 effective scale 最小（suspended 视为 0）、再按 source 升序，逐字沿用旧选行规则；空表返回默认 state（scale 1、quota 4、source `*`）。scope 需 actor 可读。
- `apply-autonomy-budget-window`：移植旧 `evaluateAutonomyBudgetWindow`（`autonomy-budget.ts` @ e67fd9c）。按 `trialKey.trim()` 去重且 harm dominates（unknown<neutral<supported<misled_memory_defect），只取最后 100 个唯一 trial；`knownTrials = supported+misled+neutral`；`reliabilityLcb` 用单侧 95% Clopper-Pearson（全 0→0；全中→alpha^(1/n)；其余复用 `credit::math::beta_quantile`）；`harmRate=misled/known`；`freezeFactor` 优先级 explicit→frozen→rollbackRate>0.25→calibrationDrift>0.1→1；`autonomyScale=clamp01(clamp01((LCB-0.3)/(0.8-0.3))*(1-harm)*freeze)`；产出完整 `AutonomyBudgetWindowResult`（counts/known/unknown/unknownRate/reliabilityEstimate/harmRate/rollbackRate/calibrationDrift/freezeFactor/frozen/reliabilityTerm/harmTerm/tauLow/tauHigh/lowReliability/harmRateExceeded/insufficientEvidence/thresholdsFrozen/lcbMethod=`one-sided-clopper-pearson`）并把窗口结果经 `report-autonomy-state` 落库返回 `{ window, state }`。
- `list-autonomy-audit`：在 `policy_decisions` 上按 `kind=autonomy_budget` + scope/limit 查询并做读 ACL；`source` 过滤逐字沿用旧 TS 的 JSON needle 规则（`triggerRef === JSON(source)` 或以其 `[JSON(source)` 开头）。
- **真实影响推广**：provisional→established 之前读 `scope/source='promotion'` 的 state（精确或 `*` 回退）：suspended 或 `effectivePromotionQuota <= promotionsUsed` 拒绝晋升（`autonomyDenied=true`，证据仍已记录，后续可重试）；成功晋升在同一事务里按该 state 的 source 对 `promotions_used` +1（默认 `*` row），窗口内配额消耗真实持久。
- 变更/拒绝全写 `policy_decisions` 审计（scope、autonomyScale、reason 等）。

### 1.3 澄清门（`clarification_gates`，默认关闭）

- `request-clarification-gate`：逐字移植旧 `requestClarificationGate` 的校验顺序与原因：`never_ask_enabled`（`neverAsk` 缺省 true；宿主须显式传 `neverAsk:false` 才可能建门）→ `invalid_request` → `factual_conflict_never_asks` → `conflict_type_not_eligible`（仅 normative / permission / intent_attribution）→ `action_reversible_not_blocked`（outcome=reversible_allowed）→ `action_not_high_impact` → `not_high_confidence` → `safe_default_exists` → `conflicting_authority_not_explicit_normative`（仅 user_explicit / user_explicit_instruction / user_explicit_preference / host_policy）→ `no_host_ui`（channel 空）→ `task_tree_limit_reached`（每 taskTreeId 至多 1 个门，含已解决门）→ 建门。
- 建门写入：questionText 固定 `这是真的吗？`、defaultAction `skip_irreversible`、blocking=1、resolution=pending、answerEffect `awaiting_response_no_action_yet`、policyVersion `memory-clarification-gate/v1`、neverAskConfigRef `memory-config.neverAsk`；`expiresAt` 若给则 ISO 解析失败 `MEMORY_INVALID_INPUT`，否则 now+120s；conflictRefs 过滤字符串取前 64；triggerCode/recipient 裁剪默认。**每个被抑制的请求与每次建门都写 clarification_gate decision 审计**（suppressed: applied=false, decisionCode=`clarification_gate_<reason>`；created: applied=true, code=`clarification_gate_created`, triggerRef=gate id）。
- `respond-clarification-gate`：gate 不存在 `MEMORY_NOT_FOUND`；已非 pending 幂等返回原 gate 且不再写审计/接受第二次回答；pending 但已过期→直接置 expired 并 answerEffect `timeout_is_not_consent_skip_irreversible`；`yes`→confirmed/answerEffect `yes_confirms_normative_conflict_only`/decision applied=true；`no`→blocked/`no_blocks_action_and_triggers_revision`/decision applied=true；`unknown`→unconfirmed/`unknown_is_not_consent_safe_fallback`/decision applied=false；`no_answer`→unconfirmed/`no_answer_is_not_consent_safe_fallback`/decision applied=false。textRef 修剪截 512。
- `expire-clarification-gates`：所有 pending 且 `expires_at <= now` 且 actor 可写（scope 无则放行）的门→expired + `timeout_is_not_consent_skip_irreversible`，返回本次更新门；`close-clarification-gate`：pending→closed + `closed_is_not_consent_safe_fallback`（非 pending 幂等）；`get-clarification-gate` / `list-clarification-gates`（taskTreeId/resolution/limit，旧排序 created_at ASC,rowid ASC，默认 limit 200 clamp 1000）。
- `get-zero-question-policy`：`neverAsk` 缺省 true；candidateApprovalQueue=`removed`、candidateApprovalRequired=false、clarificationGateEnabled=!neverAsk、eligible conflict types、maxPerTaskTree=1、defaultAction、neverAskConfigRef。
- **强制点**：自动晋升前检查 `claim_version_ref = <commitmentId>` 的未解除门。**只有 resolution=confirmed（显式 yes）释放**；pending → `clarification_gate_pending`，unconfirmed/blocked/expired/closed → `clarification_gate_<resolution>`；均落 `denied` decision（applied=false, from=before state, to=target state, 不改阶梯）。证据评估时也会把已到期的 pending 门惰性置 expired（不视为同意）。未确认/否/超时/关闭/未知都**不会**自动推广。
- **scope 隔离与权限**：建门时 scope 必须可写（否则 FORBIDDEN）；get/list 仅返回 scope 可读（或 scope 为 null）的门（越权按不可见：get→null，list 过滤掉）；respond/close/expire 需要 scope 可写（否则 FORBIDDEN；expire 对不可写门跳过）。单向顺序：持有 scope 的 actor 才能操作；scope 为 null 的门任何已认证 actor 可读/可应答（旧 TS 无 scope 语义的兼容）。

### 1.4 napi 与薄 TS / 契约

- Rust `MemoryEngine::promotion` / `promotion_with_token`：只读 action 走 reader 连接（`execute_promotion_read`，不拿写事务），写 action 走单 writer 并在一个 Immediate 事务内 dispatch（`execute_promotion`），支持 cancel/deadline checkpoint。
- napi `JsMemoryCore::promotion(requestJson, ctxJson, runtimeJson, cancel_token)`（`napi_bridge.rs`）。
- TS `NapiMemoryModule.promotion` 仅做 DTO 透传/宿主 ID 与时钟预分配（`packages/memory/src/adapters/napi-memory-module.ts`）：`record-evidence` → [pev,pdec]；`report-autonomy-state` / `apply-autonomy-budget-window` / `respond-clarification-gate` → [pdec]；`request-clarification-gate` → [cgate,pdec]；`migrate-legacy-policy-state` → 32 个 pdec（有界池）；其余无 ID。TS 无任何领域 SQL/规则/状态机；没有新工具暴露。
- 契约/清单：`packages/contracts/src/memory.ts` 导出、`package.json` 新 `./memory-promotion` 子路径、`manifest.ts` + `manifest.rs` 加 `MemoryPromotionModule: ['promotion']`、`golden/v1.json` methods + 4 个 golden sample（PolicyState/AutonomyState/PolicyDecision/PromotionEvidenceRecord）、`equivalence.rs` 双端校验、`ports.ts`/`ports.rs` 增加 `pev/pdec/cgate` ID 前缀、`packages/contracts/test/types/memory.ts` 增加 `MemoryPromotionModule` 编译探针。

## 2. 改动文件

- Rust contracts：`crates/dsh-copilot-contracts/src/memory_promotion.rs`（新）、`src/lib.rs`、`src/manifest.rs`、`src/ports.rs`、`tests/equivalence.rs`。
- Rust memory core：`src/promotion/mod.rs`（新，1766 行）、`src/lib.rs`、`src/store.rs`（`ensure_promotion_schema` 幂等辅助表）、`src/engine.rs`（Write/Read command、引擎 use-case 方法）、`src/napi_bridge.rs`、`tests/promotion.rs`（新，6 条）。
- TS contracts：`packages/contracts/src/memory-promotion.ts`（新）、`packages/contracts/src/memory.ts`、`manifest.ts`、`package.json`、`golden/v1.json`、`test/types/memory.ts`。
- TS memory adapter：`packages/memory/src/adapters/napi-memory-module.ts`、`packages/memory/test/memory-promotion.test.mjs`（新，1 条真实 napi 往返）。
- 文档：本文件；`docs/architecture/domain-contracts.md` §8 追加 g3-promotion host-only 角色与残留说明。
- 未改 `Cargo.lock` / `pnpm-lock.yaml`；未新增生产回退开关；未动旧 TS 历史文件；未改 `.local/`、源 checkout、其他 worktree。

## 3. 实跑命令与结果（在本 worktree）

环境：Windows win32-x64 / Niubash；Node 26.14.0；pnpm 12.25.1；Rust stable 1.100.1；`CARGO_BUILD_JOBS=2`、`RUST_MIN_STACK=33554432`。

| 命令 | 结果 |
| --- | --- |
| `pnpm install --frozen-lockfile --offline --store-dir C:/Users/ellio/.dsh/pnpm-store/v11` | exit 0；26 packages reused 100%，lockfile 未改 |
| `CARGO_BUILD_JOBS=2 cargo check --manifest-path crates/dsh-copilot-memory-core/Cargo.toml --tests --offline` | exit 0（先抓编译错） |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 cargo test --manifest-path crates/dsh-copilot-memory-core/Cargo.toml --offline --test promotion` | exit 0；**6 passed / 0 failed** |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 cargo test --manifest-path crates/dsh-copilot-contracts/Cargo.toml --offline --test equivalence` | exit 0；**7 passed / 0 failed**（含新增 4 个 golden sample 双端校验与 manifest 新版） |
| `pnpm typecheck` | exit 0（contracts build/typecheck、root tsc、memory/media typecheck） |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm --filter dsh-copilot-memory test` | exit 0；构建 release napi addon 后 **37 tests / 37 pass / 0 fail**（含新增 memory-promotion 1 条） |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` | exit 0；合并最新 integration 后复跑：contracts 11、architecture-boundaries 11、memory 37、media 56，合计 **115 tests / 115 pass / 0 fail**（含新增 memory-promotion 1 条） |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` | exit 0；合并后复跑：39 个 test-result 块合计 **176 passed / 0 failed / 0 ignored**（contracts 含 equivalence 7；memory-core 含新增 promotion 6；media-worker 全量） |

新增测试实际断言（非占位）：
- Rust `tests/promotion.rs` 6 条：
  1. `promotion_evidence_ladder_demotes_retires_dedupes_and_changes_recall`：候选→一次验证 pass 到 provisional（decision code/kind、from/to version、scope、active/actionable）；policy state 计数与 recallEligible；不同 coveragePath 的第二次 pass 到 established 且 `autonomyScale=1.0`、`promotionsUsed=1`；同输入重复证据幂等（返回原证据/原 decision，不增行）；负证据将 established 降到 provisional（active 保持）, 第二个不同 independenceKey 负证据退休为 archived/Retired/Invalidated、recallEligible=false、`record.actionable=false`、默认 recall 不含、4 条 PolicyDecision 逆序/内容/decided_by 断言。
  2. `weak_evidence_never_promotes_and_foreign_scopes_are_denied`：soft→weak_update_only、inferredCriteria→inferred_criteria_not_hard_gate，皆 applied=false 且不计数；foreign 写 evidence→FORBIDDEN，读 state→None、读 list/decisions/evidence→空、显式 foreign scope 过滤→FORBIDDEN；缺失/空 memoryVersionId→MEMORY_NOT_FOUND / MEMORY_INVALID_INPUT。
  3. `autonomy_budget_suspends_blocks_promotion_recovers_and_quota_denies`：连续两次低 LCB 报告（consecutive 1→2、suspended、effective quota 2→0）；audit 顺序/代码/autonomyScale/triggerRef；suspended 时第二次 pass 被拒（autonomyDenied=true、code=autonomy_suspended、tier 保持 provisional、未写阶梯）；可靠报告→autonomy_recovered；第三次路径 pass 真正 applied 且 promotionsUsed=1；scale 0.25 + 同 window → quota 1 已耗尽，另一候选第二次 pass 被 `autonomy_quota_denied`（scale 0.25）拒绝；foreign report/get→FORBIDDEN。
  4. `autonomy_budget_window_dedupes_trials_and_freezes`：6 trials/5 unique/1 duplicate（重复 key harm 覆盖 supported）、counts 3/0/0/2、known=5、reliabilityEstimate=0.6、harmRate=0.4、rollbackRate 0.3→freezeFactor=0→autonomyScale=0、reliabilityTerm=0（LCB<tauLow clamp）、harmTerm=0.6、lowReliability/harmRateExceeded/insufficientEvidence/thresholdsFrozen/lcbMethod 断言；LCB 落在 (0,0.6)；frozen=true→freezeFactor 0、全成功 LCB≈0.05^(1/4)；explicit freezeFactor=0.5→scale∈(0,1)；102 个 unique trials→excludedBeforeWindow=2、counts.supported=100；state suspended/source/windowKey。
  5. `clarification_gate_lifecycle_blocks_promotion_and_isolates_scopes`：neverAsk 缺省被抑制（auditId=预分配 decision id、reason/actionOutcome/defaultAction）；factual→factual_conflict_never_asks；合法建门（questionText/defaultAction/pending/conflictRefs/scope/asked_at/expires_at/audit_id）；同 taskTree 第二个→task_tree_limit_reached；pending 门阻止晋升（denied/clarification_gate_pending/status candidate）；foreign get→None、list→空、respond/request→FORBIDDEN；unknown→unconfirmed/response 字段/answerEffect，再回答幂等；仍拒绝晋升（clarification_gate_unconfirmed）；closed→closed_is_not_consent_safe_fallback + 拒绝（clarification_gate_closed）；过期门 expire→timeout_is_not_consent_skip_irreversible + List 过滤 + 拒绝（clarification_gate_expired）；yes→confirmed→晋升 applied（promoted_to_provisional、active）；taskTreeId 过滤；zero-question policy 默认/开启字段。
  6. `legacy_candidate_policy_migration_is_audited_idempotent_and_console_only`：非 console migrate→FORBIDDEN；首次 scan 2/migrated 2/already 0/byStatus candidate 2/audits 2（每字段、revision count、mapped tier/governance/validity、requiresUserConfirmation=false、policy_version/migrated_at）；第二次 migrated 0/already 2；list 过滤；非 console list→FORBIDDEN；legacy_migration decisions 2 条（decisionCode/triggerKind/kind）；迁移不改写 commitment status（仍 candidate）。
- TS `packages/memory/test/memory-promotion.test.mjs` 1 条（真实 release napi addon `NapiMemoryModule`）：candidate→provisional→established 全链路；duplicate/weak；policy state/list evidence/list decisions/get-autonomy-state；report-autonomy-state 低可靠两次→suspended→其后晋升 denied（autonomy_suspended、autonomyDenied）；autonomy audit；apply-autonomy-budget-window（unique/duplicate/freeze=0/scale=0）；澄清门 default suppressed、created pending、list/get、foreign list 空、foreign respond/record-evidence→FORBIDDEN、unknown→unconfirmed、close 幂等、expire 空、zero-question；两个 legacy candidate → console migrate scanned 2/migrated 2/audits 2/provisional；再次 alreadyMigrated 2；list audits 2；迁移不改 candidate status；missing gate respond→MEMORY_NOT_FOUND。

## 4. 测试接缝与 TDD 说明

- 测试接缝全部是公共 use case：Rust `MemoryEngine::promotion` / `remember` / `ingest` / `recall` / `govern`（测试不读私有表、不调用私有 helper）；JS 通过真实 `NapiMemoryModule`（真实 napi addon）调用 DTO 级 action union。
- 先写 `tests/promotion.rs` 与 JS 往返测试，随后实现 contracts→Rust 模块→engine/napi→TS 适配→golden；`cargo check` 先红（`memory_promotion` 缺失、`decision_id` move、`IdPrefix` 缺 pev/pdec/cgate）→ 修至绿。

## 5. 未达成 / 仍属 C-01 blocker 的诚实清单

- **C-01 仍未关闭**。本 slice 只覆盖 promotion evidence/decision、autonomy state/budget window、clarification gate、legacy audit migration；未覆盖的既有 blocker（H-01/H-02/H-03、342 条旧测试等价迁移 H-05、跨平台 H-06、性能 H-07 等）不受影响。
- **Rust 记录模型仍是单维 `status`**（candidate/active/disputed/…），没有旧 TS v10 `memory_record_versions` 的 evidenceTier/governance/validity 三列。因此本实现新增辅助表 `promotion_policy_state` 持久化三维状态并同步 `commitments.status`（candidate→active；invalidated→retracted；retired→archived）；`MemoryRecord` DTO 未新增这三列（避免既有契约/golden 破坏），policy 状态经 `promotion get-policy-state` 暴露。旧 TS 的 `memory_record_versions` 仍只被 derived/verification 等既有代码兼容读取，没有在本轮把 promotion 逻辑接入该旧表。
- **TS 时代 promotion_evidence / policy_decisions 旧行**：可经同表由 `list-evidence`/`list-decisions` 读取（相同列名/值域），但它们的 `logical_id`/`memory_version_id` 指向 TS 的 memory_record_versions 记录，不会自动映射或重放到 Rust commitments 的阶梯/`promotion_policy_state`；本轮没有为这些旧行做 id 迁移。`migrate-legacy-policy-state` 只按旧 TS 语义审计 Rust `commitments` 的 candidate/disputed 行（不改状态）。
- **pinned 保护不可触发**：Rust `MemoryRecord.pinned` 恒为 false、commitments 没有 pinned 列；`pinned_protected` 分支/decisionCode 虽按旧语义实现，但没有写入者，所以当前不会发生。
- **澄清门只接到 promotion 的自动晋升强制点**：没有接到 skills/task experience/world 的其它自动写入，也没有 UI/工具/设置页接入；门只按 `claimVersionRef`（=commitment id）绑定记录，不解析 task tree 级联。未在 `memory-host-service` 增加旧名管理方法，只提供 host-only `MemoryPromotionModule`。
- **neverAsk 未接插件设置**：默认 true（不提问）是 Rust 域默认；宿主若要开启必须显式在 `ClarificationGateRequest.neverAsk=false` 传入。`get-zero-question-policy` 也需要调用方传 `neverAsk`。没有新增设置面/配置读取。
- **自主预算输入需宿主显式提供**：没有把 evaluation/credit 的窗口自动喂给 `apply-autonomy-budget-window`；没有定时/后台自动窗口任务。`promotion_autonomy_state` 与 `promotion_policy_state` 为新增表（通过 `store.rs` 幂等 CREATE TABLE），未改 schema 版本/`manifest.json`（与既有 outbox/background 等 aux 表一致，未列入 v10 manifest）。
- **scope of ACL**：非 team scope 依据 `Actor.scopes`；team scope 依据实时团队成员角色（复用 `actor_can_read/write`），对 evidence/decisions/autonomy/gates 生效；`migrate/list-legacy` 仅 `owner-console`。scope 为 null 的澄清门对任意已认证 actor 可读/应答（沿用旧 TS 无 scope 语义；若产品要求 null scope 仅 console，需要后续收紧）。
- 没有迁移/等价验证旧的 342 条 TS 测试；没有跨平台运行（仅 win32-x64）；未运行真实 DSH/Electron 夹层验收；没有 golden 覆盖新增 `MemoryPromotionRequest`/`MemoryPromotionResult` 的组合/全部嵌套 DTO（只加了 4 个代表 DTO 样本）。

## 6. 风险

- 新辅助表/状态与 commitment revisions 的一致性：同一 Immediate 事务写入，集成测试覆盖正常路径；未注入崩溃故障做恢复测试（SQLite 事务原子性依赖既有机制）。
- 既有 TS 历史表（promotion_evidence 等）没有映射到新状态；在真实旧库上 `get-policy-state` 只反映 Rust commitments + 新 state 表，不读取旧 `memory_record_versions` 的 evidence_tier。若用户库全靠旧 TS 历史数据，需后续迁移工具。
- 契约采用 additive 政策，未 bump `MEMORY_CONTRACT_VERSION`；新增 MemoryPromotionModule 已在 manifest/golden 登记。

- 合并：`git merge integration/spec-67-rust-core` → fast-forward 到 `d6434b6`（合入 g3-host-auth-repro 的媒体 host 修复与验收文档），**无冲突**；合并后复跑 `pnpm typecheck`（exit 0）、`pnpm test`（115 pass / 0 fail）、`pnpm test:cargo`（39 blocks / 176 passed / 0 failed / 0 ignored）均通过。最终 HEAD 为本文件随后的小提交（其父为 `d6434b6`），integration tip `d6434b6` 已是 HEAD 祖先。
