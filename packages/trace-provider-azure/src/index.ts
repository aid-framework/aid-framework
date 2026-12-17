/**
 * Optional Azure Blob Storage provider for `aid trace pull` (RFC 0014 Phase 3).
 *
 * The base `aid` install ships no cloud SDK. This package imports `@azure/storage-blob`
 * and `@azure/identity` lazily only when a source is created without an injected test
 * service client/SDK, and both SDKs are optional peer dependencies. Authentication is
 * `DefaultAzureCredential` (managed identity, workload identity, Azure CLI, ...) against
 * the account URL derived from the source URI. When `AZURE_STORAGE_CONNECTION_STRING` is
 * set in the environment the service client is built from it instead, which is how
 * Azurite and other emulators are addressed through the SDK's normal configuration. No
 * credential is read, logged or put in a URI.
 *
 * The provider's contract is deliberately narrow:
 *
 * - `listManifests()` lists only blobs ending in `.manifest.json` under the archive
 *   prefix, walking every page, sorted and de-duplicated. It never fetches a blob.
 * - `getObject(relativePath)` fetches one manifest or segment under the prefix; the key is
 *   validated so a caller cannot escape the configured prefix.
 * - listing and fetches retry transient failures with bounded exponential backoff and
 *   jitter. Authentication, validation and not-found errors are not retried.
 * - errors carry only the provider, operation, sanitised class and HTTP status — never an
 *   SDK message, response body, header or credential value.
 *
 * Tests create a source with `{ serviceClient }` or `{ sdk }` to run against a fake or
 * emulated object store without installing the SDKs.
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
import type { AzureBlobLocation } from './uri.js';
import { parseAzureBlobUri } from './uri.js';

export type { ProviderErrorCode, ProviderErrorInit } from './errors.js';
export { PROVIDER_ERROR_CODES, TraceProviderError } from './errors.js';
export type { ClassifiedFailure, RetryOptions } from './retry.js';
export type { AzureBlobLocation } from './uri.js';
export { parseAzureBlobUri } from './uri.js';

/** The structural slice of a `@azure/storage-blob` blob client this provider uses. */
export interface AzureBlobClientLike {
  downloadToBuffer?(): Promise<unknown>;
}

/** One page returned by `listBlobsFlat(...).byPage(...)`. */
export interface AzureBlobPageLike {
  readonly segment?: {
    readonly blobItems?: readonly { readonly name?: string }[];
  };
}

/** The structural slice of a `@azure/storage-blob` container client this provider uses. */
export interface AzureContainerClientLike {
  listBlobsFlat(options: { readonly prefix?: string }): {
    byPage(options?: { readonly maxPageSize?: number }): AsyncIterable<AzureBlobPageLike>;
  };
  getBlobClient(name: string): AzureBlobClientLike;
}

/** The structural slice of a `@azure/storage-blob` service client this provider uses. */
export interface AzureBlobServiceClientLike {
  getContainerClient(name: string): AzureContainerClientLike;
}

export interface AzureBlobServiceClientConstructorLike {
  new (url: string, credential: unknown): AzureBlobServiceClientLike;
  fromConnectionString(connectionString: string): AzureBlobServiceClientLike;
}

/** The structural slice of the Azure SDK modules this provider uses. */
export interface AzureSdkLike {
  readonly BlobServiceClient: AzureBlobServiceClientConstructorLike;
  readonly DefaultAzureCredential: new () => unknown;
}

export interface AzureSourceOptions extends RetryOptions {
  /** Test seam: fake SDK modules; when present no dynamic import occurs. */
  readonly sdk?: AzureSdkLike;
  /** Test seam: fake service client; when present neither `sdk` nor env is consulted. */
  readonly serviceClient?: AzureBlobServiceClientLike;
  /** Environment for `AZURE_STORAGE_CONNECTION_STRING`; defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Page size for listBlobsFlat; clamped to 1..5000. Default 1000. */
  readonly pageSize?: number;
}

export interface TraceArchiveSource {
  readonly uri: string;
  listManifests(): Promise<string[]>;
  getObject(relativePath: string): Promise<Uint8Array>;
}

const PROVIDER = 'azure-blob';
const BLOB_SDK = '@azure/storage-blob';
const IDENTITY_SDK = '@azure/identity';
const CONNECTION_STRING_ENV = 'AZURE_STORAGE_CONNECTION_STRING';
const DEFAULT_PAGE_SIZE = 1000;
const MAX_PAGES = 100_000;

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const NON_RETRYABLE_STATUS = new Set([400, 401, 403, 404, 405, 409, 412, 413, 415, 422]);
const NOT_FOUND_CODES = new Set([
  'BlobNotFound',
  'ContainerNotFound',
  'ResourceNotFound',
  'NotFound',
  'ENOENT',
]);
const RETRYABLE_CODES = new Set([
  'ServerBusy',
  'ServiceUnavailable',
  'InternalError',
  'OperationTimedOut',
  'TooManyRequests',
  'RequestTimeout',
  'TimeoutError',
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'EPIPE',
  'NetworkingError',
  'ThrottlingException',
]);
const NON_RETRYABLE_CODES = new Set([
  'AuthenticationFailed',
  'AuthorizationFailure',
  'AuthorizationPermissionMismatch',
  'InsufficientAccountPermissions',
  'InvalidAuthenticationInfo',
  'InvalidInput',
  'InvalidQueryParameterValue',
  'InvalidResourceName',
  'InvalidUri',
  'ConditionNotMet',
  'ValidationError',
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
    numericStatus(record.statusCode) ?? numericStatus(record.status) ?? numericStatus(record.code);
  const code = safeToken(record.code) ?? safeToken(record.name);
  const name = safeToken(record.name) ?? code ?? 'Error';
  const notFound = status === 404 || (code !== undefined && NOT_FOUND_CODES.has(code));
  let retryable = false;
  if (!notFound) {
    if (status !== undefined) {
      retryable = !NON_RETRYABLE_STATUS.has(status) && RETRYABLE_STATUS.has(status);
    } else if (code !== undefined) {
      retryable = RETRYABLE_CODES.has(code) && !NON_RETRYABLE_CODES.has(code);
    }
  }
  return {
    errorClass: code ?? name,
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

function sdkUnavailable(): TraceProviderError {
  return new TraceProviderError(PROVIDER, 'load', {
    code: PROVIDER_ERROR_CODES.sdkMissing,
    errorClass: 'sdk-missing',
    retryable: false,
  });
}

async function loadSdk(): Promise<AzureSdkLike> {
  const blobSpecifier: string = BLOB_SDK;
  const identitySpecifier: string = IDENTITY_SDK;
  let blobModule: unknown;
  let identityModule: unknown;
  try {
    [blobModule, identityModule] = await Promise.all([
      import(blobSpecifier),
      import(identitySpecifier),
    ]);
  } catch {
    throw sdkUnavailable();
  }
  const BlobServiceClient = exportOf(blobModule, 'BlobServiceClient') as
    | AzureBlobServiceClientConstructorLike
    | undefined;
  const DefaultAzureCredential = exportOf(identityModule, 'DefaultAzureCredential');
  if (
    typeof BlobServiceClient !== 'function' ||
    typeof BlobServiceClient.fromConnectionString !== 'function' ||
    typeof DefaultAzureCredential !== 'function'
  ) {
    throw new TraceProviderError(PROVIDER, 'load', {
      code: PROVIDER_ERROR_CODES.sdkMissing,
      errorClass: 'sdk-invalid',
      retryable: false,
    });
  }
  return {
    BlobServiceClient,
    DefaultAzureCredential: DefaultAzureCredential as AzureSdkLike['DefaultAzureCredential'],
  };
}

class AzureBlobArchiveSource implements TraceArchiveSource {
  readonly uri: string;
  private readonly location: AzureBlobLocation;
  private readonly serviceClient: AzureBlobServiceClientLike;
  private readonly policy: ReturnType<typeof retryPolicy>;
  private readonly pageSize: number;

  constructor(
    uri: string,
    location: AzureBlobLocation,
    serviceClient: AzureBlobServiceClientLike,
    policy: ReturnType<typeof retryPolicy>,
    pageSize: number,
  ) {
    this.uri = uri;
    this.location = location;
    this.serviceClient = serviceClient;
    this.policy = policy;
    this.pageSize = pageSize;
  }

  async listManifests(): Promise<string[]> {
    const listPrefix = this.location.prefix === '' ? '' : `${this.location.prefix}/`;
    const found = new Set<string>();
    let iterator: AsyncIterable<AzureBlobPageLike>;
    try {
      const container = this.serviceClient.getContainerClient(this.location.container);
      iterator = container.listBlobsFlat({ prefix: listPrefix }).byPage({
        maxPageSize: this.pageSize,
      });
    } catch (error) {
      if (error instanceof TraceProviderError) throw error;
      const failure = classifyFailure(error);
      throw new TraceProviderError(PROVIDER, 'list', {
        code: failure.notFound ? PROVIDER_ERROR_CODES.notFound : PROVIDER_ERROR_CODES.requestFailed,
        errorClass: failure.errorClass,
        ...(failure.status === undefined ? {} : { status: failure.status }),
        retryable: failure.retryable,
      });
    }
    const pages = iterator[Symbol.asyncIterator]();
    let pageCount = 0;
    for (;;) {
      const next = await withRetry(
        PROVIDER,
        'list',
        this.policy,
        async () => pages.next(),
        classifyFailure,
      );
      if (next.done === true) break;
      pageCount += 1;
      if (pageCount > MAX_PAGES) throw invalidResponse('list');
      const page = next.value;
      if (!isRecord(page)) throw invalidResponse('list');
      const segment = isRecord(page.segment) ? page.segment : undefined;
      const items = segment?.blobItems;
      if (items !== undefined && !Array.isArray(items)) throw invalidResponse('list');
      for (const item of items ?? []) {
        if (!isRecord(item) || typeof item.name !== 'string') continue;
        const key = item.name;
        if (listPrefix !== '' && !key.startsWith(listPrefix)) continue;
        if (!key.endsWith('.manifest.json')) continue;
        const relative = key.slice(listPrefix.length);
        if (!isSafeRelative(relative)) continue;
        found.add(relative);
      }
    }
    return [...found].sort();
  }

  async getObject(relativePath: string): Promise<Uint8Array> {
    if (!isSafeRelative(relativePath)) throw invalidRequest();
    const key = fullKey(this.location.prefix, relativePath);
    let blob: AzureBlobClientLike;
    try {
      const container = this.serviceClient.getContainerClient(this.location.container);
      blob = container.getBlobClient(key);
    } catch (error) {
      if (error instanceof TraceProviderError) throw error;
      const failure = classifyFailure(error);
      throw new TraceProviderError(PROVIDER, 'get', {
        code: failure.notFound ? PROVIDER_ERROR_CODES.notFound : PROVIDER_ERROR_CODES.requestFailed,
        errorClass: failure.errorClass,
        ...(failure.status === undefined ? {} : { status: failure.status }),
        retryable: failure.retryable,
      });
    }
    return withRetry(
      PROVIDER,
      'get',
      this.policy,
      async () => {
        if (typeof blob.downloadToBuffer !== 'function') throw invalidResponse('get');
        const bytes = await blob.downloadToBuffer();
        if (!(bytes instanceof Uint8Array)) throw invalidResponse('get');
        return bytes;
      },
      classifyFailure,
    );
  }
}

/** Create a read-only source for one Azure Blob archive URI. */
export async function createSource(
  uri: string,
  options: AzureSourceOptions = {},
): Promise<TraceArchiveSource> {
  const location = parseAzureBlobUri(uri);
  const policy = retryPolicy(options);
  const pageSize = Math.min(
    5000,
    Math.max(1, Math.trunc(options.pageSize ?? DEFAULT_PAGE_SIZE) || DEFAULT_PAGE_SIZE),
  );
  let serviceClient = options.serviceClient;
  if (serviceClient === undefined) {
    try {
      const sdk = options.sdk ?? (await loadSdk());
      const env = options.env ?? process.env;
      const connectionString = env[CONNECTION_STRING_ENV];
      if (typeof connectionString === 'string' && connectionString.trim() !== '') {
        serviceClient = sdk.BlobServiceClient.fromConnectionString(connectionString);
      } else {
        const credential = new sdk.DefaultAzureCredential();
        serviceClient = new sdk.BlobServiceClient(location.accountUrl, credential);
      }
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
  if (serviceClient === undefined) {
    throw new TraceProviderError(PROVIDER, 'configure', {
      code: PROVIDER_ERROR_CODES.requestFailed,
      errorClass: 'client-unavailable',
      retryable: false,
    });
  }
  return new AzureBlobArchiveSource(uri, location, serviceClient, policy, pageSize);
}
