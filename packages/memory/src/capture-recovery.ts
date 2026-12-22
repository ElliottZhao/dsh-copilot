/** Startup capture recovery: durable job replay and bounded reconciliation from live Session logs. */
import { isSubagentSession, type SessionLike } from './caller.ts';
import { sliceCompletedTurn, type SessionEventLike } from './capture.ts';
import type { MemoryService } from './service.ts';
import type { CaptureScheduler, ExtractionJob } from './capture-scheduler.ts';
import type { SessionStore } from './session-store.ts';
import type { SubagentCoordinator } from './subagent-coordinator.ts';

export interface CaptureRecoveryDeps {
  readonly service: MemoryService;
  readonly store: SessionStore;
  readonly scheduler: CaptureScheduler;
  readonly coordinator: SubagentCoordinator;
  readonly hostService: (name: string) => unknown;
  readonly isDisposed: () => boolean;
}

export interface CaptureRecovery {
  /** Replay recoverable durable jobs, then reconcile completed turns missing from the ledger. */
  startupRecovery(): Promise<void>;
  /** Retry durable pending/failed jobs (attempts < 20) after a later live capture succeeds. */
  retryRecoverableJobs(): Promise<void>;
}

const MAX_RECOVERY_JOBS = 20;

export function createCaptureRecovery(deps: CaptureRecoveryDeps): CaptureRecovery {
  const { service, store, scheduler, coordinator } = deps;

  type SessionSnapshot = { readonly session?: { readonly cwd?: string }; readonly inheritedEventCount?: number; readonly events?: readonly SessionEventLike[] };
  const sessionQuery = (): { readSession?: (id: string) => Promise<SessionSnapshot> } | undefined => deps.hostService('sessionQuery') as {
    readSession?: (id: string) => Promise<SessionSnapshot>;
  } | undefined;

  const parseJobPayload = (row: { readonly payloadJson: string }): Record<string, unknown> => {
    try {
      const parsed: unknown = JSON.parse(row.payloadJson);
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch {
      return {};
    }
  };

  const recoverySession = async (
    sessionId: string,
    payload: Record<string, unknown>,
  ): Promise<{ readonly session: SessionLike; readonly events?: readonly SessionEventLike[] } | undefined> => {
    const stores = deps.hostService('sessions') as { get?: (id: string) => SessionLike | undefined } | undefined;
    let live: SessionLike | undefined;
    try { live = store.get(sessionId) ?? stores?.get?.(sessionId); } catch { live = undefined; }
    if (live !== undefined && typeof live.readEvents === 'function') return { session: live };
    const query = sessionQuery();
    if (query !== undefined && typeof query.readSession === 'function') {
      try {
        const snapshot = await query.readSession(sessionId);
        if (snapshot !== null && typeof snapshot === 'object' && Array.isArray(snapshot.events)) {
          const events = snapshot.events;
          const cwd = typeof payload.cwd === 'string' ? payload.cwd
            : (typeof snapshot.session?.cwd === 'string' ? snapshot.session.cwd : undefined);
          const synthetic: SessionLike = {
            id: sessionId,
            ...(cwd === undefined ? {} : { header: { cwd } }),
            ...(typeof snapshot.inheritedEventCount === 'number' ? { inheritedEventCount: snapshot.inheritedEventCount } : {}),
            readEvents: async () => events,
          };
          return { session: synthetic, events };
        }
      } catch { /* fall through */ }
    }
    if (live !== undefined) return { session: live };
    return undefined;
  };

  const recoverPersistedJobs = async (existingJobKeys: ReadonlySet<string>): Promise<void> => {
    if (deps.isDisposed() || !service.config.captureEnabled) return;
    for (const row of service.listRecoverableCaptureJobs()) {
      if (deps.isDisposed() || !service.config.captureEnabled) return;
      const payload = parseJobPayload(row);
      if (row.kind === 'extraction') {
        const turn = typeof row.turn === 'number' ? row.turn : undefined;
        if (turn === undefined) { service.failCaptureJob(row.jobKey, 'MEMORY_CAPTURE_JOB_INVALID'); continue; }
        const runKey = `${row.sessionId}:turn:${turn}`;
        if (service.hasExtractionRun(runKey)) { service.completeCaptureJob(row.jobKey); continue; }
        if (scheduler.isExtractionTracked(runKey)) continue;
        const source = await recoverySession(row.sessionId, payload);
        if (source === undefined) { service.failCaptureJob(row.jobKey, 'MEMORY_SESSION_UNAVAILABLE'); continue; }
        const job: ExtractionJob = {
          session: source.session, turn, endSeq: typeof row.endSeq === 'number' ? row.endSeq : undefined,
          snapshot: source.events ?? [],
          ...(typeof payload.taskId === 'string' ? { taskId: payload.taskId } : {}),
          ...(typeof payload.cwd === 'string' ? { cwd: payload.cwd } : {}),
          ...(typeof payload.projectId === 'string' ? { projectId: payload.projectId } : {}),
          recovered: true,
        };
        await scheduler.runRecoveredExtraction(job, row.jobKey, runKey);
      } else if (row.kind === 'task_experience') {
        await coordinator.runRecoveredTaskExperience(payload, row.jobKey);
      }
    }
  };

  const reconcileCompletedTurnsFromSessionLogs = async (existingJobKeys: ReadonlySet<string>): Promise<void> => {
    if (deps.isDisposed() || !service.config.captureEnabled) return;
    const stores = deps.hostService('sessions') as { list?: () => readonly SessionLike[] } | undefined;
    let sessions: readonly SessionLike[] = [];
    try { const list = stores?.list?.(); if (Array.isArray(list)) sessions = list; } catch { sessions = []; }
    let scheduled = 0;
    for (const session of sessions) {
      if (scheduled >= MAX_RECOVERY_JOBS || deps.isDisposed() || !service.config.captureEnabled) break;
      if (typeof session.id !== 'string' || session.id.length === 0 || isSubagentSession(session)) continue;
      let events: readonly SessionEventLike[] | undefined;
      try {
        if (typeof session.readEvents === 'function') {
          const fromSeq = typeof session.firstLiveSeq === 'number' ? session.firstLiveSeq : 0;
          const read = await session.readEvents(fromSeq);
          if (Array.isArray(read)) events = read;
        }
      } catch { events = undefined; }
      if (events === undefined) {
        const query = sessionQuery();
        try {
          const snapshot = await query?.readSession?.(session.id);
          if (snapshot !== undefined && Array.isArray(snapshot.events)) events = snapshot.events;
        } catch { /* bounded startup reconciliation is fail-open */ }
      }
      if (events === undefined) continue;
      for (let index = events.length - 1; index >= 0 && scheduled < MAX_RECOVERY_JOBS; index -= 1) {
        const event = events[index];
        if (event?.type !== 'turn/end' || typeof event.data?.turn !== 'number') continue;
        const reason = event.data.reason;
        if (reason === null || typeof reason !== 'object' || (reason as { kind?: unknown }).kind !== 'completed') continue;
        const turn = event.data.turn;
        const runKey = `${session.id}:turn:${turn}`;
        if (service.hasExtractionRun(runKey) || scheduler.isExtractionTracked(runKey)
          || existingJobKeys.has(`extraction:${runKey}`)) continue;
        const slice = sliceCompletedTurn(events, {
          turn, endSeq: event.seq,
          ...(typeof session.firstLiveSeq === 'number' ? { firstLiveSeq: session.firstLiveSeq } : {}),
        });
        if (slice === undefined) continue;
        scheduler.scheduleExtraction(session, turn, event.seq);
        scheduled += 1;
      }
    }
  };

  let persistedRecovery: Promise<void> | undefined;
  const recoverPersisted = (): Promise<void> => {
    if (persistedRecovery !== undefined) return persistedRecovery;
    const run = (async () => {
      if (deps.isDisposed() || !service.config.captureEnabled) return;
      const existing = new Set(service.listRecoverableCaptureJobs().map((row) => row.jobKey));
      await recoverPersistedJobs(existing);
    })().finally(() => {
      if (persistedRecovery === run) persistedRecovery = undefined;
    });
    persistedRecovery = run;
    return run;
  };
  const startupRecovery = async (): Promise<void> => {
    const existing = new Set(service.listRecoverableCaptureJobs().map((row) => row.jobKey));
    await recoverPersisted();
    await reconcileCompletedTurnsFromSessionLogs(existing);
  };

  return { startupRecovery, retryRecoverableJobs: recoverPersisted };
}
