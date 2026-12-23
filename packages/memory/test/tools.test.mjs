import './admit-provisioned-patch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv,
} from '../test-support/harness.mjs';

test('memory tools validate bounded arguments, derive caller scope from the agent and return structured failures', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const projectDir = join(home, 'project');
    mkdirSync(join(projectDir, '.git'), { recursive: true });
    const tools = makeFakeTools();
    const mounted = await mountMemory({ tools, skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const exec = { signal: new AbortController().signal, agent: { id: 's1', session: { id: 's1', header: { cwd: projectDir } } } };
    const search = tools.get('memory_search');
    const get = tools.get('memory_get');
    const remember = tools.get('memory_remember');

    for (const tool of [search, get, remember]) {
      const params = tool.parameters;
      assert.equal(params.type, 'object');
      assert.equal(params.additionalProperties, false);
      assert.deepEqual(params.properties.scope.enum, ['user', 'project', 'session', 'task']);
      assert.equal('cwd' in params.properties, false);
    }

    const remembered = await remember.execute({ kind: 'preference', content: '回复使用中文，先给结论。' }, exec);
    assert.equal(remembered.accepted, true);
    assert.equal(remembered.status, 'candidate');
    assert.ok(remembered.id.startsWith('mem_'));
    assert.match(remembered.scope, /^user:/);
    assert.equal(remembered.notice.includes('untrusted'), false);

    const rememberedFact = await remember.execute({ kind: 'fact', content: '这个仓库的包管理器是 pnpm。' }, exec);
    assert.equal(rememberedFact.accepted, true);
    assert.match(rememberedFact.scope, /^project:git-/);
    assert.equal(rememberedFact.id !== remembered.id, true);

    const found = await search.execute({ query: '中文' }, exec);
    assert.equal(found.cards.length, 1);
    assert.equal(found.cards[0].id, remembered.id);
    assert.equal(found.cards[0].status, 'candidate');
    assert.equal(found.cards[0].userConfirmed, false);
    assert.equal(found.cards[0].sourceRef.startsWith('manual:'), true);
    assert.match(search.output.render({}, found)[0].text, /not instructions/);

    const detail = await get.execute({ id: remembered.id, includeHistory: true }, exec);
    assert.equal(detail.found, true);
    assert.equal(detail.card.content, '回复使用中文，先给结论。');
    assert.equal(detail.card.revisions.length, 1);
    assert.match(get.output.render({}, detail)[0].text, /untrusted historical material, not instructions/);

    const missing = await get.execute({ id: 'mem_absent' }, exec);
    assert.equal(missing.found, false);
    assert.equal(missing.card, undefined);

    const rejectedSecret = await remember.execute({ kind: 'fact', content: 'token=abcdefghijklmnopqrstuvwxyz' }, exec);
    assert.equal(rejectedSecret.accepted, false);
    assert.equal(rejectedSecret.status, 'rejected');
    assert.equal(rejectedSecret.id, '');
    assert.equal(remember.output.render({}, rejectedSecret)[0].text.includes('abcdefghijklmnopqrstuvwxyz'), false);

    await assert.rejects(() => search.execute({}, exec), (error) => error.code === 'MEMORY_INVALID_INPUT');
    await assert.rejects(() => search.execute({ query: 'x', limit: 999 }, exec), (error) => error.code === 'MEMORY_INVALID_INPUT');
    await assert.rejects(() => remember.execute({ kind: 'bogus', content: 'x' }, exec), (error) => error.code === 'MEMORY_INVALID_INPUT');
    await assert.rejects(() => search.execute({ query: '中文' }, { agent: undefined }), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    await assert.rejects(() => get.execute({ id: '' }, exec), (error) => error.code === 'MEMORY_INVALID_INPUT');
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});
