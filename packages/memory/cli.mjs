#!/usr/bin/env node
// Spec #37 T16 (ticket #53) content-safe operations CLI. Run: node packages/memory/cli.mjs metrics --ledger <file>
import { MemoryLedger } from './dist/ledger.js';
import { MemoryService } from './dist/service.js';
import { resolveMemoryConfig } from './dist/contracts.js';
import { runMemoryOpsCli, MEMORY_OPS_CLI_USAGE } from './dist/ops-cli.js';

function parse(argv) {
  const flags = {}; const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) { const key = arg.slice(2); const next = argv[i + 1]; if (next === undefined || next.startsWith('--')) flags[key] = true; else { flags[key] = next; i += 1; } }
    else positional.push(arg);
  }
  return { flags, positional };
}

const { flags, positional } = parse(process.argv.slice(2));
const command = positional[0] ?? 'help';
if (command === 'help' || flags.help) { process.stdout.write(MEMORY_OPS_CLI_USAGE + '\n'); process.exit(0); }
if (typeof flags.ledger !== 'string' || flags.ledger.length === 0) { process.stderr.write('--ledger <file> is required\n'); process.exit(2); }
const ledger = new MemoryLedger(flags.ledger);
const service = new MemoryService(ledger, resolveMemoryConfig({}));
let exitCode = 0;
try {
  let caller;
  if (typeof flags.user === 'string' && flags.user.length > 0) {
    caller = { userId: flags.user };
    if (typeof flags.project === 'string') caller.projectId = flags.project;
    if (typeof flags.task === 'string') caller.taskId = flags.task;
    if (typeof flags.session === 'string') caller.sessionId = flags.session;
  }
  const scope = typeof flags.scope === 'string' ? flags.scope : undefined;
  const limit = typeof flags.limit === 'string' && /^[0-9]+$/u.test(flags.limit) ? Number(flags.limit) : undefined;
  const result = await runMemoryOpsCli(command, { service, ...(caller === undefined ? {} : { caller }), ...(scope === undefined ? {} : { scope }), ...(limit === undefined ? {} : { limit }) });
  if (result.stdout.length > 0) process.stdout.write(result.stdout);
  if (result.stderr.length > 0) process.stderr.write(result.stderr);
  exitCode = result.exitCode;
} finally {
  try { ledger.close(); } catch { /* already closed */ }
}
process.exit(exitCode);
