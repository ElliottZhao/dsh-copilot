/**
 * Host-only bridge to the DSH credentials service. The API key is never plugin Config and never a
 * model/tool argument: the settings page stores a user-level CredentialRef; each Hithink operation
 * resolves the latest value through the public ctx.credentials seam and passes it to the worker
 * for that one request only. If no credentials service is mounted (one-shot compositions), the
 * documented launch-environment fallback is used.
 */
import { HITHINK_CREDENTIAL_REF, StrategyError } from './contracts.ts';

export interface StrategyCredentialInfo {
  readonly configured: boolean;
  readonly writable: boolean;
  readonly source?: string;
  readonly masked?: string;
}

export interface DshCredentialResolution {
  readonly value: string;
  readonly source?: string;
}

/** Structural subset of @deepseek-ai/dsh-credentials' host service. */
export interface DshCredentialService {
  resolve(ref: string): Promise<DshCredentialResolution | undefined>;
  describe(ref: string): Promise<StrategyCredentialInfo>;
}

export interface StrategyCredentialPort {
  readonly credentialRef: string;
  resolveKey(): Promise<string | undefined>;
  describe(): Promise<StrategyCredentialInfo>;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

export class StrategyCredentials implements StrategyCredentialPort {
  readonly credentialRef = HITHINK_CREDENTIAL_REF;
  private readonly getService: () => DshCredentialService | undefined;
  private readonly fallbackEnv: NodeJS.ProcessEnv;

  constructor(getService: () => DshCredentialService | undefined, fallbackEnv: NodeJS.ProcessEnv = process.env) {
    this.getService = getService;
    this.fallbackEnv = fallbackEnv;
  }

  private environmentInfo(): StrategyCredentialInfo {
    const configured = nonEmpty(this.fallbackEnv[HITHINK_CREDENTIAL_REF]) !== undefined;
    return configured ? { configured: true, writable: false, source: 'environment' } : { configured: false, writable: false };
  }

  async resolveKey(): Promise<string | undefined> {
    const service = this.getService();
    if (service !== undefined && typeof service.resolve === 'function') {
      let resolved: DshCredentialResolution | undefined;
      try { resolved = await service.resolve(HITHINK_CREDENTIAL_REF); }
      catch (error) {
        throw new StrategyError('STRATEGY_CREDENTIAL_UNAVAILABLE', 'Could not read the saved Hithink credential from DSH credentials', { retryable: false, cause: error });
      }
      // A mounted credentials service is authoritative: no silent environment fallback when it has no value.
      return nonEmpty(resolved?.value);
    }
    return nonEmpty(this.fallbackEnv[HITHINK_CREDENTIAL_REF]);
  }

  async describe(): Promise<StrategyCredentialInfo> {
    const service = this.getService();
    if (service !== undefined && typeof service.describe === 'function') {
      try {
        const info = await service.describe(HITHINK_CREDENTIAL_REF);
        return {
          configured: info.configured === true,
          writable: info.writable === true,
          ...(typeof info.source === 'string' && info.source.length > 0 ? { source: info.source } : {}),
          ...(typeof info.masked === 'string' && info.masked.length > 0 ? { masked: info.masked } : {}),
        };
      } catch (error) {
        throw new StrategyError('STRATEGY_CREDENTIAL_UNAVAILABLE', 'Could not describe the DSH credential for Hithink', { retryable: false, cause: error });
      }
    }
    return this.environmentInfo();
  }
}
