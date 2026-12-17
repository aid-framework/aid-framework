/**
 * The provider-neutral deployment plan.
 *
 * This is the seam between what a spec knows and what an infrastructure emitter
 * renders. It derives *shape* — services, endpoints, env references, stores, tasks,
 * alarms — and never *scale*: a size, a region, an account id, a CIDR, or a secret
 * value is a business decision, so it cannot appear here (design §12.3). Both the
 * OpenTofu and the CDK backend render this one document, which is what keeps them
 * from becoming two truths.
 */

import type {
  AgentRuntimePlatform,
  AlertAggregate,
  AlertWindow,
  BedrockGuardrailPolicy,
  DecisionProvider,
  DeploymentEgress,
  DeploymentIngress,
  DeploymentTarget,
  GatewayAuthorizerShape,
  GatewayPolicyEngineShape,
  GatewayTargetShape,
  GuardrailEngine,
  GuardrailShape,
  IR,
  KnowledgeBaseEngine,
  ModelArmorGuardrailPolicy,
  Provider,
  StepShape,
  VectorStoreKind,
} from './shapes.js';
import { DEFAULT_KUBERNETES_NAMESPACE, isManagedRetriever, RUNTIME_CLOUDS } from './shapes.js';

/**
 * Bumped when the plan's shape changes incompatibly. Independent of `irVersion`:
 * the IR can change without changing what a deployment needs, and vice versa.
 */
export const DEPLOY_PLAN_VERSION = '1';

/**
 * The environment name a deployment exports a knowledge base's service id under.
 *
 * This is a contract with the runtime, not a convenience: `aid_runtime.retrieval`
 * computes the same name from the base id and reads it at first retrieve. The spelling
 * is duplicated rather than derived twice, so `knowledge-base-env.test.ts` can pin the
 * two computations to each other -- a plan that spelled it differently would deploy a
 * retriever that raises "no service id" while the resource sits created beside it.
 *
 * The prefix carries the engine because the two engines publish a different kind of
 * name: Bedrock hands back a service id, Vertex a corpus resource name. One shared
 * prefix would let a Bedrock id be read as a corpus path.
 */
export function knowledgeBaseEnvName(id: string, engine: KnowledgeBaseEngine): string {
  const prefix = engine === 'aws-bedrock' ? 'BEDROCK_KNOWLEDGE_BASE' : 'VERTEX_RAG_CORPUS';
  return `${prefix}_${environmentSlug(id)}`;
}

/**
 * The environment name a deployment exports a gateway's URL under.
 *
 * The runtime reads this to build its MCP client, so the spelling is a contract: the
 * emitted module exports the platform-assigned `gateway_url` and the runtime module
 * projects it into this variable. Derived from the gateway id alone because a gateway has
 * one authorizer and one endpoint; unlike a knowledge base, there is no engine to
 * distinguish, and no two gateways can share a URL.
 */
export function gatewayEnvName(id: string): string {
  return `AID_GATEWAY_${environmentSlug(id)}_URL`;
}

/**
 * Turn a base id into the upper-case fragment of an environment name.
 *
 * This is one pass over the id on purpose: a regular expression over a caller-supplied
 * string invites backtracking alerts, and the runtime computes the same fragment so the
 * two spellings have to agree. A run of separators collapses to a single `_`, runs at
 * either end are dropped, and anything not in `[A-Za-z0-9]` is a separator.
 */
function environmentSlug(id: string): string {
  let slug = '';
  let separatorPending = false;
  for (let i = 0; i < id.length; i++) {
    const code = id.charCodeAt(i);
    const alphanumeric =
      (code >= 0x30 && code <= 0x39) || // 0-9
      (code >= 0x41 && code <= 0x5a) || // A-Z
      (code >= 0x61 && code <= 0x7a); // a-z
    if (alphanumeric) {
      if (separatorPending) slug += '_';
      slug += id[i];
      separatorPending = false;
    } else if (slug.length > 0) {
      separatorPending = true;
    }
  }
  return slug.toUpperCase();
}

/**
 * One environment variable a service needs. A `secret` entry names a reference the
 * platform must resolve; it never carries the value, which is why the plan is safe
 * to commit and to diff in a pull request.
 */
export interface DeployEnvVar {
  name: string;
  secret: boolean;
  /** Only ever set for a non-secret declaration made in the spec. */
  value?: string;
  /** Which IR collection supplied the name, so a plan diff explains itself. */
  from: 'deployment' | 'store' | 'model' | 'decision' | 'agent';
}

export interface DeployEndpoint {
  /**
   * Pipeline id that serves this route, or `agents` for the generated agent router.
   *
   * The generated `py-fastapi` agent router serves every agent under `/agents/`, so a
   * project that declares an agent needs one catch-all route on the generated ingress.
   * `/agents/*` is the ALB path-pattern spelling; the serverless emitters translate the
   * same wildcard to API Gateway's `/{proxy+}` syntax.
   */
  pipeline: string;
  method: string;
  path: string;
}

/** The managed agent runtime a service is deployed onto, from spec 0.13. */
export interface DeployRuntime {
  platform: AgentRuntimePlatform;
  /** The cloud the platform runs on; a `--cloud` that disagrees is refused. */
  cloud: 'aws' | 'gcp';
  memory: { shortTerm: boolean };
  session: { ttlMinutes: number };
  /**
   * Id of the `DeployGateway` this runtime reaches over MCP, from spec 0.24. Present only
   * on `aws-agentcore`; the emitted runtime module projects that gateway's URL into the
   * environment and the role gains `bedrock-agentcore:InvokeGateway` on it alone.
   */
  gateway?: string;
}

export interface DeployService {
  /** Deployment id. */
  id: string;
  target: DeploymentTarget;
  streaming: boolean;
  endpoints: DeployEndpoint[];
  env: DeployEnvVar[];
  /** Logical secret names, sorted. Never values. */
  secrets: string[];
  /**
   * The pipeline a `target: batch` job runs once, by id, from spec 0.5.
   *
   * Optional because only a batch deployment names one, and because a job definition has
   * to be given the pipeline: the entrypoint resolves it only when the build deploys
   * exactly one. Absent on every other target, so an existing plan document is unchanged.
   */
  pipeline?: string;
  /** Providers the service may call, for an emitter to reason about egress. */
  providers: Provider[];
  /** Guardrail engines the service evaluates with, so an emitter can grant access. */
  guardrailEngines: GuardrailEngine[];
  /**
   * The managed guardrail this service wires, when the spec owns its policy. Absent means
   * either no managed guardrail or one the operator already owns, which the deployment
   * names through environment variables instead of provisioning.
   */
  managedGuardrail?: DeployManagedGuardrail;
  /** The managed agent runtime that runs this container service, when it declares one. */
  runtime?: DeployRuntime;
  /**
   * Where a `target: kubernetes` service lands on a cluster, from spec 0.36. Absent on
   * every other target, so the Helm module reads it with one presence check and every
   * other backend sees a plan document unchanged by the key's introduction.
   */
  kubernetes?: DeployKubernetes;
  /**
   * How the service is reachable, from spec 0.37. Present only when the deployment
   * declared a `network` block, so a plan written before the key existed is unchanged
   * and every emitter reads it with one presence check.
   */
  network?: DeployNetwork;
  /** Retriever ids whose corpus must exist before this service serves traffic. */
  ingest: string[];
}

/**
 * The network placement an emitter acts on.
 *
 * `ingress` is resolved (the spec's default is applied by the IR) because an emitter that
 * had to re-derive the default would be a second place the default can drift. `allowFrom`
 * and `egress` stay optional: absent means "the spec said nothing", which a module must
 * distinguish from an empty allow-list, since an empty one admits nobody.
 */
export interface DeployNetwork {
  ingress: DeploymentIngress;
  allowFrom?: string[];
  egress?: DeploymentEgress;
}
/**
 * The cluster placement the Helm chart renders, with the defaults the spec declined to
 * state resolved here rather than in the emitter.
 *
 * Resolving them once is what keeps the chart and `values.yaml` from disagreeing: the
 * namespace is a word in three templates, and a default spelled in each is a default that
 * drifts.
 */
export interface DeployKubernetes {
  /** The namespace the release installs into; `default` when the spec named none. */
  namespace: string;
  ingress?: { host: string; className: string; tlsSecret?: string };
}

/** The managed policy a service's guardrail owns, spelled spec-side. */
export type DeployManagedGuardrail =
  | {
      engine: 'bedrock';
      /** The guardrail declaration id; the provisioned resource carries it in its name. */
      id: string;
      action: GuardrailShape['action'];
      message: string;
      policy: BedrockGuardrailPolicy;
    }
  | {
      engine: 'model-armor';
      id: string;
      action: GuardrailShape['action'];
      message: string;
      policy: ModelArmorGuardrailPolicy;
    };

export interface DeployStore {
  id: string;
  kind: VectorStoreKind;
  /** Logical name from the store's `env:NAME` uri. Never the uri itself. */
  secretRef?: string;
  /** A managed PostgreSQL needs `CREATE EXTENSION vector` from an app-run migration. */
  requiresExtension?: 'vector';
  /** Retriever ids reading from this store. */
  retrievers: string[];
}

export interface DeployKnowledgeBase {
  id: string;
  engine: KnowledgeBaseEngine;
  dataSource: { kind: 's3' | 'gcs'; uri: string };
  chunking: { strategy: 'fixed' | 'recursive' | 'code'; size: number; overlap: number };
  /** The spec's model alias, which the runtime config also uses. */
  embedModel: string;
  /**
   * The provider's own model id for `embedModel`, resolved from the build's models.
   * The infra needs it because a knowledge base names an embedding model by the
   * provider's identifier -- an alias is a spec word, and no cloud has ever heard of
   * it. Resolved here, once, so a backend cannot invent a second mapping.
   */
  embedModelId: string;
  /**
   * The environment name the deployment exports this base's service id under. Computed
   * here so every backend spells it the one way the runtime reads it.
   */
  envName: string;
  filterable: string[];
  vectorStore: { kind: 'provisioned' | 'existing'; arn?: string };
  /** Retriever ids that read this base. */
  retrievers: string[];
  /**
   * Delete protection is on by default for both engines. A knowledge base holds the
   * indexed corpus, and re-ingesting it costs money and API calls; a `destroy` that
   * removes it should be a deliberate change to the module, not a side effect of an
   * upstream rename. The emitter renders this as `prevent_destroy`.
   */
  preventDestroy: true;
}

/**
 * A managed MCP gateway the deployment creates, from spec 0.24, plus the two names an
 * emitter needs to wire a runtime to it. The `gateway_url` is assigned by the platform at
 * apply time, so the plan cannot carry it; it carries the environment variable the URL is
 * projected into instead, which is what the runtime reads.
 */
export interface DeployGateway {
  id: string;
  description?: string;
  authorizer: GatewayAuthorizerShape;
  targets: GatewayTargetShape[];
  /** The Cedar policy engine attached to this gateway, when the spec declares one. */
  policyEngine?: GatewayPolicyEngineShape;
  /**
   * The environment variable this gateway's URL is projected into for every runtime that
   * declares `runtime.gateway`. Derived here so the module and the runtime cannot spell
   * it differently.
   */
  envName: string;
  /** Ids of the deployments that reach this gateway, sorted. */
  runtimes: string[];
  /**
   * The cloud the gateway is created on. Always `aws`: a gateway is an AgentCore resource,
   * and both the CLI and the validator refuse one for a Google Cloud deploy. Carried so
   * the refusal and the emitter read one field instead of restating the platform.
   */
  cloud: 'aws';
}

export interface DeployTask {
  id: string;
  kind: 'ingest' | 'eval';
  /** Retriever or eval id. */
  source: string;
  schedule?: string;
}

/**
 * An alarm hook. Deliberately carries the metric and not the threshold: the budget
 * value is a cost decision, and the IR already enforces it at runtime.
 */
export interface DeployAlarm {
  id: string;
  metric: 'agent.cost' | 'agent.tokens' | 'eval.cost' | 'eval.latency.p95';
  /** Agent or eval id. */
  source: string;
}

/**
 * An alarm policy the document declared, resolved for the emitter.
 *
 * `unit` is derived here rather than declared: a `threshold` is a bare number and the
 * metric decides whether it means dollars, tokens or milliseconds. Carrying the unit on
 * the plan means the emitted alarm description and the spec author cannot disagree about
 * what the number is, which is the one thing that would make a correct alarm unreadable.
 */
export interface DeployAlert {
  id: string;
  metric: DeployAlarm['metric'];
  window: AlertWindow;
  aggregate: AlertAggregate;
  threshold: number;
  unit: 'usd' | 'tokens' | 'ms';
  /** The agent or eval whose series this watches. Absent watches the whole environment. */
  source?: string;
}

/** The unit a threshold is expressed in, decided by the metric and never by the author. */
export function alertUnit(metric: DeployAlarm['metric']): DeployAlert['unit'] {
  if (metric === 'eval.latency.p95') return 'ms';
  if (metric === 'agent.tokens') return 'tokens';
  return 'usd';
}

export interface DeployPlan {
  planVersion: string;
  project: { name: string; namespace: string };
  services: DeployService[];
  stores: DeployStore[];
  knowledgeBases: DeployKnowledgeBase[];
  gateways: DeployGateway[];
  tasks: DeployTask[];
  alarms: DeployAlarm[];
  /**
   * The alarm policies the document declared, from spec 0.30. Empty for every earlier
   * document, which is why `alerts` is a collection rather than an optional field: an
   * emitter reads it without a presence check, and an empty list emits no module.
   *
   * Separate from `alarms` on purpose. `alarms` records that a budget *exists*, carrying
   * no threshold because the IR enforces the ceiling in-process. `alerts` records that a
   * human asked to be paged, carrying the threshold and window that decision needs. The
   * two name the same measurements and answer different questions, and collapsing them
   * would make a budget silently become a page.
   */
  alerts: DeployAlert[];
  /**
   * The audit destination the document pins, if it pins one. Project-level rather than
   * per service because an audit record is written by the environment, not by one
   * deployment: the plan has one audit module, and `profileGate` refuses a document whose
   * deployments disagree so this single value is never an arbitrary pick.
   *
   * The destination's *location* is deliberately absent. It is the env root's `region`
   * input, because a spec that pins no region must not be handed a baked one (design
   * §12.2) -- and the region a deployment pins is already checked against its cloud by
   * the profile gate before any of this is derived.
   */
  audit?: DeployAudit;
  /**
   * The evaluation trace archive declared under `observability.archive`, from spec 0.41.
   * Absent when the document declares none, so every plan written before the lane existed
   * is byte-identical.
   */
  archive?: DeployArchive;
}

/**
 * The evaluation archive destination the plan carries to infrastructure emitters.
 *
 * `uriEnv` is the *name* of the variable holding the destination, never its value. The
 * managed flag is carried because only a managed archive has a bucket to create and a
 * write-only grant to attach; a bring-your-own destination is supplied through the
 * deployment's own environment and needs no provider resource.
 */
export interface DeployArchive {
  kind: 'filesystem' | 's3' | 'gcs' | 'azure-blob';
  uriEnv: string;
  sampleRate: number;
  managed: boolean;
  retentionDays?: number;
}

export interface DeployAudit {
  /** `azure-monitor` is a declared sink: no workspace or diagnostic setting is emitted. */
  sink: 'cloudwatch' | 's3' | 'gcs' | 'bigquery' | 'azure-monitor';
  /** Omitted means the sink's own default; AID does not invent a retention policy. */
  retentionDays?: number;
}

/**
 * Derives the plan from a built IR. Pure and deterministic: the same IR always
 * produces the same plan, and every collection is sorted so a diff is meaningful.
 */
export function buildDeployPlan(ir: IR): DeployPlan {
  const endpoints = httpEndpoints(ir);
  const providers = uniqueSorted(ir.models.map((model) => model.provider));
  const ingest = uniqueSorted(ir.retrievers.map((retriever) => retriever.id));
  const guardrailEngines = uniqueSorted(
    (ir.guardrails ?? []).map((guardrail) => guardrail.engine),
  ) as GuardrailEngine[];
  const managed = (ir.guardrails ?? []).find(
    (guardrail) =>
      (guardrail.engine === 'bedrock' && guardrail.bedrock !== undefined) ||
      (guardrail.engine === 'model-armor' && guardrail.modelArmor !== undefined),
  );

  const services: DeployService[] = ir.deployments.map((deployment) => {
    const service: DeployService = {
      id: deployment.id,
      target: deployment.target,
      streaming: deployment.streaming,
      endpoints: endpoints.map((endpoint) => ({ ...endpoint })),
      env: serviceEnv(ir, deployment.env),
      secrets: serviceSecrets(ir, deployment),
      providers,
      guardrailEngines,
      ingest,
    };
    if (deployment.pipeline !== undefined) service.pipeline = deployment.pipeline;
    if (deployment.kubernetes !== undefined) {
      service.kubernetes = {
        namespace: deployment.kubernetes.namespace ?? DEFAULT_KUBERNETES_NAMESPACE,
        ...(deployment.kubernetes.ingress !== undefined
          ? { ingress: { ...deployment.kubernetes.ingress } }
          : {}),
      };
    }
    if (deployment.network !== undefined) {
      service.network = {
        ingress: deployment.network.ingress,
        ...(deployment.network.allowFrom === undefined
          ? {}
          : { allowFrom: [...deployment.network.allowFrom] }),
        ...(deployment.network.egress === undefined ? {} : { egress: deployment.network.egress }),
      };
    }
    if (deployment.runtime !== undefined) {
      service.runtime = {
        ...deployment.runtime,
        cloud: RUNTIME_CLOUDS[deployment.runtime.platform],
      };
    }
    if (managed?.bedrock !== undefined) {
      service.managedGuardrail = {
        engine: 'bedrock',
        id: managed.id,
        action: managed.action,
        message: managed.onFail.message,
        policy: managed.bedrock,
      };
    } else if (managed?.modelArmor !== undefined) {
      service.managedGuardrail = {
        engine: 'model-armor',
        id: managed.id,
        action: managed.action,
        message: managed.onFail.message,
        policy: managed.modelArmor,
      };
    }
    return service;
  });

  const stores: DeployStore[] = ir.stores
    .map((store) => {
      const plan: DeployStore = {
        id: store.id,
        kind: store.kind,
        retrievers: uniqueSorted(
          ir.retrievers
            .filter((retriever) => !isManagedRetriever(retriever))
            .filter((retriever) => retriever.store === store.id)
            .map((retriever) => retriever.id),
        ),
      };
      const secretRef = envName(store.uri);
      if (secretRef !== undefined) plan.secretRef = secretRef;
      if (store.kind === 'pgvector') plan.requiresExtension = 'vector';
      return plan;
    })
    .sort((left, right) => compare(left.id, right.id));

  const modelsByAlias = new Map(ir.models.map((model) => [model.id, model]));
  const knowledgeBases: DeployKnowledgeBase[] = ir.knowledgeBases
    .map((base) => {
      // The knowledge-base gate has already refused an alias nothing resolves, so a
      // miss here means the plan was built from an ungated IR. Emitting the alias as
      // the provider's model id would be worse than stopping: every engine would
      // refuse it at apply time, far from the spec that caused it.
      const embedding = modelsByAlias.get(base.embedModel);
      if (embedding === undefined) {
        throw new Error(
          `knowledge base "${base.id}" embeds with "${base.embedModel}", which is not a model alias`,
        );
      }
      return {
        id: base.id,
        engine: base.engine,
        dataSource: { ...base.dataSource },
        chunking: { ...base.chunking },
        embedModel: base.embedModel,
        embedModelId: embedding.modelId,
        envName: knowledgeBaseEnvName(base.id, base.engine),
        filterable: [...base.filterable],
        vectorStore: { ...base.vectorStore },
        retrievers: uniqueSorted(
          ir.retrievers
            .filter(isManagedRetriever)
            .filter((retriever) => retriever.knowledgeBase === base.id)
            .map((retriever) => retriever.id),
        ),
        preventDestroy: true as const,
      };
    })
    .sort((left, right) => compare(left.id, right.id));

  const gateways: DeployGateway[] = ir.gateways
    .map((gateway) => {
      const planned: DeployGateway = {
        id: gateway.id,
        authorizer: gateway.authorizer,
        targets: gateway.targets,
        envName: gatewayEnvName(gateway.id),
        runtimes: uniqueSorted(
          ir.deployments
            .filter((deployment) => deployment.runtime?.gateway === gateway.id)
            .map((deployment) => deployment.id),
        ),
        cloud: 'aws',
      };
      if (gateway.description !== undefined) planned.description = gateway.description;
      if (gateway.policyEngine !== undefined) planned.policyEngine = gateway.policyEngine;
      return planned;
    })
    .sort((left, right) => compare(left.id, right.id));

  const tasks: DeployTask[] = [
    // A managed base ingests inside the engine, so it schedules nothing here. Left in
    // this list it would become a local job that embeds the corpus a second time.
    ...ir.retrievers
      .filter((retriever) => !isManagedRetriever(retriever))
      .map((retriever) => {
        const task: DeployTask = {
          id: `ingest-${retriever.id}`,
          kind: 'ingest',
          source: retriever.id,
        };
        if (retriever.refresh.schedule !== undefined) task.schedule = retriever.refresh.schedule;
        return task;
      }),
    ...ir.evals.map((evalSuite) => ({
      id: `eval-${evalSuite.id}`,
      kind: 'eval' as const,
      source: evalSuite.id,
    })),
  ].sort((left, right) => compare(left.id, right.id));

  const plan: DeployPlan = {
    planVersion: DEPLOY_PLAN_VERSION,
    project: { name: ir.project.name, namespace: ir.project.namespace },
    services,
    stores,
    knowledgeBases,
    gateways,
    tasks,
    alarms: alarms(ir),
    alerts: alerts(ir),
  };

  // Deployments are sorted, so the first declared audit is deterministic. `profileGate`
  // refuses a document whose deployments disagree, which is what keeps this from being an
  // arbitrary pick between two destinations.
  const declared = ir.deployments.find((deployment) => deployment.audit !== undefined)?.audit;
  if (declared !== undefined) {
    plan.audit =
      declared.retentionDays === undefined
        ? { sink: declared.sink }
        : { sink: declared.sink, retentionDays: declared.retentionDays };
  }

  // The archive is a project-level declaration like `audit`, not a per-deployment one:
  // one bucket module and one write grant serve every workload in the environment.
  const archive = ir.observability?.archive;
  if (archive !== undefined) {
    plan.archive = {
      kind: archive.kind,
      uriEnv: archive.uriEnv,
      sampleRate: archive.sampleRate,
      managed: archive.managed === true,
      ...(archive.retentionDays === undefined ? {} : { retentionDays: archive.retentionDays }),
    };
  }

  return plan;
}

/**
 * Routes the app serves: HTTP-triggered pipelines, plus the generated agent router.
 *
 * Only `py-fastapi` publishes the `/agents/` routes today; the TypeScript target emits no
 * agent routes, so a TypeScript-only project must not be given an ingress path that its
 * app answers with 404. The agents are app-wide rather than per deployment, matching the
 * generated router, so every deployment that serves the app receives the same routes.
 */
function httpEndpoints(ir: IR): DeployEndpoint[] {
  const endpoints: DeployEndpoint[] = [];
  for (const pipeline of ir.pipelines) {
    if (pipeline.trigger.kind !== 'http') continue;
    endpoints.push({
      pipeline: pipeline.id,
      method: pipeline.trigger.method,
      path: pipeline.trigger.path,
    });
  }
  if (ir.agents.length > 0 && ir.project.targets.includes('py-fastapi')) {
    endpoints.push({ pipeline: 'agents', method: 'post', path: '/agents/*' });
  }
  return endpoints.sort(
    (left, right) => compare(left.path, right.path) || compare(left.method, right.method),
  );
}

/**
 * The service's environment, in precedence order: what the deployment declared,
 * then what a store's uri implies, then a model's API-key name. The first source to
 * claim a name wins, so a spec can always override a derived variable explicitly.
 */
/**
 * The env an agent's resume route reads: the store a spent checkpoint is claimed in, and
 * the key that proves one was issued here. The generated app raises ConfigurationError on
 * its first pause unless both are set, so the plan has to name them rather than leave the
 * operator to work them out from the spec.
 */
function agentStateEnv(ir: IR): { name: string; secret: boolean }[] {
  const found: { name: string; secret: boolean }[] = [];
  for (const agent of ir.agents) {
    const store = agent.state;
    if (store === undefined) continue;
    if (store.signingKeyEnv !== undefined) {
      found.push({ name: store.signingKeyEnv, secret: true });
    }
    found.push({ name: store.urlEnv, secret: true });
  }
  return found;
}

function serviceEnv(
  ir: IR,
  declared: { name: string; value?: string; secret?: boolean }[],
): DeployEnvVar[] {
  const byName = new Map<string, DeployEnvVar>();

  for (const entry of declared) {
    const variable: DeployEnvVar = {
      name: entry.name,
      secret: entry.secret === true,
      from: 'deployment',
    };
    if (entry.value !== undefined) variable.value = entry.value;
    byName.set(entry.name, variable);
  }

  for (const store of ir.stores) {
    const name = envName(store.uri);
    if (name !== undefined && !byName.has(name)) {
      byName.set(name, { name, secret: true, from: 'store' });
    }
  }

  for (const model of ir.models) {
    const name = model.apiKeyEnv;
    if (name !== undefined && !byName.has(name)) {
      byName.set(name, { name, secret: true, from: 'model' });
    }
  }

  for (const { name, secret } of agentStateEnv(ir)) {
    if (!byName.has(name)) byName.set(name, { name, secret, from: 'agent' });
  }

  for (const name of decisionSecrets(ir)) {
    if (!byName.has(name)) byName.set(name, { name, secret: true, from: 'decision' });
  }

  return [...byName.values()].sort((left, right) => compare(left.name, right.name));
}

/**
 * The key a decision vendor's runtime client reads.
 *
 * A decision has no `apiKeyEnv` of its own -- the runtime client reads one fixed name
 * per provider -- so any deployed app that can ask a decision needs the platform to
 * resolve its provider's key, or the call fails at the first request with a provider the
 * deployment never provisioned.
 */
const DECISION_KEY_ENVS: Readonly<Record<DecisionProvider, string>> = {
  typesafe: 'TYPESAFE_API_KEY',
  openai: 'OPENAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
};

function collectStepDecisions(steps: readonly StepShape[], found: Set<string>): void {
  for (const step of steps) {
    if (step.kind === 'route') {
      found.add(step.decision);
      for (const arm of Object.values(step.on)) collectStepDecisions(arm, found);
      if (step.default !== undefined) collectStepDecisions(step.default, found);
    } else if (step.kind === 'branch') {
      collectStepDecisions(step.then, found);
      collectStepDecisions(step.else, found);
    } else if (step.kind === 'parallel') {
      for (const branch of step.branches) collectStepDecisions(branch, found);
    } else if (step.kind === 'map') {
      collectStepDecisions([step.step], found);
    }
  }
}

function decisionSecrets(ir: IR): string[] {
  const used = new Set<string>();
  for (const guardrail of ir.guardrails) {
    if (guardrail.decision !== undefined) used.add(guardrail.decision);
  }
  for (const pipeline of ir.pipelines) collectStepDecisions(pipeline.steps, used);
  for (const evaluation of ir.evals) {
    for (const metric of evaluation.metrics) {
      if (metric.kind === 'decision') used.add(metric.decision);
    }
  }
  if (used.size === 0) return [];
  const keys = new Set<string>();
  for (const decision of ir.decisions) {
    if (!used.has(decision.id)) continue;
    const key = DECISION_KEY_ENVS[decision.provider];
    if (key !== undefined) keys.add(key);
  }
  return [...keys].sort();
}

/** Every name the platform must resolve, from all four sources. */
function serviceSecrets(
  ir: IR,
  deployment: { secrets: string[]; env: { name: string; secret?: boolean }[] },
): string[] {
  const names = new Set<string>(deployment.secrets);
  // An `env` entry flagged secret is a reference, not a literal, so it belongs here
  // and not only in `env` — otherwise the emitter would look for a plain value.
  for (const entry of deployment.env) {
    if (entry.secret === true) names.add(entry.name);
  }
  for (const store of ir.stores) {
    const name = envName(store.uri);
    if (name !== undefined) names.add(name);
  }
  for (const model of ir.models) {
    if (model.apiKeyEnv !== undefined) names.add(model.apiKeyEnv);
  }
  for (const { name } of agentStateEnv(ir)) names.add(name);
  for (const name of decisionSecrets(ir)) names.add(name);
  return uniqueSorted([...names]);
}

function alarms(ir: IR): DeployAlarm[] {
  const found: DeployAlarm[] = [];
  for (const agent of ir.agents) {
    if (agent.maxCostBudget !== undefined) {
      found.push({ id: `alarm-${agent.id}-cost`, metric: 'agent.cost', source: agent.id });
    }
    if (agent.maxTokensBudget !== undefined) {
      found.push({ id: `alarm-${agent.id}-tokens`, metric: 'agent.tokens', source: agent.id });
    }
  }
  for (const evalSuite of ir.evals) {
    if (evalSuite.costBudget !== undefined) {
      found.push({ id: `alarm-${evalSuite.id}-cost`, metric: 'eval.cost', source: evalSuite.id });
    }
    if (evalSuite.latencyBudgetP95Ms !== undefined) {
      found.push({
        id: `alarm-${evalSuite.id}-latency`,
        metric: 'eval.latency.p95',
        source: evalSuite.id,
      });
    }
  }
  return found.sort((left, right) => compare(left.id, right.id));
}

/**
 * The declared alarm policies, resolved into the plan's own metric names.
 *
 * The spec already closes its `metric` enum to these four series, so this cannot meet a
 * value it has no unit for; `alertUnit` is total for the same reason. Thresholds are
 * copied verbatim — interpolation of a `threshold` into a dashboard expression is the
 * emitter's job, and the plan stays a faithful record of what was declared.
 */
function alerts(ir: IR): DeployAlert[] {
  const declared = ir.observability?.alerts ?? [];
  return declared
    .map((alert) => {
      const planned: DeployAlert = {
        id: alert.id,
        metric: alert.metric,
        window: alert.window,
        aggregate: alert.aggregate,
        threshold: alert.threshold,
        unit: alertUnit(alert.metric),
      };
      if (alert.source !== undefined) planned.source = alert.source;
      return planned;
    })
    .sort((left, right) => compare(left.id, right.id));
}

/** `env:NAME` -> `NAME`. Any other uri is a literal the plan must not copy. */
function envName(uri: string | undefined): string | undefined {
  if (uri === undefined) return undefined;
  const prefix = 'env:';
  if (!uri.startsWith(prefix)) return undefined;
  const name = uri.slice(prefix.length);
  return name.length > 0 ? name : undefined;
}

function uniqueSorted<T extends string>(values: T[]): T[] {
  return [...new Set(values)].sort(compare);
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
