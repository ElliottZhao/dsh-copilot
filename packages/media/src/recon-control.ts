/** Host-only reconnaissance controls (Spec #55 / #64): host-persisted user preference, host/session opt-out query and content-free audit. No media content, paths, credentials or domain rules live here. */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CallCtx } from 'dsh-copilot-contracts';
import type { MediaCallCtx, MediaReconReason } from 'dsh-copilot-contracts/media';

/** Host-owned persisted preference file under the plugin data directory (never the worker SQLite database or memory). */
export const RECON_PREFERENCE_FILE_NAME = 'recon-preference.json';

/** Closed reason vocabulary for reconnaissance audit events (never free text). */
export type MediaReconAuditReason = MediaReconReason | 'recon_false' | 'invalid_input' | 'persist_failed' | 'unavailable';

/** A content-free audit event: only opaque IDs, booleans, a closed reason and a timestamp. */
export interface MediaReconAuditEvent {
  readonly at: string;
  readonly type: 'preference' | 'opt-out' | 'decision';
  readonly source: 'settings' | 'call' | 'host';
  readonly enabled?: boolean;
  readonly effectiveEnabled?: boolean;
  readonly reason?: MediaReconAuditReason;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly jobIds?: readonly string[];
}

export type MediaReconAuditSink = (event: MediaReconAuditEvent) => void;

/** Opaque IDs describing the current host call for opt-out evaluation and audit. */
export interface MediaReconOptOutQuery {
  readonly principalId?: string;
  readonly sessionId?: string;
  readonly instanceId?: string;
  readonly turnId?: string;
}

/**
 * Host-owned opt-out seam. `true` opts out host-wide; a function lets the host answer from its own
 * user/session state (for example a host-recorded "不要分析" / "don't analyze" instruction).
 */
export type MediaReconOptOut = boolean | ((query: MediaReconOptOutQuery) => boolean | Promise<boolean>);

export interface ReconPreferenceStore {
  load(): boolean | undefined;
  save(enabled: boolean): void;
}

/**
 * Host-side persistence for the user's reconnaissance preference. The file contains only a schema
 * version and the boolean preference. Load is fail-safe: absent or malformed falls back to undefined.
 */
export function createReconPreferenceStore(dataDir: string): ReconPreferenceStore {
  const file = join(dataDir, RECON_PREFERENCE_FILE_NAME);
  return {
    load(): boolean | undefined {
      try {
        const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const value = (parsed as { readonly reconEnabled?: unknown }).reconEnabled;
          if (typeof value === 'boolean') return value;
        }
        return undefined;
      } catch {
        return undefined;
      }
    },
    save(enabled: boolean): void {
      mkdirSync(dataDir, { recursive: true });
      const temp = file + '.' + process.pid + '.' + randomUUID() + '.tmp';
      try {
        writeFileSync(temp, JSON.stringify({ schemaVersion: 1, reconEnabled: enabled }) + '\n', 'utf8');
        renameSync(temp, file);
      } catch (error) {
        try { rmSync(temp, { force: true }); } catch { /* best-effort temp cleanup */ }
        throw error;
      }
    },
  };
}

/** Default content-free audit sink: one JSON line per event on stderr; logging never changes a decision. */
export function operatorReconAuditToStderr(event: MediaReconAuditEvent): void {
  try {
    process.stderr.write(JSON.stringify({ logger: 'dsh-copilot-media-recon', ...event }) + '\n');
  } catch { /* never change the fail-closed decision */ }
}

/** Host-only admin CallCtx for reconnaissance administration (role media-admin, purpose admin). */
export function reconAdminCallCtx(toolTimeoutMs: number): CallCtx {
  return {
    actor: { principal: { id: 'dsh-copilot-media-host', kind: 'host' }, scopes: [], isSubagent: false, roles: ['media-admin'] },
    purpose: 'admin',
    requestId: randomUUID(),
    deadline: new Date(Date.now() + Math.max(1, toolTimeoutMs)).toISOString(),
  };
}

/** Opaque subject ids for host opt-out evaluation and audit. */
export function reconSubject(ctx: MediaCallCtx): MediaReconOptOutQuery {
  const sessionScope = ctx.actor.scopes.find((scope) => scope.kind === 'session');
  const sessionId = ctx.lineage?.sessionId ?? sessionScope?.id;
  return {
    principalId: ctx.actor.principal.id,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(ctx.lineage?.instanceId === undefined ? {} : { instanceId: ctx.lineage.instanceId }),
    turnId: ctx.turnId,
  };
}

/** ISO timestamp for an audit event. */
export function reconAuditAt(): string {
  return new Date().toISOString();
}
