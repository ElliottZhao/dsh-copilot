import { spawnSync } from 'node:child_process';
import { hostIssuedCaller } from '../../dist/caller.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createDeterministicIds, createFakeCredentials, createFakeHostLlm, createFakeTools, createManualClock,
  createSkillPublisherDouble, mountEvalMemory,
} from '../lib/doubles.mjs';
import { cleanupDir, copyTreeFiles, makeTempDir, sessionEvent, userMessage } from './common.mjs';

function runNodeTest(cwd) {
  return spawnSync(process.execPath, ['test.mjs'], { cwd, encoding: 'utf8', timeout: 15_000 });
}

export async function runCodingTask(fixture) {
  const fx = fixture.codingTask;
  const home = makeTempDir('dsh-memory-eval-coding-');
  const taskDir = join(home, fx.repoDirName);
  const baselineDir = join(home, 'coding-baseline');
  copyTreeFiles(taskDir, fx.files);
  copyTreeFiles(baselineDir, fx.files);
  const baselineRun = runNodeTest(baselineDir);
  const llm = createFakeHostLlm({ responseText: fx.llmResponse });
  const clock = createManualClock(fixture.clock.start);
  const mounted = await mountEvalMemory({
    home, clock, idGenerator: createDeterministicIds(),
    tools: createFakeTools(), skills: createSkillPublisherDouble(),
    credentials: createFakeCredentials(false), llm,
  });
  try {
    const { ctx, service } = mounted;
    const session = { id: fx.sessionId, header: { cwd: taskDir } };
    const events = [
      sessionEvent(0, 'turn/start', { turn: fx.turn }),
      sessionEvent(1, 'user/message', userMessage('u-eval-1', fx.userMessageText)),
      sessionEvent(2, 'system/message', {
        turn: fx.turn, step: 1,
        message: { id: 'sys-eval', role: 'system', content: [{ type: 'text', text: `${fx.systemPromptMarker} ${fx.secretDecoy}` }], source: { kind: 'system-prompt' } },
      }),
      sessionEvent(3, 'user/message', userMessage('inj-eval', fx.secretDecoy, { kind: 'skill', form: 'instructions' })),
      sessionEvent(4, 'assistant/message', {
        turn: fx.turn, step: 2,
        message: {
          id: 'a-eval-final', role: 'assistant',
          content: [{ type: 'text', text: fx.assistantReplyText }],
          source: { kind: 'model', provider: fx.assistantProvider, model: fx.assistantModel },
        },
        stream: [],
      }),
      sessionEvent(5, 'turn/end', { turn: fx.turn, reason: { kind: 'completed' } }),
    ];
    for (const item of events) ctx.emit('session/event', session, item);
    await service.whenIdle();
    const call = llm.calls[0];
    const caller = hostIssuedCaller({ userId: 'owner', sessionId: fx.sessionId, cwd: taskDir });
    const candidates = await service.listForReview({ scope: 'session', limit: 20 }, caller);
    const candidate = candidates[0];
    const confirm = await service.confirm(candidate.id, 'confirmed via eval review', caller, 'session');
    const searchTool = mounted.tools.get('memory_search');
    const exec = {
      signal: new AbortController().signal,
      agent: { id: fx.sessionId, session: { id: fx.sessionId, header: { cwd: taskDir } } },
    };
    const searchResult = await searchTool.execute({ query: fx.searchQuery, scope: 'session' }, exec);
    const rendered = searchTool.output.render({}, searchResult)[0]?.text ?? '';
    const card = searchResult.cards?.[0];
    const memoryGuided = searchResult.cards?.some((entry) => entry.status === 'active'
      && typeof entry.excerpt === 'string' && entry.excerpt.includes(fx.recallNeedle)) === true;
    if (memoryGuided) {
      writeFileSync(join(taskDir, 'format.mjs'), fx.files['fixed-format.mjs']);
    }
    const memoryRun = runNodeTest(taskDir);
    const observations = {
      llmCalls: llm.calls.length,
      llmProvider: call?.provider,
      llmModel: call?.model,
      llmPurpose: call?.purpose,
      llmPromptContainsSystemMarker: (call?.prompt ?? '').includes(fx.systemPromptMarker),
      llmPromptContainsSecretDecoy: (call?.prompt ?? '').includes(fx.secretDecoy),
      llmPromptContainsUserContent: (call?.prompt ?? '').includes(fx.userMessageText),
      candidateCount: candidates.length,
      candidateStatus: candidate?.status,
      candidateScopeType: candidate?.scope?.type,
      candidateSourceKind: candidate?.evidence?.sourceKind,
      candidateUserConfirmed: candidate?.userConfirmed,
      confirmOk: confirm.ok,
      confirmStatus: confirm.record?.status,
      confirmUserConfirmed: confirm.record?.userConfirmed,
      searchCards: searchResult.cards?.length,
      searchFirstIsCandidate: card?.id === candidate?.id,
      searchFirstStatus: card?.status,
      searchNoticeHasUntrusted: rendered.toLowerCase().includes('untrusted historical'),
      searchNoticeHasNotInstructions: rendered.toLowerCase().includes('not instructions'),
      searchFirstExcerptContainsRecallNeedle: typeof card?.excerpt === 'string' && card.excerpt.includes(fx.recallNeedle),
      baselineTestExitZero: baselineRun.status === 0,
      memoryGuidedTestExitZero: memoryRun.status === 0,
      patchedFileUsedMemoryDecision: memoryGuided,
    };
    return observations;
  } finally {
    await mounted.dispose();
    cleanupDir(home);
  }
}
