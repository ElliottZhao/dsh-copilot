/** Conservative credential/token shape detection shared by write guards and external-inference gates. */
export const SECRET_LIKE_PATTERNS: readonly RegExp[] = Object.freeze([
  /\bsk-[A-Za-z0-9_-]{12,}/u,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/u,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}/iu,
  /(?:\b(?:api[_-]?key|secret|token|password|passwd)\b\s*[:=]\s*)\S{6,}/iu,
]);

/** True when text matches a credential/token shape that must never be stored or sent externally. */
export function containsSecretLikeText(text: string): boolean {
  return SECRET_LIKE_PATTERNS.some((pattern) => pattern.test(text));
}
