/** Deterministic host-wiring helpers for the Rust-worker media plugin. No legacy TS domain service is used. */
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import * as mediaPlugin from '../dist/index.js';

export { mediaPlugin };

export function makeTempDir(prefix = 'dsh-media-test-') { return mkdtempSync(join(tmpdir(), prefix)); }
export function cleanupDir(dir) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* OS cleans unique temp dirs later */ } }
export function withEnv(home) {
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  return () => { if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous; };
}
export function fixturePath(name = 'tiny-2s.mkv') {
  return fileURLToPath(new URL('../../../crates/dsh-copilot-media-worker/tests/fixtures/' + name, import.meta.url));
}
export function copyFixture(directory, name = 'tiny-2s.mkv', targetName = 'fixture-' + name) {
  mkdirSync(directory, { recursive: true });
  const target = join(directory, targetName);
  copyFileSync(fixturePath(name), target);
  return target;
}

export function makeSessionEvents({ text = '', files = [], turn = 1, previousText = null, userId = 'user-turn' } = {}) {
  const events = [];
  let seq = 1;
  if (previousText !== null) {
    events.push({ seq: seq++, type: 'turn/start', data: { turn: 0 } });
    events.push({ seq: seq++, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: previousText }] } });
    events.push({ seq: seq++, type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
  }
  events.push({ seq: seq++, type: 'turn/start', data: { turn } });
  const content = [];
  if (text.length > 0) content.push({ type: 'text', text });
  for (const file of files) content.push({ type: 'file', attachment: file });
  events.push({ seq: seq++, type: 'user/message', data: { role: 'user', id: userId, source: { kind: 'user' }, content } });
  return events;
}

export function makeExec({ sessionId = 'session-1', events, text = '', files = [], previousText = null, cwd = tmpdir(), provider = 'fake-provider', model = 'fake-vision', signal = undefined, readEvents, origin, parentSession, instanceId } = {}) {
  const sessionEvents = events ?? makeSessionEvents({ text, files, previousText });
  const session = {
    id: sessionId,
    // Host-resolved live session instance identity. Tests that model the same live session across
    // turns share it; a resumed instance or fork passes a different `instanceId` / `origin`.
    header: { cwd, instanceId: instanceId ?? `${sessionId}:live`, ...(origin === undefined ? {} : { origin }), ...(parentSession === undefined ? {} : { parentSession }) },
    readEvents: readEvents ?? (async () => sessionEvents.map((event) => structuredClone(event))),
    requestHeader() { return { config: { provider, model } }; },
  };
  return { agent: { id: sessionId, session }, signal: signal ?? new AbortController().signal, session };
}

export function makeFakeTools() {
  const tools = new Map();
  return {
    tools,
    register(tool) {
      if (tools.has(tool.name)) throw new Error('tool "' + tool.name + '" is already registered');
      tools.set(tool.name, tool);
      let disposed = false;
      return () => { if (disposed) return; disposed = true; tools.delete(tool.name); };
    },
    getAll() { return [...tools.values()]; },
    get(name) { return tools.get(name); },
  };
}

export function makeFakeAttachments(pathById = {}) {
  const map = pathById instanceof Map ? pathById : new Map(Object.entries(pathById));
  const images = new Map();
  const calls = [];
  let imageCounter = 0;
  return {
    map, images, calls,
    fileHostPath(ref) { return map.get(ref?.attachmentId); },
    async saveImages(inputs) {
      if (!Array.isArray(inputs)) throw new Error('saveImages requires inputs');
      const refs = [];
      for (const input of inputs) {
        calls.push({ mediaType: input.mediaType, name: input.name, bytes: input.data?.byteLength ?? 0 });
        if (!input || !(input.data instanceof Uint8Array) || input.data.byteLength === 0) throw new Error('image bytes are required');
        if (input.mediaType !== 'image/jpeg' && input.mediaType !== 'image/png') throw new Error('unsupported image media type');
        const ref = { attachmentId: 'img_' + (++imageCounter), mediaType: input.mediaType, bytes: input.data.byteLength, width: 0, height: 0, ...(typeof input.name === 'string' && input.name.length > 0 ? { name: input.name } : {}) };
        images.set(ref.attachmentId, { ref, data: input.data });
        refs.push(ref);
      }
      return refs;
    },
  };
}

export function makeFakeLlm(capabilities = {}) {
  const calls = [];
  return {
    calls,
    async resolveModelInfo(provider, model, signal) {
      calls.push({ provider, model, aborted: signal?.aborted === true });
      const inputModalities = capabilities[model];
      return inputModalities === undefined ? { provider, id: model, name: model } : { provider, id: model, name: model, inputModalities };
    },
  };
}

export async function mountMedia({ config = {}, runtimeOptions = undefined, tools, attachments, llm, dataDir = undefined } = {}) {
  const home = makeTempDir('dsh-media-home-');
  const restore = withEnv(home);
  const ctx = new Context();
  const pluginDataDir = dataDir ?? join(home, 'data', 'dsh-copilot-media');
  for (const [key, value] of Object.entries({ tools, attachments, llm })) if (value !== undefined) ctx.provide(key, value);
  let plugin = mediaPlugin;
  if (runtimeOptions !== undefined || dataDir !== undefined) {
    plugin = {
      name: 'dsh-copilot-media-test-wrapper',
      ...(mediaPlugin.Config === undefined ? {} : { Config: mediaPlugin.Config }),
      apply(pluginCtx, pluginConfig) { return mediaPlugin.apply(pluginCtx, pluginConfig, { dataDir: pluginDataDir, ...(runtimeOptions ?? {}) }); },
    };
  }
  const fiber = ctx.plugin(plugin, config);
  await fiber;
  const service = ctx.get('copilotMedia');
  return {
    ctx, fiber, service, home, dataDir: pluginDataDir,
    async dispose() { await fiber.dispose(); restore(); },
    restore,
    cleanup() { restore(); cleanupDir(home); },
  };
}
