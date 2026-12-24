/** Durable background job queue and skill-publication outbox. Host side effects execute only in TS ports. */
import type { CallCtx } from './core.ts';
import type { DomainErrorCode } from './error.ts';
import type { JsonValue } from './json.ts';
import type { ReflectionCitation } from './memory-derived.ts';

export const MEMORY_BACKGROUND_JOB_KINDS = ['capture', 'consolidate', 'reflect'] as const;
export type MemoryBackgroundJobKind = (typeof MEMORY_BACKGROUND_JOB_KINDS)[number];
export const MEMORY_BACKGROUND_JOB_STATUSES = ['pending', 'leased', 'completed', 'failed', 'cancelled'] as const;
export type MemoryBackgroundJobStatus = (typeof MEMORY_BACKGROUND_JOB_STATUSES)[number];

export interface MemoryBackgroundJob {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly kind: MemoryBackgroundJobKind;
  readonly status: MemoryBackgroundJobStatus;
  readonly payload: JsonValue;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly availableAt: string;
  readonly leaseOwner?: string;
  readonly leaseToken?: string;
  readonly leaseExpiresAt?: string;
  readonly result?: JsonValue;
  readonly lastErrorCode?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt?: string;
}

export type MemoryBackgroundRequest =
  | {
      readonly action: 'enqueue';
      readonly idempotencyKey: string;
      readonly kind: MemoryBackgroundJobKind;
      readonly payload: JsonValue;
      readonly maxAttempts?: number;
      readonly availableAt?: string;
    }
  | { readonly action: 'claim'; readonly workerId: string; readonly leaseMs: number; readonly kinds?: readonly MemoryBackgroundJobKind[]; readonly limit?: number }
  | { readonly action: 'heartbeat'; readonly id: string; readonly workerId: string; readonly leaseToken: string; readonly leaseMs: number }
  | { readonly action: 'complete'; readonly id: string; readonly workerId: string; readonly leaseToken: string; readonly result: JsonValue }
  | {
      readonly action: 'fail';
      readonly id: string;
      readonly workerId: string;
      readonly leaseToken: string;
      readonly errorCode: string;
      readonly errorMessage?: string;
      readonly retryable?: boolean;
      readonly retryAfterMs?: number;
    }
  | { readonly action: 'cancel'; readonly id: string; readonly reason?: string }
  | { readonly action: 'recover' }
  | { readonly action: 'get'; readonly id: string }
  | { readonly action: 'list'; readonly statuses?: readonly MemoryBackgroundJobStatus[]; readonly kind?: MemoryBackgroundJobKind; readonly limit?: number };

export interface MemoryBackgroundResult {
  readonly ok: boolean;
  readonly job?: MemoryBackgroundJob;
  readonly jobs?: readonly MemoryBackgroundJob[];
  readonly recovered?: number;
  readonly code?: DomainErrorCode;
  readonly reason?: string;
}

/** Lease identity for a Rust-owned background domain pass (consolidate / reflect). */
export interface MemoryBackgroundRunRequest {
  readonly jobId: string;
  readonly workerId: string;
  readonly leaseToken: string;
}

export interface MemoryConsolidationInputRef {
  readonly id: string;
  readonly updatedAt: string;
}

/** A bounded derived consolidation artifact; never evidence and never an active commitment. */
export interface MemoryConsolidateResult {
  readonly ok: boolean;
  readonly jobId: string;
  readonly envelopeId: string;
  readonly artifactId?: string;
  readonly sessionId: string;
  readonly status: string;
  readonly summary: string;
  readonly citations: readonly ReflectionCitation[];
  readonly inputRefs: readonly MemoryConsolidationInputRef[];
  readonly degraded: readonly string[];
  readonly derived: boolean;
  readonly evidence: boolean;
  readonly active: boolean;
  readonly created: boolean;
  readonly llmCalls: number;
  readonly model?: string;
  readonly provider?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly createdAt: string;
}

export const MEMORY_OUTBOX_STATUSES = ['pending', 'leased', 'delivered', 'failed'] as const;
export type MemoryOutboxStatus = (typeof MEMORY_OUTBOX_STATUSES)[number];
export type MemoryOutboxKind = 'skill-publication';

export interface MemoryOutboxEntry {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly kind: MemoryOutboxKind;
  readonly payload: JsonValue;
  readonly status: MemoryOutboxStatus;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly availableAt: string;
  readonly leaseOwner?: string;
  readonly leaseToken?: string;
  readonly leaseExpiresAt?: string;
  readonly receipt?: JsonValue;
  readonly lastErrorCode?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deliveredAt?: string;
}

export type MemoryOutboxRequest =
  | { readonly action: 'enqueue'; readonly idempotencyKey: string; readonly kind: MemoryOutboxKind; readonly payload: JsonValue; readonly maxAttempts?: number }
  | { readonly action: 'claim'; readonly workerId: string; readonly leaseMs: number; readonly limit?: number }
  | { readonly action: 'ack'; readonly id: string; readonly workerId: string; readonly leaseToken: string; readonly receipt: JsonValue }
  | {
      readonly action: 'fail';
      readonly id: string;
      readonly workerId: string;
      readonly leaseToken: string;
      readonly errorCode: string;
      readonly errorMessage?: string;
      readonly retryable?: boolean;
      readonly retryAfterMs?: number;
    }
  | { readonly action: 'get'; readonly id: string }
  | { readonly action: 'list'; readonly statuses?: readonly MemoryOutboxStatus[]; readonly limit?: number }
  | { readonly action: 'recover' };

export interface MemoryOutboxResult {
  readonly ok: boolean;
  readonly entry?: MemoryOutboxEntry;
  readonly entries?: readonly MemoryOutboxEntry[];
  readonly recovered?: number;
  readonly code?: DomainErrorCode;
  readonly reason?: string;
}

/** Host-only role. Model tools never receive this surface. */
export interface MemoryBackgroundQueue {
  background(input: MemoryBackgroundRequest, ctx: CallCtx): Promise<MemoryBackgroundResult>;
  outbox(input: MemoryOutboxRequest, ctx: CallCtx): Promise<MemoryOutboxResult>;
}
