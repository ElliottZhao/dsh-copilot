# 阶段 0B 决策记录：本地声音/音乐标签、embedding 与可选音频 LLM 运行时验证

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：真机 spike 完成并记录（2026-12-22）；这是验证性决策记录，**不是已交付产品能力**。
- 对应：GitHub #18（父规格 #16 阶段 0）；分支 `ticket-18-phase0b-labels-llm`，工作树 `.agents/worktrees/ticket-18-phase0b-labels-llm`。
- 原始证据：本目录 [`phase0b-evidence.json`](./phase0b-evidence.json)（摘要）与 [`phase0b/raw/`](./phase0b/raw/)（逐次运行原始 JSON，含每秒 GPU/RSS 采样、标签分数、embedding 向量与全部步骤计时）。
- 复现脚本与固定夹具：[`phase0b/scripts/`](./phase0b/scripts/)、[`phase0b/fixture/master48k.wav`](./phase0b/fixture/master48k.wav)。
- 约束遵守：未安装、未调用 Python/conda 做推理；未把 MUQ-JEV、MT3、MERT、MuQ 等重音乐模型列为默认（所有下载/缓存/运行时都在 `C:\Users\ellio\.dsh\media-spike\phase0b` 下，仓库仅保留小夹具、脚本和 JSON 证据）；未改动全局设置、issue 或 label。

## 1. 结论（TL;DR）

| 领域 | 选定路线 | 回退 |
|---|---|---|
| 本地声音/事件标签 | **AST（`onnx-community/ast-finetuned-audioset-10-10-0.4593-ONNX`，`model_quantized.onnx`，527 类 AudioSet 标签）经 `onnxruntime-node` DirectML 执行，显式选择独显适配器（本机 `deviceId: 1`）** | DirectML 不可用/枚举失败 → 同一 AST q8 在 CPU；AST 路线故障 → CLAP zero-shot（或仅 CLAP embedding），不静默假装有标签 |
| 音频/文本 embedding | **LAION CLAP `larger_clap_music_and_speech`（`Xenova/larger_clap_music_and_speech` 的组合 `onnx/model_quantized.onnx`，q8，205MB，512 维）经 DirectML 独显；同一文件同时用于 zero-shot 与 audio/text embedding；文本查询需宿主先译为英文** | 同一 CLAP q8 组合模型在 CPU；若只用音频塔 embed 则用独立 `audio_model_quantized.onnx` + `text_model_quantized.onnx` 的 CPU 路线（其 audio 塔在 DML 上原生崩溃，不默认）。模型不可用时不做 embedding 检索并明示覆盖未知。不混用不同模型/精度/后端向量 |
| 可选音频 LLM（自然语言音频问答/描述） | **NO-GO：v1 不启用。** Qwen3-ASR-0.6B 仅用于验证 `input_audio` 运行时可行性（是语音 ASR，不是通用音频问答）；通用音频 LLM 的质量/运行时未验证，留待后续可选 opt-in。 | v1 继续用 Whisper 转写（#17 路线）+ AST/CLAP 标签/embedding；可选音频 LLM 默认不下载、不启动。若未来启用：仅显式确认下载，按 §6.3 的暂定硬预算（单并发、显存余量、超时、降级为既有证据并标 coverage unknown）。 |

两条默认路线均为**按需加载的进程内 ONNX 推理**，由插件 worker 持有；不可把本记录当作「已集成」——宿主接线、asar 打包和配置页均不在本票范围。

## 2. 环境与边界

- 机器：Windows 11 x64（10.0.26300），Intel i7-14650HX（24 逻辑线程），约 32GB RAM；NVIDIA GeForce RTX 4060 Laptop GPU 8188MiB，驱动 591.74，compute capability 8.9；观测时桌面/其他进程常驻占用约 4.85GiB，**空闲约 2986MiB**（nvidia-smi 实测；不同时刻有波动）。另有 Intel UHD Graphics 核显。
- 宿主：DSH 宿主为 Electron 44.11.5 / Node 24.22.3 / V8 15.2；shell Node 为 v26.14.0；ffmpeg/ffprobe 9.0.1。
- Electron 44 验证方式：用已安装的 `D:\DeepSeek Harness\DeepSeek Harness.exe` 加 `ELECTRON_RUN_AS_NODE=1` 直接运行同一基准脚本，`process.versions.electron` 实测 `44.11.5`、`process.versions.node` 实测 `24.22.3`。**没有在完整 Electron GUI/主进程 + asar 打包环境中集成验证**。
- 磁盘：开工时 C: 约 24GB 可用、D: 约 0.84GB 可用（未向 D: 或仓库写入模型/运行时）。结束时 C: 剩余 8.1GiB（8,685,604,864 B，测后清理了本次的运行时 zip/解压目录与未使用顶层 onnxruntime-node 1.31.1 副本；测量过程中最低观测约 5.6GB，未低于 4GB）；`C:\Users\ellio\.dsh\media-spike\phase0b` 共占用约 2.32GB（2,324,289,376 B：models 1.52GB + npm node_modules 487MB + llama-node 304MB + audio 8MB + out 3MB，清理后；见 §6）。所有 npm 缓存、HF 缓存、下载 zip、解压产物、临时音频都在该目录。
- 无 Python/conda：推理只用 Node/Electron + 预编译 `.node`/`.exe`；未安装任何 Python 包，未修改 PATH/注册表/全局设置。
- GPU 串行准入：每个真实 GPU 推理在 `C:\Users\ellio\.dsh\media-spike\gpu.lock` 上用原子 `mkdir` 抢锁（见 `scripts/with-gpu-lock.sh`），3 秒退避，>45 分钟视为 stale，trap 释放；#17 同时测量 Whisper/sherpa 共用本机，因此严格串行。每个 GPU 运行后释放锁并检查 nvidia-smi 回到基线、无遗留子进程。测量期间有并行的网络下载（下载不占 GPU），没有与 #17 的 GPU 推理并发。

## 3. 固定音频夹具与真值

- 生成方式：PowerShell 5.1 `System.Speech.Synthesis.SpeechSynthesizer`，voice `Microsoft Zira Desktop`（已安装；另有 Huihui），Rate 0，输出 22050Hz mono TTS：
  > "Please remember to water the plants on the balcony before the meeting starts at three o clock."
  （TTS 原始时长 5.36322s，`tts.wav` 236,564 B）
- 用 ffmpeg 9.0.1 重采样到 48kHz mono s16le 并拼成固定 10.24s master：
  - 0.00–5.36s：上述 TTS 语音；
  - 5.36–7.36s：440Hz 正弦音（`sine=frequency=440:sample_rate=48000:duration=2`，volume 0.3，delay 5360ms）；
  - 7.36–8.60s：白噪声（`anoisesrc=color=white:amplitude=0.08`，volume 0.6，delay 7360ms）；
  - 8.60–10.24s：静音。
  - `volumedetect` 全片 mean −22.1dB / max −3.5dB；`master48k.wav` = 983,118 B，sha256 `bf74ceeed860a1a9a73c30ed00e19f1dff61718e12de868933ee769fe6ca3a6a`（提交于 `phase0b/fixture/master48k.wav`）；派生 `master16k.wav` = 327,758 B，sha256 `22104352d986701c96470b4878c64453daa41e6bccfde9429b5eee57391227f1`。复跑 `make-sample.sh` 可重现同构夹具，但 `anoisesrc` 使用默认随机种子：实测重新生成与原夹具大小相同（983,118 B），59,501 / 491,537 个采样不同、最大绝对差 3135，差异全部从 7.36s 噪声段开始（语音/纯音段一致）。**因此逐位复现必须使用提交的 `fixture/master48k.wav`（sha256 bf74…a6a）；脚本用于重现同构输入，不能保证噪声样本逐位一致。**
- 分段夹具（同一 master 的区间切片，ffmpeg `-ss/-t`）：`speech` 0–5.36s、`tone` 5.36–7.36s、`noise` 7.36–8.60s、`silence` 8.60–10.24s；按 16k 和 48k 分别输出 WAV 与 f32le。benchmark 读 `.f32` 原始 Float32 波形直接喂 processor（不经过 transformers.js 的 Node 音频解码，因为其 Node 环境没有 AudioContext）。
- 真值性质：这是可复现的本地 TTS 合成语音 + 合成纯音/白噪/静音，并非人类录音或真实音乐；足以验证标签**合理性**（speech/tone/static/silence 能否被分辨），**不验证**真实音乐曲风/乐器标签的准确率、噪声鲁棒性、时间定位精度或自然语音 WER。
- 复现：`powershell -NoProfile -ExecutionPolicy Bypass -File phase0b/scripts/make-sample.ps1 -OutDir <dir>` 生成 `tts.wav`；`bash phase0b/scripts/make-sample.sh <dir>` 生成/校验全部派生文件（WAV 编码为 16-bit PCM `pcm_s16le`；ffmpeg 9.0.1）。

## 4. 候选清单（精确版本、来源、哈希、许可证、大小、依赖）

### 4.1 运行时

| 组件 | 安装/实际使用版本 | 来源 | 大小 | 许可证 | 备注 |
|---|---|---|---|---|---|
| `onnxruntime-node`（直接顶层安装） | 1.31.1 | npm registry（tarball `https://registry.npmjs.org/onnxruntime-node/-/onnxruntime-node-1.31.1.tgz`） | npm 报告解包 307,626,018 B；`onnxruntime-node/` 目录 294 MiB（全平台预编译） | MIT | 已安装但基准实际加载的是下一行（transformers.js 4.3.2 的嵌套依赖） |
| `onnxruntime-node`（**实际执行**） | 1.30.0 | 随 `@huggingface/transformers@4.3.2` 依赖解析到 `node_modules/@huggingface/transformers/node_modules/onnxruntime-node` | 目录 301,068,136 B（含嵌套的 onnxruntime-common 等）；Windows x64 文件：`onnxruntime.dll` 31,736,672 B、`DirectML.dll` 18,527,544 B、`dxcompiler.dll` 17,986,400 B、`onnxruntime_binding.node` 358,200 B | MIT | Windows x64 预编译 EP：CPU + DirectML（+实验 WebGPU）；**无 CUDA**。`binding.napi_versions=[6]` |
| `@huggingface/transformers` | 4.3.2 | npm registry（`https://registry.npmjs.org/@huggingface/transformers/-/transformers-4.3.2.tgz`） | npm 报告解包 9,990,867 B；`node_modules` 全量（含 sharp、onnxruntime 两份等）实测 768 MiB | Apache-2.0 | 只用于 processor/模型会话封装；不安装 Python；依赖 `sharp ^0.35.4`、`onnxruntime-node 1.30.0`、`onnxruntime-web 1.31.0-dev`、`@huggingface/jinja`、`@huggingface/tokenizers` |
| `@fugood/llama.node` | 1.8.0 | npm registry（`https://registry.npmjs.org/@fugood/llama.node/-/llama.node-1.8.0.tgz`） | npm 报告解包 26,733,980 B；主包 `node_modules/@fugood/llama.node` 28 MiB | MIT | N-API 绑定；`BuildInfo = {number:"13151", commit:"f7c9e79"}`；平台子包：`@fugood/node-llama-win32-x64@1.8.0` 14.6MiB、`-win32-x64-vulkan` 49.5MiB、`-win32-x64-cuda` 174.8MiB（npm 报告解包大小；安装目标目录与 sha256 见 evidence JSON） |
| llama.cpp 官方预编译 | tag **b13604**（GitHub release published 2026-12-22T11:45:41Z；commit/资产见 release JSON） | `https://github.com/ggml-org/llama.cpp/releases/tag/b13604` | `llama-b13604-bin-win-cuda-12.4-x64.zip` 407,689,880 B；`cudart-llama-bin-win-cuda-12.4-x64.zip` 391,443,627 B；`llama-b13604-bin-win-vulkan-x64.zip` 31,132,407 B；`win-cpu-x64.zip` 27,749,871 B（未下载） | llama.cpp MIT；CUDA runtime zip 是 NVIDIA 运行库再分发（zip 内 license 文件为准） | 官方 GitHub API `digest`：CUDA zip `sha256:0e358789...`、cudart `sha256:8c79a9b2...`、vulkan `sha256:9abf9b95...`（完整值及下载后本地 sha256 见 evidence JSON） |

### 4.2 ONNX 模型

| 模型/文件 | 大小（B） | sha256（HF LFS oid，全量） | 许可证 | 来源/revision |
|---|---|---|---|---|
| AST `onnx-community/ast-finetuned-audioset-10-10-0.4593-ONNX` → `onnx/model_quantized.onnx`（q8/int8） | 90,592,065 | `65116d63d3a34eae4dbb9c403e0f2dd48ef5c576aa38eb4e298e15c5c3d5f741` | 原模型 **BSD-3-Clause**（MIT/ast… 卡）；**ONNX 转换仓未声明独立 license**（仅 `base_model` 标签） | `https://huggingface.co/onnx-community/ast-finetuned-audioset-10-10-0.4593-ONNX`，repo sha `2fe67046c486b8b8bc90a7b469239b2dec822f72`；base MIT 模型 sha `f826b80d28226b62986cc218e5cec390b1096902` |
| AST 其它档（未作为默认下载） | fp32 346,659,433；fp16 173,471,361；`model_q4.onnx` 60,015,643；`model_q4f16.onnx` 51,388,564；`model_bnb4.onnx` 54,707,755 | fp16 `910808cad2642170d7606326e0615c02a86fdce047767b8cd7106f11c5e9c6b9`；fp32 `249b5772…`（全量见 evidence JSON） | 同上 | 同仓 |
| CLAP `Xenova/larger_clap_music_and_speech` → `onnx/model_quantized.onnx`（zero-shot 组合模型） | 204,941,195 | `1118620d1f8c0585e8aff047f5ca464f6b4618dafa0422b4125a7f4beb05f191` | 原模型 **Apache-2.0**（laion/larger_clap_music_and_speech 卡）；**Xenova 转换仓未声明独立 license**（仅 `base_model` 标签） | `https://huggingface.co/Xenova/larger_clap_music_and_speech`，repo sha `e9fd5ac1dbf3280936a7fc3ec8a020453ff184db`；base sha `195c3a3e68faebb3e2088b9a79e79b43ddbda76b` |
| CLAP → `onnx/audio_model_quantized.onnx`（音频塔，embedding） | 78,155,433 | `021dd4fb962b4ed20cc3a6730b09e0ccf9f9c49931047032118a3b64828513a6` | 同上 | 同上 |
| CLAP → `onnx/text_model_quantized.onnx`（文本塔，embedding/query） | 126,603,262 | `8f9f29c5f6adee917553d4b3a70729c731c0d18b88efca0ae67c1a1fc278f3b6` | 同上 | 同上 |
| CLAP 其它档（未作为默认下载） | fp16：组合 394,703,466 / audio 143,432,227 / text 251,029,088；fp32：组合 783,395,985 / audio 281,749,092 / text 501,513,769 | fp16 audio `7445c5f8…`、fp16 text `79da7538…`、fp16 组合 `d7fd63b9…`；全量见 evidence JSON | 同上 | 同仓 |

### 4.3 音频 LLM 候选模型（可选验证）

| 模型/文件 | 大小（B） | sha256（HF LFS oid） | 许可证 | 来源/revision |
|---|---|---|---|---|
| `ggml-org/Qwen3-ASR-0.6B-GGUF` → `Qwen3-ASR-0.6B-Q8_0.gguf` | 804,749,536 | `05c9e10cecb37f6fc0cac0e786195dba82f12c15021f0b8a09473dbf3b6f090d` | Apache-2.0（GGUF 仓与 base `Qwen/Qwen3-ASR-0.6B` 卡均为 apache-2.0） | `https://huggingface.co/ggml-org/Qwen3-ASR-0.6B-GGUF`，repo sha `b98bf4381df3b400b929dcaff0dc83b6dafe221b` |
| 同仓 → `mmproj-Qwen3-ASR-0.6B-Q8_0.gguf` | 214,392,544 | `3b5e371a03e7d14bc1b5a66f38ff3c5eec3a99b3f96deb72b3814da9adafb16d` | Apache-2.0 | 同上；Q8_0 主模型 + Q8_0 mmproj 合计 1,019,142,080 B（约 972MiB） |
| 同仓 BF16 档（未下载） | 主 1,509,343,456；mmproj 378,575,584 | 见 evidence JSON | Apache-2.0 | 同仓 |
| 研究笔记中的 LFM3-Omni-2B Q4_K_M（**未下载、未验证**） | 主 1,099,630,080；mmproj 291,586,720（总计约 1.33GiB） | `Q4_K_M` 组合；来源 `LiquidAI/LFM3-Omni-2B-GGUF` | LFM Open License v1.0（非 OSI；年收入门槛） | 本票因带宽/时间预算未下载；不把它写成已验证可用；研究笔记亦指出当时 llama.cpp multimodal 列表尚未列 `lfm3` |

依赖关系小结：`@huggingface/transformers@4.3.2` → `onnxruntime-node@1.30.0`（实际 EP 提供者）；`@fugood/llama.node@1.8.0` → 平台子包（native binary 单 `.node` 文件，需同目录依赖/系统驱动）；官方 llama.cpp 是独立 `.exe` + DLL，不依赖 Electron ABI 或 Node；所有模型文件由插件/脚本显式下载并校验 sha256，不经 pip/conda。

## 5. ONNX Runtime：CPU vs DirectML 实测

### 5.1 AST 音频标签（`audio-classification`，固定 10.24s 窗口）

每个组合独立子进程；加载后 warmup 1 次，然后每段音频计 3 次取中位数（下表为 ms）；DML 列同时注明 `deviceId`。RSS 是进程 `process.memoryUsage().rss` 峰值（包含 Node/V8 与模型权重）；GPU 是整卡 `nvidia-smi memory.used` 的 250ms 采样峰值相对本进程启动前基线的差值（基线约 4971MiB，被桌面/其他程序占用；不是进程级精确归因）。

| 组合 | 加载 ms | warmup ms | master(10.24s) | speech(5.36s) | tone(2.0s) | noise(1.24s) | silence(1.64s) | RSS 峰值 MiB | RSS dispose 后 MiB | GPU 峰值 MiB（Δ） |
|---|---|---|---|---|---|---|---|---|---|---|
| Node 26 CPU q8 | 310.3 | 1379.2 | 1487.3 | 1254.5 | 1422.7 | 1497.0 | 1333.9 | 419.5 | 198.1 | 4971（0） |
| Node 26 DML q8 `deviceId:1`（独显） | 855.0 | 1766.8 | 108.9 | 106.7 | 96.9 | 88.2 | 84.1 | 390.9 | 297.9 | 5441（+470） |
| Node 26 DML q8 **默认 deviceId 0（踩坑）** | 903.1 | 67922.6 | 3022.1 | 3005.6 | 2929.3 | 2938.7 | 2998.6 | 669.3 | 659.5 | 4971（0） |
| Electron 44 CPU q8（Node 24.22.3） | 716.4 | 1442.9 | 1739.2 | 1668.5 | 1441.9 | 1408.8 | 1323.7 | 477.3 | 264.6 | 0 |
| Electron 44 DML q8 `deviceId:1`（Node 24.22.3） | 1026.2 | 1974.6 | 150.3 | 147.6 | 109.9 | 107.7 | 118.7 | 441.2 | 362.0 | 5425（+454） |

注：加载耗时对于已缓存模型的首次/后续进程略有差异；CPU 数值在不同时间受其他负载影响（Node 26 首轮 warmup 1379ms vs Electron 1441–1739ms）。每段 3 次完整计时与所有步骤在 evidence JSON。

**标签合理性**（top-5/6，概率为 softmax，仅表示分析器分数，校准未验证）：

- CPU q8：
  - speech：`Speech` 0.8071、`Speech synthesizer` 0.0989、`Narration, monologue` 0.0195、`Male speech, man speaking` 0.0105、`Television` 0.0068；
  - tone：`Sine wave` 0.9555、`Chirp tone` 0.0176、`Tuning fork` 0.0049、`Beep, bleep` 0.0031；
  - noise：`Static` 0.5465、`White noise` 0.1623、`Pink noise` 0.0809、`Speech` 0.0312、`Music` 0.0254；
  - silence：`Silence` 0.3254、`Music` 0.0806、`Sound effect` 0.0591、`Speech` 0.0298（注意静音片段并非高置信；模型会给出低分干扰类）；
  - master 混合：`Sine wave` 0.3198、`Speech` 0.2729、`Busy signal` 0.1803、`Dial tone` 0.1261、`White noise` 0.0363、`Sidetone` 0.0118。
- DML `deviceId:1` q8：speech `Speech` 0.8156、tone `Sine wave` 0.9555、noise `Static` 0.5689 / `White noise` 0.1581、silence `Silence` 0.3344、master `Sine wave` 0.3618 / `Speech` 0.2445 —— 与 CPU 标签排序一致，数值差在量化/EP 数值顺序范围内。
- 解读：AST 能合理区分合成语音、纯音、白噪、静音；但它是**片段级 clip-level 分类**（固定 10.24s 输入，不足补零/超出截断），不是强监督 SED；混合片段 top1 只给出单个显著类，出现 “Busy signal/Dial tone” 等相近类，不能把这些分数当作精确事件起止或真实曲风/音乐识别。生产中必须用滑窗并只把标签归属到窗口（带窗口/采样信息），不得声称精确边界。

**DirectML 适配器陷阱（重要）**：不指定 `deviceId` 时 `onnxruntime-node` 的 DML 默认用了 DXGI 适配器 0（本机是 Intel 核显/UMA）：会话创建成功、GPU 显存占用不变（peak 4971 = 基线），但延迟反而比 CPU 慢约 2 倍（~3.0s vs ~1.4s），RSS 多 ~250MB（共享内存）。显式 `session_options.executionProviders = [{name:"dml", deviceId:1}]` 后才命中 NVIDIA RTX 4060（独立 GPU，Δ约 450–470MiB，单次 ~0.09–0.11s，快约 12–16 倍）。**产品端不能硬编码“DML=独显”或写死 1**：必须在初始化时枚举 DXGI 适配器/用 driver/device 名称选择 discrete GPU（或给出配置项并回退 CPU），并检查实际显存增量/吞吐，否则会静默退化为比 CPU 更慢的核显路径。

**清理**：每个进程 `dispose()` 后测 RSS，随后自然退出；nvidia-smi 在下一次采样回到 ~4971MiB 基线（±16MiB 波动归因于其他进程），无残留 node/ORT 进程。DML 的 GPU 显存是进程退出后归还；同进程 dispose 后立刻重载是否完全释放未单独验证（建议插件运行时以 worker 进程退出作为硬清理边界）。Electron 44 的 Node 24.22.3 与 shell Node 26.14.0 均成功加载同一 `onnxruntime_binding.node`（N-API v6），未重新编译。

### 5.2 CLAP zero-shot 与 embedding（q8，CPU vs DML `deviceId:1`）

**zero-shot（`pipeline('zero-shot-audio-classification', ClapModel)`，模板 "This is a sound of {}."；4 个候选标签：`speech`、`a pure tone beep`、`white noise`、`silence`）**：CPU / DML1 均已跑通，每个后端独立进程，warmup 1 次后每段计时 3 次取中位数。

| 组合 | 加载 ms | warmup ms | master | speech(5.36s) | tone | noise | silence | RSS 峰值 MiB | dispose 后 RSS MiB | GPU 峰值 MiB（Δ） |
|---|---|---|---|---|---|---|---|---|---|---|
| Node 26 CPU q8 | 6744.8 | 631.1 | 567.7 | 717.7 | 578.4 | 480.4 | 649.4 | 531.4 | 364.3 | 5018（0） |
| Node 26 DML q8 deviceId 1 | 7230.9 | 2876.6 | 150.4 | 152.0 | 164.7 | 131.4 | 138.3 | 578.8 | 477.6 | 5426（+408） |
| Electron 44 CPU q8 | 22186.3 | 3376.1 | 3937.1 | 4243.7 | 4314.7 | 5430.2 | 4360.1 | 537.1 | 228.6 | 5038（+20，其他进程噪声） |
| Electron 44 DML q8 deviceId 1 | 32628.2 | 9143.1 | 1126.3 | 1112.8 | 1032.3 | 1053.3 | 1169.9 | 619.3 | 403.6 | 5790（+483） |

（同一脚本在不同时间运行受共享机器上的其他 CPU/GPU 负载、功耗/散热影响很大；Electron 轮次的延迟明显高于 Node 轮次，但结果与标签一致且未崩溃。绝对值只用于数量级判断，不应当作产品 SLA。）

**CLAP zero-shot 标签合理性**（4 类 softmax，只表示模型在该 prompt 集上的分数）：Node CPU：master→speech 0.9863，speech→speech 0.9832，tone→a pure tone beep 0.9654，noise→white noise 0.9953，silence→silence 0.9622；Node DML1：master→speech 0.9204（a pure tone beep 0.0654），speech→speech 0.9777，tone→a pure tone beep 0.9756，noise→white noise 0.9970，silence→silence 0.9651。Electron 轮次 top-1 完全相同。5/5 段 top-1 与真值类别一致；但这是 4 候选的封闭小集合，prompt 用词敏感，不能外推为开放标签/真实音乐标签的准确率。

**embedding 路线 A：独立塔 `audio_model_quantized.onnx` + `text_model_quantized.onnx`**：

- CPU q8（Node 26）：加载 processor 186.7ms + audio 模型 10,243.4ms + text 模型 2,468.8ms；音频 embedding 每次（单 clip，10.24s 内）中位数：master 2404.6、speech 1903.1、tone 1950.3、noise 2747.6、silence 2189.4 ms；文本塔 5 条 query 三次 [649.3, 615.6, 503.1] ms（CPU 上也偏慢）。RSS 峰值 475.4MiB，load 后 405.7MiB，dispose 后 290.8MiB；GPU Δ=0。输出 512 维，audio_embeds 与 text_embeds 形状均为 [1,512]/[5,512]。
- **DML q8 失败（保留证据）**：同一脚本以 deviceId:1 运行 `ClapAudioModelWithProjection.from_pretrained(..., onnx/audio_model_quantized.onnx)` 时，Node 进程在模型加载阶段**无 JS 异常、原生退出码 5**，没有任何 JSON 输出；stderr/stdout 只有锁日志。debug 日志（`out/clap_embed_dml_debug.log`）停在 “processor loaded” 之后，确认崩溃发生在 audio 模型加载；同一 debug 脚本单独加载/推理 `text_model_quantized.onnx` on DML1 成功（加载约 3.3s，2 条文本一次推理约 2.65s，dispose 正常）。根因未定位（疑似 ORT 1.30 的 DirectML 对该图/会话创建的 native 崩溃；未尝试 fp16/fp32 音频塔 DML，也不臆断其可用）。

**embedding 路线 B（选定）：组合 `ClapModel`（`onnx/model_quantized.onnx`，205MB）同时输出 audio_embeds [1,512]、text_embeds [5,512]、logits_per_audio**。同一文件也可用于 zero-shot，且 DML1 上可运行：

| 组合 | 加载（processor+tokenizer / model）ms | master | speech | tone | noise | silence | RSS 峰值 MiB | dispose 后 RSS MiB | GPU Δ MiB |
|---|---|---|---|---|---|---|---|---|---|
| Node 26 CPU q8 | 371.8 / 24395.3 | 3185.2 | 3045.4 | 3153.7 | 3161.1 | 2749.4 | 452.8 | 252.7 | 0 |
| Node 26 DML1 q8 | 1112.1 / 28840.3 | 347.8（见注） | 692.8 | 666.3 | 757.2 | 752.6 | 523.6 | 392.3 | +408 |
| Electron 44 DML1 q8 | 527.3 / 27610.7 | 484.7 | 750.8 | 891.2 | 753.6 | 702.1 | 585.0 | 402.8 | +409 |

注：master 的 3 次实际为 [3582.7, 347.8, 312.4]ms：第一次含约 3.2s 的一次性图编译，之后 0.31–0.35s；其它 clip 的第一次已含在 warm 之后。每个 combined forward 同时编码 1 个音频 + 5 条文本 query；表中是每段音频 3 次的**中位数**。

- **Audio→Audio cosine（DML1 combined）**：master↔speech 0.6627、master↔tone 0.4402、master↔noise 0.0560、master↔silence 0.2258；speech↔tone 0.1272、speech↔noise −0.0623、speech↔silence 0.0729；tone↔noise 0.3311、tone↔silence 0.3392、noise↔silence 0.2656；同段=1。语音与噪声近零/负相关、混合段与语音较高，符合“相似片段”直觉；这支持把 audio embedding 用于“相似片段/同一声音”检索，但样本只有 5 段合成音频。
- **Text→Audio cosine（DML1 combined；每格为 cosine）**：
  - `a person speaking a sentence`：master 0.2732、speech 0.1341、tone 0.2861、noise 0.0378、silence 0.2859 → **speech 不是 top-1**（tone 0.2861 / silence 0.2859 极接近），失败。
  - `a pure tone beep`：tone **0.5216**、silence 0.3056、master 0.2531、noise 0.1755、speech 0.0128 → top-1 正确。
  - `white noise`：noise **0.3440**、tone 0.3020、silence 0.2735、master 0.1312、speech 0.0554 → top-1 正确但 margin 小（CPU combined 上 tone 0.2681 > noise 0.2534，EP 间排序翻转；独立塔 CPU 上 silence 0.4181 > noise 0.3758）。
  - `silence`：silence **0.5235**、tone 0.2765、master 0.2375、noise 0.2003、speech 0.0712 → top-1 正确。
  - `music`（夹具无音乐；负例/干扰 query）：silence 0.2681、tone 0.2101、noise 0.1381、master 0.1070、speech 0.0491 → 最高是 silence；**不能**据此判断音乐识别质量。
- **数值一致性**：同一 clip 的 audio embedding CPU combined vs DML1 combined cosine = master 0.96809、speech 0.99948、tone 0.99982、noise 0.99990、silence 0.99996；combined vs standalone(audio_model) CPU cosine = 0.99252–0.99995；text embeddings CPU vs DML1 cosine = 0.97375–0.99673。**不是逐位一致**：不同 EP/模型文件不能在同一向量索引中混用；缓存键必须含模型文件/哈希、dtype 与执行后端（或切换后端时重建索引）。

**CLAP 结论**：zero-shot 在 4 个明确标签上表现很好；但自然语言文本 query 的 raw cosine 检索对措辞、EP 与模型文件敏感，不能直接当可靠标签器/检索器；audio-to-audio embedding 相似度符合直觉。默认 embedding 选**组合 ClapModel q8 on DML1**（可用且与 zero-shot 共用 205MB 权重），而不是在 DML 上会原生崩溃的独立 audio 塔；CPU 回退可用两种形式。DML 默认不选独立 audio 塔。

**清理**：以上每个成功进程 dispose 后 RSS 下降（见各表）、退出后 GPU 回到基线（5018–5033MiB，波动来自其他程序），锁释放后无遗留 node 进程；CLAP 失败 DML 进程退出码 5 且 GPU 也回到基线，锁仍由 trap 正确释放。

## 6. 可选音频 LLM 运行时尝试：`@fugood/llama.node` 与官方 llama.cpp

### 6.1 @fugood/llama.node 1.8.0（N-API，进程内）

- 安装后变体可用性：`default`（CPU）与 `vulkan` 的 npm 平台包安装成功；`cuda` 平台包也已安装（`index.node` 183,252,992 B），但直接 `require('@fugood/node-llama-win32-x64-cuda')` 得到 `ERR_DLOPEN_FAILED The specified module could not be found`。检查二进制依赖字符串包含 `cublas64_12.dll`、`cublasLt64_12.dll`、`cudart64_12.dll`、`nvcuda.dll`，即包内不自带 CUDA runtime；把 cudart DLL 目录加入进程 PATH 后重试（见下）。
- 设备枚举：`getBackendDevicesInfo('default')` → 仅 CPU；`getBackendDevicesInfo('vulkan')` → `Vulkan0`（Intel RaptorLake-S Mobile Graphics，type=igpu，17,037,545,472 B）、`Vulkan1`（NVIDIA GeForce RTX 4060 Laptop GPU，type=gpu，8,342,470,656 B）、CPU。**默认按序取第一个 GPU 会落到 Intel 核显**，脚本显式传 `devices: ["Vulkan1","CPU"]`（`loadModel` 的 `devices` 选项），`getUsedDevices()` 返回 `["Vulkan1","CPU"]`。
- 模型与输入：`Qwen3-ASR-0.6B-Q8_0.gguf` + `mmproj-Qwen3-ASR-0.6B-Q8_0.gguf`，`n_ctx 4096, n_batch 512, n_ubatch 512, n_threads 8, n_gpu_layers 99 (GPU) / 0 (CPU), flash_attn_type "auto"`；音频 `speech16k.wav`（固定夹具的语音段，5.36s）。`initMultimodal` 返回 `true`、`getMultimodalSupport() → {vision:false, audio:true}`。用 `messages` 的 `input_audio` 部件提交。
- 关键限制/失败证据：`input_audio: {format:"wav", data: base64}`（官方类型允许的 base64 形式）在 completion 阶段失败：`"File does not exist or cannot be opened"`（`llama_node_default_b64_fail.json`；loadModel 485.6ms / initMultimodal 197.2ms 均已成功，说明是音频媒体解析路径问题）；改用 `{format:"wav", url: AUDIO绝对路径}` 后所有成功路线正常。**产品集成必须把音频写成受控临时文件并以 `url` 传递，不要把 base64 当文件路径；若上游修复 data 形式再重测。**

| 变体（设备） | 结果 | loadModel ms | initMultimodal ms | completion 1 / 2 ms | 输出文本 | GPU 峰值 MiB（Δ基线4863） | RSS 峰值 / release 后 MiB |
|---|---|---|---|---|---|---|---|
| default（CPU，n_gpu_layers=0，url 文件） | ✅ 成功 | 681.0 | 481.0 | 3072.9 / 424.1 | `language English<asr_text>Please remember to water the plants on the balcony before the meeting starts at three o'clock.` | 4863（0） | 1526.0 / 72.7 |
| default（CPU，base64 data） | ❌ `File does not exist or cannot be opened` | 485.6 | 197.2 | — | — | 4846（0） | 1395.9 / 72.0 |
| vulkan（Vulkan1+CPU，mmproj `use_gpu:true`） | ❌ `Failed to evaluate chunks` | 2762.7 | 585.6 | — | — | 5830（+967） | 1973.6 / 210.5 |
| vulkan（Vulkan1+CPU，mmproj `use_gpu:false`） | ✅ 成功 | 1116.9 | 520.9 | 10012.4 / 460.0 | 同上（完全一致） | 5530（+667） | 1787.1 / 187.6 |
| cuda（CUDA0+CPU，官方 cudart 12.4 DLL，Node 26） | ✅ 成功 | 691.1 | 243.5 | 594.7 / 288.6 | 同上（完全一致） | 6417（+1554） | 1704.7 / 523.6 |
| cuda（CUDA0+CPU，官方 cudart 12.4 DLL，**Electron 44**） | ✅ 成功 | 594.4 | 222.6 | 559.5 / 266.9 | 同上（完全一致） | 6385（+1522） | 1796.8 / 599.6 |
| default CPU（**Electron 44**） | ✅ 成功 | 546.9 | 221.7 | 2849.4 / 455.8 | 同上（完全一致） | 4863（0） | 1594.9 / 142.4 |

- 失败分析：Vulkan 变体把 mmproj 也放 GPU 时，native 日志：`NVVM compilation failed: 3` → `ggml_vulkan: compute pipeline creation failed for matmul_f16_f16acc_aligned_1: vk::Device::createComputePipeline: ErrorUnknown` → `mtmd_encode_chunk: error: ...` → `failed to encode audio slice`，随后 JS 层报 `Failed to evaluate chunks`。把 mmproj 留在 CPU（`use_gpu:false`）后，同一 Vulkan1 上 LLM 解码成功；但音频编码在 CPU 很慢：首轮 prompt 9216.6ms / 97 tokens，生成 21 tokens 用时 763.5ms（27.5 tok/s）；第二轮（同一 prompt 缓存）460ms，predicted 21 tokens 407.8ms（51.5 tok/s）。可见「Vulkan GPU 音频编码」当前失败，Vulkan 成功路线实际是混合：音频塔 CPU + LLM Vulkan。GPU 延迟收益相对 CPU 解码并不显著（第二轮 460ms vs CPU 424ms），但 CPU 首轮更短（3.07s vs 混合 10.01s）。
- CPU default 详细 timing：run0 `prompt_n 97, prompt_ms 2646.2, predicted_n 21, predicted_ms 400.2 (52.5 tok/s)`，tokens_evaluated 118, tokens_predicted 21；run1 `predicted_ms 380.3 (55.2 tok/s)`。首次与二次输出完全一致，质量在 5.36s TTS 语音上为**逐词正确**（仅把 "three o clock" 规范为 "three o'clock" 并附带 `language English<asr_text>` 前缀）。
- 清理：每个 llama.node 进程都调用 `ctx.release()`（`released:true`），release 后 RSS 从峰值 1.4–2.0GiB 降到 72–211MiB；进程退出后 nvidia-smi 回到 4863MiB 基线；锁由 trap 释放；没有残留 llama.node/node 进程（本次检查）。

### 6.2 官方 llama.cpp b13604（sidecar）

- 版本：`llama-mtmd-cli.exe --version` → `version: 1.2.0-dev (build 13604, commit eab7ba7ff), built with Clang 22.1.8 for Windows x86_64`。Vulkan 包解压 31,132,407 B zip（本地 sha256 与 GitHub digest 一致），CUDA 包 407,689,880 B zip（本地 sha256 与 GitHub digest 一致）。所有运行用绝对路径、argv 数组、`shell:false`、`windowsHide:true`、设置 420s 超时；通过 stdin EOF 使 CLI 单次生成后退出。
- 设备列表：`llama-mtmd-cli.exe --list-devices`（Vulkan build）→ `Vulkan0: Intel ... (16248 MiB, 15480 MiB free)`，`Vulkan1: NVIDIA GeForce RTX 4060 Laptop GPU (7956 MiB, 7188 MiB free)`；所以命令行显式 `-dev Vulkan1`。Vulkan CLI 命令：`llama-mtmd-cli.exe -m <Q8_0.gguf> --mmproj <mmproj-Q8_0.gguf> --audio <speech16k.wav> -p "Please transcribe the speech in this audio accurately. Output only the transcribed words." -n 96 -ngl 99 -dev Vulkan1 -c 4096 --temp 0 --no-warmup`。
- **Vulkan CLI**：✅ exit 0，wall 21,486.2ms；stdout 输出 `language English<asr_text>Please remember to water the plants on the balcony before the meeting starts at three o'clock.`；stderr 有 `encoding mtmd batch, n_chunks = 1 (done = 1, total = 3)`、`mtmd batch encoding done in 9907 ms`（以及实验性音频输入警告）。GPU 峰值 5954MiB（Δ +1091MiB），退出后 4863MiB（基线）；进程清理正常。
- **Vulkan llama-server（HTTP input_audio）**：✅ 绑定 `127.0.0.1` 随机端口（本次 18000–19999 中随机）；`--no-webui`；未开放公网。服务启动就绪 11,455.8ms；POST `/v1/chat/completions`（messages 中 `input_audio` 用 `data` base64 + `format:"wav"`，`max_tokens:96, temperature:0`）返回 HTTP 200，请求耗时 14,277.1ms；`choices[0].message.content` = `Please remember to water the plants on the balcony before the meeting starts at three o'clock.`，`reasoning_content` = `language English`。服务端 timing：prompt eval 12,766.36ms / 97 tokens（7.60 tok/s），eval 1,477.16ms / 22 tokens（14.22 tok/s），total 14,243.53ms / 119 tokens。GPU 峰值 5582MiB（Δ +719MiB），postExitGpu 4863MiB；`taskkill /PID <pid> /T /F` 后无 `llama-server` 残留、GPU 回基线。注意：与 llama.node 不同，llama-server 的 `input_audio.data` base64 可用（作为 HTTP JSON 的 data 字段），无需本地文件路径。
- **CUDA 12.4（官方 CUDA zip + 官方 cudart 12.4 zip）**：解压 cudart 到 `downloads/llama-b13604/cudart`（不写系统目录、不改 PATH；只在每个子进程环境内加 PATH），校验 sha256 后运行：  
- **官方 cudart 12.4 zip 校验**：最终完整下载 391,443,627 B，sha256 `8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6`（与 GitHub digest 一致）；解压到 `downloads/llama-b13604/cudart`（3 个 DLL，共 574,138,880 B）：`cublas64_12.dll` sha256 `e40202fe4223c1cd2d2dce7beec59e1ed61c7801bd827309183be9b50e358f4c`（100,033,536 B，2024-03-26）、`cublasLt64_12.dll` sha256 `2a896460bef60ed57ef32b0875812f355a6984e671d638bb632f5e8c1d7a831f`（473,551,360 B）、`cudart64_12.dll` sha256 `d28e42265da7462162a54da6b7a99ea4fa2caf8139d862bb500db875d0b32dfc`（553,984 B）。没有写入系统目录；只在各测试子进程的 `PATH` 最前插入该目录。**注意**：llama.node 与官方 llama.cpp 的 CUDA zip 都不自带这些 DLL；不上 PATH 时 llama.node `require('@fugood/node-llama-win32-x64-cuda')` 会直接 `ERR_DLOPEN_FAILED`，不是真实 GPU 结果。`cuda/` 与 `vulkan/` 解压目录大小分别为 906,823,965 B 与 81,216,797 B（测后清理见 `6.3）。  
- **@fugood/llama.node CUDA（官方 cudart）**：✅ 成功。设备 `getBackendDevicesInfo('cuda') → CUDA0（type gpu，8,585,216,000 B）、CPU`；显式 `devices:["CUDA0","CPU"]`，`getUsedDevices() → ["CUDA0","CPU"]`。`loadModel 691.1ms`，`initMultimodal 243.5ms`；completion 1 = 594.7ms（prompt 97 tokens 317.8ms，305.2 tok/s；predicted 21 tokens 260.1ms，80.7 tok/s），completion 2 = 288.6ms（predicted 256.9ms，81.7 tok/s）。输出文本与 CPU/Vulkan 路线完全一致。GPU 峰值 6417MiB（Δ +1554MiB），RSS 峰值 1704.7MiB，release 后 523.6MiB，`released:true`；进程退出后 GPU 回 4863MiB。**CUDA 路线的输出质量在夹具上正确，且延迟优于 Vulkan/CPU**。Electron 44 也实测通过（见上表：CUDA 559.5ms/266.9ms，Δ+1522MiB；CPU 2849.4ms/455.8ms），说明该 N-API 包在 Electron 44.11.5 / Node 24.22.3 中可加载。  
- **官方 llama.cpp CUDA 12.4 — llama-mtmd-cli**：✅ exit 0，wall 2,037.7ms；stderr `mtmd batch encoding done in 110 ms`，音频输入（含 CUDA 上 mmproj）工作正常；stdout 与前面相同的正确转写。GPU 峰值 6659MiB（Δ +1796MiB），postExitGpu 4863MiB，无残留进程。命令与 Vulkan CLI 相同但省略 `-dev Vulkan1`（CUDA build 默认选唯一 GPU）。  
- **官方 llama.cpp CUDA 12.4 — llama-server**：✅ boot（`/health` 就绪）2,190.9ms；对 `127.0.0.1:<随机端口>` 的 POST `/v1/chat/completions`（`input_audio.data` base64 wav，`max_tokens:96, temperature:0`）HTTP 200，耗时 342.2ms；`message.content` 正确转写，`reasoning_content` `language English`。服务端 timing：prompt eval 210.29ms / 97 tokens（461.27 tok/s），eval 110.46ms / 22 tokens（190.12 tok/s），total 320.74ms / 119 tokens。GPU 峰值 6845MiB（Δ +1982MiB），postExitGpu 4863MiB；`taskkill /PID <pid> /T /F` 后无 `llama-server` 残留。  
- **CUDA vs Vulkan 对比小结**：官方 CLI 2.04s vs 21.49s（CUDA 约快 10.5×），官方 server 请求 0.34s vs 14.28s（约 42×），llama.node 首次 0.59s vs（mmproj CPU 混合）10.01s vs CPU 3.07s；代价是 CUDA 峰值显存增量 +1.55–1.98GiB（Vulkan 混合 +0.67–1.09GiB）。在测试时约 2.9–3.1GiB 可见空闲显存下能跑但余量有限（peak used 6.4–6.85GiB / 总 8.09GiB，桌面基线约 4.86GiB）；**必须 GPU 单并发、先读实时空闲显存并留安全余量，超限回退 CPU/不启动**。  
- 探索性 prelim 运行（用同机 #17 已解压的 whisper.cpp CUDA 12.4 DLL，三者 sha256 与官方 cudart zip 中 3 个 DLL 完全一致）在 raw 中以 `*_prelim.json` 保留；上表最终数用官方 cudart zip 解压后的 DLL。
- 清理/隔离：以上官方二进制均在 spike 目录中解压和运行，工作目录为主程序目录，绝对路径、argv 数组、无 shell 拼接；结束后 nvidia-smi 回到基线且无残留进程。

## 7. 决策与边界

### 7.1 默认本地标签/embedding 路线（阶段 0B 选定）

1. **默认本地标签路线 = AST q8 on DML 独显（CPU 回退）。** 模型用 `onnx-community/ast-finetuned-audioset-10-10-0.4593-ONNX` 的 `onnx/model_quantized.onnx`（90,592,065 B，q8），经 `@huggingface/transformers@4.3.2` 的 `audio-classification` 管线解析到 `onnxruntime-node@1.30.0`（Windows x64 CPU + DirectML EP）；Electron 44 使用同一解析版本。**必须显式选独显适配器**：本机 DML `deviceId:1` = NVIDIA RTX 4060，`deviceId:0` = Intel 核显（比 CPU 慢、无独显显存增量）。生产实现必须枚举 DXGI 适配器/用配置选 discrete GPU，并校验实际显存增量或延迟；找不到独显就用 CPU，不得把 DML 等价于“用上了独显”。默认 q8 而不是 fp16/fp32：q8 在 CPU 与 DML 上的标签合理性与排序一致且体积最小（fp16/fp32 未做基准，不作为已测结论）。
2. **默认本地 embedding 路线 = CLAP 组合模型 q8 on DML1 独显（CPU 回退）。** 用 `Xenova/larger_clap_music_and_speech` 的 `onnx/model_quantized.onnx`（204,941,195 B，q8，205MB）这一份组合 `ClapModel`：同一次 forward 输出 512 维 `audio_embeds`、512 维 `text_embeds` 和 `logits_per_audio`；可同时服务 zero-shot 标签与音频/文本 embedding。**不**在 DML 上用独立 `audio_model_quantized.onnx`（加载时 native 崩溃退出码 5）；独立 audio+text 塔只在 CPU 回退路线使用。文本塔为英文：中文等查询要由宿主先译成英文 prompt，不要把多语种能力写成 CLAP 自带。自然语言文本 query 的 raw cosine 在本夹具上不稳健（见 §5.2）；开放词表标签要使用 zero-shot 的受控 prompt 模板，自由文本检索只能作为低置信候选并须在真实内容上再评测。Audio-to-audio 相似度可作为“相似片段”检索的特征。
3. **缓存/索引边界**：CPU 与 DML 的 embedding 非逐位一致（cosine 0.968–0.99996），combined 与 standalone 也非逐位一致；embedding 缓存键必须含模型文件 sha256、dtype、执行后端版本，切换后端/模型后从媒体证据重建索引；禁止混用。证据/运行记录需写分析器、模型 revision、dtype、EP、设备；置信度只是分析器分数，不是校准概率。
4. **运行时体积/许可证（决策用）**：默认 ONNX 路线所需的已下载权重 = AST q8 90.6MB + CLAP combined q8 205.0MB ≈ 295.6MB；spike 安装的 `npm/node_modules` 为 486.7MB（transformers.js + onnxruntime-node 1.30.0 + sharp 等，产品可按平台裁剪；不要照搬整个 768MB 初始双份 ORT 安装）。许可证：AST 原模型 BSD-3-Clause，CLAP 原模型 Apache-2.0；两个 ONNX 转换仓未声明独立 license，需在默认分发前做合规确认，不能把“原模型宽松”当成转换文件的明示授权。Qwen3-ASR GGUF 仓和原模型为 Apache-2.0。
5. **可选音频 LLM：v1 NO-GO（不启用）。** 已尝试 `@fugood/llama.node@1.8.0`（CPU/Vulkan/CUDA，含 Electron 44）与官方 llama.cpp `b13604`（Vulkan/CUDA 12.4 CLI 与 llama-server），均以 Qwen3-ASR-0.6B Q8 + mmproj Q8 在固定 TTS 语音上实际运行；CUDA 路线质量正确且快（官方 CLI 2.04s、server 请求 0.34s、llama.node 首次 0.59s），但不是 v1 启用理由：该模型只做语音 ASR，不是通用音频问答/caption；通用音频 LLM（如 LFM3-Omni-2B）未下载未验证；额外 1.02GB 权重 + 1.5–1.8GiB RSS + 0.67–1.98GiB 显存峰值对本机约 3GiB 空闲显存太紧；且 audio 输入仍是 llama.cpp 实验功能（警告 “experimental stage”）、cudart DLL 需另配 PATH、llama.node base64 输入有 bug、Vulkan GPU mmproj 崩溃。若后续要作为 **显式 opt-in 可选增强**，建议以官方 llama.cpp CUDA 12.4 sidecar 为主，并采用 §6.3 的暂定硬边界；在那之前不得写成已交付能力。
6. **统一回退链（v1 默认音频栈）**：DML 独显初始化/会话失败 → 同一模型的 CPU q8；AST 模型不可用/损坏 → CLAP q8 zero-shot（CPU 或 DML）提供开放词表标签；CLAP 不可用 → 仅 AST 标签且明确“无 embedding 检索”；任一模型加载/哈希失败 → 不产生对应证据、在覆盖中标记 `coverage unknown`，不回退到云端音频 API、不静默换用重音乐模型或 Python。GPU 模型串行（单并发），本 measurements 的峰值增量：AST DML1 ≤470MiB，CLAP DML1 408–483MiB，Qwen3-ASR CUDA 1.55–1.98GiB；因此默认 ONNX 栈建议准入时至少 1.5GiB 可用显存（实测 <0.5GiB/模型 + 安全余量；暂定，产品需再标定），不足即 CPU；“可选音频 LLM”若未来启用则需 ≥2.5GiB 空闲并按 §6.3 预算。
7. **阶段 0B 只锁定默认路线与版本，不冻结产品性能 SLA**；在真实会议/访谈/音乐金标上的阈值与模型最终分发形态由后续切片验证。

## 8. 未验证、限制与返工触发条件

- 只在单一样本（10.24s TTS 合成语音 + 合成 tone/noise/silence）上测过，不能声称真实会议/讲座/音乐质量；CLAP 音乐类标签未在真实音乐上测；AST/ CLAP 的帧级/窗口级定位、时间容差均未做金标评测。
- DirectML 只有 Windows x64 可用；适配器序随机器/驱动变化，本机的 `deviceId:1` 不能当作通用常量。非 NVIDIA 或仅核显机器必须走 CPU。
- Electron 44 仅用 `ELECTRON_RUN_AS_NODE=1` 实测同一 Electron 二进制；未在 DSH 主进程内加载、未验证 asarUnpack/extraResources、worker_threads、卸载热重载与长时间驻留泄漏。
- ONNX 转换仓（onnx-community AST、Xenova CLAP）没有显式 license 元数据；这里记录为“继承/待法务确认”，如果合规要求逐文件明确许可，回退到 CLAP zero-shot（同样需确认转换仓）或自建导出/改用有明确授权的官方发布；本 spike 不是法律意见。
- 未设置/修改任何用户全局设置；没有向 memory 账本写任何内容；没有实现产品工具或 UI。
- 下载速度受环境代理/同时进行的 #17 下载影响（观察到的单连接约 90–200KB/s，多连接合计数百 KB/s）；所有 zip/模型最终都以 HF LFS oid 或 GitHub API digest 校验。
- 计时噪声：测量期间 #17 的下载/推理和桌面程序会争用 CPU/代理；同一份代码的 Node 26 vs Electron 44 绝对延迟可差 2–7 倍（例如 CLAP zero-shot CPU 0.48–0.72s vs Electron 3.94–5.43s），DML 延迟也会随系统负载上升。报告保留原始值，不足以推导跨运行环境的固定延迟或“Electron 必然更慢”的结论；同一次运行内的相对比较和是否可用/输出正确性更可信。
- 只测合成夹具（TTS 语音 + 纯音 + 白噪 + 静音），没有真实音乐、噪声环境、长音频/多窗口/多说话人；所有“音乐标签”能力尚待真实音频金标。AST/CLAP 量化档只实测 q8；fp16/fp32/q4 只记录了文件大小/哈希，未下载未跑，不能列成已验证。
- 清理后的 C: spike 目录已删除大 zip、解压的 llama.cpp 二进制与未使用顶层 ORT 1.31.1 副本以留出 8.1GiB 可用空间；要复跑官方 llama.cpp/llama.node CUDA 需按 §4 的 URL/sha256 重新下载并解压，官方二进制仅由固定 tag/哈希保证可追溯。
- 未由本票修改任何产品代码/测试/宿主集成；Electron 44 仅 `ELECTRON_RUN_AS_NODE=1` 独立进程验证，未验证 DSH 主进程加载、worker 线程、asarUnpack、热重载和卸载路径。未做 Python/conda 安装（机器上已有的 Python 进程/ComfyUI 与本 spike 无关）。
- “真实音频”只指本地 TTS 渲染的语音内容；没有人类录音/音乐版权素材。

## 9. 复现步骤与原始证据索引

### 9.1 原始证据索引（均在提交的 repo 中）

| 文件/目录 | 内容 |
|---|---|
| `docs/implementation/media/phase0b-decision.md` | 本决策记录（含否决路线/失败与边界） |
| `docs/implementation/media/phase0b-evidence.json` | 机器可读摘要：环境、夹具哈希、候选精确版本/来源/哈希/许可证/体积、所有 run 的紧凑指标、决策对象 |
| `phase0b/raw/ast_*.json` | 5 次 AST 运行（Node26/Electron44 × CPU/DML1，以及 DML deviceId 0 踩坑）原始 JSON，含 steps、top-k 分数、gpuSamples |
| `phase0b/raw/clap_zs_*.json` | CLAP zero-shot q8 CPU/DML1/Electron 原始 JSON 与分数 |
| `phase0b/raw/clap_embed_cpu_q8.json` | 独立 audio/text 塔 CPU embedding 原始 JSON（含 512 维向量、cosine 矩阵） |
| `phase0b/raw/clap_embed_combined_*.json` | 组合 ClapModel CPU/DML1/Electron embedding 原始 JSON |
| `phase0b/raw/clap_embed_dml1_console.txt`, `clap_embed_dml_debug.log`, `clap_combined_embed_debug.log` | CLAP 独立 audio 塔 DML1 原生崩溃（exit 5）的失败证据与 text 塔 DML 成功 debug |
| `phase0b/raw/llama_node_*.json` | llama.node 1.8.0：CPU、Electron CPU、Vulkan(mmproj GPU 失败 + CPU 混合成功)、CUDA、Electron CUDA、base64 失败、prelim 等原始 JSON |
| `phase0b/raw/llama_cli_b13604_*.json`, `llama_server_b13604_*.json` | 官方 llama.cpp b13604 Vulkan/CUDA CLI 与 server 原始 JSON（含 argv、stdout/stderr tail、gpuSamples） |
| `phase0b/raw/candidates.json`, `decisions.json` | 候选精确元数据与决策对象 |
| `phase0b/raw/windows-hardware.json`, `nvidia-baseline.txt`, `node-version.txt`, `cudart_dlls_sha256.txt`, `extracted_runtime_sizes.txt`, `footprint_*_cleanup.txt` | 硬件/运行时环境、cudart DLL 哈希、目录体积与清理前后 footprint |
| `phase0b/fixture/master48k.wav` | 固定夹具 master（983,118 B；sha256 见 §3/evidence） |
| `phase0b/scripts/` | 可复现脚本：`make-sample.ps1/.sh`、`bench-onnx.mjs`、`bench-llama-node.mjs`、`bench-llama-cli.mjs`、`bench-llama-server.mjs`、`with-gpu-lock.sh`、`hf-parallel.mjs`、`build-evidence.mjs` |

### 9.2 复跑命令（在 `C:\Users\ellio\.dsh\media-spike\phase0b` 形态的受控目录，且仓库外安装重依赖）

1. 夹具：`bash phase0b/scripts/make-sample.sh <audioDir>`（先由 `make-sample.ps1 -OutDir <audioDir>` 生成 `tts.wav`；脚本仅重现同构夹具，`anoisesrc` 默认随机种子使噪声段每次不同，逐位复现须直接使用提交的 `fixture/master48k.wav`（sha256 `bf74…a6a`），或者用自己的夹具重新跑并记录其哈希）。
2. ONNX 依赖：`npm install --cache <spike>/npm-cache onnxruntime-node@1.31.1 @huggingface/transformers@4.3.2`；模型用 `hf-parallel.mjs <modelId> <cacheDir> <path...>` 下载并用 HF LFS oid 校验（sha256 见 §4）。脚本常量 `BASE` 可用 `PHASE0B_BASE` 覆盖（spike 里实际 `BASE = C:/Users/ellio/.dsh/media-spike/phase0b`）。
3. ONNX 基准：`node bench-onnx.mjs <ast|clap-zs|clap-embed|clap-embed-combined> <cpu|dml> q8 <out.json>`；DML 用 `PHASE0B_DML_DEVICE_ID=1 bash with-gpu-lock.sh node bench-onnx.mjs …`；Electron 用 `ELECTRON_RUN_AS_NODE=1 "/d/DeepSeek Harness/DeepSeek Harness.exe" bench-onnx.mjs …`。
4. llama.node：`node bench-llama-node.mjs default|vulkan|cuda <out.json>`，GPU 变体套 `bash with-gpu-lock.sh`；cuda 变体需先把官方 cudart 的 3 个 DLL 目录加入 `PHASE0B_CUDA_DLL_DIR`（脚本自动加进程 PATH）；Vulkan 若 mmproj GPU 失败可设 `PHASE0B_MMPROJ_GPU=0` 复现 CPU 音频塔混合路线。
5. 官方 llama.cpp：下载/解压 `llama-b13604-bin-win-cuda-12.4-x64.zip` + `cudart-llama-bin-win-cuda-12.4-x64.zip`（或 Vulkan zip），sha256 见 §4；用 `PHASE0B_EXTRA_DLL_DIR=<cudartDir> bash with-gpu-lock.sh node bench-llama-cli.mjs <out.json> <llama-mtmd-cli.exe> -m <model> --mmproj <mmproj> --audio <speech16k.wav> -p "…" -n 96 -ngl 99 -c 4096 --temp 0 --no-warmup`；server 用 `bench-llama-server.mjs <out.json> <llama-server.exe> <model> <mmproj> <audio.wav> -ngl 99 -dev CUDA0 -c 4096`（Vulkan 把 `-dev CUDA0` 换成 `-dev Vulkan1`，并需 Vulkan zip 解压目录）。
6. 证据汇总：`node build-evidence.mjs <spikeDir> docs/implementation/media/phase0b-evidence.json`。

> 说明：决策文件中复跑命令的路径/参数与实际脚本默认值一致；脚本只为 spike 可复现，不是产品 API。所有 GPU 运行前后均检查 nvidia-smi 回到基线并检查进程清理。

## 10. 测量期间命令/脚本清单（摘要）

- 夹具：`powershell -NoProfile -ExecutionPolicy Bypass -File phase0b/scripts/make-sample.ps1 -OutDir <dir>`；`bash phase0b/scripts/make-sample.sh <dir>`。
- ONNX：`node bench-onnx.mjs ast cpu q8 out/ast_cpu_q8.json`；`PHASE0B_DML_DEVICE_ID=1 bash with-gpu-lock.sh node bench-onnx.mjs ast dml q8 out/ast_dml1_q8.json`；`node bench-onnx.mjs clap-zs|clap-embed cpu|dml q8 ...`；Electron：`ELECTRON_RUN_AS_NODE=1 "/d/DeepSeek Harness/DeepSeek Harness.exe" bench-onnx.mjs ...`。
- llama.node：`bash with-gpu-lock.sh node bench-llama-node.mjs default|vulkan|cuda out/llama_node_*.json`。
- 官方 llama.cpp：`bash with-gpu-lock.sh node bench-llama-cli.mjs out/llama_cli_*.json <llama-mtmd-cli.exe> ...`（或 server）；安装包解压命令与完整命令列表见 evidence JSON 的 `commands`。
- 证据文件说明：`phase0b/raw/` 里每个 JSON 含 `runtime.versions`、每一步 `steps[]`（tag/ms/rss）、`gpuSamples[]`（250ms 采样）、`gpuBaseline`/`gpuPeak`、模型输出（AST top-k、CLAP scores/cosine、LLM文本）、错误栈。`phase0b-evidence.json` 是其机器可读摘要（env/fixture/candidates/runs/decisions）。
