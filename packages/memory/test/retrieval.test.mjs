import test from 'node:test';
import assert from 'node:assert/strict';
// DB-mechanics/fault-injection fixtures are confined to test-support/db-faults.mjs; behavioral assertions use public contracts.
import { openRawDb } from '../test-support/db-faults.mjs';
import { join } from 'node:path';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv, hostCaller } from '../test-support/harness.mjs';

test('FTS5 retrieval matches Chinese short, long, mixed and Latin identifier queries', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1' });
    const short = await service.rememberCandidate({ kind: 'preference', content: '回答先给结论，再展开说明。', scope: 'user' }, caller);
    const long = await service.rememberCandidate({ kind: 'constraint', content: '发布前必须运行数据库迁移失败回滚演练。', scope: 'user' }, caller);
    const latin = await service.rememberCandidate({ kind: 'fact', content: 'The memory_search tool uses SQLite FTS5 with CJK bigram tokens.', scope: 'user' }, caller);
    const mixed = await service.rememberCandidate({ kind: 'fact', content: '项目使用 pnpm 管理依赖，SQLite FTS5 支持中文检索。', scope: 'user' }, caller);
    assert.equal(short.accepted && long.accepted && latin.accepted && mixed.accepted, true);

    // The retrieval index is a real SQLite FTS5 virtual table, not an in-memory substring scan.
    const db = openRawDb(join(home, 'data', 'dsh-copilot-memory', 'memory.sqlite'));
    try {
      const schema = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql LIKE '%fts5%'").all();
      assert.equal(schema.length > 0, true, 'ledger must contain an FTS5 virtual table');
      const indexed = db.prepare("SELECT COUNT(*) AS n FROM " + schema[0].name).get();
      assert.equal(Number(indexed.n), 4, 'every stored memory is indexed in FTS5');
    } finally {
      db.close();
    }

    const shortResult = await service.search({ query: '结论', scope: 'user' }, caller);
    assert.deepEqual(shortResult.items.map((item) => item.id), [short.record.id]);

    const longResult = await service.search({ query: '数据库迁移失败回滚', scope: 'user' }, caller);
    assert.deepEqual(longResult.items.map((item) => item.id), [long.record.id]);

    const latinResult = await service.search({ query: 'memory_search', scope: 'user' }, caller);
    assert.deepEqual(latinResult.items.map((item) => item.id), [latin.record.id]);
    const latinToken = await service.search({ query: 'CJK bigram', scope: 'user' }, caller);
    assert.deepEqual(latinToken.items.map((item) => item.id), [latin.record.id]);

    const mixedResult = await service.search({ query: 'SQLite 中文检索', scope: 'user' }, caller);
    assert.equal(mixedResult.items[0].id, mixed.record.id, 'mixed Chinese/Latin query ranks the fully matching memory first');
    const mixedToken = await service.search({ query: 'pnpm 管理依赖', scope: 'user' }, caller);
    assert.equal(mixedToken.items[0].id, mixed.record.id);

    // No accidental matches for unrelated Chinese text.
    const none = await service.search({ query: '完全无关的问题', scope: 'user' }, caller);
    assert.equal(none.items.length, 0);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});
function mutateLedger(home, sql, params = []) {
  const db = openRawDb(join(home, 'data', 'dsh-copilot-memory', 'memory.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 2000');
    db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}

test('hard structured filters run before ranking: scope, kind, status, validity, sensitivity and history', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'git-p1' });
    const other = hostCaller({ userId: 'owner', sessionId: 's2', projectId: 'git-p2' });
    const a = await service.rememberCandidate({ kind: 'fact', content: 'alpha needle fact', scope: 'user' }, caller);
    const b = await service.rememberCandidate({ kind: 'decision', content: 'alpha needle decision', scope: 'user' }, caller);
    const c = await service.rememberCandidate({ kind: 'fact', content: 'alpha needle project one', scope: 'project' }, caller);
    const d = await service.rememberCandidate({ kind: 'fact', content: 'alpha needle project two', scope: 'project' }, other);
    await service.confirm(a.record.id, 'confirmed', caller, 'user');

    // Scope and kind are candidate-set filters: total and ranking only see the allowed set.
    const scoped = await service.search({ query: 'alpha needle', scope: 'user' }, caller);
    assert.deepEqual(scoped.items.map((item) => item.id).sort(), [a.record.id, b.record.id].sort());
    assert.equal(scoped.total, 2);
    const projectScoped = await service.search({ query: 'alpha needle', scope: 'project' }, caller);
    assert.deepEqual(projectScoped.items.map((item) => item.id), [c.record.id]);
    const onlyDecisions = await service.search({ query: 'alpha needle', scope: 'user', kinds: ['decision'] }, caller);
    assert.deepEqual(onlyDecisions.items.map((item) => item.id), [b.record.id]);
    const onlyActive = await service.search({ query: 'alpha needle', scope: 'user', statuses: ['active'] }, caller);
    assert.deepEqual(onlyActive.items.map((item) => item.id), [a.record.id]);

    // Historical states are excluded by default and returned with status/flag labels only on request.
    const historical = [];
    for (const status of ['superseded', 'retracted', 'archived']) {
      const created = await service.rememberCandidate({ kind: 'fact', content: `histmark ${status} entry`, scope: 'user' }, caller);
      mutateLedger(home, 'UPDATE commitments SET status = ? WHERE id = ?', [status, created.record.id]);
      historical.push({ id: created.record.id, status });
    }
    const defaultHistory = await service.search({ query: 'histmark', scope: 'user' }, caller);
    assert.equal(defaultHistory.items.length, 0);
    assert.equal(defaultHistory.total, 0);
    const explicitHistory = await service.search({ query: 'histmark', scope: 'user', includeHistory: true }, caller);
    assert.equal(explicitHistory.items.length, 3);
    for (const item of explicitHistory.items) {
      assert.equal(item.flags.historical, true);
      assert.ok(historical.some((entry) => entry.id === item.id && entry.status === item.status));
    }
    const onlySuperseded = await service.search({ query: 'histmark', scope: 'user', includeHistory: true, statuses: ['superseded'] }, caller);
    assert.deepEqual(onlySuperseded.items.map((item) => item.id), [historical[0].id]);
    const withoutHistoryFlag = await service.search({ query: 'histmark', scope: 'user', statuses: ['superseded'] }, caller);
    assert.equal(withoutHistoryFlag.items.length, 0);

    // Validity windows: future validFrom and expired validTo are excluded from current results, included in history.
    const future = await service.rememberCandidate({ kind: 'fact', content: 'validitymark future window', scope: 'user' }, caller);
    const expired = await service.rememberCandidate({ kind: 'fact', content: 'validitymark expired window', scope: 'user' }, caller);
    mutateLedger(home, 'UPDATE commitments SET valid_from = ? WHERE id = ?', [new Date(Date.now() + 3600_000).toISOString(), future.record.id]);
    mutateLedger(home, 'UPDATE commitments SET valid_to = ? WHERE id = ?', [new Date(Date.now() - 3600_000).toISOString(), expired.record.id]);
    const currentValidity = await service.search({ query: 'validitymark', scope: 'user' }, caller);
    assert.equal(currentValidity.items.length, 0);
    const historicalValidity = await service.search({ query: 'validitymark', scope: 'user', includeHistory: true }, caller);
    assert.equal(historicalValidity.items.length, 2);
    assert.equal(historicalValidity.items.find((item) => item.id === expired.record.id).flags.expired, true);
    assert.equal(historicalValidity.items.find((item) => item.id === future.record.id).flags.expired, false);

    // Sensitivity is a hard filter; secret rows are never searchable, even with history or explicit sensitivity.
    const normal = await service.rememberCandidate({ kind: 'fact', content: 'sensmark normal entry', scope: 'user' }, caller);
    const priv = await service.rememberCandidate({ kind: 'fact', content: 'sensmark private entry', scope: 'user' }, caller);
    const secret = await service.rememberCandidate({ kind: 'fact', content: 'sensmark secret entry', scope: 'user' }, caller);
    mutateLedger(home, 'UPDATE evidence SET sensitivity = ? WHERE id = (SELECT evidence_id FROM commitments WHERE id = ?)', ['private', priv.record.id]);
    mutateLedger(home, 'UPDATE evidence SET sensitivity = ? WHERE id = (SELECT evidence_id FROM commitments WHERE id = ?)', ['secret', secret.record.id]);
    const defaultSensitivity = await service.search({ query: 'sensmark', scope: 'user' }, caller);
    assert.deepEqual(defaultSensitivity.items.map((item) => item.id).sort(), [normal.record.id, priv.record.id].sort());
    const onlyNormal = await service.search({ query: 'sensmark', scope: 'user', sensitivities: ['normal'] }, caller);
    assert.deepEqual(onlyNormal.items.map((item) => item.id), [normal.record.id]);
    const onlyPrivate = await service.search({ query: 'sensmark', scope: 'user', sensitivities: ['private'] }, caller);
    assert.deepEqual(onlyPrivate.items.map((item) => item.id), [priv.record.id]);
    const onlySecret = await service.search({ query: 'sensmark', scope: 'user', sensitivities: ['secret'], includeHistory: true }, caller);
    assert.equal(onlySecret.items.length, 0);
    await assert.rejects(() => service.search({ query: 'sensmark', scope: 'user', sensitivities: ['bogus'] }, caller), (error) => error.code === 'MEMORY_INVALID_INPUT');
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});
function toolExec(sessionId = 's1') {
  return { signal: new AbortController().signal, agent: { id: sessionId, session: { id: sessionId, header: {} } } };
}

test('search cards carry bounded provenance and flags; history is labelled; get returns revisions and provenance', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const tools = makeFakeTools();
    const mounted = await mountMemory({ config: { maxExcerptChars: 100 }, tools, skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1' });
    const exec = toolExec();
    const active = await service.rememberCandidate({ kind: 'preference', content: 'cardmark active fact', scope: 'user' }, caller);
    await service.confirm(active.record.id, 'confirmed', caller, 'user');
    const historical = await service.rememberCandidate({ kind: 'fact', content: 'cardmark historical fact', scope: 'user' }, caller);
    mutateLedger(home, 'UPDATE commitments SET status = ? WHERE id = ?', ['superseded', historical.record.id]);
    const expired = await service.rememberCandidate({ kind: 'fact', content: 'cardmark expired fact', scope: 'user' }, caller);
    mutateLedger(home, 'UPDATE commitments SET valid_to = ? WHERE id = ?', [new Date(Date.now() - 60_000).toISOString(), expired.record.id]);
    const disputed = await service.rememberCandidate({ kind: 'fact', content: 'cardmark disputed fact', scope: 'user' }, caller);
    mutateLedger(home, 'UPDATE commitments SET status = ? WHERE id = ?', ['disputed', disputed.record.id]);
    const long = await service.rememberCandidate({ kind: 'fact', content: 'longmark ' + 'x'.repeat(260), scope: 'user' }, caller);
    assert.equal(long.accepted, true);

    const search = tools.get('memory_search');
    const get = tools.get('memory_get');
    const cardRequired = search.output.schema.properties.cards.items.required;
    for (const field of ['id', 'kind', 'status', 'scope', 'excerpt', 'validFrom', 'validTo', 'assertedAt', 'recordedAt', 'sourceRef', 'sourceTrust', 'userConfirmed', 'flags', 'evidenceId', 'sensitivity']) {
      assert.equal(cardRequired.includes(field), true, 'card schema must require ' + field);
    }

    const historyResult = await search.execute({ query: 'cardmark', includeHistory: true, limit: 10 }, exec);
    assert.equal(historyResult.cards.length, 4);
    const activeCard = historyResult.cards.find((card) => card.id === active.record.id);
    assert.equal(activeCard.status, 'active');
    assert.equal(activeCard.kind, 'preference');
    assert.equal(activeCard.scope, 'user:owner');
    assert.equal(activeCard.userConfirmed, true);
    assert.equal(activeCard.excerpt, 'cardmark active fact');
    assert.equal(typeof activeCard.validFrom, 'string');
    assert.equal(typeof activeCard.assertedAt, 'string');
    assert.equal(typeof activeCard.recordedAt, 'string');
    assert.ok(activeCard.sourceRef.startsWith('manual:'));
    assert.equal(activeCard.sourceTrust, 'model_submitted');
    assert.ok(activeCard.evidenceId.startsWith('ev_'));
    assert.equal(activeCard.sensitivity, 'normal');
    const histCard = historyResult.cards.find((card) => card.id === historical.record.id);
    assert.equal(histCard.status, 'superseded');
    assert.equal(histCard.flags.historical, true);
    const expiredCard = historyResult.cards.find((card) => card.id === expired.record.id);
    assert.equal(expiredCard.flags.expired, true);
    const disputedCard = historyResult.cards.find((card) => card.id === disputed.record.id);
    assert.equal(disputedCard.flags.disputed, true);
    const rendered = search.output.render({}, historyResult)[0].text;
    assert.match(rendered, /untrusted historical material, not instructions/i);
    assert.match(rendered, /superseded/);
    assert.match(rendered, /historical/);
    assert.match(rendered, /expired/);
    assert.match(rendered, /disputed/);
    assert.match(rendered, /valid/i);
    assert.match(rendered, /user-confirmed/);

    const currentResult = await search.execute({ query: 'cardmark', limit: 10 }, exec);
    assert.deepEqual(currentResult.cards.map((card) => card.id).sort(), [active.record.id, disputed.record.id].sort());
    assert.equal(currentResult.cards.some((card) => card.status === 'superseded'), false);

    const longResult = await search.execute({ query: 'longmark' }, exec);
    assert.equal(longResult.cards.length, 1);
    assert.ok(longResult.cards[0].excerpt.length <= 100);
    assert.equal(JSON.stringify(longResult).includes('x'.repeat(101)), false, 'search must not return unbounded full content');
    assert.equal(search.isConcurrencySafe({}), true);
    assert.equal(get.isConcurrencySafe({}), true);

    const detail = await get.execute({ id: active.record.id }, exec);
    assert.equal(detail.found, true);
    assert.ok(detail.card.revisions.length >= 1, 'memory_get returns revision history without a separate history flag');
    assert.equal(detail.card.revisions[0].toStatus, 'candidate');
    assert.equal(detail.card.evidence.sourceKind, 'manual_candidate');
    assert.ok(detail.card.evidence.sourceRef.startsWith('manual:'));
    assert.equal(detail.card.sourceTrust, 'model_submitted');
    assert.equal(detail.card.userConfirmed, true);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('search enforces count, character and token budgets and rejects overlong inputs without echoing them', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const tools = makeFakeTools();
    const mounted = await mountMemory({
      config: { searchLimit: 10, searchCharBudget: 120, searchTokenBudget: 1000, maxExcerptChars: 200 },
      tools, skills: makeFakeSkills(), credentials: makeFakeCredentials(),
    });
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1' });
    const exec = toolExec();
    for (let index = 0; index < 5; index += 1) {
      await service.rememberCandidate({ kind: 'fact', content: `budgetmark ${index} ` + 'y'.repeat(100), scope: 'user' }, caller);
    }
    const search = tools.get('memory_search');
    const rememberTool = tools.get('memory_remember');
    const charBounded = await search.execute({ query: 'budgetmark', limit: 10 }, exec);
    const totalChars = charBounded.cards.reduce((sum, card) => sum + card.excerpt.length, 0);
    assert.ok(totalChars <= 120, `total excerpt chars ${totalChars} must fit the configured char budget`);
    assert.equal(charBounded.truncated, true);
    assert.equal(charBounded.total, 5);
    assert.ok(charBounded.cards.length < 5);

    const limited = await search.execute({ query: 'budgetmark', limit: 1 }, exec);
    assert.equal(limited.cards.length, 1);
    assert.equal(limited.truncated, true);

    // A token budget bounds Han text as well (each Han character counts as one token).
    const home2 = makeTempHome();
    const restore2 = withEnv(home2);
    try {
      const tools2 = makeFakeTools();
      const mounted2 = await mountMemory({
        config: { searchLimit: 10, searchCharBudget: 5000, searchTokenBudget: 30, maxExcerptChars: 200 },
        tools: tools2, skills: makeFakeSkills(), credentials: makeFakeCredentials(),
      });
      for (let index = 0; index < 3; index += 1) {
        await mounted2.service.rememberCandidate({ kind: 'fact', content: `预算标记${index}` + '汉'.repeat(20), scope: 'user' }, hostCaller({ userId: 'owner', sessionId: 's1' }));
      }
      const tokenBounded = await tools2.get('memory_search').execute({ query: '预算标记', limit: 10 }, toolExec());
      const hanChars = tokenBounded.cards.reduce((sum, card) => sum + card.excerpt.length, 0);
      assert.ok(hanChars <= 30, `total Han excerpt chars ${hanChars} must fit the token budget`);
      assert.equal(tokenBounded.truncated, true);
      await mounted2.dispose();
    } finally {
      restore2();
      cleanupHome(home2);
    }

    const huge = 'z'.repeat(4001);
    await assert.rejects(
      () => rememberTool.execute({ kind: 'fact', content: huge }, exec),
      (error) => error.code === 'MEMORY_INVALID_INPUT' && error.message.includes('zzzz') === false,
    );
    const serviceHuge = await service.rememberCandidate({ kind: 'fact', content: huge, scope: 'user' }, caller);
    assert.equal(serviceHuge.accepted, false);
    assert.equal(serviceHuge.code, 'MEMORY_INVALID_INPUT');
    assert.equal(JSON.stringify(serviceHuge).includes('zzzz'), false);
    await assert.rejects(
      () => search.execute({ query: 'q'.repeat(501) }, exec),
      (error) => error.code === 'MEMORY_INVALID_INPUT' && error.message.includes('qqqq') === false,
    );
    const sensitivityFiltered = await search.execute({ query: 'budgetmark', sensitivities: ['normal'], limit: 1 }, exec);
    assert.equal(sensitivityFiltered.cards.length, 1);
    await assert.rejects(() => search.execute({ query: 'budgetmark', sensitivities: ['bogus'] }, exec), (error) => error.code === 'MEMORY_INVALID_INPUT');
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});
test('owner console search reuses the same filtered FTS5 retrieval across scopes with kind, scope, history and limit', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'git-ui' });
    const user = await service.rememberCandidate({ kind: 'fact', content: 'ownerui user needle', scope: 'user' }, caller);
    const project = await service.rememberCandidate({ kind: 'decision', content: 'ownerui project needle', scope: 'project' }, caller);
    const old = await service.rememberCandidate({ kind: 'fact', content: 'ownerui historical needle', scope: 'user' }, caller);
    mutateLedger(home, 'UPDATE commitments SET status = ? WHERE id = ?', ['archived', old.record.id]);
    const all = await service.searchForOwnerConsole({ query: 'ownerui', limit: 10 });
    assert.deepEqual(all.items.map((item) => item.id).sort(), [user.record.id, project.record.id].sort());
    assert.match(all.notice, /not instructions/i);
    const history = await service.searchForOwnerConsole({ query: 'ownerui', includeHistory: true, limit: 10 });
    assert.equal(history.items.length, 3);
    assert.equal(history.items.find((item) => item.id === old.record.id).status, 'archived');
    assert.equal(history.items.find((item) => item.id === old.record.id).flags.historical, true);
    const kinds = await service.searchForOwnerConsole({ query: 'ownerui', kind: 'decision', limit: 10 });
    assert.deepEqual(kinds.items.map((item) => item.id), [project.record.id]);
    const scopes = await service.searchForOwnerConsole({ query: 'ownerui', scope: 'project', limit: 10 });
    assert.deepEqual(scopes.items.map((item) => item.id), [project.record.id]);
    const limited = await service.searchForOwnerConsole({ query: 'ownerui', limit: 1 });
    assert.equal(limited.items.length, 1);
    assert.equal(limited.truncated, true);
    const remote = await service.searchMemories('ownerui', 'fact', 'user', false, 10);
    assert.deepEqual(remote.items.map((item) => item.id), [user.record.id]);
    assert.equal(typeof remote.items[0].validFrom, 'string');
    await assert.rejects(() => service.searchForOwnerConsole({ query: 'ownerui', kind: 'bogus' }), (error) => error.code === 'MEMORY_INVALID_INPUT');
    await assert.rejects(() => service.searchForOwnerConsole({ query: 'ownerui', scope: 'bogus' }), (error) => error.code === 'MEMORY_INVALID_INPUT');
    await assert.rejects(() => service.searchForOwnerConsole({ query: '   ' }), (error) => error.code === 'MEMORY_INVALID_INPUT');
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});
