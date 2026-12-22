/** Shared lifecycle fixtures for offline evaluation scenarios (test data only; no production helpers). */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export function makeTempDir(prefix = 'dsh-memory-eval-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function cleanupDir(path) {
  try { rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* OS cleanup */ }
}

export function runGit(cwd, args) {
  execFileSync('git', ['-C', cwd, ...args], {
    stdio: 'ignore',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '',
      GIT_AUTHOR_NAME: 'Memory Eval',
      GIT_AUTHOR_EMAIL: 'memory-eval@example.invalid',
      GIT_COMMITTER_NAME: 'Memory Eval',
      GIT_COMMITTER_EMAIL: 'memory-eval@example.invalid',
    },
  });
}

export function initGitRepo(path) {
  mkdirSync(path, { recursive: true });
  runGit(path, ['init', '-q']);
  writeFileSync(join(path, 'README.md'), 'eval fixture\n');
  runGit(path, ['add', 'README.md']);
  runGit(path, ['commit', '-qm', 'init']);
}

export function sessionEvent(seq, type, data, time = 1_700_000_000_000 + seq * 1000) {
  return { seq, time, type, data };
}

export function userMessage(id, text, source = { kind: 'user' }) {
  return { id, role: 'user', content: [{ type: 'text', text }], source };
}

export function assistantMessage(id, text, source = { kind: 'model', provider: 'eval-host-provider', model: 'eval-host-model' }) {
  return { id, role: 'assistant', content: [{ type: 'text', text }], source };
}

export function agentTaskMessage(id, parentSessionId, taskText) {
  return {
    id, role: 'user',
    content: [
      { type: 'text', text: 'Agent lead sent a message: ' },
      { type: 'text', text: taskText },
    ],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: parentSessionId },
  };
}

/** Build a deterministic child activation transcript matching the public Session event contract. */
export function childActivationEvents({ childId, parentSessionId, taskText, findingText, failTool, failReason, replyText, fail = true }) {
  let seq = 0;
  const next = () => seq++;
  const events = [
    sessionEvent(next(), 'turn/start', { turn: 1 }),
    sessionEvent(next(), 'user/message', agentTaskMessage(`task-${childId}`, parentSessionId, taskText)),
    sessionEvent(next(), 'assistant/message', {
      turn: 1, step: 1,
      message: assistantMessage(`a-${childId}-tool`, '我先检查并验证。'),
      stream: [],
    }),
    sessionEvent(next(), 'tool/call', { turn: 1, step: 1, callId: 'call-ok', name: 'run_command', arguments: '{"command":"pnpm test"}' }),
    sessionEvent(next(), 'tool/result', {
      turn: 1, step: 1,
      message: {
        id: `t-${childId}-ok`, role: 'tool', toolCallId: 'call-ok',
        content: [{ type: 'text', text: findingText }],
        source: { kind: 'tool', callId: 'call-ok' },
      },
    }),
  ];
  if (fail) {
    events.push(
      sessionEvent(next(), 'tool/call', { turn: 1, step: 2, callId: 'call-fail', name: failTool, arguments: '{}' }),
      sessionEvent(next(), 'tool/result', {
        turn: 1, step: 2,
        error: { name: 'ToolError', reason: failReason },
        message: {
          id: `t-${childId}-fail`, role: 'tool', toolCallId: 'call-fail', isError: true,
          content: [{ type: 'text', text: failReason }],
          source: { kind: 'tool', callId: 'call-fail' },
        },
      }),
    );
  }
  events.push(
    sessionEvent(next(), 'assistant/message', {
      turn: 1, step: 3,
      message: assistantMessage(`a-${childId}-final`, replyText),
      stream: [],
    }),
    sessionEvent(next(), 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  );
  return events;
}

export function makeSessionQuery(logs) {
  return {
    async readSession(id) {
      const entry = logs.get(id);
      if (entry === undefined) throw new Error('unknown eval session');
      return entry.snapshot;
    },
  };
}

export function copyTreeFiles(root, files) {
  mkdirSync(root, { recursive: true });
  for (const [relative, content] of Object.entries(files)) {
    const target = join(root, relative);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

export { existsSync, readFileSync, writeFileSync, mkdirSync, join };
