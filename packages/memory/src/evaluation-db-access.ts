/** Internal WeakMap bridge giving cohesive evaluation stores the wrapped ledger database without public surface. */
import type { SqliteDatabase } from './sqlite-backend.ts';

const databases = new WeakMap<object, SqliteDatabase>();
export function registerEvaluationDatabase(ledger: object, database: SqliteDatabase): void {
  databases.set(ledger, database);
}
export function getEvaluationDatabase(ledger: object): SqliteDatabase {
  const database = databases.get(ledger);
  if (database === undefined) throw new Error('evaluation database accessor unavailable');
  return database;
}
