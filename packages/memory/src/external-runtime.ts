/** Shared serialized reconciliation of external providers with config and per-operation credentials. */
import type { ResolvedMemoryConfig } from './contracts.ts';
import type { ExternalInferenceMonitorLike } from './external-inference.ts';
import type { ExternalProviderCostSink, SiliconFlowProviderDependencies } from './external-request.ts';

/** Minimal host credentials seam (`ctx.credentials`); only non-secret facts and per-operation resolution are used. */
export interface HostCredentialService {
  resolve?(ref: string): Promise<{ readonly value?: unknown } | undefined>;
  describe?(ref: string): Promise<{ readonly configured?: unknown } | undefined>;
}

export interface ExternalProviderRuntimeOptions<TProvider> {
  readonly getConfig: () => ResolvedMemoryConfig;
  readonly getCredentials: () => HostCredentialService | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly fetch?: ((input: string, init: RequestInit) => Promise<Response>) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly monitor?: ExternalInferenceMonitorLike | undefined;
  readonly onCost?: ExternalProviderCostSink | undefined;
  readonly credentialRef: string;
  readonly isEnabled: (config: ResolvedMemoryConfig) => boolean;
  readonly createProvider: (deps: SiliconFlowProviderDependencies) => TProvider;
  readonly setProvider: (provider: TProvider | undefined) => Promise<unknown>;
}

/**
 * Serializes provider reconciliation, checks credential availability via describe() (never the secret),
 * constructs the protocol provider, and keeps refresh() non-throwing for Host listeners.
 */
export class ExternalProviderRuntime<TProvider> {
  private readonly options: ExternalProviderRuntimeOptions<TProvider>;
  private pending: Promise<void> = Promise.resolve();
  private active = false;
  private disposed = false;

  constructor(options: ExternalProviderRuntimeOptions<TProvider>) {
    this.options = options;
  }

  /** Reconcile the registered provider with the current config and credential availability. */
  refresh(): Promise<void> {
    const run = this.pending.then(() => this.apply(), () => this.apply());
    this.pending = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Wait for all refreshes started so far (including event-triggered ones). */
  idle(): Promise<void> {
    return this.pending;
  }

  dispose(): void {
    this.disposed = true;
  }

  private async apply(): Promise<void> {
    if (this.disposed) return;
    const config = this.options.getConfig();
    if (!this.options.isEnabled(config)) {
      await this.deactivate();
      return;
    }
    let available = false;
    try {
      available = await this.credentialAvailable();
    } catch {
      available = false;
    }
    if (this.disposed) return;
    if (!available) {
      await this.deactivate();
      return;
    }
    const provider = this.options.createProvider({
      getConfig: this.options.getConfig,
      resolveCredential: (ref) => this.resolveCredential(ref),
      ...(this.options.fetch === undefined ? {} : { fetch: this.options.fetch }),
      ...(this.options.sleep === undefined ? {} : { sleep: this.options.sleep }),
      ...(this.options.monitor === undefined ? {} : { monitor: this.options.monitor }),
      ...(this.options.onCost === undefined ? {} : { onCost: this.options.onCost }),
    });
    try {
      await this.options.setProvider(provider);
      this.active = true;
    } catch {
      this.active = false;
    }
  }

  private async deactivate(): Promise<void> {
    if (!this.active) return;
    this.active = false;
    try {
      await this.options.setProvider(undefined);
    } catch { /* provider withdrawal is best effort */ }
  }

  private async credentialAvailable(): Promise<boolean> {
    const ref = this.options.credentialRef;
    const service = this.options.getCredentials();
    if (service !== undefined) {
      if (typeof service.describe !== 'function') return false;
      const info = await service.describe(ref);
      return info !== null && typeof info === 'object' && info.configured === true;
    }
    const env = this.options.env ?? process.env;
    const value = env[ref];
    return typeof value === 'string' && value.trim().length > 0;
  }

  private async resolveCredential(ref: string): Promise<string | undefined> {
    const service = this.options.getCredentials();
    if (service !== undefined) {
      if (typeof service.resolve !== 'function') return undefined;
      const resolved = await service.resolve(ref);
      if (resolved === null || typeof resolved !== 'object') return undefined;
      const value: unknown = resolved.value;
      return typeof value === 'string' && value.length > 0 ? value : undefined;
    }
    const env = this.options.env ?? process.env;
    const value = env[ref];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  }
}
