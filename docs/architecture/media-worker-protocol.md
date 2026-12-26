# 媒体 worker 协议与运行时骨架（Issue #74）

> **#79 最终验收修订（2026-12-24）**：本文件是分票实现记录；其中“未完成/未验收/旧实现仍保留”等表述以 [Spec #67 最终验收报告](../acceptance/spec-67-final-acceptance.md) 为准。win32-x64 的 Node 26.14 与 DSH Electron Node 24.22 加载、真实 DSH 0.3.0-rc.5 clean profile 最小全链路、打包内容校验与迁移后性能基线已实测；跨平台/代码签名、未迁入 Rust 的能力与旧 342 条测试的逐条等价迁移仍未完成。

- 状态：已实现并切换（#75 媒体核心、#76 检索/派生索引、#77 运行时/维护、#78 五工具/设置/授权/图像端口全部走 worker；旧 TS 媒体领域实现与旧测试已删除）
- 上位决策：[ADR-0015](../adr/0015-host-agnostic-domain-seams-and-rust-core.md)；契约基线：[domain-contracts.md](domain-contracts.md)
- 范围：插件拥有的 Rust 媒体 worker 二进制、stdio 长度前缀 CBOR RPC、握手、请求/事件/信用/取消/产物、TS 宿主监督者与生命周期；#75 起含 Rust 独占媒体 SQLite（v6 原地升级到 v7）、结构探针/轻量音频活动与镜头切换分析、证据/覆盖、采样与 `media.open/overview/read/inspect`。检索与 defaults reconnaissance 仍由后续票实现。

## 1. 模块与边界

| 产物 | 位置 | 职责 |
|---|---|---|
| Rust 媒体 worker | `crates/dsh-copilot-media-worker/` | 固定二进制 `dsh-copilot-media-worker`；stdin/stdout 协议 + 脱敏 stderr；不监听 TCP/HTTP，无网络依赖 |
| 协议/帧/黄金样本 | `src/protocol.rs`、`tests/golden.rs`、`tests/golden-v1.json` | 消息类型、长度前缀、标志位、canonical CBOR、双端黄金帧 |
| 隔离与日志 | `src/isolation.rs`、`src/log.rs`、`src/main.rs` | Windows Job Object（`KILL_ON_JOB_CLOSE`）/ Unix 进程组 + `PR_SET_PDEATHSIG`；静态脱敏 stderr |
| RPC 服务端 | `src/server.rs` | hello→ready、req 分发、job 事件、信用背压、双时钟取消/超时、产物分块拉取、幂等键与测试钩子 |
| TS 传输/协议 | `packages/media/src/infrastructure/media-worker/{protocol,cbor}.ts` | 与 Rust 等价的帧、canonical CBOR 编解码与封闭式校验 |
| TS 监督者/端口实现 | `.../supervisor.ts`、`process-tree.ts`、`index.ts` | 懒启动、握手校验、ReqId、信用窗口、取消/截止、产物校验、崩溃失败、重启代次、空闲退出、排空/卸载清理；实现 `dsh-copilot-contracts` 的 `MediaWorker` 端口 |
| 插件生命周期 | `packages/media/src/index.ts` | 每个插件实例构造一个懒 `MediaWorkerSupervisor`，`ctx.effect` 拥有卸载清理；提供 `copilotMediaWorker` 供 #75+ 适配器使用 |
| 端口契约 | `packages/contracts/src/worker.ts` | `MediaWorker`、选项、快照与协议常量；根导出和 `./worker` 导出；协商能力追加 `media` |
| 媒体领域核心（#75） | `crates/dsh-copilot-media-worker/src/media/` | SQLite schema v1–v7 迁移（v7 预留 sampling policy 字段与 recon 表）、证据只追加触发器、派生覆盖/时间线、cursor read、采样计划、真实 ffprobe/ffmpeg sidecar、artifact 缓存 |
| 宿主无关媒体适配器（#75） | `packages/media/src/adapters/rust-media-module.ts` | `RustMediaModule` 仅经 `MediaWorker` 端口翻译 `MediaCallCtx`、错误码与五用例；`search` 明确返回 `MEDIA_NOT_IMPLEMENTED`；不写 SQL、不 spawn、不 fetch |
| 构建/暂存 | `packages/media/scripts/build-media-worker.mjs` | 编译并复制到固定路径 `packages/media/bin/<platform>-<arch>/dsh-copilot-media-worker[.exe]`；不提供任意路径环境开关 |

该运行时模块单独命名并位于 `packages/media/src/infrastructure/media-worker/`（不在 `adapters/`），不承载业务 SQL、模型、数据库或旧 `MediaService` 领域逻辑；`test/architecture-boundaries.test.mjs` 新增了越界与无网络/无裸打印检查。

## 2. 分帧与 canonical CBOR

```text
+----------------+---------+------------------------------+
| length: u32 BE | flags:  | payload: CBOR message        |
| (1 + payload)  | 1 byte  | (definite, canonical)        |
+----------------+---------+------------------------------+
```

- `length` 覆盖 flags 字节 + CBOR payload；默认上限 `1 MiB`（`MEDIA_WORKER_MAX_FRAME_BYTES`）。零长度、超限、长度截断、未知 flags 位、非法/尾随 CBOR、未知消息类型均拒绝。
- `flags = 0x01` 控制帧（hello/ready/req/accepted/credit/cancel/pull/done/fail）；`flags = 0x00` 数据帧（event/blob）。worker 写端优先发送控制帧；任何其它标志位为协议错误。
- payload 为确定性 CBOR：定长编码、最短整数、文本键按 UTF-8 字节序排序、字节串用 major 2；支持 null/bool/int/float64/text/bytes/array/map；拒绝标签、不定长与超过 64 层的嵌套。TS 与 Rust 编码器对同一消息产生完全相同的字节。
- 黄金帧：`crates/dsh-copilot-media-worker/tests/golden-v1.json` 覆盖 11 种消息（hello/ready/req/accepted/event/credit/cancel/pull/blob/done/fail）；Rust `tests/golden.rs` 与 TS `packages/media/test/media-worker-protocol.test.mjs` 都校验 hex 逐字节相同并可往返。
- 消息为带 `type` 标签的 CBOR map，camelCase 字段；两端都拒绝未知字段（TS 运行时逐类校验 + Rust `deny_unknown_fields`）。

## 3. 握手（hello → ready，fail-closed）

- 宿主每次 spawn 生成 32 字节随机 token（hex），仅经子进程环境变量 `DSH_MEDIA_WORKER_TOKEN` 传递；不进入 argv、日志或错误消息。worker 用常量时间比较校验；错误为 `UNAUTHENTICATED`。
- 宿主 hello：`token`、`protocolMin`/`protocolMax`（当前 1..1）、`schemaVersion`（= 媒体契约版本 1）、`capabilities`、`requiredCapabilities`（至少 `status`、`ping`）、`client`。
- worker 校验：协议版本区间与 `[1,1]` 有交集、schema 版本一致、required/必需 capability 都被支持；协商结果取交集。`ready` 返回 `protocolVersion`、`schemaVersion`、`build{name,version,target}`、`capabilities`、`workerPid`。
- 任何不匹配：worker 发送 `fail`（无 id/jobId；`PROTOCOL_MISMATCH` 或 `UNAUTHENTICATED`），随后退出码 2；宿主收到后再校验 ready 的版本/schema/必需能力，不合即 `PROTOCOL_MISMATCH` 或 `DEADLINE_EXCEEDED` 并终止子进程，不继续发送业务请求。

## 4. 消息与方法

| type | 方向 | 字段 | 说明 |
|---|---|---|---|
| `hello` | H→W | token, protocolMin, protocolMax, schemaVersion, capabilities, requiredCapabilities?, client? | 首帧；只能一次 |
| `ready` | W→H | protocolVersion, schemaVersion, build, capabilities, workerPid | 握手成功 |
| `req` | H→W | id(ReqId), method, params?, jobId?, deadlineMs?, idempotencyKey? | ReqId 每连接唯一；`jobId` 仅 job 方法（宿主生成）；`media.admin.analyze` 可选带 `jobId` 以接收按信用发送的进度 event |
| `accepted` | W→H | id, jobId | job 已受理 |
| `event` | W→H | id, jobId, seq, data | 数据帧；`seq` 每 job 从 1 严格递增 |
| `credit` | H→W | jobId, events, bytes | 宿主授信；worker 不得超窗发送 |
| `cancel` | H→W | id?, jobId?, reason? | 双时钟取消：宿主计时器/AbortSignal 与 worker 计时器都会触发 |
| `pull` | H→W | id(ReqId), jobId, artifactId, offset, maxBytes, deadlineMs? | 拉取产物分块 |
| `blob` | W→H | id, artifactId, offset, totalBytes, data(bytes), eof | 数据帧；一次 pull 对应一个 blob（≤ maxBytes） |
| `done` | W→H | id, jobId?, result | 唯一成功终态 |
| `fail` | W→H | id?, jobId?, error{code,message,retryable,details?} | 唯一失败终态；握手失败无 id/jobId |

最小方法：

- `status`：幂等；返回 `worker`, `protocolVersion`, `schemaVersion`, `workerPid`, `uptimeMs`, `activeJobs`, `completedJobs`。
- `ping`：幂等；参数 `delayMs?`、`echo?`；可被取消/截止打断，返回 `pong`, `workerPid`, `uptimeMs`, `echo?`。
- `stream`：参考 job 方法（为 #75+ 验证信用/取消/产物通道）：要求宿主 `jobId`；参数 `events?`(≤10000)、`eventBytes?`(≤64KiB)、`delayMs?`、`artifactBytes?`(≤64MiB)、`artifactSeed?`。依次发送 `accepted`，按信用发送 `event`，完成发送 `done`；有产物时 `result.artifact` 为 `ArtifactRef`。
- `media.open` / `media.overview` / `media.read` / `media.inspect`（#75）：参数固定为 `{ input, ctx }`；`input` 对应 `packages/contracts/src/media.ts` / `crates/dsh-copilot-contracts/src/media.rs` 的同名 DTO；`ctx` 为 `MediaCallCtx` 的 wire 形态（`signal` 为 runtime-only 不跨 wire）。`media.open` / `media.read` / `media.inspect` 要求 `idempotencyKey`；`media.overview` 幂等。`media.inspect` 若需要随后 `pull` 帧产物，请求必须带宿主生成的 `jobId`；done 后该 job 可接受 `credit/pull`。方法清单与幂等策略见共享黄金 `crates/dsh-copilot-media-worker/tests/media-methods-v1.json`，Rust 与 TS 各校验一次。
- `media.admin.runtime` / `media.admin.maintain`（#77）：同样 `{ input, ctx }`，但 `ctx` 是 `CallCtx`（无 turn 输入）。`input` 为 `MediaRuntimeAdminRequest`（9 个模型/运行时动作）或 `MediaMaintenanceAdminRequest`（维护/清理/一致性）；两者有副作用，强制 `idempotencyKey`。共享黄金 `tests/media-admin-methods-v1.json`（Rust `MEDIA_ADMIN_METHODS` + TS `methodPolicy`）。worker 的 pinned manifest 路径来自环境变量 `DSH_MEDIA_MODEL_MANIFEST`（host 拥有，不在请求里传路径/URL）。详见 [media-runtime-migration.md](media-runtime-migration.md)。
- `media.admin.access`（#56）：`{ input: MediaAccessAdminRequest, ctx: CallCtx }`，强制 `idempotencyKey`；host-only `MediaAdministration.access` 的 `list/grant/revoke`（不是第六个模型工具）。`grant` 是重新授权/显式 opt-in 入口，`revoke` 撤销 live grant，`list` 返回无路径的 grant 元数据（mediaId/sourceId/contentHash/主体/lineage/ops/过期/撤销）。共享黄金 `tests/media-admin-methods-v1.json` 已含该 7 个 admin 方法。
- `media.admin.analyze`：同步 RPC；`input` 为 `MediaAnalysisAdminRequest`。`light` 结构重跑与已配置的 `speech`（Whisper）真实转写都同步执行并返回终态 `MediaAnalysisAdminResult`；`speech` 可用 `input.range={startMs,endMs}` 限定窗口，未配置返回 `MEDIA_NOT_INSTALLED`，无音轨返回 `MEDIA_UNAVAILABLE`，适配器失败透传稳定码。若宿主在 req 中带 `jobId` 并授信，worker 先发 `accepted`，再以 `event{taskId,kind,status,progress,stage}` 报告真实阶段边界（不是模型内部百分比）；无 `jobId`/信用时不发送事件。`action:'cancel'` 作为独立请求经共享取消登记取消正在运行的 ffmpeg/whisper 子进程，终态幂等；推理期间不持 SQLite 连接锁，提交阶段短事务写回不可变证据/覆盖/run。speakers/tags/diarization 仍显式 `MEDIA_NOT_IMPLEMENTED`。
- `media.search`（#76）：幂等；参数 `{ input, ctx, embedding? }`，`input` 为 `MediaSearchRequest`，可选 `embedding = { model: MediaEmbeddingModelInfo, queryVector: number[] }` 是宿主提供的嵌入身份 + 查询向量（worker 不调用模型）。返回 `MediaSearchResult`，并在可选明细分中携带旧契约兼容的 `coverage`/`coverageStatement`/`coverageUnknown`/`index`/`retrieval`/`limits`/`requested`/`continuation`/`embeddingIndex` 与命中 `matchReason`/`matchedTerms`/`phraseMatch`/`lexicalScore`/`semanticScore` 等；默认 `mode=hybrid` 且在无 embedding 时显式降级为 `lexical` 并报告 `degradedReasons`。`media.search.index`（`MediaIndexAdminRequest` → `MediaIndexAdminResult`）、`media.search.consistency`（`{action:'check'|'repair'}`）与 `media.search.embedding`（`{mediaId, model, vectors:[{evidenceId, vector}]}`）均为非幂等方法并要求 `idempotencyKey`。
- worker 通过环境变量 `DSH_MEDIA_DB_PATH` 打开宿主拥有的媒体 SQLite；未配置时 `status/ping` 仍可用，`media.*` 以 `MEDIA_STORE_UNAVAILABLE` fail-closed。`DSH_MEDIA_FFMPEG` / `DSH_MEDIA_FFPROBE` 可覆盖 sidecar 绝对路径；默认从 PATH 解析，不经过 shell。领域失败统一为 `MEDIA_*` 稳定码（例如未授权 `MEDIA_SOURCE_UNAUTHORIZED`、源文件不存在/已变更 `MEDIA_SOURCE_NOT_FILE`、预算 `MEDIA_BUDGET_EXCEEDED`）。worker 基础设施取消/截止仍分别发送 `CANCELLED` / `DEADLINE_EXCEEDED`；`RustMediaModule` 把它们映射为 `MEDIA_CANCELLED` / `MEDIA_TIMEOUT`，其它 `MEDIA_*` 原样传递。
- **#56 授权**：`media.open` 校验 `ctx.inputs` provenance 后在 v9 `media_access_grants` 中为 host-resolved `ctx.lineage`（TS 适配器在 `wireContext` 透传；缺失时 worker 回退到 Actor 的 `session` scope）创建/续期 grant；`media.overview/read/search/inspect` 在 `MediaCore` 数据层强制 live grant 校验，无 grant、foreign、过期或撤销均返回 `MEDIA_SOURCE_UNAUTHORIZED`。直接 `MediaCore` 调用或直接 worker RPC（无 grant ctx）同样被拒；`grantId` 不是模型输入，仅 admin `media.admin.access` 使用。worker 信任宿主经 stdio 下发的 `MediaCallCtx`（单连接宿主边界）；显式 host opt-in grant 由 `media.admin.access` 管理。
- 测试钩子（仅 `DSH_MEDIA_WORKER_TEST_HOOKS=1`）：`test.effect`（要求 `idempotencyKey`，同键去重并模拟一次可重试失败 `failRetryableOnce`）、`test.spawnDescendant`（返回测试后代 pid）。生产未设置该环境时返回 `UNSUPPORTED`。

错误码：未知方法返回 `fail{code:UNSUPPORTED}` 且连接保持健康；畸形帧/未知类型/超限/错误 flags 返回 `fail{code:INVALID_INPUT}` 后退出 2（fail-closed）；重复 ReqId → `INVALID_INPUT`；重复/超长 jobId → `CONFLICT`/`INVALID_INPUT`；取消 → `CANCELLED`；超时 → `DEADLINE_EXCEEDED`；产物缺失 → `NOT_FOUND`；宿主产物校验失败 → `MEDIA_HASH_MISMATCH`。所有错误消息为有界静态诊断，不含路径/转写/凭据/参数。

## 5. 信用窗口与背压

- 信用按 job 计：`events` 与 `bytes`。宿主在 `/stream` 请求后发送初始 `credit`（默认 events=8、bytes=1MiB；测试可设 `eventWindow`/`byteWindow` 并关闭 `autoCredit` 手动调用 `grantCredit`）。
- `event` 成本：1 个事件信用 + `data` 的 canonical CBOR 字节数；`blob` 成本：`bytes` 等于数据字节数。信用不足时对应 job/pull 线程在条件变量上等待，不预生成无界事件/分块；消耗在锁内原子完成。
- 宿主自动信用：收到事件后按窗口半量阈值补授；`pullArtifact` 每块发送仅够该块 `maxBytes`（上限 512KiB）的字节信用。
- 垃圾流/非法响应不会扩大缓冲：stdout 增量解码器先检查长度上限与 flags，再读取 payload。

## 6. 取消、双时钟与终态

- worker 用单调时钟记录 `deadline = Instant::now() + deadlineMs`；等待使用条件变量定时唤醒，取消帧立即唤醒；到点由 worker 发送 `fail{DEADLINE_EXCEEDED}`。
- 宿主计时器：`hostTimeoutMs ?? (deadlineMs + deadlineGraceMs)`（默认 grace 250ms）；AbortSignal 或宿主计时器到点会发送 `cancel`（带 id、适用时带 jobId），并立即以 `CANCELLED`/`DEADLINE_EXCEEDED` 结束本地 Promise。worker 对已放弃请求的迟到帧被忽略（不会再次终态）。
- 每个 request/job 在状态锁下只有一次 `terminal` 转换：成功 `done`，或唯一失败 `fail`；`accepted` 后可有多条 `event`，之后恰好一条终态。取消优先于成功完成（若取消标志在终态前记录）。
- 仅非 job 请求在失败为可重试且（方法幂等，或带 `idempotencyKey`）时最多自动重试一次（新 ReqId、同幂等键）；有副作用且无幂等键的方法（如 `test.effect`）宿主在 spawn 前拒绝 `INVALID_INPUT`。崩溃/超时/取消永不重放；未知方法不自动重试。

## 7. 产物通道

- worker 的 `done.result.artifact` 只给 `ArtifactRef{artifactId, mediaType, bytes, sha256}`；字节留在 worker，宿主不写文件系统。
- 宿主 `pullArtifact(ref, {jobId, maxBytes?, signal?, deadlineMs?, hostTimeoutMs?})` 循环授信 + `pull`，校验每块 `artifactId/offset/totalBytes/eof/maxBytes` 与最终长度，再计算 SHA-256 与 `ref.sha256` 比较；不匹配抛 `DomainError(MEDIA_HASH_MISMATCH)`，不把数据交给调用方。
- `media.inspect` 的帧字节在 worker 内写入 `<DB parent>/media-worker-artifacts/`（先写临时目录再重命名），SQLite 保存 artifact/evidence/sampling plan 引用；worker 内存按 job 关联 `ArtifactRef`，未崩溃时通过 `pull` 分块读取并校验 SHA-256。同请求缓存可复用已落盘产物而不重复追加证据；崩溃后的 spool 租约回收仍属后续票。

## 8. 生命周期与进程清理

- 插件 `apply` 为每个插件实例创建一个 `MediaWorkerSupervisor`；构造/挂载不 spawn；首个 `request`/`pullArtifact` 才懒启动（并发启动共享同一 handshake）。同一 supervisor 同时只有一个 worker/generation。
- 崩溃（非预期退出）：所有未决请求/拉取立即以 `WORKER_CRASHED`（`retryable:false`）拒绝，不自动重放；状态置 `crashed`，不自动重启；下一次显式请求才懒启动新 generation（`spawnCount`/`restartCount` 可观测）。
- 空闲退出：无 pending/job 且达到 `idleTimeoutMs`（默认 30s；测试可设短值）时关闭 stdin 优雅退出，超时则终止进程树；状态回 `stopped`，下次请求启动新 generation。
- 热重载 `drain(timeoutMs?)`：停止接纳新请求（`BUSY`），对在途请求/拉取发送 `cancel`，等待其结算/超时本地拒绝 `CANCELLED`，随后关闭 stdin 并确保旧进程退出；之后该 supervisor 可再次懒启动新 generation。
- 卸载 `close()`（幂等、最终关闭）：取消在途调用，等待排空，终止并等待进程退出；之后 `request` 返回 `UNAVAILABLE`。插件 `ctx.effect` 注册该清理；卸载/热重载时旧实例被排空并回收。
- Windows：worker 启动时自建 Job Object，设置 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 并 `AssignProcessToJobObject` 自身；正常退出、被杀或句柄随进程死亡关闭都会终止 job 内全部后代。宿主 `killProcessTree` 先 kill worker 并以 `taskkill /PID <pid> /T /F` 作为兜底。
- Unix：宿主以 `detached:true` spawn（新进程组），worker 也 `setpgid(0,0)` 并设置 `PR_SET_PDEATHSIG=SIGKILL`；宿主清理以 `process.kill(-pid,SIGKILL)` 杀整个进程组；测试后代同样设置父死亡信号。
- 日志只写 stderr：`dsh-media-worker event=<static> [category=<closed>]`；token/参数/路径/转写/凭据不进入日志。panic hook 只输出静态 `event=panic category=internal`。stdout 仅由单一写线程输出帧（控制帧优先）。

## 9. 构建、验证与故障注入

```bash
node packages/media/scripts/build-media-worker.mjs            # debug -> packages/media/bin/<platform>-<arch>/
node packages/media/scripts/build-media-worker.mjs --release  # 发布二进制（根 pnpm build 使用）
pnpm --filter dsh-copilot-contracts test
pnpm --filter dsh-copilot-media test   # 自动构建 worker 并运行全部媒体/worker 测试
pnpm test:cargo:media                  # Rust 协议/黄金帧/worker 真二进制集成测试
node --test test/architecture-boundaries.test.mjs
pnpm --filter dsh-copilot-media smoke:worker  # 经 TS 监督者驱动真实二进制 status/ping
```

覆盖：黄金帧与逐字节往返（Rust+TS）；畸形/未知类型/未知字段/超限/未知 flags；版本/schema/能力/token 握手失败；真实与 fake worker 背压（事件信用、字节信用）；取消/宿主时钟/worker 时钟/错过帧忽略；崩溃 WORKER_CRASHED 不重放与重启；空闲退出；热重载 drain 与卸载清理；Windows Job Object 后代回收（close 与崩溃两种路径）；产物分块/信用/哈希不匹配/拉取中崩溃；幂等键去重与仅一次重试；stdout 仅帧与 stderr 脱敏。fake worker 位于 `packages/media/fixtures/fake-media-worker.mjs`，真实二进制由 `cargo build`/暂存脚本提供。

## 10. 为 #75–#78 预留的扩展点与已知边界

- **#75/#76 领域方法与模型运行时**：沿用 `WireMessage` 版本化 map 与 `req` 分发；`methodPolicy()` 注册新方法的幂等/幂等键要求；worker 内新增 SQLite/模型/分析器模块并独占文件锁，宿主只经 `MediaWorker` 端口调用；反向 `host.infer`/产物/授权端口可新增带独立版本或可选字段的消息并由 golden 扩展。
- **#77 宿主适配器**：插件已提供 `copilotMediaWorker` supervisor 实例；适配器将 `CallCtx`/`MediaCallCtx`、当前 turn 输入、图像能力、`attachments.saveImages` 映射到 `request/pullArtifact`；错误码由 `DomainError` 映射到既有 `MediaError`（不改旧领域实现，等 #78）。
- **#78 已切换**：旧 `MediaService` TS 领域逻辑与旧测试已删除；五工具、apply 生命周期、Settings remote-methods、当前 turn Actor/grants、图像能力/同意与附件回写全部走 worker 适配层。worker 二进制随包打包/签名/多平台矩阵与 Electron Node 24 ABI 验收、取消/崩溃恢复的 spool 租约回收仍未完成。工具输出富展示字段/推理适配器/admin 其余角色的当前缺口见 `media-host-switch.md`。
- #75 切片边界：`media.open/overview/read/inspect` 已真实经 worker RPC 端到端可用；媒体 SQLite 由 worker 独占，v6 老库原地升级到 v7；ffprobe/ffmpeg 通过 worker 内 sidecar 适配器真实调用；证据只追加，来源缺失/变更后历史证据保留但不再作为当前观察，显式删资产时 tombstone + 审计 + 级联删除。**#76 已补齐** `media.search` 与派生 FTS/embedding 索引：分词与词法评分、标签/说话人/精确标签/模态过滤、FTS 索引重建/损坏校验/版本不匹配重建、一致性检查/修复、可选 embedding 混合检索与降级、覆盖语义；`RustMediaModule.search` 经 true RPC 调用。仍未实现：inspect 的音频模态（返回缺失 `audio_not_configured`）、speech/tags/speakers/embedding 分析器运行时、模型管理与默认侦察编排；由 #77 与 Spec #55 子票扩展。
- #77 切片：模型运行时与维护的 worker 切片见 [media-runtime-migration.md](media-runtime-migration.md)：pinned manifest/硬件探测/下载校验/档位与运行时监督/smoke/维护清理已进入 `runtime/` 与 `media/maintenance.rs`；`RustMediaAdministration` 经 `media.admin.runtime`/`media.admin.maintain` 暴露给设置页。后续补齐轮已把 `MediaAdministration.index/analyze/music/inspectDelivery` 与 Whisper inspect audio 接入真实 Rust 执行；仍未迁：sherpa-onnx speaker/diarization、ONNX tags/embedding 适配器。

## 11. 补齐轮 3：反向 `host.infer`（Issue #92）

- 能力协商：worker 的受支持能力新增 `host-infer`、`host-infer.classify`、`host-infer.embed`。TS 宿主仅当显式提供 `MediaWorkerSupervisorOptions.hostInfer = { port, target, operations? }`（`MediaRuntimeOptions.hostInfer` 由插件透传）时才在 hello 中提供这些能力：`operations` 省略表示声明 classify + embed（**不含** `complete`）；只声明 `['classify']` 时仅协商 `host-infer.classify`，不会宣称 embedding/semantic 可用。Round 4 新增 `host-infer.complete`（匿名 speaker diarization）为显式 opt-in：只有 `operations` 明确包含 `complete` 才协商该能力，`operations` 省略时不宣告。worker 按交集启用对应操作；未协商的操作一律不可用（tags `MEDIA_NOT_INSTALLED`、embedding rebuild `ok:false`、hybrid 搜索降级 lexical）。没有自动回退到本地或旧 TS 实现，也没有内置 provider/凭据/网络。`RuntimeService.status` 的 `tagAvailable`/`semanticSearchAvailable` 与 detail 的 `soundMusicLabels`/`semanticSearch` 分别取自 `host-infer.classify`/`host-infer.embed` 协商结果，不硬编码、不猜测。
- 新控制帧（全部 flags=1，canonical CBOR，`deny_unknown_fields` / TS 运行时逐字段校验；`tests/golden-v1.json` 现覆盖 15 种消息）：
  - `inferReq`（W→H）：`id`（连接内唯一 InferId）、`parentRequestId`（发起该推理的 worker wire 请求 id；supervisor 只按它绑定 host 快照身份，不信任帧内 `ctx.requestId`）、`operation`（`complete|embed|rerank|classify`）、`input`、可选 `timeoutMs` / `deadlineMs`（相对剩余预算）、`ctx`（原始 `CallCtx` wire 形态，runtime-only `signal` 不序列化）。宿主 supervisor 的推理计时器以 host-issued `CallCtx.deadline` 为准；worker 帧的 `timeoutMs/deadlineMs` 只在 host 未给 deadline 时作为有界回退。无法绑定 host 快照的 `parentRequestId` 直接回 `inferFail{FORBIDDEN}`，不占用 pending 槽位/不创建计时器。
  - `inferRes`（H→W）：`id` + `result`（`HostInferResult { output, usage? }`）。
  - `inferFail`（H→W）：`id` + 稳定 `DomainErrorInfo` 错误码；宿主不把 provider 诊断文本/凭据透传给 worker。
  - `inferCancel`（W→H）：`id` + 可选 `reason`（`cancelled` / `deadline`）；worker 在发起请求的 `CallCtx` 取消或截止时间到达时发送，并立即忽略该 id 的迟到响应（有界 retired 集合）。
- 大小/并发上限：worker 侧请求 JSON 输入与结果输出各 ≤ 256 KiB（`MAX_HOST_INFER_REQUEST_BYTES/RESPONSE_BYTES`），单连接最多 16 个并发未决推理；单次 timeout 0 < t ≤ 600 000 ms，默认 120 000 ms；worker 内还有帧上限兜底。TS supervisor 在把 `HostInferResult.output` 写回前同样检查 CBOR 结果大小 ≤ 256 KiB；超出时回 `inferFail{MEDIA_BUDGET_EXCEEDED}`。无效/超大/未协商的 `inferReq` 是协议违规并按 fail-closed 处理当前 worker generation。
- 取消/截止：worker 的 `InferChannel` 在等待循环中每 ≤10 ms 观察 `CallCtx.is_cancelled()` 与相对 deadline；超时返回 `MEDIA_TIMEOUT`，取消返回 `MEDIA_CANCELLED`，并向宿主发送 `inferCancel`。宿主 supervisor 收到 `inferCancel`/请求终止/drain/close/worker 退出时 abort 传给 `HostInfer.infer(request, ctx)` 的 `AbortSignal`；宿主自己的 deadline timer 也会 abort 并回 `inferFail{DEADLINE_EXCEEDED}`。`workflow` 不自动重放已取消/超时的推理。
- TS 路由：`MediaWorkerSupervisor` 对 `inferReq` 构造 `HostInferRequest { operation, target: hostInfer.target, input, timeoutMs? }` 与带 `AbortSignal` 的 `CallCtx`，调用宿主显式注入的 `HostInfer` 端口；`provider/model/credentialRef` 由宿主配置决定，worker/协议/DTO 不携带秘密。端口抛非 `DomainError` 一律 `HOST_PORT_FAILED`；`DomainError` 保留 code/retryable（消息替换为静态安全文本）。
- 已接线分析器（详见 g3 验收记录）：`media.admin.analyze target:tags`（`classify`；写不可变 sound_label/music_label 证据、tag coverage、analysis_runs、media_tasks；同 identity/内容/range 可复用 completed run，取消/失败诚实落 task 状态）与 embedding 生成（`media.admin.index index:embedding action:rebuild` 的 `embed` 生成 + `media.search` 在 hybrid/semantic 下的 query embedding）。speakers/diarization 仍未实现（`MEDIA_NOT_IMPLEMENTED`）。
