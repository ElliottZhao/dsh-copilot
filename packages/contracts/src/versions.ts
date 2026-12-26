/** Independent wire versions for the shared core and each domain contract. */
export const CORE_CONTRACT_VERSION = 1 as const;
export const MEMORY_CONTRACT_VERSION = 2 as const;
export const MEDIA_CONTRACT_VERSION = 2 as const;

/** All versions are independent: a domain may evolve without silently reinterpreting its sibling. */
export const CONTRACT_VERSIONS = Object.freeze({
  core: CORE_CONTRACT_VERSION,
  memory: MEMORY_CONTRACT_VERSION,
  media: MEDIA_CONTRACT_VERSION,
} as const);

export interface ContractVersions {
  readonly core: number;
  readonly memory: number;
  readonly media: number;
}
