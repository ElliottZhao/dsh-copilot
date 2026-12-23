# 工单 #21 实现说明：转写全文检索与 `media_search`

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：已实现；真实 DSH 干净 profile 验收通过（36/36 检查，2026-12-22，DSH 0.3.0-rc.4 / Electron 44 / Node 24.22.3；真实 whisper.cpp CUDA Q5_0 本地推理后的转写检索）
- 对应：GitHub #21；父规格 #16（dsh-copilot-media v1）
- 工作分支：`ticket-21-fts-search`（worktree：`.agents/worktrees/media-integration-v1/.agents/worktrees/ticket-21-fts-search`）
- 真实证据：[ticket-21-fts-search-evidence.json](./ticket-21-fts-search-evidence.json)（36 checks，0 failures，`privacy.contentFree:true`）
- 离线自动测试：`node --test packages/media/test/*.test.mjs` → **64 pass / 0 fail**（原有 58 项更新后全通过 + 新增 5 项 `search.test.mjs` + 1 项 `search-host.test.mjs`）；无网络、无真实模型推理、无 GPU 下载、无 Python。

## 完成范围

| 能力 | 状态 |
| --- | --- |
| 由权威转写媒体证据派生的 SQLite FTS5 全文索引（schema v3）；每条索引行记录来源 `evidence_id` | 完成 |
| 索引是可丢弃派生视图：可从 `media_evidence` 全量重建；缺少/过期/损坏/版本不符时自动重建或报告；不修改/删除权威证据 | 完成 |
| `media_search`：`mediaId`、500 字符内的查询、可选半开 `[startMs,endMs)`、模态过滤、`limit`、`maxChars` | 完成 |
| 有界结构化命中：条数 + 总引文字符上限、每段引文 ≤200 字符；时间区间、evidence ID、短引文、确定性分数/匹配原因、来源分析器/模型/版本/run/paramsHash | 完成 |
| 中文、拉丁标识符/分隔符/camelCase/字母数字混合、中英混合查询的确定性分词与排序 | 完成（固定夹具 + 手工评分公式期望） |
| 无命中覆盖说明：相关范围不完整时只声明 “No hits in indexed scope.” 并列出 gaps/unknown；覆盖完整时也只陈述词法范围完整；永不推出“没有发生” | 完成 |
| 新转写证据幂等增量更新索引；不同分析器/模型版本保留并被搜索结果区分；旧证据保持可读、逐字节不变；重复/显式重建确定性 | 完成 |
| 真实宿主工具注册面：`media_search` 成功/错误输出 schema 受 DSH 校验，纯 renderer 带时间/ID/分数/来源/覆盖；错误不抛未捕获异常、不泄露路径/内部表名 | 完成 |
| 安全稳定错误：超限查询 `MEDIA_QUERY_TOO_LONG`、未知/无效 mediaId（`MEDIA_INVALID_INPUT`/`MEDIA_NOT_FOUND`）、无效范围/filter/limit（`MEDIA_INVALID_INPUT`）、暂不支持 filter（`MEDIA_NOT_IMPLEMENTED`）、索引不可用 `MEDIA_SEARCH_INDEX_UNAVAILABLE` | 完成 |
| 公共维护 API：`getSearchIndexStatus`、`rebuildSearchIndex`、`dropSearchIndex`；不新增工具/UI/记忆写入 | 完成 |
| 仍为固定五个工具；`media_inspect` 保持诚实 `unimplemented`；未改 memory、未新增 Session 事件/系统提示、未加 UI | 完成 |
| README / locale 文案更新，并记录真实宿主验收 | 完成 |

## 主要文件

- `packages/media/src/contracts.ts`：新增 `MediaSearchInput.maxChars`；`MediaSearchResult`/`MediaSearchHit`/`MediaSearchCoverage`/`MediaSearchIndexInfo`/`MediaSearchIndexStatus`/`MediaSearchIndexDropResult` 等不可变 DTO；新增搜索限额/索引/分词器版本常量；`MediaServiceFeatures.search:true`；新错误码 `MEDIA_QUERY_TOO_LONG`、`MEDIA_SEARCH_INDEX_UNAVAILABLE`。
- `packages/media/src/search.ts`（新）：无 I/O 的确定性词法模块——NFKC + 小写、汉字单字/二元组分词、拉丁标识符整体/分隔片段/camelCase/字母数字分段、查询 FTS 表达式、固定评分、平局规则、居中短引文、文档集签名。
- `packages/media/src/store.ts`：schema 版本 **3**；迁移 `media-search-fts-v3` 创建 `media_search_fts`（FTS5，Unicode61 tokenizer，保存 `tokens`、`evidence_id`、`media_id`）与 `media_search_index_meta`；索引读取/原子替换/增量 upsert/重置/查询/完整性检查方法；`deleteMedia` 同时删除派生索引行与元数据（即使派生索引损坏也不阻止权威媒体删除），原文件永不触碰。
- `packages/media/src/service.ts`：实现 `searchMedia`（输入校验、过滤语义、FTS 检索、权威证据复核、评分排序、条数/字符预算、按流覆盖裁剪、覆盖措辞、冻结 DTO）与 `getSearchIndexStatus`/`rebuildSearchIndex`/`dropSearchIndex`；索引校验/自动重建、崩溃后 reset 重建、写入后尽力增量同步（`syncSearchIndexEvidence`）；检索不触发转写、不新增 evidence/coverage/tasks/requests/请求记录。
- `packages/media/src/tools.ts`：`media_search` 描述、参数（`speech` 别名、`maxChars`、保留 speakerId/label）、成功 `oneOf` 输出 schema、纯 renderer（命中/覆盖/缺口/索引 provenance/截断继续说明）与稳定错误映射。
- `packages/media/src/index.ts`：导出搜索常量。
- `packages/media/test/search.test.mjs`（新，5 项）：中文/拉丁/混合查询与固定分数、排序/平局；范围/模态过滤、半开边界、无命中覆盖措辞、越界文本/evidence 不泄漏、无效/未支持 filter 错误；缺失/损坏/重建失败恢复与证据不变；增量索引与分析器/模型版本保留；引文/字符/条目预算与重建确定性。
- `packages/media/test/search-host.test.mjs`（新，1 项）：经 `apply(ctx, config)` 的 `media_search` 工具 schema、成功/无命中/错误输出、renderer、缺索引后重建、错误路径不泄露路径。
- `packages/media/test/service.test.mjs` / `host-wiring.test.mjs` / `speech-adapter.test.mjs`：更新旧断言（schema v3、`features.search:true`、search 已实现、inspect 仍 unimplemented），其余原有 58 项回归通过。
- `packages/media/eval/ticket-21-fts-search.mjs`（新）与 `packages/media/eval/support/t19-probe-plugin/index.mjs`（仅验收探针新增 `searchIndex` status/drop 维护操作；不是产品工具/UI）。
- `packages/media/README.md`、`README.md`、`packages/media/locale/en.json`/`zh.json`、`packages/media/client.js`、`packages/media/package.json`（`verify:host:21`）。
- `docs/implementation/media/ticket-21-fts-search-evidence.json`（真实 DSH 证据）。

## 索引与契约细节

- **索引范围**：仅索引 `media_evidence` 中 `modality='speech'`、`kind='transcript'`、区间、payload `text` 非空的记录（包含 observed 与 inferred；包含所有 analyzer/model/run 版本）。说明：本构建没有 speaker / sound-label / music / visual / OCR / embedding 索引；`modalities` 只接受 `speech`/`transcript`，其余合法枚举值返回 `MEDIA_NOT_IMPLEMENTED`，`speakerId`/`label` 保留为未来 #23/#24 字段并同样诚实返回 `MEDIA_NOT_IMPLEMENTED`；未知值、空模态数组返回 `MEDIA_INVALID_INPUT`。
- **确定性分词**：查询与文档使用同一词法器（文档额外保留汉字单字）；NFKC + 小写；汉字连续串索引单字 + 相邻二元组、查询用相邻二元组（单字查询用单字）；拉丁/标识符索引整体紧凑形式、分隔符片段、camelCase/字母数字边界分段。因此 `media_search`、`MediaSearch`、`search`、`DSH_HOME`、`P99Metrics`、`Whisper 转写`、`中文 English` 在固定夹具上可确定检索；不依赖 locale/ICU 排序或隐藏 SQLite 排序。
- **固定评分**：`0.70 × matchedTerms/queryTerms + 0.20 × phraseMatch + 0.10 × min(1, matchedOccurrences/5)`，6 位小数；平局：短语命中优先、`startMs` 升序、`endMs` 升序、`evidenceId` 字典序。解释性字段：`score`、`matchReason`（`exact phrase match`/`term match` + `matched M/T query term(s)`）、`matchedTerms`（最多 8 项）、`matchedTermCount`、`phraseMatch`。
- **时间/证据边界**：命中要求证据区间与查询半开区间相交（`start < range.end && end > range.start`）；返回原始 evidence 区间（不重写观测）。范围外的证据不会进入命中、引文或结果 JSON。时间按规范整数毫秒。
- **输出预算**：`limit` 1–20（默认 8），`maxChars` 120–4000（默认 1600），引文最多 200 UTF-16 字符（超出时围绕首个命中居中并带省略号；转义代理对）。若下一条完整引文放不进剩余字符预算则不返回半条引文；`usedChars` 等于所有返回引文长度之和且 ≤ `maxChars`；`truncated`/`continuation` 指引缩小范围或提高限额。命中列表按分数而非时间排序。
- **无命中覆盖措辞**：`coverage.complete` 由请求范围与各 audio 流的实际 speech coverage 并集补集计算；`coverage.gaps` 为带 `streamId/streamIndex` 的裁剪缺口。不完整时 `coverageStatement` 固定以 `No hits in indexed scope.` 开头并声明 `Coverage of the requested range is incomplete: uncovered ranges remain unknown; this is not evidence that nothing occurred.`；完整时也仅说明 `lexical result over indexed transcript text`，不证明主题不存在。没有 audio 流时 `coverage.status='not_applicable'` 且不声称其他模态。
- **索引生命周期**：`openMedia`/`rerunLightAnalysis`/`executeSpeechJob` 在权威写入提交后调用 `syncSearchIndexEvidence`（索引元数据存在且身份匹配时增量 upsert 新证据并更新 meta 签名；失败被吞掉留待下一次 search 校验重建，不影响证据/语音任务）。`searchMedia` 的 `ensureSearchIndex` 会比对索引身份（builder/tokenizer/schema 版本）、期望证据集、FTS 行集、逐行 tokens 内容、meta 签名并执行 FTS5 integrity-check：`missing`/`stale`/`corrupt`/`version_mismatch` 自动重建并回报；重建失败（例如可注入时钟/写失败）→ `MEDIA_SEARCH_INDEX_UNAVAILABLE`（category storage，消息不含路径/底层错误），权威证据不变。`rebuildSearchIndexNow` 在 `replaceSearchIndexForMedia` 失败时先 `resetSearchIndexTable`（重建 FTS 与 meta 表、清除所有派生 meta）再重试一次；其他媒体的缺失 meta 会在各自下一次检索时懒重建。
- **版本区分**：`MediaSearchHit.provenance` 原样带来源 evidence 的 `{id, version, model, runId, paramsHash}`；顶部 `index` 带派生构建器 `{builderId:'media-search-fts5', builderVersion:'1', schemaVersion:1, tokenizerId:'cjk-bigram-latin-v1', tokenizerVersion:'1', model:null, state, rebuilt, rebuildReason, indexedDocuments, builtAt}`。分析器升级/显式 rerun 追加新 evidence 与新索引文档，旧文档不被删除或改写；同时检索可返回多个版本。
- **公开 DTO 冻结与安全**：所有结果/嵌套对象冻结；错误与 renderer 不含原始路径、数据库文件、内部表名、SQL 或未截断全文。转写/引文被明确标注不可信媒体派生数据；新增错误码不改变既有错误类别映射，工具 `coverageUnknown` 由 `mediaErrorCategory` 决定（input/not_found → false，其余含 capability/storage → true）。

## 自动测试

```sh
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json --noEmit
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
node --test packages/media/test/*.test.mjs
# 2026-12-22: tests 64 / pass 64 / fail 0
```

- 所有测试仅通过 `MediaService` 公共契约或 `apply(ctx, config)` 工具注册接缝观察结果，使用真实临时 SQLite、生成的小 WAV、假探针/结构分析器/确定性语音分析器/时钟/ID；不访问网络/真实模型/GPU，不依赖私有函数做断言。
- **关于损坏恢复测试的诚实说明**：`search.test.mjs` 的损坏场景为了制造“内部派生索引被篡改”的前提，用 `node:sqlite` 仅执行一条 `UPDATE media_search_fts SET tokens='tampered tokens' WHERE media_id=? AND evidence_id=?` 的**夹具 setup**；没有通过私有表读取/断言任何行为，也没有修改权威 `media_evidence`；恢复/状态/计数/证据不变等全部断言经 `MediaService` 公共 API 完成。缺失索引通过公共 `dropSearchIndex`，重建失败通过注入时钟在索引重建的 `builtAt` 处抛错模拟。
- 固定夹具（6 段 6000ms，假语音分析器）按手工公式验证分数：`全文检索`=0.96（两段平局按较早开始）、`P99Metrics`=0.98、`DSH_HOME`=0.96、`media_search`=0.96、`MediaSearch`=0.76、`Whisper 转写`=0.94、`中文 English`=0.76、`project Apollo` 排序 [0.74,0.37]、`Apollo` 平局 [0.92,0.92] 较早开始优先。长引文夹具验证 `maxChars=420` 只返回 2 条完整引文（200+200，`usedChars=400`）并截断，不返回半个引文；重建前后命中逐字段相同。

## 真实 DSH 干净 profile 验收（2026-12-22）

命令：`node packages/media/eval/ticket-21-fts-search.mjs --report docs/implementation/media/ticket-21-fts-search-evidence.json`

- 隔离 profile：`C:\Users\ellio\.dsh\media-acceptance\ticket-21-fts-search`（clean web profile；安装根 bundle 与验证-only t19 probe；真实宿主通过 `--profile clean --no-open --host 127.0.0.1 --port 0` 启动）。报告 **36 项检查全部 `passed:true`**，`failures:[]`，`privacy.contentFree:true`（7 个敏感串检查）。
- 真实媒体：`docs/implementation/media/fixtures/phase0a-fixed-speech-16k-mono.wav` 的隔离副本（955,564 B，SHA-256 `a3695580203ff4d799db68f301f7facb86fafa2b443cf23b90c6cf3d9e490143`，29,860 ms 合成双语 TTS；不是人类/噪声/长时基准）。
- 真实默认分析器：阶段 0A 的 `whisper-cli.exe` v1.9.2 CUDA 12.4 与 `ggml-large-v3-turbo-q5_0.bin`，由生产 `createManagedSpeechAnalyzer` 经环境变量指向受控 C: 外部制品（未复制模型进 worktree）；每个真实 GPU 窗口前通过共享 `C:\Users\ellio\.dsh\media-spike\gpu.lock` 串行准入并 finally 释放。
- 验收观察（来自 evidence JSON，content-free，不含原文/路径/token/query 字符串）：
  1. 真实宿主启动后恰好 5 个 `media_*` 工具（全 independent；并发声明 open/overview/read=false、search/inspect=true）；`ctx.copilotMedia` ready、`schemaVersion:3`、`features.search/read/speech/toolsRegistered:true`；Settings `copilotMedia/status` 显示真实选定 Whisper 路线；boot HTML 含客户端模块。
  2. 真实 live Session（user 当轮明确给出 fixture 路径）`media_open`：时长 29860ms，1 个 audio 流；结构分析 `ffmpeg-silencedetect` 20 条 evidence；tasks=0/requests=0；无路径泄漏、无转写。
  3. 转录前 `media_search`（真实`ctx.tools.execute`）返回 `ok:true,status:'no_hits',returned:0,coverage.complete:false,coverage.gaps:[[0,29860]],coverageUnknown:true`，`coverageStatement`/render 含 “No hits in indexed scope”与 incomplete/unknown/gaps；`index.state:'rebuilt',rebuildReason:'missing',indexedDocuments:0`；检索没有启动语音分析、没有改变 authoritative counts（仍 evidence=20, coverage=1, tasks=0, requests=0）。
  4. `media_read({modalities:['speech'],confirm:true})` 经真实本地 Whisper 在后台完成整片语音转写：12 次轮询 / 约 4.6s；`analysis.status:'covered'`、speechCoverage full 29,860ms、gaps 空；8 条真实 transcript evidence，240 字符（CJK true、Latin true），provenance `whisper-cpp-cuda-sidecar@1 / whisper-large-v3-turbo-q5_0`；最终 counts evidence=28、coverage=2、tasks=1。
  5. 从真实转写文本动态选取查询（不在报告写入文本/查询串）：一个汉字二元组查询经真实工具返回 1 条命中，source hit 命中真实 evidence，score 0.94、时间区间 [0,3780)ms、短引文 16 字符；`index.state:'ready',rebuilt:false,indexedDocuments:8`（证明新转写证据已增量同步而非重建）、覆盖 full/complete、`limits: {items:5,maxItems:20,maxChars:1600,usedChars:16,excerptMaxChars:200}`；provenance 为真实 Whisper 路线。render 含 evidence ID、score、provenance、coverage、index、excerpt 且无路径。搜索未改变 authoritative counts。
  6. 一个真实拉丁词查询也返回对应英文转写 evidence 的命中（score 0.92）。
  7. 整片覆盖后不存在的查询返回 `no_hits`、`coverage.complete:true`、`coverage.status:'full'`、gaps=0、`coverageUnknown:false`，statement 含 “No hits in indexed scope” 与 “complete”，不声称不存在。
  8. 真实宿主工具面安全错误：`modalities:['speaker']` → `ok:false,status:'error',error.code:'MEDIA_NOT_IMPLEMENTED',category:'capability',coverageUnknown:true`；无效 range `startMs:500,endMs:100` → `MEDIA_INVALID_INPUT` input，`coverageUnknown:false`；不存在的 mediaId → `MEDIA_NOT_FOUND`；501 字符 query → 经真实工具仍是结构化 `MEDIA_QUERY_TOO_LONG`（input，未抛异常，`isError:false`，渲染含 500 限制说明）。
  9. 缺索引真实恢复：通过验证-only probe 调用 public `dropSearchIndex(mediaId)` → dropped true、`getSearchIndexStatus.state:'missing'`（expectedDocuments=8,indexedDocuments=0,ready=false）；下一次真实 `media_search` 返回 `index.rebuilt:true,rebuildReason:'missing',indexedDocuments:8`、source hit 恢复；此前/之后 counts 完全相同（evidence=28,coverage=2,tasks=1,requests=12）——权威证据未受影响。
  10. 清理：停止 Host 后 `gpu.lock` 不存在、`whisper-cli.exe` 进程数 0、GPU used 4901 MiB（与运行前相同）。
- 本验收**未**执行：真实浏览器点击设置页、真实损坏 SQLite FTS 行的 host 内恢复（该场景由确定性测试覆盖）、真实下载（模型/运行时已在 C: 受控目录）、真实长时/噪声/多说话人基准、#22 media_inspect、#23/#24 说话人/标签/embedding 索引。真实 GPU 推理只验证了固定合成双语夹具；不把该样本当质量/性能基准。

## 限制与留给后续工单

- 索引仅覆盖 `speech/transcript` 证据的全文；说话人轮次、声音/音乐标签、embedding、OCR/视觉文本均未建索引，相关 filter 诚实报 `MEDIA_NOT_IMPLEMENTED`（#23/#24 可接入同一契约与覆盖结构）。
- 词法检索不做同义词、拼音、stemming、模糊匹配或 embedding 语义召回；中文用单字/二元组，极短查询可能召回较宽；评分是确定性词法公式，不是校准相关性概率。
- 结果不支持游标分页：按分数取前 limit/maxChars 条并给出 `truncated/continuation`，继续方式是缩小时间范围或提高 limit/maxChars（后者有硬上限）。`limits` 计入引文字符，不含 JSON 元数据/渲染开销；渲染对 coverage 流列表也做了 24 项截断提示。
- 索引校验在每次检索时遍历该媒体的可检索证据/索引行并做 FTS5 integrity-check（保证弱损坏也可发现，当前面向本地转写规模）；超大转写库的同步校验/重建可能增加检索延迟，未做基准。FTS5 依赖 Node 内置 `node:sqlite` 的 FTS5（当前 Node 26.14.0 实测支持，目标 Node >=22.18；若运行时不提供 FTS5，v3 迁移会以 `MEDIA_MIGRATION_FAILED` 拒绝写入而非静默降级）。
- 命中按证据区间与查询范围相交筛选并返回原始证据区间/引文；若请求只覆盖某条长证据的一部分，该条证据的引文仍可能包含该证据在区间外的相邻文本（与 read/overview 不重写观测的语义一致）；完全在范围外的证据不会出现。若需要严格子区间引文，需要转写提供词级时间戳（v1 明确不承诺）。
- 首次搜索会自动在调用内同步构建索引（可能是 O(证据数) 的同步工作）；未在带大量历史 transcript 的库上压测。并发安全声明为 true 的原因是 Node 同步 FTS 维护在单进程事件循环内串行且不触发转写；跨进程并发写同一媒体库由 SQLite WAL/busy_timeout 保护，未做压力验证。
- 与 #22 并行：本分支只改本票所需文件；集成时需合并 `feat/dsh-copilot-media-v1` 当前 tip（若 #22 已改 tools/contracts/eval probe，则保留双方的媒体工具扩展）。历史 `ticket-19`/`ticket-20` 的验收证据与脚本保留为当时提交记录，未改写为 schema v3/search 已实现后的期望（如有需要由 Lead 决定是否重跑/更新历史脚本）。
- 未写 memory、未新增第六工具/UI/会话事件/系统提示；`media_inspect` 仍诚实 `MEDIA_NOT_IMPLEMENTED`。

## 验证命令汇总

```sh
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json --noEmit
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
node --test packages/media/test/*.test.mjs
node packages/media/eval/ticket-21-fts-search.mjs --report docs/implementation/media/ticket-21-fts-search-evidence.json
git status --short
```
