# dsh-copilot-contracts

Host-agnostic, versioned domain contracts shared by the TypeScript host adapters and the Rust domain cores of `dsh-copilot`.

- `dsh-copilot-contracts` (root): shared JSON types, versions, Actor/CallCtx, DomainError, ports, manifest helpers.
- `dsh-copilot-contracts/memory`: `MemoryModule`, `MemoryAdministration` and memory DTOs.
- `dsh-copilot-contracts/media`: five-use-case `MediaModule`, `MediaAdministration`, internal `Reconnaissance` and media DTOs.

The language-neutral fixture in [golden/v1.json](golden/v1.json) is checked by both this package's TypeScript tests and `crates/dsh-copilot-contracts` Rust tests. See [Spec #67 domain contract baseline](../../docs/architecture/domain-contracts.md) for ownership, version-bump rules and architecture boundaries; [the legacy method map](../../docs/architecture/service-method-mapping.md) records where every old `MemoryService`/`MediaService` method goes.

No runtime dependencies, no Cordis, no HarnessError, no schemastery and no remote-methods markers belong here.
