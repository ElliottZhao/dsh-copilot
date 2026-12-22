/** Browser half: native read-only Settings section for dsh-copilot-media. No value imports from Host packages. */
window.__ModuleLoader__.load({
  id: 'dsh-copilot-media',
  factory(require) {
    var React = require('react');
    var h = React.createElement;
    var NS = 'dsh-copilot-media';
    var en = {
      nav: 'Copilot media',
      title: 'Copilot media',
      description: 'Local audio/video evidence for the copilot. media_open only authorizes and lightly probes a user-provided source; media_overview shows streams, structural observations, speech coverage and existing transcripts. Local speech runs only on demand for bounded windows; full-media/high-cost analysis needs explicit confirmation.',
      loading: 'Reading read-only runtime status…',
      unavailable: 'The media status service is not available in this profile. No media content is shown.',
      error: 'Could not read the media runtime status.',
      refresh: 'Refresh status',
      hardwareHeading: 'Read-only hardware probe',
      gpuHeading: 'GPU',
      gpuUnavailable: 'GPU probe unavailable on this host ({reason}).',
      gpuLine: '{name} · VRAM {total} total · {free} free · driver {driver}',
      gpuUnknownValue: 'unknown',
      ramLine: 'RAM: {free} free of {total}',
      diskLine: 'Plugin data disk: {free} free of {total}',
      unknownValue: 'unavailable',
      modelHeading: 'Local model state',
      modelStateLine: 'State: {state}',
      modelNotReady: 'Models not ready',
      modelNotReadyHint: 'Model management is not available in this build. Light probing and structural overview work without a model; a configured local speech analyzer may run only on demand.',
      capabilitiesHeading: 'Capabilities in this build',
      capabilitiesLine: 'Available: light probing, structural overview · Not available: speech recognition, semantic search, frame inspection, model download',
      capabilitiesLineSpeech: 'Available: light probing, structural overview, on-demand local speech transcription for bounded windows · Not available: semantic search, frame inspection, model download',
      speechConfiguredLine: 'Local speech analyzer configured: {analyzer} (model {model}). No cloud audio API is used.',
      speechUnconfiguredLine: 'No local speech analyzer is configured; speech coverage remains unknown.',
      statusLine: 'Contract v{contract} · schema v{schema} · {ready}',
      ready: 'ready',
      degraded: 'degraded',
      degradedLine: 'Degraded: {reasons}',
      privacy: 'Read-only hardware facts and model status only. This page never shows media content, file paths or credentials. Hardware probes run only when this page refreshes.',
    };
    var zh = {
      nav: '副驾驶媒体',
      title: '副驾驶媒体',
      description: '副驾驶的本地音视频证据能力。media_open 只授权并轻量探测用户给出的来源；media_overview 展示流、结构观测、语音覆盖与已有转写。本地语音只在需要时对有限窗口运行；整片或高成本分析需要显式确认。',
      loading: '正在读取只读运行时状态…',
      unavailable: '当前 profile 中媒体状态服务不可用。这里不会显示任何媒体内容。',
      error: '无法读取媒体运行时状态。',
      refresh: '刷新状态',
      hardwareHeading: '只读硬件探测',
      gpuHeading: 'GPU',
      gpuUnavailable: '此宿主上 GPU 探测不可用（{reason}）。',
      gpuLine: '{name} · 显存共 {total} · 空闲 {free} · 驱动 {driver}',
      gpuUnknownValue: '未知',
      ramLine: '内存：共 {total}，空闲 {free}',
      diskLine: '插件数据所在磁盘：共 {total}，空闲 {free}',
      unknownValue: '不可用',
      modelHeading: '本地模型状态',
      modelStateLine: '状态：{state}',
      modelNotReady: '模型尚未就绪',
      modelNotReadyHint: '本构建尚不提供模型管理。轻量探测与结构概览无需模型；已配置的本地语音分析器只在需要时运行。',
      capabilitiesHeading: '本构建的能力',
      capabilitiesLine: '可用：轻量探测、结构概览 · 不可用：语音识别、语义检索、抽帧查看、模型下载',
      capabilitiesLineSpeech: '可用：轻量探测、结构概览、对有限窗口按需本地语音转写 · 不可用：语义检索、抽帧查看、模型下载',
      speechConfiguredLine: '已配置本地语音分析器：{analyzer}（模型 {model}）。不使用云端音频 API。',
      speechUnconfiguredLine: '未配置本地语音分析器；语音覆盖保持未知。',
      statusLine: '契约 v{contract} · schema v{schema} · {ready}',
      ready: '就绪',
      degraded: '降级',
      degradedLine: '降级原因：{reasons}',
      privacy: '仅显示只读硬件事实与模型状态。本页不显示媒体内容、文件路径或凭据；硬件探测只在刷新本页时运行。',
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
    // Deliberately read-only: the Settings page mounts only the parameterless status method.
    var DESCRIPTORS = [endpoint('status', [])];
    var style = {
      root: { display: 'grid', gap: '16px', minWidth: 0, padding: '4px 0', fontSize: '13px', lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' },
      section: { display: 'grid', gap: '10px', minWidth: 0, padding: '16px', border: '0.5px solid var(--dsw-alias-border-l4)', borderRadius: 'var(--dsw-radius-lg)', background: 'var(--dsw-alias-bg-layer-2)' },
      heading: { margin: 0, fontSize: '14px', fontWeight: 600, lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' },
      hint: { margin: 0, fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)' },
      error: { margin: 0, fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-state-error-primary)' },
      ok: { margin: 0, fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' },
      row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', minWidth: 0 },
      button: { flex: 'none', height: '32px', padding: '0 12px', border: '0.5px solid var(--dsw-alias-border-l4)', borderRadius: 'var(--dsw-radius-md)', background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-primary)', font: 'inherit', fontWeight: 500, cursor: 'pointer' },
      line: { margin: 0, fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)', wordBreak: 'break-word' },
      tag: { display: 'inline-flex', alignItems: 'center', padding: '1px 6px', border: '0.5px solid var(--dsw-alias-border-l4)', borderRadius: 'var(--dsw-radius-md)', fontSize: '11px', lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' },
    };
    function formatText(template, values) {
      var text = String(template);
      Object.keys(values || {}).forEach(function (key) { text = text.split('{' + key + '}').join(String(values[key])); });
      return text;
    }
    function asRecord(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
    }
    function formatBytes(value) {
      if (typeof value !== 'number' || !isFinite(value) || value < 0) return null;
      var mib = value / (1024 * 1024);
      if (mib >= 1024) return (mib / 1024).toFixed(1) + ' GiB';
      if (mib >= 10) return Math.round(mib) + ' MiB';
      return mib.toFixed(1) + ' MiB';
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
      function getService(name) {
        try { if (typeof ctx.get === 'function') { var service = ctx.get('remote.' + name); if (service) return service; } } catch (_) {}
        try { if (ctx.remote && ctx.remote[name]) return ctx.remote[name]; } catch (_) {}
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
        React.useEffect(function () {
          var cancelled = false;
          var service = getService('copilotMedia');
          if (!service || typeof service.status !== 'function') {
            setView({ loading: false, error: 'unavailable', status: null });
            return function () { cancelled = true; };
          }
          setView(function (previous) { return { loading: true, error: '', status: previous && previous.status ? previous.status : null }; });
          Promise.resolve().then(function () { return service.status(); }).then(function (result) {
            if (cancelled) return;
            if (result && result.ok === true && result.value && typeof result.value === 'object') setView({ loading: false, error: '', status: result.value });
            else setView({ loading: false, error: 'unavailable', status: null });
          }, function () {
            if (!cancelled) setView({ loading: false, error: 'failed', status: null });
          });
          return function () { cancelled = true; };
        }, [refreshToken]);
        var children = [];
        children.push(h('div', { key: 'intro', style: { display: 'grid', gap: '4px' } }, [
          h('h1', { key: 'title', style: { margin: 0, fontSize: '16px', fontWeight: 600, lineHeight: 1.5 } }, t('title')),
          h('p', { key: 'description', style: style.hint }, t('description')),
        ]));
        if (view.loading && !view.status) children.push(h('p', { key: 'loading', style: style.hint, 'data-media-loading': 'true' }, t('loading')));
        if (view.error) children.push(h('p', { key: 'error', style: view.error === 'failed' ? style.error : style.hint, 'data-media-error': view.error }, t(view.error === 'failed' ? 'error' : 'unavailable')));
        var status = asRecord(view.status);
        var hardware = asRecord(status.hardware);
        var models = asRecord(status.models);
        var gpus = Array.isArray(hardware.gpus) ? hardware.gpus : [];
        var gpuRows = [];
        if (hardware.gpuStatus === 'available' && gpus.length > 0) {
          gpus.forEach(function (gpu, index) {
            var g = asRecord(gpu);
            gpuRows.push(h('p', { key: 'gpu-' + index, style: style.line, 'data-media-gpu': String(index) }, t('gpuLine', {
              name: typeof g.name === 'string' ? g.name : t('gpuUnknownValue'),
              total: formatBytes(g.totalVramBytes) || t('gpuUnknownValue'),
              free: formatBytes(g.freeVramBytes) || t('gpuUnknownValue'),
              driver: typeof g.driverVersion === 'string' ? g.driverVersion : t('gpuUnknownValue'),
            })));
          });
        } else if (status.hardware) {
          gpuRows.push(h('p', { key: 'gpu-unavailable', style: style.hint, 'data-media-gpu-status': String(hardware.gpuStatus || 'unavailable') }, t('gpuUnavailable', { reason: hardware.gpuErrorCode || hardware.gpuStatus || 'unavailable' })));
        }
        var ram = asRecord(hardware.ram);
        var disk = asRecord(hardware.disk);
        var ramText = formatBytes(ram.totalBytes) !== null ? t('ramLine', { total: formatBytes(ram.totalBytes), free: formatBytes(ram.freeBytes) || t('unknownValue') }) : null;
        var diskText = formatBytes(disk.totalBytes) !== null ? t('diskLine', { total: formatBytes(disk.totalBytes), free: formatBytes(disk.freeBytes) || t('unknownValue') }) : null;
        if (status.ok !== undefined || status.contractVersion !== undefined) {
          children.push(h('section', { key: 'hardware', style: style.section, 'aria-label': t('hardwareHeading'), 'data-media-hardware': 'true' }, [
            h('h2', { key: 'heading', style: style.heading }, t('hardwareHeading')),
            h('h3', { key: 'gpu-heading', style: style.heading }, t('gpuHeading')),
            gpuRows.length > 0 ? gpuRows : (status.hardware ? [] : h('p', { key: 'none', style: style.hint }, t('unknownValue'))),
            ramText ? h('p', { key: 'ram', style: style.line, 'data-media-ram': 'true' }, ramText) : null,
            diskText ? h('p', { key: 'disk', style: style.line, 'data-media-disk': 'true' }, diskText) : null,
          ]));
          children.push(h('section', { key: 'models', style: style.section, 'aria-label': t('modelHeading'), 'data-media-models': 'true' }, [
            h('h2', { key: 'heading', style: style.heading }, t('modelHeading')),
            h('p', { key: 'state', style: style.line, 'data-media-model-state': typeof models.state === 'string' ? models.state : 'unknown' }, t('modelStateLine', { state: typeof models.state === 'string' ? models.state : 'unknown' })),
            h('p', { key: 'not-ready', style: style.line }, t('modelNotReady')),
            h('p', { key: 'hint', style: style.hint }, t('modelNotReadyHint')),
          ]));
          children.push(h('section', { key: 'capabilities', style: style.section, 'aria-label': t('capabilitiesHeading'), 'data-media-capabilities': 'true' }, [
            h('h2', { key: 'heading', style: style.heading }, t('capabilitiesHeading')),
            h('p', { key: 'line', style: style.line }, t(status.capabilities && status.capabilities.speechRecognition === true ? 'capabilitiesLineSpeech' : 'capabilitiesLine')),
            h('p', { key: 'speech', style: style.hint, 'data-media-speech-config': status.speech && status.speech.configured === true ? 'configured' : 'unconfigured' },
              status.speech && status.speech.configured === true
                ? t('speechConfiguredLine', { analyzer: typeof status.speech.analyzerId === 'string' ? status.speech.analyzerId : 'unknown', model: typeof status.speech.model === 'string' ? status.speech.model : 'unknown' })
                : t('speechUnconfiguredLine')),
            h('p', { key: 'status', style: style.hint, 'data-media-status-line': 'true' }, t('statusLine', {
              contract: status.contractVersion !== undefined ? status.contractVersion : '-',
              schema: status.schemaVersion !== undefined ? status.schemaVersion : '-',
              ready: status.ready === true ? t('ready') : t('degraded'),
            })),
            Array.isArray(status.degraded) && status.degraded.length > 0 ? h('p', { key: 'degraded', style: style.hint, 'data-media-degraded': 'true' }, t('degradedLine', { reasons: status.degraded.join(', ') })) : null,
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
