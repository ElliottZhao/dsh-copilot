import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { DomainError } from 'dsh-copilot-contracts';
import { MediaWorkerSupervisor } from '../dist/infrastructure/media-worker/index.js';
import { RustMediaModule } from '../dist/adapters/rust-media-module.js';
import * as legacySearch from '../dist/search.js';

const fixture = fileURLToPath(new URL('../../../docs/implementation/media/gold/fixtures/lecture-english-events-10s.wav', import.meta.url));
const golden = JSON.parse(readFileSync(new URL('./golden/media-search-v1.json', import.meta.url), 'utf8'));
const actor = { principal: { id: 'owner', kind: 'owner' }, scopes: [{ kind: 'session', id: 'session-1' }], isSubagent: false, roles: ['media-user'] };
const ctx = (requestId, inputs = []) => ({ actor, purpose: 'tool', requestId, turnId: 'turn-1', inputs, imageCapability: 'supported' });
const grant = (path) => [{ kind: 'local_path', locator: path, hostPath: path }];
const normalize = (hit) => ({ evidenceId: hit.evidenceId, startMs: hit.startMs, endMs: hit.endMs, score: hit.score, matchedTerms: [...hit.matchedTerms], matchedTermCount: hit.matchedTermCount, phraseMatch: hit.phraseMatch, matchReason: hit.matchReason, excerpt: hit.text, excerptTruncated: hit.excerptTruncated });

test('RustMediaModule.search over the worker protocol matches the frozen legacy lexical search golden', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-media-search-contract-'));
  const source = join(dir, 'lecture.wav');
  copyFileSync(fixture, source);
  const dbPath = join(dir, 'media.sqlite');
  const worker = new MediaWorkerSupervisor({ idleTimeoutMs: 0, stopGraceMs: 120, env: { DSH_MEDIA_DB_PATH: dbPath } });
  const module = new RustMediaModule(worker);
  try {
    const opened = await module.open({ source: { kind: 'local_path', locator: source } }, ctx('contract-search-open', grant(source)));
    const db = new DatabaseSync(dbPath);
    const stream = db.prepare("SELECT stream_id FROM media_streams WHERE media_id = ? AND kind = 'audio' ORDER BY stream_index LIMIT 1").get(opened.mediaId);
    assert.ok(stream?.stream_id);
    const insert = db.prepare('INSERT INTO media_evidence(evidence_id, media_id, stream_id, modality, kind, timing_kind, start_ms, end_ms, payload_json, confidence, basis, analyzer_id, analyzer_version, analyzer_model, run_id, params_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const doc of golden.corpus) insert.run(doc.evidenceId, opened.mediaId, stream.stream_id, 'speech', 'transcript', 'interval', doc.startMs, doc.endMs, JSON.stringify({ text: doc.text }), 0.9, 'observed', 'fake-speech', '1', 'fake-model', 'run-1', '0'.repeat(64), '2026-01-01T00:00:00.000Z');
    db.prepare('INSERT INTO media_coverage(coverage_id, media_id, stream_id, coverage_kind, modality, start_ms, end_ms, strategy, analyzer_id, analyzer_version, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run('cov-search-g1', opened.mediaId, stream.stream_id, 'analyzed', 'speech', 0, opened.durationMs, 'local_speech_segments:fake:1', 'fake', '1', '2026-01-01T00:00:00.000Z');
    db.close();

    // The frozen golden is the legacy TS tokenizer/scorer output for the same corpus (golden parity).
    for (const entry of golden.queries) {
      const info = legacySearch.prepareMediaSearchQuery(entry.query);
      const legacyHits = golden.corpus.map((doc) => {
        const scored = legacySearch.scoreMediaSearchText(doc.text, info);
        return scored === undefined ? null : { evidenceId: doc.evidenceId, startMs: doc.startMs, endMs: doc.endMs, score: scored.score, matchedTerms: [...scored.matchedTerms], matchedTermCount: scored.matchedTermCount, phraseMatch: scored.phraseMatch, matchReason: scored.matchReason, excerpt: scored.excerpt, excerptTruncated: scored.excerptTruncated };
      }).filter((hit) => hit !== null).sort(legacySearch.compareMediaSearchHits);
      assert.deepEqual(legacyHits, entry.hits, 'legacy TS scoring must stay the golden source: ' + entry.query);
    }

    for (const [index, entry] of golden.queries.entries()) {
      const result = await module.search({ mediaId: opened.mediaId, query: entry.query }, ctx('contract-search-' + index));
      assert.equal(result.status, entry.hits.length > 0 ? 'ok' : 'no_hits', entry.query);
      assert.equal(result.total, entry.hits.length, entry.query);
      assert.equal(result.returned, entry.hits.length, entry.query);
      assert.deepEqual(result.hits.map(normalize), entry.hits, 'worker lexical hits must match the frozen golden: ' + entry.query);
      assert.equal(result.effectiveMode, 'lexical');
      assert.deepEqual([...result.degraded], ['embedding_not_configured']);
      assert.ok(result.index && ['rebuilt', 'ready'].includes(result.index.state));
      assert.equal(result.index.builderId, 'media-search-fts5');
      assert.equal(result.index.indexedDocuments, golden.corpus.length);
      assert.equal(result.coverage.complete, true);
      assert.equal(result.retrieval.lexicalCandidates, entry.hits.length);
    }

    // Structured filters are applied before ranking; bad inputs stay stable domain errors.
    const filtered = await module.search({ mediaId: opened.mediaId, query: 'Apollo', modalities: ['transcript'] }, ctx('contract-search-filter'));
    assert.deepEqual(filtered.requested.modalities, ['speech']);
    assert.equal(filtered.returned, 2);
    const bounded = await module.search({ mediaId: opened.mediaId, query: 'Apollo', limit: 1 }, ctx('contract-search-limit'));
    assert.equal(bounded.returned, 1);
    assert.equal(bounded.total, 2);
    assert.equal(bounded.truncated, true);
    await assert.rejects(module.search({ mediaId: opened.mediaId, query: 'x'.repeat(501) }, ctx('contract-search-long')), (error) => error instanceof DomainError && error.code === 'MEDIA_QUERY_TOO_LONG');
    await assert.rejects(module.search({ mediaId: opened.mediaId, query: 'Apollo', speakerId: 'Alice' }, ctx('contract-search-speaker')), (error) => error instanceof DomainError && error.code === 'MEDIA_INVALID_INPUT');

    // Degradation path: semantic mode without an embedding query falls back to lexical explicitly.
    const degraded = await module.search({ mediaId: opened.mediaId, query: 'Apollo', mode: 'semantic' }, ctx('contract-search-degraded'));
    assert.equal(degraded.effectiveMode, 'lexical');
    assert.deepEqual([...degraded.degraded], ['embedding_not_configured']);
    assert.equal(degraded.retrieval.requestedMode, 'semantic');
    assert.equal(degraded.retrieval.degraded, true);

    // Corrupt derived index content is detected and rebuilt from authoritative evidence on the next search.
    const corruptDb = new DatabaseSync(dbPath);
    corruptDb.prepare('UPDATE media_search_fts SET tokens = ? WHERE evidence_id = ?').run('tampered tokens', golden.corpus[0].evidenceId);
    corruptDb.close();
    const recovered = await module.search({ mediaId: opened.mediaId, query: golden.queries[0].query }, ctx('contract-search-recovered'));
    assert.equal(recovered.index.rebuilt, true);
    assert.equal(recovered.index.rebuildReason, 'corrupt');
    assert.deepEqual(recovered.hits.map(normalize), golden.queries[0].hits);
  } finally {
    await worker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
