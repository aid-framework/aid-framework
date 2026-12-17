/**
 * S3 trace archive provider tests against an injected fake SDK/client.
 *
 * No cloud SDK is installed: the fake exposes command constructors that capture their
 * input and a client whose `send` runs the test scenario. The tests cover pagination,
 * manifest-only listing, key safety, bounded retries, non-retryable errors, and that
 * errors never leak SDK messages or response bodies.
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import type { S3ClientLike, S3SdkLike } from '../src/index.js';
import {
  createSource,
  PROVIDER_ERROR_CODES,
  parseS3Uri,
  TraceProviderError,
} from '../src/index.js';

class ListObjectsV2Command {
  constructor(readonly input: Record<string, unknown>) {}
}

class GetObjectCommand {
  constructor(readonly input: Record<string, unknown>) {}
}

class UnusedS3Client implements S3ClientLike {
  async send(): Promise<unknown> {
    throw new Error('the injected client should be used');
  }
}

const FAKE_SDK: S3SdkLike = {
  S3Client: UnusedS3Client,
  ListObjectsV2Command: ListObjectsV2Command as unknown as S3SdkLike['ListObjectsV2Command'],
  GetObjectCommand: GetObjectCommand as unknown as S3SdkLike['GetObjectCommand'],
};

interface RecordedCall {
  readonly operation: 'list' | 'get' | 'other';
  readonly input: Record<string, unknown>;
}

type SendHandler = (call: RecordedCall, attempt: number) => unknown;

function fakeClient(handler: SendHandler): {
  readonly client: S3ClientLike;
  readonly calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const attempts = new Map<string, number>();
  const client: S3ClientLike = {
    async send(command: unknown): Promise<unknown> {
      let call: RecordedCall;
      if (command instanceof ListObjectsV2Command)
        call = { operation: 'list', input: command.input };
      else if (command instanceof GetObjectCommand)
        call = { operation: 'get', input: command.input };
      else call = { operation: 'other', input: {} };
      calls.push(call);
      const key = `${call.operation}:${String(call.input.Key ?? '')}`;
      const attempt = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, attempt);
      return await handler(call, attempt);
    },
  };
  return { client, calls };
}

function bytes(value: string): Uint8Array {
  return Buffer.from(value, 'utf8');
}

function sdkError(
  name: string,
  status: number,
  extras: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    name,
    code: name,
    message: 'sdk-message-with-credential-secret AKIAEXAMPLE and response body-secret',
    $metadata: { httpStatusCode: status, requestId: 'req-1' },
    headers: { authorization: 'Bearer secret-token' },
    ...extras,
  };
}

describe('parseS3Uri', () => {
  it('parses bucket and prefix, including percent-encoded and empty prefixes', () => {
    expect(parseS3Uri('s3://bucket/archive/support-copilot/prod')).toEqual({
      bucket: 'bucket',
      prefix: 'archive/support-copilot/prod',
    });
    expect(parseS3Uri('s3://bucket/')).toEqual({ bucket: 'bucket', prefix: '' });
    expect(parseS3Uri('s3://bucket/a%20b/c')).toEqual({ bucket: 'bucket', prefix: 'a b/c' });
  });

  it('rejects credentials, queries, fragments and traversal without echoing the URI', () => {
    const bad = [
      's3://user:supersecret@bucket/prefix',
      's3://bucket/prefix?X-Amz-Signature=secret',
      's3://bucket/prefix#frag',
      's3://bucket/../escape',
      's3://bucket/a//b',
      'https://bucket/prefix',
      's3://bad_bucket!/prefix',
    ];
    for (const uri of bad) {
      let caught: unknown;
      try {
        parseS3Uri(uri);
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

describe('S3ArchiveSource', () => {
  it('lists only manifest keys under the prefix across pages, sorted and de-duplicated', async () => {
    const pages: Record<string, unknown> = {
      '': {
        Contents: [
          { Key: 'archive/support/svc/b.manifest.json' },
          { Key: 'archive/support/svc/a.manifest.json' },
          { Key: 'archive/support/svc/orphan.jsonl.gz' },
        ],
        IsTruncated: true,
        NextContinuationToken: 'page-2',
      },
      'page-2': {
        Contents: [
          { Key: 'archive/support/svc/c.manifest.json' },
          { Key: 'archive/support/svc/a.manifest.json' },
          { Key: 'archive/support/other.manifest.json' },
          { Key: 'archive/support2/outside.manifest.json' },
          { Key: 'other-root/x.manifest.json' },
        ],
        IsTruncated: false,
      },
    };
    const { client, calls } = fakeClient((call) => {
      if (call.operation === 'list') return pages[String(call.input.ContinuationToken ?? '')];
      throw new Error('list must not fetch objects');
    });
    const source = await createSource('s3://bucket/archive/support', {
      sdk: FAKE_SDK,
      client,
      pageSize: 2,
    });

    expect(source.uri).toBe('s3://bucket/archive/support');
    await expect(source.listManifests()).resolves.toEqual([
      'other.manifest.json',
      'svc/a.manifest.json',
      'svc/b.manifest.json',
      'svc/c.manifest.json',
    ]);
    expect(calls.map((call) => call.operation)).toEqual(['list', 'list']);
    expect(calls[0]?.input).toMatchObject({
      Bucket: 'bucket',
      Prefix: 'archive/support/',
      MaxKeys: 2,
    });
    expect(calls[1]?.input).toMatchObject({ ContinuationToken: 'page-2' });
  });

  it('lists from the bucket root when the prefix is empty and rejects a repeated token', async () => {
    const { client } = fakeClient(() => ({
      Contents: [{ Key: 'root.manifest.json' }, { Key: 'root.jsonl.gz' }],
      IsTruncated: false,
    }));
    const source = await createSource('s3://bucket', { sdk: FAKE_SDK, client });
    await expect(source.listManifests()).resolves.toEqual(['root.manifest.json']);

    const looping = fakeClient(() => ({
      Contents: [],
      IsTruncated: true,
      NextContinuationToken: 'same',
    }));
    const stuck = await createSource('s3://bucket/prefix', {
      sdk: FAKE_SDK,
      client: looping.client,
      maxAttempts: 1,
    });
    await expect(stuck.listManifests()).rejects.toMatchObject({
      code: PROVIDER_ERROR_CODES.invalidResponse,
      errorClass: 'invalid-response',
    });
  });

  it('fetches object bytes by prefixed key and validates relative paths', async () => {
    const { client, calls } = fakeClient((call) => {
      if (call.operation !== 'get') throw new Error('unexpected list');
      if (call.input.Key === 'archive/support/svc/a.jsonl.gz') {
        return { Body: { transformToByteArray: async () => bytes('fake-bytes') } };
      }
      return { Body: bytes('direct-bytes') };
    });
    const source = await createSource('s3://bucket/archive/support', {
      sdk: FAKE_SDK,
      client,
    });

    const viaTransform = await source.getObject('svc/a.jsonl.gz');
    expect(Buffer.from(viaTransform).toString('utf8')).toBe('fake-bytes');
    const direct = await source.getObject('svc/b.manifest.json');
    expect(Buffer.from(direct).toString('utf8')).toBe('direct-bytes');
    expect(calls.map((call) => call.input.Key)).toEqual([
      'archive/support/svc/a.jsonl.gz',
      'archive/support/svc/b.manifest.json',
    ]);

    const before = calls.length;
    for (const bad of ['../escape', '/absolute', 'a/../b', 'a\\b', '', 'a//b', 'a\u0000b']) {
      await expect(source.getObject(bad)).rejects.toMatchObject({
        code: PROVIDER_ERROR_CODES.invalidRequest,
      });
    }
    expect(calls.length).toBe(before);
  });

  it('retries transient failures with bounded exponential backoff and jitter', async () => {
    const sleeps: number[] = [];
    const { client, calls } = fakeClient((call, attempt) => {
      if (call.operation === 'get') {
        if (attempt < 3) throw sdkError('InternalError', 503);
        return { Body: bytes('ok') };
      }
      if (attempt < 2) throw sdkError('SlowDown', 503, { $retryable: { throttling: true } });
      return { Contents: [{ Key: 'archive/a.manifest.json' }], IsTruncated: false };
    });
    const source = await createSource('s3://bucket/archive', {
      sdk: FAKE_SDK,
      client,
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
    expect(calls.filter((call) => call.operation === 'get')).toHaveLength(3);
    expect(sleeps).toEqual([50, 100]);

    await expect(source.listManifests()).resolves.toEqual(['a.manifest.json']);
    expect(sleeps).toEqual([50, 100, 50]);
  });

  it('caps the backoff delay and gives up after the bounded attempt count', async () => {
    const sleeps: number[] = [];
    const { client, calls } = fakeClient(() => {
      throw sdkError('InternalError', 503);
    });
    const source = await createSource('s3://bucket/archive', {
      sdk: FAKE_SDK,
      client,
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
    expect(error.errorClass).toBe('InternalError');
    expect(error.status).toBe(503);
    expect(error.retryable).toBe(true);
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([400, 500]);
    expect(error.message).not.toContain('secret');
    expect(error.message).not.toContain('body-secret');
    expect(error.message).not.toContain('Bearer');
    expect(error.message).not.toContain('AKIAEXAMPLE');
  });

  it('does not retry authentication, validation or not-found errors', async () => {
    const cases: readonly {
      readonly error: Record<string, unknown>;
      readonly code: string;
      readonly errorClass: string;
      readonly status: number;
    }[] = [
      {
        error: sdkError('AccessDenied', 403),
        code: PROVIDER_ERROR_CODES.requestFailed,
        errorClass: 'AccessDenied',
        status: 403,
      },
      {
        error: sdkError('NoSuchKey', 404),
        code: PROVIDER_ERROR_CODES.notFound,
        errorClass: 'NoSuchKey',
        status: 404,
      },
      {
        error: sdkError('InvalidArgument', 400),
        code: PROVIDER_ERROR_CODES.requestFailed,
        errorClass: 'InvalidArgument',
        status: 400,
      },
      {
        error: sdkError('ValidationException', 422),
        code: PROVIDER_ERROR_CODES.requestFailed,
        errorClass: 'ValidationException',
        status: 422,
      },
    ];
    for (const testCase of cases) {
      const sleeps: number[] = [];
      const { client, calls } = fakeClient(() => {
        throw testCase.error;
      });
      const source = await createSource('s3://bucket/archive', {
        sdk: FAKE_SDK,
        client,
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
      expect(calls).toHaveLength(1);
      expect(sleeps).toEqual([]);
    }
  });

  it('rejects a malformed response without echoing the SDK body', async () => {
    const { client } = fakeClient(() => ({ Body: { notBytes: true } }));
    const source = await createSource('s3://bucket/archive', { sdk: FAKE_SDK, client });
    await expect(source.getObject('a.jsonl.gz')).rejects.toMatchObject({
      code: PROVIDER_ERROR_CODES.invalidResponse,
      errorClass: 'invalid-response',
    });
  });

  it('reports sdk-missing when the optional SDK is not installed', async () => {
    let installed = true;
    try {
      const specifier: string = '@aws-sdk/client-s3';
      await import(specifier);
    } catch {
      installed = false;
    }
    if (installed) return;
    await expect(createSource('s3://bucket/prefix')).rejects.toMatchObject({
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
