import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { HOME, baseOverlay, probeEntry } from './runner.mjs';
import { EXE, CLI } from './setup.mjs';

const overlay = join(HOME, 'w5-reload-overlay.yml');
const profilePatch = join(HOME, 'profiles', 'acceptw5', 'cordis.patch.yml');
const stateDir = join(HOME, 'probe-state');
const gatePath = join(HOME, 'gate.open');
rmSync(stateDir, { recursive: true, force: true });
rmSync(gatePath, { force: true });
mkdirSync(stateDir, { recursive: true });
const before = ['- id: dsh-copilot-memory', '  config:', '    readers: 2', ''].join('\n');
const after = ['- id: dsh-copilot-memory', '  config:', '    readers: 1', '- id: dsh-copilot-media', '  config:', '    toolTimeoutMs: 121000', ''].join('\n');
writeFileSync(profilePatch, before);
writeFileSync(overlay, baseOverlay(HOME) + probeEntry(HOME, { mode: 'reload' }) + ['- id: hmr', '  disabled: false', '  config:', '    root: []', ''].join('\n'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const push = (list, text) => list.push(text);
function stateFiles() { try { return readdirSync(stateDir); } catch { return []; } }

const task = 'Call the w5_gate tool exactly once with token "RELOAD-GATE-1", wait for it to return, then reply with exactly: gate=<the value returned by the tool>.';
const env = { ...process.env, DSH_HOME: HOME, ELECTRON_RUN_AS_NODE: '1', MAGPIE_GATEWAY_KEY: 'local-placeholder' };
const child = spawn(EXE, [CLI, '--profile', 'acceptw5', '--patch', overlay, '--json', task], { env, cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
let stdout = '', stderr = '';
child.stdout.on('data', (c) => { stdout += c; });
child.stderr.on('data', (c) => { stderr += c; });
const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
const evidence = { timeline: [], patchBefore: before, patchAfter: after };
const start = Date.now();
let gateSeen = false, changed = false, reloadSeen = false;
while (Date.now() - start < 90000) {
  const files = stateFiles();
  if (!gateSeen && files.includes('gate-enter.json')) {
    gateSeen = true; push(evidence.timeline, 'gate-enter at ' + (Date.now() - start) + 'ms');
    await sleep(300);
    writeFileSync(profilePatch, after);
    changed = true; push(evidence.timeline, 'profile patch changed at ' + (Date.now() - start) + 'ms');
  }
  if (changed && !reloadSeen && (files.includes('hot-reload.json') || files.includes('apply-2.json'))) {
    reloadSeen = true; push(evidence.timeline, 'reload detected at ' + (Date.now() - start) + 'ms (files ' + files.join(',') + ')');
    await sleep(400);
    writeFileSync(gatePath, 'open');
    push(evidence.timeline, 'gate opened at ' + (Date.now() - start) + 'ms');
    break;
  }
  if (child.exitCode !== null) break;
  await sleep(200);
}
if (gateSeen && !reloadSeen) { writeFileSync(gatePath, 'open'); push(evidence.timeline, 'gate opened after reload timeout at ' + (Date.now() - start) + 'ms'); }
const exitInfo = await Promise.race([exited, sleep(120000).then(() => ({ timeout: true }))]);
if (exitInfo.timeout) { try { child.kill(); } catch {} }
evidence.exit = exitInfo;
evidence.gateSeen = gateSeen; evidence.changed = changed; evidence.reloadSeen = reloadSeen;
evidence.stderrTail = stderr.slice(-600);
const state = {};
for (const f of stateFiles()) { try { state[f] = JSON.parse(readFileSync(join(stateDir, f), 'utf8')); } catch { state[f] = readFileSync(join(stateDir, f), 'utf8'); } }
evidence.state = state;
const events = stdout.split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return { type: 'unparsed', line: l }; } });
evidence.toolCalls = events.filter((e) => e.type === 'tool_call');
evidence.toolResults = events.filter((e) => e.type === 'tool_result').map((e) => ({ status: e.status, result: String(e.result).slice(0, 300) }));
evidence.final = events.find((e) => e.type === 'final');
writeFileSync(join(HOME, 'run-reload.stdout'), stdout);
writeFileSync(join(HOME, 'run-reload.stderr'), stderr);
writeFileSync('.local/w5/reload-results.json', JSON.stringify(evidence, null, 2));
console.log(JSON.stringify({ exit: evidence.exit, gateSeen, changed, reloadSeen, timeline: evidence.timeline, stateKeys: Object.keys(state), final: evidence.final?.text, toolCalls: evidence.toolCalls.map((c) => c.tool), hotReload: state['hot-reload.json'] ?? state['apply-2.json'] }, null, 2));
