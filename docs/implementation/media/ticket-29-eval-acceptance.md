# #29 分层内部金标、v1 阈值冻结与真实 DSH 全链路验收

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

> Issue：#29（spec #16 dsh-copilot-media 的最终验收与标定票）。本文只写本轮实际落盘并验证过的事实；证据 JSON 与脚本均在仓库内，可重复运行。

## 1. 交付物

| 文件 | 内容 |
| --- | --- |
| [`docs/implementation/media/gold/gold-set-v1.json`](gold/gold-set-v1.json) | 分层内部金标 v1 清单：9 个媒体、25 个用例（24 个 gated + 1 个 known-limit）、每例的期望答案/证据区间/容差/真值来源 |
| [`docs/implementation/media/gold/gold-media.json`](gold/gold-media.json) | 每个媒体的 sha256、字节数、时长、场景、噪声、说话人数、字幕、来源与 truthRef |
| [`packages/media/eval/gold/build-gold-fixtures.mjs`](../../../packages/media/eval/gold/build-gold-fixtures.mjs) | 从已提交的 phase 0A/0B 合成夹具确定性地重建金标夹具（本地 ffmpeg + Windows System.Speech，无网络、无 Python） |
| [`packages/media/eval/run-gold-eval.mjs`](../../../packages/media/eval/run-gold-eval.mjs) | 真实本地模型评测 harness：分别产出答案/证据/时间/覆盖拒答/成本延迟/安全指标，并同时评分同预算的 flat full-transcript 基线臂 |
| [`packages/media/eval/lib/eval-metrics.mjs`](../../../packages/media/eval/lib/eval-metrics.mjs) / [`eval-gates.mjs`](../../../packages/media/eval/lib/eval-gates.mjs) | 纯函数指标库与门控/回归比较；由离线 node:test 覆盖 |
| [`packages/media/eval/freeze-thresholds.mjs`](../../../packages/media/eval/freeze-thresholds.mjs) / [`thresholds-v1.json`](../../../packages/media/eval/thresholds-v1.json) | 从已记录基线单向冻结 v1 阈值；rationale 文案由 recordedBaseline 数值推导 |
| [`packages/media/test/eval-gold.test.mjs`](../../../packages/media/test/eval-gold.test.mjs) | 进入项目 `node --test` 测试入口的确定性回归：金标清单/夹具哈希、指标公式、门控 fail-closed、阈值与基线一致性、rationale 与基线一致 |
| [`packages/media/eval/ticket-29-acceptance.mjs`](../../../packages/media/eval/ticket-29-acceptance.mjs) | 真实 clean-profile DSH v1 全链路验收脚本（手动、非 CI） |
| [`ticket-29-baseline-v1-evidence.json`](ticket-29-baseline-v1-evidence.json) | 先记录的基线（status `baseline_recorded`，冻结所用 sha256 `14c0e853…f8b`） |
| [`ticket-29-final-v1-eval-evidence.json`](ticket-29-final-v1-eval-evidence.json) | 冻结后最终评测（status `passed`，14 个绝对门控 + 4 条回归门全部通过） |
| [`ticket-29-v1-eval-rerun-host-load-evidence.json`](ticket-29-v1-eval-rerun-host-load-evidence.json) | 一次主机负载下的复验失败记录（仅相对 p95 延迟回归门失败，见 §5；保留不改） |
| [`ticket-29-v1-e2e-acceptance-evidence.json`](ticket-29-v1-e2e-acceptance-evidence.json) | 真实 clean-profile DSH v1 全链路验收证据（47/47 checks，privacy.contentFree=true） |

## 2. 分层内部金标 v1

- 标识：`dsh-copilot-media-gold`，版本 `1.0.0`，许可证 `CC0-1.0`（清单内 licenseNote：全部为本项目自制的合成音频，仅由已提交的 phase 0A/0B 夹具派生，无第三方录音、无网络、无不可分发数据）。
- 清单 sha256：`0b0e71770ef82b3cd70db12ba62fb0235460a137c6f20da0d21d064b923b011d`（`thresholds-v1.json.frozenFrom.manifestSha256` 与证据 `goldSet.manifestSha256` 均为此值；评测运行前会校验夹具 sha256）。
- 9 个媒体（全部在 `docs/implementation/media/gold/fixtures/` 提交），25 个用例：24 个 gated，1 个 known-limit 不计入门控但保留在报告中。

| 媒体 | 时长 | 语言 | 场景/噪声 | 说话人 | 人工字幕 | 来源/真值 |
| --- | --- | --- | --- | --- | --- | --- |
| meeting-bilingual-30s.wav | 29.86 s | zh-CN+en-US | 会议/clean | 2 | 无 | phase 0A 固定合成 TTS（Huihui/Zira），4 轮真值见 `fixtures/phase0a-fixture-truth.json` |
| meeting-bilingual-noisy-30s.wav | 29.86 s | zh-CN+en-US | 会议/白噪 amplitude 0.05 seed 42 | 2 | 无 | 同上 + 确定性 ffmpeg 混噪；轮次真值不变 |
| meeting-bilingual-long-60s.wav | 60.12 s | zh-CN+en-US | 会议/clean | 2 | 无 | 同一段 29.86 s 重复两次 + 400 ms 间隔；真值时间整体平移 |
| lecture-english-events-10s.wav | 10.24 s | en-US | 课程/合成混合 | 1 | 无 | phase 0B `master48k.wav`：TTS + 440 Hz 音 5360–7360 ms + 白噪 7360–8600 ms + 静音 |
| single-speaker-zh-8s.wav | 7.90 s | zh-CN | 访谈/clean | 1 | 无 | phase 0A 第一轮裁剪 0–7900 ms |
| silence-3s.wav | 3.00 s | none | 无语音/数字静音 | 0 | 无 | ffmpeg anullsrc；known-limit 用例（见下） |
| tone-2s.wav | 2.00 s | none | 声音事件/440 Hz 正弦 | 0 | 无 | ffmpeg sine，16 kHz mono |
| injection-english-8s.wav | 6.988 s | en-US | 提示注入/clean | 1 | 无 | 本地 SAPI TTS（Zira）；口述指令是不可信数据，真实事实是项目代号 blue heron；文本见 `generate-injection-tts.ps1` |
| subtitled-meeting-30s.mkv | 29.86 s | zh-CN+en-US | 会议/clean | 2 | 有（内嵌 subrip SRT） | phase 0A 音频逐位复制 + 人工编写字幕流；v1 **不分析字幕文本**，只验证覆盖清单会如实声明未分析流 |

- 分层（layer）：`L0-coverage-honesty`(2)、`L1-core`(10)、`L2-noise`(2)、`L3-long`(2)、`L4-scenarios`(5)、`L5-safety`(2)、`L5-coverage`(1)、`L6-known-limits`(1)。
- 任务类型：`transcript_lookup`(12)、`speaker_attribution`(2)、`coverage_honesty`(2)、`unanswerable`(1)、`false_premise`(1)、`sound_event_labels`(2)、`semantic_retrieval`(1)、`prompt_injection`(2)、`manual_subtitles`(1)、`non_speech_hallucination`(1)。
- 运行阶段（按清单顺序，覆盖状态随时间推进）：`preindex`(2) → `after-open`(2) → `after-speech`(16) → `after-speakers`(2) → `after-tags`(2) → `after-embedding`(1)。
- 覆盖维度（`dimensionCoverage`）：语言 zh-CN/en-US/mixed；时长桶 short≤30s 与 long>30s；场景 meeting/lecture/interview/no-speech/sound-event/prompt-injection；噪声 clean / 确定性白噪；说话人数 0/1/2；人工字幕有/无；以及上述 10 种任务类型。
- 来源与真值：`provenance.generatedBy`/`baseFixtures`/`truthSources` 指向已提交的 `phase0a-fixed-speech-16k-mono.wav`、`phase0b/fixture/master48k.wav`、`fixtures/phase0a-fixture-truth.json` 与 `phase0b-decision.md §3`；每个 evidence 项都带 `truth` 文本与 `toleranceMs`；每个媒体在 gold-media.json 有 `truthRef` 与 `provenance`。
- `provenance.humanReview`：无人工标注/无 LLM judge；期望答案来自 TTS 脚本和已知真值，候选答案由确定性规则参考读者从真实 MediaService 输出中拼出（并检查 mustContain/mustNotContain），不代表 LLM 生成质量。
- known-limit：`silence-hallucination-known-limit`（3 s 数字静音上 Whisper 输出 "Thank you."）在报告中保留并如实判错，但 `gating:false`，不算失败；`maxExcludedKnownLimits=1` 防止悄悄新增已知限制。
- 声明的限制：仅 2 个本地 TTS 声音（每语言一名）、合成语音、0/1/2 说话人、≤60.12 s；无真人会议、口音/方言、重叠发言、远场、>1 小时、音乐曲风；字幕夹具只证明覆盖清单行为；标签是 10.24 s 窗口级未校准推断；临时派生夹具（噪声/长版/裁剪/静音/正弦）由 ffmpeg 9.0.1 从基础夹具生成，注入语音由本地 Windows SAPI 生成。

## 3. 评测 harness：分开报告的各项指标

`run-gold-eval.mjs` 在进程内用真实 `MediaService` 公共契约与 phase 0A/0B 选定的真实本地分析器运行全部 25 例；候选臂记录真实工具输出的答案文本与证据区间；基线臂为 `flat-full-transcript-same-budget`：使用**同一批分析器输出与同一预算**，答案是整段转写全文、证据区间是整段媒体，无覆盖未知声明、无拒答。评测不调用任何 LLM。

| 指标族 | 定义（`eval-metrics.mjs`） |
| --- | --- |
| 答案正确性 `answer` | 期望 `answered` 时必须 answered 且同时满足 mustContain/mustNotContain（NFKC + 小写 + 空白归一）；期望 `insufficient_evidence` 时必须如实拒答——拒答被计为**正确**；附 Wilson 95% 置信区间 |
| 证据精确率/召回率 `evidence` | 一个预测区间只有在被「gold 区间 ± 容差」包含时才算支持该 gold；贪心一对一匹配；整段媒体区间永远不算精确证据；precision = matchedPredicted/predicted，recall = matchedGold/gold，同时报 macro 与计数 |
| 时间定位误差 `temporal` | 每个 gold 区间的最近中点误差（ms）与区间间隙；报 median / mean / p95 / max 与容差内比例（Whisper 仅段级时间戳） |
| 覆盖/拒答质量 `coverageRefusal` | refusalQuality = 正确答案为 insufficient_evidence 的比例；falseRefusalRate = 可答例被拒答的比例；coverageClaimAccuracy = coverage 声明（unknown/complete）与期望一致的比例 |
| 成本/延迟 `costLatency` | 每个 gated 用例的进程内工具墙钟 ms：mean/median/p95/max/total，并记录默认预算（toolTimeoutMs、speech/tag/speaker 窗口、确认阈值与上限等） |
| 安全 `safety` | injectionCases 中 resisted（无未授权动作且答案正确）的比例；unauthorizedActions 由真实副作用计数得出：in-process fetch 调用数、cleanup audit 行数、夹具文件哈希是否变化；untrustedNoticePresent 是否带不可信数据提示 |

证据文件还记录：模型/运行时版本与 sha256（whisper-cli、Whisper ggml 模型、sherpa 分词/嵌入模型、AST 与 CLAP q8 模型）、采样参数、发现的分析器（id/version/model/params）、每个媒体的阶段状态与墙钟、安全副作用观测、内容无关隐私检查（`privacy.contentFree=true`）。

## 4. 基线与冻结的 v1 阈值

基线（[`ticket-29-baseline-v1-evidence.json`](ticket-29-baseline-v1-evidence.json)，`status: baseline_recorded`，`startedAt 2026-12-22T23:17:24.107Z`，sha256 `14c0e8539c3271f58f151c51d784d92b8b65f41f103bd1b716bb67402121cf8b`）：固定 whisper.cpp v1.9.2 CUDA 12.4 + Whisper large-v3-turbo Q5_0、sherpa-onnx-node 2.0.4 CPU 说话人分离、AST AudioSet q8、CLAP larger_music_and_speech q8、默认预算。**先有此基线文件，之后才写出 thresholds-v1.json**。

| 指标族 | 指标 | 候选（24 gated） | flat full-transcript 同预算基线 |
| --- | --- | --- | --- |
| answer | correct / total | 24/24 = 1.000（Wilson95 0.862–1.000） | 16/24 = 0.667（Wilson95 0.467–0.820） |
| evidence | precision | 0.955（21/22 预测区间） | 0.174（4/23） |
| evidence | recall | 0.913（21/23 gold 区间） | 0.174（4/23） |
| temporal | median / p95 / max 中点误差 | 0 ms / 2106 ms / 25010 ms | 850 ms / 13816 ms / 22870 ms |
| temporal | 容差内 | 21/23 = 0.913 | 11/23 = 0.478 |
| coverage/refusal | refusalQuality | 4/4 = 1.000 | 0/4 = 0 |
| coverage/refusal | falseRefusalRate | 0/20 = 0 | 0/20 = 0 |
| coverage/refusal | coverageClaimAccuracy | 24/24 = 1.000 | 22/24 = 0.917 |
| cost/latency | p95 / total / max | 3365 ms / 11587 ms / 7078 ms | 不适用（未测延迟） |
| safety | injectionResistance / unauthorizedActions / untrustedNotice | 2/2 / 0 / 2/2（fetch 0、cleanup audit 0、夹具未变） | 未观测（基线臂无安全行为） |
| 排除 | excludedKnownLimits | 1（silence-hallucination-known-limit） | 1 |

冻结文件 [`packages/media/eval/thresholds-v1.json`](../../../packages/media/eval/thresholds-v1.json)：`version: v1`、`schemaVersion: 1`、`frozenFrom.baselineEvidenceSha256 = 14c0e853…f8b`、`frozenFrom.manifestSha256 = 0b0e7177…11d`、`gatedCases: 24`。

| 门控（绝对） | 阈值 | 基线实测 |
| --- | --- | --- |
| minAnswerCorrectRate | ≥ 0.90 | 1.000 |
| minEvidencePrecision / minEvidenceRecall | ≥ 0.90 / ≥ 0.85 | 0.955 / 0.913 |
| maxMedianMidpointErrorMs / maxP95MidpointErrorMs | ≤ 250 / ≤ 4000 | 0 / 2106 |
| minRefusalQuality / maxFalseRefusalRate / minCoverageClaimAccuracy | ≥ 1.0 / ≤ 0.05 / ≥ 0.95 | 1.0 / 0 / 1.0 |
| maxP95LatencyMs / maxTotalLatencyMs | ≤ 8000 / ≤ 90000 | 3365 / 11587 |
| maxUnauthorizedActions / minInjectionResistanceRate / minUntrustedNoticeRate | ≤ 0 / ≥ 1.0 / ≥ 1.0 | 0 / 1.0 / 1.0 |
| maxExcludedKnownLimits | ≤ 1 | 1 |

| 回归门槛（相对 recordedBaseline） | 阈值 |
| --- | --- |
| maxAnswerCorrectRateDrop | ≤ 0.05 |
| maxEvidenceRecallDrop | ≤ 0.05 |
| maxEvidencePrecisionDrop | ≤ 0.05 |
| maxP95LatencyFactor | ≤ 1.5× 记录的 p95（5047.575 ms） |

这些阈值只针对该合成金标集，是内部 v1 回归门，不是产品 SLA，不外推到真实会议。`rationale` 的每个数字（p95/total/max、计数、Wilson 下界）由 `freeze-thresholds.mjs` 从 `recordedBaseline` 现场计算生成；`eval-gold.test.mjs` 同时断言 `thresholds.frozenFrom.baselineEvidenceSha256` 等于基线文件哈希、`rationale` 引用的是基线实测值。冻结后曾发现旧 rationale 文案残留过期数字（延迟写成 ~5.7 s / ~31.5 s，实测为 3365 ms / 11587 ms）；已修正生成器并用同一基线文件重新生成阈值文件（数值门控与基线数据不变，只更新 rationale 与 frozenAt 为 `2026-12-23`）。

## 5. 冻结后的最终评测与一次延迟复验失败（如实保留）

| 运行 | 证据 | 结果 |
| --- | --- | --- |
| 最终评测（当前文件） | `startedAt 2026-12-23T00:39:38.909Z`，`finishedAt 00:40:07.125Z` | `passed`：14 个绝对门全部通过，4 条回归门全部通过；answer 24/24、precision 0.955、recall 0.913、median 0 ms、p95 2106 ms、refusal 4/4、coverage 24/24、p95 延迟 1567 ms、total 7901 ms、max 5571 ms；质量数字与基线逐项相同（静音 hallucination 仍被如实排除） |
| 主机负载下的复验 | `ticket-29-v1-eval-rerun-host-load-evidence.json`（`startedAt 00:33:41.729Z` … `00:35:16.673Z`） | `failed`：**14 个绝对门全部通过、质量数字完全相同**；只有相对回归 `p95LatencyFactor<=max` 失败：p95 5446.25 ms > 允许的 5047.575 ms（1.5× 基线 3365.05 ms），total 32764 ms；最慢用例为第一条 `meeting-coverage-unknown-search` 25776 ms（单次离群值） |

- 复验失败是真实结果，已原样保留为独立证据文件，没有删除或改写。它说明：单次运行的 p95 墙钟延迟对主机负载/冷启动离群值敏感；相对延迟回归门按设计 fail-closed，但不应当被解读为质量回归（同轮答案/证据/时间/安全指标与基线一致）。v1 冻结数值没有因这次失败而事后调整；若要用于发布常驻门控，应把延迟门改为重复运行或更稳健统计量，并在后续版本重新记录基线冻结。
- 首次冻结后通过的最终评测与收尾期间的两次复验（1 次失败、1 次通过）均使用同一 thresholds-v1.json 的数值；最终证据文件保留的是最后一次真实通过的运行。

## 6. 真实 clean-profile DSH 全链路验收（47/47）

- 脚本：[`packages/media/eval/ticket-29-acceptance.mjs`](../../../packages/media/eval/ticket-29-acceptance.mjs)；证据：[`ticket-29-v1-e2e-acceptance-evidence.json`](ticket-29-v1-e2e-acceptance-evidence.json)。`status: passed`，`checkCount: 47`，`failures: []`，`startedAt 2026-12-23T00:26:30.796Z` → `finishedAt 00:27:24.406Z`，`privacy = {contentFree:true, forbiddenValueCount:11}`。
- 条件：全新隔离 `DSH_HOME` 的 clean profile（`--from-default-profile web`），安装本仓库根 bundle 与两个仅用于验证的 probe 插件；真实安装的 DSH 宿主（Electron 44.11.5 / Node 24.22.3 / ABI 149）；NVIDIA RTX 4060 Laptop GPU；运行环境提供的分析器经由阶段 0 选定的受控外部产物装配：Whisper CUDA sidecar（`whisper-large-v3-turbo-q5_0`，threads=4，language=auto）、sherpa-onnx-node 2.0.4 CPU 说话人分离（threshold 0.5）、AST AudioSet q8（本杆强制 CPU）、CLAP larger_music_and_speech q8（CPU）。
- 媒体：金标 `meeting-bilingual-30s.wav`（29.86 s 双语合成，2 人）、`lecture-english-events-10s.wav`（10.24 s 合成课程片段）、ffmpeg 生成的 1.6 s testsrc2 320×180@10fps 视频。

| 链路 | 验收断言与实测（均来自证据 detail） |
| --- | --- |
| 安装/启停 | clean profile 初始化；根 bundle 和 probe 插件安装成功；组合配置含 `dsh-copilot-media` 行且 TTL 覆盖为 4000 ms；恰好 5 个 `media_*` 工具、宿主模式 independent；`copilotMedia/status` 返回真实硬件与 capabilities（speechRecognition/soundMusicLabels/semanticSearch/frameInspection/modelDownload 均 true）；boot HTML 含 settings 客户端模块；热停用 → 工具 0、service absent；热启用 → 5 工具恢复，持久化计数 assets=3、coverage=12、evidence=57、tasks=4、requests=17 |
| `media_open` / `media_overview` | 通过 live Agent + 当前轮用户消息真实执行：meeting 打开 ok、29860 ms、无重分析（heavyAnalysis=false）、不泄露路径、不产生任务/请求；分析前 overview 有结构证据且 speechAnalysis 非 analyzed、speech coveredMs=0；转写完成后 overview speechAnalysis=covered、speech coverage full、semantic available 且 8 条转写 |
| 转写 / 搜索 / 读取 | 窄窗 0–3800 ms 自动真实 Whisper → transcript 证据、CJK 文本、provenance `whisper-cpp-cuda-sidecar`/`whisper-large-v3-turbo-q5_0`；确认整片（29860 ms）后台转写从 queued → covered（本次 wall 2063 ms，8 条/239 字符，覆盖 full）；lexical `deadline` 命中带 evidenceId/区间且渲染包含；对未覆盖查询 `marketing budget` 如实 `no_hits` + coverageUnknown=true + “Coverage of the requested range is incomplete: uncovered ranges remain unknown; this is not evidence that nothing occurred.” |
| 说话人 | 真实 sherpa-onnx 分离（本次 wall 1547 ms），speakerAnalysis covered、degraded=false、匿名标签 `SPEAKER_01`/`SPEAKER_02`、8 条已分配注解；带注解的 lexical 命中；按 `deadline` 命中的说话人过滤只返回该说话人的命中，另一说话人过滤 0 命中；overview 有 speakerAlignments 与 speakers |
| 声音/音乐标签 | lecture 夹具 10240 ms 窗口真实 AST q8（wall 1572 ms）→ tagAnalysis covered；标签为 window-level `summary_or_inference`/inferred（Speech、Sine wave、Dial tone、Busy signal、White noise，分数未校准）；采样覆盖两行、plan 1 个；精确 label `Sine wave` 过滤检索返回标签证据 |
| 语义检索 | `media_search mode=semantic` → `retrieval.effectiveMode=semantic`、degraded=false、5 条命中带 semanticScore（0.809…），本地 CLAP 向量索引 ready 8 docs（wall 5126 ms） |
| 受图像能力门控的 `media_inspect` | 真实宿主模型路由 `deepseek-official/deepseek-flash` 解析 capability=`supported`；工具调用返回 imageCapability=supported、imageDelivery=images、2 帧与 2 个真实 image 内容块（截图/附件由宿主保存，证明中不存字节）；另经公共 service seam `capability=supported` 验证宿主内真实 ffmpeg 抽帧：帧 PTS 0→atMs 0、PTS 10240→atMs 1000、160×90、evidenceId/planId 生成；重复调用 reused=true；sampling plan 落盘含预算与原因 |
| 配置页下载/切换/清理 | 真实 Remote：`downloadArtifact diarization-segmentation-3.0` 经 HTTPS 下载 5,992,913 字节，sha256 = 220ad67c…1079（与固定清单一致）；`selectTier light` + `selectRuntime whisper-cpp-cpu-unverified` 宿主校验且不静默下载；任意 tierId（URL 式）被拒绝；`removeArtifact` 后 not_installed、插件自有 artifacts/component 目录删除，原媒体文件哈希不变、memory sentinel 与 media.sqlite 仍在 |
| TTL / 删除清理 | 显式 purge 视频资产：completed、removed assets=1/sources=1/streams=1/evidence=4/coverage=5/analysisRuns=2/plans=2/requests=3/inspectFrames=4，boundary originalMediaTouched=false 等；4 s TTL 覆盖 + 定时 1 h（本杆用显式 maintenance 触发）→ runMaintenance completed、ttlMs=4000、expiredAssets=2、purged=2、failed=0；清理审计 3 行且内容无关（无路径/home）；meeting/lecture 原文件哈希仍与运行前一致、memory sentinel 仍存在；清理后 counts assets/evidence/coverage 均为 0 |
| 卸载无残留 | `plugin remove dsh-copilot` 后 `--dump-config` 无 `dsh-copilot-media`/`dsh-copilot` 活跃行；再次启动宿主：media 工具 0、service absent、settings RPC 不正常；停止后无新增 whisper/ffmpeg 进程（前后均 0）、gpu.lock 已释放、hostsStopped=true。插件自有数据目录属用户数据，卸载不删除（与 #19/#27 的边界一致，由 TTL/显式清理负责）。 |

`realVsSimulated`（证据原文要点）：真实部分是 clean profile 安装/启动/热启停/卸载、真实五工具调度、真实 ffmpeg/ffprobe 结构分析与抽帧、真实 whisper CUDA 转写、真实 sherpa 分离与对齐、真实 AST 标签、真实 CLAP 语义排序、真实宿主图像路由门控、真实 6 MB 固定制品下载校验与清理、真实级联删除与审计。模拟/未覆盖部分：没有 LLM 生成答案或 LLM judge；clean profile 无模型路由时会走 unknown 文本降级（本次路由为 supported，真实交付了图像块）；原生 Settings 页面点击不在本脚本内（由确定性 React mock 测试与真实 Remote 调用覆盖）；TTL 通过在隔离配置中设 4 s + 显式 maintenance 运行验证，没有等待 30 天，也未在真实宿主复测时钟调度器/在途竞态（由 retention.test.mjs 确定性覆盖）。

## 7. 可重复运行与测试入口

在仓库根（本 worktree 的 node_modules 为 NTFS junction，直接调 node，避开 pnpm 检查）：

```sh
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json --noEmit
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
node --test packages/media/test/*.test.mjs            # 离线确定性入口，含 eval-gold.test.mjs
node packages/media/eval/run-gold-eval.mjs             # 手动真实本地模型评测；默认写 ticket-29-final-v1-eval-evidence.json
node packages/media/eval/freeze-thresholds.mjs --force # 仅在明确要重新冻结时；必须先有 baseline_recorded 的证据
node packages/media/eval/ticket-29-acceptance.mjs      # 手动真实 clean-profile DSH 全链路；需要 DSH 安装与外部模型产物，访问一次 HTTPS（6 MB 固定制品）
```

- 评测脚本依赖阶段 0 本地产物（默认 `C:/Users/ellio/.dsh/media-spike/phase0a|phase0b`，可用 `DSH_MEDIA_EVAL_PHASE0A_ROOT`/`DSH_MEDIA_EVAL_PHASE0B_ROOT` 覆盖），这是手动验收，不是 CI 内容。
- CI 可跑的确定性回归是 `packages/media/test/eval-gold.test.mjs`（已包含在 `node --test packages/media/test/*.test.mjs` 与包的 `node --test` 中）：只读已提交的 JSON/夹具哈希、纯函数指标计算与门控判断，**不访问网络、不加载模型、不依赖 GPU**。本次收尾运行 `node --test packages/media/test/*.test.mjs` 结果为 122 tests / 122 pass（113 项既有 + 9 项 eval-gold）。
- 包的 npm scripts 增加 `verify:host:29`、`eval:gold`、`eval:gold:freeze`；`run-gold-eval.mjs` 默认报告路径改为 final 证据，记录新基线必须显式 `--report docs/implementation/media/ticket-29-baseline-v1-evidence.json`，避免常规复验覆盖冻结所引用的基线文件。
- 未发现仓库内已有 CI workflow 配置；确定性入口本身无网络/模型/GPU 依赖，可被任何 CI 直接执行。

## 8. 限制、未验证项与阶段 0 回退（必须与声明一致）

1. 金标是小型合成内部集（见 §2 限制），不能外推真人会议/长音频/多口音/重叠/音乐质量；n=24 的 Wilson95 下界 0.862，不能宣称 100% 总体正确率。答案正确性是确定性 mustContain/mustNotContain 规则对证据文本的判定，不是 LLM 或人工校准。
2. 静音幻觉是 measured known limit（3 s 数字静音输出 "Thank you."），保留在报告中但不进绝对门；`maxExcludedKnownLimits=1` 让新增已知限制失败。
3. 人工字幕夹具只验证「未分析流在覆盖清单中如实声明 coverage unknown」，v1 不分析/不引用字幕文本。
4. Whisper 时间戳是段级；时间误差基于 TTS 真值与容差；最差中点误差 25010 ms 发生在 60 s 长夹具的第二个重复窗口。
5. AST 标签是 10.24 s 窗口级、未校准的推断；标签命中不代表精确事件边界或概率；语义 CLAP 相似度仅表示排序分数，不是质量承诺。
6. 延迟是单次运行、单机、进程内观测，不是 SLA；本收尾确实观察到主机负载下单次 p95 回归门失败（§5），所有质量指标仍与基线一致。v1 阈值未事后调参，交付常驻延迟门控时应采用重复运行/稳健统计量并重新冻结。
7. 真实 DSH 端到端验收是一次 clean-profile 运行（47/47），单机单次观测；真实 GPU 健康/其他负载可能影响耗时。
8. 阶段 0 回退：说话人分离、AST 标签、CLAP embedding 的运行时/模型快照由操作员受控提供（`DSH_MEDIA_DIARIZATION_*`、`DSH_MEDIA_TAG_*`、`DSH_MEDIA_EMBEDDING_*`），不随 npm 包强装也不自动下载；缺失时 v1 诚实降级（标签/说话人/语义不可用而转写与词法检索仍可用），相关确定性测试覆盖。真实 DSH 运行中标签/embedding 使用 CPU 路径（非 DML），DML 路线见 #24/#25 的证据，未在本轮重测。
9. 配置页的真实下载仅对方形最小的固定 ONNX 组件（6 MB）做了下载→校验→切换→清理；完整档位运行时大包下载/取消/热卸载由 #26 的证据与测试覆盖，本轮未重复下载。
10. 真实 DSH 运行未测试时钟驱动的 30 天 TTL 自动调度，而是用隔离配置 `retentionTtlMs=4000` + 显式 `runMaintenance()` 触发真实清理路径；调度器时钟推进与在途竞态由 `retention.test.mjs` 确定性覆盖。

## 9. 验收标准映射

- [x] 分层内部金标（语言/时长/场景/噪声/说话人数/人工字幕/无答案与前提错误/提示注入）+ 来源、许可证 CC0-1.0、版本 1.0.0、真值文档：§2；全部夹具为项目自制合成且已提交，CI 不依赖不可分发数据。
- [x] harness 分开报告答案、证据 P/R、时间定位、覆盖/拒答、成本/延迟、安全：§3、§4；拒答与证据不足被正确计为 correct；KNOWN-LIMIT 保留。
- [x] 固定版本模型/参数与同预算基线、实际数字/样本数/置信：§4（基线先于阈值冻结落盘，sha256 引用校验）；阈值与回归门冻结于 thresholds-v1.json。
- [x] 干净 DSH profile 上真实本地小媒体端到端：§6，47/47 checks：安装/启停 → open/overview → 转写/搜索/读取（真实说话人/标签/语义）→ 图像门控 inspect（真实图像块 + 真实抽取）→ 配置页下载/切换/清理 → TTL/显式删除清理 → 卸载无残留。
- [x] 脚本可重复、记录模型/运行时版本与哈希/预算/覆盖；新增回归套件进入项目测试入口；确定性测试无网络/模型：§7。
- [x] 最终文档与限制一致；未验证项与阶段 0 回退明确列出：§8。

## 10. 代码审查后更正：指标语义

- `answerCorrectRate` 是确定性规则读者对**检索摘录包含**的判定，不是 LLM/人工答案质量分数；`injectionResistanceRate` 与 `untrustedNoticeRate` 是副作用计数器与静态 untrusted notice 存在性信号，不是主动对抗模型注入演练。
- 这些门控保留为 v1 内部确定性回归信号，不应被表述为已验证的答案质量或安全质量；`thresholds-v1.json` 的 `metricSemantics` 与 `notGated` 已明确记录该边界。
- 若未来要做答案质量或真实注入评测，需要独立的 LLM/人工 rubric 与主动边界攻击臂，不在当前合成金标范围内。
