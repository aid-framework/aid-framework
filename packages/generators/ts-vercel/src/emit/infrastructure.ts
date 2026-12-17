/**
 * `generated/gateway/models.ts`, `generated/gateway/index.ts`, `generated/deps.ts` and
 * `generated/observability.ts`.
 *
 * The gateway is the seam every generated app is testable through: `deps.ts` resolves a
 * singleton that a test (or the example's fake gateway) replaces wholesale, and the
 * model table is plain data so a cost or capability change is a one-line diff.
 */

import type { IR, ModelShape } from '@aid-framework/ir';
import {
  literal,
  modelCapabilities,
  propertyKey,
  providerAdapter,
  stringLiteral,
} from '../names.js';
import { hasAgents } from './agents.js';
import { type EmittedFile, generated, paths } from './file.js';
import {
  type Entry,
  type ImportName,
  importStatement,
  lines,
  localExportStatement,
  moduleText,
  objectLiteral,
  tsValue,
} from './text.js';

const RUNTIME = '@aid-framework/runtime';

function costExpression(model: ModelShape): string {
  const profile = model.costProfile;
  const input = profile === undefined ? 0 : profile.inputPerMTok / 1000;
  const output = profile === undefined ? 0 : profile.outputPerMTok / 1000;
  return `new CostProfile({ inputPer1kUsd: ${literal(input)}, outputPer1kUsd: ${literal(output)} })`;
}

function modelExpression(model: ModelShape): string {
  const { advertised } = modelCapabilities(providerAdapter(model.provider), model.capabilities);
  const capabilities =
    advertised.length === 0
      ? '[]'
      : `[${advertised.map((capability) => stringLiteral(capability)).join(', ')}] as const`;
  const fields: Entry[] = [
    ['name', stringLiteral(model.modelId)],
    ['provider', stringLiteral(model.provider)],
    ['cost', costExpression(model)],
    ['contextWindow', literal(model.limits.contextTokens)],
    ['maxOutputTokens', literal(model.limits.maxOutputTokens ?? model.params.maxTokens ?? 1024)],
    ['capabilities', capabilities],
  ];
  return `new ModelSpec(${objectLiteral(fields, '  ')})`;
}

export function emitGatewayModels(ir: IR): EmittedFile {
  const aliases = ir.models
    .map((model) => `  ${propertyKey(model.id)}: ${modelExpression(model)},`)
    .join('\n');
  const fallbacks = ir.models
    .filter((model) => model.fallbacks.length > 0)
    .map(
      (model) => `  ${propertyKey(model.id)}: [${model.fallbacks.map(stringLiteral).join(', ')}],`,
    )
    .join('\n');

  const providers = ir.models
    .filter((model) => providerAdapter(model.provider) !== undefined)
    .map((model) => {
      const adapter = providerAdapter(model.provider);
      const name = stringLiteral(model.provider);
      if (adapter === 'FakeProvider') return `    fake: new FakeProvider(),`;
      if (adapter === 'BedrockProvider') {
        // Converse credentials come from the execution role, never from a spec-named
        // variable, so a `keyedProvider` form here would be a credential the app never uses.
        return `    ${propertyKey(model.provider)}: new BedrockProvider({ name: ${name} }),`;
      }
      if (adapter === 'VertexProvider') {
        // Vertex takes a short-lived bearer token from the environment or the metadata
        // server; there is no spec-named API key to read.
        return `    ${propertyKey(model.provider)}: new VertexProvider({ name: ${name} }),`;
      }
      if (adapter === 'GeminiProvider') {
        if (model.apiKeyEnv === undefined) {
          return `    ${propertyKey(model.provider)}: new GeminiProvider({ name: ${name} }),`;
        }
        return `    ${propertyKey(model.provider)}: keyedGeminiProvider(${name}, ${stringLiteral(
          model.apiKeyEnv,
        )}),`;
      }
      if (adapter === 'AnthropicProvider') {
        if (model.apiKeyEnv === undefined) {
          return `    ${propertyKey(model.provider)}: new AnthropicProvider({ name: ${name} }),`;
        }
        return `    ${propertyKey(model.provider)}: keyedAnthropicProvider(${name}, ${stringLiteral(
          model.apiKeyEnv,
        )}),`;
      }
      const apiKey = model.apiKeyEnv;
      if (apiKey === undefined) {
        return `    ${propertyKey(model.provider)}: new OpenAICompatibleProvider({ name: ${name} }),`;
      }
      return `    ${propertyKey(model.provider)}: keyedProvider(${name}, ${stringLiteral(apiKey)}),`;
    });

  const adapters = new Set(
    ir.models.map((model) => providerAdapter(model.provider)).filter((adapter) => adapter),
  );
  const needsKeyed = providers.some((line) => line.includes('keyedProvider('));
  const needsKeyedAnthropic = providers.some((line) => line.includes('keyedAnthropicProvider('));
  const needsKeyedGemini = providers.some((line) => line.includes('keyedGeminiProvider('));

  const imports: ImportName[] = [];
  // `costExpression` gives every model a `CostProfile`, so the import is live exactly when
  // the spec declares one.
  if (ir.models.length > 0) imports.push({ name: 'CostProfile', type: false });
  if (adapters.has('AnthropicProvider')) imports.push({ name: 'AnthropicProvider', type: false });
  if (adapters.has('BedrockProvider')) imports.push({ name: 'BedrockProvider', type: false });
  if (adapters.has('GeminiProvider')) imports.push({ name: 'GeminiProvider', type: false });
  if (adapters.has('VertexProvider')) imports.push({ name: 'VertexProvider', type: false });
  if (adapters.has('FakeProvider')) imports.push({ name: 'FakeProvider', type: false });
  // The `keyedProvider` helper below spells the class in its signature and body, so the
  // emitted provider lines alone do not say whether the import is live.
  if (needsKeyed || providers.some((line) => line.includes('new OpenAICompatibleProvider'))) {
    imports.push({ name: 'OpenAICompatibleProvider', type: false });
  }
  imports.push({ name: 'ModelSpec', type: false }, { name: 'Provider', type: true });
  const header = importStatement(RUNTIME, imports);

  const body = [
    ...(needsKeyed
      ? [
          '/**',
          ' * An adapter whose credential comes from the environment variable the spec named.',
          ' * The option is omitted rather than set to `undefined` when the variable is unset,',
          ' * so the provider fails at call time with its own message instead of at import time.',
          ' */',
          'function keyedProvider(name: string, apiKeyEnv: string): OpenAICompatibleProvider {',
          '  const apiKey = process.env[apiKeyEnv];',
          '  return new OpenAICompatibleProvider(apiKey === undefined ? { name } : { name, apiKey });',
          '}',
          '',
        ]
      : []),
    ...(needsKeyedAnthropic
      ? [
          '/** The same rule as `keyedProvider`, for the Messages adapter. */',
          'function keyedAnthropicProvider(name: string, apiKeyEnv: string): AnthropicProvider {',
          '  const apiKey = process.env[apiKeyEnv];',
          '  return new AnthropicProvider(apiKey === undefined ? { name } : { name, apiKey });',
          '}',
          '',
        ]
      : []),
    ...(needsKeyedGemini
      ? [
          '/** The same rule as `keyedProvider`, for the Gemini API adapter. */',
          'function keyedGeminiProvider(name: string, apiKeyEnv: string): GeminiProvider {',
          '  const apiKey = process.env[apiKeyEnv];',
          '  return new GeminiProvider(apiKey === undefined ? { name } : { name, apiKey });',
          '}',
          '',
        ]
      : []),
    '/** Every model alias the IR declares, resolved to a runtime model specification. */',
    'export const ALIASES: Readonly<Record<string, ModelSpec>> = {',
    aliases,
    '};',
    '',
    'export const FALLBACKS: Readonly<Record<string, readonly string[]>> = {',
    fallbacks.length === 0 ? '};' : `${fallbacks}\n};`,
    '',
    '/**',
    ' * The provider adapters a generated app talks to by default. Each one reads its',
    ' * credential from the environment variable the spec named, never from a literal.',
    ' */',
    'export function defaultProviders(): Readonly<Record<string, Provider>> {',
    '  return {',
    ...dedupe(providers),
    '  };',
    '}',
  ]
    .filter((line) => line.length > 0)
    .join('\n');

  return generated(paths.gatewayModels, moduleText(header, body));
}

function dedupe(lines: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const line of lines) {
    if (seen.has(line)) continue;
    seen.add(line);
    result.push(line);
  }
  return result;
}

export function emitGatewayIndex(ir: IR): EmittedFile {
  void ir;
  const header = [
    importStatement(RUNTIME, [
      { name: 'ModelGateway', type: false },
      { name: 'Provider', type: true },
    ]),
    importStatement('./models.js', [
      { name: 'ALIASES', type: false },
      { name: 'FALLBACKS', type: false },
      { name: 'defaultProviders', type: false },
    ]),
  ].join('\n');
  const body = [
    localExportStatement(['ALIASES', 'FALLBACKS', 'defaultProviders']),
    '',
    'export interface BuildGatewayOptions {',
    '  readonly providers?: Readonly<Record<string, Provider>>;',
    '}',
    '',
    '/** Build the gateway every generated call goes through. */',
    'export function buildGateway(options: BuildGatewayOptions = {}): ModelGateway {',
    '  return new ModelGateway({',
    '    providers: options.providers ?? defaultProviders(),',
    '    aliases: ALIASES,',
    '  });',
    '}',
  ].join('\n');
  return generated(paths.gatewayIndex, moduleText(header, body));
}

export function emitDeps(ir: IR): EmittedFile {
  const hasRetrieval = ir.retrievers.length > 0;
  const withAgents = hasAgents(ir);
  const runtimeImports: ImportName[] = [
    { name: 'ModelGateway', type: true },
    { name: 'PromptRegistry', type: true },
    // The agent loop takes `Tool` objects, not the executor, so when this app declares an
    // agent the executor is built *from* the list rather than beside it: one adapter set
    // with two views, so an agent and a `tool` step cannot execute different objects.
    { name: 'ToolExecutor', type: !withAgents },
  ];
  if (hasRetrieval) {
    runtimeImports.push(
      { name: 'ConfigurationError', type: false },
      { name: 'Retriever', type: true },
    );
  }
  if (withAgents) runtimeImports.push({ name: 'Tool', type: true });
  const header = [
    importStatement(RUNTIME, runtimeImports),
    importStatement('./gateway/index.js', [{ name: 'buildGateway', type: false }]),
    importStatement('./prompts/index.js', [{ name: 'buildPrompts', type: false }]),
  ];
  if (hasRetrieval) {
    header.push(
      importStatement('./retrieval/index.js', [{ name: 'buildRetrievers', type: false }]),
    );
  }
  header.push(
    importStatement('./tools/index.js', [
      withAgents ? { name: 'buildTools', type: false } : { name: 'buildExecutor', type: false },
    ]),
  );

  const body = lines(
    'export interface BuildDepsOptions {',
    '  readonly gateway?: ModelGateway;',
    '  readonly prompts?: PromptRegistry;',
    '  readonly tools?: ToolExecutor;',
    withAgents && '  /** The same adapters `tools` wraps; the agent loop needs them by value. */',
    withAgents && '  readonly toolList?: readonly Tool[];',
    hasRetrieval && '  readonly retrievers?: ReadonlyMap<string, Retriever>;',
    hasRetrieval && '  /** The directory relative retrieval source uris resolve against. */',
    hasRetrieval && '  readonly baseDir?: string | null;',
    '}',
    '',
    '/**',
    ' * The wiring a generated pipeline needs. Everything a test wants to replace is a',
    ' * constructor argument, so no module-level singleton has to be monkey-patched.',
    ' */',
    'export class Deps {',
    '  readonly gateway: ModelGateway;',
    '  readonly prompts: PromptRegistry;',
    '  readonly tools: ToolExecutor;',
    withAgents && '  readonly toolList: readonly Tool[];',
    hasRetrieval && '  private readonly _retrievers: ReadonlyMap<string, Retriever>;',
    hasRetrieval && '  readonly baseDir: string | null;',
    '',
    '  constructor(init: Required<BuildDepsOptions>) {',
    '    this.gateway = init.gateway;',
    '    this.prompts = init.prompts;',
    '    this.tools = init.tools;',
    withAgents && '    this.toolList = init.toolList;',
    hasRetrieval && '    this._retrievers = init.retrievers;',
    hasRetrieval && '    this.baseDir = init.baseDir;',
    '  }',
    hasRetrieval && [
      '',
      '  /** One bound retriever, or a configuration error naming the missing id. */',
      '  retriever(id: string): Retriever {',
      '    const found = this._retrievers.get(id);',
      '    if (found === undefined) {',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: this is emitted source, not interpolation
      '      throw new ConfigurationError(`no retriever ${JSON.stringify(id)} is bound`);',
      '    }',
      '    return found;',
      '  }',
    ],
    '}',
    '',
    'let singleton: Deps | undefined;',
    '',
    '/** Build a fresh `Deps`; every seam defaults to the generated wiring. */',
    'export function buildDeps(options: BuildDepsOptions = {}): Deps {',
    withAgents && '  const toolList = options.toolList ?? buildTools();',
    '  return new Deps({',
    '    gateway: options.gateway ?? buildGateway(),',
    '    prompts: options.prompts ?? buildPrompts(),',
    withAgents
      ? '    tools: options.tools ?? new ToolExecutor(toolList),'
      : '    tools: options.tools ?? buildExecutor(),',
    withAgents && '    toolList,',
    hasRetrieval &&
      '    retrievers: options.retrievers ?? buildRetrievers({ baseDir: options.baseDir ?? null }),',
    hasRetrieval && '    baseDir: options.baseDir ?? null,',
    '  });',
    '}',
    '',
    '/** The process-wide wiring, built once. */',
    'export function getDeps(): Deps {',
    '  singleton ??= buildDeps();',
    '  return singleton;',
    '}',
    '',
    '/**',
    ' * Replace the process-wide wiring, or clear it with `undefined` so the next',
    ' * `getDeps()` rebuilds from the environment. This is the seam a host or a test uses',
    ' * to run a generated pipeline against a fake provider; nothing in production calls it.',
    ' */',
    'export function setDeps(deps: Deps | undefined): void {',
    '  singleton = deps;',
    '}',
  )
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');

  return generated(paths.deps, moduleText(header.join('\n'), body));
}

/** The variable named when a document declares no `endpointEnv`. */
const FALLBACK_ENDPOINT_ENV = 'OTEL_EXPORTER_OTLP_ENDPOINT';
const FALLBACK_ARCHIVE_URI_ENV = 'AID_TRACE_ARCHIVE_URI';

export function emitObservability(ir: IR): EmittedFile {
  const declared = ir.models
    .map((model) => model)
    .flatMap((model) => model.capabilities)
    .filter((capability, index, all) => all.indexOf(capability) === index);
  const modelWired: Record<string, string[]> = {};
  const unrepresentable: Record<string, string[]> = {};
  for (const model of ir.models) {
    const { advertised, dropped } = modelCapabilities(
      providerAdapter(model.provider),
      model.capabilities,
    );
    modelWired[model.id] = [...advertised];
    if (dropped.length > 0) unrepresentable[model.id] = dropped;
  }

  const declaredExport = ir.observability.export ?? 'none';
  const endpointEnv = ir.observability.endpointEnv ?? FALLBACK_ENDPOINT_ENV;
  const headersEnv = ir.observability.headersEnv;
  const metricsEndpointEnv = ir.observability.metricsEndpointEnv;
  const metricsHeadersEnv = ir.observability.metricsHeadersEnv;
  const signals = [...(ir.observability.signals ?? ['traces', 'metrics'])];
  const archive = ir.observability.archive;
  // Spec 0.41 makes the declared content policy authoritative over AID_TRACE_CONTENT.
  // A document with an archive but no explicit content policy records metadata only.
  const contentPolicy: 'none' | 'redacted' | null =
    ir.observability.content ?? (archive === undefined ? null : 'none');
  const contentMaxChars =
    contentPolicy === 'redacted' ? (ir.observability.contentMaxChars ?? 4000) : undefined;
  const contentCall =
    contentPolicy === null
      ? 'configureContentPolicy({ content: null });'
      : contentMaxChars === undefined
        ? `configureContentPolicy({ content: ${literal(contentPolicy)} });`
        : `configureContentPolicy({ content: ${literal(contentPolicy)}, maxChars: ${contentMaxChars} });`;
  const archiveUriEnv = archive?.uriEnv ?? FALLBACK_ARCHIVE_URI_ENV;
  const archiveSampleRate = archive?.sampleRate ?? 1;
  const archiveContent = contentPolicy === 'redacted' ? 'redacted' : 'none';
  const archiveRedaction = [...ir.observability.redact].sort();
  const defaultDeployment = ir.deployments.length === 1 ? (ir.deployments[0]?.id ?? '') : '';

  const payload = {
    capabilities: {
      declared: [...declared].sort(),
      modelWired,
      targetWired: [...TARGET_WIRED],
      unwired: [...declared].filter((capability) => !wireable(capability)),
    },
    emitsAgainst: { structuredOutput: 'zod', tracing: 'otel-genai' },
    generator: '@aid-framework/generator-ts-vercel',
    irVersion: ir.irVersion,
    models: { advertised: modelWired, unrepresentable },
    observability: {
      export: declaredExport,
      endpointEnv,
      ...(headersEnv === undefined ? {} : { headersEnv }),
      ...(metricsEndpointEnv === undefined ? {} : { metricsEndpointEnv }),
      ...(metricsHeadersEnv === undefined ? {} : { metricsHeadersEnv }),
      content: contentPolicy,
      ...(contentMaxChars === undefined ? {} : { contentMaxChars }),
      ...(archive === undefined
        ? {}
        : {
            archive: {
              kind: archive.kind,
              uriEnv: archive.uriEnv,
              sampleRate: archive.sampleRate,
              ...(archive.managed === undefined ? {} : { managed: archive.managed }),
              ...(archive.retentionDays === undefined
                ? {}
                : { retentionDays: archive.retentionDays }),
            },
          }),
      redact: [...ir.observability.redact],
      signals,
      trace: ir.observability.trace,
    },
    placements: ir.deployments.map((deployment) => {
      const placement: Record<string, unknown> = { id: deployment.id };
      if (deployment.cloud !== undefined) placement.cloud = deployment.cloud;
      if (deployment.region !== undefined) placement.region = deployment.region;
      if (deployment.audit !== undefined) placement.audit = deployment.audit;
      return placement;
    }),
    profile: ir.profile,
    target: 'ts-vercel',
  };

  const importHeader = importStatement(RUNTIME, [
    { name: 'ArchiveStatus', type: true },
    { name: 'archiveExportStatus', type: false },
    { name: 'configureArchive', type: false },
    { name: 'configureContentPolicy', type: false },
    { name: 'configureExport', type: false },
    { name: 'configureMetrics', type: false },
    { name: 'ExportStatus', type: true },
    { name: 'flushArchive', type: false },
    { name: 'flushLocalTrace', type: false },
    { name: 'flushObservability', type: false },
    { name: 'shutdownObservability', type: false },
  ]);

  const capabilityReport = [
    '/**',
    ' * What this app was generated from and which capabilities it actually wires. A',
    ' * capability listed under `unwired` is one no emitter binds: it is reported rather',
    ' * than silently dropped, and the observability block resolves every value the',
    ' * generated startup helpers pass to the runtime.',
    ' */',
    'export function generatedCapabilities(): Record<string, unknown> {',
    `  return ${tsValue(payload, '  ')};`,
    '}',
  ].join('\n');

  const tracingHelper = [
    '/** Install the span exporter this document declared and report what happened. */',
    'export function tracingExportStatus(serviceName: string): ExportStatus {',
    '  return configureExport({',
    '    serviceName,',
    `    declared: ${literal(declaredExport)},`,
    `    endpointEnv: ${literal(endpointEnv)},`,
    ...(headersEnv === undefined ? [] : [`    headersEnv: ${literal(headersEnv)},`]),
    `    signals: ${literal(signals)},`,
    '  });',
    '}',
  ].join('\n');

  const metricsHelper = [
    '/** Install the metric exporter that publishes the series alerts watch. */',
    'export function metricsExportStatus(serviceName: string): ExportStatus {',
    '  return configureMetrics({',
    '    serviceName,',
    `    declared: ${literal(declaredExport)},`,
    `    endpointEnv: ${literal(endpointEnv)},`,
    ...(headersEnv === undefined ? [] : [`    headersEnv: ${literal(headersEnv)},`]),
    `    signals: ${literal(signals)},`,
    ...(metricsEndpointEnv === undefined
      ? []
      : [`    metricsEndpointEnv: ${literal(metricsEndpointEnv)},`]),
    ...(metricsHeadersEnv === undefined
      ? []
      : [`    metricsHeadersEnv: ${literal(metricsHeadersEnv)},`]),
    '  });',
    '}',
  ].join('\n');

  const archiveStartHelper = [
    '/**',
    ' * Apply the declared content policy and start the evaluation archive writer. Call it',
    ' * once at startup; `startObservability` calls it for you. An undeclared archive, an',
    ' * unset destination variable or an unwritable spool comes back as a status rather',
    ' * than raising, and request handling is unaffected. The destination variable and any',
    ' * credentials are never echoed in the status.',
    ' */',
    `export function startArchive(serviceName: string, deployment = ${literal(defaultDeployment)}): ArchiveStatus {`,
    `  ${contentCall}`,
    '  return configureArchive({',
    '    serviceName,',
    `    project: ${literal(ir.project.name)},`,
    '    deployment,',
    `    declared: ${archive === undefined ? 'null' : literal(archive.kind)},`,
    `    uriEnv: ${literal(archiveUriEnv)},`,
    `    sampleRate: ${literal(archiveSampleRate)},`,
    `    content: ${literal(archiveContent)},`,
    `    redaction: ${literal(archiveRedaction)},`,
    `    managed: ${archive?.managed === true ? 'true' : 'false'},`,
    `    retentionDays: ${archive?.retentionDays === undefined ? 'null' : String(archive.retentionDays)},`,
    '  });',
    '}',
  ].join('\n');

  const archiveStatusHelper = [
    '/**',
    ' * Report the archive configuration, reason and counters as a status safe to log or',
    ' * expose on a health endpoint. It names the destination variable, never its value,',
    ' * and never includes span payloads or credentials.',
    ' */',
    'export function archiveStatus(): ArchiveStatus {',
    '  return archiveExportStatus();',
    '}',
  ].join('\n');

  const startHelper = [
    '/**',
    ' * Install the exporters and archive writer this document declared and report each',
    ' * signal status. Call once at startup, before serving; call `shutdownObservability`',
    ' * on the shutdown lifecycle so buffered spans, metrics and archive segments are',
    ' * flushed instead of lost.',
    ' */',
    'export function startObservability(serviceName: string): {',
    '  readonly traces: ExportStatus;',
    '  readonly metrics: ExportStatus;',
    '  readonly archive: ArchiveStatus;',
    '} {',
    '  return {',
    '    archive: startArchive(serviceName),',
    '    traces: tracingExportStatus(serviceName),',
    '    metrics: metricsExportStatus(serviceName),',
    '  };',
    '}',
  ].join('\n');

  const routeStartHelper = [
    '/**',
    ' * Start the declared exporters once for the generated route handlers. Next and',
    ' * serverless hosts have no application entrypoint the generator owns, so each',
    ' * generated route reaches this before opening its server span; a process that',
    ' * calls `startObservability` itself still gets `already-configured` here.',
    ' */',
    `export function startRouteObservability(): void {`,
    '  if (routeStarted) return;',
    '  routeStarted = true;',
    `  startObservability(${literal(ir.project.name)});`,
    '}',
  ].join('\n');

  const flushHelper = [
    '/**',
    ' * Flush buffered OTLP spans/metrics, the local JSONL sink and the archive spool. Every',
    ' * generated route awaits this after its server span ends, which is the inline flush',
    ' * contract serverless hosts rely on. The timeout bounds each exporter flush, and',
    ' * telemetry can never fail the request that produced it.',
    ' */',
    'export async function flushTelemetry(timeoutMs = 5000): Promise<void> {',
    '  try {',
    '    await flushObservability(timeoutMs);',
    '  } catch {',
    '    // Telemetry must never fail the request that produced it.',
    '  }',
    '  await flushLocalTrace();',
    '  try {',
    '    await flushArchive(timeoutMs);',
    '  } catch {',
    '    // Archive failures are reported through archiveStatus(); the request still succeeds.',
    '  }',
    '}',
  ].join('\n');

  const state =
    '/** Whether the generated routes have started the declared exporters. */\nlet routeStarted = false;';

  const body = [
    importHeader,
    capabilityReport,
    state,
    tracingHelper,
    metricsHelper,
    archiveStartHelper,
    archiveStatusHelper,
    startHelper,
    routeStartHelper,
    flushHelper,
    localExportStatement(['flushObservability', 'shutdownObservability']),
  ]
    .filter((part) => part.length > 0)
    .join('\n\n');

  return generated(paths.observability, moduleText(body));
}

const TARGET_WIRED = [
  'agents',
  'cursor-memory',
  'embeddings',
  'guardrails',
  'http-trigger',
  'json-schema',
  'metrics',
  'otel',
  'rerank',
  'streaming',
  'tool-calling',
  'trace-archive',
] as const;

function wireable(capability: string): boolean {
  return (TARGET_WIRED as readonly string[]).includes(capability);
}
