import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import * as memoryPlugin from '../dist/index.js';

export { memoryPlugin };

export function makeTempHome(prefix = 'dsh-memory-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function withEnv(home) {
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  return () => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  };
}

export function makeFakeTools() {
  const tools = new Map();
  return {
    tools,
    register(tool) {
      if (tools.has(tool.name)) throw new Error(`tool "${tool.name}" is already registered`);
      tools.set(tool.name, tool);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        tools.delete(tool.name);
      };
    },
    getAll() {
      return [...tools.values()];
    },
    get(name) {
      return tools.get(name);
    },
  };
}

export function makeFakeSkills() {
  const providers = new Map();
  const invalidations = [];
  return {
    providers,
    invalidations,
    registerProvider(create) {
      const lifecycle = new AbortController();
      const control = {
        signal: lifecycle.signal,
        invalidate: () => { invalidations.push([...providers.keys()]); },
      };
      const provider = create(control);
      if (!provider || typeof provider.name !== 'string') throw new Error('provider must declare a name');
      if (providers.has(provider.name)) throw new Error(`skill provider "${provider.name}" is already registered`);
      providers.set(provider.name, provider);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        providers.delete(provider.name);
        lifecycle.abort(new Error('provider disposed'));
      };
    },
    async list(options = {}) {
      const items = [];
      for (const provider of providers.values()) {
        const result = await provider.list(options);
        const candidates = Array.isArray(result) ? result : result.candidates;
        items.push(...candidates.map((candidate) => ({ provider: provider.name, candidate })));
      }
      return items;
    },
    async get(name, options = {}) {
      for (const provider of providers.values()) {
        const result = await provider.list(options);
        const candidates = Array.isArray(result) ? result : result.candidates;
        const candidate = candidates.find((entry) => entry.name === name);
        if (candidate !== undefined) return provider.get(candidate, options);
      }
      return undefined;
    },
  };
}

export function makeFakeCredentials() {
  return { describe: async () => ({ configured: false, writable: true }) };
}

export async function mountMemory({ config = {}, tools, skills, credentials, extraServices = {} } = {}) {
  const ctx = new Context();
  const provided = [];
  for (const [key, value] of Object.entries({ tools, skills, credentials, ...extraServices })) {
    if (value !== undefined) {
      ctx.provide(key, value);
      provided.push(key);
    }
  }
  const fiber = ctx.plugin(memoryPlugin, config);
  await fiber;
  const service = ctx.get('copilotMemory');
  return {
    ctx,
    fiber,
    service,
    async dispose() {
      await fiber.dispose();
    },
  };
}

export function cleanupHome(home) {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // A failed assertion can skip the plugin's own teardown; the OS cleans the unique temp dir later.
  }
}