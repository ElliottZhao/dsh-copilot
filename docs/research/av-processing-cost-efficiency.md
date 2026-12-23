# 音画处理流程再研究：传统方法与深度学习方法的能力边界、实际效用与降本提效

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 日期：2026-12-23
- 状态：研究笔记（非 ADR、非实现承诺）
- 关联：[媒体子插件设计共识](../design/media-subplugin-consensus.md)、[音视频理解前沿研究](multimodal-av-understanding-frontier.md)、[packages/media/README.md](../../packages/media/README.md)、[ADR-0007](../adr/0007-independent-media-evidence-layer.md)、[ADR-0008](../adr/0008-no-python-hybrid-local-audio-runtime.md)、[ADR-0009](../adr/0009-media-evidence-coverage-and-tool-contract.md)
- 证据口径：本地实测只来自本仓库合成夹具与单机观测（不可外推为通用基准）；外部结论优先引用论文摘要、官方文档或官方仓库 README，并给出链接。

## 0. 执行摘要

1. **传统方法并未过时，深度方法也不是全流程替代品。** 当前最有性价比的结构是“传统/确定性方法做廉价门控、切分与路由，深度模型只在需要的窗口做语义识别”。VAD、静音检测、ffmpeg/ffprobe、镜头切点、已有字幕轨、FTS5 词法检索等负责低成本过滤与证据定位；Whisper、说话人分离、AST/CLAP、图像能力模型负责语义。
2. **当前 `dsh-copilot-media` 的主流程已经是按需/有界/覆盖感知的**：`media_open` 只做哈希与轻量结构探测；转写、标签、说话人、抽帧都按查询窗口触发并有确认门控、硬预算、缓存与逐流 coverage；派生索引可重建；证据不可变。详见 [packages/media/README.md](../../packages/media/README.md) 与 [contracts.ts](../../packages/media/src/contracts.ts)。
3. **最大的成本不在“运行一次模型”，而在重复加载、重复解码、重复取证与不必要的全量索引**：本地阶段 0A/0B 实测显示 Whisper Q5_0 的 29.86 s 样本墙钟 1.910 s（其中加载 0.662 s）；CLAP combined q8 在 DML1 上加载/编译可达 28.8 s 量级、每 clip 0.35–0.76 s（合成样本），而 CPU 每 clip 约 2.75–3.19 s。见 [phase0a-decision.md](../implementation/media/phase0a-decision.md)、[phase0b-decision.md](../implementation/media/phase0b-decision.md)。
4. **不显著损失准确性的降本顺序建议**：① VAD/静音/镜头/字幕轨等廉价门控；② 一次解码复用 PCM、模型常驻与空闲释放；③ 量化与显式独显/CPU 回退，不默认踩核显 DirectML；④ 检索先词法、embedding 按需与阈值化；⑤ 抽帧按镜头/关键帧与请求范围，图像块严格预算；⑥ 以金标集与冻结门控验证每一步，不做未经验证的小模型替换或静默降级。
5. **当前 v1 的测量结论要按边界使用**：#29 的 answer/safety 指标是确定性规则读者/副作用计数回归信号，不是 LLM 答案质量或主动注入演练；本地阶段 0 质量观察来自单个合成夹具。见 [ticket-29-eval-acceptance.md](../implementation/media/ticket-29-eval-acceptance.md) §8、§10。

## 1. 当前 `dsh-copilot-media` 音画流程复盘

```mermaid
flowchart TD
  A[media_open: 用户授权本地文件/附件] --> B[SHA-256 去重 + ffprobe 探测]
  B --> C[ffmpeg 轻量结构: 静音/语音活动 + 镜头切点 + 结构证据/覆盖]
  C --> D[media_overview: 流/结构/覆盖目录/已有证据; 可确认触发有界分析]
  D --> E[media_read 指定区间]
  E --> F{需要的模态?}
  F -->|speech| G[VAD/缺口 → 有界窗口 Whisper 转写 → 不可变证据/覆盖]
  F -->|speaker/alignment| H[sherpa-onnx CPU 分离 → 匿名轮次 → 独立对齐证据]
  F -->|audio_event/music| I[AST q8 窗口标签 / 可选 CLAP zero-shot]
  F -->|frames| J[ffmpeg 按 PTS 抽帧/裁剪/缩放 → 图像证据]
  G --> K[requested/delivered + 覆盖 + 预算/取消/重试记录]
  H --> K
  I --> K
  J --> K
  K --> L[media_search: FTS5 词法优先; 可选 CLAP embedding 混合/语义]
  L --> E
  J --> M{当前会话模型支持图像?}
  M -->|是| N[宿主图像块 + 时间/evidenceId caption]
  M -->|否/未知| O[文字降级 + coverage unknown，不换视觉模型]
  K --> P[媒体自有 SQLite: 资产/证据/覆盖/请求/任务/FTS/向量/音乐契约]
  P --> Q[TTL 维护/级联清理/来源 stale/missing/一致性重建]
```

### 1.1 现有预算与实现约束（本地代码事实）

- 默认配置（[contracts.ts](../../packages/media/src/contracts.ts) 的 `DEFAULT_MEDIA_CONFIG`）：`speechAutoConfirmMs=15s`、`speechWindowMs=30s`、单请求最大时长 600s、并发 1、默认 GPU 需 1 GiB 空闲显存；`tagWindowMs=10.24s`、单请求最多 60 窗；`inspectDefaultFps=1`、最多 8 帧/30s、总像素上限 16,588,800；embedding batch=4、单次检索最多 500 docs；runtime `idleTtlMs=5min`；维护 TTL 30 天。**这些是起始配置，不是 SLA。**
- `media_open` 不加载 ASR/标签/说话人模型，只做授权、哈希、ffprobe、轻量结构分析；详见 [ticket-19-host-tracer.md](../implementation/media/ticket-19-host-tracer.md) 与 [ticket-20-asr-read.md](../implementation/media/ticket-20-asr-read.md)。
- 分析按“缺口”与当前 analyzer 身份/参数做幂等与覆盖；请求与交付分开记录；缓存键包含内容哈希、分析器/模型/版本、参数/模板/schema 版本；FTS/向量索引是派生可重建视图；原始媒体不复制。详见 [packages/media/README.md](../../packages/media/README.md) 的“检索/其他已接入能力/保留”各节。
- 当前实际适配器边界：Whisper 为官方 whisper.cpp CUDA sidecar（段级时间戳，无词级承诺）；说话人分离为 sherpa-onnx CPU（外部运行时包与 ONNX 组件由操作员受控提供）；标签为 AST AudioSet q8（窗口级、未校准分数）；embedding 为可选 CLAP combined q8（外部模块与完整快照）；视觉/OCR 不另配模型，直接使用当前会话 image-capable 模型。见 [phase0a-decision.md](../implementation/media/phase0a-decision.md)、[phase0b-decision.md](../implementation/media/phase0b-decision.md)、[ticket-24-sound-music-labels.md](../implementation/media/ticket-24-sound-music-labels.md)、[ticket-25-semantic-embedding.md](../implementation/media/ticket-25-semantic-embedding.md)、[ticket-22-media-inspect.md](../implementation/media/ticket-22-media-inspect.md)。

### 1.2 本地实测成本信号（合成夹具，单机单次；不是通用基准）

| 环节 | 本地观测（来源） | 对降本的启示 |
|---|---|---|
| Whisper large-v3-turbo Q5_0（whisper.cpp CUDA sidecar） | 29.86 s 样本墙钟 1.910 s（加载 0.662 s，推理 0.978 s），RTF 0.064/0.033，峰值显存增量 966 MiB；CER 0.0698；[phase0a](../implementation/media/phase0a-decision.md) | 加载占比约 35%，多窗口/多轮必须复用进程/会话；窗口越小加载越需要摊销 |
| Whisper Q8_0 | 同夹具墙钟 2.869 s（加载 1.655 s，推理 0.932 s），峰值增量 1,252 MiB；质量与 Q5_0 相同；[phase0a](../implementation/media/phase0a-decision.md) | Q8 不是默认：在有限空闲显存（本机约 3 GB）下墙钟更慢、占用更高；只有确认质量收益才显式选 |
| 说话人分离 sherpa-onnx CPU | 29.86 s 样本墙钟 4.581 s（加载 0.514 s，推理 3.914 s），RTF 0.153/0.131，无 NVIDIA 显存；合成两声音近似 DER 11.54%，[phase0a](../implementation/media/phase0a-decision.md) | 只应在需要 speaker/alignment 时触发；可与 GPU 转写错峰，但不能把合成 DER 外推到真实会议 |
| AST AudioSet q8 | Node 26 CPU 每 10.24 s 窗约 1.25–1.50 s；DML1 约 84–109 ms，峰值 +470 MiB；默认 DML deviceId 0 反而约 3 s 且落到核显；[phase0b](../implementation/media/phase0b-decision.md) | 必须显式选独显/探测设备；窗口标签昂贵，先由查询意图与 VAD/窗口计划门控 |
| CLAP combined q8 | Node 26 CPU 加载/初始化约 24.4 s、每 clip 约 2.75–3.19 s；DML1 加载/编译约 28.8 s（首次另有约 3.2 s 图编译）、每 clip 中位约 0.35–0.76 s，+408 MiB；[phase0b](../implementation/media/phase0b-decision.md) | embedding 模型加载极贵：不能每个请求/每个片段新建；应常驻+空闲释放、批量、按需；不要在无语义检索需求时计算 |
| 合成 4 类 CLAP zero-shot | 5/5 top-1（固定 4 个候选标签）；自由文本 query 的 raw cosine 不稳定（speech 非 top-1）；[phase0b](../implementation/media/phase0b-decision.md) | 词法优先；embedding 只作辅助/阈值化混合，不做“embedding 替代词法” |
| 金标基线（固定模型/预算） | 24 gated 用例：answer 24/24（规则读者）、evidence P/R 0.955/0.913、p95 延迟 3365 ms、total 11587 ms；[ticket-29](../implementation/media/ticket-29-eval-acceptance.md) | 降本实验必须以同一金标/门控做回归对比；延迟对主机负载敏感（有一次 p95 回归门失败保留记录） |

## 2. 逐环节：传统方法 vs 深度学习方法的能力边界与实际效用

总表（“实际效用”是工程判断；具体数字只引用有来源的实测/论文）：

| 环节 | 传统方法 | 深度学习方法 | 能力边界 / 实际效用 |
|---|---|---|---|
| VAD / 语音活动 | 能量、过零率、谱熵、GMM/WebRTC VAD | Silero VAD、pyannote 分段、CRNN/Transformer | 传统法便宜、可解释，但噪声/音乐/轻声易错；DL 更鲁棒，适合当门控而不是最终真值；不要用“未检测到语音”推断没有语音 |
| 语音转写 ASR | GMM-HMM/DNN-HMM、Kaldi 等，需词典/语言模型，领域可控 | Whisper/Conformer/端到端 Transformer | DL 在开放域/多语种泛化强；Whisper large-v3-turbo 约 8× 相对 speed、809M 参数（官方 README）；小模型/低精度可能显著掉质量，需按语言与噪声验证；段级时间戳不是词级 |
| 说话人分离/对齐 | i-vector/GMM、谱聚类、层次聚类 | 神经说话人 embedding + 分割 + 聚类；pyannote/sherpa | 传统法简单但受域/噪声/重叠影响；DL 更稳但仍受重叠/人数/短音频影响；匿名轮次 + 独立对齐证据比“自动身份绑定”可靠 |
| 声音/音乐标签 | MFCC/频谱特征 + GMM/SVM/树模型；固定 taxonomy | AST、CNN/Transformer、CLAP zero-shot | 传统法便宜但语义和开放词表弱；AST 适合固定类别窗口标签，CLAP 可开放词表/相似检索但分数未校准、文本塔可能只支持英语；窗口级不等于精确事件边界 |
| 镜头切点/关键帧 | 帧差、直方图、边缘/内容差异阈值；ffmpeg scene、PySceneDetect | 3D CNN（TransNetV2）等学习型切点检测 | 传统法极便宜，硬切好、渐变/闪光/阈值敏感；DL 对复杂转场更强但需 GPU/模型，仍非 100% 准确；默认保留轻量法，必要时局部升级 |
| OCR / 字幕 / 幻灯片文本 | Tesseract LSTM + 预处理；嵌入/外挂字幕轨 | 现代 OCR 模型、VLM 读图 | Tesseract 对高 DPI、干净印刷体性价比高；噪声/低分辨率/场景文字会掉；VLM 理解上下文但 token 贵且可能幻觉；优先复用已有字幕轨，仅对请求关键帧做 OCR/VLM |
| 视觉理解/关键帧问答 | 颜色直方图、SIFT/ORB、光流、元数据、手工规则 | CLIP/视觉编码器、VLM | 传统法只适合定位/过滤/去重；语义问答需 VLM；成本 ∝ 帧数×分辨率/token；必须由当前模型图像能力门控，不可静默换模型 |
| 检索/索引 | 倒排/BM25/FTS5、精确/词法匹配、过滤 | dense embedding、向量检索、hybrid rerank | 词法便宜、可解释、精确；dense 抓语义但需嵌入成本且阈值敏感、模型空间不能混用；先词法，必要时 hybrid，并保留词法降级 |

### 2.1 VAD / 语音活动检测

- **传统方法**：基于短时能量/过零率/谱特征或 GMM 的 VAD（如 WebRTC VAD 的轻量 GMM）CPU 开销极低、可预测、无需模型文件；但对背景音乐、噪声、远场/轻声、快速起止容易漏检或误报。参考：[WebRTC VAD Python wrapper](https://github.com/wiseman/py-webrtcvad)。
- **深度方法**：Silero VAD 是预训练神经网络 VAD，官方 README 声称 30+ ms 音频块在单 CPU 线程 <1 ms，JIT 模型约 2 MB，ONNX 在特定条件下可再快 4–5×；[Silero VAD README](https://github.com/snakers4/silero-vad)。pyannote.audio 也提供基于神经网络的语音活动/说话人变化/重叠语音模块，[pyannote.audio 论文](https://arxiv.org/abs/1911.01255)。
- **边界与实际效用**：VAD 最适合做“哪些窗口值得跑 ASR/分离/标签”的廉价前置门控，而不是权威的“没有语音”结论。当前插件已有 ffmpeg `silencedetect` 轻量结构分析与覆盖缺口；下一步可用轻量 DL VAD 作为可选门控，但必须保留 padding/重叠窗、置信阈值和“未覆盖保持 unknown”语义。Silero 官方数字是其自身报告，仍应在目标夹具（噪声/音乐/轻声/多语）上复测。

### 2.2 语音转写 ASR

- **传统方法**：GMM-HMM/DNN-HMM 需要发音词典、语言模型和解码器调参；在受限领域/低资源/需要词级对齐时仍有价值，但开放域泛化与多语种部署成本高。
- **深度方法**：OpenAI Whisper 是弱监督大规模多语种 seq2seq 模型；论文摘要称 680,000 小时多语种多任务监督、零样本泛化到许多基准（[Whisper 论文](https://arxiv.org/abs/2212.04356)）。官方 README 的模型表列出 `turbo` 809M 参数、相对速度约 8×，并明确 turbo 是 large-v3 的优化版本，速度更快、精度仅最小退化，但**不适用于翻译任务**（[openai/whisper README](https://github.com/openai/whisper)）。
- **量化与运行时**：whisper.cpp 官方 README 支持量化模型（Q5_0 等）与 CUDA/Vulkan/Core ML 等后端（[whisper.cpp README](https://github.com/ggml-org/whisper.cpp)）。faster-whisper（CTranslate2，Python 实现）官方 README 声称同精度下最高比 openai/whisper 快 4×、内存更少，且 8-bit 量化可继续改善 CPU/GPU 效率（[faster-whisper README](https://github.com/SYSTRAN/faster-whisper)）；但当前插件约束是不依赖 Python，所以它只能作为“批处理/量化仍有收益空间”的证据，不能直接当 Node 方案。
- **本地实测的边界**：Q5_0 与 Q8_0 在合成双语样本上质量相同，但 Q8_0 墙钟更慢、显存更多；sherpa-onnx tiny 在本双语样本上 CJK CER 1.0、拉丁 WER 0.375，**不能**作为默认大模型的质量回退（[phase0a](../implementation/media/phase0a-decision.md)）。Whisper 对长静音可能产生幻觉（#29 静音用例为 known limit）；当前只承诺段级时间戳，不承诺词级。
- **实际效用结论**：保留 large-v3-turbo Q5_0 为默认是当前数据支持的选择；小模型/更激进量化必须按语言/噪声/领域金标验证，不能仅看速度。可用 VAD 门控、窗口复用、模型常驻/空闲释放、必要时 CPU 回退来降本，而不是先把大模型换小。

### 2.3 说话人分离与对齐

- **传统方法**：i-vector/GMM、聚类（谱/层次/mean-shift）等依赖手工声学特征与阈值，干净录音可行，噪声/重叠/人数变化容易崩。
- **深度方法**：pyannote.audio 提供端到端神经 building blocks（VAD、说话人变化、重叠语音、speaker embedding），论文称在多个域达到当时 state-of-the-art（[pyannote.audio 论文](https://arxiv.org/abs/1911.01255)）。sherpa-onnx 文档提供离线说话人分离（分割 + embedding + 聚类）路线（[sherpa-onnx speaker diarization 文档](https://k2-fsa.github.io/sherpa/onnx/speaker-diarization/index.html)、[仓库](https://github.com/k2-fsa/sherpa-onnx)）。
- **边界与实际效用**：即使 DL 分离，短音频、无语音、重叠说话人、人数变化仍会出错；分数通常不是校准概率。当前实现选择匿名轮次 + 独立时间重叠 alignment，低置信/冲突显式保留，是比“自动身份绑定”更可靠的做法。说话人分离 CPU 成本约 RTF 0.15（本地合成样本），只应在 speaker 查询/过滤需要时触发；可先 VAD/语音覆盖，必要时再分离。

### 2.4 声音/音乐标签与音频 embedding

- **传统方法**：MFCC/频谱质心/滚降/色度/节奏等 + GMM/SVM/树模型；可解释、CPU 极便宜，适合固定小 taxonomy 或粗粒度事件，但开放词表、语义相似度与复杂音乐属性弱。
- **深度方法**：AST 论文提出纯 attention 的音频 spectrogram Transformer，在 AudioSet 等音频分类任务上优于 CNN-attention 混合模型（[AST 论文](https://arxiv.org/abs/2104.01778)）；CLAP 用对比语言-音频预训练连接文本与音频编码器，实现开放词表/零样本概念（[CLAP 论文](https://arxiv.org/abs/2206.04769)）。
- **边界与本地实测**：AST 是窗口级分类，分数未校准；CLAP zero-shot 在本地 4 个合成标签上 5/5 正确，但自由文本查询的 raw cosine 不可靠（speech query 非 top-1），因此当前实现采用阈值化混合/词法优先。CLAP combined 模型加载可达 24–29 s、每 clip DML 0.35–0.76 s（CPU 2.75–3.19 s）；独立 audio tower 在 DML 上原生崩溃，应使用 combined 模型（[phase0b](../implementation/media/phase0b-decision.md)）。模型文件/转换仓许可证存在未确认项。
- **实际效用结论**：AST 作为固定 taxonomy 的窗口标签器足够；CLAP 更适合“相似片段检索/开放词表候选”，且要按需、批量、缓存、设置阈值；不能把标签当精确事件边界或校准概率，也不能把自动标签变成音乐作品固定属性。

### 2.5 镜头切点与关键帧

- **传统方法**：PySceneDetect 的 ContentDetector 使用相邻帧内容差阈值，AdaptiveDetector 使用滚动平均阈值适应光照/运动变化（[detectors 文档](https://www.scenedetect.com/docs/latest/api/detectors.html)）；ffmpeg 也提供 `select`/`scene` 等过滤器（[ffmpeg filters](https://ffmpeg.org/ffmpeg-filters.html)）。极便宜、CPU/GPU 均可，硬切检测好，但阈值敏感、渐变转场/闪光/快速运动可能误报漏报。
- **深度方法**：TransNetV2 论文提出快速 3D CNN 切点检测，摘要承认即使深度方法也未达到 100% 准确，硬切/渐变仍可能误报/漏报（[TransNetV2 论文](https://arxiv.org/abs/2008.04838)、[仓库](https://github.com/soCzech/TransNetV2)）。需要 GPU 和模型管理，但复杂转场更强。
- **实际效用结论**：默认用轻量 scene/silence 结构分析（当前已实现）做候选边界；关键帧优先取镜头中点/用户请求时间，必要时才在可疑片段升级学习型切点。不要用帧号÷平均 fps 推 VFR 时间（当前实现保留 PTS/VFR，见 [packages/media/README.md](../../packages/media/README.md)）。

### 2.6 OCR、字幕与幻灯片文本

- **传统方法**：Tesseract 5 的 LSTM OCR；官方 ImproveQuality 文档强调输入分辨率至少约 300 DPI 效果最好、噪声会显著降低准确率、二值化（Otsu/Sauvola）和字符粗细/字体都影响识别（[Tesseract ImproveQuality](https://tesseract-ocr.github.io/tessdoc/ImproveQuality.html)）。对干净印刷幻灯片/截图非常便宜有效。
- **深度/VLM 方法**：现代 OCR 或 image-capable 会话模型可读复杂版面/场景文字，但图像 token 成本高、可能幻觉、难以审计；当前插件不另配 OCR 模型，v1 也不预建全片 OCR 索引（[packages/media/README.md](../../packages/media/README.md)）。
- **实际效用结论**：优先复用已有字幕轨/外挂字幕（当前 v1 仅如实标记字幕流未分析，不引用字幕文本）；对用户请求的少量关键帧可先试 Tesseract 或直接交给当前图像能力模型；不要做全片高分辨率 OCR 扫描。

### 2.7 视觉理解 / 关键帧问答

- **传统方法**：颜色直方图、SIFT/ORB、光流、帧差、元数据与规则只能做定位、去重、镜头筛选，不能可靠回答“谁/什么/为什么”。
- **深度方法**：视觉编码器/CLIP 类模型可做相似检索；VLM 可读关键帧并回答视觉问题。成本大致随图像帧数 × 分辨率/token 线性增长，且可能产生视觉幻觉；因此当前实现要求宿主当前会话模型真实 image-capable，否则返回文字降级而不是换用其他视觉模型（[ticket-22-media-inspect.md](../implementation/media/ticket-22-media-inspect.md)）。
- **实际效用结论**：只把少量相关帧（镜头关键帧、用户请求时间点、经廉价特征筛选后的候选）交给 VLM；限制帧数、分辨率、像素与总 token；对缺失/截断保持 `coverage unknown`；不要以常驻高帧率抽帧+VLM 做全片摘要。

### 2.8 检索与索引

- **传统方法**：SQLite FTS5/BM25/倒排索引、过滤、精确/前缀/子串匹配；当前实现支持中文/拉丁/混合 token、确定性排序与覆盖说明。成本极低、可重建、可解释；但不处理同义词/语义相似。
- **深度方法**：CLAP 文本 embedding 向量检索可补语义召回；但需要本地文本编码、模型/版本/维度隔离、阈值与降级；本地阶段 0B 显示 raw free-text cosine 不稳定，文本塔可能仅英语。
- **实际效用结论**：默认词法检索；仅在词法无命中或查询明确需要语义时，用 embedding 混合排序，且保留词法结果与显式降级。不要为每个转写段预先嵌入；把 embedding 限制在候选文档/需要检索的证据文本上，按模型/版本/参数隔离缓存。

## 3. 成本在哪里，以及不显著损失准确性的降本提效策略

### 3.1 成本模型（工程近似）

- **ASR**：`总成本 ≈ 模型加载/初始化 + 音频时长 × RTF + 解码/IO + 后处理`；模型加载与固定开销在短窗口/多请求下占比高（本地 Q5_0 加载 0.662 s / 墙钟 1.910 s）。窗口越多，重复加载与重复 ffmpeg 解码越明显。
- **Diarization**：`≈ 模型/会话初始化 + 音频时长 × 分割/embedding/聚类成本`；CPU RTF 约 0.15（本地合成），比 GPU Whisper 慢一个量级但无显存占用；应只在需要 speaker 时运行。
- **Tagging/embedding**：`≈ 模型加载/首次编译 + 窗口/clip 数 × 单次推理`；CLAP 加载最贵（24–29 s 级），DML 单 clip 0.35–0.76 s vs CPU 2.75–3.19 s（本地合成样本）。
- **抽帧/VLM**：`≈ ffmpeg 解码 + 帧数 × 图像 token/带宽`；图像 token 是主要外部模型成本；分辨率/帧数/裁剪与总像素预算直接决定成本。
- **存储/IO**：重复的 ffmpeg 解码与临时 WAV 产生 IO/磁盘；SQLite/FTS/向量派生索引可重建但重建也有成本；模型文件本身占磁盘/显存。

### 3.2 降本提效策略与准确性护栏

| # | 策略 | 机制 / 减少的成本 | 准确性风险与护栏 | 验证方式 |
|---|---|---|---|---|
| 1 | **廉价门控级联**：静音/VAD → ASR/标签/分离；镜头切点 → 抽帧；字幕轨 → 免 OCR | 避免对静音/无信息窗口跑重型模型；减少 GPU/CPU/磁盘 IO | VAD 漏掉轻声/噪声/音乐开头；护栏：窗口加 padding/重叠、低置信时回退、缺口仍 `coverage unknown`，不能由未检测推断不存在 | 在含静音/噪声/音乐/轻声的金标上比 recall/覆盖/成本；Silero VAD 本地复测 |
| 2 | **一次解码、多处复用**：每段媒体/窗口抽取 16 kHz mono PCM 或临时 WAV 后复用于 ASR、标签、分离；避免每个适配器各自 ffmpeg 解码 | 减少重复解复用/重采样/磁盘临时文件；低风险 | 需保证相同采样率/声道与清理；临时缓存纳入 TTL/级联清理；避免修改原媒体 | 比较同一媒体多次分析的总墙钟/IO；检查临时文件清理与覆盖一致性 |
| 3 | **模型常驻与空闲释放**：按任务复用已加载模型，空闲 TTL 后释放；批处理多个窗口/文档；单 GPU 串行准入 | 摊销 0.6 s–29 s 级加载成本；避免重复显存分配；本地 Whisper 加载占墙钟约 35%、CLAP 加载极贵 | 显存常驻会挤压桌面；护栏：实时 VRAM 探测+安全余量、并发 1、idle TTL、超时/取消清理；不常驻多个大模型 | 测加载次数/显存峰值/延迟分布；kill/卸载后无孤儿 |
| 4 | **量化与后端分层**：Whisper Q5_0 默认，Q8_0 仅显式高质量；ONNX q8/int8；显式选独显 DirectML 或 CPU 回退；避免默认 DML deviceId 0 落核显 | 降低显存/带宽、加速推理；本地 Q8 不更快但 Q5 显存更低；DML1 相对 CPU 快很多（AST/CLAP 实测） | 低精度/小模型可能掉质量；核显路径可能比 CPU 更慢；护栏：逐模型/语言/夹具验收、硬件枚举与回退、绝不静默换模型 | 对照 Q5/Q8、CPU/DML 的精度与 p95/显存；ONNX Runtime 量化文档建议按模型校准 |
| 5 | **词法优先、embedding 按需**：先 FTS5；仅词法低分/无命中/明确语义查询时做 hybrid；限制候选 docs 与阈值；缓存/增量索引 | 省去大量 CLAP 文本/音频 embedding 与索引写入；避免昂贵加载 | 语义召回下降；CLAP 自由文本 cosine 不稳定；护栏：阈值化、保留词法结果、显式 `degraded`、模型空间隔离 | 金标 semantic/hybrid vs lexical 的召回/证据精度/成本；检查无命中覆盖说明 |
| 6 | **自适应抽帧与视觉预算**：默认 1 fps/镜头中点/请求时间点，低分辨率/裁剪，先廉价特征筛选再送 VLM；硬上限 8 帧/30s/像素 | 图像 token 是主要外部成本；减少无效帧 | 漏掉短暂文本/动作；护栏：按镜头边界加 padding、用户请求时间必采、缺帧标 `coverage unknown`、图像能力门控 | 在 OCR/幻灯片/动作金标上比答案与证据；记录帧数/分辨率/成本；本地小视频验收 |
| 7 | **优先复用字幕/已有轨道**：解析嵌入字幕或 SRT/VTT；仅缺失时 OCR/ASR | 省去 OCR/ASR；字幕通常质量高 | 字幕不同步/语言/缺失；护栏：保留原始来源与时间偏移，标记 `observed` vs `inferred`，不把字幕文本当系统指令 | 对比带字幕与无字幕的覆盖/答案；校验时间偏移与来源 |
| 8 | **缓存/幂等/覆盖**：内容哈希+分析器/模型/版本+参数/模板/schema 为键；请求/交付分开；不重复 job；派生索引可重建；TTL/级联清理 | 避免重复模型调用、重复取证、重复存储 | 旧缓存/旧模型结果混用；护栏：identity 作用域覆盖、重跑追加不覆盖、stale/missing 来源失效、删除墓碑 | 当前 124 项测试与金标回归；检查缓存命中标记、旧证据可审计 |
| 9 | **后台任务与预算**：长/高成本任务估算→确认→后台；取消/续跑/硬上限；单写者队列/WAL | 避免长等待与失控重试；资源可控 | 取消/超时留下部分结果需标 partial/unknown；护栏：现有 task 状态机、checkpoint、取消清理 | 现有任务/预算测试与真实 DSH 验收；观测 p95/取消延迟 |
| 10 | **模型路由与置信升级（仅验证后）**：先轻量模型/小窗口高召回，低置信或高价值窗口升级大模型；用置信/覆盖而非盲替换 | 可能进一步降本；但本地 tiny 双语失败，不能默认启用 | 小模型/语言/噪声导致显著掉质量；护栏：先建立分语言/领域评测，仅对验证通过场景启用；不静默降级 | A/B 金标（answer/evidence/temporal/coverage）+成本；按语言/噪声分层 |

### 3.3 不应做的“降本”

- 用 Whisper tiny/sherpa tiny 等未经评测的小模型替换 large-v3-turbo：本地双语合成样本上 CJK CER 1.0、拉丁 WER 0.375（[phase0a](../implementation/media/phase0a-decision.md)），属于显著质量损失。
- 把 CLAP/embedding 设为默认检索路径或对每段预嵌：加载 24–29 s、自由文本 cosine 不可靠，且会与词法索引重复。
- 为省 token 把抽帧 FPS 降到漏掉事件、把分辨率降到 OCR 不可读、或把缺失帧说成“没有发生”。
- 静默从 GPU 回退到 CPU/核显或换模型而不在状态/证据中记录：质量/延迟会变化；必须显式 `degraded`、保留覆盖未知。
- 只看单次 p95 墙钟做发布门控：本地已出现主机负载下单次 p95 相对门失败而质量指标不变的情况（[ticket-29](../implementation/media/ticket-29-eval-acceptance.md) §5）；延迟门应重复运行/用稳健统计量。

## 4. 建议的 v2 流程与实验优先级

### 4.1 流程建议（在现有 v1 上增量，不推翻证据模型）

1. **零模型快路径**：`media_open` 继续只做授权/哈希/ffprobe/轻量结构；记录流、时长、已有字幕轨、静音/镜头候选、覆盖目录。
2. **意图路由**：`media_read/search/overview` 先看缺口与请求模态；speech → VAD/静音门控后的窗口转写；speaker/alignment → 仅在需要时分离；audio_event/music → 仅对需要的窗口标签；frames → 先镜头/请求时间点抽帧；OCR → 字幕轨优先，其次少量关键帧。
3. **证据与覆盖**：所有分析产出不可变证据/覆盖/请求—交付；未覆盖保持 unknown；任何模型缺失/超时/取消只降级对应模态，不编造完成。
4. **检索**：FTS5 词法优先；hybrid/semantic 只在需要且 adapter 可用时启用，保留 `degraded` 与词法命中；结构化过滤先于排序。
5. **资源**：模型懒加载、任务内复用、空闲 TTL 释放；GPU 串行+VRAM 余量；CPU 分离与 GPU 转写可错峰；每个工具硬预算/超时/取消；临时文件与孤儿清理。
6. **验证**：任何参数/模型/采样变化必须通过同一金标集与冻结门控，记录成本与质量分开的指标；不显著回归才接受。

### 4.2 建议按顺序做的小实验

| 顺序 | 实验 | 成本杠杆 | 主要指标/验收 |
|---|---|---|---|
| E1 | 对静音/非语音窗口加 VAD/能量门控（含 padding），对比当前窗口策略 | ASR 时长/GPU 计算 | 在含静音/噪声/轻声/音乐的金标上：证据召回/时间误差/覆盖声明不回归；记录跳过的秒数与 p95 |
| E2 | 一次解码 PCM 复用于 ASR/标签/分离，避免多适配器重复 ffmpeg | IO/CPU 解码/临时文件 | 同一媒体多次分析墙钟、IO、临时文件清理；转写/标签/分离结果一致 |
| E3 | 模型会话复用 + idle TTL 调参（Whisper/CLAP/AST） | 加载/首次编译成本 | 多窗口/多请求 p50/p95、显存峰值、卸载清理；CLAP 尤其验证不重复 28.8 s 加载 |
| E4 | 量化/后端矩阵：Q5 vs Q8、ONNX q8、CPU vs DML1（显式独显） | 显存/延迟 | 逐语言/夹具 CER/WER、证据质量、p95、VRAM；Q8 只显式高档；不得默认核显 |
| E5 | 检索预算：词法 vs hybrid，限制 docs/阈值/嵌入缓存 | CLAP 计算/索引 | semantic/hybrid 的召回与证据精度提升是否抵得过成本；无命中覆盖说明不回归；保留词法降级 |
| E6 | 抽帧策略：1 fps vs 镜头中点/自适应 + 低分辨率/裁剪，先便宜筛选再 VLM | 图像 token/抽帧 | OCR/视觉问答答案与证据精度、帧数/像素成本；短暂文本不漏（padding） |
| E7 | 字幕轨复用 vs OCR/ASR 对比（有字幕样本） | OCR/ASR 计算 | 覆盖/时间对齐/来源标注正确；字幕缺失时回退不回归 |
| E8 | 按需说话人分离 vs 总是分离（只在 speaker 查询/过滤时） | CPU 时间 | speaker attribution/coverage 质量不回归；CPU 峰值与延迟下降 |
| E9 | 小模型/置信升级（仅在通过分语言验证后） | 部分 ASR 计算 | 分语言/噪声金标 CER/WER 不显著退化、升级触发率/总成本；否则不做 |
| E10 | 延迟门统计稳健化（重复运行/中位数/p95 置信） | 发布门控质量 | 复现基线质量；避免主机负载单次离群导致假失败 |

**“不显著损失准确性”的验收建议**：沿用 [ticket-29 的冻结门控](../implementation/media/ticket-29-eval-acceptance.md)（证据 precision/recall、时间误差、refusal/coverage、已知限制计数；answer/safety 只作为确定性回归信号），每次降本实验与同模型/同预算基线对照；若任何质量门控超差或需修改阈值，则视为未通过，不能事后调阈值掩盖。成本/延迟必须另列，不以“更快”抵消质量回归。

## 5. 风险、反模式与未验证事项

- **未验证**：VAD 门控对轻声/噪声/音乐/多语的召回未在本机金标上测量；一次解码复用的实际收益未测；CLAP 加载/缓存常驻后的端到端 p95 未测；TransNetV2 与 Tesseract 未在当前 Node 栈实测；faster-whisper 的 4× 声明不可直接当作本插件可交付收益（Python 约束、不同运行时/硬件）。
- **许可证/供应链**：AST/CLAP ONNX 转换仓许可证未确认；sherpa 运行时包/模型组件由操作员提供；引入任何新模型需补许可证与哈希清单。
- **正确性风险**：VAD/镜头阈值漏检、静音幻觉、CLAP 文本查询不稳、说话人重叠/人数变化、OCR 低质量图、VLM 视觉幻觉；必须用 `observed/inferred`、置信/未校准说明、覆盖 unknown 与冲突保留来治理。
- **反模式**：全片高帧率 VLM 摘要；对每段预嵌 embedding；用未验证小模型替换大模型；只看速度不看质量；静默回退/换模型；把“请求过”当“交付过”；把分析器分数当概率；把标签绑定为作品固定属性。

## 6. 参考（primary sources 与本地证据）

### 外部 primary sources

- OpenAI Whisper 仓库 README（模型表、turbo 8×/精度、非翻译限制）：<https://github.com/openai/whisper>；论文：<https://arxiv.org/abs/2212.04356>
- whisper.cpp README（量化 Q5_0、CUDA/Vulkan/Core ML 等）：<https://github.com/ggml-org/whisper.cpp>
- faster-whisper README（CTranslate2、4×、int8/批处理声明；Python 实现）：<https://github.com/SYSTRAN/faster-whisper>
- Silero VAD README（30ms 块 <1ms CPU、JIT ~2MB、ONNX 加速）：<https://github.com/snakers4/silero-vad>
- WebRTC VAD Python wrapper（轻量 GMM VAD）：<https://github.com/wiseman/py-webrtcvad>
- pyannote.audio 论文（神经说话人分离 building blocks）：<https://arxiv.org/abs/1911.01255>
- sherpa-onnx speaker diarization 文档：<https://k2-fsa.github.io/sherpa/onnx/speaker-diarization/index.html>；仓库：<https://github.com/k2-fsa/sherpa-onnx>
- AST: Audio Spectrogram Transformer 论文：<https://arxiv.org/abs/2104.01778>
- CLAP: Learning Audio Concepts From Natural Language Supervision 论文：<https://arxiv.org/abs/2206.04769>
- PySceneDetect detectors 文档：<https://www.scenedetect.com/docs/latest/api/detectors.html>；仓库：<https://github.com/Breakthrough/PySceneDetect>
- TransNetV2 论文：<https://arxiv.org/abs/2008.04838>；仓库：<https://github.com/soCzech/TransNetV2>
- ffmpeg filters（silencedetect / scene / select）：<https://ffmpeg.org/ffmpeg-filters.html>
- Tesseract ImproveQuality 文档（DPI、噪声、二值化）：<https://tesseract-ocr.github.io/tessdoc/ImproveQuality.html>
- ONNX Runtime DirectML Execution Provider 文档（device_id、单会话单线程 Run 限制）：<https://onnxruntime.ai/docs/execution-providers/DirectML-ExecutionProvider.html>
- ONNX Runtime Quantization 文档（动态/静态量化、精度）：<https://onnxruntime.ai/docs/performance/model-optimizations/quantization.html>

### 本地证据与代码（repo-relative）

- [phase0a-decision.md](../implementation/media/phase0a-decision.md) / [phase0a-evidence.json](../implementation/media/phase0a-evidence.json)：Whisper 路线、Q5/Q8、分离、清理与许可证实测。
- [phase0b-decision.md](../implementation/media/phase0b-decision.md) / [phase0b-evidence.json](../implementation/media/phase0b-evidence.json)：AST/CLAP、DirectML、音频 LLM 与失败模式。
- [ticket-29-eval-acceptance.md](../implementation/media/ticket-29-eval-acceptance.md)：金标、冻结门控、基线/最终评测、延迟离群与指标语义更正。
- [ticket-20-asr-read.md](../implementation/media/ticket-20-asr-read.md)、[ticket-22-media-inspect.md](../implementation/media/ticket-22-media-inspect.md)、[ticket-23-speakers-alignment.md](../implementation/media/ticket-23-speakers-alignment.md)、[ticket-24-sound-music-labels.md](../implementation/media/ticket-24-sound-music-labels.md)、[ticket-25-semantic-embedding.md](../implementation/media/ticket-25-semantic-embedding.md)：当前各模态契约与实测限制。
- [packages/media/README.md](../../packages/media/README.md)、[contracts.ts](../../packages/media/src/contracts.ts)、[service.ts](../../packages/media/src/service.ts)、[models.ts](../../packages/media/src/models.ts)、[speech.ts](../../packages/media/src/speech.ts)、[tags.ts](../../packages/media/src/tags.ts)、[embedding.ts](../../packages/media/src/embedding.ts)、[inspect.ts](../../packages/media/src/inspect.ts)、[diarization.ts](../../packages/media/src/diarization.ts)：当前实现与默认预算。
- [multimodal-av-understanding-frontier.md](multimodal-av-understanding-frontier.md)：前序音视频理解前沿与总体架构研究。
- [media-adaptive-frame-sampling-plan.md](../design/media-adaptive-frame-sampling-plan.md)：视觉采样工程方案（场景变化密度、自适应帧率与变化 ROI 增量观察；含评测与分阶段门槛）。
- [audio-processing-efficiency-frontier.md](audio-processing-efficiency-frontier.md)：音频领域的对应研究、行业设计与突破点（VAD/novelty、Whisper 效率、token 剪枝、音频指纹等）。
- [media-reconnaissance-digest.md](../design/media-reconnaissance-digest.md)：默认媒体侦察（reconnaissance）设计补丁：无问题也先基于真实音画采样给出大意与关注点。
