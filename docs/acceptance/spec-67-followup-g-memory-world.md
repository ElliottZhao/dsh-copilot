# Spec #67 补齐记录 — g-memory-world：世界模型 + 实体/冲突迁入 Rust（C-01 部分）

- 分支：`g-memory-world`（从 `integration/spec-67-rust-core` `47b2461` 切出；中途 merge 了集成分支，见 §5）
- 日期：2026-12-24
- 对应 blocker：C-01（部分），审查记录见 `docs/acceptance/spec-67-code-review.md` §2/§4
- **结论：C-01 仍然不是全量补齐；本票只把 world model、entities/aliases、typed conflicts 与 world experiments 的领域语义迁到 Rust，并接通 napi + 薄 TS 适配器 + `memory_list_entities` 工具。其余 C-01 领域（reflection/observations/pages、评测/信用、推广/ACL/ops 等）与 H-01/H-02/H-03/H-05/H-06/H-07 不在本工作树范围内。**

## 1. 改动结构

| 位置 | 内容 |
| --- | --- |
| `crates/dsh-copilot-contracts/src/memory_world.rs` | Rust 侧世界模型/实体/冲突/世界实验 DTO：`MemoryWorldRequest`（35 个 action）、`MemoryWorldResult` 结果信封、规则/预测/校准/实体/冲突/实验结构 |
| `packages/contracts/src/memory-world.ts` | 对应 TS 契约，经 `packages/contracts/src/memory.ts` 末尾 re-export 暴露在 `dsh-copilot-contracts/memory`；新增 `MemoryWorldModule { world(input, ctx) }` |
| `packages/contracts/src/ports.ts` | `ID_PREFIXES` 增加 `wrule`/`wpred`/`ent`/`eal`/`emg`/`wexp`/`wconf` |
| `crates/dsh-copilot-memory-core/src/world/mod.rs` | 调度：每个 world 请求在单一 immediate 事务内执行；scope/可见性/长度校验、id 分配、错误映射 |
| `.../world/rules.rs` | world rule 生命周期、不可变修订、验证/退役/反驳、scope 隔离 |
| `.../world/predictions.rs` | 预注册预测、终态结算、污染标记、到期扫描 |
| `.../world/calibration.rs` | 派生 calibration（Brier/raw Brier/shrunk Brier/ECE/reliability bins/skill/base rate/gating/失效）、预测注入选择、state card、memory_meta、experiment signals |
| `.../world/entities.rs` | 实体 upsert/dedupe（NFKC+lower+空白折叠）、aliases、可逆 merge/split + audit event、查询/链接读取 |
| `.../world/conflicts.rs` | 五类型（normative/factual/procedural/temporal/value）确定性冲突裁决表、conflict_cases 持久化、world_experiments create/list/get、policy table |
| `crates/dsh-copilot-memory-core/src/engine.rs` | 最小接线：`WriteCommand::World`/`WriteReply::World`、`MemoryEngine::world`/`world_with_token`（与现有请求同走单写线程与取消/deadline 控制） |
| `crates/dsh-copilot-memory-core/src/napi_bridge.rs` | `MemoryCore.world(request_json, ctx_json, runtime_json, cancelToken)` |
| `packages/memory/src/adapters/napi-memory-module.ts` | `NapiMemoryModule.world`（实现 `MemoryWorldModule`）；`runtimeForWorld` 按 action 分配宿主 ids/now |
| `packages/memory/src/adapters/memory-tools.ts` | `memory_list_entities` 从 `MEMORY_UNSUPPORTED` 改为真实调用 Rust `list-entities`（scope 只可收窄、query/includeMerged/limit 参数校验）；其余 5 个 legacy 工具保持明确 unsupported |

## 2. 已迁入 Rust 的语义（新增能力）

- **world rules**：`create-rule` → hypothesis；`submit-rule` → candidate；`verify-rule`（passed true 需 validation + verification run/evidence）→ verified；`activate-rule` 仅 verified；`retire-rule`/`refute-rule` 终止并关 validTo；`revise-rule` 生成 revision+1 的不可变新行并 supersede 旧行。全部按 Actor.scopes 做可见性校验，越权 get 返回 `MEMORY_NOT_FOUND`，非法状态迁移 `MEMORY_INVALID_TRANSITION`。
- **world predictions**：`register-prediction` 预注册字段（raw/calibrated probability、resolutionRule、resolver、deadline、question/model version 等）；`settle-prediction` 只能一次（终态），写 outcome/observedTrue/Brier（用 calibrated，缺省 raw）/rawBrier，预测永远 `active:false, isFact:false, isInstruction:false`；`mark-prediction-contaminated`；`process-predictions` 仅把过期 open 预测置 expired（见 §3 未做）；`register-prediction` 后自动重算 calibration（新 question/model version 会立即 invalidate 旧 bucket）。
- **calibration（派生、可重建）**：按 (questionKey, questionVersion, modelVersion, scope) 分桶，按 task+independence key 去重 trial，排除污染样本；实现 n、nTasks、supported/refuted、brier、rawBrier、baseRate/baseRateBrier、brierSkillScore、global prior 的 shrunkBrier/shrinkWeight、10 桶 ECE/reliabilityBins、coverage、contaminatedExcluded、invalidated/gateReason（minSamples=4, minTasks=2, minNEff=4, maxEce=0.25, minBrierSkill=0.0001）。gate reason 依次为 calibration-invalidated / insufficient-samples / ece-above-threshold / not-better-than-base-rate / missing-proper-score / calibrated。
- **calibration-gated injection**：`select-injectable` 只选 visible、open、未过期、bucket gateEligible、未污染、query token 相关（无 query 时不做相关性过滤）的预测；按 overlap→deadline→id 排序；quota 默认 3，读取 `promotion_autonomy_state`（scope/id/source 及通配回退）的 autonomyScale 与 suspended、读 `memory_controls` 的 `pause:prediction`，生成 excluded 原因（expired/uncalibrated/gateReason/intervention-contaminated/not-relevant/selection-limit/autonomy-quota-exhausted）。
- **state card / memory_meta / experiment signals**：`state-card` 从 `pages` 表读 visible 投影并给出 asOf/stale/unknown 标记；`rebuild-meta` 从 world_rules（未 superseded）和 world_calibration_state 重建 memory_meta；`experiment-signals` 输出只读的 uncertainty×value 排序信号（不创建实验）。
- **entities**：`upsert-entity`（同 scope 的 NFKC/case/空白折叠 canonical 或 alias 命中即 dedupe，mentionCount+1、evidence 累积、补 aliases 上限 32）、`get-entity`、`list-entities`（scope/query/includeMerged/limit）、`merge-entities`（同 scope、防环、changed=false 幂等、entity_merge_events 审计）、`split-entity`（可逆）、`list-entity-links`。
- **conflicts**：`adjudicate-conflict` 是纯确定性 per-type table（无线性总分）：normative authority 阶梯/parallel preference tie；factual evidence tier + coverage/recency/independence；procedural untrusted 排除、verified conditions、specificity、modelInvocableBlocked；temporal same subject/attribute、窗口重叠 disputed、新有效观测关闭旧 validTo；value 仅 explicit user priority。落 conflict_cases（policy_engine 写入）、`list-conflicts`/`get-conflict`、`conflict-policy-table`；unresolved 且带 allowedCommandId 时可创建 `world_experiments`（`create-experiment`/`get-experiment`/`list-experiments`）。
- **TS 侧**：`NapiMemoryModule` 实现 `MemoryWorldModule`，经既有 `ctx.provide('copilotMemoryModule')` 可达；`memory_list_entities` 工具（参数 scope/query/includeMerged/limit，输出 `{notice,total,entities}`）现在是真实 Rust 数据；不再抛 `MEMORY_UNSUPPORTED`。

## 3. 未达成 / 与旧 TS 语义的差异（诚实清单）

1. **C-01 整体仍未完成**：reflection/observations/pages、评测/决策/召回信用、推广政策/自主预算/澄清门、验证、ACL、MediaRef、ops/控制面等仍不在本 worktree。本票只关闭本 slices；不能据此关闭 #67。
2. **conflict 的治理写回未做**：`adjudicate-conflict` 的 `decisions` 恒为 `[]`，不修改任何 referenced memory record 的 governance/validity（无 policy-engine transition writer）；`apply=false` 只影响是否自动建 world experiment；claims 不从 memory record store 自动补齐 authority/assertedAt/validFrom/validTo。
3. **预测 settlement 只接手动**：`process-predictions` 只做到期；没有 verificationRunId / taskOutcomeId 的自动结算、也没有触发 reflection。
4. **calibration 的 bootstrap CI 未实现**：`ci=null` 显式返回；nEff=n；未实现 bootstrap 区间。
5. **注入尚未接 recall 卡片**：`select-injectable` 是显式 world action，未接进 `recall.rs` 的 pre-step 注入/共享 2400 字符预算/recall receipt；state card 也未接 recall。
6. **实体抽取/索引未迁**：没有从记忆文本自动抽实体、写 `memory_entities` 链接或 entity filter/time intent 的检索接线；`list-entity-links` 只能读现有行。旧 `extractEntityMentions` 未移植。
7. **world experiment 只创建/读**：无 `runWorldExperiment`（host verification command runner/evidence 回写未迁）。
8. **接口形态差异**：新契约用 `ScopeRef {kind,id}`（旧 TS 的 `{type,id}` 已随 #67 统一）；`MemoryWorldResult` 是带可选字段的单信封而非每 action 独立返回；无新模型工具（旧版也没有 world model 工具）；元数据字符串/统计与原 TS 细节（如 memory_meta 的 hash 算法）不保证逐字节一致。
9. 未做跨平台/真实 DSH UI 验收；验证仅本机 win32-x64。

## 4. 测试

- Rust 新增 `crates/dsh-copilot-memory-core/tests/world_entities_conflicts.rs`（4 个 integration 测试）：rule 生命周期/修订/终止/scope；prediction 结算/Brier/ECE/校准 gate/invalidation/污染排除/过期/meta/state card/信号；entity dedupe/alias/merge/split/cycle/scope；五类冲突裁决 + conflict_cases + world_experiments。
- TS 新增 `packages/memory/test/memory-core-world.test.mjs`（3 个 node:test）：经真实 addon `NapiMemoryModule.world` 往返 rules/entities/predictions/conflicts，并从 `createMemoryTools` 的 `memory_list_entities` 工具读 Rust 实体（含 render/校验/错误）。
- 既有的 memory 测试/架构边界测试全部保持通过（见 §5）。

## 5. 最终集成复验

补齐轮验收（`g-acceptance`，基线 `integration/spec-67-rust-core` tip `157b043` 已含本分支）在隔离 worktree 实际复跑：`pnpm install --frozen-lockfile --offline --store-dir C:\Users\ellio\.dsh\pnpm-store\v11` exit 0（lockfile 未改）；`pnpm typecheck` exit 0；`CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` exit 0（contracts Node 条目 11 = 8 条具名 + 3 类型探针、architecture 11、memory 29、media 41，全部 pass/0 fail）；`CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` exit 0（30 个 test-result 块合计 130 passed / 0 failed：contracts 6、memory-core 54、media-worker 70）。其中 world 回归在本轮全量运行通过。唯一测试改动是 `memory-host-switch.test.mjs` 过时地要求 `memory_list_entities` 抛 `MEMORY_UNSUPPORTED`，补齐轮改为断言本分支的真实成功空结果；详见 [spec-67-followup-summary.md](./spec-67-followup-summary.md) §3。真实 DSH/模型/跨平台仍需后续验证。

## 6. 剩余风险

- calibration 数值（除 CI）按旧 TS 公式重写，但没有逐条迁移旧 world-model 719 行测试；边界阈值/排序细微差异可能尚存。
- `MemoryWorldResult` 的大信封把 action 与字段的对应关系留给调用方；目前仅测试覆盖常用路径。
- 并发：与其他 5 个 worktree 的共享入口已做最小追加（contracts lib.rs、memory.ts 末尾、engine.rs/napi_bridge.rs 各一处、ports.ts 追加）。合并不改他人已有逻辑。
