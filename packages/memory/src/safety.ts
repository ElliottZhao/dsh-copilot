/** Shared bounded-text, hashing and secret-shaped-content guards for memory writes. */
import { createHash } from 'node:crypto';

export const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}/u,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/u,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}/iu,
  /(?:\b(?:api[_-]?key|secret|token|password|passwd)\b\s*[:=]\s*)\S{6,}/iu,
];

export function containsSecretLikeText(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

export function boundedText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/gu, ' ').trim();
  return normalized.length <= maxChars ? normalized : `${normalized.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
