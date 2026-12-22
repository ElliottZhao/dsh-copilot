/** Pure, synchronous classification of one completed turn's Session events into capturable observations. */
import type {
  MemoryCaptureSourceKind,
  MemoryExtractionObservation,
  MemoryModelRoute,
} from './contracts.ts';

export interface SessionEventLike {
  readonly seq: number;
  readonly time: number;
  readonly type: string;
  readonly data?: Record<string, unknown>;
  readonly surfaceOp?: unknown;
  readonly sourceEventSeqs?: readonly number[];
}

export interface TurnCapture {
  readonly userMessages: readonly MemoryExtractionObservation[];
  readonly assistantReply?: MemoryExtractionObservation | undefined;
  readonly toolObservations: readonly MemoryExtractionObservation[];
}

export interface CompletedTurnSliceOptions {
  readonly turn: number;
  readonly endSeq?: number | undefined;
  readonly firstLiveSeq?: number | undefined;
}

export interface RouteCarrierLike {
  requestHeader?(): { readonly config?: { readonly provider?: unknown; readonly model?: unknown } } | undefined;
  requestContext?(): { readonly provider?: unknown; readonly model?: unknown } | undefined;
}

const FILE_TOOL_MARKERS = [
  'read', 'view', 'open', 'list', 'glob', 'grep', 'find', 'search', 'edit', 'write', 'create',
  'delete', 'remove', 'move', 'rename', 'copy', 'patch', 'stat', 'file', 'dir', 'workspace', 'fetch',
];
const COMMAND_TOOL_MARKERS = [
  'shell', 'bash', 'exec', 'run', 'command', 'terminal', 'git', 'test', 'build', 'lint',
  'typecheck', 'tsc', 'npm', 'pnpm', 'yarn', 'node', 'python', 'cargo', 'make',
];
const MEMORY_TOOL_NAME = /^memory(?:[_-]|$)/iu;
const INTERMEDIATE_TOOL_NAME = /(?:^|[_.-])(?:todo|plan|progress|scratch|intermediate|heartbeat|notify|ack)(?:$|[_.-])/iu;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
      const text = (block as { text?: unknown }).text;
      if (typeof text === 'string') parts.push(text);
    }
  }
  return parts.join('\n');
}

export function stripAgentPrefix(text: string): string {
  return text.replace(/^Agent\s+[^\n]*?\s+sent a message:\s*/iu, '').trim();
}

function hasToolCallBlock(content: unknown): boolean {
  return Array.isArray(content) && content.some((block) =>
    block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'tool-call');
}

export function isReplaceSurface(event: SessionEventLike): boolean {
  const candidates = [event.surfaceOp, asRecord(event.data)?.surfaceOp];
  for (const candidate of candidates) {
    const record = asRecord(candidate);
    if (record !== undefined && record.op === 'replace') return true;
  }
  return false;
}

/** Find the live completed-turn slice (turn/start .. turn/end) in a precise Session snapshot. */
export function sliceCompletedTurn(
  events: readonly SessionEventLike[],
  options: CompletedTurnSliceOptions,
): readonly SessionEventLike[] | undefined {
  let endIndex = -1;
  if (options.endSeq !== undefined) {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      if (events[index]?.seq === options.endSeq) { endIndex = index; break; }
    }
  }
  if (endIndex < 0) {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type === 'turn/end' && event.data?.turn === options.turn) { endIndex = index; break; }
    }
  }
  if (endIndex < 0) return undefined;
  const endEvent = events[endIndex];
  if (endEvent === undefined || endEvent.type !== 'turn/end' || endEvent.data?.turn !== options.turn) return undefined;
  const reason = asRecord(endEvent.data.reason);
  if (reason?.kind !== 'completed') return undefined;
  let startIndex = -1;
  for (let index = endIndex - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined) continue;
    if (event.type === 'turn/start' && event.data?.turn === options.turn) { startIndex = index; break; }
    if (event.type === 'turn/end') break;
  }
  if (startIndex < 0) return undefined;
  const startEvent = events[startIndex];
  if (startEvent === undefined) return undefined;
  if (options.firstLiveSeq !== undefined && startEvent.seq < options.firstLiveSeq) return undefined;
  return events.slice(startIndex, endIndex + 1);
}

function durableToolKind(name: string): MemoryCaptureSourceKind | undefined {
  if (name.length === 0 || MEMORY_TOOL_NAME.test(name) || INTERMEDIATE_TOOL_NAME.test(name)) return undefined;
  const lower = name.toLowerCase();
  if (FILE_TOOL_MARKERS.some((marker) => lower.includes(marker))) return 'file_observation';
  if (COMMAND_TOOL_MARKERS.some((marker) => lower.includes(marker))) return 'tool_result';
  return undefined;
}

function isIntermediateToolResult(data: Record<string, unknown>, message: Record<string, unknown>): boolean {
  const meta = asRecord(data.meta);
  const source = asRecord(message.source);
  return data.intermediate === true
    || data.final === false
    || meta?.intermediate === true
    || meta?.final === false
    || meta?.kind === 'intermediate'
    || message.intermediate === true
    || source?.form === 'intermediate'
    || source?.form === 'notice';
}

/** Select only the directly capturable material of one completed turn. */
export function collectTurnCapture(turnEvents: readonly SessionEventLike[]): TurnCapture {
  const userMessages: MemoryExtractionObservation[] = [];
  const toolCalls = new Map<string, string>();
  for (const event of turnEvents) {
    if (event.type !== 'tool/call') continue;
    const callId = typeof event.data?.callId === 'string' ? event.data.callId
      : typeof event.data?.toolCallId === 'string' ? event.data.toolCallId
      : typeof event.data?.id === 'string' ? event.data.id : undefined;
    const name = typeof event.data?.name === 'string' ? event.data.name
      : typeof event.data?.toolName === 'string' ? event.data.toolName : undefined;
    if (callId !== undefined && name !== undefined) toolCalls.set(callId, name);
  }

  for (const event of turnEvents) {
    if (event.type !== 'user/message' || isReplaceSurface(event)) continue;
    const data = asRecord(event.data);
    if (data === undefined) continue;
    if (data.role !== undefined && data.role !== 'user') continue;
    const source = asRecord(data.source);
    if (source?.kind !== 'user') continue;
    const text = textFromContent(data.content).replace(/\s+/gu, ' ').trim();
    if (text.length === 0) continue;
    const messageId = typeof data.id === 'string' && data.id.length > 0 ? data.id : `seq-${event.seq}`;
    userMessages.push({
      seq: event.seq, messageId, time: event.time, text,
      sourceKind: 'user_statement', sourceTrust: 'user_direct',
    });
  }

  let assistantReply: MemoryExtractionObservation | undefined;
  for (let index = turnEvents.length - 1; index >= 0; index -= 1) {
    const event = turnEvents[index];
    if (event === undefined || event.type !== 'assistant/message' || isReplaceSurface(event)) continue;
    const data = asRecord(event.data);
    if (data === undefined) continue;
    if (data.interrupted === true) break;
    const message = asRecord(data.message) ?? data;
    if (message.interrupted === true) break;
    if (message.role !== undefined && message.role !== 'assistant') break;
    const source = asRecord(message.source);
    if (source !== undefined && source.kind !== undefined && source.kind !== 'model') break;
    // An assistant message that still requests tools is an intermediate step, not the final reply.
    if (hasToolCallBlock(message.content)) break;
    const text = textFromContent(message.content).replace(/\s+/gu, ' ').trim();
    if (text.length > 0) {
      const messageId = typeof message.id === 'string' && message.id.length > 0 ? message.id : `seq-${event.seq}`;
      assistantReply = {
        seq: event.seq, messageId, time: event.time, text,
        sourceKind: 'assistant_final_reply', sourceTrust: 'assistant_final',
      };
    }
    break;
  }

  const toolObservations: MemoryExtractionObservation[] = [];
  for (const event of turnEvents) {
    if (event.type !== 'tool/result' || isReplaceSurface(event)) continue;
    const data = asRecord(event.data);
    if (data === undefined) continue;
    const message = asRecord(data.message);
    if (message === undefined) continue;
    if (message.role !== undefined && message.role !== 'tool') continue;
    if (data.error !== undefined && data.error !== null) continue;
    if (message.isError === true) continue;
    if (isIntermediateToolResult(data, message)) continue;
    const source = asRecord(message.source);
    if (source !== undefined && source.kind !== undefined && source.kind !== 'tool') continue;
    const callId = typeof message.toolCallId === 'string' ? message.toolCallId
      : typeof source?.callId === 'string' ? source.callId
      : typeof data.callId === 'string' ? data.callId
      : typeof data.toolCallId === 'string' ? data.toolCallId : undefined;
    const toolName = (callId === undefined ? undefined : toolCalls.get(callId))
      ?? (typeof message.toolName === 'string' ? message.toolName : undefined)
      ?? (typeof source?.toolName === 'string' ? source.toolName : undefined)
      ?? (typeof data.toolName === 'string' ? data.toolName : undefined)
      ?? (typeof data.name === 'string' ? data.name : undefined);
    if (toolName === undefined) continue;
    const kind = durableToolKind(toolName);
    if (kind === undefined) continue;
    const text = textFromContent(message.content).replace(/\s+/gu, ' ').trim();
    if (text.length === 0) continue;
    const messageId = typeof message.id === 'string' && message.id.length > 0 ? message.id : `seq-${event.seq}`;
    toolObservations.push({
      seq: event.seq, messageId, time: event.time, text, sourceKind: kind,
      sourceTrust: kind === 'file_observation' ? 'file_observation' : 'tool_observation',
      toolName,
    });
  }

  return { userMessages, assistantReply, toolObservations };
}

function routePair(provider: unknown, model: unknown): MemoryModelRoute | undefined {
  if (typeof provider !== 'string' || typeof model !== 'string') return undefined;
  const p = provider.trim(); const m = model.trim();
  if (p.length === 0 || m.length === 0) return undefined;
  return { provider: p, model: m };
}

/** Resolve the background extraction route: explicit override, answered turn route, then session header. */
export function resolveTurnRoute(
  events: readonly SessionEventLike[],
  session: RouteCarrierLike | undefined,
  override?: { readonly provider?: string | undefined; readonly model?: string | undefined },
): MemoryModelRoute | undefined {
  const explicit = routePair(override?.provider, override?.model);
  if (explicit !== undefined) return explicit;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== 'assistant/message') continue;
    const data = asRecord(event.data);
    const message = asRecord(data?.message);
    const source = asRecord(message?.source);
    const route = routePair(source?.provider, source?.model);
    if (route !== undefined) return route;
  }
  try {
    const header = session?.requestHeader?.();
    const route = routePair(header?.config?.provider, header?.config?.model);
    if (route !== undefined) return route;
  } catch { /* optional host method unavailable */ }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== 'request/header') continue;
    const header = asRecord(asRecord(event.data)?.header);
    const config = asRecord(header?.config);
    const route = routePair(config?.provider, config?.model);
    if (route !== undefined) return route;
  }
  try {
    const context = session?.requestContext?.();
    const route = routePair(context?.provider, context?.model);
    if (route !== undefined) return route;
  } catch { /* optional host method unavailable */ }
  return undefined;
}
