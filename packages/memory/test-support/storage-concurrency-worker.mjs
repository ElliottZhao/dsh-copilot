import {
  makeFakeCredentials, makeFakeSkills, makeFakeTools, mountMemory,
} from './harness.mjs';

const args = JSON.parse(process.env.STORAGE_CONCURRENCY_ARGS || '{}');
const out = { prefix: args.prefix, count: args.count, committed: 0, errors: [], ids: [], backend: 'unknown', fatal: null };
let mounted;
try {
  mounted = await mountMemory({
    config: { recallEnabled: false, captureEnabled: false, busyTimeoutMs: args.busyTimeoutMs ?? 5000 },
    tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials(),
  });
  const service = mounted.service;
  out.backend = service.getStatus().storage.backend;
  if (args.waitForStart === true) {
    process.stdout.write('STORAGE_WORKER_READY\n');
    await new Promise((resolve) => {
      const ready = () => { process.stdin.off('data', ready); process.stdin.off('end', ready); resolve(); };
      process.stdin.on('data', ready);
      process.stdin.on('end', ready);
      process.stdin.resume();
    });
    process.stdin.pause();
  }
  const caller = { userId: 'owner', sessionId: 'concurrency-' + args.prefix };
  for (let i = 0; i < args.count; i += 1) {
    try {
      const result = await service.rememberCandidate({
        kind: 'fact',
        content: 'CONCURRENT_' + args.prefix + '_' + i + ' ledgerconcurrencytoken shared ledger concurrency marker',
        scope: 'user',
      }, caller);
      if (result.accepted === true) {
        out.committed += 1;
        out.ids.push(result.record.id);
      } else {
        out.errors.push('rejected');
      }
    } catch (error) {
      out.errors.push(error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'unknown-error');
    }
  }
  out.storage = service.getStatus().storage;
} catch (error) {
  out.fatal = { code: error?.code ?? null, name: error?.name ?? null, message: String(error?.message ?? error).slice(0, 240) };
  out.errors.push(typeof error?.code === 'string' ? error.code : 'mount-failed');
  process.exitCode = 1;
} finally {
  if (mounted) { try { await mounted.dispose(); } catch { /* best effort */ } }
  process.stdout.write('STORAGE_CONCURRENCY_RESULT:' + JSON.stringify(out) + '\n');
}