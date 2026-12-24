# Spec #67 补齐轮 2：MediaAdministration.analyze speech 真实执行、跨请求取消/进度、推理期不持 SQLite 锁（H-02 / H-01）

- Issue：#85（完成时未关闭、未改标签）
- 分支：`g2-media-speech-admin`；worktree：`.agents/worktrees/g2-media-speech-admin`
- 基线：`integration/spec-67-rust-core` tip `326b9dc`；最终合并提交见分支 HEAD（本文件提交后由 lead 合并）
- 结论：**speech target 已通过 worker 内配置的 speech adapter 真实执行，并与 inspect audio 共享不可变 transcript run 与 completed-run 复用；light 与 speech 的 admin cancel 均可跨请求取消正在运行的子进程；Whisper/结构推理期间不再持有 `MediaCore` SQLite 连接锁；宿主带 `jobId`+信用时通过既有 job event 通道发送真实阶段进度。speakers/tags/diarization 仍显式 `MEDIA_NOT_IMPLEMENTED`，未伪造成功。**

## 1. 已交付的真实能力

### 1.1 `analyze target:speech` 真实转写与证据

- `crates/dsh-copilot-media-worker/src/media/admin/analyze.rs` 的 `run_speech_task` 使用 `MediaCore.speech`（生产为 `MediaCoreConfig::new` 从宿主环境/已选 pinned runtime 构造的 `WhisperCppTranscriber`，测试可注入确定性 `SpeechTranscriber` 端口）。客户端不能传路径/命令/模型。
- 可选窗口：`analyze.input = { range: { startMs, endMs } }`（半开区间，必须在媒体时长内）；缺省为全媒体。范围非法返回 `MEDIA_INVALID_INPUT`，不创建任务。
- 成功时在短事务内追加不可变 `media_evidence`（modality `speech`、kind `transcript`、区间、payload 文本/语言/analyzer/model、confidenceCalibrated=false）、`media_coverage`（analyzed speech，请求范围）与 `media_analysis_runs`（tier `balanced`、status `completed`、evidence_count）；并更新 `media_tasks`。`media_read modalities:['speech']` 可读同一证据。
- 与 `media.inspect audio` **共享同一缓存身份**：`schemaVersion + mediaId + contentHash + streamId + range + analyzerId/version + model + language` 的 hash 生成 `run_id`。同参数 rerun 或先 inspect 后 admin analyze（及反向）会复用已完成 run 的证据，不再次调用模型、不重复追加证据。并发相同请求在提交阶段重新检查已提交 run，后到者复用，不双写。
- `media_tasks(kind=speech_analysis)` 生命周期按既有 v7 schema 落库：`queued` → `analyzing`（即契约语中的 running）→ `complete`（completed）/ `failed` / `cancelled`。`analyzing` 期间 `progress` 在阶段边界更新（0.05、0.9、1.0）。未 bump schema（仍为 v7），未新增迁移。
- rerun：每次创建新的 task id（与原 light 行为一致），但同参数复用 completed run；resume：complete 幂等返回；failed/cancelled/queued（含崩溃遗留 analyzing）用同一 task id 重试，partial 也可重跑；同 task 正在运行再次 resume 返回 `MEDIA_BUSY`。
- 错误语义：未配置/未安装 speech adapter → `MEDIA_NOT_INSTALLED`；无音轨 → `MEDIA_UNAVAILABLE`；源不可用 → `MEDIA_SOURCE_NOT_FILE`；adapter 失败透传其稳定码（如 `MEDIA_ANALYSIS_FAILED`、`MEDIA_TIMEOUT`、`MEDIA_CANCELLED`）；错误同时把任务行置 `failed`/`cancelled` 并写 `diagnostic_code`，不写 transcript 证据。
- `speakers`/`tags`/`diarization` 的 rerun/resume 仍 `MEDIA_NOT_IMPLEMENTED`（不创建任务、不伪排队）；`cancel` 对任何 kind 的既有任务行生效。

### 1.2 跨请求取消（admin cancel 中断正在运行的 ffmpeg/whisper）

- `crates/dsh-copilot-contracts/src/core.rs`：`CancelSignal` 新增 runtime-only `CancelSignal::any_of([signals])`，观察任一父 signal；不序列化、不改 wire/golden/`CallCtx` 形状。
- `MediaCore` 新增 `active_analyses: Mutex<HashMap<task_id, CancelSignal>>` 共享取消登记，覆盖 light 与 speech 任务；运行入口把 `ctx.signal`（宿主请求 abort/deadline）与任务自有 signal 链接为组合 signal 传给 sidecar / whisper adapter，`RAII` guard 在退出时移除登记。
- 独立 `media.admin.analyze action:'cancel'` 请求先以短连接锁把非终态任务行置 `cancelled`+`MEDIA_CANCELLED`（保持既有终态幂等/终态 cancel no-op），释放连接锁后调用登记 signal；正在等待的 `run_sidecar`（ffprobe/ffmpeg silencedetect/shot-cut/frame 提取）与 `WhisperCppTranscriber::run_process`（ffmpeg 提音频 + whisper-cli）在轮询中读取 `ctx.call.is_cancelled()` 并 kill/wait 子进程，返回 `MEDIA_CANCELLED`。超时、输出上限、临时目录清理与脱敏约束沿用原有实现。
- 取消优先提交保护：light 与 speech 的提交事务都在写证据前重新读取任务行，若已被 cancel 置为 `cancelled` 则回滚并返回 `MEDIA_CANCELLED`；若提交先完成，cancel 看到终态后是 no-op。`mark_task_failed` 不会覆盖已终态行（不会把 cancelled 改成 failed）。
- 覆盖测试：阻塞型确定性 speech adapter 在推理中等待；主线程发独立 cancel 请求后，运行线程收到 `MEDIA_CANCELLED`、任务行保持 `cancelled`，再用同一 task id resume 成功。ffmpeg/whisper 子进程取消路径复用同一组合 signal 与既有 sidecar/whisper 取消逻辑（既有 `media_rpc_cancel_stops_inflight_ffmpeg...` 仍通过）。

### 1.3 真实阶段进度（既有 job event 通道，可选、无通道不发送）

- 领域层新增 `MediaCore::analyze_admin_with_progress(&input, &ctx, Option<&dyn Fn(AnalysisProgress)>)`；旧 `analyze_admin` 签名/行为保持。`AnalysisProgress { taskId, kind, status, progress, stage }`。只报告真实阶段边界：light `analyzing@0.05` → `probe@0.2` → `complete@1.0`（失败/取消发终态事件）；speech `analyzing@0.05` → `commit@0.9`（转写成功、提交前）→ `complete@1.0`（失败/取消发终态事件）。**不伪造模型内部百分比**。
- worker `server.rs`：当 `media.admin.analyze` 的 `req` 带宿主 `jobId` 时，为该 job 建立与 `stream` 同类的信用制 `JobState`，先回 `accepted`，再把进度作为既有 `event{taskId,kind,status,progress,stage}` 发送；只有在 job 存在 1 event+足够 bytes 信用时才发送（等待信用最多 250ms，避免无消费方宿主拖住同步 RPC）。无 `jobId` 或未授信时不发事件。仍然是单个同步 RPC，`finish_request` 保证唯一终态。
- TS 契约新增可选 `MediaAnalysisAdminOptions { onProgress?: (progress: MediaAnalysisProgress) => void }` 与 `MediaAnalysisProgress`；`MediaAdministration.analyze(input, ctx, options?)` 为兼容的可选第三参。`RustMediaAdministration.analyze` 仅在提供 `onProgress` 时生成 `jobId`、透传 `onEvent` 并校验事件形状后回调；其余情况路径不变。
- `MediaWorkerSupervisor` 的 job context 创建条件从“仅 `stream`”放宽为“任何带 `jobId` 的请求”，使非 `stream` 方法的 `accepted/event` 能按既有信用窗口被接收；协议/golden/methodPolicy 未变（仍 6 个 admin 方法、非幂等、要求 idempotencyKey）。
- 同步 RPC 限制仍在：没有后台队列/持久 worker 调度，进度只在调用方主动传 `jobId`/`onProgress` 时产生；Settings/service 当前未接 `onProgress` UI，后续调用方需自行 opt-in。

### 1.4 推理期不持 SQLite 连接锁

- `media/mod.rs::inspect` 在音频分支前 `drop(conn)`；`inspect_audio` 现在分三阶段：短锁查 completed run/读取源 locator → **无锁**调用 `speech.transcribe` → 重新短锁复检缓存并以短 `unchecked_transaction` 提交（证据/覆盖/run）。不可变证据只在提交事务写入；并发相同请求在提交前 recheck completed run 返回 reused，不重复写。
- admin speech 同样：短锁读 asset/stream/source、写任务状态 → 无锁 `speech.transcribe` → 短锁复检 completed run + 单事务写证据/覆盖/run/任务完成。`commit_speech_transcript` 接受调用方事务，`inspect_audio` 与 admin 共用。
- 测试用阻塞型 adapter 证明：转写被阻塞期间，另一线程的 `media.read` / `media.overview` 在 5 秒内成功返回并读到已提交的结构证据；释放后 inspect/admin analyze 均完成且 status=ok/complete。帧提取路径仍按原实现持锁执行（本轮只要求并交付 Whisper 推理不持锁）。

## 2. 改动文件

- Rust 契约：`crates/dsh-copilot-contracts/src/core.rs`（`CancelSignal::any_of` + 单测）。
- Rust media worker：`src/media/mod.rs`（speech 提交/复用 helper、`inspect_audio` 三阶段、`inspect` 释放/重新获取连接、`active_analyses` 字段、再导出 `AnalysisProgress`）；`src/media/admin/analyze.rs`（speech 真实执行/任务生命周期/取消登记/进度 sink）；`src/media/admin/mod.rs`；`src/media/types.rs`（`StoredStream: Clone`）；`src/server.rs`（analyze job 注册、Accepted、信用制进度事件）。
- Rust 测试：`crates/dsh-copilot-media-worker/tests/media_admin_domain.rs`（新增 4 条，更新原 analyze 测试的 speech/target 断言）；`tests/media_rpc.rs`（新增 1 条真实 worker 进度事件测试）。
- TS：`packages/contracts/src/media.ts`（可选 `MediaAnalysisAdminOptions`/`MediaAnalysisProgress`）；`packages/media/src/adapters/rust-media-administration.ts`；`packages/media/src/infrastructure/media-worker/supervisor.ts`；`packages/media/test/rust-media-administration.test.mjs`（真实 worker 的 speech 未配置 `MEDIA_NOT_INSTALLED`、speakers/tags/diarization `MEDIA_NOT_IMPLEMENTED`、可选 `onProgress` 阶段进度断言）。
- 文档：`docs/architecture/media-worker-protocol.md`、`docs/architecture/media-runtime-migration.md`、`docs/architecture/media-host-switch.md`、本文件。

## 3. 新增/更新的测试（名称）

Rust `media_admin_domain`（10 条，本轮 +4）：
- `analyze_admin_speech_transcribes_real_adapter_evidence_and_reuses_completed_run`（真实配置 adapter 的 transcript 证据/coverage/run/read、同参复用不调模型、resume 幂等、inspect 复用）
- `analyze_admin_speech_reports_unconfigured_no_audio_and_failure_without_fake_success`（`MEDIA_NOT_INSTALLED`/`MEDIA_UNAVAILABLE`/`MEDIA_ANALYSIS_FAILED` + 任务行 failed、无假证据）
- `analyze_admin_cancel_interrupts_an_inflight_speech_run_and_resume_reuses_the_task`（跨请求取消运行中 speech、取消标记、同 task id resume）
- `admin_speech_analysis_releases_the_sqlite_connection_during_inference`（阻塞推理期间 overview 可完成）
- `inspect_audio_releases_the_sqlite_connection_during_speech_inference`（阻塞推理期间 read 可完成）

Rust `media_rpc`（6 条，本轮 +1）：
- `media_admin_analyze_emits_credited_progress_events_when_the_host_supplies_a_job_id`（真实 worker：accepted → 信用制 event seq=1..N、真实 taskId/kind/progress、最终 complete@1.0）

Rust contracts 单测（+1）：`linked_cancel_signals_observe_any_cancelled_parent`。

TS 真实 worker（41 条，断言更新/新增在既有 `RustMediaAdministration exposes ...` 用例）：可选 `onProgress` 收到 `light_analysis` 阶段事件；speech 未配置 = `MEDIA_NOT_INSTALLED`；speakers/tags/diarization = `MEDIA_NOT_IMPLEMENTED`。

## 4. 实际运行的命令与计数

环境：win32-x64、Niubash；Node v26.14.0；pnpm 12.25.1；cargo/rustc 1.100.1；`CARGO_BUILD_JOBS=2`、`RUST_MIN_STACK=33554432`。全部在本 worktree 执行。

| 命令 | 结果 |
| --- | --- |
| `pnpm install --frozen-lockfile --offline --store-dir C:/Users/ellio/.dsh/pnpm-store/v11` | exit 0；lockfile 未改 |
| `pnpm typecheck` | exit 0（contracts build/typecheck、root、memory、media 全过） |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` | exit 0；Node 条目 contracts 11、architecture 11、memory 29、media 41，共 92（89 条具名 JS 测试 + 3 个类型探针），全 pass / 0 fail |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` | exit 0；30 个 test-result 块合计 **137 passed / 0 failed / 0 ignored**：contracts 7、memory-core 54、media-worker 76（其中 `media_admin_domain` 10、`media_rpc` 6） |
| `pnpm --filter dsh-copilot-media test`（单独复跑） | exit 0；41 passed / 0 failed（构建真实 release worker 二进制后运行） |
| 定向 Rust：`cargo test --test media_admin_domain analyze_admin -- --test-threads=1` | exit 0；4 passed |
| 定向 Rust：`cargo test --test media_admin_domain releases_the_sqlite -- --test-threads=1` | exit 0；2 passed |


**合并最新 integration tip 后的复验记录**：
- 合入 `cc3e7f6`（含 g2-memory-eval-verify、g2-media-operator-policy）后：`pnpm typecheck` exit 0；`pnpm test` exit 0：contracts 11、architecture 11、memory 31、media 50 = 103 条目；`pnpm test:cargo` exit 0：32 个 test-result 块，144 passed / 0 failed：contracts 7、memory-core 61、media-worker 76。合并提交 `21e27f1`。
- 再次合入 `5de0afa`（含 g2-acl-hooks）后（分支代码/合并 HEAD `1e39378`）：`pnpm install --frozen-lockfile --offline --store-dir C:/Users/ellio/.dsh/pnpm-store/v11` exit 0（lockfile 由集成分支更新，本分支未手改）；`pnpm typecheck` exit 0；`pnpm test` exit 0：contracts 11、architecture 11、memory 32、media 50，共 104 条目（101 条具名 JS 测试 + 3 个类型探针），0 fail；`pnpm test:cargo` exit 0：33 个 test-result 块合计 **148 passed / 0 failed / 0 ignored**：contracts 7、memory-core 65、media-worker 76；其中本票相关 `media_admin_domain` 10、`media_rpc` 6 全过。
- 本文件最终数字更新提交在其后；lead 的集成合并提交 `f121168` 已包含 `1e39378` 及之前全部代码/测试/文档。

说明：未运行可选的真实 Whisper 模型 smoke（需本机模型/二进制，不属于默认门禁）；默认测试用确定性 `SpeechTranscriber` 端口/阻塞 adapter 驱动真实 worker 二进制与真实 ffmpeg 结构分析。

## 5. 仍未达成 / 风险点

- **H-02 仍 partial**：speech 已真执行，但 `speakers`/`tags`/`diarization` 仍 `MEDIA_NOT_IMPLEMENTED`；sherpa-onnx speaker/diarization、ONNX tags、embedding adapter / rebuild 生产供应、反向 `host.infer` 未在本票迁入（H-01 剩余面）。无随包模型：无配置时 speech 诚实 `MEDIA_NOT_INSTALLED`。
- **真实模型/宿主验收未重跑**：未用真实 whisper-cli/模型跑 admin speech E2E（仅确定性 adapter + 真实协议/worker 二进制）；真实 DSH Electron/设置页、跨平台、签名/CI 未验。
- **进度仍是可选、同步 RPC 阶段事件**：无后台队列/持久调度/模型内部进度；Settings/service 未使用 `onProgress`。若宿主带 `jobId` 但从不授信，worker 最多等 250ms/事件后跳过，不阻塞分析完成。
- **范围参数不持久化**：`media_tasks` 没有独立参数列，resume 时若不带相同 `input.range` 会按全媒体执行；调用方应在 rerun/resume 传相同 range。`spec_hash` 仅存 hash，无法反解范围。
- **连接锁范围**：Whisper speech 推理（inspect audio / admin speech）已不持锁；frame 提取与 probe 期间仍按原实现持连接锁。SQLite 单连接仍串行化提交/读，其他调用在推理期间不再被模型运行阻塞（可由测试证明），但不宣称完全并发读写。
- **取消测试边界**：跨请求 cancel 以阻塞确定性 speech adapter 验证；ffmpeg/whisper 子进程由同一组合 `CancelSignal` 与既有 sidecar/whisper 轮询取消逻辑中断，既有请求级 cancel 测试仍通过；未额外制造慢 ffmpeg 做 admin-cancel 计时 E2E。
- **schema 命名**：既有 v7 `media_tasks.status` CHECK 使用 `analyzing`/`complete`，本文以 running/completed 语义对应；未 bump schema/未改迁移，避免与并行 worktree 冲突。
- 未 push、未合并 integration（由 lead 负责）；未改 `.local/`、源 checkout、锁文件；未触碰 #55–#66，未关闭 issue/改标签。
