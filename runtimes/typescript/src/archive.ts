/**
 * The evaluation trace archive: complete, gzip-compressed JSONL segments with manifests.
 *
 * An operational OTLP collector is the right home for live debugging, but an evaluation
 * loop needs a durable, offline-readable corpus of production traces. This module is that
 * second lane for the TypeScript runtime (RFC 0014), matching the Python writer's wire
 * format: per-segment `.jsonl.gz` files and a `.manifest.json` committed last.
 *
 * Recording a finished span never awaits disk or network I/O. The wrapper appends the span
 * to a bounded in-memory per-trace buffer; a background loop serializes complete traces
 * into a spool directory, rotates segments by age and size, seals each one with a manifest,
 * and commits segment-before-manifest while retrying transient failures from the spool.
 * A trace is archived completely or not at all: sampling is a deterministic hash of the
 * trace id decided at the root, and a segment only becomes visible once both objects exist.
 *
 * Nothing here raises into a request. Bad configuration, an unset destination variable, an
 * unwritable spool or a failed upload are reported through `archiveExportStatus` and
 * `shutdownArchive`, with environment variable names -- never their values or any span
 * payload -- in the status.
 */

import { createHash, randomInt, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import {
  AdapterNotInstalledError,
  ARCHIVE_KINDS,
  type ArchiveKind,
  type ArchiveStore,
  atomicWriteBytes,
  ChecksumMismatchError,
  createArchiveStore,
  fsyncFile,
  InvalidDestinationError,
  NonRetryableStoreError,
  sha256File,
} from './archive-store.js';

export const ARCHIVE_SCHEMA = 'aid.trace-archive.v1';
export const DEFAULT_ARCHIVE_URI_ENV = 'AID_TRACE_ARCHIVE_URI';
export const DEFAULT_ARCHIVE_SAMPLE_RATE = 1;

/** Environment knobs for the writer. Defaults keep one segment bounded at a few MiB and a
 * few minutes, and cap memory and spool so an outage cannot grow without limit. */
export const SPOOL_DIR_ENV = 'AID_TRACE_ARCHIVE_SPOOL_DIR';
export const SEGMENT_MAX_BYTES_ENV = 'AID_TRACE_ARCHIVE_SEGMENT_MAX_BYTES';
export const SEGMENT_MAX_AGE_ENV = 'AID_TRACE_ARCHIVE_SEGMENT_MAX_AGE_SECONDS';
export const QUEUE_MAX_TRACES_ENV = 'AID_TRACE_ARCHIVE_QUEUE_MAX_TRACES';
export const SPOOL_MAX_BYTES_ENV = 'AID_TRACE_ARCHIVE_SPOOL_MAX_BYTES';

export const DEFAULT_SEGMENT_MAX_BYTES = 4 * 1024 * 1024;
export const DEFAULT_SEGMENT_MAX_AGE_SECONDS = 300;
export const DEFAULT_QUEUE_MAX_TRACES = 256;
export const DEFAULT_SPOOL_MAX_BYTES = 64 * 1024 * 1024;

const BASE_BACKOFF_MS = 50;
const MAX_BACKOFF_MS = 2000;
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const SAFE_COMPONENT = /[^A-Za-z0-9._-]+/g;
const HEX_SHA256 = /^[0-9a-f]{64}$/;

export type ArchiveReason =
  | 'configured'
  | 'already-configured'
  | 'not-declared'
  | 'invalid-config'
  | 'unsupported-kind'
  | 'managed-unsupported'
  | 'adapter-not-installed'
  | 'uri-env-unset'
  | 'uri-invalid'
  | 'spool-unavailable';

export interface ArchiveStatus {
  readonly configured: boolean;
  readonly reason: ArchiveReason;
  readonly kind: string;
  readonly uriEnv: string;
  readonly detail: string;
  readonly queued_segments: number;
  readonly uploaded_segments: number;
  readonly dropped_segments: number;
  readonly last_error_class: string | null;
  readonly last_success_at: string | null;
  readonly retry_attempts: number;
}

export function archiveStatusToJson(status: ArchiveStatus): Record<string, unknown> {
  return {
    configured: status.configured,
    reason: status.reason,
    kind: status.kind,
    uriEnv: status.uriEnv,
    detail: status.detail,
    queued_segments: status.queued_segments,
    uploaded_segments: status.uploaded_segments,
    dropped_segments: status.dropped_segments,
    last_error_class: status.last_error_class,
    last_success_at: status.last_success_at,
    retry_attempts: status.retry_attempts,
  };
}

export interface ArchiveShutdownStatus {
  readonly flushed: boolean;
  readonly queued_segments: number;
  readonly uploaded_segments: number;
  readonly dropped_segments: number;
  readonly detail: string;
}

export function archiveShutdownStatusToJson(
  status: ArchiveShutdownStatus,
): Record<string, unknown> {
  return {
    flushed: status.flushed,
    queued_segments: status.queued_segments,
    uploaded_segments: status.uploaded_segments,
    dropped_segments: status.dropped_segments,
    detail: status.detail,
  };
}

/** Decide whether one trace is archived, deterministically from its trace id. */
export function sampleTrace(traceId: string, sampleRate: number, seed?: string): boolean {
  if (sampleRate >= 1) return true;
  if (sampleRate <= 0 || !Number.isFinite(sampleRate)) return false;
  const material = seed === undefined || seed === '' ? traceId : `${seed}:${traceId}`;
  const digest = createHash('sha256').update(material, 'utf8').digest();
  const value = Number(BigInt(`0x${digest.subarray(0, 8).toString('hex')}`)) / 2 ** 64;
  return value < sampleRate;
}

export interface ConfigureArchiveOptions {
  readonly serviceName: string;
  readonly project?: string;
  readonly deployment?: string;
  /** The document's `observability.archive.kind`, or undefined when undeclared. */
  readonly declared?: string | null;
  readonly uriEnv?: string;
  readonly sampleRate?: number;
  readonly content?: string;
  readonly redaction?: readonly string[];
  readonly managed?: boolean;
  readonly retentionDays?: number | null;
  readonly spoolDir?: string;
  readonly maxSegmentBytes?: number;
  readonly maxSegmentAgeSeconds?: number;
  readonly queueMaxTraces?: number;
  readonly maxSpoolBytes?: number;
  /** Test seam: inject the destination store without installing an SDK. */
  readonly store?: ArchiveStore;
  /** Test seam: override optional SDK package detection. */
  readonly resolvePackage?: (name: string) => boolean;
}

interface ArchiveRecord {
  readonly trace_id?: unknown;
  readonly traceId?: unknown;
  readonly started_at?: unknown;
  readonly ended_at?: unknown;
  readonly attributes?: unknown;
  readonly [key: string]: unknown;
}

interface ArchiveConfig {
  readonly service: string;
  readonly project: string;
  readonly deployment: string;
  readonly kind: string;
  readonly uriEnv: string;
  readonly store: ArchiveStore;
  readonly spoolDir: string;
  readonly sampleRate: number;
  readonly content: string;
  readonly redaction: string[];
  readonly maxSegmentBytes: number;
  readonly maxSegmentAgeSeconds: number;
  readonly queueMaxTraces: number;
  readonly maxSpoolBytes: number;
}

function nowIso(): string {
  return new Date().toISOString();
}

function envInt(name: string, fallback: number): number {
  const raw = (process.env[name] ?? '').trim();
  if (raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) return fallback;
  return value;
}

function envFloat(name: string, fallback: number): number {
  const raw = (process.env[name] ?? '').trim();
  if (raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return value;
}

function sanitizeComponent(value: string, fallback: string): string {
  const replaced = value.replace(SAFE_COMPONENT, '-');
  let start = 0;
  let end = replaced.length;
  const isEdge = (char: string): boolean => char === '.' || char === '-';
  while (start < end && isEdge(replaced[start] ?? '')) start += 1;
  while (end > start && isEdge(replaced[end - 1] ?? '')) end -= 1;
  const cleaned = replaced.slice(start, end);
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return fallback;
  return cleaned;
}

function dateComponent(value: unknown): [string, string, string] {
  let parsed = typeof value === 'string' ? new Date(value) : new Date();
  if (Number.isNaN(parsed.getTime())) parsed = new Date();
  return [
    String(parsed.getUTCFullYear()).padStart(4, '0'),
    String(parsed.getUTCMonth() + 1).padStart(2, '0'),
    String(parsed.getUTCDate()).padStart(2, '0'),
  ];
}

function compactTimestamp(): string {
  const now = new Date();
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
  return (
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}T` +
    `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}` +
    `${pad(now.getUTCMilliseconds(), 3)}000Z`
  );
}

let cachedVersion: string | undefined;

function runtimeVersion(): string {
  if (cachedVersion !== undefined) return cachedVersion;
  try {
    // The package manifest sits one level above both src/ and dist/.
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    cachedVersion = typeof parsed.version === 'string' ? parsed.version : 'unknown';
  } catch {
    cachedVersion = 'unknown';
  }
  return cachedVersion;
}

/** Canonical JSON with recursively sorted keys, matching Python's `sort_keys=True`. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? 'null' : encoded;
  }
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`;
}

interface PendingTrace {
  spans: ArchiveRecord[];
  rootSeen: boolean;
  sequence: number;
}

interface ActiveSegment {
  readonly segmentId: string;
  readonly openedMs: number;
  readonly chunks: Buffer[];
  uncompressedBytes: number;
  spanCount: number;
  readonly traceIds: Set<string>;
  startedAt: string | undefined;
  endedAt: string | undefined;
  truncated: boolean;
}

interface Counters {
  queued: number;
  uploaded: number;
  dropped: number;
  lastErrorClass: string | null;
  lastSuccessAt: string | null;
  retryAttempts: number;
}

interface FlushWaiter {
  resolve(status: ArchiveShutdownStatus): void;
}

class ArchiveWriter {
  readonly #config: ArchiveConfig;
  readonly #pending = new Map<string, PendingTrace>();
  #sequence = 0;
  #accepting = true;
  readonly #counters: Counters = {
    queued: 0,
    uploaded: 0,
    dropped: 0,
    lastErrorClass: null,
    lastSuccessAt: null,
    retryAttempts: 0,
  };
  readonly #batches: ArchiveRecord[][] = [];
  #active: ActiveSegment | undefined;
  #retryAfterMs = 0;
  #backoffMs = BASE_BACKOFF_MS;
  #stopRequested = false;
  #finished = false;
  #wake: (() => void) | undefined;
  readonly #flushWaiters: FlushWaiter[] = [];
  readonly #loop: Promise<void>;

  constructor(config: ArchiveConfig) {
    this.#config = config;
    mkdirSync(config.spoolDir, { recursive: true, mode: 0o700 });
    this.#survivingSpoolSegments();
    this.#loop = this.#run().catch(() => undefined);
  }

  submitting(): boolean {
    return this.#accepting;
  }

  submit(record: ArchiveRecord, root: boolean, remainingOpen: boolean): void {
    const traceId = String(record.trace_id ?? record.traceId ?? '');
    if (traceId === '') return;
    if (!sampleTrace(traceId, this.#config.sampleRate)) return;
    if (!this.#accepting) return;
    let entry = this.#pending.get(traceId);
    let dropped = 0;
    if (entry === undefined) {
      if (this.#pending.size >= this.#config.queueMaxTraces) {
        let oldestKey: string | undefined;
        let oldestSequence = Number.POSITIVE_INFINITY;
        for (const [key, candidate] of this.#pending) {
          if (candidate.sequence < oldestSequence) {
            oldestSequence = candidate.sequence;
            oldestKey = key;
          }
        }
        if (oldestKey !== undefined) {
          this.#pending.delete(oldestKey);
          dropped += 1;
        }
      }
      this.#sequence += 1;
      entry = { spans: [], rootSeen: false, sequence: this.#sequence };
      this.#pending.set(traceId, entry);
    }
    entry.spans.push(record);
    if (root) entry.rootSeen = true;
    let batch: ArchiveRecord[] | undefined;
    if (entry.rootSeen && !remainingOpen) {
      this.#pending.delete(traceId);
      batch = entry.spans;
    }
    if (dropped > 0) this.#counters.dropped += dropped;
    if (batch !== undefined) this.#enqueue(batch);
  }

  #enqueue(batch: ArchiveRecord[]): void {
    if (this.#batches.length >= this.#config.queueMaxTraces) {
      this.#batches.shift();
      this.#counters.dropped += 1;
    }
    this.#batches.push(batch);
    this.#signal();
  }

  snapshot(): ArchiveStatus {
    return {
      configured: true,
      reason: 'configured',
      kind: this.#config.kind,
      uriEnv: this.#config.uriEnv,
      detail:
        `archive writes ${this.#config.kind} segments with content=` +
        `${this.#config.content} and sampleRate=${this.#config.sampleRate}`,
      queued_segments: this.#counters.queued,
      uploaded_segments: this.#counters.uploaded,
      dropped_segments: this.#counters.dropped,
      last_error_class: this.#counters.lastErrorClass,
      last_success_at: this.#counters.lastSuccessAt,
      retry_attempts: this.#counters.retryAttempts,
    };
  }

  #signal(): void {
    const wake = this.#wake;
    this.#wake = undefined;
    wake?.();
  }

  #wait(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => {
          this.#wake = undefined;
          resolve();
        },
        Math.max(1, timeoutMs),
      );
      timer.unref?.();
      this.#wake = () => {
        clearTimeout(timer);
        this.#wake = undefined;
        resolve();
      };
    });
  }

  #survivingSpoolSegments(): void {
    const spool = this.#config.spoolDir;
    let entries: string[];
    try {
      entries = readdirSync(spool);
    } catch {
      entries = [];
    }
    const manifestBases = new Set(
      entries
        .filter((name) => name.endsWith('.manifest.json'))
        .map((name) => name.slice(0, -'.manifest.json'.length)),
    );
    const dataBases = new Set(
      entries
        .filter((name) => name.endsWith('.jsonl.gz'))
        .map((name) => name.slice(0, -'.jsonl.gz'.length)),
    );
    const surviving = new Set([...manifestBases].filter((base) => dataBases.has(base)));
    for (const name of entries) {
      if (name.endsWith('.manifest.json')) {
        if (!surviving.has(name.slice(0, -'.manifest.json'.length))) {
          try {
            unlinkSync(join(spool, name));
          } catch {
            // Best effort cleanup.
          }
        }
      } else if (name.endsWith('.jsonl.gz')) {
        if (!surviving.has(name.slice(0, -'.jsonl.gz'.length))) {
          try {
            unlinkSync(join(spool, name));
          } catch {
            // Best effort cleanup.
          }
        }
      } else if (name.includes('.tmp')) {
        try {
          unlinkSync(join(spool, name));
        } catch {
          // Best effort cleanup.
        }
      }
    }
    this.#counters.queued = surviving.size;
  }

  async #spoolManifests(): Promise<string[]> {
    const spool = this.#config.spoolDir;
    let names: string[];
    try {
      names = (await readdir(spool)).filter((name) => name.endsWith('.manifest.json'));
    } catch {
      return [];
    }
    const withStats: { path: string; mtimeMs: number; name: string }[] = [];
    for (const name of names) {
      const path = join(spool, name);
      try {
        const info = await stat(path);
        if (info.isFile()) withStats.push({ path, mtimeMs: info.mtimeMs, name });
      } catch {
        // Manifest disappeared while listing; another drain or cleanup handled it.
      }
    }
    withStats.sort((left, right) =>
      left.mtimeMs !== right.mtimeMs
        ? left.mtimeMs - right.mtimeMs
        : left.name < right.name
          ? -1
          : left.name > right.name
            ? 1
            : 0,
    );
    return withStats.map((entry) => entry.path);
  }

  async #enforceSpoolCap(): Promise<void> {
    const spool = this.#config.spoolDir;
    let names: string[];
    try {
      names = (await readdir(spool)).filter((name) => name.endsWith('.jsonl.gz'));
    } catch {
      return;
    }
    const sizes: { path: string; mtimeMs: number; name: string; size: number }[] = [];
    let total = 0;
    for (const name of names) {
      const path = join(spool, name);
      try {
        const info = await stat(path);
        if (!info.isFile()) continue;
        sizes.push({ path, mtimeMs: info.mtimeMs, name, size: info.size });
        total += info.size;
      } catch {
        // Best effort.
      }
    }
    if (total <= this.#config.maxSpoolBytes) return;
    sizes.sort((left, right) =>
      left.mtimeMs !== right.mtimeMs
        ? left.mtimeMs - right.mtimeMs
        : left.name < right.name
          ? -1
          : left.name > right.name
            ? 1
            : 0,
    );
    let dropped = 0;
    for (const entry of sizes) {
      if (total <= this.#config.maxSpoolBytes) break;
      const base = entry.name.slice(0, -'.jsonl.gz'.length);
      try {
        await unlink(entry.path);
        await unlink(join(spool, `${base}.manifest.json`)).catch(() => undefined);
      } catch {
        continue;
      }
      total -= entry.size;
      dropped += 1;
    }
    if (dropped > 0) {
      this.#counters.dropped += dropped;
      this.#counters.queued = Math.max(0, this.#counters.queued - dropped);
    }
  }

  async #recordError(error: unknown): Promise<void> {
    this.#counters.lastErrorClass =
      error instanceof Error ? error.name : typeof error === 'string' ? error : 'Error';
  }

  #nextTimeoutMs(): number {
    const now = Date.now();
    let timeout = 250;
    if (this.#active !== undefined) {
      const elapsed = now - this.#active.openedMs;
      const remaining = this.#config.maxSegmentAgeSeconds * 1000 - elapsed;
      timeout = Math.min(timeout, Math.max(10, remaining));
    }
    if (this.#retryAfterMs > now) {
      timeout = Math.min(timeout, Math.max(10, this.#retryAfterMs - now));
    }
    if (this.#stopRequested) timeout = Math.min(timeout, 10);
    return timeout;
  }

  async #run(): Promise<void> {
    try {
      try {
        await this.#drainSpool();
      } catch (error) {
        await this.#recordError(error);
      }
      while (true) {
        while (this.#batches.length > 0) {
          const batch = this.#batches.shift();
          if (batch === undefined) break;
          try {
            await this.#writeBatch(batch);
            await this.#drainSpoolIfDue();
          } catch (error) {
            await this.#recordError(error);
            this.#discardActive();
          }
        }
        if (this.#stopRequested) break;
        if (this.#active !== undefined) {
          if (this.#active.spanCount === 0) {
            this.#discardActive();
          } else if (
            Date.now() - this.#active.openedMs >=
            this.#config.maxSegmentAgeSeconds * 1000
          ) {
            try {
              await this.#sealActive();
              await this.#drainSpoolIfDue();
            } catch (error) {
              await this.#recordError(error);
              this.#discardActive();
            }
          }
        }
        if (this.#flushWaiters.length > 0) {
          try {
            await this.#sealActive();
          } catch (error) {
            await this.#recordError(error);
            this.#discardActive();
          }
          await this.#drainSpool(true);
          const status = this.snapshot();
          const flushed = status.queued_segments === 0;
          const result: ArchiveShutdownStatus = {
            flushed,
            queued_segments: status.queued_segments,
            uploaded_segments: status.uploaded_segments,
            dropped_segments: status.dropped_segments,
            detail: flushed
              ? `archive sealed the active segment and committed its spool ` +
                `(${status.uploaded_segments} uploaded, ${status.dropped_segments} dropped)`
              : `archive sealed the active segment; ${status.queued_segments} segment(s) ` +
                'remain in the spool for retry',
          };
          for (const waiter of this.#flushWaiters.splice(0)) waiter.resolve(result);
          continue;
        }
        await this.#drainSpoolIfDue();
        if (this.#stopRequested) break;
        await this.#wait(this.#nextTimeoutMs());
      }
      try {
        await this.#sealActive();
      } catch (error) {
        await this.#recordError(error);
        this.#discardActive();
      }
      await this.#drainSpool(true);
    } finally {
      this.#finished = true;
    }
  }

  #serialize(batch: readonly ArchiveRecord[]): { payload: Buffer; records: ArchiveRecord[] } {
    const lines: string[] = [];
    for (const record of batch) lines.push(`${stableStringify(record)}\n`);
    return { payload: Buffer.from(lines.join(''), 'utf8'), records: [...batch] };
  }

  async #writeBatch(batch: readonly ArchiveRecord[]): Promise<void> {
    const { payload, records } = this.#serialize(batch);
    if (this.#active !== undefined) {
      const ageExceeded =
        Date.now() - this.#active.openedMs >= this.#config.maxSegmentAgeSeconds * 1000;
      const bytesExceeded =
        this.#active.spanCount > 0 &&
        this.#active.uncompressedBytes + payload.length > this.#config.maxSegmentBytes;
      if (ageExceeded || bytesExceeded) await this.#sealActive();
    }
    if (this.#active === undefined) this.#openSegment();
    const active = this.#active;
    if (active === undefined) throw new Error('archive segment was not opened');
    active.chunks.push(payload);
    active.uncompressedBytes += payload.length;
    active.spanCount += records.length;
    for (const record of records) {
      const traceId = record.trace_id ?? record.traceId;
      if (traceId !== undefined && traceId !== null) active.traceIds.add(String(traceId));
      const started = record.started_at;
      const ended = record.ended_at;
      if (
        typeof started === 'string' &&
        (active.startedAt === undefined || started < active.startedAt)
      ) {
        active.startedAt = started;
      }
      if (typeof ended === 'string' && (active.endedAt === undefined || ended > active.endedAt)) {
        active.endedAt = ended;
      }
      const attributes = record.attributes;
      if (
        typeof attributes === 'object' &&
        attributes !== null &&
        (attributes as Record<string, unknown>)['aid.content.truncated'] === true
      ) {
        active.truncated = true;
      }
    }
  }

  #openSegment(): void {
    const segmentId = `${randomUUID().replace(/-/g, '')}-${compactTimestamp()}`;
    this.#active = {
      segmentId,
      openedMs: Date.now(),
      chunks: [],
      uncompressedBytes: 0,
      spanCount: 0,
      traceIds: new Set<string>(),
      startedAt: undefined,
      endedAt: undefined,
      truncated: false,
    };
  }

  #discardActive(): void {
    this.#active = undefined;
  }

  async #sealActive(): Promise<void> {
    const active = this.#active;
    this.#active = undefined;
    if (active === undefined) return;
    if (active.spanCount === 0) return;
    const spool = this.#config.spoolDir;
    await mkdir(spool, { recursive: true, mode: 0o700 });
    const finalPath = join(spool, `${active.segmentId}.jsonl.gz`);
    const tempPath = join(spool, `.${active.segmentId}.jsonl.gz.tmp`);
    const compressed = gzipSync(Buffer.concat(active.chunks), { level: 6 });
    try {
      const handle = await open(tempPath, 'wx', 0o600);
      try {
        await handle.writeFile(compressed);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tempPath, finalPath);
    } finally {
      await unlink(tempPath).catch(() => undefined);
    }
    await fsyncFile(finalPath);
    const checksum = await sha256File(finalPath);
    const endedAt = active.endedAt ?? nowIso();
    const manifest = {
      schema: ARCHIVE_SCHEMA,
      segment: `${active.segmentId}.jsonl.gz`,
      sha256: checksum,
      span_count: active.spanCount,
      trace_count: active.traceIds.size,
      started_at: active.startedAt ?? endedAt,
      ended_at: endedAt,
      service: this.#config.service,
      project: this.#config.project,
      deployment: this.#config.deployment,
      content: this.#config.content,
      redaction: [...this.#config.redaction].sort(),
      truncated: active.truncated,
      sample_rate: this.#config.sampleRate,
      aid_version: runtimeVersion(),
    };
    const manifestPath = join(spool, `${active.segmentId}.manifest.json`);
    const data = `${stableStringify(manifest)}\n`;
    await atomicWriteBytes(manifestPath, Buffer.from(data, 'utf8'));
    this.#counters.queued += 1;
    await this.#enforceSpoolCap();
  }

  async #drainSpoolIfDue(): Promise<void> {
    if (Date.now() < this.#retryAfterMs) return;
    await this.#drainSpool();
  }

  async #drainSpool(force = false): Promise<void> {
    if (!force && Date.now() < this.#retryAfterMs) return;
    if (force) this.#retryAfterMs = 0;
    for (const manifestPath of await this.#spoolManifests()) {
      try {
        await this.#uploadPair(manifestPath);
      } catch (error) {
        await this.#recordError(error);
        if (error instanceof NonRetryableStoreError) {
          await this.#dropSpoolSegment(manifestPath);
          continue;
        }
        this.#counters.retryAttempts += 1;
        const jitter = randomInt(BASE_BACKOFF_MS);
        this.#retryAfterMs = Date.now() + this.#backoffMs + jitter;
        this.#backoffMs = Math.min(this.#backoffMs * 2, MAX_BACKOFF_MS);
        return;
      }
      this.#backoffMs = BASE_BACKOFF_MS;
      this.#retryAfterMs = 0;
    }
  }

  async #dropSpoolSegment(manifestPath: string): Promise<void> {
    const spool = this.#config.spoolDir;
    let dataPath: string | undefined;
    try {
      const parsed = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;
      const segment = parsed.segment;
      if (typeof segment === 'string' && segment === segment.split(/[\\/]/).at(-1)) {
        dataPath = join(spool, segment);
      }
    } catch {
      dataPath = undefined;
    }
    await unlink(manifestPath).catch(() => undefined);
    if (dataPath !== undefined) await unlink(dataPath).catch(() => undefined);
    this.#counters.dropped += 1;
    this.#counters.queued = Math.max(0, this.#counters.queued - 1);
  }

  async #uploadPair(manifestPath: string): Promise<void> {
    const spool = this.#config.spoolDir;
    const rawManifest = await readFile(manifestPath);
    let manifest: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawManifest.toString('utf8')) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('manifest is not an object');
      }
      manifest = parsed as Record<string, unknown>;
    } catch {
      throw new NonRetryableStoreError('archive spool manifest is malformed');
    }
    const required = [
      'schema',
      'segment',
      'sha256',
      'span_count',
      'trace_count',
      'started_at',
      'ended_at',
      'service',
      'project',
      'deployment',
      'content',
      'redaction',
      'truncated',
      'sample_rate',
      'aid_version',
    ] as const;
    if (
      manifest.schema !== ARCHIVE_SCHEMA ||
      required.some((field) => manifest[field] === undefined)
    ) {
      throw new NonRetryableStoreError('archive spool manifest is missing required fields');
    }
    const segment = manifest.segment;
    const expected = manifest.sha256;
    if (
      typeof segment !== 'string' ||
      !segment.endsWith('.jsonl.gz') ||
      segment !== segment.split(/[\\/]/).at(-1) ||
      typeof expected !== 'string' ||
      !HEX_SHA256.test(expected)
    ) {
      throw new NonRetryableStoreError('archive spool manifest segment or checksum is malformed');
    }
    const segmentPath = join(spool, segment);
    if (!existsSync(segmentPath)) {
      throw new NonRetryableStoreError('archive spool segment is missing');
    }
    if ((await sha256File(segmentPath)) !== expected) {
      throw new ChecksumMismatchError('spool segment does not match its manifest checksum');
    }
    const [year, month, day] = dateComponent(manifest.ended_at);
    const service = sanitizeComponent(String(manifest.service), 'service');
    const prefix = `${service}/${year}/${month}/${day}`;
    const base = segment.slice(0, -'.jsonl.gz'.length);
    await this.#config.store.commitData(segmentPath, `${prefix}/${segment}`, expected);
    await this.#config.store.commitManifest(rawManifest, `${prefix}/${base}.manifest.json`);
    await unlink(manifestPath).catch(() => undefined);
    await unlink(segmentPath).catch(() => undefined);
    this.#counters.uploaded += 1;
    this.#counters.queued = Math.max(0, this.#counters.queued - 1);
    this.#counters.lastSuccessAt = nowIso();
  }

  async flush(timeoutMs: number): Promise<ArchiveShutdownStatus> {
    if (!this.#accepting) {
      const status = this.snapshot();
      return {
        flushed: status.queued_segments === 0,
        queued_segments: status.queued_segments,
        uploaded_segments: status.uploaded_segments,
        dropped_segments: status.dropped_segments,
        detail: 'archive is shutting down; no flush was scheduled',
      };
    }
    const bounded = Math.max(0, Math.trunc(timeoutMs));
    const result = new Promise<ArchiveShutdownStatus>((resolve) => {
      this.#flushWaiters.push({ resolve });
    });
    this.#signal();
    const timeout = new Promise<ArchiveShutdownStatus>((resolve) => {
      const timer = setTimeout(() => {
        const status = this.snapshot();
        resolve({
          flushed: false,
          queued_segments: status.queued_segments,
          uploaded_segments: status.uploaded_segments,
          dropped_segments: status.dropped_segments,
          detail:
            `archive flush did not finish within ${bounded}ms; ` +
            `${status.queued_segments} segment(s) remain in the spool`,
        });
      }, bounded);
      timer.unref?.();
    });
    return Promise.race([result, timeout]);
  }

  async shutdown(timeoutMs: number): Promise<ArchiveShutdownStatus> {
    const wasAccepting = this.#accepting;
    this.#accepting = false;
    const incomplete = this.#pending.size;
    this.#pending.clear();
    if (incomplete > 0) this.#counters.dropped += incomplete;
    const bounded = Math.max(0, Math.trunc(timeoutMs));
    if (wasAccepting) {
      this.#stopRequested = true;
      this.#signal();
      const timeout = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, bounded);
        timer.unref?.();
      });
      await Promise.race([this.#loop, timeout]);
    }
    const status = this.snapshot();
    if (!this.#finished) {
      return {
        flushed: false,
        queued_segments: status.queued_segments,
        uploaded_segments: status.uploaded_segments,
        dropped_segments: status.dropped_segments,
        detail:
          `archive writer did not finish within ${bounded}ms; ` +
          `${status.queued_segments} segment(s) remain in the spool`,
      };
    }
    if (status.queued_segments > 0) {
      return {
        flushed: false,
        queued_segments: status.queued_segments,
        uploaded_segments: status.uploaded_segments,
        dropped_segments: status.dropped_segments,
        detail:
          `archive sealed its active segment; ${status.queued_segments} segment(s) ` +
          'remain in the spool for the next start',
      };
    }
    return {
      flushed: true,
      queued_segments: 0,
      uploaded_segments: status.uploaded_segments,
      dropped_segments: status.dropped_segments,
      detail:
        'archive sealed the active segment and committed its spool ' +
        `(${status.uploaded_segments} uploaded, ${status.dropped_segments} dropped)`,
    };
  }
}

class ArchiveState {
  writer: ArchiveWriter | undefined;
  lastStatus: ArchiveStatus | undefined;
  lastShutdown: ArchiveShutdownStatus | undefined;
}

const state = new ArchiveState();

/** Test seam: clear process-wide archive state between cases in one test file. */
export function resetArchiveState(): void {
  state.writer = undefined;
  state.lastStatus = undefined;
  state.lastShutdown = undefined;
}

function notDeclaredStatus(): ArchiveStatus {
  return {
    configured: false,
    reason: 'not-declared',
    kind: '',
    uriEnv: DEFAULT_ARCHIVE_URI_ENV,
    detail: 'this document declares no observability.archive',
    queued_segments: 0,
    uploaded_segments: 0,
    dropped_segments: 0,
    last_error_class: null,
    last_success_at: null,
    retry_attempts: 0,
  };
}

function refused(reason: ArchiveReason, detail: string, uriEnv: string, kind = ''): ArchiveStatus {
  const status: ArchiveStatus = {
    configured: false,
    reason,
    kind,
    uriEnv,
    detail,
    queued_segments: 0,
    uploaded_segments: 0,
    dropped_segments: 0,
    last_error_class: null,
    last_success_at: null,
    retry_attempts: 0,
  };
  state.lastStatus = status;
  return status;
}

/** Start the archive writer for a declared destination, or report why it stayed off. */
export function configureArchive(options: ConfigureArchiveOptions): ArchiveStatus {
  const uriEnv = options.uriEnv ?? DEFAULT_ARCHIVE_URI_ENV;
  const declared = options.declared;
  if (declared === undefined || declared === null || declared === '') {
    return refused('not-declared', 'this document declares no observability.archive', uriEnv);
  }
  if (!(ARCHIVE_KINDS as readonly string[]).includes(declared)) {
    return refused(
      'unsupported-kind',
      `archive kind "${declared}" is not one of filesystem, s3, gcs or azure-blob`,
      uriEnv,
      declared,
    );
  }
  const kind = declared as ArchiveKind;
  const managed = options.managed === true;
  if (managed && kind !== 's3' && kind !== 'gcs') {
    return refused(
      'managed-unsupported',
      'managed archives are only supported for s3 and gcs; drop ' +
        'observability.archive.managed and supply the destination yourself',
      uriEnv,
      kind,
    );
  }
  if (options.retentionDays !== undefined && options.retentionDays !== null && !managed) {
    return refused(
      'invalid-config',
      'archive retentionDays is only valid with managed: true',
      uriEnv,
      kind,
    );
  }
  const sampleRate = options.sampleRate ?? DEFAULT_ARCHIVE_SAMPLE_RATE;
  if (!Number.isFinite(sampleRate) || sampleRate <= 0 || sampleRate > 1) {
    return refused(
      'invalid-config',
      'archive sampleRate must be greater than 0 and at most 1',
      uriEnv,
      kind,
    );
  }
  const content = options.content ?? 'none';
  if (content !== 'none' && content !== 'redacted') {
    return refused('invalid-config', 'archive content must be "none" or "redacted"', uriEnv, kind);
  }
  if (!ENV_NAME.test(uriEnv)) {
    return refused(
      'invalid-config',
      'archive uriEnv is not an environment variable name',
      uriEnv,
      kind,
    );
  }

  let store: ArchiveStore;
  if (options.store !== undefined) {
    store = options.store;
  } else {
    const destinationValue = (process.env[uriEnv] ?? '').trim();
    if (destinationValue === '') {
      return refused(
        'uri-env-unset',
        `${uriEnv} is unset, so archive segments have no destination and stay unwritten`,
        uriEnv,
        kind,
      );
    }
    try {
      store = createArchiveStore(kind, destinationValue, {
        uriEnv,
        ...(options.resolvePackage === undefined ? {} : { resolvePackage: options.resolvePackage }),
      });
    } catch (error) {
      if (error instanceof InvalidDestinationError) {
        return refused('uri-invalid', error.message, uriEnv, kind);
      }
      if (error instanceof AdapterNotInstalledError) {
        return refused('adapter-not-installed', error.message, uriEnv, kind);
      }
      const name = error instanceof Error ? error.name : 'Error';
      return refused(
        'adapter-not-installed',
        `the ${kind} archive adapter could not be initialised (${name})`,
        uriEnv,
        kind,
      );
    }
  }

  if (state.writer !== undefined) {
    const status = state.writer.snapshot();
    return {
      ...status,
      reason: 'already-configured',
      detail: 'an archive writer is already configured; this call installed nothing',
    };
  }

  const service =
    options.serviceName !== '' && options.serviceName !== undefined
      ? options.serviceName
      : 'service';
  const spoolDir =
    options.spoolDir ??
    ((process.env[SPOOL_DIR_ENV] ?? '').trim() ||
      join(tmpdir(), 'aid-trace-archive-spool', sanitizeComponent(service, 'service')));
  const config: ArchiveConfig = {
    service,
    project: options.project ?? '',
    deployment: options.deployment ?? '',
    kind,
    uriEnv,
    store,
    spoolDir,
    sampleRate,
    content,
    redaction: [...new Set((options.redaction ?? []).map(String))].sort(),
    maxSegmentBytes: Math.max(
      1,
      options.maxSegmentBytes ?? envInt(SEGMENT_MAX_BYTES_ENV, DEFAULT_SEGMENT_MAX_BYTES),
    ),
    maxSegmentAgeSeconds:
      options.maxSegmentAgeSeconds ??
      envFloat(SEGMENT_MAX_AGE_ENV, DEFAULT_SEGMENT_MAX_AGE_SECONDS),
    queueMaxTraces: Math.max(
      1,
      options.queueMaxTraces ?? envInt(QUEUE_MAX_TRACES_ENV, DEFAULT_QUEUE_MAX_TRACES),
    ),
    maxSpoolBytes: Math.max(
      1,
      options.maxSpoolBytes ?? envInt(SPOOL_MAX_BYTES_ENV, DEFAULT_SPOOL_MAX_BYTES),
    ),
  };
  let writer: ArchiveWriter;
  try {
    writer = new ArchiveWriter(config);
  } catch (error) {
    const name = error instanceof Error ? error.name : 'Error';
    return refused(
      'spool-unavailable',
      `cannot open the archive spool (${name}); archive stays inactive`,
      uriEnv,
      kind,
    );
  }
  state.writer = writer;
  state.lastShutdown = undefined;
  const status = writer.snapshot();
  state.lastStatus = status;
  return status;
}

/** Whether an archive writer has been configured and not yet shut down. */
export function archiveActive(): boolean {
  return state.writer !== undefined;
}

/** Whether spans should be routed to the archive writer. */
export function archiveEnabled(): boolean {
  const writer = state.writer;
  return writer?.submitting() ?? false;
}

/** The archive writer's configuration and counters; safe to log or expose. */
export function archiveExportStatus(): ArchiveStatus {
  const writer = state.writer;
  if (writer !== undefined) return writer.snapshot();
  if (state.lastStatus !== undefined) return state.lastStatus;
  return notDeclaredStatus();
}

/** Flush complete traces and upload the spool without stopping the writer. */
export async function flushArchive(timeoutMs = 5000): Promise<ArchiveShutdownStatus> {
  const writer = state.writer;
  if (writer === undefined) {
    const status =
      state.lastShutdown ??
      ({
        flushed: true,
        queued_segments: 0,
        uploaded_segments: 0,
        dropped_segments: 0,
        detail: 'no archive writer configured; nothing to flush',
      } satisfies ArchiveShutdownStatus);
    return status;
  }
  return writer.flush(timeoutMs);
}

/** Stop accepting spans, seal the active segment, and flush the spool within the timeout. */
export async function shutdownArchive(timeoutMs = 5000): Promise<ArchiveShutdownStatus> {
  const writer = state.writer;
  if (writer === undefined && state.lastShutdown !== undefined) return state.lastShutdown;
  if (writer === undefined) {
    return {
      flushed: true,
      queued_segments: 0,
      uploaded_segments: 0,
      dropped_segments: 0,
      detail: 'no archive writer configured; nothing to flush',
    };
  }
  state.writer = undefined;
  const result = await writer.shutdown(timeoutMs);
  state.lastShutdown = result;
  state.lastStatus = writer.snapshot();
  return result;
}

/** Offer one finished span record to the archive writer. Never throws. */
export function recordSpan(
  record: ArchiveRecord,
  options: { readonly root?: boolean; readonly remainingOpen?: boolean } = {},
): void {
  try {
    const writer = state.writer;
    if (writer === undefined) return;
    writer.submit(record, options.root === true, options.remainingOpen === true);
  } catch {
    // Recording must never fail the request or the span that produced it.
  }
}
