/** Thin host scheduling adapter for Rust-owned background job domain passes. It only claims jobs,
 * supplies a CallCtx and translates durable payloads to Rust use cases. Budgets, lease validation,
 * synthesis validation, idempotent derived writes and retention all live in the Rust core. */
import type { CallCtx, JsonValue } from 'dsh-copilot-contracts';
import type { MemoryBackgroundJobKind, MemoryBackgroundQueue, MemoryBackgroundRunRequest } from 'dsh-copilot-contracts/background';
import type { MemoryModelOrchestration } from 'dsh-copilot-contracts/memory';
import { DomainError } from 'dsh-copilot-contracts';
import { runMemoryBackgroundPass, type MemoryBackgroundPassResult } from './background-host.ts';

export interface MemoryModelCapturePassOptions {
  readonly workerId: string;
  readonly leaseMs?: number;
  readonly maxJobs?: number;
}

/** One bounded production pass. Consolidation/reflection intents stay pending for their C-01 domain passes. */
export async function runMemoryModelCapturePass(
  orchestrator: MemoryBackgroundQueue & MemoryModelOrchestration,
  options: MemoryModelCapturePassOptions,
  ctx: CallCtx,
): Promise<MemoryBackgroundPassResult> {
  return runMemoryBackgroundPass(orchestrator, {
    workerId: options.workerId,
    leaseMs: options.leaseMs ?? 60_000,
    maxJobs: options.maxJobs ?? 4,
    kinds: ['capture'],
    handlers: {
      capture: async (job): Promise<JsonValue> => {
        const payload = job.payload;
        const envelopeId = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
          ? (payload as { readonly envelopeId?: unknown }).envelopeId : undefined;
        if (typeof envelopeId !== 'string' || envelopeId.length === 0) {
          throw new DomainError('MEMORY_INVALID_INPUT', 'capture job payload has no envelopeId', { retryable: false });
        }
        const result = await orchestrator.capture({ envelopeId }, ctx);
        return result as unknown as JsonValue;
      },
    },
  }, ctx);
}

export interface MemoryBackgroundJobsModule extends MemoryBackgroundQueue, MemoryModelOrchestration {
  consolidateBackground(request: MemoryBackgroundRunRequest, ctx: CallCtx): Promise<unknown>;
  reflectBackground(request: MemoryBackgroundRunRequest, ctx: CallCtx): Promise<unknown>;
}

export interface MemoryBackgroundJobsPassOptions {
  readonly workerId: string;
  readonly leaseMs?: number;
  readonly maxJobs?: number;
  /** Capture needs the host MemoryModels port; consolidate/reflect run deterministically without it. */
  readonly modelsAvailable: boolean;
}

function leaseRequest(job: { readonly id: string; readonly leaseToken?: string }, workerId: string): MemoryBackgroundRunRequest {
  if (typeof job.leaseToken !== 'string' || job.leaseToken.length === 0) {
    throw new DomainError('CONFLICT', 'claimed background job has no lease token', { retryable: false });
  }
  return { jobId: job.id, workerId, leaseToken: job.leaseToken };
}

/**
 * One bounded default-plugin pass: claims only the kinds this host can actually execute.
 * Without MemoryModels the pass consumes consolidate/reflect with the Rust deterministic local
 * path (honestly marked llm-runtime-unavailable) and never claims capture.
 */
export async function runMemoryBackgroundJobsPass(
  module: MemoryBackgroundJobsModule,
  options: MemoryBackgroundJobsPassOptions,
  ctx: CallCtx,
): Promise<MemoryBackgroundPassResult> {
  const kinds: MemoryBackgroundJobKind[] = options.modelsAvailable
    ? ['capture', 'consolidate', 'reflect']
    : ['consolidate', 'reflect'];
  return runMemoryBackgroundPass(module, {
    workerId: options.workerId,
    leaseMs: options.leaseMs ?? 60_000,
    maxJobs: options.maxJobs ?? 4,
    kinds,
    handlers: {
      ...(options.modelsAvailable ? {
        capture: async (job): Promise<JsonValue> => {
          const payload = job.payload;
          const envelopeId = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
            ? (payload as { readonly envelopeId?: unknown }).envelopeId : undefined;
          if (typeof envelopeId !== 'string' || envelopeId.length === 0) {
            throw new DomainError('MEMORY_INVALID_INPUT', 'capture job payload has no envelopeId', { retryable: false });
          }
          const result = await module.capture({ envelopeId }, ctx);
          return result as unknown as JsonValue;
        },
      } : {}),
      consolidate: async (job): Promise<JsonValue> => {
        const result = await module.consolidateBackground(leaseRequest(job, options.workerId), ctx);
        return result as unknown as JsonValue;
      },
      reflect: async (job): Promise<JsonValue> => {
        const result = await module.reflectBackground(leaseRequest(job, options.workerId), ctx);
        return result as unknown as JsonValue;
      },
    },
  }, ctx);
}
