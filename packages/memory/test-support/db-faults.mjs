/** Explicitly confined DB-mechanics/fault-injection seam. Not a behavioral contract; ordinary tests must use MemoryService. */
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { getMemoryServiceLedger } from '../dist/internal-bridge.js';
import { getLedgerDatabase } from '../dist/ledger-database.js';

export function ledgerFileForHome(home) {
  return join(home, 'data', 'dsh-copilot-memory', 'memory.sqlite');
}
export function openRawDb(file, options) {
  return options === undefined ? new DatabaseSync(file) : new DatabaseSync(file, options);
}
/** Test-support bridge to the private ledger held by a mounted MemoryService; not a public service member. */
export function serviceLedger(service) {
  return getMemoryServiceLedger(service);
}
/** Centralizes the remaining low-level SQLite-handle mechanics used only by explicitly scoped fault-injection tests. */
export function rawLedgerDatabase(ledger) {
  return getLedgerDatabase(ledger);
}
export function mutateLedgerHome(home, sql, params = [], busyTimeoutMs = 2000) {
  const db = openRawDb(ledgerFileForHome(home));
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}
