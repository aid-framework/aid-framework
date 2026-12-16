/**
 * Observability parity for the TypeScript target.
 *
 * The manifest declares `otel` and `metrics`; the runtime implements the GenAI attribute
 * schema, record-time redaction, the local JSONL sink and the OTLP/HTTP exporter, and
 * the generated app has to wire every one of them. These tests pin the wiring the
 * generator emits: startup helpers for both signals, a SERVER span around each request
 * with W3C propagation and bounded serverless flush, and redaction constants feeding the
 * generated completion requests and agent document.
 */

import type { IR } from '@aid-framework/ir';
import { describe, expect, it } from 'vitest';
import { filesFor, planTsVercel } from '../src/plan.js';
import { checkObservability } from '../src/validate.js';
import { example, exampleSpecText, irForSpecText, streamableExampleIR } from './helpers.js';

const COLLECTOR_ENV = 'AID_COLLECTOR_ENDPOINT';

function emitted(ir: IR, suffix: string): string | undefined {
  return filesFor(ir).find((file) => file.path.endsWith(suffix))?.content;
}

/** The example with an observability block at the version the section arrived in. */
function exportedSpecText(
  options: {
    readonly version?: string;
    readonly exportKind?: 'otlp' | 'none';
    readonly lines?: readonly string[];
  } = {},
): string {
  const version = options.version ?? '0.27';
  const exportKind = options.exportKind ?? 'otlp';
  const lines = [
    'observability:',
    '  trace: true',
    `  export: ${exportKind}`,
    `  endpointEnv: ${COLLECTOR_ENV}`,
    ...(options.lines ?? []),
    '',
    'project:',
  ].join('\n');
  return exampleSpecText()
    .replace('specVersion: "0.2"', `specVersion: "${version}"`)
    .replace('project:', lines);
}

describe('observability declarations are planned, not refused', () => {
  it('accepts `export: otlp` with its endpoint variable', () => {
    const ir = irForSpecText(exportedSpecText());
    expect(checkObservability(ir)).toEqual([]);
    expect(() => planTsVercel(ir)).not.toThrow();
  });

  it('accepts `observability.redact`, because the runtime binds redaction at record time', () => {
    const ir = irForSpecText(exportedSpecText({ lines: ['  redact: [subject]'] }));
    expect(checkObservability(ir)).toEqual([]);
    expect(() => planTsVercel(ir)).not.toThrow();
  });

  it('refuses `observability.redact` for an agent document with no tool to bind', () => {
    const ir = irForSpecText(exportedSpecText({ lines: ['  redact: [subject]'] }));
    const problems = checkObservability({ ...ir, tools: [] });

    expect(problems).toHaveLength(1);
    expect(problems[0]?.code).toBe('unsupported-redact');
    expect(problems[0]?.message).toContain('none of its agents declares a tool');
  });

  it('accepts `export: none` and a document that declares no export at all', () => {
    expect(checkObservability(irForSpecText(exportedSpecText({ exportKind: 'none' })))).toEqual([]);
    expect(checkObservability(irForSpecText(exampleSpecText()))).toEqual([]);
  });

  it('keeps `otel` and declares `metrics` alongside it, because the wiring emits both', () => {
    expect(example().ir).toBeDefined();
    expect(
      filesFor(example().ir).some((file) => file.path === 'app/generated/observability.ts'),
    ).toBe(true);
    const helper = emitted(example().ir, '/generated/observability.ts') ?? '';
    expect(helper).toContain('metricsExportStatus');
    expect(helper).toContain('configureMetrics');
    expect(helper).toContain('configureExport');
  });
});

describe('the generated observability module', () => {
  it('passes the declared endpoint, headers, signals and metrics destination to the runtime', () => {
    const ir = irForSpecText(
      exportedSpecText({
        version: '0.41',
        lines: [
          '  headersEnv: COLLECTOR_HEADERS',
          '  signals: [traces, metrics]',
          '  metricsEndpointEnv: METRICS_ENDPOINT',
          '  metricsHeadersEnv: METRICS_HEADERS',
          '  redact: [subject]',
        ],
      }),
    );
    const helper = emitted(ir, '/generated/observability.ts') ?? '';

    expect(helper).toContain("declared: 'otlp'");
    expect(helper).toContain(`endpointEnv: '${COLLECTOR_ENV}'`);
    expect(helper).toContain("headersEnv: 'COLLECTOR_HEADERS'");
    expect(helper).toContain("metricsEndpointEnv: 'METRICS_ENDPOINT'");
    expect(helper).toContain("metricsHeadersEnv: 'METRICS_HEADERS'");
    expect(helper).toContain("signals: ['traces', 'metrics']");
    expect(helper).toContain('export function startObservability(serviceName: string)');
    expect(helper).toContain('export function startRouteObservability(): void');
    expect(helper).toContain(
      'export async function flushTelemetry(timeoutMs = 5000): Promise<void>',
    );
    expect(helper).toContain('export { flushObservability, shutdownObservability };');
  });

  it('records the resolved observability settings in generatedCapabilities()', () => {
    const ir = irForSpecText(
      exportedSpecText({
        version: '0.41',
        lines: ['  redact: [subject]', '  signals: [traces]'],
      }),
    );
    const helper = emitted(ir, '/generated/observability.ts') ?? '';

    expect(helper).toContain("export: 'otlp'");
    expect(helper).toContain(`endpointEnv: '${COLLECTOR_ENV}'`);
    expect(helper).toContain("signals: ['traces']");
    expect(helper).toContain("redact: ['subject']");
    expect(helper).toContain('trace: true');
    expect(helper).toContain("'metrics'");
    expect(helper).toContain("'streaming'");
  });

  it('emits a REDACT table and binds it into generated completion requests', () => {
    const ir = irForSpecText(exportedSpecText({ lines: ['  redact: [subject]'] }));
    const pipeline = emitted(ir, '/generated/pipelines/answer_ticket.ts') ?? '';

    expect(pipeline).toContain("const REDACT: readonly string[] = ['subject'];");
    expect(pipeline).toContain('redactions: rendered.redactions(REDACT)');
  });

  it('passes observability.redact into the generated agent document', () => {
    const ir = irForSpecText(exportedSpecText({ lines: ['  redact: [subject]'] }));
    const agents = emitted(ir, '/generated/agents.ts') ?? '';

    expect(agents).toContain("observability: { redact: ['subject'] }");
  });
});

describe('the generated route lifecycle', () => {
  it('opens a SERVER span with W3C context and flushes telemetry before responding', () => {
    const ir = irForSpecText(exportedSpecText());
    const route = emitted(ir, '/generated/routes/answer_ticket.ts') ?? '';

    expect(route).toContain('export interface RouteHeaders');
    expect(route).toContain('readonly headers?: RouteHeaders;');
    expect(route).toContain('startRouteObservability();');
    expect(route).toContain('serverSpan(ROUTE.method, ROUTE.path, {');
    expect(route).toContain("traceparent: request.headers?.get('traceparent') ?? undefined,");
    expect(route).toContain("tracestate: request.headers?.get('tracestate') ?? undefined,");
    expect(route).toContain('withActiveSpanContext(handle, async () => {');
    expect(route).toContain("recordAidAttribute(handle.span, 'httpStatus', response.status);");
    expect(route).toContain('handle.end();');
    expect(route).toContain('await flushTelemetry();');
  });

  it('keeps the server span alive over a stream, parenting model spans and flushing on close', () => {
    const ir = streamableExampleIR();
    const route = emitted(ir, '/generated/routes/answer_ticket.ts') ?? '';

    expect(route).toContain('let streamingResponse = false;');
    expect(route).toContain('withSpanAsyncIterable(');
    expect(route).toContain('toEventStream(');
    expect(route).toContain('flushTelemetry,');
    expect(route).toContain('if (!streamingResponse) {');
  });

  it('does not emit a server-only tracepath for routes that cannot stream', () => {
    const ir = irForSpecText(exportedSpecText());
    const route = emitted(ir, '/generated/routes/answer_ticket.ts') ?? '';

    expect(route).not.toContain('withSpanAsyncIterable');
    expect(route).not.toContain('toEventStream');
  });
});
