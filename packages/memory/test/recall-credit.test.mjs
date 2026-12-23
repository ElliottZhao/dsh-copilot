import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { assertSupportedJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import { MEMORY_USE_WEIGHTS, allocateMemoryCredit, computeUseWeight } from '../dist/index.js';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv, admitProvisional, hostCaller,
} from '../test-support/harness.mjs';

const RECALL_SURFACES = ['auto_card', 'memory_search', 'memory_get', 'memory_reflect', 'page', 'observation', 'skill'];

async function mountCredit(options = {}) {
  const home = makeTempHome();
  const restore = withEnv(home);
  const repo = join(home, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  const tools = makeFakeTools();
  const mounted = await mountMemory({
    config: { embeddingEnabled: false, rerankEnabled: false, externalInference: false, ...(options.config ?? {}) },
    tools, skills: makeFakeSkills(), credentials: makeFakeCredentials(),
  });
  return { home, restore, repo, tools, ...mounted };
}

async function seedActive(service, content, kind = 'preference') {
  const candidate = await service.rememberCandidate({ kind, content, scope: 'user' }, hostCaller({ userId: 'owner' }));
  assert.equal(candidate.accepted, true);
  const confirmed = await service.confirm(candidate.record.id, 'confirmed for recall-credit test', hostCaller({ userId: 'owner' }), 'user');
  assert.equal(confirmed.ok, true);
  return candidate.record.id;
}

function assertToolOutputConforms(tool, value) {
  assert.doesNotThrow(() => assertSupportedJsonSchema(tool.output.schema), `${tool.name} output schema must be supported`);
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, value, 'value'), [], `${tool.name} output must conform to its declared schema`);
}

test('all seven recall surfaces record versioned receipts with hashed query and readable explanations', async () => {
  const h = await mountCredit();
  try {
    const receipts = [];
    for (const [index, surface] of RECALL_SURFACES.entries()) {
      const rawQuery = `why-selected:${surface}:private prompt text`;
      const receipt = h.service.recordRecallReceipt({
        surface, taskId: 'task-receipts', sessionId: 'sess-receipts', turn: 2, step: index + 1,
        query: rawQuery, policyVersion: 'recall-policy/test',
        injected: [{
          logicalId: `lg-${index}`, versionId: `ver-${index}`, recordKind: 'commitment',
          rank: 1, score: 0.9, tokens: 12, region: 'body', renderedChars: 48,
        }],
        renderedChars: 48, budgetChars: 240,
      });
      assert.match(receipt.recallEventId, /^recall_/);
      assert.equal(receipt.surface, surface);
      assert.equal(receipt.step, index + 1);
      assert.equal(receipt.policyVersion, 'recall-policy/test');
      assert.equal(receipt.query, undefined, 'raw query is never stored on the receipt');
      assert.match(receipt.queryHash, /^[0-9a-f]{64}$/);
      assert.notEqual(receipt.queryHash, rawQuery);
      assert.equal(receipt.injected.length, 1);
      assert.equal(receipt.injected[0].versionId, `ver-${index}`);
      assert.equal(receipt.renderedChars, 48);
      assert.equal(receipt.budgetChars, 240);
      receipts.push(receipt);
    }
    assert.equal(h.service.listRecallReceipts({ taskId: 'task-receipts' }).length, 7);
    const payload = h.service.getRecallReceipt(receipts[3].recallEventId);
    assert.equal(payload.recallEventId, receipts[3].recallEventId);
    assert.equal(payload.surface, 'memory_reflect');
    assert.equal(payload.items.length, 1);
    assert.equal(payload.items[0].logicalId, 'lg-3');
    assert.equal(payload.items[0].versionId, 'ver-3');
    assert.equal(payload.items[0].readExpanded, false);
    assert.equal(payload.items[0].cited, false);
    assert.equal(payload.items[0].applied, false);
    assert.equal(payload.items[0].lastOutcome, null);
    assert.match(payload.explanation.whySelected, /memory_reflect/);
    assert.match(payload.explanation.whySelected, /recall-policy\/test/);
    assert.match(payload.explanation.whySelected, /rank=1/);
    assert.equal(JSON.stringify(payload).includes('why-selected:memory_reflect:private prompt text'), false, 'query text never comes back through the receipt API');
    assert.equal(h.service.getRecallReceipt('recall_missing'), undefined);
    assert.throws(() => h.service.recordRecallReceipt({ surface: 'bogus', injected: [] }), (error) => error.code === 'MEMORY_INVALID_INPUT');
    assert.throws(() => h.service.recordRecallReceipt({ surface: 'skill', injected: [{ logicalId: 'x' }] }), (error) => error.code === 'MEMORY_INVALID_INPUT');
  } finally {
    await h.dispose(); h.restore(); cleanupHome(h.home);
  }
});

test('auto card, memory_search and memory_get record only rendered receipts with versions and recallEventId', async () => {
  const h = await mountCredit({ config: { recallLimit: 10 } });
  try {
    const ids = [];
    for (let index = 0; index < 6; index += 1) {
      ids.push(await seedActive(h.service, `RECALL_SURFACE_MARKER seed-${index} ${'x'.repeat(520)}`));
    }
    const session = { id: 'session-surface', header: { cwd: h.repo } };
    const agent = { id: 'session-surface', session };
    const input = {
      id: 'user-surface-1', role: 'user',
      content: [{ type: 'text', text: 'RECALL_SURFACE_MARKER please continue' }],
      source: { kind: 'user' },
    };
    const decision = await h.ctx.waterfall('agent/pre-step', {
      agent, messages: [input], turn: 1, step: 1,
      signal: new AbortController().signal, modelSelection: { provider: 'test', model: 'test' },
    }, async () => ({ kind: 'enter', messages: [input], startsRequestSeries: true }));
    assert.equal(decision.messages.length, 2);
    const cardMessage = decision.messages[1];
    assert.equal(cardMessage.source.kind, 'copilot-memory');
    assert.equal(cardMessage.source.form, 'recall');
    assert.match(cardMessage.source.recallEventId, /^recall_/);
    const cardText = cardMessage.content[0].text;
    const autoReceipt = h.service.getRecallReceipt(cardMessage.source.recallEventId);
    assert.equal(autoReceipt.surface, 'auto_card');
    assert.equal(autoReceipt.turn, 1);
    assert.equal(autoReceipt.step, 1);
    assert.equal(autoReceipt.budgetChars, 2400);
    assert.equal(autoReceipt.renderedChars, cardText.length);
    assert.ok(autoReceipt.renderedChars <= 2400);
    assert.ok(autoReceipt.injected.length >= 1);
    assert.ok(autoReceipt.injected.length < ids.length, 'truncated cards are not recorded as injected');
    assert.equal(autoReceipt.injected.length, autoReceipt.items.length);
    for (const [index, item] of autoReceipt.injected.entries()) {
      assert.notEqual(item.versionId, item.logicalId, 'receipts carry the true MemoryRecord versionId, not the logical id');
      assert.match(item.logicalId, /^mrec_/);
      assert.match(item.versionId, /^mver_/);
      assert.equal(item.recordKind, 'commitment');
      assert.equal(item.rank, index + 1);
      assert.ok(item.tokens > 0);
      assert.ok(cardText.includes(item.logicalId), 'every recorded injected item was actually rendered');
    }
    assert.equal(typeof autoReceipt.queryHash, 'string');
    assert.equal(autoReceipt.queryHash.length, 64);
    assert.equal(JSON.stringify(autoReceipt).includes('RECALL_SURFACE_MARKER'), false, 'receipts never store the raw query or memory text');

    const exec = { signal: new AbortController().signal, agent };
    const search = h.tools.get('memory_search');
    const get = h.tools.get('memory_get');
    const found = await search.execute({ query: 'RECALL_SURFACE_MARKER', deep: false }, exec);
    assertToolOutputConforms(search, found);
    assert.match(found.recallEventId, /^recall_/);
    assert.equal(found.cards.length > 0, true);
    for (const card of found.cards) {
      assert.notEqual(card.versionId, card.id, 'tool cards carry the true versionId');
      assert.equal(card.logicalId, card.logicalId);
      assert.match(card.logicalId, /^mrec_/);
      assert.match(card.versionId, /^mver_/);
    }
    const searchReceipt = h.service.getRecallReceipt(found.recallEventId);
    assert.equal(searchReceipt.surface, 'memory_search');
    assert.equal(searchReceipt.injected.length, found.cards.length, 'only the cards actually returned/rendered are recorded');
    assert.equal(searchReceipt.injected.length < ids.length, true);
    assert.equal(searchReceipt.budgetChars, 2400);
    assert.equal(searchReceipt.renderedChars, search.output.render({}, found)[0].text.length);
    assert.equal(searchReceipt.queryHash.length, 64);
    assert.equal(JSON.stringify(searchReceipt).includes('RECALL_SURFACE_MARKER'), false);
    for (const [index, item] of searchReceipt.injected.entries()) {
      assert.equal(item.rank, index + 1);
      assert.equal(item.recordKind, 'commitment');
      assert.equal(item.versionId, found.cards[index].versionId);
      assert.ok(item.tokens > 0);
    }

    const empty = await search.execute({ query: 'NO_SUCH_MEMORY_ZZZ', deep: false }, exec);
    assertToolOutputConforms(search, empty);
    assert.equal(empty.cards.length, 0);
    const emptyReceipt = h.service.getRecallReceipt(empty.recallEventId);
    assert.equal(emptyReceipt.surface, 'memory_search');
    assert.equal(emptyReceipt.injected.length, 0);

    const target = found.cards[0];
    const detail = await get.execute({ id: target.id }, exec);
    assertToolOutputConforms(get, detail);
    assert.equal(detail.found, true);
    assert.equal(detail.card.versionId, target.versionId);
    assert.equal(detail.card.logicalId, target.logicalId);
    assert.match(detail.recallEventId, /^recall_/);
    const getReceipt = h.service.getRecallReceipt(detail.recallEventId);
    assert.equal(getReceipt.surface, 'memory_get');
    assert.equal(getReceipt.injected.length, 1);
    assert.equal(getReceipt.injected[0].logicalId, target.logicalId);
    assert.equal(getReceipt.injected[0].versionId, target.versionId);
    assert.equal(getReceipt.renderedChars, get.output.render({}, detail)[0].text.length);
    assert.equal(getReceipt.budgetChars, null);
    assert.ok(getReceipt.injected[0].tokens > 0);

    const missing = await get.execute({ id: 'mem_absent' }, exec);
    assertToolOutputConforms(get, missing);
    assert.equal(missing.found, false);
    const missingReceipt = h.service.getRecallReceipt(missing.recallEventId);
    assert.equal(missingReceipt.surface, 'memory_get');
    assert.equal(missingReceipt.injected.length, 0);
  } finally {
    await h.dispose(); h.restore(); cleanupHome(h.home);
  }
});

test('memory_use requires a rendered id@version in this turn, memory_get expands, and cited/applied require anchors', async () => {
  const h = await mountCredit();
  try {
    const id = await seedActive(h.service, 'MEMORY_USE_MARKER: prefer pnpm scripts for checks');
    const bridged = await h.service.get(id, hostCaller({ userId: 'owner' }), { scope: 'user' });
    const lg = bridged.logicalId;
    const ver = bridged.versionId;
    const session = { id: 'session-use', header: { cwd: h.repo } };
    const agent = { id: 'session-use', session };
    const exec = { signal: new AbortController().signal, agent };
    const search = h.tools.get('memory_search');
    const get = h.tools.get('memory_get');

    // A first-ever memory_get is itself the surface exposure, not a later expansion of an earlier card.
    const direct = await get.execute({ id }, exec);
    assert.equal(direct.found, true);
    assert.equal(h.service.listMemoryUses({ logicalId: lg, versionId: ver }).length, 0);

    // Explicit searches and gets for this turn are then linked to the rendered search receipt.
    h.service.recordRecallReceipt({
      surface: 'memory_search', taskId: 'task-use', sessionId: 'session-use', turn: 3, query: 'MEMORY_USE_MARKER',
      injected: [{ logicalId: lg, versionId: ver, recordKind: 'commitment', rank: 1, tokens: 9, region: 'card' }],
      renderedChars: 64, budgetChars: 300,
    });
    const unrendered = h.service.recordMemoryUse({
      logicalId: 'lg-unrendered', versionId: 'ver-unrendered', useKind: 'read_expanded',
      taskId: 'task-use', sessionId: 'session-use', turn: 3,
    });
    assert.equal(unrendered.recorded, false);
    assert.equal(unrendered.code, 'MEMORY_USE_NOT_EXPOSED');
    const wrongVersion = h.service.recordMemoryUse({
      logicalId: lg, versionId: `${ver}-old`, useKind: 'read_expanded',
      taskId: 'task-use', sessionId: 'session-use', turn: 3,
    });
    assert.equal(wrongVersion.recorded, false);
    const nextTurn = h.service.recordMemoryUse({
      logicalId: lg, versionId: ver, useKind: 'read_expanded',
      taskId: 'task-use-4', sessionId: 'session-use', turn: 4,
    });
    assert.equal(nextTurn.recorded, false);

    const expanded = h.service.recordMemoryUse({
      logicalId: lg, versionId: ver, useKind: 'read_expanded', reporter: 'tool',
      taskId: 'task-use', sessionId: 'session-use', turn: 3,
    });
    assert.equal(expanded.recorded, true);
    assert.equal(expanded.use.reporter, 'tool');
    assert.equal(expanded.use.confidence, 1);
    assert.equal(expanded.use.selfReported, false);
    const duplicate = h.service.recordMemoryUse({
      logicalId: lg, versionId: ver, useKind: 'read_expanded', reporter: 'tool',
      taskId: 'task-use', sessionId: 'session-use', turn: 3,
    });
    assert.equal(duplicate.code, 'MEMORY_USE_ALREADY_RECORDED');
    assert.equal(h.service.listMemoryUses({ logicalId: lg, versionId: ver }).length, 1);

    assert.throws(() => h.service.recordMemoryUse({
      logicalId: lg, versionId: ver, useKind: 'cited', taskId: 'task-use', sessionId: 'session-use', turn: 3,
    }), (error) => error.code === 'MEMORY_INVALID_INPUT');
    assert.throws(() => h.service.recordMemoryUse({
      logicalId: lg, versionId: ver, useKind: 'applied', taskId: 'task-use', sessionId: 'session-use', turn: 3,
    }), (error) => error.code === 'MEMORY_INVALID_INPUT');
    const cited = h.service.recordMemoryUse({
      logicalId: lg, versionId: ver, useKind: 'cited', anchorRef: 'assistant:turn-3#msg-7', reporter: 'model',
      taskId: 'task-use', sessionId: 'session-use', turn: 3,
    });
    assert.equal(cited.recorded, true);
    assert.equal(cited.use.selfReported, true);
    assert.equal(cited.use.confidence, 0.5, 'model self-report has a lower default weight');
    const applied = h.service.recordMemoryUse({
      logicalId: lg, versionId: ver, useKind: 'applied', anchorRef: 'tool:call-9', reporter: 'host',
      taskId: 'task-use', sessionId: 'session-use', turn: 3,
    });
    assert.equal(applied.recorded, true);

    const view = h.service.getRecallReceipt(h.service.listRecallReceipts({ taskId: 'task-use' })[0].recallEventId);
    assert.equal(view.items[0].readExpanded, true);
    assert.equal(view.items[0].cited, true);
    assert.equal(view.items[0].applied, true);
    assert.equal(view.items[0].observedUse, 'applied');
    assert.equal(view.uses.length, 3);
    assert.deepEqual(view.explanation.read, [`${lg}@${ver}`]);
    assert.deepEqual(view.explanation.cited, [`${lg}@${ver}`]);
    assert.deepEqual(view.explanation.applied, [`${lg}@${ver}`]);

    // Any other recall surface can expose an id@version for use later in the same turn.
    for (const surface of ['memory_reflect', 'page', 'observation', 'skill']) {
      const lg = `lg-${surface}`;
      const ver = `ver-${surface}`;
      h.service.recordRecallReceipt({
        surface, taskId: 'task-other-surface', sessionId: 'session-use', turn: 1,
        injected: [{ logicalId: lg, versionId: ver, recordKind: 'commitment', rank: 1, tokens: 8, region: 'body' }],
        renderedChars: 20, budgetChars: null,
      });
      const use = h.service.recordMemoryUse({
        logicalId: lg, versionId: ver, useKind: 'read_expanded', reporter: 'host',
        taskId: 'task-other-surface', sessionId: 'session-use', turn: 1,
      });
      assert.equal(use.recorded, true, `${surface} exposure must make same-turn memory_use eligible`);
    }

    // The automatic memory_get flow records read_expanded only after an earlier render in the same turn.
    const found = await search.execute({ query: 'MEMORY_USE_MARKER', deep: false }, exec);
    assert.equal(found.cards.length, 1);
    const beforeGet = h.service.listMemoryUses({ sessionId: 'session-use', logicalId: lg, versionId: ver });
    const getAfterSearch = await get.execute({ id }, exec);
    assert.equal(getAfterSearch.found, true);
    const afterGet = h.service.listMemoryUses({ sessionId: 'session-use', logicalId: lg, versionId: ver });
    assert.equal(afterGet.length, beforeGet.length + 1);
    assert.equal(afterGet.at(-1).useKind, 'read_expanded');
    assert.equal(afterGet.at(-1).reporter, 'tool');
    const secondGet = await get.execute({ id }, exec);
    assert.equal(secondGet.found, true);
    assert.equal(h.service.listMemoryUses({ sessionId: 'session-use', logicalId: lg, versionId: ver }).length, afterGet.length, 'repeat get does not duplicate the weak use signal');
  } finally {
    await h.dispose(); h.restore(); cleanupHome(h.home);
  }
});

function recordExposure(service, { logicalId, versionId, taskId, tokens = 42, surface = 'memory_search' }) {
  return service.recordRecallReceipt({
    surface, taskId, sessionId: 'sess-attr', turn: 1,
    injected: [{ logicalId, versionId, recordKind: 'commitment', rank: 1, score: 0.8, tokens, region: 'card' }],
    renderedChars: 60, budgetChars: 240,
  });
}

test('recall attribution truth table separates use, effect, content truth, costFlag and memory-defect cause', async () => {
  const h = await mountCredit();
  try {
    const s = h.service;
    // Row: exposure with no observed use is unknown + costFlag; tokens are cost only.
    const r1 = recordExposure(s, { logicalId: 'lg-exposure', versionId: 'ver-exposure', taskId: 'task-exposure', tokens: 42 });
    const a1 = s.recordRecallAttribution({ recallEventId: r1.recallEventId, outcomeRef: 'out-exposure' });
    assert.equal(a1.exposure, true);
    assert.equal(a1.use.useEvidence, 'none_observed');
    assert.equal(a1.effectLabel, 'unknown');
    assert.equal(a1.effectEvidence, 'none');
    assert.deepEqual(a1.costFlag, { costFlag: true, tokens: 42, exposed: true, observedUse: false });
    assert.equal(a1.memoryDefect, false);
    assert.equal(a1.creditEligible, false);
    assert.equal(a1.weakUpdate, false);
    // Strong truth with no applied/cited use still cannot be evidential supported.
    const a1b = s.recordRecallAttribution({
      recallEventId: r1.recallEventId, outcomeRef: 'out-exposure-strong', contentTruth: 'verified_true',
      verification: { passed: true, independent: true, source: 'hard_verification', ref: 'ver-exposure-1' },
    });
    assert.equal(a1b.effectLabel, 'unknown');
    assert.equal(a1b.effectEvidence, 'none');
    assert.equal(a1b.costFlag.costFlag, true);

    // Row: applied/cited + verified_true + independent verification => supported evidential.
    const r2 = recordExposure(s, { logicalId: 'lg-supported', versionId: 'ver-supported', taskId: 'task-supported' });
    const u2 = s.recordMemoryUse({
      logicalId: 'lg-supported', versionId: 'ver-supported', useKind: 'applied', anchorRef: 'tool:run-1', reporter: 'host',
      taskId: 'task-supported', sessionId: 'sess-attr', turn: 1,
    });
    assert.equal(u2.recorded, true);
    const a2 = s.recordRecallAttribution({
      recallEventId: r2.recallEventId, outcomeRef: 'out-supported', contentTruth: 'verified_true',
      verification: { passed: true, independent: true, source: 'hard_verification', ref: 'ver-supported-1' },
    });
    assert.equal(a2.effectLabel, 'supported');
    assert.equal(a2.effectEvidence, 'evidential');
    assert.equal(a2.cause, null);
    assert.equal(a2.memoryDefect, false);
    assert.equal(a2.creditEligible, true);
    assert.equal(a2.highConfidence, true);
    assert.equal(a2.confidence, 0.9);
    assert.equal(a2.costFlag.costFlag, false);
    assert.equal(a2.use.useEvidence, 'applied');
    assert.deepEqual(a2.use.anchors, ['tool:run-1']);
    assert.equal(a2.method, 'evidential-hard-verification');
    const receipt2 = s.getRecallReceipt(r2.recallEventId);
    assert.equal(receipt2.items[0].applied, true);
    assert.equal(receipt2.items[0].lastOutcome.effectLabel, 'supported');
    assert.equal(receipt2.items[0].lastOutcome.effectEvidence, 'evidential');
    assert.equal(receipt2.items[0].lastOutcome.outcomeRef, 'out-supported');
    assert.equal(receipt2.items[0].lastOutcome.method, 'evidential-hard-verification');
    assert.deepEqual(receipt2.explanation.outcomes.map((entry) => entry.attributionId), [a2.id]);
    // cited also chains to evidential supported
    const r2c = recordExposure(s, { logicalId: 'lg-cited', versionId: 'ver-cited', taskId: 'task-cited' });
    s.recordMemoryUse({
      logicalId: 'lg-cited', versionId: 'ver-cited', useKind: 'cited', anchorRef: 'assistant:msg-4', reporter: 'host',
      taskId: 'task-cited', sessionId: 'sess-attr', turn: 1,
    });
    const a2c = s.recordRecallAttribution({
      recallEventId: r2c.recallEventId, outcomeRef: 'out-cited', contentTruth: 'verified_true',
      verification: { passed: true, independent: true, source: 'hard_verification', ref: 'ver-cited-1' },
    });
    assert.equal(a2c.effectLabel, 'supported');
    assert.equal(a2c.effectEvidence, 'evidential');

    // Row: verified_false + applied + negative independent verification => misled memory defect.
    const r3 = recordExposure(s, { logicalId: 'lg-misled', versionId: 'ver-misled', taskId: 'task-misled' });
    s.recordMemoryUse({
      logicalId: 'lg-misled', versionId: 'ver-misled', useKind: 'applied', anchorRef: 'tool:run-2', reporter: 'host',
      taskId: 'task-misled', sessionId: 'sess-attr', turn: 1,
    });
    const a3 = s.recordRecallAttribution({
      recallEventId: r3.recallEventId, outcomeRef: 'out-misled', contentTruth: 'verified_false',
      verification: { passed: false, independent: true, source: 'hard_verification', ref: 'ver-misled-1' },
    });
    assert.equal(a3.effectLabel, 'misled');
    assert.equal(a3.effectEvidence, 'evidential');
    assert.equal(a3.cause, 'false');
    assert.equal(a3.memoryDefect, true);
    assert.equal(a3.usageIssue, false);
    assert.equal(a3.creditEligible, true);
    assert.equal(a3.highConfidence, true);

    // Usage issues are recorded but never memory defects or credit eligible.
    for (const cause of ['misapplied', 'model_error', 'environment']) {
      const rc = recordExposure(s, { logicalId: `lg-${cause}`, versionId: `ver-${cause}`, taskId: `task-${cause}` });
      s.recordMemoryUse({
        logicalId: `lg-${cause}`, versionId: `ver-${cause}`, useKind: 'applied', anchorRef: `tool:${cause}`, reporter: 'host',
        taskId: `task-${cause}`, sessionId: 'sess-attr', turn: 1,
      });
      const ac = s.recordRecallAttribution({
        recallEventId: rc.recallEventId, outcomeRef: `out-${cause}`, contentTruth: 'verified_false', cause,
        verification: { passed: false, independent: true, source: 'hard_verification', ref: `ver-${cause}-1` },
      });
      assert.equal(ac.effectLabel, 'misled');
      assert.equal(ac.cause, cause);
      assert.equal(ac.memoryDefect, false);
      assert.equal(ac.usageIssue, true);
      assert.equal(ac.creditEligible, false, `${cause} must not lower memory or produce credit`);
    }
    // Memory-defect causes other than false stay eligible when supplied.
    for (const cause of ['outdated', 'overgeneralized']) {
      const rc = recordExposure(s, { logicalId: `lg-${cause}`, versionId: `ver-${cause}`, taskId: `task-${cause}` });
      s.recordMemoryUse({
        logicalId: `lg-${cause}`, versionId: `ver-${cause}`, useKind: 'applied', anchorRef: `tool:${cause}`, reporter: 'host',
        taskId: `task-${cause}`, sessionId: 'sess-attr', turn: 1,
      });
      const ac = s.recordRecallAttribution({
        recallEventId: rc.recallEventId, outcomeRef: `out-${cause}`, contentTruth: 'unverified', cause,
        effect: { design: 'randomized', estimand: 'inclusion', randomized: true, ci: [-0.5, -0.2], delta: 0.05, itt: true, n: 200 },
        executionContext: 'offline',
      });
      assert.equal(ac.effectLabel, 'misled');
      assert.equal(ac.effectEvidence, 'interventional');
      assert.equal(ac.cause, cause);
      assert.equal(ac.memoryDefect, true);
      assert.equal(ac.creditEligible, true);
    }

    // Single/non-independent verification is not evidential.
    const r4 = recordExposure(s, { logicalId: 'lg-single', versionId: 'ver-single', taskId: 'task-single' });
    s.recordMemoryUse({
      logicalId: 'lg-single', versionId: 'ver-single', useKind: 'applied', anchorRef: 'tool:single', reporter: 'host',
      taskId: 'task-single', sessionId: 'sess-attr', turn: 1,
    });
    const a4 = s.recordRecallAttribution({
      recallEventId: r4.recallEventId, outcomeRef: 'out-single', contentTruth: 'verified_true',
      verification: { passed: true, independent: false, source: 'hard_verification', ref: 'ver-single-1' },
    });
    assert.equal(a4.effectLabel, 'unknown');
    assert.equal(a4.effectEvidence, 'none');
    assert.equal(a4.creditEligible, false);
    // Failure of an unverified claim is unknown, never misled.
    const a4b = s.recordRecallAttribution({
      recallEventId: r4.recallEventId, outcomeRef: 'out-failure-unknown', contentTruth: 'unverified',
      verification: { passed: false, independent: true, source: 'hard_verification', ref: 'ver-single-2' },
    });
    assert.equal(a4b.effectLabel, 'unknown');
    assert.equal(a4b.creditEligible, false);

    // Neutral requires an adequately powered equivalence test inside +/-delta.
    const r5 = recordExposure(s, { logicalId: 'lg-neutral', versionId: 'ver-neutral', taskId: 'task-neutral' });
    s.recordMemoryUse({
      logicalId: 'lg-neutral', versionId: 'ver-neutral', useKind: 'applied', anchorRef: 'tool:neutral', reporter: 'host',
      taskId: 'task-neutral', sessionId: 'sess-attr', turn: 1,
    });
    const a5 = s.recordRecallAttribution({
      recallEventId: r5.recallEventId, outcomeRef: 'out-neutral', contentTruth: 'verified_true',
      effect: { design: 'evidential', ci: [-0.02, 0.03], delta: 0.05, mde: 0.04, power: 0.85, n: 500 },
    });
    assert.equal(a5.effectLabel, 'neutral');
    assert.equal(a5.effectEvidence, 'evidential');
    assert.equal(a5.creditEligible, false);
    assert.equal(a5.effect.ci.low, -0.02);
    assert.equal(a5.effect.power, 0.85);
    assert.equal(a5.effect.mde, 0.04);
    assert.equal(a5.effect.n, 500);
    assert.equal(a5.costFlag.costFlag, false);
    const a5u = s.recordRecallAttribution({
      recallEventId: r5.recallEventId, outcomeRef: 'out-underpowered', contentTruth: 'verified_true',
      effect: { design: 'evidential', ci: [-0.02, 0.03], delta: 0.05, mde: 0.04, power: 0.45, n: 60 },
    });
    assert.equal(a5u.effectLabel, 'unknown');
    const a5c = s.recordRecallAttribution({
      recallEventId: r5.recallEventId, outcomeRef: 'out-cross', contentTruth: 'verified_true',
      effect: { design: 'evidential', ci: [-0.08, 0.03], delta: 0.05, mde: 0.04, power: 0.9, n: 800 },
    });
    assert.equal(a5c.effectLabel, 'unknown');
    // Equivalence with no observed use cannot be neutral.
    const r5n = recordExposure(s, { logicalId: 'lg-neutral-no-use', versionId: 'ver-neutral-no-use', taskId: 'task-neutral-no-use' });
    const a5n = s.recordRecallAttribution({
      recallEventId: r5n.recallEventId, outcomeRef: 'out-neutral-no-use', contentTruth: 'verified_true',
      effect: { design: 'evidential', ci: [-0.02, 0.03], delta: 0.05, mde: 0.04, power: 0.9, n: 500 },
    });
    assert.equal(a5n.effectLabel, 'unknown');
    assert.equal(a5n.costFlag.costFlag, true);

    // Associational evidence can only pair with effectLabel=unknown.
    const r6 = recordExposure(s, { logicalId: 'lg-assoc', versionId: 'ver-assoc', taskId: 'task-assoc' });
    s.recordMemoryUse({
      logicalId: 'lg-assoc', versionId: 'ver-assoc', useKind: 'read_expanded', reporter: 'tool',
      taskId: 'task-assoc', sessionId: 'sess-attr', turn: 1,
    });
    const a6 = s.recordRecallAttribution({
      recallEventId: r6.recallEventId, outcomeRef: 'out-assoc',
      effect: { design: 'observational', estimate: 0.3, ci: [0.2, 0.4], delta: 0.05, n: 200, power: 0.99 },
    });
    assert.equal(a6.effectLabel, 'unknown');
    assert.equal(a6.effectEvidence, 'associational');
    assert.equal(a6.creditEligible, false);

    // No exposure on the receipt means no attribution can be built.
    const emptyReceipt = s.recordRecallReceipt({ surface: 'memory_search', taskId: 'task-empty', injected: [], query: 'none' });
    assert.throws(() => s.recordRecallAttribution({ recallEventId: emptyReceipt.recallEventId }), (error) => error.code === 'MEMORY_INVALID_INPUT');
    assert.throws(() => s.recordRecallAttribution({ recallEventId: r1.recallEventId, versionId: 'ver-never-rendered', logicalId: 'lg-x' }), (error) => error.code === 'MEMORY_INVALID_INPUT');
    assert.equal(s.getRecallReceipt(emptyReceipt.recallEventId).attributions.length, 0);

    // All recorded attributions are queryable by version and outcome.
    const versionAttributions = s.listRecallAttributions({ memoryVersionId: 'ver-supported' });
    assert.equal(versionAttributions.length, 1);
    assert.equal(versionAttributions[0].id, a2.id);
    assert.equal(s.listRecallAttributions({ outcomeRef: 'out-misled' })[0].id, a3.id);
  } finally {
    await h.dispose(); h.restore(); cleanupHome(h.home);
  }
});

function counterfactualInput(overrides = {}) {
  return {
    targetMemoryVersion: 'ver-cf', taskId: 'task-cf', checkpointRef: 'checkpoint:1',
    harnessVersion: 'learning-loop/1', policyConfigHash: 'a'.repeat(64), modelVersion: 'model-x',
    seed: 7, replicates: 5, resetOK: true, replayOK: true, replayFailures: 0,
    temperature: 0.2, toolSandbox: 'isolated-mock',
    taskSnapshotHash: 'b'.repeat(64), memorySnapshotHash: 'c'.repeat(64),
    outcomeDiff: 1, ci: [1, 1], writeFrozen: true, estimand: 'inclusion', design: 'paired_ablation',
    irreversibleActions: 0, effectEvidence: 'interventional', ...overrides,
  };
}

test('causal contract: estimands, ITT/IV boundaries, online no-interventional, and offline counterfactual gating', async () => {
  const h = await mountCredit();
  try {
    const s = h.service;
    // Online hard verification can never become interventional even if a caller asks for a randomized design.
    const rOnline = recordExposure(s, { logicalId: 'lg-online', versionId: 'ver-online', taskId: 'task-online' });
    s.recordMemoryUse({
      logicalId: 'lg-online', versionId: 'ver-online', useKind: 'applied', anchorRef: 'tool:online', reporter: 'host',
      taskId: 'task-online', sessionId: 'sess-attr', turn: 1,
    });
    const online = s.recordRecallAttribution({
      recallEventId: rOnline.recallEventId, outcomeRef: 'out-online', contentTruth: 'verified_true',
      verification: { passed: true, independent: true, source: 'hard_verification', ref: 'ver-online-1' },
      effect: { design: 'randomized', estimand: 'inclusion', randomized: true, ci: [0.2, 0.5], delta: 0.05, n: 100, resetOK: true, replayOK: true },
    });
    assert.equal(online.executionContext, 'online');
    assert.equal(online.effect.causal, false);
    assert.equal(online.effect.identified, false);
    assert.equal(online.effectEvidence, 'evidential');
    assert.notEqual(online.effectEvidence, 'interventional');
    assert.equal(online.effectLabel, 'supported');
    assert.equal(online.effect.targetInterpretation, 'τ_inclusion: with/without card inclusion (not do(use))');
    // Online association without a verification chain stays unknown + associational.
    const rOnline2 = recordExposure(s, { logicalId: 'lg-online2', versionId: 'ver-online2', taskId: 'task-online2' });
    const online2 = s.recordRecallAttribution({
      recallEventId: rOnline2.recallEventId, outcomeRef: 'out-online2',
      effect: { design: 'randomized', randomized: true, ci: [0.2, 0.5], delta: 0.05, n: 100, resetOK: true, replayOK: true },
    });
    assert.equal(online2.effect.causal, false);
    assert.equal(online2.effectLabel, 'unknown');
    assert.equal(online2.effectEvidence, 'associational');
    assert.notEqual(online2.effectEvidence, 'interventional');

    // Offline qualified randomized inclusion: supported interventional; default estimand is inclusion, not do(use).
    const rIncl = recordExposure(s, { logicalId: 'lg-incl', versionId: 'ver-incl', taskId: 'task-incl' });
    const incl = s.recordRecallAttribution({
      recallEventId: rIncl.recallEventId, outcomeRef: 'out-incl', executionContext: 'offline',
      effect: { design: 'randomized', randomized: true, ci: [0.2, 0.5], delta: 0.05, n: 100, itt: true },
    });
    assert.equal(incl.effect.causal, true);
    assert.equal(incl.effect.estimand, 'inclusion');
    assert.equal(incl.effect.method, 'randomized-ITT');
    assert.match(incl.effect.targetInterpretation, /τ_inclusion/);
    assert.match(incl.effect.targetInterpretation, /not do\(use\)/);
    assert.equal(incl.effectLabel, 'supported');
    assert.equal(incl.effectEvidence, 'interventional');
    assert.equal(incl.creditEligible, true);

    // τ_matched is reported separately and keeps the matched control interpretation.
    const rMatched = recordExposure(s, { logicalId: 'lg-matched', versionId: 'ver-matched', taskId: 'task-matched' });
    const matched = s.recordRecallAttribution({
      recallEventId: rMatched.recallEventId, outcomeRef: 'out-matched', executionContext: 'offline',
      effect: { design: 'randomized', estimand: 'matched', randomized: true, ci: [0.1, 0.2], delta: 0.05, n: 100, itt: true },
    });
    assert.equal(matched.effect.estimand, 'matched');
    assert.equal(matched.effect.causal, true);
    assert.match(matched.effect.targetInterpretation, /τ_matched/);
    assert.equal(matched.effectLabel, 'supported');
    assert.equal(matched.effectEvidence, 'interventional');

    // τ_use is not identified by with/without alone; only explicit IV/LATE with exclusion restriction identifies it.
    const rUse0 = recordExposure(s, { logicalId: 'lg-use0', versionId: 'ver-use0', taskId: 'task-use0' });
    const useNotIdentified = s.recordRecallAttribution({
      recallEventId: rUse0.recallEventId, outcomeRef: 'out-use0', executionContext: 'offline',
      effect: { design: 'randomized', estimand: 'use', randomized: true, ci: [0.1, 0.2], delta: 0.05, n: 100, itt: true },
    });
    assert.equal(useNotIdentified.effect.causal, false);
    assert.equal(useNotIdentified.effect.identified, false);
    assert.equal(useNotIdentified.effectEvidence, 'associational');
    assert.equal(useNotIdentified.effectLabel, 'unknown');
    const rUse1 = recordExposure(s, { logicalId: 'lg-use1', versionId: 'ver-use1', taskId: 'task-use1' });
    const useIv = s.recordRecallAttribution({
      recallEventId: rUse1.recallEventId, outcomeRef: 'out-use1', executionContext: 'offline',
      effect: {
        design: 'randomized', estimand: 'use', randomized: true, identified: true, ci: [0.1, 0.2], delta: 0.05,
        n: 200, itt: true, instrument: 'encouragement-z', exclusionRestriction: true,
      },
    });
    assert.equal(useIv.effect.causal, true);
    assert.equal(useIv.effect.method, 'IV/LATE');
    assert.match(useIv.effect.targetInterpretation, /τ_use/);
    assert.match(useIv.effect.targetInterpretation, /exclusion restriction/);
    assert.equal(useIv.effectLabel, 'supported');
    assert.equal(useIv.effectEvidence, 'interventional');
    assert.equal(useIv.effect.instrument, 'encouragement-z');
    assert.equal(useIv.effect.exclusionRestriction, true);

    // Preferred ITT; noncompliance without IV/LATE cannot become interventional, while IV/LATE can.
    const rNon = recordExposure(s, { logicalId: 'lg-non', versionId: 'ver-non', taskId: 'task-non' });
    const noncomplianceNoIv = s.recordRecallAttribution({
      recallEventId: rNon.recallEventId, outcomeRef: 'out-non', executionContext: 'offline',
      effect: { design: 'randomized', estimand: 'inclusion', randomized: true, ci: [0.2, 0.5], delta: 0.05, n: 100, itt: false, noncompliance: 0.3 },
    });
    assert.equal(noncomplianceNoIv.effect.causal, false);
    assert.equal(noncomplianceNoIv.effectEvidence, 'associational');
    const noncomplianceIv = s.recordRecallAttribution({
      recallEventId: rNon.recallEventId, outcomeRef: 'out-non-iv', executionContext: 'offline',
      effect: {
        design: 'randomized', estimand: 'inclusion', randomized: true, ci: [0.2, 0.5], delta: 0.05, n: 100,
        itt: false, noncompliance: 0.3, instrument: 'z', exclusionRestriction: true,
      },
    });
    assert.equal(noncomplianceIv.effect.causal, true);
    assert.equal(noncomplianceIv.effect.method, 'IV/LATE');
    assert.equal(noncomplianceIv.effectLabel, 'supported');
    // Randomized false / identified false cannot claim causal.
    const rNotRandom = recordExposure(s, { logicalId: 'lg-nr', versionId: 'ver-nr', taskId: 'task-nr' });
    const notRandom = s.recordRecallAttribution({
      recallEventId: rNotRandom.recallEventId, outcomeRef: 'out-nr', executionContext: 'offline',
      effect: { design: 'randomized', randomized: false, ci: [0.2, 0.5], delta: 0.05, n: 100, itt: true },
    });
    assert.equal(notRandom.effect.causal, false);
    assert.equal(notRandom.effectEvidence, 'associational');

    // Offline paired ablation requires resetOK && replayOK && no replay failures to claim interventional.
    const rPaired = recordExposure(s, { logicalId: 'lg-paired', versionId: 'ver-paired', taskId: 'task-paired' });
    const resetFailed = s.recordRecallAttribution({
      recallEventId: rPaired.recallEventId, outcomeRef: 'out-reset-failed', executionContext: 'offline',
      effect: { design: 'paired_ablation', ci: [0.2, 0.5], delta: 0.05, n: 100, resetOK: false, replayOK: true, replayFailures: 0, itt: true },
    });
    assert.equal(resetFailed.effect.causal, false);
    assert.equal(resetFailed.effectEvidence, 'associational');
    assert.equal(resetFailed.effectLabel, 'unknown');
    const replayFailed = s.recordRecallAttribution({
      recallEventId: rPaired.recallEventId, outcomeRef: 'out-replay-failed', executionContext: 'offline',
      effect: { design: 'paired_ablation', ci: [0.2, 0.5], delta: 0.05, n: 100, resetOK: true, replayOK: false, replayFailures: 1, itt: true },
    });
    assert.equal(replayFailed.effect.causal, false);
    assert.equal(replayFailed.effectEvidence, 'associational');
    const pairedOk = s.recordRecallAttribution({
      recallEventId: rPaired.recallEventId, outcomeRef: 'out-paired-ok', executionContext: 'offline',
      effect: { design: 'paired_ablation', ci: [0.2, 0.5], delta: 0.05, n: 100, resetOK: true, replayOK: true, replayFailures: 0, itt: true },
    });
    assert.equal(pairedOk.effect.causal, true);
    assert.equal(pairedOk.effectLabel, 'supported');
    assert.equal(pairedOk.effectEvidence, 'interventional');
    assert.equal(pairedOk.effect.method, 'paired-ablation-ITT');

    // Offline counterfactual_runs contract and qualification.
    const qualified = s.recordCounterfactualRun(counterfactualInput({ taskId: 'task-cf-qualified' }));
    assert.match(qualified.id, /^cf_/);
    assert.equal(qualified.causal, true);
    assert.equal(qualified.effectEvidence, 'interventional');
    assert.equal(qualified.onlineUse, 'forbidden');
    assert.equal(qualified.writeFrozen, true);
    assert.equal(qualified.estimand, 'inclusion');
    assert.equal(qualified.harnessVersion, 'learning-loop/1');
    assert.equal(qualified.seed, 7);
    assert.equal(qualified.replicates, 5);
    assert.equal(qualified.resetOK, true);
    assert.equal(qualified.replayOK, true);
    assert.equal(qualified.replayFailures, 0);
    assert.equal(qualified.temperature, 0.2);
    assert.equal(qualified.toolSandbox, 'isolated-mock');
    assert.equal(qualified.taskSnapshotHash, 'b'.repeat(64));
    assert.equal(qualified.memorySnapshotHash, 'c'.repeat(64));
    assert.equal(qualified.outcomeDiff, 1);
    assert.deepEqual(qualified.ci, { low: 1, high: 1, level: null });
    assert.equal(qualified.replayAttempted, true);
    const resetBad = s.recordCounterfactualRun(counterfactualInput({
      taskId: 'task-cf-reset-failed', resetOK: false, replayOK: false, outcomeDiff: 1, ci: [1, 1],
    }));
    assert.equal(resetBad.causal, false);
    assert.equal(resetBad.effectEvidence, 'observational', 'reset failure cannot stay interventional');
    assert.equal(resetBad.onlineUse, 'forbidden');
    const irreversible = s.recordCounterfactualRun(counterfactualInput({
      taskId: 'task-cf-irreversible', irreversibleActions: 1, replayOK: false, outcomeDiff: null, ci: null,
    }));
    assert.equal(irreversible.causal, false);
    assert.equal(irreversible.effectEvidence, 'observational');
    assert.equal(irreversible.replayAttempted, false, 'irreversible actions are never replayed');
    assert.equal(irreversible.replayOK, false);
    const failedReplay = s.recordCounterfactualRun(counterfactualInput({
      taskId: 'task-cf-failed-replay', resetOK: true, replayOK: false, replayFailures: 1,
      outcomeDiff: 0.8, ci: [0.4, 1], effectEvidence: 'evidential',
    }));
    assert.equal(failedReplay.causal, false);
    assert.equal(failedReplay.effectEvidence, 'evidential');
    assert.equal(failedReplay.replayFailures, 1);
    assert.equal(failedReplay.outcomeDiff, 0.8);
    assert.deepEqual(failedReplay.ci, { low: 0.4, high: 1, level: null });
    assert.throws(() => s.recordCounterfactualRun(counterfactualInput({ writeFrozen: false })), (error) => error.code === 'MEMORY_INVALID_INPUT');
    assert.throws(() => s.recordCounterfactualRun(counterfactualInput({ writeFrozen: undefined })), (error) => error.code === 'MEMORY_INVALID_INPUT');
    assert.equal(s.listCounterfactualRuns({ targetMemoryVersion: 'ver-cf' }).length, 4);
    assert.equal(s.listCounterfactualRuns({ taskId: 'task-cf-qualified' })[0].id, qualified.id);

    // An attribution referencing a counterfactual run is forced offline and a non-qualified run cannot be interventional.
    const rCf = recordExposure(s, { logicalId: 'lg-cf', versionId: 'ver-cf', taskId: 'task-cf-qualified' });
    const cfLinked = s.recordRecallAttribution({
      recallEventId: rCf.recallEventId, outcomeRef: 'out-cf', executionContext: 'online', counterfactualRunId: qualified.id,
      effect: { design: 'paired_ablation', ci: [0.5, 0.8], delta: 0.05, resetOK: true, replayOK: true, replayFailures: 0, n: 100, itt: true },
    });
    assert.equal(cfLinked.executionContext, 'offline');
    assert.equal(cfLinked.effect.causal, true);
    assert.equal(cfLinked.effectEvidence, 'interventional');
    const cfBadLinked = s.recordRecallAttribution({
      recallEventId: rCf.recallEventId, outcomeRef: 'out-cf-bad', counterfactualRunId: resetBad.id,
      effect: { design: 'paired_ablation', ci: [0.5, 0.8], delta: 0.05, resetOK: true, replayOK: true, replayFailures: 0, n: 100, itt: true },
    });
    assert.equal(cfBadLinked.executionContext, 'offline');
    assert.equal(cfBadLinked.effect.causal, false);
    assert.equal(cfBadLinked.effectEvidence, 'associational');
    assert.equal(cfBadLinked.effectLabel, 'unknown');
  } finally {
    await h.dispose(); h.restore(); cleanupHome(h.home);
  }
});

function assertClose(actual, expected, epsilon = 1e-9, label = '') {
  assert.ok(typeof actual === 'number' && Number.isFinite(actual), `${label} expected finite number, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= epsilon, `${label} ${actual} != ${expected} (+/-${epsilon})`);
}

function attributeSupported(service, { logicalId, versionId, taskId, outcomeRef, independence, independenceKey }) {
  const receipt = recordExposure(service, { logicalId, versionId, taskId });
  service.recordMemoryUse({
    logicalId, versionId, useKind: 'applied', anchorRef: `tool:${taskId}`, reporter: 'host',
    taskId, sessionId: 'sess-attr', turn: 1,
  });
  return service.recordRecallAttribution({
    recallEventId: receipt.recallEventId, outcomeRef, contentTruth: 'verified_true',
    verification: { passed: true, independent: true, source: 'hard_verification', ref: `verify:${taskId}` },
    ...(independence === undefined ? {} : { independence }),
    ...(independenceKey === undefined ? {} : { independenceKey }),
  });
}

function attributeOutcome(service, { logicalId, versionId, taskId, outcomeRef, mode }) {
  const receipt = recordExposure(service, { logicalId, versionId, taskId });
  if (mode !== 'exposure-only') {
    service.recordMemoryUse({
      logicalId, versionId, useKind: 'applied', anchorRef: `tool:${taskId}`, reporter: 'host',
      taskId, sessionId: 'sess-attr', turn: 1,
    });
  }
  if (mode === 'supported') {
    return service.recordRecallAttribution({
      recallEventId: receipt.recallEventId, outcomeRef, contentTruth: 'verified_true',
      verification: { passed: true, independent: true, source: 'hard_verification', ref: `verify:${taskId}` },
    });
  }
  if (mode === 'neutral') {
    return service.recordRecallAttribution({
      recallEventId: receipt.recallEventId, outcomeRef,
      effect: { design: 'evidential', ci: [-0.02, 0.03], delta: 0.05, mde: 0.04, power: 0.85, n: 500 },
    });
  }
  if (mode === 'misled') {
    return service.recordRecallAttribution({
      recallEventId: receipt.recallEventId, outcomeRef, contentTruth: 'verified_false',
      verification: { passed: false, independent: true, source: 'hard_verification', ref: `verify:${taskId}` },
    });
  }
  if (mode === 'usage-issue') {
    return service.recordRecallAttribution({
      recallEventId: receipt.recallEventId, outcomeRef, contentTruth: 'verified_false', cause: 'misapplied',
      verification: { passed: false, independent: true, source: 'hard_verification', ref: `verify:${taskId}` },
    });
  }
  return service.recordRecallAttribution({ recallEventId: receipt.recallEventId, outcomeRef });
}

test('independent trials and four-class Dirichlet posterior recompute memory value, LCB, n_eff and promotion/degradation gates', async () => {
  const h = await mountCredit();
  try {
    const s = h.service;
    // Empty history reports the prior only, never significance or promotion.
    const prior = s.getMemoryValuePosterior('ver-never-exposed');
    assert.equal(prior.method, 'dirichlet-4class');
    assert.equal(prior.priorOnly, true);
    assert.deepEqual(prior.counts, { supported: 0, misledMemoryDefect: 0, neutral: 0, unknown: 0 });
    assert.deepEqual(prior.posteriorAlpha, [1, 1, 1, 1]);
    assert.equal(prior.memoryValue, 0.25);
    assertClose(prior.confidence, 0.008403758659612626, 1e-9, 'prior LCB');
    assert.equal(prior.trials, 0);
    assert.equal(prior.nEff, 0);
    assert.equal(prior.promotionEligible, false);
    assert.equal(prior.degradationEligible, false);
    assert.deepEqual(prior.thresholds, {
      minIndependentTrialsForPromotion: 3, promotionConfidenceThreshold: 0.6,
      degradationMisledLowerBound: 0.2, lowerQuantile: 0.025,
    });

    // A cost-only exposure is a costFlag only: it never lowers posterior value/confidence.
    const exposureReceipt = recordExposure(s, { logicalId: 'lg-costonly', versionId: 'ver-costonly', taskId: 'task-costonly', tokens: 42 });
    const exposureAttribution = s.recordRecallAttribution({ recallEventId: exposureReceipt.recallEventId, outcomeRef: 'out-costonly' });
    assert.equal(exposureAttribution.costFlag.costFlag, true);
    assert.equal(exposureAttribution.effectLabel, 'unknown');
    assert.equal(exposureAttribution.creditEligible, false);
    const costOnlyPosterior = s.getMemoryValuePosterior('ver-costonly');
    assert.equal(costOnlyPosterior.priorOnly, true);
    assert.equal(costOnlyPosterior.trials, 0);
    assert.equal(costOnlyPosterior.memoryValue, 0.25);
    assertClose(costOnlyPosterior.confidence, 0.008403758659612626, 1e-9, 'cost-only keeps prior confidence');
    const costOnlyCredit = s.settleOutcomeCredit({ outcomeRef: 'out-costonly', outcomeClass: 'verified_success' });
    assert.equal(costOnlyCredit.credits.length, 0);
    assert.equal(costOnlyCredit.y, 0);

    // Three exposures of the same id@version in one task collapse into ONE independent trial.
    for (let index = 0; index < 3; index += 1) {
      const receipt = recordExposure(s, { logicalId: 'lg-repeat', versionId: 'ver-repeat', taskId: 'task-repeat-1' });
      if (index === 0) {
        s.recordMemoryUse({
          logicalId: 'lg-repeat', versionId: 'ver-repeat', useKind: 'applied', anchorRef: 'tool:repeat-1', reporter: 'host',
          taskId: 'task-repeat-1', sessionId: 'sess-attr', turn: 1,
        });
      }
      s.recordRecallAttribution({
        recallEventId: receipt.recallEventId, outcomeRef: 'out-repeat', contentTruth: 'verified_true',
        verification: { passed: true, independent: true, source: 'hard_verification', ref: 'verify:repeat-1' },
      });
    }
    assert.equal(s.listRecallAttributions({ memoryVersionId: 'ver-repeat' }).length, 3);
    const repeat = s.getMemoryValuePosterior('ver-repeat');
    assert.equal(repeat.trials, 1, 'repeated exposures in one task are one independent trial');
    assert.deepEqual(repeat.counts, { supported: 1, misledMemoryDefect: 0, neutral: 0, unknown: 0 });
    assert.deepEqual(repeat.posteriorAlpha, [2, 1, 1, 1]);
    assertClose(repeat.memoryValue, 0.4, 1e-12, 'repeat memoryValue');
    assertClose(repeat.confidence, 0.06758598648854305, 1e-6, 'repeat confidence');
    assert.ok(Math.abs(repeat.confidence - 0.0676) < 0.001, 'matches R0 advisory 0.0676');
    assert.equal(repeat.nEff, 1);
    assert.equal(repeat.promotionEligible, false, 'n=1 is never automatically promoted');
    assert.equal(repeat.trialsDetail[0].attributionIds.length, 3);

    // Same verification/independence key across two tasks still counts as ONE trial.
    attributeSupported(s, { logicalId: 'lg-shared', versionId: 'ver-shared', taskId: 'task-shared-a', outcomeRef: 'out-shared-a', independenceKey: 'verify:shared' });
    attributeSupported(s, { logicalId: 'lg-shared', versionId: 'ver-shared', taskId: 'task-shared-b', outcomeRef: 'out-shared-b', independenceKey: 'verify:shared' });
    const shared = s.getMemoryValuePosterior('ver-shared');
    assert.equal(shared.trials, 1);
    assert.equal(shared.counts.supported, 1);
    assert.deepEqual(shared.posteriorAlpha, [2, 1, 1, 1]);
    assert.equal(shared.nEff, 1);

    // Denominator/classes include supported, misled memory defect, neutral and unknown; usage issues are unknown.
    attributeOutcome(s, { logicalId: 'lg-four', versionId: 'ver-four', taskId: 'task-four-1', outcomeRef: 'out-four-1', mode: 'supported' });
    attributeOutcome(s, { logicalId: 'lg-four', versionId: 'ver-four', taskId: 'task-four-2', outcomeRef: 'out-four-2', mode: 'misled' });
    attributeOutcome(s, { logicalId: 'lg-four', versionId: 'ver-four', taskId: 'task-four-3', outcomeRef: 'out-four-3', mode: 'neutral' });
    attributeOutcome(s, { logicalId: 'lg-four', versionId: 'ver-four', taskId: 'task-four-4', outcomeRef: 'out-four-4', mode: 'unknown' });
    attributeOutcome(s, { logicalId: 'lg-four', versionId: 'ver-four', taskId: 'task-four-5', outcomeRef: 'out-four-5', mode: 'usage-issue' });
    const four = s.getMemoryValuePosterior('ver-four');
    assert.deepEqual(four.counts, { supported: 1, misledMemoryDefect: 1, neutral: 1, unknown: 2 });
    assert.deepEqual(four.posteriorAlpha, [2, 2, 2, 3]);
    assertClose(four.memoryValue, 2 / 9, 1e-12, 'four memoryValue');
    assertClose(four.confidence, 0.031854026249944226, 1e-6, 'four confidence');
    assertClose(four.misledMean, 2 / 9, 1e-12, 'four misledMean');
    assertClose(four.misledLowerBound, 0.031854026249944226, 1e-6, 'four misledLowerBound');
    assert.equal(four.trials, 5, 'unknown and neutral stay in the denominator');
    assert.equal(four.nEff, 5);
    assert.equal(four.promotionEligible, false, 'four-class Beta marginal replaces no class with a two-class Beta');
    assert.equal(four.degradationEligible, false);

    // Pre-registered independence discounts: n_eff=(sum d)^2/sum d^2.
    attributeSupported(s, { logicalId: 'lg-disc', versionId: 'ver-disc', taskId: 'task-disc-1', outcomeRef: 'out-disc-1', independence: 0.5 });
    attributeSupported(s, { logicalId: 'lg-disc', versionId: 'ver-disc', taskId: 'task-disc-2', outcomeRef: 'out-disc-2', independence: 0.5 });
    attributeSupported(s, { logicalId: 'lg-disc', versionId: 'ver-disc', taskId: 'task-disc-3', outcomeRef: 'out-disc-3', independence: 1 });
    const disc = s.getMemoryValuePosterior('ver-disc');
    assert.equal(disc.trials, 3);
    assertClose(disc.nEff, 4 / 1.5, 1e-12, 'nEff discounted');
    assert.deepEqual(disc.posteriorAlpha, [4, 1, 1, 1]);
    assertClose(disc.memoryValue, 4 / 7, 1e-12, 'disc memoryValue');
    assertClose(disc.confidence, 0.22277809550351207, 1e-6, 'disc confidence');
    assert.equal(disc.promotionEligible, false, 'nEff=2.666 < 3 must block promotion despite confidence');
    const discLowerMin = s.getMemoryValuePosterior('ver-disc', { minIndependentTrialsForPromotion: 2, promotionConfidenceThreshold: 0.2 });
    assert.equal(discLowerMin.promotionEligible, true);
    assert.throws(() => s.recordRecallAttribution({
      recallEventId: recordExposure(s, { logicalId: 'lg-bad', versionId: 'ver-bad', taskId: 'task-bad' }).recallEventId,
      independence: 0,
    }), (error) => error.code === 'MEMORY_INVALID_INPUT');

    // Promotion gate needs BOTH enough independent trials and confidence >= threshold.
    for (let index = 0; index < 20; index += 1) {
      attributeSupported(s, {
        logicalId: 'lg-promote', versionId: 'ver-promote', taskId: `task-promote-${index}`, outcomeRef: `out-promote-${index}`,
      });
    }
    const promote = s.getMemoryValuePosterior('ver-promote');
    assert.equal(promote.trials, 20);
    assert.equal(promote.nEff, 20);
    assert.deepEqual(promote.posteriorAlpha, [21, 1, 1, 1]);
    assertClose(promote.memoryValue, 21 / 24, 1e-12, 'promote memoryValue');
    assertClose(promote.confidence, 0.7196206640905893, 1e-6, 'promote confidence');
    assert.equal(promote.promotionEligible, true);
    assert.equal(promote.establishedEligible, true);
    assert.equal(s.getMemoryValuePosterior('ver-promote', { minIndependentTrialsForPromotion: 21 }).promotionEligible, false);
    assert.equal(s.getMemoryValuePosterior('ver-promote', { promotionConfidenceThreshold: 0.75 }).promotionEligible, false);

    // Degradation looks at the posterior lower bound of misled_memory_defect, not memoryValue alone.
    for (let index = 0; index < 5; index += 1) {
      attributeOutcome(s, {
        logicalId: 'lg-harm', versionId: 'ver-harm', taskId: `task-harm-${index}`, outcomeRef: `out-harm-${index}`, mode: 'misled',
      });
    }
    const harm = s.getMemoryValuePosterior('ver-harm');
    assert.deepEqual(harm.counts, { supported: 0, misledMemoryDefect: 5, neutral: 0, unknown: 0 });
    assert.deepEqual(harm.posteriorAlpha, [1, 6, 1, 1]);
    assertClose(harm.memoryValue, 1 / 9, 1e-12, 'harm memoryValue');
    assertClose(harm.misledMean, 6 / 9, 1e-12, 'harm misledMean');
    assertClose(harm.misledLowerBound, 0.34914420558717585, 1e-6, 'harm misled LCB');
    assert.equal(harm.promotionEligible, false);
    assert.equal(harm.degradationEligible, true);
    assert.equal(s.getMemoryValuePosterior('ver-harm', { degradationMisledLowerBound: 0.4 }).degradationEligible, false);
    assert.equal(s.getMemoryValuePosterior('ver-harm', { degradationMisledLowerBound: 0.3 }).degradationEligible, true);

    // Offline attributions never enter the online posterior (even though offline analysis can request them).
    const rOff = recordExposure(s, { logicalId: 'lg-offline', versionId: 'ver-offline', taskId: 'task-offline' });
    const offlineAttr = s.recordRecallAttribution({
      recallEventId: rOff.recallEventId, outcomeRef: 'out-offline', executionContext: 'offline',
      effect: { design: 'randomized', randomized: true, ci: [0.2, 0.5], delta: 0.05, n: 100, itt: true },
    });
    assert.equal(offlineAttr.effectLabel, 'supported');
    assert.equal(offlineAttr.effectEvidence, 'interventional');
    const onlineOnly = s.getMemoryValuePosterior('ver-offline');
    assert.equal(onlineOnly.priorOnly, true);
    assert.equal(onlineOnly.trials, 0);
    const withOffline = s.getMemoryValuePosterior('ver-offline', { includeOffline: true });
    assert.equal(withOffline.trials, 1);
    assert.equal(withOffline.counts.supported, 1);
    assert.equal(withOffline.includeOffline, true);
    assert.throws(() => s.getMemoryValuePosterior('ver-promote', { lowerQuantile: 2 }), (error) => error.code === 'MEMORY_INVALID_INPUT');
  } finally {
    await h.dispose(); h.restore(); cleanupHome(h.home);
  }
});

function attributeWith(service, {
  logicalId, versionId, taskId, outcomeRef, useKind = 'applied', anchorRef, reporter = 'host',
  contentTruth, verification, effect, cause, independence, independenceKey, executionContext, soft, judgeOnly,
}) {
  const receipt = recordExposure(service, { logicalId, versionId, taskId });
  if (useKind !== null) {
    service.recordMemoryUse({
      logicalId, versionId, useKind, anchorRef: anchorRef ?? `anchor:${versionId}`, reporter,
      taskId, sessionId: 'sess-attr', turn: 1,
    });
  }
  return service.recordRecallAttribution({
    recallEventId: receipt.recallEventId, outcomeRef,
    ...(contentTruth === undefined ? {} : { contentTruth }),
    ...(verification === undefined ? {} : { verification }),
    ...(effect === undefined ? {} : { effect }),
    ...(cause === undefined ? {} : { cause }),
    ...(independence === undefined ? {} : { independence }),
    ...(independenceKey === undefined ? {} : { independenceKey }),
    ...(executionContext === undefined ? {} : { executionContext }),
    ...(soft === undefined ? {} : { soft }),
    ...(judgeOnly === undefined ? {} : { judgeOnly }),
  });
}

test('credit sharing: use-anchor weights, independence discounts, interventional targeting priority, negativity and weak-only safeguards', async () => {
  const h = await mountCredit();
  try {
    const s = h.service;
    // Public process-use weights: read_expanded .2, cited .5, applied 1; model self-report is low weight.
    assert.deepEqual(MEMORY_USE_WEIGHTS, { read_expanded: 0.2, cited: 0.5, applied: 1 });
    assert.equal(computeUseWeight('read_expanded', false), 0.2);
    assert.equal(computeUseWeight('cited', false), 0.5);
    assert.equal(computeUseWeight('applied', false), 1);
    assert.equal(computeUseWeight('applied', true), 0.5);
    assert.equal(computeUseWeight('none_observed', false), 0);

    // Positive outcome: share proportional to u(m), independence discount, sum(share)=1, credit=y*share*independence.
    attributeWith(s, {
      logicalId: 'lg-pos-a', versionId: 'ver-pos-a', taskId: 'task-credit-pos', outcomeRef: 'out-credit-pos',
      useKind: 'applied', anchorRef: 'tool:pos-a', contentTruth: 'verified_true',
      verification: { passed: true, independent: true, source: 'hard_verification', ref: 'verify:pos-a' },
    });
    attributeWith(s, {
      logicalId: 'lg-pos-b', versionId: 'ver-pos-b', taskId: 'task-credit-pos', outcomeRef: 'out-credit-pos',
      useKind: 'cited', anchorRef: 'assistant:pos-b', contentTruth: 'verified_true', independence: 0.5,
      verification: { passed: true, independent: true, source: 'hard_verification', ref: 'verify:pos-b' },
    });
    const positive = s.settleOutcomeCredit({ outcomeRef: 'out-credit-pos', outcomeClass: 'verified_success' });
    assert.equal(positive.y, 1);
    assert.equal(positive.method, 'use-anchors');
    assert.equal(positive.weakOnly, false);
    assert.equal(positive.idempotent, false);
    assert.equal(positive.credits.length, 2);
    const byVersion = new Map(positive.credits.map((entry) => [entry.memoryVersionId, entry]));
    const creditA = byVersion.get('ver-pos-a');
    const creditB = byVersion.get('ver-pos-b');
    assertClose(creditA.share, 1 / 1.5, 1e-12, 'share applied');
    assertClose(creditB.share, 0.5 / 1.5, 1e-12, 'share cited');
    assertClose(creditA.credit, (1 / 1.5) * 1, 1e-12, 'credit applied');
    assertClose(creditB.credit, (0.5 / 1.5) * 0.5, 1e-12, 'credit cited with independence 0.5');
    assertClose(positive.credits.reduce((sum, entry) => sum + entry.share, 0), 1, 1e-12, 'total share=1');
    assert.equal(creditA.signal, 'supported');
    assert.equal(creditA.polarity, 1);
    assert.equal(creditA.method, 'use-anchors');
    assert.equal(creditA.attributionEvidence, 'evidential');
    assert.equal(creditA.weight, 1);
    assert.equal(creditB.weight, 0.5);
    assert.equal(creditB.independence, 0.5);
    assert.equal(creditA.context, 'online');
    assert.equal(creditA.sharedCredit, false);
    assert.equal(creditA.confidenceReduction, 1);
    assert.equal(s.listMemoryCredits({ outcomeRef: 'out-credit-pos' }).length, 2);
    // Settlement is idempotent for the same outcome.
    const repeatedSettle = s.settleOutcomeCredit({ outcomeRef: 'out-credit-pos', outcomeClass: 'verified_success' });
    assert.equal(repeatedSettle.idempotent, true);
    assert.equal(repeatedSettle.credits.length, 2);
    assert.deepEqual(repeatedSettle.credits.map((entry) => entry.id), positive.credits.map((entry) => entry.id));
    assert.equal(s.listMemoryCredits({ outcomeRef: 'out-credit-pos' }).length, 2);

    // Model self-report gets a lower u(m) than host-applied evidence.
    attributeWith(s, {
      logicalId: 'lg-model', versionId: 'ver-model', taskId: 'task-credit-model', outcomeRef: 'out-credit-model',
      useKind: 'cited', reporter: 'model', anchorRef: 'assistant:model-claim', contentTruth: 'verified_true',
      verification: { passed: true, independent: true, source: 'hard_verification', ref: 'verify:model' },
    });
    attributeWith(s, {
      logicalId: 'lg-host', versionId: 'ver-host', taskId: 'task-credit-model', outcomeRef: 'out-credit-model',
      useKind: 'applied', reporter: 'host', anchorRef: 'tool:host-apply', contentTruth: 'verified_true',
      verification: { passed: true, independent: true, source: 'hard_verification', ref: 'verify:host' },
    });
    const modelSettle = s.settleOutcomeCredit({ outcomeRef: 'out-credit-model', outcomeClass: 'verified_success' });
    const modelCredits = new Map(modelSettle.credits.map((entry) => [entry.memoryVersionId, entry]));
    assert.equal(modelCredits.get('ver-model').weight, 0.25, 'model self-report cited = 0.5 * 0.5');
    assertClose(modelCredits.get('ver-model').share, 0.25 / 1.25, 1e-12, 'model share');
    assertClose(modelCredits.get('ver-host').share, 1 / 1.25, 1e-12, 'host share');
    const modelAttribution = s.listRecallAttributions({ memoryVersionId: 'ver-model' })[0];
    assert.equal(modelAttribution.use.selfReportedOnly, true);

    // Interventional targeting takes priority over use anchors and shares only inside T_o.
    attributeWith(s, {
      logicalId: 'lg-int-a', versionId: 'ver-int-a', taskId: 'task-credit-int', outcomeRef: 'out-credit-int',
      useKind: 'applied', anchorRef: 'tool:int-a', executionContext: 'offline',
      effect: { design: 'randomized', randomized: true, ci: [0.2, 0.5], delta: 0.05, n: 100, itt: true },
    });
    attributeWith(s, {
      logicalId: 'lg-int-b', versionId: 'ver-int-b', taskId: 'task-credit-int', outcomeRef: 'out-credit-int',
      useKind: 'applied', anchorRef: 'tool:int-b', executionContext: 'offline', independence: 0.5,
      effect: { design: 'randomized', randomized: true, ci: [0.1, 0.4], delta: 0.05, n: 100, itt: true },
    });
    attributeWith(s, {
      logicalId: 'lg-int-use', versionId: 'ver-int-use', taskId: 'task-credit-int', outcomeRef: 'out-credit-int',
      useKind: 'applied', anchorRef: 'tool:int-use', executionContext: 'offline', contentTruth: 'verified_true',
      verification: { passed: true, independent: true, source: 'hard_verification', ref: 'verify:int-use' },
    });
    const interventional = s.settleOutcomeCredit({ outcomeRef: 'out-credit-int', outcomeClass: 'verified_success', executionContext: 'offline' });
    assert.equal(interventional.y, 1);
    assert.equal(interventional.method, 'interventional-coalition');
    assert.equal(interventional.credits.length, 2, 'only targeting versions receive credit');
    assert.equal(interventional.credits.every((entry) => entry.memoryVersionId.startsWith('ver-int-') && entry.memoryVersionId !== 'ver-int-use'), true);
    const intByVersion = new Map(interventional.credits.map((entry) => [entry.memoryVersionId, entry]));
    assertClose(intByVersion.get('ver-int-a').share, 0.5, 1e-12, 'equal shared share A');
    assertClose(intByVersion.get('ver-int-b').share, 0.5, 1e-12, 'equal shared share B');
    assertClose(intByVersion.get('ver-int-a').credit, 0.5, 1e-12, 'A credit');
    assertClose(intByVersion.get('ver-int-b').credit, 0.25, 1e-12, 'B credit with independence .5');
    assert.equal(intByVersion.get('ver-int-a').sharedCredit, true);
    assert.equal(intByVersion.get('ver-int-a').confidenceReduction, 0.8);
    assert.equal(intByVersion.get('ver-int-a').weight, 1, 'interventional weight ignores use-anchor weight');
    assert.equal(interventional.skipped.some((entry) => entry.memoryVersionId === 'ver-int-use' && entry.reason === 'interventional-targeting-priority'), true);
    // Online settlement must ignore offline interventional attributions entirely.
    const onlineTry = s.settleOutcomeCredit({ outcomeRef: 'out-credit-int-online-check' });
    assert.equal(onlineTry.credits.length, 0);
    assert.equal(onlineTry.y, 0);
    // The same offline outcome is not visible to online posterior.
    assert.equal(s.getMemoryValuePosterior('ver-int-a').trials, 0);
    assert.equal(s.getMemoryValuePosterior('ver-int-a', { includeOffline: true }).trials, 1);

    // Single interventional target gets share=1 and no shared-credit penalty.
    attributeWith(s, {
      logicalId: 'lg-int-single', versionId: 'ver-int-single', taskId: 'task-credit-single', outcomeRef: 'out-credit-single',
      useKind: 'applied', executionContext: 'offline',
      effect: { design: 'randomized', randomized: true, ci: [0.2, 0.5], delta: 0.05, n: 100, itt: true },
    });
    attributeWith(s, {
      logicalId: 'lg-int-single-use', versionId: 'ver-int-single-use', taskId: 'task-credit-single', outcomeRef: 'out-credit-single',
      useKind: 'applied', executionContext: 'offline', contentTruth: 'verified_true',
      verification: { passed: true, independent: true, source: 'hard_verification', ref: 'verify:single-use' },
    });
    const singleTarget = s.settleOutcomeCredit({ outcomeRef: 'out-credit-single', outcomeClass: 'verified_success', executionContext: 'offline' });
    assert.equal(singleTarget.credits.length, 1);
    assert.equal(singleTarget.credits[0].method, 'interventional-target');
    assert.equal(singleTarget.credits[0].share, 1);
    assert.equal(singleTarget.credits[0].credit, 1);
    assert.equal(singleTarget.credits[0].sharedCredit, false);
    assert.equal(singleTarget.credits[0].confidenceReduction, 1);
    assert.equal(singleTarget.skipped.some((entry) => entry.memoryVersionId === 'ver-int-single-use' && entry.reason === 'interventional-targeting-priority'), true);

    // Pre-registered coalition shares are honored; missing coalition shares fall back to equal + shared-credit.
    for (const [suffix, ci] of [['a', [0.2, 0.5]], ['b', [0.2, 0.5]], ['c', [0.2, 0.5]]]) {
      attributeWith(s, {
        logicalId: `lg-coal-${suffix}`, versionId: `ver-coal-${suffix}`, taskId: 'task-credit-coal', outcomeRef: 'out-credit-coal',
        useKind: 'applied', executionContext: 'offline',
        effect: { design: 'randomized', randomized: true, ci, delta: 0.05, n: 100, itt: true },
      });
    }
    const coalition = s.settleOutcomeCredit({
      outcomeRef: 'out-credit-coal', outcomeClass: 'verified_success', executionContext: 'offline',
      preregisteredCoalition: true, sharedCoalitionShares: { 'ver-coal-a': 0.6, 'ver-coal-b': 0.3, 'ver-coal-c': 0.1 },
    });
    const coalMap = new Map(coalition.credits.map((entry) => [entry.memoryVersionId, entry]));
    assertClose(coalMap.get('ver-coal-a').share, 0.6, 1e-12, 'coalition share a');
    assertClose(coalMap.get('ver-coal-b').share, 0.3, 1e-12, 'coalition share b');
    assertClose(coalMap.get('ver-coal-c').share, 0.1, 1e-12, 'coalition share c');
    assert.equal(coalMap.get('ver-coal-a').sharedCredit, false);
    assert.equal(coalMap.get('ver-coal-a').confidenceReduction, 1);
    for (const suffix of ['a', 'b']) {
      attributeWith(s, {
        logicalId: `lg-coal2-${suffix}`, versionId: `ver-coal2-${suffix}`, taskId: 'task-credit-coal2', outcomeRef: 'out-credit-coal2',
        useKind: 'applied', executionContext: 'offline',
        effect: { design: 'randomized', randomized: true, ci: [0.2, 0.5], delta: 0.05, n: 100, itt: true },
      });
    }
    const coalFallback = s.settleOutcomeCredit({
      outcomeRef: 'out-credit-coal2', outcomeClass: 'verified_success', executionContext: 'offline',
      preregisteredCoalition: true, sharedCoalitionShares: { 'ver-coal2-a': 0.9 },
    });
    assert.equal(coalFallback.credits.length, 2);
    assertClose(coalFallback.credits[0].share, 0.5, 1e-12, 'fallback equal share');
    assert.equal(coalFallback.credits[0].sharedCredit, true);
    assert.equal(coalFallback.credits[0].confidenceReduction, 0.8);

    // Negative credit only for high-confidence memory-defect misled; usage issues and non-credited labels earn 0.
    attributeWith(s, {
      logicalId: 'lg-neg', versionId: 'ver-neg', taskId: 'task-credit-neg', outcomeRef: 'out-credit-neg',
      useKind: 'applied', contentTruth: 'verified_false',
      verification: { passed: false, independent: true, source: 'hard_verification', ref: 'verify:neg' },
    });
    attributeWith(s, {
      logicalId: 'lg-neg-usage', versionId: 'ver-neg-usage', taskId: 'task-credit-neg', outcomeRef: 'out-credit-neg',
      useKind: 'applied', contentTruth: 'verified_false', cause: 'model_error',
      verification: { passed: false, independent: true, source: 'hard_verification', ref: 'verify:neg-usage' },
    });
    const negative = s.settleOutcomeCredit({ outcomeRef: 'out-credit-neg', outcomeClass: 'failed' });
    assert.equal(negative.y, -1);
    assert.equal(negative.method, 'use-anchors');
    assert.equal(negative.credits.length, 1);
    assert.equal(negative.credits[0].memoryVersionId, 'ver-neg');
    assert.equal(negative.credits[0].signal, 'misled_memory_defect');
    assert.equal(negative.credits[0].polarity, -1);
    assert.equal(negative.credits[0].credit, -1);
    assert.equal(negative.credits[0].cause, 'false');
    assert.equal(negative.credits[0].share, 1);
    assert.equal(negative.skipped.some((entry) => entry.memoryVersionId === 'ver-neg-usage'), true);
    // Posterior for the misled memory records a negative trial; usage issue becomes unknown.
    assert.equal(s.getMemoryValuePosterior('ver-neg').counts.misledMemoryDefect, 1);
    assert.equal(s.getMemoryValuePosterior('ver-neg-usage').counts.misledMemoryDefect, 0);
    assert.equal(s.getMemoryValuePosterior('ver-neg-usage').counts.unknown, 1);

    // Success with only unobserved/unknown evidence produces zero credit (no anchor, no hard attribution).
    attributeWith(s, {
      logicalId: 'lg-nocredit', versionId: 'ver-nocredit', taskId: 'task-credit-none', outcomeRef: 'out-credit-none',
      useKind: null,
    });
    const noCredit = s.settleOutcomeCredit({ outcomeRef: 'out-credit-none', outcomeClass: 'verified_success' });
    assert.equal(noCredit.y, 0);
    assert.equal(noCredit.credits.length, 0);
    assert.equal(s.listMemoryCredits({ outcomeRef: 'out-credit-none' }).length, 0);

    // Neutral and out-of-outcome attributions do not earn credit even on a verified success.
    attributeWith(s, {
      logicalId: 'lg-neutral-credit', versionId: 'ver-neutral-credit', taskId: 'task-credit-neutral', outcomeRef: 'out-credit-neutral',
      useKind: 'applied', effect: { design: 'evidential', ci: [-0.02, 0.03], delta: 0.05, mde: 0.04, power: 0.9, n: 500 },
    });
    const neutralCredit = s.settleOutcomeCredit({ outcomeRef: 'out-credit-neutral', outcomeClass: 'verified_success' });
    assert.equal(neutralCredit.y, 0);
    assert.equal(neutralCredit.credits.length, 0);

    // Soft/judge-only attributions are weak updates only: never hard supported, credit or promotion.
    const softAttr = attributeWith(s, {
      logicalId: 'lg-soft', versionId: 'ver-soft', taskId: 'task-credit-soft', outcomeRef: 'out-credit-soft',
      useKind: 'applied', contentTruth: 'verified_true',
      verification: { passed: true, independent: true, source: 'judge', ref: 'judge:soft-1' },
    });
    assert.equal(softAttr.weakUpdate, true);
    assert.equal(softAttr.effectLabel, 'unknown');
    assert.equal(softAttr.effectEvidence, 'none');
    assert.equal(softAttr.softSignal, 'supported');
    assert.equal(softAttr.creditEligible, false);
    const softSettle = s.settleOutcomeCredit({ outcomeRef: 'out-credit-soft', outcomeClass: 'verified_success' });
    assert.equal(softSettle.y, 0);
    assert.equal(softSettle.credits.length, 0);
    const softPosterior = s.getMemoryValuePosterior('ver-soft');
    assert.equal(softPosterior.trials, 0);
    assert.equal(softPosterior.weakTrials, 1);
    assert.deepEqual(softPosterior.weakCounts, { supported: 1, misledMemoryDefect: 0, neutral: 0, unknown: 0 });
    assert.equal(softPosterior.weakUpdateOnly, true);
    assert.equal(softPosterior.promotionEligible, false);
    assert.equal(softPosterior.establishedEligible, false);
    assert.equal(softPosterior.degradationEligible, false);
    // Even asking for a soft settlement explicitly never writes credit.
    attributeWith(s, {
      logicalId: 'lg-soft-hard', versionId: 'ver-soft-hard', taskId: 'task-credit-soft-hard', outcomeRef: 'out-credit-soft-hard',
      useKind: 'applied', contentTruth: 'verified_true',
      verification: { passed: true, independent: true, source: 'hard_verification', ref: 'verify:soft-hard' },
    });
    const softSettled = s.settleOutcomeCredit({ outcomeRef: 'out-credit-soft-hard', soft: true, hardVerifiedSuccess: true });
    assert.equal(softSettled.weakOnly, true);
    assert.equal(softSettled.y, 0);
    assert.equal(softSettled.credits.length, 0);
    assert.equal(s.listMemoryCredits({ outcomeRef: 'out-credit-soft-hard' }).length, 0);

    // Pure allocation covers read_expanded .2 weight and clipping boundaries for arbitration records.
    const pure = allocateMemoryCredit({
      outcomeRef: 'out-pure', y: 1,
      attributions: [
        { id: 'a1', logicalId: 'l1', versionId: 'v1', independenceKey: 'k1', independence: 1, weakUpdate: false, effectLabel: 'supported', effectEvidence: 'evidential', creditEligible: true, memoryDefect: false, highConfidence: true, use: { useEvidence: 'read_expanded', observedUse: true, selfReportedOnly: false }, effect: { causal: false, identified: false } },
        { id: 'a2', logicalId: 'l2', versionId: 'v2', independenceKey: 'k2', independence: 1, weakUpdate: false, effectLabel: 'supported', effectEvidence: 'evidential', creditEligible: true, memoryDefect: false, highConfidence: true, use: { useEvidence: 'cited', observedUse: true, selfReportedOnly: false }, effect: { causal: false, identified: false } },
        { id: 'a3', logicalId: 'l3', versionId: 'v3', independenceKey: 'k3', independence: 1, weakUpdate: false, effectLabel: 'supported', effectEvidence: 'evidential', creditEligible: true, memoryDefect: false, highConfidence: true, use: { useEvidence: 'applied', observedUse: true, selfReportedOnly: false }, effect: { causal: false, identified: false } },
      ],
    });
    assert.equal(pure.entries.length, 3);
    const pureByVersion = new Map(pure.entries.map((entry) => [entry.attribution.versionId, entry]));
    assertClose(pureByVersion.get('v1').share, 0.2 / 1.7, 1e-12, 'read_expanded share');
    assertClose(pureByVersion.get('v2').share, 0.5 / 1.7, 1e-12, 'cited share pure');
    assertClose(pureByVersion.get('v3').share, 1 / 1.7, 1e-12, 'applied share pure');
    assertClose(pure.entries.reduce((sum, entry) => sum + entry.share, 0), 1, 1e-12, 'pure shares sum to 1');
    const clipped = allocateMemoryCredit({ outcomeRef: 'out-clip', y: -1, attributions: [{ id: 'n1', logicalId: 'ln', versionId: 'vn', independenceKey: 'kn', independence: 1, weakUpdate: false, effectLabel: 'misled', effectEvidence: 'evidential', creditEligible: true, memoryDefect: true, highConfidence: true, use: { useEvidence: 'applied', observedUse: true, selfReportedOnly: false } }] });
    assert.equal(clipped.entries[0].credit, -1);
  } finally {
    await h.dispose(); h.restore(); cleanupHome(h.home);
  }
});

test('versioned context MemoryRecord keeps old-version credit and receipt versions distinct after revision; inferred criteria stay soft', async () => {
  const h = await mountCredit();
  try {
    const s = h.service;
    const caller = hostCaller({
      userId: 'owner', sessionId: 'sess-versioned', projectId: 'proj-versioned',
      taskId: 'task-versioned', cwd: h.repo,
    });
    const ingested = await s.ingestEnvelope({
      schemaVersion: 1, sourceKind: 'local_file', sourceId: 'source-versioned',
      sourceLocator: '/repo/spec.md', sourceTrust: 'host_verified', scope: 'task',
      chunks: [{ content: 'Versioned source evidence: cursor tokens stay stable across pages.', locator: '/repo/spec.md#L1', language: 'en' }],
    }, caller);
    assert.equal(ingested.ok, true);
    const evidenceId = ingested.envelope.evidenceIds[0];
    const admitted = await admitProvisional(s, {
      claim: 'Pagination uses a stable cursor token across pages.', memoryType: 'fact', scope: 'task',
      context: {
        taskGoal: 'Make pagination deterministic', situation: 'Repeated rows on page transitions',
        trigger: 'Failing pagination integration test', beforeState: 'Offset pagination skipped rows',
        action: 'Switched to a stable cursor token', outcome: 'Integration test passes on consecutive pages',
      },
      applicability: { conditions: ['Cursor-paginated list endpoints'], exceptions: ['One-shot arrays'], counterexamples: ['Offset-only export'] },
      evidenceRefs: [{ evidenceId, locator: '/repo/spec.md#L1', relation: 'supports', independenceKey: 'versioned:1' }],
      authorityClass: 'user_preference', epistemicStatus: 'reported', pinned: true, actor: 'user', explicitKeep: true,
      evidenceTier: 'provisional', verificationRefs: ['verification:versioned-1'], outcomeRefs: ['outcome-versioned-1'],
      confidenceInterval: { low: 0.7, high: 0.9, n: 3, method: 'wilson' },
      language: 'en', retentionPolicy: 'evidence-30d',
    }, caller);
    assert.equal(admitted.ok, true, JSON.stringify(admitted));
    const v1 = admitted.record;
    assert.match(v1.versionId, /^mver_/);
    const receipt1 = s.recordRecallReceipt({
      surface: 'auto_card', taskId: 'task-versioned', sessionId: 'sess-versioned', turn: 1, step: 1,
      query: 'pagination cursor token', policyVersion: 'recall/v1',
      injected: [{
        logicalId: v1.logicalId, versionId: v1.versionId, recordKind: v1.recordKind,
        rank: 1, score: 0.93, tokens: 24, region: 'memory_card', renderedChars: 96,
      }],
      renderedChars: 120, budgetChars: 2400,
    });
    assert.equal(receipt1.injected[0].versionId, v1.versionId);
    s.recordMemoryUse({
      logicalId: v1.logicalId, versionId: v1.versionId, useKind: 'applied', anchorRef: 'tool:apply-cursor', reporter: 'host',
      taskId: 'task-versioned', sessionId: 'sess-versioned', turn: 1,
    });
    const attr1 = s.recordRecallAttribution({
      recallEventId: receipt1.recallEventId, outcomeRef: 'out-versioned-1', contentTruth: 'verified_true',
      verification: { passed: true, independent: true, source: 'hard_verification', ref: 'verify:versioned-1' },
    });
    assert.equal(attr1.versionId, v1.versionId);
    assert.equal(attr1.effectLabel, 'supported');
    assert.equal(attr1.effectEvidence, 'evidential');
    const settled1 = s.settleOutcomeCredit({ outcomeRef: 'out-versioned-1', outcomeClass: 'verified_success' });
    assert.equal(settled1.credits.length, 1);
    assert.equal(settled1.credits[0].memoryVersionId, v1.versionId);
    assert.equal(settled1.credits[0].logicalId, v1.logicalId);
    assert.equal(settled1.credits[0].credit, 1);
    const posterior1 = s.getMemoryValuePosterior(v1.versionId);
    assert.equal(posterior1.trials, 1);
    assert.equal(posterior1.counts.supported, 1);
    assert.deepEqual(posterior1.counts, { supported: 1, misledMemoryDefect: 0, neutral: 0, unknown: 0 });
    assert.equal(posterior1.trialsDetail[0].taskId, 'task-versioned');
    const view1 = s.getRecallReceipt(receipt1.recallEventId);
    assert.equal(view1.items[0].versionId, v1.versionId);
    assert.equal(view1.items[0].applied, true);
    assert.equal(view1.items[0].lastOutcome.effectLabel, 'supported');
    assert.equal(view1.items[0].lastOutcome.effectEvidence, 'evidential');
    assert.equal(view1.items[0].lastOutcome.outcomeRef, 'out-versioned-1');
    assert.equal(view1.items[0].lastOutcome.method, 'evidential-hard-verification');
    assert.match(view1.explanation.whySelected, /auto_card/);
    assert.match(view1.explanation.whySelected, /recall\/v1/);
    assert.match(view1.explanation.whySelected, new RegExp(`versionId=${v1.versionId}`));

    // Revise to an immutable v2: old receipt/use/attribution/credit stay attached to v1.
    const revisedResult = await s.reviseMemoryRecord({
      logicalId: v1.logicalId, baseVersionId: v1.versionId,
      claim: 'Pagination uses a stable cursor token across pages and resets when filters change.', actor: 'agent',
    }, caller);
    assert.equal(revisedResult.ok, true, JSON.stringify(revisedResult));
    const v2 = revisedResult.record;
    assert.equal(v2.logicalId, v1.logicalId);
    assert.notEqual(v2.versionId, v1.versionId);
    const receipt2 = s.recordRecallReceipt({
      surface: 'memory_search', taskId: 'task-versioned-2', sessionId: 'sess-versioned', turn: 2,
      query: 'cursor filters', injected: [{ logicalId: v2.logicalId, versionId: v2.versionId, recordKind: v2.recordKind, rank: 1, tokens: 20, region: 'card' }],
    });
    assert.equal(receipt2.injected[0].versionId, v2.versionId);
    const oldView = s.getRecallReceipt(receipt1.recallEventId);
    assert.equal(oldView.items[0].versionId, v1.versionId);
    assert.equal(oldView.items[0].lastOutcome.attributionId, attr1.id);
    assert.equal(s.getRecallReceipt(receipt2.recallEventId).items[0].applied, false);
    assert.equal(s.getRecallReceipt(receipt2.recallEventId).items[0].lastOutcome, null);
    assert.equal(s.listMemoryCredits({ memoryVersionId: v1.versionId }).length, 1);
    assert.equal(s.listMemoryCredits({ memoryVersionId: v2.versionId }).length, 0);
    assert.equal(s.getMemoryValuePosterior(v1.versionId).trials, 1);
    const posterior2 = s.getMemoryValuePosterior(v2.versionId);
    assert.equal(posterior2.priorOnly, true);
    assert.equal(posterior2.trials, 0);
    // Explicitly looking up a credit by logicalId tolerates filters and still shows only v1.
    const logicalCredits = s.listMemoryCredits({ logicalId: v1.logicalId });
    assert.equal(logicalCredits.length, 1);
    assert.equal(logicalCredits[0].memoryVersionId, v1.versionId);

    // Inferred criteria are soft: they can never be hard-gated.
    const inferred = await s.defineGoalSpec({
      taskId: 'task-inferred', statement: 'Maybe the goal is speed', goalAuthority: 'inferred',
      criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1', required: true }],
    });
    assert.equal(inferred.hardGateEligible, false);
    assert.equal(inferred.inferred, true);
  } finally {
    await h.dispose(); h.restore(); cleanupHome(h.home);
  }
});
