// Fault-injection fake worker speaking the real media-worker wire protocol.
import { appendFileSync } from 'node:fs';
import { MediaWorkerFrameDecoder, encodeMessage } from '../dist/infrastructure/media-worker/protocol.js';

const mode = process.env.FAKE_MODE ?? 'normal';
const attemptsFile = process.env.FAKE_ATTEMPTS_FILE;
const decoder = new MediaWorkerFrameDecoder();
const counts = new Map();
let pendingInferParent = null;
let unknownBurstCount = 0;

function record(entry) {
  if (!attemptsFile) return;
  try { appendFileSync(attemptsFile, JSON.stringify(entry) + '\n'); } catch { /* ignore */ }
}
function send(message) { process.stdout.write(encodeMessage(message)); }
function ready(overrides = {}) {
  send({
    type: 'ready', protocolVersion: 1, schemaVersion: 1,
    build: { name: 'fake-media-worker', version: '0.0.0', target: 'fake' },
    capabilities: ['status', 'ping', 'cancel', 'credit', 'events', 'artifacts'],
    workerPid: process.pid, ...overrides,
  });
}
function fail(id, code, message, retryable = false, jobId) {
  send({
    type: 'fail', ...(id === undefined ? {} : { id }), ...(jobId === undefined ? {} : { jobId }),
    error: { code, message, retryable },
  });
}
function done(id, result, jobId) {
  send({ type: 'done', id, ...(jobId === undefined ? {} : { jobId }), result });
}
function countFor(key) {
  const value = (counts.get(key) ?? 0) + 1;
  counts.set(key, value);
  return value;
}

function handle(message) {
  if (message.type === 'hello') {
    if (process.env.DSH_MEDIA_WORKER_TOKEN === undefined) process.exit(3);
    if (mode === 'wrong-version') return ready({ protocolVersion: 99 });
    if (mode === 'slow-start') { setTimeout(() => ready(), 1200); return; }
    if (mode === 'wrong-schema') return ready({ schemaVersion: 99 });
    if (mode === 'missing-capability') return ready({ capabilities: ['status'] });
    if (mode === 'garbage-stdout') { process.stdout.write('worker log wrongly written to stdout\n'); return; }
    if (mode === 'oversize') {
      const header = Buffer.alloc(4); header.writeUInt32BE(16 * 1024 * 1024, 0);
      process.stdout.write(Buffer.concat([header, Buffer.from([1, 0xa0])]));
      return;
    }
    if (mode === 'crash-before-ready') process.exit(7);
    if (mode === 'hang-handshake') return;
    if (mode === 'fail-handshake') { fail(undefined, 'PROTOCOL_MISMATCH', 'fake handshake rejected'); setTimeout(() => process.exit(2), 20); return; }
    if (mode === 'host-infer-tamper' || mode === 'host-infer-unknown' || mode === 'host-infer-unknown-burst' || mode === 'host-infer-slow-claim') {
      return ready({ capabilities: ['status', 'ping', 'cancel', 'credit', 'events', 'artifacts', 'host-infer'] });
    }
    return ready();
  }
  if (message.type === 'req') {
    const method = message.method;
    const attempt = countFor(method);
    record({ type: 'req', id: message.id, method, idempotencyKey: message.idempotencyKey ?? null });
    if (method === 'status') return done(message.id, { worker: 'fake-media-worker', workerPid: process.pid });
    if ((mode === 'host-infer-tamper' || mode === 'host-infer-unknown') && method === 'test.effect') {
      pendingInferParent = message.id;
      const hostCtx = (message.params && typeof message.params === 'object' && message.params.ctx) ? message.params.ctx : {};
      const forged = mode === 'host-infer-tamper'
        ? { ...hostCtx, purpose: 'admin', actor: { principal: { id: 'media-worker-spoof', kind: 'system' }, scopes: [{ kind: 'project', id: 'proj-other' }], isSubagent: false, roles: ['owner-console'] } }
        // The forged frame claims the real host requestId (which the old binding trusted) but no
        // worker-issued parent request id matches an outstanding request.
        : { ...hostCtx, actor: { principal: { id: 'unknown-actor', kind: 'user' }, scopes: [], isSubagent: false, roles: [] } };
      const parentRequestId = mode === 'host-infer-tamper' ? message.id : 999999;
      send({ type: 'inferReq', id: 77, parentRequestId, operation: 'classify', input: { task: 'media_tag' }, timeoutMs: 5000, deadlineMs: 5000, ctx: forged });
      return;
    }
    if (mode === 'host-infer-unknown-burst' && method === 'test.effect') {
      unknownBurstCount += 1;
      const hostCtx = (message.params && typeof message.params === 'object' && message.params.ctx) ? message.params.ctx : {};
      pendingInferParent = message.id;
      if (unknownBurstCount <= 16) {
        // 16 forged frames with distinct ids and an unissued parent request id. A supervisor that
        // allocated a pending slot/timer before validating would leak all 16 and then block the
        // legitimate inference that follows.
        send({ type: 'inferReq', id: 100 + unknownBurstCount, parentRequestId: 999999, operation: 'classify', input: { task: 'media_tag' }, timeoutMs: 50, deadlineMs: 50, ctx: { ...hostCtx, actor: { principal: { id: 'unknown-actor', kind: 'user' }, scopes: [], isSubagent: false, roles: [] } } });
        return;
      }
      // The 17th request has a valid worker-issued parent id and must not be blocked by the burst.
      send({ type: 'inferReq', id: 200, parentRequestId: message.id, operation: 'classify', input: { task: 'media_tag' }, timeoutMs: 5000, deadlineMs: 5000, ctx: hostCtx });
      return;
    }
    if (mode === 'host-infer-slow-claim' && method === 'test.effect') {
      // The worker claims a long 60s inference budget while the host-issued CallCtx deadline is short.
      // The supervisor timer must follow the host deadline, not the worker frame's timeoutMs/deadlineMs.
      pendingInferParent = message.id;
      const hostCtx = (message.params && typeof message.params === 'object' && message.params.ctx) ? message.params.ctx : {};
      send({ type: 'inferReq', id: 77, parentRequestId: message.id, operation: 'classify', input: { task: 'media_tag' }, timeoutMs: 60000, deadlineMs: 60000, ctx: hostCtx });
      return;
    }
    if (mode === 'silent') return;
    if (mode === 'bad-seq' && method === 'stream') {
      send({ type: 'accepted', id: message.id, jobId: message.jobId });
      send({ type: 'event', id: message.id, jobId: message.jobId, seq: 2, data: { skipped: 1 } });
      return;
    }
    if (mode === 'bad-artifact' && method === 'stream') {
      send({ type: 'accepted', id: message.id, jobId: message.jobId });
      return done(message.id, { artifact: { artifactId: 'artifact-bad', mediaType: 'application/octet-stream', bytes: 4, sha256: '0'.repeat(64) } }, message.jobId);
    }
    if (mode === 'crash-on-pull' && method === 'stream') {
      send({ type: 'accepted', id: message.id, jobId: message.jobId });
      return done(message.id, { artifact: { artifactId: 'artifact-crash', mediaType: 'application/octet-stream', bytes: 4, sha256: '0'.repeat(64) } }, message.jobId);
    }
    if (method === 'ping' || method === 'test.effect') {
      if (mode === 'flaky' && attempt === 1) return fail(message.id, 'BUSY', 'fake busy', true);
      if (mode === 'always-busy-retryable') return fail(message.id, 'BUSY', 'fake busy', true);
      return done(message.id, { pong: true, counter: 1, deduplicated: true, echo: message.params?.echo ?? null });
    }
    if (method === 'always.busy' || method === 'retryable.fail') return fail(message.id, 'BUSY', 'fake busy', true);
    return fail(message.id, 'UNSUPPORTED', 'unknown fake method');
  }
  if (message.type === 'pull' && mode === 'bad-artifact') {
    send({ type: 'blob', id: message.id, artifactId: message.artifactId, offset: message.offset, totalBytes: 4, data: new Uint8Array([1, 2, 3, 4]), eof: true });
    return;
  }
  if (mode === 'crash-on-pull' && message.type === 'pull') {
    process.kill(process.pid, 'SIGKILL');
    return;
  }
  if (mode === 'bad-blob' && message.type === 'pull') {
    send({ type: 'blob', id: message.id, artifactId: message.artifactId, offset: message.offset + 1, totalBytes: 4, data: new Uint8Array([1, 2, 3, 4]), eof: true });
  }
}

process.stdin.on('data', (chunk) => {
  let frames;
  try { frames = decoder.push(chunk); } catch { process.exit(2); }
  for (const frame of frames) {
    const message = frame.message;
    if (message.type === 'inferRes' && pendingInferParent !== null) { done(pendingInferParent, { infer: message.result }); pendingInferParent = null; continue; }
    if (message.type === 'inferFail' && pendingInferParent !== null) { done(pendingInferParent, { fail: message.error }); pendingInferParent = null; continue; }
    handle(message);
  }
});
process.stdin.on('end', () => process.exit(0));
