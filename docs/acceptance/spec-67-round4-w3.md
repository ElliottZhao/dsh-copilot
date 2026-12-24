# Spec #67 最终清零轮（Round 4）— W3 媒体分析器与运行时完整化（#106）

- 日期：2026-12-25（Asia/Shanghai）。
- 分支：`r4-w3-media`（首轮实现，已并入 integration）→ review-fix 分支 `r4-w3-review-fixes`（worktree `.agents/worktrees/r4-w3-review-fixes`，基线 = `integration/spec-67-rust-core` @ `af10bc7`）。首轮 worktree `.agents/worktrees/r4-w3-media` 基线 `adf8ce9`。
- 提交：`e04898a`（R3-S03 + handshake flake）、`deb8c55`（W3 实现与测试）、`f2ef871`（merge `integration/spec-67-rust-core` @ `366f7d9`，解 `tests/media_domain.rs` 冲突）、`0e635a8`（merge 后契约 golden/round4 断言对齐修复）、本文件提交。
- 结论：Issue #106 的 D1–D4 全部在本分支落地并有真实测试；无 deferred/follow-up/partial。D4 采用 lead 明确确认的验收口径：**显式 `host.infer` 生产端口是 tags/embedding/speakers/diarization 的验收路径**，本轮不做本地 ONNX/sherpa/GPU/VRAM 适配器；真实 provider 验证归 W5。未配置时四个分析器均诚实失败（`MEDIA_NOT_INSTALLED`，不建证据）。外部阻塞=0。

## 1. D1 — 媒体分析器与运行时完整化

### 1.1 speakers/diarization 经 `host.infer` 生产路径（`Complete` 操作）
- 新增 `src/media/admin/speakers.rs`：严格校验 host 输出（`analyzer{id,version,model}` 有界、≤5000 段、区间必须在请求/analyzed 范围内、speakerId 非空 ≤128、confidence ∈[0,1]、basis ∈ observed|inferred、`costUsd` 有界）；原始 cluster id 按首次出现规范化为匿名 `SPEAKER_NN`；实现旧 TS `time_overlap_v1` 对齐数学（默认 `minConfidence=0.25`、`minOverlapMs=100`；单个/冲突/未归属，不猜测）。
- 新增 `run_diarization_task`（`analyze.rs`）并接通 `MediaAdministration.analyze` 的 `target: speakers` 与 `diarization`（同一执行器/缓存键）：输入 `{task:"media_diarization",schemaVersion:1,mediaId,contentHash,hostPath,streamIndex,range}`，`operation: complete`，timeout 180000ms；产出不可变 `modality=speaker/kind=speaker_turn` 证据（匿名 payload、confidenceProvided、basisNote）、`modality=alignment/kind=speaker_alignment` 时间重叠对齐证据（derivedFrom=transcript+turn ids）、`modality=speaker` `analyzed` coverage、`media_analysis_runs`（balanced/completed/evidence_count）、task `queued→analyzing→commit→complete`/failed/cancelled；支持 rerun/resume/cancel、完成 run 复用（不重复写证据、不再调 host）；无端口/未协商 complete → `MEDIA_NOT_INSTALLED`，任务 failed + 诊断码，0 证据。
- 能力协商：`SUPPORTED_CAPABILITIES` 与 TS `MEDIA_WORKER_CAPABILITIES` 新增 `host-infer.complete`；supervisor 仅在 `operations` 显式包含 `complete` 时宣告该能力（`operations` 省略 = classify + embed，不含 complete；S-R4-14）；worker `InferChannel` 只在协商成功后支持 `HostInferOperation::Complete`。runtime status 如实反映：`detail.diarization.configured/route=host-infer/analyzerId=host-infer-diarization`、`detail.capabilities.speakerDiarization`；未协商时 `configured=false`/`speakerDiarization=false`。
- 与既有 tags/light/speech 统一：分析期间不持 SQLite 连接；`active_analyses` 跨请求 `analyze action:cancel` 通过任务自有 `CancelSignal` + 请求 signal 组合中断 host 推理并发送 `inferCancel`；取消后不提交半成品；`analyze_admin_with_progress` 发出统一 `AnalysisProgress { taskId, kind:"speaker_diarization", status, progress, stage }` 阶段事件（由 server 的 job event credit 通道输出）。
- 测试：`media_round4.rs::diarization_executes_through_host_complete_writes_turns_alignment_coverage_run_and_task`、`::diarization_rejects_invalid_host_output_and_host_failures_without_fake_evidence`、`::diarization_progress_cancel_and_resume_share_the_tag_lifecycle`；`media_rpc.rs::host_infer_complete_capability_drives_diarization_through_the_real_worker`（真实 worker 进程 + host complete 帧，`parentRequestId` 校验，read 回 SPEAKER_01/02，别名 diarization 复用）；TS `host-infer.test.mjs` 新增 real-worker diarization 用例；既有未配置期望更新为 `MEDIA_NOT_INSTALLED`。

### 1.2 tags/embedding 的真实 provider 生产路径（不是 fake 专用）
- 生产端口仍是 `packages/contracts/src/ports.ts` 的显式 `HostInfer`：`MediaRuntimeOptions.hostInfer → MediaWorkerSupervisorOptions.hostInfer → supervisor hello capability + inferReq 路由 → worker InferChannel`。本轮补齐 `host-infer.complete` 并让 tags(`classify`)、embedding(`embed`)、speakers/diarization(`complete`) 全部经该端口运行；未配置诚实 `MEDIA_NOT_INSTALLED`/`ok:false`/lexical 降级。
- 按 lead 裁定：仓库不内置模型厂商/凭据/网络实现；W5 用真实 provider（本机 Magpie/host 提供器）验证。`semanticSearchAvailable/tagAvailable` 仍只按协商 capability 如实报告。

### 1.3 TTL/retention、分层缓存、丢失帧恢复、清理调度
- 迁移 v8（`media_analyzer_identities`）：`CURRENT_SCHEMA_VERSION=8`，相关 schema 断言（Rust/TS）同步 8；migration 原子性与 v6→v8 升级测试通过。
- `MediaCoreConfig` 新增 `retention_ttl_ms`（默认 30 天，0 关闭）/`maintenance_interval_ms`（默认 1 小时，0 关闭）/`maintenance_batch_size`（默认 100），由 worker 读 `DSH_MEDIA_RETENTION_TTL_MS`/`DSH_MEDIA_MAINTENANCE_INTERVAL_MS`/`DSH_MEDIA_MAINTENANCE_BATCH_SIZE`；TS 插件入口从 `MediaConfig` 解析后的 `retentionTtlMs/maintenanceIntervalMs/maintenanceBatchSize` 传入 worker。
- TTL：`media_assets.updated_at` 作为 idle anchor；成功的 overview/read/inspect 等使用刷新 anchor（legacy `touchMedia`）；`media.admin.maintain run-maintenance` 与 `maintenance action:dry-run` 执行 dry-run/真实 sweep：刷新来源状态、对 `now-updated_at >= ttl` 的资产以 `trigger:ttl` 走幂等事务级联删除（evidence/coverage/requests/tasks/indexes/recon/tombstone/audit），**绝不删除原文件**；report 保留 `counts/removed` 并新增 `runId/trigger/outcome/dryRun/ttlMs/scannedAssets/expiredAssetIds/purged/failed/sourceChanges`。
- worker 内调度：`run_stdio` 启动 worker 自有维护线程（每 `maintenance_interval_ms` 调 `run_scheduled_maintenance()`，连接结束/EOF 置 stop 标志退出；interval=0 不启动），不再需要 TS 定时器；`maintenance_last` 记录最后一次报告。
- 分层缓存：帧缓存改为 per-asset 目录 `<artifact_dir>/<mediaId>/<artifactId>.jpg`（原 flat 路径更新为 helper `media_cache_dir/frame_cache_path`）；consistency 递归扫描相对 key `<mediaId>/<fileName>`（跳过 `tmp-*` 工作目录），孤儿清理/缺失检测/repair 按该 key。`delete_media` 级联删除真实 per-asset 帧目录，audit `cache_removed_files/bytes` 为真实计数（删除失败 outcome=partial + `MEDIA_WRITE_FAILED`）；重复 delete 幂等不写新 audit。
- 丢失帧恢复：`inspect` 发现 `media_inspect_frames` 行的文件缺失/不可用时，删除该 `request_key` 的过期缓存映射与旧残留帧文件后重新抽取、写新文件与新映射（不累积重复行）；恢复后 consistency `healthy=true`、`cache.missingFiles=0/orphanFiles=0`，后续调用 `reused=true`。
- 测试：`media_round4_retention.rs` 4 条（TTL dry-run→ttl purge + anchor touch；scheduled sweep；missing frame 恢复 + consistency；delete cache cascade+audit 幂等）；既有 `media_domain.rs` 帧路径断言更新为分层路径并通过。

### 1.4 embedding 512 docs/256KiB 与查询缓存
- `host_embedding.rs` 新增 `embedding_batches`（贪心按输入顺序分批，同时满足 ≤512 docs 与 ≤256KiB 序列化请求体积；单文档单独超限 → `MEDIA_BUDGET_EXCEEDED`，不截断）与 `request_host_embedding_batched`（逐批调用、批间取消检查、各批必须返回同一 `embedding_key`/dimension，否则整次 `MEDIA_ANALYSIS_FAILED`、不写任何派生行）。`media.admin.index` embedding rebuild 改用分批 helper（不再在 >512 时直接拒绝）。
- 查询缓存：`MediaCore.query_embedding_cache`（有界 LRU 64，key=`mediaId + 当前 embedding index identity + query`）；`search_with_host_embedding` 命中缓存时不再调 host `embed`，返回向量与语义结果一致；rebuild 导致 index identity/`embedding_key` 变化时 key 自然失效并重新生成；lazy miss 时写缓存。
- 测试：`media_round4_embedding.rs` 3 条（520 docs → 512+8 批、所有请求 ≤256KiB 且每文档恰一向量；40×8000 字符 → 因字节预算拆 2 批且 <512；hybrid 查询缓存命中/异 query miss/**identity 变化后失效**，全过程验证 effectiveMode=hybrid/semanticCandidates）。

### 1.5 admin analyze retryable 幂等去重
- `analyze_admin_with_progress_and_key`（server 传 `req.idempotency_key`）：同一 host idempotency key 映射到 `media_tasks.idempotency_key = "analyze:<key>"` 的唯一 task。已完成 → 回放该任务不再推理；failed/cancelled → 原地重置重试同一 task（不再新建行、不重复证据）；queued/analyzing → 返回当前任务；同一 key 用于不同 target/media → `MEDIA_INVALID_INPUT`；并发插入冲突回退到既有 task。无 key 的旧调用行为不变（每请求新 tsk）。
- 测试：`media_round4.rs::admin_analyze_idempotency_key_dedupes_retryable_failures_to_one_task`（首次 retryable fail→同 task 原地重试成功→重放不调 host→不同 key 新 task 复用 run→key 绑定请求校验）；`media_rpc.rs::real_worker_idempotent_analyze_retry_reuses_the_same_task_row`（真实 worker：supervisor 式新 wire id + 同 idempotencyKey 重试，1 个 task row、2 个 evidence、complete）。

### 1.6 tag identity 持久化 / provider 切换检测
- 首个成功 host 输出后，将 `(analyzer_id, analyzer_version, analyzer_model)` 按 kind（`tag`/`diarization`）写入 `media_analyzer_identities`；后续（含 worker/core 重启）先用持久化 identity 计算 cache run_id 做零调用 warm reuse（移除了仅内存 memo）。
- 当 host 端口被实际调用（新 range/缓存 miss）且返回的 identity 与持久化不同：检测为 provider/model 切换 → 更新持久化 identity、`MediaAnalysisAdminResult.message` 提示 `host analyzer identity changed; new evidence committed under the new identity`，原 identity 的 completed run 不再被复用（新 identity 下新建 run/证据；旧证据/run 保留为不可变历史审计）。
- 语义限制（如实记录）：为保留跨重启零调用 warm reuse，已持久化 identity 对应的完成 run 在 host 未被调用前继续命中；运行时 provider 切到不同模型后，切换会在下一次真实 host 推理时被发现并切换缓存空间。
- 测试：`media_round4.rs::tag_identity_persists_across_worker_restarts_and_detects_a_provider_switch`（重启后 0 次 host 调用复用；切换后缓存 miss 调用发现 identity change；原 range 按新 identity 重新推理建 run；再次命中新 identity；旧 run 仍在）；`diarization_progress_cancel_and_resume...` 断言 diarization identity 持久化行。

## 2. D2 — R3-S03 硬化：`inferReq.parentRequestId`

- Rust 协议 `InferReq` 新增必填 `parent_request_id: ReqId`（camelCase `parentRequestId`），golden `tests/golden-v1.json` 的 `inferReq` 帧重建（15 帧不变，canonical CBOR hex 双端逐字节相等）；TS `InferReqMessage.parentRequestId` 运行时校验必填/非负整数（缺失/字符串/多余字段 fail-closed）。
- worker server 为每个 per-request handler 线程进入 `enter_parent_request(req.id)` scope（thread-local）；`InferChannel::infer` 打上该 parent id，无活动请求时 `MEDIA_INTERNAL_ERROR`。
- TS supervisor `handleInferRequest` 不再读取/信任 frame 内 `ctx.requestId` 做绑定：直接用 `this.pending.get(message.parentRequestId)` 取本端 pending request 快照的 hostCtx（actor/purpose/requestId/deadline），未知/非 request parent id → `FORBIDDEN` 且不调端口；伪造 actor/purpose/deadline 无效。
- 测试：Rust `golden.rs`（golden 帧）+ `media_rpc.rs` 新增各 host infer 断言 `parent_request_id` 等于真实 wire req id（tags=3、rebuild=5、query=6、diarization=3、retry 重试=3）+ `host_infer_cancellation...`；TS `media-worker-protocol.test.mjs`（golden + 缺失/非数字 parentRequestId + 畸形）；fake worker `host-infer-tamper`（真实 parent id + 伪造 ctx）/`host-infer-unknown`（ctx.requestId 恰为在途 host requestId，但 parentRequestId=999999 → FORBIDDEN，旧按 requestId 绑定会放过）测试通过。

## 3. D3 — media handshake `garbage-stdout` 偶发 timeout flake 根因与修复

- 根因：`packages/media/test/media-worker-supervisor.test.mjs` 的 `fakeWorker` 默认 `handshakeTimeoutMs: 1000`，但 fake worker 是 Node ESM 进程（node.exe 启动 + 加载 `dist/.../protocol.js`）。本机探针实测单次 spawn 到 reject 已需 622–753ms（固定在 600–750ms），并发构建/测试负载下会 >1s：1000ms 定时器先触发 → `DEADLINE_EXCEEDED`，而用例期望的是 fixture 发出的 `PROTOCOL_MISMATCH`（`garbage-stdout` 为其一）。不是协议/杀进程逻辑竞态。
- 修复：`fakeWorker` 默认 `handshakeTimeoutMs: 10_000`（仅 `hang-handshake` 显式用 100ms，超时逻辑不变）；`host-infer.test.mjs` 的 fake host-infer worker 同步改 10_000；新增 fake mode `slow-start`（延迟 1200ms 才 ready）回归：10s 预算下能成功 ready+ping；同一 garbage-stdout 用 10ms 预算仍确定性得到 `DEADLINE_EXCEEDED`（旧 flake 形状的确定性复现）。
- 证据：修复前单跑 `--test-name-pattern='handshake negotiation fails closed'` 8/8 通过但每次耗时 5.25–5.70s（8 个 case 各 ~600-750ms spawn）；探针逐 case 600-750ms；修复后 handshake 相关 4 用例通过（含 slow-start 2.04s）。

## 4. D4 — ONNX/sherpa/GPU/VRAM 适配器口径（lead 确认）

- lead 明确回复：按计划 §3 W3 第 5 条，以**显式 `host.infer` 生产端口**为验收路径（tags/embedding/speakers/diarization 全部经 hostInfer，未配置诚实失败）；本轮不做本地 ONNX/sherpa/GPU/VRAM 适配器；真实 provider（Magpie 或 host 提供器）验证由 W5 负责，最终验收会记录该口径。
- 因此 D4 的「host.infer 只 fake 验证 / 无真实 provider 网络链路」的模型真实性验收转移到 W5 的真实 provider 验证；本分支保证生产路径可用、未配置不伪造成功、状态如实。外部阻塞=0。

## 5. 验证记录（worktree `r4-w3-media`，合并 integration @ `366f7d9` 后）

环境：Windows win32-x64 / Niubash；Node v26.14.0；pnpm 12.25.1；cargo/rustc 1.100.1；`CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432`。

| 命令 | 结果 |
| --- | --- |
| `pnpm install --frozen-lockfile --offline --store-dir C:/Users/ellio/.dsh/pnpm-store/v11` | exit 0；lockfile 未改 |
| `pnpm typecheck` | exit 0（contracts build+typecheck、root tsc、memory、media） |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` | exit 0；contracts **16**、architecture-boundaries **16**、memory **46**、media **64** → **142 passed / 0 failed** |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` | 结果见下方「cargo 全量」 |

目标测试（合并前后均通过）：
- `cargo test --test media_round4` → 5 passed；`--test media_round4_embedding` → 3 passed；`--test media_round4_retention` → 4 passed；`--test media_rpc` → 11 passed；`--test media_domain` → 8 passed；`--test media_admin_domain` → 13 passed。
- `node --test packages/media/test/host-infer.test.mjs packages/media/test/rust-media-administration.test.mjs packages/media/test/media-worker-protocol.test.mjs` → 14 passed / 0 failed（host-infer 7、protocol 4、rust-media-administration 3）。

### 合并与冲突
- `git merge integration/spec-67-rust-core` @ `366f7d9` → 冲突仅 `crates/dsh-copilot-media-worker/tests/media_domain.rs`（保留 v8 断言 + legacy evidence 断言）→ merge commit `f2ef871`。
- merge 自动结果丢失了 integration 的 3 处 contracts 断言并重复了 golden enumValues 键（导致 contracts schema/round4 golden 失败）；`0e635a8` 恢复 `packages/contracts/golden/v1.json` 与 `crates/dsh-copilot-contracts/tests/round4_golden.rs` 为 integration 版本后 contracts 测试全部通过。**`0e635a8` 需要 lead 一并合入/同步**（`f2ef871` 已并入 integration `96d92ba`，但 `0e635a8` 在其后）。

### cargo 全量
`CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` → **exit 0**；47 个 `test result` 块合计 **226 passed / 0 failed / 0 ignored**（contracts、memory-core、media-worker 全部通过；media-worker 侧含 `media_round4.rs` 5、`media_round4_embedding.rs` 3、`media_round4_retention.rs` 4、`media_rpc.rs` 11 等；memory/contracts 计数已含合并入 integration 的 W1/W4/W8 测试）。日志 `/tmp/w3-cargo2.log`（临时）。

## 6. 契约/类型变更清单（供 lead/W4 核对）

- **未新增/修改任何 contracts 导出 DTO、enumValues 或 action 字段**（`crates/dsh-copilot-contracts/src/*.rs`、`packages/contracts/src/{media,memory*}.ts` 无我方改动）。合并冲突修复只把 `packages/contracts/golden/v1.json` 与 `crates/dsh-copilot-contracts/tests/round4_golden.rs` 恢复到 integration 版本。
- `packages/contracts/src/worker.ts`：常量数组 `MEDIA_WORKER_CAPABILITIES` 新增 `'host-infer.complete'`（能力名单，不是导出 DTO/枚举；worker wire golden 在 `crates/dsh-copilot-media-worker/tests/golden-v1.json`）。
- `packages/media/src/infrastructure/media-worker/protocol.ts`：`InferReqMessage` 新增 `parentRequestId: number`（worker wire 协议，非 contracts 包；golden `inferReq` hex 已重建）。
- Rust 媒体 worker 内部：`MediaCoreConfig` 新增 3 个 retention/maintenance 配置字段；迁移 v8 新增表 `media_analyzer_identities`；`CURRENT_SCHEMA_VERSION=8`（相关测试断言 7→8）。
- `MediaRuntimeStatus.detail` 为 JsonValue：`detail.diarization.configured/analyzerId/analyzerVersion/route/note` 与 `detail.capabilities.speakerDiarization` 新增/更新（非顶层契约字段，JSON detail 自由形状）。

## 7. 仍需要 lead/用户裁决
- 无新增用户裁决项；D4 验收口径按 lead 已确认记录（真实 provider 验证由 W5 执行）。
- 首轮 W3 commits（`e04898a`..`320c874`）已全部在 integration（lead 合并；`0e635a8`/`4f322fe`/`320c874` 已随 480e4fc 合入）。review-fix 提交见分支 `r4-w3-review-fixes`。

## 8. Standards 审查修复（Round 4 review-fixes）

- 分支：`r4-w3-review-fixes`（worktree `.agents/worktrees/r4-w3-review-fixes`，基线 = 最新 `integration/spec-67-rust-core` @ `af10bc7`，已包含 W3 `320c874` 及后续 integration 合入）。
- 处置：1 High + 3 Medium（含 Low）全部 fixed，无 deferred。

### S-R4-01（High）media.admin.maintain Delete/Purge 路径遍历/任意目录递归删除
- 根因：`delete_media_with_trigger` 直接用未校验的 `media_id` 做 `artifact_dir.join(media_id)` 并 `remove_dir_all`，资产不存在分支也执行；`../..`、绝对路径、`..\`、`C:` 可逃出 artifact_dir。
- 修复（Rust `media/mod.rs`，纵深防御）：
  - 新增 `is_safe_cache_segment(media_id)`：非空且 ≤128 字节，拒绝 `.`/`..`、`/` `\` `:`、控制字符、Windows 尾部 `.`/空格，并要求 `Path::components()` 恰为单个 `Normal` 组件；`validate_media_id` 全局使用该检查（read/overview/inspect/open/search/maintain 等入口一致拒 path traversal）。
  - `delete_media_with_trigger` 入口先 `validate_media_id`（不合法 → `MEDIA_INVALID_INPUT`，在任何 DB/文件操作前返回）；缓存目录一律经 `safe_media_cache_dir(artifact_dir, media_id)` 解析：必须为 canonical artifact 根的直接子目录，若已存在则 canonicalize 后必须仍是根的 direct child（symlink/junction 逃逸返回 None 不删）。
  - `remove_media_cache_dir(artifact_dir, dir)` 再做一次 canonical root/parent 校验（防御内部误用）；not-found 幂等重复只在安全解析成功时清理 `<artifact_dir>/<已校验 id>` 残留，不写新 audit；真实资产删除仍走原事务级联 + 真实 cache 计数审计。
  - 新增安全测试（`tests/media_round4_retention.rs`）：`maintenance_delete_rejects_path_traversal_ids_without_touching_files_outside_the_artifact_root`（Delete/Purge/delete_media 对 `../outside`、`..`、`.`、`med_x/../../outside`、`..\outside`、绝对路径、`sub/child`、`C:evil`、`med_trailing.` 均 `MEDIA_INVALID_INPUT`，artifact_dir 外 sentinel 文件及合法资产不受影响）；`delete_media_only_cleans_cache_directly_beneath_the_artifact_root`（安全不存在 id 的残留清理仍工作；artifact 根内指向外部的 symlink 不被跟随/删除；外部文件保留）。

### S-R4-11（Medium）supervisor FORBIDDEN 路径泄漏 pendingInfers 槽位与 timer
- 根因：`handleInferRequest` 先 `pendingInfers.set(id, entry)` + `setTimeout`，再按 `parentRequestId` 校验 host 快照；FORBIDDEN 直接 return 未清理，重复伪造可占满 16 槽/泄漏计时器并在到期后重复 `DEADLINE_EXCEEDED`。
- 修复（`packages/media/src/infrastructure/media-worker/supervisor.ts`）：把 parent 绑定解析与 `hostCtx === undefined → writeInferFail(FORBIDDEN); return` 移到任何 pending entry/AbortController/timer 分配之前；重复 id 与容量检查仍在最前；被拒的伪造帧不占槽位、不建计时器。
- 测试（`packages/media/test/host-infer.test.mjs`）：新增 fake 模式 `host-infer-unknown-burst`，连续 16 个伪造 parentRequestId 帧（distinct ids、伪造 ctx、短 50ms worker-claim timeout）全部 `FORBIDDEN` 且不达端口；第 17 个有效 parent 的推理仍成功（`infer.output.ok`），等待 150ms 后 worker 仍 `ready`、状态健康。

### S-R4-13（Medium）supervisor 推理计时器用 worker 帧 timeout/deadline 而非 hostCtx.deadline
- 修复：`inferBudgetMs(message, hostCtx)` — host 快照带 `deadline` 时以 `Date.parse(hostCtx.deadline) - Date.now()` 为计时预算（clamp 0..MAX_HOST_INFER_TIMEOUT_MS），忽略 worker 帧 claims；仅在 host 未给 deadline 时才回退为 worker 声明的有界超时（保留 worker 自报 180s diarization 等场景的既有行为）。supervisor timer 触发 `finishInferFailure(DEADLINE_EXCEEDED)` 并 abort `AbortSignal`。
- 测试（`host-infer.test.mjs`）：新增 fake 模式 `host-infer-slow-claim`（worker 帧 claims 60s，host `CallCtx.deadline = now+120ms`，端口返回永不 resolve 的 promise 并监听 abort）→ 请求在 <1500ms 内以 `result.fail.code === 'DEADLINE_EXCEEDED'` 结束，端口收到 host deadline，abort 被触发；旧实现会 60s 才超时（测试以 race 1.5s 失败）。

### S-R4-14（LOW）hostInfer operations 缺省语义文档与代码不一致
- 统一为旧文档语义：`operations` 省略 = 仅 `classify + embed`；`complete`（匿名 speaker diarization）为显式 opt-in，只有 `operations` 明确包含 `'complete'` 时才宣告 `host-infer.complete`。更新 supervisor 类型注释、`packages/media/src/index.ts` hostInfer 注释、`docs/architecture/media-worker-protocol.md` §11 能力协商；修正 `docs/acceptance/spec-67-round4-w3.md` §1.1 描述。历史 `spec-67-followup-g3-media-host-infer.md` 的「省略 = classify + embed」保持正确。
- 测试（`host-infer.test.mjs`）：默认 hostInfer（无 operations）下断言 `detail.diarization.configured === false` / `capabilities.speakerDiarization === false`，且 `analyze target:speakers` 拒 `MEDIA_NOT_INSTALLED`；diarization 专用用例改为显式 `operations: ['complete']`，断言 `configured === true` + `speakerDiarization === true` + 真实 complete 推理；`['classify']` 用例继续断言 semantic/diarization 均 false。

### Review-fix 验证
- `cargo test --test media_round4_retention` → **6 passed**（原 4 + 安全 2）；`node --test packages/media/test/host-infer.test.mjs` → **9 passed**（原 7 + S-R4-11/13 2 条，且默认/diarization 用例按 opt-in 语义更新）。
- 其余相关命令在最终提交前全量复跑（typecheck/test/test:cargo）；结果见交付报告。

