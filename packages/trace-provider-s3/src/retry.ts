/**
 * Bounded exponential backoff with jitter for transient provider failures.
 *
 * The policy is deliberately small: at most {@link DEFAULT_MAX_ATTEMPTS} attempts, a
 * capped delay, and jitter of 50-100% of the exponential step so concurrent CLI runs do
 * not retry in lockstep. The classifier decides what is transient; authentication,
 * validation and not-found errors are never retried, and no attempt loop is unbounded.
 */

import { PROVIDER_ERROR_CODES, TraceProviderError } from './errors.js';

export interface RetryOptions {
  /** Total attempts including the first, clamped to 1..20. Default 4. */
  readonly maxAttempts?: number;
  /** First backoff step in milliseconds. Default 200. */
  readonly baseDelayMs?: number;
  /** Cap on a single backoff step in milliseconds. Default 5000. */
  readonly maxDelayMs?: number;
  /** Test seam: wait without real timers. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Test seam for deterministic jitter; returns a number in [0, 1]. */
  readonly random?: () => number;
}

export interface RetryPolicy {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly random: () => number;
}

export interface ClassifiedFailure {
  readonly errorClass: string;
  readonly status?: number;
  readonly retryable: boolean;
  readonly notFound: boolean;
}

export type FailureClassifier = (error: unknown) => ClassifiedFailure;

export const DEFAULT_MAX_ATTEMPTS = 4;
export const DEFAULT_BASE_DELAY_MS = 200;
export const DEFAULT_MAX_DELAY_MS = 5000;

function clampInteger(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function clampNumber(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function retryPolicy(options: RetryOptions = {}): RetryPolicy {
  const maxAttempts = clampInteger(options.maxAttempts, 1, 20, DEFAULT_MAX_ATTEMPTS);
  const baseDelayMs = clampNumber(options.baseDelayMs, 0, 60_000, DEFAULT_BASE_DELAY_MS);
  const maxDelayMs = Math.max(
    baseDelayMs,
    clampNumber(options.maxDelayMs, 0, 600_000, DEFAULT_MAX_DELAY_MS),
  );
  return {
    maxAttempts,
    baseDelayMs,
    maxDelayMs,
    sleep: options.sleep ?? defaultSleep,
    random: options.random ?? Math.random,
  };
}

export async function withRetry<T>(
  provider: string,
  operation: string,
  policy: RetryPolicy,
  attempt: () => Promise<T>,
  classify: FailureClassifier,
): Promise<T> {
  let last: ClassifiedFailure = { errorClass: 'Error', retryable: false, notFound: false };
  for (let number = 1; number <= policy.maxAttempts; number += 1) {
    try {
      return await attempt();
    } catch (error) {
      // Errors this package constructed are already safe and correctly classified.
      if (error instanceof TraceProviderError) throw error;
      last = classify(error);
      if (!last.retryable || number >= policy.maxAttempts) {
        throw new TraceProviderError(provider, operation, {
          code: last.notFound ? PROVIDER_ERROR_CODES.notFound : PROVIDER_ERROR_CODES.requestFailed,
          errorClass: last.errorClass,
          ...(last.status === undefined ? {} : { status: last.status }),
          retryable: last.retryable,
        });
      }
      const exponential = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (number - 1));
      const jitter = 0.5 + 0.5 * clampUnit(policy.random());
      const delay = Math.max(0, Math.floor(exponential * jitter));
      if (delay > 0) await policy.sleep(delay);
    }
  }
  throw new TraceProviderError(provider, operation, {
    code: PROVIDER_ERROR_CODES.requestFailed,
    errorClass: last.errorClass,
    ...(last.status === undefined ? {} : { status: last.status }),
  });
}
