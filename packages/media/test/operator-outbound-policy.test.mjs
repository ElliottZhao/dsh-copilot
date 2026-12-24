import test from 'node:test';
import assert from 'node:assert/strict';
import { createMediaTools, createOperatorOutboundPolicy, operatorOutboundAuditToStderr } from '../dist/index.js';

/** An explicitly opted-in operator consent/license policy for a derived inline frame. */
function operatorConfig(overrides = {}) {
  return {
    enabled: true,
    consentRecordId: 'consent-2026-12-24-001',
    licenseRecordId: 'license-2026-12-24-001',
    purposes: ['display_inline'],
    sourceKinds: ['derived_artifact'],
    mediaTypes: ['image/jpeg', 'image/png'],
    principalIds: ['session-1'],
    expiresAt: '2099-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function request(overrides = {}) {
  return {
    kind: 'image',
    principalId: 'session-1',
    purpose: 'display_inline',
    sourceKind: 'derived_artifact',
    mediaId: 'med_test',
    mediaType: 'image/jpeg',
    ...overrides,
  };
}

const ctx = {
  actor: { principal: { id: 'session-1', kind: 'agent' }, scopes: [], isSubagent: false, roles: ['media-user'] },
  purpose: 'tool',
  requestId: 'req-operator-1',
};

test('operator outbound policy allows a covered derived frame and audits the consent and license record', async () => {
  const audit = [];
  const policy = createOperatorOutboundPolicy(operatorConfig(), {
    now: () => '2026-12-24T12:00:00.000Z',
    audit: (event) => audit.push(event),
  });
  const decision = await policy.check(request(), ctx);
  assert.equal(decision.allowed, true, decision.reason);
  assert.match(decision.reason, /consent-2026-12-24-001/);
  assert.match(decision.reason, /license-2026-12-24-001/);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].allowed, true);
  assert.equal(audit[0].at, '2026-12-24T12:00:00.000Z');
  assert.equal(audit[0].consentRecordId, 'consent-2026-12-24-001');
  assert.equal(audit[0].licenseRecordId, 'license-2026-12-24-001');
  assert.equal(audit[0].principalId, 'session-1');
  assert.equal(audit[0].purpose, 'display_inline');
  assert.equal(audit[0].sourceKind, 'derived_artifact');
  assert.equal(audit[0].mediaType, 'image/jpeg');
  assert.equal(audit[0].mediaId, 'med_test');
  assert.equal(audit[0].requestId, 'req-operator-1');
  assert.match(audit[0].reason, /consent-2026-12-24-001/);
});

test('operator outbound policy denies uncovered purpose, sourceKind, mediaType and principal with an audited reason', async () => {
  const cases = [
    { config: operatorConfig({ purposes: ['publish'] }), request: request(), reason: /purpose "display_inline" is not covered/ },
    { config: operatorConfig({ sourceKinds: ['local_path'] }), request: request(), reason: /sourceKind "derived_artifact" is not covered/ },
    { config: operatorConfig({ mediaTypes: ['image/webp'] }), request: request(), reason: /mediaType "image\/jpeg" is not covered/ },
    { config: operatorConfig({ principalIds: ['someone-else'] }), request: request(), reason: /principal "session-1" is not covered/ },
  ];
  for (const entry of cases) {
    const audit = [];
    const policy = createOperatorOutboundPolicy(entry.config, { now: () => '2026-12-24T12:00:00.000Z', audit: (event) => audit.push(event) });
    assert.equal(policy.configValid, true);
    const decision = await policy.check(entry.request, ctx);
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, 'MEDIA_CONFIRMATION_REQUIRED');
    assert.match(decision.reason, entry.reason);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].allowed, false);
    assert.equal(audit[0].code, 'MEDIA_CONFIRMATION_REQUIRED');
    assert.match(audit[0].reason, entry.reason);
    assert.equal(audit[0].configValid, true);
  }
});

test('operator outbound policy omits principal restriction only when principalIds is absent and denies missing mediaType', async () => {
  const audit = [];
  const anyPrincipal = createOperatorOutboundPolicy(operatorConfig({ principalIds: undefined }), { now: () => '2026-12-24T12:00:00.000Z', audit: (event) => audit.push(event) });
  const allowed = await anyPrincipal.check(request({ principalId: 'another-session' }), ctx);
  assert.equal(allowed.allowed, true, allowed.reason);
  const noMediaType = createOperatorOutboundPolicy(operatorConfig(), { now: () => '2026-12-24T12:00:00.000Z' });
  const denied = await noMediaType.check(request({ mediaType: undefined }), ctx);
  assert.equal(denied.allowed, false);
  assert.match(denied.reason, /no mediaType/);
  const deniedUnknownKind = await noMediaType.check(request({ kind: 'audio' }), ctx);
  assert.equal(deniedUnknownKind.allowed, false);
  assert.match(deniedUnknownKind.reason, /image/);
});

test('operator outbound policy denies at or after expiry and on an unavailable clock', async () => {
  const expiredAudit = [];
  const expired = createOperatorOutboundPolicy(operatorConfig({ expiresAt: '2026-12-24T12:00:00.000Z' }), {
    now: () => '2026-12-24T12:00:00.000Z',
    audit: (event) => expiredAudit.push(event),
  });
  const atExpiry = await expired.check(request(), ctx);
  assert.equal(atExpiry.allowed, false, 'the expiry instant itself is already expired');
  assert.match(atExpiry.reason, /expired at 2026-12-24T12:00:00.000Z/);
  assert.equal(expiredAudit[0].allowed, false);
  const before = createOperatorOutboundPolicy(operatorConfig({ expiresAt: '2026-12-24T12:00:01.000Z' }), { now: () => '2026-12-24T12:00:00.000Z' });
  assert.equal((await before.check(request(), ctx)).allowed, true);
  const noClock = createOperatorOutboundPolicy(operatorConfig(), { now: () => 'not-a-date' });
  const denied = await noClock.check(request(), ctx);
  assert.equal(denied.allowed, false);
  assert.match(denied.reason, /clock is unavailable/);
});

test('operator outbound policy rejects disabled, missing-field and type-error configs fail-closed with audit', async () => {
  const badConfigs = [
    ['disabled', operatorConfig({ enabled: false }), /enabled must be boolean true/],
    ['enabled missing', (() => { const c = operatorConfig(); delete c.enabled; return c; })(), /enabled must be boolean true/],
    ['consent missing', operatorConfig({ consentRecordId: undefined }), /consentRecordId/],
    ['license missing', operatorConfig({ licenseRecordId: undefined }), /licenseRecordId/],
    ['purposes missing', operatorConfig({ purposes: undefined }), /purposes/],
    ['sourceKinds missing', operatorConfig({ sourceKinds: undefined }), /sourceKinds/],
    ['mediaTypes missing', operatorConfig({ mediaTypes: undefined }), /mediaTypes/],
    ['expiresAt missing', operatorConfig({ expiresAt: undefined }), /expiresAt/],
    ['enabled wrong type', operatorConfig({ enabled: 'yes' }), /enabled must be boolean true/],
    ['purposes wrong type', operatorConfig({ purposes: 'display_inline' }), /purposes/],
    ['mediaTypes item wrong type', operatorConfig({ mediaTypes: [123] }), /mediaTypes/],
    ['principalIds wrong type', operatorConfig({ principalIds: 'session-1' }), /principalIds/],
    ['expiresAt wrong format', operatorConfig({ expiresAt: 'tomorrow' }), /expiresAt/],
    ['expiresAt no timezone', operatorConfig({ expiresAt: '2099-01-01T00:00:00' }), /expiresAt/],
    ['unknown field', operatorConfig({ principleIds: ['session-1'] }), /unknown field/],
    ['not an object', 'enabled', /config must be an object/],
  ];
  for (const [label, config, reason] of badConfigs) {
    const audit = [];
    const policy = createOperatorOutboundPolicy(config, { now: () => '2026-12-24T12:00:00.000Z', audit: (event) => audit.push(event) });
    assert.equal(policy.configValid, false, label);
    assert.match(policy.invalidReason ?? '', reason, label);
    const decision = await policy.check(request(), ctx);
    assert.equal(decision.allowed, false, label);
    assert.equal(decision.code, 'MEDIA_CONFIRMATION_REQUIRED', label);
    assert.match(decision.reason, /operator outbound policy is invalid/, label);
    assert.equal(audit.length, 1, label);
    assert.equal(audit[0].allowed, false, label);
    assert.equal(audit[0].configValid, false, label);
    assert.match(audit[0].reason, /operator outbound policy is invalid/, label);
  }
});

test('operator outbound policy audit sink failures and malformed requests never allow or throw', async () => {
  const policy = createOperatorOutboundPolicy(operatorConfig(), { now: () => '2026-12-24T12:00:00.000Z', audit: () => { throw new Error('audit sink down'); } });
  const decision = await policy.check(request(), ctx);
  assert.equal(decision.allowed, true);
  const malformed = await policy.check(null, ctx);
  assert.equal(malformed.allowed, false);
  assert.equal(malformed.code, 'MEDIA_CONFIRMATION_REQUIRED');
});

test('media_inspect never pulls frames for an unconfigured or denying operator policy, and checks before pull/saveImages when allowed', async () => {
  const callCtx = {
    actor: { principal: { id: 'session-1', kind: 'agent' }, scopes: [], isSubagent: false, roles: ['media-user'] },
    purpose: 'tool',
    requestId: 'req-tools-order-1',
    turnId: 'turn-1',
    inputs: [],
    imageCapability: 'supported',
  };
  const frame = { index: 0, atMs: 0, width: 80, height: 60, artifact: { artifactId: 'art_frame_1', mediaType: 'image/jpeg', bytes: 3, sha256: 'a'.repeat(64) } };
  const result = { mediaId: 'med_1', status: 'ok', range: { startMs: 0, endMs: 1000 }, frames: [frame], missing: [], imageDelivery: 'images', reused: false, notice: '' };
  const makeTool = (events, outboundPolicy) => {
    const module = {
      async inspect() { return result; },
      async pullInspectArtifact() { events.push('pull'); return new Uint8Array([1, 2, 3]); },
    };
    const host = {
      toolTimeoutMs: () => 1000,
      resolveImageCapability: async () => 'supported',
      createContext: async () => callCtx,
      ...(outboundPolicy === undefined ? {} : { outboundPolicy }),
      async publishInspectImages(_exec, uploads) {
        events.push('saveImages');
        return uploads.map((upload, index) => ({ attachmentId: 'att_' + index, mediaType: upload.mediaType, bytes: upload.data.byteLength, width: 80, height: 60 }));
      },
    };
    return createMediaTools(module, host).find((tool) => tool.name === 'media_inspect');
  };
  const exec = { signal: new AbortController().signal };
  const args = { mediaId: 'med_1', startMs: 0, endMs: 1000 };

  const noPolicyEvents = [];
  const noPolicy = await makeTool(noPolicyEvents, undefined).execute(args, exec);
  assert.equal(noPolicy.ok, true, JSON.stringify(noPolicy));
  assert.equal(noPolicy.imageDelivery, 'text_degraded');
  assert.equal(noPolicy.frames[0].hostImage, undefined);
  assert.deepEqual(noPolicyEvents, [], 'no policy: no pull and no saveImages');

  const denyEvents = [];
  const deny = await makeTool(denyEvents, createOperatorOutboundPolicy(operatorConfig({ purposes: ['publish'] }), { now: () => '2026-12-24T12:00:00.000Z' })).execute(args, exec);
  assert.equal(deny.ok, true, JSON.stringify(deny));
  assert.equal(deny.imageDelivery, 'text_degraded');
  assert.equal(deny.frames[0].hostImage, undefined);
  assert.deepEqual(denyEvents, [], 'denied policy: no pull and no saveImages');

  const allowEvents = [];
  const allow = await makeTool(allowEvents, createOperatorOutboundPolicy(operatorConfig(), {
    now: () => '2026-12-24T12:00:00.000Z',
    audit: () => allowEvents.push('check'),
  })).execute(args, exec);
  assert.equal(allow.ok, true, JSON.stringify(allow));
  assert.equal(allow.imageDelivery, 'images');
  assert.equal(allow.frames[0].hostImage.attachmentId, 'att_0');
  assert.deepEqual(allowEvents, ['check', 'pull', 'saveImages'], 'policy check must happen before any frame pull or saveImages');
});

test('default operator audit sink writes structured allow/deny metadata to stderr without frame bytes', async () => {
  const writes = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { writes.push(String(chunk)); return true; };
  try {
    const policy = createOperatorOutboundPolicy(operatorConfig(), { now: () => '2026-12-24T12:00:00.000Z', audit: operatorOutboundAuditToStderr });
    const allow = await policy.check(request(), ctx);
    assert.equal(allow.allowed, true, allow.reason);
    const deny = await policy.check(request({ principalId: 'intruder' }), ctx);
    assert.equal(deny.allowed, false);
    assert.equal(writes.length, 2, 'both allow and deny decisions are audited by default');
    const events = writes.map((line) => JSON.parse(line));
    assert.equal(events[0].kind, 'operator_outbound_policy');
    assert.equal(events[0].allowed, true);
    assert.equal(events[0].source, 'dsh-copilot-media');
    assert.equal(events[1].allowed, false);
    assert.equal(events[1].code, 'MEDIA_CONFIRMATION_REQUIRED');
    assert.equal(events[1].configValid, true);
    assert.ok(writes.every((line) => !line.includes('frameBytes') && !line.includes('base64') && !line.includes('data:image')));
  } finally {
    process.stderr.write = original;
  }
});
