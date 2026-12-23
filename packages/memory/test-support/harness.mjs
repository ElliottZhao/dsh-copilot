import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context, getTraceable } from '@deepseek-ai/cordis';
import { attachMemoryServiceHostRuntime } from '../dist/host-authority.js';
import * as memoryPlugin from '../dist/index.js';
import { autoAdjudicateNewRecord } from '../dist/conflict-service.js';
import { hostIssuedCaller } from '../dist/caller.js';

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
    /** Model-facing skill catalog consumer (dsh-tool-skill only advertises modelInvocable skills). */
    async modelCatalog(options = {}) {
      return (await this.list(options)).filter((entry) => entry.candidate.invocation.modelInvocable).map((entry) => entry.candidate);
    },
    /** Model-facing `skill` tool: unknown name -> SKILL_NOT_FOUND; user-only -> SKILL_NOT_MODEL_INVOCABLE. */
    async modelLoad(name, options = {}) {
      for (const provider of providers.values()) {
        const result = await provider.list(options);
        const candidates = Array.isArray(result) ? result : result.candidates;
        const candidate = candidates.find((entry) => entry.name === name);
        if (candidate === undefined) continue;
        if (!candidate.invocation.modelInvocable) {
          const error = new Error('skill "' + name + '" is not available for model invocation');
          error.code = 'SKILL_NOT_MODEL_INVOCABLE';
          throw error;
        }
        return provider.get(candidate, options);
      }
      const error = new Error('skill "' + name + '" is unknown or no longer available');
      error.code = 'SKILL_NOT_FOUND';
      throw error;
    },
    /** Explicit user gesture `/<name>`: only requires userInvocable, never modelInvocable. */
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

/** Host-issued caller fixture used by tests that exercise trusted (non-agent) admission paths. */
export function hostCaller(fields) {
  return hostIssuedCaller(fields);
}

/** Explicit test migration for legacy tests that asked admission for a provisional record.
 * It uses only the real public API: candidate admission, then policy-engine verification evidence.
 * Only requests that asked for provisional are migrated; other tiers pass through untouched. */
export async function admitProvisional(service, input, caller, options = {}) {
  if (input === null || typeof input !== 'object' || input.evidenceTier !== 'provisional') return service.admitMemoryRecord(input, caller);
  const { evidenceTier: _requested, ...rest } = input;
  const admitted = await service.admitMemoryRecord(rest, caller);
  if (admitted?.ok !== true || admitted.record === undefined || admitted.record.recordKind === null || options.raw === true) return admitted;
  const promotion = service.recordVerificationEvidence({
    memoryVersionId: admitted.record.versionId,
    kind: 'verification_pass',
    independenceKey: options.independenceKey ?? ('test-admit:' + admitted.record.logicalId),
    coveragePath: options.coveragePath ?? ('tests/admit:' + admitted.record.logicalId),
    hardVerified: true,
    note: 'explicit test helper: candidate admitted, then verified through the public policy path',
  });
  try { autoAdjudicateNewRecord(service, promotion.record, caller); } catch { /* mirrors service admission reconciliation */ }
  return { ...admitted, record: promotion.record, candidate: admitted.candidate };
}
const ownerViews = new WeakMap();
/** Cordis access view carrying a host-authenticated owner invocation for legacy owner-console governance tests. */
export function ownerViewFor(service) {
  const cached = ownerViews.get(service); if (cached !== undefined) return cached;
  const raw = (() => { try { return service[Symbol.for('cordis.original')] ?? service; } catch { return service; } })();
  const hostCtx = raw.ctx;
  const ctx = hostCtx !== undefined && typeof hostCtx.extend === 'function' ? hostCtx : new Context();
  if (ctx !== hostCtx) attachMemoryServiceHostRuntime(raw, ctx);
  const view = getTraceable(ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } }), raw);
  ownerViews.set(service, view); ownerViews.set(raw, view);
  return view;
}

