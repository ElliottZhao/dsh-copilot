# 本地音频 / 音乐 / 音效理解模型调研（截至 2026-12-22）

> 范围：Windows 11、RTX 4060 Laptop 8GB（实测空闲 2951 MiB）、i7-14650HX 24 线程 / 32GB RAM、C: 约 25GiB 可用、D: 仅 58MiB 可用、ffmpeg 9.0.1、Node 24.22.3。宿主插件运行在 Electron/Node 内，可管理子进程。
> 约束更新：**优先纯 TypeScript/Node + 预编译二进制，不安装 Python runtime**；不得把 Python 包作为默认路径。用户要音乐、音效、环境声、歌词/语音多语种；主模型已能看图，只看音频。
> 方法：只做只读环境检查与公开一手资料检索（HF 模型卡/API、官方 GitHub、论文、官方文档、npm registry），**未下载模型、未跑推理、未安装任何包**。所有“显存需求”均为文件体积/官方表推导，**不是实测峰值 VRAM**。访问日期均为 **2026-12-22**。

## 0. 结论先行（给插件设计的最小可行栈）

### 0.1 纯 Node 无 Python 推荐
1. **基础音效/环境声标签（默认、进程内）**：`onnx-community/ast-finetuned-audioset-10-10-0.4593-ONNX` + `@huggingface/transformers`/`onnxruntime-node`。原模型 BSD-3-Clause，527 个 AudioSet 标签，ONNX fp16 165MiB / int8 86MiB / q4 57MiB。Windows 上 ORT Node 预编译只有 CPU 与 DirectML，可 `device:'dml'` 用 NVIDIA GPU，但**不是 CUDA**。这是**片段级（clip-level）标签**，不是原生时间定位；用 10.24s 窗滑窗+分数平滑得到粗粒度事件段，UI 必须标明“约略位置”，不要伪装成帧级 SED。
2. **开放词表检索 / 零样本标签 / 音乐-文本相似度（默认、进程内）**：LAION-CLAP 的现成 ONNX（`Xenova/larger_clap_music_and_speech`，Apache-2.0 权重；fp16 audio 137MiB、quantized audio 75MiB、text fp16 239MiB/quantized 121MiB）。英文文本塔：多语种查询需宿主先译为英文 prompt。2026-10 新出的 **CLAP2**（Apache-2.0，27M–340M，English-only，任意长度）是更值得升级的替换，但**目前没有官方 ONNX**，需自行/社区导出后验证，暂不作为纯 Node 默认。
3. **BPM / 拍点 / 调性（零导出、进程内、CPU）**：`essentia.js@0.1.3` WASM。类型声明实测包含 `RhythmExtractor2013`、`KeyExtractor`、`BeatTrackerMultiFeature`、`BpmHistogramDescriptors`；**AGPL-3.0**，闭源/商业插件须法务评估或购买商业许可。若要宽松许可的深度拍点，Beat This! 代码与官方权重为 MIT、精度高，但官方只提供 Python/PyTorch；纯 Node 只能走社区 ONNX（如 `musetric/beat-this-onnx`，MIT，182MiB）或自维护导出，非官方支持。
4. **语音转写（默认、外部预编译 sidecar）**：`Qwen3-ASR-0.6B` 官方 GGUF（Q8_0 767MiB + mmproj Q8_0 204MiB = 971MiB；1.7B 为 2065+339=2404MiB），Apache-2.0，30 种语言 + 22 种中文方言（共 52），由官方 `llama.cpp` 支持。Node 只管理 `llama-server` 子进程即可，不需要 Python。适合多语种语音；**歌唱歌词/时间戳不是它的主任务**。
5. **通用音频问答 / caption 增强（按需、纯 Node 外部 llama.cpp）**：**LFM3-Omni-2B** 官方 GGUF Q4_K_M 1049MiB + mmproj Q4_K_M 278MiB = **1327MiB**，是本次唯一在 2.95GB 空闲显存内“权重+音频投影器”都有余量的通用 omni 开源模型。它支持语音、音乐、背景声提问，24 个语音 locale（卡片表还列出 16 种文本语言），32K 上下文，接收 16kHz 音频，输出文本/24kHz 语音（插件只需文本模式）。**但它是 2B 非推理模型，卡片没有给出音乐 caption / 音效细粒度基准，时间戳/结构化音乐属性未承诺；只应作“描述/问答增强”，不要做默认打标器或法律/医疗结论。** 另需在你选定的 llama.cpp 构建中验证 `lfm3` 架构与音频输入（官方 GGUF 卡写明 llama.cpp，但本次读取的 llama.cpp multimodal 列表尚未列 LFM3）。
6. **不要在本机作为默认的**：需要 Python/PyTorch 且无官方 ONNX/GGUF 的 MERT、MuQ、MOSS-Audio-4B/8B、MOSS-Music-8B、Audio Flamingo 3、SongFormer、All-in-One；以及体积超出空闲显存的 Qwen3-Omni-30B、Qwen2.5-Omni-7B、Qwen3-Omni-Captioner。

### 0.2 一个必须讲清的硬件/运行时冲突
- **纯 Node 下，ONNX 路线拿不到预编译 CUDA**：ONNX Runtime 官方 Node.js binding 支持矩阵写明 Windows x64 预编译只有 **CPU、DirectML**；CUDA 仅 Linux x64 预编译。`onnxruntime-node@1.31.1` 的 npm 元数据无 CUDA 可选依赖。直接自编 ORT CUDA Node addon 可行但需 C++/CUDA 工具链与长期维护，不符合“零 Python、预编译开箱”。
- **纯 Node 下，GGUF 路线可以用 CUDA**：`node-llama-cpp@3.22.4` npm 元数据带 `@node-llama-cpp/win-x64-cuda`、`win-x64-cuda-ext`、`win-x64-vulkan` 等可选预编译；更稳妥是 Node 启动官方/自取的 `llama-server.exe`（CUDA 构建）作为外部 sidecar，避免 Electron ABI/原生 addon 打包问题。具体 CUDA 版本/驱动匹配与包体积未实测。
- 因此若“本地 CUDA”是硬指标：**把 CUDA 用在 llama.cpp 的 ASR/omni，把 ONNX 标签/CLAP 放 DirectML 或 CPU**。如果必须让 ONNX 也 CUDA，则只能接受自维护原生构建或改回 Python。

## 1. 标签 / 音频事件检测 / 环境声分类

| 模型 | 能力与关键数字（一手来源） | 许可 | 纯 Node 路径 | 设计判断 |
|---|---|---|---|---|
| **AST**（Audio Spectrogram Transformer） | 官方：AudioSet **0.485 mAP**、ESC-50 95.6%；128 mel、1024 帧（10.24s）输入，527 类；[官方 GitHub](https://github.com/YuanGongND/ast)；[原 HF 模型卡](https://huggingface.co/MIT/ast-finetuned-audioset-10-10-0.4593)（87M 参数，330MiB）。 | 原模型 **BSD-3-Clause**（HF 标签）；ONNX 社区仓库继承需保留声明。 | **有可验证 ONNX**：[onnx-community/ast-finetuned-audioset-10-10-0.4593-ONNX](https://huggingface.co/onnx-community/ast-finetuned-audioset-10-10-0.4593-ONNX)，含 fp32 331MiB / fp16 165MiB / int8 86MiB / q4 57MiB；标准 `ASTForAudioClassification`，`transformers.js` audio-classification 管线可加载。 | **默认标签器**。片段级，不提供可靠事件边界；整轨按 10s 窗切。 |
| **CED（Tiny/Mini/Small/Base）** | 官方 README：AS-2M mAP：Tiny 48.1（5.5M）、Mini 49.0（9.6M）、Small 49.6（22M）、Base 50.0（86M）；16kHz、64 mel；[官方 GitHub](https://github.com/RicherMans/CED)。 | **代码 GPL-3.0**（[LICENSE](https://raw.githubusercontent.com/RicherMans/CED/main/LICENSE)）；转换权重仓库未单独声明许可，按 GPL-3.0 保守处理。 | **有官方生态 ONNX**：`k2-fsa/sherpa-onnx-ced-{tiny,mini,small,base}-audio-tagging-2024-04-19`；npm `sherpa-onnx-node` 官方示例 `test_audio_tagging_ced.js`，CED-mini int8 仅 10MiB（fp32 37MiB）。Node 预编译包是 CPU 版。 | 体积/速度极佳，但 **GPL-3.0 阻止闭源默认集成**；只有插件整体可 GPL 或作为独立可选组件时才用。 |
| **YAMNet** | 521 类，MobileNetV1 depthwise；0.96s patch、0.48s hop（每帧分数≈0.96s窗），16kHz；官方 README 给 AudioSet eval 521 类 **balanced mAP 0.306**、d′ 2.318；[TF Models README](https://github.com/tensorflow/models/tree/master/research/audioset/yamnet)。 | TensorFlow Models 仓库 Apache-2.0；原始权重为 TensorFlow SavedModel/HDF5。 | **无官方 ONNX**；HF 上均为第三方 ONNX（如 `zeropointnine/yamnet-onnx`、`andrelgomes/yamnet-onnx`）或 LiteRT 导出。纯 Node 可用第三方 ONNX，但要自证数值一致性；或自行 TF→ONNX（需一次性 Python 导出）。 | 比 AST 小很多、帧分数可粗略看时间，但精度明显低；仅在需要极小体积且能用已验证 ONNX 时选。 |
| **PANNs（CNN14 等）** | AudioSet 527 类、约 5000 小时；论文报告 Wavegram-Logmel-CNN **0.439 mAP**，CNN14 checkpoint 名 0.431；仓库提供 Python 推理，含 SED 研究背景；[官方 GitHub](https://github.com/qiuqiangkong/audioset_tagging_cnn)。 | **官方仓库根目录未找到 LICENSE 文件**（访问 raw LICENSE 404）；不能默认当作 MIT/Apache。 | 只有第三方 ONNX（`pranjal-pravesh/PANNs_CNN14_ONNX`、`Vaytl/PANNs_CNN14_ONNX` 等），非官方导出。 | 标签质量可以但**许可不清 + 无官方 ONNX/Node**；不作默认。 |
| **BEATs** | Microsoft AudioSet 预训练/微调，iter1–3；官方权重 OneDrive 分发，[unilm/beats README](https://github.com/microsoft/unilm/tree/master/beats)。 | unilm 根 LICENSE：**MIT**。 | **未找到官方 ONNX**；HF 搜索无官方 BEATs ONNX；需自导出（模型代码依赖较重的 PyTorch/remote code）。 | 研究/精度优先可选，但纯 Node 需自维护导出，不进默认栈。 |

**时间定位要点**：AST / YAMNet / CED / PANNs / BEATs 的 AudioSet 训练目标主要是 clip-level 标签（YAMNet 的 0.48s 帧分数是重叠窗输出，不等于校准过的事件起止）。如果产品需要精确起止，应另设专用 SED 模型或接受“滑窗时间段+置信度”的近似；本次未找到同时满足宽松许可、官方 ONNX、Windows Node 直接可用的强监督 SED，不建议在 PRD 中承诺帧级精度。

## 2. 通用音频 / 音乐 embedding 与开放词表

| 模型 | 关键事实 | 许可 | 纯 Node 路径 | 判断 |
|---|---|---|---|---|
| **LAION-CLAP** | 音频-文本对比学习；`larger_clap_music_and_speech` 偏音乐+语音，`larger_clap_general` 偏通用；[HF music_and_speech](https://huggingface.co/laion/larger_clap_music_and_speech)、[general](https://huggingface.co/laion/larger_clap_general)。英文文本塔。 | 权重 **Apache-2.0**；[LAION-AI/CLAP LICENSE](https://github.com/LAION-AI/CLAP) 为 CC0。 | **成熟 ONNX**：`Xenova/larger_clap_music_and_speech` 含 audio/text ONNX；`transformers.js` 支持 CLAP 特征提取。Windows → DML/CPU。 | **默认开放词表检索/零样本标签**。多语种靠宿主翻译 query（检索仍是英文语义空间）。 |
| **CLAP2（2026-10 新）** | LAION-Audio-XL 366M 音频-文本对从头训练；27M–340M 五档；Medium 153M、Small 104M；**任意长度音频**直接出单向量；English-only；卡片报告比 CLAP 更强的 MAEB/HEAR/MSEB（见卡表）；[Medium 模型卡](https://huggingface.co/laion/clap2-medium-audioxl-s1B)、[Small](https://huggingface.co/laion/clap2-small-audioxl-s1B)、论文 arXiv:2611.11592。 | **Apache-2.0**。 | **无官方 ONNX**（仓库仅 safetensors）；第三方有 `agustinissidoro/clap2-medium-audioxl-s1B-onnx` 等未验证导出；可用 Python/optimum 一次性导出为 ONNX 再纯 Node 运行，或等官方。 | 2026 最值得跟踪的升级；开源许可友好、任意长度是插件强需求。若允许一次性导出/维护，可在 P1 替换 LAION-CLAP；否则默认继续用现成 CLAP ONNX。 |
| **MERT（v1 95M/330M；v2 632M）** | 24kHz 音乐 SSL 表征，用于标签/情绪/曲风/结构探测；v1 330M 约 1.2GiB；**v2（2026-09）**为 632M、24kHz、25Hz、1024 维，FullSong/30s 两版，报告 MTT、关键调性、曲风、拍点、情绪等线性探测提升；[MERT-v1-330M](https://huggingface.co/m-a-p/MERT-v1-330M)、[MERT-v2-30s](https://huggingface.co/m-a-p/MERT-v2-30s)。 | **CC-BY-NC-4.0（非商业）**，v1/v2 同。 | **无官方 ONNX**；HF 搜索未发现 MERT ONNX；代码需 `trust_remote_code`/PyTorch；纯 Node 需自维护导出。 | 非商业研究可用（需 Python），商业插件默认排除；不能为了 embedding 引入 NC 许可。 |
| **MuQ / MuQ-MuLan** | 自监督音乐表征；MuQ-large ~300M，MuQ-MuLan-large 音乐-文本联合（支持英文+中文），音乐检索/zero-shot；[MuQ-large-msd-iter](https://huggingface.co/OpenMuQ/MuQ-large-msd-iter)、[MuQ-MuLan-large](https://huggingface.co/OpenMuQ/MuQ-MuLan-large)。代码 MIT。 | **权重 CC-BY-NC-4.0（非商业）**；卡明确代码 MIT、权重 NC。 | **无官方 ONNX**；第三方有 `iamtheo/muq-mulan-audio-onnx`（CC-BY-NC-4.0，1.2GiB）和 `YvanM/MuQ-MuLan-large-onnx`（audio 1.2GiB/text 1.2GiB）可作研究验证。纯 Node 需自己/社区导出。 | 若产品允许非商业且重音乐中文文本，MuQ-MuLan 是候选；否则排除。 |

**设计结论**：默认“音乐/音效检索 + 开放词表”只保留 **CLAP（Apache-2.0，现成 ONNX）**；闭集强标签用 AST。MERT/MuQ 的收益不足以抵消 NC 许可与自维护导出成本。需要音乐专用 embedding 且可接受 NC 时，把它们留给“研究模式”可选下载，绝不随插件分发。

## 3. 音乐属性：BPM/拍点、调性、结构、歌词、曲风/乐器/情绪、源分离

| 任务 | 可选方案与一手事实 | 许可/运行时 | 纯 Node 可行性 |
|---|---|---|---|
| **BPM / 拍点 / downbeat** | **Beat This!**（ISMIR 2024）：无 DBN；官方报告 Beat F1：Ballroom 97.5、Beatles 94.5、ASAP 76.3、GTZAN 89.1（downbeat F1 78.3）；主模型仅约 20M 参数，在多种音乐上训练，泛化好；[官方 GitHub](https://github.com/CPJKU/beat_this)、[论文](https://arxiv.org/abs/2407.21658)。 | 代码+官方权重 **MIT**；官方推理 Python/PyTorch。 | 无官方 ONNX；社区 ONNX `musetric/beat-this-onnx`（MIT，182MiB）与 `jenila-ai/beat-this-small0-onnx` 等存在但非官方；Beat This C++ ONNX 端口 `mosynthkey/beat_this_cpp` 存在（非 Node 包）。可自维护导出后 onnxruntime-node，但需数值/边界回归测试。 |
| 同上（轻量开源替代） | **Essentia.js** WASM：`RhythmExtractor2013`（BPM/beat）、`KeyExtractor`（调性）、`BeatTrackerMultiFeature`、`BpmHistogramDescriptors`；npm 0.1.3。 | **AGPL-3.0**，CPU WASM，无需 Python/导出。 | **开箱可跑**，但 AGPL 决定商业模式；适合内部工具/GPL 插件或可买商业许可。作为闭源默认需法务否决或替换自研 DSP。 |
| **调性/和弦/曲风/情绪/乐器标签** | **Essentia 官方 TensorFlow 模型**（MusiCNN、Discogs-EffNet、 moods、instrument 等）：官方模型页写明 MTG 创建的模型 **CC BY-NC-SA 4.0**，Proprietary license on request；[Essentia models](https://essentia.upf.edu/models.html)。 | 模型 NC-SA；Essentia 本体 AGPL-3.0（C++/Python）；JS 仅 CPU/WASM 且并非所有 TF 模型都有 JS 路径。 | 仅“非商业研究”可用；商业默认用 CLAP 零样本/自训小探针替代，或买 Essentia 商业授权。 |
| **结构分析（intro/verse/chorus/…）** | **All-in-One**：一次给 BPM、beats、downbeats、功能段边界与标签；依赖 PyTorch、madmom、NATTEN 构建，Python；[GitHub](https://github.com/mir-aidj/all-in-one)，代码 LICENSE 为 MIT。**SongFormer**（2025/26）：异构监督+SongFormDB/Bench，中西方音乐 SOTA，官方仓库 [ASLP-lab/SongFormer](https://github.com/ASLP-lab/SongFormer) 标注 code CC-BY-4.0，HF `ASLP-lab/SongFormer`。 | All-in-One 代码 MIT 但依赖 madmom（BSD？需核验）及重编译；SongFormer CC-BY-4.0；两者均 PyTorch/CUDA，无官方 ONNX/Node。 | **纯 Node 不可落地**；只能可选 Python worker 或未来自维护导出。按精简原则：v1 不做全曲结构，只做能量/重复段启发式或交给宿主 LLM 结合歌词文本推测，并明示非精确结构分析。 |
| **歌词识别 / 对齐** | **MOSS-Music-8B**（2026-05，OpenMOSS）：宣称词/句级时间戳的歌唱 ASR、音乐 caption、调性/拍点/和弦/结构、乐器/人声；[HF 卡](https://huggingface.co/OpenMOSS-Team/MOSS-Music-8B-Thinking)。但 base 为 MOSS-Audio-Encoder + Qwen3-8B，共 9.05B、BF16 16.9GiB；元数据语言仅 en/zh；官方运行方式是 Transformers + SGLang，未见官方 GGUF/ONNX。**Qwen3-ASR** 支持 52 语种/方言但主打语音而非歌唱；**Qwen3-ForcedAligner-0.6B** 对已知文本做时间戳，11 语种、最多约 5 分钟语音；官方 Python，社区有 ONNX（`Younicorn/Qwen3-ForcedAligner-0.6B-ONNX`）无官方 GGUF；见 [Qwen3-ASR 卡](https://huggingface.co/Qwen/Qwen3-ASR-0.6B)。 | MOSS-Music Apache-2.0；Qwen3-ASR/ForcedAligner Apache-2.0；Qwen3-ASR 官方 GGUF+llama.cpp；ForcedAligner/MOSS-Music 需 Python。 | v1 纯 Node：仅用 Qwen3-ASR 做语音转写/翻译辅助，明确不保证歌唱歌词。精确歌词对齐/Music 属性留给外部可选服务（Python/云端），或等官方 ONNX/GGUF 量化并验证。 |
| **源分离** | **Demucs v4 htdemucs**：MUSDB18-HQ SDR 9.00 dB，微调+稀疏注意力可达 9.20；4-stem（drums/bass/other/vocals），44.1kHz；PyTorch；[官方 GitHub](https://github.com/facebookresearch/demucs) 与 LICENSE 为 **MIT**。官方另有 `htdemucs_6s`（piano 效果差）。 | 官方代码 MIT；权重文件通常随代码分发；第三方 Node 包装 `@audio/neural-separate` 把 htdemucs 权重标为 **research only**（商业前须核清权重条款）。 | 非官方但可验证的 ONNX 生态：npm `@audio/neural-separate@0.7.1`（MIT，`onnxruntime-node` 后端，纯 Node）提供 htdemucs ONNX（174MB，RTF Node CPU 1.4/7s 示例，峰值内存约 3GB 说明见包 README）、SCNet-large（MIT 权重，SDR 11.00/10.27/8.21/6.87，ONNX export 169MB，Node CPU RTF 2.1 很慢）、Open-Unmix umxhq（MIT 权重）。这些是第三方导出/包装，不是 Meta 官方。 |
| 同上（更保守的官方 Node 路线） | `sherpa-onnx-node` 官方示例支持 **Spleeter 2-stem** 与 **UVR MDX-Net Voc_FT ONNX** 离线源分离（[README](https://github.com/k2-fsa/sherpa-onnx/blob/master/nodejs-addon-examples/README.md)）。sherpa-onnx 本体 Apache-2.0；Spleeter 代码 MIT；**UVR MDX-Net Voc_FT 权重许可未在 sherpa 文档明确**（论坛有商业授权询问），商业默认不用 UVR 权重。 | Node 原生 addon，CPU；GPU 需自编 CUDA/DML 版。 | 若只需“人声/伴奏”两轨且能接受较低质量，可在不装 Python 前提下用 sherpa Node；若登记商业产品，优先用 SCNet/Open-Unmix 等明确 MIT 的权重（仍须验证导出与峰值内存）。 |

**音乐属性判断**：纯 Node 下只有 **DSP 级 BPM/拍点/调性（Essentia.js，AGPL）** 和 **Beat This! 社区 ONNX（MIT，需自担验证）** 可落地；结构、精确和弦、歌词对齐、源分离高质量档均没有“官方宽松许可 + 官方 ONNX + Node 包”的三角。不要把 MOSS-Music 的营销能力直接写进纯 Node v1 承诺。

## 4. 音频 caption / Audio LLM 与显存现实

### 4.1 运行时总表

| 模型（发布日期） | 参数/权重体积 | 多语种/时间戳/音频范围 | 许可 | 纯 Node 可运行性 | 2.95GB 空闲显存判断 |
|---|---|---|---|---|---|
| **LFM3-Omni-2B**（2026-10） | 2.17B；官方 GGUF：Q4_K_M 1049MiB + mmproj Q4_K_M 278MiB = 1327MiB；F16 3306+906MiB；[HF 卡](https://huggingface.co/LiquidAI/LFM3-Omni-2B)、[官方 GGUF](https://huggingface.co/LiquidAI/LFM3-Omni-2B-GGUF) | 卡称支持 text/image/video/audio；16kHz 音频，可问 speech/music/background；文本表列 16 种（en, ar, zh, fr, de, it, ja, ko, pt, es, vi, th, id, hi, ru, pl），HF metadata 列 24；语音输出 24 locale；32K ctx；**非推理模型**；没有承诺时间戳，音乐/音效基准缺失。 | **LFM Open License v1.0**：年收入 <1000 万美元可商用；≥1000 万美元需单独授权；[LICENSE](https://huggingface.co/LiquidAI/LFM3-Omni-2B/blob/main/LICENSE)。 | 官方 GGUF + llama.cpp；官方卡未列特殊 Python 依赖。需在选定 llama.cpp 版本验证 `lfm3` 音频 mmproj；本次 llama.cpp multimodal 文档未列，存在版本落差。 | **唯一舒适档**：1.33GiB 权重+投影器，留约 1.6GiB 给 KV/计算缓冲/桌面；实际峰值仍需测。 |
| **Qwen2.5-Omni-3B / 7B**（2025-03/04） | 3B 共 5.54B 参数（BF16 文件 11.97GB）；7B 10.73B（22.36GB）。官方 GGUF 5/26 创建：3B Q4_K_M 2007MiB + mmproj Q8_0 1467MiB = 3474MiB；Q8_0 3449MiB。7B Q4_K_M 4466MiB + mmproj 1477MiB = 5943MiB。 | 多语种音频理解/ASR/翻译；输入带 TMRoPE 时间同步（用于音视频对齐）；**不是通用精准输出事件时间戳的保证**；3B 质量弱于 7B。官方最低显存表（Transformers+BF16+FlashAttn2，15s 视频）：3B 18.38GB、7B 31.11GB，实际还高约 1.2×；[官方 GitHub](https://github.com/QwenLM/Qwen2.5-Omni)。 | **3B 是 `qwen-research`（非 Apache！）**；7B 为 Apache-2.0（HF `license_name: apache-2.0`；但 ggml 镜像元数据标 qwen-research 系镜像错标/需以原卡为准）。 | llama.cpp 官方支持，GGUF 来自 ggml-org；音频+图像输入。 | 3B Q4 权重合计 >2.95GB；可 `--no-mmproj-offload` 把 1.47GiB 音频/视觉塔放 CPU，仅 LLM 2.0GiB 进 GPU，余量很小；7B 不行。全 BF16 不可行。仅适合“关闭其他应用/部分卸载”的增强档，且 3B 许可不适商业默认。 |
| **Qwen3-Omni-30B-A3B**（2025-09） | 30.5B 总参数（BF16 70.5GB；活跃 3B 但 MoE 全参数需驻留/换入）；官方 GGUF Q4_K_M 17697MiB + mmproj Q8 1264MiB ≈ 18.5GiB；Captioner/Thinking 约 31.7B BF16 63GB。[HF 卡](https://huggingface.co/Qwen/Qwen3-Omni-30B-A3B-Instruct) | 119 种文本、19 种语音输入、10 种语音输出；原生音频/视频/图像；官方 music/sound/mixed-audio cookbook；**详细音频 Captioner** 是独立开放权重；音频精确时间戳未作为主卖点（MOSS 论文称其 Timestamp ASR 误差很大）。 | Apache-2.0。 | llama.cpp 官方支持 Instruct/Thinking（GGUF）；Captioner 无 llama.cpp 官方支持，实际需 Python/SGLang。 | **不适合 8GB（更别说空闲 3GB）**：Q4 18.5GB；CPU 内存换入也会极慢。只能作为外部高配 GPU/API 质量上限参考。 |
| **Gemma 4 E2B / E4B**（2026-03/04） | E2B：总参数 5.12B（含 PLE 大 embedding 表；BF16 9.5GiB），官方 GGUF Q4_0 **2710MiB** + mmproj Q8 532MiB = 3242MiB；E4B Q4_0 4378 + mmproj 534 = 4912MiB；另有 BF16 mmproj 941/946MiB。[HF 卡](https://huggingface.co/google/gemma-4-E2B-it)、[官方 GGUF](https://huggingface.co/ggml-org/gemma-4-E2B-it-GGUF)。 | **关键：官方音频能力仅 ASR 与语音到文本翻译（多语种）**；文本 140+ 语言（35+ 开箱），128K ctx，音频编码器约 300M。**不宣称音乐/环境声 caption/标签能力**。 | **Apache-2.0**。 | llama.cpp 官方明确把 Gemma 4 E2B/E4B 列在 Mixed modalities（audio+vision input）。 | E2B Q4_0 权重已 2710MiB，加 mmproj 3242MiB > 2952MiB；必须部分卸载/关桌面应用，余量极小；E4B 不行。只建议当多语种语音转写/翻译备选，不是音乐栈。 |
| **Voxtral-Mini-3B-2507**（2025-07） | 3B 级；官方 GGUF Q4_K_M 2358MiB + mmproj Q8 683MiB = 3041MiB；[HF 卡](https://huggingface.co/mistralai/Voxtral-Mini-3B-2507)；GGUF `ggml-org/Voxtral-Mini-3B-2507-GGUF`。 | 元数据语言 8 种：en/fr/de/es/it/pt/nl/hi；语音转写、翻译、音频理解/摘要；长音频 30/40 分钟；不以音乐/音效细粒度见长。 | **Apache-2.0**。 | llama.cpp 官方 Audio models 列表。 | 权重合计 3041MiB 略高于空闲 2952MiB（差 89MiB，未计 KV/缓冲）；必须部分卸载或释放桌面显存，属临界可用。 |
| **Qwen3-ASR-0.6B / 1.7B**（2026-01） | 0.6B：Q8_0 767MiB + mmproj Q8_0 204MiB = 971MiB；1.7B：2065+339=2404MiB；BF16 对应 1439/361 与 3881/612MiB。[HF 0.6B](https://huggingface.co/Qwen/Qwen3-ASR-0.6B)。 | 30 语言 + 22 中文方言 = 52；语言识别+ASR；**只做语音**；配套 ForcedAligner 11 语种（非官方 Node）。 | Apache-2.0。 | llama.cpp 官方 Audio models + 官方 ggml-org GGUF；server 可用。 | **推荐默认语音组件**：0.6B Q8 总计 <1GiB，给桌面留 >1.9GiB；1.7B 约 2.4GiB 偏紧但可试。 |
| **MOSS-Audio-4B/8B（Instruct/Thinking）**（2026-04） | 4B 总 5.22B、BF16 9.7GiB；8B 总 9.05B、BF16 16.9GiB；Qwen3 骨干 + 从零训练 12.5Hz 音频编码器；支持时间标记/时间感知 QA、ASR 词/句时间戳、环境声/音乐理解；[官方 GitHub](https://github.com/OpenMOSS/MOSS-Audio)、[4B 卡](https://huggingface.co/OpenMOSS-Team/MOSS-Audio-4B-Instruct)。 | HF 元数据语言仅 **en/zh**；ASR 评测覆盖方言，但不能视为 52 语种通用；时间戳主要是 ASR，音乐事件边界仍需验证。 | Apache-2.0。 | 官方仅 Transformers（trust_remote_code）/SGLang（定制分支）；**无官方 GGUF/ONNX/llama.cpp**。4B 全量 BF16 9.7GB 肯定超 8GB；未提供官方 4bit/8bit。 | 不适配本机 2.95GB；即使 Python 路径也需等官方量化或用 CPU/大内存。不是纯 Node 方案。 |
| **MOSS-Music-8B（Instruct/Thinking）**（2026-05） | 9.05B，BF16 16.9GiB；宣称歌词词/句时间戳、音乐 caption、调性/拍点/和弦、结构、曲风乐器情绪、长曲问答等；[HF 卡](https://huggingface.co/OpenMOSS-Team/MOSS-Music-8B-Thinking)。 | 元数据语言仅 en/zh；第三方 GGUF 有社区上传，但非官方、未验证。 | Apache-2.0。 | 官方 Python/SGLang；无官方 Node/ GGUF。 | 8B BF16 不可；非官方 Q4 仍约 5GB+编码器，超过可用显存；只能高配外部/CPU 实验。 |
| **Audio Flamingo 3 / 3-Chat**（2025-07） | 7B（AF-Whisper 统一编码器 + MLP + Qwen2.5-7B）；强调语音/音效/音乐推理，最多 10 分钟；[聊天卡](https://huggingface.co/nvidia/audio-flamingo-3-chat)。 | 卡片明写 **仅非商业研究用途**，language 仅 **en**；无 streaming TTS 模块。 | 自定义非商业许可。 | 无官方 GGUF/ONNX/llama.cpp；社区 GGUF（`henry1477/music-flamingo-gguf`）非官方，7B Q4+音频塔 >4GB。 | 商业/多语种都不符合；即使量化也不会在 3GB 内舒适运行。排除。 |
| **Kimi-Audio-7B / Step-Audio-2-mini / Qwen2-Audio-7B / SALMONN** | Kimi-Audio 7B（MIT，en/zh，音频理解+caption+ASR+生成，官方自定义框架），[卡](https://huggingface.co/moonshotai/Kimi-Audio-7B-Instruct)；Step-Audio-2-mini（Apache-2.0，en/zh，端到端语音理解/对话+TTS），[卡](https://huggingface.co/stepfun-ai/Step-Audio-2-mini)；Qwen2-Audio-7B-Instruct（Apache-2.0，8.4B，BF16 15.6GiB，audio-text），[卡](https://huggingface.co/Qwen/Qwen2-Audio-7B-Instruct)；SALMONN 为研究型 7B/13B 旧代。 | Kimi/Step/Audio 仅中英；Qwen2-Audio 以中英为主；SALMONN 非宽松商业许可（未发现可商用声明）。 | 见左；Qwen2-Audio 为 Apache-2.0。 | llama.cpp 官方文档明确列出 Qwen2-Audio/SeaLLM-Audio **因效果差没有预量化 GGUF**；Kimi/Step 无官方 GGUF；均需 Python/vLLM/自定义或社区导出。 | BF16 12–16GB；Q4 后仍 4–5GiB+，不符 2.95GB 空闲；多语言仅中英不满足“多国语言”。排除默认。 |
| **Qwen3.5-Omni**（2026-03/04） | 官方博客宣传原生全模态、音频/音视频 captioning、实时交互；本次检索未发现官方开放权重 HF 模型卡（HF 搜索只出现第三方/适配）；[官方博客](https://qwen.ai/blog?id=qwen3.5-omni)。 | 若仅 API/在线 demo，则不满足本地运行；多语种数字未在可核实开放卡上验证。 | 未核实开放权重许可。 | 不计入纯 Node 本地栈；标记为 **API-only / 开放权重状态待官方确认**。 |

### 4.2 量化档位与内存判断
- **不要按参数量直接算显存**：多模态模型还有音频/视觉编码器、mmproj、KV cache、CUDA 计算缓冲；`ggml-org` 大模型卡的 Q4_K_M 只量化语言主干，音频投影器通常仍是 Q8/f16（见 Qwen2.5-Omni、Voxtral、Gemma 4 文件清单）。
- **能舒适放进 2.95GB 空闲显存**：只有 LFM3-Omni-2B Q4_K_M + mmproj Q4_K_M（合计 1.33GiB）；Qwen3-ASR-0.6B Q8+mmproj（0.97GiB）更宽裕。
- **临界/需卸载或部分 offload**：Qwen2.5-Omni-3B（LLM Q4_K_M 2.0GiB 进 GPU + 音频 mmproj f16/Q8 放 CPU，总计 3.47GiB）；Voxtral-Mini-3B（3.04GiB）；Gemma 4 E2B（3.24GiB，且只做语音）。不能与 AST/CLAP/分离模型同时常驻，必须串行加载/释放。
- **8GB 总显存但桌面占用 5GB 时不可单进程独享**：任何“Q4≈5GB 的 7–8B 模型”在空闲 2.95GB 下都必须大量 CPU/磁盘换入，交互延迟不可接受。若退出桌面占用后能腾出 ~6.5GB，Qwen2.5-Omni-7B Q4（5.9GB 权重）或 8B 级模型才刚有讨论空间，仍需实测峰值；本机默认不假设能独占。
- **磁盘**：C 盘 25GiB 可用，D 盘仅 58MiB，所有 cache/模型/二进制必须显式导向 C 盘用户目录。建议预算：ONNX Runtime/Transformers.js 运行时 + AST/CLAP 模型（约 0.5–1GiB）、sherpa-onnx-node 基础包（数百 MB，含 ORT 本机库）、llama.cpp CUDA 运行时（可能 0.5–1.5GiB）、Qwen3-ASR-0.6B（~1GiB）、LFM3-Omni-2B（~1.3GiB）；合计约 4–6GiB，尚可。严禁同时安装 PyTorch CUDA（通常 3–5GiB+）及多份 BF16 权重；不要下载 Qwen3-Omni 30B、MOSS 8B、Audio Flamingo 3。

## 5. 纯 Node 落地矩阵（按任务）

| 任务 | 不装 Python 可落地？ | 推荐/备选 | 备注 |
|---|---|---|---|
| AudioSet 标签/事件 | **是（片段级）** | AST ONNX（BSD-3）默认；CED sherpa-node（GPL-3 仅可选）；YAMNet 第三方 ONNX 备选 | 没有原生时间戳；粗定位靠滑窗。`onnxruntime-node` Windows 用 DirectML/CPU，非 CUDA。 |
| 开放词表音效/音乐检索 | **是** | LAION-CLAP 现成 ONNX | 英文 prompt；多语种 query 在宿主翻译。CLAP2 无官方 ONNX。 |
| 音乐 embedding（MERT/MuQ） | **否（无官方导出）** | 若接受 NC：MERT/MuQ 仅 Python 官方，或社区 ONNX 研究验证 | 权重 NC；不建议默认。 |
| BPM/拍点/调性 | **是（有许可代价）** | Essentia.js WASM（AGPL-3.0，CPU）；Beat This! 社区 ONNX（MIT，自担验证）/自导出 | 纯 TypeScript 也可自写 DSP 做基础能量/onset，但精度不能与 Beat This 比。 |
| 曲风/乐器/情绪标签 | **是（降级）** | CLAP 零样本/检索 + 宿主 LLM 归纳；Essentia 现成模型是 CC BY-NC-SA，仅研究 | 不要默认集成 NC 模型。 |
| 和弦/结构/歌词精确对齐 | **否（无官方 Node 产物）** | 可选 Python worker（SongFormer/All-in-One/MOSS-Music）或云端 | 纯 Node 只能做粗略能量分段和语音 ASR。 |
| 源分离 | **是（第三方/有损）** | `@audio/neural-separate` ONNX（htdemucs 权重视商业条款，SCNet MIT 慢）；sherpa-onnx-node Spleeter/UVR（权重许可核验） | 均非官方 Demucs Node；要与 LLM 串行释放显存；CPU 会明显慢。 |
| 语音 ASR / 多语种翻译 | **是** | Qwen3-ASR 0.6B/1.7B 官方 GGUF + llama.cpp；Voxtral-Mini 3B（8 语种，临界内存）；Gemma 4 E2B（语音，临界） | Qwen3-ASR 0.6B 是纯 Node 默认最佳；QLoRA/强制对齐另说。 |
| 音乐/环境声 caption + QA | **有限** | LFM3-Omni-2B Q4（1.33GiB）通用问答；高质量需 Qwen3-Omni/MOSS/AF3，均不适配或不允许 | 对 LFM3 的音乐/音效质量没有一手基准，不要夸大。 |
| 通用 Audio LLM 进程内 vs 外部 runtime | **外部队列/子进程** | Node 管 `llama-server.exe`（CUDA）+ HTTP；或 `node-llama-cpp`（N-API，Windows CUDA 可选预编译） | 不引入 Python；避免在 Electron 主进程直接加载 CUDA 原生 addon；按需 spawn、超时/空闲 unload 释放显存。 |

**为什么不让音频 LLM 在 Node 主进程内跑**：llama.cpp 的音频输入依赖 `libmtmd`/mmproj，`llama-server` 已提供 OpenAI 兼容 `/chat/completions` 多模态入口；独立进程崩溃/显存不释放不会拖垮 DSH 宿主，便于守护、超时、重启与资源配额；也无需处理 Electron 原生 addon ABI/打包路径。`node-llama-cpp` 可做零 Python 的原生绑定备选，但本次未验证其高层 API 对 Qwen2.5-Omni/Gemma4/LFM3 音频附件的支持，先按“服务端 sidecar”设计最稳。

## 6. 许可证清单（决策相关）

| 组件/模型 | 许可 | 注意 |
|---|---|---|
| AST 原模型 / ONNX 转换 | BSD-3-Clause（HF 原卡）/ 继承 | 可商业，保留版权/许可文本；onnx-community 转换需自测输出一致性。 |
| CED | GPL-3.0 | 强 copyleft；权重也按 GPL 保守处理。 |
| YAMNet | Apache-2.0（TF Models） | 第三方 ONNX 需逐个看 provenance/许可。 |
| PANNs | 官方仓库无 LICENSE 文件 | 不默认采用；需联系作者。 |
| BEATs（unilm） | MIT | 权重来源 OneDrive，导出要自维护。 |
| LAION-CLAP / CLAP2 权重 | Apache-2.0 | 可商业；CLAP2 目前无官方 ONNX。 |
| MERT / MuQ 权重 | CC-BY-NC-4.0 | 非商业；代码可能是 MIT（MuQ）但权重 NC 为主。 |
| Essentia.js / Essentia 模型 | AGPL-3.0 / CC-BY-NC-SA-4.0 | 闭源商业需法务；MTG 有商业授权可能。 |
| Beat This! | MIT（代码+官方权重） | 训练数据部分版权/CC 限制，官方提示自行评估。 |
| SongFormer / All-in-One | CC-BY-4.0 / MIT 代码 | SongFormer 权重条款需另核；均 Python。 |
| Demucs | MIT（官方仓库/LICENSE） | `@audio/neural-separate` README 标 htdemucs 权重 research only，商业前核清权重文件；SCNet/Open-Unmix 为 MIT。 |
| Spleeter / UVR MDX-Net | 代码 MIT / 权重未明确 | UVR 权重有人咨询商业授权，默认不随商业插件分发。 |
| sherpa-onnx / sherpa-onnx-node | Apache-2.0 | CED 权重仍受 GPL 影响；Node 预编译 CPU。 |
| onnxruntime-node / transformers.js | MIT / Apache-2.0 | 运行时许可宽松；Windows 预编译只有 CPU/DirectML。 |
| Qwen2.5-Omni-3B / 7B / Qwen3-Omni | qwen-research / Apache-2.0 / Apache-2.0 | 3B 不能当 Apache 商用；7B 虽 Apache 但显存不合。 |
| Qwen3-ASR / ForcedAligner | Apache-2.0 | ASR 官方 GGUF；ForcedAligner 只有 Python/社区 ONNX。 |
| LFM3-Omni-2B | LFM Open License v1.0 | 年收入 <$10M 可商用；≥$10M 需单独许可；不是 OSI/Apache。 |
| Gemma 4 E2B/E4B | Apache-2.0 | 语音范围，别当音乐模型。 |
| Voxtral-Mini-3B-2507 | Apache-2.0 | 8 语种、语音导向。 |
| MOSS-Audio / MOSS-Music | Apache-2.0 | 权重开源宽松，但体积/运行时不友好，且主要 en/zh。 |
| Audio Flamingo 3 | 非商业研究许可 | 禁止商业默认集成。 |
| Kimi-Audio-7B | MIT（HF 卡） | 仅 en/zh，无官方 GGUF。 |
| Step-Audio-2-mini | Apache-2.0 | 仅 en/zh，无官方 GGUF。 |
| Qwen2-Audio-7B-Instruct | Apache-2.0 | llama.cpp 无预量化 GGUF（官方称效果差）。 |

## 7. 最小可行方案（分阶段）

### P0（本次就能按纯 Node 开工）
- **包**：`@huggingface/transformers` + `onnxruntime-node`（AST、CLAP）；`sherpa-onnx-node`（可选 CED/源分离）；`essentia.js`（若 AGPL 可接受）；`llama.cpp` 官方预编译 `llama-server.exe` 或 `node-llama-cpp`（Qwen3-ASR-0.6B；可选 LFM3-Omni-2B）。
- **默认音频栈**：AST ONNX int8/fp16（AudioSet 527 标签，粗时间窗）+ LAION-CLAP ONNX（开放词表检索/相似度；多语种查询在宿主翻译）；Qwen3-ASR-0.6B Q8 GGUF（多语种语音转写，按需常驻或与 LFM3 二选一）。运行时全部在 C 盘缓存。
- **可选增强（需用户显式开启）**：LFM3-Omni-2B Q4_K_M + mmproj Q4_K_M（1.33GiB）做自然语言音频问答/描述草稿，输出交宿主 LLM 二次校验；Voxtral-Mini/Qwen2.5-Omni-3B 需卸载默认模型/部分 CPU offload，不建议作为默认。
- **默认禁止/不下载**：任何 BF16 权重、MOSS-Audio/MOSS-Music、Audio Flamingo 3、Qwen3-Omni-30B、Qwen2.5-Omni-7B、MERT/MuQ 等 NC 模型、需要 Python 的结构/歌词对齐模型。

### P1（如果用户愿意做一次性导出/接受第三方导出，不装 Python runtime）
- 用 CI 机器一次性把 CLAP2-S/M 导出 ONNX（验证音频/文本塔数值、长音频任意长度）替换 LAION-CLAP；给 Beat This! 做官方权重 ONNX 导出与黄金样本回归，替代/补充 Essentia.js（同时消除 AGPL 依赖）。
- 若商业允许，购买 Essentia 商业授权或改用 SCNet/Open-Unmix 的 MIT 权重（通过 `@audio/neural-separate`）做源分离。
- 考虑外部高配 GPU/云端做 Qwen3-Omni-Captioner/MOSS-Music/MOSS-Audio 详细音乐分析；本机保持轻量检索+标签+语音。

### 原“允许 Python worker”情形的结论（供 lead 对照）
- 若未来放宽到 Python，uv 可装 Python 3.11/3.12 + CPU/CUDA PyTorch：Qwen3-ASR、Beat This!、Demucs（MIT 代码）、All-in-One/SongFormer、MOSS-Audio-4B（需 10GB 级显存/量化后才可能）、MERT/MuQ（NC）才进入可选。即便有 Python，8GB 总显存/3GB 空闲也无法舒适跑 8B BF16 或 Qwen3-Omni-30B；量化/卸载仍是硬约束。

## 8. 未核实 / 需实测（不要写进宣传）
1. 本文所有 GGUF/ONNX 体积来自 HF 文件列表；未测实际 VRAM 峰值、KV/cache/计算缓冲、DirectML vs CPU 延迟。**LFM3 1.33GiB 是否在 2.95GB 空闲显存中稳定加载仍需真机 smoke test**；各国产卡 `--mmproj-offload` 行为/显存节省也需测。
2. LFM3-Omni-2B 的音乐/环境声细粒度 caption 质量、是否输出可信时间戳、在 llama.cpp 当前稳定版的实际支持状态/PR 合并情况（官方卡写 llama.cpp，但本次只读 llama.cpp multimodal 文档未列 LFM3；GitHub API 403 未独立验证 PR 号）。
3. CLAP2 官方/可靠 ONNX 导出何时可用；`transformers.js` 是否原生支持 CLAP2 架构（CLAP2 卡称 OpenCLIP+Transformers 格式，但本次未找到官方 ONNX 或 JS 兼容声明）。
4. `@audio/neural-separate`（第三方）的 ONNX 导出与 PyTorch 数值一致性仅来自其 README 声明，未独立运行；htdemucs 权重商业许可（MIT 仓库 vs 包装 README “research only”）需法务/作者确认。sherpa UVR-MDX-NET-Voc_FT 权重许可同样未明确。
5. CED 转换权重（sherpa-onnx HF）是否被作者/维护者明确许可为 GPL-3.0；目前按原仓库 GPL 保守。
6. Qwen3-ASR 在歌唱/混响/背景音乐上的实际 WER、forced aligner 11 语种是否覆盖歌词对齐场景；社区 ONNX/GGUF 对 ForcedAligner 的数值一致性未验证。
7. MOSS-Audio-4B / MOSS-Music-8B 的 en/zh 外多语种能力、官方是否后续放出 4bit/GGUF/llama.cpp；截至 2026-12-22 没有官方纯 Node 产物。
8. MOSS 论文对竞品 Timestamp ASR 的比较、Audio Flamingo 3/MOSS 的音乐基准均为作者自报，不能等同独立复现；LFM3 卡片未给音乐/音效基准。
9. Qwen3.5-Omni 的开放权重状态只确认到官方博客/搜索结果，未在官方 Qwen HF 组织找到对应模型卡；若其离线权重后续公开需重新评估。
10. Windows 上 `node-llama-cpp` 的 `win-x64-cuda` 预编译与驱动 591.74/CUDA 13.1 的 ABI/版本兼容、包体积、Electron 打包路径未实测；优先用官方 `llama-server.exe` sidecar 并通过健康检查/显存释放测试。
