import test from 'node:test';
import assert from 'node:assert/strict';
// DB-mechanics/fault-injection fixtures are confined to test-support/db-faults.mjs; behavioral assertions use public contracts.
import { openRawDb } from '../test-support/db-faults.mjs';
import { join } from 'node:path';
import * as sqliteVec from 'sqlite-vec';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv, hostCaller } from '../test-support/harness.mjs';

function mutateLedger(home, sql, params = []) {
  const db = openDb(home);
  try {
    db.exec('PRAGMA busy_timeout = 2000');
    db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}

function openDb(home) {
  const db = openRawDb(join(home, 'data', 'dsh-copilot-memory', 'memory.sqlite'), { allowExtension: true });
  sqliteVec.load(db);
  return db;
}

function makeProvider(model, dimension, embedFn, textVersion) {
  return {
    model,
    dimension,
    ...(textVersion === undefined ? {} : { textVersion }),
    embed(texts) { return texts.map((text) => embedFn(text)); },
  };
}

function makeMapProvider(model, dimension, table, fallback) {
  return makeProvider(model, dimension, (text) => table[text] ?? fallback ?? new Array(dimension).fill(0));
}

async function mountedAt(home) {
  const restore = withEnv(home);
  try {
    return await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
  } finally {
    restore();
  }
}

test('vec0 KNN uses fixed synthetic vectors with stable ids and real sqlite-vec after hard filters', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'git-p1' });
    const a = await service.rememberCandidate({ kind: 'fact', content: 'alpha vector kernel', scope: 'user' }, caller);
    const b = await service.rememberCandidate({ kind: 'fact', content: 'beta vector kernel', scope: 'user' }, caller);
    const c = await service.rememberCandidate({ kind: 'fact', content: 'gamma vector kernel', scope: 'user' }, caller);
    const d = await service.rememberCandidate({ kind: 'fact', content: 'delta vector kernel', scope: 'user' }, caller);
    const e = await service.rememberCandidate({ kind: 'decision', content: 'epsilon vector decision', scope: 'user' }, caller);
    const project = await service.rememberCandidate({ kind: 'fact', content: 'alpha vector project', scope: 'project' }, caller);
    assert.equal([a, b, c, d, e, project].every((entry) => entry.accepted), true);

    // Without an embedding provider the vector path is absent; FTS also misses this query, so it returns nothing.
    const beforeProvider = await service.search({ query: 'semantic-only-probe', scope: 'user' }, caller);
    assert.equal(beforeProvider.items.length, 0);
    assert.equal(service.getRetrievalStatus().vectors.active, null);

    const vectors = {
      'alpha vector kernel': [1, 0, 0],
      'beta vector kernel': [0.8, 0.6, 0],
      'gamma vector kernel': [0.5, 0.5, 0.5],
      'delta vector kernel': [0, 0, 1],
      'epsilon vector decision': [-1, 0, 0],
      'alpha vector project': [1, 0, 0],
      'semantic-only-probe': [1, 0, 0],
    };
    const provider = makeMapProvider('fixed-embed-v1', 3, vectors);
    await service.setEmbeddingProvider(provider);
    await service.whenExternalEmbeddingsSettled();
    const status = service.getRetrievalStatus();
    assert.equal(status.vectors.available, true);
    assert.equal(status.vectors.active.model, 'fixed-embed-v1');
    assert.equal(status.vectors.active.dimension, 3);
    assert.equal(status.vectors.active.textVersion, 'commitment.content.v1');
    assert.equal(status.vectors.fresh, 6);
    assert.equal(status.vectors.stale, 0);
    assert.equal(status.vectors.pending, 0);
    assert.equal(status.fts.available, true);
    assert.equal(status.graph.available, true);
    assert.equal(service.getStatus().retrieval.vectors.active.model, 'fixed-embed-v1');

    const entries = service.listVectorMetadata();
    assert.equal(entries.length, 6);
    assert.equal(new Set(entries.map((entry) => entry.generation)).size, 1, 'one full recompute is one generation batch');
    for (const entry of entries) {
      assert.equal(entry.model, 'fixed-embed-v1');
      assert.equal(entry.dimension, 3);
      assert.equal(entry.textVersion, 'commitment.content.v1');
      assert.equal(entry.stale, false);
      assert.match(entry.generation, /^gen_/);
      assert.match(entry.contentHash, /^[0-9a-f]{64}$/);
    }

    // The real vec0 virtual table and its metadata exist in the single ledger file (rowids were bound as BigInt).
    const db = openDb(home);
    try {
      const vecSchema = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE '%USING vec0%'").all();
      assert.equal(vecSchema.length >= 1, true, 'ledger must contain a real vec0 virtual table');
      const vecRows = db.prepare('SELECT rowid FROM commitment_vec_3 ORDER BY rowid').all();
      assert.equal(vecRows.length, 6);
      const entryRows = db.prepare('SELECT rowid, commitment_id FROM vector_entries ORDER BY rowid').all();
      assert.equal(entryRows.length, 6);
      assert.equal(vecRows.every((row) => Number.isInteger(Number(row.rowid))), true);
      // node:sqlite rejects a JS number for a vec0 rowid; BigInt binding is what makes the inserts above work.
      db.exec('CREATE VIRTUAL TABLE bigint_probe_vec USING vec0(embedding float[3])');
      assert.throws(() => db.prepare('INSERT INTO bigint_probe_vec(rowid, embedding) VALUES (?, ?)').run(1, '[0,0,0]'), /integer/i);
      db.prepare('INSERT INTO bigint_probe_vec(rowid, embedding) VALUES (?, ?)').run(1n, '[0,0,0]');
      db.exec('DROP TABLE bigint_probe_vec');
    } finally {
      db.close();
    }

    // Fixed vectors give a deterministic distance ordering with no lexical overlap in the query.
    const nearest = await service.search({ query: 'semantic-only-probe', scope: 'user', limit: 4 }, caller);
    assert.deepEqual(nearest.items.map((item) => item.id), [a.record.id, b.record.id, c.record.id, d.record.id]);
    const topTwo = await service.search({ query: 'semantic-only-probe', scope: 'user', limit: 2 }, caller);
    assert.deepEqual(topTwo.items.map((item) => item.id), [a.record.id, b.record.id]);

    // Structured filters are applied before vector ranking: scope, kind and status.
    const projectOnly = await service.search({ query: 'semantic-only-probe', scope: 'project', limit: 10 }, caller);
    assert.deepEqual(projectOnly.items.map((item) => item.id), [project.record.id]);
    const decisionOnly = await service.search({ query: 'semantic-only-probe', scope: 'user', kinds: ['decision'], limit: 10 }, caller);
    assert.deepEqual(decisionOnly.items.map((item) => item.id), [e.record.id]);
    const rejected = await service.reject(d.record.id, 'not useful', caller, 'user');
    assert.equal(rejected.ok, true);
    const current = await service.search({ query: 'semantic-only-probe', scope: 'user', limit: 10 }, caller);
    assert.equal(current.items.some((item) => item.id === d.record.id), false);
    const history = await service.search({ query: 'semantic-only-probe', scope: 'user', includeHistory: true, limit: 10 }, caller);
    assert.equal(history.items.some((item) => item.id === d.record.id), true);
    assert.equal(history.items.find((item) => item.id === d.record.id).flags.historical, true);

    // Sensitivity is a hard filter for the vector path as well.
    mutateLedger(home, 'UPDATE evidence SET sensitivity = ? WHERE id = (SELECT evidence_id FROM commitments WHERE id = ?)', ['secret', a.record.id]);
    const noSecret = await service.search({ query: 'semantic-only-probe', scope: 'user', limit: 10 }, caller);
    assert.equal(noSecret.items.some((item) => item.id === a.record.id), false);
    assert.equal(noSecret.items[0].id, b.record.id);

    // Write-side sync embeds a new commitment incrementally and keeps its stable id associated with the new rowid.
    const zeta = await service.rememberCandidate({ kind: 'fact', content: 'zeta vector kernel', scope: 'user' }, caller);
    assert.equal(zeta.accepted, true);
    await service.whenExternalEmbeddingsSettled();
    const afterWrite = service.getRetrievalStatus();
    assert.equal(afterWrite.vectors.fresh, 7);
    assert.equal(afterWrite.vectors.pending, 0);
    const zetaEntries = service.listVectorMetadata().filter((entry) => entry.commitmentId === zeta.record.id);
    assert.equal(zetaEntries.length, 1);
    assert.equal(zetaEntries[0].model, 'fixed-embed-v1');
    const withZeta = await service.search({ query: 'semantic-only-probe', scope: 'user', limit: 10 }, caller);
    assert.equal(withZeta.items.some((item) => item.id === zeta.record.id), true);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('switching embedding model marks old vectors stale, never mixes spaces and supports full recompute', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1' });
    const a = await service.rememberCandidate({ kind: 'fact', content: 'alpha node one', scope: 'user' }, caller);
    const b = await service.rememberCandidate({ kind: 'fact', content: 'beta node two', scope: 'user' }, caller);

    const providerA = makeMapProvider('model-a', 3, {
      'alpha node one': [1, 0, 0], 'beta node two': [0, 1, 0], 'spaceprobe': [1, 0, 0],
    });
    await service.setEmbeddingProvider(providerA);
    await service.whenExternalEmbeddingsSettled();
    const statusA = service.getRetrievalStatus();
    assert.equal(statusA.vectors.fresh, 2);
    const beforeSwitch = await service.search({ query: 'spaceprobe', scope: 'user', limit: 10 }, caller);
    assert.equal(beforeSwitch.items[0].id, a.record.id);
    const generationA = statusA.vectors.active.generation;

    // Same dimension, different model: old model-a vectors stay in the vec0 table but must be excluded.
    const providerB = makeMapProvider('model-b', 3, {
      'alpha node one': [0, 0, 1], 'beta node two': [0.95, 0.05, 0], 'spaceprobe': [1, 0, 0],
    });
    await service.setEmbeddingProvider(providerB);
    await service.whenExternalEmbeddingsSettled();
    const statusB = service.getRetrievalStatus();
    assert.equal(statusB.vectors.active.model, 'model-b');
    assert.equal(statusB.vectors.fresh, 2);
    assert.equal(statusB.vectors.stale, 2, 'old model vectors are marked stale');
    assert.equal(statusB.vectors.pending, 0);
    assert.notEqual(statusB.vectors.active.generation, generationA);
    const entriesB = service.listVectorMetadata();
    assert.equal(entriesB.filter((entry) => entry.model === 'model-a').every((entry) => entry.stale === true), true);
    assert.equal(entriesB.filter((entry) => entry.model === 'model-b').every((entry) => entry.stale === false), true);
    assert.equal(entriesB.filter((entry) => entry.model === 'model-b').every((entry) => entry.generation === statusB.vectors.active.generation), true);
    const afterSwitch = await service.search({ query: 'spaceprobe', scope: 'user', limit: 10 }, caller);
    assert.deepEqual(afterSwitch.items.map((item) => item.id), [b.record.id, a.record.id], 'old model-a nearest vector must not win');
    const ownerConsole = await service.searchForOwnerConsole({ query: 'spaceprobe', limit: 10 });
    assert.equal(ownerConsole.items[0].id, b.record.id, 'owner console search reuses the same hybrid vector space filter');

    // Different dimension: a new vec0 table is used; old-dimension metadata stays stale and is never queried.
    const providerC = makeMapProvider('model-c', 4, {
      'alpha node one': [0, 0, 0, 1], 'beta node two': [0.9, 0.1, 0, 0], 'spaceprobe': [1, 0, 0, 0],
    });
    await service.setEmbeddingProvider(providerC);
    await service.whenExternalEmbeddingsSettled();
    const statusC = service.getRetrievalStatus();
    assert.equal(statusC.vectors.active.model, 'model-c');
    assert.equal(statusC.vectors.active.dimension, 4);
    assert.equal(statusC.vectors.fresh, 2);
    assert.equal(statusC.vectors.stale, 4);
    const afterDimSwitch = await service.search({ query: 'spaceprobe', scope: 'user', limit: 10 }, caller);
    assert.deepEqual(afterDimSwitch.items.map((item) => item.id), [b.record.id, a.record.id]);
    const generationC = statusC.vectors.active.generation;
    const recomputed = await service.recomputeVectors();
    assert.equal(recomputed.vectors.fresh, 2);
    assert.equal(recomputed.vectors.pending, 0);
    assert.equal(recomputed.vectors.stale, 4);
    assert.notEqual(recomputed.vectors.active.generation, generationC, 'full recompute starts a new generation batch');
    const dim4 = service.listVectorMetadata().filter((entry) => entry.dimension === 4);
    assert.equal(dim4.length, 2);
    assert.equal(dim4.every((entry) => entry.generation === recomputed.vectors.active.generation && entry.stale === false), true);

    // Invalid provider configuration is a stable public error; the previous space remains configured.
    await assert.rejects(() => service.setEmbeddingProvider({ model: '', dimension: 3, embed: () => [] }), (error) => error.code === 'MEMORY_INVALID_INPUT');
    assert.equal(service.getRetrievalStatus().vectors.active.model, 'model-c');
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('bounded graph expansion follows typed edges with relation filter, depth budget and cycle detection', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'git-p1' });
    const a = await service.rememberCandidate({ kind: 'fact', content: 'graphroot anchor alpha', scope: 'user' }, caller);
    const b = await service.rememberCandidate({ kind: 'fact', content: 'graph node beta', scope: 'user' }, caller);
    const c = await service.rememberCandidate({ kind: 'fact', content: 'graph node gamma', scope: 'user' }, caller);
    const d = await service.rememberCandidate({ kind: 'fact', content: 'graph node delta', scope: 'user' }, caller);
    const e = await service.rememberCandidate({ kind: 'fact', content: 'graph node epsilon', scope: 'user' }, caller);
    const f = await service.rememberCandidate({ kind: 'fact', content: 'graph node zeta', scope: 'user' }, caller);
    const foreign = await service.rememberCandidate({ kind: 'fact', content: 'graph node foreign', scope: 'project' }, caller);
    const g = await service.rememberCandidate({ kind: 'fact', content: 'topicmark alpha', scope: 'user' }, caller);
    const h = await service.rememberCandidate({ kind: 'fact', content: 'topich beta', scope: 'user' }, caller);
    const ids = { a: a.record.id, b: b.record.id, c: c.record.id, d: d.record.id, e: e.record.id, f: f.record.id, g: g.record.id, h: h.record.id };

    await service.relate({ fromId: ids.a, relation: 'references', toId: ids.b }, caller);
    await service.relate({ fromId: ids.b, relation: 'depends_on', toId: ids.c }, caller);
    await service.relate({ fromId: ids.c, relation: 'references', toId: ids.d }, caller);
    await service.relate({ fromId: ids.b, relation: 'mentions', toId: ids.e }, caller);
    await service.relate({ fromId: ids.e, relation: 'depends_on', toId: ids.f }, caller);
    await service.relate({ fromId: ids.f, relation: 'depends_on', toId: ids.b }, caller); // cycle f -> b
    await service.relate({ fromId: ids.a, relation: 'references', toId: foreign.record.id }, caller);
    await service.relate({ fromId: ids.g, relation: 'about', toId: 'entity:topic' }, caller);
    await service.relate({ fromId: ids.h, relation: 'about', toId: 'entity:topic' }, caller);
    const relations = service.listRelations(caller);
    assert.equal(relations.length, 9);
    assert.equal(relations.some((relation) => relation.toId === 'entity:topic'), true);

    const search = async (options) => (await service.search({ query: 'graphroot', scope: 'user', limit: 20, ...options }, caller)).items.map((item) => item.id);
    assert.deepEqual(await search({ graphDepth: 0 }), [ids.a]);
    assert.deepEqual((await search({ graphDepth: 1 })).sort(), [ids.a, ids.b].sort());
    assert.deepEqual((await search({ graphDepth: 2 })).sort(), [ids.a, ids.b, ids.c, ids.e, ids.f].sort());
    const depth3 = await search({ graphDepth: 3 });
    assert.deepEqual([...depth3].sort(), [ids.a, ids.b, ids.c, ids.d, ids.e, ids.f].sort());
    assert.equal(new Set(depth3).size, depth3.length, 'cycle f -> b must not duplicate results');
    assert.equal(depth3.includes(foreign.record.id), false, 'hard scope filter applies to graph-expanded nodes');
    assert.equal((await search({ graphDepth: 3, relations: ['references'] })).sort().join(','), [ids.a, ids.b].sort().join(','));
    assert.deepEqual((await search({ graphDepth: 2, relations: ['references', 'depends_on'] })).sort(), [ids.a, ids.b, ids.c, ids.f].sort());
    assert.equal((await search({ graphDepth: 3, relations: [] })).length, 1, 'empty relation filter disables traversal');

    // Entity nodes bridge commitments without themselves becoming result cards.
    const entityDepth1 = await service.search({ query: 'topicmark', scope: 'user', graphDepth: 1, limit: 20 }, caller);
    assert.deepEqual(entityDepth1.items.map((item) => item.id), [ids.g]);
    const entityDepth2 = await service.search({ query: 'topicmark', scope: 'user', graphDepth: 2, limit: 20 }, caller);
    assert.deepEqual(entityDepth2.items.map((item) => item.id).sort(), [ids.g, ids.h].sort());

    // A caller without the project scope does not see the cross-scope relation and cannot add one.
    const userOnly = hostCaller({ userId: 'owner', sessionId: 's1' });
    assert.equal(service.listRelations(userOnly).some((relation) => relation.toId === foreign.record.id), false);
    await assert.rejects(() => service.relate({ fromId: ids.a, relation: 'references', toId: foreign.record.id }, userOnly), (error) => error.code === 'MEMORY_NOT_FOUND');
    await assert.rejects(() => service.relate({ fromId: ids.a, relation: 'Bad Relation', toId: ids.b }, caller), (error) => error.code === 'MEMORY_INVALID_INPUT');
    await assert.rejects(() => service.search({ query: 'graphroot', scope: 'user', graphDepth: 4 }, caller), (error) => error.code === 'MEMORY_INVALID_INPUT');
    await assert.rejects(() => service.search({ query: 'graphroot', scope: 'user', relations: ['Bad Relation'] }, caller), (error) => error.code === 'MEMORY_INVALID_INPUT');
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('graph expansion stays bounded on a dense cycle and respects the depth budget', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1' });
    const nodes = [];
    for (let index = 0; index < 40; index += 1) {
      const created = await service.rememberCandidate({ kind: 'fact', content: index === 0 ? 'ringroot anchor' : `ringnode ${index}`, scope: 'user' }, caller);
      nodes.push(created.record.id);
    }
    for (let index = 0; index < nodes.length; index += 1) {
      await service.relate({ fromId: nodes[index], relation: 'next', toId: nodes[(index + 1) % nodes.length] }, caller);
    }
    const result = await service.search({ query: 'ringroot', scope: 'user', limit: 20, graphDepth: 3 }, caller);
    assert.equal(result.items[0].id, nodes[0]);
    assert.equal(result.items.length, 7, 'a 40-node ring reaches only 2 nodes per hop within depth 3');
    assert.equal(new Set(result.items.map((item) => item.id)).size, result.items.length);
    const filtered = await service.search({ query: 'ringroot', scope: 'user', limit: 20, graphDepth: 3, relations: ['next'] }, caller);
    assert.equal(filtered.items.length, 7);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('local fusion dedupes multi-path hits and calibrates source trust and freshness', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1' });
    const both = await service.rememberCandidate({ kind: 'fact', content: 'fusionmark needle both', scope: 'user' }, caller);
    const ftsOnly = await service.rememberCandidate({ kind: 'fact', content: 'fusionmark needle fts', scope: 'user' }, caller);
    const vecOnly = await service.rememberCandidate({ kind: 'fact', content: 'unrelated lexical text', scope: 'user' }, caller);
    const related = await service.rememberCandidate({ kind: 'fact', content: 'graphlinked neighbor node', scope: 'user' }, caller);
    await service.relate({ fromId: both.record.id, relation: 'references', toId: related.record.id }, caller);
    // Enough fillers that the vec0 top-k candidate window excludes a far lexical-only hit and the graph-only node.
    for (let index = 0; index < 55; index += 1) {
      await service.rememberCandidate({ kind: 'fact', content: `filler token ${index}`, scope: 'user' }, caller);
    }
    const provider = makeProvider('fusion-model', 3, (text) => {
      if (text === 'fusionmark needle both') return [1, 0, 0];
      if (text === 'fusionmark needle fts') return [0, 0, 1];
      if (text === 'unrelated lexical text') return [0.95, 0.05, 0];
      if (text === 'fusionmark needle') return [1, 0, 0];
      if (text.startsWith('filler token ')) {
        const index = Number(text.slice('filler token '.length));
        return [0.98, 0.05 + 0.003 * index, 0];
      }
      return [0, 0, 1];
    });
    await service.setEmbeddingProvider(provider);
    await service.whenExternalEmbeddingsSettled();
    const fused = await service.search({ query: 'fusionmark needle', scope: 'user', limit: 20 }, caller);
    assert.equal(fused.items.length, 20);
    assert.equal(new Set(fused.items.map((item) => item.id)).size, 20, 'the same commitment is returned once even when several paths hit it');
    assert.equal(fused.items[0].id, both.record.id, 'a hit found by both FTS and vector RRF outranks single-path hits');
    assert.equal(fused.items.some((item) => item.id === ftsOnly.record.id), true);
    assert.equal(fused.items.some((item) => item.id === vecOnly.record.id), true);
    assert.equal(fused.items.some((item) => item.id === related.record.id), true, 'graph expansion adds the related node alongside FTS and vector hits');

    // Source calibration: a user-direct captured draft outranks a model-submitted draft with the same lexical shape.
    await service.ingestTurn({
      runKey: 'trust-run-1',
      sessionId: 's1',
      turn: 1,
      candidates: [
        { kind: 'fact', content: 'trustmark model entry', scopeType: 'session', seq: 1, messageId: 'm1', eventTime: Date.now(), sourceTrust: 'model_submitted' },
        { kind: 'fact', content: 'trustmark direct entry', scopeType: 'session', seq: 2, messageId: 'm2', eventTime: Date.now(), sourceTrust: 'user_direct' },
      ],
    });
    const sessionCaller = hostCaller({ userId: 'owner', sessionId: 's1' });
    const trusted = await service.search({ query: 'trustmark', scope: 'session', limit: 10 }, sessionCaller);
    assert.equal(trusted.items.length, 2);
    assert.equal(trusted.items[0].sourceTrust, 'user_direct', 'trusted source outranks model_submitted');

    // Freshness calibration: a much older record loses its lexical-rank edge to a fresh record.
    await service.setEmbeddingProvider(undefined);
    const old = await service.rememberCandidate({ kind: 'fact', content: 'freshmark old policy', scope: 'user' }, caller);
    const fresh = await service.rememberCandidate({ kind: 'fact', content: 'freshmark new policy', scope: 'user' }, caller);
    mutateLedger(home, 'UPDATE commitments SET updated_at = ? WHERE id = ?', [new Date(Date.now() - 400 * 86_400_000).toISOString(), old.record.id]);
    const freshness = await service.search({ query: 'freshmark old', scope: 'user', limit: 10 }, caller);
    assert.equal(freshness.items.length, 2);
    assert.equal(freshness.items[0].id, fresh.record.id, 'freshness calibration lifts the newer record above an older lexical hit');
    assert.equal(freshness.items[1].id, old.record.id);

    // candidate / disputed / stale labels are preserved on the fused result cards.
    const disputed = await service.rememberCandidate({ kind: 'fact', content: 'labelmark disputed entry', scope: 'user' }, caller);
    mutateLedger(home, 'UPDATE commitments SET status = ? WHERE id = ?', ['disputed', disputed.record.id]);
    const candidate = await service.rememberCandidate({ kind: 'fact', content: 'labelmark candidate entry', scope: 'user' }, caller);
    const labels = await service.search({ query: 'labelmark', scope: 'user', limit: 10 }, caller);
    assert.equal(labels.items.find((item) => item.id === disputed.record.id).flags.disputed, true);
    assert.equal(labels.items.find((item) => item.id === candidate.record.id).flags.candidate, true);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('model switch with a failing embedder falls back to lexical/graph and flags stale vectors', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1' });
    const a = await service.rememberCandidate({ kind: 'fact', content: 'stalemark alpha record', scope: 'user' }, caller);
    const b = await service.rememberCandidate({ kind: 'fact', content: 'stalemark beta record', scope: 'user' }, caller);
    const providerA = makeMapProvider('stale-model-a', 2, {
      'stalemark alpha record': [1, 0], 'stalemark beta record': [0, 1], 'staleprobe': [1, 0],
    });
    await service.setEmbeddingProvider(providerA);
    await service.whenExternalEmbeddingsSettled();
    const working = await service.search({ query: 'stalemark', scope: 'user', limit: 10 }, caller);
    assert.equal(working.items.length, 2);
    assert.equal(working.items.every((item) => item.flags.stale === false), true);

    const failingProvider = makeProvider('stale-model-b', 2, () => { throw new Error('embedding endpoint down'); });
    await service.setEmbeddingProvider(failingProvider);
    await service.whenExternalEmbeddingsSettled();
    const failedStatus = service.getRetrievalStatus();
    assert.equal(failedStatus.vectors.active.model, 'stale-model-b');
    assert.equal(failedStatus.vectors.fresh, 0);
    assert.equal(failedStatus.vectors.pending, 2);
    assert.equal(failedStatus.vectors.stale, 2);
    assert.equal(typeof failedStatus.vectors.error, 'string');

    // Old model vectors are stale and excluded: a vector-only probe finds nothing, FTS still works with stale flags.
    const probe = await service.search({ query: 'staleprobe', scope: 'user', limit: 10 }, caller);
    assert.equal(probe.items.length, 0);
    const lexical = await service.search({ query: 'stalemark', scope: 'user', limit: 10 }, caller);
    assert.equal(lexical.items.length, 2);
    assert.equal(lexical.items.every((item) => item.flags.stale === true), true);

    // Retrying with a working provider of the same model completes pending vectors; stale old-model rows stay stale.
    const repaired = makeMapProvider('stale-model-b', 2, {
      'stalemark alpha record': [1, 0], 'stalemark beta record': [0, 1], 'staleprobe': [1, 0],
    });
    await service.setEmbeddingProvider(repaired);
    await service.whenExternalEmbeddingsSettled();
    const repairedStatus = service.getRetrievalStatus();
    assert.equal(repairedStatus.vectors.fresh, 2);
    assert.equal(repairedStatus.vectors.pending, 0);
    assert.equal(repairedStatus.vectors.stale, 2);
    assert.equal(repairedStatus.vectors.error, undefined);
    const refreshed = await service.search({ query: 'stalemark', scope: 'user', limit: 10 }, caller);
    assert.equal(refreshed.items.every((item) => item.flags.stale === false), true);
    const vectorOnly = await service.search({ query: 'staleprobe', scope: 'user', limit: 10 }, caller);
    assert.deepEqual(vectorOnly.items.map((item) => item.id), [a.record.id, b.record.id]);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('rebuild restores FTS, vector and graph indexes from the ledger without damaging it on failure', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1' });
    const a = await service.rememberCandidate({ kind: 'fact', content: 'rebuild alpha anchor', scope: 'user' }, caller);
    const b = await service.rememberCandidate({ kind: 'fact', content: 'rebuild beta linked', scope: 'user' }, caller);
    await service.relate({ fromId: a.record.id, relation: 'references', toId: b.record.id }, caller);
    const provider = makeMapProvider('rebuild-model', 2, {
      'rebuild alpha anchor': [1, 0], 'rebuild beta linked': [0, 1], 'rebuildprobe': [1, 0],
    });
    await service.setEmbeddingProvider(provider);
    await service.whenExternalEmbeddingsSettled();
    const vectorBaseline = await service.search({ query: 'rebuildprobe', scope: 'user', limit: 10 }, caller);
    assert.deepEqual(vectorBaseline.items.map((item) => item.id), [a.record.id, b.record.id]);
    const graphBaseline = await service.search({ query: 'rebuild alpha anchor', scope: 'user', limit: 10 }, caller);
    assert.deepEqual(graphBaseline.items.map((item) => item.id).sort(), [a.record.id, b.record.id].sort());
    const countsBefore = { ...service.getStatus().counts };
    const ledgerDb = openDb(home);
    let ledgerBefore;
    try {
      ledgerBefore = ledgerDb.prepare('SELECT (SELECT COUNT(*) FROM evidence) AS evidence, (SELECT COUNT(*) FROM commitment_revisions) AS revisions').get();
    } finally { ledgerDb.close(); }

    // Destroy every derived index while leaving the authoritative ledger untouched.
    mutateLedger(home, 'DROP TABLE commitment_fts');
    mutateLedger(home, 'DELETE FROM graph_edges');
    mutateLedger(home, 'DROP TABLE commitment_vec_2');
    mutateLedger(home, 'DELETE FROM vector_entries');
    const report = await service.rebuildRetrievalIndex();
    assert.equal(report.fts.ok, true);
    assert.equal(report.fts.indexed, 2);
    assert.equal(report.graph.ok, true);
    assert.equal(report.graph.edges >= 2, true);
    assert.equal(report.vectors.ok, true);
    assert.equal(report.vectors.skipped, false);
    assert.equal(report.vectors.indexed, 2);
    assert.equal(report.ledgerIntact, true);
    assert.deepEqual({ ...service.getStatus().counts }, countsBefore);
    const ledgerDbAfter = openDb(home);
    try {
      const ledgerAfter = ledgerDbAfter.prepare('SELECT (SELECT COUNT(*) FROM evidence) AS evidence, (SELECT COUNT(*) FROM commitment_revisions) AS revisions').get();
      assert.deepEqual(ledgerAfter, ledgerBefore);
    } finally { ledgerDbAfter.close(); }
    const vectorRestored = await service.search({ query: 'rebuildprobe', scope: 'user', limit: 10 }, caller);
    assert.deepEqual(vectorRestored.items.map((item) => item.id), [a.record.id, b.record.id]);
    const graphRestored = await service.search({ query: 'rebuild alpha anchor', scope: 'user', limit: 10 }, caller);
    assert.deepEqual(graphRestored.items.map((item) => item.id).sort(), [a.record.id, b.record.id].sort());

    // A failing vector recompute must not touch the ledger, and FTS/graph still rebuild independently.
    const failingProvider = makeProvider('rebuild-model', 2, () => { throw new Error('embedding offline'); });
    await service.setEmbeddingProvider(failingProvider);
    await service.whenExternalEmbeddingsSettled();
    mutateLedger(home, 'CREATE TRIGGER graph_edges_fail BEFORE INSERT ON graph_edges BEGIN SELECT RAISE(ABORT, \'graph insert blocked\'); END');
    const failingReport = await service.rebuildRetrievalIndex();
    assert.equal(failingReport.fts.ok, true);
    assert.equal(failingReport.graph.ok, false);
    assert.equal(typeof failingReport.graph.error, 'string');
    assert.equal(failingReport.vectors.ok, false);
    assert.equal(typeof failingReport.vectors.error, 'string');
    assert.equal(failingReport.ledgerIntact, true);
    assert.deepEqual({ ...service.getStatus().counts }, countsBefore);
    const ledgerDbAfterFailure = openDb(home);
    try {
      const ledgerAfter = ledgerDbAfterFailure.prepare('SELECT (SELECT COUNT(*) FROM evidence) AS evidence, (SELECT COUNT(*) FROM commitment_revisions) AS revisions').get();
      assert.deepEqual(ledgerAfter, ledgerBefore);
    } finally { ledgerDbAfterFailure.close(); }
    // The graph rebuild transaction rolled back, so the previous derived edges remain usable.
    const graphAfterFailure = await service.search({ query: 'rebuild alpha anchor', scope: 'user', limit: 10 }, caller);
    assert.deepEqual(graphAfterFailure.items.map((item) => item.id).sort(), [a.record.id, b.record.id].sort());

    // Recover: drop the failing trigger, repair the provider, rebuild again.
    mutateLedger(home, 'DROP TRIGGER graph_edges_fail');
    await service.setEmbeddingProvider(provider);
    await service.whenExternalEmbeddingsSettled();
    const recovered = await service.rebuildRetrievalIndex();
    assert.equal(recovered.fts.ok, true);
    assert.equal(recovered.graph.ok, true);
    assert.equal(recovered.vectors.ok, true);
    assert.equal(recovered.vectors.indexed, 2);
    assert.equal(recovered.ledgerIntact, true);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('missing retrieval paths stay independent: no provider, no lexical match, and broken FTS all degrade safely', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1' });
    const seed = await service.rememberCandidate({ kind: 'fact', content: 'pathprobe seed', scope: 'user' }, caller);
    const linked = await service.rememberCandidate({ kind: 'fact', content: 'pathlink neighbor', scope: 'user' }, caller);
    await service.relate({ fromId: seed.record.id, relation: 'references', toId: linked.record.id }, caller);

    // No embedding provider: FTS + graph still work.
    const noProvider = await service.search({ query: 'pathprobe', scope: 'user', limit: 10 }, caller);
    assert.deepEqual(noProvider.items.map((item) => item.id).sort(), [seed.record.id, linked.record.id].sort());
    assert.equal(service.getRetrievalStatus().vectors.active, null);

    // Provider configured but query embedding throws: lexical + graph still work.
    const flaky = makeProvider('flaky-model', 2, (text) => {
      if (text === 'pathprobe') throw new Error('query embedding failed');
      return [1, 0];
    });
    await service.setEmbeddingProvider(flaky);
    await service.whenExternalEmbeddingsSettled();
    const degradedQuery = await service.search({ query: 'pathprobe', scope: 'user', limit: 10 }, caller);
    assert.deepEqual(degradedQuery.items.map((item) => item.id).sort(), [seed.record.id, linked.record.id].sort());

    // Break the FTS virtual table into a wrong-schema object: lexical fallback still seeds graph, vector path works.
    mutateLedger(home, 'DROP TABLE commitment_fts');
    mutateLedger(home, 'CREATE TABLE commitment_fts (bogus TEXT)');
    const brokenFts = await service.search({ query: 'pathprobe', scope: 'user', limit: 10 }, caller);
    assert.equal(brokenFts.items.some((item) => item.id === seed.record.id), true);
    assert.equal(brokenFts.items.some((item) => item.id === linked.record.id), true);
    const vectorOnly = await service.search({ query: 'pathprobe', scope: 'user', limit: 10 }, caller);
    assert.equal(vectorOnly.items.some((item) => item.id === seed.record.id), true);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});
