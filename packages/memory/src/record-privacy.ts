/** Deterministic content privacy scan/redaction shared by MemoryRecord admission. */
import { SECRET_LIKE_PATTERNS } from './secrets.ts';

export const SECRET_REDACTION_TOKEN = '[REDACTED_SECRET]';
export const PII_REDACTION_TOKEN = '[REDACTED_PII]';

const PII_PATTERNS: readonly RegExp[] = [
  /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu,
  /(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/gu,
  /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/gu,
];

export interface PrivacyScanResult<T = unknown> {
  readonly value: T;
  readonly secretCount: number;
  readonly piiCount: number;
  readonly fieldPaths: readonly string[];
  readonly matchCount: number;
}

function globalPattern(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g');
}

/**
 * Opaque identifiers such as host.newId('ev')'s `ev_<crypto.randomUUID()>` are hex tokens. A UUID's
 * final 12-hex-char group can hold eleven digits shaped like a mainland mobile number (for example
 * `...-13800138000a`), which is an identifier collision, never user-entered PII. PII patterns are
 * therefore not applied inside a whole UUID token. A real phone number written next to, or anywhere
 * outside, a UUID is still matched and redacted/blocked as before.
 */
const UUID_TOKEN_PATTERN = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/giu;

function uuidTokenSpans(text: string): readonly { readonly start: number; readonly end: number }[] {
  return [...text.matchAll(UUID_TOKEN_PATTERN)].map((match) => ({ start: match.index, end: match.index + match[0].length }));
}

function countAndRedact(
  text: string, patterns: readonly RegExp[], token: string, skipUuidTokens = false,
): { value: string; count: number } {
  let value = text;
  let count = 0;
  for (const pattern of patterns) {
    const global = globalPattern(pattern);
    const spans = skipUuidTokens ? uuidTokenSpans(value) : [];
    let out = '';
    let cursor = 0;
    let matches = 0;
    for (const match of value.matchAll(global)) {
      const start = match.index;
      const end = start + match[0].length;
      if (spans.some((span) => start >= span.start && end <= span.end)) continue;
      out += value.slice(cursor, start) + token;
      cursor = end;
      matches += 1;
    }
    if (matches === 0) continue;
    value = out + value.slice(cursor);
    count += matches;
  }
  return { value, count };
}

export function scanAndRedactMemoryContent<T>(input: T): PrivacyScanResult<T> {
  let secretCount = 0;
  let piiCount = 0;
  const fieldPaths = new Set<string>();
  const visit = (value: unknown, path: string): unknown => {
    if (typeof value === 'string') {
      const secret = countAndRedact(value, SECRET_LIKE_PATTERNS, SECRET_REDACTION_TOKEN);
      const pii = countAndRedact(secret.value, PII_PATTERNS, PII_REDACTION_TOKEN, true);
      if (secret.count > 0 || pii.count > 0) fieldPaths.add(path);
      secretCount += secret.count;
      piiCount += pii.count;
      return pii.value;
    }
    if (Array.isArray(value)) return value.map((entry, index) => visit(entry, path + '[' + index + ']'));
    if (value !== null && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        out[key] = visit(entry, path + '.' + key);
      }
      return out;
    }
    return value;
  };
  const redacted = visit(input, '$') as T;
  const matchCount = secretCount + piiCount;
  return { value: redacted, secretCount, piiCount, fieldPaths: [...fieldPaths].sort(), matchCount };
}

/** Re-scan a value after redaction; used only for defensive verification. */
export function containsUnredactedPrivacyValue(value: unknown): boolean {
  if (typeof value === 'string') {
    if (value.includes(SECRET_REDACTION_TOKEN) || value.includes(PII_REDACTION_TOKEN)) return false;
    return SECRET_LIKE_PATTERNS.some((pattern) => pattern.test(value))
      || countAndRedact(value, PII_PATTERNS, PII_REDACTION_TOKEN, true).count > 0;
  }
  if (Array.isArray(value)) return value.some(containsUnredactedPrivacyValue);
  if (value !== null && typeof value === 'object') return Object.values(value as Record<string, unknown>).some(containsUnredactedPrivacyValue);
  return false;
}

