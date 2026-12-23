/** Spec #37 T16 (ticket #53) P1 operations: content-free metrics, webhooks, CLI and read-only Viewer. */
import { MemoryError, type MemoryCaller } from './contracts.ts';
import type { MemoryServiceHost } from './memory-service-host.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import type { SqliteDatabase } from './sqlite-backend.ts';
import { nowIso } from './service-utils.ts';
import { requireCaller, visibleScopeKeys } from './scope.ts';
import { containsSecretLikeText } from './safety.ts';
import { listMediaRefs } from './media-ref-service.ts';
import { activeSpaceRoles, listMemorySpaces } from './team-acl-service.ts';
import { listMemoryUnitViews } from './memory-record-service.ts';
import { getMemoryQualityOpsForOwnerConsole } from './memory-control-service.ts';
import { listPages } from './observations-pages-service.ts';
import {
  MEMORY_METRICS_POLICY_VERSION, MEMORY_VIEWER_POLICY_VERSION, MEMORY_WEBHOOK_EVENT_TYPES,
  type MemoryMetrics, type MemoryViewerOptions, type MemoryViewerProjection, type MemoryWebhookDeliveryFilter,
  type MemoryWebhookDeliveryRecord, type MemoryWebhookDeliveryReport, type MemoryWebhookDeliveryRequest,
  type MemoryWebhookSink, type MemoryWebhookSubscription, type MemoryWebhookSubscriptionInput,
} from './ops-contracts.ts';

const WEBHOOK_URL_MAX = 1024;
const WEBHOOK_EVENT_SET: ReadonlySet<string> = new Set(MEMORY_WEBHOOK_EVENT_TYPES);
const WEBHOOK_DATA_KEYS: ReadonlySet<string> = new Set([
  'spaceId', 'logicalId', 'versionId', 'principalType', 'role', 'evidenceId', 'envelopeId', 'mediaId', 'count', 'counts', 'kind', 'type', 'sourceLogicalId', 'sourceVersionId',
]);
const MAX_WEBHOOK_DELIVERIES = 100;
/** Stable, content-free delivery error codes. Arbitrary sink text is never persisted or echoed. */
const SAFE_WEBHOOK_ERROR_CODES: ReadonlySet<string> = new Set([
  'delivery_failed', 'delivery_exception', 'http_error', 'timeout', 'sink_unavailable', 'rate_limited', 'rejected', 'response_invalid',
]);
function safeWebhookErrorCode(value: unknown): string {
  return typeof value === 'string' && SAFE_WEBHOOK_ERROR_CODES.has(value) ? value : 'delivery_failed';
}

interface WebhookRow { readonly id: string; readonly url: string; readonly events_json: string; readonly active: number; readonly created_by: string; readonly created_at: string; readonly updated_at: string; }
interface DeliveryRow { readonly id: string; readonly webhook_id: string; readonly event_type: string; readonly payload_json: string; readonly status: string; readonly attempts: number; readonly last_status_code: number | null; readonly error_code: string | null; readonly created_at: string; readonly delivered_at: string | null; }

function countRows(db: SqliteDatabase, table: string): number {
  try { return Number((db.prepare('SELECT COUNT(*) AS n FROM ' + table).get() as { n?: number } | undefined)?.n ?? 0); } catch { return 0; }
}

function scalar(db: SqliteDatabase, sql: string): number {
  try { return Number((db.prepare(sql).get() as { n?: number } | undefined)?.n ?? 0); } catch { return 0; }
}

export interface MemoryMetricsHost extends MemoryServiceHost {
  getMemoryQualityOps?: (callerOrOptions?: unknown, options?: unknown) => {
    readonly jobs: MemoryMetrics['jobs'];
    readonly calibration: MemoryMetrics['calibration'];
    readonly promotions: MemoryMetrics['promotions'];
    readonly privacy: MemoryMetrics['privacy'];
  };
  getQualityOpsForPage?: () => {
    readonly jobs: MemoryMetrics['jobs'];
    readonly calibration: MemoryMetrics['calibration'];
    readonly promotions: MemoryMetrics['promotions'];
    readonly privacy: MemoryMetrics['privacy'];
  };
}

export function getMemoryMetrics(host: MemoryMetricsHost, caller?: MemoryCaller): MemoryMetrics {
  const warnings: string[] = [];
  let db: SqliteDatabase | undefined;
  try { db = getLedgerDatabase(host.requireLedger()); } catch { warnings.push('ledger-unavailable'); }
  const resolvedCaller = caller === undefined ? undefined : requireCaller(caller);
  let quality: ReturnType<NonNullable<MemoryMetricsHost['getMemoryQualityOps']>> | undefined;
  try {
    quality = resolvedCaller === undefined
      ? getMemoryQualityOpsForOwnerConsole(host)
      : host.getMemoryQualityOps?.(resolvedCaller);
  } catch { warnings.push('quality-ops-unavailable'); }
  // When a caller is supplied every row-backed count is intersected with that caller's
  // visible scopes (including active team memberships). Only an explicit operator call
  // without a caller (local CLI) sees the global aggregate.
  const scope = db === undefined || resolvedCaller === undefined ? undefined : (() => {
    const keys: Set<string> = new Set(visibleScopeKeys(resolvedCaller));
    const spaces = new Set(activeSpaceRoles(db, resolvedCaller).keys());
    return { keys, spaces, userId: resolvedCaller.userId };
  })();
  const visible = (type: unknown, id: unknown): boolean => {
    if (scope === undefined) return true;
    const t = String(type); const i = String(id);
    if (scope.keys.has(t + ':' + i)) return true;
    return t === 'team' && scope.spaces.has(i);
  };
  const countScoped = (table: string): number => {
    if (db === undefined) return 0;
    try {
      if (scope === undefined) return countRows(db, table);
      const rows = db.prepare('SELECT scope_type, scope_id FROM ' + table).all() as unknown as { readonly scope_type: string; readonly scope_id: string }[];
      return rows.filter((row) => visible(row.scope_type, row.scope_id)).length;
    } catch { return 0; }
  };
  const countBySpace = (table: string): number => {
    if (db === undefined) return 0;
    try {
      if (scope === undefined) return countRows(db, table);
      const rows = db.prepare('SELECT space_id FROM ' + table).all() as unknown as { readonly space_id: string }[];
      return rows.filter((row) => scope.spaces.has(row.space_id)).length;
    } catch { return 0; }
  };
  const ledger = host.ledger;
  const inference = (() => {
    if (db === undefined) return { rows: 0, totalTokens: null as number | null, unknownTokenRows: 0, failedOrSkippedRows: 0 };
    try {
      const rows = db.prepare('SELECT total_tokens, outcome, scope_type, scope_id FROM inference_costs').all() as unknown as { readonly total_tokens: number | null; readonly outcome: string; readonly scope_type: string; readonly scope_id: string }[];
      const scoped = rows.filter((row) => visible(row.scope_type, row.scope_id));
      let tokens = 0; let known = 0; let unknown = 0; let failed = 0;
      for (const row of scoped) {
        if (row.total_tokens === null || row.total_tokens === undefined) unknown += 1; else { known += 1; tokens += Number(row.total_tokens); }
        if (row.outcome === 'failure' || row.outcome === 'timeout' || row.outcome === 'skipped' || row.outcome === 'degraded') failed += 1;
      }
      return { rows: scoped.length, totalTokens: known > 0 ? tokens : null, unknownTokenRows: unknown, failedOrSkippedRows: failed };
    } catch { warnings.push('inference-costs-unavailable'); return { rows: 0, totalTokens: null as number | null, unknownTokenRows: 0, failedOrSkippedRows: 0 }; }
  })();
  const jobs = quality?.jobs ?? { pending: 0, failed: 0, completed: 0, timeout: 0, budgetSkipped: 0 };
  const calibration = quality?.calibration ?? { decisionStates: 0, decisionGateEligible: 0, worldStates: 0, worldGateEligible: 0, contaminatedExcluded: 0 };
  const promotions = quality?.promotions ?? { applied: 0, demoted: 0, rollbacks: 0, automaticPrecision: null, rollbackRate: null };
  const privacy = quality?.privacy ?? { blocked: 0, redacted: 0 };
  let webhooks = { subscriptions: 0, pendingDeliveries: 0, failedDeliveries: 0 };
  if (db !== undefined) {
    try {
      if (scope === undefined) {
        webhooks = {
          subscriptions: countRows(db, 'memory_webhooks'),
          pendingDeliveries: scalar(db, "SELECT COUNT(*) AS n FROM memory_webhook_deliveries WHERE status = 'pending'"),
          failedDeliveries: scalar(db, "SELECT COUNT(*) AS n FROM memory_webhook_deliveries WHERE status = 'failed'"),
        };
      } else {
        webhooks = {
          subscriptions: Number((db.prepare('SELECT COUNT(*) AS n FROM memory_webhooks WHERE created_by = ?').get(scope.userId) as { n?: number } | undefined)?.n ?? 0),
          pendingDeliveries: Number((db.prepare("SELECT COUNT(*) AS n FROM memory_webhook_deliveries d JOIN memory_webhooks w ON w.id = d.webhook_id WHERE d.status = 'pending' AND w.created_by = ?").get(scope.userId) as { n?: number } | undefined)?.n ?? 0),
          failedDeliveries: Number((db.prepare("SELECT COUNT(*) AS n FROM memory_webhook_deliveries d JOIN memory_webhooks w ON w.id = d.webhook_id WHERE d.status = 'failed' AND w.created_by = ?").get(scope.userId) as { n?: number } | undefined)?.n ?? 0),
        };
      }
    } catch { warnings.push('webhook-metrics-unavailable'); }
  }
  return {
    generatedAt: nowIso(host.clock), policyVersion: MEMORY_METRICS_POLICY_VERSION, contentFree: true,
    schemaVersion: ledger?.schemaVersion ?? null, ready: ledger !== undefined && !ledger.isClosed, degraded: [...(host as unknown as { degraded?: Set<string> }).degraded ?? []],
    counts: {
      records: countScoped('memory_records'),
      recordVersions: countScoped('memory_record_versions'),
      evidence: countScoped('evidence'),
      envelopes: countScoped('memory_envelopes'),
      spaces: db === undefined ? 0 : resolvedCaller === undefined || scope === undefined ? countRows(db, 'memory_spaces') : countBySpace('memory_space_members') > -1 ? listMemorySpaces(host, resolvedCaller).length : 0,
      spaceMembers: countBySpace('memory_space_members'),
      spaceAudit: countBySpace('memory_space_audit'),
      mediaRefs: countScoped('media_refs'),
      pages: countScoped('pages'),
      observations: countScoped('observations'),
    },
    jobs: { ...jobs },
    calibration: { ...calibration },
    promotions: { ...promotions },
    privacy: { ...privacy },
    inference,
    storage: {
      backend: ledger?.backend ?? 'unavailable', journalMode: ledger?.journalMode ?? 'unknown', wal: ledger?.walEnabled === true, secureDelete: ledger?.secureDelete === true,
    },
    webhooks,
    warnings,
  };
}

export async function getMemoryViewer(host: MemoryServiceHost, caller: MemoryCaller, options: MemoryViewerOptions = {}): Promise<MemoryViewerProjection> {
  const resolvedCaller = requireCaller(caller);
  const limit = options.limit === undefined ? 50 : Math.min(200, Math.max(1, Math.trunc(options.limit)));
  const records = await listMemoryUnitViews(host, resolvedCaller, { ...(options.scope === undefined ? {} : { scope: options.scope }), limit });
  const pages = listPages(host as unknown as Parameters<typeof listPages>[0], resolvedCaller, { ...(options.scope === undefined ? {} : { scope: options.scope }), limit });
  const spaces = listMemorySpaces(host, resolvedCaller);
  const mediaRefs = listMediaRefs(host, resolvedCaller, { ...(options.scope === undefined ? {} : { scope: options.scope }), limit });
  return {
    generatedAt: nowIso(host.clock), policyVersion: MEMORY_VIEWER_POLICY_VERSION, readOnly: true, authorization: 'caller-scoped',
    caller: { userId: resolvedCaller.userId },
    metrics: getMemoryMetrics(host as MemoryMetricsHost, resolvedCaller),
    records, pages, spaces, mediaRefs,
    totals: { records: records.length, pages: pages.length, spaces: spaces.length, mediaRefs: mediaRefs.length },
    availableActions: ['view_detail', 'view_evidence'],
  };
}

function parseEvents(json: string): string[] {
  try { const parsed: unknown = JSON.parse(json); return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string') : []; } catch { return []; }
}

function webhookFromRow(row: WebhookRow): MemoryWebhookSubscription {
  return { id: row.id, url: row.url, events: parseEvents(row.events_json), active: row.active === 1, createdAt: row.created_at, updatedAt: row.updated_at };
}

function deliveryFromRow(row: DeliveryRow): MemoryWebhookDeliveryRecord {
  const status = row.status === 'delivered' || row.status === 'failed' || row.status === 'skipped' ? row.status : 'pending';
  const errorCode = row.error_code === null || row.error_code === undefined ? null : safeWebhookErrorCode(row.error_code);
  return { id: row.id, webhookId: row.webhook_id, eventType: row.event_type, status, attempts: Number(row.attempts), lastStatusCode: row.last_status_code, errorCode, createdAt: row.created_at, deliveredAt: row.delivered_at };
}

export function validateWebhookUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > WEBHOOK_URL_MAX) return undefined;
  if (containsSecretLikeText(value)) return undefined;
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  if (url.username.length > 0 || url.password.length > 0) return undefined;
  if (url.search.length > 0 || url.hash.length > 0) return undefined;
  return url.toString();
}

export function registerMemoryWebhook(host: MemoryServiceHost, input: MemoryWebhookSubscriptionInput, caller: MemoryCaller): MemoryWebhookSubscription {
  const resolvedCaller = requireCaller(caller);
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new MemoryError('MEMORY_INVALID_INPUT', 'webhook input must be an object');
  const url = validateWebhookUrl(input.url);
  if (url === undefined) throw new MemoryError('MEMORY_INVALID_INPUT', 'webhook url must be an http(s) URL without credentials, query or fragment');
  let events: string[] = [...MEMORY_WEBHOOK_EVENT_TYPES];
  if (input.events !== undefined) {
    if (!Array.isArray(input.events) || input.events.length === 0 || input.events.length > 32) throw new MemoryError('MEMORY_INVALID_INPUT', 'events must be a non-empty bounded array');
    for (const event of input.events) if (typeof event !== 'string' || !WEBHOOK_EVENT_SET.has(event)) throw new MemoryError('MEMORY_INVALID_INPUT', 'unknown webhook event type');
    events = [...new Set(input.events)];
  }
  const db = getLedgerDatabase(host.requireLedger());
  const now = nowIso(host.clock);
  const id = host.newId('whk');
  db.prepare('INSERT INTO memory_webhooks(id, url, events_json, active, created_by, created_at, updated_at, sensitivity, retention_policy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, url, JSON.stringify(events), 1, resolvedCaller.userId, now, now, 'normal', 'state');
  const row = db.prepare('SELECT * FROM memory_webhooks WHERE id = ?').get(id) as unknown as WebhookRow;
  return webhookFromRow(row);
}

export function listMemoryWebhooks(host: MemoryServiceHost, caller: MemoryCaller): readonly MemoryWebhookSubscription[] {
  const resolvedCaller = requireCaller(caller);
  try {
    const db = getLedgerDatabase(host.requireLedger());
    return (db.prepare('SELECT * FROM memory_webhooks WHERE created_by = ? ORDER BY created_at ASC, id ASC').all(resolvedCaller.userId) as unknown as WebhookRow[]).map(webhookFromRow);
  } catch { return []; }
}

export function removeMemoryWebhook(host: MemoryServiceHost, id: string, caller: MemoryCaller): boolean {
  const resolvedCaller = requireCaller(caller);
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) return false;
  try {
    const db = getLedgerDatabase(host.requireLedger());
    return Number((db.prepare('DELETE FROM memory_webhooks WHERE id = ? AND created_by = ?').run(id, resolvedCaller.userId) as { changes?: number | bigint }).changes ?? 0) > 0;
  } catch { return false; }
}

/** Strictly content-free projection of caller-supplied ids/counts (never a claim, excerpt, query or locator). */
export function sanitizeWebhookData(data: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (data === undefined || data === null || typeof data !== 'object') return out;
  for (const [key, value] of Object.entries(data)) {
    if (!WEBHOOK_DATA_KEYS.has(key)) continue;
    if (typeof value === 'string') { if (value.length > 128) continue; out[key] = value; }
    else if (typeof value === 'number' || typeof value === 'boolean' || value === null) out[key] = value;
    else if (key === 'counts' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const counts: Record<string, number> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) if (typeof v === 'number' && Number.isFinite(v)) counts[k] = v;
      out[key] = counts;
    }
  }
  return out;
}

export function emitMemoryWebhookEvent(host: MemoryServiceHost, type: string, data: Readonly<Record<string, unknown>> = {}): number {
  if (!WEBHOOK_EVENT_SET.has(type)) return 0;
  try {
    const db = getLedgerDatabase(host.requireLedger());
    const subscriptions = (db.prepare('SELECT * FROM memory_webhooks WHERE active = 1 ORDER BY created_at ASC, id ASC').all() as unknown as WebhookRow[])
      .filter((row) => parseEvents(row.events_json).includes(type));
    if (subscriptions.length === 0) return 0;
    const now = nowIso(host.clock);
    const payload = { type, at: now, data: sanitizeWebhookData(data) };
    for (const subscription of subscriptions) {
      db.prepare('INSERT INTO memory_webhook_deliveries(id, webhook_id, event_type, payload_json, status, attempts, last_status_code, error_code, created_at, delivered_at, sensitivity, retention_policy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(host.newId('whd'), subscription.id, type, JSON.stringify(payload), 'pending', 0, null, null, now, null, 'normal', 'evidence-30d');
    }
    return subscriptions.length;
  } catch { return 0; }
}

export function listMemoryWebhookDeliveries(host: MemoryServiceHost, filter: MemoryWebhookDeliveryFilter = {}): readonly MemoryWebhookDeliveryRecord[] {
  try {
    const db = getLedgerDatabase(host.requireLedger());
    const rows = db.prepare('SELECT * FROM memory_webhook_deliveries ORDER BY created_at ASC, id ASC').all() as unknown as DeliveryRow[];
    const limit = filter.limit === undefined ? 100 : Math.min(500, Math.max(1, Math.trunc(filter.limit)));
    return rows.filter((row) => (filter.webhookId === undefined || row.webhook_id === filter.webhookId)
      && (filter.eventType === undefined || row.event_type === filter.eventType)
      && (filter.status === undefined || row.status === filter.status)).slice(0, limit).map(deliveryFromRow);
  } catch { return []; }
}

export async function deliverMemoryWebhooks(host: MemoryServiceHost, options: { readonly limit?: number | undefined } = {}): Promise<MemoryWebhookDeliveryReport> {
  const db = getLedgerDatabase(host.requireLedger());
  const sink = (host as unknown as { memoryWebhookSink?: MemoryWebhookSink | undefined }).memoryWebhookSink;
  const limit = options.limit === undefined ? 20 : Math.min(MAX_WEBHOOK_DELIVERIES, Math.max(1, Math.trunc(options.limit)));
  const pending = (db.prepare("SELECT * FROM memory_webhook_deliveries WHERE status = 'pending' ORDER BY created_at ASC, id ASC LIMIT ?").all(limit) as unknown as DeliveryRow[]);
  let attempted = 0; let delivered = 0; let failed = 0; let skipped = 0;
  if (sink === undefined) return { attempted: 0, delivered: 0, failed: 0, skipped: pending.length, pending: pending.length };
  for (const delivery of pending) {
    const subscription = db.prepare('SELECT * FROM memory_webhooks WHERE id = ?').get(delivery.webhook_id) as unknown as WebhookRow | undefined;
    if (subscription === undefined || subscription.active !== 1) {
      db.prepare("UPDATE memory_webhook_deliveries SET status = 'skipped', error_code = 'subscription_inactive' WHERE id = ?").run(delivery.id);
      skipped += 1; continue;
    }
    attempted += 1;
    let ok = false; let statusCode: number | undefined; let errorCode = 'delivery_failed';
    try {
      let payload: Record<string, unknown> = {};
      try { payload = JSON.parse(delivery.payload_json) as Record<string, unknown>; } catch { payload = {}; }
      const request: MemoryWebhookDeliveryRequest = { deliveryId: delivery.id, subscriptionId: subscription.id, url: subscription.url, eventType: delivery.event_type, payload };
      const result = await sink.deliver(request);
      ok = result?.ok === true;
      if (typeof result?.statusCode === 'number') statusCode = result.statusCode;
      if (result?.ok !== true) errorCode = safeWebhookErrorCode(result?.errorCode);
    } catch { ok = false; errorCode = 'delivery_exception'; }
    const now = nowIso(host.clock);
    if (ok) {
      delivered += 1;
      db.prepare("UPDATE memory_webhook_deliveries SET status = 'delivered', attempts = attempts + 1, last_status_code = ?, error_code = NULL, delivered_at = ? WHERE id = ?").run(statusCode ?? 200, now, delivery.id);
    } else {
      failed += 1;
      db.prepare("UPDATE memory_webhook_deliveries SET status = 'failed', attempts = attempts + 1, last_status_code = ?, error_code = ? WHERE id = ?").run(statusCode ?? null, errorCode, delivery.id);
    }
  }
  const remaining = scalar(db, "SELECT COUNT(*) AS n FROM memory_webhook_deliveries WHERE status = 'pending'");
  return { attempted, delivered, failed, skipped, pending: remaining };
}

export function webhookCounts(host: MemoryServiceHost): { subscriptions: number; pending: number; failed: number } {
  try {
    const db = getLedgerDatabase(host.requireLedger());
    return { subscriptions: countRows(db, 'memory_webhooks'), pending: scalar(db, "SELECT COUNT(*) AS n FROM memory_webhook_deliveries WHERE status = 'pending'"), failed: scalar(db, "SELECT COUNT(*) AS n FROM memory_webhook_deliveries WHERE status = 'failed'") };
  } catch { return { subscriptions: 0, pending: 0, failed: 0 }; }
}

export { visibleScopeKeys };
