# 模型绑定与 Node/TS 可落地性核查（2026-12-22）

> 范围：核查候选模型是否存在可用的官方/第三方 Node 绑定、预编译可执行产物，或能否在不安装 Python runtime 的前提下消费权重；重点回答 MUQ-JEV、MT3、Basic Pitch/Essentia.js、Qwen3-ASR×llama.cpp。环境与硬约束沿用前序笔记：Windows x64、RTX 4060 Laptop 8GB（仅约 2.95GiB 空闲）、C: 约 25GiB 可用、Electron 44.11.5 / Node 24.22.3，插件核心 TypeScript；允许托管原生扩展/预编译二进制，禁止用户安装 Python runtime。**本轮只读检索，没有下载模型、安装包或运行推理；所有“可放/很快”均为体积估算或文档结论，不是本机性能实测。**

## 0. 结论先行（给插件设计判断的 12 条）

1. **MUQ-JEV 是真实存在但很新的研究型音乐分类器，不是“MuQ 官方自带 Node 产物”。** [ABLingss/MUQ-JEV](https://huggingface.co/ABLingss/MUQ-JEV) 最后更新 2026-11-02，推理代码为独立 Python 包 `muq-jev 0.1.0`（`requires-python>=3.10`，PyTorch≥2.6、torchaudio、transformers==5.12.1、safetensors 等）。HF 元数据：363,852,070 个 F32 参数、`model.safetensors` **1,455,502,188 B（1.456GB）**；权重 **CC-BY-NC-4.0**，仅推理代码 MIT。没有官方 ONNX/GGUF、没有 npm 包、没有 Node API；HF 精确搜索 `MUQ-JEV` 仅此一个仓库。**结论：v1 不选，也不能作为商业默认；仅可列后置研究/内部非商业试验。**
2. **MUQ-JEV 不能靠“N-API 薄包装权重”直接运行。** 真正需要的是完整自定义网络与分词器，不是标准 `AutoModel`：MuQ-large Wav2Vec2-Conformer（12 层、1024 维、24kHz，taps 9–12）、MiniLM-L6 文本塔（384 维）、自定义 GatedTemporalBlock/CandidateHeadV2/cross-attention 候选打分头；输入 24kHz 单声道 ≤30s，候选标签先经自写 prompt/tokenizer 编码，再与音频融合。可行工程路线：**Python 侧一次性导出整图 ONNX → ORT Node 加载**（建模/图切分与动态候选输出需改代码、无现成导出脚本）；或 **LibTorch + N-API**（在 C++/LibTorch 重写模型并嵌入 WordPiece，或 TorchScript 整包；工作量大、二进制大、F32 权重 1.456GB 已占约一半空闲显存，还未计激活/ORT/LibTorch）。在许可证已否决商业默认的前提下，不值得自建。
3. **MT3 官方只有 T5X/JAX(Python) 路径，但已有一条非官方、可审计源码的 C++/GGML 路线。** 官方 [magenta/mt3](https://github.com/magenta/mt3) 为 Apache-2.0、T5.1.1 风格 encoder-decoder（8+8 层、d_model 512），不是标准 Hugging Face/ONNX；见下文专项。**独立项目 `CrispStrobe/CrispASR`（MIT，README 称支持 `--backend mt3`）已公开 `src/mt3.{h,cpp}`、`models/convert-mt3-to-gguf.py`、转换/parity 文档与集成测试，v0.8.61（2026-12-18/19）提供 Windows CPU/Vulkan/CUDA 预编译包。** 这比“MT3 完全不可行”更强，但它**不是 Google/Magenta 官方产物、本轮未在本机运行**，只可列为“可选增强，先做小规模验证/法务确认”，不能写成 v1 已交付能力。
4. **转录/转谱 v1 的最短路径是 Basic Pitch，而不是 MT3/MUQ-JEV。** Spotify 官方 TS 包 [`@spotify/basic-pitch@1.0.1`](https://registry.npmjs.org/@spotify/basic-pitch)（Apache-2.0，1.76MB）存在，但设计面向浏览器 `AudioContext` + TensorFlow.js，不是 Node CUDA 后端。纯 Node 更实际的是第三方 [`@audio/neural-transcribe@0.1.2`](https://registry.npmjs.org/@audio/neural-transcribe)（Apache-2.0，Node≥18）：走 `@audio/neural-runtime` 的 ONNX Runtime，首个模型仅 230,444B，可流式/窗口化，作“单乐器/复音草稿”增强最合适。
5. **有条件直接可用的音乐属性分析：** [`essentia.js@0.1.3`](https://registry.npmjs.org/essentia.js)（**AGPL-3.0**，纯 WASM CPU）提供 BPM/拍点/调性；闭源商业默认需替换或购买授权。宽松路径是 MIT 的 **Beat This!**：官方 Python/PyTorch，社区有 ONNX（`musetric/beat-this-onnx` 等，非官方）以及上述 C++ 运行时的 `--beats`；若产品可接受第三方验证成本，优先把 Beat This! 放进 P1，而不是为了基础拍点引入 MT3。
6. **Qwen3-ASR 的 Node 首选仍是 `sherpa-onnx-node@2.0.4`（Apache-2.0）**，官方包提供 Windows CPU 预编译 N-API；CUDA 需另取官方 GPU 包做加载 spike（前序已列风险）。**llama.cpp 路线也真实：** 官方 [`ggml-org/Qwen3-ASR-0.6B-GGUF`](https://huggingface.co/ggml-org/Qwen3-ASR-0.6B-GGUF) 的 Q8_0 主模型 804,749,536B + mmproj 214,392,544B = **1,019,142,080B（约 0.95GiB）**，Apache-2.0；卡要求含 PR #32571 的 llama.cpp 构建。
7. **对 Qwen3-ASR，推荐 `llama-server`/`llama-cli` sidecar（Node spawn+HTTP/JSON），不要把 `node-llama-cpp` 当成已验证音频绑定。** `node-llama-cpp@3.22.4`（MIT，Node≥20）确有 `@node-llama-cpp/win-x64-cuda@3.22.4`（解包 203.7MB，另有 `-cuda-ext` 315.8MB）与 Vulkan 包，但官方 CUDA 指南要求 CUDA Toolkit 12.4+/13.1+（本机无），且本轮在其高层文档/类型未找到音频附件或 mmproj 输入 API。最稳是官方 llama.cpp 预编译 `llama-server.exe`；纯 TS 只负责启动、队列、JSON/HTTP 与生命周期。
8. **Whisper 有一个被前序笔记漏掉、值得优先实测的第三方纯 Node CUDA 选项：** [`@fugood/whisper.node@1.2.0-rc.3`](https://registry.npmjs.org/@fugood%2Fwhisper.node)（MIT，作者 BRICKS，whisper.rn 同源）是真正的 Node-API whisper.cpp 绑定，声明支持 Windows x64 CUDA/Vulkan，可选原生包 [`@fugood/node-whisper-win32-x64-cuda@1.2.0-rc.3`](https://registry.npmjs.org/@fugood%2Fnode-whisper-win32-x64-cuda) 解包 **166,260,864B**（仅 `index.node`），README 有 `useGpu:true`、token 时间戳、DTW heads。它不是 ggml-org 官方包、仍是 rc，且包内只有 `index.node` 无随包 DLL；若能在本机无 Toolkit 下加载并确认确实走 CUDA，可把 Whisper 从“自编/CPU/DirectML”升为可选 CUDA 多语路线。**未实测，不写成默认。**
9. **时间戳是模型×运行时组合能力，不是模型卡属性。** Qwen3-ASR GGUF/ONNX Node 不输出词级时间；Cohere Transcribe 2.0 Nano 官方 HF Transformers 有 alignment heads（Python≥3.11），sherpa-onnx-node 只有转写文本；独立 C++ 运行时文档另称 `cohere_v2` 已实现 CTC+boundary heads 的 10ms 词级时间戳（待验证）。Qwen3-ForcedAligner 目前只有官方 Python；社区 ONNX `Younicorn/Qwen3-ForcedAligner-0.6B-ONNX` 存在但无官方 Node 包装，不应作为 v1 承诺。
10. **说话人分离 v1 仍用 sherpa-onnx-node `OfflineSpeakerDiarization`：** pyannote segmentation 3.0 + 3D-Speaker embedding + 聚类，输出带起止时间；小（约 50MB）且 CPU 可用。Nemotron-3-Diarization（NVIDIA 官方 NeMo，OpenMDW-1.1）有社区 ONNX/CoreML/GGUF 导出，但没有已核实的 sherpa Node 接口；Pyannote 3.1/community-1 只有 Python/torch 且 gated。
11. **Audio LLM 的 Node 落地形态是外部 llama.cpp sidecar，不是 npm 模型绑定。** LFM3-Omni-2B 官方 GGUF 卡（2026 更新）已明确支持 llama.cpp b11960/v0.8.0+：Q4_K_M 主模型 1,099,630,080B + mmproj-Q4_K_M 291,586,720B = **1.391GB**，是唯一舒适档；许可为 LFM Open License v1.0（非 OSI）。Qwen2.5-Omni-3B 为 qwen-research（不可按 Apache 商用），Voxtral-Mini-3B-2507 为 Apache-2.0 但 GGUF+mmproj ≈3.0GiB 已超/贴近空闲显存，仅临界可选。Qwen3-Omni-30B 不适合本机。
12. **若坚持“纯 TS 核心、不装 Python runtime”，优先级应是：复用已验证的 N-API/ONNX 包 > Node 编排 sidecar > 自建 N-API 薄包装 > LibTorch 自建整模型。** 最值得自建的只有：(a) Node 侧预处理/后处理适配与 ONNX 图切分（尤其对齐头、时间映射）；(b) 若有明确商业理由，为 Beat This!/CLAP2 做一次性导出并在 CI 固化；(c) 仅内部研究且无替代品时，为 MUQ-JEV 做一次性 ONNX 导出。**最不值得**：在 TS/Node 重写 MT3 T5X 解码、为 NC 权重 MuQ/MERT 自建 LibTorch 发行版、给 `@tensorflow/tfjs` Basic Pitch 强接 CUDA、把未经核实的社区 ONNX 直接当默认可信产物。

## 1. 语音与说话人（模型 × 产物 × 缺失环节 × 推荐层级）

| 模型 | 可用 TS/Node 绑定或产物 | 权重格式/许可/体积 | 缺失环节与代价 | 推荐层级 |
|---|---|---|---|---|
| **Qwen3-ASR-0.6B** | `sherpa-onnx-node@2.0.4`（Apache-2.0，官方 Windows N-API/CPU 包）；官方 GGUF 可经 llama.cpp `llama-server` sidecar。无官方 llama-node 音频 API。 | HF 原权重 BF16 1,876,091,704B，Apache-2.0。sherpa int8 ONNX 解压约 0.94GB；GGUF Q8_0 804.7MB+mmproj 214.4MB=1.019GB。 | sherpa Node CUDA 无官方开关（需替换官方 CUDA 包/冒烟）；无词级时间戳；GGUF 路线自己管 sidecar 生命周期/显存。 | **v1 默认语音转写**（sherpa Node CPU 先通，CUDA 作为首 spike）；llama.cpp sidecar 可选。 |
| **Qwen3-ForcedAligner-0.6B** | **无官方 Node/npm 包**。官方是 `qwen-asr`/Transformers Python。社区 ONNX `Younicorn/Qwen3-ForcedAligner-0.6B-ONNX` 存在，下载量低、未验证；无 sherpa Node 接口。 | BF16 `model.safetensors` 1,835,544,544B，Apache-2.0。 | 缺可信词级对齐 C++/Node 运行时及后处理（字符/词边界映射）；0.6B 级 BF16 与 ASR 同时驻留会挤爆 2.95GiB；量化/导出/回归成本高。 | **后置研究/可选外挂**；v1 只承诺 VAD 段级时间，不承诺词级对齐。 |
| **Cohere Transcribe 2.0 Nano** | `sherpa-onnx-node` 有官方 int8 ONNX 示例，**仅文本**；官方时间戳只有 HF Transformers `return_alignment_logits=True`（Python≥3.11，transformers≥5.27）。第三方 C++ 运行时 README 声称 cohere_v2 输出 10ms 词时间戳，未实测。 | 原 `model.safetensors` 912,147,414B（BF16），Apache-2.0；sherpa int8 archive 约 0.516GB。14 语含中/日/韩/阿。 | Node 缺 alignment logits 输出/词时间戳解码；若自维护需导出含双时间头的 ONNX 并写对齐后处理，或等 sherpa 暴露；若采用第三方 C++ 需核验时间戳与许可。 | **可选增强**：需 14 语自动 LID 且可后补时间戳时加入；不作为时间戳方案。 |
| **Whisper large-v3-turbo** | ① 第三方 `@fugood/whisper.node@1.2.0-rc.3` + `win32-x64-cuda`（真实 Node-API，MIT，README 支持 GPU、tokens、DTW）；② 官方 whisper.cpp 仅 CLI/库，Windows CUDA 预编译为独立二进制（前序核验无官方 npm）；③ `@huggingface/transformers@4.3.2`/`onnxruntime-node` 的 ONNX 时间戳模型，Windows Node 无 CUDA（CPU/DirectML）。 | GGUF/ggml：turbo Q8_0 约 0.87GB、Q5_0 约 0.57GB、F16 约 1.63GB；ONNX int8/q4 约 0.76–1.09GB。权重 MIT。 | ①是 rc、仅 `index.node`，CUDA Toolkit/驱动兼容和 DLL 依赖未验证；②官方 Node 绑定缺位且本机无 nvcc；③ONNX 可时间戳但非 CUDA。 | **可选增强/高优先验证项**：①若冒烟通过，是 99 语 + 时间戳 + CUDA 的纯 Node 惊喜路线；③作为无 CUDA 稳定兜底。 |
| **SenseVoiceSmall** | `sherpa-onnx-node@2.0.4` 官方示例 ONNX（int8 解压约 228MB）。 | [FunAudioLLM/SenseVoiceSmall](https://huggingface.co/FunAudioLLM/SenseVoiceSmall) 原始 `model.pt` 约 936MB；许可为 FunASR `MODEL_LICENSE`（非 Apache/MIT）。 | Node 只出文本/情感等，时间戳未在 Node 暴露；商用前必须读权重/model-license 条款；Windows CI 曾有平台跳过项，需实测。 | **可选增强**：中粤英日韩快速/低显存路径；商业默认待法务确认。 |
| **Parakeet TDT 0.6B v3** | `sherpa-onnx-node` 加载官方 `csukuangfj/...-int8` ONNX 三件套；第三方 `@fugood/whisper.node` 还提供 `initParakeet` GGUF 路径；NVIDIA 官方为 NeMo Python。 | int8 ONNX 合计约 672MB；HF 原权重 2,508MB；CC-BY-4.0。25 种欧洲语，**无中文**。 | Node GGUF/int8 运行需逐模型验证 transducer 时间戳；与中文主模型路由、显存串行。 | **可选增强**：欧洲语快速路由，非中文必需。 |
| **sherpa-onnx-node OfflineSpeakerDiarization** | `sherpa-onnx-node@2.0.4` 官方 API/示例，**直接可用**；segmentation-3.0 ONNX + 3D-Speaker ERes2Net embedding + 聚类。 | runtime Apache-2.0；pyannote segmentation 3.0 MIT；3D-Speaker embedding 权重许可需逐文件核对；合计约 50MB。 | 默认 embedding 名带 `zh-cn`，跨语种与重叠语音质量待测；示例输出段级 speaker/time，不含词。 | **v1 默认说话人分离**（CPU，省显存）。 |
| **Nemotron-3-Diarization** | NVIDIA 官方 HF `nvidia/Nemotron-3-Diarization`（`nemo` pipeline，OpenMDW-1.1）；有 ONNX/CoreML/GGUF 社区导出（此前核验 `onnx-community` 等，HF 搜索还见 `NealCaren/Nemotron-3-Diarization-ONNX` 等）；**未见官方 sherpa Node 接口**。 | 约 99M 参数、原 safetensors 约 397MB、量化 ONNX 可到百 MB 级；OpenMDW-1.1。 | 缺可信 Node 接线/图接口（聚类与时间输出可能在图外）；社区导出需数值一致性和 API 适配。 | **后置研究/可选**，不当 v1 依赖。 |
| **Pyannote speaker-diarization-3.1 / community-1** | 仅官方 Python `pyannote.audio`/PyTorch，HF gated；无官方 Node/ONNX/GGUF。 | 3.1 MIT；community-1 CC-BY-4.0（需署名）；模型仓约 11–34MB 级但生态重。 | 需 Python runtime 与 HF token；违反约束；纯 Node 不重新实现管线不现实。 | **不可行（在无 Python 约束下）**；仅放宽为 Python 侧车时可选。 |

**语音判断：** 把“音频→ASR 文本”和“词级时间对齐”拆开承诺。v1 用已装/可预编译的 sherpa Node Qwen3-ASR + VAD 给段级时间；Whisper.node 作为纯 Node CUDA 时间戳候选先测。若用户坚持不用外部 C++ runtime、又必须词级，优先做 Whisper Turbo GGUF/ONNX 或等待 Cohere/Qwen aligner 的 Node 暴露，而不是在 v1 自写 alignment 模型。

## 2. 音乐 / 音效 / 转谱（重点：MUQ-JEV、MT3、Basic Pitch）

| 模型/任务 | 可用 TS/Node 绑定或产物 | 权重格式/许可/体积 | 缺失环节与代价 | 推荐层级 |
|---|---|---|---|---|
| **AST（AudioSet 527 标签）** | `onnx-community/ast-finetuned-audioset-10-10-0.4593-ONNX` 可直接经 `@huggingface/transformers@4.3.2` / `onnxruntime-node@1.31.1` 加载；模型卡/前序核验支持 `ASTForAudioClassification`。 | fp32 331MiB / fp16 165MiB / int8 86MiB / q4 57MiB；原模型 BSD-3-Clause，转换继承声明。 | 片段级（约 10.24s 窗），不是精确事件起止；Windows Node ORT 无 CUDA，只能 CPU/DirectML。 | **v1 默认标签器**（粗时间窗，不宣称帧级 SED）。 |
| **LAION-CLAP** | `Xenova/larger_clap_music_and_speech` 的现成 ONNX audio/text 塔，`transformers.js` 支持；`Xenova` 为社区转换（非 LAION 官方导出）。 | audio fp16 137MiB / q8 75MiB，text fp16 239MiB / q8 121MiB；权重 Apache-2.0。 | 英文文本塔，多语查询由宿主先翻英文；Windows Node 无 CUDA（CPU/DirectML）。 | **v1 默认开放词表检索/零样本标签**。 |
| **CLAP2** | 官方 HF `laion/clap2-{xxs,xs,small,medium,large}-audioxl-s1B` 仅 Transformers/open_clip safetensors，**无官方 ONNX**；社区已有 `agustinissidoro/clap2-medium-audioxl-s1B-onnx`（另有 Gorse GGUF），下载量低、未验证。 | Apache-2.0；Small/Medium 等档，任意长度音频；当前官方推理依赖 Python/PyTorch。 | 一次性 Python/optimum 导出（许可允许）或采信社区导出；需核对文本预处理/任意长度特征与 ONNX 算子，ORT Node 无 CUDA。 | **可选增强/P1**：若 CLAP 检索不满，再做导出验证，不阻塞 v1。 |
| **MERT v1/v2** | 官方 `m-a-p/MERT-v1-330M`、`MERT-v2-*` 仅 Transformers/PyTorch，**未发现官方 ONNX/GGUF/npm**；本轮 HF 搜索未见可信 ONNX。 | **CC-BY-NC-4.0**（v1/v2 同）。v1 330M 约 1.2GiB，v2 632M。 | 需要自定义模型代码/torch 导出与下游线性探针；NC 禁止作为商业默认；无现成 Node，不值得。 | **后置研究/商业默认排除**。 |
| **MuQ / MuQ-MuLan** | OpenMuQ 官方 PyTorch/safetensors，无官方 Node/ONNX；第三方 ONNX（如 `iamtheo/muq-mulan-audio-onnx`、`YvanM/MuQ-MuLan-large-onnx`，均非官方低验证）存在。 | 权重 **CC-BY-NC-4.0**（代码 MIT）；MuQ-large / MuQ-MuLan-large 约 1.2GiB 级塔权重。 | 导出、中文/英文文本塔推理与数值校验；商业默认被 NC 否决；ORT Node GPU 只 DML。 | **后置研究**；商业插件不随包分发。 |
| **MUQ-JEV** | 官方推理仅 `muq-jev 0.1.0` Python（仓库 `ABLingss/MUQ-JEV`），PyTorch≥2.6 + transformers 5.12.1；**无 Node/ONNX/GGUF/npm**。 | `model.safetensors` **1,455,502,188B（363.85M F32）**；MuQ 权重/微调权重 CC-BY-NC-4.0；代码 MIT，MiniLM-L6 Apache-2.0；英文候选标签；任务含 genre/mood/instrument/solo_instrument/vocal_gender/voice_presence。 | 整图导出或 LibTorch 重写、WordPiece 与 prompt 构造、候选数动态变长与 cross-attention、NC 授权、F32 显存/磁盘。 | **不可行作为 v1 商业默认；仅后置非商业研究**（详见 §3）。 |
| **MT3（Magenta）** | 官方仅 T5X/JAX Python；官方 GCS 权重匿名可读（296 objects、171.6MB、zarr v2+msgpack，Apache-2.0）。独立 `CrispStrobe/CrispASR` 有真实 C++/GGML `mt3` 后端、转换器、Windows 预编译。 | F16 GGUF 约 96MB（项目文档）；官方权重 Apache-2.0；运行时 MIT，第三方导出/运行时成熟度另计。 | 官方无 Node；第三方新且未本机实测，需验证多段 tie/duration/program、模型自动下载和 RAM；不能等同官方支持。 | **可选增强（仅验证通过后）**；非 v1 默认。详见 §4。 |
| **Basic Pitch / basic-pitch-ts** | 官方 Spotify：`@spotify/basic-pitch@1.0.1`（npm，Apache-2.0，1.76MB，TS/JS）对应 [spotify/basic-pitch-ts](https://github.com/spotify/basic-pitch-ts)，浏览器 WebAudio + TFJS 3.2，非 Node GPU 原生。纯 Node 第三方：`@audio/neural-transcribe@0.1.2`（Apache-2.0，ONNX Runtime，230,444B ONNX，Node≥18）。 | 权重 Apache-2.0、约 110KB 模型；ONNX 230KB；有 pitch bends。只面向复音/单乐器，非全乐队多轨。 | 官方 TS 包在 Node 需 `AudioBuffer`/WebAudio shim 与 tfjs CPU/WASM，不能 CUDA；第三方 `@audio/neural-transcribe` 需核验其运行后端（Node 默认 ORT CPU，DML 未确认）与版本维护。 | **v1 可选转谱增强首选**；比 MT3/MUQ-JEV 轻且许可宽松。 |
| **Beat This!** | 官方 CPJKU/beat_this 为 Python/PyTorch，**无官方 npm/ONNX**；社区 `musetric/beat-this-onnx`、`jenila-ai/beat-this-small0-onnx` 等 MIT 导出；第三方 C++ 运行时声明 `--beats`；Gorse `cstr/beat-this-GGUF` 第三方。 | 代码+官方权重 MIT；社区 ONNX 约 182MiB（前序）；官方提示训练数据许可需自评。 | 社区导出数值/边界/采样率需回归；第三方 C++ 同属未验证；自维护一次性导出后用 onnxruntime-node CPU/DML。 | **可选增强/P1**：要在商业闭源替代 Essentia.js 时优先验证。 |
| **Essentia.js** | [`essentia.js@0.1.3`](https://registry.npmjs.org/essentia.js)（npm，2022 后未更新），WASM CPU；类型含 `RhythmExtractor2013`、`KeyExtractor`、`BeatTrackerMultiFeature`、`BpmHistogramDescriptors`。 | **AGPL-3.0**；约 10MB 解包；模型/算法随 Essentia。 | 无 GPU；AGPL 对闭源商业插件是硬约束；DSP 音质/流派适应性有限，但 BPM/调性足够 v1。 | **v1 快速可用，条件=接受 AGPL 或购买商业许可**；否则 P1 Beat This!。 |
| **源分离 Demucs/SCNet/Open-Unmix** | 第三方 [`@audio/neural-separate@0.7.1`](https://registry.npmjs.org/@audio/neural-separate)（MIT 包代码，Node≥18，ONNX Runtime）提供 htdemucs、SCNet、Open-Unmix 等；sherpa Node 官方示例有 Spleeter/UVR MDX 两轨。 | htdemucs 权重 README 标 research-only（上游仓库 MIT 口径不一致，商业需核）；SCNet/Open-Unmix 权重 MIT；UVR MDX 权重许可未明。ONNX 约 169–174MB 级。 | Windows ORT Node 无 CUDA，CPU RTF 很慢（前序 1.4–2.1x 实时级别）；DML 未测；需独占串行/释放。 | **可选 P1/不纳入 v1 默认**；若只两轨可验证 sherpa Node，但权重许可先清。 |

### 2.1 为什么 Basic Pitch/Essentia.js 比 MT3/MUQ-JEV 更适合 v1

- **交付差距**：Basic Pitch 已有官方 TypeScript 实现与可商用的 Apache-2.0 权重；Essentia.js 可直接 `npm install` 在 Node/WASM 跑音频前置与 DSP；MUQ-JEV 只有 2026-11 新出的 Python 研究包，MT3 只有官方 T5X 训练/推理生态。v1 的“先可靠生成可用信息”优先选前者。
- **能力边界要说清**：Basic Pitch 是**音符/转谱**（单乐器/复音草稿，含 pitch bends；不适合直接当多轨总谱）。Essentia.js 是**DSP 音乐属性**（BPM/节拍/调性），不是语义理解或源分离。两者都不提供 MT3 的“多乐器 General MIDI program per note”，也不提供 MUQ-JEV 的候选音乐标签分类/声乐性别。若产品 v1 只要“音乐概览 + 音效标签 + 语音 + 可选 MIDI 草稿”，这三项已覆盖；MT3/MUQ-JEV 属于差异化增强，不应阻塞基础交付。
- **质量定位**：独立性/无偏基准中 MT3 多乐器转谱整体能力强于 Basic Pitch（独立 C++ 项目文档引 MusicNet 钢琴：MT3 76.5% vs Basic Pitch 57.5% overall 口径；该数字来自第三方项目，仅作相对定位，不应当成官方评测）。若用户核心是“整首多乐器扒谱”，MT3 的收益足以支持在 v1 后做验证；MUQ-JEV 的价值是轻量候选标签，但 NC+无产物使其投入产出最差。

## 3. 专项 (a)：MUQ-JEV 的导出/绑定可行性与风险

### 3.1 已核实事实（一手元数据、仓库源码与配置）

- 仓库：[ABLingss/MUQ-JEV](https://huggingface.co/ABLingss/MUQ-JEV)，HF revision `abc2b6de1876a234940b128cfe272c9323aeb5ae`，最后修改 2026-11-02T07:11:24Z；推理仓库 [ABLingss/MUQ-JEV](https://github.com/ABLingss/MUQ-JEV)，`pyproject.toml` 版本 0.1.0，依赖 torch/torchaudio≥2.6、transformers==5.12.1、safetensors、numpy、scipy、soundfile、einops、easydict、imageio-ffmpeg。README 称 400M candidate-based model，论文 coming soon；**尚无同行评审论文/第三方复现**。
- 权重：`model.safetensors` 363,852,070 F32 参数、1,455,502,188B；目录仅模型权重 + `muq/` MuQ-large 配置、`text/` MiniLM-L6 配置/tokenizer（无独立安全张量文本塔权重？文本塔权重已并入 `model.safetensors`，配置说明结构）。
- 架构（源码 `src/muq_jev/model.py` + 配置）：
  - `MuQBackbone`：实例化仓库内自带 `_muq.MuQ`（Wav2Vec2-Conformer，12 层、hidden 1024、128 mels/24kHz、取 taps 9,10,11,12 的 hidden states 加权融合）；音频采样率 24kHz、默认切取 ≤30s；前向带长度 mask。
  - `AudioEncoder`：taps softmax 融合 → LayerNorm/Linear(1024→512) → 2 层 gated dilated temporal Conv1d mixer；帧 hop 960（25Hz）。
  - 文本：`TextTower`/MiniLM-L6（hidden 384）+ Linear→512；候选标签经 `build_prompt(task,label)`、WordPiece tokenizer 得到 ids/attention mask；每种任务候选独立 span。
  - `U1Model` fusion v2：`CandidateHeadV2`，audio mean-pool 与 text token 做 scaled dot product + text bias + 1 层 cross-attention（8 heads，head_dim 256）残差打分；`inference.py` 用 sigmoid（multi）或 softmax（choice）/ NOUL gating（voice_presence 门控 vocal_gender），并有 task-specific priors 后处理。
- 许可：代码 MIT；**发布权重视为包含微调后的 MuQ 权重，保留上游 CC-BY-NC-4.0**；MiniLM 权重/分词器 Apache-2.0。卡明示“custom-candidate performance may vary”“scores are uncalibrated”。

### 3.2 三条工程路线比较

| 路线 | 具体做法 | 代价/阻塞 | 判断 |
|---|---|---|---|
| 官方 Python 包直接跑 | 独立 Python 环境 + `muq-jev` CLI/库；GPU torch 依赖巨大 | 违反“不安装 Python runtime”；需约 2GB+ torch/CUDA 栈与模型，仅内部研究可行 | **不符合约束，不交付** |
| 一次性导出 ONNX → ORT Node | 在 CI/开发机用 PyTorch 做 wrapper：输入 audio PCM + token ids/mask，输出每候选 logits；把 MuQ backbone、MiniLM、fusion head、mask/pooling 纳入图；tokenizer/候选 prompt、softmax/priors/门控放 TypeScript | **无官方导出脚本**。需解决：dict/变长输出、taps 的 hidden_states 收集、自定义 Conformer/相对位置/卷积、动态候选数、文本输入动态 shape、STFT 是否在图内、opset 覆盖；输出可能依赖 graph 切分/多个 ONNX。需 FP32 导出并做数值回归、校准量化（无官方 int4/int8）。ORT Node Windows 可 CPU/DML，无 CUDA | 技术上可行但**中高工程量**；即使成功，许可证（NC）已挡住商业默认 |
| N-API 包装 + LibTorch（或 TorchScript） | 最薄做法：把完整 `U1Model` 在 Python trace/script 为 TorchScript，再由 C++ N-API addon 持 `torch::jit::script::Module` 推理；WordPiece、prompt 构造、audio 读取/重采样在 TS/C++。最重做法用 LibTorch C++ 重写网络 | **不是标准 PyTorch 模型的“直接 load”**：需要 C++ 侧 LibTorch 版本匹配（CUDA/driver/ABI）、TorchScript 对自定义 `_muq.MuQ`/HF 类可脚本化性不确定、分词器嵌入；分发包含 LibTorch DLL 很可能数百 MB–GB；F32 权重 1.456GB + LibTorch/CUDA context 在 2.95GiB 空闲上高风险；NC 仍不可商用 | 仅当已获 NC 许可例外且非做不可时考虑；**通常不如导出 ONNX 后用 ORT** |
| 自建/等待社区 ONNX 或 Node 包 | 检索 npm `muq` 仅无关 `muq@0.0.2`、未发现 `muq-jev` 包；HF 精确搜索仅此模型；没有官方发布计划 | 无可信第三方产物；等待不确定 | **当前不可行** |

### 3.3 明确判断

- **商业插件默认、v1：不选 MUQ-JEV，不投入导出。** 障碍不是单一“1.455GB 显存”，而是 **CC-BY-NC-4.0 权重 + 非标准自研架构且只有 Python 研究代码 + 无官方导出** 三重叠加；GPU 上 1.456GB F32 权重对 2.95GiB 空闲虽可能加载，但加上激活、LibTorch/ORT arena 与桌面占用没有舒适余量，且其输出是非校准候选分数，需产品侧校准。
- **若用户明确只要非商业研究/内部评测**：允许开发机用 Python 生成导出物，运行端纯 Node。优先级应是 **ONNX/ORT Node（或 C++ GGUF 类方案若后续出现）**，而非 LibTorch N-API。先在一张固定 30s clip 上核对 PyTorch vs ONNX logits/softmax；再检查 score 校准和候选任务 6 项；无此验证不能对外称支持 MUQ-JEV。
- **替代方案**：v1 的标签/检索用 AST+LAION-CLAP；如需 MuQ 系中文音乐文本检索，同样受 NC 限制，也应放研究模式。MUQ-JEV 独有的候选可扩展分类可用 CLAP 零样本/宿主 LLM 做近似，虽非等价但许可与交付更清晰。

## 4. 专项 (b)：MT3 的 C++/ONNX/GGUF 路线核查

### 4.1 官方事实

- [magenta/mt3](https://github.com/magenta/mt3) README 明确 T5X framework；官方仅提供 colab/training inference 的 Python/JAX/Flax 代码，LICENSE Apache-2.0；`setup.py` 依赖 flax@git、seqio、t5x 相关、librosa、mir_eval、pretty_midi 等；**没有官方 ONNX、GGUF、C++ 或 Node 包**。
- 官方权重在公开匿名可读的 `gs://mt3/checkpoints/mt3`（多乐器）与 `ismir2021`（钢琴）。我用 GCS JSON API 实际查到 `checkpoints/mt3/` 对象与 `checkpoint` msgpack 894,205B，创建时间 2021-11-30；项目文档称共 296 objects、171.6MB、147 个 zarr v2 参数 + 42 个 inline 小型 RMSNorm 参数。它是**可分片的权重目录**，不是单文件 ONNX/GGUF；但格式简单（gzip+`np.frombuffer`、msgpack ExtType），第三方转换器已实现无须 JAX/TensorFlow 即可读取。
- 官方输入/输出不是“ONNX 一接就行”：`mt3/spectrograms.py` 用 TensorFlow `tf.signal`（16kHz mono、FFT 2048、hop 128 = 125fps、512 mel、幅值而非功率、HTK/特殊 mel 归一化、log）生成 ``(256,512)``；网络输出是**事件码流**（shift/velocity/pitch/tie/program/drum），需 `run_length_encoding.py`/`note_sequences.py` 的状态机跨 2.048s 段拼接、tie section 处理、GM program 到 track 分配。任何“只导出网络”的 ONNX 仍缺大量 Python 前后处理。
- 成本：官方模型约 60M 参数（项目文档），原始权重 171.6MB；不是 1.7B 级。理论上 FP16 权重约 100–170MB，CPU 也可跑但序列贪心解码每 2.048s 段可能到 1024 tokens，文档预计 CPU 单个数倍实时；本项目本机未实测。许可 Apache-2.0 使自维护导出比 MuQ 系更有吸引力。

### 4.2 已能核实存在的第三方 C++/GGUF 路线：`CrispStrobe/CrispASR`

- **身份与成熟度（务必标明非官方）**：`CrispASR` 是 CrispStrobe 的独立 C++ ggml 多后端项目，自称从 whisper.cpp fork 扩展；本轮源文件存在于 `raw.githubusercontent.com/.../main/`，GitHub release v0.8.61（更新 2026-12-18/19，shields 元数据 892 stars、MIT 代码），发布资产包含 Windows CPU/Vulkan/CUDA13/CUDA12.6 包（如 `crispasr-windows-x86_64-cuda.zip` Content-Length 839,228,921B，CPU 10,057,571B，Vulkan 38,348,609B）。**不是 Google/Magenta 官方产品，也不是本机验证结果。**
- **实际存在且不只 README 文案**：
  - `src/mt3.h`（5,524B）：定义 `mt3_params`、`mt3_note_event{start_time,end_time,pitch,velocity,program,instrument,is_drum}`、C API；说明为 8+8 层 T5.1.1 风格网络，512-d、6 heads×64、gated-GELU FFN 1024，固定 sinusoidal absolute positions、无 relative bias、无 1/sqrt(head_dim) scaling。
  - `src/mt3.cpp`（约 72KB）：真实 ggml 实现，逐段 STFT/log-mel、encoder、greedy decode、向上游 tie state machine/event codec、输出 per-note GM program 与 drums 独立 class；文档称支持 F16 GGUF、segment 修复、max_decode_steps 等。
  - `models/convert-mt3-to-gguf.py`（约 25.6KB）：从 T5X zarr/msgpack checkpoint 转 GGUF arch `mt3`，并可选 `--variant ismir2021`；脚本 docstring 自证只依赖 numpy/msgpack/gzip/gguf，不需要 JAX/TensorFlow。
  - `tests/test_mt3_live.cpp`、`docs/music-transcription/mt3-port-notes.md`、`docs/music-transcription/mt3-feasibility.md`：记录常量逐行对照 magnification、转换和 parity gate；notes 仍标 phase 1/phase 2 计划，另有 tools/reference_backends/mt3.py、crispasr-diff 测试，说明工程可审计但处于快速演进，不应宣传为稳定上游。
- **交付形态**：不是 npm 包/N-API；是 `crispasr.exe` CLI（可选 C ABI/FFI），HTTP server/独立进程。README 称 `--piano --backend mt3 -m auto --auto-download -f band.wav --piano-format midi`，F16 GGUF 约 96MB；feature-matrix 将 `mt3` 归为 CAP_PIANO（与 piano-transcription/basic-pitch 共享任务入口），CLI 文档称每 note 带 program/instrument/is_drum。**本轮未下载/执行该二进制，不确认 auto-download URL、Windows 包内是否包含 MT3、CUDA 后端是否在 RTX 4060 正常，亦未核验其内置 MT3 模型文件来源/许可链。**
- **验证建议**：若 P1 要立项，先只读来源：锁 release tag/commit、资产 sha256、自动下载模型 manifest；在隔离目录跑 `crispasr --version`、`--list-backends`、CPU 跑一小段真实多乐器 wav → MIDI（不要用合成音当质量评测）；对照官方 MT3 在相同音频的结果，重点检查多段 tie/note duration/program/is_drum、长音频内存与耗时、GPU 使用、程序崩溃和许可 notices。成本约 0.5–1 人日验证，验证不过就回到 Basic Pitch。
- **结论**：MT3 不再是“绝对无 C++ 路线”，但 **v1 默认仍不采用**；推荐层级为 **可选增强（P1 验证项）**。若验证通过，可替代 Basic Pitch 成为“多乐器/乐队扒谱”的高级档；不用于 v1 的闭环主业务，也不应被写成官方支持。

## 5. 专项 (c)/(d)/(e)：基本结论与验证方法

### 5.1 Basic Pitch / basic-pitch-ts / Essentia.js 对比 MT3/MUQ-JEV

| 维度 | Basic Pitch (`@audio/neural-transcribe` 或官方 TS) | Essentia.js | MT3 (`CrispASR` 第三方) | MUQ-JEV |
|---|---|---|---|---|
| 当前可得性 | 官方 TS 已有；第三方 Node ONNX 已发布 | npm 直接可用（旧但稳定 API） | 官方只有 JAX；第三方 C++ 源码/预编译刚出现 | 只有 2026-11 Python 研究包 |
| 许可 | Apache-2.0 代码/权重 | **AGPL-3.0** | Apache-2.0 官方权重；第三方运行时 MIT | 推理 MIT；权重 **CC-BY-NC-4.0** |
| 能力 | 单乐器/复音 MIDI 草稿、pitch bend | BPM/拍点/调性/DSP | 多乐器多轨 MIDI，带 GM program | 曲风/情绪/乐器/人声候选分类（非生成） |
| 计算 | 模型 230KB，CPU 轻量 | WASM CPU，无模型下载 | GGUF 约 96MB，自回归较慢，CUDA 包大 | F32 1.456GB，GPU 压力/导出成本高 |
| v1 判断 | **可选转谱默认** | **条件可用（AGPL 通过则 v1）** | P1 验证后可选增强 | 非商业研究后置，不建议 |

建议：v1 先把“有提供 MIDI 草稿需求时”的 Basic Pitch (`@audio/neural-transcribe`) 作为可选能力，计费/许可最清晰；BPM/调性用 Essentia.js 或自写 DSP（若 AGPL 否决，先自研简单 DSP，不必立刻引入第三方 MT3）；MT3 留 P1 验证；MUQ-JEV 不进路线图。

### 5.2 Qwen3-ASR × llama.cpp / node-llama-cpp

- **官方 GGUF 已验证存在**：`ggml-org/Qwen3-ASR-0.6B-GGUF` revision `b98bf...`，Apache-2.0，文件 Q8_0 804,749,536B + mmproj-Q8_0 214,392,544B；Q8_0 基线总约 0.95GiB，Q4 未在官方仓库列出；模型卡要求含 PR #32571 的 llama.cpp。前序核验了官方 llama.cpp master multimodal 文档将 Qwen3-ASR 列为音频模型，以及官方 Windows CUDA 预编译资产（b13599，CUDA 12.4 主包 407.7MB + cudart 391.4MB）。
- **推荐接线**：Node/Electron 主进程仅 `spawn('llama-server.exe', ...)`（或带 `/v1/audio` 的 server 端点/一体化 `llama-mtmd-cli`），stdin/stdout/HTTP JSON；模型/二进制置 `%LOCALAPPDATA%`，固定版本、sha256、空闲 TTL 杀进程。这样不需要 Python，且 CUDA 由 llama.cpp 官方二进制承担。**不要直接把 llama.cpp shim 塞进 Electron 主线程**，长耗时和 CUDA context 崩溃回收都更差。
- **关于 `node-llama-cpp`**：npm 3.22.4 有 Windows x64 CUDA/Vulkan 可选预编译（`@node-llama-cpp/win-x64-cuda` 解包 203.7MB，`-cuda-ext` 315.8MB，`win-x64-vulkan` 76.3MB），但官方 CUDA 指南明确仍要求系统有 CUDA Toolkit 12.4+/13.1+（或自动转源码构建，本机没有），且其高层 API 面向 text/function-calling/rerank 等，未核验可传音频 mmproj。**所以：Qwen3-ASR 默认用 llama.cpp sidecar；node-llama-cpp 仅作可选研究，除非有实际 API 冒烟证明支持 audio/mmproj。** llama.rn 等 React Native 绑定有 mmproj 音频宣传，但非桌面 Node 直接等价物，本轮未验证。
- **备选**：第三方 `@fugood/whisper.node` 的 `initParakeet`/Whisper 是另一套 Node N-API，同样由第三方维护；仅作为 Whisper/Parakeet 的候选，不用于 Qwen3-ASR。

### 5.3 社区 ONNX 校验与维护（建议写入模型注册表/CI）

1. **来源与许可清单**：manifest 记录上游模型 id/revision/commit、许可证（代码许可 ≠ 权重许可）、转换仓库/脚本 commit、ONNX opset/IR、量化方法、文件字节数与 sha256；对 NC/Unknown 模型默认禁下载。对社区导出保留 `provenance: community` 与上游 diff 链接。
2. **必须证明数值等价而不只是能加载**：在固定黄金音频集上比较上游 PyTorch/官方推理与 ONNX 每阶段输出（mel/encoder/posteriors/token/对齐边界）；记录 max abs、cosine、阈值后的离散决策一致率。对生成式模型比较 token/notes 序列；对分类比较 top-1/阈值决策；对对齐比较边界误差。参考前序及第三方 C++ 项目：仅“能跑出合理文本/notes”不足以发现 mel、权重转置、head 命名、标准化、tie 状态机等静默错误。
3. **覆盖边界**：短/长于 30s、静音、削波/低采样率、多语/方言、音乐叠加、重叠说话、空文本、batch>1 或流式 chunk；固定随机种子/确定性设置，记录 Windows CPU、DirectML/WebGPU、CUDA（若可用）三后端差异。
4. **打包不可变**：模型下载写 `.part`、校验 sha256/size 后原子 renames；只保留一个版本；离线镜像；升级 ONNX/ORT/模型时 CI 重跑黄金集，失败自动回滚。不要执行未知仓库的 `trust_remote_code` 或 pickle（`.pt`/`.pth`/`.bin`）；优先 ONNX/safetensors/GGUF，ONNX 也可能带自定义算子，须做 sandbox/allowlist 与加载测试。
5. **运维观测**：记录每个模型导出/依赖的许可证、版次、加载耗时、峰值 VRAM/RAM、单模型推理 RTF/置信度校准；社区 ONNX 无维护时要有替代/禁用开关。

## 6. 自建 N-API/LibTorch/ORT 的优先级（给架构决策）

| 优先级 | 建设内容 | 推荐技术 | 理由/工作量 |
|---|---|---|---|
| P0 不做自建 | sherpa-onnx-node（ASR/说话人/可选源分离）、onnxruntime-node+transformers.js（AST/CLAP）、@audio/neural-transcribe（Basic Pitch）、Essentia.js（条件） | 现有 N-API/WASM 包 | 已可覆盖 v1；只需版本锁定、Electron 44/N-API 兼容冒烟、显存准入与打包解包。 |
| P0 轻自建（TS 层） | `llama-server` 管理器、ffmpeg 预处理、VAD 分窗、模板块/JSON、模型 manifest/下载/校验/进程回收 | 纯 TypeScript + child_process/HTTP/Job Object（Windows） | 无需 C++；对 Audio LLM/GGUF ASR 是最高 ROI。 |
| P1（一次性导出/CI） | 若需 Beat This! → ONNX（官方权重 MIT）；CLAP2 → ONNX（Apache）；MT3 GGUF 验证（第三方现成） | Python 仅开发机/CI，产物 ONNX/GGUF 由 ORT Node/第三方 C++ 运行；不随产品装 Python | 这些许可允许并有落地可能；需数值回归与版本化。不要在用户机运行时依赖 Python。 |
| P1（可选小 N-API） | 若必须自建：将音频前端（mel/重采样）或对齐/graph glue 做成小 N-API/直接 TS preproc；或把已验证 C++ 库包成 N-API | node-addon-api / ORT C++ API | 仅在 profile 证明 TS/JS 前端是瓶颈或有 C++ 现成解码器时。N-API 二进制用 CI 预编译（MSVC/CMake 不在本机 PATH，勿让用户现场编译）；需处理 Electron 44/Node24 ABI（N-API v6+ 较稳）与 asarUnpack/路径。 |
| P2/不推荐 | MUQ-JEV/MERT/MuQ 的 LibTorch N-API 发行；为 MT3 重写 TS/JAX 解码 | PyTorch/LibTorch 或自研 GGML | 权重 NC（MuQ/MERT）+ 模型小但前处理复杂；LibTorch DLL 巨大、CUDA 版本/Toolkit 风险、无维护收益；仅在获商业例外/研究预算时做，且优先一次性 ONNX 导出。 |

**总体推荐**：纯 TS 核心保持“编排者”角色；v1 用 sherpa-onnx-node 承担 ASR/说话人，onnxruntime-node/transformers.js 承担 AST/CLAP，Basic Pitch 第三方 ONNX 作可选转谱，Essentia.js 作许可允许时的 BPM/调性；ASR 多语/时间戳若 sherpa 不满足，先实测 `@fugood/whisper.node`（第三方、rc）再决定是否引入。Audio LLM 走 llama-server sidecar。MT3 值得 P1 以第三方 C++/GGUF 做小验证；MUQ-JEV 不进入商业默认，也不值得先写 LibTorch N-API。

## 7. 未核实项与限制（不要写进营销/承诺）

1. 所有绑定的实际运行未在本机执行：`@fugood/whisper.node@1.2.0-rc.3` 的 `win32-x64-cuda` 是否能无 CUDA Toolkit 加载、CUDA 版本/驱动 591.74 是否兼容、是否真走 GPU、显存峰值/RTF 均未测；其 README 自己写“limited capability”，`index.node` 单文件是否静态携带 cudart/cuBLAS 尚未验证。
2. `CrispASR` 的 MT3 后端、v0.8.61 Windows 资产、auto-download 的 `mt3-f16.gguf` 未实际执行/校验哈希；其文档自相矛盾/阶段滞后、Windows CUDA 包 839MB 是否包含 MT3 与 CUDA 13 兼容性待测。第三方文档的性能与准确率数字（包括与 Basic Pitch 对比）不是独立复现，不应直接作为选型 SLA。
3. sherpa-onnx-node 的 CUDA 官方归档与本地 npm CPU 包如何正确组合、Windows 实际是否只需替换 DLL、Cohere 2.0 Nano 是否在未来/第三方已暴露时间戳，均待维护者版本或实测确认；Cohere 的 HF Transformers 支持需 Python≥3.11，不是 Node。
4. @audio/neural-transcribe 的实现/数值 parity 是作者 README 声明，本轮只读 npm/仓库文档；其 Windows Node 实际后端是 CPU 还是 DML、在 Electron 44 的 ORT ABI、对长音频分窗性能/内存未测。官方 @spotify/basic-pitch 在 Node 的可行性也未实测（浏览器 API 依赖）。
5. 所有社区 ONNX（CLAP2、Beat This、MuQ/MuQ-MuLan、Qwen3-ForcedAligner、Nemotron 等）的许可证继承、算子集、维护活跃度与数值一致性未逐一验证；`musetric/beat-this-onnx` 等只是存在性证据，不是可用性保证。
6. Qwen3-ASR llama.cpp `llama-server`/`node-llama-cpp` 在 RTX 4060 Laptop 8GB、CUDA 12.4 预编译上的实际音频入参格式、mmproj 显存、速度、时间戳均未测；node-llama-cpp 最新版是否已暗中支持 mmproj/audio 未穷尽源码，不把“未发现 API”写成永久不可能。LFM3/Omni 系在 2.95GiB 空闲下的实际峰值、KV/audio tokenizer 内存占用与回答质量均待测。
7. MUQ-JEV 的模型卡标注 `library_name:muq-jev` 自定义，且最后修改 2026-11；论文/独立评测缺失，候选分数未校准；没有运行其 Python 推理，所有导出/LibTorch 工作量为基于源码结构的工程判断。
8. 本机环境工具链（无 nvcc/CUDA Toolkit/MSVC/CMake）来自前序实测；本轮只读，未安装任何东西，未下载模型/二进制。任何自建 N-API/LibTorch 方案需另立工具链准备与许可评估，不能假设当前可直接编译。
