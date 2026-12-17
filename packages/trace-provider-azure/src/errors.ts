/**
 * Safe errors for the optional trace archive providers.
 *
 * A provider error message carries only the provider, the operation, a sanitised error
 * class token and (when one exists) an HTTP status. It never includes the SDK's own
 * message, response body, headers or request configuration: those can contain credential
 * values or payload bytes, and an operator reading a failure needs the class and status
 * to know whether to retry, fix permissions or fix the URI.
 */

export const PROVIDER_ERROR_CODES = {
  sdkMissing: 'AID_TRACE_PROVIDER_SDK_MISSING',
  uriInvalid: 'AID_TRACE_PROVIDER_URI_INVALID',
  notFound: 'AID_TRACE_PROVIDER_NOT_FOUND',
  requestFailed: 'AID_TRACE_PROVIDER_REQUEST_FAILED',
  invalidResponse: 'AID_TRACE_PROVIDER_INVALID_RESPONSE',
  invalidRequest: 'AID_TRACE_PROVIDER_INVALID_REQUEST',
} as const;

export type ProviderErrorCode = (typeof PROVIDER_ERROR_CODES)[keyof typeof PROVIDER_ERROR_CODES];

export interface ProviderErrorInit {
  readonly code: ProviderErrorCode;
  readonly errorClass: string;
  readonly status?: number;
  readonly retryable?: boolean;
}

/** A token safe to place in a message: no whitespace, punctuation beyond `. _ -`, or length attacks. */
export function safeToken(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(value)
    ? value
    : undefined;
}

export function numericStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class TraceProviderError extends Error {
  readonly provider: string;
  readonly operation: string;
  readonly code: ProviderErrorCode;
  readonly errorClass: string;
  readonly status: number | undefined;
  readonly retryable: boolean;

  constructor(provider: string, operation: string, init: ProviderErrorInit) {
    const errorClass = safeToken(init.errorClass) ?? 'Error';
    const status = numericStatus(init.status);
    const detail = status === undefined ? errorClass : `${errorClass}, status ${status}`;
    super(`${provider} ${operation} failed (${detail})`);
    this.name = 'TraceProviderError';
    this.provider = provider;
    this.operation = operation;
    this.code = init.code;
    this.errorClass = errorClass;
    this.status = status;
    this.retryable = init.retryable ?? false;
  }
}
