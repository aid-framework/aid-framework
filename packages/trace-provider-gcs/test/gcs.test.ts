/**
 * GCS trace archive provider tests against an injected fake Storage client.
 *
 * The fake mirrors the official client's `getFiles({ autoPaginate: false })` page result
 * and `file().download()` tuple, so pagination, manifest-only filtering, key safety,
 * bounded retries, non-retryable errors and safe errors are exercised without the SDK.
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import type { GcsStorageLike } from '../src/index.js';
import {
  createSource,
  PROVIDER_ERROR_CODES,
  parseGcsUri,
  TraceProviderError,
} from '../src/index.js';

interface RecordedList {
  readonly bucket: string;
  readonly query: Record<string, unknown>;
}

interface RecordedDownload {
  readonly bucket: string;
  readonly name: string;
  readonly options: Record<string, unknown> | undefined;
}

interface FakeHandlers {
  getFiles?: (query: Record<string, unknown>, attempt: number) => unknown;
  download?: (
    name: string,
    options: Record<string, unknown> | undefined,
    attempt: number,
  ) => unknown;
}

function fakeStorage(handlers: FakeHandlers): {
  readonly storage: GcsStorageLike;
  readonly listCalls: RecordedList[];
  readonly downloadCalls: RecordedDownload[];
} {
  const listCalls: RecordedList[] = [];
  const downloadCalls: RecordedDownload[] = [];
  const attempts = new Map<string, number>();
  const nextAttempt = (key: string): number => {
    const attempt = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, attempt);
    return attempt;
  };
  const storage: GcsStorageLike = {
    bucket(name: string) {
      return {
        getFiles(query: Record<string, unknown>): Promise<readonly unknown[]> {
          listCalls.push({ bucket: name, query });
          const attempt = nextAttempt(`list:${String(query.pageToken ?? '')}`);
          if (handlers.getFiles === undefined) throw new Error('unexpected list');
          return Promise.resolve(handlers.getFiles(query, attempt) as readonly unknown[]);
        },
        file(fileName: string) {
          return {
            name: fileName,
            download(options?: Record<string, unknown>): Promise<readonly unknown[]> {
              downloadCalls.push({ bucket: name, name: fileName, options });
              const attempt = nextAttempt(`get:${fileName}`);
              if (handlers.download === undefined) throw new Error('unexpected download');
              return Promise.resolve(
                handlers.download(fileName, options, attempt) as readonly unknown[],
              );
            },
          };
        },
      };
    },
  };
  return { storage, listCalls, downloadCalls };
}

function bytes(value: string): Buffer {
  return Buffer.from(value, 'utf8');
}

function apiError(
  status: number,
  reason: string,
  extras: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    name: 'ApiError',
    code: status,
    message: 'sdk-message-with-credential-secret and response body-secret',
    errors: [{ reason, message: 'body-secret' }],
    headers: { authorization: 'Bearer secret-token' },
    ...extras,
  };
}

describe('parseGcsUri', () => {
  it('accepts gs:// and the gcs:// alias and decodes the prefix', () => {
    expect(parseGcsUri('gs://bucket/archive/prod')).toEqual({
      bucket: 'bucket',
      prefix: 'archive/prod',
    });
    expect(parseGcsUri('gcs://bucket/a%20b/')).toEqual({ bucket: 'bucket', prefix: 'a b' });
    expect(parseGcsUri('gs://bucket')).toEqual({ bucket: 'bucket', prefix: '' });
  });

  it('rejects credentials, queries, traversal and other schemes safely', () => {
    const bad = [
      'gs://user:supersecret@bucket/prefix',
      'gs://bucket/prefix?token=secret',
      'gs://bucket/../escape',
      'gs://bucket/a//b',
      's3://bucket/prefix',
      'gs:///prefix',
    ];
    for (const uri of bad) {
      let caught: unknown;
      try {
        parseGcsUri(uri);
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

describe('GcsArchiveSource', () => {
  it('lists only manifest objects under the prefix page by page', async () => {
    const pages: Record<string, unknown> = {
      '': [
        [
          { name: 'archive/svc/b.manifest.json' },
          { name: 'archive/svc/a.manifest.json' },
          { name: 'archive/svc/orphan.jsonl.gz' },
        ],
        { pageToken: 'token-2' },
      ],
      'token-2': [
        [
          { name: 'archive/svc/c.manifest.json' },
          { name: 'archive/svc/a.manifest.json' },
          { name: 'archive2/outside.manifest.json' },
          { name: 'root.manifest.json' },
        ],
        null,
      ],
    };
    const { storage, listCalls, downloadCalls } = fakeStorage({
      getFiles: (query) => pages[String(query.pageToken ?? '')],
    });
    const source = await createSource('gs://bucket/archive', {
      storage,
      pageSize: 2,
    });
    expect(source.uri).toBe('gs://bucket/archive');
    await expect(source.listManifests()).resolves.toEqual([
      'svc/a.manifest.json',
      'svc/b.manifest.json',
      'svc/c.manifest.json',
    ]);
    expect(listCalls).toHaveLength(2);
    expect(listCalls[0]).toEqual({
      bucket: 'bucket',
      query: { prefix: 'archive/', autoPaginate: false, maxResults: 2 },
    });
    expect(listCalls[1]?.query).toEqual({
      prefix: 'archive/',
      autoPaginate: false,
      maxResults: 2,
      pageToken: 'token-2',
    });
    expect(downloadCalls).toHaveLength(0);
  });

  it('lists from the bucket root and rejects a repeated page token', async () => {
    const root = fakeStorage({
      getFiles: () => [[{ name: 'root.manifest.json' }, { name: 'root.jsonl.gz' }], null],
    });
    const source = await createSource('gs://bucket', { storage: root.storage });
    await expect(source.listManifests()).resolves.toEqual(['root.manifest.json']);

    const looping = fakeStorage({
      getFiles: () => [[], { pageToken: 'same' }],
    });
    const stuck = await createSource('gs://bucket/prefix', {
      storage: looping.storage,
      maxAttempts: 1,
    });
    await expect(stuck.listManifests()).rejects.toMatchObject({
      code: PROVIDER_ERROR_CODES.invalidResponse,
      errorClass: 'invalid-response',
    });
  });

  it('downloads object bytes by prefixed key with SDK auto-retry disabled', async () => {
    const { storage, downloadCalls } = fakeStorage({
      download: (name) => [bytes(`content:${name}`), {}],
    });
    const source = await createSource('gs://bucket/archive', { storage });
    const got = await source.getObject('svc/a.jsonl.gz');
    expect(got.toString()).toBe('content:archive/svc/a.jsonl.gz');
    expect(downloadCalls).toEqual([
      {
        bucket: 'bucket',
        name: 'archive/svc/a.jsonl.gz',
        options: { autoRetry: false },
      },
    ]);

    const before = downloadCalls.length;
    for (const bad of ['../escape', '/absolute', 'a/../b', 'a\\b', '', 'a//b']) {
      await expect(source.getObject(bad)).rejects.toMatchObject({
        code: PROVIDER_ERROR_CODES.invalidRequest,
      });
    }
    expect(downloadCalls).toHaveLength(before);
  });

  it('retries transient failures with bounded exponential backoff and jitter', async () => {
    const sleeps: number[] = [];
    const listAttempts = { count: 0 };
    const getAttempts = { count: 0 };
    const { storage } = fakeStorage({
      getFiles: () => {
        listAttempts.count += 1;
        if (listAttempts.count < 2) throw apiError(503, 'backendError');
        return [[{ name: 'archive/a.manifest.json' }], null];
      },
      download: () => {
        getAttempts.count += 1;
        if (getAttempts.count < 3) throw apiError(500, 'internalError');
        return [bytes('ok'), {}];
      },
    });
    const source = await createSource('gs://bucket/archive', {
      storage,
      baseDelayMs: 100,
      maxDelayMs: 1000,
      maxAttempts: 4,
      random: () => 0,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    const got = await source.getObject('a.jsonl.gz');
    expect(got.toString()).toBe('ok');
    expect(getAttempts.count).toBe(3);
    expect(sleeps).toEqual([50, 100]);
    await expect(source.listManifests()).resolves.toEqual(['a.manifest.json']);
    expect(listAttempts.count).toBe(2);
    expect(sleeps).toEqual([50, 100, 50]);
  });

  it('caps the backoff delay, exhausts attempts and leaks no SDK message or body', async () => {
    const sleeps: number[] = [];
    const { storage } = fakeStorage({
      download: () => {
        throw apiError(500, 'internalError');
      },
    });
    const source = await createSource('gs://bucket/archive', {
      storage,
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
    expect(error.errorClass).toBe('internalError');
    expect(error.status).toBe(500);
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
        error: apiError(403, 'forbidden'),
        code: PROVIDER_ERROR_CODES.requestFailed,
        errorClass: 'forbidden',
        status: 403,
      },
      {
        error: apiError(404, 'notFound'),
        code: PROVIDER_ERROR_CODES.notFound,
        errorClass: 'notFound',
        status: 404,
      },
      {
        error: apiError(400, 'invalid'),
        code: PROVIDER_ERROR_CODES.requestFailed,
        errorClass: 'invalid',
        status: 400,
      },
      {
        error: apiError(412, 'conditionNotMet'),
        code: PROVIDER_ERROR_CODES.requestFailed,
        errorClass: 'conditionNotMet',
        status: 412,
      },
    ];
    for (const testCase of cases) {
      const sleeps: number[] = [];
      const downloadAttempts = { count: 0 };
      const { storage } = fakeStorage({
        download: () => {
          downloadAttempts.count += 1;
          throw testCase.error;
        },
      });
      const source = await createSource('gs://bucket/archive', {
        storage,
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
      expect(downloadAttempts.count).toBe(1);
      expect(sleeps).toEqual([]);
    }
  });

  it('rejects a malformed page or download response safely', async () => {
    const badPage = fakeStorage({ getFiles: () => [{ name: 'x.manifest.json' }, null] });
    const source = await createSource('gs://bucket/archive', { storage: badPage.storage });
    await expect(source.listManifests()).rejects.toMatchObject({
      code: PROVIDER_ERROR_CODES.invalidResponse,
      errorClass: 'invalid-response',
    });

    const badBody = fakeStorage({ download: () => ['not-bytes', {}] });
    const other = await createSource('gs://bucket/archive', { storage: badBody.storage });
    await expect(other.getObject('a.jsonl.gz')).rejects.toMatchObject({
      code: PROVIDER_ERROR_CODES.invalidResponse,
      errorClass: 'invalid-response',
    });
  });

  it('reports sdk-missing when the optional SDK is not installed', async () => {
    let installed = true;
    try {
      const specifier: string = '@google-cloud/storage';
      await import(specifier);
    } catch {
      installed = false;
    }
    if (installed) return;
    await expect(createSource('gs://bucket/prefix')).rejects.toMatchObject({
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
