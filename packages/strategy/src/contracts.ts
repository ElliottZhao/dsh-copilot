import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import Schema from '@deepseek-ai/schemastery';
import { HarnessError } from '@deepseek-ai/dsh-error';
import type { JsonValue } from 'dsh-copilot-contracts';

export const STRATEGY_CONTRACT_VERSION = 1 as const;
export const DEFAULT_HITHINK_KEY_ENV = 'HITHINK_FINANCE_API_KEY';

export const STRATEGY_TOOL_NAMES = [
  'strategy_data_sync', 'strategy_data_status', 'strategy_design', 'strategy_run',
  'strategy_report', 'strategy_list', 'strategy_analyze', 'strategy_iterate', 'strategy_context',
] as const;
export type StrategyToolName = (typeof STRATEGY_TOOL_NAMES)[number];

export type StrategyErrorCode =
  | 'STRATEGY_INVALID_INPUT'
  | 'STRATEGY_INVALID_STATE'
  | 'STRATEGY_NOT_FOUND'
  | 'STRATEGY_DATA_MISSING'
  | 'STRATEGY_DATA_NOT_READY'
  | 'STRATEGY_AUTH_REQUIRED'
  | 'STRATEGY_NOT_ENTITLED'
  | 'STRATEGY_RATE_LIMITED'
  | 'STRATEGY_DAILY_LIMITED'
  | 'STRATEGY_UPSTREAM_UNAVAILABLE'
  | 'STRATEGY_UPSTREAM_REJECTED'
  | 'STRATEGY_UPSTREAM_CONTRACT'
  | 'STRATEGY_NOT_SUPPORTED'
  | 'STRATEGY_STORAGE_FAILED'
  | 'STRATEGY_WORKER_MISSING'
  | 'STRATEGY_WORKER_CRASHED'
  | 'STRATEGY_WORKER_TIMEOUT'
  | 'STRATEGY_CANCELLED'
  | 'STRATEGY_PROTOCOL_MISMATCH'
  | 'STRATEGY_CONFIGURATION'
  | 'STRATEGY_INTERNAL';

export class StrategyError extends HarnessError {
  readonly retryable: boolean;
  readonly details?: JsonValue;
  constructor(code: string, message: string, options?: ErrorOptions & { readonly retryable?: boolean; readonly details?: JsonValue }) {
    super(message, code, options);
    this.name = 'StrategyError';
    this.retryable = options?.retryable === true;
    if (options?.details !== undefined) this.details = options.details;
  }
}

export interface StrategyConfig {
  readonly databasePath?: string;
  /** Name of the host environment variable holding the Hithink API key. The value never enters configuration. */
  readonly apiKeyEnv?: string;
  readonly toolTimeoutMs?: number;
  readonly workerStartupTimeoutMs?: number;
  readonly memoryEnabled?: boolean;
}

export interface ResolvedStrategyConfig {
  readonly databasePath: string | undefined;
  readonly apiKeyEnv: string;
  readonly toolTimeoutMs: number;
  readonly workerStartupTimeoutMs: number;
  readonly memoryEnabled: boolean;
}

export const DEFAULT_STRATEGY_CONFIG: ResolvedStrategyConfig = {
  databasePath: undefined,
  apiKeyEnv: DEFAULT_HITHINK_KEY_ENV,
  toolTimeoutMs: 180_000,
  workerStartupTimeoutMs: 20_000,
  memoryEnabled: true,
};

function unwrap(value: unknown): unknown {
  if (value !== null && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function') {
    try { return (value as { get(): unknown }).get(); } catch { return undefined; }
  }
  return value;
}

export function resolveStrategyConfig(input: StrategyConfig | undefined): ResolvedStrategyConfig {
  const raw = (unwrap(input) ?? {}) as StrategyConfig;
  const s = (v: unknown): string | undefined => typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
  const n = (v: unknown, fallback: number, min: number, max: number): number => typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.floor(v))) : fallback;
  return {
    databasePath: s(raw.databasePath),
    apiKeyEnv: s(raw.apiKeyEnv) ?? DEFAULT_STRATEGY_CONFIG.apiKeyEnv,
    toolTimeoutMs: n(raw.toolTimeoutMs, DEFAULT_STRATEGY_CONFIG.toolTimeoutMs, 1000, 1_800_000),
    workerStartupTimeoutMs: n(raw.workerStartupTimeoutMs, DEFAULT_STRATEGY_CONFIG.workerStartupTimeoutMs, 1000, 120_000),
    memoryEnabled: typeof raw.memoryEnabled === 'boolean' ? raw.memoryEnabled : DEFAULT_STRATEGY_CONFIG.memoryEnabled,
  };
}

export const Config: Schema<StrategyConfig> = Schema.object({
  databasePath: Schema.string(),
  apiKeyEnv: Schema.string().default(DEFAULT_STRATEGY_CONFIG.apiKeyEnv).volatile(),
  toolTimeoutMs: Schema.number().default(DEFAULT_STRATEGY_CONFIG.toolTimeoutMs).volatile(),
  workerStartupTimeoutMs: Schema.number().default(DEFAULT_STRATEGY_CONFIG.workerStartupTimeoutMs).volatile(),
  memoryEnabled: Schema.boolean().default(DEFAULT_STRATEGY_CONFIG.memoryEnabled).volatile(),
}) as unknown as Schema<StrategyConfig>;

export function resolveDshHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DSH_HOME;
  if (typeof configured === 'string' && configured.trim().length > 0) {
    const value = configured.trim();
    if (value === '~') return homedir();
    if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2));
    return resolve(value);
  }
  return join(homedir(), '.dsh');
}

export function resolveStrategyDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveDshHome(env), 'data', 'dsh-copilot-strategy');
}

export function resolveStrategyDatabaseFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveStrategyDataDir(env), 'strategy.duckdb');
}

export function strategyErrorFromWorker(input: unknown): StrategyError {
  if (input instanceof StrategyError) return input;
  const record = input !== null && typeof input === 'object' ? input as Record<string, unknown> : {};
  const code = typeof record.code === 'string' && record.code.startsWith('STRATEGY_') ? record.code : 'STRATEGY_INTERNAL';
  const message = typeof record.message === 'string' && record.message.length > 0 && record.message.length <= 2000 ? record.message : 'Strategy worker operation failed';
  const retryable = record.retryable === true;
  const details = record.details !== undefined ? record.details as JsonValue : undefined;
  return new StrategyError(code, message, { retryable, ...(details === undefined ? {} : { details }) });
}

export function toStrategyError(error: unknown): StrategyError {
  if (error instanceof StrategyError) return error;
  return new StrategyError('STRATEGY_INTERNAL', 'Strategy Lab operation failed', { retryable: false, cause: error });
}
