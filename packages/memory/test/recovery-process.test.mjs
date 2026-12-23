import './admit-provisioned-patch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { cleanupHome, makeTempHome } from '../test-support/harness.mjs';
import { ledgerFileForHome, openRawDb } from '../test-support/db-faults.mjs';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function rawCounts(home) {
  // Mechanics-only durability observation for this process-level crash test; behavior is asserted through the public service too.
  const db = openRawDb(ledgerFileForHome(home), { readOnly: true });
  try {
    return {
      jobs: db.prepare('SELECT job_key, status, attempts, last_error_code FROM capture_jobs ORDER BY job_key').all().map((row) => ({ ...row })),
      runs: db.prepare('SELECT run_key, status, evidence_count, candidate_count FROM extraction_runs ORDER BY run_key').all().map((row) => ({ ...row })),
      evidence: db.prepare('SELECT count(*) AS n FROM evidence').get().n,
      commitments: db.prepare('SELECT count(*) AS n FROM commitments').get().n,
    };
  } finally { db.close(); }
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 5000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    child.kill('SIGKILL');
  });
}

function childScript(source, home, extraEnv = {}) {
  return spawn(process.execPath, ['--input-type=module', '-e', source], {
    cwd: packageRoot,
    env: { ...process.env, DSH_HOME: home, ...extraEnv },
    encoding: 'utf8',
    windowsHide: true,
  });
}

test('a SIGKILLed process resumes its active capture from a real DSH v4 zstd session file and SQLite ledger without duplication', async () => {
  const home = makeTempHome('dsh-memory-process-recovery-');
  let first;
  try {
    const repo = join(home, 'repo'); mkdirSync(join(repo, '.git'), { recursive: true });
    const sessionId = 'session-process-recovery';
    const startedAt = Date.UTC(2026, 11, 22, 9, 0, 0);
    const header = { type: 'session', version: 4, id: sessionId, createdAt: startedAt, cwd: repo, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' };
    const events = [
      { type: 'turn/start', seq: 0, time: startedAt + 1, data: { turn: 1 } },
      { type: 'user/message', seq: 1, time: startedAt + 2, data: { role: 'user', id: 'msg-process-user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Remember this project constraint: PROCESS_RECOVERY_MARKER every release must run pnpm test.' }] } },
      { type: 'assistant/message', seq: 2, time: startedAt + 3, data: { turn: 1, step: 1, message: { role: 'assistant', id: 'msg-process-assistant', source: { kind: 'model', provider: 'host-provider', model: 'host-model' }, content: [{ type: 'text', text: 'Understood: this project requires pnpm test before every release.' }] }, stream: [] } },
      { type: 'turn/end', seq: 3, time: startedAt + 4, data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    const artifactDir = join(home, 'sessions', '--process-recovery--', sessionId);
    mkdirSync(artifactDir, { recursive: true });
    const artifactFile = join(artifactDir, 'session.v4.jsonl.zstd');
    const artifactText = [header, ...events].map((entry) => JSON.stringify(entry)).join('\n') + '\n';
    writeFileSync(artifactFile, zstdCompressSync(Buffer.from(artifactText, 'utf8')));
    assert.equal(zstdDecompressSync(readFileSync(artifactFile)).toString('utf8'), artifactText, 'the on-disk DSH v4 session artifact round-trips');
    const artifactForChild = JSON.stringify({ sessionId, repo, events });
    const common = [
      "import { readFileSync } from 'node:fs';",
      "import { zstdDecompressSync } from 'node:zlib';",
      "import { mountMemory } from './test-support/harness.mjs';",
      "const artifact = " + artifactForChild + ";",
      "const artifactFile = process.env.PROCESS_ARTIFACT_FILE;",
      "const records = zstdDecompressSync(readFileSync(artifactFile)).toString('utf8').trim().split(/\\r?\\n/).map((line) => JSON.parse(line));",
      "const events = records.filter((record) => record.type !== 'session');",
      "const snapshot = { session: { id: artifact.sessionId, cwd: artifact.repo }, events };",
      "const sessionQuery = { async readSession(id) { return id === artifact.sessionId ? snapshot : undefined; } };",
      "const session = { id: artifact.sessionId, header: { cwd: artifact.repo }, requestHeader() { return { config: { provider: 'host-provider', model: 'host-model' } }; } };",
    ];
    const producer = [
      ...common,
      "let started = 0;",
      "const hangingLlm = { async *stream() { started += 1; process.stdout.write('IN_FLIGHT ' + started + '\\n'); await new Promise(() => {}); } };",
      "const mounted = await mountMemory({ extraServices: { llm: hangingLlm, sessionQuery } });",
      "for (const event of events) mounted.ctx.emit('session/event', session, event);",
      "setInterval(() => {}, 1000);",
    ].join('\n');
    first = childScript(producer, home, { PROCESS_ARTIFACT_FILE: artifactFile });
    let stdout = ''; let stderr = '';
    const inFlight = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('capture never reached the hanging model call: ' + stderr)), 20000);
      first.stdout.on('data', (chunk) => { stdout += chunk; if (stdout.includes('IN_FLIGHT')) { clearTimeout(timer); resolve(true); } });
      first.stderr.on('data', (chunk) => { stderr += chunk; });
      first.on('exit', (code) => { if (!stdout.includes('IN_FLIGHT')) { clearTimeout(timer); reject(new Error('producer exited before capture started: ' + code + ' ' + stderr)); } });
    });
    assert.equal(inFlight, true);
    const beforeKill = rawCounts(home);
    assert.equal(beforeKill.jobs.length, 1);
    assert.equal(beforeKill.jobs[0].status, 'active');
    assert.equal(beforeKill.jobs[0].attempts, 1);
    assert.equal(beforeKill.runs.length, 0, 'the crashed process has not committed an extraction run');
    await stopChild(first);
    assert.equal(rawCounts(home).jobs[0].status, 'active', 'the durable job survived the abrupt process termination');
    const consumer = [
      ...common,
      "import { DatabaseSync } from 'node:sqlite';",
      "const mounted = await mountMemory({ extraServices: { sessionQuery } });",
      "await mounted.service.whenIdle();",
      "const memoryRecords = await mounted.service.listForReview({ scope: 'session', limit: 20 }, { userId: 'owner', sessionId: artifact.sessionId });",
      "const status = mounted.service.getStatus();",
      "const db = new DatabaseSync(process.env.DSH_HOME + '/data/dsh-copilot-memory/memory.sqlite', { readOnly: true });",
      "const jobs = db.prepare('SELECT job_key, status, attempts, last_error_code FROM capture_jobs ORDER BY job_key').all();",
      "const runs = db.prepare('SELECT run_key, status, evidence_count, candidate_count FROM extraction_runs ORDER BY run_key').all();",
      "const evidence = db.prepare('SELECT count(*) AS n FROM evidence').get().n;",
      "db.close();",
      "process.stdout.write('RESULT ' + JSON.stringify({ recordCount: memoryRecords.length, markerRecords: memoryRecords.filter((record) => record.content.includes('PROCESS_RECOVERY_MARKER')).length, counts: status.counts, background: status.background, jobs, runs, evidence }) + '\\n');",
      "await mounted.dispose();",
    ].join('\n');
    const firstRecovery = spawnSync(process.execPath, ['--input-type=module', '-e', consumer], { cwd: packageRoot, env: { ...process.env, DSH_HOME: home, PROCESS_ARTIFACT_FILE: artifactFile }, encoding: 'utf8', timeout: 30000, windowsHide: true });
    assert.equal(firstRecovery.status, 0, 'recovery process failed: ' + firstRecovery.stderr);
    const recovered = JSON.parse(firstRecovery.stdout.split('\n').find((line) => line.startsWith('RESULT ')).slice('RESULT '.length));
    assert.ok(recovered.recordCount >= 1, 'startup recovery produces candidate records from the persisted completed turn');
    assert.ok(recovered.markerRecords >= 1, 'the recovered candidate came from the real session file, not a new live event');
    assert.equal(recovered.runs.length, 1);
    assert.equal(recovered.runs[0].run_key, sessionId + ':turn:1');
    assert.equal(recovered.runs[0].status, 'completed');
    assert.ok(recovered.runs[0].candidate_count >= 1);
    assert.equal(recovered.jobs.length, 1);
    assert.equal(recovered.jobs[0].status, 'completed');
    assert.equal(recovered.jobs[0].attempts, 2);
    assert.equal(recovered.jobs[0].last_error_code, null);
    assert.ok(recovered.evidence >= 1);
    assert.equal(recovered.background.completed, 1);
    const afterFirst = rawCounts(home);
    assert.deepEqual(afterFirst, { jobs: recovered.jobs, runs: recovered.runs, evidence: recovered.evidence, commitments: recovered.counts.total });
    const secondRecovery = spawnSync(process.execPath, ['--input-type=module', '-e', consumer], { cwd: packageRoot, env: { ...process.env, DSH_HOME: home, PROCESS_ARTIFACT_FILE: artifactFile }, encoding: 'utf8', timeout: 30000, windowsHide: true });
    assert.equal(secondRecovery.status, 0, 'second recovery process failed: ' + secondRecovery.stderr);
    const repeated = JSON.parse(secondRecovery.stdout.split('\n').find((line) => line.startsWith('RESULT ')).slice('RESULT '.length));
    assert.equal(repeated.recordCount, recovered.recordCount, 'a second restart does not duplicate candidate records');
    assert.equal(repeated.evidence, recovered.evidence, 'a second restart does not duplicate evidence');
    assert.equal(repeated.counts.total, recovered.counts.total);
    assert.equal(repeated.background.completed, 0, 'the completed job is not replayed again');
    assert.deepEqual(rawCounts(home), afterFirst, 'a second restart leaves the durable ledger unchanged');
  } finally { await stopChild(first); cleanupHome(home); }
});