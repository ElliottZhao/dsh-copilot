/**
 * Minimal synchronous SQLite adapter. `node:sqlite` is the primary runtime; if it is missing or
 * disabled, the optional `better-sqlite3` native module provides the same small surface
 * (`exec`, `prepare().run/get/all`, `close`, `loadExtension`). Failures to load both are reported
 * as one stable coded error and the plugin degrades to `ledger-unavailable`.
 */
import { createRequire } from 'node:module';
import { safeErrorCode } from './diagnostics.ts';

export type SqliteBackendName = 'node:sqlite' | 'better-sqlite3';

export interface SqliteRunResult {
  readonly changes: number | bigint;
  readonly lastInsertRowid: number | bigint;
}

export interface SqliteStatement {
  run(...params: unknown[]): SqliteRunResult;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  iterate?(...params: unknown[]): IterableIterator<unknown>;
}

export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
  loadExtension?(path: string): unknown;
}

export interface OpenedSqliteDatabase {
  readonly db: SqliteDatabase;
  readonly backend: SqliteBackendName;
}

interface OpenSqliteOptions {
  readonly allowExtension: boolean;
  readonly busyTimeoutMs: number;
}

type DatabaseConstructor = new (file: string, options?: Readonly<Record<string, unknown>>) => unknown;

function codedError(code: string, message: string): Error {
  const error = new Error(message);
  (error as { code?: string }).code = code;
  return error;
}

function isSqliteDatabase(value: unknown): value is SqliteDatabase {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as { exec?: unknown; prepare?: unknown; close?: unknown };
  return typeof candidate.exec === 'function' && typeof candidate.prepare === 'function' && typeof candidate.close === 'function';
}

function moduleConstructor(id: string, pick: (loaded: unknown) => unknown): DatabaseConstructor | undefined {
  const require = createRequire(import.meta.url);
  const loaded: unknown = require(id);
  const picked = pick(loaded);
  return typeof picked === 'function' ? picked as DatabaseConstructor : undefined;
}

/**
 * Open one SQLite database. Only module discovery failure triggers fallback; once a driver is
 * selected, its open/migration errors propagate so corruption, permissions and locking are never
 * masked by silently recreating the file under another engine.
 */
export function openSqliteDatabase(file: string, options: OpenSqliteOptions): OpenedSqliteDatabase {
  let nodeConstructor: DatabaseConstructor | undefined;
  try {
    nodeConstructor = moduleConstructor('node:sqlite', (loaded) => (loaded as { DatabaseSync?: unknown } | null)?.DatabaseSync);
  } catch (error) {
    void safeErrorCode(error, 'node-sqlite-unavailable');
  }
  if (nodeConstructor !== undefined) {
    const raw: unknown = new nodeConstructor(file, { allowExtension: options.allowExtension });
    if (!isSqliteDatabase(raw)) throw codedError('sqlite-driver-invalid', 'node:sqlite did not return a usable database handle');
    return { db: raw, backend: 'node:sqlite' };
  }
  let betterConstructor: DatabaseConstructor | undefined;
  try {
    betterConstructor = moduleConstructor('better-sqlite3', (loaded) => {
      if (typeof loaded === 'function') return loaded;
      const fallback = loaded !== null && typeof loaded === 'object' ? (loaded as { default?: unknown }).default : undefined;
      return fallback;
    });
  } catch (error) {
    void safeErrorCode(error, 'better-sqlite3-unavailable');
  }
  if (betterConstructor !== undefined) {
    const raw: unknown = new betterConstructor(file, { timeout: options.busyTimeoutMs, fileMustExist: false });
    if (!isSqliteDatabase(raw)) throw codedError('sqlite-driver-invalid', 'better-sqlite3 did not return a usable database handle');
    if (typeof raw.loadExtension !== 'function') throw codedError('sqlite-extension-loading-unavailable', 'better-sqlite3 has no extension loader');
    return { db: raw, backend: 'better-sqlite3' };
  }
  throw codedError('sqlite-backend-unavailable', 'no supported SQLite runtime backend is available');
}