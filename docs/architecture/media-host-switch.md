# 媒体宿主适配器切换（Issue #78）

> **#79 最终验收修订（2026-12-24）**：本文件是分票实现记录；其中“未完成/未验收/旧实现仍保留”等表述以 [Spec #67 最终验收报告](../acceptance/spec-67-final-acceptance.md) 为准。win32-x64 的 Node 26.14 与 DSH Electron Node 24.22 加载、真实 DSH 0.3.0-rc.5 clean profile 最小全链路、打包内容校验与迁移后性能基线已实测；跨平台/代码签名、未迁入 Rust 的能力与旧 342 条测试的逐条等价迁移仍未完成。

- 状态：已切换并删除旧 TS 媒体领域实现与旧测试。没有双写、没有生产回退开关、没有第六个工具。
- 生产路径：`apply(ctx, config, runtimeOptions)` → 每个插件实例一个 `MediaWorkerSupervisor` → `RustMediaModule`（五用例 + artifact pull）/`RustMediaAdministration`（Settings runtime/maintain）→ 插件拥有的 Rust worker 子进程 → 独占 `media.sqlite` 与 sidecar。

## 职责分层

| 层 | 文件 | 只做什么 |
|---|---|---|
| Cordis/生命周期 | `src/index.ts` | 构造 supervisor/adapter/facade；注入 dataDir、DB path、pinned manifest 路径与固定 PATH/ffmpeg 覆盖；`ctx.effect` 管理 worker close/provide 与工具注册；缺失可选宿主服务只记 degraded。 |
| 工具 schema/render/翻译 | `src/tools.ts` | 固定 `media_open/overview/search/read/inspect`；参数白名单/边界校验；旧工具入参 → `MediaOpenRequest/...`（startMs/endMs → half-open range）；工具超时 + caller AbortSignal → signal/deadline；错误 → `MediaError` 码/envelope；不可信文本转义 render；inspect 仅在图像能力 supported 且宿主 `OutboundPolicy` 明确允许时 pull→saveImages→hostImage 块，否则 `text_degraded`。 |
| 身份/来源/图像能力 | `src/host.ts` | 只从 live Session 当前 turn 直接 user message/DSH file attachment 生成 Actor + MediaInputGrant + turnId；没有 `turn/start` 时授予空集合（fail-closed），缺 `source.kind === 'user'` 的消息不授权；`ctx.llm.resolveModelInfo` 解析当前 session route 的 inputModalities；不读取模型参数作为授权。 |
| 出站许可（operator opt-in） | `src/outbound-policy.ts` | 宿主许可策略：仅当插件 config `outboundOperatorPolicy.enabled === true` 时启用；校验 consent/license 记录标识、purpose/sourceKind/mediaType 白名单、可选 principal 限定与 `expiresAt`，任何缺失/非法/过期/未覆盖都拒绝并审计；默认未配置不注入策略（fail-closed）。不含媒体领域规则。 |
| Settings remote-methods | `src/service.ts` | `ctx.copilotMedia` 薄 facade：校验固定 id/boolean/参数个数，九个 direct remote 方法翻译为 `MediaAdministration.runtime` 动作；`status()` 合并 worker 的只读展示 detail。无 SQL/spawn/fetch/领域状态机。 |
| 领域协议适配 | `src/adapters/` | `RustMediaModule`/`RustMediaAdministration` 仅序列化 ctx/deadline/signal/idempotencyKey、调用 `MediaWorker`、映射 DomainError → MediaError 码、pull artifact。 |
| 基础设施 | `src/infrastructure/media-worker/` | CBOR 长度前缀协议、握手、credit、取消、supervisor/进程树清理、artifact 拉取；无业务 SQL/领域逻辑。 |
| 领域内核 | `crates/dsh-copilot-media-worker/` | 全部媒体规则：来源授权校验、哈希/去重、ffprobe/ffmpeg、证据/覆盖/采样/read/inspect、FTS/embedding 检索、maintenance、manifest/下载/校验/解压/运行时监督。 |

## 错误/安全/输出

- DomainError 码 `MEDIA_*` 经适配器原样/稳定映射为 `MediaError`（CANCELLED→MEDIA_CANCELLED、DEADLINE_EXCEEDED→MEDIA_TIMEOUT、UNAVAILABLE→MEDIA_UNAVAILABLE 等）；工具错误带 `contractVersion/ok:false/tool/status:error/error{code,category,message,retryable}/coverageUnknown`。
- 参数未知键、非法范围/模态/fps/查询长度保持 `MEDIA_INVALID_INPUT`/`MEDIA_QUERY_TOO_LONG`；越权/跨 turn/伪造附件由 Rust 以 `MEDIA_SOURCE_UNAUTHORIZED` 拒绝；错误不含源路径。
- `media_inspect` 的帧字节只经 `ArtifactRef` 拉取并校验 SHA-256；拉取/上传前必须由 `OutboundPolicy.check` 明确 `allowed: true`（purpose `display_inline`、sourceKind `derived_artifact`）。无策略、拒绝或异常一律不 pull、不 `saveImages`，降级 `text_degraded`；默认插件不启用 operator 策略，因此默认不上传。宿主可显式注入 `MediaRuntimeOptions.outboundPolicy`，或经插件 config `outboundOperatorPolicy` 显式 opt-in 内置 consent/license 策略（`src/outbound-policy.ts`：`enabled:true` + 必填记录标识/白名单/`expiresAt`，非法或过期一律 deny-all 并审计；`MediaRuntimeOptions.outboundPolicyAudit` 接收事件）。无图像能力或宿主附件端口失败同样明确 text_degraded，不返回占位图。
- 工具输出以新领域 DTO + 固定信封返回；旧 TS 超富展示字段（open streams/container/probe/analysis 目录、overview structural items/semantic、read 完整 provenance/speaker annotation、inspect requested/delivered/planIds/audio）未全部投影，已作为已知契约缺口记录，未伪造默认值。

## 删除与保留

- 删除：`store.ts`、`sqlite.ts`、旧 `service.ts` 领域体、`search.ts`、`speakers.ts`、`speech.ts`、`tags.ts`、`embedding.ts`、`diarization*.ts`、`analyzers.ts`、`probe.ts`、`inspect.ts`、`models.ts`、`runtime.ts`、`manifest.ts`、`hardware.ts`、`downloader.ts`。
- 删除：全部旧 TS 领域测试、旧 TS 黄金测试/黄金 fixture、依赖旧实现的 `eval/` 脚本。
- 保留并由架构测试扫描：`src/contracts.ts`（宿主错误/配置/通知/兼容 DTO 类型，无 SQL/spawn）、`src/service.ts`（薄远程门面，方法映射已更新）、`src/infrastructure/media-worker/`（唯一允许 spawn 的基础设施）。
- 新增宿主契约测试：`packages/media/test/host-switch.test.mjs`（五工具真实 worker 链路、跨 turn/伪造来源拒绝、attachment 来源、图像能力 text degrade、附件 saveImages、错误码、九 remote 方法与 status 展示投影、卸载清理）。保留协议/监督/适配器测试：`media-worker-{protocol,supervisor,plugin}.test.mjs`、`rust-media-{module,administration}.test.mjs`、`client.test.mjs`。

## 诚实未完成

- whisper.cpp 已迁入并由真实 worker 验收：`media.inspect` audio 与 `MediaAdministration.analyze target:speech` 都真实转写并共享不可变 transcript run。补齐轮 3（#92）新增显式反向 `host.infer` 通道与 TS `HostInfer` 端口（`MediaRuntimeOptions.hostInfer = { port, target }`）：`analyze target:tags` 经 worker→host `classify` 真实执行（不可变标签证据/覆盖/run/task、复用、取消、失败码），embedding 索引 rebuild 与 hybrid/semantic 查询 embedding 经由同一端口的 `embed` 生成；仅当宿主提供端口并在握手中协商 `host-infer` 才报告 `tagAvailable/semanticSearchAvailable=true`。**仍没有内置 provider/本地 ONNX tags/CLAP/query embedding、sherpa-onnx speakers/diarization**；无端口时 tags 返回 `MEDIA_NOT_INSTALLED`、embedding rebuild `ok:false`、搜索诚实降级 lexical，speakers/diarization 仍 `MEDIA_NOT_IMPLEMENTED`。详见 [g3-media-host-infer](../acceptance/spec-67-followup-g3-media-host-infer.md)、[g-media-infer follow-up](../acceptance/spec-67-followup-g-media-infer.md) 与 [g2-media-speech-admin](../acceptance/spec-67-followup-g2-media-speech-admin.md)。
- `MediaAdministration.index/music/inspectDelivery` 已实现；`analyze` 的 light、配置后的 speech 与配置 host.infer 端口后的 tags 真实执行；未配置 host.infer 时 tags 显式 `MEDIA_NOT_INSTALLED`，speakers/diarization 仍显式 `MEDIA_NOT_IMPLEMENTED`。未配置 Whisper 时 speech 返回 `MEDIA_NOT_INSTALLED`；同步 RPC 的进度事件仅在宿主给 analyze 传 `jobId`+授信（TS 适配器通过可选 `onProgress`）时发送。
- 完整旧 maintenance/retention/一致性修复/framecache 回收、下载进度事件。
- 上述富工具展示字段兼容投影。
- 未执行真实 DSH clean-profile 验收；未声称旧 124/150 条逐条等价迁移，旧测试随旧实现删除，改由 Rust 领域/RPC 测试 + TS 真实 worker 适配器/宿主接线契约测试覆盖当前能力。
