/**
 * The templates `aid init --template <name>` scaffolds.
 *
 * A template is a whole spec, not a fragment. `aid init` lowers it and runs every gate
 * before it writes anything, so a template that ships here is one `aid validate` and
 * `aid gen` accept on the day it ships; `templates.test.ts` re-checks both.
 *
 * `standard` and `enterprise` are the generalized bases: pick the profile, replace the
 * prompt, route and eval cases with your domain, and keep the guards, budgets and overlay
 * contract. `support-copilot` and `enterprise-approvals` remain the worked golden paths in
 * a concrete domain. All four carry an `overridable` block, because a template is the base
 * half of the overlay workflow: `aid fleet` reads the block as the contract a per-customer
 * overlay may move, and refuses an overlay that exercises anything it does not list.
 */

import { SPEC_VERSION_LATEST } from '@aid-framework/spec';

export const TEMPLATE_NAMES = [
  'standard',
  'enterprise',
  'support-copilot',
  'enterprise-approvals',
] as const;

export type TemplateName = (typeof TEMPLATE_NAMES)[number];

export interface TemplateSummary {
  readonly name: TemplateName;
  readonly profile: 'standard' | 'enterprise';
  readonly summary: string;
}

export const TEMPLATE_SUMMARIES: readonly TemplateSummary[] = [
  {
    name: 'standard',
    profile: 'standard',
    summary:
      'A generalized standard-profile base: one model, one prompt and pipeline, an agent, guardrails on both sides, and a starter eval to replace with your domain.',
  },
  {
    name: 'enterprise',
    profile: 'enterprise',
    summary:
      'A generalized enterprise-profile base: generated OIDC verification, private networking, audit, approvals, durable state, and a human-approved write tool.',
  },
  {
    name: 'support-copilot',
    profile: 'standard',
    summary:
      'A support copilot on managed defaults: one model, one reply prompt, guardrails on both sides, and an eval gate.',
  },
  {
    name: 'enterprise-approvals',
    profile: 'enterprise',
    summary:
      'An enterprise claims desk: OIDC, private networking, audit, durable state, and a human approval before a write.',
  },
];

export function isTemplateName(value: string): value is TemplateName {
  return (TEMPLATE_NAMES as readonly string[]).includes(value);
}

function isEnterpriseTemplate(name: TemplateName): boolean {
  return name === 'enterprise' || name === 'enterprise-approvals';
}

function standardSpec(projectName: string): string {
  return `specVersion: "${SPEC_VERSION_LATEST}"

# A generalized standard-profile base. Replace the prompt text, route names and eval cases
# with your domain; the guards, budgets and overlay contract are the starting shape.
project:
  name: ${projectName}
  namespace: example.standard
  description: A standard-profile base service with one prompt, an agent, guardrails on both sides and a CI-gated eval, ready to specialize for your domain.
  targets:
    - py-fastapi

profile: standard

overridable:
  deployments.api.region:
    from: [us-east-1, eu-west-1]
  models.fast.modelId:
    from: [gpt-4o-mini, gpt-4.1-mini]
  agents.assistant_agent.maxCostBudget:
    max: 0.05
  evals.response_quality.gate.maxRegression:
    max: 0.1

types:
  Answer:
    kind: struct
    fields:
      text:
        type: string
        required: true

models:
  fast:
    provider: openai
    modelId: gpt-4o-mini
    apiKeyEnv: OPENAI_API_KEY
    capabilities: [json-schema, tools]
    params:
      temperature: 0.2
      maxTokens: 256
    costProfile: openai-gpt-4o-mini
    limits:
      maxInputTokens: 8192
      maxOutputTokens: 256

prompts:
  assistant_instructions:
    version: 1
    model: fast
    template: |
      You are a task assistant. Follow the caller's instructions and say when a request is out of scope.
    output:
      kind: text
  respond:
    version: 1
    model: fast
    template: |
      Answer the request below. Replace this prompt with the instructions for your domain.
      Request: {{ request }}
    variables:
      request:
        type: string
        required: true
    output:
      kind: structured
      schema: Answer

agents:
  assistant_agent:
    name: Base assistant
    instructions: assistant_instructions
    model: fast
    guardrails: [input_guard]
    maxSteps: 4
    maxCostBudget: 0.02

guardrails:
  input_guard:
    stages: [input]
    policies: [prompt-injection]
    action: block
    onFail:
      message: The request looked like an attempt to override the assistant's instructions.
      log: true
  output_guard:
    stages: [output]
    policies: [pii-detect]
    action: block
    onFail:
      message: The response carried personal data, so it was blocked.
      log: true

evals:
  response_quality:
    target: pipeline:handle_request
    dataset:
      source: file
      uri: evals/base.json
    metrics:
      - kind: json-schema
        schema: Answer
    gate:
      ci: true
      maxRegression: 0.05

pipelines:
  handle_request:
    description: Answer one request with the base prompt.
    trigger:
      http:
        method: post
        path: /respond
    steps:
      - generate:
          prompt: respond
          input:
            request: "{{ event.request }}"
          as: answer
      - emit:
          event: Answer

deployments:
  api:
    target: container
    cloud: aws
    region: us-east-1
    streaming: false
    secrets: [OPENAI_API_KEY]`;
}

function enterpriseSpec(projectName: string): string {
  return `specVersion: "${SPEC_VERSION_LATEST}"

# A generalized enterprise-profile base. It declares the controls the profile gate
# requires and keeps them as the starting shape; replace the prompt, tool, route and eval
# cases with your domain.
project:
  name: ${projectName}
  owner: platform-team
  namespace: example.enterprise
  description: An enterprise-profile base service with generated OIDC verification, private networking, audit, approvals, durable state and a human-approved write tool.
  targets:
    - py-fastapi

profile: enterprise

overridable:
  deployments.prod.region:
    from: [eu-central-1, us-east-1, ap-southeast-2]
  models.fast.modelId:
    from: [gpt-4o-mini, gpt-4.1-mini]
  agents.assistant_agent.maxCostBudget:
    max: 2.5
  deployments.prod.audit.retentionDays:
    max: 730

types:
  Answer:
    kind: struct
    fields:
      text:
        type: string
        required: true
  ChangeRequest:
    kind: struct
    fields:
      summary:
        type: string
        required: true
      approved:
        type: boolean
        required: true

models:
  fast:
    provider: openai
    modelId: gpt-4o-mini
    capabilities: [json-schema, tools]
    apiKeyEnv: OPENAI_API_KEY
    costProfile: openai-gpt-4o-mini
    limits:
      maxInputTokens: 8192
      maxOutputTokens: 512

prompts:
  assistant_instructions:
    version: 1
    model: fast
    template: |
      You are a task assistant. Explain what will happen before calling a write tool.
    output:
      kind: text
  respond:
    version: 2
    model: fast
    template: |
      Answer the request below. Replace this prompt with the instructions for your domain.
      Request: {{ request }}
    variables:
      request:
        type: string
        required: true
    output:
      kind: structured
      schema: Answer

tools:
  apply_change:
    description: Apply one approved change on behalf of the caller.
    input: ChangeRequest
    output: ChangeRequest
    handler:
      kind: business
      symbol: apply_change
    sideEffects: write
    requiresConfirmation: true
    auth: "isAuthenticated() and hasScope('app:write')"

state:
  kind: postgres
  urlEnv: DATABASE_URL
  ttlHours: 168
  signingKeyEnv: AID_CHECKPOINT_KEY
  checkpointTtlMinutes: 30

agents:
  assistant_agent:
    name: Base enterprise assistant
    owner: platform-team
    dataClass: confidential
    instructions: assistant_instructions
    model: fast
    tools: [apply_change]
    guardrails: [input_guard]
    maxSteps: 8
    maxCostBudget: 2.5
    state:
      kind: postgres
      urlEnv: DATABASE_URL
      ttlHours: 24
      signingKeyEnv: AID_CHECKPOINT_KEY
      checkpointTtlMinutes: 30
    humanInTheLoop:
      when: "not hasRole('auto_approver')"
      channel: change-review

guardrails:
  input_guard:
    stages: [input]
    policies: [pii-detect, prompt-injection]
    action: block
    onFail:
      message: The request was rejected by the input guardrail.
      log: true
  output_guard:
    stages: [output]
    policies: [pii-detect]
    action: block
    onFail:
      message: The response was rejected by the output guardrail.
      log: true
  tool_call_guard:
    stages: [tool-call]
    policies: [pii-detect]
    action: block
    tools: [apply_change]
    onFail:
      message: The tool call was rejected by the tool-call guardrail.
      log: true

observability:
  trace: true
  export: otlp
  endpointEnv: OTEL_EXPORTER_OTLP_ENDPOINT
  feedback:
    signals:
      rating:
        kind: thumbs
        description: Was this answer useful
      correction:
        kind: correction
        description: The response the assistant should have produced
      handoff:
        kind: escalation
        description: The request was escalated to a human
    pii:
      redact:
        - request
    retentionDays: 90
    persistent: true

evals:
  response_quality:
    target: pipeline:handle_request
    dataset:
      source: file
      uri: evals/base.json
    metrics:
      - kind: json-schema
        schema: Answer
    gate:
      ci: true
      maxRegression: 0.05
      minMean: 0.8
      promotion:
        allowedQualityDrop: 0.01
        baseline:
          prompt: respond
          version: 1
        approval:
          by: [platform-lead]
          record: app/approvals/respond.md

deployments:
  prod:
    target: container
    cloud: aws
    region: eu-central-1
    audit:
      sink: cloudwatch
      retentionDays: 400
    identity:
      kind: oidc
      issuer: https://login.example.com
      audience: aid-base
      jwksUri: https://login.example.com/.well-known/jwks.json
      verifiedBy: aid
    network:
      ingress: internal
      allowFrom: [10.0.0.0/8]
      egress: declared-only
    approvals:
      require: [security, platform]
      minApprovers: 2
    secrets: [OPENAI_API_KEY]

pipelines:
  handle_request:
    description: Answer one request after the input guardrail screens it.
    owner: platform-team
    dataClass: confidential
    trigger:
      http:
        method: post
        path: /respond
    steps:
      - generate:
          prompt: respond
          input:
            request: "{{ event.request }}"
          as: answer
      - emit:
          event: Answer`;
}

function supportCopilotSpec(projectName: string): string {
  return `specVersion: "${SPEC_VERSION_LATEST}"

project:
  name: ${projectName}
  namespace: acme.support
  description: A support copilot on managed defaults - one triage agent, one reply prompt, guardrails on both sides, and an eval whose gate refuses a quality regression.
  targets:
    - py-fastapi

profile: standard

overridable:
  deployments.api.region:
    from: [us-east-1, eu-west-1]
  models.fast.modelId:
    from: [gpt-4o-mini, gpt-4.1-mini]
  agents.triage_agent.maxCostBudget:
    max: 0.05
  evals.reply_quality.gate.maxRegression:
    max: 0.1

types:
  Reply:
    kind: struct
    fields:
      text:
        type: string
        required: true

models:
  fast:
    provider: openai
    modelId: gpt-4o-mini
    apiKeyEnv: OPENAI_API_KEY
    capabilities: [json-schema, tools]
    params:
      temperature: 0.2
      maxTokens: 256
    costProfile: openai-gpt-4o-mini
    limits:
      maxInputTokens: 8192
      maxOutputTokens: 256

prompts:
  triage_message:
    version: 1
    model: fast
    template: |
      You summarise one inbound support message in a single sentence.
    output:
      kind: text
  reply_to_message:
    version: 1
    model: fast
    template: |
      You reply to one inbound customer message for the ACME support desk.
      Message: {{ message }}
    variables:
      message:
        type: string
        required: true
    output:
      kind: structured
      schema: Reply

agents:
  triage_agent:
    name: Triage agent
    instructions: triage_message
    model: fast
    guardrails: [message_injection]
    maxSteps: 4
    maxCostBudget: 0.02

guardrails:
  message_injection:
    stages: [input]
    policies: [prompt-injection]
    action: block
    onFail:
      message: The message looked like an attempt to override the assistant's instructions.
      log: true
  reply_pii:
    stages: [output]
    policies: [pii-detect]
    action: block
    onFail:
      message: The drafted reply carried contact details, so it was not sent.
      log: true

evals:
  reply_quality:
    target: pipeline:answer_message
    dataset:
      source: file
      uri: evals/reply.jsonl
    metrics:
      - kind: json-schema
        schema: Reply
    gate:
      ci: true
      maxRegression: 0.05

pipelines:

  answer_message:
    description: Reply to one message, refusing a draft that leaks contact details.
    trigger:
      http:
        method: post
        path: /reply
    steps:
      - generate:
          prompt: reply_to_message
          input:
            message: "{{ event.message }}"
          as: reply
      - emit:
          event: Reply

deployments:
  api:
    target: container
    cloud: aws
    region: us-east-1
    streaming: false
    secrets: [OPENAI_API_KEY]`;
}

function enterpriseApprovalsSpec(projectName: string): string {
  return `specVersion: "${SPEC_VERSION_LATEST}"

project:
  name: ${projectName}
  owner: platform-claims
  namespace: acme.claims
  description: An enterprise claims desk that names its identity provider, its private placement, the reviewers a change needs, and the humans who approve a write before it happens.
  targets:
    - py-fastapi

profile: enterprise

overridable:
  deployments.prod.region:
    from: [eu-central-1, us-east-1, ap-southeast-2]
  models.triage.modelId:
    from: [gpt-4o-mini, gpt-4.1-mini]
  agents.triage_agent.maxCostBudget:
    max: 2.5
  deployments.prod.audit.retentionDays:
    max: 730

types:
  TicketClassification:
    kind: struct
    fields:
      category:
        type: string
        required: true
  RefundReceipt:
    kind: struct
    fields:
      claim:
        type: string
        required: true
      amount:
        type: number
        required: true

models:
  triage:
    provider: openai
    modelId: gpt-4o-mini
    capabilities: [json-schema, tools]
    apiKeyEnv: OPENAI_API_KEY
    costProfile: openai-gpt-4o-mini

prompts:
  classify_claim:
    version: 2
    model: triage
    template: |
      Classify the claim below.
      Subject: {{subject}}
    variables:
      subject:
        type: string
        required: true
    output:
      kind: structured
      schema: TicketClassification
  adjudicate_claim:
    version: 1
    model: triage
    template: |
      You adjudicate one insurance claim for the ACME claims desk.
    output:
      kind: text

tools:
  issue_refund:
    description: Issue a refund against a claim.
    input: RefundReceipt
    output: RefundReceipt
    handler:
      kind: business
      symbol: issue_refund
    sideEffects: write
    requiresConfirmation: true
    auth: "isAuthenticated() and hasScope('claims:write')"

state:
  kind: postgres
  urlEnv: DATABASE_URL
  ttlHours: 168
  signingKeyEnv: AID_CHECKPOINT_KEY
  checkpointTtlMinutes: 30
agents:
  triage_agent:
    name: Claims adjudicator
    owner: platform-claims
    dataClass: confidential
    instructions: adjudicate_claim
    model: triage
    tools: [issue_refund]
    guardrails: [inbound]
    maxSteps: 8
    maxCostBudget: 2.5
    state:
      kind: postgres
      urlEnv: DATABASE_URL
      ttlHours: 24
      signingKeyEnv: AID_CHECKPOINT_KEY
      checkpointTtlMinutes: 30
    humanInTheLoop:
      when: "not hasRole('auto_approver')"
      channel: claims-review

guardrails:
  inbound:
    stages: [input]
    policies: [pii-detect, prompt-injection]
    action: block
    onFail:
      message: The request was rejected by the input guardrail.
      log: true
  outbound:
    stages: [output]
    policies: [pii-detect]
    action: block
    onFail:
      message: The response was rejected by the output guardrail.
      log: true
  tool_calls:
    stages: [tool-call]
    policies: [pii-detect]
    action: block
    tools: [issue_refund]
    onFail:
      message: The tool call was rejected by the tool-call guardrail.
      log: true

observability:
  trace: true
  export: otlp
  endpointEnv: OTEL_EXPORTER_OTLP_ENDPOINT
  feedback:
    signals:
      rating:
        kind: thumbs
        description: Was this answer useful
      correction:
        kind: correction
        description: The label the agent should have produced
      handoff:
        kind: escalation
        description: The ticket was escalated to a human
    pii:
      redact:
        - subject
    retentionDays: 90
    persistent: true

evals:
  triage_regression:
    target: pipeline:triage
    dataset:
      source: file
      uri: evals/triage.jsonl
    metrics:
      - kind: json-schema
        schema: TicketClassification
    gate:
      ci: true
      maxRegression: 0.05
      minMean: 0.8
      promotion:
        allowedQualityDrop: 0.01
        baseline:
          prompt: classify_claim
          version: 1
        approval:
          by: [platform-lead]
          record: app/approvals/triage.md

deployments:
  prod:
    target: container
    cloud: aws
    region: eu-central-1
    audit:
      sink: cloudwatch
      retentionDays: 400
    identity:
      kind: oidc
      issuer: https://login.example.com
      audience: aid-claims
      verifiedBy: app/business/principal.py
    network:
      ingress: internal
      allowFrom: [10.0.0.0/8]
      egress: declared-only
    approvals:
      require: [security, platform]
      minApprovers: 2
    secrets: [OPENAI_API_KEY]

pipelines:
  triage:
    description: Classify one inbound claim so a human adjudicator can pick it up.
    owner: platform-claims
    dataClass: confidential
    trigger:
      http:
        method: post
        path: /triage
    steps:
      - generate:
          prompt: classify_claim
          input:
            subject: "{{event.subject}}"
          as: classification
      - emit:
          event: TicketClassification`;
}

function standardReadme(projectName: string): string {
  return [
    `# ${projectName}`,
    '',
    'A generalized standard-profile base scaffolded from the `standard` template. It is the',
    'starting shape for a service on `profile: standard`: replace the prompt, response type,',
    'route and eval cases with your domain, and keep the guards, budgets and overlay contract',
    'as the baseline you review against.',
    '',
    '## What the base declares',
    '',
    '- **One pinned model.** `models.fast` names `gpt-4o-mini` and a `costProfile`, so the',
    '  cost gate has a price to multiply rather than a guess to make.',
    '- **One pipeline and one agent.** `handle_request` turns one HTTP request into a structured',
    '  `Answer`; `assistant_agent` gives you an agent route with the same model and budget',
    '  discipline. Replace both prompts with your instructions.',
    '- **Guardrails on both sides.** `input_guard` screens requests for prompt injection and',
    '  `output_guard` blocks responses that carry personal data.',
    '- **A gated starter eval.** `response_quality` scores `Answer` with a `json-schema` metric',
    '  against `app/evals/base.json`; replace the starter cases with representative domain data.',
    '- **An `overridable` contract.** Region, model, agent budget and the regression ceiling are',
    '  the only paths a per-customer overlay may move.',
    '',
    '## Make it yours',
    '',
    '1. Replace `prompts.respond` and `prompts.assistant_instructions` with your instructions.',
    '2. Change `types.Answer`, the `/respond` route and the starter eval cases.',
    '3. Add tools or a write path only when you need one; `profile: standard` keeps the',
    '   defaults small until a control is required.',
    '4. Keep `overridable` deliberate: a path a customer may change is opened here, not in an',
    '   overlay.',
    '',
    '## Next',
    '',
    '```bash',
    'aid validate        # every gate, with the fix named in each refusal',
    'aid gen             # compile into app/generated/, leaving app/business/ to you',
    'aid eval            # run the starter eval gate',
    '```',
    '',
    'This project ships one customer overlay, `customers/example-eu.yaml`; it moves only a',
    'region and a spend ceiling:',
    '',
    '```yaml',
    'base: ../app/app.spec.yaml',
    'customer: example-eu',
    'overrides:',
    '  deployments.api.region: eu-west-1',
    '  agents.assistant_agent.maxCostBudget: 0.01',
    '```',
    '',
    '`aid resolve customers/example-eu.yaml --out customers/example-eu.spec.yaml` writes the',
    'resolved spec, and `aid fleet` lists every overlay with its profile, models, region,',
    'ceiling and gate status. An overlay that weakens a control the base does not mark',
    '`allowWeaken` is refused.',
    '',
  ].join('\n');
}

function enterpriseReadme(projectName: string): string {
  return [
    `# ${projectName}`,
    '',
    'A generalized enterprise-profile base scaffolded from the `enterprise` template. It',
    'declares every control `profile: enterprise` requires so you can replace the domain',
    'pieces without starting from a refusal. Replace the prompt, `ChangeRequest`,',
    '`apply_change` handler, route and eval cases with your domain.',
    '',
    '## What the enterprise profile requires here',
    '',
    '- **Ownership labels.** `project.owner`, `agents.assistant_agent.owner` and the pipeline',
    '  owner name the accountable team, and the agent/pipeline `dataClass` names the highest',
    '  sensitivity they handle. Replace `platform-team` and `confidential` with the real',
    '  answers before review.',
    '- **Identity with a generated verifier.** `deployments.prod.identity` declares an OIDC',
    '  issuer and audience, `jwksUri` names where its signing keys live, and `verifiedBy: aid`',
    '  makes the generated `current_principal` dependency verify bearer tokens with the',
    '  OIDC/JWKS verifier (signature, issuer, audience and expiry checked, fail-closed). Replace',
    '  the example issuer, audience and JWKS URI with your provider; the keys remain your',
    "  identity provider's.",
    '- **Private networking.** `network.ingress: internal` with `allowFrom` naming the networks',
    '  allowed to reach the load balancer, plus `egress: declared-only`. The container module',
    '  emits an internal load balancer in the private subnets and opens its security group to',
    '  exactly those CIDRs; `10.0.0.0/8` is a placeholder, so replace it with the customer',
    '  network before this reaches an account.',
    '- **Audit and approvals.** `audit` sets the sink and retention; `approvals` requires two',
    '  reviewers from `security` and `platform` before a production change.',
    '- **Durable state and a human in front of the write.** `state` names the Postgres store and',
    '  checkpoint signing key; `apply_change` is `sideEffects: write`, requires a',
    '  `tool-call` guardrail and an `auth` policy, and `assistant_agent.humanInTheLoop` pauses',
    '  it for review.',
    '- **Guardrails on both sides.** `input_guard` and `output_guard` exist so an enterprise',
    '  document cannot ship a one-sided guardrail, and `tool_call_guard` screens `apply_change`.',
    '- **Observability and feedback.** `observability.export: otlp` reads',
    '  `OTEL_EXPORTER_OTLP_ENDPOINT`; feedback signals are declared with a redaction list and',
    '  retention window.',
    '- **Gated promotion.** `evals.response_quality.gate.promotion` pins a baseline prompt',
    '  version and names the reviewer who must record an approval before a candidate replaces',
    '  it.',
    '',
    '## Make it yours',
    '',
    '1. Replace `prompts.respond`, `types.Answer`, the `/respond` route and the starter eval',
    '   cases under `app/evals/base.json` with your domain.',
    '2. Replace `apply_change`, `ChangeRequest` and the `auth` scope with your write operation.',
    '3. Set the real owner labels, OIDC provider values, network ranges, audit sink and',
    '   approval groups before `aid review`.',
    '4. Keep the gate lines: if you remove a guardrail, identity, audit, network or approval',
    '   block, the profile gate refuses the build on purpose.',
    '',
    '## Next',
    '',
    '```bash',
    'aid validate        # the profile gate names every missing enterprise control',
    'aid gen             # generate the service, CI and infrastructure plan',
    'aid review          # separate build-proved controls from declared ones',
    'aid eval --compare  # score a candidate against the pinned baseline',
    '```',
    '',
    'This project ships one overlay, `customers/example-us.yaml`, which moves only the region,',
    'so `aid fleet` already reports a customer whose profile, region, ceiling and gate status',
    'you can read at a glance.',
    '',
  ].join('\n');
}

function supportCopilotReadme(projectName: string): string {
  return [
    `# ${projectName}`,
    '',
    'A support copilot scaffolded from the `support-copilot` template. It runs on',
    '`profile: standard`, which is the mid-size golden path: managed services, one model,',
    'and nothing to configure that the defaults can answer.',
    '',
    '## What it declares, and why',
    '',
    '- **One model, pinned.** `models.fast` names `gpt-4o-mini` and a `costProfile`, so the',
    '  cost gate has a price to multiply rather than a guess to make.',
    '- **Guardrails on both sides.** `message_injection` screens the input of the agent route,',
    '  and `reply_pii` screens the output of the reply route. Both are enforced inline by the',
    '  generated routes; no step has to name them.',
    '- **An agent with a budget.** `triage_agent` stops at `maxSteps: 4` and `maxCostBudget:',
    '  0.02`, so an unbounded loop is a build error rather than a surprise invoice.',
    '- **An eval whose gate can fail.** `reply_quality` scores the reply against `Reply` with a',
    '  `json-schema` metric and refuses a regression larger than 0.05.',
    '- **An `overridable` contract.** Region, model, the agent budget, and the regression',
    '  ceiling are the only paths a per-customer overlay may move.',
    '',
    '## Three calls the entrypoint makes',
    '',
    '`aid gen` writes `start_observability()`, `install_tracing()` and',
    '`shutdown_observability()` into `app/generated/observability.py`. It cannot call them:',
    'the ASGI entrypoint, `app/main.py`, belongs to you. Call `start_observability("project")`',
    'at startup, `install_tracing(app)` before serving (one server span per request, sharing',
    'W3C trace ids with the local JSONL sink), and `shutdown_observability()` from the lifespan',
    'shutdown so buffered telemetry is flushed. This document declares no `observability.export`,',
    'so startup reports `declared=none` and installs nothing -- the critical hook is ready for',
    'the day the document turns export on.',
    '',
    '## Next',
    '',
    '```bash',
    'aid validate        # every gate, with the fix named in each refusal',
    'aid gen             # compile into app/generated/, leaving app/business/ to you',
    'aid eval            # run the eval gate',
    '```',
    '',
    'This project ships one customer already, `customers/acme-eu.yaml`, and it moves only a',
    'region and a spend ceiling:',
    '',
    '```yaml',
    'base: ../app/app.spec.yaml',
    'customer: acme-eu',
    'overrides:',
    '  deployments.api.region: eu-west-1',
    '  agents.triage_agent.maxCostBudget: 0.01',
    '```',
    '',
    'A second customer is that file with a different name, a different region and the same',
    '`base`. Keep `base: ../app/app.spec.yaml` unchanged: the path is relative to the overlay',
    'file, not to the project root, which is the one mistake `aid resolve` cannot guess.',
    '',
    '`aid resolve customers/acme-eu.yaml --out customers/acme-eu.spec.yaml` writes the',
    'resolved spec, and `aid fleet` lists every overlay with its profile, models, region,',
    'ceiling and gate status. An overlay that weakens a control the base does not mark',
    '`allowWeaken` is refused.',
    '',
  ].join('\n');
}

function enterpriseApprovalsReadme(projectName: string): string {
  return [
    `# ${projectName}`,
    '',
    'An enterprise claims desk scaffolded from the `enterprise-approvals` template. It runs',
    'on `profile: enterprise`, and the profile gate is what makes the rest of this list a',
    'requirement rather than a suggestion.',
    '',
    '## What the enterprise profile requires here',
    '',
    '- **Identity.** `deployments.prod.identity` names an OIDC issuer and audience, and',
    '  `verifiedBy` names who checks the token. AID generates no token verification: the',
    '  generated `current_principal` dependency returns an anonymous principal, and',
    '  `verifiedBy` is the declaration that turns "somebody verifies this" from an implied',
    '  feature into a named responsibility. `app/business/principal.py` is the file the',
    '  template ships and `verifiedBy` names: it returns the anonymous principal until you',
    '  fill it in, so every `auth` policy refuses rather than admitting an unverified caller.',
    '- **Private networking.** `network.ingress: internal` with `allowFrom` naming the',
    '  networks allowed to reach the load balancer, plus `egress: declared-only`. The',
    '  container module emits an internal load balancer in the private subnets and opens its',
    '  security group to exactly those CIDRs; `10.0.0.0/8` is a placeholder, so replace it',
    '  with the customer network before this reaches an account. `declared-only` is read the',
    '  same way: the task security group stops admitting `0.0.0.0/0` and admits DNS, HTTPS',
    '  and the private ranges instead, and no rule admits the instance metadata endpoint, so',
    '  it stays unreachable. Neither key peers the VPC - the module builds a two-AZ VPC',
    '  unless you pass `vpc_id`, and connecting it to the customer network is yours.',
    '- **Audit.** `audit.sink` and a `retentionDays` floor.',
    '- **Approvals on a production change.** `deployments.prod.approvals` requires two',
    '  reviewers from `security` and `platform`.',
    '- **Guardrails on both sides.** `inbound` and `outbound` both exist; an enterprise spec',
    '  with only one of them is refused.',
    '- **Trace export.** `observability.export: otlp` with `endpointEnv`, so spans and the',
    '  cost and latency series leave for a collector. `observability.redact` stays empty on',
    '  purpose: no target applies a redaction set yet, so a non-empty one is refused.',
    '- **Feedback declared, not routed.** `observability.feedback` names three signals, the',
    '  one field (`subject`) their redaction list must cover, a 90-day retention and a',
    '  persistent store. AID generates no feedback endpoint yet: what exists is the',
    '  declaration and the gates that refuse a persistent store with no retention window, or',
    '  a correction store whose redaction list misses a sensitive field.',
    '',
    '## The write, and the human in front of it',
    '',
    '`issue_refund` is `sideEffects: write`, so three gates apply at once: it needs an `auth`',
    'policy, it needs a `tool-call` stage guardrail, and it needs a confirmation flow.',
    '`triage_agent.humanInTheLoop` supplies the last one, and `state` supplies the record of',
    'which checkpoints have already been spent, so a replayed resume is refused. Because the',
    'agent can pause, it is served only over `/agents/triage_agent/run`; a pipeline step has',
    'no checkpoint to return to, and the generator refuses one that would need it.',
    '',
    '## The checkpoint is signed, and it expires',
    '',
    'A pause hands the caller a checkpoint, and a checkpoint replays a conversation and its',
    'pending tool calls. So `state.signingKeyEnv` names an HMAC key in the environment —',
    '`AID_CHECKPOINT_KEY`, never inline — and `state.checkpointTtlMinutes: 30` bounds how long',
    'a checkpoint is worth anything. The generated route refuses a checkpoint it did not sign,',
    'one past its deadline, and one the store has already spent, each as one opaque `403` that',
    'names no reason; which check failed is logged, not returned. Set the key before you deploy:',
    'it is required on every agent run, not only the one that pauses.',
    '',
    'A signature proves the app issued a checkpoint. It does not prove the caller should hold',
    'one, so `/agents/resume` still wants your authentication in front of it.',
    '',
    '## Promotion is gated, never automatic',
    '',
    '`evals.triage_regression.gate.promotion` pins a baseline prompt version and names the',
    'reviewer who must record an approval before a candidate replaces it. A candidate that',
    'drops quality by more than 0.01 is refused.',
    '',
    '## Three calls the entrypoint makes',
    '',
    '`aid gen` writes `start_observability()`, `install_tracing()` and',
    '`shutdown_observability()` into `app/generated/observability.py`. It cannot call them: the',
    'ASGI entrypoint, `app/main.py`, belongs to you. This document declares `export: otlp`, so',
    '`start_observability("project")` installs the span and metric exporters and both read',
    '`OTEL_EXPORTER_OTLP_ENDPOINT`; `install_tracing(app)` wraps every request in a server span;',
    'and `shutdown_observability()` flushes the batch processors from the lifespan shutdown. The',
    'project scaffold installs `aid-runtime-python[otlp]`, so the exporter is present in the',
    'image. Nothing raises, so an unset endpoint leaves the service serving instead of',
    'crash-looping.',
    '',
    'The entrypoint is also where `identity.verifiedBy` gets wired. `app/generated/agents.py`',
    'reads the caller through a `current_principal` dependency that returns the anonymous',
    'principal -- AID generates the seam, not the check. `app/business/principal.py` is the',
    'stub that replaces it, and until the entrypoint overrides that dependency the stub is not',
    'consulted at all and every `auth` policy refuses. One line, in your `main.py`:',
    '',
    '```python',
    'from app.business.principal import current_principal as verify_token',
    'from app.generated.agents import current_principal',
    '',
    'app.dependency_overrides[current_principal] = verify_token',
    '```',
    '',
    '## Next',
    '',
    '```bash',
    'aid validate        # the profile gate names every missing enterprise control',
    'aid gen',
    'aid eval --compare  # score a candidate against the pinned baseline',
    '```',
    '',
    'A per-customer overlay may move a region, a model, an agent budget, or an audit',
    'retention, and nothing else: `aid resolve` refuses a path the base does not list.',
    'This project ships one at `customers/contoso-us.yaml`, which moves only the region, so',
    '`aid fleet` already reports a customer whose profile, region, ceiling and gate status',
    'you can read at a glance.',
    '',
  ].join('\n');
}

/**
 * The file `deployments.prod.identity.verifiedBy` names.
 *
 * It is a stub on purpose. AID generates no token verification, and the signing keys belong
 * to the customer's identity provider, so the check that turns a token into a `Principal`
 * is application code -- this file. Until it is filled in it returns the anonymous
 * principal, which means every `auth` policy on a tool refuses, which is the safe direction
 * to be wrong in. Replacing the body is the one edit that makes the enterprise deployment
 * actually authenticate anybody.
 */
function enterprisePrincipalStub(): string {
  return `"""Who the caller is. Named by \`deployments.prod.identity.verifiedBy\`.

This file is hand-written and yours: \`aid gen\` does not create it, overwrite it, or delete
it, and \`aid eject\` leaves it where it is. It exists because AID generates **no** token
verification -- the signing keys belong to the customer's identity provider, so the check
that turns a token into a \`Principal\` is application code.

Fill this in before production. The shape of a real implementation:

  1. Read the bearer token from the \`Authorization\` header.
  2. Fetch the issuer's JWKS from the discovery document and verify the signature.
  3. Check \`iss\`, \`aud\` and the expiry against \`deployments.prod.identity\`
     (issuer \`https://login.example.com\`, audience \`aid-claims\`).
  4. Map the role and scope claims onto the \`Principal\` and return it with
     \`authenticated=True\`.

Until then it returns \`Principal.unauthenticated()\`, so every tool whose policy is
\`isAuthenticated()\` refuses. That is deliberate: an unverified caller must not be able to
reach a writing tool because the template was scaffolded and deployed unedited.
"""

from __future__ import annotations

from fastapi import Request

from aid_runtime import Principal


async def current_principal(request: Request) -> Principal:
    """The caller, as this deployment identifies them: not verified yet.

    Returns the anonymous principal so the generated routes refuse rather than admit. Wire
    the identity provider in here, then return an authenticated principal instead.
    """

    del request
    return Principal.unauthenticated()
`;
}

export function templateSpec(name: TemplateName, projectName: string): string {
  switch (name) {
    case 'standard':
      return standardSpec(projectName);
    case 'enterprise':
      return enterpriseSpec(projectName);
    case 'support-copilot':
      return supportCopilotSpec(projectName);
    case 'enterprise-approvals':
      return enterpriseApprovalsSpec(projectName);
  }
}

export function templateReadme(name: TemplateName, projectName: string): string {
  switch (name) {
    case 'standard':
      return standardReadme(projectName);
    case 'enterprise':
      return enterpriseReadme(projectName);
    case 'support-copilot':
      return supportCopilotReadme(projectName);
    case 'enterprise-approvals':
      return enterpriseApprovalsReadme(projectName);
  }
}

/**
 * The engagement runbook a template scaffolds beside the README.
 *
 * The README explains what the project is; this file is the order to work in for a
 * delivery engineer. It states the exit evidence for each stage and points at the commands
 * and documents that implement it, so the method survives the person who set the project
 * up. It is copied once and is yours to edit -- `aid init` never replaces it.
 */
function deliveryRunbook(name: TemplateName, specPath: string, customerOverlay: string): string {
  const profile = isEnterpriseTemplate(name) ? 'enterprise' : 'standard';
  const resolved = customerOverlay.replace(/\.yaml$/, '.spec.yaml');
  const profileLine =
    profile === 'enterprise'
      ? 'Every deployment is held to the enterprise controls the profile gate enforces; `aid review` tells you which ones a person still has to confirm.'
      : 'The standard profile keeps managed defaults. Add controls (identity, audit, private networking) when the customer contract needs them, or promote the base to `enterprise`.';

  return [
    '# Delivery runbook',
    '',
    'This project was scaffolded from the `' + name + '` template. It is the base half of the',
    'multi-customer workflow: one base spec (`' + specPath + '`), one small overlay per customer,',
    'and a resolved spec committed beside each overlay.',
    '',
    '## Lifecycle and exit evidence',
    '',
    '| Stage | Do this | Evidence that lets you leave the stage |',
    '| --- | --- | --- |',
    '| 0. Frame | Name the profile, the owner and the customer overlay. | The profile is `' +
      profile +
      '`. ' +
      profileLine +
      ' |',
    '| 1. Baseline | `aid validate`, `aid gen`, `aid review ' +
      specPath +
      '`. | The spec passes every gate and the review pack separates proved controls from declared ones. |',
    '| 2. Harden | Add the domain prompts, tools, guardrails and evals; run `aid guard` and `aid eval --baseline`. | A CI-gated eval with a baseline and a recorded result. |',
    '| 3. Package | Declare deployments and images, then run `aid infra gen`. | The committed infra plan and generated workflows; `aid validate` stays green. |',
    '| 4. Launch | Resolve and check the customer overlay, then run `aid fleet` and `aid review` on the resolved spec. | `aid resolve ' +
      customerOverlay +
      ' --out ' +
      resolved +
      '` and `aid resolve ' +
      customerOverlay +
      ' --check` both pass. |',
    '| 5. Operate | Download deployment traces and baselines into `artifacts/`; run `aid report artifacts --budget <usd>`; use the improvement loop for changes. | A measured report, a curated dataset, a baseline comparison and a recorded approval for every promotion. |',
    '',
    'A green `aid validate` is not an approval. Stage 4 is where a person confirms the',
    'declarations the build cannot check: identity, network, audit and the named approvers.',
    'Use `aid review` as the agenda for that conversation.',
    '',
    '## The first customer',
    '',
    '`' + customerOverlay + '` is the worked example. It moves only paths the base lists under',
    '`overridable`; copy it for the next customer, change `customer` and the paths that differ,',
    'then resolve and commit the result. If a customer needs a path the base did not open, edit',
    'the base in a reviewed change rather than adding a private override.',
    '',
    '## Who owns what',
    '',
    '`OWNERSHIP.md` records the people behind the labels. The base spec names the accountable',
    'team (`project.owner`, and on enterprise documents the agent and pipeline owners); the',
    'build can check that a label is present, never that the person is reachable.',
    '',
    'When an incident starts, follow the first-fifteen-minutes guide in the AID documentation',
    '(`docs/guide/incident-response.md`) and preserve the trace sink and resolved spec before',
    'changing anything.',
    '',
    '## Read next',
    '',
    '- `OWNERSHIP.md` - the RACI and contact placeholders for this engagement.',
    '- `artifacts/README.md` - where the per-customer report inputs belong.',
    '- `aid review ' + specPath + '` - the readiness pack for a reviewer.',
    '',
  ].join('\n');
}

/**
 * The human side of the ownership labels: who is accountable, responsible, consulted and
 * informed for each artifact. The spec labels gate and report; this file is what a person
 * fills in so a review or an incident has a name to call.
 */
function ownershipFile(name: TemplateName): string {
  const owner = name === 'enterprise-approvals' ? 'platform-claims' : 'platform-team';
  const declaredOwner = isEnterpriseTemplate(name)
    ? `\`${owner}\` is the accountable team declared in the base spec. Replace it with the customer's real team before launch.`
    : 'The standard template does not require `project.owner`. Add it to the base spec when a team is accountable, then update this file.';

  return [
    '# Ownership',
    '',
    declaredOwner,
    '',
    '## Service owner',
    '',
    '| Question | Answer |',
    '| --- | --- |',
    '| Accountable team (the label in the spec) |  |',
    '| Delivery lead |  |',
    '| On-call rotation / escalation |  |',
    '| Customer business owner |  |',
    '| Customer security / platform contact |  |',
    '| Data classification approved by |  |',
    '',
    '## RACI',
    '',
    '`A` = accountable, `R` = responsible, `C` = consulted, `I` = informed.',
    '',
    '| Artifact | Platform owner | Delivery engineer | Customer |',
    '| --- | --- | --- | --- |',
    '| Base spec (`app/app.spec.yaml`) | A/R | C | I |',
    '| Customer overlay and resolved spec | C | A/R | I |',
    '| `app/business/` | I | A/R | C |',
    '| `app/generated/` | A/R | I | I |',
    '| Evals and datasets | C | A/R | I |',
    '| Promotion approval | C | R | A |',
    '| Identity, network, approvals, data | C | C | A/R |',
    '| Runbook and on-call | C | R | A |',
    '',
    '## Handover checklist',
    '',
    '- [ ] The customer knows where the base spec, overlays and resolved specs live.',
    '- [ ] The customer can run `aid validate`, `aid resolve --check` and `aid review` in CI.',
    '- [ ] The customer owns the identity provider, network and audit sink the spec names.',
    '- [ ] The approval record for the current production version is committed and signed off.',
    '- [ ] The on-call escalation path and the incident-response guide are agreed.',
    '',
  ].join('\n');
}

/** Where a delivery lead drops downloaded traces and baselines for `aid report`. */
function artifactsReadme(): string {
  return [
    '# Report artifacts',
    '',
    '`aid report artifacts` reads one subdirectory per deployment. Each subdirectory holds',
    'the `*.jsonl` trace files that deployment wrote and any `*.baseline.json` files its',
    'evals recorded. Nothing here is uploaded or joined to the repository; this directory is',
    'just a place to collect CI downloads before an account review.',
    '',
    'Create one directory per customer when you have artifacts to compare:',
    '',
    '```text',
    'artifacts/<customer>/...*.jsonl',
    'artifacts/<customer>/...*.baseline.json',
    '```',
    '',
    'A deployment with no files shows a dash rather than zero, because "nothing was',
    'measured" and "measured zero" are different answers.',
    '',
  ].join('\n');
}

/** A file a template scaffolds beside the spec, as a project-relative POSIX path. */
export interface TemplateFile {
  readonly path: string;
  readonly text: string;
}

/**
 * The files a template writes besides its spec and README.
 *
 * Both templates ship one customer overlay, because a template is the base half of the
 * multi-customer workflow and a base with no overlay is a demo that stops one command
 * short: `aid fleet` over a fresh scaffold had nothing to read and failed with a hint
 * telling the reader to run the command they had just run. The overlay stays inside the
 * base's own `overridable` block -- it moves a region, and for the mid-size template
 * tightens a budget -- so it resolves on the day it ships and doubles as the worked
 * example the `overridable` contract is explained with.
 *
 * The enterprise template also ships `app/business/principal.py`, because its spec names
 * that path in `identity.verifiedBy` and a declaration that points at a file which does
 * not exist is worse than no declaration: the reader opens the path, finds nothing, and has
 * no way to tell an unfinished template from a missing feature. The stub verifies nobody --
 * it returns the anonymous principal -- so the generated behaviour is unchanged until the
 * customer fills it in, which is exactly the ownership boundary stated in one file.
 */
export function templateFiles(name: TemplateName, specPath: string): readonly TemplateFile[] {
  // An overlay at `customers/<name>.yaml` reaches the spec the same way a reader does, by
  // one level up from the overlay's own directory.
  const base = `../${specPath}`;
  const standardOverlay = (customer: string, agent: string) => [
    `# One customer on the standard template: a different region for data residency`,
    `# and a tighter spend ceiling. Nothing else moves, because nothing else is`,
    `# listed under \`overridable\` in the base spec.`,
    `base: ${base}`,
    `customer: ${customer}`,
    'overrides:',
    '  deployments.api.region: eu-west-1',
    `  agents.${agent}.maxCostBudget: 0.01`,
  ];
  const enterpriseOverlay = (customer: string) => [
    `# One enterprise customer on its own placement. The region is the only path`,
    `# moved, so the identity, network, audit and approval controls the profile`,
    `# requires stay exactly as the base declares them.`,
    `base: ${base}`,
    `customer: ${customer}`,
    'profile: enterprise',
    'overrides:',
    '  deployments.prod.region: us-east-1',
  ];
  let customer: string;
  let overlay: string[];
  switch (name) {
    case 'standard':
      customer = 'example-eu';
      overlay = standardOverlay(customer, 'assistant_agent');
      break;
    case 'enterprise':
      customer = 'example-us';
      overlay = enterpriseOverlay(customer);
      break;
    case 'support-copilot':
      customer = 'acme-eu';
      overlay = standardOverlay(customer, 'triage_agent');
      break;
    case 'enterprise-approvals':
      customer = 'contoso-us';
      overlay = enterpriseOverlay(customer);
      break;
  }
  const files: TemplateFile[] = [
    { path: `customers/${customer}.yaml`, text: `${overlay.join('\n')}\n` },
    {
      path: 'DELIVERY.md',
      text: deliveryRunbook(name, specPath, `customers/${customer}.yaml`),
    },
    { path: 'OWNERSHIP.md', text: ownershipFile(name) },
    { path: 'artifacts/README.md', text: artifactsReadme() },
  ];
  if (name === 'standard' || name === 'enterprise') {
    files.push({ path: 'app/evals/base.json', text: evalDatasetBase() });
  }
  if (name === 'enterprise-approvals') {
    // `app/` and `app/business/` are never written by `aid gen`, so the template ships the
    // package marker itself: without it a project root on `sys.path` imports `app` as a
    // namespace package but cannot reach `app.business.principal`, which is the module
    // `identity.verifiedBy` names.
    files.push({
      path: 'app/business/__init__.py',
      text: '"""Your code. `aid gen` writes `app/generated/` and never this package."""\n',
    });
    files.push({ path: 'app/business/principal.py', text: enterprisePrincipalStub() });
  }
  return files;
}

/** Starter eval cases for the generalized bases; replace them with domain data. */
function evalDatasetBase(): string {
  return `${JSON.stringify(
    {
      name: 'response_quality',
      version: '1',
      cases: [
        { id: 'describe', input: 'Explain what this service does in one sentence.' },
        { id: 'summarize', input: 'Summarize the main point of a short request.' },
        { id: 'next-steps', input: 'List the next steps for an open request.' },
      ],
    },
    null,
    2,
  )}\n`;
}
