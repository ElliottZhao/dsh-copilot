/**
 * Spec #37 / T17 (ticket #54) compliance DDL. Applied as part of the SINGLE v9->v10 migration in
 * ledger.ts and verified by its atomic completeness gate. Every P0 table added in v10 carries
 * `sensitivity` + `retention_policy`, including derived views and numeric audits.
 * No new schema version: CURRENT_SCHEMA_VERSION stays 10.
 */

/** Default retention class added when a v10 table did not declare one in its own DDL module. */
export const COMPLIANCE_TABLE_RETENTION_DEFAULTS: Readonly<Record<string, string>> = Object.freeze({
  goal_specs: 'evidence-30d',
  progress_states: 'evidence-30d',
  step_assessments: 'evidence-30d',
  trajectory_assessments: 'evidence-30d',
  task_outcomes: 'evidence-30d',
  strategy_assessments: 'evidence-30d',
  evaluation_runs: 'evidence-30d',
  eval_jobs: 'evidence-30d',
  inference_costs: 'evidence-30d',
  recall_events: 'evidence-30d',
  memory_use: 'evidence-30d',
  recall_attributions: 'evidence-30d',
  memory_credit: 'evidence-30d',
  counterfactual_runs: 'evidence-30d',
  decision_runs: 'evidence-30d',
  calibration_state: 'derived',
  promotion_evidence: 'evidence-30d',
  policy_decisions: 'evidence-30d',
  promotion_autonomy_state: 'state',
  clarification_gates: 'evidence-30d',
  memory_policy_legacy_audits: 'numeric-audit',
  verification_runs: 'evidence-30d',
  validation_contracts: 'evidence-30d',
  verification_scope_roots: 'indefinite',
  verification_skill_dependencies: 'evidence-30d',
  verification_revalidations: 'evidence-30d',
  verification_audit_events: 'evidence-30d',
  entity_aliases: 'evidence-30d',
  memory_entities: 'evidence-30d',
  entity_merge_events: 'evidence-30d',
  conflict_cases: 'evidence-30d',
  world_experiments: 'evidence-30d',
  task_experience_provenance: 'evidence-30d',
  memory_skill_trust: 'evidence-30d',
  memory_skill_sources: 'evidence-30d',
  memory_skill_versions: 'evidence-30d',
  memory_skill_deletion_audit: 'numeric-audit',
  world_predictions: 'world-model',
  world_calibration_state: 'derived',
  memory_meta: 'derived',
  page_revisions: 'evidence-30d',
  memory_record_privacy_audit: 'privacy-audit',
  memory_record_deletion_audit: 'numeric-audit',
  memory_controls: 'state',
  memory_control_audit: 'indefinite',
  memory_learning_aggregates: 'derived',
  // T16 P1: team ACL, multimodal MediaRef evidence and ops contracts (same single v10 migration).
  memory_spaces: 'state',
  memory_space_members: 'state',
  memory_space_audit: 'indefinite',
  media_refs: 'evidence-30d',
  memory_webhooks: 'state',
  memory_webhook_deliveries: 'evidence-30d',
});

export interface ComplianceColumnDefinition {
  readonly table: string;
  readonly column: string;
  readonly definition: string;
}

/** All compliance columns as structured definitions so the migrator can apply them idempotently. */
export const COMPLIANCE_COLUMN_DEFINITIONS: readonly ComplianceColumnDefinition[] = Object.freeze([
  ...Object.entries(COMPLIANCE_TABLE_RETENTION_DEFAULTS).flatMap(([table, retention]) => [
    { table, column: 'sensitivity', definition: "TEXT NOT NULL DEFAULT 'normal'" },
    { table, column: 'retention_policy', definition: "TEXT NOT NULL DEFAULT '" + retention + "'" },
  ]),
  { table: 'memory_records', column: 'retention_policy', definition: "TEXT NOT NULL DEFAULT 'evidence-30d'" },
  { table: 'memory_record_privacy_audit', column: 'target_table', definition: 'TEXT' },
]);

/** All tables (created earlier in the same v10 migration) that need the compliance columns. */
export const COMPLIANCE_SCHEMA_TABLES: readonly string[] = Object.freeze(Object.keys(COMPLIANCE_TABLE_RETENTION_DEFAULTS));

/** Documentation/verification form of the compliance DDL (the migrator applies the structured list). */
export const COMPLIANCE_SCHEMA_V10_SQL = COMPLIANCE_COLUMN_DEFINITIONS
  .map((entry) => 'ALTER TABLE ' + entry.table + ' ADD COLUMN ' + entry.column + ' ' + entry.definition + ';')
  .join('\n');
