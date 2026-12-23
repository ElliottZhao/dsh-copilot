/** Host-independent stable domain error codes and error envelope. */
import type { JsonValue } from './json.ts';

export const CORE_DOMAIN_ERROR_CODES = [
  'INVALID_INPUT',
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'INVALID_TRANSITION',
  'UNAVAILABLE',
  'CANCELLED',
  'DEADLINE_EXCEEDED',
  'BUSY',
  'BUDGET_EXCEEDED',
  'CONFIRMATION_REQUIRED',
  'PERSISTENCE_UNAVAILABLE',
  'PERSISTENCE_WRITE_FAILED',
  'MIGRATION_FAILED',
  'HOST_PORT_FAILED',
  'WORKER_CRASHED',
  'PROTOCOL_MISMATCH',
  'UNSUPPORTED',
  'INTERNAL',
] as const;

/** Domain-specific codes retained so adapters can keep the existing MemoryError/MemoryError code contract. */
export const MEMORY_DOMAIN_ERROR_CODES = [
  'MEMORY_INVALID_INPUT',
  'MEMORY_CONTEXT_UNAVAILABLE',
  'MEMORY_NOT_FOUND',
  'MEMORY_LEDGER_UNAVAILABLE',
  'MEMORY_LEDGER_WRITE_FAILED',
  'MEMORY_MIGRATION_FAILED',
  'MEMORY_INVALID_TRANSITION',
  'MEMORY_SCOPE_INVALID',
  'MEMORY_SCOPE_UNAVAILABLE',
  'MEMORY_SCOPE_CONFLICT',
  'MEMORY_SKILL_INVALID',
  'MEMORY_SKILL_IO_FAILED',
  'MEMORY_PROMOTION_REQUIRES_CONFIRMATION',
  'MEMORY_POLICY_ENGINE_ONLY',
  'MEMORY_CONTENT_BLOCKED',
] as const;

export const MEDIA_DOMAIN_ERROR_CODES = [
  'MEDIA_INVALID_INPUT',
  'MEDIA_NOT_FOUND',
  'MEDIA_SOURCE_UNAUTHORIZED',
  'MEDIA_SOURCE_UNSAFE_PATH',
  'MEDIA_SOURCE_NOT_FILE',
  'MEDIA_SOURCE_TOO_LARGE',
  'MEDIA_SOURCE_EMPTY',
  'MEDIA_UNSUPPORTED_FORMAT',
  'MEDIA_PROBE_FAILED',
  'MEDIA_ANALYSIS_FAILED',
  'MEDIA_STORE_UNAVAILABLE',
  'MEDIA_MIGRATION_FAILED',
  'MEDIA_WRITE_FAILED',
  'MEDIA_CANCELLED',
  'MEDIA_TIMEOUT',
  'MEDIA_BUDGET_EXCEEDED',
  'MEDIA_BUSY',
  'MEDIA_CONFIRMATION_REQUIRED',
  'MEDIA_INSUFFICIENT_VRAM',
  'MEDIA_INSUFFICIENT_DISK',
  'MEDIA_HASH_MISMATCH',
  'MEDIA_DOWNLOAD_FAILED',
  'MEDIA_EXTRACT_FAILED',
  'MEDIA_NOT_INSTALLED',
  'MEDIA_RUNTIME_FAILED',
  'MEDIA_SMOKE_FAILED',
  'MEDIA_CLEANUP_REFUSED',
  'MEDIA_NOT_IMPLEMENTED',
  'MEDIA_QUERY_TOO_LONG',
  'MEDIA_SEARCH_INDEX_UNAVAILABLE',
  'MEDIA_UNAVAILABLE',
  'MEDIA_INTERNAL_ERROR',
] as const;

export const DOMAIN_ERROR_CODES = [
  ...CORE_DOMAIN_ERROR_CODES,
  ...MEMORY_DOMAIN_ERROR_CODES,
  ...MEDIA_DOMAIN_ERROR_CODES,
] as const;
export type DomainErrorCode = (typeof DOMAIN_ERROR_CODES)[number];

export const RETRYABLE_DOMAIN_ERROR_CODES = [
  'UNAVAILABLE',
  'DEADLINE_EXCEEDED',
  'BUSY',
  'PERSISTENCE_UNAVAILABLE',
  'HOST_PORT_FAILED',
  'MEMORY_LEDGER_UNAVAILABLE',
  'MEDIA_TIMEOUT',
  'MEDIA_BUSY',
  'MEDIA_STORE_UNAVAILABLE',
  'MEDIA_DOWNLOAD_FAILED',
] as const;
export type RetryableDomainErrorCode = (typeof RETRYABLE_DOMAIN_ERROR_CODES)[number];

export function isDomainErrorCode(value: unknown): value is DomainErrorCode {
  return typeof value === 'string' && (DOMAIN_ERROR_CODES as readonly string[]).includes(value);
}

export function isRetryableByDefault(code: DomainErrorCode): boolean {
  return (RETRYABLE_DOMAIN_ERROR_CODES as readonly string[]).includes(code);
}

/** Serializable error envelope shared with Rust. Messages are bounded and content-free. */
export interface DomainErrorInfo {
  readonly code: DomainErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly details?: Readonly<Record<string, JsonValue>>;
}

/** Host-independent domain error. Host adapters map it to MemoryError/MediaError at the UI boundary. */
export class DomainError extends Error {
  readonly code: DomainErrorCode;
  readonly retryable: boolean;
  readonly details?: Readonly<Record<string, JsonValue>>;

  constructor(
    code: DomainErrorCode,
    message: string,
    options?: { readonly retryable?: boolean; readonly details?: Readonly<Record<string, JsonValue>>; readonly cause?: unknown },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'DomainError';
    this.code = code;
    this.retryable = options?.retryable ?? isRetryableByDefault(code);
    if (options?.details !== undefined) this.details = options.details;
  }

  toInfo(): DomainErrorInfo {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.details === undefined ? {} : { details: this.details }),
    };
  }
}
