import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (relative) => readFileSync(new URL(relative, root), 'utf8');

/** Split a workflow file into top-level job blocks (two-space indented keys under `jobs:`). */
function jobBlocks(source) {
  source = source.replace(/\r\n/g, '\n');
  const jobsStart = source.indexOf('\njobs:\n');
  assert.notEqual(jobsStart, -1, 'workflow must declare jobs');
  const jobsText = source.slice(jobsStart + '\njobs:\n'.length);
  const blocks = new Map();
  let current = null;
  for (const line of jobsText.split(/\r?\n/)) {
    const job = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (job) {
      current = job[1];
      blocks.set(current, []);
      continue;
    }
    if (current) blocks.get(current).push(line);
  }
  return blocks;
}

const CARGO_MANIFESTS = [
  'crates/dsh-copilot-contracts/Cargo.toml',
  'crates/dsh-copilot-memory-core/Cargo.toml',
  'crates/dsh-copilot-media-worker/Cargo.toml',
  'crates/dsh-copilot-strategy-worker/Cargo.toml',
];

test('every CI job that runs pnpm test:cargo fetches locked Rust deps first', () => {
  // package.json keeps `--offline` in test:cargo so local runs never hit the network;
  // GitHub runners start with an empty cargo registry cache, so they must fetch first.
  const packageJson = JSON.parse(read('package.json'));
  assert.match(packageJson.scripts['test:cargo'], /--offline/, 'local cargo tests stay offline');
  const blocks = jobBlocks(read('.github/workflows/ci.yml'));
  const runners = [...blocks].filter(([, lines]) => lines.some((line) => /run:.*pnpm test:cargo/.test(line)));
  assert.ok(runners.length >= 2, 'expected the full-suite and cross-platform jobs to run test:cargo');
  for (const [name, lines] of runners) {
    const text = lines.join('\n');
    for (const manifest of CARGO_MANIFESTS) {
      const fetchIndex = text.indexOf('cargo fetch --locked --manifest-path ' + manifest);
      assert.notEqual(fetchIndex, -1, name + ' must fetch ' + manifest + ' before test:cargo');
      assert.ok(fetchIndex < text.indexOf('pnpm test:cargo'), name + ' must fetch dependencies before running pnpm test:cargo');
    }
  }
});
