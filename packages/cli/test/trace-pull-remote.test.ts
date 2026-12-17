/**
 * RFC 0014 Phase 3: `aid trace pull` from remote object-storage providers.
 *
 * Remote sources are exercised through the injectable `providers` seam on
 * {@link TracePullOptions} with an in-memory fake provider, so the tests run without any
 * cloud SDK installed. The fake source exposes only manifests from `listManifests()`
 * and records every `getObject` call, proving the pull path never asks for an orphan data
 * object and passes remote bytes through the same verification and destination rules as
 * local files.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { afterAll, describe, expect, it } from 'vitest';

import type {
  CliContext,
  CommandOutcome,
  TraceArchiveSource,
  TraceProviderModule,
  TracePullOptions,
  TracePullProviders,
} from '../src/index.js';
import { createContext, tracePull } from '../src/index.js';
import { aid, diagnosticsOf, emptyProject, type Project } from './helpers.js';

const created: Project[] = [];

function scratch(): Project {
  const made = emptyProject();
  created.push(made);
  return made;
}

afterAll(() => {
  for (const made of created) made.close();
});

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const PAYLOAD: Readonly<Record<string, unknown>> = {
  'gen_ai.request.model': 'gpt-x',
  'gen_ai.usage.input_tokens': 10,
  'gen_ai.usage.output_tokens': 5,
  'aid.cost.usd': 0.25,
  'aid.input.text': 'hello',
  'aid.output.text': 'world',
};

function span(
  overrides: { readonly trace_id?: string; readonly started_at?: string } = {},
): Record<string, unknown> {
  const started = overrides.started_at ?? '2026-10-01T10:00:00.000Z';
  return {
    trace_id: overrides.trace_id ?? 'trace-1',
    span_id: 'span-1',
    parent_span_id: null,
    name: 'chat',
    kind: 'CLIENT',
    started_at: started,
    ended_at: started,
    duration_ms: 100,
    attributes: PAYLOAD,
    events: [],
    status: { code: 'OK' },
  };
}

function jsonl(spans: readonly Record<string, unknown>[]): string {
  return `${spans.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
}

interface Fixture {
  readonly name: string;
  readonly gz: Buffer;
  readonly manifestBytes: Buffer;
  readonly dataKey: string;
  readonly manifestKey: string;
  readonly segment: string;
}

function segmentFixture(options: {
  readonly name: string;
  readonly day?: string;
  readonly traceId?: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly manifestOverrides?: Record<string, unknown>;
}): Fixture {
  const day = options.day ?? '01';
  const startedAt = options.startedAt ?? '2026-10-01T10:00:00.000Z';
  const endedAt = options.endedAt ?? '2026-10-01T10:00:01.000Z';
  const spans = [span({ trace_id: options.traceId ?? options.name, started_at: startedAt })];
  const gz = gzipSync(Buffer.from(jsonl(spans), 'utf8'));
  const segment = `${options.name}.jsonl.gz`;
  const manifest = {
    schema: 'aid.trace-archive.v1',
    segment,
    sha256: sha256(gz),
    span_count: spans.length,
    trace_count: 1,
    started_at: startedAt,
    ended_at: endedAt,
    service: 'support-copilot',
    project: 'support-copilot',
    deployment: 'api',
    content: 'redacted',
    redaction: ['email'],
    truncated: false,
    sample_rate: 1,
    aid_version: '0.1.223',
    ...options.manifestOverrides,
  };
  const dir = `service/2026/10/${day}`;
  return {
    name: options.name,
    gz,
    manifestBytes: Buffer.from(`${JSON.stringify(manifest)}\n`, 'utf8'),
    dataKey: `${dir}/${segment}`,
    manifestKey: `${dir}/${options.name}.manifest.json`,
    segment,
  };
}

function objectsOf(
  fixtures: readonly Fixture[],
  extra: Readonly<Record<string, Uint8Array>> = {},
): Record<string, Uint8Array> {
  const objects: Record<string, Uint8Array> = { ...extra };
  for (const fixture of fixtures) {
    objects[fixture.dataKey] = fixture.gz;
    objects[fixture.manifestKey] = fixture.manifestBytes;
  }
  return objects;
}

interface MemoryProvider {
  readonly module: TraceProviderModule;
  readonly fetches: string[];
  readonly createRequests: string[];
  listCalls(): number;
}

interface MemoryProviderOverrides {
  readonly get?: (relativePath: string) => Uint8Array | undefined | Promise<Uint8Array | undefined>;
  readonly list?: () => Promise<readonly string[]>;
}

function memoryProvider(
  uri: string,
  objects: Readonly<Record<string, Uint8Array>>,
  overrides: MemoryProviderOverrides = {},
): MemoryProvider {
  const store = new Map(Object.entries(objects));
  const fetches: string[] = [];
  const createRequests: string[] = [];
  let listCalls = 0;
  const source: TraceArchiveSource = {
    uri,
    async listManifests(): Promise<readonly string[]> {
      listCalls += 1;
      if (overrides.list !== undefined) return await overrides.list();
      return [...store.keys()].filter((key) => key.endsWith('.manifest.json')).sort();
    },
    async getObject(relativePath: string): Promise<Uint8Array> {
      fetches.push(relativePath);
      if (overrides.get !== undefined) {
        const custom = await overrides.get(relativePath);
        if (custom !== undefined) return custom;
      }
      const value = store.get(relativePath);
      if (value === undefined) {
        throw Object.assign(new Error('missing object secret-body'), {
          code: 'AID_TRACE_PROVIDER_NOT_FOUND',
          statusCode: 404,
        });
      }
      return value;
    },
  };
  return {
    module: {
      async createSource(requested: string): Promise<TraceArchiveSource> {
        createRequests.push(requested);
        return source;
      },
    },
    fetches,
    createRequests,
    listCalls: () => listCalls,
  };
}

function contextFor(root: string): CliContext {
  return createContext({ cwd: root, stdout: () => {}, stderr: () => {} });
}

function optionsOf(
  from: string,
  to: string,
  overrides: Partial<TracePullOptions> = {},
): TracePullOptions {
  return {
    from,
    to,
    since: undefined,
    until: undefined,
    limit: undefined,
    verify: true,
    decompress: false,
    force: false,
    ...overrides,
  };
}

async function runPull(root: string, options: TracePullOptions): Promise<CommandOutcome> {
  return await tracePull(contextFor(root), options);
}

interface PullReport {
  readonly source: string;
  readonly destination: string;
  readonly listed: number;
  readonly matched: number;
  readonly selected: number;
  readonly pulled: number;
  readonly skipped: number;
  readonly failed: number;
  readonly since?: string;
  readonly until?: string;
  readonly limit?: number;
  readonly decompress?: boolean;
  readonly segments: readonly {
    readonly segment: string;
    readonly status: string;
  }[];
  readonly diagnostics: readonly {
    readonly code: string;
    readonly message: string;
    readonly hint?: string;
  }[];
}

function reportOf(outcome: CommandOutcome): PullReport {
  return outcome.report as unknown as PullReport;
}

function codesOf(outcome: CommandOutcome): readonly string[] {
  return outcome.diagnostics.map((diagnostic) => diagnostic.code);
}

function writeBytes(root: string, relPath: string, bytes: Uint8Array): void {
  const absolute = join(root, ...relPath.split('/'));
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, bytes);
}

function localFile(root: string, relPath: string): Buffer {
  return readFileSync(join(root, ...relPath.split('/')));
}

describe('aid trace pull: remote providers', () => {
  it('lists only manifests, never fetches an orphan data object, and downloads deterministically', async () => {
    const made = scratch();
    const old = segmentFixture({
      name: 'seg-old',
      startedAt: '2026-10-01T10:00:00.000Z',
      endedAt: '2026-10-01T10:00:01.000Z',
    });
    const fresh = segmentFixture({
      name: 'seg-new',
      day: '02',
      startedAt: '2026-10-02T10:00:00.000Z',
      endedAt: '2026-10-02T10:00:01.000Z',
    });
    const orphanKey = 'service/2026/10/01/orphan.jsonl.gz';
    const objects = objectsOf([old, fresh], {
      [orphanKey]: gzipSync(Buffer.from(jsonl([span({ trace_id: 'orphan' })]))),
    });
    const provider = memoryProvider('s3://bucket/archive/support', objects);
    const providers: TracePullProviders = { s3: provider.module };
    const source = 's3://bucket/archive/support';
    const destination = join(made.root, 'pulled');

    const first = await runPull(made.root, optionsOf(source, destination, { providers }));
    expect(first.exitCode).toBe(0);
    expect(reportOf(first)).toMatchObject({
      source,
      listed: 2,
      matched: 2,
      selected: 2,
      pulled: 2,
      skipped: 0,
      failed: 0,
    });
    expect(provider.listCalls()).toBe(1);
    expect(provider.createRequests).toEqual([source]);

    // Manifests are read in sorted key order, then segments newest-first; the orphan data
    // object is never fetched and never lands locally.
    expect(provider.fetches).toEqual([
      old.manifestKey,
      fresh.manifestKey,
      fresh.dataKey,
      old.dataKey,
    ]);
    expect(provider.fetches).not.toContain(orphanKey);

    expect(localFile(made.root, 'pulled/seg-new.jsonl.gz').equals(fresh.gz)).toBe(true);
    expect(localFile(made.root, 'pulled/seg-new.manifest.json').equals(fresh.manifestBytes)).toBe(
      true,
    );
    expect(localFile(made.root, 'pulled/seg-old.jsonl.gz').equals(old.gz)).toBe(true);
    expect(existsSync(join(destination, 'orphan.jsonl.gz'))).toBe(false);
    expect(reportOf(first).segments.map((entry) => entry.segment)).toEqual([
      'seg-new.jsonl.gz',
      'seg-old.jsonl.gz',
    ]);

    // A fresh destination gets the same deterministic order and bytes.
    const second = memoryProvider(source, objects);
    const copyDestination = join(made.root, 'pulled-copy');
    const again = await runPull(
      made.root,
      optionsOf(source, copyDestination, { providers: { s3: second.module } }),
    );
    expect(again.exitCode).toBe(0);
    expect(second.fetches).toEqual(provider.fetches);
    expect(localFile(made.root, 'pulled-copy/seg-new.jsonl.gz').equals(fresh.gz)).toBe(true);
    expect(localFile(made.root, 'pulled-copy/seg-old.jsonl.gz').equals(old.gz)).toBe(true);
  });

  it('routes each supported URI form to its provider kind', async () => {
    const made = scratch();
    const uris: readonly { readonly uri: string; readonly kind: 's3' | 'gcs' | 'azure-blob' }[] = [
      { uri: 's3://bucket/archive', kind: 's3' },
      { uri: 'gs://bucket/archive', kind: 'gcs' },
      { uri: 'gcs://bucket/archive', kind: 'gcs' },
      { uri: 'azure://acct/container/archive', kind: 'azure-blob' },
      { uri: 'az://acct/container/archive', kind: 'azure-blob' },
      { uri: 'azure-blob://acct/container/archive', kind: 'azure-blob' },
      {
        uri: 'https://acct.blob.core.windows.net/container/archive',
        kind: 'azure-blob',
      },
    ];
    for (const [index, entry] of uris.entries()) {
      const requested: string[] = [];
      let listed = 0;
      const module: TraceProviderModule = {
        async createSource(uri: string): Promise<TraceArchiveSource> {
          requested.push(uri);
          return {
            uri,
            async listManifests(): Promise<readonly string[]> {
              listed += 1;
              return [];
            },
            async getObject(): Promise<Uint8Array> {
              throw new Error('no objects expected');
            },
          };
        },
      };
      const outcome = await runPull(
        made.root,
        optionsOf(entry.uri, join(made.root, `dest-${index}`), {
          since: '2026-10-01',
          until: '2026-10-02',
          providers: { [entry.kind]: module },
        }),
      );
      expect(outcome.exitCode).toBe(0);
      expect(requested).toEqual([entry.uri]);
      expect(listed).toBe(1);
      expect(codesOf(outcome)).toEqual(['cli/trace-pull-empty']);
      expect(reportOf(outcome).source).toBe(entry.uri);
    }
  });

  it('skips verified files on resume and supports --decompress, --since/--until and --limit', async () => {
    const made = scratch();
    const old = segmentFixture({
      name: 'seg-old',
      day: '01',
      traceId: 'trace-old',
      startedAt: '2026-10-01T10:00:00.000Z',
      endedAt: '2026-10-01T10:00:01.000Z',
    });
    const mid = segmentFixture({
      name: 'seg-mid',
      day: '02',
      traceId: 'trace-mid',
      startedAt: '2026-10-02T10:00:00.000Z',
      endedAt: '2026-10-02T10:00:01.000Z',
    });
    const fresh = segmentFixture({
      name: 'seg-new',
      day: '03',
      traceId: 'trace-new',
      startedAt: '2026-10-03T10:00:00.000Z',
      endedAt: '2026-10-03T10:00:01.000Z',
    });
    const source = 'gs://bucket/archive';
    const objects = objectsOf([old, mid, fresh]);
    const provider = memoryProvider(source, objects);
    const providers: TracePullProviders = { gcs: provider.module };

    const resumeDestination = join(made.root, 'resume');
    const first = await runPull(
      made.root,
      optionsOf(source, resumeDestination, { providers, limit: '1' }),
    );
    expect(first.exitCode).toBe(0);
    expect(reportOf(first)).toMatchObject({
      listed: 3,
      matched: 3,
      selected: 1,
      pulled: 1,
      skipped: 0,
      failed: 0,
      limit: 1,
    });
    expect(existsSync(join(resumeDestination, 'seg-new.jsonl.gz'))).toBe(true);
    expect(existsSync(join(resumeDestination, 'seg-old.jsonl.gz'))).toBe(false);

    const fetchesAfterFirst = provider.fetches.length;
    const resumed = await runPull(
      made.root,
      optionsOf(source, resumeDestination, { providers, limit: '1' }),
    );
    expect(resumed.exitCode).toBe(0);
    expect(reportOf(resumed)).toMatchObject({ pulled: 0, skipped: 1, failed: 0 });
    expect(provider.fetches.length).toBeGreaterThan(fetchesAfterFirst);
    expect(reportOf(resumed).segments).toEqual([
      expect.objectContaining({ segment: 'seg-new.jsonl.gz', status: 'skipped' }),
    ]);

    const windowed = await runPull(
      made.root,
      optionsOf(source, join(made.root, 'window'), {
        providers,
        since: '2026-10-02T00:00:00Z',
        until: '2026-10-02T23:59:59Z',
        decompress: true,
      }),
    );
    expect(windowed.exitCode).toBe(0);
    expect(reportOf(windowed)).toMatchObject({
      listed: 3,
      matched: 1,
      selected: 1,
      pulled: 1,
      skipped: 0,
      failed: 0,
      decompress: true,
      since: '2026-10-02T00:00:00.000Z',
      until: '2026-10-02T23:59:59.000Z',
    });
    expect(readFileSync(join(made.root, 'window', 'seg-mid.jsonl'), 'utf8')).toContain(
      '"trace_id":"trace-mid"',
    );
    expect(existsSync(join(made.root, 'window', 'seg-new.jsonl.gz'))).toBe(false);
    expect(existsSync(join(made.root, 'window', 'seg-old.jsonl.gz'))).toBe(false);

    const limited = await runPull(
      made.root,
      optionsOf(source, join(made.root, 'limited'), { providers, limit: '2' }),
    );
    expect(limited.exitCode).toBe(0);
    expect(reportOf(limited)).toMatchObject({
      matched: 3,
      selected: 2,
      pulled: 2,
      failed: 0,
    });
    expect(existsSync(join(made.root, 'limited', 'seg-new.jsonl.gz'))).toBe(true);
    expect(existsSync(join(made.root, 'limited', 'seg-mid.jsonl.gz'))).toBe(true);
    expect(existsSync(join(made.root, 'limited', 'seg-old.jsonl.gz'))).toBe(false);
  });

  it('refuses a corrupt remote checksum and writes nothing for that segment', async () => {
    const made = scratch();
    const fixture = segmentFixture({ name: 'seg-bad' });
    const corrupt = Buffer.from(fixture.gz);
    corrupt[corrupt.length - 1] = (corrupt[corrupt.length - 1] ?? 0) ^ 0xff;
    const source = 's3://bucket/archive';
    const provider = memoryProvider(source, {
      ...objectsOf([fixture]),
      [fixture.dataKey]: corrupt,
    });
    const destination = join(made.root, 'pulled');

    const outcome = await runPull(
      made.root,
      optionsOf(source, destination, { providers: { s3: provider.module } }),
    );
    expect(outcome.exitCode).toBe(1);
    expect(codesOf(outcome)).toContain('cli/trace-pull-checksum');
    expect(reportOf(outcome)).toMatchObject({ pulled: 0, skipped: 0, failed: 1 });
    expect(existsSync(join(destination, 'seg-bad.jsonl.gz'))).toBe(false);
    expect(existsSync(join(destination, 'seg-bad.manifest.json'))).toBe(false);
  });

  it('counts partial failures, maps a missing segment, and keeps secrets out of diagnostics', async () => {
    const made = scratch();
    const good = segmentFixture({ name: 'seg-good', traceId: 'trace-good' });
    const denied = segmentFixture({ name: 'seg-denied', day: '02' });
    const missing = segmentFixture({ name: 'seg-missing', day: '03' });
    const objects = objectsOf([good, denied, missing]);
    delete objects[missing.dataKey];
    const secret = 'credential-secret-value and response-body-secret';
    const source = 'azure://acct/container/archive';
    const provider = memoryProvider(source, objects, {
      get: (relativePath) => {
        if (relativePath === denied.dataKey) {
          throw Object.assign(new Error(secret), {
            name: 'AccessDenied',
            code: 'AccessDenied',
            statusCode: 403,
            body: secret,
          });
        }
        return undefined;
      },
    });
    const destination = join(made.root, 'partial');

    const outcome = await runPull(
      made.root,
      optionsOf(source, destination, { providers: { 'azure-blob': provider.module } }),
    );
    expect(outcome.exitCode).toBe(1);
    expect(reportOf(outcome)).toMatchObject({
      listed: 3,
      matched: 3,
      selected: 3,
      pulled: 1,
      skipped: 0,
      failed: 2,
    });
    expect(existsSync(join(destination, 'seg-good.jsonl.gz'))).toBe(true);
    expect(existsSync(join(destination, 'seg-denied.jsonl.gz'))).toBe(false);
    expect(existsSync(join(destination, 'seg-missing.jsonl.gz'))).toBe(false);

    const messages = outcome.diagnostics.map((diagnostic) => diagnostic.message);
    expect(messages.some((message) => message.includes('AccessDenied (status 403)'))).toBe(true);
    expect(messages.some((message) => message.includes('references missing segment'))).toBe(true);
    expect(codesOf(outcome)).toContain('cli/trace-pull-checksum');
    expect(codesOf(outcome)).toContain('cli/trace-pull-manifest-invalid');
    expect(JSON.stringify(outcome.report)).not.toContain('credential-secret-value');
    expect(JSON.stringify(outcome.report)).not.toContain('response-body-secret');
    expect(JSON.stringify(outcome.diagnostics)).not.toContain('credential-secret-value');
    expect(outcome.text).not.toContain('credential-secret-value');
  });

  it('requires --force to replace a mismatching destination file', async () => {
    const made = scratch();
    const fixture = segmentFixture({ name: 'seg-force' });
    const source = 's3://bucket/archive';
    const provider = memoryProvider(source, objectsOf([fixture]));
    const providers: TracePullProviders = { s3: provider.module };
    const destination = join(made.root, 'force-dest');

    const first = await runPull(made.root, optionsOf(source, destination, { providers }));
    expect(first.exitCode).toBe(0);
    writeBytes(made.root, 'force-dest/seg-force.jsonl.gz', Buffer.from('different bytes\n'));

    const refused = await runPull(made.root, optionsOf(source, destination, { providers }));
    expect(refused.exitCode).toBe(1);
    expect(codesOf(refused)).toContain('cli/trace-pull-would-overwrite');
    expect(reportOf(refused)).toMatchObject({ pulled: 0, skipped: 0, failed: 1 });
    expect(localFile(made.root, 'force-dest/seg-force.jsonl.gz').toString()).toBe(
      'different bytes\n',
    );

    const forced = await runPull(
      made.root,
      optionsOf(source, destination, { providers, force: true }),
    );
    expect(forced.exitCode).toBe(0);
    expect(reportOf(forced)).toMatchObject({ pulled: 1, failed: 0 });
    expect(localFile(made.root, 'force-dest/seg-force.jsonl.gz').equals(fixture.gz)).toBe(true);
  });

  it('reports an invalid remote manifest and fails partial results as local files do', async () => {
    const made = scratch();
    const good = segmentFixture({ name: 'seg-good' });
    const bad = segmentFixture({ name: 'seg-bad' });
    const objects = objectsOf([good, bad]);
    objects[bad.manifestKey] = Buffer.from(JSON.stringify({ schema: 'wrong' }), 'utf8');
    const source = 's3://bucket/archive';
    const provider = memoryProvider(source, objects);

    const outcome = await runPull(
      made.root,
      optionsOf(source, join(made.root, 'invalid-manifest'), {
        providers: { s3: provider.module },
      }),
    );
    expect(outcome.exitCode).toBe(1);
    expect(reportOf(outcome)).toMatchObject({
      listed: 2,
      selected: 1,
      pulled: 1,
      failed: 1,
    });
    expect(codesOf(outcome)).toContain('cli/trace-pull-manifest-invalid');
    expect(existsSync(join(made.root, 'invalid-manifest', 'seg-good.jsonl.gz'))).toBe(true);
    expect(existsSync(join(made.root, 'invalid-manifest', 'seg-bad.jsonl.gz'))).toBe(false);
  });

  it('maps an async list failure to an unreadable source with class/status only', async () => {
    const made = scratch();
    const secret = 'token=super-secret-list-body';
    const provider = memoryProvider(
      's3://bucket/archive',
      {},
      {
        list: async () => {
          throw Object.assign(new Error(secret), {
            name: 'AccessDenied',
            code: 'AccessDenied',
            statusCode: 403,
            responseBody: secret,
          });
        },
      },
    );
    const outcome = await runPull(
      made.root,
      optionsOf('s3://bucket/archive', join(made.root, 'list-fail'), {
        providers: { s3: provider.module },
      }),
    );
    expect(outcome.exitCode).toBe(1);
    expect(codesOf(outcome)).toEqual(['cli/trace-pull-source-invalid']);
    expect(outcome.diagnostics[0]?.message).toContain('AccessDenied (status 403)');
    expect(JSON.stringify(outcome.report)).not.toContain('super-secret-list-body');
    expect(provider.fetches).toEqual([]);
  });

  it('refuses a source URI containing credentials without echoing it', async () => {
    const made = scratch();
    const outcome = await runPull(
      made.root,
      optionsOf('s3://user:super-secret@bucket/archive', join(made.root, 'credentials'), {
        providers: { s3: memoryProvider('s3://bucket', {}).module },
      }),
    );
    expect(outcome.exitCode).toBe(2);
    expect(codesOf(outcome)).toEqual(['cli/trace-pull-source-invalid']);
    expect(JSON.stringify(outcome.report)).not.toContain('super-secret');
    expect(outcome.text).not.toContain('super-secret');
  });
});

describe('aid trace pull: provider adapter resolution', () => {
  it('names the companion package when a provider package is not installed', () => {
    const made = scratch();
    const cases: readonly {
      readonly uri: string;
      readonly provider: string;
      readonly pkg: string;
      readonly sdk: string;
    }[] = [
      {
        uri: 's3://bucket/prefix',
        provider: 's3',
        pkg: '@aid-framework/trace-provider-s3',
        sdk: '@aws-sdk/client-s3',
      },
      {
        uri: 'gs://bucket/prefix',
        provider: 'gcs',
        pkg: '@aid-framework/trace-provider-gcs',
        sdk: '@google-cloud/storage',
      },
      {
        uri: 'azure://acct/container/prefix',
        provider: 'azure-blob',
        pkg: '@aid-framework/trace-provider-azure',
        sdk: '@azure/storage-blob',
      },
      {
        uri: 'https://acct.blob.core.windows.net/container/prefix',
        provider: 'azure-blob',
        pkg: '@aid-framework/trace-provider-azure',
        sdk: '@azure/identity',
      },
    ];
    for (const testCase of cases) {
      const run = aid(made, [
        'trace',
        'pull',
        '--from',
        testCase.uri,
        '--to',
        join(made.root, 'to'),
        '--json',
      ]);
      expect(run.code).toBe(2);
      const diagnostics = diagnosticsOf(run);
      expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
        'cli/trace-pull-adapter-missing',
      ]);
      expect(diagnostics[0]?.hint).toContain(testCase.pkg);
      expect(diagnostics[0]?.hint).toContain(testCase.sdk);
      expect(diagnostics[0]?.message).toContain(testCase.provider);
    }
  });

  it('returns adapter-missing when an injected provider reports its SDK is missing', async () => {
    const made = scratch();
    const secret = 'sdk-config-secret-value';
    const provider: TraceProviderModule = {
      async createSource(): Promise<TraceArchiveSource> {
        throw Object.assign(new Error(secret), {
          code: 'AID_TRACE_PROVIDER_SDK_MISSING',
          errorClass: 'sdk-missing',
        });
      },
    };
    const outcome = await runPull(
      made.root,
      optionsOf('gs://bucket/prefix', join(made.root, 'to'), {
        providers: { gcs: provider },
      }),
    );
    expect(outcome.exitCode).toBe(2);
    expect(codesOf(outcome)).toEqual(['cli/trace-pull-adapter-missing']);
    expect(outcome.diagnostics[0]?.hint).toContain('@aid-framework/trace-provider-gcs');
    expect(outcome.diagnostics[0]?.hint).toContain('@google-cloud/storage');
    expect(JSON.stringify(outcome.report)).not.toContain(secret);
  });

  it('maps an invalid provider URI to source-invalid and an unexpected open failure to exit 1', async () => {
    const made = scratch();
    const invalid: TraceProviderModule = {
      async createSource(): Promise<TraceArchiveSource> {
        throw Object.assign(new Error('secret-uri-value'), {
          code: 'AID_TRACE_PROVIDER_URI_INVALID',
          errorClass: 'invalid-uri',
        });
      },
    };
    const invalidOutcome = await runPull(
      made.root,
      optionsOf('azure://acct', join(made.root, 'invalid'), {
        providers: { 'azure-blob': invalid },
      }),
    );
    expect(invalidOutcome.exitCode).toBe(2);
    expect(codesOf(invalidOutcome)).toEqual(['cli/trace-pull-source-invalid']);
    expect(invalidOutcome.diagnostics[0]?.message).toContain('invalid-uri');
    expect(JSON.stringify(invalidOutcome.report)).not.toContain('secret-uri-value');

    const broken: TraceProviderModule = {
      async createSource(): Promise<TraceArchiveSource> {
        throw Object.assign(new Error('secret-open-value'), {
          name: 'ConfigurationError',
          errorClass: 'ConfigurationError',
          statusCode: 500,
        });
      },
    };
    const brokenOutcome = await runPull(
      made.root,
      optionsOf('s3://bucket/prefix', join(made.root, 'broken'), {
        providers: { s3: broken },
      }),
    );
    expect(brokenOutcome.exitCode).toBe(1);
    expect(codesOf(brokenOutcome)).toEqual(['cli/trace-pull-source-invalid']);
    expect(brokenOutcome.diagnostics[0]?.message).toContain('ConfigurationError (status 500)');
    expect(JSON.stringify(brokenOutcome.report)).not.toContain('secret-open-value');
  });
});
