/**
 * The four alert series are published where the numbers are computed: each agent run
 * (including a failed run that already spent tokens) and each eval case.
 */

import { metrics as otelMetrics, trace } from '@opentelemetry/api';
import { afterEach, describe, expect, it } from 'vitest';
import {
  configureMetrics,
  DEFAULT_ENDPOINT_ENV,
  ExactMatch,
  evaluateOnce,
  flushObservability,
  GuardrailBlockedError,
  Principal,
  ScriptedTurn,
  shutdownObservability,
} from '../src/index.js';
import { build, CHEAP_COST, guardrailDef, modelDef, solo } from './agent-support.js';
import { capitalsDataset } from './support.js';

const ADMIN = new Principal({ roles: ['admin'] });
const bodies: Record<string, unknown>[] = [];

function makeFetch(): typeof fetch {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    const raw = typeof init?.body === 'string' ? init.body : '{}';
    bodies.push(JSON.parse(raw) as Record<string, unknown>);
    return new Response(null, { status: 200 });
  }) as typeof fetch;
}

function metricsOf(body: Record<string, unknown>): Record<string, unknown>[] {
  const resources = body.resourceMetrics as {
    scopeMetrics: { metrics: Record<string, unknown>[] }[];
  }[];
  return resources.flatMap((resource) => resource.scopeMetrics.flatMap((scope) => scope.metrics));
}

interface DataPoint {
  attributes: { key: string; value: { stringValue?: string } }[];
  asDouble?: number;
  count?: string;
  sum?: number;
  bucketCounts?: string[];
}

function pointsOf(metric: Record<string, unknown>, kind: 'sum' | 'histogram'): DataPoint[] {
  return (metric[kind] as { dataPoints: DataPoint[] }).dataPoints;
}

function labelOf(point: DataPoint, key: string): string | undefined {
  return point.attributes.find((entry) => entry.key === key)?.value.stringValue;
}

afterEach(async () => {
  await shutdownObservability(100);
  trace.disable();
  otelMetrics.disable();
  delete process.env[DEFAULT_ENDPOINT_ENV];
  bodies.splice(0);
});

function startMetrics(): void {
  process.env[DEFAULT_ENDPOINT_ENV] = 'http://collector.example:4318';
  const status = configureMetrics({
    serviceName: 'support-copilot',
    intervalMs: 0,
    fetchImpl: makeFetch(),
  });
  expect(status.reason).toBe('configured');
}

describe('agent metrics', () => {
  it('publishes agent.cost and agent.tokens labelled by the agent id', async () => {
    startMetrics();
    const harness = build(solo({ models: [modelDef('cheap', { cost: CHEAP_COST })] }), {
      script: [ScriptedTurn.answer('hello there')],
    });

    const result = await harness.runtime.run('solo', 'hi', { principal: ADMIN });
    expect(result.status).toBe('completed');
    expect(harness.ledger.costUsd).toBeGreaterThan(0);

    expect((await flushObservability(1000)).flushed).toBe(true);
    expect(bodies).toHaveLength(1);
    const metrics = metricsOf(bodies[0] ?? {});
    const cost = metrics.find((metric) => metric.name === 'agent.cost');
    const tokens = metrics.find((metric) => metric.name === 'agent.tokens');
    expect(cost?.unit).toBe('usd');
    expect(tokens?.unit).toBe('tokens');
    const costPoint = pointsOf(cost ?? {}, 'sum').find(
      (point) => labelOf(point, 'aid.agent.id') === 'solo',
    );
    expect(costPoint?.asDouble).toBeCloseTo(harness.ledger.costUsd, 12);
    const tokenPoint = pointsOf(tokens ?? {}, 'sum').find(
      (point) => labelOf(point, 'aid.agent.id') === 'solo',
    );
    const totalTokens = result.steps.reduce((total, step) => total + step.totalTokens, 0);
    expect(tokenPoint?.asDouble).toBe(totalTokens);
  });

  it('still publishes the spend of a run that failed after spending', async () => {
    startMetrics();
    const harness = build(
      solo({
        models: [modelDef('cheap', { cost: CHEAP_COST })],
        guardrailSpecs: [
          guardrailDef('toxic', { stages: ['output'], policies: ['toxicity'], action: 'block' }),
        ],
      }),
      { script: [ScriptedTurn.answer('you should die')] },
    );

    await expect(harness.runtime.run('solo', 'hi', { principal: ADMIN })).rejects.toBeInstanceOf(
      GuardrailBlockedError,
    );
    expect(harness.ledger.costUsd).toBeGreaterThan(0);

    await flushObservability(1000);
    const cost = metricsOf(bodies[0] ?? {}).find((metric) => metric.name === 'agent.cost');
    const point = pointsOf(cost ?? {}, 'sum').find(
      (entry) => labelOf(entry, 'aid.agent.id') === 'solo',
    );
    expect(point?.asDouble).toBeCloseTo(harness.ledger.costUsd, 12);
  });
});

describe('eval metrics', () => {
  it('publishes eval.cost and eval.latency.p95 histograms labelled by eval id', async () => {
    startMetrics();
    const runner = async (entry: { id: string }): Promise<string> => {
      const answers: Record<string, string> = {
        'capital-fr': 'Paris',
        'capital-jp': 'Tokyo',
        'capital-pe': 'Lima',
        'capital-ke': 'Nairobi',
      };
      return answers[entry.id] ?? 'unknown';
    };

    await evaluateOnce(capitalsDataset(), runner, [new ExactMatch()], { evalId: 'nightly' });

    expect((await flushObservability(1000)).flushed).toBe(true);
    const metrics = metricsOf(bodies[0] ?? {});
    const cost = metrics.find((metric) => metric.name === 'eval.cost');
    const latency = metrics.find((metric) => metric.name === 'eval.latency.p95');
    expect(cost?.unit).toBe('usd');
    expect(latency?.unit).toBe('ms');
    const costPoint = pointsOf(cost ?? {}, 'sum').find(
      (point) => labelOf(point, 'aid.eval.id') === 'nightly',
    );
    expect(costPoint?.asDouble).toBe(0);

    const histogram = latency?.histogram as {
      aggregationTemporality: number;
      dataPoints: DataPoint[];
    };
    expect(histogram.aggregationTemporality).toBe(2);
    const point = histogram.dataPoints.find((entry) => labelOf(entry, 'aid.eval.id') === 'nightly');
    expect(point?.count).toBe('4');
    expect(point?.sum).toBeGreaterThanOrEqual(0);
    expect(point?.bucketCounts).toHaveLength(16);
    expect(point?.bucketCounts?.reduce((total, count) => total + Number(count), 0)).toBe(4);
    // The explicit bounds are the same fixed millisecond buckets Python exports.
    const bounds = (latency as { histogram: { dataPoints: { explicitBounds?: number[] }[] } })
      .histogram.dataPoints[0]?.explicitBounds;
    expect(bounds).toEqual([
      0, 5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500, 10000,
    ]);
  });
});
