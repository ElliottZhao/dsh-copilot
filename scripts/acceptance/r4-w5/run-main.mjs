import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HOME, baseOverlay, prepareMedia, probeEntry, runDsh } from './runner.mjs';
import { setup } from './setup.mjs';
import { NapiMemoryModule } from '../../../packages/memory/dist/index.js';

const FRESH = process.env.W5_FRESH !== '0';
if (FRESH) {
  setup(HOME);
  prepareMedia(HOME);
  try { rmSync('.local/w5/main-results.json', { force: true }); } catch {}
}
const results = { home: HOME, fresh: FRESH };
const baseOverlayPath = join(HOME, 'w5-base-overlay.yml');
writeFileSync(baseOverlayPath, baseOverlay(HOME));

function parse(ndjson) {
  return ndjson.split(/\r?\n/).filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return { type: 'unparsed', line }; } });
}
function summary(ndjson) {
  const events = parse(ndjson);
  const calls = events.filter((e) => e.type === 'tool_call');
  const outs = events.filter((e) => e.type === 'tool_result');
  const final = events.find((e) => e.type === 'final');
  return {
    count: events.length, final: final?.text, reason: final?.reason,
    calls: calls.map((c) => ({ tool: c.tool, input: c.input })),
    results: outs.map((o) => ({ status: o.status, result: o.result })),
  };
}
function dbCounts(path, tables) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return Object.fromEntries(tables.map((t) => [t, db.prepare('SELECT count(*) AS c FROM ' + t).get().c])); }
  finally { db.close(); }
}
const ledger = join(HOME, 'data', 'dsh-copilot-memory', 'memory.sqlite');
const mediaDb = join(HOME, 'data', 'dsh-copilot-media', 'media.sqlite');

// --- run 1: capture a real turn -------------------------------------------------------------
{
  const r1 = runDsh(HOME, 'run-capture', ['--profile', 'acceptw5', '--patch', baseOverlayPath, '--json', 'Reply with the single word READY and nothing else.']);
  const s1 = summary(r1.stdout);
  results.capture = { exit: r1.status, final: s1.final, stderrTail: (r1.stderr ?? '').slice(-300), ledgerExists: existsSync(ledger) };
  results.capture.counts = existsSync(ledger) ? dbCounts(ledger, ['memory_envelopes', 'memory_envelope_blocks', 'evidence']) : null;
  console.log('CAPTURE', JSON.stringify(results.capture));
}

// --- seed an active memory in the user scope with the real napi addon -------------------------
{
  const module = await NapiMemoryModule.open({ databasePath: ledger, busyTimeoutMs: 2000, readers: 2 });
  try {
    const owner = { principal: { id: 'owner-console', kind: 'owner-console' }, scopes: [{ kind: 'user', id: 'owner' }], isSubagent: false, roles: ['owner-console'] };
    const ctx = { actor: owner, purpose: 'maintenance', requestId: 'w5-seed-memory' };
    const remember = await module.remember({ action: 'proposal', input: { content: 'Project NEBULA-WALRUS-5: the release codename for dsh-copilot is NEBULA-WALRUS-5.', kind: 'fact', scope: { kind: 'user', id: 'owner' }, confidence: 0.95 } }, ctx);
    const record = remember.record;
    const confirm = await module.govern({ action: 'confirm', id: record.id, reason: 'Round 4 W5 preload for pre-step recall acceptance' }, ctx);
    const recall = await module.recall({ query: 'NEBULA-WALRUS-5 project codename', scopes: [{ kind: 'user', id: 'owner' }], limit: 3 }, ctx);
    results.seeded = { accepted: remember.accepted, id: record.id, initialStatus: record.status, confirmedStatus: confirm.record?.status, recallItems: recall.items?.length, recallHasCodename: JSON.stringify(recall.items).includes('NEBULA-WALRUS-5') };
  } finally { await module.close(); }
  console.log('SEEDED', JSON.stringify(results.seeded));
}

// --- run 2: pre-step injected memory answers a new session ------------------------------------
{
  const r2 = runDsh(HOME, 'run-recall', ['--profile', 'acceptw5', '--patch', baseOverlayPath, '--json', 'What is the project codename mentioned in your injected memory? Reply with the codename only.']);
  const s2 = summary(r2.stdout);
  results.recall = { exit: r2.status, final: s2.final, containsCodename: typeof s2.final === 'string' && s2.final.includes('NEBULA-WALRUS-5'), stderrTail: (r2.stderr ?? '').slice(-300), countsAfter: existsSync(ledger) ? dbCounts(ledger, ['memory_envelopes', 'memory_envelope_blocks', 'evidence']) : null };
  console.log('RECALL', JSON.stringify(results.recall));
}

// --- run 3: five media tools with operator-allowed image delivery -------------------------------
{
  const overlay = join(HOME, 'w5-media-overlay.yml');
  writeFileSync(overlay, baseOverlay(HOME) + [
    '- id: dsh-copilot-media',
    '  config:',
    '    outboundOperatorPolicy:',
    '      enabled: true',
    '      consentRecordId: "w5-consent-2026-12-24"',
    '      licenseRecordId: "w5-license-local-acceptance"',
    '      purposes: ["display_inline"]',
    '      sourceKinds: ["derived_artifact"]',
    '      mediaTypes: ["image/jpeg", "image/png"]',
    '      expiresAt: "2027-01-31T23:59:59+08:00"',
    '',
  ].join('\n'));
  const mediaPath = HOME + '/media/tiny-2s.mkv';
  const prompt = 'Use the media tools on the local video at ' + mediaPath + ' (tiny-2s.mkv). Call media_open with its path first, then call media_overview, media_search (query "tiny"), media_read, and media_inspect (startMs 0, endMs 1000) in that order, always reusing the mediaId returned by media_open. After all five tool calls complete, reply with exactly: summary mediaId=<the id> open=ok overview=ok search=ok read=ok inspect=ok';
  const r3 = runDsh(HOME, 'run-media', ['--profile', 'acceptw5', '--patch', overlay, '--json', prompt]);
  const s3 = summary(r3.stdout);
  const inspectResult = s3.results.find((o) => typeof o.result === 'string' && o.result.startsWith('media_inspect '));
  results.media = {
    exit: r3.status, final: s3.final, stderrTail: (r3.stderr ?? '').slice(-500),
    tools: s3.calls.map((c) => c.tool), statuses: s3.results.map((o) => o.status),
    results: s3.results, mediaDbExists: existsSync(mediaDb),
    imageDelivery: inspectResult?.result?.match(/imageDelivery (\w+)/)?.[1] ?? null,
    deliveredFrames: inspectResult?.result?.match(/Delivered frames[^\n]*/)?.[0]?.slice(0, 200) ?? null,
  };
  if (existsSync(mediaDb)) {
    const db = new DatabaseSync(mediaDb, { readOnly: true });
    try {
      results.media.inspectFrames = db.prepare('SELECT count(*) AS c FROM media_inspect_frames').get().c;
      results.media.evidenceRows = db.prepare('SELECT count(*) AS c FROM media_evidence').get().c;
      results.media.assets = db.prepare('SELECT count(*) AS c FROM media_assets').get().c;
    } finally { db.close(); }
  }
  console.log('MEDIA', JSON.stringify({ exit: results.media.exit, final: results.media.final, tools: results.media.tools, statuses: results.media.statuses, imageDelivery: results.media.imageDelivery, inspectFrames: results.media.inspectFrames }));
}

// --- run 4: real DSH model task uses memory tools ----------------------------------------------
{
  const prompt = 'This is a memory tool usage check. First call the memory_remember tool with content "W5-TOOL-TOKEN: the project launch mascot is the copper heron." and kind "fact". Then call the memory_search tool with query "project codename NEBULA" and limit 3. After both calls, reply with exactly: remembered=<the record id or status from memory_remember>; search=<the number of items returned>';
  const r4 = runDsh(HOME, 'run-memory-tools', ['--profile', 'acceptw5', '--patch', baseOverlayPath, '--json', prompt]);
  const s4 = summary(r4.stdout);
  results.memoryTools = { exit: r4.status, final: s4.final, stderrTail: (r4.stderr ?? '').slice(-400), calls: s4.calls, results: s4.results, statuses: s4.results.map((o) => o.status) };
  const module = await NapiMemoryModule.open({ databasePath: ledger, busyTimeoutMs: 2000, readers: 2 });
  try {
    const owner = { principal: { id: 'owner-console', kind: 'owner-console' }, scopes: [{ kind: 'user', id: 'owner' }], isSubagent: false, roles: ['owner-console'] };
    const ctx = { actor: owner, purpose: 'maintenance', requestId: 'w5-check-tool-memory' };
    const candidates = await module.govern({ action: 'review', statuses: ['candidate'], limit: 50 }, ctx);
    results.memoryTools.candidateHasToken = (candidates.records ?? []).some((r) => String(r.content).includes('copper heron'));
    results.memoryTools.candidateCount = (candidates.records ?? []).length;
  } finally { await module.close(); }
  console.log('MEMORY_TOOLS', JSON.stringify({ exit: results.memoryTools.exit, final: results.memoryTools.final, tools: s4.calls.map((c) => c.tool), statuses: results.memoryTools.statuses, candidateHasToken: results.memoryTools.candidateHasToken }));
}

// --- run 5: stable tool error codes ------------------------------------------------------------
{
  const prompt = 'Tool error-code contract check. Perform these tool calls exactly as specified, even though the ids do not exist: 1) call memory_retract with id "record_w5_missing" and reason "contract check". 2) call media_overview with mediaId "med_w5_missing". 3) call memory_remember with content "" and kind "fact". Then reply with one line per call in the form <tool>=<the exact error code or status text returned>.';
  const r5 = runDsh(HOME, 'run-tool-errors', ['--profile', 'acceptw5', '--patch', baseOverlayPath, '--json', prompt]);
  const s5 = summary(r5.stdout);
  results.toolErrors = { exit: r5.status, final: s5.final, stderrTail: (r5.stderr ?? '').slice(-400), calls: s5.calls, results: s5.results, statuses: s5.results.map((o) => o.status) };
  console.log('TOOL_ERRORS', JSON.stringify({ exit: results.toolErrors.exit, final: results.toolErrors.final, tools: s5.calls.map((c) => c.tool), statuses: results.toolErrors.statuses, results: s5.results.map((o) => String(o.result).slice(0, 180)) }));
}

writeFileSync('.local/w5/main-results.json', JSON.stringify(results, null, 2));
console.log('MAIN_DONE');
