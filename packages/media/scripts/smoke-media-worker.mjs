/** Manual smoke: spawn the real Rust worker through the TS supervisor and roundtrip status/ping. */
import { MediaWorkerSupervisor } from '../dist/infrastructure/media-worker/index.js';

const worker = new MediaWorkerSupervisor({ idleTimeoutMs: 500 });
try {
  const ready = await worker.start();
  console.log('ready', JSON.stringify({ protocolVersion: ready.protocolVersion, schemaVersion: ready.schemaVersion, capabilities: ready.capabilities, workerPid: ready.workerPid }));
  const status = await worker.request('status');
  console.log('status', JSON.stringify(status));
  const pong = await worker.request('ping', { echo: { smoke: true } });
  console.log('ping', JSON.stringify(pong));
} finally {
  await worker.close();
}
