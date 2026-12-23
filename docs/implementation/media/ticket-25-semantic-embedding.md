# 工单 #25 实现说明：本地语义检索（embedding 索引、重建与模型切换）

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：已实现；合并当前集成 tip（含 #22 `media_inspect`、#23 匿名说话人/对齐）后离线契约/宿主测试 87/87 通过；真实本地 CLAP q8 适配器固定样本验收 20/20 检查通过（只做真实适配器/单样本验收，不是质量基准）。
- 对应：GitHub #25；父规格 #16（dsh-copilot-media v1）
- 分支：`ticket-25-semantic-embedding`
- 真实适配器证据：[ticket-25-semantic-embedding-evidence.json](./ticket-25-semantic-embedding-evidence.json)（由 `packages/media/eval/ticket-25-embedding.mjs` 生成；不含模型/运行时的本机绝对路径）。
- 固定夹具：`phase0b/fixture/master48k.wav`（10.24 s 合成 TTS 语音 + 440 Hz 正弦音 + 白噪声 + 静音，SHA-256 `bf74ceeed860a1a9a73c30ed00e19f1dff61718e12de868933ee769fe6ca3a6a`）。

## 1. 交付结果（按验收标准）

| 验收面 | 实现 |
| --- | --- |
| 本地 embedding 适配器（可注入） | `MediaEmbeddingAdapter` 公共接缝：`info`（id/version/model/modelVersion/modelSha256/dimension/textVersion/dtype/provider/backend/batchSize）、`prepare()`、`embedText()`、`embedAudio()`、`dispose()`。CI 只注入确定性假 embedder；生产 `createLocalClapEmbeddingAdapter` 使用阶段 0B 选定的组合 `ClapModel` q8（`onnx/model_quantized.onnx`、512 维 `audio_embeds`/`text_embeds`），本机实测 DirectML 显式 `deviceId: 1`；DirectML 不可用/初始化失败时按请求回退同一模型的本地 CPU。`allowRemoteModels=false`：不访问云端 embedding API、不隐式下载模型。 |
| 记录模型/版本/维度/文本版本/批次 | 每个查询/搜索结果 `retrieval.embedding` 与 `embeddingIndex.model` 带完整身份；索引元数据保存 model_json、维度、text_version、dtype、provider、backend、batch_size、签名与 builtAt；每个向量行保存 `batch_size`（实际前向批次）。身份缓存键为 provider/backend/dtype/model/modelVersion/modelSha256/dimension/textVersion 的 SHA-256（`mediaEmbeddingIdentityKey`）；batch 不入键但被记录。 |
| 向量索引是派生视图 | SQLite schema v5（迁移 `media-embedding-index-v5`）新增派生表 `media_embedding_index_meta`、`media_embedding_vectors`（主键 `media_id,evidence_id,embedding_key`，外键指向权威 `media_evidence`，随媒体删除级联）。向量行只保存 evidence ID、输入哈希、文本版本、维度、批次与向量 JSON，不复制或改写媒体证据。公开维护 API：`getEmbeddingIndexStatus(mediaId)`、`rebuildEmbeddingIndex(mediaId)`、`dropEmbeddingIndex(mediaId)`；不新增工具。 |
| 缺失/损坏报告与重建 | 检索前校验派生索引身份、期望证据集、每行输入哈希/维度/向量内容与元数据签名。缺失（`missing`）、过期（`stale`，含新增证据导致的增量缺失）、损坏（`corrupt`）、模型/后端变化（`model_changed`）分别报告；缺失/损坏/版本不符自动全量重建，新增证据自动增量只嵌入缺失文档。损坏的向量/元数据可重置派生表后重建；任何重建都不修改权威证据，失败不丢权威证据。 |
| 语义与混合排序 | `media_search` 新增可选 `mode: 'lexical' | 'hybrid' | 'semantic'`（默认 `hybrid`）。`lexical` 保持 #21 的确定性词法评分不变；`semantic` 按阈值内余弦排序；`hybrid` = `0.65 × lexicalScore + 0.35 × semanticNorm`（权重可配）。`semanticNorm = clamp((cosine + 1)/2, 0, 1)`，只有 `cosine ≥ embeddingMinCosine`（默认 0.30，可配，未标定）才进入语义候选。每个命中新增 `lexicalScore`/`semanticScore`/`semanticCosine`，`matchReason` 说明词法/语义/混合来源。 |
| 结构化过滤先于排序 | 时间范围（半开区间相交）、模态先在候选/排序之前过滤；`speakerId`/`label` 与 speaker/audio_event/music/embedding 模态过滤在本基线仍按 #21 契约诚实返回 `MEDIA_NOT_IMPLEMENTED`，待 #23/#24 合并后接入同一过滤点（合并集成 tip 时保留并整合其字段）。 |
| 有界、去重、可解释、证据 ID、覆盖说明 | 每条证据 ID 在词法+语义合并时只出现一次（Map 合并）；`limit` 1–20、`maxChars` 120–4000 与 #21 相同，截断返回 `truncated/continuation`；`total` 为去重后的候选数。`coverage`/`coverageStatement`/`coverageUnknown` 保持 #21 语义：无命中只表达“已索引范围没有命中”，覆盖不完整时绝不称“没有发生”。`retrieval` 记录请求/有效模式、降级原因、候选计数、权重、阈值与索引状态。 |
| 模型切换绝不混用 | 查询只读取 `embedding_key === 当前身份键` 的向量；身份键不同（模型/版本/哈希/维度/文本版本/dtype/provider/backend）即 `model_changed`，旧向量被忽略而非参与排序；下一次 semantic/hybrid 检索或 `rebuildEmbeddingIndex` 触发全量重嵌入并在同一事务替换全部旧向量。不同后端的同模型文件同样被视为不同向量空间（phase 0B 实测 CPU 与 DML 数值不逐位一致）。 |
| 降级与可重试 | 无 adapter → `embedding_not_configured`；`embeddingEnabled:false` → `embedding_disabled`；缺失/损坏索引重建失败、embedder 抛错、无效维度、超时/超预算、查询嵌入失败 → `retrieval.degraded:true`、`effectiveMode:'lexical'`、稳定 `degradedReasons`，返回原有词法命中与旧评分，不抛异常、不改权威证据、不标假成功。嵌入在检索/显式重建时按需计算，失败后下一次检索/重建自动重试。`embeddingMaxDocsPerSearch` 限制单次检索需要嵌入的文档数（超限在嵌入前降级）；`embeddingSearchTimeoutMs` 限制嵌入阶段（受宿主剩余预算约束）。 |
| 无命中规则 | 保留 #21 的所有无命中/覆盖语句；语义/混合模式下完整覆盖时也只说 “not proof that a topic was never mentioned”。语义候选为空不等同于证据不存在。 |
| 恰好五个工具 / 无 UI / 无 memory / 无云 | 仍只有 `media_open/media_overview/media_search/media_read/media_inspect` 五个；`media_search` 参数/输出 schema/renderer 增加 `mode`、`retrieval`、`embeddingIndex` 与语义字段；没有新增工具、记忆写入、Session 事件、系统提示注入、播放器或配置 UI 写操作。 |

## 2. 实现细节

### 2.1 派生向量索引（schema v5）

- 迁移 `media-embedding-index-v5`：`media_embedding_index_meta`（media_id PK、index_id/version、schema_version、embedding_key、model_json、dimension、text_version、dtype、provider、backend、batch_size、document_count、signature、built_at）与 `media_embedding_vectors`（media_id FK、evidence_id FK、embedding_key、input_kind、input_hash、text_version、dimension、batch_size、vector_json、created_at；主键 `(media_id,evidence_id,embedding_key)`）。`deleteMedia` 会级联清理派生表；若派生表损坏，删除媒体时先重建空派生表再删权威行，权威证据照常清理。
- 可嵌入的“证据文档”只来自权威 interval 证据中携带文本的 `speech/audio_event/music` 行：优先 `payload.text`，否则 `payload.label` / `payload.labels` / `caption` / `description` / `summary`（label 与 text 同时存在时拼接）。每个文档的 `input_hash = sha256('text\\0' + text)`；签名 `mediaEmbeddingSignature` 覆盖全部 evidence ID、输入哈希与向量 JSON。没有可提取文本的证据不生成嵌入文档（不代表不存在）。
- **当前索引视图使用文本塔**（CLAP joint space 的 text tower）嵌入证据文本与查询文本。适配器的 `embedAudio()` 已实现、由真实验收直接调用并验证仍有 512 维音频嵌入、音频→音频余弦矩阵与批次记录；但默认证据索引不把音频嵌入与文本查询混在同一候选里（phase 0B 显示 raw text→audio 检索不可靠）。这个边界在 `getEmbeddingIndexStatus.note`/文档明确说明。
- 检索前的索引校验在 `MediaService` 内经 store 公共方法完成；不暴露 SQLite 句柄。全量重建在一个写事务中替换该媒体所有向量与 meta；增量只 upsert 缺失 evidence 的向量并更新 meta 签名/构建时间。写入失败不会回滚或触碰权威 `media_evidence`/`media_coverage`；下一次检索/显式重建重试。当前实现是检索时按需同步重建，不申请后台 GPU 作业或常驻 worker。
- 与 #21 的 FTS 索引相互独立：`index` 仍报告 `media-search-fts5` 的校验/重建；`embeddingIndex`/`retrieval.embeddingIndex` 报告向量索引状态。

### 2.2 本地 CLAP 适配器

- 文件：`packages/media/src/embedding.ts`。`createLocalClapEmbeddingAdapter(options)` 惰性加载；`prepare()` 首次加载 `@huggingface/transformers` 的 `AutoProcessor`/`AutoTokenizer`/`ClapModel`，设置 `cacheDir`、`allowRemoteModels=false`、`allowLocalModels=true`，从本地 cache 读取阶段 0B 固定的 `Xenova/larger_clap_music_and_speech`（revision pin 在清单/常量中）。构造时通过 `createRequire(moduleRoot/package.json)` 解析运行时模块，因此不把 300+MB 的运行时依赖塞进本包 lockfile；真实验收复用 `C:/Users/ellio/.dsh/media-spike/phase0b/npm` 与 `phase0b/models/hf` 的既有本地缓存。
- 设备选择：默认 `auto`（先尝试 DirectML，`session_options.executionProviders=[{name:'dml',deviceId:1}]`；失败则加载同一 q8 组合模型到 CPU），也可显式 `device:'cpu'|'directml'` / `dmlDeviceId`。注意不硬编码“DML=独显”：deviceId 默认 1 来自阶段 0B 本机实测（DXGI 0 是核显且更慢），可通过配置/环境变量覆盖；CPU 回退只在初始化失败时发生，且 backend 会反映在 `info` 与缓存键里（因此不会混用 DML/CPU 向量）。GPU 操作经共享 mkdir 排他锁（默认插件 cache 下，可用 `DSH_MEDIA_GPU_LOCK_DIR` 指向 `C:/Users/ellio/.dsh/media-spike/gpu.lock` 与 Whisper 串行）；`dispose()` 释放模型并清除引用。未启动子进程或 HTTP 服务。
- 组合模型一次前向需要 text + audio 输入（实测缺 `input_features` 报 “Missing the following inputs”）。`embedText(texts)` 用真实 tokenizer 批处理（默认 batch 4）并配零音频占位 `input_features`（1 s 48k 零音频，仅用于触发组合图），读取 `text_embeds`；`embedAudio(path, streamIndex, startMs, endMs)` 用 ffmpeg（绝对路径、argv 数组、无 shell、超时/Abort）抽取 ≤10 s 的 48 kHz 单声道 f32le，经 `AutoProcessor` 后读取 `audio_embeds`。输出必须为有限数值；服务层再次验证向量长度等于 model info.dimension（512）并规范化 -0。
- 发现顺序：`MediaDependencies.embeddingAdapter` 显式注入优先；否则 `createManagedEmbeddingAdapter(dataDir, env)` 仅在 `DSH_MEDIA_EMBEDDING_MODULE_ROOT` 与 `DSH_MEDIA_EMBEDDING_CACHE_DIR`/`DSH_MEDIA_EMBEDDING_MODEL_DIR` 存在且本地 repo 的 `config.json`/`tokenizer.json`/`preprocessor_config.json`/`onnx/model_quantized.onnx` 文件存在时构造真实 adapter。没有隐式下载；缺失 → 未配置 → 词法降级。环境变量：`DSH_MEDIA_EMBEDDING_MODULE_ROOT`、`DSH_MEDIA_EMBEDDING_CACHE_DIR`、`DSH_MEDIA_EMBEDDING_MODEL_DIR`、`DSH_MEDIA_EMBEDDING_DEVICE`（`cpu`/`dml`/`directml`/`auto`）、`DSH_MEDIA_EMBEDDING_DML_DEVICE_ID`、`DSH_MEDIA_EMBEDDING_BATCH_SIZE`、`DSH_MEDIA_GPU_LOCK_DIR`。
- 文本版本当前为 `clap-larger-music-and-speech-tokenizer-truncation-v1`（CLAP tokenizer/truncation 文本处理版本）；模型/版本/哈希/维度/dtype/provider/backend 都进入身份键。真实验收的 backend 为 `directml`（deviceId 1）。

### 2.3 检索与降级

- `MediaSearchInput.mode` 默认 `hybrid`（`MEDIA_EMBEDDING_DEFAULT_MODE`）。`lexical` 不接触任何 embedder/向量索引（`retrieval.embedding=null`、`queryEmbedded=false`）。
- 语义阶段流程：`prepare` → 读取有效身份（校验所有字段与 sha256/dimension/batch 范围）→ 校验/增量/全量重建派生索引 → 嵌入查询 → 对当前范围与结构化过滤后的候选计算原始余弦 → 阈值过滤 → 融合/排序 → 按 limit/maxChars 有界输出。若嵌入器在阶段中改变身份（`info` 变化）→ `embedding_identity_changed`，不写入混合空间的向量。
- 打分与解释（默认值）：
  - 词法分 = #21 公式：`0.70 × matchedTerms/queryTerms + 0.20 × phraseMatch + 0.10 × min(1, occurrences/5)`，6 位小数。
  - 语义：`cos = cosine(queryVector, evidenceVector)`，仅当 `cos ≥ embeddingMinCosine`（默认 0.30）；`semanticNorm = clamp((cos+1)/2, 0, 1)`。
  - `hybrid`：`score = round6((1-w) × lexicalScore + w × semanticNorm)`，`w=embeddingSemanticWeight` 默认 0.35；仅词法命中且语义未过阈值时按 `(1-w)×lexicalScore` 计语义分为 0。`semantic`：`score = semanticNorm`。
  - 每个命中带 `lexicalScore`（纯语义命中为 null）、`semanticScore`（未获语义贡献为 null）、`semanticCosine`、`matchReason`；`semantic` 模式下即使排名按余弦，词法若命中仍报告 `lexicalScore` 并在 matchReason 里注明 “also lexical …”。
  - 语义候选与词法候选按 evidenceId 合并去重；`total`/`truncated` 基于去重后集合。
- 结构化过滤：`inStructuredScope(row)` 在候选进入任何评分前检查 interval 证据、请求时间范围相交与模态过滤（speech/transcript 归一）；因此范围外的证据 ID/文本/向量不会进入结果或计数。未来 speaker/label 字段接入同一前置过滤点。
- 降级报告：`retrieval { requestedMode, effectiveMode, degraded, degradedReasons, queryEmbedded, lexicalCandidates, semanticCandidates, mergedCandidates, weights, minCosine, embedding, embeddingIndex, note }`；`degradedReasons` 取值：`embedding_disabled`、`embedding_not_configured`、`embedding_prepare_failed`、`embedding_budget_exceeded`、`embedding_timeout`、`embedding_failed`、`embedding_query_failed`、`embedding_invalid_output`、`embedding_identity_changed`、`embedding_index_unavailable`。降级时 `effectiveMode='lexical'`、`queryEmbedded=false`、`weights=null`、`minCosine=null`，原有词法 `score`/`matchReason` 保持 #21 精确值，`coverageStatement` 保持原有词法措辞。若可选嵌入阶段耗尽整个调用预算并降级，已算出的词法结果仍返回（不会把降级变成预算异常）；其他情况仍遵守宿主取消/预算检查（取消传播 `MEDIA_CANCELLED`）。
- 单次检索的嵌入预算：`embeddingMaxDocsPerSearch` 默认 500（若需要嵌入的文档数超限，嵌入前即降级为 `embedding_budget_exceeded`）；嵌入阶段总时限 `embeddingSearchTimeoutMs` 默认 60 s（同时受宿主剩余预算约束；超出→`embedding_budget_exceeded` 或 `embedding_timeout`）。显式 `rebuildEmbeddingIndex` 不受单次检索文档数预算限制（仍遵循宿主信号/预算）。
- 公共 API 类型：`MediaEmbeddingAdapter`、`MediaEmbeddingModelInfo`、`MediaEmbeddingIndexModelInfo`、`MediaEmbeddingIndexInfo`、`MediaEmbeddingIndexStatus`、`MediaEmbeddingIndexDropResult`、`MediaSearchRetrieval`、`MediaSearchMode`、`MediaSearchDegradedReason`。配置新增 `embeddingEnabled`(true)、`embeddingSemanticWeight`(0.35)、`embeddingMinCosine`(0.30)、`embeddingMaxDocsPerSearch`(500)、`embeddingBatchSize`(4)、`embeddingSearchTimeoutMs`(60000)。运行时状态 `capabilities.semanticSearch` 动态反映“启用了 embedding 且注入了本地 adapter”，`getEmbeddingIndexStatus` 在禁用/未配置时仍可读取 storedModel 诊断信息。

## 3. 自动测试（全部经 MediaService / apply 接缝；无网络/真实模型）

命令与结果（2026-12-23，本 worktree 因 node_modules junction 直接调用 tsc/node）：

```sh
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json --noEmit
node --test packages/media/test/*.test.mjs
# tests 87 / pass 87 / fail 0
```

合并 #22/#23 后原有 81 项（#19/#20/#21/#22/#23/#26）全部保持通过（schema v5 期望）＋ #25 新增 6 项：

- `test/embedding.test.mjs`（5 项，MediaService 主接缝 + 真实临时 SQLite/WAV + 确定性假 embedder）：
  1. 语义/混合排序：默认 hybrid、显式 lexical/semantic、已知向量手工计算余弦/归一化/融合权重期望、逐字段解释（lexicalScore/semanticScore/semanticCosine/matchReason）、去重、limit 截断、时间/模态结构化过滤先于排序、阈值过滤、无命中覆盖语句、模型/版本/维度/文本版本/批次/索引状态、不能从结果泄漏路径/内部表名、检索不改变权威计数也不触发 ASR。
  2. 派生索引生命周期：缺失报告、drop 只删派生向量、drop 后自动重建、显式 full rebuild、篡改派生 `vector_json` 检测为 `corrupt` 并重建、证据/覆盖/任务/请求计数始终不变；embedder 证据批失败 → 词法降级且可重试；查询超时 → 降级但新索引已诚实报告 ready。
  3. 模型/后端切换与增量：先在 2 段转写上建 2 文档索引；新增 4 段转写使索引 stale，下一次只嵌入 4 个缺失文档（reused=2）；关闭后用不同模型打开同一 SQLite → `model_changed`、旧向量不被检索、下一次搜索全量重嵌入 6 个并清掉旧 key 向量；同模型不同 backend 仍视为不同向量空间并重嵌入。
  4. 降级：无 adapter（embedding_not_configured）、`embeddingEnabled:false`（embedding_disabled，不调用 embedder）、`embeddingMaxDocsPerSearch` 超预算（嵌入前降级、显式重建后可工作）、adapter 抛 `MEDIA_BUDGET_EXCEEDED`；全部保留纯词法评分并给出显式降级状态/说明；`rebuildEmbeddingIndex` 无 adapter 抛 `MEDIA_UNAVAILABLE`；非法 mode 为 `MEDIA_INVALID_INPUT`。
  5. 合并 #23 后的说话人过滤：注入假 diarizer 生成匿名轮次/对齐；`speakerId` 与 `modalities:['speaker']` 过滤在词法评分与语义余弦之前生效（semanticCandidates 为 0 且索引仍完整构建 6 个文档）；语义命中携带 `speaker` 注解；冲突/未分配/不匹配说话人被排除；`speakerCoverage`/`speakerCoverageStatement` 存在且不改变证据；非法真实姓名式 speakerId 仍为 `MEDIA_INVALID_INPUT`。
- `test/embedding-host.test.mjs`（1 项，apply(ctx, config) 薄宿主接缝）：仍恰好五个工具；`media_search` 参数含 mode 枚举；hybrid/semantic/lexical 经真实工具 execute 与输出 schema 校验；renderer 输出 Retrieval/Semantic index/语义分/模型维度/文本版本/批次；非法 mode 结构化错误；无 adapter 时输出 DEGRADED(embedding_not_configured) 与“lexical results retained”；不含路径。

更新：`test/host-wiring.test.mjs`/`test/service.test.mjs`/`test/speech-adapter.test.mjs` 的 schemaVersion 期望 → 4；`eval/ticket-21-fts-search.mjs` 的 schemaVersion 期望 → 4。

## 4. 真实适配器固定样本验收（手动、非 CI）

命令：

```sh
node packages/media/eval/ticket-25-embedding.mjs --report docs/implementation/media/ticket-25-semantic-embedding-evidence.json
```

2026-12-23 实际运行（本机 Node v26.14.0 win32 x64；**未**在此工单重跑 Electron 集成，Electron 44 的 CLAP 数值见阶段 0B 记录）：**20/20 checks passed，ok=true，backend=directml，deviceId=1**；使用既有本地 cache/model（无下载、无网络），结束后 `adapter.dispose` 与 `service.close` 成功、GPU 锁目录已释放（`gpuLockReleased=true`）。关键观测（单次观测，含桌面噪声，不是 SLA）：

- 模型加载（processor+tokenizer+DML 会话+warmup；合并 #22/#23 后在最终分支复跑）：19,714 ms。5 条文本查询（batches [4,1]）1,993 ms；文本嵌入 5×512 维、有限非零。
- 音频塔对固定 10.24 s master 的 5 个切片（speech/tone/noise/silence/master）各产出 512 维向量，1,670–2,241 ms/次；全部单位范数，向量摘要与时间/区间记录在证据 JSON。
- **封闭 4 类 synthetic 标签查询 top-1：3/4 正确**：tone→tone (cos 0.523426)、white noise→noise (0.3706)、silence→silence (0.51472)；**“a person speaking a sentence” top-1 落到 master 混合片段 (0.273685) 而不是 speech 片段**，`music` 查询没有真值（夹具无音乐）最高为 silence (0.295659)。这复现了阶段 0B 的警告：raw free-text CLAP 余弦在单样本上不可靠，不能单独当检索器/标签器。
- 设计响应：默认 `hybrid`（词法权重 0.65 为主），语义候选必须过可配阈值（默认 0.30）；无 adapter/被关闭/超预算/失败/索引不可用都显式降级到 #21 的纯词法排序，永不把弱余弦当结论。把阈值从试跑时的 0.20 提到 0.30 的真实依据：0.20 时固定样本上的 “white noise static.” (cos 0.242) 与 “Silence.” (cos 0.207) 会以 semantic-only 命中混入 “watering plants on the balcony” 的结果；0.30 时只剩词法命中的 speech 片段（同时保留语义支持 cosine 0.465699）。阈值仍只是未标定的保守起始值，不是质量承诺。
- **经 MediaService（真实 adapter + 假 probe/确定性假转写器）**：固定夹具 10,240 ms 的 4 段合成转写 → `media_search({query:'watering plants on the balcony', mode:'hybrid'})` 返回 1 条命中（startMs=0，词法分 0.66、语义 cosine 0.465699、semanticScore 0.73285、融合分 0.685497，`matchReason:'hybrid; lexical term match; matched 4/5 query term(s); semantic cosine 0.465699'`），`retrieval.degraded=false`、`weights {lexical:0.65,semantic:0.35}`、`minCosine:0.3`；索引 `state:'rebuilt', rebuildReason:'missing', embeddedNow:4, indexedDocuments:4`；模型信息含 512 维、q8、textVersion `clap-larger-music-and-speech-tokenizer-truncation-v1`、backend directml、batch 4、modelSha256 `111862…f191` 与 embeddingKey。搜索前后权威计数相同（assets 1 / streams 1 / evidence 6 / coverage 2 / tasks 1 / requests 1）。`dropEmbeddingIndex` 后状态 `missing`（indexed 0）且计数不变；再次 hybrid 搜索 `rebuilt / missing / embeddedNow 4` 并恢复同一命中；`service.close` 后 adapter disposed。
- 真实验收未做：Electron-as-Node 的 #25 复跑（阶段 0B 已记录 Electron 44 同一模型可运行）、真实 DSH 干净 profile 的 #25 新脚本（本工单的验收在 Node 下经真实 MediaService 公共接缝进行；未新增/修改 DSH profile/issue/label）、真实音乐/人声质量基准、长时/多说话人/噪声测试、真实模型切换（切换/后端变化由确定性假 embedder 测试覆盖；真实仅有同一模型一次构建/删除/重建）。无 Python/conda；未安装新依赖或改动 lockfile。

## 5. 限制与后续

- **运行时分发仍未闭环**：`createLocalClapEmbeddingAdapter` 通过 `moduleRoot` 加载本地安装的 `@huggingface/transformers`（含 `onnxruntime-node`），模型/processor/tokenizer/config 文件需要完整的本地 CLAP repo cache；#26 的 `clap-combined-q8` 固定清单目前只下载/校验单个 `model_quantized.onnx`，不等于已具备 processor/tokenizer/config 与 npm 运行时供给。本工单不隐式下载、不把运行时塞进 lockfile；生产启用需提供这些本地文件/环境变量（`DSH_MEDIA_EMBEDDING_MODULE_ROOT` + CACHE/MODEL_DIR），否则 embedder 未配置并按设计降级。真实验收复用阶段 0B 本地缓存。
- **索引只嵌入文本内容**：transcript 文本与 label 文本经 CLAP text tower；音频塔虽已实现/真实验收，但默认不把 audio 向量与文本查询混用（phase 0B 指出 text→audio 不可靠）。没有向量扩展（sqlite-vec），向量以 JSON 存在单文件 SQLite 派生表中，适合当前本地小规模；大规模性能未测。
- **默认阈值/权重是未标定起始值**，真实单样本显示 CLAP 原始 cosine 可能把噪声/静音排前；词法仍主导，语义只作受阈值限制的增强或用户显式选择的 `semantic` 模式。没有金标质量结论，不应把 fake embedder 的排序测试当作真实语义质量证明。
- **同步/按需**：没有后台 embedding job、进度或取消专用 API；重建在检索/显式维护调用内同步执行并遵循该调用的宿主 signal/预算。嵌入失败后的下一检索/重建即重试（未单独持久化失败计数）。
- **FP16/fp32 或其它后端**：未验证；模型/后端/dtype 变化都将视为新向量空间并触发全量重嵌入。CPU 回退路径在本工单的真实验收中没有被强制触发（本次 DML deviceId 1 成功）；在确定性测试和阶段 0B 的 CPU 数据支持下实现；如 DML 初始化失败应回退 CPU 并反映在 backend/embeddingKey。
- **#23/#24 集成**：完成时已合并 `bf6c6e9`（含 #22 `media_inspect`、#23 匿名说话人轮次/对齐/过滤）。#23 的 `speaker` 模态与 `speakerId` 过滤已接入本工单的 `inStructuredScope` 前置过滤点：词法候选与语义候选都在评分前过滤，语义命中带 `speaker` 注解与 `speakerCoverage`/`speakerCoverageStatement`，冲突/未分配绝不归属；新增专门回归测试见 §3 第 5 项。完成时 tip 尚未包含 #24（其分支已有提交但未合入 tip）；`label` 过滤仍按现有契约返回 `MEDIA_NOT_IMPLEMENTED`，文本嵌入派生已对 label 文本字段（`payload.label`/`labels`）预留，lead 合入 #24 时应在同一前置过滤点接入，不得绕过。
- 未做记忆写入、Session 事件/系统提示修改、播放器或新工具；未推送、未评论/编辑 issue/label。

## 6. 变更文件

- 新增：`packages/media/src/embedding.ts`（向量数学/身份键/文本派生 + 真实本地 CLAP 适配器 + 环境解析）、`packages/media/test/embedding.test.mjs`、`packages/media/test/embedding-host.test.mjs`、`packages/media/eval/ticket-25-embedding.mjs`、本说明与 `docs/implementation/media/ticket-25-semantic-embedding-evidence.json`。
- 修改：`packages/media/src/contracts.ts`（embedding adapter/索引/检索 DTO、配置、常量；`MediaRuntimeStatus.capabilities.semanticSearch:boolean`）、`src/store.ts`（schema v5 与向量表/级联；接在 #23 的 v4 之后）、`src/service.ts`（`searchMedia` 语义/混合/降级、索引校验/重建/drop/status/字段）、`src/tools.ts`（mode 参数、schema、renderer）、`src/index.ts`（导出与 adapter 装配）、`model-manifest.json` 的 `clap-combined-q8` 注记（如已更新，见下）、`packages/media/README.md`、根 `README.md`、`packages/media/locale/en.json`/`zh.json`、`client.js`（仅本地化能力文案）、`packages/media/package.json`（verify 脚本）、若干旧测试 schemaVersion 断言、`eval/ticket-21-fts-search.mjs` schema 期望。
- 合并：已合并 `feat/dsh-copilot-media-v1` 的 `6908caf`（#22 `media_inspect`）与随后 `bf6c6e9`（#23 匿名说话人/对齐/过滤）。冲突解决：当前 schema 为 **v5**：v3 含 inspect 表（#22），v4 是 `media-diarization-jobs`（#23），v5 是本工单的 `media-embedding-index-v5` 向量表；`service` 的字段/构造/close 同时保留 #22 的 inspect/frameExtractor、#23 的 diarizationAnalyzer 与本工单 embeddingAdapter，`searchMedia` 手工合并为：词法+可选语义/混合排序 + 匿名说话人前置过滤/注解/覆盖；contracts/tools/index/store 同时保留全部新类型、配置、依赖与工具 schema/renderer；README/client locale 合并各方文案；旧测试 schemaVersion 期望统一为 5。合并后 `node --test packages/media/test/*.test.mjs` = **87 pass / 0 fail**。
