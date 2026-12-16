/**
 * Publishing the four series an `observability.alerts` entry can watch.
 *
 * `agent.cost`, `agent.tokens`, `eval.cost` and `eval.latency.p95` are recorded where
 * the values are already computed: the agent loop knows what a run cost when it
 * assembles the result, and the eval harness knows how long a case took when it scores
 * it. Recording is a no-op until {@link import('./telemetry.js').configureMetrics}
 * installs a meter provider.
 *
 * Instruments are created from the OpenTelemetry API's current meter provider. Since
 * the API returns a no-op provider when none is installed (and does not forward
 * instruments created earlier), the instrument set is rebuilt whenever the global
 * provider identity changes, so a run recorded after configuration reaches the
 * configured exporter.
 */

import {
  type Counter,
  type Histogram,
  type MeterProvider,
  metrics as otelMetrics,
} from '@opentelemetry/api';

export const METRIC_NAMES = [
  'agent.cost',
  'agent.tokens',
  'eval.cost',
  'eval.latency.p95',
] as const;

/** The label that separates one agent's series from another's. */
export const AGENT_LABEL = 'aid.agent.id';

/** The eval counterpart of {@link AGENT_LABEL}; the declared eval id. */
export const EVAL_LABEL = 'aid.eval.id';

const METER_NAME = 'aid_runtime';

interface Instruments {
  readonly agentCost: Counter;
  readonly agentTokens: Counter;
  readonly evalCost: Counter;
  readonly evalLatency: Histogram;
}

let instruments: Instruments | undefined;
let instrumentProvider: MeterProvider | undefined;

function recorders(): Instruments {
  const provider = otelMetrics.getMeterProvider();
  if (instruments === undefined || instrumentProvider !== provider) {
    const meter = provider.getMeter(METER_NAME);
    instruments = {
      agentCost: meter.createCounter('agent.cost', {
        unit: 'usd',
        description: 'Model spend of one agent run, in US dollars.',
      }),
      agentTokens: meter.createCounter('agent.tokens', {
        unit: 'tokens',
        description: 'Total tokens one agent run consumed, input and output.',
      }),
      evalCost: meter.createCounter('eval.cost', {
        unit: 'usd',
        description: 'Model spend of one eval case, in US dollars.',
      }),
      evalLatency: meter.createHistogram('eval.latency.p95', {
        unit: 'ms',
        description: 'Wall-clock duration of one eval case, in milliseconds.',
      }),
    };
    instrumentProvider = provider;
  }
  return instruments;
}

/** Publish one completed agent run's spend and token count. */
export function recordAgentRun(init: {
  readonly agentId: string;
  readonly costUsd: number;
  readonly tokens: number;
}): void {
  const { agentId, costUsd, tokens } = init;
  const labels = { [AGENT_LABEL]: agentId };
  const current = recorders();
  current.agentCost.add(costUsd, labels);
  current.agentTokens.add(tokens, labels);
}

/** Publish one eval case's spend and duration. */
export function recordEvalCase(init: {
  readonly evalId: string;
  readonly costUsd: number;
  readonly latencyMs: number;
}): void {
  const { evalId, costUsd, latencyMs } = init;
  const labels = { [EVAL_LABEL]: evalId };
  const current = recorders();
  current.evalCost.add(costUsd, labels);
  current.evalLatency.record(latencyMs, labels);
}
