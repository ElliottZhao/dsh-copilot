# THROWAWAY PROTOTYPE — SQLite multimodal memory store (2026-12-22)

> **PROTOTYPE ONLY — NOT PRODUCTION CODE.** This directory exists to answer one feasibility question and may be deleted at any time. The scratch database is named `PROTOTYPE-WIPE-ME.sqlite` and is recreated on every run.

## Question

Can **one SQLite file** on the actual DSH Electron runtime hold the relational ledger, FTS5 full-text search, `sqlite-vec` vectors and graph edges/recursive-CTE queries, with working WAL mode, transaction rollback, cascading deletes and reopen, without a separate graph database or external service?

## How to run

```sh
cd packages/memory/prototype/sqlite-multimodal
npm install
node PROTOTYPE-sqlite-multimodal.mjs
# actual DSH Electron/Node runtime (from this directory; env vars present in DSH shells):
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" PROTOTYPE-sqlite-multimodal.mjs
```

The script prints the observable state after each step and exits non-zero if any check fails. No framework, no test runner, no server, no production files.

## Verdict (2026-12-22)

**YES on this run — the single-file SQLite combination works on all three runtimes tested.**

| Runtime | Result |
|---|---|
| DSH Electron 44.11.5 / Node 24.22.3 (N-API 10), SQLite 3.54.1 | 7/7 checks passed |
| Official Node 22.18.0 (N-API 10), SQLite 3.50.2 | 7/7 checks passed (node:sqlite emits ExperimentalWarning) |
| System Node 26.14.0, SQLite 3.54.1 | 7/7 checks passed |

`sqlite-vec@0.1.9` loaded the Windows x64 `vec0.dll` (289,280 bytes) in all three. One file carried relational tables, an FTS5 virtual table, a `vec0` virtual table, and indexed graph edges; `PRAGMA journal_mode=wal` was active. Committed WAL data survived close + reopen with sqlite-vec reloaded. A transaction rollback removed the relational, FTS5 and `vec0` rows together. A delete across commitments/FTS5/vectors removed all three representations, and recursive CTE reached a depth-3 issue while a cycle was blocked by the path guard.

## Findings that affect real implementation

1. **`node:sqlite` + `vec0` primary-key parameters must be BigInt.** `stmt.run(1, embedding)` failed with `Only integers are allows for primary key values on ...`; `stmt.run(1n, embedding)` succeeded. The prototype uses `BigInt(...)` for all `vec0.rowid` binds. Do not assume JS `number` works for `vec0` integer keys.
2. **One file, one transaction is feasible** in this limited test: FTS5 and `vec0` DML participated in `BEGIN`/`ROLLBACK` as expected. Still verify larger transactions, savepoints, crash recovery and concurrent readers/writers before production.
3. **WAL artifacts disappeared on close** in this run (SQLite checkpointed/removed `-wal`/`-shm` at close). Persistence was verified by reopening the single `.sqlite` file; do not interpret missing `-wal` as non-WAL mode.
4. **FTS5 test used ASCII tokens (`pnpm`, `rollback`, `tests`)** embedded in bilingual rows. Chinese tokenization/segmentation was not validated; choose and test an FTS strategy (e.g. trigram or a tokenizer policy) for Chinese queries before locking search quality.
5. This proves **mechanics only**: 3 evidence rows, 3 commitments, 5 edges, 8-dimensional synthetic vectors. It says nothing yet about 1024-d BGE-m3 embeddings, recall quality, latency, index build time, large corpus behavior, multi-process writers, Windows file locking/hot-reload, or `better-sqlite3` fallback. `better-sqlite3` was not needed for the Node 24/22.18 gate.

## Files

- `PROTOTYPE-sqlite-multimodal.mjs` — the entire runnable experiment; prints all state.
- `package.json` / `package-lock.json` / `node_modules/` — only `sqlite-vec@0.1.9` + Windows platform package (`vec0.dll`), ignored by git via `.gitignore`.
- `PROTOTYPE-WIPE-ME.sqlite` — scratch artifact (safe to delete; recreated by the next run).

## Decision already updated

`docs/adr/0002-sqlite-single-file-memory-store.md` records the verdict that the single-file SQLite route passed the Q33 prototype gate on the tested runtimes. Scale, concurrency, real embeddings, Chinese FTS, DSH plugin packaging/skill provider/credentials page remain separate gates.
