# Spec #67 补齐轮验收汇总（g-acceptance）

> **补齐轮 2 之后**：本文件保留补齐轮 1（tip 157b043→326b9dc）时点的记录；其后 #81–#86 与 review-fixes 已合入，最新状态见 [spec-67-followup-round-2-summary.md](./spec-67-followup-round-2-summary.md) 与 [spec-67-code-review-round-2.md](./spec-67-code-review-round-2.md)。

- 日期：2026-12-24（Asia/Shanghai）
- 验收工作树：`D:\workspace\项目\dsh-copilot\.agents\worktrees\g-acceptance`，分支 `g-acceptance`，从 `integration/spec-67-rust-core` tip `157b043f8baadd93d935a14e54e0a31deb022aee` 切出；该 tip 已依次合入 `g-media-infer`、`g-memory-models`、`g-memory-policy`、`g-memory-reflection`、`g-memory-world`、`g-media-admin`。
- 结论：**六个 follow-up 的真实 Rust 领域能力、napi/worker 接缝和薄 TS 接线已合入，并在本机集成 worktree 通过类型检查、JS/Cordis/真实二进制测试与 Rust 测试。它们把 C-01、H-01、H-02、H-03、H-04、M-01 从“未修复/仅部分补强”推进为“部分修复（见 followup）”，但没有任何一项可写成 fully fixed；Spec #67 仍不能关闭。#67/#55 issue 未修改，未 push，未触碰 `.local/` 与源 checkout。**
- 原始分支记录：[memory-models](./spec-67-followup-memory-models.md)、[memory-derived/reflection](./spec-67-followup-memory-derived.md)、[memory-policy](./spec-67-followup-memory-policy.md)、[memory-world](./spec-67-followup-g-memory-world.md)、[media-infer](./spec-67-followup-g-media-infer.md)、[media-admin](./spec-67-followup-media-admin.md)；审查状态见 [spec-67-code-review.md](./spec-67-code-review.md)，验收表见 [spec-67-final-acceptance.md](./spec-67-final-acceptance.md)。

## 1. 状态总表（部分修复不等于关闭）

| 审查项 | review-fixes 时点 | 补齐轮复验后 | 依据 |
| --- | --- | --- | --- |
| C-01（Critical） | 未修复，仅 derived 部分补强 | **部分修复（见 followup）；仍是 blocker** | g-memory-models、g-memory-reflection、g-memory-world、g-memory-policy |
| H-01（High） | 未修复 | **部分修复（见 followup）；仍是 blocker** | g-media-infer：仅 Whisper.cpp 真实落地 |
| H-02（High） | 未修复 | **部分修复（见 followup）；仍是 blocker** | g-media-admin：管理动作/一致性真实落地但边界明确 |
| H-03（High） | 未修复 | **部分修复（见 followup）；仍是 blocker** | g-memory-models：编排与 capture-only 消费落地 |
| H-04（High） | 安全门已修，业务策略部分 | **部分修复（见 followup）；仍是 blocker** | fail-closed 保持不变，默认 operator 许可策略/真实 DSH 重验未交付 |
| M-01（Medium） | 未修复 | **部分修复（见 followup）** | g-memory-models：仅默认 local subagent 路径归位 Rust |
| H-05、H-06、H-07、L-01 | 未修复 | **未修复** | 测试等价迁移、跨平台/签名/CI、真实 DSH/性能回退证明、契约差异仍未解决 |

Standards 轴原 `review-fixes` 的独立修复保留；B9 在 review-fixes 时改为显式不支持，补齐轮 g-media-admin 又实现了真实 `consistency-check/repair`，仍有 H-02 范围限制。S2/S3/S6 维护性债务仍在；本轮 cargo 输出仍有未用 import/函数/字段警告。

## 2. 新合入能力与各自遗留

### 2.1 模型编排与任务经验归位（g-memory-models；H-03 / M-01）

**已合入能力**

- Rust `model_orchestration.rs` / `extract_candidates_with_models` / `capture_with_models` 决定何时调用 `MemoryModels`、来源文本构造、候选严格校验/去重与生产入队，模型失败/超时/取消不写半个候选；napi `extract_candidates` 与 `capture` 不再是 Unsupported，回调只承载模型结果、不直接持久化。
- 生产 ingest 在同一事务把 capture / consolidate / reflect 三个 pending job 入队；默认插件仅在宿主提供 `MemoryModels` 时由有界调度器 claim `capture`，结果只经正常治理成为 candidate，绝不自动确认。默认 embedding space（`bge-m3`/1024）与显式 deep rerank 边界由原 Rust recall 驱动，仍由宿主 port 提供模型能力。
- `record-task-run`：默认 local subagent 结束只提交原始事实，Rust 精确 stopReason→outcome（含空摘要 fallback、负向候选 failure_modes）与 rootSession/turn/depth/ancestors 等 lineage 推导；TS 旧分类/lineage 双实现移除。

**遗留**

- **H-03 仍 partial**：`consolidate`/`reflect` 只是真实持久入队，默认调度器没有消费者，保持 `pending`；无 `MemoryModels` 端口时 pending 队列随 turn 累积且无保留/清理策略。自动巩固/反思、LLM 辅助综合未完成。
- 不内置模型厂商/凭据/HTTP 传输；默认测试以宿主 port 替身验证编排，未跑真实 DSH 模型链路或真实网络供应商。
- **M-01 仍 partial**：只覆盖默认 local subagent；main-agent/外部任务经验与更复杂祖先图仍需后续接口和真实 DSH 验证。

### 2.2 反思、观察与页（g-memory-reflection；C-01 部分）

**已合入能力**

- `memory_reflect`、`memory_list_observations`、`memory_get_observation`、`memory_page` 四个工具从固定 `MEMORY_UNSUPPORTED` 变为真实 Rust derived 实现 + napi 薄适配；Cordis 默认插件经真实 addon 往返测试。
- 显式反思：Rust recall active 承诺 + 可选 page 引用 → 带 memoryId/versionId/evidenceId 的有界 synthesis、uncertainties、suggestedReads、budgetUsed；low/mid/high 预算 2/4/8 条与 480/1000/2400 字符；`trigger_ref`+generator_version 幂等持久化 episode；不写 evidence/active，无模型时诚实标 `llm-runtime-unavailable` 的确定性本地综合。
- observations 仅接受真实 raw evidence 的 statement/quote 精确子串/矛盾/scope 校验，合并与 live stale/rebuild/derive；pages 创建/编辑版本历史、citation 必须指向现存 memory version、实时 expired/source_missing、scope 隔离、Markdown 导出。内部/设置宿主有 `recordObservation`/`rebuildObservations`/`createPage`/`editPage` 写入接缝；模型工具仍只读（除 reflect 写派生 episode）。

**遗留**

- **C-01 仍 partial**：反思只是显式调用的确定性本地综合，没有宿主 LLM 生成 result 综合，也未进入后台队列/租约；`recallEventId` 为 null，无 recall receipt/credit；page refresh/consolidation job 未迁，`editPage` 不调度刷新。
- page 4000 字符/7 天过期阈值内置 Rust，旧宿主配置无法透传；`memory_record_versions` 仅兼容旧账本已有行，当前 Rust 写入的承诺不填该表；设置页未接这些新读能力；模型工具中仅 `memory_forget_request` 仍显式 unsupported（世界模型 follow-up 已迁走 `memory_list_entities`，原始 derived 文档里“entities 仍 unsupported”是分支时点陈述）。

### 2.3 世界模型、实体与冲突（g-memory-world；C-01 部分）

**已合入能力**

- Rust `world/` 领域与 napi `MemoryModule.world`：规则 hypothesis→candidate→verified→active 生命周期、不可变 revision/supersede/retire/refute/scope 隔离；预注册预测与一次性结算（Brier/raw Brier）、污染标记/到期；派生 calibration（n/ECE/reliability bins/base rate/shrunk Brier/gating/invalidation）、state card/meta/experiment signals 与校准门控的 `select-injectable`。
- 实体 upsert NFKC/case/空白折叠去重、aliases、可逆 merge/split 及审计、links 读取；`memory_list_entities` 已真实读取 Rust 实体（query/includeMerged/limit/scope 校验）。五类 normative/factual/procedural/temporal/value 确定性冲突表、conflict_cases 持久化、`world_experiments` create/list/get。

**遗留**

- 冲突 `decisions` 恒为 `[]`，**没有治理写回**（不改任何 memory record 的 governance/validity），也无 policy-engine transition writer；claims 不自动从记录库补 authority/时间窗口。
- 预测结算只手动，无 verificationRunId/taskOutcomeId 自动结算与反思触发；`process-predictions` 仅做过期；bootstrap CI 显式 `null` 未实现。
- `select-injectable` 只是显式 world action，未接 pre-step recall/2400 字符共享预算/recall receipt；实体自动抽取/链接索引/entity filter/time intent 检索未迁；world experiment 只能创建/读取，无执行器/证据回写。大结果信封与旧 TS 统计/hash 细节不保证逐字节等价；旧 world-model 测试未逐条迁移，边界差异仍有风险。

### 2.4 policy、空间 ACL、MediaRef、控制面与质量审计（g-memory-policy；C-01 部分）

**已合入能力**

- Rust `policy/` 经单写者通道与 napi `policy` 暴露；薄 TS 接设置/管理面。团队 `MemorySpace` 创建/读取/列举、成员授予/撤销/列表、reader<writer<owner、owner 行保护、撤销即时生效、重授权复用成员行、`memory_space_audit`；非成员统一 `MEMORY_SCOPE_UNAVAILABLE`，宿主可信 `owner-console` 可管理所有空间。
- MediaRef 元数据校验（mediaId/hash/mime/language/timeRange/transcriptRef；拒绝 data URI/凭据样 locator），绑定 scope/evidenceId/envelopeId 并继承 sensitivity，按实时 ACL 列举/检索，writer+ 可注册、revoke 立即失效；证据被 forget 时 `scrub_derived` 级联删其 media_refs。
- 持久控制面 pause/resume/never_ask（learning/recall/prediction/all）可选 TTL、按 scope/global、审计 before/after/角色/结果；仅宿主可信角色可写，subagent/agent 拒绝。质量 ops 读真实 commitments/revisions 与各项聚合（无 promotion 时 precision/rollbackRate 为 null）；删除/控制/策略审计投影真实 Rust 行，管理/设置薄适配 `manageControl`/quality/control audit/deletion audit 等已接真实数据；rollback 仍显式 `MEMORY_UNSUPPORTED`。

**遗留**

- **C-01 仍 partial，以下未迁移**：评测（goal_specs/progress/states/trajectory、evaluateTask、eval_jobs 队列/租约/执行、inference_costs、strategy assessments）；决策（judgeDecision/decide/outcome、决策模型端口、decision runs/门控）；召回信用（recall_records/use/attributions/memory_credit/counterfactual 后验结算与技能级联）；推广政策（promotion evidence、policy decision 写入、autonomy state、clarify、legacy 政策迁移）；验证（validation contracts、verification runs/命令端口、revalidation）。quality/audit 虽读真实表，但当前核心对这些表多数没有写入者，所以多为空/0/null，不伪造数据。
- **ACL 执行接线不足**：团队 ACL 只在 space 用例、MediaRef 注册/列举/检索、控制面 state/audit 可见范围生效；`commitments/seed/recall/govern/skills` 的 `actor_authorizes` 仍只按 `Actor.scopes`，未接入实时团队成员关系；无跨空间搜索/复制/遗忘记录方法。控制面 pause 持久化/审计，但尚未作为 recall/learning 执行钩子拦截捕获/检索。
- MediaRef 未在 ingest 事务内自动注册（独立 action），记录反查/按 record version 过滤未迁，级联清理只覆盖 evidence forget 路径；`MemoryMetrics`/Viewer/webhook/CLI 导出/legacy metrics 未迁；旧设置页 rollback 不可用、`pendingApprovals` 仍为页面固定 0、部分 legacy 别名/scopeType 未覆盖。

### 2.5 Whisper.cpp speech 与图像出站策略（g-media-infer；H-01/H-04 部分）

**已合入能力**

- Rust worker 内 `WhisperCppTranscriber` 实现宿主无关 speech 端口：宿主 allowlist 环境或已选 pinned runtime/model 解析配置，argv 直启 ffmpeg（16kHz mono PCM WAV）与 `whisper-cli`，时间戳映射规范毫秒并裁剪范围，有超时/取消/有限输出/结果规模限制/临时目录清理/路径脱敏；客户端不能传命令/路径。TS 只转发配置并渲染。
- `media_inspect modalities:['audio']` 在 Rust 核心编排：同事务追加不可变 speech transcript evidence、coverage、analysis_runs，缓存键覆盖媒体内容/范围/分析器/模型/语言，相同调用 `reused:true` 不重复调用模型；无配置/无音轨/失败分别为 `audio_not_configured`/`audio_no_stream`/`audio_analysis_failed`，不伪成功。TS 输出明确 untrusted transcript evidence 并转义换行，不产生图像块。
- 状态只在实际配置可解析时报告 speech true。H-04 fail-closed 许可门未放宽；audio-only 用例断言不查询图像策略、不调用 `saveImages`。该分支文档自报用本机已有 whisper.cpp CUDA v1.9.2 + large-v3-turbo q5_0 模型跑过可选 `smoke-media-speech.mjs` 并成功转写/复用；最终集成复验未重跑该模型 smoke。

**遗留**

- **H-01 仍 partial**：仅 whisper.cpp 语音转写落地，未迁 sherpa-onnx speaker/diarization、ONNX sound/music tags 与 embedding 适配器、embedding 生成/混合检索生产供应、反向 host.infer 生产路径；`semanticSearchAvailable`/tag/speaker 仍 false。
- 不随包分模型，默认无模型时仍不可转写；Whisper 推理由适配器直接监督，尚未接 `RuntimeSupervisor` GPU 串行准入/跨进程 GPU 锁/剩余 VRAM 修复，CUDA 后代进程清理未另验；推理期间持 `MediaCore` SQLite 连接锁，其他 worker 调用会等待。未做真实 DSH Electron/跨平台/签名验证，可选模型 smoke 不是默认测试/CI 门禁。
- **H-04 仍 partial**：默认插件无 operator 同意/license 策略，真实 DSH 图像链路需注入允许策略后重验。

### 2.6 MediaAdministration 剩余动作与维护一致性（g-media-admin；H-02 部分、B9 增强）

**已合入能力**

- `index`：search 派生 FTS status/rebuild/drop 真实读写派生索引；embedding status 读 meta/vectors 报告 missing/ready/stale，drop 清派生向量，无宿主 adapter 时 rebuild 返回 `ok:false` 而不伪造成功；`media.search.index` 与管理入口共用实现。
- `analyze`：light 重跑真实执行 ffprobe/ffmpeg 结构分析并追加不可变证据/coverage/runs、维护 `media_tasks(kind=light_analysis)`；cancel/resume/complete 对 light 任务有幂等终态语义，其他 target 显式 `MEDIA_NOT_IMPLEMENTED`。
- `music`：register-work/register-recording/link-recording/export-domain 与旧 TS 领域测试契约迁入 Rust；仅接受 user_declared/trusted_catalog/catalog_import，id 前缀 `mwk_/rec_/rln_`，缺失对象 `MEDIA_NOT_FOUND`，跨重开持久化于同一 v7 SQLite，片段 `frag_` 确定生成，窗口标签只附片段/显式链接 recording，不升格 work 属性。
- `inspectDelivery`：confirm 按 delivered.coverageUnknown/modalities 写 delivered/partial/gap；reject 清 delivered、置 coverage_unknown 并映射 cancelled/timeout/budget_exceeded/failed。worker inspect 记宿主 requestId；`MediaInspectRequest.deferDelivery` 可选，工具在支持图像交付的宿主走 deferred + confirm/reject（真实附件成功或本地降级证据保留后 confirm，拉取/上传失败 reject 并返回原错误）。
- 维护 `consistency-check/repair`：真实报告 SQLite/foreign key、派生 search/embedding 状态、来源 availability、缺失/孤儿帧缓存与孤儿 FTS/meta；repair 重建/清理派生状态与未引用缓存、刷新来源、支持 dryRun、不动权威证据、未知媒体 `MEDIA_NOT_FOUND`。RPC/golden/methodPolicy 同步为 6 个 admin 方法，均要求 idempotencyKey 且非幂等；薄 TS 只翻译序列化/错误。

**遗留**

- **H-02 仍 partial**：`analyze` 仅 light 可执行，speech/speakers/tags/diarization 的 rerun/resume 仍 `MEDIA_NOT_IMPLEMENTED`（未把 Whisper 接到该管理动作）；embedding rebuild 无本地执行器，依赖宿主 adapter。
- light 重跑是同步 RPC、无后台队列/进度事件，admin `cancel` 只对任务行/后续请求生效，不能跨请求中断正在运行的 ffmpeg（依赖原请求取消信号）。
- search rebuild 是全库派生索引修复、并非按 mediaId 限定；TTL/retention、按 media hash 分层缓存与完整清理调度未等价迁入；`inspect_frame_file_missing` 无文件可重建时保持 issue、`repaired:false`。旧 TS 富输出/工具兼容差异、真实设置页/热重载/崩溃故障注入/跨平台/签名仍未验。

## 3. 最终集成复验（实际执行的命令与数字）

环境：Windows win32-x64，Niubash；Node `v26.14.0`；pnpm `12.25.1`；cargo/rustc `1.100.1`；`CARGO_BUILD_JOBS=2`，Rust 测试/构建使用 `RUST_MIN_STACK=33554432`。所有命令在 `g-acceptance` worktree 执行，未使用源 checkout 的锁定 addon。

| 命令 | 结果 |
| --- | --- |
| `pnpm install --frozen-lockfile --offline --store-dir C:\Users\ellio\.dsh\pnpm-store\v11` | exit 0；26 个包全部从离线 store 复用（+26, 100% reused），lockfile 未改。 |
| `pnpm typecheck` | exit 0；contracts build/typecheck、root tsc --noEmit、memory/media typecheck 全部通过。 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test`（第一次） | exit 1；memory 测试 28/29，唯一失败为 `test/memory-host-switch.test.mjs:152` 的 `Missing expected rejection`：旧断言仍要求 `memory_list_entities` 抛 `MEMORY_UNSUPPORTED`，但 g-memory-world 已把该工具接为真实 Rust 实体列举。 |
| 同一命令（修正过时断言后复跑） | exit 0；Node 报告 contracts 11（8 条具名测试 + 3 个 `test/types/*.ts` 探针）、architecture 11、memory 29、media 41，合计 Node 条目 92、具名 JS 测试 89，全部 pass / 0 fail。 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` | exit 0；30 个 test-result 块（含空 lib/doc harness）合计 **130 passed / 0 failed / 0 ignored**：contracts 6、memory-core 54、media-worker 70。 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm build` | exit 0；contracts/root/memory/media 的 TS 产物通过 tsc，memory release addon 已是最新（`pnpm test` 已构建），media-worker release 重新编译成功（1m52s）并生成 `packages/media/bin/win32-x64/dsh-copilot-media-worker.exe`；仅有 Rust dead-code/unused 警告。 |
| `pnpm verify:package` | exit 0；`ok:true`、`failures:[]`；四个 tarball 文件数 contracts 48、memory 40、media 46、root 9；均含 `package/native/dsh_copilot_memory_core.node`、`package/native/sqlite-vec/vec0.dll`、`package/bin/win32-x64/dsh-copilot-media-worker.exe`。脚本 stderr 有 Node `DEP0190` 弃用警告（子进程 shell 参数拼接），不影响 exit 0。 |

**本轮唯一代码改动（测试期望纠正）**：`packages/memory/test/memory-host-switch.test.mjs` 中对应断言由 `assert.rejects(... MEMORY_UNSUPPORTED)` 改为调用 `memory_list_entities` 并断言真实返回 `{ total: 0, entities: [] }`（新建隔离账本无实体）。这是因世界模型 follow-up 主动迁移该工具而同步回归契约，不是运行时回归，也未修改任何生产 Rust/TS 代码或恢复 fallback。其余五个 follow-up 的新增测试已在本轮全量运行中通过。

未在补齐轮重新执行：真实 DSH clean-profile/Electron 24/设置页/模型 provider、真实 Whisper 模型 smoke、性能基准 bench、跨平台/Node 22.18/签名、GitHub CI。它们仍无补齐轮证据。

## 4. 仍未达成的 blocker 清单（不可关闭 #67/#79）

1. **C-01（部分修复，Critical blocker）**：评测/决策/召回信用/推广/验证/ACL 执行接线仍未迁移；控制面未成为执行钩子，MediaRef 自动注册/全量清理未迁，`memory_forget_request`/rollback 等仍不支持，后台巩固/反思/LLM 综合与 world 写回/注入/自动实体抽取未完成。
2. **H-01（部分修复，High blocker）**：sherpa-onnx、ONNX tags/embedding、embedding 生成/混合检索供应与反向 host.infer 未迁；无随包模型，GPU 监督/VRAM 协调未接；真实模型/真实 DSH/跨平台未重验。
3. **H-02（部分修复，High blocker）**：只真实支持 light analyze 与 FTS/受宿主 adapter 约束的 embedding rebuild；speech/tag/music/diarization analyze 未实现；无后台分析进度/跨请求取消；retention/TTL/完整清理与丢失帧恢复未等价。
4. **H-03（部分修复，High blocker）**：consolidate/reflect 后台无消费者，pending 队列无清理；无内置模型供应商/凭据，真实 DSH 编排未重验。
5. **H-04（部分修复，High blocker 的一部分）**：默认 plugin 无 operator 许可策略，派生帧默认不上传；真实 DSH 图像链路需显式策略后重跑。
6. **M-01（部分修复）**：main-agent/外部任务经验与复杂祖先 lineage 未归位/未验证。
7. **H-05（未修复，High blocker）**：342 条旧测试未逐条等价迁移，新增回归测试不能冒充等价迁移；旧媒体黄金、工具富输出/设置页差异和冻结记忆 golden 部分覆盖问题仍在。
8. **H-06（未修复，High blocker）**：只有 win32-x64 本机证据；Linux/macOS/arm64、Node 22.18、Electron 24 重验、代码签名/公证、CI 真跑全无补齐轮证据。
9. **H-07（未修复，High blocker）**：没有迁移前同机性能基线，不能宣称未回退；真实 DSH 仅初版验收最小 headless 证据，review-fixes 与补齐轮未重跑；补齐轮未重跑性能基准。
10. **L-01 与维护性**：错误码/输出形状等可观察契约差异仍需产品确认；S2/S3/S6 维护债务及 Rust dead-code/unused 警告仍在。

## 5. 文档修订

- 新增本汇总：六个能力域各自“已合入能力/遗留”与本轮实际验证、测试期望纠正、剩余 blocker。
- `spec-67-code-review.md`：顶部结论与总览修订；C-01/H-01/H-02/H-03/H-04/M-01 标为“部分修复（见 followup）”，B9 注明已增强；H-05/H-06/H-07/L-01 保持未修复；§4/§5/§8 改为复验后的剩余清单与实跑证据。
- `spec-67-final-acceptance.md`：顶部修订说明与结论、§1 五项 checkbox 判定/计数、§9 补齐轮最终复验记录；历史初版与 review-fixes 证据保留并标明时点。
- `spec-67-followup-g-memory-world.md` 与 `spec-67-followup-media-admin.md` 原待填的最终复跑占位补上指向本汇总的最终集成复验；其他分支记录保留各分支时点证据，不重写历史。
