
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
    