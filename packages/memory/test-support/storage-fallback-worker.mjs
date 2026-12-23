import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  makeFakeCredentials, makeFakeSkills, makeFakeTools, mountMemory, ownerViewFor,
} from './harness.mjs';

const args = JSON.parse(process.env.STORAGE_WORKER_ARGS || '{}');
const out = { backend: 'unknown', fatal: null };

function scanOwnedFiles(home, marker) {
  const dir = join(home, 'data', 'dsh-copilot-memory');
  const needle = Buffer.from(marker, 'utf8');
  const hits = [];
  const visit = (path, relative) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      const rel = relative === '' ? entry.name : relative + '/' + entry.name;
      if (entry.isDirectory()) { visit(full, rel); continue; }
      if (entry.isFile() && readFileSync(full).includes(needle)) hits.push(rel);
    }
  };
  if (existsSync(dir)) visit(dir, '');
  return hits;
}

let mounted;
try {
  mounted = await mountMemory({
    config: { recallEnabled: false, captureEnabled: false, busyTimeoutMs: args.busyTimeoutMs ?? 5000 },
    tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials(),
  });
  const service = mounted.service;
  const status = service.getStatus();
  out.backend = status.storage.backend;
  out.secureDelete = status.storage.secureDelete;
  if (args.mode === 'degraded') {
    out.ready = status.ready;
    out.degraded = status.degraded;
    out.failureCode = status.storage.failureCode;
    out.closed = status.storage.closed;
    try {
      await service.rememberCandidate({ kind: 'fact', content: 'degraded write must fail ' + (args.marker || ''), scope: 'user' }, { userId: 'owner', sessionId: 'degraded' });
      out.writeCode = 'unexpected-success';
    } catch (error) {
      out.writeCode = error && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'unknown-error';
    }
  } else {
    const caller = { userId: 'owner', sessionId: 'fallback-ops' };
    const marker = args.marker;
    const keeper = args.keeper;
    await service.setEmbeddingProvider({ model: 'fallback-embed', dimension: 4, async embed(texts) { return texts.map(() => [1, 0, 0, 0]); } });
    const target = await service.rememberCandidate({ kind: 'fact', content: marker + ' fallback backend target', scope: 'user' }, caller);
    const survivor = await service.rememberCandidate({ kind: 'fact', content: keeper + ' fallback backend survivor', scope: 'user' }, caller);
    await service.whenIdle();
    const beforeDelete = service.getStatus();
    const hit = await service.search({ query: marker, scope: 'user' }, caller);
    const exported = await service.exportMemories();
    await service.createExport();
    const deletion = await ownerViewFor(service).forgetForOwnerConsole(target.record.id, 'fallback erasure');
    const maintenance = await service.runStorageMaintenance({ compact: true });
    // Capture on-disk state immediately after maintenance, before further searches can write WAL frames.
    const markerFilesWhileOpen = scanOwnedFiles(process.env.DSH_HOME, marker);
    const walPath = join(process.env.DSH_HOME, 'data', 'dsh-copilot-memory', 'memory.sqlite-wal');
    const walBytesWhileOpen = existsSync(walPath) ? readFileSync(walPath).length : 0;
    const remaining = await service.search({ query: marker, scope: 'user', includeHistory: true }, caller);
    out.vectorAvailable = beforeDelete.retrieval.vectors.available;
    out.ftsAvailable = beforeDelete.retrieval.fts.available;
    out.freshVectors = beforeDelete.retrieval.vectors.fresh;
    out.searchHit = hit.items.some((item) => item.id === target.record.id);
    out.exportContainsTarget = JSON.stringify(exported).includes(marker);
    out.survivorId = survivor.record.id;
    out.deletion = { ok: deletion.ok, deleted: deletion.deleted, warnings: deletion.warnings ?? [] };
    out.afterDeleteHit = remaining.items.some((item) => item.id === target.record.id || item.content.includes(marker));
    out.maintenance = {
      compacted: maintenance.compacted, busy: maintenance.busy, warnings: maintenance.warnings,
      walBytesAfter: maintenance.walBytesAfter, freelistPagesAfter: maintenance.freelistPagesAfter,
    };
    out.markerFilesWhileOpen = markerFilesWhileOpen;
    out.walBytesWhileOpen = walBytesWhileOpen;
  }
  await mounted.dispose();
} catch (error) {
  out.fatal = error && typeof error === 'object' ? { code: error.code, name: error.name, message: String(error.message).slice(0, 300) } : String(error);
  if (mounted) { try { await mounted.dispose(); } catch { /* best effort */ } }
  process.exitCode = 1;
}
process.stdout.write('STORAGE_WORKER_RESULT:' + JSON.stringify(out) + '\n');
