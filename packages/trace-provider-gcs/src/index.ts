/**
 * Optional Google Cloud Storage provider for `aid trace pull` (RFC 0014 Phase 3).
 *
 * The base `aid` install ships no cloud SDK. This package imports
 * `@google-cloud/storage` lazily only when a source is created without an injected test
 * SDK/storage, and the SDK is an optional peer dependency. Authentication and emulator
 * routing are left to the official client: Application Default Credentials, service
 * account configuration and `STORAGE_EMULATOR_HOST` are read by the SDK itself; no
 * credential is read, logged or put in a URI.
 *
 * The provider's contract is deliberately narrow:
 *
 * - `listManifests()` lists only objects ending in `.manifest.json` under the archive
 *   prefix, walking every page, sorted and de-duplicated. It never fetches an object.
 * - `getObject(relativePath)` fetches one manifest or segment under the prefix; the key is
 *   validated so a caller cannot escape the configured prefix.
 * - listing and fetches retry transient failures with bounded exponential backoff and
 *   jitter. Authentication, validation and not-found errors are not retried. SDK-internal
 *   retries are disabled where the client API allows it so this policy stays bounded.
 * - errors carry only the provider, operation, sanitised class and HTTP status — never an
 *   SDK message, response body, header or credential value.
 *
 * Tests create a source with `{ sdk }` and/or `{ storage }` to run against a fake or
 * emulated object store without installing the SDK.
 */

import {
  isRecord,
  numericStatus,
  PROVIDER_ERROR_CODES,
  safeToken,
  TraceProviderError,
} from './errors.js';
import type { ClassifiedFailure, RetryOptions } from './retry.js';
import { retryPolicy, withRetry } from './retry.js';
import type { GcsLocation } from './uri.js';
import { parseGcsUri } from './uri.js';

export type { ProviderErrorCode, ProviderErrorInit } from './errors.js';
export { PROVIDER_ERROR_CODES, TraceProviderError } from './errors.js';
export type { ClassifiedFailure, RetryOptions } from './retry.js';
export type { GcsLocation } from './uri.js';
export { parseGcsUri } from './uri.js';

/** The structural slice of a `@google-cloud/storage` File this provider uses. */
export interface GcsFileLike {
  readonly name?: string;
  download(options?: Record<string, unknown>): Promise<readonly unknown[]>;
}

/** The structural slice of a `@google-cloud/storage` Bucket this provider uses. */
export interface GcsBucketLike {
  getFiles(query: Record<string, unknown>): Promise<readonly unknown[]>;
  file(name: string): GcsFileLike;
}

/** The structural slice of a `@google-cloud/storage` Storage client this provider uses. */
export interface GcsStorageLike {
  bucket(name: string): GcsBucketLike;
}

/** The structural slice of the `@google-cloud/storage` module this provider uses. */
export interface GcsSdkLike {
  readonly Storage: new (options?: Record<string, unknown>) => GcsStorageLike;
}

export interface GcsSourceOptions extends RetryOptions {
  /** Test seam: fake SDK module; when present no dynamic import occurs. */
  readonly sdk?: GcsSdkLike;
  /** Test seam: fake Storage client; defaults to `new sdk.Storage()`. */
  readonly storage?: GcsStorageLike;
  /** Page size for getFiles; clamped to 1..1000. Default 1000. */
  readonly pageSize?: number;
}

export interface TraceArchiveSource {
  readonly uri: string;
  listManifests(): Promise<string[]>;
  getObject(relativePath: string): Promise<Uint8Array>;
}

const PROVIDER = 'gcs';
const SDK_NAME = '@google-cloud/storage';
const DEFAULT_PAGE_SIZE = 1000;

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const NON_RETRYABLE_STATUS = new Set([400, 401, 403, 404, 405, 409, 412, 413, 415, 422]);
const NOT_FOUND_CODES = new Set(['notFound', 'NOT_FOUND', 'ENOENT', 'NoSuchKey']);
const RETRYABLE_CODES = new Set([
  'rateLimitExceeded',
  'backendError',
  'internalError',
  'timeout',
  'unavailable',
  'RESOURCE_EXHAUSTED',
  'DEADLINE_EXCEEDED',
  'INTERNAL',
  'UNAVAILABLE',
  'ABORTED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'EPIPE',
  'NetworkingError',
]);
const NON_RETRYABLE_CODES = new Set([
  'authError',
  'forbidden',
  'invalid',
  'validationFailed',
  'conditionNotMet',
  'PERMISSION_DENIED',
  'UNAUTHENTICATED',
  'INVALID_ARGUMENT',
  'NOT_FOUND',
  'ALREADY_EXISTS',
  'FAILED_PRECONDITION',
]);

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isSafeRelative(value: string): boolean {
  if (value === '' || value.startsWith('/') || value.includes('\\')) return false;
  if (hasControlCharacter(value)) return false;
  return value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function fullKey(prefix: string, relativePath: string): string {
  return prefix === '' ? relativePath : `${prefix}/${relativePath}`;
}

function invalidRequest(): TraceProviderError {
  return new TraceProviderError(PROVIDER, 'request', {
    code: PROVIDER_ERROR_CODES.invalidRequest,
    errorClass: 'invalid-object-key',
    retryable: false,
  });
}

function invalidResponse(operation: string): TraceProviderError {
  return new TraceProviderError(PROVIDER, operation, {
    code: PROVIDER_ERROR_CODES.invalidResponse,
    errorClass: 'invalid-response',
    retryable: false,
  });
}

function classifyFailure(error: unknown): ClassifiedFailure {
  if (error instanceof TraceProviderError) {
    return {
      errorClass: error.errorClass,
      ...(error.status === undefined ? {} : { status: error.status }),
      retryable: false,
      notFound: error.code === PROVIDER_ERROR_CODES.notFound,
    };
  }
  const record = isRecord(error) ? error : {};
  const status =
    numericStatus(record.code) ?? numericStatus(record.statusCode) ?? numericStatus(record.status);
  const codeToken = safeToken(record.code);
  const name = safeToken(record.name) ?? codeToken ?? 'Error';
  const errors = Array.isArray(record.errors) ? record.errors : [];
  const first = isRecord(errors[0]) ? errors[0] : {};
  const reason = safeToken(first.reason);
  const notFound =
    status === 404 ||
    (codeToken !== undefined && NOT_FOUND_CODES.has(codeToken)) ||
    (reason !== undefined && NOT_FOUND_CODES.has(reason));
  let retryable = false;
  if (!notFound) {
    if (status !== undefined) {
      retryable = !NON_RETRYABLE_STATUS.has(status) && RETRYABLE_STATUS.has(status);
    } else if (reason !== undefined) {
      retryable = RETRYABLE_CODES.has(reason) && !NON_RETRYABLE_CODES.has(reason);
    } else if (codeToken !== undefined) {
      retryable = RETRYABLE_CODES.has(codeToken) && !NON_RETRYABLE_CODES.has(codeToken);
    }
  }
  return {
    errorClass: reason ?? codeToken ?? name,
    ...(status === undefined ? {} : { status }),
    retryable,
    notFound,
  };
}

function exportOf(module: unknown, name: string): unknown {
  if (isRecord(module) && module[name] !== undefined) return module[name];
  const fallback = isRecord(module) ? module.default : undefined;
  return isRecord(fallback) ? fallback[name] : undefined;
}

async function loadSdk(): Promise<GcsSdkLike> {
  const specifier: string = SDK_NAME;
  let loaded: unknown;
  try {
    loaded = await import(specifier);
  } catch {
    throw new TraceProviderError(PROVIDER, 'load', {
      code: PROVIDER_ERROR_CODES.sdkMissing,
      errorClass: 'sdk-missing',
      retryable: false,
    });
  }
  const Storage = exportOf(loaded, 'Storage');
  if (typeof Storage !== 'function') {
    throw new TraceProviderError(PROVIDER, 'load', {
      code: PROVIDER_ERROR_CODES.sdkMissing,
      errorClass: 'sdk-invalid',
      retryable: false,
    });
  }
  return { Storage: Storage as GcsSdkLike['Storage'] };
}

class GcsArchiveSource implements TraceArchiveSource {
  readonly uri: string;
  private readonly location: GcsLocation;
  private readonly storage: GcsStorageLike;
  private readonly policy: ReturnType<typeof retryPolicy>;
  private readonly pageSize: number;

  constructor(
    uri: string,
    location: GcsLocation,
    storage: GcsStorageLike,
    policy: ReturnType<typeof retryPolicy>,
    pageSize: number,
  ) {
    this.uri = uri;
    this.location = location;
    this.storage = storage;
    this.policy = policy;
    this.pageSize = pageSize;
  }

  async listManifests(): Promise<string[]> {
    const listPrefix = this.location.prefix === '' ? '' : `${this.location.prefix}/`;
    const found = new Set<string>();
    const seenTokens = new Set<string>();
    let pageToken: string | undefined;
    for (;;) {
      const query: Record<string, unknown> = {
        prefix: listPrefix,
        autoPaginate: false,
        maxResults: this.pageSize,
      };
      if (pageToken !== undefined) query.pageToken = pageToken;
      const result = await withRetry(
        PROVIDER,
        'list',
        this.policy,
        async () => this.storage.bucket(this.location.bucket).getFiles({ ...query }),
        classifyFailure,
      );
      if (!Array.isArray(result)) throw invalidResponse('list');
      const files = result[0];
      if (!Array.isArray(files)) throw invalidResponse('list');
      for (const file of files) {
        if (!isRecord(file) || typeof file.name !== 'string') continue;
        const key = file.name;
        if (listPrefix !== '' && !key.startsWith(listPrefix)) continue;
        if (!key.endsWith('.manifest.json')) continue;
        const relative = key.slice(listPrefix.length);
        if (!isSafeRelative(relative)) continue;
        found.add(relative);
      }
      const nextQuery = result[1];
      const nextToken =
        isRecord(nextQuery) && typeof nextQuery.pageToken === 'string' && nextQuery.pageToken !== ''
          ? nextQuery.pageToken
          : undefined;
      if (nextToken === undefined) break;
      if (seenTokens.has(nextToken)) throw invalidResponse('list');
      seenTokens.add(nextToken);
      pageToken = nextToken;
    }
    return [...found].sort();
  }

  async getObject(relativePath: string): Promise<Uint8Array> {
    if (!isSafeRelative(relativePath)) throw invalidRequest();
    const key = fullKey(this.location.prefix, relativePath);
    const file = this.storage.bucket(this.location.bucket).file(key);
    const result = await withRetry(
      PROVIDER,
      'get',
      this.policy,
      async () => file.download({ autoRetry: false }),
      classifyFailure,
    );
    if (!Array.isArray(result) || !(result[0] instanceof Uint8Array)) {
      throw invalidResponse('get');
    }
    return result[0];
  }
}

/** Create a read-only source for one `gs://<bucket>/<prefix>` archive. */
export async function createSource(
  uri: string,
  options: GcsSourceOptions = {},
): Promise<TraceArchiveSource> {
  const location = parseGcsUri(uri);
  const policy = retryPolicy(options);
  const pageSize = Math.min(
    DEFAULT_PAGE_SIZE,
    Math.max(1, Math.trunc(options.pageSize ?? DEFAULT_PAGE_SIZE) || DEFAULT_PAGE_SIZE),
  );
  let storage = options.storage;
  if (storage === undefined) {
    try {
      const sdk = options.sdk ?? (await loadSdk());
      storage = new sdk.Storage();
    } catch (error) {
      if (error instanceof TraceProviderError) throw error;
      const failure = classifyFailure(error);
      throw new TraceProviderError(PROVIDER, 'configure', {
        code: PROVIDER_ERROR_CODES.requestFailed,
        errorClass: failure.errorClass,
        ...(failure.status === undefined ? {} : { status: failure.status }),
        retryable: false,
      });
    }
  }
  return new GcsArchiveSource(uri, location, storage, policy, pageSize);
}
