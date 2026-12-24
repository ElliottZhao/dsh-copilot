import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dsh, REPO } from './setup.mjs';

// One isolated DSH_HOME per acceptance run (override with W5_DSH_HOME to keep/inspect a fixed one).
export const HOME = (process.env.W5_DSH_HOME ?? join(tmpdir(), 'dsh-r4w5-home')).replace(/\\/g, '/');
const PROBE_MODULE = REPO + '/scripts/acceptance/r4-w5-dsh-probe.mjs';
// Optional real Whisper runtime/model; when present the media worker's speech analyzer is real
// (used by the in-flight crash/cancel/timeout probes and the optional real Whisper smoke).
const WHISPER_CLI = process.env.DSH_MEDIA_WHISPER_CLI ?? 'C:/Users/ellio/.dsh/media-spike/phase0a/tools/whisper-cpp-1.9.2-cuda12.4/Release/whisper-cli.exe';
const WHISPER_MODEL = process.env.DSH_MEDIA_WHISPER_MODEL ?? 'C:/Users/ellio/.dsh/media-spike/phase0a/models/ggml-large-v3-turbo-q5_0.bin';
export const FIXTURE = REPO + '/crates/dsh-copilot-media-worker/tests/fixtures/tiny-2s.mkv';
export const SPEECH_FIXTURE = REPO + '/docs/implementation/media/gold/fixtures/lecture-english-events-10s.wav';

export function prepareMedia(home) {
  mkdirSync(join(home, 'media'), { recursive: true });
  cpSync(FIXTURE, join(home, 'media', 'tiny-2s.mkv'));
  cpSync(SPEECH_FIXTURE, join(home, 'media', 'lecture-english-events-10s.wav'));
}

export function baseOverlay(home) {
  return [
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    '      magpie:',
    '        displayName: Magpie',
    '        apiKeyEnv: MAGPIE_GATEWAY_KEY',
    '        api: openai-completions',
    '        baseURL: http://127.0.0.1:3425/v1',
    '        models:',
    '          - id: auto/deepseek-v4.1-flash',
    '            name: DeepSeek V4.1 Flash',
    '            contextWindow: 1048576',
    '            input: [text, image]',
    '            reasoningEfforts:',
    '              low: low',
    '              high: high',
    '              max: max',
    '- id: agent-default-model',
    '  config:',
    '    provider: magpie',
    '    model: "auto/deepseek-v4.1-flash"',
  ].join('\n') + '\n';
}

export function probeEntry(home, { mode, extra = [] }) {
  const outDir = home + '/probe-state';
  const lines = [
    '- insert:',
    '    - id: r4w5-probe',
    '      name: "' + PROBE_MODULE + '"',
    '      config:',
    '        outDir: "' + outDir + '"',
    '        mode: "' + mode + '"',
    '        fixturePath: "' + home + '/media/tiny-2s.mkv"',
    '        speechFixturePath: "' + home + '/media/lecture-english-events-10s.wav"',
    '        gatePath: "' + home + '/gate.open"',
    ...extra.map((line) => '        ' + line),
  ];
  return lines.join('\n') + '\n';
}

export function runDsh(home, name, args, { timeout = 300000, extraEnv = {} } = {}) {
  const r = dsh(home, args, {
    timeout,
    env: {
      MAGPIE_GATEWAY_KEY: 'local-placeholder',
      DSH_MEDIA_WHISPER_CLI: WHISPER_CLI,
      DSH_MEDIA_WHISPER_MODEL: WHISPER_MODEL,
      DSH_MEDIA_WHISPER_THREADS: '4',
      ...extraEnv,
    },
  });
  writeFileSync(join(home, name + '.stdout'), r.stdout ?? '');
  writeFileSync(join(home, name + '.stderr'), r.stderr ?? '');
  writeFileSync(join(home, name + '.meta.json'), JSON.stringify({ status: r.status, signal: r.signal, error: r.error ? String(r.error) : null }, null, 2));
  return r;
}

export function listState(home) {
  const dir = join(home, 'probe-state');
  try {
    return Object.fromEntries(readdirSync(dir).map((f) => [f, f.endsWith('.json') ? JSON.parse(readFileSync(join(dir, f), 'utf8')) : readFileSync(join(dir, f), 'utf8')]));
  } catch { return {}; }
}
