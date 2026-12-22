/** Deterministic external-boundary doubles and an offline network guard for the memory evaluation harness. */
import { Context } from '@deepseek-ai/cordis';
import * as memoryPlugin from '../../dist/index.js';

export function createDeterministicIds() {
  const counters = new Map();
  return (prefix = 'id') => {
    const next = (counters.get(prefix) ?? 0) + 1;
    counters.set(prefix, next);
    return `00000000-0000-4000-8000-${String(next).padStart(12, '0')}`;
  };
}

export function createManualClock(startIso) {
  let current = Date.parse(startIso);
  if (!Number.isFinite(current)) throw new Error('manual clock requires an ISO timestamp');
  return {
    startIso,
    now() { return new Date(current); },
    iso() { return new Date(current).toISOString(); },
    set(iso) { current = Date.parse(iso); },
    advance(ms) { current += ms; },
  };
}

export function withEnv(overrides) {
  const previous = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

/** Any accidental network call fails closed and is counted; automatic evaluation must stay offline. */
export async function withOfflineNetworkGuard(work) {
  const originalFetch = globalThis.fetch;
  let blocked = 0;
  globalThis.fetch = async () => {
    blocked += 1;
    throw new Error('offline-eval-network-blocked');
  };
  try {
    return { result: await work(), networkAttempts: blocked };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

export function createFakeTools() {
  const tools = new Map();
  return {
    tools,
    register(tool) {
      if (tools.has(tool.name)) throw new Error(`tool already registered: ${tool.name}`);
      tools.set(tool.name, tool);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        tools.delete(tool.name);
      };
    },
    getAll() { return [...tools.values()]; },
    get(name) { return tools.get(name); },
  };
}

export function createFakeCredentials(configured = false) {
  return {
    async describe() { return { configured, writable: true }; },
    async resolve() { return configured ? 'eval-credential-value' : undefined; },
  };
}

export function createSkillPublisherDouble() {
  const providers = new Map();
  let invalidations = 0;
  let registrations = 0;
  return {
    providers,
    get invalidations() { return invalidations; },
    get registrations() { return registrations; },
    registerProvider(create) {
      registrations += 1;
      const lifecycle = new AbortController();
      const control = {
        signal: lifecycle.signal,
        invalidate: () => { invalidations += 1; },
      };
      const provider = create(control);
      if (!provider || typeof provider.name !== 'string') throw new Error('provider must declare a name');
      if (providers.has(provider.name)) throw new Error(`skill provider already registered: ${provider.name}`);
      providers.set(provider.name, provider);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        providers.delete(provider.name);
        lifecycle.abort(new Error('publisher double disposed'));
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
    async modelCatalog(options = {}) {
      return (await this.list(options))
        .filter((entry) => entry.candidate.invocation.modelInvocable)
        .map((entry) => entry.candidate);
    },
    async modelLoad(name, options = {}) {
      for (const provider of providers.values()) {
        const result = await provider.list(options);
        const candidates = Array.isArray(result) ? result : result.candidates;
        const candidate = candidates.find((entry) => entry.name === name);
        if (candidate === undefined) continue;
        if (!candidate.invocation.modelInvocable) {
          const error = new Error('skill is not available for model invocation');
          error.code = 'SKILL_NOT_MODEL_INVOCABLE';
          throw error;
        }
        return provider.get(candidate, options);
      }
      const error = new Error('skill is unknown or no longer available');
      error.code = 'SKILL_NOT_FOUND';
      throw error;
    },
    async slashLoad(name, options = {}) {
      for (const provider of providers.values()) {
        const result = await provider.list(options);
        const candidates = Array.isArray(result) ? result : result.candidates;
        const candidate = candidates.find((entry) => entry.name === name);
        if (candidate === undefined || !candidate.invocation.userInvocable) continue;
        return provider.get(candidate, options);
      }
      return undefined;
    },
  };
}

export function createFakeHostLlm({ responseText, calls = [] } = {}) {
  return {
    calls,
    stream(options) {
      calls.push({
        provider: options.provider,
        model: options.model,
        maxTokens: options.maxTokens,
        sessionId: options.sessionId,
        purpose: options.purpose,
        messageCount: options.messages.length,
        textLength: options.messages.reduce((total, message) => total + message.content.reduce((sum, block) => sum + block.text.length, 0), 0),
        prompt: options.messages.map((message) => message.content.map((block) => block.text).join('')).join('\n'),
      });
      const text = responseText;
      let index = 0;
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'text-delta', text };
          yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 7, totalTokens: 18 } };
          yield { type: 'finish', reason: { kind: 'stop' } };
          index += 1;
        },
      };
    },
  };
}

export function createFixedEmbeddingProvider({ model = 'eval-embed-v1', dimension = 4, vectorFor, calls = [] } = {}) {
  if (typeof vectorFor !== 'function') throw new Error('fixed embedding double requires vectorFor');
  return {
    model,
    dimension,
    textVersion: 'commitment.content.v1',
    calls,
    embed(texts) {
      calls.push({ count: texts.length });
      return texts.map((text) => vectorFor(text));
    },
  };
}

export function createFixedRerankProvider({ model = 'eval-rerank-v1', mode = 'reverse', calls = [] } = {}) {
  return {
    model,
    calls,
    async rerank(query, candidates, options = {}) {
      const topN = Math.min(options.topN ?? candidates.length, candidates.length);
      calls.push({ candidateCount: candidates.length, topN, queryLength: query.length });
      if (mode === 'hang') {
        return await new Promise(() => {});
      }
      if (mode === 'reverse') {
        const selected = candidates.map((candidate, index) => ({ candidate, index })).slice(0, topN);
        return selected.map(({ candidate, index }) => ({ id: candidate.id, index, score: index + 1 }));
      }
      if (mode === 'identity') {
        return candidates.slice(0, topN).map((candidate, index) => ({ id: candidate.id, index, score: topN - index }));
      }
      return candidates.slice(0, topN).map((candidate, index) => ({ id: candidate.id, index, score: topN - index }));
    },
  };
}

export function createHangingEmbeddingProvider({ model = 'eval-hanging-embed-v1', dimension = 4 } = {}) {
  return {
    model,
    dimension,
    embed() { return new Promise(() => {}); },
  };
}

export { memoryPlugin };

export async function mountEvalMemory({
  config = {},
  home,
  clock,
  idGenerator,
  tools = createFakeTools(),
  skills = createSkillPublisherDouble(),
  credentials = createFakeCredentials(false),
  llm,
  extraServices = {},
} = {}) {
  if (typeof home !== 'string' || home.length === 0) throw new Error('mountEvalMemory requires an isolated home');
  const restoreHome = withEnv({ DSH_HOME: home, SILICONFLOW_API_KEY: undefined });
  const ctx = new Context();
  for (const [key, value] of Object.entries({ tools, skills, credentials, ...(llm === undefined ? {} : { llm }), ...extraServices })) {
    if (value !== undefined) ctx.provide(key, value);
  }
  const runtimeOptions = {
    ...(clock === undefined ? {} : { clock: clock.now }),
    ...(idGenerator === undefined ? {} : { idGenerator }),
  };
  const plugin = {
    name: 'eval-dsh-copilot-memory',
    apply(pluginCtx, pluginConfig) {
      return memoryPlugin.apply(pluginCtx, pluginConfig, runtimeOptions);
    },
  };
  const fiber = ctx.plugin(plugin, config);
  await fiber;
  const service = ctx.get('copilotMemory');
  return {
    ctx,
    fiber,
    service,
    tools,
    skills,
    credentials,
    llm,
    home,
    async dispose() {
      try { await fiber.dispose(); } finally { restoreHome(); }
    },
  };
}
