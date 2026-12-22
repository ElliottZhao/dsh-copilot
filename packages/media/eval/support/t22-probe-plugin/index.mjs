export const name = 't22-media-probe';

export function apply(ctx) {
  ctx.inject(['webServer'], (webCtx) => {
    const web = webCtx.get('webServer');
    if (!web || typeof web.register !== 'function') return;
    webCtx.effect(() => web.register({
      kind: 'exact',
      path: '/api/t22-probe',
      handler: async (req, res) => {
        res.setHeader('content-type', 'application/json');
        const url = new URL(req.url, 'http://localhost');
        const op = url.searchParams.get('op');
        try {
          if (op === 'tools') {
            const all = ctx.get('tools').getAll();
            const media = all.filter((tool) => tool.name.startsWith('media_')).map((tool) => ({ name: tool.name, host: tool.host, concurrency: tool.isConcurrencySafe({}) }));
            res.end(JSON.stringify({ ok: true, mediaTools: media, mediaToolCount: media.length, totalToolCount: all.length }));
            return;
          }
          if (op === 'service') {
            const service = ctx.get('copilotMedia');
            res.end(JSON.stringify({ ok: true, present: service !== undefined, status: service && typeof service.getStatus === 'function' ? service.getStatus() : null }));
            return;
          }
          if (op === 'plugins') {
            const manager = ctx.get('pluginManager');
            if (!manager || typeof manager.listPlugins !== 'function') { res.end(JSON.stringify({ ok: true, available: false, plugins: [] })); return; }
            const plugins = await manager.listPlugins();
            res.end(JSON.stringify({ ok: true, available: true, plugins: plugins.map((entry) => ({ rowId: entry.rowId, moduleName: entry.moduleName, entryId: entry.entryId, enabled: entry.enabled, patchId: entry.patchId, readOnlyReason: entry.readOnlyReason, error: entry.error })) }));
            return;
          }
          if (op === 'closeMediaService') {
            const service = ctx.get('copilotMedia');
            if (!service || typeof service.close !== 'function') { res.statusCode = 404; res.end(JSON.stringify({ ok: false, error: 'no-media-service' })); return; }
            await service.close();
            res.end(JSON.stringify({ ok: true, closed: true }));
            return;
          }
          if (op === 'setEnabled') {
            const manager = ctx.get('pluginManager');
            if (!manager || typeof manager.setPluginEnabled !== 'function') { res.statusCode = 404; res.end(JSON.stringify({ ok: false, error: 'plugin-manager-unavailable' })); return; }
            const result = await manager.setPluginEnabled(url.searchParams.get('id'), url.searchParams.get('enabled') === 'true');
            res.end(JSON.stringify({ ok: true, result }, (_key, value) => typeof value === 'bigint' ? String(value) : value));
            return;
          }
          if (op === 'agent') {
            const agents = ctx.get('agents');
            const agent = agents && agents.get(url.searchParams.get('sessionId'));
            res.end(JSON.stringify({ ok: true, live: agent !== undefined, hasSession: agent !== undefined && agent.session !== undefined }));
            return;
          }
          if (op === 'tool') {
            const agents = ctx.get('agents');
            const sessionId = url.searchParams.get('sessionId');
            const agent = agents && agents.get(sessionId);
            if (!agent) { res.statusCode = 404; res.end(JSON.stringify({ ok: false, error: 'no-live-agent' })); return; }
            const name = url.searchParams.get('name');
            const args = JSON.parse(url.searchParams.get('args') || '{}');
            const batch = await ctx.get('tools').execute({
              calls: [{ type: 'tool-call', id: 't19-probe-call', name, arguments: JSON.stringify(args) }],
              signal: new AbortController().signal,
              agent,
            });
            res.end(JSON.stringify({ ok: true, batch }, (_key, value) => typeof value === 'bigint' ? String(value) : value));
            return;
          }
          if (op === 'envcheck') {
            const { existsSync } = await import('node:fs');
            const { join } = await import('node:path');
            const dirs = (process.env.PATH || '').split(';').filter((d) => d.length > 0);
            const hits = dirs.filter((dir) => existsSync(join(dir, 'ffprobe.exe')) || existsSync(join(dir, 'ffmpeg.exe')));
            res.end(JSON.stringify({ ok: true, hasPath: typeof process.env.PATH === 'string', pathLength: dirs.length, ffmpegDirs: hits, pathSample: dirs.slice(0, 8), platform: process.platform, execPath: process.execPath, resourcesPath: process.resourcesPath }));
            return;
          }
          if (op === 'userEvents') {
            const agents = ctx.get('agents');
            const sessionId = url.searchParams.get('sessionId');
            const agent = agents && agents.get(sessionId);
            const session = agent ? agent.session : ctx.get('sessions') && ctx.get('sessions').get(sessionId);
            if (!session || typeof session.readEvents !== 'function') { res.statusCode = 404; res.end(JSON.stringify({ ok: false, error: 'no-session' })); return; }
            const events = await session.readEvents();
            res.end(JSON.stringify({ ok: true, events: events.filter((event) => event.type === 'user/message' || event.type === 'turn/start' || event.type === 'turn/end').map((event) => ({ seq: event.seq, type: event.type, data: event.data })) }, (_key, value) => typeof value === 'bigint' ? String(value) : value));
            return;
          }
          if (op === 'events') {
            const agents = ctx.get('agents');
            const sessionId = url.searchParams.get('sessionId');
            const agent = sessionId ? agents && agents.get(sessionId) : undefined;
            const session = agent ? agent.session : ctx.get('sessions') && ctx.get('sessions').get(sessionId);
            if (!session || typeof session.readEvents !== 'function') { res.statusCode = 404; res.end(JSON.stringify({ ok: false, error: 'no-session' })); return; }
            const events = await session.readEvents();
            res.end(JSON.stringify({ ok: true, eventCount: events.length, types: events.map((event) => ({ seq: event.seq, type: event.type, data: event.type === 'turn/start' ? event.data : undefined })) }));
            return;
          }
          if (op === 'route') {
            const agents = ctx.get('agents');
            const agent = agents && agents.get(url.searchParams.get('sessionId'));
            const session = agent && agent.session;
            if (!session) { res.statusCode = 404; res.end(JSON.stringify({ ok: false, error: 'no-session' })); return; }
            const carriers = {};
            for (const method of ['requestHeader', 'requestContext']) {
              try { const value = typeof session[method] === 'function' ? session[method]() : undefined; if (value && typeof value === 'object') carriers[method] = { config: value.config && typeof value.config === 'object' ? { provider: value.config.provider ?? null, model: value.config.model ?? null } : undefined, provider: value.provider ?? null, model: value.model ?? null }; } catch (error) { carriers[method] = { error: String(error && error.message || error).slice(0, 120) }; }
            }
            const route = [carriers.requestHeader, carriers.requestContext].map((carrier) => carrier && carrier.config && carrier.config.provider && carrier.config.model ? { provider: carrier.config.provider, model: carrier.config.model } : (carrier && carrier.provider && carrier.model ? { provider: carrier.provider, model: carrier.model } : null)).find(Boolean) ?? null;
            let info = null; let infoError = null;
            if (route) {
              try { const llm = ctx.get('llm'); const raw = await llm.resolveModelInfo(route.provider, route.model); info = raw ? { inputModalities: Array.isArray(raw.inputModalities) ? raw.inputModalities : null } : null; } catch (error) { infoError = String(error && error.message || error).slice(0, 160); }
            }
            res.end(JSON.stringify({ ok: true, route, modelInfo: info, infoError, carriers }));
            return;
          }
          if (op === 'inspectService') {
            const service = ctx.get('copilotMedia');
            if (!service) { res.end(JSON.stringify({ ok: false, error: 'no-media-service' })); return; }
            const input = JSON.parse(url.searchParams.get('args') || '{}');
            const capability = url.searchParams.get('capability') || 'unknown';
            try { const value = await service.inspectMedia(input, { imageCapability: capability }); res.end(JSON.stringify({ ok: true, value }, (_key, value) => typeof value === 'bigint' ? String(value) : value)); }
            catch (error) { res.end(JSON.stringify({ ok: false, error: { code: error && error.code ? error.code : 'MEDIA_INTERNAL_ERROR', message: String(error && error.message || error).slice(0, 300) } })); }
            return;
          }
          if (op === 'plans' || op === 'requests') {
            const service = ctx.get('copilotMedia');
            if (!service) { res.end(JSON.stringify({ ok: false, error: 'no-media-service' })); return; }
            const mediaId = url.searchParams.get('mediaId');
            const value = op === 'plans' ? await service.listSamplingPlans(mediaId) : await service.listRequests(mediaId);
            res.end(JSON.stringify({ ok: true, value }, (_key, value) => typeof value === 'bigint' ? String(value) : value));
            return;
          }
          res.statusCode = 400;
          res.end(JSON.stringify({ ok: false, error: 'unknown op' }));
        } catch (error) {
          res.statusCode = 500;
          res.end(JSON.stringify({ ok: false, error: String(error && error.stack || error) }));
        }
      },
    }));
  });
}
