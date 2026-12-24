import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cargoJobPolicy } from '../packages/strategy/scripts/cargo-job-policy.mjs';

const root = new URL('../', import.meta.url);
const buildScript = fileURLToPath(new URL('packages/strategy/scripts/build-strategy-worker.mjs', root));
const testScript = fileURLToPath(new URL('packages/strategy/scripts/strategy-cargo.mjs', root));

function runPlan(script, extraArgs = [], envExtra = {}) {
  const result = spawnSync(process.execPath, [script, '--print-plan', ...extraArgs], { encoding: 'utf8', env: { ...process.env, ...envExtra } });
  assert.equal(result.status, 0, 'plan command failed: ' + result.stderr);
  return JSON.parse(result.stdout);
}

test('Windows strategy cargo jobs ignore CARGO_BUILD_JOBS=2 and force -j 1', () => {
  // The CI workflow exports CARGO_BUILD_JOBS=2; libduckdb-sys bundled source unpack fails
  // with PermissionDenied under parallel jobs on Windows, so the strategy scripts clamp it.
  const policy = cargoJobPolicy('win32', { CARGO_BUILD_JOBS: '2' });
  assert.equal(policy.jobs, '1');
  assert.deepEqual(policy.extraArgs, ['-j', '1']);
  assert.equal(policy.forcedSingleJob, true);
  const plan = runPlan(buildScript, ['--release'], { CARGO_BUILD_JOBS: '2' });
  if (process.platform === 'win32') {
    assert.ok(plan.args.includes('build'), 'plan must build the strategy worker');
    assert.ok(plan.args.includes('--release'), 'plan must include --release');
    assert.deepEqual(plan.args.slice(-2), ['-j', '1'], 'Windows build must pass -j 1 after all other args');
    assert.equal(plan.env.CARGO_BUILD_JOBS, '1', 'Windows build must override the inherited CARGO_BUILD_JOBS');
    assert.equal(plan.forcedSingleJob, true);
    const testPlan = runPlan(testScript, ['--offline'], { CARGO_BUILD_JOBS: '2' });
    assert.ok(testPlan.args.includes('test'));
    assert.ok(testPlan.args.includes('--offline'));
    assert.deepEqual(testPlan.args.slice(-2), ['-j', '1']);
    assert.equal(testPlan.env.CARGO_BUILD_JOBS, '1');
  } else {
    assert.equal(plan.env.CARGO_BUILD_JOBS, '2', 'non-Windows callers keep their override');
    assert.ok(!plan.args.includes('-j'));
  }
});

test('non-Windows callers keep CARGO_BUILD_JOBS override; unset or empty defaults to one job', () => {
  const override = cargoJobPolicy('linux', { CARGO_BUILD_JOBS: '4' });
  assert.equal(override.jobs, '4');
  assert.deepEqual(override.extraArgs, []);
  assert.equal(override.forcedSingleJob, false);
  assert.equal(cargoJobPolicy('darwin', {}).jobs, '1');
  assert.equal(cargoJobPolicy('darwin', { CARGO_BUILD_JOBS: '  ' }).jobs, '1');
  assert.equal(cargoJobPolicy('win32', {}).jobs, '1');
});

test('root scripts route every strategy cargo invocation through the job-policy wrappers', () => {
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  assert.match(pkg.scripts['test:cargo'], /node packages\/strategy\/scripts\/strategy-cargo\.mjs --offline/);
  assert.equal(pkg.scripts['test:cargo:strategy'], 'node packages/strategy/scripts/strategy-cargo.mjs --offline');
  assert.doesNotMatch(pkg.scripts['test:cargo'], /cargo test --manifest-path crates\/dsh-copilot-strategy-worker/);
  assert.match(pkg.scripts.build, /pnpm build:strategy-worker/);
  assert.match(pkg.scripts['build:strategy-worker'], /node packages\/strategy\/scripts\/build-strategy-worker\.mjs --release/);
  assert.match(pkg.scripts['test'], /test\/strategy-build\.test\.mjs/);
  const workflow = readFileSync(new URL('.github/workflows/ci.yml', root), 'utf8');
  assert.match(workflow, /CARGO_BUILD_JOBS: '2'/, 'CI still exports 2 jobs globally; the strategy wrappers are the guard');
});

test('root typecheck emits memory declarations before the strategy adapter typechecks', () => {
  // packages/strategy/src/memory-bridge.ts imports 'dsh-copilot-memory', whose types live in
  // dist/. `memory typecheck` is --noEmit, so on a fresh checkout the strategy typecheck
  // must be preceded by an emitting memory build (CI run 51642351840 failed here).
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  const typecheck = pkg.scripts.typecheck;
  const emitAt = typecheck.indexOf('dsh-copilot-memory build:types');
  const strategyAt = typecheck.indexOf('dsh-copilot-strategy typecheck');
  assert.notEqual(emitAt, -1, 'typecheck must emit memory declarations');
  assert.ok(emitAt < strategyAt, 'memory declarations must be emitted before strategy typecheck');
  const memory = JSON.parse(readFileSync(new URL('packages/memory/package.json', root), 'utf8'));
  assert.equal(memory.scripts['build:types'], 'tsc -p tsconfig.json');
});
