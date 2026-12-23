import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { MemoryLedger } from '../dist/ledger.js';
import { MemoryService } from '../dist/service.js';
import { resolveMemoryConfig } from '../dist/contracts.js';
import { runMemoryOpsCli } from '../dist/ops-cli.js';
import { grantMemoryHostWorkerAuthority } from '../dist/host-authority.js';
import { cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv, admitProvisional, hostCaller } from '../test-support/harness.mjs';

const T0 = '2026-03-01T00:00:00.000Z';
const DAY = 86_400_000;
const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'proj-1', taskId: 'task-1', cwd: '/tmp/demo' });
const otherCaller = hostCaller({ userId: 'other', sessionId: 's2', projectId: 'proj-other', taskId: 'task-other', cwd: '/tmp/other' });
const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(HERE, '..', 'cli.mjs');

function manualClock(startIso) {
  let current = Date.parse(startIso);
  return { now() { return new Date(current); }, advance(ms) { current += ms; } };
}
async function withService(fn, config = {}, clock = manualClock(T0)) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-t16-ops-'));
  const file = join(dir, 'memory.sqlite');
  const ledger = new MemoryLedger(file);
  const service = new MemoryService(ledger, resolveMemoryConfig(config), { clock: clock.now });
  grantMemoryHostWorkerAuthority(service);
  try { return await fn({ service, clock, ledger, file, dir }); }
  finally { try { ledger.close(); } catch {} try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {} }
}
let seq = 0;
async function seedRecord(service, who = caller, claim = null) {
  seq += 1;
  const text = claim ?? ('Ops claim fixture ' + seq);
  const env = await service.ingestEnvelope({ schemaVersion: 1, sourceKind: 'local_file', sourceId: 't16-ops-src-' + seq, sourceLocator: '/t16/ops-' + seq + '.md', sourceTrust: 'host_verified', scope: 'task', chunks: [{ content: 'Ops evidence fixture ' + seq, locator: '/t16/ops-' + seq + '.md#L1', language: 'en' }] }, who);
  assert.equal(env.ok, true, JSON.stringify(env));
  const evidenceId = env.envelope.evidenceIds[0];
  const admitted = await admitProvisional(service, {
    claim: text, memoryType: 'fact', recordKind: 'commitment', scope: 'task',
    context: { taskGoal: 'Operate memory', situation: 'During ops test', trigger: 'Evidence arrives', beforeState: 'Old state', action: 'Mutate', outcome: 'Done' },
    evidenceRefs: [{ evidenceId, locator: env.envelope.blocks[0].locator, relation: 'supports', independenceKey: 't16:ops:' + seq }],
    confidenceInterval: { low: 0.5, high: 0.9, n: 1, method: 'test' }, actor: 'agent', explicitKeep: true, evidenceTier: 'provisional',
  }, who);
  assert.equal(admitted.ok, true, JSON.stringify(admitted)); assert.equal(admitted.accepted, true, JSON.stringify(admitted));
  return { record: admitted.record, evidenceId, envelope: env.envelope };
}

test('T16/CAP-17 AC-CAP-17-N1 pages Markdown export is derived, cited, versioned and caller-scoped', async () => {
  await withService(async ({ service }) => {
    const { record, evidenceId } = await seedRecord(service, caller, 'A durable claim behind the page');
    const page = service.createPage({ name: 'release-checklist', question: 'How do we release?', scope: 'task', content: 'Run the release checklist and cite the durable claim.', citations: [{ memoryId: record.logicalId, versionId: record.versionId }] }, caller);
    assert.ok(page.id);
    const markdown = service.exportPagesMarkdown(caller, { scope: 'task' });
    assert.match(markdown, /^# Memory pages \(derived mental models\)/u);
    assert.match(markdown, /Derived views only; not active facts/u);
    assert.match(markdown, /^## release-checklist/mu);
    assert.match(markdown, /Run the release checklist/u);
    assert.ok(markdown.includes('[' + record.logicalId + '@' + record.versionId + ']'), 'markdown keeps evidence/version citations');
    assert.match(markdown, /_version 1; asOf .*; stale false/u);
    assert.equal(service.exportPageMarkdown(page.id, caller).includes('Run the release checklist'), true);
    assert.equal(service.exportPageMarkdown(page.id, otherCaller), undefined);
    const otherMarkdown = service.exportPagesMarkdown(otherCaller);
    assert.equal(otherMarkdown.includes('release-checklist'), false, 'pages export is caller-scoped');
    assert.equal(otherMarkdown.includes('Run the release checklist'), false);
    // editing creates a revision and retains the old version in page history; export reflects the latest revision.
    const edited = service.editPage(page.id, { content: 'Edited release checklist.', note: 'owner edit' }, caller);
    assert.equal(edited.version, 2);
    const afterEdit = service.exportPageMarkdown(page.id, caller);
    assert.ok(afterEdit.includes('Edited release checklist.')); assert.match(afterEdit, /_version 2;/u);
    assert.ok(service.getPage(page.id, caller), 'page remains a derived, read-only view contract');
    assert.equal(service.getMemoryRecord(record.logicalId, caller) !== undefined, true);
  });
});

test('T16/CAP-17 AC-CAP-17-N2 metrics, webhooks and Viewer expose content-free ops data and Viewer is read-only caller-scoped', async () => {
  await withService(async ({ service }) => {
    const { record } = await seedRecord(service, caller, 'CONFIDENTIAL_CLAIM_TEXT_ALPHA');
    const other = await seedRecord(service, otherCaller, 'OTHER_CALLER_CLAIM_BETA');
    const page = service.createPage({ name: 'ops-page', scope: 'task', content: 'PAGE_CONTENT_PRIVATE', citations: [{ memoryId: record.logicalId, versionId: record.versionId }] }, caller);
    const metrics = service.getMemoryMetrics();
    assert.equal(metrics.contentFree, true);
    assert.equal(metrics.policyVersion, 'memory-metrics/v1');
    assert.equal(metrics.ready, true); assert.equal(metrics.schemaVersion, 10);
    assert.ok(metrics.counts.records >= 2); assert.ok(metrics.counts.pages >= 1);
    assert.equal(typeof metrics.storage.journalMode, 'string'); assert.equal(metrics.storage.secureDelete, true);
    const metricsJson = JSON.stringify(metrics);
    for (const marker of ['CONFIDENTIAL_CLAIM_TEXT_ALPHA', 'OTHER_CALLER_CLAIM_BETA', 'PAGE_CONTENT_PRIVATE', 'Ops evidence fixture']) assert.equal(metricsJson.includes(marker), false, 'metrics must be content-free: ' + marker);
    // webhook registration rejects credentials/query/fragment URLs and unknown event types.
    assert.throws(() => service.registerMemoryWebhook({ url: 'ftp://hooks.example.test/x' }, caller), (error) => error.code === 'MEMORY_INVALID_INPUT');
    assert.throws(() => service.registerMemoryWebhook({ url: 'https://user:pass@hooks.example.test/x' }, caller), (error) => error.code === 'MEMORY_INVALID_INPUT');
    assert.throws(() => service.registerMemoryWebhook({ url: 'https://hooks.example.test/x?token=abc' }, caller), (error) => error.code === 'MEMORY_INVALID_INPUT');
    assert.throws(() => service.registerMemoryWebhook({ url: 'https://hooks.example.test/x', events: ['memory.unknown'] }, caller), (error) => error.code === 'MEMORY_INVALID_INPUT');
    const webhook = service.registerMemoryWebhook({ url: 'https://hooks.example.test/memory', events: ['memory.space.member_granted', 'memory.record.copied'] }, caller);
    assert.equal(webhook.active, true); assert.deepEqual(webhook.events, ['memory.space.member_granted', 'memory.record.copied']);
    assert.equal(service.listMemoryWebhooks(caller).length, 1);
    assert.equal(service.listMemoryWebhooks(otherCaller).length, 0, 'a caller cannot enumerate another user webhooks');
    assert.equal(service.removeMemoryWebhook(webhook.id, otherCaller), false, 'a caller cannot remove another user webhook');
    assert.equal(service.listMemoryWebhooks(caller).length, 1);
    // an event whose caller-supplied data contains claim/excerpt text is reduced to whitelisted ids/counts only.
    const received = [];
    service.setMemoryWebhookSink({ deliver(request) { received.push(request); return { ok: true, statusCode: 204 }; } });
    assert.equal(service.emitMemoryWebhookEvent('memory.unknown', {}), 0);
    const queued = service.emitMemoryWebhookEvent('memory.record.copied', { spaceId: 'space-1', logicalId: record.logicalId, claim: 'CONFIDENTIAL_CLAIM_TEXT_ALPHA', excerpt: 'SECRET_EXCERPT', content: 'SECRET_CONTENT', url: 'https://evil.example.test/' });
    assert.equal(queued, 1);
    const deliveryReport = await service.deliverMemoryWebhooks();
    assert.deepEqual({ delivered: deliveryReport.delivered, failed: deliveryReport.failed, attempted: deliveryReport.attempted }, { delivered: 1, failed: 0, attempted: 1 });
    assert.equal(received.length, 1);
    assert.equal(received[0].eventType, 'memory.record.copied');
    assert.equal(received[0].payload.data.logicalId, record.logicalId);
    for (const forbidden of ['claim', 'excerpt', 'content', 'url']) assert.equal(forbidden in received[0].payload.data, false, 'webhook payload leaks field ' + forbidden);
    const payloadJson = JSON.stringify(received[0].payload);
    for (const marker of ['CONFIDENTIAL_CLAIM_TEXT_ALPHA', 'SECRET_EXCERPT', 'SECRET_CONTENT', 'evil.example.test']) assert.equal(payloadJson.includes(marker), false, 'webhook payload leaks content: ' + marker);
    const delivery = service.listMemoryWebhookDeliveries()[0];
    assert.equal(delivery.status, 'delivered'); assert.equal(delivery.attempts, 1); assert.equal(delivery.lastStatusCode, 204);
    assert.equal(JSON.stringify(delivery).includes('CONFIDENTIAL_CLAIM_TEXT_ALPHA'), false);
    // Viewer: read-only, caller-scoped projection with no control actions.
    const viewer = await service.getMemoryViewer(caller, { scope: 'task', limit: 20 });
    assert.equal(viewer.readOnly, true); assert.equal(viewer.authorization, 'caller-scoped');
    assert.deepEqual(viewer.availableActions, ['view_detail', 'view_evidence']);
    assert.ok(viewer.records.some((entry) => entry.logicalId === record.logicalId));
    assert.equal(JSON.stringify(viewer.records).includes('OTHER_CALLER_CLAIM_BETA'), false, 'Viewer never widens scope');
    assert.ok(viewer.pages.some((entry) => entry.id === page.id));
    assert.equal(viewer.metrics.contentFree, true);
    const otherViewer = await service.getMemoryViewer(otherCaller, { scope: 'task' });
    assert.ok(otherViewer.records.some((entry) => entry.logicalId === other.record.logicalId));
    assert.equal(viewer.metrics.counts.records, 1, 'Viewer metrics must not include another caller rows');
    assert.equal(otherViewer.metrics.counts.records, 1, 'Viewer metrics are scoped to the caller');
    assert.equal(JSON.stringify(otherViewer).includes('CONFIDENTIAL_CLAIM_TEXT_ALPHA'), false);
    assert.equal(JSON.stringify(otherViewer).includes('PAGE_CONTENT_PRIVATE'), false);
    assert.equal(JSON.stringify(viewer).includes('OTHER_CALLER_CLAIM_BETA'), false);
    assert.equal(service.removeMemoryWebhook(webhook.id, caller), true);
    assert.equal(service.listMemoryWebhooks(caller).length, 0);
  });
});

test('T16/CAP-17 AC-CAP-17-N3 webhook delivery degrades explicitly without a sink and records failed attempts without losing the queue', async () => {
  await withService(async ({ service }) => {
    const webhook = service.registerMemoryWebhook({ url: 'http://localhost:4319/hooks/memory', events: ['memory.record.copied'] }, caller);
    assert.equal(service.emitMemoryWebhookEvent('memory.record.copied', { logicalId: 'rec-1' }), 1);
    // no host sink: nothing is silently marked delivered; the delivery remains pending and is reported skipped.
    const noSink = await service.deliverMemoryWebhooks();
    assert.deepEqual(noSink, { attempted: 0, delivered: 0, failed: 0, skipped: 1, pending: 1 });
    assert.equal(service.listMemoryWebhookDeliveries({ status: 'pending' }).length, 1);
    const metricsNoSink = service.getMemoryMetrics();
    assert.equal(metricsNoSink.webhooks.pendingDeliveries, 1); assert.equal(metricsNoSink.webhooks.failedDeliveries, 0);
    // sink throws: recorded as failed with errorCode, never as delivered.
    service.setMemoryWebhookSink({ deliver() { throw new Error('network down'); } });
    const thrown = await service.deliverMemoryWebhooks();
    assert.equal(thrown.attempted, 1); assert.equal(thrown.failed, 1); assert.equal(thrown.delivered, 0);
    const failed = service.listMemoryWebhookDeliveries({ status: 'failed' })[0];
    assert.equal(failed.id.length > 0, true); assert.equal(failed.attempts, 1); assert.equal(failed.errorCode, 'delivery_exception'); assert.equal(failed.deliveredAt, null);
    assert.equal(service.getMemoryMetrics().webhooks.failedDeliveries, 1);
    // explicit non-2xx response: failed with status code.
    assert.equal(service.emitMemoryWebhookEvent('memory.record.copied', { logicalId: 'rec-2' }), 1);
    service.setMemoryWebhookSink({ deliver() { return { ok: false, statusCode: 503 }; } });
    const rejected = await service.deliverMemoryWebhooks();
    assert.equal(rejected.failed, 1); assert.equal(rejected.delivered, 0);
    const httpFailed = service.listMemoryWebhookDeliveries({ status: 'failed' }).find((entry) => entry.lastStatusCode === 503);
    assert.ok(httpFailed); assert.equal(httpFailed.deliveredAt, null);
    // explicit success is persisted as delivered.
    assert.equal(service.emitMemoryWebhookEvent('memory.record.copied', { logicalId: 'rec-3' }), 1);
    service.setMemoryWebhookSink({ deliver(request) { assert.equal(request.url, 'http://localhost:4319/hooks/memory'); return { ok: true, statusCode: 200 }; } });
    const ok = await service.deliverMemoryWebhooks();
    assert.equal(ok.delivered, 1); assert.equal(ok.failed, 0); assert.equal(ok.pending, 0);
    const delivered = service.listMemoryWebhookDeliveries({ status: 'delivered' });
    assert.equal(delivered.length, 1); assert.notEqual(delivered[0].deliveredAt, null);
    assert.equal(service.removeMemoryWebhook(webhook.id, caller), true);
    assert.equal(service.emitMemoryWebhookEvent('memory.record.copied', { logicalId: 'rec-4' }), 0);
  });
});

test('T16/CAP-17 AC-CAP-17-N4 metrics reflect inference failures/unknown usage, retention/deletion, and never substitute zero for unknown token totals', async () => {
  const clock = manualClock(T0);
  await withService(async ({ service }) => {
    const { record, evidenceId } = await seedRecord(service, caller, 'Metrics retention claim');
    service.recordInferenceCost({ purpose: 'evaluation', outcome: 'failure', errorCode: 'EVAL_TIMEOUT' });
    const unknownOnly = service.getMemoryMetrics();
    assert.equal(unknownOnly.inference.rows, 1); assert.equal(unknownOnly.inference.totalTokens, null, 'unknown usage is null, not zero');
    assert.equal(unknownOnly.inference.unknownTokenRows, 1); assert.equal(unknownOnly.inference.failedOrSkippedRows, 1);
    service.recordInferenceCost({ purpose: 'reflection', provider: 'p', model: 'm', inputTokens: 3, outputTokens: 4, totalTokens: 7, outcome: 'success' });
    const mixed = service.getMemoryMetrics();
    assert.equal(mixed.inference.rows, 2); assert.equal(mixed.inference.totalTokens, 7); assert.equal(mixed.inference.unknownTokenRows, 1); assert.equal(mixed.inference.failedOrSkippedRows, 1);
    service.recordObservation({ statement: 'Ops observation tied to evidence', evidenceIds: [evidenceId], scope: 'task', taskId: 'task-1' }, caller);
    service.createPage({ name: 'metrics-page', scope: 'task', content: 'Metrics page content', citations: [{ memoryId: record.logicalId, versionId: record.versionId }] }, caller);
    const quality = service.getMemoryQualityOps(caller);
    const withDeps = service.getMemoryMetrics();
    assert.deepEqual(withDeps.jobs, quality.jobs);
    assert.deepEqual(withDeps.calibration, quality.calibration);
    assert.deepEqual(withDeps.promotions, quality.promotions);
    assert.ok(withDeps.counts.observations >= 1); assert.ok(withDeps.counts.pages >= 1);
    assert.ok(Array.isArray(withDeps.warnings));
    clock.advance(31 * DAY);
    await service.runRetention();
    const afterRetention = service.getMemoryMetrics();
    assert.equal(afterRetention.contentFree, true);
    assert.ok(afterRetention.counts.records >= 1, 'retention does not drop record metadata rows');
    assert.equal(JSON.stringify(afterRetention).includes('Metrics retention claim'), false);
    assert.equal(JSON.stringify(afterRetention).includes('Metrics page content'), false);
  }, {}, clock);
});

test('T16/CAP-17 AC-CAP-17-N5 CLI metrics/viewer/pages/webhooks contract works as a subprocess, is content-safe, and webhook subscriptions round-trip export/import', async () => {
  const exported = { value: null };
  await withService(async ({ service, file }) => {
    const { record } = await seedRecord(service, caller, 'CLI_VISIBLE_CLAIM');
    const other = await seedRecord(service, otherCaller, 'CLI_OTHER_CLAIM_MUST_NOT_LEAK');
    service.createPage({ name: 'cli-page', scope: 'task', content: 'CLI_PAGE_MARKDOWN_CONTENT', citations: [{ memoryId: record.logicalId, versionId: record.versionId }] }, caller);
    service.registerMemoryWebhook({ url: 'https://hooks.example.test/cli', events: ['memory.record.forgotten'] }, caller);
    const run = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
    const metricsRun = run(['metrics', '--ledger', file]);
    assert.equal(metricsRun.status, 0, metricsRun.stderr);
    const metrics = JSON.parse(metricsRun.stdout);
    assert.equal(metrics.contentFree, true); assert.equal(metrics.schemaVersion, 10);
    assert.equal(metricsRun.stdout.includes('CLI_VISIBLE_CLAIM'), false); assert.equal(metricsRun.stdout.includes('CLI_OTHER_CLAIM_MUST_NOT_LEAK'), false);
    const viewerRun = run(['viewer', '--ledger', file, '--user', 'owner', '--task', 'task-1', '--scope', 'task']);
    assert.equal(viewerRun.status, 0, viewerRun.stderr);
    const viewer = JSON.parse(viewerRun.stdout);
    assert.equal(viewer.readOnly, true); assert.equal(viewer.authorization, 'caller-scoped');
    assert.ok(viewer.records.some((entry) => entry.logicalId === record.logicalId));
    assert.equal(viewerRun.stdout.includes('CLI_OTHER_CLAIM_MUST_NOT_LEAK'), false, 'CLI viewer stays caller-scoped');
    assert.equal(viewerRun.stdout.includes('CLI_VISIBLE_CLAIM'), true);
    const pagesRun = run(['pages', '--ledger', file, '--user', 'owner', '--task', 'task-1', '--scope', 'task']);
    assert.equal(pagesRun.status, 0, pagesRun.stderr);
    assert.match(pagesRun.stdout, /^# Memory pages \(derived mental models\)/u);
    assert.ok(pagesRun.stdout.includes('CLI_PAGE_MARKDOWN_CONTENT')); assert.ok(pagesRun.stdout.includes(record.logicalId + '@' + record.versionId));
    const otherPagesRun = run(['pages', '--ledger', file, '--user', 'other', '--task', 'task-other', '--scope', 'task']);
    assert.equal(otherPagesRun.status, 0, otherPagesRun.stderr); assert.equal(otherPagesRun.stdout.includes('CLI_PAGE_MARKDOWN_CONTENT'), false);
    const webhooksRun = run(['webhooks', '--ledger', file, '--user', 'owner']);
    assert.equal(webhooksRun.status, 0, webhooksRun.stderr);
    assert.equal(JSON.parse(webhooksRun.stdout).length, 1); assert.equal(webhooksRun.stdout.includes('CLI_VISIBLE_CLAIM'), false);
    const deliveriesRun = run(['webhook-deliveries', '--ledger', file]);
    assert.equal(deliveriesRun.status, 0, deliveriesRun.stderr); assert.deepEqual(JSON.parse(deliveriesRun.stdout), []);
    assert.equal(run(['unknown-command', '--ledger', file]).status, 2);
    assert.equal(run(['metrics']).status, 2);
    const help = run(['help']); assert.equal(help.status, 0); assert.match(help.stdout, /metrics/u);
    // direct dispatcher seam agrees with the subprocess result and surfaces unknown commands without writing stdout.
    const direct = await runMemoryOpsCli('metrics', { service });
    assert.equal(direct.exitCode, 0); assert.equal(direct.stderr, ''); assert.deepEqual(JSON.parse(direct.stdout).counts, metrics.counts);
    const missingCaller = await runMemoryOpsCli('viewer', { service });
    assert.equal(missingCaller.exitCode, 2); assert.equal(missingCaller.stdout, ''); assert.match(missingCaller.stderr, /--user/u);
    exported.value = await service.exportMemories();
    assert.ok(exported.value.memoryWebhooks.some((entry) => entry.url === 'https://hooks.example.test/cli'));
  });
  await withService(async ({ service }) => {
    const imported = await service.importMemories(exported.value);
    assert.equal(imported.ok, true, JSON.stringify(imported.errors ?? imported));
    assert.equal(service.listMemoryWebhooks(caller).length, 1);
    assert.equal(service.listMemoryWebhooks(caller)[0].url, 'https://hooks.example.test/cli');
    const roundTrip = await service.exportMemories();
    assert.deepEqual(roundTrip.memoryWebhooks, exported.value.memoryWebhooks);
  });
});

test('T16/CAP-17 host seam: apply(ctx, config) wires a host-provided content-free memoryWebhookSink and exposes P1 methods through ctx.copilotMemory', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  const received = [];
  const sink = { deliver(request) { received.push(request); return Promise.resolve({ ok: true, statusCode: 200 }); } };
  let mounted;
  try {
    mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials(), extraServices: { memoryWebhookSink: sink } });
    const service = mounted.service;
    grantMemoryHostWorkerAuthority(service);
    const hostCaller = { userId: 'owner', sessionId: 's1', projectId: 'proj-1', taskId: 'task-1', cwd: '/tmp/demo' };
    assert.equal(typeof service.createMemorySpace, 'function'); assert.equal(typeof service.getMemoryMetrics, 'function');
    service.registerMemoryWebhook({ url: 'https://hooks.example.test/host', events: ['memory.space.created'] }, hostCaller);
    const space = service.createMemorySpace({ name: 'HOST_SEAM_SPACE_NAME_MUST_NOT_LEAK', type: 'team' }, hostCaller);
    assert.ok(space.id.length > 0);
    const report = await service.deliverMemoryWebhooks();
    assert.equal(report.delivered, 1); assert.equal(report.failed, 0);
    assert.equal(received.length, 1);
    assert.equal(received[0].eventType, 'memory.space.created');
    assert.equal(received[0].payload.data.spaceId, space.id);
    assert.equal(JSON.stringify(received[0].payload).includes('HOST_SEAM_SPACE_NAME_MUST_NOT_LEAK'), false, 'webhook payload stays content-free');
    assert.equal('HOST_SEAM_SPACE_NAME_MUST_NOT_LEAK' in received[0].payload.data, false);
    const viewer = await service.getMemoryViewer(hostCaller);
    assert.equal(viewer.readOnly, true); assert.ok(viewer.spaces.some((entry) => entry.id === space.id));
    assert.equal(viewer.metrics.contentFree, true);
  } finally { try { await mounted?.dispose(); } finally { restore(); cleanupHome(home); } }
});
