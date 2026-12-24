/**
 * dsh-copilot-memory Cordis plugin entry after the #73 host switch.
 *
 * The default plugin now owns exactly one napi-rs MemoryCore (Rust SQLite/FTS5/vec0): tools,
 * pre-step recall, session capture, subagent task-experience capture, skill publication and the
 * Settings remote namespace all go through MemoryModule/MemoryAdministration. There is no
 * TypeScript domain implementation, SQLite driver or production fallback path.
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type { Clock, Ids, IdPrefix, CallCtx } from 'dsh-copilot-contracts';
import { NapiMemoryModule, type NapiMemoryModuleOptions } from './adapters/napi-memory-module.ts';
import { NapiMemoryAdministration } from './adapters/memory-admin.ts';
import { HostContextRuntime, resolveHostCwd, type SessionLike } from './adapters/host-context.ts';
import { createMemoryTools, type ToolDefinitionLike } from './adapters/memory-tools.ts';
import { attachMemoryLifecycle } from './adapters/memory-lifecycle.ts';
import { MemoryHostService } from './adapters/memory-host-service.ts';
import { createSkillPublicationGate, type HostSkillPublicationGate } from './adapters/background-host.ts';
import { runMemoryBackgroundJobsPass } from './adapters/model-background.ts';
import { runMemoryEvalJobsPass } from './adapters/eval-scheduler.ts';
import {
  Config, DEFAULT_MEMORY_CONFIG, MEMORY_NOTICE, MAX_MEMORY_CONTENT_CHARS, MemoryError, resolveMemoryConfig,
  type MemoryConfig, type MemoryErrorCode, type ResolvedMemoryConfig,
} from './contracts.ts';

export {
  Config, DEFAULT_MEMORY_CONFIG, MEMORY_NOTICE, MAX_MEMORY_CONTENT_CHARS, MemoryError, resolveMemoryConfig,
};
export type { MemoryConfig, MemoryErrorCode, ResolvedMemoryConfig };
export type * from 'dsh-copilot-contracts/memory';
export * from './contracts.ts';
export { NapiMemoryModule, decodeNativeMemoryError } from './adapters/napi-memory-module.ts';
export type { NapiMemoryModuleOptions } from './adapters/napi-memory-module.ts';
export { NapiMemoryAdministration } from './adapters/memory-admin.ts';
export { MemoryHostService } from './adapters/memory-host-service.ts';
export { HostContextRuntime, resolveProjectId, resolveHostCwd, isSubagentSession } from './adapters/host-context.ts';
export { createMemoryTools } from './adapters/memory-tools.ts';
export { attachMemoryLifecycle } from './adapters/memory-lifecycle.ts';
export { createSkillPublicationGate, runMemoryBackgroundPass } from './adapters/background-host.ts';
export { runMemoryBackgroundJobsPass, runMemoryModelCapturePass } from './adapters/model-background.ts';
export { runMemoryEvalJobsPass } from './adapters/eval-scheduler.ts';
export type { MemoryEvalJobsModule, MemoryEvalJobsPassOptions } from './adapters/eval-scheduler.ts';
export type { MemoryBackgroundJobsModule, MemoryBackgroundJobsPassOptions, MemoryModelCapturePassOptions } from './adapters/model-background.ts';

export const name = 'dsh-copilot-memory';

/** Optional process-local runtime dependencies supplied by deterministic evaluation/tests. */
export interface MemoryRuntimeOptions {
  readonly clock?: Clock;
  readonly ids?: Ids;
  readonly addonPath?: string;
  readonly sqliteVecPath?: string;
  /** Host-owned MemoryModels port. Supplying it enables Rust-driven extraction on durable capture jobs;
   * absent this port the default stays local lexical retrieval only (no invented candidates). */
  readonly models?: NapiMemoryModuleOptions['models'];
  readonly embedding?: NapiMemoryModuleOptions['embedding'];
  readonly rerank?: NapiMemoryModuleOptions['rerank'];
}

function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2));
  return path;
}

/** Resolve the Harness home using the documented dsh-home-paths precedence: DSH_HOME, then ~/.dsh. */
export function resolveDshHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DSH_HOME;
  if (typeof configured === 'string' && configured.trim().length > 0) return resolve(expandHome(configured.trim()));
  return join(homedir(), '.dsh');
}

export function resolveMemoryDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveDshHome(env), 'data', 'dsh-copilot-memory');
}

/** Plugin-owned memory ledger path. Only the Rust core opens this file. */
export function resolveLedgerFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveMemoryDataDir(env), 'memory.sqlite');
}

export function resolveSkillsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveMemoryDataDir(env), 'skills');
}

const defaultClock: Clock = Object.freeze({ now: () => new Date().toISOString(), monotonicNowMs: () => performance.now() });
const defaultIds: Ids = Object.freeze({ next: (prefix: IdPrefix) => prefix + '_' + randomUUID() });

interface HostLogger { warn?(message: string): void }
interface ToolsHost { register(tool: ToolDefinitionLike): () => void; registerProvider?(): unknown }
interface SkillsHost { registerProvider(create: (control: { signal: AbortSignal; invalidate(): void }) => unknown): () => void }
interface InjectHost { inject(deps: readonly string[], callback: (child: Context) => void): unknown }

export async function apply(ctx: Context, config: MemoryConfig = {}, runtimeOptions: MemoryRuntimeOptions = {}): Promise<void> {
  const resolved = resolveMemoryConfig(config);
  const clock = runtimeOptions.clock ?? defaultClock;
  const ids = runtimeOptions.ids ?? defaultIds;
  const databasePath = resolved.databasePath ?? resolveLedgerFile();
  // The host port supplies behavior; these are the non-secret defaults for the vector space and deep
  // rerank bounds that the Rust engine should drive whenever a host actually supplies MemoryModels.
  const embedding = runtimeOptions.embedding ?? (runtimeOptions.models === undefined ? undefined : { model: 'BAAI/bge-m3', dimension: 1024 });
  const rerank = runtimeOptions.rerank ?? (runtimeOptions.models === undefined ? undefined : {});

  let module: NapiMemoryModule;
  try {
    module = await NapiMemoryModule.open({
      databasePath, busyTimeoutMs: resolved.busyTimeoutMs, readers: resolved.readers, clock, ids,
      ...(runtimeOptions.addonPath === undefined ? {} : { addonPath: runtimeOptions.addonPath }),
      ...(runtimeOptions.sqliteVecPath === undefined ? {} : { sqliteVecPath: runtimeOptions.sqliteVecPath }),
      ...(runtimeOptions.models === undefined ? {} : { models: runtimeOptions.models }),
      ...(embedding === undefined ? {} : { embedding }),
      ...(rerank === undefined ? {} : { rerank }),
      neverAsk: resolved.neverAsk,
    });
  } catch (error) {
    const code = (error as { code?: unknown })?.code === 'MEMORY_MIGRATION_FAILED' ? 'MEMORY_MIGRATION_FAILED' : 'MEMORY_LEDGER_UNAVAILABLE';
    const logger = ctx.get('logger' as never) as HostLogger | undefined;
    logger?.warn?.('dsh-copilot-memory: native ledger unavailable (' + code + ')');
    throw new MemoryError(code, 'memory core native ledger is unavailable', { retryable: false, cause: error });
  }

  // Bootstrap the Rust decision runtime gate from the plugin config (owner-console host role):
  // the gate itself stays enforced in Rust; this only forwards the configured values once.
  try {
    const policyActor = { principal: { id: 'owner-console', kind: 'owner-console' as const }, scopes: [{ kind: 'user' as const, id: 'owner' }], isSubagent: false, roles: ['owner-console'] };
    const policyCtx: CallCtx = { actor: policyActor, purpose: 'maintenance', requestId: ids.next('request') };
    await module.decision({ action: 'set-runtime-policy', policy: {
      decisionDisabled: resolved.decisionDisabled, cacheEnabled: resolved.decisionCacheEnabled,
      ...(resolved.decisionModelMaxCallsPerTask > 0 ? { maxCallsPerTask: resolved.decisionModelMaxCallsPerTask } : {}),
      ...(resolved.decisionModelMaxTokensPerTask > 0 ? { maxTokensPerTask: resolved.decisionModelMaxTokensPerTask } : {}),
      externalInferenceAllowed: resolved.externalInferenceAllowed,
    } }, policyCtx);
  } catch { /* best effort: Rust defaults apply when bootstrap cannot be persisted */ }

  // Dispose the native handle last: Cordis runs effects in reverse registration order.
  ctx.effect(() => () => module.close(), 'dsh-copilot-memory: native core');
  ctx.effect(() => ctx.provide('copilotMemoryModule' as never, module as never), 'dsh-copilot-memory: module');

  const runtime = new HostContextRuntime({
    clock, ids,
    cwdResolver: (session: SessionLike) => resolveHostCwd(ctx, session),
  });
  const admin = new NapiMemoryAdministration(module);

  interface PublicationControl {
    gate?: HostSkillPublicationGate | undefined;
    queue: boolean;
    disposed: boolean;
  }
  const publication: PublicationControl = { queue: false, disposed: false };

  const drainPublications = async (): Promise<void> => {
    if (publication.disposed) return;
    const gate = publication.gate;
    if (gate === undefined) { publication.queue = true; return; }
    try {
      const actor = {
        principal: { id: 'owner-console', kind: 'owner-console' as const },
        scopes: [{ kind: 'user' as const, id: 'owner' }],
        isSubagent: false, roles: ['owner-console'],
      };
      const callCtx: CallCtx = { actor, purpose: 'maintenance', requestId: ids.next('request') };
      // The Rust skill governance outbox is the single decision record; the host gate only
      // registers/withdraws the published provider and reports the receipt back to Rust.
      const listed = await module.govern({ action: 'list-skill-outbox', status: 'pending', limit: 20 }, callCtx);
      const data = listed.data;
      const items = data !== null && typeof data === 'object' && Array.isArray((data as { items?: unknown }).items)
        ? (data as { items: readonly Record<string, unknown>[] }).items : [];
      for (const item of items) {
        const outboxId = item.outboxId;
        const action = item.action;
        const payload = item.publication;
        if (typeof outboxId !== 'string' || (action !== 'upsert' && action !== 'withdraw')
          || payload === null || typeof payload !== 'object') continue;
        const receipt = await gate.publish({
          kind: 'memory-skill', action,
          publication: payload as unknown as import('dsh-copilot-contracts/ports').SkillPublication,
        }, callCtx);
        await module.govern({
          action: 'acknowledge-skill-outbox', outboxId, status: receipt.status,
          receipt: { publicationId: receipt.publicationId, status: receipt.status },
        }, callCtx);
      }
    } catch { /* skill publication is fail-open and retried by the drain timer */ }
  };

  const hostService = new MemoryHostService(module, admin, runtime, resolved, () => { void drainPublications(); });
  ctx.effect(() => ctx.provide('copilotMemory' as never, hostService as never), 'dsh-copilot-memory: admin remote service');

  const lifecycle = attachMemoryLifecycle(ctx, module, {
    runtime, config: resolved,
    ...(runtimeOptions.ids === undefined ? {} : { idGenerator: (prefix?: string) => ids.next((prefix ?? 'artifact') as IdPrefix) }),
  });
  ctx.effect(() => () => lifecycle.dispose(), 'dsh-copilot-memory: lifecycle');

  // Rust owns the durable queue, lease fencing, extraction/synthesis validation, idempotent derived
  // writes and retention. This timer only schedules bounded claims: with a host MemoryModels port
  // it also drains capture; without it, consolidate/reflect still run the deterministic local path
  // (honestly marked llm-runtime-unavailable) and pending capture work is never claimed or dropped.
  {
    const state = { disposed: false, busy: false };
    const workerId = 'memory-background-host-' + process.pid + '-' + randomUUID();
    const modelsAvailable = runtimeOptions.models !== undefined;
    const runBackgroundPass = (): void => {
      if (state.disposed || state.busy) return;
      state.busy = true;
      const actor = {
        principal: { id: 'owner-console', kind: 'owner-console' as const },
        scopes: [{ kind: 'user' as const, id: 'owner' }], isSubagent: false, roles: ['owner-console'],
      };
      const workCtx: CallCtx = { actor, purpose: 'maintenance', requestId: ids.next('request') };
      void runMemoryBackgroundJobsPass(module, { workerId, leaseMs: 60_000, maxJobs: 4, modelsAvailable }, workCtx)
        .catch(() => { /* failures stay durable in the Rust queue; the host pass remains fail-open */ })
        .finally(() => { state.busy = false; });
    };
    ctx.effect(() => {
      const first = setTimeout(runBackgroundPass, 250);
      const interval = setInterval(runBackgroundPass, 1_000);
      first.unref?.(); interval.unref?.();
      return () => { state.disposed = true; clearTimeout(first); clearInterval(interval); };
    }, 'dsh-copilot-memory: background job scheduler');
  }

  // Retention sweep is host scheduling only; the Rust core owns all retention rules.
  ctx.effect(() => {
    const actor = { principal: { id: 'owner-console', kind: 'owner-console' as const }, scopes: [{ kind: 'user' as const, id: 'owner' }], isSubagent: false, roles: ['owner-console'] };
    const sweep = (): void => {
      void module.maintain({ action: 'retention' }, { actor, purpose: 'maintenance', requestId: ids.next('request') }).catch(() => {});
      void module.maintain({ action: 'background-retention' }, { actor, purpose: 'maintenance', requestId: ids.next('request') }).catch(() => {});
    };
    const first = setTimeout(sweep, 60_000);
    const interval = setInterval(sweep, 6 * 60 * 60 * 1000);
    first.unref?.();
    interval.unref?.();
    return () => { clearTimeout(first); clearInterval(interval); };
  }, 'dsh-copilot-memory: retention sweep');

  // Eval-job scheduler: Rust owns claim/lease/attempts/backoff/evaluation; this unref'd pass is
  // the automatic trigger (the explicit `run-eval-jobs` request stays available for callers).
  ctx.effect(() => {
    const state = { disposed: false, busy: false };
    const workerId = 'memory-eval-host-' + process.pid + '-' + randomUUID();
    const runPass = (): void => {
      if (state.disposed || state.busy) return;
      state.busy = true;
      const actor = { principal: { id: 'owner-console', kind: 'owner-console' as const }, scopes: [{ kind: 'user' as const, id: 'owner' }], isSubagent: false, roles: ['owner-console'] };
      const workCtx: CallCtx = { actor, purpose: 'maintenance', requestId: ids.next('request') };
      void runMemoryEvalJobsPass(module, { workerId, maxJobs: 4, leaseMs: 30_000 }, workCtx)
        .catch(() => { /* failures stay durable in the Rust eval_jobs queue */ })
        .finally(() => { state.busy = false; });
    };
    const first = setTimeout(runPass, 1_000);
    const interval = setInterval(runPass, 2_000);
    first.unref?.(); interval.unref?.();
    return () => { state.disposed = true; clearTimeout(first); clearInterval(interval); };
  }, 'dsh-copilot-memory: eval job scheduler');

  // Drain the Rust-owned skill publication outbox (host PublicationGate performs registration).
  ctx.effect(() => {
    const interval = setInterval(() => { void drainPublications(); }, 15_000);
    interval.unref?.();
    return () => { publication.disposed = true; clearInterval(interval); publication.gate?.dispose(); publication.gate = undefined; };
  }, 'dsh-copilot-memory: skill outbox drain');

  interface EventHost { on(name: string, listener: (...args: never[]) => unknown): () => boolean }
  const injectHost = ctx as unknown as InjectHost;
  injectHost.inject(['tools'], (toolsCtx) => {
    const tools = toolsCtx.get('tools' as never) as ToolsHost | undefined;
    if (tools === undefined || typeof tools.register !== 'function') return;
    toolsCtx.effect(() => {
      const disposers: (() => void)[] = [];
      try {
        for (const tool of createMemoryTools(module, runtime)) disposers.push(tools.register(tool));
      } catch (error) {
        for (const dispose of disposers.reverse()) { try { dispose(); } catch { /* ignore */ } }
        throw error;
      }
      return () => {
        for (const dispose of disposers.reverse()) { try { dispose(); } catch { /* already gone */ } }
      };
    }, 'dsh-copilot-memory: tools');
  });

  injectHost.inject(['skills'], (skillsCtx) => {
    const skills = skillsCtx.get('skills' as never) as SkillsHost | undefined;
    if (skills === undefined || typeof skills.registerProvider !== 'function') return;
    skillsCtx.effect(() => {
      const gate = createSkillPublicationGate(skills);
      publication.gate = gate;
      publication.queue = false;
      void drainPublications();
      return () => {
        publication.gate = undefined;
        gate.dispose();
      };
    }, 'dsh-copilot-memory: skill publication');
  });
}
