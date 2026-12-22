#!/usr/bin/env node
/**
 * Repeatable sqlite-vec native DLL lifecycle probe. It never modifies installed dependencies:
 * production loading/closing is observed through MemoryLedger + RetrievalIndex, while lock behavior
 * is exercised on a temporary copy of vec0.dll. Output is content-free JSON (booleans, versions,
 * byte size and error codes only; no paths). Run after `pnpm --filter dsh-copilot-memory build`.
 */
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MemoryLedger } from '../dist/ledger.js';
import { RetrievalIndex } from '../dist/retrieval.js';
import { getLedgerDatabase } from '../dist/ledger-database.js';

const jsonOutput = process.argv.includes('--json');
const require = createRequire(new URL('../package.json', import.meta.url));
const sqliteVec = require('sqlite-vec');
const packageDll = sqliteVec.getLoadablePath();
const vecVersion = JSON.parse(readFileSync(join(dirname(require.resolve('sqlite-vec')), 'package.json'), 'utf8')).version;
const temp = mkdtempSync(join(tmpdir(), 'dsh-memory-dll-lifecycle-'));
const report = {
  platform: process.platform,
  arch: process.arch,
  nodeVersion: process.version,
  sqliteVecVersion: vecVersion,
  dllBytes: statSync(packageDll).size,
  productionLoad: { vectorAvailable: false, processListsDll: false, extensionVersion: null },
  productionClose: { unloadedFromProcess: false },
  copyLoad: { loaded: false, processListsDll: false, extensionVersion: null },
  whileLoaded: {
    overwrite: { ok: false, code: null },
    unlink: { ok: false, code: null },
    renameAllowed: null,
    versionAfterRename: null,
    restoredName: null,
  },
  afterClose: { unloadedFromProcess: false, overwrite: { ok: false, code: null } },
  reopen: { loaded: false, extensionVersion: null },
  ok: false,
};

function attr(value) { return value === null || value === undefined ? 'unknown' : String(value); }
function attempt(fn) {
  try { fn(); return { ok: true, code: null }; }
  catch (error) { return { ok: false, code: attr(error && typeof error === 'object' ? error.code : null) }; }
}
function loadedVecPaths() {
  try {
    const reportData = process.report.getReport();
    return (reportData.sharedObjects ?? []).filter((entry) => /vec0\.dll$/iu.test(String(entry)));
  } catch { return []; }
}
function version(db) {
  const row = db.prepare('SELECT vec_version() AS version').get();
  return row && typeof row.version === 'string' ? row.version : null;
}

try {
  // 1. The real production path loads/closes the installed extension only through the ledger lifecycle.
  const productionLedger = new MemoryLedger(join(temp, 'production.sqlite'));
  try {
    const retrieval = new RetrievalIndex(productionLedger);
    report.productionLoad.vectorAvailable = retrieval.vectorAvailable;
    report.productionLoad.processListsDll = loadedVecPaths().length > 0;
    report.productionLoad.extensionVersion = version(getLedgerDatabase(productionLedger));
  } finally {
    productionLedger.close();
  }
  report.productionClose.unloadedFromProcess = loadedVecPaths().length === 0;

  // 2. Lock behavior is measured on a temporary copy so installed node_modules is never touched.
  const copyDir = join(temp, 'copy');
  mkdirSync(copyDir);
  const dll = join(copyDir, 'vec0.dll');
  copyFileSync(packageDll, dll);
  const db = new DatabaseSync(join(copyDir, 'copy.sqlite'), { allowExtension: true });
  try {
    db.loadExtension(dll);
    report.copyLoad = { loaded: true, processListsDll: loadedVecPaths().some((entry) => entry.toLowerCase().includes(copyDir.toLowerCase())), extensionVersion: version(db) };
    report.whileLoaded.overwrite = attempt(() => copyFileSync(packageDll, dll));
    report.whileLoaded.unlink = attempt(() => unlinkSync(dll));
    if (existsSync(dll)) {
      try {
        renameSync(dll, dll + '.loaded');
        report.whileLoaded.renameAllowed = true;
        report.whileLoaded.versionAfterRename = version(db);
        try { renameSync(dll + '.loaded', dll); report.whileLoaded.restoredName = true; }
        catch { report.whileLoaded.restoredName = false; }
      } catch (error) {
        report.whileLoaded.renameAllowed = false;
      }
    } else {
      report.whileLoaded.renameAllowed = null;
    }
  } finally {
    db.close();
  }
  report.afterClose.unloadedFromProcess = loadedVecPaths().length === 0;
  report.afterClose.overwrite = attempt(() => copyFileSync(packageDll, dll));
  if (existsSync(dll)) {
    const reopened = new DatabaseSync(join(copyDir, 'copy.sqlite'), { allowExtension: true });
    try {
      reopened.loadExtension(dll);
      report.reopen = { loaded: true, extensionVersion: version(reopened) };
    } catch (error) {
      report.reopen = { loaded: false, extensionVersion: null };
    } finally {
      reopened.close();
    }
  }

  const baseOk = report.productionLoad.vectorAvailable === true
    && report.productionLoad.processListsDll === true
    && report.productionLoad.extensionVersion === 'v' + report.sqliteVecVersion
    && report.productionClose.unloadedFromProcess === true
    && report.copyLoad.loaded === true
    && report.copyLoad.extensionVersion === report.productionLoad.extensionVersion
    && report.afterClose.unloadedFromProcess === true
    && report.afterClose.overwrite.ok === true
    && report.reopen.loaded === true
    && report.reopen.extensionVersion === report.copyLoad.extensionVersion;
  const windowsLockOk = process.platform !== 'win32' || (
    report.whileLoaded.overwrite.ok === false
    && report.whileLoaded.unlink.ok === false
    && report.whileLoaded.renameAllowed === true
    && report.whileLoaded.versionAfterRename === report.copyLoad.extensionVersion
    && report.whileLoaded.restoredName === true
  );
  report.ok = baseOk && windowsLockOk;
} finally {
  try { rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* temp cleanup */ }
}

if (jsonOutput) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
else process.stdout.write('sqlite-vec DLL lifecycle: ok=' + report.ok + ', platform=' + report.platform + ', in-place overwrite blocked while loaded=' + !report.whileLoaded.overwrite.ok + ', unloaded after ledger close=' + report.productionClose.unloadedFromProcess + ', reopen=' + report.reopen.loaded + '\n');
process.exitCode = report.ok ? 0 : 1;
