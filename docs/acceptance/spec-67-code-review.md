# Spec #67 双轴代码审查与处置记录

- 审查基线：`integration/spec-67-rust-core` tip `b8d449954cbb3e56d9292bb9ef600e581cca2c5e`（代码审查在仓库外报告 `review-spec.md` 15 条、`review-standards.md` 27 条）。
- 处置分支：`review-fixes`（从 b8d4499 切出的 worktree；不 push、不改 issue、不碰源 checkout 与其他 worktree/.local）。
- 结论：**独立可修的安全/正确性/假数据缺陷已修复并加回归测试；结构性迁移缺口没有消失，Spec #67 仍未完成，不能关闭 #67/#79。**

## 1. 总览

| 轴 | 已修复 | 部分修复 / 采纳安全默认 | 未修复（blocker/后续票） |
| --- | --- | --- | --- |
| Spec（15） | C-02、M-02、M-03、M-04、L-02 | H-04（默认 fail-closed 的许可门已接入；生产操作者策略仍需宿主提供） | C-01、H-01、H-02、H-03、H-05、H-06、H-07、M-01、L-01 |
| Standards（27） | H1、H2、H3、H4、H5、H6、H7、H8、B1–B12、S1、S4、S5、S7 | — | S2、S3、S6（judgement call 的维护性债务） |

说明：S5 与 B3 同一根因（范围解析重复且 overview 分支漏 endMs），已由 B3 的修复（overview 复用 `resolveRange`）一并解决。H-04 的安全缺口已修复（无许可不拉帧、不上传），但“默认可用的真实用户同意策略/真实 DSH 重验”没有交付，故仍记为部分完成。

## 2. Spec 轴逐项处置

| ID | 严重度 | 状态 | 处置与证据 |
| --- | --- | --- | --- |
| C-01 | Critical | **未修复（blocker，部分补强）** | 未迁入 Rust 的记忆领域仍从 TS 删除（反思 episode、世界模型、observations/pages、实体/冲突、评测/信用、推广政策、ACL、ops 控制面等）；相关模型工具仍注册但对未实现用例明确 `MEMORY_UNSUPPORTED`。没有恢复旧 TS 双实现/回退开关。需产品明确范围修订并另立补齐票。**2026-12-24 跟进（g-memory-reflection）**：显式 `memory_reflect`（确定性本地综合）与 `memory_list_observations`/`memory_get_observation`/`memory_page` 已迁入 Rust derived 领域并经 napi 暴露为真实工具，见 [spec-67-followup-memory-derived.md](./spec-67-followup-memory-derived.md)；C-01 仍未完全修复（世界模型、实体/冲突、评测信用、ACL、ops、自动反思/模型综合等仍在）。 |
| C-02 | Critical | **已修复** | `governance/skills.rs` 的 outbox publication 现在携带 Rust 拥有的 `modelInvocable`/`disableModelInvocation`（`SkillPublication` 的 TS/Rust 契约与 golden 同步）。`background-host.ts` 再不做硬编码：`modelInvocable: publication.modelInvocable === true`（缺字段/非布尔一律 false，fail-closed）。Rust 回归断言 confirm(approve=true/None/false)、set_model_invocable(false)、rollback 后 publication 载荷的 gate；memory-host-switch 测试在"最终 registerProvider 的 list/get"视图断言 approve=false 时模型不可调用、set_model_invocable(true) 后发布为 true、再撤销回到 false；outbox 记录先 false 后 true。 |
| H-01 | High | **未修复（blocker）** | whisper.cpp/sherpa-onnx/ONNX 真实推理适配器、embedding/semantic 索引未迁入；worker 音频 inspect 仍 `audio_not_configured`，`MediaSearch` 仅 FTS/词法可用。 |
| H-02 | High | **未修复（blocker）** | `MediaAdministration.index/analyze/music/inspectDelivery` 仍显式 `MEDIA_NOT_IMPLEMENTED`；维护一致修复仅从假成功改为显式 `MEDIA_NOT_IMPLEMENTED`（见 B9），不是实现了完整修复。 |
| H-03 | High | **未修复（blocker）** | 默认 `MemoryModels` 抽取/embedding/rerank 编排、捕获/巩固后台生产入队仍缺失；napi `extract_candidates` 仍 Unsupported。 |
| H-04 | High | **安全缺口已修复，业务策略部分完成** | `packages/media/src/tools.ts` 的 `media_inspect` 在拉取任何帧字节或调用 `publishInspectImages`/`attachments.saveImages` 前调用宿主注入的 `outboundPolicy.check({ kind:'image', principalId, purpose:'display_inline', sourceKind:'derived_artifact', mediaId, mediaType }, ctx)`。未注入策略、策略抛错或 `allowed !== true` 时**不 pull、不上传**，输出降级为 `text_degraded`；只有明确允许才批量 pull + saveImages。策略入口是 `MediaRuntimeOptions.outboundPolicy`（`packages/media/src/index.ts`）。host-switch 测试覆盖无策略/拒绝/允许三种路径并断言 `saveImages` 调用次数为 0 或 >0、请求字段正确。**剩余**：默认插件不内置用户同意/license 策略，所以默认不上传图像（需宿主/操作者注入）；真实 DSH §3.3 的 `imageDelivery: images` 记录需在提供策略后重跑才能算新默认链路。 |
| H-05 | High | **未修复（blocker）；计数声明已更正** | 342 条旧测试没有等价逐条迁移；本轮只加了针对审查缺陷的回归测试，不冒充等价迁移。验收报告计数按 H5 勘误（见下）。 |
| H-06 | High | **未修复（blocker）** | Windows x64 Node 26/Electron Node 24 外，Linux/macOS/arm64、Node 22.18、代码签名、CI 真跑仍无证据；本轮只执行本机验证。 |
| H-07 | High | **未修复（blocker）** | 没有迁移前同机旧 TS 基线，不能宣称性能未回退；真实 DSH 只做过最小 headless 链路（本轮未重跑）。 |
| M-01 | Medium | **未修复** | 任务经验 stopReason→outcome 分类仍在 TS（B10 修正了误匹配）；lineage 构造也在 TS。完整迁入 Rust 需调整记录接口，未在本票做。 |
| M-02 | Medium | **已修复** | `memory-host-service.ts status()` 只投影 Rust 的 `open/schemaVersion/recordCount/degraded` 与真实配置；未由 Rust 报告的 per-status counts、write counters、queue depths、budgets 数值、retrieval 统计、skill 计数一律 `null`/不返回并在 `degraded` 列明 `settings-counts-not-reported-by-rust` 等原因。`rebuild/verify` 只投影真实 FTS `MemoryIndexReport`（expected/indexed/missing/repaired/ok）；`ledgerIntact`、graph/vector 一致性为 `null` + degraded 原因，不再硬编码 true/0。未迁入的 legacy 视图（deletion audit、learning feed、recall receipts、control audit）改为显式 `MEMORY_UNSUPPORTED`，quality/control state 的数值改为 `null` + 已有 degraded 标记。测试覆盖 status 字段、rebuild/verify 与 legacy 视图拒答。 |
| M-03 | Medium | **已修复（契约收口）** | `MemoryIngestRequest` 移除从未实现的 `turn` 变体（TS/Rust 同步）；会话 turn 由宿主先转成确定性 `session_log` envelope 再 `action:'envelope'` 摄取（现有主链）。Rust `execute_ingest` 不再保留 `Unsupported("... this slice")` 分支；对仍发送 turn 的旧调用返回稳定的 `MEMORY_INVALID_INPUT`。 `domain-contracts.md` 已同步。 |
| M-04 | Medium | **已修复** | `engine.rs`：显式提供的 `sqlite_vec_path` 在 writer 与每个 reader 连接上加载/版本校验失败时 `open` 直接返回 `MemoryLedgerUnavailable`（错误不含路径），不再丢弃错误；未提供扩展时 ledger 仍可词法运行，但 module `maintain(status)` 的 `degraded` 现在包含 `sqlite-vec-unavailable`。新增 Rust 测试：坏路径 open 失败、默认打开 status 显式降级。 |
| L-01 | Low | **未修复（范围差异，保留记录）** | 新错误码 `MEMORY_UNSUPPORTED`/`MEDIA_NOT_IMPLEMENTED`、旧工具输出形状变化仍是可观察契约差异；没有恢复旧实现。后续需产品确认或补兼容层。 |
| L-02 | Low | **已修复** | 删除引用已删 TS 模块的 `generate-legacy-fixtures.mjs` 与 `generate-retrieval-golden.mjs`；新增 `packages/memory/test-support/fixtures/README.md` 记录冻结来源与刷新约束；`memory-core-skeleton.md`/`memory-retrieval-rust.md` 引用同步。`rust-media-module.ts` 过时 “search not implemented” 注释已改为真实转发；core-plugin/supervisor 注释见 H8。 |

## 3. Standards 轴逐项处置

| ID | 状态 | 处置与证据 |
| --- | --- | --- |
| H1 | **已修复** | 同 C-02。 |
| H2 | **已修复** | 同 M-02：记忆 status 只投影真实 Rust ledger 总数/真实配置；其余 null + degraded。 |
| H3 | **已修复** | 同 M-02：rebuild/verify 的 ledgerIntact/null、graph/vectors null + degraded，FTS 用真实 index report。 |
| H4 | **已修复** | `MediaService.getStatus()`：未知时 `ready:false`、degraded 加 `worker-status-unavailable`；features 只保留可由宿主/worker 报表证实的事实（toolsRegistered、runtimeManagement 是否有 status、speech/tags/semantic 来自真实 worker 字段）；`counts:null`、storage 仅 backend（journalMode/计数不再编造）。 |
| H5 | **已修复（文档勘误）** | 验收报告 §1/§2/§6 改为 contracts 8 条具名测试、JS 合计 74 条具名测试（Node 条目 77 含 3 个 `test/types` 探针）；新增 §8 勘误节。 |
| H6 | **已修复（测试防线补强）** | 架构边界测试的 adapter 扫描扩大到 `src/**` 与 `packages/{contracts,memory,media}/src/**`（仅排除独立命名的 media worker infrastructure，并由另一条测试约束其无 SQL/网络）；断言显式包含 tools.ts/host.ts/memory-host-service.ts。下载断言由 `/pinned/i` 改为要求 `Policy::custom`、禁止 `Policy::limited`、要求 `fn is_allowed_redirect` 与 `next.scheme() == "https" && next.host_str() == Some(pinned_host)`。日志断言改为逐条解析 `log::event/error_event` 实参：只允许字符串字面量、`category`、`error.category()`，任何动态值变量都失败（不再只排除 `{error}/{err}/{err:?}`）。 |
| H7 | **已修复（文档）** | `domain-contracts.md` 不再声称旧 MemoryService 340 个方法被静态逐条验证：改为历史记录、只断言源文件保持删除；仍验证现役 MediaService 59 的映射。 |
| H8 | **已修复（注释）** | core-plugin 去掉 “legacy untouched until #73”；rust-media-module 注释改为 search/artifact pull 均转发；media-worker TS supervisor 的环境注释准确列出 SystemRoot/WINDIR/TEMP/TMP + extraEnv（DB/manifest/PATH/ffmpeg）+ 随机 token。 |
| B1 | **已修复** | `runtime/supervisor.rs` 的 ChildState 保存 spec.idle_ttl；`release()` 设 `idle_deadline = now + idle_ttl`；`tick_idle()` 用 `now >= deadline`。`runtime_domain.rs` 的 TTL=40ms 测试在 release 后 10ms 断言仍不回收（旧实现因 1ms 会失败），80ms 后才回收。 |
| B2 | **已修复** | `server.rs`：终态请求立即从 `requests` 移除（finish_request/finish_request_failure/finish_pull_failure/pull 完成路径）；`JobState` 增加插入序，`prune_terminal_state` 按 LRU 清理终态 job 及其不再被引用的 artifacts：`MAX_TERMINAL_JOBS=64`、`MAX_CACHED_ARTIFACTS=128`、`MAX_CACHED_ARTIFACT_BYTES=64MB`；活动 job 的 artifact 不被回收。可能 artifact 先被回收的极端情况：一个终态 job 的 artifact 在超过 64 个更新终态 job 或预算后被淘汰，之后 pull 返回 NOT_FOUND（有界代价，已记录）。status 增加真实诊断 `retainedRequests/retainedJobs/cachedArtifacts/cachedArtifactBytes`。Rust 单测覆盖数量/字节/活动 job 保留；TS 测试 80 个 stream artifact 后断言 ≤64 jobs、≤128 artifacts、retainedRequests=0。 |
| B3 | **已修复** | `tools.ts` overview 改用 `resolveRange(module, ctx, mediaId, startMs, endMs)`，只传 endMs 也保留 endMs；host-switch 测试加只传 endMs 与只传 startMs 的 range 断言。 |
| B4 | **已修复** | `RustMediaModule.pullInspectArtifact` 现在传 `deadlineMs/deadlineGraceMs`（有 ctx.deadline）否则显式 `hostTimeoutMs:120000`；TS supervisor `pullArtifact` 对整个多分片拉取只算一个总预算（每片剩余时间递减），并校验 deadlineMs/hostTimeoutMs/deadlineGraceMs 为整数。测试：模块传入预算/hostTimeout；silent worker 的 pull 以 hostTimeoutMs 40 在 1.5s 内 DEADLINE_EXCEEDED。 |
| B5 | **已修复** | `runtime/service.rs`：持久化 entryRelativePath 必须仍指向 manifest 的 `entry_file_name`（可带归档子目录）；启动时对每个已安装 artifact 重算 SHA-256 与 size（`entry_is_intact`），不匹配则从 installed 移除并置 `MEDIA_HASH_MISMATCH` degraded；smoke/launch 前再次重算并校验名称/哈希，失败设 `last_smoke failed + diagnosticCode MEDIA_HASH_MISMATCH` 并返回 `MediaHashMismatch`。测试：重启同尺寸篡改被发现、持久化路径改指另一同尺寸文件被拒、启动后篡改在 balanced smoke 前被拦截。 |
| B6 | **已修复** | `download.rs HttpFetcher` 初始 URL 必须 HTTPS；`Policy::custom` 拒绝跨主机/降级 http/子域/带凭据 URL 重定向，仅同 pinned host https 最多 10 跳；新增 `is_allowed_redirect` 单测（同 host、其他 host、http、子域、userinfo URL）。 |
| B7 | **已修复** | `host.ts currentTurnEvents` 找不到 turn/start 返回空（不再切片 0..整段历史）；authorizationFromExec 要求 `data.source.kind === 'user'`（source 缺失不再是用户授权）。测试：无 turn/start 的历史用户路径不授权；当前 turn 内 assistant/无 source 消息忽略、直接 user source 仍授权。 |
| B8 | **已修复** | `MediaService.#callCtx` 总是生成 deadline（`options.deadline ?? now + toolTimeoutMs`），所以 status/download/select/remove/smoke 等 settings remote 都经 Rust admin ctx deadline 得到有界等待。测试为既有 host-switch status/select 链路；worker 卡住场景由 supervisor/pull 的 deadline 测试覆盖。 |
| B9 | **已修复（明确不支持）** | worker maintenance `ConsistencyRepair` 不再返回 `ok:true repaired:0`；改为 `MEDIA_NOT_IMPLEMENTED`。`tests/media_maintenance.rs` 断言该错误码。 |
| B10 | **已修复** | 任务经验 outcome 判定改为精确 stopReason 集合（complete/completed/success/succeeded/end_turn/end-turn，trim+lowercase），不再子串正则；memory-host-switch 断言 completed=success、incomplete/unsuccessful=negative_candidate。 |
| B11 | **已修复** | `media/sidecar.rs` 的 stdout/stderr reader 改为 `read_bounded`：增量读且缓冲永不超过 max_output，超限置 overflow 标志并停止读；主循环发现 overflow 立即 kill+wait 子进程并返回安全限制错误；结束时再次检查。单测验证大输出有界且置 overflow、正常输出不置。 |
| B12 | **已修复** | TS supervisor `armPendingTimers` 使用 `options.deadlineGraceMs ?? this.deadlineGraceMs`；request/pull 校验 deadlineGraceMs 为整数。测试：supervisor 默认 grace 5000ms、per-request grace 30ms + deadlineMs 40 对 silent worker 在 <1s 超时（旧实现需 5s）。 |
| S1 | **已修复** | 提取 `packages/media/src/adapters/worker-error-mapping.ts`（DEFAULT_DEADLINE_GRACE_MS、remapWorkerFailure、remainingDeadlineMs），`rust-media-module.ts` 与 `rust-media-administration.ts` 共享，不再两份复制。 |
| S2 | **未修复（judgement call）** | `memory/src/core-plugin.ts` 仍与 `index.ts` 重复部分 DSH_HOME/ledger 解析与 apply 接线；为控制本票改动面未重构。后续票：抽共享 helper 或明确 core-plugin 的独立入口契约。 |
| S3 | **未修复（judgement call）** | memory-core 里为保留无用符号的 `#[allow(dead_code)] fn _...` dummy 与部分 dead-code 警告仍在；不影响行为，但后续应清理并处理真正未用 import/函数。 |
| S4 | **已修复（大部分）** | `memory-admin.ts` 去掉 `reviewQueue === false ? undefined : undefined` 的无效 statuses 代码；`memory-lifecycle.ts` 去掉无作用 spread；`tools.ts` SEARCH_SUCCESS_SCHEMA 直接写正确 required 数组（去掉重复 status 与运行时打补丁）；`memory-tools.ts` correct/retract 去掉丢弃结果的 validateScopeArgument（schema 本无 scope）。 |
| S5 | **已修复** | 见 B3：overview 复用 resolveRange。 |
| S6 | **未修复（judgement call）** | owner-console actor/scope 裸字面量在多处重复；未抽 HostContextRuntime 工厂。后续维护性改进。 |
| S7 | **已修复** | 见 B1/H1/H4/B3/B9/B12 的断言补强（idle TTL 真实区分、provider invocation.modelInvocable、host status 真实缺省、overview 单边范围、一致性修复错误码、per-request grace）。 |

## 4. 未修复项汇总（blockers / 后续票）

**Spec 结构性 blocker（未修复）：**

1. **C-01**：记忆领域缺失（反思/世界模型/observations/pages/实体冲突/评测信用/推广/ACL/ops 控制面）；工具可见但固定 unsupported。需要明确修订 Spec 范围并由后续票补 Rust 实现；不能恢复旧 TS 双实现。**跟进**：反思 episode（显式、确定性本地综合）与 observations/pages 已迁入 Rust（见 [spec-67-followup-memory-derived.md](./spec-67-followup-memory-derived.md)），其余仍缺失。
2. **H-01 / H-02**：媒体真实推理运行时（whisper.cpp/sherpa-onnx/ONNX、GPU 监督的真实适配）与 `MediaAdministration.index/analyze/music/inspectDelivery` 未迁入；audio/inspect audio、完整 consistency repair 不可用，`maintenance` 部分动作显式不支持。
3. **H-03**：默认 `MemoryModels` 抽取/embedding/rerank 编排、捕获/巩固/反思后台生产入队缺失。
4. **H-05**：342 条旧测试未逐条等价迁移；媒体旧黄金、旧工具富输出/旧设置页差异未做；冻结记忆 golden 只覆盖部分召回/检索。
5. **H-06**：Linux/macOS/arm64、Node 22.18、代码签名/公证、真实 CI 未运行；只有 win32-x64 本机证据。
6. **H-07**：没有迁移前同机基线，无法证明“不回退”；真实 DSH 只完成过最小 headless 链路（本轮未重跑）。
7. **M-01 / L-01**：任务经验分类/lineage 仍在 TS；新增错误码/输出形状是契约范围变化，需产品确认。
8. **H-04 剩余**：默认没有 operator 用户同意/license 策略实现，派生帧默认不上传；需宿主接入策略后重跑真实 DSH 图像链路。安全上已从“隐含允许”改为“显式允许（fail-closed）”。

**维护性 judgement call（后续票，不阻塞正确性）：** S2（core-plugin/index 接线重复）、S3（Rust dead-code dummy）、S6（actor/scope 字面量重复）。

## 5. 行为变化（需要调用方/验收知悉）

- 未配置 `MediaRuntimeOptions.outboundPolicy` 的宿主：`media_inspect` 帧上传由“模型支持 image 且附件服务存在就上传”变为“默认不上传，`imageDelivery:'text_degraded'`”。这是 H-04 的有意安全修复；宿主需提供返回 `allowed:true` 的操作者策略才会得到 `images`。
- 技能 outbox publication 新增必填 `modelInvocable` 字段；旧持久化 payload 缺该字段时 host 视图按 false 处理（Rust `#[serde(default)]` 兼容旧 outbox 行）。技能不再因宿主硬编码而自动可被模型调用。
- `MemoryIngestRequest` 只接受 `action:'envelope'`；`action:'turn'` 现在返回 `MEMORY_INVALID_INPUT`（稳定拒绝），没有潜伏的 Unsupported 分支。
- 记忆 `status()` 中未由 Rust 报告的统计为 `null` + degraded 原因；旧设置 UI 读取这些字段时会显示空/0 的 fallback，但适配器不再提供假数字。需要完整 UI 时由后续票在 Rust 报表中补真实字段。
- 显式提供 sqlite-vec 路径但加载/版本校验失败时，memory ledger `open` 现在失败（以前静默 lexical-only）；未提供扩展时仍可打开但 status.degraded 明确 `sqlite-vec-unavailable`。
- worker 的 `ConsistencyRepair`、未迁移的 memory legacy 视图显式报不支持；`status` 诊断 JSON 增加 retained/cached 字段（附加字段，不破坏已有字段）。

## 6. 实际验证（本分支最终复跑）

> 以下为 `review-fixes` 最终提交前的实际复跑（集成分支 b8d4499 已合入，无冲突、无额外提交）。

- 环境：Windows win32-x64，Niubash；Node v26.14.0；pnpm 12.25.1；rustc/cargo 1.100.1；`CARGO_BUILD_JOBS=2`；离线依赖 store `C:/Users/ellio/.dsh/pnpm-store/v11`（frozen install，lockfile 未改）。
- 合并：`git merge integration/spec-67-rust-core` → `Already up to date.`（集成分支 tip 仍为 b8d4499）。
- `pnpm typecheck`：exit 0（contracts/root/memory/media 全通过）。
- `pnpm test`：exit 0；Node 输出条目 contracts 11（= 8 条具名测试 + 3 个 `test/types/*.ts` 编译探针）、architecture 11、memory 21、media 39，全部 pass、0 fail。JS 具名测试合计 **79**（8+11+21+39），Node 报告条目合计 82。
- `CARGO_BUILD_JOBS=2 pnpm test:cargo`：exit 0；25 个 test-result 总计 **107 passed / 0 failed**（contracts 6、memory-core 39、media-worker 62；其中新增：技能 outbox gate 断言、M-04 扩展加载、B1 TTL、B5 重启哈希、B2 prune 单测、B6 redirect、B9 repair 错误码、B11 sidecar 有界读等）。
- 上述为最终提交前的实际复跑；未运行真实 DSH clean-profile、`pnpm build` 发布产物冒烟、签名、跨平台/Node 22.18 或真实 UI 验收（见 §4 未修复项）。

## 7. 限制

- 未改动源 checkout/集成分支、未 push、未关闭/修改 issue。
- 审查报告在仓库外，本文件是其处置的仓库内记录；结构性缺口的存在不等于已修复。
- 本文件引用的行号/测试数为整理时点，如与后续提交有差异以代码为准。
