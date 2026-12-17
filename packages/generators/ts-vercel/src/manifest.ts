/**
 * This generator's own manifest declaration.
 *
 * Written out here rather than aliased from `@aid-framework/generator-sdk` for the same reason
 * `py-fastapi` does it: the SDK's declaration is what the IR's capability gate
 * consumes, this one is what the package emits from, and a test compares them. An
 * alias would make that comparison vacuous.
 *
 * `emitsAgainst.vectorStore` does not exist in the SDK's vocabulary. Declaring an
 * unknown `emitsAgainst` key is a hard manifest error (`manifestEmitsAgainstUnknown`),
 * so `pgvector` is expressed as the emitted vector-store kind instead: the IR's
 * `stores.<id>.kind` selects the runtime store, and this target supports `pgvector`.
 *
 * `metrics` is declared because the runtime publishes the four alert series
 * (`agent.cost`, `agent.tokens`, `eval.cost`, `eval.latency.p95`) and the generated
 * `observability.ts` installs the OTLP metric exporter when the document asks for one.
 * `agent-evals` is not declared: its eval module samples one prompt alias rather than
 * running an agent offline and scoring its trajectory.
 */

import {
  type GeneratorManifest,
  type GeneratorManifestInput,
  packageVersion,
  parseManifest,
  supportsIR,
} from '@aid-framework/generator-sdk';
import { IR_VERSION } from '@aid-framework/ir';

export const TS_VERCEL_TARGET = 'ts-vercel';

/**
 * The capabilities this generator honours end to end. Each one has an emitter that
 * binds it to a runtime surface: HTTP triggers become route handlers, `json-schema`
 * becomes zod schemas, `tool-calling` becomes `Tool`/`ToolExecutor`, `otel` becomes
 * traced gateway calls, `embeddings`/`rerank` become retriever bindings, `guardrails`
 * becomes `GuardrailEngine` calls on the stages a route can reach, and `agents`/
 * `cursor-memory` become the `AgentRuntime` loop and its memory tiers.
 *
 * `guardrails`, `agents` and `cursor-memory` are declared since L6d, and the
 * declaration carries the same promise as the rows above: there is an emitter
 * (`./emit/guardrails.ts`, `./emit/agents.ts`), the TypeScript runtime implements the
 * engine and the loop, and the committed example exercises all three end to end.
 * `cursor-memory` is the IR's capability for a declared memory tier -- there is no
 * `memory` capability -- so a spec that declares memory derives `cursor-memory`.
 *
 * Before L6d this list stopped at `rerank` and `./validate.ts` rejected any spec that
 * mentioned the three collections. It still rejects the parts of each collection the
 * runtime cannot honour (four memory kinds, `ttl`, `redact`, a non-`in-process`
 * backend, three guardrail policies with no detector, a non-native engine), so a
 * declaration here is not a claim that every field is expressible.
 *
 * `streaming` is declared since the route negotiates `Accept: text/event-stream` and
 * returns `gateway.stream`'s frames: `./emit/sse.ts` owns the negotiation, the pipeline
 * module carries the request the stream sends, and `./validate.ts` refuses a document
 * whose pipelines cannot carry one stream (see `./streaming.ts` for the rule). It is a
 * declaration about a *deployment*, not about every pipeline: a pipeline that cannot
 * stream cannot exist alongside the declaration, which is why the refusal is by name
 * rather than a quiet fallback to JSON.
 */
export const TS_VERCEL_CAPABILITIES = [
  'http-trigger',
  'streaming',
  'json-schema',
  'tool-calling',
  'otel',
  'embeddings',
  'rerank',
  'guardrails',
  'agents',
  'cursor-memory',
  'metrics',
  'trace-archive',
] as const;

export const TS_VERCEL_MANIFEST_INPUT: GeneratorManifestInput = {
  manifestVersion: 1,
  name: '@aid-framework/generator-ts-vercel',
  target: TS_VERCEL_TARGET,
  version: packageVersion(import.meta.url),
  irRange: `^${IR_VERSION}`,
  capabilities: [...TS_VERCEL_CAPABILITIES],
  emitsAgainst: {
    structuredOutput: 'zod',
    tracing: 'otel-genai',
  },
  output: {
    // A7: `app` collides with Next's own `app/` convention. The plan accepts the
    // collision for parity with the SDK's `managedRoots` and flags it for review;
    // it is accepted here and stated in the README rather than worked around.
    root: 'app',
    generatedDir: 'generated',
    businessDir: 'business',
  },
};

function requireValidManifest(input: GeneratorManifestInput): GeneratorManifest {
  const { manifest, diagnostics } = parseManifest(input);
  if (manifest === undefined) {
    const rendered = diagnostics.map((d) => `  - ${d.code} at ${d.path}: ${d.message}`).join('\n');
    throw new Error(`${input.name} is not a valid generator manifest:\n${rendered}`);
  }
  return manifest;
}

export const TS_VERCEL_MANIFEST: GeneratorManifest = requireValidManifest(TS_VERCEL_MANIFEST_INPUT);

export const GENERATOR_NAME = TS_VERCEL_MANIFEST.name;
export const GENERATOR_VERSION = TS_VERCEL_MANIFEST.version;

export function supportsIrVersion(irVersion: string): boolean {
  return supportsIR(TS_VERCEL_MANIFEST, irVersion);
}
