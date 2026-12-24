/**
 * Round 4 W5 acceptance probe plugin. Loaded ONLY into the disposable DSH profile used by the
 * clean-profile acceptance run (never shipped in any package). It exercises the real host
 * services (copilotMedia / copilotMemory / copilotMediaWorker) inside a real DSH process:
 * Settings status + Typert remote descriptors, real worker crash/cancel/timeout recovery, and
 * (when HMR is enabled on the throwaway profile) profile hot-reload observation.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const name = 'r4w5-probe';

function writeJson(dir, name, value) {
  writeFileSync(join(dir, name + '.json'), JSON.stringify({ at: new Date().toISOString(), ...value }, null, 2));
}
function readJson(dir, name) {
  try { return JSON.parse(readFileSync(join(dir, name + '.json'), 'utf8')); } catch { return undefined; }
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

const REMOTE = '@deepseek-ai/dsh-typert-protocol/remote-methods';
function remoteMethods(service) {
  try {
    let proto = service;
    while (proto !== null && proto !== undefined) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, REMOTE);
      if (descriptor !== undefined && descriptor.value && Array.isArray(descriptor.value.methods)) {
        return { version: descriptor.value.version, methods: descriptor.value.methods.map((entry) => entry.method), invocations: descriptor.value.methods.map((entry) => entry.invocation?.kind) };
      }
      proto = Object.getPrototypeOf(proto);
    }
  } catch { /* fall through */ }
  return undefined;
}

export function apply(ctx, rawConfig) {
  const config = rawConfig ?? {};
  const outDir = config.outDir;
  if (typeof outDir !== 'string' || outDir.length === 0) return;
  mkdirSync(outDir, { recursive: true });
  const mode = config.mode ?? 'faults';
  let applyCount = 1;
  const countFile = join(outDir, 'apply-count.txt');
  try { applyCount = Number(readFileSync(countFile, 'utf8')) + 1; } catch { applyCount = 1; }
  writeFileSync(countFile, String(applyCount));
  writeJson(outDir, 'apply-' + applyCount, { pid: process.pid, mode, configKeys: Object.keys(config) });

  const gatePath = typeof config.gatePath === 'string' ? config.gatePath : undefined;
  ctx.inject(['tools'], (toolsCtx) => {
    const registry = toolsCtx.get('tools');
    if (registry === undefined || typeof registry.register !== 'function') return;
    toolsCtx.effect(() => {
      const gateTool = {
        name: 'w5_gate',
        description: 'Acceptance gate: call this tool with the token from the user message, wait for it to return, then reply with the returned token.',
        parameters: { type: 'object', additionalProperties: false, properties: { token: { type: 'string' } }, required: ['token'] },
        host: 'independent',
        isConcurrencySafe: () => false,
        output: {
          schema: { type: 'object', additionalProperties: true },
          render(_args, value) { return [{ type: 'text', text: JSON.stringify(value) }]; },
        },
        async execute(args) {
          writeJson(outDir, 'gate-enter', { token: args?.token ?? null });
          const deadline = Date.now() + (Number(config.gateTimeoutMs) || 120000);
          while (Date.now() < deadline) {
            if (gatePath !== undefined && existsSync(gatePath)) {
              writeJson(outDir, 'gate-exit', { token: args?.token ?? null });
              return { ok: true, gate: 'open' };
            }
            await sleep(100);
          }
          writeJson(outDir, 'gate-timeout', { token: args?.token ?? null });
          return { ok: false, gate: 'timeout' };
        },
      };
      return registry.register(gateTool);
    }, 'r4w5-probe: gate tool');
  });

  if (mode === 'reload') {
    // Raw (not ctx-owned) watcher: if HMR replaces this probe together with the profile it must
    // still be able to report identity changes of the copilot services while the process lives.
    let first = null;
    let done = false;
    const timer = setInterval(async () => {
      if (done) return;
      const media = ctx.get('copilotMedia');
      const memory = ctx.get('copilotMemory');
      if (first === null) {
        if (media === undefined || memory === undefined) return;
        first = { media, memory };
        writeJson(outDir, 'reload-services-' + applyCount, {
          mediaStatus: typeof media.status === 'function', memoryStatus: typeof memory.status === 'function',
          mediaRemote: remoteMethods(media)?.methods?.length ?? 0, memoryRemote: remoteMethods(memory)?.methods?.length ?? 0,
        });
        return;
      }
      if (media === first.media && memory === first.memory) return;
      done = true;
      clearInterval(timer);
      try {
        // HMR can replace a plugin more than once while settling; re-read the live services and
        // retry briefly instead of requiring the first instance observed to be the final one.
        const deadline = Date.now() + 8000;
        let mediaChangedNow = media !== first.media;
        let memoryChangedNow = memory !== first.memory;
        let last = { mediaReady: false, memoryOk: false, memoryError: null, mediaError: null };
        while (Date.now() < deadline) {
          const latestMedia = ctx.get('copilotMedia') ?? media;
          const latestMemory = ctx.get('copilotMemory') ?? memory;
          mediaChangedNow = mediaChangedNow || latestMedia !== first.media;
          memoryChangedNow = memoryChangedNow || latestMemory !== first.memory;
          try { const status = await latestMedia.getRuntimeStatus({}); last.mediaReady = status?.ready === true; last.mediaError = null; }
          catch (error) { last.mediaReady = false; last.mediaError = String(error?.code ?? '') + ' ' + String(error?.message ?? error); }
          try { await latestMemory.status(); last.memoryOk = true; last.memoryError = null; }
          catch (error) { last.memoryOk = false; last.memoryError = String(error?.code ?? '') + ' ' + String(error?.message ?? error); }
          if (last.mediaReady && last.memoryOk) break;
          await sleep(250);
        }
        writeJson(outDir, 'hot-reload', {
          reason: 'service-identity-changed', memoryChanged: memoryChangedNow, mediaChanged: mediaChangedNow,
          mediaReady: last.mediaReady, memoryStatusOk: last.memoryOk,
          ...(last.memoryError === null ? {} : { memoryError: last.memoryError }),
          ...(last.mediaError === null ? {} : { mediaError: last.mediaError }),
        });
      } catch (error) {
        writeJson(outDir, 'hot-reload', { reason: 'service-identity-changed', error: String(error?.stack ?? error) });
      }
    }, 250);
    timer.unref?.();
    return;
  }

  if (mode === 'uninstall-check') {
    setTimeout(() => {
      writeJson(outDir, 'uninstall-check', {
        copilotMedia: ctx.get('copilotMedia') !== undefined,
        copilotMemory: ctx.get('copilotMemory') !== undefined,
        copilotMediaWorker: ctx.get('copilotMediaWorker') !== undefined,
        copilotMemoryModule: ctx.get('copilotMemoryModule') !== undefined,
      });
    }, 1200);
    return;
  }

  // mode === 'faults': wait for services, then run the lifecycle suite once per process.
  let started = false;
  ctx.inject(['copilotMedia', 'copilotMemory', 'copilotMediaWorker'], (c) => {
    if (started) return;
    started = true;
    const first = c.get('copilotMedia');
    void runFaults(c, config, outDir, first).then(
      (summary) => writeJson(outDir, 'faults-done', summary),
      (error) => writeJson(outDir, 'faults-error', { error: String(error?.stack ?? error) }),
    );
  });
}

async function runFaults(c, config, outDir, media) {
  const memory = c.get('copilotMemory');
  const worker = c.get('copilotMediaWorker');
  const results = {};
  const status = await media.status();
  results.settings = {
    mediaStatusKeys: Object.keys(status).sort(),
    mediaReady: status.ready,
    mediaDegraded: status.degraded,
    mediaRemote: remoteMethods(media),
    memoryRemote: remoteMethods(memory),
  };
  try {
    const mstatus = await memory.status();
    results.settings.memoryStatusKeys = Object.keys(mstatus).sort();
  } catch (error) {
    results.settings.memoryStatusError = String(error?.code ?? '') + ' ' + String(error?.message ?? error);
  }
  writeJson(outDir, 'settings', results.settings);

  // Host-facing cancellation / deadline mapping through the Settings facade.
  try { await media.getRuntimeStatus({ signal: AbortSignal.abort() }); results.preAborted = { ok: true }; }
  catch (error) { results.preAborted = { ok: false, code: error?.code, message: error?.message }; }
  try { await media.getRuntimeStatus({ deadline: new Date(Date.now() - 1000).toISOString() }); results.expiredDeadline = { ok: true }; }
  catch (error) { results.expiredDeadline = { ok: false, code: error?.code, message: error?.message }; }
  writeJson(outDir, 'service-cancel-deadline', { preAborted: results.preAborted, expiredDeadline: results.expiredDeadline });

  const actor = { principal: { id: 'owner-console', kind: 'owner-console' }, scopes: [{ kind: 'user', id: 'owner' }], isSubagent: false, roles: ['owner'] };
  const baseCtx = (requestId) => ({
    actor, purpose: 'tool', requestId, turnId: 'w5-probe-turn',
    inputs: [
      { kind: 'local_path', locator: config.fixturePath, hostPath: config.fixturePath },
      { kind: 'local_path', locator: config.speechFixturePath, hostPath: config.speechFixturePath },
    ],
    imageCapability: 'supported',
  });
  const open = async (path, requestId) => worker.request('media.open', {
    input: { source: { kind: 'local_path', locator: path } }, ctx: baseCtx(requestId),
  }, { idempotencyKey: requestId });
  const wav = await open(config.speechFixturePath, 'w5-probe-open-wav');
  const tiny = await open(config.fixturePath, 'w5-probe-open-tiny');
  writeJson(outDir, 'opened', {
    wav: { mediaId: wav.mediaId, durationMs: wav.durationMs },
    tiny: { mediaId: tiny.mediaId, durationMs: tiny.durationMs },
  });
  const inspectSpeech = (requestId, options = {}) => worker.request('media.inspect', {
    input: { mediaId: wav.mediaId, range: { startMs: 0, endMs: Math.min(wav.durationMs, 10000) }, modalities: ['audio'] },
    ctx: baseCtx(requestId),
  }, { idempotencyKey: requestId, jobId: requestId, ...options });

  // 1) Unexpected worker crash: in-flight work rejects with WORKER_CRASHED and is not replayed;
  //    the next explicit call lazily starts a fresh worker generation and succeeds.
  const pid0 = worker.pid;
  const crashing = inspectSpeech('w5-probe-crash');
  crashing.catch(() => {});
  await sleep(500);
  let killed = false;
  try { process.kill(pid0, 'SIGKILL'); killed = true; } catch { killed = false; }
  let crashError;
  try { await crashing; crashError = { resolved: true }; }
  catch (error) { crashError = { resolved: false, code: error?.code, message: error?.message }; }
  await sleep(400);
  let recovered;
  try {
    const recoveredStatus = await media.status();
    recovered = { ready: recoveredStatus.ready === true, pid: worker.pid, state: worker.state, pidChanged: worker.pid !== null && worker.pid !== pid0 };
  } catch (error) { recovered = { error: String(error?.code ?? '') + ' ' + String(error?.message ?? error), pid: worker.pid, state: worker.state }; }
  results.crash = { pid0, killed, error: crashError, recovered };
  writeJson(outDir, 'crash', results.crash);

  // 2) In-flight cancellation via AbortSignal on the real worker request path.
  const controller = new AbortController();
  const cancelling = inspectSpeech('w5-probe-cancel', { signal: controller.signal });
  cancelling.catch(() => {});
  await sleep(500);
  controller.abort();
  let cancelError;
  try { await cancelling; cancelError = { resolved: true }; }
  catch (error) { cancelError = { resolved: false, code: error?.code, message: error?.message }; }
  results.cancel = cancelError;
  writeJson(outDir, 'cancel', results.cancel);
  await sleep(300);

  // 3) Host-clock timeout override on a real long-running (Whisper) worker request.
  let timeoutError;
  try { await inspectSpeech('w5-probe-timeout', { hostTimeoutMs: 400 }); timeoutError = { resolved: true }; }
  catch (error) { timeoutError = { resolved: false, code: error?.code, message: error?.message }; }
  results.timeout = timeoutError;
  writeJson(outDir, 'timeout', results.timeout);
  await sleep(500);

  // 4) The worker generation must still serve after crash recovery, cancel and timeout.
  try {
    const finalStatus = await media.status();
    results.afterFaults = { ready: finalStatus.ready === true, pid: worker.pid, state: worker.state };
  } catch (error) { results.afterFaults = { error: String(error?.code ?? '') + ' ' + String(error?.message ?? error), pid: worker.pid, state: worker.state }; }
  const memoryAfter = await memory.status();
  results.memoryAfterFaults = { statusKeys: Object.keys(memoryAfter).sort() };
  results.pidAfterFaults = worker.pid;
  return results;
}
