/** Host lifecycle wiring: event intake listeners, recall pre-step and subagent observers. */
import type { Context } from '@deepseek-ai/cordis';
import type { MemoryExtractor, ResolvedMemoryConfig } from './contracts.ts';
import { CallerScopeRuntime, createHostCallerAuthority, isSubagentSession, resolveHostCwd, resolveProjectId, type SessionLike } from './caller.ts';
import { isReplaceSurface, type SessionEventLike } from './capture.ts';
import { BackgroundLlmRuntime, type HostLlmLike } from './background-llm.ts';
import type { MemoryService } from './service.ts';
import { createRecallInjector, type RecallPreStepPayload } from './recall.ts';
import { createCaptureScheduler } from './capture-scheduler.ts';
import { createSubagentCoordinator, type SubagentCoordinator } from './subagent-coordinator.ts';
import { createCaptureRecovery } from './capture-recovery.ts';
import { appendBufferedEvent, createSessionStore } from './session-store.ts';
import { createEvaluationRuntime } from './evaluation-runtime.ts';
import { buildMainAgentTaskExperienceDraft, mainAgentRunId } from './task-experience.ts';
import { verifiedRunsForTask } from './procedural-skills-service.ts';

export interface LifecycleOptions {
  readonly extractor?: MemoryExtractor;
  readonly scopeRuntime?: CallerScopeRuntime;
  readonly idGenerator?: ((prefix?: string) => string) | undefined;
}

export interface LifecycleHandle {
  whenIdle(): Promise<void>;
  dispose(): Promise<void>;
}

function hostServiceFromContext(ctx: Context, name: string): unknown {
  try {
    const host = ctx as unknown as { get?(key: string): unknown };
    return host.get?.(name);
  } catch {
    return undefined;
  }
}

function hostLlmFromContext(ctx: Context): HostLlmLike | undefined {
  try {
    const host = ctx as unknown as { get?(name: string): unknown };
    const candidate = host.get?.('llm');
    if (candidate !== null && typeof candidate === 'object'
      && typeof (candidate as { stream?: unknown }).stream === 'function') {
      return candidate as HostLlmLike;
    }
  } catch { /* optional host service unavailable */ }
  return undefined;
}

/** Map host lifecycle events (predictions, verification, conflicts, compaction) to reflection triggers. */
function reflectionTriggerForEvent(event: SessionEventLike): string | undefined {
  const type = event.type;
  if (type === 'compaction/summary') return 'compaction';
  if (isReplaceSurface(event)) return 'surface_replace';
  if (type.includes('prediction')) {
    if (/expir/iu.test(type)) return 'prediction_expired';
    if (/refut|reject|false|contradict/iu.test(type)) return 'prediction_refuted';
    if (/settl|resolv|outcome/iu.test(type)) return 'prediction_settled';
    return undefined;
  }
  if (type.startsWith('verification/')) {
    const data = event.data ?? {};
    const exitCode = data.exitCode;
    const failed = /fail|error/iu.test(type) || data.passed === false || data.pass === false
      || (typeof exitCode === 'number' && Number.isFinite(exitCode) && exitCode !== 0);
    return failed ? 'verification_failure' : undefined;
  }
  if (type === 'conflict/detected' || type === 'conflict/case' || type.startsWith('conflict/')) return 'conflict';
  return undefined;
}

export function attachLifecycle(
  ctx: Context,
  service: MemoryService,
  config: ResolvedMemoryConfig,
  options: LifecycleOptions = {},
): LifecycleHandle {
  const runtime = options.scopeRuntime ?? new CallerScopeRuntime((session) => resolveHostCwd(ctx, session), createHostCallerAuthority());
  const backgroundLlm = new BackgroundLlmRuntime({
    getConfig: () => service.config,
    getLlm: () => hostLlmFromContext(ctx),
    getDefaultRoute: () => {
      const host = hostServiceFromContext(ctx, 'agentDefaultModel') as {
        currentSelection?: () => { readonly provider?: unknown; readonly model?: unknown };
      } | undefined;
      try {
        const selection = host?.currentSelection?.();
        if (typeof selection?.provider === 'string' && selection.provider.length > 0
          && typeof selection.model === 'string' && selection.model.length > 0) {
          return { provider: selection.provider, model: selection.model };
        }
      } catch { /* optional host default-model service */ }
      return undefined;
    },
    monitor: service.externalInferenceMonitor,
    onCost: (event) => {
      try {
        service.recordInferenceCost({
          purpose: event.operation,
          provider: event.provider,
          model: event.model,
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          totalTokens: event.totalTokens,
          latencyMs: event.latencyMs,
          outcome: event.outcome,
          errorCode: event.errorCode,
          taskId: event.taskId,
          sessionId: event.sessionId,
          turn: event.turn,
          traceId: event.traceId,
          jobId: event.jobId,
          recallEventId: event.recallEventId,
        });
      } catch { /* cost ledger failure is fail-open */ }
    },
  });
  service.setBackgroundLlmRuntime(backgroundLlm);

  const store = createSessionStore();
  let disposed = false;
  const isDisposed = (): boolean => disposed;
  const hostService = (name: string): unknown => hostServiceFromContext(ctx, name);

  // The coordinator answers recall's lineage questions; recall is constructed first and only
  // calls back into the coordinator after both collaborators exist.
  let coordinator: SubagentCoordinator | undefined;
  const recall = createRecallInjector({
    service,
    runtime,
    isDisposed,
    ...(options.idGenerator === undefined ? {} : { idGenerator: options.idGenerator }),
    hasScopedChildListener: (sessionId) => coordinator?.hasScopedChildListener(sessionId) === true,
    pendingSubagentRunId: (sessionId) => coordinator?.pendingRunIdForChild(sessionId),
  });
  let recovery: ReturnType<typeof createCaptureRecovery> | undefined;
  const scheduler = createCaptureScheduler({
    service,
    runtime,
    store,
    backgroundLlm,
    isDisposed,
    ...(options.extractor === undefined ? {} : { extractor: options.extractor }),
    retryRecoverable: () => {
      if (disposed) return;
      // Defer retries so a successful live capture never waits for recovery work; the scheduler
      // owns tracking and dispose cancellation, and recoverPersistedJobs shares one in-flight pass.
      scheduler.defer(() => recovery?.retryRecoverableJobs() ?? Promise.resolve());
    },
  });
  const evaluation = createEvaluationRuntime({
    service,
    isDisposed,
    defer: (task) => scheduler.defer(task),
    getSessionQuery: () => hostService('sessionQuery'),
  });
  const idleActivity = new Map<string, { readonly turn: number | undefined; readonly seq: number; readonly at: number; readonly taskId: string | undefined }>();
  const idleTriggered = new Set<string>();
  const consolidationIdleTriggered = new Set<string>();
  const pendingReflectionRuns = new Set<string>();
  let turnsSinceConsolidation = 0;
  const scheduleConsolidation = (request: Parameters<MemoryService['enqueueConsolidationJob']>[0]): void => {
    if (disposed || !service.config.consolidationEnabled) return;
    scheduler.defer(async () => {
      if (disposed) return;
      try {
        await service.enqueueConsolidationJob(request);
        await service.runConsolidationJobs({ kind: request.kind });
      } catch { /* background consolidation is fail-open */ }
    });
  };
  const scheduleAutomaticReflection = (request: Parameters<MemoryService['requestReflection']>[0]): void => {
    if (disposed || !service.config.reflectionEnabled) return;
    scheduler.defer(async () => {
      if (disposed) return;
      try {
        const episode = service.requestReflection(request);
        if (pendingReflectionRuns.has(episode.id)) return;
        pendingReflectionRuns.add(episode.id);
        try { await service.runReflectionJobs(); } catch { /* background reflection is fail-open */ }
        finally { pendingReflectionRuns.delete(episode.id); }
      } catch { /* reflection scheduling must never block foreground events */ }
    });
  };
  coordinator = createSubagentCoordinator({
    service, runtime, store, scheduler, recall, hostService, isDisposed,
  });
  const subagents = coordinator;

  // Main-agent direct-user turns: a completed turn with at least one host-verified success becomes a
  // trusted main_agent task experience (never an active commitment). Unverified turns are skipped.
  const scheduleMainAgentTaskExperience = (session: SessionLike, turn: number, endSeq: number): void => {
    if (disposed || !service.config.captureEnabled) return;
    const sessionId = session.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    const taskId = runtime.taskIdForTurn(sessionId, turn);
    let verificationRunIds: readonly string[] = [];
    try { verificationRunIds = verifiedRunsForTask(service, taskId); } catch { return; }
    if (verificationRunIds.length === 0) return;
    const runId = mainAgentRunId(sessionId, turn);
    if (service.hasTaskExperience(sessionId, runId)) return;
    const snapshot = store.bufferedEvents(sessionId) ?? [];
    const verified = verificationRunIds;
    scheduler.defer(async () => {
      if (disposed || !service.config.captureEnabled) return;
      try {
        const cwd = runtime.resolveCwd(session);
        const projectId = resolveProjectId(cwd);
        const draft = buildMainAgentTaskExperienceDraft({
          sessionId, taskId, turn, events: snapshot, endSeq, completedAt: service.currentTime,
          verificationRunIds: verified, ...(projectId === undefined ? {} : { projectId }),
          maxExcerptChars: service.config.maxExcerptChars,
        });
        if (draft === undefined) return;
        await service.recordTaskExperience(draft);
      } catch { /* background capture is fail-open */ }
    });
  };
  recovery = createCaptureRecovery({
    service, store, scheduler, coordinator: subagents, hostService, isDisposed,
  });

  const onSessionEvent = (session: SessionLike | undefined, event: SessionEventLike | undefined): void => {
    try {
      if (disposed || session === undefined || typeof session.id !== 'string' || event === undefined) return;
      if (typeof event.seq !== 'number' || typeof event.type !== 'string') return;
      evaluation.observe(session, event);
      store.remember(session);
      const buffer = store.buffer(session.id);
      if (buffer.seen.has(event.seq)) return;
      appendBufferedEvent(buffer, event);
      const isSubagent = isSubagentSession(session);
      if (event.type === 'turn/start' && typeof event.data?.turn === 'number') {
        runtime.noteTurnStart(session.id, event.data.turn, isSubagent);
      }
      if (event.type === 'turn/end' && event.data?.reason !== null && typeof event.data?.reason === 'object') {
        const reason = event.data.reason as { kind?: unknown };
        const turn = event.data.turn;
        if (typeof turn === 'number') runtime.noteTurnEnd(session.id, turn, isSubagent);
        if (typeof turn === 'number' && !isSubagent) evaluation.noteTurnEnd(session, event);
        if (reason.kind === 'completed' && typeof turn === 'number') scheduler.scheduleExtraction(session, turn, event.seq);
        if (reason.kind === 'completed' && typeof turn === 'number' && !isSubagent) {
          scheduleMainAgentTaskExperience(session, turn, event.seq);
        }
      }
      if (event.type === 'compaction/summary' || isReplaceSurface(event)) {
        scheduler.scheduleConsolidation(session, event);
      }
      if (!isSubagent) {
        const turn = typeof event.data?.turn === 'number' ? event.data.turn : undefined;
        let taskId: string | undefined;
        try { taskId = runtime.callerFromSession(session, turn).taskId; } catch { taskId = undefined; }
        idleActivity.set(session.id, { turn, seq: event.seq, at: Date.now(), taskId });
        while (idleActivity.size > 128) {
          const oldest = idleActivity.keys().next().value;
          if (oldest === undefined) break;
          idleActivity.delete(oldest);
        }
      }
      const reflectionTrigger = reflectionTriggerForEvent(event);
      if (reflectionTrigger !== undefined) {
        const turn = typeof event.data?.turn === 'number' ? event.data.turn : undefined;
        let taskId: string | undefined;
        try { taskId = runtime.callerFromSession(session, turn).taskId; } catch { taskId = undefined; }
        const data = event.data ?? {};
        const evidenceRefs = Array.isArray(data.evidenceRefs)
          ? data.evidenceRefs.filter((value): value is string => typeof value === 'string').slice(0, 32) : undefined;
        scheduleAutomaticReflection({
          trigger: reflectionTrigger,
          triggerRef: reflectionTrigger + ':' + session.id + ':seq:' + event.seq,
          sessionId: session.id,
          ...(taskId === undefined ? {} : { taskId, scope: { type: 'task' as const, id: taskId } }),
          ...(taskId === undefined ? { scope: { type: 'session' as const, id: session.id } } : {}),
          ...(turn === undefined ? {} : { turn }),
          ...(typeof data.expected === 'string' ? { expected: data.expected } : {}),
          ...(typeof data.observed === 'string' ? { observed: data.observed } : {}),
          ...(typeof data.discrepancy === 'string' ? { discrepancy: data.discrepancy } : {}),
          ...(evidenceRefs === undefined ? {} : { evidenceRefs }),
        });
      }
      if (service.config.consolidationEnabled) {
        const consolidationTurn = typeof event.data?.turn === 'number' ? event.data.turn : undefined;
        let consolidationTaskId: string | undefined;
        try { consolidationTaskId = runtime.callerFromSession(session, consolidationTurn).taskId; } catch { consolidationTaskId = undefined; }
        const consolidationScope = consolidationTaskId === undefined
          ? { type: 'session' as const, id: session.id }
          : { type: 'task' as const, id: consolidationTaskId };
        if (event.type === 'turn/end' || reflectionTrigger !== undefined) {
          scheduleConsolidation({ kind: 'observation_refresh', jobKey: 'observation_refresh:' + session.id + ':' + event.seq, scope: consolidationScope, sessionId: session.id, ...(consolidationTaskId === undefined ? {} : { taskId: consolidationTaskId }), ...(consolidationTurn === undefined ? {} : { turn: consolidationTurn }) });
          scheduleConsolidation({ kind: 'page_refresh', jobKey: 'page_refresh:' + session.id + ':' + event.seq, scope: consolidationScope, sessionId: session.id, ...(consolidationTaskId === undefined ? {} : { taskId: consolidationTaskId }), ...(consolidationTurn === undefined ? {} : { turn: consolidationTurn }) });
        }
        if (event.type === 'turn/end') {
          turnsSinceConsolidation += 1;
          const every = service.config.consolidationCumulativeEvery;
          if (every > 0 && turnsSinceConsolidation % every === 0) {
            scheduleConsolidation({ kind: 'derived_maintenance', jobKey: 'derived_maintenance:cumulative:' + session.id + ':' + event.seq, scope: consolidationScope, sessionId: session.id, ...(consolidationTaskId === undefined ? {} : { taskId: consolidationTaskId }), ...(consolidationTurn === undefined ? {} : { turn: consolidationTurn }) });
          }
        }
        if (reflectionTrigger === 'prediction_settled') {
          const data = event.data ?? {};
          const predictionId = typeof data.predictionId === 'string' && data.predictionId.length > 0 ? data.predictionId : 'event:' + session.id + ':' + event.seq;
          scheduler.defer(async () => {
            if (disposed) return;
            try {
              await service.onPredictionSettled({ type: 'prediction_settled', predictionId, sessionId: session.id, ...(consolidationTaskId === undefined ? {} : { taskId: consolidationTaskId }), ...(consolidationTurn === undefined ? {} : { turn: consolidationTurn }), scope: consolidationScope, ...(typeof data.outcome === 'string' ? { outcome: data.outcome } : {}) });
              await service.runConsolidationJobs({ kind: 'page_refresh' });
            } catch { /* prediction-settled page refresh is fail-open */ }
          });
        }
      }
    } catch {
      // Listener failures never propagate into the Host append path.
    }
  };

  const onPreStep = (payload: RecallPreStepPayload, next: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> =>
    recall.runPreStep(payload, next, false);

  const onSessionDisposed = (session: SessionLike | undefined): void => {
    try {
      if (typeof session?.id !== 'string') return;
      const id = session.id;
      subagents.onSessionDisposed(session);
      recall.forgetSession(id);
      scheduler.forgetSession(id);
      runtime.clearSession(id);
      store.forget(id);
    } catch { /* session disposal cleanup is fail-open */ }
  };

  interface EventHost {
    on(name: string, listener: (...args: never[]) => unknown, options?: { prepend?: boolean }): () => boolean;
  }
  const host = ctx as unknown as EventHost;
  const listenerDisposers = [
    host.on('session/event', onSessionEvent as unknown as (...args: never[]) => unknown),
    host.on('agent/pre-step', onPreStep as unknown as (...args: never[]) => unknown, { prepend: true }),
    host.on('subagent/start', subagents.onSubagentStart as unknown as (...args: never[]) => unknown),
    host.on('subagent/end', subagents.onSubagentEnd as unknown as (...args: never[]) => unknown),
    host.on('session/disposed', onSessionDisposed as unknown as (...args: never[]) => unknown),
  ];

  scheduler.defer(() => recovery.startupRecovery());
  scheduler.defer(async () => {
    if (disposed) return;
    try {
      service.recoverReflectionsOnStartup();
      if (disposed) return;
      await service.runReflectionJobs();
      service.recoverConsolidationOnStartup();
      if (disposed) return;
      await service.runConsolidationJobs();
    } catch { /* startup reflection recovery is fail-open */ }
  });
  const idleMs = service.config.reflectionIdleMs;
  const idleTimer = idleMs > 0 && service.config.reflectionEnabled
    ? setInterval(() => {
        if (disposed || !service.config.reflectionEnabled) return;
        const liveIdleMs = service.config.reflectionIdleMs;
        if (liveIdleMs <= 0) return;
        const now = Date.now();
        for (const [sessionId, activity] of idleActivity) {
          if (now - activity.at < liveIdleMs) continue;
          const key = sessionId + ':' + activity.seq;
          if (idleTriggered.has(key)) continue;
          idleTriggered.add(key);
          while (idleTriggered.size > 1_000) {
            const oldest = idleTriggered.values().next().value;
            if (oldest === undefined) break;
            idleTriggered.delete(oldest);
          }
          scheduleAutomaticReflection({
            trigger: 'idle', triggerRef: 'idle:' + sessionId + ':seq:' + activity.seq, sessionId,
            ...(activity.taskId === undefined ? {} : { taskId: activity.taskId }),
            scope: activity.taskId === undefined ? { type: 'session', id: sessionId } : { type: 'task', id: activity.taskId },
            ...(activity.turn === undefined ? {} : { turn: activity.turn }),
          });
          if (service.config.consolidationEnabled) {
            scheduleConsolidation({
              kind: 'derived_maintenance', jobKey: 'derived_maintenance:idle:' + sessionId + ':' + activity.seq, sessionId,
              ...(activity.taskId === undefined ? {} : { taskId: activity.taskId }),
              scope: activity.taskId === undefined ? { type: 'session', id: sessionId } : { type: 'task', id: activity.taskId },
              ...(activity.turn === undefined ? {} : { turn: activity.turn }),
            });
          }
        }
      }, Math.max(10, Math.min(30_000, Math.floor(idleMs / 2))))
    : undefined;
  idleTimer?.unref?.();
  const maintenanceMs = service.config.consolidationMaintenanceMs;
  const maintenanceTimer = service.config.consolidationEnabled && maintenanceMs > 0
    ? setInterval(() => {
        if (disposed || !service.config.consolidationEnabled) return;
        scheduleConsolidation({ kind: 'derived_maintenance', jobKey: 'derived_maintenance:periodic:' + Math.floor(Date.now() / Math.max(1, maintenanceMs)), priority: -10 });
      }, maintenanceMs)
    : undefined;
  maintenanceTimer?.unref?.();
  const consolidationIdleMs = service.config.consolidationIdleMs;
  const consolidationIdleTimer = service.config.consolidationEnabled && consolidationIdleMs > 0
    ? setInterval(() => {
        if (disposed || !service.config.consolidationEnabled) return;
        const now = Date.now();
        for (const [sessionId, activity] of idleActivity) {
          if (now - activity.at < consolidationIdleMs) continue;
          const key = sessionId + ':' + activity.seq;
          if (consolidationIdleTriggered.has(key)) continue;
          consolidationIdleTriggered.add(key);
          while (consolidationIdleTriggered.size > 1_000) { const oldest = consolidationIdleTriggered.values().next().value; if (oldest === undefined) break; consolidationIdleTriggered.delete(oldest); }
          scheduleConsolidation({ kind: 'derived_maintenance', jobKey: 'derived_maintenance:idle:' + key, sessionId, ...(activity.taskId === undefined ? {} : { taskId: activity.taskId }), scope: activity.taskId === undefined ? { type: 'session', id: sessionId } : { type: 'task', id: activity.taskId }, ...(activity.turn === undefined ? {} : { turn: activity.turn }) });
        }
      }, Math.max(10, Math.min(30_000, Math.floor(consolidationIdleMs / 2))))
    : undefined;
  consolidationIdleTimer?.unref?.();
  const whenIdle = (): Promise<void> => scheduler.whenIdle();

  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    if (idleTimer !== undefined) clearInterval(idleTimer);
    if (maintenanceTimer !== undefined) clearInterval(maintenanceTimer);
    if (consolidationIdleTimer !== undefined) clearInterval(consolidationIdleTimer);
    consolidationIdleTriggered.clear();
    idleActivity.clear();
    idleTriggered.clear();
    pendingReflectionRuns.clear();
    for (const disposeListener of listenerDisposers) {
      try { disposeListener(); } catch { /* already removed */ }
    }
    scheduler.beginDispose();
    await scheduler.drain();
    evaluation.clear();
    subagents.disposeChildScopes();
    scheduler.clear();
    service.setBackgroundLlmRuntime(undefined);
    recall.clear();
    store.clear();
    subagents.clear();
    runtime.clearAll();
    service.clearRuntimeCaches();
  };

  service.setBackgroundDrain(whenIdle);
  return { whenIdle, dispose };
}

// Re-exported for compatibility with existing lifecycle consumers/tests.
export { MEMORY_NOTICE } from './contracts.ts';
export type { MemoryKind } from './contracts.ts';
export { isReplaceSurface } from './capture.ts';
export { renderRecallCard } from './recall.ts';
