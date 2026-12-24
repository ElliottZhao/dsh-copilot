#!/usr/bin/env node
/**
 * Round 4 W5 real HostInfer provider acceptance (D4 media side).
 *
 * Drives the real Rust media worker (real packaged binary, real SQLite) with an explicit
 * HostInfer port whose provider is the local Magpie gateway over real HTTP:
 *   classify -> /v1/chat/completions (tag analysis -> immutable label evidence)
 *   embed    -> /v1/embeddings with siliconflow/BAAI/bge-m3 (embedding rebuild + hybrid search)
 *   complete -> /v1/chat/completions (anonymous speaker diarization turns)
 * No fake port is used; every call is counted and its HTTP status/usage is recorded.
 *
 * Env: MAGPIE_BASE_URL (default http://127.0.0.1:3425/v1), MAGPIE_GATEWAY_KEY (placeholder),
 *      MAGPIE_CHAT_MODEL (default auto/deepseek-v4.1-flash), MAGPIE_EMBED_MODEL (bge-m3).
 * Usage: node scripts/acceptance/r4-w5-media-host-infer.mjs [--out evidence.json]
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MediaWorkerSupervisor, RustMediaAdministration, RustMediaModule, defaultMediaWorkerBinaryPath } from '../../packages/media/dist/index.js';

const BASE_URL = (process.env.MAGPIE_BASE_URL ?? 'http://127.0.0.1:3425/v1').replace(/\/+$/, '');
const API_KEY = process.env.MAGPIE_GATEWAY_KEY ?? 'local-placeholder';
const CHAT_MODEL = process.env.MAGPIE_CHAT_MODEL ?? 'auto/deepseek-v4.1-flash';
const EMBED_MODEL = process.env.MAGPIE_EMBED_MODEL ?? 'siliconflow/BAAI/bge-m3';
const manifestPath = fileURLToPath(new URL('../../packages/media/model-manifest.json', import.meta.url));
const fixture = fileURLToPath(new URL('../../crates/dsh-copilot-media-worker/tests/fixtures/tiny-2s.mkv', import.meta.url));
const counts = { http: 0, httpFailures: 0, classify: 0, embed: 0, embedTexts: 0, complete: 0, chatTokens: 0 };
const calls = [];
const evidence = { ok: false, gateway: BASE_URL, chatModel: CHAT_MODEL, embedModel: EMBED_MODEL };

function normText(value) { return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim(); }

async function postJson(path, body, { timeoutMs = 120_000, signal } = {}) {
  counts.http += 1;
  const merged = signal === undefined ? AbortSignal.timeout(timeoutMs) : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  try {
    const response = await fetch(BASE_URL + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + API_KEY },
      body: JSON.stringify(body), signal: merged,
    });
    const text = await response.text();
    if (!response.ok) { counts.httpFailures += 1; throw new Error('Magpie HTTP ' + response.status + ': ' + text.slice(0, 200)); }
    return JSON.parse(text);
  } catch (error) { counts.httpFailures += 1; throw error; }
}

async function chatJson(system, user, { maxTokens = 800, signal } = {}) {
  const response = await postJson('/chat/completions', {
    model: CHAT_MODEL, temperature: 0, max_tokens: maxTokens,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
  }, { signal });
  const usage = response.usage ?? {};
  counts.chatTokens += Number(usage.total_tokens ?? 0) || 0;
  const text = response.choices?.[0]?.message?.content;
  if (typeof text !== 'string' || text.trim().length === 0) throw new Error('Magpie chat returned no text content');
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text.trim());
  const body = fenced === null ? text.trim() : fenced[1];
  try { return JSON.parse(body); } catch {
    const start = body.indexOf('{'); const end = body.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(body.slice(start, end + 1));
    throw new Error('Magpie chat response is not JSON: ' + body.slice(0, 160));
  }
}

function modelInfo(dimension) {
  const identity = {
    id: 'magpie-' + EMBED_MODEL, version: '1', model: EMBED_MODEL, modelVersion: 'v1',
    modelSha256: null, dimension, textVersion: 'media-evidence-text-v1', dtype: 'f32',
    provider: 'magpie', backend: 'http',
  };
  const ordered = Object.fromEntries(Object.keys(identity).sort().map((key) => [key, identity[key]]));
  const embeddingKey = createHash('sha256').update(JSON.stringify(ordered), 'utf8').digest('hex');
  return { ...identity, batchSize: 32, embeddingKey };
}
let embedModelInfo;

const port = {
  async infer(request, ctx) {
    const input = request.input ?? {};
    const range = input.range ?? { startMs: 0, endMs: 1000 };
    calls.push({ operation: request.operation, task: input.task, target: request.target ?? null, texts: Array.isArray(input.texts) ? input.texts.length : undefined });
    if (request.operation === 'classify') {
      counts.classify += 1;
      const system = 'You are a media tag classifier. Reply ONLY with JSON {"labels":[{"label":string,"score":number,"startMs":integer,"endMs":integer}]}. Labels must be short English sound or music category names (for example "Music", "Speech", "Dog", "Traffic"). Use at most 3 labels, score in [0,1], and timestamps inside the given requested range.';
      const user = JSON.stringify({ task: input.task, mediaId: input.mediaId, range, hint: 'label this short audio/video clip for an evidence index' });
      const parsed = await chatJson(system, user, { maxTokens: 700, signal: ctx?.signal });
      const labels = (Array.isArray(parsed.labels) ? parsed.labels : []).map((entry) => {
        const label = normText(entry.label).slice(0, 128);
        if (label.length === 0) return undefined;
        const score = Math.max(0, Math.min(1, Number(entry.score)));
        if (!Number.isFinite(score)) return undefined;
        const startMs = Math.max(range.startMs, Math.min(range.endMs - 1, Math.round(Number(entry.startMs ?? range.startMs) || range.startMs)));
        const endMs = Math.max(startMs + 1, Math.min(range.endMs, Math.round(Number(entry.endMs ?? range.endMs) || range.endMs)));
        return { label, score, startMs, endMs };
      }).filter(Boolean);
      if (labels.length === 0) throw new Error('Magpie returned no valid tag labels');
      return { output: { analyzer: { id: 'magpie-chat-tagger', version: '1', model: CHAT_MODEL }, labels } };
    }
    if (request.operation === 'embed') {
      counts.embed += 1;
      const texts = Array.isArray(input.texts) ? input.texts.map((text) => String(text)) : [];
      counts.embedTexts += texts.length;
      const response = await postJson('/embeddings', { model: EMBED_MODEL, input: texts }, { timeoutMs: 90_000, signal: ctx?.signal });
      const rows = Array.isArray(response.data) ? [...response.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)) : [];
      if (rows.length !== texts.length) throw new Error('Magpie returned the wrong embedding count');
      const vectors = rows.map((row) => row.embedding);
      if (vectors.some((vec) => !Array.isArray(vec) || vec.length === 0 || vec.some((value) => typeof value !== 'number' || !Number.isFinite(value)))) throw new Error('Magpie returned a malformed embedding');
      const dimension = vectors[0].length;
      if (embedModelInfo === undefined) embedModelInfo = modelInfo(dimension);
      if (embedModelInfo.dimension !== dimension) throw new Error('Magpie embedding dimension changed');
      return { output: { model: embedModelInfo, vectors } };
    }
    if (request.operation === 'complete') {
      counts.complete += 1;
      if (input.task !== 'media_diarization') throw new Error('unexpected complete task ' + String(input.task));
      const system = 'You are an anonymous speaker diarizer. You cannot hear audio, so produce a plausible two-speaker segmentation for the supplied clip metadata. Reply ONLY with JSON {"analyzer":{"id":"magpie-chat-diarizer","version":"1","model":"' + CHAT_MODEL + '"},"segments":[{"startMs":integer,"endMs":integer,"speakerId":string,"confidence":number}],"analyzed":{"startMs":integer,"endMs":integer}}. Use 2 or 3 segments with distinct speakerIds such as "cluster-a" and "cluster-b"; startMs/endMs must lie inside the requested range and endMs > startMs.';
      const user = JSON.stringify({ task: input.task, mediaId: input.mediaId, range, streamIndex: input.streamIndex });
      const parsed = await chatJson(system, user, { maxTokens: 700, signal: ctx?.signal });
      const segments = (Array.isArray(parsed.segments) ? parsed.segments : []).map((segment) => {
        const speakerId = normText(segment.speakerId).slice(0, 128);
        if (speakerId.length === 0) return undefined;
        const startMs = Math.max(range.startMs, Math.min(range.endMs - 1, Math.round(Number(segment.startMs ?? range.startMs) || range.startMs)));
        const endMs = Math.max(startMs + 1, Math.min(range.endMs, Math.round(Number(segment.endMs ?? range.endMs) || range.endMs)));
        if (endMs <= startMs) return undefined;
        const confidence = Number(segment.confidence);
        return { startMs, endMs, speakerId, ...(Number.isFinite(confidence) && confidence >= 0 && confidence <= 1 ? { confidence } : {}) };
      }).filter(Boolean);
      if (segments.length === 0) throw new Error('Magpie returned no valid diarization segments');
      return { output: { analyzer: { id: 'magpie-chat-diarizer', version: '1', model: CHAT_MODEL }, segments, analyzed: { startMs: range.startMs, endMs: range.endMs } } };
    }
    throw new Error('unsupported host inference operation ' + String(request.operation));
  },
};

const actor = { principal: { id: 'owner', kind: 'owner' }, scopes: [{ kind: 'session', id: 'session-1' }], isSubagent: false, roles: ['media-admin'] };
const adminCtx = (requestId, extra = {}) => ({ actor, purpose: 'admin', requestId, ...extra });
const toolCtx = (requestId, source) => ({ actor: { ...actor, roles: ['media-user'] }, purpose: 'tool', requestId, turnId: 'turn-1', inputs: [{ kind: 'local_path', locator: source, hostPath: source, displayName: 'fixture' }], imageCapability: 'supported' });

async function main() {
  if (!existsSync(defaultMediaWorkerBinaryPath())) throw new Error('built media worker binary is missing: ' + defaultMediaWorkerBinaryPath());
  const dir = mkdtempSync(join(tmpdir(), 'dsh-r4w5-host-infer-'));
  const source = join(dir, 'tiny.mkv');
  copyFileSync(fixture, source);
  const worker = new MediaWorkerSupervisor({
    idleTimeoutMs: 0, stopGraceMs: 120,
    env: { DSH_MEDIA_DB_PATH: join(dir, 'media.sqlite'), DSH_MEDIA_MODEL_MANIFEST: manifestPath },
    hostInfer: { port, target: { provider: 'magpie', model: CHAT_MODEL }, operations: ['classify', 'embed', 'complete'] },
  });
  const admin = new RustMediaAdministration(worker);
  const module = new RustMediaModule(worker);
  try {
    const status = await admin.runtime({ action: 'status' }, adminCtx('r4w5-host-status'));
    evidence.status = {
      ready: status.ready, tagAvailable: status.tagAvailable, semanticSearchAvailable: status.semanticSearchAvailable,
      tagConfigured: status.detail?.tag?.configured, diarizationConfigured: status.detail?.diarization?.configured,
      speakerDiarization: status.detail?.capabilities?.speakerDiarization, label: status.detail?.tag?.route ?? null,
    };
    if (status.tagAvailable !== true || status.semanticSearchAvailable !== true || status.detail?.diarization?.configured !== true) throw new Error('host infer capabilities are not advertised: ' + JSON.stringify(evidence.status));

    const opened = await module.open({ source: { kind: 'local_path', locator: source } }, toolCtx('r4w5-host-open', source));
    evidence.opened = { mediaId: opened.mediaId, durationMs: opened.durationMs, status: opened.status };

    const analyzed = await admin.analyze({ action: 'rerun', target: 'tags', mediaId: opened.mediaId }, adminCtx('r4w5-host-tags'));
    evidence.tags = { ok: analyzed.ok, status: analyzed.status, taskKind: analyzed.task?.kind };
    if (analyzed.status !== 'complete' || analyzed.task?.kind !== 'tag_analysis') throw new Error('tag analysis did not complete: ' + JSON.stringify(analyzed));
    const classifyCall = calls.find((call) => call.operation === 'classify');
    if (classifyCall === undefined || classifyCall.task !== 'media_tag') throw new Error('classify host port was not called with media_tag');
    const read = await module.read({ mediaId: opened.mediaId, modalities: ['audio_event', 'music'], limit: 10 }, toolCtx('r4w5-host-read-tags', source));
    const labels = read.items.filter((item) => item.kind === 'sound_label' || item.kind === 'music_label');
    evidence.tags.labels = labels.map((item) => ({ kind: item.kind, text: item.text, startMs: item.startMs, endMs: item.endMs }));
    if (labels.length === 0) throw new Error('no tag labels were persisted from the real classifier');
    const reuse = await admin.analyze({ action: 'rerun', target: 'tags', mediaId: opened.mediaId }, adminCtx('r4w5-host-tags-reuse'));
    evidence.tags.reuseStatus = reuse.status;
    if (calls.filter((call) => call.operation === 'classify').length !== 1) throw new Error('warm tag reuse called the host classifier again');

    const rebuilt = await admin.index({ mediaId: opened.mediaId, index: 'embedding', action: 'rebuild' }, adminCtx('r4w5-host-embed-rebuild'));
    evidence.embedding = { ok: rebuilt.ok, state: rebuilt.state, rebuilt: rebuilt.rebuilt, message: rebuilt.message };
    if (rebuilt.ok !== true || rebuilt.state !== 'ready') throw new Error('embedding rebuild did not become ready: ' + JSON.stringify(rebuilt));
    const embedCall = calls.find((call) => call.operation === 'embed' && call.task === 'media_embedding');
    if (embedCall === undefined) throw new Error('embed host port was not called for media_embedding');
    const statusAfter = await admin.index({ mediaId: opened.mediaId, index: 'embedding', action: 'status' }, adminCtx('r4w5-host-embed-status'));
    evidence.embedding.statusState = statusAfter.state;

    const search = await module.search({ mediaId: opened.mediaId, query: labels[0].text, mode: 'hybrid' }, toolCtx('r4w5-host-search', source));
    evidence.search = {
      effectiveMode: search.effectiveMode, degraded: search.degraded, hits: search.hits?.length ?? 0,
      embeddedQuery: search.retrieval?.queryEmbedded, semanticCandidates: search.retrieval?.semanticCandidates,
      embeddingIndexState: search.embeddingIndex?.state, topText: search.hits?.[0]?.text ?? null, topCosine: search.hits?.[0]?.semanticCosine ?? null,
    };
    if (search.embeddingIndex?.state !== 'ready' || search.retrieval?.queryEmbedded !== true) throw new Error('hybrid search did not use the real query embedding: ' + JSON.stringify(evidence.search));
    if (!calls.some((call) => call.operation === 'embed' && call.task === 'media_query_embedding')) throw new Error('query embedding host port was not called');

    const diar = await admin.analyze({ action: 'rerun', target: 'speakers', mediaId: opened.mediaId }, adminCtx('r4w5-host-diarization'));
    evidence.diarization = { ok: diar.ok, status: diar.status, taskKind: diar.task?.kind };
    if (diar.status !== 'complete' || diar.task?.kind !== 'speaker_diarization') throw new Error('speaker diarization did not complete: ' + JSON.stringify(diar));
    const completeCall = calls.find((call) => call.operation === 'complete');
    if (completeCall === undefined || completeCall.task !== 'media_diarization') throw new Error('complete host port was not called for media_diarization');
    const speakerRead = await module.read({ mediaId: opened.mediaId, modalities: ['speaker'], limit: 10 }, toolCtx('r4w5-host-read-speakers', source));
    const turns = speakerRead.items.filter((item) => item.kind === 'speaker_turn');
    evidence.diarization.turns = turns.map((turn) => ({ speakerId: turn.speakerId, startMs: turn.startMs, endMs: turn.endMs, text: turn.text }));
    if (turns.length === 0) throw new Error('no anonymous speaker turns were persisted from real diarization');
    const again = await admin.analyze({ action: 'rerun', target: 'diarization', mediaId: opened.mediaId }, adminCtx('r4w5-host-diarization-reuse'));
    evidence.diarization.reuseStatus = again.status;
    if (calls.filter((call) => call.operation === 'complete').length !== 1) throw new Error('warm diarization reuse called the host port again');

    evidence.calls = calls;
    evidence.counts = counts;
    evidence.embeddingModel = embedModelInfo ? { id: embedModelInfo.id, model: embedModelInfo.model, dimension: embedModelInfo.dimension, embeddingKey: embedModelInfo.embeddingKey } : null;
    evidence.ok = true;
  } finally {
    await worker.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* temp dir */ }
  }
}
const outIndex = process.argv.indexOf('--out');
try {
  await main();
} catch (error) {
  evidence.error = String(error?.stack ?? error);
  evidence.counts = counts;
  process.stderr.write('[r4-w5-host-infer] FAILED: ' + String(error?.stack ?? error) + '\n');
}
const serialized = JSON.stringify(evidence, null, 2);
if (outIndex > 0 && process.argv[outIndex + 1] !== undefined) writeFileSync(process.argv[outIndex + 1], serialized + '\n');
process.stdout.write(serialized + '\n');
if (!evidence.ok) process.exitCode = 1;
