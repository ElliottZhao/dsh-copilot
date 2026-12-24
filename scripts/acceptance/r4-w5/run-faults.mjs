import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOME, baseOverlay, prepareMedia, probeEntry, runDsh, listState } from './runner.mjs';

mkdirSync('.local/w5', { recursive: true });
prepareMedia(HOME);
rmSync(join(HOME, 'probe-state'), { recursive: true, force: true });
const overlay = join(HOME, 'w5-faults-overlay.yml');
writeFileSync(overlay, baseOverlay(HOME) + probeEntry(HOME, { mode: 'faults' }));
const r = runDsh(HOME, 'run-faults', ['--profile', 'acceptw5', '--patch', overlay, '--json', 'Reply with the single word READY and nothing else.']);
const state = listState(HOME);
writeFileSync('.local/w5/faults-results.json', JSON.stringify({ exit: r.status, state }, null, 2));
console.log('exit', r.status, 'stderrTail', (r.stderr ?? '').slice(-500));
for (const [k, v] of Object.entries(state)) console.log('==', k, JSON.stringify(v).slice(0, 1500));
if (r.status !== 0) process.exitCode = r.status ?? 1;
