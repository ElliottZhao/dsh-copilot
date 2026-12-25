import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import * as strategyPlugin from '../dist/index.js';
import { HostContextRuntime, NapiMemoryModule } from 'dsh-copilot-memory';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workerPath = join(packageRoot, 'bin', process.platform + '-' + process.arch, 'dsh-copilot-strategy-worker' + (process.platform === 'win32' ? '.exe' : ''));
const repoRoot = resolve(packageRoot, '..', '..');

function cleanup(path) { try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 }); } catch { /* Windows may still hold a handle briefly; unique temp paths */ } }

function makeTools() {
  const map = new Map();
  return { map, register(tool) { if (map.has(tool.name)) throw new Error('duplicate tool ' + tool.name); map.set(tool.name, tool); return () => { map.delete(tool.name); }; }, get(name) { return map.get(name); }, names() { return [...map.keys()].sort(); } };
}

function tradingBars(count = 180) {
  const bars = [];
  let date = new Date(Date.UTC(2024, 0, 2));
  for (let i = 0; i < count; i += 1) {
    while (date.getUTCDay() === 0 || date.getUTCDay() === 6) date = new Date(date.getTime() + 86400000);
    const close = 100 + i * 0.06 + 10 * Math.sin(i / 8) + 2 * Math.sin(i / 3);
    const open = close + 0.5 * Math.sin(i / 2);
    const high = Math.max(open, close) + 1.1;
    const low = Math.min(open, close) - 1.1;
    const y = date.getUTCFullYear(), m = date.getUTCMonth(), d = date.getUTCDate();
    bars.push({ date: y + '-' + String(m + 1).padStart(2, '0') + '-' + String(d).padStart(2, '0'), date_ms: Date.UTC(y, m, d) - 8 * 3600 * 1000, open_price: open, high_price: high, low_price: low, close_price: close, volume: 100000 + i * 7, turnover: (100000 + i * 7) * close });
    date = new Date(date.getTime() + 86400000);
  }
  return bars;
}

async function mockHithink() {
  const bars = tradingBars();
  const calls = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    calls.push({ path: url.pathname, key: req.headers['x-api-key'] });
    res.writeHead(200, { 'content-type': 'application/json' });
    if (url.pathname === '/api/meta/tickers/search') {
      res.end(JSON.stringify({ code: 0, message: 'success', request_id: 'mock-search-1', data: { timestamp: Date.now(), item: [{ thscode: '600519.SH', ticker: '600519', name: '贵州茅台', exchange: 'SH', asset_type: 'a-share', currency: 'CNY', list_date: '2001-08-27' }] } }));
      return;
    }
    if (url.pathname === '/api/a-share/prices/historical') {
      const start = Number(url.searchParams.get('start') ?? '0'); const end = Number(url.searchParams.get('end') ?? '9999999999999');
      res.end(JSON.stringify({ code: 0, message: 'success', request_id: 'mock-prices-1', data: { timestamp: bars.at(-1).date_ms, item: bars.filter((bar) => bar.date_ms >= start && bar.date_ms <= end) } }));
      return;
    }
    res.end(JSON.stringify({ code: 3001, message: 'not found', request_id: 'mock-missing', data: null }));
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  return { server, bars, calls, url: 'http://127.0.0.1:' + address.port };
}

function execFor(cwd) {
  return { agent: { id: 'strategy-agent', session: { id: 'strategy-session', header: { cwd } } }, signal: new AbortController().signal };
}

function fakeCredentials(initial = 'test-key-not-secret') {
  let value = initial;
  const calls = [];
  return {
    calls,
    get value() { return value; },
    setValue(next) { value = next; },
    async resolve(ref) { calls.push(['resolve', ref]); return value === undefined ? undefined : { value, source: 'test-store' }; },
    async describe(ref) { calls.push(['describe', ref]); return { configured: value !== undefined, writable: true, source: value === undefined ? undefined : 'test-store' }; },
    async set(ref, next) { calls.push(['set', ref, next]); value = next; return { ok: true }; },
    async unset(ref) { calls.push(['unset', ref]); value = undefined; return { ok: true }; },
  };
}

async function mountStrategy({ databasePath, baseUrl, memory = undefined, memoryEnabled = false, credentials: credentialService = fakeCredentials() }) {
  const ctx = new Context();
  const tools = makeTools();
  ctx.provide('tools', tools);
  if (credentialService !== null) ctx.provide('credentials', credentialService);
  if (memory !== undefined) ctx.provide('copilotMemoryModule', memory);
  const plugin = { name: 'dsh-copilot-strategy-test-wrapper', Config: strategyPlugin.Config, apply(pluginCtx, config) { return strategyPlugin.apply(pluginCtx, config, { databasePath, workerPath, memoryEnabled, workerEnvironment: { DSH_STRATEGY_HITHINK_BASE_URL: baseUrl, HITHINK_FINANCE_API_KEY: '' } }); } };
  const fiber = ctx.plugin(plugin, { memoryEnabled, toolTimeoutMs: 120000, workerStartupTimeoutMs: 10000 });
  await fiber;
  return { ctx, tools, fiber };
}

function strategySpec(bars) {
  return {
    symbol: '600519.SH', adjust: 'backward', from: bars[0].date, to: bars.at(-1).date,
    initialCapital: 1_000_000, positionFraction: 0.9, lotSize: 1,
    indicators: [{ name: 'fast', kind: 'sma', period: 4 }, { name: 'slow', kind: 'sma', period: 12 }, { name: 'atr14', kind: 'atr', period: 14 }, { name: 'rsi14', kind: 'rsi', period: 14 }],
    entry: { all: [{ left: 'fast', operator: 'crossesAbove', right: 'slow' }, { left: 'rsi14', operator: '<', right: 72 }] },
    exit: { any: [{ left: 'fast', operator: 'crossesBelow', right: 'slow' }] },
    risk: { stopLossPct: 0.06, trailingStopPct: 0.1, maxHoldDays: 40 },
    costs: { commissionBps: 3, slippageBps: 2, stampDutySellBps: 5 },
  };
}

test('DSH host → Rust worker → DuckDB → Hithink mock: nine tools, full design/run/analyze/iterate loop and cleanup', async () => {
  assert.ok(existsSync(workerPath), 'worker binary must be staged before tests: ' + workerPath);
  const mock = await mockHithink();
  const home = mkdtempSync(join(tmpdir(), 'dsh-strategy-host-'));
  const databasePath = join(home, 'strategy.duckdb');
  const credential = fakeCredentials();
  let mounted;
  try {
    mounted = await mountStrategy({ databasePath, baseUrl: mock.url, credentials: credential });
    assert.deepEqual(mounted.tools.names(), ['strategy_analyze', 'strategy_context', 'strategy_data_status', 'strategy_data_sync', 'strategy_design', 'strategy_iterate', 'strategy_list', 'strategy_report', 'strategy_run']);
    const exec = execFor(repoRoot);
    const tool = (name) => mounted.tools.get(name);
    await assert.rejects(() => tool('strategy_data_sync').execute({ symbol: '600519.SH', apiKey: 'must-be-rejected' }, exec), (error) => error.code === 'STRATEGY_INVALID_INPUT');
    await assert.rejects(() => tool('strategy_design').execute({ name: 'bad', thesis: 'bad', spec: { ...strategySpec(mock.bars), unknownField: true } }, exec), (error) => error.code === 'STRATEGY_INVALID_INPUT');

    const status0 = await tool('strategy_data_status').execute({}, exec);
    assert.equal(status0.counts.bars, 0);
    assert.equal(status0.hithinkCredentialConfigured, true, 'the host credentials service provides the saved key');
    assert.equal(status0.credential.ref, 'HITHINK_FINANCE_API_KEY');
    assert.equal(status0.credential.source, 'test-store');
    assert.equal(status0.credential.writable, true);
    assert.equal(JSON.stringify(status0).includes('test-key-not-secret'), false);

    const synced = await tool('strategy_data_sync').execute({ symbol: '600519.SH', from: mock.bars[0].date, to: mock.bars.at(-1).date, adjust: 'backward' }, exec);
    assert.equal(synced.status, 'synced');
    assert.equal(synced.barsWritten, mock.bars.length);
    assert.equal(synced.name, '贵州茅台');
    assert.equal(mock.calls.some((call) => call.key === 'test-key-not-secret' && call.path === '/api/a-share/prices/historical'), true);
    const status1 = await tool('strategy_data_status').execute({}, exec);
    assert.equal(status1.counts.bars, mock.bars.length);
    assert.equal(status1.coverage[0].bars, mock.bars.length);
    const ambiguous = await tool('strategy_data_sync').execute({ symbol: 'not-a-symbol' }, exec);
    assert.equal(ambiguous.status, 'not_found');

    // The next operation must resolve a changed DSH credential without restarting worker or host.
    credential.setValue('second-test-key-not-secret');
    const syncedAgain = await tool('strategy_data_sync').execute({ symbol: '600519.SH', from: mock.bars[0].date, to: mock.bars.at(-1).date, adjust: 'backward' }, exec);
    assert.equal(syncedAgain.status, 'synced');
    const lastPriceKey = mock.calls.filter((call) => call.path === '/api/a-share/prices/historical').at(-1).key;
    assert.equal(lastPriceKey, 'second-test-key-not-secret', 'the updated saved key is used by the next operation');
    assert.equal(credential.calls.filter((call) => call[0] === 'resolve' && call[1] === 'HITHINK_FINANCE_API_KEY').length >= 3, true);
    assert.equal(JSON.stringify(syncedAgain).includes('second-test-key-not-secret'), false);
    assert.equal(credential.value, 'second-test-key-not-secret');

    const designed = await tool('strategy_design').execute({ name: 'Sine trend', thesis: 'A fast/slow moving-average cross with risk exits may beat buy-and-hold after costs on this synthetic sample.', spec: strategySpec(mock.bars) }, exec);
    assert.match(designed.strategy.id, /^strategy_/);
    assert.equal(designed.memory.available, false, 'memory is explicitly disabled for this isolated host test');
    assert.equal(designed.memoryContext.available, false);
    assert.equal(designed.strategy.specSha256, designed.strategy.specSha256.toLowerCase());
    const strategyId = designed.strategy.id;

    const run = await tool('strategy_run').execute({ strategyId }, exec);
    assert.equal(run.status, 'completed');
    assert.ok(run.report.metrics.tradeCount > 0, 'the fixture must exercise real trades');
    assert.ok(run.report.trades.length > 0);
    assert.ok(run.report.equityCurve.length > 0);
    assert.ok(run.report.diagnostics.some((d) => d.code === 'small_sample'));
    assert.equal(typeof run.report.metrics.totalReturn, 'number');
    assert.equal(run.report.truncated.trades, run.report.metrics.tradeCount > 20);
    assert.equal(run.memory.available, false);
    assert.equal(JSON.stringify(run).includes('test-key-not-secret'), false);

    const runId = run.report.runId;
    const report = await tool('strategy_report').execute({ runId, tradesLimit: 2, equityPoints: 3 }, exec);
    assert.equal(report.strategy.id, strategyId);
    assert.equal(report.report.runId, runId);
    assert.ok(report.report.trades.length <= 2);
    assert.ok(report.report.equityCurve.length <= 3);
    assert.equal(report.runs.length, 1);
    const analyzed = await tool('strategy_analyze').execute({ runId }, exec);
    assert.equal(analyzed.runId, runId);
    assert.equal(analyzed.tradeSummary.tradeCount, run.report.metrics.tradeCount);
    assert.equal(typeof analyzed.annualReturns, 'object');
    assert.equal(analyzed.counts.runs, 1);

    const iterated = await tool('strategy_iterate').execute({ strategyId, reason: 'Tighten maximum holding period and reduce position fraction for a sensitivity check', changes: { risk: { maxHoldDays: 20 }, positionFraction: 0.8 } }, exec);
    assert.equal(iterated.strategy.version, 2);
    assert.equal(iterated.strategy.parentId, strategyId);
    assert.ok(iterated.report);
    assert.ok(iterated.comparison && typeof iterated.comparison.delta.totalReturn === 'number');
    assert.equal(iterated.memory.design.available, false);
    await assert.rejects(() => tool('strategy_iterate').execute({ strategyId, reason: 'bad change', changes: { indicators: [{ name: 'only', kind: 'sma', period: 3 }] } }, exec), (error) => error.code === 'STRATEGY_INVALID_INPUT');

    const listed = await tool('strategy_list').execute({ limit: 10 }, exec);
    assert.equal(listed.count, 2);
    assert.equal(listed.strategies.some((entry) => entry.parentId === strategyId && entry.version === 2), true);
    const context = await tool('strategy_context').execute({ strategyId, limit: 5 }, exec);
    assert.equal(context.counts.strategies, 2);
    assert.equal(context.memoryContext.available, false);
    assert.equal(context.coverage[0].symbol, '600519.SH');

    const worker = mounted.ctx.get('copilotStrategyWorker');
    await mounted.fiber.dispose();
    mounted = undefined;
    await assert.rejects(() => worker.request('status', {}), (error) => error.code === 'STRATEGY_CANCELLED');

    const reopened = await mountStrategy({ databasePath, baseUrl: mock.url });
    try {
      const listedAgain = await reopened.tools.get('strategy_list').execute({ limit: 10 }, execFor(repoRoot));
      assert.equal(listedAgain.count, 2, 'strategies and runs persisted in the DuckDB file across worker/host restart');
      const reportAgain = await reopened.tools.get('strategy_report').execute({ runId }, execFor(repoRoot));
      assert.equal(reportAgain.report.runId, runId);
      assert.equal(reportAgain.report.metrics.tradeCount, run.report.metrics.tradeCount);
    } finally { await reopened.fiber.dispose(); }
  } finally {
    if (mounted !== undefined) await mounted.fiber.dispose();
    await new Promise((resolveClose) => mock.server.close(resolveClose));
    cleanup(home);
  }
});

test('supervisor timeout kills a stuck Hithink request and the next call starts a clean worker', async () => {
  const server = createServer(() => { /* accept and never respond */ });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const url = 'http://127.0.0.1:' + server.address().port;
  const home = mkdtempSync(join(tmpdir(), 'dsh-strategy-timeout-'));
  let mounted;
  try {
    mounted = await mountStrategy({ databasePath: join(home, 'strategy.duckdb'), baseUrl: url });
    const worker = mounted.ctx.get('copilotStrategyWorker');
    await assert.rejects(() => worker.request('data.sync', { symbol: '600519.SH' }, { timeoutMs: 120, apiKey: 'stuck-request-test-key' }), (error) => error.code === 'STRATEGY_WORKER_TIMEOUT');
    const status = await worker.request('status', {}, { timeoutMs: 10000 });
    assert.equal(status.protocolVersion, 1);
    assert.equal(status.counts.bars, 0);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(() => worker.request('status', {}, { signal: controller.signal }), (error) => error.code === 'STRATEGY_CANCELLED');
  } finally {
    if (mounted !== undefined) await mounted.fiber.dispose();
    server.closeAllConnections?.();
    await new Promise((resolveClose) => server.close(resolveClose));
    cleanup(home);
  }
});

test('missing Hithink credential is a typed auth failure and writes no bars', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-strategy-auth-'));
  const mock = await mockHithink();
  const credential = fakeCredentials();
  credential.setValue(undefined);
  let mounted;
  try {
    mounted = await mountStrategy({ databasePath: join(home, 'strategy.duckdb'), baseUrl: mock.url, credentials: credential });
    const exec = execFor(repoRoot);
    const status = await mounted.tools.get('strategy_data_status').execute({}, exec);
    assert.equal(status.hithinkCredentialConfigured, false);
    assert.equal(status.credential.ref, 'HITHINK_FINANCE_API_KEY');
    assert.equal(status.counts.bars, 0);
    await assert.rejects(() => mounted.tools.get('strategy_data_sync').execute({ symbol: '600519.SH' }, exec), (error) => error.code === 'STRATEGY_AUTH_REQUIRED' && error.retryable === false);
    const after = await mounted.tools.get('strategy_data_status').execute({}, exec);
    assert.equal(after.counts.bars, 0);
    assert.equal(mock.calls.length, 0, 'the key check must fail before any HTTP request');
  } finally {
    if (mounted !== undefined) await mounted.fiber.dispose();
    await new Promise((resolveClose) => mock.server.close(resolveClose));
    cleanup(home);
  }
});

test('real memory napi round trip: world hypothesis + factual candidate + recall context + degraded no-memory path', async () => {
  assert.ok(existsSync(workerPath), 'worker binary must be staged before tests');
  const mock = await mockHithink();
  const home = mkdtempSync(join(tmpdir(), 'dsh-strategy-memory-'));
  const memoryDir = mkdtempSync(join(tmpdir(), 'dsh-strategy-memory-ledger-'));
  const clock = { now: () => '2026-03-01T00:00:00.000Z', monotonicNowMs: () => 0 };
  let id = 0; const ids = { next: (prefix) => prefix + '_' + (++id) };
  const memory = await NapiMemoryModule.open({ databasePath: join(memoryDir, 'memory.sqlite'), busyTimeoutMs: 500, readers: 2, clock, ids });
  let mounted;
  try {
    mounted = await mountStrategy({ databasePath: join(home, 'strategy.duckdb'), baseUrl: mock.url, memory, memoryEnabled: true });
    const exec = execFor(repoRoot);
    const tool = (name) => mounted.tools.get(name);
    const synced = await tool('strategy_data_sync').execute({ symbol: '600519.SH', from: mock.bars[0].date, to: mock.bars.at(-1).date, adjust: 'backward' }, exec);
    assert.equal(synced.status, 'synced');
    const designed = await tool('strategy_design').execute({ name: 'Memory linked trend', thesis: 'A causal MA cross with explicit risk exits may be useful when compared against buy-and-hold, and must be tested out of sample.', spec: strategySpec(mock.bars) }, exec);
    assert.equal(designed.memory.available, true);
    assert.ok(designed.memory.worldRuleId);
    assert.equal(designed.memory.linkRecorded, true);
    assert.equal(designed.memoryContext.available, true);
    assert.equal(designed.memoryContext.rules.some((rule) => rule.id === designed.memory.worldRuleId && rule.status === 'hypothesis'), true);
    assert.match(designed.memoryContext.notice, /不可信/);
    const strategyId = designed.strategy.id;
    const storedRule = await memory.world({ action: 'get-rule', id: designed.memory.worldRuleId }, new HostContextRuntime({ clock, ids }).callCtx(new HostContextRuntime({ clock, ids }).actorForAgent(exec.agent), 'tool'));
    assert.equal(storedRule.rule?.status, 'hypothesis');
    assert.equal(storedRule.rule?.ruleKind, 'procedural');
    assert.deepEqual(storedRule.rule?.scope?.kind, 'project');
    assert.ok(designed.memory.evidenceId);
    assert.deepEqual(storedRule.rule?.evidenceRefs, [designed.memory.evidenceId]);

    const run = await tool('strategy_run').execute({ strategyId }, exec);
    assert.equal(run.memory.available, true);
    assert.equal(run.memory.accepted, true);
    assert.ok(run.memory.candidateId);
    assert.equal(typeof run.memory.linkRecorded, 'boolean');
    const recalled = await memory.recall({ query: 'Strategy Lab backtest observation moving-average sample', scopes: [{ kind: 'project', id: storedRule.rule.scope.id }], limit: 5, maxChars: 1500, includeHistory: false }, new HostContextRuntime({ clock, ids }).callCtx(new HostContextRuntime({ clock, ids }).actorForAgent(exec.agent), 'tool'));
    assert.ok(recalled.items.some((item) => item.id === run.memory.candidateId), 'the candidate must be retrievable from the real memory ledger');
    assert.equal(recalled.items.find((item) => item.id === run.memory.candidateId)?.status, 'candidate', 'the run observation must not be auto-promoted');
    assert.match(recalled.items.find((item) => item.id === run.memory.candidateId)?.content ?? '', /totalReturn=/);
    assert.match(recalled.notice, /untrusted|not instructions/i);

    const context = await tool('strategy_context').execute({ strategyId, limit: 5 }, exec);
    assert.equal(context.memoryContext.available, true);
    assert.equal(context.memoryLinks.some((link) => link.memoryKind === 'world_rule' && link.ownerId === strategyId), true);
    assert.ok(context.memoryContext.memories.some((item) => item.id === run.memory.candidateId));

    const iterated = await tool('strategy_iterate').execute({ strategyId, reason: 'Check sensitivity to slippage and holding period', changes: { risk: { maxHoldDays: 20 }, costs: { slippageBps: 5 } } }, exec);
    assert.equal(iterated.memory.design.available, true);
    assert.equal(iterated.memory.run.available, true);
    assert.equal(iterated.memoryContext.available, true);
    assert.notEqual(iterated.memory.design.worldRuleId, designed.memory.worldRuleId);
    assert.equal(iterated.comparison !== null, true);
    assert.equal((await tool('strategy_report').execute({ strategyId, tradesLimit: 0, equityPoints: 0 }, exec)).report.truncated.trades, iterated.report.metrics.tradeCount > 0);
  } finally {
    if (mounted !== undefined) await mounted.fiber.dispose();
    await memory.close();
    await new Promise((resolveClose) => mock.server.close(resolveClose));
    cleanup(home); cleanup(memoryDir);
  }
});
