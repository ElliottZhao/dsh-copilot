/**
 * Cordis host lifecycle adapter for the Rust memory core.
 *
 * It only translates host session/subagent events into MemoryModule calls and renders returned
 * records into a pre-step message. Capture is a deterministic session_log envelope of directly
 * captureable user/assistant text; the legacy TS LLM extraction/consolidation/reflection
 * orchestration was removed with the old domain implementation.
 */
import type { CallCtx, ScopeRef, DomainError } from 'dsh-copilot-contracts';
import type { MemoryModule, MemoryRecord, TaskRunInput } from 'dsh-copilot-contracts/memory';
import { MEMORY_NOTICE, MemoryError, type ResolvedMemoryConfig } from '../contracts.ts';
import {
  HostContextRuntime, isSubagentSession, messageText, stripAgentPrefix, textFromContent,
  type RecallPreStepPayload, type SessionEventLike, type SessionLike, type SubagentRunInfo,
} from './host-context.ts';

export interface MemoryLifecycleOptions {
  readonly runtime: HostContextRuntime;
  readonly config: ResolvedMemoryConfig;
  readonly idGenerator?: (prefix?: string) => string;
}

export interface MemoryLifecycleHandle {
  readonly whenIdle: () => Promise<void>;
  readonly dispose: () => Promise<void>;
}

interface Buffered {
  readonly events: SessionEventLike[];
}

interface TrackedRun {
  readonly runId: string;
  readonly childSessionId: string;
  readonly parentSessionId: string;
  readonly provider: string;
  readonly local: boolean;
  readonly taskId: string | undefined;
  readonly startedAt: string;
  readonly startPromise: Promise<boolean>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function hasToolCallBlock(content: unknown): boolean {
  return Array.isArray(content) && content.some((block) =>
    block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'tool-call');
}

function scopeFor(actor: CallCtx['actor'], taskId: string | undefined, sessionId: string): ScopeRef {
  const task = taskId === undefined ? undefined : actor.scopes.find((scope) => scope.kind === 'task' && scope.id === taskId);
  if (task !== undefined) return task;
  const session = actor.scopes.find((scope) => scope.kind === 'session' && scope.id === sessionId);
  if (session !== undefined) return session;
  const first = actor.scopes[0];
  if (first === undefined) throw new MemoryError('MEMORY_SCOPE_UNAVAILABLE', 'no host-derived memory scope is available');
  return first;
}

/**
 * Default team scope rule for host auto-capture: events carry no trustworthy team context, so
 * automatic capture never infers or invents a team. It uses a team space only when the owner
 * explicitly configured `captureTeamScopeId`; otherwise runs stay owned by project/task. Rust
 * still enforces live team write membership on every write, so a non-member configuration is
 * fail-open and records nothing to the team.
 */
function captureTeamScope(config: ResolvedMemoryConfig): ScopeRef | undefined {
  const id = config.captureTeamScopeId?.trim();
  return id === undefined || id.length === 0 ? undefined : { kind: 'team', id };
}

function recordLine(record: MemoryRecord): string {
  return `- [${record.status}/${record.kind}] ${record.excerpt} (id ${record.id}; scope ${record.scope.kind}:${record.scope.id})`;
}

function isoFromTime(time: unknown): string | undefined {
  if (typeof time !== 'number' || !Number.isFinite(time)) return undefined;
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** Slice the buffered events of one completed turn (translation only, no interpretation). */
function turnSlice(events: readonly SessionEventLike[], turn: number, endSeq: number): readonly SessionEventLike[] {
  let startIndex = -1;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined) continue;
    if (event.seq === endSeq) { startIndex = index - 1; break; }
  }
  if (startIndex < 0) startIndex = 0;
  let turnStart = -1;
  for (let index = startIndex; index >= 0; index -= 1) {
    const event = events[index];
    if (event !== undefined && event.type === 'turn/start' && asRecord(event.data)?.turn === turn) { turnStart = index; break; }
  }
  const endIndex = events.findIndex((entry) => entry.seq === endSeq);
  return events.slice(turnStart < 0 ? 0 : turnStart, endIndex + 1);
}

function directUserText(slice: readonly SessionEventLike[]): string {
  for (const event of slice) {
    if (event.type !== 'user/message') continue;
    const data = asRecord(event.data);
    if (data === undefined || data.role !== undefined && data.role !== 'user') continue;
    if (asRecord(data.source)?.kind !== 'user') continue;
    const text = stripAgentPrefix(textFromContent(data.content).replace(/\s+/gu, ' ').trim());
    if (text.length > 0) return text;
  }
  return '';
}

function lastAssistantText(slice: readonly SessionEventLike[]): string {
  for (let index = slice.length - 1; index >= 0; index -= 1) {
    const event = slice[index];
    if (event === undefined || event.type !== 'assistant/message') continue;
    const data = asRecord(event.data);
    if (data === undefined) continue;
    const message = asRecord(data.message) ?? data;
    const text = messageText(message).replace(/\s+/gu, ' ').trim();
    if (text.length > 0) return text;
  }
  return '';
}

/** Collect the directly capturable text of one completed turn (no inference, no LLM). */
function collectTurnBlocks(events: readonly SessionEventLike[]): { content: string; locator: string; occurredAt?: string }[] {
  const blocks: { content: string; locator: string; occurredAt?: string }[] = [];
  const occurred = (time: number | undefined): { occurredAt?: string } => {
    if (typeof time !== 'number' || !Number.isFinite(time)) return {};
    const date = new Date(time);
    return Number.isNaN(date.getTime()) ? {} : { occurredAt: date.toISOString() };
  };
  for (const event of events) {
    if (event.type === 'user/message') {
      const data = asRecord(event.data);
      if (data === undefined) continue;
      if (data.role !== undefined && data.role !== 'user') continue;
      const source = asRecord(data.source);
      if (source?.kind !== 'user') continue;
      const text = stripAgentPrefix(textFromContent(data.content).replace(/\s+/gu, ' ').trim());
      if (text.length === 0) continue;
      blocks.push({ content: text, locator: `message:${typeof data.id === 'string' ? data.id : event.seq}`, ...occurred(event.time) });
    }
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined || event.type !== 'assistant/message') continue;
    const data = asRecord(event.data);
    if (data === undefined) continue;
    if (data.interrupted === true) break;
    const message = asRecord(data.message) ?? data;
    if (message.interrupted === true) break;
    if (message.role !== undefined && message.role !== 'assistant') break;
    const source = asRecord(message.source);
    if (source !== undefined && source.kind !== undefined && source.kind !== 'model') break;
    if (hasToolCallBlock(message.content)) break;
    const text = textFromContent(message.content).replace(/\s+/gu, ' ').trim();
    if (text.length > 0) {
      blocks.push({ content: text, locator: `message:${typeof message.id === 'string' ? message.id : event.seq}`, ...occurred(event.time) });
    }
    break;
  }
  return blocks.slice(0, 32);
}

export function attachMemoryLifecycle(
  ctx: unknown,
  module: MemoryModule,
  options: MemoryLifecycleOptions,
): MemoryLifecycleHandle {
  const { runtime, config } = options;
  const buffers = new Map<string, Buffered>();
  const runs = new Map<string, TrackedRun>();
  const recalled = new Map<string, Set<number>>();
  const pending = new Set<Promise<void>>();
  let disposed = false;

  const track = (task: Promise<void>): void => {
    pending.add(task);
    void task.catch(() => { /* lifecycle work is fail-open */ }).finally(() => { pending.delete(task); });
  };

  const rememberEvent = (sessionId: string, event: SessionEventLike): readonly SessionEventLike[] | undefined => {
    let buffer = buffers.get(sessionId);
    if (buffer === undefined) {
      buffer = { events: [] };
      buffers.set(sessionId, buffer);
    }
    const events = buffer.events;
    if (events.some((entry) => entry.seq === event.seq)) return undefined;
    events.push(event);
    events.sort((left, right) => left.seq - right.seq);
    if (events.length > 500) events.splice(0, events.length - 500);
    return events;
  };

  const captureTurn = (session: SessionLike, turn: number, endSeq: number, events: readonly SessionEventLike[]): void => {
    if (!config.captureEnabled) return;
    if (isSubagentSession(session)) return;
    const sessionId = session.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    const slice = turnSlice(events, turn, endSeq);
    const blocks = collectTurnBlocks(slice);
    if (blocks.length === 0) return;
    track((async () => {
      if (disposed) return;
      const taskId = runtime.taskIdForTurn(sessionId, turn);
      const actor = runtime.actorForSession(session, turn);
      const scope = scopeFor(actor, taskId, sessionId);
      const callCtx = runtime.callCtx(actor, 'capture');
      await module.ingest({
        action: 'envelope',
        envelope: {
          sourceKind: 'session_log',
          sourceId: sessionId + ':turn:' + turn,
          sourceLocator: 'session://' + sessionId + '/events/' + endSeq,
          recordedAt: runtime.now(),
          scope,
          blocks: blocks.map((block, ordinal) => ({
            ordinal, content: block.content, locator: block.locator,
            ...(block.occurredAt === undefined ? {} : { occurredAt: block.occurredAt }),
          })),
        },
      }, callCtx);
    })());
  };

  const recordMainAgentTurn = (session: SessionLike, turn: number, endSeq: number, events: readonly SessionEventLike[], stopReason: string): void => {
    if (!config.captureEnabled || isSubagentSession(session)) return;
    const sessionId = session.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    const slice = turnSlice(events, turn, endSeq);
    const intent = directUserText(slice);
    if (intent.length === 0) return;
    const taskId = runtime.taskIdForTurn(sessionId, turn);
    const actor = runtime.actorForSession(session, turn);
    const project = actor.scopes.find((scope) => scope.kind === 'project');
    const team = captureTeamScope(config);
    const startedAt = isoFromTime(slice[0]?.time) ?? runtime.now();
    const endedAt = runtime.now();
    const input: TaskRunInput = {
      taskId, parentSessionId: sessionId, childSessionId: sessionId, runId: '',
      provider: 'main-agent', local: false, origin: 'main_agent',
      stopReason, resultSummary: lastAssistantText(slice), intent,
      ...(project === undefined ? {} : { projectId: project.id }),
      ...(team === undefined ? {} : { scope: team }),
      startedAt, endedAt, recordedAt: endedAt,
    };
    track((async () => {
      if (disposed) return;
      try {
        await module.govern({ action: 'record-task-run', input }, runtime.callCtx(actor, 'capture'));
      } catch { /* main-agent capture is fail-open */ }
    })());
  };

  const onSessionEvent = (session: SessionLike | undefined, event: SessionEventLike | undefined): void => {
    try {
      if (disposed || session === undefined || typeof session.id !== 'string' || event === undefined) return;
      if (typeof event.seq !== 'number' || typeof event.type !== 'string') return;
      const sessionId = session.id;
      const isSubagent = isSubagentSession(session);
      const data = asRecord(event.data);
      if (event.type === 'turn/start' && typeof data?.turn === 'number') {
        runtime.noteTurnStart(sessionId, data.turn, isSubagent);
      }
      if (event.type === 'turn/end' && typeof data?.turn === 'number') {
        runtime.noteTurnEnd(sessionId, data.turn, isSubagent);
      }
      const events = rememberEvent(sessionId, event);
      if (events === undefined) return;
      if (event.type === 'turn/end' && typeof data?.turn === 'number') {
        const reason = asRecord(data.reason);
        if (reason?.kind === 'completed') captureTurn(session, data.turn, event.seq, events);
        recordMainAgentTurn(session, data.turn, event.seq, events, typeof reason?.kind === 'string' && reason.kind.length > 0 ? reason.kind : 'unknown');
      }
    } catch { /* host listeners never propagate */ }
  };

  const onPreStep = async (payload: RecallPreStepPayload, next: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> => {
    const decision = await next();
    try {
      if (disposed || !config.recallEnabled) return decision;
      const session = payload.agent?.session;
      if (session === undefined || typeof session.id !== 'string' || session.id.length === 0) return decision;
      const messages = Array.isArray(decision.messages) ? decision.messages : Array.isArray(payload.messages) ? payload.messages : [];
      let query = '';
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index] as { role?: unknown } | undefined;
        if (message?.role !== undefined && message.role !== 'user' && message.role !== 'human') continue;
        const text = stripAgentPrefix(messageText(message));
        if (text.length > 0) { query = text.slice(0, 500); break; }
      }
      if (query.length === 0) return decision;
      const turn = typeof payload.turn === 'number' ? payload.turn : -1;
      const seen = recalled.get(session.id) ?? new Set<number>();
      if (seen.has(turn)) return decision;
      seen.add(turn);
      recalled.set(session.id, seen);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(1, config.recallBudgetMs));
      timer.unref?.();
      try {
        const actor = runtime.actorForSession(session, typeof payload.turn === 'number' ? payload.turn : undefined);
        const deadline = new Date(Date.now() + Math.max(1, config.recallBudgetMs)).toISOString();
        const signal = payload.signal === undefined ? controller.signal : AbortSignal.any([payload.signal, controller.signal]);
        const ctx: CallCtx = { ...runtime.callCtx(actor, 'system', signal), deadline };
        const taskScope = actor.scopes.find((scope) => scope.kind === 'task');
        const receiptScope = taskScope ?? { kind: 'session' as const, id: session.id };
        const result = await module.recall({
        query, statuses: ['active'], includeHistory: false, deep: false,
        limit: config.recallLimit,
        sessionId: session.id,
        receipt: {
            surface: 'auto_card', sessionId: session.id, scope: receiptScope,
            ...(taskScope === undefined ? {} : { taskId: taskScope.id }),
            ...(turn >= 0 ? { turn } : {}),
          },
        }, ctx);
        const worldPredictions = result.worldPredictions ?? [];
        if (disposed || (result.items.length === 0 && worldPredictions.length === 0)) return decision;
        const text = [MEMORY_NOTICE, '', ...result.items.map(recordLine), ...worldPredictions.map((prediction) => prediction.text)].join('\n');
        const id = options.idGenerator?.('message') ?? ('memory-recall-' + runtime.nextRequestId());
        const outgoing = [...messages, { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'copilot-memory', form: 'recall' } }];
        return { ...decision, messages: outgoing };
      } finally {
        clearTimeout(timer);
      }
    } catch { /* recall is fail-open */ return decision; }
  };

  const recordTaskExperience = (run: TrackedRun, info: { readonly stopReason?: string; readonly lastAssistantMessage?: unknown }): void => {
    if (!config.captureEnabled || run.taskId === undefined) return;
    const stopReason = typeof info.stopReason === 'string' && info.stopReason.length > 0 ? info.stopReason : 'unknown';
    const endedAt = runtime.now();
    const summarySource = messageText(info.lastAssistantMessage).replace(/\s+/gu, ' ').trim();
    // The host sends only facts it observed. Exact stop-reason classification, root turn parsing,
    // empty-summary fallback and the lineage tree are all derived by the Rust memory domain.
    const input: TaskRunInput = {
      taskId: run.taskId, parentSessionId: run.parentSessionId,
      childSessionId: run.childSessionId, runId: run.runId, provider: run.provider, local: run.local,
      origin: run.local ? 'local_subagent' : 'external_agent',
      stopReason, resultSummary: summarySource, startedAt: run.startedAt, endedAt, recordedAt: endedAt,
      ...(captureTeamScope(config) === undefined ? {} : { scope: captureTeamScope(config)! }),
    };
    track((async () => {
      if (disposed) return;
      await run.startPromise.catch(() => false);
      if (disposed) return;
      const session = { id: run.childSessionId };
      try {
        const actor = runtime.actorForSession(session);
        await module.govern({ action: 'record-task-run', input }, runtime.callCtx(actor, 'capture'));
      } catch { /* task experience capture is fail-open */ }
    })());
  };

  const onSubagentStart = (info: SubagentRunInfo | undefined): void => {
    try {
      if (disposed || info === undefined || typeof info.runId !== 'string' || info.runId.length === 0) return;
      const child = info.id;
      const parent = info.parentSessionId;
      if (typeof child !== 'string' || child.length === 0 || typeof parent !== 'string' || parent.length === 0) return;
      runtime.noteSubagentStart(info);
      const parentRun = [...runs.values()].find((entry) => entry.childSessionId === parent);
      const taskId = runtime.taskIdForSession(parent) ?? parentRun?.taskId;
      const startedAt = runtime.now();
      const provider = typeof info.provider === 'string' ? info.provider : '';
      const origin = info.local === true ? 'local_subagent' : 'external_agent';
      const team = captureTeamScope(config);
      let startPromise: Promise<boolean> = Promise.resolve(false);
      if (taskId !== undefined) {
        const startInput: TaskRunInput = {
          taskId, parentSessionId: parent, childSessionId: child, runId: info.runId,
          provider, local: info.local === true, origin, phase: 'started', startedAt,
          ...(team === undefined ? {} : { scope: team }),
          ...(parentRun === undefined ? {} : { parentRunId: parentRun.runId }),
        };
        startPromise = (async () => {
          try {
            await module.govern({ action: 'record-task-run', input: startInput }, runtime.callCtx(runtime.actorForSession({ id: child }), 'capture'));
            return true;
          } catch { return false; }
        })();
        track(startPromise.then(() => {}));
      }
      runs.set(info.runId, {
        runId: info.runId, childSessionId: child, parentSessionId: parent,
        provider, local: info.local === true, taskId, startedAt, startPromise,
      });
    } catch { /* fail-open */ }
  };

  const onSubagentEnd = (info: { readonly runId?: string; readonly id?: string; readonly stopReason?: string; readonly lastAssistantMessage?: unknown } | undefined): void => {
    try {
      if (disposed || info === undefined || typeof info.runId !== 'string') return;
      const run = runs.get(info.runId);
      if (run === undefined) return;
      if (typeof info.id === 'string' && info.id.length > 0 && info.id !== run.childSessionId) return;
      runs.delete(info.runId);
      runtime.noteSubagentEnd({ runId: info.runId, id: run.childSessionId });
      recordTaskExperience(run, info);
    } catch { /* fail-open */ }
  };

  const onSessionDisposed = (session: SessionLike | undefined): void => {
    try {
      if (typeof session?.id !== 'string') return;
      buffers.delete(session.id);
      recalled.delete(session.id);
      runtime.clearSession(session.id);
    } catch { /* fail-open */ }
  };

  interface EventHost {
    on?(name: string, listener: (...args: never[]) => unknown, options?: { prepend?: boolean }): () => boolean;
  }
  const host = ctx as EventHost;
  const offs: (() => unknown)[] = [];
  if (typeof host?.on === 'function') {
    offs.push(host.on('session/event', onSessionEvent as unknown as (...args: never[]) => unknown));
    offs.push(host.on('agent/pre-step', onPreStep as unknown as (...args: never[]) => unknown, { prepend: true }));
    offs.push(host.on('subagent/start', onSubagentStart as unknown as (...args: never[]) => unknown));
    offs.push(host.on('subagent/end', onSubagentEnd as unknown as (...args: never[]) => unknown));
    offs.push(host.on('session/disposed', onSessionDisposed as unknown as (...args: never[]) => unknown));
  }

  return {
    whenIdle: async () => {
      while (pending.size > 0) await Promise.all([...pending].map((task) => task.catch(() => {})));
    },
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      for (const off of offs) { try { off(); } catch { /* already removed */ } }
      await Promise.all([...pending].map((task) => task.catch(() => {})));
      buffers.clear();
      runs.clear();
      recalled.clear();
      runtime.clearAll();
    },
  };
}
