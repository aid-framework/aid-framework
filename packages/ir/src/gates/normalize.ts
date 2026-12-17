/**
 * Gate 2 — normalization.
 *
 * `normalize` is a total, pure, idempotent function that materializes every default
 * into the IR, resolved from the top-level `observability` downwards. Its existence
 * is what lets generated code never supply a default of its own: the gate re-runs it
 * and reports anything the builder left implicit, so "the IR is normalized" is a
 * checked property rather than a hope.
 */

import { DEFAULT_EVAL_MAX_REGRESSION, DEFAULT_EVAL_SAMPLES, sensitiveNames } from '../build.js';
import { catalogModel } from '../catalog/index.js';
import { IR_DIAGNOSTIC_CODES, type IrDiagnostic } from '../diagnostics.js';
import { canonicalJson } from '../serialize.js';
import {
  DEFAULT_ARCHIVE_SAMPLE_RATE,
  DEFAULT_CONTENT_MAX_CHARS,
  DEFAULT_MAX_CONTEXT_TOKENS,
  DEFAULT_OBSERVABILITY,
  DEFAULT_RUNTIME,
  type EvalShape,
  INDEX_METRICS,
  type IR,
  isIndexMetric,
  isManagedRetriever,
  type ModelShape,
  modelIdentity,
  type ObservabilityShape,
  type PipelineShape,
  pipelineIdentity,
  promptIdentity,
  type RetrieverShape,
  SERVED_PROVIDERS,
  type StepShape,
  type ToolShape,
  toolIdentity,
} from '../shapes.js';
import { type GateOptions, type GateResult, reporter, type SuppressedCheck } from './contract.js';

const SUPPRESSED: SuppressedCheck[] = [];

type Reporter = ReturnType<typeof reporter>;

/**
 * Materializes every default the builder may have left implicit. Applying it twice is
 * a no-op: each rule only ever fills an absent value, and no rule depends on the order
 * another ran in, so normalization is idempotent and order-independent.
 */
export function normalize(ir: IR): IR {
  const normalized = structuredClone(ir) as IR;
  const observability = normalizeObservability(
    normalized.observability,
    sensitiveNames(normalized),
  );

  normalized.observability = observability;
  normalized.runtime = { ...DEFAULT_RUNTIME, ...normalized.runtime };
  normalized.models = normalized.models.map(normalizeModel);
  normalized.prompts = normalized.prompts.map((prompt) => ({
    ...prompt,
    identity: promptIdentity(prompt.id, prompt.version),
    params: prompt.params ?? {},
    examples: prompt.examples ?? [],
    guardrails: prompt.guardrails ?? [],
    evals: prompt.evals ?? [],
    traits: prompt.traits ?? [],
  }));
  normalized.tools = normalized.tools.map(normalizeTool);
  normalized.pipelines = normalized.pipelines.map((pipeline) =>
    normalizePipeline(pipeline, observability),
  );
  normalized.evals = normalized.evals.map(normalizeEval);

  return normalized;
}

function normalizeObservability(
  raw: ObservabilityShape | undefined,
  inherited: readonly string[],
): ObservabilityShape {
  const feedback = raw?.feedback;
  const archive = raw?.archive;
  const contentMaxChars =
    raw?.contentMaxChars ?? (raw?.content === 'redacted' ? DEFAULT_CONTENT_MAX_CHARS : undefined);
  return {
    trace: raw?.trace ?? DEFAULT_OBSERVABILITY.trace,
    redact: [...(raw?.redact ?? inherited)],
    // Absence is meaningful for these two: before 0.27 no document could state them, and
    // defaulting either would invent a promise the author never made.
    ...(raw?.export === undefined ? {} : { export: raw.export }),
    ...(raw?.endpointEnv === undefined ? {} : { endpointEnv: raw.endpointEnv }),
    ...(raw?.headersEnv === undefined ? {} : { headersEnv: raw.headersEnv }),
    ...(raw?.signals === undefined ? {} : { signals: [...raw.signals] }),
    ...(raw?.metricsEndpointEnv === undefined
      ? {}
      : { metricsEndpointEnv: raw.metricsEndpointEnv }),
    ...(raw?.metricsHeadersEnv === undefined ? {} : { metricsHeadersEnv: raw.metricsHeadersEnv }),
    ...(raw?.content === undefined ? {} : { content: raw.content }),
    ...(contentMaxChars === undefined ? {} : { contentMaxChars }),
    ...(archive === undefined
      ? {}
      : {
          archive: {
            kind: archive.kind,
            uriEnv: archive.uriEnv,
            sampleRate: archive.sampleRate ?? DEFAULT_ARCHIVE_SAMPLE_RATE,
            ...(archive.managed === undefined ? {} : { managed: archive.managed }),
            ...(archive.retentionDays === undefined
              ? {}
              : { retentionDays: archive.retentionDays }),
          },
        }),
    // A feedback intake carries no default this layer can materialize: whether a store
    // persists and how long it is kept are the declaration itself, so the block is carried
    // through as written rather than filled in.
    ...(feedback === undefined
      ? {}
      : {
          feedback: {
            signals: feedback.signals.map((signal) => ({ ...signal })),
            redact: [...feedback.redact],
            ...(feedback.retentionDays === undefined
              ? {}
              : { retentionDays: feedback.retentionDays }),
            ...(feedback.persistent === undefined ? {} : { persistent: feedback.persistent }),
          },
        }),
    // An alert carries no default either: every field but `source` is required by the
    // schema, so the block is carried through as written. Without this line the block
    // would be dropped here and the normalize gate would refuse every document that
    // declares one, which is how an unnormalized key hides a working generator.
    ...(raw?.alerts === undefined
      ? {}
      : {
          alerts: raw.alerts.map((alert) => ({
            id: alert.id,
            metric: alert.metric,
            window: alert.window,
            aggregate: alert.aggregate,
            threshold: alert.threshold,
            ...(alert.source === undefined ? {} : { source: alert.source }),
          })),
        }),
  };
}

function normalizeModel(model: ModelShape): ModelShape {
  return {
    ...model,
    identity: modelIdentity(model.id),
    capabilities: [...model.capabilities],
    params: model.params ?? {},
    limits: {
      ...model.limits,
      contextTokens: model.limits?.contextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS,
    },
    fallbacks: [...(model.fallbacks ?? [])],
    traits: model.traits ?? [],
  };
}

function normalizeTool(tool: ToolShape): ToolShape {
  return {
    ...tool,
    identity: toolIdentity(tool.id),
    requiresConfirmation: tool.requiresConfirmation || tool.sideEffects === 'destructive',
    traits: tool.traits ?? [],
  };
}

function normalizePipeline(pipeline: PipelineShape, inherited: ObservabilityShape): PipelineShape {
  return {
    ...pipeline,
    identity: pipelineIdentity(pipeline.id),
    steps: pipeline.steps.map(normalizeStep),
    errorPolicy: {
      retries: pipeline.errorPolicy?.retries ?? 0,
      fallback: pipeline.errorPolicy?.fallback,
      deadLetter: pipeline.errorPolicy?.deadLetter,
    },
    observability: normalizeObservability(pipeline.observability, inherited.redact),
  };
}

function normalizeStep(step: StepShape): StepShape {
  // The kinds that carry no `input` map: `rerank`, `guard` and `agent` are leaves with a
  // scalar operand each, so materializing an empty `input` on them would emit a field the
  // IR schema forbids.
  if (
    step.kind === 'emit' ||
    step.kind === 'retrieve' ||
    step.kind === 'reduce' ||
    step.kind === 'rerank' ||
    step.kind === 'guard' ||
    step.kind === 'agent'
  ) {
    return step;
  }
  if (step.kind === 'branch') {
    return {
      ...step,
      // biome-ignore lint/suspicious/noThenProperty: the branch shape names its taken arm `then`.
      then: step.then.map(normalizeStep),
      ...(step.else === undefined ? {} : { else: step.else.map(normalizeStep) }),
    };
  }
  if (step.kind === 'parallel') {
    return { ...step, branches: step.branches.map((arm) => arm.map(normalizeStep)) };
  }
  if (step.kind === 'map') return { ...step, step: normalizeStep(step.step) };
  if (step.kind === 'route') {
    const on: Record<string, StepShape[]> = {};
    for (const [label, arm] of Object.entries(step.on)) on[label] = arm.map(normalizeStep);
    return {
      ...step,
      on,
      ...(step.default === undefined ? {} : { default: step.default.map(normalizeStep) }),
    };
  }
  return { ...step, input: step.input ?? {} };
}

function normalizeEval(evalShape: EvalShape): EvalShape {
  return {
    ...evalShape,
    dataset: { ...evalShape.dataset },
    metrics: [...evalShape.metrics],
    gate: {
      ci: evalShape.gate.ci,
      maxRegression: evalShape.gate.maxRegression ?? DEFAULT_EVAL_MAX_REGRESSION,
      samples: evalShape.gate.samples ?? DEFAULT_EVAL_SAMPLES,
      ...(evalShape.gate.minMean === undefined ? {} : { minMean: evalShape.gate.minMean }),
      // The promotion policy is carried through as written: `allowedQualityDrop` and the
      // baseline are required by the schema, and the optional halves stay absent when the
      // document did not state them.
      ...(evalShape.gate.promotion === undefined
        ? {}
        : {
            promotion: {
              allowedQualityDrop: evalShape.gate.promotion.allowedQualityDrop,
              baseline: { ...evalShape.gate.promotion.baseline },
              ...(evalShape.gate.promotion.allowedCostIncrease === undefined
                ? {}
                : { allowedCostIncrease: evalShape.gate.promotion.allowedCostIncrease }),
              ...(evalShape.gate.promotion.approval === undefined
                ? {}
                : {
                    approval: {
                      by: [...evalShape.gate.promotion.approval.by],
                      record: evalShape.gate.promotion.approval.record,
                    },
                  }),
            },
          }),
    },
    traits: evalShape.traits ?? [],
  };
}

/**
 * The dot-paths at which two IR values disagree, so the gate can say *which* default
 * is missing rather than only that the IR differs from its normalization. Keys present
 * on one side only are reported, which is how an unmaterialized default is caught.
 */
export function diffPaths(
  before: unknown,
  after: unknown,
  path: (string | number)[] = [],
): string[] {
  if (before === after) return [];
  if (Array.isArray(before) && Array.isArray(after)) {
    const length = Math.max(before.length, after.length);
    const found: string[] = [];
    for (let index = 0; index < length; index += 1) {
      found.push(...diffPaths(before[index], after[index], [...path, index]));
    }
    return found;
  }
  if (isRecord(before) && isRecord(after)) {
    const found: string[] = [];
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      found.push(...diffPaths(before[key], after[key], [...path, key]));
    }
    return found;
  }
  return path.length === 0 ? [] : [path.join('.')];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeGate(ir: IR, options: GateOptions): GateResult {
  const diagnostics: IrDiagnostic[] = [];
  const report = reporter(options);

  const normalized = normalize(ir);
  const missing = diffPaths(ir, normalized);
  if (missing.length > 0) {
    diagnostics.push(
      report.error({
        code: IR_DIAGNOSTIC_CODES.normalizationIncomplete,
        message: `the normalize gate rejected this IR: ${missing.length} value(s) were left implicit for the generator to invent, at ${missing.join(', ')}`,
        path: [],
        hint: 'every default is materialized during the build, so a generator never supplies one',
      }),
    );
  }

  for (const model of normalized.models) {
    checkModel(model, diagnostics, report);
  }

  for (const retriever of normalized.retrievers) {
    checkRetriever(retriever, normalized, diagnostics, report);
  }

  return { diagnostics, suppressed: SUPPRESSED };
}

function checkModel(model: ModelShape, diagnostics: IrDiagnostic[], report: Reporter): void {
  if (!(SERVED_PROVIDERS as readonly string[]).includes(model.provider)) {
    diagnostics.push(
      report.error({
        code: IR_DIAGNOSTIC_CODES.providerUnsupported,
        message: `the normalize gate rejected this model: provider "${model.provider}" is not one the shipped adapters serve (${SERVED_PROVIDERS.join(', ')})`,
        path: ['models', model.id, 'provider'],
      }),
    );
  }

  const limit =
    model.limits?.maxOutputTokens ?? catalogModel(model.modelId)?.limits?.maxOutputTokens;
  const requested = model.params?.maxTokens;
  if (limit === undefined || requested === undefined || requested <= limit) return;
  diagnostics.push(
    report.error({
      code: IR_DIAGNOSTIC_CODES.paramExceedsLimit,
      message: `the normalize gate rejected these params: model "${model.id}" requests maxTokens ${requested}, above the catalog limit of ${limit}`,
      path: ['models', model.id, 'params', 'maxTokens'],
      hint: 'lower the request, or pin a model whose limits allow it',
    }),
  );
}

/**
 * A retriever's declarations have to agree with the model that embeds for it, and with
 * the metric vocabulary. Neither is a value a generator could resolve on its own: a
 * store whose width differs from the embedder's holds vectors a runtime cannot index,
 * and a metric outside the vocabulary names a distance no adapter computes.
 *
 * The dimension rule compares only when the embedding model's width is *known* -- which
 * it is when the model appears in the offline catalog. With one side undeclared there is
 * nothing to be inconsistent with, so the store's own declaration stands as the only
 * claim in the IR.
 */
function checkRetriever(
  retriever: RetrieverShape,
  ir: IR,
  diagnostics: IrDiagnostic[],
  report: Reporter,
): void {
  // A managed retriever has no local metric, embedder or store to reconcile: the engine
  // owns all three, and `gates/knowledge-base.ts` checks the parts this IR can see.
  if (isManagedRetriever(retriever)) return;

  if (!isIndexMetric(retriever.index.metric)) {
    diagnostics.push(
      report.error({
        code: IR_DIAGNOSTIC_CODES.indexMetricUnknown,
        message: `the normalize gate rejected this index: metric "${retriever.index.metric}" is not one of ${INDEX_METRICS.join(', ')}`,
        path: ['retrievers', retriever.id, 'index', 'metric'],
        hint: 'declare a metric from the vocabulary, or extend it deliberately',
      }),
    );
  }

  const embedding = ir.embeddings.find((entry) => entry.id === retriever.embedModel);
  const store = ir.stores.find((entry) => entry.id === retriever.store);
  if (embedding?.dimensions === undefined || store?.dimensions === undefined) return;
  if (embedding.dimensions === store.dimensions) return;
  diagnostics.push(
    report.error({
      code: IR_DIAGNOSTIC_CODES.dimensionMismatch,
      message: `the normalize gate rejected this store: "${store.id}" declares ${store.dimensions} dimensions, but embedding model "${embedding.id}" produces ${embedding.dimensions}`,
      path: ['stores', store.id, 'dimensions'],
      hint: "declare the store at the embedding model's width, or embed with a model that matches it",
    }),
  );
}

export function isNormalized(ir: IR): boolean {
  return canonicalJson(ir) === canonicalJson(normalize(ir));
}
