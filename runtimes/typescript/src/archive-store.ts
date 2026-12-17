/**
 * Optional destination adapters for the evaluation trace archive (RFC 0014 Phase 3).
 *
 * The archive writer seals segments in a local spool, then commits each pair to a
 * destination through the small protocol in this module. Filesystem keeps the Phase 2
 * atomic-rename contract; the object stores use the official provider SDKs, imported
 * lazily when that destination is configured so a default install pulls no cloud
 * dependency. A missing SDK is reported as `adapter-not-installed` naming the optional
 * packages that supply it.
 *
 * Every commit is idempotent by object key and checksum: a segment is written before its
 * manifest, a retry re-checks an existing object instead of overwriting it, and a
 * conflicting object is refused rather than silently replaced. Nothing here logs or echoes
 * the destination URI, credentials or span payloads; errors carry a class or a provider
 * error code only.
 */

import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  access,
  link,
  mkdir,
  open,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ARCHIVE_KINDS = ['filesystem', 's3', 'gcs', 'azure-blob'] as const;
export type ArchiveKind = (typeof ARCHIVE_KINDS)[number];

/** The optional packages (or Python extras) that supply each adapter. */
export const ADAPTER_PACKAGES: Readonly<Record<string, string>> = {
  s3: '@aws-sdk/client-s3',
  gcs: '@google-cloud/storage',
  'azure-blob': '@azure/storage-blob and @azure/identity',
};

export class StoreError extends Error {}

export class AdapterNotInstalledError extends StoreError {
  readonly kind: string;

  constructor(kind: string) {
    const packages = ADAPTER_PACKAGES[kind] ?? 'the matching archive adapter';
    super(
      `the ${kind} archive adapter is not installed; install ${packages} to honour ` +
        'observability.archive',
    );
    this.name = 'AdapterNotInstalledError';
    this.kind = kind;
  }
}

export class InvalidDestinationError extends StoreError {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidDestinationError';
  }
}

/** Authentication, validation or conflict refusal: retrying cannot succeed. */
export class NonRetryableStoreError extends StoreError {
  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableStoreError';
  }
}

export class ChecksumMismatchError extends NonRetryableStoreError {
  constructor(message: string) {
    super(message);
    this.name = 'ChecksumMismatchError';
  }
}

/** The destination operations the archive writer needs, one pair per segment. */
export interface ArchiveStore {
  readonly kind: ArchiveKind;
  /** Commit a sealed segment under `key`, verifying `expectedSha`. */
  commitData(sourcePath: string, key: string, expectedSha: string): Promise<void>;
  /** Commit a manifest under `key` after its segment is visible. */
  commitManifest(rawManifest: Uint8Array, key: string): Promise<void>;
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function sha256File(path: string): Promise<string> {
  return readFile(path).then((bytes) => sha256Hex(bytes));
}

export async function fsyncFile(path: string): Promise<void> {
  const handle = await open(path, 'r+', 0o600);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function atomicWriteBytes(path: string, data: Uint8Array): Promise<void> {
  const temp = join(dirname(path), `.${path.split(/[\\/]/).at(-1)}.tmp-${randomUUID()}`);
  try {
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}

/** Move `temp` to `final` without overwriting an existing file. */
async function commitNoClobber(temp: string, final: string): Promise<void> {
  try {
    await link(temp, final);
    await unlink(temp).catch(() => undefined);
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') throw error;
    try {
      await access(final, constants.F_OK);
      const exists = new Error('destination exists') as NodeJS.ErrnoException;
      exists.code = 'EEXIST';
      throw exists;
    } catch (probe) {
      if (probe === error) throw error;
      if ((probe as NodeJS.ErrnoException).code === 'EEXIST') throw probe;
    }
    await rename(temp, final);
  }
}

/** Parse a filesystem destination, or return undefined when it is not one. */
export function resolveFilesystemRoot(value: string): string | undefined {
  const lowered = value.toLowerCase();
  if (lowered.startsWith('file://')) {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      return undefined;
    }
    if (parsed.hostname !== '' && parsed.hostname !== 'localhost') return undefined;
    let path = fileURLToPath(parsed);
    if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(path)) path = path.slice(1);
    return path === '' ? undefined : path;
  }
  if (value.includes('://') || lowered.startsWith('file:')) return undefined;
  if (!isAbsolute(value)) return undefined;
  return value;
}

function splitKey(root: string, key: string): string {
  const dest = resolve(root, ...key.split('/'));
  const rel = relative(root, dest);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new InvalidDestinationError('archive object key escapes the destination root');
  }
  return dest;
}

class FilesystemStore implements ArchiveStore {
  readonly kind = 'filesystem' as const;
  readonly #root: string;

  constructor(root: string) {
    this.#root = root;
  }

  async commitData(sourcePath: string, key: string, expectedSha: string): Promise<void> {
    const dest = splitKey(this.#root, key);
    const dayDir = dirname(dest);
    await mkdir(dayDir, { recursive: true });
    const exists = await pathExists(dest);
    if (exists) {
      if ((await sha256File(dest)) !== expectedSha) {
        throw new ChecksumMismatchError('destination object exists with a different checksum');
      }
      return;
    }
    const temp = join(dayDir, `.${dest.split(/[\\/]/).at(-1)}.tmp-${randomUUID()}`);
    try {
      const data = await readFile(sourcePath);
      const handle = await open(temp, 'wx', 0o600);
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        await commitNoClobber(temp, dest);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if ((await sha256File(dest)) !== expectedSha) {
          throw new ChecksumMismatchError('destination object appeared with a different checksum');
        }
        return;
      }
      await fsyncFile(dest);
    } finally {
      await unlink(temp).catch(() => undefined);
    }
  }

  async commitManifest(rawManifest: Uint8Array, key: string): Promise<void> {
    const dest = splitKey(this.#root, key);
    const dayDir = dirname(dest);
    await mkdir(dayDir, { recursive: true });
    if (await pathExists(dest)) {
      if (!(await readFile(dest)).equals(Buffer.from(rawManifest))) {
        throw new ChecksumMismatchError('destination manifest exists with different content');
      }
      return;
    }
    const temp = join(dayDir, `.${dest.split(/[\\/]/).at(-1)}.tmp-${randomUUID()}`);
    try {
      await writeFile(temp, rawManifest, { flag: 'wx', mode: 0o600 });
      await fsyncFile(temp);
      try {
        await commitNoClobber(temp, dest);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (!(await readFile(dest)).equals(Buffer.from(rawManifest))) {
          throw new ChecksumMismatchError('destination manifest appeared with different content');
        }
      }
    } finally {
      await unlink(temp).catch(() => undefined);
    }
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

interface CloudLocation {
  readonly bucket: string;
  readonly prefix: string;
}

interface AzureLocation {
  readonly accountUrl: string;
  readonly container: string;
  readonly prefix: string;
}

function parseCloudUri(value: string, kind: 's3' | 'gcs'): CloudLocation | undefined {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (parsed.username !== '' || parsed.password !== '') return undefined;
  if (parsed.search !== '' || parsed.hash !== '') return undefined;
  if (kind === 's3' && parsed.protocol !== 's3:') return undefined;
  if (kind === 'gcs' && parsed.protocol !== 'gs:' && parsed.protocol !== 'gcs:') return undefined;
  const bucket = parsed.hostname.trim();
  if (bucket === '') return undefined;
  let start = 0;
  let end = parsed.pathname.length;
  while (start < end && parsed.pathname[start] === '/') start += 1;
  while (end > start && parsed.pathname[end - 1] === '/') end -= 1;
  return { bucket, prefix: parsed.pathname.slice(start, end) };
}

function parseAzureUri(value: string): AzureLocation | undefined {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (parsed.username !== '' || parsed.password !== '') return undefined;
  if (parsed.search !== '' || parsed.hash !== '') return undefined;
  if (parsed.protocol === 'azure:') {
    const account = parsed.hostname.trim();
    const parts = parsed.pathname.split('/').filter((part) => part !== '');
    if (account === '' || parts.length === 0) return undefined;
    return {
      accountUrl: `https://${account}.blob.core.windows.net`,
      container: parts[0] ?? '',
      prefix: parts.slice(1).join('/'),
    };
  }
  if (parsed.protocol === 'https:' && parsed.hostname.endsWith('.blob.core.windows.net')) {
    const parts = parsed.pathname.split('/').filter((part) => part !== '');
    if (parts.length === 0) return undefined;
    return {
      accountUrl: `https://${parsed.hostname}`,
      container: parts[0] ?? '',
      prefix: parts.slice(1).join('/'),
    };
  }
  return undefined;
}

function fullKey(prefix: string, key: string): string {
  return prefix === '' ? key : `${prefix}/${key}`;
}

const NON_RETRYABLE_CODES = new Set([
  'AccessDenied',
  'AllAccessDisabled',
  'AuthorizationHeaderMalformed',
  'BadRequest',
  'Forbidden',
  'InvalidAccessKeyId',
  'InvalidArgument',
  'InvalidBucketName',
  'InvalidRequest',
  'NoSuchBucket',
  'NoSuchKey',
  'SignatureDoesNotMatch',
  'Unauthorized',
]);

function errorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const record = error as Record<string, unknown>;
  if (typeof record.statusCode === 'number') return record.statusCode;
  const metadata = record.$metadata;
  if (typeof metadata === 'object' && metadata !== null) {
    const status = (metadata as Record<string, unknown>).httpStatusCode;
    if (typeof status === 'number') return status;
  }
  const response = record.response;
  if (typeof response === 'object' && response !== null) {
    const meta = (response as Record<string, unknown>).ResponseMetadata;
    if (typeof meta === 'object' && meta !== null) {
      const status = (meta as Record<string, unknown>).HTTPStatusCode;
      if (typeof status === 'number') return status;
    }
  }
  if (typeof record.code === 'number') return record.code;
  return undefined;
}

function errorCode(error: unknown): string {
  if (typeof error !== 'object' || error === null) return 'Error';
  const record = error as Record<string, unknown>;
  const response = record.response;
  if (typeof response === 'object' && response !== null) {
    const nested = (response as Record<string, unknown>).Error;
    if (typeof nested === 'object' && nested !== null) {
      const code = (nested as Record<string, unknown>).Code;
      if (typeof code === 'string') return code;
    }
  }
  if (typeof record.code === 'string') return record.code;
  if (typeof record.name === 'string') return record.name;
  return 'Error';
}

function isNotFound(error: unknown): boolean {
  const status = errorStatus(error);
  const code = errorCode(error);
  const name = typeof error === 'object' && error !== null ? (error as Error).name : '';
  return (
    status === 404 ||
    code === '404' ||
    code === 'NoSuchKey' ||
    code === 'NotFound' ||
    code === 'BlobNotFound' ||
    code === 'ResourceNotFoundError' ||
    name === 'NotFound' ||
    name === 'NoSuchKey' ||
    name === 'BlobNotFound' ||
    name === 'ResourceNotFoundError'
  );
}

function isNonRetryable(error: unknown): boolean {
  const status = errorStatus(error);
  if (status !== undefined && [400, 401, 403, 404, 405, 409, 422].includes(status)) return true;
  return NON_RETRYABLE_CODES.has(errorCode(error));
}

function isPreconditionConflict(error: unknown): boolean {
  const status = errorStatus(error);
  if (status === 409 || status === 412) return true;
  const name = typeof error === 'object' && error !== null ? (error as Error).name : '';
  const code = errorCode(error);
  return (
    [
      'PreconditionFailed',
      'ConditionalRequestConflict',
      'ResourceExistsError',
      'BlobAlreadyExists',
      'ConditionNotMet',
    ].includes(name) ||
    [
      'PreconditionFailed',
      'ConditionalRequestConflict',
      'ResourceExistsError',
      'BlobAlreadyExists',
      'ConditionNotMet',
    ].includes(code)
  );
}

function wrapProviderError(error: unknown): StoreError {
  if (error instanceof StoreError) return error;
  if (isNonRetryable(error)) {
    return new NonRetryableStoreError(`destination refused the request (${errorCode(error)})`);
  }
  const name =
    typeof error === 'object' && error !== null && 'name' in error
      ? (error as Error).name
      : 'Error';
  return new StoreError(`destination request failed (${name})`);
}

class PreconditionConflict extends Error {}

function requireSdk(
  kind: string,
  packageName: string,
  injected: unknown,
  resolver?: (name: string) => boolean,
): void {
  if (injected !== undefined) return;
  let available = false;
  if (resolver !== undefined) {
    available = resolver(packageName);
  } else {
    try {
      createRequire(import.meta.url).resolve(packageName);
      available = true;
    } catch {
      available = false;
    }
  }
  if (!available) throw new AdapterNotInstalledError(kind);
}

async function importSdk(specifier: string): Promise<Record<string, unknown>> {
  const loaded = await import(specifier);
  return loaded as Record<string, unknown>;
}

/** Wait for any lazily-loaded SDK module to become available and return it. */
async function dynamicSdk(
  injected: unknown,
  packageName: string,
): Promise<Record<string, unknown>> {
  if (injected !== undefined) return injected as Record<string, unknown>;
  return importSdk(packageName);
}

interface S3ClientLike {
  send(command: unknown): Promise<unknown>;
}

interface S3Module {
  S3Client: new (options?: Record<string, unknown>) => S3ClientLike;
  PutObjectCommand: new (input: Record<string, unknown>) => unknown;
  GetObjectCommand: new (input: Record<string, unknown>) => unknown;
  HeadObjectCommand: new (input: Record<string, unknown>) => unknown;
}

class S3Store implements ArchiveStore {
  readonly kind = 's3' as const;
  readonly #location: CloudLocation;
  readonly #sdk: S3Module | undefined;
  #client: S3ClientLike | undefined;

  constructor(location: CloudLocation, sdk?: unknown) {
    this.#location = location;
    this.#sdk = sdk as S3Module | undefined;
  }

  async #module(): Promise<S3Module> {
    if (this.#sdk !== undefined) return this.#sdk;
    return (await dynamicSdk(undefined, '@aws-sdk/client-s3')) as unknown as S3Module;
  }

  async #clientInstance(): Promise<S3ClientLike> {
    if (this.#client !== undefined) return this.#client;
    const sdk = await this.#module();
    this.#client = new sdk.S3Client({});
    return this.#client;
  }

  async #send(
    name: 'HeadObjectCommand' | 'GetObjectCommand' | 'PutObjectCommand',
    input: Record<string, unknown>,
  ): Promise<unknown> {
    const sdk = await this.#module();
    const client = await this.#clientInstance();
    const Command = sdk[name];
    return client.send(new Command(input));
  }

  async #downloadBytes(key: string): Promise<Buffer | undefined> {
    let response: unknown;
    try {
      response = await this.#send('GetObjectCommand', {
        Bucket: this.#location.bucket,
        Key: key,
      });
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw wrapProviderError(error);
    }
    if (typeof response !== 'object' || response === null) return Buffer.alloc(0);
    return bodyToBytes((response as Record<string, unknown>).Body);
  }

  async #downloadSha(key: string): Promise<string | undefined> {
    const bytes = await this.#downloadBytes(key);
    return bytes === undefined ? undefined : sha256Hex(bytes);
  }

  async #headSha(key: string): Promise<string | undefined> {
    let response: unknown;
    try {
      response = await this.#send('HeadObjectCommand', {
        Bucket: this.#location.bucket,
        Key: key,
      });
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw wrapProviderError(error);
    }
    if (typeof response === 'object' && response !== null) {
      const metadata = (response as Record<string, unknown>).Metadata;
      if (typeof metadata === 'object' && metadata !== null) {
        const meta = metadata as Record<string, unknown>;
        const stored = meta['aid-sha256'] ?? meta.aid_sha256;
        if (typeof stored === 'string') return stored;
      }
    }
    return this.#downloadSha(key);
  }

  async #put(key: string, body: Buffer, sha: string, kind: string): Promise<void> {
    const checksum = Buffer.from(sha, 'hex').toString('base64');
    try {
      await this.#send('PutObjectCommand', {
        Bucket: this.#location.bucket,
        Key: key,
        Body: body,
        IfNoneMatch: '*',
        ChecksumAlgorithm: 'SHA256',
        ChecksumSHA256: checksum,
        Metadata: { 'aid-sha256': sha, 'aid-kind': kind },
      });
    } catch (error) {
      if (isPreconditionConflict(error)) throw new PreconditionConflict();
      throw wrapProviderError(error);
    }
  }

  async commitData(sourcePath: string, key: string, expectedSha: string): Promise<void> {
    const full = fullKey(this.#location.prefix, key);
    const existing = await this.#headSha(full);
    if (existing !== undefined) {
      if (existing !== expectedSha) {
        throw new ChecksumMismatchError('destination object exists with a different checksum');
      }
      return;
    }
    try {
      await this.#put(full, await readFile(sourcePath), expectedSha, 'segment');
    } catch (error) {
      if (!(error instanceof PreconditionConflict)) throw error;
      const current = await this.#headSha(full);
      if (current === expectedSha) return;
      throw new ChecksumMismatchError('destination object appeared with a different checksum');
    }
  }

  async commitManifest(rawManifest: Uint8Array, key: string): Promise<void> {
    const full = fullKey(this.#location.prefix, key);
    const body = Buffer.from(rawManifest);
    const existing = await this.#downloadBytes(full);
    if (existing !== undefined) {
      if (!existing.equals(body)) {
        throw new ChecksumMismatchError('destination manifest exists with different content');
      }
      return;
    }
    const sha = sha256Hex(body);
    try {
      await this.#put(full, body, sha, 'manifest');
    } catch (error) {
      if (!(error instanceof PreconditionConflict)) throw error;
      const current = await this.#downloadBytes(full);
      if (current?.equals(body)) return;
      throw new ChecksumMismatchError('destination manifest appeared with different content');
    }
  }
}

async function bodyToBytes(body: unknown): Promise<Buffer> {
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (typeof body === 'object') {
    const candidate = body as Record<string, unknown>;
    if (typeof candidate.transformToByteArray === 'function') {
      const bytes = await (candidate.transformToByteArray as () => Promise<Uint8Array>)();
      return Buffer.from(bytes);
    }
    if (typeof candidate.transformToString === 'function') {
      return Buffer.from(await (candidate.transformToString as () => Promise<string>)(), 'utf8');
    }
  }
  return Buffer.from(String(body), 'utf8');
}

interface GcsFileLike {
  getMetadata(): Promise<[Record<string, unknown>, ...unknown[]]>;
  download(): Promise<[Buffer | Uint8Array | string, ...unknown[]]>;
  save(data: Uint8Array | string, options: Record<string, unknown>): Promise<void>;
}

interface GcsModule {
  Storage: new (
    options?: Record<string, unknown>,
  ) => {
    bucket(name: string): { file(key: string): GcsFileLike };
  };
}

class GcsStore implements ArchiveStore {
  readonly kind = 'gcs' as const;
  readonly #location: CloudLocation;
  readonly #sdk: GcsModule | undefined;
  #client: { bucket(name: string): { file(key: string): GcsFileLike } } | undefined;

  constructor(location: CloudLocation, sdk?: unknown) {
    this.#location = location;
    this.#sdk = sdk as GcsModule | undefined;
  }

  async #module(): Promise<GcsModule> {
    if (this.#sdk !== undefined) return this.#sdk;
    return (await dynamicSdk(undefined, '@google-cloud/storage')) as unknown as GcsModule;
  }

  async #file(key: string): Promise<GcsFileLike> {
    if (this.#client === undefined) {
      const sdk = await this.#module();
      this.#client = new sdk.Storage();
    }
    return this.#client.bucket(this.#location.bucket).file(fullKey(this.#location.prefix, key));
  }

  async #downloadBytes(file: GcsFileLike): Promise<Buffer | undefined> {
    try {
      const [data] = await file.download();
      if (Buffer.isBuffer(data)) return data;
      if (data instanceof Uint8Array) return Buffer.from(data);
      return Buffer.from(String(data), 'utf8');
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw wrapProviderError(error);
    }
  }

  async #existingSha(file: GcsFileLike): Promise<string | undefined> {
    let metadata: Record<string, unknown>;
    try {
      const [loaded] = await file.getMetadata();
      metadata = loaded;
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw wrapProviderError(error);
    }
    const custom = metadata.metadata;
    if (typeof custom === 'object' && custom !== null) {
      const stored = (custom as Record<string, unknown>)['aid-sha256'];
      if (typeof stored === 'string') return stored;
    }
    const bytes = await this.#downloadBytes(file);
    return bytes === undefined ? undefined : sha256Hex(bytes);
  }

  async #upload(file: GcsFileLike, body: Buffer, sha: string, kind: string): Promise<void> {
    try {
      await file.save(body, {
        resumable: false,
        preconditionOpts: { ifGenerationMatch: 0 },
        metadata: { metadata: { 'aid-sha256': sha, 'aid-kind': kind } },
      });
    } catch (error) {
      if (isPreconditionConflict(error)) throw new PreconditionConflict();
      throw wrapProviderError(error);
    }
  }

  async commitData(sourcePath: string, key: string, expectedSha: string): Promise<void> {
    const file = await this.#file(key);
    const existing = await this.#existingSha(file);
    if (existing !== undefined) {
      if (existing !== expectedSha) {
        throw new ChecksumMismatchError('destination object exists with a different checksum');
      }
      return;
    }
    try {
      await this.#upload(file, await readFile(sourcePath), expectedSha, 'segment');
    } catch (error) {
      if (!(error instanceof PreconditionConflict)) throw error;
      const current = await this.#existingSha(await this.#file(key));
      if (current === expectedSha) return;
      throw new ChecksumMismatchError('destination object appeared with a different checksum');
    }
  }

  async commitManifest(rawManifest: Uint8Array, key: string): Promise<void> {
    const file = await this.#file(key);
    const body = Buffer.from(rawManifest);
    const existing = await this.#downloadBytes(file);
    if (existing !== undefined) {
      if (!existing.equals(body)) {
        throw new ChecksumMismatchError('destination manifest exists with different content');
      }
      return;
    }
    const sha = sha256Hex(body);
    try {
      await this.#upload(file, body, sha, 'manifest');
    } catch (error) {
      if (!(error instanceof PreconditionConflict)) throw error;
      const current = await this.#downloadBytes(await this.#file(key));
      if (current?.equals(body)) return;
      throw new ChecksumMismatchError('destination manifest appeared with different content');
    }
  }
}

interface AzureBlobLike {
  getProperties(): Promise<{ metadata?: Record<string, string> }>;
  downloadToBuffer?(): Promise<Buffer>;
  download?(): Promise<{
    contentAsByteArray?: Uint8Array;
    readableStreamBody?: AsyncIterable<Uint8Array | string>;
  }>;
  uploadData(data: Buffer, options: Record<string, unknown>): Promise<unknown>;
}

interface AzureStorageModule {
  BlobServiceClient: new (
    accountUrl: string,
    credential: unknown,
    options?: Record<string, unknown>,
  ) => {
    getContainerClient(name: string): { getBlockBlobClient(key: string): AzureBlobLike };
  };
}

interface AzureIdentityModule {
  DefaultAzureCredential: new () => unknown;
}

class AzureBlobStore implements ArchiveStore {
  readonly kind = 'azure-blob' as const;
  readonly #location: AzureLocation;
  readonly #storageSdk: AzureStorageModule | undefined;
  readonly #identitySdk: AzureIdentityModule | undefined;
  #service:
    | {
        getContainerClient(name: string): { getBlockBlobClient(key: string): AzureBlobLike };
      }
    | undefined;

  constructor(location: AzureLocation, storageSdk?: unknown, identitySdk?: unknown) {
    this.#location = location;
    this.#storageSdk = storageSdk as AzureStorageModule | undefined;
    this.#identitySdk = identitySdk as AzureIdentityModule | undefined;
  }

  async #blob(key: string): Promise<AzureBlobLike> {
    if (this.#service === undefined) {
      const storage =
        this.#storageSdk ??
        ((await dynamicSdk(undefined, '@azure/storage-blob')) as unknown as AzureStorageModule);
      const identity =
        this.#identitySdk ??
        ((await dynamicSdk(undefined, '@azure/identity')) as unknown as AzureIdentityModule);
      const credential = new identity.DefaultAzureCredential();
      this.#service = new storage.BlobServiceClient(this.#location.accountUrl, credential);
    }
    return this.#service
      .getContainerClient(this.#location.container)
      .getBlockBlobClient(fullKey(this.#location.prefix, key));
  }

  async #downloadBytes(blob: AzureBlobLike): Promise<Buffer | undefined> {
    try {
      if (typeof blob.downloadToBuffer === 'function') {
        return await blob.downloadToBuffer();
      }
      if (typeof blob.download === 'function') {
        const response = await blob.download();
        if (response.contentAsByteArray !== undefined) {
          return Buffer.from(response.contentAsByteArray);
        }
        if (response.readableStreamBody !== undefined) {
          const chunks: Buffer[] = [];
          for await (const chunk of response.readableStreamBody) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          return Buffer.concat(chunks);
        }
        return Buffer.alloc(0);
      }
      return undefined;
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw wrapProviderError(error);
    }
  }

  async #existingSha(blob: AzureBlobLike): Promise<string | undefined> {
    let properties: { metadata?: Record<string, string> };
    try {
      properties = await blob.getProperties();
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw wrapProviderError(error);
    }
    const stored = properties.metadata?.['aid-sha256'];
    if (typeof stored === 'string') return stored;
    const bytes = await this.#downloadBytes(blob);
    return bytes === undefined ? undefined : sha256Hex(bytes);
  }

  async #upload(blob: AzureBlobLike, body: Buffer, sha: string, kind: string): Promise<void> {
    try {
      await blob.uploadData(body, {
        conditions: { ifNoneMatch: '*' },
        metadata: { 'aid-sha256': sha, 'aid-kind': kind },
      });
    } catch (error) {
      if (isPreconditionConflict(error)) throw new PreconditionConflict();
      throw wrapProviderError(error);
    }
  }

  async commitData(sourcePath: string, key: string, expectedSha: string): Promise<void> {
    const blob = await this.#blob(key);
    const existing = await this.#existingSha(blob);
    if (existing !== undefined) {
      if (existing !== expectedSha) {
        throw new ChecksumMismatchError('destination object exists with a different checksum');
      }
      return;
    }
    try {
      await this.#upload(blob, await readFile(sourcePath), expectedSha, 'segment');
    } catch (error) {
      if (!(error instanceof PreconditionConflict)) throw error;
      const current = await this.#existingSha(await this.#blob(key));
      if (current === expectedSha) return;
      throw new ChecksumMismatchError('destination object appeared with a different checksum');
    }
  }

  async commitManifest(rawManifest: Uint8Array, key: string): Promise<void> {
    const blob = await this.#blob(key);
    const body = Buffer.from(rawManifest);
    const existing = await this.#downloadBytes(blob);
    if (existing !== undefined) {
      if (!existing.equals(body)) {
        throw new ChecksumMismatchError('destination manifest exists with different content');
      }
      return;
    }
    const sha = sha256Hex(body);
    try {
      await this.#upload(blob, body, sha, 'manifest');
    } catch (error) {
      if (!(error instanceof PreconditionConflict)) throw error;
      const current = await this.#downloadBytes(await this.#blob(key));
      if (current?.equals(body)) return;
      throw new ChecksumMismatchError('destination manifest appeared with different content');
    }
  }
}

export interface CreateStoreOptions {
  /** The environment variable's name; validation errors name it, never the value. */
  readonly uriEnv?: string;
  /** Test seam: an injected SDK module (or pair via identitySdk for Azure). */
  readonly sdk?: unknown;
  readonly identitySdk?: unknown;
  /** Test seam: override optional package detection instead of probing node resolution. */
  readonly resolvePackage?: (name: string) => boolean;
}

/** Build the adapter for one declared destination. */
export function createArchiveStore(
  kind: string,
  destination: string,
  options: CreateStoreOptions = {},
): ArchiveStore {
  const uriEnv = options.uriEnv ?? 'AID_TRACE_ARCHIVE_URI';
  if (kind === 'filesystem') {
    const root = resolveFilesystemRoot(destination);
    if (root === undefined) {
      throw new InvalidDestinationError(
        `${uriEnv} must hold an absolute path or file:// URI for a filesystem archive`,
      );
    }
    return new FilesystemStore(root);
  }
  if (kind === 's3') {
    const location = parseCloudUri(destination, 's3');
    if (location === undefined) {
      throw new InvalidDestinationError(
        `${uriEnv} must hold an s3://<bucket>/<prefix> URI for an s3 archive`,
      );
    }
    requireSdk('s3', '@aws-sdk/client-s3', options.sdk, options.resolvePackage);
    return new S3Store(location, options.sdk);
  }
  if (kind === 'gcs') {
    const location = parseCloudUri(destination, 'gcs');
    if (location === undefined) {
      throw new InvalidDestinationError(
        `${uriEnv} must hold a gs://<bucket>/<prefix> URI for a gcs archive`,
      );
    }
    requireSdk('gcs', '@google-cloud/storage', options.sdk, options.resolvePackage);
    return new GcsStore(location, options.sdk);
  }
  if (kind === 'azure-blob') {
    const location = parseAzureUri(destination);
    if (location === undefined) {
      throw new InvalidDestinationError(
        `${uriEnv} must hold an azure://<account>/<container>/<prefix> or ` +
          'https://<account>.blob.core.windows.net/<container>/<prefix> URI for an ' +
          'azure-blob archive',
      );
    }
    requireSdk('azure-blob', '@azure/storage-blob', options.sdk, options.resolvePackage);
    requireSdk('azure-blob', '@azure/identity', options.identitySdk, options.resolvePackage);
    return new AzureBlobStore(location, options.sdk, options.identitySdk);
  }
  throw new InvalidDestinationError(
    `archive kind "${kind}" is not one of filesystem, s3, gcs or azure-blob`,
  );
}

export type { AzureLocation, CloudLocation };
export { AzureBlobStore, FilesystemStore, GcsStore, S3Store };

// `sep` and `join` are referenced by path helpers above; keep the imports live.
void sep;
void join;
