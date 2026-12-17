/**
 * `app/generated/agents.py`: the spec's agents, the runtime built over them, and the
 * HTTP routes that reach it.
 *
 * The runtime ships the loop (`aid_runtime.agents.AgentRuntime`); this module is wiring,
 * not semantics. It carries three things and nothing else:
 *
 * 1. `DOCUMENT` -- the slice of the IR the agent runtime reads, as a Python literal. The
 *    runtime's `from_ir` is the only consumer, so the projection is written by hand here
 *    rather than by dumping the whole IR: a reader can see exactly which declarations
 *    cross the boundary, and a field the runtime does not read cannot sneak across.
 * 2. `build_runtime` -- one constructor over the app's own gateway and executor, so an
 *    agent route and a pipeline route price against the same ledger and call the same
 *    tool objects.
 * 3. The routes. `POST /agents/{agent_id}/run` starts a run. `POST /agents/resume` exists
 *    only when some agent can actually pause -- see below. When the spec also declares a
 *    `state` store, the app writes each paused run to it and `POST
 *    /agents/runs/{run_id}/resume` continues one by id.
 *
 * ## Why the resume route is conditional
 *
 * `RunStatus.PAUSED` is reachable from three independent sources, not one: a declared
 * `humanInTheLoop`, **any called tool with `requiresConfirmation`** (the loop checks the
 * tools before it consults `agent.approval`), and **any guardrail with `action: escalate`**
 * (the loop pauses at the `input`, `output` and `tool-call` stages with no approval
 * involved). Emitting the route only for a declared approval would ship an app that pauses
 * with no way to continue, so `hasResumeRoute` unions all three, and the route exists iff
 * some agent can pause by any of them.
 *
 * ## `/resume` accepts a checkpoint this app signed, and each one only once
 *
 * The body of a resume request *is* the checkpoint the previous call returned, and a
 * checkpoint replays a conversation and its pending tool calls -- including a held write
 * awaiting approval. Whoever holds one can continue that run, so the checkpoint is a bearer
 * capability over it rather than a resource with an owner.
 *
 * From spec 0.32 the route narrows that to something a holder cannot forge: when the spec
 * declares `state.signingKeyEnv`, `build_runtime` signs every checkpoint it returns and
 * `resume` verifies the signature before it continues. The signature covers everything but
 * itself -- the pending call and its arguments, the approval decision, the expiry and the
 * nonce -- so an edited answer, swapped arguments, an extended deadline and a replayed body
 * are each refused with a 403 that names which of the four happened. The nonce is claimed in
 * the store the spec's `state` points at, so a replay is refused by every replica rather
 * than only by the worker that issued the checkpoint.
 *
 * What this does *not* do is decide *who* may resume: the resume route trusts the checkpoint,
 * not a caller identity. Where the spec writes `identity.verifiedBy: aid`, the generated
 * `current_principal` verifies an OIDC token before the route runs; otherwise the deployment
 * still has to authenticate the caller in front of it. What the profile refuses is the
 * unsigned and the replayable case -- `profile: enterprise` makes both errors
 * (`ir/resume-unsigned`, `ir/resume-replay-weak`) and `profile: standard` warns about both,
 * because an unsigned checkpoint is only ever as good as the endpoint that accepts it.
 *
 * ## A declared `state` store moves the body from the caller to the app
 *
 * A checkpoint handed back to the caller is a capability, and it is only durable for as long
 * as the caller holds it: an approval that arrives on another replica, or after the pod that
 * paused the run has been replaced, has nothing to continue. When the spec declares a `state`
 * store the app writes every paused run to it and returns a `run_id` as well, and
 * `/agents/runs/{run_id}/resume` reads the body back. Two properties follow, and neither
 * rests on the caller behaving:
 *
 * - the resumed body was authored by this app, so a caller naming a run cannot edit the
 *   conversation, the pending call or the approval before continuing it;
 * - the row is claimed in the write that reads it, so an id resumes once across replicas
 *   rather than once per worker.
 *
 * The checkpoint route stays, because a caller that already holds one should not have to
 * round-trip through the store to use it -- and because a run paused before the store was
 * configured must still be resumable. What changes with the store is which path is
 * *durable*, and that is the honest distinction to describe: a checkpoint resumes the run it
 * carries, a run id resumes the run the app recorded.
 */

import type {
  AgentShape,
  AgentStateShape,
  DeploymentIdentityShape,
  GuardrailShape,
  IR,
  MemoryShape,
  ModelShape,
  ToolShape,
} from '@aid-framework/ir';
import { generatesVerifier, IDENTITY_GENERATED_MIN_VERSION } from '@aid-framework/ir';
import { specVersionAtLeast } from '@aid-framework/spec';

import { INDENT, MAX_LINE, pythonStatement, pythonString } from '../python.js';
import { assemble, HEADER, importBlock, importFrom, tupleLiteral } from '../template.js';
import { agentCanPause, agentModelClosure } from '../validate.js';
import type { EmittedFile } from './file.js';
import { GENERATED_ROOT, generated } from './file.js';
import { orderedAgents, orderedGuardrails, orderedMemory, orderedTools } from './order.js';
import { pythonDoc } from './text.js';

export const AGENTS_PATH = `${GENERATED_ROOT}/agents.py`;

/** Whether this app has any agent, and so whether `agents.py` exists at all. */
export function hasAgents(ir: IR): boolean {
  return (ir.agents ?? []).length > 0;
}

/** The agents that can end a run in `PAUSED`, in declared-id order. */
export function pausingAgents(ir: IR): AgentShape[] {
  return orderedAgents(ir).filter((agent) => agentCanPause(ir, agent));
}

/**
 * Whether this app needs the resume route.
 *
 * A property of the spec rather than of the emitted text, so a test can assert it on an
 * IR without diffing a file -- and so the route's presence cannot drift from the
 * predicate that justified it.
 */
export function hasResumeRoute(ir: IR): boolean {
  return pausingAgents(ir).length > 0;
}

/**
 * Whether this app writes a paused run somewhere a later request can read it.
 *
 * True exactly when a pausable agent resolved a `state`, which is what `ir/agents-state-store`
 * and `ir/resume-replay-weak` judge. With no store the app keeps the pre-store contract --
 * the checkpoint goes back to the caller and the run outlives the request, not the process --
 * and this module emits no `run_id` and no resume-by-id route rather than one that would
 * only work against the worker that paused the run.
 */
export function hasRunStore(ir: IR): boolean {
  return resumeState(ir) !== undefined;
}

/**
 * The identity configuration the generated verifier is compiled from, if any.
 *
 * `ir/identity-conflict` refuses two deployments that disagree about the provider, so the
 * first deployment naming `verifiedBy: aid` is the whole configuration: there is nothing to
 * merge and no choice for the generator to make. Reading it here rather than in the emitter
 * keeps the predicate assertable on an IR, so a test can ask whether an app verifies tokens
 * without diffing a file.
 */
export function generatedVerifierIdentity(ir: IR): DeploymentIdentityShape | undefined {
  // The literal is only reserved from `IDENTITY_GENERATED_MIN_VERSION`: an earlier document
  // naming a component that happens to be called `aid` named a component, and emitting a
  // verifier for it would change what that document means without it changing.
  if (!specVersionAtLeast(ir.specVersion, IDENTITY_GENERATED_MIN_VERSION)) return undefined;
  return ir.deployments.map((deployment) => deployment.identity).find(generatesVerifier);
}

/**
 * The store the emitted signer and nonce store read from.
 *
 * One route serves every pausable agent, so one store has to serve all of them, and
 * `ir/resume-key-conflict` is the gate that refuses a document whose pausable agents
 * disagree about the key, the store or the lifetime. Reading one declaration is therefore
 * exact rather than a guess. `agent.state` is the *projected* store -- `buildIR` resolves
 * the document-level `state` into every agent that declares none -- so an override is
 * already visible on the agent it belongs to and this does not walk up to the document.
 *
 * The first *declaring* agent wins rather than the first agent: a document where any
 * pausable agent names a key signs every checkpoint this route issues, which is the
 * stricter of the two readings and never weaker than what was declared. The looser
 * direction -- skipping the key because agent one did not name it -- would withdraw the
 * signature from the agent that asked for one.
 */
function resumeState(ir: IR): AgentStateShape | undefined {
  return pausingAgents(ir)
    .map((agent) => agent.state)
    .find((state) => state !== undefined);
}

/**
 * The declarations the emitted protection reads, as Python module constants.
 *
 * They are emitted rather than inlined so the value the app uses is visible at the top of
 * the file an operator is asked to configure, and so the docstring can point at a name.
 * `None` is a real value here: a spec that declares no `signingKeyEnv` is one that accepted
 * `ir/resume-unsigned`, and the emitted route then behaves exactly as it did before 0.32
 * instead of inventing a key.
 *
 * The lifetime has no `None` form. An undeclared `checkpointTtlMinutes` emits no constant at
 * all and the call omits `ttl_seconds`, so the runtime's own default is the only place the
 * number lives rather than a second copy here that can drift from it. The same holds for
 * `ttlHours`: undeclared, no retention constant is emitted and the store prunes nothing.
 */
function resumeConfig(state: AgentStateShape | undefined): string {
  const lines = [
    renderOptionalString('CHECKPOINT_SIGNING_KEY_ENV', state?.signingKeyEnv),
    renderOptionalString('CHECKPOINT_STATE_KIND', state?.kind),
    renderOptionalString('CHECKPOINT_STATE_URL_ENV', state?.urlEnv),
  ];
  if (state?.checkpointTtlMinutes !== undefined) {
    lines.push(`CHECKPOINT_TTL_SECONDS = ${state.checkpointTtlMinutes * 60}`);
  }
  if (state?.ttlHours !== undefined) {
    lines.push(`CHECKPOINT_RETAIN_SECONDS = ${state.ttlHours * 3600}`);
  }
  return lines.join('\n');
}

function renderOptionalString(name: string, value: string | undefined): string {
  return `${name}: str | None = ${value === undefined ? 'None' : pythonString(value)}`;
}

function omitUndefined(entries: Record<string, unknown>): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined) kept[key] = value;
  }
  return kept;
}

function modelEntry(model: ModelShape): Record<string, unknown> {
  return omitUndefined({
    id: model.id,
    provider: model.provider,
    modelId: model.modelId,
    capabilities: [...model.capabilities],
    limits: omitUndefined({
      contextTokens: model.limits.contextTokens,
      maxOutputTokens: model.limits.maxOutputTokens,
    }),
    costProfile:
      model.costProfile === undefined
        ? undefined
        : {
            inputPerMTok: model.costProfile.inputPerMTok,
            outputPerMTok: model.costProfile.outputPerMTok,
          },
    fallbacks: [...model.fallbacks],
  });
}

function toolEntry(tool: ToolShape): Record<string, unknown> {
  return omitUndefined({
    id: tool.id,
    name: tool.name,
    description: tool.description,
    sideEffects: tool.sideEffects,
    requiresConfirmation: tool.requiresConfirmation,
    auth: tool.auth,
  });
}

function memoryEntry(memory: MemoryShape): Record<string, unknown> {
  return omitUndefined({
    id: memory.id,
    kind: memory.kind,
    scope: memory.scope,
    tokenBudget: memory.tokenBudget,
    backend: memory.backend,
  });
}

function guardrailEntry(guardrail: GuardrailShape): Record<string, unknown> {
  return omitUndefined({
    id: guardrail.id,
    stages: [...guardrail.stages],
    policies: [...guardrail.policies],
    action: guardrail.action,
    redact: [...guardrail.redact],
    tools: [...guardrail.tools],
    onFail: omitUndefined({
      message: guardrail.onFail.message,
      fallbackPrompt: guardrail.onFail.fallbackPrompt,
      log: guardrail.onFail.log,
    }),
  });
}

function agentEntry(agent: AgentShape): Record<string, unknown> {
  return omitUndefined({
    id: agent.id,
    name: agent.name,
    instructions: agent.instructions,
    model: agent.model,
    tools: [...agent.tools],
    memory: [...agent.memory],
    guardrails: [...agent.guardrails],
    maxSteps: agent.maxSteps,
    maxTokensBudget: agent.maxTokensBudget,
    maxCostBudget: agent.maxCostBudget,
    onBudgetExhausted: agent.onBudgetExhausted ?? 'fail',
    handoffs: [...agent.handoffs],
    delegates: [...agent.delegates],
    engine: agent.engine,
    engineVersion: agent.engineVersion,
    humanInTheLoop: agent.humanInTheLoop,
  });
}

/**
 * The IR projection the runtime reads.
 *
 * Every collection an agent references is emitted whole rather than pruned to what one
 * agent names: `from_ir` resolves references and refuses a dangling one by name, and a
 * pruned document would turn that refusal into a claim this module makes silently.
 *
 * `models` is the exception, and it is a narrowing rather than a pruning.
 * `_model` builds a `ModelSpec` for every model in the document and refuses one with no
 * resolved `costProfile`, so a model outside the agent route's reach--the pipeline's
 * embedder, its reranker--would fail the whole document at construction, while emitting
 * every model the route *can* reach is exactly what correctness needs. `agentModelClosure`
 * is that set: each agent's model plus everything reachable through `fallbacks`, which the
 * loop passes to every gateway call. `checkAgents` refuses the closure if any member is
 * unpriced, so nothing is dropped here that was priced.
 *
 * The arrays are in declared-id order so the literal is a property of the IR, not of
 * authoring order.
 *
 * `prompts` is the other exception: it is assigned from the registry next to this literal
 * (see `PROMPT_DOCUMENT`), because the prompt modules already own that text.
 */
export function agentDocument(ir: IR): Record<string, unknown> {
  const document: Record<string, unknown> = {
    models: agentModelClosure(ir).map(modelEntry),
    tools: orderedTools(ir).map(toolEntry),
    memory: orderedMemory(ir).map(memoryEntry),
    guardrails: orderedGuardrails(ir).map(guardrailEntry),
    agents: orderedAgents(ir).map(agentEntry),
  };
  // The loop has no render to bind values from, so it learns them from the tool calls it
  // executes: `redact` is the list of field names whose values must not reach a span. It
  // is emitted only when something declared a name -- either explicitly or through the
  // sensitive set -- so an app that withholds nothing carries no empty block claiming it
  // was considered.
  if (ir.observability.redact.length > 0) {
    document.observability = { redact: [...ir.observability.redact] };
  }
  return document;
}

/**
 * The prompt entries `from_ir` resolves, borrowed from the registry rather than restated.
 *
 * `app/generated/prompts/` owns the prompt text and is the seam a business override
 * replaces, so a second copy here would be a copy an override silently misses: a pipeline
 * would answer with the override while an agent answered with the generated text. The
 * runtime's `PromptTemplate.template` is the same string `from_ir` reads verbatim -- the
 * generator refuses an agent prompt that declares variables, so nothing formats either
 * side and the two representations cannot differ while that refusal holds.
 */
const PROMPT_DOCUMENT = [
  'DOCUMENT["prompts"] = [',
  `${INDENT}{"id": template.name, "template": template.template} for template in TEMPLATES`,
  ']',
].join('\n');

const REQUEST = [
  'class AgentRunRequest(BaseModel):',
  pythonDoc('One user message for one agent.', INDENT),
  `${INDENT}model_config = ConfigDict(extra="forbid")`,
  '',
  `${INDENT}text: str = Field(min_length=1)`,
  `${INDENT}memory_key: str | None = None`,
].join('\n');

const RESUME_REQUEST = [
  'class AgentResumeRequest(BaseModel):',
  pythonDoc(
    'A checkpoint the caller already holds, and the answer to the question it asks. ' +
      'The runtime verifies its signature, its expiry and its nonce before it continues ' +
      'the run; see the module docstring for what that proves and what it does not.',
    INDENT,
  ),
  `${INDENT}model_config = ConfigDict(extra="forbid")`,
  '',
  `${INDENT}checkpoint: dict[str, Any]`,
  `${INDENT}decision: HumanDecision`,
].join('\n');

/**
 * The body of a resume by id: the answer, and nothing that identifies the run.
 *
 * The run id is the path, not a field, so a request cannot name one run in the URL and
 * another in the body. That is the whole difference between this shape and
 * `AgentResumeRequest`: a stored run does not need the caller to hand back a checkpoint,
 * because the app wrote the run down itself.
 */
const RUN_DECISION_REQUEST = [
  'class AgentDecisionRequest(BaseModel):',
  pythonDoc(
    'The answer to the question a stored run is asking. The run is named by the path.',
    INDENT,
  ),
  `${INDENT}model_config = ConfigDict(extra="forbid")`,
  '',
  `${INDENT}decision: HumanDecision`,
].join('\n');

/**
 * The signer and nonce store, or `(None, None)` when the spec declares no signing key.
 *
 * Both are read from the environment on each call rather than at import, which is how the
 * rest of this app reads its credentials: a supervisor that sets the variable before the
 * first request is the normal deployment shape, and a module that opened a database at
 * import could not be imported by a test that only wants `DOCUMENT`.
 *
 * `(None, None)` is not a fallback that weakens a declared spec -- it is the emitted form of
 * a spec that declared no key, and `ir/resume-unsigned` is the diagnostic that refuses it
 * under `profile: enterprise`. The store is resolved only when a signer exists, because a
 * nonce nothing claims is a variable the app has no reason to demand.
 */
function resumeProtection(ttl: boolean): string {
  const signer =
    ttl === true
      ? 'signer_from_env(CHECKPOINT_SIGNING_KEY_ENV, ttl_seconds=CHECKPOINT_TTL_SECONDS)'
      : 'signer_from_env(CHECKPOINT_SIGNING_KEY_ENV)';
  return [
    'def _resume_protection() -> tuple[CheckpointSigner | None, NonceStore | None]:',
    pythonDoc(
      'The signer and the store that refuses a spent checkpoint, or (None, None) when ' +
        'this spec declares no signing key.',
      INDENT,
    ),
    `${INDENT}if CHECKPOINT_SIGNING_KEY_ENV is None:`,
    `${INDENT}${INDENT}return None, None`,
    `${INDENT}return (`,
    `${INDENT}${INDENT}${signer},`,
    `${INDENT}${INDENT}nonce_store_from_env(CHECKPOINT_STATE_KIND, CHECKPOINT_STATE_URL_ENV),`,
    `${INDENT})`,
  ].join('\n');
}

function buildRuntime(resume: boolean, durable: boolean): string {
  const signature = [
    'def build_runtime(',
    `${INDENT}*,`,
    `${INDENT}gateway: ModelGateway,`,
    `${INDENT}tools: Iterable[Tool],`,
    ') -> AgentRuntime:',
    pythonDoc(
      'Build a runtime over this app, reusing the caller-supplied gateway and tools. ' +
        'Taking both as arguments rather than constructing them here is what keeps the agent ' +
        'route on the same ledger, the same provider overrides and the same tool objects as ' +
        'the pipeline routes: `AgentRuntime.from_ir` builds a gateway of its own from a ' +
        'provider mapping, which would put a second ledger and a second set of overrides ' +
        'beside the first, so the document is resolved by `from_ir` and the gateway is passed ' +
        'in instead.',
      INDENT,
    ),
  ];
  if (!resume) {
    return [
      ...signature,
      `${INDENT}return AgentRuntime(from_ir(DOCUMENT), gateway, tools=tools)`,
    ].join('\n');
  }
  return [
    ...signature,
    `${INDENT}signer, nonces = _resume_protection()`,
    `${INDENT}return AgentRuntime(`,
    `${INDENT}${INDENT}from_ir(DOCUMENT),`,
    `${INDENT}${INDENT}gateway,`,
    `${INDENT}${INDENT}tools=tools,`,
    `${INDENT}${INDENT}signer=signer,`,
    `${INDENT}${INDENT}nonces=nonces,`,
    ...(durable ? [`${INDENT}${INDENT}runs=_run_store(),`] : []),
    `${INDENT})`,
  ].join('\n');
}

/**
 * The store a paused run is written to, or nothing when the spec declares no `state`.
 *
 * Separate from `_resume_protection` on purpose. A signature and a store are two different
 * guarantees and a document may have one without the other: `ir/resume-unsigned` warns about
 * a store with no signing key, and that document still deserves a run that outlives its
 * process. Tying the two together would withdraw durability from exactly the documents the
 * gate merely warned about.
 *
 * `retain_seconds` is emitted only when `ttlHours` was declared. Passing a `None` here would
 * be indistinguishable from omitting it, so the argument itself is conditional -- there is
 * one form of "not declared" in the generated text, as there is in the spec.
 */
function runStore(retain: boolean): string {
  const args = [
    'CHECKPOINT_STATE_KIND',
    'CHECKPOINT_STATE_URL_ENV',
    ...(retain ? ['retain_seconds=CHECKPOINT_RETAIN_SECONDS'] : []),
  ];
  const oneLine = `${INDENT}return run_store_from_env(${args.join(', ')})`;
  const call =
    oneLine.length <= MAX_LINE
      ? [oneLine]
      : [
          `${INDENT}return run_store_from_env(`,
          ...args.map((arg) => `${INDENT}${INDENT}${arg},`),
          `${INDENT})`,
        ];
  return [
    'def _run_store() -> RunStore:',
    pythonDoc(
      'The store a paused run is written to, resolved from the environment per request.',
      INDENT,
    ),
    ...call,
  ].join('\n');
}

function response(resume: boolean, durable: boolean): string {
  const tail = durable
    ? ', and either `/agents/resume` or `/agents/runs/{run_id}/resume` takes back'
    : resume
      ? ', and is what `/agents/resume` takes back'
      : '';
  return [
    'class AgentRunResponse(BaseModel):',
    pythonDoc(
      'A run that finished, or one that stopped and is asking a question. `checkpoint` is ' +
        `present exactly when \`status\` is \`paused\`${tail}.` +
        (durable
          ? ' `run_id` names the stored run and is empty for a run that was not stored:' +
            ' only a paused run is written, so a finished run has nothing to continue.'
          : ''),
      INDENT,
    ),
    `${INDENT}model_config = ConfigDict(extra="forbid")`,
    '',
    `${INDENT}agent_id: str`,
    `${INDENT}status: str`,
    `${INDENT}answer: str = ""`,
    `${INDENT}cost_usd: float = 0.0`,
    `${INDENT}total_tokens: int = 0`,
    ...(durable ? [`${INDENT}run_id: str = ""`] : []),
    `${INDENT}pending: dict[str, Any] | None = None`,
    `${INDENT}checkpoint: dict[str, Any] | None = None`,
  ].join('\n');
}

/**
 * One keyword argument of a call whose value is a conditional expression.
 *
 * The wrapped branch is not decoration. Ruff's canonical form for an argument that does
 * not fit on its line is exactly this parenthesised one, but it *collapses* a parenthesised
 * argument that does fit -- so emitting the wrap unconditionally produces a file ruff
 * reformats, and `ruff format --check` fails on generated output. The budget counts the
 * trailing comma, which `pythonStatement`'s does not, because a comma is enough to push a
 * statement one column over.
 */
function conditionalArgument(name: string, subject: string, indent: string): string {
  const value = `None if ${subject} is None else ${subject}.model_dump(mode="json")`;
  const oneLine = `${indent}${name}=${value},`;
  if (oneLine.length <= MAX_LINE) return oneLine;
  return [`${indent}${name}=(`, `${indent}${INDENT}${value}`, `${indent}),`].join('\n');
}

function toResponse(durable: boolean): string {
  return [
    'def _response(result: RunResult) -> AgentRunResponse:',
    pythonDoc('A runtime result as the wire shape this module publishes.', INDENT),
    `${INDENT}checkpoint = result.checkpoint`,
    `${INDENT}pending = result.approval`,
    `${INDENT}return AgentRunResponse(`,
    `${INDENT}${INDENT}agent_id=result.agent_id,`,
    `${INDENT}${INDENT}status=str(result.status),`,
    `${INDENT}${INDENT}answer=result.answer,`,
    `${INDENT}${INDENT}cost_usd=result.cost_usd,`,
    `${INDENT}${INDENT}total_tokens=result.total_tokens,`,
    ...(durable ? [`${INDENT}${INDENT}run_id=result.run_id,`] : []),
    conditionalArgument('pending', 'pending', `${INDENT}${INDENT}`),
    conditionalArgument('checkpoint', 'checkpoint', `${INDENT}${INDENT}`),
    `${INDENT})`,
  ].join('\n');
}

const ROUTER = 'agent_router = APIRouter()';

/**
 * The one sentence a refused resume carries back to the caller, whatever went wrong.
 *
 * A single message for every reason is the point: "expired" and "tampered" and "not yours"
 * are three different facts to an operator reading the log and one fact to an
 * unauthenticated caller, namely that their body did not work. Returning the distinction
 * would let someone holding a guessed or borrowed checkpoint probe the verifier -- extend a
 * deadline until the message changes, then try the next field.
 */
const RESUME_REFUSED = `RESUME_REFUSED = ${pythonString(
  'this checkpoint was refused; the operator log records why',
)}`;

const LOGGER = [
  '#: Refusals are logged here rather than returned.',
  'logger = logging.getLogger(__name__)',
].join('\n');

const PRINCIPAL_DOC = pythonDoc(
  'Who the caller is, for the `auth` policies this app declares. No token verification is ' +
    'generated: this returns an anonymous, *unauthenticated* principal, so a tool whose policy ' +
    'is `isAuthenticated()` refuses the call instead of admitting every caller. The application ' +
    'that mounts this router replaces it -- `app.dependency_overrides[current_principal] = ' +
    'your_verifier` -- and names that verifier in `deployments.<id>.identity.verifiedBy`, which ' +
    '`enterprise` requires from spec 0.33. Write `verifiedBy: aid` instead to have AID emit the ' +
    'verifier for you.',
  INDENT,
);

const PRINCIPAL = [
  '#: The caller a generated route seeds: anonymous and unauthenticated on purpose, because',
  '#: this app declares no generated verifier.',
  'ANONYMOUS_PRINCIPAL = Principal.unauthenticated()',
  '',
  '',
  'def current_principal() -> Principal:',
  PRINCIPAL_DOC,
  `${INDENT}return ANONYMOUS_PRINCIPAL`,
].join('\n');

/**
 * The sentence a refused token carries back, whatever the verifier objected to.
 *
 * One message for every reason, for the reason `/agents/resume` has one: "expired",
 * "wrong audience" and "signed by nobody we trust" are three facts to an operator reading
 * the log and one fact to the caller, namely that the header did not work. The distinction
 * lives in `refusal.reason`, which is logged and never returned.
 */
const TOKEN_REFUSED = `TOKEN_REFUSED = ${pythonString(
  'the bearer token was refused; the operator log records why',
)}`;

/**
 * The one sentence a caller denied a tool sees. The policy that denied them is in the
 * operator log; the HTTP response says only that the call is not permitted.
 */
const TOOL_REFUSED = `TOOL_REFUSED = ${pythonString(
  'the caller is not permitted to run this tool',
)}`;

/**
 * The verifier, compiled from the deployment that asked for it.
 *
 * `ir/identity-conflict` refuses two deployments that disagree about the provider, and one
 * that declares an identity without asking for the verifier, so every declaration that
 * could reach this function says the same thing and there is nothing to merge. Only keys
 * the document actually states are passed, so the runtime's documented defaults stay the
 * single place a default lives and this file's diff tracks the spec rather than restating
 * it.
 *
 * The verifier applies to every route, including a deployment that declares no `identity`
 * at all, because one app has one `current_principal`. That is the stricter of the two
 * readings and never weaker than what was declared -- the same direction `resumeState`
 * takes for a checkpoint's signature -- and requiring a token where none was named is
 * fail-closed rather than fail-open.
 */
function verifier(identity: DeploymentIdentityShape): string {
  const args = [
    `issuer=${pythonString(identity.issuer)}`,
    `audience=${pythonString(identity.audience ?? '')}`,
    `jwks_uri=${pythonString(identity.jwksUri ?? '')}`,
  ];
  if (identity.subjectClaim !== undefined) {
    args.push(`subject_claim=${pythonString(identity.subjectClaim)}`);
  }
  if (identity.rolesClaim !== undefined)
    args.push(`roles_claim=${pythonString(identity.rolesClaim)}`);
  if (identity.scopesClaim !== undefined) {
    args.push(`scopes_claim=${pythonString(identity.scopesClaim)}`);
  }
  return [
    '#: The verifier this app was compiled with. `identity.verifiedBy: aid` asked for it, and',
    "#: the issuer, audience and key source are the deployment's rather than defaults.",
    'JWKS_VERIFIER = JwksVerifier(',
    ...args.map((arg) => `${INDENT}${arg},`),
    ')',
  ].join('\n');
}

/**
 * The dependency the routes seed, and the module-level state it reads.
 *
 * Two shapes for one name, because the two documents promise different things. With no
 * generated verifier this stays the anonymous seam it has been since agents were first
 * emitted: a placeholder an application overrides, which refuses nothing because it claims
 * nothing. With one it becomes a real check -- an absent, malformed, expired or wrongly
 * signed token is a 401 before any route body runs, so every `auth` policy downstream sees
 * an authenticated principal or no principal at all.
 */
function principalBlock(identity: DeploymentIdentityShape | undefined): string {
  if (identity === undefined) return PRINCIPAL;
  return [
    TOKEN_REFUSED,
    '',
    '',
    verifier(identity),
    '',
    '',
    'async def current_principal(',
    `${INDENT}authorization: Annotated[str | None, Header()] = None,`,
    ') -> Principal:',
    pythonDoc(
      'The caller, from the bearer token this app was built to verify. Verification is ' +
        'fail-closed: a token that is absent, malformed, expired, minted for another ' +
        'audience, or signed by a key the issuer does not publish is one opaque 401, and ' +
        'the reason is logged rather than returned. An unauthenticated principal is never ' +
        'produced, so `isAuthenticated()` policies are true for exactly the callers the ' +
        'issuer vouched for.',
      INDENT,
    ),
    `${INDENT}try:`,
    `${INDENT}${INDENT}return await JWKS_VERIFIER.principal_from_authorization(authorization)`,
    `${INDENT}except TokenRefusedError as refusal:`,
    `${INDENT}${INDENT}logger.warning("refused a bearer token: %s", refusal.reason)`,
    `${INDENT}${INDENT}raise HTTPException(`,
    `${INDENT}${INDENT}${INDENT}status_code=401,`,
    `${INDENT}${INDENT}${INDENT}detail=TOKEN_REFUSED,`,
    `${INDENT}${INDENT}${INDENT}headers={"WWW-Authenticate": "Bearer"},`,
    `${INDENT}${INDENT}) from refusal`,
  ].join('\n');
}

const RUN_ROUTE = [
  '@agent_router.post("/agents/{agent_id}/run", response_model=AgentRunResponse)',
  'async def run_agent(',
  `${INDENT}agent_id: str,`,
  `${INDENT}event: AgentRunRequest,`,
  `${INDENT}deps: Annotated[Deps, Depends(get_deps)],`,
  `${INDENT}principal: Annotated[Principal, Depends(current_principal)],`,
  ') -> AgentRunResponse:',
  pythonDoc(
    'Run one agent to a stop condition on one user message. The 404 is this app answering ' +
      'for its own declarations rather than the runtime raising out of the request. A ' +
      'guardrail block is a 400 and a denied tool grant is a 403; the same split the ' +
      'pipeline route makes between a refused input and a failed downstream.',
    INDENT,
  ),
  `${INDENT}if agent_id not in AGENT_IDS:`,
  `${INDENT}${INDENT}raise HTTPException(status_code=404, detail=f"unknown agent {agent_id!r}")`,
  `${INDENT}runtime = build_runtime(gateway=deps.gateway, tools=deps.agent_tools)`,
  `${INDENT}try:`,
  `${INDENT}${INDENT}result = await runtime.run(`,
  `${INDENT}${INDENT}${INDENT}agent_id, event.text, principal=principal, memory_key=event.memory_key`,
  `${INDENT}${INDENT})`,
  `${INDENT}except GuardrailBlockedError as exc:`,
  `${INDENT}${INDENT}raise HTTPException(status_code=400, detail=str(exc)) from exc`,
  `${INDENT}except ToolPermissionError as exc:`,
  `${INDENT}${INDENT}logger.warning("refused a tool call: %s", exc.reason)`,
  `${INDENT}${INDENT}raise HTTPException(status_code=403, detail=TOOL_REFUSED) from exc`,
  `${INDENT}return _response(result)`,
].join('\n');

const RESUME_ROUTE = [
  '@agent_router.post("/agents/resume", response_model=AgentRunResponse)',
  'async def resume_agent(',
  `${INDENT}event: AgentResumeRequest,`,
  `${INDENT}deps: Annotated[Deps, Depends(get_deps)],`,
  `${INDENT}principal: Annotated[Principal, Depends(current_principal)],`,
  ') -> AgentRunResponse:',
  pythonDoc(
    'Continue a paused run. Two different refusals, kept apart on purpose: a body that is ' +
      'not a checkpoint shape at all is a 422 naming the field, and a checkpoint this app ' +
      'issued but will not honour -- edited, expired, unsigned, already spent, or issued to ' +
      'another principal -- is one opaque 403. The reason is logged against the agent id and ' +
      'the checkpoint nonce and is deliberately absent from the response: the caller holds ' +
      'the checkpoint, so telling them which check failed would let them tune the next ' +
      'attempt. The principal is the resume owner, so a run paused with an identity can ' +
      `only be resumed by that identity.`,
    INDENT,
  ),
  `${INDENT}try:`,
  `${INDENT}${INDENT}checkpoint = AgentCheckpoint.model_validate(event.checkpoint)`,
  `${INDENT}except ValidationError as error:`,
  `${INDENT}${INDENT}raise HTTPException(status_code=422, detail=str(error)) from error`,
  `${INDENT}runtime = build_runtime(gateway=deps.gateway, tools=deps.agent_tools)`,
  `${INDENT}try:`,
  `${INDENT}${INDENT}result = await runtime.resume(checkpoint, event.decision, principal=principal)`,
  `${INDENT}except CheckpointRefusalError as refusal:`,
  `${INDENT}${INDENT}logger.warning(`,
  `${INDENT}${INDENT}${INDENT}"refused a resume for agent %s (nonce %s): %s",`,
  `${INDENT}${INDENT}${INDENT}checkpoint.agent_id,`,
  `${INDENT}${INDENT}${INDENT}checkpoint.integrity.nonce if checkpoint.integrity else None,`,
  `${INDENT}${INDENT}${INDENT}refusal.reason,`,
  `${INDENT}${INDENT})`,
  `${INDENT}${INDENT}raise HTTPException(status_code=403, detail=RESUME_REFUSED) from refusal`,
  `${INDENT}except GuardrailBlockedError as exc:`,
  `${INDENT}${INDENT}raise HTTPException(status_code=400, detail=str(exc)) from exc`,
  `${INDENT}except ToolPermissionError as exc:`,
  `${INDENT}${INDENT}logger.warning("refused a tool call: %s", exc.reason)`,
  `${INDENT}${INDENT}raise HTTPException(status_code=403, detail=TOOL_REFUSED) from exc`,
  `${INDENT}return _response(result)`,
].join('\n');

/**
 * The resume route for a run this app stored, emitted only when it stores one.
 *
 * A second route rather than a `run_id` alternative inside `AgentResumeRequest`, because the
 * two bodies are different sizes on purpose: a checkpoint is a bearer capability with a
 * signature to verify, an id is a reference the store resolves. One shape carrying either
 * would have to treat "both sent" and "neither sent" as validation cases, and `extra="forbid"`
 * means the shape cannot be widened without a spec change.
 *
 * The refusal is the same opaque 403 as `/agents/resume`, for the same reason -- but the
 * reason is logged against the run id instead of a nonce, since a caller naming an id never
 * held one. `unknown-run`, `expired` and `replayed` are all reachable here, so an id that
 * never existed and one already spent are indistinguishable to the caller, which is what
 * keeps a guessed id from confirming itself.
 */
function resumeRunCall(): string {
  const oneLine = `${INDENT}${INDENT}result = await runtime.resume_run(run_id, event.decision, principal=principal)`;
  if (oneLine.length <= MAX_LINE) return oneLine;
  return [
    `${INDENT}${INDENT}result = await runtime.resume_run(`,
    `${INDENT}${INDENT}${INDENT}run_id, event.decision, principal=principal`,
    `${INDENT}${INDENT})`,
  ].join('\n');
}

function resumeStoredRoute(): string {
  return [
    '@agent_router.post("/agents/runs/{run_id}/resume", response_model=AgentRunResponse)',
    'async def resume_stored_run(',
    `${INDENT}run_id: str,`,
    `${INDENT}event: AgentDecisionRequest,`,
    `${INDENT}deps: Annotated[Deps, Depends(get_deps)],`,
    `${INDENT}principal: Annotated[Principal, Depends(current_principal)],`,
    ') -> AgentRunResponse:',
    pythonDoc(
      'Continue a paused run by id. The stored body is the one this app wrote, so the ' +
        'caller cannot have edited it; the row is claimed as it is read, so the id resumes ' +
        'once. A run paused with an identity can only be resumed by that identity.',
      INDENT,
    ),
    `${INDENT}runtime = build_runtime(gateway=deps.gateway, tools=deps.agent_tools)`,
    `${INDENT}try:`,
    resumeRunCall(),
    `${INDENT}except CheckpointRefusalError as refusal:`,
    `${INDENT}${INDENT}logger.warning("refused a resume of run %s: %s", run_id, refusal.reason)`,
    `${INDENT}${INDENT}raise HTTPException(status_code=403, detail=RESUME_REFUSED) from refusal`,
    `${INDENT}except GuardrailBlockedError as exc:`,
    `${INDENT}${INDENT}raise HTTPException(status_code=400, detail=str(exc)) from exc`,
    `${INDENT}except ToolPermissionError as exc:`,
    `${INDENT}${INDENT}logger.warning("refused a tool call: %s", exc.reason)`,
    `${INDENT}${INDENT}raise HTTPException(status_code=403, detail=TOOL_REFUSED) from exc`,
    `${INDENT}return _response(result)`,
  ].join('\n');
}

function exports(ir: IR): string {
  const durable = hasRunStore(ir);
  const verifying = generatedVerifierIdentity(ir) !== undefined;
  const names = [
    'AGENT_IDS',
    'DOCUMENT',
    ...(verifying ? ['JWKS_VERIFIER'] : []),
    ...(verifying ? ['TOKEN_REFUSED'] : []),
    'agent_router',
    'build_runtime',
    'current_principal',
    ...(hasResumeRoute(ir) ? ['resume_agent'] : []),
    ...(durable ? ['resume_stored_run'] : []),
    'run_agent',
  ].map(pythonString);
  const oneLine = `__all__ = [${names.join(', ')}]`;
  if (oneLine.length <= MAX_LINE) return oneLine;
  return ['__all__ = [', ...names.map((name) => `${INDENT}${name},`), ']'].join('\n');
}

export function emitAgents(ir: IR): EmittedFile {
  const agents = orderedAgents(ir);
  const resume = hasResumeRoute(ir);
  const state = resumeState(ir);
  const ttl = state?.checkpointTtlMinutes !== undefined;
  const durable = hasRunStore(ir);
  const retain = state?.ttlHours !== undefined;
  const verifying = generatedVerifierIdentity(ir);
  const ids = agents.map((agent) => pythonString(agent.id));
  return generated(
    AGENTS_PATH,
    assemble([
      HEADER,
      pythonDoc(
        `The agents the \`${ir.project.name}\` app declares: the IR document the runtime ` +
          'reads, the factory that builds it over this app, and the routes that reach it.',
      ),
      importBlock([
        [
          'import logging',
          'from collections.abc import Iterable',
          'from typing import Annotated, Any',
        ],
        [
          importFrom('aid_runtime', [
            ...(resume ? ['AgentCheckpoint', 'CheckpointRefusalError', 'CheckpointSigner'] : []),
            'AgentRuntime',
            'GuardrailBlockedError',
            ...(resume ? ['HumanDecision'] : []),
            'ModelGateway',
            ...(resume ? ['NonceStore'] : []),
            'Principal',
            'RunResult',
            ...(durable ? ['RunStore'] : []),
            'Tool',
            'ToolPermissionError',
            ...(resume ? ['nonce_store_from_env'] : []),
            ...(durable ? ['run_store_from_env'] : []),
            ...(resume ? ['signer_from_env'] : []),
          ]),
          importFrom('aid_runtime.agents.ir', ['from_ir']),
          ...(verifying !== undefined
            ? [importFrom('aid_runtime.identity', ['JwksVerifier', 'TokenRefusedError'])]
            : []),
          importFrom('fastapi', [
            'APIRouter',
            'Depends',
            ...(verifying !== undefined ? ['Header'] : []),
            'HTTPException',
          ]),
          importFrom('pydantic', [
            'BaseModel',
            'ConfigDict',
            'Field',
            ...(resume ? ['ValidationError'] : []),
          ]),
        ],
        [importFrom('.deps', ['Deps', 'get_deps']), importFrom('.prompts', ['TEMPLATES'])],
      ]),
      `AGENT_IDS: tuple[str, ...] = ${tupleLiteral(ids, '', 'AGENT_IDS: tuple[str, ...] = ')}`,
      pythonStatement('DOCUMENT: dict[str, Any] = ', agentDocument(ir)),
      PROMPT_DOCUMENT,
      ...(resume ? [resumeConfig(state)] : []),
      REQUEST,
      ...(resume ? [RESUME_REQUEST] : []),
      ...(durable ? [RUN_DECISION_REQUEST] : []),
      response(resume, durable),
      ...(resume ? [resumeProtection(ttl)] : []),
      ...(durable ? [runStore(retain)] : []),
      buildRuntime(resume, durable),
      toResponse(durable),
      ROUTER,
      LOGGER,
      ...(resume ? [RESUME_REFUSED] : []),
      TOOL_REFUSED,
      principalBlock(verifying),
      RUN_ROUTE,
      ...(resume ? [RESUME_ROUTE] : []),
      ...(durable ? [resumeStoredRoute()] : []),
      exports(ir),
    ]),
  );
}
