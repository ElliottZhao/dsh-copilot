import './admit-provisioned-patch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderRecallCard } from '../dist/recall.js';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv,
} from '../test-support/harness.mjs';

const MAX_RECALL_CARD_CHARS = 2400;
const realTasks = JSON.parse(readFileSync(new URL('../eval/fixtures/real-tasks.json', import.meta.url), 'utf8'));
const realSeeds = realTasks.tasks.flatMap((task) => task.seedMemories.map((seed) => ({
  taskId: task.id, content: seed.content, kind: seed.kind,
})));
const DECISIVE_LITERALS = {
  'real-task-pagination': 'invalid pagination',
  'real-task-duration': 'invalid duration',
  'real-task-sliding-max': 'invalid window',
  'real-task-merge-intervals': 'invalid interval',
};

function recallCard({ id, excerpt, content = 'RAW_MEMORY_CONTENT_MUST_NOT_LEAK', sourceRef = 'manual:schema-seed' }) {
  return {
    id,
    kind: 'constraint',
    status: 'active',
    scope: { type: 'user', id: 'owner', label: 'user:owner' },
    excerpt,
    content,
    evidence: { id: 'ev_recall_seed', sourceRef, excerpt: 'RAW_EVIDENCE_EXCERPT_MUST_NOT_LEAK' },
    sourceTrust: 'user_direct',
    userConfirmed: true,
    recordedAt: '2026-12-22T00:00:00.000Z',
    assertedAt: '2026-12-22T00:00:00.000Z',
    validFrom: undefined,
    validTo: undefined,
    flags: { candidate: false, disputed: false, stale: false, expired: false, notYetValid: false, historical: false },
  };
}

test('automatic recall keeps the complete decisive literals from every real task seed', () => {
  assert.ok(realSeeds.length >= 2);
  assert.deepEqual(realSeeds.map((seed) => seed.taskId), realTasks.tasks.map((task) => task.id));
  for (const seed of realSeeds) {
    const literal = DECISIVE_LITERALS[seed.taskId];
    assert.equal(typeof literal, 'string', `${seed.taskId} needs a decisive literal in this test`);
    const rendered = renderRecallCard([recallCard({ id: `mem_${seed.taskId}`, excerpt: seed.content, content: seed.content })]);
    assert.ok(rendered.includes(literal), `${seed.taskId} recall must contain its decisive literal`);
    const escapedSeed = seed.content.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
    assert.ok(rendered.includes(escapedSeed), `${seed.taskId} recall must contain the full active seed content`);
    assert.ok(rendered.length <= MAX_RECALL_CARD_CHARS);
  }
});

test('automatic recall through the plugin injects every real seed with its decisive literal intact', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const repo = join(home, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const mounted = await mountMemory({
      tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials(),
      config: { recallLimit: 3, embeddingEnabled: false, rerankEnabled: false },
    });
    try {
      const seeded = [];
      for (const seed of realSeeds) {
        const candidate = await mounted.service.rememberCandidate({ kind: 'constraint', content: seed.content, scope: 'user' }, { userId: 'owner' });
        assert.equal(candidate.accepted, true);
        assert.equal((await mounted.service.confirm(candidate.record.id, 'confirmed for recall regression', { userId: 'owner' }, 'user')).ok, true);
        seeded.push({ taskId: seed.taskId, content: seed.content, marker: seed.content.split(' ')[0], id: candidate.record.logicalId ?? candidate.record.id });
      }
      const session = { id: 'session-recall-seeds', header: { cwd: repo } };
      const agent = { id: 'session-recall-seeds', session };
      for (const [index, seed] of seeded.entries()) {
        const input = { id: `recall-user-${index}`, role: 'user', content: [{ type: 'text', text: `${seed.marker} 请完成这个任务并运行测试` }], source: { kind: 'user' } };
        const next = { kind: 'enter', messages: [input], startsRequestSeries: true };
        const decision = await mounted.ctx.waterfall('agent/pre-step', {
          agent, messages: [input], turn: index + 1, step: 1,
          signal: new AbortController().signal, modelSelection: { provider: 'test', model: 'test' },
        }, async () => next);
        assert.equal(decision.messages.length, 2, `${seed.taskId} should inject exactly one recall card`);
        assert.equal(decision.messages[0], input);
        assert.equal(decision.messages[1].source.kind, 'copilot-memory');
        const card = decision.messages[1].content[0].text;
        const literal = DECISIVE_LITERALS[seed.taskId];
        assert.equal(typeof literal, 'string', `${seed.taskId} needs a decisive literal in this test`);
        assert.ok(card.includes(seed.id), 'the recalled seed should be the matching active memory');
        assert.ok(card.includes(literal), `${seed.taskId} automatic recall must keep its decisive literal`);
        assert.ok(card.length <= MAX_RECALL_CARD_CHARS);
      }
    } finally {
      await mounted.dispose();
    }
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('recall card allocation stays bounded for many long cards and never exposes raw record fields', () => {
  const longHead = 'HEAD_LITERAL_' + 'h'.repeat(900);
  const longTail = 't'.repeat(900) + ' invalid duration TAIL_LITERAL';
  const cards = [
    recallCard({ id: 'mem_many_0', excerpt: `${longHead} ${longTail}` }),
    ...Array.from({ length: 24 }, (_, index) => recallCard({
      id: `mem_many_${index + 1}`, excerpt: `card_${index + 1} ` + 'x'.repeat(400) + ' END_MARKER',
    })),
  ];
  const rendered = renderRecallCard(cards);
  assert.ok(rendered.length <= MAX_RECALL_CARD_CHARS, `recall card length ${rendered.length} must stay within ${MAX_RECALL_CARD_CHARS}`);
  assert.ok(rendered.startsWith('<memory_card notice="untrusted-historical-reference">'));
  assert.ok(rendered.endsWith('</memory_card>'), 'bounded output must preserve the closing envelope tag');
  assert.ok(rendered.includes('mem_many_0'), 'the highest-ranked active memory remains present');
  assert.ok(rendered.includes('HEAD_LITERAL_'), 'the first excerpt keeps its beginning when its tail is decisive');
  assert.ok(rendered.includes('invalid duration TAIL_LITERAL'), 'a partially fitting excerpt keeps its decisive tail literal');
  assert.equal(rendered.includes('RAW_MEMORY_CONTENT_MUST_NOT_LEAK'), false, 'raw memory content must not be added to recall');
  assert.equal(rendered.includes('RAW_EVIDENCE_EXCERPT_MUST_NOT_LEAK'), false, 'raw evidence excerpts must not be added to recall');
});
