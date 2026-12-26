/** Runtime-describable slice of the contract used by TS/Rust equivalence tests and tooling. */
import {
  CORE_DOMAIN_ERROR_CODES,
  DOMAIN_ERROR_CODES,
  MEDIA_DOMAIN_ERROR_CODES,
  MEMORY_DOMAIN_ERROR_CODES,
  RETRYABLE_DOMAIN_ERROR_CODES,
  isRetryableByDefault,
} from './error.ts';
import { CONTRACT_VERSIONS } from './versions.ts';
import { MEMORY_ADMINISTRATION_METHODS, MEMORY_USE_CASES } from './method-names.ts';

export const DEFAULT_RETRYABLE_ERROR_CODES: ReadonlySet<string> = new Set(RETRYABLE_DOMAIN_ERROR_CODES);
export const CONTRACT_SCHEMA_VERSION = 1 as const;

export interface ContractManifest {
  readonly schemaVersion: 1;
  readonly versions: { readonly core: number; readonly memory: number; readonly media: number };
  readonly methods: {
    readonly MemoryModule: readonly string[];
    readonly MediaModule: readonly string[];
    readonly MemoryAdministration: readonly string[];
    readonly MediaAdministration: readonly string[];
    readonly Reconnaissance: readonly string[];
    /** Host-only Spec #67 follow-up use-case roles (one named deep-module method per domain). */
    readonly MemoryDecisionModule: readonly string[];
    readonly MemoryCreditModule: readonly string[];
    readonly MemoryEvaluationModule: readonly string[];
    readonly MemoryVerificationModule: readonly string[];
    readonly MemoryPromotionModule: readonly string[];
  };
  readonly errorCodes: {
    readonly core: readonly string[];
    readonly memory: readonly string[];
    readonly media: readonly string[];
    readonly retryableByDefault: readonly string[];
  };
}

/** Method names stay in one host-free module so memory.ts/media.ts never import one another. */
export function contractManifest(): ContractManifest {
  return {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    versions: {
      core: CONTRACT_VERSIONS.core,
      memory: CONTRACT_VERSIONS.memory,
      media: CONTRACT_VERSIONS.media,
    },
    methods: {
      MemoryModule: [...MEMORY_USE_CASES],
      MediaModule: ['open', 'overview', 'search', 'read', 'inspect'],
      MemoryAdministration: [...MEMORY_ADMINISTRATION_METHODS],
      MediaAdministration: ['runtime', 'index', 'analyze', 'maintain', 'music', 'inspectDelivery', 'access', 'recon'],
      Reconnaissance: ['ensure', 'snapshot', 'cancel'],
      MemoryDecisionModule: ['decision'],
      MemoryCreditModule: ['credit'],
      MemoryEvaluationModule: ['evaluation'],
      MemoryVerificationModule: ['verification', 'verificationRun'],
      MemoryPromotionModule: ['promotion'],
    },
    errorCodes: {
      core: [...CORE_DOMAIN_ERROR_CODES],
      memory: [...MEMORY_DOMAIN_ERROR_CODES],
      media: [...MEDIA_DOMAIN_ERROR_CODES],
      retryableByDefault: [...RETRYABLE_DOMAIN_ERROR_CODES],
    },
  };
}

export function assertKnownErrorCode(code: string): asserts code is (typeof DOMAIN_ERROR_CODES)[number] {
  if (!(DOMAIN_ERROR_CODES as readonly string[]).includes(code)) throw new Error('unknown domain error code: ' + code);
}

export { isRetryableByDefault };
