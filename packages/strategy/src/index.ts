/**
 * dsh-copilot-strategy host plugin: a thin Cordis/DSH adapter over one Rust Strategy Lab worker.
 * Market acquisition, DuckDB persistence, strategy validation, indicators, backtests and iteration
 * live in the Rust worker. This module only wires lifecycle, tool schemas/renders, memory public
 * APIs, error mapping and a fixed-binary supervisor. It never performs business SQL or network fetch.
 */
import type { Context } from '@deepseek-ai/cordis';
import type { MemoryModule, MemoryWorldModule } from 'dsh-copilot-contracts/memory';
import {
  Config, DEFAULT_STRATEGY_CONFIG, STRATEGY_CONTRACT_VERSION, STRATEGY_TOOL_NAMES, StrategyError,
  resolveStrategyConfig, resolveStrategyDataDir, resolveStrategyDatabaseFile,
  type StrategyConfig, type StrategyToolName,
} from './contracts.ts';
import { StrategyWorkerSupervisor, defaultStrategyWorkerBinaryPath } from './infrastructure/strategy-worker/supervisor.ts';
import { StrategyMemoryBridge } from './memory-bridge.ts';
import { StrategyCredentials, type DshCredentialService } from './credentials.ts';
import { createStrategyTools, type ToolDefinitionLike, type StrategyToolExecContext } from './tools.ts';

export {
  Config, DEFAULT_STRATEGY_CONFIG, STRATEGY_CONTRACT_VERSION, STRATEGY_TOOL_NAMES, StrategyError,
  resolveStrategyConfig, resolveStrategyDataDir, resolveStrategyDatabaseFile, StrategyWorkerSupervisor,
  defaultStrategyWorkerBinaryPath, StrategyMemoryBridge, StrategyCredentials, createStrategyTools,
};
export type { StrategyConfig, StrategyToolName, ToolDefinitionLike, StrategyToolExecContext };
export type { DshCredentialResolution, DshCredentialService, StrategyCredentialInfo, StrategyCredentialPort } from './credentials.ts';
export { toStrategyError, strategyErrorFromWorker } from './contracts.ts';
export { STRATEGY_WORKER_PROTOCOL_VERSION, type StrategyWorkerRpc, type StrategyWorkerRequestOptions, type StrategyWorkerSupervisorOptions } from './infrastructure/strategy-worker/supervisor.ts';

export const name = 'dsh-copilot-strategy';

/** Explicit host-only overrides for isolated tests/embedding. No field is model-supplied. */
export interface StrategyRuntimeOptions {
  readonly databasePath?: string;
  readonly workerPath?: string;
  readonly workerEnvironment?: Readonly<Record<string, string>>;
  readonly memory?: (MemoryModule & MemoryWorldModule) | undefined;
}

interface ToolsHost { register(tool: ToolDefinitionLike): () => void }
interface HostLike { get(name: string): unknown; inject?(deps: readonly string[], callback: (child: Context) => void): unknown }

function getMemory(ctx: Context, options: StrategyRuntimeOptions): (MemoryModule & MemoryWorldModule) | undefined {
  if (options.memory !== undefined) return options.memory;
  try { return ctx.get('copilotMemoryModule' as never) as unknown as (MemoryModule & MemoryWorldModule) | undefined; }
  catch { return undefined; }
}

/**
 * Mount one Strategy Lab plugin instance. Constructing the supervisor is lazy: the Rust worker is
 * spawned only on the first tool/service call and is always owned and closed by this Cordis scope.
 */
export async function apply(ctx: Context, config: StrategyConfig = {}, runtimeOptions: StrategyRuntimeOptions = {}): Promise<void> {
  const resolved = resolveStrategyConfig(config);
  const databasePath = runtimeOptions.databasePath ?? resolved.databasePath ?? resolveStrategyDatabaseFile();
  const workerEnvironment: Record<string, string> = { ...(runtimeOptions.workerEnvironment ?? {}) };
  workerEnvironment.DSH_STRATEGY_DB = databasePath;
  const worker = new StrategyWorkerSupervisor({
    binaryPath: runtimeOptions.workerPath ?? defaultStrategyWorkerBinaryPath(),
    env: workerEnvironment,
    startupTimeoutMs: resolved.workerStartupTimeoutMs,
    requestTimeoutMs: resolved.toolTimeoutMs,
  });

  // Cleanup registered first runs last, after all tool injection cleanups have removed callers.
  ctx.effect(() => () => worker.close(), 'dsh-copilot-strategy: worker');
  ctx.effect(() => ctx.provide('copilotStrategyWorker' as never, worker as never), 'dsh-copilot-strategy: worker service');
  const credentials = new StrategyCredentials(() => {
    try { return ctx.get('credentials' as never) as unknown as DshCredentialService | undefined; }
    catch { return undefined; }
  });
  const statusService = {
    status: async (): Promise<unknown> => worker.request('status', {}),
    dataStatus: async (): Promise<unknown> => {
      const result = await worker.request<Record<string, unknown>>('data.status', {});
      const info = await credentials.describe();
      return {
        ...result,
        hithinkCredentialConfigured: info.configured,
        credential: { ref: credentials.credentialRef, configured: info.configured, writable: info.writable, ...(info.source === undefined ? {} : { source: info.source }) },
      };
    },
  };
  ctx.effect(() => ctx.provide('copilotStrategy' as never, statusService as never), 'dsh-copilot-strategy: status service');
  const memory = new StrategyMemoryBridge(() => getMemory(ctx, runtimeOptions), worker, resolved.memoryEnabled);
  const tools = createStrategyTools(worker, { memory, credentials, toolTimeoutMs: () => resolved.toolTimeoutMs });
  const host = ctx as unknown as HostLike;
  if (typeof host.inject === 'function') {
    host.inject(['tools'], (toolsCtx: Context) => {
      const child = toolsCtx as unknown as HostLike;
      const registry = child.get('tools') as ToolsHost | undefined;
      if (registry === undefined || typeof registry.register !== 'function') return;
      toolsCtx.effect(() => {
        const disposers: (() => void)[] = [];
        try {
          for (const tool of tools) disposers.push(registry.register(tool));
        } catch (error) {
          for (const dispose of disposers.reverse()) { try { dispose(); } catch { /* already removed */ } }
          throw error;
        }
        return () => { for (const dispose of disposers.reverse()) { try { dispose(); } catch { /* already removed */ } } };
      }, 'dsh-copilot-strategy: tools');
    });
  }
}
