#!/usr/bin/env node
/** Real DSH pre-launch comparison harness: memory-enabled profile vs no-memory baseline on real coding tasks. */
import { spawnSync } from 'node:child_process';
import { hostIssuedCaller } from '../dist/caller.js';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { MemoryLedger, MemoryService, resolveMemoryConfig, resolveProjectId } from '../dist/index.js';
import { copyTreeFiles, runGit } from './scenarios/common.mjs';
import { aggregateRealEval, observeRecallInjection } from './lib/real-dsh.mjs';
import { HIDDEN_TEST_FILENAME, hiddenNodeArgsFor } from './lib/real-tasks.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..', '..', '..');
const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/real-tasks.json', import.meta.url));
const IS_WIN = process.platform === 'win32';

function quoteWinArg(value) {
  if (/^[A-Za-z0-9_./:\\-]+$/.test(value)) return value;
  return '"' + value.replace(/"/g, '\\"') + '"';
}

function runCommand(executable, args, options = {}) {
  const base = {
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 60_000,
    maxBuffer: 32 * 1024 * 1024,
    cwd: options.cwd,
    env: options.env ?? process.env,
    windowsHide: true,
    ...(options.input === undefined ? {} : { input: options.input }),
  };
  if (IS_WIN) {
    const command = [executable, ...args].map(quoteWinArg).join(' ');
    return spawnSync(command, { ...base, shell: true });
  }
  return spawnSync(executable, args, { ...base, shell: false });
}

function freeze(value) { return value === null || typeof value !== 'object' ? value : Object.freeze(value); }

function loadTasksFixture() {
  return freeze(JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')));
}

function classifyOutput(result) {
  if (result.error?.code === 'ETIMEDOUT') return 'timeout';
  if (result.status === 0) return 'completed';
  const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  if (/MISSING_CREDENTIAL|no API key/i.test(text)) return 'missing-credential';
  if (/\b401\b|unauthorized|invalid api key|authentication failed/i.test(text)) return 'auth-failed';
  if (/\b429\b|rate limit|too many requests/i.test(text)) return 'rate-limited';
  return 'agent-failed';
}

function credentialPresent(model) {
  const name = model.credentialEnv;
  return typeof process.env[name] === 'string' && process.env[name].trim().length > 0;
}

function profileArgs(profile, options) {
  return ['--profile', profile, ...(options.profilePatch === undefined ? [] : ['--patch', resolve(options.profilePatch)])];
}

function initProfile(profile, home) {
  const result = runCommand('dsh', ['--profile', profile, '--from-default-profile', 'headless', '--dump-config'], {
    env: { ...process.env, DSH_HOME: home }, timeoutMs: 60_000,
  });
  return result.status === 0 ? undefined : 'profile-init-failed';
}

function probeRealHeadless({ home, timeoutMs, options }) {
  const work = join(home, 'probe-work');
  mkdirSync(work, { recursive: true });
  const initialized = initProfile('eval-probe', home);
  if (initialized !== undefined) {
    return { exitCode: 1, timedOut: false, durationMs: 0, category: initialized };
  }
  const started = performance.now();
  const result = runCommand('dsh', [...profileArgs('eval-probe', options), '--json', '-'], {
    cwd: work,
    env: { ...process.env, DSH_HOME: home },
    input: 'Reply with the single word OK.',
    timeoutMs,
  });
  return {
    exitCode: result.status,
    timedOut: result.error?.code === 'ETIMEDOUT',
    durationMs: Math.round(performance.now() - started),
    category: classifyOutput(result),
  };
}

function prepareTaskRepo(taskDir, files) {
  copyTreeFiles(taskDir, files);
  runGit(taskDir, ['init', '-q']);
  runGit(taskDir, ['add', '-A']);
  runGit(taskDir, ['commit', '-qm', 'real eval task baseline']);
}

async function seedTaskMemories(home, taskDir, task) {
  const file = join(home, 'data', 'dsh-copilot-memory', 'memory.sqlite');
  const ledger = new MemoryLedger(file);
  const service = new MemoryService(ledger, resolveMemoryConfig({}));
  try {
    const projectId = resolveProjectId(taskDir);
    if (projectId === undefined) throw new Error('real eval task repo has no project id');
    const caller = hostIssuedCaller({ userId: 'owner', sessionId: 'real-eval-seed', projectId, cwd: taskDir });
    for (const seed of task.seedMemories) {
      const candidate = await service.rememberCandidate({ kind: seed.kind, content: seed.content, scope: 'project' }, caller);
      if (!candidate.accepted) throw new Error('real eval seed memory rejected');
      const confirmed = await service.confirm(candidate.record.id, 'seeded prior reviewed memory', caller, 'project');
      if (!confirmed.ok) throw new Error('real eval seed memory confirmation failed');
    }
  } finally {
    try { ledger.close(); } catch { /* closed */ }
  }
}

function initIsolatedProfiles(home) {
  if (!existsSync(join(REPO_ROOT, 'packages', 'memory', 'dist', 'index.js'))) {
    throw Object.assign(new Error('build missing: run pnpm build before real-host eval'), { code: 'BUILD_MISSING' });
  }
  for (const profile of ['eval-baseline', 'eval-memory']) {
    const failure = initProfile(profile, home);
    if (failure !== undefined) throw Object.assign(new Error('profile init failed'), { code: 'PROFILE_INIT_FAILED' });
  }
  const env = { ...process.env, DSH_HOME: home };
  const added = runCommand('dsh', ['plugin', '--profile', 'eval-memory', 'add', REPO_ROOT], { env, timeoutMs: 180_000 });
  if (added.status !== 0) throw Object.assign(new Error('memory plugin install failed'), { code: 'PLUGIN_ADD_FAILED' });
}

function verifyHiddenTest(taskDir, hiddenSource, timeoutMs, nodeArgs = []) {
  writeFileSync(join(taskDir, HIDDEN_TEST_FILENAME), hiddenSource);
  try {
    const result = spawnSync(process.execPath, [...nodeArgs, HIDDEN_TEST_FILENAME], {
      cwd: taskDir, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
    });
    return result.status === 0 && result.error?.code !== 'ETIMEDOUT';
  } finally {
    rmSync(join(taskDir, HIDDEN_TEST_FILENAME), { force: true });
  }
}

function scanPrivacy(report, fixture) {
  const serialized = JSON.stringify(report);
  const markers = [...(fixture.privacyMarkers ?? [])];
  for (const task of fixture.tasks) {
    markers.push(task.prompt, ...task.seedMemories.map((entry) => entry.content), task.hiddenTest);
    for (const solution of Object.values(task.referenceSolutions ?? {})) markers.push(solution);
  }
  const leaked = markers.filter((marker) => typeof marker === 'string' && marker.length > 0 && serialized.includes(marker));
  return { contentFree: leaked.length === 0, checked: markers.length };
}

async function executeComparison({ fixture, home, options }) {
  const profileFor = (arm) => arm === 'memory' ? 'eval-memory' : 'eval-baseline';
  initIsolatedProfiles(home);
  const arms = options.arms.length > 0 ? options.arms : ['baseline', 'memory'];
  const trials = options.trials ?? 1;
  const selectedTasks = options.tasks.length > 0
    ? fixture.tasks.filter((task) => options.tasks.includes(task.id))
    : fixture.tasks;
  const timeoutMs = options.timeoutMs ?? fixture.defaultTimeoutMs;
  const results = [];
  let blockedBlocker;
  // Every (task, trial, arm) gets its own git repo, hidden test run and session log directory.
  // Only the message source metadata is observed after each run; no message text leaves the log.
  outer: for (const task of selectedTasks) {
    for (let trial = 1; trial <= trials; trial += 1) {
      for (const arm of arms) {
        const taskDir = join(home, 'runs', `trial-${trial}`, task.id, arm);
        prepareTaskRepo(taskDir, task.files);
        if (arm === 'memory') await seedTaskMemories(home, taskDir, task);
        const started = performance.now();
        const run = runCommand('dsh', [...profileArgs(profileFor(arm), options), '--json', '-'], {
          cwd: taskDir,
          env: { ...process.env, DSH_HOME: home },
          input: task.prompt,
          timeoutMs,
        });
        const durationMs = Math.round(performance.now() - started);
        const category = classifyOutput(run);
        const blocked = category === 'missing-credential' || category === 'auth-failed';
        let hiddenTestPassed = null;
        if (!blocked && category !== 'timeout') {
          hiddenTestPassed = verifyHiddenTest(taskDir, task.hiddenTest, fixture.hiddenTestTimeoutMs, hiddenNodeArgsFor(task));
        }
        const recall = observeRecallInjection({ home, taskDir });
        results.push({
          taskId: task.id, arm, trial, category, exitCode: run.status, durationMs, hiddenTestPassed, recall,
        });
        if (blocked) { blockedBlocker = category; break outer; }
      }
    }
  }
  const taskIds = selectedTasks.map((task) => task.id);
  const aggregated = aggregateRealEval({ results, taskIds, arms, blocked: blockedBlocker !== undefined, trialsPerTaskArm: trials });
  return {
    status: blockedBlocker === undefined ? 'completed' : 'blocked',
    blocker: blockedBlocker ?? null,
    model: options.model,
    arms,
    trials,
    taskIds,
    results,
    armAggregates: aggregated.armAggregates,
    comparisons: aggregated.comparisons,
    summary: aggregated.summary,
  };
}

function parseArgs(argv) {
  const options = {
    run: false, probe: false, json: false, report: undefined, home: undefined,
    tasks: [], arms: [], timeoutMs: undefined, keepTemp: false, trials: 1,
    profilePatch: undefined, credentialEnv: undefined, modelProvider: undefined, modelId: undefined,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') continue;
    else if (arg === '--run') options.run = true;
    else if (arg === '--probe') options.probe = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--keep-temp') options.keepTemp = true;
    else if (arg === '--report') options.report = argv[++index];
    else if (arg === '--home') options.home = argv[++index];
    else if (arg === '--task') options.tasks.push(argv[++index]);
    else if (arg === '--arm') {
      const arm = argv[++index];
      if (arm !== 'baseline' && arm !== 'memory') { process.stderr.write('--arm must be baseline or memory\n'); process.exit(2); }
      options.arms.push(arm);
    }
    else if (arg === '--trials') {
      const parsed = Number(argv[++index]);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 20) { process.stderr.write('--trials requires an integer from 1 to 20\n'); process.exit(2); }
      options.trials = parsed;
    }
    else if (arg === '--timeout-ms') options.timeoutMs = Number(argv[++index]);
    else if (arg === '--profile-patch') options.profilePatch = argv[++index];
    else if (arg === '--credential-env') options.credentialEnv = argv[++index];
    else if (arg === '--model-provider') options.modelProvider = argv[++index];
    else if (arg === '--model-id') options.modelId = argv[++index];
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write([
        'Usage: node eval/real-dsh.mjs [--run] [--probe] [--json] [--report <path>] [--home <fresh dir>] [--task <id>] [--arm baseline|memory] [--trials 1..20] [--timeout-ms N]',
        '       [--profile-patch <yaml>] [--credential-env <ENV_NAME>] [--model-provider <name>] [--model-id <id>]',
        'Without --run this runs offline preflight; --run executes the real DSH comparison using the selected credential env (default DEEPSEEK_API_KEY).',
        'The harness always uses an isolated DSH_HOME and never reads the user profile or prints transcripts/secrets.', ''].join('\n'));
      process.exit(0);
    } else {
      process.stderr.write(`unknown argument: ${arg}\n`);
      process.exit(2);
    }
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
const fixture = loadTasksFixture();
if (options.profilePatch !== undefined && !existsSync(resolve(options.profilePatch))) {
  process.stderr.write('--profile-patch must point to a readable YAML overlay\n');
  process.exit(2);
}
const effectiveModel = {
  provider: options.modelProvider ?? fixture.model.provider,
  model: options.modelId ?? fixture.model.model,
  credentialEnv: options.credentialEnv ?? fixture.model.credentialEnv,
};
options.model = effectiveModel;
const dshVersionRun = runCommand('dsh', ['--version'], { timeoutMs: 15_000 });
const dshAvailable = dshVersionRun.status === 0;
const credentialIsSet = credentialPresent(effectiveModel);
const preflightArms = options.arms.length > 0 ? options.arms : ['baseline', 'memory'];
const preflightTasks = options.tasks.length > 0
  ? fixture.tasks.filter((task) => options.tasks.includes(task.id))
  : fixture.tasks;
const preflight = {
  schemaVersion: 2,
  kind: 'dsh-copilot-memory-real-host-eval',
  status: 'ready',
  blocker: null,
  environment: {
    dshAvailable,
    dshVersion: dshAvailable ? String(dshVersionRun.stdout ?? '').trim().slice(0, 40) : null,
    nodeVersion: process.version,
    platform: process.platform,
    credentialEnv: effectiveModel.credentialEnv,
    credentialConfigured: credentialIsSet,
    isolatedHomeRequired: true,
    buildPresent: existsSync(join(REPO_ROOT, 'packages', 'memory', 'dist', 'index.js')),
  },
  model: { provider: effectiveModel.provider, model: effectiveModel.model },
  profilePatch: options.profilePatch === undefined ? null : 'provided (not copied into reports)',
  parameters: {
    trials: options.trials, tasks: preflightTasks.length, arms: preflightArms.length,
    plannedRuns: preflightTasks.length * preflightArms.length * options.trials,
  },
  tasks: fixture.tasks.map((task) => ({
    id: task.id, seedMemories: task.seedMemories.length,
    hiddenTestNodeArgs: hiddenNodeArgsFor(task), resourceConstraints: task.resourceConstraints ?? null,
  })),
  arms: preflightArms,
  limitations: [
    'Preflight does not call a model. --probe or --run performs real network model calls.',
    `Real comparison requires a fresh isolated --home (or temp dir) and ${effectiveModel.credentialEnv} in the launching environment.`,
    'Transcripts are never written to reports; only task ids, arm labels, trial numbers, categories, booleans and numeric timings/counters are retained.',
    'Each trial uses a fresh task repository; trials and arms share the same isolated DSH_HOME and model gateway.',
    'Recall evidence is a content-free session-log observation of user/message source kind copilot-memory/form recall; it does not prove the model used the memory.',
    'Reports give per-trial records and per task/arm aggregates with Wilson 95% intervals. The fixed-task sample is small and does not establish a general net benefit.',
  ],
};

let home = options.home === undefined ? join(tmpdir(), `dsh-memory-real-eval-${process.pid}-${Date.now()}`) : resolve(options.home);
let keepHome = options.keepTemp || options.home !== undefined;
if (options.home !== undefined) {
  if (existsSync(home) && readdirSync(home).length > 0) {
    process.stderr.write('refusing to use a non-empty --home; real-host eval requires an isolated fresh directory\n');
    process.exit(2);
  }
  mkdirSync(home, { recursive: true });
}

if (!dshAvailable) {
  preflight.status = 'blocked';
  preflight.blocker = 'missing-dsh';
} else if (!credentialIsSet) {
  preflight.status = 'blocked';
  preflight.blocker = 'missing-credential';
}

if (options.probe && dshAvailable) {
  mkdirSync(home, { recursive: true });
  const probe = probeRealHeadless({ home, timeoutMs: 60_000, options });
  preflight.probe = probe;
  if (probe.category !== 'completed') {
    preflight.status = 'blocked';
    preflight.blocker = preflight.blocker ?? `probe-${probe.category}`;
  }
}

let report = preflight;
if (options.run && preflight.status === 'ready') {
  try {
    const comparison = await executeComparison({ fixture, home, options });
    report = { ...preflight, ...comparison };
  } catch (error) {
    report = {
      ...preflight, status: 'error', blocker: null,
      errorCode: error?.code ?? 'REAL_EVAL_FAILED',
    };
  }
}

const privacy = scanPrivacy(report, fixture);
report.privacy = { contentFree: privacy.contentFree, checked: privacy.checked };
if (!privacy.contentFree) {
  process.stderr.write('real-host eval report failed the content-free privacy scan\n');
  process.exit(1);
}
if (options.report !== undefined) {
  const target = resolve(options.report);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(report, null, 2) + '\n');
}
if (!keepHome) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
if (options.json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
else {
  process.stdout.write(`real DSH eval: status=${report.status} blocker=${report.blocker ?? '-'} dsh=${report.environment.dshVersion ?? '-'} credential(${report.environment.credentialEnv})=${report.environment.credentialConfigured ? 'set' : 'unset'}\n`);
  if (report.probe !== undefined) process.stdout.write(`probe: exit=${report.probe.exitCode} category=${report.probe.category} durationMs=${report.probe.durationMs}\n`);
  if (report.summary !== undefined) process.stdout.write(`comparison: ${report.summary.conclusion} memoryPassed=${report.summary.memoryPassed}/${report.summary.memoryEvaluated} baselinePassed=${report.summary.baselinePassed}/${report.summary.baselineEvaluated} meanDurationDeltaMs=${report.summary.meanDurationDeltaMs} generalNetBenefitEstablished=${report.summary.generalNetBenefitEstablished}\n`);
}
if (report.status === 'error') process.exit(1);
if (report.status === 'blocked') process.exit(2);
process.exit(0);
