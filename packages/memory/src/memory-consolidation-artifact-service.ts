/** Bounded derived consolidation artifacts: owner reads and host-lifecycle persistence. */
import type { MemoryConsolidationArtifact, MemoryConsolidationInputRef } from './contracts.ts';
import { MAX_CONSOLIDATION_ARTIFACTS, type ConsolidationArtifactRow } from './ledger.ts';
import type { MemoryServiceHost } from './memory-service-host.ts';
import { boundedText } from './safety.ts';
import { containsSecretLikeText } from './secrets.ts';
import { nowIso } from './service-utils.ts';

/** Input for host-lifecycle persistence of one bounded derived consolidation artifact. */
export interface RecordConsolidationArtifactInput {
  readonly sessionId?: string | undefined;
  readonly summary?: string | undefined;
  readonly generatorVersion?: string | undefined;
  readonly inputRefs?: readonly MemoryConsolidationInputRef[] | undefined;
  readonly deletionEpoch?: number | undefined;
}
export function toConsolidationArtifact(row: ConsolidationArtifactRow): MemoryConsolidationArtifact {
  let refs: MemoryConsolidationInputRef[] = [];
  try {
    const parsed: unknown = JSON.parse(row.input_refs_json);
    if (Array.isArray(parsed)) {
      refs = parsed
        .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object' && !Array.isArray(entry))
        .filter((entry) => typeof entry.id === 'string' && entry.id.length > 0 && typeof entry.updatedAt === 'string')
        .slice(0, 12)
        .map((entry) => ({ id: entry.id as string, updatedAt: entry.updatedAt as string }));
    }
  } catch { refs = []; }
  return {
    id: row.id,
    sessionId: row.session_id,
    status: row.status === 'stale' ? 'stale' : 'fresh',
    summary: row.summary,
    generatorVersion: row.generator_version,
    inputRefs: refs,
    ...(row.stale_reason === null ? {} : { staleReason: row.stale_reason }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Trusted local owner read of bounded derived consolidation artifacts (never authoritative memory). */
export async function listConsolidationArtifacts(host: MemoryServiceHost, limit = 20): Promise<readonly MemoryConsolidationArtifact[]> {
  const bounded = Number.isInteger(limit) ? Math.min(100, Math.max(1, limit)) : 20;
  return host.requireLedger().listConsolidationArtifacts(bounded).map((row) => toConsolidationArtifact(row));
}

/** @internal Host-lifecycle persistence of one bounded derived consolidation artifact. */
export async function recordConsolidationArtifact(host: MemoryServiceHost, input: RecordConsolidationArtifactInput): Promise<MemoryConsolidationArtifact | undefined> {
  if (input === null || typeof input !== 'object') return undefined;
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
  const generatorVersion = typeof input.generatorVersion === 'string' ? input.generatorVersion.trim() : '';
  const rawSummary = typeof input.summary === 'string' ? input.summary.trim() : '';
  if (sessionId.length === 0 || sessionId.length > 128 || generatorVersion.length === 0 || generatorVersion.length > 128 || rawSummary.length === 0) return undefined;
  const summary = boundedText(rawSummary, 2_000);
  if (containsSecretLikeText(summary)) return undefined;
  const seen = new Set<string>();
  const refs: MemoryConsolidationInputRef[] = [];
  if (Array.isArray(input.inputRefs)) {
    for (const ref of input.inputRefs) {
      if (refs.length >= 12) break;
      if (ref === null || typeof ref !== 'object' || typeof ref.id !== 'string' || typeof ref.updatedAt !== 'string') continue;
      const id = ref.id.trim();
      const updatedAt = ref.updatedAt.trim();
      if (id.length === 0 || id.length > 128 || updatedAt.length === 0 || updatedAt.length > 64 || seen.has(id)) continue;
      seen.add(id);
      refs.push({ id, updatedAt });
    }
  }
  const ledger = host.requireLedger();
  const now = nowIso(host.clock);
  const id = host.newId('cons');
  const retention = host.config.consolidationArtifactRetention;
  ledger.transaction(() => {
    // Fence a consolidation that was planned before a hard delete or input revision. Its
    // summary may synthesize text derived from now-deleted or changed inputs, so it is dropped
    // rather than recorded as fresh; the next compaction can derive a new artifact.
    if (input.deletionEpoch !== undefined && input.deletionEpoch !== host.getDeletionEpoch()) return;
    for (const ref of refs) {
      const current = ledger.getCommitment(ref.id);
      if (current === undefined || current.updated_at !== ref.updatedAt) return;
      if (current.status !== 'active' && current.status !== 'candidate') return;
      if (current.sensitivity === 'secret' || containsSecretLikeText(current.content) || containsSecretLikeText(current.excerpt)) return;
      if (current.evidence_id !== null) {
        const evidence = ledger.getEvidence(current.evidence_id);
        if (evidence?.sensitivity === 'secret') return;
      }
    }
    ledger.markConsolidationArtifactsStale(sessionId, 'superseded', now);
    ledger.insertConsolidationArtifact({
      id, session_id: sessionId, status: 'fresh', summary, generator_version: generatorVersion,
      input_refs_json: JSON.stringify(refs), stale_reason: null, created_at: now, updated_at: now,
    });
    ledger.pruneConsolidationArtifacts(retention, MAX_CONSOLIDATION_ARTIFACTS);
  });
  const row = ledger.getConsolidationArtifact(id);
  return row === undefined ? undefined : toConsolidationArtifact(row);
}
