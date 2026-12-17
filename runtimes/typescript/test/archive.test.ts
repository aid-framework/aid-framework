/**
 * RFC 0014 Phase 3: the TypeScript trace archive writer.
 *
 * These cover the Python-parity contract end to end: deterministic sampling, complete
 * traces only, gzip segments with manifest-last commit, spool retry/backoff and visible
 * eviction, checksum verification, idempotent resume, and shutdown/status reporting.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { resetArchiveState } from '../src/archive.js';
import type { ArchiveStore } from '../src/archive-store.js';
import {
  ChecksumMismatchError,
  NonRetryableStoreError,
  StoreError,
  sha256Hex,
} from '../src/archive-store.js';
import {
  archiveActive,
  archiveEnabled,
  archiveExportStatus,
  archiveStatusToJson,
  configureArchive,
  flushArchive,
  recordSpan,
  sampleTrace,
  shutdownArchive,
  shutdownObservability,
} from '../src/index.js';
import { flushLocalTrace, TRACE_DIR_ENV } from '../src/local-trace.js';
import { llmSpan, withLlmSpan } from '../src/tracing.js';

const created: string[] = [];

function scratch(prefix = 'aid-archive-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  await shutdownArchive(100).catch(() => undefined);
  resetArchiveState();
  delete process.env.AID_TRACE_ARCHIVE_URI;
  delete process.env.AID_TRACE_ARCHIVE_SPOOL_DIR;
  delete process.env.AID_TRACE_ARCHIVE_SEGMENT_MAX_BYTES;
  delete process.env.AID_TRACE_ARCHIVE_SEGMENT_MAX_AGE_SECONDS;
  delete process.env.AID_TRACE_ARCHIVE_QUEUE_MAX_TRACES;
  delete process.env.AID_TRACE_ARCHIVE_SPOOL_MAX_BYTES;
  delete process.env[TRACE_DIR_ENV];
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function spanRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    trace_id: 'a'.repeat(32),
    span_id: 'b'.repeat(16),
    parent_span_id: null,
    name: 'chat m',
    kind: 'CLIENT',
    started_at: '2026-12-17T10:00:00.000Z',
    ended_at: '2026-12-17T10:00:00.100Z',
    duration_ms: 100,
    attributes: {},
    events: [],
    status: null,
    ...overrides,
  };
}

class TransientStoreError extends StoreError {
  constructor() {
    super('transient');
    this.name = 'TransientStoreError';
  }
}

class MemoryStore implements ArchiveStore {
  readonly kind = 'filesystem' as const;
  readonly data = new Map<string, Buffer>();
  readonly manifests = new Map<string, Buffer>();
  dataAttempts = 0;
  manifestAttempts = 0;
  failData = 0;
  failManifest = 0;
  failDataWith: Error = new TransientStoreError();
  failManifestWith: Error = new TransientStoreError();

  async commitData(sourcePath: string, key: string, expectedSha: string): Promise<void> {
    this.dataAttempts += 1;
    if (this.failData > 0) {
      this.failData -= 1;
      throw this.failDataWith;
    }
    const bytes = readFileSync(sourcePath);
    const existing = this.data.get(key);
    if (existing !== undefined) {
      if (sha256Hex(existing) !== expectedSha) {
        throw new ChecksumMismatchError('existing object differs');
      }
      return;
    }
    if (sha256Hex(bytes) !== expectedSha) {
      throw new ChecksumMismatchError('source differs');
    }
    this.data.set(key, Buffer.from(bytes));
  }

  async commitManifest(rawManifest: Uint8Array, key: string): Promise<void> {
    this.manifestAttempts += 1;
    if (this.failManifest > 0) {
      this.failManifest -= 1;
      throw this.failManifestWith;
    }
    const body = Buffer.from(rawManifest);
    const existing = this.manifests.get(key);
    if (existing !== undefined) {
      if (!existing.equals(body)) throw new ChecksumMismatchError('manifest differs');
      return;
    }
    this.manifests.set(key, body);
  }
}

function manifestsIn(spool: string): string[] {
  return readdirSync(spool).filter((name) => name.endsWith('.manifest.json'));
}

function recordsFromGzip(bytes: Uint8Array): Record<string, unknown>[] {
  return gunzipSync(bytes)
    .toString('utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('archive configuration and sampling', () => {
  it('reports why an archive is inactive without exposing destination values', () => {
    expect(configureArchive({ serviceName: 'svc' })).toMatchObject({
      configured: false,
      reason: 'not-declared',
    });
    expect(
      configureArchive({ serviceName: 'svc', declared: 'ftp', uriEnv: 'TRACE_URI' }),
    ).toMatchObject({ configured: false, reason: 'unsupported-kind' });
    expect(
      configureArchive({
        serviceName: 'svc',
        declared: 'filesystem',
        managed: true,
        uriEnv: 'TRACE_URI',
      }),
    ).toMatchObject({ configured: false, reason: 'managed-unsupported' });
    expect(
      configureArchive({
        serviceName: 'svc',
        declared: 's3',
        retentionDays: 30,
        uriEnv: 'TRACE_URI',
      }),
    ).toMatchObject({ configured: false, reason: 'invalid-config' });
    expect(
      configureArchive({
        serviceName: 'svc',
        declared: 'filesystem',
        sampleRate: 0,
        uriEnv: 'TRACE_URI',
      }),
    ).toMatchObject({ configured: false, reason: 'invalid-config' });
    expect(
      configureArchive({
        serviceName: 'svc',
        declared: 'filesystem',
        content: 'raw',
        uriEnv: 'TRACE_URI',
      }),
    ).toMatchObject({ configured: false, reason: 'invalid-config' });
    expect(
      configureArchive({
        serviceName: 'svc',
        declared: 'filesystem',
        uriEnv: 'not_an_env_name',
      }),
    ).toMatchObject({ configured: false, reason: 'invalid-config' });

    const unset = configureArchive({
      serviceName: 'svc',
      declared: 'filesystem',
      uriEnv: 'TRACE_URI',
    });
    expect(unset).toMatchObject({ configured: false, reason: 'uri-env-unset' });
    expect(unset.detail).toContain('TRACE_URI');

    process.env.TRACE_URI = 'relative/archive';
    const invalid = configureArchive({
      serviceName: 'svc',
      declared: 'filesystem',
      uriEnv: 'TRACE_URI',
    });
    expect(invalid).toMatchObject({ configured: false, reason: 'uri-invalid' });
    expect(invalid.detail).toContain('TRACE_URI');
    expect(invalid.detail).not.toContain('relative/archive');

    delete process.env.TRACE_URI;
    process.env.TRACE_URI = 's3://secret-bucket/private-prefix';
    const missing = configureArchive({
      serviceName: 'svc',
      declared: 's3',
      uriEnv: 'TRACE_URI',
      resolvePackage: () => false,
    });
    expect(missing).toMatchObject({ configured: false, reason: 'adapter-not-installed' });
    expect(missing.detail).toContain('@aws-sdk/client-s3');
    expect(missing.detail).not.toContain('secret-bucket');
    delete process.env.TRACE_URI;
  });

  it('reports already-configured and spool-unavailable statuses', () => {
    const store = new MemoryStore();
    const spool = scratch();
    const first = configureArchive({
      serviceName: 'svc',
      declared: 'filesystem',
      uriEnv: 'TRACE_URI',
      spoolDir: spool,
      store,
    });
    expect(first.configured).toBe(true);
    expect(archiveActive()).toBe(true);
    expect(archiveEnabled()).toBe(true);
    expect(
      configureArchive({
        serviceName: 'svc',
        declared: 'filesystem',
        uriEnv: 'TRACE_URI',
        spoolDir: spool,
        store,
      }),
    ).toMatchObject({ configured: true, reason: 'already-configured' });

    resetArchiveState();
    const blocker = join(scratch(), 'not-a-directory');
    writeFileSync(blocker, 'x');
    expect(
      configureArchive({
        serviceName: 'svc',
        declared: 'filesystem',
        uriEnv: 'TRACE_URI',
        spoolDir: blocker,
        store,
      }),
    ).toMatchObject({ configured: false, reason: 'spool-unavailable' });
  });

  it('samples deterministically from the trace id, matching the Python hash', () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const digest = createHash('sha256').update(traceId).digest();
    const fraction = Number(BigInt(`0x${digest.subarray(0, 8).toString('hex')}`)) / 2 ** 64;
    expect(sampleTrace(traceId, 1)).toBe(true);
    expect(sampleTrace(traceId, 0)).toBe(false);
    expect(sampleTrace(traceId, fraction)).toBe(false);
    expect(sampleTrace(traceId, Math.min(1, fraction + 0.000001))).toBe(true);
    const seeded = createHash('sha256').update(`seed:${traceId}`).digest();
    const seededFraction = Number(BigInt(`0x${seeded.subarray(0, 8).toString('hex')}`)) / 2 ** 64;
    expect(sampleTrace(traceId, seededFraction, 'seed')).toBe(false);
    expect(sampleTrace(traceId, Math.min(1, seededFraction + 0.000001), 'seed')).toBe(true);
  });
});

describe('the archive writer', () => {
  it('seals complete traces into checksummed gzip segments with manifest last', async () => {
    const destination = scratch();
    const spool = scratch();
    process.env.AID_TRACE_ARCHIVE_URI = destination;
    const status = configureArchive({
      serviceName: 'svc',
      project: 'proj',
      deployment: 'api',
      declared: 'filesystem',
      uriEnv: 'AID_TRACE_ARCHIVE_URI',
      content: 'redacted',
      redaction: ['email', 'authorization'],
      spoolDir: spool,
    });
    expect(status).toMatchObject({ configured: true, reason: 'configured', kind: 'filesystem' });
    const child = spanRecord({
      span_id: 'c'.repeat(16),
      parent_span_id: 'b'.repeat(16),
      name: 'tool lookup',
      kind: 'INTERNAL',
    });
    const root = spanRecord({
      attributes: { 'aid.content.truncated': true, email: '[redacted:email]' },
    });
    recordSpan(child, { root: false, remainingOpen: true });
    expect(archiveExportStatus().queued_segments).toBe(0);
    recordSpan(root, { root: true, remainingOpen: false });

    const flushed = await flushArchive(5000);
    expect(flushed).toMatchObject({
      flushed: true,
      queued_segments: 0,
      uploaded_segments: 1,
      dropped_segments: 0,
    });
    expect(readdirSync(spool).filter((name) => name.endsWith('.jsonl.gz'))).toEqual([]);
    expect(manifestsIn(spool)).toEqual([]);

    const serviceDir = join(destination, 'svc', '2026', '12', '17');
    const manifestFiles = readdirSync(serviceDir).filter((name) => name.endsWith('.manifest.json'));
    expect(manifestFiles).toHaveLength(1);
    const manifest = JSON.parse(
      readFileSync(join(serviceDir, manifestFiles[0] as string), 'utf8'),
    ) as Record<string, unknown>;
    expect(manifest).toMatchObject({
      schema: 'aid.trace-archive.v1',
      span_count: 2,
      trace_count: 1,
      started_at: '2026-12-17T10:00:00.000Z',
      ended_at: '2026-12-17T10:00:00.100Z',
      service: 'svc',
      project: 'proj',
      deployment: 'api',
      content: 'redacted',
      redaction: ['authorization', 'email'],
      truncated: true,
      sample_rate: 1,
    });
    expect(typeof manifest.aid_version).toBe('string');
    const segmentName = manifest.segment as string;
    const segment = readFileSync(join(serviceDir, segmentName));
    expect(sha256Hex(segment)).toBe(manifest.sha256);
    const records = recordsFromGzip(segment);
    expect(records.map((record) => record.name)).toEqual(['tool lookup', 'chat m']);
    expect(records[1]?.attributes).toEqual({
      'aid.content.truncated': true,
      email: '[redacted:email]',
    });
    const summary = archiveExportStatus();
    expect(summary).toMatchObject({
      configured: true,
      uploaded_segments: 1,
      queued_segments: 0,
      dropped_segments: 0,
      retry_attempts: 0,
    });
    expect(summary.last_success_at).not.toBeNull();
    expect(archiveStatusToJson(summary)).toMatchObject({ uriEnv: 'AID_TRACE_ARCHIVE_URI' });
  });

  it('archives traces captured through the tracing wrapper without AID_TRACE_DIR', async () => {
    const destination = scratch();
    const spool = scratch();
    process.env.AID_TRACE_ARCHIVE_URI = destination;
    configureArchive({
      serviceName: 'wrapped',
      declared: 'filesystem',
      uriEnv: 'AID_TRACE_ARCHIVE_URI',
      spoolDir: spool,
    });
    expect(archiveEnabled()).toBe(true);
    await withLlmSpan({ model: 'outer' }, async () => {
      await withLlmSpan({ model: 'inner' }, async () => undefined);
    });
    await flushLocalTrace();
    const flushed = await flushArchive(5000);
    expect(flushed.flushed).toBe(true);
    // The wrapper generated the same trace id for both spans and archived them together.
    expect(existsSync(destination)).toBe(true);
    const manifestPath = findFile(destination, '.manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    expect(manifest.span_count).toBe(2);
    expect(manifest.trace_count).toBe(1);
    const segment = readFileSync(manifestPath.replace('.manifest.json', '.jsonl.gz'));
    const records = recordsFromGzip(segment);
    expect(records.map((record) => record.name)).toEqual(['chat inner', 'chat outer']);
    expect(records[0]?.parent_span_id).toBe(records[1]?.span_id);
    expect(records[0]?.trace_id).toBe(records[1]?.trace_id);
  });

  it('drops sampled-out traces entirely and archives sampled-in traces', async () => {
    const destination = scratch();
    const spool = scratch();
    process.env.AID_TRACE_ARCHIVE_URI = destination;
    const rate = 0.5;
    let accepted = '';
    let rejected = '';
    for (let index = 0; index < 1000 && (accepted === '' || rejected === ''); index += 1) {
      const candidate = index.toString(16).padStart(32, '0');
      if (sampleTrace(candidate, rate)) {
        if (accepted === '') accepted = candidate;
      } else if (rejected === '') {
        rejected = candidate;
      }
    }
    expect(accepted).not.toBe('');
    expect(rejected).not.toBe('');
    configureArchive({
      serviceName: 'sampled',
      declared: 'filesystem',
      uriEnv: 'AID_TRACE_ARCHIVE_URI',
      sampleRate: rate,
      spoolDir: spool,
    });
    recordSpan(spanRecord({ trace_id: rejected }), { root: true, remainingOpen: false });
    recordSpan(spanRecord({ trace_id: accepted }), { root: true, remainingOpen: false });
    const flushed = await flushArchive(5000);
    expect(flushed.flushed).toBe(true);
    const manifestPath = findFile(destination, '.manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    expect(manifest.span_count).toBe(1);
    expect(manifest.trace_count).toBe(1);
    expect(manifest.sample_rate).toBe(rate);
    const records = recordsFromGzip(
      readFileSync(manifestPath.replace('.manifest.json', '.jsonl.gz')),
    );
    expect(records[0]?.trace_id).toBe(accepted);
  });

  it('retries a partial upload without duplicating the segment or exposing a manifest early', async () => {
    const spool = scratch();
    const store = new MemoryStore();
    store.failManifest = 1;
    store.failManifestWith = new TransientStoreError();
    configureArchive({
      serviceName: 'retry',
      declared: 'filesystem',
      uriEnv: 'TRACE_URI',
      spoolDir: spool,
      store,
    });
    recordSpan(spanRecord(), { root: true, remainingOpen: false });
    const first = await flushArchive(5000);
    expect(first.flushed).toBe(false);
    expect(first.queued_segments).toBe(1);
    expect(first.uploaded_segments).toBe(0);
    expect(store.data.size).toBe(1);
    expect(store.manifests.size).toBe(0);
    expect(manifestsIn(spool)).toHaveLength(1);
    const statusAfterFailure = archiveExportStatus();
    expect(statusAfterFailure).toMatchObject({
      queued_segments: 1,
      uploaded_segments: 0,
      retry_attempts: 1,
      last_error_class: 'TransientStoreError',
    });

    const second = await flushArchive(5000);
    expect(second).toMatchObject({
      flushed: true,
      queued_segments: 0,
      uploaded_segments: 1,
    });
    expect(store.dataAttempts).toBe(2);
    expect(store.manifestAttempts).toBe(2);
    expect(store.data.size).toBe(1);
    expect(store.manifests.size).toBe(1);
    expect(manifestsIn(spool)).toEqual([]);
  });

  it('drops a non-retryable spool segment visibly instead of retrying forever', async () => {
    const spool = scratch();
    const store = new MemoryStore();
    store.failData = 10;
    store.failDataWith = new NonRetryableStoreError('denied');
    configureArchive({
      serviceName: 'denied',
      declared: 'filesystem',
      uriEnv: 'TRACE_URI',
      spoolDir: spool,
      store,
    });
    recordSpan(spanRecord(), { root: true, remainingOpen: false });
    const flushed = await flushArchive(5000);
    expect(flushed).toMatchObject({
      flushed: true,
      queued_segments: 0,
      uploaded_segments: 0,
      dropped_segments: 1,
    });
    expect(store.data.size).toBe(0);
    expect(readdirSync(spool)).toEqual([]);
    expect(archiveExportStatus()).toMatchObject({
      dropped_segments: 1,
      last_error_class: 'NonRetryableStoreError',
    });
  });

  it('evicts the oldest spool segment when the spool cap is exceeded', async () => {
    const spool = scratch();
    const store = new MemoryStore();
    store.failData = 10;
    configureArchive({
      serviceName: 'capped',
      declared: 'filesystem',
      uriEnv: 'TRACE_URI',
      spoolDir: spool,
      maxSpoolBytes: 1,
      store,
    });
    recordSpan(spanRecord(), { root: true, remainingOpen: false });
    const flushed = await flushArchive(5000);
    expect(flushed.dropped_segments).toBe(1);
    expect(flushed.queued_segments).toBe(0);
    expect(flushed.uploaded_segments).toBe(0);
    expect(readdirSync(spool)).toEqual([]);
    expect(archiveExportStatus().dropped_segments).toBe(1);
  });

  it('drops a spool pair whose segment no longer matches its manifest checksum', async () => {
    const spool = scratch();
    const segmentName = 'tampered.jsonl.gz';
    writeFileSync(join(spool, segmentName), Buffer.from('not-the-checksum'));
    writeFileSync(
      join(spool, 'tampered.manifest.json'),
      JSON.stringify({
        schema: 'aid.trace-archive.v1',
        segment: segmentName,
        sha256: 'f'.repeat(64),
        span_count: 1,
        trace_count: 1,
        started_at: '2026-12-17T10:00:00.000Z',
        ended_at: '2026-12-17T10:00:00.100Z',
        service: 'svc',
        project: 'proj',
        deployment: 'api',
        content: 'none',
        redaction: [],
        truncated: false,
        sample_rate: 1,
        aid_version: '0.0.0',
      }),
    );
    const store = new MemoryStore();
    configureArchive({
      serviceName: 'svc',
      declared: 'filesystem',
      uriEnv: 'TRACE_URI',
      spoolDir: spool,
      store,
    });
    const flushed = await flushArchive(5000);
    expect(flushed).toMatchObject({ flushed: true, queued_segments: 0, dropped_segments: 1 });
    expect(store.data.size).toBe(0);
    expect(readdirSync(spool)).toEqual([]);
    expect(archiveExportStatus().last_error_class).toBe('ChecksumMismatchError');
  });

  it('resumes by draining a pre-existing spool segment on the next configure', async () => {
    const spool = scratch();
    const firstStore = new MemoryStore();
    firstStore.failData = 10;
    configureArchive({
      serviceName: 'resume',
      declared: 'filesystem',
      uriEnv: 'TRACE_URI',
      spoolDir: spool,
      store: firstStore,
    });
    recordSpan(spanRecord(), { root: true, remainingOpen: false });
    const firstFlush = await flushArchive(5000);
    expect(firstFlush.queued_segments).toBe(1);
    const shutdown = await shutdownArchive(1000);
    expect(shutdown).toMatchObject({ flushed: false, queued_segments: 1 });
    expect(manifestsIn(spool)).toHaveLength(1);

    resetArchiveState();
    const secondStore = new MemoryStore();
    configureArchive({
      serviceName: 'resume',
      declared: 'filesystem',
      uriEnv: 'TRACE_URI',
      spoolDir: spool,
      store: secondStore,
    });
    const flushed = await flushArchive(5000);
    expect(flushed).toMatchObject({
      flushed: true,
      queued_segments: 0,
      uploaded_segments: 1,
    });
    expect(secondStore.data.size).toBe(1);
    expect(secondStore.manifests.size).toBe(1);
    expect(manifestsIn(spool)).toEqual([]);
  });

  it('shuts down through shutdownObservability and reports the archive signal', async () => {
    const destination = scratch();
    const spool = scratch();
    process.env.AID_TRACE_ARCHIVE_URI = destination;
    configureArchive({
      serviceName: 'shutdown',
      declared: 'filesystem',
      uriEnv: 'AID_TRACE_ARCHIVE_URI',
      spoolDir: spool,
    });
    recordSpan(spanRecord(), { root: true, remainingOpen: false });
    const result = await shutdownObservability(5000);
    expect(result.flushed).toBe(true);
    expect(result.signals).toContain('archive');
    expect(archiveActive()).toBe(false);
    expect(archiveEnabled()).toBe(false);
    expect(findFile(destination, '.jsonl.gz')).toBeTruthy();
    const again = await shutdownArchive(1000);
    expect(again).toMatchObject({
      flushed: true,
      queued_segments: 0,
      uploaded_segments: 1,
      dropped_segments: 0,
    });
  });

  it('ignores recordSpan when no archive is configured', async () => {
    expect(() => recordSpan(spanRecord(), { root: true, remainingOpen: false })).not.toThrow();
    const result = await flushArchive(100);
    expect(result.flushed).toBe(true);
    const shutdown = await shutdownArchive(100);
    expect(shutdown.flushed).toBe(true);
  });
});

function findFile(root: string, suffix: string): string {
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) break;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(path);
      else if (entry.isFile() && entry.name.endsWith(suffix)) return path;
    }
  }
  throw new Error(`no ${suffix} under ${root}`);
}

describe('local tracing without local trace directory', () => {
  it('still wraps spans when only the archive is active', async () => {
    const destination = scratch();
    const spool = scratch();
    process.env.AID_TRACE_ARCHIVE_URI = destination;
    configureArchive({
      serviceName: 'wrapped-only',
      declared: 'filesystem',
      uriEnv: 'AID_TRACE_ARCHIVE_URI',
      spoolDir: spool,
    });
    llmSpan({ model: 'single' }).end();
    await flushArchive(5000);
    expect(findFile(destination, '.manifest.json')).toBeTruthy();
  });
});
