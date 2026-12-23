/** Read-only five-view projections built from real MemoryRecord, evidence, policy, outcome and control history. */
import type { MemoryCaller, MemoryScope, MemoryScopeFilter } from './contracts.ts';
import type { MemoryServiceHost } from './memory-service-host.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import { resolveScopeFilter, scopeKeyOf, visibleScopeKeys } from './scope.ts';
import { nowIso } from './service-utils.ts';
import {
  getRecordHeader, getRecordVersionRow, listVersionRowsForLogical, recordRowToContextRecord,
  type MemoryRecordVersionRow,
} from './memory-record-store.ts';
import type { ContextMemoryRecord, MemoryRecordApplicability, MemoryEvidenceTier, MemoryGovernance, MemoryValidity, MemoryAuthorityClass, MemoryRecordSensitivity } from './record-contracts.ts';
import {
  MEMORY_CARD_ACTIONS, MEMORY_LEARNING_FEED_EVENTS, MEMORY_VIEW_POLICY_VERSION,
  type LearningFeedOptions, type MemoryCardAction, type MemoryDetail, type MemoryDetailEvidence, type MemoryDetailMethodSummary,
  type MemoryExplanation, type MemoryExplanationStage, type MemoryFalsifier, type MemoryLastOutcomeView,
  type MemoryLearningFeed, type MemoryLearningFeedEvent, type MemoryLearningFeedEventKind,
  type MemoryVersionChange, type MemoryVersionDiff, type MemoryVersionSummary, type MemoryViewCard,
} from './views-control-contracts.ts';
import { listPolicyDecisions } from './promotion-policy-service.ts';
import { listMemoryUses, listMemoryCredits, listRecallAttributions, getMemoryValuePosterior } from './recall-credit-service.ts';
import { conflictCaseRowToRecord } from './promotion-policy-service.ts';
import { MEMORY_USE_WEIGHTS as USE_WEIGHTS } from './recall-credit-contracts.ts';
import type { RecallAttribution, MemoryUseRecord, MemoryCreditRecord } from './recall-credit-contracts.ts';
import type { PolicyDecision } from './promotion-policy-contracts.ts';
import type { ConflictCase } from './entities-conflicts-contracts.ts';

type Row = Record<string, any>;
function deepFreeze<T>(value: T): T { if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) { Object.freeze(value); for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested); } return value; }
function unique<T>(values: readonly T[]): T[] { return [...new Set(values)]; }
function nonEmpty(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0; }
function parseJson<T>(value: unknown, fallback: T): T { if (typeof value !== 'string' || value.length === 0) return fallback; try { const parsed = JSON.parse(value) as T; return parsed === null || parsed === undefined ? fallback : parsed; } catch { return fallback; } }
function isCallerLike(value: unknown): value is MemoryCaller { return value !== null && typeof value === 'object' && !Array.isArray(value) && typeof (value as { userId?: unknown }).userId === 'string'; }
function parseReadArgs(first?: unknown, second?: unknown): { caller?: MemoryCaller; options: Record<string, unknown> } {
  if (isCallerLike(first)) return { caller: first, options: second !== null && typeof second === 'object' && !Array.isArray(second) ? second as Record<string, unknown> : {} };
  if (isCallerLike(second)) return { caller: second, options: first !== null && typeof first === 'object' && !Array.isArray(first) ? first as Record<string, unknown> : {} };
  const options = first !== null && typeof first === 'object' && !Array.isArray(first) ? first as Record<string, unknown> : {};
  return { ...(isCallerLike(options.caller) ? { caller: options.caller } : {}), options };
}
function scopePredicate(caller: MemoryCaller | undefined, filter: MemoryScopeFilter | undefined): ((scope: MemoryScope) => boolean) | undefined {
  if (filter !== undefined && filter !== null) {
    if (caller !== undefined) { const keys = new Set(resolveScopeFilter(filter, caller).map((scope) => scopeKeyOf(scope.type, scope.id))); return (scope) => keys.has(scopeKeyOf(scope.type, scope.id)); }
    const items = Array.isArray(filter) ? filter : [filter];
    return (scope) => items.some((item) => typeof item === 'string' ? scope.type === item : item !== null && typeof item === 'object' && item.type === scope.type && (item.id === undefined || item.id === '*' || item.id === scope.id));
  }
  if (caller !== undefined) { const keys = visibleScopeKeys(caller); return (scope) => keys.has(scopeKeyOf(scope.type, scope.id)); }
  return undefined;
}
function contextSummary(record: ContextMemoryRecord): string { const c = record.context; return 'Goal: ' + c.taskGoal + ' | Situation: ' + c.situation + ' | Trigger: ' + c.trigger + ' | Before: ' + c.beforeState + ' | Action: ' + c.action + ' | Outcome: ' + c.outcome; }
function titleFor(claim: string): string { if (claim.length === 0) return '[expired or redacted memory record]'; return claim.length <= 80 ? claim : claim.slice(0, 77) + '...'; }
function cardActions(hasHistory: boolean): readonly MemoryCardAction[] { const actions: MemoryCardAction[] = ['view_detail','why_remembered','view_evidence','correct','retract','forget','pause']; if (hasHistory) actions.push('rollback'); return actions; }
function tokenCostIndex(host: MemoryServiceHost): Map<string, number> {
  const db = getLedgerDatabase(host.requireLedger()); const out = new Map<string, number>();
  try {
    const rows = db.prepare('SELECT injected_json FROM recall_events').all() as unknown as Row[];
    for (const row of rows) { const injected = parseJson<unknown[]>(row.injected_json, []); for (const item of injected) { if (item === null || typeof item !== 'object') continue; const entry = item as Row; if (typeof entry.logicalId !== 'string' || typeof entry.versionId !== 'string' || typeof entry.tokens !== 'number' || !Number.isFinite(entry.tokens)) continue; const key = entry.logicalId + '@' + entry.versionId; out.set(key, (out.get(key) ?? 0) + entry.tokens); const allKey = entry.logicalId + '@*'; out.set(allKey, (out.get(allKey) ?? 0) + entry.tokens); } }
  } catch { /* token cost remains unknown/null on read failure */ }
  return out;
}
function lastOutcomeFor(attributions: readonly RecallAttribution[], record: ContextMemoryRecord): MemoryLastOutcomeView {
  const sorted = [...attributions].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const attr = [...sorted].reverse().find((entry) => entry.versionId === record.versionId) ?? sorted.at(-1);
  if (attr !== undefined) return { label: attr.effectLabel, method: attr.method, confidence: attr.confidence, ref: attr.outcomeRef ?? attr.id, attributionId: attr.id, effectEvidence: attr.effectEvidence, contentTruth: attr.contentTruth, cause: attr.cause, costFlag: attr.costFlag.costFlag };
  if (record.outcomeRefs.length > 0) return { label: 'unknown', method: 'unattributed', confidence: null, ref: record.outcomeRefs[record.outcomeRefs.length - 1]! };
  return { label: 'unknown', method: 'none_observed', confidence: null, ref: null };
}
function buildCard(record: ContextMemoryRecord, attributions: readonly RecallAttribution[], tokens: number | null, history: boolean): MemoryViewCard {
  const lastOutcome = lastOutcomeFor(attributions, record);
  return {
    logicalId: record.logicalId, versionId: record.versionId, version: record.version, recordKind: record.recordKind, memoryType: record.memoryType,
    title: titleFor(record.claim), claim: record.claim, contextSummary: contextSummary(record), context: record.context, scope: record.scope,
    applicability: record.applicability, evidenceTier: record.evidenceTier, governanceStatus: record.governance, governance: record.governance,
    validity: record.validity, lastOutcome, tokenCost: tokens, actions: cardActions(history),
    whyRememberedRef: 'memory://' + record.logicalId + '/versions/' + record.versionId + '#why',
    pinned: record.pinned, authorityClass: record.authorityClass, sensitivity: record.sensitivity, retentionPolicy: record.retentionPolicy,
  };
}
function forgottenCard(audit: Row): MemoryViewCard {
  const scope: MemoryScope = { type: audit.scope_type as MemoryScope['type'], id: audit.scope_id };
  return { logicalId: audit.logical_id, versionId: null, version: null, recordKind: null, memoryType: null, title: '[forgotten memory record]', claim: '', contextSummary: '', scope,
    applicability: { conditions: [], exceptions: [], counterexamples: [] }, evidenceTier: 'candidate', governanceStatus: 'retired', governance: 'retired', validity: 'expired',
    lastOutcome: { label: 'unknown', method: 'none_observed', confidence: null, ref: null }, tokenCost: null, actions: [], whyRememberedRef: 'memory://' + audit.logical_id + '#forgotten', pinned: false,
    authorityClass: 'untrusted_observation', sensitivity: 'normal', retentionPolicy: 'evidence-30d', redacted: true };
}
function classification(prev: ContextMemoryRecord | undefined, row: MemoryRecordVersionRow, record: ContextMemoryRecord): MemoryLearningFeedEventKind | undefined {
  if (record.claim.length === 0 && record.retentionStatus === 'expired') return undefined;
  if (prev === undefined) { if (record.provenance.mergedFrom.length > 0) return 'merged'; return record.evidenceTier === 'candidate' ? undefined : 'admitted'; }
  if (record.provenance.mergedFrom.length > 0) return 'merged';
  if (record.governance !== prev.governance) {
    if (record.governance === 'superseded') return 'superseded';
    if (record.governance === 'retired') return 'retired';
    if (record.governance === 'disputed' || record.governance === 'rejected') return 'demoted';
  }
  if (record.evidenceTier !== prev.evidenceTier) {
    const rank: Record<string, number> = { candidate: 0, provisional: 1, established: 2 };
    return (rank[record.evidenceTier] ?? 0) < (rank[prev.evidenceTier] ?? 0) ? 'demoted' : 'tier_changed';
  }
  if (record.validity !== prev.validity && record.validity !== 'current' && prev.validity === 'current') return 'demoted';
  if (record.claim !== prev.claim || record.memoryType !== prev.memoryType || JSON.stringify(record.context) !== JSON.stringify(prev.context) || JSON.stringify(record.applicability) !== JSON.stringify(prev.applicability) || record.recordKind !== prev.recordKind) return 'user_corrected';
  return undefined;
}
function decisionRefsForVersion(decisions: readonly PolicyDecision[], versionId: string): string[] { return decisions.filter((d) => d.toVersionId === versionId || d.fromVersionId === versionId || d.memoryVersionId === versionId).map((d) => d.id); }

export function getLearningFeed(host: MemoryServiceHost, first?: unknown, second?: unknown): MemoryLearningFeed {
  const { caller, options } = parseReadArgs(first, second);
  const allowed = scopePredicate(caller, options.scope as MemoryScopeFilter | undefined);
  const since = typeof options.since === 'string' && !Number.isNaN(Date.parse(options.since)) ? options.since : undefined;
  const logicalId = typeof options.logicalId === 'string' && options.logicalId.length > 0 ? options.logicalId : undefined;
  const kindsInput = Array.isArray(options.kinds) ? options.kinds : Array.isArray(options.types) ? options.types : undefined;
  const kinds = kindsInput === undefined ? undefined : new Set(kindsInput.filter((v): v is MemoryLearningFeedEventKind => typeof v === 'string' && (MEMORY_LEARNING_FEED_EVENTS as readonly string[]).includes(v)));
  const limit = typeof options.limit === 'number' && Number.isFinite(options.limit) ? Math.max(1, Math.min(500, Math.trunc(options.limit))) : 100;
  const db = getLedgerDatabase(host.requireLedger()); const now = nowIso(host.clock); const tokens = tokenCostIndex(host);
  const allAttributions = listRecallAttributions(host, { limit: 1000 }); const decisions = listPolicyDecisions(host, { limit: 1000 });
  const headers = new Map((db.prepare('SELECT * FROM memory_records').all() as unknown as Row[]).map((row) => [row.logical_id as string, row]));
  const rows = db.prepare('SELECT * FROM memory_record_versions ORDER BY logical_id ASC, version ASC').all() as unknown as MemoryRecordVersionRow[];
  const byLogical = new Map<string, MemoryRecordVersionRow[]>(); for (const row of rows) { const list = byLogical.get(row.logical_id) ?? []; list.push(row); byLogical.set(row.logical_id, list); }
  const events: MemoryLearningFeedEvent[] = [];
  for (const [lid, versions] of byLogical) {
    if (logicalId !== undefined && logicalId !== lid) continue;
    let prev: ContextMemoryRecord | undefined;
    for (const row of versions) {
      const record = recordRowToContextRecord(row, now); const header = headers.get(lid); const history = (header?.version_count ?? versions.length) > 1;
      if (allowed !== undefined && !allowed(record.scope)) { prev = record; continue; }
      const kind = classification(prev, row, record); prev = record; if (kind === undefined) continue;
      const itemAttributions = allAttributions.filter((a) => a.logicalId === lid && a.versionId === record.versionId);
      const card = buildCard(record, itemAttributions, tokens.get(lid + '@' + record.versionId) ?? tokens.get(lid + '@*') ?? null, history);
      const recordedAt = record.provenance.createdAt || row.created_at;
      const refs = unique([...decisionRefsForVersion(decisions, record.versionId), ...record.evidenceRefs.map((r) => r.evidenceId), ...record.verificationRefs, ...record.outcomeRefs, ...record.provenance.supersedes, ...record.provenance.mergedFrom]);
      const event: MemoryLearningFeedEvent = { ...card, id: 'feed:' + lid + ':v' + row.version + ':' + kind, kind, type: kind, recordedAt, actor: record.provenance.actor, policyVersion: record.provenance.policyVersion, refs, decisionRefs: decisionRefsForVersion(decisions, record.versionId), versionRefs: unique([record.versionId, ...record.provenance.supersedes, ...record.provenance.mergedFrom]), fromVersionId: prev?.versionId ?? null, card };
      events.push(event);
    }
  }
  if (kinds === undefined || kinds.has('forgotten')) {
    const audits = db.prepare("SELECT * FROM memory_record_deletion_audit WHERE outcome = 'deleted' ORDER BY deleted_at ASC, rowid ASC").all() as unknown as Row[];
    for (const audit of audits) { if (logicalId !== undefined && audit.logical_id !== logicalId) continue; const scope: MemoryScope = { type: audit.scope_type as MemoryScope['type'], id: audit.scope_id }; if (allowed !== undefined && !allowed(scope)) continue; const card = forgottenCard(audit); events.push({ ...card, id: 'feed:forgotten:' + audit.id, kind: 'forgotten', type: 'forgotten', recordedAt: audit.deleted_at, actor: audit.actor ?? null, policyVersion: null, refs: [audit.id, audit.logical_id], decisionRefs: [], versionRefs: [], fromVersionId: null, card }); }
  }
  let filtered = events.filter((event) => (since === undefined || event.recordedAt >= since) && (kinds === undefined || kinds.has(event.kind)));
  filtered.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt) || b.id.localeCompare(a.id));
  const total = filtered.length; filtered = filtered.slice(0, limit);
  return deepFreeze({ generatedAt: now, policyVersion: MEMORY_VIEW_POLICY_VERSION, total, events: filtered, items: filtered });
}

function resolveReadableRecord(host: MemoryServiceHost, ref: unknown, caller: MemoryCaller | undefined, options: Record<string, unknown>): ContextMemoryRecord | undefined {
  if (!nonEmpty(ref) || ref.length > 256) return undefined; const db = getLedgerDatabase(host.requireLedger());
  let row: MemoryRecordVersionRow | undefined;
  const explicitVersion = typeof options.versionId === 'string' && options.versionId.length > 0 ? options.versionId : undefined;
  if (explicitVersion !== undefined) { const found = getRecordVersionRow(db, explicitVersion); if (found !== undefined && (found.version_id === ref || found.logical_id === ref)) row = found; }
  if (row === undefined) { row = getRecordVersionRow(db, ref); if (row === undefined) { const header = getRecordHeader(db, ref); if (header !== undefined) row = getRecordVersionRow(db, header.latest_version_id); } }
  if (row === undefined) return undefined;
  const scope: MemoryScope = { type: row.scope_type as MemoryScope['type'], id: row.scope_id };
  if (caller !== undefined && !visibleScopeKeys(caller).has(scopeKeyOf(scope.type, scope.id))) return undefined;
  return recordRowToContextRecord(row, nowIso(host.clock));
}

function rootsForEvidence(host: MemoryServiceHost, record: ContextMemoryRecord): MemoryDetailEvidence[] {
  const db = getLedgerDatabase(host.requireLedger());
  return record.evidenceRefs.map((ref) => {
    const row = db.prepare('SELECT id, source_kind, source_ref, excerpt, recorded_at, occurred_at, retention_status FROM evidence WHERE id = ?').get(ref.evidenceId) as unknown as Row | undefined;
    return { evidenceId: ref.evidenceId, locator: ref.locator, relation: ref.relation, independenceKey: ref.independenceKey, available: row !== undefined, sourceKind: row?.source_kind ?? null, sourceRef: row?.source_ref ?? null, excerpt: row?.excerpt && row.excerpt.length > 0 ? row.excerpt : null, recordedAt: row?.recorded_at ?? null, occurredAt: row?.occurred_at ?? null, retentionStatus: row?.retention_status ?? null };
  });
}
function conflictsFor(host: MemoryServiceHost, record: ContextMemoryRecord, versions: readonly ContextMemoryRecord[]): ConflictCase[] {
  const db = getLedgerDatabase(host.requireLedger()); const refs = new Set<string>([record.logicalId, ...versions.map((v) => v.versionId), ...versions.map((v) => v.logicalId)]); const evIds = new Set(record.evidenceRefs.map((r) => r.evidenceId));
  const rows = db.prepare('SELECT * FROM conflict_cases WHERE scope_type = ? AND scope_id = ? ORDER BY created_at ASC, rowid ASC').all(record.scope.type, record.scope.id) as unknown as Parameters<typeof conflictCaseRowToRecord>[0][];
  return rows.map((row) => conflictCaseRowToRecord(row)).filter((item) => item.claimRefs.some((ref) => refs.has(ref)) || (item.evidenceRefs.some((ref) => evIds.has(ref)) && item.claimRefs.length === 0));
}
function versionSummary(record: ContextMemoryRecord): MemoryVersionSummary { return { logicalId: record.logicalId, versionId: record.versionId, version: record.version, claim: record.claim, evidenceTier: record.evidenceTier, governance: record.governance, validity: record.validity, createdAt: record.provenance.createdAt, actor: record.provenance.actor, generatorVersion: record.provenance.generatorVersion, policyVersion: record.provenance.policyVersion, supersedes: record.provenance.supersedes, mergedFrom: record.provenance.mergedFrom }; }
function diffVersions(previous: ContextMemoryRecord, current: ContextMemoryRecord): MemoryVersionDiff {
  const fields: readonly (keyof ContextMemoryRecord)[] = ['claim','memoryType','recordKind','context','applicability','evidenceRefs','verificationRefs','outcomeRefs','evidenceTier','governance','validity','confidenceInterval','pinned','normativePriority','authorityClass','epistemicStatus','language','retentionPolicy'];
  const changes: MemoryVersionChange[] = []; for (const field of fields) { const before = previous[field]; const after = current[field]; if (JSON.stringify(before) !== JSON.stringify(after)) changes.push({ field: String(field), before, after }); }
  return { fromVersionId: previous.versionId, toVersionId: current.versionId, fromVersion: previous.version, toVersion: current.version, changes };
}
function falsifiersFor(record: ContextMemoryRecord, conflicts: readonly ConflictCase[], versionIds: readonly string[], evidenceIds: readonly string[]): MemoryFalsifier[] {
  const policy = record.provenance.policyVersion; const out: MemoryFalsifier[] = [];
  out.push({ kind: 'counterexample_or_negative_verification', refs: unique([...evidenceIds, ...record.verificationRefs, ...record.outcomeRefs]), conditions: [...record.applicability.counterexamples], policyVersion: policy });
  if (record.applicability.conditions.length > 0) out.push({ kind: 'applicability_condition_violated', refs: unique([...versionIds, ...evidenceIds]), conditions: [...record.applicability.conditions], policyVersion: policy });
  if (record.applicability.validTo !== undefined) out.push({ kind: 'validity_window_closed', refs: unique(versionIds), conditions: ['validTo=' + record.applicability.validTo], policyVersion: policy });
  if (record.pinned) out.push({ kind: 'user_or_host_retraction_only', refs: unique([record.logicalId, record.versionId]), conditions: ['only an explicit user or host normative act may withdraw or change a pinned record'], policyVersion: policy });
  for (const conflict of conflicts) out.push({ kind: 'conflict_resolution:' + conflict.type, refs: [conflict.id, ...conflict.claimRefs], conditions: [conflict.resolution.rule, conflict.resolution.reason], policyVersion: conflict.policyVersion, blocksHighImpact: conflict.resolution.blocksHighImpact });
  return out;
}

function buildExplanation(host: MemoryServiceHost, record: ContextMemoryRecord, history: readonly ContextMemoryRecord[], decisions: readonly PolicyDecision[], proposals: readonly Row[], attributions: readonly RecallAttribution[], credits: readonly MemoryCreditRecord[], uses: readonly MemoryUseRecord[], now: string): MemoryExplanation {
  const stages: MemoryExplanationStage[] = []; const evidenceIds = record.evidenceRefs.map((r) => r.evidenceId);
  stages.push({ stage: 'evidence', refs: unique([...evidenceIds, ...record.verificationRefs, ...record.outcomeRefs]), versionRefs: [record.versionId], at: record.provenance.createdAt || null, actor: record.provenance.actor, policyVersion: record.provenance.policyVersion });
  const first = history[0]; if (first !== undefined) stages.push({ stage: 'candidate', refs: unique([first.logicalId, first.versionId, ...first.evidenceRefs.map((r) => r.evidenceId)]), versionRefs: [first.versionId], at: first.provenance.createdAt || null, actor: first.provenance.actor, policyVersion: first.provenance.policyVersion });
  for (const decision of [...decisions].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))) stages.push({ stage: 'policy', refs: unique([decision.id, ...(decision.triggerRef === null ? [] : [decision.triggerRef]), ...decision.evidenceRefs]), versionRefs: unique([...(decision.fromVersionId === null ? [] : [decision.fromVersionId]), ...(decision.toVersionId === null ? [] : [decision.toVersionId])]), at: decision.createdAt, actor: decision.decidedBy, policyVersion: decision.policyVersion, decisionCode: decision.decisionCode });
  for (const version of history) stages.push({ stage: 'revision', refs: unique([version.versionId, version.logicalId, ...version.provenance.supersedes, ...version.provenance.mergedFrom]), versionRefs: unique([version.versionId, ...version.provenance.supersedes, ...version.provenance.mergedFrom]), at: version.provenance.createdAt || null, actor: version.provenance.actor, policyVersion: version.provenance.policyVersion });
  const outcomeAt = [...attributions].map((a) => a.createdAt).sort().at(-1) ?? [...credits].map((c) => c.createdAt).sort().at(-1) ?? null;
  stages.push({ stage: 'outcome', refs: unique([...record.outcomeRefs, ...record.verificationRefs, ...attributions.map((a) => a.id), ...credits.map((c) => c.id), ...uses.map((u) => u.id)]), versionRefs: [record.versionId], at: outcomeAt, actor: 'outcome_history', policyVersion: latestAttribution(attributions)?.method ? 'recall-credit-policy/v1' : record.provenance.policyVersion });
  const decisionRefs = unique([...decisions.map((d) => d.id), ...proposals.map((p) => typeof p.id === 'string' ? p.id : '')].filter((id) => id.length > 0));
  const versionRefs = history.map((v) => v.versionId); const evidenceRefs = unique([...evidenceIds, ...record.verificationRefs, ...record.outcomeRefs]);
  const refs = unique([...stages.flatMap((stage) => stage.refs), ...decisionRefs, ...versionRefs]);
  return deepFreeze({ generatedFrom: 'decision_history', logicalId: record.logicalId, versionId: record.versionId, generatedAt: now, policyVersion: record.provenance.policyVersion, refs, versionRefs, decisionRefs, evidenceRefs, stages, trace: stages, decisionTrace: stages, versions: versionRefs });
}
function latestAttribution(attributions: readonly RecallAttribution[]): RecallAttribution | undefined { return [...attributions].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).at(-1); }

export function getMemoryDetail(host: MemoryServiceHost, ref: unknown, first?: unknown, second?: unknown): MemoryDetail | undefined {
  const { caller, options } = parseReadArgs(first, second);
  const record = resolveReadableRecord(host, ref, caller, options); if (record === undefined) return undefined;
  const db = getLedgerDatabase(host.requireLedger()); const now = nowIso(host.clock);
  const rows = listVersionRowsForLogical(db, record.logicalId); const history = rows.map((row) => recordRowToContextRecord(row, record.provenance.createdAt ? now : now));
  const target = history.find((v) => v.versionId === record.versionId) ?? record;
  const decisions = listPolicyDecisions(host, { logicalId: record.logicalId, limit: 1000 });
  const proposals = (() => { try { return db.prepare('SELECT id, request_kind, requested_by, status, decision_code, result_version_id, created_at FROM memory_correction_proposals WHERE logical_id = ? ORDER BY created_at ASC, rowid ASC').all(record.logicalId) as unknown as Row[]; } catch { return [] as Row[]; } })();
  const attributions = listRecallAttributions(host, { logicalId: record.logicalId, limit: 1000 });
  const uses = listMemoryUses(host, { logicalId: record.logicalId, limit: 1000 });
  const credits = listMemoryCredits(host, { logicalId: record.logicalId, limit: 1000 });
  const posterior = getMemoryValuePosterior(host, target.versionId);
  const tokens = tokenCostIndex(host); const card = buildCard(target, attributions.filter((a) => a.versionId === target.versionId), tokens.get(target.logicalId + '@' + target.versionId) ?? tokens.get(target.logicalId + '@*') ?? null, history.length > 1);
  const evidence = rootsForEvidence(host, target); const conflicts = conflictsFor(host, target, history);
  const prev = history.filter((v) => v.version < target.version).at(-1); const versionDiff = prev === undefined ? null : diffVersions(prev, target);
  const explanation = buildExplanation(host, target, history, decisions, proposals, attributions, credits, uses, now);
  const explanationStages = explanation.stages;
  const falsifiers = falsifiersFor(target, conflicts, history.map((v) => v.versionId), target.evidenceRefs.map((r) => r.evidenceId));
  const attributionMethods = unique([...attributions.map((a) => a.method), ...(target.outcomeRefs.length > 0 ? ['unattributed'] : [])]);
  const creditMethods = unique(credits.map((c) => c.method));
  const useCreditMethod: MemoryDetailMethodSummary = { useWeights: USE_WEIGHTS, useKinds: unique(uses.map((u) => u.useKind)), attributionMethods, creditMethods, posteriorMethod: posterior.method, confidenceMethod: 'LCB_supported' };
  const detail: MemoryDetail = { ...card, whyRemembered: explanation, explanation, evidence, evidenceRefs: target.evidenceRefs, verificationRefs: target.verificationRefs, outcomeRefs: target.outcomeRefs, confidenceInterval: target.confidenceInterval, provenance: target.provenance, decisionTrace: explanationStages, decisions: deepFreeze([...decisions]), correctionProposals: deepFreeze(proposals), uses: deepFreeze([...uses]), attributions: deepFreeze([...attributions]), credits: deepFreeze([...credits]), posterior, useCreditMethod, conflicts: deepFreeze([...conflicts]), versionDiff, versionHistory: history.map(versionSummary), versionHistoryRefs: history.map((v) => v.versionId), whatWouldOverturnIt: falsifiers, falsifiers, tokenCost: card.tokenCost, actions: card.actions };
  return deepFreeze(detail);
}
