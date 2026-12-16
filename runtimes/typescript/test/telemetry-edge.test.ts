/**
 * Branch-level coverage for the OTLP exporter: malformed configuration, span and metric
 * instrument shapes, flush concurrency and failure isolation. The happy-path wire contract
 * lives in `telemetry.test.ts`; these cases pin the edges that must never throw into an
 * application request or shutdown.
 */

import {
  context,
  metrics as otelMetrics,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import { afterEach, describe, expect, it } from 'vitest';

import { recordAgentRun, recordEvalCase } from '../src/metrics.js';
import {
  configureExport,
  configureMetrics,
  DEFAULT_ENDPOINT_ENV,
  exportStatusToJson,
  flushObservability,
  parseHeaders,
  shutdownObservability,
  signalEndpoint,
} from '../src/telemetry.js';

interface Call {
  readonly url: string;
  readonly body: Record<string, unknown>;
}

function makeFetch(calls: Call[]): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const raw = typeof init?.body === 'string' ? init.body : '{}';
    calls.push({ url: String(url), body: JSON.parse(raw) as Record<string, unknown> });
    return new Response(null, { status: 200 });
  }) as typeof fetch;
}

function spansOf(body: Record<string, unknown>): Record<string, unknown>[] {
  const resources = body.resourceSpans as { scopeSpans: { spans: Record<string, unknown>[] }[] }[];
  return resources.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans));
}

function metricsOf(body: Record<string, unknown>): Record<string, unknown>[] {
  const resources = body.resourceMetrics as {
    scopeMetrics: { metrics: Record<string, unknown>[] }[];
  }[];
  return resources.flatMap((resource) => resource.scopeMetrics.flatMap((scope) => scope.metrics));
}

function attributeOf(span: Record<string, unknown>, key: string): Record<string, unknown> {
  const attributes = span.attributes as { key: string; value: Record<string, unknown> }[];
  return attributes.find((entry) => entry.key === key)?.value ?? {};
}

afterEach(async () => {
  await shutdownObservability(100);
  trace.disable();
  otelMetrics.disable();
  for (const name of [
    DEFAULT_ENDPOINT_ENV,
    'CUSTOM_ENDPOINT',
    'METRICS_ENDPOINT',
    'AID_OTLP_HEADERS',
    'AID_METRICS_HEADERS',
    'AID_METRICS_ENDPOINT',
  ]) {
    delete process.env[name];
  }
});

describe('configuration edge cases', () => {
  it('parses header map whitespace, escapes and control characters', () => {
    expect(parseHeaders('  A=1%2C2  ,  , x=  value  ')).toEqual({ a: '1,2', x: 'value' });
    expect(parseHeaders('bad=%ZZ,raw=a=b')).toEqual({ bad: '%ZZ', raw: 'a=b' });
    expect(parseHeaders('control=a\u0001')).toBeUndefined();
    expect(parseHeaders('control=a\u007f')).toBeUndefined();
    expect(parseHeaders(',,,')).toBeUndefined();
  });

  it('rejects non-http, blank, control-character and malformed endpoint values', () => {
    process.env[DEFAULT_ENDPOINT_ENV] = 'ftp://collector.example';
    expect(configureExport({ serviceName: 'svc' }).reason).toBe('endpoint-invalid');
    process.env[DEFAULT_ENDPOINT_ENV] = 'http://';
    expect(configureExport({ serviceName: 'svc' }).reason).toBe('endpoint-invalid');
    process.env[DEFAULT_ENDPOINT_ENV] = 'http://collector.example\u0001';
    expect(configureExport({ serviceName: 'svc' }).reason).toBe('endpoint-invalid');
  });

  it('normalizes signal paths and preserves vendor paths', () => {
    expect(signalEndpoint('http://collector:4318///', 'traces')).toBe(
      'http://collector:4318/v1/traces',
    );
    expect(signalEndpoint('http://vendor/api/otel/v1/metrics', 'traces')).toBe(
      'http://vendor/api/otel/v1/traces',
    );
  });

  it('serialises status without headersEnv when absent', () => {
    const json = exportStatusToJson({
      configured: false,
      reason: 'not-declared',
      endpointEnv: 'COLLECTOR',
      detail: 'none',
    });
    expect(json).toEqual({
      configured: false,
      reason: 'not-declared',
      endpointEnv: 'COLLECTOR',
      detail: 'none',
    });
  });

  it('resolves metrics endpoint and header overrides and fallbacks', () => {
    const declaredNone = configureMetrics({
      serviceName: 'svc',
      declared: 'none',
      endpointEnv: 'CUSTOM_ENDPOINT',
      headersEnv: 'AID_OTLP_HEADERS',
    });
    expect(declaredNone.reason).toBe('not-declared');
    expect(declaredNone.endpointEnv).toBe('CUSTOM_ENDPOINT');
    expect(declaredNone.headersEnv).toBe('AID_OTLP_HEADERS');

    const separateUnset = configureMetrics({
      serviceName: 'svc',
      metricsEndpointEnv: 'METRICS_ENDPOINT',
      endpointEnv: 'CUSTOM_ENDPOINT',
    });
    expect(separateUnset.reason).toBe('endpoint-env-unset');
    expect(separateUnset.endpointEnv).toBe('METRICS_ENDPOINT');

    process.env.METRICS_ENDPOINT = 'http://metrics.example:4318';
    const headersUnset = configureMetrics({
      serviceName: 'svc',
      metricsEndpointEnv: 'METRICS_ENDPOINT',
      metricsHeadersEnv: 'AID_METRICS_HEADERS',
    });
    expect(headersUnset.reason).toBe('headers-env-unset');
    process.env.AID_METRICS_HEADERS = 'not-a-map';
    const headersInvalid = configureMetrics({
      serviceName: 'svc',
      metricsEndpointEnv: 'METRICS_ENDPOINT',
      metricsHeadersEnv: 'AID_METRICS_HEADERS',
    });
    expect(headersInvalid.reason).toBe('headers-env-invalid');
    expect(headersInvalid.endpointEnv).toBe('METRICS_ENDPOINT');

    process.env.AID_OTLP_HEADERS = 'api-key=secret';
    const calls: Call[] = [];
    const configured = configureMetrics({
      serviceName: 'svc',
      metricsEndpointEnv: 'METRICS_ENDPOINT',
      metricsHeadersEnv: '',
      headersEnv: 'AID_OTLP_HEADERS',
      fetchImpl: makeFetch(calls),
      intervalMs: 0,
    });
    expect(configured.reason).toBe('configured');
    expect(configured.headersEnv).toBe('AID_OTLP_HEADERS');
    expect(configured.detail).toContain('/v1/metrics');

    const second = configureMetrics({
      serviceName: 'svc',
      metricsEndpointEnv: 'METRICS_ENDPOINT',
      fetchImpl: makeFetch(calls),
    });
    expect(second.reason).toBe('already-configured');
  });
});

describe('OTLP span instrument edges', () => {
  it('encodes every attribute, event time, status and span kind shape', async () => {
    process.env[DEFAULT_ENDPOINT_ENV] = 'http://collector.example:4318';
    const calls: Call[] = [];
    configureExport({ serviceName: 'svc', fetchImpl: makeFetch(calls) });

    const tracer = trace.getTracer('edge');
    const span = tracer.startSpan('manual', {
      kind: SpanKind.PRODUCER,
      startTime: new Date(1000),
      attributes: {
        int: 1,
        float: 1.5,
        bool: true,
        list: [1, 'x', null],
        obj: { a: true },
        undef: undefined,
        nil: null,
      },
    });
    span.setAttribute('after', 'yes');
    span.setAttribute('skip', undefined as never);
    span.setAttributes({ multi: 2 });
    span.addEvent('evt-attrs', { k: 'v' }, [1, 500_000_000] as [number, number]);
    span.addEvent('evt-date', new Date(2000));
    span.addEvent('evt-hr', [3, 250_000_000] as [number, number]);
    span.addEvent('evt-time', 1500);
    span.recordException('plain failure');
    span.recordException(new Error('error failure'));
    span.setStatus({ code: SpanStatusCode.OK });
    span.setStatus({ code: SpanStatusCode.ERROR, message: 'ignored after OK' });
    span.setStatus({ code: SpanStatusCode.UNSET });
    span.updateName('renamed');
    expect(span.isRecording()).toBe(true);
    span.addLink({ context: span.spanContext() });
    span.addLinks([{ context: span.spanContext() }]);
    span.end(new Date(3000));
    expect(span.isRecording()).toBe(false);
    span.end();

    for (const [name, kind] of [
      ['defaults', undefined],
      ['server', SpanKind.SERVER],
      ['client', SpanKind.CLIENT],
      ['consumer', SpanKind.CONSUMER],
      ['unknown-kind', 99],
    ] as const) {
      const started = tracer.startSpan(name, kind === undefined ? {} : { kind: kind as SpanKind });
      started.end(5000);
    }

    tracer.startActiveSpan('active-bare', (active) => {
      active.end(1);
    });
    tracer.startActiveSpan('active-options', { attributes: { a: 1 } }, (active) => {
      active.end(1);
    });
    const parent = tracer.startSpan('parent');
    context.with(trace.setSpan(context.active(), parent), () => {
      tracer.startActiveSpan('active-context', (active) => {
        active.end(1);
      });
      tracer.startActiveSpan(
        'active-all',
        { attributes: { b: 2 } },
        undefined as never,
        (active) => {
          active.end(1);
        },
      );
    });
    parent.end(1);
    tracer.startActiveSpan('active-root', {}, ROOT_CONTEXT, (active) => {
      active.end(1);
    });

    const flushed = await flushObservability(1000);
    expect(flushed.flushed).toBe(true);
    expect(flushed.detail).toContain('1 OTLP provider');
    expect(calls).toHaveLength(1);
    const spans = spansOf(calls[0]?.body ?? {});
    const manual = spans.find((entry) => entry.name === 'renamed');
    expect(manual).toBeDefined();
    if (manual === undefined) throw new Error('expected the manual span');
    expect(manual.kind).toBe(4);
    expect(manual.status).toEqual({ code: 1, message: undefined });
    expect(attributeOf(manual, 'int')).toEqual({ intValue: '1' });
    expect(attributeOf(manual, 'float')).toEqual({ doubleValue: 1.5 });
    expect(attributeOf(manual, 'bool')).toEqual({ boolValue: true });
    expect(attributeOf(manual, 'list')).toEqual({
      arrayValue: {
        values: [{ intValue: '1' }, { stringValue: 'x' }, { stringValue: 'null' }],
      },
    });
    expect(attributeOf(manual, 'obj')).toEqual({
      kvlistValue: { values: [{ key: 'a', value: { boolValue: true } }] },
    });
    expect(attributeOf(manual, 'undef')).toEqual({});
    expect(attributeOf(manual, 'nil')).toEqual({});
    expect(attributeOf(manual, 'skip')).toEqual({});
    expect(attributeOf(manual, 'after')).toEqual({ stringValue: 'yes' });
    expect(attributeOf(manual, 'multi')).toEqual({ intValue: '2' });
    const events = manual.events as { name: string; attributes: { key: string }[] }[];
    expect(events.map((event) => event.name)).toEqual([
      'evt-attrs',
      'evt-date',
      'evt-hr',
      'evt-time',
      'exception',
      'exception',
    ]);
    expect(events[0]?.attributes[0]?.key).toBe('k');
    const kinds = Object.fromEntries(spans.map((entry) => [entry.name, entry.kind]));
    expect(kinds['defaults']).toBe(1);
    expect(kinds['server']).toBe(2);
    expect(kinds['client']).toBe(3);
    expect(kinds['consumer']).toBe(5);
    expect(kinds['unknown-kind']).toBe(0);
    expect(kinds['active-root']).toBeDefined();

    const empty = await flushObservability(1000);
    expect(empty.flushed).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('coalesces concurrent flushes and survives serialisation failures on flush and shutdown', async () => {
    process.env[DEFAULT_ENDPOINT_ENV] = 'http://collector.example:4318';
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let posts = 0;
    configureExport({
      serviceName: 'svc',
      fetchImpl: (async () => {
        posts += 1;
        await gate;
        return new Response(null, { status: 200 });
      }) as typeof fetch,
    });
    const tracer = trace.getTracer('edge');
    tracer.startSpan('queued').end(10);
    const first = flushObservability(1000);
    const second = flushObservability(1000);
    release?.();
    await Promise.all([first, second]);
    expect(posts).toBe(1);

    const bad = (): Record<string, unknown> => {
      const value: Record<string, unknown> = {};
      Object.defineProperty(value, 'boom', {
        enumerable: true,
        get() {
          throw new Error('cannot serialise');
        },
      });
      return value;
    };
    const failingFlush = tracer.startSpan('bad-flush');
    failingFlush.setAttribute('bad', bad() as never);
    failingFlush.end();
    const flush = await flushObservability(100);
    expect(flush.flushed).toBe(false);
    expect(flush.detail).toContain('traces flush: Error');

    const failingShutdown = tracer.startSpan('bad-shutdown');
    failingShutdown.setAttribute('bad', bad() as never);
    failingShutdown.end();
    const shutdown = await shutdownObservability(100);
    expect(shutdown.flushed).toBe(false);
    expect(shutdown.signals).toEqual(['traces']);
    expect(shutdown.detail).toContain('traces shutdown: Error');
  });

  it('ignores spans recorded after the provider has shut down', async () => {
    process.env[DEFAULT_ENDPOINT_ENV] = 'http://collector.example:4318';
    const calls: Call[] = [];
    configureExport({ serviceName: 'svc', fetchImpl: makeFetch(calls) });
    const tracer = trace.getTracer('edge');
    await shutdownObservability(100);
    tracer.startSpan('after-shutdown').end();
    expect(calls).toHaveLength(0);
  });
});

describe('OTLP metric instrument edges', () => {
  it('exports sums and histograms, ignores bad samples, and guards after shutdown', async () => {
    process.env[DEFAULT_ENDPOINT_ENV] = 'http://collector.example:4318';
    const calls: Call[] = [];
    configureMetrics({ serviceName: 'svc', fetchImpl: makeFetch(calls), intervalMs: 0 });

    const meter = otelMetrics.getMeter('edge', '1.2.3');
    const counter = meter.createCounter('custom.counter', { unit: 'c', description: 'd' });
    meter.createCounter('custom.counter');
    counter.add(2, { a: 1 });
    counter.add(3, { a: 1 });
    counter.add(1, null as never);
    counter.add(1, 'not-object' as never);
    counter.add(Number.NaN);
    counter.add(-1);

    const histogram = meter.createHistogram('custom.hist', { unit: 'ms', description: 'd' });
    histogram.record(5, { b: 2 });
    histogram.record(20_000);
    histogram.record(7, { b: 2 });
    histogram.record(Number.POSITIVE_INFINITY);
    histogram.record(-2);

    const upDown = meter.createUpDownCounter('custom.updown');
    upDown.add(-3);
    upDown.add(4);
    upDown.add(Number.NaN);

    expect(() => meter.createGauge('gauge')).toThrow(/gauge/);
    expect(() => meter.createObservableGauge('observable-gauge')).toThrow(/observable/);
    expect(() => meter.createObservableCounter('observable-counter')).toThrow(/observable/);
    expect(() => meter.createObservableUpDownCounter('observable-updown')).toThrow(/observable/);
    meter.addBatchObservableCallback(() => undefined, []);
    meter.removeBatchObservableCallback(() => undefined, []);

    recordAgentRun({ agentId: 'solo', costUsd: 0.5, tokens: 12 });
    recordEvalCase({ evalId: 'refund', costUsd: 0.2, latencyMs: 12 });

    const flushed = await flushObservability(1000);
    expect(flushed.flushed).toBe(true);
    expect(calls).toHaveLength(1);
    const metrics = metricsOf(calls[0]?.body ?? {});
    const byName = new Map(metrics.map((metric) => [metric.name, metric]));
    expect([...byName.keys()].sort()).toEqual([
      'agent.cost',
      'agent.tokens',
      'custom.counter',
      'custom.hist',
      'custom.updown',
      'eval.cost',
      'eval.latency.p95',
    ]);
    const counterMetric = byName.get('custom.counter') as {
      unit: string;
      description: string;
      sum: { dataPoints: { asDouble: number }[] };
    };
    expect(counterMetric.unit).toBe('c');
    expect(counterMetric.description).toBe('d');
    expect(counterMetric.sum.dataPoints.reduce((sum, point) => sum + point.asDouble, 0)).toBe(7);

    const histogramMetric = byName.get('custom.hist') as {
      histogram: { dataPoints: { count: string; sum: number; bucketCounts: string[] }[] };
    };
    const allHistogram = histogramMetric.histogram.dataPoints;
    expect(allHistogram.reduce((sum, point) => sum + Number(point.count), 0)).toBe(3);
    expect(allHistogram.some((point) => point.bucketCounts.at(-1) === '1')).toBe(true);
    expect(allHistogram.some((point) => point.bucketCounts.at(-1) === '0')).toBe(true);

    const shutdown = await shutdownObservability(100);
    expect(shutdown.flushed).toBe(true);
    counter.add(1);
    histogram.record(1);
    upDown.add(1);
  });

  it('reuses existing metric instruments and covers default meter version', async () => {
    process.env[DEFAULT_ENDPOINT_ENV] = 'http://collector.example:4318';
    const calls: Call[] = [];
    configureMetrics({ serviceName: 'svc', fetchImpl: makeFetch(calls), intervalMs: 0 });
    const meter = otelMetrics.getMeter('unversioned');
    meter.createCounter('dup.counter').add(1);
    meter.createCounter('dup.counter').add(2);
    const histogram = meter.createHistogram('dup.hist');
    histogram.record(6);
    histogram.record(5001);
    await flushObservability(1000);
    const metrics = metricsOf(calls[0]?.body ?? {});
    expect(metrics.find((metric) => metric.name === 'dup.counter')).toBeDefined();
    const hist = metrics.find((metric) => metric.name === 'dup.hist') as {
      histogram: { dataPoints: { count: string; buckets?: unknown }[] };
    };
    expect(Number(hist.histogram.dataPoints[0]?.count)).toBe(2);
  });
});
