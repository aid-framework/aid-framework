/**
 * Azure Blob trace archive provider tests against an injected fake service client/SDK.
 *
 * The fake mirrors `listBlobsFlat({ prefix }).byPage({ maxPageSize })` as an async
 * iterable of pages and `getBlobClient(key).downloadToBuffer()`. Tests cover URI forms,
 * pagination, manifest-only filtering, key safety, bounded retries, non-retryable errors,
 * DefaultAzureCredential vs connection-string selection, safe errors, and exports.
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import type {
  AzureBlobPageLike,
  AzureBlobServiceClientLike,
  AzureContainerClientLike,
  AzureSdkLike,
} from '../src/index.js';
import {
  createSource,
  PROVIDER_ERROR_CODES,
  parseAzureBlobUri,
  TraceProviderError,
} from '../src/index.js';

interface RecordedList {
  readonly container: string;
  readonly prefix: string | undefined;
  readonly maxPageSize: number | undefined;
}

interface RecordedBlob {
  readonly container: string;
  readonly blob: string;
}

interface PagePlan {
  readonly items: readonly (string | undefined)[];
  readonly failures?: readonly unknown[];
}

interface FakeServiceOptions {
  readonly plans?: (container: string, prefix: string | undefined) => readonly PagePlan[];
  readonly download?: (container: string, blob: string, attempt: number) => unknown;
  readonly withoutDownloadMethod?: boolean;
}

function makePager(plans: readonly PagePlan[]): AsyncIterable<AzureBlobPageLike> {
  let index = 0;
  let failureIndex = 0;
  const iterator: AsyncIterator<AzureBlobPageLike> = {
    async next(): Promise<IteratorResult<AzureBlobPageLike>> {
      const current = plans[index];
      if (current === undefined) return { done: true, value: undefined };
      const failures = current.failures ?? [];
      if (failureIndex < failures.length) {
        const failure = failures[failureIndex];
        failureIndex += 1;
        throw failure;
      }
      failureIndex = 0;
      index += 1;
      const blobItems = current.items.map((name) => (name === undefined ? {} : { name }));
      return { done: false, value: { segment: { blobItems } } };
    },
  };
  return {
    [Symbol.asyncIterator](): AsyncIterator<AzureBlobPageLike> {
      return iterator;
    },
  };
}

function fakeService(options: FakeServiceOptions): {
  readonly service: AzureBlobServiceClientLike;
  readonly listCalls: RecordedList[];
  readonly blobCalls: RecordedBlob[];
} {
  const listCalls: RecordedList[] = [];
  const blobCalls: RecordedBlob[] = [];
  const attempts = new Map<string, number>();
  const service: AzureBlobServiceClientLike = {
    getContainerClient(container: string): AzureContainerClientLike {
      return {
        listBlobsFlat(listOptions: { readonly prefix?: string }) {
          return {
            byPage(pageOptions?: {
              readonly maxPageSize?: number;
            }): AsyncIterable<AzureBlobPageLike> {
              listCalls.push({
                container,
                prefix: listOptions.prefix,
                maxPageSize: pageOptions?.maxPageSize,
              });
              const plans = options.plans?.(container, listOptions.prefix) ?? [];
              return makePager(plans);
            },
          };
        },
        getBlobClient(blob: string) {
          blobCalls.push({ container, blob });
          if (options.withoutDownloadMethod === true) return {};
          return {
            async downloadToBuffer(): Promise<unknown> {
              const attempt = (attempts.get(`${container}/${blob}`) ?? 0) + 1;
              attempts.set(`${container}/${blob}`, attempt);
              if (options.download === undefined) throw new Error('unexpected download');
              return await options.download(container, blob, attempt);
            },
          };
        },
      };
    },
  };
  return { service, listCalls, blobCalls };
}

function bytes(value: string): Buffer {
  return Buffer.from(value, 'utf8');
}

function restError(statusCode: number, code: string): Record<string, unknown> {
  return {
    name: 'RestError',
    statusCode,
    code,
    message: 'sdk-message-with-credential-secret and response body-secret',
    request: { headers: { authorization: 'Bearer secret-token' } },
    response: { bodyAsText: 'body-secret' },
  };
}

describe('parseAzureBlobUri', () => {
  it('accepts azure://, az://, azure-blob:// and the https blob host form', () => {
    const expected = {
      account: 'acct',
      accountUrl: 'https://acct.blob.core.windows.net',
      container: 'archive',
      prefix: 'support/prod',
    };
    expect(parseAzureBlobUri('azure://acct/archive/support/prod')).toEqual(expected);
    expect(parseAzureBlobUri('az://acct/archive/support/prod')).toEqual(expected);
    expect(parseAzureBlobUri('azure-blob://acct/archive/support/prod')).toEqual(expected);
    expect(parseAzureBlobUri('https://acct.blob.core.windows.net/archive/support/prod')).toEqual(
      expected,
    );
    expect(parseAzureBlobUri('azure://acct/archive')).toEqual({
      account: 'acct',
      accountUrl: 'https://acct.blob.core.windows.net',
      container: 'archive',
      prefix: '',
    });
    expect(parseAzureBlobUri('azure://acct/archive/a%20b/')).toMatchObject({ prefix: 'a b' });
  });

  it('rejects credentials, queries, other hosts and bad paths without echoing input', () => {
    const bad = [
      'azure://user:supersecret@acct/archive/prefix',
      'azure://acct/archive/prefix?sv=secret',
      'azure://acct/archive/prefix#frag',
      'azure://acct',
      'azure://acct/archive/../escape',
      'azure://acct/archive/a//b',
      'azure://acct/Upper/prefix',
      'https://example.com/archive/prefix',
      'http://acct.blob.core.windows.net/archive/prefix',
      's3://acct/archive/prefix',
    ];
    for (const uri of bad) {
      let caught: unknown;
      try {
        parseAzureBlobUri(uri);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TraceProviderError);
      expect((caught as TraceProviderError).code).toBe(PROVIDER_ERROR_CODES.uriInvalid);
      expect((caught as Error).message).not.toContain('supersecret');
      expect((caught as Error).message).not.toContain('secret');
    }
  });
});

describe('AzureBlobArchiveSource', () => {
  it('lists only manifest blobs under the prefix page by page', async () => {
    const { service, listCalls, blobCalls } = fakeService({
      plans: () => [
        {
          items: [
            'archive/svc/b.manifest.json',
            'archive/svc/orphan.jsonl.gz',
            'archive/svc/a.manifest.json',
          ],
        },
        {
          items: [
            'archive/svc/c.manifest.json',
            'archive/svc/a.manifest.json',
            'archive2/outside.manifest.json',
            'root.manifest.json',
          ],
        },
      ],
    });
    const source = await createSource('https://acct.blob.core.windows.net/container/archive', {
      serviceClient: service,
      pageSize: 2,
    });
    expect(source.uri).toBe('https://acct.blob.core.windows.net/container/archive');
    await expect(source.listManifests()).resolves.toEqual([
      'svc/a.manifest.json',
      'svc/b.manifest.json',
      'svc/c.manifest.json',
    ]);
    expect(listCalls).toEqual([{ container: 'container', prefix: 'archive/', maxPageSize: 2 }]);
    expect(blobCalls).toHaveLength(0);
  });

  it('lists from the container root and skips malformed item entries', async () => {
    const { service } = fakeService({
      plans: () => [
        {
          items: ['root.manifest.json', 'root.jsonl.gz', undefined],
        },
      ],
    });
    const source = await createSource('azure://acct/archive', { serviceClient: service });
    await expect(source.listManifests()).resolves.toEqual(['root.manifest.json']);
  });

  it('fetches blob bytes by prefixed key and validates relative paths', async () => {
    const { service, blobCalls } = fakeService({
      download: (_container, blob) => bytes(`content:${blob}`),
    });
    const source = await createSource('azure://acct/archive/support', { serviceClient: service });
    const got = await source.getObject('svc/a.jsonl.gz');
    expect(Buffer.from(got).toString('utf8')).toBe('content:support/svc/a.jsonl.gz');
    expect(blobCalls).toEqual([{ container: 'archive', blob: 'support/svc/a.jsonl.gz' }]);

    const before = blobCalls.length;
    for (const bad of ['../escape', '/absolute', 'a/../b', 'a\\b', '', 'a//b']) {
      await expect(source.getObject(bad)).rejects.toMatchObject({
        code: PROVIDER_ERROR_CODES.invalidRequest,
      });
    }
    expect(blobCalls).toHaveLength(before);
  });

  it('retries transient listing and download failures with bounded backoff and jitter', async () => {
    const sleeps: number[] = [];
    const { service } = fakeService({
      plans: () => [
        {
          items: ['a.manifest.json'],
          failures: [restError(503, 'ServerBusy')],
        },
      ],
      download: (_container, _blob, attempt) => {
        if (attempt < 3) throw restError(503, 'ServerBusy');
        return bytes('ok');
      },
    });
    const source = await createSource('azure://acct/archive', {
      serviceClient: service,
      baseDelayMs: 100,
      maxDelayMs: 1000,
      maxAttempts: 4,
      random: () => 0,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const got = await source.getObject('a.jsonl.gz');
    expect(Buffer.from(got).toString('utf8')).toBe('ok');
    expect(sleeps).toEqual([50, 100]);
    await expect(source.listManifests()).resolves.toEqual(['a.manifest.json']);
    expect(sleeps).toEqual([50, 100, 50]);
  });

  it('caps backoff, gives up after bounded attempts and never leaks SDK details', async () => {
    const sleeps: number[] = [];
    const { service } = fakeService({
      download: () => {
        throw restError(503, 'ServerBusy');
      },
    });
    const source = await createSource('azure://acct/archive', {
      serviceClient: service,
      baseDelayMs: 400,
      maxDelayMs: 500,
      maxAttempts: 3,
      random: () => 1,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    let caught: unknown;
    try {
      await source.getObject('a.jsonl.gz');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TraceProviderError);
    const error = caught as TraceProviderError;
    expect(error.code).toBe(PROVIDER_ERROR_CODES.requestFailed);
    expect(error.errorClass).toBe('ServerBusy');
    expect(error.status).toBe(503);
    expect(error.retryable).toBe(true);
    expect(sleeps).toEqual([400, 500]);
    expect(error.message).not.toContain('secret');
    expect(error.message).not.toContain('body-secret');
    expect(error.message).not.toContain('Bearer');
  });

  it('does not retry authentication, validation or not-found errors', async () => {
    const cases: readonly {
      readonly error: Record<string, unknown>;
      readonly code: string;
      readonly errorClass: string;
      readonly status: number;
    }[] = [
      {
        error: restError(403, 'AuthorizationFailure'),
        code: PROVIDER_ERROR_CODES.requestFailed,
        errorClass: 'AuthorizationFailure',
        status: 403,
      },
      {
        error: restError(401, 'AuthenticationFailed'),
        code: PROVIDER_ERROR_CODES.requestFailed,
        errorClass: 'AuthenticationFailed',
        status: 401,
      },
      {
        error: restError(404, 'BlobNotFound'),
        code: PROVIDER_ERROR_CODES.notFound,
        errorClass: 'BlobNotFound',
        status: 404,
      },
      {
        error: restError(400, 'InvalidInput'),
        code: PROVIDER_ERROR_CODES.requestFailed,
        errorClass: 'InvalidInput',
        status: 400,
      },
    ];
    for (const testCase of cases) {
      const sleeps: number[] = [];
      let attempts = 0;
      const { service } = fakeService({
        download: () => {
          attempts += 1;
          throw testCase.error;
        },
      });
      const source = await createSource('azure://acct/archive', {
        serviceClient: service,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      await expect(source.getObject('a.jsonl.gz')).rejects.toMatchObject({
        code: testCase.code,
        errorClass: testCase.errorClass,
        status: testCase.status,
        retryable: false,
      });
      expect(attempts).toBe(1);
      expect(sleeps).toEqual([]);
    }
  });

  it('rejects a blob client without downloadToBuffer as an invalid response', async () => {
    const { service } = fakeService({ withoutDownloadMethod: true });
    const source = await createSource('azure://acct/archive', { serviceClient: service });
    await expect(source.getObject('a.jsonl.gz')).rejects.toMatchObject({
      code: PROVIDER_ERROR_CODES.invalidResponse,
      errorClass: 'invalid-response',
    });
  });

  it('uses DefaultAzureCredential with the URI account URL by default', async () => {
    const records = {
      constructedUrl: undefined as string | undefined,
      credential: undefined as unknown,
      connectionString: undefined as string | undefined,
    };
    class FakeCredential {
      readonly marker = 'default-credential';
    }
    class FakeServiceClient implements AzureBlobServiceClientLike {
      static fromConnectionString(connectionString: string): FakeServiceClient {
        records.connectionString = connectionString;
        return new FakeServiceClient('from-connection-string', undefined);
      }
      constructor(url: string, credential: unknown) {
        records.constructedUrl = url;
        records.credential = credential;
      }
      getContainerClient(): AzureContainerClientLike {
        return {
          listBlobsFlat: () => ({ byPage: () => makePager([]) }),
          getBlobClient: () => ({}),
        };
      }
    }
    const sdk: AzureSdkLike = {
      BlobServiceClient: FakeServiceClient,
      DefaultAzureCredential: FakeCredential,
    };
    await createSource('azure://acct/container/prefix', { sdk, env: {} });
    expect(records.constructedUrl).toBe('https://acct.blob.core.windows.net');
    expect(records.credential).toBeInstanceOf(FakeCredential);
    expect(records.connectionString).toBeUndefined();
  });

  it('uses AZURE_STORAGE_CONNECTION_STRING from the environment when set', async () => {
    const records = {
      constructedUrl: undefined as string | undefined,
      credential: undefined as unknown,
      connectionString: undefined as string | undefined,
    };
    class FakeCredential {}
    class FakeServiceClient implements AzureBlobServiceClientLike {
      static fromConnectionString(connectionString: string): FakeServiceClient {
        records.connectionString = connectionString;
        return Object.create(FakeServiceClient.prototype) as FakeServiceClient;
      }
      constructor(url: string, credential: unknown) {
        records.constructedUrl = url;
        records.credential = credential;
      }
      getContainerClient(): AzureContainerClientLike {
        return {
          listBlobsFlat: () => ({ byPage: () => makePager([]) }),
          getBlobClient: () => ({}),
        };
      }
    }
    const sdk: AzureSdkLike = {
      BlobServiceClient: FakeServiceClient,
      DefaultAzureCredential: FakeCredential,
    };
    const connectionString =
      'DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;secret=value';
    await createSource('az://devstoreaccount1/container/prefix', {
      sdk,
      env: { AZURE_STORAGE_CONNECTION_STRING: connectionString },
    });
    expect(records.connectionString).toBe(connectionString);
    expect(records.constructedUrl).toBeUndefined();
    expect(records.credential).toBeUndefined();
  });

  it('wraps client configuration failures without echoing the connection string', async () => {
    class FakeCredential {}
    class FailingServiceClient implements AzureBlobServiceClientLike {
      static fromConnectionString(): FakeServiceClient {
        throw Object.assign(new Error('secret connection string value'), {
          name: 'ConfigurationError',
        });
      }
      getContainerClient(): AzureContainerClientLike {
        throw new Error('unused');
      }
    }
    type FakeServiceClient = FailingServiceClient;
    const sdk: AzureSdkLike = {
      BlobServiceClient: FailingServiceClient as unknown as AzureSdkLike['BlobServiceClient'],
      DefaultAzureCredential: FakeCredential,
    };
    let caught: unknown;
    try {
      await createSource('azure://acct/container/prefix', {
        sdk,
        env: { AZURE_STORAGE_CONNECTION_STRING: 'secret connection string value' },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TraceProviderError);
    const error = caught as TraceProviderError;
    expect(error.code).toBe(PROVIDER_ERROR_CODES.requestFailed);
    expect(error.errorClass).toBe('ConfigurationError');
    expect(error.message).not.toContain('secret');
  });

  it('reports sdk-missing when the optional SDKs are not installed', async () => {
    let installed = true;
    try {
      const blobSpecifier: string = '@azure/storage-blob';
      const identitySpecifier: string = '@azure/identity';
      await Promise.all([import(blobSpecifier), import(identitySpecifier)]);
    } catch {
      installed = false;
    }
    if (installed) return;
    await expect(createSource('azure://acct/container/prefix')).rejects.toMatchObject({
      code: PROVIDER_ERROR_CODES.sdkMissing,
      errorClass: 'sdk-missing',
    });
  });
});

describe('package exports', () => {
  it('resolves the published entry point to a built module exporting createSource', async () => {
    const manifestUrl = new URL('../package.json', import.meta.url);
    const manifest = JSON.parse(readFileSync(fileURLToPath(manifestUrl), 'utf8')) as {
      readonly exports?: { readonly '.': { readonly default?: string } };
    };
    expect(manifest.exports?.['.']?.default).toBe('./dist/index.js');
    const built = fileURLToPath(new URL('../dist/index.js', import.meta.url));
    expect(existsSync(built)).toBe(true);
    const loaded = (await import(pathToFileURL(built).href)) as { createSource?: unknown };
    expect(typeof loaded.createSource).toBe('function');
  });
});
