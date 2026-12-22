/** Shared timeout/abort race helpers.
 *
 * Each caller supplies its own error factories so observable messages and codes stay explicit at
 * the call site. A gate rejects with the first failure that occurs and keeps rejecting with that
 * same failure for later races; it never cancels the raced work itself.
 */

export interface DeadlineRaceOptions {
  /** Budget in milliseconds; omit to disable the timeout. */
  readonly timeoutMs?: number | undefined;
  /** Outer cancellation signal; omit when the work is not cancellable. */
  readonly signal?: AbortSignal | undefined;
  /** Error produced when the budget elapses. */
  readonly timeoutError: () => Error;
  /** Error produced when the signal aborts. */
  readonly abortError: () => Error;
  /** Runs once before the timeout error is produced (e.g. abort an inner controller). */
  readonly onTimeout?: (() => void) | undefined;
  /** Runs once before the abort error is produced (e.g. abort an inner controller). */
  readonly onAbort?: (() => void) | undefined;
  /** Leave the timer unref'd so it does not keep the process alive. Defaults to false. */
  readonly unrefTimer?: boolean | undefined;
}

export interface DeadlineRace {
  /** Race one piece of work against the gate. Reusable for streams that await chunk by chunk. */
  race<T>(work: Promise<T>): Promise<T>;
  /** Clear the timer and detach the abort listener. Idempotent. */
  dispose(): void;
}

export function createDeadlineRace(options: DeadlineRaceOptions): DeadlineRace {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let failure: Error | undefined;
  let rejectFailure: ((error: Error) => void) | undefined;
  let disposed = false;
  const failurePromise = new Promise<never>((_resolve, reject) => { rejectFailure = reject; });
  // A gate may be disposed before any race() observes its failure; never surface that as unhandled.
  failurePromise.catch(() => {});
  const fail = (error: Error): void => {
    if (disposed || failure !== undefined) return;
    failure = error;
    rejectFailure?.(error);
  };
  if (options.timeoutMs !== undefined) {
    timer = setTimeout(() => {
      try { options.onTimeout?.(); } catch { /* the timeout still wins */ }
      fail(options.timeoutError());
    }, Math.max(0, options.timeoutMs));
    if (options.unrefTimer === true) timer.unref?.();
  }
  if (options.signal !== undefined) {
    const signal = options.signal;
    onAbort = () => {
      try { options.onAbort?.(); } catch { /* the abort still wins */ }
      fail(options.abortError());
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    race<T>(work: Promise<T>): Promise<T> {
      if (failure !== undefined) {
        // The raced work is abandoned once the gate failed; keep its late rejection contained.
        void work.catch(() => {});
        return Promise.reject(failure);
      }
      return Promise.race([work, failurePromise]);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      if (options.signal !== undefined && onAbort !== undefined) options.signal.removeEventListener('abort', onAbort);
    },
  };
}

export async function raceWithDeadline<T>(work: Promise<T>, options: DeadlineRaceOptions): Promise<T> {
  const gate = createDeadlineRace(options);
  try {
    return await gate.race(work);
  } finally {
    gate.dispose();
  }
}

/**
 * Lifecycle background budget race: the timeout/abort messages are observable behavior and are
 * preserved verbatim from the former per-module helpers.
 */
export function raceBackgroundDeadline<T>(work: Promise<T>, budgetMs: number, signal?: AbortSignal): Promise<T> {
  return raceWithDeadline(work, {
    timeoutMs: budgetMs,
    ...(signal === undefined ? {} : { signal }),
    timeoutError: () => new Error('memory background budget exceeded'),
    abortError: () => new Error('memory background cancelled'),
  });
}

export interface DeadlineSignal {
  readonly signal: AbortSignal | undefined;
  readonly deadlineAt: number | undefined;
  abort(): void;
  dispose(): void;
}

/**
 * AbortController factory for explicit search budgets: forwards an optional parent signal and
 * aborts once the budget elapses. Without a parent signal or budget it stays a no-op.
 */
export function createDeadlineSignal(parentSignal: AbortSignal | undefined, budgetMs: number | undefined): DeadlineSignal {
  if (parentSignal === undefined && budgetMs === undefined) {
    return { signal: undefined, deadlineAt: undefined, abort: () => {}, dispose: () => {} };
  }
  const controller = new AbortController();
  const abort = (): void => { try { controller.abort(); } catch { /* already aborted */ } };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onParentAbort: (() => void) | undefined;
  if (parentSignal !== undefined) {
    if (parentSignal.aborted) abort();
    else {
      onParentAbort = abort;
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  if (budgetMs !== undefined) {
    timer = setTimeout(abort, Math.max(1, budgetMs));
    timer.unref?.();
  }
  return {
    signal: controller.signal,
    deadlineAt: budgetMs === undefined ? undefined : Date.now() + Math.max(1, budgetMs),
    abort,
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer);
      if (parentSignal !== undefined && onParentAbort !== undefined) parentSignal.removeEventListener('abort', onParentAbort);
    },
  };
}
