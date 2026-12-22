/** MemoryService public contract: scoped evidence/commitments, review, skills and runtime status. */
import { createHash, randomUUID } from 'node:crypto';
import {
  MEMORY_KINDS,
  MAX_MEMORY_CONTENT_CHARS,
  MEMORY_NOTICE,
  MEMORY_SCOPE_TYPES,
  MEMORY_SENSITIVITIES,
  MEMORY_STATUSES,
  MemoryError,
  scopeLabel,
  type MemoryCaller,
  type MemoryEmbeddingProvider,
  type MemoryEvidenceRef,
  type MemoryFlags,
  type MemoryKind,
  type MemoryMutationResult,
  type MemoryOwnerSearchQuery,
  type MemoryRecord,
  type MemoryReviewQuery,
  type MemoryRelation,
  type MemoryRelationInput,
  type MemoryRetrievalStatus,
  type MemoryRevision,
  type MemorySensitivity,
  type MemoryScope,
  type MemoryScopeConflict,
  type MemoryScopeFilter,
  type MemoryScopeInput,
  type MemoryScopeType,
  type MemorySearchQuery,
  type MemorySearchResult,
  type MemorySkillInput,
  type MemorySkillRecord,
  type MemorySkillSummary,
  type MemoryStatus,
  type MemoryStatusInfo,
  type MemorySubagentRun,
  type MemoryVectorEntry,
  type RememberInput,
  type RememberResult,
  type ResolvedMemoryConfig,
  type RetrievalRebuildReport,
} from './contracts.ts';
import type { CommitmentRow, EvidenceRow, MemoryLedger, RevisionRow, SkillRow } from './ledger.ts';
import { RetrievalIndex, estimateTokens } from './retrieval.ts';
import { MAX_GRAPH_DEPTH, RELATION_PATTERN, isEntityNodeId } from './graph-index.ts';

const REMOTE_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods';
const GENERATOR_VERSION = 'dsh-copilot-memory/tracer-1';
const POLICY_VERSION = 'memory-policy/v1-tracer';
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const SKILL_PROVIDER_NAME = 'copilot-memory-skills';

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}/u,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/u,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}/iu,
  /(?:\b(?:api[_-]?key|secret|token|password|passwd)\b\s*[:=]\s*)\S{6,}/iu,
];

export function containsSecretLikeText(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

export function boundedText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/gu, ' ').trim();
  return normalized.length <= maxChars ? normalized : `${normalized.slice(0, Math.max(0, maxChars - 1))}…`;
}

function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function nowIso(clock: () => Date): string {
  return clock().toISOString();
}

function isMemoryKind(value: unknown): value is MemoryKind {
  return typeof value === 'string' && (MEMORY_KINDS as readonly string[]).includes(value);
}

function isPresent<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined;
}

function isScopeType(value: unknown): value is MemoryScopeType {
  return typeof value === 'string' && (MEMORY_SCOPE_TYPES as readonly string[]).includes(value);
}

function isMemoryStatus(value: unknown): value is MemoryStatus {
  return typeof value === 'string' && (MEMORY_STATUSES as readonly string[]).includes(value);
}

function requireCaller(caller: MemoryCaller | undefined): MemoryCaller {
  if (caller === null || caller === undefined || typeof caller !== 'object'
    || typeof caller.userId !== 'string' || caller.userId.length === 0) {
    throw new MemoryError('MEMORY_CONTEXT_UNAVAILABLE', 'caller identity is required for a memory operation');
  }
  return caller;
}

/** The single host-resolved scope for a type, if the caller context provides it. */
export function hostScopeForType(type: MemoryScopeType, caller: MemoryCaller): MemoryScope | undefined {
  if (type === 'user') return { type: 'user', id: caller.userId };
  if (type === 'project') return typeof caller.projectId === 'string' && caller.projectId.length > 0
    ? { type: 'project', id: caller.projectId } : undefined;
  if (type === 'session') return typeof caller.sessionId === 'string' && caller.sessionId.length > 0
    ? { type: 'session', id: caller.sessionId } : undefined;
  if (type === 'task') return typeof caller.taskId === 'string' && caller.taskId.length > 0
    ? { type: 'task', id: caller.taskId } : undefined;
  return undefined;
}

/** Every scope the host context makes visible to one caller. */
export function visibleScopesFor(caller: MemoryCaller | undefined): readonly MemoryScope[] {
  if (caller === null || caller === undefined || typeof caller.userId !== 'string' || caller.userId.length === 0) return [];
  const scopes: MemoryScope[] = [];
  for (const type of ['user', 'project', 'task', 'session'] as const) {
    const scope = hostScopeForType(type, caller);
    if (scope !== undefined) scopes.push(scope);
  }
  return scopes;
}

/**
 * Resolve one requested scope against the caller context. A caller-supplied id is never trusted:
 * it must equal the host-resolved id, otherwise the request is rejected without echoing the value.
 */
export function resolveRequestedScope(input: MemoryScopeInput | undefined, caller: MemoryCaller | undefined): MemoryScope {
  const resolvedCaller = requireCaller(caller);
  let type: unknown;
  let suppliedId: unknown;
  if (typeof input === 'string') {
    type = input;
  } else if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
    type = (input as { type?: unknown }).type;
    suppliedId = (input as { id?: unknown }).id;
    if (suppliedId !== undefined && (typeof suppliedId !== 'string' || suppliedId.length === 0)) {
      throw new MemoryError('MEMORY_SCOPE_INVALID', 'scope id must be a non-empty string when supplied');
    }
  } else {
    throw new MemoryError('MEMORY_SCOPE_INVALID', 'scope is required and must be one of user, project, task, session');
  }
  if (!isScopeType(type)) {
    throw new MemoryError('MEMORY_SCOPE_INVALID', 'scope must be one of user, project, task, session');
  }
  const host = hostScopeForType(type, resolvedCaller);
  if (host === undefined) {
    throw new MemoryError('MEMORY_SCOPE_UNAVAILABLE', `the ${type} scope is not available in this host context`);
  }
  if (typeof suppliedId === 'string' && suppliedId !== host.id) {
    throw new MemoryError('MEMORY_SCOPE_INVALID', 'scope id does not match the host-resolved scope');
  }
  return host;
}

function resolveScopeFilter(input: MemoryScopeFilter | undefined, caller: MemoryCaller | undefined): readonly MemoryScope[] {
  const resolvedCaller = requireCaller(caller);
  if (input === undefined || input === null) {
    throw new MemoryError('MEMORY_SCOPE_INVALID', 'scope is required for this memory operation');
  }
  const isArray = Array.isArray(input);
  const items = isArray ? input : [input];
  if (items.length === 0) {
    throw new MemoryError('MEMORY_SCOPE_INVALID', 'scope must not be empty');
  }
  const resolved: MemoryScope[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    let scope: MemoryScope;
    try {
      scope = resolveRequestedScope(item as MemoryScopeInput, resolvedCaller);
    } catch (error) {
      // A multi-scope filter is an intersection with host context: scopes the caller cannot have are
      // skipped. A single explicitly requested unavailable scope remains an error.
      if (isArray && error instanceof MemoryError && error.code === 'MEMORY_SCOPE_UNAVAILABLE') continue;
      throw error;
    }
    const label = scopeLabel(scope);
    if (!seen.has(label)) {
      seen.add(label);
      resolved.push(scope);
    }
  }
  return resolved;
}

/** Default scope placement policy for an explicit model/tool candidate. Auto-capture never uses this. */
export function resolveScopeForKind(kind: MemoryKind, caller: MemoryCaller, requested?: MemoryScopeInput): MemoryScope {
  if (requested !== undefined) return resolveRequestedScope(requested, caller);
  const want: MemoryScopeType = kind === 'preference' || kind === 'constraint'
    ? 'user'
    : caller.projectId !== undefined ? 'project' : caller.sessionId !== undefined ? 'session' : 'user';
  return resolveRequestedScope(want, caller);
}

export interface ClaimKey {
  readonly key: string;
  readonly value: string;
}

/** Deterministic, local-only key/value probe used for explicit cross-scope conflict detection. */
export function claimKeyForContent(content: string): ClaimKey | undefined {
  const normalized = content.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
    .replace(/[。.!！?？;；,，]+$/u, '');
  if (normalized.length === 0) return undefined;
  for (const delimiter of [':', '=', '→', '->']) {
    const index = normalized.indexOf(delimiter);
    if (index >= 2) {
      const key = normalized.slice(0, index).trim();
      const value = normalized.slice(index + delimiter.length).trim();
      if (key.length >= 2 && value.length > 0) return { key, value };
    }
  }
  for (const copula of [' is ', ' are ', ' should be ', ' must be ', '是', '为']) {
    const index = normalized.indexOf(copula);
    if (index >= 2) {
      const key = normalized.slice(0, index).trim();
      const value = normalized.slice(index + copula.length).trim();
      if (key.length >= 2 && value.length > 0) return { key, value };
    }
  }
  const useMatch = /^(.{2,80}?)\s*(?:使用|采用|用)\s+(.+)$/u.exec(normalized);
  if (useMatch !== null && useMatch[1] !== undefined && useMatch[2] !== undefined) {
    const key = useMatch[1].trim();
    const value = useMatch[2].trim();
    if (key.length >= 2 && value.length > 0) return { key, value };
  }
  return { key: normalized, value: normalized };
}

function visibleScopeKeys(caller: MemoryCaller): Set<string> {
  return new Set(visibleScopesFor(caller).map(scopeLabel));
}

function normalizeScopeType(value: string): 'user' | 'project' | 'session' | 'task' {
  if (value === 'project' || value === 'session' || value === 'task') return value;
  return 'user';
}

function normalizeStatus(value: string): MemoryStatus {
  if (value === 'active' || value === 'candidate' || value === 'disputed' || value === 'superseded'
    || value === 'retracted' || value === 'archived' || value === 'rejected') return value;
  return 'candidate';
}

function normalizeKind(value: string): MemoryKind {
  return isMemoryKind(value) ? value : 'fact';
}

function queryTerms(query: string): string[] {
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

function validateGraphSearchOptions(
  relations: unknown,
  graphDepth: unknown,
): { readonly relations: readonly string[] | undefined; readonly graphDepth: number | undefined } {
  let normalizedRelations: readonly string[] | undefined;
  if (relations !== undefined) {
    if (!Array.isArray(relations) || relations.length > 32
      || relations.some((value) => typeof value !== 'string' || !RELATION_PATTERN.test(value))) {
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

/** Options injected by the plugin coordinator. */
export interface MemoryServiceOptions {
  readonly degraded?: readonly string[];
  readonly clock?: () => Date;
}

export class MemoryService {
  /** Visible binding consumed by the Typert Gateway source-mode discovery. */
  readonly typertRemote: { readonly service: object; readonly serviceKey: string; readonly namespace: string };

  readonly config: ResolvedMemoryConfig;
  private readonly degraded = new Set<string>();
  private readonly clock: () => Date;
  private ledger: MemoryLedger | undefined;
  private readonly retrieval: RetrievalIndex | undefined;
  private invalidateSkills: (() => void) | undefined;
  private bgPending = 0;
  private bgCompleted = 0;
  private bgFailed = 0;
  private consolidationChecks = 0;
  private derivedInvalidations = 0;
  private consolidationLastAt: string | null = null;
  private expiredObserved = 0;
  private backgroundDrain: (() => Promise<void>) | undefined;
  private readonly subagentRuns = new Map<string, MemorySubagentRun>();
  private readonly subagentCompleted: MemorySubagentRun[] = [];
  private toolsRegistered = false;
  private skillsProviderRegistered = false;
  private skillProviderName: string | null = null;

  constructor(ledger: MemoryLedger | undefined, config: ResolvedMemoryConfig, options: MemoryServiceOptions = {}) {
    this.ledger = ledger;
    this.config = config;
    this.clock = options.clock ?? (() => new Date());
    for (const reason of options.degraded ?? []) this.degraded.add(reason);
    if (ledger === undefined) this.degraded.add('ledger-unavailable');
    let retrieval: RetrievalIndex | undefined;
    if (ledger !== undefined) {
      try {
        retrieval = new RetrievalIndex(ledger, { clock: this.clock, claimKey: claimKeyForContent });
        retrieval.syncIfNeeded();
        if (!retrieval.vectorAvailable) this.degraded.add('vec-unavailable');
      } catch {
        retrieval = undefined;
        this.degraded.add('fts-unavailable');
      }
    }
    this.retrieval = retrieval;
    this.typertRemote = Object.freeze({ service: this, serviceKey: 'copilotMemory', namespace: 'copilotMemory' });
  }

  // ---- runtime coordination (host wiring) ----

  addDegraded(reason: string): void { this.degraded.add(reason); }
  removeDegraded(reason: string): void { this.degraded.delete(reason); }
  setToolsRegistered(value: boolean): void { this.toolsRegistered = value; }
  setSkillsProvider(name: string | null, invalidator?: () => void): void {
    this.skillsProviderRegistered = name !== null;
    this.skillProviderName = name;
    this.invalidateSkills = invalidator;
  }
  setBackgroundDrain(drain: (() => Promise<void>) | undefined): void { this.backgroundDrain = drain; }
  noteBackgroundScheduled(): void { this.bgPending += 1; }
  noteBackgroundSettled(ok: boolean): void {
    this.bgPending = Math.max(0, this.bgPending - 1);
    if (ok) this.bgCompleted += 1;
    else this.bgFailed += 1;
  }
  recordSubagentStart(run: Omit<MemorySubagentRun, 'endedAt' | 'stopReason' | 'completed'>): void {
    this.subagentRuns.set(run.runId, { ...run, completed: false });
  }
  recordSubagentEnd(runId: string, stopReason: string, endedAt: string): void {
    const current = this.subagentRuns.get(runId);
    if (current === undefined) return;
    this.subagentRuns.delete(runId);
    this.subagentCompleted.push({ ...current, endedAt, stopReason, completed: true });
    if (this.subagentCompleted.length > 50) this.subagentCompleted.splice(0, this.subagentCompleted.length - 50);
  }
  clearRuntimeCaches(): void {
    this.subagentRuns.clear();
    this.subagentCompleted.length = 0;
  }

  /**
   * Compaction / surface replacement triggers only consolidation, expiry and derived-view
   * invalidation checks. Summary bodies are never passed here as evidence.
   */
  noteConsolidationCheck(signal: {
    readonly seq: number;
    readonly kind: string;
    readonly shadowedSeqs: readonly number[];
  }): { readonly checks: number; readonly expired: number } {
    this.consolidationChecks += 1;
    this.derivedInvalidations += 1;
    this.consolidationLastAt = nowIso(this.clock);
    let expired = 0;
    const ledger = this.ledger;
    if (ledger !== undefined) {
      try {
        const now = this.clock().getTime();
        for (const row of ledger.listCommitments()) {
          if (row.valid_to !== null && Date.parse(row.valid_to) <= now) expired += 1;
        }
      } catch { /* consolidation checks are fail-open */ }
    }
    this.expiredObserved = expired;
    return { checks: this.consolidationChecks, expired };
  }

  private requireLedger(): MemoryLedger {
    if (this.ledger === undefined) {
      throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'memory ledger is unavailable');
    }
    return this.ledger;
  }

  getLedger(): MemoryLedger | undefined { return this.ledger; }
  detachLedger(): void { this.ledger = undefined; this.degraded.add('ledger-unavailable'); }

  /** Derived vector embedding must never make a committed ledger write fail. */
  private async syncRetrievalAfterWrite(): Promise<void> {
    const retrieval = this.retrieval;
    if (retrieval === undefined) return;
    try {
      await retrieval.syncEmbeddings();
    } catch {
      /* pending vectors are retried on the next search or explicit recompute */
    }
  }

  getStatus(): MemoryStatusInfo {
    const ledger = this.ledger;
    const counts = ledger === undefined
      ? { active: 0, candidate: 0, total: 0 }
      : ledger.countCommitments();
    return {
      ready: ledger !== undefined,
      degraded: [...this.degraded].sort(),
      schemaVersion: ledger === undefined ? null : ledger.schemaVersion,
      ledgerFile: ledger?.file ?? '',
      counts,
      features: {
        toolsRegistered: this.toolsRegistered,
        skillsProviderRegistered: this.skillsProviderRegistered,
        recallEnabled: this.config.recallEnabled,
        captureEnabled: this.config.captureEnabled,
      },
      skills: { provider: this.skillProviderName, count: ledger?.countSkills() ?? 0 },
      background: { pending: this.bgPending, completed: this.bgCompleted, failed: this.bgFailed },
      subagents: { active: this.subagentRuns.size, completed: this.subagentCompleted.length },
      consolidation: {
        checks: this.consolidationChecks,
        derivedInvalidations: this.derivedInvalidations,
        lastAt: this.consolidationLastAt,
        expiredObserved: this.expiredObserved,
      },
      retrieval: this.getRetrievalStatus(),
    };
  }

  async whenIdle(): Promise<void> {
    if (this.backgroundDrain !== undefined) await this.backgroundDrain();
  }

  /** True when a completed turn (or any other extraction run) is already durable in the ledger. */
  hasExtractionRun(runKey: string): boolean {
    const ledger = this.ledger;
    if (ledger === undefined) return false;
    try {
      return ledger.getExtractionRun(runKey) !== undefined;
    } catch {
      return false;
    }
  }

  getSubagentRuns(): readonly MemorySubagentRun[] {
    return [...[...this.subagentRuns.values()].map((run) => ({ ...run })), ...this.subagentCompleted.map((run) => ({ ...run }))];
  }

  // ---- commitments and evidence ----

  private evidenceRef(row: EvidenceRow | undefined): MemoryEvidenceRef | undefined {
    if (row === undefined) return undefined;
    const scope: MemoryScope = { type: normalizeScopeType(row.scope_type), id: row.scope_id };
    return {
      id: row.id,
      scope,
      sourceKind: row.source_kind,
      sourceRef: row.source_ref,
      sourceTrust: row.source_trust,
      recordedAt: row.recorded_at,
      occurredAt: row.occurred_at ?? undefined,
      excerpt: row.excerpt,
    };
  }

  private revision(row: RevisionRow): MemoryRevision {
    return {
      revision: row.revision,
      fromStatus: row.from_status === null ? null : normalizeStatus(row.from_status),
      toStatus: normalizeStatus(row.to_status),
      reason: row.reason,
      actor: row.actor,
      policyVersion: row.policy_version,
      generatorVersion: row.generator_version,
      at: row.at,
    };
  }

  private toRecord(ledger: MemoryLedger, row: CommitmentRow, revisions?: readonly RevisionRow[], extraStale = false): MemoryRecord {
    const now = this.clock();
    const status = normalizeStatus(row.status);
    const validTo = row.valid_to;
    const expired = validTo !== null && Date.parse(validTo) <= now.getTime();
    const historical = status === 'superseded' || status === 'retracted' || status === 'archived' || status === 'rejected' || expired;
    const evidenceRow = row.evidence_id === null ? undefined : ledger.getEvidence(row.evidence_id);
    const stale = extraStale || (evidenceRow !== undefined && evidenceRow.retention_status !== 'active');
    const sensitivity = evidenceRow === undefined ? undefined : evidenceRow.sensitivity as MemorySensitivity;
    const flags: MemoryFlags = {
      candidate: status === 'candidate',
      disputed: status === 'disputed',
      stale,
      expired,
      historical,
      userConfirmed: row.user_confirmed === 1,
    };
    const scope: MemoryScope = { type: normalizeScopeType(row.scope_type), id: row.scope_id };
    return {
      id: row.id,
      kind: normalizeKind(row.kind),
      status,
      content: row.content,
      excerpt: row.excerpt,
      scope: { ...scope, label: scopeLabel(scope) },
      evidence: this.evidenceRef(evidenceRow),
      sourceTrust: row.source_trust,
      sensitivity,
      confidence: row.confidence ?? undefined,
      entrenchment: row.entrenchment ?? undefined,
      salience: row.salience ?? undefined,
      userConfirmed: row.user_confirmed === 1,
      validFrom: row.valid_from ?? undefined,
      validTo: row.valid_to ?? undefined,
      assertedAt: row.asserted_at,
      recordedAt: row.recorded_at,
      updatedAt: row.updated_at,
      supersedesId: row.supersedes_id ?? undefined,
      supersededById: row.superseded_by_id ?? undefined,
      reason: row.reason ?? undefined,
      policyVersion: row.policy_version,
      generatorVersion: row.generator_version,
      flags,
      revisions: revisions === undefined ? undefined : revisions.map((entry) => this.revision(entry)),
    };
  }

  private createCommitment(input: {
    readonly kind: MemoryKind;
    readonly content: string;
    readonly scope: MemoryScope;
    readonly evidenceId: string;
    readonly sourceTrust: string;
    readonly status: MemoryStatus;
    readonly reason: string;
    readonly now: string;
    readonly userConfirmed?: boolean;
  }): CommitmentRow {
    const ledger = this.requireLedger();
    const content = boundedText(input.content, this.config.maxExcerptChars);
    const excerpt = boundedText(content, Math.min(this.config.maxExcerptChars, 240));
    const row: CommitmentRow = {
      id: `mem_${randomUUID()}`,
      kind: input.kind,
      status: input.status,
      scope_type: input.scope.type,
      scope_id: input.scope.id,
      content,
      excerpt,
      content_hash: hashText(content),
      evidence_id: input.evidenceId,
      source_trust: input.sourceTrust,
      policy_version: POLICY_VERSION,
      generator_version: GENERATOR_VERSION,
      confidence: null,
      entrenchment: null,
      salience: null,
      user_confirmed: input.userConfirmed === true ? 1 : 0,
      valid_from: input.now,
      valid_to: null,
      asserted_at: input.now,
      recorded_at: input.now,
      updated_at: input.now,
      supersedes_id: null,
      superseded_by_id: null,
      reason: input.reason,
    };
    ledger.insertCommitment(row);
    this.retrieval?.indexCommitment(row);
    ledger.insertRevision({
      commitment_id: row.id,
      revision: 1,
      from_status: null,
      to_status: row.status,
      reason: input.reason,
      actor: 'system',
      policy_version: row.policy_version,
      generator_version: row.generator_version,
      at: input.now,
      snapshot_json: JSON.stringify({ status: row.status, content: row.content, scope: `${row.scope_type}:${row.scope_id}` }),
    });
    return row;
  }

  private findCrossScopeConflict(
    ledger: MemoryLedger,
    kind: MemoryKind,
    content: string,
    targetScope: MemoryScope,
    visibleKeys: ReadonlySet<string>,
    resolution: string,
    excludeId?: string,
  ): MemoryScopeConflict | undefined {
    const probe = claimKeyForContent(content);
    if (probe === undefined) return undefined;
    const targetKey = scopeLabel(targetScope);
    const conflicts: CommitmentRow[] = [];
    for (const row of ledger.listCommitments()) {
      if (excludeId !== undefined && row.id === excludeId) continue;
      const rowKey = `${row.scope_type}:${row.scope_id}`;
      if (rowKey === targetKey || !visibleKeys.has(rowKey)) continue;
      const status = normalizeStatus(row.status);
      if (status !== 'active' && status !== 'disputed') continue;
      if (normalizeKind(row.kind) !== kind) continue;
      const other = claimKeyForContent(row.content);
      if (other === undefined) continue;
      if (other.key === probe.key && other.value !== probe.value) conflicts.push(row);
    }
    if (conflicts.length === 0) return undefined;
    conflicts.sort((left, right) => left.id.localeCompare(right.id));
    return {
      code: 'MEMORY_SCOPE_CONFLICT',
      reason: 'cross-scope conflict with an existing commitment; existing records were not overwritten',
      conflictingIds: conflicts.map((row) => row.id),
      conflictingScopes: [...new Set(conflicts.map((row) => `${row.scope_type}:${row.scope_id}`))].sort(),
      resolution,
    };
  }

  async rememberCandidate(input: RememberInput, caller: MemoryCaller): Promise<RememberResult> {
    const content = typeof input?.content === 'string' ? input.content.trim() : '';
    const kind = input?.kind;
    if (content.length === 0) {
      return { accepted: false, reason: 'content must be a non-empty string', code: 'MEMORY_INVALID_INPUT' };
    }
    if (content.length > MAX_MEMORY_CONTENT_CHARS) {
      return { accepted: false, reason: 'content is too long', code: 'MEMORY_INVALID_INPUT' };
    }
    if (!isMemoryKind(kind)) {
      return { accepted: false, reason: 'kind must be one of fact, decision, preference, constraint', code: 'MEMORY_INVALID_INPUT' };
    }
    if (typeof caller?.userId !== 'string' || caller.userId.length === 0) {
      throw new MemoryError('MEMORY_CONTEXT_UNAVAILABLE', 'caller identity is required for a memory write');
    }
    if (containsSecretLikeText(content)) {
      return { accepted: false, reason: 'content looks like a credential or secret and is not stored', code: 'MEMORY_CONTENT_BLOCKED' };
    }
    const bounded = boundedText(content, this.config.maxExcerptChars);
    let scope: MemoryScope;
    try {
      scope = resolveRequestedScope(input.scope, caller);
    } catch (error) {
      if (error instanceof MemoryError) return { accepted: false, reason: error.message, code: error.code };
      throw error;
    }
    const ledger = this.requireLedger();
    const conflict = this.findCrossScopeConflict(ledger, kind, bounded, scope, visibleScopeKeys(caller), 'stored_as_disputed');
    const now = nowIso(this.clock);
    const evidenceId = `ev_${randomUUID()}`;
    const sourceRef = `manual:${caller.sessionId ?? caller.userId}#${evidenceId}`;
    let recordId = '';
    ledger.transaction(() => {
      ledger.insertEvidence({
        id: evidenceId,
        scope_type: scope.type,
        scope_id: scope.id,
        source_kind: 'manual_candidate',
        source_session_id: caller.sessionId ?? null,
        source_event_seq: null,
        source_message_id: null,
        source_ref: sourceRef,
        excerpt: bounded,
        content_hash: hashText(bounded),
        occurred_at: null,
        recorded_at: now,
        source_trust: 'model_submitted',
        sensitivity: 'normal',
        retention_status: 'active',
        created_at: now,
      });
      const row = this.createCommitment({
        kind,
        content: bounded,
        scope,
        evidenceId,
        sourceTrust: 'model_submitted',
        status: conflict === undefined ? 'candidate' : 'disputed',
        reason: conflict === undefined ? 'remember_candidate' : 'cross_scope_conflict',
        now,
      });
      recordId = row.id;
    });
    const row = ledger.getCommitment(recordId);
    if (row === undefined) throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'memory candidate was not persisted');
    await this.syncRetrievalAfterWrite();
    if (conflict !== undefined) {
      return {
        accepted: true,
        record: this.toRecord(ledger, row),
        code: 'MEMORY_SCOPE_CONFLICT',
        reason: conflict.reason,
        conflict,
      };
    }
    return { accepted: true, record: this.toRecord(ledger, row) };
  }

  private buildSearchResult(
    ledger: MemoryLedger,
    ordered: readonly CommitmentRow[],
    total: number,
    limit: number,
    staleIds?: ReadonlySet<string>,
  ): MemorySearchResult {
    const maxChars = this.config.searchCharBudget;
    const maxTokens = this.config.searchTokenBudget;
    let usedChars = 0;
    let usedTokens = 0;
    const items: MemoryRecord[] = [];
    let budgetTruncated = false;
    for (const row of ordered) {
      if (items.length >= limit) break;
      const record = this.toRecord(ledger, row, undefined, staleIds?.has(row.id) === true);
      const excerptChars = record.excerpt.length;
      const excerptTokens = estimateTokens(record.excerpt);
      if (usedChars + excerptChars <= maxChars && usedTokens + excerptTokens <= maxTokens) {
        items.push(record);
        usedChars += excerptChars;
        usedTokens += excerptTokens;
        continue;
      }
      const remainingChars = maxChars - usedChars;
      const remainingTokens = maxTokens - usedTokens;
      const allowedChars = Math.min(remainingChars, remainingTokens * 4);
      if (allowedChars >= 20) {
        const excerpt = boundedText(record.excerpt, allowedChars);
        const tokens = estimateTokens(excerpt);
        if (tokens <= remainingTokens) {
          items.push({ ...record, excerpt });
          usedChars += excerpt.length;
          usedTokens += tokens;
        }
      }
      budgetTruncated = true;
      break;
    }
    return {
      items,
      total,
      truncated: total > items.length || budgetTruncated,
      notice: MEMORY_NOTICE,
      budget: { maxChars, maxTokens, usedChars, usedTokens },
    };
  }

  async search(query: MemorySearchQuery, caller: MemoryCaller): Promise<MemorySearchResult> {
    if (query === null || query === undefined || typeof query !== 'object') {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'query is required');
    }
    if (typeof query.query !== 'string' || query.query.trim().length === 0) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'query must be a non-empty string');
    }
    if (query.query.length > 500) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'query is too long');
    }
    const requestedScopes = resolveScopeFilter(query.scope, caller);
    const scopeKeys = new Set(requestedScopes.map(scopeLabel));
    const visible = visibleScopeKeys(caller);
    if (query.kinds !== undefined) {
      if (!Array.isArray(query.kinds) || query.kinds.some((kind) => !isMemoryKind(kind))) {
        throw new MemoryError('MEMORY_INVALID_INPUT', 'kinds must contain only fact, decision, preference, constraint');
      }
    }
    if (query.statuses !== undefined) {
      if (!Array.isArray(query.statuses) || query.statuses.some((status) => !isMemoryStatus(status))) {
        throw new MemoryError('MEMORY_INVALID_INPUT', 'statuses must contain only known memory statuses');
      }
    }
    if (query.sensitivities !== undefined) {
      if (!Array.isArray(query.sensitivities) || query.sensitivities.some((sensitivity) => typeof sensitivity !== 'string' || !(MEMORY_SENSITIVITIES as readonly string[]).includes(sensitivity))) {
        throw new MemoryError('MEMORY_INVALID_INPUT', 'sensitivities must contain only normal, private, secret');
      }
    }
    if (query.limit !== undefined && (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 20)) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'limit must be an integer from 1 to 20');
    }
    const graphOptions = validateGraphSearchOptions(query.relations, query.graphDepth);
    const ledger = this.requireLedger();
    const includeHistory = query.includeHistory === true;
    const kinds = query.kinds === undefined ? undefined : new Set(query.kinds);
    const statuses = query.statuses === undefined ? undefined : new Set(query.statuses);
    const sensitivities = query.sensitivities === undefined ? undefined : new Set(query.sensitivities);
    const rawLimit = query.limit ?? this.config.searchLimit;
    const limit = Math.min(20, Math.max(1, rawLimit));
    const visibleScopeKeysSet = new Set([...scopeKeys].filter((key) => visible.has(key)));
    const retrieval = this.retrieval;
    if (retrieval !== undefined) {
      const outcome = await retrieval.search({
        query: query.query,
        scopeKeys: visibleScopeKeysSet,
        kinds,
        statuses,
        sensitivities,
        includeHistory,
        now: this.clock().toISOString(),
        limit,
        relations: graphOptions.relations,
        graphDepth: graphOptions.graphDepth,
      });
      return this.buildSearchResult(ledger, outcome.hits.slice(0, limit).map(({ row }) => row), outcome.total, limit, outcome.staleIds);
    }
    // FTS5 unavailable: deterministic local substring fallback keeps search usable in degraded mode.
    const terms = queryTerms(query.query);
    const lowerQuery = query.query.trim().toLowerCase();
    const scored: { row: CommitmentRow; score: number }[] = [];
    for (const row of ledger.listCommitments()) {
      const status = normalizeStatus(row.status);
      const rowKey = `${row.scope_type}:${row.scope_id}`;
      if (!visibleScopeKeysSet.has(rowKey)) continue;
      if (kinds !== undefined && !kinds.has(normalizeKind(row.kind))) continue;
      if (statuses !== undefined && !statuses.has(status)) continue;
      const historical = status === 'superseded' || status === 'retracted' || status === 'archived' || status === 'rejected';
      if (historical && !includeHistory) continue;
      if (!includeHistory) {
        const nowMs = this.clock().getTime();
        if (row.valid_to !== null && Date.parse(row.valid_to) <= nowMs) continue;
        if (row.valid_from !== null && Date.parse(row.valid_from) > nowMs) continue;
      }
      const evidence = row.evidence_id === null ? undefined : ledger.getEvidence(row.evidence_id);
      const sensitivity = evidence?.sensitivity ?? 'normal';
      if (sensitivity === 'secret') continue;
      if (sensitivities !== undefined && !sensitivities.has(sensitivity as MemorySensitivity)) continue;
      const haystack = `${row.content}\n${row.excerpt}`.toLowerCase();
      let score = haystack.includes(lowerQuery) ? 100 : 0;
      for (const term of terms) {
        if (haystack.includes(term)) score += 2;
      }
      if (score <= 0) continue;
      if (status === 'active') score += 1;
      scored.push({ row, score });
    }
    scored.sort((left, right) => right.score - left.score
      || right.row.updated_at.localeCompare(left.row.updated_at)
      || left.row.id.localeCompare(right.row.id));
    return this.buildSearchResult(ledger, scored.slice(0, limit).map(({ row }) => row), scored.length, limit);
  }

  async get(
    id: string,
    caller: MemoryCaller,
    options: { readonly scope: MemoryScopeFilter; readonly includeHistory?: boolean | undefined },
  ): Promise<MemoryRecord | undefined> {
    if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'memory id must be a non-empty bounded string');
    }
    if (options === null || options === undefined || typeof options !== 'object') {
      throw new MemoryError('MEMORY_SCOPE_INVALID', 'scope is required for this memory read');
    }
    const requestedScopes = resolveScopeFilter(options.scope, caller);
    const scopeKeys = new Set(requestedScopes.map(scopeLabel));
    const ledger = this.requireLedger();
    const row = ledger.getCommitment(id);
    if (row === undefined) return undefined;
    const rowKey = `${row.scope_type}:${row.scope_id}`;
    if (!scopeKeys.has(rowKey) || !visibleScopeKeys(caller).has(rowKey)) return undefined;
    const status = normalizeStatus(row.status);
    const includeHistory = options.includeHistory === true;
    if (!includeHistory && (status === 'superseded' || status === 'retracted' || status === 'archived' || status === 'rejected')) {
      return undefined;
    }
    return this.toRecord(ledger, row, ledger.listRevisions(row.id));
  }

  async listForReview(query: MemoryReviewQuery, caller: MemoryCaller): Promise<readonly MemoryRecord[]> {
    if (query === null || query === undefined || typeof query !== 'object' || Array.isArray(query)) {
      throw new MemoryError('MEMORY_SCOPE_INVALID', 'scope is required for memory review');
    }
    const requestedScopes = resolveScopeFilter(query.scope, caller);
    const scopeKeys = new Set(requestedScopes.map(scopeLabel));
    if (query.statuses !== undefined) {
      if (!Array.isArray(query.statuses) || query.statuses.some((status) => !isMemoryStatus(status))) {
        throw new MemoryError('MEMORY_INVALID_INPUT', 'statuses must contain only known memory statuses');
      }
    }
    const statuses = query.statuses === undefined ? undefined : new Set(query.statuses);
    const rawLimit = query.limit ?? 50;
    const bounded = Number.isInteger(rawLimit) ? Math.min(100, Math.max(1, rawLimit)) : 50;
    const ledger = this.requireLedger();
    const visible = visibleScopeKeys(caller);
    return ledger.listCommitments()
      .filter((row) => {
        const key = `${row.scope_type}:${row.scope_id}`;
        if (!scopeKeys.has(key) || !visible.has(key)) return false;
        if (statuses !== undefined && !statuses.has(normalizeStatus(row.status))) return false;
        return true;
      })
      .slice(0, bounded)
      .map((row) => this.toRecord(ledger, row));
  }

  private applyConfirm(
    ledger: MemoryLedger,
    row: CommitmentRow,
    reason: string,
    visibleKeys: ReadonlySet<string>,
  ): MemoryMutationResult {
    const current = normalizeStatus(row.status);
    if (current === 'active') return { ok: true, record: this.toRecord(ledger, row) };
    if (current !== 'candidate' && current !== 'disputed') {
      return { ok: false, code: 'MEMORY_INVALID_TRANSITION', reason: `cannot confirm a ${current} memory` };
    }
    const targetScope: MemoryScope = { type: normalizeScopeType(row.scope_type), id: row.scope_id };
    const conflict = this.findCrossScopeConflict(
      ledger,
      normalizeKind(row.kind),
      row.content,
      targetScope,
      visibleKeys,
      'not_activated_and_marked_disputed',
      row.id,
    );
    if (conflict !== undefined) {
      if (current !== 'disputed') {
        const now = nowIso(this.clock);
        ledger.transaction(() => {
          ledger.updateCommitmentStatus(row.id, 'disputed', now, false);
          ledger.insertRevision({
            commitment_id: row.id,
            revision: ledger.listRevisions(row.id).length + 1,
            from_status: current,
            to_status: 'disputed',
            reason: 'cross_scope_conflict_on_confirm',
            actor: 'system',
            policy_version: row.policy_version,
            generator_version: row.generator_version,
            at: now,
            snapshot_json: JSON.stringify({ status: 'disputed', content: row.content, scope: `${row.scope_type}:${row.scope_id}` }),
          });
        });
      }
      return { ok: false, code: 'MEMORY_SCOPE_CONFLICT', reason: conflict.reason, conflict };
    }
    const now = nowIso(this.clock);
    const safeReason = boundedText(reason, 200) || 'user_confirmed';
    ledger.transaction(() => {
      ledger.updateCommitmentStatus(row.id, 'active', now, true);
      ledger.insertRevision({
        commitment_id: row.id,
        revision: ledger.listRevisions(row.id).length + 1,
        from_status: current,
        to_status: 'active',
        reason: safeReason,
        actor: 'user',
        policy_version: row.policy_version,
        generator_version: row.generator_version,
        at: now,
        snapshot_json: JSON.stringify({ status: 'active', content: row.content, scope: `${row.scope_type}:${row.scope_id}` }),
      });
    });
    const updated = ledger.getCommitment(row.id);
    if (updated === undefined) throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'memory disappeared after confirmation');
    return { ok: true, record: this.toRecord(ledger, updated) };
  }

  async confirm(
    id: string,
    reason: string,
    caller: MemoryCaller,
    scope: MemoryScopeFilter,
  ): Promise<MemoryMutationResult> {
    if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
      return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'memory id must be a non-empty bounded string' };
    }
    let scopeKeys: Set<string>;
    try {
      scopeKeys = new Set(resolveScopeFilter(scope, caller).map(scopeLabel));
    } catch (error) {
      if (error instanceof MemoryError) return { ok: false, code: error.code, reason: error.message };
      throw error;
    }
    const ledger = this.requireLedger();
    const row = ledger.getCommitment(id);
    if (row === undefined) return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'memory not found' };
    const rowKey = `${row.scope_type}:${row.scope_id}`;
    if (!scopeKeys.has(rowKey) || !visibleScopeKeys(caller).has(rowKey)) {
      return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'memory not found' };
    }
    return this.applyConfirm(ledger, row, reason, visibleScopeKeys(caller));
  }

  /** Rebuild the derived FTS5, vector and graph indexes from the authoritative ledger. */
  async rebuildRetrievalIndex(): Promise<RetrievalRebuildReport> {
    const retrieval = this.retrieval;
    if (retrieval === undefined) {
      const error = 'retrieval unavailable';
      return {
        fts: { ok: false, indexed: 0, error },
        graph: { ok: false, edges: 0, error },
        vectors: { ok: false, indexed: 0, skipped: true, error },
        ledgerIntact: this.ledger !== undefined,
      };
    }
    return retrieval.rebuild();
  }

  /** Configure (or clear) the optional query-embedding provider; switching spaces marks old vectors stale. */
  async setEmbeddingProvider(provider: MemoryEmbeddingProvider | undefined): Promise<MemoryRetrievalStatus> {
    const retrieval = this.retrieval;
    if (retrieval !== undefined) await retrieval.setEmbeddingProvider(provider);
    return this.getRetrievalStatus();
  }

  /** Full vector recompute for the current embedding provider; old spaces stay marked stale. */
  async recomputeVectors(): Promise<MemoryRetrievalStatus> {
    const retrieval = this.retrieval;
    if (retrieval !== undefined) await retrieval.recomputeVectors();
    return this.getRetrievalStatus();
  }

  getRetrievalStatus(): MemoryRetrievalStatus {
    const retrieval = this.retrieval;
    if (retrieval === undefined) {
      return {
        fts: { available: false, indexed: 0 },
        vectors: { available: false, active: null, fresh: 0, stale: 0, pending: 0 },
        graph: { available: false, edges: 0 },
      };
    }
    try {
      return retrieval.status();
    } catch {
      return {
        fts: { available: false, indexed: 0 },
        vectors: { available: false, active: null, fresh: 0, stale: 0, pending: 0 },
        graph: { available: false, edges: 0 },
      };
    }
  }

  listVectorMetadata(): readonly MemoryVectorEntry[] {
    try {
      return this.retrieval?.listVectorMetadata() ?? [];
    } catch {
      return [];
    }
  }

  /** Add an explicit typed relation between commitments or entity node ids. */
  async relate(input: MemoryRelationInput, caller: MemoryCaller): Promise<MemoryRelation> {
    const resolvedCaller = requireCaller(caller);
    if (input === null || typeof input !== 'object') {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'relation input is required');
    }
    const fromId = typeof input.fromId === 'string' ? input.fromId.trim() : '';
    const toId = typeof input.toId === 'string' ? input.toId.trim() : '';
    const relation = typeof input.relation === 'string' ? input.relation.trim() : '';
    if (fromId.length === 0 || toId.length === 0 || fromId.length > 200 || toId.length > 200) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'relation endpoints must be bounded non-empty ids');
    }
    if (!RELATION_PATTERN.test(relation)) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'relation must be a lowercase typed relation label');
    }
    const weight = input.weight === undefined ? 1 : input.weight;
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0 || weight > 10) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'relation weight must be between 0 and 10');
    }
    const ledger = this.requireLedger();
    const retrieval = this.retrieval;
    if (retrieval === undefined || !retrieval.graphAvailable) {
      throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'graph index is unavailable');
    }
    const visible = visibleScopeKeys(resolvedCaller);
    for (const endpoint of [fromId, toId]) {
      if (isEntityNodeId(endpoint)) continue;
      const row = ledger.getCommitment(endpoint);
      if (row === undefined || !visible.has(`${row.scope_type}:${row.scope_id}`)) {
        throw new MemoryError('MEMORY_NOT_FOUND', 'relation endpoint not found');
      }
    }
    return retrieval.addRelation({ fromId, relation, toId, weight }, nowIso(this.clock));
  }

  /** Explicit relations visible to this caller (commitment endpoints must be in visible scopes). */
  listRelations(caller: MemoryCaller): readonly MemoryRelation[] {
    const resolvedCaller = requireCaller(caller);
    const retrieval = this.retrieval;
    const ledger = this.ledger;
    if (retrieval === undefined || ledger === undefined) return [];
    const visible = visibleScopeKeys(resolvedCaller);
    const canSee = (id: string): boolean => {
      if (isEntityNodeId(id)) return true;
      const row = ledger.getCommitment(id);
      return row !== undefined && visible.has(`${row.scope_type}:${row.scope_id}`);
    };
    try {
      return retrieval.listRelations().filter((relation) => canSee(relation.fromId) && canSee(relation.toId));
    } catch {
      return [];
    }
  }

  /** Trusted local owner console search (Settings page): same filtered FTS5 retrieval across every scope. */
  async searchForOwnerConsole(input: MemoryOwnerSearchQuery): Promise<MemorySearchResult> {
    if (input === null || input === undefined || typeof input !== 'object') {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'query is required');
    }
    if (typeof input.query !== 'string' || input.query.trim().length === 0) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'query must be a non-empty string');
    }
    if (input.query.length > 500) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'query is too long');
    }
    if (input.kind !== undefined && !isMemoryKind(input.kind)) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'kind must be one of fact, decision, preference, constraint');
    }
    if (input.scope !== undefined && !isScopeType(input.scope)) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'scope must be one of user, project, task, session');
    }
    if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 20)) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'limit must be an integer from 1 to 20');
    }
    const graphOptions = validateGraphSearchOptions(input.relations, input.graphDepth);
    const limit = input.limit ?? this.config.searchLimit;
    const includeHistory = input.includeHistory === true;
    const ledger = this.requireLedger();
    const kinds = input.kind === undefined ? undefined : new Set<MemoryKind>([input.kind]);
    const retrieval = this.retrieval;
    if (retrieval !== undefined) {
      const outcome = await retrieval.search({
        query: input.query,
        scopeType: input.scope,
        kinds,
        includeHistory,
        now: this.clock().toISOString(),
        limit,
        relations: graphOptions.relations,
        graphDepth: graphOptions.graphDepth,
      });
      return this.buildSearchResult(ledger, outcome.hits.slice(0, limit).map(({ row }) => row), outcome.total, limit, outcome.staleIds);
    }
    const terms = queryTerms(input.query);
    const lowerQuery = input.query.trim().toLowerCase();
    const nowMs = this.clock().getTime();
    const scored: { row: CommitmentRow; score: number }[] = [];
    for (const row of ledger.listCommitments()) {
      const status = normalizeStatus(row.status);
      if (input.scope !== undefined && row.scope_type !== input.scope) continue;
      if (kinds !== undefined && !kinds.has(normalizeKind(row.kind))) continue;
      const historical = status === 'superseded' || status === 'retracted' || status === 'archived' || status === 'rejected';
      if (historical && !includeHistory) continue;
      if (!includeHistory) {
        if (row.valid_to !== null && Date.parse(row.valid_to) <= nowMs) continue;
        if (row.valid_from !== null && Date.parse(row.valid_from) > nowMs) continue;
      }
      const evidence = row.evidence_id === null ? undefined : ledger.getEvidence(row.evidence_id);
      if ((evidence?.sensitivity ?? 'normal') === 'secret') continue;
      const haystack = `${row.content}\n${row.excerpt}`.toLowerCase();
      let score = haystack.includes(lowerQuery) ? 100 : 0;
      for (const term of terms) if (haystack.includes(term)) score += 2;
      if (score <= 0) continue;
      if (status === 'active') score += 1;
      scored.push({ row, score });
    }
    scored.sort((left, right) => right.score - left.score
      || right.row.updated_at.localeCompare(left.row.updated_at)
      || left.row.id.localeCompare(right.row.id));
    return this.buildSearchResult(ledger, scored.slice(0, limit).map(({ row }) => row), scored.length, limit);
  }

  /** Typert Remote wrapper used by the native Settings page. */
  async searchMemories(query: string, kind: string, scope: string, includeHistory: boolean, limit: number): Promise<MemorySearchResult> {
    return this.searchForOwnerConsole({
      query,
      kind: typeof kind === 'string' && kind.length > 0 ? kind as MemoryKind : undefined,
      scope: typeof scope === 'string' && scope.length > 0 ? scope as MemoryScopeType : undefined,
      includeHistory: includeHistory === true,
      limit,
    });
  }

  /** Trusted local owner console listing (Settings page); model callers use scoped listForReview. */
  async listForOwnerConsole(limit = 50): Promise<readonly MemoryRecord[]> {
    const ledger = this.requireLedger();
    const bounded = Number.isInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
    return ledger.listCommitments().slice(0, bounded).map((row) => this.toRecord(ledger, row));
  }

  /** Trusted local owner console confirmation (Settings page); model callers use scoped confirm. */
  async confirmForOwnerConsole(id: string, reason = 'user_confirmed'): Promise<MemoryMutationResult> {
    if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
      return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'memory id must be a non-empty bounded string' };
    }
    const ledger = this.requireLedger();
    const row = ledger.getCommitment(id);
    if (row === undefined) return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'memory not found' };
    const allKeys = new Set(ledger.listCommitments().map((entry) => `${entry.scope_type}:${entry.scope_id}`));
    return this.applyConfirm(ledger, row, reason, allKeys);
  }

  // ---- memory skills (provider surface; promotion UI arrives in a later ticket) ----

  async upsertMemorySkill(input: MemorySkillInput): Promise<MemorySkillSummary> {
    const name = typeof input?.name === 'string' ? input.name.trim() : '';
    const description = typeof input?.description === 'string' ? input.description.trim() : '';
    const content = typeof input?.content === 'string' ? input.content.trim() : '';
    if (!SKILL_NAME.test(name) || name.length > 80) {
      throw new MemoryError('MEMORY_SKILL_INVALID', 'skill name must be kebab-case');
    }
    if (description.length === 0 || description.length > 500) {
      throw new MemoryError('MEMORY_SKILL_INVALID', 'skill description must be 1-500 characters');
    }
    if (content.length === 0 || content.length > 20_000) {
      throw new MemoryError('MEMORY_SKILL_INVALID', 'skill content must be 1-20000 characters');
    }
    if (containsSecretLikeText(content) || containsSecretLikeText(description)) {
      throw new MemoryError('MEMORY_SKILL_INVALID', 'skill must not contain credentials or secrets');
    }
    const ledger = this.requireLedger();
    const now = nowIso(this.clock);
    const existing = ledger.getSkill(name);
    ledger.upsertSkill({
      name,
      description,
      content,
      disable_model_invocation: input.disableModelInvocation === false ? 0 : 1,
      version: existing?.version ?? 1,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    });
    this.invalidateSkills?.();
    const row = ledger.getSkill(name);
    if (row === undefined) throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'skill was not persisted');
    return this.skillSummary(row);
  }

  async removeMemorySkill(name: string): Promise<boolean> {
    if (typeof name !== 'string' || !SKILL_NAME.test(name)) return false;
    const ledger = this.requireLedger();
    const removed = ledger.deleteSkill(name);
    if (removed) this.invalidateSkills?.();
    return removed;
  }

  async listMemorySkills(): Promise<readonly MemorySkillSummary[]> {
    const ledger = this.requireLedger();
    return ledger.listSkills().map((row) => this.skillSummary(row));
  }

  async getMemorySkill(name: string): Promise<MemorySkillRecord | undefined> {
    if (typeof name !== 'string' || !SKILL_NAME.test(name)) return undefined;
    const row = this.requireLedger().getSkill(name);
    if (row === undefined) return undefined;
    return { ...this.skillSummary(row), content: row.content };
  }

  private skillSummary(row: SkillRow): MemorySkillSummary {
    return {
      name: row.name,
      description: row.description,
      version: row.version,
      updatedAt: row.updated_at,
      disableModelInvocation: row.disable_model_invocation === 1,
    };
  }

  /** Background capture: persist one completed turn's candidates and evidence atomically and idempotently. */
  async ingestTurn(input: {
    readonly runKey: string;
    readonly sessionId: string;
    readonly turn: number;
    readonly taskId?: string | undefined;
    readonly cwd?: string | undefined;
    readonly projectId?: string | undefined;
    readonly candidates: readonly {
      readonly kind: MemoryKind;
      readonly content: string;
      readonly scopeType: 'user' | 'project' | 'session' | 'task';
      readonly seq: number;
      readonly messageId: string;
      readonly eventTime: number;
      readonly sourceTrust: string;
      readonly sourceKind?: string | undefined;
    }[];
  }): Promise<{ readonly evidence: number; readonly candidates: number }> {
    const ledger = this.requireLedger();
    if (ledger.getExtractionRun(input.runKey) !== undefined) return { evidence: 0, candidates: 0 };
    const now = nowIso(this.clock);
    let evidenceCount = 0;
    let candidateCount = 0;
    let skippedRun = false;
    ledger.transaction(() => {
      if (ledger.getExtractionRun(input.runKey) !== undefined) { skippedRun = true; return; }
      const caller: MemoryCaller = {
        userId: 'owner',
        sessionId: input.sessionId,
        projectId: input.projectId,
        taskId: input.taskId,
        cwd: input.cwd,
      };
      const visibleKeys = visibleScopeKeys(caller);
      for (const candidate of input.candidates) {
        const content = boundedText(candidate.content, this.config.maxExcerptChars);
        if (content.length === 0 || containsSecretLikeText(content)) continue;
        if (ledger.findEvidenceBySource(input.sessionId, candidate.seq, candidate.messageId) !== undefined) continue;
        const occurredAt = new Date(candidate.eventTime).toISOString();
        const evidenceId = `ev_${randomUUID()}`;
        const sourceRef = `session:${input.sessionId}#seq:${candidate.seq}`;
        // Automatic capture is temporary by construction: task/session only. A project/user draft is
        // never auto-promoted, even if a custom extractor asks for it.
        let scope: MemoryScope;
        if (candidate.scopeType === 'session' && typeof input.sessionId === 'string' && input.sessionId.length > 0) {
          scope = { type: 'session', id: input.sessionId };
        } else if (typeof input.taskId === 'string' && input.taskId.length > 0) {
          scope = { type: 'task', id: input.taskId };
        } else if (typeof input.sessionId === 'string' && input.sessionId.length > 0) {
          scope = { type: 'session', id: input.sessionId };
        } else {
          throw new MemoryError('MEMORY_CONTEXT_UNAVAILABLE', 'captured turn has no host-resolved temporary scope');
        }
        const conflict = this.findCrossScopeConflict(ledger, candidate.kind, content, scope, visibleKeys, 'stored_as_disputed');
        const sourceKind = candidate.sourceKind === 'assistant_final_reply'
          || candidate.sourceKind === 'tool_result'
          || candidate.sourceKind === 'file_observation'
          || candidate.sourceKind === 'user_statement'
          ? candidate.sourceKind
          : 'user_statement';
        ledger.insertEvidence({
          id: evidenceId,
          scope_type: scope.type,
          scope_id: scope.id,
          source_kind: sourceKind,
          source_session_id: input.sessionId,
          source_event_seq: candidate.seq,
          source_message_id: candidate.messageId,
          source_ref: sourceRef,
          excerpt: content,
          content_hash: hashText(content),
          occurred_at: occurredAt,
          recorded_at: now,
          source_trust: candidate.sourceTrust,
          sensitivity: 'normal',
          retention_status: 'active',
          created_at: now,
        });
        evidenceCount += 1;
        this.createCommitment({
          kind: candidate.kind,
          content,
          scope,
          evidenceId,
          sourceTrust: candidate.sourceTrust,
          status: conflict === undefined ? 'candidate' : 'disputed',
          reason: conflict === undefined ? 'auto_extracted_candidate' : 'cross_scope_conflict',
          now,
        });
        candidateCount += 1;
      }
      ledger.insertExtractionRun(input.runKey, input.sessionId, input.turn, now, evidenceCount, candidateCount);
    });
    await this.syncRetrievalAfterWrite();
    return { evidence: skippedRun ? 0 : evidenceCount, candidates: skippedRun ? 0 : candidateCount };
  }

  // ---- Typert Remote methods exposed to the Settings page ----

  async status(): Promise<MemoryStatusInfo> {
    return this.getStatus();
  }

  async listMemories(limit: number): Promise<readonly MemoryRecord[]> {
    return this.listForOwnerConsole(limit);
  }

  async confirmMemory(id: string, reason: string): Promise<MemoryMutationResult> {
    return this.confirmForOwnerConsole(id, reason);
  }

  /** Internal helper used by background extraction. */
  get currentTime(): string {
    return nowIso(this.clock);
  }

  /** Internal helper: timestamps for caller-provided events. */
  get currentClock(): () => Date {
    return this.clock;
  }

  getLedgerForLifecycle(): MemoryLedger {
    return this.requireLedger();
  }
}

// The Typert Gateway reads these versioned markers from the service prototype in source mode.
Object.defineProperty(MemoryService.prototype, REMOTE_DESCRIPTOR, {
  configurable: true,
  value: Object.freeze({
    version: 1,
    methods: Object.freeze([
      Object.freeze({ method: 'status', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'listMemories', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'confirmMemory', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'searchMemories', invocation: Object.freeze({ kind: 'direct' }) }),
    ]),
  }),
});

export function isMemoryRecordVisibleTo(record: MemoryRecord, caller: MemoryCaller): boolean {
  return visibleScopeKeys(caller).has(`${record.scope.type}:${record.scope.id}`);
}

export function isMemoryKindValue(value: unknown): value is MemoryKind {
  return isMemoryKind(value);
}

export function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export type { EvidenceRow, CommitmentRow };
