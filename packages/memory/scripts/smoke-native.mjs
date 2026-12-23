/** Real-addon smoke for Node >=22.18 and the DSH Electron Node runtime (ELECTRON_RUN_AS_NODE=1). */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NapiMemoryModule } from '../dist/adapters/napi-memory-module.js';

const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-native-smoke-'));
let nextId = 0;
const actor = {
  principal: { id: 'owner', kind: 'owner' },
  scopes: [{ kind: 'project', id: 'proj-smoke' }],
  isSubagent: false,
  roles: ['owner'],
};
try {
  const module = await NapiMemoryModule.open({
    databasePath: join(dir, 'memory.sqlite'),
    busyTimeoutMs: 300,
    readers: 2,
    clock: { now: () => '2026-12-23T10:00:00.000Z', monotonicNowMs: () => 0 },
    ids: { next: (prefix) => `${prefix}_${++nextId}` },
  });
  const ctx = (requestId) => ({ actor, purpose: 'tool', requestId });
  const ingested = await module.ingest({
    action: 'envelope',
    envelope: {
      sourceKind: 'session_log', sourceId: 'smoke:turn:1', sourceLocator: 'session://smoke/events/1',
      scope: { kind: 'project', id: 'proj-smoke' },
      blocks: [{ ordinal: 0, content: 'Native smoke evidence for recall.', locator: 'message:1' }],
    },
  }, ctx('smoke-ingest'));
  const remembered = await module.remember({
    action: 'candidate',
    input: { content: 'Native smoke evidence for recall.', kind: 'fact', scope: { kind: 'project', id: 'proj-smoke' }, evidenceRefs: ingested.evidenceIds },
  }, ctx('smoke-remember'));
  const recalled = await module.recall({ query: 'native smoke evidence', scopes: [{ kind: 'project', id: 'proj-smoke' }] }, ctx('smoke-recall'));
  await module.close();
  if (!remembered.accepted || recalled.total !== 1 || recalled.items[0].id !== remembered.record.id) {
    throw new Error('native memory core smoke assertion failed');
  }
  console.log(JSON.stringify({ ok: true, node: process.versions.node, electron: process.versions.electron ?? null, napi: process.versions.napi, envelopeId: ingested.envelopeId, recordId: remembered.record.id, recalled: recalled.items.map((item) => ({ id: item.id, evidenceIds: item.evidenceIds })) }));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
