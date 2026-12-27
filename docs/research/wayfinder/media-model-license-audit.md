# Media 本地模型与运行时许可合规审计（#159）

- 审计日期：2026-12-27（Asia/Shanghai）
- 任务票：[#159 Media 本地模型与运行时许可合规确认](https://github.com/ElliottZhao/dsh-copilot/issues/159)
- 源决议：[#128 Media 开箱模型、本地推理运行时与硬件加速](https://github.com/ElliottZhao/dsh-copilot/issues/128)（§2.2 硬性许可准入闸门）
- 机器可读记录：[media-model-license-audit.json](media-model-license-audit.json)
- 性质：许可事实审查与放行/排除建议，**不是法律意见**，也不写生产实现。

## 0. 结论摘要（可直接被目录实现引用）

1. **可放行（满足通知义务即可）**：Whisper large-v3-turbo ggml Q5_0/Q8_0、pyannote segmentation 3.0 的 ONNX 转换件、Silero VAD ONNX、multilingual-e5-small ONNX、Xenova CLIP ViT/B-32 视觉/文本 ONNX、whisper.cpp 官方运行时可执行子集（Windows/Linux CPU，Windows CUDA 需裁剪）、ONNX Runtime v1.32.0 CPU 归档、sherpa-onnx v2.0.4 已审计的 5 个共享库归档（补齐内嵌 ORT 通知后可分发；若改用 `-no-tts` 变体需按同一口径补审）。
2. **必须排除（无可用许可证据，不写“推定合规”）**：
   - `3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx`（现 manifest 中的 3D-Speaker 声纹嵌入）：托管仓库**无 LICENSE 文件、无 license 字段**；ModelScope 上游卡仅写 “Apache License 2.0”，转换/重托管件无明示授权。
   - `Xenova/larger_clap_music_and_speech` 的 ONNX 导出（CLAP 音频/文本向量）：上游权重 Apache-2.0，但**转换仓未声明许可**。
   - `onnx-community/ast-finetuned-audioset-10-10-0.4593-ONNX`（声学标签）：上游 BSD-3-Clause，但**转换仓未声明许可**。
   - `Xenova/wav2vec2-base-960h` 与 `onnx-community/wav2vec2-base-960h-ONNX`（强制对齐候选）：上游 Apache-2.0，两个转换仓**均未声明许可**。
3. **许可干净的替代路径（推荐直接采用）**：
   - 标签（AST）与音频向量（CLAP）：**由本项目从上游 BSD-3-Clause / Apache-2.0 权重自行导出 ONNX**，导出脚本、导出者、上游 revision 与产物 SHA-256 进目录；不再使用无许可的社区转换件（BSD-3-Clause/Apache-2.0 都允许再分发衍生件，只需保留版权/NOTICE 并声明修改）。
   - 词级对齐：默认用 **whisper.cpp 自带 DTW（`--dtw`）** 产出词级时间，不引入新的对齐模型；在获得许可明确的 ONNX 对齐件之前不启用独立 `WordAligner`。
   - 声纹嵌入：仅用许可明确的 **CC-BY-4.0 WeSpeaker（`onnx-community/wespeaker-voxceleb-resnet34-LM`）**，并在 NOTICE 中署名；3D-Speaker 只在取得书面确认后才可回归。
4. **运行时不得只记入口程序的单一 SPDX**：whisper.cpp 的 Windows CUDA 归档同包携带 NVIDIA CUDA 运行库（cudart/cublas/cublasLt/nvblas/nvrtc）与 `SDL2.dll`；sherpa-onnx 全部目标平台归档内嵌 Microsoft ONNX Runtime 1.28.2 却**不含任何许可证/第三方通知文件**；ONNX Runtime 的 MIT 之外还有 70 项第三方通知。三者的通知义务必须逐项补齐。
5. **建议的目录级硬闸门**（实现阶段必须机器校验）：许可文件存在且 SPDX 明确、来源 URL 属于许可白名单、SHA-256 与目录一致、随包 NOTICE 覆盖全部捆绑组件、**禁止任何“转换仓未声明许可”的 ONNX 件**。3D-Speaker 旧安装标记 `license_blocked`，不自动删除、不激活。

6. **证据来源差异（诚实声明）**：ONNX Runtime 与 sherpa-onnx 的运行时结论由委派审计交付的 `findings.json`/`findings.md` 支撑；whisper.cpp 的运行时结论由本报告作者直接依据 GitHub release 元数据、ZIP 中央目录全 44 成员清单、随包 DLL 的实测 SHA-256 与 PE 导入表、以及 NVIDIA CUDA 12.4 EULA Attachment A 原文整理；委派的 whisper.cpp 审计在写出交付物前崩溃，因此该引擎不引用子代理 findings，而引用其留存的中途证据（见 JSON `whisperCppIntermediateEvidence`）。

## 1. 审计方法与证据边界

- 一手来源：上游 `LICENSE` 原文、模型卡 front-matter、Hugging Face/ModelScope API 元数据（`sha`、`cardData.license`、`siblings`）、GitHub Release 资产元数据（`digest`）、NVIDIA CUDA Toolkit EULA（12.4 归档版）、SDL2 zlib 许可原文。
- 哈希口径：模型文件取 Hugging Face LFS `oid`（即 SHA-256）并逐项核对；运行时可执行文件取归档成员实测 SHA-256；运行时归档取 GitHub Release `digest` 并在本地 `sha256sum` 复核（ONNX Runtime 5 个、sherpa-onnx 5 个归档全部一致）。
- 归档成员清单：ONNX Runtime 5 个归档、sherpa-onnx 5 个归档、whisper.cpp Windows CUDA 与 CPU 归档全部解析；PE/ELF/Mach-O 导入表用于判定“实际捆绑了什么”。
- 未做的事：不对二进制做 SBOM 级逐个符号归属；不执行 GPU/macOS 真机推理（属 #161）；不做法律意见；不覆盖 313 个 sherpa-onnx 资产中的静态/no-tts 之外的变体。

## 2. 模型权重与导出（逐制品）

| 制品 | 版本/来源 | SHA-256 | 许可 | 再分发 | 结论 |
|---|---|---|---|---|---|
| Whisper large-v3-turbo ggml Q5_0 | `ggerganov/whisper.cpp` @ `5359861c`，574,041,195 B | `394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2` | MIT（OpenAI 权重 MIT + ggml 转换仓 `license: mit`） | 允许 | **allow** |
| Whisper large-v3-turbo ggml Q8_0 | 同上，874,188,075 B | `317eb69c11673c9de1e1f0d459b253999804ec71ac4c23c17ecf5fbe24e259a1` | MIT | 允许 | **allow** |
| pyannote segmentation 3.0 ONNX | `csukuangfj/sherpa-onnx-pyannote-segmentation-3-0` @ `9403a690`，5,992,913 B | `220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079` | MIT（转换仓内含 `LICENSE`：“Copyright (c) 2022 CNRS”，与上游 `pyannote/segmentation-3.0` 的 `license: mit` 一致） | 允许，保留 MIT 文本 | **allow** |
| 3D-Speaker ERes2Net base zh-cn ONNX | `csukuangfj/speaker-embedding-models` @ `7829dca2`，39,593,762 B | `f1ee61be04000b50392a63442e5dd9feaea7e81dddd494d3647cf1c3d88a1498` | **仓库无 LICENSE、无 license 字段**；上游 ModelScope 卡仅 `License: Apache License 2.0`（`LicenseLink` 为空） | 不可证明 | **blocked（排除）** |
| AST AudioSet 标签 ONNX q8 | `onnx-community/ast-finetuned-audioset-10-10-0.4593-ONNX` @ `2fe67046`，90,592,065 B | `65116d63d3a34eae4dbb9c403e0f2dd48ef5c576aa38eb4e298e15c5c3d5f741` | 上游 BSD-3-Clause（`MIT/ast-finetuned-audioset…` 卡）；**转换仓未声明 license** | 不可证明 | **blocked（排除）** |
| CLAP larger_clap_music_and_speech ONNX q8 | `Xenova/larger_clap_music_and_speech` @ `e9fd5ac1`，204,941,195 B | `1118620d1f8c0585e8aff047f5ca464f6b4618dafa0422b4125a7f4beb05f191` | 上游 Apache-2.0（`laion/larger_clap_music_and_speech`）；**转换仓未声明 license** | 不可证明 | **blocked（排除）** |
| CLAP 独立音频/文本塔 q8 | 同仓，78,155,433 B / 126,603,262 B | `021dd4fb962b4ed20cc3a6730b09e0ccf9f9c49931047032118a3b64828513a6` / `8f9f29c5f6adee917553d4b3a70729c731c0d18b88efca0ae67c1a1fc278f3b6` | 同上 | 不可证明 | **blocked（排除）** |
| Silero VAD ONNX | `snakers4/silero-vad` @ `446da2ad`，2,204,103 B | `f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31` | MIT（仓库根 `LICENSE`：「Copyright (c) 2020-present Silero Team」） | 允许 | **allow** |
| multilingual-e5-small ONNX | `intfloat/multilingual-e5-small` @ `614241f6`，470,268,510 B | `ca456c06b3a9505ddfd9131408916dd79290368331e7d76bb621f1cba6bc8665` | MIT（卡 `license: mit`；上游 Microsoft unilm MIT） | 允许 | **allow** |
| e5-small 动态 int8 | 同仓，118,346,824 B | `dd476dd0c2514e9b9be83aeb3853fac0763e0bdf4a71645407587d77c48a2d88` | MIT | 允许 | **allow** |
| CLIP ViT-B/32 视觉塔 ONNX | `Xenova/clip-vit-base-patch32` @ `6b7c5237`，89,117,001 B | `583fd1110a514667812fee7d684952aaf82a99b959760c8d7dca7e0ab9839299` | MIT（转换仓 front-matter `license: mit`；上游 OpenAI CLIP MIT） | 允许 | **allow** |
| CLIP ViT-B/32 文本塔 ONNX | 同仓，64,504,507 B | `73baab855d406190da9faa498cfedf65f15cf309f4cc7385b7b032e6d08e5c3a` | MIT | 允许 | **allow** |
| Wav2Vec2 960h ONNX（对齐） | `Xenova/wav2vec2-base-960h` @ `a19f851b`，95,286,046 B | `cd5040c147381580ed73258143dd8e0c28e800a09e74ee42ee2b3e8cb4d760a3` | 上游 Apache-2.0；**转换仓未声明 license** | 不可证明 | **blocked（排除）** |
| Wav2Vec2 960h ONNX（对齐，另一转换） | `onnx-community/wav2vec2-base-960h-ONNX` @ `729c1a67`，95,212,816 B | `1d9a366c27b2966625cd5035ac3db8847c53bba617169912bb251b42975a3a22` | 上游 Apache-2.0；**转换仓未声明 license** | 不可证明 | **blocked（排除）** |
| WeSpeaker ResNet34-LM（声纹替代） | `onnx-community/wespeaker-voxceleb-resnet34-LM` @ `6a61a183`，6,685,134 B（`model_quantized.onnx`） | `f73f647730ae440ae411c2241290f42ff5b2106dd3176c897fe6fbb1950d5393` | **CC-BY-4.0**（转换仓与上游 `pyannote/wespeaker-voxceleb-resnet34-LM` 卡均声明 `license: cc-by-4.0`） | 允许，须署名 | **allow-with-attribution** |

补充事实：

- 3D-Speaker 的 `modelscope/3D-Speaker` **代码仓**为 Apache-2.0，但代码仓许可不延伸至第三方重托管的 ONNX 制品；上游卡 `LicenseLink` 为空，无法构成可审计授权链。
- 全角/半角文件名与仓库名重复项（如 `3dspeaker_…` 与 `3dspeaker_…` 同名不同哈希）已逐一比对：本次只认定 manifest 在用的 `…base_sv_zh-cn_3dspeaker_16k.onnx`（39,593,762 B）。
- CLAP 上游卡引用论文为 CC-BY-4.0，但**权重卡明确的许可字段是 Apache-2.0**，两者不能互相替代。
- pyannote 上游 `segmentation-3.0` 为 gated（`gated: auto`，需接受条款），转换件由第三方完成并附带 MIT LICENSE。我们记录该 gating 为溯源风险而非授权缺口；若合规要求“由本方取得条款同意”，应改为自行导出。

## 3. 原生运行时与捆绑组件

### 3.1 whisper.cpp v1.9.2（`ggml-org/whisper.cpp`）

| 归档 | 大小 | SHA-256 | 内含关键组件 | 结论 |
|---|---|---|---|---|
| `whisper-cublas-12.4.0-bin-x64.zip` | 670,611,449 | `443110ddaad70d4290ab2e77179e31cf712035bbc4fad56bb4519a90c917b39c` | `whisper-cli.exe`、`whisper.dll`、`ggml*.dll`、`ggml-cuda.dll`、`cublas64_12.dll`、`cublasLt64_12.dll`、`cudart64_12.dll`、`nvblas64_12.dll`、`nvrtc64_120_0.dll`、`nvrtc-builtins64_124.dll`、`SDL2.dll`，另含与本产品无关的 20+ 可执行/测试件 | **allow-with-conditions**（仅分发子集 + 通知） |
| `whisper-bin-x64.zip` | 8,194,445 | `49dcc16de826f20bd53d44f947a1ae49dfa81f86cad67a64d80820cb192d674a` | CPU 构建，含 `SDL2.dll` | **allow-with-conditions**（建议剔除 SDL2 依赖件） |
| `whisper-bin-ubuntu-x64.tar.gz` | 9,497,583 | `46811a3ecf584307480a220b9ef5ff81b7b22dc41577cbc274ce3afc61f753b1` | `libwhisper.so`、`libggml*.so`，归档内自带 `LICENSE`（1,078 B） | **allow** |

许可拆解：

- whisper.cpp 本体：MIT（`LICENSE`「Copyright (c) 2023-2026 The ggml authors」，1,078 B，SHA-256 `cfc7749b…` 同 commit 版本一致）。义务：保留 MIT 版权与许可文本。
- NVIDIA CUDA 运行库：受 [CUDA Toolkit EULA 12.4（2024-01-12）](https://docs.nvidia.com/cuda/archive/12.4.0/eula/index.html) 约束。Attachment A 明确列出 `cudart.dll`、`cublas.dll`、`cublasLt.dll`、`nvblas.dll`、`nvrtc.dll`、`nvrtc-builtins.dll` 为“may be distributed with applications developed by you”；1.1.2 另要求“应用须有实质性附加功能”“SDK 部分仅由你的应用访问”“不得把 SDK 作为独立产品分发”。→ 随产品分发这些 DLL **允许**，条件是：产品具备实质性附加功能（成立）、仅由本应用加载、随包附 NVIDIA 许可/声明，且不得单独分发。
- `SDL2.dll`：zlib 许可（「Copyright (C) 1997-2023 Sam Lantinga」，2.28.5 LICENSE 884 B）；须保留 notice，且不得声称作者为本项目；SDL2 仅被交互式可执行文件（`whisper-stream`、`whisper-command`、`wchess` 等）导入，`whisper-cli.exe` **不导入** SDL2。
- MSVC 运行库（`MSVCP140.dll`、`VCOMP140.DLL` 等）不在归档内，由系统/VC++ 可再发行组件提供，属环境前提而非本产品再分发物。

推荐决策（直接采用）：

1. 目录只固定 `whisper-cli.exe` + `whisper.dll` + `ggml.dll` + `ggml-base.dll` + CPU 后端 dll + `ggml-cuda.dll` + CUDA 运行库子集；**不分发** `SDL2.dll`、`wchess.exe`、`parakeet*`、`whisper-server.exe`、`test-*` 等无关件（缩小需通知的组件面）。
2. CPU 路线改用 `whisper-bin-x64.zip`/`whisper-bin-ubuntu-x64.tar.gz`（不捆绑 NVIDIA 库），GPU 路线才引入 CUDA 归档。
3. NOTICE 中单列 NVIDIA CUDA EULA + Attachment A 摘录与 SDL2 zlib 文本（若保留 SDL2 依赖件）。
4. 可行性缺口（须与 #128 联动）：whisper.cpp 官方 v1.9.2 **没有** Apple Silicon 的 Mach-O 预编译资产（只有 `whisper-v1.9.2-xcframework.zip` 与各平台 zip/tar），因此 macOS arm64 的 **ASR 路线无法用本报告的官方归档直接固定**；要么另行获批构建/发布流程（自行编译并记录来源与修改），要么 macOS 上暂用 CPU 侧的其它 ASR 路径并诚实标注。此缺口不改变上述许可结论，但会阻塞目录的“三平台 ASR”完整性。

### 3.2 ONNX Runtime v1.32.0（`microsoft/onnxruntime`）

| 归档 | 平台/后端 | 大小 | SHA-256 | 随包 notices | 结论 |
|---|---|---|---|---|---|
| `onnxruntime-win-x64-1.32.0.zip` | win32-x64 CPU | 96,945,131 | `aaa1d04fcf86bd31e84b90bc0cbde80e632bd0720dcc5d8ba05c4fe45c09d127` | `LICENSE`(1,094 B CRLF)、`ThirdPartyNotices.txt`(341,120 B CRLF)、`Privacy.md` | **allow** |
| `onnxruntime-linux-x64-1.32.0.tgz` | linux-x64 CPU | 13,425,244 | `bb169b7e374731730d2ae406fb39de7be4b315f413a9132efe896261c31bb503` | 同上（LF 版 334,795 B） | **allow** |
| `onnxruntime-osx-arm64-1.32.0.tgz` | darwin-arm64 CPU+CoreML（静态进 dylib） | 38,721,388 | `8ddca23f532b9d4fbb279ba9b08dab6c0ac94fdc9aec2eb44a1db7049216c043` | 同上 | **allow**（CoreML 为系统框架，无 Apple 二进制随包） |
| `onnxruntime-win-x64-gpu_cuda12-1.32.0.zip` | win32-x64 CUDA12 + TRT provider | 463,230,136 | `11b2ee6bc3c25b559503ec52eca14515d6e38dc4c532cc3017644b0f01d83a39` | 同上 | **allow（ORT 文件）**；NVIDIA 库外置，TRT **排除** |
| `onnxruntime-linux-x64-gpu_cuda12-1.32.0.tgz` | linux-x64 CUDA12 + TRT provider | 464,621,578 | `78d4893569fb3a9ed61cb860a89241133c33e09b08d25043a1b6e72bd918099b` | 同上 | 同上 |

事实与义务：

- 项目本体 MIT；`ThirdPartyNotices.txt`（334,795 B，SHA-256 `d8696258afcf9df7827a5e01d6b6d55ee9b461b4e82020f5f48242deb9cc2270`）含 **70 个第三方组件**：MIT 18、Apache-2.0 22、BSD-3-Clause 14、BSD-2-Clause 5、BSL-1.0 2、MPL-2.0 1（Eigen，文件级 copyleft）、ISC 1、Zlib 1、Unlicense 1、public-domain 2、Pillow HPND 型 1、Mbed TLS（该分发按 Apache-2.0）。主要组件含 onnx、ggml、nvidia/cutlass、coremltools、protobuf、pybind11、dnnl、TensorFlow、PyTorch/Caffe2、XNNPACK、flatbuffers、abseil-cpp、OpenSSL、SQLite、Dawn、DeepGEMM。
- **MIT LICENSE 单独不足以合规**：必须随包附 `ThirdPartyNotices.txt`（各组件署名/专利/免责/MPL 文件级义务）。
- CUDA 归档**不含**任何 NVIDIA 库（`onnxruntime_providers_cuda.dll` 静态导入 `cublasLt64_12.dll`/`cublas64_12.dll`/`cudart64_12.dll`/`nvcuda.dll`，另查找 `cudnn64_9.dll`、`nvrtc64_120_0.dll`）；TRT provider 依赖外置 `nvinfer_10.dll`、`nvonnxparser_10.dll`、`cudnn64_9.dll`。
- macOS 归档：单一 `libonnxruntime.1.32.0.dylib`（47,589,736 B，SHA-256 `51c5a25a3dfafd74f62f403e6e0dc7881d97c0e627c703a4d9548c5677abc8fd`）已静态含 CoreML EP；`LC_LOAD_DYLIB` 仅指向 `/System/Library/Frameworks/CoreML.framework` 等系统框架，**无 Apple 二进制随包**。
- 附带风险提示（非许可）：归档内 `Privacy.md` 说明官方构建默认开启遥测（1DS/ETW），运行时可 `ORT_DISABLE_TELEMETRY=1` 关闭；集成时应默认关闭并在验收中确认。

推荐决策：

1. 默认随包只发布 **CPU 归档**（三平台），NOTICE 由归档自带 `LICENSE`+`ThirdPartyNotices.txt` 直接透传，不做裁剪。
2. GPU 路线使用 CUDA12 provider，并按 3.1 的 NVIDIA Attachment A 自行固定 `cudart/cublas/cublasLt` 再发行版本（附各自 `LICENSE`）；**不发布 `onnxruntime_providers_tensorrt`**（TRT 条款未审，且不被矩阵需要）。
3. DirectML 不随 ORT 归档发布：`Microsoft.AI.DirectML` 是独立 Microsoft 许可（仅允许在 Windows/Xbox 应用内分发），若启用必须单列该许可与 NuGet 来源，不能记成 ORT MIT。

### 3.3 sherpa-onnx v2.0.4（`k2-fsa/sherpa-onnx`）

上游 Apache-2.0（`LICENSE` 11,358 B，SHA-256 `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30`），tag v2.0.4 树中**只有这一个许可文件，无 NOTICE**。

| 归档 | 平台/后端 | 大小 | SHA-256 | 内嵌 ORT | notices | 结论 |
|---|---|---|---|---|---|---|
| `…win-x64-shared-MD-Release.tar.bz2` | win32-x64 CPU | 28,718,737 | `5a1ad01f99cc4ccb4dfd2078d55bd96a3b22b369e9c55d293202f5851919a84a` | 1.28.2 | **0 个** | allow-with-notices |
| `…linux-x64-shared.tar.bz2` | linux-x64 CPU | 45,551,496 | `941e4d2617bd6cc7a57c0b5db13d1066cecaf1972c500e885bbfd754d441f4d0` | 1.28.2 | **0 个** | allow-with-notices |
| `…osx-arm64-shared.tar.bz2` | darwin-arm64 CPU(+CoreML) | 32,212,661 | `c90764fa60b1a9df34e67e2770a41d1f55e7e412c0f8a38cf43415b5ab8e028e` | 1.28.2 | **0 个** | allow-with-notices |
| `…cuda-12.x-cudnn-9.x-onnxruntime1.28.2-win-x64-cuda.tar.bz2` | win32-x64 CUDA12 + TRT shim | 607,010,805 | `86a80e72f1decb73cd287c811d95c9bacbd604c3957eefa51f53346484ec42e3` | 1.28.2 | **0 个** | allow-with-conditions |
| `…cuda-12.x-cudnn-9.x-onnxruntime1.28.2-linux-x64-gpu.tar.bz2` | linux-x64 CUDA12 + TRT shim | 410,709,961 | `2667bc0a9994d4cf07d3f212bf968a5bef7e4a2a989a80e689d345a9defd1cb1` | 1.28.2 | **0 个** | allow-with-conditions |

要点：

- 5 个归档**均不含** `LICENSE`/`NOTICE`/`ThirdPartyNotices.txt`/`README`/`COPYING`；`libsherpa-onnx-c-api.*` 内嵌 Microsoft ONNX Runtime 1.28.2（build info `git-commit-id=33ca962`），却未附 ORT 许可与第三方通知 → **再分发方必须补附 ORT MIT LICENSE + ORT 1.28.2 `ThirdPartyNotices.txt`**，否则不满足 MIT/Apache-2.0 的通知义务。
- CUDA 归档不含 NVIDIA 运行库；但随包附带 `onnxruntime_providers_tensorrt.*` shim，指向外置 TRT。**建议剔除 TRT shim**，仅保留 CUDA provider。
- 二进制字符串出现 `kaldi-native-fbank`（Apache-2.0）、`openfst`（Apache-2.0）、`utf8proc`（MIT）、`sentencepiece`（Apache-2.0）、`cppjieba`（MIT）标记 → 这些静态链接组件的精确版本与归属**待核实**（P2）；随包 NOTICE 须至少列出其名称与许可链接。
- `espeak-ng`（GPL-3.0）在审计的 5 个归档中**仅出现在“已弃用”提示字符串**，未发现 `espeak_ng` 符号引用（`libsherpa-onnx-c-api` 静态链接面按字符串推断）。因此就本次审计的字节而言，未构成对 GPL-3.0 代码的实际再分发；但该推断不是 SBOM 级结论。**若要求 GPL-free 的确定性证据，应改用 `-no-tts` 变体，并对该变体单独补做 per-asset 审计**（成员、内嵌 ORT、SHA-256 均不同）；未审计的变体不得登记为已核。
- 未审计/不许可：其余 308 个资产（static、Debug、x86、win-arm64、jni、cuda13、按 ORT 版本命名的 macOS 变体、python wheel、模型）。

推荐决策：

1. 目录固定**本次已审计的 5 个归档**与其 SHA-256（win/linux/osx 的 shared 含 TTS 变体 + 两个 CUDA 12 变体），随包补 ORT 1.28.2 通知；CUDA 变体剔除 TRT shim、NVIDIA 库按 EULA 另行固定。
2. 若更希望交付 GPL-free 体积更小的构建，则需**另做一次 `-no-tts` 变体的 per-asset 审计**（成员、内嵌 ORT 版本、SHA-256 都会变），审计通过前不得把 `-no-tts` 登记为已核；本记录不覆盖该变体。
3. 不接受“入口程序 Apache-2.0 即整包合规”的登记方式：目录 schema 必须能表达“内嵌依赖 + 各自通知文件”。

## 4. 排除项与替代路径（目录/套件/镜像一律不得包含）

| 被排除制品 | 排除原因 | 替代/回归条件 |
|---|---|---|
| 3D-Speaker ERes2Net ONNX | 重托管仓无许可声明，上游卡无 `LicenseLink`，授权链不可审计 | 取得上游/转换者书面再分发确认后回归；期间用 CC-BY-4.0 WeSpeaker 并署名，或暂不启用声纹聚类（诚实报不可用） |
| Xenova CLAP ONNX（组合/独立塔） | 转换仓无 license 字段 | 由本项目从 `laion/larger_clap_music_and_speech`（Apache-2.0）自行导出，记录导出脚本/上游 revision/产物哈希并声明修改 |
| onnx-community AST ONNX | 转换仓无 license 字段 | 由本项目从 `MIT/ast-finetuned-audioset-10-10-0.4593`（BSD-3-Clause）自行导出，附 BSD 文本与免责声明 |
| Xenova / onnx-community Wav2Vec2 ONNX | 两个转换仓均无 license 字段 | 默认改用 whisper.cpp DTW 词级时间；或自行从 `facebook/wav2vec2-base-960h`（Apache-2.0）导出 |
| ORT `providers_tensorrt`（含 sherpa 自带 shim） | TRT 条款未审、矩阵不需要 | 不发布该文件；需要时另开许可任务 |
| `Microsoft.AI.DirectML`（若未来启用） | 独立 Microsoft 许可，仅限 Windows/Xbox 应用内分发 | 单列许可与来源；或在 ORT 中禁用 DML EP |
| `@fugood/whisper.node`、`sherpa-onnx-node` CUDA 包、ONNX Whisper q4 | 现 manifest 已因质量/崩溃排除；本轮未做许可审查，**不得以“已排除”代替许可结论** | 若复用需另做许可审查（npm 包内同样捆绑 ORT 二进制） |

## 5. 随包 NOTICE 清单（实现阶段必须生成并校验）

1. `MIT-openai-whisper.txt`（OpenAI 2022）与 `MIT-ggml.txt`（The ggml authors 2023-2026）。
2. `MIT-CNRS-pyannote-segmentation.txt`（CNRS 2022）。
3. `MIT-Silero.txt`（Silero Team 2020-present）。
4. `MIT-Microsoft-e5.txt`（Microsoft Corporation）与 `MIT-OpenAI-CLIP.txt`（OpenAI 2021）。
5. `Apache-2.0-sherpa-onnx.txt`（k2-fsa）+ 其静态链接组件条目（kaldi-native-fbank、OpenFst、utf8proc、sentencepiece、cppjieba）。
6. `MIT-ONNX-Runtime.txt` + `ONNX-Runtime-ThirdPartyNotices-1.32.0.txt`（334,795 B / Windows CRLF 341,120 B）+ `ONNX-Runtime-ThirdPartyNotices-1.28.2.txt`（sherpa 内嵌版本）。
7. `NVIDIA-CUDA-EULA-12.4-AttachmentA.txt`（含 1.1.2 分发要求摘录）+ 各 CUDA 再发行 DLL 的版本与来源。
8. `SDL2-zlib.txt`（仅在保留 SDL2 依赖件时）。
9. `CC-BY-4.0-WeSpeaker-attribution.txt`（仅在使用 WeSpeaker 时）。

目录 schema 需新增字段：`notices[]`（文件相对路径 + SHA-256）、`embeddedDeps[]`（名称/版本/许可/通知文件），禁止只存单一 `license.name`。

## 6. 残余风险与未覆盖项

- 未做法律意见；NVIDIA/cuDNN/Apple/CoreML 条款的最终适用性需法务确认（记录为 `pending-legal`，不阻塞 CPU 路线）。
- sherpa-onnx 内嵌第三方组件仅有字符串证据，精确版本/许可归属待核实（P2，不阻塞入口功能但应尽快补）。
- `pyannote/segmentation-3.0` 上游 gated：我们依赖第三方转换件，若需完全自证授权链应自行导出。
- 未覆盖：sherpa-onnx 其余 308 个资产、ort 其余平台归档、CUDA13 变体、模型权重微调衍生件。
- 真机/性能/质量证据不在本票（#129/#130/#161）。

## 7. 对 #128 与目录实现的直接建议

1. **目录 schema v2 的许可闸门**按本报告 §5 字段执行：缺 `notices` 或缺内嵌依赖声明 → 拒绝进入目录。
2. **默认套件 `local-complete-v1`** 在补齐上述 NOTICE 前应为：Whisper（allow）+ Silero VAD（allow）+ pyannote 分割（allow）+ e5-small/CLIP（allow）；AST/CLAP/对齐/声纹四项在各自替代路径完成前**诚实报不可用**。
3. 3D-Speaker 旧安装标 `license_blocked`，不自动删除、不激活；镜像（#160）**不得**镜像任何 `blocked` 制品。
4. 任何“转换仓未声明许可”的 ONNX 件视为硬失败（`MEDIA_MODEL_LICENSE_BLOCKED`），不得以“上游宽松”推定。
