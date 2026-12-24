# Spec #67 follow-up：媒体推理（g-media-infer）

- 分支：`g-media-infer`，基线 `integration/spec-67-rust-core` `47b2461`。
- 代码提交：`5f09650 feat(media): transcribe audio in the Rust worker`；契约 golden 补齐随后提交（最终分支 SHA 见交付报告）。
- 范围：H-01 的 worker 内推理适配器/audio 分析；H-04 回归保护。H-02 的 MediaAdministration 动作不在本分支。
- 结论：**H-01 部分修复，仍有未迁移推理面，不能把 H-01 标为全部完成；H-04 维持审查后已有的 fail-closed 图像出站策略，本分支未放宽。**

## 已落地

### 1. 真实 Whisper.cpp 本地转写适配器（Rust worker 内）

- 新模块 `crates/dsh-copilot-media-worker/src/media/inference.rs`：
  - `SpeechTranscriber` 是媒体核心的宿主无关 speech 端口；`WhisperCppTranscriber` 是真实生产适配器。
  - worker 以 argv 直接运行 ffmpeg 提取 16 kHz mono PCM WAV 窗口，再运行 `whisper-cli` (`-m/-f/-l/-t/-oj/-of`)；解析 whisper.cpp JSON 的 `offsets`（回退 `timestamps`），将窗口相对时间映射为规范媒体毫秒并裁剪到请求范围；限制结果文件、段数、段长和输出字节并清理临时目录。
  - 推理进程有 worker 侧超时/取消检查、有限输出捕获和失败清理；错误映射为 `MEDIA_ANALYSIS_FAILED`/现有 timeout/cancel 码，不泄露模型/源路径。
  - 适配器只由宿主拥有的 worker 环境或已选的 pinned runtime 状态创建；客户端请求/模型参数不能传路径或命令。
- 接入方式：`MediaCoreConfig.speech` 注入适配器；`MediaInspectRequest.modalities:['audio']` 在 `MediaCore::inspect_audio` 内编排，仍经原有 `media.inspect` RPC，无新工具。
- 配置解析：`DSH_MEDIA_WHISPER_CLI` + `DSH_MEDIA_WHISPER_MODEL`（可选 `_MODEL_ID/_LANGUAGE/_THREADS/_RESOURCE`），或 `RuntimeService::speech_runtime_paths` 从已安装并通过现有 pinned manifest/模型状态校验的选中 Whisper runtime/model 解析。TS `apply` 仅转发该 allowlist 环境变量到 worker，不运行推理。
- 运行时状态：`MediaRuntimeStatus.speechAvailable` 与 Settings detail 的 `speech.configured/analyzerId/model/capabilities.speechRecognition` 只在实际配置可由 worker 解析时报告 true；不再硬编码已经过时的“not migrated”。tag/speaker/semantic 仍明确不可用。

### 2. 不可变转写证据、覆盖与复用

- 成功转写在同一 SQLite 事务中追加 `media_evidence`（modality `speech`、kind `transcript`、区间、payload 文本/语言/analyzer/model）、`media_coverage`（analyzed speech，请求范围）和 `media_analysis_runs`（completed）；证据不可变，`media_read`/`media_search` 使用既有权威证据路径。
- 缓存键包含 mediaId/contentHash/streamId/range/analyzer id+version/model/language；第二次相同 inspect 从已提交证据重建 `audio.segments`，`reused:true`，不重复追加证据，也不再次调用模型。
- 无语音输出但分析已完成时记录 completed run + 空转写结果；未配置/无音轨/推理失败分别给出 `audio_not_configured`/`audio_no_stream`/`audio_analysis_failed`，保持 gap/partial 与 `coverageUnknown`，不伪造成功。取消/期限错误直接传播。

### 3. 契约与薄 TS 呈现

- `packages/contracts/src/media.ts` 与 `crates/dsh-copilot-contracts/src/media.rs` 同步新增可选 `audio` 结果（`MediaInspectAudio`/`MediaInspectAudioSegment`：evidenceId、streamIndex、startMs、endMs、text、language、analyzerId/version/model、reused）。字段可选，旧调用方/无 audio 结果兼容。
- `media_inspect` 工具渲染转写结果，明确标记为 untrusted transcript evidence；复用现有单行转义防止转写换行注入工具文本；不产生图像块。

### 4. H-04 保持

- 未修改/放宽 `OutboundPolicy` 的 fail-closed 图像门，也没有新增出站图片/音频上传。
- `host-switch.test.mjs` 的新增 audio-only 用例断言：worker 的转写请求不会查询图像 outbound policy，也不会调用 `attachments.saveImages`。

## 实际验证（最终复跑以分支最终报告为准）

| 命令 | 结果 |
| --- | --- |
| `pnpm typecheck` | exit 0（contracts/root/memory/media） |
| `pnpm test` | exit 0；contracts 输出 11 条（8 条具名测试 + 3 个类型探针）、architecture 11、memory 21、media 40，共 80 条 JS 具名测试全过；contracts golden 额外覆盖 `MediaInspectAudio*` 字段与 Rust 反序列化等价 |
| `CARGO_BUILD_JOBS=2 pnpm test:cargo`（`RUST_MIN_STACK=33554432`） | exit 0；全部 110 passed / 0 failed（contracts 6、memory-core 39、media-worker 65；含新增 2 个 JSON parser 单测、1 个 worker-core audio 契约测试；runtime_domain 断言 pinned 选中 runtime/model 路径解析） |
| `pnpm --filter dsh-copilot-media test`（单独复跑） | exit 0；40 passed / 0 failed（真实 worker 二进制 + Cordis host-switch；新增渲染测试与 unconfigured audio/host 回归断言） |
| `node packages/media/scripts/smoke-media-speech.mjs`（在 `packages/media`，operator 提供现有本机 whisper.cpp CUDA v1.9.2 `whisper-cli.exe`、large-v3-turbo q5_0 ggml、`DSH_MEDIA_WHISPER_LANGUAGE=en`） | exit 0；真实 Cordis host → 真实 release Rust worker → ffmpeg → whisper-cli。`media_inspect {modalities:['audio'], startMs:0, endMs:10000}` 返回 ok，language en，analyzer `whisper-cpp`，1 段 `[0,4560)ms` 的真实转写；`media_read speech` 可读同 evidenceId；第二次相同调用 `reused=true` 且 evidenceId 相同 |

真实 smoke 实际转写文本（测试语料为仓库内 `lecture-english-events-10s.wav`，模型/二进制来自本机已有环境，未复制进仓库）：

> Please remember to water the plants on the balcony before the meeting starts at 3 o'clock.

说明：该真实 smoke 是可选的手工/本机验收脚本，因模型约 548MB 不纳入默认 `pnpm test`；默认测试覆盖真实 worker RPC 的未配置降级、真实 ffmpeg/ffprobe 的既有路径、确定性的 speech 端口契约以及真实 Whisper JSON 解析。真实模型 E2E 结果不是 CI 跨平台门禁。

## 未达成 / 明确剩余

- **H-01 未全部修复**：仍有 whisper.cpp 之外的推理面未迁入：sherpa-onnx speaker/diarization、ONNX sound/music tag、ONNX embedding 适配器、embedding 生成/混合检索生产供应、反向 `host.infer` 的生产路径；query embedding 仍沿用“未配置→词法降级”，`semanticSearchAvailable`/tag/speaker 仍 false。
- **默认可用性**：没有随包模型；只有宿主环境配置了 Whisper 路径/模型，或用户安装/选中 pinned runtime 与模型时，speech 才可用；无模型仍诚实 `audio_not_configured`。
- **推理运行监督边界**：Whisper 子进程目前由适配器直接以 argv 启动并做超时/取消/输出预算/临时目录清理，但尚未接入 `RuntimeSupervisor` 的 GPU 串行准入/跨进程 GPU 锁与剩余 VRAM 修复；worker 停止时的现有 Job Object/进程树覆盖的是 worker 直接子进程，未额外验证 CUDA 后代进程清理。
- **并发**：`inspect_audio` 在推理期间仍持有 `MediaCore` 的 SQLite 连接锁，其他需要该连接的 worker 调用会等待；取消信号仍可中断模型子进程。后续可把推理移出写锁/事务并保留幂等性。
- 本分支没有重跑真实 DSH clean-profile Electron 全链路；真实模型验收走 Cordis harness + 真实 worker 二进制。未做跨平台/Node ABI/签名验证。
- H-02 的 `MediaAdministration.index/analyze/music/inspectDelivery` 未实现；H-01 整体、H-05 黄金逐条等价、H-06/H-07 等既存 blocker 不因本分支消失。

## 改动文件

- Rust：`crates/dsh-copilot-media-worker/src/media/{inference.rs,mod.rs,sidecar.rs}`、`src/runtime/service.rs`、`src/server.rs`、`tests/{media_domain.rs,runtime_domain.rs}`；`crates/dsh-copilot-contracts/src/media.rs`。
- TS：`packages/contracts/src/media.ts`、`packages/media/src/{index.ts,tools.ts}`、`src/infrastructure/media-worker/supervisor.ts`、`test/host-switch.test.mjs`、`test/audio-inspect-render.test.mjs`、`scripts/smoke-media-speech.mjs`。
- 文档：本文件与 `docs/architecture/media-{core,host-switch,runtime}-migration.md` 的当前能力/剩余边界同步。
