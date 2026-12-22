/** Deterministic tracer extractor and shared candidate-shaping rules for background capture. */
import {
  MEMORY_NOTICE,
  type MemoryCandidateDraft,
  type MemoryExtractionInput,
  type MemoryExtractionObservation,
  type MemoryExtractor,
  type MemoryKind,
  type MemoryScopeType,
} from './contracts.ts';
import { boundedText, containsSecretLikeText } from './service.ts';

const REMEMBER_PREFIX = /^(?:请|帮我|麻烦)?(?:记住|记下|记录一下|记一下|remember(?: that)?)[：:，,。\s-]*/iu;
const OPT_OUT = /(?:不要记住|别记住|不要记|别记(?:住|下)?|忘记这个|忘掉这个|do not remember|don't remember|forget this)/iu;
const QUESTION_START = /^(?:什么|为什么|怎么|如何|是否|能否|可以吗|谁|哪|几|多少|what|why|how|when|where|who|which|is|are|do|does|can|could|should)\b/iu;
const TRIVIAL_REPLY = /^(?:好的|好|行|可以|明白|了解|收到|完成|已完成|已记住|已记录|已更新|已处理|done|ok|okay|got it|understood|noted|sure)[。.!！,，\s]*$/iu;
const MAX_USER_DRAFTS = 4;
const MAX_TOTAL_DRAFTS = 8;
const MIN_ASSISTANT_REPLY_CHARS = 8;
const MIN_TOOL_OBSERVATION_CHARS = 8;

function extractMessageText(message: { readonly content?: unknown } | undefined): string {
  const content = message?.content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
      const text = (block as { text?: unknown }).text;
      if (typeof text === 'string') parts.push(text);
    }
  }
  return parts.join(' ').replace(/\s+/gu, ' ').trim();
}

function classifyKind(text: string): MemoryKind {
  if (/(偏好|喜欢|不喜欢|习惯|以后|今后|回答.*先|prefer|preference|always|style|format)/iu.test(text)) return 'preference';
  if (/(不要|禁止|必须|务必|不得|约束|never|must|constraint|do not|don't|avoid)/iu.test(text)) return 'constraint';
  if (/(决定|采用|选定|定为|decided|decision|we will use|adopt)/iu.test(text)) return 'decision';
  return 'fact';
}

function scopeTypeFor(_kind: MemoryKind, input: MemoryExtractionInput): MemoryScopeType {
  // Automatic capture stays temporary: session scope is visible for the rest of the session (so the
  // next direct turn can recall it) but is never auto-promoted to a project/user commitment.
  void input;
  return 'session';
}

function looksLikeDurableAssistantReply(text: string): boolean {
  if (text.length < MIN_ASSISTANT_REPLY_CHARS) return false;
  if (TRIVIAL_REPLY.test(text)) return false;
  if (/[?？]\s*$/u.test(text)) return false;
  return true;
}

function looksLikeDurableToolObservation(text: string): boolean {
  if (text.length < MIN_TOOL_OBSERVATION_CHARS) return false;
  if (TRIVIAL_REPLY.test(text)) return false;
  return true;
}

function draftFromObservation(
  observation: MemoryExtractionObservation,
  kind: MemoryKind,
  input: MemoryExtractionInput,
): MemoryCandidateDraft {
  return {
    kind,
    content: boundedText(observation.text, input.maxExcerptChars),
    scopeType: scopeTypeFor(kind, input),
    seq: observation.seq,
    messageId: observation.messageId,
    eventTime: observation.time,
    sourceTrust: observation.sourceTrust,
    sourceKind: observation.sourceKind,
  };
}

export class TracerDeterministicExtractor implements MemoryExtractor {
  async extract(input: MemoryExtractionInput): Promise<readonly MemoryCandidateDraft[]> {
    const drafts: MemoryCandidateDraft[] = [];
    for (const message of input.userMessages) {
      if (drafts.length >= MAX_USER_DRAFTS) break;
      let text = message.text.replace(/\s+/gu, ' ').trim();
      if (text.length < 4) continue;
      if (containsSecretLikeText(text)) continue;
      if (OPT_OUT.test(text)) continue;
      if (/[?？]\s*$/u.test(text)) continue;
      if (QUESTION_START.test(text)) continue;
      const stripped = text.replace(REMEMBER_PREFIX, '').trim();
      if (stripped.length < 4) continue;
      if (containsSecretLikeText(stripped)) continue;
      text = stripped;
      const content = boundedText(text, input.maxExcerptChars);
      if (content.length === 0) continue;
      const kind = classifyKind(content);
      drafts.push({
        kind,
        content,
        scopeType: scopeTypeFor(kind, input),
        seq: message.seq,
        messageId: message.messageId,
        eventTime: message.time,
        sourceTrust: 'user_direct',
        sourceKind: 'user_statement',
      });
    }

    const assistant = input.assistantReply;
    if (assistant !== undefined && drafts.length < MAX_TOTAL_DRAFTS) {
      const text = assistant.text.replace(/\s+/gu, ' ').trim();
      if (looksLikeDurableAssistantReply(text) && !containsSecretLikeText(text)) {
        drafts.push(draftFromObservation(assistant, classifyKind(text), input));
      }
    }

    for (const observation of input.toolObservations ?? []) {
      if (drafts.length >= MAX_TOTAL_DRAFTS) break;
      const text = observation.text.replace(/\s+/gu, ' ').trim();
      if (!looksLikeDurableToolObservation(text) || containsSecretLikeText(text)) continue;
      drafts.push(draftFromObservation(observation, 'fact', input));
    }
    return drafts;
  }
}

export { MEMORY_NOTICE };
