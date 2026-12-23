# 工单 #20 实现说明：按需语音转写与 media_read

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：已实现；真实 DSH 干净 profile 验收通过（35/35 检查，2026-12-22，DSH 0.3.0-rc.4 / Electron 44 / Node 24.22.3；真实 whisper.cpp CUDA Q5_0 本地推理）
- 对应：GitHub #20；父规格 #16（dsh-copilot-media v1）
- 工作分支：`ticket-20-asr-read`（worktree：`.agents/worktrees/media-integration-v1/.agents/worktrees/ticket-20-asr-read`）
- 真实证据：[`ticket-20-asr-read-evidence.json`](./ticket-20-asr-read-evidence.json)（35 checks，0 failures，content-free 检查通过）
- 回归测试：合并 #26（90a4d96）后的 58 项 `node:test` 全通过（含原有 #19/#26 测试更新与 11 项新语音/读取/适配器/已安装制品集成测试），无网络、无真实模型推理、无 Python。

## 完成范围

| 能力 | 状态 |
| --- | --- |
| 默认语音分析器：阶段 0A 选定的官方 whisper.cpp v1.9.2 CUDA 12.4 sidecar `whisper-cli.exe` + Whisper large-v3-turbo ggml Q5_0，经注入接口 | 完成 |
| 生产适配：绝对可执行路径 + argv 数组、`windowsHide`、`shell:false`、AbortSignal/超时 + 进程树清理；无 Python/云端音频 API/路径或转写日志 | 完成 |
| 阶段 0A 回退路线以 `not_shipped` + 原因保留在 runtime status（不静默替换）；缺文件时诚实报 unconfigured | 完成 |
| `media_open` 仍仅轻量探测；`media_read` / `media_overview` 只对未覆盖且请求涉及的窗口按需转写 | 完成 |
| 整片索引 / 超过自动阈值的高成本分析：先估算并需 `confirm: true`；长任务转后台；小窗口受自动阈值约束 | 完成 |
| 硬预算：时长、解码字节、调用数（逐请求 + 累计）、墙钟、并发、成本估算；超限 `MEDIA_BUDGET_EXCEEDED` | 完成 |
| 后台任务状态 queued/running/partial/complete/failed/cancelled、progress、取消、检查点续跑、幂等去重、进行中合并、部分结果可读 | 完成 |
| 幂等键 = 内容哈希 + analyzer id/version/model + paramsHash + streamId + 窗口列表；同窗口重复请求不重复建模 | 完成 |
| 不可变转写媒体证据：段级时间区间、流、文本、analyzer/model/version/runId/paramsHash、confidence、basis；仅 segment 时间戳，`wordTimestamps:false` | 完成 |
| 新版本/显式 `rerunSpeechAnalysis` 追加新证据（新 runId/paramsHash）而非改写旧证据 | 完成 |
| 覆盖仅按实际成功分析的 speech 窗口更新；缺口保持 unknown；`media_read` 持久化规范化 requested / delivered | 完成 |
| 缺失/截断/未配置/失败/仅诊断部分 coverage unknown；缓存与幂等命中标 `reused` 且不新增覆盖/证据 | 完成 |
| `media_read`：media_id、左闭右开 start/end、modal 过滤、limit、maxChars、cursor；时间排序；文本类型区分逐字转写/摘要推断；覆盖/截断/继续说明 | 完成 |
| 稳定安全错误：无效/越界区间、limit/maxChars/cursor、预算、取消、超时 | 完成 |
| `media_overview`：`speechCoverage`、`speechAnalysis`、`semantic.speech` 已有转写条目与 evidenceId | 完成 |
| 固定五工具；`media_search` / `media_inspect` 仍诚实 unimplemented；overview/read 的并发声明改为会调度分析（非并发安全） | 完成 |
| Settings 客户端能力文案随 speechRecognition / speech.configured 动态显示 | 完成 |
| README、locale/客户端文案、真实验收记录 | 完成 |

## 主要文件与契约

- `packages/media/src/contracts.ts`：新增 `MediaSpeechAnalyzer` / `MediaSpeechAnalyzerInput` / `MediaSpeechAnalyzerResult` / `MediaSpeechSegment`，`MediaConfig` 的 speech 预算字段，`MediaReadResult` / `MediaReadItem` / `MediaReadRequested` / `MediaReadDelivered` / `MediaReadSpeechAnalysis` / `MediaSpeechEstimate` / `MediaRequestRecord` / `MediaSpeechRerunInput|Result`、`MediaSpeechStatus`；`MediaOverviewInput/MediaReadInput` 新增 `confirm`；`MediaTaskStatus` 增加 `running`；`MediaServiceFeatures` 增加 `speech` 并令 `read:true`；`MediaRuntimeStatus.speech` 与动态 `capabilities.speechRecognition`。
- `packages/media/src/speech.ts`（新）：`createWhisperCppSpeechAnalyzer`（默认选定路线）、`createManagedSpeechAnalyzer`（dataDir 托管路径 + 环境覆盖）、`parseWhisperCppJson`（window-relative offsets → canonical ms，严格窗口校验）、`buildWhisperCppArgs` / `buildFfmpegWindowArgs`、`runToolProcess`（spawn + 有界 stdout/stderr + AbortSignal/timeout + `taskkill /PID /T /F` 进程树清理）、mkdtemp GPU 锁（owner 标记、超时、陈旧锁回收、finally 释放）、临时目录清理与声明的回退路线表。
- `packages/media/src/store.ts`：schema v2 迁移新增 `media_speech_jobs`（唯一幂等键、窗口 JSON、run_id、calls_made、status/progress/progress constraints、diagnostic）并为 `media_requests` 增加 `requested_hash`、`reused` 及索引；新增任务/请求的插入、查询、检查点原子追加方法；`getCounts().tasks` 合并语音任务。
- `packages/media/src/service.ts`：语音任务规划/预算/确认门控/队列（`speechMaxConcurrency`）/执行/取消/恢复/重跑；每次 GPU 窗口前通过硬件探测重新检查可用显存（`requiredFreeVramBytes + speechMinFreeVramBytes`）；仅成功窗口原子追加覆盖与证据；`readMedia` 时间排序、coverage、cursor/maxChars、文本分页、文本类型、请求记录；`getMediaOverview` 增加 speech coverage/analysis/semantic 转写，且在默认整片概览上不自动转写；`listTasks` 合并 job summary；`listRequests`。
- `packages/media/src/tools.ts`：`media_read` 成功 schema + 渲染（时间/证据 ID/来源/类型/覆盖/截断/游标），`media_overview` 增加 `confirm` 参数与 speech 输出；overview/read 并发标记 false。
- `packages/media/src/index.ts`：`apply` 装配 `createManagedSpeechAnalyzer(dataDir)`（若未注入），导出适配器函数。
- `packages/media/client.js`：能力文案动态显示本地语音可用/未配置；不再声称本构建绝无语音识别。
- 测试：`test/speech.test.mjs`（6 项：按需窗口/证据/幂等、确认/估算/硬预算、后台/取消/恢复/超时、不可变/重开/版本/显式重跑、游标/maxChars/textType/错误、并发去重）；`test/speech-host.test.mjs`（工具 schema/confirm/渲染接缝）；`test/speech-adapter.test.mjs`（纯解析/参数/托管发现/真实子进程树清理/#26 已安装固定 Whisper 制品→默认分析器集成）；既有 service/host/client 测试更新为 read 已实现、schema v2 与合并后的模型管理 UI/状态。

## 关键行为细节

- **语音覆盖与总体覆盖分开**：`speechCoverage` 只统计 `modality='speech'` 的覆盖行；`coverage` 是按请求模态过滤的覆盖。`media_open` 后常见情况是 audio_event 结构覆盖 full、speech 覆盖 not_analyzed；不会拿结构覆盖冒充听过。
- **确认**：当需要新建的缺口时长 > `speechAutoConfirmMs`（默认 15000）或请求覆盖整段媒体时，先返回 `analysis.status:'confirmation_required'`、`estimate`（durationMs/windows/decodedBytes/estimatedWallMs/estimatedCostUsd/withinBudget/budget/requiresConfirmation/confirmationReason）与 `continuation`；不创建任务、不调用分析器。只有 `confirm:true` 才继续；硬预算永远不能被 confirm 覆盖。`confirm` 缺省 false。整片概览默认不转写。
- **小窗口自动**：未覆盖且不触发确认门控（且 ≤ 自动阈值）的查询会在调用内按窗口分析并等待完成（受调用预算/取消约束），返回 `analysis.status:'analyzed'`；大于自动阈值但已 `confirm:true` 时返回 queued/running 后台任务摘要，可重复 `media_read` 读取已完成窗口。部分结果随时可读。
- **任务检查点**：窗口列表在 job 中持久化；每个窗口在成功分析后以同一事务追加证据/覆盖并更新窗口 complete、progress、evidence_ids、calls_made；取消/失败/超时保留已完成窗口。`resumeSpeechJob` 只重试非 complete 窗口，不重复已完成窗口；`cancelSpeechJob` 活跃时 abort 并等待/记录 partial（有完成窗口）或 cancelled（无）；诊断码包括 `MEDIA_CANCELLED`、`MEDIA_TIMEOUT`、`MEDIA_UNAVAILABLE` 等。`listTasks` 中任务状态为 running/complete/partial/failed/cancelled。
- **重跑/版本**：默认只对未覆盖窗口工作（已覆盖区域不自动重新建模，尊重成本）；`rerunSpeechAnalysis(mediaId,{startMs,endMs,streamId?})` 显式创建新 run（新幂等 token），同样受硬预算约束；切换 analyzer version/params 时未覆盖窗口产生新 runId/paramsHash 的新证据。旧证据永不改写。
- **请求-交付**：`media_read` 每次调用（包括失败/取消/预算失败、确认所需、查询缺口）在 `media_requests` 记录规范化 requested、实际交付 parts（仅返回字符的行）/chars/truncated/nextCursor/coverageUnknown、errorCode、reused/requested_hash。截断或未覆盖/失败部分 `coverageUnknown:true`。`reused` = 同一规范化请求先前已成功记录且本次没有新增证据/覆盖；每行也标 `reused` 表示是否为本次新观测。覆盖/证据只由成功窗口追加，读取/缓存永不补覆盖。
- **文本类型**：`kind:'transcript'` + `basis:'observed'` → `verbatim_transcript`；`basis:'inferred'` 或 kind 含 summary/inference → `summary_or_inference`；结构观测 → `observation`。转写始终作为不可信媒体数据呈现，携带时间、流、evidenceId、analyzer provenance。
- **预算默认值**（可配置、非永久承诺）：`speechAutoConfirmMs=15000`、`speechWindowMs=30000`、`speechMaxDurationMsPerRequest=600000`、`speechMaxCallsPerRequest=20`、`speechMaxCallsTotal=500`、`speechMaxWallMsPerRequest=300000`、`speechMaxWallMsPerJob=300000`、`speechMaxConcurrency=1`、`speechMaxDecodedBytesPerRequest=67108864`、`speechDecodedBytesPerMs=32`、`speechEstimatedLoadMs=1000`、`speechEstimatedRtf=0.1`、`speechEstimatedCostPerAudioMsUsd=0`、`speechMaxCostPerRequestUsd=1`、`speechMinFreeVramBytes=1073741824`。成本为 0 是本地运行的真实值；估算/硬上限仍可被覆盖与测试（见 speech.test 预算表）。
- **GPU 与释放**：服务级并发队列默认 1；每个 GPU 窗口前调用注入硬件探测，要求 `analyzer.requiredFreeVramBytes + speechMinFreeVramBytes`（默认 1 GiB + 1 GiB）。sidecar 每窗口一个子进程，退出即释放显存，无常驻模型；跨进程 mkdir GPU 锁默认 dataDir/cache/speech/gpu.lock，验收时通过 `DSH_MEDIA_GPU_LOCK_DIR` 使用 `C:\Users\ellio\.dsh\media-spike\gpu.lock`。

## 自动测试（离线、确定性）

```sh
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json --noEmit
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
node --test packages/media/test/*.test.mjs
# 2026-12-22（合并 #26 后复跑）: tests 58 / pass 58 / fail 0
```

新测试使用真实临时 SQLite、生成的小 WAV、假探针/结构分析器/语音分析器/时钟/ID；唯一真实子进程测试用 Node 自身分离父子进程验证 abort/timeout 进程树清理（不调用模型）。无网络、无模型下载、无真实推理。

## 真实 DSH 干净 profile 验收（2026-12-22）

命令：`node packages/media/eval/ticket-20-asr-read.mjs --report docs/implementation/media/ticket-20-asr-read-evidence.json`

- 隔离 profile：`C:\Users\ellio\.dsh\media-acceptance\ticket-20-asr-read`（由 clean web profile 新建，卸载/重装根 bundle 与验证-only t19-probe 插件；脚本拒绝其他 home）。结果 JSON 35 项检查全部 `passed:true`，`failures:[]`，`privacy.contentFree:true`。
- 真实媒体：提交的 `docs/implementation/media/fixtures/phase0a-fixed-speech-16k-mono.wav` 复制到隔离目录（955,564 bytes，SHA-256 `a3695580203ff4d799db68f301f7facb86fafa2b443cf23b90c6cf3d9e490143`，29,860 ms，合成双语 TTS；不是人类/噪声/长时基准）。
- 真实默认分析器：阶段 0A 的 `whisper-cli.exe` v1.9.2 CUDA 12.4 与 `ggml-large-v3-turbo-q5_0.bin`，由插件的生产 `createManagedSpeechAnalyzer` 经环境变量指向受控 C: 外部 artifact（无复制模型进 worktree）；真实 GPU 推理期间每个窗口获取/释放共享 `gpu.lock`。该验收在合并 #26（90a4d96）之后于同一提交树复跑通过；#26 已安装固定制品的自动发现由离线测试 `speech-adapter.test.mjs` 覆盖（本验收未重新下载模型）。
- 验收路径与观察（值来自 evidence JSON，不含原文/路径/token）：
  1. 真实 Host 启动后恰好 5 个 `media_*` 工具；并发声明 open/overview/read=false、search/inspect=true；Settings `copilotMedia/status` 显示 `speech.configured:true`、analyzer `whisper-cpp-cuda-sidecar@1`、model `whisper-large-v3-turbo-q5_0`、选定路线 + 5 条 not_shipped 回退；`capabilities.speechRecognition:true`、schemaVersion 2。
  2. `media_open` 真实 WAV：duration 29,860 ms，一个 audio 流；open 后 tasks=0、requests=0，无 transcript，无路径泄漏。
  3. 默认整片 `media_overview`（未 confirm）：`speechAnalysis.status='confirmation_required'`，estimate duration 29,860 ms / 1 window / 955,520 decoded bytes / ~3,986 ms 估算墙钟 / cost 0 USD / withinBudget，要求 `full_media_index`；speech coverage 0，semantic not_analyzed，无任务创建。
  4. `media_read` 窄窗口 `[0,5000)` 自动触发真实 Whisper：返回 3 条 transcript，区间 `[0,760)` / `[760,3780)` / `[3780,5000)`，16 个字符（CJK true），provenance `whisper-cpp-cuda-sidecar@1` / `whisper-large-v3-turbo-q5_0` / runId / paramsHash，confidence 0（sidecar 未提供可校准分数），basis observed；speech coverage 5,000 ms，gap `[5000,29860)`；task complete，requests 1，coverage/evidence 增长。
  5. 重复同窄窗口读：`reused:true`、`reusedFromRequestId`、items reused true、analysis covered，tasks/evidence/coverage 不增，requests +1。
  6. 带 `confirm:true` 的剩余整片读取：估算 24,860 ms，background job 创建；轮询 10 次 / 约 3.7 s 后 complete。最终 7 条 transcript（0–760, 760–3780, 3780–5000, 5000–8780, 9740–13720, 18200–25840, 26840–29020），192 个字符，CJK+Latin 均 true；speech coverage full 29,860 ms，gaps 空；2 个 runId（窄窗口 + 剩余窗口），无重复任务；evidence 增量等于新 transcript 行数，coverage +1。
  7. 完成后 `media_overview`：speechAnalysis covered、speechCoverage full、semantic.speech 7 条全部带 evidenceId/时间/analyzer；渲染包含全部转写 evidenceId 与 Speech coverage 标题。
  8. 真实分页：limit 2 + maxChars 200 + cursor 多页读完 7 条，共 7 个唯一 evidenceId，无证据/覆盖/任务新增；首页 truncated + cursor 指引。
  9. 全量缓存读重复：首次 reused false、再次 reused true；evidence/coverage/tasks 不增。
  10. `media_search` / `media_inspect` 仍返回 `unimplemented` + `MEDIA_NOT_IMPLEMENTED`，counts 不变。
  11. 清理：Host 停止后 `gpu.lock` 已释放，`whisper-cli.exe` 进程数 0，GPU used 4901 MiB（与运行前 4901 MiB 相同）。
- 局限（诚实记录）：固定合成双语 TTS 样本（非真实会议/噪声/长时）；真实运行只验证了段级时间戳；confidence 全为 0 表示 sidecar 未提供置信分；未验证 fallback 分析器（仅保留 not_shipped 原因）；模型下载/管理 UI 由合并进来的 #26 提供（并含真实下载验收记录），#20 真实验收用环境变量指向受控阶段 0A 制品而非重新下载；未做真实 Settings 页面点击（沿用 #19 的 mock React + boot HTML 检查）；真实运行器为 shell Node 启动 DSH Host 子进程（内部 Electron-as-Node）。`whisper-cli.exe` 路径/模型路径只通过验收脚本环境变量传入，未写入报告。

## 验证命令汇总

```sh
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json --noEmit
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
node --test packages/media/test/*.test.mjs
node packages/media/eval/ticket-20-asr-read.mjs --report docs/implementation/media/ticket-20-asr-read-evidence.json
git status --short
```
