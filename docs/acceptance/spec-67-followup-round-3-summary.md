# Spec #67 补齐轮 3 验收汇总（#87–#93）

- 日期：2026-12-24（Asia/Shanghai）。
- 基线：`integration/spec-67-rust-core` tip `e501f89`（补齐轮 2 + review-fixes 之后）。
- 本轮：跟踪 #87；实现子票 #88–#93；review-fixes 分支 `g3-review-fixes` 已合入。**最终 integration tip `de29890`**（本文件与其后证据提交另计）。
- 结论：六个子票均已交付并合入，lead 在最终树复验通过 typecheck/JS/cargo/build/verify:package，bench 在预算内；round-3 双轴 review 的 High/Medium 问题由 `g3-review-fixes` 修复。**但 Spec #67 仍不能宣称 fully accepted**：C-01/H-01/H-02/H-03/M-01 仍为 partial，H-05/H-06/H-07/L-01 未全修；review 仍有 deferred（见 §5）。

## 1. 本轮交付

| 子票 | 分支 | 已交付能力（简） | 验收记录 |
| --- | --- | --- | --- |
| #88 推广政策/自主预算/澄清门 | `g3-promotion` | Rust `promotion` 域：promotion evidence 校验/去重/scope ACL/negative retire，策略决策写入 `policy_decisions`，`promotion_policy_state` 辅助阶梯状态，autonomy 窗口/配额/降档/harm freeze，澄清门 request/respond/expire/close + 强制点，legacy 迁移审计；contracts/napi/薄 TS host-only `MemoryPromotionModule` | [g3-promotion-autonomy](./spec-67-followup-g3-promotion-autonomy.md) |
| #89 世界治理写回/自动结算/校准注入 | `g3-world-governance` | 冲突 adjudication 写回 commitments/commitment_revisions/policy_decisions（合法 governance/validity，审计）；verification/task outcome 自动幂等结算 open prediction（不谎报）；Rust recall 调 `select_injectable_scoped`，与记忆共享 2400 字符预算并返回 `worldPredictions`/receipt；host pre-step 仅薄渲染 | [g3-world-governance](./spec-67-followup-g3-world-governance.md) |
| #90 task experience 团队共享 + lineage | `g3-task-lineage` | `task_experiences` 幂等 aux-schema 补 scope_type/scope_id + 旧行回填；search/promote 走 conn-aware live team ACL；`record-task-run` 支持 main-agent/external、start/end phase、Rust 推导 rootSession/turn/depth/ancestors、稳定 runId、失败候选；TS 仅薄事件翻译 | [g3-task-lineage](./spec-67-followup-g3-task-lineage.md) |
| #91 golden 补齐 + 测试私有表清理 | `g3-golden-hygiene` | golden samples 125→302（+177）、enumValues 48 个/195 变体；decision/credit/evaluation/verification 四域 172 类型与 56 个 action 样本；3 处真实契约漂移被抓出并修；F-10 点名的 acl_hooks/background_jobs/memory-background-jobs 测试改走公共 API/投影 | [g3-golden-hygiene](./spec-67-followup-g3-golden-hygiene.md) |
| #92 媒体 host.infer / tags / embedding | `g3-media-host-infer` | worker↔host 反向 `inferReq/inferRes/inferFail/inferCancel` 与能力协商/golden；TS supervisor 路由到显式 `HostInfer` 端口；`MediaAdministration.analyze target:tags` 经 host classify 写不可变 tag evidence/coverage/run/task；embedding rebuild 与 hybrid 查询经 host embed；状态如实报告 | [g3-media-host-infer](./spec-67-followup-g3-media-host-infer.md) |
| #93 真实 DSH 授权异常 | `g3-host-auth-repro` | 根因：`authorizationFromExec` 保留前斜杠路径 grant，而 `media_open` 用 resolve 规范化后与 Rust exact match 不等；`host.ts` 将 absolute candidate 经 host resolve 后写入 grant。新增 5 条 host-auth 回归；真实 DSH clean-profile 用前斜杠路径五媒体工具链成功，伪造/跨 turn/注入路径仍拒 | [g3-host-auth-repro](./spec-67-followup-g3-host-auth-repro.md) |

## 2. 最终全量复验（review-fixes 后，lead 在 `g3-review-fixes` 合并树实跑）

环境：Windows win32-x64 / Niubash，Node v26.14.0，pnpm 12.25.1，cargo/rustc 1.100.1，`CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432`。

| 命令 | 结果 |
| --- | --- |
| `pnpm typecheck` | exit 0 |
| `pnpm test` | exit 0；Node **131 pass / 0 fail**：contracts 15、architecture-boundaries 11、memory 43、media 62 |
| `pnpm test:cargo` | exit 0；**204 passed / 0 failed / 0 ignored**，42 个 test-result 块 |
| `pnpm build` | exit 0；release media worker 构建成功（45.25s） |
| `pnpm verify:package` | exit 0；`ok:true`、`failures:[]`；contracts 63、memory 40、media 49、root 9 个文件；tarball 含 addon/sqlite-vec/worker |

注：review-fixes 后第一次完整 `pnpm test` 中 media `handshake negotiation fails closed ... mode garbage-stdout` 出现一次超时（当时系统负载高；JS 61/62）；该测试单独重跑 16/16 通过，随后完整 `pnpm test` 131/131 通过，后续 cargo/build/verify 也通过。这是本报告如实记录的偶发 flake，不是稳定回归。fixer 在同一树上的实跑同样为 131/204 通过。

## 3. 性能（最终 review-fixes 树）

脚本 `scripts/acceptance/bench-acceptance.mjs`；原始 JSON：[Node 26](./perf-baseline-round3-win32-x64-node26.json)、[Electron Node 24](./perf-baseline-round3-win32-x64-electron-node24.json)。

| 运行 | auto recall p50 / p95 | deep recall p50 / p95 | 预算检查 | 媒体 |
| --- | --- | --- | --- | --- |
| Node 26.14.0 | 16.607 / 32.965 ms | 8.481 / 18.323 ms | autoRecallWithin800ms=true, deepRecallWithin3000ms=true（rerankCalls=30） | allSamplesOk=true, imageDelivery=text_degraded, savedImages=0, coldOpen=2375.433ms |
| Electron 44.11.5 / Node 24.22.3 | 3.389 / 6.055 ms | 5.757 / 7.382 ms | 同上 true（rerankCalls=30） | allSamplesOk=true, text_degraded, coldOpen=245.427ms |

仍无迁移前同机旧 TS 基线（H-07 未 fully fixed）；数字仅证明当前预算内，不证明相对旧实现无回退。

## 4. Round-3 双轴 review 与 review-fixes

报告在仓库外（临时 `spec67-r3/review-standards.md` / `review-spec.md`）：Standards 7 hard（3 High / 4 Medium）+ 6 smell；Spec 2 High / 5 Medium / 3 Low。处置见 [spec-67-code-review-round-3.md](./spec-67-code-review-round-3.md)。

**已修（fixed）**：动态 decision id（R3-S01 conflict 用确定性 `pdec_conflict:<case>:<claim>`，legacy 用 `pdec_legacy:<commitmentId>`，去除 32/固定 ID 预算）；host-infer 不信任 worker 帧内 ctx（按 host requestId 快照绑定原始 CallCtx）；未确认 candidate 不得被 verification 证据自动置 active（须显式 govern confirm）；冲突 policy_decisions 写合法 `MemoryGovernance`/`MemoryValidity`；task-experience 重放 ACL；澄清门过期/closed/blocked 不再永久阻断且可重开；autonomy unknown 统计真实计算；`TaskExperienceRecord.scope?` 改为可选；破坏性重命名按 §8 bump `MEMORY_CONTRACT_VERSION=2`（golden versions/memory 同步）；删除 Rust `internal_admin_ctx` 自造 System actor；清理本 diff 引入的 warnings。

**仍 partial/deferred**：R3-S05 promotion/Task* golden+enumValues 覆盖与 schema zero-uncovered 范围；SPEC-R3-02 promotion 无真实 verification/credit 生产调用者（仅测试/显式调用）；R3-S03 残余（requestId 绑定但未加父 request id 协议）；SPEC-R3-08/09/10 low；J01–J06 smells。C-01 仍 blocker。

## 5. 仍未达成的 blocker（补齐轮 3 之后）

1. **C-01（partial, Critical）**：promotion 生产不可达（无 verification/credit 自动写 promotion_evidence、无 autonomy window feeder/neverAsk 接入）；task_experiences 需显式 team scope、transfer 不导出、无 list/copy；world experiments 仅 create/list/get、无 autoAdjudicateNewRecord/reflection 调度、auto-settlement 同 scope 语义、预测信用下游未接；MediaRef envelope/record 边界同前；`memory_forget_request`/rollback 等仍 unsupported。
2. **H-01（partial, High）**：只有 Whisper 本地 speech；无内置 ONNX tag/embedding、sherpa-onnx speaker/diarization 适配器/随包模型/GPU 监督/VRAM 锁；host.infer 只经 fake HostInfer 验证，无真实 provider/凭据/网络/真实 DSH 验证；embedding 生成/rebuild 有单请求 512 docs/256KiB 限制。
3. **H-02（partial, High）**：analyze 支持 light/speech/tags；speakers/diarization 仍 `MEDIA_NOT_IMPLEMENTED`；embedding rebuild 依赖 host infer；progress 仍为同步 RPC 可选阶段事件；retention/TTL/分层缓存/丢失帧恢复未等价；admin analyze 可能因 retryable 重试一次（未去重）。
4. **H-03（partial, High）**：默认有界调度器只消费 capture/consolidate/reflect；无 MemoryModels 时 pending capture 仍累积；无内置模型 provider/凭据/HTTP；真实 DSH 模型链路未验。
5. **H-04**：operator 出站策略 + 真实 DSH 图像链路已在补齐轮 2 验证；本轮未改；默认 fail-closed 为设计；无设置页 UI、不核外部许可法律效力。
6. **M-01（partial）**：main-agent/external + local subagent 的 lineage 已归 Rust 并测试；真实 DSH 自动捕获/更复杂祖先图未验证；host 自动捕获默认归属不自动 team 共享。
7. **H-05（未修复，High）**：342 条旧测试未逐条等价迁移；旧媒体黄金/富输出对照仍缺；golden 只覆盖部分 contracts 面（132+ 导出仍未全覆盖）。
8. **H-06（部分）**：真实 DSH clean-profile 在 Electron 44.11.5 / Node 24.22.3 (win32-x64) 重跑成功（含前斜杠路径五工具链、记忆 recall、越权拒绝）；Linux/macOS/arm64、Node 22.18、签名/公证、GitHub CI 仍无证据。
9. **H-07（部分）**：本轮重跑 bench（Node26/Electron24）与真实 DSH 最小链路；仍无迁移前同机旧 TS 基线；设置页/热重载/崩溃恢复/取消故障注入/真实模型 smoke 未重跑。
10. **L-01（未修复）**：新错误码/输出形状差异与显式不支持项仍在；需产品确认或兼容层。

## 6. 过程

- 六条实现分支依次合入、解冲突（task-lineage 的 store.rs/domain-contracts.md）；所有实现 worktree 与分支已清理，保留原有无关 worktree `spec-37-self-recursive-memory`。源 checkout 中未跟踪的用户/别处文件（`.local/`、`docs/research/financial-api-capability-research.md`、`docs/design/finance-evidence-plugin-design.md`、`crates/dsh-copilot-strategy-worker/`）未触碰、未提交。
- 新增/更新文档：本文件、round-3 各 g3 文档、[spec-67-code-review-round-3.md](./spec-67-code-review-round-3.md)、domain-contracts §8（版本 bump 与新增角色）。round-2 文档顶部加本轮指针。
- 本轮 ends at integration tip `de29890`（review-fixes merge）；随后 docs/evidence 提交再 push。
