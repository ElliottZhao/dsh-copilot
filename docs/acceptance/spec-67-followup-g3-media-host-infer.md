# Spec #67 补齐轮 3：媒体反向 host.infer、tags 分析与 embedding 混合检索供应（#92）

- Issue：#92（未关闭、未改标签）
- 分支：`g3-media-host-infer`；worktree：`.agents/worktrees/g3-media-host-infer`
- 基线：`integration/spec-67-rust-core` tip `e501f89`；实现提交 `42d28e4`；随后合入 integration tip `1441f8e`（无冲突，merge commit `d081176`），再合入最新 integration tip `07741a3`（无冲突，merge commit `7ead64f`）；最终分支 HEAD 为在 merge 后更新本验收文档的提交（由 lead 合并且不 push）
- 结论：**交付一个真实、完整、带测试的垂直切片**——既有 stdio 长度前缀 CBOR 协议上的反向 `host.infer` 传输/host 端口路由/能力协商/golden、真实 `analyze target:tags` 执行器（经 `classify`）、embedding 索引 rebuild 与 hybrid/semantic 查询向量供应（经 `embed`）、不可变证据/覆盖/run/任务生命周期、缓存复用、取消/截止/失败诚实码、真实 worker 进程 + fake HostInfer 端口测试。**H-01/H-02 仍为 partial，不是 fully fixed**：没有内置 ONNX/sherpa/CLAP provider，speakers/diarization/embed_audio 分析器未接，真实 provider / 真实 DSH clean-profile 未验；未完成清单见 §6。

## 1. 已交付的真实能力

### 1.1 反向 `host.infer` 协议与能力协商

- 既有 stdio 帧协议（4 字节 BE 长度 + 1 字节 flags + canonical CBOR，1 MiB 帧上限）新增 4 个控制帧，均 `deny_unknown_fields` / TS 运行时逐字段校验：
  - `inferReq`（W→H）：`id`（InferId，连接内唯一）、`operation`（`complete|embed|rerank|classify`）、`input`、可选 `timeoutMs`、可选 `deadlineMs`（相对剩余预算）、`ctx`（原始 `CallCtx` wire 形态；runtime-only `signal` 不序列化）。
  - `inferRes`（H→W）：`id` + `result`（`HostInferResult { output, usage? }`）。
  - `inferFail`（H→W）：`id` + 稳定 `DomainErrorInfo`；宿主只发送静态安全 message（不透传 provider 文本/凭据）。
  - `inferCancel`（W→H）：`id` + `reason`（`cancelled` / `deadline`）。
- Golden：`tests/golden-v1.json` 从 11 种消息扩展为 **15** 种（新增 4 个反向推理帧的逐字节 canonical CBOR hex）；Rust `tests/golden.rs` 与 TS `media-worker-protocol.test.mjs` 双端逐字节相等并往返；golden 中 `inferReq` 覆盖 `ctx`、`timeoutMs`、`deadlineMs`、`operation`、`input`。
- 能力协商：新增 `host-infer`、`host-infer.classify`、`host-infer.embed` 三个 capability（协议版本仍 1，schema 仍 1；新增消息由能力门控）。TS supervisor 仅在显式注入 `hostInfer` 配置时提供 `host-infer`，并按 `operations` 声明（省略 = classify + embed；如 `['classify']`）只提供对应操作 capability；worker 只启用协商交集。未协商/未声明操作的路径明确不可用，不会发出 inferReq 或伪造成功；不识别能力的旧 worker 与只声明部分操作的新宿主之间的混跑不是验收目标（握手/字段仍 fail-closed）。
- 大小/并发/错误：
  - worker 侧 `MAX_HOST_INFER_REQUEST_BYTES = MAX_HOST_INFER_RESPONSE_BYTES = 256 KiB`；单连接最多 16 个并发未决推理；`timeoutMs` ∈ (0, 600000]，默认 120000 ms；帧上限 1 MiB 兜底。TS supervisor 发送 `inferRes` 前同样检查 `output` 的 canonical CBOR 大小 ≤ 256 KiB，超限回 `inferFail{MEDIA_BUDGET_EXCEEDED}`。超限请求/结果不写证据/索引。
  - 端口抛非 `DomainError` → `HOST_PORT_FAILED`；`DomainError` 保留 code/retryable；worker 侧用固定静态消息映射为媒体错误码（`CANCELLED→MEDIA_CANCELLED`、`DEADLINE_EXCEEDED→MEDIA_TIMEOUT`、`UNSUPPORTED→MEDIA_NOT_IMPLEMENTED`、`MEDIA_*→同名`、其余→`HOST_PORT_FAILED`）。宿主超时/错误文本不会回显到 worker/证据。
- 取消/截止：
  - worker `InferChannel` 等待循环每 ≤10 ms 检查 `CallCtx.is_cancelled()` 与相对 deadline；取消/超时即移除 pending、记录有界 retired id（迟到响应忽略）、发送 `inferCancel`，分别返回 `MEDIA_CANCELLED` / `MEDIA_TIMEOUT`。
  - TS supervisor 在 `inferCancel`、宿主计时器超时、worker drain/close/退出/协议违规时 abort 传给 `HostInfer.infer` 的 `AbortSignal`；宿主计时器超时/端口失败/结果非法时回 `inferFail`。取消/超时不自动重放。
  - worker 关闭/EOF 时 `InferChannel::abort_all` 令所有等待中的领域线程失败退出。

### 1.2 TS 路由到显式 `HostInfer` 端口

- `packages/contracts/src/worker.ts`：`MEDIA_WORKER_CAPABILITIES` 增补 3 个 host-infer capability。
- `MediaWorkerSupervisorOptions.hostInfer?: MediaWorkerHostInferConfig`：`MediaWorkerHostInferConfig { port: HostInfer; target: ModelTarget; operations?: readonly HostInferOperation[] }`；`target`（provider/model/credentialRef 逻辑引用）由宿主选择，秘密只由宿主 `HostInfer` 实现按操作解析，**不进入 Rust/协议/DTO/日志**。端口是仓库已有 `packages/contracts/src/ports.ts` 的显式 `HostInfer.infer(request, ctx)` 接口，没有新增 provider 实现或网络调用。
- 插件入口 `packages/media/src/index.ts`：`MediaRuntimeOptions.hostInfer` 透传到 supervisor；导出 `MediaWorkerHostInferConfig` 类型。不配置即保持默认未配置。
- supervisor 收到 `inferReq` 时构造 `HostInferRequest { operation, target: config.target, input, timeoutMs? }` 与带 `AbortSignal` 的 `CallCtx` 调端口。未协商 `host-infer` 却收到 `inferReq`、重复 id、非法消息 → 协议违规 fail-closed 当前 generation。未声明 operation 的 inferReq（防御性）回 `inferFail{UNSUPPORTED}`。
- 无内置 provider/凭据/本地模型；测试使用 fake HostInfer + **真实 worker 进程**。

### 1.3 `MediaAdministration.analyze target:tags`（经 `classify` 的真实分析器端到端）

- 新增 Rust 验证模块 `media/admin/tags.rs`：对 host 输出严格校验（`deny_unknown_fields`）——`analyzer {id,version,model}` 有界且非空；labels ≤ 512；label 去空白后有界、无控制字符；score 为有限数且在 [0,1]；`range.startMs ≤ startMs < endMs ≤ range.endMs`；任何越界/畸形/超限一律 `MEDIA_ANALYSIS_FAILED`，不 clamp、不丢弃、不造标签。标签映射：名称含 music/常见音乐类 → modality `music`/kind `music_label`，否则 `audio_event`/`sound_label`（窗口级、`confidenceCalibrated:false`、`basis:"inferred"`、analyzer/model 记录在证据与 payload）。
- `media/admin/analyze.rs::run_tag_task`：
  - 任务 kind `tag_analysis`，生命周期 `queued → analyzing(0.05) → commit(0.9) → complete(1.0)` / `failed` / `cancelled`；`media_tasks.diagnostic_code` 记录诚实码（`MEDIA_NOT_INSTALLED`、`MEDIA_ANALYSIS_FAILED`、`HOST_PORT_FAILED`、`MEDIA_TIMEOUT`、`MEDIA_CANCELLED` 等）。支持 rerun/resume/cancel；resume 复用同一 task id，running 重复 resume 仍 `MEDIA_BUSY` 等既有语义；未配置（无端口或未协商 classify / 仅 embed）→ `MEDIA_NOT_INSTALLED`，任务 failed，无标签证据。
  - 无锁推理：host infer 调用期间不持 SQLite 连接（测试用阻塞 fake port 同时完成 `media.overview`）；提交用短事务。
  - 成功提交不可变 `media_evidence`（interval；`run_id` 由 schemaVersion+kind+mediaId+contentHash+streamId+range+analyzerId/version/model 哈希，`params_hash` 同源）、`media_coverage`（music 与 audio_event 两条 `tag_window_sampled:host-infer-classifier@...:model=...`，记录证据 id）、`media_analysis_runs`（tier balanced、completed、evidence_count、error_code NULL）、`media_tasks` complete。空标签列表是合法结果：completed、完整覆盖、0 证据（不伪造标签）。
  - 缓存复用：completed run 存在时直接 `status=complete`、`message:"reused completed tag analysis"`、不重复写证据/run/标签、不重复调用 host 端口（warm：会话内已学习到的 analyzer identity 直接用于缓存键；冷进程：首次经端口得到 identity 后先查 completed run，命中则复用且不写重复证据）。缓存键包含 host 报告的 identity/model，模型空间不混用。**身份契约**：同一个 `HostInfer` 端口在 worker session 内应保持 analyzer identity 稳定（见 §6 风险）。
  - 取消：`analyze action:cancel` 将任务置 cancelled+`MEDIA_CANCELLED` 并触发任务自有 CancelSignal（与请求 signal 组合）；`InferChannel` 看到取消后发送 `inferCancel`、端口 AbortSignal 触发、返回 `MEDIA_CANCELLED`；提交前检查 cancelled，取消后不提交部分证据。resume 同 task id 可完成。截止同理 → `MEDIA_TIMEOUT`，任务 failed+`MEDIA_TIMEOUT`。
  - 输入 schema（给宿主端口实现的稳定约定）：`input = { task:"media_tag", schemaVersion:1, mediaId, contentHash, hostPath, streamIndex, range:{startMs,endMs} }`，operation `classify`，timeoutMs 120000。输出 schema：`{ analyzer:{id,version,model}, labels:[{label,score,startMs,endMs}] }`。`hostPath` 是宿主自己授予的本地 locator，仅交给宿主端口（宿主实现不得把它/证据文本发送给远程服务或写入日志；无真实 provider 验证，见 §6）。
  - speakers/diarization 仍未实现：`MEDIA_NOT_IMPLEMENTED`（不创建任务、不伪造）。
- 现有 `MediaAnalysisTarget`/`MediaAnalysisAdminResult` DTO 形状未变（无契约版本变更）；仅 semantic 由旧 `MEDIA_NOT_IMPLEMENTED` 更新为 `MEDIA_NOT_INSTALLED`（已同步既有 Rust/TS 测试）。

### 1.4 embedding 生成、索引 rebuild 与 hybrid/semantic 查询供应（经 `embed`）

- 新增 Rust `media/host_embedding.rs`：`request_host_embedding(port, task, mediaId, texts, ctx)` 发送 `operation:"embed"`；校验 host 返回的 `{ model: MediaEmbeddingModelInfo, vectors: [[...]] }`：identity 各字段有界/非空、modelSha256 若存在必须 64 hex、dimension ∈ (0,8192]、batchSize ∈ (0,4096]、`embedding_key == media_embedding_identity_key(model)`、`vectors.len() == texts.len()`、每向量维度与 finite 值全部满足；否则 `MEDIA_ANALYSIS_FAILED`，不写派生索引。
- `media.admin.index index:embedding action:rebuild`（同时 `media.search.index` 同名能力）：无显式端口或未协商 `host-infer.embed` → `{ok:false, state:"missing", rebuilt:false, message:"embedding rebuild requires a configured host inference port"}`（保留既有结果形状，不伪成功）。配置后：短锁读取并按 evidenceId 排序 expected embedding 文档文本（transcript text、tag label 等 `media_embedding_text_from_payload` 可提取文本的 interval 证据），释放连接 → host `embed`（task `media_embedding`，一次批 ≤512 docs，输入/输出受 256 KiB 限制；超限/超过 512 → `MEDIA_BUDGET_EXCEEDED`）→ 再校验 identity/key/向量 → 走既有 `put_embedding_vectors` 单事务重写派生 `media_embedding_vectors`/`media_embedding_index_meta`（带完整 model identity/signature）；取消检查在调端口前/后与提交前；无文档 → `ok:false` 明确说明（不制造空索引 ready）。端口失败返回稳定错误码且 0 派生行写入（事务前失败）。
- 查询向量供应：`MediaCore::search_with_host_embedding`（server 的 `media.search` 在调用方未显式给 `embedding` 参数时使用）：仅 `mode != lexical` 且协商了 `host-infer.embed` 时调用 host `embed`（task `media_query_embedding`，texts=[query]），校验后构造 `SearchEmbeddingQuery {model, query_vector}` 走既有 `search_with_embedding`（hybrid 权重 0.65/0.35、minCosine 0.3、semantic 模式等既有逻辑）。未配置/未协商：保持既有 `search_with_embedding(None)` → 显式 lexical 降级（`embedding_not_configured`）。已配置但端口失败/输出非法 → 显式错误（不静默假装 lexical 成功）。显式 `embedding` 参数旧路径仍保留（不计为本轮新生产供应）。
- 最小混合检索验证：Rust 领域测试（真实 `MediaCore` + fake embed 端口）与 RPC 真实 worker 测试、TS 真实 worker 测试均执行：tag + transcript/tag 证据 → rebuild（host embed 返回一致 identity 的 4 维向量）→ `media.search` hybrid 经 host 生成 query embedding → `effectiveMode:"hybrid"`、`queryEmbedded:true`、`semanticCandidates:1`、`embeddingIndex.state:"ready"`、`degraded:[]`，语义匹配的 `Music` 证据排第一、`semanticCosine:1.0`、matchReason 含 hybrid。lexical-only 模式不调用 embed 端口。
- `semanticSearchAvailable`/`tagAvailable` 仅在对应 capability 协商成功后为 true；`MediaRuntimeStatus.detail.capabilities.semanticSearch/soundMusicLabels` 与 `detail.tag.configured` 同步更新；`detail.diarization.configured` 仍 false。/只声明 `operations:['classify']` 时 tagAvailable=true、semanticSearchAvailable=false，embedding rebuild `ok:false`、hybrid 搜索降级 lexical 且 worker 不调用未声明的 embed 操作（TS 测试实测）。`RuntimeService` 无任何模型资产时也不会把安装资产当推理可用。

## 2. 改动文件

Rust worker 源码：
- `crates/dsh-copilot-media-worker/src/protocol.rs`（4 个新 wire 帧、InferId、3 个 capability）
- `crates/dsh-copilot-media-worker/src/infer_channel.rs`（新增：反向推理传输、pending/retired、超时/取消/尺寸/错误映射）
- `crates/dsh-copilot-media-worker/src/server.rs`（握手按 operation 启用、帧循环处理 inferRes/inferFail、shutdown abort、index/search 接入）
- `crates/dsh-copilot-media-worker/src/media/host_infer.rs`（新增：HostInferCall/HostInferPort 同步端口、预算常量、错误映射）
- `crates/dsh-copilot-media-worker/src/media/host_embedding.rs`（新增：host embedding 输出校验与请求 helper）
- `crates/dsh-copilot-media-worker/src/media/admin/tags.rs`（新增：tag 输出严格校验/语义映射/identity）
- `crates/dsh-copilot-media-worker/src/media/admin/analyze.rs`（新增 `run_tag_task`/finish/cached run/tag coverage；Tags target 分派）
- `crates/dsh-copilot-media-worker/src/media/admin/index.rs`（embedding rebuild 经 host 端口、`index_admin_with_ctx`、未配置/未协商显式拒绝）
- `crates/dsh-copilot-media-worker/src/media/mod.rs`（MediaCoreConfig.host_infer、MediaCore 字段/缓存 memo、导出）
- `crates/dsh-copilot-media-worker/src/media/search/mod.rs`（`expected_embedding_texts`、`search_with_host_embedding`）
- `crates/dsh-copilot-media-worker/src/runtime/service.rs`（`set_host_infer_capabilities`、status/detail 按协商 capability 反映）
- `crates/dsh-copilot-media-worker/src/lib.rs`（导出 infer_channel）

Rust 测试/黄金：
- `crates/dsh-copilot-media-worker/tests/golden-v1.json`、`tests/golden.rs`
- `crates/dsh-copilot-media-worker/tests/host_infer_embedding.rs`（新增）
- `crates/dsh-copilot-media-worker/tests/media_admin_domain.rs`（tag fake 端口/复用/失败/空标签/取消测试 + 既有期望更新）
- `crates/dsh-copilot-media-worker/tests/media_rpc.rs`（真实 worker 反向推理/未配置/取消+截止测试 + harness 能力/infer 服务 helper）

TS 源码/测试/契约：
- `packages/contracts/src/worker.ts`（capability 常量）
- `packages/media/src/infrastructure/media-worker/protocol.ts`（infer 消息校验/预算常量）
- `packages/media/src/infrastructure/media-worker/supervisor.ts`（hostInfer 配置、按 operation hello capability、inferReq 路由/大小限制/超时/取消/清理）
- `packages/media/src/index.ts`（MediaRuntimeOptions.hostInfer 透传与类型导出）
- `packages/media/test/host-infer.test.mjs`（新增：真实 worker + fake HostInfer 的 tags/embedding/hybrid/status/部分 operation/失败/超大结果/取消/截止/恢复）
- `packages/media/test/media-worker-protocol.test.mjs`（golden 15 帧 + 新消息畸形校验）
- `packages/media/test/rust-media-administration.test.mjs`（未配置 tags 期望 `MEDIA_NOT_INSTALLED`）

文档：
- `docs/acceptance/spec-67-followup-g3-media-host-infer.md`（本文件）
- `docs/architecture/media-worker-protocol.md`（§11 反向 host.infer 协议/能力/预算/取消/已接分析器）
- `docs/architecture/media-host-switch.md`、`media-search-migration.md`、`media-runtime-migration.md`（当前能力与未完成项更新）

## 3. 新增/更新测试名称

Rust `tests/host_infer_embedding.rs`（3）：
- `embedding_index_rebuilds_from_host_port_and_hybrid_search_uses_host_query_embedding`
- `embedding_rebuild_refuses_unconfigured_and_invalid_host_results_without_derived_writes`
- `embedding_rebuild_cancellation_aborts_the_host_inference_and_writes_no_derived_rows`

Rust `tests/media_admin_domain.rs`（13，本轮 +3；原 10 条更新 2 条既有期望）：
- `analyze_admin_tags_uses_host_infer_validates_output_and_reuses_completed_run`
- `analyze_admin_tags_rejects_invalid_host_output_and_propagates_host_failures_without_fake_evidence`
- `analyze_admin_cancel_interrupts_inflight_tag_inference_and_resume_completes_the_same_task`
- 既有 `analyze_admin_reruns_light_structure_and_manages_light_task_lifecycle`：tags 未配置期望改 `MediaNotInstalled`、新增 tag task failed/no-evidence 断言
- 既有 `index_admin_reports_rebuilds_and_drops_derived_text_indexes_with_honest_embedding_state`：embedding rebuild 未配置 message 期望改为包含 `host inference port`

Rust `tests/media_rpc.rs`（9，本轮 +3）：
- `host_infer_capability_drives_tags_embedding_rebuild_and_hybrid_search_through_the_real_worker`
- `real_worker_without_host_infer_capability_reports_unavailable_and_refuses_tags_and_embedding_rebuild`
- `host_infer_cancellation_and_deadline_send_infer_cancel_and_fail_honestly`

TS `packages/media/test/host-infer.test.mjs`（4）：
- `real worker with a fake HostInfer port drives tags, embedding rebuild, truthful status and hybrid search`
- `real worker without an explicit HostInfer port stays unconfigured and never fabricates tags or embeddings`
- `fake HostInfer failures, invalid output, cancellation and deadline map to honest codes without fake evidence`
- `per-operation hostInfer declaration keeps semantic availability truthful when only classify is offered`

既有扩展：
- Rust `tests/golden.rs`（3 条内核，golden 帧 11→15）
- TS `packages/media/test/media-worker-protocol.test.mjs`（golden 15 帧 + inferReq/inferRes/inferFail/inferCancel 畸形输入断言）
- TS `packages/media/test/rust-media-administration.test.mjs`（既有 tags 期望更新）

## 4. 实跑命令与计数

环境：Windows win32-x64、Niubash；Node v26.14.0；pnpm 12.25.1；cargo/rustc 1.100.1；`CARGO_BUILD_JOBS=2`、`RUST_MIN_STACK=33554432`；依赖离线安装 `pnpm install --frozen-lockfile --offline --store-dir C:/Users/ellio/.dsh/pnpm-store/v11` 成功（5.2s，+26 复用）。

最终复验（最终树 `7ead64f`，已含最新 integration tip `07741a3`；此前各阶段也各自通过）：

| 命令 | 结果 |
| --- | --- |
| `pnpm typecheck` | 最终树 exit 0（contracts build+typecheck、root tsc --noEmit、memory typecheck、media typecheck 全部通过）；此前合并前后亦 exit 0 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` | 最终树 exit 0：Node **127 pass / 0 fail**——contracts 15、architecture-boundaries 11、memory 41、media 60（media 的 51→55 来自本分支 4 条 host-infer 真实 worker 测试，55→60 来自并入的 host-auth-repro 5 条测试；此前 42d28e4 为 113 pass，合入 1441f8e 后为 125 pass） |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` | 最终树 exit 0：**42 个 test-result 块 201 passed / 0 failed / 0 ignored**（此前 42d28e4 为 39 块 179 passed，合入 1441f8e 后为 41 块 192 passed；媒体 worker 85 passed/13 块稳定：新增 `host_infer_embedding` 3、`media_admin_domain` 13 中的 3 条 tag 新增、`media_rpc` 9 中的 3 条 host-infer 新增；其余为 integration 并入的 memory/contracts 测试） |

（合并前中途针对性验证：`cargo test --test host_infer_embedding --test media_admin_domain --test media_rpc` → 3 + 13 + 9 passed；`node --test packages/media/test/host-infer.test.mjs packages/media/test/media-worker-protocol.test.mjs` → 8 passed；`pnpm test:cargo:media` → 13 块 85 passed。全量 cargo 首次运行因磁盘满/os error 112、随后 rustc 系统内存不足中断（均非断言失败）；清理本 worktree 自己的受损 memory-core target 并重试成功；merge 到最新 integration tip 后又全量复跑三项命令均 exit 0，以上最终树计数为准。）

## 5. 兼容性与契约

- 三个契约版本仍为 1；无 DTO 字段/枚举/方法增删；`MediaAnalysisTarget`、`MediaIndexAdminResult`、`MediaSearchRequest/Result`、`MediaRuntimeStatus` 形状未变。新增的是 worker wire 消息（能力门控）、capability 常量、`MediaWorkerSupervisorOptions`/`MediaRuntimeOptions` 可选配置与 TypeScript 导出类型。
- 既有 `media.search` 的显式 `embedding` 参数仍可用且优先于 host 自动查询 embedding；模型面 `RustMediaModule.search` 不传 embedding（由 worker 在协商 embed 能力时经 host 端口生成查询向量）。
- 默认所有新能力未配置/未协商：tags `MEDIA_NOT_INSTALLED`、embedding rebuild `ok:false`、hybrid 保持 lexical 降级、`semanticSearchAvailable/tagAvailable=false`。无生产 fallback 开关，旧 TS 领域实现未恢复。
- 注意 `semanticSearchAvailable` 的语义是“协商了 `host-infer.embed`（端口 + operation 已声明）”，与 `speechAvailable` 类似是配置可用性而非 provider 健康探针；实际失败会由操作返回诚实错误码。

## 6. 仍未达成清单 / 风险（不夸大 H-01/H-02）

1. **H-01/H-02 仍 partial**：未迁移/未实现真实本地 ONNX AST/CLAP sound/music tag 适配器、sherpa-onnx speaker/diarization 适配器、embed_audio（音频 embedding）分析器；`speakers`/`diarization` targets 仍 `MEDIA_NOT_IMPLEMENTED`；没有随包模型、GPU/DirectML/ONNX Runtime/VRAM 锁/真实模型下载推理接线。本轮只交付 host-infer 委托的 tags 与文本 embedding/查询供应这一垂直切片。
2. **没有内置/真实 provider**：仓库不提供 HostInfer 的 LLM/分类器/embedding provider 实现、凭据或网络调用；所有验证使用 fake HostInfer（Rust 领域 fake、真实 worker + Rust fake host 循环、TS 真实 worker + FakeHostInfer port）。未运行真实宿主模型、真实 DSH clean-profile、真实设置页、真实 provider 延迟/限流/安全验证。
3. **Tag 缓存身份**：warm 复用依赖会话内从首个成功 host 输出学到的 analyzer identity（`MediaCore.host_tag_identity` 内存 memo，不持久化）；冷进程有旧 completed run 时仍会先调一次 host 端口获取 identity 再复用（不重复写证据，但有一次模型调用）。同一个端口在 worker session 内替换 provider/model 不会被检测（按宿主配置 session-stable 契约）。若需跨进程零调用复用，需要宿主显式声明 analyzer identity（本轮未做）。
4. **Tag 输入携带 hostPath**：为让宿主 provider 能读取授权窗口音频，classify 输入含宿主自己授予的 `hostPath`（≈既有 `MediaRangeAnalyzeRequest` 形状）；端口实现不得向远程服务/日志转发路径或证据文本。未用真实 provider 验证该隐私边界；若产品要求不跨宿主边界传路径，应在后续接口改为字节/流句柄。
5. **embedding 批处理/规模**：rebuild 将全部 expected embedding 文档一次放入一个 host embed 请求（≤512 docs 且请求/结果各 ≤256 KiB）；无分批/分页/断点续传/增量复用；超限返回 `MEDIA_BUDGET_EXCEEDED`，大媒体需缩小证据集合后重建。Query embedding 每次搜索调用一次端口，无查询缓存；仅在 hybrid/semantic 且已协商 embed 时调用；配置端口失败会直接错误而非 lexical 降级。
6. **已有 supervisor 自动重试的影响**：`media.admin.analyze`（带 idempotencyKey）若遇到 retryable 的 `HOST_PORT_FAILED`，既有 supervisor 可能自动重试一次，导致 host classify 被调用两次并留下两条 failed 任务行（既有 keyed-request 重试语义，本轮测试观察到 classify 调用数 ≥ 预期；未在本切片修复 idempotent analyze 服务端去重）。取消/超时/非 retryable 错误不自动重放。
7. **缓存/任务并发**：并发相同 tag 请求在提交前重新检查 completed run 并复用（不重复写证据）；但 analyzer identity memo 首次并发时两者都可能调用 host；不同 range/参数各自成 run。既有 `media.admin.analyze` 同步 RPC 模型未引入持久队列/后台调度，长推理占用工作线程但仍不持 SQLite 连接。
8. **语义/展示兼容**：tag modality 映射使用精简的音乐标签启发式（含 "music" 或常见音乐词），不是旧 TS 完整 MUSIC_LABELS 列表的逐项等价；旧 TS 富标签输出/校准概率/精确事件边界语义未完整恢复，`confidenceCalibrated:false`、score 仅窗口级不可信证据。未迁移旧 #55–#66、未声称旧 342 条测试逐条等价。
9. **协议/版本**：wire protocol 版本仍为 1，新增消息靠 capability 门控（同一仓库两端同步更新）；未验证旧 worker/新宿主或新 worker/旧宿主的混跑（旧端不认识新消息/能力），也没有独立协议版本 bump/滚动升级协商。`inferCancel` 后迟到响应的 retired 集合有界 256，极端迟到（超过 256 个后续取消）会记日志忽略而非协议错误（不会伪造成功）。
10. **跨平台/真实宿主验收**：仅在 win32-x64、Node 26.14 下实跑；未验证 Electron/Node 24、Linux/macOS、签名/打包（`pnpm build`/`pnpm verify:package` 本轮未要求/未重跑）、真实 DSH clean-profile、真实网络/模型/GPU。

## 7. 过程与约束

- 从 `e501f89` 在源 checkout 仅执行指定的 `git worktree add` 创建分支/worktree；所有编辑、构建、测试、提交都在本 worktree。未改 `.local/`、源 checkout tracked 文件、其他 worktree；未 push、未合并到 integration、未关闭 issue/改标签。
- 实现/测试/文档提交 `42d28e4` 后 `git merge integration/spec-67-rust-core`（tip `1441f8e`）无冲突，生成 merge commit `d081176`；随后 integration 前进到 `07741a3`，再次 `git merge integration/spec-67-rust-core` 无冲突，生成 merge commit `7ead64f`；在最终树重跑 `pnpm typecheck`、`pnpm test`、`pnpm test:cargo` 全部 exit 0（见 §4 最终计数）；本验收文档的最终计数更新作为分支 HEAD 提交。
- 依赖离线安装成功。最终全量 `pnpm test:cargo` 过程中曾两次外部环境失败：先因 D: 被其他进程占满出现 os error 112（已报告 lead，lead 清理已合并 worktree 后恢复约 43G 空闲）；随后 memory-core 的 rustc 因系统可用内存不足报 `memory allocation of 589824 bytes failed`（非断言失败）。清理本 worktree 自己的 `crates/dsh-copilot-memory-core/target` 后重试成功（42d28e4 上 39 块 179 passed）；两次 merge 到最新 integration tip 后最终树全量复跑 exit 0（42 块 201 passed）。未删除/修改其他 worktree 或源 checkout tracked 文件。
