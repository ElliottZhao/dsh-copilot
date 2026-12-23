/** Host-internal authority seams for owner-console Remote methods and the local webhook worker.
 * Not part of the public package contract: never re-exported from index.ts.
 *
 * Remote authority is derived from the authenticated per-call invocation the DSH gateway places on a
 * call-derived child Context. Cordis rebinds `this.ctx` for tracked services, so installing the
 * tracker below is what lets a Remote method observe THAT call's `invocation`; there is no fallback
 * to allow when the invocation (or its principal) is absent.
 */
import { MemoryError } from './contracts.ts';

const CORDIS_ORIGINAL = Symbol.for('cordis.original');
const CORDIS_TRACKER = Symbol.for('cordis.tracker');
const TRACKER = Object.freeze({ associate: 'copilotMemory', property: 'ctx', noShadow: true });

interface HostRuntime { ctx: object; worker: boolean }
const runtimes = new WeakMap<object, HostRuntime>();
const hostWorkers = new WeakSet<object>();

/** The raw MemoryService behind a Cordis access proxy (or the value itself when called directly). */
export function rawMemoryService(value: object): object {
  try {
    const original: unknown = Reflect.get(value, CORDIS_ORIGINAL);
    return typeof original === 'object' && original !== null ? original : value;
  } catch { return value; }
}

/** Host plugin wiring: make per-call `this.ctx` (and therefore `this.ctx.invocation`) visible. */
export function attachMemoryServiceHostRuntime(service: object, ctx: object): void {
  const raw = rawMemoryService(service);
  const existing = runtimes.get(raw);
  if (existing === undefined) runtimes.set(raw, { ctx, worker: false });
  else existing.ctx = ctx;
  const target = raw as Record<string | symbol, unknown>;
  if (!Object.prototype.hasOwnProperty.call(raw, 'ctx')) {
    Object.defineProperty(raw, 'ctx', { value: ctx, writable: false, enumerable: false, configurable: true });
  }
  Object.defineProperty(raw, CORDIS_TRACKER, { value: TRACKER, writable: false, enumerable: false, configurable: false });
}

/** Host-internal seam for the local operator CLI / host worker. Never a MemoryService method. */
export function grantMemoryHostWorkerAuthority(service: object): void {
  const raw = rawMemoryService(service);
  hostWorkers.add(raw);
}

function invocationOf(service: object): { readonly peer?: { readonly principal?: { readonly kind?: unknown } } } | undefined {
  const raw = rawMemoryService(service);
  if (!runtimes.has(raw)) return undefined;
  // A raw MemoryService call is never a gateway call: only the Cordis access proxy (created by
  // `context.extend({invocation}).get(service)`) can present a per-call context. This defeats
  // in-process reassignment of a raw service's `ctx` field with an owner-shaped object.
  try {
    const original: unknown = Reflect.get(service, CORDIS_ORIGINAL);
    if (service === raw || original !== raw) return undefined;
  } catch { return undefined; }
  let ctx: unknown;
  try { ctx = Reflect.get(service, 'ctx'); } catch { return undefined; }
  if (typeof ctx !== 'object' || ctx === null) return undefined;
  let invocation: unknown;
  try { invocation = Reflect.get(ctx, 'invocation'); } catch { return undefined; }
  if (typeof invocation !== 'object' || invocation === null) return undefined;
  return invocation as { readonly peer?: { readonly principal?: { readonly kind?: unknown } } };
}

/** True only for a host-authenticated owner invocation observed on the current call context. */
export function isMemoryOwnerConsoleCall(service: object): boolean {
  const invocation = invocationOf(service);
  if (invocation === undefined) return false;
  const kind = invocation.peer?.principal?.kind;
  return kind === 'owner';
}

export function requireMemoryOwnerConsole(service: object): void {
  if (!isMemoryOwnerConsoleCall(service)) {
    throw new MemoryError('MEMORY_CONTEXT_UNAVAILABLE', 'owner-console authority requires a host-authenticated owner invocation');
  }
}

export function requireMemoryHostWorker(service: object): void {
  if (hostWorkers.has(rawMemoryService(service)) || isMemoryOwnerConsoleCall(service)) return;
  throw new MemoryError('MEMORY_CONTEXT_UNAVAILABLE', 'webhook delivery is restricted to the host-installed worker seam');
}
