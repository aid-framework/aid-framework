/**
 * Optional S3 provider for `aid trace pull` (RFC 0014 Phase 3).
 *
 * The base `aid` install ships no cloud SDK. This package imports `@aws-sdk/client-s3`
 * lazily only when a source is created without an injected test SDK/client, and the SDK
 * is an optional peer dependency. Authentication, region, retries configured in the
 * environment, and S3-compatible endpoints (`AWS_ENDPOINT_URL`, standard profile/role
 * chain) are left to the official SDK; no credential is read, logged or put in a URI.
 *
 * The provider's contract is deliberately narrow:
 *
 * - `listManifests()` lists only keys ending in `.manifest.json` under the archive prefix,
 *   across all pages, sorted and de-duplicated. It never fetches an object.
 * - `getObject(relativePath)` fetches one manifest or segment under the prefix; the key is
 *   validated so a caller cannot escape the configured prefix.
 * - listing and fetches retry transient failures with bounded exponential backoff and
 *   jitter. Authentication, validation and not-found errors are not retried.
 * - errors carry only the provider, operation, sanitised class and HTTP status — never an
 *   SDK message, response body, header or credential value.
 *
 * Tests create a source with `{ sdk, client }` (or `{ sdk }`) to run against a fake or
 * emulated object store without installing the SDK.
 */

import {
  isRecord,
  numericStatus,
  PROVIDER_ERROR_CODES,
  safeToken,
  TraceProviderError,
} from './errors.js';
import type { ClassifiedFailure, FailureClassifier, RetryOptions } from './retry.js';
import { retryPolicy, withRetry } from './retry.js';
import type { S3Location } from './uri.js';
import { parseS3Uri } from './uri.js';

export type { ProviderErrorCode, ProviderErrorInit } from './errors.js';
export { PROVIDER_ERROR_CODES, TraceProviderError } from './errors.js';
export type { ClassifiedFailure, FailureClassifier, RetryOptions } from './retry.js';
export type { S3Location } from './uri.js';
export { parseS3Uri } from './uri.js';

/** The structural slice of the AWS SDK client this provider uses. */
export interface S3ClientLike {
  send(command: unknown): Promise<unknown>;
}

/** The structural slice of the AWS SDK module this provider uses. */
export interface S3SdkLike {
  readonly S3Client: new (config?: Record<string, unknown>) => S3ClientLike;
  readonly ListObjectsV2Command: new (input: Record<string, unknown>) => unknown;
  readonly GetObjectCommand: new (input: Record<string, unknown>) => unknown;
}

export interface S3SourceOptions extends RetryOptions {
  /** Test seam: fake SDK module; when present no dynamic import occurs. */
  readonly sdk?: S3SdkLike;
  /** Test seam: fake client; defaults to `new sdk.S3Client({})`. */
  readonly client?: S3ClientLike;
  /** Page size for ListObjectsV2; clamped to 1..1000. Default 1000. */
  readonly pageSize?: number;
}

export interface TraceArchiveSource {
  readonly uri: string;
  listManifests(): Promise<string[]>;
  getObject(relativePath: string): Promise<Uint8Array>;
}

const PROVIDER = 's3';
const SDK_NAME = '@aws-sdk/client-s3';
const DEFAULT_PAGE_SIZE = 1000;

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const NON_RETRYABLE_STATUS = new Set([400, 401, 403, 404, 405, 409, 412, 413, 415, 422]);
const NOT_FOUND_CODES = new Set(['NoSuchKey', 'NoSuchBucket', 'NotFound', 'ResourceNotFound']);
const RETRYABLE_CODES = new Set([
  'RequestTimeout',
  'RequestTimeoutException',
  'TimeoutError',
  'ThrottlingException',
  'Throttling',
  'SlowDown',
  'RequestTimeTooSkewed',
  'ServiceUnavailable',
  'InternalError',
  'NetworkingError',
  'TooManyRequestsException',
  'PriorRequestNotComplete',
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'EPIPE',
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
  const metadata = isRecord(record.$metadata) ? record.$metadata : {};
  const status =
    numericStatus(record.statusCode) ??
    numericStatus(record.status) ??
    numericStatus(metadata.httpStatusCode);
  const code = safeToken(record.code) ?? safeToken(record.name);
  const name = safeToken(record.name) ?? code ?? 'Error';
  const retryableFlag = record.$retryable === true || isRecord(record.$retryable);
  const notFound = status === 404 || (code !== undefined && NOT_FOUND_CODES.has(code));
  let retryable = false;
  if (!notFound) {
    if (status !== undefined && NON_RETRYABLE_STATUS.has(status)) retryable = false;
    else if (status !== undefined && RETRYABLE_STATUS.has(status)) retryable = true;
    else if (retryableFlag) retryable = true;
    else if (code !== undefined) retryable = RETRYABLE_CODES.has(code);
  }
  return {
    errorClass: code ?? name,
    ...(status === undefined ? {} : { status }),
    retryable,
    notFound,
  };
}

const classify: FailureClassifier = classifyFailure;

function exportOf(module: unknown, name: string): unknown {
  if (isRecord(module) && module[name] !== undefined) return module[name];
  const fallback = isRecord(module) ? module.default : undefined;
  return isRecord(fallback) ? fallback[name] : undefined;
}

async function loadSdk(): Promise<S3SdkLike> {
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
  const S3Client = exportOf(loaded, 'S3Client');
  const ListObjectsV2Command = exportOf(loaded, 'ListObjectsV2Command');
  const GetObjectCommand = exportOf(loaded, 'GetObjectCommand');
  if (
    typeof S3Client !== 'function' ||
    typeof ListObjectsV2Command !== 'function' ||
    typeof GetObjectCommand !== 'function'
  ) {
    throw new TraceProviderError(PROVIDER, 'load', {
      code: PROVIDER_ERROR_CODES.sdkMissing,
      errorClass: 'sdk-invalid',
      retryable: false,
    });
  }
  return {
    S3Client: S3Client as S3SdkLike['S3Client'],
    ListObjectsV2Command: ListObjectsV2Command as S3SdkLike['ListObjectsV2Command'],
    GetObjectCommand: GetObjectCommand as S3SdkLike['GetObjectCommand'],
  };
}

async function bodyBytes(response: unknown): Promise<Uint8Array> {
  const body = isRecord(response) ? response.Body : undefined;
  if (body instanceof Uint8Array) return body;
  if (isRecord(body) && typeof body.transformToByteArray === 'function') {
    try {
      const bytes = await (body.transformToByteArray as () => Promise<unknown>)();
      if (bytes instanceof Uint8Array) return bytes;
    } catch {
      // Fall through to the safe invalid-response error; the SDK message may carry headers.
    }
  }
  throw invalidResponse('get');
}

class S3ArchiveSource implements TraceArchiveSource {
  readonly uri: string;
  private readonly location: S3Location;
  private readonly sdk: S3SdkLike;
  private readonly client: S3ClientLike;
  private readonly policy: ReturnType<typeof retryPolicy>;
  private readonly pageSize: number;

  constructor(
    uri: string,
    location: S3Location,
    sdk: S3SdkLike,
    client: S3ClientLike,
    policy: ReturnType<typeof retryPolicy>,
    pageSize: number,
  ) {
    this.uri = uri;
    this.location = location;
    this.sdk = sdk;
    this.client = client;
    this.policy = policy;
    this.pageSize = pageSize;
  }

  async listManifests(): Promise<string[]> {
    const listPrefix = this.location.prefix === '' ? '' : `${this.location.prefix}/`;
    const found = new Set<string>();
    const seenTokens = new Set<string>();
    let continuationToken: string | undefined;
    for (;;) {
      const input: Record<string, unknown> = {
        Bucket: this.location.bucket,
        Prefix: listPrefix,
        MaxKeys: this.pageSize,
      };
      if (continuationToken !== undefined) input.ContinuationToken = continuationToken;
      const response = await withRetry(
        PROVIDER,
        'list',
        this.policy,
        async () => this.client.send(new this.sdk.ListObjectsV2Command({ ...input })),
        classify,
      );
      if (!isRecord(response)) throw invalidResponse('list');
      const contents = response.Contents;
      if (contents !== undefined && !Array.isArray(contents)) throw invalidResponse('list');
      for (const item of contents ?? []) {
        if (!isRecord(item) || typeof item.Key !== 'string') continue;
        const key = item.Key;
        if (listPrefix !== '' && !key.startsWith(listPrefix)) continue;
        if (!key.endsWith('.manifest.json')) continue;
        const relative = key.slice(listPrefix.length);
        if (!isSafeRelative(relative)) continue;
        found.add(relative);
      }
      if (response.IsTruncated !== true) break;
      const next =
        typeof response.NextContinuationToken === 'string' && response.NextContinuationToken !== ''
          ? response.NextContinuationToken
          : undefined;
      if (next === undefined || seenTokens.has(next)) throw invalidResponse('list');
      seenTokens.add(next);
      continuationToken = next;
    }
    return [...found].sort();
  }

  async getObject(relativePath: string): Promise<Uint8Array> {
    if (!isSafeRelative(relativePath)) throw invalidRequest();
    const key = fullKey(this.location.prefix, relativePath);
    const input = { Bucket: this.location.bucket, Key: key };
    const response = await withRetry(
      PROVIDER,
      'get',
      this.policy,
      async () => this.client.send(new this.sdk.GetObjectCommand({ ...input })),
      classify,
    );
    return bodyBytes(response);
  }
}

/** Create a read-only source for one `s3://<bucket>/<prefix>` archive. */
export async function createSource(
  uri: string,
  options: S3SourceOptions = {},
): Promise<TraceArchiveSource> {
  const location = parseS3Uri(uri);
  const policy = retryPolicy(options);
  const pageSize = Math.min(
    DEFAULT_PAGE_SIZE,
    Math.max(1, Math.trunc(options.pageSize ?? DEFAULT_PAGE_SIZE) || DEFAULT_PAGE_SIZE),
  );
  const sdk = options.sdk ?? (await loadSdk());
  let client = options.client;
  if (client === undefined) {
    try {
      client = new sdk.S3Client({});
    } catch (error) {
      const failure = classify(error);
      throw new TraceProviderError(PROVIDER, 'configure', {
        code: PROVIDER_ERROR_CODES.requestFailed,
        errorClass: failure.errorClass,
        ...(failure.status === undefined ? {} : { status: failure.status }),
        retryable: false,
      });
    }
  }
  return new S3ArchiveSource(uri, location, sdk, client, policy, pageSize);
}
