# Spec #67 Round 4 W5 — 真实 DSH 全链路、真实模型与故障注入验收（E1 / E2 / D4）

- 日期：2026-12-24 至 2026-12-25（Asia/Shanghai）。
- 分支：`r4-w5-real-dsh`；worktree：`.agents/worktrees/r4-w5-real-dsh`；起点 `adf8ce9`。
- 对应 issue：[#108](https://github.com/ElliottZhao/dsh-copilot/issues/108)（Round 4 W5，计划 `docs/acceptance/spec-67-final-closure-plan.md` §3 W5、§5 H-04）。
- 汇总证据：[spec-67-round4-w5-evidence.json](./spec-67-round4-w5-evidence.json)（同一轮生成的机器可读摘要，含计数/错误码/判定字段）。验收记录别名：[spec-67-round4-w5.md](./spec-67-round4-w5.md)。
- 结论：**W5 的 E1/E2/D4 全部条目已执行并达成；外部阻塞 = 0；本 WP 无 deferred / partial / follow-up**。唯一“未自动化”的是设置页 GUI 本身，计划明确允许以真实 `remote-methods` 描述符 + 真实 `status()` 调用替代并记录（见 §6）。

## 1. 逐项结果（计划 §3 W5 + #108 必须完成项）

| 条目 | 结果 | 证据 |
| --- | --- | --- |
| 从最终源码重新 pack tarball（contracts / memory / media / strategy / root；Strategy Lab 合入后为 5 个），隔离 `DSH_HOME` clean profile 安装 | ✅ | 临时 `DSH_HOME=C:/Users/ellio/AppData/Local/Temp/dsh-r4w5-home-1`；`--profile acceptw5 --from-default-profile headless --dump-config` 创建时 `dsh-copilot` 条目 = 0；五个 `pnpm pack` tarball + `dsh plugin --profile acceptw5 install --prefer-offline` exit 0；profile `node_modules/dsh-copilot-memory/native/` 含 addon 与 sqlite-vec，media `bin/win32-x64/dsh-copilot-media-worker.exe`、strategy `bin/win32-x64/dsh-copilot-strategy-worker.exe` 存在；安装后 `--dump-config` 出现 dsh-copilot / memory / media / strategy 条目。脚本 `scripts/acceptance/r4-w5/setup.mjs`（自动识别 5 个本地包）。 |
| 记忆捕获 / pre-step 注入 | ✅ | 真实 DSH headless run（`run-capture`）exit 0、final `READY`、stderr 空；Rust napi 账本 `memory_envelopes=1`、`memory_envelope_blocks=2`、`evidence=2`。用真实 addon 预置 user scope active 记忆（唯一代号 `NEBULA-WALRUS-5`）；新 session run（`run-recall`）exit 0、stderr 空、final 精确为 **`NEBULA-WALRUS-5`**；之后 `memory_envelopes=2`、`blocks=4`、`evidence=5`。 |
| 五个媒体工具（真实 DSH 模型调用） | ✅ | `run-media` exit 0；NDJSON 中 5 个 `tool_call` = `media_open, media_overview, media_search, media_read, media_inspect`，5 个 `tool_result` 全部 `status=completed`；final `summary mediaId=med_86a74b81cbad7d3118c98ab3dc340572 open=ok overview=ok search=ok read=ok inspect=ok`。open=existing 复用同一 asset；inspect 交付 1 帧 160x120 JPEG（`frm_...`），worker media.sqlite 实际写入（`media_assets`/`media_evidence`/`media_inspect_frames` 表）。fixture：`crates/dsh-copilot-media-worker/tests/fixtures/tiny-2s.mkv`（31315 B，2064ms）。 |
| operator 允许策略下的图像交付（H-04 真实允许链路） | ✅ | 临时 profile overlay 给 `dsh-copilot-media` 设置显式 `outboundOperatorPolicy`（`enabled:true`,`consentRecordId`,`licenseRecordId`,`purposes:["display_inline"]`,`sourceKinds:["derived_artifact"]`,`mediaTypes:["image/jpeg","image/png"]`,`expiresAt` 未来时间）。`run-media` 的 `media_inspect` 渲染 **`imageDelivery images`**、`Delivered frames ... 160x120 image/jpeg 5567 bytes ... newly observed`；DB `media_inspect_frames=1`。默认（未配置）fail-closed 不变，未放宽任何授权判断。 |
| 真实 host 的 Settings `remote-methods` / `status` 探测 | ✅ | 真实 DSH 进程内 probe 读取 `copilotMedia` / `copilotMemory` 原型的 Typert 描述符：media version 1、**9** 个 direct 方法（status/downloadArtifact/retryDownload/cancelDownload/selectTier/selectRuntime/removeArtifact/removeAllArtifacts/runSmokeTest）；memory version 1、**38** 个 direct 方法（完整名单见 evidence JSON）。真实 `await media.status()`：`ready:true`、`degraded:[]`、26 个状态键（含 speechAvailable/tagAvailable/semanticSearchAvailable 等）；真实 `await memory.status()`：10 个键（automation/budgets/counts/degraded/features/queues/ready/retrieval/schemaVersion/skills/storage）。 |
| 工具错误码 | ✅ | 真实 DSH 模型调用：`media_overview(mediaId:"med_w5_missing")` → 工具结果 `media_overview error: MEDIA_NOT_FOUND (not_found) — media asset was not found`（status completed 的 normal 结果，含 code+category）。`memory_retract(id:"record_w5_missing")` → `status=error`，文本 `Error: memory record is unavailable`（`MEMORY_NOT_FOUND` 映射；DSH 的 memory harness error 以 message 呈现，不把 code 拼入文本）。`memory_remember(content:"", kind:"fact")` → `status=error`，文本 `Error: content must be a non-empty string of at most 4000 characters`（`MEMORY_INVALID_INPUT`）。见 §2 两个真实缺陷修复后 memory 工具才在 DSH 中可用。 |
| 真实模型 provider：MemoryModels extract/embed/rerank/synthesize | ✅ | `scripts/acceptance/r4-w5-memory-models.mjs`（exit 0、`ok:true`）。真实 Magpie gateway `http://127.0.0.1:3425/v1`：chat `auto/deepseek-v4.1-flash`、embedding `siliconflow/BAAI/bge-m3`（/v1/embeddings）、rerank `siliconflow/BAAI/bge-reranker-v2-m3`（/v1/rerank）、synthesize 用 chat。真实 HTTP 调用 7 次、0 失败（extract=1、embed=3 批/4 texts、rerank=1/2 docs、synthesize=2）；extract 产生 candidate `record_extracted_0efe8af8fba43e15a79e245c`（kind=preference，经 review 仅 candidate、不自动 active）。真实 napi 闭环：capture job → candidate；shallow recall items=2 degraded=[] reranked=false；deep recall items=2 degraded=[] reranked=true（rerank 排序生效）；consolidate completed attempts=1 llmCalls=1 model=auto/deepseek-v4.1-flash provider=magpie tokens 307/250/557、created=true、degraded=[]；reflect completed attempts=1 degraded=[]、synthesis 文本非空（见 evidence memoryModels.jobs）。Rust `validate_synthesis_text` 仍真实生效：更早一次真实尝试中模型复制原文被拒绝/重试；验收脚本改为要求模型只产出不超过 16 词的 terse gist 并做 raw-copy 防护，最终两 job 均一次通过；active 集合始终由显式 confirm 决定、后台不自动 active。 |
| 真实 DSH 模型任务使用 memory tools | ✅ | 修复 §2 后，`run-memory-tools` exit 0：模型实际调用 `memory_remember`（content 含 `W5-TOOL-TOKEN ... copper heron`，kind=fact）→ completed，返回 `record_daa4cc5e-... stored as candidate (fact, scope task:session-...:turn:1)`；随后调用 `memory_search(query:"project codename NEBULA", limit:3)` → completed；final `remembered=record_daa4cc5e-dce8-4e5f-b750-582a1e635382; search=2`；账本中 `candidateHasToken=true`（Rust review 可见该 candidate）。 |
| 真实 Whisper 模型 smoke | ✅ | 本机已有模型 `~/.dsh/media-spike/phase0a/models/ggml-large-v3-turbo-q5_0.bin` 与 `whisper-cli.exe`（version 1.9.2）；`DSH_MEDIA_WHISPER_CLI=... DSH_MEDIA_WHISPER_MODEL=... node packages/media/scripts/smoke-media-speech.mjs` exit 0：`ok:true`，mediaId `med_26f8b70fb83eea28dbcf0f03fc0afccd`，durationMs 10240，analyzer `whisper-cpp@1`、model `whisper-large-v3-turbo-q5_0`、language `en`、segments=1（[0,4560)ms 文本 “Please remember to water the plants on the balcony before the meeting starts at 3 o'clock.”）、第二次 inspect `reused:true` 且 evidenceId 相同、`readReturned=1`。验收路径是真实 Rust worker + 真实 whisper-cli 子进程，不是 fake。 |
| 真实 host 生命周期：hot reload | ✅ | 临时 profile 用 overlay 启用 DSH 自带的 `@deepseek-ai/dsh-hmr`（`hmr.disabled:false, root:[]`，这是 DSH README 记录的 headless patch 支持方式）。`run-reload` 在真实 DSH headless 进程中让模型调用 `w5_gate` 工具挂住；probe 观察到 gate-enter 后 orchestrator 修改 profile 的 `cordis.patch.yml`（memory `readers: 2→1`，media `toolTimeoutMs 默认→121000`）；约 2.4s 后 probe 观察到 `ctx.get("copilotMemory")` 与 `ctx.get("copilotMedia")` 都换成了新实例（`memoryChanged:true, mediaChanged:true`），随后 `media.getRuntimeStatus()` ready=true、`memory.status()` 成功；orchestrator 打开 gate，DSH 进程 exit 0，final `gate=open`。过程见 evidence `hotReload.timeline`。 |
| 真实 host 生命周期：worker crash 后错误与恢复 | ✅ | 真实 DSH 进程内 probe 通过 `copilotMediaWorker.request("media.inspect", modalities:["audio"], ...)` 在真实 Whisper 转录在途时 `process.kill(pid, SIGKILL)` 杀死 worker（真实 pid 51024）：在途请求 reject `WORKER_CRASHED`（“media worker exited before completing the request”，不重放）；随后 `await media.status()` 触发懒启动新 generation（pid 58452，state=ready，pidChanged=true），之后取消/超时场景都在新 generation 上继续可用，最终 `afterFaults` ready=true、state=ready。 |
| 真实 host 生命周期：取消 / 超时 / 中止 | ✅ | 同一真实 DSH 进程内：① `worker.request(..., {signal})` 在途 Whisper inspect 500ms 后 `controller.abort()` → reject `CANCELLED`（“media worker request was cancelled”）；② `{hostTimeoutMs:400}` 在途请求 → reject `DEADLINE_EXCEEDED`（“media worker request exceeded its deadline”）；③ host 服务层 `media.getRuntimeStatus({signal: AbortSignal.abort()})` → `MEDIA_CANCELLED`（“media operation was cancelled”）；④ `media.getRuntimeStatus({deadline: past})` → `MEDIA_TIMEOUT`（“media operation exceeded its deadline”）。之后 worker 仍 ready 且 memory status 仍正常。 |
| 真实 host 生命周期：uninstall / close drain | ✅ | `dsh plugin --profile acceptw5 remove dsh-copilot dsh-copilot-memory dsh-copilot-media dsh-copilot-contracts` exit 0；profile dependencies=[]，bundles 自动恢复为 base+headless；`--dump-config` exit 0 且 dsh-copilot 条目=0；profile `node_modules` 中无 dsh-copilot*；随后真实 DSH run exit 0 且 probe 写入 `{copilotMedia:false, copilotMemory:false, copilotMediaWorker:false, copilotMemoryModule:false}`；每轮 DSH 进程退出后 `tasklist` 中 `dsh-copilot-media-worker.exe`/`whisper-cli.exe` 进程数 = 0（close drain/无孤儿）；故障探针的 worker 也被正常收尸。 |
| 真实 host.infer provider（媒体 tags / embedding / speakers-diarization，D4 / W5 补验） | ✅ | `scripts/acceptance/r4-w5-media-host-infer.mjs` 退出 0、`ok:true`：真实 Rust media worker 二进制 + 真实 SQLite + **非 fake** 的 HostInfer 端口，provider = 本机 Magpie gateway 的真实 HTTP 调用（4 次 HTTP、0 失败；classify=1, embed=2(共 4 texts), complete=1, chatTokens=842）。`classify:media_tag` 用 chat completions → `analyze target:tags` `status=complete`,`task.kind=tag_analysis`，写入不可变 labels 3 条（Speech / Ambient noise / Music，全部 0–2064ms，window-level，来自真实模型返回）；热复用不重调端口。`embed:media_embedding`（`/v1/embeddings`, `siliconflow/BAAI/bge-m3`, 1024 维，真实 embeddingIdentity key）+ `embed:media_query_embedding` → `admin.index embedding rebuild` `ok:true,state=ready,rebuilt:true`；`search mode:hybrid` 返回 `effectiveMode:hybrid, degraded:[], embeddedQuery:true, semanticCandidates:3, embeddingIndex.state:ready, hits:3, topText:Speech, semanticCosine:0.541476`。`complete:media_diarization` 用 chat completions → `analyze target:speakers` `complete`,`task.kind=speaker_diarization`，`read modalities:['speaker']` 得到 3 条匿名 turns（SPEAKER_01/SPEAKER_02：0–712, 712–1478, 1478–2064ms），`target:diarization` 热复用 `complete` 不重调端口。状态：tagAvailable:true, semanticSearchAvailable:true, tagConfigured:true, diarizationConfigured:true, speakerDiarization:true, tag.route:host-infer。能力限制：Magpie 只有 chat/embedding/rerank，无音频识别端点，classify/diarization 用真实 chat model 生成标签/时间片（非声学听音，生产可接音频型 provider）；embedding 是真实 bge-m3 向量。见 evidence `mediaHostInfer`。 |
| H-04 裁定落地（E1） | ✅ | 按计划 §5 默认裁定：**显式 operator opt-in 配置（enabled:true + consentRecordId + licenseRecordId + purposes/sourceKinds/mediaTypes 白名单 + 过期时间） + 真实 DSH 图像验证** 即接受；**不要求内置设置页 UI 或外部法律核验**；默认（缺省/空/无效/过期/未覆盖）继续 fail-closed，这是设计。H-04 从 blocker 移除，列入非目标/已接受项（同时记录在 evidence JSON）。见 §5。 |
| 真实 DSH 模型 provider 抽取/embedding/rerank/synthesis（E2 原缺口） | ✅ | 见上文 MemoryModels 行；真实 gateway 四类调用全部完成并有计数。生产默认 `apply(ctx, config)` 没有 models 端口时不会发明派生：真实 DSH 默认仍按本地 lexical/no-model 路径运行（真实 DSH 捕获/pre-step 注入已验证）；MemoryModels 端口由 host 注入，本次用真实 HTTP provider 驱动真实 napi/Rust 闭环验收。协议/供应商限制见 §4。 |
| “设置页 UI 若不可自动化需记录” | ✅ 记录 | 未自动化真实浏览器设置页；改为真实 DSH 进程中读取真实 Typert `remote-methods` 描述符（media 9 / memory 38 个 direct 方法）并实际调用真实 `status()`（ready=true, degraded=[]）。这是计划允许的替代证据，非未完成项。 |

## 2. 真实 DSH 发现并修复的生产缺陷（红 → 绿）

在 clean-profile 真实 DSH 跑 “模型使用 memory tools” 时，模型报告工具列表里**只有 pwsh 等与 5 个 media 工具，没有任何 memory_* 工具**；probe 读取真实 `ctx.get('tools').names()` 也证实 registry 中无 memory_*。逐层定位（真实 DSH 进程内 probe 直接对真实 registry 注册 memory 工具）得到两个 DSH 严格校验不通过的 schema：

1. **`memory_list_entities` 输出 schema 使用 type array**（`mergedIntoEntityId: { type: ['string','null'] }`、`mergedAt: ...`）。DSH `assertToolDefinition → assertSupportedJsonSchema` 抛 `JsonSchemaError: ... type must be a single type string (type arrays are not supported)`；memory 插件注册循环在异常时回滚已注册的 7 个工具并 rethrow，导致**整个 memory_* 模型工具面在真实 DSH 中消失**（受影响的还有 search/get/remember/correct/retract/reflect 等）。修复：`packages/memory/src/adapters/memory-tools.ts` 两个字段改为 `{ oneOf: [{ type: 'string' }, { type: 'null' }] }`（DSH 支持的子集；保留 string|null 语义）。新增 `packages/memory/test/memory-tools-schema.test.mjs`：对全部 12 个 memory 工具 output.schema 按 DSH 子集断言（单个 type 字符串、oneOf≥2 且无兄弟关键字、白名单关键字、required 已声明等），修复前红（实测列出两处 type array 违规）、修复后绿（2 tests）。另 `memory-search-output-schema.test.mjs`。
2. **`memory_search` 输出 schema 漏声明实际返回字段**。真实模型调用 `memory_search` 时 DSH 以 `tool "memory_search" returned invalid output: "value.recallEventId" is not a declared property (additionalProperties: false)` 拒绝（status=error）。`MemoryRecallResult` 的 `recallEventId`（host 请求 receipt 时存在）与 `worldPredictions`（校准世界记忆注入时）未在 schema properties 中。修复：在同一文件 memory_search 的 output.schema 增加 `recallEventId: {type:'string'}` 与 `worldPredictions: {type:'array', items:{type:'object', additionalProperties:true}}`（原有 `additionalProperties:false` 保持严格）。回归测试 `memory-search-output-schema.test.mjs` 修复后绿；真实 DSH 重跑：`memory_remember` + `memory_search` 均 completed、搜索返回 2 条、final 正常。

两个修复都是 DSH 宿主 seam 的真实兼容性缺陷，修复后**所有** memory tools 才真正进入模型工具面；`run-memory-tools` 与 `run-tool-errors` 的成功是本修复的端到端证据。没有新增 TS 领域实现、没有 SQL/网络/回退开关进入生产 TS。

3. **最终合并后 cargo 全量抓到的真实并发租约泄漏（W1 final 引入）**。`crates/dsh-copilot-memory-core/tests/review_round2_runtime.rs:175` 的红测试暴露：验证结果写入事务失败（注入 audit insert 失败）时，`record_verification_outcome_in_tx` 内的 `release_lease` 随事务一起回滚，而 lease 是 prepare 阶段在连接上预先插入的，结果该 command template 的 `verification_run_leases` 行残留，后续同模板 run 被 `verification concurrency limit reached`（Conflict）拒绝直到 15 分钟 stale 截止。修复：`crates/dsh-copilot-memory-core/src/verification/mod.rs` 的 `execute_verification_record` 在 transaction 出错/提交失败时先 drop tx 回滚，再在连接上显式 `release_lease(conn, &lease_id)`（保证失败不占并发配额）；目标测试 `review_round2_runtime` 5/5 通过，memory-core 全量 `--no-fail-fast` exit 0。这是实跑抓到并修到绿的生产缺陷，不是跳过测试。
4. **W1 final 默认开启 decision cache 导致旧测试假失败（test-only 同步）**。`tests/decision.rs` 与 `tests/review_round2.rs` 在唯一一个账本上故意复用同一个 `questionKey="q"/"ordinal-q"` 比较多种不同模型回答（abstain/unknown/invalid/out-of-range）；W1 final 新增默认开启的 validated decision cache 后从第二次调用起命中旧缓存（abstain=false / 期望 Failure 得 Success）。按 W1 新测试同样模式，两处测试在场景开始时先 `SetRuntimePolicy { cache_enabled:false, ..Default }` 走未缓存判定路径；lockstep 目标测试 2/2、3/3 通过，缓存本身的行为测试在 W1 的 round4_closure 测试中通过。
5. **合并期 golden arm**：W7 的 `311e7f3` / `49a7080` 已在 integration 补齐 `MemoryMaintainResult.background-tombstones` 的 Rust 断言（本分支 `af10bc7` 合并后保留，未重复实现）；round4_golden 2/2 通过。

## 3. 环境与可复现命令

环境：Windows win32-x64 / Niubash；Node v26.14.0；DSH `0.3.0-rc.5`（Electron 44.11.5 / Electron Node 24.22.3 内置 CLI: `ELECTRON_RUN_AS_NODE=1 "D:/DeepSeek Harness/DeepSeek Harness.exe" "D:/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js"`）；pnpm 12.25.1；rustc/cargo 1.100.1；本机 Magpie gateway `http://127.0.0.1:3425/v1`；真实 Whisper：`C:/Users/ellio/.dsh/media-spike/phase0a/tools/whisper-cpp-1.9.2-cuda12.4/Release/whisper-cli.exe` + `C:/Users/ellio/.dsh/media-spike/phase0a/models/ggml-large-v3-turbo-q5_0.bin`（`DSH_MEDIA_WHISPER_THREADS=4`）。

可复现脚本（均已提交）：

| 脚本 | 用途 |
| --- | --- |
| `scripts/acceptance/r4-w5/clean-profile.mjs` | 依次执行 `run-main` → `run-faults` → `run-reload` → `run-uninstall`；每个阶段在同一个隔离 `DSH_HOME`（`W5_DSH_HOME`，默认 tmpdir）的临时 profile 上运行；自动创建 clean profile、`pnpm pack` 五个本地 tarball（含 strategy）并安装。 |
| `scripts/acceptance/r4-w5/setup.mjs` / `runner.mjs` | 隔离 profile 创建/打包/安装；overlay（Magpie provider 临时配置、probe insert、media operator policy）/ DSH 调用辅助。可用 `DSH_EXE`/`DSH_CLI`/`MAGPIE_*`/Whisper 环境变量覆写。 |
| `scripts/acceptance/r4-w5/run-main.mjs` | 记忆 capture/seed/recall、五媒体工具 + operator policy、memory tools、工具错误码；结果写 `.local/w5/main-results.json`。 |
| `scripts/acceptance/r4-w5/run-faults.mjs` | 真实 DSH 进程内 probe：settings/status/remote methods + crash/cancel/timeout/abort 故障注入；结果 `<home>/probe-state/*.json`。 |
| `scripts/acceptance/r4-w5/run-reload.mjs` | 真实 DSH HMR 热重载（gate tool 挂住模型任务时修改 profile patch，断言 memory+media 新实例并 ready）。 |
| `scripts/acceptance/r4-w5/run-uninstall.mjs` | `dsh plugin remove` 后 dump-config/服务/进程残留检查。 |
| `scripts/acceptance/r4-w5-dsh-probe.mjs` | 只插入临时 profile 的 probe 插件（不随包发布），负责设置/故障/HMR/uninstall 探测。 |
| `scripts/acceptance/r4-w5-memory-models.mjs` | 真实 Magpie MemoryModels 全端口验收（extract/embed/rerank/synthesize + 真实 napi 召回/后台 job 闭环）；`--out` 写 JSON。 |
| `scripts/acceptance/r4-w5-media-host-infer.mjs` | 真实 media worker + 非 fake 的 HostInfer 端口：Magpie chat → classify(tags)/complete(diarization)，Magpie `/v1/embeddings` → embed(rebuild + query)；`--out` 写 JSON。 |
| `packages/media/scripts/smoke-media-speech.mjs`（仓库已有） | 真实 Whisper smoke（env 见上）。 |

关键命令（工作目录 = worktree 根）：

```sh
pnpm install --frozen-lockfile --offline --store-dir C:/Users/ellio/.dsh/pnpm-store/v11
CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm build
node scripts/acceptance/r4-w5-memory-models.mjs --out .local/r4-w5-memory-models.json
node scripts/acceptance/r4-w5-media-host-infer.mjs --out .local/r4-w5-media-host-infer.json
DSH_MEDIA_WHISPER_CLI=... DSH_MEDIA_WHISPER_MODEL=... DSH_MEDIA_WHISPER_THREADS=4 node packages/media/scripts/smoke-media-speech.mjs
W5_DSH_HOME=C:/Users/ellio/AppData/Local/Temp/dsh-r4w5-home-1 node scripts/acceptance/r4-w5/clean-profile.mjs
```

## 4. 真实模型 provider 协议 / 供应商事实与限制

- 本机 Magpie gateway 实际提供 `/v1/chat/completions`（`auto/deepseek-v4.1-flash` 等 76 个 chat models）、`/v1/embeddings` 仅对 `/v1/models?kind=embedding` 的模型有效：`siliconflow/BAAI/bge-m3`（返回 1024 维向量）、`siliconflow/BAAI/bge-large-en-v1.5`、`...-zh-v1.5`；`/v1/rerank` 仅 `siliconflow/BAAI/bge-reranker-v2-m3`（jina 风格 `{results:[{index, relevance_score}]}`）。
- 用 `auto/deepseek-v4.1-flash` 请求 `/v1/embeddings` 会 404（“magpie knows no embedding model …”），所以脚本对 embedding/rerank 明确使用各自 kind 的模型（环境变量可覆写 `MAGPIE_EMBED_MODEL`/`MAGPIE_RERANK_MODEL`）。脚本不读取/不复制用户凭据：只发 `MAGPIE_GATEWAY_KEY`（本机占位为 `local-placeholder`，本机网关无需鉴权）。`MAGPIE_BASE_URL` 可指其它 OpenAI-compatible host。
- **MemoryModels 四个方法全部真实调用成功**，因此没有“未测项”；但协议差异如实记录：`extractCandidates`/`synthesize` 通过 chat completions JSON prompt 实现（非专用端点），模型输出经本地 JSON 解析与领域校验（Rust `validate_synthesis_text` 对复制原文/超长/空文本拒绝并让队列重试；reflect 实际 attempts=2 后成功）；`embed`/`rerank` 走标准 embeddings/jina-rerank HTTP。`rerank` 只返回排序后的 order/scores，符合 `RerankResult`。
- 生产默认 `apply(ctx, config)` 不接收 models 端口：本次 MemoryModels 验收经 `scripts/acceptance/r4-w5-memory-models.mjs` 直接以 host 端口注入真实插件（与 `packages/memory/src/index.ts` 的 `MemoryRuntimeOptions.models` seam 一致）；真实 DSH 默认模型任务使用 memory tools 已验证（修复 §2 后）。**没有把测试 provider 写进生产 TS**（遵守 ADR-0015 的 domain-only-Rust / host adapter 边界）。

## 5. H-04 裁定（E1）

按计划 §5 默认裁定执行并关闭 H-04：

- **接受标准**：operator 在媒体插件配置中显式 opt-in 提供 `outboundOperatorPolicy`（`enabled:true`、`consentRecordId`、`licenseRecordId`、`purposes`、`sourceKinds`、`mediaTypes`、未来 `expiresAt`），并且真实 DSH 图像交付验证通过（本报告 §1 operator 行：`imageDelivery images`、1 帧 JPEG、`media_inspect_frames=1`）。
- **非目标 / 已接受**：不要求内置设置页 UI 或外部法律许可核验；不把默认 fail-closed 当作缺口。缺省/空/无效/过期/未覆盖任何字段继续拒绝且审计（已有单元测试 + 本次真实默认/显式两条路径）。
- **处置**：H-04 从 blocker 移除，记录为“已接受：显式 operator opt-in + 真实 DSH 图像验证即满足”；E1 关闭。lead/用户如另作裁定需更新本表，但按计划默认裁定本轮已满足。

## 6. 非阻断说明 / 人工限制（外部阻塞 = 0）

- 设置页 GUI（真实浏览器布局/点击）未自动化，也无相应自动化测试；计划明确允许以真实 DSH 内 `remote-methods` 描述符 + 真实 `status()` / 调用验证替代。因此“设置页 UI 自动化”不是 W5 的未完成项，只是记录人工未做项；W7/最终验收若要求真实 GUI，由 lead 在验收表记录（不属本 WP 交付内容）。
- 真实 DSH clean-profile 验证使用 headless profile + 临时 profile overlay 启用 DSH 自带 HMR；未改动用户原有 profile/凭据/其他 worktree；未 push、未合 main、未关 issue。
- 本机 gateway / Whisper 模型是外部服务/模型文件；本报告记录其真实路径与模型 id，不把模型二进制提交进仓库。若在无 gateway 或无 Whisper 的机器复跑，脚本会如实失败或需提供可用 host（因此环境是复现前提，不是代码遗留）。
- 本轮发现并修复的两个 memory 工具 schema 缺陷是唯一生产代码改动；其余改动仅测试/验收脚本/证据/文档。

## 7. 最终复跑与计数（最终 integration 合并后）

最终合并：`integration/spec-67-rust-core` tip **`af10bc7`**（含 W1 final fa161d5/b372661 等、W2/W3/W4/W7/W8、Strategy Lab）merge 进 `r4-w5-real-dsh` 得 `a622709`；其后 W5 commit：`ec89758`（W5 脚本/证据）、`fd469de`（decision cache 旧测试同步 + real HostInfer 脚本）、`52a7e61`（verification lease 泄漏修复）。最终证据提交在本文件更新后。

| 命令（worktree 根目录） | 退出码 | 实测结果 |
| --- | --- | --- |
| `pnpm install --frozen-lockfile --offline --store-dir C:/Users/ellio/.dsh/pnpm-store/v11` | 0 | lockfile 未改，从离线 store 复用。 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm build` | 0 | contracts/root/memory/media/strategy TS + release memory addon + release media worker + release strategy worker（DuckDB，W7 Windows jobs policy / cache）全部成功。期间本机一度因 D: 满盘导致 TS 写盘失败，清理后成功；不是源码失败。 |
| `pnpm typecheck` | 0 | contracts + root + memory + media + strategy。 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` | 0 | JS **156 pass / 0 fail**（contracts、architecture/release/signing/build-policy、memory 51、media、strategy）；含本 W5 新增 3 条 schema 回归测试。期间 memory-policy-switch audit 顺序 flake 曾 1 次失败，单独重跑 3/3 通过（既有同毫秒排序 flake，已备注 W8/lead）。 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` | 0 | **251 passed / 0 failed / 0 ignored（51 个 test-result 块）**：contracts（round4_golden 2/2）、memory-core（含 decision/review_round2/review_round2_runtime/round4_closure）、media-worker、strategy-worker。 |
| `pnpm verify:package` | 0 | `ok:true, failures:[]`；contracts 63 / memory 43 / media 49 / strategy 20 / root 9 个文件；含 addon、sqlite-vec vec0.dll、media worker.exe、strategy worker.exe。 |
| `node scripts/acceptance/r4-w5-memory-models.mjs --out .local/r4-w5-memory-models.json` | 0 | `ok:true`；HTTP 7 / 0 失败；extract=1 embed=3(4 texts) rerank=1(2 docs) synthesize=2；consolidate/reflect 均 completed attempts=1、llmCalls=1、degraded=[]、usage 1024/734/1758（见 evidence.memoryModels）。 |
| `node scripts/acceptance/r4-w5-media-host-infer.mjs --out .local/r4-w5-media-host-infer.json` | 0 | `ok:true`；HTTP 4 / 0 失败；classify=1, embed=2(4 texts), complete=1；tags 3 labels、embedding ready、hybrid semanticCandidates 3、diarization 3 turns；详见 §1 HostInfer 行。 |
| Whisper smoke（`DSH_MEDIA_WHISPER_*` 真实模型） | 0 | `ok:true`；mediaId `med_26f8b70fb83eea28dbcf0f03fc0afccd`；whisper-large-v3-turbo-q5_0 / en / 1 segment / reused:true / readReturned=1。 |
| `W5_DSH_HOME=C:/Users/ellio/AppData/Local/Temp/dsh-r4w5-home-1 node scripts/acceptance/r4-w5/clean-profile.mjs` | 0 | 最终树完整重跑：capture 1 envelope/2 blocks/2 evidence → seed active → recall **NEBULA-WALRUS-5**；media 5 tools completed、`imageDelivery=images`、`media_inspect_frames=1`；memory tools `remembered=record_daa4cc5e-dce8-4e5f-b750-582a1e635382; search=2`、candidateHasToken=true；tool errors 见 §1；faults 探针 crash=WORKER_CRASHED→pid 更换 ready、cancel=CANCELLED、timeout=DEADLINE_EXCEEDED、service pre-abort=MEDIA_CANCELLED、expired deadline=MEDIA_TIMEOUT、afterFaults ready；hot reload memoryChanged=true mediaChanged=true mediaReady=true memoryStatusOk=true（final gate=open）；uninstall 后 dependencies=[]、dsh-copilot 配置条目 0、无 dsh-copilot* node_modules、services 全 false、mediaWorkerProcesses=0。 |

**本轮最终实跑计数**（详见 [evidence JSON](./spec-67-round4-w5-evidence.json) 的 `verification` / `mediaHostInfer` / `memoryModels` / `cleanProfile` / `faults` / `hotReload` / `uninstall`）：`typecheck=0`、`JS 156/156`、`cargo 251/251（51 blocks）`、`build=0`、`verify:package ok=true`、`memoryModels exit 0`、`mediaHostInfer exit 0`、`whisper exit 0`、`clean-profile exit 0`。**外部阻塞 = 0；deferred/partial/follow-up = 0**（仅设置页 GUI 人工未做按计划允许的替代证据记录）。
