/** Browser half: native Settings section for dsh-copilot-media model/runtime management through the Host Remote channel. */
window.__ModuleLoader__.load({
  id: 'dsh-copilot-media',
  factory(require) {
    var React = require('react');
    var h = React.createElement;
    var NS = 'dsh-copilot-media';
    var en = {
      nav: 'Copilot media',
      title: 'Copilot media',
      description: 'Choose a local model tier, check media capabilities and control default media reconnaissance.',
      modelDetailsSummary: 'Show tier details',
      otherTiersHeading: 'Other tiers ({count})',
      otherTiersHint: 'Expand a tier to compare its download size, requirements and fit.',
      advancedHeading: 'Hardware and advanced settings',
      advancedSummary: 'Hardware probe, runtime choice, smoke test, artifacts and capabilities',
      advancedHardwareHeading: 'Hardware probe and policy',
      advancedRuntimeHeading: 'Runtime choice, smoke test and capabilities',
      advancedArtifactsHeading: 'Pinned artifacts and plugin copies',
      advancedHardwareSubheading: 'Hardware probe and recommendation policy',
      loading: 'Reading runtime status…',
      unavailable: 'The media status service is not available in this profile. No media content is shown.',
      error: 'Could not read the media runtime status.',
      refresh: 'Refresh status',
      hardwareHeading: 'Read-only hardware probe',
      hardwareHint: 'GPU free VRAM, RAM and free disk are sampled live when this page refreshes.',
      gpuHeading: 'GPU',
      gpuUnavailable: 'GPU probe unavailable on this host ({reason}).',
      gpuLine: '{name} · VRAM {total} total · {free} free · driver {driver}',
      gpuUnknownValue: 'unknown',
      ramLine: 'RAM: {free} free of {total}',
      diskLine: 'Plugin data disk (DSH_HOME volume): {free} free of {total}',
      unknownValue: 'unavailable',
      recommendationHeading: 'Hardware recommendation',
      recommendationLine: 'Suggested tier: {tier}',
      recommendationBalancedFits: 'Balanced fits the live free VRAM after the safety margin and the free disk budget.',
      recommendationBalancedTooLarge: 'Balanced does not fit the current live resources, so the built-in Light tier is suggested. Nothing is downloaded automatically.',
      recommendationNoTierFits: 'No tier fits the current live resources with the configured safety margins.',
      tiersHeading: 'Model tiers',
      tiersHint: 'Every tier lists its download, installed disk, observed VRAM planning estimate, license, rationale and current state. Estimates are not guarantees.',
      tierSizeLine: 'Download {download} · disk after install {disk} · VRAM planning estimate {vram}',
      tierAdditionalLine: 'Still missing: {additional} download · {peak} peak free disk for the missing install',
      tierLicenseLine: 'License: {license}',
      tierStateLine: 'State: {state} · fit: {fit}',
      tierVramBasis: 'VRAM basis: {basis}',
      tierCapabilities: 'Capabilities: {items}',
      tierMissing: 'Missing pinned components: {items}',
      tierSelect: 'Use this tier',
      tierSelected: 'Selected',
      tierRecommended: 'Suggested for current hardware',
      tierOptInQuality: 'Explicit opt-in quality tier',
      tierDownloadArtifact: 'Download {name}',
      tierAddonHint: 'Optional pinned components are listed below; they are not part of a selectable tier in this build and do not enable inference by themselves.',
      tierState_ready: 'ready (built in)',
      tierState_not_installed: 'not installed',
      tierState_partial: 'partially installed',
      tierState_installed: 'installed',
      tierState_downloading: 'downloading',
      tierState_failed: 'failed',
      tierFit_fits: 'fits',
      tierFit_low_vram: 'low VRAM',
      tierFit_low_disk: 'low disk',
      tierFit_insufficient_vram_and_disk: 'low VRAM and disk',
      tierFit_unknown: 'hardware unknown',
      modelHeading: 'Local model and runtime state',
      modelStateLine: 'State: {state}',
      modelState_not_ready: 'not ready',
      modelState_ready: 'ready',
      modelState_error: 'error',
      selectedTierLine: 'Selected tier: {tier}',
      selectedRuntimeLine: 'Selected runtime: {runtime}',
      modelMessageLine: '{message}',
      runtimeHeading: 'Runtime lifecycle',
      runtimeOptionsHeading: 'Runtime choice',
      runtimeOptionSelected: 'Selected',
      runtimeOptionSelect: 'Use this runtime',
      runtimeExperimental: 'Unverified, explicit opt-in only — never selected automatically',
      runtimeNotInstalled: 'Runtime package not installed yet',
      runtimeStateLine: 'Runtime state: {state} · {message}',
      runtimeState_idle: 'idle',
      runtimeState_loading: 'loading',
      runtimeState_running: 'running',
      runtimeState_error: 'error',
      runtimeState_unavailable: 'unavailable',
      runtimeIdleTtlLine: 'Idle unload TTL: {ttl}',
      runtimeLastErrorLine: 'Last runtime error: {code}',
      runtimeSelectedNote: 'The unverified CPU option uses the same pinned binary with --no-gpu. Phase 0 did not verify its speed or quality; it is never an automatic fallback.',
      smokeHeading: 'Minimal smoke test',
      smokeHint: 'Runs the installed pinned runtime executable with --version under serial GPU admission, live VRAM margin and timeout/process-tree cleanup. It is an executable readiness check, not speech-quality validation.',
      smokeRun: 'Run minimal smoke test',
      smokeStatusLine: 'Last smoke test: {state}',
      smokeOutputLine: 'Smoke output: {output}',
      smokeAtLine: 'at {at}',
      smoke_never: 'never run',
      smoke_running: 'running',
      smoke_passed: 'passed',
      smoke_failed: 'failed',
      artifactsHeading: 'Pinned artifacts: models, runtimes and optional components',
      artifactsHint: 'Only these exact manifest pins can be downloaded. The Host accepts artifact IDs and a boolean confirmation, never a URL or path. Files are stored only in the plugin-owned directory under DSH_HOME.',
      artifactLine: '{component} · {version}',
      artifactSizeLine: 'Download {size} · installed {installed} · license {license}',
      artifactShaLine: 'SHA-256 {sha}',
      artifactOptional: 'Optional pinned component · outside selectable tiers · no inference wiring in this build',
      artifactVerified: 'Phase 0 source verified',
      artifactUnverified: 'Not verified in Phase 0',
      artifactNotes: '{notes}',
      artifactStateLabel: 'State: {state}',
      artifactProgress: '{received} of {total} · {percent} · {state}',
      artifactError: 'Failure: {code} — {message}',
      artifactCancelFailure: 'cancel',
      downloadAction: 'Download…',
      retryAction: 'Retry…',
      cancelAction: 'Cancel download',
      removeAction: 'Remove plugin copy…',
      removeAllAction: 'Clean all plugin-owned artifacts…',
      downloadState_not_installed: 'not installed',
      downloadState_downloading: 'downloading',
      downloadState_verifying: 'verifying SHA-256',
      downloadState_extracting: 'extracting safely',
      downloadState_cancelling: 'cancelling',
      downloadState_installed: 'installed',
      downloadState_failed: 'failed',
      downloadState_cancelled: 'cancelled',
      confirmHeading_download: 'Confirm download',
      confirmHeading_retry: 'Confirm retry',
      confirmHeading_remove: 'Confirm removing the plugin-owned copy',
      confirmHeading_removeAll: 'Confirm cleaning all plugin-owned artifacts',
      confirmDownloadHint: 'Only after you press the confirmation button will the Host request this exact pinned URL and verify its SHA-256. You can cancel while it is in progress.',
      confirmDownloadLine: '{component} {version} · {size} · license {license}',
      confirmRemoveHint: 'This removes only this artifact\'s plugin-owned copy and temporary files. Original media, the media database, memory and user files are never deleted. Running runtime processes are released first.',
      confirmRemoveLine: 'Plugin-owned copy: {component} {version}',
      confirmRemoveAllHint: 'This removes all known plugin-owned model/runtime/component copies and temporary files, cancels downloads and releases runtime processes. Original media, memory and user files are never touched.',
      confirmActionDownload: 'Confirm download',
      confirmActionRetry: 'Confirm retry',
      confirmActionRemove: 'Remove plugin copy',
      confirmActionRemoveAll: 'Clean plugin artifacts',
      confirmCancel: 'Cancel',
      confirmExplicitHint: 'Nothing is transferred until you press the confirmation button.',
      actionBusy: 'Working: {action}…',
      action_download: 'download',
      action_retry: 'retry',
      action_cancel: 'cancel',
      action_selectTier: 'tier switch',
      action_selectRuntime: 'runtime switch',
      action_remove: 'cleanup',
      action_removeAll: 'clean all artifacts',
      action_smoke: 'smoke test',
      action_setReconEnabled: 'reconnaissance switch',
      actionFailed: 'Action failed: {code}',
      actionFailedGeneric: 'Action failed. Refresh the status and try again.',
      policyLine: 'Policy: VRAM safety margin {vram} · keep {disk} free disk · idle unload {ttl}',
      reconHeading: 'Default media reconnaissance',
      reconHint: 'When the host publication gate passes, media_open automatically samples a few short audio windows and keyframes within fixed limits. Full-media analysis is never started automatically.',
      reconToggleLabel: 'Automatically analyse new media',
      reconEffectiveOn: 'Effective now: automatic bounded reconnaissance is on.',
      reconEffectiveOff: 'Effective now: automatic bounded reconnaissance is off ({reason}).',
      reconReason_gate_unavailable: 'host publication gate not passed',
      reconReason_disabled: 'turned off by this preference',
      reconReason_opted_out: 'host or session opted out',
      reconReasonUnavailable: 'worker did not report reconnaissance state',
      reconUnavailable: 'Reconnaissance state is unavailable from this worker.',
      reconPrivacyNote: 'Local audio transcription samples a few short windows; sampled keyframes may be sent through the current session model route when the host permits images. Derived evidence and caches follow the configured retention TTL and cleanup. Turning this switch off takes effect immediately and cancels queued or running reconnaissance. A per-call recon:false or a host/session opt-out is also respected. No media content is shown here.',
      capabilitiesHeading: 'Capabilities in this build',
      capabilitiesLine: 'Available through the plugin-owned Rust media worker: source hashing/deduplication, ffprobe/ffmpeg structural evidence and coverage, bounded frame extraction with verified host attachment write-back, bounded reconnaissance when the user preference AND host publication gate allow it (or when explicitly requested), derived FTS search with explicit lexical fallback when no query embedding is available, pinned model/runtime download verification, tier/runtime selection, cleanup and minimal runtime smoke test. Local Whisper transcription is available only when the worker has a configured local whisper.cpp CLI and model (or an installed runtime). Sound/music labels, anonymous speaker attribution and semantic embeddings require a configured host-infer port. Unconfigured or unsupported capabilities are reported honestly as unavailable rather than simulated; no cloud audio API is used and missing coverage remains unknown.',
      capabilitiesLineSpeech: 'Available through the plugin-owned Rust media worker: source hashing/deduplication, structural evidence and coverage, bounded frame extraction with host image gating, bounded reconnaissance when the user preference AND host publication gate allow it (or when explicitly requested), local Whisper transcription using the configured analyzer, derived FTS search with explicit lexical fallback, pinned model/runtime download verification, tier/runtime selection, cleanup and minimal runtime smoke test. Sound/music labels, anonymous speaker attribution and semantic embeddings require a configured host-infer port and are reported unavailable when absent. No cloud audio API is used and missing coverage remains unknown.',
      speechConfiguredLine: 'Local speech analyzer configured: {analyzer} (model {model}). No cloud audio API is used.',
      speechUnconfiguredLine: 'No local speech analyzer is configured; speech coverage remains unknown.',
      statusLine: 'Contract v{contract} · schema v{schema} · {ready}',
      ready: 'ready',
      degraded: 'degraded',
      degradedLine: 'Degraded: {reasons}',
      readyNote: 'All media domain rules, SQLite access and sidecar supervision live in the Rust worker; this page shows a worker projection and the only writable control is the automatic reconnaissance preference. Configured local or host-provided analyzers are reported by worker status; unavailable capabilities stay explicitly unavailable. Bounded reconnaissance is automatic only when the user preference AND host publication gate allow it, and an explicit recon:true request remains bounded. Frame inspection uses worker-side ffmpeg/ffprobe and the current session image-capable route, otherwise returning explicit text-only degradation. Missing coverage stays unknown.',
      privacy: 'Only hardware facts, pinned manifest metadata, model/runtime state and reconnaissance controls are shown. No media content, filesystem paths or credentials are rendered. Client timers and in-flight listeners are cleaned on unmount or disconnect.'
    };
    var zh = {
      nav: '副驾驶媒体',
      title: '副驾驶媒体',
      description: '选择本地模型档位，查看媒体能力概览并控制默认媒体侦察。',
      modelDetailsSummary: '展开档位详情',
      otherTiersHeading: '其他档位（{count}）',
      otherTiersHint: '展开档位以比较下载体积、依赖和硬件适配。',
      advancedHeading: '硬件与高级设置',
      advancedSummary: '硬件探测、运行时选择、快速验证、制品与能力',
      advancedHardwareHeading: '硬件探测与策略',
      advancedRuntimeHeading: '运行时选择、快速验证与能力',
      advancedArtifactsHeading: '固定制品与插件副本',
      advancedHardwareSubheading: '硬件探测与推荐策略',
      loading: '正在读取运行时状态…',
      unavailable: '当前 profile 中媒体状态服务不可用。这里不会显示任何媒体内容。',
      error: '无法读取媒体运行时状态。',
      refresh: '刷新状态',
      hardwareHeading: '只读硬件探测',
      hardwareHint: '页面刷新时实时采样 GPU 可用显存、内存与可用磁盘。',
      gpuHeading: 'GPU',
      gpuUnavailable: '此宿主上 GPU 探测不可用（{reason}）。',
      gpuLine: '{name} · 显存共 {total} · 空闲 {free} · 驱动 {driver}',
      gpuUnknownValue: '未知',
      ramLine: '内存：共 {total}，空闲 {free}',
      diskLine: '插件数据磁盘（DSH_HOME 所在卷）：共 {total}，空闲 {free}',
      unknownValue: '不可用',
      recommendationHeading: '硬件推荐',
      recommendationLine: '建议档位：{tier}',
      recommendationBalancedFits: '均衡档在扣除安全余量后的实时可用显存与磁盘预算内可安装。',
      recommendationBalancedTooLarge: '均衡档超出当前实时资源，因此建议内置轻量档。不会自动下载任何内容。',
      recommendationNoTierFits: '按当前实时资源和配置的安全余量，没有可适配档位。',
      tiersHeading: '模型档位',
      tiersHint: '每个档位列出下载体积、安装后磁盘、实测显存规划估计、许可证、推荐理由与当前状态。这些估计不是保证。',
      tierSizeLine: '下载 {download} · 安装后磁盘 {disk} · 显存规划估计 {vram}',
      tierAdditionalLine: '仍缺少：下载 {additional} · 缺失项安装峰值需空闲磁盘 {peak}',
      tierLicenseLine: '许可证：{license}',
      tierStateLine: '状态：{state} · 适配：{fit}',
      tierVramBasis: '显存依据：{basis}',
      tierCapabilities: '能力：{items}',
      tierMissing: '缺少的固定组件：{items}',
      tierSelect: '使用此档位',
      tierSelected: '已选',
      tierRecommended: '按当前硬件推荐',
      tierOptInQuality: '质量档需显式选择',
      tierDownloadArtifact: '下载 {name}',
      tierAddonHint: '可选固定组件列在下方；本构建中它们不属于可选档位，也不会单独启用推理。',
      tierState_ready: '就绪（内置）',
      tierState_not_installed: '未安装',
      tierState_partial: '部分安装',
      tierState_installed: '已安装',
      tierState_downloading: '下载中',
      tierState_failed: '失败',
      tierFit_fits: '适配',
      tierFit_low_vram: '显存不足',
      tierFit_low_disk: '磁盘不足',
      tierFit_insufficient_vram_and_disk: '显存和磁盘不足',
      tierFit_unknown: '硬件未知',
      modelHeading: '本地模型与运行时状态',
      modelStateLine: '状态：{state}',
      modelState_not_ready: '未就绪',
      modelState_ready: '就绪',
      modelState_error: '错误',
      selectedTierLine: '已选档位：{tier}',
      selectedRuntimeLine: '已选运行时：{runtime}',
      modelMessageLine: '{message}',
      runtimeHeading: '运行时生命周期',
      runtimeOptionsHeading: '运行时选择',
      runtimeOptionSelected: '已选',
      runtimeOptionSelect: '使用此运行时',
      runtimeExperimental: '未验证，只能显式选择——绝不自动回退',
      runtimeNotInstalled: '运行时包尚未安装',
      runtimeStateLine: '运行时状态：{state} · {message}',
      runtimeState_idle: '空闲',
      runtimeState_loading: '加载中',
      runtimeState_running: '运行中',
      runtimeState_error: '错误',
      runtimeState_unavailable: '不可用',
      runtimeIdleTtlLine: '空闲卸载 TTL：{ttl}',
      runtimeLastErrorLine: '最近运行时错误：{code}',
      runtimeSelectedNote: '未验证 CPU 选项使用同一固定二进制并传入 --no-gpu。阶段 0 未验证其速度或质量；绝不自动回退到它。',
      smokeHeading: '最小 smoke test',
      smokeHint: '在串行 GPU 准入、实时显存余量和超时/进程树清理下运行已安装固定运行时的 --version。它是可执行就绪检查，不是语音质量验证。',
      smokeRun: '运行最小 smoke test',
      smokeStatusLine: '最近 smoke test：{state}',
      smokeOutputLine: 'Smoke 输出：{output}',
      smokeAtLine: '时间 {at}',
      smoke_never: '从未运行',
      smoke_running: '运行中',
      smoke_passed: '通过',
      smoke_failed: '失败',
      artifactsHeading: '固定制品：模型、运行时与可选组件',
      artifactsHint: '只允许下载这些精确清单固定项。Host 只接受制品 ID 与布尔确认，绝不接受 URL 或路径。文件只存到 DSH_HOME 下插件自有目录。',
      artifactLine: '{component} · {version}',
      artifactSizeLine: '下载 {size} · 安装 {installed} · 许可证 {license}',
      artifactShaLine: 'SHA-256 {sha}',
      artifactOptional: '可选固定组件 · 不属于可选档位 · 本构建未接通推理',
      artifactVerified: '阶段 0 来源已验证',
      artifactUnverified: '阶段 0 未验证',
      artifactNotes: '{notes}',
      artifactStateLabel: '状态：{state}',
      artifactProgress: '{received} / {total} · {percent} · {state}',
      artifactError: '失败：{code} — {message}',
      artifactCancelFailure: '取消',
      downloadAction: '下载…',
      retryAction: '重试…',
      cancelAction: '取消下载',
      removeAction: '移除插件自有副本…',
      removeAllAction: '清理全部插件自有制品…',
      downloadState_not_installed: '未安装',
      downloadState_downloading: '下载中',
      downloadState_verifying: '校验 SHA-256',
      downloadState_extracting: '安全解压中',
      downloadState_cancelling: '正在取消',
      downloadState_installed: '已安装',
      downloadState_failed: '失败',
      downloadState_cancelled: '已取消',
      confirmHeading_download: '确认下载',
      confirmHeading_retry: '确认重试',
      confirmHeading_remove: '确认移除插件自有副本',
      confirmHeading_removeAll: '确认清理全部插件自有制品',
      confirmDownloadHint: '只有你按下确认按钮后，Host 才会请求这个精确固定 URL 并校验 SHA-256。下载中可取消。',
      confirmDownloadLine: '{component} {version} · {size} · 许可证 {license}',
      confirmRemoveHint: '只移除该制品的插件自有副本与临时文件。原始媒体、媒体数据库、memory 与用户文件绝不删除。运行中的进程会先释放。',
      confirmRemoveLine: '插件自有副本：{component} {version}',
      confirmRemoveAllHint: '移除所有已知插件自有模型/运行时/组件副本与临时文件，取消下载并释放运行时进程。原始媒体、memory 与用户文件绝不受影响。',
      confirmActionDownload: '确认下载',
      confirmActionRetry: '确认重试',
      confirmActionRemove: '移除插件副本',
      confirmActionRemoveAll: '清理插件制品',
      confirmCancel: '取消',
      confirmExplicitHint: '按下确认按钮前不会传输任何数据。',
      actionBusy: '处理中：{action}…',
      action_download: '下载',
      action_retry: '重试',
      action_cancel: '取消',
      action_selectTier: '切换档位',
      action_selectRuntime: '切换运行时',
      action_remove: '清理',
      action_removeAll: '清理全部制品',
      action_smoke: 'smoke test',
      action_setReconEnabled: '侦察开关',
      actionFailed: '操作失败：{code}',
      actionFailedGeneric: '操作失败。请刷新状态后重试。',
      policyLine: '策略：显存安全余量 {vram} · 保留空闲磁盘 {disk} · 空闲卸载 {ttl}',
      reconHeading: '默认媒体侦察',
      reconHint: '宿主支持时，在 media_open 后自动分析少量短音频窗口和抽样关键帧，并在固定预算内等待；不会自动启动全片分析。',
      reconToggleLabel: '自动分析新媒体',
      reconEffectiveOn: '当前生效：自动有界侦察已开启。',
      reconEffectiveOff: '当前生效：自动有界侦察已关闭（{reason}）。',
      reconReason_gate_unavailable: '宿主发布门未通过',
      reconReason_disabled: '已在此设置中关闭',
      reconReason_opted_out: '宿主或会话已选择不分析',
      reconReasonUnavailable: '此 worker 未报告侦察状态',
      reconUnavailable: '此 worker 未能提供侦察状态。',
      reconPrivacyNote: '本地音频转写仅使用抽样窗口；在宿主允许图像时，抽样关键帧可能按当前会话模型路由发送。派生证据与缓存遵循配置的保留期与清理策略。关闭此开关会立即生效并取消排队中或运行中的侦察；单次 recon:false 以及宿主/会话 opt-out 同样有效。本页不显示任何媒体内容。',
      capabilitiesHeading: '本构建的能力',
      capabilitiesLine: '由插件拥有的 Rust 媒体 worker 提供：来源哈希/去重、ffprobe/ffmpeg 结构证据与覆盖、带宿主附件回写校验的有界抽帧、在用户偏好与宿主发布门同时允许时（或显式请求时）运行的有界侦察、派生 FTS 检索（无查询 embedding 时显式词法降级）、固定清单模型/运行时下载校验、档位切换、清理和最小 smoke test。本地 Whisper 转写仅在 worker 配置了本地 whisper.cpp CLI 与模型（或已安装运行时）时可用；声音/音乐标签、匿名说话人归因与语义 embedding 需要配置 host-infer 端口。未配置或不支持的能力按事实报告不可用、不做模拟；不使用云端音频 API，未覆盖范围保持未知。',
      capabilitiesLineSpeech: '由插件拥有的 Rust 媒体 worker 提供：来源哈希/去重、结构证据与覆盖、受图像能力门控的有界抽帧、在用户偏好与宿主发布门同时允许时（或显式请求时）运行的有界侦察、使用已配置本地 Whisper 分析器的转写、派生 FTS 检索及显式词法降级、固定模型/运行时下载校验、档位切换、清理和最小 smoke test。声音/音乐标签、匿名说话人归因与语义 embedding 需要配置 host-infer 端口，未配置时如实报告不可用；不使用云端音频 API，未覆盖范围保持未知。',
      speechConfiguredLine: '已配置本地语音分析器：{analyzer}（模型 {model}）。不使用云端音频 API。',
      speechUnconfiguredLine: '未配置本地语音分析器；语音覆盖保持未知。',
      statusLine: '契约 v{contract} · schema v{schema} · {ready}',
      ready: '就绪',
      degraded: '降级',
      degradedLine: '降级原因：{reasons}',
      readyNote: '全部媒体领域规则、SQLite 与 sidecar 监督都在 Rust worker 中；本页展示 worker 投影，唯一可写控件是自动侦察偏好。已配置的本地或宿主分析器由 worker 状态如实报告，不可用能力保持明确不可用。只有在用户偏好与宿主发布门同时允许时才会自动运行有界侦察，显式 recon:true 请求同样有界。抽帧使用 worker 内 ffmpeg/ffprobe 与当前会话图像能力路由，否则明确纯文字降级；未覆盖范围保持未知。',
      privacy: '仅显示硬件事实、固定清单元数据、模型/运行时状态与侦察控件。不渲染媒体内容、文件系统路径或凭据。客户端定时器与在途监听器在卸载或断开时清理。'
    };
    function strictCodec(typeSymbol) {
      return { mode: 'strict', typeSymbol: typeSymbol, create: function () { return { parse: function (value) { return value; } }; } };
    }
    function endpoint(method, parameters) {
      return {
        id: 'dsh-copilot-media/copilotMedia/' + method,
        service: 'copilotMedia',
        namespace: 'copilotMedia',
        method: method,
        invocation: { kind: 'direct' },
        parameters: parameters.map(function (parameter) {
          return { name: parameter[0], wire: parameter[0], source: 'json', codec: strictCodec(parameter[1]) };
        }),
        result: { mode: 'src-json' },
      };
    }
    // Every parameter is a strict primitive. The Host independently validates the pinned IDs and explicit confirm flag.
    var DESCRIPTORS = [
      endpoint('status', []),
      endpoint('downloadArtifact', [['artifactId', 'string'], ['confirmed', 'boolean']]),
      endpoint('retryDownload', [['artifactId', 'string'], ['confirmed', 'boolean']]),
      endpoint('cancelDownload', [['artifactId', 'string']]),
      endpoint('selectTier', [['tierId', 'string']]),
      endpoint('selectRuntime', [['runtimeId', 'string']]),
      endpoint('removeArtifact', [['artifactId', 'string']]),
      endpoint('removeAllArtifacts', []),
      endpoint('runSmokeTest', []),
      endpoint('setReconEnabled', [['enabled', 'boolean']]),
    ];
    var style = {
      root: { display: 'grid', gap: '16px', minWidth: 0, padding: '4px 0', fontSize: '13px', lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' },
      section: { display: 'grid', gap: '10px', minWidth: 0, padding: '16px', border: '0.5px solid var(--dsw-alias-border-l4)', borderRadius: 'var(--dsw-radius-lg)', background: 'var(--dsw-alias-bg-layer-2)' },
      card: { display: 'grid', gap: '6px', minWidth: 0, padding: '12px', border: '0.5px solid var(--dsw-alias-border-l3)', borderRadius: 'var(--dsw-radius-md)', background: 'var(--dsw-alias-bg-layer-3)' },
      heading: { margin: 0, fontSize: '14px', fontWeight: 600, lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' },
      subheading: { margin: 0, fontSize: '13px', fontWeight: 600, lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' },
      hint: { margin: 0, fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)' },
      error: { margin: 0, fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-state-error-primary)' },
      ok: { margin: 0, fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' },
      row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', minWidth: 0 },
      button: { flex: 'none', minHeight: '30px', padding: '0 10px', border: '0.5px solid var(--dsw-alias-border-l4)', borderRadius: 'var(--dsw-radius-md)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', font: 'inherit', fontWeight: 500, cursor: 'pointer' },
      danger: { flex: 'none', minHeight: '30px', padding: '0 10px', border: '0.5px solid var(--dsw-alias-state-error-primary)', borderRadius: 'var(--dsw-radius-md)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-state-error-primary)', font: 'inherit', fontWeight: 500, cursor: 'pointer' },
      line: { margin: 0, fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)', wordBreak: 'break-word' },
      tag: { display: 'inline-flex', alignItems: 'center', padding: '1px 6px', border: '0.5px solid var(--dsw-alias-border-l4)', borderRadius: 'var(--dsw-radius-md)', fontSize: '11px', lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' },
      progress: { width: '100%', height: '6px', overflow: 'hidden', borderRadius: '999px', background: 'var(--dsw-alias-bg-layer-1)' },
      progressFill: { height: '100%', background: 'var(--dsw-alias-label-primary)' },
      disclosureSummary: { cursor: 'pointer', fontSize: '13px', fontWeight: 600, lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' },
      detailsBody: { display: 'grid', gap: '10px', minWidth: 0 },
      tierDetails: { display: 'grid', gap: '4px', marginTop: '4px' },
    };
    function formatText(template, values) {
      var text = String(template);
      Object.keys(values || {}).forEach(function (key) { text = text.split('{' + key + '}').join(String(values[key])); });
      return text;
    }
    function asRecord(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
    function array(value) { return Array.isArray(value) ? value : []; }
    function formatBytes(value) {
      if (typeof value !== 'number' || !isFinite(value) || value < 0) return null;
      var mib = value / (1024 * 1024);
      if (mib >= 1024) return (mib / 1024).toFixed(2) + ' GiB';
      if (mib >= 10) return Math.round(mib) + ' MiB';
      return mib.toFixed(1) + ' MiB';
    }
    function formatDuration(ms) {
      if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return '-';
      if (ms >= 60000 && ms % 60000 === 0) return String(ms / 60000) + ' min';
      if (ms >= 1000) return String(Math.round(ms / 1000)) + ' s';
      return String(Math.round(ms)) + ' ms';
    }
    function translateState(t, prefix, state) {
      var key = prefix + String(state || 'unknown');
      var value = t(key);
      return value === key ? String(state || 'unknown') : value;
    }
    function codeFromError(error) {
      var raw = error && typeof error === 'object' ? error.code : '';
      return typeof raw === 'string' && raw.length > 0 && raw.length <= 80 && /^[A-Za-z0-9_.:-]+$/.test(raw) ? raw : 'error';
    }
    function okStatus(envelope) {
      return envelope !== null && typeof envelope === 'object' && envelope.ok === true && envelope.value !== null && typeof envelope.value === 'object' ? asRecord(envelope.value) : null;
    }
    function apply(ctx) {
      var boundT = ctx.locale && typeof ctx.locale.bind === 'function' ? ctx.locale.bind(NS) : function (key, values) { return formatText(en[key] || key, values || {}); };
      if (ctx.locale && typeof ctx.locale.register === 'function') {
        ctx.effect(function () { return ctx.locale.register(NS, { en: en, zh: zh }); }, 'dsh-copilot-media: locale');
      }
      ctx.effect(function () {
        var cancelled = false;
        var disposeRemote;
        if (ctx.remote && typeof ctx.remote.$mount === 'function') {
          Promise.resolve(ctx.remote.$mount({ package: 'dsh-copilot-media', descriptors: DESCRIPTORS }))
            .then(function (dispose) {
              if (cancelled) { if (typeof dispose === 'function') dispose(); }
              else disposeRemote = dispose;
            })
            .catch(function () {});
        }
        return function () {
          cancelled = true;
          var dispose = disposeRemote;
          disposeRemote = undefined;
          if (typeof dispose === 'function') return dispose();
        };
      }, 'dsh-copilot-media: remote namespace');
      function getService() {
        try { if (typeof ctx.get === 'function') { var service = ctx.get('remote.copilotMedia'); if (service) return service; } } catch (_) {}
        try { if (ctx.remote && ctx.remote.copilotMedia) return ctx.remote.copilotMedia; } catch (_) {}
        return undefined;
      }
      function MediaSettingsPage(props) {
        var t = props && typeof props.t === 'function' ? props.t : boundT;
        var viewState = React.useState({ loading: true, error: '', status: null });
        var view = viewState[0];
        var setView = viewState[1];
        var refreshState = React.useState(0);
        var refreshToken = refreshState[0];
        var setRefreshToken = refreshState[1];
        var pendingState = React.useState(null);
        var pending = pendingState[0];
        var setPending = pendingState[1];
        var actionState = React.useState({ busy: '', error: '' });
        var action = actionState[0];
        var setAction = actionState[1];
        var moreState = React.useState({});
        var moreOpen = moreState[0];
        var setMoreOpen = moreState[1];
        function disclosureOpen(key, event) {
          var open = event && event.currentTarget ? event.currentTarget.open === true : !moreOpen[key];
          setMoreOpen(function (previous) { var next = Object.assign({}, previous); next[key] = open; return next; });
        }
        function disclosure(key, title, body, extraStyle) {
          return h('details', { key: key, style: Object.assign({}, style.section, extraStyle || {}), 'data-media-more': key, open: moreOpen[key] === true, onToggle: function (event) { disclosureOpen(key, event); } }, [
            h('summary', { key: 'summary', style: style.disclosureSummary }, title),
            h('div', { key: 'body', style: style.detailsBody }, body),
          ]);
        }
        var mountedRef = React.useRef(true);
        React.useEffect(function () {
          mountedRef.current = true;
          return function () { mountedRef.current = false; };
        }, []);
        // One status read plus a single cancellable poll timer that exists only while a download is active.
        React.useEffect(function () {
          var cancelled = false;
          var pollTimer;
          var service = getService();
          if (!service || typeof service.status !== 'function') {
            setView({ loading: false, error: 'unavailable', status: null });
            return function () { cancelled = true; };
          }
          setView(function (previous) { return { loading: true, error: '', status: previous && previous.status ? previous.status : null }; });
          Promise.resolve().then(function () { return service.status(); }).then(function (result) {
            if (cancelled) return;
            var value = okStatus(result);
            if (value === null) { setView({ loading: false, error: 'unavailable', status: null }); return; }
            setView({ loading: false, error: '', status: value });
            var active = array(value.downloads).some(function (item) {
              var state = asRecord(item).state;
              return state === 'downloading' || state === 'verifying' || state === 'extracting' || state === 'cancelling';
            });
            if (active) {
              pollTimer = setTimeout(function () {
                if (!cancelled) setRefreshToken(function (value) { return Number(value) + 1; });
              }, 500);
            }
          }, function () {
            if (!cancelled) setView({ loading: false, error: 'failed', status: null });
          });
          return function () {
            cancelled = true;
            if (pollTimer !== undefined) { clearTimeout(pollTimer); pollTimer = undefined; }
          };
        }, [refreshToken]);
        function runAction(kind, call) {
          var service = getService();
          if (!service || typeof call !== 'function') { setAction({ busy: '', error: 'unavailable' }); return; }
          setAction({ busy: kind, error: '' });
          Promise.resolve().then(call).then(function (result) {
            if (!mountedRef.current) return;
            var value = okStatus(result);
            if (value === null) {
              var envelope = asRecord(result);
              setAction({ busy: '', error: codeFromError(envelope.error || { code: 'error' }) });
              return;
            }
            setAction({ busy: '', error: '' });
            setPending(null);
            setView({ loading: false, error: '', status: value });
            setRefreshToken(function (value) { return Number(value) + 1; });
          }, function (error) {
            if (!mountedRef.current) return;
            setAction({ busy: '', error: codeFromError(error) });
          });
        }
        var children = [];
        children.push(h('div', { key: 'intro', style: { display: 'grid', gap: '4px' } }, [
          h('h1', { key: 'title', style: { margin: 0, fontSize: '16px', fontWeight: 600, lineHeight: 1.5 } }, t('title')),
          h('p', { key: 'description', style: style.hint }, t('description')),
        ]));
        if (view.loading && !view.status) children.push(h('p', { key: 'loading', style: style.hint, 'data-media-loading': 'true' }, t('loading')));
        if (view.error) children.push(h('p', { key: 'error', style: view.error === 'failed' ? style.error : style.hint, 'data-media-error': view.error }, t(view.error === 'failed' ? 'error' : 'unavailable')));
        if (action.error) children.push(h('p', { key: 'action-error', style: style.error, 'data-media-action-error': action.error }, t('actionFailed', { code: action.error })));
        if (action.busy) children.push(h('p', { key: 'action-busy', style: style.hint, 'data-media-action-busy': action.busy }, t('actionBusy', { action: t('action_' + action.busy) })));
        var status = asRecord(view.status);
        var hardware = asRecord(status.hardware);
        var models = asRecord(status.models);
        var artifacts = array(status.artifacts);
        var tiers = array(status.tiers);
        var downloads = array(status.downloads);
        var runtimes = array(status.runtimes);
        var runtime = asRecord(status.runtime);
        var recommendation = asRecord(status.recommendation);
        var policy = asRecord(status.policy);
        if (status.contractVersion !== undefined) {
          var summaryDegraded = array(status.degraded);
          children.push(h('p', { key: 'summary', style: status.ready === true && summaryDegraded.length === 0 ? style.ok : style.error, 'data-media-summary': status.ready === true ? 'ready' : 'degraded' },
            (status.ready === true ? t('ready') : t('degraded')) + (summaryDegraded.length > 0 ? ' · ' + t('degradedLine', { reasons: summaryDegraded.join(', ') }) : '')));
          // Lightweight recon switch (Spec #64): preference, effective gate state and a clear reason.
          var recon = asRecord(status.recon);
          var reconKnown = typeof recon.preference === 'boolean';
          var reconPreference = recon.preference === true;
          var reconEffective = recon.effectiveEnabled === true;
          var reconReason = reconKnown ? translateState(t, 'reconReason_', recon.reason || 'gate_unavailable') : t('reconReasonUnavailable');
          children.push(h('section', { key: 'recon', style: style.section, 'aria-label': t('reconHeading'), 'data-media-recon': reconKnown ? 'available' : 'unavailable' }, [
            h('h2', { key: 'heading', style: style.heading }, t('reconHeading')),
            h('p', { key: 'hint', style: style.hint }, t('reconHint')),
            h('div', { key: 'toggle', style: style.row }, [
              h('input', { key: 'checkbox', type: 'checkbox', role: 'switch', id: 'dsh-copilot-media-recon-toggle', checked: reconPreference, disabled: !reconKnown || action.busy !== '', 'aria-label': t('reconToggleLabel'), 'data-media-recon-toggle': 'true', 'data-media-recon-disabled': (!reconKnown || action.busy !== '') ? 'true' : 'false', onChange: function () {
                if (!reconKnown || action.busy !== '') return;
                var service = getService();
                runAction('setReconEnabled', function () { return service.setReconEnabled(!reconPreference); });
              } }),
              h('label', { key: 'label', htmlFor: 'dsh-copilot-media-recon-toggle', style: style.line }, t('reconToggleLabel')),
            ]),
            h('p', { key: 'effective', style: reconEffective ? style.ok : style.line, 'data-media-recon-effective': reconKnown ? (reconEffective ? 'on' : 'off') : 'unavailable', 'data-media-recon-preference': reconKnown ? String(reconPreference) : 'unknown', 'data-media-recon-gate': reconKnown ? String(recon.gatePassed === true) : 'unknown', 'data-media-recon-reason': reconKnown ? String(recon.reason || '') : 'unavailable' },
              reconEffective ? t('reconEffectiveOn') : (reconKnown ? t('reconEffectiveOff', { reason: reconReason }) : t('reconUnavailable'))),
            h('p', { key: 'note', style: style.hint, 'data-media-recon-note': 'true' }, t('reconPrivacyNote')),
          ]));
        }
        function artifactById(id) {
          for (var i = 0; i < artifacts.length; i += 1) { if (asRecord(artifacts[i]).id === id) return asRecord(artifacts[i]); }
          return {};
        }
        function downloadById(id) {
          for (var i = 0; i < downloads.length; i += 1) { if (asRecord(downloads[i]).artifactId === id) return asRecord(downloads[i]); }
          return {};
        }
        var activeDownloadRows = [];
        downloads.forEach(function (rawDownload) {
          var download = asRecord(rawDownload);
          var state = String(download.state || '');
          if (state !== 'downloading' && state !== 'verifying' && state !== 'extracting' && state !== 'cancelling') return;
          var artifact = artifactById(String(download.artifactId || ''));
          var progress = typeof download.progress === 'number' && isFinite(download.progress) ? Math.max(0, Math.min(1, download.progress)) : null;
          activeDownloadRows.push(h('div', { key: String(download.artifactId), style: style.card, 'data-media-active-download': String(download.artifactId) }, [
            h('p', { key: 'line', style: style.line }, String(artifact.component || download.artifactId) + ' · ' + translateState(t, 'downloadState_', state)),
            progress === null ? null : h('div', { key: 'progress', style: style.progress, role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(progress * 100), 'data-media-progress': String(download.artifactId) }, [
              h('div', { style: { height: '100%', width: String(Math.round(progress * 100)) + '%', background: 'var(--dsw-alias-label-primary)' } }),
            ]),
            progress === null ? null : h('p', { key: 'progress-line', style: style.hint }, t('artifactProgress', { received: formatBytes(download.receivedBytes) || t('unknownValue'), total: formatBytes(download.totalBytes) || t('unknownValue'), percent: String(Math.round(progress * 100)) + '%', state: translateState(t, 'downloadState_', state) })),
          ]));
        });
        if (activeDownloadRows.length > 0) children.push(h('div', { key: 'active-downloads', style: { display: 'grid', gap: '6px' }, 'data-media-active-downloads': String(activeDownloadRows.length) }, activeDownloadRows));
        if (status.contractVersion !== undefined) {
          var gpus = array(hardware.gpus);
          var hardwareChildren = [h('h2', { key: 'heading', style: style.heading }, t('hardwareHeading')), h('h3', { key: 'gpu-heading', style: style.heading }, t('gpuHeading'))];
          if (hardware.gpuStatus === 'available' && gpus.length > 0) {
            gpus.forEach(function (gpu, index) {
              var g = asRecord(gpu);
              hardwareChildren.push(h('p', { key: 'gpu-' + index, style: style.line, 'data-media-gpu': String(index) }, t('gpuLine', {
                name: typeof g.name === 'string' ? g.name : t('gpuUnknownValue'),
                total: formatBytes(g.totalVramBytes) || t('gpuUnknownValue'),
                free: formatBytes(g.freeVramBytes) || t('gpuUnknownValue'),
                driver: typeof g.driverVersion === 'string' ? g.driverVersion : t('gpuUnknownValue'),
              })));
            });
          } else if (status.hardware) {
            hardwareChildren.push(h('p', { key: 'gpu-unavailable', style: style.hint, 'data-media-gpu-status': String(hardware.gpuStatus || 'unavailable') }, t('gpuUnavailable', { reason: hardware.gpuErrorCode || hardware.gpuStatus || 'unavailable' })));
          }
          var ram = asRecord(hardware.ram);
          var disk = asRecord(hardware.disk);
          if (formatBytes(ram.totalBytes) !== null) hardwareChildren.push(h('p', { key: 'ram', style: style.line, 'data-media-ram': 'true' }, t('ramLine', { total: formatBytes(ram.totalBytes), free: formatBytes(ram.freeBytes) || t('unknownValue') })));
          if (formatBytes(disk.totalBytes) !== null) hardwareChildren.push(h('p', { key: 'disk', style: style.line, 'data-media-disk': 'true' }, t('diskLine', { total: formatBytes(disk.totalBytes), free: formatBytes(disk.freeBytes) || t('unknownValue') })));
          hardwareChildren.push(h('p', { key: 'hardware-hint', style: style.hint }, t('hardwareHint')));
          var hardwareSection = h('section', { key: 'hardware', style: style.section, 'aria-label': t('hardwareHeading'), 'data-media-hardware': 'true' }, hardwareChildren);

          // Hardware recommendation and fixed policy.
          var recTier = {};
          for (var ri = 0; ri < tiers.length; ri += 1) { if (asRecord(tiers[ri]).id === recommendation.tierId) recTier = asRecord(tiers[ri]); }
          var recTitle = typeof recTier.title === 'string' ? recTier.title : String(recommendation.tierId || t('unknownValue'));
          var recCode = recommendation.rationaleCode === 'balanced-fits' ? 'recommendationBalancedFits' : recommendation.rationaleCode === 'balanced-too-large' ? 'recommendationBalancedTooLarge' : 'recommendationNoTierFits';
          var recommendationSection = h('section', { key: 'recommendation', style: style.section, 'aria-label': t('recommendationHeading'), 'data-media-recommendation': String(recommendation.rationaleCode || 'unknown') }, [
            h('h2', { key: 'heading', style: style.heading }, t('recommendationHeading')),
            h('p', { key: 'line', style: style.line }, t('recommendationLine', { tier: recTitle })),
          ]);
          var recommendationDetail = h('div', { key: 'recommendation-detail', style: style.section, 'data-media-recommendation-detail': 'true' }, [
            h('h3', { key: 'heading', style: style.heading }, t('recommendationHeading')),
            h('p', { key: 'rationale', style: style.hint }, t(recCode)),
            h('p', { key: 'policy', style: style.hint, 'data-media-policy': 'true' }, t('policyLine', { vram: formatBytes(policy.vramSafetyMarginBytes) || t('unknownValue'), disk: formatBytes(policy.minFreeDiskBytes) || t('unknownValue'), ttl: formatDuration(policy.idleTtlMs) })),
          ]);

          // Tiers: keep the active tier and its actions visible; fold secondary tiers and long rationales by default.
          var tierChildren = [h('h2', { key: 'heading', style: style.heading }, t('tiersHeading'))];
          var otherTierChildren = [];
          var selectedTierCard = null;
          tiers.forEach(function (rawTier) {
            var tier = asRecord(rawTier);
            var missing = array(tier.missingArtifactIds);
            var actions = [];
            if (tier.selected === true) actions.push(h('span', { key: 'selected', style: style.tag, 'data-media-tier-selected': String(tier.id) }, t('tierSelected')));
            else actions.push(h('button', { key: 'select', type: 'button', style: style.button, 'data-media-select-tier': String(tier.id), onClick: function () {
              var service = getService();
              runAction('selectTier', function () { return service.selectTier(String(tier.id)); });
            } }, t('tierSelect')));
            if (array(tier.capabilities).indexOf('speech-to-text') >= 0) {
              missing.forEach(function (artifactId) {
                var a = artifactById(artifactId);
                var d = downloadById(artifactId);
                if (d.state === 'not_installed' || d.state === 'failed' || d.state === 'cancelled') {
                  actions.push(h('button', { key: 'dl-' + artifactId, type: 'button', style: style.button, 'data-media-tier-download': String(artifactId), onClick: function () { setPending({ kind: d.state === 'failed' || d.state === 'cancelled' ? 'retry' : 'download', artifactId: String(artifactId) }); } }, t('tierDownloadArtifact', { name: artifactId })));
                }
              });
            }
            var tierChildrenInner = [
              h('h3', { key: 'title', style: style.subheading }, String(tier.title || tier.id)),
              h('p', { key: 'summary', style: style.line }, String(tier.summary || '')),
              h('p', { key: 'state', style: tier.fit === 'fits' || tier.fit === 'unknown' ? style.line : style.error, 'data-media-tier-state': String(tier.state || 'unknown') }, t('tierStateLine', { state: translateState(t, 'tierState_', tier.state), fit: translateState(t, 'tierFit_', tier.fit) })),
              tier.recommended === true ? h('p', { key: 'recommended', style: style.ok, 'data-media-tier-recommended': String(tier.id) }, t('tierRecommended')) : null,
              actions.length > 0 ? h('div', { key: 'actions', style: style.row }, actions) : null,
              h('details', { key: 'details', style: style.tierDetails, 'data-media-tier-details': String(tier.id) }, [
                h('summary', { key: 'summary', style: style.disclosureSummary }, t('modelDetailsSummary')),
                h('div', { key: 'body', style: style.detailsBody }, [
                  h('p', { key: 'rationale', style: style.hint }, String(tier.rationale || '')),
                  h('p', { key: 'size', style: style.line }, t('tierSizeLine', { download: formatBytes(tier.downloadBytes) || t('unknownValue'), disk: formatBytes(tier.diskEstimateBytes) || t('unknownValue'), vram: formatBytes(tier.vramEstimateBytes) || t('unknownValue') })),
                  h('p', { key: 'additional', style: style.hint }, t('tierAdditionalLine', { additional: formatBytes(tier.additionalDownloadBytes) || t('unknownValue'), peak: formatBytes(tier.additionalPeakDiskBytes) || t('unknownValue') })),
                  h('p', { key: 'license', style: style.line }, t('tierLicenseLine', { license: String(tier.licenseSummary || t('unknownValue')) })),
                  h('p', { key: 'basis', style: style.hint }, t('tierVramBasis', { basis: String(tier.vramBasis || '') })),
                  h('p', { key: 'capabilities', style: style.hint }, t('tierCapabilities', { items: array(tier.capabilities).join(', ') })),
                  missing.length > 0 ? h('p', { key: 'missing', style: style.hint }, t('tierMissing', { items: missing.join(', ') })) : null,
                  tier.optInQuality === true ? h('p', { key: 'quality', style: style.hint }, t('tierOptInQuality')) : null,
                ]),
              ]),
            ];
            var tierCard = h('div', { key: 'tier-' + tier.id, style: style.card, 'data-media-tier': String(tier.id), 'data-tier-state': String(tier.state || 'unknown'), 'data-tier-fit': String(tier.fit || 'unknown') }, tierChildrenInner);
            if (tier.selected === true && selectedTierCard === null) selectedTierCard = tierCard;
            else otherTierChildren.push(tierCard);
          });
          if (selectedTierCard !== null) tierChildren.push(selectedTierCard);
          if (otherTierChildren.length > 0) tierChildren.push(disclosure('tiers', t('otherTiersHeading', { count: otherTierChildren.length }), [h('p', { key: 'hint', style: style.hint }, t('otherTiersHint'))].concat(otherTierChildren)));
          children.push(recommendationSection);
          children.push(h('section', { key: 'tiers', style: style.section, 'aria-label': t('tiersHeading'), 'data-media-tiers': 'true' }, tierChildren));

          // Selected model/runtime state, runtime options and minimal smoke test.
          var runtimeOptions = [];
          tiers.forEach(function (rawTier) {
            var tier = asRecord(rawTier);
            if (tier.selected !== true) return;
            array(tier.runtimeIds).forEach(function (runtimeId) {
              var spec = {};
              for (var i = 0; i < runtimes.length; i += 1) { var candidate = asRecord(runtimes[i]); if (candidate.id === runtimeId) spec = candidate; }
              var selected = spec.selected === true;
              runtimeOptions.push(h('div', { key: 'rt-' + runtimeId, style: style.card, 'data-media-runtime-option': String(runtimeId) }, [
                h('h3', { key: 'title', style: style.subheading }, String(spec.title || runtimeId)),
                h('p', { key: 'notes', style: style.hint }, String(spec.notes || '')),
                spec.verified !== true ? h('p', { key: 'experimental', style: style.error }, t('runtimeExperimental')) : null,
                spec.installed !== true ? h('p', { key: 'notinstalled', style: style.hint }, t('runtimeNotInstalled')) : null,
                selected ? h('span', { key: 'selected', style: style.tag, 'data-media-runtime-selected': String(runtimeId) }, t('runtimeOptionSelected'))
                  : h('button', { key: 'select', type: 'button', style: style.button, 'data-media-select-runtime': String(runtimeId), onClick: function () {
                    var service = getService();
                    runAction('selectRuntime', function () { return service.selectRuntime(String(runtimeId)); });
                  } }, t('runtimeOptionSelect')),
              ]));
            });
          });
          var selectedTierTitle = '';
          for (var ti = 0; ti < tiers.length; ti += 1) { if (asRecord(tiers[ti]).selected === true) selectedTierTitle = String(asRecord(tiers[ti]).title || asRecord(tiers[ti]).id); }
          var selectedRuntimeTitle = String(models.selectedRuntimeId || '');
          for (var rti = 0; rti < runtimes.length; rti += 1) { if (asRecord(runtimes[rti]).id === models.selectedRuntimeId) selectedRuntimeTitle = String(asRecord(runtimes[rti]).title || selectedRuntimeTitle); }
          var lastSmoke = asRecord(runtime.lastSmoke);
          var smokeChildren = [
            h('h2', { key: 'heading', style: style.heading }, t('smokeHeading')),
            h('p', { key: 'hint', style: style.hint }, t('smokeHint')),
            h('p', { key: 'status', style: style.line, 'data-media-smoke-state': String(lastSmoke.status || 'never') }, t('smokeStatusLine', { state: translateState(t, 'smoke_', lastSmoke.status || 'never') })),
          ];
          if (typeof lastSmoke.outputSummary === 'string' && lastSmoke.outputSummary.length > 0) smokeChildren.push(h('p', { key: 'output', style: style.line, 'data-media-smoke-output': 'true' }, t('smokeOutputLine', { output: lastSmoke.outputSummary })));
          if (typeof lastSmoke.at === 'string' && lastSmoke.at.length > 0) smokeChildren.push(h('p', { key: 'at', style: style.hint }, t('smokeAtLine', { at: lastSmoke.at })));
          smokeChildren.push(h('div', { key: 'actions', style: style.row }, [
            h('button', { key: 'run', type: 'button', style: style.button, 'data-media-smoke': 'true', onClick: function () {
              var service = getService();
              runAction('smoke', function () { return service.runSmokeTest(); });
            } }, t('smokeRun')),
          ]));
          var runtimeSection = h('section', { key: 'runtime', style: style.section, 'aria-label': t('modelHeading'), 'data-media-models': 'true' }, [
            h('h2', { key: 'heading', style: style.heading }, t('modelHeading')),
            h('p', { key: 'state', style: style.line, 'data-media-model-state': typeof models.state === 'string' ? models.state : 'unknown' }, t('modelStateLine', { state: translateState(t, 'modelState_', models.state || 'not_ready') })),
            h('p', { key: 'message', style: style.hint }, t('modelMessageLine', { message: typeof models.message === 'string' ? models.message : '' })),
            h('p', { key: 'tier', style: style.line, 'data-media-selected-tier': String(models.selectedTier || '') }, t('selectedTierLine', { tier: selectedTierTitle || String(models.selectedTier || t('unknownValue')) })),
            h('p', { key: 'runtime-selected', style: style.line }, t('selectedRuntimeLine', { runtime: selectedRuntimeTitle || t('unknownValue') })),
            h('p', { key: 'runtime-state', style: runtime.state === 'error' ? style.error : style.line, 'data-media-runtime-state': String(runtime.state || 'unknown') }, t('runtimeStateLine', { state: translateState(t, 'runtimeState_', runtime.state || 'unavailable'), message: String(runtime.message || '') })),
            h('p', { key: 'ttl', style: style.hint }, t('runtimeIdleTtlLine', { ttl: formatDuration(runtime.idleTtlMs) })),
            runtime.lastErrorCode ? h('p', { key: 'last-error', style: style.error, 'data-media-runtime-error': String(runtime.lastErrorCode) }, t('runtimeLastErrorLine', { code: String(runtime.lastErrorCode) })) : null,
            h('h3', { key: 'runtime-options-heading', style: style.heading }, t('runtimeOptionsHeading')),
            runtimeOptions.length > 0 ? h('div', { key: 'runtime-options', style: { display: 'grid', gap: '8px' } }, runtimeOptions) : h('p', { key: 'none', style: style.hint }, t('tierState_ready')),
            h('p', { key: 'runtime-note', style: style.hint }, t('runtimeSelectedNote')),
          ]);
          var smokeSection = h('section', { key: 'smoke', style: style.section, 'aria-label': t('smokeHeading'), 'data-media-smoke-section': 'true' }, smokeChildren);

          // Pinned artifact catalogue with progress, failure reason, cancel/retry and plugin-copy cleanup.
          var artifactChildren = [h('h2', { key: 'heading', style: style.heading }, t('artifactsHeading')), h('p', { key: 'hint', style: style.hint }, t('artifactsHint'))];
          var hasTouchedArtifacts = false;
          artifacts.forEach(function (rawArtifact) {
            var artifact = asRecord(rawArtifact);
            var download = downloadById(artifact.id);
            var state = String(download.state || artifact.state || 'not_installed');
            if (state !== 'not_installed') hasTouchedArtifacts = true;
            var progress = typeof download.progress === 'number' && isFinite(download.progress) ? Math.max(0, Math.min(1, download.progress)) : null;
            var itemChildren = [
              h('h3', { key: 'title', style: style.subheading }, t('artifactLine', { component: String(artifact.component || artifact.id), version: String(artifact.version || '') })),
              h('p', { key: 'size', style: style.line }, t('artifactSizeLine', { size: formatBytes(artifact.sizeBytes) || t('unknownValue'), installed: formatBytes(artifact.installedBytes) || t('unknownValue'), license: String(asRecord(artifact.license).name || t('unknownValue')) })),
              h('p', { key: 'sha', style: style.hint }, t('artifactShaLine', { sha: String(artifact.sha256 || t('unknownValue')) })),
              h('p', { key: 'state', style: state === 'failed' ? style.error : style.line, 'data-media-artifact-state': state }, t('artifactStateLabel', { state: translateState(t, 'downloadState_', state) })),
              artifact.optional === true ? h('p', { key: 'optional', style: style.hint }, t('artifactOptional')) : null,
              artifact.verified === true ? h('p', { key: 'verified', style: style.hint }, t('artifactVerified')) : h('p', { key: 'unverified', style: style.error }, t('artifactUnverified')),
              h('p', { key: 'notes', style: style.hint }, t('artifactNotes', { notes: String(artifact.notes || '') })),
            ];
            if (progress !== null && (state === 'downloading' || state === 'cancelling' || state === 'verifying' || state === 'extracting')) {
              itemChildren.push(h('div', { key: 'progress', style: style.progress, role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(progress * 100), 'data-media-progress': String(artifact.id) }, [
                h('div', { style: { height: '100%', width: String(Math.round(progress * 100)) + '%', background: 'var(--dsw-alias-label-primary)' } }),
              ]));
              itemChildren.push(h('p', { key: 'progress-line', style: style.hint }, t('artifactProgress', { received: formatBytes(download.receivedBytes) || t('unknownValue'), total: formatBytes(download.totalBytes) || t('unknownValue'), percent: String(Math.round(progress * 100)) + '%', state: translateState(t, 'downloadState_', state) })));
            }
            if (state === 'failed' || state === 'cancelled') {
              itemChildren.push(h('p', { key: 'failure', style: style.error, 'data-media-artifact-error': String(download.errorCode || 'error') }, t('artifactError', { code: String(download.errorCode || 'error'), message: String(download.message || t('actionFailedGeneric')) })));
            }
            var buttons = [];
            if (state === 'not_installed' || state === 'failed' || state === 'cancelled') {
              buttons.push(h('button', { key: 'start', type: 'button', style: style.button, 'data-media-download': String(artifact.id), disabled: action.busy !== '', onClick: function () { setPending({ kind: state === 'failed' || state === 'cancelled' ? 'retry' : 'download', artifactId: String(artifact.id) }); } }, t(state === 'not_installed' ? 'downloadAction' : 'retryAction')));
            }
            if (state === 'downloading' || state === 'verifying' || state === 'extracting') {
              buttons.push(h('button', { key: 'cancel', type: 'button', style: style.button, 'data-media-cancel': String(artifact.id), onClick: function () {
                var service = getService();
                runAction('cancel', function () { return service.cancelDownload(String(artifact.id)); });
              } }, t('cancelAction')));
            }
            if (state === 'cancelling') buttons.push(h('span', { key: 'cancelling', style: style.tag }, t('downloadState_cancelling')));
            if (state === 'installed' || state === 'failed' || state === 'cancelled') {
              buttons.push(h('button', { key: 'remove', type: 'button', style: state === 'installed' ? style.danger : style.button, 'data-media-remove': String(artifact.id), onClick: function () { setPending({ kind: 'remove', artifactId: String(artifact.id) }); } }, t('removeAction')));
            }
            if (buttons.length > 0) itemChildren.push(h('div', { key: 'actions', style: style.row }, buttons));
            artifactChildren.push(h('div', { key: 'artifact-' + artifact.id, style: style.card, 'data-media-artifact': String(artifact.id), 'data-artifact-state': state }, itemChildren));
          });
          if (hasTouchedArtifacts) artifactChildren.push(h('div', { key: 'clean-all', style: style.row }, [
            h('button', { key: 'remove-all', type: 'button', style: style.danger, 'data-media-remove-all': 'true', onClick: function () { setPending({ kind: 'removeAll' }); } }, t('removeAllAction')),
          ]));
          var artifactsSection = h('section', { key: 'artifacts', style: style.section, 'aria-label': t('artifactsHeading'), 'data-media-artifacts': 'true' }, artifactChildren);

          // Explicit inline confirmation. Buttons above only open this panel; no mutation or download occurs before Confirm.
          if (pending !== null && typeof pending === 'object') {
            var pendingKind = String(pending.kind || '');
            var pendingArtifact = pending.artifactId ? artifactById(String(pending.artifactId)) : {};
            var pendingDownload = pending.artifactId ? downloadById(String(pending.artifactId)) : {};
            var headingKey = 'confirmHeading_' + pendingKind;
            var confirmChildren = [
              h('h2', { key: 'heading', style: style.heading }, t(headingKey)),
              h('p', { key: 'explicit', style: style.hint }, t('confirmExplicitHint')),
            ];
            if (pendingKind === 'download' || pendingKind === 'retry') {
              confirmChildren.push(h('p', { key: 'who', style: style.line }, t('confirmDownloadLine', { component: String(pendingArtifact.component || pending.artifactId), version: String(pendingArtifact.version || ''), size: formatBytes(pendingArtifact.sizeBytes) || t('unknownValue'), license: String(asRecord(pendingArtifact.license).name || t('unknownValue')) })));
              confirmChildren.push(h('p', { key: 'hint', style: style.hint }, t('confirmDownloadHint')));
            } else if (pendingKind === 'remove') {
              confirmChildren.push(h('p', { key: 'who', style: style.line }, t('confirmRemoveLine', { component: String(pendingArtifact.component || pending.artifactId), version: String(pendingArtifact.version || '') })));
              confirmChildren.push(h('p', { key: 'hint', style: style.hint }, t('confirmRemoveHint')));
            } else {
              confirmChildren.push(h('p', { key: 'hint', style: style.hint }, t('confirmRemoveAllHint')));
            }
            confirmChildren.push(h('div', { key: 'actions', style: style.row }, [
              h('button', { key: 'confirm', type: 'button', style: pendingKind === 'remove' || pendingKind === 'removeAll' ? style.danger : style.button, 'data-media-confirm-action': 'true', onClick: function () {
                var service = getService();
                if (!service) { setAction({ busy: '', error: 'unavailable' }); return; }
                if (pendingKind === 'download') {
                  runAction('download', function () { return service.downloadArtifact(String(pending.artifactId), true); });
                } else if (pendingKind === 'retry') {
                  runAction('retry', function () { return service.retryDownload(String(pending.artifactId), true); });
                } else if (pendingKind === 'remove') {
                  runAction('remove', function () { return service.removeArtifact(String(pending.artifactId)); });
                } else if (pendingKind === 'removeAll') {
                  runAction('removeAll', function () { return service.removeAllArtifacts(); });
                }
              } }, t('confirmAction' + pendingKind.charAt(0).toUpperCase() + pendingKind.slice(1))),
              h('button', { key: 'cancel', type: 'button', style: style.button, 'data-media-confirm-cancel': 'true', onClick: function () { setPending(null); } }, t('confirmCancel')),
            ]));
            children.push(h('section', { key: 'confirm', style: style.section, 'aria-label': t(headingKey), 'data-media-confirm': pendingKind }, confirmChildren));
          }

          var capabilitiesSection = h('section', { key: 'capabilities', style: style.section, 'aria-label': t('capabilitiesHeading'), 'data-media-capabilities': 'true' }, [
            h('h2', { key: 'heading', style: style.heading }, t('capabilitiesHeading')),
            h('p', { key: 'line', style: style.line }, t(status.capabilities && status.capabilities.speechRecognition === true ? 'capabilitiesLineSpeech' : 'capabilitiesLine')),
            h('p', { key: 'speech', style: style.hint, 'data-media-speech-config': status.speech && status.speech.configured === true ? 'configured' : 'unconfigured' },
              status.speech && status.speech.configured === true
                ? t('speechConfiguredLine', { analyzer: typeof status.speech.analyzerId === 'string' ? status.speech.analyzerId : 'unknown', model: typeof status.speech.model === 'string' ? status.speech.model : 'unknown' })
                : t('speechUnconfiguredLine')),
            h('p', { key: 'note', style: style.hint }, t('readyNote')),
            h('p', { key: 'status', style: style.hint, 'data-media-status-line': 'true' }, t('statusLine', {
              contract: status.contractVersion !== undefined ? status.contractVersion : '-',
              schema: status.schemaVersion !== undefined ? status.schemaVersion : '-',
              ready: status.ready === true ? t('ready') : t('degraded'),
            })),
            array(status.degraded).length > 0 ? h('p', { key: 'degraded', style: style.hint, 'data-media-degraded': 'true' }, t('degradedLine', { reasons: array(status.degraded).join(', ') })) : null,
          ]);
          children.push(h('details', { key: 'advanced', style: style.section, 'data-media-more': 'advanced', open: moreOpen.advanced === true, onToggle: function (event) { disclosureOpen('advanced', event); } }, [
            h('summary', { key: 'summary', style: style.disclosureSummary }, t('advancedHeading') + ' — ' + t('advancedSummary')),
            h('div', { key: 'body', style: style.detailsBody }, [
              disclosure('hardware', t('advancedHardwareSubheading'), [hardwareSection, recommendationDetail]),
              disclosure('runtime', t('advancedRuntimeHeading'), [runtimeSection, smokeSection, capabilitiesSection]),
              disclosure('artifacts', t('advancedArtifactsHeading'), [artifactsSection]),
            ]),
          ]));
          children.push(h('div', { key: 'footer', style: { display: 'grid', gap: '8px' } }, [
            h('div', { key: 'row', style: style.row }, [
              h('button', { key: 'refresh', type: 'button', style: style.button, 'data-media-refresh': 'true', onClick: function () { setRefreshToken(function (n) { return Number(n) + 1; }); } }, t('refresh')),
            ]),
            h('p', { key: 'privacy', style: style.hint, 'data-media-privacy': 'true' }, t('privacy')),
          ]));
        }
        return h('div', { style: style.root, 'data-plugin': 'dsh-copilot-media' }, children);
      }
      ctx.slots.inject('settings.section', function () {
        return ctx.slots.register({
          name: 'settings.section', id: 'copilot-media', order: 61,
          label: function () { return boundT('nav'); }, locale: NS,
        }, MediaSettingsPage);
      });
    }
    return { inject: ['slots', 'locale', 'remote'], apply: apply };
  },
});
