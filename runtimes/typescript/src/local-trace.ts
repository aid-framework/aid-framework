/**
 * A local JSONL trace sink, enabled by `AID_TRACE_DIR`.
 *
 * The OpenTelemetry path is unchanged: with no provider installed the runtime gets a
 * no-op tracer and tracing costs nothing. This module exists for the other case -- the
 * CLI needs trace data on disk without the application installing an exporter, an SDK
 * or a collector. Setting `AID_TRACE_DIR` is that explicit request, and nothing here
 * runs otherwise.
 *
 * It is deliberately not an OpenTelemetry `SpanExporter`: that would require the SDK,
 * and the runtime deliberately depends only on the API so it never decides a host
 * application's telemetry. Instead it mirrors the span surface the runtime uses and
 * writes one JSON line per span.
 *
 * Span ids come from the OpenTelemetry span when a provider installed one, and are
 * generated once at the root otherwise, so the JSONL sink and an OTLP exporter always
 * agree on one trace. Writes go through a bounded asynchronous queue: recording a span
 * never blocks a request on disk, and `flushLocalTrace` is what the serverless request
 * lifecycle awaits before returning.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type Attributes,
  isSpanContextValid,
  type Span,
  type SpanStatus,
  type TimeInput,
} from '@opentelemetry/api';
import { archiveEnabled, recordSpan } from './archive.js';

/** The environment variable that turns the sink on. */
export const TRACE_DIR_ENV = 'AID_TRACE_DIR';

/** Most records held in memory when a destination cannot keep up. */
export const TRACE_QUEUE_LIMIT = 4096;

interface OpenSpan {
  readonly spanId: string;
  readonly traceId: string;
}

interface LocalEvent {
  readonly name: string;
  readonly at: string;
  readonly attributes: Record<string, unknown>;
}

interface LocalTraceRecord {
  readonly trace_id: string;
  readonly span_id: string;
  readonly parent_span_id: string | null;
  readonly name: string;
  readonly kind: string;
  readonly started_at: string;
  readonly ended_at: string;
  readonly duration_ms: number;
  readonly attributes: Record<string, unknown>;
  readonly events: readonly LocalEvent[];
  readonly status: { readonly code: string; readonly message: string | null } | null;
}

interface QueuedRecord {
  readonly dir: string;
  readonly record: LocalTraceRecord;
}

const open = new AsyncLocalStorage<readonly OpenSpan[]>();

const sinks = new Map<string, { readonly path: string; readonly ready: Promise<void> }>();

const queued: QueuedRecord[] = [];
let scheduled = false;
let activeFlush: Promise<void> | undefined;
let dropped = 0;

/** Whether `AID_TRACE_DIR` names a directory to write to. */
export function localTraceEnabled(): boolean {
  return configuredDir() !== '';
}

function configuredDir(): string {
  return process.env[TRACE_DIR_ENV]?.trim() ?? '';
}

/** A timestamp may be a number, a Date or an `HrTime` tuple; only a plain object is attributes. */
function isAttributes(value: unknown): value is Attributes {
  return (
    typeof value === 'object' && value !== null && !(value instanceof Date) && !Array.isArray(value)
  );
}

function now(): string {
  return new Date().toISOString();
}

/** Coerce an attribute value to something `JSON.stringify` always accepts. */
function jsonable(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (Array.isArray(value)) return value.map(jsonable);
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, jsonable(item)]),
    );
  }
  return String(value);
}

function sinkFor(dir: string): { readonly path: string; readonly ready: Promise<void> } {
  const cached = sinks.get(dir);
  if (cached !== undefined) return cached;
  const stamp = new Date().toISOString().replace(/[-:.]/g, '');
  const path = join(dir, `trace-${stamp}-${process.pid}.jsonl`);
  const ready = mkdir(dir, { recursive: true }).then(
    () => undefined,
    () => undefined,
  );
  const sink = { path, ready };
  sinks.set(dir, sink);
  return sink;
}

function enqueue(dir: string, record: LocalTraceRecord): void {
  if (queued.length >= TRACE_QUEUE_LIMIT) {
    queued.shift();
    dropped += 1;
  }
  queued.push({ dir, record });
  if (!scheduled) {
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      void drain();
    });
  }
}

function drain(): Promise<void> {
  if (activeFlush !== undefined) return activeFlush;
  activeFlush = (async () => {
    try {
      while (queued.length > 0) {
        const batch = queued.splice(0);
        const byDir = new Map<string, LocalTraceRecord[]>();
        for (const item of batch) {
          const existing = byDir.get(item.dir);
          if (existing === undefined) byDir.set(item.dir, [item.record]);
          else existing.push(item.record);
        }
        for (const [dir, records] of byDir) {
          const sink = sinkFor(dir);
          await sink.ready;
          try {
            await appendFile(
              sink.path,
              `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
              'utf8',
            );
          } catch {
            // Deliberate: a lost trace is never a failed request.
          }
        }
      }
    } finally {
      activeFlush = undefined;
      if (queued.length > 0) void drain();
    }
  })();
  return activeFlush;
}

/**
 * Wait for every queued local trace record to reach its file.
 *
 * Exposed for the generated serverless lifecycle and for tests. A long-running process
 * does not need to call it: each span schedules a drain of its own.
 */
export async function flushLocalTrace(): Promise<void> {
  while (queued.length > 0 || activeFlush !== undefined) {
    await drain();
  }
}

/** Diagnostics for the local sink, never containing payload text. */
export function localTraceStatus(): {
  readonly enabled: boolean;
  readonly queued: number;
  readonly dropped: number;
} {
  return { enabled: localTraceEnabled(), queued: queued.length, dropped };
}

function write(
  record: LocalTraceRecord,
  options: { readonly root: boolean; readonly remainingOpen: boolean },
): void {
  const dir = configuredDir();
  if (dir !== '') enqueue(dir, record);
  // The archive lane buffers complete traces off the request path; recordSpan never
  // raises, so an archive failure cannot fail the span either.
  recordSpan(record as unknown as Record<string, unknown>, options);
}

/** The innermost open local span's ids, when no OTel provider supplies them. */
export function currentTraceIds(): OpenSpan | undefined {
  return open.getStore()?.at(-1);
}

function normalizeTraceId(value: string | undefined): string {
  return (value ?? '').padStart(32, '0').slice(-32);
}

function normalizeSpanId(value: string | undefined): string {
  return (value ?? '').padStart(16, '0').slice(-16);
}

function validId(value: string, length: number): boolean {
  return value.length === length && /^[0-9a-f]+$/.test(value) && /[^0]/.test(value);
}

/** The name an OTel `SpanStatus` code carries in the JSONL record. */
const STATUS_NAMES: Record<number, string> = { 0: 'UNSET', 1: 'OK', 2: 'ERROR' };

/**
 * A span that mirrors what the runtime does to it, then enqueues one JSON line.
 *
 * Everything not mirrored delegates to the wrapped span, so code that reaches for a
 * method this class does not know about keeps working and keeps its normal meaning.
 */
class LocalSpan {
  readonly #span: Span;
  #name: string;
  readonly #kind: string;
  readonly #attributes: Record<string, unknown>;
  readonly #events: LocalEvent[] = [];
  #status: LocalTraceRecord['status'] = null;
  readonly #startedAt = now();
  readonly #startedMonoMs = Date.now();
  readonly #traceId: string;
  readonly #spanId: string;
  readonly #parentSpanId: string | null;
  readonly #root: boolean;
  #ended = false;

  constructor(
    span: Span,
    name: string,
    kind: string,
    attributes: Attributes,
    parentTraceId?: string,
    parentSpanId?: string,
  ) {
    this.#span = span;
    this.#name = name;
    this.#kind = kind;
    this.#attributes = Object.fromEntries(
      Object.entries(attributes).map(([key, value]) => [key, jsonable(value)]),
    );

    const stack = open.getStore() ?? [];
    this.#root = stack.length === 0;
    const localParent = stack.at(-1);
    const context = span.spanContext();
    const hasOtelContext = isSpanContextValid(context);
    const otelTraceId = normalizeTraceId(context.traceId);
    const otelSpanId = normalizeSpanId(context.spanId);
    if (hasOtelContext && validId(otelTraceId, 32) && validId(otelSpanId, 16)) {
      this.#traceId = otelTraceId;
      this.#spanId = otelSpanId;
      this.#parentSpanId =
        parentSpanId !== undefined ? normalizeSpanId(parentSpanId) : (localParent?.spanId ?? null);
    } else if (parentTraceId !== undefined && parentSpanId !== undefined) {
      this.#traceId = normalizeTraceId(parentTraceId);
      this.#spanId = randomBytes(8).toString('hex');
      this.#parentSpanId = normalizeSpanId(parentSpanId);
    } else if (localParent !== undefined) {
      this.#traceId = localParent.traceId;
      this.#spanId = randomBytes(8).toString('hex');
      this.#parentSpanId = localParent.spanId;
    } else {
      this.#traceId = randomBytes(16).toString('hex');
      this.#spanId = randomBytes(8).toString('hex');
      this.#parentSpanId = null;
    }
    open.enterWith([...stack, { spanId: this.#spanId, traceId: this.#traceId }]);
  }

  spanContext(): ReturnType<Span['spanContext']> {
    return this.#span.spanContext();
  }

  setAttribute(key: string, value: unknown): this {
    this.#attributes[key] = jsonable(value);
    this.#span.setAttribute(key, value as Attributes[string]);
    return this;
  }

  setAttributes(attributes: Attributes): this {
    for (const [key, value] of Object.entries(attributes)) this.setAttribute(key, value);
    return this;
  }

  addEvent(
    name: string,
    attributesOrStartTime?: Attributes | TimeInput,
    startTime?: TimeInput,
  ): this {
    const attributes = isAttributes(attributesOrStartTime) ? attributesOrStartTime : undefined;
    this.#events.push({
      name,
      at: now(),
      attributes: Object.fromEntries(
        Object.entries(attributes ?? {}).map(([key, value]) => [key, jsonable(value)]),
      ),
    });
    this.#span.addEvent(name, attributesOrStartTime as Attributes | TimeInput, startTime);
    return this;
  }

  addLink(link: Parameters<Span['addLink']>[0]): this {
    this.#span.addLink(link);
    return this;
  }

  addLinks(links: Parameters<Span['addLinks']>[0]): this {
    this.#span.addLinks(links);
    return this;
  }

  setStatus(status: SpanStatus): this {
    this.#status = {
      code: STATUS_NAMES[status.code] ?? String(status.code),
      message: status.message ?? null,
    };
    this.#span.setStatus(status);
    return this;
  }

  updateName(name: string): this {
    this.#name = name;
    this.#span.updateName(name);
    return this;
  }

  isRecording(): boolean {
    return this.#span.isRecording();
  }

  recordException(exception: Parameters<Span['recordException']>[0], time?: TimeInput): void {
    const asError = exception instanceof Error ? exception : new Error(String(exception));
    this.#events.push({
      name: 'exception',
      at: now(),
      attributes: {
        'exception.type': `${asError.name}`,
        'exception.message': asError.message,
      },
    });
    this.#span.recordException(exception, time);
  }

  end(endTime?: TimeInput): void {
    if (this.#ended) return;
    this.#ended = true;
    const current = open.getStore() ?? [];
    const remaining = current.filter((entry) => entry.spanId !== this.#spanId);
    if (remaining.length !== current.length) open.enterWith(remaining);
    const remainingOpen = remaining.some((entry) => entry.traceId === this.#traceId);
    this.#span.end(endTime);
    write(
      {
        trace_id: this.#traceId,
        span_id: this.#spanId,
        parent_span_id: this.#parentSpanId,
        name: this.#name,
        kind: this.#kind,
        started_at: this.#startedAt,
        ended_at: now(),
        duration_ms: Date.now() - this.#startedMonoMs,
        attributes: this.#attributes,
        events: this.#events,
        status: this.#status,
      },
      { root: this.#root, remainingOpen },
    );
  }
}

/** Return `span` itself unless a local trace or archive is requested, else a recording proxy. */
export function wrapSpan(
  span: Span,
  options: {
    readonly name: string;
    readonly kind: string;
    readonly attributes?: Attributes;
    readonly parentTraceId?: string;
    readonly parentSpanId?: string;
  },
): Span {
  if (!localTraceEnabled() && !archiveEnabled()) return span;
  return new LocalSpan(
    span,
    options.name,
    options.kind,
    options.attributes ?? {},
    options.parentTraceId,
    options.parentSpanId,
  ) as Span;
}
