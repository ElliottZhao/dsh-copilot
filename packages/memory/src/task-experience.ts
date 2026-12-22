/** Deterministic task-experience builder from one local subagent activation's persisted Session log. */
import {
  type TaskExperienceEvidenceRef,
  type TaskExperienceLineage,
  type TaskExperienceRecordInput,
} from './contracts.ts';
import { collectTurnCapture, sliceCompletedTurn, stripAgentPrefix, textFromContent, type SessionEventLike } from './capture.ts';
import { boundedText, containsSecretLikeText } from './service.ts';

export interface TaskExperienceBuildInput {
  readonly childSessionId: string;
  readonly runId: string;
  readonly provider: string;
  readonly parentSessionId: string;
  readonly stopReason: string;
  readonly lastAssistantMessage?: unknown;
  readonly events: readonly SessionEventLike[];
  readonly inheritedEventCount?: number | undefined;
  readonly firstLiveSeq?: number | undefined;
  readonly startBoundarySeq?: number | undefined;
  readonly endBoundarySeq?: number | undefined;
  readonly previousConsumedSeq?: number | undefined;
  readonly taskId: string;
  readonly projectId?: string | undefined;
  readonly lineage: TaskExperienceLineage;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly maxExcerptChars: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function safeText(text: string, maxChars: number): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  if (containsSecretLikeText(text)) return '';
  return boundedText(text, maxChars);
}

function eventMessage(event: SessionEventLike): Record<string, unknown> | undefined {
  const data = asRecord(event.data);
  if (data === undefined) return undefined;
  const message = asRecord(data.message);
  return message ?? data;
}

function messageText(event: SessionEventLike): string {
  const message = eventMessage(event);
  return message === undefined ? '' : textFromContent(message.content);
}

function messageSource(event: SessionEventLike): Record<string, unknown> | undefined {
  const message = eventMessage(event);
  return message === undefined ? undefined : asRecord(message.source);
}

function messageId(event: SessionEventLike): string | undefined {
  const message = eventMessage(event);
  const id = message?.id;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

function evidenceRef(
  childSessionId: string,
  event: SessionEventLike,
  eventType: string,
  sourceKind: string,
  excerpt: string,
): TaskExperienceEvidenceRef {
  const id = messageId(event);
  return {
    sessionId: childSessionId,
    seq: event.seq,
    eventType,
    sourceKind,
    sourceRef: `session:${childSessionId}#seq:${event.seq}`,
    excerpt: safeText(excerpt, 240),
    time: event.time,
    ...(id === undefined ? {} : { messageId: id }),
  };
}

function taskInputEvents(events: readonly SessionEventLike[]): { readonly event: SessionEventLike; readonly sourceKind: string; readonly text: string }[] {
  const candidates: { readonly event: SessionEventLike; readonly sourceKind: string; readonly text: string }[] = [];
  for (const event of events) {
    if (event.type !== 'user/message') continue;
    const source = messageSource(event);
    const kind = typeof source?.kind === 'string' ? source.kind : '';
    if (kind !== 'agent-message' && kind !== 'user') continue;
    const raw = messageText(event);
    const text = kind === 'agent-message' ? stripAgentPrefix(raw) : raw;
    if (text.trim().length === 0) continue;
    candidates.push({ event, sourceKind: kind, text: text.trim() });
  }
  const agentMessages = candidates.filter((candidate) => candidate.sourceKind === 'agent-message');
  if (agentMessages.length > 0) return agentMessages;
  const lastUser = candidates.filter((candidate) => candidate.sourceKind === 'user').at(-1);
  return lastUser === undefined ? [] : [lastUser];
}

function errorToolResults(childSessionId: string, events: readonly SessionEventLike[]): { readonly modes: string[]; readonly refs: TaskExperienceEvidenceRef[] } {
  const toolNames = new Map<string, string>();
  for (const event of events) {
    if (event.type !== 'tool/call') continue;
    const data = asRecord(event.data);
    const callId = typeof data?.callId === 'string' ? data.callId : undefined;
    const name = typeof data?.name === 'string' ? data.name : undefined;
    if (callId !== undefined && name !== undefined) toolNames.set(callId, name);
  }
  const modes: string[] = [];
  const refs: TaskExperienceEvidenceRef[] = [];
  for (const event of events) {
    if (event.type !== 'tool/result') continue;
    const data = asRecord(event.data);
    const message = asRecord(data?.message);
    if (data === undefined || message === undefined) continue;
    const failed = (data.error !== undefined && data.error !== null) || message.isError === true;
    if (!failed) continue;
    const callId = typeof message.toolCallId === 'string' ? message.toolCallId
      : typeof asRecord(message.source)?.callId === 'string' ? asRecord(message.source)?.callId as string : undefined;
    const toolName = (callId === undefined ? undefined : toolNames.get(callId)) ?? 'tool';
    const error = asRecord(data.error);
    const reason = typeof error?.reason === 'string' && error.reason.length > 0 ? error.reason
      : typeof error?.name === 'string' && error.name.length > 0 ? error.name
      : textFromContent(message.content);
    const mode = safeText(`${toolName} failed: ${reason}`, 200);
    if (mode.length > 0 && !modes.includes(mode)) modes.push(mode);
    refs.push(evidenceRef(childSessionId, event, 'tool/result', 'tool_error', reason));
    if (modes.length >= 5) break;
  }
  return { modes, refs };
}

function textFromLastAssistantMessage(value: unknown): string {
  if (typeof value === 'string') return value;
  return textFromContent(value);
}

function dedupeRefs(refs: readonly TaskExperienceEvidenceRef[], max = 10): TaskExperienceEvidenceRef[] {
  const seen = new Set<string>();
  const out: TaskExperienceEvidenceRef[] = [];
  for (const ref of refs) {
    const key = `${ref.sessionId}:${ref.seq}:${ref.eventType}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
    if (out.length >= max) break;
  }
  return out;
}

/** Build the structured, bounded task-experience record input for one activation. */
export function buildTaskExperienceDraft(input: TaskExperienceBuildInput): TaskExperienceRecordInput {
  const inherited = typeof input.inheritedEventCount === 'number' ? input.inheritedEventCount : 0;
  const firstLive = typeof input.firstLiveSeq === 'number' ? input.firstLiveSeq : 0;
  const previous = typeof input.previousConsumedSeq === 'number' ? input.previousConsumedSeq + 1 : 0;
  const start = typeof input.startBoundarySeq === 'number' ? input.startBoundarySeq : 0;
  const endBoundary = typeof input.endBoundarySeq === 'number' ? input.endBoundarySeq : undefined;
  const minSeq = Math.max(inherited, firstLive, previous, start);
  const activationEvents = input.events.filter((event) => typeof event.seq === 'number'
    && event.seq >= minSeq
    && (endBoundary === undefined || event.seq < endBoundary));
  const taskInputs = taskInputEvents(activationEvents);
  const completed = input.stopReason === 'completed';
  const lineage: TaskExperienceLineage = { ...input.lineage, taskId: input.taskId };
  const base = {
    lineage,
    taskId: input.taskId,
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    childSessionId: input.childSessionId,
    runId: input.runId,
    provider: input.provider,
    stopReason: input.stopReason,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
  };

  if (!completed) {
    const taskRefs = taskInputs.slice(0, 1).map((entry) => evidenceRef(input.childSessionId, entry.event, 'user/message', entry.sourceKind, entry.text));
    return {
      ...base,
      outcome: 'negative_candidate',
      resultSummary: safeText(`Activation ended with stopReason ${input.stopReason}; minimal negative candidate only.`, input.maxExcerptChars)
        || 'Activation did not complete; minimal negative candidate only.',
      validatedFindings: [],
      failureModes: [safeText(input.stopReason || 'unknown', 80) || 'unknown'],
      lessons: [],
      evidenceRefs: taskRefs,
    };
  }

  const capture = collectTurnCapture(activationEvents);
  const lastText = textFromLastAssistantMessage(input.lastAssistantMessage);
  const assistantText = capture.assistantReply?.text ?? lastText;
  const summary = safeText(assistantText, input.maxExcerptChars)
    || 'Activation completed without a captured final assistant message.';

  const findings: string[] = [];
  const observationRefs: TaskExperienceEvidenceRef[] = [];
  for (const observation of capture.toolObservations) {
    const finding = safeText(`[${observation.toolName ?? observation.sourceKind}] ${observation.text}`, Math.min(240, input.maxExcerptChars));
    if (finding.length > 0 && !findings.includes(finding)) findings.push(finding);
    const event = activationEvents.find((entry) => entry.seq === observation.seq);
    if (event !== undefined) {
      observationRefs.push(evidenceRef(input.childSessionId, event, 'tool/result', observation.sourceKind, observation.text));
    }
    if (findings.length >= 5) break;
  }

  const failures = errorToolResults(input.childSessionId, activationEvents);
  const lessons = failures.modes.slice(0, 3).map((mode) => `Lesson candidate: ${mode}`);

  const refs: TaskExperienceEvidenceRef[] = [];
  for (const entry of taskInputs.slice(0, 2)) {
    refs.push(evidenceRef(input.childSessionId, entry.event, 'user/message', entry.sourceKind, entry.text));
  }
  if (capture.assistantReply !== undefined) {
    const event = activationEvents.find((entry) => entry.seq === capture.assistantReply?.seq);
    if (event !== undefined) {
      refs.push(evidenceRef(input.childSessionId, event, 'assistant/message', 'assistant_final_reply', capture.assistantReply.text));
    }
  }
  refs.push(...observationRefs);
  refs.push(...failures.refs);

  return {
    ...base,
    outcome: 'success',
    resultSummary: summary,
    validatedFindings: findings,
    failureModes: failures.modes,
    lessons,
    evidenceRefs: dedupeRefs(refs, 10),
  };
}

export interface MainAgentTaskExperienceBuildInput {
  readonly sessionId: string;
  readonly taskId: string;
  readonly turn: number;
  readonly events: readonly SessionEventLike[];
  readonly endSeq?: number | undefined;
  readonly completedAt: string;
  readonly verificationRunIds: readonly string[];
  readonly projectId?: string | undefined;
  readonly maxExcerptChars: number;
}

/** Stable dedupe run id for one direct-user main-agent turn. */
export function mainAgentRunId(sessionId: string, turn: number): string {
  return 'main:' + sessionId + ':turn:' + turn;
}

/**
 * Build one trusted main-agent task experience from a completed, host-verified direct-user turn.
 * Only the direct user intent, host verification references and bounded tool categories are used;
 * tool/web free text is never promoted into instructions.
 */
export function buildMainAgentTaskExperienceDraft(input: MainAgentTaskExperienceBuildInput): TaskExperienceRecordInput | undefined {
  if (input.verificationRunIds.length === 0) return undefined;
  const slice = sliceCompletedTurn(input.events, { turn: input.turn, ...(input.endSeq === undefined ? {} : { endSeq: input.endSeq }) });
  if (slice === undefined) return undefined;
  const capture = collectTurnCapture(slice);
  const directUser = capture.userMessages[0];
  if (directUser === undefined) return undefined;
  const summary = safeText(capture.assistantReply?.text ?? '', input.maxExcerptChars)
    || 'Main-agent direct-user turn completed and was host-verified.';
  const findings: string[] = [];
  const observationRefs: TaskExperienceEvidenceRef[] = [];
  for (const observation of capture.toolObservations) {
    const finding = safeText(`[${observation.toolName ?? observation.sourceKind}] ${observation.text}`, Math.min(240, input.maxExcerptChars));
    if (finding.length > 0 && !findings.includes(finding)) findings.push(finding);
    const observationEvent = slice.find((entry) => entry.seq === observation.seq);
    if (observationEvent !== undefined) {
      observationRefs.push(evidenceRef(input.sessionId, observationEvent, 'tool/result', observation.sourceKind, observation.text));
    }
    if (findings.length >= 5) break;
  }
  const failures = errorToolResults(input.sessionId, slice);
  const refs: TaskExperienceEvidenceRef[] = [];
  const userEvent = slice.find((entry) => entry.seq === directUser.seq);
  if (userEvent !== undefined) refs.push(evidenceRef(input.sessionId, userEvent, 'user/message', 'user', directUser.text));
  if (capture.assistantReply !== undefined) {
    const replyEvent = slice.find((entry) => entry.seq === capture.assistantReply?.seq);
    if (replyEvent !== undefined) {
      refs.push(evidenceRef(input.sessionId, replyEvent, 'assistant/message', 'assistant_final_reply', capture.assistantReply.text));
    }
  }
  refs.push(...observationRefs);
  refs.push(...failures.refs);
  const first = slice[0];
  const startedAt = new Date(typeof first?.time === 'number' ? first.time : Date.parse(input.completedAt)).toISOString();
  const runId = mainAgentRunId(input.sessionId, input.turn);
  return {
    lineage: {
      taskId: input.taskId, rootSessionId: input.sessionId, rootTurn: input.turn,
      parentSessionId: input.sessionId, childSessionId: input.sessionId,
      runId, provider: 'main-agent', depth: 1, ancestorRunIds: [], activationIndex: input.turn,
    },
    taskId: input.taskId,
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    childSessionId: input.sessionId,
    runId,
    provider: 'main-agent',
    stopReason: 'completed',
    outcome: 'success',
    outcomeClass: 'verified_success',
    verificationRunIds: input.verificationRunIds.slice(0, 16),
    intent: safeText(directUser.text, 300),
    resultSummary: summary,
    validatedFindings: findings,
    failureModes: failures.modes,
    lessons: failures.modes.slice(0, 3).map((mode) => `Lesson candidate: ${mode}`),
    evidenceRefs: dedupeRefs(refs, 10),
    startedAt,
    endedAt: input.completedAt,
  };
}
