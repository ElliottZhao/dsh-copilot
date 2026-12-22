/** Minimal synchronous SQLite adapter: node:sqlite is the primary and only required runtime (Node >=22.18). */
import { createRequire } from 'node:module';

export interface SqliteRunResult {
  readonly changes: number | bigint;
  readonly lastInsertRowid: number | bigint;
}

export interface SqliteStatement {
  run(...params: unknown[]): SqliteRunResult;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

export interface OpenedSqliteDatabase {
  readonly db: SqliteDatabase;
}

type DatabaseConstructor = new (file: string, options?: Readonly<Record<string, unknown>>) => unknown;

function isSqliteDatabase(value: unknown): value is SqliteDatabase {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as { exec?: unknown; prepare?: unknown; close?: unknown };
  return typeof candidate.exec === 'function' && typeof candidate.prepare === 'function' && typeof candidate.close === 'function';
}

/** Open one SQLite database using Node's built-in SQLite. Driver failures propagate as stable codes. */
export function openSqliteDatabase(file: string): OpenedSqliteDatabase {
  const require = createRequire(import.meta.url);
  let loaded: unknown;
  try {
    loaded = require('node:sqlite');
  } catch (error) {
    const wrapped = new Error('node:sqlite is unavailable in this runtime') as Error & { code?: string; cause?: unknown };
    wrapped.code = 'sqlite-backend-unavailable';
    wrapped.cause = error;
    throw wrapped;
  }
  const Constructor = (loaded as { DatabaseSync?: unknown } | null)?.DatabaseSync;
  if (typeof Constructor !== 'function') {
    const wrapped = new Error('node:sqlite did not expose DatabaseSync') as Error & { code?: string };
    wrapped.code = 'sqlite-backend-unavailable';
    throw wrapped;
  }
  const raw: unknown = new (Constructor as DatabaseConstructor)(file);
  if (!isSqliteDatabase(raw)) {
    const wrapped = new Error('node:sqlite did not return a usable database handle') as Error & { code?: string };
    wrapped.code = 'sqlite-driver-invalid';
    throw wrapped;
  }
  return { db: raw };
}
