# 音频处理成本效率前沿：视觉自适应采样对应的音频研究、行业设计与突破点

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 日期：2026-12-23
- 状态：研究笔记（非实现承诺）
- 关联：[音画处理成本效率研究](av-processing-cost-efficiency.md)、[视觉采样工程方案](../design/media-adaptive-frame-sampling-plan.md)、[媒体子插件设计共识](../design/media-subplugin-consensus.md)、[ADR-0007](../adr/0007-independent-media-evidence-layer.md)、[ADR-0008](../adr/0008-no-python-hybrid-local-audio-runtime.md)、[ADR-0009](../adr/0009-media-evidence-coverage-and-tool-contract.md)
- 证据口径：外部论文/官方文档给出链接；本地数字只来自本仓库阶段 0A/0B 与 #29 的合成夹具/单机观测，不可外推。

## 0. 结论：有，但音频的“变化密度/ROI”不是像素概念

音频有非常强的对应研究，但**不能照搬视觉的像素级 ROI**：

1. **最直接的对应是“时间轴上的信息变化/事件密度”**：VAD、静音、spectral flux/onset、自相似矩阵 novelty、说话人变化、音乐/事件边界都可以作为廉价结构信号，用来决定哪些时间窗值得做 ASR/说话人分离/标签、窗口多长、是否重叠、是否需要第二遍。
2. **音频也有“增量/状态复用”**：Whisper-Streaming 的 LocalAgreement 只提交连续结果一致的词；Streaming Sortformer 用 speaker cache 维护跨块的说话人状态；音频指纹用于近重复识别/缓存复用。这些为“不变部分沿用旧结论、只对新变化取证”提供了现成设计依据。
3. **音频 token 压缩/剪枝已很成熟，但大多是模型内部**：FastAV、Segmentwise Pruning、OmniZip 等证明音频/音视频 token 可以大幅压缩而保持性能，但当前 `dsh-copilot-media` v1 不运行音频 LLM（阶段 0B 已判 NO-GO），插件也无法改宿主/Whisper 内部 token。因此它们属于**未来可选本地音频 LLM 的突破点**，不是 v1 可直接兑现的降本。
4. **对当前插件最值得做的突破点排序**：
   - **A. 音频变化密度（VAD + spectral flux/onset + 可选 novelty/说话人变化）作为独立采样臂**，驱动有界 ASR/标签窗口的疏密与重叠；先做实验，不默认改变 30s 窗口/上下文。
   - **B. 一次解码 PCM 复用 + 模型常驻/空闲释放 + 缓存/去重**：直接砍掉重复 ffmpeg 解码与 CLAP 24–29 s 级加载摊销；风险低。
   - **C. 置信/不确定性驱动的第二遍升级**：第一遍只覆盖全部必要窗口，低置信/高价值窗口再调用更强分析；必须用金标验证，不能因本地 tiny 双语失败就默认小模型替换。
   - **D. 音频指纹/块级哈希做重复与增量复用**：近重复媒体/追加录音只分析变化块；先验证指纹稳定性与证据不可变边界。
   - **E. 查询引导时频交互与音频引导视觉预算**：QSTar、OmniZip 提供研究依据；可作为下一阶段（或本地音频 LLM 若启用时）的探索方向，非 v1 必做。

## 1. 当前 `dsh-copilot-media` 音频流程与成本信号

```mermaid
flowchart LR
  A[media_open 轻量探测] --> B[结构: 静音/语音活动]
  B --> C[media_read/overview 缺口]
  C -->|speech| D[Whisper 窗口: 30s 默认, 15s 自动确认]
  C -->|speaker| E[sherpa-onnx CPU 分离 → 匿名轮次/对齐]
  C -->|audio_event/music| F[AST q8 10.24s 窗; 可选 CLAP zero-shot]
  D --> G[不可变证据 + 覆盖 + requested/delivered]
  E --> G
  F --> G
  G --> H[FTS5 词法优先; 可选 CLAP embedding hybrid]
  H --> I[TTL/级联清理; 维护/一致性]
```

本地实测（合成夹具/单机，见 [phase0a-decision.md](../implementation/media/phase0a-decision.md)、[phase0b-decision.md](../implementation/media/phase0b-decision.md)）：

- Whisper Q5_0 29.86s 样本：墙钟 1.910s（加载 0.662s，推理 0.978s），RTF 0.064/0.033，峰值显存增量 966 MiB；Q8_0 墙钟 2.869s、显存 1,252 MiB，质量相同；
- 说话人分离 CPU：墙钟 4.581s（加载 0.514s，推理 3.914s），RTF 0.153/0.131；合成样本近似 DER 11.54%；
- AST q8：CPU 1.25–1.50s/10.24s 窗；DML1 84–109ms，+470 MiB；默认 DML deviceId 0 反而 ~3s（落核显）；
- CLAP combined q8：加载/编译约 24.4s CPU / 28.8s DML1，每 clip CPU 2.75–3.19s、DML1 0.35–0.76s（+408 MiB）；自由文本 cosine 不稳定；
- 当前配置（[contracts.ts](../../packages/media/src/contracts.ts)）：`speechAutoConfirmMs=15s`、`speechWindowMs=30s`、`speechMaxDurationMsPerRequest=600s`、`speechMaxConcurrency=1`、`tagWindowMs=10240`、`tagMaxWindowsPerRequest=60`、`embeddingBatchSize=4`、`embeddingMaxDocsPerSearch=500`、`idleTtlMs=5min`。

**成本结论**：当前成本主要来自（a）Whisper 加载与窗口级重复解码；（b）说话人分离 CPU 计算；（c）CLAP 的巨额加载/嵌入；（d）对静音/无信息区间做无谓窗口分析；（e）重复请求/缓存未复用。

## 2. 与视觉方案的对应关系

| 视觉方案 | 音频对应物 | 现实可落地性 |
|---|---|---|
| 镜头变化密度/帧差 | 时间轴变化密度：VAD、静音、spectral flux/onset、novelty、自相似矩阵、说话人变化 | **高**：ffmpeg 静音/场景已有；可用低分辨率/低采样率谱特征在 TS 中计算；无需新模型 |
| 镜头边界/关键帧 | 语音段边界、静音边界、说话人变化、音频事件 onset/边界 | 高：用结构证据/已有 speech/tag/speaker 证据作为锚点；不自动触发新模型 |
| 低变化区间只裁剪变化 ROI | 只分析变化的时间片段；在时频域聚焦相关频段/事件（研究阶段） | 时间片段复用高；频率 ROI 对 ASR 不可随意裁剪，属于 QSTar 类研究/未来本地音频 LLM 方向 |
| 沿用此前 VLM 结论作为背景 | 沿用此前 transcript/tag/speaker 证据；只对新出现/变化的音频窗口重新分析 | 高：当前已有不可变证据/覆盖/请求—交付；需要明确 inferred/observed 与覆盖范围 |
| 自适应 FPS | 自适应窗口长度/重叠/是否触发分析；不是降低 Whisper 采样率 | 中高：ASR 需要上下文，窗口过小会伤质量；需地板/重叠/评测 |
| 视觉 token 剪枝（FastV 等） | 音频 token 压缩/剪枝（FastAV、Segmentwise Pruning、OmniZip） | 未来：当前无本地音频 LLM；模型内部不可控；不能承诺 v1 收益 |
| 视觉指纹/去重 | 音频指纹（Shazam 地标/Chromaprint）用于近重复与块级复用 | 中：适合重复媒体/缓存；需验证鲁棒性与隐私/许可证 |
| 音频引导视觉 token | OmniZip 用 audio retention score 引导视频 token 剪枝 | 研究依据：插件可用音频证据作为视觉抽帧锚点；不引入新模型 |

## 3. 分环节研究：音频方法、能力边界与成本

### 3.1 音频活动/变化密度（VAD、novelty、onset）

- **传统方法**：能量/ZCR/谱特征 VAD（WebRTC VAD 是轻量 GMM 实现，[py-webrtcvad](https://github.com/wiseman/py-webrtcvad)）；FFmpeg `silencedetect`；spectral flux/onset/包络差；Foote 的 self-similarity matrix + novelty curve 是经典音频结构边界方法（[Novelty-Based Segmentation 教程](https://www.audiolabs-erlangen.de/resources/MIR/FMP/C4/C4S4_NoveltySegmentation.html)、[Foote 2000](https://ccrma.stanford.edu/workshops/mir2009/references/Foote_00.pdf)）。
- **深度方法**：Silero VAD（30+ms 块 <1ms CPU，JIT 模型 ~2MB，[README](https://github.com/snakers4/silero-vad)）；pyannote 的神经 VAD/说话人变化/重叠语音（[论文](https://arxiv.org/abs/1911.01255)）；AST/CLAP 的事件/标签语义。
- **边界与效用**：VAD/静音适合做门控，不应被当作“没有语音”的事实；噪声/音乐/轻声/重叠可能漏检；novelty 对音乐/结构有效但对短语音事件可能不稳定；DL VAD 更鲁棒但仍是概率/阈值，要保留 padding 与回退。
- **建议**：新增 `audio_change_density` 结构证据（见 §4），不调用新模型；用于窗口规划与预算，不把密度当语义重要性/校准概率。

### 3.2 语音转写（ASR）的效率

- Whisper large-v3-turbo 官方 README：809M 参数、相对约 8× 速度、精度最小退化，但不适合翻译；[openai/whisper](https://github.com/openai/whisper)、[论文](https://arxiv.org/abs/2212.04356)。whisper.cpp 支持量化 Q5_0、CUDA/Vulkan/Core ML（[README](https://github.com/ggml-org/whisper.cpp)）。本地实测 Q5_0 默认合理，Q8 无质量提升但更慢/更占显存。
- faster-whisper（CTranslate2，Python）官方 README 声称同精度最高 4× 更快、内存更少，8-bit 量化可继续改善（[README](https://github.com/SYSTRAN/faster-whisper)）；但当前约束是无 Python，只能作为量化/批处理空间的证据，不能直接引入。
- **Distil-Whisper** 论文：蒸馏模型 5.8× 更快、参数少 51%，在 out-of-distribution 英文零样本上 WER 与 Whisper 相差 ≤1%；设计上与 Whisper 配对做投机解码可 2× 加速且数学上输出一致；对长音频幻觉更少（[arXiv:2311.00430](https://arxiv.org/abs/2311.00430)）。但它是英文 drop-in 变体，当前插件是中文/多语默认，**不能直接替换**；投机解码需配套模型/运行时支持，且未在本机 Node 栈验证。
- **Whisper-Streaming**：用 LocalAgreement 策略和自适应延迟做流式转写，只提交连续假设一致的词（[ufal/whisper_streaming](https://github.com/ufal/whisper_streaming)）。对离线 v1 不是必需，但对长录音增量提交/避免重复解码有参考价值。
- **VAD 门控与静音**：Whisper 会在静音/非语音产生幻觉（#29 保留的已知限制；[ticket-29](../implementation/media/ticket-29-eval-acceptance.md)）。VAD 门控可降低静音计算与幻觉，但必须处理轻声/音乐/边界；不要让 VAD 变成“无语音”结论。
- **本地边界**：当前 tiny 双语 CJK CER 1.0 / 拉丁 WER 0.375（[phase0a](../implementation/media/phase0a-decision.md)），不能作为质量回退；置信度当前段级分数可能为 0（sidecar 未提供校准分），不能把 0 当低置信直接重跑。

### 3.3 说话人分离（diarization）的效率

- pyannote.audio 的神经 VAD/说话人变化/重叠语音/speaker embedding 是强基线（[论文](https://arxiv.org/abs/1911.01255)）；sherpa-onnx 文档/仓库提供离线分离方案（[文档](https://k2-fsa.github.io/sherpa/onnx/speaker-diarization/index.html)、[仓库](https://github.com/k2-fsa/sherpa-onnx)）。本地 sherpa CPU 29.86s 样本墙钟 4.58s（RTF ~0.15）。
- **Streaming Sortformer**：用 Arrival-Order Speaker Cache 存储帧级 speaker embeddings，动态更新/限制 cache 大小，支持低延迟在线说话人跟踪（Interspeech 2025，[arXiv:2507.18446](https://arxiv.org/abs/2507.18446)）。它证明“speaker cache/增量状态复用”的路线；当前 v1 是离线批处理，不需要立刻引入流式模型，但可作为未来长会议增量分析/缓存的参考。
- **建议**：仅在 speaker/alignment 查询或过滤需要时运行；用 VAD/语音覆盖做前置；优先缓存说话人轮次/嵌入；不要对每段语音都重复全量分离。

### 3.4 声音/音乐标签与音频 embedding

- AST 论文（[arXiv:2104.01778](https://arxiv.org/abs/2104.01778)）与 CLAP 论文（[arXiv:2206.04769](https://arxiv.org/abs/2206.04769)）提供固定 taxonomy 与开放词表/对比学习两条路线；本地实测 AST DML1 84–109ms/10.24s 窗 vs CPU 1.25–1.50s，CLAP 加载 24–29s、DML1 每 clip 0.35–0.76s（[phase0b](../implementation/media/phase0b-decision.md)）。
- **音频 token 压缩/剪枝研究**：
  - **Segmentwise Pruning**：在音频-语言模型中按时间维做轻量 token 选择，仅保留 25% token 时 Clotho v2 CIDEr 相对最多降 2%、MMAU 准确率最多降 4%（[arXiv:2511.14293](https://arxiv.org/abs/2511.14293)）。
  - **FastAV**：首个面向 audio-visual LLM 的 token pruning 框架，利用注意力权重做两阶段剪枝，在两类 AV-LLM 上减少 FLOPs >40% 且性能保持/提升（[arXiv:2601.13143](https://arxiv.org/abs/2601.13143)）。
  - **OmniZip**：训练无关、audio-guided 的 audio-visual token 压缩；用 audio retention score 表示每时间组的信息密度，引导视频 token 剪枝，取得 3.42× 推理加速、1.4× 内存降低并保持 OmniLLM 性能（CVPR 2026，[arXiv:2511.14582](https://arxiv.org/abs/2511.14582)）。
  - 这些方法大多在模型内部/需要专门模型，当前 v1 无音频 LLM，插件无法直接控制宿主模型；**不能把论文数字当插件收益**。但 OmniZip 的“音频信息密度引导视觉预算”与当前“音频/文本锚点作为视觉采样另一臂”高度同构。
- **实际建议**：AST/CLAP 按需与窗口缓存；用静音/VAD/事件密度跳过无信息窗口；对 embedding 采用词法优先、候选限制、批量与缓存；不要为每段预嵌；如未来启用本地音频 LLM，优先评估 token 剪枝/音频引导压缩，但先过许可证/质量/安全门槛。

### 3.5 查询引导的时频交互与音频引导视觉

- **QSTar**（[arXiv:2601.19821](https://arxiv.org/abs/2601.19821)）提出 query-guided spatial-temporal-frequency interaction：用问题引导音频的时频特征与视觉特征联合推理，在 AVQA 基准上优于只重视觉或只把音频当补充的方法。这说明“按查询聚焦音频时频区域”是研究方向，但需要专门模型/训练；当前 v1 不可直接使用。
- **OmniZip**（上）证明 audio retention/information density 可作为视频 token 预算的引导；在插件侧可直接落地的是**用已有 audio/speech/tag/speaker 证据的时间边界作为视觉抽帧锚点**，无需新模型。
- **音频指纹**：Shazam 地标指纹（Wang 2003，[论文](https://www.ee.columbia.edu/~dpwe/papers/Wang03-shazam.pdf)）与 Chromaprint（[GitHub](https://github.com/acoustid/chromaprint)）用于近重复识别；可用于重复媒体/缓存命中/块级去重。注意它们识别“近相同音频”，不等于语义相似，也不应把指纹写入模型可见结果或用于身份识别。

### 3.6 编解码/行业先例：静音不传与分段更新

- **Opus DTX**：RFC 6716 的 Discontinuous Transmission 在静音/背景噪声时降低码率，开启时每 400 ms 仅编码一帧（[RFC 6716](https://datatracker.ietf.org/doc/html/rfc6716)）。这是“静音不需要全量处理”的工业先例，但编解码的 DTX 与语义 ASR 门控不是同一件事；ASR 仍需谨慎处理轻声/噪声与上下文。
- **VAD/DTX** 与 **屏幕内容的 RFB 变化矩形 / HEVC SCC** 一起说明：事件驱动、变化驱动、静音跳过是成熟系统设计思路，而不是临时技巧。

## 4. 面向当前插件的工程突破点（按优先级）

### 突破点 A：`audio_change_density` 作为独立采样臂（最推荐，低风险）

- 新增轻量结构分析：在请求范围内低采样率计算音频变化/事件密度。指标可用：短时能量/静音比例、spectral flux/onset strength、可选自相似 novelty、说话人变化/静音边界（复用已有结构/证据）。
- 输出不可变 `audio_change_density` 结构证据（窗口、score、speechLike、onsetCount、novelty、method/version/paramsHash；`basis:'observed'`；不是校准概率）。
- 规划用途：
  - **ASR 窗口**：在静音/低变化区间减少或跳过窗口，但在语音边界附近保留 padding/overlap；窗口对齐到静音/说话人边界；保持最大窗口 30s 与地板覆盖；不要因密度低就断言“没有语音”；高变化/快速说话人切换时窗口更密/重叠更大。
  - **标签窗口**：对数字静音/低事件密度窗口跳过 AST/CLAP 窗口（或降低权重）；保留地板避免安静事件漏检；窗口长度/hop 可按变化密度调整但需验证 AST 窗口语义。
  - **说话人分离**：只在 speech 覆盖/需要 speaker 查询时运行；用 VAD 去掉纯静音；不自动对每个窗口运行。
  - **不触发额外分析**：视觉/音频密度本身是结构证据，不会触发新的 ASR/标签/embedding；只引用已有证据做锚点。
- 可复用的现成设计：FFmpeg `silencedetect`/现有结构分析、Foote novelty、Silero VAD（若引入本地轻量 ONNX；需评估 Electron/Node 兼容）、librosa 算法仅作为算法参考（不引入 Python）。

### 突破点 B：一次解码 PCM 复用 + 模型生命周期与缓存

- 当前 speech/tags/diarization 适配器各自用 ffmpeg 抽窗口音频；可在一次请求/媒体范围内解码一次 16k mono PCM，供 ASR/标签/分离复用（临时缓存受 TTL/级联清理约束）。
- Whisper sidecar、AST/CLAP ONNX、sherpa 模型按任务常驻，空闲 TTL 释放；对多窗口/多轮查询摊销加载（本地加载：Whisper 0.66s、CLAP 24–29s）。
- 复用现有 `MediaSamplingPlan`/`requested/delivered`/缓存键：内容哈希 + 分析器/模型/版本 + 参数/模板/schema；重复请求标 reused；切换模型/参数必须新证据。

### 突破点 C：置信/不确定性驱动的第二遍升级（需先验证）

- 先用当前默认大模型或快速路径覆盖必要窗口；对低置信/模糊/冲突窗口（语言检测不稳定、VAD 边界模糊、声学质量差、speaker overlap、标签分数低）再调用更强分析或更高精度模型；其余复用第一遍。
- 注意：当前 Whisper 段级 confidence 可能为 0（未提供校准分）；不能把 0 直接当低置信。需要从 logprob/解码稳定度/VAD/多模型一致性等构造可验证信号；没有信号时不要自动重跑。
- Distil-Whisper/投机解码仅作为未来运行时优化候选：英文/模型配对/Node 兼容/许可证均未在本机验证；**不要默认替换 large-v3-turbo**。

### 突破点 D：音频指纹/块级哈希做重复与增量复用

- 对完全相同或近重复音频（同一会议/片段被重新上传、编辑后大部分未变）用 Chromaprint/地标指纹或块级 PCM 哈希匹配；命中后复用已有转写/标签/说话人证据，仅对新块分析。
- 必须保持证据不可变与来源版本：复用旧证据只能作为 reused/derived 引用，新分析产生新证据；指纹不得替代语义分析，也不得用于识别个人身份。

### 突破点 E：查询引导时频/跨模态预算（研究阶段）

- QSTar 类查询引导时频交互、OmniZip 类 audio-guided token 压缩是强研究方向，但需要专门模型或训练/内部 token 控制；当前 v1 不应引入。
- 可立即落地的近似：用已有 speech/speaker/audio_event/subtitle 证据的时间边界作为视觉抽帧锚点；用音频信息密度影响视觉采样预算（与视觉方案的多臂证据一致）。

## 5. 建议实验（与现有 #29 金标/冻结门控衔接）

| 实验 | 对比 | 主要指标 | 通过条件 |
|---|---|---|---|
| A1 音频变化密度门控 | 当前固定 30s 窗 vs VAD/onset 驱动窗口（含 padding/地板） | WER/CER、证据 P/R、时间误差、coverage/refusal、GPU/墙钟/解码秒数 | 质量门控不回归；跳过静音/低信息窗口带来可测成本下降 |
| A2 一次解码/模型常驻 | 当前每窗各自 ffmpeg/加载 vs PCM 复用/常驻 TTL | 墙钟、CPU/IO、显存峰值、加载次数 | 质量一致；清理/取消/TTL 不回归 |
| A3 第二遍升级 | 单遍大模型 vs 快速首遍 + 低置信/高价值窗口升级 | 分语言/噪声 CER/WER、升级率、总成本 | 质量不显著下降且成本下降；否则不做 |
| A4 AST/CLAP 预算 | 全窗标签/embedding vs 事件密度门控/候选限制/缓存 | 标签 recall/top-k、语义检索 P/R、CLAP 调用/加载 | 质量不回归；成本下降；缺模型时仍降级 |
| A5 音频指纹复用 | 重复/微改媒体重新全分析 vs 指纹/块复用 | 证据可追溯、复用标记、质量、成本 | 不误复用不同内容；旧证据不改写；删除/清理正确 |
| A6 流式/增量（仅若产品需要） | 离线整段 vs LocalAgreement/Streaming Sortformer 增量 | 延迟、重复计算、状态一致性 | 不引入 v1 范围蔓延；有真实需求再评估 |

**验收原则**：沿用 [ticket-29](../implementation/media/ticket-29-eval-acceptance.md) 的冻结金标门控（证据 precision/recall、时间误差、refusal/coverage；answer/safety 只是确定性回归信号），并新增音频成本指标；不能事后调阈值；`coverage unknown`、`observed/inferred` 与旧证据不可变必须保持。

## 6. 风险与未验证事项

- 论文数字（FastAV >40% FLOPs、Segmentwise 25% tokens/≤2% CIDEr/≤4% MMAU、OmniZip 3.42×/1.4×、Distil-Whisper 5.8×/≤1% WER 等）来自论文自身的模型/基准/语言/硬件，**不是本插件实测**。
- Distil-Whisper 是英文路线；当前默认多语/中文；投机解码依赖配套模型/运行时且本机未验证。
- Whisper-Streaming/Streaming Sortformer 是流式在线路线；当前 v1 离线批处理，优先做离线缓存/窗口优化，不因研究热度引入流式复杂度。
- QSTar/OmniZip/FastAV 需要专门模型/训练或模型内部 token 控制；v1 无音频 LLM，不能作为当前交付收益。
- 音频变化密度阈值、VAD 门控在轻声/噪声/音乐/重叠/短事件上的质量影响未在真实金标上测量；需先做 A1/A4 实验。
- 音频指纹可能受编解码/重采样影响；只用于近重复/缓存，不做身份/生物识别，不写 memory。

## 7. 参考（primary sources）

- OpenAI Whisper README / 论文：<https://github.com/openai/whisper>、<https://arxiv.org/abs/2212.04356>
- whisper.cpp：<https://github.com/ggml-org/whisper.cpp>
- faster-whisper：<https://github.com/SYSTRAN/faster-whisper>
- Distil-Whisper：<https://arxiv.org/abs/2311.00430>、<https://github.com/huggingface/distil-whisper>
- Whisper-Streaming（LocalAgreement）：<https://github.com/ufal/whisper_streaming>
- Silero VAD：<https://github.com/snakers4/silero-vad>；WebRTC VAD：<https://github.com/wiseman/py-webrtcvad>
- pyannote.audio：<https://arxiv.org/abs/1911.01255>；sherpa-onnx 说话人分离：<https://k2-fsa.github.io/sherpa/onnx/speaker-diarization/index.html>
- Streaming Sortformer：<https://arxiv.org/abs/2507.18446>
- Foote audio novelty / self-similarity segmentation：<https://www.audiolabs-erlangen.de/resources/MIR/FMP/C4/C4S4_NoveltySegmentation.html>、<https://ccrma.stanford.edu/workshops/mir2009/references/Foote_00.pdf>
- AST：<https://arxiv.org/abs/2104.01778>；CLAP：<https://arxiv.org/abs/2206.04769>
- Segmentwise Pruning in Audio-Language Models：<https://arxiv.org/abs/2511.14293>
- FastAV：<https://arxiv.org/abs/2601.13143>
- OmniZip：<https://arxiv.org/abs/2511.14582>
- QSTar：<https://arxiv.org/abs/2601.19821>
- RFC 6716 Opus DTX：<https://datatracker.ietf.org/doc/html/rfc6716>
- Shazam landmark audio fingerprint：<https://www.ee.columbia.edu/~dpwe/papers/Wang03-shazam.pdf>；Chromaprint：<https://github.com/acoustid/chromaprint>
- 本地证据与方案：[phase0a-decision.md](../implementation/media/phase0a-decision.md)、[phase0b-decision.md](../implementation/media/phase0b-decision.md)、[ticket-29-eval-acceptance.md](../implementation/media/ticket-29-eval-acceptance.md)、[av-processing-cost-efficiency.md](av-processing-cost-efficiency.md)、[media-adaptive-frame-sampling-plan.md](../design/media-adaptive-frame-sampling-plan.md)、[packages/media/README.md](../../packages/media/README.md)
