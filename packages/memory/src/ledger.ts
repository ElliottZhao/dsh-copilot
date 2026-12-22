/** Single-file SQLite ledger with explicit schema versioning and ordered migrations. */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { MemoryKind, MemoryStatus } from './contracts.ts';

export const CURRENT_SCHEMA_VERSION = 3;

interface Migration {
  readonly version: number;
  readonly sql: string;
}

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE evidence (
        id TEXT PRIMARY KEY,
        source_kind TEXT NOT NULL,
        source_session_id TEXT,
        source_event_seq INTEGER,
        source_message_id TEXT,
        source_ref TEXT NOT NULL,
        excerpt TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        occurred_at TEXT,
        recorded_at TEXT NOT NULL,
        source_trust TEXT NOT NULL,
        sensitivity TEXT NOT NULL DEFAULT 'normal',
        retention_status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_evidence_source_event
        ON evidence(source_session_id, source_event_seq, source_message_id);
      CREATE TABLE commitments (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        content TEXT NOT NULL,
        excerpt TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        evidence_id TEXT REFERENCES evidence(id),
        source_trust TEXT NOT NULL,
        policy_version TEXT NOT NULL,
        generator_version TEXT NOT NULL,
        confidence REAL,
        entrenchment REAL,
        salience REAL,
        user_confirmed INTEGER NOT NULL DEFAULT 0,
        valid_from TEXT,
        valid_to TEXT,
        asserted_at TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        supersedes_id TEXT REFERENCES commitments(id),
        superseded_by_id TEXT REFERENCES commitments(id),
        reason TEXT
      );
      CREATE INDEX idx_commitments_scope ON commitments(scope_type, scope_id, status);
      CREATE INDEX idx_commitments_evidence ON commitments(evidence_id);
      CREATE TABLE commitment_revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        commitment_id TEXT NOT NULL REFERENCES commitments(id),
        revision INTEGER NOT NULL,
        from_status TEXT,
        to_status TEXT NOT NULL,
        reason TEXT NOT NULL,
        actor TEXT NOT NULL,
        policy_version TEXT NOT NULL,
        generator_version TEXT NOT NULL,
        at TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        UNIQUE(commitment_id, revision)
      );
      CREATE TABLE extraction_runs (
        run_key TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn INTEGER NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        evidence_count INTEGER NOT NULL,
        candidate_count INTEGER NOT NULL
      );
      CREATE TABLE memory_skills (
        name TEXT PRIMARY KEY,
        description TEXT NOT NULL,
        content TEXT NOT NULL,
        disable_model_invocation INTEGER NOT NULL DEFAULT 1,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO schema_meta(key, value) VALUES ('schema_version', '1');
      INSERT INTO schema_meta(key, value) VALUES ('created_by', 'dsh-copilot-memory');
    `,
  },
  {
    version: 2,
    sql: `
      ALTER TABLE evidence ADD COLUMN scope_type TEXT NOT NULL DEFAULT 'session';
      ALTER TABLE evidence ADD COLUMN scope_id TEXT NOT NULL DEFAULT '';
      UPDATE evidence SET
        scope_type = COALESCE(
          (SELECT c.scope_type FROM commitments c WHERE c.evidence_id = evidence.id LIMIT 1),
          CASE WHEN evidence.source_session_id IS NOT NULL THEN 'session' ELSE 'user' END
        ),
        scope_id = COALESCE(
          (SELECT c.scope_id FROM commitments c WHERE c.evidence_id = evidence.id LIMIT 1),
          evidence.source_session_id,
          'owner'
        );
      CREATE INDEX idx_evidence_scope ON evidence(scope_type, scope_id);
    `,
  },
  {
    version: 3,
    sql: `
      ALTER TABLE commitments ADD COLUMN predicate TEXT;
      ALTER TABLE commitments ADD COLUMN policy_id TEXT;
      ALTER TABLE commitments ADD COLUMN sensitivity TEXT NOT NULL DEFAULT 'normal';
      ALTER TABLE commitments ADD COLUMN retention_status TEXT NOT NULL DEFAULT 'active';
      ALTER TABLE commitments ADD COLUMN retention_policy TEXT;
      ALTER TABLE commitments ADD COLUMN derivation_json TEXT;
      ALTER TABLE commitment_revisions ADD COLUMN policy_id TEXT;
      ALTER TABLE commitment_revisions ADD COLUMN decision_code TEXT;
      ALTER TABLE commitment_revisions ADD COLUMN details_json TEXT;
      CREATE TABLE commitment_evidence (
        commitment_id TEXT NOT NULL REFERENCES commitments(id),
        evidence_id TEXT NOT NULL REFERENCES evidence(id),
        relation TEXT NOT NULL,
        linked_at TEXT NOT NULL,
        PRIMARY KEY (commitment_id, evidence_id)
      );
      INSERT INTO commitment_evidence(commitment_id, evidence_id, relation, linked_at)
        SELECT id, evidence_id, 'primary', recorded_at FROM commitments WHERE evidence_id IS NOT NULL;
      CREATE INDEX idx_commitment_evidence_evidence ON commitment_evidence(evidence_id);
    `,
  },
];

export interface EvidenceRow {
  readonly id: string;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly source_kind: string;
  readonly source_session_id: string | null;
  readonly source_event_seq: number | null;
  readonly source_message_id: string | null;
  readonly source_ref: string;
  readonly excerpt: string;
  readonly content_hash: string;
  readonly occurred_at: string | null;
  readonly recorded_at: string;
  readonly source_trust: string;
  readonly sensitivity: string;
  readonly retention_status: string;
  readonly created_at: string;
}

export interface CommitmentRow {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly content: string;
  readonly excerpt: string;
  readonly content_hash: string;
  readonly evidence_id: string | null;
  readonly source_trust: string;
  readonly policy_version: string;
  readonly generator_version: string;
  readonly confidence: number | null;
  readonly entrenchment: number | null;
  readonly salience: number | null;
  readonly user_confirmed: number;
  readonly valid_from: string | null;
  readonly valid_to: string | null;
  readonly asserted_at: string;
  readonly recorded_at: string;
  readonly updated_at: string;
  readonly supersedes_id: string | null;
  readonly superseded_by_id: string | null;
  readonly reason: string | null;
  readonly predicate: string | null;
  readonly policy_id: string | null;
  readonly sensitivity: string;
  readonly retention_status: string;
  readonly retention_policy: string | null;
  readonly derivation_json: string | null;
}

export interface RevisionRow {
  readonly id: number;
  readonly commitment_id: string;
  readonly revision: number;
  readonly from_status: string | null;
  readonly to_status: string;
  readonly reason: string;
  readonly actor: string;
  readonly policy_version: string;
  readonly generator_version: string;
  readonly at: string;
  readonly snapshot_json: string;
  readonly policy_id: string | null;
  readonly decision_code: string | null;
  readonly details_json: string | null;
}

export interface SkillRow {
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly disable_model_invocation: number;
  readonly version: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export class MemoryLedger {
  readonly file: string;
  private readonly db: DatabaseSync;
  schemaVersion: number;

  constructor(file: string) {
    this.file = file;
    mkdirSync(dirname(file), { recursive: true });
    // allowExtension is required for the derived sqlite-vec index loaded by RetrievalIndex.
    this.db = new DatabaseSync(file, { allowExtension: true });
    try {
      this.db.exec('PRAGMA journal_mode = WAL');
      this.db.exec('PRAGMA synchronous = NORMAL');
      this.db.exec('PRAGMA foreign_keys = ON');
      this.db.exec('PRAGMA busy_timeout = 2000');
      this.schemaVersion = this.migrate();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private migrate(): number {
    const row = this.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    let version = typeof row?.user_version === 'number' ? row.user_version : 0;
    if (version > CURRENT_SCHEMA_VERSION) {
      throw new Error(`memory ledger schema version ${version} is newer than supported version ${CURRENT_SCHEMA_VERSION}`);
    }
    for (const migration of MIGRATIONS) {
      if (migration.version <= version) continue;
      this.transaction(() => {
        this.db.exec(migration.sql);
        this.db.exec(`PRAGMA user_version = ${migration.version}`);
      });
      version = migration.version;
    }
    this.schemaVersion = version;
    return version;
  }

  close(): void {
    this.db.close();
  }

  /** Internal low-level handle for derived-index modules; not exposed to plugin callers. */
  database(): DatabaseSync {
    return this.db;
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw error;
    }
  }

  findEvidenceBySource(sessionId: string, seq: number, messageId: string): EvidenceRow | undefined {
    return this.db.prepare(
      'SELECT * FROM evidence WHERE source_session_id = ? AND source_event_seq = ? AND source_message_id = ?',
    ).get(sessionId, seq, messageId) as EvidenceRow | undefined;
  }

  insertEvidence(row: EvidenceRow): void {
    this.db.prepare(`
      INSERT INTO evidence(
        id, scope_type, scope_id, source_kind, source_session_id, source_event_seq, source_message_id, source_ref,
        excerpt, content_hash, occurred_at, recorded_at, source_trust, sensitivity, retention_status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.scope_type, row.scope_id, row.source_kind, row.source_session_id, row.source_event_seq, row.source_message_id,
      row.source_ref, row.excerpt, row.content_hash, row.occurred_at, row.recorded_at, row.source_trust,
      row.sensitivity, row.retention_status, row.created_at,
    );
  }

  getEvidence(id: string): EvidenceRow | undefined {
    return this.db.prepare('SELECT * FROM evidence WHERE id = ?').get(id) as EvidenceRow | undefined;
  }

  insertCommitment(row: CommitmentRow): void {
    this.db.prepare(`
      INSERT INTO commitments(
        id, kind, status, scope_type, scope_id, content, excerpt, content_hash, evidence_id,
        source_trust, policy_version, generator_version, confidence, entrenchment, salience,
        user_confirmed, valid_from, valid_to, asserted_at, recorded_at, updated_at,
        supersedes_id, superseded_by_id, reason, predicate, policy_id, sensitivity,
        retention_status, retention_policy, derivation_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.kind, row.status, row.scope_type, row.scope_id, row.content, row.excerpt, row.content_hash,
      row.evidence_id, row.source_trust, row.policy_version, row.generator_version, row.confidence,
      row.entrenchment, row.salience, row.user_confirmed, row.valid_from, row.valid_to, row.asserted_at,
      row.recorded_at, row.updated_at, row.supersedes_id, row.superseded_by_id, row.reason,
      row.predicate, row.policy_id, row.sensitivity, row.retention_status, row.retention_policy,
      row.derivation_json,
    );
  }

  getCommitment(id: string): CommitmentRow | undefined {
    return this.db.prepare('SELECT * FROM commitments WHERE id = ?').get(id) as CommitmentRow | undefined;
  }

  listCommitments(): CommitmentRow[] {
    return this.db.prepare('SELECT * FROM commitments ORDER BY updated_at DESC, id ASC').all() as unknown as CommitmentRow[];
  }

  listCommitmentsByStatus(status: MemoryStatus): CommitmentRow[] {
    return this.db.prepare('SELECT * FROM commitments WHERE status = ? ORDER BY updated_at DESC, id ASC').all(status) as unknown as CommitmentRow[];
  }

  updateCommitmentStatus(id: string, status: MemoryStatus, updatedAt: string, userConfirmed: boolean): void {
    this.db.prepare(
      'UPDATE commitments SET status = ?, updated_at = ?, user_confirmed = ? WHERE id = ?',
    ).run(status, updatedAt, userConfirmed ? 1 : 0, id);
  }

  markCommitmentSuperseded(id: string, supersededById: string, updatedAt: string): void {
    this.db.prepare(
      'UPDATE commitments SET status = ?, superseded_by_id = ?, updated_at = ? WHERE id = ?',
    ).run('superseded', supersededById, updatedAt, id);
  }

  /** Close the validity interval of a temporal update without rewriting its content or status. */
  closeCommitmentValidity(id: string, validTo: string, updatedAt: string): void {
    this.db.prepare(
      'UPDATE commitments SET valid_to = ?, updated_at = ? WHERE id = ?',
    ).run(validTo, updatedAt, id);
  }

  insertCommitmentEvidence(commitmentId: string, evidenceId: string, relation: string, linkedAt: string): void {
    this.db.prepare(`
      INSERT OR IGNORE INTO commitment_evidence(commitment_id, evidence_id, relation, linked_at)
      VALUES (?, ?, ?, ?)
    `).run(commitmentId, evidenceId, relation, linkedAt);
  }

  listCommitmentEvidence(commitmentId: string): (EvidenceRow & { relation: string })[] {
    return this.db.prepare(`
      SELECT e.*, ce.relation AS relation
      FROM commitment_evidence ce JOIN evidence e ON e.id = ce.evidence_id
      WHERE ce.commitment_id = ?
      ORDER BY CASE ce.relation WHEN 'primary' THEN 0 ELSE 1 END, ce.linked_at ASC, e.id ASC
    `).all(commitmentId) as unknown as (EvidenceRow & { relation: string })[];
  }

  listRevisions(commitmentId: string): RevisionRow[] {
    return this.db.prepare(
      'SELECT * FROM commitment_revisions WHERE commitment_id = ? ORDER BY revision ASC',
    ).all(commitmentId) as unknown as RevisionRow[];
  }

  insertRevision(row: Omit<RevisionRow, 'id'>): void {
    this.db.prepare(`
      INSERT INTO commitment_revisions(
        commitment_id, revision, from_status, to_status, reason, actor, policy_version,
        generator_version, at, snapshot_json, policy_id, decision_code, details_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.commitment_id, row.revision, row.from_status, row.to_status, row.reason, row.actor,
      row.policy_version, row.generator_version, row.at, row.snapshot_json,
      row.policy_id, row.decision_code, row.details_json,
    );
  }

  getExtractionRun(runKey: string): { run_key: string } | undefined {
    return this.db.prepare('SELECT run_key FROM extraction_runs WHERE run_key = ?').get(runKey) as { run_key: string } | undefined;
  }

  insertExtractionRun(runKey: string, sessionId: string, turn: number, createdAt: string, evidenceCount: number, candidateCount: number): void {
    this.db.prepare(`
      INSERT INTO extraction_runs(run_key, session_id, turn, status, created_at, evidence_count, candidate_count)
      VALUES (?, ?, ?, 'completed', ?, ?, ?)
    `).run(runKey, sessionId, turn, createdAt, evidenceCount, candidateCount);
  }

  countCommitments(): { active: number; candidate: number; total: number } {
    const rows = this.db.prepare('SELECT status, COUNT(*) AS n FROM commitments GROUP BY status').all() as unknown as { status: string; n: number }[];
    let active = 0;
    let candidate = 0;
    let total = 0;
    for (const row of rows) {
      total += row.n;
      if (row.status === 'active') active += row.n;
      if (row.status === 'candidate') candidate += row.n;
    }
    return { active, candidate, total };
  }

  listSkills(): SkillRow[] {
    return this.db.prepare('SELECT * FROM memory_skills ORDER BY name ASC').all() as unknown as SkillRow[];
  }

  getSkill(name: string): SkillRow | undefined {
    return this.db.prepare('SELECT * FROM memory_skills WHERE name = ?').get(name) as SkillRow | undefined;
  }

  upsertSkill(row: SkillRow): void {
    this.db.prepare(`
      INSERT INTO memory_skills(name, description, content, disable_model_invocation, version, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        description = excluded.description,
        content = excluded.content,
        disable_model_invocation = excluded.disable_model_invocation,
        version = memory_skills.version + 1,
        updated_at = excluded.updated_at
    `).run(
      row.name, row.description, row.content, row.disable_model_invocation, row.version, row.created_at, row.updated_at,
    );
  }

  deleteSkill(name: string): boolean {
    const result = this.db.prepare('DELETE FROM memory_skills WHERE name = ?').run(name);
    return Number(result.changes) > 0;
  }

  countSkills(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM memory_skills').get() as { n: number };
    return row.n;
  }
}

export type { MemoryKind };
