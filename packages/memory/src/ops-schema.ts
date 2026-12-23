/** Spec #37 T16 (ticket #53) P1 operations DDL: content-free webhook subscriptions and deliveries. */
export const OPS_SCHEMA_V10_SQL = `
      CREATE TABLE IF NOT EXISTS memory_webhooks (
        id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        events_json TEXT NOT NULL DEFAULT '[]',
        active INTEGER NOT NULL DEFAULT 1,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sensitivity TEXT NOT NULL DEFAULT 'normal',
        retention_policy TEXT NOT NULL DEFAULT 'state'
      );
      CREATE INDEX IF NOT EXISTS idx_memory_webhooks_active ON memory_webhooks(active, created_at);
      CREATE TABLE IF NOT EXISTS memory_webhook_deliveries (
        id TEXT PRIMARY KEY,
        webhook_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_status_code INTEGER,
        error_code TEXT,
        created_at TEXT NOT NULL,
        delivered_at TEXT,
        sensitivity TEXT NOT NULL DEFAULT 'normal',
        retention_policy TEXT NOT NULL DEFAULT 'evidence-30d'
      );
      CREATE INDEX IF NOT EXISTS idx_memory_webhook_deliveries_status ON memory_webhook_deliveries(status, created_at);
    `;
