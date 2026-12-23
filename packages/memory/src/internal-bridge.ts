/** Internal test-support bridge to the private ledger held by MemoryService. Not exported from the package contract. */
import type { MemoryLedger } from './ledger.ts';

const serviceLedgers = new WeakMap<object, MemoryLedger | undefined>();

export function registerMemoryServiceLedger(service: object, ledger: MemoryLedger | undefined): void {
  serviceLedgers.set(service, ledger);
}

export function getMemoryServiceLedger(service: object): MemoryLedger | undefined {
  let raw: object = service;
  try { const original: unknown = Reflect.get(service, Symbol.for('cordis.original')); if (typeof original === 'object' && original !== null) raw = original; } catch { /* direct service instance */ }
  return serviceLedgers.get(raw);
}
