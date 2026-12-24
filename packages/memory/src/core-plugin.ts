/** Cordis wiring for the napi-rs memory core. The legacy TypeScript domain implementation and its old plugin are gone; this entry has no fallback path. */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Clock, Ids } from 'dsh-copilot-contracts';
import { NapiMemoryModule, type NapiMemoryModuleOptions } from './adapters/napi-memory-module.ts';

export { NapiMemoryModule, decodeNativeMemoryError } from './adapters/napi-memory-module.ts';
export type { NapiMemoryModuleOptions } from './adapters/napi-memory-module.ts';
export { createSkillPublicationGate, runMemoryBackgroundPass } from './adapters/background-host.ts';
export type { HostSkillPublicationGate, MemoryBackgroundHandler, MemoryBackgroundPassOptions, MemoryBackgroundPassResult } from './adapters/background-host.ts';
export { runMemoryBackgroundJobsPass, runMemoryModelCapturePass } from './adapters/model-background.ts';
export type { MemoryBackgroundJobsModule, MemoryBackgroundJobsPassOptions, MemoryModelCapturePassOptions } from './adapters/model-background.ts';

export const name = 'dsh-copilot-memory-core';

export interface MemoryCoreConfig {
  /** Optional ledger path override. Defaults to the plugin-owned path under DSH_HOME. */
  readonly databasePath?: string;
  readonly busyTimeoutMs?: number;
  readonly readers?: number;
}

export interface MemoryCoreRuntimeOptions {
  readonly clock?: Clock;
  readonly ids?: Ids;
  readonly addonPath?: string;
  readonly sqliteVecPath?: string;
  readonly models?: NapiMemoryModuleOptions['models'];
  readonly embedding?: NapiMemoryModuleOptions['embedding'];
  readonly rerank?: NapiMemoryModuleOptions['rerank'];
}

export const MEMORY_CORE_SERVICE = 'copilotMemoryModule';

function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2));
  return path;
}

/** Same plugin-owned location as the legacy ledger, resolved without importing any legacy domain module. */
export function resolveMemoryCoreLedgerFile(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DSH_HOME;
  const home = typeof configured === 'string' && configured.trim().length > 0
    ? resolve(expandHome(configured.trim()))
    : join(homedir(), '.dsh');
  return join(home, 'data', 'dsh-copilot-memory', 'memory.sqlite');
}

export async function apply(ctx: Context, config: MemoryCoreConfig = {}, runtimeOptions: MemoryCoreRuntimeOptions = {}): Promise<void> {
  const options: NapiMemoryModuleOptions = {
    databasePath: config.databasePath ?? resolveMemoryCoreLedgerFile(),
    ...(config.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: config.busyTimeoutMs }),
    ...(config.readers === undefined ? {} : { readers: config.readers }),
    ...(runtimeOptions.clock === undefined ? {} : { clock: runtimeOptions.clock }),
    ...(runtimeOptions.ids === undefined ? {} : { ids: runtimeOptions.ids }),
    ...(runtimeOptions.addonPath === undefined ? {} : { addonPath: runtimeOptions.addonPath }),
    ...(runtimeOptions.sqliteVecPath === undefined ? {} : { sqliteVecPath: runtimeOptions.sqliteVecPath }),
    ...(runtimeOptions.models === undefined ? {} : { models: runtimeOptions.models }),
    ...(runtimeOptions.embedding === undefined ? {} : { embedding: runtimeOptions.embedding }),
    ...(runtimeOptions.rerank === undefined ? {} : { rerank: runtimeOptions.rerank }),
  };
  const module = await NapiMemoryModule.open(options);
  // Registration order matches the legacy plugin: the ledger handle is disposed last.
  ctx.effect(() => () => module.close(), 'dsh-copilot-memory-core: native handle');
  ctx.effect(() => ctx.provide(MEMORY_CORE_SERVICE, module), 'dsh-copilot-memory-core: module');
}
