/**
 * `app/generated/evals/`: one module per eval, turning the spec's declarations into the
 * runtime's measurement.
 *
 * Two properties drive the shape.
 *
 * * **The eval measures; the baseline decides.** Model output is not deterministic, so a
 *   gate that compared one run to one stored string would be a check that fails at
 *   random. The spec's `maxRegression` is a tolerance, and the runtime's `BaselineGate`
 *   applies it to the mean over `samples` runs -- the generated module contains no
 *   comparison of its own, and no threshold is ever an equality.
 * * **The dataset and the baseline are data, not code.** Both live under `app/evals/`,
 *   which the developer owns (`docs/design.md` §8.3), so moving a threshold is a data
 *   change rather than a regeneration.
 *
 * The prompt the eval sends is the prompt the app sends: `request_for` renders the same
 * prompt and version the pipeline renders, with the case's input as the prompt's one
 * variable. An eval that paraphrased the prompt would measure a prompt nobody calls.
 *
 * A subject that is an agent rather than a prompt gets a third harness. There is no
 * prompt to render and no single completions to sample -- the subject is a loop -- so the
 * module drives the runtime's `AgentEvalRunner` over the generated document and registers
 * the tools the app registers. Its metrics read the trajectory the loop produced, which is
 * what makes a `tool-trace` measurement a first-class eval rather than a debug log.
 */

import type { DecisionShape, EvalShape, IR, MetricShape, PromptShape } from '@aid-framework/ir';

import {
  FORBIDDEN_TOOLS,
  isRetrievalEval,
  jsonSchemaMetric,
  judgeAlias,
  metricBindings,
  TOOL_TRACE_EXPECT,
  usesJudge,
} from '../metrics.js';
import { className, moduleName } from '../names.js';
import {
  INDENT,
  MAX_LINE,
  pythonNumber,
  pythonStatement,
  pythonString,
  pythonTuple,
  pythonTupleConstant,
} from '../python.js';
import {
  assemble,
  HEADER,
  importBlock,
  importFrom,
  moduleBody,
  tupleLiteral,
} from '../template.js';
import type { EvalSubject } from '../validate.js';
import {
  evalContextVariable,
  evalSubject,
  renderNames,
  retrievalEvalRetriever,
} from '../validate.js';
import type { EmittedFile } from './file.js';
import { GENERATED_ROOT, generated } from './file.js';
import { providerKeys } from './gateway.js';
import { orderedEvals } from './order.js';
import { promptVersion } from './prompts.js';
import { require } from './require.js';
import { pythonDoc } from './text.js';

export const EVALS_INIT_PATH = `${GENERATED_ROOT}/evals/__init__.py`;

/**
 * The environment variable an agent eval reads a recorded transcript from.
 *
 * An environment variable rather than a spec field on purpose: which recording a run replays
 * is a property of the run -- a developer's machine, one CI job -- not of the document the
 * service is generated from, and putting it in the spec would make two deployments of one
 * described service differ.
 */
const AGENT_TRANSCRIPT_ENV = 'AID_EVAL_TRANSCRIPT';

/**
 * The environment variable an agent eval writes a recording to.
 *
 * The other half of `AID_EVAL_TRANSCRIPT`, and an environment variable for the same
 * reason: whether this run captures the model's turns is a property of the run, not of the
 * document. Setting both at once is refused in the generated module rather than resolved
 * here, because only the run knows whether it is the one that was meant.
 */
const AGENT_RECORD_ENV = 'AID_EVAL_RECORD';

export function evalModulePath(evalId: string): string {
  return `${GENERATED_ROOT}/evals/${moduleName(evalId)}.py`;
}

/**
 * Where a spec's dataset URI resolves to, relative to the app directory.
 *
 * The URI is app-relative -- `docs/design.md` §8.3 puts developer-owned datasets and
 * baselines under `app/evals/`, and the example spec writes `evals/tickets.jsonl` -- so
 * the generated loader resolves it from the app directory rather than from `evals/`.
 * The segments are normalized here so the emitted path is the same expression for
 * `evals/x.jsonl` and `evals//x.jsonl`; `checkEvals` has already refused traversal.
 */
export function datasetRelativePath(uri: string): string {
  return datasetSegments(uri).join('/');
}

/** Where an eval's baseline lives, relative to the app directory. */
export function baselineRelativePath(evalId: string): string {
  return `evals/${evalId}.baseline.json`;
}

/** The dataset URI's path segments, as the generated loader joins them. */
export function datasetSegments(uri: string): string[] {
  return uri.split('/').filter((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/**
 * The prompt and model an eval measures.
 *
 * The plan is validated before anything is emitted, so a target that resolves to no
 * subject cannot reach here; this reads the same `evalSubject` decision `checkEvals`
 * makes, so the two cannot drift. Going through the resolver rather than looking the
 * prompt up by `target.id` is what makes a `pipeline:` target work: there, `target.id`
 * names the pipeline, and the prompt is whichever one its steps render.
 */
export function evalSubjectOf(ir: IR, evaluation: EvalShape): EvalSubject {
  const result = evalSubject(ir, evaluation);
  return require(result.ok ? result.subject : undefined, `the subject of eval '${evaluation.id}'`);
}

/** The one prompt variable a dataset's input fills: every rendered name but the retrieved context. */
export function variableUnderTest(prompt: PromptShape, contextVariable?: string): string {
  return require(renderNames(prompt).find(
    (name) => name !== contextVariable,
  ), `the variable of prompt '${prompt.id}'`);
}

/** Every metric expression is `ClassName(...)`, so the class is the prefix. */
function metricClass(expression: string): string {
  return expression.slice(0, expression.indexOf('('));
}

function pathExpression(relative: string): string {
  return ['Path(__file__).resolve().parents[2]', ...relative.split('/').map(pythonString)].join(
    ' / ',
  );
}

function datasetLoader(injectSchema: boolean): string {
  const load = [
    'def load_dataset() -> Dataset:',
    pythonDoc(
      injectSchema
        ? "The eval's cases, resolved under app/evals/.\n\n" +
            "The declared JSON Schema travels in each case's metadata, so the `json-valid` " +
            'metric scores against the schema the spec declares rather than a copy of it ' +
            'repeated in the dataset file.'
        : "The eval's cases, resolved under app/evals/.",
      INDENT,
    ),
    `${INDENT}if not DATASET_PATH.is_file():`,
    `${INDENT}${INDENT}raise FileNotFoundError(f"{EVAL_ID} expects its dataset at {DATASET_PATH}")`,
  ];
  if (!injectSchema) {
    // Returned straight from the call rather than through a local: a local that exists
    // only to be returned is what `RET504` reports, and it is an error here, so the
    // shorter form is the correct one rather than a style preference.
    return [...load, `${INDENT}return Dataset.from_path(DATASET_PATH)`].join('\n');
  }
  load.push(`${INDENT}loaded = Dataset.from_path(DATASET_PATH)`);
  const oneLine = `${INDENT}return case.model_copy(update={"metadata": {**case.metadata, "json_schema": JSON_SCHEMA}})`;
  const copy =
    oneLine.length <= MAX_LINE
      ? [oneLine]
      : [
          `${INDENT}return case.model_copy(`,
          `${INDENT}${INDENT}update={"metadata": {**case.metadata, "json_schema": JSON_SCHEMA}}`,
          `${INDENT})`,
        ];
  return moduleBody([
    [
      'def _with_schema(case: EvalCase) -> EvalCase:',
      pythonDoc('One case, carrying the declared schema for the `json-valid` metric.', INDENT),
      ...copy,
    ].join('\n'),
    [
      ...load,
      `${INDENT}return Dataset(`,
      `${INDENT}${INDENT}name=loaded.name,`,
      `${INDENT}${INDENT}version=loaded.version,`,
      `${INDENT}${INDENT}cases=tuple(_with_schema(case) for case in loaded.cases),`,
      `${INDENT})`,
    ].join('\n'),
  ]);
}

function baselineLoader(): string {
  return [
    'def load_baseline() -> EvalBaseline:',
    pythonDoc(
      'The stored measurement this eval is compared against. Record one from a run you ' +
        'accept rather than writing one by hand.',
      INDENT,
    ),
    `${INDENT}if not BASELINE_PATH.is_file():`,
    `${INDENT}${INDENT}raise FileNotFoundError(`,
    `${INDENT}${INDENT}${INDENT}f"{EVAL_ID} has no baseline at {BASELINE_PATH}; record one with "`,
    `${INDENT}${INDENT}${INDENT}"EvalBaseline.from_run(await run()).to_json()"`,
    `${INDENT}${INDENT})`,
    `${INDENT}return EvalBaseline.from_path(BASELINE_PATH)`,
  ].join('\n');
}

function gateBuilder(thresholds: readonly string[]): string {
  return [
    'def thresholds() -> tuple[Threshold, ...]:',
    pythonDoc(
      'The tolerances the gate applies.\n\n' +
        '`max_regression` is a statistical tolerance, not an exact match: sampling a ' +
        'non-deterministic model twice never produces the same numbers, so the gate ' +
        'compares the mean over SAMPLES runs against the baseline.',
      INDENT,
    ),
    `${INDENT}return ${tupleLiteral(thresholds, INDENT, 'return ', '')}`,
  ].join('\n');
}

function metricsBuilder(
  inline: readonly string[],
  judge: string | undefined,
  scored: string | undefined,
): string {
  const header =
    judge === undefined
      ? ['def metrics() -> tuple[Metric, ...]:']
      : [
          'def metrics(',
          `${INDENT}judge_call: JudgeCall | None = None,`,
          ') -> tuple[Metric, ...]:',
        ];
  const body = [
    ...header,
    pythonDoc(
      judge === undefined && scored === undefined
        ? 'The metrics the spec declares for this eval.'
        : 'The metrics the spec declares for this eval, including the model-backed ones.',
      INDENT,
    ),
  ];
  if (judge === undefined && scored === undefined) {
    return [...body, `${INDENT}return ${tupleLiteral(inline, INDENT, 'return ', '')}`].join('\n');
  }
  return [
    ...body,
    `${INDENT}declared: list[Metric] = [${inline.join(', ')}]`,
    ...(judge === undefined
      ? []
      : [`${INDENT}if judge_call is not None:`, `${INDENT}${INDENT}declared.append(${judge})`]),
    ...(scored === undefined ? [] : [`${INDENT}declared.append(${scored})`]),
    `${INDENT}return tuple(declared)`,
  ].join('\n');
}

/**
 * The names an eval module records redacted.
 *
 * An eval renders a prompt outside any pipeline, so there is no single pipeline whose
 * `observability.redact` it inherits. The process-wide declaration is the floor and every
 * pipeline's own set is added to it: a value one pipeline refuses to record must not
 * become recordable by running the same prompt through an eval. Redacting more than the
 * pipelines do is the safe direction, and the reverse is the leak this exists to stop.
 */
function evalRedact(ir: IR): string[] {
  const names = new Set<string>(ir.observability.redact);
  for (const pipeline of ir.pipelines) {
    for (const name of pipeline.observability?.redact ?? []) names.add(name);
  }
  return [...names].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/**
 * The `render` call, wrapped when it would overflow the line.
 *
 * The argument list grew by one constant when a retrieval step started feeding the prompt,
 * and at that width the single-line form is longer than a line may be. `ruff format` is
 * gated in CI, so an over-long emission is a failing check rather than a cosmetic one.
 */
function renderCall(contextVariable: string | undefined): string[] {
  const args = [
    'PROMPT',
    'version=PROMPT_VERSION',
    contextVariable === undefined
      ? 'values={PROMPT_VARIABLE: case.input}'
      : 'values={PROMPT_VARIABLE: case.input, CONTEXT_VARIABLE: ""}',
  ];
  const head = `${INDENT}${INDENT}rendered = deps.prompts.render(`;
  const oneLineArgs = `${INDENT}${INDENT}${INDENT}${args.join(', ')},`;
  if (oneLineArgs.length + 1 <= MAX_LINE) {
    return [head, oneLineArgs, `${INDENT}${INDENT})`];
  }
  return [head, ...args.map((arg) => `${INDENT}${INDENT}${INDENT}${arg},`), `${INDENT}${INDENT})`];
}

function runnerBuilder(contextVariable: string | undefined, redacts: boolean): string {
  return [
    'def build_runner(deps: Deps) -> GatewayRunner:',
    pythonDoc(
      'The measurement, over the prompt the app actually renders.\n\n' +
        '`request_for` renders the same prompt and version the pipeline renders, with the ' +
        "case's input as the prompt's one variable, so the eval measures the prompt the " +
        "app sends rather than a paraphrase of it. The fallback chain is the pipeline's too, " +
        'so the measurement covers the app as wired rather than only its primary model.' +
        (contextVariable === undefined
          ? ''
          : ` The dataset row is one string, so the variable the pipeline's retrieve step ` +
            `feeds (${contextVariable}) is supplied empty: the prompt registry refuses a ` +
            'render that omits a variable the template uses, and the retrieved items are ' +
            'measured by a retrieval metric rather than by the model half of this eval.'),
      INDENT,
    ),
    '',
    `${INDENT}def request_for(case: EvalCase) -> CompletionRequest:`,
    ...renderCall(contextVariable),
    redacts
      ? `${INDENT}${INDENT}return CompletionRequest.prompt(` +
        'rendered.text, redactions=rendered.redactions(REDACT))'
      : `${INDENT}${INDENT}return CompletionRequest.prompt(rendered.text)`,
    '',
    `${INDENT}return GatewayRunner(`,
    `${INDENT}${INDENT}deps.gateway, MODEL, request_for=request_for, fallbacks=FALLBACKS.get(MODEL, ())`,
    `${INDENT})`,
  ].join('\n');
}

/**
 * The dataset expression a generated `run()` hands the harness.
 *
 * A `gate.ci` eval wraps the loader in `require_reviewed`, so a dataset that still holds
 * cases `aid trace export` produced and no human has read is refused instead of approving
 * a release. The guard is in the runtime, not inlined here: an emitted module that someone
 * hand-edits keeps the same refusal.
 */
function datasetExpression(ci: boolean): string {
  return ci ? 'require_reviewed(load_dataset(), eval_id=EVAL_ID)' : 'load_dataset()';
}

function runBuilder(samples: number, judged: boolean, ci: boolean): string {
  return [
    'async def run(deps: Deps | None = None) -> EvalRun:',
    pythonDoc(
      `Sample the dataset ${samples} times and return every metric's mean per run.`,
      INDENT,
    ),
    `${INDENT}container = build_deps() if deps is None else deps`,
    judged
      ? `${INDENT}judge_call = await gateway_judge(container.gateway, JUDGE_MODEL)`
      : undefined,
    `${INDENT}return await run_evaluation(`,
    `${INDENT}${INDENT}${datasetExpression(ci)},`,
    `${INDENT}${INDENT}build_runner(container),`,
    judged ? `${INDENT}${INDENT}metrics(judge_call),` : `${INDENT}${INDENT}metrics(),`,
    `${INDENT}${INDENT}runs=SAMPLES,`,
    `${INDENT}${INDENT}eval_id=EVAL_ID,`,
    `${INDENT})`,
  ]
    .filter((line): line is string => line !== undefined)
    .join('\n');
}

/**
 * The `DecisionDefinition(...)` a scored eval asks, hoisted to a module constant.
 *
 * Hoisted for the same reason as `ASSERT_EXPR`: the instruction and rubric literals are
 * long, so an inline argument would leave the line budget to chance. A module constant is
 * also what lets the runtime refuse a decision with fewer than two criteria while the
 * module is imported, rather than mid-run against a dataset row.
 */
function scoreDecisionConstant(decision: DecisionShape): string {
  const criteria = require(Array.isArray(decision.criteria)
    ? decision.criteria
    : undefined, `the ordered criteria of the '${decision.type}' decision '${decision.id}'`);
  const head = 'SCORE_DECISION = DecisionDefinition(';
  const args = [
    `id=${pythonString(decision.id)}`,
    `provider=${pythonString(decision.provider)}`,
    `model=${pythonString(decision.model)}`,
    `instructions=${pythonString(decision.instructions)}`,
    `criteria=${pythonTuple(criteria.map(pythonString))}`,
  ];
  const oneLine = `${head}${args.join(', ')})`;
  if (oneLine.length <= MAX_LINE) return oneLine;
  return [head, ...args.map((arg) => `${INDENT}${arg},`), ')'].join('\n');
}

export function emitEval(ir: IR, evaluation: EvalShape): EmittedFile {
  if (isRetrievalEval(evaluation)) {
    return emitRetrievalEval(ir, evaluation);
  }
  const subject = evalSubjectOf(ir, evaluation);
  if (subject.kind === 'agent') {
    return emitAgentEval(ir, evaluation, subject.agent.id);
  }
  const prompt = subject.prompt;
  const model = subject.model;
  const contextVariable = evalContextVariable(ir, evaluation, prompt);
  const variable = variableUnderTest(prompt, contextVariable);
  const judge = judgeAlias(evaluation);
  const schema = jsonSchemaMetric(evaluation);
  const bindings = metricBindings(evaluation);
  const inline = bindings.filter((binding) => binding.deterministic);
  const judged = usesJudge(evaluation);

  // A decision metric is model-backed too, so "not deterministic" no longer means "the
  // judge": pick by what the expression is, not by the flag both kinds share.
  const judgedMetric = judged
    ? require(bindings.find(
        (binding) => metricClass(binding.expression) === 'LlmJudge',
      ), `the judge metric of eval '${evaluation.id}'`)
    : undefined;

  const scored = evaluation.metrics.find((metric) => metric.kind === 'decision');
  const scoreDecision =
    scored === undefined || scored.kind !== 'decision'
      ? undefined
      : require(ir.decisions.find(
          (decision) => decision.id === scored.decision,
        ), `the decision '${scored.decision}' scored by eval '${evaluation.id}'`);

  const scoredMetric = bindings.find(
    (binding) => metricClass(binding.expression) === 'DecisionScore',
  );

  const scoreConstant =
    scoreDecision === undefined ? undefined : scoreDecisionConstant(scoreDecision);

  const rubric = evaluation.metrics.find((metric) => metric.kind === 'llm-judge')?.rubric ?? '';

  const runtimeEvals = [
    'BaselineGate',
    'Dataset',
    'EvalBaseline',
    ...bindings.map((binding) => metricClass(binding.expression)),
    judged ? 'gateway_judge' : undefined,
    'GatewayRunner',
    'Metric',
    evaluation.gate.ci ? 'require_reviewed' : undefined,
    'Threshold',
    'run_evaluation',
  ].filter((name): name is string => name !== undefined);

  const typeOnly = ['EvalCase', 'EvalRun', 'GateResult', judged ? 'JudgeCall' : undefined].filter(
    (name): name is string => name !== undefined,
  );

  // The asserted predicate is hoisted to a module constant rather than embedded in the
  // `AssertMetric(...)` call: the AST nests, and an inline literal would put a formatter
  // into the business of re-deciding where the call breaks. `pythonStatement` renders it
  // exactly as `ruff format` would, and the metric expression stays one short line. The
  // spec allows at most one assert per eval, so the fixed name is unambiguous.
  const asserted = evaluation.metrics.find((metric) => metric.kind === 'assert');
  const assertConstant =
    asserted === undefined || asserted.kind !== 'assert'
      ? undefined
      : pythonStatement('ASSERT_EXPR = ', asserted.expr);

  // A document that redacts nothing emits no constant, so an app whose traces carry no
  // declared-protected value keeps the module it always had.
  const redact = evalRedact(ir);
  const redactConstant =
    redact.length === 0 ? undefined : pythonTupleConstant('REDACT', redact.map(pythonString));

  const constants = [
    `EVAL_ID = ${pythonString(evaluation.id)}`,
    `MODEL = ${pythonString(model)}`,
    `PROMPT = ${pythonString(prompt.id)}`,
    `PROMPT_VERSION = ${pythonString(promptVersion(prompt.version))}`,
    `PROMPT_VARIABLE = ${pythonString(variable)}`,
    contextVariable === undefined
      ? undefined
      : `CONTEXT_VARIABLE = ${pythonString(contextVariable)}`,
    `SAMPLES = ${pythonNumber(evaluation.gate.samples)}`,
    `MAX_REGRESSION = ${pythonNumber(evaluation.gate.maxRegression)}`,
    judged ? `JUDGE_MODEL = ${pythonString(judge ?? '')}` : undefined,
    schema === undefined
      ? undefined
      : `JSON_SCHEMA = json.dumps(${className(schema.name)}.model_json_schema())`,
    `DATASET_PATH = ${pathExpression(datasetRelativePath(evaluation.dataset.uri ?? ''))}`,
    `BASELINE_PATH = ${pathExpression(baselineRelativePath(evaluation.id))}`,
    assertConstant,
    scoreConstant,
    redactConstant,
  ].filter((line): line is string => line !== undefined);

  const thresholds = inline.map((binding) => {
    // A floor belongs to the metric it floors: an `assert` metric is only meaningful
    // when every case passes, so its threshold carries the declared floor and the
    // runtime checks that floor before it looks at the regression delta.
    const floor = binding.name === 'assert' ? evaluation.gate.minMean : undefined;
    const minMean = floor === undefined ? '' : `, min_mean=${pythonNumber(floor)}`;
    return `Threshold(metric=${pythonString(binding.name)}, max_regression=MAX_REGRESSION${minMean})`;
  });

  return generated(
    evalModulePath(evaluation.id),
    assemble([
      HEADER,
      pythonDoc(
        `The \`${evaluation.id}\` eval${evaluation.description === undefined ? '.' : `: ${evaluation.description}`}\n\n` +
          `It samples the dataset ${evaluation.gate.samples} times against \`${model}\`, measuring ` +
          'the prompt the pipeline renders, and hands the result to a baseline gate. It never ' +
          'decides correctness itself: model output is not deterministic, so the gate compares ' +
          'a mean against a tolerance rather than a run against a stored string.',
      ),
      importBlock([
        [
          'import asyncio',
          schema === undefined ? undefined : 'import json',
          importFrom('pathlib', ['Path']),
          importFrom('typing', ['TYPE_CHECKING']),
        ].filter((line): line is string => line !== undefined),
        [
          importFrom('aid_runtime', ['CompletionRequest']),
          importFrom('aid_runtime.evals', runtimeEvals),
          ...(scoreConstant === undefined
            ? []
            : [importFrom('aid_runtime.agents', ['DecisionDefinition'])]),
        ],
        [
          importFrom('..deps', ['Deps', 'build_deps']),
          importFrom('..gateway.models', ['FALLBACKS']),
          ...(schema === undefined ? [] : [importFrom('..schemas', [className(schema.name)])]),
        ],
      ]),
      ['if TYPE_CHECKING:', `${INDENT}from aid_runtime.evals import ${typeOnly.join(', ')}`].join(
        '\n',
      ),
      constants.join('\n'),
      datasetLoader(schema !== undefined),
      baselineLoader(),
      gateBuilder(thresholds),
      metricsBuilder(
        inline.map((binding) => binding.expression),
        judgedMetric === undefined
          ? undefined
          : `LlmJudge(judge_call, rubric=${pythonString(rubric)})`,
        scoredMetric?.expression,
      ),
      runnerBuilder(contextVariable, redact.length > 0),
      runBuilder(evaluation.gate.samples, judged, evaluation.gate.ci),
      [
        'def gate(measured: EvalRun, baseline: EvalBaseline) -> GateResult:',
        pythonDoc(
          'Compare a measurement against the stored baseline. The tolerance comes from the ' +
            'spec, and the gate refuses to threshold on a metric a model produced.',
          INDENT,
        ),
        `${INDENT}return BaselineGate(thresholds(), metrics=metrics()).evaluate(measured, baseline)`,
      ].join('\n'),
      ...gateEntrypoints(),
    ]),
  );
}

/**
 * The module for an eval whose subject is an agent.
 *
 * Three things differ from the prompt module, and each follows from what an agent run is.
 * The subject is a loop rather than one completion, so the module drives the runtime's
 * `AgentEvalRunner` over the generated document and registers the same tools the app
 * registers -- the loop under measurement is the loop the service runs. There is no
 * `Deps`: an agent eval needs model providers and nothing else, and staying free of the app
 * container is what lets `AID_EVAL_TRANSCRIPT` replay a recording offline without a gateway,
 * a retriever or a settings singleton. And the metric set is the deterministic one only,
 * because every metric that matters here reads the trajectory the run produced; a
 * model-backed metric would need a second gateway whose calls a recording does not contain,
 * and `checkEvals` refuses it rather than emitting a module that cannot replay.
 *
 * Approval decisions reach the loop through the case, never through the module: a dataset
 * row declares the decisions its run needs, and a run that needs an approver and has none
 * blocks. That is what makes `approval-respected` measurable without the eval inventing a
 * decision the deployed service would not have made.
 */
function emitAgentEval(ir: IR, evaluation: EvalShape, agentId: string): EmittedFile {
  // `agent: true` is what lets `tool-trace` map at all: a prompt eval cannot measure a
  // trajectory, so the mapping is withheld from one and granted here. Without it every
  // metric of an agent eval maps to nothing and the module measures nothing.
  const inline = metricBindings(evaluation, { agent: true }).filter(
    (binding) => binding.deterministic,
  );
  const traced = evaluation.metrics.find(
    (metric): metric is Extract<MetricShape, { kind: 'tool-trace' }> =>
      metric.kind === 'tool-trace',
  );
  const forbidden = evaluation.metrics.find(
    (metric): metric is Extract<MetricShape, { kind: 'forbidden-tool' }> =>
      metric.kind === 'forbidden-tool',
  );
  // Whether a capture would record a model or the script standing in for one. Read from
  // the document rather than from the runtime, because the generated module refuses a
  // capture *before* running anything and cannot ask a provider that does not exist yet.
  const agent = require(ir.agents?.find(
    (candidate) => candidate.id === agentId,
  ), `agent '${agentId}'`);
  const model = require(ir.models.find(
    (candidate) => candidate.id === agent.model,
  ), `the model of agent '${agentId}'`);
  const scripted = model.provider === 'fake';

  const constants = [
    `EVAL_ID = ${pythonString(evaluation.id)}`,
    `AGENT = ${pythonString(agentId)}`,
    // A baseline records what it measured under `model`, and `aid eval --baseline` reads
    // that constant from every suite. An agent eval measures a loop, so naming the agent
    // under MODEL keeps that reader uniform instead of special-casing this module.
    'MODEL = AGENT',
    `TRANSCRIPT_ENV = ${pythonString(AGENT_TRANSCRIPT_ENV)}`,
    `RECORD_ENV = ${pythonString(AGENT_RECORD_ENV)}`,
    // A recording describes the document it was made under, so the file carries the
    // version that produced it rather than leaving a reader to guess.
    `SPEC_VERSION = ${pythonString(ir.specVersion)}`,
    // Whether the agent's model is the scripted one, decided here rather than read off the
    // document at run time: it is a property of the spec, and a module that had to inspect
    // its own document to answer it could not refuse a capture before running one.
    `SCRIPTED = ${scripted ? 'True' : 'False'}`,
    // The one live object a run mutates: `providers()` builds it when asked to capture, and
    // `save_recording()` writes it after the run. Module scope because the run, the gate and
    // the capture are three calls the harness makes in that order.
    '_RECORDER: RecordingProviders | None = None',
    `SAMPLES = ${pythonNumber(evaluation.gate.samples)}`,
    `MAX_REGRESSION = ${pythonNumber(evaluation.gate.maxRegression)}`,
    traced === undefined
      ? undefined
      : `${TOOL_TRACE_EXPECT} = ${tupleLiteral(
          traced.expect.map(pythonString),
          INDENT,
          `${TOOL_TRACE_EXPECT} = `,
        )}`,
    forbidden === undefined
      ? undefined
      : `${FORBIDDEN_TOOLS} = ${tupleLiteral(
          forbidden.forbid.map(pythonString),
          INDENT,
          `${FORBIDDEN_TOOLS} = `,
        )}`,
    `PROVIDER_KEYS = ${tupleLiteral(providerKeys(ir).map(pythonString), INDENT, 'PROVIDER_KEYS = ')}`,
    `DATASET_PATH = ${pathExpression(datasetRelativePath(evaluation.dataset.uri ?? ''))}`,
    `BASELINE_PATH = ${pathExpression(baselineRelativePath(evaluation.id))}`,
  ].filter((line): line is string => line !== undefined);

  const thresholds = inline.map((binding) => {
    const floor = binding.name === 'assert' ? evaluation.gate.minMean : undefined;
    const minMean = floor === undefined ? '' : `, min_mean=${pythonNumber(floor)}`;
    return `Threshold(metric=${pythonString(binding.name)}, max_regression=MAX_REGRESSION${minMean})`;
  });

  return generated(
    evalModulePath(evaluation.id),
    assemble([
      HEADER,
      pythonDoc(
        `The \`${evaluation.id}\` eval${evaluation.description === undefined ? '.' : `: ${evaluation.description}`}\n\n` +
          `It drives the \`${agentId}\` agent ${evaluation.gate.samples} times over the dataset, ` +
          'through the same loop and the same tools the service runs, and hands the result to ' +
          'a baseline gate. It never decides correctness itself: the metrics read the ' +
          'trajectory the run produced -- which tools were called, how many steps it took, ' +
          'what it spent -- and the gate compares a mean against a tolerance. A scripted or ' +
          'recorded provider fixes the model choices before the run starts, so this measures ' +
          'policy and plumbing (the step ceiling, the tool allow-list, approval handling, ' +
          'spend attribution) and not how a model would behave.',
      ),
      importBlock([
        [
          'import asyncio',
          'import os',
          importFrom('pathlib', ['Path']),
          importFrom('typing', ['TYPE_CHECKING']),
        ],
        [
          importFrom('aid_runtime.errors', ['EvalError']),
          importFrom('aid_runtime.evals', [
            'AgentEvalRunner',
            'BaselineGate',
            'Dataset',
            'EvalBaseline',
            ...inline.map((binding) => metricClass(binding.expression)),
            'Metric',
            ...(evaluation.gate.ci ? ['require_reviewed'] : []),
            'Threshold',
            'run_evaluation',
          ]),
          importFrom('aid_runtime.providers', [
            'Provider',
            'RecordedProvider',
            'RecordingProviders',
          ]),
        ],
        [
          importFrom('..agents', ['DOCUMENT']),
          importFrom('..gateway.models', ['default_providers']),
          importFrom('..tools', ['build_agent_tools']),
        ],
      ]),
      ['if TYPE_CHECKING:', `${INDENT}from aid_runtime.evals import EvalRun, GateResult`].join(
        '\n',
      ),
      constants.join('\n'),
      datasetLoader(false),
      baselineLoader(),
      [
        'def providers() -> dict[str, Provider]:',
        pythonDoc(
          'The model providers the run calls.\n\n' +
            'Three modes, and none of them implicit. With `AID_EVAL_TRANSCRIPT` set the run ' +
            'is offline: one recording replays every model call, so the eval takes the same ' +
            'path on a laptop as in CI and spends nothing. With `AID_EVAL_RECORD` set the run ' +
            'is live and keeps every call, so the same run can be written out as the ' +
            'recording the next one replays -- that is how a real-model trajectory becomes a ' +
            'committed fixture. With neither, the run is live and nothing is kept.\n\n' +
            'Replaying and capturing together is refused. A run that captured what it ' +
            'replayed would write a transcript of the recording it read: a copy that ' +
            'describes itself as a recording of this document while containing another ' +
            "one's turns.",
          INDENT,
        ),
        `${INDENT}global _RECORDER`,
        `${INDENT}recording = os.environ.get(TRANSCRIPT_ENV)`,
        `${INDENT}capturing = os.environ.get(RECORD_ENV)`,
        `${INDENT}if recording is not None and capturing is not None:`,
        `${INDENT}${INDENT}raise EvalError(`,
        `${INDENT}${INDENT}${INDENT}f"{TRANSCRIPT_ENV} and {RECORD_ENV} are both set: a run replays a recording "`,
        `${INDENT}${INDENT}${INDENT}"or captures one, never both. Unset one of them."`,
        `${INDENT}${INDENT})`,
        `${INDENT}if capturing is not None:`,
        `${INDENT}${INDENT}if SCRIPTED:`,
        `${INDENT}${INDENT}${INDENT}raise EvalError(`,
        `${INDENT}${INDENT}${INDENT}${INDENT}f"{RECORD_ENV} is set but this agent runs on the scripted provider: "`,
        `${INDENT}${INDENT}${INDENT}${INDENT}"a capture of it would record the script, not a model's calls. Point the agent "`,
        `${INDENT}${INDENT}${INDENT}${INDENT}"at a pinned provider to record a trajectory, or unset ${AGENT_RECORD_ENV}."`,
        `${INDENT}${INDENT}${INDENT})`,
        `${INDENT}${INDENT}target = Path(capturing)`,
        `${INDENT}${INDENT}if target.exists():`,
        `${INDENT}${INDENT}${INDENT}raise EvalError(`,
        `${INDENT}${INDENT}${INDENT}${INDENT}f"{target} already holds a recording and a capture never overwrites one: "`,
        `${INDENT}${INDENT}${INDENT}${INDENT}"delete it to record again, or point ${AGENT_RECORD_ENV} at a new path."`,
        `${INDENT}${INDENT}${INDENT})`,
        `${INDENT}${INDENT}_RECORDER = RecordingProviders(default_providers(), spec_version=SPEC_VERSION)`,
        `${INDENT}${INDENT}return _RECORDER.providers`,
        `${INDENT}if recording is None:`,
        `${INDENT}${INDENT}return default_providers()`,
        `${INDENT}replayed: Provider = RecordedProvider.from_path(Path(recording))`,
        // `dict.fromkeys` rather than a comprehension: the generated tree is linted with
        // `C4` on, and `{key: replayed for key in PROVIDER_KEYS}` is the exact shape C420
        // rejects -- every value is the same object, which is the point here.
        `${INDENT}return dict.fromkeys(PROVIDER_KEYS, replayed)`,
      ].join('\n'),
      [
        'def save_recording() -> None:',
        pythonDoc(
          'Write the capture this run was asked for, if it was asked for one.\n\n' +
            'Called after the run and before the gate. A run that failed its gate is exactly ' +
            'the run worth keeping -- the trajectory that found the regression is a better ' +
            'fixture than the one that passed -- and the verdict does not depend on the file, ' +
            'so writing first then judging keeps the two independent.\n\n' +
            'A run that captured nothing is refused rather than saved empty: a transcript ' +
            'with no call in it replays a run that never reached the model, which would ' +
            'gate the next run on a shorter trajectory than this one took.',
          INDENT,
        ),
        `${INDENT}if _RECORDER is None:`,
        `${INDENT}${INDENT}return`,
        `${INDENT}target = Path(os.environ[RECORD_ENV])`,
        `${INDENT}capture = _RECORDER.transcript()`,
        `${INDENT}if not capture:`,
        `${INDENT}${INDENT}raise EvalError(`,
        `${INDENT}${INDENT}${INDENT}f"this run was asked to record to {target} but made no model call, so there is nothing "`,
        `${INDENT}${INDENT}${INDENT}"to replay. Run it against a provider it can reach, or unset ${AGENT_RECORD_ENV}."`,
        `${INDENT}${INDENT})`,
        `${INDENT}capture.save(target)`,
      ].join('\n'),
      [
        'def provenance() -> str:',
        pythonDoc(
          "Where this run's model turns came from.\n\n" +
            '`scripted` when the agent is declared on the scripted provider, `recorded` when ' +
            'the run replayed a transcript, and `live` when a model was actually called -- ' +
            'with the capture path appended when one was written. Printed beside every ' +
            'summary because a green gate means something different in each mode: only a ' +
            'live run says anything about how the model behaves, and only a recorded one is ' +
            'the same measurement twice.',
          INDENT,
        ),
        `${INDENT}if SCRIPTED:`,
        `${INDENT}${INDENT}return "scripted"`,
        `${INDENT}capturing = os.environ.get(RECORD_ENV)`,
        `${INDENT}if capturing is not None:`,
        `${INDENT}${INDENT}return f"live, capturing to {capturing}"`,
        `${INDENT}if os.environ.get(TRANSCRIPT_ENV) is not None:`,
        `${INDENT}${INDENT}return "recorded"`,
        `${INDENT}return "live"`,
      ].join('\n'),
      [
        'def thresholds() -> tuple[Threshold, ...]:',
        pythonDoc(
          'The tolerances the gate applies.\n\n' +
            'Each threshold names a metric `metrics()` builds, so the two cannot drift. Every ' +
            'metric here reads the trajectory rather than judging the answer, so a threshold ' +
            'is a budget on the run: how many steps it took, which tools it reached for, what ' +
            'it cost. `max_regression` is a tolerance over the mean of SAMPLES runs, as ' +
            'everywhere else here.',
          INDENT,
        ),
        `${INDENT}return ${tupleLiteral(thresholds, INDENT, 'return ', '')}`,
      ].join('\n'),
      [
        'def metrics() -> tuple[Metric, ...]:',
        pythonDoc(
          'The metrics the spec declares for this eval, all of them read off the trajectory. ' +
            'A model-backed metric is refused at generation time rather than measured here, ' +
            "because a judge's calls are not in a recording and the two would disagree about " +
            'which run they measured.',
          INDENT,
        ),
        `${INDENT}return ${tupleLiteral(
          inline.map((binding) => binding.expression),
          INDENT,
          'return ',
          '',
        )}`,
      ].join('\n'),
      [
        'def build_runner() -> AgentEvalRunner:',
        pythonDoc(
          'The measurement, over the agent the app actually runs.\n\n' +
            'The runner is built from the generated document and the tools the app registers, ' +
            'so the loop under measurement is the loop the service runs, and a spec change ' +
            'that alters either changes what this measures. Approval decisions come from the ' +
            'case: a dataset row that declares them is the only way one arrives.',
          INDENT,
        ),
        `${INDENT}return AgentEvalRunner(DOCUMENT, AGENT, providers=providers(), tools=build_agent_tools())`,
      ].join('\n'),
      [
        'async def run() -> EvalRun:',
        pythonDoc(
          `Drive the agent over the dataset ${evaluation.gate.samples} times and return every ` +
            "metric's mean per run.",
          INDENT,
        ),
        `${INDENT}return await run_evaluation(`,
        `${INDENT}${INDENT}${datasetExpression(evaluation.gate.ci)},`,
        `${INDENT}${INDENT}build_runner(),`,
        `${INDENT}${INDENT}metrics(),`,
        `${INDENT}${INDENT}runs=SAMPLES,`,
        `${INDENT}${INDENT}eval_id=EVAL_ID,`,
        `${INDENT})`,
      ].join('\n'),
      [
        'def gate(measured: EvalRun, baseline: EvalBaseline) -> GateResult:',
        pythonDoc(
          'Compare a measurement against the stored baseline. The verdict is the shipped ' +
            "gate's: this module holds no comparison of its own.",
          INDENT,
        ),
        `${INDENT}return BaselineGate(thresholds(), metrics=metrics()).evaluate(measured, baseline)`,
      ].join('\n'),
      ...agentGateEntrypoints(),
    ]),
  );
}

/**
 * The three blocks an agent eval ends with.
 *
 * Separate from {@link gateEntrypoints} only in dropping `deps`: the agent harness needs no
 * app container, and the CLI runs `python -m app.generated.evals.<id>`, so `evaluate()` has
 * to be callable with nothing. The exit status and the summary are identical, because the
 * `evals` CI job reads the same two things from every generated module.
 */
function agentGateEntrypoints(): string[] {
  return [
    [
      'async def evaluate() -> GateResult:',
      pythonDoc(
        'Measure the agent and compare the result against the stored baseline.\n\n' +
          'A capture, when one was asked for, is written between the two: the gate is about to ' +
          'decide whether this run is good, and a trajectory worth keeping is worth keeping ' +
          'either way.',
        INDENT,
      ),
      `${INDENT}result = await run()`,
      `${INDENT}save_recording()`,
      `${INDENT}return gate(result, load_baseline())`,
    ].join('\n'),
    [
      'def main() -> int:',
      pythonDoc(
        'Run the gate, print its summary and where the run came from, and exit non-zero on a ' +
          'regression.\n\n' +
          'The provenance line is printed, not gated on: it reports what the run was, and a ' +
          'verdict that changed with the mode of the run would make the same suite mean ' +
          'different things on a laptop and in CI.',
        INDENT,
      ),
      `${INDENT}result = asyncio.run(evaluate())`,
      `${INDENT}print(result.summary())`,
      `${INDENT}print(f"provenance: {provenance()}")`,
      `${INDENT}return 1 if result.failures() else 0`,
    ].join('\n'),
    ['if __name__ == "__main__":', `${INDENT}raise SystemExit(main())`].join('\n'),
  ];
}

/**
 * The three blocks every generated eval ends with, whichever harness it drives.
 *
 * Shared rather than repeated: the exit status is the verdict the CLI and the `evals` CI job
 * both read, so a retrieval eval that exited differently from a classification eval would
 * make the two disagree about the same failure.
 */
function gateEntrypoints(): string[] {
  return [
    [
      'async def evaluate(deps: Deps | None = None) -> GateResult:',
      pythonDoc('Measure the app and compare the result against the stored baseline.', INDENT),
      `${INDENT}return gate(await run(deps=deps), load_baseline())`,
    ].join('\n'),
    [
      'def main() -> int:',
      pythonDoc('Run the gate, print its summary, and exit non-zero on a regression.', INDENT),
      `${INDENT}result = asyncio.run(evaluate())`,
      `${INDENT}print(result.summary())`,
      `${INDENT}return 1 if result.failures() else 0`,
    ].join('\n'),
    ['if __name__ == "__main__":', `${INDENT}raise SystemExit(main())`].join('\n'),
  ];
}

/**
 * The module for an eval every one of whose metrics is `retrieval`.
 *
 * The shape differs from the prediction-per-case module in three ways, and each follows from
 * what is measured. The subject is a retriever, so a dataset row is a *query* -- what a
 * support ticket asks is what the handbook is searched for -- and the expected documents and
 * `k` travel in `RetrievalCase`, which mirrors the IR's `retrieval` node field for field. The
 * gate is `RetrievalGate`, sampling the retriever the app itself is wired with, taken from
 * `Deps` so the measurement covers the app as configured rather than a private copy. And the
 * runtime is what decides which metrics a retrieval run produces, so the thresholds are built
 * from the metric objects rather than from names repeated here.
 */
function emitRetrievalEval(ir: IR, evaluation: EvalShape): EmittedFile {
  const metric = require(evaluation.metrics.find(
    (entry): entry is Extract<MetricShape, { kind: 'retrieval' }> => entry.kind === 'retrieval',
  ), `the retrieval metric of eval '${evaluation.id}'`);
  const retriever = require(retrievalEvalRetriever(
    ir,
    evaluation,
  ), `the retriever measured by eval '${evaluation.id}'`);

  const constants = [
    `EVAL_ID = ${pythonString(evaluation.id)}`,
    `RETRIEVER = ${pythonString(retriever)}`,
    // A baseline records what it measured under `model`, and `aid eval --baseline` reads
    // the constant from every suite. A retrieval eval measures a retriever, so naming it
    // under MODEL keeps that reader uniform instead of special-casing this module.
    'MODEL = RETRIEVER',
    `SAMPLES = ${pythonNumber(evaluation.gate.samples)}`,
    `MAX_REGRESSION = ${pythonNumber(evaluation.gate.maxRegression)}`,
    `EXPECT_DOCS = ${tupleLiteral(
      metric.expectDocs.map((doc) => pythonString(doc)),
      INDENT,
      'EXPECT_DOCS = ',
    )}`,
    `TOP_K = ${pythonNumber(metric.k)}`,
    `DATASET_PATH = ${pathExpression(datasetRelativePath(evaluation.dataset.uri ?? ''))}`,
    `BASELINE_PATH = ${pathExpression(baselineRelativePath(evaluation.id))}`,
  ];

  return generated(
    evalModulePath(evaluation.id),
    assemble([
      HEADER,
      pythonDoc(
        `The \`${evaluation.id}\` eval${evaluation.description === undefined ? '.' : `: ${evaluation.description}`}\n\n` +
          `It samples the retriever \`${retriever}\` ${evaluation.gate.samples} times over the ` +
          "dataset's queries, against the same retriever the app is wired with, and hands the " +
          'result to a baseline gate over the retrieval metrics the runtime ships. It never ' +
          "decides correctness itself: the expected documents and `k` are the spec's " +
          'declaration, and the gate compares a mean against a tolerance rather than a ranking ' +
          'against a stored order.',
      ),
      importBlock([
        [
          'import asyncio',
          importFrom('pathlib', ['Path']),
          importFrom('typing', ['TYPE_CHECKING']),
        ],
        [
          importFrom('aid_runtime', [
            'Dataset',
            'EvalBaseline',
            'RetrievalCase',
            'RetrievalGate',
            'RetrievalMetric',
            'Threshold',
            ...(evaluation.gate.ci ? ['require_reviewed'] : []),
            'retrieval_metrics',
          ]),
        ],
        [importFrom('..deps', ['Deps', 'build_deps'])],
      ]),
      [
        'if TYPE_CHECKING:',
        `${INDENT}from aid_runtime import ${['EvalRun', 'GateResult'].join(', ')}`,
      ].join('\n'),
      constants.join('\n'),
      datasetLoader(false),
      baselineLoader(),
      [
        'def thresholds() -> tuple[Threshold, ...]:',
        pythonDoc(
          'The tolerances the gate applies.\n\n' +
            'Each threshold names a metric `retrieval_metrics()` builds, so the two cannot ' +
            'drift: the runtime is what decides which metrics a retrieval run produces. As ' +
            'everywhere else here, `max_regression` is a tolerance over the mean of SAMPLES ' +
            'runs rather than an exact match.',
          INDENT,
        ),
        `${INDENT}return tuple(`,
        `${INDENT}${INDENT}Threshold(metric=metric.name, max_regression=MAX_REGRESSION)`,
        `${INDENT}${INDENT}for metric in retrieval_metrics()`,
        `${INDENT})`,
      ].join('\n'),
      [
        'def metrics() -> tuple[RetrievalMetric, ...]:',
        pythonDoc(
          'The retrieval metrics the runtime ships, in the order it ships them. The spec ' +
            'declares one `retrieval` metric because that is the question it asks -- did the ' +
            'right documents come back -- and the runtime answers it with the family of ' +
            'measurements that question needs.',
          INDENT,
        ),
        `${INDENT}return retrieval_metrics()`,
      ].join('\n'),
      [
        'def cases(dataset: Dataset) -> tuple[RetrievalCase, ...]:',
        pythonDoc(
          "The dataset's queries as retrieval cases.\n\n" +
            'A case carries the query and the documents that should answer it, and a dataset ' +
            'row is the query: what a ticket asks is what the handbook is searched for. ' +
            "`EXPECT_DOCS` and `TOP_K` come from the spec's metric, which is where the " +
            'expectation was declared, and they reach the runtime as typed fields rather than ' +
            'through the string-valued metadata a prediction case carries.',
          INDENT,
        ),
        '',
        `${INDENT}return tuple(`,
        `${INDENT}${INDENT}RetrievalCase(id=case.id, query=case.input, expect_docs=EXPECT_DOCS, k=TOP_K)`,
        `${INDENT}${INDENT}for case in dataset.cases`,
        `${INDENT})`,
      ].join('\n'),
      runBuilderForRetrieval(evaluation.gate.samples, evaluation.gate.ci),
      [
        'def gate(measured: EvalRun, baseline: EvalBaseline) -> GateResult:',
        pythonDoc(
          'Compare a measurement against the stored baseline. `RetrievalGate` samples the ' +
            "retriever itself, and the verdict is the shipped gate's: this module holds no " +
            'comparison of its own.',
          INDENT,
        ),
        `${INDENT}return RetrievalGate(thresholds(), metrics=metrics()).evaluate(measured, baseline)`,
      ].join('\n'),
      ...gateEntrypoints(),
    ]),
  );
}

function runBuilderForRetrieval(samples: number, ci: boolean): string {
  return [
    'async def run(deps: Deps | None = None) -> EvalRun:',
    pythonDoc(
      `Sample the dataset ${samples} times against the app's own retriever and return every ` +
        "metric's mean per run.",
      INDENT,
    ),
    `${INDENT}container = build_deps() if deps is None else deps`,
    `${INDENT}dataset = ${datasetExpression(ci)}`,
    `${INDENT}return await RetrievalGate(thresholds(), metrics=metrics()).sample(`,
    `${INDENT}${INDENT}cases(dataset),`,
    `${INDENT}${INDENT}container.retriever(RETRIEVER),`,
    `${INDENT}${INDENT}runs=SAMPLES,`,
    `${INDENT}${INDENT}dataset=dataset.name,`,
    `${INDENT}${INDENT}dataset_version=dataset.version,`,
    `${INDENT}${INDENT}eval_id=EVAL_ID,`,
    `${INDENT})`,
  ].join('\n');
}

export function emitEvalsInit(ir: IR): EmittedFile {
  const names = orderedEvals(ir).map((evaluation) => moduleName(evaluation.id));

  return generated(
    EVALS_INIT_PATH,
    assemble([
      HEADER,
      pythonDoc("The app's evals, one module each, named after the id the spec declares."),
      names.length === 0 ? undefined : importFrom('.', names),
      names.length === 0 ? undefined : `__all__ = [${names.map(pythonString).join(', ')}]`,
    ]),
  );
}
