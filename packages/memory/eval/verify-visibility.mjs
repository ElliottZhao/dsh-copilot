#!/usr/bin/env node
/** Repeatable real-DSH preset/local-subagent memory-tool visibility probe (manual/network only). */
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const entryUrl = process.env.DSH_EVAL_URL;
if (!entryUrl) { process.stderr.write('DSH_EVAL_URL must be an authenticated dsh web entry URL\n'); process.exit(2); }
const reportPath = process.argv.includes('--report') ? process.argv[process.argv.indexOf('--report') + 1] : undefined;
const json = process.argv.includes('--json');
const url = new URL(entryUrl); const base = url.origin; const token = url.searchParams.get('token');
const auth = await fetch(base + '/?token=' + encodeURIComponent(token ?? ''), { redirect: 'manual' });
const cookie = (auth.headers.get('set-cookie') || '').split(';')[0];
if (!cookie) { process.stderr.write('could not authenticate to DSH_EVAL_URL\n'); process.exit(1); }
async function rpc(endpoint, args) {
  const res = await fetch(base + '/api/' + endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: endpoint, payload: { args } }),
  });
  return await res.json();
}
const workdir = mkdtempSync(join(tmpdir(), 'dsh-visibility-'));
const marker = 'VISIBILITY_PROBE_MARKER_' + process.pid;
async function readEvents(sessionId) {
  const r = await rpc('session/events', { request: { address: { kind: 'session', sessionId }, maxMessages: 500 } });
  return r.result?.ok ? r.result.value.records.map((record) => record.event) : [];
}
async function waitEvents(sessionId, accept, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs; let events = [];
  while (Date.now() < deadline) {
    events = await readEvents(sessionId);
    if (accept(events)) return events;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return events;
}
async function startSession(preset, prompt) {
  const created = await rpc('session/create', { request: { cwd: workdir, agentPreset: preset } });
  const sessionId = created.result?.value?.sessionId;
  if (!sessionId) throw new Error('session create failed for ' + preset);
  await rpc('session/prompt', { request: { requestId: randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text: prompt }] } });
  const events = await waitEvents(sessionId, (list) => list.some((event) => event.type === 'turn/end'));
  return { sessionId, events };
}
function headerToolNames(events) {
  return events.filter((event) => event.type === 'request/header').flatMap((event) => event.data?.header?.tools?.map((tool) => tool.name) ?? []);
}
function toolCalls(events) { return events.filter((event) => event.type === 'tool/call').map((event) => event.data?.name); }
function toolResultText(events) {
  return events.filter((event) => event.type === 'tool/result').map((event) => String(event.data?.message?.content?.map((block) => block.text).join('') ?? '')).join('\n');
}
const result = { schemaVersion: 1, kind: 'dsh-copilot-memory-visibility-evidence', status: 'completed', checks: {} };
try {
  const standard = await startSession('standard', `Call the memory_remember tool with kind fact, scope user, content "${marker} explicit visibility probe". Then reply DONE.`);
  const standardTools = headerToolNames(standard.events);
  result.checks.standardPreset = {
    memoryTools: standardTools.filter((name) => name.startsWith('memory_')),
    memoryRememberCalled: toolCalls(standard.events).includes('memory_remember'),
    memoryRememberSaved: /Memory candidate .* saved as candidate/.test(toolResultText(standard.events)),
    hasSubagentTool: standardTools.includes('subagent'),
  };
  const ptc = await startSession('ptc', `Use run_code now to call tools.memory_search({ query: '${marker}', scope: 'user', limit: 3 }) and inspect the result. Then reply PTC_DONE.`);
  const ptcTools = headerToolNames(ptc.events);
  const ptcCallNames = toolCalls(ptc.events);
  result.checks.ptcPreset = {
    headerTools: ptcTools,
    runCodeCalled: ptcCallNames.includes('run_code'),
    memorySearchAvailableThroughTools: /untrusted historical material/i.test(toolResultText(ptc.events)) && toolResultText(ptc.events).includes(marker),
  };
  const chat = await startSession('chat', 'Reply with exactly OK. Do not call tools.');
  const chatTools = headerToolNames(chat.events);
  result.checks.chatPreset = { headerTools: chatTools, memoryToolsHidden: chatTools.every((name) => !name.startsWith('memory_')) };
  const parent = await startSession('standard', `Use the subagent tool to spawn a local child agent with task text: "Call the memory_search tool with query ${marker}, scope user, limit 3, then reply CHILD_DONE." Wait for the child, then reply PARENT_DONE.`);
  const list = await rpc('session/list', { _request: {} });
  const rows = list.result?.value?.items ?? [];
  const child = rows.find((row) => row.parentSessionId === parent.sessionId && row.origin === 'subagent');
  let childTools = []; let childCalls = []; let childResult = '';
  if (child) {
    const childId = child.sessionId ?? child.id;
    const childRpc = await rpc('session/events', { request: { address: { kind: 'subagent', parentSessionId: parent.sessionId, childSessionId: childId, mode: 'continuable' }, maxMessages: 500 } });
    const childEvents = childRpc.result?.ok ? childRpc.result.value.records.map((record) => record.event) : [];
    childTools = headerToolNames(childEvents);
    childCalls = toolCalls(childEvents);
    childResult = toolResultText(childEvents);
  }
  result.checks.localSubagent = {
    spawned: child !== undefined,
    memoryTools: childTools.filter((name) => name.startsWith('memory_')),
    memorySearchCalled: childCalls.includes('memory_search'),
    memorySearchReturnedCard: /untrusted historical material/i.test(childResult) && childResult.includes(marker),
  };
  result.passed = result.checks.standardPreset.memoryRememberCalled && result.checks.standardPreset.memoryRememberSaved
    && result.checks.ptcPreset.runCodeCalled && result.checks.ptcPreset.memorySearchAvailableThroughTools
    && result.checks.chatPreset.memoryToolsHidden
    && result.checks.localSubagent.spawned && result.checks.localSubagent.memorySearchCalled && result.checks.localSubagent.memorySearchReturnedCard;
} catch (error) {
  result.status = 'error'; result.passed = false; result.errorCode = typeof error?.code === 'string' ? error.code : 'visibility-probe-failed';
}
result.privacy = { contentFree: !JSON.stringify(result).includes(marker) };
if (reportPath) { const target = resolve(reportPath); mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, JSON.stringify(result, null, 2) + '\n'); }
if (json) process.stdout.write(JSON.stringify(result, null, 2) + '\n'); else process.stdout.write('visibility probe: passed=' + result.passed + '\n');
process.exit(result.passed ? 0 : 1);
