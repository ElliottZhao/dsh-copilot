# dsh-copilot-media 视觉采样工程方案：场景变化密度、自适应帧率与变化 ROI 增量观察

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 日期：2026-12-23
- 状态：提议设计（尚未实现；实现前须按本文评测门槛验证）
- 关联：[音画处理成本效率研究](../research/av-processing-cost-efficiency.md)、[音频处理成本效率前沿](../research/audio-processing-efficiency-frontier.md)、[媒体子插件设计共识](media-subplugin-consensus.md)、[ADR-0007](../adr/0007-independent-media-evidence-layer.md)、[ADR-0008](../adr/0008-no-python-hybrid-local-audio-runtime.md)、[ADR-0009](../adr/0009-media-evidence-coverage-and-tool-contract.md)、[ticket-22-media-inspect.md](../implementation/media/ticket-22-media-inspect.md)
- 约束：保持五个 Host-only `media_*` 工具面；不新增视觉/OCR 模型；图像仍只交给当前会话 image-capable 模型；保留不可变证据、覆盖、requested/delivered 与 `coverage unknown` 语义；不引入 Python。

## 0. 结论与决策建议

**建议分层采纳，而不是把“低变化画面只裁剪变化区域”直接作为默认。** 调研后推荐：

1. **v2.0（先做、风险低）**：新增 `visual_change_density` 轻量结构分析，并在 `media_inspect` 增加可选的 `samplingPolicy: 'adaptive'`。它用传统方法（ffmpeg scene score / 低分辨率帧差）判断视觉变化密度，在预算内疏密分配帧；**默认仍是 `uniform`，行为不变**。这一层不需要新模型，不改变图像能力门控。
2. **v2.1（有条件实验）**：在稳定、低变化、屏幕内容类片段上，增加 `samplingPolicy: 'delta_roi'`：以一张基线完整帧为参照，计算对齐后的变化掩码/ROI，裁剪并保留上下文后送给 VLM；不变部分只能引用带证据的此前结论（`inferred`），不能冒充本次重新观察。只有 E12 通过质量与成本门槛才考虑开放，且仍为 opt-in。
3. **不做**：全片高帧率 VLM 摘要；用未评测的小模型替换 Whisper；对每段预嵌 embedding；静默改变 `fps` 语义或静默降级；把 VLM 结论直接写成新观测证据。

### 0.1 行业内研究与现成设计的取舍

| 来源 | 关键做法/结论 | 本方案采用 | 不直接采用的部分/原因 |
|---|---|---|---|
| **AKS**（CVPR 2025，[arXiv:2502.21271](https://arxiv.org/abs/2502.21271)） | 固定视频 token 预算下联合优化关键帧与 query 的相关性和对全视频的覆盖；证明信息预过滤对长视频 MLLM 重要 | 固定预算 + 查询/证据锚点 + 覆盖约束的规划器 | 初始不引入其语义相关性评分（需要额外 VLM/embedding 成本，先做廉价视觉结构臂） |
| **FOCUS**（[arXiv:2510.27280](https://arxiv.org/abs/2510.27280)） | 训练无关、模型无关的关键帧选择；把时间片段当 bandit arms，用置信上界做探索/利用；处理 <2% 帧，>20 分钟视频在 LongVideoBench 上 +11.9% | 固定预算下“高价值区域加密 + 不确定区域探索”的思路 | 初期不引入 bandit 调度复杂度；先以确定性密度/场景规则建立基线，再评估不确定性升级 |
| **FastVID**（[arXiv:2503.11187](https://arxiv.org/abs/2503.11187)） | 按时间顺序分段 + 密度式 token pruning；LLaVA-OneVision-7B 上剪 90.3% 视频 token、FLOPs 8.3%、prefill 7.1×，保留 98.0% 原准确率 | 时间分段 + 按信息密度分配预算的机制；验证“稀疏采样”有研究依据 | 它剪的是模型内部 token，插件无法控制宿主模型内部；本方案控制送进模型的帧/裁剪与图像 token 数 |
| **FastV**（ECCV 2024，[arXiv:2403.06764](https://arxiv.org/abs/2403.06764)） | 在 LLM 深层基于注意力剪视觉 token，显著降低 FLOPs 而不明显牺牲性能 | 作为“宿主模型内部优化”的旁证/未来协作方向 | 插件无法改宿主模型；不能把宿主可能内部剪枝当作插件可承诺的收益 |
| **V\***（CVPR 2024，[arXiv:2312.14135](https://arxiv.org/abs/2312.14135)） | 引导式视觉搜索/zoom，处理高分辨率、视觉拥挤图像 | 支持“先定位再裁剪/放大 ROI”的交互范式 | 不新建 agent 搜索循环；先用廉价变化 ROI + 显式基线，避免依赖未验证的模型自搜索能力 |
| **LLaVA-UHD**（[arXiv:2403.11703](https://arxiv.org/abs/2403.11703)） | 任意宽高比/高分辨率图像的切片编码 + token 压缩；在 336×336 模型上以 94% 计算支持 6× 分辨率，TextVQA +6.4 | 源像素裁剪、按需放大局部区域的思想（当前 `media_inspect` 已支持 `crop`） | 插件不改变宿主模型内部编码策略；只通过发送裁剪图/上下文图控制输入 |
| **Set-of-Mark**（[arXiv:2310.11441](https://arxiv.org/abs/2310.11441)） | 在图像上叠加区域标记可提升 VLM 视觉 grounding | 未来可把 ROI 框/编号叠加在低分辨率全帧上下文图上，帮助模型理解“变化在哪” | 初期不做新视觉模型/分割器；若做标记必须保留原始帧与 ROI 坐标，不让标记改变像素证据 |
| **ScreenAI**（[arXiv:2402.04615](https://arxiv.org/abs/2402.04615)） | 专用 UI/信息图 VLM；5B 在 UI 文档/图表任务表现好 | 屏幕录制/幻灯片是 `delta_roi` 的首要适用场景；可借鉴“屏幕注释 + 布局”视角 | 不新增专用模型（v1 约束是复用当前会话模型） |
| **RFC 6143 RFB**（VNC 协议）[RFC 6143](https://www.rfc-editor.org/rfc/rfc6143.html) | FramebufferUpdate 用“变化矩形”更新客户端帧缓冲 | 工业先例：屏幕内容只需发送变化矩形；本方案离线 ROI 同理 | 不实现网络协议/传输；只做本地离线采样 |
| **HEVC Screen Content Coding**（[Overview](https://www.cambridge.org/core/journals/apsipa-transactions-on-signal-and-information-processing/article/overview-of-hevc-extensions-on-screen-content-coding/E12DCF69B0A59DD269EFE14CD1AFBFBE)） | 屏幕内容编码用 intra block copy、palette coding、adaptive color transform 等处理大面积重复/静态内容 | 佐证屏幕内容高冗余、块级变化可重用；ROI/变化掩码方向有行业依据 | 不自行实现编解码器；复用 ffmpeg/已有解码 |
| **PySceneDetect** / **ffmpeg** | ContentDetector 帧内容差阈值；AdaptiveDetector 滚动平均阈值；ffmpeg `scene`/`select`/`silencedetect` 过滤器（[PySceneDetect detectors](https://www.scenedetect.com/docs/latest/api/detectors.html)、[ffmpeg filters](https://ffmpeg.org/ffmpeg-filters.html)） | 复用现有 ffmpeg scene 分析与成熟检测思想；不重新发明场景切分 | 不引入 Python 运行时；如需等价实现，用 TypeScript 调 ffmpeg/低分辨率帧差 |
| **OpenCV MOG2 / SSIM** | 背景减除的高斯混合模型（[OpenCV 教程](https://docs.opencv.org/4.13.0/d1/dc5/tutorial_background_subtraction.html)）；SSIM 结构相似度（[DOI](https://doi.org/10.1109/TIP.2003.819861)） | 变化检测/相似度度量的标准方法；在低分辨率帧上做帧差/SSIM 近似，不引入新模型 | 不引入 OpenCV Python 依赖；用纯 TS/ffmpeg 实现最小等价逻辑 |

## 1. 目标与非目标

### 目标

- 在不显著损失视觉问答/证据质量的前提下，降低 `media_inspect` 的图像 token 数、送 VLM 的帧数、ffmpeg 抽帧/解码成本和重复调用。
- 把视觉变化密度作为**独立于音频/文本分析的另一臂证据**：可计算、可审计、可回退；不触发额外的语音/标签/embedding 分析。
- 保持现有五个工具、证据模型、逐流覆盖、requested/delivered、缓存/预算/取消/卸载语义。

### 非目标

- 不引入新视觉/OCR 模型或新外部服务；不改变当前会话模型的图像能力门控。
- 不把自适应采样变成默认行为；不做全片自动 VLM 摘要、播放器或时间线 UI。
- 不把模型推断（此前 VLM 结论）当作直接观测证据；不做跨媒体身份/语义记忆。
- 不以未经评测的固定阈值作为质量承诺。

## 2. 现状与缺口（基于 main 当前实现）

- `media_inspect` 当前按请求的 `fps` 均匀生成目标时间点（`inspect.ts` 的 `planFrameTargets`），支持源像素 `crop`、`resolution`/`size`、PTS/VFR 映射、缓存复用、图像能力门控、requested/delivered 与预算。
- `MediaSamplingPlan` 已有 `window`、`fps`、`width/height`、`crop`、`budget`、`reason`、`paramsHash`、`planVersion`、`executed`、`requestId`；`media_overview` 已有轻量 ffmpeg scene/静音结构分析，但 scene 结果尚未反馈到 `media_inspect` 的帧率分配。
- 当前一次 `media_inspect` 只有一个全局 `crop`，没有按子窗口/自动 ROI 的逐帧裁剪；没有“此前 VLM 结论”作为正式派生证据/引用的数据结构；VLM 输出只在会话/工具结果中，不是插件账本里的证据。
- 默认配置（[contracts.ts](../../packages/media/src/contracts.ts)）：`inspectDefaultFps=1`、`inspectMaxFrames=8`、`inspectMaxDurationMs=30000`、`inspectMaxTotalPixels=16,588,800`、`inspectMaxFrameBytes=2,000,000`、`inspectAudioMaxDurationMs=15000`、`inspectTimeoutMs=45000`。新策略必须受这些硬上限约束。

## 3. 总体设计

```mermaid
flowchart TD
  A[media_inspect 请求] --> B{samplingPolicy}
  B -->|uniform 默认| U[现有均匀 planFrameTargets]
  B -->|adaptive 可选| C[visual_change_density 轻量分析]
  B -->|delta_roi 实验| D[稳定区间?]
  C --> E[自适应规划: 地板 + 锚点 + 场景边界 + 密度加权]
  D -->|否/全局运动| U
  D -->|是| F[基线完整帧 + 对齐帧差/ROI]
  F --> G[上下文 padding + 裁剪/目标像素上限]
  E --> H[MediaSamplingPlan(s) + 预算裁剪 + coverage/request 记录]
  G --> H
  H --> I[ffmpeg 按真实 PTS 抽帧/裁剪]
  I --> J[图像能力门控 → 宿主图像块 / 文字降级]
```

三层组件：

1. **`VisualChangeDensityAnalyzer`（新，纯本地结构分析）**：在低分辨率/低采样率帧序列上计算变化曲线；复用现有 ffmpeg scene 分析，不调用任何模型。
2. **`AdaptiveFramePlanner`（新，纯函数 + 现有预算）**：把变化曲线、场景边界、已有证据锚点、`fps` 上限与硬预算转成子窗口采样计划；默认 `uniform` 不变。
3. **`DeltaRoiSampler`（实验，opt-in）**：在稳定片段用基线帧与变化掩码生成 ROI 裁剪；与现有 `crop`/抽帧链路复用。

## 4. 公共契约与持久化（additive）

### 4.1 输入与配置

- `media_inspect` 增加可选参数 `samplingPolicy?: 'uniform' | 'adaptive' | 'delta_roi'`，默认 `'uniform'`（现有行为完全不变）。
- `uniform` 时 `fps` 保持现有含义；`adaptive`/`delta_roi` 时，**`fps` 是上限（ceiling）**，实际每个子窗口的 fps 在 `[minFps, fps]` 内，由规划器记录在 sampling plan 中。此语义必须写入 tool schema description、result `requested` 和 README，避免把 ceiling 当实际 fps。
- 新增配置（起始值仅作为实验配置，需 E11/E12 后冻结，不写成 SLA）：`visualChangeSampleFps`、`visualChangeSampleWidth`、`visualChangeWindowMs`、`visualChangeNoiseFloor`、`adaptiveMinFps`、`adaptiveMaxFps`（默认不超过用户 `fps`）、`adaptiveChangeBoost`、`deltaRoiEnabled`、`deltaRoiPaddingPx`、`deltaRoiMinAreaPx`、`deltaRoiMinCropPixels`、`deltaRoiMaxRegions`、`deltaRoiContextThumbnail`。
- 现有硬预算仍是不可突破的上限：`inspectMaxFrames`、`inspectMaxDurationMs`、`inspectMaxFramePixels`、`inspectMaxTotalPixels`、`inspectMaxFrameBytes`、`inspectTimeoutMs`。

### 4.2 新结构证据（不可变）

- 新证据：`modality:'visual'`、`kind:'visual_change_density'`、区间类型（`interval`）、`basis:'observed'`。payload 仅含结构统计，不含模型输出：
  - `window:{startMs,endMs}`、`meanChangeScore`、`changedFraction`、`stability`（`stable|motion|unknown`）、`sampleFps`、`sampleWidth`、`algorithm`（如 `ffmpeg_scene_score+lowres_ssim`）、`thresholds`、`paramsHash`、`sceneCutCount`。
  - 该分数是分析器输出/像素统计，**不是校准概率**；analyzer id/version/paramsHash 必须随证据记录，重跑/版本变化追加新证据，不覆盖旧证据。
- `visual_change_density` 不参与 speech/tag/speaker coverage；它只作为视觉采样计划的 derived input。

### 4.3 Sampling plan 扩展

- `MediaSamplingPlan` 增加可选（或新字段）：`policy`、`policyVersion`、`derivedFromEvidenceIds`、`baseFrameEvidenceId`、`targetFps`/`actualFps`、`reason` 中明确 `visual_change_density`/`delta_roi`；`crop` 继续使用源像素坐标。
- 每次实际执行的子窗口计划必须有独立 `planId`、`requestId`；被预算拒绝/未执行计划 `executed:false`；不得把规划中的 plan 计入 delivered 覆盖。
- 建议显式 schema v7 迁移（`media-sampling-policy-v7`）增加 nullable 列（或等价可重建 JSON 字段）：`policy`、`policy_version`、`derived_from_json`、`base_frame_evidence_id`；若走 JSON 也必须经公共契约可观察。迁移失败拒绝写入、保持现有 v6 行为。

### 4.4 帧与交付 DTO 扩展

- `MediaInspectDeliveredFrame` / frame evidence payload 增加可选 `sourceCrop:{x,y,width,height}`（已有 payload `crop` 可复用/规范化）、`samplingPlanId`、`baseFrameEvidenceId`（ROI 帧）、`changeScore`/`roiReason`。
- `requested` 增加 `samplingPolicy`、`fpsCeiling`（或保持 `fps` 并注明 adaptive 语义）；`delivered` 记录实际执行的子窗口计划、实际 fps、实际 crop、是否复用。
- 复用现有图像能力门控：任何 full frame/thumbnail/ROI crop 都必须经过同一 `imageCapability` 判断；不支持/未知时只返回文字降级，不产生图像占位或换模型。

### 4.5 此前结论的表示（Stage 2 才需要）

- 当前插件不把 VLM 文本结论写入证据账本。若要让“不变部分沿用此前结论”可审计，新增**推断性证据** `kind:'visual_observation'`（`modality:'visual'`, `basis:'inferred'`, `derivedFrom` 基线帧/ROI 证据 ID，记录 provider/model/version/runId/paramsHash/生成时间）。它只能作为 prior context，不得当作当前帧的直接观测；可被新观察补充，但旧证据不可改写。
- 未接入该证据类型前，只能在会话上下文中引用先前结论，并明确它不是插件账本里的新观测；不得由工具凭空声称“背景未变”。

## 5. 算法与预算

### 5.1 视觉变化密度计算（传统、低成本）

- 以低分辨率灰度序列（例如 ffmpeg `scale=W:-2,format=gray`，W 由配置，先以 160 宽级别为起点）解码；采样 fps 仅用于变化分析（不是最终抽帧 fps）。
- 保留原始 PTS/时间映射（复用现有 ffprobe stream timebase/PTS；不要用帧号÷平均 fps 推算 VFR 时间）。用 `showinfo`/metadata 或现有 probe 得到样本时间。
- 相邻样本指标：归一化平均绝对亮度差（MAD）、SSIM（结构相似度）、变化像素比例（阈值基于噪声底）；可加直方图距离以降低曝光变化影响。全局运动/场景切换检测用低分 SSIM 或边缘变化率；若 `motion`/全局变化占主导则标 `stability:'motion'`，回退 uniform 分配。
- 在时间窗（`visualChangeWindowMs`）内做中位数/平滑聚合得到 `meanChangeScore`、`changedFraction`、`stability`；阈值与噪声底从配置读取并在 evidence 记录。**不把该分数当校准概率或语义重要性。**
- 复用已有 `analyzers.ts` 的 ffmpeg scene 结果（若有）作为 scene cut 锚点；不要重复解码/重复计算。低分辨率变化分析可缓存/复用，但受 TTL 与级联清理约束。

### 5.2 Adaptive 帧规划（v2.0）

输入：`range`、用户 `fps`（ceiling）、预算、scene cuts、变化密度曲线、已有证据锚点（可选：speech/speaker/audio_event/tag/subtitle 的时间点/边界）。

规则（优先级从高到低）：
1. **地板覆盖**：按 `adaptiveMinFps` 对全范围生成基础目标帧，保证静态内容不被抽空；不能因为变化密度低就把 fps 降到 0。
2. **显式/证据锚点**：用户指定范围/时间点（若有）、镜头边界 ± padding、已有 speech/speaker/audio_event/subtitle 证据边界/关键点（若已存在；**不触发新的语音/标签分析**）。
3. **密度加权**：对高变化窗口，在 `[minFps, fps]` 内按归一化密度提高目标帧率；对低变化窗口保持地板；高密度提升设上限和最小间隔。
4. **预算裁剪**：若总目标帧超过 `inspectMaxFrames`/总像素/字节/时长预算，先去掉高密度附加帧，保留地板、锚点、场景边界；被去掉/截断部分写入 missing/coverage unknown；若连地板都超预算，返回稳定的预算错误或缩小范围（与现有行为一致）。
5. **确定性**：固定输入/参数/时钟产生相同 plan；tie-break 按时间、证据 ID；`policyVersion` 进入 `paramsHash`。

伪代码：

```ts
plan = splitBySceneCuts(range, padding)
base = uniformTargets(range, adaptiveMinFps)
anchors = existingEvidenceAnchors(range) + sceneBoundarySamples(plan)
weighted = for each window in plan:
  d = normalize(changeDensity[window], noiseFloor, highThreshold)
  fps = clamp(userFps * (1 + boost * d), adaptiveMinFps, userFps)
  weighted += gridTargets(window, fps)
targets = dedupeSorted(base + anchors + weighted)
targets = applyBudgetPriority(targets, maxFrames, maxPixels, keep=[base, anchors, sceneBoundaries])
```

### 5.3 Delta ROI 增量观察（v2.1，opt-in 实验）

**前置条件**：`stability === 'stable'`（或足够低变化且无全局运动）；有可追溯的基线完整帧；非用户显式 `crop` 冲突（用户显式 crop 时禁用自动 ROI，或在用户 crop 内再 ROI，需明确记录）。

流程：
1. **基线帧**：在稳定区间起点（或上一次被 VLM 实际分析过的帧）取完整帧，记录 `baseFrameEvidenceId`、PTS/atMs、分辨率。
2. **变化检测**：对目标时刻帧与基线帧（必要时与上一目标帧）做对齐/差分：低分辨率或源分辨率上的 MAD/SSIM、阈值化、形态学开/闭、连通域；相机轻微移动可用相位相关/特征对齐；如果估计全局运动/曝光变化/场景切换超阈值，标记不稳定并回退完整帧。
3. **ROI 选择**：合并邻近区域，加上下文 padding；去掉低于最小面积/最小像素的噪声区域（光标、压缩噪声）；按变化分数/面积排序，受 `deltaRoiMaxRegions` 限制；ROI 超出用户 crop 时裁剪到其内。
4. **裁剪/放大**：使用源像素坐标裁剪；按目标尺寸缩放（不超出源细节可辨范围；不把极小模糊裁剪当作高信息）；保留 `sourceCrop`、缩放尺寸、基线帧 ID、diff 参数/分数。
5. **上下文**：若 ROI 较小或语义依赖全局，附带一张低分辨率完整帧缩略图（`deltaRoiContextThumbnail`）；VLM prompt 必须明确“完整帧是上下文，ROI 是本次新观察”。
6. **此前结论**：只有存在带证据的 `visual_observation`（inferred）时才作为背景引用；明确标注“先前推断，未在本次重新验证”；新 ROI 观察为 observed；旧结论不被覆盖。
7. **回退**：无有效 ROI、ROI 过小/过多、全局运动、模型不支持图像、预算不足 -> 完整帧或现有 uniform 行为；未观察部分保持 `coverage unknown`。

### 5.4 证据/覆盖不变量

- ROI 裁剪的 frame evidence 只代表该 ROI 的 observed 像素；**不能**把整帧/全区间标为已覆盖，除非确实交付了完整帧。
- `delivered` 只计入实际返回的 frames；未返回/截断/诊断字符串不计；`requested` 记录 policy、fps ceiling、range、crop。
- 变更密度证据与 frame evidence 分开：结构分析不产语义结论；语义结论如存储必须 `basis:'inferred'` 且 `derivedFrom` 帧证据 ID。
- 重跑/换 analyzer/参数/模型：追加新证据/plan，不覆盖旧证据；缓存命中标 reused，不冒充新观察。
- 全部写入仍受现有媒体 generation/tombstone/删除级联约束；ROI crop/缩略图也进入缓存与 TTL 清理。

## 6. 代码落点（实现清单）

1. `packages/media/src/contracts.ts`：新增 `MediaVisualSamplingPolicy`、`visual_change_density`/`visual_observation` payload/DTO、sampling plan 扩展字段、配置字段、tool schema 描述；保持版本化、冻结 DTO。
2. `packages/media/src/visual-change.ts`（新）：纯函数（MAD/SSIM/阈值/连通域/ROI 合并）+ ffmpeg 低分辨率采样 runner；复用 `probe.ts` 的流/PTS 映射与 `speech.ts`/`inspect.ts` 的绝对路径、argv 数组、windowsHide、超时/取消进程树清理。
3. `packages/media/src/inspect.ts`：把 `planFrameTargets` 拆出 uniform 路径，新增 `AdaptiveFramePlanner` 与 `DeltaRoiSampler`；保留现有 `selectInspectFrames`、PTS/VFR 和 ffmpeg 裁剪逻辑；`buildInspectFfmpegArgs` 已支持源像素 crop，可复用。
4. `packages/media/src/service.ts`：`inspectMedia` 读取 `samplingPolicy`/预算/已有证据锚点；在授权/源状态检查后规划；保存 sampling plans、visual_change_density evidence、frame evidence、requested/delivered；不新增工具、不写 memory；缓存/代际/取消沿用现有路径。
5. `packages/media/src/tools.ts`：`media_inspect` 参数加入可选 `samplingPolicy`（enum）；`render` 显示 policy、实际 fps、crop/ROI、base frame/evidence id、coverage unknown/truncated；输出 schema 扩展。
6. `packages/media/src/store.ts`：schema v7 additive migration（或可重建 JSON 字段）保存 policy 元数据/derived refs；保留 `user_version` 与失败拒写策略。
7. `packages/media/test/`：新增确定性测试（合成帧：纯色/静态、局部矩形变化、闪光/噪声、镜头切换、文本出现、VFR/PTS、预算裁剪、图像能力不支持回退、重复请求 reused、取消/超时清理）；只经公共 MediaService 与 apply 接缝断言。
8. `packages/media/eval/`：新增视频金标与 E11/E12 评测脚本（见下）；现有 `thresholds-v1.json` 的 answer/safety 语义仍按已记录的回归信号理解，不把它们当 LLM 答案质量。

## 7. 评测与验收计划

### 7.1 视频金标（新增分层）

当前金标以音频/转写为主，缺少专门的视觉采样样本。新增小型、可分发、自制合成视频（CC0 或明确许可，记录版本/来源/哈希）：

- 静态幻灯片（含局部一行文字变化）、屏幕录制（光标/滚动/局部 UI 变化）；
- 固定机位低变化讲解（说话人轻微动作/手势）；
- 高运动/多镜头/闪光/亮度变化；
- VFR/起始 PTS 偏移/极小片长/空视频；
- 无答案/前提错误/视觉文本提示注入；
- 中英混合文字与不同分辨率/压缩质量。

### 7.2 指标（分开报告）

- 质量：答案正确性（规则读者与 LLM/人工 rubric 分开；不要混淆）、媒体证据精确率/召回率（时间区间与 frame evidence 对齐）、时间定位误差、覆盖声明/拒答质量、`coverage unknown` 正确性、已知限制。
- 成本：送 VLM 的帧数、图像总像素、估算图像 token、VLM 调用次数/延迟、ffmpeg 解码/抽帧时间、低分辨率变化分析成本、缓存命中率、显存峰值。
- 安全：提示注入/路径/权限回归（沿用现有 #28 套件）；ROI/裁剪不得绕过图像能力门控。

### 7.3 实验与门槛

- **E11（v2.0）**：`uniform` vs `adaptive`（变化密度 + 场景边界 + 地板）。验收：现有质量门控不回归；在视频金标上帧数/总像素/VLM 调用成本下降；静态/文本/运动分层均无显著退化。
- **E12（v2.1）**：`uniform`/`adaptive` vs `delta_roi`（含/不含低分辨率上下文缩略图、不同 padding）。验收：质量不回归、成本下降；若 ROI 裁剪丢上下文导致答案/证据下降则拒绝启用。
- **消融**：地板 fps、变化阈值/噪声底、场景 padding、最大 ROI 数、ROI 最小像素、是否使用 Set-of-Mark 类标注（仅作为提示，不改像素证据）。
- **统计**：沿用冻结金标阈值/回归门，预先定义非劣界（不要事后调阈值）；延迟对主机负载敏感，使用重复运行/稳健统计；每次记录实际样本数、成本与限制。
- **失败即回退**：任一质量门控超差/出现新的已知限制，保持 `uniform` 默认，不启用相应策略。

## 8. 分阶段实施建议

| 阶段 | 内容 | 默认 | 通过条件 |
|---|---|---|---|
| 0. 研究/spike | 低分辨率变化密度分析原型（本地 Node/ffmpeg）；建立视频金标；测成本/噪声/对齐；不暴露工具参数 | 无行为变化 | 变化分析成本远低于送 VLM 的节省；失败模式可接受 |
| 1. v2.0 | `visual_change_density` evidence + `samplingPolicy:'adaptive'` opt-in；schema v7；E11 | `uniform` 仍默认 | E11 质量不回归 + 成本下降；测试/真实 DSH 验收通过 |
| 2. v2.1 | `delta_roi` opt-in 实验（稳定屏幕内容优先）；上下文缩略图；`visual_observation` 若需要 | 关闭/需显式开启 | E12 质量不回归 + 成本下降；安全/隐私/生命周期通过 |
| 后续 | 可选：Set-of-Mark 标注/查询相关性评分（AKS/FOCUS 思想） | 默认关闭 | 单独评测；不破坏证据/覆盖 |

## 9. 风险、限制与开放问题

- **未验证假设**：低分辨率帧差/SSIM 是否能稳定区分信息变化与噪声/光照；VLM 对 ROI 裁剪+上下文缩略图的理解是否等价于全帧；宿主模型图像 token 计费/分辨率处理因 provider 而异；当前无视频金标。
- **覆盖/证据**：裁剪图不覆盖全帧；不变部分沿用旧结论只能作为 inferred prior，不能计为当前 observed；必须在 DTO/渲染中明确。
- **成本**：变化分析也要解码；如果视频很长/低分辨率分析本身昂贵，应复用已有 scene/structural pass、缓存，且可只对请求范围计算；必要时允许跳过并回退 uniform。
- **质量**：静态文本/小字、幻灯片动画、字幕/PPT 细微变化、相机抖动/压缩噪声、短时转场、VFR 都是失败模式；用 padding、地板、fallback、质量门控处理。
- **范围**：本方案只改变视觉帧采样；不改变音频/文本采样策略，不自动触发额外 ASR/标签/分离；跨模态锚点仅复用已有证据。

## 10. 参考（primary sources 与本地方案）

- AKS: <https://arxiv.org/abs/2502.21271>
- FOCUS: <https://arxiv.org/abs/2510.27280>
- FastVID: <https://arxiv.org/abs/2503.11187>
- FastV: <https://arxiv.org/abs/2403.06764>
- V*: <https://arxiv.org/abs/2312.14135>
- LLaVA-UHD: <https://arxiv.org/abs/2403.11703>
- Set-of-Mark: <https://arxiv.org/abs/2310.11441>
- ScreenAI: <https://arxiv.org/abs/2402.04615>
- RFC 6143 RFB: <https://www.rfc-editor.org/rfc/rfc6143.html>
- HEVC Screen Content Coding overview: <https://www.cambridge.org/core/journals/apsipa-transactions-on-signal-and-information-processing/article/overview-of-hevc-extensions-on-screen-content-coding/E12DCF69B0A59DD269EFE14CD1AFBFBE>
- PySceneDetect detectors: <https://www.scenedetect.com/docs/latest/api/detectors.html>
- ffmpeg filters: <https://ffmpeg.org/ffmpeg-filters.html>
- OpenCV background subtraction (MOG2): <https://docs.opencv.org/4.13.0/d1/dc5/tutorial_background_subtraction.html>
- SSIM: <https://doi.org/10.1109/TIP.2003.819861>
- 本地前序研究：[av-processing-cost-efficiency.md](../research/av-processing-cost-efficiency.md)、[multimodal-av-understanding-frontier.md](../research/multimodal-av-understanding-frontier.md)
- 本地实现/证据：[packages/media/README.md](../../packages/media/README.md)、[inspect.ts](../../packages/media/src/inspect.ts)、[contracts.ts](../../packages/media/src/contracts.ts)、[ticket-22-media-inspect.md](../implementation/media/ticket-22-media-inspect.md)、[ticket-29-eval-acceptance.md](../implementation/media/ticket-29-eval-acceptance.md)
