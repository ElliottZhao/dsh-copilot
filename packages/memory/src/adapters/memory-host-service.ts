/**
 * Host-facing administration facade exposed as ctx.copilotMemory and the Typert remote namespace.
 * It keeps the legacy remote method names as pure translation into MemoryAdministration/MemoryModule;
 * no domain rule is implemented here. Unsupported legacy views (recall receipts, learning feed,
 * quality/control plane, deletion audit) return explicit empty/unavailable shapes or throw
 * MEMORY_UNSUPPORTED instead of fabricating domain state.
 */
import { DomainError, type CallCtx, type JsonValue } from 'dsh-copilot-contracts';
import type {
  MemoryGovernResult, MemoryModule, MemoryRecord, MemorySkillAdminRequest, MemoryTransferDocument,
  MemoryTransferRequest,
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
      // Only the real Rust module status is projected. Everything the Rust report does not expose is
      // explicitly unavailable (null + degraded reasons), never a zero that reads like a healthy count.
      const unavailable = [
        'settings-counts-not-reported-by-rust', 'write-counters-not-reported-by-rust',
        'queue-depth-not-reported-by-rust', 'retrieval-index-stats-not-reported-by-rust',
        'skill-provider-count-not-reported-by-rust',
      ];
      return {
        ready: status.open, schemaVersion: status.schemaVersion, degraded: [...new Set([...status.degraded, ...unavailable])],
        counts: { total: status.recordCount, active: null, candidate: null },
        automation: { captureEnabled: this.config.captureEnabled, recallEnabled: this.config.recallEnabled },
        features: { captureEnabled: this.config.captureEnabled, recallEnabled: this.config.recallEnabled },
        storage: { ready: status.open, backend: 'rust-sqlite', busyTimeoutMs: this.config.busyTimeoutMs, writesCommitted: null, writesFailed: null },
        queues: { backgroundPending: null, backgroundActive: null, backgroundQueued: null, backgroundCompleted: null, backgroundFailed: null, taskExperiencePending: null, consolidationPending: null, embeddingsPending: null },
        budgets: {
          recallLimit: this.config.recallLimit, recallBudgetMs: this.config.recallBudgetMs, deepSearchBudgetMs: null,
          extractionTimeoutMs: null, extractionMaxTokens: null, searchLimit: this.config.searchLimit,
          searchCharBudget: this.config.searchCharBudget, searchTokenBudget: this.config.searchTokenBudget,
          maxExcerptChars: this.config.maxExcerptChars, externalMaxConcurrency: null, embeddingTimeoutMs: null,
          embeddingBatchSize: null, embeddingMaxRetries: null, rerankTimeoutMs: null, rerankMaxCandidates: null,
          busyTimeoutMs: this.config.busyTimeoutMs,
        },
        retrieval: null,
        skills: null,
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
      return {
        ok: result.ok,
        expiredCandidateCount: retention?.expiredCandidates ?? 0,
        expiredEvidenceCount: retention?.expiredEvidence ?? 0,
        expiredEnvelopeCount: retention?.expiredEnvelopes ?? 0,
        expiredRecordCount: retention?.expiredRecords ?? 0,
      };
    });
  }

  async listDeletionAuditForPage(_limit?: number): Promise<JsonValue[]> {
    throw new MemoryError('MEMORY_UNSUPPORTED', 'deletion audit was not migrated to the Rust memory core', { retryable: false });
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
  async getQualityOpsForPage(): Promise<Record<string, unknown>> { return { candidateCount: null, totalCount: null, degraded: ['quality-ops-not-migrated'] }; }
  async getMemoryControlStateForPage(): Promise<Record<string, unknown>> { return { neverAsk: null, paused: null, pausedKinds: null, degraded: ['control-plane-not-migrated'] }; }
  async listMemoryControlAuditForPage(_limit?: number): Promise<Record<string, unknown>[]> {
    throw new MemoryError('MEMORY_UNSUPPORTED', 'the memory control audit was not migrated to the Rust memory core', { retryable: false });
  }
  async applyMemoryControlForPage(_input?: Record<string, unknown>): Promise<Record<string, unknown>> {
    throw new MemoryError('MEMORY_UNSUPPORTED', 'the memory control plane is not implemented in the Rust memory core', { retryable: false });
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
