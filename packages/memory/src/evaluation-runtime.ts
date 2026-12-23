/** Host lifecycle bridge for background evaluation: raw event journal, turn/end triggers and reader. */
import type { EvaluationEventLike, EvaluationServiceEventReader } from './evaluation-contracts.ts';
import type { SessionEventLike } from './capture.ts';
import type { SessionLike } from './caller.ts';
import { enqueueTurnEvaluation, runEvalJobs, type EvaluationHost } from './evaluation-service.ts';

const MAX_RAW_EVENTS_PER_SESSION = 50_000;
const MAX_JOURNAL_SESSIONS = 32;

interface JournalEntry {
  session: SessionLike | undefined;
  events: EvaluationEventLike[];
  seen: Set<number>;
}

export interface EvaluationRuntimeDeps {
  readonly service: EvaluationHost & {
    setEvaluationEventReader?(reader: EvaluationServiceEventReader | undefined): void;
  };
  readonly isDisposed: () => boolean;
  readonly defer: (task: () => Promise<void>) => void;
  readonly getSessionQuery?: (() => unknown) | undefined;
}

export interface EvaluationRuntime extends EvaluationServiceEventReader {
  observe(session: SessionLike | undefined, event: SessionEventLike | undefined): void;
  noteTurnEnd(session: SessionLike | undefined, event: SessionEventLike | undefined): void;
  recover(): void;
  clear(): void;
  /** Host route lookup for background reflection; never exposes events as evidence. */
  sessionFor?(sessionId: string): SessionLike | undefined;
  eventsFor?(sessionId: string): readonly EvaluationEventLike[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function eventSnapshot(event: SessionEventLike): EvaluationEventLike {
  const snapshot: EvaluationEventLike = {
    seq: event.seq, type: event.type, data: event.data,
    ...(event.time === undefined ? {} : { time: event.time }),
    ...(event.surfaceOp === undefined ? {} : { surfaceOp: event.surfaceOp }),
    ...(event.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: event.sourceEventSeqs }),
  };
  return snapshot;
}

export function createEvaluationRuntime(deps: EvaluationRuntimeDeps): EvaluationRuntime {
  const journal = new Map<string, JournalEntry>();
  const entryFor = (sessionId: string): JournalEntry => {
    let entry = journal.get(sessionId);
    if (entry !== undefined) {
      journal.delete(sessionId);
      journal.set(sessionId, entry);
      return entry;
    }
    entry = { session: undefined, events: [], seen: new Set() };
    journal.set(sessionId, entry);
    while (journal.size > MAX_JOURNAL_SESSIONS) {
      const oldest = journal.keys().next().value;
      if (oldest === undefined) break;
      journal.delete(oldest);
    }
    return entry;
  };

  const runtime: EvaluationRuntime = {
    observe(session, event) {
      if (typeof session?.id !== 'string' || session.id.length === 0) return;
      if (event === undefined || typeof event.seq !== 'number' || typeof event.type !== 'string') return;
      const entry = entryFor(session.id);
      entry.session = session;
      if (entry.seen.has(event.seq)) return;
      entry.seen.add(event.seq);
      entry.events.push(eventSnapshot(event));
      if (entry.events.length > MAX_RAW_EVENTS_PER_SESSION) {
        const overflow = entry.events.length - MAX_RAW_EVENTS_PER_SESSION;
        const removed = entry.events.splice(0, overflow);
        for (const item of removed) entry.seen.delete(item.seq);
      }
    },
    noteTurnEnd(session, event) {
      if (typeof session?.id !== 'string' || session.id.length === 0) return;
      const data = asRecord(event?.data);
      const turn = data?.turn;
      if (typeof turn !== 'number' || !Number.isFinite(turn)) return;
      const reason = asRecord(data?.reason);
      const reasonKind = typeof reason?.kind === 'string' ? reason.kind : undefined;
      const endSeq = typeof event?.seq === 'number' ? event.seq : undefined;
      const sessionId = session.id;
      deps.defer(async () => {
        if (deps.isDisposed()) return;
        try {
          await enqueueTurnEvaluation(deps.service, {
            sessionId, turn, ...(endSeq === undefined ? {} : { endSeq }), ...(reasonKind === undefined ? {} : { reasonKind }),
          });
          if (deps.isDisposed()) return;
          await runEvalJobs(deps.service);
        } catch { /* background evaluation is fail-open and must never block the host */ }
      });
    },
    recover() {
      deps.defer(async () => {
        if (deps.isDisposed()) return;
        try { await runEvalJobs(deps.service); } catch { /* startup recovery is fail-open */ }
      });
    },
    async read(sessionId, turn, hints = {}) {
      void turn;
      void hints;
      const entry = journal.get(sessionId);
      const session = entry?.session;
      if (session !== undefined && typeof session.readEvents === 'function') {
        try {
          const read = await session.readEvents(session.firstLiveSeq);
          if (Array.isArray(read) && read.length > 0) return read;
        } catch { /* fall through to sessionQuery / own raw journal */ }
      }
      // Prefer our own raw journal (not the bounded 800-event intake ring); a hanging host
      // reader for an unknown session must not block evaluation of events we already observed.
      if (entry !== undefined && entry.events.length > 0) return [...entry.events];
      const query = deps.getSessionQuery?.();
      const readSession = query !== null && typeof query === 'object' ? (query as { readSession?: unknown }).readSession : undefined;
      if (typeof readSession === 'function') {
        try {
          const result: unknown = await (readSession as (id: string) => Promise<unknown>).call(query, sessionId);
          if (Array.isArray(result) && result.length > 0) return result as EvaluationEventLike[];
          const record = asRecord(result);
          const events = record?.events;
          if (Array.isArray(events) && events.length > 0) return events as EvaluationEventLike[];
          const nested = asRecord(record?.session)?.events;
          if (Array.isArray(nested) && nested.length > 0) return nested as EvaluationEventLike[];
        } catch { /* no persisted session events available */ }
      }
      return undefined;
    },
    clear() { journal.clear(); },
    sessionFor(sessionId: string) { return journal.get(sessionId)?.session; },
    eventsFor(sessionId: string) { return journal.get(sessionId)?.events ?? []; },
  };
  deps.service.setEvaluationEventReader?.(runtime);
  return runtime;
}
