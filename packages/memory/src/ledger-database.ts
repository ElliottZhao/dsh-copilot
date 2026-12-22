/** Module-private access to a ledger's SQLite handle for internal index/collaborator modules only. */
import type { SqliteDatabase } from './sqlite-backend.ts';
import type { MemoryLedger } from './ledger.ts';

const ledgerDatabases = new WeakMap<MemoryLedger, SqliteDatabase>();

/** Called exactly once by the MemoryLedger constructor. Not re-exported from the package entry. */
export function registerLedgerDatabase(ledger: MemoryLedger, database: SqliteDatabase): void {
  ledgerDatabases.set(ledger, database);
}

/** Internal modules (and the confined test-support/eval probes) obtain the raw handle here. */
export function getLedgerDatabase(ledger: MemoryLedger): SqliteDatabase {
  const database = ledgerDatabases.get(ledger);
  if (database === undefined) throw new Error('memory ledger database is unavailable');
  return database;
}
