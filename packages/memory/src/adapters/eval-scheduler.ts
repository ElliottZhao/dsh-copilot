/**
 * Host-driven eval-job scheduler. Rust owns eval_jobs claims/leases/evaluation/transitions; this
 * adapter only wakes the queue on a bounded unref'd interval and forwards a worker identity.
 */
import type { CallCtx } from 'dsh-copilot-contracts';
import type { MemoryEvaluationRequest, MemoryEvaluationResult } from 'dsh-copilot-contracts/memory-evaluation';

export interface MemoryEvalJobsModule {
  evaluation(input: MemoryEvaluationRequest, ctx: CallCtx): Promise<MemoryEvaluationResult>;
}

export interface MemoryEvalJobsPassOptions {
  readonly workerId: string;
  readonly maxJobs?: number;
  readonly leaseMs?: number;
  readonly kind?: string;
}

/** One bounded pass: claim <= maxJobs pending/expired turn_evaluation jobs and run them in Rust. */
export async function runMemoryEvalJobsPass(
  module: MemoryEvalJobsModule,
  options: MemoryEvalJobsPassOptions,
  ctx: CallCtx,
): Promise<MemoryEvaluationResult> {
  return module.evaluation({
    action: 'run-eval-jobs', workerId: options.workerId,
    maxJobs: options.maxJobs ?? 4, leaseMs: options.leaseMs ?? 30_000,
    ...(options.kind === undefined ? {} : { kind: options.kind }),
  }, ctx);
}
