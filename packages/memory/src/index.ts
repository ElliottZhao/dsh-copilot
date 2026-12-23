/** dsh-copilot-memory Host plugin entry: ledger, MemoryService, tools, skills and lifecycle wiring. */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import {
  resolveMemoryConfig,
  type MemoryConfig,
} from './contracts.ts';
import { safeErrorCode } from './diagnostics.ts';
import { MemoryLedger } from './ledger.ts';
import { SKILL_PROVIDER_NAME, MemoryService } from './service.ts';
import { createMemoryTools } from './tools.ts';
import { createMemorySkillProvider } from './skills.ts';
import { attachLifecycle } from './lifecycle.ts';
import { CallerScopeRuntime, resolveHostCwd } from './caller.ts';
import {
  ExternalEmbeddingRuntime,
  SILICONFLOW_CREDENTIAL_REF,
  type HostCredentialService,
} from './external-embeddings.ts';
import { ExternalRerankRuntime } from './external-rerank.ts';
import { ExternalDecisionModelRuntime } from './decision-model.ts';
import type { ExternalProviderCostSink } from './external-request.ts';
import type { HostVerificationService } from './verification-contracts.ts';

/** Optional process-local runtime dependencies supplied by deterministic evaluation/tests. */
export interface MemoryRuntimeOptions {
  readonly clock?: () => Date;
  readonly idGenerator?: (prefix?: string) => string;
}

export const name = 'dsh-copilot-memory';

export type { MemoryConfig } from './contracts.ts';
export type { SqliteBackendName } from './sqlite-backend.ts';
export {
  Config,
  DEFAULT_MEMORY_CONFIG,
  MEMORY_CAPTURE_SOURCE_KINDS,
  MEMORY_ENVELOPE_COMPLETENESS_VALUES,
  MEMORY_ENVELOPE_FORGET_BOUNDARY,
  MEMORY_ENVELOPE_SCHEMA_VERSION,
  MEMORY_ENVELOPE_SENSITIVITIES,
  MEMORY_ENVELOPE_SOURCE_KINDS,
  MEMORY_KINDS,
  MEMORY_NOTICE,
  MEMORY_STATUSES,
  DEFAULT_DECISION_CACHE_MAX_ENTRIES,
  DEFAULT_DECISION_ENDPOINT,
  DEFAULT_DECISION_MAX_CALLS_PER_TASK,
  DEFAULT_DECISION_MAX_QUESTIONS,
  DEFAULT_DECISION_MAX_RETRIES,
  DEFAULT_DECISION_MAX_STATE_CHARS,
  DEFAULT_DECISION_MAX_TOKENS_PER_TASK,
  DEFAULT_DECISION_MODEL,
  DEFAULT_DECISION_MODEL_PROVIDER,
  DEFAULT_DECISION_TIMEOUT_MS,
  SYSTEMONE_PROVIDER_NAME,
  MemoryError,
  TASK_EXPERIENCE_LABEL,
  TASK_EXPERIENCE_NOTICE,
  TASK_EXPERIENCE_STATUSES,
  resolveMemoryConfig,
} from './contracts.ts';
export type * from './contracts.ts';
export * from './record-contracts.ts';
export * from './evaluation-contracts.ts';
export * from './decision-contracts.ts';
export * from './decision-model.ts';
export * from './recall-credit-contracts.ts';
export * from './reflection-contracts.ts';
export * from './observations-pages-contracts.ts';
export * from './promotion-policy-contracts.ts';
export * from './autonomy-budget.ts';
export * from './verification-contracts.ts';
export * from './entities-conflicts-contracts.ts';
export { CONFLICT_POLICY_TABLE, evaluateConflict } from './conflict-adjudication.ts';
export { extractEntityMentions, normalizeEntityKey } from './entities-service.ts';
export * from './procedural-skills-contracts.ts';
export * from './correct-forget-contracts.ts';
export * from './world-model-contracts.ts';
export {
  CONTENT_COMPLIANCE_POLICY_VERSION, DEFAULT_CONTENT_COMPLIANCE_POLICY, V10_COMPLIANCE_GUARD_TABLES,
  V10_NUMERIC_AUDIT_TABLES, V10_DERIVED_VIEW_TABLES,
} from './compliance.ts';
export type { ContentCompliancePolicy, ComplianceViolation, PreparedComplianceWrite } from './compliance.ts';
export { COMPLIANCE_SCHEMA_TABLES, COMPLIANCE_TABLE_RETENTION_DEFAULTS, COMPLIANCE_COLUMN_DEFINITIONS } from './compliance-schema.ts';
export * from './views-control-contracts.ts';
export * from './team-acl-contracts.ts';
export * from './media-ref-contracts.ts';
export * from './ops-contracts.ts';
export { MEMORY_OPS_CLI_USAGE, runMemoryOpsCli } from './ops-cli.ts';
export { clarificationGateAllowsIrreversibleAction } from './clarification-gate-service.ts';
export {
  allocateMemoryCredit, betaQuantile, classifyRecallAttribution, computeMemoryValuePosterior, computeUseWeight,
  dirichletPosteriorSummary, effectQualificationReason, estimandInterpretation, normalizeVerification,
  qualifyRecallEffect, regularizedIncompleteBeta,
} from './recall-credit-math.ts';
export {
  DEFAULT_EPISODE_ALPHA_FAMILY,
  DEFAULT_EPSILON_FLOOR,
  DEFAULT_STALLED_COVERAGE_THRESHOLD,
  classifyProgressStep,
  clampUnit,
  computeEpsilon,
  computeInformationGain,
  computeProgressRatio,
  computeProgressState,
  criterionInterval,
  criterionSeverity,
  defaultAlphaForStep,
  normalCdf,
  normalQuantile,
  normalizeCriterionObservation,
  pairedReplicateSe,
} from './evaluation-math.ts';
export {
  computeGaeBoundary,
  computeMemQPrior,
  computeReturnToGo,
  computeShapley,
  computeTdBoundary,
  computeUtilityEvaluation,
  estimateMonteCarlo,
  evaluatePavBoundary,
  evaluateStrategyEstimator,
  returnToGoFromStepCosts,
  returnToGoFromTerminalUtility,
  shapeReturns,
} from './evaluation-strategy.ts';
export { MemoryService, SKILL_PROVIDER_NAME, visibleScopesFor } from './service.ts';
export {
  evaluateAutoActivation,
  getPredicatePolicy,
  listPredicatePolicies,
  listPredicatePolicyVersions,
} from './policy.ts';
export { CallerScopeRuntime, resolveProjectId, resolveHostCwd } from './caller.ts';
export {
  CHECKPOINT_BUSY_TIMEOUT_MS,
  CURRENT_SCHEMA_VERSION,
  DEFAULT_BUSY_TIMEOUT_MS,
  MemoryLedger,
  SCHEMA_MIGRATIONS,
  WAL_AUTOCHECKPOINT_PAGES,
} from './ledger.ts';
export { EMBEDDING_TEXT_VERSION } from './vector-index.ts';
export { MAX_GRAPH_DEPTH } from './graph-index.ts';
export {
  ExternalEmbeddingRuntime,
  DEFAULT_EMBEDDING_DIMENSION,
  DEFAULT_EMBEDDING_ENDPOINT,
  DEFAULT_EMBEDDING_MAX_RETRIES,
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_EMBEDDING_TIMEOUT_MS,
  EmbeddingRequestError,
  MAX_EMBEDDING_BATCH_SIZE,
  SILICONFLOW_CREDENTIAL_REF,
  SILICONFLOW_PROVIDER_NAME,
  SiliconFlowEmbeddingProvider,
} from './external-embeddings.ts';
export { containsSecretLikeText } from './secrets.ts';
export type { HostCredentialService, ExternalEmbeddingRuntimeDependencies } from './external-embeddings.ts';
export {
  ExternalRerankRuntime,
  DEFAULT_RERANK_ENDPOINT,
  DEFAULT_RERANK_MAX_CANDIDATES,
  DEFAULT_RERANK_MAX_DOCUMENT_CHARS,
  DEFAULT_RERANK_MAX_QUERY_CHARS,
  DEFAULT_RERANK_MAX_RETRIES,
  DEFAULT_RERANK_MODEL,
  DEFAULT_RERANK_TIMEOUT_MS,
  RerankRequestError,
  SiliconFlowRerankProvider,
  normalizeRerankEndpoint,
  normalizeRerankModel,
  rerankRequestUrl,
} from './external-rerank.ts';
export {
  ExternalInferenceMonitor,
  ExternalInferenceConcurrencyError,
  DEFAULT_DEEP_SEARCH_BUDGET_MS,
  DEFAULT_EXTERNAL_MAX_CONCURRENCY,
  DEFAULT_EMBEDDING_MAX_INPUT_CHARS,
} from './external-inference.ts';
export type { ExternalInferenceMonitorLike, ExternalInferenceAcquireOptions } from './external-inference.ts';
export {
  BackgroundLlmRuntime,
  BackgroundLlmError,
} from './background-llm.ts';
export type {
  BackgroundLlmOperation,
  BackgroundLlmCostEvent,
  BackgroundLlmRequest,
  BackgroundLlmResult,
  BackgroundLlmUsage,
  HostLlmLike,
  HostLlmStreamOptions,
} from './background-llm.ts';

function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2));
  return path;
}

/** Resolve the Harness home using the documented dsh-home-paths precedence: DSH_HOME, then ~/.dsh. */
export function resolveDshHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DSH_HOME;
  if (typeof configured === 'string' && configured.trim().length > 0) {
    return resolve(expandHome(configured.trim()));
  }
  return join(homedir(), '.dsh');
}

export function resolveLedgerFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveDshHome(env), 'data', 'dsh-copilot-memory', 'memory.sqlite');
}

/** Plugin-owned writable data directory for memory skill files (never a user/project skills root). */
export function resolveMemoryDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveDshHome(env), 'data', 'dsh-copilot-memory');
}

export function resolveSkillsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveMemoryDataDir(env), 'skills');
}

interface HostLogger {
  warn?(message: string): void;
}

interface ToolsHost {
  register(tool: ReturnType<typeof createMemoryTools>[number]): () => void;
}

interface SkillsHost {
  registerProvider(create: (control: { signal: AbortSignal; invalidate(): void }) => unknown): () => void;
}

/**
 * Apply the dsh-copilot-memory plugin. Required resources (service/ledger) always initialize;
 * optional Host services are discovered without being declared as hard injections, so a missing
 * optional service degrades features instead of failing Host startup.
 */
export async function apply(ctx: Context, config: MemoryConfig = {}, runtimeOptions: MemoryRuntimeOptions = {}): Promise<void> {
  const readConfig = () => resolveMemoryConfig(config);
  const resolved = readConfig();
  let ledger: MemoryLedger | undefined;
  let ledgerFailureCode: string | undefined;
  let ledgerFailureDiagnostic: string | undefined;
  try {
    ledger = new MemoryLedger(resolveLedgerFile(), { busyTimeoutMs: resolved.busyTimeoutMs });
  } catch (error) {
    ledger = undefined;
    ledgerFailureCode = (error as { code?: unknown }).code === 'MEMORY_MIGRATION_FAILED'
      ? 'MEMORY_MIGRATION_FAILED'
      : 'MEMORY_LEDGER_UNAVAILABLE';
    ledgerFailureDiagnostic = error instanceof Error && ledgerFailureCode === 'MEMORY_MIGRATION_FAILED'
      ? error.message
      : `memory ledger unavailable (${safeErrorCode(error, 'init-failed')})`;
    const logger = (ctx.get('logger') as HostLogger | undefined);
    logger?.warn?.(`dsh-copilot-memory: ledger unavailable (${ledgerFailureCode})`);
  }

  const service = new MemoryService(ledger, readConfig, {
    ...(ledgerFailureCode === undefined ? {} : { ledgerFailureCode }),
    ...(ledgerFailureDiagnostic === undefined ? {} : { ledgerFailureDiagnostic }),
    ...(runtimeOptions.clock === undefined ? {} : { clock: runtimeOptions.clock }),
    ...(runtimeOptions.idGenerator === undefined ? {} : { idGenerator: runtimeOptions.idGenerator }),
  });
  // Host authentication for owner-console Remote methods: owner peers (and trusted in-process host
  // calls with no Remote invocation) are allowed; every non-owner principal is rejected.
  service.setOwnerConsoleAuthority(() => {
    let invocation: { peer?: { principal?: { kind?: string } } } | undefined;
    try { invocation = (ctx as unknown as { invocation?: { peer?: { principal?: { kind?: string } } } }).invocation; } catch { return true; }
    if (invocation === undefined) return true;
    const kind = invocation.peer?.principal?.kind;
    return kind === undefined || kind === 'owner';
  });
  // Internal webhook worker seam: only host-installed authority (or an owner Remote principal) may deliver/emit/read deliveries.
  service.setWebhookWorkerAuthority(() => {
    let invocation: { peer?: { principal?: { kind?: string } } } | undefined;
    try { invocation = (ctx as unknown as { invocation?: { peer?: { principal?: { kind?: string } } } }).invocation; } catch { return true; }
    if (invocation === undefined) return true;
    const kind = invocation.peer?.principal?.kind;
    return kind === undefined || kind === 'owner';
  });
  if (ledger === undefined) {
    service.addDegraded('ledger-unavailable');
    if (ledgerFailureCode === 'MEMORY_MIGRATION_FAILED') service.addDegraded('ledger-migration-failed');
  }
  const scopeRuntime = new CallerScopeRuntime((session) => resolveHostCwd(ctx, session));

  // Dispose the ledger last, after registrations and listeners have been removed.
  ctx.effect(() => () => {
    service.detachLedger();
    try { ledger?.close(); } catch { /* handle already closed */ }
  }, 'dsh-copilot-memory: ledger');

  const lifecycle = attachLifecycle(ctx, service, resolved, {
    scopeRuntime,
    ...(runtimeOptions.idGenerator === undefined ? {} : { idGenerator: runtimeOptions.idGenerator }),
  });
  ctx.effect(() => () => lifecycle.dispose(), 'dsh-copilot-memory: lifecycle');

  // Retention is deterministic on the injected clock in MemoryService.runRetention(). The Host wires
  // a coarse, unref'd periodic sweep so configured candidate/evidence TTLs take effect on their own;
  // every timer is owned by this effect and cleared on unload/hot reload.
  ctx.effect(() => {
    let disposed = false;
    const sweep = (): void => {
      if (disposed) return;
      try {
        void service.runRetention().catch(() => { /* background maintenance is fail-open */ });
      } catch { /* background maintenance is fail-open */ }
    };
    const first = setTimeout(sweep, 60_000);
    const interval = setInterval(sweep, 6 * 60 * 60 * 1000);
    first.unref?.();
    interval.unref?.();
    return () => {
      disposed = true;
      clearTimeout(first);
      clearInterval(interval);
    };
  }, 'dsh-copilot-memory: retention sweep');

  ctx.effect(() => ctx.provide('copilotMemory', service), 'dsh-copilot-memory: service');

  const recordExternalProviderCost: ExternalProviderCostSink = (event) => {
    try {
      service.recordInferenceCost({
        purpose: event.purpose, provider: event.provider, model: event.model,
        inputTokens: event.inputTokens, outputTokens: event.outputTokens, totalTokens: event.totalTokens,
        latencyMs: event.latencyMs, outcome: event.outcome, errorCode: event.errorCode,
      });
    } catch { /* content-free cost persistence is fail-open */ }
  };

  // External embeddings: host credentials are resolved per operation by the provider; the runtime only
  // reconciles provider registration with non-sensitive volatile config and credential availability.
  const embeddingRuntime = new ExternalEmbeddingRuntime({
    service,
    getConfig: readConfig,
    getCredentials: () => ctx.get('credentials' as never) as HostCredentialService | undefined,
    monitor: service.externalInferenceMonitor,
    onCost: recordExternalProviderCost,
  });
  service.setExternalEmbeddingRuntime(embeddingRuntime);
  ctx.effect(() => () => { embeddingRuntime.dispose(); service.setExternalEmbeddingRuntime(undefined); }, 'dsh-copilot-memory: external embeddings runtime');
  // External rerank: registered only when enabled with an available credential; explicit deep
  // memory_search is the only caller and automatic recall never reaches it.
  const rerankRuntime = new ExternalRerankRuntime({
    service,
    getConfig: readConfig,
    getCredentials: () => ctx.get('credentials' as never) as HostCredentialService | undefined,
    monitor: service.externalInferenceMonitor,
    onCost: recordExternalProviderCost,
  });
  service.setExternalRerankRuntime(rerankRuntime);
  ctx.effect(() => () => { rerankRuntime.dispose(); service.setExternalRerankRuntime(undefined); }, 'dsh-copilot-memory: external rerank runtime');
  // Decision-model layer: built-in SystemOne adapter when configured/selected; custom adapters can be
  // registered through MemoryService.registerDecisionModel() and are never overwritten by the runtime.
  const decisionRuntime = new ExternalDecisionModelRuntime({
    service,
    getConfig: readConfig,
    getCredentials: () => ctx.get('credentials' as never) as HostCredentialService | undefined,
    monitor: service.externalInferenceMonitor,
  });
  ctx.effect(() => () => { decisionRuntime.dispose(); service.setDecisionModelProvider(undefined); }, 'dsh-copilot-memory: decision model runtime');
  interface EventHost {
    on(name: string, listener: (...args: never[]) => unknown): () => boolean;
  }
  const eventHost = ctx as unknown as EventHost;
  const refreshExternalProviders = (): void => {
    try { ledger?.setBusyTimeout(readConfig().busyTimeoutMs); } catch { /* config runtime failure is fail-open */ }
    void embeddingRuntime.refresh();
    void rerankRuntime.refresh();
    void decisionRuntime.refresh();
  };
  const offVolatile = eventHost.on('loader/volatile-update', () => { refreshExternalProviders(); });
  const offCredential = eventHost.on('credentials/reference-updated', ((ref: unknown) => {
    if (ref === SILICONFLOW_CREDENTIAL_REF) refreshExternalProviders();
  }) as (...args: never[]) => unknown);
  ctx.effect(() => () => {
    for (const off of [offVolatile, offCredential]) { try { off(); } catch { /* already removed */ } }
  }, 'dsh-copilot-memory: embedding config/credential events');

  // Optional Host services may activate after this plugin during profile composition, so each is
  // attached through ctx.inject: the callback runs when the service becomes available and unwinds
  // when it leaves. The plugin still activates without any of them and reports degraded status.
  interface InjectHost {
    inject(deps: readonly string[], callback: (child: Context) => void): unknown;
  }
  const injectHost = ctx as unknown as InjectHost;
  const initialTools = ctx.get('tools' as never) as ToolsHost | undefined;
  if (initialTools === undefined) service.addDegraded('missing-service:tools');
  const initialSkills = ctx.get('skills' as never) as SkillsHost | undefined;
  if (initialSkills === undefined) service.addDegraded('missing-service:skills');
  const initialCredentials = ctx.get('credentials' as never);
  if (initialCredentials === undefined) service.addDegraded('missing-service:credentials');
  const initialLlm = ctx.get('llm' as never);
  if (initialLlm === undefined) service.addDegraded('missing-service:llm');
  const initialHostVerification = ctx.get('hostVerification' as never) as HostVerificationService | undefined;
  if (initialHostVerification !== undefined) service.setHostVerificationService(initialHostVerification);
  // T16 P1 optional host seam: a content-free webhook delivery sink supplied by the host.
  const initialWebhookSink = ctx.get('memoryWebhookSink' as never) as import('./ops-contracts.ts').MemoryWebhookSink | undefined;
  if (initialWebhookSink !== undefined) service.setMemoryWebhookSink(initialWebhookSink);

  injectHost.inject(['tools'], (toolsCtx) => {
    const tools = toolsCtx.get('tools' as never) as ToolsHost | undefined;
    if (tools === undefined || typeof tools.register !== 'function') return;
    toolsCtx.effect(() => {
      const disposers: (() => void)[] = [];
      try {
        for (const tool of createMemoryTools(service, scopeRuntime)) disposers.push(tools.register(tool));
      } catch (error) {
        for (const dispose of disposers.reverse()) {
          try { dispose(); } catch { /* ignore partial cleanup failure */ }
        }
        throw error;
      }
      service.setToolsRegistered(true);
      service.removeDegraded('missing-service:tools');
      return () => {
        for (const dispose of disposers.reverse()) {
          try { dispose(); } catch { /* already gone */ }
        }
        service.setToolsRegistered(false);
        service.addDegraded('missing-service:tools');
      };
    }, 'dsh-copilot-memory: tools');
  });

  injectHost.inject(['skills'], (skillsCtx) => {
    const skills = skillsCtx.get('skills' as never) as SkillsHost | undefined;
    if (skills === undefined || typeof skills.registerProvider !== 'function') return;
    skillsCtx.effect(() => {
      let control: { invalidate(): void } | undefined;
      const dispose = skills.registerProvider((registered) => {
        control = registered;
        return createMemorySkillProvider({
          skillsDir: resolveSkillsDir(),
          onRendered: async ({ skill, lookup }) => {
            const logicalId = skill.ruleLogicalId;
            if (typeof logicalId !== 'string' || logicalId.length === 0) return;
            let versionId: string | undefined;
            try { versionId = service.resolveRuleVersionId(logicalId); } catch { versionId = undefined; }
            if (versionId === undefined) return;
            const rendered = String(skill.content ?? '');
            service.recordRecallReceipt({
              surface: 'skill', taskId: lookup.taskId ?? null, sessionId: lookup.sessionId ?? null,
              turn: typeof lookup.turn === 'number' ? lookup.turn : null, query: 'skill:' + skill.name,
              injected: [{ logicalId, versionId, recordKind: 'rule', rank: 1, score: null, tokens: Math.ceil(rendered.length / 4), region: 'skill', renderedChars: rendered.length }],
              renderedChars: rendered.length, budgetChars: null,
            });
          },
        });
      });
      service.setSkillsProvider(SKILL_PROVIDER_NAME, () => { control?.invalidate(); });
      service.removeDegraded('missing-service:skills');
      return () => {
        service.setSkillsProvider(null);
        service.addDegraded('missing-service:skills');
        dispose();
      };
    }, 'dsh-copilot-memory: skill provider');
  });

  injectHost.inject(['credentials'], (credentialsCtx) => {
    credentialsCtx.effect(() => {
      service.removeDegraded('missing-service:credentials');
      refreshExternalProviders();
      return () => { service.addDegraded('missing-service:credentials'); refreshExternalProviders(); };
    }, 'dsh-copilot-memory: optional credentials seam');
  });

  injectHost.inject(['llm'], (llmCtx) => {
    llmCtx.effect(() => {
      service.removeDegraded('missing-service:llm');
      return () => { service.addDegraded('missing-service:llm'); };
    }, 'dsh-copilot-memory: optional host LLM seam');
  });

  injectHost.inject(['memoryWebhookSink'], (webhookCtx) => {
    webhookCtx.effect(() => {
      const sink = webhookCtx.get('memoryWebhookSink' as never) as import('./ops-contracts.ts').MemoryWebhookSink | undefined;
      service.setMemoryWebhookSink(sink);
      return () => { service.setMemoryWebhookSink(undefined); };
    }, 'dsh-copilot-memory: optional memory webhook sink');
  });

  injectHost.inject(['hostVerification'], (verificationCtx) => {
    verificationCtx.effect(() => {
      const hostVerification = verificationCtx.get('hostVerification' as never) as HostVerificationService | undefined;
      service.setHostVerificationService(hostVerification);
      return () => {
        service.setHostVerificationService(undefined);
      };
    }, 'dsh-copilot-memory: optional host verification seam');
  });

  // Initial availability check uses describe() only; no secret is resolved or cached for this step.
  await embeddingRuntime.refresh();
  await rerankRuntime.refresh();
  await decisionRuntime.refresh();
}
