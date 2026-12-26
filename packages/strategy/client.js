/** Browser half: native Settings section for the Hithink API key used by Strategy Lab. */
window.__ModuleLoader__.load({
  id: 'dsh-copilot-strategy',
  factory(require) {
    var React = require('react');
    var h = React.createElement;
    var NS = 'dsh-copilot-strategy';
    var CREDENTIAL_REF = 'HITHINK_FINANCE_API_KEY';
    var en = {
      nav: 'Strategy Lab',
      title: 'Strategy Lab',
      description: 'Set the Hithink API key used for A-share data sync.',
      helpSummary: 'How the key is stored and used',
      credentialHeading: 'Hithink Financial Data API key',
      credentialHint: 'Save the Hithink Key here once. The next Strategy Lab data sync resolves it immediately; it is never shown in full or written to plugin Config, logs, backtests or DuckDB.',
      credentialLoading: 'Loading saved credential…',
      credentialConfigured: 'Configured',
      credentialUnconfigured: 'Not configured',
      credentialSource: 'Source: {source}',
      credentialWritable: 'Editable here',
      credentialReadOnly: 'Read-only here',
      credentialMasked: 'Saved preview: {masked}',
      credentialInputLabel: 'Hithink Financial Data API key',
      credentialInputPlaceholder: 'Paste your Hithink API key',
      credentialSave: 'Save key',
      credentialSaving: 'Saving…',
      credentialClear: 'Clear saved key',
      credentialSaved: 'Key saved in DSH credentials. It will be used by the next data sync without a restart.',
      credentialCleared: 'Saved key cleared. Environment fallback is used only if it exists.',
      credentialSaveFailed: 'DSH could not save or clear this credential.',
      credentialUnavailable: 'DSH credentials are unavailable in this window, so the Key cannot be configured here.',
      credentialSourceHelp: 'This is a user-level DSH credential. Clearing it removes only the saved copy and may reveal an existing environment fallback.',
      credentialGetKey: 'Get or manage your Hithink API key',
    };
    var zh = {
      nav: '策略实验室',
      title: '策略实验室',
      description: '设置用于 A 股行情同步的同花顺 API Key。',
      helpSummary: '密钥如何保存与使用',
      credentialHeading: '同花顺金融数据 API Key',
      credentialHint: '在这里保存一次同花顺 Key。下一次策略数据同步会立即使用新值；完整值不会回显，也不会写入插件配置、日志、回测报告或 DuckDB。',
      credentialLoading: '正在读取已保存凭据…',
      credentialConfigured: '已配置',
      credentialUnconfigured: '未配置',
      credentialSource: '来源：{source}',
      credentialWritable: '可在此修改',
      credentialReadOnly: '此处只读',
      credentialMasked: '已保存掩码：{masked}',
      credentialInputLabel: '同花顺金融数据 API Key',
      credentialInputPlaceholder: '粘贴同花顺 API Key',
      credentialSave: '保存 Key',
      credentialSaving: '保存中…',
      credentialClear: '清除已保存 Key',
      credentialSaved: 'Key 已保存到 DSH 凭据。下一次数据同步将直接使用，无需重启。',
      credentialCleared: '已清除保存的 Key。只有在存在环境变量回退时才会继续使用它。',
      credentialSaveFailed: 'DSH 未能保存或清除该凭据。',
      credentialUnavailable: '当前窗口无法访问 DSH 凭据服务，因此不能在这里配置 Key。',
      credentialSourceHelp: '这是 DSH 的用户级凭据。清除只会删除已保存的副本，之后可能回退到已有的环境变量。',
      credentialGetKey: '获取或管理同花顺 API Key',
    };
    var style = {
      root: { display: 'grid', gap: '16px', padding: '4px 0', maxWidth: '880px' },
      section: { display: 'grid', gap: '10px', padding: '14px 0' },
      heading: { margin: 0, fontSize: '14px', fontWeight: 600, lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' },
      hint: { margin: 0, fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)' },
      error: { margin: 0, fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-state-error-primary)' },
      ok: { margin: 0, fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' },
      row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', minWidth: 0 },
      input: { flex: '1 1 260px', minWidth: 0, height: '32px', padding: '0 10px', border: '0.5px solid var(--dsw-alias-border-l4)', borderRadius: 'var(--dsw-radius-md)', background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-primary)', font: 'inherit' },
      button: { flex: 'none', height: '32px', padding: '0 12px', border: '0.5px solid var(--dsw-alias-border-l4)', borderRadius: 'var(--dsw-radius-md)', background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-primary)', font: 'inherit', fontWeight: 500, cursor: 'pointer' },
      item: { display: 'grid', gap: '6px', minWidth: 0, padding: '12px', border: '0.5px solid var(--dsw-alias-border-l3)', borderRadius: 'var(--dsw-radius-md)', background: 'var(--dsw-alias-bg-layer-3)' },
      meta: { margin: 0, fontSize: '11px', lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)', wordBreak: 'break-word' },
      link: { fontSize: '12px', color: 'inherit', textDecoration: 'underline', justifySelf: 'start' },
      disclosureSummary: { cursor: 'pointer', fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' },
      help: { minWidth: 0 },
    };
    function formatText(template, values) {
      var text = String(template);
      Object.keys(values).forEach(function (key) { text = text.split('{' + key + '}').join(String(values[key])); });
      return text;
    }
    function apply(ctx) {
      var boundT = ctx.locale && typeof ctx.locale.bind === 'function' ? ctx.locale.bind(NS) : function (key, values) { return formatText(en[key] || key, values || {}); };
      if (ctx.locale && typeof ctx.locale.register === 'function') {
        ctx.effect(function () { return ctx.locale.register(NS, { en: en, zh: zh }); }, 'dsh-copilot-strategy: locale');
      }
      function getCredentialsService() {
        try { if (typeof ctx.get === 'function') { var remote = ctx.get('remote.credentials'); if (remote) return remote; var direct = ctx.get('credentials'); if (direct) return direct; } } catch (_) {}
        try { return ctx.remote && ctx.remote.credentials; } catch (_) {}
        return undefined;
      }
      function StrategySettingsPage(props) {
        var t = props && typeof props.t === 'function' ? props.t : boundT;
        var stateHook = React.useState({ loading: true, configured: false, writable: false, source: '', masked: '', unavailable: false });
        var state = stateHook[0];
        var setState = stateHook[1];
        var inputHook = React.useState('');
        var input = inputHook[0];
        var setInput = inputHook[1];
        var savingHook = React.useState(false);
        var saving = savingHook[0];
        var setSaving = savingHook[1];
        var messageHook = React.useState({ kind: '', key: '' });
        var message = messageHook[0];
        var setMessage = messageHook[1];
        function reloadCredential() {
          var credentials = getCredentialsService();
          if (!credentials || typeof credentials.describe !== 'function') {
            setState({ loading: false, configured: false, writable: false, source: '', masked: '', unavailable: true });
            return Promise.resolve();
          }
          return Promise.resolve(credentials.describe([CREDENTIAL_REF])).then(function (result) {
            if (result && result.ok === true) {
              var info = (result.value && result.value[CREDENTIAL_REF]) || {};
              setState({ loading: false, configured: info.configured === true, writable: info.writable === true, source: typeof info.source === 'string' ? info.source : '', masked: typeof info.masked === 'string' ? info.masked : '', unavailable: false });
            } else {
              setState({ loading: false, configured: false, writable: false, source: '', masked: '', unavailable: true });
            }
          }, function () {
            setState({ loading: false, configured: false, writable: false, source: '', masked: '', unavailable: true });
          });
        }
        React.useEffect(function () {
          var cancelled = false;
          reloadCredential();
          var dispose;
          try {
            if (ctx.remote && typeof ctx.remote.$on === 'function') {
              dispose = ctx.remote.$on('credentials/reference-updated', function (ref) { if (!cancelled && ref === CREDENTIAL_REF) reloadCredential(); });
            }
          } catch (_) {}
          return function () { cancelled = true; if (typeof dispose === 'function') { try { dispose(); } catch (_) {} } };
        }, []);
        function saveCredential() {
          if (saving || input.length === 0 || state.writable === false) return;
          var credentials = getCredentialsService();
          if (!credentials || typeof credentials.set !== 'function') {
            setState(function (previous) { return Object.assign({}, previous, { unavailable: true }); });
            return;
          }
          var value = input;
          setInput('');
          setSaving(true);
          setMessage({ kind: '', key: '' });
          Promise.resolve(credentials.set(CREDENTIAL_REF, value)).then(function (result) {
            setSaving(false);
            if (result && result.ok === false) { setMessage({ kind: 'error', key: 'credentialSaveFailed' }); return; }
            setMessage({ kind: 'ok', key: 'credentialSaved' });
            return reloadCredential();
          }, function () {
            setSaving(false);
            setMessage({ kind: 'error', key: 'credentialSaveFailed' });
          });
        }
        function clearCredential() {
          if (saving || !state.configured || state.writable === false) return;
          var credentials = getCredentialsService();
          if (!credentials || typeof credentials.unset !== 'function') {
            setState(function (previous) { return Object.assign({}, previous, { unavailable: true }); });
            return;
          }
          setSaving(true);
          setMessage({ kind: '', key: '' });
          Promise.resolve(credentials.unset(CREDENTIAL_REF)).then(function (result) {
            setSaving(false);
            if (result && result.ok === false) { setMessage({ kind: 'error', key: 'credentialSaveFailed' }); return; }
            setMessage({ kind: 'ok', key: 'credentialCleared' });
            return reloadCredential();
          }, function () {
            setSaving(false);
            setMessage({ kind: 'error', key: 'credentialSaveFailed' });
          });
        }
        var credentialChildren = [
          h('h2', { key: 'heading', style: style.heading }, t('credentialHeading')),
        ];
        if (state.unavailable) {
          credentialChildren.push(h('p', { key: 'unavailable', style: style.error, role: 'alert', 'data-strategy-credential-unavailable': 'true' }, t('credentialUnavailable')));
        } else if (state.loading) {
          credentialChildren.push(h('p', { key: 'loading', style: style.hint }, t('credentialLoading')));
        } else {
          var statusLine = (state.configured ? t('credentialConfigured') : t('credentialUnconfigured'))
            + (state.configured && state.source ? ' · ' + t('credentialSource', { source: state.source }) : '')
            + ' · ' + (state.writable ? t('credentialWritable') : t('credentialReadOnly'));
          credentialChildren.push(h('p', { key: 'status', style: style.meta, role: 'status', 'data-credential-ref': CREDENTIAL_REF, 'data-strategy-credential-configured': state.configured ? 'true' : 'false' }, statusLine));
          if (state.configured && state.masked) credentialChildren.push(h('p', { key: 'masked', style: style.meta }, t('credentialMasked', { masked: state.masked })));
          credentialChildren.push(h('div', { key: 'controls', style: style.row }, [
            h('input', {
              key: 'input', type: 'password', value: input, autoComplete: 'new-password', spellCheck: false,
              'aria-label': t('credentialInputLabel'), placeholder: t('credentialInputPlaceholder'), style: style.input,
              'data-strategy-credential-input': 'true',
              disabled: saving || state.writable === false,
              onChange: function (event) { setInput(event.target.value); },
            }),
            h('button', {
              key: 'save', type: 'button', 'data-strategy-credential-save': 'true',
              style: Object.assign({}, style.button, { opacity: saving || state.writable === false || input.length === 0 ? 0.5 : 1 }),
              disabled: saving || state.writable === false || input.length === 0, onClick: saveCredential,
            }, saving ? t('credentialSaving') : t('credentialSave')),
            h('button', {
              key: 'clear', type: 'button', 'data-strategy-credential-clear': 'true',
              style: Object.assign({}, style.button, { opacity: saving || !state.configured || state.writable === false ? 0.5 : 1 }),
              disabled: saving || !state.configured || state.writable === false, onClick: clearCredential,
            }, t('credentialClear')),
          ]));
        }
        if (message.key) credentialChildren.push(h('p', { key: 'message', style: message.kind === 'error' ? style.error : style.ok, role: message.kind === 'error' ? 'alert' : 'status', 'data-strategy-credential-message': message.kind || 'none' }, t(message.key)));
        var link = h('a', { key: 'key-link', style: style.link, href: 'https://fuyao.aicubes.cn/admin/', target: '_blank', rel: 'noopener noreferrer' }, t('credentialGetKey'));
        credentialChildren.push(link);
        credentialChildren.push(h('details', { key: 'help', style: style.help, 'data-strategy-help': 'true' }, [
          h('summary', { key: 'summary', style: style.disclosureSummary }, t('helpSummary')),
          h('p', { key: 'hint', style: style.hint }, t('credentialHint')),
          h('p', { key: 'source-help', style: style.meta }, t('credentialSourceHelp')),
        ]));
        return h('div', { style: style.root, 'data-plugin': 'dsh-copilot-strategy' }, [
          h('div', { key: 'intro', style: { display: 'grid', gap: '4px' } }, [
            h('h1', { key: 'title', style: { margin: 0, fontSize: '16px', fontWeight: 600, lineHeight: 1.5 } }, t('title')),
            h('p', { key: 'description', style: style.hint }, t('description')),
          ]),
          h('section', { key: 'credential', style: style.section, 'aria-label': t('credentialHeading'), 'data-strategy-credential-section': 'true' }, credentialChildren),
        ]);
      }
      ctx.slots.inject('settings.section', function () {
        return ctx.slots.register({
          name: 'settings.section', id: 'copilot-strategy', order: 65,
          label: function () { return boundT('nav'); }, locale: NS,
        }, StrategySettingsPage);
      });
    }
    return { inject: ['slots', 'locale', 'remote'], apply: apply };
  },
});
