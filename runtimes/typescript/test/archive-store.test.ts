/**
 * Phase 3 archive destination adapters against fake/emulated object stores.
 *
 * These cover the contract the uploader relies on: conditional create, idempotent
 * re-commit by checksum, manifest content conflict refusal, and provider errors that
 * carry only a class/code (never credentials or destination URIs).
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AdapterNotInstalledError,
  AzureBlobStore,
  ChecksumMismatchError,
  createArchiveStore,
  FilesystemStore,
  GcsStore,
  InvalidDestinationError,
  NonRetryableStoreError,
  resolveFilesystemRoot,
  S3Store,
  StoreError,
  sha256Hex,
} from '../src/archive-store.js';

const created: string[] = [];

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aid-archive-store-'));
  created.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class FakeCommand {
  readonly input: Record<string, unknown>;

  constructor(input: Record<string, unknown>) {
    this.input = input;
  }
}

class PutObjectCommand extends FakeCommand {}
class GetObjectCommand extends FakeCommand {}
class HeadObjectCommand extends FakeCommand {}

interface FakeObject {
  readonly bytes: Buffer;
  readonly metadata: Record<string, string>;
}

function fakeAwsStore(initial: ReadonlyMap<string, FakeObject> = new Map()) {
  const objects = new Map<string, FakeObject>(initial);
  const puts: Record<string, unknown>[] = [];
  let nextError: unknown;
  const keyOf = (input: Record<string, unknown>) => `${String(input.Bucket)}/${String(input.Key)}`;
  const notFound = () =>
    Object.assign(new Error('not found'), {
      name: 'NoSuchKey',
      $metadata: { httpStatusCode: 404 },
    });
  const client = {
    async send(command: unknown): Promise<unknown> {
      if (nextError !== undefined) {
        const error = nextError;
        nextError = undefined;
        throw error;
      }
      if (command instanceof HeadObjectCommand) {
        const existing = objects.get(keyOf(command.input));
        if (existing === undefined) throw notFound();
        return { Metadata: existing.metadata };
      }
      if (command instanceof GetObjectCommand) {
        const existing = objects.get(keyOf(command.input));
        if (existing === undefined) throw notFound();
        return {
          Body: { transformToByteArray: async () => new Uint8Array(existing.bytes) },
        };
      }
      if (command instanceof PutObjectCommand) {
        const key = keyOf(command.input);
        if (command.input.IfNoneMatch === '*' && objects.has(key)) {
          throw Object.assign(new Error('precondition'), {
            name: 'PreconditionFailed',
            $metadata: { httpStatusCode: 412 },
          });
        }
        const bytes = Buffer.from(command.input.Body as Uint8Array);
        objects.set(key, {
          bytes,
          metadata: { ...(command.input.Metadata as Record<string, string>) },
        });
        puts.push(command.input);
        return {};
      }
      throw new Error('unexpected command');
    },
  };
  const sdk = {
    S3Client: class {
      send(command: unknown) {
        return client.send(command);
      }
    },
    PutObjectCommand,
    GetObjectCommand,
    HeadObjectCommand,
  };
  return {
    sdk,
    objects,
    puts,
    failNext(error: unknown) {
      nextError = error;
    },
  };
}

function fakeGcsStore(initial: ReadonlyMap<string, FakeObject> = new Map()) {
  const objects = new Map<string, FakeObject>(initial);
  let nextError: unknown;
  const storage = {
    bucket(name: string) {
      return {
        file(key: string) {
          const full = `${name}/${key}`;
          return {
            async getMetadata() {
              if (nextError !== undefined) {
                const error = nextError;
                nextError = undefined;
                throw error;
              }
              const existing = objects.get(full);
              if (existing === undefined) {
                throw Object.assign(new Error('not found'), { name: 'NotFound', statusCode: 404 });
              }
              return [{ metadata: existing.metadata }];
            },
            async download() {
              const existing = objects.get(full);
              if (existing === undefined) {
                throw Object.assign(new Error('not found'), { name: 'NotFound', statusCode: 404 });
              }
              return [existing.bytes];
            },
            async save(data: Uint8Array, options: Record<string, unknown>) {
              const precondition = options.preconditionOpts as
                | { ifGenerationMatch?: number }
                | undefined;
              if (precondition?.ifGenerationMatch === 0 && objects.has(full)) {
                throw Object.assign(new Error('precondition'), {
                  name: 'PreconditionFailed',
                  statusCode: 412,
                });
              }
              const metadata = ((options.metadata as Record<string, unknown> | undefined)
                ?.metadata ?? {}) as Record<string, string>;
              objects.set(full, { bytes: Buffer.from(data), metadata });
            },
          };
        },
      };
    },
  };
  return {
    sdk: {
      Storage: class {
        bucket(name: string) {
          return storage.bucket(name);
        }
      },
    },
    objects,
    failNext(error: unknown) {
      nextError = error;
    },
  };
}

function fakeAzureStore(initial: ReadonlyMap<string, FakeObject> = new Map()) {
  const objects = new Map<string, FakeObject>(initial);
  let credentialCreated = 0;
  let nextError: unknown;
  const client = {
    getContainerClient(container: string) {
      return {
        getBlockBlobClient(key: string) {
          const full = `${container}/${key}`;
          return {
            async getProperties() {
              if (nextError !== undefined) {
                const error = nextError;
                nextError = undefined;
                throw error;
              }
              const existing = objects.get(full);
              if (existing === undefined) {
                throw Object.assign(new Error('not found'), {
                  name: 'BlobNotFound',
                  statusCode: 404,
                });
              }
              return { metadata: existing.metadata };
            },
            async downloadToBuffer() {
              const existing = objects.get(full);
              if (existing === undefined) {
                throw Object.assign(new Error('not found'), {
                  name: 'BlobNotFound',
                  statusCode: 404,
                });
              }
              return existing.bytes;
            },
            async uploadData(data: Buffer, options: Record<string, unknown>) {
              if (objects.has(full)) {
                throw Object.assign(new Error('exists'), {
                  name: 'BlobAlreadyExists',
                  statusCode: 409,
                });
              }
              const conditions = options.conditions as { ifNoneMatch?: string } | undefined;
              if (conditions?.ifNoneMatch !== '*') throw new Error('missing conditional header');
              objects.set(full, {
                bytes: Buffer.from(data),
                metadata: { ...(options.metadata as Record<string, string>) },
              });
            },
          };
        },
      };
    },
  };
  const storage = {
    BlobServiceClient: class {
      getContainerClient(container: string) {
        return client.getContainerClient(container);
      }
    },
  };
  const identity = {
    DefaultAzureCredential: class {
      constructor() {
        credentialCreated += 1;
      }
    },
  };
  return {
    storage,
    identity,
    objects,
    credentials: () => credentialCreated,
    failNext(error: unknown) {
      nextError = error;
    },
  };
}

function spoolFile(dir: string, bytes: Buffer): string {
  const path = join(dir, 'segment.jsonl.gz');
  writeFileSync(path, bytes);
  return path;
}

describe('filesystem store', () => {
  it('parses only absolute paths and local file URIs', () => {
    const absolute = join(scratch(), 'archive');
    expect(resolveFilesystemRoot(absolute)).toBe(absolute);
    expect(resolveFilesystemRoot(pathToFileURL(absolute).href)).toBe(absolute);
    expect(resolveFilesystemRoot('file://remote/tmp/archive')).toBeUndefined();
    expect(resolveFilesystemRoot('relative/archive')).toBeUndefined();
    expect(resolveFilesystemRoot('s3://bucket/prefix')).toBeUndefined();
  });

  it('commits idempotently and refuses a conflicting destination object', async () => {
    const root = scratch();
    const sourceDir = scratch();
    const bytes = Buffer.from('segment-bytes');
    const source = spoolFile(sourceDir, bytes);
    const store = new FilesystemStore(root);
    const sha = sha256Hex(bytes);

    await store.commitData(source, 'svc/2026/12/17/seg.jsonl.gz', sha);
    await store.commitData(source, 'svc/2026/12/17/seg.jsonl.gz', sha);
    expect(readFileSync(join(root, 'svc/2026/12/17/seg.jsonl.gz')).equals(bytes)).toBe(true);

    await store.commitManifest(Buffer.from('{"a":1}\n'), 'svc/2026/12/17/seg.manifest.json');
    await store.commitManifest(Buffer.from('{"a":1}\n'), 'svc/2026/12/17/seg.manifest.json');
    await expect(
      store.commitManifest(Buffer.from('{"a":2}\n'), 'svc/2026/12/17/seg.manifest.json'),
    ).rejects.toBeInstanceOf(ChecksumMismatchError);

    writeFileSync(join(root, 'svc/2026/12/17/seg.jsonl.gz'), 'different');
    await expect(
      store.commitData(source, 'svc/2026/12/17/seg.jsonl.gz', sha),
    ).rejects.toBeInstanceOf(ChecksumMismatchError);
  });
});

describe('S3 adapter', () => {
  it('uses conditional create, checksum metadata and idempotent retries', async () => {
    const fake = fakeAwsStore();
    const store = new S3Store({ bucket: 'archive-bucket', prefix: 'aid/app/prod' }, fake.sdk);
    const sourceDir = scratch();
    const bytes = Buffer.from('compressed-segment');
    const source = spoolFile(sourceDir, bytes);
    const sha = sha256Hex(bytes);

    await store.commitData(source, 'svc/2026/12/17/seg.jsonl.gz', sha);
    const key = 'archive-bucket/aid/app/prod/svc/2026/12/17/seg.jsonl.gz';
    expect(fake.objects.get(key)?.bytes.equals(bytes)).toBe(true);
    expect(fake.objects.get(key)?.metadata['aid-sha256']).toBe(sha);
    expect(fake.puts[0]).toMatchObject({
      IfNoneMatch: '*',
      ChecksumAlgorithm: 'SHA256',
      Metadata: { 'aid-sha256': sha, 'aid-kind': 'segment' },
    });

    // A retry after a lost response observes the same checksum and does not re-put.
    await store.commitData(source, 'svc/2026/12/17/seg.jsonl.gz', sha);
    expect(fake.puts).toHaveLength(1);

    const manifest = Buffer.from('{"schema":"aid.trace-archive.v1"}\n');
    await store.commitManifest(manifest, 'svc/2026/12/17/seg.manifest.json');
    await store.commitManifest(manifest, 'svc/2026/12/17/seg.manifest.json');
    expect(
      fake.objects.get('archive-bucket/aid/app/prod/svc/2026/12/17/seg.manifest.json')?.bytes,
    ).toEqual(manifest);
    expect(fake.puts).toHaveLength(2);
  });

  it('refuses a conflicting existing object and classifies provider errors', async () => {
    const fake = fakeAwsStore(
      new Map<string, FakeObject>([
        [
          'archive-bucket/prefix/seg.jsonl.gz',
          { bytes: Buffer.from('old'), metadata: { 'aid-sha256': sha256Hex('old') } },
        ],
      ]),
    );
    const store = new S3Store({ bucket: 'archive-bucket', prefix: 'prefix' }, fake.sdk);
    const source = spoolFile(scratch(), Buffer.from('new'));
    await expect(store.commitData(source, 'seg.jsonl.gz', sha256Hex('new'))).rejects.toBeInstanceOf(
      ChecksumMismatchError,
    );

    const denied = Object.assign(new Error('denied'), { name: 'AccessDenied' });
    fake.failNext(denied);
    await expect(
      store.commitManifest(Buffer.from('x'), 'new.manifest.json'),
    ).rejects.toBeInstanceOf(NonRetryableStoreError);

    fake.failNext(new TypeError('network reset'));
    await expect(
      store.commitManifest(Buffer.from('x'), 'other.manifest.json'),
    ).rejects.toBeInstanceOf(StoreError);
  });

  it('accepts a race where another writer committed the same bytes first', async () => {
    const fake = fakeAwsStore();
    const sourceDir = scratch();
    const bytes = Buffer.from('same-bytes');
    const source = spoolFile(sourceDir, bytes);
    const sha = sha256Hex(bytes);
    // Simulate the race on the first put: the object appears between head and put.
    const delegate = new fake.sdk.S3Client();
    let raced = false;
    const sdk = {
      ...fake.sdk,
      S3Client: class {
        async send(command: unknown) {
          if (command instanceof PutObjectCommand && !raced) {
            raced = true;
            fake.objects.set('archive-bucket/prefix/seg.jsonl.gz', {
              bytes,
              metadata: { 'aid-sha256': sha },
            });
          }
          return delegate.send(command);
        }
      },
    };
    const store = new S3Store({ bucket: 'archive-bucket', prefix: 'prefix' }, sdk);
    await store.commitData(source, 'seg.jsonl.gz', sha);
    expect(fake.objects.get('archive-bucket/prefix/seg.jsonl.gz')?.bytes.equals(bytes)).toBe(true);
  });
});

describe('GCS adapter', () => {
  it('uses if-generation-match create and idempotent re-commit', async () => {
    const fake = fakeGcsStore();
    const store = new GcsStore({ bucket: 'archive-bucket', prefix: 'aid/app' }, fake.sdk);
    const source = spoolFile(scratch(), Buffer.from('gcs-bytes'));
    const sha = sha256Hex('gcs-bytes');
    await store.commitData(source, 'svc/seg.jsonl.gz', sha);
    const key = 'archive-bucket/aid/app/svc/seg.jsonl.gz';
    expect(fake.objects.get(key)?.bytes.toString()).toBe('gcs-bytes');
    expect(fake.objects.get(key)?.metadata['aid-sha256']).toBe(sha);
    await store.commitData(source, 'svc/seg.jsonl.gz', sha);

    const manifest = Buffer.from('manifest');
    await store.commitManifest(manifest, 'svc/seg.manifest.json');
    await expect(
      store.commitManifest(Buffer.from('other'), 'svc/seg.manifest.json'),
    ).rejects.toBeInstanceOf(ChecksumMismatchError);
    fake.failNext(Object.assign(new Error('forbidden'), { name: 'Forbidden', statusCode: 403 }));
    await expect(store.commitData(source, 'svc/new.jsonl.gz', sha)).rejects.toBeInstanceOf(
      NonRetryableStoreError,
    );
  });
});

describe('Azure Blob adapter', () => {
  it('uses DefaultAzureCredential and no-overwrite create', async () => {
    const fake = fakeAzureStore();
    const store = new AzureBlobStore(
      {
        accountUrl: 'https://acct.blob.core.windows.net',
        container: 'archives',
        prefix: 'aid/app',
      },
      fake.storage,
      fake.identity,
    );
    const source = spoolFile(scratch(), Buffer.from('azure-bytes'));
    const sha = sha256Hex('azure-bytes');
    await store.commitData(source, 'svc/seg.jsonl.gz', sha);
    const key = 'archives/aid/app/svc/seg.jsonl.gz';
    expect(fake.objects.get(key)?.bytes.toString()).toBe('azure-bytes');
    expect(fake.credentials()).toBe(1);
    await store.commitData(source, 'svc/seg.jsonl.gz', sha);

    const manifest = Buffer.from('manifest');
    await store.commitManifest(manifest, 'svc/seg.manifest.json');
    await expect(
      store.commitManifest(Buffer.from('other'), 'svc/seg.manifest.json'),
    ).rejects.toBeInstanceOf(ChecksumMismatchError);
    fake.failNext(
      Object.assign(new Error('auth'), { name: 'AuthenticationFailed', statusCode: 401 }),
    );
    await expect(store.commitData(source, 'svc/new.jsonl.gz', sha)).rejects.toBeInstanceOf(
      NonRetryableStoreError,
    );
  });
});

describe('destination validation and adapter installation', () => {
  it('reports a missing optional SDK without echoing the destination URI', () => {
    const destination = 's3://secret-looking-bucket/private-prefix';
    try {
      createArchiveStore('s3', destination, {
        uriEnv: 'TRACE_ARCHIVE_URI',
        resolvePackage: () => false,
      });
      throw new Error('expected adapter-not-installed');
    } catch (error) {
      expect(error).toBeInstanceOf(AdapterNotInstalledError);
      const message = (error as Error).message;
      expect(message).toContain('@aws-sdk/client-s3');
      expect(message).not.toContain('secret-looking-bucket');
      expect(message).not.toContain('private-prefix');
    }
  });

  it('names the uriEnv variable, not the value, when the destination is malformed', () => {
    for (const [kind, destination] of [
      ['filesystem', 'relative/path'],
      ['s3', 'gs://bucket/prefix'],
      ['gcs', 's3://bucket/prefix'],
      ['azure-blob', 's3://bucket/prefix'],
      ['s3', 's3://user:secret@bucket/prefix'],
      ['gcs', 'gs://bucket/prefix?token=secret'],
      ['azure-blob', 'azure://account/container/prefix#secret'],
    ] as const) {
      expect(() => createArchiveStore(kind, destination, { uriEnv: 'MY_ARCHIVE_URI' })).toThrow(
        /MY_ARCHIVE_URI/,
      );
      try {
        createArchiveStore(kind, destination, { uriEnv: 'MY_ARCHIVE_URI' });
      } catch (error) {
        expect((error as Error).message).not.toContain(destination);
      }
    }
  });
});

type AwsHandlers = Partial<
  Record<'head' | 'get' | 'put', (input: Record<string, unknown>) => unknown>
>;

function awsHandlers(handlers: AwsHandlers): Record<string, unknown> {
  return {
    S3Client: class {
      async send(command: unknown): Promise<unknown> {
        const input = (command as FakeCommand).input;
        if (command instanceof HeadObjectCommand) return handlers.head?.(input);
        if (command instanceof GetObjectCommand) return handlers.get?.(input);
        if (command instanceof PutObjectCommand) return handlers.put?.(input);
        throw new Error('unexpected command');
      }
    },
    PutObjectCommand,
    GetObjectCommand,
    HeadObjectCommand,
  };
}

interface GcsHandlers {
  metadata?: (full: string) => unknown;
  download?: (full: string) => unknown;
  save?: (full: string, data: Uint8Array, options: Record<string, unknown>) => unknown;
}

function gcsHandlers(handlers: GcsHandlers): Record<string, unknown> {
  return {
    Storage: class {
      bucket(name: string) {
        return {
          file(key: string) {
            const full = `${name}/${key}`;
            return {
              async getMetadata() {
                return handlers.metadata === undefined
                  ? [{ metadata: {} }]
                  : handlers.metadata(full);
              },
              async download() {
                return handlers.download === undefined
                  ? [Buffer.alloc(0)]
                  : handlers.download(full);
              },
              async save(data: Uint8Array, options: Record<string, unknown>) {
                return handlers.save?.(full, data, options);
              },
            };
          },
        };
      }
    },
  };
}

type AzureDownloadMode = 'buffer' | 'download' | 'bare';

function azureHandlers(
  handlers: {
    properties?: (full: string) => unknown;
    downloadToBuffer?: (full: string) => unknown;
    download?: (full: string) => unknown;
    upload?: (full: string, data: Buffer, options: Record<string, unknown>) => unknown;
  },
  mode: AzureDownloadMode = 'buffer',
): { storage: Record<string, unknown>; identity: Record<string, unknown> } {
  const storage = {
    BlobServiceClient: class {
      getContainerClient(container: string) {
        return {
          getBlockBlobClient(key: string) {
            const full = `${container}/${key}`;
            const blob: Record<string, unknown> = {
              async getProperties() {
                return handlers.properties === undefined
                  ? { metadata: {} }
                  : handlers.properties(full);
              },
              async uploadData(data: Buffer, options: Record<string, unknown>) {
                return handlers.upload?.(full, data, options);
              },
            };
            if (mode === 'buffer') {
              blob.downloadToBuffer = async () =>
                handlers.downloadToBuffer === undefined
                  ? Buffer.alloc(0)
                  : handlers.downloadToBuffer(full);
            } else if (mode === 'download') {
              blob.download = async () =>
                handlers.download === undefined ? {} : handlers.download(full);
            }
            return blob;
          },
        };
      }
    },
  };
  const identity = { DefaultAzureCredential: class {} };
  return { storage, identity };
}

function awsNotFound(): Error {
  return Object.assign(new Error('not found'), {
    name: 'NoSuchKey',
    $metadata: { httpStatusCode: 404 },
  });
}

function preconditionFailed(): Error {
  return Object.assign(new Error('precondition'), {
    name: 'PreconditionFailed',
    statusCode: 412,
  });
}

function gcsNotFound(): Error {
  return Object.assign(new Error('not found'), { name: 'NotFound', statusCode: 404 });
}

function azureNotFound(): Error {
  return Object.assign(new Error('not found'), { name: 'BlobNotFound', statusCode: 404 });
}

describe('destination parsing and installation', () => {
  it('accepts each documented URI form and refuses malformed destinations', () => {
    const aws = fakeAwsStore();
    const gcs = fakeGcsStore();
    const azure = fakeAzureStore();
    expect(createArchiveStore('s3', 's3://bucket', { sdk: aws.sdk })).toBeInstanceOf(S3Store);
    expect(
      createArchiveStore('s3', 's3://bucket/prefix', { resolvePackage: () => true }),
    ).toBeInstanceOf(S3Store);
    expect(createArchiveStore('gcs', 'gs://bucket/prefix', { sdk: gcs.sdk })).toBeInstanceOf(
      GcsStore,
    );
    expect(createArchiveStore('gcs', 'gcs://bucket', { sdk: gcs.sdk })).toBeInstanceOf(GcsStore);
    for (const destination of [
      'azure://acct/container',
      'azure://acct/container/prefix',
      'https://acct.blob.core.windows.net/container/prefix',
      'https://acct.blob.core.windows.net/container',
    ]) {
      expect(
        createArchiveStore('azure-blob', destination, {
          sdk: azure.storage,
          identitySdk: azure.identity,
          resolvePackage: () => true,
        }),
      ).toBeInstanceOf(AzureBlobStore);
    }

    for (const [kind, destination] of [
      ['s3', 'not a uri'],
      ['s3', 's3://user:secret@bucket/prefix'],
      ['s3', 's3://bucket/prefix?token=1'],
      ['s3', 's3://bucket/prefix#fragment'],
      ['s3', 's3:///prefix'],
      ['gcs', 'gs://user:secret@bucket/prefix'],
      ['gcs', 'gs://bucket/prefix?token=1'],
      ['gcs', 'gs:///prefix'],
      ['azure-blob', 'not a uri'],
      ['azure-blob', 'azure:///container'],
      ['azure-blob', 'azure://acct'],
      ['azure-blob', 'azure://user:secret@acct/container/prefix'],
      ['azure-blob', 'azure://acct/container/prefix?token=1'],
      ['azure-blob', 'azure://acct/container/prefix#fragment'],
      ['azure-blob', 'https://acct.blob.core.windows.net'],
      ['azure-blob', 'https://example.com/container'],
    ] as const) {
      expect(() => createArchiveStore(kind, destination, { uriEnv: 'ARCHIVE_URI' })).toThrow(
        InvalidDestinationError,
      );
    }
    expect(() => createArchiveStore('ftp', 'ftp://bucket/prefix')).toThrow(InvalidDestinationError);
    // The resolver seam, and the default node-resolution probe, both report missing SDKs.
    expect(() => createArchiveStore('s3', 's3://bucket')).toThrow(AdapterNotInstalledError);
    expect(() => createArchiveStore('gcs', 'gs://bucket')).toThrow(AdapterNotInstalledError);
    expect(() =>
      createArchiveStore('azure-blob', 'azure://acct/container', {
        resolvePackage: (name) => name === '@azure/storage-blob',
      }),
    ).toThrow(AdapterNotInstalledError);
    expect(() =>
      createArchiveStore('azure-blob', 'azure://acct/container', {
        sdk: azure.storage,
        resolvePackage: () => false,
      }),
    ).toThrow(AdapterNotInstalledError);
  });

  it('refuses filesystem object keys that escape the destination root', async () => {
    const root = scratch();
    const source = spoolFile(scratch(), Buffer.from('bytes'));
    const store = new FilesystemStore(root);
    const sha = sha256Hex('bytes');
    await expect(store.commitData(source, '../escape.jsonl.gz', sha)).rejects.toBeInstanceOf(
      InvalidDestinationError,
    );
    await expect(
      store.commitManifest(Buffer.from('{},'), '../escape.manifest.json'),
    ).rejects.toBeInstanceOf(InvalidDestinationError);
  });
});

describe('S3 edge paths', () => {
  it('covers metadata fallbacks, body shapes and error classification', async () => {
    const bytes = Buffer.from('body');
    const sha = sha256Hex(bytes);
    const source = spoolFile(scratch(), bytes);
    const headResponses: unknown[] = [
      { Metadata: { aid_sha256: sha } },
      { Metadata: {} },
      { Metadata: { 'aid-sha256': 42 } },
      { Metadata: null },
      null,
    ];
    for (const response of headResponses) {
      const sdk = awsHandlers({
        head: () => response,
        get: () => ({ Body: bytes }),
      });
      await new S3Store({ bucket: 'b', prefix: '' }, sdk).commitData(source, 'seg.jsonl.gz', sha);
    }

    const manifest = Buffer.from('{"m":1}');
    const bodies: unknown[] = [
      manifest,
      new Uint8Array(manifest),
      manifest.toString('utf8'),
      { transformToByteArray: async () => new Uint8Array(manifest) },
      { transformToString: async () => manifest.toString('utf8') },
      { toString: () => manifest.toString('utf8') },
    ];
    for (const Body of bodies) {
      const sdk = awsHandlers({ get: () => ({ Body }) });
      await new S3Store({ bucket: 'b', prefix: '' }, sdk).commitManifest(manifest, 'm.json');
    }
    const nullBody = awsHandlers({ get: () => ({ Body: null }) });
    await expect(
      new S3Store({ bucket: 'b', prefix: '' }, nullBody).commitManifest(manifest, 'm.json'),
    ).rejects.toBeInstanceOf(ChecksumMismatchError);
    const nullResponse = awsHandlers({ get: () => null });
    await expect(
      new S3Store({ bucket: 'b', prefix: '' }, nullResponse).commitManifest(manifest, 'm.json'),
    ).rejects.toBeInstanceOf(ChecksumMismatchError);

    for (const [error, expected] of [
      [{ name: 'Forbidden', $metadata: { httpStatusCode: 403 } }, NonRetryableStoreError],
      [{ response: { ResponseMetadata: { HTTPStatusCode: 400 } } }, NonRetryableStoreError],
      [{ code: 401 }, NonRetryableStoreError],
      ['boom', StoreError],
    ] as const) {
      const sdk = awsHandlers({
        head: () => {
          throw error;
        },
      });
      await expect(
        new S3Store({ bucket: 'b', prefix: '' }, sdk).commitData(source, 'seg.jsonl.gz', sha),
      ).rejects.toBeInstanceOf(expected);
    }
    for (const error of [
      { response: { Error: { Code: 'AccessDenied' } } },
      Object.assign(new Error('slow'), { code: 'SlowDown' }),
      new Error('plain'),
    ]) {
      const sdk = awsHandlers({
        get: () => {
          throw error;
        },
      });
      await expect(
        new S3Store({ bucket: 'b', prefix: '' }, sdk).commitManifest(manifest, 'm.json'),
      ).rejects.toBeInstanceOf(StoreError);
    }
  });

  it('handles conditional-create races, put failures and missing source files', async () => {
    const bytes = Buffer.from('new');
    const sha = sha256Hex(bytes);
    const source = spoolFile(scratch(), bytes);
    const manifest = Buffer.from('{"m":1}');

    for (const outcome of ['same', 'different', 'missing'] as const) {
      let heads = 0;
      const sdk = awsHandlers({
        head: () => {
          heads += 1;
          if (heads === 1) throw awsNotFound();
          if (outcome === 'missing') throw awsNotFound();
          return {
            Metadata: { 'aid-sha256': outcome === 'same' ? sha : sha256Hex('other') },
          };
        },
        put: () => {
          throw preconditionFailed();
        },
      });
      const store = new S3Store({ bucket: 'b', prefix: '' }, sdk);
      if (outcome === 'same') await store.commitData(source, 'race.jsonl.gz', sha);
      else
        await expect(store.commitData(source, 'race.jsonl.gz', sha)).rejects.toBeInstanceOf(
          ChecksumMismatchError,
        );
    }

    for (const outcome of ['same', 'different', 'missing'] as const) {
      let gets = 0;
      const sdk = awsHandlers({
        get: () => {
          gets += 1;
          if (gets === 1) throw awsNotFound();
          if (outcome === 'missing') throw awsNotFound();
          return { Body: outcome === 'same' ? manifest : Buffer.from('other') };
        },
        put: () => {
          throw preconditionFailed();
        },
      });
      const store = new S3Store({ bucket: 'b', prefix: '' }, sdk);
      if (outcome === 'same') await store.commitManifest(manifest, 'race.manifest.json');
      else
        await expect(store.commitManifest(manifest, 'race.manifest.json')).rejects.toBeInstanceOf(
          ChecksumMismatchError,
        );
    }

    for (const [error, expected] of [
      [{ name: 'AccessDenied' }, NonRetryableStoreError],
      [Object.assign(new Error('busy'), { $metadata: { httpStatusCode: 503 } }), StoreError],
    ] as const) {
      const sdk = awsHandlers({
        head: () => {
          throw awsNotFound();
        },
        put: () => {
          throw error;
        },
      });
      await expect(
        new S3Store({ bucket: 'b', prefix: '' }, sdk).commitData(source, 'seg.jsonl.gz', sha),
      ).rejects.toBeInstanceOf(expected);
    }
    for (const [error, expected] of [
      [{ name: 'AccessDenied' }, NonRetryableStoreError],
      [new Error('busy'), StoreError],
    ] as const) {
      const sdk = awsHandlers({
        get: () => {
          throw awsNotFound();
        },
        put: () => {
          throw error;
        },
      });
      await expect(
        new S3Store({ bucket: 'b', prefix: '' }, sdk).commitManifest(manifest, 'm.json'),
      ).rejects.toBeInstanceOf(expected);
    }

    const missingSource = awsHandlers({
      head: () => {
        throw awsNotFound();
      },
    });
    await expect(
      new S3Store({ bucket: 'b', prefix: '' }, missingSource).commitData(
        join(scratch(), 'absent.jsonl.gz'),
        'seg.jsonl.gz',
        sha,
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('GCS edge paths', () => {
  it('covers metadata and download variants plus error classification', async () => {
    const bytes = Buffer.from('gcs');
    const sha = sha256Hex(bytes);
    const source = spoolFile(scratch(), bytes);
    for (const [metadata, downloaded] of [
      [{}, bytes],
      [{ metadata: null }, new Uint8Array(bytes)],
      [{ metadata: { 'aid-sha256': 42 } }, bytes.toString('utf8')],
    ] as [Record<string, unknown>, unknown][]) {
      const sdk = gcsHandlers({ metadata: () => [metadata], download: () => [downloaded] });
      await new GcsStore({ bucket: 'b', prefix: '' }, sdk).commitData(source, 'seg.jsonl.gz', sha);
    }
    let saves = 0;
    const notFoundMetadata = gcsHandlers({
      metadata: () => {
        throw gcsNotFound();
      },
      save: () => {
        saves += 1;
      },
    });
    await new GcsStore({ bucket: 'b', prefix: '' }, notFoundMetadata).commitData(
      source,
      'seg.jsonl.gz',
      sha,
    );
    expect(saves).toBe(1);
    const missingDownload = gcsHandlers({
      metadata: () => [{}],
      download: () => {
        throw gcsNotFound();
      },
      save: () => {
        saves += 1;
      },
    });
    await new GcsStore({ bucket: 'b', prefix: '' }, missingDownload).commitData(
      source,
      'seg.jsonl.gz',
      sha,
    );
    expect(saves).toBe(2);
    const deniedDownload = gcsHandlers({
      metadata: () => [{}],
      download: () => {
        throw { name: 'Forbidden', statusCode: 403 };
      },
    });
    await expect(
      new GcsStore({ bucket: 'b', prefix: '' }, deniedDownload).commitData(
        source,
        'seg.jsonl.gz',
        sha,
      ),
    ).rejects.toBeInstanceOf(NonRetryableStoreError);
    const deniedMetadata = gcsHandlers({
      metadata: () => {
        throw { name: 'Forbidden', statusCode: 403 };
      },
    });
    await expect(
      new GcsStore({ bucket: 'b', prefix: '' }, deniedMetadata).commitData(
        source,
        'seg.jsonl.gz',
        sha,
      ),
    ).rejects.toBeInstanceOf(NonRetryableStoreError);
    const mismatch = gcsHandlers({
      metadata: () => [{ metadata: { 'aid-sha256': sha256Hex('other') } }],
    });
    await expect(
      new GcsStore({ bucket: 'b', prefix: '' }, mismatch).commitData(source, 'seg.jsonl.gz', sha),
    ).rejects.toBeInstanceOf(ChecksumMismatchError);
    const manifest = Buffer.from('{"m":1}');
    const manifestMismatch = gcsHandlers({ download: () => [Buffer.from('other')] });
    await expect(
      new GcsStore({ bucket: 'b', prefix: '' }, manifestMismatch).commitManifest(
        manifest,
        'm.json',
      ),
    ).rejects.toBeInstanceOf(ChecksumMismatchError);
  });

  it('handles conditional-create races, upload failures and missing source files', async () => {
    const bytes = Buffer.from('gcs');
    const sha = sha256Hex(bytes);
    const source = spoolFile(scratch(), bytes);
    const manifest = Buffer.from('{"m":1}');
    for (const outcome of ['same', 'different', 'missing'] as const) {
      let calls = 0;
      const sdk = gcsHandlers({
        metadata: () => {
          calls += 1;
          if (calls === 1) throw gcsNotFound();
          if (outcome === 'missing') throw gcsNotFound();
          return [{ metadata: { 'aid-sha256': outcome === 'same' ? sha : sha256Hex('other') } }];
        },
        save: () => {
          throw preconditionFailed();
        },
      });
      const store = new GcsStore({ bucket: 'b', prefix: '' }, sdk);
      if (outcome === 'same') await store.commitData(source, 'race.jsonl.gz', sha);
      else
        await expect(store.commitData(source, 'race.jsonl.gz', sha)).rejects.toBeInstanceOf(
          ChecksumMismatchError,
        );
    }
    for (const outcome of ['same', 'different', 'missing'] as const) {
      let downloads = 0;
      const sdk = gcsHandlers({
        download: () => {
          downloads += 1;
          if (downloads === 1) throw gcsNotFound();
          if (outcome === 'missing') throw gcsNotFound();
          return [outcome === 'same' ? manifest : Buffer.from('other')];
        },
        save: () => {
          throw preconditionFailed();
        },
      });
      const store = new GcsStore({ bucket: 'b', prefix: '' }, sdk);
      if (outcome === 'same') await store.commitManifest(manifest, 'race.manifest.json');
      else
        await expect(store.commitManifest(manifest, 'race.manifest.json')).rejects.toBeInstanceOf(
          ChecksumMismatchError,
        );
    }
    for (const [error, expected] of [
      [{ name: 'Forbidden', statusCode: 403 }, NonRetryableStoreError],
      [Object.assign(new Error('busy'), { statusCode: 503 }), StoreError],
    ] as const) {
      const sdk = gcsHandlers({
        metadata: () => {
          throw gcsNotFound();
        },
        save: () => {
          throw error;
        },
      });
      await expect(
        new GcsStore({ bucket: 'b', prefix: '' }, sdk).commitData(source, 'seg.jsonl.gz', sha),
      ).rejects.toBeInstanceOf(expected);
      const manifestSdk = gcsHandlers({
        download: () => {
          throw gcsNotFound();
        },
        save: () => {
          throw error;
        },
      });
      await expect(
        new GcsStore({ bucket: 'b', prefix: '' }, manifestSdk).commitManifest(manifest, 'm.json'),
      ).rejects.toBeInstanceOf(expected);
    }
    const missingSource = gcsHandlers({
      metadata: () => {
        throw gcsNotFound();
      },
    });
    await expect(
      new GcsStore({ bucket: 'b', prefix: '' }, missingSource).commitData(
        join(scratch(), 'absent.jsonl.gz'),
        'seg.jsonl.gz',
        sha,
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('Azure Blob edge paths', () => {
  it('covers download shapes, metadata fallbacks and error classification', async () => {
    const manifest = Buffer.from('{"m":1}');
    const content = azureHandlers(
      { download: () => ({ contentAsByteArray: new Uint8Array(manifest) }) },
      'download',
    );
    await new AzureBlobStore(
      { accountUrl: 'https://acct.blob.core.windows.net', container: 'c', prefix: '' },
      content.storage,
      content.identity,
    ).commitManifest(manifest, 'm.json');
    const stream = azureHandlers(
      {
        download: () => ({
          readableStreamBody: (async function* () {
            yield Buffer.from('{"m"');
            yield ':1}';
          })(),
        }),
      },
      'download',
    );
    await new AzureBlobStore(
      { accountUrl: 'https://acct.blob.core.windows.net', container: 'c', prefix: '' },
      stream.storage,
      stream.identity,
    ).commitManifest(manifest, 'm.json');
    const empty = azureHandlers({ download: () => ({}) }, 'download');
    await expect(
      new AzureBlobStore(
        { accountUrl: 'https://acct.blob.core.windows.net', container: 'c', prefix: '' },
        empty.storage,
        empty.identity,
      ).commitManifest(manifest, 'm.json'),
    ).rejects.toBeInstanceOf(ChecksumMismatchError);
    const deniedDownload = azureHandlers(
      {
        download: () => {
          throw { name: 'Forbidden', statusCode: 403 };
        },
      },
      'download',
    );
    await expect(
      new AzureBlobStore(
        { accountUrl: 'https://acct.blob.core.windows.net', container: 'c', prefix: '' },
        deniedDownload.storage,
        deniedDownload.identity,
      ).commitManifest(manifest, 'm.json'),
    ).rejects.toBeInstanceOf(NonRetryableStoreError);
    let uploads = 0;
    const bare = azureHandlers(
      {
        upload: () => {
          uploads += 1;
        },
      },
      'bare',
    );
    await new AzureBlobStore(
      { accountUrl: 'https://acct.blob.core.windows.net', container: 'c', prefix: '' },
      bare.storage,
      bare.identity,
    ).commitManifest(manifest, 'm.json');
    expect(uploads).toBe(1);
    const bytes = Buffer.from('azure');
    const sha = sha256Hex(bytes);
    const source = spoolFile(scratch(), bytes);
    const propsNotFound = azureHandlers(
      {
        properties: () => {
          throw azureNotFound();
        },
        upload: () => undefined,
      },
      'bare',
    );
    await new AzureBlobStore(
      { accountUrl: 'https://acct.blob.core.windows.net', container: 'c', prefix: '' },
      propsNotFound.storage,
      propsNotFound.identity,
    ).commitData(source, 'seg.jsonl.gz', sha);
    const propsDenied = azureHandlers({
      properties: () => {
        throw { name: 'Forbidden', statusCode: 403 };
      },
    });
    await expect(
      new AzureBlobStore(
        { accountUrl: 'https://acct.blob.core.windows.net', container: 'c', prefix: '' },
        propsDenied.storage,
        propsDenied.identity,
      ).commitData(source, 'seg.jsonl.gz', sha),
    ).rejects.toBeInstanceOf(NonRetryableStoreError);
    let saved = 0;
    const recover = azureHandlers({
      properties: () => ({ metadata: {} }),
      downloadToBuffer: () => {
        throw azureNotFound();
      },
      upload: () => {
        saved += 1;
      },
    });
    await new AzureBlobStore(
      { accountUrl: 'https://acct.blob.core.windows.net', container: 'c', prefix: '' },
      recover.storage,
      recover.identity,
    ).commitData(source, 'seg.jsonl.gz', sha);
    expect(saved).toBe(1);
    const downloadDenied = azureHandlers({
      properties: () => ({ metadata: {} }),
      downloadToBuffer: () => {
        throw { name: 'Forbidden', statusCode: 403 };
      },
    });
    await expect(
      new AzureBlobStore(
        { accountUrl: 'https://acct.blob.core.windows.net', container: 'c', prefix: '' },
        downloadDenied.storage,
        downloadDenied.identity,
      ).commitData(source, 'seg.jsonl.gz', sha),
    ).rejects.toBeInstanceOf(NonRetryableStoreError);
    const metadataFallback = azureHandlers({
      properties: () => ({ metadata: undefined }),
      downloadToBuffer: () => bytes,
    });
    await new AzureBlobStore(
      { accountUrl: 'https://acct.blob.core.windows.net', container: 'c', prefix: '' },
      metadataFallback.storage,
      metadataFallback.identity,
    ).commitData(source, 'seg.jsonl.gz', sha);
    const mismatch = azureHandlers({
      properties: () => ({ metadata: { 'aid-sha256': sha256Hex('other') } }),
    });
    await expect(
      new AzureBlobStore(
        { accountUrl: 'https://acct.blob.core.windows.net', container: 'c', prefix: '' },
        mismatch.storage,
        mismatch.identity,
      ).commitData(source, 'seg.jsonl.gz', sha),
    ).rejects.toBeInstanceOf(ChecksumMismatchError);
  });

  it('handles conditional-create races, upload failures and missing source files', async () => {
    const bytes = Buffer.from('azure');
    const sha = sha256Hex(bytes);
    const source = spoolFile(scratch(), bytes);
    const manifest = Buffer.from('{"m":1}');
    for (const outcome of ['same', 'different', 'missing'] as const) {
      let calls = 0;
      const sdk = azureHandlers({
        properties: () => {
          calls += 1;
          if (calls === 1) throw azureNotFound();
          if (outcome === 'missing') throw azureNotFound();
          return {
            metadata: { 'aid-sha256': outcome === 'same' ? sha : sha256Hex('other') },
          };
        },
        upload: () => {
          throw preconditionFailed();
        },
        downloadToBuffer: () => bytes,
      });
      const store = new AzureBlobStore(
        { accountUrl: 'https://acct.blob.core.windows.net', container: 'c', prefix: '' },
        sdk.storage,
        sdk.identity,
      );
      if (outcome === 'same') await store.commitData(source, 'race.jsonl.gz', sha);
      else
        await expect(store.commitData(source, 'race.jsonl.gz', sha)).rejects.toBeInstanceOf(
          ChecksumMismatchError,
        );
    }
    for (const outcome of ['same', 'different', 'missing'] as const) {
      let downloads = 0;
      const sdk = azureHandlers(
        {
          download: () => {
            downloads += 1;
            if (downloads === 1) throw azureNotFound();
            if (outcome === 'missing') throw azureNotFound();
            return {
              contentAsByteArray: new Uint8Array(outcome === 'same' ? manifest : Buffer.from('x')),
            };
          },
          upload: () => {
            throw preconditionFailed();
          },
        },
        'download',
      );
      const store = new AzureBlobStore(
        { accountUrl: 'https://acct.blob.core.windows.net', container: 'c', prefix: '' },
        sdk.storage,
        sdk.identity,
      );
      if (outcome === 'same') await store.commitManifest(manifest, 'race.manifest.json');
      else
        await expect(store.commitManifest(manifest, 'race.manifest.json')).rejects.toBeInstanceOf(
          ChecksumMismatchError,
        );
    }
    for (const [error, expected] of [
      [{ name: 'Forbidden', statusCode: 403 }, NonRetryableStoreError],
      [Object.assign(new Error('busy'), { statusCode: 503 }), StoreError],
    ] as const) {
      const dataSdk = azureHandlers({
        properties: () => {
          throw azureNotFound();
        },
        upload: () => {
          throw error;
        },
      });
      await expect(
        new AzureBlobStore(
          { accountUrl: 'https://acct.blob.core.windows.net', container: 'c', prefix: '' },
          dataSdk.storage,
          dataSdk.identity,
        ).commitData(source, 'seg.jsonl.gz', sha),
      ).rejects.toBeInstanceOf(expected);
      const manifestSdk = azureHandlers({
        downloadToBuffer: () => {
          throw azureNotFound();
        },
        upload: () => {
          throw error;
        },
      });
      await expect(
        new AzureBlobStore(
          { accountUrl: 'https://acct.blob.core.windows.net', container: 'c', prefix: '' },
          manifestSdk.storage,
          manifestSdk.identity,
        ).commitManifest(manifest, 'm.json'),
      ).rejects.toBeInstanceOf(expected);
    }
    const missingSource = azureHandlers({
      properties: () => {
        throw azureNotFound();
      },
    });
    await expect(
      new AzureBlobStore(
        { accountUrl: 'https://acct.blob.core.windows.net', container: 'c', prefix: '' },
        missingSource.storage,
        missingSource.identity,
      ).commitData(join(scratch(), 'absent.jsonl.gz'), 'seg.jsonl.gz', sha),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
