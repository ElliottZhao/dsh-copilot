import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DomainError } from 'dsh-copilot-contracts';
import { MediaWorkerSupervisor, defaultMediaWorkerBinaryPath, methodPolicy } from '../dist/infrastructure/media-worker/index.js';
import { RustMediaAdministration } from '../dist/adapters/rust-media-administration.js';

const manifestPath = fileURLToPath(new URL('../model-manifest.json', import.meta.url));
const goldenPath = fileURLToPath(new URL('../../../crates/dsh-copilot-media-worker/tests/media-admin-methods-v1.json', import.meta.url));
const actor = { principal: { id: 'owner', kind: 'owner' }, scopes: [{ kind: 'session', id: 'session-1' }], isSubagent: false, roles: ['media-admin'] };
function adminCtx(requestId) { return { actor, purpose: 'admin', requestId }; }

test('RustMediaAdministration drives worker-owned runtime and maintenance methods and maps failures', async () => {
  assert.ok(existsSync(defaultMediaWorkerBinaryPath()), 'test runner builds the real worker binary first');
  const dir = mkdtempSync(join(tmpdir(), 'dsh-rust-media-admin-'));
  const worker = new MediaWorkerSupervisor({ idleTimeoutMs: 0, stopGraceMs: 120, env: { DSH_MEDIA_DB_PATH: join(dir, 'media.sqlite'), DSH_MEDIA_MODEL_MANIFEST: manifestPath } });
  const admin = new RustMediaAdministration(worker);
  try {
    const status = await admin.runtime({ action: 'status' }, adminCtx('node-admin-1'));
    assert.equal(status.selectedTier, 'light');
    assert.equal(status.ready, true);
    assert.deepEqual(status.installedArtifacts, []);
    assert.equal(JSON.stringify(status).includes(dir), false, 'status must not leak worker paths');
    const switched = await admin.runtime({ action: 'select-tier', tierId: 'balanced' }, adminCtx('node-admin-2'));
    assert.equal(switched.selectedTier, 'balanced');
    await assert.rejects(admin.runtime({ action: 'select-tier', tierId: 'nope' }, adminCtx('node-admin-3')), (error) => error instanceof DomainError && error.code === 'MEDIA_INVALID_INPUT');
    await assert.rejects(admin.runtime({ action: 'download', artifactId: 'whisper-turbo-q5_0' }, adminCtx('node-admin-4')), (error) => error instanceof DomainError && error.code === 'MEDIA_CONFIRMATION_REQUIRED');
    await assert.rejects(admin.runtime({ action: 'status' }, { ...adminCtx('node-admin-5'), deadline: '2000-01-01T00:00:00.000Z' }), (error) => error instanceof DomainError && error.code === 'MEDIA_TIMEOUT');
    const migration = await admin.maintain({ action: 'migration-status' }, adminCtx('node-admin-6'));
    assert.equal(migration.ok, true);
    assert.equal(migration.report.schemaVersion, 7);
    const maintenance = await admin.maintain({ action: 'run-maintenance' }, adminCtx('node-admin-7'));
    assert.equal(maintenance.status, 'completed');
    const audit = await admin.maintain({ action: 'list-cleanup-audit' }, adminCtx('node-admin-8'));
    assert.ok(audit.audit.some((entry) => entry.trigger === 'maintenance'));
    await assert.rejects(admin.index({ mediaId: 'm', index: 'search', action: 'status' }, adminCtx('node-admin-9')), (error) => error instanceof DomainError && error.code === 'MEDIA_NOT_IMPLEMENTED');
  } finally { await worker.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('media admin method golden matches worker method policy on both ends', () => {
  const golden = JSON.parse(readFileSync(goldenPath, 'utf8'));
  assert.equal(golden.protocolVersion, 1);
  assert.equal(golden.schemaVersion, 1);
  assert.equal(golden.mediaContractVersion, 1);
  for (const entry of golden.methods) {
    const policy = methodPolicy(entry.name);
    assert.equal(policy.idempotent, entry.idempotent, entry.name + ' idempotent policy');
    assert.equal(policy.requiresIdempotencyKey, entry.requiresIdempotencyKey, entry.name + ' key policy');
  }
});
