import './admit-provisioned-patch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv,
} from '../test-support/harness.mjs';

test('loads without optional host services, provides ctx.copilotMemory and a single SQLite ledger under DSH_HOME', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory();
    assert.ok(mounted.service, 'ctx.copilotMemory must be provided');
    const status = mounted.service.getStatus();
    assert.equal(status.ready, true);
    assert.equal(status.schemaVersion, 10);
    assert.ok(status.degraded.includes('missing-service:tools'));
    assert.ok(status.degraded.includes('missing-service:skills'));
    assert.ok(status.degraded.includes('missing-service:credentials'));
    const ledgerDir = join(home, 'data', 'dsh-copilot-memory');
    assert.equal(JSON.stringify(status).includes(ledgerDir), false, 'status must not expose the absolute ledger path');
    assert.ok(existsSync(join(ledgerDir, 'memory.sqlite')));
    const sqliteFiles = readdirSync(ledgerDir).filter((file) => file.endsWith('.sqlite'));
    assert.deepEqual(sqliteFiles, ['memory.sqlite']);
    await mounted.dispose();
    assert.equal(mounted.ctx.get('copilotMemory'), undefined);
    rmSync(ledgerDir, { recursive: true, force: true });
    assert.equal(existsSync(ledgerDir), false);
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('registers four independent tools and one visible skill provider, and removes them on unload and hot reload', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const tools = makeFakeTools();
    const skills = makeFakeSkills();
    const mounted = await mountMemory({ tools, skills, credentials: makeFakeCredentials() });
    const status = mounted.service.getStatus();
    assert.deepEqual(status.degraded, ['missing-service:llm']);
    assert.equal(status.services.tools, true);
    assert.equal(status.services.skills, true);
    assert.equal(status.services.credentials, true);
    assert.equal(status.services.llm, false);
    assert.equal(status.features.toolsRegistered, true);
    assert.equal(status.features.skillsProviderRegistered, true);
    assert.equal(status.skills.provider, 'copilot-memory-skills');
    assert.deepEqual([...tools.tools.keys()].sort(), ['memory_correct', 'memory_forget', 'memory_forget_request', 'memory_get', 'memory_get_observation', 'memory_list_entities', 'memory_list_observations', 'memory_page', 'memory_reflect', 'memory_remember', 'memory_retract', 'memory_search']);
    assert.equal(skills.providers.size, 1);
    assert.ok(skills.providers.has('copilot-memory-skills'));
    for (const name of ['memory_search', 'memory_get', 'memory_reflect', 'memory_remember', 'memory_list_entities', 'memory_list_observations', 'memory_get_observation', 'memory_page']) {
      assert.equal(tools.get(name).host, 'independent');
    }
    assert.equal(tools.get('memory_search').isConcurrencySafe({}), true);
    assert.equal(tools.get('memory_get').isConcurrencySafe({}), true);
    assert.equal(tools.get('memory_reflect').isConcurrencySafe({}), true);
    assert.equal(tools.get('memory_remember').isConcurrencySafe({}), false);
    await mounted.dispose();
    assert.equal(tools.tools.size, 0);
    assert.equal(skills.providers.size, 0);
    const remounted = await mountMemory({ tools, skills, credentials: makeFakeCredentials() });
    assert.equal(tools.tools.size, 12);
    assert.equal(skills.providers.size, 1);
    assert.equal(remounted.service.getStatus().schemaVersion, 10);
    await remounted.dispose();
    assert.equal(tools.tools.size, 0);
    assert.equal(skills.providers.size, 0);
  } finally {
    restore();
    cleanupHome(home);
  }
});