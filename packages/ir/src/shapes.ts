/**
 * IR v0.1 shapes (`docs/design.md` §7.2).
 *
 * Every top-level collection in §7.2 is present in the IR, always — never omitted and
 * never `undefined`, even when the spec leaves it out. That stability is what let each
 * phase fill a collection without a breaking reshape, and it is why an empty array means
 * "the spec declared none" rather than "not implemented". Every spec section now
 * populates: `types`, `models`, `prompts`, `tools`, `pipelines`, and `evals` from the
 * start, the retrieval surface adds `stores`, `retrievers`, and `memory`, and the agent
 * surface adds `agents`, `guardrails`, and `deployments`. `embeddings` is the exception:
 * it has no spec section at all, derived instead from the models that declare the
 * `embeddings` capability. `observability` and `runtime` are objects carrying defaults,
 * not arrays.
 */

import type { ImageRegistry } from '@aid-framework/spec';
import type { ModelCapability, RequiredCapability } from './capabilities.js';
import type { PolicyExpr } from './policy/index.js';
import type { PredicateNode } from './predicate/index.js';

/**
 * IR format version. Semver, independent of the spec's `specVersion`.
 *
 * A minor bump is a shape the IR gained, not a shape it lost: `0.2.0` adds the top-level
 * `profile` and the placement keys on a deployment (`cloud`, `region`, `audit`); `0.3.0`
 * adds the top-level `state` store, the `identity`/`network`/`approvals` controls on a
 * deployment, `agents[].state` and a tool step's `requiresApproval`; `0.4.0` adds
 * `observability.export` and `observability.endpointEnv`, and admits `agent` as an eval
 * target kind. `0.7.0` adds the OTLP transport fields on `observability`: `headersEnv`,
 * `signals`, `metricsEndpointEnv` and `metricsHeadersEnv`. Every field is additive, so a
 * consumer written against `0.1.0` reads a `0.7.0` document without change -- it simply
 * does not see the new keys.
 */
export const IR_VERSION = '0.7.0';

export const PRIMITIVE_TYPES = ['string', 'number', 'integer', 'boolean'] as const;

export type PrimitiveType = (typeof PRIMITIVE_TYPES)[number];

/**
 * A resolved type reference: `named` carries the declared type id and whether it
 * resolved, so a generator never re-resolves the spec.
 */
export type TypeRef =
  | { kind: 'primitive'; name: PrimitiveType; list: boolean }
  | { kind: 'named'; name: string; list: boolean; resolved: boolean };

export interface TypeField {
  name: string;
  type: TypeRef;
  required: boolean;
  description?: string;
  enum?: (string | number | boolean)[];
  minimum?: number;
  maximum?: number;
  /** Marks the field as sensitive; trace redaction must cover it. */
  sensitive?: boolean;
}

export interface TypeShape {
  id: string;
  kind: 'struct';
  description?: string;
  fields: TypeField[];
}

/**
 * The derived identity of an IR node (§5.2). Identities come from the declared
 * id — and the prompt version — never from content or ordering, so an unrelated
 * edit cannot churn an identity and therefore cannot churn a diff.
 */
export function modelIdentity(id: string): string {
  return `model:${id}`;
}

export function promptIdentity(id: string, version: number): string {
  return `prompt:${id}@${version}`;
}

export function toolIdentity(id: string): string {
  return `tool:${id}`;
}

export function pipelineIdentity(id: string): string {
  return `pipeline:${id}`;
}

/** Free-form, generator-specific annotation. Spec v0.1 declares `citations` only. */
export interface Trait {
  name: string;
  value?: unknown;
}

/**
 * Traits a retriever can declare in spec v0.1. A generator may emit behavior only
 * for a trait it recognizes, so an unrecognized one is dropped rather than kept
 * and silently ignored.
 */
export const RETRIEVAL_TRAITS = ['citations'] as const;

/** §7.2's provider union plus the two Phase 0 spec spellings. */
export const PROVIDERS = [
  'openai',
  'openai-compatible',
  'anthropic',
  'azure',
  'bedrock',
  'google',
  'gemini',
  'ollama',
  'vllm',
  'fake',
  'custom',
] as const;

export type Provider = (typeof PROVIDERS)[number];

export function isProvider(value: string): value is Provider {
  return (PROVIDERS as readonly string[]).includes(value);
}

export interface ModelParams {
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  seed?: number;
  stop?: string[];
}

export interface ModelLimits {
  /** Context window. The spec spells this `limits.maxInputTokens`. */
  contextTokens: number;
  maxOutputTokens?: number;
  rpm?: number;
  tpm?: number;
}

/** Per-million-token prices. Resolved from `src/catalog/models.json`. */
export interface CostProfile {
  inputPerMTok: number;
  outputPerMTok: number;
}

/**
 * The opt-in semantic cache: an explicit threshold and TTL, so no spec can enable
 * semantic caching and inherit a silent default for either.
 */
export interface SemanticCacheShape {
  /** Minimum cosine similarity (0..1) a new prompt must reach against a cached one. */
  threshold: number;
  /** How long (seconds) a cached response may be reused before it is invalidated. */
  ttlSeconds: number;
}

export interface ModelShape {
  id: string;
  /** Stable identity `model:<id>`; derived from the id, never from content. */
  identity: string;
  provider: Provider;
  modelId: string;
  capabilities: ModelCapability[];
  params: ModelParams;
  limits: ModelLimits;
  costProfile?: CostProfile;
  /** Catalog key the cost came from, when one resolved. */
  costProfileId?: string;
  fallbacks: string[];
  cache?: { prompt?: boolean; semantic?: SemanticCacheShape };
  baseUrl?: string;
  apiKeyEnv?: string;
  description?: string;
  traits: Trait[];
}

export interface PromptVariable {
  name: string;
  type: TypeRef;
  required: boolean;
  /** Any JSON value; the spec's `variables.<name>.default` is unconstrained. */
  default?: unknown;
  description?: string;
  /** Marks the value as sensitive; trace redaction must cover it. */
  sensitive?: boolean;
}

export interface PromptOutput {
  kind: 'text' | 'json' | 'structured';
  schema?: TypeRef;
}

export interface PromptShape {
  id: string;
  version: number;
  /** Stable identity, `prompt:<id>@<version>`. */
  identity: string;
  model: string;
  template: string;
  variables: PromptVariable[];
  output: PromptOutput;
  params: ModelParams;
  examples: unknown[];
  guardrails: string[];
  evals: string[];
  traits: Trait[];
}

export type SideEffects = 'none' | 'read' | 'write' | 'destructive';

export type Idempotency = 'none' | 'key' | 'natural';

export interface ToolHandler {
  kind: 'generated' | 'business' | 'mcp';
  symbol?: string;
  mcp?: { server: string; tool: string };
}

export interface ToolShape {
  id: string;
  /** Stable identity `tool:<id>`; derived from the id, never from content. */
  identity: string;
  name: string;
  description: string;
  input: TypeRef;
  output: TypeRef;
  sideEffects: SideEffects;
  requiresConfirmation: boolean;
  /** Parsed policy, absent when the spec declared none or it failed to parse. */
  auth?: PolicyExpr;
  timeoutMs: number;
  retries: number;
  idempotency: Idempotency;
  handler: ToolHandler;
  traits: Trait[];
}

export type PipelineTrigger =
  | { kind: 'http'; method: string; path: string }
  | { kind: 'schedule'; schedule: string }
  | { kind: 'event'; event: string }
  | { kind: 'manual' };

export type StepInputValue =
  | { kind: 'literal'; value: string | number | boolean | null }
  | { kind: 'reference'; path: string[] }
  | { kind: 'template'; template: string };

export type StepInput = Record<string, StepInputValue>;

export interface GenerateStep {
  kind: 'generate';
  prompt: string;
  /** Model alias the prompt resolves to, inlined so a runtime need not re-resolve. */
  model: string;
  input: StepInput;
  as: string;
  /**
   * Binding whose retrieved items and citations are inlined into the prompt. The
   * referential gate resolves the name against the bindings in scope.
   */
  context?: string;
}

export interface ToolStep {
  kind: 'tool';
  tool: string;
  input: StepInput;
  as: string;
  /**
   * Whether the run pauses for a human before this step executes (spec 0.26). A pause has
   * to be recorded somewhere the next request can read, so `ir/approval-step-tool` refuses
   * this flag without a durable `state` store and on a tool that has no side effects.
   */
  requiresApproval?: boolean;
}

export interface EmitStep {
  kind: 'emit';
  event: string;
}

/**
 * A retrieval step. `query` stays the declared template text, because the runtime
 * interpolates it per request; the referential gate reads its placeholders to
 * reject a reference to a binding that does not exist yet.
 */
export interface RetrieveStep {
  kind: 'retrieve';
  retriever: string;
  query: string;
  as: string;
}

/**
 * Authorization branching. `when` is evaluated against the caller's Principal and
 * nothing else: the grammar has no operand for a context value, so a branch cannot
 * read what an earlier step produced. Data-driven control flow is `map`/`reduce`.
 */
export interface BranchStep {
  kind: 'branch';
  when: PolicyExpr;
  then: StepShape[];
  /** Absent when the spec declared no alternative; then the branch binds nothing. */
  else: StepShape[];
}

/** Each arm runs concurrently under the deployment's single concurrency cap. */
export interface ParallelStep {
  kind: 'parallel';
  branches: StepShape[][];
}

/** Applies `step` to every item of `over`, concurrently; binds the ordered results. */
export interface MapStep {
  kind: 'map';
  over: string;
  as: string;
  step: StepShape;
}

/**
 * Applies `prompt` to every item of `over`, concurrently, and binds the ordered list of
 * results. Combining them is a following `generate` step, so no merge strategy is
 * invented here.
 */
export interface ReduceStep {
  kind: 'reduce';
  over: string;
  prompt: string;
  /** Model alias the prompt resolves to, inlined so a runtime need not re-resolve. */
  model: string;
  as: string;
}

/**
 * Reorders the retrieved items bound by `over` against `query`.
 *
 * The runtime's `Reranker.rerank(query, items, *, top_n)` takes both a query and the
 * items, so the step names both rather than carrying the design's single `input`: one
 * field could not supply a query *and* say which binding is being reordered.
 */
export interface RerankStep {
  kind: 'rerank';
  /** Binding holding the retrieval result to reorder; the referential gate types it. */
  over: string;
  query: string;
  /** Reranker alias, not a `models[]` id: only the lexical reranker exists today. */
  model: string;
  topN: number;
  as: string;
}

/**
 * Runs one declared guardrail against one payload at one stage.
 *
 * Binds nothing: a `flag` verdict is observability only, and the actions that could
 * change the payload are refused when the pipeline is validated.
 */
export interface GuardStep {
  kind: 'guard';
  guardrail: string;
  stage: 'input' | 'output' | 'retrieval' | 'tool-call';
  /**
   * Stage-discriminated. At `input`/`output` this is template text handed to the
   * guardrail as the payload; at `retrieval` it is a single reference to a retrieval
   * binding, whose chunk passages are what `check_retrieval` inspects.
   */
  text: string;
}

/**
 * Runs a declared agent to completion and binds its answer.
 *
 * The step owns a fresh run of the agent: it opens no thread and resumes nothing, so a
 * target that can pause is refused where the pipeline is validated.
 */
export interface AgentStep {
  kind: 'agent';
  agent: string;
  /** User turn for the run; the agent's own instructions stay with the agent. */
  text: string;
  as: string;
}

/**
 * Runs the arm a `choice` decision's answer names.
 *
 * Unlike `branch`, whose `when` sees only the caller's Principal, `input` is a template
 * over earlier bindings, so a route may depend on what a previous step produced. The
 * decision is asked once per step, and exactly one arm runs.
 */
export interface RouteStep {
  kind: 'route';
  /** Declared decision id; the spec validator guarantees its type is `choice`. */
  decision: string;
  /** Template text the decision classifies. */
  input: string;
  /** Label to the steps that answer it. Covers every label unless `default` exists. */
  on: Readonly<Record<string, StepShape[]>>;
  /** The arm for a label `on` leaves out; absent when `on` covers everything. */
  default?: StepShape[];
  /** Binding for the chosen label, when a later step needs to name the path. */
  as?: string;
}

export type StepShape =
  | GenerateStep
  | RetrieveStep
  | ToolStep
  | EmitStep
  | BranchStep
  | ParallelStep
  | MapStep
  | ReduceStep
  | RerankStep
  | GuardStep
  | AgentStep
  | RouteStep;

/** The composite kinds: the five that nest other steps and so can recurse. */
export const COMPOSITE_STEP_KINDS = ['branch', 'parallel', 'map', 'reduce', 'route'] as const;

/** The step kinds that contain other steps, so every walker has one guard to reach for. */
export type CompositeStep = BranchStep | ParallelStep | MapStep | ReduceStep | RouteStep;

export function isCompositeStep(step: { kind: StepShape['kind'] }): step is CompositeStep {
  return (COMPOSITE_STEP_KINDS as readonly string[]).includes(step.kind);
}

/**
 * Deepest composite nesting a pipeline may declare. The spec layer owns the number and
 * rejects a deeper pipeline before generation; the generator *emits* it into the
 * generated package (`aid_runtime.control` keeps a default for hand-written use), so a
 * drift between build and runtime fails a test instead of diverging silently.
 */
export { MAX_STEP_DEPTH } from '@aid-framework/spec';

export interface ErrorPolicy {
  retries: number;
  fallback?: string;
  deadLetter?: string;
}

export const FEEDBACK_SIGNAL_KINDS = ['thumbs', 'correction', 'escalation'] as const;

export type FeedbackSignalKind = (typeof FEEDBACK_SIGNAL_KINDS)[number];

export function isFeedbackSignalKind(value: string): value is FeedbackSignalKind {
  return (FEEDBACK_SIGNAL_KINDS as readonly string[]).includes(value);
}

/**
 * One signal the app takes back from its users. `correction` is the only kind that
 * carries free text, which is why the PII gate reasons about it specifically: a thumbs
 * vote and an escalation are outcomes, and outcomes carry nothing to redact.
 */
export interface FeedbackSignalShape {
  id: string;
  kind: FeedbackSignalKind;
  description?: string;
}

/**
 * The feedback intake a document declares. `persistent` is the switch that turns a
 * signal into stored personal data, so it is written only when declared: every document
 * before spec 0.28 has no feedback at all, and a transient intake is a different thing
 * from a lasting one.
 */
export interface FeedbackShape {
  signals: FeedbackSignalShape[];
  redact: string[];
  retentionDays?: number;
  persistent?: boolean;
}

/**
 * The reductions an alert may apply. A percentile interprets a latency series; a quantity
 * reduction interprets a cost or token series; the alerts gate refuses the crossing.
 */
export const ALERT_AGGREGATES = ['sum', 'average', 'max', 'p95'] as const;
export type AlertAggregate = (typeof ALERT_AGGREGATES)[number];

/** The evaluation windows every provider module can spell, and no more. */
export const ALERT_WINDOWS = ['5m', '15m', '1h', '6h', '24h'] as const;
export type AlertWindow = (typeof ALERT_WINDOWS)[number];

/**
 * The derived series an alert can watch.
 *
 * This list is the single source of two things that must not drift: the schema's `metric`
 * enum and `DeployAlarm['metric']`. A metric named here but not derived by the plan, or
 * derived by the plan but not named here, is an alarm over a series nothing produces --
 * which reports *no data*, and no data reads as healthy on a dashboard. A test asserts the
 * two lists are equal.
 *
 * Guardrail hit rate and approval latency are deliberately absent. The runtime records
 * both as span *events* (`aid.guardrail`, `aid.hitl`), and no metric derivation reads
 * events, so an alert over either would be expressible and permanently silent.
 */
export const ALERT_METRICS = [
  'agent.cost',
  'agent.tokens',
  'eval.cost',
  'eval.latency.p95',
] as const;
export type AlertMetric = (typeof ALERT_METRICS)[number];

/** Whether a metric is a percentile series rather than a quantity. */
export function isLatencyMetric(metric: AlertMetric): boolean {
  return metric === 'eval.latency.p95';
}

export function isAlertMetric(value: string): value is AlertMetric {
  return (ALERT_METRICS as readonly string[]).includes(value);
}

export function isAlertWindow(value: string): value is AlertWindow {
  return (ALERT_WINDOWS as readonly string[]).includes(value);
}

export function isAlertAggregate(value: string): value is AlertAggregate {
  return (ALERT_AGGREGATES as readonly string[]).includes(value);
}

/**
 * One alarm policy. `threshold` carries no unit of its own, exactly as a recorded eval
 * mean carries none: dollars, tokens and milliseconds all land in the same `number`. The
 * metric decides the unit, and the gate keeps the aggregate consistent with it so the
 * number never means two things at once.
 */
export interface AlertShape {
  id: string;
  metric: AlertMetric;
  window: AlertWindow;
  aggregate: AlertAggregate;
  threshold: number;
  /** The agent or eval whose series this watches. Absent means the whole environment. */
  source?: string;
}

export const OBSERVABILITY_SIGNALS = ['traces', 'metrics'] as const;
export type ObservabilitySignal = (typeof OBSERVABILITY_SIGNALS)[number];

export function isObservabilitySignal(value: string): value is ObservabilitySignal {
  return (OBSERVABILITY_SIGNALS as readonly string[]).includes(value);
}

export const CONTENT_MODES = ['none', 'redacted'] as const;
export type ContentMode = (typeof CONTENT_MODES)[number];

export function isContentMode(value: string): value is ContentMode {
  return (CONTENT_MODES as readonly string[]).includes(value);
}

/** Longest captured prompt/completion fragment when `contentMaxChars` is omitted. */
export const DEFAULT_CONTENT_MAX_CHARS = 4000;

/** Upper bound a span's captured content may declare, so one span cannot inflate a segment. */
export const MAX_CONTENT_MAX_CHARS = 64000;

export const ARCHIVE_KINDS = ['filesystem', 's3', 'gcs', 'azure-blob'] as const;
export type ArchiveKind = (typeof ARCHIVE_KINDS)[number];

export function isArchiveKind(value: string): value is ArchiveKind {
  return (ARCHIVE_KINDS as readonly string[]).includes(value);
}

/** Fraction of traces archived when `archive.sampleRate` is omitted. */
export const DEFAULT_ARCHIVE_SAMPLE_RATE = 1;

/**
 * The evaluation archive lane declared under `observability.archive` (spec 0.41).
 * `uriEnv` is the environmental variable *name*; the value is read at runtime and its
 * scheme checked against `kind` there, so no address is baked into a spec.
 */
export interface ArchiveShape {
  kind: ArchiveKind;
  uriEnv: string;
  /** Materialized default 1; deterministic selection is by trace id. */
  sampleRate: number;
  managed?: boolean;
  retentionDays?: number;
}

export interface ObservabilityShape {
  trace: boolean;
  redact: string[];
  /**
   * Explicit content policy (spec 0.41): `none` records metadata only, `redacted` records
   * bounded, field-redacted prompts and completions. Absent preserves the pre-0.41
   * `AID_TRACE_CONTENT` behavior for local/OTLP, while an archive makes absence mean none.
   */
  content?: ContentMode;
  /** Bounded capture limit; materialized to 4000 when `content: redacted` omits it. */
  contentMaxChars?: number;
  /** Evaluation archive lane (spec 0.41); absent means no archive. */
  archive?: ArchiveShape;
  /**
   * Where spans go: `none` keeps them in-process, `otlp` declares that they should leave
   * for a collector. Absent means `none`, which is what every document before spec 0.27
   * meant, so an undeclared export leaves the property off rather than writing a default.
   */
  export?: 'otlp' | 'none';
  /** The *name* of the environment variable holding the collector address, never a URL. */
  endpointEnv?: string;
  /** The *name* of the environment variable holding OTLP/HTTP request headers (spec 0.41). */
  headersEnv?: string;
  /** OTLP signals to install; absent means both, preserving pre-0.41 behavior (spec 0.41). */
  signals?: ObservabilitySignal[];
  /** The *name* of a separate metrics endpoint variable; falls back to endpointEnv (spec 0.41). */
  metricsEndpointEnv?: string;
  /** The *name* of separate metrics request headers; falls back to headersEnv (spec 0.41). */
  metricsHeadersEnv?: string;
  /** The feedback intake declared at the top level, from spec 0.28. */
  feedback?: FeedbackShape;
  /** Alarm policies, from spec 0.30. Absent means no alarms, which is every earlier document. */
  alerts?: AlertShape[];
}

export interface PipelineShape {
  id: string;
  /** Stable identity `pipeline:<id>`; derived from the id, never from content. */
  identity: string;
  description?: string;
  /** The team accountable for it (spec 0.39). Enterprise requires one on an HTTP pipeline. */
  owner?: string;
  /** The highest data classification it may handle (spec 0.39). Enterprise requires one. */
  dataClass?: string;
  trigger: PipelineTrigger;
  steps: StepShape[];
  errorPolicy: ErrorPolicy;
  /** Resolved from the top-level `observability` during normalization. */
  observability: ObservabilityShape;
}

export const EVAL_TARGET_KINDS = ['pipeline', 'prompt', 'agent'] as const;

export type EvalTargetKind = (typeof EVAL_TARGET_KINDS)[number];

export interface EvalTarget {
  kind: EvalTargetKind;
  id: string;
  /** The `kind:id` form as declared. */
  qualified: string;
  /** False when `qualified` is not a `kind:id` pair with a known kind. */
  valid: boolean;
}

export interface EvalDataset {
  source: 'inline' | 'file' | 'synthetic';
  uri?: string;
}

export type MetricShape =
  | { kind: 'exact'; field: string }
  | { kind: 'contains'; field: string; value?: string }
  | { kind: 'json-schema'; schema: TypeRef }
  | { kind: 'tool-trace'; expect: string[]; ordered: boolean }
  | { kind: 'cost'; max: number }
  | { kind: 'latency'; maxMs: number }
  | { kind: 'llm-judge'; rubric: string; field?: string; model?: string; threshold?: number }
  | { kind: 'retrieval'; expectDocs: string[]; k: number }
  | { kind: 'decision'; decision: string }
  | { kind: 'step-count'; maxSteps: number }
  | { kind: 'forbidden-tool'; forbid: string[] }
  | { kind: 'approval-respected' }
  | { kind: 'assert'; expr: PredicateNode; message: string };

export interface PromotionBaseline {
  /** The prompt whose accepted version the candidate replaces. */
  prompt: string;
  /** The accepted version. */
  version: number;
}

export interface PromotionApproval {
  by: string[];
  record: string;
}

/**
 * The policy a candidate must satisfy before it replaces an accepted baseline. Written
 * only when declared, so an eval that carries none serializes exactly as it did before
 * spec 0.28 and `aid eval --compare` has nothing to apply.
 */
export interface PromotionShape {
  allowedQualityDrop: number;
  allowedCostIncrease?: number;
  baseline: PromotionBaseline;
  approval?: PromotionApproval;
}

export interface EvalGate {
  ci: boolean;
  maxRegression: number;
  samples: number;
  /**
   * Absolute floor on every metric's mean, checked before the maxRegression delta.
   *
   * Absent unless the spec declared it, so an eval that does not carry one serializes
   * exactly as it did before this property existed.
   */
  minMean?: number;
  /** The promotion policy, from spec 0.28. */
  promotion?: PromotionShape;
}

export interface EvalShape {
  id: string;
  description?: string;
  target: EvalTarget;
  dataset: EvalDataset;
  metrics: MetricShape[];
  gate: EvalGate;
  /** Tightest `cost` metric `max`, in the run's currency. */
  costBudget?: number;
  latencyBudgetP95Ms?: number;
  traits: Trait[];
}

export interface ProjectShape {
  name: string;
  /** The team accountable for the service (spec 0.39). Enterprise requires one. */
  owner?: string;
  namespace: string;
  description?: string;
  targets: string[];
}

export interface RuntimeShape {
  /** Phase 0 executes generated pipelines as plain sequential async control flow. */
  controlFlow: 'plain-async';
  orchestration?: string;
}

/**
 * The managed engines a knowledge base can use. Each reads its own cloud's bucket and
 * answers only from its own cloud, because the credentials are the cloud's.
 */
export const KNOWLEDGE_BASE_ENGINES = ['aws-bedrock', 'vertex-rag'] as const;

export type KnowledgeBaseEngine = (typeof KNOWLEDGE_BASE_ENGINES)[number];

export function isKnowledgeBaseEngine(value: string): value is KnowledgeBaseEngine {
  return (KNOWLEDGE_BASE_ENGINES as readonly string[]).includes(value);
}

/**
 * A managed knowledge base: the cloud owns ingestion, chunking, embedding, the vector
 * store and the index. The runtime only asks it for chunks, so this shape carries no
 * `source`/`store`/`index` of its own — those would be a second, unchecked pipeline.
 */
export interface KnowledgeBaseShape {
  id: string;
  engine: KnowledgeBaseEngine;
  dataSource: { kind: 's3' | 'gcs'; uri: string };
  chunking: { strategy: 'fixed' | 'recursive' | 'code'; size: number; overlap: number };
  /** A model alias that must declare `embeddings` on the engine's own cloud. */
  embedModel: string;
  /** Metadata keys the filter contract may use; drives the sidecar convention. */
  filterable: string[];
  /**
   * `provisioned` has the emitted module create a store; `existing` points at one the
   * operator already pays for and carries the `arn`. A managed base is never a local
   * `VectorStoreShape`, because the engine owns it.
   */
  vectorStore: { kind: 'provisioned' | 'existing'; arn?: string };
}

/**
 * The authorizer a gateway presents, as the two the platform serves. `NONE` and
 * `AUTHENTICATE_ONLY` exist on the resource but are not reachable from a specification:
 * `NONE` publishes an unauthenticated MCP endpoint, which is not worth a one-word opt-in,
 * and `AUTHENTICATE_ONLY` authorizes nothing on its own.
 */
export type GatewayAuthorizerShape =
  | { kind: 'awsIam' }
  | { kind: 'jwt'; discoveryUrl: string; audience: string[] };

/**
 * What a target points at. Both variants are payloads of the resource's single `Mcp`
 * configuration rather than sibling target kinds, because the platform accepts no
 * schema-only target shape: a discriminated union here would emit an invalid resource.
 * The OpenAPI variant keeps the two schema sources apart, so `uri` never accompanies
 * `inline` and the module cannot pick one at apply time.
 */
export type GatewayTargetSourceShape =
  | {
      kind: 'openApiSchema';
      schema: { uri: string; bucketOwnerAccountId?: string } | { inline: string };
    }
  | { kind: 'mcpServer'; endpoint: string };

export interface GatewayTargetShape {
  id: string;
  description?: string;
  source: GatewayTargetSourceShape;
}

/**
 * One Cedar policy in a gateway policy engine, from spec 0.40. The statement is the
 * author's text and may carry the `{{gatewayArn}}` placeholder that each emitter replaces
 * with its own gateway ARN reference.
 */
export interface GatewayPolicyShape {
  name: string;
  description?: string;
  statement: string;
}

/**
 * The managed Cedar policy engine attached to a gateway. `mode` is resolved to its
 * documented default (`log-only`) in the builder so the emitters never have to guess;
 * `validationMode` stays optional because the platform's default matches the documented
 * one, and an absent field keeps the emitted resource byte-identical to not setting it.
 */
export interface GatewayPolicyEngineShape {
  mode: 'log-only' | 'enforce';
  validationMode?: 'fail-on-any-findings' | 'ignore-all-findings';
  policies: GatewayPolicyShape[];
}

/**
 * A managed MCP endpoint (Amazon Bedrock AgentCore Gateway), from spec 0.24. The platform
 * hosts it and the targets behind it are federated tools, so a runtime reaches the
 * gateway's URL over MCP instead of carrying every tool in its image. This is federation
 * of tools, not a second generation path: a gateway holds no tool bodies, so `tools:` is
 * emitted exactly as before.
 */
export interface GatewayShape {
  id: string;
  description?: string;
  authorizer: GatewayAuthorizerShape;
  targets: GatewayTargetShape[];
  policyEngine?: GatewayPolicyEngineShape;
}

/**
 * Shaped per design §7.2 and populated from the `retrievers` spec section. This is the
 * declaration only; the generated runtime owns chunking, embedding, and search.
 */
export interface LocalRetrieverShape {
  kind: 'local';
  id: string;
  source: { kind: 'file' | 's3' | 'http' | 'db' | 'mcp'; uri: string; glob?: string };
  chunking: {
    strategy: 'fixed' | 'recursive' | 'semantic' | 'code';
    size: number;
    overlap: number;
    keepMetadata: string[];
  };
  embedModel: string;
  /** Vector store id. */
  store: string;
  index: { metric: IndexMetric; hybrid: boolean; params?: Record<string, unknown> };
  topK: number;
  /** A deterministic lexical reranker in Phase 1, named by a model alias. */
  rerank?: { model: string; topN: number };
  filters?: string[];
  refresh: { mode: 'full' | 'incremental'; schedule?: string };
  traits: Trait[];
}

/**
 * A retriever bound to a managed knowledge base. It has no `source`, `chunking`,
 * `embedModel`, `store`, `index` or `refresh`: those describe a pipeline the local
 * runtime performs, and the cloud performs this one. What survives is the query shape
 * — `topK`, the optional reranker and filters — because those still run here.
 */
export interface ManagedRetrieverShape {
  kind: 'managed';
  id: string;
  /** Id of a `KnowledgeBaseShape`. Resolved by the `retrievers/knowledge-bases` gate. */
  knowledgeBase: string;
  topK: number;
  rerank?: { model: string; topN: number };
  filters?: string[];
  traits: Trait[];
}

export type RetrieverShape = LocalRetrieverShape | ManagedRetrieverShape;

export function isManagedRetriever(retriever: RetrieverShape): retriever is ManagedRetrieverShape {
  return retriever.kind === 'managed';
}

/**
 * The local half of the union, as a predicate so a `.filter()` narrows the element type.
 * Every emitter that spells a source, chunking, store or index needs the narrowing;
 * without it each one would restate a cast.
 */
export function isLocalRetriever(retriever: RetrieverShape): retriever is LocalRetrieverShape {
  return retriever.kind === 'local';
}

/**
 * One per model that declares the `embeddings` capability, so a runtime can pick an
 * embedder without re-reading `models`. Embeddings have no spec section of their
 * own; the model alias is the id, which keeps `retriever.embedModel` resolvable.
 */
export interface EmbeddingShape {
  id: string;
  provider: Provider;
  modelId: string;
  dimensions?: number;
  costProfile?: CostProfile;
  traits: Trait[];
}

/** The vector-distance metrics the IR models. Spec v0.1 can declare any of them. */
export const INDEX_METRICS = ['cosine', 'dot', 'l2'] as const;

export type IndexMetric = (typeof INDEX_METRICS)[number];

export function isIndexMetric(value: string): value is IndexMetric {
  return (INDEX_METRICS as readonly string[]).includes(value);
}

/** Vector store kinds the IR models. Spec v0.1 can declare `memory` and `pgvector`. */
export const VECTOR_STORE_KINDS = [
  'memory',
  'pgvector',
  'qdrant',
  'pinecone',
  'weaviate',
  'custom',
] as const;

export type VectorStoreKind = (typeof VECTOR_STORE_KINDS)[number];

export function isVectorStoreKind(value: string): value is VectorStoreKind {
  return (VECTOR_STORE_KINDS as readonly string[]).includes(value);
}

export interface VectorStoreShape {
  id: string;
  kind: VectorStoreKind;
  /** `env:NAME` for a hosted store; absent for `memory`. */
  uri?: string;
  dimensions?: number;
  traits: Trait[];
}

export interface MemoryShape {
  id: string;
  kind: 'buffer' | 'window' | 'summary' | 'semantic' | 'episodic' | 'vector';
  scope: 'thread' | 'user' | 'global';
  tokenBudget: number;
  summarizeModel?: string;
  store?: string;
  /** A declared store id or `in-process`; resolved by the `memory/refs` gate. */
  backend?: string;
  ttl?: string;
  redact: string[];
  traits: Trait[];
}

/** Who owns the agent loop. `deepagents` requires a pinned `engineVersion`. */
export const AGENT_ENGINES = ['native', 'deepagents'] as const;

export type AgentEngine = (typeof AGENT_ENGINES)[number];

/** What happens when an agent's budget is exhausted. `fail` is the default. */
export const AGENT_ON_BUDGET_EXHAUSTED = ['fail', 'degrade'] as const;

export type AgentOnBudgetExhausted = (typeof AGENT_ON_BUDGET_EXHAUSTED)[number];

/**
 * The stores a durable run may live in. `sqlite` is for a single-instance deploy.
 */
export const AGENT_STATE_KINDS = ['postgres', 'sqlite'] as const;

export type AgentStateKind = (typeof AGENT_STATE_KINDS)[number];

/**
 * The resume window a document that declares no `checkpointTtlMinutes` gets, in minutes.
 *
 * Mirrors `aid_runtime.agents.resume.DEFAULT_CHECKPOINT_TTL_MINUTES`, because the gate that
 * compares a declared retention against this window has to compare it against the number
 * the generated app will actually use. Two independent 15s that could drift would make
 * `ir/state-retention` decide on a window nobody enforces.
 */
export const DEFAULT_CHECKPOINT_TTL_MINUTES = 15;

/**
 * A durable run store, from spec 0.26. A long-running agent -- one that pauses for an
 * approval, or that outlives a single request -- has to write step results somewhere the
 * next request can read.
 *
 * What the build does with it: the `state` gate refuses an agent that can call a
 * side-effecting tool with no store declared (`ir/agents-state-store`), and the signing key
 * `signingKeyEnv` names is what the generated resume route verifies a checkpoint against.
 *
 * The generated resume route builds this store at request time
 * (`run_store_from_env`) and writes every pause to it, so a paused run is continued by
 * naming a `run_id` rather than by handing the checkpoint back. That makes the run outlive
 * the process, which is what an approval arriving an hour later needs; the checkpoint still
 * returns too, so a caller written against the older shape keeps working.
 */
export interface AgentStateShape {
  kind: AgentStateKind;
  /** The environment variable holding the connection string. */
  urlEnv: string;
  /**
   * How long a saved run is kept, in hours. The generated store prunes expired rows on the
   * next write, which keeps a table from growing without deciding an operator's retention
   * policy for them; no separate deletion job is emitted. It is a different number from the
   * window a pause may be resumed in -- `checkpointTtlMinutes` governs that, and
   * `ir/state-retention` refuses a retention shorter than it.
   */
  ttlHours?: number;
  /**
   * The environment variable holding the HMAC key checkpoints are signed with, from spec
   * 0.32. Absent means the generated resume route accepts any well-formed checkpoint, as
   * it did before 0.32; `ir/resume-unsigned` refuses that under `profile: enterprise`,
   * where an editable checkpoint is authority to run a paused write.
   */
  signingKeyEnv?: string;
  /**
   * How long a pause may be resumed for, in minutes. Absent means
   * {@link DEFAULT_CHECKPOINT_TTL_MINUTES}. The deadline is inside the signature, so a
   * holder cannot extend it.
   */
  checkpointTtlMinutes?: number;
}

export interface AgentShape {
  id: string;
  name: string;
  /** The team accountable for it (spec 0.39). Enterprise requires one. */
  owner?: string;
  /** The highest data classification it may handle (spec 0.39). Enterprise requires one. */
  dataClass?: string;
  /** Prompt ref supplying the agent's instructions. */
  instructions: string;
  model: string;
  tools: string[];
  retrievers: string[];
  memory: string[];
  guardrails: string[];
  structuredOutput?: TypeRef;
  maxSteps: number;
  maxTokensBudget?: number;
  /** USD. */
  maxCostBudget?: number;
  /**
   * `fail` (the default) makes a budget breach a hard failure. `degrade` steps
   * once to the first cheaper fallback alias; the `agents/budget-degrade` gate
   * rejects it without a cost ceiling and a strictly cheaper alias.
   */
  onBudgetExhausted?: AgentOnBudgetExhausted;
  /** Other agent ids this agent may transfer the conversation to. */
  handoffs: string[];
  /** Other agent ids this agent may delegate a sub-task to. */
  delegates: string[];
  engine: AgentEngine;
  /** Pinned framework version; required when `engine` is `deepagents`. */
  engineVersion?: string;
  humanInTheLoop?: { when: PolicyExpr; channel: string };
  /**
   * This agent's durable run store, when it overrides the project's (spec 0.26). The
   * build resolves the project default into every agent that declares none, so a
   * generator never has to look in two places.
   */
  state?: AgentStateShape;
  traits: Trait[];
}

/**
 * The decision vendors the runtime serves. Closed on purpose: each one has its own wire
 * contract and credentials, so a spec may not name a fourth.
 */
export const DECISION_PROVIDERS = ['typesafe', 'openai', 'gemini'] as const;

export type DecisionProvider = (typeof DECISION_PROVIDERS)[number];

/**
 * The question types decision vendors answer. Closed on purpose: each one has its own
 * reply shape and its own criteria rule, so a spec may not name a fourth.
 */
export const DECISION_QUESTION_TYPES = ['choice', 'score', 'noul'] as const;

export type DecisionQuestionType = (typeof DECISION_QUESTION_TYPES)[number];

/**
 * What the runtime does when the decision call fails: an unreachable vendor is either
 * a closed door (`block`, the default for a gate) or an open one (`allow`).
 */
export const DECISION_ON_ERROR = ['allow', 'block'] as const;

export type DecisionOnError = (typeof DECISION_ON_ERROR)[number];

/**
 * A decision point. Not a chat provider: there is no chat surface to map onto, so a
 * decision is a named question that a guardrail, a router, or an eval can ask.
 *
 * `criteria` carries the declared wire shape rather than a normalized one: a `choice`
 * question is a label -> description map, and a `score` question is an ordered list
 * where position is the score. Sorting the map is the build's job; order in the list
 * is meaning and is preserved.
 */
export interface DecisionShape {
  id: string;
  identity: string;
  provider: DecisionProvider;
  model: string;
  type: DecisionQuestionType;
  instructions: string;
  criteria?: Record<string, string> | string[];
  onError: DecisionOnError;
  description?: string;
  traits: Trait[];
}

export function decisionIdentity(id: string): string {
  return `decision:${id}`;
}

/** The engines a guardrail's policy can live in. */
export const GUARDRAIL_ENGINES = ['builtin', 'bedrock', 'model-armor'] as const;

export type GuardrailEngine = (typeof GUARDRAIL_ENGINES)[number];

/** The content categories a managed guardrail filters, in AWS's order. */
export const BEDROCK_CONTENT_FILTERS = [
  'sexual',
  'violence',
  'hate',
  'insults',
  'misconduct',
  'prompt-attack',
] as const;

export type BedrockContentFilter = (typeof BEDROCK_CONTENT_FILTERS)[number];

/** How strongly the managed filter reacts to a category. */
export const BEDROCK_CONTENT_STRENGTHS = ['low', 'medium', 'high'] as const;

export type BedrockContentStrength = (typeof BEDROCK_CONTENT_STRENGTHS)[number];

/** The personal-information entities a managed guardrail can detect. */
export const BEDROCK_PII_ENTITIES = [
  'email',
  'phone',
  'name',
  'address',
  'ssn',
  'credit-card',
  'bank-account',
  'passport',
  'drivers-license',
  'ip-address',
  'url',
  'aws-access-key',
  'aws-secret-key',
] as const;

export type BedrockPiiEntity = (typeof BEDROCK_PII_ENTITIES)[number];

/**
 * The managed policy a `bedrock`-engine guardrail owns.
 *
 * The spec vocabulary is the DSL's, not AWS's: `prompt-attack` and `credit-card` are
 * mapped to the vendor's identifiers in one place, so a spec never spells an enum it
 * cannot see the effect of. `topics` maps a name to the definition the classifier is
 * given, because the definition *is* the policy.
 */
export interface BedrockGuardrailPolicy {
  content?: Partial<Record<BedrockContentFilter, BedrockContentStrength>>;
  topics?: Record<string, string>;
  words?: string[];
  pii?: BedrockPiiEntity[];
}

/** The responsible-AI categories a Model Armor template can filter. */
export const MODEL_ARMOR_RAI_FILTERS = ['sexual', 'hate', 'harassment', 'dangerous'] as const;

export type ModelArmorRaiFilter = (typeof MODEL_ARMOR_RAI_FILTERS)[number];

/** How confident a Model Armor filter must be before it refuses content. */
export const MODEL_ARMOR_CONFIDENCES = ['low-and-above', 'medium-and-above', 'high'] as const;

export type ModelArmorConfidence = (typeof MODEL_ARMOR_CONFIDENCES)[number];

/**
 * The managed policy a `model-armor`-engine guardrail owns.
 *
 * Unlike the Bedrock block, this one is optional: its absence is the 0.14 story,
 * where the operator created the template and the deployment only names it. When it
 * is present the deployment creates a `google_model_armor_template`, so every filter
 * the template can carry is stated here or left off -- there is no per-call policy
 * the way `ApplyGuardrail` has one.
 *
 * DLP inspect/deidentify templates and custom filter rules are deliberately absent:
 * both name resources this deployment does not create, so they stay operator inputs.
 */
export interface ModelArmorGuardrailPolicy {
  rai?: Partial<Record<ModelArmorRaiFilter, ModelArmorConfidence>>;
  promptInjection?: ModelArmorConfidence;
  maliciousUri?: boolean;
  sensitiveData?: boolean;
}

export interface GuardrailShape {
  id: string;
  /** Where the policy is evaluated; `builtin` when the document does not say. */
  engine: GuardrailEngine;
  /** The managed policy, when `engine` is `bedrock` and the spec owns it. */
  bedrock?: BedrockGuardrailPolicy;
  /** The template policy, when `engine` is `model-armor` and the spec owns it. */
  modelArmor?: ModelArmorGuardrailPolicy;
  stages: ('input' | 'output' | 'retrieval' | 'tool-call')[];
  policies: GuardrailPolicyKind[];
  action: 'block' | 'redact' | 'flag' | 'escalate';
  /**
   * The `choice` decision this guardrail asks at the input stage, if any. The
   * policy check still runs first; a decision is asked only when it is present.
   */
  decision?: string;
  /** Label → action for the decision answer, covering every declared label. */
  onDecision?: Record<string, GuardrailDecisionAction>;
  /** Answer confidence below this fails closed as a block. Absent means 0. */
  minConfidence?: number;
  /** Field names the `redact` action removes; required for that action. */
  redact: string[];
  /** Tools this guardrail covers; empty means every tool reaching the stage. */
  tools: string[];
  onFail: { message: string; fallbackPrompt?: string; log: boolean };
  traits: Trait[];
}

/**
 * The closed vocabulary of policy checks a guardrail may name. This is the L1 answer
 * to "no passthrough of unknown keys": a spec names one of these, the engine that
 * evaluates them ships in the guardrails layer, and nothing in between accepts a name
 * it does not know. Extending it is a deliberate edit here, not a spec-side string.
 */
export const GUARDRAIL_POLICY_KINDS = [
  'pii-detect',
  'pii-redact',
  'prompt-injection',
  'jailbreak',
  'moderation',
  'toxicity',
  'secret-scan',
] as const;

export type GuardrailPolicyKind = (typeof GUARDRAIL_POLICY_KINDS)[number];

export function isGuardrailPolicyKind(value: string): value is GuardrailPolicyKind {
  return (GUARDRAIL_POLICY_KINDS as readonly string[]).includes(value);
}

/**
 * The closed vocabulary of answers a decision-backed guardrail may map. It is
 * wider than `GuardrailShape['action']` by `allow` -- the one outcome that is *not*
 * a record -- and narrower by `redact`, because a label cannot name the field a
 * masking pass would rewrite.
 */
export const GUARDRAIL_DECISION_ACTIONS = ['allow', 'block', 'flag', 'escalate'] as const;

export type GuardrailDecisionAction = (typeof GUARDRAIL_DECISION_ACTIONS)[number];

/**
 * The deployment targets the spec schema admits, in the order it lists them.
 *
 * This is the single runtime list: `buildDeployments` reads it to refuse a target it
 * cannot represent, and a test pins it against the schema's `target` enum so a target
 * added to one side cannot be silently coerced on the other.
 */
export const DEPLOY_TARGETS = ['serverless', 'container', 'batch', 'edge', 'kubernetes'] as const;

export type DeploymentTarget = (typeof DEPLOY_TARGETS)[number];

/**
 * The operating profiles a spec may declare, from spec 0.25.
 *
 * A profile is a named bundle of defaults and required controls, not a mode: it changes
 * what the gates demand, never what the generators emit. `standard` is what an absent
 * `profile` means, so every document written before 0.25 is read as `standard` and keeps
 * exactly the behaviour it had.
 */
export const PROFILES = ['standard', 'enterprise'] as const;

export type Profile = (typeof PROFILES)[number];

/** The profile an absent `profile` means. Spelled once so nothing defaults differently. */
export const DEFAULT_PROFILE: Profile = 'standard';

/**
 * The clouds a deployment may land in, from spec 0.25.
 *
 * The runtime list, so the gate that refuses an unsupported region and the plan that
 * threads the cloud into the module set cannot disagree. `packages/cli/src/infra/cloud.ts`
 * keeps its own `CLOUDS` because `site/scripts/support-data.mjs` parses that literal out of
 * the source to build the support matrix; a test pins the two lists equal so neither can
 * drift silently.
 *
 * `azure` joined in spec 0.36 with exactly one served path: `target: kubernetes` rendered by
 * `aid infra gen --iac helm`. It is deliberately not a `tofu` or `cdk` cloud -- AID emits no
 * Azure OpenTofu module, so `--iac tofu --cloud azure` is refused rather than emitting an
 * empty root. The region table exists because residency pinning is one of the enterprise
 * controls the profile gate requires, and a region the parser cannot check is not a pin.
 */
export const SPEC_CLOUDS = ['aws', 'gcp', 'azure'] as const;

export type SpecCloud = (typeof SPEC_CLOUDS)[number];

/**
 * Clouds a customer may name that AID does not provision.
 *
 * Azure left this list in spec 0.36: it is served now, though only through the Helm backend.
 * Kubernetes is still here on purpose -- `cloud: kubernetes` is a category error (a cluster is
 * a deploy target, not a cloud), and saying so is more useful than accepting it. The rest are
 * simply not served. Naming any of them is `ir/cloud-unsupported` — a refusal that
 * says what AID does provision — rather than `ir/deploy-target-unknown`, which is kept for a
 * value that is not a cloud name at all (a typo). The distinction is the point: one reads as
 * a decision, the other as a mistake.
 */
export const UNSERVED_CLOUDS = [
  'kubernetes',
  'k8s',
  'openshift',
  'alibaba',
  'alibabacloud',
  'ibm',
  'ibmcloud',
  'oracle',
  'oci',
  'digitalocean',
] as const;

/**
 * The regions each cloud offers, as the gate's source of truth for `deployments[].region`.
 *
 * This table exists to refuse a cross-cloud mistake at validate time -- `region:
 * eu-central-1` on a `cloud: gcp` deployment -- with the valid set in the diagnostic,
 * instead of emitting a module that fails at apply. It is deliberately a curated list
 * rather than "any string the provider might one day accept": a region AID has not been
 * tested against is refused, not approximated.
 */
export const CLOUD_REGIONS: Readonly<Record<SpecCloud, readonly string[]>> = {
  aws: [
    'af-south-1',
    'ap-east-1',
    'ap-northeast-1',
    'ap-northeast-2',
    'ap-northeast-3',
    'ap-south-1',
    'ap-south-2',
    'ap-southeast-1',
    'ap-southeast-2',
    'ap-southeast-3',
    'ap-southeast-4',
    'ca-central-1',
    'ca-west-1',
    'eu-central-1',
    'eu-central-2',
    'eu-north-1',
    'eu-south-1',
    'eu-south-2',
    'eu-west-1',
    'eu-west-2',
    'eu-west-3',
    'il-central-1',
    'me-central-1',
    'me-south-1',
    'sa-east-1',
    'us-east-1',
    'us-east-2',
    'us-west-1',
    'us-west-2',
  ],
  gcp: [
    'africa-south1',
    'asia-east1',
    'asia-east2',
    'asia-northeast1',
    'asia-northeast2',
    'asia-northeast3',
    'asia-south1',
    'asia-south2',
    'asia-southeast1',
    'asia-southeast2',
    'australia-southeast1',
    'australia-southeast2',
    'europe-central2',
    'europe-north1',
    'europe-southwest1',
    'europe-west1',
    'europe-west10',
    'europe-west12',
    'europe-west2',
    'europe-west3',
    'europe-west4',
    'europe-west6',
    'europe-west8',
    'europe-west9',
    'me-central1',
    'me-central2',
    'me-west1',
    'northamerica-northeast1',
    'northamerica-northeast2',
    'southamerica-east1',
    'southamerica-west1',
    'us-central1',
    'us-east1',
    'us-east4',
    'us-east5',
    'us-south1',
    'us-west1',
    'us-west2',
    'us-west3',
    'us-west4',
  ],
  azure: [
    'australiaeast',
    'brazilsouth',
    'canadacentral',
    'centralindia',
    'centralus',
    'eastus',
    'eastus2',
    'francecentral',
    'germanywestcentral',
    'japaneast',
    'koreacentral',
    'northeurope',
    'southafricannorth',
    'southeastasia',
    'swedencentral',
    'switzerlandnorth',
    'uksouth',
    'westeurope',
    'westus2',
    'westus3',
  ],
};

/**
 * The audit sinks each cloud offers, from spec 0.25.
 *
 * A sink names a service the customer already runs. Naming one that belongs to the other
 * cloud is refused (`ir/audit-target`) rather than emitted as a resource the deploy cannot
 * create -- the same rule as `CLOUD_REGIONS`, for the same reason.
 *
 * `azure-monitor` joined in spec 0.36. It is a *declared* sink: the Helm chart does not
 * create a Log Analytics workspace or a diagnostic setting, so an Enterprise deployment on
 * Azure satisfies `ir/profile-audit` by naming the workspace the platform team already
 * operates. The gate checks the document; it cannot check the workspace exists.
 */
export const CLOUD_AUDIT_SINKS: Readonly<Record<SpecCloud, readonly AuditSink[]>> = {
  aws: ['cloudwatch', 's3'],
  gcp: ['gcs', 'bigquery'],
  azure: ['azure-monitor'],
};

export const AUDIT_SINKS = ['cloudwatch', 's3', 'gcs', 'bigquery', 'azure-monitor'] as const;

export type AuditSink = (typeof AUDIT_SINKS)[number];

/** Where a deployment's audit record lands, from spec 0.25. */
export interface DeploymentAuditShape {
  sink: AuditSink;
  /**
   * How long the record is kept, in days. Absent when the spec names none, which means the
   * sink's own policy decides: AID does not invent a retention rule for an operator's log
   * store, and only `cloudwatch` has a retention it can actually set.
   */
  retentionDays?: number;
}

/**
 * The identity provider a deployment trusts, from spec 0.26.
 *
 * A reference, never a secret: `issuer` and `audience` are what a token has to claim.
 * `verifiedBy` (spec 0.33) names what actually checks a token: a `business/` callable, a
 * gateway or a service, or the literal `aid` (spec 0.35), which asks `py-fastapi` to
 * generate the OIDC/JWKS check. The `enterprise` profile refuses a deployment that names
 * none.
 */
export interface DeploymentIdentityShape {
  kind: DeploymentIdentityKind;
  /** The provider's issuer URL, exactly as it appears in the `iss` claim. */
  issuer: string;
  /** The `aud` claim a token has to carry. */
  audience?: string;
  /** The claim carrying the caller's roles. Absent means the deployment has no roles. */
  rolesClaim?: string;
  /** The claim carrying the caller's scopes. Absent means the deployment has no scopes. */
  scopesClaim?: string;
  /**
   * Who verifies tokens, named for a reviewer. Required by `enterprise` from spec 0.33,
   * because a claim of identity with nothing behind it is what this field replaces.
   *
   * The literal {@link GENERATED_VERIFIER} is the one value that is not a name of
   * something the customer runs: it asks AID to generate the verifier, and from spec 0.35
   * the generated `current_principal` dependency then actually checks the bearer token.
   */
  verifiedBy?: string;
  /**
   * Where the generated verifier fetches signing keys. Set only alongside
   * `verifiedBy: aid`, and then required: named rather than discovered from `issuer` so
   * the key source is a line in the spec a reviewer reads, not a request the process
   * makes at startup.
   */
  jwksUri?: string;
  /** The claim naming the caller. Absent means `sub`. Read only by the generated verifier. */
  subjectClaim?: string;
}

/**
 * The `identity.verifiedBy` value that asks AID to generate the verifier.
 *
 * Distinct from every other value, which names a component the customer operates. The two
 * are kept apart everywhere a maturity claim is made, because one is a control the build
 * enforces (a generated check, a generated test, a gate that refuses an unusable
 * configuration) and the other is a declaration the build records.
 */
export const GENERATED_VERIFIER = 'aid';

/**
 * The spec version that made {@link GENERATED_VERIFIER} mean "generate the check".
 *
 * Below it the literal is not reserved, so a document that happens to name a component
 * `aid` is a document naming a component. Every reader of `verifiedBy` has to compare
 * against this and not against the bare literal: the generator would otherwise emit a
 * verifier an earlier document never asked for, which is the one way this feature could
 * change the meaning of a spec that did not change.
 */
export const IDENTITY_GENERATED_MIN_VERSION = '0.35';

/** True when this deployment asks AID to generate the token verifier. */
export function generatesVerifier(identity: DeploymentIdentityShape | undefined): boolean {
  return identity?.verifiedBy === GENERATED_VERIFIER;
}

/** The token protocols a deployment can trust. `oidc` covers every OIDC-compliant IdP. */
export const DEPLOYMENT_IDENTITY_KINDS = ['oidc', 'saml'] as const;

export type DeploymentIdentityKind = (typeof DEPLOYMENT_IDENTITY_KINDS)[number];

/**
 * How a deployment is reachable, from spec 0.37, and the vocabulary that replaced the
 * `private` boolean.
 *
 * The boolean could only say two things, and the thing it said was not what got generated:
 * a document declaring `private: true` was emitted as an internet-facing load balancer in
 * the public subnets, because no emitter branched on it. An enum costs the same to write
 * and lets each value name what is actually produced.
 *
 * - `public` — reachable from the internet through the target's own entry point. This is
 *   what an omitted `network` block means, and what every pre-0.37 document got.
 * - `internal` — reachable only from the networks named in `allowFrom`, never from the
 *   internet. The container module emits an internal load balancer in the private subnets;
 *   on `kubernetes` it is already the chart's default, because the Service is `ClusterIP`
 *   unless the document asks for an Ingress object.
 * - `private-link` — declared and refused. A private endpoint is a provider resource whose
 *   name is specific to the service behind it, and no module creates one, so
 *   `ir/network-ingress-unsupported` refuses the value rather than approximating it.
 */
export const DEPLOYMENT_INGRESS = ['public', 'internal', 'private-link'] as const;

export type DeploymentIngress = (typeof DEPLOYMENT_INGRESS)[number];

/** What a deployment that says nothing about reachability gets, and always got. */
export const DEFAULT_DEPLOYMENT_INGRESS: DeploymentIngress = 'public';

/**
 * How a deployment is reachable and what it may reach, from spec 0.26, reshaped in 0.37.
 *
 * `egress` says whether the runtime may call anything it likes or only declared
 * destinations. `profile: enterprise` requires a non-public `ingress`, refused by
 * `ir/profile-network`.
 */
export interface DeploymentNetworkShape {
  /**
   * @deprecated from spec 0.37, in favour of `ingress`.
   *
   * Still projected so a document below the version floor keeps the meaning its version
   * offered, and so `ir/profile-network` can accept the old spelling from those documents.
   * A 0.37 document that declares it is refused by `spec/not-supported`, whose hint names
   * the replacement: two keys that both claim to decide placement is the ambiguity this
   * change exists to remove.
   */
  private?: boolean;
  /**
   * The resolved reachability, always present.
   *
   * Resolution happens in the builder rather than in each generator, so no emitter can
   * disagree with another about what an absent key meant, and no generator has to decide
   * what a missing value should default to.
   */
  ingress: DeploymentIngress;
  /**
   * The CIDRs allowed to reach an `internal` ingress, required for that value.
   *
   * Kept out of the generator because a CIDR is a fact about the customer's network that
   * no default can guess: `10.0.0.0/8` would be wrong for a fleet that numbers in
   * `172.16.0.0/12`, and an empty list would emit a load balancer nothing can reach.
   */
  allowFrom?: string[];
  egress?: DeploymentEgress;
}

/** Whether a deployment may reach only what the spec declares, or anything. */
export const DEPLOYMENT_EGRESS = ['declared-only', 'open'] as const;

export type DeploymentEgress = (typeof DEPLOYMENT_EGRESS)[number];

/**
 * The namespace a `target: kubernetes` release installs into when the spec names none.
 *
 * `default` and not a project-derived name, because the chart is installed by an operator
 * who may have provisioned a namespace per environment already; inventing one would either
 * fail against a namespace that does not exist or silently create a second one beside it.
 */
export const DEFAULT_KUBERNETES_NAMESPACE = 'default';

/**
 * Where a `target: kubernetes` deployment lands on a cluster, from spec 0.36.
 *
 * The placement, not the workload. The workload is the image `target: container` already
 * builds, so the same app runs on a cluster without a second generation path; what this
 * block decides is what the emitted Helm chart's values say. Deliberately small: AID owns
 * the workload contract (probes, resources, the secret reference, identity, ingress) and
 * does not own the customer's storage classes, node pools, service mesh or admission
 * policy.
 */
export interface DeploymentKubernetesShape {
  /** The namespace the release installs into. Absent means `default`. */
  namespace?: string;
  /** Expose the service through an Ingress, or emit a ClusterIP Service only. */
  ingress?: DeploymentKubernetesIngressShape;
}

/** How a `target: kubernetes` deployment is exposed. */
export interface DeploymentKubernetesIngressShape {
  /** The hostname the Ingress routes. */
  host: string;
  /**
   * The `ingressClassName` the cluster resolves. Required, because an Ingress with no
   * class is routed by whichever controller the cluster registered as the default -- a
   * property of the cluster rather than of this spec.
   */
  className: string;
  /**
   * The name of a `kubernetes.io/tls` Secret already in the cluster. A name, never
   * certificate material: the chart writes no secret, so the certificate lifecycle stays
   * with the customer.
   */
  tlsSecret?: string;
}

/**
 * Who has to sign off before a change lands, from spec 0.26.
 *
 * Change control, not runtime human-in-the-loop: this emits `infra/approvals.json` and
 * binds it to the plan workflow's GitHub `environment`, so the approval happens in the
 * repository's own review process. AID reads and writes no repository setting.
 */
export interface DeploymentApprovalsShape {
  /** The reviewers whose approval a production change needs. */
  require: string[];
  /** How many of them have to approve. */
  minApprovers: number;
  /** Named environments the policy applies to. Absent means every deployment of them. */
  environments?: string[];
}

/**
 * The registries a container image may be published to.
 *
 * The table itself lives in `@aid-framework/spec` (`registries.ts`), next to the schema
 * enum and the credential check it has to agree with; the IR re-exports it so generators
 * and the CLI have one import for the shape and its values.
 */
export {
  IMAGE_CREDENTIAL_FIELDS,
  IMAGE_REGISTRIES,
  IMAGE_REGISTRY_DESCRIPTORS,
  IMAGE_REGISTRY_FIELDS,
  type ImageCredentialField,
  type ImageRegistry,
  type ImageRegistryField,
  imageRegistry,
  type RegistryAuthKind,
  type RegistryDescriptor,
  type RegistryImageFields,
} from '@aid-framework/spec';

/** Where the image for a container deployment is published; there is one image per project. */
export interface DeploymentImageShape {
  registry: ImageRegistry;
  /**
   * Repository path under the registry, without the host: `acme/support-copilot`. On a
   * registry that nests images under a project, the project is already part of it.
   */
  name: string;
  /**
   * The host `docker login` and `docker push` address, when it is not the registry id: an
   * ECR host carries the account and the region. Absent when the two are the same, so a
   * `ghcr.io` or `docker.io` image serializes exactly as it did before a cloud registry
   * existed.
   */
  loginServer?: string;
  /**
   * The values the login step reads from the matrix, when the credential is per-account
   * rather than per-workflow. A release publishing to two ECR accounts therefore carries
   * a region and a role per matrix entry instead of one for the job.
   */
  loginFields?: Record<string, string>;
  /**
   * The repository secret holding the account name, for a `secret-pair` registry. Absent
   * on a `github-token` registry, which has no account to name.
   */
  usernameSecret?: string;
  /** The repository secret holding the access token, for a `secret-pair` registry. */
  tokenSecret?: string;
}

/**
 * The managed agent runtimes a container service may be deployed onto, from spec 0.13.
 *
 * Both run the image `target: container` already builds, which is why this is a
 * destination rather than a second generation path: the platform schedules, isolates and
 * addresses the process the app already is.
 */
export const AGENT_RUNTIME_PLATFORMS = ['aws-agentcore', 'gcp-agent-platform'] as const;

export type AgentRuntimePlatform = (typeof AGENT_RUNTIME_PLATFORMS)[number];

/**
 * The cloud each platform runs on. The platform's credentials are the deploy's
 * credentials, so a platform and `--cloud` that disagree are refused instead of deployed
 * unreachable; keeping the mapping here means the refusal and the plan cannot disagree.
 */
export const RUNTIME_CLOUDS: Readonly<Record<AgentRuntimePlatform, 'aws' | 'gcp'>> = {
  'aws-agentcore': 'aws',
  'gcp-agent-platform': 'gcp',
};

/** A managed agent runtime, with the defaults the runtime enforces already applied. */
export interface DeploymentRuntimeShape {
  platform: AgentRuntimePlatform;
  /** AgentCore Memory. `false` on every platform that cannot create one. */
  memory: { shortTerm: boolean };
  /** Session lifetime in minutes; 480 when the spec names none. */
  session: { ttlMinutes: number };
  /**
   * Id of a `GatewayShape` this runtime reaches over MCP, from spec 0.24. Present only on
   * `aws-agentcore`, because a gateway is an AWS resource; the platform injects its URL
   * into the environment and the emitted role may invoke that one gateway.
   */
  gateway?: string;
}

export interface DeploymentShape {
  id: string;
  target: DeploymentTarget;
  streaming: boolean;
  concurrency?: number;
  autoscale?: { min: number; max: number; metric: string };
  secrets: string[];
  env: { name: string; value?: string; secret?: boolean }[];
  /**
   * The cloud this deployment lands in, when the spec pins it (spec 0.25). Absent means
   * the spec did not decide, and the CLI's `--cloud` (or its `aws` default) still does --
   * which is why an absent value serializes exactly as it did before this key existed.
   */
  cloud?: SpecCloud;
  /**
   * The region the deployment is placed in, and the residency pin (spec 0.25). A
   * deployment scalar rather than a project one, because one project may place `prod` and
   * `dev` in different regions. Checked against `CLOUD_REGIONS[cloud]` by the profile gate.
   */
  region?: string;
  /** Where this deployment's audit record lands (spec 0.25). */
  audit?: DeploymentAuditShape;
  /**
   * The identity provider this deployment trusts (spec 0.26). A reference and not a
   * credential: the issuer URL and audience let the generated code reject a token that
   * was not minted for it, while the signing keys stay the customer's, in `business/`.
   */
  identity?: DeploymentIdentityShape;
  /** How the deployment is reachable and what it may reach (spec 0.26). */
  network?: DeploymentNetworkShape;
  /** Who has to sign off before a production change lands (spec 0.26). */
  approvals?: DeploymentApprovalsShape;
  /**
   * Where a `target: kubernetes` deployment lands on a cluster (spec 0.36). Present only
   * on that target, which `ir/kubernetes-block-misplaced` enforces on the way in; the
   * emitted Helm chart reads it as its values.
   */
  kubernetes?: DeploymentKubernetesShape;
  /**
   * Where a container image is published. Present only on a `target: container`
   * deployment, and only from spec 0.4. The registry is one of
   * `IMAGE_REGISTRY_DESCRIPTORS`, and a `secret-pair` registry carries the *names* of the
   * repository secrets the release workflow logs in with, never their values.
   */
  image?: DeploymentImageShape;
  /**
   * The managed agent runtime this container service runs on, from spec 0.13. Present
   * only on `target: container`: the platform runs the image that target builds, so the
   * compute module is replaced rather than paired with it.
   */
  runtime?: DeploymentRuntimeShape;
  /**
   * The pipeline a `target: batch` job runs, by id, from spec 0.5. A batch deployment
   * runs exactly one pipeline once to completion, and that pipeline declares
   * `trigger: { manual: true }` so no route contradicts it. Absent on every other
   * target, whose entrypoint is the request rather than the deployment.
   */
  pipeline?: string;
  traits: Trait[];
}

export interface IR {
  /** Semver of the IR format itself; independent of `specVersion`. */
  irVersion: string;
  specVersion: string;
  /**
   * The operating profile the document declared, or `standard` when it declared none.
   * Always present: the gates read one value instead of testing for absence, so a
   * document written before 0.25 and one that says `profile: standard` behave identically.
   */
  profile: Profile;
  project: ProjectShape;
  types: TypeShape[];
  models: ModelShape[];
  prompts: PromptShape[];
  tools: ToolShape[];
  retrievers: RetrieverShape[];
  knowledgeBases: KnowledgeBaseShape[];
  gateways: GatewayShape[];
  embeddings: EmbeddingShape[];
  stores: VectorStoreShape[];
  memory: MemoryShape[];
  agents: AgentShape[];
  /**
   * The project's durable run store, from spec 0.26. Absent when the document names none;
   * the build does not invent one, because a store is a deployment commitment (a database
   * to create, a connection string to hold) and not a default.
   */
  state?: AgentStateShape;
  pipelines: PipelineShape[];
  evals: EvalShape[];
  guardrails: GuardrailShape[];
  decisions: DecisionShape[];
  deployments: DeploymentShape[];
  observability: ObservabilityShape;
  runtime: RuntimeShape;
  /** Target capabilities the IR requires; derived from IR content by the gates. */
  requiredCapabilities: RequiredCapability[];
}

/** The IR's collection keys, i.e. every top-level key whose value is an array. */
export const IR_COLLECTIONS = [
  'types',
  'models',
  'prompts',
  'tools',
  'retrievers',
  'knowledgeBases',
  'gateways',
  'embeddings',
  'stores',
  'memory',
  'agents',
  'pipelines',
  'evals',
  'guardrails',
  'decisions',
  'deployments',
] as const;

export type IrCollection = (typeof IR_COLLECTIONS)[number];

/** Spec section -> IR collection, for every section that populates one. */
export const POPULATED_COLLECTION_BY_SECTION = {
  types: 'types',
  models: 'models',
  prompts: 'prompts',
  tools: 'tools',
  stores: 'stores',
  retrievers: 'retrievers',
  knowledgeBases: 'knowledgeBases',
  gateways: 'gateways',
  memory: 'memory',
  agents: 'agents',
  guardrails: 'guardrails',
  decisions: 'decisions',
  deployments: 'deployments',
  evals: 'evals',
  pipelines: 'pipelines',
} as const;

/**
 * IR collections with no spec section: present and populated by derivation rather
 * than declared. Embeddings come from the models that declare the `embeddings`
 * capability, so a spec never names one.
 */
export const IR_ONLY_COLLECTIONS = ['embeddings'] as const;

/**
 * Supported spec sections that do not become an IR collection. `specVersion`, `profile`,
 * `project`, `state` and `observability` map to an IR object; `overridable` maps to nothing at
 * all -- it states what an overlay may change, and an overlay is resolved into a document before
 * `buildIR` runs, so the resolved spec carries no trace of the block that shaped it.
 */
export const NON_COLLECTION_SECTIONS = [
  'specVersion',
  'profile',
  'project',
  'state',
  'observability',
  'overridable',
] as const;

/**
 * Providers the shipped runtime adapters can actually serve. The IR's `Provider`
 * union is wider on purpose: the spec may declare any of them, and the `normalize`
 * gate is what refuses one nothing can serve.
 */
export const SERVED_PROVIDERS = [
  'anthropic',
  'bedrock',
  'gemini',
  'google',
  'openai',
  'openai-compatible',
  'fake',
] as const;

/** Phase 0 defaults for the two IR objects that are not collections. */
export const DEFAULT_OBSERVABILITY: ObservabilityShape = { trace: true, redact: [] };

export const DEFAULT_RUNTIME: RuntimeShape = { controlFlow: 'plain-async' };

export const DEFAULT_MAX_CONTEXT_TOKENS = 128_000;
