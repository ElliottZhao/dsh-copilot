# 阶段 0A 决策记录：语音与说话人本地运行时真机验证

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 关联：GitHub issue #17、spec #16
- 日期：2026-12-22（Asia/Shanghai）
- 状态：spike 完成；仅记录实测与决策，不交付产品 UI、不修改用户全局设置、不安装 Python/conda
- 原始证据：[phase0a-evidence.json](./phase0a-evidence.json)（环境、方法、每个 run 的原始遥测/输出/错误、资产清单与决策 JSON）
- 固定样本：[phase0a-fixed-speech-16k-mono.wav](./fixtures/phase0a-fixed-speech-16k-mono.wav)、[phase0a-fixture-truth.json](./fixtures/phase0a-fixture-truth.json)

## 1. 结论先行

1. **默认 Whisper 路线：官方 whisper.cpp v1.9.2 Windows x64 CUDA 12.4 预编译 sidecar（Release/whisper-cli.exe），搭配同一官方 zip 内的 cudart/cublas/cublasLt DLL；模型用 Whisper large-v3-turbo ggml Q5_0。**
   - 固定 29.86 s 中英样本：墙钟 1.910 s，加载 0.662 s，推理 0.978 s，RTF（墙钟/推理）0.064 / 0.033；相对空闲基线观测到的峰值总显存增量 966 MiB；中文 CER 0，整体规范化字符 CER 0.0698，拉丁词 WER 0.09375；正常退出、取消、强杀均无残留进程，显存回到基线。
   - **Q8_0 只作显式质量档，不作默认**：同一 fixture 质量与 Q5_0 相同，推理时间接近（0.932 s），但墙钟 2.869 s 且观测峰值显存增量 1,252 MiB；在仅约 3 GB 空闲显存的环境下默认 Q5_0。
   - 实测运行器是已安装的 Electron 44.11.5 二进制在 ELECTRON_RUN_AS_NODE=1 下的 Node 24.22.3；不是仅用 shell Node 代替验证。
2. **默认说话人分离路线：sherpa-onnx-node@2.0.4 CPU OfflineSpeakerDiarization，pyannote segmentation 3.0 ONNX + 3D-Speaker ERes2Net base zh-cn ONNX embedding，numClusters=-1、threshold=0.5。**
   - 固定样本：墙钟 4.581 s，加载 0.514 s，推理 3.914 s，RTF 0.153 / 0.131；近似帧 DER 11.54%（250 ms collar，仅漏检、无虚警/说话人混淆），聚类纯度 1.0，自动得到 2 个说话人，四段真值轮次映射一致；输出匿名 S0/S1 与秒级起止时间；无 NVIDIA 显存占用；正常/取消/强杀清理通过。
3. **失败路线和回退：**
   - @fugood/whisper.node 1.2.0-rc.3 CUDA 原生 addon 在本机初始化/推理时崩溃（STATUS_ILLEGAL_INSTRUCTION），shell Node 26 与 Electron 44 as Node 均复现，不能作为可用回退。
   - @fugood/whisper.node Vulkan 能跑且 cooperative stop() 有效，但默认选中 Intel iGPU，Q5/Q8 推理 41.3/37.0 s；强制 GGML_VK_VISIBLE_DEVICES=1 选 NVIDIA 后 Q5 推理反而 101.5 s。不作为默认或实用回退，仅保留实验性。
   - ONNX timestamped Whisper q4 CPU/DirectML 可作为最后手段，但 Transformers.js 4.3.2 **没有 Whisper 自动语言检测**，缺省 language 会警告并强制 en，在本双语样本上把中文轮次翻成英文（CJK CER 1.0、整体 CER 0.851）。CPU 推理 65.7 s；DML 缺省 adapter 0 没有观测到 NVIDIA 使用；显式 deviceId=1 选 NVIDIA 后推理 19.3 s、峰值增量 1,966 MiB，但语言质量限制仍在。只能在明确指定语言/单独评测后作为回退，不能自动接管双语未知语言。
   - sherpa-onnx-node provider=cuda：官方 v2.0.4 CUDA 归档不含 Node addon，也不含 CUDA/cuDNN 运行库；与 npm addon 叠放并借 whisper.cpp 的 cudart/cublas 后，CUDA provider 加载失败并静默回退 CPU，观测 NVIDIA 显存增量为 0。没有验证 CUDA 路线；说话人分离仍走已测 CPU 路线。
   - sherpa-onnx-node CPU Whisper tiny int8 很快（推理 0.417 s），但本双语样本质量明显不足（CJK CER 1.0、拉丁 WER 0.375），且 native 解码器拒绝 language=auto；不把它当作 Whisper large-v3-turbo 的质量回退。

## 2. 环境基线

| 项 | 实测基线 |
|---|---|
| 操作系统 | Windows 11 Home China，Windows 10.0.26300，x64 |
| CPU | Intel Core i7-14650HX，24 逻辑核 |
| RAM | 31.73 GiB；开始时空闲约 4.4 GiB；证据生成时空闲 4.30 GiB |
| GPU | NVIDIA GeForce RTX 4060 Laptop GPU，8188 MiB，驱动 591.74 |
| GPU 显存（证据生成时） | 已用 4863 MiB，空闲 3094 MiB（初始约 4971/2986；运行期间随桌面和其他任务波动） |
| 系统 CUDA/cuDNN | 无 nvcc/CUDA Toolkit，系统目录无 cublas/cudart/cuDNN；使用候选自带或外部受控目录 DLL |
| DSH | @deepseek-ai/dsh-desktop 0.3.0-rc.4（从已安装 app.asar 内 package.json 读取） |
| Electron / Node | Electron 44.11.5 / 内置 Node 24.22.3 / N-API 10 / Chromium 152.0.7977.169（ELECTRON_RUN_AS_NODE=1 真实二进制） |
| shell Node | v26.14.0（仅用于生成 fixture、探索性 probe；官方 run 均在 Electron as Node 下） |
| ffmpeg / ffprobe | 9.0.1-full_build-www.gyan.dev |
| 外部受控目录 | C:\Users\ellio\.dsh\media-spike\phase0a（下载、模型、运行库、npm 缓存、临时文件、结果） |
| 磁盘（开始时） | C: 约 24 GiB 可用；D: 约 0.84 GiB 可用 |
| 磁盘（证据生成时） | C: 5.86 GiB 可用；D: 21.38 GiB 可用（其他工单并行释放了 D:） |

**磁盘和清理说明：** 全部重资产最初放在外部 C: 目录。期间 C: 因本票下载/解压与其他工单并发下载一度降到约 3.4 GiB 可用；为恢复 4 GB 以上余量，在完成 SHA-256 清单和 CUDA overlay 后删除了下载归档和重复的 sherpa CUDA 解压树（约释放 2.6 GB），证据生成时 C: 可用 5.86 GiB。峰值外部目录实测约 7.86 GB；证据生成时保留约 5.05 GB（模型 2.51 GB、tools 2.44 GB、fixture/results/logs/jobs/tmp/npm-cache 约 0.10 GB）。被清理的归档哈希与大小仍在证据资产清单中，重跑需按 pin 的 URL 重新下载并核对哈希。未安装 Python/conda，未做永久系统设置变更。

## 3. 固定样本、测量口径与清理口径

### 3.1 固定样本

- 文件：phase0a-fixed-speech-16k-mono.wav，WAV PCM16、单声道、16 kHz，29,860 ms，SHA-256 a3695580203ff4d799db68f301f7facb86fafa2b443cf23b90c6cf3d9e490143。
- 生成：Windows PowerShell System.Speech.Synthesis（本地 TTS），两个已安装声音 Microsoft Huihui Desktop（zh-CN）与 Microsoft Zira Desktop（en-US），Rate 0、Volume 100；逐轮生成后以 20 ms RMS 门限裁掉静音、保留 40 ms padding，再以 300 ms lead-in / 450 ms 间隔 / 200 ms tail 拼接。脚本：[generate-phase0a-tts.ps1](./scripts/generate-phase0a-tts.ps1)、[build-phase0a-fixture.mjs](./scripts/build-phase0a-fixture.mjs)。
- 真值轮次：t1 SPK_A zh-CN 300–7540 ms；t2 SPK_B en-US 7990–13830 ms；t3 SPK_A zh-CN 14280–22220 ms；t4 SPK_B en-US 22670–29210 ms。逐字文本、TTS 声音和哈希在 fixture truth 中。
- 局限：**合成双语样本，只有两个本机声音，每个语言一个女声；不是人类/现场录音，不是多说话人、噪声、重叠语音或长时基准。** 取消/强杀使用同一 PCM 重复 8 次的 238.88 s 外部文件，仅用于保证操作在推理途中发生；正常延迟/质量只用 29.86 s 原样本。

### 3.2 准入、遥测与延迟定义

- 每个 GPU 推理 run 在启动前以 mkdir 原子获取 C:\Users\ellio\.dsh\media-spike\gpu.lock（文件锁目录）；失败退避重试；45 分钟以上视为 stale；写入 owner token，仅释放自己的锁，释放前确认子进程退出与显存回落。CPU run 不加 GPU 锁。
- nvidia-smi 约每 100 ms 采样 memory.used / memory.free / utilization.gpu 与 compute-apps。**本机 Windows WDDM 下 compute-apps 的 used_memory 返回 [N/A]，因此 processVramPeakMiB 为 0 表示未观测到，不是进程用了 0 MiB。** 本报告的显存峰值是“运行中总 memory.used 峰值 − 锁内基线”，包含桌面噪声且可能漏掉 <100 ms 的尖峰；不把总显存归因冒充为独占进程用量。
- wallMs = 从 spawn 到子进程退出的墙钟；loadMs = 候选模型加载时间（whisper-cli 解析 whisper_print_timings load time）；inferenceMs = 推理调用时间（whisper-cli 用 total time − load time）；RTF wall = wallMs/audioDurationMs，RTF inference = inferenceMs/audioDurationMs。
- 质量为单个 fixture 的诊断观测：规范化字符 CER（忽略大小写、Unicode 标点/符号与空白）、拉丁词 WER、CJK 字符 CER；段级映射按与真值轮次的最大时间重叠。不是校准概率或泛化基准。
- 说话人：10 ms 帧、真值轮次边界 250 ms collar 的近似 DER；co-speech 帧的聚类纯度；一致性检查 SPK_A/B 是否一一映射到不同预测 speaker。输出 speaker id 一律匿名化为 S0/S1，不做身份/人脸绑定。

### 3.3 正常退出、取消、强杀

- **正常退出：** 自然完成，等待退出并检查 PID 与 GPU 总使用回到基线（默认 tolerance +160 MiB 或 post-exit 观测窗结束）。
- **取消：** @fugood/whisper.node 调用其 stop() cooperative API，然后 release()；实测返回 isAborted=true、退出码 0。whisper-cli、ONNX Runtime、sherpa-onnx-node 未提供/未使用可中断的解码 API：取消路径等价于宿主 AbortSignal 触发 taskkill.exe /PID <pid> /T /F 清理进程树（立即终止，不是 graceful decode abort）。
- **强杀：** 绕过清理路径，仅对主 PID 执行 taskkill.exe /PID <pid> /F（不带 /T）；由 OS 回收进程与显存。随后检查 PID 消失、GPU 总使用回落。被强杀的子进程没有结果 marker 属预期。
- 所有 run 都在 finally 中释放锁；若 PID 仍存活会触发 emergency tree cleanup 并记录。以上是短 run/单次测试，不是长时间 soak 或反复崩溃循环测试。

### 3.4 Electron 范围

官方正常/取消/强杀 run 均由已安装 Electron 44.11.5 二进制在 ELECTRON_RUN_AS_NODE=1 模式启动 harness；这真实覆盖 Electron 内置 Node 24.22.3、N-API 加载与 child_process 行为。**没有覆盖** Electron 浏览器 renderer、完整 DSH 0.3.0-rc.4 插件宿主、asarUnpack/extraResources 打包路径或设置页接线；本票只做运行时 spike。

## 4. 实测结果

### 4.1 Whisper 路线（固定 29.86 s 样本，单次观测）

| 路线 / 版本 / 模型 | 运行器 | wall s | load s | inference s | RTF wall / inference | GPU used 峰值增量 MiB | 质量观察（整体 CER / CJK CER / 拉丁 WER） | 清理 |
|---|---|---:|---:|---:|---:|---:|---|---|
| 官方 whisper.cpp v1.9.2 CUDA 12.4 sidecar + Q5_0 | Electron as Node | 1.910 | 0.662 | 0.978 | 0.064 / 0.033 | 966 | 0.0698 / 0 / 0.09375 | exit 0；reclaim 79 ms |
| 官方 whisper.cpp v1.9.2 CUDA 12.4 sidecar + Q8_0 | Electron as Node | 2.869 | 1.655 | 0.932 | 0.096 / 0.031 | 1,252 | 0.0698 / 0 / 0.09375 | exit 0；reclaim 84 ms |
| @fugood/whisper.node 1.2.0-rc.3 CUDA + Q5_0 | Electron as Node | 0.586（崩溃） | — | — | — | 13（无有效推理） | 无输出 | 退出码 4294930435；进程已消失，显存回基线；无结果 marker |
| @fugood/whisper.node 1.2.0-rc.3 Vulkan（默认 adapter 0 = Intel iGPU）+ Q5_0 | Electron as Node | 61.917 | 18.776 | 41.257 | 2.074 / 1.382 | 15（NVIDIA 无实质使用） | 0.0698 / 0 / 0.09375 | exit 0；reclaim 166 ms |
| @fugood/whisper.node 1.2.0-rc.3 Vulkan（默认 adapter 0）+ Q8_0 | Electron as Node | 40.681 | 2.506 | 36.989 | 1.362 / 1.239 | 0 | 0.0698 / 0 / 0.09375 | exit 0；reclaim 66 ms |
| @fugood/whisper.node 1.2.0-rc.3 Vulkan，GGML_VK_VISIBLE_DEVICES=1 选 NVIDIA，Q5_0 | Electron as Node | 114.399 | 11.281 | 101.525 | 3.831 / 3.400 | 757 | 0.0698 / 0 / 0.09375 | exit 0；reclaim 189 ms |
| ONNX timestamped Whisper large-v3-turbo q4，Transformers.js 4.3.2 + onnxruntime-node 1.30.0，CPU | Electron as Node | 83.588 | 12.075 | 65.719 | 2.799 / 2.201 | 0 | 0.851 / 1.0 / 1.344（缺省 en，中文被翻成英文） | exit 0；reclaim 160 ms |
| 同上，device=dml（缺省 adapter 0） | Electron as Node | 78.680 | 9.922 | 61.186 | 2.635 / 2.049 | 0（无 NVIDIA 使用迹象） | 0.851 / 1.0 / 1.344 | exit 0；reclaim 140 ms |
| 同上，device=dml + session_options executionProviders [{name:dml, deviceId:1}] 显式选 NVIDIA | Electron as Node | 32.649 | 10.767 | 19.293 | 1.093 / 0.646 | 1,966 | 0.851 / 1.0 / 1.344 | exit 0；reclaim 159 ms |
| sherpa-onnx-node 2.0.4 CPU，Whisper tiny int8（encoder/decoder），language=en | Electron as Node | 1.429 | 0.533 | 0.417 | 0.048 / 0.014 | 0 | 0.488 / 1.0 / 0.375 | exit 0；reclaim 67 ms |
| sherpa-onnx-node 2.0.4，npm addon + 官方 v2.0.4 CUDA overlay，provider=cuda | Electron as Node | 12.429 | 3.760 | 6.294 | 0.416 / 0.211 | 0 | 0.488 / 1.0 / 0.375（实际 CPU fallback） | exit 0；reclaim 119 ms；CUDA 未启用 |

**Whisper 质量与能力观察：**

- whisper.cpp Q5_0/Q8_0 的中文两轮逐字正确（标点仅半角/全角差异）；英文两轮也正确，差异主要是数字格式（真值 "twelve point four" 输出为 "12.4"），所以拉丁 WER 0.09375、整体 CER 0.0698；两模型在本样本上输出一致。段级时间戳均返回，例如 t1 两个段 0–3780/4680–7460 ms、t2 7960–8740/9700–13680 ms，与真值轮次对齐；未评估词级 DTW。
- @fugood/whisper.node CUDA 崩溃：Electron as Node 退出码 4294930435（0xFFFF7003，含 crashpad 客户端 not connected 日志）；shell Node 26 退出码 3221225501（0xC000001D，STATUS_ILLEGAL_INSTRUCTION）。在 shell Node 下另测 useGpu=false、useFlashAttn=false、默认 init，均同样崩溃，排除“仅 flash attention/仅 GPU”解释；进程退出、显存回到基线（增量 13 MiB 内）、无 worker marker。根因未定位，但该版本 CUDA 原生二进制在本机不可用。完整隔离 probe 在证据 probes 中。
- @fugood/whisper.node Vulkan 可用，且 cooperative stop() 有效：q5/q8 cancel 返回 isAborted=true、exit 0，release 分别约 1,805 ms/160 ms；q5/q8 默认走 Intel iGPU（日志枚举 Intel 为 device 0、NVIDIA 为 device 1，实际选 Vulkan0 type 2；NVIDIA 显存增量约 0–15 MiB），所以慢。GGML_VK_VISIBLE_DEVICES=1 后日志只剩 NVIDIA 并选 type 1，实测显存增量 757 MiB，但 Q5 推理 101.5 s，仍远慢于 CUDA sidecar。**修复了一个生命周期现象：context.release() 完成后 Electron worker 进程仍不退出，导致首个 q5 正常 run 在 300 s harness timeout 后被清理；worker 改为在显式 release+emit 后短暂 flush 并 process.exit(exitCode)，重跑正常。原始 timeout run 保留为 fugood-vulkan-q5-release-hang-probe。**
- ONNX timestamped q4：默认未传 language 时 stderr 明确记录 "No language specified - defaulting to English (en)."；中文两轮被翻成英文，CJK 字符为 0，整体 CER 0.851、拉丁 WER 1.344；英文两轮基本正确，chunks 返回秒级时间戳（如 [0,3.76]、[7.94,8.74]、[22.34,25.84]）。Transformers.js 4.3.2 的 _retrieve_init_tokens 在语言为空时强制 en（无自动检测实现），这是回退路线的硬限制。
- DML：device=dml 且不指定 provider 选项时没有 NVIDIA utilization/显存变化，耗时接近 CPU（61.2 s vs 65.7 s），可能走 Intel iGPU/默认 adapter；通过 session_options.executionProviders [{name:"dml",deviceId:1}] 后观测到 NVIDIA 显存增量 1,966 MiB 且推理 19.3 s，但 adapter 编号依赖机器，必须运行时探测。质量限制与 CPU 相同。
- sherpa tiny：language=auto 会被 native 解码器报 "Invalid language: auto" 并终止；language=en 输出主要英文、丢失中文（CJK CER 1.0、拉丁 WER 0.375）；探索性 language=zh 更差（整体 CER 0.930、CJK CER 2.828、拉丁 WER 1.0，见 probe debug-sherpa-asr-cpu-zh）。它只适合作为小模型速度对照，不是本任务的质量回退。

### 4.2 说话人分离（sherpa-onnx-node 2.0.4 OfflineSpeakerDiarization）

- CPU 正常 run：wall 4.581 s、load 0.514 s、inference 3.914 s、RTF wall/inference 0.153/0.131；NVIDIA 显存增量 0；exit 0；reclaim 68 ms。
- 自动聚类（numClusters=-1, threshold=0.5）预测 2 个匿名说话人；输出 8 个段（0.318–3.929、4.722–7.608、7.928–8.975、9.683–13.868、14.257–16.501、17.294–22.272、22.660–26.170、26.828–29.225 s），原始 speaker 0 映射 SPK_A、1 映射 SPK_B，四个真值轮次全部一致。**匿名标签 S0/S1 只是聚类编号，不是身份。**
- 近似 DER 0.115415（250 ms collar，10 ms 帧；参考语音帧 2756，评估帧 2556；miss 295、false alarm 0、confusion 0），纯度 1.0；8 段来自 TTS 句内停顿把四轮拆成短段，不是 8 个说话人。该数字只代表合成两声音样本，不代表真实会议/噪声/重叠场景。
- CUDA 尝试：同一 overlay provider=cuda 在 diarization 中也记录相同的 provider 加载失败（Error 127）并静默回退 CPU；wall 3.453 s、inference 2.686 s，NVIDIA 显存增量 0，DER/纯度/一致性不变。不能将这次成功算作 CUDA 成功。
- 生命周期：CPU ASR 与 diarization 的取消/强杀均使用扩展音频；进程全部消失、显存无变化，取消/强杀 reclaim 分别约 69/68 ms（ASR）与 68/53 ms（diarization）；无 CUDA context。

### 4.3 清理与失败模式汇总

| 候选 | 正常退出 | 取消 | 强杀 | 关键失败/限制 |
|---|---|---|---|---|
| whisper.cpp CUDA q5/q8 | q5/q8 exit 0；reclaim 79/84 ms；GPU 回到 5018 MiB 基线 | 取消请求约 1.82/2.32 s 到达，taskkill /T /F 成功，exit 1，reclaim 85/52 ms；日志显示已在 processing/inference | 强杀约 1.31/1.93 s 到达，taskkill /F 成功，exit 1，reclaim 55/69 ms | 无功能失败；取消是进程级终止，不是 graceful decode |
| @fugood CUDA | 崩溃退出（见上），PID 消失、显存回基线 | 未单独跑：init 即崩溃，无 context 可取消 | 未单独跑：同上 | STATUS_ILLEGAL_INSTRUCTION；不可用 |
| @fugood Vulkan q5/q8 | q5/q8 exit 0；reclaim 166/66 ms | q5/q8 stop() → isAborted=true、exit 0；reclaim 168/71 ms | q5/q8 taskkill /F 成功、exit 1；reclaim 156/88 ms；q5 无 NVIDIA 显存，q8 强杀时观测到一次 967 MiB 增量但清理后仅 +11 MiB（默认仍为 Intel adapter，见日志） | 默认 Intel iGPU 极慢；强制 NVIDIA 的 Q5 也 101.5 s；release 后需显式退出 |
| ONNX CPU | exit 0；reclaim 160 ms | 扩展音频、父进程 taskkill /T /F 成功、exit 1；reclaim 165 ms | taskkill /F 成功、exit 1；reclaim 139 ms | 缺省 en，语言限制；CPU 慢 |
| ONNX DML（显式 NVIDIA） | exit 0；reclaim 159 ms；峰值增量 1,966 MiB | taskkill /T /F 成功、exit 1；reclaim 160 ms；清理后回基线 | taskkill /F 成功、exit 1；reclaim 239 ms；清理后回基线 | adapter 选择必须显式；语言限制；缺省 dml 无 NVIDIA 使用迹象 |
| sherpa-onnx-node CPU ASR/说话人 | exit 0；reclaim 67/68 ms；无 NVIDIA 显存 | taskkill /T /F 成功、exit 1；reclaim 69/68 ms | taskkill /F 成功、exit 1；reclaim 68/53 ms | 质量/语言限制见上 |
| sherpa-onnx-node CUDA overlay | provider 加载失败并静默回退 CPU；exit 0；reclaim 119 ms（ASR）/67 ms（diarization） | ASR 扩展音频 taskkill /T /F 成功、exit 1；reclaim 136 ms；无 NVIDIA 显存 | ASR taskkill /F 成功、exit 1；reclaim 139 ms；无 NVIDIA 显存 | 官方归档无 .node、无 CUDA/cuDNN 运行库；Error 127；cuDNN9 缺失；清理通过但实际是 CPU fallback，不能声明 CUDA 已验证 |

## 5. 选定路线与回退链

### 5.1 Whisper

1. **默认：官方 whisper.cpp CUDA 12.4 sidecar + large-v3-turbo ggml Q5_0。** 需要 sidecar 目录内的 whisper-cli.exe、whisper.dll、ggml-cuda.dll 及官方 zip 的 cudart64_12.dll、cublas64_12.dll、cublasLt64_12.dll、nvrtc 等；不要假设系统 CUDA Toolkit 存在。启动需绝对路径、参数数组、GPU 准入、超时/取消/进程树清理。
2. **质量档：同一 sidecar + Q8_0。** 仅在实时探测到足够空闲显存/磁盘且用户明确选择时使用；本次观测增量约 1.25 GiB，质量与 Q5_0 在本样本相同，未证明 Q8_0 在其他样本一定更好。
3. **最后手段：ONNX timestamped Whisper large-v3-turbo q4 CPU（或显式选 NVIDIA adapter 的 DML）。** 仅适用于明确指定语言、或另行完成语言路由/质量评测的场景；缺省 language 不可用于中英混合未知语言。CPU 延迟和 DML adapter 编号限制必须在产品中诚实暴露；未验证不等于可承诺。
4. **不选为回退：** @fugood CUDA（崩溃）、@fugood Vulkan（默认 Intel 且极慢；强制 NVIDIA 更慢）、sherpa tiny（质量不足且不支持 auto 语言）。它们的失败记录保留供后续上游版本重测。

### 5.2 说话人分离

1. **默认：sherpa-onnx-node CPU + pyannote segmentation 3.0 ONNX + 3D-Speaker ERes2Net base zh-cn ONNX embedding。** 匿名 speaker id、秒级起止；聚类参数需在真实多说话人数据上再标定，当前 -1/0.5 只是本 fixture 起点。
2. **GPU：当前不选。** 官方 CUDA 归档配套未打通（缺 cuDNN9/ABI，provider 加载失败并回退 CPU）；需单独引入受控 cuDNN9 运行库并验证 provider 确实启用后再评估，不能宣称已验证 GPU 说话人分离。
3. **质量不满足时的替代模型/后端：本票未验证。** 后续应在真实噪声/重叠/多语样本上对比，不得把 pyannote 社区模型等调研候选写成已交付能力。

## 6. 未解决限制与未验证项

- **样本局限：** 合成 TTS、两个声音、29.86 s、单一固定样本、正常条件单次 run；不是人类真实会议/访谈、噪声、重叠、长时或跨语种基准。没有质量/速度/显存阈值承诺，也没有统计置信区间。
- **显存归属局限：** WDDM 下 nvidia-smi 进程显存 [N/A]；只能给总 used 相对基线增量，100 ms 采样会漏短尖峰且含桌面噪声。Vulkan 默认 Intel、DML 缺省 adapter 均看不到 NVIDIA 显存增量；显式 NVIDIA 的 DML/Vulkan 也只给总量增量。不能把 8 GB 总显存当可用。
- **@fugood CUDA：** 本机崩溃根因未定位；可能需要上游核查 rc.3 的 CUDA 二进制/CPU 指令集/打包。当前版本不可用。
- **@fugood Vulkan：** 默认选 Intel iGPU，且该版本没有简单 Node 选项选 adapter；GGML_VK_VISIBLE_DEVICES=1 能选 RTX 但 Q5 推理 101.5 s；release 后需 worker 显式退出。Vulkan Q5 的 NVIDIA 显存增量 757 MiB 只作观测，不作为默认承诺。
- **ONNX：** Transformers.js 4.3.2 无自动语言检测（缺省强制 en），未评估显式 language 下的质量；导出仓没有声明许可证/License 文件，需法务确认；DirectML 缺省 adapter 不是 RTX，显式 deviceId=1 才观测到 RTX，但 adapter 编号需运行时探测；q4 速度仍远慢于 CUDA sidecar。
- **sherpa CUDA：** 官方 v2.0.4 CUDA 归档只有 bin/lib DLL 与 C API，没有 sherpa-onnx.node；依赖 cuDNN9、CUDA runtime 和匹配的 ORT provider ABI。overlay 失败 Error 127 并静默 CPU fallback；未验证真正的 GPU provider。需要受控 cuDNN9 分发、ABI/许可核对和显式 provider 验证。
- **生命周期：** 取消对非 @fugood 路线是 taskkill 进程树立即终止，不是优雅中止；强杀只针对主 PID，假设 worker/sidecar 不创建孙进程（本 spike 符合）。没有长时 soak、并发/反复加载、崩溃循环或宿主热重载测试。
- **Electron/DSH：** 仅验证已安装 Electron 44.11.5 的 as-Node 模式；未验证浏览器 renderer、完整 DSH 0.3.0-rc.4 插件宿主、asarUnpack/extraResources、设置页或产品接线。没有产品 UI 交付。
- **时间戳：** 观察到段/chunk 时间戳；未评估词级/DTW 精度。sherpa Whisper tiny Node 结果没有返回段级 timestamps。说话人仅匿名聚类，不做身份/画面绑定。
- **许可：** ONNX 导出仓无 license 声明（上游 openai/whisper-large-v3-turbo MIT）；3D-Speaker HF 镜像无 license 元数据（上游 ModelScope 标 Apache-2.0）；sherpa-whisper-tiny 归档无 LICENSE 文件（权重上游 openai/whisper-tiny 为 Apache-2.0，sherpa 代码 Apache-2.0）；官方 CUDA 归档含第三方运行库，其许可以各自文件为准。再分发前需法务核对。

## 7. 版本、来源、哈希与许可证

所有完整文件清单、包版本和逐文件 SHA-256 见 [phase0a-evidence.json](./phase0a-evidence.json) 的 assets.items；下表是摘要。归档和重复解压树在清单生成后已按磁盘约束清理。

| 资产 | 版本 / 来源 | 大小 bytes / SHA-256（主文件） | 许可证与证据 |
|---|---|---|---|
| whisper.cpp Windows CUDA 12.4 预编译 | v1.9.2；https://github.com/ggml-org/whisper.cpp/releases/download/v1.9.2/whisper-cublas-12.4.0-bin-x64.zip | 670,611,449；443110ddaad70d4290ab2e77179e31cf712035bbc4fad56bb4519a90c917b39c | MIT；release LICENSE |
| Whisper large-v3-turbo Q5_0 ggml | ggerganov/whisper.cpp；https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin | 574,041,195；394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2 | MIT（HF metadata；上游 openai/whisper-large-v3-turbo MIT） |
| Whisper large-v3-turbo Q8_0 ggml | 同上 q8_0 URL | 874,188,075；317eb69c11673c9de1e1f0d459b253999804ec71ac4c23c17ecf5fbe24e259a1 | MIT |
| @fugood/whisper.node | 1.2.0-rc.3；https://registry.npmjs.org/@fugood/whisper.node/-/whisper.node-1.2.0-rc.3.tgz | CUDA index.node 166,259,200：b8a3f33a5af21113b00acbd9805a71be2e62159c7439fde9955b34335a914de6；Vulkan index.node 40,084,480：96a9ba4b925b724ebf32ebbd0a37e4b0b12ca2f91bab92b77e16a89df03faad6；CPU 3,301,376：d93266d9ee9d568699883d6a3179aa0dc6a2c6c74540c1bf9970b67b537c859d | MIT（npm 主包/平台包均 MIT）；CUDA 平台包 tarball 已核对 npm sha512 |
| @huggingface/transformers + onnxruntime-node | 4.3.2 + 1.30.0；https://registry.npmjs.org/@huggingface/transformers/-/transformers-4.3.2.tgz；https://registry.npmjs.org/onnxruntime-node/-/onnxruntime-node-1.30.0.tgz | onnxruntime_binding.node 298,848：ddd428464069b84414d34ec1796c7c2a69c33a976e4b0390692629e394f92fa1；其余 DLL 哈希见证据 | Transformers.js Apache-2.0；onnxruntime-node/onnxruntime-common MIT |
| ONNX timestamped Whisper q4 | onnx-community/whisper-large-v3-turbo_timestamped @ b3f77bf9a8c4d5ea3415827033d1ffea7955fd9a；encoder_model_q4.onnx / decoder_model_merged_q4.onnx | encoder 425,003,939：41ad35ee01012d68837d142d74de34d3bb32dc040a61817de470011219b1b1eb；decoder 334,207,912：6bf129462f6bc8722726291e3fdbd8bc07000f66336b4ef1387d5d8d636f4186 | 上游 MIT；导出仓无 license metadata/LICENSE 文件（待法务） |
| sherpa-onnx-node + win-x64 CPU | 2.0.4 + 2.0.4；https://registry.npmjs.org/sherpa-onnx-node/-/sherpa-onnx-node-2.0.4.tgz | sherpa-onnx.node 760,320：8501a425761496a0938d9cb53ee4f012dc69b1dfc4ea26c8fabac1dbf5d785fd | Apache-2.0 |
| sherpa-onnx Windows CUDA 12.x/cuDNN 9.x/ORT 1.28.2 归档 | v2.0.4；https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/sherpa-onnx-v2.0.4-cuda-12.x-cudnn-9.x-onnxruntime1.28.2-win-x64-cuda.tar.bz2 | 607,010,805；86a80e72f1decb73cd287c811d95c9bacbd604c3957eefa51f53346484ec42e3；provider_cuda.dll 496,742,712：0204055e745b092b0d946558b914b61aa395a9fa41fc6e082904c1441de3ef4d | sherpa-onnx Apache-2.0；内含第三方运行库各自许可 |
| sherpa-onnx-whisper-tiny | GitHub release asr-models；https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-tiny.tar.bz2 | 116,204,861；c46116994e539aa165266d96b325252728429c12535eb9d8b6a2b10f129e66b1 | 权重上游 Apache-2.0（OpenAI Whisper tiny）；sherpa 转换/运行时 Apache-2.0；归档无 LICENSE |
| pyannote segmentation 3.0 ONNX | csukuangfj/sherpa-onnx-pyannote-segmentation-3-0 @ 9403a6902bb58e3d5ae8c7e77c3422de279db2e0；model.onnx | 5,992,913；220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079 | MIT（HF 仓 LICENSE） |
| 3D-Speaker ERes2Net base zh-cn ONNX | csukuangfj/speaker-embedding-models；3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx | 39,593,762；f1ee61be04000b50392a63442e5dd9feaea7e81dddd494d3647cf1c3d88a1498 | 上游 ModelScope iic 元数据 Apache-2.0；HF 镜像无 license 元数据/文件 |

## 8. 复现入口与命令

脚本均在本目录 scripts/ 下；不向仓库添加重型依赖，运行时/模型均放外部受控目录。证据 runs[].job 保存每个 run 的完整参数（包括模型路径、DLL 目录、取消/强杀时点）。命令示例：

    # 指标纯函数测试（先红后绿）
    node --test docs/implementation/media/scripts/phase0a-metrics.test.mjs

    # 生成 fixture（Windows PowerShell System.Speech，本地）
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File docs/implementation/media/scripts/generate-phase0a-tts.ps1 -OutDir C:\Users\ellio\.dsh\media-spike\phase0a\fixture\turns
    node docs/implementation/media/scripts/build-phase0a-fixture.mjs C:\Users\ellio\.dsh\media-spike\phase0a\fixture\turns docs/implementation/media/fixtures

    # 外部安装示例（npm cache/tmp 均指向 C: 外部目录；不写系统设置）
    npm install --prefix C:\Users\ellio\.dsh\media-spike\phase0a\tools\sherpa --cache C:\Users\ellio\.dsh\media-spike\phase0a\npm-cache --ignore-scripts sherpa-onnx-node@2.0.4
    npm install --prefix C:\Users\ellio\.dsh\media-spike\phase0a\tools\transformers --cache C:\Users\ellio\.dsh\media-spike\phase0a\npm-cache --ignore-scripts @huggingface/transformers@4.3.2 onnxruntime-node@1.30.0
    npm install --prefix C:\Users\ellio\.dsh\media-spike\phase0a\tools\fugood-whisper --cache C:\Users\ellio\.dsh\media-spike\phase0a\npm-cache --ignore-scripts @fugood/whisper.node@1.2.0-rc.3

    # 运行单个测量 job（官方 run 用 Electron 44 as Node；job JSON 在外部 jobs/ 目录，证据中也有副本）
    ELECTRON_RUN_AS_NODE=1 "D:\DeepSeek Harness\DeepSeek Harness.exe" docs/implementation/media/scripts/phase0a-harness.mjs --job C:\Users\ellio\.dsh\media-spike\phase0a\jobs\whispercpp-cuda-q5-normal.json

    # 资产哈希清单（清理归档前执行）
    node docs/implementation/media/scripts/phase0a-assets.mjs --root C:\Users\ellio\.dsh\media-spike\phase0a --out C:\Users\ellio\.dsh\media-spike\phase0a\results\assets.json

    # 重建提交证据
    node docs/implementation/media/scripts/phase0a-build-evidence.mjs --root C:\Users\ellio\.dsh\media-spike\phase0a --out docs/implementation/media/phase0a-evidence.json --decisions C:\Users\ellio\.dsh\media-spike\phase0a\results\decisions.json

脚本清单：[phase0a-harness.mjs](./scripts/phase0a-harness.mjs)（GPU 锁、采样、生命周期）、[phase0a-worker.mjs](./scripts/phase0a-worker.mjs)（各运行时子进程）、[phase0a-metrics.mjs](./scripts/phase0a-metrics.mjs)（纯函数指标）、[phase0a-metrics.test.mjs](./scripts/phase0a-metrics.test.mjs)、[phase0a-assets.mjs](./scripts/phase0a-assets.mjs)、[phase0a-build-evidence.mjs](./scripts/phase0a-build-evidence.mjs)、[phase0a-parallel-resume.mjs](./scripts/phase0a-parallel-resume.mjs)（仅用于受限网络下大文件断点续传，不参与推理）、[phase0a-sherpa-readwave-probe.mjs](./scripts/phase0a-sherpa-readwave-probe.mjs)。

## 9. 验收对照

- [x] 环境基线（GPU、当时/峰值空闲显存、RAM、磁盘、DSH/Electron/Node、ffmpeg）与每个候选版本/来源/哈希/许可证：第 2、7 节与 evidence environmentBaseline/assets。
- [x] 官方 whisper.cpp CUDA sidecar + cudart/cublas 在固定真实样本端到端通过，并在 Electron 44 / Node 24 as-Node 宿主中调用：whispercpp-cuda-q5/q8-normal，实测见 4.1。
- [x] @fugood/whisper.node 与 ONNX 时间戳 Whisper 回退按同口径评估能力/限制/许可证：4.1、4.3 与失败 probe；CUDA 崩溃、Vulkan 可用但慢、ONNX 语言/速度限制均已记录。
- [x] sherpa-onnx-node CPU/CUDA 路线与离线说话人分离评估，记录匿名标签、时间戳、许可证与清理：第 4.2/4.3 节；CUDA 失败回退明确保留，CPU 分离实测。
- [x] 每个候选记录峰值显存、延迟/RTF、固定样本质量、失败模式、正常/取消/强杀清理：第 4 节表格与 evidence runs；@fugood CUDA 在 init 崩溃故取消/强杀不适用；CUDA overlay 无 CUDA context；其余已测路径均有正常/取消/强杀证据。
- [x] 依据实测选定默认 Whisper 路线/量化档、说话人路线和回退链，并写未解决限制：第 1、5、6 节与 evidence decisions。
- [x] 不安装/不依赖 Python/conda、不做永久系统改动；下载/缓存/记录在受控外部目录，记录实际体积与磁盘占用：第 2 节、methodology.storageNote/pruning；所有 fixture/脚本/证据已提交到仓库文档。
- [x] 决策记录与原始证据可复核；失败路线保留具体失败输出与回退建议：本文件 + phase0a-evidence.json（含 failedProbes、probes、每 run 日志路径和错误）。
