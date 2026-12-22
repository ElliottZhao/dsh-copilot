/** Bounded in-memory session intake state shared by the lifecycle collaborators. */
import type { SessionLike } from './caller.ts';
import type { SessionEventLike } from './capture.ts';

export interface SessionBuffer {
  readonly seen: Set<number>;
  readonly events: SessionEventLike[];
  maxSeq: number;
}

const MAX_BUFFERED_EVENTS = 800;
const MAX_SEEN_SEQ = 2_000;
const MAX_TRACKED_SESSIONS = 64;

export interface SessionStore {
  /** Remember the latest live Session object (LRU, bounded). */
  remember(session: SessionLike | undefined): void;
  /** Latest remembered live Session object for an id. */
  get(sessionId: string): SessionLike | undefined;
  /** Bounded event buffer for an id, creating it and bumping LRU recency when needed. */
  buffer(sessionId: string): SessionBuffer;
  /** Existing event buffer without creating or touching one. */
  peekBuffer(sessionId: string): SessionBuffer | undefined;
  /** Copy of the buffered events, or undefined when nothing was buffered for this id. */
  bufferedEvents(sessionId: string): readonly SessionEventLike[] | undefined;
  /** Drop all intake state for a disposed session. */
  forget(sessionId: string): void;
  clear(): void;
}

export function createSessionStore(): SessionStore {
  const buffers = new Map<string, SessionBuffer>();
  const sessions = new Map<string, SessionLike>();
  return {
    remember(session) {
      if (session === undefined || typeof session.id !== 'string' || session.id.length === 0) return;
      sessions.delete(session.id);
      sessions.set(session.id, session);
      while (sessions.size > MAX_TRACKED_SESSIONS) {
        const oldest = sessions.keys().next().value;
        if (oldest === undefined) break;
        sessions.delete(oldest);
      }
    },
    get(sessionId) {
      return sessions.get(sessionId);
    },
    buffer(sessionId) {
      let buffer = buffers.get(sessionId);
      if (buffer !== undefined) {
        buffers.delete(sessionId);
        buffers.set(sessionId, buffer);
        return buffer;
      }
      buffer = { seen: new Set(), events: [], maxSeq: -1 };
      buffers.set(sessionId, buffer);
      while (buffers.size > MAX_TRACKED_SESSIONS) {
        const oldest = buffers.keys().next().value;
        if (oldest === undefined) break;
        buffers.delete(oldest);
      }
      return buffer;
    },
    peekBuffer(sessionId) {
      return buffers.get(sessionId);
    },
    bufferedEvents(sessionId) {
      const buffer = buffers.get(sessionId);
      return buffer === undefined ? undefined : buffer.events.slice();
    },
    forget(sessionId) {
      buffers.delete(sessionId);
      sessions.delete(sessionId);
    },
    clear() {
      buffers.clear();
      sessions.clear();
    },
  };
}

/** Append one not-yet-seen event while keeping the bounded seen-set and event ring semantics. */
export function appendBufferedEvent(buffer: SessionBuffer, event: SessionEventLike): void {
  buffer.seen.add(event.seq);
  if (buffer.seen.size > MAX_SEEN_SEQ) {
    const oldest = buffer.seen.values().next().value;
    if (oldest !== undefined) buffer.seen.delete(oldest);
  }
  buffer.events.push(event);
  buffer.maxSeq = Math.max(buffer.maxSeq, event.seq);
  if (buffer.events.length > MAX_BUFFERED_EVENTS) buffer.events.splice(0, buffer.events.length - MAX_BUFFERED_EVENTS);
}
