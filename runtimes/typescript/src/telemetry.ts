/**
 * Installing the exporters an observability document declared.
 *
 * `observability.export` states where telemetry should go, and `endpointEnv` names --
 * never holds -- the variable carrying the collector address. This module is the one
 * place the runtime installs a global provider, and it is deliberately a function the
 * application calls rather than an import side effect.
 *
 * The OTLP/HTTP exporter here is a small, dependency-free JSON encoder over `fetch`.
 * It keeps the TypeScript runtime free of an SDK major to pin on Vercel and gives the
 * mock-server contract tests a deterministic wire shape. Header values are read from
 * the named environment variable at startup and never appear in a status or log line.
 */

import { randomBytes } from 'node:crypto';
import {
  type Attributes,
  type Context,
  type Counter,
  context,
  type Histogram,
  isSpanContextValid,
  type Meter,
  type MeterProvider,
  type MetricOptions,
  metrics,
  type Span,
  type SpanAttributeValue,
  type SpanContext,
  type SpanOptions,
  type SpanStatus,
  SpanStatusCode,
  type TimeInput,
  TraceFlags,
  type Tracer,
  type TracerProvider,
  trace,
} from '@opentelemetry/api';
import { archiveActive, shutdownArchive } from './archive.js';

/** The variable an OTLP/HTTP collector address conventionally lives in. */
export const DEFAULT_ENDPOINT_ENV = 'OTEL_EXPORTER_OTLP_ENDPOINT';

/** The transport this module installs. */
export const EXPORT_KINDS = ['otlp'] as const;

/** The endpoint paths, in the order one is stripped from a base address. */
export const SIGNAL_PATHS = ['/v1/traces', '/v1/metrics'] as const;

export type Signal = 'traces' | 'metrics';

export type ShutdownSignal = Signal | 'archive';

export type ExportReason =
  | 'configured'
  | 'already-configured'
  | 'not-declared'
  | 'signal-disabled'
  | 'endpoint-env-unset'
  | 'endpoint-invalid'
  | 'headers-env-unset'
  | 'headers-env-invalid'
  | 'exporter-not-installed';

export interface ExportStatus {
  readonly configured: boolean;
  readonly reason: ExportReason;
  readonly endpointEnv: string;
  readonly detail: string;
  readonly headersEnv?: string;
}

/** A JSON-safe view, for a health endpoint or a startup log line. */
export function exportStatusToJson(status: ExportStatus): Record<string, unknown> {
  return {
    configured: status.configured,
    reason: status.reason,
    endpointEnv: status.endpointEnv,
    detail: status.detail,
    ...(status.headersEnv === undefined ? {} : { headersEnv: status.headersEnv }),
  };
}

export interface ShutdownStatus {
  readonly flushed: boolean;
  readonly signals: ShutdownSignal[];
  readonly detail: string;
}

export function shutdownStatusToJson(status: ShutdownStatus): Record<string, unknown> {
  return { flushed: status.flushed, signals: [...status.signals], detail: status.detail };
}

export interface ConfigureExportOptions {
  readonly serviceName: string;
  readonly declared?: 'otlp' | 'none';
  readonly endpointEnv?: string;
  readonly headersEnv?: string;
  readonly signals?: readonly string[];
  /** Test seam: injection point for an HTTP transport with the fetch signature. */
  readonly fetchImpl?: typeof fetch;
}

export interface ConfigureMetricsOptions extends ConfigureExportOptions {
  readonly metricsEndpointEnv?: string;
  readonly metricsHeadersEnv?: string;
  readonly intervalMs?: number;
}

interface OwnedProvider {
  readonly signal: Signal;
  forceFlush(timeoutMs: number): Promise<void>;
  shutdown(timeoutMs: number): Promise<void>;
}

const ownedProviders: OwnedProvider[] = [];

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function status(
  configured: boolean,
  reason: ExportReason,
  endpointEnv: string,
  detail: string,
  headersEnv?: string,
): ExportStatus {
  return {
    configured,
    reason,
    endpointEnv,
    detail,
    ...(headersEnv === undefined ? {} : { headersEnv }),
  };
}

function signalsEnabled(signals: readonly string[] | undefined, signal: Signal): boolean {
  return signals === undefined || signals.includes(signal);
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function validEndpoint(endpoint: string): boolean {
  if (/\s/.test(endpoint) || hasControlCharacter(endpoint)) return false;
  try {
    const parsed = new URL(endpoint);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname !== '';
  } catch {
    return false;
  }
}

function decodeHeaderPart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function trimSpaceTab(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && (value.charCodeAt(start) === 0x20 || value.charCodeAt(start) === 0x09)) {
    start += 1;
  }
  while (
    end > start &&
    (value.charCodeAt(end - 1) === 0x20 || value.charCodeAt(end - 1) === 0x09)
  ) {
    end -= 1;
  }
  return value.slice(start, end);
}

/** Parse an OTLP-style `key=value,key=value` header map, or return undefined. */
export function parseHeaders(raw: string): Record<string, string> | undefined {
  const headers: Record<string, string> = {};
  for (const entry of raw.split(',')) {
    const part = trimSpaceTab(entry);
    if (part === '') continue;
    const equals = part.indexOf('=');
    if (equals < 0) return undefined;
    const name = decodeHeaderPart(trimSpaceTab(part.slice(0, equals))).toLowerCase();
    const value = decodeHeaderPart(trimSpaceTab(part.slice(equals + 1)));
    if (!HEADER_NAME.test(name) || value === '') return undefined;
    if (hasControlCharacter(value)) return undefined;
    headers[name] = value;
  }
  return Object.keys(headers).length === 0 ? undefined : headers;
}

function readHeaders(
  headersEnv: string | undefined,
  inactive: string,
): { headers?: Record<string, string>; refused?: ExportStatus } {
  if (headersEnv === undefined) return {};
  const raw = (process.env[headersEnv] ?? '').trim();
  if (raw === '') {
    return {
      refused: status(
        false,
        'headers-env-unset',
        '',
        `${headersEnv} is unset or empty, so the OTLP exporter has no headers to send and ${inactive}`,
        headersEnv,
      ),
    };
  }
  const parsed = parseHeaders(raw);
  if (parsed === undefined) {
    return {
      refused: status(
        false,
        'headers-env-invalid',
        '',
        `${headersEnv} is not a valid key=value,key=value header map, so the OTLP exporter has no usable headers and ${inactive}`,
        headersEnv,
      ),
    };
  }
  return { headers: parsed };
}

function preamble(options: {
  declared: 'otlp' | 'none';
  signal: Signal;
  signals: readonly string[] | undefined;
  endpointEnv: string;
  headersEnv: string | undefined;
  inactive: string;
}): {
  refused?: ExportStatus;
  endpoint?: string;
  headers?: Record<string, string>;
} {
  const { declared, signal, signals, endpointEnv, headersEnv, inactive } = options;
  if (declared !== 'otlp') {
    return {
      refused: status(
        false,
        'not-declared',
        endpointEnv,
        `observability.export is not otlp, so no exporter is installed and ${inactive}`,
        headersEnv,
      ),
    };
  }
  if (!signalsEnabled(signals, signal)) {
    return {
      refused: status(
        false,
        'signal-disabled',
        endpointEnv,
        `observability.signals does not include ${signal}, so no exporter is installed and ${inactive}`,
        headersEnv,
      ),
    };
  }
  const endpoint = (process.env[endpointEnv] ?? '').trim();
  if (endpoint === '') {
    return {
      refused: status(
        false,
        'endpoint-env-unset',
        endpointEnv,
        `${endpointEnv} is unset or empty, so the OTLP exporter has no collector to send to and ${inactive}`,
        headersEnv,
      ),
    };
  }
  if (!validEndpoint(endpoint)) {
    return {
      refused: status(
        false,
        'endpoint-invalid',
        endpointEnv,
        `${endpointEnv} is not a valid http(s) URL, so the OTLP exporter has no collector to send to and ${inactive}`,
        headersEnv,
      ),
    };
  }
  const read = readHeaders(headersEnv, inactive);
  if (read.refused !== undefined) {
    return {
      refused: { ...read.refused, endpointEnv },
    };
  }
  return {
    endpoint,
    ...(read.headers === undefined ? {} : { headers: read.headers }),
  };
}

/** The URL a request carrying `signal` is posted to. */
export function signalEndpoint(endpoint: string, signal: Signal): string {
  let end = endpoint.length;
  while (end > 0 && endpoint.charCodeAt(end - 1) === 0x2f) end -= 1;
  let trimmed = endpoint.slice(0, end);
  for (const path of SIGNAL_PATHS) {
    if (trimmed.endsWith(path)) {
      trimmed = trimmed.slice(0, -path.length);
      break;
    }
  }
  return `${trimmed}/v1/${signal}`;
}

function timeInputMs(value: TimeInput | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value === 'number') return value;
  if (value instanceof Date) return value.getTime();
  return value[0] * 1000 + Math.round(value[1] / 1e6);
}

function unixNano(ms: number): string {
  return `${Math.trunc(ms)}000000`;
}

function anyValue(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { boolValue: value };
  if (typeof value === 'number') {
    return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map(anyValue) } };
  }
  if (typeof value === 'object' && value !== null) {
    return {
      kvlistValue: {
        values: Object.entries(value).map(([key, item]) => ({ key, value: anyValue(item) })),
      },
    };
  }
  return { stringValue: String(value) };
}

function keyValues(attributes: Readonly<Record<string, unknown>>): {
  key: string;
  value: Record<string, unknown>;
}[] {
  return Object.entries(attributes)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => ({ key, value: anyValue(value) }));
}

function otlpKind(kind: number): number {
  switch (kind) {
    case 1:
      return 2; // SERVER
    case 2:
      return 3; // CLIENT
    case 3:
      return 4; // PRODUCER
    case 4:
      return 5; // CONSUMER
    case 0:
      return 1; // INTERNAL
    default:
      return 0;
  }
}

function otlpStatus(status: SpanStatus): { code: number; message?: string } {
  const code = status.code === SpanStatusCode.ERROR ? 2 : status.code === SpanStatusCode.OK ? 1 : 0;
  return {
    code,
    ...(status.message === undefined || status.message === '' ? {} : { message: status.message }),
  };
}

interface ExportedEvent {
  readonly name: string;
  readonly timeMs: number;
  readonly attributes: Record<string, unknown>;
}

interface ExportedSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | undefined;
  readonly name: string;
  readonly kind: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly attributes: Record<string, unknown>;
  readonly events: readonly ExportedEvent[];
  readonly status: { code: number; message?: string } | undefined;
}

class OtlpSpan implements Span {
  readonly #provider: OtlpTraceProvider;
  readonly #spanContext: SpanContext;
  readonly #parentSpanId: string | undefined;
  #name: string;
  #kind: number;
  readonly #startMs: number;
  readonly #attributes: Record<string, unknown> = {};
  readonly #events: ExportedEvent[] = [];
  #status: SpanStatus | undefined;
  #ended = false;

  constructor(
    provider: OtlpTraceProvider,
    name: string,
    options: SpanOptions,
    parent: RenderParent | undefined,
  ) {
    this.#provider = provider;
    this.#name = name;
    this.#kind = options.kind ?? 0;
    this.#startMs = timeInputMs(options.startTime, Date.now());
    const traceId = parent?.traceId ?? randomBytes(16).toString('hex');
    const spanId = randomBytes(8).toString('hex');
    this.#parentSpanId = parent?.spanId;
    this.#spanContext = {
      traceId,
      spanId,
      traceFlags: TraceFlags.SAMPLED,
      isRemote: false,
    };
    for (const [key, value] of Object.entries(options.attributes ?? {})) {
      if (value !== undefined && value !== null) this.#attributes[key] = value;
    }
  }

  spanContext(): SpanContext {
    return this.#spanContext;
  }

  setAttribute(key: string, value: SpanAttributeValue): this {
    if (value !== undefined && value !== null) this.#attributes[key] = value;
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
    const isAttributes =
      typeof attributesOrStartTime === 'object' &&
      attributesOrStartTime !== null &&
      !(attributesOrStartTime instanceof Date) &&
      !Array.isArray(attributesOrStartTime);
    const attributes = isAttributes ? (attributesOrStartTime as Attributes) : undefined;
    const time = isAttributes ? startTime : attributesOrStartTime;
    this.#events.push({
      name,
      timeMs: timeInputMs(time, Date.now()),
      attributes: { ...(attributes ?? {}) },
    });
    return this;
  }

  addLink(): this {
    return this;
  }

  addLinks(): this {
    return this;
  }

  setStatus(status: SpanStatus): this {
    if (this.#status?.code === SpanStatusCode.OK && status.code !== SpanStatusCode.OK) return this;
    if (status.code === SpanStatusCode.UNSET) return this;
    this.#status = status;
    return this;
  }

  updateName(name: string): this {
    this.#name = name;
    return this;
  }

  isRecording(): boolean {
    return !this.#ended;
  }

  recordException(exception: unknown): void {
    const asError = exception instanceof Error ? exception : new Error(String(exception));
    this.#events.push({
      name: 'exception',
      timeMs: Date.now(),
      attributes: {
        'exception.type': `${asError.name}`,
        'exception.message': asError.message,
      },
    });
  }

  end(endTime?: TimeInput): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#provider.record({
      traceId: this.#spanContext.traceId,
      spanId: this.#spanContext.spanId,
      parentSpanId: this.#parentSpanId,
      name: this.#name,
      kind: otlpKind(this.#kind),
      startMs: this.#startMs,
      endMs: timeInputMs(endTime, Date.now()),
      attributes: this.#attributes,
      events: this.#events,
      status: this.#status === undefined ? undefined : otlpStatus(this.#status),
    });
  }
}

interface RenderParent {
  readonly traceId: string;
  readonly spanId: string;
}

class OtlpTraceProvider implements TracerProvider {
  readonly #serviceName: string;
  readonly #endpoint: string;
  readonly #headers: Record<string, string>;
  readonly #fetch: typeof fetch;
  readonly #queue: ExportedSpan[] = [];
  #timer: ReturnType<typeof setTimeout> | undefined;
  #inflight: Promise<void> | undefined;
  #closed = false;
  readonly #tracer: Tracer;

  constructor(options: {
    serviceName: string;
    endpoint: string;
    headers: Record<string, string>;
    fetchImpl: typeof fetch;
  }) {
    this.#serviceName = options.serviceName;
    this.#endpoint = options.endpoint;
    this.#headers = options.headers;
    this.#fetch = options.fetchImpl;
    this.#tracer = {
      startSpan: (name, spanOptions = {}, parentContext) =>
        this.#startSpan(name, spanOptions, parentContext),
      startActiveSpan: ((name: string, ...rest: unknown[]) => {
        const fn = rest[rest.length - 1] as (span: Span) => unknown;
        const spanOptions =
          rest.length >= 2 &&
          typeof rest[0] === 'object' &&
          rest[0] !== null &&
          !('getValue' in rest[0])
            ? (rest[0] as SpanOptions)
            : undefined;
        const parentContext =
          rest.length === 3
            ? (rest[1] as Context | undefined)
            : rest.length === 2 &&
                !(typeof rest[0] === 'object' && rest[0] !== null && !('getValue' in rest[0]))
              ? (rest[0] as Context | undefined)
              : undefined;
        const span = this.#startSpan(name, spanOptions, parentContext);
        return context.with(trace.setSpan(context.active(), span), () => fn(span));
      }) as Tracer['startActiveSpan'],
    };
  }

  #startSpan(name: string, options: SpanOptions = {}, parentContext?: Context): Span {
    const active = trace.getSpan(parentContext ?? context.active())?.spanContext();
    const parent =
      active !== undefined && isSpanContextValid(active)
        ? { traceId: active.traceId.padStart(32, '0'), spanId: active.spanId.padStart(16, '0') }
        : undefined;
    return new OtlpSpan(this, name, options, parent);
  }

  getTracer(): Tracer {
    return this.#tracer;
  }

  record(span: ExportedSpan): void {
    if (this.#closed) return;
    this.#queue.push(span);
    if (this.#timer === undefined) {
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        void this.flush(1000);
      }, 1000);
      this.#timer.unref?.();
    }
  }

  #payload(spans: readonly ExportedSpan[]): Record<string, unknown> {
    return {
      resourceSpans: [
        {
          resource: {
            attributes: keyValues({ 'service.name': this.#serviceName }),
          },
          scopeSpans: [
            {
              scope: { name: 'aid_runtime' },
              spans: spans.map((span) => ({
                traceId: span.traceId,
                spanId: span.spanId,
                ...(span.parentSpanId === undefined ? {} : { parentSpanId: span.parentSpanId }),
                name: span.name,
                kind: span.kind,
                startTimeUnixNano: unixNano(span.startMs),
                endTimeUnixNano: unixNano(span.endMs),
                attributes: keyValues(span.attributes),
                events: span.events.map((event) => ({
                  timeUnixNano: unixNano(event.timeMs),
                  name: event.name,
                  attributes: keyValues(event.attributes),
                })),
                ...(span.status === undefined ? {} : { status: span.status }),
              })),
            },
          ],
        },
      ],
    };
  }

  async flush(timeoutMs: number): Promise<void> {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    if (this.#inflight !== undefined) await this.#inflight;
    const batch = this.#queue.splice(0);
    if (batch.length === 0 || this.#closed) return;
    const body = JSON.stringify(this.#payload(batch));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
    timer.unref?.();
    this.#inflight = (async () => {
      try {
        await this.#fetch(this.#endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...this.#headers },
          body,
          signal: controller.signal,
        });
      } catch {
        // Telemetry must never fail a request or shutdown. The next batch or a retry
        // by the operator's collector will carry on.
      } finally {
        clearTimeout(timer);
        this.#inflight = undefined;
      }
    })();
    await this.#inflight;
  }

  async shutdown(timeoutMs: number): Promise<void> {
    await this.flush(timeoutMs);
    this.#closed = true;
  }
}

const HISTOGRAM_BOUNDS = [
  0, 5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500, 10000,
] as const;

interface MetricPoint {
  readonly attributes: Record<string, unknown>;
  readonly value: number;
  readonly count?: number;
  readonly sum?: number;
  readonly buckets?: number[];
}

interface MetricRecord {
  readonly name: string;
  readonly unit: string | undefined;
  readonly description: string | undefined;
  readonly kind: 'sum' | 'histogram';
  readonly points: Map<string, MetricPoint>;
}

function attributesKey(attributes: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(
    Object.keys(attributes)
      .sort()
      .map((key) => [key, attributes[key]]),
  );
}

function metricAttributes(attributes: unknown): Record<string, unknown> {
  if (typeof attributes !== 'object' || attributes === null) return {};
  return { ...(attributes as Record<string, unknown>) };
}

class OtlpMeter implements Meter {
  readonly #provider: OtlpMeterProvider;
  readonly #scope: string;

  constructor(provider: OtlpMeterProvider, scope: string) {
    this.#provider = provider;
    this.#scope = scope;
  }

  createCounter(name: string, options: MetricOptions = {}): Counter {
    const record = this.#provider.instrument(name, options, 'sum');
    return {
      add: (value: number, attributes?: unknown) => {
        if (!Number.isFinite(value) || value < 0) return;
        this.#provider.addSum(record, value, metricAttributes(attributes));
      },
    };
  }

  createHistogram(name: string, options: MetricOptions = {}): Histogram {
    const record = this.#provider.instrument(name, options, 'histogram');
    return {
      record: (value: number, attributes?: unknown) => {
        if (!Number.isFinite(value) || value < 0) return;
        this.#provider.recordHistogram(record, value, metricAttributes(attributes));
      },
    };
  }

  createGauge(): never {
    throw new Error(`gauge instruments are not exported by ${this.#scope}`);
  }

  createUpDownCounter(name: string, options: MetricOptions = {}): Counter {
    const record = this.#provider.instrument(name, options, 'sum');
    return {
      add: (value: number, attributes?: unknown) => {
        if (!Number.isFinite(value)) return;
        this.#provider.addSum(record, Math.max(value, 0), metricAttributes(attributes));
      },
    };
  }

  createObservableGauge(): never {
    throw new Error(`observable instruments are not exported by ${this.#scope}`);
  }

  createObservableCounter(): never {
    throw new Error(`observable instruments are not exported by ${this.#scope}`);
  }

  createObservableUpDownCounter(): never {
    throw new Error(`observable instruments are not exported by ${this.#scope}`);
  }

  addBatchObservableCallback(): void {
    // No observable instruments are created by the AID runtime.
  }

  removeBatchObservableCallback(): void {
    // No observable instruments are created by the AID runtime.
  }
}

class OtlpMeterProvider implements MeterProvider {
  readonly #serviceName: string;
  readonly #endpoint: string;
  readonly #headers: Record<string, string>;
  readonly #fetch: typeof fetch;
  readonly #records = new Map<string, MetricRecord>();
  readonly #startMs = Date.now();
  readonly #timer: ReturnType<typeof setInterval> | undefined;
  #inflight: Promise<void> | undefined;
  #closed = false;

  constructor(options: {
    serviceName: string;
    endpoint: string;
    headers: Record<string, string>;
    fetchImpl: typeof fetch;
    intervalMs: number;
  }) {
    this.#serviceName = options.serviceName;
    this.#endpoint = options.endpoint;
    this.#headers = options.headers;
    this.#fetch = options.fetchImpl;
    if (options.intervalMs > 0) {
      this.#timer = setInterval(() => {
        void this.flush(5000);
      }, options.intervalMs);
      this.#timer.unref?.();
    }
  }

  instrument(name: string, options: MetricOptions, kind: MetricRecord['kind']): MetricRecord {
    const existing = this.#records.get(name);
    if (existing !== undefined) return existing;
    const record: MetricRecord = {
      name,
      unit: options.unit,
      description: options.description,
      kind,
      points: new Map(),
    };
    this.#records.set(name, record);
    return record;
  }

  #point(
    record: MetricRecord,
    attributes: Record<string, unknown>,
    histogram: boolean,
  ): MetricPoint {
    const key = attributesKey(attributes);
    let point = record.points.get(key);
    if (point === undefined) {
      point = histogram
        ? {
            attributes,
            value: 0,
            count: 0,
            sum: 0,
            buckets: HISTOGRAM_BOUNDS.map(() => 0).concat(0),
          }
        : { attributes, value: 0 };
      record.points.set(key, point);
    }
    return point;
  }

  addSum(record: MetricRecord, value: number, attributes: Record<string, unknown>): void {
    if (this.#closed) return;
    const point = this.#point(record, attributes, false);
    (point as { value: number }).value = (point.value ?? 0) + value;
  }

  recordHistogram(record: MetricRecord, value: number, attributes: Record<string, unknown>): void {
    if (this.#closed) return;
    const point = this.#point(record, attributes, true) as MetricPoint & {
      count: number;
      sum: number;
      buckets: number[];
    };
    point.count += 1;
    point.sum += value;
    let index = HISTOGRAM_BOUNDS.findIndex((bound) => value <= bound);
    if (index < 0) index = HISTOGRAM_BOUNDS.length;
    point.buckets[index] = (point.buckets[index] ?? 0) + 1;
  }

  getMeter(name: string, version?: string): Meter {
    return new OtlpMeter(this, version === undefined ? name : `${name}@${version}`);
  }

  #payload(): Record<string, unknown> | undefined {
    const metrics: Record<string, unknown>[] = [];
    const now = Date.now();
    for (const record of this.#records.values()) {
      if (record.points.size === 0) continue;
      const base: Record<string, unknown> = { name: record.name };
      if (record.unit !== undefined) base.unit = record.unit;
      if (record.description !== undefined) base.description = record.description;
      if (record.kind === 'sum') {
        base.sum = {
          dataPoints: [...record.points.values()].map((point) => ({
            attributes: keyValues(point.attributes),
            startTimeUnixNano: unixNano(this.#startMs),
            timeUnixNano: unixNano(now),
            asDouble: point.value,
          })),
          aggregationTemporality: 2,
          isMonotonic: true,
        };
      } else {
        base.histogram = {
          dataPoints: [...record.points.values()].map((point) => ({
            attributes: keyValues(point.attributes),
            startTimeUnixNano: unixNano(this.#startMs),
            timeUnixNano: unixNano(now),
            count: String(point.count ?? 0),
            sum: point.sum ?? 0,
            explicitBounds: [...HISTOGRAM_BOUNDS],
            bucketCounts: (point.buckets ?? []).map((count) => String(count)),
          })),
          aggregationTemporality: 2,
        };
      }
      metrics.push(base);
    }
    if (metrics.length === 0) return undefined;
    return {
      resourceMetrics: [
        {
          resource: { attributes: keyValues({ 'service.name': this.#serviceName }) },
          scopeMetrics: [{ scope: { name: 'aid_runtime' }, metrics }],
        },
      ],
    };
  }

  async flush(timeoutMs: number): Promise<void> {
    if (this.#inflight !== undefined) await this.#inflight;
    if (this.#closed) return;
    const payload = this.#payload();
    if (payload === undefined) return;
    const body = JSON.stringify(payload);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
    timer.unref?.();
    this.#inflight = (async () => {
      try {
        await this.#fetch(this.#endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...this.#headers },
          body,
          signal: controller.signal,
        });
      } catch {
        // Metrics must never fail a request or shutdown. Cumulative totals stay in
        // memory so the next interval or shutdown flush retries them.
      } finally {
        clearTimeout(timer);
        this.#inflight = undefined;
      }
    })();
    await this.#inflight;
  }

  async shutdown(timeoutMs: number): Promise<void> {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    await this.flush(timeoutMs);
    this.#closed = true;
  }
}

/** Install the OTLP span exporter when the document declared one and the endpoint is set. */
export function configureExport(options: ConfigureExportOptions): ExportStatus {
  const declared = options.declared ?? 'otlp';
  const endpointEnv = options.endpointEnv ?? DEFAULT_ENDPOINT_ENV;
  const headersEnv = options.headersEnv;
  const gate = preamble({
    declared,
    signal: 'traces',
    signals: options.signals,
    endpointEnv,
    headersEnv,
    inactive: 'spans stay in-process',
  });
  if (gate.refused !== undefined) return gate.refused;
  const endpoint = gate.endpoint ?? '';
  const target = signalEndpoint(endpoint, 'traces');
  const provider = new OtlpTraceProvider({
    serviceName: options.serviceName,
    endpoint: target,
    headers: gate.headers ?? {},
    fetchImpl: options.fetchImpl ?? globalThis.fetch.bind(globalThis),
  });
  if (!trace.setGlobalTracerProvider(provider)) {
    return status(
      true,
      'already-configured',
      endpointEnv,
      'a tracer provider is already installed; this call installed nothing',
      headersEnv,
    );
  }
  ownedProviders.push({
    signal: 'traces',
    forceFlush: (timeoutMs) => provider.flush(timeoutMs),
    shutdown: (timeoutMs) => provider.shutdown(timeoutMs),
  });
  return status(
    true,
    'configured',
    endpointEnv,
    `spans export to ${target} over OTLP/HTTP as service ${options.serviceName}`,
    headersEnv,
  );
}

/** Install the OTLP metric exporter that carries the series alarms watch. */
export function configureMetrics(options: ConfigureMetricsOptions): ExportStatus {
  const declared = options.declared ?? 'otlp';
  const endpointEnv = options.metricsEndpointEnv || options.endpointEnv || DEFAULT_ENDPOINT_ENV;
  const headersEnv = options.metricsHeadersEnv || options.headersEnv;
  const gate = preamble({
    declared,
    signal: 'metrics',
    signals: options.signals,
    endpointEnv,
    headersEnv,
    inactive: 'the alert series are never published',
  });
  if (gate.refused !== undefined) return gate.refused;
  const target = signalEndpoint(gate.endpoint ?? '', 'metrics');
  const provider = new OtlpMeterProvider({
    serviceName: options.serviceName,
    endpoint: target,
    headers: gate.headers ?? {},
    fetchImpl: options.fetchImpl ?? globalThis.fetch.bind(globalThis),
    intervalMs: options.intervalMs ?? 60000,
  });
  if (!metrics.setGlobalMeterProvider(provider)) {
    void provider.shutdown(0);
    return status(
      true,
      'already-configured',
      endpointEnv,
      'a meter provider is already installed; this call installed nothing',
      headersEnv,
    );
  }
  ownedProviders.push({
    signal: 'metrics',
    forceFlush: (timeoutMs) => provider.flush(timeoutMs),
    shutdown: (timeoutMs) => provider.shutdown(timeoutMs),
  });
  return status(
    true,
    'configured',
    endpointEnv,
    `metrics export to ${target} over OTLP/HTTP as service ${options.serviceName} every ${options.intervalMs ?? 60000}ms`,
    headersEnv,
  );
}

/** Flush the providers this module installed without closing them. */
export async function flushObservability(timeoutMs = 5000): Promise<ShutdownStatus> {
  const bounded = Math.max(0, Math.trunc(timeoutMs));
  const signals: Signal[] = [];
  const failures: string[] = [];
  for (const provider of ownedProviders) {
    if (!signals.includes(provider.signal)) signals.push(provider.signal);
    try {
      await provider.forceFlush(bounded);
    } catch (error) {
      failures.push(`${provider.signal} flush: ${error instanceof Error ? error.name : 'Error'}`);
    }
  }
  return {
    flushed: failures.length === 0,
    signals,
    detail:
      failures.length === 0
        ? `flushed ${ownedProviders.length} OTLP provider${ownedProviders.length === 1 ? '' : 's'} with timeout ${bounded}ms`
        : `some providers failed to flush: ${failures.join(', ')}`,
  };
}

/** Flush and shut down the providers this module installed, and the archive writer. */
export async function shutdownObservability(timeoutMs = 5000): Promise<ShutdownStatus> {
  const owned = ownedProviders.splice(0);
  const bounded = Math.max(0, Math.trunc(timeoutMs));
  let archiveResult: Awaited<ReturnType<typeof shutdownArchive>> | undefined;
  let archiveError: string | undefined;
  try {
    if (archiveActive()) archiveResult = await shutdownArchive(bounded);
  } catch (error) {
    archiveError = `archive flush: ${error instanceof Error ? error.name : 'Error'}`;
  }
  if (owned.length === 0 && archiveResult === undefined && archiveError === undefined) {
    return {
      flushed: true,
      signals: [],
      detail: 'no OTLP providers installed by aid_runtime; nothing to flush',
    };
  }
  const signals: ShutdownSignal[] = [];
  const failures: string[] = [];
  for (const provider of owned) {
    if (!signals.includes(provider.signal)) signals.push(provider.signal);
    try {
      await provider.shutdown(bounded);
    } catch (error) {
      failures.push(
        `${provider.signal} shutdown: ${error instanceof Error ? error.name : 'Error'}`,
      );
    }
  }
  if (archiveResult !== undefined) signals.push('archive');
  if (archiveError !== undefined) failures.push(archiveError);
  const baseDetail = `flushed and shut down ${owned.length} OTLP provider${owned.length === 1 ? '' : 's'} with timeout ${bounded}ms`;
  const detail =
    archiveResult === undefined
      ? baseDetail
      : owned.length > 0
        ? `${baseDetail}; ${archiveResult.detail}`
        : archiveResult.detail;
  if (failures.length > 0) {
    return {
      flushed: false,
      signals,
      detail: `some providers failed to flush: ${failures.join(', ')}`,
    };
  }
  if (archiveResult !== undefined && !archiveResult.flushed) {
    return { flushed: false, signals, detail };
  }
  return { flushed: true, signals, detail };
}
