/** Content-free diagnostics helpers: only stable code-like strings escape to status, logs and errors. */
const SAFE_DIAGNOSTIC_CODE = /^[A-Za-z][A-Za-z0-9_.:-]{0,95}$/;

export function safeErrorCode(error: unknown, fallback = 'internal-error'): string {
  if (error !== null && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && SAFE_DIAGNOSTIC_CODE.test(code)) return code;
  }
  return fallback;
}

export function safeErrorDiagnostic(error: unknown, fallback: string): string {
  const code = safeErrorCode(error, 'unknown-error');
  return code === 'unknown-error' ? fallback : `${fallback} (${code})`;
}
