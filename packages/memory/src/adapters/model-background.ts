/** Thin host scheduling adapter for Rust-owned model orchestration. It only claims capture jobs,
 * supplies a CallCtx and translates the durable payload to the Rust capture use case. */
import type { CallCtx, JsonValue } from 'dsh-copilot-contracts';
import type { MemoryBackgroundQueue } from 'dsh-copilot-contracts/background';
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
