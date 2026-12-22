/** Deterministic fixtures shared by Memory Envelope public-contract and host-seam tests. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger, MemoryService, resolveMemoryConfig } from '../dist/index.js';

export const ENVELOPE_T0 = '2026-05-01T12:00:00.000Z';

/** One real temporary SQLite ledger plus service with injected clock and id generator. */
export function makeEnvelopeService(config = {}, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-envelope-'));
  const ledger = new MemoryLedger(join(dir, 'memory.sqlite'));
  let now = Date.parse(ENVELOPE_T0);
  let nextId = 0;
  const idGenerator = options.idGenerator ?? ((prefix = 'id') => `${prefix}-${++nextId}`);
  const clock = options.clock ?? (() => new Date(now));
  const service = new MemoryService(ledger, resolveMemoryConfig(config), { clock, idGenerator });
  return {
    dir,
    file: join(dir, 'memory.sqlite'),
    ledger,
    service,
    setNow(value) { now = Date.parse(value); },
    advance(ms) { now += ms; },
    dispose() {
      try { ledger.close(); } catch {}
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    },
  };
}

/** Generic normalized envelope input (web_page by default) for explicit ingest contract tests. */
export function envelopeInput(overrides = {}) {
  return {
    schemaVersion: 1,
    sourceKind: 'web_page',
    sourceId: 'page-1',
    sourceLocator: 'https://example.test/article',
    chunks: [{ content: 'Alpha page content', locator: 'https://example.test/article#p1', language: 'en' }],
    ...overrides,
  };
}

const EVENT_BASE_MS = 1_700_000_000_000;

export function event(seq, type, data, extra = {}) {
  return { seq, time: EVENT_BASE_MS + seq * 1_000, type, data, ...extra };
}

export function userMessage(id, text, source = { kind: 'user' }) {
  return { id, role: 'user', content: [{ type: 'text', text }], source };
}

export function assistantMessage(id, blocks, source = { kind: 'model', provider: 'host-provider', model: 'host-model' }) {
  return { id, role: 'assistant', content: blocks, source };
}
