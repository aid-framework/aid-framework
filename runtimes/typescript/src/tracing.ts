/**
 * OpenTelemetry GenAI tracing.
 *
 * The attribute spellings are the GenAI semantic conventions, not house names, so a
 * span this runtime emits lands in an existing dashboard without a translation
 * layer. The `aid.*` attributes are the additions the conventions have no opinion
 * about: which alias was asked for, what it cost, and which AID component produced it.
 *
 * The tracer is resolved from the global provider, so an application that never
 * configures one gets a no-op tracer and no cost. That matters: a runtime that
 * demanded a tracer would make tracing a precondition for calling a model.
 *
 * Every span goes through `startRuntimeSpan`, which keeps the OpenTelemetry context
 * and the local JSONL sink's ids in step -- the record uses the span's own ids when a
 * provider is installed, and generates W3C-shaped ids once at the root otherwise.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import {
  type Attributes,
  type Context,
  context,
  createTraceState,
  isSpanContextValid,
  ROOT_CONTEXT,
  type Span,
  type SpanAttributeValue,
  type SpanContext,
  SpanKind,
  type SpanOptions,
  type SpanStatus,
  SpanStatusCode,
  TraceFlags,
  type Tracer,
  trace,
} from '@opentelemetry/api';
import { currentTraceIds, wrapSpan } from './local-trace.js';

/** Active span contexts, independent of whether a host registered OTel context storage. */
const activeSpans = new AsyncLocalStorage<readonly SpanContext[]>();
const activeSpanObjects = new AsyncLocalStorage<readonly Span[]>();

/** The innermost runtime span active in this async chain, if any. */
export function currentSpan(): Span | undefined {
  return activeSpanObjects.getStore()?.at(-1) ?? trace.getActiveSpan();
}

/** The operation name the chat completion span carries. */
export const GEN_AI_OPERATION_CHAT = 'chat';
export const GEN_AI_OPERATION_INVOKE_AGENT = 'invoke_agent';
export const GEN_AI_OPERATION_EXECUTE_TOOL = 'execute_tool';
export const GEN_AI_OPERATION_RETRIEVE = 'retrieve';
export const GEN_AI_OPERATION_INVOKE_PIPELINE = 'invoke_pipeline';

/** Semantic-convention and aid.* attribute names, keyed by their short name. */
export const ATTRIBUTES = {
  system: 'gen_ai.system',
  operation: 'gen_ai.operation.name',
  requestModel: 'gen_ai.request.model',
  requestTemperature: 'gen_ai.request.temperature',
  requestMaxTokens: 'gen_ai.request.max_tokens',
  responseModel: 'gen_ai.response.model',
  responseFinishReasons: 'gen_ai.response.finish_reasons',
  inputTokens: 'gen_ai.usage.input_tokens',
  outputTokens: 'gen_ai.usage.output_tokens',
  agentName: 'gen_ai.agent.name',
  agentStandardId: 'gen_ai.agent.id',
  toolName: 'gen_ai.tool.name',
  toolCallId: 'gen_ai.tool.call.id',
  inputMessages: 'gen_ai.input.messages',
  outputMessages: 'gen_ai.output.messages',
  httpMethod: 'http.request.method',
  httpRoute: 'http.route',
  httpStatus: 'http.response.status_code',
  alias: 'aid.model.alias',
  costUsd: 'aid.cost.usd',
  attempts: 'aid.gateway.attempts',
  toolNames: 'aid.tool.names',
  toolStatus: 'aid.tool.status',
  pipelineId: 'aid.pipeline.id',
  pipelineStep: 'aid.pipeline.step',
  pipelineStopReason: 'aid.pipeline.stop_reason',
  pipelineStatus: 'aid.pipeline.status',
  retrieverId: 'aid.retriever.id',
  retrievalTopK: 'aid.retrieval.top_k',
  retrievalItems: 'aid.retrieval.items',
  retrievalDocIds: 'aid.retrieval.doc_ids',
  agentId: 'aid.agent.id',
  agentEngine: 'aid.agent.engine',
  agentSteps: 'aid.agent.steps',
  agentStatus: 'aid.agent.status',
  agentTransferTo: 'aid.agent.transfer.to',
  agentDelegateTo: 'aid.agent.delegate.to',
  agentBudgetDegraded: 'aid.agent.budget.degraded',
  agentBudgetFrom: 'aid.agent.budget.from',
  agentBudgetTo: 'aid.agent.budget.to',
  hitlChannel: 'aid.hitl.channel',
  hitlWhen: 'aid.hitl.when',
  hitlDecision: 'aid.hitl.decision',
  hitlStep: 'aid.hitl.step',
  hitlPhase: 'aid.hitl.phase',
  memoryScope: 'aid.memory.scope',
  memoryEntries: 'aid.memory.entries',
  memoryTokens: 'aid.memory.tokens',
  guardrailId: 'aid.guardrail.id',
  guardrailStage: 'aid.guardrail.stage',
  guardrailAction: 'aid.guardrail.action',
  guardrailPolicies: 'aid.guardrail.policies',
  inputText: 'aid.input.text',
  outputText: 'aid.output.text',
  contentTruncated: 'aid.content.truncated',
  contentTruncatedFields: 'aid.content.truncated.fields',
} as const;

/** The environment variable that opts in to recording prompt and completion text. */
export const CONTENT_ENV = 'AID_TRACE_CONTENT';

/** Longest payload fragment one span records. */
export const MAX_CONTENT_CHARS = 4000;

/** The content policies spec 0.41+ may declare. There is no raw mode. */
export const CONTENT_MODES = ['none', 'redacted'] as const;

export type ContentPolicy = (typeof CONTENT_MODES)[number];

/** Compatibility default and hard cap for `observability.contentMaxChars`. */
export const DEFAULT_CONTENT_MAX_CHARS = MAX_CONTENT_CHARS;
export const MAX_CONTENT_MAX_CHARS = 64000;

// `null` preserves pre-0.41 environment behavior (AID_TRACE_CONTENT); a declared policy
// is authoritative and the environment cannot widen it.
let contentPolicy: ContentPolicy | null = null;
let contentLimit = MAX_CONTENT_CHARS;

export interface ContentPolicyOptions {
  readonly content?: ContentPolicy | null;
  readonly maxChars?: number | null;
}

/**
 * Apply the document's `observability.content` policy to every capture path.
 *
 * `content: null` restores the pre-0.41 environment switch. A declared `none` or
 * `redacted` is authoritative: `AID_TRACE_CONTENT` cannot widen a metadata-only document,
 * and a redacted document does not need the switch. `maxChars` is bounded by
 * `MAX_CONTENT_MAX_CHARS`.
 */
export function configureContentPolicy(options: ContentPolicyOptions = {}): void {
  const content = options.content ?? null;
  if (content !== null && !(CONTENT_MODES as readonly string[]).includes(content)) {
    throw new Error(`observability.content must be one of ${CONTENT_MODES.join(', ')}`);
  }
  let limit = content === 'redacted' ? DEFAULT_CONTENT_MAX_CHARS : MAX_CONTENT_CHARS;
  if (options.maxChars !== undefined && options.maxChars !== null) {
    const maxChars = options.maxChars;
    if (!Number.isInteger(maxChars) || maxChars < 1 || maxChars > MAX_CONTENT_MAX_CHARS) {
      throw new Error(
        `observability.contentMaxChars must be an integer between 1 and ${MAX_CONTENT_MAX_CHARS}`,
      );
    }
    limit = maxChars;
  }
  contentPolicy = content;
  contentLimit = limit;
}

/** The default tracer name, matching the reference runtime. */
export const DEFAULT_TRACER_NAME = 'aid_runtime';

/** A started span plus its idempotent end operation. */
export interface RuntimeSpanHandle {
  readonly span: Span;
  readonly recordExceptions: boolean;
  end(): void;
}

export interface RuntimeSpanOptions {
  readonly kind?: SpanKind;
  readonly attributes?: Attributes;
  readonly tracer?: Tracer;
  readonly tracerName?: string;
  readonly traceparent?: string;
  readonly tracestate?: string;
  /** Record a thrown exception once on the span. Defaults to true. */
  readonly recordExceptions?: boolean;
}

/** Everything a chat span may record. Unset members are omitted entirely. */
export interface LlmSpanOptions {
  readonly operation?: string;
  readonly model: string;
  readonly system?: string;
  readonly requestTemperature?: number;
  readonly requestMaxTokens?: number;
  readonly responseModel?: string;
  readonly responseFinishReasons?: readonly string[];
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly alias?: string;
  readonly costUsd?: number;
  readonly attempts?: number;
  readonly toolNames?: readonly string[];
  readonly tracerName?: string;
  readonly tracer?: Tracer;
}

/** Resolve a tracer from the global provider. */
export function getTracer(name = DEFAULT_TRACER_NAME): Tracer {
  return trace.getTracer(name);
}

function kindName(kind: SpanKind): string {
  switch (kind) {
    case SpanKind.SERVER:
      return 'SERVER';
    case SpanKind.CLIENT:
      return 'CLIENT';
    case SpanKind.PRODUCER:
      return 'PRODUCER';
    case SpanKind.CONSUMER:
      return 'CONSUMER';
    default:
      return 'INTERNAL';
  }
}

/** Parse a W3C traceparent header, returning nothing for an invalid or zero value. */
export function parseTraceparent(
  traceparent: string | undefined,
): { traceId: string; spanId: string; traceFlags: number } | undefined {
  if (traceparent === undefined) return undefined;
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(
    traceparent.trim().toLowerCase(),
  );
  if (match === null) return undefined;
  const [, traceId, spanId, flags] = match;
  if (traceId === undefined || spanId === undefined || flags === undefined) return undefined;
  if (!/[^0]/.test(traceId) || !/[^0]/.test(spanId)) return undefined;
  return { traceId, spanId, traceFlags: Number.parseInt(flags, 16) & 1 };
}

function remoteContext(
  header: {
    traceId: string;
    spanId: string;
    traceFlags: number;
  },
  tracestate: string | undefined,
): Context {
  const spanContext: SpanContext = {
    traceId: header.traceId,
    spanId: header.spanId,
    traceFlags: header.traceFlags === 0 ? 0 : TraceFlags.SAMPLED,
    isRemote: true,
    ...(tracestate === undefined || tracestate.trim() === ''
      ? {}
      : { traceState: createTraceState(tracestate) }),
  };
  return trace.setSpanContext(context.active(), spanContext);
}

/**
 * Begin a span in both the OTel context and the local JSONL sink.
 *
 * A valid incoming `traceparent` becomes the parent so a request through a gateway or
 * another service stays in one trace. Without a provider the root generates W3C-shaped ids
 * once and children inherit them through the local trace context.
 */
export function startRuntimeSpan(
  name: string,
  options: RuntimeSpanOptions = {},
): RuntimeSpanHandle {
  const kind = options.kind ?? SpanKind.INTERNAL;
  const initial = options.attributes ?? {};
  const tracer = options.tracer ?? getTracer(options.tracerName ?? DEFAULT_TRACER_NAME);
  const remote = parseTraceparent(options.traceparent);

  let parentContext: Context | undefined;
  let parentTraceId: string | undefined;
  let parentSpanId: string | undefined;
  if (remote !== undefined) {
    parentContext = remoteContext(remote, options.tracestate);
    parentTraceId = remote.traceId;
    parentSpanId = remote.spanId;
  } else {
    const otelActive = trace.getActiveSpan()?.spanContext();
    const localActive = activeSpans.getStore()?.at(-1);
    const active =
      otelActive !== undefined && isSpanContextValid(otelActive) ? otelActive : localActive;
    if (active !== undefined && isSpanContextValid(active)) {
      parentTraceId = active.traceId.padStart(32, '0');
      parentSpanId = active.spanId.padStart(16, '0');
      parentContext = trace.setSpanContext(ROOT_CONTEXT, {
        traceId: parentTraceId,
        spanId: parentSpanId,
        traceFlags: TraceFlags.SAMPLED,
        isRemote: false,
      });
    } else {
      const local = currentTraceIds();
      if (local !== undefined) {
        parentTraceId = local.traceId;
        parentSpanId = local.spanId;
        parentContext = trace.setSpanContext(ROOT_CONTEXT, {
          traceId: local.traceId,
          spanId: local.spanId,
          traceFlags: TraceFlags.SAMPLED,
          isRemote: false,
        });
      }
    }
  }

  const spanOptions: SpanOptions = { kind, attributes: initial };
  const nativeSpan = tracer.startSpan(name, spanOptions, parentContext ?? ROOT_CONTEXT);
  const wrapped = wrapSpan(nativeSpan, {
    name,
    kind: kindName(kind),
    attributes: initial,
    ...(parentTraceId === undefined ? {} : { parentTraceId }),
    ...(parentSpanId === undefined ? {} : { parentSpanId }),
  });
  let ended = false;
  return {
    span: wrapped,
    recordExceptions: options.recordExceptions ?? true,
    end() {
      if (ended) return;
      ended = true;
      wrapped.end();
    },
  };
}

function runWithActiveSpan<T>(
  handle: RuntimeSpanHandle,
  body: (span: Span) => T | Promise<T>,
): T | Promise<T> {
  const activeContext = trace.setSpan(context.active(), handle.span);
  const stack = activeSpans.getStore() ?? [];
  const spanContext = handle.span.spanContext();
  const nextStack = [...stack, spanContext];
  const objectStack = [...(activeSpanObjects.getStore() ?? []), handle.span];
  return activeSpans.run(nextStack, () =>
    activeSpanObjects.run(objectStack, () => context.with(activeContext, () => body(handle.span))),
  );
}

/** Run `body` with the span active, recording an exception once on throw. */
export async function withRuntimeSpan<T>(
  handle: RuntimeSpanHandle,
  body: (span: Span) => T | Promise<T>,
): Promise<T> {
  try {
    return await runWithActiveSpan(handle, body);
  } catch (error) {
    if (handle.recordExceptions) recordException(handle.span, error);
    throw error;
  } finally {
    handle.end();
  }
}

/**
 * Run `body` with the span active without ending it.
 *
 * A streamed response outlives the handler call that created it: the server span has to
 * cover every pull of the stream and end only when the stream closes, errors or is
 * cancelled. The generated SSE route uses this to resume the request's context around
 * each read, so model spans created while streaming are children of the server span.
 */
export function withActiveSpanContext<T>(
  handle: RuntimeSpanHandle,
  body: () => T | Promise<T>,
): Promise<T> {
  return Promise.resolve(runWithActiveSpan(handle, () => body()));
}

/**
 * Keep a span open across an async iterable and end it when the iteration finishes.
 *
 * Each `next` runs inside the span's context, so a lazily-started generator (the gateway
 * stream is one) creates its model span as a child of the request's server span. A
 * consumer that stops early triggers the iterator's `return`, which cancels the upstream
 * producer and still ends the span exactly once.
 */
export async function* withSpanAsyncIterable<T>(
  handle: RuntimeSpanHandle,
  source: AsyncIterable<T>,
): AsyncIterableIterator<T> {
  const iterator = source[Symbol.asyncIterator]();
  let finished = false;
  try {
    while (true) {
      const next = await withActiveSpanContext(handle, () => iterator.next());
      if (next.done === true) {
        finished = true;
        return;
      }
      yield next.value;
    }
  } catch (error) {
    if (handle.recordExceptions) recordException(handle.span, error);
    throw error;
  } finally {
    if (!finished) {
      try {
        await withActiveSpanContext(handle, async () => {
          await iterator.return?.(undefined);
        });
      } catch {
        // Cancellation is best effort; the request's span still ends below.
      }
    }
    handle.end();
  }
}

/** Start and run a span around `body`. */
export async function withSpan<T>(
  name: string,
  options: RuntimeSpanOptions,
  body: (span: Span) => T | Promise<T>,
): Promise<T> {
  return withRuntimeSpan(startRuntimeSpan(name, options), body);
}

/** Start an INTERNAL span for one agent's turn. */
export function agentSpan(
  agentId: string,
  engine: string,
  options: { readonly tracerName?: string; readonly tracer?: Tracer } = {},
): RuntimeSpanHandle {
  return startRuntimeSpan(`invoke_agent ${agentId}`, {
    kind: SpanKind.INTERNAL,
    ...options,
    attributes: {
      [ATTRIBUTES.operation]: GEN_AI_OPERATION_INVOKE_AGENT,
      [ATTRIBUTES.agentName]: agentId,
      [ATTRIBUTES.agentStandardId]: agentId,
      [ATTRIBUTES.agentId]: agentId,
      [ATTRIBUTES.agentEngine]: engine,
    },
  });
}

/** Start the INTERNAL root span for one pipeline run. */
export function pipelineSpan(
  pipelineId: string,
  options: { readonly tracerName?: string; readonly tracer?: Tracer } = {},
): RuntimeSpanHandle {
  return startRuntimeSpan(`invoke_pipeline ${pipelineId}`, {
    kind: SpanKind.INTERNAL,
    ...options,
    attributes: {
      [ATTRIBUTES.operation]: GEN_AI_OPERATION_INVOKE_PIPELINE,
      [ATTRIBUTES.pipelineId]: pipelineId,
    },
  });
}

/** Start a CLIENT span for one tool execution. */
export function toolSpan(
  toolName: string,
  options: {
    readonly callId?: string;
    readonly tracerName?: string;
    readonly tracer?: Tracer;
  } = {},
): RuntimeSpanHandle {
  const attributes: Record<string, SpanAttributeValue> = {
    [ATTRIBUTES.operation]: GEN_AI_OPERATION_EXECUTE_TOOL,
    [ATTRIBUTES.toolName]: toolName,
  };
  if (options.callId !== undefined) attributes[ATTRIBUTES.toolCallId] = options.callId;
  return startRuntimeSpan(`execute_tool ${toolName}`, {
    kind: SpanKind.CLIENT,
    ...(options.tracer === undefined ? {} : { tracer: options.tracer }),
    ...(options.tracerName === undefined ? {} : { tracerName: options.tracerName }),
    attributes,
  });
}

/** Start a CLIENT span for one retriever call. */
export function retrievalSpan(
  retrieverId: string,
  options: {
    readonly topK?: number;
    readonly tracerName?: string;
    readonly tracer?: Tracer;
  } = {},
): RuntimeSpanHandle {
  const attributes: Record<string, SpanAttributeValue> = {
    [ATTRIBUTES.operation]: GEN_AI_OPERATION_RETRIEVE,
    [ATTRIBUTES.retrieverId]: retrieverId,
  };
  if (options.topK !== undefined) attributes[ATTRIBUTES.retrievalTopK] = options.topK;
  return startRuntimeSpan(`retrieve ${retrieverId}`, {
    kind: SpanKind.CLIENT,
    ...(options.tracer === undefined ? {} : { tracer: options.tracer }),
    ...(options.tracerName === undefined ? {} : { tracerName: options.tracerName }),
    attributes,
  });
}

/** Start the SERVER span for one inbound HTTP request. */
export function serverSpan(
  method: string,
  route: string,
  options: {
    readonly traceparent?: string | undefined;
    readonly tracestate?: string | undefined;
    readonly tracerName?: string;
    readonly tracer?: Tracer;
  } = {},
): RuntimeSpanHandle {
  const upper = method.toUpperCase();
  return startRuntimeSpan(`${upper} ${route}`, {
    kind: SpanKind.SERVER,
    ...(options.traceparent === undefined ? {} : { traceparent: options.traceparent }),
    ...(options.tracestate === undefined ? {} : { tracestate: options.tracestate }),
    ...(options.tracer === undefined ? {} : { tracer: options.tracer }),
    ...(options.tracerName === undefined ? {} : { tracerName: options.tracerName }),
    attributes: {
      [ATTRIBUTES.httpMethod]: upper,
      [ATTRIBUTES.httpRoute]: route,
    },
  });
}

/** Run `body` inside a SERVER span, recording status and errors. */
export async function withServerSpan<T>(
  method: string,
  route: string,
  options: {
    readonly traceparent?: string | undefined;
    readonly tracestate?: string | undefined;
  },
  body: (span: Span) => T | Promise<T>,
): Promise<T> {
  return withRuntimeSpan(serverSpan(method, route, options), body);
}

/** Turn span options into OTel attributes. */
export function spanAttributes(options: LlmSpanOptions): Attributes {
  const attributes: Record<string, string | number | string[]> = {};
  const operation = options.operation ?? GEN_AI_OPERATION_CHAT;
  attributes[ATTRIBUTES.operation] = operation;
  attributes[ATTRIBUTES.requestModel] = options.model;
  if (options.system !== undefined) attributes[ATTRIBUTES.system] = options.system;
  if (options.requestTemperature !== undefined) {
    attributes[ATTRIBUTES.requestTemperature] = options.requestTemperature;
  }
  if (options.requestMaxTokens !== undefined) {
    attributes[ATTRIBUTES.requestMaxTokens] = options.requestMaxTokens;
  }
  if (options.responseModel !== undefined) {
    attributes[ATTRIBUTES.responseModel] = options.responseModel;
  }
  if (options.responseFinishReasons !== undefined) {
    attributes[ATTRIBUTES.responseFinishReasons] = [...options.responseFinishReasons];
  }
  if (options.inputTokens !== undefined) attributes[ATTRIBUTES.inputTokens] = options.inputTokens;
  if (options.outputTokens !== undefined)
    attributes[ATTRIBUTES.outputTokens] = options.outputTokens;
  if (options.alias !== undefined) attributes[ATTRIBUTES.alias] = options.alias;
  if (options.costUsd !== undefined) attributes[ATTRIBUTES.costUsd] = options.costUsd;
  if (options.attempts !== undefined) attributes[ATTRIBUTES.attempts] = options.attempts;
  if (options.toolNames !== undefined) attributes[ATTRIBUTES.toolNames] = [...options.toolNames];
  return attributes;
}

/** The name a chat span carries: `"{operation} {model}"`. */
export function spanName(options: LlmSpanOptions): string {
  return `${options.operation ?? GEN_AI_OPERATION_CHAT} ${options.model}`;
}

/** A started chat span plus the operations that end it. */
export interface LlmSpanHandle {
  readonly span: Span;
  /** Record usage on an already-started span. */
  recordUsage(inputTokens: number, outputTokens: number): void;
  /** Record cost. Does not touch the alias attribute. */
  recordCost(costUsd: number): void;
  /** Record an exception once, and mark the span failed. */
  recordException(error: unknown): void;
  /** End the span. Idempotent. */
  end(): void;
}

/** Start a chat span with the standard attributes applied. */
export function llmSpan(options: LlmSpanOptions): LlmSpanHandle {
  const name = spanName(options);
  const attributes = spanAttributes(options);
  const handle = startRuntimeSpan(name, {
    kind: SpanKind.CLIENT,
    attributes,
    ...(options.tracer === undefined ? {} : { tracer: options.tracer }),
    ...(options.tracerName === undefined ? {} : { tracerName: options.tracerName }),
  });
  const span = handle.span;
  return {
    span,
    recordUsage(inputTokens, outputTokens) {
      span.setAttribute(ATTRIBUTES.inputTokens, inputTokens);
      span.setAttribute(ATTRIBUTES.outputTokens, outputTokens);
    },
    recordCost(costUsd) {
      span.setAttribute(ATTRIBUTES.costUsd, costUsd);
    },
    recordException(error) {
      recordException(span, error);
    },
    end() {
      handle.end();
    },
  };
}

/**
 * Run `body` inside a chat span, recording an exception and marking it failed on throw.
 */
export async function withLlmSpan<T>(
  options: LlmSpanOptions,
  body: (handle: LlmSpanHandle) => Promise<T>,
): Promise<T> {
  const handle = llmSpan(options);
  const activeContext = trace.setSpan(context.active(), handle.span);
  const stack = activeSpans.getStore() ?? [];
  const nextStack = [...stack, handle.span.spanContext()];
  const objectStack = [...(activeSpanObjects.getStore() ?? []), handle.span];
  try {
    return await activeSpans.run(nextStack, () =>
      activeSpanObjects.run(objectStack, () => context.with(activeContext, () => body(handle))),
    );
  } catch (error) {
    handle.recordException(error);
    throw error;
  } finally {
    handle.end();
  }
}

/** Record usage on an existing span. */
export function recordUsage(span: Span, inputTokens: number, outputTokens: number): void {
  span.setAttribute(ATTRIBUTES.inputTokens, inputTokens);
  span.setAttribute(ATTRIBUTES.outputTokens, outputTokens);
}

/** Record cost on an existing span, optionally setting the served model alias. */
export function recordCost(span: Span, costUsd: number, alias?: string): void {
  span.setAttribute(ATTRIBUTES.costUsd, costUsd);
  if (alias !== undefined) span.setAttribute(ATTRIBUTES.alias, alias);
}

/** Record an exception once and mark the span failed. */
export function recordException(span: Span, error: unknown): void {
  const asError =
    error instanceof Error ? error : new Error(typeof error === 'string' ? error : String(error));
  span.recordException(asError);
  span.setStatus({ code: SpanStatusCode.ERROR, message: asError.message });
}

/** Build an attribute bag from arbitrary named values, passing unknown keys through. */
export function aidAttributes(values: Readonly<Record<string, string | number | boolean>>): {
  [key: string]: string | number | boolean;
} {
  return { ...values };
}

/** Whether payload capture is requested by the legacy environment switch. */
export function contentCaptureEnabled(): boolean {
  if (contentPolicy === 'none') return false;
  if (contentPolicy === 'redacted') return true;
  return ['1', 'true', 'yes', 'on'].includes((process.env[CONTENT_ENV] ?? '').trim().toLowerCase());
}

function messageParts(text: string, role: string): Record<string, unknown>[] {
  return [{ role, parts: [{ type: 'text', content: text }] }];
}

/**
 * Attach prompt and completion text only when content capture is enabled.
 *
 * Truncation is explicit via `aid.content.truncated` and its field list; the standard
 * GenAI message attributes sit beside the legacy `aid.*` text keys so OTLP backends can
 * display the payload.
 */
export function recordContent(
  span: Span,
  content: { readonly inputText?: string; readonly outputText?: string },
): void {
  if (!contentCaptureEnabled()) return;
  const limit = contentLimit;
  const truncatedFields: string[] = [];
  const fields = [
    ['input', content.inputText, 'user', ATTRIBUTES.inputText, ATTRIBUTES.inputMessages, 'prompt'],
    [
      'output',
      content.outputText,
      'assistant',
      ATTRIBUTES.outputText,
      ATTRIBUTES.outputMessages,
      'completion',
    ],
  ] as const;
  for (const [field, value, role, textKey, messagesKey, legacy] of fields) {
    if (value === undefined || value.trim() === '') continue;
    const bounded = value.slice(0, limit);
    if (value.length > limit) truncatedFields.push(field);
    span.setAttribute(textKey, bounded);
    span.setAttribute(messagesKey, messageParts(bounded, role) as unknown as SpanAttributeValue);
    span.setAttribute(`gen_ai.${legacy}.0.role`, role);
    span.setAttribute(`gen_ai.${legacy}.0.content`, bounded);
  }
  if (truncatedFields.length > 0) {
    span.setAttribute(ATTRIBUTES.contentTruncated, true);
    span.setAttribute(ATTRIBUTES.contentTruncatedFields, truncatedFields);
  }
}

/** Record one human-in-the-loop pause or resume as an `aid.hitl` event. */
export function recordHitl(
  span: Span,
  event: {
    readonly phase: 'pause' | 'resume';
    readonly channel?: string;
    readonly decision?: string;
    readonly when?: string;
    readonly step?: number;
  },
): void {
  const attributes: Record<string, string | number> = {
    [ATTRIBUTES.hitlPhase]: event.phase,
    [ATTRIBUTES.hitlChannel]: event.channel ?? '',
  };
  if (event.when !== undefined) attributes[ATTRIBUTES.hitlWhen] = event.when;
  if (event.decision !== undefined) attributes[ATTRIBUTES.hitlDecision] = event.decision;
  if (event.step !== undefined) attributes[ATTRIBUTES.hitlStep] = event.step;
  span.addEvent('aid.hitl', attributes);
}

/** Record one guardrail hit as an `aid.guardrail` event. */
export function recordGuardrail(
  span: Span,
  record: {
    readonly guardrail: string;
    readonly stage: string;
    readonly action: string;
    readonly policies: readonly string[];
  },
): void {
  span.addEvent('aid.guardrail', {
    [ATTRIBUTES.guardrailId]: record.guardrail,
    [ATTRIBUTES.guardrailStage]: record.stage,
    [ATTRIBUTES.guardrailAction]: record.action,
    [ATTRIBUTES.guardrailPolicies]: record.policies.join(','),
  });
}

/** Record an aid.* attribute by short key, skipping undefined. */
export function recordAidAttribute(
  span: Span,
  key: keyof typeof ATTRIBUTES,
  value: SpanAttributeValue | undefined,
): void {
  if (value === undefined) return;
  span.setAttribute(ATTRIBUTES[key], value);
}

/** W3C propagation headers for an outbound request made inside an active span. */
export function outgoingTraceHeaders(): Record<string, string> {
  const otelActive = trace.getActiveSpan()?.spanContext();
  const active =
    otelActive !== undefined && isSpanContextValid(otelActive)
      ? otelActive
      : activeSpans.getStore()?.at(-1);
  if (active !== undefined && isSpanContextValid(active)) {
    const flags = (active.traceFlags & TraceFlags.SAMPLED) !== 0 ? '01' : '00';
    const headers: Record<string, string> = {
      traceparent: `00-${active.traceId.padStart(32, '0')}-${active.spanId.padStart(16, '0')}-${flags}`,
    };
    const state = active.traceState?.serialize();
    if (state !== undefined && state !== '') headers.tracestate = state;
    return headers;
  }
  const local = currentTraceIds();
  if (local === undefined) return {};
  return { traceparent: `00-${local.traceId}-${local.spanId}-01` };
}

/** Read a status code title, used by tests and health reporting. */
export function statusCodeName(code: number): string {
  if (code === SpanStatusCode.ERROR) return 'ERROR';
  if (code === SpanStatusCode.OK) return 'OK';
  return 'UNSET';
}

/** Type guard for a status object, kept exported for callers building span proxies. */
export function isSpanStatus(value: unknown): value is SpanStatus {
  return typeof value === 'object' && value !== null && 'code' in value;
}
