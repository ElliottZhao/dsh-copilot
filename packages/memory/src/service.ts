/** MemoryService public contract: scoped evidence/commitments, review, skills and runtime status. */
import { createHash, randomUUID } from 'node:crypto';
import {
  MEMORY_KINDS,
  MEMORY_NOTICE,
  MemoryError,
  scopeLabel,
  type MemoryCaller,
  type MemoryEvidenceRef,
  type MemoryFlags,
  type MemoryKind,
  type MemoryMutationResult,
  type MemoryRecord,
  type MemoryRevision,
  type MemoryScope,
  type MemorySearchQuery,
  type MemorySearchResult,
  type MemorySkillInput,
  type MemorySkillRecord,
  type MemorySkillSummary,
  type MemoryStatus,
  type MemoryStatusInfo,
  type MemorySubagentRun,
  type RememberInput,
  type RememberResult,
  type ResolvedMemoryConfig,
} from './contracts.ts';
import type { CommitmentRow, EvidenceRow, MemoryLedger, RevisionRow, SkillRow } from './ledger.ts';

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

/** Resolve one draft scope against the caller; never accept a scope string from model input. */
export function resolveScopeForKind(kind: MemoryKind, caller: MemoryCaller, requested?: 'user' | 'project' | 'session' | 'task'): MemoryScope {
  const want = requested ?? (kind === 'preference' || kind === 'constraint' ? 'user' : caller.projectId !== undefined ? 'project' : 'session');
  if (want === 'project' && caller.projectId !== undefined) return { type: 'project', id: caller.projectId };
  if (want === 'session' && caller.sessionId !== undefined) return { type: 'session', id: caller.sessionId };
  if (want === 'task' && caller.taskId !== undefined) return { type: 'task', id: caller.taskId };
  if (want === 'session' && caller.projectId !== undefined) return { type: 'project', id: caller.projectId };
  return { type: 'user', id: caller.userId };
}

function visibleScopeKeys(caller: MemoryCaller): Set<string> {
  const keys = new Set<string>([`user:${caller.userId}`]);
  if (caller.projectId !== undefined) keys.add(`project:${caller.projectId}`);
  if (caller.sessionId !== undefined) keys.add(`session:${caller.sessionId}`);
  if (caller.taskId !== undefined) keys.add(`task:${caller.taskId}`);
  return keys;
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
  private invalidateSkills: (() => void) | undefined;
  private bgPending = 0;
  private bgCompleted = 0;
  private bgFailed = 0;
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

  private requireLedger(): MemoryLedger {
    if (this.ledger === undefined) {
      throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'memory ledger is unavailable');
    }
    return this.ledger;
  }

  getLedger(): MemoryLedger | undefined { return this.ledger; }
  detachLedger(): void { this.ledger = undefined; this.degraded.add('ledger-unavailable'); }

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
    };
  }

  async whenIdle(): Promise<void> {
    if (this.backgroundDrain !== undefined) await this.backgroundDrain();
  }

  getSubagentRuns(): readonly MemorySubagentRun[] {
    return [...[...this.subagentRuns.values()].map((run) => ({ ...run })), ...this.subagentCompleted.map((run) => ({ ...run }))];
  }

  // ---- commitments and evidence ----

  private evidenceRef(row: EvidenceRow | undefined): MemoryEvidenceRef | undefined {
    if (row === undefined) return undefined;
    return {
      id: row.id,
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

  private toRecord(ledger: MemoryLedger, row: CommitmentRow, revisions?: readonly RevisionRow[]): MemoryRecord {
    const now = this.clock();
    const status = normalizeStatus(row.status);
    const validTo = row.valid_to;
    const expired = validTo !== null && Date.parse(validTo) <= now.getTime();
    const historical = status === 'superseded' || status === 'retracted' || status === 'archived' || status === 'rejected' || expired;
    const flags: MemoryFlags = {
      candidate: status === 'candidate',
      disputed: status === 'disputed',
      stale: false,
      expired,
      historical,
      userConfirmed: row.user_confirmed === 1,
    };
    const scope: MemoryScope = { type: normalizeScopeType(row.scope_type), id: row.scope_id };
    const evidenceRow = row.evidence_id === null ? undefined : ledger.getEvidence(row.evidence_id);
    return {
      id: row.id,
      kind: normalizeKind(row.kind),
      status,
      content: row.content,
      excerpt: row.excerpt,
      scope: { ...scope, label: scopeLabel(scope) },
      evidence: this.evidenceRef(evidenceRow),
      sourceTrust: row.source_trust,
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

  async rememberCandidate(input: RememberInput, caller: MemoryCaller): Promise<RememberResult> {
    const content = typeof input?.content === 'string' ? input.content.trim() : '';
    const kind = input?.kind;
    if (content.length === 0) {
      return { accepted: false, reason: 'content must be a non-empty string', code: 'MEMORY_INVALID_INPUT' };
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
    const scope = resolveScopeForKind(kind, caller);
    const ledger = this.requireLedger();
    const now = nowIso(this.clock);
    const evidenceId = `ev_${randomUUID()}`;
    const sourceRef = `manual:${caller.sessionId ?? caller.userId}#${evidenceId}`;
    let recordId = '';
    ledger.transaction(() => {
      ledger.insertEvidence({
        id: evidenceId,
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
        status: 'candidate',
        reason: 'remember_candidate',
        now,
      });
      recordId = row.id;
    });
    const row = ledger.getCommitment(recordId);
    if (row === undefined) throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'memory candidate was not persisted');
    return { accepted: true, record: this.toRecord(ledger, row) };
  }

  async search(query: MemorySearchQuery, caller: MemoryCaller): Promise<MemorySearchResult> {
    if (typeof query?.query !== 'string' || query.query.trim().length === 0) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'query must be a non-empty string');
    }
    if (query.query.length > 500) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'query is too long');
    }
    const ledger = this.requireLedger();
    const visible = visibleScopeKeys(caller);
    const includeHistory = query.includeHistory === true;
    const kinds = query.kinds === undefined ? undefined : new Set(query.kinds);
    const rawLimit = query.limit ?? this.config.searchLimit;
    const limit = Number.isInteger(rawLimit) ? Math.min(20, Math.max(1, rawLimit)) : this.config.searchLimit;
    const terms = queryTerms(query.query);
    const lowerQuery = query.query.trim().toLowerCase();
    const scored: { row: CommitmentRow; score: number }[] = [];
    for (const row of ledger.listCommitments()) {
      const status = normalizeStatus(row.status);
      if (!visible.has(`${row.scope_type}:${row.scope_id}`)) continue;
      if (kinds !== undefined && !kinds.has(normalizeKind(row.kind))) continue;
      const historical = status === 'superseded' || status === 'retracted' || status === 'archived' || status === 'rejected';
      if (historical && !includeHistory) continue;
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
      || left.row.updated_at.localeCompare(right.row.updated_at) * -1
      || left.row.id.localeCompare(right.row.id));
    const items = scored.slice(0, limit).map(({ row }) => this.toRecord(ledger, row));
    return {
      items,
      total: scored.length,
      truncated: scored.length > items.length,
      notice: MEMORY_NOTICE,
    };
  }

  async get(id: string, caller: MemoryCaller, options: { includeHistory?: boolean | undefined } = {}): Promise<MemoryRecord | undefined> {
    if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'memory id must be a non-empty bounded string');
    }
    const ledger = this.requireLedger();
    const row = ledger.getCommitment(id);
    if (row === undefined) return undefined;
    if (!visibleScopeKeys(caller).has(`${row.scope_type}:${row.scope_id}`)) return undefined;
    const status = normalizeStatus(row.status);
    const includeHistory = options.includeHistory === true;
    if (!includeHistory && (status === 'superseded' || status === 'retracted' || status === 'archived' || status === 'rejected')) {
      return undefined;
    }
    return this.toRecord(ledger, row, includeHistory ? ledger.listRevisions(row.id) : undefined);
  }

  async listForReview(limit = 50): Promise<readonly MemoryRecord[]> {
    const ledger = this.requireLedger();
    const bounded = Number.isInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
    return ledger.listCommitments().slice(0, bounded).map((row) => this.toRecord(ledger, row));
  }

  async confirm(id: string, reason = 'user_confirmed'): Promise<MemoryMutationResult> {
    if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
      return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'memory id must be a non-empty bounded string' };
    }
    const ledger = this.requireLedger();
    const row = ledger.getCommitment(id);
    if (row === undefined) return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'memory not found' };
    const current = normalizeStatus(row.status);
    if (current === 'active') return { ok: true, record: this.toRecord(ledger, row) };
    if (current !== 'candidate' && current !== 'disputed') {
      return { ok: false, code: 'MEMORY_INVALID_TRANSITION', reason: `cannot confirm a ${current} memory` };
    }
    const now = nowIso(this.clock);
    const safeReason = boundedText(reason, 200) || 'user_confirmed';
    ledger.transaction(() => {
      ledger.updateCommitmentStatus(id, 'active', now, true);
      ledger.insertRevision({
        commitment_id: id,
        revision: ledger.listRevisions(id).length + 1,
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
    const updated = ledger.getCommitment(id);
    if (updated === undefined) throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'memory disappeared after confirmation');
    return { ok: true, record: this.toRecord(ledger, updated) };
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
      const caller: MemoryCaller = { userId: 'owner', sessionId: input.sessionId, projectId: input.projectId, cwd: input.cwd };
      for (const candidate of input.candidates) {
        const content = boundedText(candidate.content, this.config.maxExcerptChars);
        if (content.length === 0 || containsSecretLikeText(content)) continue;
        if (ledger.findEvidenceBySource(input.sessionId, candidate.seq, candidate.messageId) !== undefined) continue;
        const occurredAt = new Date(candidate.eventTime).toISOString();
        const evidenceId = `ev_${randomUUID()}`;
        const sourceRef = `session:${input.sessionId}#seq:${candidate.seq}`;
        ledger.insertEvidence({
          id: evidenceId,
          source_kind: 'user_statement',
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
        const scope = resolveScopeForKind(candidate.kind, caller, candidate.scopeType);
        this.createCommitment({
          kind: candidate.kind,
          content,
          scope,
          evidenceId,
          sourceTrust: candidate.sourceTrust,
          status: 'candidate',
          reason: 'auto_extracted_candidate',
          now,
        });
        candidateCount += 1;
      }
      ledger.insertExtractionRun(input.runKey, input.sessionId, input.turn, now, evidenceCount, candidateCount);
    });
    return { evidence: skippedRun ? 0 : evidenceCount, candidates: skippedRun ? 0 : candidateCount };
  }

  // ---- Typert Remote methods exposed to the Settings page ----

  async status(): Promise<MemoryStatusInfo> {
    return this.getStatus();
  }

  async listMemories(limit: number): Promise<readonly MemoryRecord[]> {
    return this.listForReview(limit);
  }

  async confirmMemory(id: string, reason: string): Promise<MemoryMutationResult> {
    return this.confirm(id, reason);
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