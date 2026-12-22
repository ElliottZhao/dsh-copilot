import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv,
} from '../test-support/harness.mjs';

test('sole skill provider publishes ledger skills with explicit-only defaults and invalidates on update/delete', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const skills = makeFakeSkills();
    const mounted = await mountMemory({ tools: makeFakeTools(), skills, credentials: makeFakeCredentials() });
    const service = mounted.service;
    assert.equal(skills.providers.size, 1);
    assert.deepEqual(await skills.list(), []);

    const first = await service.upsertMemorySkill({ name: 'release-checklist', description: 'Release steps for this repo.', content: 'Run tests before tagging.' });
    assert.equal(first.version, 1);
    assert.equal(first.disableModelInvocation, true);
    assert.ok(skills.invalidations.length >= 1);
    const listed = await skills.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].provider, 'copilot-memory-skills');
    assert.equal(listed[0].candidate.name, 'release-checklist');
    assert.equal(listed[0].candidate.source, 'copilot-memory');
    assert.deepEqual(listed[0].candidate.invocation, { modelInvocable: false, userInvocable: true });
    const loaded = await skills.get('release-checklist');
    assert.equal(loaded.content, 'Run tests before tagging.');
    assert.equal(loaded.provider, 'copilot-memory-skills');
    const summaries = await service.listMemorySkills();
    assert.equal(summaries.length, 1);
    assert.equal('content' in summaries[0], false);

    const beforeUpdate = skills.invalidations.length;
    const updated = await service.upsertMemorySkill({
      name: 'release-checklist', description: 'Updated release steps.', content: 'Run tests and build before tagging.',
      disableModelInvocation: false,
    });
    assert.equal(updated.version, 2);
    assert.equal(skills.invalidations.length, beforeUpdate + 1);
    const afterUpdate = await skills.list();
    assert.deepEqual(afterUpdate[0].candidate.invocation, { modelInvocable: true, userInvocable: true });
    assert.equal((await skills.get('release-checklist')).content, 'Run tests and build before tagging.');

    const beforeDelete = skills.invalidations.length;
    const removed = await service.removeMemorySkill('release-checklist');
    assert.equal(removed, true);
    assert.equal(skills.invalidations.length, beforeDelete + 1);
    assert.deepEqual(await skills.list(), []);
    assert.equal(await skills.get('release-checklist'), undefined);
    assert.equal(await service.removeMemorySkill('release-checklist'), false);

    await assert.rejects(
      () => service.upsertMemorySkill({ name: 'Not Kebab', description: 'x', content: 'y' }),
      (error) => error.code === 'MEMORY_SKILL_INVALID',
    );
    await assert.rejects(
      () => service.upsertMemorySkill({ name: 'secret-skill', description: 'x', content: 'sk-abcdefghijklmnopqrstuvwxyz012345' }),
      (error) => error.code === 'MEMORY_SKILL_INVALID',
    );

    await mounted.dispose();
    assert.equal(skills.providers.size, 0);
    const remounted = await mountMemory({ tools: makeFakeTools(), skills, credentials: makeFakeCredentials() });
    assert.equal(skills.providers.size, 1);
    assert.equal((await skills.list()).length, 0);
    await remounted.dispose();
    assert.equal(skills.providers.size, 0);
  } finally {
    restore();
    cleanupHome(home);
  }
});
