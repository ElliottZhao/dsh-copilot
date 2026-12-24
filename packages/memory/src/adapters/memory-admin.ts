/**
 * MemoryAdministration role over the napi-rs MemoryCore. This adapter only translates admin DTOs
 * into MemoryModule/govern use cases and re-shapes results; all rules stay in Rust.
 */
import { DomainError, type CallCtx, type JsonValue } from 'dsh-copilot-contracts';
import type {
  MemoryAdminQueryRequest, MemoryAdminQueryResult, MemoryAdminReviewRequest, MemoryAuditAdminRequest,
  MemoryAuditAdminResult, MemoryControlAdminRequest, MemoryControlAdminResult, MemoryControlState,
  MemoryControlStateView, MemoryGovernResult, MemoryModule, MemoryModuleStatus, MemoryPolicyModule,
  MemoryPolicyRequest, MemoryPolicyResult, MemorySkillAdminRequest, MemorySkillAdminResult, MemorySkillSummary,
} from 'dsh-copilot-contracts/memory';

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function unsupported(message: string): never {
  throw new DomainError('UNSUPPORTED', message, { retryable: false });
}

function skillData(result: MemoryGovernResult): Readonly<Record<string, unknown>> {
  return isRecord(result.data) ? result.data : {};
}

function asSkill(value: unknown): MemorySkillSummary | undefined {
  if (!isRecord(value)) return undefined;
  const scope = value.scope;
  if (typeof value.id !== 'string' || typeof value.name !== 'string' || typeof value.status !== 'string'
    || !isRecord(scope) || typeof scope.kind !== 'string' || typeof scope.id !== 'string'
    || typeof value.version !== 'number' || typeof value.updatedAt !== 'string') return undefined;
  return {
    id: value.id,
    name: value.name,
    status: value.status,
    scope: scope as unknown as MemorySkillSummary['scope'],
    version: value.version,
    modelInvocable: value.modelInvocable === true,
    updatedAt: value.updatedAt,
    ...(typeof value.trustTier === 'string' ? { trustTier: value.trustTier } : {}),
  };
}

function jsonArgs(input: JsonValue | undefined): Readonly<Record<string, unknown>> {
  return isRecord(input) ? input : {};
}

export class NapiMemoryAdministration {
  private readonly module: MemoryModule;

  constructor(module: MemoryModule) {
    this.module = module;
  }

  async status(ctx: CallCtx): Promise<MemoryModuleStatus> {
    const result = await this.module.maintain({ action: 'status' }, ctx);
    if (result.status === undefined) throw new DomainError('INTERNAL', 'memory core returned no status', { retryable: false });
    return result.status;
  }

  async query(input: MemoryAdminQueryRequest, ctx: CallCtx): Promise<MemoryAdminQueryResult> {
    const limit = input.limit === undefined ? undefined : Math.max(1, Math.min(100, Math.floor(input.limit)));
    const query = typeof input.query === 'string' ? input.query.trim() : '';
    if (query.length > 0) {
      const result = await this.module.recall({
        query,
        ...(input.scopes === undefined ? {} : { scopes: input.scopes }),
        ...(limit === undefined ? {} : { limit }),
        ...(input.includeHistory === true ? { includeHistory: true } : {}),
        ...(input.includeHistory === true ? { statuses: ['candidate', 'active', 'disputed', 'superseded', 'retracted', 'archived', 'rejected'] as const } : {}),
      }, ctx);
      return { records: result.items, total: result.total };
    }
    const result = await this.module.govern({
      action: 'review',
      ...(input.scopes === undefined ? {} : { scopes: input.scopes }),
      ...(limit === undefined ? {} : { limit }),
    }, ctx);
    const records = result.records ?? [];
    return { records, total: records.length };
  }

  async review(input: MemoryAdminReviewRequest, ctx: CallCtx): Promise<MemoryGovernResult> {
    switch (input.action) {
      case 'confirm':
        return this.module.govern({ action: 'confirm', id: input.id, reason: input.reason }, ctx);
      case 'reject':
        return this.module.govern({ action: 'reject', id: input.id, reason: input.reason }, ctx);
      case 'retract':
        return this.module.govern({ action: 'retract', id: input.id, reason: input.reason }, ctx);
      case 'correct':
        if (typeof input.content !== 'string') {
          throw new DomainError('MEMORY_INVALID_INPUT', 'correct requires content', { retryable: false });
        }
        return this.module.govern({ action: 'correct', id: input.id, content: input.content, reason: input.reason }, ctx);
      case 'forget':
        return this.module.govern({ action: 'forget', id: input.id, reason: input.reason, target: 'commitment' }, ctx);
      default:
        return unsupported('unsupported admin review action');
    }
  }

  async manageSkills(input: MemorySkillAdminRequest, ctx: CallCtx): Promise<MemorySkillAdminResult> {
    const args = jsonArgs(input.input);
    switch (input.action) {
      case 'list': {
        const result = await this.module.govern({
          action: 'list-skills',
          ...(typeof args.query === 'string' ? { query: args.query } : {}),
          ...(typeof args.status === 'string' ? { status: args.status } : {}),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        }, ctx);
        const data = skillData(result);
        const list = Array.isArray(data.skills) ? data.skills.map(asSkill).filter((entry): entry is MemorySkillSummary => entry !== undefined) : [];
        return { ok: true, skills: list };
      }
      case 'get': {
        const id = input.idOrName ?? '';
        if (id.length === 0) throw new DomainError('MEMORY_SKILL_INVALID', 'get requires a skill id or name', { retryable: false });
        const result = await this.module.govern({ action: 'get-skill', idOrName: id }, ctx);
        const skill = asSkill(skillData(result).skill);
        return { ok: true, ...(skill === undefined ? {} : { skill }) };
      }
      case 'draft': {
        const taskExperienceId = args.taskExperienceId;
        if (typeof taskExperienceId !== 'string' || taskExperienceId.length === 0) {
          throw new DomainError('MEMORY_SKILL_INVALID', 'draft requires taskExperienceId', { retryable: false });
        }
        const result = await this.module.govern({
          action: 'draft-skill',
          taskExperienceId,
          ...(typeof args.name === 'string' ? { name: args.name } : {}),
          ...(typeof args.description === 'string' ? { description: args.description } : {}),
          ...(typeof args.content === 'string' ? { content: args.content } : {}),
          ...(args.scope === 'user' || args.scope === 'project' || args.scope === 'task' ? { scope: args.scope } : {}),
        }, ctx);
        const skill = asSkill(skillData(result).skill);
        return { ok: true, ...(skill === undefined ? {} : { skill }) };
      }
      case 'confirm': {
        const id = requiredId(input);
        const result = await this.module.govern({
          action: 'confirm-skill', id,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          ...(typeof args.approveModelInvocation === 'boolean' ? { approveModelInvocation: args.approveModelInvocation } : {}),
          ...(typeof args.expectedRev === 'number' ? { expectedRev: args.expectedRev } : {}),
        }, ctx);
        const skill = asSkill(skillData(result).skill);
        return { ok: true, ...(skill === undefined ? {} : { skill }) };
      }
      case 'update': {
        const id = requiredId(input);
        const result = await this.module.govern({
          action: 'update-skill', id,
          ...(typeof args.description === 'string' ? { description: args.description } : {}),
          ...(typeof args.content === 'string' ? { content: args.content } : {}),
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          ...(typeof args.expectedRev === 'number' ? { expectedRev: args.expectedRev } : {}),
        }, ctx);
        const skill = asSkill(skillData(result).skill);
        return { ok: true, ...(skill === undefined ? {} : { skill }) };
      }
      case 'reject': case 'retract': case 'revoke': {
        const id = requiredId(input);
        const action = input.action === 'reject' ? 'reject-skill' : input.action === 'retract' ? 'retract-skill' : 'revoke-skill';
        const result = await this.module.govern({
          action, id,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          ...(typeof args.expectedRev === 'number' ? { expectedRev: args.expectedRev } : {}),
        }, ctx);
        const skill = asSkill(skillData(result).skill);
        return { ok: true, ...(skill === undefined ? {} : { skill }) };
      }
      case 'set-model-invocable': {
        const id = requiredId(input);
        if (typeof args.allowed !== 'boolean') throw new DomainError('MEMORY_INVALID_INPUT', 'allowed must be a boolean', { retryable: false });
        const result = await this.module.govern({
          action: 'set-skill-model-invocable', id, allowed: args.allowed,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          ...(typeof args.expectedRev === 'number' ? { expectedRev: args.expectedRev } : {}),
        }, ctx);
        const skill = asSkill(skillData(result).skill);
        return { ok: true, ...(skill === undefined ? {} : { skill }) };
      }
      case 'rollback': {
        const id = requiredId(input);
        if (typeof args.version !== 'number') throw new DomainError('MEMORY_INVALID_INPUT', 'rollback requires a numeric version', { retryable: false });
        const result = await this.module.govern({
          action: 'rollback-skill', id, version: args.version,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          ...(typeof args.expectedRev === 'number' ? { expectedRev: args.expectedRev } : {}),
        }, ctx);
        const skill = asSkill(skillData(result).skill);
        return { ok: true, ...(skill === undefined ? {} : { skill }) };
      }
      case 'audit': {
        const id = requiredId(input);
        const result = await this.module.govern({ action: 'get-skill', idOrName: id }, ctx);
        const data = skillData(result);
        const audit = Array.isArray(data.audit) ? data.audit : Array.isArray(result.audit) ? result.audit : [];
        return { ok: true, audit };
      }
      case 'forget':
        return unsupported('forgetting a memory skill is not implemented in the Rust core');
      default:
        return unsupported('unsupported memory skill admin action');
    }
  }

  private async policy(input: MemoryPolicyRequest, ctx: CallCtx): Promise<MemoryPolicyResult> {
    const module = this.module as MemoryModule & Partial<MemoryPolicyModule>;
    if (typeof module.policy !== 'function') {
      throw new DomainError('UNSUPPORTED', 'the memory policy role is not available on this module', { retryable: false });
    }
    return module.policy(input, ctx);
  }

  async manageControl(input: MemoryControlAdminRequest, ctx: CallCtx): Promise<MemoryControlAdminResult> {
    const scope = input.scope;
    const narrow = (view: MemoryControlStateView | undefined): MemoryControlState | undefined => {
      if (view === undefined) return undefined;
      const updatedAt = view.pauseItems.map((item) => item.updatedAt).filter((value): value is string => typeof value === 'string').sort().at(-1);
      return { pausedKinds: view.pausedKinds, ...(updatedAt === undefined ? {} : { updatedAt }), ...(scope === undefined ? {} : { scope }) };
    };
    switch (input.action) {
      case 'get': {
        const result = await this.policy({ action: 'control-state', ...(scope === undefined ? {} : { scope }) }, ctx);
        const state = narrow(result.state);
        return { ...(state === undefined ? {} : { state }) };
      }
      case 'apply': {
        if (typeof input.kind !== 'string' || input.kind.trim().length === 0) {
          throw new DomainError('MEMORY_INVALID_INPUT', 'kind is required to apply a memory control', { retryable: false });
        }
        if (typeof input.paused !== 'boolean') {
          throw new DomainError('MEMORY_INVALID_INPUT', 'paused must be a boolean', { retryable: false });
        }
        const result = await this.policy({ action: 'control-apply', kind: input.kind, paused: input.paused, ...(scope === undefined ? {} : { scope }) }, ctx);
        const state = narrow(result.state);
        return {
          ...(state === undefined ? {} : { state }),
          ...(result.changed === undefined ? {} : { changed: result.changed }),
          ...(result.audit === undefined ? {} : { audit: result.audit }),
        };
      }
      case 'audit': {
        const result = await this.policy({ action: 'control-audit' }, ctx);
        return { ...(result.audit === undefined ? {} : { audit: result.audit }) };
      }
      default:
        return unsupported('unsupported memory control action');
    }
  }

  async inspectAudit(input: MemoryAuditAdminRequest, ctx: CallCtx): Promise<MemoryAuditAdminResult> {
    const limit = input.limit === undefined ? 100 : Math.max(1, Math.min(500, Math.floor(input.limit)));
    if (input.kind === 'revision') {
      if (input.targetId === undefined) throw new DomainError('MEMORY_INVALID_INPUT', 'revision audit requires targetId', { retryable: false });
      const result = await this.module.govern({ action: 'get', id: input.targetId }, ctx);
      return { entries: (result.audit ?? []).slice(0, limit) };
    }
    if (input.kind === 'skill') {
      if (input.targetId === undefined) throw new DomainError('MEMORY_INVALID_INPUT', 'skill audit requires targetId', { retryable: false });
      const result = await this.module.govern({ action: 'get-skill', idOrName: input.targetId }, ctx);
      const audit = Array.isArray(skillData(result).audit) ? skillData(result).audit as readonly JsonValue[] : [];
      return { entries: audit.slice(0, limit) };
    }
    if (input.kind === 'deletion') {
      const result = await this.policy({ action: 'audit-deletion', limit }, ctx);
      return { entries: (result.audit ?? []).slice(0, limit) };
    }
    if (input.kind === 'policy') {
      const result = await this.policy({ action: 'audit-policy', limit }, ctx);
      return { entries: (result.audit ?? []).slice(0, limit) };
    }
    if (input.kind === 'control') {
      const result = await this.policy({ action: 'control-audit', limit }, ctx);
      return { entries: (result.audit ?? []).slice(0, limit) };
    }
    return unsupported('unsupported memory audit kind');
  }
}

function requiredId(input: MemorySkillAdminRequest): string {
  const id = input.idOrName ?? '';
  if (id.length === 0) throw new DomainError('MEMORY_SKILL_INVALID', 'skill id or name is required', { retryable: false });
  return id;
}
