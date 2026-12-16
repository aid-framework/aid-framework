/**
 * OTLP/HTTP export, lifecycle and the shared trace identity.
 *
 * The exporter is dependency-free, so these tests drive it through the fetch seam and
 * assert on the JSON posted to a mock collector. The local JSONL sink and the OTLP
 * payload must carry the same trace and span ids: a trace on disk and a trace in a
 * backend are two views of one execution, not two executions.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { metrics as otelMetrics, trace } from '@opentelemetry/api';
import { afterEach, describe, expect, it } from 'vitest';
import { flushLocalTrace } from '../src/local-trace.js';
import { recordAgentRun } from '../src/metrics.js';
import {
  configureExport,
  configureMetrics,
  DEFAULT_ENDPOINT_ENV,
  EXPORT_KINDS,
  exportStatusToJson,
  flushObservability,
  parseHeaders,
  SIGNAL_PATHS,
  shutdownObservability,
  shutdownStatusToJson,
  signalEndpoint,
} from '../src/telemetry.js';
import { ATTRIBUTES, startRuntimeSpan, withRuntimeSpan } from '../src/tracing.js';

const created: string[] = [];

interface Call {
  readonly url: string;
  readonly init: RequestInit;
  readonly body: Record<string, unknown>;
}

function makeFetch(calls: Call[]): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const raw = typeof init?.body === 'string' ? init.body : '{}';
    calls.push({
      url: String(url),
      init: init ?? {},
      body: JSON.parse(raw) as Record<string, unknown>,
    });
    return new Response(null, { status: 200 });
  }) as typeof fetch;
}

function traceDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aid-telemetry-'));
  created.push(dir);
  return dir;
}

async function localRecords(dir: string): Promise<Record<string, unknown>[]> {
  await flushLocalTrace();
  const names = readdirSync(dir).filter((name) => name.endsWith('.jsonl'));
  return names.flatMap((name) =>
    readFileSync(join(dir, name), 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>),
  );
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

afterEach(async () => {
  await shutdownObservability(100);
  trace.disable();
  otelMetrics.disable();
  delete process.env[DEFAULT_ENDPOINT_ENV];
  delete process.env.AID_OTLP_HEADERS;
  delete process.env.AID_METRICS_ENDPOINT;
  delete process.env.AID_TRACE_DIR;
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('telemetry constants and status', () => {
  it('uses the standard endpoint variable and only the OTLP transport', () => {
    expect(DEFAULT_ENDPOINT_ENV).toBe('OTEL_EXPORTER_OTLP_ENDPOINT');
    expect(EXPORT_KINDS).toEqual(['otlp']);
    expect(SIGNAL_PATHS).toEqual(['/v1/traces', '/v1/metrics']);
  });

  it('builds signal URLs by stripping a known signal path first', () => {
    expect(signalEndpoint('http://localhost:4318', 'traces')).toBe(
      'http://localhost:4318/v1/traces',
    );
    expect(signalEndpoint('http://localhost:4318/v1/traces', 'traces')).toBe(
      'http://localhost:4318/v1/traces',
    );
    expect(signalEndpoint('http://localhost:4318/v1/traces/', 'metrics')).toBe(
      'http://localhost:4318/v1/metrics',
    );
  });

  it('parses OTLP header maps and refuses malformed entries', () => {
    expect(parseHeaders('api-key=abc%3D123,x-tenant=ops')).toEqual({
      'api-key': 'abc=123',
      'x-tenant': 'ops',
    });
    expect(parseHeaders('')).toBeUndefined();
    expect(parseHeaders('not-a-header')).toBeUndefined();
    expect(parseHeaders('=value')).toBeUndefined();
    expect(parseHeaders('key=')).toBeUndefined();
    expect(parseHeaders('bad name=value')).toBeUndefined();
  });

  it('serialises status without ever including header values', () => {
    expect(
      exportStatusToJson({
        configured: true,
        reason: 'configured',
        endpointEnv: 'COLLECTOR',
        detail: 'detail',
        headersEnv: 'HEADERS',
      }),
    ).toEqual({
      configured: true,
      reason: 'configured',
      endpointEnv: 'COLLECTOR',
      detail: 'detail',
      headersEnv: 'HEADERS',
    });
    expect(shutdownStatusToJson({ flushed: true, signals: ['traces'], detail: 'done' })).toEqual({
      flushed: true,
      signals: ['traces'],
      detail: 'done',
    });
  });
});

describe('configureExport gates', () => {
  it('installs nothing when the document declared no export', () => {
    process.env[DEFAULT_ENDPOINT_ENV] = 'http://localhost:4318';
    const status = configureExport({ serviceName: 'copilot', declared: 'none' });
    expect(status.configured).toBe(false);
    expect(status.reason).toBe('not-declared');
    expect(status.detail).toContain('observability.export');
  });

  it('refuses an unset, blank or invalid endpoint', () => {
    expect(configureExport({ serviceName: 'copilot' }).reason).toBe('endpoint-env-unset');
    process.env[DEFAULT_ENDPOINT_ENV] = '   ';
    expect(configureExport({ serviceName: 'copilot' }).reason).toBe('endpoint-env-unset');
    process.env[DEFAULT_ENDPOINT_ENV] = 'not a url';
    expect(configureExport({ serviceName: 'copilot' }).reason).toBe('endpoint-invalid');
  });

  it('reads the endpoint variable named by the document', () => {
    const status = configureExport({ serviceName: 'copilot', endpointEnv: 'COLLECTOR_ADDR' });
    expect(status.reason).toBe('endpoint-env-unset');
    expect(status.endpointEnv).toBe('COLLECTOR_ADDR');
    expect(status.detail).toContain('COLLECTOR_ADDR');
  });

  it('refuses when traces are disabled by signals', () => {
    process.env[DEFAULT_ENDPOINT_ENV] = 'http://localhost:4318';
    const status = configureExport({
      serviceName: 'copilot',
      signals: ['metrics'],
    });
    expect(status.configured).toBe(false);
    expect(status.reason).toBe('signal-disabled');

    const metricsStatus = configureMetrics({
      serviceName: 'copilot',
      signals: ['traces'],
    });
    expect(metricsStatus.configured).toBe(false);
    expect(metricsStatus.reason).toBe('signal-disabled');
  });

  it('requires a valid headers variable when headersEnv is declared', () => {
    process.env[DEFAULT_ENDPOINT_ENV] = 'http://localhost:4318';
    expect(configureExport({ serviceName: 'copilot', headersEnv: 'AID_OTLP_HEADERS' }).reason).toBe(
      'headers-env-unset',
    );

    process.env.AID_OTLP_HEADERS = 'not a map';
    const invalid = configureExport({ serviceName: 'copilot', headersEnv: 'AID_OTLP_HEADERS' });
    expect(invalid.reason).toBe('headers-env-invalid');
    expect(invalid.detail).not.toContain('not a map');
  });
});

describe('OTLP trace export', () => {
  it('posts OTLP JSON with resource, scope, parent ids, attributes, events and status', async () => {
    const dir = traceDir();
    process.env.AID_TRACE_DIR = dir;
    process.env[DEFAULT_ENDPOINT_ENV] = 'http://collector.example:4318';
    process.env.AID_OTLP_HEADERS = 'authorization=Bearer%20test,x-tenant=ops';
    const calls: Call[] = [];

    const status = configureExport({
      serviceName: 'support-copilot',
      headersEnv: 'AID_OTLP_HEADERS',
      fetchImpl: makeFetch(calls),
    });
    expect(status.configured).toBe(true);
    expect(status.reason).toBe('configured');
    expect(status.detail).toContain('/v1/traces');
    expect(status.detail).not.toContain('Bearer');

    const second = configureExport({ serviceName: 'support-copilot' });
    expect(second.configured).toBe(true);
    expect(second.reason).toBe('already-configured');

    await withRuntimeSpan(
      startRuntimeSpan('root', { attributes: { [ATTRIBUTES.system]: 'aid' } }),
      async (span) => {
        span.addEvent('aid.guardrail', {
          [ATTRIBUTES.guardrailId]: 'pii',
          [ATTRIBUTES.guardrailPolicies]: 'pii-detect,secret-scan',
        });
        await withRuntimeSpan(
          startRuntimeSpan('child', {
            attributes: {
              nested: { items: [1, true] } as unknown as string,
              [ATTRIBUTES.inputTokens]: 7,
              [ATTRIBUTES.costUsd]: 0.25,
            },
          }),
          async (child) => {
            child.setStatus({ code: 1 });
          },
        );
      },
    );

    const shutdown = await shutdownObservability(1000);
    expect(shutdown.flushed).toBe(true);
    expect(shutdown.signals).toEqual(['traces']);
    expect(calls).toHaveLength(1);

    const [call] = calls;
    expect(call).toBeDefined();
    if (call === undefined) throw new Error('expected an export call');
    expect(call.url).toBe('http://collector.example:4318/v1/traces');
    const headers = call.init.headers as Record<string, string>;
    expect(headers['content-type']).toBe('application/json');
    expect(headers.authorization).toBe('Bearer test');
    expect(headers['x-tenant']).toBe('ops');

    const resource = (
      call.body.resourceSpans as {
        resource: { attributes: { key: string; value: Record<string, unknown> }[] };
        scopeSpans: { scope: { name: string }; spans: Record<string, unknown>[] }[];
      }[]
    )[0];
    expect(resource).toBeDefined();
    if (resource === undefined) throw new Error('expected a resource span');
    expect(resource.resource.attributes).toEqual([
      { key: 'service.name', value: { stringValue: 'support-copilot' } },
    ]);
    expect(resource.scopeSpans[0]?.scope.name).toBe('aid_runtime');

    const spans = spansOf(call.body);
    expect(spans.map((span) => span.name).sort()).toEqual(['child', 'root']);
    const root = spans.find((span) => span.name === 'root');
    const child = spans.find((span) => span.name === 'child');
    expect(root?.kind).toBe(1);
    expect(root?.parentSpanId).toBeUndefined();
    expect(child?.parentSpanId).toBe(root?.spanId);
    expect(child?.traceId).toBe(root?.traceId);
    expect(String(root?.traceId)).toMatch(/^[0-9a-f]{32}$/);
    expect(String(root?.spanId)).toMatch(/^[0-9a-f]{16}$/);
    expect(child?.status).toEqual({ code: 1 });
    expect(child?.startTimeUnixNano).toMatch(/^\d+$/);
    expect(child?.endTimeUnixNano).toMatch(/^\d+$/);

    expect(child).toBeDefined();
    if (child === undefined) throw new Error('expected a child span');
    const childAttributes = Object.fromEntries(
      (child.attributes as { key: string; value: unknown }[]).map((entry) => [
        entry.key,
        entry.value,
      ]),
    );
    expect(childAttributes[ATTRIBUTES.inputTokens]).toEqual({ intValue: '7' });
    expect(childAttributes[ATTRIBUTES.costUsd]).toEqual({ doubleValue: 0.25 });
    expect(childAttributes.nested).toEqual({
      kvlistValue: {
        values: [
          {
            key: 'items',
            value: { arrayValue: { values: [{ intValue: '1' }, { boolValue: true }] } },
          },
        ],
      },
    });
    const rootEvents = root?.events as {
      name: string;
      attributes: { key: string; value: unknown }[];
    }[];
    expect(rootEvents[0]?.name).toBe('aid.guardrail');
    const eventAttributes = Object.fromEntries(
      rootEvents[0]?.attributes.map((entry) => [entry.key, entry.value]) ?? [],
    );
    expect(eventAttributes['aid.guardrail.policies']).toEqual({
      stringValue: 'pii-detect,secret-scan',
    });

    // The local sink wrote the very same ids the collector received.
    const local = await localRecords(dir);
    const localRoot = local.find((record) => record.name === 'root');
    const localChild = local.find((record) => record.name === 'child');
    expect(localRoot?.trace_id).toBe(root?.traceId);
    expect(localRoot?.span_id).toBe(root?.spanId);
    expect(localChild?.trace_id).toBe(root?.traceId);
    expect(localChild?.span_id).toBe(child?.spanId);
    expect(localChild?.parent_span_id).toBe(root?.spanId);
    expect(localRoot).toBeDefined();
    if (localRoot === undefined) throw new Error('expected a local root record');
    expect((localRoot.attributes as Record<string, unknown>)[ATTRIBUTES.system]).toBe('aid');
  });

  it('flushes queued spans without closing the provider and can shut down twice safely', async () => {
    process.env[DEFAULT_ENDPOINT_ENV] = 'http://collector.example:4318';
    const calls: Call[] = [];
    expect(configureExport({ serviceName: 'svc', fetchImpl: makeFetch(calls) }).reason).toBe(
      'configured',
    );

    startRuntimeSpan('one').end();
    const flushed = await flushObservability(1000);
    expect(flushed.flushed).toBe(true);
    expect(flushed.signals).toEqual(['traces']);
    expect(calls).toHaveLength(1);
    expect(spansOf(calls[0]?.body ?? {}).map((span) => span.name)).toEqual(['one']);

    startRuntimeSpan('two').end();
    const first = await shutdownObservability(1000);
    expect(first.flushed).toBe(true);
    expect(calls).toHaveLength(2);
    expect(spansOf(calls[1]?.body ?? {}).map((span) => span.name)).toEqual(['two']);

    const second = await shutdownObservability(1000);
    expect(second.flushed).toBe(true);
    expect(second.signals).toEqual([]);
    expect(second.detail).toContain('nothing to flush');
  });

  it('never fails a request or shutdown when the collector errors', async () => {
    process.env[DEFAULT_ENDPOINT_ENV] = 'http://collector.example:4318';
    const failing = (async () => {
      throw new Error('collector down with secret header');
    }) as unknown as typeof fetch;
    configureExport({ serviceName: 'svc', fetchImpl: failing });

    startRuntimeSpan('one').end();
    const shutdown = await shutdownObservability(1000);
    expect(shutdown.flushed).toBe(true);
    expect(shutdown.detail).not.toContain('secret');
  });
});

describe('OTLP metrics export', () => {
  it('posts cumulative sums and histograms under the metrics path and selected endpoint', async () => {
    process.env.DEFAULT_ENDPOINT_ENV = 'http://collector.example:4318';
    process.env.AID_METRICS_ENDPOINT = 'http://metrics.example:4318/otlp';
    process.env.AID_OTLP_HEADERS = 'x-api-key=metrics-key';
    const calls: Call[] = [];

    const status = configureMetrics({
      serviceName: 'support-copilot',
      metricsEndpointEnv: 'AID_METRICS_ENDPOINT',
      metricsHeadersEnv: 'AID_OTLP_HEADERS',
      intervalMs: 0,
      fetchImpl: makeFetch(calls),
    });
    expect(status.configured).toBe(true);
    expect(status.reason).toBe('configured');
    expect(status.detail).toContain('/v1/metrics');
    expect(status.detail).not.toContain('metrics-key');

    recordAgentRun({ agentId: 'solo', costUsd: 0.25, tokens: 120 });
    recordAgentRun({ agentId: 'solo', costUsd: 0.5, tokens: 80 });
    recordAgentRun({ agentId: 'other', costUsd: 0.1, tokens: 10 });

    const flushed = await flushObservability(1000);
    expect(flushed.flushed).toBe(true);
    expect(flushed.signals).toEqual(['metrics']);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call).toBeDefined();
    if (call === undefined) throw new Error('expected a metrics export call');
    expect(call.url).toBe('http://metrics.example:4318/otlp/v1/metrics');
    expect((call.init.headers as Record<string, string>)['x-api-key']).toBe('metrics-key');

    const metrics = metricsOf(call.body);
    expect(metrics.map((metric) => metric.name).sort()).toEqual(['agent.cost', 'agent.tokens']);
    const cost = metrics.find((metric) => metric.name === 'agent.cost');
    expect(cost).toBeDefined();
    if (cost === undefined) throw new Error('expected an agent.cost metric');
    const sum = cost.sum as {
      aggregationTemporality: number;
      isMonotonic: boolean;
      dataPoints: { attributes: { key: string; value: unknown }[]; asDouble: number }[];
    };
    expect(sum.aggregationTemporality).toBe(2);
    expect(sum.isMonotonic).toBe(true);
    expect(sum.dataPoints).toHaveLength(2);
    const solo = sum.dataPoints.find(
      (point) =>
        (point.attributes[0]?.value as { stringValue?: string } | undefined)?.stringValue ===
        'solo',
    );
    expect(solo?.asDouble).toBe(0.75);
    expect(cost.unit).toBe('usd');

    const shutdown = await shutdownObservability(1000);
    expect(shutdown.flushed).toBe(true);
    expect(shutdown.signals).toEqual(['metrics']);
    expect(await shutdownObservability(1000)).toMatchObject({ flushed: true, signals: [] });
  });

  it('refuses metrics when the endpoint is unset, naming the configured variable', () => {
    const status = configureMetrics({
      serviceName: 'svc',
      metricsEndpointEnv: 'AID_METRICS_ENDPOINT',
    });
    expect(status.configured).toBe(false);
    expect(status.reason).toBe('endpoint-env-unset');
    expect(status.endpointEnv).toBe('AID_METRICS_ENDPOINT');
  });
});
