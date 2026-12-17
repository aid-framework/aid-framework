---
layout: home

hero:
  name: AID Framework
  text: One YAML spec. Governed AI agents, at any scale.
  tagline: The open framework for building, governing and operating AI agents. One declarative spec compiles to FastAPI or Next.js code you own, with build-time gates, composable packs, safe overlays and fleet-wide visibility built in. Refuse unsafe or impossible designs before any code exists — from a single service to a whole fleet.
  actions:
    - theme: brand
      text: Start in 60 seconds
      link: /guide/getting-started
    - theme: alt
      text: Delivery playbook
      link: /guide/delivery
    - theme: alt
      text: See what ships
      link: /features
    - theme: alt
      text: GitHub
      link: https://github.com/aid-framework/aid-framework

features:
  - title: Impossible specs are refused, not debugged
    details: You find out at build time, not in production. Streaming on a target that cannot stream, a route with no guardrail, a cloud and target with no module — each is a named diagnostic with the fix.
  - title: One reviewed base, bounded overlays
    details: Deployments differ only along paths the base explicitly opens, within declared bounds. Weakening a control is refused unless the base marks it, and removing a CI-gating eval is refused outright. Resolved specs are committed beside each overlay and checked for drift.
  - title: Composable packs for shared capabilities
    details: Versioned packs bundle prompts, guardrails, eval starters and fixtures composed at the spec layer, with a content-hash lockfile. Reuse them across projects and see which ones are stale — or would inherit a stricter gate — before upgrading.
  - title: Enterprise controls, with an evidence-ready review pack
    details: Enterprise profile gates identity, residency, audit, private network, approvals and durable state; many are generated, including OIDC verification and run state. aid review separates what the build proved from what the platform must confirm, and --evidence records machine-verified and operator-attested checks.
  - title: Evals gate like tests
    details: A quality or spend regression fails the build, not a dashboard. Traces become curated datasets, and aid eval --compare refuses a candidate outside the declared allowance or missing its approval record.
  - title: Infrastructure from the same spec
    details: Dockerfile, OpenTofu for AWS or GCP, or a Helm chart for Kubernetes, byte-asserted and validated in CI — plus the generated CI job that re-runs the gates and evals.
  - title: Know what a run costs before you ship it
    details: Every model alias pins one id and a cost profile, budgets are enforced per invocation, and aid report compares cost, latency, errors and eval baselines across every deployment.
  - title: You keep the app
    details: Output is ordinary FastAPI or Next.js code. The generator owns app/generated/, never touches app/business/ after seeding it, and a manifest of hashes makes drift visible. No server to adopt, no request proxy, no lock-in.
---

## What goes in, what comes out

You write the part that is actually yours: one spec, the prompt text and the tool bodies.
Everything between the spec and a deployable service is generated, gated and reproducible.

```yaml
specVersion: "0.42"

project:
  name: support-copilot
  targets: [py-fastapi]

types:
  Reply: { kind: struct, fields: { text: { type: string, required: true } } }

models:
  fast:
    provider: openai
    modelId: gpt-4o-mini
    apiKeyEnv: OPENAI_API_KEY
    capabilities: [json-schema]

prompts:
  greet:
    version: 1
    model: fast
    template: "Reply in one sentence to: {{ message }}"
    variables: { message: { type: string, required: true } }
    output: { kind: structured, schema: Reply }

guardrails:
  message_injection:
    stages: [input]
    policies: [prompt-injection]
    action: block
    onFail: { message: That looked like an attempt to override the instructions., log: true }

pipelines:
  hello:
    trigger:
      http: { method: post, path: /hello }
    steps:
      - generate: { prompt: greet, input: { message: "{{ event.message }}" }, as: reply }
      - emit: { event: Reply }

evals:
  reply_quality:
    target: pipeline:hello
    dataset: { source: file, uri: evals/hello.jsonl }
    metrics: [{ kind: json-schema, schema: Reply }]
    gate: { ci: true }
```

That spec passes `aid validate` as written, and the guardrail and the CI eval are not
ceremony: delete either one and the security gate (caller text into a prompt, unguarded) or
the eval-coverage gate (a route reaching users with nothing checking it) refuses the spec
instead of generating the route.

`aid gen` turns it into a typed request and response contract, the route, a prompt registry
entry, a gateway with the model pinned and priced, the guardrail engine, the pipeline module
and the eval harness — then refuses to overwrite a generated file you edited by hand.

## One spec, many customers

The base names what a customer is allowed to decide, and the range they may decide it
within. An overlay may move nothing else.

```yaml
# app/app.spec.yaml — the example above, continued
agents:
  triage_agent:
    instructions: greet
    model: fast
    maxSteps: 4
    maxCostBudget: 2.5

deployments:
  api:
    target: container
    cloud: aws
    region: eu-central-1
    secrets: [OPENAI_API_KEY]

overridable:
  deployments.api.region:
    from: [eu-central-1, us-east-1, ap-southeast-2]
  models.fast.modelId:
    from: [gpt-4o-mini, gpt-4.1-mini]
  agents.triage_agent.maxCostBudget:
    max: 2.5
```

```yaml
# customers/acme-eu.yaml — one customer's differences, and nothing else
base: ../app/app.spec.yaml
customer: acme-eu
overrides:
  deployments.api.region: ap-southeast-2
  models.fast.modelId: gpt-4.1-mini
  agents.triage_agent.maxCostBudget: 1.5
```

```console
$ aid resolve customers/acme-eu.yaml --out customers/acme-eu.spec.yaml
wrote customers/acme-eu.spec.yaml (3 overrides applied)
$ aid resolve customers/acme-bad.yaml --check
error: the overlay gate rejected "acme-bad": "mars-north-1" is not one of "eu-central-1",
"us-east-1", "ap-southeast-2" at "deployments.api.region" [overlay/value-out-of-bounds]
  at deployments.api.region
  hint: use one of "eu-central-1", "us-east-1", "ap-southeast-2", or widen 'from' in the base
$ aid fleet
1 customer under .

  customer  profile   models        region          ceiling  status
  acme-eu   standard  gpt-4.1-mini  ap-southeast-2  $1.50    ok
```

The resolved spec is committed, so a customer's differences are a diff against a reviewed
base rather than a fork of it.

## Built for teams building AI agents at scale

- **Teams building their first agent.** `profile: standard`, managed services, default
  budgets, and the [`support-copilot` golden path](reference/cli.md#init) that passes every
  gate as it lands.
- **Platform teams operating many agents.** Bounded overlays per deployment, a
  [portfolio manifest](guide/portfolio.md) for every project, [composable packs](guide/packs.md)
  for shared prompts, guardrails and evals, and fleet reporting across gate status, stale
  specs, cost and evals.
- **Enterprise platforms.** `profile: enterprise` turns the controls into requirements:
  identity (with a generated OIDC/JWKS verifier when `verifiedBy: aid`), a private network,
  an audit sink, a pinned region, a checkpoint signing key, change approvals and durable
  state, and [one overlay per deployment](walkthroughs/overlays-and-fleet.md) so one reviewed
  base stays the only source of truth. The [support tiers guide](guide/support-tiers.md)
  states the enterprise reference stack, what stays yours, and Azure via AKS and Helm.

## From one service to a whole fleet

| Stage | Command | What it gives you |
| --- | --- | --- |
| Start from a proven shape | `aid init desk --template enterprise-approvals` | A gated base spec plus a project kit and a first deployment overlay |
| Reuse shared capabilities | `aid pack resolve app/app.spec.yaml --packs pii-guardrails@1.0.0 --out app/app.composed.yaml` | Versioned prompts, guardrails, eval starters and fixtures merged at the spec layer with a lockfile |
| Tailor each deployment | `aid resolve customers/acme.yaml --out customers/acme.spec.yaml` | A committed, reviewable deployment spec that only opened paths can change |
| See the whole fleet | `aid fleet --portfolio aid.portfolio.yaml` | One row per project and deployment, with gate status, stale resolved specs, pack staleness and measured cost and evals |
| Prove enterprise controls | `aid review customers/acme.spec.yaml --evidence app/evidence.yaml` | Build-proved claims separated from machine-verified and operator-attested evidence |
| Improve without surprises | `aid report artifacts`, `aid eval --compare accepted.json --candidate candidate.json` | Fleet cost, latency, errors and eval baselines; promotion only through a passing gate and a recorded approval |

Read the [delivery playbook](guide/delivery.md) for the order of operations, the
[portfolio guide](guide/portfolio.md) for many projects, the [packs guide](guide/packs.md)
for shared capabilities, and the [practice KPIs](guide/practice-kpis.md) for what to
measure across a fleet.

## What the compiler writes for you

AID is not a prompt wrapper. Each family below is declared in the spec, then generated,
priced and gated. The count is generated from the release registry rather than typed here,
so a row cannot claim more than shipped; the [features page](features.md) lists every entry
behind these counts.

<!-- capability-band:start -->

| Capability | Declared by | What it covers | Shipped |
| --- | --- | --- | --- |
| **[Model routing and cost](./reference/spec.md#model)** | `models[]` | Every call is pinned and priced, so a budget is a number the build can enforce rather than a hope. | 5 |
| **[Retrieval and memory](./reference/spec.md#retriever)** | `retrievers[], stores[]` | Answers cite the file and offset they came from, whether the source is a managed knowledge base, an object prefix or a local store. | 8 |
| **[Guardrails and decisions](./reference/spec.md#guardrail)** | `guardrails[], decisions[]` | An unprotected route is refused before it exists, and a judgement can be a checked decision instead of prose. | 6 |
| **[Quality gates](./reference/spec.md#eval)** | `evals[]` | A quality regression fails the build, and every route that reaches users has an eval claiming it. | 10 |
| **[Agents and tools](./reference/spec.md#agent)** | `agents[], tools[]` | The plumbing is generated and the tool bodies stay yours; a loop that could run unbounded or unpriced is refused. | 5 |
| **[Deployment and infrastructure](./reference/targets.md#capability-matrix)** | `deployments[], aid infra` | The Dockerfile, OpenTofu or CDK and CI your cloud needs, plus the profile, region, audit sink and approvals an enterprise review asks for. | 13 |
| **[Observability and cost](./reference/cli.md#trace)** | `traces[], observability, aid cost, aid report` | Traces and costs leave only for the collector your policy names, alarms are generated infrastructure, and one report compares every customer. | 12 |
| **[Fleet repeatability](./reference/cli.md#fleet)** | `overridable, aid resolve, aid fleet` | One reviewed base spec, one small overlay per customer: only paths the base opened can move, and the fleet is one command over git. | 4 |
| **[Authoring and inspection](./reference/cli.md#visualize)** | `aid visualize` | The spec is the artifact, so it can be drawn: every reference it makes is a line you can see, and the picture is the same document the gates read. | 1 |

<!-- capability-band:end -->

The point is what does not get written by hand. A service of this shape is normally a
week of plumbing before the first useful line of logic:

| You would otherwise write | The spec declares | What comes out |
| --- | --- | --- |
| A client per provider, the pinned model id, retries, and a price table that drifts | `models: { fast: … }` | A gateway that pins the id, prices each call and traces it |
| A chunker, an index, and citation offsets threaded into the response | `retrievers: [{ kind: vertex-rag }]` | Retrieval wired to the managed store, with path and offsets on every hit |
| The input/output policy and its failing action, once per route | `guardrails: [{ stages: …, onFail: … }]` | One policy engine, with the routes that skip it refused |
| A Dockerfile, and `main.tf` for whichever cloud the customer named | `deployments: [{ target: container }]` | A Dockerfile, and OpenTofu under `infra/` for the cloud `aid infra --cloud` names |
| An eval harness, a budget check, and app CI to run both | `evals: [{ dataset: …, budget: … }]` | A generated CI job that re-runs every gate and fails the build |
| A copy of the spec per customer, and a reviewer to diff them | `overridable` paths, plus one overlay per customer | A resolved spec per customer that only the reviewed paths can move |

[The features page](features.md) lists the same capabilities one by one, with the release
that first shipped each and the refusal that proves it is enforced. Every row on the band
links to the spec section that declares it.

## The gates are the product

| Gate | What it catches | What breaks without it |
| --- | --- | --- |
| Capability | A target that cannot honour a declared feature, such as streaming on a target that cannot stream | A route that compiles, deploys, and fails on its first real user request |
| Security | An HTTP route that passes caller text to a prompt with no input guardrail | An endpoint open to prompt injection from the day it ships |
| Cost | An eval that declares a budget for a model with no cost profile, or an estimated run cost above that budget | A budget nobody can enforce, and a cost regression that reaches customers unnoticed |
| Eval coverage | An HTTP pipeline with no CI eval claiming it | A prompt edit that quietly makes answers worse, with nothing to catch it |
| Deploy and infra | An unknown cloud, a cloud and target pair with no module, or streaming on an HTTP API | An apply that fails under deadline, on infrastructure nobody validated first |

Each gate names the field and the fix. A spec that cannot work is rejected before any code is
written, and the same gates run again in the generated CI.

## 60-second quickstart

```bash
npx @aid-framework/cli init my-app
cd my-app
npx @aid-framework/cli validate
npx @aid-framework/cli gen
```

```console
$ aid init my-app
created app/app.spec.yaml
created README.md
next: aid validate, then aid gen

$ aid validate
app/app.spec.yaml: ok (0 errors, 0 warnings)
```

`init` writes the smallest legal spec and `gen` writes the generated tree beside it in
`app/generated/`. [Getting started](guide/getting-started.md) adds one guarded pipeline,
shows every file `gen` wrote and serves the endpoint. You need Node.js 24 or newer — no
account, no email gate, nothing else to install.

Seven npm packages and one on PyPI ship together at version **{{ AID_VERSION }}**.

## Support

AWS and GCP run `batch`, `container` and `serverless`; `edge` is AWS only; Kubernetes
workloads deploy through a cloud-neutral Helm chart on AKS, EKS or GKE. Azure is supported
through `target: kubernetes` with `cloud: azure` and the `azure-monitor` audit sink. Model
providers are `anthropic`, `bedrock`, `gemini`, `google`, `openai` and `openai-compatible`.
The [support matrix](reference/support.md) is generated from the same declarations the
compiler enforces, so a pair it does not list is refused at plan time with a named
diagnostic. The [support tiers guide](guide/support-tiers.md) explains the enterprise
reference stack and the TypeScript standard stack.

## What AID is not

- **Not a runtime platform.** There is no proxy and no hosted control plane. The emitted app
  is plain FastAPI or Next.js beside a small runtime library.
- **Not your identity provider.** AID does not run an identity provider, and token
  verification is generated only when `identity.verifiedBy: aid` asks `py-fastapi` for the
  OIDC/JWKS check. Without it, `current_principal` stays anonymous until your own component or
  gateway populates it, so a policy that requires a signed-in caller refuses rather than trusts
  — and the build checks the declared `jwksUri`, not that it is the tenant you meant.
- **Not a durable run store.** When a spec declares a `state` store, the generated app writes
  a paused run there under a `run_id` and resumes it by id across replicas and restarts;
  without one, a paused agent hands its signed, expiring checkpoint back to the caller, and
  replay protection is only the process that issued it. The store is not a queue and does not
  sweep expired rows. Under `enterprise` the gate refuses a pausable agent with no signing key
  and no replay guard; under `standard` the limit is stated in the
  [delivery playbook](guide/delivery.md) rather than implied away.
- **Not every target on every cloud.** Unsupported pairs are refused rather than
  approximated, and the generated matrix says which pairs exist today.
- **Not a no-code builder.** Prompts, tool bodies and business rules are yours. The
  framework removes the plumbing, not the engineering.

## Keep the app

| The framework owns | You own |
| --- | --- |
| The spec language, the IR, the gates, the generators and the generated CI | The spec, the prompt text, the tool bodies and app/business/ |
| app/generated/ — rewritten on every gen | app/business/ — seeded once, never touched again |
| The decision that a spec is deployable | The deploy itself, and the cloud account it lands in |

Need to stop using the generator? `aid eject` transfers ownership of the generated tree to
you. The app keeps booting because it never depended on a control plane.

## Where to go next

- New here? [Getting started](guide/getting-started.md) scaffolds, validates, generates and
  serves an app, and shows the two gates that will stop you on the way.
- Taking it to a customer? [The delivery playbook](guide/delivery.md) is the end-to-end
  checklist: which profile to start from, what a customer may change, the enterprise
  controls, and the limits that are stated rather than implied. If a security review is what
  comes next, [what AID enforces and what stays
  yours](guide/boundary.md) is the same ground as a reviewer's table: per concern, the
  diagnostic that refuses it, what is generated, what you provide, and the risk that remains.
- Making an agent better rather than older? [Improving an agent over time](guide/improvement-loop.md)
  runs the loop end to end from git: traced runs become a curated dataset, a candidate is
  measured against the accepted baseline, and a promotion needs a passing gate and a recorded
  approval.
- Delivering it to a second customer? [Overlays and the fleet table](walkthroughs/overlays-and-fleet.md)
  turns one base spec into one file per customer, and prints the table. For many projects,
  see [Running a portfolio across projects](guide/portfolio.md) and [Composable packs](guide/packs.md).
- Preparing for an enterprise security review? [Support tiers and enterprise coverage](guide/support-tiers.md)
  and [What AID enforces, and what stays yours](guide/boundary.md) give the reference stack,
  the evidence format and the boundary checklist; [Tenants and isolation](guide/tenancy.md)
  covers shared-runtime questions and [Operating runbooks](guide/operations.md) the day-two
  changes.
- Want to know how each capability is used? [Usage](usage.md) is one worked example per
  family: the spec fragment, the files it generates, and the refusal that enforces it.
- Want a worked example? [Support copilot](walkthroughs/support-copilot.md) walks a
  five-step pipeline with retrieval, an agent and two evals, line by line.
