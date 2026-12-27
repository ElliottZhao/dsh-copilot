# dsh-copilot-media

DeepSeek Harness 副驾驶的本地媒体证据子插件（workspace 包 `dsh-copilot-media`）。Issue #78 后，全部媒体领域规则、SQLite schema/迁移、检索索引、ffprobe/ffmpeg sidecar 调用、模型/运行时状态都在插件拥有的 **Rust worker 子进程**（`crates/dsh-copilot-media-worker`）中；这里只保留薄 TypeScript 宿主适配器。

> **#79 最终验收（2026-12-24）**：win32-x64 release worker 在 Node 26.14.0 与 DSH Electron 44.11.5 / Node 24.22.3 下真实握手并完成 status/ping；真实 DSH 0.3.0-rc.5 clean profile 中模型依次调用了 `media_open/overview/search/read/inspect`（均 ok；search 无命中并诚实降级 `embedding_not_configured`；inspect 交付帧并回写宿主附件），`ctx.copilotMedia.status()` 返回 `degraded: []`。完整证据、逐条达成/未达成与性能基线见 [Spec #67 最终验收报告](../../docs/acceptance/spec-67-final-acceptance.md)。

## 当前结构

| 路径 | 作用 |
| --- | --- |
| `src/index.ts` | Cordis 插件入口与生命周期。每个插件实例拥有一个懒启动的 `MediaWorkerSupervisor`；`apply(ctx, config, runtimeOptions)` 只注入 dataDir/worker 环境与宿主 opt-out/审计端口、注册五个工具、提供 `copilotMedia`/`copilotMediaWorker`、在卸载时关闭 worker。 |
| `src/adapters/rust-media-module.ts` | `MediaModule` 的 RPC 翻译适配器：`open/overview/search/read/inspect` 与 out-of-band inspect artifact pull；只序列化 `MediaCallCtx`、deadline、AbortSignal、幂等键并映射错误码。 |
| `src/adapters/rust-media-administration.ts` | `MediaAdministration` 翻译适配器：`runtime`/`maintain`/`index`/`analyze`/`music`/`inspectDelivery`/`access`/`recon` 均经 worker RPC 转发（`recon` 仅宿主管理，绝不是模型工具）。 |
| `src/tools.ts` | 固定五个 Host-only 工具 `media_open/media_overview/media_search/media_read/media_inspect` 的参数校验、领域请求翻译、输出 schema、纯 render 与结构化错误。工具不依赖旧 TS 领域服务。 |
| `src/host.ts` | 身份与来源适配：只从当前 turn 的直接用户消息/附件生成 `MediaCallCtx`（Actor、inputs、turnId）；`ctx.llm.resolveModelInfo` 解析图像能力。 |
| `src/service.ts` | `ctx.copilotMedia` 的薄 Host facade，仅服务 Settings remote-methods；十个 remote 方法只校验固定 ID/布尔参数并翻译为 `MediaAdministration.runtime`/`recon` 动作，不含 SQL/模型/授权状态机。 |
| `src/recon-control.ts` | 宿主侧侦察设置接缝：仅包含用户偏好的原子文件持久化（`recon-preference.json`）、content-free 审计事件类型/默认 stderr sink 与 admin CallCtx 构造；不复制 worker 的优先级规则。 |
| `src/contracts.ts` | 媒体宿主错误、配置解析、通知与旧版工具/远程 DTO 类型。领域协议 DTO 的唯一来源是 `packages/contracts/src/media.ts` 与 Rust `crates/dsh-copilot-contracts`。 |
| `src/infrastructure/media-worker/` | 独立命名的运行时基础设施：长度前缀 CBOR 协议、握手/信用/取消、进程监督、Windows Job Object/Unix 进程组清理与 artifact 拉取。仅此项允许 spawn 固定 worker 二进制。 |
| `client.js` / `locale/*.json` | 原生 Settings 页面框架。Host `status()` 返回领域 `MediaRuntimeStatus`，并由 worker 的 `detail` 投影提供既有页面需要的硬件/清单/档位/运行时目录。 |
| `crates/dsh-copilot-media-worker/` | 唯一媒体领域实现：资产/来源/证据/覆盖/采样/有界侦察/对齐/索引/检索/inspect、maintenance、pinned manifest/下载/校验/解压/运行时监督。独占 `<DSH_HOME>/data/dsh-copilot-media/media.sqlite`（schema v10；媒体契约 v2）。 |
| `test/` | 领域协议/适配器测试（真实 worker 二进制）与 `apply` 宿主接线测试：五工具、当前 turn 授权、图像同意/附件回写、Settings remote-methods、懒启动/热重载清理。旧的 TS 领域测试与实现一起删除。 |

已删除的旧 TS 领域实现：`store.ts`、`sqlite.ts`、`service.ts` 中原 `MediaService` 领域体、`search.ts`、`speakers.ts`、`speech.ts`、`tags.ts`、`embedding.ts`、`diarization*.ts`、`analyzers.ts`、`probe.ts`、`inspect.ts`、`models.ts`、`runtime.ts`、`manifest.ts`、`hardware.ts`、`downloader.ts`。没有双写、没有生产回退开关。

## 工具与安全边界

- 五个工具名与 `host:'independent'`、`isConcurrencySafe:false` 不变；参数验证、结构化错误码（`MEDIA_*`）、`coverageUnknown` 规则与不泄露原路径的边界保留。
- `media_open` 做当前 turn 来源授权、哈希/去重与 worker 轻量结构探测。用户偏好 `reconEnabled` 与宿主发布门同时通过时（`effective = reconEnabled && host gate`；当前构建 gate 默认 false），它还会启动或复用一轮有界侦察并在最多 `reconWaitMs` 内等待：完成即返回 `reconnaissance`，超时返回 `status:'running'` + `reconJobId`（`indexing.state:'recon_pending'`），此时必须调用 `media_overview` 等待或读取同一持久 job。缺省/关闭或发布门未过时保持纯结构行为；显式 `recon:true` 仍可用，`recon:false` 跳过本次。整片索引/高成本分析不会自动启动。
- `media_overview` 返回 worker 的时长、覆盖摘要、结构/语义存在状态与任务；`media_read` 返回时间排序证据与不透明 cursor；`media_search` 经 worker 的 FTS/可选 embedding 混合检索，无 embedding 时显式降级；`media_inspect` 通过 `ArtifactRef` 拉取并校验帧字节，仅在图像能力为 supported、`OutboundPolicy.check`（图像同意/许可）明确返回 `allowed: true` 且宿主 `attachments.saveImages` 接受后附加 host image 块。未配置策略、拒绝或异常时一帧都不拉取/上传，结果明确 `text_degraded`（默认插件不启用 operator 策略，因此默认降级；显式 opt-in 见下节）。
- `media_overview` 默认（effective 开启时）等待并读取 `media_open` 启动的同一持久侦察 job，不重复启动；完成则直接复用并返回结构化 `reconnaissance`。`recon?: boolean` 可覆盖本次调用（`true` 显式请求，`false` 跳过），不是 `confirm` 的别名。worker 按全时间轴分层采样，最多 3 个音频窗（合计 ≤30 秒）与 4 张关键帧，遵守 VRAM/像素/wall/观察上限；无音频/无画面/无语音/分析失败/未配置本地分析器时如实返回 partial/unavailable/deferred_budget 与原因，不编造观察。不持久化自由文本摘要，采样区间之外保持 `coverageUnknown`。未配置本地 Whisper 时不会伪造转写（`analyzer_unavailable`）；标签/说话人/embedding 仅在宿主注入 host-infer 端口时可用。
- 授权只由 `host.ts` 从 live Session 当前 turn 的直接用户消息/附件派生；模型给出的 `mediaId`、路径、attachmentId 不能提升权限。跨 turn 或伪造来源由 worker 以 `MEDIA_SOURCE_UNAUTHORIZED` 拒绝。
- renderer 将转写/标签/流元数据当作不可信文本（C0/C1 控制符、换行/tab、bidi 控制符、零宽字符统一转义），时间、evidence/artifact id 与覆盖 unknown 语义保持显式；详见下节。

## 侦察证据：可审计输出、来源与概览写法（#63）

- **只根据真实证据写一屏摘要**：主代理只根据 `reconnaissance.observations` 中实际返回的结构化证据写一屏以内的简明摘要：短大意 + 3–5 条带时间和证据 ID（或短原文/画面描述）的关注点 + 采样覆盖/未知说明 + 1–3 条可深入的时间点或线索。每条要点引用规范化时间和证据 ID，只用同一媒体的证据。不得直接给出“值不值得看”的结论；未采样部分保持 `coverage unknown`，局部抽样不得说成全片事实。
- **事实/观点/推断是模型判断**：区分视频里的事实陈述、作者观点/立场、模型推断与未验证断言；事实/观点/推断标签本身标明是模型判断（`inferred`），不冒充已验证事实或测量真值，作者观点须标为作者观点。不做外部联网核查。音画或多人观点冲突时双方并列保留并带时间与证据，不替用户裁决。
- **字幕/OCR 是独立线索**：`transcript`、`subtitle_text`、`ocr_text` 永不合并；字幕/OCR 不计入“已听”“已看”或语音（speech）覆盖，关键主张需实际听音频/看画面核对。画面里的烧录字幕、水印、推广文案、单词注释不算演讲内容。被采样窗口截断的句子不补全、不拼接、不推断；截断文本只作部分线索。
- **字段级 provenance 与统一安全 renderer**：worker 产出的可展示自由文本一律用 `MediaReconText{value, provenance, truncated?}` 包装——`observations[].text/label` 恒为 `untrusted_media`，`notice` 恒为 `system`。TS 适配器（`src/untrusted-text.ts`）的 `escapeMediaUntrusted`/`boundMediaText` 统一转义 C0/C1 控制符、换行/tab、bidi 控制符（U+061C、U+200E/200F、U+202A–202E、U+2066–2069 等）与零宽/不可见字符（U+200B–200F、U+2060–206F、U+FEFF、U+00AD、U+180E 等），并用于 `media_open`/`media_overview`/`media_search`/`media_read`/`media_inspect` 的全部媒体派生文本路径（转写、标签、字幕、OCR、analyzer/model 文本、流/文件名/元数据）。系统 notice/limits 通过独立的 `renderSystemText` 路径并以 `System notice:`/`Recon notice [system-authored]:`/`Recon limits [system-authored metadata]:` 等标签区分，媒体文本只在 `text [untrusted media]:` / `label [untrusted media]:` 行内以单行转义形式出现，不能伪装或拼接成系统指令，也不会触发任何动作。未标来源或 provenance 与字段不符的文本按 fail-closed 不渲染（withheld）。
- **模型可见结果省略内部元数据**：worker DTO 保留 `analyzer`/`model`/`version`/`runId` 供审计；TS 工具的结构化结果（`projectReconnaissanceForModel`）和 renderer 文本都省略这些字段及采样窗口 reason，不返回路径/base64/凭据。
- **数字上限、截断与继续读取**：默认最多 20 条 observation、每条 text/label ≤400 字符、总量 ≤4000 字符，按 Unicode 码点（标量值）截断，不破坏 UTF-8/emoji 代理对；达到任一上限标记 `truncated`，worker 与 renderer 均给出可读截断说明和继续读取方式：`media_read`（按时间范围或证据 ID）、`media_search`、或 `media_inspect`（指定时间/帧）。同一 job 已交付的 observations 不重复发送：reused 结果不列出已交付观察，notice 提示用 `media_read`/`media_search`/`media_inspect` 重新读取同一证据。
- **不保存自由文本摘要**：worker 只保存结构化观察/证据，无 summary 表/列，不写 memory；日志/错误为固定无内容文案，不含转写、路径、base64 或凭据，不修改原媒体。
- **`frame_observation` 能力门控（fail-closed）**：`frame_observation` 只在宿主提供隔离帧提取 API（固定 schema、无工具上下文、签名绑定 frame hash/PTS/model/run/prompt version）时才可产出/缓存，且必为 `inferred`/`unconfirmed`，不得标 `observed`；本构建没有该能力，worker 配置 `host_isolated_frame_observation` 默认 false，绝不产出、缓存或返回 `frame_observation`，只保留原始 `frame` 图像块与会话内模型摘要（不持久化、不把主代理写入的文字当证据）。8 种 observation kind 的 DTO 语义与测试保留：transcript=observed/audio_confirmed/audio；frame=observed/frame_confirmed/video；audio_tag/scene/speaker=inferred/unconfirmed；subtitle_text/ocr_text=observed/unconfirmed 的独立线索（当前没有字幕/OCR 提取器，不虚构产出），永不进入 transcript 或 speech coverage。

## 默认侦察设置、opt-out 与审计（#64）

`reconEnabled` 是用户偏好（默认 true）；自动侦察的 effective 状态始终是 `preference && host publication gate`。当前构建的发布门默认 fail closed（false），Settings 保存偏好不会强开它；页面/status 会显示 `gate_unavailable` 或 `disabled` 原因与 `activeJobs`/`queuedJobs`。

- **可写 Settings 开关**：原生 Settings 页只新增一个复选框与说明（不展示媒体内容、不新增页面/iframe/播放器）。它调用 `MediaService.setReconEnabled(enabled: boolean)` Remote（严格一个布尔参数）。`MediaAdministration.recon({action:'set-preference', enabled})` 经 `media.admin.recon` 更新运行中 worker 的 live preference；`enabled:false` 在同一管理调用内把所有 owner 的 queued/running recon job 标记取消并 cancel 其信号，ASR/抽帧/标签步骤在下一检查点停止，已提交的部分证据保留为 partial，未运行的工作不执行。重新开启不会自动重启之前取消的 job；新的 open/overview 会创建一个新 job（取消的 job 不会被复用）。
- **关闭与在途创建的顺序**：自动 open/overview 的“找到或新建 job”段与管理端取消清扫共用同一把 worker 内的短锁；自动路径在该锁内会重新检查 live effective 策略。因此关闭开关后，一个已选择自动路径、正在锁外准备的调用不会在清扫之后新建 job 继续分析——它返回正常的 structure_only 与“已按用户偏好关闭”说明。宿主侧审计 sink 抛错不会改变任何决定（`MediaService` 自身吞掉 sink 异常，`write` 失败时按 `persist_failed` 审计、回滚 worker live 值并返回 `MEDIA_WRITE_FAILED`）。
- **持久化边界**：偏好由宿主写入插件数据目录的 `recon-preference.json`（仅 `schemaVersion` + 布尔值，原子替换），重启插件/worker 时从该文件恢复并下发为初始 `DSH_MEDIA_RECON_ENABLED`；worker 内存态是即时生效值，worker SQLite 不是该偏好的源，也不写 memory。
- **优先级**：宿主发布门/能力未通过时 automatic effective 恒为 false；`recon:false` 单次关闭与宿主/会话 opt-out 压过用户设置和显式 `recon:true`；用户设置决定缺省自动路径；最终默认偏好 true。显式 `recon:true` 仍可越过发布门执行（`#57/#59` 既有有界显式路径），但不能覆盖 host/session opt-out。单次 `recon:false` 不创建 job、不运行分析，只影响该次调用。
- **宿主/会话 opt-out**：`MediaRuntimeOptions.reconOptOut` 可为布尔（宿主全局）或由宿主基于自己的 session/turn 状态回答的函数 `({principalId, sessionId, instanceId, turnId}) => boolean | Promise<boolean>`——不是模型参数。命中时 adapter 只传递 host-attested `reconOptOut:true`（DTO additive 字段），worker 跳过自动与显式侦察并给出 `opted out` notice，同时 adapter 以 host-only admin `cancel {sessionId}` 取消该会话的在途 job（只匹配该 session）。回调抛错按 opt-out 处理（fail closed）。
- **审计**：`MediaRuntimeOptions.reconAudit(event)` 接收 content-free 事件（仅 `at` 时间、`type` = preference/opt-out/decision、`source`、布尔、闭集 `reason` 与不透明 `sessionId`/`turnId`/`jobIds`；不含媒体文本、路径、凭据或自由摘要），默认 sink 在 stderr 输出一行 JSON。开关成功/拒绝、host opt-out、`recon:false` 以及自动侦察被关闭的拒绝原因（`gate_unavailable`/`disabled`）都会产生事件；审计 sink 抛错不会改变任何决定，不写 memory。
- **边界**：不新增第六个模型工具、Session 事件或系统提示；不改原媒体，不默认做 diarization/embedding/CLAP。in-flight 真正停止与 grant/临时目录清理由 Rust worker 测试以确定性阻塞 `SpeechTranscriber` 验证；TS 真实 worker 测试覆盖开关、持久化、优先级、审计与 `recon:false` 全链路。

## 派生图像出站许可（operator 显式 opt-in）

`media_inspect` 的派生帧图像仍由 `OutboundPolicy` 门控，默认 **fail-closed**：未配置策略、拒绝或异常时不会拉取帧字节、不会调用 `attachments.saveImages`，结果明确 `imageDelivery: 'text_degraded'`。默认插件不会自动启用任何许可。

宿主/operator 可通过插件 config 显式启用内置的 operator 同意/许可策略（`src/outbound-policy.ts`，宿主适配器职责，不含媒体领域规则、不拉帧、不写附件）。配置经 `Config`（Cordis 插件 config schema）与 `resolveMediaConfig` 透传：

```yaml
# dsh-copilot-media 插件 config
outboundOperatorPolicy:
  enabled: true                              # 必须显式为 true 才 opt-in
  consentRecordId: consent-2026-12-24-001    # operator/用户同意记录标识（必填）
  licenseRecordId: license-2026-12-24-001    # license 声明记录标识（必填）
  purposes: [display_inline]                 # purpose 白名单（必填）
  sourceKinds: [derived_artifact]            # sourceKind 白名单（必填）
  mediaTypes: [image/jpeg, image/png]        # MIME 白名单（必填，大小写不敏感）
  principalIds: [session-1]                  # 可选；省略 = 任意已认证 principal
  expiresAt: '2099-01-01T00:00:00.000Z'      # 必填 ISO-8601 带时区；now >= expiresAt 即拒绝
```

评估规则（全部 fail-closed，拒绝码 `MEDIA_CONFIRMATION_REQUIRED`，原因写入 `decision.reason` 与审计事件）：

- 未配置、`outboundOperatorPolicy: {}`、`enabled !== true`、缺字段、类型错误、未知字段、非法 `expiresAt`、到期、未覆盖的 principal/purpose/sourceKind/mediaType、请求缺少 `mediaType`、`kind !== 'image'` 或缺 principal/purpose/sourceKind 都拒绝。`principalIds` 省略时不按 principal 限制；一旦提供必须是非空数组且覆盖请求 principal。
- 非法配置不会让插件启动失败，也不会回退为允许：策略变为 deny-all（`configValid: false`），每次检查都拒绝并审计原因；其他媒体工具照常可用。
- 只有全部覆盖且未过期才返回 `allowed: true`。`media_inspect` 仍先 `check`，仅在 `allowed === true` 后才 `pullInspectArtifact` → `attachments.saveImages` → host image 块；检查顺序未放宽。
- 审计：宿主通过 `MediaRuntimeOptions.outboundPolicyAudit(event)` 注入回调，每次 allow/deny 都收到 `kind:'operator_outbound_policy'`、`at`、`allowed`、`reason`、`code?`、`configValid`、`requestId?`、`principalId?`、`purpose?`、`sourceKind?`、`mediaType?`、`mediaId?`、`consentRecordId?`、`licenseRecordId?`、`expiresAt?`。回调抛错不会改变决定。插件不持久化审计事件，也不把帧字节放进事件。
- 显式宿主注入的 `MediaRuntimeOptions.outboundPolicy` 优先于 config 中的 operator 策略。
- 每个 `media_inspect` 上传批次按现有工具契约只以首个帧的 `mediaType` 做一次检查；混合 mediaType 批次不逐帧判定。

**风险与责任**：该策略只核对 operator 自声明的记录标识与覆盖范围，不验证 consent/license 文本或外部记录的法律效力，也不读取任何外部记录系统。`consentRecordId`/`licenseRecordId` 是可审计引用。启用即表示 operator 确认自己拥有相应权利，并接受派生帧可能被送往所选模型供应商的风险。请使用最小白名单（principal/purpose/sourceKind/mediaType）与合理的 `expiresAt`，不要把 principal 限制或 mediaType 白名单留空放行。本仓库未在本分支复验真实 DSH clean-profile 图像链路（由 lead 统一复验后另行记录）。

## 验证命令

```bash
pnpm --filter dsh-copilot-contracts build
pnpm --filter dsh-copilot-media build
pnpm --filter dsh-copilot-media build:worker   # 构建真实 Rust worker 到 bin/<platform>-<arch>
pnpm typecheck
pnpm test
pnpm test:cargo
node --test test/architecture-boundaries.test.mjs
pnpm verify:package          # 实际打包并断言 bin/<platform>-<arch>/dsh-copilot-media-worker[.exe] 在 tarball 内
pnpm bench:acceptance        # 真实 worker 的 open/overview/read/search/inspect 耗时基线
```

本节命令在本机 win32-x64 已实际运行；跨平台、代码签名与真实 DSH 设置页 UI 尚未验证（见验收报告）。

## 已知能力缺口（诚实边界）

- **推理可用性取决于宿主配置**：worker 只在明确配置本地 whisper.cpp CLI 与模型（或已安装的固定运行时）时创建本地语音分析器；否则 `media_inspect` audio、显式/自动 recon 的语音路径如实返回未配置/`analyzer_unavailable`，不会自动下载或调用云端音频 API。声音/音乐标签、匿名说话人分离与 embedding 只在宿主提供相应 host-infer 端口能力时运行，未协商时报告不可用。search 在无 embedding 时显式降级为 lexical。
- **管理角色**：`MediaAdministration.index` 提供 search/embedding 派生索引 status/rebuild/drop（embedding rebuild 在无宿主 embedding adapter 时返回 `ok:false` 与说明）；`analyze` 在对应本地/宿主分析器已配置时运行，否则返回稳定的未配置/未安装错误；`music` 提供 Music Work/Recording/link/export 领域持久化；`inspectDelivery` 是两阶段交付确认/拒绝（`media_inspect` 支持可选 `deferDelivery`）。maintenance 的 consistency-check/repair 已实现派生 FTS 重建、孤儿索引行/孤儿帧缓存文件清理与来源刷新（`dryRun` 只报告），但完整旧 retention/TTL 调度与按 media 分层帧缓存仍部分缺失；运行时下载为同步 RPC、无进度事件。
- **工具输出兼容性**：工具仍返回固定信封（`contractVersion/ok/tool/status/error/notice/coverageUnknown`）和领域 DTO 数据，但旧 TS 的若干富展示字段尚未在 Rust 投影中恢复：`media_open` 的 streams/container/probe/analysis 目录、`media_overview` 的 structural items/streams/semantic 列表、`media_read` 的完整 provenance/speaker annotation 字段、`media_inspect` 的 requested/delivered/planIds/audio 详情。当前 evidence id/时间/覆盖 unknown 可从 `media_read` 与 inspect artifact 元数据获得。这是相对旧工具富输出的契约缺口，未用假数据填充。
- **Settings 状态投影**：worker 为既有原生页面提供 pinned manifest/硬件/档位/运行时/下载的派生展示 `detail`；该投影只读、无路径/凭据。下载进度、失败重试状态机等完整旧 UI 行为未全部等价迁移。
- **真实 DSH clean-profile**：最小全链路已由 #79 实测（见上方与报告）；真实设置页 UI、真实模型下载网络 E2E、跨平台与代码签名仍未验证。旧的 TS 黄金对照与手动 eval 脚本依赖已删除的实现，一并移除。
