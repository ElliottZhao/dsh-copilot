/** Host-owned offline harness adapter: fixtures are host-side data, so their caller identities are issued by the host adapter. */
import { hostIssuedCaller } from '../../dist/caller.js';

export function brandFixtureCallers(value) {
  if (Array.isArray(value)) return value.map(brandFixtureCallers);
  if (value === null || typeof value !== 'object') return value;
  const out = {};
  for (const [key, entry] of Object.entries(value)) out[key] = brandFixtureCallers(entry);
  return typeof out.userId === 'string' ? hostIssuedCaller(out) : out;
}
