/** Host lifecycle wiring: event intake listeners, recall pre-step and subagent observers. */
import type { Context } from '@deepseek-ai/cordis';
import type { MemoryExtractor, ResolvedMemoryConfig } from './contracts.ts';
import { CallerScopeRuntime, isSubagentSession, resolveHostCwd, type SessionLike } from './caller.ts';
import { isReplaceSurface, type SessionEventLike } from './capture.ts';
import { BackgroundLlmRuntime, type HostLlmLike } from './background-llm.ts';
import type { MemoryService } from './service.ts';
import { createRecallInjector, type RecallPreStepPayload } from './recall.ts';
import { createCaptureScheduler } from './capture-scheduler.ts';
import { createSubagentCoordinator, type SubagentCoordinator } from './subagent-coordinator.ts';
import { createCaptureRecovery } from './capture-recovery.ts';
import { appendBufferedEvent, createSessionStore } from './session-store.ts';
import { createEvaluationRuntime } from './evaluation-runtime.ts';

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

export function attachLifecycle(
  ctx: Context,
  service: MemoryService,
  config: ResolvedMemoryConfig,
  options: LifecycleOptions = {},
): LifecycleHandle {
  const runtime = options.scopeRuntime ?? new CallerScopeRuntime((session) => resolveHostCwd(ctx, session));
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
  coordinator = createSubagentCoordinator({
    service, runtime, store, scheduler, recall, hostService, isDisposed,
  });
  const subagents = coordinator;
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
      }
      if (event.type === 'compaction/summary' || isReplaceSurface(event)) {
        scheduler.scheduleConsolidation(session, event);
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
  const whenIdle = (): Promise<void> => scheduler.whenIdle();

  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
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
