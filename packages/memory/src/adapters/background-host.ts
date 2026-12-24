/**
 * TypeScript host side of the Rust-owned background queue/outbox. This module contains no persistence, retry or
 * idempotency logic: it only executes host ports (LLM/model handlers, skill registration) and records the result back
 * through validated MemoryBackgroundQueue commands.
 */
import { DomainError, type CallCtx, type JsonValue } from 'dsh-copilot-contracts';
import type {
  MemoryBackgroundJob, MemoryBackgroundJobKind, MemoryBackgroundQueue,
} from 'dsh-copilot-contracts/background';
import type { PublicationGate, PublicationReceipt, SkillPublication } from 'dsh-copilot-contracts/ports';

export interface SkillCatalogHostLike {
  registerProvider(create: (control: { signal: AbortSignal; invalidate(): void }) => unknown): () => void;
}

export interface HostSkillPublicationGate extends PublicationGate {
  /** Unregisters the provider and invalidates published skill definitions. */
  dispose(): void;
}

export interface PublishedSkillView {
  readonly name: string;
  readonly description: string;
  readonly invocation: { readonly modelInvocable: boolean; readonly userInvocable: boolean };
  readonly provider: string;
  readonly source: string;
  readonly rank: number;
  readonly locator: Readonly<Record<string, unknown>>;
  readonly content?: string;
  readonly metadata: Readonly<Record<string, unknown>>;
}

const PUBLISHED_SKILL_SOURCE = 'dsh-copilot-memory-published';
const PUBLISHED_SKILL_PROVIDER = 'dsh-copilot-memory-published';

/**
 * PublicationGate backed by the real host skill registry. Upsert/withdraw keep an in-memory catalogue of confirmed
 * Rust outbox intents and re-register a read-only provider with ctx.skills.registerProvider.
 */
export function createSkillPublicationGate(host: SkillCatalogHostLike): HostSkillPublicationGate {
  const skills = new Map<string, SkillPublication>();
  const lifetime = new AbortController();
  let disposeProvider: (() => void) | undefined;
  let invalidate: (() => void) | undefined;

  const view = (publication: SkillPublication, content: boolean): PublishedSkillView => ({
    name: publication.skillName,
    description: publication.description,
    // Fail closed: a payload that predates the gate field (or carries a non-boolean) never grants model invocation.
    invocation: { modelInvocable: publication.modelInvocable === true, userInvocable: true },
    provider: PUBLISHED_SKILL_PROVIDER,
    source: PUBLISHED_SKILL_SOURCE,
    rank: 250,
    locator: { name: publication.skillName, version: publication.version },
    ...(content ? { content: publication.content } : {}),
    metadata: { scope: publication.scope, version: publication.version, outboxId: publication.outboxId },
  });

  const register = (): void => {
    disposeProvider?.();
    disposeProvider = host.registerProvider((control) => {
      invalidate = control.invalidate;
      return {
        name: PUBLISHED_SKILL_PROVIDER,
        async list() {
          return [...skills.values()].map((publication) => view(publication, false));
        },
        async get(candidate: { readonly name?: unknown }) {
          if (typeof candidate.name !== 'string') return undefined;
          const publication = skills.get(candidate.name);
          return publication === undefined ? undefined : view(publication, true);
        },
      };
    });
  };

  register();

  return {
    async publish(request, _ctx: CallCtx): Promise<PublicationReceipt> {
      if (request.kind !== 'memory-skill') {
        throw new DomainError('UNSUPPORTED', 'only memory skill publications are supported', { retryable: false });
      }
      const publication = request.publication;
      if (request.action === 'upsert') {
        skills.set(publication.skillName, publication);
      } else {
        skills.delete(publication.skillName);
      }
      register();
      try { invalidate?.(); } catch { /* host provider invalidation is fail-open */ }
      return { publicationId: publication.outboxId, status: request.action === 'upsert' ? 'published' : 'withdrawn' };
    },
    dispose(): void {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      try { invalidate?.(); } catch { /* ignore */ }
      disposeProvider?.();
      disposeProvider = undefined;
      skills.clear();
    },
  };
}

export type MemoryBackgroundHandler = (job: MemoryBackgroundJob, ctx: CallCtx) => Promise<JsonValue>;

export interface MemoryBackgroundPassOptions {
  readonly workerId: string;
  readonly leaseMs?: number;
  readonly maxJobs?: number;
  /** Capture/consolidate/reflect executors. They may only call host ports (LLM, skills) — never the ledger. */
  readonly handlers: Partial<Record<MemoryBackgroundJobKind, MemoryBackgroundHandler>>;
  /** Restrict claims to the kinds this pass can actually execute; omitted keeps the legacy all-kind claim. */
  readonly kinds?: readonly MemoryBackgroundJobKind[];
  /** Optional when this pass only drains model work and is not responsible for skill outbox delivery. */
  readonly publicationGate?: PublicationGate;
  readonly maxOutboxEntries?: number;
}

export interface MemoryBackgroundPassResult {
  readonly claimedJobs: number;
  readonly completedJobs: number;
  readonly failedJobs: number;
  readonly claimedOutbox: number;
  readonly publishedOutbox: number;
  readonly failedOutbox: number;
}

function failureInfo(error: unknown): { code: string; message: string; retryable: boolean } {
  if (error instanceof DomainError) {
    return { code: error.code, message: error.message.slice(0, 200), retryable: error.retryable };
  }
  return { code: 'HOST_PORT_FAILED', message: 'host background handler failed', retryable: false };
}

/**
 * While a host handler runs, renew the Rust-owned lease with bounded heartbeats. Lease ownership
 * and expiry fencing remain in Rust; a lost lease simply makes completion fail with CONFLICT.
 */
async function withLeaseHeartbeat<T>(
  queue: MemoryBackgroundQueue,
  job: MemoryBackgroundJob,
  workerId: string,
  leaseMs: number,
  ctx: CallCtx,
  run: () => Promise<T>,
): Promise<T> {
  const leaseToken = job.leaseToken;
  if (leaseToken === undefined) return run();
  const intervalMs = Math.max(100, Math.floor(leaseMs / 3));
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped) return;
    void queue.background({ action: 'heartbeat', id: job.id, workerId, leaseToken, leaseMs }, ctx).catch(() => { /* Rust rejects a lost lease; completion fences it too */ });
  }, intervalMs);
  timer.unref?.();
  try {
    return await run();
  } finally {
    stopped = true;
    clearInterval(timer);
  }
}

/**
 * One bounded pass: claim due jobs and outbox intents, run injected host handlers/ports, report results back to Rust.
 * Leases, attempts, backoff, recovery and deduplication live in the Rust queue; this function never loops on failure.
 */
export async function runMemoryBackgroundPass(
  queue: MemoryBackgroundQueue,
  options: MemoryBackgroundPassOptions,
  ctx: CallCtx,
): Promise<MemoryBackgroundPassResult> {
  const leaseMs = options.leaseMs ?? 30_000;
  const maxJobs = options.maxJobs ?? 4;
  const claimed = await queue.background({
    action: 'claim', workerId: options.workerId, leaseMs, limit: maxJobs,
    ...(options.kinds === undefined ? {} : { kinds: options.kinds }),
  }, ctx);
  let completedJobs = 0;
  let failedJobs = 0;
  const jobs = claimed.jobs ?? [];
  for (const job of jobs) {
    const leaseToken = job.leaseToken;
    if (leaseToken === undefined) continue;
    const handler = options.handlers[job.kind];
    if (handler === undefined) {
      await queue.background({
        action: 'fail', id: job.id, workerId: options.workerId, leaseToken,
        errorCode: 'UNSUPPORTED', errorMessage: 'no host handler is registered for this job kind', retryable: false,
      }, ctx);
      failedJobs += 1;
      continue;
    }
    try {
      const result = await withLeaseHeartbeat(queue, job, options.workerId, leaseMs, ctx, () => handler(job, ctx));
      await queue.background({ action: 'complete', id: job.id, workerId: options.workerId, leaseToken, result }, ctx);
      completedJobs += 1;
    } catch (error) {
      const info = failureInfo(error);
      await queue.background({
        action: 'fail', id: job.id, workerId: options.workerId, leaseToken,
        errorCode: info.code, errorMessage: info.message, retryable: info.retryable,
      }, ctx);
      failedJobs += 1;
    }
  }

  let publishedOutbox = 0;
  let failedOutbox = 0;
  let claimedOutbox = 0;
  if (options.publicationGate !== undefined) {
    const claimedEntries = await queue.outbox({ action: 'claim', workerId: options.workerId, leaseMs, limit: options.maxOutboxEntries ?? maxJobs }, ctx);
    const entries = claimedEntries.entries ?? [];
    claimedOutbox = entries.length;
    for (const entry of entries) {
      const leaseToken = entry.leaseToken;
      if (leaseToken === undefined) continue;
      try {
        const intent = entry.payload as { readonly action?: unknown; readonly publication?: unknown };
        if (intent === null || typeof intent !== 'object' || (intent.action !== 'upsert' && intent.action !== 'withdraw') || intent.publication === undefined || intent.publication === null || typeof intent.publication !== 'object') {
          throw new DomainError('MEMORY_INVALID_INPUT', 'outbox payload is not a publication intent', { retryable: false });
        }
        const receipt = await options.publicationGate.publish({
          kind: 'memory-skill',
          action: intent.action,
          publication: intent.publication as SkillPublication,
        }, ctx);
        await queue.outbox({ action: 'ack', id: entry.id, workerId: options.workerId, leaseToken, receipt: { publicationId: receipt.publicationId, status: receipt.status } }, ctx);
        publishedOutbox += 1;
      } catch (error) {
        const info = failureInfo(error);
        await queue.outbox({
          action: 'fail', id: entry.id, workerId: options.workerId, leaseToken,
          errorCode: info.code, errorMessage: info.message, retryable: info.retryable,
        }, ctx);
        failedOutbox += 1;
      }
    }
  }

  return { claimedJobs: jobs.length, completedJobs, failedJobs, claimedOutbox, publishedOutbox, failedOutbox };
}
