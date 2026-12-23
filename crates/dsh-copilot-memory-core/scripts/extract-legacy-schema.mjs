/** One-off migration snapshot generator: copies the legacy TS v1-v10 schema DDL into the Rust crate.
 * Run from the repo with: node crates/dsh-copilot-memory-core/scripts/extract-legacy-schema.mjs
 * The generated files are committed; this script is provenance only and is deleted when legacy TS is removed. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const crate = join(here, '..');
const repo = join(crate, '..', '..');
const src = join(repo, 'packages', 'memory', 'src');
const out = join(crate, 'src', 'schema');
mkdirSync(out, { recursive: true });

const ledgerSource = readFileSync(join(src, 'ledger.ts'), 'utf8');
const migrationPattern = /version:\s*(\d+),\s*\n\s*name:\s*'([^']+)',\s*\n\s*sql:\s*`([\s\S]*?)`,/g;
const legacy = [];
for (const match of ledgerSource.matchAll(migrationPattern)) {
  legacy.push({ version: Number(match[1]), name: match[2], sql: match[3] });
}
if (legacy.length !== 9) throw new Error('expected v1-v9 migrations, got ' + legacy.length);
for (const [index, entry] of legacy.entries()) {
  if (entry.version !== index + 1) throw new Error('migration order is not contiguous');
  if (entry.sql.includes('${')) throw new Error('unexpected interpolation in v' + entry.version);
  writeFileSync(join(out, 'v' + entry.version + '.sql'), entry.sql);
}

const v10Modules = ['evaluation-schema','records-schema','recall-credit-schema','decision-schema','reflection-schema','observations-pages-schema','promotion-policy-schema','verification-schema','correct-forget-schema','entities-conflicts-schema','procedural-skills-schema','world-model-schema','views-control-schema','team-acl-schema','media-ref-schema','ops-schema'];
const legacyBridge = [
  '',
  'CREATE TABLE IF NOT EXISTS legacy_record_bridge (',
  '  commitment_id TEXT PRIMARY KEY,',
  '  logical_id TEXT NOT NULL,',
  '  created_at TEXT NOT NULL,',
  '  sensitivity TEXT NOT NULL DEFAULT \'normal\',',
  '  retention_policy TEXT NOT NULL DEFAULT \'state\'',
  ');',
  '',
].join('\n');
const blocks = [legacyBridge];
for (const name of v10Modules) {
  const exported = 'SCHEMA_V10_SQL';
  const constantName = name.split('-').map((part) => part[0].toUpperCase() + part.slice(1)).join('').replace('Acl', 'Acl');
  // Import the module namespace to avoid guessing exported identifier casing.
  const mod = await import(pathToFileURL(join(src, name + '.ts')).href);
  const entry = Object.entries(mod).find(([key, value]) => key.endsWith('_SCHEMA_V10_SQL') && typeof value === 'string' && value.includes('CREATE'));
  if (!entry) throw new Error('missing v10 DDL export in ' + name);
  blocks.push(entry[1]);
}
const v10 = blocks.join('\n');
writeFileSync(join(out, 'v10.sql'), v10);

const complianceModule = await import(pathToFileURL(join(src, 'compliance-schema.ts')).href);
const compliance = complianceModule.COMPLIANCE_COLUMN_DEFINITIONS;
if (!Array.isArray(compliance) || compliance.length === 0) throw new Error('missing compliance column definitions');

const tablePattern = /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([A-Za-z_][A-Za-z0-9_]*)/giu;
const indexPattern = /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)/giu;
const tables = [...v10.matchAll(tablePattern)].map((match) => match[1]);
const indexes = [...v10.matchAll(indexPattern)].map((match) => match[1]);
if (tables.length < 50 || indexes.length < 50) throw new Error('unexpected v10 DDL snapshot size');

const manifest = {
  currentSchemaVersion: 10,
  migrations: [...legacy.map(({ version, name }) => ({ version, name })), { version: 10, name: 'evaluation-shadow-and-context-records' }],
  v10Tables: tables,
  v10Indexes: indexes,
  complianceColumns: compliance.map(({ table, column, definition }) => ({ table, column, definition })),
};
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

console.log(JSON.stringify({ legacy: legacy.map((entry) => ({ version: entry.version, name: entry.name, bytes: entry.sql.length })), v10Bytes: v10.length, tables: tables.length, indexes: indexes.length, complianceColumns: compliance.length }, null, 2));
