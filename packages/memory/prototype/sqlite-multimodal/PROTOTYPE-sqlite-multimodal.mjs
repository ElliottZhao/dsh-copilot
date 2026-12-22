// THROWAWAY PROTOTYPE — NOT PRODUCTION CODE
// Question: Can ONE SQLite file on the DSH Electron runtime hold evidence/commitments,
// FTS5 full-text search, sqlite-vec KNN vectors, graph edges + recursive CTE, and support
// WAL/transactions/rollback/delete/reopen without a server or a separate graph database?
// Run: node PROTOTYPE-sqlite-multimodal.mjs
// Evidence: prints the full observable state after each step; no persistence survives a rerun.
// The database file is explicitly named PROTOTYPE-WIPE-ME.sqlite and is deleted at startup.

import { DatabaseSync } from 'node:sqlite';
import * as sqliteVec from 'sqlite-vec';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dbFile = path.join(here, 'PROTOTYPE-WIPE-ME.sqlite');
for (const suffix of ['', '-wal', '-shm']) {
  const file = dbFile + suffix;
  if (fs.existsSync(file)) fs.rmSync(file);
}

const observations = [];
function observe(label, value) {
  observations.push({ label, value });
  console.log('\n[' + label + ']');
  console.dir(value, { depth: null, colors: false });
}
function must(label, condition, detail) {
  const ok = Boolean(condition);
  observe('CHECK ' + label, { ok, detail });
  if (!ok) throw new Error('Prototype check failed: ' + label);
}

const runtime = {
  node: process.versions.node,
  electron: process.versions.electron || null,
  napi: process.versions.napi,
  modules: process.versions.modules,
  platform: process.platform,
  arch: process.arch,
  sqliteVecPath: sqliteVec.getLoadablePath(),
};
observe('runtime', runtime);
observe('prototype database (throwaway)', { file: dbFile, policy: 'deleted at every startup; safe to wipe' });

// First, can sqlite-vec actually load into node:sqlite in this runtime?
let db = new DatabaseSync(dbFile, { allowExtension: true });
sqliteVec.load(db);
const version = db.prepare('select sqlite_version() as sqlite, vec_version() as vec').get();
observe('extensions loaded', version);

db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA synchronous = NORMAL');
db.exec('PRAGMA foreign_keys = ON');
observe('database state', {
  journal_mode: db.prepare('pragma journal_mode').get().journal_mode,
  foreign_keys: db.prepare('pragma foreign_keys').get().foreign_keys,
});

// One file: relational ledger + FTS5 + vec0 + graph edges.
db.exec([
  'CREATE TABLE evidence (id TEXT PRIMARY KEY, source_kind TEXT NOT NULL, source_ref TEXT NOT NULL, excerpt TEXT NOT NULL, recorded_at TEXT NOT NULL);',
  'CREATE TABLE commitments (id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL, subject_id TEXT NOT NULL, predicate TEXT NOT NULL, value_text TEXT NOT NULL, status TEXT NOT NULL, evidence_id TEXT NOT NULL REFERENCES evidence(id), valid_from TEXT, valid_to TEXT);',
  'CREATE TABLE edges (src_id TEXT NOT NULL, rel TEXT NOT NULL, dst_id TEXT NOT NULL, weight REAL NOT NULL DEFAULT 1.0, PRIMARY KEY (src_id, rel, dst_id));',
  'CREATE INDEX idx_edges_src ON edges(src_id, rel);',
  'CREATE INDEX idx_edges_dst ON edges(dst_id, rel);',
  'CREATE VIRTUAL TABLE commitments_fts USING fts5(commitment_id UNINDEXED, text);',
  'CREATE VIRTUAL TABLE commitment_vecs USING vec0(embedding float[8]);'
].join(' '));
observe('schema objects', db.prepare("select type, name from sqlite_master where name not like 'sqlite_%' order by type, name").all());

const evidence = [
  ['ev_user_1', 'user_statement', 'session:s1#seq1', '这个项目用 pnpm@12，TypeScript strict。', '2026-12-22T10:00:00Z'],
  ['ev_tool_1', 'tool_result', 'package.json:packageManager', 'packageManager=pnpm@12; tests run with pnpm test.', '2026-12-22T10:01:00Z'],
  ['ev_user_2', 'user_statement', 'session:s1#seq9', '回答先给结论，测试优先于速度。', '2026-12-22T10:05:00Z']
];
const commitments = [
  ['clm_pm', 'fact', 'project:demo', 'project:demo', 'package_manager', 'pnpm@12', 'active', 'ev_tool_1', '2026-12-01T00:00:00Z', null],
  ['clm_style', 'preference', 'user:owner', 'user:owner', 'answer_style', 'conclusion-first', 'active', 'ev_user_2', null, null],
  ['clm_old', 'preference', 'project:demo', 'project:demo', 'package_manager', 'npm', 'superseded', 'ev_user_1', '2025-01-01T00:00:00Z', '2026-12-01T00:00:00Z']
];
// Synthetic 8-d vectors only for mechanics; not semantic embeddings.
const vectorByRowid = new Map([
  [1, '[1,0,0,0,0,0,0,0]'],
  [2, '[0,1,0,0,0,0,0,0]'],
  [3, '[0.8,0.2,0,0,0,0,0,0]']
]);
const ftsText = new Map([
  ['clm_pm', 'package manager pnpm toolchain rollback'],
  ['clm_style', 'answer preference conclusion first tests'],
  ['clm_old', 'old package manager npm historical']
]);

db.exec('BEGIN IMMEDIATE');
try {
  const insEv = db.prepare('insert into evidence(id, source_kind, source_ref, excerpt, recorded_at) values (?, ?, ?, ?, ?)');
  for (const row of evidence) insEv.run(...row);
  const insClm = db.prepare('insert into commitments(id, kind, scope, subject_id, predicate, value_text, status, evidence_id, valid_from, valid_to) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const insFts = db.prepare('insert into commitments_fts(commitment_id, text) values (?, ?)');
  const insVec = db.prepare('insert into commitment_vecs(rowid, embedding) values (?, ?)');
  commitments.forEach((row, index) => {
    insClm.run(...row);
    insFts.run(row[0], ftsText.get(row[0]));
    // node:sqlite binds JS number parameters as float-compatible values; vec0 requires an INTEGER rowid. BigInt is required here.
    insVec.run(BigInt(index + 1), vectorByRowid.get(index + 1));
  });
  const insEdge = db.prepare('insert into edges(src_id, rel, dst_id, weight) values (?, ?, ?, ?)');
  for (const row of [
    ['project:demo', 'contains', 'module:memory', 1.0],
    ['module:memory', 'depends_on', 'module:recall', 1.0],
    ['module:recall', 'fixes', 'issue:42', 1.0],
    ['issue:42', 'affects', 'module:memory', 1.0],
    ['module:recall', 'tested_by', 'test:fts', 1.0]
  ]) insEdge.run(...row);
  db.exec('COMMIT');
} catch (error) {
  db.exec('ROLLBACK');
  throw error;
}
observe('after seed', {
  evidence: db.prepare('select count(*) as n from evidence').get().n,
  commitments: db.prepare('select count(*) as n from commitments').get().n,
  fts: db.prepare('select count(*) as n from commitments_fts').get().n,
  vectors: db.prepare('select count(*) as n from commitment_vecs').get().n,
  edges: db.prepare('select count(*) as n from edges').get().n
});

const ftsRows = db.prepare("select commitment_id, rank from commitments_fts where commitments_fts match ? order by rank").all('rollback');
observe('FTS5 query rollback', ftsRows);
must('FTS5 finds clm_pm', ftsRows.length === 1 && ftsRows[0].commitment_id === 'clm_pm', ftsRows);

const queryVec = '[0.95,0.05,0,0,0,0,0,0]';
const knn = db.prepare('select rowid as claim_rowid, distance from commitment_vecs where embedding match ? order by distance limit 3').all(queryVec);
observe('vec0 KNN top 3', knn);
must('vec0 nearest is rowid 1', knn.length === 3 && knn[0].claim_rowid === 1, knn);

const graphRows = db.prepare([
  'with recursive traverse(id, depth, path) as (',
  '  select ?, 0, ?',
  '  union all',
  "  select e.dst_id, t.depth + 1, t.path || ',' || e.dst_id",
  '  from traverse t join edges e on e.src_id = t.id',
  "  where t.depth < 4 and e.rel in ('contains','depends_on','fixes') and instr(t.path || ',', ',' || e.dst_id || ',') = 0",
  ')',
  "select id, depth, path from traverse where depth > 0 order by depth, id"
].join(' ')).all('project:demo', 'project:demo');
observe('recursive CTE graph traversal (cycle stopped by path guard)', graphRows);
must('graph reaches issue:42 via module dependencies at depth 3', graphRows.some((r) => r.id === 'issue:42' && r.depth === 3), graphRows);

// Does rollback actually undo FTS5 + vec0 + relational writes together?
db.exec('BEGIN IMMEDIATE');
try {
  db.prepare('insert into evidence(id, source_kind, source_ref, excerpt, recorded_at) values (?, ?, ?, ?, ?)').run('ev_rollback', 'test', 'rollback', 'temporary', '2026-12-22T10:10:00Z');
  db.prepare('insert into commitments(id, kind, scope, subject_id, predicate, value_text, status, evidence_id) values (?, ?, ?, ?, ?, ?, ?, ?)').run('clm_rollback', 'fact', 'project:demo', 'project:demo', 'tmp', 'temporary', 'candidate', 'ev_rollback');
  db.prepare('insert into commitments_fts(commitment_id, text) values (?, ?)').run('clm_rollback', 'temporary rollback probe');
  db.prepare('insert into commitment_vecs(rowid, embedding) values (?, ?)').run(4n, '[0,0,0,0,0,0,0,1]');
  db.exec('ROLLBACK');
} catch (error) {
  try { db.exec('ROLLBACK'); } catch {}
  observe('transaction rollback error', { name: error.name, code: error.code, message: error.message });
  throw error;
}
const rollbackState = {
  commitment: db.prepare("select count(*) as n from commitments where id = 'clm_rollback'").get().n,
  fts: db.prepare("select count(*) as n from commitments_fts where commitment_id = 'clm_rollback'").get().n,
  vec: db.prepare('select count(*) as n from commitment_vecs').get().n
};
observe('after ROLLBACK', rollbackState);
must('rollback removes relational, FTS and vec rows', rollbackState.commitment === 0 && rollbackState.fts === 0 && rollbackState.vec === 3, rollbackState);

// Delete one commitment from all three representations in one transaction.
const delVecRowid = BigInt(db.prepare("select rowid as rid from commitment_vecs where rowid = 3").get().rid);
db.exec('BEGIN IMMEDIATE');
try {
  db.prepare("delete from commitments where id = 'clm_old'").run();
  db.prepare("delete from commitments_fts where commitment_id = 'clm_old'").run();
  db.prepare('delete from commitment_vecs where rowid = ?').run(delVecRowid);
  db.prepare("delete from evidence where id = 'ev_user_1'").run();
  db.exec('COMMIT');
} catch (error) {
  try { db.exec('ROLLBACK'); } catch {}
  throw error;
}
const afterDelete = {
  commitments: db.prepare('select id, status from commitments order by id').all(),
  fts_old: db.prepare("select count(*) as n from commitments_fts where commitment_id = 'clm_old'").get().n,
  vectors: db.prepare('select rowid as rid from commitment_vecs order by rowid').all(),
  edges: db.prepare('select count(*) as n from edges').get().n
};
observe('after delete cascade', afterDelete);
must('delete cleared commitment/FTS/vector and left edges', afterDelete.fts_old === 0 && afterDelete.vectors.length === 2 && afterDelete.edges === 5, afterDelete);

// Close and reopen: does the single file + WAL survive, and can vec0 query again?
db.close();
const filesBeforeReopen = Object.fromEntries(['', '-wal', '-shm'].map((suffix) => [path.basename(dbFile + suffix), fs.existsSync(dbFile + suffix) ? fs.statSync(dbFile + suffix).size : null]));
observe('files after close', filesBeforeReopen);
db = new DatabaseSync(dbFile, { allowExtension: true });
sqliteVec.load(db);
const afterReopen = {
  commitments: db.prepare('select id, kind, value_text, status from commitments order by id').all(),
  fts_hits: db.prepare("select commitment_id from commitments_fts where commitments_fts match ? order by rank").all('pnpm'),
  knn: db.prepare('select rowid as claim_rowid, distance from commitment_vecs where embedding match ? order by distance limit 2').all(queryVec),
  graph: db.prepare('select count(*) as n from edges').get().n
};
observe('after reopen (WAL persisted, sqlite-vec reloaded)', afterReopen);
must('reopen preserves commitments', afterReopen.commitments.length === 2, afterReopen.commitments);
must('reopen FTS and vec0 queries still work', afterReopen.fts_hits.length === 1 && afterReopen.knn.length === 2, afterReopen);
db.close();

// Final artifact sizes for the scratch DB (still SAFE TO WIPE).
const finalFiles = Object.fromEntries(['', '-wal', '-shm'].map((suffix) => [path.basename(dbFile + suffix), fs.existsSync(dbFile + suffix) ? fs.statSync(dbFile + suffix).size : null]));
observe('final scratch artifacts', finalFiles);
observe('VERDICT', {
  question: 'Can ONE SQLite file on this runtime hold relational ledger + FTS5 + sqlite-vec + graph edges/CTE with working WAL/rollback/delete/reopen?',
  answer: 'YES on this run',
  runtimeNode: runtime.node,
  electron: runtime.electron,
  sqlite: version.sqlite,
  sqliteVec: version.vec,
  checksPassed: observations.filter((o) => o.label.startsWith('CHECK ')).length
});
console.log('\nPROTOTYPE COMPLETE — scratch DB is PROTOTYPE-WIPE-ME.sqlite and safe to delete.');
