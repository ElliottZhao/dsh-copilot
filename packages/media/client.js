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
      description: 'Local audio/video evidence and hardware-aware model management. Probes are read-only; model and runtime downloads start only after you confirm a pinned artifact. This page never shows media content, file paths or credentials.',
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
      actionFailed: 'Action failed: {code}',
      actionFailedGeneric: 'Action failed. Refresh the status and try again.',
      policyLine: 'Policy: VRAM safety margin {vram} · keep {disk} free disk · idle unload {ttl}',
      capabilitiesHeading: 'Capabilities in this build',
      capabilitiesLine: 'Available: light probing, structural overview, lexical transcript search over already indexed speech evidence, bounded frame inspection (ffmpeg/ffprobe; host image blocks only when the current session model accepts images), pinned model/runtime download and verification, tier/runtime selection, cleanup and minimal runtime smoke test. Not available: speech recognition or sound/music labels without a configured local analyzer, semantic embedding search, speaker indexing.',
      capabilitiesLineSpeech: 'Available: light probing, structural overview, on-demand local speech transcription for bounded windows, window-level sound/music label evidence when a local tag analyzer is configured, lexical transcript/label search with evidence coverage, bounded frame inspection with host image gating, pinned model/runtime download and verification, cleanup and minimal runtime smoke test. Not available: semantic embedding search, speaker indexing.',
      capabilitiesLine: 'Available: light probing, structural overview, lexical transcript search over already indexed speech evidence, bounded frame inspection (ffmpeg/ffprobe; host image blocks only when the current session model accepts images), pinned model/runtime download and verification, tier/runtime selection, cleanup and minimal runtime smoke test. Anonymous speaker-turn annotations and speakerId transcript filtering are available when an optional local diarizer is configured. Not available: speech recognition without a configured analyzer, semantic embedding search, sound-label/music indexing.',
      capabilitiesLineSpeech: 'Available: light probing, structural overview, on-demand local speech transcription for bounded windows, lexical transcript full-text search with evidence coverage, bounded frame inspection with host image gating, pinned model/runtime download and verification, cleanup and minimal runtime smoke test. Anonymous speaker-turn annotations and speakerId filtering are available when an optional local diarizer is configured. Not available: semantic embedding search, sound-label/music indexing.',
      speechConfiguredLine: 'Local speech analyzer configured: {analyzer} (model {model}). No cloud audio API is used.',
      speechUnconfiguredLine: 'No local speech analyzer is configured; speech coverage remains unknown.',
      statusLine: 'Contract v{contract} · schema v{schema} · {ready}',
      ready: 'ready',
      degraded: 'degraded',
      degradedLine: 'Degraded: {reasons}',
      readyNote: 'The light tier is built in. A verified local speech analyzer and local sound/music tag analyzer, when configured, run only on demand for bounded windows; indexed transcript and label evidence is searchable lexically with explicit coverage. Labels are window-level uncalibrated analyzer scores, not Work attributes and not precise event boundaries. Frame inspection uses local ffmpeg/ffprobe and the current session image-capable model route; unsupported or unknown routes receive explicit text-only degradation. Semantic embedding search and speaker indexing are not implemented.',
      readyNote: 'The light tier is built in. A verified local speech analyzer, when configured, runs only on demand for bounded windows; indexed transcript evidence is searchable lexically with explicit coverage. Anonymous speaker turns/alignment and speakerId transcript filtering are available when a local diarizer is configured. Frame inspection uses local ffmpeg/ffprobe and the current session image-capable model route; unsupported or unknown routes receive explicit text-only degradation. Semantic embedding search and sound-label/music indexing are not implemented.',
      privacy: 'Only read-only hardware facts, pinned manifest metadata and model/runtime state are shown. This page never renders media content, filesystem paths or credentials. Client timers and in-flight listeners are cleaned on unmount or disconnect.'
    };
    var zh = {
      nav: '副驾驶媒体',
      title: '副驾驶媒体',
      description: '本地音视频证据与硬件自适应模型管理。探测只读；只有你明确确认固定的制品后才会下载模型与运行时。此页不显示媒体内容、文件路径或凭据。',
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
      actionFailed: '操作失败：{code}',
      actionFailedGeneric: '操作失败。请刷新状态后重试。',
      policyLine: '策略：显存安全余量 {vram} · 保留空闲磁盘 {disk} · 空闲卸载 {ttl}',
      capabilitiesHeading: '本构建的能力',
      capabilitiesLine: '可用：轻量探测、结构概览、对已索引语音证据的转写全文检索、有界抽帧查看（ffmpeg/ffprobe；仅当当前会话模型支持图像输入时返回宿主图像块）、固定模型/运行时下载与校验、档位/运行时切换、清理、最小运行时 smoke test。不可用：未配置本地分析器时的语音识别或声音/音乐标签、语义向量检索、说话人索引。',
      capabilitiesLineSpeech: '可用：轻量探测、结构概览、对有限窗口按需本地语音转写、配置本地标签分析器后的窗口级声音/音乐标签证据、带证据覆盖说明的转写/标签词法检索、受图像能力门控的有界抽帧查看、固定模型/运行时下载与校验、清理、最小运行时 smoke test。不可用：语义向量检索、说话人索引。',
      capabilitiesLine: '可用：轻量探测、结构概览、对已索引语音证据的转写全文检索、有界抽帧查看（ffmpeg/ffprobe；仅当当前会话模型支持图像输入时返回宿主图像块）、固定模型/运行时下载与校验、档位/运行时切换、清理、最小运行时 smoke test。配置可选本地说话人分离器后可用匿名说话人轮次注解与 speakerId 转写过滤。不可用：未配置本地分析器时的语音识别、语义向量检索、声音/音乐标签索引。',
      capabilitiesLineSpeech: '可用：轻量探测、结构概览、对有限窗口按需本地语音转写、带证据覆盖说明的转写全文检索、受图像能力门控的有界抽帧查看、固定模型/运行时下载与校验、清理、最小运行时 smoke test。配置可选本地说话人分离器后可用匿名说话人轮次注解与 speakerId 过滤。不可用：语义向量检索、声音/音乐标签索引。',
      speechConfiguredLine: '已配置本地语音分析器：{analyzer}（模型 {model}）。不使用云端音频 API。',
      speechUnconfiguredLine: '未配置本地语音分析器；语音覆盖保持未知。',
      statusLine: '契约 v{contract} · schema v{schema} · {ready}',
      ready: '就绪',
      degraded: '降级',
      degradedLine: '降级原因：{reasons}',
      readyNote: '轻量档为内置能力。已配置并通过校验的本地语音与声音/音乐标签分析器只在需要时对有限窗口运行；已索引的转写与标签证据可按词法检索并带明确覆盖说明。标签是窗口级、未校准的分析器分数，不是音乐作品属性或精确事件边界。抽帧查看使用本地 ffmpeg/ffprobe 与当前会话的 image-capable 模型路由；不支持或未知的图像能力返回明确的纯文字降级。语义向量检索与说话人索引仍未实现。',
      readyNote: '轻量档为内置能力。已配置并通过校验的本地语音分析器只在需要时对有限窗口运行；已索引的转写证据可按词法检索并带明确覆盖说明。配置本地说话人分离器后可使用匿名说话人轮次/对齐与 speakerId 转写过滤。抽帧查看使用本地 ffmpeg/ffprobe 与当前会话的 image-capable 模型路由；不支持或未知的图像能力返回明确的纯文字降级。语义向量检索与声音/音乐标签索引仍未实现。',
      privacy: '仅显示只读硬件事实、固定清单元数据与模型/运行时状态。此页从不渲染媒体内容、文件系统路径或凭据。客户端定时器与在途监听器在卸载或断开时清理。'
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
        function artifactById(id) {
          for (var i = 0; i < artifacts.length; i += 1) { if (asRecord(artifacts[i]).id === id) return asRecord(artifacts[i]); }
          return {};
        }
        function downloadById(id) {
          for (var i = 0; i < downloads.length; i += 1) { if (asRecord(downloads[i]).artifactId === id) return asRecord(downloads[i]); }
          return {};
        }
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
          children.push(h('section', { key: 'hardware', style: style.section, 'aria-label': t('hardwareHeading'), 'data-media-hardware': 'true' }, hardwareChildren));

          // Hardware recommendation and fixed policy.
          var recTier = {};
          for (var ri = 0; ri < tiers.length; ri += 1) { if (asRecord(tiers[ri]).id === recommendation.tierId) recTier = asRecord(tiers[ri]); }
          var recTitle = typeof recTier.title === 'string' ? recTier.title : String(recommendation.tierId || t('unknownValue'));
          var recCode = recommendation.rationaleCode === 'balanced-fits' ? 'recommendationBalancedFits' : recommendation.rationaleCode === 'balanced-too-large' ? 'recommendationBalancedTooLarge' : 'recommendationNoTierFits';
          children.push(h('section', { key: 'recommendation', style: style.section, 'aria-label': t('recommendationHeading'), 'data-media-recommendation': String(recommendation.rationaleCode || 'unknown') }, [
            h('h2', { key: 'heading', style: style.heading }, t('recommendationHeading')),
            h('p', { key: 'line', style: style.line }, t('recommendationLine', { tier: recTitle })),
            h('p', { key: 'rationale', style: style.hint }, t(recCode)),
            h('p', { key: 'policy', style: style.hint, 'data-media-policy': 'true' }, t('policyLine', { vram: formatBytes(policy.vramSafetyMarginBytes) || t('unknownValue'), disk: formatBytes(policy.minFreeDiskBytes) || t('unknownValue'), ttl: formatDuration(policy.idleTtlMs) })),
          ]));

          // Tiers: complete pricing/license/rationale/state plus host-validated selection and explicit download buttons.
          var tierChildren = [h('h2', { key: 'heading', style: style.heading }, t('tiersHeading')), h('p', { key: 'hint', style: style.hint }, t('tiersHint'))];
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
              h('p', { key: 'rationale', style: style.hint }, String(tier.rationale || '')),
              h('p', { key: 'size', style: style.line }, t('tierSizeLine', { download: formatBytes(tier.downloadBytes) || t('unknownValue'), disk: formatBytes(tier.diskEstimateBytes) || t('unknownValue'), vram: formatBytes(tier.vramEstimateBytes) || t('unknownValue') })),
              h('p', { key: 'additional', style: style.hint }, t('tierAdditionalLine', { additional: formatBytes(tier.additionalDownloadBytes) || t('unknownValue'), peak: formatBytes(tier.additionalPeakDiskBytes) || t('unknownValue') })),
              h('p', { key: 'license', style: style.line }, t('tierLicenseLine', { license: String(tier.licenseSummary || t('unknownValue')) })),
              h('p', { key: 'state', style: tier.fit === 'fits' || tier.fit === 'unknown' ? style.line : style.error, 'data-media-tier-state': String(tier.state || 'unknown') }, t('tierStateLine', { state: translateState(t, 'tierState_', tier.state), fit: translateState(t, 'tierFit_', tier.fit) })),
              h('p', { key: 'basis', style: style.hint }, t('tierVramBasis', { basis: String(tier.vramBasis || '') })),
              h('p', { key: 'capabilities', style: style.hint }, t('tierCapabilities', { items: array(tier.capabilities).join(', ') })),
              missing.length > 0 ? h('p', { key: 'missing', style: style.hint }, t('tierMissing', { items: missing.join(', ') })) : null,
              tier.optInQuality === true ? h('p', { key: 'quality', style: style.hint }, t('tierOptInQuality')) : null,
              tier.recommended === true ? h('p', { key: 'recommended', style: style.ok, 'data-media-tier-recommended': String(tier.id) }, t('tierRecommended')) : null,
              actions.length > 0 ? h('div', { key: 'actions', style: style.row }, actions) : null,
            ];
            tierChildren.push(h('div', { key: 'tier-' + tier.id, style: style.card, 'data-media-tier': String(tier.id), 'data-tier-state': String(tier.state || 'unknown'), 'data-tier-fit': String(tier.fit || 'unknown') }, tierChildrenInner));
          });
          tierChildren.push(h('p', { key: 'addon-hint', style: style.hint }, t('tierAddonHint')));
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
          children.push(h('section', { key: 'runtime', style: style.section, 'aria-label': t('modelHeading'), 'data-media-models': 'true' }, [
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
          ]));
          children.push(h('section', { key: 'smoke', style: style.section, 'aria-label': t('smokeHeading'), 'data-media-smoke-section': 'true' }, smokeChildren));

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
          children.push(h('section', { key: 'artifacts', style: style.section, 'aria-label': t('artifactsHeading'), 'data-media-artifacts': 'true' }, artifactChildren));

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

          children.push(h('section', { key: 'capabilities', style: style.section, 'aria-label': t('capabilitiesHeading'), 'data-media-capabilities': 'true' }, [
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
