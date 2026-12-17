---
description: "One worked example per capability family: the spec fragment, the files it generates, and the refusal that proves the capability is enforced rather than advertised."
---

# Usage, by capability

[Features](features.md) says what ships. This page says how to use it: for each capability
family, the spec fragment you write, the files `aid gen` and `aid infra` produce from it, and
the refusal that fires when the fragment is wrong.

Every example is a fragment, not a whole spec. Each one is drawn from a spec in
`examples/`, so the shapes below are the shapes the compiler accepts today.

## Models, embeddings and cost

<!-- capability-family: models -->

One alias per role, and the alias is what the rest of the spec names. The pinned `modelId`
is what the generated gateway calls; `capabilities` is what the IR is allowed to promise.

```yaml
models:
  fast:
    provider: openai
    modelId: gpt-4o-mini
    apiKeyEnv: OPENAI_API_KEY
    capabilities: [json-schema, tools, streaming]
    costProfile: openai-gpt-4o-mini
    limits:
      maxInputTokens: 8192
      maxOutputTokens: 512
  embed:
    provider: gemini
    modelId: gemini-embedding-001
    apiKeyEnv: GEMINI_API_KEY
    capabilities: [embeddings]
```

`capabilities: [embeddings]` is what makes a model an embedding model: the IR has no
`embeddings` section, an entry exists per model that declares it, and the store that
consumes it declares the width the vectors must have.

What comes out, in `app/generated/gateway/models.py`:

- One client per alias, with the pinned id baked in, so a provider's default moving does
  not move your app.
- The priced call path, from the alias's `costProfile`, which is what `aid cost` and the
  eval budget gate read.
- The fallback chain in declaration order, refused when a fallback cannot serve the
  capabilities the alias declared.

What is refused:

- An alias whose `costProfile` does not resolve, because a budget cannot be enforced
  against an unpriced model.
- A target that cannot serve a declared capability, such as `streaming` on a backend with
  no SSE surface. The gate names the alias, the capability, and the target.
- A spec written against an older `specVersion` than the construct it uses, instead of
  quietly reading that construct as absent.

Covers:

- **Versioned spec language**
- **Pinned model ids**
- **Priced calls**
- **Capability refusal**
- **Embeddings on Bedrock, Vertex AI and the Gemini API**

## Retrieval and memory

<!-- capability-family: retrieval -->

A retriever names its corpus, its chunking, its embedding alias and its store. A managed
knowledge base and an in-process store are the same declaration with a different `kind`,
which is what makes the local path testable and the hosted path a config change.

```yaml
stores:
  handbook:
    kind: memory
    dimensions: 1536

retrievers:
  handbook:
    source: { kind: file, uri: ./docs, glob: "**/*.md" }
    chunking:
      strategy: recursive
      size: 800
      overlap: 100
      keepMetadata: [path]
    embedModel: embed
    store: handbook
    topK: 5
    traits: [citations]
```

`traits: [citations]` is the whole difference between a passage the model is shown and a
passage the caller can check: each returned hit carries its document path and the offsets it
was cut from, and the generated contract exposes them on the response.

What comes out:

- The retrieval call wired into the pipeline that declares a `retrieve` step, with chunking
  and top-k applied at the point the prompt is rendered.
- `aid ingest` to index the corpus on demand and `aid migrate` to emit the SQL a vector
  store needs, so neither is a hand-run script.
- The managed variants, `knowledgeBase` on Bedrock and Vertex AI RAG, selected by `kind`
  rather than by a second pipeline shape.

What is refused:

- A retriever whose store and embedding disagree on width, because a vector resolved at run
  time would let a later run compare two incomparable vectors.
- A managed knowledge base on a cloud whose module does not exist for it.
- A `glob` on an `http` source, because a `glob` describes a set and an `http` source is one
  document; and a `uri` whose scheme does not match its `kind`.

A corpus does not have to be a directory. `source.kind: s3` reads an `s3://bucket/prefix`,
matching object keys against the same `glob` grammar a file source uses, and
`source.kind: http` reads one absolute url as exactly one document. Both need
`specVersion: "0.21"`; `db` and `mcp` remain reserved.

```yaml
retrievers:
  handbook:
    source:
      kind: s3
      uri: s3://acme-handbook/guides
      glob: "**/*.md"
```

A document's id stays relative to the source - the key with the prefix stripped - so an
eval's `expectDocs` and a citation name the same thing whichever kind indexed it. The `s3`
loader signs with SigV4 from the AWS environment variables and refuses a missing region by
name rather than defaulting one.

`chunking.strategy: semantic` cuts a document where its topic changes instead of at a character
count, and needs `specVersion: "0.22"`. The retriever's own embedder does the work, so no second
model, field or call path appears: the source is split into units at paragraph, newline and
sentence boundaries, the units are embedded, and a boundary goes wherever the cosine similarity
between neighbouring units dips below 0.72. That boundary pass embeds the whole source before
the chunks are embedded, so its tokens and cost are counted in the ingest report rather than
left out. `fixed`, `recursive` and `code` still cut by size and produce the same chunks and ids
they did before.

Re-ingestion can run on a clock. A retriever the application ingests itself declares
`refresh.schedule` as a five-field cron read as UTC, and the generated module emits a
scheduler that submits the job running that retriever's ingest - `aws_scheduler_schedule`
against the AWS Batch queue, `google_cloud_scheduler_job` against the Cloud Run job. It needs
`specVersion: "0.23"`, and the retriever must be named in a `target: batch` deployment, since
that deployment supplies the image and environment the refresh runs in.

Covers:

- **Retrieval with citations**
- **S3 and HTTP corpus sources**
- **Semantic chunking**
- **Scheduled re-ingestion**
- **Memory tiers**
- **Semantic cache**
- **Bedrock knowledge bases**
- **Vertex AI RAG corpora**

## Guardrails and decisions

<!-- capability-family: guardrails -->

A guardrail names the stages it runs at and what happens when it fails. Naming the stage is
the enforcement: the security gate is document-global, so an HTTP route that reaches a prompt
is inspected whether or not the route mentions a guardrail.

```yaml
guardrails:
  ticket_intake:
    stages: [input]
    policies:
      - kind: prompt-injection
    onFail: block
  refund_args:
    stages: [tool-input]
    policies:
      - kind: decision
        decision: refund_policy
    onFail: escalate
```

```yaml
decisions:
  refund_policy:
    cases:
      - when: "amount <= 50 and order_status == 'delivered'"
        then: approve
    default: escalate
```

A `decision` is the escape hatch from "guardrail as a regex": a judgement the model is not
asked to make, evaluated by the runtime, with `escalate` available because the outcome is
checked rather than guessed.

What comes out:

- `app/generated/guardrails.py`: the policy engine, with the stage tables the routes and the
  agent runtime consult.
- `aid guard` against a red-team corpus, so the policies are measured rather than assumed.
- The managed engines when declared: Bedrock Guardrails and Vertex AI Model Armor replace
  the local policy pass and keep the same stages.

What is refused:

- An HTTP route that hands caller text to a prompt with no input-stage guardrail. This is the
  gate that runs on the first `aid validate`, not on the first incident.
- `onFail: escalate` on an input-stage guardrail, because escalation needs a pause the
  request path cannot offer.

Covers:

- **Guardrail stages**
- **Unprotected routes are refused**
- **Bedrock Guardrails as the guardrail engine**
- **Vertex AI Model Armor as the guardrail engine**
- **Decision-backed points**
- **A decision-backed guardrail**

## Evals and quality gates

<!-- capability-family: quality -->

An eval declares a dataset, the metrics that score it, and the budget a regression may not
exceed. `gate.ci: true` is what turns the report into a gate.

```yaml
evals:
  classify_quality:
    target: pipeline:answer_ticket
    dataset: { source: file, uri: evals/classify_quality.json }
    metrics:
      - kind: json-schema
        schema: Answer
    gate:
      ci: true
      maxRegression: 0.05
      samples: 5
```

What comes out:

- `aid eval --baseline` writes the baseline; `aid eval` exits non-zero when the run drops below
  `maxRegression` against it, so the exit code is the contract CI reads.
- `.github/workflows/evals.yml`, scaffolded for exactly the evals that gate CI.
- A cost-and-latency ceiling built from the same priced profiles and the same measured runs,
  so a budget is enforced in CI rather than in a dashboard.

What is refused:

- An HTTP pipeline with no CI eval claiming it, because an uncovered route is a prompt edit
  nobody measures.
- An `llm-judge` metric under a CI gate, because a nondeterministic judge cannot be compared
  to a stored baseline.
- A decision-backed metric on an eval that declares no decision, instead of scoring nothing.

**Promotion policy for a candidate.** An eval may declare what a replacement must prove before it
takes over from the version already in force.

```yaml
evals:
  classify_quality:
    gate:
      promotion:
        allowedQualityDrop: 0.01
        allowedCostIncrease: 0.1
        baseline: { prompt: classify_quality, version: 1 }
        approval: { by: [platform-lead], record: app/approvals/quality.md }
```

`aid eval --compare accepted.json --candidate candidate.json` reads the policy, compares two
recorded baselines and prints `verdict: promotable` or `verdict: refused`; exit `2` means nothing
was judged, which is not the same as a pass. Nothing promotes itself: the merge that carries the
bumped prompt version is the promotion, and under `profile: enterprise` the policy must name a
committed approval record that exists and has content.

A baseline records the spend and latency of the run that produced it alongside its metric means, so
`allowedCostIncrease` is applied to two real measurements and a candidate that spends more than the
allowance is refused. A baseline with no spend block -- recorded before spend was measured, or by a
runner that meters nothing -- is refused as unjudged rather than read as "spent nothing".

What is refused:

- A policy whose `baseline.version` is not below the version the document declares, because an
  unchanged version means nothing has been bumped and a lower one is a rollback.
- `allowedQualityDrop` on an eval that scores no quality metric, so the allowance governs nothing.
- `allowedCostIncrease` on an eval with no `cost` metric, so there is no baseline cost to rise.
- `allowedCostIncrease` when no target in the build declares the `metrics` capability, so no
  generated runtime measures the spend the allowance would govern.

**Declared feedback signals.** What the app takes back from the people who use it, and what
happens to the text they send.

```yaml
observability:
  feedback:
    signals:
      rating: { kind: thumbs }
      correction: { kind: correction }
    pii:
      redact: [subject]
    retentionDays: 90
    persistent: true
```

`correction` is the only kind that stores prose, so it is the only kind the redaction rule
applies to: the gate refuses a persistent store whose `pii.redact` misses a field the spec
already marks sensitive, and refuses `persistent: true` with no `retentionDays`, because keeping
every signal forever is not a policy a spec may leave unstated. This build declares the intake
and gates it; it generates no feedback route and stores nothing.

**A dataset from the runs you already have.** The first eval set for a new agent is easier to
find in the traffic the agent already served than in a guess about what people will ask.

```sh
AID_TRACE_DIR=traces AID_TRACE_CONTENT=1 python -m app.main   # run it, keeping the text
aid trace export --dataset support_quality --from traces
# Or pull a production archive window first, then sample it:
aid trace pull --from /mnt/trace-archive/support-copilot/api --to artifacts/support-copilot/api --since 2026-12-01 --limit 50
aid trace export --dataset production_sample --from artifacts/support-copilot/api --since 2026-12-01 --sample 0.25 --seed nightly --limit 100
```

One run is one case: `input` is the prompt the run was first given, `expected` the answer it last
produced, and `metadata` carries the calls, cost, wall time, model and tools beside them. The file
is written in the form the Python `Dataset` reads, so setting `evals[].dataset.uri` at it is the
only wiring left.

The capture is opt-in. The sink records timing, model, tokens and cost always, but keeps prompts
and completions only when `AID_TRACE_CONTENT` is truthy — or, for a spec `0.41` document that
declares `observability.content: redacted`, because the declaration is then authoritative and the
environment variable cannot widen a `content: none` or archive-only document. `observability.redact`
names the fields the runtime replaces with `[redacted:<name>]` as prompts and tool arguments are
recorded, and `contentMaxChars` bounds each captured string; shortened fields are marked with
`aid.content.truncated`. Prose that never passed as a named binding, provider error text and
application log lines are outside field redaction. See the [trace archive
walkthrough](./walkthroughs/trace-archive.md#redaction-boundary-stated-plainly).

What comes out:

- A dataset file, plus a printed next step naming the `evals[].dataset.uri` to set.
- With spec `0.41`, `--since`/`--until` select complete runs whose span timestamps overlap the
  window, `--sample`/`--seed` deterministically keep complete runs by trace-id hash, and `--limit`
  caps the newest cases; the JSON summary reports the window, sample rate/seed, selected/skipped
  and truncated counts.
- With a redacted archive declared, `aid gen` scaffolds `.github/workflows/trace-collection.yml`:
  a weekly or manual job that pulls a bounded window and uploads a sampled `unreviewed` review
  artifact under the operator's `trace-collection` environment, without committing or promoting.

What is refused:

- A run set that recorded no payloads, naming `AID_TRACE_CONTENT=1` as the fix rather than
  writing a dataset with no `input` in it.
- A case whose captured input or output was shortened by `contentMaxChars`
  (`cli/trace-export-truncated`), unless `--allow-truncated` is passed; allowed truncated cases
  carry the `truncated` tag and a warning instead of becoming a full-answer eval case silently.
- A `--filter` that is not `agent=<id>`, or one that matches no run; an invalid `--sample`,
  `--limit` or `--since`/`--until`.
- An existing dataset file without `--force`, because it may have been curated by hand since it
  was generated. Bump `--version` when the cases change, since the eval gate will not compare
  across versions.
- A spec that cannot be read, or does not pass its own gates — an export applies the policy the
  document declares, so there is nothing to export from an unreadable one.
- Under `profile: enterprise`, a document that withholds nothing from model-call text
  (`observability.redact` empty). The export reports `withheld` as exactly that applied trace
  redaction set; feedback PII governs feedback payloads and is not counted as proof for traces.

Every exported case is tagged `unreviewed`. `expected` is what the run happened to output, so
`exact-match` against it measures stability rather than quality — a better-worded answer fails.

**Unreviewed cases refuse a CI gate**. The tag is operative rather than advisory: an eval with
`gate.ci: true` refuses a dataset that still carries it, naming the cases and the two ways forward
— review each case and drop the tag, or take the eval out of the gate. A hand-curated dataset is
unaffected, and so is an exported one until it is wired into a gate. The check lives in the
runtime `Dataset` layer, so a module edited by hand keeps it.

**A trajectory eval that runs an agent.** A pipeline eval scores a route; an agent needs its
*calls* scored, so the eval names the agent as its target.

```yaml
evals:
  refund_trajectory:
    target: agent:refund_agent
    dataset: { source: file, uri: evals/refund_trajectory.json }
    metrics:
      - kind: tool-trace
        expect: [lookup_customer, issue_refund]
    gate:
      ci: true
      maxRegression: 0.05
```

What comes out:

- An offline evaluator in the `py-fastapi` target — the generator that declares `agent-evals` —
  which replays each case through the generated loop and reports the calls it made and the
  response metrics, under the agent's own step and cost ceiling.

What is refused:

- `target: agent:<id>` on a target that does not declare `agent-evals`, as `ir/eval-trajectory`,
  rather than shipping an evaluator nothing runs.
- `tool-trace` on a pipeline target, with a hint naming `target: agent:<id>` as the fix, because
  a route's own calls are not a trajectory.

The evaluator drives the agent with a scripted or recorded model, so a case verifies the policy
and plumbing of a run — which tools were reachable, in what order they were called, whether an
approval was respected — and not the quality of a model answer. Model quality is what the prompt
and pipeline evals measure; a trajectory case that passes while the wording is poor is working as
designed.

**Metrics that score the run, not the answer.** A trajectory eval already reports the calls a
case made. Three metrics turn that report into something a regression can fail on.

```yaml
evals:
  refund_policy:
    target: agent:refund_agent
    dataset: { source: file, uri: evals/refund_policy.json }
    metrics:
      - kind: step-count
        maxSteps: 4
      - kind: forbidden-tool
        forbid: [delete_customer]
      - kind: approval-respected
    gate:
      ci: true
```

`step-count` fails a case whose run took more model calls than the ceiling it declares,
`forbidden-tool` fails a case that reached for a tool it must never call, and
`approval-respected` passes only when the run asked for every decision the case scripted, paused
nowhere else, and did nothing a reviewer rejected. All three read the trajectory, so all three
need `target: agent:<id>`.

What is refused:

- A `step-count` ceiling at or above the agent's own `maxSteps`, as `ir/eval-metric-vacuous`:
  the agent's budget stops the run before the ceiling can be exceeded, so the metric could only
  ever pass.
- An `approval-respected` metric on an agent that declares no `humanInTheLoop` and calls no tool
  with `requiresConfirmation`, because such a run never pauses and there is no decision to score.
- A `forbid` entry no `tools` declaration names, as `ir/metric-tool-unresolved`.

A trajectory metric declared on a pipeline target is still the `ir/eval-trajectory` refusal
above, with the same hint.

**A real run, captured so CI can replay it.** A trajectory case can drive the agent with a
scripted model, but a scripted model says nothing about the model the spec pins. `aid eval
--record` is how a recording of the pinned provider gets made.

```bash
aid eval refund_trajectory --record evals/refund_trajectory.transcript.json
```

What comes out:

- A transcript at `<path>` in the same shape `AID_EVAL_TRANSCRIPT` replays, so a run is captured
  once against a real model and then re-executed offline on every later CI run.
- A `provenance:` line after every agent eval's summary — `scripted` when the agent is declared
  on the `fake` provider, `recorded` when the turns came from a transcript, `live` otherwise,
  with the capture path appended when one was written — because a green gate means something
  different in each mode.

What is refused:

- `--record` beside `--compare`, `--record` unless exactly one suite runs, and `--record` on a
  target that is not an `agent:`, all as `cli/eval-record-unsupported`.
- From the generated evaluator: a capture while `AID_EVAL_TRANSCRIPT` is also set, a capture of
  an agent on the scripted provider, a path that already exists, and a run that made no model
  call.

Recording is never automatic: only a run that asked for it writes a transcript. A captured run
is still a check on policy and plumbing rather than on model quality — it describes what the
model did when the capture was taken, so a stale recording is a statement about the model that
was pinned then.

**Coverage an enterprise document cannot waive.** `profile: enterprise` promises change control,
and a route no CI-gating eval measures has nothing to hold a change against. From spec 0.31 an
HTTP pipeline — or a retrieval surface with no `retrieval` metric — that no CI-gating eval covers
is an error under `enterprise` rather than a warning. `profile: standard` keeps the warning, and
the escalation is version-gated, so a 0.30 document keeps what it was written against.

Covers:

- **Eval coverage**
- **A decision eval metric**
- **Promotion policy for a candidate**
- **A spend allowance judged against recorded runs**
- **Declared feedback signals**
- **A dataset from the runs you already have**
- **A trajectory eval that runs an agent**
- **Metrics that score the run, not the answer**
- **A real run, captured so CI can replay it**
- **Coverage an enterprise document cannot waive**

## Agents and tools

<!-- capability-family: agents -->

An agent declares its instructions, its model, its tools, its step and cost ceilings, and
whether a run may pause for a human. The loop is generated; the tool bodies are yours.

```yaml
state:
  kind: sqlite
  urlEnv: AID_STATE_DB
  signingKeyEnv: AID_CHECKPOINT_KEY
  ttlHours: 24

agents:
  refund_agent:
    name: Refund agent
    instructions: ticket_agent_prompt
    model: triage
    tools: [lookup_customer, issue_refund]
    guardrails: [ticket_intake, refund_args]
    maxSteps: 6
    maxCostBudget: 0.05
    humanInTheLoop:
      when: "true"
      channel: refunds
```

`kind: sqlite` is one filesystem and suits one replica; a store more than one replica shares
is `kind: postgres`.

What comes out:

- The tool loop, its step and cost ceilings, and the resume route a paused run returns to.
  `refund_agent` above is what creates `POST /agents/resume`, and -- because it declares a
  store -- `POST /agents/runs/{run_id}/resume` beside it.
- `app/business/tools/` for the bodies, created once and never overwritten, so the generated
  loop calls your function rather than a stub.
- Guardrails run per tool call, which is why `refund_args` can inspect arguments that no
  request-time filter ever saw.

What is refused:

- An agent whose model reaches an unpriced fallback, rather than dropping the fallback behind
  the reader's back.
- An agent declaring `humanInTheLoop` where a pipeline step runs it, because a step has no
  checkpoint to hand back.

The two controls that keep a run accountable are worth naming separately, because they are
what an enterprise review asks for:

- **Step-level human approval**: a tool marked `requiresConfirmation` pauses the run where it
  stands, and the approval resumes from that step rather than replaying the ones before it.
  The checkpoint is signed with the key `state.signingKeyEnv` names and expires after
  `state.checkpointTtlMinutes`, and the resume handler refuses a tampered or stale one.
  Under the enterprise profile a side-effecting tool without one is refused.
- **Durable run state**: the spec names a store and the `state` gate refuses an agent that
  can write with none, because a pause with nowhere to wait is not a pause. The store does
  two things: the checkpoint nonce is claimed there, so a replay across replicas is refused,
  and the paused run itself is written there under an id the app owns, so the resume survives
  the request, the replica and the restart. The response carries `run_id`, and
  `POST /agents/runs/{run_id}/resume` continues it -- the run is named in the path and the
  body carries the decision only, so a caller cannot pair one run's id with another run's
  checkpoint. The row is claimed in the same write that reads it, and `ir/state-retention`
  refuses a retention shorter than the checkpoint window, because a run that expires before
  its approval arrives cannot be resumed at all. What it is not: a queue, and nothing sweeps
  an expired row -- the store prunes on the next write.

A gateway federates tools that already exist behind one managed MCP endpoint: the platform
hosts the endpoint, each target keeps owning its own tool list, and the app reaches a single
URL instead of bundling every tool (spec `0.24`, AWS only).

```yaml
gateways:
  partner_tools:
    description: Partner order and search APIs
    authorizer:
      kind: jwt
      discoveryUrl: https://auth.partner.example/.well-known/openid-configuration
      audience: [acme-gateway]
    targets:
      - name: orders
        kind: openApiSchema
        openApiSchema:
          uri: s3://acme-tools/orders.openapi.json
      - name: search
        kind: mcpServer
        mcpServer:
          endpoint: https://search.partner.example/mcp
```

Every target kind is one target under the gateway's `Mcp` configuration, which is why `kind`
selects which of the two sources is required instead of naming two resource shapes: a target
carrying both, or neither, is refused. `authorizer` is either `awsIam`, which signs with
SigV4, or `jwt`, which reads an OIDC discovery document and accepts one of the listed
audiences.

**Cedar-governed gateways**: from spec `0.40` a gateway may declare a managed Cedar
`policyEngine` (AWS AgentCore Policy) that evaluates every tool call crossing the gateway.
The gateway authorizer still authenticates the caller; Cedar decides whether that
authenticated principal may invoke the tool. `mode: log-only` is the default and records
decisions without denying calls, so a policy engine can be attached safely before
`mode: enforce` applies it. `validationMode` defaults to `fail-on-any-findings`. Statements
are authored explicitly in Cedar, not translated from `PolicyExpr`:

```yaml
gateways:
  support_tools:
    authorizer:
      kind: jwt
      discoveryUrl: https://login.example.com/.well-known/openid-configuration
      audience: [support-agent]
    policyEngine:
      mode: enforce
      policies:
        - name: RefundLimit
          description: Refunds above 1000 need a human
          statement: |
            permit(principal,
              action == AgentCore::Action::"refund_target___process_refund",
              resource == AgentCore::Gateway::"{{gatewayArn}}")
            when {
              context.input.amount < 1000
            };
    targets:
      - name: refund_target
        kind: openApiSchema
        openApiSchema:
          uri: s3://acme-tools/refund.openapi.json
```

`{{gatewayArn}}` is the only placeholder accepted, and each emitter replaces it with the
generated gateway ARN reference so resource ordering creates the gateway before the policy
and no ARN is written twice. A `jwt` gateway yields `AgentCore::OAuthUser` principals while
an `awsIam` gateway yields `AgentCore::IamEntity`; a policy written for one principal type
does not apply to the other. Action names follow the gateway's target and tool
(`AgentCore::Action::"<target>___<tool>"`), so inspect the gateway's tool schema after the
target exists if a tool name differs. Both the OpenTofu module and the CDK construct emit
the engine, each policy and the attachment; the OpenTofu module requires AWS provider
`~> 6.50`. An engine with no policies, an invalid mode or validation mode, an invalid or
duplicate policy name, and an unknown placeholder are refused with named diagnostics.

A runtime on `aws-agentcore` names the gateway it reaches; its own fields are unchanged,
aside from the platform and this one name:

```yaml
      platform: aws-agentcore
      gateway: partner_tools
```

What comes out:

- `infra/modules/gateway/`, one AgentCore Gateway with one `GatewayTarget` per entry, and its
  URL as an output.
- `AID_GATEWAY_PARTNER_TOOLS_URL` in that runtime's environment, read from the gateway's
  `GatewayUrl`, plus an `InvokeGateway` grant on the runtime role — emitted only for a runtime
  that names the gateway.
- Nothing in the tool registry: `tools:` is untouched, because a gateway is a tool the app
  does not run and reaches through an MCP client.

What is refused:

- `gateways` on `--cloud gcp`, and `deployments[].runtime.gateway` on `gcp-agent-platform`,
  because an AgentCore Gateway is an AWS resource with no Google Cloud counterpart.
- A `runtime.gateway` naming a gateway the document does not declare.
- One gateway declaring the same target name twice, which would collide at apply time.

Covers:

- **Agents and handoffs**
- **Tools federated behind a managed MCP endpoint**
- **Cedar-governed gateways**

## Deployment and infrastructure

<!-- capability-family: deploy -->

A deployment says where the app runs. `target` picks the shape, and the placement — cloud,
region, audit sink — may be pinned in the spec or left to the flag.

```yaml
deployments:
  api:
    target: container
    streaming: true
    concurrency: 4
    secrets: [OPENAI_API_KEY]
    image:
      registry: ghcr.io
      name: acme/support-copilot
```

A registry other than `ghcr.io` names the credential its login reads, because the spec
holds names and identifiers and never secret values. Docker Hub takes the names of two
repository secrets (spec `0.16`):

```yaml
    image:
      registry: docker.io
      name: acme/support-copilot
      usernameSecret: DOCKERHUB_USERNAME
      tokenSecret: DOCKERHUB_TOKEN
```

`ghcr.io` needs neither field: the release workflow logs in with the `GITHUB_TOKEN` it
already holds and asks only for `packages: write`. A spec that names a credential on
`ghcr.io`, or omits one on `docker.io`, is refused rather than emitting a login that
cannot work.

A cloud registry is named by an id, not a host, because the host is account-specific. ECR
derives it from the account and region and assumes a role with OIDC (spec `0.17`), so no
access key is stored:

```yaml
    image:
      registry: aws.ecr
      name: acme/support-copilot
      accountId: "123456789012"
      region: eu-west-1
      roleArn: arn:aws:iam::123456789012:role/publisher
```

Artifact Registry federates through Workload Identity and prefixes the repository path
with the project (spec `0.18`):

```yaml
    image:
      registry: gcp.artifact-registry
      name: acme/support-copilot
      project: acme-prod
      region: europe-west1
      workloadIdentityProvider: projects/123456789/locations/global/workloadIdentityPools/gh/providers/main
      serviceAccount: publisher@acme-prod.iam.gserviceaccount.com
```

Both cloud paths ask for `id-token: write` and nothing else; the emitted workflow carries
the derived host and the identity per matrix entry, so two accounts publishing in one
project do not share a login.

A top-level `profile` says which
class of customer the app is built for. `standard` is the default, and it is what an absent
`profile` means, so a document written before `0.25` reads exactly as it did. `enterprise`
requires the three controls `0.25` can generate — a region pin, an audit sink, and at least one
`output`-stage guardrail — because a gate that asks for a control the schema cannot express is a
gate nobody can pass. Identity, network placement and production approval policy were the next
increments and have since shipped, each as its own named refusal; the reference says which
version added each one rather than implying they were always enforced.

```yaml
profile: enterprise

deployments:
  api:
    target: container
    streaming: true
    secrets: [OPENAI_API_KEY]

    cloud: aws             # aws | gcp
    region: eu-central-1   # placement, and the residency pin
    audit:
      sink: cloudwatch     # cloudwatch | s3 | gcs | bigquery
      retentionDays: 365
```

`cloud` is optional. Absent, `aid infra` keeps taking `--cloud` and defaulting to `aws`, which is
why adding the key changes no existing output. Pinned, it wins: a spec that says `gcp` and a
command that says `--cloud aws` is refused, because planning somewhere the spec did not say is
the one mistake a placement field exists to prevent. `region` is checked against the region set
of that cloud. `audit` is one environment-scoped sink rather than one per service, because the
record covers the placement, not a process.

```sh
aid infra gen --cloud aws
aid infra plan --cloud aws --iac tofu
```

What comes out:

- `infra/envs/<name>` for AWS, `infra/envs/gcp-<name>` for GCP, or `infra/cdk/<name>` when
  `--iac cdk` names the CDK backend instead of OpenTofu. The OpenTofu root is scaffolded once;
  edit it freely afterward, because later `aid infra gen` runs never overwrite it.
- The cloud wiring for what the spec declared: Bedrock from the AWS module, Vertex AI from
  the GCP modules, and the managed runtime when `deployments[].runtime` names one.
- `.github/workflows/infra-plan.yml` for every project, because it detects its own inputs
  rather than assuming an `infra/` directory exists, and `release.yml` when `image` names a
  registry to publish to.
- `.github/workflows/ci.yml`, which re-runs every gate this page describes.

What is refused:

- An unknown cloud, or a cloud and target pair with no module, such as `edge` on GCP, rather
  than emitting half a project.
- Streaming on an HTTP API target that cannot carry SSE.
- An image on a registry the release workflow has no login for, a cloud image missing the
  account, role or provider its login federates with, or one whose credential names the
  registry does not read.
- An enterprise profile with no region pin, no audit sink, or no `output`-stage guardrail; a
  region the deployment's cloud does not offer; a deployment whose cloud or audit sink
  disagrees with its sibling's; and a spec that pins one cloud while the command asks for
  another.

A deployment can also be placed on a cluster instead of on one cloud's managed runtime (spec
`0.36`). `target: kubernetes` emits a Helm chart rather than an OpenTofu module, because a
cluster is not a vendor resource: the same bytes install on AKS, EKS or GKE, and `cloud` and
`region` stay meaningful as the home of the image registry and the audit sink.

```yaml
deployments:
  claims:
    target: kubernetes
    cloud: azure
    region: uksouth
    audit:
      sink: azure-monitor
      retentionDays: 400
    kubernetes:
      namespace: claims-prod
      ingress:
        host: claims.example.com
        className: nginx
        tlsSecret: claims-tls
```

```sh
aid infra gen --iac helm
```

The chart is a `Deployment`, a `Service`, an `Ingress` when one is declared, and a `values.yaml`
that carries the image, the replicas, the resource requests and the pod security context.
`readOnlyRootFilesystem` defaults off, because AID has not run your app on a pod: a setting
asserted rather than observed is the "installs cleanly, then fails at request time" failure the
emitted chart's README warns about.

A `kubernetes` block on a deployment that is not placed on a cluster is refused, because it
would read as a placement that never happened. So is an ingress with no `ingressClassName`, a
namespace that is not a DNS label, and — under `profile: enterprise` — an ingress with no
`tlsSecret`, since an enterprise placement terminating plaintext HTTP is a mistake with a fix.

Where a deployment sits on the network is a separate key, and from spec `0.37` it names a
placement rather than asserting one:

```yaml
deployments:
  claims:
    target: container
    cloud: aws
    region: eu-west-1
    network:
      ingress: internal      # public | internal | private-link
      allowFrom: [10.0.0.0/8, 172.16.0.0/12]
      egress: declared-only
```

`public` is the default and is what every document written before `0.37` actually got, so
nothing moves on a version bump. `internal` reaches the emitter: the container module builds an
internal load balancer and admits the `allowFrom` ranges to it, and a `kubernetes` deployment gets
a `NetworkPolicy` admitting the same set to the pod. `private-link` is refused, because naming
a private endpoint AID does not create would be a declaration pretending to be a placement.

`egress` is the third layer and, from spec `0.38`, it is generated too. `declared-only` means DNS,
HTTPS to the internet, and the private ranges the workload lives in — nothing else. On `container`
the task security group stops admitting `0.0.0.0/0` on every protocol and gets four rules instead;
on `serverless` the function is attached to the VPC you name behind its own restricted security
group with the same rules; on `kubernetes` the chart emits an egress `NetworkPolicy` whose internet
rule subtracts `169.254.0.0/16`, so the instance metadata endpoint is excluded by name. That
subtraction is why the forms differ: a security group can allow a set, it cannot allow "everything
except". `open` is the default and keeps the single unrestricted rule, so a document that never
asked for a restriction is not taken off the network by a generator upgrade.

`serverless` is the asymmetric target, and the two layers are worth keeping apart there. An egress
rule is satisfiable: the function reaches the networks you name and nothing else. An internal
placement is not: a function behind an HTTP API is reached by the internet, and there is no load
balancer to make internal. So `serverless` accepts `egress: declared-only` and still refuses
`ingress: internal` — and because that combination is unsatisfiable, the profile gate does not tell
an enterprise `serverless` deployment to add a placement it can never have. It tells you to retarget
the deployment at `container`. The attachment also needs a route out of those subnets, which the
generator does not build; that is yours.

What is refused:

- `internal` with no `allowFrom`, a `public` placement with `allowFrom`, and an `allowFrom` entry
  that is not a CIDR — the container module's own precondition fails the plan too, so a hand-edited
  `tfvars` does not get past it.
- A placement the target cannot express: `batch` invocations have no ingress, `edge` is a
  CloudFront function that is public by definition, and `serverless` is a function behind a public
  HTTP API with no load balancer to make internal.
- Two container deployments in one document that want different placements, because the emitted
  environment has one load balancer and the second declaration would never be read.
- `egress: declared-only` on a target that emits no workload egress rule — `edge` and `batch` —
  rather than accepting a declaration no artifact applies. The refusal is per target here and per
  cloud at `infra gen`: the IR cannot see the cloud a deployment will be pinned to, so a
  `serverless` declaration is refused there when that cloud's function path emits no rule
  (`cli/infra-cloud-egress-unsupported`).
- `network.private`, at `0.37` and above. It never selected a placement in any generated module,
  so it is retired rather than promoted; declaring it below `0.37` is still accepted and still
  behaves exactly as it did.

One limit belongs beside the rest: a `NetworkPolicy` is enforced by the cluster's CNI. Calico,
Cilium and Antrea implement the API; flannel alone accepts the object and blocks nothing. The
generated chart says so in the template header and its README, because a build cannot observe your
cluster.

`aid eject` moves a generated file into `business/` and stops generating it. After that the
file is yours, and the manifest says so instead of re-reporting it as drift.`aid review` prints the split a reviewer has to work from. It runs the same pipeline as`validate` and adds no gate, so a spec the build refuses is refused rather than itemised.

```sh
aid review
aid review --json
```

The first block is what the build checked. The second is what it only read as a declaration,
each with the path to go and confirm: the identity issuer, the audit sink and its retention,
the region pin, the private placement and its egress rule, the approvers and how many are
required, and the secret names the platform must supply. The pack is not a control. It reports
that a control was declared; it cannot contact the identity provider, look inside the network,
or ask the approvers whether they agreed.

Covers:

- **Infrastructure from the spec**
- **A CDK backend**
- **Bedrock from the AWS module**
- **Vertex AI from the GCP modules**
- **Generated project CI**
- **A Dockerfile and an image**
- **A Helm chart for a cluster target**
- **A cluster placement with an addressable ingress**
- **A network placement and an egress rule that reach the generator**
- **Delivery profiles with a pinned placement and audit sink**
- **Durable run state, deployment identity and change approval** *(declared
  and gated; the approver names and the component-name form of `identity.verifiedBy` stay
  yours — see [the features page](features.md#declared-and-gated-not-generated))*
- **A token verifier the build writes, not one it names**
- **Eject**
- **A review pack that keeps proved and declared apart**

## Observability and cost

<!-- capability-family: observability -->

Tracing is on by default and local by design: a run writes spans to a local sink, so the
first thing you can answer is "what did this request do", with no collector to stand up.

```sh
aid trace <run-id>      # span tree, timings, models, tokens, cost
aid trace pull --from /mnt/trace-archive/support-copilot/api --to artifacts/support-copilot/api
aid trace export --dataset support_quality --from artifacts/support-copilot/api
aid cost                # cost and latency from the local trace sink
aid report traces/      # the same numbers for every deployment, side by side
```

A report is a directory of directories: one child per deployment, holding the `.jsonl` files
that deployment's sink wrote and any `*.baseline.json` it committed. One row per customer, then
a total, so twenty customers are one screen instead of twenty commands. It is files in and text
out — no upload, no backend, and nothing joined to the repository — so the same command runs
against a CI artifact download. `--budget` turns the total into a ceiling that fails the job,
which is the only way a report can fail a build.

The `observability` block moves that decision into the spec: `trace`, `redact`, `content` and
`contentMaxChars`, and — for a service whose spans belong somewhere other than the process —
`export: otlp` with `endpointEnv` naming the variable that holds the collector address, or
`archive` with `uriEnv` naming the variable that holds a durable filesystem destination for
evaluation-grade gzip JSONL segments. Where the spans go is then declared, reviewable in a diff,
and gated, instead of living in whoever's shell ran the deploy.

Spec `0.41` separates the two lanes. OTLP remains operational telemetry; `observability.archive`
writes the evaluation corpus from the same spans and trace ids. `content: none` records metadata
only and `content: redacted` records bounded, field-redacted payloads after the applied
`observability.redact` set (there is no raw mode). From spec `0.41`, `start_archive()` and
`archive_export_status()` join the generated `app/generated/observability.py`, and
`start_observability()` starts the archive writer beside the exporters; `ts-vercel` emits the
matching `startArchive()`, `archiveStatus()`, `startObservability()` and `flushArchive()` helpers
and flushes the archive inline after each generated route request:

```yaml
specVersion: "0.41"
observability:
  trace: true
  content: redacted
  contentMaxChars: 4000
  archive:
    kind: filesystem
    uriEnv: AID_TRACE_ARCHIVE_URI
    sampleRate: 0.25
```

Both runtimes buffer complete traces off the request path and commit
`<archive-root>/<service>/<yyyy>/<mm>/<dd>/<segment>.jsonl.gz` with a sidecar
`<segment>.manifest.json` carrying the SHA-256, counts, time range, service/project/deployment,
content policy, applied redaction set, truncation flag, sample rate and AID version. The data file
is renamed before its manifest exists, so a crash before commit leaves no visible segment. Sampling
hashes the trace id, so a sampled trace is complete or absent; `aid cost` over a sampled archive is
therefore an estimate, not a full ledger. `archive.kind` supports `filesystem`, `s3`, `gcs` and
`azure-blob`; cloud SDKs are optional (Python extras `archive-s3`/`archive-gcs`/`archive-azure`,
TypeScript optional peer dependencies), and a missing adapter is reported as
`adapter-not-installed` on the status rather than failing a request. A filesystem destination must
be a durable mounted volume, not container-local disk or an `emptyDir`; the Helm chart exposes
`extraVolumes`/`extraVolumeMounts` for a PersistentVolumeClaim, and generated infrastructure notes
state the persistent-mount requirement. With `managed: true`, OpenTofu on AWS (`s3`) or GCP (`gcs`)
creates a private, versioned, encrypted bucket in the same environment — separate from any
`deployment.audit` sink — and grants the workload only prefix write (`s3:PutObject` or
`roles/storage.objectCreator`), injecting the destination into `uriEnv`. The bucket name is the
operator-supplied `archive_bucket_name`; managed archives on CDK, Helm, filesystem, Azure Blob or
Kubernetes are refused at plan time. Runtime limits and spool controls are documented environment
variables (§ the trace archive walkthrough). `aid doctor` warns about a missing archive starter or
shutdown call and lists the `uriEnv` variable name without printing its value.

`aid trace pull` copies a bounded window of local, mounted or object-store archive segments into a
flat directory of `.jsonl.gz` files plus manifests, verifying each segment's SHA-256 and record
schema before writing; resume skips verified files, a corrupt segment exits non-zero with
`cli/trace-pull-checksum`, and `--decompress` also writes plain `.jsonl` companions. `aid trace`,
`aid cost`, `aid report` and `aid trace export` read the same flat directory unchanged, while
legacy `.jsonl` traces remain readable. Provider URIs (`s3://`, `gs://`/`gcs://`, `azure://` and
aliases) resolve through optional packages `@aid-framework/trace-provider-s3`,
`@aid-framework/trace-provider-gcs` and `@aid-framework/trace-provider-azure`, which delegate
authentication to the official cloud SDK identity chain and never put a credential in a URI, flag
or log; a missing package answers `cli/trace-pull-adapter-missing`. The [trace archive
walkthrough](./walkthroughs/trace-archive.md) covers the layout, flags, exit codes, provider
packages, managed buckets and production mount guidance.

When an archive records redacted content, `aid gen` also scaffolds
`.github/workflows/trace-collection.yml`: a weekly and manual workflow that pulls a bounded window
with `aid trace pull`, exports a deterministic `--sample` with `aid trace export`, and uploads the
unreviewed dataset as a review artifact. The job runs in the `trace-collection` environment with
operator-supplied destination and OIDC variables, stores no credential, and never commits, pushes,
promotes or merges; human curation remains the only path to a versioned `gate.ci` dataset. See the
[walkthrough's scheduled collection recipe](./walkthroughs/trace-archive.md#scheduled-collection-recipe).

`redact` is the one value in that block the generated app keeps rather than declares. A pipeline
renders its prompt from named bindings, so the app knows which value went where and replaces the
value of each named field in the text it records with `[redacted:<name>]`. The provider still
receives the original: the guarantee is about the copy that outlives the request, which is the
trace. Omitting the list is not the same as asking for nothing — it defaults to the field names the
security gate already derives as sensitive, so a document that declares no redaction still has one,
and a field named `email` is covered by simply existing. A document that runs an agent binds the
set where values do arrive named -- the arguments of the tool calls its model composes -- so a
named argument is withheld before the recorded copy while the model still receives it. A document
that runs an agent and declares no tool has no such boundary, and is refused with
`unsupported-redact` rather than emitted unkept; declaring the tool or serving the same work
through a pipeline is the alternative.

With py-fastapi the spans actually leave. `aid gen` emits `start_observability()`,
`install_tracing()` and `shutdown_observability()` into `app/generated/observability.py`, and your
own `main.py` wires them into startup, request handling and the lifespan:

```python
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from app.generated.observability import (
    install_tracing,
    shutdown_observability,
    start_observability,
)

start_observability("support-copilot")


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    yield
    shutdown_observability()


app = FastAPI(lifespan=lifespan)
install_tracing(app)
```

`start_observability()` installs OTLP/HTTP exporters over batched processors for the selected
signals, reading the address from the variable `endpointEnv` names and optional request headers
from the variable `headersEnv` names (a name, never a credential value). Spec 0.41's `signals`
selects `traces` and/or `metrics`; a trace-only backend such as LangSmith or Langfuse sets
`signals: [traces]`, and `metricsEndpointEnv`/`metricsHeadersEnv` can give metrics a separate
destination and credentials. `install_tracing(app)` makes every request one SERVER span sharing
W3C trace ids with the local JSONL sink, and `shutdown_observability()` flushes buffered telemetry
at exit. The scaffold derives the needed runtime extras into the project metadata —
`aid-runtime-python[otlp]`, plus `[identity]` when `identity.verifiedBy: aid` — and `aid doctor`
warns about a missing startup helper, shutdown flush, extra or unset environment-variable name.
Nothing is installed on import and nothing is installed if you never call the helpers, so embedding
AID does not decide telemetry for you; the calls are in your entrypoint because the entrypoint is
yours. `ts-vercel` emits `tracing_export_status()`, `metrics_export_status()`,
`start_observability()`, `startRouteObservability()`, `flushTelemetry()` and
`shutdown_observability()` into `app/generated/observability.ts`; each generated route starts the
selected exporters once, opens a SERVER span that honours incoming W3C `traceparent`/`tracestate`,
and flushes buffered telemetry before the response resolves -- or when a streamed response closes --
so a serverless host does not lose the last batch. Its OTLP/HTTP JSON exporter uses `fetch` with no
vendor SDK. The [exporter walkthrough](./walkthroughs/otel-exporter.md) has complete LangSmith and
Langfuse OTLP recipes.

The same block declares who should be woken up. An `alerts` entry names a metric, a window, a
reduction and a threshold, and the deploy plan turns each one into a real alarm resource:

```yaml
profile: enterprise
observability:
  export: otlp
  alerts:
    - id: daily_spend
      metric: agent.cost
      window: 24h
      aggregate: sum
      threshold: 250
```

```sh
tofu plan      # the same YAML produces aws_cloudwatch_metric_alarm.this["daily_spend"]
```

The alarm is infrastructure, so it is reviewed in the same diff as the rest of the plan, and the
unit on the page (`250 usd`) comes from the metric rather than from the author, so the number and
its label cannot disagree. The metric list is closed to four series — `agent.cost`, `agent.tokens`,
`eval.cost` and `eval.latency.p95` — so an alarm cannot watch a number nothing produces.

Those four are recorded, not assumed. Both `aid-runtime-python` and `@aid-framework/runtime` write
all of them: a run stopped by a guardrail or an exhausted ceiling publishes what it spent before
the refusal propagates, and an eval suite publishes one `eval.cost` and one `eval.latency.p95`
sample per case per run under the eval id the spec declares. They leave by the same `export` switch
as the spans — `aid gen` emits `metrics_export_status()` beside `tracing_export_status()` and
`start_observability()` installs both selected signals — so an alarm filters on the same eval the
spec names. A trace-only `signals: [traces]` document installs no metric exporter and posts nothing
to `/v1/metrics`; an alert requires `metrics` to remain selected. Both targets declare `metrics` and
emit the reader lifecycle; an alarm over a series a target cannot record is refused by
`ir/alerts-unproduced` instead of shipping an alarm that would never fire.

What comes out:

- `app/generated/observability.py`: the span writer each generated step calls, so a pipeline
  you add later is traced without wiring it.
- Per-call cost, from the same `costProfile` the gateway prices with and the eval budget gate
  enforces. There is one price table, not three.
- `modules/alerts/` in the OpenTofu tree, or `alerts.cjs` in the CDK app: one alarm per declared
  entry, wired to `alert_channel_ids`, which defaults to empty so a generated alarm notifies
  nobody until an operator names a channel.
- `.github/workflows/trace-collection.yml`, scaffolded when a redacted archive is declared: a
  scheduled pull and sampled export to an unreviewed review artifact, with operator OIDC and
  environment configuration and no promotion path.

What is refused:

- An archive beside `trace: false`, with an unsupported kind or invalid `uriEnv`, with
  `managed: true` for a kind or backend that cannot provision and grant it, with `retentionDays`
  without `managed: true`, with redacted content and an empty `observability.redact` set under
  `enterprise`, or redacted content beside `trace: false`.
- A `py-fastapi` archive on a `serverless` or `edge` deployment (`observability-archive-unsupported`),
  because those targets have no graceful shutdown or inline flush for the writer; `ts-vercel`
  refuses an `edge` deployment for the same reason, and a managed archive for `--iac cdk` or
  `--iac helm` (`cli/infra-archive-unsupported`) because only OpenTofu provisions the bucket and
  workload grant. Manifest-level managed-archive conflicts (filesystem/Azure Blob, Kubernetes,
  cloud mismatch) are refused earlier by `ir/archive-managed-unsupported`.
- A pulled segment whose SHA-256, gzip or span records fail verification, or a destination file
  that differs without `--force`.
- A cost metric on an eval whose model resolves no profile, because the ceiling would be
  computed from nothing.
- An `export: otlp` beside `trace: false`, because a destination for spans that are never
  recorded is a contradiction.
- An `enterprise` document whose spans stay inside the process, because the profile promises an
  audit trail and this one ends with the process.
- An `alerts` entry with no `export: otlp`, because a metric nobody publishes is an alarm that
  stays silent and reads as health.
- A reduction the declared metric cannot answer, such as a `p95` over a cost total.
- An alarm scoped to an agent or eval name the document does not declare, because the typo would
  become a dimension nothing writes.
- A document that runs an agent and withholds a field, because the runner re-sends a transcript it
  assembled and no emitted code can strip a value out of it; the message names the fields and the
  pipeline route.

Covers:

- **Local trace capture**
- **Cost and latency ceilings in CI**
- **A declared place for the spans, and an exporter that reaches it**
- **A durable trace archive with checksums and manifests**
- **Object storage adapters for trace archives**
- **Managed trace archive buckets with write-only workload grants**
- **Pull production archive segments locally**
- **Scheduled trace collection to a review artifact**
- **A withheld field is removed from the text a trace keeps**
- **Alarms as generated infrastructure**
- **The series the alarms watch, recorded and exported**
- **A report across every deployment**

## Fleet repeatability

<!-- capability-family: fleet -->

One agent definition, many customers. The alternative -- a fork per customer -- is how a fleet
becomes twenty subtly different products that nobody can diff. AID splits the document in two: a
**base spec** that holds the behaviour, and a small **overlay** per customer that holds the
variables, with the base naming in advance which paths an overlay may touch.

```yaml
# base.spec.yaml
specVersion: '0.29'
profile: standard
overridable:
  deployments.main.region: { from: [us-east-1, eu-central-1] }
  evals.answer.gate.promotion.allowedCostIncrease: { max: 0.1 }
  observability.trace: { allowWeaken: true }
```

```yaml
# customers/acme.yaml
base: ../base.spec.yaml
customer: acme
profile: standard
overrides:
  deployments.main.region: eu-central-1
```

`overridable` is a closed allowlist, matched by exact path: a path that is not listed is not
overridable, and listing a path does not open its children. The forms are a closed set of values
(`from`), a ceiling (`max`), or `true` for any value of the right type. `allowWeaken` is a separate
permission the base author grants, because "may differ per customer" and "may be made looser per
customer" are different decisions.

Resolution is a build step, not a runtime one:

```sh
aid resolve customers/acme.yaml            # writes acme.spec.yaml beside it
aid resolve customers/acme.yaml --check    # non-zero if the artifact is stale
aid fleet customers/                       # every customer, one table
```

The resolved document is a reviewed file, so `--check` in CI catches a base that moved without the
customer artifacts following. `aid fleet` re-runs the gates over every resolved spec rather than
trusting a cached verdict, so `ok` means "passes today". Nothing here contacts a server; the
inventory is computed from the tree.

`aid init <dir> --template standard` and `--template enterprise` are the generalized bases to
specialize for your domain. `--template support-copilot` and `--template enterprise-approvals` are
the two worked golden paths -- the first is a managed-retrieval support agent, the second an agent
whose side-effecting tool stops for a human before it runs.

What comes out:

- `customers/acme.spec.yaml`: the base with the overlay applied, in the same schema `aid validate`
  already reads, so no new tooling stands between a reviewer and the deploy.
- An `aid fleet` row per customer: profile, pinned models, regions, cost ceiling, how many
  overrides applied, and the gate verdict.

What is refused:

- An override at a path the base never opened, because an allowlist that silently grew would not
  be an allowlist.
- An override that relaxes a control at a path without `allowWeaken`, whichever form the value
  takes -- including `null`, which is the only way to delete a base key.
- A value outside its `from` set or above its `max`, even with `allowWeaken`: the bound is the more
  specific answer, and a hint that suggested a permission that cannot help would be a lie.
- The removal of an eval that `gate.ci` requires, under every form: no base can permit a customer
  to buy their way out of a CI gate.
- An overlay whose `profile` label disagrees with what the resolved document declares, because the
  label is what `aid fleet` groups by and a wrong one under-sells the controls that apply.

Covers:

- **A stated list of what a customer may change**
- **One base spec, one file per customer**
- **A fleet inventory computed from the tree**
- **Generalized standard and enterprise bases**: two generalized base templates to specialize for
  your domain, with `support-copilot` and `enterprise-approvals` remaining as worked golden paths.

## Authoring and inspection

<!-- capability-family: authoring -->

A spec is already a graph: a prompt names its model, an agent step names a tool, a pipeline names the
agents it calls, a deployment names a cloud and a region. The parser checks the shapes; the gates
check the policy. What neither shows is the shape of the whole document at once, and a name that
points at nothing is the defect a wall of YAML hides best.

`aid visualize` draws that graph:

```sh
aid visualize                                # app/app.spec.yaml on 127.0.0.1:4321
aid visualize customers/acme.spec.yaml        # a resolved customer spec
aid visualize --port 4400
aid visualize --json                         # the graph and layout, no listener
```

Three layers in one picture. The first is the architecture: what the service is made of when it
runs. Triggers in **entry**; the declared identity and the runtime gateway in **identity**; one box
per deployment in **compute**; the stores, knowledge bases and run state a pipeline actually reaches
in **data**; and the model providers, MCP servers, audit sinks and OTel collector they call in
**external**. The five columns are fixed, so two customers' pictures compare column by column even
when one of them declares no identity integration. Edges are declared relationships only: `serves`
from a trigger to each deployment that runs it, `connects` from a box to what it calls, and
`records` to an audit sink with its retention. A secret appears as a name on the deployment, never
as a store node, because the spec never names the store.

The second layer is the process: one lane per pipeline, its steps left to right in the order the
list declares them, the arms of a branch, route, parallel or map step stacked under the step that
chooses between them, and a lane header naming the deployments that serve it. The third is the
inventory: one column per construct group -- document, contract, service, agents, prompts, models,
tools, retrieval, guardrails, evals, infra -- one node per declaration, and one edge per reference
the document makes. Run order is drawn only where the declaration states it, never inferred: list
adjacency and arm membership. The layout is a pure function of the IR, so the same spec draws the
same picture and the picture can be asserted rather than eyeballed.

Selecting a component opens its detail: the facts its declaration states, what it stands for in the
inventory, and -- for a deployment, a trigger, a store, a model or a tool -- the request path that
reaches it, step by step, with the guardrail stage, redaction, approval, retrieval and fan-out facts
the spec declares at that point. A compute box names the pipelines it serves by the same rule that
draws its `serves` arrow, so a box that runs a request always opens onto that request. A flow row is
a component too: selecting one switches to the process layer with the step drawn. `1` to `4` switch
between Architecture, Process, Inventory and everything; `0` or `f` fits; `Escape` clears.

The page is served by the CLI process itself: no hosted backend, no CDN, no bundle, and no spec text
in the HTML. The client fetches `/api/graph` and writes every string with `textContent`, so what the
browser shows and what `--json` prints come from one document. Saving the spec redraws in place over
server-sent events instead of reloading.

The same picture is on this site's [Visualize](visualize.md) page, for a spec you have not checked out
and a machine with no CLI installed. The browser compiles what you paste or upload through that same
read, lower and gate path, so the page draws the graph the build would produce and a spec a gate
rejects is shown with its codes, paths and hints rather than as a picture that build would never
produce. Nothing leaves the page.

What comes out:

- A listener on `127.0.0.1` serving the page, the graph, and an event stream.
- A graph document per construct group, with the project, profile, pinned targets and counts.
- An architecture layer of five fixed zones, one box per declared runtime component, and only the
  relationships the document states.
- A deterministic layout: the architecture band, a lane per pipeline with its steps in run order,
  then one column per non-empty group, node boxes and edge paths with no overlap, computed without
  font metrics.
- The three bands shown one at a time, plus an `everything` view. An arrow that leaves the band you
  are looking at is not drawn there, because the box at its far end is not on screen; selecting the
  box that owns the reference names the relation instead, and a chip on it switches to the band the
  other end lives in. `everything` draws them all, where both ends are present.
- One request path per pipeline, in step order, with each row naming the component it belongs to, so
  selecting a box can open the flow that reaches it.
- A lane whose header names no deployment: the pipeline is drawn and labelled as served by nothing,
  because dropping it would hide a pipeline the spec declares.
- `--json`, which prints the same graph, layout and request paths and binds no port, so a scene can
  be asserted in CI.

What is refused:

- A port that is not a whole number in range, before the spec is read at all.
- A port another process already holds, reported as a failure rather than a silent fallback.
- A spec a gate rejects: the page shows the diagnostics with their codes, paths and hints instead of
  drawing a shape that build would never produce.

Treat the picture as a view of the declaration, not of a running service. It draws what the gates
judge, which is the document, and it proves nothing about a deployment.

Covers:

- **The whole spec as one picture, architecture first, live**
- **Click-through from a deployed component to the request path that reaches it**

---

Each section above is a family on the [capability band](index.md#what-the-compiler-writes-for-you).
The inventory behind it, with the release that first shipped each entry and the diagnostic
that proves the refusal, is [Features](features.md).
