/**
 * Host-facing administration facade exposed as ctx.copilotMemory and the Typert remote namespace.
 * It keeps the legacy remote method names as pure translation into MemoryAdministration/MemoryModule;
 * no domain rule is implemented here. Unsupported legacy views (recall receipts, learning feed,
 * quality/control plane, deletion audit) return explicit empty/unavailable shapes or throw
 * MEMORY_UNSUPPORTED instead of fabricating domain state.
 */
import { DomainError, type CallCtx, type JsonValue, type ScopeRef } from 'dsh-copilot-contracts';
import type {
  MemoryGovernResult, MemoryModule, MemoryPolicyModule, MemoryPolicyRequest, MemoryPolicyResult,
  MemoryRecord, MemorySkillAdminRequest, MemoryTransferDocument, MemoryTransferRequest,
} from 'dsh-copilot-contracts/memory';
import { MEMORY_NOTICE, MemoryError, memoryErrorFromDomain, type ResolvedMemoryConfig } from '../contracts.ts';
import { NapiMemoryAdministration } from './memory-admin.ts';
import type { HostContextRuntime } from './host-context.ts';

const REMOTE_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function boundedText(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, Math.max(0, max - 1)) + '…';
}

/** Owner-console actor: the sole role allowed to administrate every scope in the ledger. */
export function consoleActor(runtime: HostContextRuntime): CallCtx {
  const actor = {
    principal: { id: 'owner-console', kind: 'owner-console' as const },
    scopes: [{ kind: 'user' as const, id: 'owner' }],
    isSubagent: false,
    roles: ['owner-console'],
  };
  return runtime.callCtx(actor, 'admin');
}

/** Legacy-shaped record view consumed by the existing Settings page (rendering translation only). */
function legacyRecord(record: MemoryRecord): Record<string, unknown> {
  const scopeLabel = record.scope.kind + ':' + record.scope.id;
  const primaryEvidence = record.evidenceIds[0];
  return {
    id: record.id,
    logicalId: record.id,
    versionId: record.id + '#r' + String(record.rev ?? 1),
    kind: record.kind,
    status: record.status,
    scope: { type: record.scope.kind, id: record.scope.id, label: scopeLabel },
    content: record.content,
    excerpt: record.excerpt,
    claim: record.content,
    sourceRef: primaryEvidence === undefined ? '(none)' : 'evidence:' + primaryEvidence,
    evidenceId: primaryEvidence ?? '',
    sourceTrust: record.sourceTrust,
    sensitivity: record.sensitivity,
    userConfirmed: record.flags.userConfirmed,
    recordedAt: record.recordedAt,
    assertedAt: record.assertedAt,
    updatedAt: record.updatedAt,
    validFrom: record.validFrom ?? '',
    validTo: record.validTo ?? '',
    policyVersion: record.policyVersion,
    generatorVersion: 'dsh-copilot-memory/rust-core',
    predicate: '',
    retentionStatus: 'active',
    actionable: record.actionable,
    pinned: record.pinned,
    confidence: null,
    entrenchment: null,
    salience: null,
    flags: { ...record.flags, candidate: record.flags.candidate || record.status === 'candidate' },
    contextSummary: record.excerpt,
    applicability: { conditions: [], exceptions: [], counterexamples: [] },
    evidenceTier: record.sourceTrust,
    governanceStatus: record.status,
    validity: record.flags.expired ? 'expired' : record.flags.notYetValid ? 'upcoming' : 'current',
    lastOutcome: null,
    tokenCost: Math.ceil(record.excerpt.length / 4),
    actions: record.actionable ? ['correct', 'retract', 'forget'] : [],
    authorityClass: record.sourceTrust,
    evidence: {
      id: primaryEvidence ?? '', sourceKind: 'commitment_evidence', sourceRef: primaryEvidence === undefined ? '-' : 'evidence:' + primaryEvidence,
      excerpt: record.excerpt, sourceTrust: record.sourceTrust, sensitivity: record.sensitivity,
      occurredAt: record.assertedAt, recordedAt: record.recordedAt, retentionStatus: 'active',
    },
    revisions: [],
    conflictAdjudications: [],
  };
}

function legacySkill(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const scope = isRecord(value.scope) ? value.scope : {};
  return {
    id: value.id, name: value.name, status: value.status, description: value.description,
    content: value.content, version: value.version, revision: value.revision ?? 1,
    modelInvocable: value.modelInvocable === true,
    scope: { type: scope.kind, id: scope.id, label: String(scope.kind ?? 'user') + ':' + String(scope.id ?? '') },
    source: isRecord(value.source) ? value.source : { kind: 'task_experience' },
    filePath: typeof value.filePath === 'string' ? value.filePath : '',
    audit: Array.isArray(value.audit) ? value.audit : [],
    updatedAt: value.updatedAt ?? '',
  };
}

function skillData(result: MemoryGovernResult): Record<string, unknown> {
  return isRecord(result.data) ? result.data : {};
}

/** Translate the legacy Settings scope shape ({type,id,label}) into the domain ScopeRef ({kind,id}). */
function legacyScopeRef(value: unknown): ScopeRef | undefined {
  if (!isRecord(value)) return undefined;
  const kind = typeof value.kind === 'string' ? value.kind : typeof value.type === 'string' ? value.type : undefined;
  const id = typeof value.id === 'string' && value.id.length > 0 ? value.id : undefined;
  if (kind === undefined || id === undefined) return undefined;
  if (kind !== 'user' && kind !== 'project' && kind !== 'session' && kind !== 'task' && kind !== 'team' && kind !== 'turn' && kind !== 'workspace') return undefined;
  return { kind, id };
}

export class MemoryHostService {
  readonly typertRemote: { readonly service: object; readonly serviceKey: string; readonly namespace: string };
  private readonly module: MemoryModule;
  private readonly admin: NapiMemoryAdministration;
  private readonly runtime: HostContextRuntime;
  private readonly config: ResolvedMemoryConfig;
  private readonly onOutboxDirty: () => void;

  constructor(module: MemoryModule, admin: NapiMemoryAdministration, runtime: HostContextRuntime, config: ResolvedMemoryConfig, onOutboxDirty: () => void = () => {}) {
    this.module = module;
    this.admin = admin;
    this.runtime = runtime;
    this.config = config;
    this.onOutboxDirty = onOutboxDirty;
    this.typertRemote = Object.freeze({ service: this, serviceKey: 'copilotMemory', namespace: 'copilotMemory' });
  }

  private ctx(): CallCtx {
    return consoleActor(this.runtime);
  }

  private async call<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof DomainError) throw memoryErrorFromDomain(error);
      throw error;
    }
  }

  async status(): Promise<Record<string, unknown>> {
    return this.call(async () => {
      const status = await this.admin.status(this.ctx());
      // The Rust module status is the single source of truth; every settings count now comes from
      // the real ledger/queue/indexes it owns. Only genuine runtime degradations are surfaced.
      return {
        ready: status.open, schemaVersion: status.schemaVersion, degraded: [...new Set(status.degraded)],
        counts: { total: status.recordCount, active: status.counts.active, candidate: status.counts.candidate },
        automation: { captureEnabled: this.config.captureEnabled, recallEnabled: this.config.recallEnabled },
        features: { captureEnabled: this.config.captureEnabled, recallEnabled: this.config.recallEnabled },
        storage: { ready: status.open, backend: 'rust-sqlite', busyTimeoutMs: this.config.busyTimeoutMs, writesCommitted: status.writes.committed, writesFailed: status.writes.failed },
        queues: {
          backgroundPending: status.queues.backgroundPending, backgroundActive: status.queues.backgroundActive,
          backgroundQueued: status.queues.backgroundQueued, backgroundCompleted: status.queues.backgroundCompleted,
          backgroundFailed: status.queues.backgroundFailed, taskExperiencePending: status.queues.taskExperiencePending,
          consolidationPending: status.queues.consolidationPending, embeddingsPending: status.queues.embeddingsPending,
        },
        budgets: {
          recallLimit: this.config.recallLimit, recallBudgetMs: this.config.recallBudgetMs, deepSearchBudgetMs: null,
          extractionTimeoutMs: null, extractionMaxTokens: null, searchLimit: this.config.searchLimit,
          searchCharBudget: this.config.searchCharBudget, searchTokenBudget: this.config.searchTokenBudget,
          maxExcerptChars: this.config.maxExcerptChars, externalMaxConcurrency: null, embeddingTimeoutMs: null,
          embeddingBatchSize: null, embeddingMaxRetries: null, rerankTimeoutMs: null, rerankMaxCandidates: null,
          busyTimeoutMs: this.config.busyTimeoutMs,
        },
        retrieval: {
          fts: status.retrieval.fts,
          vectors: status.retrieval.vectors,
          graph: status.retrieval.graph,
        },
        skills: {
          provider: 'dsh-copilot-memory-published',
          count: status.skills.active,
          total: status.skills.total,
          candidate: status.skills.candidate,
          active: status.skills.active,
          rejected: status.skills.rejected,
          retracted: status.skills.retracted,
        },
      };
    });
  }

  async listMemories(limit?: number): Promise<Record<string, unknown>[]> {
    return this.call(async () => {
      const result = await this.admin.query({ ...(typeof limit === 'number' ? { limit } : { limit: 100 }) }, this.ctx());
      return result.records.map(legacyRecord);
    });
  }

  async listReviewQueue(limit?: number): Promise<Record<string, unknown>[]> {
    return this.call(async () => {
      const result = await this.module.govern({ action: 'review', ...(typeof limit === 'number' ? { limit } : { limit: 100 }) }, this.ctx());
      return (result.records ?? []).map(legacyRecord);
    });
  }

  async getMemory(id: string): Promise<Record<string, unknown> | undefined> {
    return this.call(async () => {
      const result = await this.module.govern({ action: 'get', id }, this.ctx());
      if (result.record === undefined) return undefined;
      return { ...legacyRecord(result.record), revisions: Array.isArray(result.audit) ? result.audit : [] };
    });
  }

  async confirmMemory(id: string, reason: string): Promise<Record<string, unknown>> { return this.call(async () => ({ ...(await this.admin.review({ action: 'confirm', id, reason }, this.ctx())) })); }
  async rejectMemory(id: string, reason: string): Promise<Record<string, unknown>> { return this.call(async () => ({ ...(await this.admin.review({ action: 'reject', id, reason }, this.ctx())) })); }
  async retractMemory(id: string, reason: string): Promise<Record<string, unknown>> { return this.call(async () => ({ ...(await this.admin.review({ action: 'retract', id, reason }, this.ctx())) })); }
  async correctMemory(id: string, content: string, reason: string): Promise<Record<string, unknown>> { return this.call(async () => ({ ...(await this.admin.review({ action: 'correct', id, content: content ?? '', reason }, this.ctx())) })); }
  async forgetMemory(id: string, reason: string): Promise<Record<string, unknown>> { return this.call(async () => ({ ...(await this.admin.review({ action: 'forget', id, reason }, this.ctx())) })); }

  async searchMemories(query: string, kind?: string, scope?: string, includeHistory?: boolean, limit?: number): Promise<Record<string, unknown>> {
    return this.call(async () => {
      const c = this.ctx();
      const scopes = typeof scope === 'string' && scope.length > 0 ? c.actor.scopes.filter((entry) => entry.kind === scope) : undefined;
      const result = await this.module.recall({
        query,
        ...(scopes === undefined ? {} : { scopes }),
        ...(typeof kind === 'string' && kind.length > 0 ? { kinds: [kind as MemoryRecord['kind']] } : {}),
        ...(includeHistory === true ? { includeHistory: true } : {}),
        ...(typeof limit === 'number' ? { limit } : {}),
      }, c);
      return { ...result, notice: result.notice || MEMORY_NOTICE, items: result.items.map(legacyRecord) };
    });
  }

  async listTaskExperiencesForReview(limit?: number): Promise<Record<string, unknown>[]> {
    return this.call(async () => {
      const result = await this.module.govern({ action: 'search-task-experiences', query: '*', scope: 'all', ...(typeof limit === 'number' ? { limit } : {}) }, this.ctx());
      const data = isRecord(result.data) ? result.data : {};
      const items = Array.isArray(data.items) ? data.items : [];
      return items as Record<string, unknown>[];
    });
  }

  private async skillAction(input: MemorySkillAdminRequest): Promise<Record<string, unknown>> {
    const result = await this.admin.manageSkills(input, this.ctx());
    this.onOutboxDirty();
    return { ...result } as Record<string, unknown>;
  }

  async listSkillsForReview(limit?: number): Promise<Record<string, unknown>[]> {
    return this.call(async () => {
      const result = await this.module.govern({ action: 'list-skills', ...(typeof limit === 'number' ? { limit } : {}) }, this.ctx());
      const data = skillData(result);
      const skills = Array.isArray(data.skills) ? data.skills : [];
      return skills.map(legacySkill).filter((entry): entry is Record<string, unknown> => entry !== undefined);
    });
  }

  async draftSkillFromTaskExperience(taskExperienceId: string, name?: string, scopeType?: string): Promise<Record<string, unknown>> {
    return this.call(async () => this.skillAction({
      action: 'draft',
      input: {
        taskExperienceId,
        ...(typeof name === 'string' && name.length > 0 ? { name } : {}),
        ...(scopeType === 'user' || scopeType === 'project' || scopeType === 'task' ? { scope: scopeType } : {}),
      },
    }));
  }

  async confirmSkill(id: string, reason?: string, approveModelInvocation?: boolean): Promise<Record<string, unknown>> {
    return this.call(async () => this.skillAction({ action: 'confirm', idOrName: id, ...(reason === undefined ? {} : { reason }), input: { approveModelInvocation: approveModelInvocation === true } }));
  }

  async updateSkill(id: string, description?: string, content?: string, reason?: string): Promise<Record<string, unknown>> {
    return this.call(async () => this.skillAction({ action: 'update', idOrName: id, ...(reason === undefined ? {} : { reason }), input: { ...(description === undefined ? {} : { description }), ...(content === undefined ? {} : { content }) } }));
  }

  async rejectSkill(id: string, reason?: string): Promise<Record<string, unknown>> { return this.call(async () => this.skillAction({ action: 'reject', idOrName: id, ...(reason === undefined ? {} : { reason }) })); }
  async retractSkill(id: string, reason?: string): Promise<Record<string, unknown>> { return this.call(async () => this.skillAction({ action: 'retract', idOrName: id, ...(reason === undefined ? {} : { reason }) })); }
  async setSkillModelInvocable(id: string, allowed: boolean, reason?: string): Promise<Record<string, unknown>> { return this.call(async () => this.skillAction({ action: 'set-model-invocable', idOrName: id, ...(reason === undefined ? {} : { reason }), input: { allowed } })); }
  async getSkillAudit(id: string): Promise<Record<string, unknown>> { return this.call(async () => this.skillAction({ action: 'audit', idOrName: id })); }

  private async transfer(request: MemoryTransferRequest): Promise<Record<string, unknown>> {
    return this.call(async () => ({ ...(await this.module.transfer(request, this.ctx())) }));
  }

  async exportMemoriesForPage(): Promise<Record<string, unknown>> { return this.transfer({ action: 'export' }); }

  async importMemoriesForPage(json: string): Promise<Record<string, unknown>> {
    return this.call(async () => {
      let parsed: unknown;
      try { parsed = JSON.parse(json); } catch { throw new MemoryError('MEMORY_INVALID_INPUT', 'import payload must be valid JSON'); }
      if (!isRecord(parsed)) throw new MemoryError('MEMORY_INVALID_INPUT', 'import payload must be a JSON object');
      return { ...(await this.module.transfer({ action: 'import', document: parsed as unknown as MemoryTransferDocument }, this.ctx())) };
    });
  }

  async listExportCopiesForPage(): Promise<Record<string, unknown>[]> {
    return this.call(async () => {
      const result = await this.module.transfer({ action: 'list-copies' }, this.ctx());
      return (result.copies ?? []) as unknown as Record<string, unknown>[];
    });
  }

  async createExportForPage(): Promise<Record<string, unknown>> { return this.transfer({ action: 'create-export' }); }
  async createLocalBackupForPage(): Promise<Record<string, unknown>> { return this.transfer({ action: 'create-backup' }); }
  async deleteExportCopyForPage(id: string): Promise<Record<string, unknown>> { return this.transfer({ action: 'delete-copy', id }); }
  async getExportCopyForPage(id: string): Promise<Record<string, unknown>> { return this.transfer({ action: 'get-copy', id }); }

  async runRetentionForPage(): Promise<Record<string, unknown>> {
    return this.call(async () => {
      const result = await this.module.maintain({ action: 'retention' }, this.ctx());
      const retention = result.retention;
      // Rust owns the background queue retention policy; the page action only schedules it.
      const background = await this.module.maintain({ action: 'background-retention' }, this.ctx());
      return {
        ok: result.ok && background.ok,
        expiredCandidateCount: retention?.expiredCandidates ?? 0,
        expiredEvidenceCount: retention?.expiredEvidence ?? 0,
        expiredEnvelopeCount: retention?.expiredEnvelopes ?? 0,
        expiredRecordCount: retention?.expiredRecords ?? 0,
        backgroundRetention: background.background ?? null,
      };
    });
  }

  private async policy(input: MemoryPolicyRequest): Promise<MemoryPolicyResult> {
    const module = this.module as MemoryModule & Partial<MemoryPolicyModule>;
    if (typeof module.policy !== 'function') {
      throw new MemoryError('MEMORY_UNSUPPORTED', 'the memory policy role is not available on this module', { retryable: false });
    }
    return module.policy(input, this.ctx());
  }

  async listDeletionAuditForPage(limit?: number): Promise<JsonValue[]> {
    return this.call(async () => {
      const result = await this.policy({ action: 'audit-deletion', ...(typeof limit === 'number' ? { limit } : {}) });
      return (result.audit ?? []).map((entry) => {
        if (!isRecord(entry) || !isRecord(entry.scope)) return entry;
        const { kind, ...rest } = entry.scope;
        if (typeof kind !== 'string') return entry;
        return { ...entry, scope: { type: kind, ...rest } } as unknown as JsonValue;
      });
    });
  }

  async rebuildRetrievalIndexForPage(): Promise<Record<string, unknown>> {
    return this.call(async () => {
      const result = await this.module.maintain({ action: 'rebuild-index' }, this.ctx());
      const index = result.index;
      const degraded = ['ledger-integrity-not-reported-by-rust', 'graph-consistency-not-reported-by-rust', 'vector-consistency-not-reported-by-rust'];
      return {
        ok: result.ok, degraded, ledgerIntact: null,
        fts: { ok: index?.ok ?? false, expected: index?.expected ?? 0, indexed: index?.indexed ?? 0, missing: index?.missing ?? 0, repaired: index?.repaired ?? false },
        graph: { ok: null, edges: null, supported: false },
        vectors: { ok: null, skipped: null, indexed: null, supported: false },
      };
    });
  }

  async verifyRetrievalConsistencyForPage(): Promise<Record<string, unknown>> {
    return this.call(async () => {
      const result = await this.module.maintain({ action: 'verify-index' }, this.ctx());
      const index = result.index;
      const degraded = ['ledger-integrity-not-reported-by-rust', 'graph-consistency-not-reported-by-rust', 'vector-consistency-not-reported-by-rust'];
      return {
        ok: result.ok, degraded, ledgerIntact: null, issues: result.ok ? [] : ['fts-index-inconsistent'],
        fts: { ok: index?.ok ?? false, expected: index?.expected ?? 0, indexed: index?.indexed ?? 0, missing: index?.missing ?? 0 },
        vectors: { supported: false, fresh: null, pending: null, hashMismatches: null, orphanEntries: null, rowMismatch: null },
        graph: { supported: false, expectedEdges: null, indexedEdges: null, missingEdges: null, extraEdges: null },
      };
    });
  }

  // --- Legacy read-only views whose domain tables were not ported to Rust. ---
  async getLearningFeed(): Promise<Record<string, unknown>> {
    throw new MemoryError('MEMORY_UNSUPPORTED', 'the learning feed was not migrated to the Rust memory core', { retryable: false });
  }
  async getMemoryDetail(ref: string): Promise<Record<string, unknown> | undefined> {
    const record = await this.getMemory(ref);
    return record;
  }
  async getRecallReceipt(_id: string): Promise<Record<string, unknown> | undefined> {
    throw new MemoryError('MEMORY_UNSUPPORTED', 'recall receipts were not migrated to the Rust memory core', { retryable: false });
  }
  async listRecallReceipts(_filter?: Record<string, unknown>): Promise<Record<string, unknown>[]> {
    throw new MemoryError('MEMORY_UNSUPPORTED', 'recall receipts were not migrated to the Rust memory core', { retryable: false });
  }
  async getQualityOpsForPage(): Promise<Record<string, unknown>> {
    return this.call(async () => {
      const result = await this.policy({ action: 'quality-ops' });
      if (result.quality === undefined) throw new MemoryError('MEMORY_INTERNAL', 'memory core returned no quality report', { retryable: false });
      // pendingApprovals is a fixed legacy page literal; the Rust ledger has no pending-approval store.
      return { ...result.quality, pendingApprovals: 0, pendingApprovalItems: [] };
    });
  }

  async getMemoryControlStateForPage(): Promise<Record<string, unknown>> {
    return this.call(async () => {
      const result = await this.policy({ action: 'control-state' });
      if (result.state === undefined) throw new MemoryError('MEMORY_INTERNAL', 'memory core returned no control state', { retryable: false });
      return { ...result.state, neverAskConfigRef: 'memory-config.neverAsk' };
    });
  }

  async listMemoryControlAuditForPage(limit?: number): Promise<Record<string, unknown>[]> {
    return this.call(async () => {
      const result = await this.policy({ action: 'control-audit', ...(typeof limit === 'number' ? { limit } : {}) });
      return (result.audit ?? []) as unknown as Record<string, unknown>[];
    });
  }

  /** Thin translation of the legacy Settings control inputs into Rust policy/administration use cases. */
  async applyMemoryControlForPage(input?: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.call(async () => {
      const raw = isRecord(input) ? input : {};
      const action = typeof raw.action === 'string' ? raw.action.trim().toLowerCase() : '';
      const scope = legacyScopeRef(raw.scope);
      const ttl = typeof raw.ttlMs === 'number' && Number.isFinite(raw.ttlMs) ? raw.ttlMs : typeof raw.ttl === 'number' && Number.isFinite(raw.ttl) ? raw.ttl : undefined;
      const reason = typeof raw.reason === 'string' && raw.reason.trim().length > 0 ? raw.reason.trim() : 'control plane ' + (action || 'action');
      if (raw.neverAsk !== undefined || action === 'never_ask' || action === 'neverask') {
        if (typeof raw.neverAsk !== 'boolean') throw new MemoryError('MEMORY_INVALID_INPUT', 'neverAsk must be a boolean');
        const result = await this.policy({ action: 'control-apply', kind: 'never_ask', paused: raw.neverAsk, ...(ttl === undefined ? {} : { ttlMs: ttl }) });
        return { ok: true, action: 'never_ask', changed: result.changed === true, state: result.state, audit: result.audit?.[0] };
      }
      const directive = raw.pause !== undefined ? { value: raw.pause, impliedPause: true } : raw.resume !== undefined ? { value: raw.resume, impliedPause: false } : undefined;
      if (action === 'pause' || action === 'resume' || (action === '' && directive !== undefined)) {
        const value = action === 'pause' ? (raw.pause !== undefined ? raw.pause : raw.resume) : action === 'resume' ? (raw.resume !== undefined ? raw.resume : raw.pause) : directive!.value;
        let kind: string;
        let paused: boolean;
        if (typeof value === 'boolean') {
          kind = 'all';
          paused = value;
        } else if (typeof value === 'string' && value.trim().length > 0) {
          kind = value.trim();
          paused = action === 'resume' ? false : action === 'pause' ? true : directive!.impliedPause;
        } else if (value === undefined) {
          kind = 'all';
          paused = action !== 'resume';
        } else {
          throw new MemoryError('MEMORY_INVALID_INPUT', 'pause/resume must be a pause kind, boolean or omitted');
        }
        const result = await this.policy({ action: 'control-apply', kind, paused, ...(scope === undefined ? {} : { scope }), ...(ttl === undefined ? {} : { ttlMs: ttl }) });
        return { ok: true, action: paused ? 'pause' : 'resume', changed: result.changed === true, state: result.state, audit: result.audit?.[0] };
      }
      const ref = typeof raw.ref === 'string' ? raw.ref : typeof raw.id === 'string' ? raw.id : typeof raw.logicalId === 'string' ? raw.logicalId : '';
      if (action === 'export') {
        const result = await this.module.transfer({ action: 'export' }, this.ctx());
        return { ...result, action: 'export' };
      }
      if (action === 'delete' || action === 'forget') {
        if (ref.length === 0) throw new MemoryError('MEMORY_INVALID_INPUT', 'a memory reference is required for delete');
        const result = await this.admin.review({ action: 'forget', id: ref, reason }, this.ctx());
        return { ...result, action: 'delete' };
      }
      if (action === 'retract') {
        if (ref.length === 0) throw new MemoryError('MEMORY_INVALID_INPUT', 'a memory reference is required for retract');
        const result = await this.admin.review({ action: 'retract', id: ref, reason }, this.ctx());
        return { ...result, action: 'retract' };
      }
      if (action === 'correct') {
        if (ref.length === 0) throw new MemoryError('MEMORY_INVALID_INPUT', 'a memory reference is required for correct');
        const content = typeof raw.content === 'string' ? raw.content : typeof raw.claim === 'string' ? raw.claim : undefined;
        if (content === undefined) throw new MemoryError('MEMORY_INVALID_INPUT', 'correct requires content');
        const result = await this.admin.review({ action: 'correct', id: ref, content, reason }, this.ctx());
        return { ...result, action: 'correct' };
      }
      if (action === 'rollback') {
        if (ref.length === 0) throw new MemoryError('MEMORY_INVALID_INPUT', 'a memory reference is required for rollback');
        const version = typeof raw.version === 'number' && Number.isInteger(raw.version) ? raw.version : undefined;
        const versionId = typeof raw.versionId === 'string' && raw.versionId.length > 0 ? raw.versionId : undefined;
        const result = await this.module.govern({
          action: 'rollback', id: ref, reason,
          ...(version === undefined ? {} : { version }),
          ...(versionId === undefined ? {} : { versionId }),
        }, this.ctx());
        return { ...result, action: 'rollback' };
      }
      throw new MemoryError('MEMORY_INVALID_INPUT', action.length === 0 ? 'an action, pause, resume or neverAsk value is required' : 'unsupported control action');
    });
  }
}

(function installRemoteDescriptor(): void {
  const remote = (method: string) => Object.freeze({ method, invocation: Object.freeze({ kind: 'direct' }) });
  Object.defineProperty(MemoryHostService.prototype, REMOTE_DESCRIPTOR, {
    configurable: true,
    value: Object.freeze({
      version: 1,
      methods: Object.freeze([
        'status', 'listMemories', 'listReviewQueue', 'getMemory', 'confirmMemory', 'rejectMemory',
        'correctMemory', 'retractMemory', 'searchMemories', 'listTaskExperiencesForReview',
        'listSkillsForReview', 'draftSkillFromTaskExperience', 'confirmSkill', 'updateSkill',
        'rejectSkill', 'retractSkill', 'setSkillModelInvocable', 'getSkillAudit', 'forgetMemory',
        'exportMemoriesForPage', 'importMemoriesForPage', 'listExportCopiesForPage',
        'createExportForPage', 'createLocalBackupForPage', 'deleteExportCopyForPage',
        'getExportCopyForPage', 'runRetentionForPage', 'listDeletionAuditForPage',
        'rebuildRetrievalIndexForPage', 'verifyRetrievalConsistencyForPage', 'getLearningFeed',
        'getMemoryDetail', 'getRecallReceipt', 'listRecallReceipts', 'getQualityOpsForPage',
        'getMemoryControlStateForPage', 'listMemoryControlAuditForPage', 'applyMemoryControlForPage',
      ].map(remote)),
    }),
  });
})();
