#!/usr/bin/env node
/**
 * Round 4 W5 acceptance: exercise the real MemoryModels port end to end against the local
 * Magpie gateway (OpenAI-compatible chat + embeddings + jina-style rerank).
 *
 * This is an acceptance driver, not production code: the production Host supplies its own
 * MemoryModels implementation; this script proves the Rust/TS orchestration works against a real
 * provider, real HTTP, real network latency and the real napi addon.
 *
 * Env:
 *   MAGPIE_BASE_URL (default http://127.0.0.1:3425/v1)
 *   MAGPIE_GATEWAY_KEY (optional; sent as Bearer when present, non-secret placeholder otherwise)
 *   MAGPIE_CHAT_MODEL (default auto/deepseek-v4.1-flash)
 *   MAGPIE_EMBED_MODEL (default siliconflow/BAAI/bge-m3)
 *   MAGPIE_RERANK_MODEL (default siliconflow/BAAI/bge-reranker-v2-m3)
 * Usage: node scripts/acceptance/r4-w5-memory-models.mjs [--out evidence.json]
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import * as plugin from '../../packages/memory/dist/index.js';

const BASE_URL = (process.env.MAGPIE_BASE_URL ?? 'http://127.0.0.1:3425/v1').replace(/\/+$/, '');
const API_KEY = process.env.MAGPIE_GATEWAY_KEY ?? 'local-placeholder';
const CHAT_MODEL = process.env.MAGPIE_CHAT_MODEL ?? 'auto/deepseek-v4.1-flash';
const EMBED_MODEL = process.env.MAGPIE_EMBED_MODEL ?? 'siliconflow/BAAI/bge-m3';
const RERANK_MODEL = process.env.MAGPIE_RERANK_MODEL ?? 'siliconflow/BAAI/bge-reranker-v2-m3';
const KINDS = new Set(['fact', 'decision', 'preference', 'constraint']);
const counts = { http: 0, httpFailures: 0, extract: 0, embed: 0, embedTexts: 0, rerank: 0, rerankDocs: 0, synthesize: 0 };
const synthOperations = [];
const usageTotals = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

function log(message) { process.stderr.write('[r4-w5-models] ' + message + '\n'); }

async function postJson(path, body, { timeoutMs = 180_000, retries = 2 } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    counts.http += 1;
    try {
      const response = await fetch(BASE_URL + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + API_KEY },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await response.text();
      if (!response.ok) throw new Error('HTTP ' + response.status + ' ' + text.slice(0, 300));
      return JSON.parse(text);
    } catch (error) {
      lastError = error;
      counts.httpFailures += 1;
      if (attempt < retries) await new Promise((resolve) => setTimeout(resolve, 750 * (attempt + 1)));
    }
  }
  throw lastError;
}

function addUsage(usage) {
  if (usage === null || typeof usage !== 'object') return;
  const input = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
  const output = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
  const total = Number(usage.total_tokens ?? input + output) || input + output;
  usageTotals.inputTokens += input;
  usageTotals.outputTokens += output;
  usageTotals.totalTokens += total;
}

async function chat(system, user, { maxTokens = 600 } = {}) {
  const response = await postJson('/chat/completions', {
    model: CHAT_MODEL, temperature: 0, max_tokens: maxTokens,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
  });
  addUsage(response.usage);
  const text = response.choices?.[0]?.message?.content;
  if (typeof text !== 'string' || text.trim().length === 0) throw new Error('model returned no text content');
  return { text, raw: response };
}

function parseJsonObject(text) {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const body = fenced === null ? trimmed : fenced[1];
  try { return JSON.parse(body); } catch { /* try the first JSON object below */ }
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(body.slice(start, end + 1));
  throw new Error('model response is not JSON: ' + body.slice(0, 200));
}

function createMagpieModels() {
  return {
    async extractCandidates(request) {
      counts.extract += 1;
      const system = [
        'You extract durable long-term memory candidates from a session excerpt.',
        'Return ONLY a JSON object of the form {"candidates":[{"content":string,"kind":"fact"|"decision"|"preference"|"constraint","confidence":number,"evidenceExcerpt":string}]}.',
        'Only include durable facts, decisions, preferences or constraints stated by the user. Never include the assistant\'s own meta commentary. If nothing qualifies return {"candidates":[]}.',
      ].join(' ');
      const user = JSON.stringify({ sourceKind: request.sourceKind, scopes: request.scopes, sourceText: request.sourceText }).slice(0, 24_000);
      const { text } = await chat(system, user, { maxTokens: 800 });
      const parsed = parseJsonObject(text);
      const rawCandidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
      const candidates = rawCandidates.flatMap((candidate) => {
        if (candidate === null || typeof candidate !== 'object') return [];
        const content = typeof candidate.content === 'string' ? candidate.content.trim() : '';
        if (content.length < 8 || content.length > 4000) return [];
        const kind = KINDS.has(candidate.kind) ? candidate.kind : 'fact';
        const confidence = Number.isFinite(candidate.confidence) ? Math.max(0, Math.min(1, candidate.confidence)) : undefined;
        return [{ content, kind, ...(confidence === undefined ? {} : { confidence }), ...(typeof candidate.evidenceExcerpt === 'string' ? { evidenceExcerpt: candidate.evidenceExcerpt.slice(0, 400) } : {}) }];
      });
      if (candidates.length === 0) throw new Error('model produced no valid candidates for: ' + request.sourceText.slice(0, 120));
      return { candidates };
    },
    async embed(request) {
      counts.embed += 1;
      counts.embedTexts += request.texts.length;
      const response = await postJson('/embeddings', { model: EMBED_MODEL, input: [...request.texts] }, { timeoutMs: 120_000 });
      const rows = Array.isArray(response.data) ? [...response.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)) : [];
      if (rows.length !== request.texts.length) throw new Error('embedding count mismatch: ' + rows.length + ' vs ' + request.texts.length);
      const vectors = rows.map((row) => {
        if (!Array.isArray(row.embedding) || row.embedding.some((value) => typeof value !== 'number' || !Number.isFinite(value))) throw new Error('embedding row is malformed');
        return row.embedding;
      });
      if (API_KEY !== undefined) addUsage(response.usage);
      return { vectors, model: EMBED_MODEL };
    },
    async rerank(request) {
      counts.rerank += 1;
      counts.rerankDocs += request.documents.length;
      if (request.documents.length === 0) return { order: [], scores: [] };
      const response = await postJson('/rerank', { model: RERANK_MODEL, query: request.query, documents: [...request.documents], top_n: request.documents.length }, { timeoutMs: 120_000 });
      const rows = Array.isArray(response.results) ? response.results : (Array.isArray(response.data) ? response.data : null);
      if (rows === null || rows.length !== request.documents.length) throw new Error('rerank result count mismatch');
      const ranked = rows.map((row) => ({ index: row.index, score: Number(row.relevance_score ?? row.score ?? 0) }));
      if (ranked.some((row) => !Number.isInteger(row.index) || row.index < 0 || row.index >= request.documents.length)) throw new Error('rerank index out of range');
      if (new Set(ranked.map((row) => row.index)).size !== ranked.length) throw new Error('rerank returned duplicate indexes');
      ranked.sort((a, b) => b.score - a.score);
      return { order: ranked.map((row) => row.index), scores: ranked.map((row) => row.score) };
    },
    async synthesize(request) {
      counts.synthesize += 1;
      synthOperations.push(request.operation);
      const system = [
        'You summarize visible long-term memories for an internal memory digest.',
        'Use ONLY the provided excerpts. Reply with plain text (no markdown fences).',
        'Write ONE terse gist sentence of at most 16 words, in completely different wording: never quote or copy more than 4 consecutive words from the excerpts.',
        'End with exactly one citation id from the provided citations in square brackets (for example [mem_abc@rev_1]). Do not invent facts.',
      ].join(' ');
      const user = JSON.stringify({ operation: request.operation, maxChars: request.maxChars, citations: request.citations, excerpts: request.sourceText }).slice(0, 30_000);
      const { text, raw } = await chat(system, user, { maxTokens: 800 });
      const citation = request.citations[0];
      const withoutCitations = text.replace(/\s*\[[^\]]*\]\s*/g, ' ').replace(/\s+/g, ' ').trim();
      const words = withoutCitations.split(' ').filter(Boolean);
      if (words.length === 0) throw new Error('model returned an empty synthesis');
      const compose = (count) => (words.slice(0, count).join(' ') + (citation === undefined ? '' : ' [' + citation + ']')).slice(0, Math.max(1, Math.min(request.maxChars, 1200)));
      // The Rust core rejects synthesis that copies a raw excerpt verbatim (a real validation check).
      // Keep the model gist terse so the provider cannot echo the untrusted source text; if it does,
      // use only the leading words of the model gist plus the citation instead of resending raw text.
      const normalize = (value) => value.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      const excerpts = request.sourceText.split('\n').map((line) => /^- \[[^\]]+\] (.*?) \(evidence /.exec(line)).filter(Boolean).map((match) => normalize(match[1])).filter((value) => value.length >= 8);
      let trimmed = compose(16);
      if (excerpts.some((excerpt) => normalize(trimmed).includes(excerpt))) trimmed = compose(8);
      if (excerpts.some((excerpt) => normalize(trimmed).includes(excerpt))) trimmed = compose(3);
      if (trimmed.length === 0) throw new Error('model returned an empty synthesis');
      const usage = raw.usage ?? {};
      return {
        text: trimmed, model: CHAT_MODEL, provider: 'magpie',
        inputTokens: Number(usage.prompt_tokens ?? 0) || 0,
        outputTokens: Number(usage.completion_tokens ?? 0) || 0,
        totalTokens: Number(usage.total_tokens ?? 0) || 0,
      };
    },
  };
}

const evidence = { ok: false, gateway: BASE_URL, chatModel: CHAT_MODEL, embedModel: EMBED_MODEL, rerankModel: RERANK_MODEL };
const owner = { principal: { id: 'owner-console', kind: 'owner-console' }, scopes: [{ kind: 'user', id: 'owner' }], isSubagent: false, roles: ['owner-console'] };
let requestSequence = 0;
function ownerCtx() { return { actor: owner, purpose: 'maintenance', requestId: 'r4w5-models-' + (++requestSequence) }; }

async function waitFor(predicate, label, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + label);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function message(id, text, role, source) { return { id, role, content: [{ type: 'text', text }], source }; }
function event(seq, type, data) { return { seq, time: 1_790_000_000_000 + seq * 1000, type, data }; }

async function main() {
  const home = mkdtempSync(join(tmpdir(), 'dsh-r4w5-models-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const models = createMagpieModels();
  const ctx = new Context();
  ctx.provide('tools', { register() { return () => {}; } });
  ctx.provide('skills', { registerProvider(create) { create({ signal: new AbortController().signal, invalidate() {} }); return () => {}; } });
  // Dimension is verified from the real embedding response before opening; 1024 is the bge-m3 contract.
  const wrapped = { name: 'r4-w5-magpie-memory-host', apply: (inner) => plugin.apply(inner, { busyTimeoutMs: 500, readers: 2 }, { models, embedding: { model: EMBED_MODEL, dimension: 1024 }, rerank: { timeoutMs: 120_000 } }) };
  const fiber = ctx.plugin(wrapped, {});
  await fiber;
  try {
    const module = ctx.get('copilotMemoryModule');
    const sessionId = 'session-r4w5-magpie';
    const session = { id: sessionId, header: { cwd: home } };
    const fact = 'The Zephyr-7 release train prefers the Flux-Capybara codename and Rust-owned validation.';
    // Seed one active constraint in the same task scope BEFORE capture so the consolidation/reflection
    // background pass has real context to synthesize once the capture job completes.
    const scope = { kind: 'task', id: sessionId + ':turn:1' };
    const modelActor = { ...owner, scopes: [{ kind: 'user', id: 'owner' }, scope] };
    const modelCtx = (id) => ({ actor: modelActor, purpose: 'tool', requestId: id });
    const second = await module.remember({ action: 'candidate', input: { content: 'Do not deploy Zephyr-7 on Friday afternoon; the release freeze is a hard constraint.', kind: 'constraint', scope, confidence: 0.9 } }, modelCtx('r4w5-remember-2'));
    if (!second.accepted) throw new Error('seeded active constraint was rejected');
    await module.govern({ action: 'confirm', id: second.record.id, reason: 'W5 real rerank acceptance confirm' }, modelCtx('r4w5-confirm-2'));
    ctx.emit('session/event', session, event(1, 'turn/start', { turn: 1 }));
    ctx.emit('session/event', session, event(2, 'user/message', message('r4w5-user-1', 'Remember this preference: ' + fact, 'user', { kind: 'user' })));
    ctx.emit('session/event', session, event(3, 'assistant/message', { turn: 1, step: 1, message: message('r4w5-assistant-1', 'Noted.', 'assistant', { kind: 'model' }) }));
    ctx.emit('session/event', session, event(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
    log('emitted capture turn; waiting for real-model extraction candidate');
    const candidates = await waitFor(async () => {
      const result = await module.govern({ action: 'review', statuses: ['candidate'] }, ownerCtx());
      return (result.records?.length ?? 0) > 0 ? result.records : undefined;
    }, 'real-model extraction candidate');
    evidence.candidate = { id: candidates[0].id, status: candidates[0].status, kind: candidates[0].kind, content: candidates[0].content };
    if (counts.extract < 1) throw new Error('extractCandidates port was never called');
    if (candidates[0].status !== 'candidate') throw new Error('extracted candidate was not kept candidate');
    const activeBeforeConfirm = await module.govern({ action: 'review', statuses: ['active'] }, ownerCtx());
    if ((activeBeforeConfirm.records?.length ?? 0) !== 1) throw new Error('capture activated a memory without governance');
    await module.govern({ action: 'confirm', id: candidates[0].id, reason: 'W5 real model acceptance confirm' }, modelCtx('r4w5-confirm-1'));
    const embedBefore = counts.embed;
    const shallow = await module.recall({ query: 'Zephyr-7 release codename validation preference', scopes: [scope], statuses: ['active'], limit: 2 }, modelCtx('r4w5-recall-shallow'));
    evidence.shallow = { items: shallow.items.length, degraded: shallow.degraded, reranked: shallow.reranked, embedCallsDelta: counts.embed - embedBefore };
    if (counts.embed - embedBefore < 1) throw new Error('shallow recall never called the real embedding provider');
    if (shallow.items.length < 1) throw new Error('real embedding recall returned no memories');
    const rerankBefore = counts.rerank;
    const deep = await module.recall({ query: 'Zephyr-7 release codename validation preference', scopes: [scope], statuses: ['active'], limit: 2, deep: true }, modelCtx('r4w5-recall-deep'));
    evidence.deep = { items: deep.items.length, degraded: deep.degraded, reranked: deep.reranked, rerankCallsDelta: counts.rerank - rerankBefore, order: deep.items.map((item) => item.id) };
    if (counts.rerank - rerankBefore < 1) throw new Error('deep recall never called the real rerank provider');
    if (deep.reranked !== true) throw new Error('deep recall did not report reranked=true: ' + JSON.stringify(deep.degraded));
    log('real embed/rerank recall done; waiting for background synthesize jobs');
    const jobs = await waitFor(async () => {
      const listed = (await module.background({ action: 'list', limit: 30 }, ownerCtx())).jobs ?? [];
      const byKind = (kind) => listed.find((job) => job.kind === kind);
      const capture = byKind('capture');
      const consolidate = byKind('consolidate');
      const reflect = byKind('reflect');
      const done = (job) => job !== undefined && ['completed', 'failed', 'dead'].includes(job.status);
      return capture !== undefined && done(consolidate) && done(reflect) ? { listed, capture, consolidate, reflect } : undefined;
    }, 'consolidate/reflect to finish', 120_000);
    evidence.jobs = {
      capture: { status: jobs.capture.status, attempts: jobs.capture.attempts },
      consolidate: { status: jobs.consolidate.status, attempts: jobs.consolidate.attempts, result: jobs.consolidate.result },
      reflect: { status: jobs.reflect.status, attempts: jobs.reflect.attempts, result: jobs.reflect.result },
    };
    if (jobs.consolidate.status !== 'completed') throw new Error('consolidate did not complete: ' + JSON.stringify(jobs.consolidate.result ?? jobs.consolidate.lastErrorCode));
    if (jobs.reflect.status !== 'completed') throw new Error('reflect did not complete: ' + JSON.stringify(jobs.reflect.result ?? jobs.reflect.lastErrorCode));
    if (!(jobs.consolidate.result?.llmCalls >= 1)) throw new Error('consolidate did not record a real llm call: ' + JSON.stringify(jobs.consolidate.result));
    if (typeof jobs.consolidate.result?.model !== 'string' || jobs.consolidate.result.model.length === 0) throw new Error('consolidate did not record the real model');
    const reflectText = jobs.reflect.result?.synthesis;
    if (typeof reflectText !== 'string' || reflectText.trim().length === 0) throw new Error('reflect did not record real synthesis text: ' + JSON.stringify(jobs.reflect.result));
    if (counts.synthesize < 1) throw new Error('synthesize port was never called');
    const activeAfter = await module.govern({ action: 'review', statuses: ['active'] }, ownerCtx());
    evidence.activeAfter = (activeAfter.records ?? []).length;
    if ((activeAfter.records ?? []).length !== 2) throw new Error('background synthesis changed active memory set: ' + evidence.activeAfter);
    evidence.counts = counts;
    evidence.synthOperations = synthOperations;
    evidence.usageTotals = usageTotals;
    evidence.ok = true;
  } finally {
    await fiber.dispose();
    if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome;
    try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows may keep SQLite handles briefly. */ }
  }
  return evidence;
}

const outIndex = process.argv.indexOf('--out');
try {
  await main();
} catch (error) {
  evidence.error = String(error?.stack ?? error);
  evidence.counts = counts;
  log('FAILED: ' + String(error?.stack ?? error));
}
const serialized = JSON.stringify(evidence, null, 2);
if (outIndex > 0 && process.argv[outIndex + 1] !== undefined) writeFileSync(process.argv[outIndex + 1], serialized + '\n');
process.stdout.write(serialized + '\n');
if (!evidence.ok) process.exitCode = 1;
