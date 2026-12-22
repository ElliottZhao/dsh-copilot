# 本地音频模型运行时与打包调研（runtime-and-packaging）

- 任务：tree=tree-bf6e72518a818199，task=audio-model-research；范围＝Node/Cordis DSH Host 插件的本地 CUDA 音频模型运行时与打包。
- 调研日期：2026-12-22（Asia/Shanghai，16:46–17:05 实测/访问）。所有 URL 访问日期均为 2026-12-22。
- 方法边界：严格遵守只读探测本机 + 检索官方一手来源；**未安装/下载任何依赖或模型、未运行推理、未编译**。因此本文的运行时能力均来自官方文档/仓库源码/npm 与 PyPI 元数据，性能与真机加载属于“待冒烟验证”，见第 8 节。
- **需求变更**：lead 于 16:52 转达用户新增硬性方向——希望纯 TypeScript/Node 调用本地 CUDA 模型、不安装 Python runtime。故第 0 节按“无 Python 优先”给出推荐，Python 路线保留为备选与事实底稿（第 2–3 节）。

## 0. 推荐架构（结论先行）

### 0.1 推荐 MVP（无 Python、真正用本机 CUDA）：Node Host + whisper.cpp 官方 Windows CUDA 12.4 预编译 sidecar

一句话：**不装 Python、不装 CUDA Toolkit/nvcc，也不要求 Node 原生 CUDA 插件**；由 DSH 插件下载/携带官方 whisper.cpp 的 `whisper-cublas-12.4.0-bin-x64.zip`（内含 exe、ggml 运行库、CUDA 12.4 运行 DLL、SDL2.dll），Node 以子进程调用 `whisper-cli.exe` 或 `whisper-server.exe`，模型用官方 ggml 量化多语 Whisper。

组成：
1. **推理二进制**：`whisper.cpp` 官方 release `v1.9.2` 的 Windows x64 CUDA 12.4 资产 `whisper-cublas-12.4.0-bin-x64.zip`，Content-Length=670,611,449 字节（约 640 MiB）；官方 master 的 release CI 明确把 CUDA Toolkit 12.4 的 bin 下 DLL 和 SDL2.dll 打进 zip，因此**不要求系统预装 CUDA Toolkit/nvcc**，只需 NVIDIA 驱动（本机 591.74）。证据：[release v1.9.2 资产](https://github.com/ggml-org/whisper.cpp/releases/tag/v1.9.2)、[release.yml windows-cuda job](https://github.com/ggml-org/whisper.cpp/blob/master/.github/workflows/release.yml)、[whisper.cpp README NVIDIA GPU 段](https://github.com/ggml-org/whisper.cpp#nvidia-gpu-support)。
2. **模型（建议候选，最终由模型选型结论定）**：`ggerganov/whisper.cpp`（MIT，HF API 返回 license=mit）中的多语 ggml 量化档：`ggml-large-v3-turbo-q5_0.bin` 574,041,195 字节（约 547 MiB）、`ggml-large-v3-turbo-q8_0.bin` 874,188,075 字节、`ggml-large-v3-q5_0.bin` 1,081,140,203 字节、`ggml-large-v3-turbo.bin`（fp16）1,624,555,275 字节。来源：[HF 模型仓库 ggerganov/whisper.cpp](https://huggingface.co/ggerganov/whisper.cpp)、[HF API ?blobs=true](https://huggingface.co/api/models/ggerganov/whisper.cpp?blobs=true)。
3. **Node 侧**：Host 插件（Electron/Node 24）只做编排——ffmpeg（本机已有 9.0.1）先把任意音视频解码为 16 kHz 单声道 PCM/WAV（whisper-cli 只接受 16-bit WAV，见 [README Quick start](https://github.com/ggml-org/whisper.cpp)）；再以 `child_process.spawn` 启动 sidecar，`windowsHide: true`，优先让 `cwd`/PATH 指向解压目录以加载随包 DLL；结果用 stdout/stderr 或 `whisper-server` 的本地 HTTP 返回。
4. **生命周期**：单 GPU 队列（并发 1）；每次任务前用 `nvidia-smi --query-gpu=memory.free,memory.used,memory.total --format=csv,noheader,nounits` 做准入（本机实测空闲约 2952 MiB，必须留 headroom，不足则排队/降档/回退）；空闲 TTL 到期直接终止 sidecar 进程（进程退出即释放 CUDA context 与显存）；Windows 上用 Job Object（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）保证宿主崩溃时子进程不留守。

为什么选它：同时满足 ①不装 Python；②不装系统 CUDA Toolkit/cuDNN（预编译包自带 CUDA 12.4 DLL）；③不要求 Electron 宿主加载 Node 原生插件（无 N-API/ABI 维护面）；④官方 ggml 量化模型小（0.57–1.08 GB）且多语；⑤许可证干净（whisper.cpp MIT、ggml 权重仓库 MIT）。

风险/限制：
- **不是 npm 包**：需从 GitHub Releases 下载 640 MiB 级 zip（或插件离线包导入），需自建校验/缓存/更新；GitHub 直连在本机经代理可达（见 5.1）。
- **版本窗口**：官方 v1.9.0–v1.9.2 仍有 Windows CUDA 资产；v1.9.3–v1.9.6 的 release 只有源码（expanded_assets 实测为空），开发构建 b5907（2026-11-30）改用新命名 `whisper-bin-win-cuda-12.4.0-x64.zip`。MVP 应 pin 到 `v1.9.2`（或把 dev build 作为显式预发布通道），不要依赖 latest 资产永远存在。
- **未实测**：本轮不能运行推理，未验证该 zip 在本机驱动 591.74/RTX 4060（sm_89）上实际加载、显存峰值、速度与识别质量；列入上线前 smoke test（第 8 节）。

### 0.2 备选一（最“纯 npm/TS”，但 **不是 CUDA**）：onnxruntime-node 的 DirectML EP + ONNX Whisper（可直接用 @huggingface/transformers 4.3.2）

- `onnxruntime-node` 最新 1.31.1（npm 发布 2026-10-26；解包约 307.6 MB；N-API v6 + postinstall 下载逻辑）：官方支持表写明 **Windows x64 预编译仅有 CPU、WebGPU(实验)、DirectML；CUDA 仅 Linux x64**。`install-metadata.js` 中 `win32/x64` 的 requirements 为空，CUDA manifest 只有 `linux/x64:cuda12`——Windows 的 npm 包拿不到 CUDA EP。来源：[README 支持表](https://github.com/microsoft/onnxruntime/blob/main/js/node/README.md)、[install-metadata.js](https://github.com/microsoft/onnxruntime/blob/main/js/node/script/install-metadata.js)、[npm registry](https://registry.npmjs.org/onnxruntime-node)。
- `@huggingface/transformers` 最新 4.3.2（npm 2026-10-27；Apache-2.0；依赖 `onnxruntime-node` 1.30.0）：其 `src/backends/onnx.js` 在 Node/win32 只注册 `dml`、`webgpu`(实验)、`cpu` 三种设备；`cuda` 只在 Linux x64 注册。`device: 'dml'` 走 DirectML，底层是 DirectX 12 GPU 加速，RTX 4060 可用，但**不是 CUDA**。来源：[源码 src/backends/onnx.js@4.3.2](https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/src/backends/onnx.js)、[npm metadata](https://registry.npmjs.org/@huggingface%2Ftransformers)。
- DirectML EP：微软官方定位为 DirectX 12 上的硬件加速库，支持 DirectML 1.15.2 / 最高 ONNX opset 20（GridSample 5D、DeformConv 暂不支持），要求 Windows 10 1903+ 与 DirectX 12 GPU；不需要 CUDA/cuDNN。来源：[ORT DirectML EP 文档](https://onnxruntime.ai/docs/execution-providers/DirectML-ExecutionProvider.html)。
- 模型：ONNX 版 Whisper 可直接从 HF 拉取，例如 `onnx-community/whisper-large-v3-turbo` 的 `onnx/encoder_model_int8.onnx` 644.8 MB + `decoder_model_merged_int8.onnx` 439.9 MB（约 1.08 GB），或 q4/q4f16 档（encoder_q4f16 370 MB + decoder_model_merged_q4f16 193.5 MB，约 0.56 GB）；文件大小来自 [HF API](https://huggingface.co/api/models/onnx-community/whisper-large-v3-turbo?blobs=true)。注意该仓库 API 未返回 license 字段（模型权重上游 Whisper 为 MIT），若随产品分发需先补齐许可证确认。
- 评价：这是“无 Python + 全 npm/TypeScript API + 用上 RTX 4060”的最省分发方案，但 GPU 路径是 DirectML 而非 CUDA，且 Transformer.js/DirectML 对大型 Whisper 的算子覆盖、显存峰值、延迟未实测。适合作为**对 CUDA 字样不执着的纯 npm 备选**，或作为没有 NVIDIA 驱动环境时的通用回退。

### 0.3 备选二（若允许 Python，功能与生态最稳）：uv 管理 Python 3.12 + faster-whisper 1.2.1 / CTranslate2 4.9.4 sidecar

- 不需要系统 CUDA Toolkit/nvcc：CTranslate2 官方 Windows wheel 支持 GPU，但要求自备 CUDA 12.x 的 cuBLAS 与 cuDNN 9 运行库；截至 2026-12-22，`nvidia-cublas-cu12` 与 `nvidia-cudnn-cu12==9.*` 在 PyPI 均已提供 `win_amd64` wheel，可纯 pip/uv 安装（合计约 1.1–1.4 GB 下载、安装后更大）；无需系统 nvcc。来源：[faster-whisper README Requirements/GPU](https://github.com/SYSTRAN/faster-whisper#requirements)、[CTranslate2 v4.5.0 release note（cuDNN 9，不再兼容 cuDNN 8）](https://github.com/OpenNMT/CTranslate2/releases/tag/v4.5.0)、[PyPI nvidia-cublas-cu12](https://pypi.org/pypi/nvidia-cublas-cu12/json)、[PyPI nvidia-cudnn-cu12](https://pypi.org/pypi/nvidia-cudnn-cu12/json)。
- 本机已由 uv 预装 managed Python 3.11.16/3.12.14/3.13.15/3.14.7（`%APPDATA%\uv\python`），创建 3.12 独立环境无需再下载解释器；首推 3.12.14（非 3.14），理由见第 2 节。
- 模型：`Systran/faster-whisper-large-v3`（MIT，model.bin 3,087,284,237 字节 ≈2.88 GiB）；turbo 版现重定向到 `dropbox-dash/faster-whisper-large-v3-turbo`（MIT，model.bin 1,617,884,929 字节 ≈1.51 GiB）。来源：[HF API large-v3](https://huggingface.co/api/models/Systran/faster-whisper-large-v3?blobs=true)、[HF API turbo](https://huggingface.co/api/models/mobiuslabsgmbh/faster-whisper-large-v3-turbo?blobs=true)。
- 显存证据（第三方作者在 RTX 3070 Ti 8GB 上测得，不是本机实测）：faster-whisper large-v2 int8、beam=5 显存 2926 MB；batch_size=8 时 4500 MB；distil-whisper-large-v3 int8 1477 MB。本机空闲仅约 2952 MiB，large-v3/v2 int8 基本贴顶，默认应选 turbo/更小档或 int8 量化并做准入控制。来源：[faster-whisper README Benchmarks](https://github.com/SYSTRAN/faster-whisper)。
- 评价：ASR 吞吐/量化生态成熟（compute_type int8、int8_float16 等）、Python 3.12 环境可复现；但违背用户“不安装 Python runtime”的新方向，且分发需带 Python 解释器 + 约 1.3 GB CUDA pip 包 + 模型，Windows 上 cuBLAS/cuDNN DLL 搜索路径需冒烟调试（见 3.3、第 8 节）。保留为 A 方案验证失败时的回退。

### 0.4 其他候选与排除理由（详见第 4 节）

| 候选 | 无 Python | 本机可用 GPU 路径 | 结论 |
|---|---|---|---|
| whisper.cpp 官方预编译 (A) | 是（原生 exe，Node spawn） | CUDA 12.4（包内 DLL） | **推荐 MVP** |
| onnxruntime-node + DirectML + transformers.js (B) | 是（npm 原生 .node） | DirectML/DX12，非 CUDA | **纯 npm 备选**；需产品接受非 CUDA 并实测 |
| uv + faster-whisper/CTranslate2 (C) | 否（Python 3.12 sidecar） | CUDA 12 + cuDNN 9（pip nvidia wheels） | 生态回退方案 |
| llama.cpp 官方预编译 + llama-server/llama-mtmd-cli | 是 | CUDA 12.4；支持音频 LLM（Qwen3-ASR、Voxtral Mini 3B、Ultravox） | 备选：面向“音频理解/音频 LLM”，分发约 0.8 GB 二进制 + GGUF；8GB 显存紧张需实测 |
| sherpa-onnx-node 2.0.4 | 是 | 预编译 win-x64 约 24.5 MB，官方示例全为 CPU；npm 无官方 CUDA 版本 | CPU 语音/VAD 可用；CUDA 需自编，不满足 |
| node-llama-cpp 3.22.4 | 是（npm 原生） | 有 win-x64-cuda 预编译包，但官方文档要求系统装 CUDA Toolkit 12.4+/13.1+（本机无）；未发现音频输入 API | 不作为音频主路径；若用 llama.cpp 音频应直接 spawn 官方 llama-server/CLI |
| Ollama | 否（需另装 Ollama 二进制/服务） | npm `ollama` 仅为 JS 客户端（0.6.4） | 排除：不是可嵌入运行时，且官方 README 未声明音频输入 |
| 纯 JS/WASM（无任何原生二进制） | 是 | **无法使用 CUDA**：WASM 在沙箱内，无 CUDA 驱动绑定；onnxruntime-web WASM 仅 CPU；whisper.cpp 的 npm 包 whisper.cpp 是 Emscripten WASM（CPU）；WebGPU 只在浏览器/渲染进程且非 CUDA | 若“连原生二进制都不允许”则必须放弃 CUDA，接受 CPU/WASM 或降级为远程服务 |

### 0.5 决策建议（给 lead 的落点）

- 把“纯 TS/Node、无 Python”作为硬约束时：**默认交付 A**（whisper.cpp 官方预编译 CUDA sidecar）；同时保留 B 作为零 Python、纯 npm 的试验开关（product 需确认“DirectML 而非 CUDA”可接受）。不要承诺 onnxruntime-node 在 Windows 上能走 CUDA——官方预编译不支持。
- 若 A 的真机 smoke test（zip 内 DLL 加载/sm_89 kernel/显存/延迟）不通过，且不能装 Python：退到 B（DirectML/CPU）；若允许 Python：退到 C。
- 所有需要 NATIVE 二进制的方案都无法避免约 300 MB–1.3 GB 级本地二进制占用；模型另计 0.5–3 GB。C 盘可用 24.1 GB 在“只装一套运行时 + 两个量化模型”下够用，但 D 盘不可用（约 0.1 GB 可用），所有缓存必须留在 C 并做容量守卫。

## 1. 本机只读基线（2026-12-22 实测，命令输出摘要）

| 项 | 实测 | 备注 |
|---|---|---|
| GPU | NVIDIA GeForce RTX 4060 Laptop GPU，compute capability 8.9（Ada），WDDM，显存 total 8188 MiB / used 5005 MiB / free 2952 MiB | `nvidia-smi --query-gpu=name,compute_cap,memory.total,memory.used,memory.free,driver_version --format=csv` |
| 驱动 | 591.74；nvidia-smi 报 CUDA Version 13.1 | 支持 CUDA 12.x/13.0 运行库（向后兼容），无 nvcc |
| CUDA/cuDNN 系统库 | System32 无 cublas64_12.dll、cublasLt64_12.dll、cudart64_12.dll、cudnn_ops64_9.dll；无 `C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA`、无 `C:\Program Files\NVIDIA\CUDNN`；`nvcuda.dll` 存在（驱动自带） | 系统未装 CUDA Toolkit/cuDNN |
| 编译工具 | PATH 上无 cl、cmake、ninja、nvcc | 从源码构建 native 模块/需 nvcc 的方案在本机当前不可行 |
| CPU/RAM | i7-14650HX，16 核 24 线程；物理内存 31.7 GB，探测时可用约 1.9 GB | 宿主机同时跑较多应用，模型加载峰值需考虑内存压力 |
| 磁盘 | C: 已用 274.9 GB / 可用 24.1 GB（df 25 GiB）；D: 已用 652.8 GB / 可用 0.1 GB（df 70 MiB） | D 盘基本满，不可作为模型/缓存盘 |
| VC++ 运行库 | x64 已安装 v14.51.36247.00；System32 有 vcruntime140.dll、vcruntime140_1.dll、msvcp140.dll、concrt140.dll；无 zlib1.dll/zlibwapi.dll | uv 管理的每个 Python 目录也自带 vcruntime140*.dll |
| uv / Python | uv 0.12.18；已有 managed Python 3.11.16、3.12.14、3.13.15、3.14.7；系统 Python 3.14.7（无 ML 包）；uv cache `%LOCALAPPDATA%\uv\cache` 369 MB | uv python 目录 `%APPDATA%\uv\python` |
| 其他 | ffmpeg 9.0.1（winget Gyan full build）；`~/.cache/huggingface` 已存在且约 1.8 GB；本 shell 环境有 `HF_ENDPOINT=https://hf-mirror.com`、`HTTP_PROXY/HTTPS_PROXY=http://127.0.0.1:7897`、`NODE_USE_ENV_PROXY=1` | DSH 生产宿主是否继承这些环境变量需插件自行兼容 |

## 2. 问题(1)：uv 独立 Python 3.11/3.12 环境是否可行；Python 3.14 的 wheel 支持（截至 2026-12-22）

### 2.1 uv 可行性：可行，且本机无需再下载解释器

- uv 官方文档《Installing and managing Python》：uv 可自动安装并管理独立 Python，项目可用指定版本创建环境；`uv python install`、`uv venv --python 3.12` 是官方支持的用法。来源：[uv docs: Installing Python](https://docs.astral.sh/uv/guides/install-python/)（访问 2026-12-22）。
- uv 官方《Using uv with PyTorch》提供按 CUDA 索引（cu126/cu128/cu130 等）配置项目依赖的方式，并说明可自动选择 PyTorch 后端。来源：[uv docs: Using uv with PyTorch](https://docs.astral.sh/uv/guides/integration/pytorch/)（访问 2026-12-22）。
- 本机实测：`uv python list --only-installed` 已列出 `%APPDATA%\uv\python\cpython-3.11.16-windows-x86_64-none`、`cpython-3.12.14-windows-x86_64-none`（以及 3.13.15、3.14.7），均为 uv 预下载的 python-build-standalone；创建 3.11/3.12 的隔离 venv 不需要联网安装解释器。每个 managed Python 目录自带 vcruntime140.dll/vcruntime140_1.dll。
- 分发含 Python 的插件时：不要把 `.venv` 放进 npm 包或程序资源目录（不可跨机复用、路径长、被杀软扫描）；宜首次启用时在用户数据目录用 `uv venv --python 3.12` + 锁文件 `uv sync` 复现，或随离线 wheelhouse 分发。此段为架构建议，uv 的实际安装/同步本轮未执行。

### 2.2 包支持矩阵（PyPI 官方 JSON 元数据，2026-12-22 查询）

| 包 | 最新版（发布日期） | requires_python / License | Windows 轮子与 Python 3.14 | 来源 |
|---|---|---|---|---|
| torch | 2.16.0（2026-12-17） | >=3.11；License 表达式为 Apache-2.0 等多项组合；classifiers 列到 3.11–3.15 | PyPI wheel：cp311、cp312、cp313、cp314、cp314t、cp315、cp315t 的 win_amd64（各约 132 MB，CPU 默认包）；**cp314 有正式 win_amd64 wheel** | [PyPI torch JSON](https://pypi.org/pypi/torch/json) |
| torch（CUDA 轮子，官方索引） | 索引页最高版本因 tag 而异（见下） | — | cu128 索引：最高 2.9.1，含 win_amd64 cp314；cu129 索引：最高 2.9.1，含 cp314 win_amd64；cu130 索引：最高 2.14.1；**cu132 索引：含 2.16.0，cp311–cp315(含 cp314t) win_amd64**；cu126 索引最高 2.9.1（cp314） | [PyTorch cu128 index](https://download.pytorch.org/whl/cu128/torch/)、[cu129](https://download.pytorch.org/whl/cu129/torch/)、[cu130](https://download.pytorch.org/whl/cu130/torch/)、[cu132](https://download.pytorch.org/whl/cu132/torch/) |
| ctranslate2 | 4.9.4（2026-12-18） | >=3.9；MIT | win_amd64 wheel 覆盖 cp39、cp310–cp315（含 cp314、cp314t、cp315）；cp312 win_amd64 约 23.6 MB、cp314 约 23.9 MB | [PyPI ctranslate2 JSON](https://pypi.org/pypi/ctranslate2/json) |
| transformers | 5.27.1（2026-12-11） | >=3.11；Apache-2.0 | 纯 Python `py3-none-any`（14.0 MB），classifiers 列 3.11–3.14；依赖：huggingface-hub>=2.4,<3、numpy>=1.17、packaging、pyyaml、regex>=2025.10.22、tokenizers>=0.23.1,<0.24、typer、safetensors>=0.8.0、tqdm、kernels>=0.19.1,<0.20 等 | [PyPI transformers JSON](https://pypi.org/pypi/transformers/json) |
| tokenizers | 1.0.0（2026-12-16）；0.23.1 为 transformers 所需分支 | >=3.11（1.0.0）；Apache-2.0 | 1.0.0：cp311-abi3-win_amd64（1.8 MB）与 cp314t win_amd64；0.23.1：cp310-abi3-win_amd64（abi3 向前兼容 3.14） | [PyPI tokenizers JSON](https://pypi.org/pypi/tokenizers/json) |
| onnxruntime-gpu | 1.32.0（2026-11-13） | >=3.11；MIT | win_amd64：cp311、cp312、cp313、cp314（157.8–158.5 MB）；**有 cp314**。extras：cuda→nvidia-cuda-nvrtc~=13.0/nvidia-cuda-runtime~=13.0/nvidia-cufft~=12.0/nvidia-curand~=10.0；cudnn→nvidia-cudnn-cu13~=9.0 | [PyPI onnxruntime-gpu JSON](https://pypi.org/pypi/onnxruntime-gpu/json) |
| onnxruntime（CPU） | 1.32.0 | >=3.11；MIT | cp314 win_amd64 存在 | [PyPI onnxruntime JSON](https://pypi.org/pypi/onnxruntime/json) |
| faster-whisper | 1.2.1（2025-10-31） | >=3.9；MIT | `py3-none-any`（1.1 MB）；依赖 ctranslate2<5,>=4.0、huggingface-hub>=0.21、tokenizers<1,>=0.13、onnxruntime<2,>=1.14、av>=11、tqdm | [PyPI faster-whisper JSON](https://pypi.org/pypi/faster-whisper/json) |
| av（PyAV） | 19.1.0 | >=3.12 | cp312-abi3-win_amd64（30.1 MB）→ 兼容 3.14；另有 cp314t-win_amd64 | [PyPI av JSON](https://pypi.org/pypi/av/json) |
| numpy | 2.5.5 | >=3.12 | cp314、cp314t win_amd64 存在 | [PyPI numpy JSON](https://pypi.org/pypi/numpy/json) |
| huggingface-hub | 2.8.0 | >=3.10；Apache-2.0 | `py3-none-any` | [PyPI huggingface-hub JSON](https://pypi.org/pypi/huggingface-hub/json) |

结论（截至 2026-12-22）：
1. **Python 3.11/3.12 环境用 uv 完全可行**：本机 managed Python 已在位；官方文档与 PyPI 轮子齐全。
2. **Python 3.14 不再是 PyTorch/CTranslate2/Transformers/ONNX Runtime 的盲区**：上述四个主线包均有 cp314 兼容的 Windows 轮子（PyTorch 2.16.0 PyPI 直接有 cp314 win_amd64；官方 PyTorch 索引的 cp314 win_amd64 CUDA 轮子需选对索引：2.16.0 只在 cu132 索引，cu128/cu129 上最高 2.9.1 但也已有 cp314）。faster-whisper 的二进制依赖 tokenizers 用 abi3、av 用 cp312-abi3、numpy/onnxruntime 有 cp314 轮子，因此依赖链在“轮子可用性”层面成立。
3. **但仍建议配 3.12.14 而不是 3.14.7**：本机已装 3.12.14 无需下载；faster-whisper 1.2.1 只列 classifiers 到 3.11 且约束 tokenizers<1（解析到 0.23.1 的 abi3 轮子，可用，但属于旧分支）；Python 3.14 下需实际解析整棵依赖树（含 kernels、typer、regex 等）并冒烟验证，本轮未安装验证。
4. **PyTorch 2.16.0 的 Windows CUDA 轮子只有 cu132 索引**（cu130 最高 2.14.1、cu128/cu129 最高 2.9.1）；而本机驱动 nvidia-smi 报 CUDA 13.1。若用 PyTorch，保守选择与驱动匹配的代际（2.14.1+cu130 或 2.9.1+cu128/cu129；后者本机索引有 cp314）并实测；不要直接把 cu132 当作已验证。

## 3. 问题(2)：RTX 4060 Laptop 8GB + 驱动 591.74/CUDA 13.1 下各运行时的 CUDA/cuDNN 需求

### 3.1 总表

| 运行时 | 需要的 CUDA/cuDNN | 系统 nvcc/Toolkit？ | 安装来源与体积证据 | 本机判断 |
|---|---|---|---|---|
| whisper.cpp 官方 win-x64 CUDA 预编译（无 Python 路线 A） | CUDA 12.4 运行库（随 zip 打包 cudart/cuBLAS 等 DLL） | **不需要** | release v1.9.2 `whisper-cublas-12.4.0-bin-x64.zip` 670,611,449 B；CI 从 CUDA 12.4 Toolkit bin 复制全部 DLL + SDL2.dll 后压缩 | 驱动 591.74 满足 CUDA 12.4 运行要求；待真机冒烟 |
| llama.cpp 官方 Windows CUDA 预编译 | CUDA 12.4 运行库 | 不需要 | b13599：`llama-b13599-bin-win-cuda-12.4-x64.zip` 407,689,630 B + 配套 `cudart-llama-bin-win-cuda-12.4-x64.zip` 391,443,627 B，两者都要；另有 CUDA 13.5 版本（本机驱动报 13.1，不建议首试） | 可用，但二进制 ~0.8 GB、模型另计 |
| node-llama-cpp 3.22.4 预编译 | 官方 CUDA 指南称预编译以 CUDA Toolkit 12.4 与 13.1 编译，要求系统安装 CUDA Toolkit 12.4+ 或 13.1+；否则尝试源码构建（需 cmake/nvcc） | 官方文档要求有 Toolkit（本机无） | npm 可选包：`@node-llama-cpp/win-x64-cuda` 解包 203.7 MB、`win-x64-cuda-ext` 解包 315.8 MB（另有 vulkan 76.3 MB、cpu 34.6 MB）；包内是否自带全部 CUDA DLL 未验证，文档口径为需 Toolkit | 本机不具备“免 Toolkit”的官方保证；不选 |
| onnxruntime-node（无 Python 路线 B/DirectML） | 不需要 CUDA/cuDNN；DirectML 用 DirectX 12 GPU + 驱动 | 不需要 | npm 1.31.1 解包 307.6 MB；Windows 预编译 CPU/DirectML/WebGPU(实验) | 可直接 npm 安装；非 CUDA |
| sherpa-onnx-node 2.0.4（无 Python） | 预编译包未声明 CUDA；官方 Node 示例为 CPU；CUDA 需自行编译 | 若自编 CUDA 版需 Toolkit/CMake/MSVC | npm `sherpa-onnx-win-x64` 解包 24.5 MB（7 files，只能容纳 CPU onnxruntime.dll 量级） | 现成包不支持 CUDA |
| PyTorch cu128/cu129（Python） | wheel 自带该 CUDA 版本的运行库；PyPI requires_dist 只对 Linux 拉 nvidia-* 包，Windows 无 nvidia-* 依赖，且 cu128 cp312 Windows wheel 高达 2.86 GB → 强烈提示 cuBLAS/cuDNN 等已打进 wheel（**未解包核实**，安装后应列 `torch\lib` 确认） | 预编译安装不需要 nvcc | torch 2.9.1+cu128 cp312 win：2,862,033,275 B；2.14.1+cu130 cp312 win：1,990,608,063 B；2.16.0+cu132 cp312 win：569,707,858 B（体积骤降原因未核实，需确认是否还需额外包） | 驱动 591.74 适配 cu128/cu129/cu130；cu132 2.16.0 待验证 |
| CTranslate2 4.9.4 + faster-whisper（Python） | CUDA 12.x 的 cuBLAS（cublas64_12.dll、cublasLt64_12.dll）+ **cuDNN 9**（cuDNN 8 不兼容；见下） | 安装预编译 wheel 不需要 nvcc | ctranslate2 wheel 仅 23.6 MB（不含 CUDA 库）。cuBLAS：`nvidia-cublas-cu12` win_amd64 最新几版为 12.8.3.14–12.9.2.10，552.6–578.4 MB；cuDNN：`nvidia-cudnn-cu12` 有 51 个 win_amd64 版本，9.5.1.17–9.9.0.52 的 wheel 为 565.4–767.8 MB，最新 9.29.0.40 也有 win_amd64 轮子 | pip/uv 可装齐所需 DLL；Windows DLL 搜索路径需调试 |
| onnxruntime-gpu 1.32.0（Python，仅作参考） | 新版默认对 CUDA 13.x 构建（文档：自 1.27 起 PyPI GPU 包默认 CUDA 13.0，另有 CUDA 12.x 独立包）；cuDNN 8 与 9 不互通 | 不需要 nvcc | extras：`onnxruntime-gpu[cuda,cudnn]` 会拉 nvidia-cuda-runtime~=13.0 等 + nvidia-cudnn-cu13~=9.0（win_amd64 的 cudnn-cu13 9.26–9.29 轮子 406–436 MB） | 可用但需注意 CUDA 13 与 cuDNN 9 配套 |

### 3.2 关键判断：不用 nvcc，pip/uv 是否足够？

- **PyTorch**：用官方索引预编译 wheel 不需要 nvcc/CUDA Toolkit；驱动够新即可。Windows 上是否 100% 自带全部 CUDA/cuDNN DLL（还是需要系统 Toolkit）以安装后检查 `torch\lib` 与 `torch.cuda.is_available()` 为准（本轮未安装；PyPI 依赖声明与 wheel 体积指向自带，Linux 则明确通过 nvidia-* wheels 提供）。
- **CTranslate2/faster-whisper**：**是，pip/uv 安装的预编译 wheel + NVIDIA 官方 PyPI 运行库轮子原则上足够，不需要系统 nvcc 或完整 CUDA Toolkit**。但 CTranslate2 的安装文档存在版本口径滞后：其 Installation 页面写“如需运行含卷积层的模型（如语音识别）还应安装 CUDA 12.x 的 cuDNN 8”，而 [CTranslate2 v4.5.0 官方 release note](https://github.com/OpenNMT/CTranslate2/releases/tag/v4.5.0) 明确“Python package now supports CUDNN 9 and is no longer compatible with CUDNN 8”，[faster-whisper README](https://github.com/SYSTRAN/faster-whisper) 也明确“latest ctranslate2 only support CUDA 12 and cuDNN 9”，并给出 `pip install nvidia-cublas-cu12 nvidia-cudnn-cu12==9.*`。**设计以 cuDNN 9 为准**（4.9.4 > 4.5.0），并在冒烟测试中确认。
- **DLL 落点问题（Windows 常见坑）**：pip 安装的 NVIDIA 轮子把 DLL 放在 `site-packages\nvidia\...\bin`（不在 System32，也不在默认 DLL 搜索路径的 PATH 中）；faster-whisper README 给 Linux 的方案是设置 LD_LIBRARY_PATH，对 Windows 没有给等价命令。CTranslate2 是否会自动搜索这些目录、或需要 `os.add_dll_directory()`/修改 PATH/复制 DLL 到 sidecar 目录，本轮未验证；设计上应把“附加 DLL 搜索目录”作为 worker 启动器的显式步骤并冒烟确认。
- **whisper.cpp**：预编译包已带 CUDA 12.4 DLL，免 Toolkit；无 Python 方案中依赖最轻。

### 3.3 Windows 常见坑（对本案的风险点）

1. **没有系统 CUDA 工具包**：本机 System32 无 cublas/cudnn/cudart，任何依赖系统 PATH 中 CUDA 库的方案（CTranslate2、ORT GPU、自编 llama.cpp）都会在首次加载时报 DLL 缺失；而 A 方案靠包内 DLL 规避。
2. **cuDNN 大版本不兼容**：ORT 文档明确 cuDNN 8.x 与 9.x 互不兼容；CTranslate2 4.5+ 只支持 cuDNN 9。混装/错误 PATH 顺序会加载到错误 DLL。
3. **CUDA 12 与 13 混用**：同一进程同时加载 CUDA 12 与 13 的 cuBLAS/cuDNN 容易冲突；若同时保留 CTranslate2（CUDA 12 库）与 onnxruntime-gpu（CUDA 13 库），应分进程或用一致版本栈。A 方案单进程只用包内 CUDA 12.4 DLL，与驱动解耦。
4. **WDDM 共享显存与可见空闲仅 ~2.95 GiB**：桌面已占约 5 GB（explorer、ColorPicker、QQ、某 python 进程等）；模型加载前必须按实时 free 做准入。Windows WDDM 下 CUDA 可能在显存不足时回退到共享系统内存（表现为极慢而不一定 OOM）；应留安全余量并监控延迟/占用，必要时在 NVIDIA 控制面板把该应用的 CUDA 系统内存回退策略设为不偏好回退（本驱动版本菜单是否提供需现场确认，未核实）。
5. **宿主机 RAM 也紧张**：总 31.7 GB 但探测时空闲约 1.9 GB；模型/进程冷启动会增加内存峰值，应避免同时加载多模型。
6. **下载/缓存体积**：torch 单 wheel 可达 2.86 GB（解压更大）；cu128 与 cu132 不要混装；uv/pip 缓存也会占 C 盘（uv cache 已 369 MB）。安装前检查可用空间，安装后清理缓存。
7. **驱动与最新 CUDA 代际**：驱动 591.74 报 CUDA 13.1；cu128/cu129/cu130 运行库向后兼容没问题；cu132（CUDA 13.2）是否要求更高驱动未核实，不应作为首推。
8. **代码签名/杀软/路径**：原生 exe/DLL 放在含中文路径的 workspace 或 Program Files 可能触发权限/杀软问题；模型与解压后的二进制应放 `%LOCALAPPDATA%` 下纯 ASCII 路径或由用户配置。
9. **whisper-cli 输入格式**：只接受 16-bit WAV，需先用 ffmpeg 转 16 kHz 单声道；不要直接把 mp4/mp3 喂给 CLI。

## 4. 问题(3)：候选运行时与生命周期/显存管理

### 4.1 无 Python Node 候选事实

- **onnxruntime-node**（MIT；1.31.1）：npm 包解包约 307.6 MB；postinstall 脚本 `node ./script/install`，读 `install-metadata.js`：Windows x64/arm64 默认不做额外下载（requirements 为空），CUDA 下载只用于 linux/x64。官方 README：Windows 支持 CPU、DirectML、WebGPU(实验)；Linux x64 支持 CUDA v12（v11 自 v1.22 起不再支持）。它使用 N-API v6，可被 Node 与 Electron 加载（README 注明 Node 16+，推荐 20+；Electron 15+，推荐 28+）。来源：[README](https://github.com/microsoft/onnxruntime/blob/main/js/node/README.md)、[install.js](https://github.com/microsoft/onnxruntime/blob/main/js/node/script/install.js)、[install-metadata.js](https://github.com/microsoft/onnxruntime/blob/main/js/node/script/install-metadata.js)、[package.json](https://github.com/microsoft/onnxruntime/blob/main/js/node/package.json)。
- **@huggingface/transformers 4.3.2**（Apache-2.0）：Node 下调 `onnxruntime-node`；win32 支持设备 `dml`、`webgpu`、`cpu`；`device: 'dml'` 映射到 ORT EP `dml`；转换/量化好的 ONNX 模型可从 HF 下载（如 onnx-community/whisper-large-v3-turbo）；模型在 Node 端默认缓存到自身 `.cache` 或 `env.cacheDir` 可配置。来源：[README](https://github.com/huggingface/transformers.js)、[src/backends/onnx.js](https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/src/backends/onnx.js)、[src/utils/devices.js](https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/src/utils/devices.js)。
- **sherpa-onnx-node 2.0.4**（Apache-2.0；npm 2026-12-09）：通过 `optionalDependencies` 按平台安装 `sherpa-onnx-win-x64`（解包 24.5 MB）等原生包；官方 Node addon 示例覆盖离线/流式 ASR、VAD、说话人分离、标点、TTS 等，但 README 的安装指引只配置了 macOS/Linux 的库路径，且全部示例为 CPU；issue #1146 中用户询问 cuda 时答复为需自行按 GPU 支持编译。**预编译 npm 不提供 CUDA**。来源：[npm metadata](https://registry.npmjs.org/sherpa-onnx-node)、[win-x64 package](https://registry.npmjs.org/sherpa-onnx-win-x64)、[nodejs-addon-examples README](https://github.com/k2-fsa/sherpa-onnx/blob/master/nodejs-addon-examples/README.md)、[issue #1146](https://github.com/k2-fsa/sherpa-onnx/issues/1146)。
- **whisper.cpp**：官方仓库同时提供 C/C++ CLI/Server（`whisper-cli.exe`、`whisper-server.exe`）与 `bindings/javascript`（npm 包 `whisper.cpp`，Emscripten WASM，README 直言“性能与浏览器 WASM 版相当”，API 很初级，**CPU only**）。官方 Windows CUDA 二进制见 0.1/3.1。来源：[bindings/javascript/README.md](https://github.com/ggml-org/whisper.cpp/blob/master/bindings/javascript/README.md)、[README Bindings 段](https://github.com/ggml-org/whisper.cpp)。
- **llama.cpp / node-llama-cpp**：llama.cpp 官方支持文本、图像、音频、视频输入（`tools/mtmd` / libmtmd）；文档列出的音频模型包括 Ultravox 0.5、Qwen2-Audio/SeaLLM-Audio（注明无预量化 GGUF、效果较差）、Voxtral-Mini-3B-2507、Qwen3-ASR-0.6B/1.7B。官方 release b13599（2026-12-22）提供 Windows CUDA 12.4 与 CUDA 13.5 预编译二进制及配套 cudart 包。来源：[llama.cpp docs/multimodal.md](https://github.com/ggml-org/llama.cpp/blob/master/docs/multimodal.md)、[tools/mtmd/README.md](https://github.com/ggml-org/llama.cpp/blob/master/tools/mtmd/README.md)、[releases](https://github.com/ggml-org/llama.cpp/releases)。node-llama-cpp 3.22.4（MIT）在 npm 发布 `@node-llama-cpp/win-x64-cuda`、`-cuda-ext` 等预编译包，但官方 CUDA 指南要求系统安装 CUDA Toolkit 12.4+/13.1+（否则自动转源码构建，本机无 cmake/nvcc），且其 npm 包文件清单/文档中未发现音频输入 API。因此音频场景若用 llama.cpp，应把它当外部 server/CLI 子进程而非 node-llama-cpp API。来源：[node-llama-cpp CUDA guide](https://node-llama-cpp.withcat.ai/guide/CUDA)、[npm node-llama-cpp](https://registry.npmjs.org/node-llama-cpp)、[npm win-x64-cuda](https://registry.npmjs.org/%40node-llama-cpp%2Fwin-x64-cuda)。
- **Ollama**：npm 包 `ollama` 0.6.4（MIT）只是客户端 SDK；官方 README 未提到音频输入；需要另装/常驻 Ollama 服务端，不符合“可嵌入 Node 运行时”的最小分发，不推荐。来源：[npm ollama](https://registry.npmjs.org/ollama)、[ollama README](https://github.com/ollama/ollama/blob/main/README.md)。

### 4.2 纯 JS/WASM 能否在本机 CUDA 上跑？——不能

- CUDA 依赖 NVIDIA 驱动导出的原生库（本机 `nvcuda.dll` 等）与本地原生调用；WebAssembly 模块只能访问导入的宿主函数与线性内存，没有通用的原生 CUDA 绑定。项目内所有纯 JS/WASM 路线实际都是 CPU：`onnxruntime-web` 的 WASM EP、transformers.js 在浏览器/无 ONNX Runtime Node 时的 WASM 后端、whisper.cpp 的 Emscripten 包 `whisper.cpp`。
- WebGPU 在浏览器/Electron 渲染进程里可用（Chromium 通过 DX12/Vulkan 等原生图形栈），但（a）不是 CUDA；（b）DSH Host 插件运行在 Node/Electron 主进程一侧，Node 无 navigator.gpu；把模型放渲染进程会与界面抢 GPU 且生命周期不可靠。ORT 的 WebGPU EP 在 onnxruntime-node 上也标注为 experimental。
- 结论：若“不允许任何原生二进制、只靠纯 JS/WASM”是绝对硬约束，则**必须放弃本地 CUDA**，只能接受 CPU/WASM（预计大模型不可用，仅适合小模型）或改走云端/外部服务。若只是“不想装 Python”，则应接受随插件下载原生二进制（方案 A/B）。

### 4.3 生命周期与显存管理（设计要点，跨方案通用）

1. **由 Host 统一调度、单 GPU 并发 1**：DSH 插件进程维护串行队列（或一个 GPU worker 锁）；音频解码（ffmpeg CPU）可与 GPU 任务并行，但推理、模型加载只允许一个。避免同时运行 whisper.cpp CUDA 与 DirectML/其它 GPU 应用造成抖动。
2. **进程隔离优先**：A 方案每个 job 启一个 `whisper-cli.exe` 进程（或常驻 `whisper-server.exe` 并设置空闲 TTL）；进程退出是 CUDA context、显存、host 内存最可靠的回收点。不要试图在 Electron 主进程里内联大模型。
3. **Job Object 兜底**：Windows 上创建 Job Object 并设置 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`，把 sidecar 进程加入 job；即使 Electron 宿主崩溃/被任务管理器结束，关闭最后一个 job 句柄时系统自动结束子进程，避免孤儿进程占用 3 GB 显存。官方文档：[Job Objects (Microsoft Learn)](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects)。Node 侧 `child_process.spawn` 的 `windowsHide: true`、超时 `kill()`/`AbortSignal` 与退出监听见 [Node.js child_process 文档](https://nodejs.org/api/child_process.html)。
4. **显存准入**：每次冷启动/加载模型前读 `nvidia-smi --query-gpu=memory.free,memory.used,memory.total --format=csv,noheader,nounits`（本机可解析为 2952/5005/8188）；按 profile 估算所需显存（模型文件大小只是权重下界，需加 KV/激活/上下文/workspace 余量），要求 free ≥ 估算峰值 + 安全余量（如 512–1024 MiB，具体由冒烟实测标定）。不足时：排队等待 → 自动降档（large-v3→turbo/更小 q 档）→ 按用户策略失败或 CPU 回退（不得静默降级）。nvidia-smi 子进程启动有延迟，可在 load 前与每批任务前采样。
5. **空闲卸载**：常驻 worker 设置 idle TTL（例如 2–5 分钟，可配置）；到期先尝试正常退出，宽限期后强杀进程树。对 `whisper-cli` 一任务一进程的模式，空闲本来即零显存；对常驻 `whisper-server`/Python worker 必须 TTL 杀进程。
6. **OOM/崩溃恢复**：检测非零退出码与 stderr 关键字；worker 状态机含 starting/ready/busy/crashed；崩溃后指数退避重启（如最多 N 次/冷却）；连续 OOM 时自动降档并记录诊断。Windows 上显示驱动复位/挂起也可能让 CUDA 上下文失效，重建进程即可。
7. **Python 路线的补充**：PyTorch 的 CUDA caching allocator 在 `del model` 后仍保留缓存块，`torch.cuda.empty_cache()` 只归还未被占用的缓存显存，不会释放已分配显存；最稳仍是结束进程（见 [PyTorch CUDA memory management 文档](https://docs.pytorch.org/docs/stable/notes/cuda.html#cuda-memory-management)）。CTranslate2 官方有“Memory management”文档说明模型加载/卸载与 inter_threads/intra_threads 控制（[CTranslate2 文档导航](https://opennmt.net/CTranslate2/)），但同样以进程退出为最终兜底。
8. **模型与二进制下载不在推理 worker 内做**：下载/解压/校验/版本切换由 Host 的模型管理器负责；下载完成并通过 sha256 后才允许 worker 加载；模型目录做 LRU 淘汰（保留 1 个当前主模型 + 可选小备选）。

## 5. 问题(4)：模型下载、分发、校验、许可证与磁盘预算

### 5.1 通道可达性实测（2026-12-22，经本机环境代理 HTTP(S)_PROXY=http://127.0.0.1:7897）

| 端点 | 探测方式 | 结果 |
|---|---|---|
| huggingface.co | HEAD 首页 / GET API / GET/HF-LFS HEAD 模型文件 | 首页 200（约 0.63 s）；API 200 JSON；`/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin` 重定向到 us.aws.cdn.hf.co 后 200，Content-Length 574,041,195（与 API size 一致） |
| hf-mirror.com | HEAD 首页 / GET API / HEAD 模型文件 | 200；API 308 重定向到 huggingface.co 返回同一 JSON；文件经镜像重定向到 HF 的 us.aws.cdn.hf.co 后 200。注意本 shell 预设 `HF_ENDPOINT=https://hf-mirror.com` |
| modelscope.cn | HEAD 首页 / GET API `/api/v1/models/iic/SenseVoiceSmall` | 200；API 200 JSON（23 KB）；模型文件下载未测（本轮不下载） |
| pypi.org | GET JSON / 首页 HEAD | 200；元数据量大但可正常读取 |
| download.pytorch.org/whl/cu128/torch/ 等 | GET 索引页 | cu128/cu129/cu130/cu132 等 200；根路径 HEAD 曾 403，但具体索引与文件 HEAD 正常 |
| github.com / release assets | 页面 GET、资产 HEAD | 200；whisper.cpp v1.9.2 CUDA zip 670,611,449 B、llama.cpp b13599 二进制 407.7 MB + cudart 391.4 MB 均能拿到 Content-Length（仅 HEAD，未下载正文） |

解读与设计提示：三个模型源当前都可达，但都依赖本机代理/环境；Electron 主进程启动的子进程不会自动读 shell 的代理变量（需显式传递或使用系统代理），`HF_ENDPOINT` 也需插件自己设置。hf-mirror 的 API 实际回源 huggingface.co、大文件走 HF CDN；不要假设它在 HF 不可达时仍能独立服务。应实现通道优先级/超时/重试与手动离线导入（例如默认顺序：hf-mirror → huggingface → 用户镜像/ModelScope 对应仓库，失败可切换）。

### 5.2 校验、供应链与许可证

- **固定版本**：下载必须 pin 到 commit sha 或 release tag（如 whisper.cpp `v1.9.2`、模型仓库具体 revision），不要直接跟 `main`。
- **校验**：Hugging Face API 的文件元数据为 LFS 指针生成 sha256（设计上读取 API 的 lfs 信息或仓库 `*.sha256` 并本地重算比对）；ggml/ct2 文件无内置签名，至少校验 sha256 与字节数，并把期望值写入插件内置 manifest（模型 id、revision、filename、size、sha256、license、URL 列表）。下载写临时 `.part`，校验通过后原子改名；失败删除。
- **许可证（截至 2026-12-22，来自官方元数据/仓库）**：
  - 运行时：onnxruntime-node MIT；whisper.cpp MIT；llama.cpp MIT；node-llama-cpp MIT；sherpa-onnx-node / sherpa-onnx-win-x64 Apache-2.0；Ollama npm 客户端 MIT；PyTorch BSD-3（PyPI 2.16.0 显示多许可证组合表达式 Apache-2.0 AND ... BSD-3 等，分发时按 wheel 内 LICENSE 汇总）；CTranslate2 MIT；faster-whisper MIT；transformers Apache-2.0；onnxruntime-gpu MIT；PyAV、numpy 等遵循各自 BSD/MIT 等许可证（随 wheel 分发需收集 NOTICE）。
  - 模型：ggerganov/whisper.cpp = MIT；Systran/faster-whisper-large-v3 = MIT；mobiuslabsgmbh/faster-whisper-large-v3-turbo（API 返回规范 id 为 dropbox-dash/faster-whisper-large-v3-turbo）= MIT；ggml-org/Qwen3-ASR-0.6B-GGUF = Apache-2.0；**onnx-community/whisper-large-v3-turbo 的 HF API 未返回 license 字段**（上游 OpenAI Whisper 权重为 MIT，但该 ONNX 转换仓库未声明；如选它应补齐来源与许可证记录，不能直接假设）。
- **分发策略**：不要把 574 MB–3 GB 的模型塞进 npm 包/Electron 安装包。推荐“首次启用时按需下载 + 显示体积/许可证/缓存目录 + 允许离线 zip 导入 + 可选预置企业镜像 URL”；二进制 sidecar（A 约 640 MiB zip）同理放应用数据目录、按版本子目录保存、校验哈希，升级时清理旧版。纯 npm 的 B 方案由 npm 携带 onnxruntime-node（约 0.3 GB 解包），首次仍要下载 ONNX 模型（约 0.5–1.1 GB 量化档）。

### 5.3 磁盘预算（C 盘可用约 24.1 GB；D 盘约 0.1 GB 不可用）

| 方案 | 二进制/依赖下载与占用（依据） | 模型示例 | 粗预算（下载压缩包 + 安装展开 + 模型，未计临时文件翻倍） |
|---|---|---|---|
| A whisper.cpp CUDA | CUDA zip 约 640 MiB（v1.9.2 671 MB；解压后更大，未实测） | turbo q5_0 547 MiB / turbo q8_0 834 MiB / large-v3 q5_0 1.03 GiB / turbo fp16 1.51 GiB | 约 1.5–3 GB 量级；无需 Python、无需 pip 缓存 |
| B onnxruntime-node + transformers.js（DirectML） | onnxruntime-node 解包 307.6 MB + transformers.js 约 10 MB + 传递 npm 依赖（sharp 等可选） | Whisper large-v3-turbo int8：encoder 644.8 MB + decoder 合并 439.9 MB ≈ 1.08 GB；q4/q4f16：370 + 193.5 ≈ 0.56 GB；另有 fp16/原始档更大（encoder onnx_data 2.55 GB 等） | 约 1.0–2.5 GB |
| C uv Python 3.12 + faster-whisper/CTranslate2 | ctranslate2 23.6 MB + cuBLAS wheel 553 MB + cuDNN 9 wheel 约 0.4–0.8 GB + tokenizers/av/onnxruntime/numpy 等约 100 MB 级 + Python 3.12.14 已在本机；torch 仅在需要 Transformers 模型时另加（wheel 最高 2.86 GB） | large-v3 model.bin 2.88 GiB 或 turbo 1.51 GiB | 仅 CTranslate2 目录约 1.3 GB 依赖 + 1.5–2.9 GB 模型 ≈ 3–4.5 GB；加 torch 路线约 6–10 GB+ |
| llama.cpp 官方 CUDA + 音频 LLM（如 Qwen3-ASR） | llama 二进制 408 MB + cudart 391 MB（压缩包，解压更大） | GGUF 模型 + mmproj（如 Qwen3-ASR 0.6B；具体大小见另一模型笔记，本轮未取） | 约 1–3 GB+（视模型量化） |

- **缓存位置**：Hugging Face 默认缓存本机已在 `~/.cache/huggingface`（1.8 GB）；可用 `HF_HOME`/`HF_HUB_CACHE` 定向到插件数据目录（官方 huggingface_hub 文档）。ModelScope 默认 `~/.cache/modelscope`（本机未发现）。uv 缓存 `%LOCALAPPDATA%\uv\cache`（现有 369 MB），可用 `UV_CACHE_DIR` 调整；pip 缓存 `%LOCALAPPDATA%\pip\cache` 同理。A 方案的 ggml 权重不走 HF 缓存，自己管理目录（建议 `%LOCALAPPDATA%\dsh-copilot\audio\models\<repo>\<revision>\` 或设置页可改路径），绝不放 D 盘或 git worktree。
- **空间守卫**：下载前检查目标盘可用空间 ≥ 预计下载 + 解压 + 模型 + 10–15% 余量；不足时拒绝并给出清理建议；避免在 C 盘只剩 <1 GB 时继续加载新模型；uv/pip 安装完后可清理缓存；只保留当前需要的一个量化档。

## 6. 问题(5)：额外系统安装与失败诊断

### 6.1 本机已具备/缺失

- 已具备：NVIDIA 驱动 591.74（含 nvcuda.dll、nvidia-smi）；VC++ 2015–2022 x64 运行库（14.51.36247.00，System32 有 vcruntime140.dll/vcruntime140_1.dll/msvcp140.dll/concrt140.dll）；ffmpeg 9.0.1；uv managed Python 3.11/3.12/3.13/3.14。
- 缺失：CUDA Toolkit/nvcc、cuBLAS 12、cuDNN 9、zlibwapi.dll/zlib1.dll、MSVC cl/CMake/Ninja 均不在系统 PATH（也没有安装目录）。

### 6.2 各方案需要的额外安装

| 方案 | 额外系统安装 | 说明 |
|---|---|---|
| A whisper.cpp 预编译 CUDA | **无**（在现有 VC++ 运行库 + NVIDIA 驱动之上）；如换干净机器需确认 VC++ 2015–2022 x64 运行库存在（NSIS/安装器可附带官方 vc_redist.x64.exe，或按许可 app-local 放 vcruntime140.dll/msvcp140.dll） | 无需 CUDA Toolkit、cuDNN、Python；zip 内应自带 CUDA 12.4 DLL（以冒烟清单确认） |
| B onnxruntime-node DirectML | **无 Python、无 CUDA**；要求 Windows 10 1903+、支持 DirectX 12 的 GPU 与驱动（RTX 4060 满足）；VC++ 运行库（本机有） | npm 安装即完成；若 DirectML.dll 未随包需确认（README 支持表表明 Windows 预编译含 DirectML） |
| C uv + faster-whisper | Python 3.12（uv 已备）；VC++ 运行库（有）；cuBLAS 12 + cuDNN 9：可用 pip/uv 安装官方 NVIDIA wheels（nvidia-cublas-cu12、nvidia-cudnn-cu12==9.*），无需系统 CUDA Toolkit/nvcc；若不用 pip 则需从 NVIDIA 官方 redistributable 获取并配置 PATH | zlibwapi.dll 若报错再处理（cuDNN/Windows 某些场景依赖 zlib；本机缺；具体是否被 nvidia-cudnn wheel 自带或需要额外官方组件未验证，不要从第三方站下载 DLL） |
| D llama.cpp 官方预编译 | 无额外系统依赖（下载主二进制 zip + cudart zip 并解压到同目录）；VC++ 运行库 | 模型 GGUF + mmproj |
| Python PyTorch（若用 Transformers 音频模型） | 无 nvcc 需求（预编译 wheel）；VC++ 运行库；驱动需匹配所选 CUDA 轮子 | 体积最大，仅在 C 不够用时评估 |

### 6.3 失败诊断清单（设计成 worker 启动器的结构化错误码）

1. 环境探测：nvidia-smi 是否可用、驱动版本、显存 free/total；目标模型所需显存估算 vs free；磁盘可用空间；DLL 是否存在（`where`/`os.path.exists`）与位数。
2. 二进制自检（不跑推理）：`whisper-cli.exe -h` 或 `llama-server --version`、ORT `listSupportedBackends`/EP 可用性探测、Python `ctranslate2` 导入与 `ctranslate2.get_cuda_device_count()` 类探测；任一失败记录 stderr/退出码，不进入任务队列。
3. DLL 加载失败（Windows 0xC0000135 / 0x8007007E 或 “DLL load failed”）：检查 sidecar 目录是否含 cudart/cublas/cublasLt/cudnn 对应版本 DLL、是否 64 位、PATH 顺序、是否缺少 VC++ 运行库/zlibwapi；优先把 DLL 放 exe 同目录或用 `os.add_dll_directory`。
4. CUDA 驱动/架构不兼容：报 “no kernel image is available for execution on the device” 或 driver insufficient → 检查二进制编译的 arch/PTX 是否覆盖 sm_89（本机 compute capability 8.9）以及 CUDA 运行库—驱动匹配。
5. cuDNN 版本不匹配（cuDNN 8 vs 9）：核对加载的 DLL 文件名/版本；CTranslate2 4.5+ 需 cuDNN 9，ORT cuDNN 8/9 不可混用。
6. 显存不足：`CUDA out of memory` 或性能骤降（疑似 Sysmem fallback）→ 降档/减小并发/批大小、清空其它 GPU 进程、等待显存恢复；记录 nvidia-smi 快照。
7. 下载失败/损坏：区分代理未传递（超时/连接拒绝）、镜像重定向失效、空间不足、sha256/size 不匹配；支持断点续传或重新下载，绝不加载未通过校验的模型。
8. 输入问题：ffmpeg 转换失败、采样率/声道/时长不合规；whisper CLI 仅接受 16-bit WAV；在队列前做时长与格式检查。
9. 失败策略：GPU 路径失败时不要静默切 CPU 让用户误以为正常；返回明确错误码与已尝试的修复/降档记录（可选用户显式开启 CPU 回退）。

## 7. 待写进设计的推荐决策（浓缩）

1. **MVP**：无 Python；Node/TS Host 通过子进程调用官方 whisper.cpp Windows CUDA 12.4 预编译（v1.9.2 pin），多语 Whisper ggml 量化（优先 turbo q5_0/q8_0，按显存准入/降档），模型与二进制首次按需下载并 sha256 校验；ffmpeg 预解码；单并发队列 + 空闲杀进程 + Job Object 兜底。
2. **并行试验/备选**：onnxruntime-node 1.31.x + transformers.js 4.3.2 的 `device:'dml'`（DirectML/DX12）跑 ONNX Whisper；零 Python、纯 npm；但必须由产品确认“非 CUDA 的 GPU 加速”可接受。
3. **回退**：允许 Python 时，uv 管理的 Python 3.12.14 + faster-whisper/CTranslate2 + cuBLAS/cuDNN9 NVIDIA 轮子；不要把它作为首选分发路径（用户已明确不想装 Python）。
4. **Go/No-Go 门（需用户批准后另行执行，本轮不做）**：下载 whisper.cpp v1.9.2 zip → 解压后检查内含 DLL 清单 → `whisper-cli -h` →（经用户同意下载小模型并跑一小段多语音频）记录是否用上 CUDA、显存峰值、耗时与识别结果；同样对 B 做 DirectML 冒烟；再决定是否把 B 留在产品内。

## 8. 未核实项与限制

1. 本轮严格未安装/未下载依赖或模型、未运行推理，**没有在本机实际加载任何 CUDA 库或运行 Whisper**；A/B 的“可用”均为官方文档/CI/元数据推断。
2. 未实际下载并解压 whisper.cpp v1.9.2 的 zip：其 DLL 清单以 master release.yml 为据；v1.9.2 的构建是否包含 sm_89 SASS/PTX、是否能在驱动 591.74 上正常运行待验证；v1.9.3+ 不带二进制且 dev build b5907 资产命名/稳定性不同，长期分发需锁版本或自托管。
3. whisper.cpp CUBLAS 构建下 large-v3-turbo q5_0 在本机 2.95 GiB 空闲显存下的实际峰值/速度未测；是否需要 `GGML_CUDA` 后端动态库（`GGML_BACKEND_DL=ON`）全在 build/bin 目录内、`whisper-cli.exe` 与 `whisper-server.exe` 是否都打包在 zip 内，未解包确认。
4. onnxruntime-node DirectML 在本机跑 Whisper ONNX（large-v3-turbo int8/q4）的可用性、算子卸载覆盖、显存与延迟未测；onnx-community 仓库 API 缺 license；transformers.js 4.3.2 内置 onnxruntime-node 1.30.0 与最新 1.31.1 的 DirectML 行为差异未测。
5. Electron 主进程/utilityProcess 加载 onnxruntime-node（N-API）的 ABI 兼容性、打包后 .node/DirectML.dll 的 asarUnpack 路径处理、以及 sherpa-onnx-node 在 Electron 下的兼容性本轮均未测试。
6. sherpa-onnx 是否在别处提供官方 Windows CUDA Node 二进制未详查（npm 官方包为 CPU；GitHub issue 建议自编）；结论仅针对 npm 预编译包。
7. node-llama-cpp 预编译 `win-x64-cuda`/`-cuda-ext` 的 DLL 内容与“无 Toolkit 能否加载”未实测；其音频输入能力仅从 npm 文件清单/文档检索判断为未提供，未穷尽 issue/源码。llama.cpp 官方 b13599 资产是当日最新开发构建，非稳定语义化版本；音频 LLM 显存/速度未评估。
8. Python 路线：未实际 `uv sync` 解析依赖树验证 Python 3.14 下 faster-whisper 全链路；cuBLAS/cuDNN Windows wheels 安装后在 CTranslate2 中的 DLL 自动发现行为未验证；CTranslate2 安装文档（cuDNN 8）与 v4.5.0 release note/faster-whisper README（cuDNN 9）的冲突按后者采信，仍需真机确认具体版本；cuDNN Windows 是否需 zlibwapi.dll 未验证。
9. PyTorch：未解包核查 Windows CUDA wheel 自带哪些 DLL（cuBLAS/cuDNN/NCCL）；2.16.0+cu132 在本机 13.1 驱动上的兼容性及体积骤降原因（仅 570 MB）未核实；cu129 cp312 wheel HEAD 未取到大小。
10. 网络：只做了 HEAD/小响应 API 探测，未测大文件实际下载速率、断点续传、限速/封禁行为；探测依赖本机代理 127.0.0.1:7897 与 HF_ENDPOINT 环境；代理失效时可达性会变化；ModelScope 仅验证首页与模型 API，未验证目标音频模型的镜像是否存在及文件下载；hf-mirror 只是当前可用，SLA 未核实。
11. 许可证信息来自官方仓库/API 元数据摘要；ONNX 模型仓库 license 缺失；实际随产品分发前应由法务复核各运行时及所选模型的 LICENSE/NOTICE 与再分发条款（尤其 NVIDIA CUDA 运行库再分发条款、Hugging Face 模型卡片自定义条款）。
12. 性能数字（faster-whisper 的 2926 MB/59 s 等）来自 faster-whisper 官方 README 在 RTX 3070 Ti 8GB 的基准，不是本机；whisper.cpp 的量化档速度/精度对比未在本文核实（属模型选型调研范围）。

## 9. 参考链接索引（均访问于 2026-12-22）

- uv 文档：https://docs.astral.sh/uv/guides/install-python/ ；https://docs.astral.sh/uv/guides/integration/pytorch/
- PyPI JSON：https://pypi.org/pypi/torch/json 、/ctranslate2/json、/transformers/json、/tokenizers/json、/onnxruntime-gpu/json、/onnxruntime/json、/faster-whisper/json、/av/json、/numpy/json、/huggingface-hub/json、/nvidia-cublas-cu12/json、/nvidia-cudnn-cu12/json、/nvidia-cudnn-cu13/json
- PyTorch 官方轮子索引：https://download.pytorch.org/whl/cu128/torch/ 、cu129、cu130、cu132、cu126（同理）
- ONNX Runtime：https://github.com/microsoft/onnxruntime/blob/main/js/node/README.md 、 https://onnxruntime.ai/docs/execution-providers/DirectML-ExecutionProvider.html 、 https://onnxruntime.ai/docs/execution-providers/CUDA-ExecutionProvider.html
- Transformers.js：https://github.com/huggingface/transformers.js 、 https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/src/backends/onnx.js 、 https://registry.npmjs.org/@huggingface%2Ftransformers
- whisper.cpp：https://github.com/ggml-org/whisper.cpp 、 https://github.com/ggml-org/whisper.cpp/releases/tag/v1.9.2 、 https://github.com/ggml-org/whisper.cpp/blob/master/.github/workflows/release.yml 、 https://github.com/ggml-org/whisper.cpp/blob/master/bindings/javascript/README.md
- llama.cpp / node-llama-cpp：https://github.com/ggml-org/llama.cpp 、 https://github.com/ggml-org/llama.cpp/blob/master/docs/multimodal.md 、 https://github.com/ggml-org/llama.cpp/blob/master/tools/mtmd/README.md 、 https://github.com/ggml-org/llama.cpp/releases/tag/b13599 、 https://node-llama-cpp.withcat.ai/guide/CUDA 、 https://registry.npmjs.org/node-llama-cpp
- sherpa-onnx：https://github.com/k2-fsa/sherpa-onnx/blob/master/nodejs-addon-examples/README.md 、 https://registry.npmjs.org/sherpa-onnx-node 、 https://registry.npmjs.org/sherpa-onnx-win-x64 、 https://github.com/k2-fsa/sherpa-onnx/issues/1146
- CTranslate2 / faster-whisper：https://opennmt.net/CTranslate2/installation.html 、 https://github.com/OpenNMT/CTranslate2/releases/tag/v4.5.0 、 https://github.com/SYSTRAN/faster-whisper
- Ollama：https://registry.npmjs.org/ollama 、 https://github.com/ollama/ollama
- 模型：https://huggingface.co/ggerganov/whisper.cpp 、 https://huggingface.co/api/models/ggerganov/whisper.cpp?blobs=true 、 https://huggingface.co/api/models/Systran/faster-whisper-large-v3?blobs=true 、 https://huggingface.co/api/models/onnx-community/whisper-large-v3-turbo?blobs=true 、 https://www.modelscope.cn/api/v1/models/iic/SenseVoiceSmall
- 平台文档：https://nodejs.org/api/child_process.html 、 https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects 、 https://docs.pytorch.org/docs/stable/notes/cuda.html#cuda-memory-management
