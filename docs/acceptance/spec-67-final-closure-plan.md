# Spec #67 最终清零轮（Round 4）执行计划

> **2026-12-25 收尾更新：用户明确放弃 CI。** §1 DoD 第 2 项“main 上 CI 全绿”由用户豁免；其余验收工作已完成，Round 4 收尾见 `spec-67-round4-final-acceptance.md`。

- 日期：2026-12-24（Asia/Shanghai）。
- 起点：`main` = `integration/spec-67-rust-core` = `origin/main` = **`f9425b1`**（补齐轮 3 + review-fixes 已合入并推送）。
- 目的：用**一轮有边界的工作**把 Spec #67 / Issue #79 的 5 个验收 checkbox 做到全绿；不再产生新的“下一轮补齐”。
- 约束：本计划是闭环清单。除第 7 节的用户决策项外，不允许把未完成项再次写成新的 blocker/follow-up。每一项要么完成并附证据，要么在本轮内被明确判定为不做并写入验收。

## 1. 停止循环的规则（Definition of Done）

满足以下全部条件才算本轮结束；否则不算完成：
1. `main` 上 `pnpm typecheck`、`pnpm test`、`pnpm test:cargo`、`pnpm build`、`pnpm verify:package` 全绿；Node 与 Electron Node 24 的真实 addon/worker smoke 通过。
2. GitHub Actions 的 `ci` 在 `main` 上全绿（Windows 全量 + ubuntu/macos/windows Node 24 构建/smoke + Node 22.18/24/26 load smoke）；失败即修，不能以“workflow 已配置”代替。
3. 真实 DSH clean-profile（临时 DSH_HOME + 最新本地 tarball）跑通第 4 节 W5 的场景清单并保留原始输出/摘要；真实模型网关任务与真实 Whisper smoke 记录证据。
4. 342 条旧测试等价矩阵 100% 有处置（逐条映射到新接缝测试或明确 N/A+理由）；旧/新媒体/记忆 golden 对照与升级回归通过；契约 golden 无未覆盖导出 DTO（或逐条列明 runtime-only 豁免）。
5. 同机迁移前旧 TS 基线已实测并归档（e67fd9c worktree 的旧 MemoryService/MediaService），与最终树同机对比并证明预算内；不再以“没有旧基线”留白。
6. 最终双轴 review（对比 e501f89..最终 tip）无未关闭 High；所有 Medium 修复或在最终验收报告中被列为“接受的非阻断项”（需写明理由）。不允许再留下 `review deferred` 到下一轮。
7. 验收文档 5 个 checkbox 全部改成“达成”；`#67/#79` 有最终验收 comment；`#55–#66` 的阻塞关系正式更新（解除 #67 阻塞，不擅自关闭它们）；所有本轮 issue closed 且无残留 `ready-for-agent` 等活跃标签。
8. 工作区干净（仅允许未跟踪 `.local/` 及用户/别处的已有文件），无临时 worktree/分支；`main` 与 `origin/main` 同步。

## 2. 遗留账本（按来源合并去重）

| ID | 遗留 | 来源 | Round 4 归属 |
| --- | --- | --- | --- |
| B1 | H-05：342 条旧测试没有逐条等价迁移；旧媒体 golden/富输出无旧/新逐字段对照 | 最终验收 §1 checkbox 2；round2/3 summary | W4 / W6 |
| B2 | 新契约 golden 覆盖仍 partial：promotion/Task*/其他 memory/media/world 导出 DTO、enumValues、action 样本、`schema.test` zero-uncovered 范围 | R3-S05；round2 H-1；g3-golden-hygiene | W4 |
| B3 | R3-S08 `analyze` 第三参/progress 非双端；R3-S09 `<id>@rN` 不能回灌；R3-S10 recall 预算恰好占满时 world 预测无 degraded | review-spec round3 | W4 |
| B4 | F-06 终态 background 队列 7 天删除无独立审计/tombstone；旧测试私有表残留（F-10）、review smells J01–J06 等 | round2/3 code review | W8 |
| C1 | promotion/autonomy/clarify 生产不可达：verification/credit/evaluation 写入不产生 promotion_evidence；无 autonomy window feeder；neverAsk 设置未接；只有测试/显式调用 | SPEC-R3-02；g3-promotion §5 | W1 |
| C2 | evaluation/verification/decision/credit 剩余语义：trajectory step_assessments 无写入、无 LLM evaluator/自动 scheduler、verification template 不持久化/maxConcurrency 不强制、decision cache/per-task budget/external-inference gate/cache_hit 等、receipt 仅部分 recall 路径 | round2 文档；g3-world/eval 文档残留 | W1 |
| C3 | world：experiment 执行器/证据回写；autoAdjudicateNewRecord/旧 versionId/authority；prediction reflection 调度；预测信用下游；跨 turn 持久注入去重；rerank+world 预算路径 | g3-world-governance §4 | W2 |
| C4 | task experience：默认自动归属 project/task 不自动 team 共享（需显式 scope）；transfer 不导出 task_experiences；无 list/copy；M-01 复杂真实自动链路未验 | g3-task-lineage §5；round2 M-01 | W2 |
| C5 | MediaRef envelope/record-version 边界、`memory_forget_request`/rollback 仍 unsupported、旧 metrics/viewer/webhook/CLI 导出 | round2 summary C-01 | W1/W2（按领域分配，W8 核对） |
| D1 | media analyze 的 speakers/diarization 仍 MEDIA_NOT_IMPLEMENTED；embedding rebuild 依赖 host infer；同步 RPC 可选 progress / 无后台进度；retention/TTL/分层缓存/丢失帧恢复未等价；admin analyze retryable 可能重复；tag identity 仅内存 memo；embedding 512 docs/256KiB 上限 | round2 H-01/H-02；g3-media-host-infer §5 | W3 |
| D2 | R3-S03 残余：host.infer 按 requestId 绑定未完成请求，但未加父请求 id；需要协议+golden 硬化 | review round3 | W3 |
| D3 | media handshake `garbage-stdout` 偶发 timeout flake（单跑 16/16、全量重跑 131/131 通过）；未根因 | lead 复验 | W3 |
| D4 | 无内置/真实 ONNX tag/embedding、sherpa-onnx speaker/diarization 适配器/随包模型/GPU 监督/VRAM 锁；host.infer 只 fake 验证；无真实 provider/凭据/网络链路 | round2 H-01；g3-media-host-infer §5 | W3 / W5 |
| E1 | H-04：operator 策略只有配置 opt-in + 真实 DSH 验证；无设置页 UI/外部许可核验；默认 fail-closed 为设计 | round2/3 summary | W5 裁定（见 §7） |
| E2 | 真实 DSH 只做 headless 最小链路；设置页/GUI、模型 provider 抽取/embedding/rerank/synthesis、真实 Whisper smoke、热重载/卸载/崩溃/取消/超时故障注入未做 | 最终验收 §1 checkbox 3；round2/3 | W5 |
| F1 | 无迁移前同机旧 TS 性能基线；只能证明预算内，不能证明相对旧实现无回退 | 最终验收 §1 checkbox 3；round2/3 | W6 |
| F2 | H-06：Node 22.18、Linux/macOS/arm64、Electron Node 24 最新树、签名/公证尚未全部有结论；CI 已 push 触发（见 §6） | 最终验收 §1 checkbox 4；round2/3 | W7 |
| F3 | H-04/其他：跨平台 CI 中仅 Node24 全量 build/smoke；Node22.18 只在 ubuntu load smoke，未在 Win 全量；Electron 验证仅本机 | 最终验收 §1 checkbox 4 | W7 |
| G1 | L-01：错误码/输出形状差异（`MEMORY_UNSUPPORTED`/`MEDIA_NOT_IMPLEMENTED`、旧富输出、设置页差异）需产品确认或兼容层 | round2 summary L-01 | W8 裁定（§7） |
| G2 | `#55` 尚未正式解除 #67 阻塞；最终验收/docs/ADR 需要与实现一致 | 最终验收 §1 checkbox 5 | W8 |
| G3 | 旧测试/其他文档里仍有过时计数；最终验收报告 & 验收表需要整体更新 | 全部 acceptance docs | W8 |

## 3. 工作包（Round 4，按依赖顺序）

### W1 — 记忆生产闭环与域间调用者（对应 C1/C2/C5）
**目标**：把 promotion / evaluation / verification / decision / credit 从“只有显式 API 与测试可达”变成真实生产闭环。
- 在 Rust `verification`/`credit`/`evaluation` 的真实事务里（或同一 outbox 事务）写入 `promotion_evidence`；提供统一 evidence writer，避免 TS 拼装。
- 提供 host-driven autonomy window feeder（从真实 trials 汇总窗口，阈值/降级/harm freeze 生效）与 `neverAsk` 设置读取；promotion 自动评估可在真实流程触发，但**未确认 candidate 永不自动 active**。
- 补齐 evaluation trajectory steps/step_assessments writer；`eval_jobs` 的显式/自动 scheduler；LLM evaluator 经显式模型端口；verification command template 持久化、maxConcurrency/取消；decision cache/per-task budget/external-inference gate；各 recall 路径的 receipt/credit 补齐。
- MediaRef 剩余边界、`memory_forget_request`/rollback 等 unsupported 面：按 C-01 原规格迁移（不得恢复旧 TS）。
- **Done**：新增 Rust 真实闭环集成测试：`verify/credit → promotion_evidence → policy_decision → govern confirm → recall eligible`；autonomy 窗口自动消耗/冻结；trajectory step writer；eval scheduler 自动跑；取消/失败不写半成品。测试中越权/暂停仍拒绝；napi/TS 往返。验收文档更新 g2/g3 残留。

### W2 — 世界模型、任务经验与记忆剩余语义（C3/C4）
- world experiment 执行器/验证运行证据回写；autoAdjudicateNewRecord、旧 versionId 别名/authority 补齐；prediction reflection 调度；预测信用下游（credit/attribution receipt）；跨 turn 注入持久去重；rerank+world 预算路径集成测试。
- task_experiences：host 自动捕获默认 team scope 的规则、transfer 导出/导入（scope 保留）、list/copy 查询；真实 host 事件下 main-agent/external/深层祖先自动链路。
- **Done**：新增 Rust 集成 + JS host-switch 测试覆盖每个残留项；文档中 `deferred` 清零（若规格确不需要某项，必须由 lead 在验收表写明“不做+理由”，不能留空）。

### W3 — 媒体分析器与运行时完整化（D1–D4）
- speakers/diarization 通过 host.infer 生产路径接通（`MediaAdministration.analyze` targets 全部真实执行，写不可变 evidence/coverage/run/task）；tag/embedding 的 host.infer 真实 provider 路径（不只是 fake）；保留未配置诚实失败。
- TTL/retention/分层缓存/帧文件缺失恢复/嵌入批量>512/查询缓存；后台分析进度/跨请求取消统一；admin analyze 的 retryable 重复去重（幂等 task）；tag identity 持久化/ provider 切换检测。
- **R3-S03 硬化**：`inferReq` 增加父请求 id（协议 + golden），supervisor 按父请求绑定而非只按并发 requestId。
- **flake 根因**：`garbage-stdout` handshake timeout 要找出确定性原因并修（不能只重跑）。
- ONNX/sherpa/GPU/VRAM：如主机无本地模型文件，必须明确采用 host.infer 生产路径为验收口径并在 W5 用真实 provider 验证；不能以“未配置”放行“已迁”声明。若要做本地适配器，须随此 W 完成并列出模型来源/校验。
- **Done**：上述所有 target 真实跑通（真实 worker 进程 + 明确可用的 host 端口）；无 fake 成功；`semanticSearchAvailable` 等状态如实。

### W4 — 测试等价、golden 全覆盖、契约残留（B1–B3）
- 从 `e67fd9c` 导出旧测试目录/标题清单（memory 218、media 124），建立 `docs/acceptance/spec-67-legacy-test-equivalence.md` 逐条 map 到新测试名或 N/A+理由；补缺失的关键等价测试，旧媒体 golden/富输出用旧实现输出 vs 新实现逐字段对比；冻结数据保留。
- 全量 contract golden：对全部导出 DTO/request union/结果/enumValues 做覆盖审计，补齐 `golden/v1.json`、`schema.test.mjs`、`equivalence.rs`；`MEMORY_CONTRACT_VERSION=2` 已 bump；把 `memory-promotion.ts`/Task* 纳入 zero-uncovered；明确 runtime-only 豁免清单（函数字段仅 onProgress 等）。
- 修 R3-S08（analyze options/progress 双端或明确豁免）、R3-S09（versionId 回灌语义）、R3-S10（budget 占满 degraded）。
- **Done**：等价矩阵 100%，`schema.test` zero-uncovered 覆盖所有新域 + 旧 chart 之外的所有导出；所有新增 golden/等价测试在 CI 绿。

### W5 — 真实 DSH 全链路、真实模型与故障注入（E1/E2/D4）
- 从**最终 main** 重新 pack 四个 tarball，隔离 `DSH_HOME` clean profile 安装；headless 全链路：记忆捕获/pre-step 注入、五个媒体工具、operator 策略允许图像交付、settings remote-methods/status 探测、工具错误码。
- 真实模型 provider：用本机 Magpie gateway（或 host 提供）跑 MemoryModels extract/embed/rerank/synthesize（能测多少测多少；不能测的需写明协议/供应商限制）；真实 DSH 模型任务使用 memory tools；真实 Whisper 模型 smoke 若本机有模型则跑，否则记录不可用。
- 真实主机生命周期：hot reload、uninstall/close drain、worker crash 后错误与恢复、取消/超时/中止；设置页 UI 若无法自动化，至少调用设置 remote-methods + 记录人工未做项。
- **H-04 裁定**：明确验收——显式配置 operator 同意/license 策略即可，默认 fail-closed；不要求内置 UI/法律核验（列入非目标、在验收表记录）。将 H-04 从 blocker 移除（round2 已真实 DSH images 复验）。
- **Done**：clean-profile 输出证据归档到 `docs/acceptance/spec-67-round4-dsh-acceptance.md`（含 run 输出摘要/命令/退出码）；失败项修到绿；明确人工限制。

### W6 — 同机迁移前性能基线与对比（F1）
- 用 `git worktree add` 在 `e67fd9c`（旧 TS 实现）安装依赖并写/复用旧 `bench-acceptance` 等价脚本：memory auto recall/deep recall（真实旧 MemoryService + 旧 sqlite），media open/overview/read/search/inspect 等（旧 MediaService）；记录同机 Node26 + Electron24（如可跑）数据。
- 与最终 main `perf-baseline-round4-*` 对照，保证 800ms/3000ms 预算并写 percentage/说明；记录环境、fixtures、硬件/CPU。
- 若旧 TS 已无法在 Node26 加载（依赖失效）：在 Node22.18 安装或为旧代码构造最小兼容 shim（不改变旧逻辑），仍要给同机基线；若确实不可复现，需在最终报告明确不可满足并请用户裁决，不能静默留白。
- **Done**：`docs/acceptance/spec-67-perf-before-after.md` + JSON；不回退到超预算。

### W7 — 打包/跨平台/CI/签名（F2/F3）
- 先收集本次 main push 的 CI run（`gh run list --workflow ci --branch main`）结果；修复所有 failures；本地补跑 Node22.18（可用 nvm/Volta 或直接下载 node.exe）与最新 Electron 24 addon smoke。
- 跨平台：确认 ubuntu/macos/windows 的 build+Node24 smoke；Node 22.18/24/26 load smoke；如 GitHub runner 缺少工具，修 workflow 而非写“未跑”。
- 签名/公证：添加签名 packaging 配置/文档（Windows signtool + macOS notary 凭据由 GitHub secrets 注入）并用自签名/测试证书验证步骤门外；若用户没有生产证书，记录为**显式外部依赖**，不生成新的代码补齐轮。
- **Done**：main CI 全绿 run URL + 跨平台/Node22.18 结果；签名配置/验证证据或用户 waiver 记录在验收表。

### W8 — 质量债、最终 review 与验收收尾（B4/G1–G3）
- 清 F-06（队列审计/tombstone 或明确产品决策+实现）、F-10 剩余测试直查私有表、review smell J01–J06 与 round2 以来其它 judgement call、cargo 警告；`spec-67-code-review-round-3.md` 的 deferred 逐项关闭或列入接受项。
- 最终双轴 review（基线 e501f89→最终 main tip）：Standards/Spec 独立审查；High 必须修复，Medium 修复或由 lead 在最终验收报告写明接受理由；不允许新增 deferred。
- 更新 `docs/acceptance/spec-67-final-acceptance.md` 5 个 checkbox 和所有计数；写/补最终引用文档；ADR/README/AGENTS/architecture 现状对齐；正式在 #67/#79 留最终验收 comment；解除 #55 的 #67 阻塞（要按 issue-tracker 规则更新 dependencies，不关闭 #55–#66）。
- **Done**：所有 §1 条件满足；所有 Round 4 issue closed 且无活跃标签。

## 4. 执行顺序与合并纪律
1. 先 W4（等价/ golden 普查）和 W1/W2/W3 可并行；W5/W6 依赖 W1–W3 合并后最终 main；W7 可随时收集 CI/WI 结果。
2. 每包独立 worktree（`.agents/worktrees/r4-*`）+ TDD；完成后 `git merge integration/spec-67-rust-core` 到分支再提交；lead 合并（`--no-ff`）到 `integration/spec-67-rust-core`，解冲突，必要时立即在 worktree 复验。
3. 每合并一批：全量 `pnpm typecheck/test/test:cargo/build/verify:package`；main 合并后 push（触发 CI）。所有分支合并后把 integration 与 main 同步并 push。
4. 最后在 main 上只做 docs/evidence；最终 review-fixes 用单独 branch（`r4-review-fixes`）并再次全量复验。
5. 工作树/分支在合并后清理（保留用户已有的 spec-37 worktree）。不碰 `.local/` 与已有未跟踪用户文件。

## 5. 需要外部输入 / 产品裁定的点（一次问清，不再反复）
- **签名/公证凭据**：`main` CI 若要求真签名，需要 Windows 证书或 macOS notary API key（GitHub secrets）。若无法提供：允许在验收报告中将“签名/公证”标为 external waiver，而不是再开一轮开发。
- **H-04**：是否接受“配置显式 opt-in + 默认 fail-closed，无设置页 UI/无外部许可法律核验”为关闭标准？本计划按“接受”处理。
- **L-01**：旧 TS 输出/错误码差异是否接受 `MEMORY_CONTRACT_VERSION=2` 作为新契约（提供迁移说明），还是要求兼容 shim？本计划默认采用“接受新契约 + 文档迁移”，不再保留 legacy 兼容。
- 若产品不接受以上默认裁定，请在 Round 4 开始前说；否则按本计划执行。

## 6. 立即状态（本轮 push 后）
- `main` 与 `origin/main` 已同步为 `f9425b1`；push 已触发 GitHub Actions `ci` run **51606285360**（7 jobs，含 Windows Node26 全量、三平台 Node24、Node22.18/24/26 load smoke）；W7 第一步收集结果。
- 本地：`pnpm typecheck`、JS 131、cargo 204、`pnpm build`、`pnpm verify:package` 已在 `f9425b1` 对应树实测通过；bench Node26 (auto p50 16.607ms/deep p50 8.481ms) 与 Electron24 (auto p50 3.389ms/deep p50 5.757ms) 预算内；真实 DSH clean-profile（前斜杠 host-auth 修复后）已验证。

## 7. Round 4 完成的证据归档约定
- 每个 WP 提交一个 `docs/acceptance/spec-67-round4-<wp>.md`（命令、exit code、计数、失败/修复记录）。
- 最终 `docs/acceptance/spec-67-round4-final-acceptance.md` 引用 W1–W8 的证据，并把 `spec-67-final-acceptance.md` 5 个 checkbox 全部改成“达成”；任何非阻断接受项都明确列出，不得写 unfixed 在 checkbox 里。
