/**
 * `aid infra`: what the spec derives, what it refuses to overwrite, and what it will not
 * pretend to have run.
 *
 * The tests are grouped by the three promises that matter, and each is asserted as a
 * property rather than a golden file:
 *
 * 1. Derivation is a function of the spec -- two runs, two projects, same bytes.
 * 2. The generated tree holds derived *shape* only. No account id, region, CIDR, domain
 *    or sizing number can appear, because none of them is a spec fact.
 * 3. Driving OpenTofu never fabricates success. A missing binary and an unconfirmed prod
 *    apply are diagnostics with a non-zero exit, and in both the tool is never invoked.
 */

import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import type { Spawn } from '../src/context.js';
import { destroyedKnowledgeBases, tofuPlanPath } from '../src/infra/tofu.js';

import { aid, diagnosticsOf, project, recordingSpawn, SPEC_PATH } from './helpers.js';

const created: ReturnType<typeof project>[] = [];

function scratch() {
  const made = project();
  created.push(made);
  return made;
}

function scratchSpec(spec: string) {
  const made = project(spec);
  created.push(made);
  return made;
}

afterAll(() => {
  for (const made of created) made.close();
});

const GENERATED = 'infra/generated';
const TFVARS = `${GENERATED}/deploy.auto.tfvars.json`;
const CDK_CONTEXT = `${GENERATED}/deploy.cdk-context.json`;
const PLAN = `${GENERATED}/deploy.plan.json`;
const MANIFEST = 'infra/aid.infra.manifest.json';

/** Files the emitter owns, as a path-to-content map. */
function emitted(made: ReturnType<typeof project>): Record<string, string> {
  return {
    [PLAN]: made.read(PLAN),
    [TFVARS]: made.read(TFVARS),
    [CDK_CONTEXT]: made.read(CDK_CONTEXT),
    [`${GENERATED}/README.md`]: made.read(`${GENERATED}/README.md`),
  };
}

/** A minimal spec: enough to compile, with no deployments, stores or tasks. */
const TINY = `specVersion: "0.2"
project:
  name: tiny
  targets:
    - py-fastapi
`;

/** A 0.5 document: a manual pipeline and the batch deployment that names it. */
const BATCH_SPEC = `specVersion: "0.5"
project:
  name: nightly
  namespace: aid.test.nightly
  targets: [py-fastapi]
models:
  fast:
    provider: fake
    modelId: fake-deterministic-1
    capabilities: [json-schema]
prompts:
  draft:
    version: 1
    model: fast
    template: "Summarise {{ subject }}."
    variables:
      subject:
        type: string
        required: true
    output:
      kind: text
pipelines:
  brief:
    trigger:
      manual: true
    steps:
      - generate:
          prompt: draft
          input:
            subject: "{{ event.subject }}"
          as: brief
deployments:
  nightly:
    target: batch
    pipeline: brief
    secrets: []
`;

/**
 * A retriever the application ingests itself, refreshed on a clock at 0.23. The batch
 * deployment is what a scheduler submits to, so the two must agree.
 */
const SCHEDULED_SPEC = `specVersion: "0.23"
project:
  name: nightly
  namespace: aid.test.nightly
  targets: [py-fastapi]
models:
  embed:
    provider: fake
    modelId: e
    capabilities: [embeddings]
  fast:
    provider: fake
    modelId: fake-deterministic-1
    capabilities: [json-schema]
prompts:
  draft:
    version: 1
    model: fast
    template: "Summarise {{ subject }}."
    variables:
      subject:
        type: string
        required: true
    output:
      kind: text
stores:
  docs:
    kind: memory
    dimensions: 8
retrievers:
  docs:
    source:
      kind: file
      uri: ./docs
    chunking:
      strategy: recursive
      size: 512
      overlap: 64
    embedModel: embed
    store: docs
    index:
      metric: cosine
    topK: 4
    refresh:
      mode: full
      schedule: "0 3 * * 1-5"
pipelines:
  brief:
    trigger:
      manual: true
    steps:
      - generate:
          prompt: draft
          input:
            subject: "{{ event.subject }}"
          as: brief
deployments:
  nightly:
    target: batch
    pipeline: brief
    secrets: []
`;

/**
 * A managed guardrail: the spec names the policy, the provider names the enums, and
 * `emit.ts` is the one seam between them.
 */
const MANAGED_SPEC = `specVersion: "0.11"
project:
  name: shielded
  namespace: aid.test.shielded
  targets: [py-fastapi]
models:
  fast:
    provider: fake
    modelId: fake-deterministic-1
    capabilities: [json-schema]
prompts:
  draft:
    version: 1
    model: fast
    template: "Summarise {{ subject }}."
    variables:
      subject:
        type: string
        required: true
    output:
      kind: text
guardrails:
  inbound:
    engine: bedrock
    stages: [input, output]
    action: block
    bedrock:
      content:
        prompt-attack: high
        hate: medium
      pii: [email, credit-card]
      words: [swordfish]
    onFail:
      message: Request rejected.
      log: true
pipelines:
  brief:
    trigger:
      manual: true
    steps:
      - generate:
          prompt: draft
          input:
            subject: "{{ event.subject }}"
          as: brief
deployments:
  api:
    target: serverless
    secrets: []
`;

/**
 * The same deployment declaring a declared-only egress. 0.38 is the first version that can
 * spell `egress`, so a document that declares it has to be at least that new.
 */
const SERVERLESS_EGRESS = MANAGED_SPEC.replace(
  'specVersion: "0.11"',
  'specVersion: "0.38"',
).replace(
  '    target: serverless\n    secrets: []\n',
  '    target: serverless\n    secrets: []\n    network:\n      ingress: public\n      egress: declared-only\n',
);

/** The same guardrail, but with the policy left to the operator: no `bedrock:` block. */
const OPERATOR_OWNED_SPEC = `specVersion: "0.11"
project:
  name: shielded
  namespace: aid.test.shielded
  targets: [py-fastapi]
models:
  fast:
    provider: fake
    modelId: fake-deterministic-1
    capabilities: [json-schema]
prompts:
  draft:
    version: 1
    model: fast
    template: "Summarise {{ subject }}."
    variables:
      subject:
        type: string
        required: true
    output:
      kind: text
guardrails:
  inbound:
    engine: bedrock
    stages: [input, output]
    action: block
    onFail:
      message: Request rejected.
      log: true
pipelines:
  brief:
    trigger:
      manual: true
    steps:
      - generate:
          prompt: draft
          input:
            subject: "{{ event.subject }}"
          as: brief
deployments:
  api:
    target: serverless
    secrets: []
`;

/** Two compute targets in one plan, so both spellings of the role reference are emitted. */
const MANAGED_MULTI_TARGET_SPEC = `specVersion: "0.11"
project:
  name: shielded
  namespace: aid.test.shielded
  targets: [py-fastapi]
models:
  fast:
    provider: fake
    modelId: fake-deterministic-1
    capabilities: [json-schema]
prompts:
  draft:
    version: 1
    model: fast
    template: "Summarise {{ subject }}."
    variables:
      subject:
        type: string
        required: true
    output:
      kind: text
guardrails:
  inbound:
    engine: bedrock
    stages: [input, output]
    action: block
    bedrock:
      content:
        hate: medium
    onFail:
      message: Request rejected.
      log: true
pipelines:
  brief:
    trigger:
      manual: true
    steps:
      - generate:
          prompt: draft
          input:
            subject: "{{ event.subject }}"
          as: brief
deployments:
  api:
    target: container
    secrets: []
  nightly:
    target: batch
    pipeline: brief
    secrets: []
`;

/** A managed knowledge base and the retriever that reads it. */
const KNOWLEDGE_BASE_SPEC = `specVersion: "0.12"
project:
  name: handbook
  namespace: aid.test.handbook
  targets: [py-fastapi]
models:
  answer:
    provider: fake
    modelId: fake-deterministic-1
    capabilities: [json-schema]
  embed:
    provider: bedrock
    modelId: amazon.titan-embed-text-v2:0
    capabilities: [embeddings]
knowledgeBases:
  handbook:
    engine: aws-bedrock
    dataSource:
      kind: s3
      uri: s3://acme-handbook/corpus
    chunking:
      strategy: fixed
      size: 1000
      overlap: 200
    embedModel: embed
    filterable: [tenant]
retrievers:
  docs:
    knowledgeBase: handbook
    topK: 8
prompts:
  reply:
    version: 1
    model: answer
    template: "Answer from the excerpts: {{ context }}"
    variables:
      context:
        type: string
        required: true
    output:
      kind: text
pipelines:
  answer:
    trigger:
      manual: true
    steps:
      - retrieve:
          retriever: docs
          query: "{{ event.question }}"
          as: context
      - generate:
          prompt: reply
          input:
            context: "{{ context }}"
          as: reply
evals:
  retrieval_quality:
    description: Chunk quality for the managed retriever.
    target: pipeline:answer
    dataset:
      source: file
      uri: datasets/handbook.jsonl
    metrics:
      - kind: retrieval
        expectDocs: [intro.md]
        k: 3
    gate:
      ci: true
      maxRegression: 0.05
      samples: 3
deployments:
  api:
    target: serverless
    secrets: []
`;

/**
 * The same plan on GCP. Derived by substitution so the two bases cannot drift: every
 * field the corpus cares about is shared, and only the engine, the bucket and the
 * embedding model differ.
 */
const GCP_KNOWLEDGE_BASE_SPEC = KNOWLEDGE_BASE_SPEC.replace(
  'engine: aws-bedrock',
  'engine: vertex-rag',
)
  .replace('kind: s3', 'kind: gcs')
  .replace('uri: s3://acme-handbook/corpus', 'uri: gs://acme-handbook/corpus')
  .replace(
    `    provider: bedrock
    modelId: amazon.titan-embed-text-v2:0`,
    `    provider: google
    modelId: text-embedding-005`,
  );

/**
 * A federated gateway and the managed runtime that reaches it.
 *
 * The target is an MCP server rather than an OpenAPI document so the fixture needs no
 * bucket: the endpoint is the only thing the plan carries.
 */
const GATEWAY_SPEC = `specVersion: "0.24"
project:
  name: federated
  namespace: aid.test.federated
  targets: [py-fastapi]
models:
  fast:
    provider: fake
    modelId: fake-deterministic-1
    capabilities: [json-schema]
prompts:
  reply:
    version: 1
    model: fast
    template: "Hello."
    output:
      kind: text
gateways:
  partner_tools:
    authorizer:
      kind: awsIam
    targets:
      - name: search
        kind: mcpServer
        description: Product search behind MCP
        mcpServer:
          endpoint: https://search.partner.example/mcp
guardrails:
  inbound:
    stages: [input]
    policies: [prompt-injection]
    action: block
    onFail:
      message: rejected.
      log: true
pipelines:
  chat:
    trigger:
      http:
        method: post
        path: /chat
    steps:
      - generate:
          prompt: reply
          as: reply
evals:
  chat_quality:
    target: pipeline:chat
    dataset:
      source: file
      uri: datasets/chat.jsonl
    metrics:
      - kind: contains
        field: reply
        value: Hello
    gate:
      ci: true
      maxRegression: 0.05
      samples: 3
deployments:
  api:
    target: container
    secrets: []
    runtime:
      platform: aws-agentcore
      gateway: partner_tools
`;

/**
 * The same gateway with no managed runtime, which is what the cloud refusal is about: a
 * runtime on `aws-agentcore` is already refused on GCP for its own reason, so the plan
 * that reaches the gateway check is one that declares the gateway alone.
 */
const GATEWAY_ONLY_SPEC = GATEWAY_SPEC.replace(
  `    runtime:
      platform: aws-agentcore
      gateway: partner_tools
`,
  '',
);

/**
 * The same gateway with a Cedar policy engine, from spec 0.40. The statement carries the
 * `{{gatewayArn}}` placeholder so generation is the only thing that resolves it.
 */
const GATEWAY_POLICY_SPEC = GATEWAY_SPEC.replace(
  'specVersion: "0.24"',
  'specVersion: "0.40"',
).replace(
  `    targets:
      - name: search`,
  `    policyEngine:
      mode: enforce
      validationMode: ignore-all-findings
      policies:
        - name: SearchOnly
          description: Search is read-only
          statement: |
            permit(principal, action == AgentCore::Action::"search___query", resource == AgentCore::Gateway::"{{gatewayArn}}");
    targets:
      - name: search`,
);

/** Everything a derived file must never contain, because the spec does not say it. */
function assertDerivedOnly(files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    expect(text, `${path} carries an account id`).not.toMatch(/\b\d{12}\b/);
    expect(text, `${path} carries a CIDR`).not.toMatch(/\b\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}\b/);
    expect(text, `${path} carries a URL`).not.toMatch(/https?:\/\//);
    for (const key of [
      'account_id',
      'region',
      'cidr',
      'instance_class',
      'min_size',
      'max_size',
      'autoscale',
      'concurrency',
    ]) {
      expect(text, `${path} carries "${key}"`).not.toContain(`"${key}"`);
    }
  }
}

describe('infra gen', () => {
  it('derives the deployment wiring from the example spec', () => {
    const made = scratch();
    const run = aid(made, ['infra', 'gen', '--json']);

    expect(run.code).toBe(0);
    expect(made.walk()).toContain(TFVARS);
    expect(made.walk()).toContain(PLAN);
    expect(made.walk()).toContain(MANIFEST);

    const tfvars = JSON.parse(made.read(TFVARS));
    expect(Object.keys(tfvars.services)).toEqual(['api']);
    expect(tfvars.services.api.target).toBe('container');
    expect(tfvars.services.api.streaming).toBe(true);
    // The example's HTTP pipeline plus the generated agent router, which the app serves
    // under `/agents/` and the ALB matches with its wildcard path pattern.
    expect(tfvars.services.api.routes).toEqual([
      { pipeline: 'agents', method: 'post', path: '/agents/*' },
      { pipeline: 'answer_ticket', method: 'post', path: '/tickets/answer' },
    ]);
    // The deployment's secret is declared; the model's key env may add to it, never
    // subtract, so the assertion is containment rather than equality.
    expect(tfvars.services.api.secret_names).toContain('OPENAI_API_KEY');
    // A container deployment names no pipeline: the key appears only when a job does.
    expect(tfvars.services.api.pipeline).toBeUndefined();
    expect(tfvars.project).toEqual({ name: 'support-copilot', namespace: 'aid.examples.support' });
  });

  it('scaffolds the OpenTofu env root once and leaves it editable', () => {
    const made = scratch();
    expect(aid(made, ['infra', 'gen']).code).toBe(0);

    const root = 'infra/envs/dev';
    expect(made.walk()).toContain(`${root}/variables.tf`);
    expect(made.walk()).toContain(`${root}/main.tf`);
    expect(made.read(`${root}/main.tf`)).toContain('module "container"');
    expect(made.read(`${root}/variables.tf`)).toContain('variable "image_uris"');
    expect(made.read(`${root}/variables.tf`)).toContain('variable "secret_arns"');
    expect(made.read(`${GENERATED}/README.md`)).toContain('scaffolded once');

    // A scaffold is created once and never recorded in the manifest: the operator owns
    // the file from that moment, so an edit is not drift.
    const manifest = JSON.parse(made.read(MANIFEST)) as { files: { path: string }[] };
    expect(manifest.files.map((file) => file.path)).not.toContain(`${root}/main.tf`);
    expect(manifest.files.map((file) => file.path)).not.toContain(`${root}/variables.tf`);

    const edited = '# my environment wiring\n';
    made.write(`${root}/main.tf`, edited);
    expect(aid(made, ['infra', 'gen']).code).toBe(0);
    expect(made.read(`${root}/main.tf`)).toBe(edited);
    expect(aid(made, ['infra', 'gen', '--check']).code).toBe(0);

    // Deleting it brings the scaffold back, which is the documented way to refresh a
    // root after the plan starts targeting another module.
    made.remove(`${root}/main.tf`);
    expect(aid(made, ['infra', 'gen']).code).toBe(0);
    expect(made.read(`${root}/main.tf`)).toContain('module "container"');
  });

  it('scaffolds the env root under the name --env names', () => {
    const made = scratch();
    expect(aid(made, ['infra', 'gen', '--env', 'staging']).code).toBe(0);
    expect(made.walk()).toContain('infra/envs/staging/main.tf');
    expect(made.walk()).toContain('infra/envs/staging/variables.tf');
    expect(made.walk()).not.toContain('infra/envs/dev/main.tf');
  });

  it('scaffolds the GCP env root at infra/envs/gcp-<env>', () => {
    const made = scratch();
    expect(aid(made, ['infra', 'gen', '--cloud', 'gcp']).code).toBe(0);
    expect(made.walk()).toContain('infra/envs/gcp-dev/main.tf');
    expect(made.read('infra/envs/gcp-dev/main.tf')).toContain('provider "google"');
    expect(made.walk()).not.toContain('infra/envs/dev/main.tf');
  });

  it('does not scaffold an env root for the CDK or Helm backends', () => {
    const cdk = scratch();
    expect(aid(cdk, ['infra', 'gen', '--iac', 'cdk']).code).toBe(0);
    expect(cdk.walk().filter((path) => path.startsWith('infra/envs/'))).toEqual([]);

    const helm = project(`specVersion: "0.36"
project:
  name: cluster
  targets: [py-fastapi]
deployments:
  api:
    target: kubernetes
    secrets: []
`);
    created.push(helm);
    expect(aid(helm, ['infra', 'gen', '--iac', 'helm']).code).toBe(0);
    expect(helm.walk().filter((path) => path.startsWith('infra/envs/'))).toEqual([]);
  });

  it('wires a batch job to the module that runs it', () => {
    const made = scratchSpec(BATCH_SPEC);
    expect(aid(made, ['infra', 'gen']).code).toBe(0);

    const tfvars = JSON.parse(made.read(TFVARS));
    expect(tfvars.services.nightly.target).toBe('batch');
    expect(tfvars.services.nightly.pipeline).toBe('brief');
    expect(tfvars.services.nightly.routes).toEqual([]);

    expect(made.walk()).toContain(`${GENERATED}/modules/batch/main.tf`);
    expect(made.walk()).not.toContain(`${GENERATED}/modules/container/main.tf`);
    expect(made.read(`${GENERATED}/README.md`)).toContain('modules/batch/');
  });

  it('spells a managed guardrail with the provider identifiers, not the spec vocabulary', () => {
    const made = scratchSpec(MANAGED_SPEC);
    expect(aid(made, ['infra', 'gen']).code).toBe(0);

    const tfvars = JSON.parse(made.read(TFVARS));
    expect(tfvars.services.api.guardrail_engines).toEqual(['bedrock']);
    expect(tfvars.guardrails.api).toEqual({
      id: 'inbound',
      message: 'Request rejected.',
      // Content keys are canonicalised, so this is a sorted map to an AWS enum.
      content: [
        { type: 'HATE', strength: 'MEDIUM' },
        { type: 'PROMPT_ATTACK', strength: 'HIGH' },
      ],
      topics: [],
      words: ['swordfish'],
      // Declared order, and BLOCK because the action blocks rather than redacts.
      pii: [
        { type: 'EMAIL', action: 'BLOCK' },
        { type: 'CREDIT_DEBIT_CARD_NUMBER', action: 'BLOCK' },
      ],
    });

    const context = JSON.parse(made.read(CDK_CONTEXT));
    expect(context.guardrails).toEqual(tfvars.guardrails);
    expect(context.services.api.guardrailEngines).toEqual(['bedrock']);
    // A GCP-only template variable has no construct to read it, and CDK has no
    // `google_model_armor_template`; the key must not leak into the context.
    expect(context).not.toHaveProperty('model_armor_templates');
  });

  it('provisions the managed guardrail beside the compute and grants only the runtime call', () => {
    const made = scratchSpec(MANAGED_SPEC);
    expect(aid(made, ['infra', 'gen']).code).toBe(0);

    const main = made.read(`${GENERATED}/modules/serverless/main.tf`);
    expect(main).toContain('resource "aws_bedrock_guardrail" "managed"');
    expect(main).toContain('resource "aws_bedrock_guardrail_version" "managed"');
    expect(main).toContain('resource "aws_iam_role_policy" "guardrail"');
    // Evaluating a guardrail is the app's job; provisioning it is the module's. The role
    // therefore carries the runtime action and none of the provisioning ones.
    expect(main).toContain('"bedrock:ApplyGuardrail"');
    expect(main).not.toContain('bedrock:CreateGuardrail');
    // A live deployment is pinned to a numbered version. `DRAFT` moves with every edit,
    // so wiring the app to it would let a policy change without a plan.
    expect(main).not.toContain('"DRAFT"');
    expect(main).not.toContain('aws_bedrock_guardrail.managed[id].version');
    // The app learns where the guardrail is from the resources, not from a tfvar.
    expect(main).toContain('BEDROCK_GUARDRAIL_ID');
    expect(main).toContain('BEDROCK_GUARDRAIL_VERSION');
    expect(main).toContain('aws_bedrock_guardrail_version.managed[id].version');
  });

  it('attaches the grant to the role each target actually runs under', () => {
    const made = scratchSpec(MANAGED_MULTI_TARGET_SPEC);
    const run = aid(made, ['infra', 'gen', '--json']);
    expect(run.code).toBe(0);

    // ECS keys its task role by service, so the grant does too.
    expect(made.read(`${GENERATED}/modules/container/main.tf`)).toContain(
      'role     = aws_iam_role.task[each.key].id',
    );
    // Batch runs every job under one count-indexed task role. `[each.key]` would not
    // resolve here, and `tofu validate` would reject the module.
    expect(made.read(`${GENERATED}/modules/batch/main.tf`)).toContain(
      'role     = aws_iam_role.task[0].id',
    );
  });

  it('gives a batch job both roles, since only one of them can pull the image', () => {
    const made = scratchSpec(BATCH_SPEC);
    expect(aid(made, ['infra', 'gen', '--json']).code).toBe(0);

    const job = made.read(`${GENERATED}/modules/batch/main.tf`);
    // The task role is what the job's code runs as; the execution role is what Fargate
    // uses to pull the image, write logs and resolve `secrets`. Without the second, the
    // job never starts -- so a job definition that names only the first is not enough.
    expect(job).toContain('taskRoleArn = aws_iam_role.task[0].arn');
    expect(job).toContain('executionRoleArn = aws_iam_role.execution[0].arn');
  });

  it('provisions nothing when the spec names the engine but leaves the policy to its operator', () => {
    // `engine: bedrock` without a `bedrock:` block is the "I already own a guardrail"
    // form. The app still calls Bedrock, but the deployment must not create a second one.
    const made = scratchSpec(OPERATOR_OWNED_SPEC);
    const run = aid(made, ['infra', 'gen', '--json']);
    expect(run.code).toBe(0);

    const tfvars = JSON.parse(made.read(TFVARS));
    expect(tfvars.services.api.guardrail_engines).toEqual(['bedrock']);
    expect(tfvars.guardrails).toEqual({});

    // The module is plan-independent, so it still carries the resources -- but they loop
    // over a local that this plan leaves empty, which is what provisions nothing.
    const main = made.read(`${GENERATED}/modules/serverless/main.tf`);
    expect(main).toContain('for_each = local.managed_guardrails');
    expect(main).toContain('contains(local.serverless[id].guardrail_engines, "bedrock")');
  });

  it('spells a managed knowledge base with the provider identifier, not the alias', () => {
    const made = scratchSpec(KNOWLEDGE_BASE_SPEC);
    const run = aid(made, ['infra', 'gen', '--json']);
    expect(run.code).toBe(0);

    const tfvars = JSON.parse(made.read(TFVARS));
    expect(tfvars.knowledge_bases.handbook).toEqual({
      // Filled by the module after apply: the plan cannot know an id it has not created.
      id: '',
      arn: '',
      engine: 'aws-bedrock',
      data_source: { kind: 's3', uri: 's3://acme-handbook/corpus' },
      chunking: { strategy: 'fixed', size: 1000, overlap: 200 },
      embed_model: 'embed',
      // The provider's identifier, resolved through the alias. Ingestion accepts this
      // string, not the author's alias.
      embed_model_id: 'amazon.titan-embed-text-v2:0',
      env_name: 'BEDROCK_KNOWLEDGE_BASE_HANDBOOK',
      filterable: ['tenant'],
      vector_store: { kind: 'provisioned' },
      retrievers: ['docs'],
    });

    const context = JSON.parse(made.read(CDK_CONTEXT));
    expect(context.knowledgeBases.handbook.embedModel).toBe('embed');
    expect(context.knowledgeBases.handbook.envName).toBe('BEDROCK_KNOWLEDGE_BASE_HANDBOOK');
    // The plan variable list is Terraform's vocabulary; the CDK app must read camelCase.
    expect(made.read(CDK_CONTEXT)).not.toContain('knowledge_bases');
  });

  it('provisions the base beside the compute and grants only the retrieve call', () => {
    const made = scratchSpec(KNOWLEDGE_BASE_SPEC);
    expect(aid(made, ['infra', 'gen']).code).toBe(0);

    // The module that owns the collection, the base and the data source is emitted once.
    expect(made.walk()).toContain(`${GENERATED}/modules/knowledge-base/main.tf`);
    const base = made.read(`${GENERATED}/modules/knowledge-base/main.tf`);
    expect(base).toContain('resource "aws_opensearchserverless_collection"');
    expect(base).toContain('resource "aws_bedrockagent_knowledge_base"');
    expect(base).toContain('resource "aws_bedrockagent_data_source"');
    // The manifest endpoint requires an OpenSearch Serverless data-access policy, which
    // is what the emitter writes; a base without it plans and then cannot index.
    expect(base).toContain('aws_opensearchserverless_access_policy');
    // Both the collection and the base refuse to be destroyed: re-ingesting a corpus
    // costs API calls and money, so a rename must not be a teardown.
    expect(base.match(/prevent_destroy = true/gu)).toHaveLength(2);

    // The env root wires the module to the compute, but `infra gen` does not write it:
    // it is the user's file. That wiring is held byte-for-byte by
    // `infra-modules.test.ts`, which emits the root with `knowledgeBase: true`.
    const compute = made.read(`${GENERATED}/modules/serverless/main.tf`);
    expect(compute).toContain('resource "aws_iam_role_policy" "knowledge_base"');
    // Retrieval only: generation stays in this project, where the model gate and cost
    // ledger see it.
    expect(compute).toContain('"bedrock:Retrieve"');
    expect(compute).not.toContain('bedrock:StartIngestionJob');
    expect(compute).not.toContain('bedrock:DeleteKnowledgeBase');
    expect(compute).toContain('local.knowledge_base_env[id]');
  });

  it('provisions nothing for a base whose cloud is not the one being generated', () => {
    // A `--cloud gcp` run cannot render an AWS base, and silently dropping it would
    // deploy a service that points at a corpus that does not exist.
    const made = scratchSpec(KNOWLEDGE_BASE_SPEC);
    const run = aid(made, ['infra', 'gen', '--cloud', 'gcp', '--json']);
    expect(run.code).not.toBe(0);
    expect(diagnosticsOf(run).map((d) => d.code)).toContain('cli/infra-knowledge-base-unsupported');
    expect(
      diagnosticsOf(run)
        .map((d) => d.message)
        .join(' '),
    ).toContain('aws-bedrock');
    // Refused before anything is written, so no half-tree is left to `tofu apply`.
    expect(made.walk()).not.toContain(`${GENERATED}/modules/knowledge-base/main.tf`);
    expect(made.walk()).not.toContain(`${GENERATED}/modules/vertex-rag/main.tf`);
  });

  it('refuses a Vertex corpus on AWS, which has nothing to create it', () => {
    const made = scratchSpec(GCP_KNOWLEDGE_BASE_SPEC);
    const run = aid(made, ['infra', 'gen', '--json']);
    expect(run.code).not.toBe(0);
    expect(diagnosticsOf(run).map((d) => d.code)).toContain('cli/infra-knowledge-base-unsupported');
    expect(
      diagnosticsOf(run)
        .map((d) => d.message)
        .join(' '),
    ).toContain('vertex-rag');
  });

  it('provisions a Vertex corpus and imports the prefix on GCP', () => {
    const made = scratchSpec(GCP_KNOWLEDGE_BASE_SPEC);
    expect(aid(made, ['infra', 'gen', '--cloud', 'gcp']).code).toBe(0);

    const corpus = made.read(`${GENERATED}/modules/vertex-rag/main.tf`);
    expect(corpus).toContain('resource "google_vertex_ai_rag_corpus"');
    expect(corpus).toContain('resource "google_vertex_ai_rag_file"');
    // The API-level guard, not only `prevent_destroy`: a plan that removed the resource
    // would still be refused by the provider.
    expect(corpus).toContain('deletion_policy = "PREVENT"');
    expect(corpus).toContain('prevent_destroy');
    // Vertex takes one object per file, so the module lists the prefix and imports each.
    expect(corpus).toContain('data "google_storage_bucket_objects" "source"');
    expect(corpus).toContain('for_each = local.files');
    // The spec's chunking reaches the API rather than being approximated. The numbers
    // come from the plan, not the module bytes, because a module must not vary with a
    // plan -- so this asserts the wiring, and the plan carries the size itself.
    expect(corpus).toContain('fixed_length_chunking');
    expect(corpus).toContain('chunk_size    = local.bases[each.value.base].chunking.size');
    expect(corpus).toContain('chunk_overlap = local.bases[each.value.base].chunking.overlap');

    // One module per engine: the Bedrock module is not emitted for a Vertex base.
    expect(made.walk()).not.toContain(`${GENERATED}/modules/knowledge-base/main.tf`);

    // The compute module receives the base, so retrieval reads the corpus it was given.
    const compute = made.read(`${GENERATED}/modules/cloudrun/main.tf`);
    expect(compute).toContain('knowledge_bases');

    // The runtime reads this name, so the plan must spell it the way the client does.
    expect(made.read(TFVARS)).toContain('VERTEX_RAG_CORPUS_HANDBOOK');
  });

  it('refuses a gateway on GCP, which has no AgentCore', () => {
    // Refused rather than dropped: a `--cloud gcp` run cannot render an AWS gateway, and
    // omitting it would deploy a runtime pointed at an endpoint that does not exist.
    const made = scratchSpec(GATEWAY_ONLY_SPEC);
    const run = aid(made, ['infra', 'gen', '--cloud', 'gcp', '--json']);
    expect(run.code).not.toBe(0);
    expect(diagnosticsOf(run).map((d) => d.code)).toContain('cli/infra-gateway-unsupported');
    expect(
      diagnosticsOf(run)
        .map((d) => d.message)
        .join(' '),
    ).toContain('gcp');
    expect(made.walk()).not.toContain(`${GENERATED}/modules/gateway/main.tf`);
  });

  it('emits the gateway and hands its URL to the runtime that names it', () => {
    const made = scratchSpec(GATEWAY_SPEC);
    expect(aid(made, ['infra', 'gen']).code).toBe(0);

    const gateway = made.read(`${GENERATED}/modules/gateway/main.tf`);
    expect(gateway).toContain('resource "aws_bedrockagentcore_gateway"');
    expect(gateway).toContain('resource "aws_bedrockagentcore_gateway_target"');
    // Both platform authorizers are reachable, and the constant is chosen from the spec:
    // the module carries no third option to fall back to.
    expect(gateway).toContain('"CUSTOM_JWT"');
    expect(gateway).toContain('"AWS_IAM"');
    // Every target kind lives under the gateway's `mcp` block, so a schema-backed target
    // and a server-backed one are the same resource with a different nested configuration.
    expect(gateway).toContain('target_configuration {');
    expect(gateway).toContain('dynamic "mcp_server"');
    expect(gateway).toContain('dynamic "open_api_schema"');
    // A target description the schema accepts reaches the target resource rather than
    // being dropped on the way: the tfvars carry the value and the module reads the field.
    expect(made.read(TFVARS)).toContain('Product search behind MCP');
    expect(gateway).toContain('each.value.description');

    // The URL is injected under the name the runtime client reads, and the grant is
    // narrowed to the gateway rather than granting the whole service.
    expect(made.read(TFVARS)).toContain('AID_GATEWAY_PARTNER_TOOLS_URL');
    const runtime = made.read(`${GENERATED}/modules/agent-runtime/main.tf`);
    expect(runtime).toContain('bedrock-agentcore:InvokeGateway');
    expect(runtime).toContain('local.gateway_env');
  });

  it('leaves the gateway module out of a plan that declares none', () => {
    const made = scratch();
    expect(aid(made, ['infra', 'gen']).code).toBe(0);
    expect(made.walk()).not.toContain(`${GENERATED}/modules/gateway/main.tf`);
  });

  it('emits a gateway policy engine and resolves the gateway ARN placeholder', () => {
    const made = scratchSpec(GATEWAY_POLICY_SPEC);
    expect(aid(made, ['infra', 'gen']).code).toBe(0);

    const tfvars = JSON.parse(made.read(TFVARS));
    const engine = tfvars.gateways.partner_tools.policy_engine;
    expect(engine.mode).toBe('enforce');
    expect(engine.validation_mode).toBe('ignore-all-findings');
    expect(engine.policies).toHaveLength(1);
    expect(engine.policies[0].name).toBe('SearchOnly');
    expect(engine.policies[0].description).toBe('Search is read-only');
    expect(engine.policies[0].statement).toContain('{{gatewayArn}}');

    const context = JSON.parse(made.read(CDK_CONTEXT));
    expect(context.gateways.partner_tools.policyEngine.mode).toBe('enforce');
    expect(context.gateways.partner_tools.policyEngine.validationMode).toBe('ignore-all-findings');
    expect(context.gateways.partner_tools.policyEngine.policies[0].statement).toContain(
      '{{gatewayArn}}',
    );
    expect(made.read(CDK_CONTEXT)).not.toContain('policy_engine');

    const versions = made.read(`${GENERATED}/modules/gateway/versions.tf`);
    expect(versions).toContain('version = "~> 6.50"');

    const gateway = made.read(`${GENERATED}/modules/gateway/main.tf`);
    expect(gateway).toContain('resource "aws_bedrockagentcore_policy_engine" "this"');
    expect(gateway).toContain('resource "aws_bedrockagentcore_policy" "this"');
    expect(gateway).toContain('dynamic "policy_engine_configuration"');
    expect(gateway).toContain(
      'arn  = aws_bedrockagentcore_policy_engine.this[each.key].policy_engine_arn',
    );
    expect(gateway).toContain(
      'replace(each.value.statement, "{{gatewayArn}}", aws_bedrockagentcore_gateway.this[each.value.gateway].gateway_arn)',
    );
    expect(gateway).toContain('"enforce"  = "ENFORCE"');
    expect(gateway).toContain('"ignore-all-findings"  = "IGNORE_ALL_FINDINGS"');

    const construct = made.read(`${GENERATED}/cdk/gateway.cjs`);
    expect(construct).toContain('new agentcore.PolicyEngine');
    expect(construct).toContain('policyEngine.addPolicy');
    expect(construct).toContain('agentcore.PolicyStatement.fromCedar');
    expect(construct).toContain(
      "policy.statement.split('{{gatewayArn}}').join(gateway.gatewayArn)",
    );
    expect(construct).toContain('agentcore.PolicyEngineMode.ENFORCE');
    expect(construct).toContain('agentcore.PolicyValidationMode.IGNORE_ALL_FINDINGS');
  });

  it('emits derived shape only', () => {
    const made = scratch();
    expect(aid(made, ['infra', 'gen']).code).toBe(0);

    assertDerivedOnly(emitted(made));
    // Non-vacuity: the spec really does declare `concurrency: 4` and `secrets`, so the
    // scan above is not passing because there was nothing to leak.
    expect(made.read(SPEC_PATH)).toContain('concurrency: 4');
  });

  it('is byte-identical across two projects generated from the same spec', () => {
    const first = scratch();
    const second = scratch();
    expect(aid(first, ['infra', 'gen']).code).toBe(0);
    expect(aid(second, ['infra', 'gen']).code).toBe(0);

    expect(emitted(second)).toEqual(emitted(first));
  });

  it('spells the same plan for both backends', () => {
    const made = scratch();
    expect(aid(made, ['infra', 'gen']).code).toBe(0);

    const tfvars = JSON.parse(made.read(TFVARS));
    const context = JSON.parse(made.read(CDK_CONTEXT));

    expect(context.project).toEqual(tfvars.project);
    expect(Object.keys(context.services)).toEqual(Object.keys(tfvars.services));
    expect(Object.keys(context.services).length).toBeGreaterThan(0);
    for (const id of Object.keys(tfvars.services)) {
      // Routes and env are the facts a backend could silently drop; secrets are renamed
      // rather than re-derived, so this asserts the rename kept every name.
      expect(context.services[id].routes).toEqual(tfvars.services[id].routes);
      expect(context.services[id].env).toEqual(tfvars.services[id].env);
      expect(context.services[id].secrets).toEqual(tfvars.services[id].secret_names);
    }
    expect(Object.keys(context.stores)).toEqual(Object.keys(tfvars.data_stores));
    for (const id of Object.keys(tfvars.data_stores)) {
      expect(context.stores[id].kind).toBe(tfvars.data_stores[id].kind);
    }
    expect(context.tasks).toEqual(tfvars.tasks);
    expect(context.alarms).toEqual(tfvars.alarms);
    // The spelling really is camelCase: a snake_case key left behind would mean the
    // CDK app is reading Terraform's vocabulary and the two could drift.
    expect(made.read(CDK_CONTEXT)).not.toContain('secret_names');
    expect(made.read(CDK_CONTEXT)).not.toContain('data_stores');
  });

  it('is idempotent: a second run changes nothing', () => {
    const made = scratch();
    expect(aid(made, ['infra', 'gen']).code).toBe(0);
    const before = made.snapshot();

    expect(aid(made, ['infra', 'gen']).code).toBe(0);
    expect(made.snapshot()).toEqual(before);
  });

  it('refuses to overwrite a hand edit, and --force discards it', () => {
    const made = scratch();
    expect(aid(made, ['infra', 'gen']).code).toBe(0);

    const edited = `${made.read(TFVARS)}/* hand edit */\n`;
    made.write(TFVARS, edited);

    const refused = aid(made, ['infra', 'gen', '--json']);
    expect(refused.code).toBe(1);
    expect(made.read(TFVARS)).toBe(edited);
    expect(made.exists(`${TFVARS}.aid-rej`)).toBe(true);

    const forced = aid(made, ['infra', 'gen', '--force', '--json']);
    expect(forced.code).toBe(0);
    expect(made.read(TFVARS)).not.toContain('hand edit');
  });

  it('--check reports an ungenerated tree and writes nothing', () => {
    const made = scratch();
    const run = aid(made, ['infra', 'gen', '--check', '--json']);

    expect(run.code).toBe(1);
    expect(diagnosticsOf(run).map((d) => d.code)).toEqual(['cli/infra-generated-outdated']);
    // Nothing was written, including the manifest: a check cannot create the tree it judges.
    expect(made.walk()).toEqual([SPEC_PATH]);
  });

  it('--check passes once the tree is generated', () => {
    const made = scratch();
    expect(aid(made, ['infra', 'gen']).code).toBe(0);
    const before = made.snapshot();

    expect(aid(made, ['infra', 'gen', '--check']).code).toBe(0);
    expect(made.snapshot()).toEqual(before);
  });

  it('handles a spec with no deployments, stores or tasks', () => {
    const made = project(TINY);
    created.push(made);

    expect(aid(made, ['infra', 'gen']).code).toBe(0);
    const tfvars = JSON.parse(made.read(TFVARS));
    expect(tfvars.services).toEqual({});
    expect(tfvars.guardrails).toEqual({});
    expect(tfvars.data_stores).toEqual({});
    expect(tfvars.tasks).toEqual([]);
    expect(tfvars.alarms).toEqual([]);
    // The README is still written: a generated tree a reader can open, not an empty dir.
    expect(made.read(`${GENERATED}/README.md`)).toContain('Services: 0');
    assertDerivedOnly(emitted(made));
  });

  it('rejects an unknown subcommand and a missing one', () => {
    const made = scratch();

    const missing = aid(made, ['infra', '--json']);
    expect(missing.code).toBe(2);
    expect(diagnosticsOf(missing).map((d) => d.code)).toEqual(['cli/infra-subcommand-required']);

    const unknown = aid(made, ['infra', 'deploy', '--json']);
    expect(unknown.code).toBe(2);
    expect(diagnosticsOf(unknown).map((d) => d.code)).toEqual(['cli/infra-unknown-subcommand']);
  });
});

describe('refresh schedules in generated infra', () => {
  it('carries the schedule to the batch module that submits it', () => {
    const made = scratchSpec(SCHEDULED_SPEC);
    expect(aid(made, ['infra', 'gen']).code).toBe(0);

    const tfvars = JSON.parse(made.read(TFVARS));
    expect(tfvars.tasks).toEqual([
      {
        id: 'ingest-docs',
        kind: 'ingest',
        source: 'docs',
        // The spec's expression is kept for diagnostics; the AWS dialect is what the
        // scheduler reads, and `1-5` must survive as a weekday range, not a renumber.
        schedule: '0 3 * * 1-5',
        // EventBridge numbers the days 1-7 from Sunday, so Monday-Friday is 2-6. The
        // translation is the module's job; the spec never sees this dialect.
        schedule_aws: 'cron(0 3 ? * 2-6 *)',
        // The same module `aid ingest docs` runs, so a scheduled refresh and a manual
        // one cannot diverge.
        module: 'app.generated.retrieval.ingest.docs',
        deployment: 'nightly',
      },
    ]);
    expect(made.read(`${GENERATED}/modules/batch/main.tf`)).toContain(
      'resource "aws_scheduler_schedule" "refresh"',
    );
  });

  it('carries the same schedule to the Cloud Run job scheduler', () => {
    const made = scratchSpec(SCHEDULED_SPEC);
    expect(aid(made, ['infra', 'gen', '--cloud', 'gcp']).code).toBe(0);

    const tfvars = JSON.parse(made.read(TFVARS));
    // Cloud Scheduler speaks the same five-field grammar, so no dialect field is needed.
    expect(tfvars.tasks[0].schedule).toBe('0 3 * * 1-5');
    expect(tfvars.tasks[0].deployment).toBe('nightly');
    expect(made.read(`${GENERATED}/modules/cloudrunjob/main.tf`)).toContain(
      'resource "google_cloud_scheduler_job" "refresh"',
    );
  });

  it('leaves an un-scheduled task exactly as it was', () => {
    const made = scratchSpec(SCHEDULED_SPEC.replace('      schedule: "0 3 * * 1-5"\n', ''));
    expect(aid(made, ['infra', 'gen']).code).toBe(0);

    // Three keys, not six: a plan that schedules nothing yields the document it always did.
    expect(JSON.parse(made.read(TFVARS)).tasks).toEqual([
      { id: 'ingest-docs', kind: 'ingest', source: 'docs' },
    ]);
  });
});

describe('infra plan, apply and drift', () => {
  function generated(): ReturnType<typeof project> {
    const made = scratch();
    expect(aid(made, ['infra', 'gen']).code).toBe(0);
    made.write('infra/envs/dev/.keep', '');
    return made;
  }

  it('refuses to run before the wiring exists, and does not invoke tofu', () => {
    const made = scratch();
    const spawn = recordingSpawn();
    const run = aid(made, ['infra', 'plan', '--json'], spawn);

    expect(run.code).toBe(1);
    expect(diagnosticsOf(run).map((d) => d.code)).toEqual(['cli/infra-not-generated']);
    expect(spawn.calls).toHaveLength(0);
  });

  it('runs plan in the env root with the generated var file', () => {
    const made = generated();
    const spawn = recordingSpawn({ status: 0 });
    const run = aid(made, ['infra', 'plan', '--json'], spawn);

    expect(run.code).toBe(0);
    expect(spawn.calls).toHaveLength(1);
    const [call] = spawn.calls;
    expect(call?.command).toBe('tofu');
    expect(call?.args).toEqual([
      'plan',
      `-out=${tofuPlanPath('dev')}`,
      '-var-file=../../generated/deploy.auto.tfvars.json',
      '-input=false',
      '-no-color',
    ]);
    // The var file is relative to the env root, so that is where the tool must run.
    expect(call?.cwd?.split(/[\\/]/).slice(-3).join('/')).toBe('infra/envs/dev');
  });

  it('warns when the plan would destroy a managed knowledge base', () => {
    const made = generated();
    const planFile = tofuPlanPath('dev');
    const spawn: Spawn = (_command, args) => {
      if (args[0] === 'plan') {
        writeFileSync(planFile, 'saved plan');
        return { status: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'show') {
        return {
          status: 0,
          stdout: JSON.stringify({
            resource_changes: [
              {
                address: 'module.knowledge_base.aws_bedrockagent_knowledge_base.this["handbook"]',
                type: 'aws_bedrockagent_knowledge_base',
                change: { actions: ['delete'] },
              },
              {
                address:
                  'module.knowledge_base.aws_opensearchserverless_collection.vectors["handbook"]',
                type: 'aws_opensearchserverless_collection',
                change: { actions: ['delete'] },
              },
              {
                address: 'module.knowledge_base.aws_bedrockagent_knowledge_base.this["guide"]',
                type: 'aws_bedrockagent_knowledge_base',
                change: { actions: ['delete', 'create'] },
              },
            ],
          }),
          stderr: '',
        };
      }
      return { status: 0, stdout: '', stderr: '' };
    };

    const run = aid(made, ['infra', 'plan', '--json'], spawn);

    // A warning does not change the outcome: a teardown is still allowed.
    expect(run.code).toBe(0);
    expect(diagnosticsOf(run).map((d) => d.code)).toEqual(['cli/infra-knowledge-base-destroy']);
    expect(diagnosticsOf(run)[0]?.severity).toBe('warning');
    // A replacement rebuilds the corpus, so it is not reported as a destroy.
    expect(diagnosticsOf(run)[0]?.message).toContain('handbook');
    expect(diagnosticsOf(run)[0]?.message).not.toContain('guide');
    expect(run.json<{ destroyingKnowledgeBases?: string[] }>().destroyingKnowledgeBases).toEqual([
      'module.knowledge_base.aws_bedrockagent_knowledge_base.this["handbook"]',
    ]);
    // The plan is one command's artifact, so the warning path removes it.
    expect(existsSync(planFile)).toBe(false);
  });

  it('keeps the plan file inside its own directory whatever the env is spelled', () => {
    const planFile = tofuPlanPath('../../etc');
    expect(dirname(planFile)).toBe(dirname(tofuPlanPath('dev')));
    expect(planFile.split(/[\\/]/).pop()).toBe('aws-.._.._etc.tfplan');
  });

  it('reads no destroy out of a plan it cannot parse', () => {
    expect(destroyedKnowledgeBases('not json')).toEqual([]);
    expect(destroyedKnowledgeBases('{}')).toEqual([]);
    expect(destroyedKnowledgeBases(JSON.stringify({ resource_changes: 'nope' }))).toEqual([]);
    expect(destroyedKnowledgeBases(JSON.stringify({ resource_changes: [null, 1, {}] }))).toEqual(
      [],
    );
  });

  it('reports a missing binary as a usage error rather than a passing plan', () => {
    const made = generated();
    const spawn = recordingSpawn({ status: null });
    const run = aid(made, ['infra', 'plan', '--json'], spawn);

    expect(run.code).toBe(2);
    expect(diagnosticsOf(run).map((d) => d.code)).toEqual(['cli/infra-tofu-missing']);
    expect(run.json<{ status?: number }>().status).toBeUndefined();
  });

  it('refuses to apply to prod without --confirm-prod, before invoking tofu', () => {
    const made = generated();
    const spawn = recordingSpawn({ status: 0 });
    const run = aid(made, ['infra', 'apply', '--env', 'prod', '--json'], spawn);

    expect(run.code).toBe(2);
    expect(diagnosticsOf(run).map((d) => d.code)).toEqual(['cli/infra-confirm-prod-required']);
    expect(spawn.calls).toHaveLength(0);
  });

  it('applies to prod once confirmed, with auto-approve', () => {
    const made = generated();
    made.write('infra/envs/prod/.keep', '');
    const spawn = recordingSpawn({ status: 0 });
    const run = aid(made, ['infra', 'apply', '--env', 'prod', '--confirm-prod', '--json'], spawn);

    expect(run.code).toBe(0);
    expect(spawn.calls[0]?.args).toContain('-auto-approve');
  });

  it('distinguishes drift from a failed plan by exit status', () => {
    const made = generated();

    const drifted = aid(made, ['infra', 'drift', '--json'], recordingSpawn({ status: 2 }));
    expect(drifted.code).toBe(1);
    expect(diagnosticsOf(drifted).map((d) => d.code)).toEqual(['cli/infra-drift-detected']);

    const clean = aid(made, ['infra', 'drift', '--json'], recordingSpawn({ status: 0 }));
    expect(clean.code).toBe(0);
    expect(diagnosticsOf(clean)).toEqual([]);
  });

  it('uses -detailed-exitcode only for drift', () => {
    const made = generated();
    const spawn = recordingSpawn({ status: 0 });
    aid(made, ['infra', 'drift', '--json'], spawn);
    expect(spawn.calls[0]?.args).toContain('-detailed-exitcode');

    const planSpawn = recordingSpawn({ status: 0 });
    aid(made, ['infra', 'plan', '--json'], planSpawn);
    expect(planSpawn.calls[0]?.args).not.toContain('-detailed-exitcode');
  });

  it('reports a missing env root instead of planning against nothing', () => {
    const made = scratch();
    expect(aid(made, ['infra', 'gen']).code).toBe(0);
    // `gen` scaffolds the env root; remove it to simulate a tree that only has the
    // generated modules, where the operator has not run `gen` or deleted the scaffold.
    rmSync(join(made.root, 'infra', 'envs', 'dev'), { recursive: true, force: true });
    const spawn = recordingSpawn({ status: 0 });
    const run = aid(made, ['infra', 'plan', '--json'], spawn);

    expect(run.code).toBe(1);
    expect(diagnosticsOf(run).map((d) => d.code)).toEqual(['cli/infra-env-root-missing']);
    expect(spawn.calls).toHaveLength(0);
  });

  it('reports a failing tool with its stderr', () => {
    const made = generated();
    const spawn = recordingSpawn({ status: 1, stderr: 'Error: bad reference' });
    const run = aid(made, ['infra', 'plan', '--json'], spawn);

    expect(run.code).toBe(1);
    const [diagnostic] = diagnosticsOf(run);
    expect(diagnostic?.code).toBe('cli/infra-tofu-failed');
    expect(diagnostic?.hint).toContain('bad reference');
  });
});

describe('infra on a second cloud', () => {
  /** A plan whose only service is a `serverless` function, which GCP runs on Cloud Run. */
  const SERVERLESS_ONLY = `specVersion: "0.2"
project:
  name: ping
  namespace: aid.test
  targets: [py-fastapi]
models:
  small:
    provider: openai
    modelId: gpt-4o-mini
    capabilities: [json-schema]
    apiKeyEnv: OPENAI_API_KEY
prompts:
  answer:
    version: 1
    model: small
    template: "Answer the request."
    output:
      kind: text
guardrails:
  inbound:
    stages: [input]
    policies: [prompt-injection]
    action: block
    onFail:
      message: rejected.
      log: true
deployments:
  api:
    target: serverless
    secrets: [OPENAI_API_KEY]
pipelines:
  ping:
    trigger:
      http:
        method: get
        path: /ping
    steps:
      - generate:
          prompt: answer
          as: reply
`;

  /** The same project as a job; GCP runs it as a Cloud Run job. */
  const BATCH_ONLY = `specVersion: "0.5"
project:
  name: ping
  namespace: aid.test
  targets: [py-fastapi]
models:
  small:
    provider: openai
    modelId: gpt-4o-mini
    capabilities: [json-schema]
    apiKeyEnv: OPENAI_API_KEY
prompts:
  answer:
    version: 1
    model: small
    template: "Answer the request."
    output:
      kind: text
guardrails:
  inbound:
    stages: [input]
    policies: [prompt-injection]
    action: block
    onFail:
      message: rejected.
      log: true
deployments:
  api:
    target: batch
    pipeline: ping
    secrets: [OPENAI_API_KEY]
pipelines:
  ping:
    trigger:
      manual: true
    steps:
      - generate:
          prompt: answer
          as: reply
`;

  /** An edge deployment, which neither cloud has an infra module for. */
  const EDGE_ONLY = `specVersion: "0.5"
project:
  name: ping
  namespace: aid.test
  targets: [py-fastapi]
models:
  small:
    provider: openai
    modelId: gpt-4o-mini
    capabilities: [json-schema]
    apiKeyEnv: OPENAI_API_KEY
prompts:
  answer:
    version: 1
    model: small
    template: "Answer the request."
    output:
      kind: text
guardrails:
  inbound:
    stages: [input]
    policies: [prompt-injection]
    action: block
    onFail:
      message: rejected.
      log: true
deployments:
  api:
    target: edge
    secrets: [OPENAI_API_KEY]
pipelines:
  ping:
    trigger:
      http:
        method: get
        path: /ping
    steps:
      - generate:
          prompt: answer
          as: reply
`;

  /** An edge deployment whose guardrail asks Bedrock to evaluate it. */
  const MANAGED_EDGE = `specVersion: "0.11"
project:
  name: ping
  namespace: aid.test
  targets: [py-fastapi]
models:
  small:
    provider: openai
    modelId: gpt-4o-mini
    capabilities: [json-schema]
    apiKeyEnv: OPENAI_API_KEY
prompts:
  answer:
    version: 1
    model: small
    template: "Answer the request."
    output:
      kind: text
guardrails:
  inbound:
    engine: bedrock
    stages: [input]
    action: block
    bedrock:
      content:
        prompt-attack: high
    onFail:
      message: rejected.
      log: true
deployments:
  api:
    target: edge
    secrets: [OPENAI_API_KEY]
pipelines:
  ping:
    trigger:
      http:
        method: get
        path: /ping
    steps:
      - generate:
          prompt: answer
          as: reply
`;

  /** A Cloud Run service whose guardrail owns the Model Armor template it calls. */
  const MODEL_ARMOR = `specVersion: "0.15"
project:
  name: ping
  namespace: aid.test
  targets: [py-fastapi]
models:
  small:
    provider: openai
    modelId: gpt-4o-mini
    capabilities: [json-schema]
    apiKeyEnv: OPENAI_API_KEY
prompts:
  answer:
    version: 1
    model: small
    template: "Answer the request."
    output:
      kind: text
guardrails:
  inbound:
    engine: model-armor
    stages: [input, output]
    action: block
    modelArmor:
      rai:
        hate: medium-and-above
        dangerous: high
      promptInjection: low-and-above
      maliciousUri: false
    onFail:
      message: rejected.
      log: true
deployments:
  api:
    target: container
    secrets: [OPENAI_API_KEY]
pipelines:
  ping:
    trigger:
      http:
        method: get
        path: /ping
    steps:
      - generate:
          prompt: answer
          as: reply
`;

  it('refuses a Model Armor guardrail on AWS, which has no such product', () => {
    const made = project(MODEL_ARMOR);
    created.push(made);

    const run = aid(made, ['infra', 'gen', '--json']);
    expect(run.code).toBe(1);
    const [diagnostic] = diagnosticsOf(run);
    expect(diagnostic?.code).toBe('cli/infra-guardrail-unsupported');
    expect(diagnostic?.message).toContain('Model Armor');
    expect(diagnostic?.message).toContain('api');
    expect(diagnostic?.hint).toContain('Remove `engine: model-armor`');
    expect(made.walk()).not.toContain(TFVARS);
  });

  it('refuses a Model Armor guardrail on an edge function, which has no environment', () => {
    // The engine is the right one for the cloud here; the target is what cannot carry it.
    const made = project(MODEL_ARMOR.replace('    target: container', '    target: edge'));
    created.push(made);

    const run = aid(made, ['infra', 'gen', '--json']);
    expect(run.code).toBe(1);
    const [diagnostic] = diagnosticsOf(run);
    expect(diagnostic?.code).toBe('cli/infra-guardrail-unsupported');
    expect(diagnostic?.message).toContain('a Model Armor template');
    expect(made.walk()).not.toContain(TFVARS);
  });

  it('provisions the Model Armor template the spec owns and exports it to the service', () => {
    const made = project(MODEL_ARMOR);
    created.push(made);

    const run = aid(made, ['infra', 'gen', '--cloud', 'gcp', '--json']);
    expect(run.code).toBe(0);

    expect(made.walk()).toContain('infra/generated/modules/model-armor/main.tf');

    const tfvars = JSON.parse(made.read(TFVARS));
    expect(tfvars.services.api.guardrail_engines).toEqual(['model-armor']);
    // The spec vocabulary is not a Cloud enum, so it is translated exactly once, here.
    // Categories are sorted by their Cloud spelling, not by spec order.
    expect(tfvars.model_armor_templates).toEqual({
      api: {
        rai: [
          { type: 'DANGEROUS', confidence: 'HIGH' },
          { type: 'HATE_SPEECH', confidence: 'MEDIUM_AND_ABOVE' },
        ],
        prompt_injection: { confidence: 'LOW_AND_ABOVE' },
        // An explicit `false` is kept: omitting a filter is a different intent.
        malicious_uri: false,
      },
    });

    // The module creates the template; the env root hands its resource names to the
    // compute module, which is the only place that can spell MODEL_ARMOR_TEMPLATE.
    const readme = made.read(`${GENERATED}/README.md`);
    expect(readme).toContain('module "model-armor"');
    expect(readme).toContain('model_armor_templates = module.model-armor.templates');
    const cloudrun = made.read(`${GENERATED}/modules/cloudrun/main.tf`);
    expect(cloudrun).toContain('MODEL_ARMOR_TEMPLATE');
  });

  it('names no template variable when the operator owns it', () => {
    // 0.14's story: the app reads MODEL_ARMOR_TEMPLATE the operator supplies. The module
    // is not emitted, so the env root falls back to the variable rather than a resource.
    const made = project(MODEL_ARMOR_OPERATOR);
    created.push(made);

    const run = aid(made, ['infra', 'gen', '--cloud', 'gcp', '--json']);
    expect(run.code).toBe(0);

    expect(made.walk()).not.toContain('infra/generated/modules/model-armor/main.tf');
    const tfvars = JSON.parse(made.read(TFVARS));
    expect(tfvars.model_armor_templates).toEqual({});
    expect(made.read(`${GENERATED}/README.md`)).toContain(
      'model_armor_templates = var.model_armor_templates',
    );
  });

  /** 0.14's story: the engine names a template the operator created and supplies. */
  const MODEL_ARMOR_OPERATOR = `specVersion: "0.14"
project:
  name: ping
  namespace: aid.test
  targets: [py-fastapi]
models:
  small:
    provider: openai
    modelId: gpt-4o-mini
    capabilities: [json-schema]
    apiKeyEnv: OPENAI_API_KEY
prompts:
  answer:
    version: 1
    model: small
    template: "Answer the request."
    output:
      kind: text
guardrails:
  inbound:
    engine: model-armor
    stages: [input, output]
    action: block
    onFail:
      message: rejected.
      log: true
deployments:
  api:
    target: container
    secrets: [OPENAI_API_KEY]
pipelines:
  ping:
    trigger:
      http:
        method: get
        path: /ping
    steps:
      - generate:
          prompt: answer
          as: reply
`;

  it('rejects an unknown cloud before writing anything', () => {
    const made = scratch();
    const run = aid(made, ['infra', 'gen', '--cloud', 'mars', '--json']);

    expect(run.code).toBe(2);
    expect(diagnosticsOf(run).map((d) => d.code)).toEqual(['cli/infra-unknown-cloud']);
    expect(made.walk()).not.toContain(TFVARS);
  });

  it('refuses cdk on gcp rather than emitting a tree that cannot synth', () => {
    const made = scratch();
    const run = aid(made, ['infra', 'gen', '--iac', 'cdk', '--cloud', 'gcp', '--json']);

    expect(run.code).toBe(2);
    expect(diagnosticsOf(run).map((d) => d.code)).toEqual(['cli/infra-cloud-backend-unsupported']);
    expect(made.walk()).not.toContain(TFVARS);
  });

  /** 0.25's story: the deployment pins its own cloud, so a flag cannot move it. */
  const GCP_PINNED = `specVersion: "0.25"
project:
  name: ping
  namespace: aid.test
  targets: [py-fastapi]
models:
  small:
    provider: openai
    modelId: gpt-4o-mini
    capabilities: [json-schema]
    apiKeyEnv: OPENAI_API_KEY
prompts:
  answer:
    version: 1
    model: small
    template: "Answer the request."
    output:
      kind: text
guardrails:
  inbound:
    engine: model-armor
    stages: [input, output]
    action: block
    onFail:
      message: rejected.
      log: true
deployments:
  api:
    target: container
    cloud: gcp
    region: europe-west1
    secrets: [OPENAI_API_KEY]
evals:
  answers:
    target: pipeline:ping
    dataset:
      source: file
      uri: datasets/ping.jsonl
    metrics:
      - kind: contains
        field: reply
        value: pong
    gate:
      ci: true
pipelines:
  ping:
    trigger:
      http:
        method: get
        path: /ping
    steps:
      - generate:
          prompt: answer
          as: reply
`;

  it('generates for the cloud the spec pins when no flag is given', () => {
    const made = scratchSpec(GCP_PINNED);
    expect(aid(made, ['infra', 'gen']).code).toBe(0);

    expect(made.walk()).toContain('infra/generated/modules/cloudrun/main.tf');
    expect(made.walk()).not.toContain('infra/generated/modules/container/main.tf');
    expect(made.read(`${GENERATED}/README.md`)).toContain('infra/envs/gcp-dev');
  });

  it('refuses a --cloud that disagrees with the pin instead of silently overriding it', () => {
    const made = scratchSpec(GCP_PINNED);
    const run = aid(made, ['infra', 'gen', '--cloud', 'aws', '--json']);

    expect(run.code).toBe(2);
    expect(diagnosticsOf(run).map((d) => d.code)).toEqual(['cli/infra-cloud-conflict']);
    expect(diagnosticsOf(run)[0]?.message).toContain('pins cloud "gcp"');
    expect(diagnosticsOf(run)[0]?.hint).toContain('Drop --cloud');
    expect(made.walk()).not.toContain(TFVARS);
  });

  it('accepts a --cloud that agrees with the pin', () => {
    const made = scratchSpec(GCP_PINNED);
    expect(aid(made, ['infra', 'gen', '--cloud', 'gcp']).code).toBe(0);
  });

  it('refuses cdk for a pinned gcp even when no --cloud was passed', () => {
    // The pin is resolved before the backend check, so `--iac cdk` cannot slip past it
    // just because the flag that would have named gcp was omitted.
    const made = scratchSpec(GCP_PINNED);
    const run = aid(made, ['infra', 'gen', '--iac', 'cdk', '--json']);

    expect(run.code).toBe(2);
    expect(diagnosticsOf(run).map((d) => d.code)).toEqual(['cli/infra-cloud-backend-unsupported']);
  });

  it('emits Cloud Run for the example, and no AWS module', () => {
    const made = scratch();
    expect(aid(made, ['infra', 'gen', '--cloud', 'gcp']).code).toBe(0);

    const walked = made.walk();
    expect(walked).toContain('infra/generated/modules/cloudrun/main.tf');
    expect(walked.filter((path) => path.includes('/modules/serverless/'))).toEqual([]);
    expect(walked.filter((path) => path.includes('/modules/container/'))).toEqual([]);

    const readme = made.read(`${GENERATED}/README.md`);
    expect(readme).toContain('modules/cloudrun/');
    expect(readme).toContain('infra/envs/gcp-dev');
  });

  it('runs a batch deployment as a Cloud Run job, and no AWS batch module', () => {
    const made = project(BATCH_ONLY);
    created.push(made);

    const run = aid(made, ['infra', 'gen', '--cloud', 'gcp', '--json']);
    expect(run.code).toBe(0);
    const walked = made.walk();
    expect(walked).toContain('infra/generated/modules/cloudrunjob/main.tf');
    expect(walked.filter((path) => path.includes('/modules/batch/'))).toEqual([]);
    expect(walked.filter((path) => path.includes('/modules/cloudrun/'))).toEqual([]);

    const readme = made.read(`${GENERATED}/README.md`);
    expect(readme).toContain('modules/cloudrunjob/');
    // Cloud Batch has no resource in the stable provider, so the README has to name the
    // thing that actually runs the job rather than a resource that does not exist.
    expect(readme).toContain('gcloud run jobs execute');
  });

  it('names the services a cloud cannot deploy rather than silently dropping them', () => {
    const made = project(EDGE_ONLY);
    created.push(made);

    const run = aid(made, ['infra', 'gen', '--cloud', 'gcp', '--json']);
    expect(run.code).toBe(1);
    const refused = diagnosticsOf(run).map((d) => d.code);
    expect(refused).toEqual(['cli/infra-cloud-target-unsupported']);
    // The message has to say which service, or the operator cannot act on it.
    expect(diagnosticsOf(run)[0]?.message).toContain('api');
    expect(made.walk()).not.toContain(TFVARS);
  });

  it('refuses declared-only egress on GCP, whose Cloud Run path emits no rule', () => {
    // The IR gate accepts the declaration because `serverless` emits the restriction on
    // AWS. Which compute a target compiles to is a property of the cloud, and the cloud is
    // resolved here rather than in the IR, so this is the first layer that can see it.
    const made = project(SERVERLESS_EGRESS);
    created.push(made);

    const run = aid(made, ['infra', 'gen', '--cloud', 'gcp', '--json']);
    expect(run.code).toBe(1);
    const refused = diagnosticsOf(run).map((d) => d.code);
    expect(refused).toEqual(['cli/infra-cloud-egress-unsupported']);
    expect(diagnosticsOf(run)[0]?.message).toContain('api');
    expect(made.walk()).not.toContain(TFVARS);
  });

  it('accepts declared-only egress on the cloud that emits it', () => {
    const made = project(SERVERLESS_EGRESS);
    created.push(made);

    expect(aid(made, ['infra', 'gen', '--cloud', 'aws']).code).toBe(0);
    expect(JSON.parse(made.read(TFVARS)).egress_declared_only).toBe(true);
  });

  it('refuses a Bedrock guardrail on GCP, which has nothing to evaluate it', () => {
    const made = project(MANAGED_SPEC);
    created.push(made);

    const run = aid(made, ['infra', 'gen', '--cloud', 'gcp', '--json']);
    expect(run.code).toBe(1);
    const [diagnostic] = diagnosticsOf(run);
    expect(diagnostic?.code).toBe('cli/infra-guardrail-unsupported');
    expect(diagnostic?.message).toContain('api');
    expect(made.walk()).not.toContain(TFVARS);
  });

  it('refuses a Bedrock guardrail on an edge function, which has no environment', () => {
    const made = project(MANAGED_EDGE);
    created.push(made);

    const run = aid(made, ['infra', 'gen', '--json']);
    expect(run.code).toBe(1);
    const [diagnostic] = diagnosticsOf(run);
    expect(diagnostic?.code).toBe('cli/infra-guardrail-unsupported');
    expect(diagnostic?.message).toContain('edge');
    expect(made.walk()).not.toContain(TFVARS);
  });

  it('deploys a serverless service to Cloud Run, since gen2 takes no image', () => {
    const made = project(SERVERLESS_ONLY);
    created.push(made);

    const run = aid(made, ['infra', 'gen', '--cloud', 'gcp', '--json']);
    expect(run.code).toBe(0);
    const walked = made.walk();
    expect(walked).toContain('infra/generated/modules/cloudrun/main.tf');
    expect(walked.filter((path) => path.includes('/modules/serverless/'))).toEqual([]);
    // One image-based packaging model on GCP: the same Dockerfile image serves both, and
    // the generated README says so rather than leaving the operator to guess.
    expect(made.read(`${GENERATED}/README.md`)).toContain(
      'A `serverless` service also lands on Cloud Run',
    );
  });

  it('keeps aws the default, so an existing invocation is unchanged', () => {
    const made = scratch();
    expect(aid(made, ['infra', 'gen']).code).toBe(0);
    expect(made.walk()).toContain('infra/generated/modules/container/main.tf');
    expect(made.read(`${GENERATED}/README.md`)).toContain('infra/envs/dev');
  });
});

describe('infra with cdk', () => {
  /** One edge service, the smallest plan that still needs a construct. */
  const EDGE_SPEC = `specVersion: "0.5"
project:
  name: ping
  namespace: aid.test.ping
  targets: [py-fastapi]
models:
  small:
    provider: openai
    modelId: gpt-4o-mini
    capabilities: [json-schema]
    apiKeyEnv: OPENAI_API_KEY
prompts:
  answer:
    version: 1
    model: small
    template: "Answer the request."
    output:
      kind: text
guardrails:
  inbound:
    stages: [input]
    policies: [prompt-injection]
    action: block
    onFail:
      message: rejected.
      log: true
deployments:
  ping:
    target: edge
    secrets: [OPENAI_API_KEY]
pipelines:
  ping:
    trigger:
      http:
        method: get
        path: /ping
    steps:
      - generate:
          prompt: answer
          as: reply
`;

  const RUNTIME_SPEC = `specVersion: "0.13"
project:
  name: runtime
  namespace: aid.test.runtime
  targets: [py-fastapi]
models:
  fast:
    provider: fake
    modelId: fake-deterministic-1
    capabilities: [json-schema]
prompts:
  draft:
    version: 1
    model: fast
    template: "Hello."
    output:
      kind: text
guardrails:
  inbound:
    stages: [input]
    policies: [prompt-injection]
    action: block
    onFail:
      message: rejected.
      log: true
pipelines:
  chat:
    trigger:
      http:
        method: post
        path: /chat
    steps:
      - generate:
          prompt: draft
          as: reply
deployments:
  api:
    target: container
    runtime:
      platform: aws-agentcore
    secrets: []
`;

  function cdkGenerated(): ReturnType<typeof project> {
    const made = scratch();
    expect(aid(made, ['infra', 'gen']).code).toBe(0);
    made.write('infra/cdk/dev/.keep', '');
    return made;
  }

  it('drives the cdk app root with its own argv', () => {
    const made = cdkGenerated();
    const spawn = recordingSpawn({ status: 0 });
    const run = aid(made, ['infra', 'plan', '--iac', 'cdk', '--json'], spawn);

    expect(run.code).toBe(0);
    expect(spawn.calls).toHaveLength(1);
    const [call] = spawn.calls;
    expect(call?.command).toBe('cdk');
    expect(call?.args).toEqual(['diff', '--no-color']);
    // CDK resolves its app from the nearest cdk.json, so the app root is the cwd.
    expect(call?.cwd?.split(/[\\/]/).slice(-3).join('/')).toBe('infra/cdk/dev');
  });

  it('uses --fail only for drift, so plan mirrors tofu plan', () => {
    const made = cdkGenerated();

    const driftSpawn = recordingSpawn({ status: 0 });
    aid(made, ['infra', 'drift', '--iac', 'cdk', '--json'], driftSpawn);
    expect(driftSpawn.calls[0]?.args).toContain('--fail');

    // `cdk diff` exits 0 for a non-empty plan without --fail, exactly as `tofu plan` does
    // without -detailed-exitcode. `plan` reports that the plan ran; `drift` is the gate.
    const planSpawn = recordingSpawn({ status: 0 });
    const run = aid(made, ['infra', 'plan', '--iac', 'cdk', '--json'], planSpawn);
    expect(planSpawn.calls[0]?.args).not.toContain('--fail');
    expect(run.code).toBe(0);
  });

  it('never leaves an apply waiting for an interactive approval', () => {
    const made = cdkGenerated();
    const spawn = recordingSpawn({ status: 0 });
    const run = aid(made, ['infra', 'apply', '--iac', 'cdk', '--json'], spawn);

    expect(run.code).toBe(0);
    expect(spawn.calls[0]?.args).toEqual(['deploy', '--require-approval', 'never', '--no-color']);
  });

  it('keeps the prod confirmation in front of the cdk binary', () => {
    const made = cdkGenerated();
    made.write('infra/cdk/prod/.keep', '');
    const spawn = recordingSpawn({ status: 0 });
    const run = aid(made, ['infra', 'apply', '--iac', 'cdk', '--env', 'prod', '--json'], spawn);

    expect(run.code).toBe(2);
    expect(diagnosticsOf(run).map((d) => d.code)).toEqual(['cli/infra-confirm-prod-required']);
    expect(spawn.calls).toHaveLength(0);
  });

  it('reads a cdk drift exit as drift, and everything else as a failure', () => {
    const made = cdkGenerated();

    const drifted = aid(
      made,
      ['infra', 'drift', '--iac', 'cdk', '--json'],
      recordingSpawn({ status: 1 }),
    );
    expect(drifted.code).toBe(1);
    expect(diagnosticsOf(drifted).map((d) => d.code)).toEqual(['cli/infra-drift-detected']);

    // CDK has no -detailed-exitcode, so a crash that exits 2 must not read as clean.
    const broken = aid(
      made,
      ['infra', 'drift', '--iac', 'cdk', '--json'],
      recordingSpawn({ status: 2, stderr: 'boom' }),
    );
    expect(broken.code).toBe(1);
    expect(diagnosticsOf(broken).map((d) => d.code)).toEqual(['cli/infra-cdk-failed']);
    expect(diagnosticsOf(broken)[0]?.hint).toContain('boom');
  });

  it('reports a missing cdk as usage, not as a passing plan', () => {
    const made = cdkGenerated();
    const run = aid(
      made,
      ['infra', 'plan', '--iac', 'cdk', '--json'],
      recordingSpawn({ status: null }),
    );

    expect(run.code).toBe(2);
    expect(diagnosticsOf(run).map((d) => d.code)).toEqual(['cli/infra-cdk-missing']);
    expect(run.json<{ status?: number }>().status).toBeUndefined();
  });

  it('requires the cdk app root rather than running from the project root', () => {
    const made = scratch();
    expect(aid(made, ['infra', 'gen']).code).toBe(0);
    const spawn = recordingSpawn({ status: 0 });
    const run = aid(made, ['infra', 'plan', '--iac', 'cdk', '--json'], spawn);

    expect(run.code).toBe(1);
    expect(diagnosticsOf(run).map((d) => d.code)).toEqual(['cli/infra-env-root-missing']);
    expect(spawn.calls).toHaveLength(0);
  });

  it('rejects an unknown backend before spawning anything', () => {
    const made = cdkGenerated();
    const spawn = recordingSpawn({ status: 0 });
    const run = aid(made, ['infra', 'plan', '--iac', 'pulumi', '--json'], spawn);

    expect(run.code).toBe(2);
    expect(diagnosticsOf(run).map((d) => d.code)).toEqual(['cli/infra-unknown-iac']);
    expect(spawn.calls).toHaveLength(0);
  });

  // Every target now has a construct, so the gate admits each one and emits the module
  // that renders it. A `gen` that exits 0 while omitting the module would deploy a
  // partial app, so assert the file rather than the exit code alone.
  it.each([
    ['batch', BATCH_SPEC, 'batch.cjs'],
    ['edge', EDGE_SPEC, 'edge.cjs'],
  ])('emits the %s construct rather than refusing the plan', (_label, spec, file) => {
    const made = scratchSpec(spec);
    const run = aid(made, ['infra', 'gen', '--iac', 'cdk', '--json']);

    expect(run.code).toBe(0);
    expect(made.walk()).toContain(`${GENERATED}/cdk/${file}`);
  });

  it('refuses a managed agent runtime, which has no construct either', () => {
    const made = scratchSpec(RUNTIME_SPEC);
    const run = aid(made, ['infra', 'gen', '--iac', 'cdk', '--json']);

    expect(run.code).toBe(2);
    expect(diagnosticsOf(run)[0]?.code).toBe('cli/infra-cloud-backend-unsupported');
    expect(diagnosticsOf(run)[0]?.message).toContain('managed agent runtime');
    expect(made.walk()).not.toContain(TFVARS);
  });

  // `plan` and `apply` read the emitted plan, not the spec, so a `gen` run without
  // `--iac cdk` would otherwise let a partial app be driven.
  it('refuses a saved plan the gate cannot express before spawning cdk', () => {
    const made = scratchSpec(RUNTIME_SPEC);
    expect(aid(made, ['infra', 'gen']).code).toBe(0);
    made.write('infra/cdk/dev/.keep', '');
    const spawn = recordingSpawn({ status: 0 });
    const run = aid(made, ['infra', 'plan', '--iac', 'cdk', '--json'], spawn);

    expect(run.code).toBe(2);
    expect(diagnosticsOf(run).map((d) => d.code)).toEqual(['cli/infra-cloud-backend-unsupported']);
    expect(diagnosticsOf(run)[0]?.message).toContain('managed agent runtime');
    expect(spawn.calls).toHaveLength(0);
  });
});

/**
 * The reachability declaration reaching the module that builds the load balancer.
 *
 * The key is environment-level rather than per service because the container module builds
 * one load balancer for every service in the environment, which is also why the `network`
 * gate refuses a set that disagrees. It is emitted only when a service asks for it, so a
 * project that never mentions reachability keeps the tfvars it already had.
 */
describe('internal ingress in generated infra', () => {
  const REACH = `specVersion: "0.37"
project:
  name: reach
  namespace: aid.test
  targets: [py-fastapi]
models:
  small:
    provider: openai
    modelId: gpt-4o-mini
    capabilities: [json-schema]
    apiKeyEnv: OPENAI_API_KEY
prompts:
  answer:
    version: 1
    model: small
    template: "Answer the request."
    output:
      kind: text
guardrails:
  inbound:
    engine: builtin
    policies: [prompt-injection]
    stages: [input, output]
    action: block
    onFail:
      message: rejected.
      log: true
pipelines:
  ping:
    trigger:
      http:
        method: get
        path: /ping
    steps:
      - generate:
          prompt: answer
          as: reply
evals:
  answers:
    target: pipeline:ping
    dataset:
      source: file
      uri: datasets/ping.jsonl
    metrics:
      - kind: contains
        field: reply
        value: pong
    gate:
      ci: true
deployments:
  api:
    target: container
    cloud: aws
    region: eu-west-1
    secrets: [OPENAI_API_KEY]
    network:
      ingress: internal
      allowFrom: [10.0.0.0/8, 172.16.0.0/12]
`;

  /** The same spec with no `network` block, which is every project written before 0.37. */
  const PUBLIC = REACH.replace(
    `    network:
      ingress: internal
      allowFrom: [10.0.0.0/8, 172.16.0.0/12]
`,
    '',
  );

  function generated(spec: string): Record<string, unknown> {
    const made = scratchSpec(spec);
    const run = aid(made, ['infra', 'gen', '--json']);
    if (run.code !== 0) {
      const { diagnostics } = JSON.parse(run.stdout) as {
        diagnostics: { severity: string; code: string; message: string }[];
      };
      throw new Error(
        `infra gen refused: ${diagnostics
          .map((d) => `${d.severity} ${d.code}: ${d.message}`)
          .join(' | ')}`,
      );
    }
    return JSON.parse(made.read(TFVARS)) as Record<string, unknown>;
  }

  it('tells the module to build an internal load balancer and who may reach it', () => {
    const tfvars = generated(REACH);

    expect(tfvars.internal).toBe(true);
    expect(tfvars.internal_allow_from).toEqual(['10.0.0.0/8', '172.16.0.0/12']);
  });

  it('emits neither key for a deployment that never asked for a private placement', () => {
    const tfvars = generated(PUBLIC);

    expect(tfvars).not.toHaveProperty('internal');
    expect(tfvars).not.toHaveProperty('internal_allow_from');
  });

  it('tells the module to restrict egress when the spec declares declared-only', () => {
    const restricted = REACH.replace(
      '      allowFrom: [10.0.0.0/8, 172.16.0.0/12]\n',
      '      allowFrom: [10.0.0.0/8, 172.16.0.0/12]\n      egress: declared-only\n',
    );
    expect(restricted).not.toBe(REACH);

    const tfvars = generated(restricted);
    expect(tfvars.egress_declared_only).toBe(true);
  });

  it('leaves egress alone for a spec that never declared it', () => {
    // The module's own default is the blanket rule, so an absent key is not a restriction.
    // Taking a live deployment off the network on a generator upgrade would be a silent change.
    const tfvars = generated(REACH);

    expect(tfvars).not.toHaveProperty('egress_declared_only');
  });

  it('restricts egress without a private ingress, because the two are separate layers', () => {
    const publicEgress = PUBLIC.replace(
      '    secrets: [OPENAI_API_KEY]\n',
      '    secrets: [OPENAI_API_KEY]\n    network:\n      ingress: public\n      egress: declared-only\n',
    );
    expect(publicEgress).not.toBe(PUBLIC);

    const tfvars = generated(publicEgress);
    expect(tfvars.egress_declared_only).toBe(true);
    expect(tfvars).not.toHaveProperty('internal');
  });

  it('restricts egress for a serverless deployment, which attaches the function to a VPC', () => {
    // A function outside a VPC has no security group, so the declaration used to have
    // nothing to act on. The module now creates the group and attaches the function.
    const made = scratchSpec(SERVERLESS_EGRESS);
    expect(aid(made, ['infra', 'gen']).code).toBe(0);

    expect(JSON.parse(made.read(TFVARS)).egress_declared_only).toBe(true);
    const main = made.read(`${GENERATED}/modules/serverless/main.tf`);
    expect(main).toContain('resource "aws_security_group" "restricted"');
    expect(main).toContain('dynamic "vpc_config"');
  });

  it('leaves a serverless deployment outside a VPC when the spec declares no egress', () => {
    // Attaching every existing project's functions to a VPC on a version bump would put
    // them in a network whose route out nobody declared.
    const tfvars = generated(MANAGED_SPEC);

    expect(tfvars).not.toHaveProperty('egress_declared_only');
  });
});
