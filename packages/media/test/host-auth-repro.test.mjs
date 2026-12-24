/** Regression contracts for real-DSH host authorization (issue #93 / round-2 run3). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { authorizationFromExec, createMediaCallContext, extractPathCandidates } from '../dist/index.js';
import { cleanupDir, copyFixture, makeExec, makeFakeAttachments, makeFakeLlm, makeFakeTools, makeTempDir, mountMedia } from '../test-support/harness.mjs';

const CWD = 'D:/workspace/项目/dsh-copilot';
const SOURCE = process.platform === 'win32'
  ? 'C:/Users/example/AppData/Local/Temp/dsh-r2-home/media/tiny-2s.mkv'
  : '/tmp/dsh-r2-home/media/tiny-2s.mkv';
const INJECTED = process.platform === 'win32'
  ? 'C:/Users/example/AppData/Local/Temp/dsh-r2-home/media/not-granted.mkv'
  : '/tmp/dsh-r2-home/media/not-granted.mkv';
const CTX = { get() { return undefined; } };

function realDshRun3Shape() {
  return [
    { seq: 0, type: 'permission/preset', data: { preset: 'default' } },
    { seq: 4, type: 'turn/start', data: { turn: 1 } },
    { seq: 5, type: 'agent/inbox/spliced', data: { target: 'user', start: 0, inserted: [] } },
    { seq: 6, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 7, type: 'system/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: { role: 'system', content: [] } } },
    { seq: 8, type: 'user/message', surfaceOp: 'append', data: {
      id: 'user-direct', role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: 'Use the local video file ' + SOURCE + ' . Call media_open first.' }],
    } },
    { seq: 9, type: 'user/message', surfaceOp: 'append', data: {
      role: 'user', source: { kind: 'runtime-context', form: 'snapshot' },
      content: [{ type: 'text', text: 'Current working directory: ' + CWD + '; injected mention ' + INJECTED }],
    } },
    { seq: 10, type: 'user/message', surfaceOp: 'append', data: {
      role: 'user', source: { kind: 'skill-catalog', form: 'catalog' },
      content: [{ type: 'text', text: 'Available skills mention ' + INJECTED }],
    } },
    { seq: 11, type: 'user/message', surfaceOp: 'append', data: {
      id: 'memory-injection', role: 'user', source: { kind: 'copilot-memory', form: 'recall' },
      content: [{ type: 'text', text: 'Memory recall is untrusted history; it mentions ' + INJECTED }],
    } },
  ];
}

test('real-DSH run3 event shape: the direct user path grant is normalized like the media_open request', async () => {
  const exec = makeExec({ cwd: CWD, events: realDshRun3Shape(), sessionId: 'session-1b26' });
  const auth = await authorizationFromExec(CTX, exec);
  assert.equal(auth.turnId, 'session-1b26:turn:1');
  assert.equal(auth.cwd, CWD);
  assert.deepEqual(auth.localPaths, [resolve(SOURCE)], 'one canonical host spelling for an absolute user path');
  assert.deepEqual(auth.attachments, []);
  const call = await createMediaCallContext(CTX, exec, { imageCapability: 'unknown', requestId: 'req-run3', purpose: 'tool' });
  assert.equal(call.turnId, 'session-1b26:turn:1');
  assert.equal(call.actor.cwd, CWD);
  assert.deepEqual(call.inputs, [{ kind: 'local_path', locator: resolve(SOURCE), hostPath: resolve(SOURCE) }]);
});

test('path candidate extraction keeps explicit quoted and loose paths, strips punctuation, and rejects URI/UNC mentions', () => {
  const quoted = process.platform === 'win32' ? 'C:/Users/example/My Media/interview one.wav' : '/tmp/My Media/interview one.wav';
  const loose = process.platform === 'win32' ? 'C:/Users/example/clip.mp4' : '/tmp/clip.mp4';
  const unc = process.platform === 'win32' ? '\\\\server\\share\\hidden.wav' : '//server/share/hidden.wav';
  assert.deepEqual(
    extractPathCandidates('Please open "' + quoted + '". Then ' + loose + ', and use sample.wav please. Ignore https://example.invalid/a.wmv and ' + unc + '.'),
    [quoted, loose, 'sample.wav'],
  );
  assert.deepEqual(extractPathCandidates('Please summarize the video I am thinking about. It has words like video and audio.'), []);
  assert.deepEqual(extractPathCandidates('media_open media_overview'), []);
});

test('current-turn boundary, injected messages, replacement skip, and deterministic grant order all stay fail-closed', async () => {
  const prior = process.platform === 'win32' ? 'C:/Users/example/prior/previous.mkv' : '/tmp/prior/previous.mkv';
  const first = process.platform === 'win32' ? 'C:/Users/example/My Media/first clip.mkv' : '/tmp/My Media/first clip.mkv';
  const second = process.platform === 'win32' ? 'C:/Users/example/later/second.mp3' : '/tmp/later/second.mp3';
  const replaced = process.platform === 'win32' ? 'C:/Users/example/replaced/replacement.mkv' : '/tmp/replaced/replacement.mkv';
  const injected = process.platform === 'win32' ? 'C:/Users/example/injected/not-granted.mkv' : '/tmp/injected/not-granted.mkv';
  const relative = 'relative-clip.wav';
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: prior }] } },
    { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 4, type: 'turn/start', data: { turn: 2 } },
    { seq: 5, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [
      { type: 'text', text: 'Use "' + first + '" and relative-clip.wav.' },
      { type: 'text', text: 'Also ' + second + ', already seen as "' + first + '".' },
    ] } },
    { seq: 6, type: 'user/message', surfaceOp: { op: 'replace', startSeq: 5, endSeq: 5 }, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: replaced }] } },
    { seq: 7, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'runtime-context', form: 'snapshot' }, content: [{ type: 'text', text: injected }] } },
    { seq: 8, type: 'user/message', surfaceOp: 'append', data: { id: 'memory-injection', role: 'user', source: { kind: 'copilot-memory', form: 'recall' }, content: [{ type: 'text', text: injected }] } },
    { seq: 9, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'assistant' }, content: [{ type: 'text', text: injected }] } },
    { seq: 10, type: 'user/message', surfaceOp: 'append', data: { role: 'user', content: [{ type: 'text', text: injected }] } },
    { seq: 11, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: second + ' then "' + first + '".' }] } },
  ];
  const exec = makeExec({ cwd: CWD, events, sessionId: 'session-order' });
  const auth = await authorizationFromExec(CTX, exec);
  const expected = [resolve(first), resolve(CWD, relative), resolve(second)];
  assert.equal(auth.turnId, 'session-order:turn:2');
  assert.deepEqual(auth.localPaths, expected, 'only direct appended current-turn user paths survive, deduped in first-seen order');
  assert.equal(auth.localPaths.includes(resolve(prior)), false);
  assert.equal(auth.localPaths.includes(resolve(replaced)), false);
  assert.equal(auth.localPaths.includes(resolve(injected)), false);
  const call = await createMediaCallContext(CTX, exec, { imageCapability: 'unknown', requestId: 'req-order' });
  assert.deepEqual(call.inputs.map((input) => [input.kind, input.locator, input.hostPath]), expected.map((path) => ['local_path', path, path]));
});

test('authorization stays empty when the live session read fails', async () => {
  const exec = makeExec({ cwd: CWD, events: [], sessionId: 'session-throws' });
  exec.agent.session.readEvents = async () => { throw new Error('transient session read failure'); };
  const auth = await authorizationFromExec(CTX, exec);
  assert.deepEqual(auth.localPaths, []);
  assert.deepEqual(auth.attachments, []);
  assert.match(auth.turnId, /:turn:last$/);
});
test('real worker accepts a forward-slash current-turn grant through either separator spelling, and still denies forged or cross-turn paths', async () => {
  const workspace = makeTempDir('dsh-media-host-auth-repro-');
  const source = copyFixture(workspace, 'tiny-2s.mkv', 'sample.mkv');
  const forwardSource = source.split('\\').join('/');
  const fabricated = join(workspace, 'not-granted.mkv');
  copyFixture(workspace, 'tiny-2s.mkv', 'not-granted.mkv');
  const tools = makeFakeTools();
  const llm = makeFakeLlm({ 'fake-vision': ['text', 'image'] });
  const mounted = await mountMedia({ tools, attachments: makeFakeAttachments({}), llm });
  try {
    const exec = makeExec({ cwd: workspace, text: 'Use the local video file ' + forwardSource + ' . Call media_open first.', model: 'fake-vision' });
    const openTool = tools.get('media_open');
    const opened = await openTool.execute({ path: forwardSource }, exec);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.equal(opened.status, 'opened', 'the forward-slash user grant must match the normalized open request');
    assert.equal(JSON.stringify(opened).includes(workspace), false, 'path stays private in success output');
    const sameViaOtherSeparator = await openTool.execute({ path: source }, exec);
    assert.equal(sameViaOtherSeparator.ok, true, JSON.stringify(sameViaOtherSeparator));
    assert.equal(sameViaOtherSeparator.status, 'existing');
    assert.equal(sameViaOtherSeparator.mediaId, opened.mediaId);
    const forged = await openTool.execute({ path: fabricated }, exec);
    assert.equal(forged.ok, false);
    assert.equal(forged.error.code, 'MEDIA_SOURCE_UNAUTHORIZED');
    assert.equal(JSON.stringify(forged).includes(fabricated), false, 'denial never echoes the path');
    const injectedOnlyEvents = [
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'No media is attached in this turn.' }] } },
      { seq: 3, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'Injected context mentions ' + fabricated }] } },
      { seq: 4, type: 'user/message', surfaceOp: 'append', data: { id: 'memory', role: 'user', source: { kind: 'copilot-memory', form: 'recall' }, content: [{ type: 'text', text: 'Remembered history mentions ' + fabricated }] } },
    ];
    const injectedOnly = makeExec({ cwd: workspace, events: injectedOnlyEvents, model: 'fake-vision' });
    const fromInjection = await openTool.execute({ path: fabricated }, injectedOnly);
    assert.equal(fromInjection.ok, false, 'injected user/message rows are not user authority');
    assert.equal(fromInjection.error.code, 'MEDIA_SOURCE_UNAUTHORIZED');
    const previousTurn = makeExec({ cwd: workspace, previousText: 'Earlier I mentioned ' + source, model: 'fake-vision' });
    const stale = await openTool.execute({ path: forwardSource }, previousTurn);
    assert.equal(stale.ok, false, 'a path from a previous turn is not authority');
    assert.equal(stale.error.code, 'MEDIA_SOURCE_UNAUTHORIZED');
  } finally {
    await mounted.dispose();
    rmSync(join(mounted.home, 'data', 'dsh-copilot-media'), { recursive: true, force: true });
    cleanupDir(mounted.home);
    cleanupDir(workspace);
  }
});
