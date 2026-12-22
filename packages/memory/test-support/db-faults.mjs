/** Explicitly confined DB-mechanics/fault-injection seam. Not a behavioral contract; ordinary tests must use MemoryService. */
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

export function ledgerFileForHome(home) {
  return join(home, 'data', 'dsh-copilot-memory', 'memory.sqlite');
}
export function openRawDb(file, options) {
  return options === undefined ? new DatabaseSync(file) : new DatabaseSync(file, options);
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
