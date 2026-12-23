/** Explicit bridge: every legacy commitment gets a versioned ContextMemoryRecord managed by the policy engine. */
import type { MemoryCaller, MemoryKind, MemoryRecord } from './contracts.ts';
import type { MemoryServiceHost } from './memory-service-host.ts';
import type { CommitmentRow } from './ledger.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import { getRecordHeader, getRecordVersionRow, type MemoryRecordVersionRow } from './memory-record-store.ts';
import type { MemoryLedger } from './ledger.ts';
import { admitMemoryRecord } from './memory-record-service.ts';
import { recordVerificationEvidence } from './promotion-policy-service.ts';
import { hashText } from './safety.ts';
import { hostIssuedCaller } from './caller.ts';

const KIND_AUTHORITY: Readonly<Record<string, string>> = {
  preference: 'user_preference',
  constraint: 'user_directive',
  decision: 'untrusted_observation',
  fact: 'untrusted_observation',
};

function syntheticCaller(row: CommitmentRow): MemoryCaller {
  const base: Record<string, unknown> = { userId: row.scope_type === 'user' ? row.scope_id : 'owner' };
  if (row.scope_type === 'project') base.projectId = row.scope_id;
  if (row.scope_type === 'task') base.taskId = row.scope_id;
  if (row.scope_type === 'session') base.sessionId = row.scope_id;
  return hostIssuedCaller(base as unknown as MemoryCaller);
}

function retireLegacyRow(host: MemoryServiceHost, row: CommitmentRow): void {
  try {
    const db = getLedgerDatabase(host.requireLedger());
    db.prepare("UPDATE commitments SET status = 'retracted', updated_at = ? WHERE id = ? AND status IN ('active', 'disputed', 'candidate')").run(host.clock().toISOString(), row.id);
  } catch { /* retirement is best-effort; the legacy view still hides it when evidence is gone */ }
}

function promoteLegacyActivation(host: MemoryServiceHost, row: CommitmentRow, logicalId: string): void {
  // Only a legacy commitment that is ACTIVE and retention-active may carry its pre-versioned
  // activation into provisional recall. Disputed / candidate / inactive rows stay candidate;
  // this is an explicit legacy_activation evidence kind, never hardVerified verification_pass.
  if (row.status !== 'active' || row.retention_status !== 'active') return;
  try {
    const db = getLedgerDatabase(host.requireLedger());
    const header = getRecordHeader(db, logicalId);
    if (header === undefined) return;
    const current = getRecordVersionRow(db, header.latest_version_id);
    if (current === undefined || current.evidence_tier !== 'candidate') return;
    if (current.retention_status !== 'active' || current.validity !== 'current' || current.governance !== 'active') return;
    if (current.expires_at !== null && current.expires_at !== undefined && Date.parse(String(current.expires_at)) <= host.clock().getTime()) return;
    recordVerificationEvidence(host, {
      memoryVersionId: header.latest_version_id, kind: 'legacy_activation',
      independenceKey: 'legacy_bridge:' + row.id, coveragePath: 'legacy_bridge', hardVerified: false,
      sourceRef: 'legacy:' + row.id, note: 'legacy commitment was active before versioned records; carried over with audit, not independent verification',
    });
  } catch { /* bridging is best-effort and must not block the legacy write */ }
}

export function bridgeLegacyCommitment(host: MemoryServiceHost, row: CommitmentRow): void {
  try {
    if (row.scope_type === 'team' || row.scope_type === 'global') return;
    const kinds: readonly string[] = ['fact', 'decision', 'preference', 'constraint'];
    if (!kinds.includes(row.kind)) return;
    if (row.retention_status !== 'active') return;
    const ledger = host.requireLedger();
    const db = getLedgerDatabase(ledger);
    const existing = db.prepare('SELECT logical_id FROM legacy_record_bridge WHERE commitment_id = ?').get(row.id) as { logical_id?: string } | undefined;
    const evidenceId = row.evidence_id;
    if (evidenceId === null || evidenceId === undefined) { retireLegacyRow(host, row); return; }
    const evidence = ledger.getEvidence(evidenceId);
    if (evidence === undefined || evidence.retention_status !== 'active') { retireLegacyRow(host, row); return; }
    if (evidence.sensitivity === 'secret' || evidence.scope_type !== row.scope_type || evidence.scope_id !== row.scope_id) return;
    if (existing?.logical_id !== undefined) { promoteLegacyActivation(host, row, existing.logical_id); return; }
    const createdAt = host.clock().toISOString();
    const claim = row.content.slice(0, 1800);
    const locator = (evidence.source_ref || ('legacy:' + row.id)).slice(0, 240);
    const result = admitMemoryRecord(host, {
      claim,
      memoryType: row.kind as MemoryKind,
      scope: { type: row.scope_type as 'user' | 'project' | 'session' | 'task', id: row.scope_id },
      context: {
        taskGoal: 'Preserve a legacy long-term commitment in the versioned memory ledger',
        situation: 'A legacy commitment was recorded before the versioned MemoryRecord path existed',
        trigger: 'Legacy commitment creation or confirmation',
        beforeState: 'The commitment existed only in the legacy commitments table',
        action: 'Bridge the legacy commitment into an immutable MemoryRecord version',
        outcome: 'The claim is governed by evidence tier and the policy engine',
      },
      applicability: { conditions: [], exceptions: [], counterexamples: [] },
      evidenceRefs: [{ evidenceId, locator, relation: 'supports', independenceKey: evidenceId }],
      confidenceInterval: { low: 0.25, high: 0.65, n: 1, method: 'legacy_bridge' },
      authorityClass: KIND_AUTHORITY[row.kind] ?? 'untrusted_observation',
      epistemicStatus: row.user_confirmed === 1 ? 'corroborated' : 'unverified',
      pinned: false,
      sensitivity: evidence.sensitivity === 'private' ? 'private' : 'normal',
      explicitKeep: true,
      generatorVersion: 'dsh-copilot-memory/legacy-bridge-1',
    }, syntheticCaller(row));
    if (!result.ok || result.record === undefined) return;
    db.prepare('INSERT OR REPLACE INTO legacy_record_bridge(commitment_id, logical_id, created_at) VALUES (?, ?, ?)').run(row.id, result.record.logicalId, createdAt);
    promoteLegacyActivation(host, row, result.record.logicalId);
  } catch { /* keep the legacy path functional even if the bridge cannot run */ }
}

export function legacyBridgeView(host: MemoryServiceHost, row: CommitmentRow): Partial<MemoryRecord> | undefined {
  try {
    const ledger = host.requireLedger();
    const db = getLedgerDatabase(ledger);
    let mapping = db.prepare('SELECT logical_id FROM legacy_record_bridge WHERE commitment_id = ?').get(row.id) as { logical_id?: string } | undefined;
    if (mapping?.logical_id === undefined) {
      // Backfill: existing legacy rows written before the bridge existed are migrated lazily on read.
      bridgeLegacyCommitment(host, row);
      mapping = db.prepare('SELECT logical_id FROM legacy_record_bridge WHERE commitment_id = ?').get(row.id) as { logical_id?: string } | undefined;
      if (mapping?.logical_id === undefined) return undefined;
    }
    promoteLegacyActivation(host, row, mapping.logical_id);
    const header = getRecordHeader(db, mapping.logical_id);
    if (header === undefined) return undefined;
    const version = getRecordVersionRow(db, header.latest_version_id);
    if (version === undefined) return undefined;
    const tier = version.evidence_tier;
    const nowMs = host.clock().getTime();
    const expiresActive = version.expires_at === null || version.expires_at === undefined || Date.parse(String(version.expires_at)) > nowMs;
    // Every cited evidence row must still be active/retained; an expired source retires the claim.
    let evidenceActive = true;
    try {
      const refs = JSON.parse(String(version.evidence_refs_json ?? '[]')) as unknown;
      if (Array.isArray(refs)) for (const ref of refs) {
        const id = ref !== null && typeof ref === 'object' ? (ref as { evidenceId?: unknown }).evidenceId : undefined;
        if (typeof id !== 'string') continue;
        const ev = ledger.getEvidence(id);
        if (ev === undefined || ev.retention_status !== 'active') evidenceActive = false;
      }
    } catch { /* malformed evidence refs are treated as evidence-active by the version fields */ }
    const recallEligible = version.governance === 'active' && version.validity === 'current'
      && (tier === 'provisional' || tier === 'established') && version.retention_status === 'active' && expiresActive && evidenceActive;
    // Policy-engine invalidation/retirement must be reflected on the legacy view immediately: a
    // still-active legacy row cannot present an invalidated or retired governed version as active.
    // Evidence/TTL expiry keeps the legacy semantics (the legacy card still shows its own window and
    // stale flags), while recallEligible below turns false from the governed version.
    const policyDisputed = version.governance === 'disputed' || version.validity === 'stale';
    const policyInvalidated = version.governance === 'retired' || version.governance === 'rejected' || version.validity === 'invalidated' || policyDisputed;
    const overrideGovernanceView = row.status === 'active' && policyInvalidated;
    let governanceView: Partial<MemoryRecord> = {};
    if (overrideGovernanceView) {
      const windowExpired = row.valid_to !== null && Date.parse(row.valid_to) <= nowMs;
      const windowNotYetValid = row.valid_from !== null && Date.parse(row.valid_from) > nowMs;
      governanceView = {
        status: policyDisputed ? 'disputed' : 'retracted',
        actionable: false,
        flags: {
          candidate: false, disputed: policyDisputed, stale: version.validity === 'stale',
          expired: windowExpired, notYetValid: windowNotYetValid, historical: !policyDisputed,
          userConfirmed: row.user_confirmed === 1,
        },
      };
    }
    // Keep legacy search results consistent with the versioned record after corrections/revisions.
    const latestClaim = String(version.claim ?? '');
    return {
      logicalId: mapping.logical_id, versionId: version.version_id,
      evidenceTier: tier, governance: version.governance, validity: version.validity,
      recallEligible, authorityClass: version.authority_class, pinned: version.pinned === 1,
      ...governanceView,
      contextSummary: latestClaim.slice(0, 240),
      ...(latestClaim.length > 0 ? { content: latestClaim, excerpt: latestClaim.slice(0, 240) } : {}),
    };

  } catch { return undefined; }
}

/** Push the latest versioned claim/state back into the legacy row + retrieval index (dual-write compatibility). */
export function syncLegacyRowFromBridge(host: MemoryServiceHost, logicalId: string): void {
  try {
    const ledger = host.requireLedger();
    const db = getLedgerDatabase(ledger);
    const mapping = db.prepare('SELECT commitment_id FROM legacy_record_bridge WHERE logical_id = ?').get(logicalId) as { commitment_id?: string } | undefined;
    if (mapping?.commitment_id === undefined) return;
    const header = getRecordHeader(db, logicalId);
    if (header === undefined) return;
    const version = getRecordVersionRow(db, header.latest_version_id);
    if (version === undefined) return;
    const claim = String(version.claim ?? '');
    if (claim.length === 0) return;
    const excerpt = claim.slice(0, 240);
    const now = host.clock().toISOString();
    const nowMs = host.clock().getTime();
    const tier = version.evidence_tier;
    const expiresActive = version.expires_at === null || version.expires_at === undefined || Date.parse(String(version.expires_at)) > nowMs;
    const recallEligible = version.governance === 'active' && version.validity === 'current' && (tier === 'provisional' || tier === 'established')
      && version.retention_status === 'active' && expiresActive && evidenceStillActive(ledger, version);
    const ended = version.governance === 'retired' || version.validity === 'invalidated' || version.validity === 'expired' || !expiresActive || !evidenceStillActive(ledger, version);
    if (recallEligible) {
      db.prepare("UPDATE commitments SET content = ?, excerpt = ?, content_hash = ?, updated_at = ?, status = 'active' WHERE id = ?").run(claim, excerpt, hashText(claim), now, mapping.commitment_id);
    } else if (ended) {
      db.prepare("UPDATE commitments SET content = ?, excerpt = ?, content_hash = ?, updated_at = ?, status = 'retracted' WHERE id = ?").run(claim, excerpt, hashText(claim), now, mapping.commitment_id);
    } else {
      db.prepare('UPDATE commitments SET content = ?, excerpt = ?, content_hash = ?, updated_at = ? WHERE id = ?').run(claim, excerpt, hashText(claim), now, mapping.commitment_id);
    }
    try { host.retrieval?.indexCommitment({ id: mapping.commitment_id, content: claim, excerpt }); } catch { /* index refresh is best-effort */ }
  } catch { /* dual-write sync is best-effort */ }
}

function evidenceStillActive(ledger: MemoryLedger, version: MemoryRecordVersionRow): boolean {
  try {
    const refs = JSON.parse(String(version.evidence_refs_json ?? '[]')) as unknown;
    if (!Array.isArray(refs)) return true;
    for (const ref of refs) {
      const id = ref !== null && typeof ref === 'object' ? (ref as { evidenceId?: unknown }).evidenceId : undefined;
      if (typeof id !== 'string') continue;
      const evidence = ledger.getEvidence(id);
      if (evidence === undefined || evidence.retention_status !== 'active') return false;
    }
    return true;
  } catch { return true; }
}

/** Delete the legacy shadow rows for a forgotten versioned record. Returns the purged legacy ids. */
export function forgetLegacyShadowRows(db: ReturnType<typeof getLedgerDatabase>, logicalId: string): readonly string[] {
  try {
    const rows = db.prepare('SELECT commitment_id FROM legacy_record_bridge WHERE logical_id = ?').all(logicalId) as { commitment_id?: string }[];
    const ids: string[] = [];
    for (const entry of rows) {
      const id = entry.commitment_id;
      if (typeof id !== 'string' || id.length === 0) continue;
      ids.push(id);
      try { db.prepare('DELETE FROM commitment_revisions WHERE commitment_id = ?').run(id); } catch { /* table absent */ }
      try { db.prepare('DELETE FROM commitment_evidence WHERE commitment_id = ?').run(id); } catch { /* table absent */ }
      try { db.prepare('DELETE FROM commitments WHERE id = ?').run(id); } catch { /* table absent */ }
      try { db.prepare('UPDATE task_experiences SET promoted_commitment_id = NULL WHERE promoted_commitment_id = ?').run(id); } catch { /* optional table */ }
      db.prepare('DELETE FROM legacy_record_bridge WHERE commitment_id = ?').run(id);
    }
    db.prepare('DELETE FROM legacy_record_bridge WHERE logical_id = ?').run(logicalId);
    return ids;
  } catch { return []; }
}

/** Purge legacy shadow commitments + derived indexes for a forgotten versioned record (never its evidence rows). */
export function forgetLegacyShadowForRecord(host: MemoryServiceHost, logicalId: string): readonly string[] {
  try {
    const ledger = host.requireLedger();
    const db = getLedgerDatabase(ledger);
    const ids = forgetLegacyShadowRows(db, logicalId);
    for (const id of ids) { try { host.retrieval?.purgeCommitment(id, []); } catch { /* derived index cleanup is best-effort */ } }
    return ids;
  } catch { return []; }
}

/** Backfill lookup used by legacy-id correction/retraction/forget resolution. */
export function ensureLegacyBridgeForRef(host: MemoryServiceHost, ref: string): string {
  try {
    const db = getLedgerDatabase(host.requireLedger());
    const mapping = db.prepare('SELECT logical_id FROM legacy_record_bridge WHERE commitment_id = ?').get(ref) as { logical_id?: string } | undefined;
    if (mapping?.logical_id !== undefined) return mapping.logical_id;
    const row = host.requireLedger().getCommitment(ref);
    if (row !== undefined) {
      bridgeLegacyCommitment(host, row);
      const after = db.prepare('SELECT logical_id FROM legacy_record_bridge WHERE commitment_id = ?').get(ref) as { logical_id?: string } | undefined;
      if (after?.logical_id !== undefined) return after.logical_id;
    }
  } catch { /* fall through to identity */ }
  return ref;
}