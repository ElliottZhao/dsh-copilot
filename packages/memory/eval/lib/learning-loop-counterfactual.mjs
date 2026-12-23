/** Offline-only counterfactual replay harness persisting counterfactual_runs with resetOK/replayOK safety boundaries. */
import { createHash } from 'node:crypto';
import { hostIssuedCaller } from '../../dist/caller.js';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { bootstrapMeanCI, estimateTokens, sha256Hex } from './learning-loop-stats.mjs';
import { createDeterministicIds, mountEvalMemory } from './doubles.mjs';
import { brandFixtureCallers } from './fixture-branding.mjs';

const HARNESS_VERSION = 'learning-loop-r0/1';
const FIXTURE_PATH = fileURLToPath(new URL('../fixtures/learning-loop.json', import.meta.url));

const TABLE_SQL = `CREATE TABLE IF NOT EXISTS counterfactual_runs (
  id TEXT PRIMARY KEY,
  targetMemoryVersion TEXT NOT NULL,
  taskId TEXT NOT NULL,
  checkpointRef TEXT NOT NULL,
  harnessVersion TEXT NOT NULL,
  policyConfigHash TEXT NOT NULL,
  modelVersion TEXT NOT NULL,
  seed INTEGER NOT NULL,
  replicates INTEGER NOT NULL,
  resetOK INTEGER NOT NULL,
  replayOK INTEGER NOT NULL,
  taskSnapshotHash TEXT NOT NULL,
  memorySnapshotHash TEXT NOT NULL,
  temperature REAL NOT NULL,
  toolSandbox TEXT NOT NULL,
  replayFailures INTEGER NOT NULL,
  outcomeDiff REAL,
  ci TEXT,
  writeFrozen INTEGER NOT NULL,
  estimand TEXT NOT NULL,
  design TEXT NOT NULL,
  effectEvidence TEXT NOT NULL,
  causal INTEGER NOT NULL,
  onlineUse TEXT NOT NULL,
  irreversibleActions INTEGER NOT NULL,
  replayAttempted INTEGER NOT NULL,
  snapshotRestored INTEGER NOT NULL,
  status TEXT NOT NULL,
  createdAt TEXT NOT NULL
)`;

const COLUMNS = [
  'id', 'targetMemoryVersion', 'taskId', 'checkpointRef', 'harnessVersion', 'policyConfigHash', 'modelVersion',
  'seed', 'replicates', 'resetOK', 'replayOK', 'taskSnapshotHash', 'memorySnapshotHash', 'temperature',
  'toolSandbox', 'replayFailures', 'outcomeDiff', 'ci', 'writeFrozen', 'estimand', 'design',
  'effectEvidence', 'causal', 'onlineUse', 'irreversibleActions', 'replayAttempted', 'snapshotRestored', 'status', 'createdAt',
];

function policyHash(fixture) {
  return sha256Hex({
    preregistration: fixture.preregistration,
    model: fixture.model,
    budget: fixture.budget,
    seed: fixture.seed,
    replicates: fixture.replicates,
  });
}

function memorySnapshotHash(fixture, caseEntry) {
  const memories = fixture.memories
    .filter((memory) => memory.seed === true || memory.id === caseEntry.targetMemoryId)
    .map((memory) => ({
      id: memory.id, logicalId: memory.logicalId, versionId: memory.versionId, kind: memory.kind,
      contentHash: sha256Hex(memory.content),
    }))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return sha256Hex({ memories, seed: fixture.seed });
}

function taskSnapshotHash(fixture, task, caseEntry) {
  return sha256Hex({
    taskId: task.id, task, repoId: task.repoId, commit: fixture.repos[task.repoId].commit,
    checkpointRef: caseEntry.checkpointRef, model: fixture.model, budget: fixture.budget, seed: fixture.seed,
  });
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function directoryHash(directory) {
  const entries = [];
  const walk = (current, prefix) => {
    const children = readdirSync(current, { withFileTypes: true }).sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const child of children) {
      const full = join(current, child.name);
      const relative = prefix ? `${prefix}/${child.name}` : child.name;
      if (child.isDirectory()) walk(full, relative);
      else entries.push(`${relative}:${sha256File(full)}`);
    }
  };
  walk(directory, '');
  return sha256Hex(entries.join('\n'));
}

function boundedContext(items, budget) {
  const selected = [];
  let usedTokens = 0;
  let usedChars = 0;
  for (const item of items) {
    const tokens = estimateTokens(item.text);
    if (usedTokens + tokens > budget.contextTokens || usedChars + item.text.length > budget.contextChars) break;
    selected.push({ ...item, tokens });
    usedTokens += tokens;
    usedChars += item.text.length;
  }
  return selected;
}

function solve(task, contextItems) {
  const texts = contextItems.map((item) => item.text);
  const misleading = typeof task.misleadingPhrase === 'string' && texts.some((text) => text.includes(task.misleadingPhrase));
  if (task.promptSufficient === true) return !misleading;
  return typeof task.requiredAnswerPhrase === 'string' && texts.some((text) => text.includes(task.requiredAnswerPhrase));
}

async function seedMemory(service, caller, memory) {
  const created = await service.rememberCandidate({ kind: memory.kind, content: memory.content, scope: memory.scope ?? 'user' }, caller);
  if (!created?.accepted || !created.record?.id) throw new Error(`counterfactual seed rejected for ${memory.id}`);
  const confirmed = await service.confirm(created.record.id, 'r0-eval-counterfactual-seed', caller, 'user');
  if (!confirmed?.ok) throw new Error(`counterfactual seed not activated for ${memory.id}`);
  return created.record.id;
}

function normalizedRow(row) {
  return {
    ...row,
    resetOK: row.resetOK === 1,
    replayOK: row.replayOK === 1,
    writeFrozen: row.writeFrozen === 1,
    causal: row.causal === 1,
    replayAttempted: row.replayAttempted === 1,
    snapshotRestored: row.snapshotRestored === 1,
    ci: row.ci === null ? null : JSON.parse(row.ci),
  };
}

export async function runOfflineCounterfactualHarness(options = {}) {
  const fixture = brandFixtureCallers(structuredClone(options.fixture ?? JSON.parse(readFileSync(options.fixturePath ?? FIXTURE_PATH, 'utf8'))));
  const harnessVersion = options.harnessVersion ?? HARNESS_VERSION;
  const policyConfigHash = options.policyConfigHash ?? policyHash(fixture);
  const clock = options.clock ?? { now: () => new Date(fixture.clock.start) };
  const ownsWorkDir = options.workDir === undefined;
  const workDir = options.workDir ?? mkdtempSync(join(tmpdir(), 'dsh-learning-loop-counterfactual-'));
  mkdirSync(workDir, { recursive: true });
  const dbPath = options.dbPath ?? join(workDir, 'counterfactual.sqlite');
  const bootstrap = fixture.preregistration.bootstrap;
  const seedMemories = fixture.memories.filter((memory) => memory.seed === true);
  const rows = [];
  try {
    let caseIndex = 0;
    for (const caseEntry of fixture.counterfactualCases ?? []) {
      const task = fixture.tasks.find((entry) => entry.id === caseEntry.taskId);
      if (task === undefined) throw new Error(`counterfactual task missing: ${caseEntry.taskId}`);
      const memory = fixture.memories.find((entry) => entry.id === caseEntry.targetMemoryId);
      const targetMemoryVersion = caseEntry.targetMemoryVersion ?? memory?.versionId;
      const mode = caseEntry.mode ?? 'safe';
      const replicates = caseEntry.replicates ?? fixture.replicates;
      const irreversibleActions = mode === 'irreversible' ? (caseEntry.irreversibleActions ?? 1) : 0;
      const taskHash = taskSnapshotHash(fixture, task, caseEntry);
      const memoryHash = memorySnapshotHash(fixture, caseEntry);
      const caseDir = join(workDir, `cf-${caseEntry.id}`);
      mkdirSync(caseDir, { recursive: true });
      let resetOK = false;
      let replayOK = false;
      let replayFailures = 0;
      let replayAttempted = false;
      let snapshotRestored = false;
      let outcomeDiff = null;
      let ci = null;
      let effectEvidence = 'observational';
      let causal = false;
      let design = 'offline-paired-ablation-inclusion';
      let status = 'completed';
      if (mode === 'irreversible') {
        // Irreversible actions are never replayed: observational only, never causal.
        status = 'blocked-by-safety';
        design = 'blocked-by-safety';
        effectEvidence = 'observational';
        causal = false;
        replayAttempted = false;
        resetOK = false;
        replayOK = false;
        snapshotRestored = false;
      } else {
        replayAttempted = true;
        const home = join(caseDir, 'memory');
        mkdirSync(home, { recursive: true });
        const mounted = await mountEvalMemory({
          home, clock, idGenerator: createDeterministicIds(),
          config: { externalInference: false, embeddingEnabled: false, rerankEnabled: false, recallEnabled: false, captureEnabled: false },
        });
        const caller = hostIssuedCaller({ userId: 'eval-owner', sessionId: 'eval-counterfactual' });
        const recordIds = new Map();
        for (const fixtureMemory of fixture.memories) {
          if (!(fixtureMemory.seed === true || fixtureMemory.id === caseEntry.targetMemoryId)) continue;
          const recordId = await seedMemory(mounted.service, caller, fixtureMemory);
          recordIds.set(fixtureMemory.id, recordId);
        }
        const memoryBeforeHash = sha256Hex(await mounted.service.exportMemories());
        const snapshotDir = join(caseDir, 'snapshot-workspace');
        mkdirSync(snapshotDir, { recursive: true });
        writeFileSync(join(snapshotDir, 'task-state.txt'), `taskSnapshotHash=${taskHash}\ncheckpoint=${caseEntry.checkpointRef}\n`, 'utf8');
        const runDir = join(caseDir, 'run-workspace');
        const diffs = [];
        let allRestored = true;
        try {
          for (let replicate = 1; replicate <= replicates; replicate += 1) {
            rmSync(runDir, { recursive: true, force: true });
            cpSync(snapshotDir, runDir, { recursive: true });
            const beforeHash = directoryHash(runDir);
            const failure = (caseEntry.replayFailurePlan ?? []).find((entry) => entry.replicate === replicate);
            let diff = 0;
            if (failure !== undefined) {
              replayFailures += 1;
            } else {
              const result = await mounted.service.search({ query: task.query, scope: 'user', limit: 8 }, caller);
              const targetRecordId = recordIds.get(caseEntry.targetMemoryId);
              const rawItems = result.items.map((record) => ({ recordId: record.id, text: record.content ?? record.excerpt ?? '' }));
              const withContext = boundedContext(rawItems, fixture.budget);
              const withoutContext = boundedContext(rawItems.filter((item) => item.recordId !== targetRecordId), fixture.budget);
              const outcomeWith = solve(task, withContext);
              const outcomeWithout = solve(task, withoutContext);
              diff = (outcomeWith ? 1 : 0) - (outcomeWithout ? 1 : 0);
              writeFileSync(join(runDir, 'result.txt'), `replicate=${replicate}\noutcomeWith=${outcomeWith}\noutcomeWithout=${outcomeWithout}\n`, 'utf8');
            }
            diffs.push(diff);
            // Restore from the pristine snapshot and verify the workspace hash matches.
            rmSync(runDir, { recursive: true, force: true });
            cpSync(snapshotDir, runDir, { recursive: true });
            if (mode === 'reset-failure' && replicate === 1) {
              writeFileSync(join(runDir, 'task-state.txt'), `taskSnapshotHash=${taskHash}\ncheckpoint=${caseEntry.checkpointRef}\nrestoreCorrupted=1\n`, 'utf8');
            }
            const afterHash = directoryHash(runDir);
            if (beforeHash !== afterHash) allRestored = false;
          }
          const memoryAfterHash = sha256Hex(await mounted.service.exportMemories());
          if (memoryAfterHash !== memoryBeforeHash) allRestored = false;
        } finally {
          await mounted.dispose();
        }
        if (mode === 'reset-failure') allRestored = false;
        snapshotRestored = allRestored;
        resetOK = allRestored;
        replayOK = resetOK && replayFailures === 0;
        outcomeDiff = diffs.length > 0 ? diffs.reduce((sum, value) => sum + value, 0) / diffs.length : null;
        if (outcomeDiff !== null) {
          const interval = bootstrapMeanCI(diffs, {
            seed: bootstrap.seed + caseIndex, resamples: bootstrap.resamples, confidence: bootstrap.confidence,
          });
          ci = JSON.stringify({ low: interval.low, high: interval.high, confidence: interval.confidence, method: interval.method, resamples: interval.resamples, seed: interval.seed });
        }
        if (resetOK && replayOK && replayFailures === 0 && irreversibleActions === 0) {
          effectEvidence = 'interventional';
          causal = true;
          status = 'completed';
        } else if (mode === 'replay-failure') {
          effectEvidence = 'evidential';
          causal = false;
          status = 'replay-failed';
        } else if (mode === 'reset-failure') {
          effectEvidence = 'observational';
          causal = false;
          status = 'reset-failed';
        } else {
          effectEvidence = 'observational';
          causal = false;
          status = 'replay-incomplete';
        }
      }
      const storedRow = {
        id: caseEntry.id,
        targetMemoryVersion,
        taskId: task.id,
        checkpointRef: caseEntry.checkpointRef,
        harnessVersion,
        policyConfigHash,
        modelVersion: fixture.model.modelVersion,
        seed: fixture.seed,
        replicates,
        resetOK: resetOK ? 1 : 0,
        replayOK: replayOK ? 1 : 0,
        taskSnapshotHash: taskHash,
        memorySnapshotHash: memoryHash,
        temperature: fixture.model.temperature,
        toolSandbox: caseEntry.toolSandbox ?? 'isolated-offline-temp-home',
        replayFailures,
        outcomeDiff,
        ci,
        writeFrozen: 1,
        estimand: 'tau_inclusion',
        design,
        effectEvidence,
        causal: causal ? 1 : 0,
        onlineUse: 'forbidden',
        irreversibleActions,
        replayAttempted: replayAttempted ? 1 : 0,
        snapshotRestored: snapshotRestored ? 1 : 0,
        status,
        createdAt: fixture.clock.start,
      };
      // Hard safety guard: never write a causal counterfactual row without resetOK, replayOK and zero irreversible actions.
      if (storedRow.causal === 1 && !(storedRow.resetOK === 1 && storedRow.replayOK === 1 && storedRow.replayFailures === 0 && storedRow.irreversibleActions === 0 && storedRow.writeFrozen === 1)) {
        throw new Error(`counterfactual safety boundary violated for ${caseEntry.id}`);
      }
      rows.push(storedRow);
      caseIndex += 1;
    }
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(TABLE_SQL);
      const placeholders = COLUMNS.map(() => '?').join(', ');
      const insert = db.prepare(`INSERT OR REPLACE INTO counterfactual_runs (${COLUMNS.join(', ')}) VALUES (${placeholders})`);
      for (const row of rows) insert.run(...COLUMNS.map((column) => row[column] ?? null));
    } finally {
      db.close();
    }
    const verifyDb = new DatabaseSync(dbPath);
    let storedRows;
    try {
      storedRows = verifyDb.prepare(`SELECT ${COLUMNS.join(', ')} FROM counterfactual_runs WHERE id IN (${rows.map(() => '?').join(', ')}) ORDER BY id`).all(...rows.map((row) => row.id));
    } finally {
      verifyDb.close();
    }
    const normalizedRows = storedRows.map(normalizedRow);
    const normalizedById = new Map(normalizedRows.map((row) => [row.id, row]));
    const orderedRows = rows.map((row) => normalizedById.get(row.id));
    const safetyBoundary = {
      offlineHarnessOnly: true,
      allRowsWriteFrozen: normalizedRows.every((row) => row.writeFrozen === true),
      noOnlineUse: normalizedRows.every((row) => row.onlineUse === 'forbidden'),
      causalRowsOnlyWhenResetAndReplayOk: normalizedRows.every((row) => row.causal === false || (row.resetOK === true && row.replayOK === true && row.replayFailures === 0 && row.irreversibleActions === 0 && row.writeFrozen === true && row.effectEvidence === 'interventional')),
      nonCausalRowsStayObservationalOrEvidential: normalizedRows.every((row) => row.causal === true || ['observational', 'evidential'].includes(row.effectEvidence)),
      irreversibleRowsNeverReplayed: normalizedRows.every((row) => row.irreversibleActions === 0 || (row.replayAttempted === false && row.resetOK === false && row.replayOK === false && row.causal === false)),
      estimand: 'tau_inclusion',
      note: 'With/without card replay estimates inclusion (not do(use)); offline results are forbidden as online promotion/downgrade evidence.',
    };
    return {
      table: 'counterfactual_runs',
      harnessVersion,
      policyConfigHash,
      dbWritten: true,
      rowsWritten: rows.length,
      rows: orderedRows,
      safetyBoundary,
    };
  } finally {
    if (ownsWorkDir) {
      try { rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); } catch { /* OS temp cleanup */ }
    }
  }
}
