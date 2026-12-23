# Frozen memory legacy fixtures

These SQLite ledgers and expected JSON files were generated once from the pre-migration TypeScript
implementation at the fixed review point (`e67fd9c`), before that implementation was deleted by the
Spec #67 / #73 switch. They are committed inputs for the Rust parity tests and are never regenerated
from TypeScript in this repository.

The old `generate-legacy-fixtures.mjs` and `generate-retrieval-golden.mjs` scripts were removed because
they imported deleted `packages/memory/src/*` modules and could not run on this branch. The files are
now frozen golden data: a future refresh needs an explicit historical checkout of the pre-migration
implementation and a new, reviewed generator, not a silently broken script.

Consumers: `crates/dsh-copilot-memory-core/tests/engine.rs` (v9/v10 migration and legacy recall),
`retrieval.rs` (retrieval corpus golden). Do not edit the frozen data by hand.
