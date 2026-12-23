/** Shared translation of worker DomainErrors and deadline math for the two media worker adapters. */
import { DomainError } from 'dsh-copilot-contracts';

export const DEFAULT_DEADLINE_GRACE_MS = 250;

const CORE_CODE_TO_MEDIA: Readonly<Record<string, string>> = {
  CANCELLED: 'MEDIA_CANCELLED',
  DEADLINE_EXCEEDED: 'MEDIA_TIMEOUT',
  UNAVAILABLE: 'MEDIA_UNAVAILABLE',
  NOT_FOUND: 'MEDIA_NOT_FOUND',
  INVALID_INPUT: 'MEDIA_INVALID_INPUT',
  UNSUPPORTED: 'MEDIA_UNAVAILABLE',
};
const MAPPED_MESSAGES: Readonly<Record<string, string>> = {
  MEDIA_CANCELLED: 'media operation was cancelled',
  MEDIA_TIMEOUT: 'media operation exceeded its deadline',
  MEDIA_UNAVAILABLE: 'media worker is unavailable',
  MEDIA_NOT_FOUND: 'media resource was not found',
  MEDIA_INVALID_INPUT: 'media request input is invalid',
};

export function remapWorkerFailure(error: unknown): DomainError {
  if (error instanceof DomainError) {
    const mapped = CORE_CODE_TO_MEDIA[error.code];
    if (mapped === undefined) return error;
    const code = mapped as typeof error.code;
    return new DomainError(code, MAPPED_MESSAGES[code] ?? 'media operation failed', { retryable: error.retryable, cause: error });
  }
  return new DomainError('MEDIA_INTERNAL_ERROR', 'media worker request failed', { retryable: false, cause: error });
}

export function remainingDeadlineMs(deadline: string | undefined): number | undefined {
  if (deadline === undefined) return undefined;
  const at = Date.parse(deadline);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}
