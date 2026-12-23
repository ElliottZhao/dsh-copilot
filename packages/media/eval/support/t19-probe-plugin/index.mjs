export const name = 't19-media-probe';

export function apply(ctx) {
  ctx.inject(['webServer'], (webCtx) => {
    const web = webCtx.get('webServer');
    if (!web || typeof web.register !== 'function') return;
    webCtx.effect(() => web.register({
      kind: 'exact',
      path: '/api/t19-probe',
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
          if (op === 'retention') {
            const service = ctx.get('copilotMedia');
            if (!service) { res.statusCode = 404; res.end(JSON.stringify({ ok: false, error: 'no-media-service' })); return; }
            const action = url.searchParams.get('action') || 'maintenanceStatus';
            try {
              if (action === 'maintenanceStatus') res.end(JSON.stringify({ ok: true, value: service.getMaintenanceStatus() }));
              else if (action === 'migrationStatus') res.end(JSON.stringify({ ok: true, value: service.getMigrationStatus() }));
              else if (action === 'getStatus') res.end(JSON.stringify({ ok: true, value: service.getStatus() }));
              else if (action === 'listAudit') res.end(JSON.stringify({ ok: true, value: await service.listCleanupAudit() }));
              else if (action === 'runMaintenance') res.end(JSON.stringify({ ok: true, value: await service.runMaintenance() }));
              else if (action === 'checkConsistency') res.end(JSON.stringify({ ok: true, value: await service.checkConsistency() }));
              else if (action === 'repairConsistency') res.end(JSON.stringify({ ok: true, value: await service.repairConsistency() }));
              else if (action === 'open') {
                const path = url.searchParams.get('path') || '';
                const authorization = { turnId: 'ticket-27-acceptance', localPaths: [path], attachments: [], cwd: null };
                res.end(JSON.stringify({ ok: true, value: await service.openMedia({ path }, authorization) }));
              } else if (action === 'purge') res.end(JSON.stringify({ ok: true, value: await service.purgeMedia(url.searchParams.get('mediaId') || '') }));
              else if (action === 'getSourceState') res.end(JSON.stringify({ ok: true, value: await service.getSourceState(url.searchParams.get('mediaId') || '') }));
              else if (action === 'refreshSourceState') res.end(JSON.stringify({ ok: true, value: await service.refreshSourceState(url.searchParams.get('mediaId') || '') }));
              else { res.statusCode = 400; res.end(JSON.stringify({ ok: false, error: 'unknown-retention-action' })); }
            } catch (error) { res.statusCode = 200; res.end(JSON.stringify({ ok: false, code: error && error.code ? error.code : 'retention-probe-failed', message: String(error && error.message ? error.message : error).slice(0, 300) })); }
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
          if (op === 'searchIndex') {
            const service = ctx.get('copilotMedia');
            const action = url.searchParams.get('action');
            const mediaId = url.searchParams.get('mediaId') || '';
            if (!service) { res.statusCode = 404; res.end(JSON.stringify({ ok: false, error: 'no-media-service' })); return; }
            try {
              if (action === 'status') res.end(JSON.stringify({ ok: true, value: await service.getSearchIndexStatus(mediaId) }));
              else if (action === 'drop') res.end(JSON.stringify({ ok: true, value: await service.dropSearchIndex(mediaId) }));
              else if (action === 'rebuild') res.end(JSON.stringify({ ok: true, value: await service.rebuildSearchIndex(mediaId) }));
              else { res.statusCode = 400; res.end(JSON.stringify({ ok: false, error: 'unknown-search-index-action' })); }
            } catch (error) { res.statusCode = 200; res.end(JSON.stringify({ ok: false, code: error && error.code ? error.code : 'search-index-probe-failed', message: String(error && error.message ? error.message : error).slice(0, 200) })); }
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
          if (op === 't28') {
            const service = ctx.get('copilotMedia');
            if (!service) { res.statusCode = 404; res.end(JSON.stringify({ ok: false, error: 'no-media-service' })); return; }
            const action = url.searchParams.get('action') || '';
            const path = url.searchParams.get('path') || '';
            const mediaId = url.searchParams.get('mediaId') || '';
            try {
              if (action === 'openUnauthorized' || action === 'openTraversal') {
                try {
                  const value = await service.openMedia({ path }, { turnId: 't28-acceptance', localPaths: [], attachments: [], cwd: null });
                  res.end(JSON.stringify({ ok: true, opened: value && value.ok === true }));
                } catch (error) {
                  res.end(JSON.stringify({ ok: false, code: error && error.code ? error.code : 'unknown', messageHasPath: String(error && error.message ? error.message : '').includes(path) }));
                }
                return;
              }
              if (action === 'openAuthorized') {
                const value = await service.openMedia({ path }, { turnId: 't28-acceptance', localPaths: [path], attachments: [], cwd: null });
                const serialized = JSON.stringify(value);
                res.end(JSON.stringify({ ok: true, value: { mediaId: value.mediaId, ok: value.ok, streamCount: value.streams.length, jsonHasPath: serialized.includes(path), noticeUntrusted: /untrusted media data/i.test(String(value.notice)), counts: service.getStatus().counts } }));
                return;
              }
              if (action === 'invalid') {
                const attempts = [
                  ['overviewLimit', () => service.getMediaOverview({ mediaId, limit: 21 })],
                  ['readLimit', () => service.readMedia({ mediaId, limit: 51 })],
                  ['readMaxChars', () => service.readMedia({ mediaId, maxChars: 99 })],
                  ['readOutOfRange', () => service.readMedia({ mediaId, startMs: 0, endMs: 999999 })],
                  ['queryTooLong', () => service.searchMedia({ mediaId, query: 'x'.repeat(501) })],
                  ['inspectFps', () => service.inspectMedia({ mediaId, startMs: 0, endMs: 600, modalities: ['frames'], fps: 31 })],
                ];
                const out = [];
                for (const [name, call] of attempts) { try { await call(); out.push({ name, code: 'NO_ERROR' }); } catch (error) { out.push({ name, code: error && error.code ? error.code : 'unknown' }); } }
                res.end(JSON.stringify({ ok: true, value: out, counts: service.getStatus().counts }));
                return;
              }
              if (action === 'notConfigured') {
                const value = await service.readMedia({ mediaId, startMs: 0, endMs: 600, modalities: ['speech'] });
                res.end(JSON.stringify({ ok: true, value: { status: value.analysis.status, noteMatch: /speech analyzer is configured/i.test(String(value.analysis.note)), items: value.items.length, speechFeature: service.getStatus().features.speech } }));
                return;
              }
              if (action === 'busy') {
                const { DatabaseSync } = await import('node:sqlite');
                const dbPath = process.env.DSH_HOME + '/data/dsh-copilot-media/media.sqlite';
                const db = new DatabaseSync(dbPath);
                db.exec('BEGIN IMMEDIATE');
                try {
                  await service.openMedia({ path }, { turnId: 't28-busy', localPaths: [path], attachments: [], cwd: null });
                  res.end(JSON.stringify({ ok: true, code: 'NO_ERROR' }));
                } catch (error) {
                  res.end(JSON.stringify({ ok: false, code: error && error.code ? error.code : 'unknown', retryable: error && error.retryable === true, counts: service.getStatus().counts }));
                } finally { try { db.exec('ROLLBACK'); } catch { /* ignore */ } try { db.close(); } catch { /* ignore */ } }
                return;
              }
              if (action === 'inspectReal') {
                const value = await service.inspectMedia({ mediaId, startMs: 0, endMs: 1000, modalities: ['frames'] }, { imageCapability: 'supported' });
                const frame0 = value.frames && value.frames[0];
                res.end(JSON.stringify({ ok: true, value: { ok: value.ok, status: value.status, frames: value.frames ? value.frames.length : 0, frame0: frame0 ? { evidenceId: frame0.evidenceId, atMs: frame0.atMs, width: frame0.width, height: frame0.height, bytes: frame0.bytes } : null, coverageUnknown: value.coverageUnknown } }));
                return;
              }
              if (action === 'counts') { res.end(JSON.stringify({ ok: true, counts: service.getStatus().counts })); return; }
              res.statusCode = 400; res.end(JSON.stringify({ ok: false, error: 'unknown-t28-action' }));
            } catch (error) { res.statusCode = 200; res.end(JSON.stringify({ ok: false, code: error && error.code ? error.code : 't28-probe-failed', message: String(error && error.message ? error.message : error).slice(0, 300) })); }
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
