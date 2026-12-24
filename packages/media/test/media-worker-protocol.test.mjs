import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MediaWorkerFrameDecoder, decodeMessage, encodeMessage, encodeRawFrame, protocolMismatch, FLAG_CONTROL, FLAG_DATA, MEDIA_WORKER_MAX_FRAME_BYTES } from '../dist/infrastructure/media-worker/protocol.js';
import { encodeCbor, decodeCbor, cborByteLength } from '../dist/infrastructure/media-worker/cbor.js';

const golden = JSON.parse(readFileSync(new URL('../../../crates/dsh-copilot-media-worker/tests/golden-v1.json', import.meta.url), 'utf8'));
const hex = (bytes) => Buffer.from(bytes).toString('hex');

function messageFor(name) {
  switch (name) {
    case 'hello': return { type: 'hello', token: 'golden-token', protocolMin: 1, protocolMax: 1, schemaVersion: 1, capabilities: ['status', 'ping'], requiredCapabilities: ['status', 'ping'], client: { name: 'dsh-copilot-test', version: '0.0.0' } };
    case 'ready': return { type: 'ready', protocolVersion: 1, schemaVersion: 1, build: { name: 'dsh-copilot-media-worker', version: '0.0.0', target: 'x86_64-pc-windows-msvc' }, capabilities: ['status', 'ping'], workerPid: 4242 };
    case 'req': return { type: 'req', id: 7, method: 'ping', params: { echo: 'hello', delayMs: 0 }, jobId: 'job-golden-1', deadlineMs: 1000, idempotencyKey: 'idem-golden-1' };
    case 'accepted': return { type: 'accepted', id: 7, jobId: 'job-golden-1' };
    case 'event': return { type: 'event', id: 7, jobId: 'job-golden-1', seq: 1, data: { n: 2, text: 'golden-event' } };
    case 'credit': return { type: 'credit', jobId: 'job-golden-1', events: 8, bytes: 65536 };
    case 'cancel': return { type: 'cancel', id: 7, jobId: 'job-golden-1', reason: 'user' };
    case 'pull': return { type: 'pull', id: 8, jobId: 'job-golden-1', artifactId: 'artifact-golden-1', offset: 0, maxBytes: 1024 };
    case 'blob': return { type: 'blob', id: 8, artifactId: 'artifact-golden-1', offset: 0, totalBytes: 4, data: new Uint8Array([0, 1, 2, 255]), eof: true };
    case 'done': return { type: 'done', id: 7, jobId: 'job-golden-1', result: { artifactId: 'artifact-golden-1', bytes: 4 } };
    case 'fail': return { type: 'fail', id: 7, jobId: 'job-golden-1', error: { code: 'CANCELLED', message: 'request cancelled', retryable: false } };
    case 'inferReq': return { type: 'inferReq', id: 9, parentRequestId: 7, operation: 'classify', input: { task: 'media_tag', schemaVersion: 1, range: { startMs: 0, endMs: 1000 } }, timeoutMs: 120000, deadlineMs: 60000, ctx: { actor: { principal: { id: 'owner', kind: 'owner' }, scopes: [{ kind: 'session', id: 'session-1' }], isSubagent: false, roles: ['media-admin'] }, purpose: 'admin', requestId: 'golden-infer-1' } };
    case 'inferRes': return { type: 'inferRes', id: 9, result: { output: { labels: [] } } };
    case 'inferFail': return { type: 'inferFail', id: 9, error: { code: 'HOST_PORT_FAILED', message: 'host inference port failed', retryable: true } };
    case 'inferCancel': return { type: 'inferCancel', id: 9, reason: 'cancelled' };
    default: throw new Error('unknown fixture ' + name);
  }
}

test('TS protocol encodes and decodes the shared golden frames byte-for-byte', () => {
  assert.equal(golden.protocolVersion, 1);
  assert.equal(golden.schemaVersion, 1);
  assert.equal(golden.maxFrameBytes, MEDIA_WORKER_MAX_FRAME_BYTES);
  assert.equal(golden.frames.length, 15);
  for (const entry of golden.frames) {
    const message = messageFor(entry.name);
    const encoded = encodeMessage(message);
    assert.equal(encoded.toString('hex'), entry.hex, 'golden hex drifted for ' + entry.name);
    assert.equal(encoded[4], entry.flags);
    assert.equal(encoded.readUInt32BE(0), encoded.length - 4);
    const decoded = decodeMessage(encoded.subarray(5));
    assert.deepEqual(decoded, message);
    const flags = entry.name === 'event' || entry.name === 'blob' ? FLAG_DATA : FLAG_CONTROL;
    assert.equal(encoded[4], flags);
  }
});

test('frame decoder accepts one-byte chunks and preserves control/data flags', () => {
  const decoder = new MediaWorkerFrameDecoder();
  const hello = golden.frames.find((entry) => entry.name === 'hello');
  const req = golden.frames.find((entry) => entry.name === 'req');
  const bytes = Buffer.concat([Buffer.from(hello.hex, 'hex'), Buffer.from(req.hex, 'hex')]);
  const frames = [];
  for (const byte of bytes) frames.push(...decoder.push(Uint8Array.of(byte)));
  assert.equal(frames.length, 2);
  assert.equal(frames[0].message.type, 'hello');
  assert.equal(frames[1].message.type, 'req');
  decoder.finish();
});

test('malformed frames and unknown fields fail closed with PROTOCOL_MISMATCH', () => {
  const codeIs = (fn, code = 'PROTOCOL_MISMATCH') => { try { fn(); return false; } catch (error) { return error.code === code; } };
  assert.equal(codeIs(() => decodeMessage(encodeCbor({ type: 'nope' }))), true);
  assert.equal(codeIs(() => decodeMessage(encodeCbor({ type: 'done', id: 1, result: null, extra: true }))), true);
  assert.equal(codeIs(() => decodeMessage(encodeCbor({ type: 'fail', error: { code: 'NOT_A_REAL_CODE', message: 'x', retryable: false } }))), true);
  assert.equal(codeIs(() => decodeMessage(encodeCbor({ type: 'blob', id: 1, artifactId: 'a', offset: 0, totalBytes: 1, data: 'not-bytes', eof: true }))), true);
  assert.equal(codeIs(() => decodeMessage(new Uint8Array([0xff]))), true);
  const validCtx = { actor: {}, purpose: 'admin', requestId: 'r1' };
  assert.equal(codeIs(() => decodeMessage(encodeCbor({ type: 'inferReq', id: 1, parentRequestId: 7, operation: 'bogus', input: {}, ctx: validCtx }))), true);
  assert.equal(codeIs(() => decodeMessage(encodeCbor({ type: 'inferReq', id: 1, operation: 'classify', input: {}, ctx: { purpose: 'admin', requestId: 'r1' } }))), true, 'missing parentRequestId fails closed');
  assert.equal(codeIs(() => decodeMessage(encodeCbor({ type: 'inferReq', id: 1, parentRequestId: '7', operation: 'classify', input: {}, ctx: validCtx }))), true, 'non-numeric parentRequestId fails closed');
  assert.equal(codeIs(() => decodeMessage(encodeCbor({ type: 'inferReq', id: 1, parentRequestId: 7, operation: 'classify', input: {}, ctx: { purpose: 'admin', requestId: 'r1' } }))), true);
  assert.equal(codeIs(() => decodeMessage(encodeCbor({ type: 'inferReq', id: 1, parentRequestId: 7, operation: 'classify', input: {}, ctx: validCtx, extra: true }))), true);
  assert.equal(codeIs(() => decodeMessage(encodeCbor({ type: 'inferRes', id: 1, result: {} }))), true);
  assert.equal(codeIs(() => decodeMessage(encodeCbor({ type: 'inferFail', id: 1, error: { code: 'NOPE', message: 'x', retryable: false } }))), true);
  assert.equal(codeIs(() => decodeMessage(encodeCbor({ type: 'inferCancel', id: 1, reason: 'x' }))), false);
  assert.equal(codeIs(() => decodeMessage(encodeCbor({ type: 'inferRes', id: 1, result: { output: null } }))), false);
  assert.equal(codeIs(() => { const d = new MediaWorkerFrameDecoder(); d.push(Buffer.from([0, 0, 0, 0])); }), true);
  assert.equal(codeIs(() => { const d = new MediaWorkerFrameDecoder(); d.push(Buffer.from([0x00, 0x10, 0x00, 0x01])); }), true);
  assert.equal(codeIs(() => { const d = new MediaWorkerFrameDecoder(); d.push(Buffer.from([0x00, 0x00, 0x00, 0x02, 0x80, 0xa0])); }), true);
  assert.equal(codeIs(() => { const d = new MediaWorkerFrameDecoder(); d.push(encodeMessage(messageFor('done')).subarray(0, 5)); d.finish(); }), true);
  const withWrongFlags = encodeRawFrame(FLAG_CONTROL, encodeCbor(messageFor('event')));
  assert.equal(codeIs(() => new MediaWorkerFrameDecoder().push(withWrongFlags)), true);
  assert.equal(protocolMismatch('x').code, 'PROTOCOL_MISMATCH');
});

test('canonical CBOR sorts text keys by UTF-8, uses shortest integers, and roundtrips bytes and floats', () => {
  assert.equal(hex(encodeCbor({ b: 1, a: 2 })), 'a2616102616201');
  assert.equal(hex(encodeCbor({ b: 1, a: 2 })), hex(encodeCbor({ a: 2, b: 1 })));
  assert.equal(hex(encodeCbor(0)), '00');
  assert.equal(hex(encodeCbor(23)), '17');
  assert.equal(hex(encodeCbor(24)), '1818');
  assert.equal(hex(encodeCbor(-1)), '20');
  assert.equal(hex(encodeCbor(1000)), '1903e8');
  assert.equal(hex(encodeCbor(true)), 'f5');
  assert.equal(hex(encodeCbor(null)), 'f6');
  const value = { bytes: new Uint8Array([0, 1, 254, 255]), text: '中文', list: [1, -2, null, true, 1.5], nested: { z: 'z', a: 'a' } };
  assert.deepEqual(decodeCbor(encodeCbor(value)), value);
  assert.equal(cborByteLength(value), encodeCbor(value).length);
  assert.throws(() => decodeCbor(Uint8Array.of(0xbf, 0xff)), /CBOR|cause/i);
  assert.throws(() => encodeCbor({ nested: { toJSON: () => 'x' } }), /CBOR|unsupported/i);
});
