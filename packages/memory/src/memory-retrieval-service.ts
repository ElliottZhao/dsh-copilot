

import {
  MEMORY_NOTICE,
  MEMORY_SENSITIVITIES,
  isHistoricalStatus,
  MemoryError,
  scopeLabel,
  type MemoryCaller,
  type MemoryEmbeddingProvider,
  type MemoryKind,
  type MemoryOwnerSearchQuery,
  type MemoryRecord,
  type MemoryReviewQuery,
  type MemoryRelation,
  type MemoryRelationInput,
  type MemoryRetrievalStatus,
  type MemorySensitivity,
  type MemoryScopeFilter,
  type MemoryScopeType,
  type MemorySearchQuery,
  type MemorySearchResult,
  type MemoryExternalRerankStatus,
  type MemoryRerankCandidate,
  type MemoryRerankProvider,
  type MemoryExternalEmbeddingStatus,
  type MemoryVectorEntry,
  type RetrievalConsistencyReport,
  type RetrievalRebuildReport,
} from './contracts.ts';

import type {
  CommitmentRow,
  MemoryLedger,
} from './ledger.ts';

import { SILICONFLOW_CREDENTIAL_REF } from './external-embeddings.ts';

import { estimateTokens, type RetrievalHit } from './retrieval.ts';

import { RELATION_PATTERN, isEntityNodeId } from './graph-index.ts';
import { containsSecretLikeText } from './secrets.ts';
import { boundedText } from './safety.ts';
import {
  isScopeType,
  requireCaller,
  resolveScopeFilter,
  scopeKeyOfRow,
  visibleScopeKeys,
} from './scope.ts';

import {
  isMemoryKind,
  isMemoryStatus,
  normalizeKind,
  normalizeStatus,
  nowIso,
  queryTerms,
  validateGraphSearchOptions,
} from './service-utils.ts';
import { createDeadlineSignal, raceWithDeadline } from './deadline.ts';
import type { MemoryServiceHost } from './memory-service-host.ts';
import { toRecord } from './commitment-records.ts';
import { entityIdsForMemory, entityIdsMatchingNames } from './entities-service.ts';
import { TEMPORAL_INTENTS } from './entities-conflicts-contracts.ts';

/** Extracted collaborator; behavior moved verbatim from MemoryService. */

export function buildSearchResult(host: MemoryServiceHost,
  ledger: MemoryLedger,
  ordered: readonly CommitmentRow[],
  total: number,
  limit: number,
  staleIds?: ReadonlySet<string>,
  extras?: { readonly reranked?: boolean | undefined; readonly degraded?: readonly string[] | undefined },
): MemorySearchResult {
  const maxChars = host.config.searchCharBudget;
  const maxTokens = host.config.searchTokenBudget;
  let usedChars = 0;
  let usedTokens = 0;
  const items: MemoryRecord[] = [];
  let budgetTruncated = false;
  for (const row of ordered) {
    if (items.length >= limit) break;
    const record = toRecord(host, ledger, row, undefined, staleIds?.has(row.id) === true);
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
    ...(extras?.reranked === undefined ? {} : { reranked: extras.reranked }),
    ...(extras?.degraded === undefined ? {} : { degraded: extras.degraded }),
  };
}

export async function rerankForDeepSearch(host: MemoryServiceHost, input: {
  readonly query: string;
  readonly hits: readonly RetrievalHit[];
  readonly limit: number;
  readonly scopeKeys: ReadonlySet<string>;
  readonly signal: AbortSignal;
  readonly deadlineAt: number | undefined;
  readonly provider: MemoryRerankProvider | undefined;
}): Promise<{ readonly hits: readonly RetrievalHit[]; readonly reranked: boolean; readonly degraded: readonly string[] }> {
  const original = input.hits;
  const provider = input.provider;
  const config = host.config;
  if (provider === undefined) {
    const code = !config.rerankEnabled ? 'rerank-disabled' : !config.externalInference ? 'external-inference-off' : 'rerank-unavailable';
    host.recordExternalInference({ kind: 'rerank', outcome: 'skipped', code });
    return { hits: original, reranked: false, degraded: [code] };
  }
  let allowed = true;
  if (provider.allowsQuery !== undefined) {
    try { allowed = provider.allowsQuery([...input.scopeKeys], undefined) !== false; } catch { allowed = false; }
  }
  if (!allowed) {
    host.recordExternalInference({ kind: 'rerank', outcome: 'skipped', code: 'external-inference-off' });
    return { hits: original, reranked: false, degraded: ['external-inference-off'] };
  }
  if (input.signal.aborted) {
    host.recordExternalInference({ kind: 'rerank', outcome: 'degraded', code: 'deep-search-timeout' });
    return { hits: original, reranked: false, degraded: ['deep-search-timeout'] };
  }
  const maxCandidates = Math.min(30, Math.max(input.limit, config.rerankMaxCandidates));
  const candidates: MemoryRerankCandidate[] = [];
  const candidateHits: RetrievalHit[] = [];
  for (const hit of original.slice(0, maxCandidates)) {
    const row = hit.row;
    if (row.sensitivity === 'secret') continue;
    const text = boundedText(row.content, config.rerankMaxDocumentChars);
    if (containsSecretLikeText(row.content) || containsSecretLikeText(text)) continue;
    if (provider.allowsText !== undefined) {
      let allows = true;
      try { allows = provider.allowsText(text, { scopeType: row.scope_type, scopeId: row.scope_id }) !== false; } catch { allows = false; }
      if (!allows) continue;
    }
    candidates.push({ id: row.id, text, scopeType: row.scope_type, scopeId: row.scope_id });
    candidateHits.push(hit);
  }
  if (candidates.length === 0) {
    host.recordExternalInference({ kind: 'rerank', outcome: 'skipped', code: 'rerank-no-candidates' });
    return { hits: original, reranked: false, degraded: ['rerank-no-candidates'] };
  }
  const topN = Math.min(input.limit, candidates.length);
  const remaining = input.deadlineAt === undefined ? config.rerankTimeoutMs : input.deadlineAt - Date.now();
  if (remaining <= 0) {
    host.recordExternalInference({ kind: 'rerank', outcome: 'degraded', code: 'deep-search-timeout' });
    return { hits: original, reranked: false, degraded: ['deep-search-timeout'] };
  }
  try {
    const ranked = await raceExternalCall(
      Promise.resolve(provider.rerank(input.query, candidates, { topN, signal: input.signal, timeoutMs: remaining })),
      remaining,
      input.signal,
    );
    if (!Array.isArray(ranked) || ranked.length === 0 || ranked.length > topN) throw new Error('rerank-invalid-result');
    const seen = new Set<number>();
    const valid: { readonly index: number; readonly score: number }[] = [];
    for (const entry of ranked) {
      if (entry === null || typeof entry !== 'object') throw new Error('rerank-invalid-result');
      const index = entry.index;
      const score = entry.score;
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= candidates.length || seen.has(index)) {
        throw new Error('rerank-invalid-result');
      }
      if (typeof score !== 'number' || !Number.isFinite(score)) throw new Error('rerank-invalid-result');
      const candidate = candidates[index];
      if (candidate === undefined || entry.id !== candidate.id) throw new Error('rerank-invalid-result');
      seen.add(index);
      valid.push({ index, score });
    }
    valid.sort((left, right) => right.score - left.score || left.index - right.index);
    const orderedHits: RetrievalHit[] = [];
    for (const entry of valid) {
      const hit = candidateHits[entry.index];
      if (hit !== undefined) orderedHits.push(hit);
    }
    const chosen = new Set(orderedHits.map((hit) => hit.row.id));
    for (const hit of original) {
      if (chosen.has(hit.row.id)) continue;
      chosen.add(hit.row.id);
      orderedHits.push(hit);
    }
    return { hits: orderedHits, reranked: true, degraded: [] };
  } catch (error) {
    const rawCode = externalErrorCode(error);
    const deadlineExpired = rawCode === 'rerank-aborted' && input.deadlineAt !== undefined && Date.now() >= input.deadlineAt - 25;
    const code = rawCode === 'deep-search-budget-exceeded' || deadlineExpired
      ? 'deep-search-timeout'
      : rawCode.startsWith('rerank-') && rawCode.length > 'rerank-'.length ? rawCode : 'rerank-failed';
    host.recordExternalInference({ kind: 'rerank', outcome: 'degraded', code });
    return { hits: original, reranked: false, degraded: [code] };
  }
}

export async function search(host: MemoryServiceHost,
  query: MemorySearchQuery,
  caller: MemoryCaller,
  options: { readonly localOnly?: boolean | undefined } = {},
): Promise<MemorySearchResult> {
  if (query === null || query === undefined || typeof query !== 'object') {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'query is required');
  }
  if (typeof query.query !== 'string' || query.query.trim().length === 0) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'query must be a non-empty string');
  }
  if (query.query.length > 500) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'query is too long');
  }
  if (query.deep !== undefined && typeof query.deep !== 'boolean') {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'deep must be a boolean');
  }
  const requestedScopes = resolveScopeFilter(query.scope, caller);
  const scopeKeys = new Set(requestedScopes.map(scopeLabel));
  const visible = visibleScopeKeys(caller);
  if (query.kinds !== undefined) {
    // Array.from visits sparse holes as undefined instead of skipping them like Array.prototype.some.
    if (!Array.isArray(query.kinds) || Array.from(query.kinds).some((kind) => !isMemoryKind(kind))) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'kinds must contain only fact, decision, preference, constraint');
    }
  }
  if (query.statuses !== undefined) {
    if (!Array.isArray(query.statuses) || Array.from(query.statuses).some((status) => !isMemoryStatus(status))) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'statuses must contain only known memory statuses');
    }
  }
  if (query.sensitivities !== undefined) {
    if (!Array.isArray(query.sensitivities) || Array.from(query.sensitivities).some((sensitivity) => typeof sensitivity !== 'string' || !(MEMORY_SENSITIVITIES as readonly string[]).includes(sensitivity))) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'sensitivities must contain only normal, private, secret');
    }
  }
  if (query.limit !== undefined && (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 20)) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'limit must be an integer from 1 to 20');
  }
  if (query.asOf !== undefined && (typeof query.asOf !== 'string' || Number.isNaN(Date.parse(query.asOf)))) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'asOf must be an ISO timestamp (timezone offsets are accepted)');
  }
  const rawIntent = query.intent ?? query.temporalIntent;
  if (rawIntent !== undefined && (typeof rawIntent !== 'string' || !(TEMPORAL_INTENTS as readonly string[]).includes(rawIntent))) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'intent must be one of current, past, upcoming');
  }
  const intent = rawIntent as import('./entities-conflicts-contracts.ts').TemporalIntent | undefined;
  let timeRange: import('./entities-conflicts-contracts.ts').MemoryTimeRange | undefined;
  if (query.timeRange !== undefined) {
    if (query.timeRange === null || typeof query.timeRange !== 'object' || Array.isArray(query.timeRange)) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'timeRange must be an object with from/to ISO timestamps');
    }
    const from = (query.timeRange as { readonly from?: unknown }).from;
    const to = (query.timeRange as { readonly to?: unknown }).to;
    if (from !== undefined && (typeof from !== 'string' || Number.isNaN(Date.parse(from)))) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'timeRange.from must be an ISO timestamp (timezone offsets are accepted)');
    }
    if (to !== undefined && (typeof to !== 'string' || Number.isNaN(Date.parse(to)))) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'timeRange.to must be an ISO timestamp (timezone offsets are accepted)');
    }
    if (from === undefined && to === undefined) throw new MemoryError('MEMORY_INVALID_INPUT', 'timeRange requires at least one bound');
    if (from !== undefined && to !== undefined && Date.parse(from) > Date.parse(to)) throw new MemoryError('MEMORY_INVALID_INPUT', 'timeRange.from must not be after timeRange.to');
    // Canonical UTC ISO keeps lexical SQL comparisons correct for any timezone offset.
    timeRange = {
      ...(from === undefined ? {} : { from: new Date(Date.parse(from)).toISOString() }),
      ...(to === undefined ? {} : { to: new Date(Date.parse(to)).toISOString() }),
    };
  }
  let entityNames: readonly string[] | undefined;
  if (query.entities !== undefined) {
    if (!Array.isArray(query.entities) || query.entities.length === 0 || query.entities.length > 20
      || query.entities.some((entry) => typeof entry !== 'string' || entry.trim().length === 0 || entry.length > 200)) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'entities must be a non-empty array of bounded entity names');
    }
    entityNames = query.entities;
  }
  const graphOptions = validateGraphSearchOptions(query.relations, query.graphDepth);
  const ledger = host.requireLedger();
  // Temporal intents/timeRange browse historical windows even without includeHistory.
  const includeHistory = query.includeHistory === true || intent === 'past' || intent === 'upcoming' || timeRange !== undefined;
  const kinds = query.kinds === undefined ? undefined : new Set(query.kinds);
  const statuses = query.statuses === undefined ? undefined : new Set(query.statuses);
  const sensitivities = query.sensitivities === undefined ? undefined : new Set(query.sensitivities);
  const rawLimit = query.limit ?? host.config.searchLimit;
  const limit = Math.min(20, Math.max(1, rawLimit));
  const visibleScopeKeysSet = new Set([...scopeKeys].filter((key) => visible.has(key)));
  const retrieval = host.retrieval;
  const nowIso = query.asOf === undefined ? host.clock().toISOString() : new Date(Date.parse(query.asOf)).toISOString();
  if (retrieval !== undefined) {
    const deep = query.deep === true;
    const deadline = createDeadlineSignal(query.signal, deep ? host.config.deepSearchBudgetMs : undefined);
    try {
      const outcome = await retrieval.search({
        query: query.query,
        scopeKeys: visibleScopeKeysSet,
        kinds,
        statuses,
        sensitivities,
        includeHistory,
        now: nowIso,
        limit,
        relations: graphOptions.relations,
        graphDepth: graphOptions.graphDepth,
        ...(intent === undefined ? {} : { intent }),
        ...(timeRange === undefined ? {} : { timeRange }),
        ...(options.localOnly === true ? { localOnly: true } : {}),
        ...(deadline.signal === undefined ? {} : { signal: deadline.signal }),
      });
      let allowedHits = outcome.hits;
      if (entityNames !== undefined) {
        const entitySet = entityIdsMatchingNames(host, visibleScopeKeysSet, entityNames);
        allowedHits = allowedHits.filter((hit) => entityIdsForMemory(host, 'commitment', hit.row.id).some((id) => entitySet.has(id)));
      }
      const filteredTotal = allowedHits.length;
      if (!deep) {
        return buildSearchResult(host, ledger, allowedHits.slice(0, limit).map(({ row }) => row), filteredTotal, limit, outcome.staleIds);
      }
      const reranked = await rerankForDeepSearch(host, {
        query: query.query,
        hits: allowedHits,
        limit,
        scopeKeys: visibleScopeKeysSet,
        signal: deadline.signal as AbortSignal,
        deadlineAt: deadline.deadlineAt,
        provider: host.rerankProvider,
      });
      const degraded = [...new Set([...outcome.degraded, ...reranked.degraded])];
      return buildSearchResult(host,
        ledger, reranked.hits.slice(0, limit).map(({ row }) => row), filteredTotal, limit, outcome.staleIds,
        { reranked: reranked.reranked, degraded },
      );
    } finally {
      deadline.abort();
      deadline.dispose();
    }
  }
  // FTS5 unavailable: deterministic local substring fallback keeps search usable in degraded mode.
  const terms = queryTerms(query.query);
  const lowerQuery = query.query.trim().toLowerCase();
  const nowMs = Date.parse(nowIso);
  const entitySet = entityNames === undefined ? undefined : entityIdsMatchingNames(host, visibleScopeKeysSet, entityNames);
  const scored: { row: CommitmentRow; score: number }[] = [];
  for (const row of ledger.listCommitments()) {
    const status = normalizeStatus(row.status);
    const rowKey = scopeKeyOfRow(row);
    if (!visibleScopeKeysSet.has(rowKey)) continue;
    if (kinds !== undefined && !kinds.has(normalizeKind(row.kind))) continue;
    if (statuses !== undefined && !statuses.has(status)) continue;
    if (Date.parse(row.recorded_at) > nowMs || Date.parse(row.asserted_at) > nowMs) continue;
    const historical = isHistoricalStatus(status);
    if (historical && (intent === 'current' || intent === 'upcoming')) continue;
    if (historical && !includeHistory) continue;
    if (intent === 'current') {
      if (row.valid_to !== null && Date.parse(row.valid_to) <= nowMs) continue;
      if (row.valid_from !== null && Date.parse(row.valid_from) > nowMs) continue;
    } else if (intent === 'past') {
      if (!(historical || (row.valid_to !== null && Date.parse(row.valid_to) <= nowMs))) continue;
    } else if (intent === 'upcoming') {
      if (row.valid_from === null || Date.parse(row.valid_from) <= nowMs) continue;
    } else if (!includeHistory) {
      if (row.valid_to !== null && Date.parse(row.valid_to) <= nowMs) continue;
      if (row.valid_from !== null && Date.parse(row.valid_from) > nowMs) continue;
    }
    if (timeRange !== undefined) {
      if (timeRange.from !== undefined && row.valid_to !== null && Date.parse(row.valid_to) < Date.parse(timeRange.from)) continue;
      if (timeRange.to !== undefined) {
        const start = row.valid_from ?? row.asserted_at;
        if (Date.parse(start) > Date.parse(timeRange.to)) continue;
      }
    }
    if (entitySet !== undefined && !entityIdsForMemory(host, 'commitment', row.id).some((id) => entitySet.has(id))) continue;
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
  return buildSearchResult(host, ledger, scored.slice(0, limit).map(({ row }) => row), scored.length, limit);
}

export async function get(host: MemoryServiceHost,
  id: string,
  caller: MemoryCaller,
  options: { readonly scope: MemoryScopeFilter; readonly includeHistory?: boolean | undefined; readonly asOf?: string | undefined },
): Promise<MemoryRecord | undefined> {
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'memory id must be a non-empty bounded string');
  }
  if (options === null || options === undefined || typeof options !== 'object') {
    throw new MemoryError('MEMORY_SCOPE_INVALID', 'scope is required for this memory read');
  }
  if (options.asOf !== undefined && Number.isNaN(Date.parse(options.asOf))) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'asOf must be an ISO timestamp');
  }
  const requestedScopes = resolveScopeFilter(options.scope, caller);
  const scopeKeys = new Set(requestedScopes.map(scopeLabel));
  const ledger = host.requireLedger();
  const row = ledger.getCommitment(id);
  if (row === undefined) return undefined;
  const rowKey = scopeKeyOfRow(row);
  if (!scopeKeys.has(rowKey) || !visibleScopeKeys(caller).has(rowKey)) return undefined;
  const status = normalizeStatus(row.status);
  const includeHistory = options.includeHistory === true;
  const nowMs = options.asOf === undefined ? host.clock().getTime() : Date.parse(options.asOf);
  if (Date.parse(row.recorded_at) > nowMs || Date.parse(row.asserted_at) > nowMs) return undefined;
  if (!includeHistory && isHistoricalStatus(status)) {
    return undefined;
  }
  if (!includeHistory) {
    if (row.valid_to !== null && Date.parse(row.valid_to) <= nowMs) return undefined;
    if (row.valid_from !== null && Date.parse(row.valid_from) > nowMs) return undefined;
  }
  return toRecord(host, ledger, row, ledger.listRevisions(row.id));
}

export async function listForReview(host: MemoryServiceHost, query: MemoryReviewQuery, caller: MemoryCaller): Promise<readonly MemoryRecord[]> {
  if (query === null || query === undefined || typeof query !== 'object' || Array.isArray(query)) {
    throw new MemoryError('MEMORY_SCOPE_INVALID', 'scope is required for memory review');
  }
  const requestedScopes = resolveScopeFilter(query.scope, caller);
  const scopeKeys = new Set(requestedScopes.map(scopeLabel));
  if (query.statuses !== undefined) {
    if (!Array.isArray(query.statuses) || Array.from(query.statuses).some((status) => !isMemoryStatus(status))) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'statuses must contain only known memory statuses');
    }
  }
  const statuses = query.statuses === undefined ? undefined : new Set(query.statuses);
  const rawLimit = query.limit ?? 50;
  const bounded = Number.isInteger(rawLimit) ? Math.min(100, Math.max(1, rawLimit)) : 50;
  const ledger = host.requireLedger();
  const visible = visibleScopeKeys(caller);
  return ledger.listCommitments()
    .filter((row) => {
      const key = scopeKeyOfRow(row);
      if (!scopeKeys.has(key) || !visible.has(key)) return false;
      if (statuses !== undefined && !statuses.has(normalizeStatus(row.status))) return false;
      return true;
    })
    .slice(0, bounded)
    .map((row) => toRecord(host, ledger, row, ledger.listRevisions(row.id)));
}

export async function rebuildRetrievalIndex(host: MemoryServiceHost): Promise<RetrievalRebuildReport> {
  const retrieval = host.retrieval;
  if (retrieval === undefined) {
    const error = 'retrieval unavailable';
    return {
      fts: { ok: false, indexed: 0, error },
      graph: { ok: false, edges: 0, error },
      vectors: { ok: false, indexed: 0, skipped: true, error },
      ledgerIntact: host.ledger !== undefined,
    };
  }
  return retrieval.rebuild();
}

export async function verifyRetrievalConsistency(host: MemoryServiceHost): Promise<RetrievalConsistencyReport> {
  const retrieval = host.retrieval;
  if (retrieval === undefined) {
    const code = host.ledgerFailureCode ?? (host.ledger === undefined ? 'MEMORY_LEDGER_UNAVAILABLE' : 'retrieval-unavailable');
    return {
      ok: false,
      checkedAt: nowIso(host.clock),
      issues: ['retrieval-unavailable'],
      ledgerIntact: false,
      fts: { ok: false, expected: 0, indexed: 0, missing: [], extra: [], duplicates: 0, error: code },
      vectors: {
        ok: false, available: false, active: null, providerModel: null, providerDimension: null,
        expected: 0, fresh: 0, stale: 0, pending: 0, hashMismatches: 0, orphanEntries: 0, rowMismatch: 0, error: code,
      },
      graph: { ok: false, expectedEdges: 0, indexedEdges: 0, missingEdges: 0, extraEdges: 0, signatureOk: false, error: code },
    };
  }
  return retrieval.verifyConsistency();
}

export async function rebuildRetrievalIndexForPage(host: MemoryServiceHost): Promise<RetrievalRebuildReport> {
  return rebuildRetrievalIndex(host);
}

export async function verifyRetrievalConsistencyForPage(host: MemoryServiceHost): Promise<RetrievalConsistencyReport> {
  return verifyRetrievalConsistency(host);
}

export async function setEmbeddingProvider(host: MemoryServiceHost, provider: MemoryEmbeddingProvider | undefined): Promise<MemoryRetrievalStatus> {
  const retrieval = host.retrieval;
  if (retrieval !== undefined) await retrieval.setEmbeddingProvider(provider);
  if (provider !== undefined) host.scheduleRetrievalSync();
  return getRetrievalStatus(host);
}

export async function recomputeVectors(host: MemoryServiceHost): Promise<MemoryRetrievalStatus> {
  const retrieval = host.retrieval;
  if (retrieval !== undefined) await retrieval.recomputeVectors();
  return getRetrievalStatus(host);
}

export function getExternalEmbeddingStatus(host: MemoryServiceHost): MemoryExternalEmbeddingStatus {
  const config = host.config;
  return {
    enabled: config.embeddingEnabled,
    provider: 'siliconflow',
    model: config.embeddingModel,
    dimension: config.embeddingDimension,
    endpoint: config.embeddingEndpoint,
    batchSize: config.embeddingBatchSize,
    timeoutMs: config.embeddingTimeoutMs,
    maxRetries: config.embeddingMaxRetries,
    maxInputChars: config.embeddingMaxInputChars,
    credentialRef: SILICONFLOW_CREDENTIAL_REF,
    externalInference: config.externalInference,
    offScopes: [...config.externalInferenceOffScopes],
  };
}

export function getExternalRerankStatus(host: MemoryServiceHost): MemoryExternalRerankStatus {
  const config = host.config;
  return {
    enabled: config.rerankEnabled,
    provider: 'siliconflow',
    model: config.rerankModel,
    endpoint: config.rerankEndpoint,
    timeoutMs: config.rerankTimeoutMs,
    maxRetries: config.rerankMaxRetries,
    maxCandidates: config.rerankMaxCandidates,
    maxDocumentChars: config.rerankMaxDocumentChars,
    maxQueryChars: config.rerankMaxQueryChars,
    deepSearchBudgetMs: config.deepSearchBudgetMs,
    credentialRef: SILICONFLOW_CREDENTIAL_REF,
    externalInference: config.externalInference,
    offScopes: [...config.externalInferenceOffScopes],
  };
}

export function getRetrievalStatus(host: MemoryServiceHost): MemoryRetrievalStatus {
  const retrieval = host.retrieval;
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

export function listVectorMetadata(host: MemoryServiceHost): readonly MemoryVectorEntry[] {
  try {
    return host.retrieval?.listVectorMetadata() ?? [];
  } catch {
    return [];
  }
}

export async function relate(host: MemoryServiceHost, input: MemoryRelationInput, caller: MemoryCaller): Promise<MemoryRelation> {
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
  const ledger = host.requireLedger();
  const retrieval = host.retrieval;
  if (retrieval === undefined || !retrieval.graphAvailable) {
    throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'graph index is unavailable');
  }
  const visible = visibleScopeKeys(resolvedCaller);
  for (const endpoint of [fromId, toId]) {
    if (isEntityNodeId(endpoint)) continue;
    const row = ledger.getCommitment(endpoint);
    if (row === undefined || !visible.has(scopeKeyOfRow(row))) {
      throw new MemoryError('MEMORY_NOT_FOUND', 'relation endpoint not found');
    }
  }
  return retrieval.addRelation({ fromId, relation, toId, weight }, nowIso(host.clock));
}

export function listRelations(host: MemoryServiceHost, caller: MemoryCaller): readonly MemoryRelation[] {
  const resolvedCaller = requireCaller(caller);
  const retrieval = host.retrieval;
  const ledger = host.ledger;
  if (retrieval === undefined || ledger === undefined) return [];
  const visible = visibleScopeKeys(resolvedCaller);
  const canSee = (id: string): boolean => {
    if (isEntityNodeId(id)) return true;
    const row = ledger.getCommitment(id);
    return row !== undefined && visible.has(scopeKeyOfRow(row));
  };
  try {
    return retrieval.listRelations().filter((relation) => canSee(relation.fromId) && canSee(relation.toId));
  } catch {
    return [];
  }
}

export async function searchForOwnerConsole(host: MemoryServiceHost, input: MemoryOwnerSearchQuery): Promise<MemorySearchResult> {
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
  const limit = input.limit ?? host.config.searchLimit;
  const includeHistory = input.includeHistory === true;
  const ledger = host.requireLedger();
  const kinds = input.kind === undefined ? undefined : new Set<MemoryKind>([input.kind]);
  const retrieval = host.retrieval;
  if (retrieval !== undefined) {
    const outcome = await retrieval.search({
      query: input.query,
      scopeType: input.scope,
      kinds,
      includeHistory,
      now: host.clock().toISOString(),
      limit,
      relations: graphOptions.relations,
      graphDepth: graphOptions.graphDepth,
    });
    return buildSearchResult(host, ledger, outcome.hits.slice(0, limit).map(({ row }) => row), outcome.total, limit, outcome.staleIds);
  }
  const terms = queryTerms(input.query);
  const lowerQuery = input.query.trim().toLowerCase();
  const nowMs = host.clock().getTime();
  const scored: { row: CommitmentRow; score: number }[] = [];
  for (const row of ledger.listCommitments()) {
    const status = normalizeStatus(row.status);
    if (input.scope !== undefined && row.scope_type !== input.scope) continue;
    if (kinds !== undefined && !kinds.has(normalizeKind(row.kind))) continue;
    const historical = isHistoricalStatus(status);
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
  return buildSearchResult(host, ledger, scored.slice(0, limit).map(({ row }) => row), scored.length, limit);
}

export async function searchMemories(host: MemoryServiceHost, query: string, kind: string, scope: string, includeHistory: boolean, limit: number): Promise<MemorySearchResult> {
  return searchForOwnerConsole(host, {
    query,
    kind: typeof kind === 'string' && kind.length > 0 ? kind as MemoryKind : undefined,
    scope: typeof scope === 'string' && scope.length > 0 ? scope as MemoryScopeType : undefined,
    includeHistory: includeHistory === true,
    limit,
  });
}

export async function listForOwnerConsole(host: MemoryServiceHost, limit = 50): Promise<readonly MemoryRecord[]> {
  const ledger = host.requireLedger();
  const bounded = Number.isInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
  return ledger.listCommitments().slice(0, bounded)
    .map((row) => toRecord(host, ledger, row, ledger.listRevisions(row.id)));
}

export async function listReviewQueueForOwnerConsole(host: MemoryServiceHost, limit = 50): Promise<readonly MemoryRecord[]> {
  const ledger = host.requireLedger();
  const bounded = Number.isInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
  return ledger.listCommitments()
    .filter((row) => {
      const status = normalizeStatus(row.status);
      return status === 'candidate' || status === 'disputed';
    })
    .slice(0, bounded)
    .map((row) => toRecord(host, ledger, row, ledger.listRevisions(row.id)));
}

export async function getMemoryForOwnerConsole(host: MemoryServiceHost, id: string): Promise<MemoryRecord | undefined> {
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) return undefined;
  const ledger = host.requireLedger();
  const row = ledger.getCommitment(id);
  if (row === undefined) return undefined;
  return toRecord(host, ledger, row, ledger.listRevisions(row.id));
}

// ---- bounded external-call error code (used only by deep retrieval) ----

function externalErrorCode(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[a-z0-9-]{1,80}$/iu.test(code)) return code;
    if (error.message === 'rerank-timeout' || error.message === 'rerank-aborted' || error.message === 'deep-search-budget-exceeded') {
      return error.message;
    }
  }
  return 'rerank-failed';
}

async function raceExternalCall<T>(work: Promise<T>, timeoutMs: number, signal: AbortSignal | undefined): Promise<T> {
  if (signal?.aborted === true) throw new Error('deep-search-budget-exceeded');
  if (timeoutMs <= 0) throw new Error('deep-search-budget-exceeded');
  return raceWithDeadline(work, {
    timeoutMs,
    ...(signal === undefined ? {} : { signal }),
    timeoutError: () => new Error('rerank-timeout'),
    abortError: () => new Error('rerank-aborted'),
  });
}
