# 工单 #19 实现说明：dsh-copilot-media 宿主接入 tracer bullet

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：已实现并通过干净 DSH profile 真实 Host 验收（2026-12-22，DSH 0.3.0-rc.4 / Electron 44 / Node 24.22.3；shell Node 26.14.0）
- 对应：GitHub #19；父规格 #16（dsh-copilot-media v1）
- 工作分支：`ticket-19-host-tracer`（worktree：`.agents/worktrees/media-integration-v1/.agents/worktrees/ticket-19-host-tracer`）
- 包：`packages/media`（`dsh-copilot-media`）；根 bundle 增加依赖声明 + `cordis.patch.yml` 独立行 `dsh-copilot-media`，根 `src/index.ts` 仍是薄 facade。
- 真实验收证据：[ticket-19-host-tracer-evidence.json](./ticket-19-host-tracer-evidence.json)（28/28 检查通过，content-free 检查通过）。

## 本票完成范围

| 能力 | 状态 |
| --- | --- |
| 独立 `dsh-copilot-media` 子包，自有严格 TS build / typecheck / `node:test` | 完成 |
| `ctx.copilotMedia` / `MediaService` 版本化、冻结 DTO、不透明 ID、可注入依赖 | 完成 |
| 插件自有单文件 SQLite schema v1 + 显式 `user_version` + 有序迁移 | 完成 |
| `media_open`：当前 turn 用户授权、路径规范化/拒绝、内容哈希去重、不复制原件、无路径/base64 泄漏、幂等 | 完成 |
| 规范时间轴（整数毫秒、左闭右开）+ 原 timebase/start PTS/fps/VFR；点/区间观测分开 | 完成 |
| 轻量结构证据：静音/声音区间（energy threshold）、镜头切点（scene change），不可变、带流/时间/分析器版本/run/paramsHash/置信度/basis | 完成 |
| `media_overview`：流、时长、结构概览、逐流覆盖（analyzed/sampled/gaps）、未分析流标注、固定条目上限、时间+evidenceId | 完成 |
| 固定五个工具注册；`media_search` / `media_read` / `media_inspect` 诚实结构化未实现结果 | 完成（这三个仅骨架，见下） |
| 原生 `settings.section` `copilot-media`：真实只读 GPU/VRAM/RAM/磁盘 + 模型未就绪；主题/locale；仅只读 `status` Remote | 完成 |
| 干净 profile 安装、启用、停用/热重载、卸载；无残留注册/句柄 | 已实测（见下） |
| 确定性测试覆盖授权、去重、时间映射、覆盖语义、概览上限、生命周期、settings RPC 校验 | 完成（25 项通过） |
| `MediaService` 与 `apply(ctx, config)` 之外的私有表/私有函数断言 | 无（测试只走两个接缝） |

## 架构与文件

| 面 | 位置 | 说明 |
| --- | --- | --- |
| 公共契约 | `packages/media/src/contracts.ts` | 配置、稳定错误码/`MediaError`、资产/流/证据/覆盖/任务/硬件 DTO、分析器/探针/硬件接口、`mapStreamPtsToCanonicalMs`。所有结果 DTO 冻结、JSON 可序列化、含 `contractVersion: 1`。 |
| 领域服务 | `packages/media/src/service.ts` | `MediaService`：授权来源校验、流式 SHA-256、去重、probe 规范化、结构分析证据/覆盖构建、overview 过滤/排序/限额、`rerunLightAnalysis`、`getEvidence`、`deleteMedia`、状态/运行状态、只读 `status()`。不暴露 Cordis、SQLite 或文件句柄。 |
| 持久层 | `packages/media/src/store.ts`、`src/sqlite.ts` | `node:sqlite`（Node >=22.18，Electron 44 实测可用）同步适配；`<DSH_HOME>/data/dsh-copilot-media/media.sqlite`，WAL、外键、busy_timeout、`PRAGMA user_version=1` + `MEDIA_SCHEMA_MIGRATIONS` 有序迁移。`media_evidence` 有 BEFORE UPDATE / 存在媒体时 BEFORE DELETE 触发器；重跑只 append。 |
| 生产适配 | `src/probe.ts`、`src/analyzers.ts`、`src/hardware.ts` | ffprobe JSON → 规范探测；ffmpeg `silencedetect` + `select/showinfo` 镜头切点；只读 RAM/`statfs`/`nvidia-smi`。全部用绝对可执行路径 + argv 数组 + `execFile`（无 shell）、超时/AbortSignal、`windowsHide`。Windows 下兼容从 POSIX 风格 shell 继承的 PATH（真实验收中发现并修复）。 |
| Host 接线 | `src/index.ts`、`src/host.ts` | `apply(ctx, config)`：解析 DSH_HOME → 构造服务 → `ctx.provide('copilotMedia')` → `ctx.inject(['tools'])` 中恰好注册五个工具；生命周期 effect 关闭 DB。`host.ts` 仅从当前 turn 的直接 `user/message` 文本提取显式路径候选 & `file` block 经 `ctx.attachments.fileHostPath` 解析附件；经 `ctx.llm.resolveModelInfo(provider, model)` 的 `inputModalities` 读图像能力（unknown 不伪造支持）。 |
| 工具 | `src/tools.ts` | 五个 `host:'independent'` 工具，参数严格白名单校验；输出 schema 完全在 DSH enforced JSON Schema 子集内（用 `assertSupportedJsonSchema` 实测）；`execute` 永不抛未捕获异常，统一结构化错误；纯 `render` 文本含时间/evidenceId/覆盖/截断/unknown 说明。`media_open` 非并发安全（写资产/证据），其余只读工具 `isConcurrencySafe()===true`；`media_inspect` 在后续实现交付/缓存前也应重新评估。 |
| Settings Client | `client.js`、`locale/*.json` | `window.__ModuleLoader__.load`；`settings.section` id `copilot-media` order 61；locale en/zh 字典；只 `$mount` 一个 `dsh-copilot-media/copilotMedia/status` descriptor（0 参数 strict codec）。只读渲染：GPU 名称/显存/驱动、RAM、插件数据盘、模型 `not_ready`、能力、降级原因、刷新；无媒体内容/路径/凭据。 |
| 根接线 | 根 `package.json` / `cordis.patch.yml` / `locale` | 依赖 `dsh-copilot-media: workspace:*`；patch 添加独立行 `id/name: dsh-copilot-media`；根 `build/typecheck/test` 脚本包含 media。 |
| 真实验收脚本 | `packages/media/eval/real-dsh.mjs`、`eval/support/t19-probe-plugin/` | 手动验收：隔离 `DSH_HOME` 的 clean profile，验证-only HTTP probe 插件（非产品代码）暴露 host 内 `ctx.tools.execute` / pluginManager。 |

### 契约要点（后续工单 #20–#29 可依赖）

- **规范时间轴**：`[0, durationMs)` 左闭右开整数毫秒。`MediaStreamInfo` 保留原始 `timeBase.raw`（如 `1/90000`）、`startPts`、`originMs`、`avgFrameRate`、`rFrameRate`、`vfr/vfrReason`、流时长/PTS 等。点证据用 `at: { ms, pts, frameIndex }`，区间证据用 `interval: { startMs, endMs }`；同一 DTO 不同时存在。分析器的点 finding 给 stream `pts`，由服务按保留的 timebase 映射到 canonical ms；区间 finding 已是 canonical ms 并被服务校验在时长内（不重写原观测区间）。
- **证据不可变**：`MediaEvidenceRecord` 含 `evidenceId/mediaId/streamId/modality/kind/payload/confidence(0..1)/basis(observed|inferred)/analyzer{id,version,model,runId,paramsHash}/derivedFrom/toleranceMs/createdAt` 与 timing；`rerunLightAnalysis` 或更换 analyzer version 产生新 evidenceId/runId/paramsHash 并保留旧记录。
- **覆盖**：`MediaStreamCoverage` 逐流给出 `status: not_analyzed|partial|full`、`unanalyzed`、`analyzed[]`、`sampled[]`、`gaps[]`、`coveredMs/gapMs`。覆盖只来自分析器实际返回并持久化的 coverage；分析失败/超时不留覆盖，流保持 `not_analyzed` + 完整 gap。`analyzed/sampled` 分列保留原 segment；`gaps` 由已覆盖区间的并集补集计算。`overview` 的 `unanalyzedStreams` 显式列出无覆盖流（例如字幕流），`semantic.status='not_available'` 且空数组附带“不是不存在证据”的提示。
- **错误码**：`MEDIA_INVALID_INPUT / MEDIA_NOT_FOUND / MEDIA_SOURCE_UNAUTHORIZED / MEDIA_SOURCE_UNSAFE_PATH / MEDIA_SOURCE_NOT_FILE / MEDIA_SOURCE_TOO_LARGE / MEDIA_SOURCE_EMPTY / MEDIA_UNSUPPORTED_FORMAT / MEDIA_PROBE_FAILED / MEDIA_ANALYSIS_FAILED / MEDIA_STORE_UNAVAILABLE / MEDIA_MIGRATION_FAILED / MEDIA_WRITE_FAILED / MEDIA_CANCELLED / MEDIA_TIMEOUT / MEDIA_BUDGET_EXCEEDED / MEDIA_NOT_IMPLEMENTED / MEDIA_UNAVAILABLE / MEDIA_INTERNAL_ERROR`。消息不含路径/媒体内容。
- **预留依赖**：`decoder` / `runtime` / `downloader` 已在 `MediaDependencies` 中可注入但本票不调用；service 的 options 带 `signal/budgetMs/imageCapability/sessionId/turnId/requestId`，Host 工具层已接通协作式取消、超时与图像能力查询。`media_tasks` / `sampling_plans` / `media_requests` 表已建立，后台任务/请求-交付流程留给后续工单。

## 安全与授权细节

- **来源授权**：仅 `media_open` 接受来源。Host 在每次工具调用时从 `exec.agent.session.readEvents()` 的当前 turn（最后一个 `turn/start` 起）中，仅取 `source.kind === 'user'` 的直接 `user/message`：
  - 文本里显式带引号的路径、Windows/POSIX 绝对路径、以及带受支持媒体扩展名的裸文件名（不会被路径片段/URL 误捕）→ `localPaths`（相对 cwd 解析为绝对路径）。
  - `{type:'file', attachment}` → `ctx.attachments.fileHostPath(ref)` 解析出 host 路径 → `attachments[{attachmentId,path,name,declaredBytes}]`。
  - 不使用 assistant/tool/上一轮消息，不接受模型给的 `cwd`/授权对象；模型只能传 `path` 或 `attachmentId`。
- **服务二次校验**：请求路径必须与授权规范化后匹配才触碰文件系统；拒绝 NUL/控制字符、URL scheme、UNC/设备命名空间、`..`、Windows 设备名（CON/NUL/COM1…）、逐段 symlink/junction、非普通文件；空文件与超过 `sourceMaxBytes` 拒绝。授权附件 id 不在当前 turn → `MEDIA_SOURCE_UNAUTHORIZED`。错误不泄露路径/存在性。
- **去重不复制**：读原文件流式 SHA-256；asset 以 `content_hash` 唯一。同哈希重新打开复用同一 `mediaId`、streamId、evidenceId 与覆盖，不重新探测/分析；仅追加 host 私有 `media_sources` 引用。数据目录只出现 `media.sqlite`（+ WAL/SHM 临时文件），无媒体副本；结果/渲染无原始路径或 base64。
- **不写 memory / 无 daemon / 无新工具**：无 memory 依赖或导入；无 `listen`/server；恰好五个 `media_*` 工具，没有第六个，也没有 session 事件类型/系统提示改写。
- **Release 清理**：`ctx.effect` 拥有 DB close、`ctx.provide`、tools disposers、客户端 slot/remote/locale registration；工具层 per-call AbortController + timer + listener 在 `finally` 释放并 unref/clear。可选 tools/attachments/llm 缺失时只加 `missing-service:*` 降级，不阻止 Host 启动。

## 自动测试与结果

```sh
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json          # build/typecheck（本 worktree 因 node_modules junction 用 tsc 直跑）
node --test packages/media/test/*.test.mjs                                   # 25 pass / 0 fail（2026-12-22）
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit               # 根通过
```

标准 clone 中可用 `pnpm --filter dsh-copilot-media build|typecheck|test` 与根 `pnpm build|typecheck|test`（脚本已更新）。

测试文件（全部只走公共契约 / `apply` 接缝；真临时 SQLite、假时钟/ID/探针/分析器/硬件、生成 WAV 夹具，无网络/无模型/无 GPU 下载）：

- `test/service.test.mjs`（13 项）：授权（伪造/未授权/上一轮路径、`..`、设备/URI/UNC、junction、目录、空文件、超限、附件）；去重/幂等/不复制/无路径与 base64；规范时间轴/PTS timebase/VFR/点/区间/覆盖；analyzed vs sampled 与 gap 合并；分析器失败降级；重跑与版本升级不可变追加；provenance 字段（basis/derivedFrom/tolerance/payload 冻结）；overview 上限/范围/排序/无效输入；search/read/inspect 结构化未实现且不增加计数；取消/预算/重型分析器隔离；迁移版本过高拒绝写入；关闭重开持久化/删除级联不删原件/幂等；真实 ffprobe+ffmpeg 对生成 WAV 的离线路径。
- `test/host-wiring.test.mjs`（8 项）：无可选服务仍启动/单 SQLite 文件/降级/清理；恰好五工具 schema/并发声明/热重载重复加载无重复注册；真实 `tools.execute` 经 `apply` 路径的授权/附件/上一轮拒绝/未授权路径不探测/结构化错误/render 时间+evidenceId/五工具调用；超时/取消结构化返回无残留；Settings `status` 只读 hardware + not_ready + 无参数泄漏 + 额外参数拒绝；hardware 失败降级；`createImageCapabilityResolver` 的 supported/unsupported/unknown 分支；路径候选提取纯函数。
- `test/client.test.mjs`（4 项）：client 模块 id/inject/locale 字典一致/slot `copilot-media`/仅 `copilotMedia/status` 零参数 descriptor/卸载 dispose；mock React 渲染真实 hardware/VRAM/RAM/disk/not_ready 文本，确认无路径/媒体内容/凭据；缺服务/传输失败/返回 not-ok/降级+GPU 不可用状态。

## 真实 DSH 干净 profile 验收（2026-12-22）

命令：`node packages/media/eval/real-dsh.mjs --report docs/implementation/media/ticket-19-host-tracer-evidence.json`（隔离 `DSH_HOME` 在 `C:/Users/ellio/.dsh/media-acceptance/ticket-19-host-tracer`；结果 JSON 不包含 token/cookie/路径）。28 项检查全部 `passed: true`，摘要：

1. **安装与配置**：clean profile 由 `web` 模板创建；`dsh plugin --profile clean add <worktree>` 成功；dump-config 同时包含 `dsh-copilot`、`dsh-copilot-memory`、`dsh-copilot-media` 独立行；验证-only 探针插件 `t19-media-probe` 仅用于测试（不随产品打包，在 `eval/support/`）。
2. **真实 Host 启动**：`dsh --profile clean --no-open --host 127.0.0.1 --port 0` 启动；真实 `ctx.tools.getAll()` 只出现 `media_open, media_overview, media_search, media_read, media_inspect` 五个 media 工具；host 全为 `independent`，并发标记 open=false、其余=true；`ctx.copilotMedia` ready=true、schemaVersion=1、degraded=[]、toolsRegistered=true。
3. **真实 Settings RPC**：`POST /api/copilotMedia/status` 返回 `contractVersion:1`、`hardware.gpuStatus:'available'`、真实 `NVIDIA GeForce RTX 4060 Laptop GPU`（总显存 8,585,740,288 B；空闲约 3.24 GB；驱动 591.74）、RAM ~34.1 GB 总量、磁盘 ~321 GB 总量/约 7.7 GB 可用；`models.state='not_ready'`、`activeModel:null`、`installedModels:[]`、`speechRecognition/semanticSearch/frameInspection/modelDownload=false`。附加未知参数被 gateway 以 `gateway/arguments-invalid` 拒绝（Host 校验请求参数）。boot HTML 包含 `dsh-copilot-media` 客户端模块。
4. **真实 live Agent 工具调用**：在 clean profile 的 live Session（`agentPreset: standard`，当前用户消息显式给出生成 WAV 的路径）通过 `ctx.tools.execute`：
   - `media_open` → canonical value `ok:true, status:'opened', durationMs:1200`，1 个 `audio/pcm_s16le` 流（`1/16000` timebase、origin 0、16000 Hz），`analysis.runs` 两个 light analyzer `complete`（silencedetect 2 条 evidence、scene-detect 0 条 evidence）；coverage full/1200ms/gap 0；value 与 render 都不含原始路径。
   - `media_overview` → `ok:true`，2 条 `audio_activity` interval evidence：sound `[0,500)`、silence `[500,1200)`（analyzer `ffmpeg-silencedetect@1`，basis observed，confidence 1），各带 `evd_…`；render 同时包含 evidenceId 与时间；`unanalyzedStreams:[]`；`semantic.status:'not_available'`。
   - `media_search` / `media_read` / `media_inspect` → 均 `isError:false`，canonical `{ok:false,status:'unimplemented',error.code:'MEDIA_NOT_IMPLEMENTED'}`，渲染文本说明 not implemented in this build；调用后 counts 仍 assets=1, streams=1, evidence=2, coverage=1, tasks=0, requests=0。
   - 调用前后 `copilotMemory/status` 的 counts 均为 `{active:0,candidate:0,total:0}`：媒体工具未写 memory 账本。
5. **真实热重载（停用/启用）**：通过真实 `ctx.pluginManager.setPluginEnabled(entryId,false)` → result `application:'applied', restartReason:null`；随后 `tools` 中 media 工具 0、`ctx.copilotMedia` 不存在、`/api/copilotMedia/status` 失败。再次 `setPluginEnabled(entryId,true)` → applied；工具恢复 5，`ctx.copilotMedia` ready=true，Settings RPC 恢复，数据库持久化 counts 仍 assets=1/streams=1/evidence=2/coverage=1/schemaVersion=1。
6. **真实卸载**：停止 Host 后 `dsh plugin --profile clean remove dsh-copilot` 成功；dump-config 中不再有 dsh-copilot / dsh-copilot-media 活动行；重新启动 Host 成功，media 工具 0、`ctx.copilotMedia` 不存在、status RPC 失败，证明卸载后无残留注册；Host 子进程已干净退出。

说明：真实 Host 启动 profile 时模型请求/凭据仍可能失败（clean profile 无有效模型凭据），但工具调用通过真实 `ctx.tools.execute` 与 live Agent 完成，不依赖模型输出；本次验收没有下载/加载本地模型，也没有用模型推理做任何媒体分析。Settings 原生页面渲染由 `test/client.test.mjs` 的 mock React 覆盖，真实 boot HTML 仅确认客户端模块已注入；隔离无头 Chrome 视觉核验由 Lead 按需另行记录。

## 已知限制与留给后续工单的部分

- `media_search`（#20）、`media_read`（#21）、`media_inspect`（#22）只注册并诚实返回未实现；没有转写、说话人、声音/音乐标签、embedding/FTS、抽帧/裁剪/重听/缓存复用，也不产生 requested–delivered 记录。`semantic` 目录固定 `not_available`（空数组不代表不存在）。`media_requests` 表目前无写入。
- `media_tasks` / `sampling_plans` / 后台队列 / 取消 / 续跑 / 预算细化为骨架；本票仅同步轻量探测+结构分析，`listTasks()` 为空。GPU 串行准入/模型运行时/下载器/解码器只是可注入类型，未实现任何模型管理操作或下载 UI（Settings 只读 `status`，无写 RPC）。
- 源失效检测（移动/修改/删除后 `stale/missing`）、TTL 清理、媒体删除的 UI、派生缓存清理仅完成 `deleteMedia` 的 SQLite 级联删除；没有 FTS/vector/cache 文件需要清理。`deleteMedia` 不删除原件。
- 结构分析置信度固定为 1（确定性阈值规则分数，不是校准概率）；silencedetect 阈值 `-35 dB / 350 ms`、scene threshold `0.3` 是起始值，未经金标标定；只测了生成 WAV（tone+silence）；镜头切点没有真实视频夹具测试/验收。后续应补充带音轨视频、VFR 真夹具、长时/多流夹具。
- 分析器只支持 `ffmpeg-silencedetect@1` 与 `ffmpeg-scene-detect@1`；Audio 结构分析依赖 ffmpeg/ffprobe 在 Host PATH 可解析（已兼容 POSIX 风格 PATH）；若宿主完全无 ffmpeg，则 `media_open` 的轻量分析降级（probe 必需），Settings 会显示 `hardware-probe-unavailable` 等降级原因。
- 授权从当前 turn 的直接用户文本/附件块推导；不接受任意 URL、网络共享、symlink/junction、相对路径中的 `..`；用户以非常规方式（例如图片等非 file 附件块）提供的媒体不会自动授权。真实附件路径授权目前仅由单元测试里的 Host 适配（假 attachments 服务）覆盖；真实 DSH live Agent 验收只走了本地路径来源。
- 真实 DSH 验收只验证了 boot HTML 的 client 模块注入与 RPC；未在真实浏览器中点击原生 Settings 页面（由 Lead 的隔离 headless Chrome 或后续验收补）。
- 工具输出字符/总像素的全局硬预算未在 #19 强制（renderer 有界展示 stream/coverage 前 24 项，结构项由 limit 上限约束）；长媒体 evidence 数量/输出大小限制将在后续读取/检查工单完善。
- 真实 Host 的自动验收依赖本机安装的 DSH 0.3.0-rc.4 与 Electron-as-Node；不属于 CI，不访问外网/不调用模型推理。
