/** Subagent lineage pairing and task-experience capture coordination. */
import type { SessionEventLike } from './capture.ts';
import { resolveProjectId, type CallerScopeRuntime, type SessionLike } from './caller.ts';
import { buildTaskExperienceDraft } from './task-experience.ts';
import type { MemoryService } from './service.ts';
import type { CaptureScheduler } from './capture-scheduler.ts';
import type { SessionStore } from './session-store.ts';
import type { RecallInjector, RecallPreStepPayload } from './recall.ts';
import { captureErrorCode } from './service-utils.ts';

export interface PendingSubagentRun {
  readonly runId: string;
  readonly childSessionId: string;
  readonly parentSessionId: string;
  readonly provider: string;
  readonly local: boolean;
  readonly startedAt: string;
  readonly startBoundarySeq: number | undefined;
  readonly previousConsumedSeq: number | undefined;
  readonly inheritedEventCount: number | undefined;
  readonly firstLiveSeq: number | undefined;
  readonly taskId: string | undefined;
  readonly rootSessionId: string;
  readonly rootTurn: number;
  readonly depth: number;
  readonly ancestorRunIds: readonly string[];
  readonly activationIndex: number;
  readonly projectId: string | undefined;
  readonly cwd: string | undefined;
  stashedSnapshot?: { readonly events: readonly SessionEventLike[]; readonly session: SessionLike | undefined } | undefined;
}

export interface TaskExperienceJob {
  readonly run: PendingSubagentRun;
  readonly stopReason: string;
  readonly lastAssistantMessage: unknown;
  readonly endedAt: string;
  readonly endBoundarySeq: number | undefined;
  readonly snapshotEvents: readonly SessionEventLike[] | undefined;
  readonly snapshotSession: SessionLike | undefined;
  readonly recovered?: boolean | undefined;
}

interface ChildScopedRegistration {
  readonly runId: string;
  readonly dispose: () => void;
}

export interface SubagentStartInfo {
  readonly runId?: string;
  readonly provider?: string;
  readonly parentSessionId?: string;
  readonly id?: string;
  readonly local?: boolean;
}

export interface SubagentEndInfo {
  readonly runId?: string;
  readonly id?: string;
  readonly stopReason?: string;
  readonly lastAssistantMessage?: unknown;
}

export interface SubagentCoordinatorDeps {
  readonly service: MemoryService;
  readonly runtime: CallerScopeRuntime;
  readonly store: SessionStore;
  readonly scheduler: CaptureScheduler;
  readonly recall: RecallInjector;
  readonly hostService: (name: string) => unknown;
  readonly isDisposed: () => boolean;
}

export interface SubagentCoordinator {
  /** Pending activation run id for a child session (recall dedupe fallback). */
  pendingRunIdForChild(childSessionId: string): string | undefined;
  /** True when a child-scoped pre-step listener already owns recall for this session. */
  hasScopedChildListener(childSessionId: string): boolean;
  /** Preserve the last buffered snapshot and detach the child-scoped listener on session disposal. */
  onSessionDisposed(session: SessionLike): void;
  onSubagentStart(info: SubagentStartInfo | undefined): void;
  onSubagentEnd(info: SubagentEndInfo | undefined): void;
  /** True when a task-experience job is active or completed in this process. */
  isTaskExperienceTracked(key: string): boolean;
  /** Execute a recovered task-experience job from the durable capture queue. */
  runRecoveredTaskExperience(payload: Record<string, unknown>, jobKey: string): Promise<void>;
  /** Dispose every child-scoped pre-step registration (plugin unload). */
  disposeChildScopes(): void;
  /** Clear in-memory pairing and dedupe state after pending work drained on dispose. */
  clear(): void;
}

const MAX_COMPLETED_RUNS = 1_000;

function parseTaskId(taskId: string): { readonly rootSessionId: string; readonly rootTurn: number } {
  const marker = ':turn:';
  const index = taskId.lastIndexOf(marker);
  if (index > 0) {
    const turn = Number(taskId.slice(index + marker.length));
    return { rootSessionId: taskId.slice(0, index), rootTurn: Number.isInteger(turn) && turn >= 0 ? turn : 0 };
  }
  return { rootSessionId: taskId, rootTurn: 0 };
}

function maxCapturedSeq(events: readonly SessionEventLike[] | undefined, endBoundarySeq: number | undefined): number | undefined {
  let maxSeq: number | undefined;
  for (const event of events ?? []) {
    if (typeof event.seq !== 'number') continue;
    if (endBoundarySeq !== undefined && event.seq >= endBoundarySeq) continue;
    if (maxSeq === undefined || event.seq > maxSeq) maxSeq = event.seq;
  }
  return maxSeq;
}

function resolveActivationEndBoundarySeq(
  session: SessionLike | undefined,
  snapshotEvents: readonly SessionEventLike[] | undefined,
  buffer: { readonly maxSeq: number } | undefined,
): number | undefined {
  const candidates: number[] = [];
  if (typeof session?.seq === 'number' && Number.isFinite(session.seq)) candidates.push(session.seq);
  if (buffer !== undefined && buffer.maxSeq >= 0) candidates.push(buffer.maxSeq + 1);
  const snapshotMax = maxCapturedSeq(snapshotEvents, undefined);
  if (snapshotMax !== undefined) candidates.push(snapshotMax + 1);
  return candidates.length === 0 ? undefined : Math.max(...candidates);
}

export function createSubagentCoordinator(deps: SubagentCoordinatorDeps): SubagentCoordinator {
  const { service, runtime, store, scheduler, recall } = deps;
  const pendingRuns = new Map<string, PendingSubagentRun>();
  const pendingRunByChild = new Map<string, string>();
  const childScoped = new Map<string, ChildScopedRegistration>();
  const lastConsumedSeqByChild = new Map<string, number>();
  const lastEndBoundarySeqByChild = new Map<string, number>();
  const activationCounts = new Map<string, number>();
  const completedSubagentKeys = new Set<string>();
  const activeTaskExperienceKeys = new Set<string>();
  const completedTaskExperienceKeys = new Set<string>();

  const disposeChildScope = (childSessionId: string): void => {
    const entry = childScoped.get(childSessionId);
    if (entry === undefined) return;
    childScoped.delete(childSessionId);
    try { entry.dispose(); } catch { /* child-scoped cleanup is fail-open */ }
  };

  const rememberCompletedSubagent = (activationKey: string): void => {
    completedSubagentKeys.add(activationKey);
    while (completedSubagentKeys.size > MAX_COMPLETED_RUNS) {
      const oldest = completedSubagentKeys.values().next().value;
      if (oldest === undefined) break;
      completedSubagentKeys.delete(oldest);
    }
  };

  const rememberCompletedTaskExperience = (key: string): void => {
    completedTaskExperienceKeys.add(key);
    while (completedTaskExperienceKeys.size > MAX_COMPLETED_RUNS) {
      const oldest = completedTaskExperienceKeys.values().next().value;
      if (oldest === undefined) break;
      completedTaskExperienceKeys.delete(oldest);
    }
  };

  const taskExperiencePayload = (job: TaskExperienceJob): Record<string, unknown> => ({
    run: {
      runId: job.run.runId, childSessionId: job.run.childSessionId, parentSessionId: job.run.parentSessionId,
      provider: job.run.provider, local: job.run.local, startedAt: job.run.startedAt,
      ...(job.run.startBoundarySeq === undefined ? {} : { startBoundarySeq: job.run.startBoundarySeq }),
      ...(job.run.previousConsumedSeq === undefined ? {} : { previousConsumedSeq: job.run.previousConsumedSeq }),
      ...(job.run.inheritedEventCount === undefined ? {} : { inheritedEventCount: job.run.inheritedEventCount }),
      ...(job.run.firstLiveSeq === undefined ? {} : { firstLiveSeq: job.run.firstLiveSeq }),
      ...(job.run.taskId === undefined ? {} : { taskId: job.run.taskId }),
      rootSessionId: job.run.rootSessionId, rootTurn: job.run.rootTurn, depth: job.run.depth,
      ancestorRunIds: [...job.run.ancestorRunIds], activationIndex: job.run.activationIndex,
      ...(job.run.projectId === undefined ? {} : { projectId: job.run.projectId }),
      ...(job.run.cwd === undefined ? {} : { cwd: job.run.cwd }),
    },
    stopReason: job.stopReason, endedAt: job.endedAt,
    ...(job.endBoundarySeq === undefined ? {} : { endBoundarySeq: job.endBoundarySeq }),
  });

  const runTaskExperience = async (job: TaskExperienceJob): Promise<boolean> => {
    const run = job.run;
    if (deps.isDisposed() || !service.config.captureEnabled) return false;
    if (service.hasTaskExperience(run.childSessionId, run.runId)) return true;
    const childId = run.childSessionId;
    let events: readonly SessionEventLike[] | undefined;
    let inheritedEventCount = run.inheritedEventCount;
    let firstLiveSeq = run.firstLiveSeq;
    let sessionCwd: string | undefined;
    const query = deps.hostService('sessionQuery') as {
      readSession?: (id: string) => Promise<{ session?: { cwd?: string }; inheritedEventCount?: number; events?: readonly SessionEventLike[] }>;
    } | undefined;
    if (query !== undefined && typeof query.readSession === 'function') {
      try {
        const snapshot = await query.readSession(childId);
        if (snapshot !== null && typeof snapshot === 'object' && Array.isArray(snapshot.events)) {
          events = snapshot.events;
          if (typeof snapshot.inheritedEventCount === 'number') inheritedEventCount = snapshot.inheritedEventCount;
          if (typeof snapshot.session?.cwd === 'string') sessionCwd = snapshot.session.cwd;
        }
      } catch { /* fall back to live session or buffered snapshot */ }
    }
    if (deps.isDisposed()) return false;
    const session = job.snapshotSession ?? store.get(childId);
    if (events === undefined && session !== undefined && typeof session.readEvents === 'function') {
      try {
        const fromSeq = Math.max(0, run.startBoundarySeq ?? 0, inheritedEventCount ?? 0);
        const read = await session.readEvents(fromSeq);
        if (Array.isArray(read)) events = read;
        if (typeof session.inheritedEventCount === 'number') inheritedEventCount = session.inheritedEventCount;
        if (typeof session.firstLiveSeq === 'number') firstLiveSeq = session.firstLiveSeq;
        if (sessionCwd === undefined) sessionCwd = session.header?.cwd;
      } catch { /* fall through to buffered events */ }
    }
    if (deps.isDisposed()) return false;
    if (events === undefined) {
      events = job.snapshotEvents ?? store.bufferedEvents(childId);
      if (events === undefined && job.recovered !== true) events = [];
    }
    if (job.recovered === true && events === undefined) {
      throw new Error('task experience source session unavailable');
    }
    if (events === undefined) events = [];
    if (run.taskId === undefined) throw new Error('task experience has no host-derived task');
    const taskId = run.taskId;
    const cwd = run.cwd ?? sessionCwd;
    const projectId = run.projectId ?? resolveProjectId(cwd);
    const draft = buildTaskExperienceDraft({
      childSessionId: run.childSessionId,
      runId: run.runId,
      provider: run.provider,
      parentSessionId: run.parentSessionId,
      stopReason: job.stopReason,
      lastAssistantMessage: job.lastAssistantMessage,
      events,
      inheritedEventCount,
      firstLiveSeq,
      startBoundarySeq: run.startBoundarySeq,
      endBoundarySeq: job.endBoundarySeq,
      previousConsumedSeq: run.previousConsumedSeq,
      taskId,
      projectId,
      lineage: {
        taskId,
        rootSessionId: run.rootSessionId,
        rootTurn: run.rootTurn,
        parentSessionId: run.parentSessionId,
        childSessionId: run.childSessionId,
        runId: run.runId,
        provider: run.provider,
        depth: run.depth,
        ancestorRunIds: run.ancestorRunIds,
        activationIndex: run.activationIndex,
      },
      startedAt: run.startedAt,
      endedAt: job.endedAt,
      maxExcerptChars: service.config.maxExcerptChars,
    });
    if (deps.isDisposed() || !service.config.captureEnabled) return false;
    const result = await service.recordTaskExperience(draft);
    const maxSeq = maxCapturedSeq(events, job.endBoundarySeq);
    if (maxSeq !== undefined) lastConsumedSeqByChild.set(childId, Math.max(lastConsumedSeqByChild.get(childId) ?? -1, maxSeq));
    return result.inserted || result.record !== undefined;
  };

  const executeTaskExperience = async (job: TaskExperienceJob, jobKey: string, persist: boolean): Promise<boolean> => {
    if (job.run.taskId === undefined) return false;
    if (persist) {
      service.enqueueCaptureJob({
        jobKey, kind: 'task_experience', sessionId: job.run.childSessionId,
        payload: taskExperiencePayload(job),
      });
    }
    if (!service.beginCaptureJob(jobKey)) return true;
    try {
      const captured = await runTaskExperience(job);
      if (captured) { service.completeCaptureJob(jobKey); return true; }
      if (!deps.isDisposed() && service.config.captureEnabled) service.failCaptureJob(jobKey, 'MEMORY_CAPTURE_INCOMPLETE');
      return false;
    } catch (error) {
      if (!deps.isDisposed() && service.config.captureEnabled) service.failCaptureJob(jobKey, captureErrorCode(error));
      throw error;
    }
  };

  const scheduleTaskExperience = (job: TaskExperienceJob): void => {
    if (deps.isDisposed() || !service.config.captureEnabled) return;
    const key = `${job.run.childSessionId}:${job.run.runId}`;
    if (activeTaskExperienceKeys.has(key) || completedTaskExperienceKeys.has(key)) return;
    activeTaskExperienceKeys.add(key);
    scheduler.schedule('task_experience', {
      run: () => executeTaskExperience(job, `task-experience:${key}`, true),
      onSettled: (ok) => {
        activeTaskExperienceKeys.delete(key);
        if (ok) rememberCompletedTaskExperience(key);
      },
    });
  };

  const onSubagentStart = (info: SubagentStartInfo | undefined): void => {
    try {
      if (deps.isDisposed() || info === undefined || typeof info.runId !== 'string' || info.runId.length === 0) return;
      const childId = typeof info.id === 'string' ? info.id : '';
      const parentId = typeof info.parentSessionId === 'string' ? info.parentSessionId : '';
      if (childId.length === 0 || parentId.length === 0) return;
      const activationKey = `${childId}:${info.runId}`;
      if (pendingRuns.has(info.runId) || completedSubagentKeys.has(activationKey)) return;
      const local = info.local === true;
      const provider = typeof info.provider === 'string' ? info.provider : '';
      const agents = deps.hostService('agents') as {
        get?: (id: string) => {
          session?: SessionLike;
          ctx?: { on?: (name: string, listener: (...args: never[]) => unknown, options?: { prepend?: boolean }) => (() => void) | undefined };
        } | undefined;
      } | undefined;
      let agent: { session?: SessionLike; ctx?: { on?: (name: string, listener: (...args: never[]) => unknown, options?: { prepend?: boolean }) => (() => void) | undefined } } | undefined;
      try { agent = agents?.get?.(childId); } catch { agent = undefined; }
      const session = agent?.session ?? store.get(childId);
      if (session !== undefined) store.remember(session);
      runtime.noteSubagentStart(info);
      const startedAt = service.currentTime;
      const taskId = runtime.taskIdForSession(parentId);
      const parsed = taskId === undefined ? { rootSessionId: parentId, rootTurn: 0 } : parseTaskId(taskId);
      let parentRun: PendingSubagentRun | undefined;
      for (const candidate of pendingRuns.values()) {
        if (candidate.childSessionId === parentId) { parentRun = candidate; break; }
      }
      const ancestorRunIds = parentRun === undefined ? [] : [...parentRun.ancestorRunIds, parentRun.runId];
      const depth = parentRun !== undefined ? parentRun.depth + 1
        : (typeof session?.header?.delegationDepth === 'number' && session.header.delegationDepth > 0 ? session.header.delegationDepth : 1);
      const activationIndex = (activationCounts.get(childId) ?? 0) + 1;
      activationCounts.set(childId, activationIndex);
      const buffer = store.peekBuffer(childId);
      const inheritedEventCount = typeof session?.inheritedEventCount === 'number' ? session.inheritedEventCount : undefined;
      const firstLiveSeq = typeof session?.firstLiveSeq === 'number' ? session.firstLiveSeq : undefined;
      const previousConsumedSeq = lastConsumedSeqByChild.get(childId);
      const lowerBounds = [inheritedEventCount, firstLiveSeq, previousConsumedSeq === undefined ? undefined : previousConsumedSeq + 1]
        .concat(lastEndBoundarySeqByChild.get(childId))
        .filter((value): value is number => typeof value === 'number');
      let startBoundarySeq: number | undefined;
      if (typeof session?.seq === 'number') startBoundarySeq = session.seq;
      else if (buffer !== undefined && buffer.maxSeq >= 0) startBoundarySeq = buffer.maxSeq + 1;
      if (startBoundarySeq === undefined) {
        if (lowerBounds.length > 0) startBoundarySeq = Math.max(...lowerBounds);
      } else if (lowerBounds.length > 0) {
        startBoundarySeq = Math.max(startBoundarySeq, ...lowerBounds);
      }
      const parentSession = store.get(parentId);
      const cwd = session !== undefined ? runtime.resolveCwd(session)
        : (parentSession === undefined ? undefined : runtime.resolveCwd(parentSession));
      const projectId = resolveProjectId(cwd);
      const run: PendingSubagentRun = {
        runId: info.runId,
        childSessionId: childId,
        parentSessionId: parentId,
        provider,
        local,
        startedAt,
        startBoundarySeq,
        previousConsumedSeq,
        inheritedEventCount,
        firstLiveSeq,
        taskId,
        rootSessionId: parsed.rootSessionId,
        rootTurn: parsed.rootTurn,
        depth,
        ancestorRunIds,
        activationIndex,
        projectId,
        cwd,
      };
      pendingRuns.set(info.runId, run);
      pendingRunByChild.set(childId, info.runId);
      service.recordSubagentStart({
        runId: info.runId,
        provider,
        parentSessionId: parentId,
        childSessionId: childId,
        local,
        startedAt,
      });
      if (local) {
        try {
          const childCtx = agent?.ctx;
          if (childCtx !== undefined && typeof childCtx.on === 'function') {
            const listener = (payload: RecallPreStepPayload, next: () => Promise<Record<string, unknown>>) => recall.runPreStep(payload, next, true);
            const dispose = childCtx.on('agent/pre-step', listener as unknown as (...args: never[]) => unknown, { prepend: true });
            if (typeof dispose === 'function') childScoped.set(childId, { runId: info.runId, dispose });
          }
        } catch { /* the global pre-step listener remains the fallback */ }
      }
    } catch { /* lifecycle observers are fail-open */ }
  };

  const onSubagentEnd = (info: SubagentEndInfo | undefined): void => {
    try {
      if (deps.isDisposed() || info === undefined || typeof info.runId !== 'string' || info.runId.length === 0) return;
      const run = pendingRuns.get(info.runId);
      if (run === undefined) return;
      if (typeof info.id === 'string' && info.id.length > 0 && info.id !== run.childSessionId) return;
      pendingRuns.delete(info.runId);
      if (pendingRunByChild.get(run.childSessionId) === info.runId) pendingRunByChild.delete(run.childSessionId);
      rememberCompletedSubagent(`${run.childSessionId}:${info.runId}`);
      recall.forgetActivation(run.childSessionId, info.runId);
      runtime.noteSubagentEnd({ runId: info.runId, id: run.childSessionId, local: run.local });
      disposeChildScope(run.childSessionId);
      const endedAt = service.currentTime;
      const stopReason = typeof info.stopReason === 'string' ? info.stopReason : 'unknown';
      service.recordSubagentEnd(info.runId, stopReason, endedAt, run.childSessionId);
      // No host-derived live task lineage: never fabricate a synthetic task id or collapse unrelated
      // activations into a shared scope. Pairing/recall state was already cleaned above.
      if (!run.local || !service.config.captureEnabled || run.taskId === undefined) return;
      const buffer = store.peekBuffer(run.childSessionId);
      const snapshotSession = run.stashedSnapshot?.session ?? store.get(run.childSessionId);
      const snapshotEvents = run.stashedSnapshot?.events ?? (buffer === undefined ? undefined : buffer.events.slice());
      const endBoundarySeq = resolveActivationEndBoundarySeq(snapshotSession, snapshotEvents, buffer);
      if (endBoundarySeq !== undefined) {
        lastEndBoundarySeqByChild.set(run.childSessionId, Math.max(lastEndBoundarySeqByChild.get(run.childSessionId) ?? 0, endBoundarySeq));
      }
      const job: TaskExperienceJob = {
        run,
        stopReason,
        lastAssistantMessage: info.lastAssistantMessage,
        endedAt,
        endBoundarySeq,
        snapshotEvents,
        snapshotSession,
      };
      if (service.config.reflectionEnabled) {
        deps.scheduler.defer(async () => {
          if (deps.isDisposed()) return;
          try {
            service.requestReflection({
              trigger: 'subagent_end', triggerRef: 'subagent:' + run.childSessionId + ':' + info.runId,
              taskId: run.taskId, sessionId: run.childSessionId, turn: run.rootTurn,
              scope: { type: 'task', id: run.taskId }, observed: stopReason,
            });
            await service.runReflectionJobs();
          } catch { /* subagent reflection scheduling is fail-open */ }
        });
      }
      scheduleTaskExperience(job);
    } catch { /* lifecycle observers are fail-open */ }
  };

  const onSessionDisposed = (session: SessionLike): void => {
    try {
      if (typeof session?.id !== 'string') return;
      const id = session.id;
      disposeChildScope(id);
      const runId = pendingRunByChild.get(id);
      if (runId !== undefined) {
        const run = pendingRuns.get(runId);
        if (run !== undefined && run.stashedSnapshot === undefined) {
          run.stashedSnapshot = { events: store.bufferedEvents(id) ?? [], session: store.get(id) ?? session };
        }
      }
    } catch { /* session disposal cleanup is fail-open */ }
  };

  const isTaskExperienceTracked = (key: string): boolean => activeTaskExperienceKeys.has(key) || completedTaskExperienceKeys.has(key);

  const runRecoveredTaskExperience = async (payload: Record<string, unknown>, jobKey: string): Promise<void> => {
    const rawRun = payload.run !== null && typeof payload.run === 'object' && !Array.isArray(payload.run)
      ? payload.run as Record<string, unknown> : undefined;
    if (rawRun === undefined || typeof rawRun.childSessionId !== 'string' || typeof rawRun.runId !== 'string'
      || typeof rawRun.taskId !== 'string') {
      service.failCaptureJob(jobKey, 'MEMORY_CAPTURE_JOB_INVALID');
      return;
    }
    const key = `${rawRun.childSessionId}:${rawRun.runId}`;
    if (service.hasTaskExperience(rawRun.childSessionId, rawRun.runId)) { service.completeCaptureJob(jobKey); return; }
    if (isTaskExperienceTracked(key)) return;
    const run: PendingSubagentRun = {
      runId: rawRun.runId, childSessionId: rawRun.childSessionId,
      parentSessionId: typeof rawRun.parentSessionId === 'string' ? rawRun.parentSessionId : '',
      provider: typeof rawRun.provider === 'string' ? rawRun.provider : '',
      local: rawRun.local === true, startedAt: typeof rawRun.startedAt === 'string' ? rawRun.startedAt : service.currentTime,
      startBoundarySeq: typeof rawRun.startBoundarySeq === 'number' ? rawRun.startBoundarySeq : undefined,
      previousConsumedSeq: typeof rawRun.previousConsumedSeq === 'number' ? rawRun.previousConsumedSeq : undefined,
      inheritedEventCount: typeof rawRun.inheritedEventCount === 'number' ? rawRun.inheritedEventCount : undefined,
      firstLiveSeq: typeof rawRun.firstLiveSeq === 'number' ? rawRun.firstLiveSeq : undefined,
      taskId: rawRun.taskId,
      rootSessionId: typeof rawRun.rootSessionId === 'string' ? rawRun.rootSessionId
        : (typeof rawRun.parentSessionId === 'string' ? rawRun.parentSessionId : ''),
      rootTurn: typeof rawRun.rootTurn === 'number' ? rawRun.rootTurn : 0,
      depth: typeof rawRun.depth === 'number' ? rawRun.depth : 1,
      ancestorRunIds: Array.isArray(rawRun.ancestorRunIds)
        ? rawRun.ancestorRunIds.filter((entry): entry is string => typeof entry === 'string') : [],
      activationIndex: typeof rawRun.activationIndex === 'number' ? rawRun.activationIndex : 1,
      projectId: typeof rawRun.projectId === 'string' ? rawRun.projectId : undefined,
      cwd: typeof rawRun.cwd === 'string' ? rawRun.cwd : undefined,
    };
    const job: TaskExperienceJob = {
      run, stopReason: typeof payload.stopReason === 'string' ? payload.stopReason : 'unknown',
      lastAssistantMessage: undefined, endedAt: typeof payload.endedAt === 'string' ? payload.endedAt : service.currentTime,
      endBoundarySeq: typeof payload.endBoundarySeq === 'number' ? payload.endBoundarySeq : undefined,
      snapshotEvents: undefined, snapshotSession: undefined, recovered: true,
    };
    activeTaskExperienceKeys.add(key);
    service.noteBackgroundScheduled('task_experience');
    service.noteBackgroundStarted('task_experience');
    let ok = false;
    try {
      ok = await executeTaskExperience(job, jobKey, false);
    } catch { ok = false; } finally {
      activeTaskExperienceKeys.delete(key);
      if (ok) completedTaskExperienceKeys.add(key);
      service.noteBackgroundSettled(ok, 'task_experience', true);
    }
  };

  return {
    pendingRunIdForChild: (childSessionId) => pendingRunByChild.get(childSessionId),
    hasScopedChildListener: (childSessionId) => childScoped.has(childSessionId),
    onSessionDisposed,
    onSubagentStart,
    onSubagentEnd,
    isTaskExperienceTracked,
    runRecoveredTaskExperience,
    disposeChildScopes: () => { for (const childId of [...childScoped.keys()]) disposeChildScope(childId); },
    clear: () => {
      pendingRuns.clear();
      pendingRunByChild.clear();
      lastConsumedSeqByChild.clear();
      lastEndBoundarySeqByChild.clear();
      activationCounts.clear();
      completedSubagentKeys.clear();
      activeTaskExperienceKeys.clear();
      completedTaskExperienceKeys.clear();
    },
  };
}
