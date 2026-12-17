/**
 * The generator's pure half: IR in, a file list out, nothing written.
 *
 * `planPyFastApi` is the only place that decides which files this target produces. It
 * validates before it emits, so a declaration the target cannot express stops
 * generation instead of being silently dropped or silently ignored (see `./validate.ts`
 * for the decision table and the reason each rejection exists).
 *
 * The result is a canonical value: files are sorted by path, so byte-identical output
 * is a property of the IR rather than of the order these emitters happen to be called
 * in. `emit` is the identity on the sorted plan -- the plan already holds the bytes,
 * which is what makes the golden test, the determinism test and the drift check all
 * measurable without a filesystem.
 */

import type { GeneratedFile, Plan } from '@aid-framework/generator-sdk';
import {
  ACTION_PINS,
  ambientCredentialNote,
  cliRangeFor,
  scaffoldCi,
  scaffoldEvals,
  scaffoldInfraPlan,
  scaffoldPythonProject,
  scaffoldRelease,
  scaffoldTraceCollection,
} from '@aid-framework/generator-sdk';
import type { IR } from '@aid-framework/ir';

import { emitAgents, generatedVerifierIdentity, hasAgents } from './emit/agents.js';
import { emitBatch, hasBatchDeployment } from './emit/batch.js';
import { emitBusinessToolSeed, emitContractsInit, emitToolContract } from './emit/contracts.js';
import { emitControl, hasComposite } from './emit/control.js';
import { emitDeps } from './emit/deps.js';
import { DOCKERFILE_PATH, emitDockerfile, hasImageDeployment } from './emit/dockerfile.js';
import { emitEdge, hasEdgeDeployment } from './emit/edge.js';
import { emitEval, emitEvalsInit, evalModulePath } from './emit/evals.js';
import { emitGatewayInit, emitGatewayModels } from './emit/gateway.js';
import { emitGuardrails, hasGuardrails } from './emit/guardrails.js';
import { emitObservability } from './emit/observability.js';
import { orderedEvals, orderedPipelines, orderedPrompts, orderedTools } from './emit/order.js';
import { emitBusinessInit, emitGeneratedInit } from './emit/package.js';
import { emitPipelines } from './emit/pipelines.js';
import { emitBusinessPromptsInit, emitPromptModule, emitPromptsInit } from './emit/prompts.js';
import { emitRetrieval } from './emit/retrieval.js';
import { emitRuntimeApp, hasManagedRuntime } from './emit/runtime.js';
import { emitSchemas } from './emit/schemas.js';
import { emitSse } from './emit/sse.js';
import { emitBusinessToolsInit, emitToolAdapter, emitToolsInit } from './emit/tools.js';
import { PyFastApiPlanError } from './errors.js';
import { GENERATOR_VERSION, PY_FASTAPI_MANIFEST } from './manifest.js';
import { streams } from './streaming.js';
import { checkPlan } from './validate.js';

/** Code-unit order, so the plan does not depend on locale. */
function byPath(left: GeneratedFile, right: GeneratedFile): number {
  if (left.path < right.path) return -1;
  if (left.path > right.path) return 1;
  return 0;
}

/**
 * Every file this target emits for `ir`, in canonical order.
 *
 * The tree is laid out as design §8.3 describes: `generated/` is entirely this
 * generator's, `business/` holds only the seams a developer is meant to edit, and the
 * two `__init__.py` files that make the package importable belong to it as well.
 * Nothing above `generated/` or `business/` is planned except the scaffold files §6a
 * allows -- the CI workflow, and the eval workflow when the spec declares a `gate.ci`
 * eval -- so `app/main.py` stays the application's own file. The project's packaging is
 * scaffolded beside it -- `pyproject.toml`, `requirements.txt`, the `app/__init__.py` that
 * makes the tree importable, and one test for `pytest` to collect -- because the CI job
 * cannot install, lint or test a tree that declares no dependencies.
 */
export function filesFor(ir: IR): GeneratedFile[] {
  const prompts = orderedPrompts(ir);
  const tools = orderedTools(ir);
  /* The negotiation module exists when a route reads it, and a guardrail module when a
   * declaration needs one -- a file nothing imports is a file a reader has to explain. */
  const servesStreams = orderedPipelines(ir).some((pipeline) => streams(ir, pipeline));
  return [
    emitGeneratedInit(ir),
    emitSchemas(ir),
    emitObservability(ir),
    emitDeps(ir),
    ...(hasComposite(ir.pipelines) ? [emitControl(ir)] : []),
    emitGatewayModels(ir),
    emitGatewayInit(),
    ...(hasAgents(ir) ? [emitAgents(ir)] : []),
    ...(hasGuardrails(ir) ? [emitGuardrails(ir)] : []),
    ...(servesStreams ? [emitSse()] : []),
    ...tools.map((tool) => emitToolAdapter(ir, tool)),
    emitToolsInit(ir),
    ...prompts.map((prompt) => emitPromptModule(prompt)),
    emitPromptsInit(ir),
    ...emitPipelines(ir),
    emitContractsInit(),
    ...tools.map((tool) => emitToolContract(tool)),
    emitEvalsInit(ir),
    ...orderedEvals(ir).map((evaluation) => emitEval(ir, evaluation)),
    ...emitRetrieval(ir),
    ...(hasBatchDeployment(ir) ? [emitBatch(ir)] : []),
    ...(hasManagedRuntime(ir) ? [emitRuntimeApp(ir)] : []),
    ...(hasEdgeDeployment(ir) ? [emitEdge(ir)] : []),
    ...(hasImageDeployment(ir) ? [emitDockerfile(ir)] : []),
    emitBusinessInit(ir),
    emitBusinessToolsInit(ir),
    ...tools.map((tool) => emitBusinessToolSeed(tool)),
    emitBusinessPromptsInit(),
    ...scaffoldPythonProject({
      name: ir.project.name,
      ...(ir.project.description === undefined ? {} : { description: ir.project.description }),
      runtimeVersion: GENERATOR_VERSION,
      runtimeExtras: runtimeExtras(ir),
    }),
    scaffoldCi(ciProfile(), cliRangeFor(GENERATOR_VERSION)),
    ...traceCollectionScaffold(ir),
    ...evalsScaffold(ir),
    ...releaseScaffold(ir),
    scaffoldInfraPlan({ target: PY_FASTAPI_MANIFEST.target }, cliRangeFor(GENERATOR_VERSION)),
  ].sort(byPath);
}

/**
 * Runtime extras the declared gates need installed beside the base runtime package.
 *
 * The scaffold is written once, so extras are derived at generation time from the spec:
 * `otlp` when export is declared (the base SDK cannot send, only the separate exporter
 * distribution can), and `identity` when AID generates the verifier. A generated image
 * installs these from `pyproject.toml`; omitting one turns a declared feature into a
 * startup status naming a missing package.
 */
const ARCHIVE_EXTRAS: Readonly<Record<string, string>> = {
  s3: 'archive-s3',
  gcs: 'archive-gcs',
  'azure-blob': 'archive-azure',
};

function runtimeExtras(ir: IR): string[] {
  const extras = new Set<string>();
  if (ir.observability.export === 'otlp') extras.add('otlp');
  if (generatedVerifierIdentity(ir) !== undefined) extras.add('identity');
  if (usesPostgresState(ir)) extras.add('pgvector');
  const archive = ir.observability.archive;
  if (archive !== undefined) {
    const extra = ARCHIVE_EXTRAS[archive.kind];
    if (extra !== undefined) extras.add(extra);
  }
  return [...extras].sort();
}

/**
 * Whether any declared durable run store is Postgres.
 *
 * `pgvector` is the runtime extra that installs `psycopg[binary]`; the durable run and
 * nonce stores import it lazily and cannot claim a checkpoint without it. Declaring the
 * extra at generation time is what keeps an enterprise image from failing its first
 * pause with a missing-driver error the spec could have predicted.
 */
function usesPostgresState(ir: IR): boolean {
  return (
    ir.state?.kind === 'postgres' || ir.agents.some((agent) => agent.state?.kind === 'postgres')
  );
}

/** The scaffold profile for this target; the spec path follows the manifest's root. */
function ciProfile() {
  const root = PY_FASTAPI_MANIFEST.output.root;
  return {
    target: PY_FASTAPI_MANIFEST.target,
    specPath: `${root}/app.spec.yaml`,
    dependencyManifest: 'pyproject.toml',
    toolchain: [`- uses: ${ACTION_PINS.setupPython}`, '  with:', "    python-version: '3.11'"],
    install: ['pip install --upgrade pip', 'pip install -e ".[dev]"'],
    lint: ['ruff check .', 'ruff format --check .', 'mypy'],
    build: 'python -m compileall -q app',
    test: 'pytest -q',
  } as const;
}

/**
 * The env vars the generated gateway reads a model key from. A fake model has no key, and
 * `apiKeyEnv` is absent for it, so the gate runs unguarded in a fake-only project.
 */
function declaredSecrets(ir: IR): readonly string[] {
  const names = new Set<string>();
  for (const model of ir.models) {
    if (model.provider !== 'fake' && model.apiKeyEnv !== undefined) names.add(model.apiKeyEnv);
  }
  return [...names].sort();
}

/**
 * The eval gate, for specs that declare a `gate.ci` eval.
 *
 * The command is the generated module itself -- the same one `aid eval` shells out to --
 * so the workflow does not depend on a published CLI version, and the gate that runs in
 * CI is byte-for-byte the gate a developer runs by hand.
 */
function evalsScaffold(ir: IR): readonly GeneratedFile[] {
  const suites = orderedEvals(ir).filter((evaluation) => evaluation.gate.ci);
  if (suites.length === 0) return [];
  const profile = ciProfile();
  return [
    scaffoldEvals(
      {
        target: profile.target,
        specPath: profile.specPath,
        toolchain: profile.toolchain,
        install: profile.install,
        suites: suites.map((evaluation) => ({
          id: evaluation.id,
          command: `python -m ${evalModulePath(evaluation.id)
            .replace(/\.py$/, '')
            .replace(/\//g, '.')}`,
        })),
        secrets: declaredSecrets(ir),
        credentialNote: ambientCredentialNote(ir.models.map((model) => model.provider)),
      },
      cliRangeFor(GENERATOR_VERSION),
    ),
  ];
}

/**
 * The scheduled trace collection recipe, for a document whose archive captures redacted
 * payloads. Without captured payloads an export has no cases and the recipe would only
 * produce a failing check; `content: none` projects keep the manual pull/export docs.
 */
function traceCollectionScaffold(ir: IR): readonly GeneratedFile[] {
  const archive = ir.observability.archive;
  if (archive === undefined || ir.observability.content !== 'redacted') return [];
  const profile = ciProfile();
  return [
    scaffoldTraceCollection(
      {
        target: profile.target,
        specPath: profile.specPath,
        archiveKind: archive.kind,
        uriEnv: archive.uriEnv,
      },
      cliRangeFor(GENERATOR_VERSION),
    ),
  ];
}

/**
 * The release workflow, for specs that name a registry for at least one image.
 *
 * The workflow is planned only when a deployment declares `image`: a project that never
 * declared one has nothing to publish, and a workflow that pushed to a repository the
 * spec does not name would be an invented artifact. Deployments that name the same
 * repository collapse into one matrix entry -- publishing the same tags twice in one run
 * would race with itself.
 */
function releaseScaffold(ir: IR): readonly GeneratedFile[] {
  // Keyed by the published location, not by the registry id: an ECR host carries the
  // account, so the same repository path under two accounts is two artifacts.
  const byRepository = new Map<
    string,
    {
      registry: string;
      name: string;
      loginServer?: string;
      loginFields?: Record<string, string>;
      usernameSecret?: string;
      tokenSecret?: string;
      ids: string[];
    }
  >();
  for (const deployment of ir.deployments) {
    const image = deployment.image;
    if (image === undefined) continue;
    const key = `${image.registry}\u0000${image.loginServer ?? ''}\u0000${image.name}`;
    const entry = byRepository.get(key) ?? {
      registry: image.registry,
      name: image.name,
      ...(image.loginServer === undefined ? {} : { loginServer: image.loginServer }),
      ...(image.loginFields === undefined ? {} : { loginFields: image.loginFields }),
      ...(image.usernameSecret === undefined ? {} : { usernameSecret: image.usernameSecret }),
      ...(image.tokenSecret === undefined ? {} : { tokenSecret: image.tokenSecret }),
      ids: [] as string[],
    };
    entry.ids.push(deployment.id);
    byRepository.set(key, entry);
  }
  if (byRepository.size === 0) return [];
  const images = [...byRepository.values()]
    .map((entry) => ({
      registry: entry.registry,
      name: entry.name,
      deploymentIds: [...entry.ids].sort(),
      ...(entry.loginServer === undefined ? {} : { loginServer: entry.loginServer }),
      ...(entry.loginFields === undefined ? {} : { loginFields: entry.loginFields }),
      ...(entry.usernameSecret === undefined ? {} : { usernameSecret: entry.usernameSecret }),
      ...(entry.tokenSecret === undefined ? {} : { tokenSecret: entry.tokenSecret }),
    }))
    .sort(
      (left, right) =>
        compareCodeUnits(left.name, right.name) || compareCodeUnits(left.registry, right.registry),
    );
  const profile = ciProfile();
  return [
    scaffoldRelease(
      {
        target: profile.target,
        specPath: profile.specPath,
        dockerfile: DOCKERFILE_PATH,
        images,
      },
      cliRangeFor(GENERATOR_VERSION),
    ),
  ];
}

/** Code-unit order, so the matrix is byte-identical regardless of locale. */
function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * The plan for `ir`.
 *
 * Every problem this target found is reported at once -- `PyFastApiPlanError.codes` is
 * the sorted, deduplicated set -- because a generator that reveals one unsupported
 * declaration per run is how a half-generated application reaches a review.
 */
export function planPyFastApi(ir: IR): Plan {
  const problems = checkPlan(ir);
  if (problems.length > 0) {
    throw new PyFastApiPlanError(problems);
  }
  return { files: filesFor(ir) };
}

/** A plan's files as a `path -> content` map, for golden comparison and drift checks. */
export function fileMap(plan: Plan): Map<string, string> {
  return new Map(plan.files.map((file) => [file.path, file.content]));
}
