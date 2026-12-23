/** Spec #37 T16 (ticket #53) minimal content-safe operations CLI dispatcher (used by packages/memory/cli.mjs). */
import type { MemoryOpsCliDeps, MemoryOpsCliResult } from './ops-contracts.ts';
import { safeErrorDiagnostic } from './diagnostics.ts';
import { grantMemoryHostWorkerAuthority } from './host-authority.ts';

export const MEMORY_OPS_CLI_USAGE = [
  'dsh-copilot-memory ops CLI',
  '  metrics                    content-free metrics JSON',
  '  viewer --user <id> ...     read-only caller-scoped Viewer JSON',
  '  pages --user <id> ...      derived pages Markdown export',
  '  webhooks                   registered webhook subscriptions JSON',
  '  webhook-deliveries         content-free delivery history JSON',
  'Global flags: --ledger <file> --user <id> --scope <type> --project <id> --task <id> --session <id> --limit <n>',
].join('\n');

function fail(message: string, exitCode = 2): MemoryOpsCliResult {
  return { exitCode, stdout: '', stderr: message + '\n' };
}

export async function runMemoryOpsCli(command: string, deps: MemoryOpsCliDeps): Promise<MemoryOpsCliResult> {
  const normalized = command.trim().toLowerCase();
  try {
    // The local operator CLI is the host worker seam (an internal module grant, never a public setter).
    grantMemoryHostWorkerAuthority(deps.service);
    if (normalized === 'help' || normalized === '--help' || normalized === '-h') return { exitCode: 0, stdout: MEMORY_OPS_CLI_USAGE + '\n', stderr: '' };
    if (normalized === 'metrics') return { exitCode: 0, stdout: JSON.stringify(deps.service.getMemoryMetrics(), null, 2) + '\n', stderr: '' };
    if (normalized === 'webhooks' || normalized === 'webhooks-list') {
      if (deps.caller === undefined) return fail('--user <id> is required for webhooks');
      return { exitCode: 0, stdout: JSON.stringify(deps.service.listMemoryWebhooks(deps.caller), null, 2) + '\n', stderr: '' };
    }
    if (normalized === 'webhook-deliveries') return { exitCode: 0, stdout: JSON.stringify(deps.service.listMemoryWebhookDeliveries(), null, 2) + '\n', stderr: '' };
    if (normalized === 'viewer' || normalized === 'pages') {
      if (deps.caller === undefined) return fail('--user <id> is required for ' + normalized);
      if (normalized === 'viewer') {
        const projection = await deps.service.getMemoryViewer(deps.caller, { ...(deps.scope === undefined ? {} : { scope: deps.scope }), ...(deps.limit === undefined ? {} : { limit: deps.limit }) });
        return { exitCode: 0, stdout: JSON.stringify(projection, null, 2) + '\n', stderr: '' };
      }
      const markdown = deps.service.exportPagesMarkdown(deps.caller, { ...(deps.scope === undefined ? {} : { scope: deps.scope }), ...(deps.limit === undefined ? {} : { limit: deps.limit }) });
      return { exitCode: 0, stdout: markdown.endsWith('\n') ? markdown : markdown + '\n', stderr: '' };
    }
    return fail('unknown command: ' + command);
  } catch (error) {
    return fail('memory ops CLI failed: ' + safeErrorDiagnostic(error, 'command failed'), 1);
  }
}
