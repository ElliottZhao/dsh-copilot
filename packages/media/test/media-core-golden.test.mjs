import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MediaService, createFfprobeProbe, createFfmpegStructuralAnalyzers, createFfmpegFrameExtractor } from '../dist/index.js';
import { MediaWorkerSupervisor } from '../dist/infrastructure/media-worker/index.js';
import { RustMediaModule } from '../dist/adapters/rust-media-module.js';
import { makeClock, makeIds } from '../test-support/harness.mjs';

const fixture = fileURLToPath(new URL('../../../crates/dsh-copilot-media-worker/tests/fixtures/large-2s.mkv', import.meta.url));
const golden = JSON.parse(readFileSync(new URL('./golden/media-core-v1.json', import.meta.url), 'utf8'));
const { fixture: goldenFixture, ...goldenExpectations } = golden;
const actor = { principal: { id: 'owner', kind: 'owner' }, scopes: [{ kind: 'session', id: 'session-1' }], isSubagent: false, roles: ['media-user'] };
const grant = (path) => [{ kind: 'local_path', locator: path, hostPath: path }];
const ctx = (requestId, path) => ({ actor, purpose: 'tool', requestId, turnId: 'turn-1', inputs: path === undefined ? [] : grant(path), imageCapability: 'supported' });

function normalizeLegacyCoverage(overview) {
  const sum = (catalog) => (catalog?.streams ?? []).reduce((total, stream) => total + stream.coveredMs, 0);
  const audioMs = overview.coverage.streams.filter((stream) => stream.streamKind === 'audio').reduce((total, stream) => total + stream.coveredMs, 0);
  const videoMs = overview.coverage.streams.filter((stream) => stream.streamKind === 'video').reduce((total, stream) => total + stream.coveredMs, 0);
  return {
    durationMs: overview.durationMs,
    coverage: { audioMs, speechMs: sum(overview.speechCoverage), tagMs: sum(overview.tagCoverage), speakerMs: sum(overview.speakerCoverage), videoMs, coverageUnknown: overview.coverage.streams.some((stream) => stream.coveredMs < overview.durationMs) },
    structuralStatus: overview.structural.status,
    semanticStatus: overview.semantic.status === 'not_available' ? 'not_analyzed' : overview.semantic.status,
  };
}

test('frozen golden corpus: legacy TS and Rust worker agree on open/overview/read/inspect semantics', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-media-golden-compare-'));
  const source = join(dir, 'large.mkv'); copyFileSync(fixture, source);
  const legacy = new MediaService({
    dataDir: join(dir, 'legacy'),
    dependencies: { clock: makeClock().clock, ids: makeIds(), probe: createFfprobeProbe(), analyzers: createFfmpegStructuralAnalyzers(), frameExtractor: createFfmpegFrameExtractor() },
  });
  const worker = new MediaWorkerSupervisor({ idleTimeoutMs: 0, stopGraceMs: 120, env: { DSH_MEDIA_DB_PATH: join(dir, 'rust.sqlite') } });
  const rust = new RustMediaModule(worker);
  try {
    const auth = { turnId: 'turn-1', localPaths: [source], attachments: [], cwd: null };
    const legacyOpen = await legacy.openMedia({ path: source }, auth);
    const legacyOverview = await legacy.getMediaOverview({ mediaId: legacyOpen.mediaId });
    const legacyRead = await legacy.readMedia({ mediaId: legacyOpen.mediaId, limit: 20 });
    const legacyInspect = await legacy.inspectMedia({ mediaId: legacyOpen.mediaId, startMs: 0, endMs: 1500, fps: 1, resolution: '80x60' }, { imageCapability: 'supported' });
    const legacyNormalized = {
      open: { status: legacyOpen.status, contentHash: legacyOpen.contentHash, sizeBytes: legacyOpen.sizeBytes, durationMs: legacyOpen.durationMs, deduplicated: legacyOpen.deduplicated },
      overview: normalizeLegacyCoverage(legacyOverview),
      read: legacyRead.items.map((item) => ({ modality: item.modality, kind: item.kind, startMs: item.startMs, endMs: item.endMs, text: item.text })),
      inspect: { status: legacyInspect.status, frames: legacyInspect.frames.map((frame) => ({ atMs: frame.atMs, width: frame.width, height: frame.height })), missing: legacyInspect.frames.length > 0 && legacyInspect.delivered.missing.length === 0 ? [] : legacyInspect.delivered.missing },
    };
    assert.equal(goldenFixture, 'large-2s.mkv');
    assert.deepEqual(legacyNormalized, goldenExpectations, 'the frozen golden must stay the legacy TS output');

    const rustOpen = await rust.open({ source: { kind: 'local_path', locator: source } }, ctx('golden-open', source));
    const rustOverview = await rust.overview({ mediaId: rustOpen.mediaId }, ctx('golden-overview'));
    const rustRead = await rust.read({ mediaId: rustOpen.mediaId, limit: 20 }, ctx('golden-read'));
    const rustInspect = await rust.inspect({ mediaId: rustOpen.mediaId, range: { startMs: 0, endMs: 1500 }, fps: 1, resolution: '80x60' }, ctx('golden-inspect', source));
    const rustNormalized = {
      open: { status: rustOpen.status, contentHash: rustOpen.contentHash, sizeBytes: rustOpen.sizeBytes, durationMs: rustOpen.durationMs, deduplicated: rustOpen.deduplicated },
      overview: { durationMs: rustOverview.durationMs, coverage: rustOverview.coverage, structuralStatus: rustOverview.structuralStatus, semanticStatus: rustOverview.semanticStatus },
      read: rustRead.items.map((item) => ({ modality: item.modality, kind: item.kind, startMs: item.startMs, endMs: item.endMs, text: item.text })),
      inspect: { status: rustInspect.status, frames: rustInspect.frames.map((frame) => ({ atMs: frame.atMs, width: frame.width, height: frame.height })), missing: rustInspect.missing },
    };
    assert.deepEqual(rustNormalized, legacyNormalized, 'Rust media core must match the frozen legacy golden on the same corpus');

    await assert.rejects(rust.open({ source: { kind: 'local_path', locator: source } }, ctx('golden-denied')), (error) => error.code === 'MEDIA_SOURCE_UNAUTHORIZED');
    await assert.rejects(legacy.openMedia({ path: source }, { turnId: 'turn-1', localPaths: [], attachments: [], cwd: null }), (error) => error.code === 'MEDIA_SOURCE_UNAUTHORIZED');
  } finally { await worker.close(); await legacy.close(); rmSync(dir, { recursive: true, force: true }); }
});
