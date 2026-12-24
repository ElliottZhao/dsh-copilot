# Spec #67 补齐轮 2 验收汇总（#80–#86）

> **补齐轮 3 之后**：本文件保留补齐轮 2 时点的记录；#87–#93 与 round-3 review-fixes 已完成，最新状态见 [spec-67-followup-round-3-summary.md](./spec-67-followup-round-3-summary.md) 与 [spec-67-code-review-round-3.md](./spec-67-code-review-round-3.md)。

- 日期：2026-12-24（Asia/Shanghai）。
- 基线：`integration/spec-67-rust-core` tip `326b9dc`（补齐轮 1 验收之后的 tip）；本轮功能/评审合入 tip `5ef9c32`（其后仅文档/证据提交）。
- 本轮子票：跟踪 #80；实现子票 #81–#86（已关闭，见各票交付 comment）。
- 结论：六个 follow-up 均已合入并经过独立 worktree 的全量复验；双轴 code review 的 High/Major 正确性与安全 findings 已由 `g2-review-fixes` 修复，并再次通过 typecheck/JS/cargo 复验。**但 Spec #67 仍未 fully accepted**：C-01/H-01/H-02/H-03/M-01 仍为 partial（见 §6），H-05/H-06/H-07/L-01 未全修；review 的 deferred 项见 §5 和 [spec-67-code-review-round-2.md](./spec-67-code-review-round-2.md)。

## 1. 本轮交付（#81–#86）

| 子票 | 分支 | 已交付真实能力（简） | 验收记录 |
| --- | --- | --- | --- |
| #81 团队 ACL 执行接线 / 控制面执行钩子 / MediaRef ingest | `g2-acl-hooks` | 团队 MemorySpace 成员角色实时进入 ingest/recall/govern/derived/world/skills/control（reader<writer<owner）；learning/recall/prediction pause 与 never_ask 变成 Rust 执行点（入队、claim、commit、recall 前后、预测注册/结算）；envelope block 的 MediaRef 在 ingest 事务内自动注册、按 record/version 反查、forget/retention 级联清理 | [g2-acl-hooks](./spec-67-followup-g2-acl-hooks.md) |
| #82 consolidate/reflect 消费者 + LLM 综合 + 队列保留 | `g2-memory-jobs` | Rust `consolidate_background[WithModels]`/`reflect_background[WithModels]` 消费已 lease 作业，只写派生 artifact/episode（绝不自动确认）；`MemoryModels.synthesize` 显式宿主端口（无端口诚实 degraded `llm-runtime-unavailable`，模型失败可重试且不写半成品）；默认插件有界调度器；`background-retention` 清理策略（cap/终止行 TTL/capture 保护） | [g2-memory-jobs](./spec-67-followup-g2-memory-jobs.md) |
| #83 决策与召回信用 | `g2-memory-credit` | Rust decision 领域（显式 MemoryDecisionModel 端口、noul/choice/score 归一化、abstain/unknown 一等值、decision_runs/inference_costs、proper scores、calibration、冻结 policy gate）；recall receipts/use/attribution/counterfactual/outcome credit/技能负信用级联；quality-ops 读真实计数 | [g2-memory-credit](./spec-67-followup-g2-memory-credit.md) |
| #84 评测与验证 | `g2-memory-eval-verify` | Rust evaluation（goal specs/progress 数学/evaluate-task/trajectory/outcome/strategy assessments、eval_jobs 队列/租约/执行、inference costs）与 verification（validation contracts、VerificationCommands 显式端口、verification runs/invalidation/revalidation/audit）；契约/napi/薄 TS | [g2-memory-eval-verify](./spec-67-followup-g2-memory-eval-verify.md) |
| #85 媒体 admin analyze speech/取消/锁 | `g2-media-speech-admin` | `analyze target:speech` 经 worker 内真实 speech adapter（生产 WhisperCppTranscriber）转写并写不可变 transcript evidence/coverage/run/task，复用 inspect audio 的缓存身份；admin cancel 跨请求中断运行中 ffmpeg/whisper；推理期间不持 SQLite 连接锁；可选信用制阶段进度事件；speakers/tags/diarization 仍诚实 NOT_IMPLEMENTED | [g2-media-speech-admin](./spec-67-followup-g2-media-speech-admin.md) |
| #86 operator 图像出站许可策略 | `g2-media-operator-policy` | 显式 opt-in 的 operator consent/license 出站策略（enabled:true + consentRecordId/licenseRecordId/purposes/sourceKinds/mediaTypes/expiresAt，可选 principalIds）；任何缺失/非法/过期/未覆盖一律拒绝；默认仍 fail-closed；config schema 透传；host 审计 sink（review-fixes 后默认 stderr 结构化 sink）；host-switch 真实 worker allow/deny 矩阵 | [g2-media-operator-policy](./spec-67-followup-g2-media-operator-policy.md) |

## 2. 全量复验（review-fixes 后最终树，true 实跑）

最终复验在独立 worktree `g2-review-fixes`（与合入后 `integration/spec-67-rust-core` 同树；lead 在合并提交后复跑）执行，环境 Windows win32-x64、Node v26.14.0、pnpm 12.25.1、cargo/rustc 1.100.1；`CARGO_BUILD_JOBS=2`、`RUST_MIN_STACK=33554432`。

| 命令 | 结果 |
| --- | --- |
| `pnpm typecheck` | exit 0 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` | exit 0；Node 条目 **109 pass / 0 fail**：contracts 11、architecture-boundaries 11、memory 36、media 51（含 3 个 `test/types` 编译探针；106 条具名 JS） |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` | exit 0；38 个 test-result 块 **170 passed / 0 failed / 0 ignored** |
| `pnpm build`、`pnpm verify:package` | 见 §2.1（本轮 pre-fix 已通过；post-fix 结果写入下方） |

review-fixes 之前的快照（`g2-acceptance`，tip `32b1942`）：typecheck 0；Node 108（contracts 11/architecture 11/memory 36/media 50）；cargo 157 passed/0 failed/0 ignored（36 块）；`pnpm build` exit 0；`pnpm verify:package` ok:true（contracts 60、memory 40、media 49、root 9 个文件，addon/sqlite-vec/worker 均在 tarball）。

### 2.1 review-fixes 后 build/package

`CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm build`（在 `g2-review-fixes` 合并后树上运行）：exit 0；release media worker 重新编译成功（1m40s），发布产物存在。`pnpm verify:package`：exit 0，`ok:true`、`failures:[]`；contracts 60、memory 40、media 49、root 9 个文件；tarball 含 `package/native/dsh_copilot_memory_core.node`、`package/native/sqlite-vec/vec0.dll`、`package/bin/win32-x64/dsh-copilot-media-worker.exe`。stderr 有 Node DEP0190 弃用警告，不影响 exit 0。

## 3. 真实 DSH clean-profile 复验（本轮重跑，不是模拟 Cordis）

环境：DSH CLI 通过 `ELECTRON_RUN_AS_NODE=1` + DSH 自带 cli.js；已实测 Electron **44.11.5** / Node **24.22.3**（`process.versions`）。临时 `DSH_HOME=C:/Users/ellio/AppData/Local/Temp/dsh-r2-home`，不读写用户已有 profile。四个本地 tarball（contracts/memory/media/root，来自最终构建）装入全新 `accept67r2` headless profile；overlay 只加本地 Magpie provider（`127.0.0.1:3425`，`MAGPIE_GATEWAY_KEY=local-placeholder`，未读取/复制用户凭据）与 `agent-default-model`。

- **安装观察**：首次 `plugin ... install --offline` 缺 `@deepseek-ai/cosmokit@1.10.1`（本轮为 media 新增 `@deepseek-ai/schemastery` 的传递依赖；workspace 根 store 有而临时 profile 的离线 store 没有）；改用 `--prefer-offline` 从 registry 下载 3 个包后安装成功（dependencies 4 个 0.0.0，native addon/sqlite-vec/worker 均在 profile node_modules）。后续若要纯离线 clean install，需把该传递依赖纳入离线 store 或重新打包。
- **记忆捕获**：Run1 任务 `Reply with the single word READY...` → exit 0，final `READY`；检查 `$DSH_HOME/data/dsh-copilot-memory/memory.sqlite`：`memory_envelopes=1`、`memory_envelope_blocks=2`、`evidence=2`。
- **预置 active 记忆**：用最终 `NapiMemoryModule` 打开同一账本，`remember proposal` → `record_r2seed_1` candidate rev1；`govern confirm` → active rev2（`auto_activation_blocked` 审计码）。内容含唯一代号 `RUST-HARBOR-67`。
- **Recall 注入**：Run2 新 session 问 “What is the project codename mentioned in your injected memory? Reply with the codename only.” → exit 0，final **`RUST-HARBOR-67`**（只存在于账本预置记忆；thinking 也引用了注入块）。之后计数 `memory_envelopes=2`、`memory_envelope_blocks=4`、`evidence=5`。
- **五个媒体工具（默认策略）**：从临时 `DSH_HOME` cwd 以 `C:\Users\ellio\AppData\Local\Temp\dsh-r2-home\media\tiny-2s.mkv`（fixture，31315 bytes）运行 Run4：5 个 `tool_call`/5 个 `tool_result` 均 completed；final `summary mediaId=med_8ed085c46609e7f806b0d3bd9ce01082 open=ok overview=ok search=ok read=ok inspect=ok`；`media_inspect` 为 `imageDelivery text_degraded`（无 operator 策略，fail-closed 预期），并显示 “Coverage unknown: no”。
- **operator 策略图像链路**：Run5 以 overlay 给 `dsh-copilot-media` 注入 `outboundOperatorPolicy`（enabled:true，consent/license id，purposes:[display_inline]，sourceKinds:[derived_artifact]，mediaTypes:[image/jpeg,image/png]，expiresAt:2027-01-01T00:00:00Z）→ 2 个 tool_call/2 结果：`media_open` successful/`existing`；`media_inspect` **ok · imageDelivery images**，frame `frm_38a2fb93b43c37c82bd70a0cac4f7db5` at 0ms 160x120 image/jpeg 5567 bytes，final `mediaId=... imageDelivery=images`。证明真实 DSH + worker + operator 策略 + 宿主图像回写链路。
- **一次失败的尝试（如实记录）**：Run3 在仓库 cwd、prompt 用 `/` 路径时 `media_open` 返回 `MEDIA_SOURCE_UNAUTHORIZED`（模型两次尝试均失败，另试图调用 pwsh 被 sandbox 拒）；改用临时 `DSH_HOME` 作 cwd 并给 `\` 路径后 Run4 成功。原因未确认（可能是 `authorizationFromExec`/路径解析/当前 turn grant 的边界）；这是待后续排查的宿主接线观察，不把它当作成功证据。
- 限制：只做 headless 最小链路；未做真实设置页/Plugin Manager UI/多 provider/热重载/崩溃恢复/真实 Whisper 模型 smoke；尚未跨平台/签名/CI。

## 4. 性能（post-migration；本轮重跑）

脚本 `scripts/acceptance/bench-acceptance.mjs`；原始 JSON：[node26](./perf-baseline-round2-win32-x64-node26.json)、[electron24](./perf-baseline-round2-win32-x64-electron-node24.json)。

| 运行 | 自动 recall p50/p95 | 深查 p50/p95 | 预算检查 | 媒体 |
| --- | --- | --- | --- | --- |
| Node 26.14.0 | 2.774 / 3.733 ms | 4.612 / 6.730 ms | autoRecallWithin800ms=true, deepRecallWithin3000ms=true（rerankCalls=30） | allSamplesOk=true, imageDelivery=text_degraded, savedImages=0, coldOpen=276.101ms |
| Electron Node 24.22.3 (Electron 44.11.5) | 14.544 / 17.880 ms | 19.667 / 29.039 ms | 同上 true（rerankCalls=30） | allSamplesOk=true, text_degraded, savedImages=0, coldOpen=3652.352ms |

注意：仓库仍没有迁移前同机旧 TS 基线，**不能证明相对旧实现“不回退”**（H-07 仍未 fully fixed）；本轮只是把 post-migration 数字在 review-fixes 之前实测并归档。

## 5. 双轴 code review 与 review-fixes（详见 [spec-67-code-review-round-2.md](./spec-67-code-review-round-2.md)）

- Standards 轴（review-standards.md，仓库外报告）：7 条 hard（3 Major、3 Medium、1 Low）+ 14 条 judgement smell；Spec 轴（review-spec.md）：10 findings（1 High、3 Medium、6 Low）。
- 已 fixed（review-fixes，`g2-review-fixes` 分支，已合入）：F-01 eval_jobs leaseOwner/leaseToken fencing；F-02 enqueue 幂等可见性；F-03 新四域 live team ACL；F-04 team scope 旁路；F-05 pause 在 commit 前重查；H-2 多步写入显式事务（decision/evaluation/verification）；H-3 只读请求走 reader；H-4 verification_run 透传取消；F-07 consolidate 重放元数据；F-08 decision ordinal/fallback_used/scopeKeys；H-7 VerificationCommands 端口位置；F-09 默认 stderr 审计 sink；H-5 角色登记边界；H-6 additive 版本文档政策；J-10 删除占位 dead code。
- 仍 partial/deferred：**H-1 golden/等价只补了 7 个代表 DTO + recallEventId**，四个 Memory*Result/Request 各 action 与复杂嵌套 DTO 无样本；F-03 的 task_experiences（无 team scope 列）与 host-only transfer 未覆盖；F-06 终态队列行 7 天后 DELETE 仍无 tombstone/独立审计；F-10 旧 #81–#86 测试直查私有表未改；H-5 未拆逐 action 方法（只登记 host-only 边界）；F-09 默认审计是 stderr 非持久化；J-1/J-3/J-4/J-5/J-6/J-7/J-8/J-9/J-11/J-12/J-13/J-14 smells 未重构。
- review-fixes 的合同行为变化：`CompleteEvalJob`/`FailEvalJob` 现在必须回传 claim 返回的 `leaseToken`；新增 `eval_jobs.lease_owner/lease_token` 列（幂等 aux-schema ALTER，不 bump schema 版本）；`MemoryReflectResult.mode/trigger` 增 `background`；`MEMORY_MAINTAIN_ACTIONS` 增 `background-retention`；`MemoryPolicyRequest` 增 `media-ref-record`；`MediaAdministration.analyze` 第三可选参数。

## 6. 仍未达成的 blocker（补齐轮 2 之后，不可宣称 fully accepted）

1. **C-01（partial, Critical）**：推广政策/自主预算/澄清门、legacy 政策迁移仍未迁；ACL 的 task experience（无 team scope 列）与 transfer 未覆盖；MediaRef 仅 block-level、envelope 复用不回填；rollback 等旧管理入口仍 unsupported；world 冲突无治理写回、预测仅手动结算/bootstrap CI null、校准注入未接 pre-step recall；consolidate 只是派生摘要 artifact（不产生 page refresh/new candidate），reflect 后台只写派生 episode；real provider/模型/凭据仍未内置。
2. **H-01（partial, High）**：仅 Whisper.cpp；sherpa-onnx speaker/diarization、ONNX sound/music tags、ONNX embedding 适配器、embedding 混合检索生产供应、反向 host.infer 生产路径未迁；无随包模型；GPU 监督/VRAM 锁未接；`media_inspect`/admin speech 已释放连接锁但 frame/probe 路径仍按原实现。
3. **H-02（partial, High）**：speech analyze 本轮已真实落地（见 #85）；speakers/tags/diarization 仍 `MEDIA_NOT_IMPLEMENTED`；embedding rebuild 无本地执行器；进度仍为同步 RPC 可选阶段事件（Settings 未接 onProgress）；retention/TTL/分层缓存/丢失帧恢复未等价。
4. **H-03（partial, High）**：consolidate/reflect 消费者已落地；无 MemoryModels 时 capture pending 仍会累积（有意不丢，仅可手动清理/TTL policy）；无内置模型厂商/凭据/HTTP；真实 DSH 模型 provider 链路未验。
5. **H-04**：本轮补齐了显式 opt-in operator 策略（默认仍 fail-closed）并真实 DSH 复验 `imageDelivery=images`；但策略只核对 operator 自声明 consent/license 标识，不核验外部记录真实存在/法律效力；无设置页 UI；默认不自动允许（设计）。是否 fully fixed 留验收方判断，本轮仍保守记为“业务策略已补，非默认 allow”。
6. **M-01（partial）**：默认 local subagent 的任务经验已归位 Rust；main-agent/外部任务与复杂祖先图未覆盖/未验证。
7. **H-05（未修复，High）**：342 条旧测试未逐条等价迁移；新增的是新行为回归测试；旧媒体黄金/富输出逐字段对照仍缺；H-1 golden 还只覆盖部分新 DTO。
8. **H-06（部分）**：本轮在真实 DSH clean-profile 重跑，使用 Electron 44.11.5 / Node 24.22.3（win32-x64）并成功；但 Linux/macOS/arm64、Node 22.18、代码签名/公证、GitHub CI 真跑仍无证据。
9. **H-07（部分）**：本轮重跑 bench（Node 26 与 Electron Node 24）与真实 DSH 最小链路；仍无迁移前同机旧 TS 基线，无法证明无回退；真实设置页/热重载/崩溃恢复/取消故障注入/真实 Whisper 模型 smoke 未重跑。
10. **L-01（未修复）**：新错误码/输出形状差异与显式不支持项仍在；需产品确认或兼容层。

## 7. 过程与清理

- 六条实现分支已合入（含初始实现、修复、文档）；`g2-review-fixes` 合入 tip `5ef9c32`。源 checkout 未受 `.local/` 以外的改动影响。
- 新增验收记录：本文件、[spec-67-code-review-round-2.md](./spec-67-code-review-round-2.md) 与两个 round-2 bench JSON；旧 summary/code-review/final-acceptance 顶部加“补齐轮 2 后见新汇总”指针（历史文本保留）。
- 已创建的 GitHub 子票 #81–#86 在验证通过后移除 `ready-for-agent` 并关闭；#80 跟踪票同步关闭并附交付总结；#67/#79 保持关闭但**未**重新声明 fully accepted，仅在 #67 追加本轮进展 comment（如实列出剩余 blocker）。
