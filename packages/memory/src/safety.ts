/** Shared bounded-text and hashing helpers for memory writes. Secret detection lives in secrets.ts. */
import { createHash } from 'node:crypto';

export { containsSecretLikeText } from './secrets.ts';

export function boundedText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/gu, ' ').trim();
  return normalized.length <= maxChars ? normalized : `${normalized.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
