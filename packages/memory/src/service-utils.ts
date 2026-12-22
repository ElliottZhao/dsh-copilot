/** Small pure normalization/parsing helpers shared by the memory service collaborators. */
import {
  MEMORY_KINDS,
  MEMORY_SENSITIVITIES,
  MEMORY_STATUSES,
  TASK_EXPERIENCE_STATUSES,
  MemoryError,
  type CommitmentEvidenceInput,
  type MemoryKind,
  type MemorySensitivity,
  type MemoryStatus,
  type TaskExperienceEvidenceRef,
  type TaskExperienceLineage,
  type TaskExperienceRecord,
  type TaskExperienceStatus,
} from './contracts.ts';
import { MAX_GRAPH_DEPTH, RELATION_PATTERN } from './graph-index.ts';
import type { TaskExperienceRow } from './ledger.ts';
import { GOVERNANCE_POLICY_VERSION } from './policy.ts';
import { containsSecretLikeText } from './secrets.ts';
import { boundedText } from './safety.ts';

export function nowIso(clock: () => Date): string {
  return clock().toISOString();
}

/** Stable diagnostic code for a failed background capture job (never the raw error message). */
export function captureErrorCode(error: unknown): string {
  if (error !== null && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/u.test(code)) return code;
  }
  const name = error instanceof Error && /^[A-Za-z0-9_]{1,64}$/u.test(error.name) ? error.name : 'Error';
  return `MEMORY_CAPTURE_FAILED_${name.toUpperCase()}`;
}

export function isMemoryKind(value: unknown): value is MemoryKind {
  return typeof value === 'string' && (MEMORY_KINDS as readonly string[]).includes(value);
}

export function isMemoryStatus(value: unknown): value is MemoryStatus {
  return typeof value === 'string' && (MEMORY_STATUSES as readonly string[]).includes(value);
}

export function isPresent<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined;
}

export function normalizeStatus(value: string): MemoryStatus {
  if (value === 'active' || value === 'candidate' || value === 'disputed' || value === 'superseded'
    || value === 'retracted' || value === 'archived' || value === 'rejected') return value;
  return 'candidate';
}

export function normalizeKind(value: string): MemoryKind {
  return isMemoryKind(value) ? value : 'fact';
}

export function isMemorySensitivity(value: unknown): value is MemorySensitivity {
  return typeof value === 'string' && (MEMORY_SENSITIVITIES as readonly string[]).includes(value);
}

export function normalizeSensitivity(value: unknown): MemorySensitivity {
  return isMemorySensitivity(value) ? value : 'normal';
}

export function parseJsonRecord(value: string | null | undefined): Record<string, unknown> | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // A malformed snapshot is not a read failure; the typed fields remain authoritative.
  }
  return undefined;
}

export function optionalUnitInterval(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) return null;
  return value;
}

export function evidenceInputList(
  input: CommitmentEvidenceInput | readonly CommitmentEvidenceInput[] | undefined,
): readonly CommitmentEvidenceInput[] {
  if (input === undefined) return [];
  return Array.isArray(input) ? input as readonly CommitmentEvidenceInput[] : [input as CommitmentEvidenceInput];
}

export function queryTerms(query: string): string[] {
  const lower = query.toLowerCase();
  const words = lower.split(/[^\p{L}\p{N}_-]+/u).filter((part) => part.length > 0);
  const terms = new Set<string>(words);
  // CJK text often arrives without spaces; two-character shingles give the tracer a useful local match.
  for (const word of words) {
    if (/^[\p{Script=Han}]+$/u.test(word) && word.length > 2) {
      for (let index = 0; index < word.length - 1; index += 1) terms.add(word.slice(index, index + 2));
    }
  }
  return [...terms];
}

export function isTaskExperienceStatus(value: unknown): value is TaskExperienceStatus {
  return typeof value === 'string' && (TASK_EXPERIENCE_STATUSES as readonly string[]).includes(value);
}

export function safeBoundedStringList(value: unknown, maxItems: number, maxChars: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim().length === 0) continue;
    if (containsSecretLikeText(entry)) continue;
    const text = boundedText(entry, maxChars);
    if (text.length === 0 || out.includes(text)) continue;
    out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function parseTaskExperienceStringArray(value: string | null | undefined): string[] {
  if (typeof value !== 'string' || value.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    return [];
  }
}

export function parseTaskExperienceEvidenceRefs(value: string | null | undefined): TaskExperienceEvidenceRef[] {
  if (typeof value !== 'string' || value.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    const refs: TaskExperienceEvidenceRef[] = [];
    for (const entry of parsed) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      if (typeof record.sessionId !== 'string' || typeof record.seq !== 'number'
        || typeof record.eventType !== 'string' || typeof record.sourceKind !== 'string'
        || typeof record.sourceRef !== 'string' || typeof record.excerpt !== 'string'
        || typeof record.time !== 'number') continue;
      refs.push({
        sessionId: record.sessionId,
        seq: record.seq,
        eventType: record.eventType,
        sourceKind: record.sourceKind,
        sourceRef: record.sourceRef,
        excerpt: record.excerpt,
        time: record.time,
        ...(typeof record.messageId === 'string' ? { messageId: record.messageId } : {}),
      });
    }
    return refs;
  } catch {
    return [];
  }
}

export function parseTaskExperienceLineage(
  value: string | null | undefined,
  row: TaskExperienceRow,
): TaskExperienceLineage {
  const fallback: TaskExperienceLineage = {
    taskId: row.task_id,
    rootSessionId: row.root_session_id,
    rootTurn: row.root_turn,
    parentSessionId: row.parent_session_id,
    childSessionId: row.child_session_id,
    runId: row.run_id,
    provider: row.provider,
    depth: row.depth,
    ancestorRunIds: [],
    activationIndex: 1,
  };
  if (typeof value !== 'string' || value.length === 0) return fallback;
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback;
    const record = parsed as Record<string, unknown>;
    const ancestorRunIds = Array.isArray(record.ancestorRunIds)
      ? record.ancestorRunIds.filter((entry): entry is string => typeof entry === 'string')
      : [];
    return {
      taskId: typeof record.taskId === 'string' ? record.taskId : fallback.taskId,
      rootSessionId: typeof record.rootSessionId === 'string' ? record.rootSessionId : fallback.rootSessionId,
      rootTurn: typeof record.rootTurn === 'number' ? record.rootTurn : fallback.rootTurn,
      parentSessionId: typeof record.parentSessionId === 'string' ? record.parentSessionId : fallback.parentSessionId,
      childSessionId: typeof record.childSessionId === 'string' ? record.childSessionId : fallback.childSessionId,
      runId: typeof record.runId === 'string' ? record.runId : fallback.runId,
      provider: typeof record.provider === 'string' ? record.provider : fallback.provider,
      depth: typeof record.depth === 'number' ? record.depth : fallback.depth,
      ancestorRunIds,
      activationIndex: typeof record.activationIndex === 'number' ? record.activationIndex : 1,
    };
  } catch {
    return fallback;
  }
}

export function taskExperienceHaystack(record: TaskExperienceRecord): string {
  return [
    record.resultSummary,
    ...record.validatedFindings,
    ...record.failureModes,
    ...record.lessons,
    ...record.evidenceRefs.map((ref) => ref.excerpt),
    record.stopReason,
    record.outcome,
    record.childSessionId,
    record.runId,
    record.provider,
    record.taskId,
    record.projectId ?? '',
  ].join('\n').toLowerCase();
}

export function validateGraphSearchOptions(
  relations: unknown,
  graphDepth: unknown,
): { readonly relations: readonly string[] | undefined; readonly graphDepth: number | undefined } {
  let normalizedRelations: readonly string[] | undefined;
  if (relations !== undefined) {
    if (!Array.isArray(relations) || relations.length > 32
      || Array.from(relations).some((value) => typeof value !== 'string' || !RELATION_PATTERN.test(value))) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'relations must contain up to 32 lowercase typed relation labels');
    }
    normalizedRelations = [...new Set(relations as string[])];
  }
  let normalizedDepth: number | undefined;
  if (graphDepth !== undefined) {
    if (!Number.isInteger(graphDepth) || (graphDepth as number) < 0 || (graphDepth as number) > MAX_GRAPH_DEPTH) {
      throw new MemoryError('MEMORY_INVALID_INPUT', `graphDepth must be an integer from 0 to ${MAX_GRAPH_DEPTH}`);
    }
    normalizedDepth = graphDepth as number;
  }
  return { relations: normalizedRelations, graphDepth: normalizedDepth };
}

export function isoOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : undefined;
}

/** Stable generator marker for governance-created commitments. */
export const GENERATOR_VERSION = 'dsh-copilot-memory/governance-1';
/** Default policy version for predicate-less commitments. */
export const POLICY_VERSION = GOVERNANCE_POLICY_VERSION;
