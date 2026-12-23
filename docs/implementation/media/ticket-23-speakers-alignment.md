# #23 匿名说话人轮次、转写对齐与按说话人过滤 —— 实现与验收记录

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 日期：2026-12-23（Asia/Shanghai）
- 分支：`ticket-23-speakers-alignment`
- 父规格：#16 `dsh-copilot-media`
- 状态：实现与离线确定性测试完成；真实阶段 0A 固定样本验收通过（见第 4 节）。

## 1. 交付内容

- **匿名说话人轮次媒体证据**（`modality='speaker'`, `kind='speaker_turn'`）：可注入 `MediaDiarizationAnalyzer` 接缝；服务校验结果后按首次出现顺序把分析器局部聚类 id 映射为 `SPEAKER_01` 这样的匿名标签，产生带流、左闭右开区间、置信度、`observed` basis、分析器 id/版本/模型/runId/paramsHash 的不可变证据。turn payload 明确 `anonymous:true, identityBound:false`。没有任何画面人物、真实姓名或身份绑定。
- **独立对齐媒体证据**（`modality='alignment'`, `kind='speaker_alignment'`）：每条转写片段在每个 diarization run 下产生一条独立、`inferred` 的对齐证据。记录 `transcriptEvidenceId`、候选 `turnEvidenceIds` / 每个候选的 `turnEvidenceId`/`speakerId`/`overlapMs`/`confidence`、`method:'time_overlap_v1'`、总体 confidence、`analyzer id/version/paramsHash/runId`；`derivedFrom` 同时包含转写 id 与所有重叠轮次 id。对齐只追加新证据，不修改转写或说话人轮次证据。
- **对齐判定（`packages/media/src/speakers.ts`）**：候选 confidence = 该轮次与转写区间的重叠毫秒 / 转写区间毫秒（分析器分数，不是校准概率）。每个说话人取其所有重叠轮次的并集覆盖率；仅当 `overlapMs >= speakerMinOverlapMs`（默认 100）且 `confidence >= speakerMinAlignmentConfidence`（默认 0.25）才材料化。无材料化候选 → `unassigned`（`no_overlap` 或 `low_confidence`）；两个或以上材料化说话人 → `conflict`（`multiple_speakers_overlap`，`speakerId:null`）；唯一材料化说话人 → `assigned`。冲突与未分配从不被强行归属。
- **读/检索/概览**：
  - `media_read` 返回 speaker turn 与 alignment 证据行（可用 `modalities:['speaker']` / `['alignment']` 单取），并在每条转写行附加最新的人匿名 `speaker` 注解（`status`/`speakerId`/`speakerIds`/`turnEvidenceIds`/`alignmentEvidenceIds`/`method`/`confidence`/`reason`）；`speakerAnalysis` 与 `speakerCoverage` 随结果返回。
  - `media_overview` 返回 `semantic.speakers`（匿名轮次）、每条 `semantic.speech` 的 `speaker` 注解、`semantic.speakerAlignments`、`speakerConflicts/speakerUnassigned/speakerNotAnalyzed` 计数、`speakerCoverage` 与 `speakerAnalysis`。
  - `media_search` 支持 `speakerId:'SPEAKER_01'`（仅匿名标签格式，真实姓名样式 → `MEDIA_INVALID_INPUT`）与 `modalities:['speaker']` / `['speech','speaker']` / `['transcript','speaker']`。只有最新对齐为 `assigned` 且标签匹配的转写命中；`conflict`/`unassigned` 永不匹配。词法评分、排序、短引文、输出预算和原有 `coverageStatement` 覆盖措辞保持不变（过滤只应用于同一排序结果）。新增 `speakerCoverage` 与 `speakerCoverageStatement` 表达说话人分析覆盖；无命中时明确“仅索引范围无命中/覆盖未知”并说明冲突未归属不是“从未说话”的证明。
  - 工具输出纯文本渲染也显示匿名轮次、转写说话人注解、CONFLICT/UNASSIGNED 与对齐 evidence id。工具面仍严格五个 `media_*`，没有第六个工具。
- **后台任务与幂等**：schema v4 新增 `media_diarization_jobs`（显式迁移 v1→v4，仍单文件 SQLite）。任务幂等键 = 内容哈希 + 分析器 id/version/model + paramsHash + 音频流 + 范围；同版本自动/显式重跑复用同一 job，不重复追加证据；新 version/model/params 产生新 job、新 turns、新 alignments 与新的 `speaker` coverage，旧证据原样保留。`rerunSpeakerAnalysis(mediaId, {startMs?, endMs?, streamId?})` 是服务维护入口（不增加工具）；`listTasks()` 包含 `kind:'speaker_diarization'`；`cancelDiarizationJob(jobId)` 取消、`resumeDiarizationJob(jobId)` 续跑。取消/失败不落 turns/alignments/coverage。
- **降级**：无 diarizer（`diarizer-not-configured`）、diarizer 抛错（`diarization-failed` / `MEDIA_ANALYSIS_FAILED`）、取消、超时、或低音频/静音导致零 turns（`no-speaker-turns`）时，`speakerAnalysis.degraded=true` 且给出稳定 `degradedReason`/`diagnosticCode`/note；转写证据、转写覆盖、`media_search` 文本检索保持可用。转写晚于 diarization 完成时会与最新已完成 diarization run 对齐；diarization 完成时也会补对并发提交的转写（reconcile），不产生重复对齐。
- **不写 memory**：没有 memory 服务调用/目录写入（宿主接缝测试用 Proxy 哨兵断言零访问）。

## 2. 主要文件

| 文件 | 变更 |
| --- | --- |
| `packages/media/src/contracts.ts` | 新增 speaker/alignment 模态、`MediaDiarizationAnalyzer` 接缝与 DTO、speaker 配置/预算、`MediaSpeakerAnnotation`、`MediaReadSpeakerAnalysis`、rerun 类型、runtime diarization 状态与提示常量。 |
| `packages/media/src/speakers.ts` | 纯函数：匿名标签规范化、重叠对齐计算、alignment payload 与摘要。 |
| `packages/media/src/diarization.ts` / `diarization-worker.ts` | 真实 sherpa-onnx-node 2.0.4 CPU 适配器（可注入 libRoot/模型路径，ffmpeg 抽 16k mono f32le，独立 worker 进程；超时/取消经进程树清理），以及外部受控目录/可选已安装组件的发现。 |
| `packages/media/src/store.ts` | schema v4 迁移、`media_diarization_jobs` 读写、按插入序读取证据、任务计数。 |
| `packages/media/src/service.ts` | diarization jobs/取消/续跑/重跑、turn/alignment 证据生成、读/概览/搜索的注解与过滤、speaker 覆盖、降级、失败安全、并发补齐对齐。 |
| `packages/media/src/tools.ts` | 五个工具描述/参数枚举（读模态含 speaker/alignment）、search speakerId 行为说明、渲染 speaker turns/annotations/conflicts/unassigned/speaker coverage；无第六工具。 |
| `packages/media/src/index.ts` | 与 #22 `frameExtractor` 共存地注入 `diarizationAnalyzer`（默认 `createManagedDiarizationAnalyzer(dataDir)`），导出适配器。 |
| `packages/media/test/speakers.test.mjs` / `speakers-host.test.mjs` | MediaService 主接缝与 apply/工具接缝的确定性假 diarizer 测试。 |
| `packages/media/eval/ticket-23-speakers-alignment.mjs` | 固定样本真实分离器验收脚本（可 `--speech real|truth`）。 |
| `packages/media/model-manifest.json`、`packages/media/README.md`、根 README、locale/client 提示 | 说明 diarization 已接线但运行时包不由插件下载/随包；仍为可选组件，不把未提供运行时说成可用。 |

## 3. 自动化测试

命令与结果（2026-12-23，本 worktree；`node_modules` 为指向 C: 的 NTFS junction，直接调用编译器避免 pnpm unsafe-task-state）：

```sh
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json --noEmit
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
node --test packages/media/test/*.test.mjs
```

- 全套 `node --test packages/media/test/*.test.mjs`（合并当前集成 tip #22 `media_inspect` 后）：**81 pass / 0 fail**（合并前单独运行本票为 70 pass / 0 fail；原 64 项保持通过/按新行为更新旧“未实现”断言，新增 6 项；#22 的 11 项全部保持通过）。
- 新增确定性假 diarizer 覆盖：
  - 重叠：同一转写被两个说话人轮次实质覆盖 → 明确 conflict、两个候选 ID 均保留、`speakerId:null`；单个 turn 覆盖 → assigned；
  - 无重叠 → unassigned `no_overlap`；仅弱重叠（12% / 120ms）→ unassigned `low_confidence`；
  - 无语音/低音频：假 diarizer 返回零段 → job 完成、speaker coverage 记录、`degradedReason:'no-speaker-turns'`、转写保留且 unassigned；
  - 失败降级：假 diarizer 抛 `MEDIA_ANALYSIS_FAILED` → `speakerAnalysis.failed/degraded`、转写和 search 仍成功；
  - 说话人数变化：v1 两簇 → v2 三簇重跑；旧 turn/alignment 证据 ID 与内容保留，最新转写注解采用新版本标签；
  - 同版本重复读/显式重跑幂等；取消运行中 job 无部分证据；覆盖的 modalities / speakerId 过滤、冲突排除、排序保持、无命中覆盖措辞、无效标签输入；
  - 宿主接缝：恰好五个工具、输出 JSON schema 通过 `@deepseek-ai/dsh-tools` 校验、纯 render 显示 SPEAKER/冲突/未分配/对齐 evidence id、speakerId 过滤只返回 assigned 命中的 evidenceId、memory 哨兵零访问、无 memory 目录。

## 4. 真实固定样本验收（阶段 0A 选定分离器）

固定样本：`docs/implementation/media/fixtures/phase0a-fixed-speech-16k-mono.wav`（WAV PCM16 单声道 16 kHz，29,860 ms，SHA-256 `a3695580…e490143`，与 fixture truth 一致）；真值 4 个轮次/2 个合成 TTS 声音。

主验收记录：`docs/implementation/media/ticket-23-speakers-alignment-evidence.json`（`--speech real`，**44/44 检查通过**）。

运行命令：

```sh
node packages/media/eval/ticket-23-speakers-alignment.mjs --speech real --report docs/implementation/media/ticket-23-speakers-alignment-evidence.json
```

实测（单次，固定合成样本，不是性能/质量 SLA）：

- 真实运行时：`sherpa-onnx-node@2.0.4` CPU OfflineSpeakerDiarization，`pyannote segmentation 3.0 ONNX` + `3D-Speaker ERes2Net base zh-cn ONNX embedding`，`numClusters=-1, threshold=0.5, minDurationOn=0.3, minDurationOff=0.5, threads=4`；模型文件大小/SHA-256 与清单一致（segmentation 5,992,913 B / `220ad67c…e1079`；embedding 39,593,762 B / `f1ee61be…1498`）。真实 Whisper 路线同时运行：官方 whisper.cpp v1.9.2 CUDA 12.4 `whisper-cli.exe` + `ggml-large-v3-turbo-q5_0.bin`，使用 `C:\Users\ellio\.dsh\media-spike\gpu.lock` 互斥锁，由分析器在 finally 中释放。
- 真实分离输出：**8 个匿名轮次**（两簇），标注 `SPEAKER_01`/`SPEAKER_02`；与阶段 0A 的 8 段边界一致（318–3929、4722–7608、7928–8975、9683–13868、14257–16501、17294–22272、22660–26170、26828–29225 ms）。来源：`sherpa-onnx-node@2.0.4:pyannote-segmentation-3.0+3dspeaker-eres2net-base-zh-cn`，`sherpa-onnx-node OfflineSpeakerDiarization` 未返回分数 → 轮次 confidence=0 且 payload `confidenceProvided:false`（诚实表示未提供，不是 0 分高置信）。
- 近似帧 DER（250 ms collar，10 ms 步长，仅本合成样本诊断）：`0.115806`；聚类纯度 `1.0`；两簇；4 个真值轮次映射一致（raw 0→SPK_A，raw 1→SPK_B）。与阶段 0A 的 0.115415 的微小差异来自本次实现把秒级边界四舍五入到毫秒。
- 真实转写：8 段（0–3780、4680–7460、7960–8740、9700–13680、14280–16360、17300–22180、22640–25820、26820–29020 ms），中英文文本与 fixture truth 一致（检测语言显示 en，但中文文本保留，不是翻译）；语音分析 3597 ms、分离 12866 ms（合并当前集成 tip 后复跑；测量环境有其他并发工作，仅记录本次墙钟）。
- 对齐结果：8 条独立 alignment 证据（每条 transcript 一条），全部 `inferred`，`method:'time_overlap_v1'`，`derivedFrom` 含 transcript id 与对应 turn id；8 条转写全部 assigned（`SPEAKER_01` 的中文轮次、`SPEAKER_02` 的英文轮次），0 conflict / 0 unassigned；每条 turn/alignment 均经 `getEvidence` 读取验证：流、区间、匿名标签、confidence、basis、analyzer/model/version/runId/paramsHash 完整且 DTO frozen。
- 搜索过滤：真实转写中 `SPEAKER_01` 查询“大家”返回 1 条 assigned 命中（该转写 evidence id），`SPEAKER_02` 查询“Thanks”返回 1 条 assigned 命中；无交叉误配；未知 `SPEAKER_09` 返回 `no_hits`、`speakerCoverage.complete:true` 且给出“仅索引范围无命中、冲突/未分配不归属、不是从未说话证明”的覆盖措辞；搜索后权威计数不变。
- 幂等复读：再次 `media_read` 同范围不新增 evidence/coverage/task，仅新增一条请求记录（`reused:true`）。计时：语音 3597 ms、分离 12866 ms、read 墙钟 16587 ms（仅记录）。

补充记录：`docs/implementation/media/ticket-23-speakers-alignment-truth-speech-evidence.json`（`--speech truth`，**38/38 通过**）使用 fixture truth 的 4 条转写文本/时间戳作为确定性“语音”输入，仅用于隔离对齐验证；同一真实 sherpa 分离器仍运行，2 簇 / DER 0.115806 / 纯度 1.0 / 4 个真值轮次一致，4 条转写全部 assigned，8 个 turns。

### 复跑入口

```sh
# 真实 Whisper + 真实 sherpa 分离器（需要阶段 0A 外部受控制品与 GPU 锁可用；不访问网络）
node packages/media/eval/ticket-23-speakers-alignment.mjs --speech real --report docs/implementation/media/ticket-23-speakers-alignment-evidence.json

# 仅真实验收分离器 + fixture truth 文本（不加载 Whisper，不需要 GPU）
node packages/media/eval/ticket-23-speakers-alignment.mjs --speech truth --report docs/implementation/media/ticket-23-speakers-alignment-truth-speech-evidence.json
```

脚本默认从 `C:\Users\ellio\.dsh\media-spike\phase0a` 读取阶段 0A 外部受控制品；可用 `--phase0a-root` 或 `DSH_MEDIA_PHASE0A_ROOT` 指向其他受控目录。脚本在系统临时目录创建本次 SQLite/临时音频目录并在 finally 清理；证据 JSON 不含临时目录路径。脚本只走 `MediaService` 公共契约，不直接读私有表。

## 5. 限制与诚实边界

1. **运行时包不在 npm 依赖/下载清单内**：阶段 0A 只有 `sherpa-onnx-node@2.0.4` + `sherpa-onnx-win-x64` 的 npm 包与两个 ONNX 模型文件，模型可经 #26 可选组件下载/校验，但 `sherpa-onnx-node` 运行包没有受控的可再分发包/哈希清单，因此本票不把它加入 `package.json` 依赖或静默下载，也没有在真实 DSH profile 的插件目录自动安装；真实适配器需要操作员提供 `sherpa-onnx-node` 可解析目录（`DSH_MEDIA_DIARIZATION_LIB_ROOT` 或插件 node_modules 可解析）与两个 ONNX 模型（环境变量 `DSH_MEDIA_DIARIZATION_SEGMENTATION_MODEL`/`..._EMBEDDING_MODEL`，或已安装到 `dataDir/artifacts/component/...` 的固定文件名），外加 PATH 上的 ffmpeg。缺任一/未配置时运行状态 `diarization.configured:false`，读/概览结果给出 `speakerAnalysis.not_configured/degradedReason:'diarizer-not-configured'`，转写、FTS 检索与读取保持原样；不伪造说话人能力。
2. **模型置信度**：真实 sherpa 输出只有 cluster 与起止，不提供分数，所以真实轮次 confidence=0 且 `confidenceProvided:false`；`confidence` 字段始终存在并保持 [0,1]（分析器分数语义，非校准概率）。对齐 confidence 是时间重叠分数（覆盖转写的比例），不是概率；阈值 0.25 / 100ms 是可配置初值，未在真实会议/噪声/重叠语料上标定。
3. **标签范围**：`SPEAKER_NN` 在单个 diarization run（同一 analyzer/model/version/paramsHash 的完整分析范围）内按首次出现顺序确定性分配，并在该 run 的所有 turns/alignments 中稳定；跨不同参数/模型/版本的 rerun 是新 run，可能重新排序标签，旧证据保留旧标签，不声称跨 run 的生物身份一致。标签永不绑定画面人物、真实姓名、真实身份、声纹或外部人物库；写 memory 为零。
4. **重叠/低音频**：合成固定样本没有真实重叠说话人；冲突/低置信/无重叠/空结果由确定性假 diarizer 测试验证；真实分离器在低音频/静音下可能返回零段（本票不把“零段”当作失败，记录覆盖并标 degraded no-speaker-turns，不强行归属）。
5. **验证范围**：本票真实验收只在本地固定 WAV 上经 `MediaService` 跑真实 sherpa/Whisper/ffmpeg 公共契约，不带完整 DSH profile / Client 设置页 / 浏览器验收。合并当前集成 tip 后已保留 #22 的真实 `media_inspect`（81 项测试全过），本票未新增/修改抽帧行为或 UI；真实 DSH 的说话人 UI 未做（本票不新增 UI）。
6. **取消/超时**：真实 sherpa 适配器是独立 worker 子进程，超时/取消经 `runToolProcess` 的进程树 taskkill 立即终止，不是模型内部优雅中止；本票真实验收记录的是正常完成路径，取消由服务接缝 fake hanging diarizer 测试验证。超时/取消后无部分 turn/alignment/coverage 追加。
7. **不兼容旧 `media_search` 测试**：此前“speakerId/speaker modality 必返回 MEDIA_NOT_IMPLEMENTED”的断言已按本票实现更新为：合法匿名标签/模态可检索（无对齐时诚实 no_hits + speaker coverage unknown），真实姓名样式的 speakerId 返回 `MEDIA_INVALID_INPUT`；`label`/embedding/audio_event/music/visual 等仍未实现并继续诚实返回 `MEDIA_NOT_IMPLEMENTED`。原词法排序、短引文、覆盖措辞未改。
