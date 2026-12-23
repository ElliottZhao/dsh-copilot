import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { DomainError } from 'dsh-copilot-contracts';
import * as corePlugin from '../dist/core-plugin.js';

const actor = {
  principal: { id: 'owner', kind: 'owner' },
  scopes: [{ kind: 'user', id: 'owner' }, { kind: 'project', id: 'proj-core' }, { kind: 'session', id: 'sess-core' }],
  isSubagent: false,
  roles: ['owner'],
};
function ctx(requestId) { return { actor, purpose: 'tool', requestId }; }
function mutableClock(iso) { let value = iso; return { now: () => value, monotonicNowMs: () => 0, set(next) { value = next; } }; }
function sequentialIds() { let next = 0; return { next(prefix) { next += 1; return `${prefix}_${next}`; } }; }

async function mountCore({ databasePath, clock, ids }) {
  const ctx = new Context();
  const plugin = {
    name: 'test-memory-core-host',
    apply: (pluginCtx) => corePlugin.apply(pluginCtx, { databasePath, busyTimeoutMs: 300, readers: 2 }, { clock, ids }),
  };
  const fiber = ctx.plugin(plugin, {});
  await fiber;
  return { ctx, fiber, module: ctx.get(corePlugin.MEMORY_CORE_SERVICE) };
}

test('Cordis wiring provides the napi MemoryModule, runs ingest->remember->recall, and closes on dispose', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-core-plugin-'));
  const databasePath = join(dir, 'memory.sqlite');
  const clock = mutableClock('2026-12-23T10:00:02.000Z');
  const mounted = await mountCore({ databasePath, clock, ids: sequentialIds() });
  assert.equal(corePlugin.name, 'dsh-copilot-memory-core');
  assert.ok(mounted.module instanceof corePlugin.NapiMemoryModule, 'ctx.copilotMemoryModule is the native module adapter');

  const ingested = await mounted.module.ingest({
    action: 'envelope',
    envelope: {
      sourceKind: 'session_log', sourceId: 'session-core:turn:1', sourceLocator: 'session://session-core/events/1',
      scope: { kind: 'project', id: 'proj-core' },
      blocks: [{ ordinal: 0, content: 'Cordis adapter invokes the real napi memory core.', locator: 'message:1' }],
    },
  }, ctx('plugin-ingest'));
  assert.equal(ingested.reused, false);
  const remembered = await mounted.module.remember({
    action: 'candidate',
    input: { content: 'Cordis adapter invokes the real napi memory core.', kind: 'fact', scope: { kind: 'project', id: 'proj-core' }, evidenceRefs: [ingested.evidenceIds[0]] },
  }, ctx('plugin-remember'));
  assert.equal(remembered.accepted, true);
  assert.deepEqual(remembered.record.evidenceIds, [remembered.record.evidenceIds[0], ...ingested.evidenceIds]);
  assert.notEqual(remembered.record.evidenceIds[0], ingested.evidenceIds[0], 'the model-submitted claim has its own primary evidence');
  const recalled = await mounted.module.recall({ query: 'napi memory core', scopes: [{ kind: 'project', id: 'proj-core' }] }, ctx('plugin-recall'));
  assert.equal(recalled.total, 1);
  assert.equal(recalled.items[0].id, remembered.record.id);
  assert.deepEqual(recalled.items[0].evidenceIds, remembered.record.evidenceIds);

  const module = mounted.module;
  await mounted.fiber.dispose();
  assert.equal(mounted.ctx.get(corePlugin.MEMORY_CORE_SERVICE), undefined, 'service is removed on dispose');
  await assert.rejects(module.recall({ query: 'napi memory core' }, ctx('after-dispose')), (error) => {
    assert.ok(error instanceof DomainError);
    assert.equal(error.code, 'MEMORY_LEDGER_UNAVAILABLE');
    assert.equal(error.retryable, false);
    return true;
  });

  // Remounting immediately proves dispose released the exclusive native ledger lock and service name.
  const remounted = await mountCore({ databasePath, clock, ids: sequentialIds() });
  const afterRemount = await remounted.module.recall({ query: 'napi memory core' }, ctx('plugin-recall-remount'));
  assert.equal(afterRemount.total, 1);
  await remounted.fiber.dispose();
  rmSync(dir, { recursive: true, force: true });
});
