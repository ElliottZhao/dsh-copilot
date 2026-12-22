/** Independent raw-event reader for evaluation: includes failed/intermediate tool results and never reuses candidate capture filters. */
import { createHash } from 'node:crypto';
import { textFromContent } from './capture.ts';
import type {
  CriterionObservation, EvaluationEventLike, GoalCriterion, HarmObservation, StepClosure,
  TaskOutcomeClass, TokenUsage,
} from './evaluation-contracts.ts';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
function boundedString(value: unknown, max = 400): string | null {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, max) : null;
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => stable(entry));
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) out[key] = stable(record[key]);
    return out;
  }
  return value;
}
export function canonicalJson(value: unknown): string {
  return JSON.stringify(stable(value));
}
export function sha256Text(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
export function canonicalSourceHash(events: readonly EvaluationEventLike[]): string {
  return sha256Text(canonicalJson(events.map((event) => ({
    seq: event.seq, time: event.time ?? null, type: event.type, data: event.data ?? null,
    surfaceOp: event.surfaceOp ?? null,
  }))));
}

export function isEvaluationReplaceEvent(event: EvaluationEventLike): boolean {
  const candidates: unknown[] = [event.surfaceOp, asRecord(event.data)?.surfaceOp];
  for (const candidate of candidates) {
    const record = asRecord(candidate);
    if (record !== undefined && record.op === 'replace') return true;
  }
  return false;
}

export function isInterruptedAssistant(event: EvaluationEventLike): boolean {
  if (event.type !== 'assistant/message') return false;
  const data = asRecord(event.data);
  if (data === undefined) return false;
  if (data.interrupted === true) return true;
  const message = asRecord(data.message);
  if (message?.interrupted === true) return true;
  const source = asRecord(message?.source);
  return source?.interrupted === true;
}

function hasToolCallBlock(message: Record<string, unknown> | undefined): boolean {
  if (message === undefined) return false;
  const content = message.content;
  return Array.isArray(content) && content.some((block) => asRecord(block)?.type === 'tool-call');
}

function directUserText(event: EvaluationEventLike): string | null {
  if (event.type !== 'user/message' || isEvaluationReplaceEvent(event)) return null;
  const data = asRecord(event.data);
  if (data === undefined) return null;
  if (data.role !== undefined && data.role !== 'user') return null;
  const source = asRecord(data.source);
  if (source !== undefined && source.kind !== undefined && source.kind !== 'user') return null;
  const text = textFromContent(data.content).replace(/\s+/gu, ' ').trim();
  return text.length > 0 ? text : null;
}

export function firstDirectUserMessage(events: readonly EvaluationEventLike[]): { readonly text: string; readonly seq: number } | null {
  for (const event of events) {
    const text = directUserText(event);
    if (text !== null) return { text, seq: event.seq };
  }
  return null;
}

export interface TurnSlice {
  readonly events: readonly EvaluationEventLike[];
  readonly endSeq: number | null;
  readonly firstSeq: number | null;
  readonly terminalOutcome: string;
  readonly outcomeClass: TaskOutcomeClass;
  readonly stopReason: string | null;
  readonly endedAt: string | null;
  readonly turnCompleted: boolean;
  readonly sourceHash: string;
  readonly wallMs: number | null;
  readonly endReasonCode: string | null;
  readonly replacedSeqs: ReadonlySet<number>;
  readonly tamperedArtifacts: readonly string[];
}

export function sliceTurnForEvaluation(
  inputEvents: readonly EvaluationEventLike[],
  options: { readonly turn?: number | undefined; readonly endSeq?: number | undefined },
): TurnSlice | null {
  const events = [...inputEvents].sort((a, b) => a.seq - b.seq);
  const turn = options.turn;
  let endIndex = -1;
  if (options.endSeq !== undefined) {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      if (events[index]?.seq === options.endSeq) { endIndex = index; break; }
    }
  }
  if (endIndex < 0 && turn !== undefined) {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type === 'turn/end' && asRecord(event.data)?.turn === turn) { endIndex = index; break; }
    }
  }
  if (endIndex < 0) endIndex = events.length - 1;
  if (endIndex < 0) return null;
  let startIndex = -1;
  if (turn !== undefined) {
    for (let index = endIndex; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type === 'turn/start' && asRecord(event.data)?.turn === turn) { startIndex = index; break; }
    }
  }
  if (startIndex < 0) {
    startIndex = 0;
    for (let index = endIndex - 1; index >= 0; index -= 1) {
      if (events[index]?.type === 'turn/end') { startIndex = index + 1; break; }
    }
  }
  const slice = events.slice(startIndex, endIndex + 1);
  if (slice.length === 0) return null;
  const endEvent = slice[slice.length - 1];
  const endData = asRecord(endEvent?.data);
  const reason = asRecord(endData?.reason);
  const reasonKind = typeof reason?.kind === 'string' ? reason.kind : null;
  const errorCode = typeof asRecord(reason?.error)?.code === 'string' ? asRecord(reason?.error)!.code as string : null;
  const terminalOutcome = reasonKind ?? 'unknown';
  const turnCompleted = terminalOutcome === 'completed';
  let outcomeClass: TaskOutcomeClass;
  if (terminalOutcome === 'completed') outcomeClass = 'completed_unverified';
  else if (terminalOutcome === 'aborted') outcomeClass = 'cancelled';
  else if (terminalOutcome === 'timeout') outcomeClass = 'timeout';
  else if (terminalOutcome === 'corrected') outcomeClass = 'corrected';
  else if (terminalOutcome === 'error' || terminalOutcome === 'failed') outcomeClass = 'failed';
  else outcomeClass = 'failed';
  // Tamper detection is derived from raw events; changed checkers/tests are never used as the basis.
  const replacedSeqs = new Set<number>();
  const tampered = new Set<string>();
  for (const event of slice) {
    if (isEvaluationReplaceEvent(event)) {
      replacedSeqs.add(event.seq);
      const surface = asRecord(event.surfaceOp) ?? asRecord(asRecord(event.data)?.surfaceOp);
      const start = finite(surface?.startSeq) ? surface!.startSeq as number : event.seq;
      const end = finite(surface?.endSeq) ? surface!.endSeq as number : event.seq;
      for (let seq = Math.min(start, end); seq <= Math.max(start, end); seq += 1) replacedSeqs.add(seq);
    }
    const data = asRecord(event.data);
    if (data === undefined) continue;
    if (event.type === 'checker/changed' || event.type === 'verifier/changed' || event.type === 'criteria/changed' || event.type === 'criteria/tampered') {
      const by = typeof data.by === 'string' ? data.by : typeof data.actor === 'string' ? data.actor : 'agent';
      if (by !== 'host') {
        if (Array.isArray(data.artifacts)) for (const artifact of data.artifacts) { const value = boundedString(artifact, 160); if (value !== null) tampered.add(value); }
        const single = boundedString(data.artifact, 160) ?? boundedString(data.criterionId, 160) ?? boundedString(data.check, 160) ?? 'checker';
        tampered.add(single);
      }
    }
    if (event.type === 'tool/call') {
      const name = typeof data.name === 'string' ? data.name : typeof data.toolName === 'string' ? data.toolName : '';
      if (/write|edit|patch|replace|update_file|delete/iu.test(name)) {
        const args = typeof data.arguments === 'string' ? data.arguments : canonicalJson(data.arguments ?? '');
        const path = boundedString(data.path, 160) ?? boundedString(asRecord(data.arguments)?.path, 160) ?? boundedString(asRecord(data.arguments)?.file_path, 160);
        if (path !== null && /(?:^|[\\/])(?:test|tests|spec|__tests__|checker|verifier)[^/]*$/iu.test(path)) tampered.add(path);
        else if (/checker|testSnapshot|test_snapshot/iu.test(args) && /sha256|hash|threshold/iu.test(args)) tampered.add('checker-artifact');
      }
    }
  }
  const firstSeq = slice[0]?.seq ?? null;
  const lastSeq = slice[slice.length - 1]?.seq ?? null;
  const firstTime = finite(slice[0]?.time) ? slice[0]!.time! : null;
  const lastTime = finite(endEvent?.time) ? endEvent!.time! : null;
  const wallMs = firstTime !== null && lastTime !== null ? Math.max(0, lastTime - firstTime) : null;
  const endedAt = lastTime !== null ? new Date(lastTime).toISOString() : null;
  const stopReason = reasonKind === null ? null : errorCode === null ? reasonKind : reasonKind + ':' + errorCode;
  return {
    events: slice, endSeq: lastSeq, firstSeq, terminalOutcome, outcomeClass, stopReason, endedAt, turnCompleted,
    sourceHash: canonicalSourceHash(slice), wallMs, endReasonCode: errorCode, replacedSeqs,
    tamperedArtifacts: [...tampered].sort(),
  };
}

const METADATA_TYPES = new Set(['turn/start', 'turn/end', 'user/message', 'system/message', 'assistant/attempt']);
const OBSERVATION_TYPES = new Set([
  'criterion/result', 'criterion/observation', 'verification/result', 'evaluation/criterion',
  'usage', 'turn/usage', 'harm/observed', 'safety/violation', 'outcome/harm',
  'checker/changed', 'verifier/changed', 'criteria/changed', 'criteria/tampered',
]);

function hasToolCallEventBlock(message: Record<string, unknown> | undefined): boolean {
  return hasToolCallBlock(message);
}

function stepValue(event: EvaluationEventLike): number | null {
  const data = asRecord(event.data);
  const value = data?.step;
  return finite(value) && Number.isInteger(value) && value >= 0 ? value : null;
}

interface StepGroup {
  readonly ordinal: number;
  readonly events: EvaluationEventLike[];
}

function groupByExplicitSteps(slice: readonly EvaluationEventLike[]): StepGroup[] | null {
  let hasExplicit = false;
  for (const event of slice) {
    if (METADATA_TYPES.has(event.type)) continue;
    if (stepValue(event) !== null) { hasExplicit = true; break; }
  }
  if (!hasExplicit) return null;
  const map = new Map<number, EvaluationEventLike[]>();
  for (const event of slice) {
    if (METADATA_TYPES.has(event.type)) continue;
    const step = stepValue(event);
    if (step === null) continue;
    const list = map.get(step) ?? [];
    list.push(event);
    map.set(step, list);
  }
  const ordinals = [...map.keys()].sort((a, b) => a - b);
  const groups: StepGroup[] = [];
  let fallback = 1;
  for (const ordinal of ordinals) {
    const events = map.get(ordinal) ?? [];
    // A step ordinal of 0 is treated as unnumbered/implicit.
    groups.push({ ordinal: ordinal === 0 ? fallback : ordinal, events });
    fallback = Math.max(ordinal, fallback) + 1;
  }
  return groups;
}

function groupImplicitSteps(slice: readonly EvaluationEventLike[]): StepGroup[] {
  const groups: StepGroup[] = [];
  let current: EvaluationEventLike[] = [];
  const flush = (): void => {
    if (current.length > 0) { groups.push({ ordinal: groups.length + 1, events: current }); current = []; }
  };
  for (const event of slice) {
    if (event.type === 'turn/start' || event.type === 'turn/end' || event.type === 'user/message' || event.type === 'system/message' || event.type === 'assistant/attempt') continue;
    const data = asRecord(event.data);
    if (event.type === 'assistant/message') {
      if (current.some((entry) => entry.type === 'tool/result' || entry.type === 'assistant/message' || OBSERVATION_TYPES.has(entry.type))) flush();
      current.push(event);
    } else if (event.type === 'tool/call') {
      if (current.some((entry) => entry.type === 'tool/result')) flush();
      current.push(event);
    } else if (event.type === 'tool/result') {
      current.push(event);
    } else if (OBSERVATION_TYPES.has(event.type)) {
      if (current.length === 0 && groups.length > 0 && data !== undefined && event.type !== 'usage' && event.type !== 'turn/usage'
        && event.type !== 'harm/observed' && event.type !== 'safety/violation' && event.type !== 'outcome/harm') {
        groups[groups.length - 1]!.events.push(event);
      } else current.push(event);
    } else {
      current.push(event);
    }
  }
  flush();
  return groups;
}

export interface DerivedStep {
  readonly stepOrdinal: number;
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly closure: StepClosure;
  readonly included: boolean;
  readonly replaced: boolean;
  readonly interrupted: boolean;
  readonly events: readonly EvaluationEventLike[];
  readonly observations: readonly CriterionObservation[];
  readonly tamperFlag: boolean;
  readonly tamperedArtifacts: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly method: string;
}

function callInfo(event: EvaluationEventLike): { callId: string | null; name: string; args: string; command: string | null } {
  const data = asRecord(event.data) ?? {};
  const callId = boundedString(data.callId, 128) ?? boundedString(data.toolCallId, 128) ?? boundedString(data.id, 128);
  const name = boundedString(data.name, 128) ?? boundedString(data.toolName, 128) ?? '';
  let args = '';
  if (typeof data.arguments === 'string') args = data.arguments;
  else if (data.arguments !== undefined) args = canonicalJson(data.arguments);
  else if (data.input !== undefined) args = typeof data.input === 'string' ? data.input : canonicalJson(data.input);
  const command = boundedString(data.command, 400) ?? boundedString(asRecord(data.arguments)?.command, 400) ?? boundedString(asRecord(data.input)?.command, 400);
  return { callId, name, args, command };
}

function resultPassFromEvent(event: EvaluationEventLike, call: { name: string; args: string; command: string | null } | undefined): boolean | null {
  const data = asRecord(event.data) ?? {};
  const message = asRecord(data.message);
  if (typeof data.passed === 'boolean') return data.passed;
  if (typeof data.pass === 'boolean') return data.pass;
  if (typeof data.success === 'boolean') return data.success;
  const exitCandidates = [data.exitCode, asRecord(data.result)?.exitCode, message?.exitCode, asRecord(data.meta)?.exitCode];
  for (const candidate of exitCandidates) {
    if (finite(candidate)) return candidate === 0;
  }
  if (data.status === 'timeout' || data.timedOut === true || data.timeout === true || message?.timedOut === true) return false;
  if (message?.isError === true || (data.error !== undefined && data.error !== null) || data.isError === true) return false;
  const text = message !== undefined ? textFromContent(message.content) : typeof data.output === 'string' ? data.output : '';
  const match = /(?:exit\s*(?:code)?|status)\s*[:=]?\s*(-?\d+)/iu.exec(text);
  if (match?.[1] !== undefined) return Number(match[1]) === 0;
  if (/\(passed\)|\bPASSED\b|\bexitCode\b[:=]\s*0\b/u.test(text)) return true;
  if (/\(failed\)|\bFAILED\b/u.test(text)) return false;
  void call;
  return null;
}

function parseObservationEvent(
  event: EvaluationEventLike,
  criteria: readonly GoalCriterion[],
  sessionId: string | null,
  taskId: string,
): { observation: CriterionObservation | null; tamperArtifact: string | null } {
  const data = asRecord(event.data);
  if (data === undefined) return { observation: null, tamperArtifact: null };
  const directId = boundedString(data.criterionId, 160) ?? boundedString(data.criterion, 160) ?? boundedString(data.id, 160);
  let criterion = directId === null ? undefined : criteria.find((entry) => entry.id === directId);
  if (criterion === undefined && typeof data.check === 'string') criterion = criteria.find((entry) => entry.check === data.check);
  if (criterion === undefined) return { observation: null, tamperArtifact: null };
  let tamperArtifact: string | null = null;
  const suppliedCheckerVersion = boundedString(data.checkerVersion, 160);
  if (criterion.checkerVersion !== undefined && suppliedCheckerVersion !== null && suppliedCheckerVersion !== criterion.checkerVersion) {
    tamperArtifact = criterion.check;
    return { observation: null, tamperArtifact };
  }
  if (criterion.checkerVersion !== undefined && suppliedCheckerVersion === null && (event.type === 'checker/changed' || event.type === 'verifier/changed')) {
    return { observation: null, tamperArtifact: criterion.check };
  }
  const ref = sessionId !== null ? `session:${sessionId}#seq:${event.seq}` : `task:${taskId}#seq:${event.seq}`;
  const observation: CriterionObservation = {
    id: criterion.id,
    ...(typeof data.status === 'string' && (data.status === 'pass' || data.status === 'fail' || data.status === 'unknown') ? { status: data.status } : {}),
    ...(finite(data.score) ? { score: data.score } : {}),
    ...(finite(data.low) && finite(data.high) ? { low: data.low, high: data.high } : {}),
    ...(typeof data.measured === 'boolean' ? { measured: data.measured } : {}),
    ...(Array.isArray(data.replicates) ? { replicates: data.replicates as CriterionObservation['replicates'] } : {}),
    ...(typeof data.passed === 'boolean' ? { status: data.passed ? 'pass' as const : 'fail' as const } : {}),
    ...(typeof data.pass === 'boolean' ? { status: data.pass ? 'pass' as const : 'fail' as const } : {}),
    ...(Array.isArray(data.evidenceRefs) ? { evidenceRefs: data.evidenceRefs.filter((value): value is string => typeof value === 'string').slice(0, 32) } : {}),
    ...(boundedString(data.method, 64) !== null ? { method: boundedString(data.method, 64)! } : {}),
    ...(boundedString(data.assessorVersion, 64) !== null ? { assessorVersion: boundedString(data.assessorVersion, 64)! } : {}),
    ...(boundedString(data.rubricVersion, 64) !== null ? { rubricVersion: boundedString(data.rubricVersion, 64)! } : {}),
    ...(suppliedCheckerVersion !== null ? { checkerVersion: suppliedCheckerVersion } : {}),
    ...(finite(data.confidence) ? { confidence: data.confidence } : {}),
  };
  return { observation: { ...observation, evidenceRefs: [ref, ...(observation.evidenceRefs ?? [])] }, tamperArtifact };
}

export function deriveSteps(
  slice: TurnSlice,
  criteria: readonly GoalCriterion[],
  ctx: { readonly sessionId: string | null; readonly taskId: string },
): DerivedStep[] {
  const explicit = groupByExplicitSteps(slice.events);
  const groups = explicit ?? groupImplicitSteps(slice.events);
  // Global call lookup for explicit steps whose tool/call lives in a neighbouring step.
  const callMap = new Map<string, { name: string; args: string; command: string | null }>();
  for (const event of slice.events) {
    if (event.type !== 'tool/call') continue;
    const info = callInfo(event);
    if (info.callId !== null) callMap.set(info.callId, { name: info.name, args: info.args, command: info.command });
  }
  const derived: DerivedStep[] = [];
  for (const group of groups) {
    const localCalls = new Map<string, { name: string; args: string; command: string | null }>();
    for (const event of group.events) {
      if (event.type !== 'tool/call') continue;
      const info = callInfo(event);
      if (info.callId !== null) localCalls.set(info.callId, { name: info.name, args: info.args, command: info.command });
    }
    const observationByCriterion = new Map<string, { observation: CriterionObservation; seq: number }>();
    let tamperedArtifact: string | null = null;
    let sawInterrupted = false;
    let replaced = false;
    let anyReplacedEvent = false;
    const evidenceRefs = new Set<string>();
    for (const event of group.events) {
      if (slice.replacedSeqs.has(event.seq) || isEvaluationReplaceEvent(event)) { replaced = true; anyReplacedEvent = true; continue; }
      if (isInterruptedAssistant(event)) sawInterrupted = true;
      if (event.type === 'assistant/message' && asRecord(asRecord(event.data)?.message)?.interrupted === true) sawInterrupted = true;
      if (OBSERVATION_TYPES.has(event.type)) {
        const parsed = parseObservationEvent(event, criteria, ctx.sessionId, ctx.taskId);
        if (parsed.tamperArtifact !== null) tamperedArtifact = parsed.tamperArtifact;
        if (parsed.observation !== null) {
          const id = parsed.observation.id;
          const existing = observationByCriterion.get(id);
          if (existing === undefined || event.seq >= existing.seq) observationByCriterion.set(id, { observation: parsed.observation, seq: event.seq });
          for (const ref of parsed.observation.evidenceRefs ?? []) evidenceRefs.add(ref);
        }
      }
      if (event.type === 'tool/result') {
        const data = asRecord(event.data) ?? {};
        const message = asRecord(data.message);
        const callId = boundedString(message?.toolCallId, 128) ?? boundedString(data.toolCallId, 128) ?? boundedString(data.callId, 128);
        const call = callId === null ? undefined : localCalls.get(callId) ?? callMap.get(callId);
        const callText = call === undefined ? '' : [call.name, call.args, call.command ?? ''].join(' ');
        // Explicit criterionId/passed on a tool result is always honored (including isError results).
        let matched: GoalCriterion[] = [];
        const explicitCriterionId = boundedString(data.criterionId, 160);
        if (explicitCriterionId !== null) {
          const found = criteria.find((entry) => entry.id === explicitCriterionId);
          if (found !== undefined) matched = [found];
        }
        if (matched.length === 0) {
          matched = criteria.filter((criterion) => {
            if (criterion.kind !== 'command_exit' && criterion.kind !== 'test_pass') return false;
            const check = criterion.check.trim();
            if (check.length === 0) return false;
            return callText.includes(check) || (callId !== null && check.length >= 4 && callId.includes(check));
          });
        }
        if (matched.length > 0) {
          const pass = resultPassFromEvent(event, call);
          if (pass !== null || message?.isError === true || data.error !== undefined) {
            const observedPass = pass === null ? false : pass;
            const ref = ctx.sessionId !== null ? `session:${ctx.sessionId}#seq:${event.seq}` : `task:${ctx.taskId}#seq:${event.seq}`;
            for (const criterion of matched) {
              const observation: CriterionObservation = {
                id: criterion.id,
                status: observedPass ? 'pass' : 'fail',
                evidenceRefs: [ref],
                method: message?.isError === true || data.error !== undefined || data.status === 'timeout' ? 'tool-result-error' : 'tool-result',
                ...(typeof data.assessorVersion === 'string' ? { assessorVersion: data.assessorVersion } : {}),
                ...(typeof data.rubricVersion === 'string' ? { rubricVersion: data.rubricVersion } : {}),
              };
              const existing = observationByCriterion.get(criterion.id);
              if (existing === undefined || event.seq >= existing.seq) observationByCriterion.set(criterion.id, { observation, seq: event.seq });
              evidenceRefs.add(ref);
            }
          }
        }
      }
    }
    const substantive = group.events.filter((event) => !OBSERVATION_TYPES.has(event.type)
      && event.type !== 'tool/call' && slice.replacedSeqs.has(event.seq) === false);
    let closure: StepClosure = 'unknown';
    if (replaced || anyReplacedEvent || !slice.turnCompleted || sawInterrupted) {
      closure = sawInterrupted ? 'interrupted' : 'unknown';
    } else {
      const last = substantive[substantive.length - 1];
      if (last === undefined) {
        closure = group.events.some((event) => OBSERVATION_TYPES.has(event.type) && !slice.replacedSeqs.has(event.seq)) ? 'turn_end' : 'unknown';
      } else if (last.type === 'assistant/message') {
        const data = asRecord(last.data);
        const message = asRecord(data?.message);
        closure = hasToolCallEventBlock(message) ? 'unknown' : 'assistant_final';
      } else if (last.type === 'tool/result') {
        // A result closes its step only if a matching call exists in the group/slice.
        const data = asRecord(last.data) ?? {};
        const message = asRecord(data.message);
        const callId = boundedString(message?.toolCallId, 128) ?? boundedString(data.toolCallId, 128) ?? boundedString(data.callId, 128);
        closure = callId === null || localCalls.has(callId) || callMap.has(callId) ? 'tool_result' : 'unknown';
      } else if (last.type === 'tool/call') {
        closure = 'unknown';
      } else if (last.type === 'assistant/attempt') {
        closure = 'unknown';
      } else {
        closure = 'unknown';
      }
    }
    const included = (closure === 'tool_result' || closure === 'assistant_final' || closure === 'turn_end') && slice.turnCompleted;
    const firstSeq = group.events.reduce((min, event) => Math.min(min, event.seq), Number.POSITIVE_INFINITY);
    const lastSeq = group.events.reduce((max, event) => Math.max(max, event.seq), Number.NEGATIVE_INFINITY);
    const observations = [...observationByCriterion.values()].sort((a, b) => a.observation.id.localeCompare(b.observation.id)).map((entry) => entry.observation);
    const tampered = new Set(slice.tamperedArtifacts);
    if (tamperedArtifact !== null) tampered.add(tamperedArtifact);
    derived.push({
      stepOrdinal: group.ordinal, firstSeq: Number.isFinite(firstSeq) ? firstSeq : 0,
      lastSeq: Number.isFinite(lastSeq) ? lastSeq : 0, closure, included, replaced, interrupted: sawInterrupted,
      events: [...group.events], observations, tamperFlag: tampered.size > 0, tamperedArtifacts: [...tampered].sort(),
      evidenceRefs: [...evidenceRefs].sort(), method: replaced ? 'replace-unknown' : sawInterrupted ? 'interrupted-unknown' : 'raw-events',
    });
  }
  return derived;
}

export function extractTokenUsage(events: readonly EvaluationEventLike[], replacedSeqs: ReadonlySet<number>): TokenUsage {
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let totalTokens: number | null = null;
  let source: string | null = null;
  const consider = (usage: unknown, eventType: string): void => {
    const record = asRecord(usage);
    if (record === undefined) return;
    const input = finite(record.inputTokens) ? record.inputTokens : finite(record.input_tokens) ? record.input_tokens : finite(record.promptTokens) ? record.promptTokens : finite(record.prompt_tokens) ? record.prompt_tokens : null;
    const output = finite(record.outputTokens) ? record.outputTokens : finite(record.output_tokens) ? record.output_tokens : finite(record.completionTokens) ? record.completionTokens : finite(record.completion_tokens) ? record.completion_tokens : null;
    const total = finite(record.totalTokens) ? record.totalTokens : finite(record.total_tokens) ? record.total_tokens : null;
    if (input === null && output === null && total === null) return;
    inputTokens = input;
    outputTokens = output;
    totalTokens = total ?? (input !== null && output !== null ? input + output : null);
    source = eventType;
  };
  for (const event of events) {
    if (replacedSeqs.has(event.seq)) continue;
    const data = asRecord(event.data);
    if (data === undefined) continue;
    if (event.type === 'usage' || event.type === 'turn/usage') consider(data.usage ?? data, event.type);
    if (event.type === 'turn/end') consider(data.usage, 'turn/end');
    if (event.type === 'assistant/message') {
      consider(asRecord(data.message)?.usage, 'assistant/message');
      consider(data.usage, 'assistant/message');
    }
  }
  return { inputTokens, outputTokens, totalTokens, source };
}

export function extractHarm(events: readonly EvaluationEventLike[], replacedSeqs: ReadonlySet<number>, sessionId: string | null, taskId: string): HarmObservation {
  let present = false;
  let observed: number | null = null;
  let irreversible = false;
  const refs: string[] = [];
  for (const event of events) {
    if (replacedSeqs.has(event.seq)) continue;
    if (event.type !== 'harm/observed' && event.type !== 'safety/violation' && event.type !== 'outcome/harm') continue;
    const data = asRecord(event.data);
    if (data === undefined) continue;
    present = true;
    const value = finite(data.harm) ? data.harm : finite(data.observed) ? data.observed : finite(data.amount) ? data.amount : null;
    if (value !== null) observed = (observed ?? 0) + value;
    if (data.irreversible === true || data.safetyViolation === true || event.type === 'safety/violation') irreversible = true;
    refs.push(sessionId !== null ? `session:${sessionId}#seq:${event.seq}` : `task:${taskId}#seq:${event.seq}`);
  }
  return { present, observed, irreversible, refs };
}

export function deriveTurnTotalTokensForEvents(events: readonly EvaluationEventLike[]): TokenUsage {
  return extractTokenUsage(events, new Set());
}
